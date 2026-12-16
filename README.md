# Web-e2e

End-to-end encryption for the chat you already use.

Web-e2e is a Chromium extension that puts the Signal protocol in front of WhatsApp Web and
Instagram DMs. Messages are encrypted in your browser before the platform receives them
and decrypted in your friend's browser. What the platform stores is opaque.

> **What this does and does not protect.** It protects message *bodies* from being stored,
> retained or later leaked by the platform, and from passive network observers. It does
> not hide metadata (who, when, how often), and it does not protect against malware, a
> compromised browser profile, or the platform's own page scripts, which can read the
> composer before it is encrypted. First contact is trust-on-first-use: because keys are
> exchanged through the chat, a platform that substitutes keys cannot be detected, and a
> changed key is re-pinned automatically so the chat keeps working. The popup shows
> fingerprints so you can compare them out of band.

## Requirements

- Chromium 120+ (Chrome, Brave, Edge)
- Both people need the extension. One without it receives a single unreadable frame.
- 1:1 chats only. Groups, media, voice notes and reactions are not encrypted.

## Install

```sh
bun install
bun run build
```

`chrome://extensions` → Developer mode → **Load unpacked** → select the **`dist/`** folder
inside the project, not the project folder itself. Chrome needs `dist/manifest.json` next
to `dist/content.js` and `dist/sw.js`.

After any code change: `bun run build`, then press Reload on the extension card **and
refresh the chat tab**. Chrome does not re-inject content scripts into tabs that are already
open, so an extension reload alone changes nothing on the page.

### If nothing happens

Open the popup and look at the **This page** card — it is the only diagnostic you need:

- `Connected · @alice` — the content script is running in this tab.
- `Connected · open a 1:1 chat` — running, but no conversation is open.
- `Not connected · web.whatsapp.com` — the URL is right but the script was never injected.
  The popup attempts automatic injection; if a tab still refuses, press **Inject into
  this tab** or reload the tab.
- `Not connected · chrome` — the popup is looking at a browser page, not a chat tab.

## Use

1. Open a 1:1 chat on `web.whatsapp.com` or `instagram.com/direct`.
2. Type and press send. The message goes out as one encrypted frame.
3. Your friend's extension shows the text with a 🔒 marker; so does yours.

A small chip sits in the bottom-left of the page and shows the current state:

```
W2E on · @alice     encryption armed, peer known        (green)
W2E on              encryption armed, no key yet        (amber)
W2E off             messages send untouched             (grey)
```

Click the chip or press **Ctrl+Shift+E** to toggle. The shortcut is a browser command, so
it works whether or not the page has focus and even before the content script has been
injected; the popup shows whatever key is actually bound, and it can be rebound at
`chrome://extensions/shortcuts`. The state is shared across tabs and survives reloads, so
"off" means off everywhere until you turn it back on.

Click the toolbar icon for the panel: page connection, an encryption switch, your
fingerprint (click to copy), contacts with their fingerprints and sync state, and the live
shortcut. If the page was open before the extension was installed or reloaded, the panel
attaches the content script automatically; the manual button is only a fallback for
browser-restricted tabs.

### Turning encryption off

With the chip grey, the content script stops intercepting Enter and the send button
entirely — WhatsApp and Instagram send your message themselves, byte for byte as typed.
Incoming frames are still decrypted, because reading is passive; nothing is emitted on your
behalf, including handshake replies. Toggle back on and the next send resumes the session
that already exists, or repeats the invite if there is none.

Use it for the one message that must not be a frame: a link preview you need, a message to
someone without the extension, or a chat where the key is stuck and you need to say so out
loud.

### First contact

The first send to someone sends a small plaintext **invite** containing your public key and
leaves your draft in the box. Their extension stores the key and replies with its own.
Press send again and the message is encrypted. No server, no account, no code to exchange.

If they do not have the extension, the invite sits in the chat as an opaque frame and
nothing else happens. Nothing is ever sent in plaintext.

### Self-healing keys

Nothing here needs a manual reset. The extension notices when a channel is out of sync
and repairs it in the background:

- **Unrecognized session or unreadable frame** — the affected bubble is marked as
  refreshing and the extension initiates a fresh handshake on its own. Ratchet keys are
  rebuilt from a new invite; once the peer answers, send the message again. (The one
  message that failed to decrypt cannot be recovered — Signal deletes used message keys.)
- **Corrupt ratchet on send** — the session is dropped, rebuilt from the stored bundle,
  and the message is encrypted on the same send. If the bundle itself is unusable, the
  extension forgets it and sends a fresh invite automatically.
- **Friend reinstalled or changed keys** — the new invite is accepted and re-pinned
  automatically, and your invite is sent back so both sides start fresh.
- **Lost or damaged local keys** — the identity is regenerated automatically and contacts
  re-sync on the next message.

Automatic re-handshakes are rate-limited per contact so a chat backlog of old frames
cannot fire a burst of invites. **Wipe keys** remains available as a full local reset; it
regenerates a new identity and contacts re-sync automatically on the next message.

Because identity changes are re-pinned automatically, a changed fingerprint is not a
blocking warning. The popup still shows fingerprints so you can compare them out of band
if you want to verify a contact.

## How it works

```
you type ──► content script ──► service worker ──► [[w2e:1:…]] ──► platform ──► friend
                                   keys, sessions                       │
                                                                        ▼
                                                          service worker decrypts
                                                                        │
                                                       content script rewrites
                                                       the bubble in place
```

- **Signal protocol** (X3DH with a signed prekey, then the double ratchet) gives forward
  secrecy and post-compromise recovery.
- **Keys never leave the service worker.** Content scripts and pages only see ciphertext
  frames and message ids.
- **IndexedDB** stores the identity, peers, sessions, and a decrypted-message cache.
- **No backend.** Key exchange rides on the chat itself.

## Limits

- Decrypted text is cached locally so re-rendered bubbles can be refilled; Signal message
  keys are single-use. **Wipe keys** clears everything, including that cache.
- One browser profile is one device. There is no multi-device identity.
- Messages longer than the platform's safe size are refused rather than split.
- Losing extension storage means you cannot decrypt older messages; the identity is
  regenerated and new conversations self-heal on the next message.
- Platforms change their DOM; when they do, encryption stops rather than falling back to
  plaintext. Failure is always closed.

## Development

```sh
bun test          # wire format, storage, service worker, content script
bun run e2e       # real Brave/Chromium: loads dist/ and drives a fake WhatsApp page
bun run build     # -> dist/
```

`bun run e2e` needs a Chromium-family browser (set `BROWSER_PATH` if it is not in a
standard location), an X display (or run it under `xvfb-run`), and Playwright installed.
It verifies the service worker boots, the content script attaches, the shortcut toggles,
both handshake directions, encryption, and that a simulated peer decrypts the captured
frames with Signal.

Layout: `src/shared.js` (wire format, identity parsing), `src/store.js` (IndexedDB +
Signal store), `src/sw.js` (keys, sessions, handshake), `src/content.js` (adapters and DOM),
`src/ui/` (popup). `plan.md` has the rationale and failure policy.

Adding a platform means one more entry in `PLATFORMS` in `src/content.js` and a host
permission — nothing in `core` or `sw.js` changes.
