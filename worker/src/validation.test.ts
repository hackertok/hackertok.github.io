import { describe, it, expect } from 'vitest';
import {
  isAllowedPushEndpoint,
  isValidAuthSecret,
  isValidP256dh,
  normalizeClientIpForRateLimit,
  parsePositiveInt,
  parseSubscribeBody,
  parseUnsubscribeBody,
  readJsonBody,
} from './validation';
import { generateTestClientKeys } from './test-helpers';

describe('validation', () => {
  describe('isAllowedPushEndpoint', () => {
    it.each([
      'https://fcm.googleapis.com/fcm/send/dK3x9z:APA91bH-123_abc~xyz',
      'https://fcm.googleapis.com/wp/abc123_DEF-456',
      'https://jmt17.google.com/fcm/send/canary-token',
      'https://web.push.apple.com/QG123456',
      'https://us.web.push.apple.com/QG123456',
      'https://updates.push.services.mozilla.com/wpush/v2/token_123-abc==',
      'https://wns2-bl2p.notify.windows.com/w/?token=BQYAAAB%2f123%2b456%3d%3d',
    ])('allows valid canonical vendor endpoint: %s', (endpoint) => {
      expect(isAllowedPushEndpoint(endpoint)).toBe(true);
    });

    it.each([
      ['http scheme', 'http://fcm.googleapis.com/fcm/send/abc'],
      ['uppercase scheme', 'HTTPS://fcm.googleapis.com/fcm/send/abc'],
      ['uppercase hostname', 'https://FCM.googleapis.com/fcm/send/abc'],
      ['explicit default port 443', 'https://fcm.googleapis.com:443/fcm/send/abc'],
      ['explicit non-default port', 'https://fcm.googleapis.com:8443/fcm/send/abc'],
      ['userinfo', 'https://user:pass@fcm.googleapis.com/fcm/send/abc'],
      ['IPv4 literal', 'https://127.0.0.1/fcm/send/abc'],
      ['IPv6 literal', 'https://[::1]/fcm/send/abc'],
      ['non-allowlisted host', 'https://evil.example.com/push/123'],
      ['retired android.googleapis.com GCM host', 'https://android.googleapis.com/gcm/send/legacy-token'],
      ['jmt17 subdomain', 'https://evil.jmt17.google.com/fcm/send/1'],
      ['lookalike suffix without dot', 'https://evil-fcm.googleapis.com/send/1'],
      ['lookalike apple suffix', 'https://evilpush.apple.com/send/1'],
      ['bare suffix without subdomain', 'https://push.apple.com/send/1'],
      ['non-exact mozilla subdomain', 'https://other.push.services.mozilla.com/wpush/v2/tok'],
      ['mozilla non-VAPID v1 path', 'https://updates.push.services.mozilla.com/wpush/v1/tok'],
      ['mozilla empty v2 token', 'https://updates.push.services.mozilla.com/wpush/v2/'],
      ['multi-label WNS subdomain', 'https://a.b.notify.windows.com/w/?token=xyz'],
      ['WNS missing query', 'https://wns2-bl2p.notify.windows.com/w/'],
      ['WNS empty query', 'https://wns2-bl2p.notify.windows.com/w/?'],
      ['WNS empty token', 'https://wns2-bl2p.notify.windows.com/w/?token='],
      ['WNS extra query param', 'https://wns2-bl2p.notify.windows.com/w/?token=xyz&x=1'],
      ['WNS non-canonical path without trailing slash', 'https://wns2-bl2p.notify.windows.com/w?token=BQYAAAB%2f123'],
      ['WNS unexpected path', 'https://wns2-bl2p.notify.windows.com/other/?token=BQYAAAB%2f123'],
      ['WNS uppercase hex percent escape', 'https://wns2-bl2p.notify.windows.com/w/?token=BQYAAAB%2F123'],
      ['WNS percent-encoded unreserved char', 'https://wns2-bl2p.notify.windows.com/w/?token=%42QYAAAB%2f123'],
      ['WNS malformed percent escape', 'https://wns2-bl2p.notify.windows.com/w/?token=BQYAAAB%ZZ'],
      ['WNS unencoded plus in token', 'https://wns2-bl2p.notify.windows.com/w/?token=BQYAAAB+123'],
      ['query string on FCM', 'https://fcm.googleapis.com/fcm/send/abc?x=1'],
      ['empty trailing query on FCM', 'https://fcm.googleapis.com/fcm/send/abc?'],
      ['query string on Apple', 'https://web.push.apple.com/QG123456?a=1'],
      ['dot-segment path traversal', 'https://fcm.googleapis.com/a/../fcm/send/abc'],
      ['dot-segment current dir', 'https://fcm.googleapis.com/./fcm/send/abc'],
      ['double-slash pathname', 'https://fcm.googleapis.com//fcm/send/abc'],
      ['trailing slash on FCM token', 'https://fcm.googleapis.com/fcm/send/abc/'],
      ['percent-encoded unreserved char', 'https://fcm.googleapis.com/fcm/send/%74oken'],
      ['percent-encoded reserved colon lowercase', 'https://fcm.googleapis.com/fcm/send/dK3x9z%3aAPA91b'],
      ['percent-encoded reserved colon uppercase', 'https://fcm.googleapis.com/fcm/send/dK3x9z%3AAPA91b'],
      ['malformed percent escape', 'https://fcm.googleapis.com/fcm/send/%ZZ'],
      ['trailing dot', 'https://fcm.googleapis.com./fcm/send/1'],
      ['missing path', 'https://fcm.googleapis.com/'],
      ['fragment', 'https://fcm.googleapis.com/fcm/send/abc#frag'],
      ['empty trailing fragment', 'https://fcm.googleapis.com/fcm/send/abc#'],
      ['backslash', 'https://fcm.googleapis.com\\@evil.example/send/abc'],
      ['control char', 'https://fcm.googleapis.com/fcm/send/a\nb'],
      ['too long', `https://fcm.googleapis.com/fcm/send/${'a'.repeat(2100)}`],
    ])('rejects invalid endpoint (%s)', (_label, endpoint) => {
      expect(isAllowedPushEndpoint(endpoint)).toBe(false);
    });
  });

  describe('key validation', () => {
    it('accepts valid P-256 uncompressed key and 16-byte auth secret', async () => {
      const { p256dh, auth } = await generateTestClientKeys();
      expect(isValidP256dh(p256dh)).toBe(true);
      expect(isValidAuthSecret(auth)).toBe(true);
    });

    it('rejects wrong-length or non-0x04 p256dh keys', () => {
      const wrongPrefix = new Uint8Array(65);
      wrongPrefix[0] = 0x02;
      const b64WrongPrefix = btoa(String.fromCharCode(...wrongPrefix))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      expect(isValidP256dh(b64WrongPrefix)).toBe(false);
      expect(isValidP256dh('short')).toBe(false);
      expect(isValidP256dh(123)).toBe(false);
    });

    it('rejects wrong-length auth secrets', () => {
      expect(isValidAuthSecret('AAAA')).toBe(false);
      expect(isValidAuthSecret('')).toBe(false);
    });
  });

  describe('readJsonBody', () => {
    it('rejects payloads exceeding 2 KB (even without content-length)', async () => {
      const oversized = JSON.stringify({ pad: 'x'.repeat(2500) });
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(oversized));
          controller.close();
        },
      });
      const req = new Request('https://worker.test/subscribe', {
        method: 'POST',
        body: stream,
        // Required by Node's Fetch implementation for ReadableStream request bodies.
        ...({ duplex: 'half' } as Record<string, unknown>),
      });
      const res = await readJsonBody(req);
      expect(res).toEqual({ ok: false, status: 413, error: 'Payload too large' });
    });

    it('rejects invalid JSON with 400', async () => {
      const req = new Request('https://worker.test/subscribe', {
        method: 'POST',
        body: '{not-json',
      });
      const res = await readJsonBody(req);
      expect(res).toEqual({ ok: false, status: 400, error: 'Invalid JSON body' });
    });
  });

  describe('body parsers', () => {
    it('parses valid subscribe and unsubscribe payloads and normalizes padded base64url keys', async () => {
      const { p256dh, auth } = await generateTestClientKeys();
      const endpoint = 'https://fcm.googleapis.com/fcm/send/token-1';

      expect(parseSubscribeBody({ endpoint, keys: { p256dh: `${p256dh}=`, auth: `${auth}==` } })).toEqual({
        endpoint,
        keys: { p256dh, auth },
      });
      expect(parseUnsubscribeBody({ endpoint, auth: `${auth}==` })).toEqual({ endpoint, auth });
      expect(parseUnsubscribeBody({ endpoint, auth: 'bad' })).toBeNull();
    });
  });

  describe('normalizeClientIpForRateLimit', () => {
    it('keeps IPv4 verbatim, folds IPv4-mapped IPv6, and aggregates IPv6 by /64', () => {
      expect(normalizeClientIpForRateLimit('203.0.113.10')).toBe('203.0.113.10');
      expect(normalizeClientIpForRateLimit('::ffff:203.0.113.10')).toBe('203.0.113.10');
      expect(normalizeClientIpForRateLimit('::ffff:cb00:710a')).toBe('203.0.113.10');

      const expectedSlash64 = '2001:0db8:0001:0002::/64';
      expect(normalizeClientIpForRateLimit('2001:db8:1:2::1')).toBe(expectedSlash64);
      expect(normalizeClientIpForRateLimit('2001:0db8:0001:0002:abcd::99')).toBe(expectedSlash64);
      expect(normalizeClientIpForRateLimit('2001:DB8:1:2:1111:2222:3333:4444')).toBe(expectedSlash64);
      expect(normalizeClientIpForRateLimit('2001:db8:1:3::1')).toBe('2001:0db8:0001:0003::/64');
      expect(normalizeClientIpForRateLimit('::1')).toBe('0000:0000:0000:0000::/64');
      expect(normalizeClientIpForRateLimit('2001:db8::1%eth0')).toBe('2001:0db8:0000:0000::/64');

      expect(normalizeClientIpForRateLimit(null)).toBe('unknown');
      expect(normalizeClientIpForRateLimit('')).toBe('unknown');
      expect(normalizeClientIpForRateLimit('not-an-ip')).toBe('unknown');
      expect(normalizeClientIpForRateLimit('2001::1::2')).toBe('unknown');
    });
  });

  describe('parsePositiveInt', () => {
    it('returns parsed positive integer and falls back for zero, negative, or invalid strings', () => {
      expect(parsePositiveInt('250', 1000)).toBe(250);
      expect(parsePositiveInt('0', 1000)).toBe(1000);
      expect(parsePositiveInt('-5', 1000)).toBe(1000);
      expect(parsePositiveInt('not-a-number', 1000)).toBe(1000);
      expect(parsePositiveInt(undefined, 1000)).toBe(1000);
    });
  });
});
