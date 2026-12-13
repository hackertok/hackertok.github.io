import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { usePushNotifications } from './usePushNotifications';
import type { PushConfig } from '../config/push';
import { SETTING_PUSH_ENABLED, SETTING_PUSH_ENDPOINT } from '../utils/pushNotifications';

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
    expect(localStorage.getItem(SETTING_PUSH_ENABLED)).toBe('1');
    expect(localStorage.getItem(SETTING_PUSH_ENDPOINT)).toBe(sub.endpoint);

    await act(async () => {
      await result.current.unsubscribe();
    });

    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('unsubscribed');
    expect(localStorage.getItem(SETTING_PUSH_ENABLED)).toBeNull();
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
    expect(localStorage.getItem(SETTING_PUSH_ENABLED)).toBeNull();
  });

  it('does NOT auto-resubscribe when permission is granted but user opted out (no setting:push-enabled)', async () => {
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

  it('auto-resubscribes on launch when permission is granted AND setting:push-enabled is 1', async () => {
    const config = makeConfig();
    Object.defineProperty(window, 'Notification', {
      value: { permission: 'granted' as NotificationPermission },
      configurable: true,
      writable: true,
    });
    localStorage.setItem(SETTING_PUSH_ENABLED, '1');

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
    localStorage.setItem(SETTING_PUSH_ENABLED, '1');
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
});
