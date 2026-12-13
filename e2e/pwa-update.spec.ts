import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

/**
 * PWA updates: a release that changes sw.js installs the new worker into the
 * same caches the running one boots from, and an app-only release replaces the
 * offline shell only once its bundles are cached.
 *
 * The browser fetches the new sw.js itself, which context.route() can't
 * intercept, so these tests serve dist/ (built by the webServer) from a local
 * server that can switch to a "next release" mid-test.
 *
 * Chromium only, like the PWA spec. The HN APIs aren't mocked: Playwright's
 * route interception (setupApiMocks) intermittently keeps the old worker from
 * handing over to the new one. External hosts fail to resolve instead, which is
 * enough here, since only the app shell has to boot.
 */
test.use({
  serviceWorkers: 'allow',
  launchOptions: { args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] },
});

interface NextRelease {
  bundles: 'ok' | 'fail';
  bumpVersion?: boolean;
  // An app-only release: sw.js is unchanged and the page is cacheable for 10
  // minutes, as on GitHub Pages.
  appOnly?: boolean;
}

const DIST = path.resolve('dist');
const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

let server: http.Server | undefined;

// Serves dist/. Once `ship()` is called, it serves the next release: a changed
// sw.js and a page whose bundles are renamed /assets/next-*, which either load
// (the same files) or never arrive.
async function serveDist() {
  const sw = fs.readFileSync(path.join(DIST, 'sw.js'), 'utf8');
  const html = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8');
  let next: NextRelease | null = null;

  server = http.createServer((req, res) => {
    let pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    const send = (body: string | Buffer, type: string, cacheControl = 'no-cache') => {
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cacheControl });
      res.end(body);
    };
    if (pathname === '/sw.js') {
      if (!next || next.appOnly) return send(sw, TYPES['.js']);
      const nextSw = next.bumpVersion
        ? sw.replace(/const VERSION = '([^']+)'/, "const VERSION = '$1-next'")
        : `${sw}\n// next release\n`;
      return send(nextSw, TYPES['.js']);
    }
    if (next && !next.bumpVersion && (pathname === '/' || pathname === '/index.html')) {
      return send(html.replaceAll('/assets/', '/assets/next-'), TYPES['.html'], next.appOnly ? 'max-age=600' : undefined);
    }
    if (pathname.startsWith('/assets/next-')) {
      if (next?.bundles !== 'ok') return res.destroy();
      pathname = pathname.replace('/assets/next-', '/assets/');
    }
    const file = path.join(DIST, pathname === '/' ? 'index.html' : pathname);
    if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      return res.end();
    }
    send(fs.readFileSync(file), TYPES[path.extname(file)] ?? 'application/octet-stream');
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    ship: (release: NextRelease) => {
      next = release;
    },
  };
}

async function installOnFirstVisit(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await page.waitForFunction(async () => {
    const runtime = (await caches.keys()).find((key) => key.includes('runtime'));
    return !!runtime && (await (await caches.open(runtime)).keys()).length > 0;
  });
}

// Resolves once the next release's worker has taken over this page.
async function updateServiceWorker(page: Page) {
  const tookOver = await page.evaluate(
    () =>
      new Promise<boolean>((resolve) => {
        navigator.serviceWorker.addEventListener('controllerchange', () => resolve(true), { once: true });
        setTimeout(() => resolve(false), 15_000);
        void navigator.serviceWorker.getRegistration().then((registration) => registration?.update());
      }),
  );
  expect(tookOver).toBe(true);
}

const cachedShell = (page: Page) =>
  page.evaluate(async () => (await (await caches.match('/index.html', { ignoreVary: true }))?.text()) ?? '');

test.describe('PWA updates', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'SW offline behavior validated in Chromium');

  test.afterEach(async () => {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    server = undefined;
  });

  test("keeps the working offline shell when an update's bundles fail to download", async ({ page, context }) => {
    const site = await serveDist();
    await installOnFirstVisit(page, site.url);

    site.ship({ bundles: 'fail' });
    await updateServiceWorker(page);

    await context.setOffline(true);
    await page.reload();
    await expect(page.locator('header').first()).toBeVisible();
  });

  test("boots offline after visiting a release whose bundles didn't download", async ({ page, context }) => {
    const site = await serveDist();
    await installOnFirstVisit(page, site.url);

    // Visiting it online puts the new page in the browser's HTTP cache, but its
    // bundles never arrive, so the offline shell stays on the working build.
    site.ship({ bundles: 'fail', appOnly: true });
    await page.reload();

    // A launch, not a reload: a reload would revalidate the page anyway.
    await context.setOffline(true);
    await page.close();
    const launch = await context.newPage();
    await launch.goto(site.url);
    await expect(launch.locator('header').first()).toBeVisible();
  });

  test("adopts an update's shell once its bundles are cached", async ({ page, context }) => {
    const site = await serveDist();
    await installOnFirstVisit(page, site.url);

    site.ship({ bundles: 'ok' });
    await updateServiceWorker(page);
    expect(await cachedShell(page)).toContain('/assets/next-');

    await context.setOffline(true);
    await page.reload();
    await expect(page.locator('header').first()).toBeVisible();
  });

  test('boots offline after a VERSION bump replaces the caches', async ({ page, context }) => {
    const site = await serveDist();
    await installOnFirstVisit(page, site.url);
    const before = await page.evaluate(() => caches.keys());

    site.ship({ bundles: 'ok', bumpVersion: true });
    await updateServiceWorker(page);
    // `activate` deletes the old version's caches, bundles included.
    await expect
      .poll(() => page.evaluate(async (old) => (await caches.keys()).filter((key) => old.includes(key)), before))
      .toEqual([]);

    await context.setOffline(true);
    await page.reload();
    await expect(page.locator('header').first()).toBeVisible();
  });
});
