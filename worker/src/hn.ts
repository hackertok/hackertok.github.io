import type { Env, PushQueueMessage, StoredSubscription, VerifiedStory } from './types';

export const ALGOLIA_BASE = 'https://hn.algolia.com/api/v1';
export const FIREBASE_BASE = 'https://hacker-news.firebaseio.com/v0';

export const LOOKBACK_DAYS = 14;
export const PRUNE_DAYS = 60;
export const MAX_STORIES_PER_TICK = 2;
export const SUBSCRIPTION_PAGE_SIZE = 500;

// Cloudflare Queues sendBatch() caps at 100 messages AND 256 KB total serialized
// size (error 10205). Keeping a 200 KB UTF-8 budget leaves room for internal
// ~100 B/message framing metadata.
export const MAX_QUEUE_BATCH_COUNT = 100;
export const MAX_QUEUE_BATCH_BYTES = 200_000;

const HIRING_EXCLUDE_TITLES = [
  'who is hiring',
  'who wants to be hired',
];

interface AlgoliaHit {
  objectID: string;
  title?: string;
  url?: string | null;
  points?: number | null;
  num_comments?: number | null;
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
  if (!hit.title || isHiringThread(hit.title)) return false;
  return true;
}

export function chunkQueueMessages(
  messages: PushQueueMessage[],
  maxCount = MAX_QUEUE_BATCH_COUNT,
  maxBytes = MAX_QUEUE_BATCH_BYTES,
): MessageSendRequest<PushQueueMessage>[][] {
  const encoder = new TextEncoder();
  const batches: MessageSendRequest<PushQueueMessage>[][] = [];
  let current: MessageSendRequest<PushQueueMessage>[] = [];
  let currentBytes = 0;

  for (const body of messages) {
    // Include ~120 B framing margin per message for Queues internal metadata.
    const size = encoder.encode(JSON.stringify(body)).byteLength + 120;
    if (
      current.length > 0 &&
      (current.length >= maxCount || currentBytes + size > maxBytes)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push({ body });
    currentBytes += size;
  }

  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

export async function fetchAlgoliaCandidates(
  threshold: number,
  nowSec: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ id: number; title: string; score: number }[]> {
  const minCreatedAt = nowSec - LOOKBACK_DAYS * 86_400;
  const url = `${ALGOLIA_BASE}/search_by_date?tags=(story,poll)&numericFilters=points>=${threshold},created_at_i>=${minCreatedAt}&hitsPerPage=50`;
  const res = await fetchImpl(url);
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
  let res: Response;
  try {
    res = await fetchImpl(`${FIREBASE_BASE}/item/${id}.json`);
  } catch (err) {
    console.warn(`Firebase fetch failed for item ${id}`, err);
    return null;
  }
  if (!res.ok) {
    console.warn(`Firebase HTTP ${res.status} for item ${id}`);
    return null;
  }
  const item = await res.json<FirebaseItem | null>();
  if (!item || item.dead || item.deleted) return null;
  if (item.type === 'job') return null;
  if (!item.title || isHiringThread(item.title)) return null;
  if ((item.score ?? 0) < threshold) return null;

  return {
    id: item.id,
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
  const threshold = Number.parseInt(env.SCORE_THRESHOLD ?? '1000', 10) || 1000;
  const nowSec = Math.floor(nowMs / 1000);
  const pruneBeforeSec = nowSec - PRUNE_DAYS * 86_400;

  const seededRow = await env.DB
    .prepare("SELECT value FROM meta WHERE key = 'seeded'")
    .first<{ value: string }>();

  const candidates = await fetchAlgoliaCandidates(threshold, nowSec, fetchImpl);

  // Cold-start seeding: silently record current 1,000+ stories without pushing.
  if (seededRow?.value !== '1') {
    const statements: D1PreparedStatement[] = candidates.map((c) =>
      env.DB
        .prepare(
          'INSERT OR IGNORE INTO notified_stories (id, title, score, notified_at) VALUES (?, ?, ?, ?)',
        )
        .bind(c.id, c.title, c.score, nowSec),
    );
    statements.push(
      env.DB
        .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('seeded', '1')"),
    );
    await env.DB.batch(statements);
    return { seeded: true, notifiedStoryIds: [], enqueuedMessages: 0 };
  }

  if (candidates.length === 0) {
    await env.DB
      .prepare('DELETE FROM notified_stories WHERE notified_at < ?')
      .bind(pruneBeforeSec)
      .run();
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
  for (const candidate of unseen) {
    if (verified.length >= MAX_STORIES_PER_TICK) break;
    const story = await verifyFirebaseStory(candidate.id, threshold, fetchImpl);
    if (story) verified.push(story);
  }

  if (verified.length === 0) {
    await env.DB
      .prepare('DELETE FROM notified_stories WHERE notified_at < ?')
      .bind(pruneBeforeSec)
      .run();
    return { seeded: false, notifiedStoryIds: [], enqueuedMessages: 0 };
  }

  // Record selected stories atomically before fanning out (at-most-once per story).
  await env.DB.batch(
    verified.map((story) =>
      env.DB
        .prepare(
          'INSERT OR IGNORE INTO notified_stories (id, title, score, notified_at) VALUES (?, ?, ?, ?)',
        )
        .bind(story.id, story.title, story.score, nowSec),
    ),
  );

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

    const outbound: PushQueueMessage[] = [];
    for (const story of verified) {
      for (const subscription of rows) {
        outbound.push({ subscription, story });
      }
    }

    for (const batch of chunkQueueMessages(outbound)) {
      try {
        await env.PUSH_QUEUE.sendBatch(batch);
        enqueuedMessages += batch.length;
      } catch (err) {
        console.error(
          `Failed to enqueue push batch of ${batch.length} messages (likely Queue quota or transient error)`,
          err,
        );
      }
    }

    if (rows.length < SUBSCRIPTION_PAGE_SIZE) break;
  }

  // Reconcile exact subscriber count (0 extra row reads) and prune >60d stories.
  await env.DB.batch([
    env.DB
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('subscription_count', ?)")
      .bind(String(totalSubscriptions)),
    env.DB
      .prepare('DELETE FROM notified_stories WHERE notified_at < ?')
      .bind(pruneBeforeSec),
  ]);

  return {
    seeded: false,
    notifiedStoryIds: verified.map((s) => s.id),
    enqueuedMessages,
    reconciledSubscriptions: totalSubscriptions,
  };
}
