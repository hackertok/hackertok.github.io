import { buildPushPayload, type PushMessage, type VapidKeys } from '@block65/webcrypto-web-push';
import type {
  DeclarativePushPayload,
  Env,
  PushQueueMessage,
  StoredSubscription,
  VerifiedStory,
} from './types';
import { decodeBase64Url, isAllowedPushEndpoint } from './validation';

const SITE_ORIGIN = 'https://hackertok.github.io';
const ICON_URL = `${SITE_ORIGIN}/icons/icon-192.png`;
const BADGE_URL = `${SITE_ORIGIN}/icons/badge-96.png`;

// 12 hours: @pushforge/builder sets VAPID JWT exp = now + ttl, and APNs/FCM
// reject exp > now + 86400 with 403 BadJwtToken on even 1s of clock skew.
export const PUSH_TTL_SECONDS = 43_200;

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

export function buildStoryPushPayload(story: VerifiedStory): DeclarativePushPayload {
  return {
    web_push: 8030,
    notification: {
      title: truncateText(story.title, MAX_TITLE_CHARS),
      body: formatStoryBody(story),
      // Absolute cross-document query URL for iOS Safari / Firefox 162+ Declarative Web Push.
      navigate: `${SITE_ORIGIN}/?item=${story.id}`,
      icon: ICON_URL,
      badge: BADGE_URL,
      tag: `hn-${story.id}`,
      // Hash route for Chromium's SW notificationclick handler (warm navigation without reload).
      data: {
        url: `${SITE_ORIGIN}/#/item/${story.id}`,
      },
    },
  };
}

export function buildWelcomePushPayload(): DeclarativePushPayload {
  return {
    web_push: 8030,
    notification: {
      title: 'Alerts enabled',
      body: "You'll be notified when HN stories reach 1,000+ points.",
      navigate: `${SITE_ORIGIN}/`,
      icon: ICON_URL,
      badge: BADGE_URL,
      tag: 'hackertok-welcome',
      data: {
        url: `${SITE_ORIGIN}/#/`,
      },
    },
  };
}

export interface PushSendResult {
  ok: boolean;
  status: number;
  expired: boolean;
  retryable: boolean;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Extracts RFC 8292 raw VAPID public/private keys from a single EC P-256 JWK
 * secret (`{ kty: 'EC', crv: 'P-256', x, y, d }`) so deployments only manage
 * one Worker secret (`VAPID_PRIVATE_KEY`).
 */
export function parseVapidJwk(privateJwkJson: string, subject: string): VapidKeys {
  const jwk = JSON.parse(privateJwkJson) as JsonWebKey;
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y || !jwk.d) {
    throw new Error('Invalid VAPID_PRIVATE_KEY JWK: expected EC P-256 private key with x, y, d');
  }
  const x = decodeBase64Url(jwk.x);
  const y = decodeBase64Url(jwk.y);
  if (x?.length !== 32 || y?.length !== 32) {
    throw new Error('Invalid VAPID_PRIVATE_KEY JWK coordinates');
  }
  const uncompressedPublicKey = new Uint8Array(65);
  uncompressedPublicKey[0] = 0x04;
  uncompressedPublicKey.set(x, 1);
  uncompressedPublicKey.set(y, 33);
  return {
    subject,
    publicKey: toBase64Url(uncompressedPublicKey),
    privateKey: jwk.d,
  };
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

  const vapid = parseVapidJwk(env.VAPID_PRIVATE_KEY, env.VAPID_SUBJECT);
  const built = await buildPushPayload(
    {
      data: payload as unknown as PushMessage['data'],
      options: {
        ttl: options.ttl ?? PUSH_TTL_SECONDS,
        urgency: 'normal',
        ...(options.topic ? { topic: options.topic } : {}),
      },
    },
    {
      endpoint: subscription.endpoint,
      expirationTime: null,
      keys: {
        p256dh: subscription.p256dh,
        auth: subscription.auth,
      },
    },
    vapid,
  );

  // redirect: 'manual' prevents any 3xx redirect from bypassing the host allowlist.
  const response = await fetchImpl(subscription.endpoint, {
    method: 'POST',
    headers: built.headers,
    body: built.body,
    redirect: 'manual',
  });

  const status = response.status;
  // Drain/cancel body to release socket promptly in Workers runtime.
  await response.body?.cancel().catch(() => { /* ignore */ });

  if (status === 200 || status === 201 || status === 202) {
    return { ok: true, status, expired: false, retryable: false };
  }
  if (status === 404 || status === 410) {
    return { ok: false, status, expired: true, retryable: false };
  }
  if (status === 429 || status >= 500) {
    return { ok: false, status, expired: false, retryable: true };
  }
  // 3xx redirects and permanent 4xx (400, 401, 403, 413, etc.): do not retry.
  return { ok: false, status, expired: false, retryable: false };
}

export async function deleteSubscriptionAndDecrementCount(
  db: D1Database,
  endpoint: string,
  auth?: string,
): Promise<boolean> {
  const result = auth === undefined
    ? await db.prepare('DELETE FROM subscriptions WHERE endpoint = ?').bind(endpoint).run()
    : await db
        .prepare('DELETE FROM subscriptions WHERE endpoint = ? AND auth = ?')
        .bind(endpoint, auth)
        .run();

  const deleted = (result.meta.changes ?? 0) > 0;
  if (deleted) {
    await db
      .prepare(
        "UPDATE meta SET value = CAST(MAX(0, CAST(value AS INTEGER) - 1) AS TEXT) WHERE key = 'subscription_count'",
      )
      .run();
  }
  return deleted;
}

export async function processPushMessage(
  msg: Message<PushQueueMessage>,
  env: Pick<Env, 'DB' | 'VAPID_PRIVATE_KEY' | 'VAPID_SUBJECT'>,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const { subscription, story } = msg.body;
  const payload = buildStoryPushPayload(story);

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
      console.warn(`Transient push error (${result.status}) for story ${story.id}; retrying`);
      msg.retry();
      return;
    }

    console.warn(`Permanent push error (${result.status}) for story ${story.id}; acknowledging`);
    msg.ack();
  } catch (err) {
    console.error(`Push send threw for story ${story.id}; retrying`, err);
    msg.retry();
  }
}
