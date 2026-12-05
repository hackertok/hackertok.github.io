import { test, expect, type Page } from '@playwright/test';
import { createFirebaseWsHandler, FIREBASE_WS_PATTERN, setupApiMocks } from './fixtures/api-mocks';
import { ALGOLIA_API } from './fixtures/mock-data';

test.describe('Item Detail', () => {
  test.beforeEach(async ({ page }) => {
    await setupApiMocks(page);
  });

  test('displays item title and metadata', async ({ page }) => {
    await page.goto('/#/item/12345');

    await expect(page.getByText('Rust Is the Future of JavaScript Infrastructure').first()).toBeVisible();
    await expect(page.getByText('leerob', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('284 points').first()).toBeVisible();

    await expect(page).toHaveTitle(/Rust Is the Future of JavaScript Infrastructure.*HackerTok/);

    const articleLink = page.getByRole('link', { name: /example\.com/i }).first();
    await expect(articleLink).toHaveAttribute('href', /example\.com/);
  });

  test('displays comments', async ({ page }) => {
    await page.goto('/#/item/12345');

    await expect(page.getByText('patio11').first()).toBeVisible({ timeout: 10000 });

    // Nested comments are collapsed by default behind "View replies".
    await expect(page.getByText('tptacek').first()).not.toBeVisible();

    await page.getByText(/1 reply/i).first().click();
    await expect(page.getByText('tptacek').first()).toBeVisible();
  });

  test('handles item not found', async ({ page }) => {
    // 99999999 returns null in the mock — exercises the not-found branch.
    await page.goto('/#/item/99999999');

    await expect(page.getByText(/not found/i)).toBeVisible();

    await expect(page).toHaveTitle(/(Item|Story) not found.*HackerTok/);

    await expect(page.getByRole('link', { name: /back to home/i })).toBeVisible();

    // URL must NOT silently swap to a different item's id (prevents bait-and-switch).
    expect(page.url()).toContain('99999999');
  });

  test('handles item not found when navigating from existing item', async ({ page }) => {
    await page.goto('/#/item/12345');
    await expect(page.getByText('Rust Is the Future of JavaScript Infrastructure').first()).toBeVisible();
    await expect(page).toHaveTitle(/Rust Is the Future of JavaScript Infrastructure.*HackerTok/);

    await page.goto('/#/item/99999999');

    await expect(page.getByText(/not found/i)).toBeVisible();
    await expect(page).toHaveTitle(/(Item|Story) not found.*HackerTok/);

    // URL must reflect the requested id, not the previously-loaded one.
    expect(page.url()).toContain('99999999');
    expect(page.url()).not.toContain('12345');
  });

  test('renders out-of-feed item when navigating from in-feed item', async ({ page }) => {
    // 12345 is in mockTopItemIds; 99999 has mock data but is NOT in the feed.
    await page.goto('/#/item/12345');
    await expect(page.getByText('Rust Is the Future of JavaScript Infrastructure').first()).toBeVisible();

    await page.goto('/#/item/99999');

    await expect(page.getByText('Show HN: Piko – Open-Source Ngrok Alternative in Go').first()).toBeVisible();

    expect(page.url()).toContain('99999');
    expect(page.url()).not.toContain('12345');
  });

  test('returns to same item after visiting external link', async ({ page }) => {
    // Intercept the external URL so navigation completes instantly
    // (Mobile Safari times out waiting for real external DNS resolution)
    await page.route('**/example.com/**', route =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>External</body></html>' }),
    );

    await page.goto('/#/item/12345');
    await expect(page.getByText('Rust Is the Future of JavaScript Infrastructure').first()).toBeVisible();

    const externalLink = page.getByRole('link', { name: 'Rust Is the Future of JavaScript Infrastructure' }).first();
    await expect(externalLink).toBeVisible();

    await externalLink.click();

    await page.waitForURL(/example\.com/);

    await page.goBack();

    // Back must restore the same item — viewed-marking on click must not push history.
    await expect(page.getByText('Rust Is the Future of JavaScript Infrastructure').first()).toBeVisible();
    expect(page.url()).toContain('12345');
  });

  test('displays text content for Ask HN posts (no external URL)', async ({ page }) => {
    // 88888 is an Ask HN item — has text body, no URL.
    await page.goto('/#/item/88888');

    await expect(page.getByText('Ask HN: What are you working on?').first()).toBeVisible();

    await expect(page.getByText(/curious what side projects everyone is working on/i)).toBeVisible();

    // Mobile view may render adjacent items with external links, so scope
    // the assertion to the current item's <article>.
    const askHnArticle = page.locator('article').filter({ has: page.getByText('Ask HN: What are you working on?') });

    const titleHeading = askHnArticle.getByRole('heading', { level: 1 });
    await expect(titleHeading).toBeVisible();
    const titleLink = titleHeading.locator('a[href^="http"]');
    await expect(titleLink).toHaveCount(0);
  });
});

test.describe('Item Detail - Deep Nested Comments', () => {
  test.use({ viewport: { width: 1280, height: 720 } });

  test('renders 4-level deep comment nesting', async ({ page }) => {
    await setupApiMocks(page);

    const now = Math.floor(Date.now() / 1000);

    // Flat list of 4 comments linked by parent_id; buildCommentTree
    // reassembles the nesting on the client.
    await page.route('**/search*', async (route) => {
      const url = new URL(route.request().url());
      const tags = url.searchParams.get('tags') || '';

      if (tags.includes('comment') && tags.includes('story_12345')) {
        await route.fulfill({
          json: {
            hits: [
              { objectID: '3001', author: 'level1_user', comment_text: 'Top-level insight', created_at_i: now - 3600, parent_id: 12345, story_id: 12345 },
              { objectID: '3002', author: 'level2_user', comment_text: 'Reply to top-level', created_at_i: now - 3000, parent_id: 3001, story_id: 12345 },
              { objectID: '3003', author: 'level3_user', comment_text: 'Deeply nested thought', created_at_i: now - 2400, parent_id: 3002, story_id: 12345 },
              { objectID: '3004', author: 'level4_user', comment_text: 'Fourth level response', created_at_i: now - 1800, parent_id: 3003, story_id: 12345 },
            ],
            nbHits: 4,
            page: 0,
            nbPages: 1,
            hitsPerPage: 30,
          },
        });
        return;
      }

      await route.continue();
    });

    await page.goto('/#/item/12345');

    // Each level is collapsed; clicking the topmost "1 reply" reveals the next level only.
    await expect(page.getByText('level1_user').first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('Top-level insight')).toBeVisible();

    await expect(page.getByText('level2_user')).not.toBeVisible();
    await page.getByText(/1 reply/i).first().click();
    await expect(page.getByText('level2_user')).toBeVisible();
    await expect(page.getByText('Reply to top-level')).toBeVisible();

    await expect(page.getByText('level3_user')).not.toBeVisible();
    await page.getByText(/1 reply/i).first().click();
    await expect(page.getByText('level3_user')).toBeVisible();
    await expect(page.getByText('Deeply nested thought')).toBeVisible();

    await expect(page.getByText('level4_user')).not.toBeVisible();
    await page.getByText(/1 reply/i).first().click();
    await expect(page.getByText('level4_user')).toBeVisible();
    await expect(page.getByText('Fourth level response')).toBeVisible();
  });

  test('collapsing a parent hides all nested descendants', async ({ page }) => {
    await setupApiMocks(page);

    const now = Math.floor(Date.now() / 1000);

    await page.route('**/search*', async (route) => {
      const url = new URL(route.request().url());
      const tags = url.searchParams.get('tags') || '';

      if (tags.includes('comment') && tags.includes('story_12345')) {
        await route.fulfill({
          json: {
            hits: [
              { objectID: '3001', author: 'ancestor', comment_text: 'Root comment', created_at_i: now - 3600, parent_id: 12345, story_id: 12345 },
              { objectID: '3002', author: 'child_user', comment_text: 'Child reply', created_at_i: now - 3000, parent_id: 3001, story_id: 12345 },
              { objectID: '3003', author: 'grandchild', comment_text: 'Grandchild reply', created_at_i: now - 2400, parent_id: 3002, story_id: 12345 },
            ],
            nbHits: 3,
            page: 0,
            nbPages: 1,
            hitsPerPage: 30,
          },
        });
        return;
      }

      await route.continue();
    });

    await page.goto('/#/item/12345');
    await expect(page.getByText('ancestor')).toBeVisible({ timeout: 10000 });

    await page.getByText(/1 reply/i).first().click();
    await expect(page.getByText('child_user')).toBeVisible();
    await page.getByText(/1 reply/i).first().click();
    await expect(page.getByText('Grandchild reply')).toBeVisible();

    // Trunk-line collapse must hide the entire subtree, not just the direct child.
    await page.getByRole('button', { name: /collapse replies/i }).first().click();

    await expect(page.getByText('child_user')).not.toBeVisible();
    await expect(page.getByText('Grandchild reply')).not.toBeVisible();
  });

  test('renders HN quotes as blockquotes and exposes a >= 24px rail plus Hide replies toggle', async ({ page }) => {
    await setupApiMocks(page);

    const now = Math.floor(Date.now() / 1000);

    await page.route('**/search*', async (route) => {
      const url = new URL(route.request().url());
      const tags = url.searchParams.get('tags') || '';

      if (tags.includes('comment') && tags.includes('story_12345')) {
        await route.fulfill({
          json: {
            hits: [
              { objectID: '4001', author: 'quoter', comment_text: 'From the press release:<p>&gt; Quoted claim</p><p>Counterpoint with https://example.com</p>', created_at_i: now - 3600, parent_id: 12345, story_id: 12345 },
              { objectID: '4002', author: 'replier', comment_text: '[delayed]', created_at_i: now - 3000, parent_id: 4001, story_id: 12345 },
              { objectID: '4003', author: 'lead_quoter', comment_text: '&gt; Opening quote<p>Seriously?</p>', created_at_i: now - 2400, parent_id: 12345, story_id: 12345 },
              { objectID: '4004', author: 'plain_user', comment_text: 'Normal opening paragraph.', created_at_i: now - 1800, parent_id: 12345, story_id: 12345 },
            ],
            nbHits: 4,
            page: 0,
            nbPages: 1,
            hitsPerPage: 30,
          },
        });
        return;
      }

      await route.continue();
    });

    await page.goto('/#/item/12345');
    const blockquote = page.locator('#comment-4001 .comment-content blockquote');
    await expect(blockquote).toBeVisible({ timeout: 10000 });
    await expect(blockquote).toHaveText('Quoted claim');

    // A blockquote after HN's bare first text node must keep breathing room above and below.
    const spacing = await blockquote.evaluate((bq) => {
      const introBottom = bq.previousElementSibling!.getBoundingClientRect().bottom;
      const bqRect = bq.getBoundingClientRect();
      const nextTop = bq.nextElementSibling!.getBoundingClientRect().top;
      return { above: bqRect.top - introBottom, below: nextTop - bqRect.bottom };
    });
    expect(spacing.above).toBeGreaterThanOrEqual(8);
    expect(spacing.below).toBeGreaterThanOrEqual(8);

    // A blockquote that opens a comment must not add extra top margin over a normal comment.
    const openingGaps = await page.evaluate(() => {
      const gapFor = (id: string, bodySelector: string) => {
        const row = document.getElementById(id)!;
        const byline = row.querySelector('.comment-byline')!.getBoundingClientRect();
        const body = row.querySelector(bodySelector)!.getBoundingClientRect();
        return body.top - byline.bottom;
      };
      return {
        quoteGap: gapFor('comment-4003', '.comment-content blockquote'),
        plainGap: gapFor('comment-4004', '.comment-content'),
      };
    });
    expect(Math.abs(openingGaps.quoteGap - openingGaps.plainGap)).toBeLessThanOrEqual(1);

    await page.getByRole('button', { name: /1 reply/i }).first().click();
    await expect(page.locator('.comment-content--stub', { hasText: '[delayed]' })).toBeVisible();

    const railBox = await page.getByRole('button', { name: /collapse replies/i }).first().boundingBox();
    expect(railBox?.width ?? 0).toBeGreaterThanOrEqual(24);

    await page.getByRole('button', { name: /hide replies/i }).first().click();
    await expect(page.locator('.comment-content--stub')).not.toBeVisible();
  });
});

/**
 * Routes `story_12345`'s comments to a tall thread (`#comment-5001` with 16
 * replies) flanked by enough sibling roots above and below that `#comment-5001`
 * starts below the fold AND the page remains taller than the viewport after
 * collapse (preventing browser scroll clamping from masking a broken anchor).
 */
async function routeTallThread(page: Page) {
  const now = Math.floor(Date.now() / 1000);
  const body = 'A long technical paragraph explaining trade-offs. '.repeat(10);
  const hits = [
    ...Array.from({ length: 4 }, (_, i) => ({
      objectID: String(4900 + i),
      author: `before_${i}`,
      comment_text: body,
      created_at_i: now - 9000 + i * 60,
      parent_id: 12345,
      story_id: 12345,
    })),
    { objectID: '5001', author: 'root_author', comment_text: 'Root discussion starter', created_at_i: now - 7200, parent_id: 12345, story_id: 12345 },
    ...Array.from({ length: 16 }, (_, i) => ({
      objectID: String(5100 + i),
      author: `child_${i}`,
      comment_text: body,
      created_at_i: now - 6000 + i * 60,
      parent_id: 5001,
      story_id: 12345,
    })),
    ...Array.from({ length: 10 }, (_, i) => ({
      objectID: String(5900 + i),
      author: `after_${i}`,
      comment_text: body,
      created_at_i: now - 2000 + i * 60,
      parent_id: 12345,
      story_id: 12345,
    })),
  ];

  await page.route('**/search*', async (route) => {
    const url = new URL(route.request().url());
    const tags = url.searchParams.get('tags') || '';
    if (tags.includes('comment') && tags.includes('story_12345')) {
      await route.fulfill({ json: { hits, nbHits: hits.length, page: 0, nbPages: 1, hitsPerPage: 50 } });
      return;
    }
    await route.continue();
  });
}

test.describe('Item Detail - Desktop', () => {
  test.use({ viewport: { width: 1280, height: 720 } });

  test.beforeEach(async ({ page }) => {
    await setupApiMocks(page);
  });

  test('anchors scroll back to a tall thread parent on collapse', async ({ page }) => {
    await routeTallThread(page);

    await page.goto('/#/item/12345');
    await expect(page.getByText('Root discussion starter')).toBeVisible({ timeout: 10000 });
    // Let #comment-5001's 4px stage-fade-in entrance settle so bounding-rect checks aren't offset by its transform.
    await page.locator('#comment-5001').evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    await page.getByRole('button', { name: /16 replies/i }).click();
    await expect(page.getByText('child_15')).toBeAttached();

    // Scroll down to the bottom Hide replies button so the parent header is well above the viewport.
    const hideButton = page.getByRole('button', { name: /hide replies/i });
    await hideButton.scrollIntoViewIfNeeded();
    const topBefore = await page.locator('#comment-5001').evaluate((el) => el.getBoundingClientRect().top);
    expect(topBefore).toBeLessThan(-100);

    await hideButton.click();

    await expect(page.getByText('child_15')).not.toBeVisible();
    const topAfter = await page.locator('#comment-5001').evaluate((el) => el.getBoundingClientRect().top);
    expect(topAfter).toBeGreaterThanOrEqual(-2);
    expect(topAfter).toBeLessThanOrEqual(4);
  });

  test('back from item detail returns to item list', async ({ page }) => {
    await page.goto('/#/');
    await expect(page.getByText('Rust Is the Future of JavaScript Infrastructure').first()).toBeVisible();

    const commentLink = page.getByRole('link', { name: /137.*comments?/i }).first();
    await commentLink.click();

    await expect(page).toHaveURL(/\/item\/12345/);
    await expect(page.getByText('Rust Is the Future of JavaScript Infrastructure').first()).toBeVisible();

    await page.goBack();

    await expect(page).toHaveURL(/\/#\/$/);
    await expect(page.getByText('Rust Is the Future of JavaScript Infrastructure').first()).toBeVisible();
    await expect(page.getByText('SQLite Does Not Do Full FSYNC by Default').first()).toBeVisible();
  });

  // The comments' skeleton sits under the header's skeleton, then under the story
  // that replaces it. A one-line story is the shortest header there is, so the
  // skeleton has to be exactly as tall: shorter drops the comments as the story
  // lands, taller lifts them when the overlay goes.
  test('keeps the comments skeleton still as a one-line story lands', async ({ page, hasTouch }) => {
    test.skip(hasTouch, 'a touch screen gets the swipe viewer');
    await page.routeWebSocket(FIREBASE_WS_PATTERN, createFirebaseWsHandler({ delayMs: 1000 }));
    let releaseComments: (() => void) | undefined;
    const commentsHeld = new Promise<void>(resolve => { releaseComments = resolve; });
    await page.route(`${ALGOLIA_API}/search*`, async route => {
      await commentsHeld;
      await route.fallback();
    });

    await page.goto('/#/item/12345');
    const header = page.locator('main .page-stage').first();
    const commentsOffset = () => page.evaluate(() => {
      const [header, comments] = document.querySelectorAll('main .page-stage');
      return comments.getBoundingClientRect().top - header.getBoundingClientRect().top;
    });

    await expect(header.locator('.skeleton-overlay')).toBeVisible();
    const underSkeleton = await commentsOffset();

    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(header.locator('.skeleton-overlay')).toHaveCount(0);
    expect(await commentsOffset()).toBeCloseTo(underSkeleton, 0);
    releaseComments?.();
  });
});

test.describe('Item Detail - Phone', () => {
  test.beforeEach(async ({ page }) => {
    await setupApiMocks(page);
  });

  // A phone's swipe panel swaps its whole skeleton for the story, header and
  // all, so that skeleton is sized to a typical phone header instead: a
  // two-line title over a meta row wrapped once, as this story has.
  test('keeps the comments skeleton still as a two-line story lands', async ({ page, hasTouch }) => {
    test.skip(!hasTouch, 'only a touch screen gets the swipe viewer');
    await page.routeWebSocket(FIREBASE_WS_PATTERN, createFirebaseWsHandler({ delayMs: 1000 }));
    let releaseComments: (() => void) | undefined;
    const commentsHeld = new Promise<void>(resolve => { releaseComments = resolve; });
    await page.route(`${ALGOLIA_API}/search*`, async route => {
      await commentsHeld;
      await route.fallback();
    });

    await page.goto('/#/item/12345');
    // Where the comments' skeleton sits on the last frame without the title,
    // and on the first with it.
    const { before, after } = await page.evaluate(() => new Promise<{ before?: number; after?: number }>(resolve => {
      let before: number | undefined;
      const sample = () => {
        const panel = document.querySelector('.swipe-snap-panel.active');
        const top = panel?.querySelector('.animate-pulse.space-y-0')?.getBoundingClientRect().top;
        if (panel?.querySelector('h1')) {
          resolve({ before, after: top });
          return;
        }
        if (top !== undefined) before = top;
        requestAnimationFrame(sample);
      };
      sample();
    }));

    expect(before).toBeDefined();
    expect(after).toBeDefined();
    expect(Math.abs(after! - before!)).toBeLessThan(1);
    releaseComments?.();
  });
});

const pollItems = {
  126809: { id: 126809, title: 'Poll: Ban Polls?', by: 'pg', score: 46, time: 1204403652, descendants: 0, parts: [126810, 126811], type: 'poll' },
  126810: { id: 126810, text: 'Yes, ban them', by: 'pg', score: 30, time: 1204403652, poll: 126809, type: 'pollopt' },
  126811: { id: 126811, text: 'No, leave them', by: 'pg', score: 10, time: 1204403652, poll: 126809, type: 'pollopt' },
};

test.describe('Item Detail - Poll', () => {
  test.beforeEach(async ({ page }) => {
    await setupApiMocks(page);
    // Registered last, so it wins over setupApiMocks' handler.
    await page.routeWebSocket(FIREBASE_WS_PATTERN, createFirebaseWsHandler({ itemOverrides: pollItems }));
  });

  test("lists a poll's options with their points and shares", async ({ page }) => {
    await page.goto('/#/item/126809');

    await expect(page.getByRole('heading', { level: 1, name: 'Poll: Ban Polls?' })).toBeVisible({ timeout: 10_000 });
    const options = page.getByRole('region', { name: 'Poll options' }).getByRole('listitem');
    await expect(options).toHaveText([/Yes, ban them\s*30 points · 75%/, /No, leave them\s*10 points · 25%/]);
  });

  test('shows its options when its comments fail to load', async ({ page }) => {
    await page.route('**/search*', async (route) => {
      const tags = new URL(route.request().url()).searchParams.get('tags') ?? '';
      if (tags.includes('story_126809')) {
        await route.fulfill({ status: 503, json: { message: 'Service temporarily unavailable' } });
        return;
      }
      await route.fallback();
    });

    await page.goto('/#/item/126809');

    await expect(page.getByRole('region', { name: 'Poll options' }).getByRole('listitem')).toHaveCount(2, { timeout: 10_000 });
  });

  test('preserves leading > in poll options instead of turning ranges into blockquotes', async ({ page }) => {
    const rangePoll = {
      126820: { id: 126820, title: 'Poll: Years of experience?', by: 'pg', score: 20, time: 1204403652, descendants: 0, parts: [126821, 126822], type: 'poll' },
      126821: { id: 126821, text: '&gt; 10 years', by: 'pg', score: 15, time: 1204403652, poll: 126820, type: 'pollopt' },
      126822: { id: 126822, text: '&lt; 10 years', by: 'pg', score: 5, time: 1204403652, poll: 126820, type: 'pollopt' },
    };
    await page.routeWebSocket(FIREBASE_WS_PATTERN, createFirebaseWsHandler({ itemOverrides: rangePoll }));

    await page.goto('/#/item/126820');
    const poll = page.getByRole('region', { name: 'Poll options' });
    await expect(poll.getByRole('listitem')).toHaveText([/> 10 years\s*15 points · 75%/, /< 10 years\s*5 points · 25%/], { timeout: 10_000 });
    await expect(poll.locator('blockquote')).toHaveCount(0);
  });
});

test.describe('Item Detail - Thread collapse anchoring under fixed mobile swipe header', () => {
  test.use({ viewport: { width: 375, height: 667 }, hasTouch: true });

  test.beforeEach(async ({ page }) => {
    await setupApiMocks(page);
    await routeTallThread(page);
  });

  test('anchors window scroll directly below the fixed header inside a swipe panel', async ({ page }) => {
    await page.goto('/#/item/12345');

    const activePanel = page.locator('.swipe-snap-panel.active');
    await expect(activePanel).toBeVisible({ timeout: 10_000 });
    await expect(activePanel.getByText('Root discussion starter')).toBeVisible({ timeout: 10_000 });
    await activePanel.locator('#comment-5001').evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));

    await activePanel.getByRole('button', { name: /16 replies/i }).click();
    await expect(activePanel.getByText('child_15')).toBeAttached();

    const hideButton = activePanel.getByRole('button', { name: /hide replies/i });
    await hideButton.scrollIntoViewIfNeeded();
    const topBefore = await activePanel.locator('#comment-5001').evaluate((el) => el.getBoundingClientRect().top);
    expect(topBefore).toBeLessThan(-100);

    await hideButton.click();

    await expect(activePanel.getByText('child_15')).not.toBeVisible();
    const { topAfter, headerBottom } = await page.evaluate(() => ({
      topAfter: document.querySelector('.swipe-snap-panel.active #comment-5001')!.getBoundingClientRect().top,
      headerBottom: document.querySelector('.app-header')!.getBoundingClientRect().bottom,
    }));
    expect(headerBottom).toBeGreaterThan(30);
    expect(Math.abs(topAfter - headerBottom)).toBeLessThanOrEqual(2);
  });
});

test.describe('Item Detail - Thread collapse anchoring under auto-hiding narrow header', () => {
  test.use({ viewport: { width: 412, height: 667 }, hasTouch: false });

  test.beforeEach(async ({ page }) => {
    await setupApiMocks(page);
    await routeTallThread(page);
  });

  test('reserves header height when an upward collapse scroll reveals a hidden fixed header', async ({ page, isMobile }) => {
    // Mobile projects emulate coarse-pointer devices and mount the swipe viewer instead.
    test.skip(isMobile, 'non-swipe narrow viewport test');

    await page.goto('/#/item/12345');
    await expect(page.getByText('Root discussion starter')).toBeVisible({ timeout: 10_000 });
    // Let #comment-5001's 4px stage-fade-in entrance settle so bounding-rect checks aren't offset by its transform.
    await page.locator('#comment-5001').evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));

    await page.getByRole('button', { name: /16 replies/i }).click();
    await expect(page.getByText('child_15')).toBeAttached();

    // Scroll down so useScrollDirection translates the fixed .app-header offscreen.
    const hideButton = page.getByRole('button', { name: /hide replies/i });
    await hideButton.scrollIntoViewIfNeeded();
    await expect
      .poll(() => page.evaluate(() => document.querySelector('.app-header')!.getBoundingClientRect().bottom))
      .toBeLessThanOrEqual(1);

    await hideButton.click();
    await expect(page.getByText('child_15')).not.toBeVisible();

    // Wait for the upward scroll to slide .app-header back into view, then verify
    // the collapsed comment sits below the revealed header rather than behind it.
    await expect
      .poll(() => page.evaluate(() => {
        const header = document.querySelector('.app-header')!.getBoundingClientRect();
        return header.bottom >= header.height - 1;
      }))
      .toBe(true);

    const { topAfter, headerBottom } = await page.evaluate(() => ({
      topAfter: document.getElementById('comment-5001')!.getBoundingClientRect().top,
      headerBottom: document.querySelector('.app-header')!.getBoundingClientRect().bottom,
    }));
    expect(topAfter).toBeGreaterThanOrEqual(headerBottom - 2);
    expect(topAfter).toBeLessThanOrEqual(headerBottom + 4);
  });

  test('does not scroll or reveal a hidden fixed header when collapsing a visible comment near the top', async ({ page, isMobile }) => {
    test.skip(isMobile, 'non-swipe narrow viewport test');

    await page.goto('/#/item/12345');
    await expect(page.getByText('Root discussion starter')).toBeVisible({ timeout: 10_000 });
    // Let #comment-5001's 4px stage-fade-in entrance settle so bounding-rect checks aren't offset by its transform.
    await page.locator('#comment-5001').evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));

    await page.getByRole('button', { name: /16 replies/i }).click();
    await expect(page.getByText('child_15')).toBeAttached();

    // Scroll down until #comment-5001 sits at top ≈ 20px (visible, inside [0, headerHeight))
    // and useScrollDirection has translated .app-header completely offscreen.
    await page.evaluate(() => {
      const row = document.getElementById('comment-5001')!;
      window.scrollBy(0, row.getBoundingClientRect().top - 20);
    });
    await expect
      .poll(() => page.evaluate(() => document.querySelector('.app-header')!.getBoundingClientRect().bottom))
      .toBeLessThanOrEqual(1);

    const before = await page.evaluate(() => ({
      scrollY: window.scrollY,
      top: document.getElementById('comment-5001')!.getBoundingClientRect().top,
    }));
    expect(before.top).toBeGreaterThanOrEqual(15);
    expect(before.top).toBeLessThanOrEqual(25);

    // Click the visible upper section of the collapse rail directly via mouse
    // coordinates so Playwright doesn't auto-scroll the tall rail button into view
    // (which would itself scroll upward and reveal .app-header).
    const railPoint = await page.locator('#comment-5001 > .tree-trunk > .tree-trunk-collapse').evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + 20 };
    });
    await page.mouse.click(railPoint.x, railPoint.y);
    await expect(page.getByText('child_15')).not.toBeVisible();

    // Give rAF / transition time to fire if an unintended upward scroll occurred.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const after = await page.evaluate(() => ({
      scrollY: window.scrollY,
      top: document.getElementById('comment-5001')!.getBoundingClientRect().top,
      headerBottom: document.querySelector('.app-header')!.getBoundingClientRect().bottom,
    }));
    expect(Math.abs(after.scrollY - before.scrollY)).toBeLessThanOrEqual(1);
    expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(1);
    expect(after.headerBottom).toBeLessThanOrEqual(1);
  });
});

test.describe('Item Detail - Poll option on a phone', () => {
  test.use({ viewport: { width: 375, height: 667 }, hasTouch: true });

  test.beforeEach(async ({ page }) => {
    await setupApiMocks(page);
    // Registered last, so it wins over setupApiMocks' handler.
    await page.routeWebSocket(FIREBASE_WS_PATTERN, createFirebaseWsHandler({ itemOverrides: pollItems }));
  });

  // The swipe viewer only holds stories, so a poll option opens as a page.
  test('opens as a page that links to its poll', async ({ page }) => {
    await page.goto('/#/item/126810');

    await expect(page.getByText('Yes, ban them', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('swipe-container')).toHaveCount(0);

    await page.getByRole('link', { name: 'Poll: Ban Polls?' }).click();
    await expect(page).toHaveURL(/\/item\/126809$/);
    await expect(page.getByRole('region', { name: 'Poll options' }).getByRole('listitem')).toHaveCount(2);
  });
});
