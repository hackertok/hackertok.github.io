import { describe, it, expect } from 'vitest';
import {
  isAllowedPushEndpoint,
  isValidAuthSecret,
  isValidP256dh,
  parseSubscribeBody,
  parseUnsubscribeBody,
  readJsonBody,
} from './validation';
import { generateTestClientKeys } from './test-helpers';

describe('validation', () => {
  describe('isAllowedPushEndpoint', () => {
    it.each([
      'https://fcm.googleapis.com/fcm/send/abc123',
      'https://android.googleapis.com/gcm/send/legacy-token',
      'https://web.push.apple.com/QG123456',
      'https://updates.push.services.mozilla.com/wpush/v2/token',
      'https://wns2-bl2p.notify.windows.com/w/?token=xyz',
    ])('allows valid vendor endpoint: %s', (endpoint) => {
      expect(isAllowedPushEndpoint(endpoint)).toBe(true);
    });

    it.each([
      ['http scheme', 'http://fcm.googleapis.com/fcm/send/abc'],
      ['explicit port', 'https://fcm.googleapis.com:8443/fcm/send/abc'],
      ['userinfo', 'https://user:pass@fcm.googleapis.com/fcm/send/abc'],
      ['IPv4 literal', 'https://127.0.0.1/fcm/send/abc'],
      ['IPv6 literal', 'https://[::1]/fcm/send/abc'],
      ['non-allowlisted host', 'https://evil.example.com/push/123'],
      ['lookalike suffix without dot', 'https://evil-fcm.googleapis.com/send/1'],
      ['lookalike apple suffix', 'https://evilpush.apple.com/send/1'],
      ['bare suffix without subdomain', 'https://push.apple.com/send/1'],
      ['trailing dot', 'https://fcm.googleapis.com./fcm/send/1'],
      ['missing path', 'https://fcm.googleapis.com/'],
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
    it('parses valid subscribe and unsubscribe payloads', async () => {
      const { p256dh, auth } = await generateTestClientKeys();
      const endpoint = 'https://fcm.googleapis.com/fcm/send/token-1';

      expect(parseSubscribeBody({ endpoint, keys: { p256dh, auth } })).toEqual({
        endpoint,
        keys: { p256dh, auth },
      });
      expect(parseUnsubscribeBody({ endpoint, auth })).toEqual({ endpoint, auth });
      expect(parseUnsubscribeBody({ endpoint, auth: 'bad' })).toBeNull();
    });
  });
});
