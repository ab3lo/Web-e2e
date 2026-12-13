// Storage primitives, cache eviction, and the trust-on-first-use rules libsignal
// leans on. Runs against fake-indexeddb, so the real transaction code is exercised.
import { describe, expect, test } from 'bun:test';
import 'fake-indexeddb/auto';
import {
  all, clearAll, del, get, pruneCache, put, signalStore,
} from '../src/store.js';

const KEY = 'whatsapp:+15551234567';

describe('object stores', () => {
  test('put then get round-trips a value', async () => {
    await put('peers', { key: KEY, handle: '+15551234567' });
    expect(await get('peers', KEY)).toMatchObject({ handle: '+15551234567' });
    expect(await get('peers', 'whatsapp:+1')).toBeUndefined();
  });

  test('put with an explicit key and del both work', async () => {
    await put('meta', 'value', 'unit-test');
    expect(await get('meta', 'unit-test')).toBe('value');
    await del('meta', 'unit-test');
    expect(await get('meta', 'unit-test')).toBeUndefined();
  });

  test('all lists everything in a store', async () => {
    await clearAll();
    await put('peers', { key: 'whatsapp:+1' });
    await put('peers', { key: 'whatsapp:+2' });
    expect((await all('peers')).map((row) => row.key)).toEqual(['whatsapp:+1', 'whatsapp:+2']);
  });

  test('clearAll empties every store', async () => {
    await put('sessions', '{"record":1}', 'address-1');
    await clearAll();
    expect(await all('sessions')).toEqual([]);
    expect(await all('peers')).toEqual([]);
  });
});

describe('decrypted message cache', () => {
  test('keeps the newest entries once the ceiling is passed', async () => {
    await clearAll();
    const limit = 10;
    const every = 5;

    for (let i = 0; i < 15; i += 1) {
      await put('cache', { id: `id-${i}`, peer: KEY, text: `t${i}`, ts: i });
      await pruneCache(limit, every);
    }

    const kept = (await all('cache')).map((row) => row.id);
    expect(kept).toHaveLength(limit);
    // getAll returns key order, so assert on membership: the oldest dropped, the newest kept.
    for (const dropped of ['id-0', 'id-1', 'id-4']) expect(kept).not.toContain(dropped);
    for (const survivor of ['id-5', 'id-10', 'id-14']) expect(kept).toContain(survivor);
  });

  test('does nothing while under the ceiling', async () => {
    await clearAll();
    for (let i = 0; i < 3; i += 1) {
      await put('cache', { id: `keep-${i}`, peer: KEY, text: 'x', ts: i });
      await pruneCache(10, 1);
    }
    expect(await all('cache')).toHaveLength(3);
  });
});

describe('trust on first use', () => {
  test('an unknown peer is not trusted', async () => {
    await clearAll();
    expect(await signalStore.isTrustedIdentity(KEY, new Uint8Array([1, 2, 3]))).toBe(false);
  });

  test('a remembered key is trusted and an impostor is refused', async () => {
    await put('peers', { key: KEY, ik: new Uint8Array([1, 2, 3]) });

    expect(await signalStore.isTrustedIdentity(KEY, new Uint8Array([1, 2, 3]))).toBe(true);

    expect(await signalStore.isTrustedIdentity(KEY, new Uint8Array([9, 9, 9]))).toBe(false);
    const row = await get('peers', KEY);
    expect(row.keyChanged).toBe(true);
  });

  test('identity material is absent until the worker creates it', async () => {
    expect(await signalStore.getIdentityKeyPair()).toBeUndefined();
    expect(await signalStore.loadSignedPreKey()).toBeUndefined();
  });

  test('sessions survive a serialize round-trip', async () => {
    const record = JSON.stringify({ indexInfo: { remoteIdentityKey: 'abc' } });
    await signalStore.storeSession(KEY, record);
    expect(await signalStore.loadSession(KEY)).toBe(record);
    expect(await signalStore.loadSession('other')).toBeUndefined();
  });
});
