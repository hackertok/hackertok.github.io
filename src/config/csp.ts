export const BASE_CONNECT_SRC = [
  "'self'",
  'https://hn.algolia.com',
  'wss://*.firebaseio.com',
] as const;

const IPV4_LITERAL_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isValidHttpsHostname(host: string): boolean {
  if (!host || host.includes(':') || host.startsWith('[') || IPV4_LITERAL_RE.test(host)) {
    return false;
  }
  const labels = host.split('.');
  return labels.length >= 2 && labels.every((label) => HOST_LABEL_RE.test(label));
}

/**
 * Validates and extracts the origin for an optional build-time VITE_PUSH_API_URL.
 * Blank or whitespace-only values (such as an unset GitHub Actions repo variable)
 * are treated as unset and return null. Non-empty invalid or non-HTTPS URLs throw
 * so the production build fails loudly instead of shipping a weak or broken CSP.
 */
export function resolvePushApiOrigin(rawUrl: string | undefined): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`[html-meta-csp] Invalid VITE_PUSH_API_URL: "${trimmed}"`);
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(
      `[html-meta-csp] VITE_PUSH_API_URL must use https:// in production builds (received "${parsed.protocol}")`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error('[html-meta-csp] VITE_PUSH_API_URL must not include credentials');
  }
  if (!isValidHttpsHostname(parsed.hostname.toLowerCase())) {
    throw new Error(`[html-meta-csp] Invalid VITE_PUSH_API_URL hostname: "${parsed.hostname}"`);
  }

  return parsed.origin;
}

export function buildConnectSrc(rawPushApiUrl: string | undefined): string {
  const pushOrigin = resolvePushApiOrigin(rawPushApiUrl);
  const sources = pushOrigin
    ? [...BASE_CONNECT_SRC, pushOrigin]
    : [...BASE_CONNECT_SRC];
  return `connect-src ${sources.join(' ')}`;
}
