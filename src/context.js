// URL and route context. This is the stable half of chat detection: platforms move
// their DOM around, but conversation URLs tend to keep a recognizable shape. The
// content script combines this with DOM hints (display name, group markers) instead
// of making every selector load-bearing.

export const PLATFORM_LABELS = {
  whatsapp: 'WhatsApp',
  instagram: 'Instagram',
  messenger: 'Messenger',
  telegram: 'Telegram',
  x: 'X',
};

const HOSTS = {
  whatsapp: ['web.whatsapp.com'],
  instagram: ['instagram.com'],
  messenger: ['messenger.com', 'facebook.com'],
  telegram: ['web.telegram.org'],
  x: ['x.com', 'twitter.com'],
};

const cleanHost = (host) => String(host ?? '').toLowerCase().replace(/^www\./, '');

export function platformForHost(host) {
  const name = cleanHost(host);
  for (const [platform, hosts] of Object.entries(HOSTS)) {
    if (hosts.some((candidate) => name === candidate || name.endsWith(`.${candidate}`))) {
      return platform;
    }
  }
  return null;
}

export function platformLabel(platform) {
  return PLATFORM_LABELS[platform] ?? 'Web-e2e';
}

function context(platform, values) {
  return {
    platform,
    host: null,
    kind: 'unknown',
    route: 'other',
    id: null,
    handle: null,
    display: null,
    label: platformLabel(platform),
    source: 'url',
    ...values,
  };
}

function threadId(value) {
  const raw = String(value ?? '');
  let id;
  try {
    id = decodeURIComponent(raw).trim();
  } catch {
    id = raw.trim();
  }
  return /^[A-Za-z0-9_-]{2,80}$/.test(id) ? id : null;
}

function phoneHandle(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15 ? `+${digits}` : null;
}

function whatsapp(url) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const phone = phoneHandle(url.searchParams.get('phone'));
  if (phone) {
    return context('whatsapp', {
      kind: 'dm', route: path === '/send' ? 'send' : 'chat',
      id: phone.slice(1), handle: phone, display: phone, label: 'WhatsApp chat',
    });
  }
  const chat = /^\/chat\/([^/]+)$/.exec(path);
  const fromPath = chat ? phoneHandle(chat[1]) : null;
  if (fromPath) {
    return context('whatsapp', {
      kind: 'dm', route: 'chat', id: fromPath.slice(1), handle: fromPath,
      display: fromPath, label: 'WhatsApp chat',
    });
  }
  if (path === '/' || path === '') {
    // WhatsApp's single-page app usually keeps the conversation id in the DOM,
    // not the URL. The route still tells us the chat surface is present.
    return context('whatsapp', { kind: 'chat', route: 'app', label: 'WhatsApp chat' });
  }
  return context('whatsapp', { kind: 'unknown', route: 'other', label: 'WhatsApp' });
}

function instagram(url) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const match = /^\/direct\/t\/([^/]+)/.exec(path);
  const id = match ? threadId(match[1]) : null;
  if (id) {
    return context('instagram', {
      kind: 'dm', route: 'thread', id, handle: `thread:${id}`, label: 'Instagram DM',
    });
  }
  if (/^\/direct(?:\/(?:inbox|requests|new))?$/.test(path)) {
    return context('instagram', {
      kind: 'inbox',
      route: path.endsWith('/new') ? 'compose' : 'inbox',
      label: 'Instagram inbox',
    });
  }
  return context('instagram', { kind: 'other', route: 'other', label: 'Instagram' });
}

function messenger(url) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const patterns = [
    /^\/messages\/e2ee\/t\/([^/]+)/,
    /^\/messages\/t\/([^/]+)/,
    /^\/e2ee\/t\/([^/]+)/,
    /^\/t\/([^/]+)/,
    /^\/messages\/([^/]+)/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(path);
    const id = match ? threadId(match[1]) : null;
    if (id && !['requests', 'archived', 'new', 'compose'].includes(id.toLowerCase())) {
      return context('messenger', {
        kind: 'dm', route: 'thread', id, handle: `thread:${id}`, label: 'Messenger DM',
      });
    }
  }
  if (path === '/' || path === '/messages' || path === '/e2ee') {
    return context('messenger', { kind: 'inbox', route: 'inbox', label: 'Messenger inbox' });
  }
  return context('messenger', { kind: 'other', route: 'other', label: 'Messenger' });
}

function telegram(url) {
  const hash = url.hash.replace(/^#/, '');
  if (hash.startsWith('@')) {
    const username = /^@([A-Za-z0-9_]{3,32})$/.exec(hash)?.[1];
    if (username) {
      return context('telegram', {
        kind: 'dm', route: 'chat', id: username, handle: `@${username}`,
        display: `@${username}`, label: 'Telegram DM',
      });
    }
  }
  const numeric = /^(-?\d{3,20})$/.exec(hash);
  if (numeric) {
    const id = numeric[1];
    const group = id.startsWith('-');
    return context('telegram', {
      kind: group ? 'group' : 'dm', route: 'chat', id,
      handle: group ? null : `chat:${id}`,
      label: group ? 'Telegram group' : 'Telegram DM',
    });
  }
  if (url.pathname === '/' || /^\/(?:a|k)\/?$/.test(url.pathname)) {
    return context('telegram', { kind: 'inbox', route: 'inbox', label: 'Telegram inbox' });
  }
  return context('telegram', { kind: 'other', route: 'other', label: 'Telegram' });
}

function x(url) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const match = /^\/(?:messages|i\/chat)\/([^/]+)/.exec(path);
  const id = match ? threadId(match[1]) : null;
  if (id && !['compose', 'requests'].includes(id.toLowerCase())) {
    return context('x', {
      kind: 'dm', route: 'thread', id, handle: `thread:${id}`, label: 'X DM',
    });
  }
  if (/^\/(?:messages|i\/chat)\/?$/.test(path)) {
    return context('x', { kind: 'inbox', route: 'inbox', label: 'X inbox' });
  }
  return context('x', { kind: 'other', route: 'other', label: 'X' });
}

// Accepts a URL or a location-like object. Never throws: unsupported or malformed
// URLs become an explicit `unsupported` context instead of breaking the page.
export function detectContext(input) {
  let url;
  try {
    url = input instanceof URL ? input : new URL(String(input));
  } catch {
    return {
      platform: null, host: null, kind: 'unsupported', route: 'other',
      id: null, handle: null, display: null, label: 'Unsupported page', source: 'url',
    };
  }
  const platform = platformForHost(url.hostname);
  if (!platform) {
    return {
      platform: null, host: url.hostname, kind: 'unsupported', route: 'other',
      id: null, handle: null, display: null, label: 'Unsupported page', source: 'url',
    };
  }
  const found = platform === 'whatsapp' ? whatsapp(url)
    : platform === 'instagram' ? instagram(url)
      : platform === 'messenger' ? messenger(url)
        : platform === 'telegram' ? telegram(url)
          : x(url);
  found.host = url.hostname;
  return found;
}

export function contextLabel(found) {
  if (!found) return 'Web-e2e';
  if (found.kind === 'dm') return found.label ?? `${platformLabel(found.platform)} DM`;
  if (found.kind === 'group') return `${platformLabel(found.platform)} group`;
  if (found.kind === 'inbox') return `${platformLabel(found.platform)} inbox`;
  if (found.kind === 'chat') return `${platformLabel(found.platform)} chat`;
  if (found.kind === 'unsupported') return 'Unsupported page';
  return platformLabel(found.platform);
}
