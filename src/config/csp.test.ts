import { describe, it, expect } from 'vitest';
import { buildConnectSrc, resolvePushApiOrigin } from './csp';

describe('build-time CSP connect-src helper', () => {
  it('treats undefined, empty, and whitespace-only VITE_PUSH_API_URL as unset', () => {
    expect(resolvePushApiOrigin(undefined)).toBeNull();
    expect(resolvePushApiOrigin('')).toBeNull();
    expect(resolvePushApiOrigin('   \t\n  ')).toBeNull();

    const expectedBase = "connect-src 'self' https://hn.algolia.com wss://*.firebaseio.com";
    expect(buildConnectSrc(undefined)).toBe(expectedBase);
    expect(buildConnectSrc('')).toBe(expectedBase);
    expect(buildConnectSrc('   ')).toBe(expectedBase);
  });

  it('appends only the single normalized https origin when VITE_PUSH_API_URL is set', () => {
    expect(resolvePushApiOrigin('  https://push.hackertok.workers.dev/subscribe?x=1  ')).toBe(
      'https://push.hackertok.workers.dev',
    );
    expect(buildConnectSrc('https://push.hackertok.workers.dev/')).toBe(
      "connect-src 'self' https://hn.algolia.com wss://*.firebaseio.com https://push.hackertok.workers.dev",
    );
  });

  it('rejects non-https protocols, malformed URLs, credentials, and CSP/HTML-breaking hostnames', () => {
    expect(() => resolvePushApiOrigin('http://push.hackertok.workers.dev')).toThrow(/https:\/\//);
    expect(() => resolvePushApiOrigin('http://localhost:8787')).toThrow(/https:\/\//);
    expect(() => resolvePushApiOrigin('javascript:alert(1)')).toThrow(/https:\/\//);
    expect(() => resolvePushApiOrigin('not a url')).toThrow(/Invalid VITE_PUSH_API_URL/);
    expect(() => resolvePushApiOrigin('https://user:pass@push.hackertok.workers.dev')).toThrow(
      /credentials/,
    );
    expect(() => resolvePushApiOrigin('https://a.com;script-src')).toThrow(/hostname/);
    expect(() => resolvePushApiOrigin('https://a.com"x')).toThrow(/hostname/);
    expect(() => resolvePushApiOrigin("https://a.com'x")).toThrow(/hostname/);
    expect(() => resolvePushApiOrigin('https://127.0.0.1')).toThrow(/hostname/);
  });
});
