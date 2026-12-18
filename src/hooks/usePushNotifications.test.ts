import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { usePushNotifications } from './usePushNotifications';
import type { PushConfig } from '../config/push';
import { SETTING_PUSH_ENDPOINT } from '../utils/pushNotifications';

vi.mock('../utils/serviceWorker', () => ({
  getServiceWorkerRegistration: vi.fn(),
}));

import { getServiceWorkerRegistration } from '../utils/serviceWorker';

function makeConfig(): PushConfig {
  const key = new Uint8Array(new ArrayBuffer(65));
  key[0] = 0x04;
  return {
    apiUrl: 'https://push.hackertok.test',
    vapidPublicKey: key,
  };
}

function makeFakeSubscription(endpoint = 'https://fcm.googleapis.com/fcm/send/sub-1') {
  const unsubscribe = vi.fn().mockResolvedValue(true);
  const sub = {
    endpoint,
    toJSON: () => ({ endpoint, keys: { p256dh: 'p256-key', auth: 'auth-key' } }),
    unsubscribe,
  } as unknown as PushSubscription;
  return { sub, unsubscribe };
}

describe('usePushNotifications', () => {
  const origNotification = window.Notification;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    delete (window as Window & { pushManager?: PushManager }).pushManager;
    Object.defineProperty(window, 'Notification', {
      value: { permission: 'default' as NotificationPermission },
      configurable: true,
      writable: true,
    });
    globalThis.fetch = vi.fn();
  });

  afterEach(() => {
    Object.defineProperty(window, 'Notification', {
      value: origNotification,
      configurable: true,
      writable: true,
    });
    globalThis.fetch = origFetch;
    delete (window as Window & { pushManager?: PushManager }).pushManager;
  });

  it('returns disabled when config is null', () => {
    const { result } = renderHook(() => usePushNotifications(null));
    expect(result.current.status).toBe('disabled');
  });

  it('transitions to unsupported when SW registration resolves null and window.pushManager is absent', async () => {
    const config = makeConfig();
    vi.mocked(getServiceWorkerRegistration).mockResolvedValue(null);
    const { result } = renderHook(() => usePushNotifications(config));
    await waitFor(() => expect(result.current.status).toBe('unsupported'));
  });

  it('subscribes synchronously via window.pushManager, posts to API, and unsubscribes cleanly', async () => {
    const config = makeConfig();
    const { sub, unsubscribe } = makeFakeSubscription();
    const pm = {
      getSubscription: vi.fn().mockResolvedValueOnce(null).mockResolvedValue(sub),
      subscribe: vi.fn().mockResolvedValue(sub),
    } as unknown as PushManager;
    (window as Window & { pushManager?: PushManager }).pushManager = pm;

    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const { result } = renderHook(() => usePushNotifications(config));
    await waitFor(() => expect(result.current.status).toBe('unsubscribed'));

    await act(async () => {
      await result.current.subscribe();
    });

    expect(pm.subscribe).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('subscribed');
    expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBe(sub.endpoint);

    await act(async () => {
      await result.current.unsubscribe();
    });

    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('unsubscribed');
    expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBeNull();
  });

  it('rolls back local browser subscription if Worker rejects POST /subscribe', async () => {
    const config = makeConfig();
    const { sub, unsubscribe } = makeFakeSubscription();
    const pm = {
      getSubscription: vi.fn().mockResolvedValue(null),
      subscribe: vi.fn().mockResolvedValue(sub),
    } as unknown as PushManager;
    (window as Window & { pushManager?: PushManager }).pushManager = pm;

    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Verification failed' }), { status: 400 }),
    );

    const { result } = renderHook(() => usePushNotifications(config));
    await waitFor(() => expect(result.current.status).toBe('unsubscribed'));

    await act(async () => {
      await result.current.subscribe();
    });

    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('unsubscribed');
    expect(result.current.error).toBe('Verification failed');
    expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBeNull();
  });

  it('does NOT auto-resubscribe when permission is granted but user opted out (no stored endpoint)', async () => {
    const config = makeConfig();
    Object.defineProperty(window, 'Notification', {
      value: { permission: 'granted' as NotificationPermission },
      configurable: true,
      writable: true,
    });
    const pm = {
      getSubscription: vi.fn().mockResolvedValue(null),
      subscribe: vi.fn(),
    } as unknown as PushManager;
    (window as Window & { pushManager?: PushManager }).pushManager = pm;

    const { result } = renderHook(() => usePushNotifications(config));
    await waitFor(() => expect(result.current.status).toBe('unsubscribed'));
    expect(pm.subscribe).not.toHaveBeenCalled();
  });

  it('auto-resubscribes on launch when permission is granted AND a prior endpoint is stored', async () => {
    const config = makeConfig();
    Object.defineProperty(window, 'Notification', {
      value: { permission: 'granted' as NotificationPermission },
      configurable: true,
      writable: true,
    });
    localStorage.setItem(SETTING_PUSH_ENDPOINT, 'https://fcm.googleapis.com/fcm/send/prior');

    const { sub } = makeFakeSubscription('https://fcm.googleapis.com/fcm/send/renewed');
    const pm = {
      getSubscription: vi.fn().mockResolvedValue(null),
      subscribe: vi.fn().mockResolvedValue(sub),
    } as unknown as PushManager;
    (window as Window & { pushManager?: PushManager }).pushManager = pm;
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), { status: 201 }),
    );

    const { result } = renderHook(() => usePushNotifications(config));
    await waitFor(() => expect(result.current.status).toBe('subscribed'));
    expect(pm.subscribe).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBe(sub.endpoint);
  });

  it('reconciles rotated endpoint silently on mount when permission is granted', async () => {
    const config = makeConfig();
    Object.defineProperty(window, 'Notification', {
      value: { permission: 'granted' as NotificationPermission },
      configurable: true,
      writable: true,
    });
    localStorage.setItem(SETTING_PUSH_ENDPOINT, 'https://fcm.googleapis.com/fcm/send/old');

    const { sub } = makeFakeSubscription('https://fcm.googleapis.com/fcm/send/rotated');
    const pm = {
      getSubscription: vi.fn().mockResolvedValue(sub),
      subscribe: vi.fn(),
    } as unknown as PushManager;
    (window as Window & { pushManager?: PushManager }).pushManager = pm;
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );

    const { result } = renderHook(() => usePushNotifications(config));
    await waitFor(() => expect(result.current.status).toBe('subscribed'));
    await waitFor(() =>
      expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBe(
        'https://fcm.googleapis.com/fcm/send/rotated',
      ),
    );
  });

  it('skips background POST /subscribe on mount when localStorage is blocked', async () => {
    const config = makeConfig();
    Object.defineProperty(window, 'Notification', {
      value: { permission: 'granted' as NotificationPermission },
      configurable: true,
      writable: true,
    });
    const origLocalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      get() {
        throw new DOMException('Blocked', 'SecurityError');
      },
      configurable: true,
    });

    try {
      const { sub } = makeFakeSubscription('https://fcm.googleapis.com/fcm/send/blocked-storage');
      const pm = {
        getSubscription: vi.fn().mockResolvedValue(sub),
        subscribe: vi.fn(),
      } as unknown as PushManager;
      (window as Window & { pushManager?: PushManager }).pushManager = pm;

      const { result } = renderHook(() => usePushNotifications(config));
      await waitFor(() => expect(result.current.status).toBe('subscribed'));
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        value: origLocalStorage,
        writable: true,
        configurable: true,
      });
    }
  });

  it('recovers automatically on controllerchange after an initial null SW lookup', async () => {
    const config = makeConfig();
    const { sub } = makeFakeSubscription('https://fcm.googleapis.com/fcm/send/after-activate');
    const swPushManager = {
      getSubscription: vi.fn().mockResolvedValue(sub),
      subscribe: vi.fn(),
    } as unknown as PushManager;

    vi.mocked(getServiceWorkerRegistration)
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ pushManager: swPushManager } as unknown as ServiceWorkerRegistration);

    const listeners = new Set<() => void>();
    const origSwDescriptor = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        addEventListener: vi.fn((event: string, cb: () => void) => {
          if (event === 'controllerchange') listeners.add(cb);
        }),
        removeEventListener: vi.fn((event: string, cb: () => void) => {
          if (event === 'controllerchange') listeners.delete(cb);
        }),
      },
      configurable: true,
    });

    try {
      const { result } = renderHook(() => usePushNotifications(config));
      await waitFor(() => expect(result.current.status).toBe('unsupported'));
      expect(listeners.size).toBe(1);

      act(() => {
        for (const cb of [...listeners]) cb();
      });

      await waitFor(() => expect(result.current.status).toBe('subscribed'));
    } finally {
      if (origSwDescriptor) {
        Object.defineProperty(navigator, 'serviceWorker', origSwDescriptor);
      } else {
        delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
      }
    }
  });

  it('retires and re-subscribes when existing subscription VAPID key does not match config', async () => {
    const config = makeConfig();
    Object.defineProperty(window, 'Notification', {
      value: { permission: 'granted' as NotificationPermission },
      configurable: true,
      writable: true,
    });
    localStorage.setItem(SETTING_PUSH_ENDPOINT, 'https://fcm.googleapis.com/fcm/send/old-vapid');

    const differentKey = new Uint8Array(new ArrayBuffer(65));
    differentKey[0] = 0x04;
    differentKey[1] = 0x99;

    const oldUnsubscribe = vi.fn().mockResolvedValue(true);
    const staleSub = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/old-vapid',
      options: { applicationServerKey: differentKey.buffer },
      toJSON: () => ({
        endpoint: 'https://fcm.googleapis.com/fcm/send/old-vapid',
        keys: { p256dh: 'old-p256', auth: 'old-auth' },
      }),
      unsubscribe: oldUnsubscribe,
    } as unknown as PushSubscription;

    const { sub: freshSub } = makeFakeSubscription('https://fcm.googleapis.com/fcm/send/new-vapid');
    const pm = {
      getSubscription: vi.fn().mockResolvedValue(staleSub),
      subscribe: vi.fn().mockResolvedValue(freshSub),
    } as unknown as PushManager;
    (window as Window & { pushManager?: PushManager }).pushManager = pm;

    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 201 }));

    const { result } = renderHook(() => usePushNotifications(config));
    await waitFor(() => expect(result.current.status).toBe('subscribed'));

    expect(oldUnsubscribe).toHaveBeenCalledTimes(1);
    expect(pm.subscribe).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBe(freshSub.endpoint);
  });

  it('re-subscribes after VAPID key rotation even when localStorage was cleared', async () => {
    const config = makeConfig();
    Object.defineProperty(window, 'Notification', {
      value: { permission: 'granted' as NotificationPermission },
      configurable: true,
      writable: true,
    });
    // localStorage is intentionally empty (no SETTING_PUSH_ENDPOINT).
    expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBeNull();

    const differentKey = new Uint8Array(new ArrayBuffer(65));
    differentKey[0] = 0x04;
    differentKey[1] = 0x77;

    const oldUnsubscribe = vi.fn().mockResolvedValue(true);
    const staleSub = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/old-vapid-no-storage',
      options: { applicationServerKey: differentKey.buffer },
      toJSON: () => ({
        endpoint: 'https://fcm.googleapis.com/fcm/send/old-vapid-no-storage',
        keys: { p256dh: 'old-p256', auth: 'old-auth' },
      }),
      unsubscribe: oldUnsubscribe,
    } as unknown as PushSubscription;

    const { sub: freshSub } = makeFakeSubscription('https://fcm.googleapis.com/fcm/send/renewed-after-rotate');
    const pm = {
      getSubscription: vi.fn().mockResolvedValue(staleSub),
      subscribe: vi.fn().mockResolvedValue(freshSub),
    } as unknown as PushManager;
    (window as Window & { pushManager?: PushManager }).pushManager = pm;

    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 201 }));

    const { result } = renderHook(() => usePushNotifications(config));
    await waitFor(() => expect(result.current.status).toBe('subscribed'));

    expect(oldUnsubscribe).toHaveBeenCalledTimes(1);
    expect(pm.subscribe).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBe(freshSub.endpoint);
  });

  it('aborts and ignores in-flight mount resync when user unsubscribes so opt-out is never overwritten', async () => {
    const config = makeConfig();
    Object.defineProperty(window, 'Notification', {
      value: { permission: 'granted' as NotificationPermission },
      configurable: true,
      writable: true,
    });
    localStorage.setItem(SETTING_PUSH_ENDPOINT, 'https://fcm.googleapis.com/fcm/send/prior');

    const { sub } = makeFakeSubscription('https://fcm.googleapis.com/fcm/send/rotated-in-flight');
    const pm = {
      getSubscription: vi.fn().mockResolvedValue(sub),
      subscribe: vi.fn(),
    } as unknown as PushManager;
    (window as Window & { pushManager?: PushManager }).pushManager = pm;

    let resolveResync!: (res: Response) => void;
    let resyncSignal: AbortSignal | undefined;
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/subscribe')) {
        resyncSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveResync = resolve;
        });
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });

    const { result } = renderHook(() => usePushNotifications(config));
    await waitFor(() => expect(result.current.status).toBe('subscribed'));
    expect(resyncSignal).toBeDefined();
    expect(resyncSignal?.aborted).toBe(false);

    // User explicitly opts out while the mount-time POST /subscribe is still in flight.
    await act(async () => {
      await result.current.unsubscribe();
    });

    expect(resyncSignal?.aborted).toBe(true);
    expect(result.current.status).toBe('unsubscribed');
    expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBeNull();

    // Even if the stale POST /subscribe resolves with 200 afterward, storage stays cleared.
    await act(async () => {
      resolveResync(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      await Promise.resolve();
    });

    expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBeNull();
    expect(result.current.status).toBe('unsubscribed');
  });

  it('retires dead local subscription and resets to unsubscribed when mount resync gets permanent 400 or 409', async () => {
    const config = makeConfig();
    Object.defineProperty(window, 'Notification', {
      value: { permission: 'granted' as NotificationPermission },
      configurable: true,
      writable: true,
    });
    localStorage.setItem(SETTING_PUSH_ENDPOINT, 'https://fcm.googleapis.com/fcm/send/old');

    const { sub, unsubscribe } = makeFakeSubscription('https://fcm.googleapis.com/fcm/send/expired');
    const pm = {
      getSubscription: vi.fn().mockResolvedValue(sub),
      subscribe: vi.fn(),
    } as unknown as PushManager;
    (window as Window & { pushManager?: PushManager }).pushManager = pm;

    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Push endpoint verification failed' }), { status: 400 }),
    );

    const { result } = renderHook(() => usePushNotifications(config));
    await waitFor(() => expect(result.current.status).toBe('unsubscribed'));
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBeNull();
  });

  it('keeps local subscription on transient 503 during silent mount resync so next launch can retry', async () => {
    const config = makeConfig();
    Object.defineProperty(window, 'Notification', {
      value: { permission: 'granted' as NotificationPermission },
      configurable: true,
      writable: true,
    });
    localStorage.setItem(SETTING_PUSH_ENDPOINT, 'https://fcm.googleapis.com/fcm/send/old');

    const { sub, unsubscribe } = makeFakeSubscription('https://fcm.googleapis.com/fcm/send/rotated-503');
    const pm = {
      getSubscription: vi.fn().mockResolvedValue(sub),
      subscribe: vi.fn(),
    } as unknown as PushManager;
    (window as Window & { pushManager?: PushManager }).pushManager = pm;

    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'At capacity' }), { status: 503 }),
    );

    const { result } = renderHook(() => usePushNotifications(config));
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));
    expect(result.current.status).toBe('subscribed');
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBe('https://fcm.googleapis.com/fcm/send/old');
  });

  it('clears stored endpoint on permanent 400 during auto-resubscribe and cleans up unserializable subscriptions', async () => {
    const config = makeConfig();
    Object.defineProperty(window, 'Notification', {
      value: { permission: 'granted' as NotificationPermission },
      configurable: true,
      writable: true,
    });
    localStorage.setItem(SETTING_PUSH_ENDPOINT, 'https://fcm.googleapis.com/fcm/send/prior');

    const { sub, unsubscribe } = makeFakeSubscription('https://fcm.googleapis.com/fcm/send/rejected');
    const pm = {
      getSubscription: vi.fn().mockResolvedValue(null),
      subscribe: vi.fn().mockResolvedValue(sub),
    } as unknown as PushManager;
    (window as Window & { pushManager?: PushManager }).pushManager = pm;

    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Invalid push subscription' }), { status: 400 }),
    );

    const { result, unmount } = renderHook(() => usePushNotifications(config));
    await waitFor(() => expect(result.current.status).toBe('unsubscribed'));
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBeNull();
    unmount();

    // Unserializable renewed subscription (missing encryption keys) must also be unsubscribed.
    localStorage.setItem(SETTING_PUSH_ENDPOINT, 'https://fcm.googleapis.com/fcm/send/prior');
    const badUnsub = vi.fn().mockResolvedValue(true);
    const badSub = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/no-keys',
      toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/no-keys', keys: {} }),
      unsubscribe: badUnsub,
    } as unknown as PushSubscription;
    (window as Window & { pushManager?: PushManager }).pushManager = {
      getSubscription: vi.fn().mockResolvedValue(null),
      subscribe: vi.fn().mockResolvedValue(badSub),
    } as unknown as PushManager;

    const { result: result2 } = renderHook(() => usePushNotifications(config));
    await waitFor(() => expect(result2.current.status).toBe('unsubscribed'));
    expect(badUnsub).toHaveBeenCalledTimes(1);
  });

  it('deactivates browser subscription before calling DELETE /unsubscribe and preserves state if local unsubscribe throws', async () => {
    const config = makeConfig();
    Object.defineProperty(window, 'Notification', {
      value: { permission: 'granted' as NotificationPermission },
      configurable: true,
      writable: true,
    });

    const endpoint = 'https://fcm.googleapis.com/fcm/send/order-check';
    localStorage.setItem(SETTING_PUSH_ENDPOINT, endpoint);

    const order: string[] = [];
    const unsubscribe = vi
      .fn()
      .mockRejectedValueOnce(new Error('SW failure'))
      .mockImplementationOnce(async () => {
        order.push('local-unsubscribe');
        return true;
      });
    const sub = {
      endpoint,
      toJSON: () => ({ endpoint, keys: { p256dh: 'p256-key', auth: 'auth-key' } }),
      unsubscribe,
    } as unknown as PushSubscription;

    (window as Window & { pushManager?: PushManager }).pushManager = {
      getSubscription: vi.fn().mockResolvedValue(sub),
      subscribe: vi.fn(),
    } as unknown as PushManager;

    vi.mocked(globalThis.fetch).mockImplementation(async () => {
      order.push('api-delete');
      return new Response(null, { status: 204 });
    });

    const { result } = renderHook(() => usePushNotifications(config));
    await waitFor(() => expect(result.current.status).toBe('subscribed'));

    // Failed local unsubscribe leaves storage and Worker untouched.
    await act(async () => {
      await result.current.unsubscribe();
    });
    expect(result.current.status).toBe('subscribed');
    expect(result.current.error).toMatch(/Could not disable alerts/i);
    expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBe(endpoint);
    expect(globalThis.fetch).not.toHaveBeenCalled();

    act(() => {
      result.current.clearError();
    });
    expect(result.current.error).toBeNull();

    // Retry succeeds: local deactivation happens before DELETE /unsubscribe.
    await act(async () => {
      await result.current.unsubscribe();
    });
    expect(order).toEqual(['local-unsubscribe', 'api-delete']);
    expect(result.current.status).toBe('unsubscribed');
    expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBeNull();
  });
});
