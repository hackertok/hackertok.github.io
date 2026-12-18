import {
  encryptNotification,
  vapidHeaders,
  type PushSubscription,
  type VapidKeys,
} from '@block65/webcrypto-web-push';
import type {
  DeclarativePushPayload,
  Env,
  PushQueueMessage,
  QueuedStoryNotification,
  StoredSubscription,
  VerifiedStory,
} from './types';
import {
  decodeBase64Url,
  encodeBase64Url,
  isAllowedPushEndpoint,
  isValidDnsHostname,
} from './validation';

export const DEFAULT_SITE_ORIGIN = 'https://hackertok.github.io';

// 12 hours: matches the 12h VAPID JWT exp used by @block65/webcrypto-web-push
// and stays safely below APNs/FCM's 24h ceiling even with clock skew.
export const PUSH_TTL_SECONDS = 43_200;
export const PUSH_FETCH_TIMEOUT_MS = 10_000;
// Apple Web Push docs recommend not refreshing VAPID JWTs more frequently than
// once per hour; @block65/webcrypto-web-push mints 12h JWTs, leaving 11h headroom.
export const VAPID_JWT_CACHE_TTL_MS = 60 * 60 * 1000;

const MAX_VAPID_JWT_CACHE_ENTRIES = 64;
const textEncoder = new TextEncoder();

const MAX_ERROR_BODY_BYTES = 512;
const MAX_ERROR_LOG_CHARS = 200;
const MAX_APNS_ID_CHARS = 64;
const MIN_RETRY_DELAY_SECONDS = 5;
const MAX_RETRY_DELAY_SECONDS = 300;
const BASE_RETRY_DELAY_SECONDS = 30;

export class VapidConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VapidConfigError';
  }
}

export function resolveSiteOrigin(allowedOrigin?: string): string {
  if (!allowedOrigin) return DEFAULT_SITE_ORIGIN;
  try {
    const parsed = new URL(allowedOrigin);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      !isValidDnsHostname(parsed.hostname.toLowerCase())
    ) {
      return DEFAULT_SITE_ORIGIN;
    }
    return parsed.origin;
  } catch {
    return DEFAULT_SITE_ORIGIN;
  }
}

const MAX_TITLE_CHARS = 180;
const MAX_BODY_CHARS = 200;

const DOMAINS_WITH_PATH = new Set([
  'github.com',
  'gitlab.com',
  'bitbucket.org',
  'codeberg.org',
]);

export function truncateText(text: string, maxChars: number): string {
  const chars = Array.from(text.trim());
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`;
}

export function formatHostname(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    let host = parsed.hostname.replace(/^www\./, '');
    const pathParts = parsed.pathname.split('/').filter(Boolean);
    if (DOMAINS_WITH_PATH.has(host) && pathParts.length > 0) {
      host = `${host}/${pathParts[0]}`;
    }
    return host;
  } catch {
    return null;
  }
}

export function formatStoryBody(story: VerifiedStory): string {
  const scoreText = `${story.score.toLocaleString('en-US')} pts`;
  const host = formatHostname(story.url);
  if (host) {
    return truncateText(`${scoreText} · ${host}`, MAX_BODY_CHARS);
  }
  const commentLabel = story.commentCount === 1 ? '1 comment' : `${story.commentCount.toLocaleString('en-US')} comments`;
  return truncateText(`${scoreText} · ${commentLabel}`, MAX_BODY_CHARS);
}

export function formatStoryNotification(story: VerifiedStory): QueuedStoryNotification {
  return {
    id: story.id,
    title: truncateText(story.title, MAX_TITLE_CHARS),
    body: formatStoryBody(story),
  };
}

export function buildStoryPushPayload(
  story: QueuedStoryNotification,
  siteOrigin = DEFAULT_SITE_ORIGIN,
): DeclarativePushPayload {
  return {
    web_push: 8030,
    notification: {
      title: story.title,
      body: story.body,
      // Absolute cross-document query URL for iOS Safari / Firefox 162+ Declarative Web Push.
      navigate: `${siteOrigin}/?item=${story.id}`,
      icon: `${siteOrigin}/icons/icon-192.png`,
      badge: `${siteOrigin}/icons/badge-96.png`,
      tag: `hn-${story.id}`,
      // Hash route for Chromium's SW notificationclick handler.
      data: {
        url: `${siteOrigin}/#/item/${story.id}`,
      },
    },
  };
}

export function buildWelcomePushPayload(
  siteOrigin = DEFAULT_SITE_ORIGIN,
): DeclarativePushPayload {
  return {
    web_push: 8030,
    notification: {
      title: 'Alerts enabled',
      body: "You'll be notified when HN stories reach 1,000+ points.",
      navigate: `${siteOrigin}/`,
      icon: `${siteOrigin}/icons/icon-192.png`,
      badge: `${siteOrigin}/icons/badge-96.png`,
      tag: 'hackertok-welcome',
      data: {
        url: `${siteOrigin}/#/`,
      },
    },
  };
}

export interface PushSendResult {
  ok: boolean;
  status: number;
  expired: boolean;
  retryable: boolean;
  apnsId?: string;
  errorDetail?: string;
  retryAfterSeconds?: number;
}

export function formatPushFailureLog(result: PushSendResult): string {
  const parts = [`status=${result.status}`];
  if (result.apnsId) parts.push(`apns-id=${result.apnsId}`);
  if (result.errorDetail) parts.push(`body=${result.errorDetail}`);
  return parts.join(' ');
}

export function parseRetryAfterSeconds(
  header: string | null,
  nowMs = Date.now(),
): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Math.min(MAX_RETRY_DELAY_SECONDS, Math.max(MIN_RETRY_DELAY_SECONDS, seconds));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const seconds = Math.ceil((dateMs - nowMs) / 1000);
    if (seconds > 0) {
      return Math.min(MAX_RETRY_DELAY_SECONDS, Math.max(MIN_RETRY_DELAY_SECONDS, seconds));
    }
  }
  return undefined;
}

export function computeRetryDelaySeconds(
  attempts: number,
  retryAfterSeconds?: number,
): number {
  if (retryAfterSeconds !== undefined) return retryAfterSeconds;
  return Math.min(
    MAX_RETRY_DELAY_SECONDS,
    BASE_RETRY_DELAY_SECONDS * 2 ** Math.max(0, attempts - 1),
  );
}

async function readBoundedErrorSnippet(response: Response): Promise<string | undefined> {
  if (!response.body) return undefined;
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (total < MAX_ERROR_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      const remaining = MAX_ERROR_BODY_BYTES - total;
      chunks.push(chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk);
      total += Math.min(chunk.byteLength, remaining);
    }
  } catch {
    return undefined;
  } finally {
    await reader.cancel().catch(() => { /* ignore */ });
  }

  if (total === 0) return undefined;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const normalized = new TextDecoder('utf-8')
    .decode(merged)
    .replace(/\s+/g, ' ')
    .trim();
  return normalized ? normalized.slice(0, MAX_ERROR_LOG_CHARS) : undefined;
}

function sanitizeHeaderToken(value: string | null): string | undefined {
  if (!value) return undefined;
  let cleaned = '';
  for (let i = 0; i < value.length && cleaned.length < MAX_APNS_ID_CHARS; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0x21 && code <= 0x7e) {
      cleaned += value[i];
    }
  }
  return cleaned || undefined;
}

export function formatErrorNameForLog(err: unknown): string {
  return err instanceof Error && err.name ? err.name : 'UnknownError';
}

interface ParsedVapidConfig {
  vapid: VapidKeys;
  jwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string; d: string };
}

function parseVapidConfig(privateJwkJson: string, subject: string): ParsedVapidConfig {
  const trimmedSubject = typeof subject === 'string' ? subject.trim() : '';
  if (!trimmedSubject) {
    throw new VapidConfigError('Missing VAPID_SUBJECT configuration');
  }
  let parsedSubject: URL;
  try {
    parsedSubject = new URL(trimmedSubject);
  } catch {
    throw new VapidConfigError('Invalid VAPID_SUBJECT: expected https:// or mailto: URI');
  }
  if (parsedSubject.protocol !== 'https:' && parsedSubject.protocol !== 'mailto:') {
    throw new VapidConfigError('Invalid VAPID_SUBJECT: must use https: or mailto: scheme');
  }

  if (!privateJwkJson || typeof privateJwkJson !== 'string') {
    throw new VapidConfigError('Missing VAPID_PRIVATE_KEY secret');
  }
  let jwk: JsonWebKey;
  try {
    jwk = JSON.parse(privateJwkJson) as JsonWebKey;
  } catch {
    throw new VapidConfigError('Invalid VAPID_PRIVATE_KEY JWK: malformed JSON');
  }
  if (!jwk || typeof jwk !== 'object' || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y || !jwk.d) {
    throw new VapidConfigError('Invalid VAPID_PRIVATE_KEY JWK: expected EC P-256 private key with x, y, d');
  }
  const x = decodeBase64Url(jwk.x);
  const y = decodeBase64Url(jwk.y);
  const d = decodeBase64Url(jwk.d);
  if (x?.length !== 32 || y?.length !== 32 || d?.length !== 32) {
    throw new VapidConfigError('Invalid VAPID_PRIVATE_KEY JWK coordinates');
  }
  const uncompressedPublicKey = new Uint8Array(65);
  uncompressedPublicKey[0] = 0x04;
  uncompressedPublicKey.set(x, 1);
  uncompressedPublicKey.set(y, 33);
  return {
    vapid: {
      subject: trimmedSubject,
      publicKey: encodeBase64Url(uncompressedPublicKey),
      privateKey: jwk.d,
    },
    jwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d },
  };
}

/**
 * Extracts RFC 8292 raw VAPID public/private keys from a single EC P-256 JWK
 * secret (`{ kty: 'EC', crv: 'P-256', x, y, d }`) so deployments only manage
 * one Worker secret (`VAPID_PRIVATE_KEY`).
 */
export function parseVapidJwk(privateJwkJson: string, subject: string): VapidKeys {
  return parseVapidConfig(privateJwkJson, subject).vapid;
}

interface CachedVapidJwt {
  authorization: string;
  createdAtMs: number;
  expiresAtMs: number;
}

interface CachedVapidState {
  privateJwkJson: string;
  subject: string;
  vapid: VapidKeys;
  jwtByOrigin: Map<string, CachedVapidJwt>;
}

let cachedValidatedVapid: CachedVapidState | null = null;

async function getValidatedVapidState(
  privateJwkJson: string,
  subject: string,
): Promise<CachedVapidState> {
  if (
    cachedValidatedVapid?.privateJwkJson === privateJwkJson &&
    cachedValidatedVapid.subject === subject
  ) {
    return cachedValidatedVapid;
  }

  const { vapid, jwk } = parseVapidConfig(privateJwkJson, subject);
  try {
    await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    );
  } catch {
    throw new VapidConfigError('Invalid VAPID_PRIVATE_KEY JWK: ECDSA P-256 import failed');
  }

  cachedValidatedVapid = {
    privateJwkJson,
    subject,
    vapid,
    jwtByOrigin: new Map(),
  };
  return cachedValidatedVapid;
}

async function getCachedVapidAuthorization(
  state: CachedVapidState,
  subscription: PushSubscription,
): Promise<string> {
  const origin = new URL(subscription.endpoint).origin;
  const nowMs = Date.now();
  const cached = state.jwtByOrigin.get(origin);
  if (cached && nowMs >= cached.createdAtMs && nowMs < cached.expiresAtMs) {
    return cached.authorization;
  }
  if (cached) {
    state.jwtByOrigin.delete(origin);
  }

  const { headers } = await vapidHeaders(subscription, state.vapid);
  const mintedAtMs = Date.now();
  if (state.jwtByOrigin.size >= MAX_VAPID_JWT_CACHE_ENTRIES) {
    const oldestOrigin = state.jwtByOrigin.keys().next().value;
    if (oldestOrigin !== undefined) {
      state.jwtByOrigin.delete(oldestOrigin);
    }
  }
  state.jwtByOrigin.set(origin, {
    authorization: headers.authorization,
    createdAtMs: mintedAtMs,
    expiresAtMs: mintedAtMs + VAPID_JWT_CACHE_TTL_MS,
  });
  return headers.authorization;
}

export async function sendDeclarativePush(
  subscription: StoredSubscription,
  payload: DeclarativePushPayload,
  env: Pick<Env, 'VAPID_PRIVATE_KEY' | 'VAPID_SUBJECT'>,
  options: { topic?: string; ttl?: number } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<PushSendResult> {
  if (!isAllowedPushEndpoint(subscription.endpoint)) {
    return { ok: false, status: 400, expired: true, retryable: false };
  }

  const vapidState = await getValidatedVapidState(env.VAPID_PRIVATE_KEY, env.VAPID_SUBJECT);

  const pushSubscription: PushSubscription = {
    endpoint: subscription.endpoint,
    expirationTime: null,
    keys: {
      p256dh: subscription.p256dh,
      auth: subscription.auth,
    },
  };

  const [authorization, body] = await Promise.all([
    getCachedVapidAuthorization(vapidState, pushSubscription),
    encryptNotification(pushSubscription, textEncoder.encode(JSON.stringify(payload))),
  ]);

  const headers: Record<string, string> = {
    authorization,
    ttl: String(options.ttl ?? PUSH_TTL_SECONDS),
    urgency: 'normal',
    ...(options.topic ? { topic: options.topic } : {}),
    'content-encoding': 'aes128gcm',
    'content-length': String(body.byteLength),
    'content-type': 'application/octet-stream',
  };

  // redirect: 'manual' prevents any 3xx redirect from bypassing the host allowlist.
  const response = await fetchImpl(subscription.endpoint, {
    method: 'POST',
    headers,
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS),
  });

  const status = response.status;
  if (status === 200 || status === 201 || status === 202) {
    // Drain/cancel body to release socket promptly in Workers runtime.
    await response.body?.cancel().catch(() => { /* ignore */ });
    return { ok: true, status, expired: false, retryable: false };
  }

  const apnsId = sanitizeHeaderToken(response.headers.get('apns-id'));
  const retryAfterSeconds =
    status === 429 || status === 503
      ? parseRetryAfterSeconds(response.headers.get('retry-after'))
      : undefined;
  const errorDetail = await readBoundedErrorSnippet(response);

  if (status === 404 || status === 410) {
    return { ok: false, status, expired: true, retryable: false, apnsId, errorDetail };
  }
  if (status === 429 || status >= 500) {
    return {
      ok: false,
      status,
      expired: false,
      retryable: true,
      apnsId,
      errorDetail,
      retryAfterSeconds,
    };
  }
  // 3xx redirects and permanent 4xx (400, 401, 403, 413, etc.): do not retry.
  return { ok: false, status, expired: false, retryable: false, apnsId, errorDetail };
}

export async function deleteSubscriptionAndDecrementCount(
  db: D1Database,
  endpoint: string,
  auth?: string,
): Promise<boolean> {
  const deleteStmt = auth === undefined
    ? db.prepare('DELETE FROM subscriptions WHERE endpoint = ?').bind(endpoint)
    : db
        .prepare('DELETE FROM subscriptions WHERE endpoint = ? AND auth = ?')
        .bind(endpoint, auth);

  const [result] = await db.batch([
    deleteStmt,
    db.prepare(
      "UPDATE meta SET value = CAST(MAX(0, CAST(value AS INTEGER) - 1) AS TEXT) WHERE key = 'subscription_count' AND changes() > 0",
    ),
  ]);

  return (result.meta.changes ?? 0) > 0;
}

export async function processPushMessage(
  msg: Message<PushQueueMessage>,
  env: Pick<Env, 'DB' | 'VAPID_PRIVATE_KEY' | 'VAPID_SUBJECT' | 'ALLOWED_ORIGIN'>,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const { subscription, story } = msg.body;
  const payload = buildStoryPushPayload(story, resolveSiteOrigin(env.ALLOWED_ORIGIN));

  try {
    const result = await sendDeclarativePush(
      subscription,
      payload,
      env,
      { topic: `hn-${story.id}` },
      fetchImpl,
    );

    if (result.ok) {
      msg.ack();
      return;
    }

    if (result.expired) {
      await deleteSubscriptionAndDecrementCount(env.DB, subscription.endpoint);
      msg.ack();
      return;
    }

    if (result.retryable) {
      const delaySeconds = computeRetryDelaySeconds(msg.attempts, result.retryAfterSeconds);
      console.warn(
        `Transient push error (${formatPushFailureLog(result)}) for story ${story.id}; retrying in ${delaySeconds}s`,
      );
      msg.retry({ delaySeconds });
      return;
    }

    console.warn(
      `Permanent push error (${formatPushFailureLog(result)}) for story ${story.id}; acknowledging`,
    );
    msg.ack();
  } catch (err) {
    if (err instanceof VapidConfigError) {
      console.error(`VAPID misconfiguration while delivering story ${story.id}: ${err.message}`);
      msg.ack();
      return;
    }
    const delaySeconds = computeRetryDelaySeconds(msg.attempts);
    console.error(
      `Push send threw (${formatErrorNameForLog(err)}) for story ${story.id}; retrying in ${delaySeconds}s`,
    );
    msg.retry({ delaySeconds });
  }
}
