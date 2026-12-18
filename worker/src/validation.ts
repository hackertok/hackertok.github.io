import type { SubscribeBody, UnsubscribeBody } from './types';

export const MAX_JSON_BODY_BYTES = 2048;
export const MAX_ENDPOINT_LENGTH = 2048;

const EXACT_ALLOWED_HOSTS = new Set([
  'fcm.googleapis.com',
  // Chromium staging FCM host used by Chrome Beta/Dev/Canary and unbranded Linux Chromium builds.
  'jmt17.google.com',
  // Mozilla Autopush (Firefox Desktop and Android).
  'updates.push.services.mozilla.com',
]);

const APPLE_PUSH_SUFFIX = '.push.apple.com';
const WNS_PUSH_SUFFIX = '.notify.windows.com';
const WNS_PATHNAME = '/w/';
const WNS_QUERY_PREFIX = '?token=';
// WNS channel tokens are base64 URL-encoded by Microsoft WNS with lowercase hex
// escapes (`%2b`, `%2f`, `%3d`). Restricting strictly to this canonical encoding
// prevents unreserved escapes (`%42`), uppercase hex (`%2F`), or raw `+`/`/`/`=`
// from creating distinct D1 primary-key aliases for the same WNS channel.
const WNS_TOKEN_RE = /^(?:[A-Za-z0-9_-]|%2[bf]|%3d)+$/;
const MOZILLA_PUSH_HOST = 'updates.push.services.mozilla.com';
const MOZILLA_V2_PREFIX = '/wpush/v2/';

const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;
const IPV4_LITERAL_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeBase64Url(input: string): Uint8Array | null {
  if (!input || !BASE64URL_RE.test(input)) return null;
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.length % 4 === 0
    ? normalized
    : normalized + '='.repeat(4 - (normalized.length % 4));
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function normalizeP256dh(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const bytes = decodeBase64Url(value);
  // Uncompressed P-256 EC public key: 0x04 prefix + 32-byte X + 32-byte Y = 65 bytes.
  if (bytes?.length !== 65 || bytes[0] !== 0x04) return null;
  return encodeBase64Url(bytes);
}

export function isValidP256dh(value: unknown): value is string {
  return normalizeP256dh(value) !== null;
}

export async function isValidP256CurvePoint(value: string): Promise<boolean> {
  const bytes = decodeBase64Url(value);
  if (bytes?.length !== 65 || bytes[0] !== 0x04) return false;
  try {
    await crypto.subtle.importKey(
      'raw',
      bytes,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      [],
    );
    return true;
  } catch {
    return false;
  }
}

export function normalizeAuthSecret(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const bytes = decodeBase64Url(value);
  if (bytes?.length !== 16) return null;
  return encodeBase64Url(bytes);
}

export function isValidAuthSecret(value: unknown): value is string {
  return normalizeAuthSecret(value) !== null;
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isSingleLabelSubdomain(host: string, suffix: string): boolean {
  if (!host.endsWith(suffix) || host.length <= suffix.length) return false;
  const prefix = host.slice(0, host.length - suffix.length);
  return !prefix.includes('.') && HOST_LABEL_RE.test(prefix);
}

export function isValidDnsHostname(host: string): boolean {
  if (!host || host.includes(':') || host.startsWith('[') || IPV4_LITERAL_RE.test(host)) {
    return false;
  }
  const labels = host.split('.');
  return labels.length >= 2 && labels.every((label) => HOST_LABEL_RE.test(label));
}

export function isAllowedPushEndpoint(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_ENDPOINT_LENGTH) return false;
  if (hasControlOrWhitespace(value) || value.includes('\\') || value.includes('#')) return false;

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }

  // Require strict WHATWG canonical form so case variants (`FCM.googleapis.com`),
  // explicit default ports (`:443`), and dot-segments (`/a/../`) cannot alias the
  // same wire endpoint as distinct primary keys in D1.
  if (parsed.href !== value) return false;
  if (parsed.protocol !== 'https:') return false;
  if (parsed.port !== '') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.hash !== '') return false;
  if (parsed.pathname.length <= 1 || parsed.pathname.includes('//') || parsed.pathname.includes('%')) {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  if (!isValidDnsHostname(host)) {
    return false;
  }

  const isWnsHost = isSingleLabelSubdomain(host, WNS_PUSH_SUFFIX);
  const isAppleHost =
    host.endsWith(APPLE_PUSH_SUFFIX) && host.length > APPLE_PUSH_SUFFIX.length;
  const isExactHost = EXACT_ALLOWED_HOSTS.has(host);

  if (!isExactHost && !isAppleHost && !isWnsHost) {
    return false;
  }

  if (isWnsHost) {
    // Edge / WNS endpoints use `/w/?token=<canonical-urlencoded-base64>`.
    if (
      parsed.pathname !== WNS_PATHNAME ||
      !parsed.search.startsWith(WNS_QUERY_PREFIX)
    ) {
      return false;
    }
    const token = parsed.search.slice(WNS_QUERY_PREFIX.length);
    return WNS_TOKEN_RE.test(token);
  }

  // Non-WNS push vendors never use query strings or trailing slashes on tokens;
  // rejecting both prevents query (`?1`) and trailing-slash (`.../token/`) aliases.
  if (value.includes('?') || parsed.search !== '' || parsed.pathname.endsWith('/')) {
    return false;
  }

  // Mozilla Autopush `/wpush/v1/` endpoints skip VAPID verification; require `/wpush/v2/`.
  if (
    host === MOZILLA_PUSH_HOST &&
    (!parsed.pathname.startsWith(MOZILLA_V2_PREFIX) ||
      parsed.pathname.length <= MOZILLA_V2_PREFIX.length)
  ) {
    return false;
  }

  return true;
}

function parseIpv4Octets(value: string): [number, number, number, number] | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const num = Number.parseInt(part, 10);
    if (num < 0 || num > 255) return null;
    octets.push(num);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function parseIpv6Hextets(raw: string): number[] | null {
  // Strip optional zone index (e.g. fe80::1%eth0).
  const ip = raw.split('%')[0].toLowerCase();
  if (!ip) return null;

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (part: string, allowTrailingIpv4: boolean): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (allowTrailingIpv4 && i === tokens.length - 1 && token.includes('.')) {
        const octets = parseIpv4Octets(token);
        if (!octets) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const hextets = parseSegmentList(doubleColonParts[0], true);
    return hextets?.length === 8 ? hextets : null;
  }

  const left = parseSegmentList(doubleColonParts[0], false);
  const right = parseSegmentList(doubleColonParts[1], true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Normalizes `CF-Connecting-IP` for edge rate limiting:
 * - IPv4 addresses are kept verbatim.
 * - IPv4-mapped IPv6 (`::ffff:a.b.c.d`) folds to its IPv4 address.
 * - All other IPv6 addresses are aggregated to their canonical `/64` prefix so
 *   rotating host bits inside a single `/64` cannot bypass per-client limits.
 */
export function normalizeClientIpForRateLimit(rawIp: string | null): string {
  const trimmed = (rawIp ?? '').trim();
  if (!trimmed) return 'unknown';

  if (!trimmed.includes(':')) {
    const octets = parseIpv4Octets(trimmed);
    return octets ? octets.join('.') : 'unknown';
  }

  const hextets = parseIpv6Hextets(trimmed);
  if (!hextets) return 'unknown';

  // Fold IPv4-mapped IPv6 (`::ffff:0:0/96`) into the IPv4 bucket.
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    return `${hextets[6] >> 8}.${hextets[6] & 0xff}.${hextets[7] >> 8}.${hextets[7] & 0xff}`;
  }

  const prefix = hextets
    .slice(0, 4)
    .map((h) => h.toString(16).padStart(4, '0'))
    .join(':');
  return `${prefix}::/64`;
}

export type JsonBodyResult =
  | { ok: true; data: unknown }
  | { ok: false; status: 400 | 413; error: string };

export async function readJsonBody(
  request: Request,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<JsonBodyResult> {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const length = Number.parseInt(declared, 10);
    if (Number.isFinite(length) && length > maxBytes) {
      return { ok: false, status: 413, error: 'Payload too large' };
    }
  }

  if (!request.body) {
    return { ok: false, status: 400, error: 'Missing request body' };
  }

  const reader = (request.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => { /* ignore cancel error */ });
        return { ok: false, status: 413, error: 'Payload too large' };
      }
      chunks.push(chunk);
    }
  } catch {
    return { ok: false, status: 400, error: 'Unable to read request body' };
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(merged);
    return { ok: true, data: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON body' };
  }
}

export function parseSubscribeBody(data: unknown): SubscribeBody | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const keys = record.keys;
  if (!keys || typeof keys !== 'object') return null;
  const keyRecord = keys as Record<string, unknown>;

  if (!isAllowedPushEndpoint(record.endpoint)) return null;
  const p256dh = normalizeP256dh(keyRecord.p256dh);
  const auth = normalizeAuthSecret(keyRecord.auth);
  if (!p256dh || !auth) return null;

  return {
    endpoint: record.endpoint,
    keys: {
      p256dh,
      auth,
    },
  };
}

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseUnsubscribeBody(data: unknown): UnsubscribeBody | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;

  if (!isAllowedPushEndpoint(record.endpoint)) return null;
  const auth = normalizeAuthSecret(record.auth);
  if (!auth) return null;

  return {
    endpoint: record.endpoint,
    auth,
  };
}
