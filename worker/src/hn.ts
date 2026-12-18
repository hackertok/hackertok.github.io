import type { Env, PushQueueMessage, StoredSubscription, VerifiedStory } from './types';
import { parsePositiveInt } from './validation';
import { formatStoryNotification } from './webpush';

export const ALGOLIA_BASE = 'https://hn.algolia.com/api/v1';
export const FIREBASE_BASE = 'https://hacker-news.firebaseio.com/v0';

export const LOOKBACK_DAYS = 14;
export const MAX_STORIES_PER_TICK = 2;
// Bound per-tick Firebase checks so Algolia (1) + Firebase (<=15) stays well
// under Workers Free's 50 external subrequests/invocation limit even during
// upstream hiccups or lowered thresholds.
export const MAX_VERIFY_ATTEMPTS_PER_TICK = 15;
export const UPSTREAM_FETCH_TIMEOUT_MS = 10_000;
export const SUBSCRIPTION_PAGE_SIZE = 500;

// Cloudflare Queues sendBatch() caps at 100 messages and 256 KB total size.
// Pack dynamically up to 100 messages while capping estimated UTF-8 bytes at
// 200 KB (computed in O(1) without per-message JSON.stringify), and dispatch
// chunks in bounded parallel waves (<=4, safely under Workers' 6-socket cap).
export const QUEUE_BATCH_SIZE = 100;
export const QUEUE_BATCH_MAX_BYTES = 200_000;
export const QUEUE_SEND_CONCURRENCY = 4;

const HIRING_EXCLUDE_TITLES = [
  'who is hiring',
  'who wants to be hired',
];

interface AlgoliaHit {
  objectID: string;
  title?: string;
  points?: number | null;
  _tags?: string[];
  type?: string;
}

interface AlgoliaResponse {
  hits: AlgoliaHit[];
}

interface FirebaseItem {
  id: number;
  type?: string;
  title?: string;
  url?: string;
  score?: number;
  descendants?: number;
  dead?: boolean;
  deleted?: boolean;
}

export function isHiringThread(title: string | undefined): boolean {
  const lower = (title ?? '').toLowerCase();
  return HIRING_EXCLUDE_TITLES.some((needle) => lower.includes(needle));
}

export function isEligibleAlgoliaHit(hit: AlgoliaHit, threshold: number): boolean {
  const id = Number.parseInt(hit.objectID, 10);
  if (!Number.isSafeInteger(id) || id <= 0) return false;
  if ((hit.points ?? 0) < threshold) return false;
  if (hit.type === 'job' || hit._tags?.includes('job')) return false;
  if (!hit.title?.trim() || isHiringThread(hit.title)) return false;
  return true;
}

export async function fetchAlgoliaCandidates(
  threshold: number,
  nowSec: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ id: number; title: string; score: number }[]> {
  const minCreatedAt = nowSec - LOOKBACK_DAYS * 86_400;
  // Retrieve only the fields used for eligibility checks and suppress `_highlightResult`
  // (`attributesToHighlight=[]`) to omit large `children` comment-ID arrays and highlights.
  const url = `${ALGOLIA_BASE}/search_by_date?tags=(story,poll)&numericFilters=points>=${threshold},created_at_i>=${minCreatedAt}&hitsPerPage=50&attributesToRetrieve=title,points,_tags,type&attributesToHighlight=%5B%5D`;
  const res = await fetchImpl(url, {
    signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Algolia query failed: ${res.status}`);
  }
  const data = await res.json<AlgoliaResponse>();
  const seen = new Set<number>();
  const candidates: { id: number; title: string; score: number }[] = [];

  for (const hit of data.hits ?? []) {
    if (!isEligibleAlgoliaHit(hit, threshold)) continue;
    const id = Number.parseInt(hit.objectID, 10);
    if (seen.has(id)) continue;
    seen.add(id);
    candidates.push({
      id,
      title: hit.title ?? '',
      score: hit.points ?? threshold,
    });
  }
  return candidates;
}

export async function verifyFirebaseStory(
  id: number,
  threshold: number,
  fetchImpl: typeof fetch = fetch,
): Promise<VerifiedStory | null> {
  let item: FirebaseItem | null;
  try {
    const res = await fetchImpl(`${FIREBASE_BASE}/item/${id}.json`, {
      signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.warn(`Firebase HTTP ${res.status} for item ${id}`);
      return null;
    }
    item = await res.json<FirebaseItem | null>();
  } catch (err) {
    console.warn(`Firebase fetch/parse failed for item ${id}`, err);
    return null;
  }
  if (item?.id !== id || item.dead || item.deleted) return null;
  if (item.type !== 'story' && item.type !== 'poll') return null;
  if (!item.title?.trim() || isHiringThread(item.title)) return null;
  if ((item.score ?? 0) < threshold) return null;

  return {
    id,
    title: item.title,
    score: item.score ?? threshold,
    url: item.url,
    commentCount: Math.max(0, item.descendants ?? 0),
  };
}

export interface DetectionResult {
  seeded: boolean;
  notifiedStoryIds: number[];
  enqueuedMessages: number;
  reconciledSubscriptions?: number;
}

export async function runHnDetection(
  env: Pick<Env, 'DB' | 'PUSH_QUEUE' | 'SCORE_THRESHOLD'>,
  nowMs = Date.now(),
  fetchImpl: typeof fetch = fetch,
): Promise<DetectionResult> {
  const threshold = parsePositiveInt(env.SCORE_THRESHOLD, 1000);
  const nowSec = Math.floor(nowMs / 1000);

  const [seededRow, rawCandidates] = await Promise.all([
    env.DB
      .prepare("SELECT value FROM meta WHERE key = 'seeded'")
      .first<{ value: string }>(),
    fetchAlgoliaCandidates(threshold, nowSec, fetchImpl),
  ]);
  const candidates = rawCandidates.slice(0, 50);

  // Cold-start seeding: silently record current 1,000+ stories without pushing.
  if (seededRow?.value !== '1') {
    const statements: D1PreparedStatement[] = candidates.map((c) =>
      env.DB
        .prepare('INSERT OR IGNORE INTO notified_stories (id, notified_at) VALUES (?, ?)')
        .bind(c.id, nowSec),
    );
    statements.push(
      env.DB
        .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('seeded', '1')"),
    );
    await env.DB.batch(statements);
    return { seeded: true, notifiedStoryIds: [], enqueuedMessages: 0 };
  }

  if (candidates.length === 0) {
    return { seeded: false, notifiedStoryIds: [], enqueuedMessages: 0 };
  }

  // Filter out already-notified stories with a single indexed PK query.
  const placeholders = candidates.map(() => '?').join(', ');
  const existing = await env.DB
    .prepare(`SELECT id FROM notified_stories WHERE id IN (${placeholders})`)
    .bind(...candidates.map((c) => c.id))
    .all<{ id: number }>();

  const alreadyNotified = new Set((existing.results ?? []).map((row) => row.id));
  const unseen = candidates.filter((c) => !alreadyNotified.has(c.id));

  const verified: VerifiedStory[] = [];
  let verifyAttempts = 0;
  let candidateIdx = 0;
  while (
    candidateIdx < unseen.length &&
    verified.length < MAX_STORIES_PER_TICK &&
    verifyAttempts < MAX_VERIFY_ATTEMPTS_PER_TICK
  ) {
    const roundSize = Math.min(
      MAX_STORIES_PER_TICK - verified.length,
      MAX_VERIFY_ATTEMPTS_PER_TICK - verifyAttempts,
      unseen.length - candidateIdx,
    );
    const roundCandidates = unseen.slice(candidateIdx, candidateIdx + roundSize);
    candidateIdx += roundSize;
    verifyAttempts += roundSize;
    const roundResults = await Promise.all(
      roundCandidates.map((candidate) => verifyFirebaseStory(candidate.id, threshold, fetchImpl)),
    );
    for (const story of roundResults) {
      if (story) verified.push(story);
    }
  }

  if (verified.length === 0) {
    return { seeded: false, notifiedStoryIds: [], enqueuedMessages: 0 };
  }

  // Record selected stories atomically before fanning out and only fan out stories
  // newly claimed by this invocation (at-most-once even if cron ticks overlap).
  const insertResults = await env.DB.batch(
    verified.map((story) =>
      env.DB
        .prepare('INSERT OR IGNORE INTO notified_stories (id, notified_at) VALUES (?, ?)')
        .bind(story.id, nowSec),
    ),
  );
  const claimed = verified.filter((_, i) => (insertResults[i]?.meta.changes ?? 0) > 0);
  if (claimed.length === 0) {
    return { seeded: false, notifiedStoryIds: [], enqueuedMessages: 0 };
  }

  // Format each story payload once and precompute its serialized byte size so
  // per-subscriber chunk sizing stays O(1) (avoiding per-message JSON.stringify CPU).
  const encoder = new TextEncoder();
  const queuedStories = claimed.map((story) => {
    const formatted = formatStoryNotification(story);
    return {
      story: formatted,
      storyBytes: encoder.encode(JSON.stringify(formatted)).byteLength,
    };
  });

  // Single keyset scan over subscriptions shared across the tick's verified stories.
  let cursor = '';
  let totalSubscriptions = 0;
  let enqueuedMessages = 0;

  while (true) {
    const page = await env.DB
      .prepare(
        'SELECT endpoint, p256dh, auth FROM subscriptions WHERE endpoint > ? ORDER BY endpoint LIMIT ?',
      )
      .bind(cursor, SUBSCRIPTION_PAGE_SIZE)
      .all<StoredSubscription>();

    const rows = page.results ?? [];
    if (rows.length === 0) break;

    totalSubscriptions += rows.length;
    cursor = rows[rows.length - 1].endpoint;

    const chunks: MessageSendRequest<PushQueueMessage>[][] = [];
    let currentChunk: MessageSendRequest<PushQueueMessage>[] = [];
    let currentBytes = 0;

    for (const { story, storyBytes } of queuedStories) {
      for (const subscription of rows) {
        // Conservative upper bound on JSON + ~100 B Queues metadata without per-message stringify.
        const estBytes =
          subscription.endpoint.length * 3 +
          subscription.p256dh.length +
          subscription.auth.length +
          storyBytes +
          128;
        if (
          currentChunk.length >= QUEUE_BATCH_SIZE ||
          (currentChunk.length > 0 && currentBytes + estBytes > QUEUE_BATCH_MAX_BYTES)
        ) {
          chunks.push(currentChunk);
          currentChunk = [];
          currentBytes = 0;
        }
        currentChunk.push({ body: { subscription, story } });
        currentBytes += estBytes;
      }
    }
    if (currentChunk.length > 0) {
      chunks.push(currentChunk);
    }

    for (let i = 0; i < chunks.length; i += QUEUE_SEND_CONCURRENCY) {
      const wave = chunks.slice(i, i + QUEUE_SEND_CONCURRENCY);
      const sentCounts = await Promise.all(
        wave.map(async (batch) => {
          try {
            await env.PUSH_QUEUE.sendBatch(batch);
            return batch.length;
          } catch (err) {
            console.error(
              `Failed to enqueue push batch of ${batch.length} messages (likely Queue quota or transient error)`,
              err,
            );
            return 0;
          }
        }),
      );
      for (const count of sentCounts) enqueuedMessages += count;
    }

    if (rows.length < SUBSCRIPTION_PAGE_SIZE) break;
  }

  // Reconcile exact subscriber count (0 extra row reads).
  await env.DB
    .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('subscription_count', ?)")
    .bind(String(totalSubscriptions))
    .run();

  return {
    seeded: false,
    notifiedStoryIds: claimed.map((s) => s.id),
    enqueuedMessages,
    reconciledSubscriptions: totalSubscriptions,
  };
}
