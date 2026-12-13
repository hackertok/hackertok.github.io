import type { Env, PushQueueMessage } from './types';
import {
  parseSubscribeBody,
  parseUnsubscribeBody,
  readJsonBody,
} from './validation';
import {
  buildWelcomePushPayload,
  deleteSubscriptionAndDecrementCount,
  processPushMessage,
  sendDeclarativePush,
} from './webpush';
import { runHnDetection } from './hn';

const LOCALHOST_ORIGIN_RE = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/;

function resolveCorsOrigin(request: Request, env: Env): string | null {
  const origin = request.headers.get('origin');
  if (!origin) return null;
  if (origin === env.ALLOWED_ORIGIN) return origin;
  const allowLocal =
    env.ALLOW_LOCALHOST === '1' || LOCALHOST_ORIGIN_RE.test(env.ALLOWED_ORIGIN);
  if (allowLocal && LOCALHOST_ORIGIN_RE.test(origin)) {
    return origin;
  }
  return null;
}

function buildCorsHeaders(corsOrigin: string | null): Headers {
  const headers = new Headers({
    Vary: 'Origin',
    'Cache-Control': 'no-store',
  });
  if (corsOrigin) {
    headers.set('Access-Control-Allow-Origin', corsOrigin);
    headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Content-Type');
    headers.set('Access-Control-Max-Age', '86400');
  }
  return headers;
}

function jsonResponse(
  body: unknown,
  status: number,
  corsOrigin: string | null,
): Response {
  const headers = buildCorsHeaders(corsOrigin);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers });
}

async function handleSubscribe(
  request: Request,
  env: Env,
  corsOrigin: string | null,
  fetchImpl: typeof fetch,
): Promise<Response> {
  if (env.SUBSCRIBE_RATE_LIMIT) {
    const clientIp = request.headers.get('cf-connecting-ip') ?? 'unknown';
    const { success } = await env.SUBSCRIBE_RATE_LIMIT.limit({ key: `sub:${clientIp}` });
    if (!success) {
      return jsonResponse({ error: 'Too many requests' }, 429, corsOrigin);
    }
  }

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) {
    return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsOrigin);
  }

  const sub = parseSubscribeBody(parsedBody.data);
  if (!sub) {
    return jsonResponse({ error: 'Invalid push subscription' }, 400, corsOrigin);
  }

  const nowSec = Math.floor(Date.now() / 1000);

  // 1-row primary-key lookup before touching cap or sending verification push.
  const existing = await env.DB
    .prepare('SELECT p256dh, auth FROM subscriptions WHERE endpoint = ?')
    .bind(sub.endpoint)
    .first<{ p256dh: string; auth: string }>();

  // Exact match already stored: refresh timestamp without sending another welcome push.
  if (
    existing?.p256dh === sub.keys.p256dh &&
    existing.auth === sub.keys.auth
  ) {
    await env.DB
      .prepare('UPDATE subscriptions SET updated_at = ? WHERE endpoint = ?')
      .bind(nowSec, sub.endpoint)
      .run();
    return jsonResponse({ ok: true, verified: false }, 200, corsOrigin);
  }

  // New endpoint: check 1-row counter against MAX_SUBSCRIPTIONS (no COUNT(*) scan).
  if (!existing) {
    const maxSubs = Number.parseInt(env.MAX_SUBSCRIPTIONS ?? '1500', 10) || 1500;
    const countRow = await env.DB
      .prepare("SELECT value FROM meta WHERE key = 'subscription_count'")
      .first<{ value: string }>();
    const currentCount = Number.parseInt(countRow?.value ?? '0', 10) || 0;
    if (currentCount >= maxSubs) {
      return jsonResponse(
        { error: 'Alert subscriptions are currently at capacity' },
        503,
        corsOrigin,
      );
    }
  }

  // Verify-on-subscribe: confirm the push service actually accepts our VAPID-signed
  // visible welcome push before storing anything in D1.
  let verifyResult;
  try {
    verifyResult = await sendDeclarativePush(
      { endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth },
      buildWelcomePushPayload(),
      env,
      { topic: 'hackertok-welcome' },
      fetchImpl,
    );
  } catch (err) {
    console.error('Subscription verification threw', err);
    return jsonResponse({ error: 'Push endpoint verification failed' }, 400, corsOrigin);
  }

  if (!verifyResult.ok) {
    return jsonResponse(
      { error: 'Push endpoint verification failed' },
      400,
      corsOrigin,
    );
  }

  if (existing) {
    await env.DB
      .prepare(
        'UPDATE subscriptions SET p256dh = ?, auth = ?, updated_at = ? WHERE endpoint = ?',
      )
      .bind(sub.keys.p256dh, sub.keys.auth, nowSec, sub.endpoint)
      .run();
    return jsonResponse({ ok: true, verified: true }, 200, corsOrigin);
  }

  const insertResult = await env.DB
    .prepare(
      'INSERT OR IGNORE INTO subscriptions (endpoint, p256dh, auth, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    )
    .bind(sub.endpoint, sub.keys.p256dh, sub.keys.auth, nowSec, nowSec)
    .run();

  if ((insertResult.meta.changes ?? 0) > 0) {
    await env.DB
      .prepare(
        "UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'subscription_count'",
      )
      .run();
    return jsonResponse({ ok: true, verified: true }, 201, corsOrigin);
  }

  // Concurrent insert won the race — update keys/timestamp cleanly without double-counting.
  await env.DB
    .prepare(
      'UPDATE subscriptions SET p256dh = ?, auth = ?, updated_at = ? WHERE endpoint = ?',
    )
    .bind(sub.keys.p256dh, sub.keys.auth, nowSec, sub.endpoint)
    .run();
  return jsonResponse({ ok: true, verified: true }, 200, corsOrigin);
}

async function handleUnsubscribe(
  request: Request,
  env: Env,
  corsOrigin: string | null,
): Promise<Response> {
  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) {
    return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsOrigin);
  }

  const unsub = parseUnsubscribeBody(parsedBody.data);
  if (!unsub) {
    return jsonResponse({ error: 'Invalid unsubscribe payload' }, 400, corsOrigin);
  }

  await deleteSubscriptionAndDecrementCount(env.DB, unsub.endpoint, unsub.auth);
  return new Response(null, { status: 204, headers: buildCorsHeaders(corsOrigin) });
}

export async function handleFetch(
  request: Request,
  env: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  const originHeader = request.headers.get('origin');
  const corsOrigin = resolveCorsOrigin(request, env);

  if (request.method === 'OPTIONS') {
    if (originHeader && !corsOrigin) {
      return new Response(null, { status: 403, headers: buildCorsHeaders(null) });
    }
    return new Response(null, { status: 204, headers: buildCorsHeaders(corsOrigin) });
  }

  // Reject cross-origin requests from disallowed origins on mutating endpoints.
  if (originHeader && !corsOrigin && url.pathname !== '/health') {
    return jsonResponse({ error: 'Origin not allowed' }, 403, null);
  }

  if (url.pathname === '/health') {
    if (request.method !== 'GET') {
      return jsonResponse({ error: 'Method not allowed' }, 405, corsOrigin);
    }
    return jsonResponse({ ok: true }, 200, corsOrigin);
  }

  if (url.pathname === '/subscribe') {
    if (request.method !== 'POST') {
      return jsonResponse({ error: 'Method not allowed' }, 405, corsOrigin);
    }
    return handleSubscribe(request, env, corsOrigin, fetchImpl);
  }

  if (url.pathname === '/unsubscribe') {
    if (request.method !== 'DELETE') {
      return jsonResponse({ error: 'Method not allowed' }, 405, corsOrigin);
    }
    return handleUnsubscribe(request, env, corsOrigin);
  }

  return jsonResponse({ error: 'Not found' }, 404, corsOrigin);
}

const worker: ExportedHandler<Env, PushQueueMessage> = {
  async fetch(request, env) {
    return handleFetch(request, env);
  },
  async scheduled(_controller, env) {
    await runHnDetection(env);
  },
  async queue(batch, env) {
    for (const msg of batch.messages) {
      await processPushMessage(msg, env);
    }
  },
};

export default worker;
