# Web-e2e — design notes

Signal-protocol encryption for WhatsApp Web, Instagram, Messenger, Telegram, and X DMs.
The platform carries ciphertext; decryption happens in the user's service worker.

## Decisions

| Area | Choice | Why |
|---|---|---|
| Storage | IndexedDB, four object stores | Persistent and durable per write. SQLite in an extension means a 1.2 MB WASM build, a CSP waiver and snapshot choreography for a few hundred rows. |
| Crypto | Signal X3DH + double ratchet, signed prekey only | Forward secrecy without one-time prekeys, which would need a distribution server. |
| Key custody | Service worker only | Content scripts and pages never receive key material. |
| UI | In-place rewrite + compact popup | Matches how the chat is used. The popup shows page status, encryption switch, fingerprint, contacts, and shortcut. Plaintext transits the page inside the composer. |
| Exchange | In-band invite frame | No backend, no account, no setup. |
| Trust | TOFU, no verification UI | First contact can be substituted by the platform. See the README. |
| Arming | `Ctrl+Shift+E`, persisted in `chrome.storage.local` | Off must mean the page behaves exactly as if the extension were absent. |
| Shortcut | Browser command plus page keydown fallback, source-deduped | Works with focus anywhere and when the command is unbound/conflicted, without flipping twice for one press. |
| Context | URL route + conversation type first, DOM display hints second | Stable identities across layout changes: Instagram `/direct/t/<id>`, Messenger `/messages/t/<id>`, Telegram hash, X `/messages/<id>`, WhatsApp phone routes. |
| Platforms | WhatsApp, Instagram, Messenger, Telegram, X | One route classifier + adapter per platform; unknown/group/inbox contexts refuse to encrypt. |

## Storage

```
meta      { identity, "sent:<peer>", "replied:<peer>", "heal:<peer>" }
peers     key -> { platform, handle, ik, bundle, invId, rekeyedAt }
sessions  address -> serialized SessionRecord
cache     frame id -> { peer, text }          // single-use Signal keys need this
chrome.storage.local  { armed: boolean }      // content script only, default true
```

`armed` lives outside the database because it is UI state, not protocol state: the content
script reads it at startup, watches it for cross-tab changes, and the popup writes it.
`sent:<peer>` is written only once an invite frame has actually left the composer;
`replied:<peer>` remembers the peer invite id we answered so re-rendered frames cannot
double-reply; `heal:<peer>` throttles automatic re-handshakes.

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

## Handshake and self-healing

1. John sends to a peer with no bundle. The worker creates a peer row, returns an invite,
   and the content script sends it. The draft is restored.
2. Alice's worker validates the invite, stores John's bundle, establishes the session,
   and — only if she has not sent him an invite — replies with hers.
3. John's worker stores her bundle and establishes. Press send again; it is encrypted.

Invites from ourselves are ignored by comparing the identity key. Each invite has a fresh
id; a changed invite id means the peer rebuilt its side, so the stored session is dropped
and re-established from the new bundle. Re-rendered old invites keep the same id and are
no-ops. Per-peer operations are serialized in the worker so an invite and a delivery
confirmation cannot race the handshake markers.

Self-healing paths:

- **Changed peer identity** — re-pin automatically, clear the old session/markers, and
  answer with our invite.
- **Unknown peer or undecryptable frame** — rate-limited automatic re-handshake (one
  invite per peer per cooldown); the worker drops the stale ratchet and emits a fresh
  invite, and the content script sends it when armed.
- **Corrupt ratchet on send** — reset the session, rebuild from the stored bundle and
  retry the encryption once; if that fails, forget the bundle and invite again.
- **Missing or damaged local identity** — regenerate the identity from scratch.

## Context detection and shortcut

`src/context.js` is a pure classifier: given the page URL it returns platform, host,
kind (`dm`, `group`, `inbox`, `chat`, `other`, `unsupported`), route, route id, optional
handle/display, and source `url`. It owns route parsing so it can be unit tested without a
browser. Conversation URLs that carry an id define the peer identity directly:

- Instagram `/direct/t/<thread-id>` -> `thread:<id>`
- Messenger/Facebook `/messages/e2ee/t/<id>`, `/messages/t/<id>`, `/e2ee/t/<id>`,
  `/t/<id>`, `/messages/<id>` -> `thread:<id>`
- X `/messages/<id>`, `/i/chat/<id>` -> `thread:<id>`
- Telegram hash `#@username` -> `@username`, positive numeric -> `chat:<id>`, negative ->
  group
- WhatsApp `/send?phone=...` and `/chat/<number>` -> `+<number>`; app root `/` is kind
  `chat` and gets its JID from the open panel DOM

The content script asks the classifier first. The platform adapter contributes the
display name and group hints from the DOM, and `chatNow()` merges both: route identity
wins when present, DOM identity fills gaps on roots without ids (WhatsApp), and any
group signal resolves to `group` so it is neither identified as a DM nor encrypted.
`threadRoot()` can recover the panel by climbing from the composer to an ancestor with a
header if known panel selectors disappear. Internal `thread:` handles are never shown as
display names.

For the shortcut, `chrome.commands.onCommand` and the document capture keydown listener
both report to `shortcutToggle(source)`. Each path toggles immediately (so no timing gap
is needed when only one path fires). Only a different source arriving within 150 ms is
suppressed as the duplicate report of the same physical key; real second presses still
count. The popup reads `chrome.commands.getAll()` to show whether the browser actually
bound the key.

## Failure policy

Closed for plaintext: unknown peer, unparseable frame, over-long message — no plaintext
fallback is ever sent. Recovery is automatic and per-peer: re-handshake and rebuild keys
rather than asking the user to wipe. The message that failed to decrypt stays unreadable
because Signal message keys are single-use; subsequent messages recover.

## Files

```
manifest.config.json    MV3 manifest source (copied to dist/manifest.json)
build.js                bun build: sw.js (esm) + content.js (iife), copy ui/ and manifest
src/shared.js           frame codec, peer parsing, fingerprints   (no DOM, no storage)
src/context.js          URL/route classifier: platform, kind, route id   (pure)
src/store.js            IndexedDB wrapper + SignalProtocolStore
src/sw.js               identity, sessions, invite handling, shortcut dedupe, router
src/content.js          platform adapters, composer hooks, observer, rewrite
src/ui/                 popup: status/context, fingerprint, peers, wipe
test/shared.test.js     codec and identity parsing
test/context.test.js    route classifier across all platforms and malformed URLs
test/content.test.js    WhatsApp DOM behavior, shortcut keydown, ping/arm
test/sw.test.js         protocol, self-healing, shortcut command/page dedupe
test/e2e/browser.mjs    real browser: command binding, toggle, encryption, rekey,
                        popup, Instagram route surviving DOM header removal
```

## Not in v1

Groups, media, voice, edits, replies, chunking, multi-device, verification UI,
passphrase-protected storage, decrypted-message TTL.

## Next

1. Manual two-profile test on real WhatsApp, Instagram, Messenger, Telegram, and X pages.
2. Track platform DOM changes in composer/send controls; route detection already covers
   conversation identity and type.
3. Only then: verification UI and richer composer adapters where shared routes are opaque.
