// Service worker: owns keys, sessions and storage. Content scripts never see plaintext keys.
import {
  KeyHelper, SessionBuilder, SessionCipher, SignalProtocolAddress, setWebCrypto,
} from '@privacyresearch/libsignal-protocol-typescript';
import {
  ab, b64url, decode, encode, fingerprint, peerKey, randomId, sameKey, unb64url,
} from './shared.js';
import { all, clearAll, get, pruneCache, put, signalStore } from './store.js';

// libsignal looks for `window.crypto`, which does not exist in a worker.
setWebCrypto(self.crypto);

// The armed flag belongs to the browser, not to a page: the command and the popup
// both write it here, and every content script follows it through storage events.
const ARMED_KEY = 'armed';
const TARGETS = ['https://web.whatsapp.com/*', 'https://www.instagram.com/*'];
let lastToggle = 0;

async function armedState() {
  try {
    return (await chrome.storage.local.get(ARMED_KEY))?.[ARMED_KEY] !== false;
  } catch {
    return true;
  }
}

// Declarative injection misses tabs that were already open, and the command can be
// pressed while one of them is focused. Push the script in and let its own guard
// make repeat injections harmless.
async function injectOpenTabs() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: TARGETS });
  } catch {
    return;
  }
  await Promise.all(tabs.map(async (tab) => {
    if (!tab.id) return;
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    } catch {
      // Restricted page or no access yet; the next navigation handles it.
    }
  }));
}

async function toggleArmed() {
  const now = Date.now();
  // A single keystroke can be reported by both the command and the page, always
  // within a few milliseconds. Keep the window short so a fast second press counts.
  if (now - lastToggle < 80) return;
  lastToggle = now;
  try {
    await chrome.storage.local.set({ [ARMED_KEY]: !(await armedState()) });
  } catch {
    // Storage is unavailable; nothing sensible to do.
  }
}

if (chrome.commands?.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    if (command === 'toggle') void toggleArmed();
  });
}

chrome.runtime.onInstalled.addListener(() => void injectOpenTabs());
chrome.runtime.onStartup.addListener(() => void injectOpenTabs());

const ready = ensureIdentity();

async function ensureIdentity() {
  if (await get('meta', 'identity')) return undefined;
  const identity = await KeyHelper.generateIdentityKeyPair();
  const signed = await KeyHelper.generateSignedPreKey(identity, 1);
  await put('meta', {
    ikPub: new Uint8Array(identity.pubKey),
    ikPriv: new Uint8Array(identity.privKey),
    regId: KeyHelper.generateRegistrationId(),
    spkId: 1,
    spkPub: new Uint8Array(signed.keyPair.pubKey),
    spkPriv: new Uint8Array(signed.keyPair.privKey),
    spkSig: new Uint8Array(signed.signature),
  }, 'identity');
  return undefined;
}

const addressOf = (peer) => new SignalProtocolAddress(peerKey(peer.platform, peer.handle), 1);

async function ownInvite() {
  const id = await get('meta', 'identity');
  return {
    t: 'inv', v: 1, id: randomId(), rid: id.regId,
    ik: b64url(id.ikPub), spk: id.spkId, pk: b64url(id.spkPub), sig: b64url(id.spkSig),
  };
}

function validInvite(inv) {
  try {
    return inv?.t === 'inv' && inv.v === 1 && Number.isInteger(inv.rid)
      && unb64url(inv.ik).length === 33
      && unb64url(inv.pk).length === 33
      && unb64url(inv.sig).length === 64;
  } catch {
    return false;
  }
}

function deviceOf(inv) {
  return {
    identityKey: ab(unb64url(inv.ik)),
    registrationId: inv.rid,
    signedPreKey: {
      keyId: inv.spk,
      publicKey: ab(unb64url(inv.pk)),
      signature: ab(unb64url(inv.sig)),
    },
  };
}

async function establish(peer) {
  const key = peerKey(peer.platform, peer.handle);
  const row = await get('peers', key);
  if (!row?.bundle) return { ok: false, code: 'no-bundle' };
  if (row.keyChanged) return { ok: false, code: 'key-changed' };

  const address = addressOf(peer);
  const cipher = new SessionCipher(signalStore, address);
  if (await cipher.hasOpenSession()) return { ok: true };
  await new SessionBuilder(signalStore, address).processPreKey(deviceOf(row.bundle));
  return { ok: true };
}

async function encryptText(peer, text) {
  const prepared = await establish(peer);
  if (!prepared.ok) return prepared;
  const cipher = new SessionCipher(signalStore, addressOf(peer));
  const message = await cipher.encrypt(new TextEncoder().encode(text).buffer);
  return {
    ok: true,
    id: randomId(),
    ty: message.type,
    body: b64url(Uint8Array.from(message.body, (c) => c.charCodeAt(0))),
  };
}

async function decryptText(peer, payload) {
  const key = peerKey(peer.platform, peer.handle);
  if (!(await get('peers', key))?.bundle) return { ok: false, code: 'no-bundle' };
  const cipher = new SessionCipher(signalStore, addressOf(peer));
  const bytes = unb64url(payload.b);
  const plain = payload.ty === 3
    ? await cipher.decryptPreKeyWhisperMessage(ab(bytes))
    : await cipher.decryptWhisperMessage(ab(bytes));
  return { ok: true, text: new TextDecoder().decode(plain) };
}

// Upper bound on the encoded frame: base64 inflates 4/3, plus Signal's per-message
// overhead and the JSON envelope. Generous on purpose — it only skips work that cannot
// possibly fit, and the exact check still runs after encryption.
function probablyTooLong(text, max) {
  return (text.length * 4) / 3 + 160 > max;
}

async function onEncrypt({ peer, text, maxLen }) {
  if (!peer?.platform || !peer?.handle || typeof text !== 'string' || !text.trim()) {
    return { ok: false, code: 'bad-request' };
  }
  const max = Math.min(Math.max(Number(maxLen) || 4000, 400), 8000);
  if (probablyTooLong(text, max)) return { ok: false, code: 'too-long', max };

  const key = peerKey(peer.platform, peer.handle);
  const row = await get('peers', key);
  if (row?.keyChanged) return { ok: false, code: 'key-changed' };

  if (!row?.bundle) {
    if (!row) {
      await put('peers', {
        key, platform: peer.platform, handle: peer.handle,
        display: peer.display ?? peer.handle, created: Date.now(), lastSeen: Date.now(),
      });
    }
    // The handshake marker is set by `delivered`, not here: a frame that never left
    // the box must not silence our reply to the peer's own invite.
    return { ok: true, mode: 'invite', frame: encode(await ownInvite()) };
  }

  let result;
  try {
    result = await encryptText(peer, text);
  } catch (error) {
    return { ok: false, code: 'encrypt-failed', detail: String(error?.message ?? error) };
  }
  if (!result.ok) return result;

  const frame = encode({ t: 'msg', id: result.id, ty: result.ty, b: result.body });
  if (frame.length > max) return { ok: false, code: 'too-long', max };

  await put('cache', { id: result.id, peer: key, text, ts: Date.now() });
  await pruneCache();
  return { ok: true, mode: 'send', frame };
}

// Called by the content script only once the frame has actually left the composer.
async function onDelivered({ peer }) {
  if (!peer?.platform || !peer?.handle) return { ok: false, code: 'bad-request' };
  await put('meta', '1', `sent:${peerKey(peer.platform, peer.handle)}`);
  return { ok: true };
}

async function onFrame({ peer, frame }) {
  if (!peer?.platform || !peer?.handle || typeof frame !== 'string') {
    return { ok: false, code: 'bad-request' };
  }
  const payload = decode(frame)?.payload;
  if (!payload) return { ok: false, code: 'bad-frame' };
  const key = peerKey(peer.platform, peer.handle);

  if (payload.t === 'inv') {
    if (!validInvite(payload)) return { ok: false, code: 'bad-invite' };
    const ik = unb64url(payload.ik);

    // Our own invite, echoed back into the thread we just sent it in.
    const me = await get('meta', 'identity');
    if (sameKey(new Uint8Array(me.ikPub), ik)) return { ok: true, handshake: true, self: true };

    const row = await get('peers', key);
    if (row?.ik && !sameKey(new Uint8Array(row.ik), ik)) {
      await put('peers', { ...row, keyChanged: true, lastSeen: Date.now() });
      return { ok: false, code: 'key-changed' };
    }
    // A row may already exist from sending them an invite; it has no bundle yet.
    await put('peers', {
      ...row, key, platform: peer.platform, handle: peer.handle,
      display: peer.display ?? row?.display ?? peer.handle,
      created: row?.created ?? Date.now(),
      ik, bundle: payload, lastSeen: Date.now(),
    });

    // Reply at most once per peer: the marker is written only after the reply frame
    // has actually been delivered (see `onDelivered`), so a failed send still lets us
    // answer the next invite instead of going permanently mute.
    if (await get('meta', `sent:${key}`)) return { ok: true, handshake: true };

    let established;
    try {
      established = await establish(peer);
    } catch {
      return { ok: false, code: 'handshake-failed' };
    }
    if (!established.ok) return established;
    return { ok: true, handshake: true, reply: encode(await ownInvite()) };
  }

  if (payload.t !== 'msg') return { ok: false, code: 'bad-frame' };

  // Our own outgoing frames and re-rendered bubbles resolve from cache; Signal
  // message keys are single-use.
  const cached = await get('cache', payload.id);
  if (cached && cached.peer === key) return { ok: true, text: cached.text };

  let result;
  try {
    result = await decryptText(peer, payload);
  } catch {
    return { ok: false, code: 'decrypt-failed' };
  }
  if (!result.ok) return result;
  await put('cache', { id: payload.id, peer: key, text: result.text, ts: Date.now() });
  await pruneCache();
  return result;
}

async function onStatus() {
  const identity = await get('meta', 'identity');
  const peers = await all('peers');
  return {
    ok: true,
    fingerprint: identity ? await fingerprint(identity.ikPub) : null,
    peers: await Promise.all(peers.map(async (row) => ({
      key: row.key,
      platform: row.platform,
      handle: row.handle,
      fingerprint: row.ik ? await fingerprint(new Uint8Array(row.ik)) : null,
      keyChanged: Boolean(row.keyChanged),
    }))),
  };
}

async function onWipe() {
  await clearAll();
  await ensureIdentity();
  return { ok: true };
}

function route(message) {
  switch (message?.type) {
    case 'status': return onStatus();
    case 'encrypt': return onEncrypt(message);
    case 'frame': return onFrame(message);
    case 'wipe': return onWipe();
    case 'delivered': return onDelivered(message);
    case 'toggle': return toggleArmed().then(async () => ({ ok: true, armed: await armedState() }));
    default: return Promise.resolve({ ok: false, code: 'bad-request' });
  }
}

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  ready.then(() => route(message)).then(
    (result) => respond(result),
    (error) => respond({ ok: false, code: 'internal', detail: String(error?.message ?? error) }),
  );
  return true;
});
