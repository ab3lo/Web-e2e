// Service worker: owns keys, sessions and storage. Content scripts never see plaintext keys.
import {
  KeyHelper, SessionBuilder, SessionCipher, SignalProtocolAddress, setWebCrypto,
} from '@privacyresearch/libsignal-protocol-typescript';
import {
  ab, b64url, decode, encode, fingerprint, peerKey, randomId, sameKey, unb64url,
} from './shared.js';
import { all, clearAll, del, get, pruneCache, put, signalStore } from './store.js';

// libsignal looks for `window.crypto`, which does not exist in a worker.
setWebCrypto(self.crypto);

// The armed flag belongs to the browser, not to a page: the command and the popup
// both write it here, and every content script follows it through storage events.
const ARMED_KEY = 'armed';
const TARGETS = [
  'https://web.whatsapp.com/*',
  'https://www.instagram.com/*',
  'https://www.messenger.com/*',
  'https://www.facebook.com/*',
  'https://web.telegram.org/*',
  'https://x.com/*',
  'https://twitter.com/*',
];
const SHORTCUT_DEDUPE_MS = 150;
let lastToggle = 0;
let lastShortcutSource = '';
let lastShortcutAt = 0;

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
  // Two dispatch paths for the same physical key can arrive microseconds apart;
  // keep the coalescing window short so a fast second press still counts.
  if (now - lastToggle < 80) return;
  lastToggle = now;
  try {
    await chrome.storage.local.set({ [ARMED_KEY]: !(await armedState()) });
  } catch {
    // Storage is unavailable; nothing sensible to do.
  }
}

// One physical keypress can be reported by both Chrome's command binding and the
// page's own keydown listener. Each source flips immediately; only the *other*
// source arriving within the dedupe window is treated as the same keypress. Two
// real presses (even 200 ms apart) both count, and either path works alone.
async function shortcutToggle(source) {
  const now = Date.now();
  if (lastShortcutSource && lastShortcutSource !== source
    && now - lastShortcutAt < SHORTCUT_DEDUPE_MS) {
    return { ok: true, suppressed: true, armed: await armedState() };
  }
  lastShortcutSource = source;
  lastShortcutAt = now;
  await toggleArmed();
  return { ok: true, armed: await armedState() };
}

if (chrome.commands?.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    if (command !== 'toggle') return;
    void shortcutToggle('command');
  });
}

chrome.runtime.onInstalled.addListener(() => void injectOpenTabs());
chrome.runtime.onStartup.addListener(() => void injectOpenTabs());

const ready = ensureIdentity();

function hasIdentity(id) {
  try {
    return Boolean(id) && Number.isInteger(id.regId) && Number.isInteger(id.spkId)
      && new Uint8Array(id.ikPub).byteLength === 33
      && new Uint8Array(id.ikPriv).byteLength === 32
      && new Uint8Array(id.spkPub).byteLength === 33
      && new Uint8Array(id.spkPriv).byteLength === 32
      && new Uint8Array(id.spkSig).byteLength === 64;
  } catch {
    return false;
  }
}

async function ensureIdentity() {
  const existing = await get('meta', 'identity');
  if (hasIdentity(existing)) return undefined;
  // A missing or damaged identity cannot anchor stored sessions: rebuild from scratch.
  await clearAll();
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
const addressKey = (peer) => addressOf(peer).toString();
const sentKey = (key) => `sent:${key}`;
const repliedKey = (key) => `replied:${key}`;
const healKey = (key) => `heal:${key}`;
const HEAL_COOLDOWN_MS = 15000;

// Drop a peer's ratchet and per-peer handshake bookkeeping. With `forgetKey`, also
// drop the cached key material so the next invite starts a fresh trust-on-first-use
// exchange. The peer row stays, so the contact never vanishes from the popup.
async function healPeer(peer, { forgetKey = false } = {}) {
  const key = peerKey(peer.platform, peer.handle);
  await Promise.all([
    del('sessions', addressKey(peer)),
    del('meta', repliedKey(key)),
  ]);
  if (!forgetKey) return;
  await del('meta', sentKey(key));
  const row = await get('peers', key);
  if (!row) return;
  const next = { ...row };
  delete next.keyChanged;
  delete next.ik;
  delete next.bundle;
  delete next.invId;
  next.rekeyedAt = Date.now();
  await put('peers', next);
}

// Start a fresh handshake for one peer on our own: drop the stale ratchet, keep
// the contact, and emit one new invite. Cooldown-limited so a backlog of old
// ciphertext frames cannot fire a burst of invites.
async function resyncFrame(peer) {
  if (!(await claimHeal(peer))) return null;
  const key = peerKey(peer.platform, peer.handle);
  await healPeer(peer);
  await del('meta', sentKey(key));
  if (!(await get('peers', key))) {
    await put('peers', {
      key, platform: peer.platform, handle: peer.handle,
      display: peer.display ?? peer.handle, created: Date.now(), lastSeen: Date.now(),
      rekeyedAt: Date.now(),
    });
  }
  return encode(await ownInvite());
}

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

// Wait out the cooldown between automatic re-handshakes for one peer. Keeps a
// rendered backlog of old ciphertext frames from firing a burst of invites while
// still recovering on the first genuinely broken message.
async function claimHeal(peer) {
  const key = peerKey(peer.platform, peer.handle);
  const now = Date.now();
  const last = Number(await get('meta', healKey(key))) || 0;
  if (now - last < HEAL_COOLDOWN_MS) return false;
  await put('meta', now, healKey(key));
  return true;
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
  let row = await get('peers', key);
  if (row?.keyChanged) {
    await healPeer(peer, { forgetKey: true });
    row = await get('peers', key);
  }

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
  } catch {
    // Stale or damaged ratchet: rebuild from the stored bundle and retry once so
    // the user's send still goes out encrypted.
    await healPeer(peer);
    try {
      result = await encryptText(peer, text);
    } catch {
      result = { ok: false, code: 'encrypt-failed' };
    }
  }
  if (!result.ok) {
    // Key material itself is unusable: drop it and invite again automatically.
    await healPeer(peer, { forgetKey: true });
    return { ok: true, mode: 'invite', frame: encode(await ownInvite()) };
  }

  const frame = encode({ t: 'msg', id: result.id, ty: result.ty, b: result.body });
  if (frame.length > max) return { ok: false, code: 'too-long', max };

  await put('cache', { id: result.id, peer: key, text, ts: Date.now() });
  await pruneCache();
  return { ok: true, mode: 'send', frame };
}

// Called by the content script only once the frame has actually left the composer.
async function onDelivered({ peer }) {
  if (!peer?.platform || !peer?.handle) return { ok: false, code: 'bad-request' };
  await put('meta', '1', sentKey(peerKey(peer.platform, peer.handle)));
  return { ok: true };
}

async function onInvite(peer, payload) {
  const ik = unb64url(payload.ik);
  const me = await get('meta', 'identity');
  if (sameKey(new Uint8Array(me.ikPub), ik)) return { ok: true, handshake: true, self: true };

  const key = peerKey(peer.platform, peer.handle);
  const row = await get('peers', key);
  const identityChanged = Boolean(row?.ik) && !sameKey(new Uint8Array(row.ik), ik);
  const fresh = !row?.bundle || identityChanged || row.invId !== payload.id;

  const next = {
    ...row, key, platform: peer.platform, handle: peer.handle,
    display: peer.display ?? row?.display ?? peer.handle,
    created: row?.created ?? Date.now(),
    ik, bundle: payload, invId: payload.id, lastSeen: Date.now(),
  };
  delete next.keyChanged;
  await put('peers', next);

  // A new client (key change) has never seen our invite, so answer it from scratch.
  if (identityChanged) {
    await Promise.all([del('meta', sentKey(key)), del('meta', repliedKey(key))]);
  }
  if (fresh) {
    // A fresh invite id means the peer rebuilt its side; match it with a clean session.
    await del('sessions', addressKey(peer));
    try {
      const established = await establish(peer);
      if (!established.ok) return established;
    } catch {
      return { ok: false, code: 'handshake-failed' };
    }
  }

  // Reply at most once per peer invite id and at most once per peer until a reset:
  // the marker is written only after the reply frame has actually been delivered.
  if (await get('meta', sentKey(key))) return { ok: true, handshake: true };
  if ((await get('meta', repliedKey(key))) === payload.id) return { ok: true, handshake: true };
  await put('meta', payload.id, repliedKey(key));
  return { ok: true, handshake: true, reply: encode(await ownInvite()) };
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
    return onInvite(peer, payload);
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
    const resync = await resyncFrame(peer);
    return { ok: false, code: 'decrypt-failed', ...(resync ? { resync } : {}) };
  }
  if (!result.ok) {
    // Ciphertext from a peer we have no key for (post-wipe, missed invite, or a
    // fresh install): begin the handshake on our own instead of stalling.
    if (result.code === 'no-bundle') {
      const resync = await resyncFrame(peer);
      return { ...result, ...(resync ? { resync } : {}) };
    }
    return result;
  }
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
      display: row.display ?? row.handle,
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

// One peer's messages run in order. Without this an invite landing while a send
// confirmation is in flight can see a half-updated handshake marker and skip its
// reply. Failures never poison the queue.
const peerQueues = new Map();
function perPeer(peer, work) {
  if (!peer?.platform || !peer?.handle) return work();
  const key = peerKey(peer.platform, peer.handle);
  const run = (peerQueues.get(key) ?? Promise.resolve()).then(work);
  const tail = run.then(() => {}, () => {});
  peerQueues.set(key, tail);
  tail.then(() => { if (peerQueues.get(key) === tail) peerQueues.delete(key); });
  return run;
}

function route(message) {
  switch (message?.type) {
    case 'status': return onStatus();
    case 'encrypt': return perPeer(message.peer, () => onEncrypt(message));
    case 'frame': return perPeer(message.peer, () => onFrame(message));
    case 'wipe': return onWipe();
    case 'delivered': return perPeer(message.peer, () => onDelivered(message));
    case 'toggle':
      return toggleArmed().then(async () => ({ ok: true, armed: await armedState() }));
    case 'shortcut': return shortcutToggle('page');
    default: return Promise.resolve({ ok: false, code: 'bad-request' });
  }
}

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  ready.then(async () => {
    await ensureIdentity();
    return route(message);
  }).then(
    (result) => respond(result),
    (error) => respond({ ok: false, code: 'internal', detail: String(error?.message ?? error) }),
  );
  return true;
});
