import { describe, expect, test } from 'bun:test';
import {
  decode, encode, fingerprint, igHandle, isFrame, peerKey, sameKey, waHandle,
} from '../src/shared.js';

describe('frame', () => {
  test('round-trips a payload', () => {
    const payload = { t: 'msg', id: '0123456789abcdef', ty: 3, b: 'AQID' };
    const frame = encode(payload);
    expect(frame.startsWith('[[w2e:1:')).toBe(true);
    expect(decode(frame)?.payload).toEqual(payload);
    expect(isFrame(frame)).toBe(true);
  });

  test('survives unicode', () => {
    const payload = { t: 'msg', id: 'aaaaaaaaaaaaaaaa', ty: 1, b: 'x', note: 'héllo 🔐 مرحبا' };
    expect(decode(encode(payload))?.payload).toEqual(payload);
  });

  test('rejects non-frames and garbage', () => {
    expect(isFrame('hello')).toBe(false);
    expect(isFrame('[[w2e:1:not base64!]]')).toBe(false);
    expect(decode('[[w2e:1:AAAA]]')).toBe(null);
  });
});

describe('peer identity', () => {
  test('whatsapp accepts numbers only', () => {
    expect(waHandle('false_15551234567@c.us')).toBe('+15551234567');
    expect(waHandle('15551234567@s.whatsapp.net')).toBe('+15551234567');
    expect(waHandle('+1 (555) 123-4567')).toBe('+15551234567');
    expect(waHandle('John')).toBe(null);
    expect(waHandle('123456789-15551234567@g.us')).toBe(null);
  });

  test('instagram uses the username, not the thread id', () => {
    expect(igHandle('/alice/')).toBe('alice');
    expect(igHandle('https://www.instagram.com/alice.smith/')).toBe('alice.smith');
    expect(igHandle('/direct/t/123456789/')).toBe(null);
    expect(igHandle('/explore/')).toBe(null);
  });

  test('peer keys and key comparison', () => {
    expect(peerKey('whatsapp', '+15551234567')).toBe('whatsapp:+15551234567');
    expect(sameKey(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(sameKey(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
    expect(sameKey(new Uint8Array([1]), new Uint8Array([1, 2]))).toBe(false);
  });

  test('fingerprint is stable and grouped', async () => {
    const key = new Uint8Array(33).fill(7);
    const print = await fingerprint(key);
    expect(print).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
    expect(await fingerprint(key)).toBe(print);
  });
});
