import { describe, it, expect, vi, beforeAll } from 'vitest';
import {
  PUSH_TTL_SECONDS,
  VAPID_JWT_CACHE_TTL_MS,
  VapidConfigError,
  buildStoryPushPayload,
  buildWelcomePushPayload,
  formatStoryBody,
  formatStoryNotification,
  parseRetryAfterSeconds,
  parseVapidJwk,
  processPushMessage,
  resolveSiteOrigin,
  sendDeclarativePush,
} from './webpush';
import {
  createTestEnv,
  generateTestClientKeys,
  generateTestVapidPrivateJwk,
} from './test-helpers';
import type { PushQueueMessage, VerifiedStory } from './types';

let vapidJwk: string;

beforeAll(async () => {
  vapidJwk = await generateTestVapidPrivateJwk();
});

describe('webpush', () => {
  it('builds W3C Declarative Web Push payload with PNG badge and dual URLs', () => {
    const story: VerifiedStory = {
      id: 424242,
      title: 'A'.repeat(250),
      score: 1234,
      url: 'https://github.com/hackertok/hackertok.github.io',
      commentCount: 312,
    };

    const payload = buildStoryPushPayload(formatStoryNotification(story));
    expect(payload.web_push).toBe(8030);
    expect(payload.notification.title.length).toBeLessThanOrEqual(180);
    expect(payload.notification.title.endsWith('…')).toBe(true);
    expect(payload.notification.body).toBe('1,234 pts · github.com/hackertok');
    expect(payload.notification.navigate).toBe('https://hackertok.github.io/?item=424242');
    expect(payload.notification.data.url).toBe('https://hackertok.github.io/#/item/424242');
    expect(payload.notification.icon).toBe('https://hackertok.github.io/icons/icon-192.png');
    expect(payload.notification.badge).toBe('https://hackertok.github.io/icons/badge-96.png');
    expect(payload.notification.tag).toBe('hn-424242');
  });

  it('formats Ask HN / Show HN text stories with no URL cleanly', () => {
    expect(
      formatStoryBody({
        id: 100,
        title: 'Ask HN: Best open-source tools?',
        score: 1042,
        commentCount: 312,
      }),
    ).toBe('1,042 pts · 312 comments');

    expect(
      formatStoryBody({
        id: 101,
        title: 'Poll: Tabs vs Spaces',
        score: 1001,
        commentCount: 1,
      }),
    ).toBe('1,001 pts · 1 comment');
  });

  it('sends encrypted aes128gcm request with TTL 43200 and redirect: manual', async () => {
    const keys = await generateTestClientKeys();
    const { env } = createTestEnv(vapidJwk);
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 201 }));

    const result = await sendDeclarativePush(
      { endpoint: 'https://web.push.apple.com/token-abc', ...keys },
      buildWelcomePushPayload(),
      env,
      { topic: 'hackertok-welcome' },
      mockFetch,
    );

    expect(result).toEqual({ ok: true, status: 201, expired: false, retryable: false });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://web.push.apple.com/token-abc');
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('manual');
    const headers = new Headers(init?.headers);
    expect(headers.get('content-encoding')).toBe('aes128gcm');
    expect(headers.get('content-type')).toBe('application/octet-stream');
    expect(Number(headers.get('content-length'))).toBe((init?.body as Uint8Array).byteLength);
    expect(headers.get('urgency')).toBe('normal');
    expect(headers.get('ttl')).toBe(String(PUSH_TTL_SECONDS));
    expect(headers.get('topic')).toBe('hackertok-welcome');
    expect(headers.get('authorization')).toMatch(/^vapid t=.+, k=.+$/);
  });

  it('caches VAPID JWTs per push origin for 1 hour and invalidates on expiry or secret/subject rotation', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-14T12:00:00Z'));
      const keys = await generateTestClientKeys();
      const { env } = createTestEnv(vapidJwk);
      const seenAuth: string[] = [];
      const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        seenAuth.push(new Headers(init?.headers).get('authorization') ?? '');
        return new Response(null, { status: 201 });
      });

      const decodeJwtPayload = (authHeader: string): { aud: string; exp: number; sub: string } => {
        const match = /^vapid t=([^,]+), k=.+$/.exec(authHeader);
        expect(match).not.toBeNull();
        const payloadPart = match![1].split('.')[1];
        const b64 = payloadPart.replace(/-/g, '+').replace(/_/g, '/');
        const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
        return JSON.parse(atob(padded)) as { aud: string; exp: number; sub: string };
      };

      // Subsequent sends to the same origin reuse the cached JWT.
      await sendDeclarativePush(
        { endpoint: 'https://web.push.apple.com/token-a', ...keys },
        buildWelcomePushPayload(),
        env,
        {},
        mockFetch,
      );
      await sendDeclarativePush(
        { endpoint: 'https://web.push.apple.com/token-b', ...keys },
        buildWelcomePushPayload(),
        env,
        {},
        mockFetch,
      );
      expect(seenAuth[0]).toBe(seenAuth[1]);
      expect(decodeJwtPayload(seenAuth[0]).aud).toBe('https://web.push.apple.com');

      // Different push service origin gets its own JWT with matching aud.
      await sendDeclarativePush(
        { endpoint: 'https://fcm.googleapis.com/fcm/send/token-c', ...keys },
        buildWelcomePushPayload(),
        env,
        {},
        mockFetch,
      );
      expect(seenAuth[2]).not.toBe(seenAuth[0]);
      expect(decodeJwtPayload(seenAuth[2]).aud).toBe('https://fcm.googleapis.com');

      // Still cached 30 minutes later for the original origin.
      vi.advanceTimersByTime(VAPID_JWT_CACHE_TTL_MS / 2);
      await sendDeclarativePush(
        { endpoint: 'https://web.push.apple.com/token-d', ...keys },
        buildWelcomePushPayload(),
        env,
        {},
        mockFetch,
      );
      expect(seenAuth[3]).toBe(seenAuth[0]);

      // Refreshes after the 1-hour TTL expires.
      vi.advanceTimersByTime(VAPID_JWT_CACHE_TTL_MS / 2);
      await sendDeclarativePush(
        { endpoint: 'https://web.push.apple.com/token-e', ...keys },
        buildWelcomePushPayload(),
        env,
        {},
        mockFetch,
      );
      expect(seenAuth[4]).not.toBe(seenAuth[0]);
      expect(decodeJwtPayload(seenAuth[4]).exp).toBeGreaterThan(decodeJwtPayload(seenAuth[0]).exp);

      // Rotating VAPID_SUBJECT or VAPID_PRIVATE_KEY immediately invalidates the cache.
      await sendDeclarativePush(
        { endpoint: 'https://web.push.apple.com/token-f', ...keys },
        buildWelcomePushPayload(),
        { ...env, VAPID_SUBJECT: 'mailto:alerts@example.com' },
        {},
        mockFetch,
      );
      expect(seenAuth[5]).not.toBe(seenAuth[4]);
      expect(decodeJwtPayload(seenAuth[5]).sub).toBe('mailto:alerts@example.com');

      const rotatedJwk = await generateTestVapidPrivateJwk();
      await sendDeclarativePush(
        { endpoint: 'https://web.push.apple.com/token-g', ...keys },
        buildWelcomePushPayload(),
        { ...env, VAPID_PRIVATE_KEY: rotatedJwk },
        {},
        mockFetch,
      );
      expect(seenAuth[6]).not.toBe(seenAuth[4]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats 3xx redirects as non-ok and non-retryable', async () => {
    const keys = await generateTestClientKeys();
    const { env } = createTestEnv(vapidJwk);
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, { status: 302, headers: { Location: 'https://evil.test/' } }),
    );

    const result = await sendDeclarativePush(
      { endpoint: 'https://fcm.googleapis.com/fcm/send/t1', ...keys },
      buildWelcomePushPayload(),
      env,
      {},
      mockFetch,
    );

    expect(result).toEqual({ ok: false, status: 302, expired: false, retryable: false });
  });

  it('prunes 404/410 subscriptions from D1 and decrements subscription_count', async () => {
    const keys = await generateTestClientKeys();
    const { env, db } = createTestEnv(vapidJwk);
    const endpoint = 'https://fcm.googleapis.com/fcm/send/stale-sub';
    db.subscriptions.set(endpoint, {
      endpoint,
      ...keys,
      created_at: 1,
      updated_at: 1,
    });
    db.meta.set('subscription_count', '1');

    const ack = vi.fn();
    const retry = vi.fn();
    const msg = {
      id: 'm1',
      timestamp: new Date(),
      attempts: 1,
      body: {
        subscription: { endpoint, ...keys },
        story: { id: 99, title: 'Big News', body: '1,500 pts · 200 comments' },
      },
      ack,
      retry,
    } as unknown as Message<PushQueueMessage>;

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 410 }));
    await processPushMessage(msg, env, mockFetch);

    expect(db.subscriptions.has(endpoint)).toBe(false);
    expect(db.meta.get('subscription_count')).toBe('0');
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('retries transient 429 and 5xx push failures', async () => {
    const keys = await generateTestClientKeys();
    const { env } = createTestEnv(vapidJwk);
    const ack = vi.fn();
    const retry = vi.fn();
    const msg = {
      id: 'm2',
      timestamp: new Date(),
      attempts: 1,
      body: {
        subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/ok', ...keys },
        story: { id: 99, title: 'Big News', body: '1,500 pts · 200 comments' },
      },
      ack,
      retry,
    } as unknown as Message<PushQueueMessage>;

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 429 }));
    await processPushMessage(msg, env, mockFetch);

    expect(retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect(ack).not.toHaveBeenCalled();
  });

  it('honors Retry-After header and backs off exponentially across attempts', async () => {
    const keys = await generateTestClientKeys();
    const { env } = createTestEnv(vapidJwk);

    const retry1 = vi.fn();
    await processPushMessage(
      {
        id: 'm2a',
        timestamp: new Date(),
        attempts: 1,
        body: {
          subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/ok', ...keys },
          story: { id: 99, title: 'Big News', body: '1,500 pts · 200 comments' },
        },
        ack: vi.fn(),
        retry: retry1,
      },
      env,
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response('rate limited', { status: 429, headers: { 'Retry-After': '120' } }),
      ),
    );
    expect(retry1).toHaveBeenCalledWith({ delaySeconds: 120 });

    const retry2 = vi.fn();
    await processPushMessage(
      {
        id: 'm2b',
        timestamp: new Date(),
        attempts: 2,
        body: {
          subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/ok', ...keys },
          story: { id: 99, title: 'Big News', body: '1,500 pts · 200 comments' },
        },
        ack: vi.fn(),
        retry: retry2,
      },
      env,
      vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 })),
    );
    expect(retry2).toHaveBeenCalledWith({ delaySeconds: 60 });

    expect(parseRetryAfterSeconds('1')).toBe(5);
    expect(parseRetryAfterSeconds('9999')).toBe(300);
    expect(
      parseRetryAfterSeconds('Mon, 14 Dec 2026 00:01:30 GMT', Date.parse('Mon, 14 Dec 2026 00:00:00 GMT')),
    ).toBe(90);
    expect(parseRetryAfterSeconds('garbage')).toBeUndefined();
  });

  it('derives notification URLs from custom siteOrigin / ALLOWED_ORIGIN', () => {
    expect(resolveSiteOrigin('https://fork.example.com/custom-path')).toBe('https://fork.example.com');
    expect(resolveSiteOrigin('http://insecure.example.com')).toBe('https://hackertok.github.io');
    expect(resolveSiteOrigin('javascript:alert(1)')).toBe('https://hackertok.github.io');
    expect(resolveSiteOrigin('https://user:pass@fork.example.com')).toBe('https://hackertok.github.io');
    expect(resolveSiteOrigin('https://a.com;bad')).toBe('https://hackertok.github.io');
    expect(resolveSiteOrigin('not-a-url')).toBe('https://hackertok.github.io');

    const storyPayload = buildStoryPushPayload(
      { id: 77, title: 'Fork Story', body: '1,200 pts · example.com' },
      'https://fork.example.com',
    );
    expect(storyPayload.notification.navigate).toBe('https://fork.example.com/?item=77');
    expect(storyPayload.notification.data.url).toBe('https://fork.example.com/#/item/77');
    expect(storyPayload.notification.icon).toBe('https://fork.example.com/icons/icon-192.png');
    expect(storyPayload.notification.badge).toBe('https://fork.example.com/icons/badge-96.png');

    const welcomePayload = buildWelcomePushPayload('https://fork.example.com');
    expect(welcomePayload.notification.navigate).toBe('https://fork.example.com/');
    expect(welcomePayload.notification.data.url).toBe('https://fork.example.com/#/');
  });

  it('captures bounded error body and apns-id on permanent failures without logging endpoint', async () => {
    const keys = await generateTestClientKeys();
    const { env } = createTestEnv(vapidJwk);
    const endpoint = 'https://web.push.apple.com/secret-token-xyz';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {
      /* suppress expected warning output in test */
    });

    try {
      const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ reason: 'BadJwtToken', extra: 'x'.repeat(800) }), {
          status: 403,
          headers: { 'apns-id': '  apns-trace-123\tbad  ' },
        }),
      );
      const ack = vi.fn();
      const retry = vi.fn();

      await processPushMessage(
        {
          id: 'm4',
          timestamp: new Date(),
          attempts: 1,
          body: {
            subscription: { endpoint, ...keys },
            story: { id: 88, title: 'Story', body: '1,100 pts' },
          },
          ack,
          retry,
        },
        env,
        mockFetch,
      );

      expect(ack).toHaveBeenCalledTimes(1);
      expect(retry).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const logged = String(warnSpy.mock.calls[0][0]);
      expect(logged).toContain('status=403');
      expect(logged).toContain('apns-id=apns-trace-123bad');
      expect(logged).not.toContain('\t');
      expect(logged).toContain('BadJwtToken');
      expect(logged).not.toContain('secret-token-xyz');
      expect(logged.length).toBeLessThan(350);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('throws VapidConfigError for invalid VAPID_SUBJECT, short jwk.d, or mismatched jwk.d', async () => {
    expect(() => parseVapidJwk(vapidJwk, '')).toThrow(VapidConfigError);
    expect(() => parseVapidJwk(vapidJwk, 'http://insecure.example')).toThrow(VapidConfigError);
    expect(() => parseVapidJwk(vapidJwk, 'mailto:alerts@example.com')).not.toThrow();

    const parsed = JSON.parse(vapidJwk) as Record<string, string>;
    expect(() =>
      parseVapidJwk(JSON.stringify({ ...parsed, d: 'short' }), 'https://hackertok.github.io'),
    ).toThrow(VapidConfigError);

    // Valid 32-byte d that does not correspond to (x, y) fails WebCrypto import -> VapidConfigError.
    const otherJwk = JSON.parse(await generateTestVapidPrivateJwk()) as Record<string, string>;
    const mismatchedJwk = JSON.stringify({ ...parsed, d: otherJwk.d });
    const keys = await generateTestClientKeys();
    const { env } = createTestEnv(mismatchedJwk);

    await expect(
      sendDeclarativePush(
        { endpoint: 'https://fcm.googleapis.com/fcm/send/ok', ...keys },
        buildWelcomePushPayload(),
        env,
        {},
        vi.fn<typeof fetch>(),
      ),
    ).rejects.toThrow(VapidConfigError);
  });

  it('acks instead of retrying when VAPID_PRIVATE_KEY is misconfigured', async () => {
    const keys = await generateTestClientKeys();
    const { env } = createTestEnv('{invalid');
    const ack = vi.fn();
    const retry = vi.fn();
    const msg = {
      id: 'm3',
      timestamp: new Date(),
      attempts: 1,
      body: {
        subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/ok', ...keys },
        story: { id: 99, title: 'Big News', body: '1,500 pts · 200 comments' },
      },
      ack,
      retry,
    } as unknown as Message<PushQueueMessage>;

    const mockFetch = vi.fn<typeof fetch>();
    await processPushMessage(msg, env, mockFetch);

    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sanitizes apns-id and omits endpoint URLs from logs when queue delivery fetch throws', async () => {
    const keys = await generateTestClientKeys();
    const { env } = createTestEnv(vapidJwk);
    const endpoint = 'https://web.push.apple.com/secret-queue-token-999';
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {
      /* suppress expected error output */
    });

    try {
      const retry = vi.fn();
      await processPushMessage(
        {
          id: 'm5',
          timestamp: new Date(),
          attempts: 1,
          body: {
            subscription: { endpoint, ...keys },
            story: { id: 77, title: 'Story', body: '1,100 pts' },
          },
          ack: vi.fn(),
          retry,
        },
        env,
        vi.fn<typeof fetch>().mockRejectedValue(new TypeError(`network error for ${endpoint}`)),
      );

      expect(retry).toHaveBeenCalledWith({ delaySeconds: 30 });
      const logged = errorSpy.mock.calls[0].map(String).join(' ');
      expect(logged).toContain('TypeError');
      expect(logged).not.toContain('secret-queue-token-999');
    } finally {
      errorSpy.mockRestore();
    }
  });
});
