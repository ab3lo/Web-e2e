# Web-e2e — design notes

Signal-protocol encryption for WhatsApp Web and Instagram DMs. The platform carries
ciphertext; decryption happens in the user's service worker.

## Decisions

| Area | Choice | Why |
|---|---|---|
| Storage | IndexedDB, four object stores | Persistent and durable per write. SQLite in an extension means a 1.2 MB WASM build, a CSP waiver and snapshot choreography for a few hundred rows. |
| Crypto | Signal X3DH + double ratchet, signed prekey only | Forward secrecy without one-time prekeys, which would need a distribution server. |
| Key custody | Service worker only | Content scripts and pages never receive key material. |
| UI | In-place rewrite | Matches how the chat is used. Plaintext transits the page inside the composer. |
| Exchange | In-band invite frame | No backend, no account, no setup. |
| Trust | TOFU, no verification UI | First contact can be substituted by the platform. See the README. |
| Arming | `Ctrl+Shift+E`, persisted in `chrome.storage.local` | Off must mean the page behaves exactly as if the extension were absent. |
| Platforms | WhatsApp, Instagram | Adapter objects; Messenger and X are two more objects. |

## Storage

```
meta      { identity, "sent:<peer>" }        // one identity record, handshake flags
peers     key -> { platform, handle, ik, bundle, keyChanged }
sessions  address -> serialized SessionRecord
cache     frame id -> { peer, text }          // single-use Signal keys need this
chrome.storage.local  { armed: boolean }      // content script only, default true
```

`armed` lives outside the database because it is UI state, not protocol state: the content
script reads it at startup, watches it for cross-tab changes, and the popup writes it.

`saveIdentity` is intentionally a no-op: libsignal passes `name.deviceId` and cannot parse
a name containing dots back out, which Instagram handles do. Identity is recorded when an
invite is accepted; `isTrustedIdentity` receives the exact peer key and is the enforcement
point.

## Wire format

```
[[w2e:1:<base64url(JSON)>]]
{ t: "msg", id, ty: 3|1, b: <base64url ciphertext> }
{ t: "inv", v: 1, rid, ik, spk, pk, sig }
```

`ty` is stored verbatim from libsignal: `3` prekey, `1` whisper. No chunking: a frame that
exceeds the platform limit is refused, not truncated (WhatsApp 4000, Instagram 800).

## Handshake

1. John sends to a peer with no bundle. The worker creates a peer row, flags
   `sent:<peer>`, returns an invite, and the content script sends it. The draft is restored.
2. Alice's worker validates the signature, stores John's bundle, establishes the session,
   and — only if she has not sent him an invite — replies with hers.
3. John's worker stores her bundle and establishes. Press send again; it is encrypted.

Invites from ourselves are ignored by comparing the identity key. Re-rendered invite
bubbles cannot re-handshake because the reply flag is checked first and `establish` skips
`processPreKey` when a session is already open.

## Files

```
manifest.json           MV3, no special CSP, two hosts
build.js                bun build: sw.js (esm) + content.js (iife), copy ui/
src/shared.js           frame codec, peer parsing, fingerprints   (no DOM, no storage)
src/store.js            IndexedDB wrapper + SignalProtocolStore
src/sw.js               identity, sessions, invite handling, router
src/content.js          both adapters, composer hooks, observer, rewrite
src/ui/                 popup: fingerprint, peers, wipe
test/shared.test.js     codec and identity parsing
```

## Failure policy

Closed. Unknown peer, group thread, changed key, unparseable frame, over-long message: no
send, no plaintext fallback. The only recovery for a changed key is a wipe.

## Not in v1

Groups, media, voice, edits, replies, chunking, multi-device, verification UI, Messenger,
X, passphrase-protected storage, decrypted-message TTL.

## Next

1. Manual two-profile test on WhatsApp, then Instagram.
2. Fix whatever the real DOM does differently (send button, composer, header identity).
3. Only then: verification UI, Messenger, X.
