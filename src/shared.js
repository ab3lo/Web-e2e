// Pure helpers: wire format, peer identity, byte conversions. No DOM, no storage.

const FRAME = /^\[\[w2e:1:([A-Za-z0-9_-]+)\]\]$/;

export function encode(payload) {
  return `[[w2e:1:${b64url(new TextEncoder().encode(JSON.stringify(payload)))}]]`;
}

export function decode(text) {
  const match = FRAME.exec(text.trim());
  if (!match) return null;
  try {
    return { payload: JSON.parse(new TextDecoder().decode(unb64url(match[1]))) };
  } catch {
    return null;
  }
}

export function isFrame(text) {
  return FRAME.test(text.trim());
}

// Accepts a Uint8Array or a raw ArrayBuffer: key material arrives as both, and
// reading `.length` on an ArrayBuffer silently yields nothing.
export function b64url(value) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64url(text) {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export function ab(value) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

export function randomId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function peerKey(platform, handle) {
  return `${platform}:${handle}`;
}

// WhatsApp rows carry "false_15551234567@c.us". A display name is not an identity.
export function waHandle(raw) {
  if (typeof raw !== 'string' || raw.includes('@g.us')) return null;
  const jid = /(\d{6,15})@(?:c\.us|s\.whatsapp\.net)/.exec(raw);
  if (jid) return `+${jid[1]}`;
  if (!/^\s*\+?[\d\s().-]{7,20}\s*$/.test(raw)) return null;
  const digits = raw.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15 ? `+${digits}` : null;
}

const IG_RESERVED = new Set([
  'explore', 'reels', 'direct', 'accounts', 'p', 'stories',
  'about', 'legal', 'developer', 'api', 'privacy', 'terms',
]);

// Thread ids are per-account; the username is the only stable global identity.
export function igHandle(href) {
  if (typeof href !== 'string') return null;
  const match = /^(?:https?:\/\/(?:www\.)?instagram\.com)?\/([A-Za-z0-9._]{1,30})\/?$/.exec(href);
  const handle = match?.[1]?.toLowerCase();
  return handle && !IG_RESERVED.has(handle) ? handle : null;
}

export function sameKey(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

// Short human-comparable fingerprint, e.g. "A1B2-C3D4-E5F6-0718".
export async function fingerprint(pubKey) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', pubKey));
  const hex = Array.from(digest.subarray(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
  return hex.toUpperCase().match(/.{4}/g).join('-');
}
