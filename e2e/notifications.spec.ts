import { test, expect, type Page } from '@playwright/test';
import { setupApiMocks } from './fixtures/api-mocks';

const PUSH_API = 'https://push.hackertok.test';
const FAKE_ENDPOINT = 'https://fcm.googleapis.com/fcm/send/e2e-sub-1';
const FAKE_P256DH =
  'BBERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERE';
const FAKE_AUTH = 'AQIDBAUGBwgJCgsMDQ4PEA';

async function installPushManagerStub(page: Page) {
  await page.addInitScript(
    ({ endpoint, p256dh, auth }) => {
      let currentSub: Record<string, unknown> | null = null;
      let unsubscribeCalls = 0;

      const makeSub = () => ({
        endpoint,
        toJSON: () => ({ endpoint, keys: { p256dh, auth } }),
        unsubscribe: async () => {
          unsubscribeCalls += 1;
          currentSub = null;
          return true;
        },
      });

      Object.defineProperty(window, 'Notification', {
        value: { permission: 'default' },
        configurable: true,
        writable: true,
      });

      (window as unknown as Record<string, unknown>).__pushStub = {
        getUnsubscribeCalls: () => unsubscribeCalls,
      };

      Object.defineProperty(window, 'pushManager', {
        value: {
          getSubscription: async () => currentSub,
          subscribe: async () => {
            currentSub = makeSub();
            (window.Notification as { permission: string }).permission = 'granted';
            return currentSub;
          },
        },
        configurable: true,
        writable: true,
      });
    },
    { endpoint: FAKE_ENDPOINT, p256dh: FAKE_P256DH, auth: FAKE_AUTH },
  );
}

const PUSH_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

test.describe('1,000+ point push notifications', () => {
  test.beforeEach(async ({ page }) => {
    await setupApiMocks(page);
  });

  test('subscribes and unsubscribes via SettingsMenu with mocked Worker API', async ({ page }) => {
    await installPushManagerStub(page);

    let subscribedBody: Record<string, unknown> | null = null;
    let unsubscribedBody: Record<string, unknown> | null = null;

    await page.route(`${PUSH_API}/subscribe`, async (route) => {
      if (route.request().method() === 'OPTIONS') {
        await route.fulfill({ status: 204, headers: PUSH_CORS_HEADERS });
        return;
      }
      subscribedBody = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        headers: PUSH_CORS_HEADERS,
        body: JSON.stringify({ ok: true }),
      });
    });

    await page.route(`${PUSH_API}/unsubscribe`, async (route) => {
      if (route.request().method() === 'OPTIONS') {
        await route.fulfill({ status: 204, headers: PUSH_CORS_HEADERS });
        return;
      }
      unsubscribedBody = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 204,
        headers: PUSH_CORS_HEADERS,
      });
    });

    await page.goto('/#/');
    await page.getByTestId('settings-menu-trigger').click();
    await expect(page.getByTestId('settings-menu-content')).toBeVisible();

    const toggle = page.getByTestId('push-alerts-switch');
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByTestId('push-active-dot')).toHaveCount(0);

    // Subscribe
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('push-active-dot')).toBeVisible();
    expect(subscribedBody).toEqual({
      endpoint: FAKE_ENDPOINT,
      keys: { p256dh: FAKE_P256DH, auth: FAKE_AUTH },
    });
    expect(await page.evaluate(() => localStorage.getItem('setting:push-endpoint'))).toBe(FAKE_ENDPOINT);

    // Unsubscribe
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByTestId('push-active-dot')).toHaveCount(0);
    expect(unsubscribedBody).toEqual({
      endpoint: FAKE_ENDPOINT,
      auth: FAKE_AUTH,
    });
    expect(await page.evaluate(() => localStorage.getItem('setting:push-endpoint'))).toBeNull();
  });

  test('rolls back local subscription and shows inline error when Worker returns 503', async ({ page }) => {
    await installPushManagerStub(page);

    await page.route(`${PUSH_API}/subscribe`, async (route) => {
      if (route.request().method() === 'OPTIONS') {
        await route.fulfill({ status: 204, headers: PUSH_CORS_HEADERS });
        return;
      }
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        headers: PUSH_CORS_HEADERS,
        body: JSON.stringify({ error: 'Subscription capacity reached' }),
      });
    });

    await page.goto('/#/');
    await page.getByTestId('settings-menu-trigger').click();
    const toggle = page.getByTestId('push-alerts-switch');

    await toggle.click();
    await expect(page.getByTestId('push-error')).toContainText(/at capacity/i);
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(
      await page.evaluate(
        () =>
          (
            window as unknown as {
              __pushStub: { getUnsubscribeCalls: () => number };
            }
          ).__pushStub.getUnsubscribeCalls(),
      ),
    ).toBe(1);
    expect(await page.evaluate(() => localStorage.getItem('setting:push-endpoint'))).toBeNull();
  });

  test('shows Add to Home Screen guidance on non-standalone iOS browser tabs', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'standalone', { value: false, configurable: true });
      Object.defineProperty(navigator, 'maxTouchPoints', { value: 5, configurable: true });
      delete (window as unknown as Record<string, unknown>).Notification;
    });

    await page.goto('/#/');
    await page.getByTestId('settings-menu-trigger').click();

    await expect(page.getByTestId('push-alerts-switch')).toHaveCount(0);
    await expect(page.getByTestId('push-status-guidance')).toContainText(/Add to Home Screen/i);
  });

  test('shows browser settings guidance when notification permission is denied', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'Notification', {
        value: { permission: 'denied' },
        configurable: true,
        writable: true,
      });
    });

    await page.goto('/#/');
    await page.getByTestId('settings-menu-trigger').click();

    await expect(page.getByTestId('push-alerts-switch')).toHaveCount(0);
    await expect(page.getByTestId('push-status-guidance')).toContainText(
      /blocked in your browser settings/i,
    );
  });

  test('degrades cleanly to unsupported without errors when service workers are blocked', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.addInitScript(() => {
      Object.defineProperty(window, 'pushManager', {
        value: undefined,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(window, 'Notification', {
        value: { permission: 'default' },
        configurable: true,
        writable: true,
      });
    });

    await page.goto('/#/');
    await page.getByTestId('settings-menu-trigger').click();

    // Default Playwright config blocks service workers; hook must resolve to
    // unsupported rather than hanging forever in pending.
    await expect(page.getByTestId('push-status-guidance')).toContainText(/supported/i);
    expect(errors).toEqual([]);
  });

  test('redirects /?item=<id> Declarative Web Push deep link via history.replaceState', async ({ page }) => {
    await page.goto('/?item=12345');

    await expect(page).toHaveURL(/\/#\/item\/12345$/);
    await expect(
      page.getByText('Rust Is the Future of JavaScript Infrastructure').first(),
    ).toBeVisible();
  });
});

test.describe('Service Worker push fallback', () => {
  test.use({ serviceWorkers: 'allow', permissions: ['notifications'] });

  test('public/sw.js handles push payloads and same-origin notificationclick navigation', async ({
    page,
    context,
    browserName,
    baseURL,
  }) => {
    test.skip(browserName !== 'chromium', 'Service Worker push inspection runs in Chromium');

    await context.grantPermissions(['notifications'], {
      origin: new URL(baseURL ?? 'http://localhost:4173').origin,
    });
    await setupApiMocks(page);
    await page.goto('/#/');
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);

    let [sw] = context.serviceWorkers();
    if (!sw) {
      sw = await context.waitForEvent('serviceworker');
    }

    // Exercise the real `push` handler inside the running sw.js by dispatching a
    // synthetic PushEvent with a W3C Declarative Web Push JSON payload and
    // verifying `self.registration.showNotification` is called with the expected
    // title, body, badge, icon, tag, and deep-link URL. (Headless Chromium's
    // notification daemon does not persist OS notifications, so we intercept
    // `showNotification` cleanly inside the SW scope.)
    const shown = await sw.evaluate(async () => {
      const reg = (self as unknown as ServiceWorkerGlobalScope).registration;
      const recorded: { title: string; options?: NotificationOptions }[] = [];
      const origShow = reg.showNotification.bind(reg);
      reg.showNotification = async (title: string, options?: NotificationOptions) => {
        recorded.push({ title, options });
      };

      try {
        const dispatchPush = async (payload: unknown) => {
          const promises: Promise<unknown>[] = [];
          const event = new Event('push') as Event & {
            data: { json: () => unknown; text: () => string };
            waitUntil: (p: Promise<unknown>) => void;
          };
          event.data = {
            json: () => payload,
            text: () => JSON.stringify(payload),
          };
          event.waitUntil = (p: Promise<unknown>) => {
            promises.push(p);
          };
          self.dispatchEvent(event);
          await Promise.all(promises);
        };

        await dispatchPush({
          web_push: 8030,
          notification: {
            title: '  Show HN: 1,000+ Point Story  ',
            body: '1,234 points · 456 comments · example.com',
            // Protocol-relative (`//evil.example.com`) and non-/icons/ same-origin
            // paths must be rejected and fall back to local static icon assets.
            icon: `${self.location.origin}//evil.example.com/tracker-icon.png`,
            badge: `${self.location.origin}/not-an-icon.png`,
            tag: 'hn-12345',
            navigate: `${self.location.origin}/?item=12345`,
            data: { url: `${self.location.origin}/#/item/12345` },
          },
        });
        // Cross-origin or blank data.url must be rejected at push time and fall
        // back to a valid same-origin navigate URL (or home if both are invalid).
        await dispatchPush({
          web_push: 8030,
          notification: {
            title: 'Fallback to navigate',
            navigate: `${self.location.origin}/?item=54321`,
            data: { url: 'https://evil.example.com/phish' },
          },
        });
        await dispatchPush({
          web_push: 8030,
          notification: {
            title: 'Whitespace data.url',
            navigate: `${self.location.origin}/?item=99999`,
            data: { url: '   ' },
          },
        });
        return recorded;
      } finally {
        reg.showNotification = origShow;
      }
    });

    const swOrigin = new URL(baseURL ?? 'http://localhost:4173').origin;
    expect(shown).toHaveLength(3);
    expect(shown[0].title).toBe('Show HN: 1,000+ Point Story');
    expect(shown[0].options?.body).toContain('1,234 points');
    expect(shown[0].options?.icon).toBe('/icons/icon-192.png');
    expect(shown[0].options?.badge).toBe('/icons/badge-96.png');
    expect((shown[0].options?.data as { url?: string } | undefined)?.url).toBe(
      `${swOrigin}/#/item/12345`,
    );
    expect((shown[1].options?.data as { url?: string } | undefined)?.url).toBe(
      `${swOrigin}/?item=54321`,
    );
    expect((shown[2].options?.data as { url?: string } | undefined)?.url).toBe(
      `${swOrigin}/?item=99999`,
    );

    // Exercise `notificationclick`: clicking the notification navigates the existing
    // window client to the target item hash URL.
    await sw.evaluate(async (notificationData) => {
      const promises: Promise<unknown>[] = [];
      let closed = false;
      const event = new Event('notificationclick') as Event & {
        notification: { data: unknown; close: () => void };
        waitUntil: (p: Promise<unknown>) => void;
      };
      event.notification = {
        data: notificationData,
        close: () => {
          closed = true;
        },
      };
      event.waitUntil = (p: Promise<unknown>) => {
        promises.push(p);
      };
      self.dispatchEvent(event);
      await Promise.all(promises);
      if (!closed) throw new Error('notification.close() was not called');
    }, shown[0].options?.data);

    await expect(page).toHaveURL(/\/#\/item\/12345$/);

    // Cross-origin notification data must be rejected and fall back to same-origin home,
    // matchAll must filter to controlled clients, and focus() must precede navigate().
    const clickDiagnostics = await sw.evaluate(async () => {
      const swGlobal = self as unknown as ServiceWorkerGlobalScope;
      const origMatchAll = swGlobal.clients.matchAll.bind(swGlobal.clients);
      const urls: string[] = [];
      const callOrder: string[] = [];
      let receivedOptions: ClientQueryOptions | undefined;
      swGlobal.clients.matchAll = async (options?: ClientQueryOptions) => {
        receivedOptions = options;
        const list = await origMatchAll({ type: 'window', includeUncontrolled: false });
        return list.map((client) => ({
          url: client.url,
          focus: async () => {
            callOrder.push('focus');
            return client;
          },
          navigate: async (u: string) => {
            callOrder.push('navigate');
            urls.push(u);
            return client;
          },
        })) as unknown as readonly WindowClient[];
      };

      try {
        const dispatchClick = async (url: string) => {
          const promises: Promise<unknown>[] = [];
          const event = new Event('notificationclick') as Event & {
            notification: { data: unknown; close: () => void };
            waitUntil: (p: Promise<unknown>) => void;
          };
          event.notification = {
            data: { url },
            close: () => {},
          };
          event.waitUntil = (p: Promise<unknown>) => {
            promises.push(p);
          };
          self.dispatchEvent(event);
          await Promise.all(promises);
        };

        await dispatchClick('https://evil.example.com/phish');
        await dispatchClick(`blob:${self.location.origin}/12345`);
        await dispatchClick(`${self.location.origin}//evil.example.com/phish`);
        await dispatchClick(
          `${self.location.protocol}//user:pass@${self.location.host}/#/item/12345`,
        );
        return { urls, callOrder, receivedOptions };
      } finally {
        swGlobal.clients.matchAll = origMatchAll;
      }
    });

    const origin = new URL(baseURL ?? 'http://localhost:4173').origin;
    expect(clickDiagnostics.receivedOptions).toEqual({ type: 'window', includeUncontrolled: false });
    expect(clickDiagnostics.callOrder).toEqual([
      'focus',
      'navigate',
      'focus',
      'navigate',
      'focus',
      'navigate',
      'focus',
      'navigate',
    ]);
    expect(clickDiagnostics.urls).toEqual([
      `${origin}/#/`,
      `${origin}/#/`,
      `${origin}/#/`,
      `${origin}/#/`,
    ]);

    // When an uncontrolled WindowClient rejects navigate(), fall back to openWindow().
    const openedUrls = await sw.evaluate(async () => {
      const swGlobal = self as unknown as ServiceWorkerGlobalScope;
      const origMatchAll = swGlobal.clients.matchAll.bind(swGlobal.clients);
      const origOpenWindow = swGlobal.clients.openWindow.bind(swGlobal.clients);
      const opened: string[] = [];

      swGlobal.clients.matchAll = async () =>
        [
          {
            url: `${self.location.origin}/#/`,
            navigate: async () => {
              throw new TypeError('Uncontrolled client cannot navigate');
            },
            focus: async () => null,
          },
        ] as unknown as readonly WindowClient[];
      swGlobal.clients.openWindow = async (url: string | URL) => {
        opened.push(String(url));
        return null;
      };

      try {
        const promises: Promise<unknown>[] = [];
        const event = new Event('notificationclick') as Event & {
          notification: { data: unknown; close: () => void };
          waitUntil: (p: Promise<unknown>) => void;
        };
        event.notification = {
          data: { url: `${self.location.origin}/#/item/67890` },
          close: () => {},
        };
        event.waitUntil = (p: Promise<unknown>) => {
          promises.push(p);
        };
        self.dispatchEvent(event);
        await Promise.all(promises);
        return opened;
      } finally {
        swGlobal.clients.matchAll = origMatchAll;
        swGlobal.clients.openWindow = origOpenWindow;
      }
    });

    expect(openedUrls).toEqual([`${new URL(baseURL ?? 'http://localhost:4173').origin}/#/item/67890`]);
  });
});
