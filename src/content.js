// Content script: finds the peer and composer, sends ciphertext, rewrites ciphertext.
// Contains no keys and no crypto.
import { decode, igHandle, isFrame, waHandle } from './shared.js';

const PLATFORMS = {
  whatsapp: {
    host: 'web.whatsapp.com',
    root: '#main',
    composer: 'footer [contenteditable]:not([contenteditable="false"])',
    send: 'span[data-icon="send"], button[aria-label^="Send"]',
    maxLen: 4000,
    peer() {
      for (const row of document.querySelectorAll('#main [data-id]')) {
        const handle = waHandle(row.dataset.id);
        if (handle) return { platform: 'whatsapp', handle, display: handle };
      }
      const title = document.querySelector('#main header span[dir="auto"]')?.textContent ?? '';
      const handle = waHandle(title);
      return handle ? { platform: 'whatsapp', handle, display: title.trim() } : null;
    },
  },
  instagram: {
    host: 'instagram.com',
    root: '[role="main"]',
    composer: 'div[contenteditable][role="textbox"], textarea',
    send: '[aria-label="Send"], [aria-label="Send message"]',
    maxLen: 800,
    peer() {
      const header = document.querySelector('[role="main"] header');
      const handles = new Set();
      for (const link of header?.querySelectorAll('a[href^="/"]') ?? []) {
        const handle = igHandle(link.getAttribute('href'));
        if (handle) handles.add(handle);
      }
      if (handles.size !== 1) return null; // group thread or unknown
      const [handle] = handles;
      return { platform: 'instagram', handle, display: handle };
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

const adapter = Object.values(PLATFORMS).find((p) => location.hostname === p.host || location.hostname.endsWith(`.${p.host}`));
if (adapter) start();

const DEBUG = true;

function start() {
  const ask = (message) => chrome.runtime.sendMessage(message);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let busy = false;
  let programmatic = false;
  let delivering = false;

  // Proxy for "this script is alive". Remove once the DOM hooks are proven.
  if (DEBUG) {
    const pill = document.createElement('div');
    pill.textContent = 'Web-e2e active';
    pill.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;'
      + 'background:#111;color:#4ade80;font:12px system-ui,sans-serif;padding:6px 10px;border-radius:6px';
    document.body.append(pill);
    setTimeout(() => pill.remove(), 2500);
    console.info('[web-e2e] attached', adapter.host);
  }

  const composer = () => {
    const scope = document.querySelector(adapter.root);
    if (!scope) return null;
    const known = scope.querySelector(adapter.composer);
    if (known) return known;
    return [...scope.querySelectorAll('[contenteditable], textarea')]
      .filter((el) => el.isContentEditable || el.tagName === 'TEXTAREA')
      .filter((el) => el.offsetParent !== null)
      .at(-1) ?? null;
  };
  const textOf = (el) => (el.isContentEditable ? el.innerText : el.value);

  function notify(message) {
    let toast = document.getElementById('w2e-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'w2e-toast';
      toast.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483647;max-width:340px;'
        + 'background:#111;color:#eee;font:13px/1.4 system-ui,sans-serif;padding:10px 14px;'
        + 'border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.45)';
      document.body.append(toast);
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
    const scope = document.querySelector(adapter.root) ?? document;
    const target = scope.querySelector(adapter.send);
    if (target) (target.closest('button') ?? target).click();
    else pressEnter(el);
  }

  async function deliver(frame, { restore = false } = {}) {
    if (delivering) return;
    const el = composer();
    if (!el) return;
    delivering = true;
    const draft = restore ? textOf(el) : '';
    programmatic = true;
    try {
      write(el, frame);
      await sleep(80);
      pressSend(el);
      await sleep(140);
      // The platform may still be enabling its send button.
      if (el.isConnected && textOf(el).trim() === frame) pressEnter(el);
      await sleep(120);
    } finally {
      programmatic = false;
      delivering = false;
    }
    if (restore && draft.trim()) {
      await sleep(120);
      write(el, draft);
    }
  }

  async function sendCurrent() {
    if (busy) return;
    const el = composer();
    if (!el) return;
    const text = textOf(el).trim();
    if (!text || isFrame(text)) return;

    const peer = adapter.peer();
    if (!peer) {
      notify('Web-e2e: cannot identify this chat');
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
      await deliver(result.frame, { restore: result.mode === 'invite' });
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
    if (!parent || parent.closest('[data-w2e]')) return;
    const raw = node.nodeValue ?? '';
    if (!raw.includes('[[w2e:1:') || !isFrame(raw)) return;

    parent.dataset.w2e = '1';
    const peer = adapter.peer();
    if (!peer) return;

    const frame = raw.trim();
    const handshake = decode(frame)?.payload?.t === 'inv';
    let result;
    try {
      result = await ask({ type: 'frame', peer, frame });
    } catch {
      return;
    }
    if (!node.isConnected) return;

    if (result?.ok && typeof result.text === 'string') rewrite(node, result.text);
    else if (result?.ok && result.handshake) rewrite(node, '🔐 Web-e2e handshake');
    if (result?.reply) {
      if (handshake) await deliver(result.reply, { restore: true });
    }
  }

  function scan(root) {
    const thread = document.querySelector(adapter.root);
    if (!thread || !thread.contains(root)) return;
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
      for (const node of mutation.addedNodes) queue.add(node);
    }
    if (scheduled || queue.size === 0) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      const nodes = [...queue];
      queue.clear();
      for (const node of nodes) if (node.isConnected) scan(node);
    }, 150);
  }).observe(document.documentElement, { childList: true, subtree: true });

  if (DEBUG) {
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      const target = event.target instanceof Element ? event.target.closest('[contenteditable], textarea') : null;
      console.info('[web-e2e] enter', {
        composer: composer()?.tagName ?? null,
        peer: adapter.peer(),
        typed: target ? (target.isContentEditable ? target.innerText : target.value).slice(0, 40) : null,
      });
    }, true);
  }

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || programmatic) return;
    const el = composer();
    if (!el || !el.contains(event.target) || !textOf(el).trim()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void sendCurrent();
  }, true);

  document.addEventListener('click', (event) => {
    if (programmatic) return;
    const target = event.target instanceof Element ? event.target.closest(adapter.send) : null;
    if (!target) return;
    const el = composer();
    if (!el || !textOf(el).trim()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void sendCurrent();
  }, true);

  if (document.body) scan(document.body);
}
