import { describe, it, expect, vi, beforeAll } from 'vitest';
import { handleFetch } from './index';
import {
  createTestEnv,
  generateTestClientKeys,
  generateTestVapidPrivateJwk,
} from './test-helpers';

let vapidJwk: string;

beforeAll(async () => {
  vapidJwk = await generateTestVapidPrivateJwk();
});

describe('worker HTTP API', () => {
  it('responds to GET /health without leaking internal counts', async () => {
    const { env } = createTestEnv(vapidJwk);
    const req = new Request('https://push.workers.dev/health', {
      headers: { Origin: 'https://hackertok.github.io' },
    });
    const res = await handleFetch(req, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://hackertok.github.io');
    expect(await res.json()).toEqual({ ok: true });
  });

  it('rejects disallowed Origin on preflight and mutating endpoints', async () => {
    const { env } = createTestEnv(vapidJwk);
    const preflight = await handleFetch(
      new Request('https://push.workers.dev/subscribe', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      }),
      env,
    );
    expect(preflight.status).toBe(403);
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();

    const post = await handleFetch(
      new Request('https://push.workers.dev/subscribe', {
        method: 'POST',
        headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
        body: '{}',
      }),
      env,
    );
    expect(post.status).toBe(403);
  });

  it('verifies new subscription via welcome push, stores in D1, increments counter, and skips re-sending on identical re-subscribe', async () => {
    const { env, db } = createTestEnv(vapidJwk);
    const keys = await generateTestClientKeys();
    const endpoint = 'https://fcm.googleapis.com/fcm/send/device-1';
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 201 }));

    const makeSubReq = () =>
      new Request('https://push.workers.dev/subscribe', {
        method: 'POST',
        headers: {
          Origin: 'https://hackertok.github.io',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ endpoint, keys }),
      });

    const first = await handleFetch(makeSubReq(), env, mockFetch);
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ ok: true, verified: true });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(db.subscriptions.has(endpoint)).toBe(true);
    expect(db.meta.get('subscription_count')).toBe('1');

    // Identical re-subscribe refreshes updated_at without sending another push.
    const second = await handleFetch(makeSubReq(), env, mockFetch);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true, verified: false });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(db.meta.get('subscription_count')).toBe('1');
  });

  it('does not insert into D1 when verify-on-subscribe push fails (fake-endpoint DoS defense)', async () => {
    const { env, db } = createTestEnv(vapidJwk);
    const keys = await generateTestClientKeys();
    const endpoint = 'https://fcm.googleapis.com/fcm/send/fake-token';
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));

    const res = await handleFetch(
      new Request('https://push.workers.dev/subscribe', {
        method: 'POST',
        headers: {
          Origin: 'https://hackertok.github.io',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ endpoint, keys }),
      }),
      env,
      mockFetch,
    );

    expect(res.status).toBe(400);
    expect(db.subscriptions.size).toBe(0);
    expect(db.meta.get('subscription_count')).toBe('0');
  });

  it('enforces MAX_SUBSCRIPTIONS using 1-row meta counter without COUNT(*)', async () => {
    const { env, db } = createTestEnv(vapidJwk, { MAX_SUBSCRIPTIONS: '2' });
    db.meta.set('subscription_count', '2');
    const keys = await generateTestClientKeys();
    const mockFetch = vi.fn<typeof fetch>();

    const res = await handleFetch(
      new Request('https://push.workers.dev/subscribe', {
        method: 'POST',
        headers: { Origin: 'https://hackertok.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: 'https://web.push.apple.com/new-device',
          keys,
        }),
      }),
      env,
      mockFetch,
    );

    expect(res.status).toBe(503);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('requires matching auth secret on DELETE /unsubscribe and enforces 2 KB cap', async () => {
    const { env, db } = createTestEnv(vapidJwk);
    const keys = await generateTestClientKeys();
    const wrongKeys = await generateTestClientKeys();
    const endpoint = 'https://updates.push.services.mozilla.com/wpush/v2/dev-1';
    db.subscriptions.set(endpoint, { endpoint, ...keys, created_at: 1, updated_at: 1 });
    db.meta.set('subscription_count', '1');

    // Wrong auth secret: idempotent 204, but row is NOT deleted.
    const wrongRes = await handleFetch(
      new Request('https://push.workers.dev/unsubscribe', {
        method: 'DELETE',
        headers: { Origin: 'https://hackertok.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint, auth: wrongKeys.auth }),
      }),
      env,
    );
    expect(wrongRes.status).toBe(204);
    expect(db.subscriptions.has(endpoint)).toBe(true);
    expect(db.meta.get('subscription_count')).toBe('1');

    // Oversized DELETE body rejected with 413.
    const hugeRes = await handleFetch(
      new Request('https://push.workers.dev/unsubscribe', {
        method: 'DELETE',
        headers: { Origin: 'https://hackertok.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint, auth: keys.auth, pad: 'x'.repeat(2500) }),
      }),
      env,
    );
    expect(hugeRes.status).toBe(413);

    // Matching auth secret: deletes row and decrements counter.
    const okRes = await handleFetch(
      new Request('https://push.workers.dev/unsubscribe', {
        method: 'DELETE',
        headers: { Origin: 'https://hackertok.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint, auth: keys.auth }),
      }),
      env,
    );
    expect(okRes.status).toBe(204);
    expect(db.subscriptions.has(endpoint)).toBe(false);
    expect(db.meta.get('subscription_count')).toBe('0');
  });

  it('returns 500 on invalid VAPID_PRIVATE_KEY and 502 on retryable upstream push errors', async () => {
    const keys = await generateTestClientKeys();
    const endpoint = 'https://fcm.googleapis.com/fcm/send/upstream-test';
    const makeReq = () =>
      new Request('https://push.workers.dev/subscribe', {
        method: 'POST',
        headers: { Origin: 'https://hackertok.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint, keys }),
      });

    // Broken server secret -> 500 (not 400).
    const badConfig = createTestEnv('not-valid-json');
    const mockFetch = vi.fn<typeof fetch>();
    const badRes = await handleFetch(makeReq(), badConfig.env, mockFetch);
    expect(badRes.status).toBe(500);
    expect(mockFetch).not.toHaveBeenCalled();

    // Upstream 503/429 -> 502 (not 400 and not 503 capacity error).
    const goodConfig = createTestEnv(vapidJwk);
    const upstreamFail = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    const retryableRes = await handleFetch(makeReq(), goodConfig.env, upstreamFail);
    expect(retryableRes.status).toBe(502);
    expect(goodConfig.db.subscriptions.size).toBe(0);
  });

  it('applies optional SUBSCRIBE_RATE_LIMIT to DELETE /unsubscribe', async () => {
    const limit = vi.fn().mockResolvedValue({ success: false });
    const { env } = createTestEnv(vapidJwk, { SUBSCRIBE_RATE_LIMIT: { limit } });
    const keys = await generateTestClientKeys();

    const res = await handleFetch(
      new Request('https://push.workers.dev/unsubscribe', {
        method: 'DELETE',
        headers: {
          Origin: 'https://hackertok.github.io',
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.10',
        },
        body: JSON.stringify({
          endpoint: 'https://fcm.googleapis.com/fcm/send/dev-rl',
          auth: keys.auth,
        }),
      }),
      env,
    );

    expect(res.status).toBe(429);
    expect(limit).toHaveBeenCalledWith({ key: 'unsub:203.0.113.10' });
  });

  it('rejects an off-curve 65-byte p256dh key with 400 before touching D1 or push services', async () => {
    const { env, db } = createTestEnv(vapidJwk);
    const keys = await generateTestClientKeys();
    const offCurve = new Uint8Array(65);
    offCurve[0] = 0x04;
    let bin = '';
    for (const b of offCurve) bin += String.fromCharCode(b);
    const badP256dh = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const mockFetch = vi.fn<typeof fetch>();

    const res = await handleFetch(
      new Request('https://push.workers.dev/subscribe', {
        method: 'POST',
        headers: { Origin: 'https://hackertok.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: 'https://fcm.googleapis.com/fcm/send/off-curve',
          keys: { p256dh: badP256dh, auth: keys.auth },
        }),
      }),
      env,
      mockFetch,
    );

    expect(res.status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(db.executedQueries).toHaveLength(0);
  });

  it('returns 500 when VAPID_SUBJECT is empty or jwk.d is mismatched', async () => {
    const keys = await generateTestClientKeys();
    const makeReq = () =>
      new Request('https://push.workers.dev/subscribe', {
        method: 'POST',
        headers: { Origin: 'https://hackertok.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: 'https://fcm.googleapis.com/fcm/send/vapid-check',
          keys,
        }),
      });

    const emptySubject = createTestEnv(vapidJwk, { VAPID_SUBJECT: '' });
    const res1 = await handleFetch(makeReq(), emptySubject.env, vi.fn<typeof fetch>());
    expect(res1.status).toBe(500);

    const parsed = JSON.parse(vapidJwk) as Record<string, string>;
    const other = JSON.parse(await generateTestVapidPrivateJwk()) as Record<string, string>;
    const mismatched = createTestEnv(JSON.stringify({ ...parsed, d: other.d }));
    const res2 = await handleFetch(makeReq(), mismatched.env, vi.fn<typeof fetch>());
    expect(res2.status).toBe(500);
  });

  it('upserts subscription_count even if meta row is absent and ignores non-positive MAX_SUBSCRIPTIONS', async () => {
    const { env, db } = createTestEnv(vapidJwk, { MAX_SUBSCRIPTIONS: '-5' });
    db.meta.delete('subscription_count');
    const keys = await generateTestClientKeys();
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 201 }));

    const res = await handleFetch(
      new Request('https://push.workers.dev/subscribe', {
        method: 'POST',
        headers: { Origin: 'https://hackertok.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: 'https://fcm.googleapis.com/fcm/send/upsert-meta',
          keys,
        }),
      }),
      env,
      mockFetch,
    );

    expect(res.status).toBe(201);
    expect(db.meta.get('subscription_count')).toBe('1');
  });

  it('rejects key overwrite on an existing endpoint with 409 without sending a push or mutating D1', async () => {
    const { env, db } = createTestEnv(vapidJwk);
    const victimKeys = await generateTestClientKeys();
    const attackerKeys = await generateTestClientKeys();
    const endpoint = 'https://fcm.googleapis.com/fcm/send/victim-device';
    db.subscriptions.set(endpoint, { endpoint, ...victimKeys, created_at: 1, updated_at: 1 });
    db.meta.set('subscription_count', '1');

    const mockFetch = vi.fn<typeof fetch>();
    const res = await handleFetch(
      new Request('https://push.workers.dev/subscribe', {
        method: 'POST',
        headers: { Origin: 'https://hackertok.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint, keys: attackerKeys }),
      }),
      env,
      mockFetch,
    );

    expect(res.status).toBe(409);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(db.subscriptions.get(endpoint)?.p256dh).toBe(victimKeys.p256dh);
    expect(db.subscriptions.get(endpoint)?.auth).toBe(victimKeys.auth);
  });

  it('enforces MAX_SUBSCRIPTIONS atomically if capacity fills while the welcome push is in flight', async () => {
    const { env, db } = createTestEnv(vapidJwk, { MAX_SUBSCRIPTIONS: '1' });
    const keys = await generateTestClientKeys();
    const endpoint = 'https://fcm.googleapis.com/fcm/send/racing-device';

    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async () => {
      // Simulate another subscription taking the last slot during the outbound push.
      db.meta.set('subscription_count', '1');
      return new Response(null, { status: 201 });
    });

    const res = await handleFetch(
      new Request('https://push.workers.dev/subscribe', {
        method: 'POST',
        headers: { Origin: 'https://hackertok.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint, keys }),
      }),
      env,
      mockFetch,
    );

    expect(res.status).toBe(503);
    expect(db.subscriptions.has(endpoint)).toBe(false);
    expect(db.meta.get('subscription_count')).toBe('1');
  });

  it('batches insert + subscription_count increment atomically so concurrent cap boundary signups cannot exceed MAX_SUBSCRIPTIONS', async () => {
    const { env, db } = createTestEnv(vapidJwk, { MAX_SUBSCRIPTIONS: '1' });
    const keysA = await generateTestClientKeys();
    const keysB = await generateTestClientKeys();
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 201 }));

    const makeReq = (endpoint: string, keys: { p256dh: string; auth: string }) =>
      new Request('https://push.workers.dev/subscribe', {
        method: 'POST',
        headers: { Origin: 'https://hackertok.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint, keys }),
      });

    const [resA, resB] = await Promise.all([
      handleFetch(makeReq('https://fcm.googleapis.com/fcm/send/cap-a', keysA), env, mockFetch),
      handleFetch(makeReq('https://fcm.googleapis.com/fcm/send/cap-b', keysB), env, mockFetch),
    ]);

    expect([resA.status, resB.status].sort()).toEqual([201, 503]);
    expect(db.subscriptions.size).toBe(1);
    expect(db.meta.get('subscription_count')).toBe('1');
    // Insert + meta increment must execute together in a single DB.batch() transaction.
    expect(
      db.executedBatches.some(
        (batch) =>
          batch.length === 2 &&
          batch[0].startsWith('INSERT OR IGNORE INTO subscriptions') &&
          batch[1].includes('WHERE changes() > 0'),
      ),
    ).toBe(true);
  });

  it('sets security headers (including HSTS on HTTPS only) and rejects non-JSON Content-Type on mutating routes with 415', async () => {
    const { env } = createTestEnv(vapidJwk, { ALLOW_LOCALHOST: '1' });
    const health = await handleFetch(
      new Request('https://push.workers.dev/health', {
        headers: { Origin: 'https://hackertok.github.io' },
      }),
      env,
    );
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    expect(health.headers.get('referrer-policy')).toBe('no-referrer');
    expect(health.headers.get('content-security-policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
    expect(health.headers.get('strict-transport-security')).toBe(
      'max-age=31536000; includeSubDomains',
    );

    const localHealth = await handleFetch(
      new Request('http://localhost:8787/health', {
        headers: { Origin: 'http://localhost:5173' },
      }),
      env,
    );
    expect(localHealth.headers.get('strict-transport-security')).toBeNull();

    const badSub = await handleFetch(
      new Request('https://push.workers.dev/subscribe', {
        method: 'POST',
        headers: { Origin: 'https://hackertok.github.io', 'Content-Type': 'text/plain' },
        body: '{}',
      }),
      env,
    );
    expect(badSub.status).toBe(415);

    const badUnsub = await handleFetch(
      new Request('https://push.workers.dev/unsubscribe', {
        method: 'DELETE',
        headers: { Origin: 'https://hackertok.github.io', 'Content-Type': 'text/plain' },
        body: '{}',
      }),
      env,
    );
    expect(badUnsub.status).toBe(415);
  });

  it('rejects non-canonical alias variants of a registered endpoint before touching D1 or push services', async () => {
    const { env, db } = createTestEnv(vapidJwk);
    const victimKeys = await generateTestClientKeys();
    const attackerKeys = await generateTestClientKeys();
    const canonical = 'https://fcm.googleapis.com/fcm/send/device:canonical';
    const wnsCanonical = 'https://wns2-bl2p.notify.windows.com/w/?token=BQYAAAB%2f123';
    db.subscriptions.set(canonical, { endpoint: canonical, ...victimKeys, created_at: 1, updated_at: 1 });
    db.subscriptions.set(wnsCanonical, { endpoint: wnsCanonical, ...victimKeys, created_at: 1, updated_at: 1 });
    db.meta.set('subscription_count', '2');

    const mockFetch = vi.fn<typeof fetch>();
    const aliases = [
      'https://FCM.googleapis.com/fcm/send/device:canonical',
      'https://fcm.googleapis.com:443/fcm/send/device:canonical',
      'https://fcm.googleapis.com/a/../fcm/send/device:canonical',
      'https://fcm.googleapis.com/fcm/send/device:canonical?dup=1',
      'https://fcm.googleapis.com/fcm/send/device:canonical/',
      'https://fcm.googleapis.com/fcm/send/device%3acanonical',
      'https://fcm.googleapis.com/fcm/send/device%3Acanonical',
      'https://wns2-bl2p.notify.windows.com/w/?token=BQYAAAB%2F123',
      'https://wns2-bl2p.notify.windows.com/w/?token=%42QYAAAB%2f123',
      'https://wns2-bl2p.notify.windows.com/w?token=BQYAAAB%2f123',
    ];

    for (const alias of aliases) {
      const res = await handleFetch(
        new Request('https://push.workers.dev/subscribe', {
          method: 'POST',
          headers: { Origin: 'https://hackertok.github.io', 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: alias, keys: attackerKeys }),
        }),
        env,
        mockFetch,
      );
      expect(res.status).toBe(400);
    }

    expect(mockFetch).not.toHaveBeenCalled();
    expect(db.subscriptions.size).toBe(2);
    expect(db.meta.get('subscription_count')).toBe('2');
  });

  it('aggregates IPv6 rate-limit keys by /64 and applies per-location verify cap only to new endpoints', async () => {
    const perIpLimit = vi.fn().mockResolvedValue({ success: true });
    const verifyLimit = vi.fn().mockResolvedValue({ success: false });
    const { env, db } = createTestEnv(vapidJwk, {
      SUBSCRIBE_RATE_LIMIT: { limit: perIpLimit },
      VERIFY_RATE_LIMIT: { limit: verifyLimit },
    });
    const keys = await generateTestClientKeys();
    const existingEndpoint = 'https://fcm.googleapis.com/fcm/send/already-there';
    db.subscriptions.set(existingEndpoint, {
      endpoint: existingEndpoint,
      ...keys,
      created_at: 1,
      updated_at: 1,
    });
    db.meta.set('subscription_count', '1');
    const mockFetch = vi.fn<typeof fetch>();

    // Idempotent re-subscribe of existing endpoint must succeed without spending verify budget.
    const resync = await handleFetch(
      new Request('https://push.workers.dev/subscribe', {
        method: 'POST',
        headers: {
          Origin: 'https://hackertok.github.io',
          'Content-Type': 'application/json',
          'cf-connecting-ip': '2001:db8:1:2:aaaa::1',
        },
        body: JSON.stringify({ endpoint: existingEndpoint, keys }),
      }),
      env,
      mockFetch,
    );
    expect(resync.status).toBe(200);
    expect(perIpLimit).toHaveBeenLastCalledWith({ key: 'sub:2001:0db8:0001:0002::/64' });
    expect(verifyLimit).not.toHaveBeenCalled();

    // Brand-new endpoint from a rotated host address in the same /64 shares the same per-IP /64 key
    // and is rejected with 429 by VERIFY_RATE_LIMIT before making an outbound push.
    const fresh = await handleFetch(
      new Request('https://push.workers.dev/subscribe', {
        method: 'POST',
        headers: {
          Origin: 'https://hackertok.github.io',
          'Content-Type': 'application/json',
          'cf-connecting-ip': '2001:db8:1:2:bbbb::9',
        },
        body: JSON.stringify({
          endpoint: 'https://fcm.googleapis.com/fcm/send/brand-new',
          keys,
        }),
      }),
      env,
      mockFetch,
    );
    expect(fresh.status).toBe(429);
    expect(perIpLimit).toHaveBeenLastCalledWith({ key: 'sub:2001:0db8:0001:0002::/64' });
    expect(verifyLimit).toHaveBeenCalledWith({ key: 'verify:location' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('does not log raw endpoint URLs when outbound verification fetch throws', async () => {
    const { env } = createTestEnv(vapidJwk);
    const keys = await generateTestClientKeys();
    const secretEndpoint = 'https://fcm.googleapis.com/fcm/send/super-secret-cap-token';
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {
      /* suppress expected error output */
    });

    try {
      const mockFetch = vi
        .fn<typeof fetch>()
        .mockRejectedValue(new TypeError(`fetch failed for ${secretEndpoint}`));
      const res = await handleFetch(
        new Request('https://push.workers.dev/subscribe', {
          method: 'POST',
          headers: { Origin: 'https://hackertok.github.io', 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: secretEndpoint, keys }),
        }),
        env,
        mockFetch,
      );
      expect(res.status).toBe(502);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = errorSpy.mock.calls[0].map(String).join(' ');
      expect(logged).toContain('TypeError');
      expect(logged).not.toContain('super-secret-cap-token');
    } finally {
      errorSpy.mockRestore();
    }
  });
});
