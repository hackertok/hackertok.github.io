import type { Env, PushQueueMessage } from './types';
import {
  isValidP256CurvePoint,
  normalizeClientIpForRateLimit,
  parsePositiveInt,
  parseSubscribeBody,
  parseUnsubscribeBody,
  readJsonBody,
} from './validation';
import {
  VapidConfigError,
  buildWelcomePushPayload,
  deleteSubscriptionAndDecrementCount,
  formatErrorNameForLog,
  formatPushFailureLog,
  processPushMessage,
  resolveSiteOrigin,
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

function buildCorsHeaders(corsOrigin: string | null, isHttps: boolean): Headers {
  const headers = new Headers({
    Vary: 'Origin',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  });
  if (isHttps) {
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  if (corsOrigin) {
    headers.set('Access-Control-Allow-Origin', corsOrigin);
    headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Content-Type');
    headers.set('Access-Control-Max-Age', '86400');
  }
  return headers;
}

function hasJsonContentType(request: Request): boolean {
  const ct = request.headers.get('content-type') ?? '';
  return ct.split(';')[0].trim().toLowerCase() === 'application/json';
}

function jsonResponse(
  body: unknown,
  status: number,
  corsOrigin: string | null,
  isHttps: boolean,
): Response {
  const headers = buildCorsHeaders(corsOrigin, isHttps);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers });
}

async function handleSubscribe(
  request: Request,
  env: Env,
  corsOrigin: string | null,
  isHttps: boolean,
  fetchImpl: typeof fetch,
): Promise<Response> {
  if (env.SUBSCRIBE_RATE_LIMIT) {
    const clientKey = normalizeClientIpForRateLimit(request.headers.get('cf-connecting-ip'));
    const { success } = await env.SUBSCRIBE_RATE_LIMIT.limit({ key: `sub:${clientKey}` });
    if (!success) {
      return jsonResponse({ error: 'Too many requests' }, 429, corsOrigin, isHttps);
    }
  }

  if (!hasJsonContentType(request)) {
    return jsonResponse({ error: 'Content-Type must be application/json' }, 415, corsOrigin, isHttps);
  }

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) {
    return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsOrigin, isHttps);
  }

  const sub = parseSubscribeBody(parsedBody.data);
  if (!sub || !(await isValidP256CurvePoint(sub.keys.p256dh))) {
    return jsonResponse({ error: 'Invalid push subscription' }, 400, corsOrigin, isHttps);
  }

  const nowSec = Math.floor(Date.now() / 1000);

  // Batch both 1-row primary-key reads into a single D1 round-trip before
  // touching the push service (existing key check + capacity pre-check).
  const [existingResult, countResult] = await env.DB.batch([
    env.DB
      .prepare('SELECT p256dh, auth FROM subscriptions WHERE endpoint = ?')
      .bind(sub.endpoint),
    env.DB.prepare("SELECT value FROM meta WHERE key = 'subscription_count'"),
  ]);
  const existing = (existingResult.results[0] as { p256dh: string; auth: string } | undefined) ?? null;

  // Stored endpoint -> (p256dh, auth) bindings are immutable per W3C Push API:
  // identical re-subscribes refresh updated_at without re-sending, while key
  // mismatches are rejected so knowing an endpoint alone cannot overwrite keys
  // (or bypass DELETE /unsubscribe's auth proof-of-possession).
  if (existing) {
    if (existing.p256dh === sub.keys.p256dh && existing.auth === sub.keys.auth) {
      await env.DB
        .prepare('UPDATE subscriptions SET updated_at = ? WHERE endpoint = ?')
        .bind(nowSec, sub.endpoint)
        .run();
      return jsonResponse({ ok: true, verified: false }, 200, corsOrigin, isHttps);
    }
    return jsonResponse(
      { error: 'Subscription endpoint already registered with different keys' },
      409,
      corsOrigin,
      isHttps,
    );
  }

  // Fast pre-check against MAX_SUBSCRIPTIONS before making an outbound push call.
  const maxSubs = parsePositiveInt(env.MAX_SUBSCRIPTIONS, 1000);
  const countRow = (countResult.results[0] as { value: string } | undefined) ?? null;
  const currentCount = Number.parseInt(countRow?.value ?? '0', 10) || 0;
  if (currentCount >= maxSubs) {
    return jsonResponse(
      { error: 'Alert subscriptions are currently at capacity' },
      503,
      corsOrigin,
      isHttps,
    );
  }

  // Per-location verification budget protects VAPID sender reputation and
  // Workers Free quota against bursts of unverified or bot-minted endpoints.
  if (env.VERIFY_RATE_LIMIT) {
    const { success } = await env.VERIFY_RATE_LIMIT.limit({ key: 'verify:location' });
    if (!success) {
      return jsonResponse({ error: 'Too many requests' }, 429, corsOrigin, isHttps);
    }
  }

  // Verify-on-subscribe: confirm the push service actually accepts our VAPID-signed
  // visible welcome push before storing anything in D1.
  let verifyResult;
  try {
    verifyResult = await sendDeclarativePush(
      { endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth },
      buildWelcomePushPayload(resolveSiteOrigin(env.ALLOWED_ORIGIN)),
      env,
      { topic: 'hackertok-welcome' },
      fetchImpl,
    );
  } catch (err) {
    if (err instanceof VapidConfigError) {
      console.error(`Worker VAPID misconfiguration during subscribe: ${err.message}`);
      return jsonResponse({ error: 'Push service misconfigured' }, 500, corsOrigin, isHttps);
    }
    console.error(`Subscription verification threw (${formatErrorNameForLog(err)})`);
    return jsonResponse({ error: 'Push service temporarily unavailable' }, 502, corsOrigin, isHttps);
  }

  if (!verifyResult.ok) {
    console.warn(`Subscription verification failed (${formatPushFailureLog(verifyResult)})`);
    if (verifyResult.retryable) {
      return jsonResponse(
        { error: 'Push service temporarily unavailable' },
        502,
        corsOrigin,
        isHttps,
      );
    }
    return jsonResponse(
      { error: 'Push endpoint verification failed' },
      400,
      corsOrigin,
      isHttps,
    );
  }

  // Atomic single-transaction insert + counter increment re-enforces
  // MAX_SUBSCRIPTIONS after the outbound welcome push.
  const [insertResult] = await env.DB.batch([
    env.DB
      .prepare(
        "INSERT OR IGNORE INTO subscriptions (endpoint, p256dh, auth, created_at, updated_at) SELECT ?, ?, ?, ?, ? WHERE COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'subscription_count'), 0) < ?",
      )
      .bind(sub.endpoint, sub.keys.p256dh, sub.keys.auth, nowSec, nowSec, maxSubs),
    env.DB.prepare(
      "INSERT INTO meta (key, value) SELECT 'subscription_count', '1' WHERE changes() > 0 ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)",
    ),
  ]);

  if ((insertResult.meta.changes ?? 0) > 0) {
    return jsonResponse({ ok: true, verified: true }, 201, corsOrigin, isHttps);
  }

  // Insert skipped either because a concurrent request inserted this endpoint
  // or because capacity filled while the welcome push was in flight.
  const raced = await env.DB
    .prepare('SELECT p256dh, auth FROM subscriptions WHERE endpoint = ?')
    .bind(sub.endpoint)
    .first<{ p256dh: string; auth: string }>();

  if (raced) {
    if (raced.p256dh === sub.keys.p256dh && raced.auth === sub.keys.auth) {
      await env.DB
        .prepare('UPDATE subscriptions SET updated_at = ? WHERE endpoint = ?')
        .bind(nowSec, sub.endpoint)
        .run();
      return jsonResponse({ ok: true, verified: true }, 200, corsOrigin, isHttps);
    }
    return jsonResponse(
      { error: 'Subscription endpoint already registered with different keys' },
      409,
      corsOrigin,
      isHttps,
    );
  }

  return jsonResponse(
    { error: 'Alert subscriptions are currently at capacity' },
    503,
    corsOrigin,
    isHttps,
  );
}

async function handleUnsubscribe(
  request: Request,
  env: Env,
  corsOrigin: string | null,
  isHttps: boolean,
): Promise<Response> {
  if (env.SUBSCRIBE_RATE_LIMIT) {
    const clientKey = normalizeClientIpForRateLimit(request.headers.get('cf-connecting-ip'));
    const { success } = await env.SUBSCRIBE_RATE_LIMIT.limit({ key: `unsub:${clientKey}` });
    if (!success) {
      return jsonResponse({ error: 'Too many requests' }, 429, corsOrigin, isHttps);
    }
  }

  if (!hasJsonContentType(request)) {
    return jsonResponse({ error: 'Content-Type must be application/json' }, 415, corsOrigin, isHttps);
  }

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) {
    return jsonResponse({ error: parsedBody.error }, parsedBody.status, corsOrigin, isHttps);
  }

  const unsub = parseUnsubscribeBody(parsedBody.data);
  if (!unsub) {
    return jsonResponse({ error: 'Invalid unsubscribe payload' }, 400, corsOrigin, isHttps);
  }

  await deleteSubscriptionAndDecrementCount(env.DB, unsub.endpoint, unsub.auth);
  return new Response(null, { status: 204, headers: buildCorsHeaders(corsOrigin, isHttps) });
}

export async function handleFetch(
  request: Request,
  env: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  const isHttps = url.protocol === 'https:';
  const originHeader = request.headers.get('origin');
  const corsOrigin = resolveCorsOrigin(request, env);

  if (request.method === 'OPTIONS') {
    if (originHeader && !corsOrigin) {
      return new Response(null, { status: 403, headers: buildCorsHeaders(null, isHttps) });
    }
    return new Response(null, { status: 204, headers: buildCorsHeaders(corsOrigin, isHttps) });
  }

  // Reject cross-origin requests from disallowed origins on mutating endpoints.
  if (originHeader && !corsOrigin && url.pathname !== '/health') {
    return jsonResponse({ error: 'Origin not allowed' }, 403, null, isHttps);
  }

  if (url.pathname === '/health') {
    if (request.method !== 'GET') {
      return jsonResponse({ error: 'Method not allowed' }, 405, corsOrigin, isHttps);
    }
    return jsonResponse({ ok: true }, 200, corsOrigin, isHttps);
  }

  if (url.pathname === '/subscribe') {
    if (request.method !== 'POST') {
      return jsonResponse({ error: 'Method not allowed' }, 405, corsOrigin, isHttps);
    }
    return handleSubscribe(request, env, corsOrigin, isHttps, fetchImpl);
  }

  if (url.pathname === '/unsubscribe') {
    if (request.method !== 'DELETE') {
      return jsonResponse({ error: 'Method not allowed' }, 405, corsOrigin, isHttps);
    }
    return handleUnsubscribe(request, env, corsOrigin, isHttps);
  }

  return jsonResponse({ error: 'Not found' }, 404, corsOrigin, isHttps);
}

const worker: ExportedHandler<Env, PushQueueMessage> = {
  async fetch(request, env) {
    return handleFetch(request, env);
  },
  async scheduled(_controller, env) {
    await runHnDetection(env);
  },
  async queue(batch, env) {
    await Promise.allSettled(
      batch.messages.map((msg) => processPushMessage(msg, env)),
    );
  },
};

export default worker;
