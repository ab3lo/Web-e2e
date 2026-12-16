<div align="center">
  <img src="docs/logo.svg" width="76" alt="Web-e2e logo">
  <h1>Web-e2e</h1>
  <p><strong>Signal-grade end-to-end encryption for the chat you already use.</strong><br>
  WhatsApp Web and Instagram DMs — client-side, self-healing, and completely backend-free.</p>
  <p>
    <img src="https://img.shields.io/badge/Chromium-120%2B-4285F4?style=flat-square&logo=googlechrome&logoColor=white" alt="Chromium 120+">
    <img src="https://img.shields.io/badge/Manifest-V3-0f172a?style=flat-square" alt="Manifest V3">
    <img src="https://img.shields.io/badge/Signal-Double%20Ratchet-3b82f6?style=flat-square" alt="Signal Double Ratchet">
    <img src="https://img.shields.io/badge/backend-none-059669?style=flat-square" alt="No backend">
    <img src="https://img.shields.io/badge/tests-unit%20%2B%20real%20browser-059669?style=flat-square" alt="Tested in unit and real browser suites">
  </p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/popup-dark.png">
    <img src="docs/popup-light.png" width="340" alt="Web-e2e popup: connected to a WhatsApp chat, encryption on, identity fingerprint, and synced contacts">
  </picture>
</div>

---

Web-e2e puts the **Signal protocol** in front of WhatsApp Web and Instagram DMs. Messages
are encrypted in your browser before the platform receives them, and decrypted in your
friend's browser. What the platform stores is opaque ciphertext.

No server. No account. No key directory. No telemetry. Key exchange rides inside the chat
itself as a small invite frame, and the extension repairs unsynchronized channels on its
own instead of asking you to debug keys.

> [!IMPORTANT]
> **Web-e2e protects message bodies, not metadata.** It defends against the platform
> storing, retaining, or later leaking your message text and against passive network
> observers. It does **not** hide who you talk to, when, or how often, and it cannot
> protect you from malware, a compromised browser profile, or the platform's own page
> scripts. Read the full [security model](#security-model) before relying on it.

## Highlights

- **Real Signal cryptography** — X3DH key agreement with a signed prekey, then the
  Double Ratchet for forward secrecy and post-compromise recovery.
- **Zero infrastructure** — no backend, no registration, no verification server. Both
  people just install the extension and send a message.
- **Keys stay in the worker** — content scripts and page code only ever see ciphertext
  frames and message ids; private keys never leave the service worker.
- **Invisible when it works** — messages are encrypted on send and rewritten in place on
  receive with a 🔒 badge. The platform's own UI stays intact.
- **Self-healing by default** — lost, corrupt, stale, or changed keys trigger an
  automatic re-handshake. No "wipe everything and start over" troubleshooting.
- **Explicit kill switch** — `Ctrl+Shift+E` or the on-page chip turns interception off
  completely, so the platform sends your words byte-for-byte as typed.
- **Failure is closed** — if Web-e2e cannot identify the chat, encrypt the message, or
  fit the frame, it refuses instead of leaking plaintext.

## Security model

<table>
<tr>
<th align="left">Protected</th>
<th align="left">Not protected</th>
</tr>
<tr>
<td valign="top">

- Message **bodies** after they leave your browser and on the platform's servers
- Passive network observation of chat traffic
- Forward secrecy: past message keys are erased after use
- Post-compromise recovery via the Double Ratchet
- Private keys are isolated in the MV3 service worker
- No servers, accounts, analytics, or third-party requests
- No silent plaintext fallback when encryption fails (armed mode)

</td>
<td valign="top">

- **Metadata**: who you message, timing, frequency, message size
- **Compromised platform page**: its scripts can read the composer before encryption and
  the plaintext after decryption, and can tamper with the DOM
- **Malware, a compromised browser, or a compromised profile**
- **First-contact MITM**: keys are exchanged in-band with trust-on-first-use, so the
  platform could substitute keys on first contact
- **Changed peer keys**: they are re-pinned automatically to keep chats working, not
  treated as a blocking warning; compare fingerprints out of band if you need assurance
- **Groups, media, voice notes, edits, reactions, and replies**
- **Multi-device identity**: one browser profile is one device

</td>
</tr>
</table>

## Quick start

**Requirements:** Chromium 120+ (Chrome, Brave, Edge), [Bun](https://bun.sh) for
building, and the extension installed by **both** people. Groups and media are not
encrypted; 1:1 chats only.

```sh
git clone https://github.com/ab3lo/Web-e2e.git
cd Web-e2e
bun install
bun run build
```

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the **`dist/`** folder inside the project — not the
   project root. Chrome needs `dist/manifest.json` next to `dist/sw.js` and
   `dist/content.js`.
3. Open a 1:1 chat on [WhatsApp Web](https://web.whatsapp.com) or
   [Instagram Direct](https://www.instagram.com/direct/). The chip appears in the
   bottom-left corner.
4. Type a message and press send. The first send delivers an invite; once your friend's
   extension answers, press send again and the message goes out encrypted.

After changing source code: `bun run build`, press **Reload** on the extension card, then
refresh the chat tab. Opening the popup also auto-attaches the content script if a
supported tab missed injection.

## Using Web-e2e

### The chip and the shortcut

A compact status chip lives in the bottom-left of the page:

| Chip | Meaning |
|---|---|
| `W2E on · @alice` | Armed and the open chat's peer is known |
| `W2E on` | Armed, but no key for this chat yet (first send will invite) |
| `W2E off` | Disarmed — the platform sends your message untouched |

Click the chip or press **Ctrl+Shift+E** to toggle encryption. The shortcut is a real
browser command, so it works regardless of page focus and even before the content script
is injected. The state is shared across tabs and survives reloads; the popup displays the
key actually bound in `chrome://extensions/shortcuts`.

### Popup

Click the toolbar icon for the full panel:

- **This page** — connection state and the active peer.
- **Encryption** — on/off switch, shared across tabs, with the live shortcut.
- **Your identity** — your fingerprint, click to copy.
- **Contacts** — peers, platform, fingerprint, and sync state.
- **Wipe keys** — full local reset; contacts re-sync automatically on the next message.

If the chrome UI itself shows `Not connected`, the popup tries to inject the content
script automatically on supported chat tabs. The manual **Inject into this tab** button
is only a fallback for restricted pages.

### First contact

The first send to a new peer emits a small plaintext **invite** containing your public
identity key and signed prekey, and restores your draft in the composer. Your friend's
extension stores the key, establishes the session, and replies with its own invite. Press
send again and the message is encrypted.

If they do not have Web-e2e, the invite remains in the chat as an opaque frame and
nothing else happens. **No message body is ever sent in plaintext while armed.**

### Turning encryption off

With `W2E off`, the content script stops intercepting Enter and the send button entirely —
WhatsApp and Instagram send your text themselves. Incoming frames are still decrypted
because reading is passive, but nothing is emitted on your behalf, including handshake
replies.

Use it for a message to someone without the extension, a link preview that needs
unwrapped text, or a chat where you need to say something out loud. Toggle back on and
the next send resumes the existing session or repeats the invite.

### Self-healing keys

Web-e2e repairs unsynchronized channels in the background. No key debugging required:

| Event | What the extension does | What you do |
|---|---|---|
| Unrecognized session or undecryptable frame | Marks the bubble as refreshing and initiates a fresh handshake with a new invite | Wait for the refresh, then resend that one message |
| Corrupt ratchet on send | Drops the session, rebuilds from the stored bundle, and retries encryption in the same send | Nothing |
| Bundle unusable on send | Forgets the stale bundle and sends a fresh invite automatically | Press send again once the peer answers |
| Friend reinstalled or changed keys | Re-pins the new key, resets the session, and replies with your invite | Nothing |
| Lost or damaged local identity | Regenerates the identity and contacts re-sync on the next message | Nothing |
| Old chat backlog re-rendering | Rate-limits re-handshakes to one invite per peer per 15 seconds | Nothing |

Signal message keys are single-use, so the specific message that failed to decrypt stays
unreadable; every message after the refresh works. Fingerprints remain visible in the
popup for out-of-band comparison, even though changed keys are re-pinned automatically.

## How it works

```mermaid
flowchart LR
  subgraph local["Your browser"]
    composer["Composer"] --> adapter["Content script<br/>platform adapter"]
    adapter -->|plaintext to encrypt| worker["Service worker<br/>keys · ratchet · sessions"]
    worker -->|"encrypted frame"| adapter
    adapter --> rewrite["Rewrite bubble in place<br/>🔒 badge"]
    worker <--> idb[("IndexedDB<br/>identity · peers · sessions · cache")]
  end
  adapter -->|"[[w2e:1:…]]"| platform["Chat platform<br/>opaque ciphertext"]
  platform --> peer["Friend's Web-e2e<br/>decrypts in their worker"]
```

1. **Content script** (`src/content.js`) adapts each chat platform: it finds the open 1:1
   peer, intercepts Enter / the send button, asks the worker to encrypt, and writes the
   frame into the composer. On receive it decrypts through the worker and rewrites the
   bubble text in place.
2. **Service worker** (`src/sw.js`) owns all cryptography and storage. It creates the
   identity, stores peer bundles, runs the Signal `SessionBuilder` and `SessionCipher`,
   handles invites, and executes rate-limited self-healing.
3. **IndexedDB** (`src/store.js`) persists the identity, peer records, serialized sessions,
   and a bounded decrypted-message cache. No keys ever reach the page.

### Wire format

```text
[[w2e:1:<base64url(JSON)>]]

{ "t": "msg", "id": "<16 hex>", "ty": 3 | 1, "b": "<base64url ciphertext>" }
{ "t": "inv", "v": 1, "id": "<16 hex>", "rid": 1234, "ik": "…", "spk": 1, "pk": "…", "sig": "…" }
```

- `ty` is the libsignal message type stored verbatim: `3` prekey, `1` whisper.
- No chunking: a frame that would exceed the platform limit is refused, never truncated
  (WhatsApp 4000 chars, Instagram 800).
- Each invite carries a fresh random id. A new id from a peer means their side rebuilt —
  our worker drops the session and re-establishes from the new bundle. Re-rendered old
  invites repeat the same id and are no-ops.

<details>
<summary><strong>Storage layout</strong></summary>

```text
IndexedDB: web-e2e
  meta      { identity, "sent:<peer>", "replied:<peer>", "heal:<peer>" }
  peers     peer key -> { platform, handle, ik, bundle, invId, rekeyedAt }
  sessions  address -> serialized SignalProtocol SessionRecord
  cache     frame id -> { peer, text }        # bounded, newest 400 kept

chrome.storage.local
  { armed: boolean }                           # shared toggle, default true
```

`sent:<peer>` is written only after an invite frame actually leaves the composer.
`replied:<peer>` remembers the invite id we answered so re-rendered frames cannot
double-reply. `heal:<peer>` throttles automatic re-handshakes.

</details>

### Design decisions

| Area | Choice | Why |
|---|---|---|
| Crypto | Signal protocol, signed prekey only | Forward secrecy and post-compromise recovery without a one-time-prekey server |
| Key custody | Service worker only | Content scripts see ciphertext frames and ids, never key material |
| Storage | IndexedDB, four object stores | Durable per write; avoids a WASM SQLite bundle and snapshot choreography |
| Exchange | In-band invite frames | No backend or account; the chat itself is the transport |
| Recovery | Automatic per-peer re-handshake | Users should never have to debug or wipe keys |
| UI | In-place DOM rewrite + compact popup | Matches native chat behavior; encryption state stays one keystroke away |
| Failure | Closed | No plaintext fallback when armed |

Deeper rationale and protocol notes live in [`plan.md`](plan.md).

## Development

```sh
bun run build     # bundle src/ -> dist/
bun test          # unit + DOM suites
bun run e2e       # real Brave/Chromium end-to-end test
```

| Suite | What it covers |
|---|---|
| `test/shared.test.js` | Frame codec, base64url handling, WhatsApp and Instagram identity parsing, fingerprints |
| `test/store.test.js` | IndexedDB wrapper, cache pruning, trust-on-first-use enforcement |
| `test/sw.test.js` | Identity creation, invite handshake, changed-key re-pinning, resync cooldown, corrupt-session recovery, lost-identity regeneration |
| `test/content.test.js` | WhatsApp adapter, composer interception, delivery serialization, bubble rewrites, popup ping/arm |
| `test/e2e/browser.mjs` | Real browser with `dist/` loaded: worker boot, command binding, toggle, plain send when off, both handshake orders, encryption/decryption with simulated Signal peers, automatic rekey after peer reinstall, popup state |

`bun run e2e` needs a Chromium-family browser (auto-detected, or set `BROWSER_PATH`), an X
display (or `xvfb-run`), and Playwright. The test serves a controlled WhatsApp-shaped DOM
at `https://web.whatsapp.com/` through request interception and decrypts captured frames
with a real libsignal peer store running in Bun.

### Project layout

```text
src/
  manifest.json     MV3 manifest: permissions, hosts, command, content scripts
  shared.js         Pure helpers: frame codec, identity parsing, fingerprints
  store.js          IndexedDB wrapper + SignalProtocolStore adapter
  sw.js             Service worker: identity, sessions, invites, self-healing, router
  content.js        Platform adapters, composer hooks, MutationObserver, in-place rewrite
  ui/               Popup: status, encryption switch, identity, contacts
test/
  *.test.js         Unit and happy-dom tests
  e2e/browser.mjs   Real-browser end-to-end suite
docs/               README assets (logo, popup screenshots)
build.js            Bun bundler: sw.js as ESM, content.js as IIFE, copies src/ui and manifest
plan.md             Architecture rationale and failure policy
```

Adding a platform is one adapter entry in `PLATFORMS` in `src/content.js` plus a host
permission in `src/manifest.json`; the worker, wire format, and storage layer stay
unchanged.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Popup says `Not connected · web.whatsapp.com` | The popup attempts auto-injection; if it still fails, press **Inject into this tab** or reload the tab |
| Popup says `Not connected · open a 1:1 chat` | Open a direct chat; group threads are intentionally ignored |
| Friend sees a long `[[w2e:1:…]]` message | They do not have Web-e2e installed or enabled; the frame is opaque by design |
| Bubble says `🔐 Web-e2e — refreshing secure channel` | Auto-handshake in progress; wait a moment and resend that message |
| Enter sends plain text | Check the chip says `W2E on`; toggle with `Ctrl+Shift+E` or the popup switch |
| Extension was reloaded while the chat was open | Refresh the tab, or open the popup once to auto-attach the script |
| Nothing happens on Instagram | Confirm the tab is `https://www.instagram.com/direct/…` and a 1:1 thread is open |

## Limits and non-goals

- **1:1 text only** — groups, media, voice notes, edits, reactions, replies, and polls are
  not encrypted.
- **One device per profile** — there is no multi-device identity or cross-browser sync.
- **No chunking** — messages whose encrypted frame exceeds the platform limit are refused.
- **No verification UI** — fingerprints are shown for manual comparison; trust is
  trust-on-first-use and changed keys are re-pinned automatically.
- **No message history portability** — losing extension storage means older ciphertext
  cannot be decrypted; the identity is regenerated and new messages self-heal.
- **Platform DOM changes** — when WhatsApp or Instagram changes its markup, interception
  stops rather than falling back to plaintext.
- **Decrypted cache is local** — re-rendered bubbles are refilled from a bounded local
  cache; **Wipe keys** clears it along with all keys, sessions, and contacts.

## Philosophy

> Encrypt the message, not the user's workflow. When something breaks, fix the channel
> quietly — never leak a word, and never make the user become a key-management technician.

Web-e2e keeps its trust decisions explicit, its failure modes closed, and its entire
protocol in a few auditable client-side files.
