import { describe, expect, test } from 'bun:test';
import { detectContext, platformForHost } from '../src/context.js';

describe('URL-based conversation context', () => {
  test('Instagram direct thread URL is a stable conversation identity', () => {
    const ctx = detectContext('https://www.instagram.com/direct/t/340282366841710300949128146051791844471/');
    expect(ctx).toMatchObject({
      platform: 'instagram',
      kind: 'dm',
      route: 'thread',
      id: '340282366841710300949128146051791844471',
      handle: 'thread:340282366841710300949128146051791844471',
      source: 'url',
    });
  });

  test('Instagram inbox and feed are classified without any DOM', () => {
    expect(detectContext('https://www.instagram.com/direct/inbox/')).toMatchObject({
      platform: 'instagram', kind: 'inbox', handle: null,
    });
    expect(detectContext('https://www.instagram.com/')).toMatchObject({
      platform: 'instagram', kind: 'other', handle: null,
    });
  });

  test('WhatsApp query and chat routes carry a phone identity', () => {
    expect(detectContext('https://web.whatsapp.com/send?phone=15551234567')).toMatchObject({
      platform: 'whatsapp', kind: 'dm', handle: '+15551234567', id: '15551234567',
    });
    expect(detectContext('https://web.whatsapp.com/chat/15551234567')).toMatchObject({
      platform: 'whatsapp', kind: 'dm', handle: '+15551234567',
    });
    expect(detectContext('https://web.whatsapp.com/')).toMatchObject({
      platform: 'whatsapp', kind: 'chat', handle: null,
    });
  });

  test('Messenger and Facebook message routes share one thread model', () => {
    expect(detectContext('https://www.messenger.com/e2ee/t/123456789/')).toMatchObject({
      platform: 'messenger', kind: 'dm', id: '123456789', handle: 'thread:123456789',
    });
    expect(detectContext('https://www.facebook.com/messages/e2ee/t/987654321/')).toMatchObject({
      platform: 'messenger', kind: 'dm', id: '987654321', handle: 'thread:987654321',
    });
    expect(detectContext('https://www.messenger.com/')).toMatchObject({
      platform: 'messenger', kind: 'inbox',
    });
  });

  test('Telegram hash routing distinguishes users from groups', () => {
    expect(detectContext('https://web.telegram.org/a/#123456789')).toMatchObject({
      platform: 'telegram', kind: 'dm', handle: 'chat:123456789',
    });
    expect(detectContext('https://web.telegram.org/k/#@alice')).toMatchObject({
      platform: 'telegram', kind: 'dm', handle: '@alice', display: '@alice',
    });
    expect(detectContext('https://web.telegram.org/a/#-1001234567890')).toMatchObject({
      platform: 'telegram', kind: 'group', handle: null,
    });
  });

  test('X conversations use the message thread in the path', () => {
    expect(detectContext('https://x.com/messages/12345-67890')).toMatchObject({
      platform: 'x', kind: 'dm', id: '12345-67890', handle: 'thread:12345-67890',
    });
    expect(detectContext('https://twitter.com/messages/')).toMatchObject({
      platform: 'x', kind: 'inbox',
    });
  });

  test('unsupported and malformed URLs fail closed', () => {
    expect(detectContext('https://example.com/direct/t/123')).toMatchObject({
      platform: null, kind: 'unsupported', handle: null,
    });
    expect(detectContext('not a url')).toMatchObject({
      platform: null, kind: 'unsupported', handle: null,
    });
    expect(detectContext('https://www.instagram.com/direct/t/%E0%A4%A')).toMatchObject({
      platform: 'instagram', kind: 'other', handle: null,
    });
    expect(platformForHost('www.instagram.com')).toBe('instagram');
    expect(platformForHost('web.whatsapp.com')).toBe('whatsapp');
    expect(platformForHost('evil-instagram.com')).toBe(null);
  });
});
