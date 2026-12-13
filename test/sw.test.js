// Exercises the service worker the popup actually talks to: identity creation,
// the invite path, handshake markers, and the toggle.
import { beforeAll, describe, expect, test } from 'bun:test';
import 'fake-indexeddb/auto';
import { KeyHelper } from '@privacyresearch/libsignal-protocol-typescript';
import { b64url, decode, encode, isFrame } from '../src/shared.js';

const storage = {};
const listeners = [];

globalThis.self = globalThis;
globalThis.chrome = {
  runtime: {
    onMessage: { addListener: (fn) => listeners.push(fn) },
    onInstalled: { addListener: () => {} },
    onStartup: { addListener: () => {} },
  },
  commands: { onCommand: { addListener: () => {} } },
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

  test('wipe clears peers and leaves a fresh identity behind', async () => {
    await ask({ type: 'wipe' });
    const status = await ask({ type: 'status' });
    expect(status.ok).toBe(true);
    expect(status.peers).toEqual([]);
    expect(status.fingerprint).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
  });
});
