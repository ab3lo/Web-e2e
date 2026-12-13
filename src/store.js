// IndexedDB wrapper plus the storage interface libsignal requires.
import { ab, sameKey } from './shared.js';

const DB_NAME = 'web-e2e';
const STORES = { meta: {}, peers: { keyPath: 'key' }, sessions: {}, cache: { keyPath: 'id' } };

let connection;

function open() {
  connection ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      for (const [name, options] of Object.entries(STORES)) {
        if (!request.result.objectStoreNames.contains(name)) {
          request.result.createObjectStore(name, options);
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return connection;
}

function run(store, mode, work) {
  return open().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const request = work(tx.objectStore(store));
    tx.oncomplete = () => resolve(request?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
}

export const get = (store, key) => run(store, 'readonly', (s) => s.get(key));
export const put = (store, value, key) => run(store, 'readwrite', (s) => (key === undefined ? s.put(value) : s.put(value, key)));
export const all = (store) => run(store, 'readonly', (s) => s.getAll());

export async function clearAll() {
  await Promise.all(Object.keys(STORES).map((store) => run(store, 'readwrite', (s) => s.clear())));
}

export const signalStore = {
  async getIdentityKeyPair() {
    const id = await get('meta', 'identity');
    return id && { pubKey: ab(id.ikPub), privKey: ab(id.ikPriv) };
  },

  async getLocalRegistrationId() {
    return (await get('meta', 'identity'))?.regId;
  },

  // Trust on first use happens in the invite path. This is the enforcement point:
  // libsignal passes the exact peer key, so dots in Instagram handles are safe.
  async isTrustedIdentity(name, key) {
    const row = await get('peers', name);
    if (!row?.ik) return false;
    const matches = sameKey(new Uint8Array(row.ik), new Uint8Array(key));
    if (!matches) await put('peers', { ...row, keyChanged: true });
    return matches;
  },

  // Deliberately unused: the address string is "name.deviceId" and cannot be parsed
  // back reliably. Identity is recorded when a peer's invite is accepted.
  async saveIdentity() {
    return false;
  },

  async loadPreKey() {
    return undefined;
  },
  async storePreKey() {},
  async removePreKey() {},

  async loadSession(address) {
    return get('sessions', address);
  },

  async storeSession(address, record) {
    await put('sessions', record, address);
  },

  async loadSignedPreKey() {
    const id = await get('meta', 'identity');
    return id && { pubKey: ab(id.spkPub), privKey: ab(id.spkPriv) };
  },
  async storeSignedPreKey() {},
  async removeSignedPreKey() {},
};
