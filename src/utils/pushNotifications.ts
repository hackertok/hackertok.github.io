import { setLocalStorageItem } from './itemCache';

export const SETTING_PUSH_ENABLED = 'setting:push-enabled';
export const SETTING_PUSH_ENDPOINT = 'setting:push-endpoint';

export interface SerializedPushSubscription {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface PushApiResult {
  ok: boolean;
  status: number;
  error?: string;
}

type WebKitNavigator = Navigator & { standalone?: boolean };
type DeclarativePushWindow = Window & { pushManager?: PushManager };

/**
 * Feature-detects an iPhone or iPad browser tab (where Web Push requires first
 * tapping Share -> Add to Home Screen). Combining `navigator.standalone === false`
 * with `maxTouchPoints > 0` and absent `Notification` avoids WebKit bug 264218
 * (`display-mode: standalone`), desktop-UA iPadOS false negatives, and macOS
 * Safari 17+ (`navigator.standalone` exposed on desktop) false positives.
 */
export function isIosNeedsInstall(): boolean {
  const nav = navigator as WebKitNavigator;
  return (
    'standalone' in nav &&
    nav.standalone === false &&
    (nav.maxTouchPoints ?? 0) > 0 &&
    !('Notification' in window)
  );
}

/**
 * Returns W3C Declarative Web Push `window.pushManager` (Safari 18.4+/18.5+
 * and Firefox 162+) synchronously when available.
 */
export function getWindowPushManager(): PushManager | null {
  return (window as DeclarativePushWindow).pushManager ?? null;
}

function encodeBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function serializePushSubscription(
  subscription: PushSubscription,
): SerializedPushSubscription | null {
  const json = typeof subscription.toJSON === 'function' ? subscription.toJSON() : undefined;
  const endpoint = json?.endpoint ?? subscription.endpoint;
  let p256dh = json?.keys?.p256dh;
  let auth = json?.keys?.auth;

  if (!p256dh && typeof subscription.getKey === 'function') {
    const raw = subscription.getKey('p256dh');
    if (raw) p256dh = encodeBase64Url(raw);
  }
  if (!auth && typeof subscription.getKey === 'function') {
    const raw = subscription.getKey('auth');
    if (raw) auth = encodeBase64Url(raw);
  }

  if (!endpoint || !p256dh || !auth) return null;
  return { endpoint, keys: { p256dh, auth } };
}

export function readStoredPushEnabled(): boolean {
  try {
    return localStorage.getItem(SETTING_PUSH_ENABLED) === '1';
  } catch {
    return false;
  }
}

export function readStoredPushEndpoint(): string | null {
  try {
    return localStorage.getItem(SETTING_PUSH_ENDPOINT);
  } catch {
    return null;
  }
}

export function writeStoredPushState(endpoint: string): void {
  setLocalStorageItem(SETTING_PUSH_ENABLED, '1');
  setLocalStorageItem(SETTING_PUSH_ENDPOINT, endpoint);
}

export function clearStoredPushState(): void {
  try {
    localStorage.removeItem(SETTING_PUSH_ENABLED);
    localStorage.removeItem(SETTING_PUSH_ENDPOINT);
  } catch { /* storage blocked — ignore */ }
}

export async function postPushSubscription(
  apiUrl: string,
  payload: SerializedPushSubscription,
): Promise<PushApiResult> {
  try {
    const response = await fetch(`${apiUrl}/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (response.ok) {
      return { ok: true, status: response.status };
    }
    let errorMessage: string | undefined;
    try {
      const data = (await response.json()) as { error?: string };
      errorMessage = data.error;
    } catch { /* non-JSON error body */ }
    return { ok: false, status: response.status, error: errorMessage };
  } catch {
    return { ok: false, status: 0, error: 'Network error while enabling alerts.' };
  }
}

export async function deletePushSubscription(
  apiUrl: string,
  endpoint: string,
  auth: string,
): Promise<boolean> {
  try {
    const response = await fetch(`${apiUrl}/unsubscribe`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint, auth }),
    });
    return response.ok || response.status === 204;
  } catch {
    return false;
  }
}
