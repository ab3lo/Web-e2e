// Service worker: owns keys, sessions and storage. Content scripts never see plaintext keys.
import {
  KeyHelper, SessionBuilder, SessionCipher, SignalProtocolAddress, setWebCrypto,
} from '@privacyresearch/libsignal-protocol-typescript';
import {
  ab, b64url, decode, encode, fingerprint, peerKey, randomId, sameKey, unb64url,
} from './shared.js';
import { all, clearAll, get, put, signalStore } from './store.js';

// libsignal looks for `window.crypto`, which does not exist in a worker.
setWebCrypto(self.crypto);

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

async function onEncrypt({ peer, text, maxLen }) {
  if (!peer?.platform || !peer?.handle || typeof text !== 'string' || !text.trim()) {
    return { ok: false, code: 'bad-request' };
  }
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
    await put('meta', '1', `sent:${key}`);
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
  const max = Math.min(Math.max(Number(maxLen) || 4000, 400), 8000);
  if (frame.length > max) return { ok: false, code: 'too-long', max };

  await put('cache', { id: result.id, peer: key, text, ts: Date.now() });
  return { ok: true, mode: 'send', frame };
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

    // Reply at most once per peer, and only to the first invite. A re-rendered
    // invite bubble must never re-handshake and replace a live session.
    if (await get('meta', `sent:${key}`)) return { ok: true, handshake: true };
    await put('meta', '1', `sent:${key}`);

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
