export interface PushConfig {
  apiUrl: string;
  vapidPublicKey: Uint8Array<ArrayBuffer>;
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;

/**
 * Decodes a base64url-encoded 65-byte uncompressed P-256 VAPID public key
 * synchronously so `pushManager.subscribe()` can run inside a user gesture
 * without any preceding `await`.
 */
export function decodeVapidPublicKey(encoded: string): Uint8Array<ArrayBuffer> | null {
  const trimmed = encoded.trim();
  if (!trimmed || !BASE64URL_RE.test(trimmed)) return null;
  const base64 = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.length % 4 === 0
    ? base64
    : base64 + '='.repeat(4 - (base64.length % 4));
  try {
    const binary = atob(padded);
    if (binary.length !== 65 || binary.charCodeAt(0) !== 0x04) return null;
    const buffer = new ArrayBuffer(65);
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < 65; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

const IPV4_LITERAL_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizePushApiUrl(raw: string | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    const isLocalhost =
      parsed.protocol === 'http:' &&
      (host === 'localhost' || host === '127.0.0.1');
    if (!isLocalhost) {
      if (parsed.protocol !== 'https:' || IPV4_LITERAL_RE.test(host)) return null;
      const labels = host.split('.');
      if (labels.length < 2 || !labels.every((label) => HOST_LABEL_RE.test(label))) {
        return null;
      }
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function parsePushConfig(
  rawApiUrl: string | undefined,
  rawVapidKey: string | undefined,
): PushConfig | null {
  const apiUrl = normalizePushApiUrl(rawApiUrl);
  if (!apiUrl || !rawVapidKey) return null;
  const vapidPublicKey = decodeVapidPublicKey(rawVapidKey);
  if (!vapidPublicKey) return null;
  return { apiUrl, vapidPublicKey };
}

export const PUSH_CONFIG: PushConfig | null = parsePushConfig(
  import.meta.env.VITE_PUSH_API_URL as string | undefined,
  import.meta.env.VITE_VAPID_PUBLIC_KEY as string | undefined,
);
