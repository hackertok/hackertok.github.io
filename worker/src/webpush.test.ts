import { describe, it, expect, vi, beforeAll } from 'vitest';
import {
  PUSH_TTL_SECONDS,
  buildStoryPushPayload,
  buildWelcomePushPayload,
  formatStoryBody,
  processPushMessage,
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

    const payload = buildStoryPushPayload(story);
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
    expect(headers.get('ttl')).toBe(String(PUSH_TTL_SECONDS));
    expect(headers.get('topic')).toBe('hackertok-welcome');
    expect(headers.get('authorization')).toMatch(/^vapid t=.+, k=.+$/);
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
        story: { id: 99, title: 'Big News', score: 1500, commentCount: 200 },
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
        story: { id: 99, title: 'Big News', score: 1500, commentCount: 200 },
      },
      ack,
      retry,
    } as unknown as Message<PushQueueMessage>;

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 429 }));
    await processPushMessage(msg, env, mockFetch);

    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
  });
});
