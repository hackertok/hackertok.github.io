export const BASE_CONNECT_SRC = [
  "'self'",
  'https://hn.algolia.com',
  'wss://*.firebaseio.com',
] as const;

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

  return parsed.origin;
}

export function buildConnectSrc(rawPushApiUrl: string | undefined): string {
  const pushOrigin = resolvePushApiOrigin(rawPushApiUrl);
  const sources = pushOrigin
    ? [...BASE_CONNECT_SRC, pushOrigin]
    : [...BASE_CONNECT_SRC];
  return `connect-src ${sources.join(' ')}`;
}
