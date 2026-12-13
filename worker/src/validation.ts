import type { SubscribeBody, UnsubscribeBody } from './types';

export const MAX_JSON_BODY_BYTES = 2048;
export const MAX_ENDPOINT_LENGTH = 2048;

const EXACT_ALLOWED_HOSTS = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
]);

const SUFFIX_ALLOWED_HOSTS = [
  '.push.apple.com',
  '.push.services.mozilla.com',
  '.notify.windows.com',
];

const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;
const IPV4_LITERAL_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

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

export function isValidP256dh(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const bytes = decodeBase64Url(value);
  // Uncompressed P-256 EC public key: 0x04 prefix + 32-byte X + 32-byte Y = 65 bytes.
  return bytes !== null && bytes.length === 65 && bytes[0] === 0x04;
}

export function isValidAuthSecret(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const bytes = decodeBase64Url(value);
  return bytes !== null && bytes.length === 16;
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function isAllowedPushEndpoint(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_ENDPOINT_LENGTH) return false;
  if (hasControlOrWhitespace(value)) return false;

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') return false;
  if (parsed.port !== '') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.pathname.length <= 1) return false;

  const host = parsed.hostname.toLowerCase();
  if (!host || host.includes(':') || host.startsWith('[') || IPV4_LITERAL_RE.test(host)) {
    return false;
  }

  const labels = host.split('.');
  if (labels.some((label) => !HOST_LABEL_RE.test(label))) {
    return false;
  }

  if (EXACT_ALLOWED_HOSTS.has(host)) return true;

  return SUFFIX_ALLOWED_HOSTS.some(
    (suffix) => host.endsWith(suffix) && host.length > suffix.length,
  );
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

  if (
    !isAllowedPushEndpoint(record.endpoint) ||
    !isValidP256dh(keyRecord.p256dh) ||
    !isValidAuthSecret(keyRecord.auth)
  ) {
    return null;
  }

  return {
    endpoint: record.endpoint,
    keys: {
      p256dh: keyRecord.p256dh,
      auth: keyRecord.auth,
    },
  };
}

export function parseUnsubscribeBody(data: unknown): UnsubscribeBody | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;

  if (!isAllowedPushEndpoint(record.endpoint) || !isValidAuthSecret(record.auth)) {
    return null;
  }

  return {
    endpoint: record.endpoint,
    auth: record.auth,
  };
}
