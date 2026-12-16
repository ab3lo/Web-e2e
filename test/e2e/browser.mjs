// Real-browser end-to-end test. Launches Brave with dist/ loaded, serves a fake
// WhatsApp DOM under https://web.whatsapp.com/ via request interception, drives
// both handshake directions and encryption through the real extension, and
// decrypts the captured frames with a peer Signal store running in this process.
//
//   bun test/e2e/browser.mjs
//
// Requires a Brave/Chromium binary and an X display (or Xvfb).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { chromium } from 'playwright';
import {
  KeyHelper, SessionCipher, SignalProtocolAddress, setWebCrypto,
} from '@privacyresearch/libsignal-protocol-typescript';
import { ab, b64url, decode, encode, sameKey, unb64url } from '../../src/shared.js';

setWebCrypto(globalThis.crypto);

const PROJECT = new URL('../..', import.meta.url).pathname.replace(/\/$/, '');
const DIST = `${PROJECT}/dist`;
const BROWSER = process.env.BROWSER_PATH
  ?? ['/opt/brave-bin/brave', '/usr/bin/brave-browser', '/usr/bin/chromium', '/usr/bin/google-chrome']
    .find((candidate) => existsSync(candidate))
  ?? 'brave-browser';
const PROFILE = '/tmp/opencode/brave-e2e-profile';
const PORT = 9334;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

// --- simulated peer devices -----------------------------------------------
function memoryStore(identity, signed, registrationId) {
  const sessions = new Map();
  const trusted = new Map();
  return {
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
    async loadSignedPreKey() { return { pubKey: ab(signed.pubKey), privKey: ab(signed.privKey) }; },
    async storeSignedPreKey() {},
    async removeSignedPreKey() {},
  };
}

async function makePeer(handle) {
  const identity = await KeyHelper.generateIdentityKeyPair();
  const signed = await KeyHelper.generateSignedPreKey(identity, 1);
  const registrationId = KeyHelper.generateRegistrationId();
  const store = memoryStore(identity, signed.keyPair, registrationId);
  const invite = encode({
    t: 'inv', v: 1, id: 'a1b2c3d4e5f60708', rid: registrationId,
    ik: b64url(identity.pubKey), spk: 1, pk: b64url(signed.keyPair.pubKey),
    sig: b64url(signed.signature), who: handle,
  });
  return {
    handle,
    invite,
    async decrypt(payload) {
      const cipher = new SessionCipher(store, new SignalProtocolAddress('web-e2e', 1));
      const bytes = payload.ty === 3
        ? await cipher.decryptPreKeyWhisperMessage(ab(unb64url(payload.b)))
        : await cipher.decryptWhisperMessage(ab(unb64url(payload.b)));
      return new TextDecoder().decode(bytes);
    },
  };
}

const peerA = await makePeer('+15551234567');
const peerB = await makePeer('+15559998888');
const peerC = await makePeer('instagram:thread');

// --- fake WhatsApp page ----------------------------------------------------
const FAKE_WA = `<!doctype html>
<html><head><meta charset="utf-8"><title>WhatsApp</title></head>
<body>
  <div id="app">
    <div id="main">
      <header><span dir="auto">${peerA.handle}</span></header>
      <div id="chat"></div>
      <div id="jid" data-id="false_15551234567@c.us_3EB0E2ETEST"></div>
      <footer>
        <div contenteditable="true" role="textbox" data-testid="conversation-compose-box-input"></div>
        <button aria-label="Send"><span data-icon="send">send</span></button>
      </footer>
    </div>
  </div>
  <script>
    window.__sent = [];
    const composer = document.querySelector('[contenteditable="true"]');
    const chat = document.getElementById('chat');
    function send() {
      const text = composer.innerText.trim();
      if (!text) return;
      window.__sent.push(text);
      const bubble = document.createElement('div');
      bubble.className = 'bubble outgoing';
      bubble.textContent = text;
      chat.appendChild(bubble);
      composer.textContent = '';
    }
    document.querySelector('button[aria-label="Send"]').addEventListener('click', send);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.defaultPrevented && !e.isComposing) send();
    });
  </script>
</body></html>`;

// --- fake Instagram page with a route-identified thread ---------------------
const INSTAGRAM_THREAD = '340282366841710300949128146051791844471';
const FAKE_IG = `<!doctype html>
<html><head><meta charset="utf-8"><title>Instagram</title></head>
<body>
  <div role="main">
    <header><a href="/alice/">alice</a></header>
    <div id="ig-chat"></div>
    <div contenteditable="true" role="textbox" aria-label="Message"></div>
    <button aria-label="Send">Send</button>
  </div>
  <script>
    window.__igSent = [];
    const composer = document.querySelector('[contenteditable="true"]');
    const chat = document.getElementById('ig-chat');
    function send() {
      const text = composer.innerText.trim();
      if (!text) return;
      window.__igSent.push(text);
      const bubble = document.createElement('div');
      bubble.className = 'ig-bubble outgoing';
      bubble.textContent = text;
      chat.appendChild(bubble);
      composer.textContent = '';
    }
    document.querySelector('button[aria-label="Send"]').addEventListener('click', send);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.defaultPrevented && !e.isComposing) send();
    });
  </script>
</body></html>`;

// --- launch Brave ----------------------------------------------------------
await rm(PROFILE, { recursive: true, force: true });
await mkdir(PROFILE, { recursive: true });

const child = spawn(BROWSER, [
  `--user-data-dir=${PROFILE}`,
  `--disable-extensions-except=${DIST}`,
  `--load-extension=${DIST}`,
  `--remote-debugging-port=${PORT}`,
  '--no-first-run', '--no-default-browser-check', '--no-sandbox', '--disable-gpu',
  'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let stderr = '';
child.stderr.on('data', (chunk) => { stderr += String(chunk); });

async function waitForDevtools() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (response.ok) return;
    } catch { /* not up yet */ }
    await Bun.sleep(200);
  }
  throw new Error('devtools never came up');
}

let browser;
try {
  await waitForDevtools();
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const context = browser.contexts()[0];

  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 20000 }).catch(() => null);
  check('service worker registers', Boolean(worker), worker?.url() ?? 'none');
  if (!worker) throw new Error('no service worker');

  const extensionId = await worker.evaluate(() => chrome.runtime.id);
  const commands = await worker.evaluate(() => chrome.commands.getAll());
  const toggleKey = commands.find((command) => command.name === 'toggle')?.shortcut;
  check('Ctrl+Shift+E is bound as a browser command', toggleKey === 'Ctrl+Shift+E', toggleKey);

  // A page whose URL is web.whatsapp.com (so host permissions and declarative
  // injection match) but whose content is our controlled fake DOM.
  const page = await context.newPage();
  await page.route('https://web.whatsapp.com/**', (route) => route.fulfill({
    status: 200, contentType: 'text/html', body: FAKE_WA,
  }));
  await page.goto('https://web.whatsapp.com/', { waitUntil: 'domcontentloaded' });

  const chipText = () => page.evaluate(() => [...document.body.children]
    .find((el) => el.textContent?.startsWith('W2E'))?.textContent ?? null);
  const sent = () => page.evaluate(() => window.__sent);
  const composer = page.locator('[contenteditable="true"]');
  const composerText = () => page.evaluate(() =>
    document.querySelector('[contenteditable="true"]').innerText.trim());

  const injectBubble = (frame, className = 'bubble incoming') => page.evaluate(([text, cls]) => {
    const bubble = document.createElement('div');
    bubble.className = cls;
    bubble.textContent = text;
    document.getElementById('chat').appendChild(bubble);
  }, [frame, className]);

  const bubbleDecrypted = (text) => page.waitForFunction((needle) => [...document.querySelectorAll('.bubble')]
    .some((el) => el.textContent.includes(needle) && el.querySelector('[data-w2e-badge]')),
  text, { timeout: 4000 }).then(() => true).catch(() => false);

  await page.waitForFunction(() => [...document.body.children]
    .some((el) => el.textContent?.startsWith('W2E')), null, { timeout: 10000 });
  check('content script attaches and finds the peer', (await chipText()) === `W2E on · ${peerA.handle}`, await chipText());

  // --- toggle off/on via the real shortcut ---------------------------------
  await page.bringToFront();
  await page.keyboard.press('Control+Shift+E');
  await page.waitForFunction(() => [...document.body.children]
    .some((el) => el.textContent === 'W2E off'), null, { timeout: 4000 }).catch(() => {});
  check('Ctrl+Shift+E turns encryption off', (await chipText()) === 'W2E off', await chipText());

  await Bun.sleep(200);
  await page.keyboard.press('Control+Shift+E');
  await Bun.sleep(400);
  check('Ctrl+Shift+E turns encryption back on', (await chipText()) === `W2E on · ${peerA.handle}`, await chipText());

  // --- disarmed send goes out as plain text --------------------------------
  await Bun.sleep(200);
  await page.keyboard.press('Control+Shift+E');
  await Bun.sleep(400);
  await composer.click();
  await page.keyboard.type('plain words');
  await page.keyboard.press('Enter');
  await Bun.sleep(500);
  let outbox = await sent();
  check('disarmed Enter sends plain text untouched', outbox[0] === 'plain words', JSON.stringify(outbox));

  await page.keyboard.press('Control+Shift+E');
  await Bun.sleep(400);
  check('re-armed before next flow', (await chipText()) === `W2E on · ${peerA.handle}`, await chipText());

  // --- flow 1: peer invites first (we reply with our invite) ----------------
  await composer.click();
  await page.keyboard.type('draft survives');
  await injectBubble(peerA.invite);
  await page.waitForFunction(() => window.__sent.length === 2, null, { timeout: 6000 }).catch(() => {});
  outbox = await sent();
  const replyInvite = decode(outbox[1] ?? '');
  check('incoming invite is answered with our invite', replyInvite?.payload?.t === 'inv', outbox[1]?.slice(0, 40));
  await page.waitForFunction(() => document.querySelector('[contenteditable="true"]').innerText.trim() === 'draft survives',
    null, { timeout: 4000 }).catch(() => {});
  check('user draft is restored after the invite reply', (await composerText()) === 'draft survives', await composerText());
  check('incoming invite bubble is rewritten', await page.evaluate(() =>
    [...document.querySelectorAll('.bubble.incoming')].some((el) => el.textContent.includes('Web-e2e handshake'))));

  await composer.click();
  await page.evaluate(() => { document.querySelector('[contenteditable="true"]').textContent = ''; });
  await composer.click();
  await page.keyboard.type('hello from A');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__sent.length === 3, null, { timeout: 10000 }).catch(() => {});
  outbox = await sent();
  const msgA = decode(outbox[2] ?? '');
  check('send after handshake goes out as ciphertext',
    msgA?.payload?.t === 'msg' && msgA?.payload?.ty === 3 && typeof msgA.payload.b === 'string',
    outbox[2]?.slice(0, 40));
  check('outgoing ciphertext bubble is shown decrypted in place', await bubbleDecrypted('hello from A'));
  let plain = null;
  try { plain = await peerA.decrypt(msgA.payload); } catch (error) { plain = `ERROR: ${error?.message ?? error}`; }
  check('peer decrypts the message with Signal', plain === 'hello from A', String(plain));

  // --- flow 2: we invite first (peer accepts; no duplicate reply) -----------
  await page.evaluate((handle) => {
    document.getElementById('jid').dataset.id = `false_${handle.slice(1)}@c.us_3EB0E2ETEST`;
    document.querySelector('#main header span').textContent = handle;
  }, peerB.handle);
  await page.waitForFunction((handle) => [...document.body.children]
    .some((el) => el.textContent === `W2E on · ${handle}`), peerB.handle, { timeout: 4000 }).catch(() => {});
  check('chip follows the open chat', (await chipText()) === `W2E on · ${peerB.handle}`, await chipText());

  await page.evaluate(() => { document.querySelector('[contenteditable="true"]').textContent = ''; });
  await composer.click();
  await page.keyboard.type('hello there');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__sent.length === 4, null, { timeout: 10000 }).catch(() => {});
  outbox = await sent();
  const inviteB = decode(outbox[3] ?? '');
  check('first send to an unknown peer is an invite', inviteB?.payload?.t === 'inv', outbox[3]?.slice(0, 40));
  await page.waitForFunction(() => document.querySelector('[contenteditable="true"]').innerText.trim() === 'hello there',
    null, { timeout: 4000 }).catch(() => {});
  check('draft is restored after our invite goes out', (await composerText()) === 'hello there', await composerText());

  await injectBubble(peerB.invite);
  await Bun.sleep(800);
  outbox = await sent();
  check('peer invite needs no duplicate reply once we invited', outbox.length === 4,
    `${outbox.length} sent; last: ${outbox.at(-1)?.slice(0, 30)}`);

  await page.evaluate(() => { document.querySelector('[contenteditable="true"]').textContent = ''; });
  await composer.click();
  await page.keyboard.type('hello friend');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__sent.length === 5, null, { timeout: 10000 }).catch(() => {});
  outbox = await sent();
  const msgB = decode(outbox[4] ?? '');
  check('message after handshake goes out as ciphertext',
    msgB?.payload?.t === 'msg' && typeof msgB?.payload?.b === 'string',
    outbox[4]?.slice(0, 40));
  let plainB = null;
  try { plainB = await peerB.decrypt(msgB.payload); } catch (error) { plainB = `ERROR: ${error?.message ?? error}`; }
  check('peer B decrypts the message with Signal', plainB === 'hello friend', String(plainB));
  check('peer B outgoing bubble is shown decrypted in place', await bubbleDecrypted('hello friend'));

  // --- flow 3: peer reinstalls (new key) and the channel self-heals ---------
  // No wipe, no reset: our extension auto-repins and answers with its invite.
  const peerB2 = await makePeer(peerB.handle);
  const beforeRekey = (await sent()).length;
  await injectBubble(peerB2.invite);
  await page.waitForFunction((n) => window.__sent.length === n, beforeRekey + 1, { timeout: 6000 }).catch(() => {});
  outbox = await sent();
  const rekeyReply = decode(outbox[beforeRekey] ?? '');
  check('a changed peer key is answered automatically with our invite',
    rekeyReply?.payload?.t === 'inv', outbox[beforeRekey]?.slice(0, 40));
  await Bun.sleep(500); // let the automatic reply finish leaving the composer

  await page.evaluate(() => { document.querySelector('[contenteditable="true"]').textContent = ''; });
  await composer.click();
  await page.keyboard.type('after reinstall');
  await page.keyboard.press('Enter');
  await page.waitForFunction((n) => window.__sent.length === n, beforeRekey + 2, { timeout: 10000 }).catch(() => {});
  outbox = await sent();
  const rekeyMsg = decode(outbox[beforeRekey + 1] ?? '');
  check('the next send after rekey goes out encrypted', rekeyMsg?.payload?.t === 'msg', outbox[beforeRekey + 1]?.slice(0, 40));
  let plainB2 = null;
  try { plainB2 = await peerB2.decrypt(rekeyMsg.payload); } catch (error) { plainB2 = `ERROR: ${error?.message ?? error}`; }
  check('the reinstalled peer decrypts the healed channel', plainB2 === 'after reinstall', String(plainB2));
  check('healed outgoing bubble is shown decrypted in place', await bubbleDecrypted('after reinstall'));

  // --- popup shows the page as connected, with fingerprint and peer --------
  await page.bringToFront();
  const popupUrl = `chrome-extension://${extensionId}/ui/popup.html`;
  await worker.evaluate((url) => { void chrome.tabs.create({ url, active: false }); }, popupUrl);
  let popup = null;
  for (let i = 0; i < 40 && !popup; i += 1) {
    await Bun.sleep(150);
    popup = context.pages().find((p) => p.url().startsWith(popupUrl)) ?? null;
  }
  if (popup) {
    await popup.waitForFunction(() => !document.querySelector('#connection')?.textContent?.startsWith('Checking'),
      null, { timeout: 5000 }).catch(() => {});
    await Bun.sleep(500);
    const view = await popup.evaluate(() => ({
      connection: document.querySelector('#connection')?.textContent,
      context: document.querySelector('#page-context')?.textContent,
      fingerprint: document.querySelector('#fingerprint')?.textContent,
      peers: [...document.querySelectorAll('#peers li')].map((el) => el.textContent),
      arming: document.querySelector('#arming .state')?.textContent,
      shortcut: document.querySelector('#shortcut')?.textContent,
    }));
    check('popup reports the page as connected', view.connection === `Connected · ${peerB.handle}`, view.connection);
    check('popup reports URL/type context', /^WhatsApp chat/.test(view.context ?? ''), view.context);
    check('popup shows our fingerprint', /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/.test(view.fingerprint ?? ''), view.fingerprint);
    check('popup lists both peers with fingerprints',
      view.peers.length === 2 && view.peers.every((text) => /[0-9A-F]{4}-/.test(text)),
      JSON.stringify(view.peers));
    check('popup shows encryption On and the bound key',
      view.arming === 'On' && view.shortcut === 'Ctrl+Shift+E', `${view.arming} / ${view.shortcut}`);
    await popup.close();
  } else {
    check('popup opens as a background tab', false, 'no popup page appeared');
  }

  // --- Instagram /direct/t/<thread id>: route survives a DOM layout change --
  const ig = await context.newPage();
  await ig.route('https://www.instagram.com/**', (route) => route.fulfill({
    status: 200, contentType: 'text/html', body: FAKE_IG,
  }));
  await ig.goto(`https://www.instagram.com/direct/t/${INSTAGRAM_THREAD}/`, { waitUntil: 'domcontentloaded' });
  const igChip = () => ig.evaluate(() => [...document.body.children]
    .find((el) => el.textContent?.startsWith('W2E'))?.textContent ?? null);
  await ig.waitForFunction(() => [...document.body.children]
    .some((el) => el.textContent?.startsWith('W2E')), null, { timeout: 10000 });
  check('Instagram thread URL identifies the DM with DOM display name',
    (await igChip()) === 'W2E on · @alice', await igChip());

  const igComposer = ig.locator('[contenteditable="true"]');
  await igComposer.click();
  await ig.keyboard.type('instagram invite');
  await ig.keyboard.press('Enter');
  await ig.waitForFunction(() => window.__igSent.length === 1, null, { timeout: 8000 }).catch(() => {});
  let igOut = await ig.evaluate(() => window.__igSent);
  check('Instagram first send goes out as an invite', decode(igOut[0] ?? '')?.payload?.t === 'inv',
    igOut[0]?.slice(0, 40));
  await Bun.sleep(500);

  // Reply handshake, then remove the profile-link header entirely: the /direct/t/
  // route alone must still keep the same conversation peer and encryption working.
  await ig.evaluate((frame) => {
    const bubble = document.createElement('div');
    bubble.className = 'ig-bubble incoming';
    bubble.textContent = frame;
    document.getElementById('ig-chat').appendChild(bubble);
  }, peerC.invite);
  await ig.waitForFunction(() => [...document.querySelectorAll('.ig-bubble.incoming')]
    .some((el) => el.textContent.includes('Web-e2e handshake')), null, { timeout: 5000 }).catch(() => {});
  await ig.evaluate(() => { document.querySelector('[role="main"] header').remove(); });
  await ig.waitForFunction(() => [...document.body.children]
    .some((el) => el.textContent === 'W2E on · Instagram DM'), null, { timeout: 4000 }).catch(() => {});
  check('Instagram route still identifies the DM after the header DOM is gone',
    (await igChip()) === 'W2E on · Instagram DM', await igChip());

  await ig.evaluate(() => { document.querySelector('[contenteditable="true"]').textContent = ''; });
  await igComposer.click();
  await ig.keyboard.type('route survives layout');
  await ig.keyboard.press('Enter');
  await ig.waitForFunction(() => window.__igSent.length === 2, null, { timeout: 8000 }).catch(() => {});
  igOut = await ig.evaluate(() => window.__igSent);
  const igMsg = decode(igOut[1] ?? '');
  check('Instagram send after layout change is ciphertext',
    igMsg?.payload?.t === 'msg' && typeof igMsg?.payload?.b === 'string', igOut[1]?.slice(0, 40));
  let igPlain = null;
  try { igPlain = await peerC.decrypt(igMsg.payload); } catch (error) { igPlain = `ERROR: ${error?.message ?? error}`; }
  check('Instagram peer decrypts with the URL-route conversation key',
    igPlain === 'route survives layout', String(igPlain));
  await ig.close();
} catch (error) {
  check('e2e run completed', false, error?.stack ?? String(error));
} finally {
  await browser?.close().catch(() => {});
  child.kill('SIGTERM');
  await Bun.sleep(300);
  if (stderr.split('\n').some((line) => /Uncaught|Extension error/i.test(line))) {
    console.log('\n--- browser errors ---');
    console.log(stderr.split('\n').filter((line) => /Uncaught|Extension error/i.test(line)).slice(0, 20).join('\n'));
  }
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
