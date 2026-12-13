import type { Env, PushQueueMessage, StoredSubscription } from './types';

export interface NotifiedStoryRow {
  id: number;
  title: string;
  score: number;
  notified_at: number;
}

export interface SubscriptionRow extends StoredSubscription {
  created_at: number;
  updated_at: number;
}

/**
 * In-memory D1 test double that enforces our query contracts (including
 * rejecting full-table `COUNT(*)` scans) while faithfully executing every SQL
 * statement used by the Worker.
 */
export class MockD1Database {
  readonly subscriptions = new Map<string, SubscriptionRow>();
  readonly notifiedStories = new Map<number, NotifiedStoryRow>();
  readonly meta = new Map<string, string>([['subscription_count', '0']]);
  readonly executedQueries: string[] = [];

  prepare(query: string): D1PreparedStatement {
    return new MockPreparedStatement(this, query, []) as unknown as D1PreparedStatement;
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const results: D1Result<T>[] = [];
    for (const stmt of statements) {
      results.push(await stmt.all<T>());
    }
    return results;
  }

  execute(rawSql: string, params: unknown[]): { results: unknown[]; changes: number } {
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    this.executedQueries.push(sql);

    if (/COUNT\s*\(/i.test(sql)) {
      throw new Error(`Forbidden COUNT() query detected in Worker: ${sql}`);
    }

    if (sql === 'SELECT p256dh, auth FROM subscriptions WHERE endpoint = ?') {
      const row = this.subscriptions.get(String(params[0]));
      return {
        results: row ? [{ p256dh: row.p256dh, auth: row.auth }] : [],
        changes: 0,
      };
    }

    if (sql === "SELECT value FROM meta WHERE key = 'subscription_count'") {
      const val = this.meta.get('subscription_count');
      return { results: val === undefined ? [] : [{ value: val }], changes: 0 };
    }

    if (sql === "SELECT value FROM meta WHERE key = 'seeded'") {
      const val = this.meta.get('seeded');
      return { results: val === undefined ? [] : [{ value: val }], changes: 0 };
    }

    if (sql === 'UPDATE subscriptions SET updated_at = ? WHERE endpoint = ?') {
      const row = this.subscriptions.get(String(params[1]));
      if (!row) return { results: [], changes: 0 };
      row.updated_at = Number(params[0]);
      return { results: [], changes: 1 };
    }

    if (
      sql ===
      'UPDATE subscriptions SET p256dh = ?, auth = ?, updated_at = ? WHERE endpoint = ?'
    ) {
      const row = this.subscriptions.get(String(params[3]));
      if (!row) return { results: [], changes: 0 };
      row.p256dh = String(params[0]);
      row.auth = String(params[1]);
      row.updated_at = Number(params[2]);
      return { results: [], changes: 1 };
    }

    if (
      sql ===
      'INSERT OR IGNORE INTO subscriptions (endpoint, p256dh, auth, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    ) {
      const endpoint = String(params[0]);
      if (this.subscriptions.has(endpoint)) return { results: [], changes: 0 };
      this.subscriptions.set(endpoint, {
        endpoint,
        p256dh: String(params[1]),
        auth: String(params[2]),
        created_at: Number(params[3]),
        updated_at: Number(params[4]),
      });
      return { results: [], changes: 1 };
    }

    if (sql === 'DELETE FROM subscriptions WHERE endpoint = ?') {
      const existed = this.subscriptions.delete(String(params[0]));
      return { results: [], changes: existed ? 1 : 0 };
    }

    if (sql === 'DELETE FROM subscriptions WHERE endpoint = ? AND auth = ?') {
      const endpoint = String(params[0]);
      const auth = String(params[1]);
      const row = this.subscriptions.get(endpoint);
      if (row?.auth !== auth) return { results: [], changes: 0 };
      this.subscriptions.delete(endpoint);
      return { results: [], changes: 1 };
    }

    if (
      sql ===
      "UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'subscription_count'"
    ) {
      const current = Number.parseInt(this.meta.get('subscription_count') ?? '0', 10) || 0;
      this.meta.set('subscription_count', String(current + 1));
      return { results: [], changes: 1 };
    }

    if (
      sql ===
      "UPDATE meta SET value = CAST(MAX(0, CAST(value AS INTEGER) - 1) AS TEXT) WHERE key = 'subscription_count'"
    ) {
      const current = Number.parseInt(this.meta.get('subscription_count') ?? '0', 10) || 0;
      this.meta.set('subscription_count', String(Math.max(0, current - 1)));
      return { results: [], changes: 1 };
    }

    if (sql === "INSERT OR REPLACE INTO meta (key, value) VALUES ('seeded', '1')") {
      this.meta.set('seeded', '1');
      return { results: [], changes: 1 };
    }

    if (
      sql ===
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('subscription_count', ?)"
    ) {
      this.meta.set('subscription_count', String(params[0]));
      return { results: [], changes: 1 };
    }

    if (
      sql ===
      'INSERT OR IGNORE INTO notified_stories (id, title, score, notified_at) VALUES (?, ?, ?, ?)'
    ) {
      const id = Number(params[0]);
      if (this.notifiedStories.has(id)) return { results: [], changes: 0 };
      this.notifiedStories.set(id, {
        id,
        title: String(params[1]),
        score: Number(params[2]),
        notified_at: Number(params[3]),
      });
      return { results: [], changes: 1 };
    }

    if (sql.startsWith('SELECT id FROM notified_stories WHERE id IN (')) {
      const ids = new Set(params.map(Number));
      const matched = [...this.notifiedStories.keys()]
        .filter((id) => ids.has(id))
        .map((id) => ({ id }));
      return { results: matched, changes: 0 };
    }

    if (sql === 'DELETE FROM notified_stories WHERE notified_at < ?') {
      const cutoff = Number(params[0]);
      let removed = 0;
      for (const [id, row] of this.notifiedStories.entries()) {
        if (row.notified_at < cutoff) {
          this.notifiedStories.delete(id);
          removed++;
        }
      }
      return { results: [], changes: removed };
    }

    if (
      sql ===
      'SELECT endpoint, p256dh, auth FROM subscriptions WHERE endpoint > ? ORDER BY endpoint LIMIT ?'
    ) {
      const cursor = String(params[0]);
      const limit = Number(params[1]);
      const sorted = [...this.subscriptions.values()]
        .filter((row) => row.endpoint > cursor)
        .sort((a, b) => (a.endpoint < b.endpoint ? -1 : a.endpoint > b.endpoint ? 1 : 0))
        .slice(0, limit)
        .map(({ endpoint, p256dh, auth }) => ({ endpoint, p256dh, auth }));
      return { results: sorted, changes: 0 };
    }

    throw new Error(`Unhandled SQL in MockD1Database: ${sql}`);
  }
}

class MockPreparedStatement {
  constructor(
    private readonly db: MockD1Database,
    private readonly query: string,
    private readonly params: unknown[],
  ) {}

  bind(...values: unknown[]): MockPreparedStatement {
    return new MockPreparedStatement(this.db, this.query, values);
  }

  async first<T = unknown>(): Promise<T | null> {
    const { results } = this.db.execute(this.query, this.params);
    return (results[0] as T | undefined) ?? null;
  }

  async all<T = unknown>(): Promise<D1Result<T>> {
    const { results, changes } = this.db.execute(this.query, this.params);
    return {
      results: results as T[],
      success: true,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: results.length,
        rows_written: changes,
        last_row_id: 0,
        changed_db: changes > 0,
        changes,
      },
    };
  }

  async run(): Promise<D1Result> {
    return this.all();
  }
}

export class MockQueue {
  readonly batches: MessageSendRequest<PushQueueMessage>[][] = [];
  failNext = false;

  async sendBatch(messages: Iterable<MessageSendRequest<PushQueueMessage>>): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('Queue daily quota exceeded');
    }
    this.batches.push([...messages]);
  }
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function generateTestVapidPrivateJwk(): Promise<string> {
  const keyPair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', keyPair.privateKey)) as JsonWebKey;
  return JSON.stringify({ ...jwk, alg: 'ES256' });
}

export async function generateTestClientKeys(): Promise<{ p256dh: string; auth: string }> {
  const keyPair = (await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  )) as CryptoKeyPair;
  const rawPub = new Uint8Array(
    (await crypto.subtle.exportKey('raw', keyPair.publicKey)) as ArrayBuffer,
  );
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    p256dh: toBase64Url(rawPub),
    auth: toBase64Url(auth),
  };
}

export function createTestEnv(
  vapidPrivateKey: string,
  overrides: Partial<Env> = {},
): { env: Env; db: MockD1Database; queue: MockQueue } {
  const db = new MockD1Database();
  const queue = new MockQueue();
  const env: Env = {
    DB: db as unknown as D1Database,
    PUSH_QUEUE: queue as unknown as Queue<PushQueueMessage>,
    VAPID_PRIVATE_KEY: vapidPrivateKey,
    ALLOWED_ORIGIN: 'https://hackertok.github.io',
    VAPID_SUBJECT: 'https://hackertok.github.io',
    SCORE_THRESHOLD: '1000',
    MAX_SUBSCRIPTIONS: '1500',
    ...overrides,
  };
  return { env, db, queue };
}
