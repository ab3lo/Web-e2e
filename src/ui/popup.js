const $ = (selector) => document.querySelector(selector);
const send = (message) => chrome.runtime.sendMessage(message);
const ARMED_KEY = 'armed';

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab ?? null;
}

// Proves whether the content script is actually running in the tab in front of you.
// If this says "not connected", no amount of shortcut pressing will work.
async function renderConnection() {
  const line = $('#connection');
  const inject = $('#inject');
  let tab;
  try {
    tab = await activeTab();
    const reply = await chrome.tabs.sendMessage(tab.id, { type: 'ping' });
    if (!reply?.ok) throw new Error('no reply');
    line.dataset.state = 'ok';
    line.textContent = reply.peer
      ? `Connected · ${reply.peer.handle}`
      : 'Connected · open a 1:1 chat';
    inject.hidden = true;
    if (typeof reply.armed === 'boolean') showArmed(reply.armed);
  } catch {
    line.dataset.state = 'bad';
    const where = tab?.url ? new URL(tab.url).host : 'no tab';
    line.textContent = `Not connected · ${where}`;
    inject.hidden = !tab?.id;
  }
}

function showArmed(on) {
  const button = $('#arming');
  button.dataset.on = String(on);
  button.setAttribute('aria-pressed', String(on));
  button.querySelector('.state').textContent = on ? 'On' : 'Off';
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
  list.replaceChildren();
  if (status.peers.length === 0) {
    const item = document.createElement('li');
    item.className = 'empty';
    item.textContent = 'No peers yet. Send a message to start a handshake.';
    list.append(item);
    return;
  }

  for (const peer of status.peers) {
    const item = document.createElement('li');
    const who = document.createElement('b');
    who.textContent = peer.handle;
    const meta = document.createElement('span');
    meta.textContent = `${peer.platform} · ${peer.fingerprint ?? 'invite pending'}`;
    item.append(who, meta);
    if (peer.keyChanged) {
      const warn = document.createElement('em');
      warn.textContent = 'key changed — wipe to reset';
      item.append(warn);
    }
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
    $('#connection').textContent = `Refused · ${error?.message ?? 'injection failed'}`;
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

$('#wipe').addEventListener('click', async () => {
  if (!confirm('Delete all Web-e2e keys, sessions and cached messages?')) return;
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
