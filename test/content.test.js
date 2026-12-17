// Runs the real content script against a fake WhatsApp page. This is the layer that
// repeatedly failed in the browser, so it gets asserted rather than reasoned about.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { encode } from '../src/shared.js';

const sent = [];
const storage = {};
const listeners = [];
const messageListeners = [];
const wire = []; // exactly what the platform was handed, frame or plaintext
let frameReply = { ok: true };

const window = new Window({ url: 'https://web.whatsapp.com/' });
window.document.body.innerHTML = `
  <div id="main">
    <header><span dir="auto">+15551234567</span></header>
    <div data-id="false_15551234567@c.us_3EB0ABC"></div>
    <footer>
      <div contenteditable="true" role="textbox"></div>
      <button aria-label="Send"><span data-icon="send"></span></button>
    </footer>
  </div>`;

for (const key of [
  'document', 'Node', 'NodeFilter', 'Element', 'HTMLElement', 'Event',
  'KeyboardEvent', 'InputEvent', 'MutationObserver', 'HTMLTextAreaElement',
  'HTMLInputElement', 'getSelection', 'location',
]) {
  globalThis[key] = key === 'location' ? window.location : window[key];
}

// happy-dom has no command layer; keep the test deterministic.
window.document.execCommand = () => false;
window.setInterval = () => 0;

// The platform side: sending consumes the composer, exactly as a real one does.
// `platformSends = false` models the failure that used to eat the user's draft.
let platformSends = true;
function consume() {
  if (!platformSends) return;
  wire.push(composer().textContent);
  composer().textContent = '';
}

globalThis.chrome = {
  runtime: {
    sendMessage: async (message) => {
      sent.push(message);
      if (message.type === 'encrypt') return { ok: true, mode: 'send', frame: '[[w2e:1:PAYLOAD]]' };
      if (message.type === 'frame') return frameReply;
      if (message.type === 'toggle' || message.type === 'shortcut') {
        // Stands in for the worker, which owns the flag and writes it to storage.
        storage.armed = storage.armed === false;
        for (const fn of listeners) fn({ armed: { newValue: storage.armed } }, 'local');
        return { ok: true, armed: storage.armed };
      }
      return { ok: true };
    },
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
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
    onChanged: { addListener: (fn) => listeners.push(fn) },
  },
};

const composer = () => window.document.querySelector('#main footer [contenteditable="true"]');
const chip = () => [...window.document.body.children].find((el) => el.textContent.startsWith('W2E'));
const toast = () => document.getElementById('w2e-toast')?.textContent ?? '';
const key = (k, mods = {}) => new window.KeyboardEvent('keydown', {
  key: k, bubbles: true, cancelable: true, ...mods,
});

function messageToPage(message) {
  return new Promise((resolve) => {
    for (const fn of messageListeners) fn(message, {}, resolve);
  });
}

// Registered before the content script loads; the document-level capture listener in
// the script still runs first, which is exactly how a real page behaves.
window.document.querySelector('#main footer button').addEventListener('click', consume);
composer().addEventListener('keydown', (event) => {
  if (event.key === 'Enter') consume();
});

const setArmed = (value) => {
  for (const fn of listeners) fn({ armed: { newValue: value } }, 'local');
};

beforeAll(async () => {
  await import('../src/content.js');
  await Bun.sleep(20);
});

afterAll(() => {
  void window.happyDOM?.close?.();
});

describe('content script on whatsapp', () => {
  test('attaches and mounts the state chip', () => {
    expect(chip()).toBeTruthy();
    expect(chip().textContent).toBe('W2E on · +15551234567');
  });

  test('ctrl+shift+e asks the worker and the chip follows storage', async () => {
    window.document.dispatchEvent(key('E', { ctrlKey: true, shiftKey: true }));
    await Bun.sleep(30);
    expect(sent.some((m) => m.type === 'shortcut')).toBe(true);
    expect(storage.armed).toBe(false);
    expect(chip().textContent).toBe('W2E off');

    window.document.dispatchEvent(key('E', { ctrlKey: true, shiftKey: true }));
    await Bun.sleep(30);
    expect(storage.armed).toBe(true);
    expect(chip().textContent).toBe('W2E on · +15551234567');
  });

  test('a storage change from another tab updates the chip', () => {
    setArmed(false);
    expect(chip().textContent).toBe('W2E off');
    setArmed(true);
    expect(chip().textContent).toBe('W2E on · +15551234567');
  });

  test('armed enter hands the platform a frame, never the words', async () => {
    sent.length = 0;
    wire.length = 0;
    composer().textContent = 'hello there';
    composer().dispatchEvent(key('Enter'));

    await Bun.sleep(500);
    expect(sent[0]?.type).toBe('encrypt');
    expect(sent[0]?.text).toBe('hello there');
    expect(sent[0]?.peer).toEqual({ platform: 'whatsapp', handle: '+15551234567', display: '+15551234567' });
    expect(wire.at(-1)).toContain('[[w2e:1:');
    expect(composer().textContent).toBe(''); // frame left the box
    expect(sent.some((m) => m.type === 'delivered')).toBe(true);
  });

  test('disarmed enter hands the platform the words themselves', async () => {
    setArmed(false);
    sent.length = 0;
    wire.length = 0;
    composer().textContent = 'plain text';
    const event = key('Enter');
    composer().dispatchEvent(event);

    await Bun.sleep(150);
    expect(sent.length).toBe(0);
    expect(event.defaultPrevented).toBe(false);
    expect(wire.at(-1)).toBe('plain text');
    setArmed(true);
  });

  test('a failed delivery gives the draft back instead of losing it', async () => {
    platformSends = false;
    sent.length = 0;
    wire.length = 0;
    composer().textContent = 'do not lose me';

    composer().dispatchEvent(key('Enter'));
    await Bun.sleep(500);

    expect(sent.some((m) => m.type === 'encrypt')).toBe(true);
    expect(composer().textContent).toBe('do not lose me');
    expect(toast()).toContain('back in the box');
    expect(sent.some((m) => m.type === 'delivered')).toBe(false);

    platformSends = true;
    composer().textContent = '';
  });

  test('a repeat of the enter key does not trigger a second send', async () => {
    sent.length = 0;
    composer().textContent = 'hold enter';
    composer().dispatchEvent(key('Enter', { repeat: true }));
    await Bun.sleep(80);
    expect(sent.filter((m) => m.type === 'encrypt').length).toBe(0);
    composer().textContent = '';
  });

  test('an outbound frame written to the composer is not rewritten as incoming', async () => {
    sent.length = 0;
    setArmed(true);
    const frame = '[[w2e:1:QUJDREVGRw]]';
    composer().textContent = frame;
    await Bun.sleep(250); // let the mutation observer flush
    expect(composer().textContent).toBe(frame);
    expect(sent.some((m) => m.type === 'frame')).toBe(false);
    composer().textContent = '';
  });

  test('a broken incoming frame refreshes the channel on its own', async () => {
    sent.length = 0;
    wire.length = 0;
    setArmed(true);
    frameReply = {
      ok: false,
      code: 'decrypt-failed',
      resync: encode({ t: 'inv', v: 1, id: 'resync01' }),
    };
    const bubble = window.document.createElement('div');
    bubble.textContent = encode({ t: 'msg', id: 'cccc0000', ty: 1, b: 'AQID' });
    window.document.querySelector('#main').append(bubble);

    await Bun.sleep(600);

    expect(bubble.textContent).toContain('refreshing secure channel');
    expect(wire.some((text) => text.startsWith('[[w2e:1:'))).toBe(true);
    expect(sent.some((m) => m.type === 'delivered')).toBe(true);
    bubble.remove();
    frameReply = { ok: true };
    composer().textContent = '';
  });

  test('the popup can ping the page and switch it', async () => {
    const ping = await messageToPage({ type: 'ping' });
    expect(ping.ok).toBe(true);
    expect(ping.armed).toBe(true);
    expect(ping.peer.handle).toBe('+15551234567');

    const off = await messageToPage({ type: 'arm', armed: false });
    expect(off.armed).toBe(false);
    expect(chip().textContent).toBe('W2E off');
    expect(await messageToPage({ type: 'ping' })).toMatchObject({ armed: false });
    await messageToPage({ type: 'arm', armed: true });
  });

  test('a saved-contact header name is not mistaken for a group', async () => {
    const row = window.document.querySelector('[data-id]');
    const header = window.document.querySelector('#main header span');
    const oldTitle = header.textContent;
    row.remove();
    header.textContent = 'Alice';

    const ping = await messageToPage({ type: 'ping' });
    expect(ping.context.kind).toBe('chat');
    expect(ping.peer).toBeNull();

    const groupRow = window.document.createElement('div');
    groupRow.dataset.id = 'false_120363000000000000@g.us_ABC';
    const quote = window.document.createElement('div');
    quote.dataset.id = 'false_15551234567@c.us_QUOTE';
    groupRow.append(quote);
    window.document.querySelector('#main').append(groupRow);
    const groupPing = await messageToPage({ type: 'ping' });
    expect(groupPing.context.kind).toBe('group');
    expect(groupPing.peer).toBeNull();

    groupRow.remove();
    header.textContent = oldTitle;
    window.document.querySelector('#main').prepend(row);
  });
});
