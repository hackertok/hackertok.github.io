import { useCallback, useEffect, useRef, useState } from 'react';
import { PUSH_CONFIG, type PushConfig } from '../config/push';
import { getServiceWorkerRegistration } from '../utils/serviceWorker';
import {
  clearStoredPushState,
  deletePushSubscription,
  getWindowPushManager,
  isIosNeedsInstall,
  isPushStorageWritable,
  postPushSubscription,
  readStoredPushEndpoint,
  serializePushSubscription,
  writeStoredPushState,
} from '../utils/pushNotifications';

export type PushNotificationStatus =
  | 'disabled'
  | 'ios-needs-install'
  | 'unsupported'
  | 'denied'
  | 'pending'
  | 'unsubscribed'
  | 'subscribed';

export interface UsePushNotificationsResult {
  status: PushNotificationStatus;
  busy: boolean;
  error: string | null;
  subscribe: () => Promise<void>;
  unsubscribe: () => Promise<void>;
  clearError: () => void;
}

function getNotificationPermission(): NotificationPermission | null {
  if (typeof window === 'undefined' || !('Notification' in window)) return null;
  try {
    return Notification.permission;
  } catch {
    return null;
  }
}

function hasMatchingVapidKey(
  subscription: PushSubscription,
  expectedKey: Uint8Array,
): boolean {
  const existingKey = subscription.options?.applicationServerKey;
  if (!existingKey) return true;
  const actual = new Uint8Array(existingKey);
  if (actual.length !== expectedKey.length) return false;
  for (let i = 0; i < actual.length; i++) {
    if (actual[i] !== expectedKey[i]) return false;
  }
  return true;
}

/** Returns a synchronous terminal status, or `null` when async PushManager lookup is needed. */
function getStaticStatus(config: PushConfig | null): PushNotificationStatus | null {
  if (!config) return 'disabled';
  if (isIosNeedsInstall()) return 'ios-needs-install';
  const permission = getNotificationPermission();
  if (permission === null) return 'unsupported';
  if (permission === 'denied') return 'denied';
  if (!getWindowPushManager() && !('serviceWorker' in navigator)) return 'unsupported';
  return null;
}

export function usePushNotifications(
  config: PushConfig | null = PUSH_CONFIG,
): UsePushNotificationsResult {
  const [status, setStatus] = useState<PushNotificationStatus>(
    () => getStaticStatus(config) ?? 'pending',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pushManagerRef = useRef<PushManager | null>(
    typeof window !== 'undefined' ? getWindowPushManager() : null,
  );
  // Monotonic counter incremented on explicit subscribe()/unsubscribe() calls so
  // an in-flight mount-time resync can never overwrite a newer user opt-out.
  const mutationSeqRef = useRef(0);
  const resyncAbortRef = useRef<AbortController | null>(null);

  // Resolve PushManager (preferring window.pushManager, else shared SW helper)
  // and reconcile any rotated or dropped subscription on launch.
  useEffect(() => {
    const staticStatus = getStaticStatus(config);
    if (staticStatus !== null) {
      setStatus(staticStatus);
      return;
    }
    if (!config) return;

    let cancelled = false;
    let listeningForController = false;
    const swContainer =
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      typeof navigator.serviceWorker?.addEventListener === 'function'
        ? navigator.serviceWorker
        : null;

    const onControllerChange = () => {
      if (cancelled || pushManagerRef.current) return;
      void init();
    };

    const init = async () => {
      const startSeq = mutationSeqRef.current;
      const pm =
        getWindowPushManager() ?? (await getServiceWorkerRegistration())?.pushManager ?? null;
      if (cancelled || mutationSeqRef.current !== startSeq) return;

      pushManagerRef.current = pm;
      if (!pm) {
        setStatus('unsupported');
        // If first-visit SW install exceeded the ready timeout, recover automatically
        // once `/sw.js` finishes activating and claims this page.
        if (swContainer && !listeningForController) {
          listeningForController = true;
          swContainer.addEventListener('controllerchange', onControllerChange, { once: true });
        }
        return;
      }

      try {
        let existing = await pm.getSubscription();
        if (cancelled || mutationSeqRef.current !== startSeq) return;

        const storedEndpoint = readStoredPushEndpoint();
        const isGranted = getNotificationPermission() === 'granted';
        let rotatedStaleSubscription = false;

        // If VAPID keys were rotated, retire the old subscription so the
        // auto-resubscribe path below can replace it cleanly with the current key.
        if (existing && !hasMatchingVapidKey(existing, config.vapidPublicKey)) {
          rotatedStaleSubscription = true;
          const stale = serializePushSubscription(existing);
          if (stale) {
            await deletePushSubscription(config.apiUrl, stale.endpoint, stale.keys.auth);
          }
          await existing.unsubscribe().catch(() => { /* ignore */ });
          if (cancelled || mutationSeqRef.current !== startSeq) return;
          existing = null;
        }

        if (existing) {
          setStatus('subscribed');
          const serialized = serializePushSubscription(existing);
          if (
            serialized &&
            isGranted &&
            storedEndpoint !== serialized.endpoint &&
            isPushStorageWritable()
          ) {
            // Silently sync rotated or freshly-installed subscription with Worker.
            resyncAbortRef.current?.abort();
            const controller = new AbortController();
            resyncAbortRef.current = controller;
            try {
              const synced = await postPushSubscription(
                config.apiUrl,
                serialized,
                controller.signal,
              );
              if (
                !cancelled &&
                !controller.signal.aborted &&
                mutationSeqRef.current === startSeq
              ) {
                if (synced.ok) {
                  writeStoredPushState(serialized.endpoint);
                } else if (synced.status === 400 || synced.status === 409) {
                  // Permanent rejection (expired endpoint or key conflict): retire the
                  // dead local subscription so the UI stays accurate and stops retrying.
                  await existing.unsubscribe().catch(() => { /* ignore */ });
                  clearStoredPushState();
                  if (!cancelled && mutationSeqRef.current === startSeq) {
                    setStatus('unsubscribed');
                  }
                }
              }
            } finally {
              if (resyncAbortRef.current === controller) {
                resyncAbortRef.current = null;
              }
            }
          }
          return;
        }

        // Only auto-resubscribe when permission is already granted AND the user
        // opted in on this device (or just had an active subscription retired
        // for VAPID key rotation) without re-enabling after a manual opt-out.
        if (isGranted && (storedEndpoint !== null || rotatedStaleSubscription)) {
          try {
            const renewed = await pm.subscribe({
              userVisibleOnly: true,
              applicationServerKey: config.vapidPublicKey,
            });
            if (cancelled || mutationSeqRef.current !== startSeq) return;
            const serialized = serializePushSubscription(renewed);
            if (!serialized) {
              await renewed.unsubscribe().catch(() => { /* ignore */ });
            } else {
              const synced = await postPushSubscription(config.apiUrl, serialized);
              if (cancelled || mutationSeqRef.current !== startSeq) return;
              if (synced.ok) {
                writeStoredPushState(serialized.endpoint);
                setStatus('subscribed');
                return;
              }
              await renewed.unsubscribe().catch(() => { /* ignore */ });
              if (synced.status === 400 || synced.status === 409) {
                clearStoredPushState();
              }
            }
          } catch {
            /* non-fatal — fall through to unsubscribed */
          }
        }

        if (!cancelled && mutationSeqRef.current === startSeq) {
          setStatus('unsubscribed');
        }
      } catch {
        if (!cancelled && mutationSeqRef.current === startSeq) {
          setStatus('unsupported');
        }
      }
    };

    void init();
    return () => {
      cancelled = true;
      resyncAbortRef.current?.abort();
      resyncAbortRef.current = null;
      if (swContainer && listeningForController) {
        swContainer.removeEventListener('controllerchange', onControllerChange);
      }
    };
  }, [config]);

  const subscribe = useCallback(async () => {
    if (!config || busy) return;
    // Read PushManager synchronously inside the click handler so `pm.subscribe()`
    // is invoked before the first `await` suspension, preserving iOS/Safari user activation.
    const pm = getWindowPushManager() ?? pushManagerRef.current;
    if (!pm) {
      setStatus('unsupported');
      return;
    }

    mutationSeqRef.current += 1;
    resyncAbortRef.current?.abort();
    resyncAbortRef.current = null;
    setError(null);
    setBusy(true);

    try {
      const subscription = await pm.subscribe({
        userVisibleOnly: true,
        applicationServerKey: config.vapidPublicKey,
      });
      const serialized = serializePushSubscription(subscription);
      if (!serialized) {
        await subscription.unsubscribe().catch(() => { /* ignore */ });
        setError('Browser did not provide push encryption keys.');
        setStatus('unsubscribed');
        return;
      }

      const result = await postPushSubscription(config.apiUrl, serialized);
      if (!result.ok) {
        await subscription.unsubscribe().catch(() => { /* ignore */ });
        clearStoredPushState();
        setError(
          result.status === 503
            ? 'Alerts are currently at capacity. Try again later.'
            : result.error ?? 'Could not enable alerts. Please try again.',
        );
        setStatus('unsubscribed');
        return;
      }

      writeStoredPushState(serialized.endpoint);
      setStatus('subscribed');
    } catch {
      if (getNotificationPermission() === 'denied') {
        setStatus('denied');
        setError(null);
      } else {
        setError('Could not enable alerts. Please try again.');
      }
    } finally {
      setBusy(false);
    }
  }, [config, busy]);

  const unsubscribe = useCallback(async () => {
    if (!config || busy) return;
    const pm = getWindowPushManager() ?? pushManagerRef.current;
    mutationSeqRef.current += 1;
    resyncAbortRef.current?.abort();
    resyncAbortRef.current = null;
    setError(null);
    setBusy(true);

    try {
      const existing = pm ? await pm.getSubscription() : null;
      const serialized = existing ? serializePushSubscription(existing) : null;
      if (existing) {
        // Deactivate locally first so opt-out takes effect immediately even if
        // the tab closes mid-request, and a local failure never wipes D1/storage
        // while leaving an active browser subscription behind.
        await existing.unsubscribe();
      }
      clearStoredPushState();
      if (serialized) {
        await deletePushSubscription(
          config.apiUrl,
          serialized.endpoint,
          serialized.keys.auth,
        );
      }
      setStatus('unsubscribed');
    } catch {
      setError('Could not disable alerts. Please try again.');
    } finally {
      setBusy(false);
    }
  }, [config, busy]);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  return { status, busy, error, subscribe, unsubscribe, clearError };
}
