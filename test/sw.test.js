// Exercises the service worker the popup actually talks to: identity creation,
// the invite path, handshake markers, and the toggle.
import { beforeAll, describe, expect, test } from 'bun:test';
import 'fake-indexeddb/auto';
import { KeyHelper, SessionBuilder, SessionCipher, SignalProtocolAddress } from '@privacyresearch/libsignal-protocol-typescript';
import { ab, b64url, decode, encode, isFrame, randomId, sameKey, unb64url } from '../src/shared.js';
import { del, put } from '../src/store.js';

const storage = {};
const listeners = [];
const commandListeners = [];

globalThis.self = globalThis;
globalThis.chrome = {
  runtime: {
    onMessage: { addListener: (fn) => listeners.push(fn) },
    onInstalled: { addListener: () => {} },
    onStartup: { addListener: () => {} },
  },
  commands: {
    onCommand: { addListener: (fn) => commandListeners.push(fn) },
  },
  storage: {
    local: {
      get: async (keys) => {
        if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, storage[k]]));
        if (keys == null) return { ...storage };
        return { [keys]: storage[keys] };
      },
      set: async (values) => { Object.assign(storage, values); },
    },
  },
  tabs: { query: async () => [] },
  scripting: { executeScript: async () => {} },
};

const ask = (message) => new Promise((resolve) => {
  for (const fn of listeners) fn(message, {}, resolve);
});

const peer = { platform: 'whatsapp', handle: '+15551234567', display: '+15551234567' };
const other = { platform: 'whatsapp', handle: '+15559998888', display: '+15559998888' };
let otherInvite;

// A well-formed invite from somebody else, generated the way a real peer would.
async function inviteFrom(someone) {
  const identity = await KeyHelper.generateIdentityKeyPair();
  const signed = await KeyHelper.generateSignedPreKey(identity, 1);
  return encode({
    t: 'inv',
    v: 1,
    id: 'deadbeefdeadbeef',
    rid: KeyHelper.generateRegistrationId(),
    ik: b64url(identity.pubKey),
    spk: 1,
    pk: b64url(signed.keyPair.pubKey),
    sig: b64url(signed.signature),
    who: someone,
  });
}

// A complete peer device so the worker can be tested against real Signal traffic.
async function makeRemote(handle) {
  const identity = await KeyHelper.generateIdentityKeyPair();
  const signed = await KeyHelper.generateSignedPreKey(identity, 1);
  const registrationId = KeyHelper.generateRegistrationId();
  const sessions = new Map();
  const trusted = new Map();
  const store = {
    async getIdentityKeyPair() { return { pubKey: ab(identity.pubKey), privKey: ab(identity.privKey) }; },
    async getLocalRegistrationId() { return registrationId; },
    async isTrustedIdentity(name, key) {
      const known = trusted.get(name);
      if (!known) { trusted.set(name, new Uint8Array(key)); return true; }
      return sameKey(known, new Uint8Array(key));
    },
    async saveIdentity(name, key) { trusted.set(name, new Uint8Array(key)); return false; },
    async loadPreKey() { return undefined; },
    async storePreKey() {},
    async removePreKey() {},
    async loadSession(name) { return sessions.get(name); },
    async storeSession(name, record) { sessions.set(name, record); },
    async removeSession(name) { sessions.delete(name); },
    async loadSignedPreKey() { return { pubKey: ab(signed.keyPair.pubKey), privKey: ab(signed.keyPair.privKey) }; },
    async storeSignedPreKey() {},
    async removeSignedPreKey() {},
  };
  const address = new SignalProtocolAddress('web-e2e', 1);
  const invite = encode({
    t: 'inv', v: 1, id: randomId(), rid: registrationId,
    ik: b64url(identity.pubKey), spk: 1, pk: b64url(signed.keyPair.pubKey),
    sig: b64url(signed.signature),
  });
  return {
    handle,
    invite,
    peer: { platform: 'whatsapp', handle, display: handle },
    reset() { sessions.clear(); },
    trustOurInvite(frame) {
      const inv = decode(frame)?.payload;
      return new SessionBuilder(store, address).processPreKey({
        identityKey: ab(unb64url(inv.ik)),
        registrationId: inv.rid,
        signedPreKey: {
          keyId: inv.spk,
          publicKey: ab(unb64url(inv.pk)),
          signature: ab(unb64url(inv.sig)),
        },
      });
    },
    async encrypt(text) {
      const message = await new SessionCipher(store, address).encrypt(new TextEncoder().encode(text).buffer);
      return { type: message.type, body: message.body };
    },
    async decrypt(payload) {
      const cipher = new SessionCipher(store, address);
      const bytes = unb64url(payload.b);
      const plain = payload.ty === 3
        ? await cipher.decryptPreKeyWhisperMessage(ab(bytes))
        : await cipher.decryptWhisperMessage(ab(bytes));
      return new TextDecoder().decode(plain);
    },
  };
}

const msgFrame = (plain, id = randomId()) => encode({
  t: 'msg', id, ty: plain.type, b: b64url(Uint8Array.from(plain.body, (c) => c.charCodeAt(0))),
});

beforeAll(async () => {
  await import('../src/sw.js');
});

describe('service worker', () => {
  test('creates an identity and reports a fingerprint', async () => {
    const status = await ask({ type: 'status' });
    expect(status.ok).toBe(true);
    expect(status.fingerprint).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
    expect(status.peers).toEqual([]);
  });

  test('an unknown peer gets an invite, not ciphertext', async () => {
    const result = await ask({ type: 'encrypt', peer, text: 'hello', maxLen: 4000 });
    expect(result.ok).toBe(true);
    expect(result.mode).toBe('invite');
    expect(isFrame(result.frame)).toBe(true);
    expect(decode(result.frame)?.payload).toMatchObject({ t: 'inv', v: 1 });
    expect(result.frame.length).toBeLessThan(4000);
  });

  test('invites are stable rather than regenerated per send', async () => {
    const first = decode((await ask({ type: 'encrypt', peer, text: 'again', maxLen: 4000 })).frame).payload;
    const second = decode((await ask({ type: 'encrypt', peer, text: 'again', maxLen: 4000 })).frame).payload;
    expect(second.ik).toBe(first.ik);
  });

  test('an over-long message is refused before the ratchet moves', async () => {
    const result = await ask({ type: 'encrypt', peer, text: 'x'.repeat(5000), maxLen: 4000 });
    expect(result).toMatchObject({ ok: false, code: 'too-long', max: 4000 });
  });

  test('our own invite echoed into the chat is not treated as a peer key', async () => {
    const frame = (await ask({ type: 'encrypt', peer, text: 'echo', maxLen: 4000 })).frame;
    const result = await ask({ type: 'frame', peer, frame });
    expect(result).toMatchObject({ ok: true, handshake: true, self: true });
  });

  test('an unanswered peer invite earns a reply', async () => {
    otherInvite = await inviteFrom(other.handle);
    const result = await ask({ type: 'frame', peer: other, frame: otherInvite });
    expect(result.ok).toBe(true);
    expect(result.handshake).toBe(true);
    expect(isFrame(result.reply)).toBe(true);
    expect(decode(result.reply)?.payload).toMatchObject({ t: 'inv' });
  });

  test('once our reply is delivered, their invite is never answered twice', async () => {
    const confirmed = await ask({ type: 'delivered', peer: other });
    expect(confirmed).toMatchObject({ ok: true });

    const again = await ask({ type: 'frame', peer: other, frame: otherInvite });
    expect(again).toMatchObject({ ok: true, handshake: true });
    expect(again.reply).toBeUndefined();
  });

  test('toggle writes the shared armed flag and debounces the double fire', async () => {
    const off = await ask({ type: 'toggle' });
    expect(off).toMatchObject({ ok: true, armed: false });
    expect(storage.armed).toBe(false);

    // The command and the page both report the same keypress; only one counts.
    const duplicate = await ask({ type: 'toggle' });
    expect(duplicate).toMatchObject({ ok: true, armed: false });

    await Bun.sleep(320);
    const on = await ask({ type: 'toggle' });
    expect(on).toMatchObject({ ok: true, armed: true });
    expect(storage.armed).toBe(true);
  });

  test('the page shortcut toggles immediately even when the command is bound', async () => {
    storage.armed = true;
    await Bun.sleep(160);
    const result = await ask({ type: 'shortcut' });
    expect(result).toMatchObject({ ok: true, armed: false });
    expect(storage.armed).toBe(false);
    await Bun.sleep(160);
  });

  test('the real command and the page event for one keypress flip only once', async () => {
    storage.armed = true;
    await Bun.sleep(160);
    // Page listener reaches the worker first, browser command follows.
    await ask({ type: 'shortcut' });
    for (const listener of commandListeners) listener('toggle');
    await Bun.sleep(50);
    expect(storage.armed).toBe(false);

    // Reverse order on the next press, still one flip.
    await Bun.sleep(160);
    for (const listener of commandListeners) listener('toggle');
    const late = await ask({ type: 'shortcut' });
    expect(late).toMatchObject({ ok: true, suppressed: true, armed: true });
    expect(storage.armed).toBe(true);
    await Bun.sleep(160);
  });

  test('page-only and command-only keypresses both work when the other path is missing', async () => {
    // Page-only path (command unbound, conflict, or browser swallowed it).
    storage.armed = true;
    await Bun.sleep(160);
    const one = await ask({ type: 'shortcut' });
    expect(one).toMatchObject({ ok: true, armed: false });
    await Bun.sleep(160);
    // Command-only path (focus outside the page or page stopped keydown).
    for (const listener of commandListeners) listener('toggle');
    await Bun.sleep(40);
    expect(storage.armed).toBe(true);
    await Bun.sleep(160);
  });

  test('two quick physical presses both toggle', async () => {
    storage.armed = true;
    await Bun.sleep(160);
    await ask({ type: 'shortcut' });
    expect(storage.armed).toBe(false);
    await Bun.sleep(170);
    await ask({ type: 'shortcut' });
    expect(storage.armed).toBe(true);
    await Bun.sleep(160);
  });

  test('wipe clears peers and leaves a fresh identity behind', async () => {
    await ask({ type: 'wipe' });
    const status = await ask({ type: 'status' });
    expect(status.ok).toBe(true);
    expect(status.peers).toEqual([]);
    expect(status.fingerprint).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
  });

  test('a changed peer key auto-repins and gets a fresh invite back', async () => {
    const first = await makeRemote('+15550000001');
    const hello = await ask({ type: 'frame', peer: first.peer, frame: first.invite });
    expect(hello.ok).toBe(true);
    expect(isFrame(hello.reply)).toBe(true);
    await ask({ type: 'delivered', peer: first.peer });

    // Same handle, brand-new install: auto-repin without a wipe or a refusal.
    const second = await makeRemote('+15550000001');
    const changed = await ask({ type: 'frame', peer: second.peer, frame: second.invite });
    expect(changed.ok).toBe(true);
    expect(changed.code).toBeUndefined();
    expect(isFrame(changed.reply)).toBe(true);

    const status = await ask({ type: 'status' });
    expect(status.peers.find((p) => p.handle === '+15550000001').keyChanged).toBeFalsy();

    const sent = await ask({ type: 'encrypt', peer: second.peer, text: 'fresh hello', maxLen: 4000 });
    expect(sent).toMatchObject({ ok: true, mode: 'send' });
    expect(await second.decrypt(decode(sent.frame).payload)).toBe('fresh hello');
  });

  test('a broken session auto-resyncs once and recovers the next message', async () => {
    const remote = await makeRemote('+15550000002');
    const hello = await ask({ type: 'frame', peer: remote.peer, frame: remote.invite });
    expect(hello.ok).toBe(true);
    expect(isFrame(hello.reply)).toBe(true);
    await ask({ type: 'delivered', peer: remote.peer });
    await remote.trustOurInvite(hello.reply);

    const first = await ask({ type: 'frame', peer: remote.peer, frame: msgFrame(await remote.encrypt('first')) });
    expect(first).toMatchObject({ ok: true, text: 'first' });

    // Finish the handshake so the peer moves off repeated prekey frames.
    const ack = await ask({ type: 'encrypt', peer: remote.peer, text: 'ack', maxLen: 4000 });
    expect(ack).toMatchObject({ ok: true, mode: 'send' });
    expect(await remote.decrypt(decode(ack.frame).payload)).toBe('ack');

    await put('sessions', '{broken json', 'whatsapp:+15550000002.1');

    const broken = await ask({ type: 'frame', peer: remote.peer, frame: msgFrame(await remote.encrypt('second')) });
    expect(broken).toMatchObject({ ok: false, code: 'decrypt-failed' });
    expect(isFrame(broken.resync)).toBe(true);

    // Cooldown keeps a stale/re-rendered backlog from firing a burst of invites.
    const during = await ask({ type: 'frame', peer: remote.peer, frame: msgFrame(await remote.encrypt('third')) });
    expect(during).toMatchObject({ ok: false, code: 'decrypt-failed' });
    expect(during.resync).toBeUndefined();

    // Peer answers the resync invite by rebuilding its own session.
    remote.reset();
    await remote.trustOurInvite(broken.resync);
    const healed = await remote.encrypt('recovered');
    expect(healed.type).toBe(3);
    const result = await ask({ type: 'frame', peer: remote.peer, frame: msgFrame(healed) });
    expect(result).toMatchObject({ ok: true, text: 'recovered' });
  });

  test('a corrupt ratchet is rebuilt automatically on send', async () => {
    const remote = await makeRemote('+15550000003');
    const hello = await ask({ type: 'frame', peer: remote.peer, frame: remote.invite });
    expect(hello.ok).toBe(true);
    await ask({ type: 'delivered', peer: remote.peer });
    await put('sessions', '{broken json', 'whatsapp:+15550000003.1');

    const sent = await ask({ type: 'encrypt', peer: remote.peer, text: 'still encrypted', maxLen: 4000 });
    expect(sent).toMatchObject({ ok: true, mode: 'send' });
    expect(await remote.decrypt(decode(sent.frame).payload)).toBe('still encrypted');
  });

  test('ciphertext from an unknown peer starts the handshake on its own', async () => {
    const remote = await makeRemote('+15550000004');
    const stray = encode({ t: 'msg', id: randomId(), ty: 1, b: b64url(new Uint8Array([1, 2, 3])) });
    const result = await ask({ type: 'frame', peer: remote.peer, frame: stray });
    expect(result).toMatchObject({ ok: false, code: 'no-bundle' });
    expect(isFrame(result.resync)).toBe(true);
    expect(decode(result.resync).payload).toMatchObject({ t: 'inv' });

    // The same frame being re-rendered does not emit a second invite.
    const again = await ask({ type: 'frame', peer: remote.peer, frame: stray });
    expect(again).toMatchObject({ ok: false, code: 'no-bundle' });
    expect(again.resync).toBeUndefined();
  });

  test('a lost identity is remade automatically before the next request', async () => {
    const before = (await ask({ type: 'status' })).fingerprint;
    await del('meta', 'identity');
    const status = await ask({ type: 'status' });
    expect(status.ok).toBe(true);
    expect(status.fingerprint).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
    expect(status.fingerprint).not.toBe(before);
  });
});
