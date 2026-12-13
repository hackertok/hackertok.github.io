import { useCallback, useEffect, useRef, useState } from 'react';
import { PUSH_CONFIG, type PushConfig } from '../config/push';
import { getServiceWorkerRegistration } from '../utils/serviceWorker';
import {
  clearStoredPushState,
  deletePushSubscription,
  getWindowPushManager,
  isIosNeedsInstall,
  postPushSubscription,
  readStoredPushEnabled,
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
}

function getNotificationPermission(): NotificationPermission | null {
  if (typeof window === 'undefined' || !('Notification' in window)) return null;
  try {
    return Notification.permission;
  } catch {
    return null;
  }
}

function getInitialStatus(config: PushConfig | null): PushNotificationStatus {
  if (!config) return 'disabled';
  if (isIosNeedsInstall()) return 'ios-needs-install';
  const permission = getNotificationPermission();
  if (permission === null) return 'unsupported';
  if (permission === 'denied') return 'denied';
  if (!getWindowPushManager() && !('serviceWorker' in navigator)) {
    return 'unsupported';
  }
  return 'pending';
}

export function usePushNotifications(
  config: PushConfig | null = PUSH_CONFIG,
): UsePushNotificationsResult {
  const [status, setStatus] = useState<PushNotificationStatus>(() => getInitialStatus(config));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pushManagerRef = useRef<PushManager | null>(
    typeof window !== 'undefined' ? getWindowPushManager() : null,
  );
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Resolve PushManager (preferring window.pushManager, else shared SW helper)
  // and reconcile any existing or dropped subscription on launch.
  useEffect(() => {
    if (!config) {
      setStatus('disabled');
      return;
    }
    if (isIosNeedsInstall()) {
      setStatus('ios-needs-install');
      return;
    }
    const permission = getNotificationPermission();
    if (permission === null) {
      setStatus('unsupported');
      return;
    }
    if (permission === 'denied') {
      setStatus('denied');
      return;
    }

    let cancelled = false;

    const init = async () => {
      let pm = getWindowPushManager();
      if (!pm) {
        const reg = await getServiceWorkerRegistration();
        pm = reg?.pushManager ?? null;
      }
      if (cancelled) return;

      pushManagerRef.current = pm;
      if (!pm) {
        setStatus('unsupported');
        return;
      }

      try {
        const existing = await pm.getSubscription();
        if (cancelled) return;

        if (existing) {
          setStatus('subscribed');
          const serialized = serializePushSubscription(existing);
          if (
            serialized &&
            getNotificationPermission() === 'granted' &&
            readStoredPushEndpoint() !== serialized.endpoint
          ) {
            // Silently sync rotated or freshly-installed subscription with Worker.
            const synced = await postPushSubscription(config.apiUrl, serialized);
            if (!cancelled && synced.ok) {
              writeStoredPushState(serialized.endpoint);
            }
          }
          return;
        }

        // Only auto-resubscribe when permission is already granted AND the user
        // explicitly opted in on this device (browsers keep permission 'granted'
        // after subscription.unsubscribe()).
        if (getNotificationPermission() === 'granted' && readStoredPushEnabled()) {
          try {
            const renewed = await pm.subscribe({
              userVisibleOnly: true,
              applicationServerKey: config.vapidPublicKey,
            });
            const serialized = serializePushSubscription(renewed);
            if (serialized) {
              const synced = await postPushSubscription(config.apiUrl, serialized);
              if (cancelled) return;
              if (synced.ok) {
                writeStoredPushState(serialized.endpoint);
                setStatus('subscribed');
                return;
              }
              await renewed.unsubscribe().catch(() => { /* ignore */ });
            }
          } catch {
            /* non-fatal — fall through to unsubscribed */
          }
        }

        if (!cancelled) {
          setStatus('unsubscribed');
        }
      } catch {
        if (!cancelled) {
          setStatus('unsupported');
        }
      }
    };

    void init();
    return () => {
      cancelled = true;
    };
  }, [config]);

  const subscribe = useCallback(async () => {
    if (!config || busy) return;
    // Read PushManager synchronously inside the click handler so `subscribe()`
    // runs before any `await`, preserving iOS/Safari transient user activation.
    const pm = getWindowPushManager() ?? pushManagerRef.current;
    if (!pm) {
      setStatus('unsupported');
      return;
    }

    setError(null);
    setBusy(true);

    let subPromise: Promise<PushSubscription>;
    try {
      subPromise = pm.subscribe({
        userVisibleOnly: true,
        applicationServerKey: config.vapidPublicKey,
      });
    } catch (err) {
      if (mountedRef.current) {
        setBusy(false);
        if (getNotificationPermission() === 'denied') {
          setStatus('denied');
        } else {
          setError(err instanceof Error ? err.message : 'Unable to enable alerts.');
        }
      }
      return;
    }

    try {
      const subscription = await subPromise;
      const serialized = serializePushSubscription(subscription);
      if (!serialized) {
        await subscription.unsubscribe().catch(() => { /* ignore */ });
        if (mountedRef.current) {
          setError('Browser did not provide push encryption keys.');
          setStatus('unsubscribed');
        }
        return;
      }

      const result = await postPushSubscription(config.apiUrl, serialized);
      if (!result.ok) {
        await subscription.unsubscribe().catch(() => { /* ignore */ });
        clearStoredPushState();
        if (mountedRef.current) {
          setError(
            result.status === 503
              ? 'Alerts are currently at capacity. Try again later.'
              : result.error ?? 'Could not enable alerts. Please try again.',
          );
          setStatus('unsubscribed');
        }
        return;
      }

      writeStoredPushState(serialized.endpoint);
      if (mountedRef.current) {
        setStatus('subscribed');
      }
    } catch {
      if (mountedRef.current) {
        if (getNotificationPermission() === 'denied') {
          setStatus('denied');
          setError(null);
        } else {
          setError('Could not enable alerts. Please try again.');
        }
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }, [config, busy]);

  const unsubscribe = useCallback(async () => {
    if (!config || busy) return;
    const pm = getWindowPushManager() ?? pushManagerRef.current;
    setError(null);
    setBusy(true);
    // Clear opt-in flag unconditionally so launch reconciliation never
    // silently re-enables alerts after a manual opt-out.
    clearStoredPushState();

    try {
      const existing = pm ? await pm.getSubscription() : null;
      if (existing) {
        const serialized = serializePushSubscription(existing);
        if (serialized) {
          await deletePushSubscription(
            config.apiUrl,
            serialized.endpoint,
            serialized.keys.auth,
          );
        }
        await existing.unsubscribe();
      }
      if (mountedRef.current) {
        setStatus('unsubscribed');
      }
    } catch {
      if (mountedRef.current) {
        setError('Could not disable alerts. Please try again.');
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }, [config, busy]);

  return { status, busy, error, subscribe, unsubscribe };
}
