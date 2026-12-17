// Content script: finds the peer and composer, sends ciphertext, rewrites ciphertext.
// Contains no keys and no crypto.
import { igHandle, isFrame, waHandle } from './shared.js';
import { detectContext, platformForHost, platformLabel } from './context.js';

const WA_ROOT = '#main, [data-testid="conversation-panel-wrapper"]';

// Selectors change. When the conversation wrapper is gone, climb from the composer
// to the nearest ancestor that also owns a header, which is still the open thread
// rather than the chat list.
function panelFrom(editor, rootSelector) {
  const known = rootSelector ? document.querySelector(rootSelector) : null;
  if (known) return known;
  for (let node = editor?.parentElement; node && node !== document.body; node = node.parentElement) {
    if (node.querySelector?.('header') && node.querySelector?.('[data-id], [role="main"]')) return node;
  }
  return null;
}

function headerText(scope) {
  const header = scope?.querySelector?.('header') ?? document.querySelector('header');
  return header?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

const PLATFORMS = {
  whatsapp: {
    host: 'web.whatsapp.com',
    // WhatsApp has been migrating off `#main` to a testid panel. Keep both.
    root: WA_ROOT,
    composer: 'footer [contenteditable]:not([contenteditable="false"]), [contenteditable="true"][role="textbox"]',
    send: 'span[data-icon="send"], button[aria-label^="Send"]',
    maxLen: 4000,
    peer() {
      // Only the open conversation may decide the recipient; chat-list rows carry
      // other people's ids and would route the message to the wrong person.
      const editor = document.querySelector('footer [contenteditable]:not([contenteditable="false"]), [contenteditable="true"][role="textbox"]');
      const panel = panelFrom(editor, WA_ROOT);
      if (!panel) return { kind: 'unknown' };
      let group = false;
      let direct = null;
      for (const row of panel.querySelectorAll('[data-id]')) {
        if (row.dataset.id?.includes('@g.us')) group = true;
        const handle = waHandle(row.dataset.id);
        if (handle && !direct) direct = { kind: 'dm', handle, display: handle };
      }
      // A group row can quote a participant's @c.us id, so scan all rows first.
      if (group) return { kind: 'group' };
      if (direct) return direct;
      const title = panel.querySelector('header span[dir="auto"], header span[title]')?.textContent?.trim()
        ?? headerText(panel);
      const handle = waHandle(title);
      if (handle) return { kind: 'dm', handle, display: title };
      // A saved-contact display name is not a group signal. Keep the name for the
      // UI and let the route/DOM identify the peer once message ids are available.
      return { kind: 'unknown', display: title || null };
    },
  },
  instagram: {
    host: 'instagram.com',
    root: '[role="main"]',
    composer: 'div[contenteditable][role="textbox"], textarea',
    send: '[aria-label="Send"], [aria-label="Send message"]',
    maxLen: 800,
    peer() {
      const main = document.querySelector('[role="main"]');
      const header = main?.querySelector('header') ?? document.querySelector('header');
      const handles = new Set();
      for (const link of header?.querySelectorAll('a[href^="/"]') ?? []) {
        const handle = igHandle(link.getAttribute('href'));
        if (handle) handles.add(handle);
      }
      if (handles.size > 1) return { kind: 'group', display: headerText(main) };
      if (handles.size === 1) {
        const [handle] = handles;
        return { kind: 'dm', display: `@${handle}` };
      }
      const title = headerText(main);
      if (/^group\b/i.test(title)) return { kind: 'group', display: title };
      return { kind: 'unknown', display: title || null };
    },
  },
  messenger: {
    host: 'messenger.com',
    root: '[role="main"]',
    composer: '[contenteditable="true"][role="textbox"], div[contenteditable="true"]',
    send: '[aria-label="Send"], [aria-label="Press enter to send"]',
    maxLen: 4000,
    peer() {
      const title = headerText(document.querySelector('[role="main"]'));
      return { kind: 'unknown', display: title || null };
    },
  },
  telegram: {
    host: 'web.telegram.org',
    root: '#column-center, .chat, [role="main"]',
    composer: '#editable-message-text, .input-message-input[contenteditable="true"], div[contenteditable="true"][role="textbox"]',
    send: 'button.btn-send, [aria-label="Send"]',
    maxLen: 4000,
    peer() {
      const title = document.querySelector('.chat-info .peer-title, .topbar .peer-title, .peer-title')
        ?.textContent?.replace(/\s+/g, ' ').trim();
      return { kind: 'unknown', display: title || headerText(document.querySelector('#column-center, .chat')) || null };
    },
  },
  x: {
    host: 'x.com',
    root: '[data-testid="dmScroller"], [role="main"]',
    composer: '[data-testid="dmComposerTextInput"] [contenteditable="true"], div[contenteditable="true"][role="textbox"]',
    send: '[data-testid="dmComposerSendButton"], [aria-label="Send"]',
    maxLen: 4000,
    peer() {
      const title = document.querySelector('[data-testid="conversationHeader"]')?.textContent
        ?.replace(/\s+/g, ' ').trim();
      return { kind: 'unknown', display: title || null };
    },
  },
};

const ERRORS = {
  'key-changed': 'your friend\'s key changed — refusing to encrypt',
  'too-long': 'too long for a secure send — shorten it',
  'no-bundle': 'no secure channel yet',
  'handshake-failed': 'handshake failed',
  'decrypt-failed': 'could not decrypt this message',
  'encrypt-failed': 'encryption failed',
  'bad-frame': 'unreadable message',
  'bad-invite': 'invalid invitation',
};

// Debug output is opt-in (`storage.local.debug = true`); the chip is always shown
// because it is the toggle, not a diagnostic.
let DEBUG = false;

// Armed means: intercept send and encrypt. Off means: hands off, plain text.
// Persisted so every tab agrees, and so a reload does not silently flip it.
const ARMED_KEY = 'armed';
const armedWatchers = new Set();
let armed = true;

function setArmed(value) {
  const next = value !== false;
  if (next === armed) return;
  armed = next;
  for (const watch of armedWatchers) watch();
}

async function writeArmed(value) {
  setArmed(value);
  try {
    await chrome.storage.local.set({ [ARMED_KEY]: value });
  } catch {
    // No storage permission: the toggle still works for this tab only.
  }
}

const platform = platformForHost(location.hostname);
const adapter = platform ? PLATFORMS[platform] : null;

// Declarative injection and the popup's manual injection share one isolated world.
// Attaching twice would double every listener, so the second run is a no-op.
if (!globalThis.__w2eAttached) {
  globalThis.__w2eAttached = true;

  void (async () => {
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes[ARMED_KEY]) setArmed(changes[ARMED_KEY].newValue);
        if (area === 'local' && 'debug' in changes) DEBUG = changes.debug.newValue === true;
      });
    } catch {
      // Storage unavailable; the toggle stays per-tab.
    }
    try {
      const stored = await chrome.storage.local.get([ARMED_KEY, 'debug']);
      setArmed(stored?.[ARMED_KEY]);
      DEBUG = stored?.debug === true;
    } catch {
      // Defaults stay in force.
    }
    if (DEBUG && adapter) {
      console.info('[web-e2e] attached', platform ?? location.hostname, 'panel:', Boolean(document.querySelector(adapter.root)));
    }
  })();

  if (adapter) start();
}

function start() {
  const ask = (message) => chrome.runtime.sendMessage(message);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let busy = false;
  let programmatic = false;
  let delivering = false;
  let captured = null;

  function deepQuery(root, selector) {
    const hit = root.querySelector(selector);
    if (hit) return hit;
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) {
        const found = deepQuery(el.shadowRoot, selector);
        if (found) return found;
      }
    }
    return null;
  }

  // The editing host a key event actually came from. `isContentEditable` is also true
  // for descendants, so climb to the element that owns the attribute.
  function editableFrom(event) {
    const path = event.composedPath?.() ?? [];
    const node = path.find((n) => n instanceof Element
      && (n.isContentEditable || n.tagName === 'TEXTAREA' || n.tagName === 'INPUT'));
    return node ? (node.closest('[contenteditable]') ?? node) : null;
  }

  function composer(event) {
    const direct = event ? editableFrom(event) : null;
    if (direct) {
      captured = direct;
      return direct;
    }
    if (captured?.isConnected) return captured;

    const scope = document.querySelector(adapter.root);
    const known = scope?.querySelector(adapter.composer) ?? document.querySelector(adapter.composer);
    if (known) return known;
    if (scope) {
      const deep = deepQuery(scope, '[contenteditable="true"], textarea');
      if (deep) return deep;
    }
    // Last resort, and only for send-button clicks where the event has no editor.
    return [...document.querySelectorAll('[contenteditable="true"], textarea')]
      .filter((el) => el.offsetParent !== null)
      .at(-1) ?? null;
  }
  const textOf = (el) => (el.isContentEditable ? el.innerText : el.value);

  function threadRoot() {
    const known = document.querySelector(adapter.root);
    if (known) return known;
    const editor = composer();
    for (let node = editor?.parentElement; node && node !== document.body; node = node.parentElement) {
      if (node.querySelector?.('header')) return node;
    }
    return null;
  }

  // URL route first, DOM second. A route like Instagram's /direct/t/<id> gives
  // a stable conversation identity and type even when the profile header markup
  // changes; the DOM contributes the human display name and group markers.
  function chatNow() {
    let route;
    try {
      route = detectContext(location.href);
    } catch {
      route = {
        platform, kind: 'unknown', route: 'other', id: null, handle: null,
        display: null, label: platformLabel(platform),
      };
    }
    let dom = null;
    try {
      dom = adapter.peer?.() ?? null;
    } catch {
      dom = null;
    }
    if (route.kind === 'group' || dom?.kind === 'group') {
      return { ...route, kind: 'group', handle: null, display: null, dom };
    }
    const routeHandle = route.kind === 'dm' ? route.handle : null;
    const domHandle = dom?.kind === 'dm' ? dom.handle : null;
    let kind = route.kind;
    let handle = routeHandle ?? null;
    if (!routeHandle && domHandle && (route.kind === 'chat' || route.kind === 'unknown')) {
      kind = 'dm';
      handle = domHandle;
    }
    if (kind === 'dm' && !handle) kind = 'unknown';
    const external = (value) => (value && !String(value).startsWith('thread:') ? value : null);
    const display = external(dom?.display) || external(route.display)
      || external(domHandle) || external(handle) || null;
    return {
      ...route,
      kind,
      handle: kind === 'dm' ? handle : null,
      display: kind === 'dm'
        ? display
        : (external(dom?.display) || external(route.display) || null),
      dom,
    };
  }

  function peerNow() {
    const ctx = chatNow();
    if (ctx.kind !== 'dm' || !ctx.handle) return null;
    return {
      platform: ctx.platform ?? platform,
      handle: ctx.handle,
      display: ctx.display
        || (ctx.handle.startsWith('thread:')
          ? `${ctx.label ?? 'DM'}${ctx.id ? ` · ${ctx.id.slice(0, 8)}…` : ''}`
          : ctx.handle),
    };
  }

  // Page chrome styling lives in one small style sheet so the chip and toast stay
  // crisp against both light and dark chat themes.
  if (!document.getElementById('w2e-style')) {
    const style = document.createElement('style');
    style.id = 'w2e-style';
    style.textContent = `
      #w2e-pill {
        position: fixed; left: 14px; bottom: 14px; z-index: 2147483647;
        display: inline-flex; align-items: center; gap: 7px;
        padding: 7px 12px 7px 10px; border-radius: 999px;
        background: rgba(17, 20, 24, 0.9); color: #4ade80;
        border: 1px solid rgba(255, 255, 255, 0.14);
        box-shadow: 0 6px 22px rgba(0, 0, 0, 0.28);
        backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
        font: 500 12px/1 system-ui, -apple-system, sans-serif;
        letter-spacing: 0.01em; cursor: pointer; user-select: none;
        transition: transform 120ms ease, border-color 120ms ease, background 120ms ease;
      }
      #w2e-pill::before {
        content: ''; width: 7px; height: 7px; border-radius: 50%;
        background: currentColor; box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 22%, transparent);
      }
      #w2e-pill:hover {
        transform: translateY(-1px); border-color: rgba(255, 255, 255, 0.28);
        background: rgba(17, 20, 24, 0.96);
      }
      #w2e-pill[hidden] { display: none; }
      #w2e-toast {
        position: fixed; right: 18px; bottom: 18px; z-index: 2147483647;
        max-width: min(360px, calc(100vw - 36px));
        background: rgba(17, 20, 24, 0.96); color: #f3f4f6;
        border: 1px solid rgba(255, 255, 255, 0.14); border-radius: 12px;
        box-shadow: 0 12px 34px rgba(0, 0, 0, 0.38);
        backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
        font: 13px/1.45 system-ui, -apple-system, sans-serif;
        padding: 11px 14px; animation: w2e-rise 160ms ease-out;
      }
      @keyframes w2e-rise {
        from { opacity: 0; transform: translateY(6px); }
        to { opacity: 1; transform: translateY(0); }
      }
    `;
    (document.head ?? document.documentElement).append(style);
  }

  // Persistent state chip. Also a control: clicking it toggles, same as the shortcut.
  const pill = document.createElement('div');
  pill.id = 'w2e-pill';
  pill.setAttribute('role', 'button');
  pill.setAttribute('tabindex', '0');
  (document.body ?? document.documentElement).append(pill);

  function toggle() {
    ask({ type: 'toggle' }).then((reply) => {
      if (!reply?.ok) throw new Error('toggle failed');
      notify(reply.armed
        ? 'Web-e2e encryption ON — sends are encrypted'
        : 'Web-e2e encryption OFF — messages send as plain text');
    }).catch(() => {
      const next = !armed;
      void writeArmed(next);
      notify(next
        ? 'Web-e2e encryption ON — sends are encrypted'
        : 'Web-e2e encryption OFF — messages send as plain text');
    });
  }

  let rendered = '';
  function renderState() {
    const ctx = chatNow();
    const app = platformLabel(ctx.platform ?? platform);
    const clip = (value) => (value.length > 16 ? `${value.slice(0, 15)}…` : value);
    const named = ctx.kind === 'dm'
      ? (ctx.display || (ctx.handle?.startsWith('thread:') ? null : ctx.handle))
      : null;
    const text = !armed
      ? 'W2E off'
      : ctx.kind === 'dm'
        ? (named ? `W2E on · ${clip(named)}` : `W2E on · ${app} DM`)
        : ctx.kind === 'group'
          ? `W2E on · ${app} group`
          : ctx.kind === 'inbox'
            ? `W2E on · ${app} inbox`
            : `W2E on · ${app}`;
    const hidden = ctx.kind === 'other' || ctx.kind === 'unsupported';
    const color = !armed ? '#a1a1aa' : (ctx.kind === 'dm' && ctx.handle ? '#4ade80' : '#fbbf24');
    const where = ctx.kind === 'dm'
      ? `${app} direct message${named ? ` with ${named}` : ''}${ctx.id ? ` · id ${ctx.id}` : ''}`
      : ctx.kind === 'group'
        ? `${app} group chat — group threads are not encrypted`
        : ctx.kind === 'inbox'
          ? `${app} inbox — open a direct message`
          : ctx.kind === 'chat'
            ? `${app} chat — waiting for a conversation context`
            : `${app}`;
    const title = armed
      ? `${where}. Ctrl+Shift+E or click to turn off.`
      : `Encryption off — messages send as plain text. Ctrl+Shift+E or click to turn on.`;
    const signature = `${text}|${color}|${title}|${hidden}`;
    if (signature === rendered) return; // the peer lookup is the expensive part
    rendered = signature;
    pill.textContent = text;
    pill.title = title;
    pill.setAttribute('aria-label', title);
    pill.style.color = color;
    pill.hidden = hidden;
    pill.style.display = hidden ? 'none' : '';
  }

  pill.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    toggle();
  });
  pill.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    event.stopPropagation();
    toggle();
  });
  armedWatchers.add(renderState);
  renderState();
  setInterval(renderState, 1000);
  for (const event of ['popstate', 'hashchange']) globalThis.addEventListener?.(event, renderState);

  function notify(message) {
    let toast = document.getElementById('w2e-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'w2e-toast';
      toast.setAttribute('role', 'status');
      (document.body ?? document.documentElement).append(toast);
    }
    toast.textContent = message;
    toast.style.display = 'block';
    clearTimeout(notify.timer);
    notify.timer = setTimeout(() => { toast.style.display = 'none'; }, 4500);
  }

  function write(el, text) {
    if (!el.isContentEditable) {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    el.focus();
    const selection = getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
    if (document.execCommand('insertText', false, text)) return;
    el.textContent = text;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
  }

  function pressEnter(el) {
    for (const type of ['keydown', 'keypress', 'keyup']) {
      el.dispatchEvent(new KeyboardEvent(type, {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
      }));
    }
  }

  function pressSend(el) {
    const scope = threadRoot() ?? document;
    const target = scope.querySelector(adapter.send);
    if (target) (target.closest('button') ?? target).click();
    else pressEnter(el);
  }

  // Returns true only if the frame actually left the composer, so the caller can put
  // the user's original words back instead of losing them.
  async function deliver(frame, { restore = false } = {}) {
    // Serialize deliveries: a handshake reply arriving while the previous send is
    // still settling waits its turn instead of being dropped.
    while (delivering) await sleep(40);
    const el = composer();
    if (!el) return false;
    delivering = true;
    const draft = restore ? textOf(el) : '';
    programmatic = true;
    let sent = false;
    try {
      write(el, frame);
      await sleep(80);
      pressSend(el);
      await sleep(140);
      // The platform may still be enabling its send button.
      if (el.isConnected && textOf(el).trim() === frame) pressEnter(el);
      await sleep(120);
      sent = !el.isConnected || textOf(el).trim() !== frame;
    } finally {
      programmatic = false;
      delivering = false;
    }
    if (restore && draft.trim()) {
      await sleep(120);
      write(el, draft);
    }
    return sent;
  }

  async function sendCurrent(el = composer()) {
    if (busy || !el) return;
    const original = textOf(el);
    const text = original.trim();
    if (!text || isFrame(text)) return;

    const ctx = chatNow();
    const app = platformLabel(ctx.platform ?? platform);
    const peer = peerNow();
    if (!peer) {
      notify(ctx.kind === 'group'
        ? `${app} group chats aren't encrypted — Web-e2e is for 1:1 chats`
        : ctx.kind === 'inbox'
          ? `Web-e2e: open a ${app} conversation first`
          : `Web-e2e: ${app} conversation not identified yet`);
      return;
    }

    busy = true;
    const slow = setTimeout(() => notify('Web-e2e: starting…'), 900);
    try {
      let result;
      try {
        result = await ask({ type: 'encrypt', peer, text, maxLen: adapter.maxLen });
      } catch {
        notify('Web-e2e: extension reloaded — refresh the page');
        return;
      }
      if (!result?.ok) {
        notify(`Web-e2e: ${ERRORS[result?.code] ?? result?.code ?? 'failed'}`);
        return;
      }
      if (result.mode === 'invite') {
        notify('Web-e2e invite sent. Press send again once your friend accepts.');
      }

      const sent = await deliver(result.frame, { restore: result.mode === 'invite' });
      if (!sent) {
        // The frame replaced the draft but never left the box; give the words back.
        if (textOf(el).trim() !== text) write(el, original);
        notify('Web-e2e: could not deliver — your message is back in the box');
        return;
      }
      await ask({ type: 'delivered', peer }).catch(() => {});
    } finally {
      clearTimeout(slow);
      busy = false;
    }
  }

  function rewrite(node, text) {
    node.nodeValue = text;
    const parent = node.parentElement;
    if (!parent || parent.querySelector('[data-w2e-badge]')) return;
    const badge = document.createElement('span');
    badge.dataset.w2eBadge = '1';
    badge.textContent = ' 🔒';
    badge.style.cssText = 'font-size:11px;opacity:.75';
    parent.append(badge);
  }

  async function handleText(node) {
    const parent = node.parentElement;
    // The composer lives inside the chat root. Frames written there are our own
    // outbound messages; treating them as incoming rewrites them before send.
    if (!parent || parent.closest('[data-w2e]') || parent.closest('input, textarea, [contenteditable]')) return;
    const raw = node.nodeValue ?? '';
    if (!raw.includes('[[w2e:1:') || !isFrame(raw)) return;

    const peer = peerNow();
    if (!peer) return;

    const frame = raw.trim();
    let result;
    try {
      result = await ask({ type: 'frame', peer, frame });
    } catch {
      // Transport failure, not a bad frame: leave the bubble unmarked so a later
      // mutation gets another chance instead of freezing it as ciphertext.
      return;
    }
    if (!result || !node.isConnected) return;

    parent.dataset.w2e = '1';

    if (result.ok && typeof result.text === 'string') {
      rewrite(node, result.text);
    } else if (result.ok && result.handshake) {
      rewrite(node, '🔐 Web-e2e handshake');
    } else if (result.code === 'decrypt-failed' || result.code === 'no-bundle') {
      rewrite(node, result.resync
        ? '🔐 Web-e2e — refreshing secure channel'
        : '🔐 Web-e2e — cannot decrypt this message');
    }

    // Handshake replies and automatic key refresh frames are emitted only while
    // armed; an off state means this extension sends nothing on the user's behalf.
    const outbound = result.reply ?? result.resync;
    if (outbound && armed) {
      const sent = await deliver(outbound, { restore: true });
      if (sent) await ask({ type: 'delivered', peer }).catch(() => {});
    }
  }

  function scan(root) {
    const thread = threadRoot();
    if (thread) {
      if (!thread.contains(root)) return;
    } else if (!peerNow()) {
      return;
    }
    if (root.nodeType === Node.TEXT_NODE) {
      void handleText(root);
      return;
    }
    if (root.nodeType !== Node.ELEMENT_NODE) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) void handleText(walker.currentNode);
  }

  const queue = new Set();
  let scheduled = false;
  new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      // Platforms update a bubble in place rather than replacing it, so text edits
      // have to be watched too or a frame that arrives late never gets rewritten.
      if (mutation.type === 'characterData') queue.add(mutation.target);
      else for (const node of mutation.addedNodes) queue.add(node);
    }
    if (scheduled || queue.size === 0) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      const nodes = [...queue];
      queue.clear();
      for (const node of nodes) if (node.isConnected) scan(node);
    }, 150);
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });

  // The popup pings the page to prove the content script is alive in this tab.
  chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message?.type === 'ping') {
      respond({
        ok: true, armed, peer: peerNow(), context: chatNow(),
        host: adapter.host ?? location.hostname,
      });
      return false;
    }
    if (message?.type === 'arm') {
      setArmed(message.armed);
      respond({ ok: true, armed });
      return false;
    }
    return false;
  });

  // Toggle first, so it works regardless of what has focus in the page. The worker
  // owns the real chrome.commands binding and schedules this as a fallback when
  // the browser already delivers the command, so one keypress can never flip twice.
  document.addEventListener('keydown', (event) => {
    if (event.repeat || event.key?.toLowerCase() !== 'e' || event.altKey || !(event.ctrlKey || event.metaKey) || !event.shiftKey) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    ask({ type: 'shortcut' }).catch(() => notify('Web-e2e: extension not responding — reload it'));
  }, true);

  document.addEventListener('keydown', (event) => {
    if (!DEBUG || event.key !== 'Enter') return;
    const target = editableFrom(event) ?? composer(event);
    console.info('[web-e2e] enter', {
      armed,
      editor: target ? `${target.tagName}${target.getAttribute('contenteditable') ? '[ce]' : ''}` : null,
      inPanel: Boolean(target && threadRoot()?.contains(target)),
      peer: peerNow(),
      typed: target ? textOf(target).slice(0, 40) : null,
    });
  }, true);

  document.addEventListener('keydown', (event) => {
    if (!armed || event.repeat || event.key !== 'Enter' || event.shiftKey || event.isComposing || programmatic) return;
    // Trust the editor the keystroke actually came from; selectors only gate it.
    const el = editableFrom(event);
    if (!el || !textOf(el).trim()) return;
    const panel = threadRoot();
    if (!el.matches(adapter.composer) && !panel?.contains(el)) return;
    captured = el;
    event.preventDefault();
    event.stopImmediatePropagation();
    void sendCurrent(el);
  }, true);

  document.addEventListener('click', (event) => {
    if (!armed || programmatic) return;
    const path = event.composedPath?.() ?? [event.target];
    const target = path.find((node) => node instanceof Element && node.matches?.(adapter.send));
    if (!target) return;
    const el = composer(event);
    if (!el || !textOf(el).trim()) return;
    captured = el;
    event.preventDefault();
    event.stopImmediatePropagation();
    void sendCurrent(el);
  }, true);

  scan(document.documentElement);
}
