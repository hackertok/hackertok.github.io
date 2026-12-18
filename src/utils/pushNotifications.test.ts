import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { decodeVapidPublicKey, normalizePushApiUrl, parsePushConfig } from '../config/push';
import {
  SETTING_PUSH_ENDPOINT,
  clearStoredPushState,
  deletePushSubscription,
  isIosNeedsInstall,
  postPushSubscription,
  readStoredPushEndpoint,
  serializePushSubscription,
  writeStoredPushState,
} from './pushNotifications';

function makeValidVapidPublicKey(): string {
  const bytes = new Uint8Array(65);
  bytes[0] = 0x04;
  bytes.fill(0xab, 1);
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

describe('push config & utilities', () => {
  describe('push config parsing', () => {
    it('returns null when env vars are unset or blank', () => {
      expect(parsePushConfig(undefined, undefined)).toBeNull();
      expect(parsePushConfig('   ', makeValidVapidPublicKey())).toBeNull();
      expect(normalizePushApiUrl('')).toBeNull();
      expect(normalizePushApiUrl('   ')).toBeNull();
    });

    it('accepts https URLs and localhost http, rejects non-https, credentials, and malformed remote hostnames', () => {
      expect(normalizePushApiUrl('https://push.hackertok.workers.dev/')).toBe(
        'https://push.hackertok.workers.dev',
      );
      expect(normalizePushApiUrl('http://localhost:8787/')).toBe('http://localhost:8787');
      expect(normalizePushApiUrl('http://evil.example.com')).toBeNull();
      expect(normalizePushApiUrl('https://1.2.3.4')).toBeNull();
      expect(normalizePushApiUrl('https://user:pass@push.hackertok.workers.dev')).toBeNull();
      expect(normalizePushApiUrl('https://a.com;script-src')).toBeNull();
      expect(normalizePushApiUrl('not a url')).toBeNull();
    });

    it('decodes valid 65-byte uncompressed P-256 VAPID key and rejects invalid keys', () => {
      const valid = makeValidVapidPublicKey();
      const decoded = decodeVapidPublicKey(valid);
      expect(decoded).toBeInstanceOf(Uint8Array);
      expect(decoded?.length).toBe(65);
      expect(decoded?.[0]).toBe(0x04);

      expect(decodeVapidPublicKey('short')).toBeNull();
      expect(parsePushConfig('https://push.test', valid)).not.toBeNull();
    });
  });

  describe('isIosNeedsInstall', () => {
    const origNotification = window.Notification;
    const origStandalone = Object.getOwnPropertyDescriptor(navigator, 'standalone');
    const origTouchPoints = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints');

    afterEach(() => {
      Object.defineProperty(window, 'Notification', {
        value: origNotification,
        configurable: true,
        writable: true,
      });
      if (origStandalone) {
        Object.defineProperty(navigator, 'standalone', origStandalone);
      } else {
        delete (navigator as Navigator & { standalone?: boolean }).standalone;
      }
      if (origTouchPoints) {
        Object.defineProperty(navigator, 'maxTouchPoints', origTouchPoints);
      }
    });

    it('returns true for iPhone/iPad browser tab (standalone=false, touch>0, no Notification)', () => {
      Object.defineProperty(navigator, 'standalone', { value: false, configurable: true });
      Object.defineProperty(navigator, 'maxTouchPoints', { value: 5, configurable: true });
      delete (window as unknown as Record<string, unknown>).Notification;
      expect(isIosNeedsInstall()).toBe(true);
    });

    it('returns false on macOS Safari 17+ (standalone=false, maxTouchPoints=0)', () => {
      Object.defineProperty(navigator, 'standalone', { value: false, configurable: true });
      Object.defineProperty(navigator, 'maxTouchPoints', { value: 0, configurable: true });
      delete (window as unknown as Record<string, unknown>).Notification;
      expect(isIosNeedsInstall()).toBe(false);
    });

    it('returns false when already installed (standalone=true)', () => {
      Object.defineProperty(navigator, 'standalone', { value: true, configurable: true });
      Object.defineProperty(navigator, 'maxTouchPoints', { value: 5, configurable: true });
      delete (window as unknown as Record<string, unknown>).Notification;
      expect(isIosNeedsInstall()).toBe(false);
    });
  });

  describe('serializePushSubscription', () => {
    it('serializes endpoint and keys from toJSON() and returns null when keys are missing', () => {
      const subFromJson = {
        endpoint: 'https://fcm.googleapis.com/fcm/send/1',
        toJSON: () => ({
          endpoint: 'https://fcm.googleapis.com/fcm/send/1',
          keys: { p256dh: 'p-key', auth: 'a-key' },
        }),
      } as unknown as PushSubscription;

      expect(serializePushSubscription(subFromJson)).toEqual({
        endpoint: 'https://fcm.googleapis.com/fcm/send/1',
        keys: { p256dh: 'p-key', auth: 'a-key' },
      });

      const incomplete = {
        endpoint: 'https://web.push.apple.com/2',
        toJSON: () => ({ endpoint: 'https://web.push.apple.com/2' }),
      } as unknown as PushSubscription;

      expect(serializePushSubscription(incomplete)).toBeNull();
    });
  });

  describe('storage safety when localStorage throws SecurityError', () => {
    const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

    afterEach(() => {
      if (origDesc) Object.defineProperty(globalThis, 'localStorage', origDesc);
    });

    it('reads/writes/clears normally and swallows SecurityError when blocked', () => {
      writeStoredPushState('https://fcm.googleapis.com/fcm/send/abc');
      expect(readStoredPushEndpoint()).toBe('https://fcm.googleapis.com/fcm/send/abc');
      expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBe(
        'https://fcm.googleapis.com/fcm/send/abc',
      );
      clearStoredPushState();
      expect(readStoredPushEndpoint()).toBeNull();

      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        get() {
          throw new DOMException('Blocked', 'SecurityError');
        },
      });

      expect(readStoredPushEndpoint()).toBeNull();
      expect(() => writeStoredPushState('https://fcm.googleapis.com/fcm/send/x')).not.toThrow();
      expect(() => clearStoredPushState()).not.toThrow();
    });
  });

  describe('HTTP helpers', () => {
    const origFetch = globalThis.fetch;

    beforeEach(() => {
      globalThis.fetch = vi.fn();
    });

    afterEach(() => {
      globalThis.fetch = origFetch;
    });

    it('posts subscriptions and surfaces API error messages', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), { status: 201 }),
      );
      const ok = await postPushSubscription('https://push.test', {
        endpoint: 'https://fcm.googleapis.com/fcm/send/1',
        keys: { p256dh: 'p', auth: 'a' },
      });
      expect(ok).toEqual({ ok: true, status: 201 });

      vi.mocked(globalThis.fetch).mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'At capacity' }), { status: 503 }),
      );
      const full = await postPushSubscription('https://push.test', {
        endpoint: 'https://fcm.googleapis.com/fcm/send/1',
        keys: { p256dh: 'p', auth: 'a' },
      });
      expect(full).toEqual({ ok: false, status: 503, error: 'At capacity' });

      vi.mocked(globalThis.fetch).mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { nested: true } }), { status: 502 }),
      );
      const nonStringErr = await postPushSubscription('https://push.test', {
        endpoint: 'https://fcm.googleapis.com/fcm/send/1',
        keys: { p256dh: 'p', auth: 'a' },
      });
      expect(nonStringErr).toEqual({ ok: false, status: 502, error: undefined });
    });

    it('sends DELETE /unsubscribe with endpoint and auth', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response(null, { status: 204 }));
      const deleted = await deletePushSubscription(
        'https://push.test',
        'https://fcm.googleapis.com/fcm/send/1',
        'auth-secret',
      );
      expect(deleted).toBe(true);
      expect(globalThis.fetch).toHaveBeenCalledWith(
        'https://push.test/unsubscribe',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });
  });
});
