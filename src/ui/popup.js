const $ = (selector) => document.querySelector(selector);
const send = (message) => chrome.runtime.sendMessage(message);
const ARMED_KEY = 'armed';

async function renderArming() {
  const stored = await chrome.storage.local.get(ARMED_KEY).catch(() => ({}));
  const on = stored?.[ARMED_KEY] !== false;
  const button = $('#arming');
  button.dataset.on = String(on);
  button.setAttribute('aria-pressed', String(on));
  button.querySelector('.state').textContent = on ? 'On' : 'Off';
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

$('#arming').addEventListener('click', async () => {
  const stored = await chrome.storage.local.get(ARMED_KEY).catch(() => ({}));
  await chrome.storage.local.set({ [ARMED_KEY]: stored?.[ARMED_KEY] === false });
  await renderArming();
});

$('#wipe').addEventListener('click', async () => {
  if (!confirm('Delete all Web-e2e keys, sessions and cached messages?')) return;
  await send({ type: 'wipe' });
  await render();
});

renderArming();
render();
