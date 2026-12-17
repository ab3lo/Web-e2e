const $ = (selector) => document.querySelector(selector);
const send = (message) => chrome.runtime.sendMessage(message);
const ARMED_KEY = 'armed';

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab ?? null;
}

const TARGET_URL = /^https:\/\/(web\.whatsapp\.com|www\.instagram\.com|www\.messenger\.com|www\.facebook\.com|web\.telegram\.org|x\.com|twitter\.com)\//;

const PLATFORM_NAMES = {
  whatsapp: 'WhatsApp', instagram: 'Instagram', messenger: 'Messenger',
  telegram: 'Telegram', x: 'X',
};

function contextLine(context) {
  if (!context) return 'Context unavailable';
  const app = PLATFORM_NAMES[context.platform] ?? 'Supported site';
  if (context.kind === 'dm') {
    const thread = context.handle?.startsWith('thread:') ? `thread ${context.id.slice(0, 8)}${context.id.length > 8 ? '…' : ''}` : null;
    return `${context.label ?? `${app} DM`}${thread ? ` · ${thread}` : ''}`;
  }
  if (context.kind === 'group') return `${app} group chat — not encrypted`;
  if (context.kind === 'inbox') return `${app} inbox — open a direct message`;
  if (context.kind === 'chat') return `${context.label ?? `${app} chat`} — open a conversation`;
  if (context.kind === 'unsupported') return 'Not a supported chat site';
  return context.label ?? `${app} · no direct message open`;
}

async function pingTab(tab) {
  const reply = await chrome.tabs.sendMessage(tab.id, { type: 'ping' });
  if (!reply?.ok) throw new Error('no reply');
  return reply;
}

// Proves whether the content script is actually running in the tab in front of you.
// If it is missing on a supported chat tab, inject it once automatically.
async function renderConnection() {
  const line = $('#connection');
  const dot = $('#page-dot');
  const inject = $('#inject');
  let tab;
  let injectError = null;
  try {
    tab = await activeTab();
    let reply;
    try {
      reply = await pingTab(tab);
    } catch (first) {
      if (!tab?.id || !TARGET_URL.test(tab.url ?? '')) throw first;
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
        await new Promise((resolve) => setTimeout(resolve, 120));
        reply = await pingTab(tab);
      } catch (error) {
        injectError = error;
        throw first;
      }
    }
    line.dataset.state = 'ok';
    if (dot) dot.dataset.state = 'ok';
    line.textContent = reply.peer
      ? `Connected · ${reply.peer.display ?? reply.peer.handle}`
      : reply.context?.kind === 'group'
        ? 'Connected · group chat'
        : reply.context?.kind === 'inbox'
          ? 'Connected · direct inbox'
          : 'Connected · open a 1:1 chat';
    const context = $('#page-context');
    if (context) context.textContent = contextLine(reply.context);
    context?.setAttribute('title', context.textContent);
    inject.hidden = true;
    if (typeof reply.armed === 'boolean') showArmed(reply.armed);
  } catch {
    line.dataset.state = 'bad';
    if (dot) dot.dataset.state = 'bad';
    const where = tab?.url ? new URL(tab.url).host : 'no tab';
    line.textContent = `Not connected · ${where}`;
    const context = $('#page-context');
    if (context) {
      context.textContent = injectError
        ? `Could not inject content.js: ${injectError?.message ?? 'injection failed'}`
        : 'The content script is not attached to this tab yet.';
    }
    inject.hidden = !tab?.id;
  }
}

function showArmed(on) {
  const button = $('#arming');
  button.dataset.on = String(on);
  button.setAttribute('aria-pressed', String(on));
  button.querySelector('.state').textContent = on ? 'On' : 'Off';
  const help = $('#arming-help');
  if (help) help.textContent = on ? 'Sends are encrypted when on' : 'Messages send as plain text';
}

// A suggested key can be refused by the browser; show what is actually bound.
async function renderShortcut() {
  const hint = $('#shortcut');
  try {
    const commands = await chrome.commands.getAll();
    const toggle = commands.find((command) => command.name === 'toggle');
    hint.textContent = toggle?.shortcut || 'not bound';
    hint.title = toggle?.shortcut
      ? 'Toggle encryption'
      : 'Set it at the browser shortcuts page for this extension';
  } catch {
    hint.textContent = 'Ctrl+Shift+E';
  }
}

async function renderArming() {
  const stored = await chrome.storage.local.get(ARMED_KEY).catch(() => ({}));
  showArmed(stored?.[ARMED_KEY] !== false);
}

async function render() {
  let status;
  try {
    status = await send({ type: 'status' });
  } catch {
    $('#fingerprint').textContent = 'Service worker unavailable';
    return;
  }
  if (!status?.ok) {
    $('#fingerprint').textContent = 'Unavailable';
    return;
  }

  $('#fingerprint').textContent = status.fingerprint ?? 'not initialized';

  const list = $('#peers');
  const count = $('#peer-count');
  if (count) count.textContent = String(status.peers.length);
  list.replaceChildren();
  if (status.peers.length === 0) {
    const item = document.createElement('li');
    item.className = 'empty';
    item.textContent = 'No contacts yet. Send a message to start a secure chat.';
    list.append(item);
    return;
  }

  for (const peer of status.peers) {
    const item = document.createElement('li');
    item.className = 'peer';

    const top = document.createElement('div');
    top.className = 'peer-top';
    const who = document.createElement('b');
    who.className = 'peer-name';
    who.textContent = peer.display ?? peer.handle;
    if ((peer.display ?? peer.handle) !== peer.handle) who.title = peer.handle;
    const state = document.createElement('span');
    state.className = 'peer-state';
    state.textContent = peer.fingerprint ? 'Synced' : 'Waiting';
    top.append(who, state);

    const meta = document.createElement('div');
    meta.className = 'peer-meta';
    const platform = document.createElement('span');
    platform.className = 'platform';
    platform.textContent = peer.platform;
    const print = document.createElement('span');
    print.className = 'peer-fp';
    print.textContent = peer.fingerprint ?? 'handshake pending — just send a message';
    meta.append(platform, print);

    item.append(top, meta);
    list.append(item);
  }
}

$('#inject').addEventListener('click', async () => {
  const tab = await activeTab();
  if (!tab?.id) return;
  try {
    // Manual injection for tabs that existed before the extension was reloaded.
    // content.js guards against attaching twice, so this is safe to run anytime.
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
  } catch (error) {
    const line = $('#connection');
    line.dataset.state = 'bad';
    line.textContent = `Refused · ${error?.message ?? 'injection failed'}`;
    return;
  }
  await renderConnection();
});

$('#arming').addEventListener('click', async () => {
  const stored = await chrome.storage.local.get(ARMED_KEY).catch(() => ({}));
  const next = stored?.[ARMED_KEY] === false;
  await chrome.storage.local.set({ [ARMED_KEY]: next });
  showArmed(next);
  // Push it to the open tab without waiting for the storage event.
  try {
    const tab = await activeTab();
    await chrome.tabs.sendMessage(tab.id, { type: 'arm', armed: next });
  } catch {
    // The page will pick it up on its next load.
  }
});

const copy = $('#copy');
if (copy) {
  copy.addEventListener('click', async () => {
    const value = $('#fingerprint').textContent;
    if (!value || value === '…') return;
    try {
      await navigator.clipboard.writeText(value);
      copy.title = 'Copied';
      copy.dataset.copied = 'true';
      setTimeout(() => { copy.title = 'Copy fingerprint'; copy.dataset.copied = 'false'; }, 1400);
    } catch {
      copy.title = 'Copy failed';
    }
  });
}

$('#wipe').addEventListener('click', async () => {
  const ok = confirm(
    'Delete your Web-e2e identity, sessions and cached messages? '
    + 'Contacts will re-sync automatically when you next message them.',
  );
  if (!ok) return;
  await send({ type: 'wipe' });
  await render();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[ARMED_KEY]) showArmed(changes[ARMED_KEY].newValue !== false);
});

renderArming();
renderShortcut();
renderConnection();
render();
