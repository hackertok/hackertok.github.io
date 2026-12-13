import { describe, it, expect, vi, beforeAll } from 'vitest';
import {
  MAX_STORIES_PER_TICK,
  PRUNE_DAYS,
  SUBSCRIPTION_PAGE_SIZE,
  chunkQueueMessages,
  isHiringThread,
  runHnDetection,
} from './hn';
import { createTestEnv, generateTestClientKeys, generateTestVapidPrivateJwk } from './test-helpers';
import type { PushQueueMessage } from './types';

let vapidJwk: string;

beforeAll(async () => {
  vapidJwk = await generateTestVapidPrivateJwk();
});

describe('hn detector', () => {
  it('excludes hiring threads case-insensitively', () => {
    expect(isHiringThread('Ask HN: Who is hiring? (December 2026)')).toBe(true);
    expect(isHiringThread('Ask HN: Who wants to be hired?')).toBe(true);
    expect(isHiringThread('Show HN: My Rust compiler')).toBe(false);
  });

  it('chunks queue messages by both count (<=100) and UTF-8 byte budget (<=200KB)', () => {
    const longEndpoint = `https://fcm.googleapis.com/fcm/send/${'a'.repeat(1800)}`;
    const messages: PushQueueMessage[] = Array.from({ length: 120 }, (_, i) => ({
      subscription: { endpoint: `${longEndpoint}-${i}`, p256dh: 'p'.repeat(87), auth: 'a'.repeat(22) },
      story: { id: 1, title: 'Test story', score: 1200, commentCount: 50 },
    }));

    const batches = chunkQueueMessages(messages);
    expect(batches.length).toBeGreaterThan(1);
    const encoder = new TextEncoder();
    for (const batch of batches) {
      expect(batch.length).toBeLessThanOrEqual(100);
      const rawBytes = batch.reduce(
        (sum, item) => sum + encoder.encode(JSON.stringify(item.body)).byteLength,
        0,
      );
      expect(rawBytes).toBeLessThanOrEqual(200_000);
    }
    expect(batches.reduce((sum, b) => sum + b.length, 0)).toBe(120);
  });

  it('cold-start seeds existing 1,000+ stories without enqueueing pushes', async () => {
    const { env, db, queue } = createTestEnv(vapidJwk);
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          hits: [
            { objectID: '1001', title: 'Historic hit', points: 1500, _tags: ['story'] },
            { objectID: '1002', title: 'Ask HN: Who is hiring?', points: 1200, _tags: ['story'] },
            { objectID: '1003', title: 'Job post', points: 1300, _tags: ['job'] },
          ],
        }),
        { status: 200 },
      ),
    );

    const res = await runHnDetection(env, 1_700_000_000_000, mockFetch);
    expect(res).toEqual({ seeded: true, notifiedStoryIds: [], enqueuedMessages: 0 });
    expect(db.meta.get('seeded')).toBe('1');
    expect(db.notifiedStories.has(1001)).toBe(true);
    expect(db.notifiedStories.has(1002)).toBe(false);
    expect(db.notifiedStories.has(1003)).toBe(false);
    expect(queue.batches).toHaveLength(0);
  });

  it('verifies candidates against Firebase, respects MAX_STORIES_PER_TICK, pages via keyset, reconciles count, and prunes >60d rows', async () => {
    const { env, db, queue } = createTestEnv(vapidJwk);
    const keys = await generateTestClientKeys();
    const nowSec = 1_750_000_000;
    const nowMs = nowSec * 1000;

    db.meta.set('seeded', '1');
    // Stale counter (drifted to 999) should be reconciled to actual count (502).
    db.meta.set('subscription_count', '999');

    // Old story (>60 days) to be pruned + recent already-notified story.
    db.notifiedStories.set(10, {
      id: 10,
      title: 'Ancient story',
      score: 1500,
      notified_at: nowSec - (PRUNE_DAYS + 5) * 86_400,
    });
    db.notifiedStories.set(20, {
      id: 20,
      title: 'Already sent',
      score: 1100,
      notified_at: nowSec - 3600,
    });

    // Seed SUBSCRIPTION_PAGE_SIZE + 2 subscriptions to exercise multi-page keyset scan.
    const totalSubs = SUBSCRIPTION_PAGE_SIZE + 2;
    for (let i = 0; i < totalSubs; i++) {
      const endpoint = `https://fcm.googleapis.com/fcm/send/sub-${String(i).padStart(4, '0')}`;
      db.subscriptions.set(endpoint, { endpoint, ...keys, created_at: 1, updated_at: 1 });
    }

    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://hn.algolia.com/')) {
        return new Response(
          JSON.stringify({
            hits: [
              { objectID: '20', title: 'Already sent', points: 1100, _tags: ['story'] },
              { objectID: '30', title: 'Killed story', points: 1200, _tags: ['story'] },
              { objectID: '31', title: 'Story One', points: 1100, _tags: ['story'] },
              { objectID: '32', title: 'Story Two', points: 1300, _tags: ['story'] },
              { objectID: '33', title: 'Story Three (deferred)', points: 1400, _tags: ['story'] },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/30.json')) {
        return new Response(JSON.stringify({ id: 30, type: 'story', title: 'Killed', score: 1200, dead: true }));
      }
      if (url.endsWith('/31.json')) {
        return new Response(
          JSON.stringify({ id: 31, type: 'story', title: 'Story One', score: 1150, url: 'https://example.org/1', descendants: 100 }),
        );
      }
      if (url.endsWith('/32.json')) {
        return new Response(
          JSON.stringify({ id: 32, type: 'story', title: 'Story Two', score: 1350, descendants: 250 }),
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const result = await runHnDetection(env, nowMs, mockFetch);

    expect(result.seeded).toBe(false);
    expect(result.notifiedStoryIds).toEqual([31, 32]);
    expect(result.notifiedStoryIds).toHaveLength(MAX_STORIES_PER_TICK);
    expect(result.enqueuedMessages).toBe(totalSubs * 2);
    expect(result.reconciledSubscriptions).toBe(totalSubs);

    // Story 33 was NOT recorded yet, so next cron picks it up.
    expect(db.notifiedStories.has(33)).toBe(false);
    expect(db.notifiedStories.has(31)).toBe(true);
    expect(db.notifiedStories.has(32)).toBe(true);
    // Story 10 (>60d) was pruned, story 20 stays.
    expect(db.notifiedStories.has(10)).toBe(false);
    expect(db.notifiedStories.has(20)).toBe(true);
    // Counter reconciled with exact count.
    expect(db.meta.get('subscription_count')).toBe(String(totalSubs));
    // Verify multi-page keyset scan happened (2 pages for 502 rows).
    const keysetQueries = db.executedQueries.filter((q) => q.includes('WHERE endpoint > ?'));
    expect(keysetQueries).toHaveLength(2);
    expect(queue.batches.reduce((sum, b) => sum + b.length, 0)).toBe(totalSubs * 2);
  });
});
