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
});
