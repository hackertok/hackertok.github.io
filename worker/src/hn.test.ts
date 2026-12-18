import { describe, it, expect, vi, beforeAll } from 'vitest';
import {
  MAX_STORIES_PER_TICK,
  MAX_VERIFY_ATTEMPTS_PER_TICK,
  QUEUE_BATCH_MAX_BYTES,
  QUEUE_BATCH_SIZE,
  SUBSCRIPTION_PAGE_SIZE,
  isHiringThread,
  runHnDetection,
} from './hn';
import { createTestEnv, generateTestClientKeys, generateTestVapidPrivateJwk } from './test-helpers';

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

  it('verifies candidates against Firebase, enforces MAX_STORIES_PER_TICK, batches <=50, pages via keyset, and reconciles count', async () => {
    const { env, db, queue } = createTestEnv(vapidJwk);
    const keys = await generateTestClientKeys();
    const nowSec = 1_750_000_000;
    const nowMs = nowSec * 1000;

    db.meta.set('seeded', '1');
    // Stale counter (drifted to 999) should be reconciled to actual count (502).
    db.meta.set('subscription_count', '999');

    db.notifiedStories.set(20, { id: 20, notified_at: nowSec - 3600 });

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
    expect(db.notifiedStories.has(20)).toBe(true);
    // Counter reconciled with exact count.
    expect(db.meta.get('subscription_count')).toBe(String(totalSubs));
    // Verify multi-page keyset scan (2 pages for 502 rows) and bounded batch size.
    const keysetQueries = db.executedQueries.filter((q) => q.includes('WHERE endpoint > ?'));
    expect(keysetQueries).toHaveLength(2);
    for (const batch of queue.batches) {
      expect(batch.length).toBeLessThanOrEqual(QUEUE_BATCH_SIZE);
    }
    expect(queue.batches.reduce((sum, b) => sum + b.length, 0)).toBe(totalSubs * 2);
    expect(queue.batches[0][0].body.story).toEqual({
      id: 31,
      title: 'Story One',
      body: '1,150 pts · example.org',
    });
  });

  it('caps Firebase verification attempts per tick and survives malformed Firebase JSON', async () => {
    const { env, db } = createTestEnv(vapidJwk);
    db.meta.set('seeded', '1');

    const hits = Array.from({ length: 50 }, (_, i) => ({
      objectID: String(1000 + i),
      title: `Candidate ${i}`,
      points: 1200,
      _tags: ['story'],
    }));

    let firebaseCalls = 0;
    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://hn.algolia.com/')) {
        return new Response(JSON.stringify({ hits }), { status: 200 });
      }
      firebaseCalls += 1;
      if (firebaseCalls === 1) {
        // Malformed 200 JSON must not abort the cron tick.
        return new Response('<html>bad gateway</html>', { status: 200 });
      }
      return new Response(null, { status: 503 });
    });

    const result = await runHnDetection(env, 1_750_000_000_000, mockFetch);

    expect(result.notifiedStoryIds).toEqual([]);
    expect(firebaseCalls).toBe(MAX_VERIFY_ATTEMPTS_PER_TICK);
  });

  it('skips non-story/non-poll Firebase items, whitespace titles, and falls back on non-positive SCORE_THRESHOLD', async () => {
    const { env, db } = createTestEnv(vapidJwk, { SCORE_THRESHOLD: '-10' });
    db.meta.set('seeded', '1');

    let algoliaUrl = '';
    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://hn.algolia.com/')) {
        algoliaUrl = url;
        return new Response(
          JSON.stringify({
            hits: [
              { objectID: '5000', title: '   ', points: 1500, _tags: ['story'] },
              { objectID: '5001', title: 'Comment item', points: 1200, _tags: ['story'] },
              { objectID: '5003', title: 'Valid in Algolia', points: 1200, _tags: ['story'] },
              { objectID: '5002', title: 'Poll item', points: 1100, _tags: ['poll'] },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/5001.json')) {
        return new Response(JSON.stringify({ id: 5001, type: 'comment', title: 'Comment', score: 1200 }));
      }
      if (url.endsWith('/5003.json')) {
        return new Response(JSON.stringify({ id: 5003, type: 'story', title: '   ', score: 1200 }));
      }
      if (url.endsWith('/5002.json')) {
        return new Response(JSON.stringify({ id: 5002, type: 'poll', title: 'Poll item', score: 1100, descendants: 50 }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const result = await runHnDetection(env, 1_750_000_000_000, mockFetch);
    expect(algoliaUrl).toContain('points>=1000');
    expect(algoliaUrl).toContain('attributesToRetrieve=title,points,_tags,type');
    expect(algoliaUrl).toContain('attributesToHighlight=%5B%5D');
    expect(result.notifiedStoryIds).toEqual([5002]);
  });

  it('splits worst-case 2 KB endpoints into byte-bounded sendBatch chunks well below 256 KB', async () => {
    const { env, db, queue } = createTestEnv(vapidJwk);
    const keys = await generateTestClientKeys();
    db.meta.set('seeded', '1');

    const pad = 'x'.repeat(1900);
    for (let i = 0; i < 80; i++) {
      const endpoint = `https://fcm.googleapis.com/fcm/send/${String(i).padStart(3, '0')}-${pad}`;
      db.subscriptions.set(endpoint, { endpoint, ...keys, created_at: 1, updated_at: 1 });
    }

    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://hn.algolia.com/')) {
        return new Response(
          JSON.stringify({
            hits: [{ objectID: '7001', title: 'Large Fanout', points: 1500, _tags: ['story'] }],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ id: 7001, type: 'story', title: 'Large Fanout', score: 1500, descendants: 100 }),
      );
    });

    const result = await runHnDetection(env, 1_750_000_000_000, mockFetch);
    expect(result.enqueuedMessages).toBe(80);
    // 80 messages with ~2 KB endpoints exceed QUEUE_BATCH_MAX_BYTES -> must split into multiple batches.
    expect(queue.batches.length).toBeGreaterThan(1);
    const encoder = new TextEncoder();
    for (const batch of queue.batches) {
      expect(batch.length).toBeLessThanOrEqual(QUEUE_BATCH_SIZE);
      expect(encoder.encode(JSON.stringify(batch)).byteLength).toBeLessThan(QUEUE_BATCH_MAX_BYTES);
    }
  });

  it('skips fanning out stories already claimed by an overlapping cron run (meta.changes === 0)', async () => {
    const { env, db, queue } = createTestEnv(vapidJwk);
    const keys = await generateTestClientKeys();
    db.meta.set('seeded', '1');
    const endpoint = 'https://fcm.googleapis.com/fcm/send/sub-overlap';
    db.subscriptions.set(endpoint, { endpoint, ...keys, created_at: 1, updated_at: 1 });
    db.meta.set('subscription_count', '1');

    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://hn.algolia.com/')) {
        return new Response(
          JSON.stringify({
            hits: [
              { objectID: '8001', title: 'Raced Story', points: 1400, _tags: ['story'] },
              { objectID: '8002', title: 'Unclaimed Story', points: 1300, _tags: ['story'] },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/8001.json')) {
        // Simulate another overlapping cron tick winning the PK insert for 8001
        // after our initial SELECT check but before our INSERT OR IGNORE batch.
        db.notifiedStories.set(8001, { id: 8001, notified_at: 1_750_000_000 });
        return new Response(
          JSON.stringify({ id: 8001, type: 'story', title: 'Raced Story', score: 1400, descendants: 100 }),
        );
      }
      if (url.endsWith('/8002.json')) {
        return new Response(
          JSON.stringify({ id: 8002, type: 'story', title: 'Unclaimed Story', score: 1300, descendants: 80 }),
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const result = await runHnDetection(env, 1_750_000_000_000, mockFetch);
    expect(result.notifiedStoryIds).toEqual([8002]);
    expect(result.enqueuedMessages).toBe(1);
    expect(queue.batches).toHaveLength(1);
    expect(queue.batches[0][0].body.story.id).toBe(8002);
  });
});
