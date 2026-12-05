import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { render } from '../test/test-utils';
import { SwipeStoryViewer, SwipeStoryViewerCore } from './SwipeStoryViewer';
import { createStoryItem } from '../test/factories';
import {
  clearViewed,
  clearViewedTimes,
  clearSessionViewed,
  addToSessionViewed,
  getSessionViewedIds,
  VIEWED_DETAIL_TIMES_KEY,
} from '../utils/viewedItems';
import { saveSwipePosition, readSwipePosition } from '../utils/swipePosition';
import { saveListSessionState } from '../utils/itemCache';
import { fetchItemOnly, fetchTopStories } from '../api/hn';
import type * as HnApi from '../api/hn';
import type { LocationState } from '../types';

// The panel wrapper (with data-item-id) is rendered by SwipeStoryViewerCore
// itself, so stub the heavy detail child to keep these tests focused on the
// mount-snapshot filtering and free of its data-fetching / async state.
vi.mock('./FullScreenItem', () => ({
  FullScreenItem: ({ itemId }: { itemId: number }) => <div data-testid="fsi">{itemId}</div>,
  FullScreenItemSkeletonPanel: () => <div data-testid="fsi-skeleton" />,
}));

// Spy on the out-of-feed injection fetch so restore tests can assert it is NOT
// triggered for a story already held in the snapshot. A never-resolving promise
// keeps it inert if it were ever (incorrectly) called.
vi.mock('../api/hn', async (importOriginal) => ({
  ...(await importOriginal<typeof HnApi>()),
  fetchItemOnly: vi.fn(() => new Promise(() => { /* never resolves */ })),
  fetchTopStories: vi.fn(),
}));

vi.mock('../hooks/usePrefetchSections', () => ({ usePrefetchSections: vi.fn() }));

// Swipes commit synchronously under reduced motion, without the Web Animations
// API that jsdom lacks.
vi.mock('../utils/prefersReducedMotion', () => ({ prefersReducedMotion: () => true }));

Object.defineProperty(window, 'innerWidth', { value: 375, writable: true });

/** One leftward swipe across most of the panel: moves to the next panel. */
function swipeToNext() {
  const container = screen.getByTestId('swipe-container');
  const fire = (type: string, clientX: number) => {
    const touch = { identifier: 1, target: container, clientX, clientY: 300 };
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [touch] });
    Object.defineProperty(event, 'changedTouches', { value: [touch] });
    act(() => {
      container.dispatchEvent(event);
    });
  };
  fire('touchstart', 300);
  fire('touchmove', 60);
  fire('touchend', 60);
}

function activePanel(): Element | null {
  return screen.getByTestId('swipe-container').querySelector(':scope > .active');
}

beforeEach(() => {
  Element.prototype.scrollTo = vi.fn();
  window.scrollTo = vi.fn();
});

describe('SwipeStoryViewerCore', () => {
  it('uses swipe-mode viewport centering for empty states', () => {
    render(
      <SwipeStoryViewerCore
        stories={[]}
        loading={false}
        error={null}
        hasMore={false}
        loadMore={vi.fn().mockResolvedValue(undefined)}
        backState={{ fromUser: 'levhawk' }}
        titleFallback="Submissions by levhawk"
        emptyTitle={'No submissions found by "levhawk"'}
      />,
    );

    const title = screen.getByRole('heading', {
      name: 'No submissions found by "levhawk"',
    });

    expect(title.closest('div')).toHaveClass('swipe-state-center');
  });

  it('refuses to inject a poll option as a story', async () => {
    vi.mocked(fetchItemOnly).mockResolvedValueOnce({
      id: 126810, type: 'pollopt', text: 'Yes, ban them', points: 30, author: 'pg', createdAt: 1204403652000, poll: 126809,
    });

    render(
      <SwipeStoryViewerCore
        stories={[]}
        loading={false}
        error={null}
        hasMore={false}
        loadMore={vi.fn().mockResolvedValue(undefined)}
        initialItemId="126810"
        backState={{ from: 'top' }}
      />,
    );

    expect(await screen.findByRole('heading', { name: 'This item is not a story' })).toBeInTheDocument();
    expect(screen.queryByTestId('fsi')).not.toBeInTheDocument();
    expect(document.title).toBe('Item not available | HackerTok');
  });
});

describe('SwipeStoryViewerCore — mount-snapshot filtering', () => {
  const baseProps = {
    loading: false,
    error: null,
    hasMore: false,
    loadMore: vi.fn().mockResolvedValue(undefined),
    backState: { fromUser: 'test' },
  };

  beforeEach(() => {
    clearViewed();
    clearViewedTimes();
    clearSessionViewed();
  });

  // Seed the detail-times map directly: markViewedWithTime would also add the
  // id to the session set, which is the exact dimension under test here.
  function seedRecentlyViewed(ids: number[]) {
    const future = Date.now() + 10 * 60 * 60 * 1000; // inside the 12h window
    const map = Object.fromEntries(ids.map((id) => [String(id), future]));
    localStorage.setItem(VIEWED_DETAIL_TIMES_KEY, JSON.stringify(map));
  }

  function renderedPanelIds(): string[] {
    return screen
      .getAllByTestId('swipe-panel')
      .map((el) => el.getAttribute('data-item-id') ?? '');
  }

  it('keeps a recently-viewed story that was also viewed THIS session', () => {
    const stories = [
      createStoryItem({ id: 1, title: 'A' }),
      createStoryItem({ id: 2, title: 'B' }),
      createStoryItem({ id: 3, title: 'C' }),
    ];
    seedRecentlyViewed([1, 2]); // both still inside their hide window
    addToSessionViewed(1);      // ...but #1 was seen this session

    render(<SwipeStoryViewerCore {...baseProps} stories={stories} />);

    // #1 stays (session-exempt), #2 is filtered out, #3 was never viewed.
    expect(renderedPanelIds()).toEqual(['1', '3']);
  });

  it('falls back to the full list when every story is filtered out', () => {
    const stories = [
      createStoryItem({ id: 1, title: 'A' }),
      createStoryItem({ id: 2, title: 'B' }),
      createStoryItem({ id: 3, title: 'C' }),
    ];
    seedRecentlyViewed([1, 2, 3]); // all hidden, none seen this session

    render(<SwipeStoryViewerCore {...baseProps} stories={stories} />);

    // An empty feed is never shown — the fallback restores the full list.
    expect(renderedPanelIds()).toEqual(['1', '2', '3']);
  });
});

describe('SwipeStoryViewerCore — swipe-position restore', () => {
  const baseProps = {
    loading: false,
    error: null,
    hasMore: false,
    loadMore: vi.fn().mockResolvedValue(undefined),
  };

  beforeEach(() => {
    clearViewed();
    clearViewedTimes();
    clearSessionViewed();
    sessionStorage.clear();
    vi.clearAllMocks();
  });

  function renderedPanelIds(): string[] {
    return screen
      .getAllByTestId('swipe-panel')
      .map((el) => el.getAttribute('data-item-id') ?? '');
  }

  it('restores a deep story at its prior index with neighbors (not collapsed to index 0)', () => {
    // Simulate a reload of a non-top feed: the live `stories` is empty (the
    // in-memory cache is wiped) but the durable snapshot holds the neighborhood.
    const restoredStories = Array.from({ length: 21 }, (_, i) => createStoryItem({ id: 100 + i }));
    saveSwipePosition({
      viewer: { from: 'best' },
      storyId: 110,
      index: 10,
      scrollY: 0,
      stories: restoredStories,
    });

    render(
      <SwipeStoryViewerCore {...baseProps} stories={[]} initialItemId="110" backState={{ from: 'best' }} />,
    );

    const ids = renderedPanelIds();
    // The whole restored neighborhood is present, in its original order...
    expect(ids).toEqual(restoredStories.map((s) => String(s.id)));
    // ...with the landed story at its restored index, NOT forced to index 0.
    expect(ids[10]).toBe('110');
    expect(ids[0]).toBe('100');
  });

  it('restores a deep position in feed order (front stories stay at the front, not pushed behind)', () => {
    // Regression for the reorder bug: the snapshot is saved from the FULL list the
    // user swiped (front → anchor), and after a reload the live feed comes back
    // restarting at the front. Prepending the snapshot must preserve feed order — the
    // live front-stories are dups that drop out, so nothing gets shoved behind the
    // anchor (previously a centered window stored only [anchor±R], pushing 0..anchor-R
    // after it).
    const fullList = Array.from({ length: 31 }, (_, i) => createStoryItem({ id: i }));
    saveSwipePosition({
      viewer: { from: 'top' },
      storyId: 25,
      index: 25,
      scrollY: 0,
      stories: fullList,
    });

    // After a reload the live feed restarts at page 0 (only the front of the list).
    const liveFront = Array.from({ length: 20 }, (_, i) => createStoryItem({ id: i }));

    render(
      <SwipeStoryViewerCore {...baseProps} stories={liveFront} initialItemId="25" backState={{ from: 'top' }} />,
    );

    const ids = renderedPanelIds().map(Number);
    // Strictly ascending from the front — no front block reordered past the anchor.
    expect(ids[0]).toBe(0);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    // The anchor sits at its true position, after the full front scrollback.
    expect(ids[25]).toBe(25);
  });

  it('does not re-fetch a restored story (no injection fetch / error screen)', () => {
    const restoredStories = Array.from({ length: 5 }, (_, i) => createStoryItem({ id: 200 + i }));
    saveSwipePosition({
      viewer: { from: 'top' },
      storyId: 202,
      index: 2,
      scrollY: 0,
      stories: restoredStories,
    });

    render(
      <SwipeStoryViewerCore {...baseProps} stories={[]} initialItemId="202" backState={{ from: 'top' }} />,
    );

    // The story is served from the snapshot, so the out-of-feed fetch is skipped
    // and the good list renders rather than the injected-error screen.
    expect(fetchItemOnly).not.toHaveBeenCalled();
    expect(screen.getByTestId('swipe-container')).toBeInTheDocument();
    expect(renderedPanelIds()).toContain('202');
  });

  it('ignores a snapshot saved by a different viewer (no false restore)', () => {
    // Snapshot was written in the domain viewer, but we mount the top feed.
    const restoredStories = Array.from({ length: 5 }, (_, i) => createStoryItem({ id: 300 + i }));
    saveSwipePosition({
      viewer: { fromDomain: 'example.com' },
      storyId: 302,
      index: 2,
      scrollY: 0,
      stories: restoredStories,
    });

    const liveStories = [
      createStoryItem({ id: 302, title: 'Live 302' }),
      createStoryItem({ id: 9, title: 'Other' }),
    ];

    render(
      <SwipeStoryViewerCore {...baseProps} stories={liveStories} initialItemId="302" backState={{ from: 'top' }} />,
    );

    // sameViewer fails (domain snapshot vs top feed) → not restoring → the
    // restored-only neighbors (300, 301, 303, 304) must NOT be seeded.
    const ids = renderedPanelIds();
    expect(ids).not.toContain('300');
    expect(ids).not.toContain('304');
  });

  it('regression: a fresh direct link with no snapshot still anchors the story to index 0', () => {
    // No snapshot in sessionStorage and no location.state → fresh shared link.
    const stories = [
      createStoryItem({ id: 1, title: 'A' }),
      createStoryItem({ id: 2, title: 'B' }),
      createStoryItem({ id: 3, title: 'C' }),
      createStoryItem({ id: 4, title: 'D' }),
    ];

    render(
      <SwipeStoryViewerCore {...baseProps} stories={stories} initialItemId="3" backState={{ from: 'top' }} />,
    );

    // Story #3 is anchored to index 0 — today's behavior, unchanged.
    expect(renderedPanelIds()[0]).toBe('3');
  });

  it('shows a linked out-of-feed story once after the feed loads its own copy', async () => {
    vi.mocked(fetchItemOnly).mockResolvedValueOnce(createStoryItem({ id: 50 }));
    const feed = [createStoryItem({ id: 1 }), createStoryItem({ id: 2 })];
    const { rerender } = render(
      <SwipeStoryViewerCore {...baseProps} stories={feed} initialItemId="50" backState={{ from: 'top' }} />,
    );
    await waitFor(() => expect(renderedPanelIds()).toEqual(['50', '1', '2']));
    // Touches are ignored while the landing jump settles.
    await act(() => new Promise(resolve => setTimeout(resolve, 60)));
    swipeToNext();
    expect(activePanel()?.getAttribute('data-item-id')).toBe('1');

    // The swipe moved the URL to story 1, and a later page brought story 50
    // into the feed.
    rerender(
      <SwipeStoryViewerCore
        {...baseProps}
        stories={[...feed, createStoryItem({ id: 50 })]}
        initialItemId="1"
        backState={{ from: 'top' }}
      />,
    );

    expect(renderedPanelIds()).toEqual(['50', '1', '2']);
  });

  it('persists a snapshot of the current story when the page hides', () => {
    const stories = [
      createStoryItem({ id: 1, title: 'A' }),
      createStoryItem({ id: 2, title: 'B' }),
      createStoryItem({ id: 3, title: 'C' }),
    ];

    render(
      <SwipeStoryViewerCore {...baseProps} stories={stories} backState={{ from: 'top' }} />,
    );

    // Nothing is written until the page is actually hidden.
    expect(readSwipePosition()).toBeNull();

    window.dispatchEvent(new Event('pagehide'));

    const saved = readSwipePosition();
    expect(saved).not.toBeNull();
    expect(saved!.viewer).toEqual({ from: 'top' });
    // currentIndex is 0 (no anchor), so the landed story is the first one.
    expect(saved!.storyId).toBe(1);
    expect(saved!.stories.map((s) => s.id)).toEqual([1, 2, 3]);
  });

  it('consumes (clears) the snapshot once the restore scroll is applied', () => {
    const restoredStories = Array.from({ length: 5 }, (_, i) => createStoryItem({ id: 400 + i }));
    saveSwipePosition({
      viewer: { from: 'top' },
      storyId: 402,
      index: 2,
      scrollY: 0,
      stories: restoredStories,
    });
    expect(readSwipePosition()).not.toBeNull();

    render(
      <SwipeStoryViewerCore {...baseProps} stories={[]} initialItemId="402" backState={{ from: 'top' }} />,
    );

    // scroll-init located the story and consumed the one-shot snapshot so a later
    // unrelated reload can't replay it.
    expect(readSwipePosition()).toBeNull();
  });

  it('falls back to the saved index (and still consumes) when the story id is not locatable', () => {
    // Drifted/corrupted snapshot: storyId is absent from the stored stories, so
    // findIndex(storyId) would miss. Written directly to break the normally
    // guaranteed storyId-in-stories invariant.
    const restoredStories = [
      createStoryItem({ id: 500 }),
      createStoryItem({ id: 501 }),
      createStoryItem({ id: 502 }),
    ];
    saveSwipePosition({
      viewer: { from: 'top' },
      storyId: 999,
      index: 1,
      scrollY: 0,
      stories: restoredStories,
    });

    render(
      <SwipeStoryViewerCore {...baseProps} stories={[]} initialItemId="999" backState={{ from: 'top' }} />,
    );

    // Without the index fallback findIndex(999) === -1 would skip the restore and
    // leave the snapshot intact; the fallback resolves the index and clears it.
    expect(readSwipePosition()).toBeNull();
  });

  it('dedupes the restored window against an overlapping live feed (restored order first, no dup ids)', () => {
    // Main-feed reload model: the live feed is rebuilt from the localStorage cache
    // and overlaps the restored window. Restored stories must come first, live-only
    // extras append after, and no id may appear twice (panels key on story.id, so a
    // duplicate id breaks rendering).
    const restoredStories = Array.from({ length: 5 }, (_, i) => createStoryItem({ id: 700 + i }));
    saveSwipePosition({
      viewer: { from: 'top' },
      storyId: 702,
      index: 2,
      scrollY: 0,
      stories: restoredStories,
    });

    // Live feed shares 700–702 (overlap) and adds one fresh id (800).
    const liveStories = [
      createStoryItem({ id: 700 }),
      createStoryItem({ id: 701 }),
      createStoryItem({ id: 702 }),
      createStoryItem({ id: 800 }),
    ];

    render(
      <SwipeStoryViewerCore {...baseProps} stories={liveStories} initialItemId="702" backState={{ from: 'top' }} />,
    );

    const ids = renderedPanelIds();
    expect(ids).toEqual(['700', '701', '702', '703', '704', '800']);
    expect(new Set(ids).size).toBe(ids.length); // no duplicates
    expect(ids[2]).toBe('702'); // restored story stays at its prior index
  });

  it('keeps restored neighbors that are in the recently-viewed hide set', () => {
    // Neighbors viewed in a prior (but still recent) session sit in the localStorage
    // hide set without being in the session set. The restored-id exemption must keep
    // them so the restored neighborhood does not collapse on reload.
    const restoredStories = Array.from({ length: 5 }, (_, i) => createStoryItem({ id: 600 + i }));
    saveSwipePosition({
      viewer: { from: 'top' },
      storyId: 602,
      index: 2,
      scrollY: 0,
      stories: restoredStories,
    });

    // Mark two restored neighbors as recently-viewed (localStorage hide window),
    // WITHOUT adding them to the session set — must be set before mount.
    const future = Date.now() + 10 * 60 * 60 * 1000;
    localStorage.setItem(
      VIEWED_DETAIL_TIMES_KEY,
      JSON.stringify({ '600': future, '601': future }),
    );

    render(
      <SwipeStoryViewerCore {...baseProps} stories={[]} initialItemId="602" backState={{ from: 'top' }} />,
    );

    // Without the exemption, 600 & 601 would be filtered out; they must remain.
    expect(renderedPanelIds()).toEqual(['600', '601', '602', '603', '604']);
  });

  it('restores the saved vertical scroll offset when consuming the snapshot', () => {
    const restoredStories = Array.from({ length: 5 }, (_, i) => createStoryItem({ id: 900 + i }));
    saveSwipePosition({
      viewer: { from: 'top' },
      storyId: 902,
      index: 2,
      scrollY: 240,
      stories: restoredStories,
    });

    render(
      <SwipeStoryViewerCore {...baseProps} stories={[]} initialItemId="902" backState={{ from: 'top' }} />,
    );

    expect(window.scrollTo).toHaveBeenCalledWith(0, 240);
  });

  it('persists a snapshot on visibilitychange → hidden', () => {
    const stories = [createStoryItem({ id: 1 }), createStoryItem({ id: 2 })];

    render(
      <SwipeStoryViewerCore {...baseProps} stories={stories} backState={{ from: 'top' }} />,
    );

    expect(readSwipePosition()).toBeNull();

    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    try {
      document.dispatchEvent(new Event('visibilitychange'));
    } finally {
      delete (document as { visibilityState?: unknown }).visibilityState;
    }

    const saved = readSwipePosition();
    expect(saved?.storyId).toBe(1);
    expect(saved?.viewer).toEqual({ from: 'top' });
  });

  it('does not throw when the tab is hidden and shown with site storage blocked', () => {
    const stories = [createStoryItem({ id: 1 }), createStoryItem({ id: 2 })];
    render(
      <SwipeStoryViewerCore {...baseProps} stories={stories} backState={{ from: 'top' }} />,
    );

    // Blocking site data makes the `sessionStorage` getter itself throw.
    const storage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')!;
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      get() { throw new DOMException('Access is denied for this document.', 'SecurityError'); },
    });
    const onError = vi.fn((event: ErrorEvent) => event.preventDefault());
    window.addEventListener('error', onError);
    const showTab = (state: 'hidden' | 'visible') => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
    };
    // Opening the feed scrolled to the top already; only the restore counts.
    vi.mocked(window.scrollTo).mockClear();
    try {
      showTab('hidden');
      showTab('visible');
    } finally {
      window.removeEventListener('error', onError);
      Object.defineProperty(globalThis, 'sessionStorage', storage);
      delete (document as { visibilityState?: unknown }).visibilityState;
    }

    expect(onError).not.toHaveBeenCalled();
    expect(window.scrollTo).toHaveBeenLastCalledWith(0, 0);
  });

  it('restores the offset within the story when the tab comes back over 30 minutes later', () => {
    const stories = [createStoryItem({ id: 1 }), createStoryItem({ id: 2 })];
    render(<SwipeStoryViewerCore {...baseProps} stories={stories} backState={{ from: 'top' }} />);

    const now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    const scrollY = Object.getOwnPropertyDescriptor(window, 'scrollY');
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 500 });
    const showTab = (state: 'hidden' | 'visible') => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
    };
    try {
      showTab('hidden');
      nowSpy.mockReturnValue(now + 31 * 60 * 1000);
      showTab('visible');
    } finally {
      nowSpy.mockRestore();
      if (scrollY) Object.defineProperty(window, 'scrollY', scrollY);
      else delete (window as { scrollY?: unknown }).scrollY;
      delete (document as { visibilityState?: unknown }).visibilityState;
    }

    expect(window.scrollTo).toHaveBeenLastCalledWith(0, 500);
  });

  it('persists a snapshot of the current story when the viewer unmounts', () => {
    const stories = [createStoryItem({ id: 1 }), createStoryItem({ id: 2 }), createStoryItem({ id: 3 })];

    const { unmount } = render(
      <SwipeStoryViewerCore {...baseProps} stories={stories} backState={{ from: 'top' }} />,
    );
    swipeToNext();
    expect(readSwipePosition()).toBeNull();

    unmount();

    const saved = readSwipePosition();
    expect(saved?.viewer).toEqual({ from: 'top' });
    expect(saved?.storyId).toBe(2);
    expect(saved?.index).toBe(1);
    expect(saved?.stories.map((s) => s.id)).toEqual([1, 2, 3]);
  });

  it('comes back to the same story after an in-app round trip, even when the feed only has its first page', () => {
    const firstPage = Array.from({ length: 3 }, (_, i) => createStoryItem({ id: 10 + i }));
    const secondPage = Array.from({ length: 3 }, (_, i) => createStoryItem({ id: 20 + i }));

    const { unmount } = render(
      <SwipeStoryViewerCore {...baseProps} stories={[...firstPage, ...secondPage]} backState={{ from: 'top' }} />,
    );
    for (let i = 0; i < 4; i++) swipeToNext();
    expect(activePanel()?.getAttribute('data-item-id')).toBe('21');
    unmount();

    // Back remounts the viewer at the story's URL with only the cached first page.
    render(
      <SwipeStoryViewerCore {...baseProps} stories={firstPage} initialItemId="21" backState={{ from: 'top' }} />,
    );

    expect(renderedPanelIds()).toEqual(['10', '11', '12', '20', '21', '22']);
    expect(activePanel()?.getAttribute('data-item-id')).toBe('21');
    expect(fetchItemOnly).not.toHaveBeenCalled();
  });

  it('keeps the position when another feed is opened in between (switching to Best, then Back)', () => {
    const firstPage = Array.from({ length: 3 }, (_, i) => createStoryItem({ id: 10 + i }));
    const secondPage = Array.from({ length: 3 }, (_, i) => createStoryItem({ id: 20 + i }));

    const top = render(
      <SwipeStoryViewerCore {...baseProps} stories={[...firstPage, ...secondPage]} backState={{ from: 'top' }} />,
    );
    for (let i = 0; i < 4; i++) swipeToNext();
    top.unmount();

    // Best opens fresh, then its viewer unmounts too and saves its own position.
    const bestStories = [createStoryItem({ id: 50 }), createStoryItem({ id: 51 })];
    const best = render(
      <SwipeStoryViewerCore {...baseProps} stories={bestStories} backState={{ from: 'best' }} />,
    );
    best.unmount();

    render(
      <SwipeStoryViewerCore {...baseProps} stories={firstPage} initialItemId="21" backState={{ from: 'top' }} />,
    );

    expect(renderedPanelIds()).toEqual(['10', '11', '12', '20', '21', '22']);
    expect(activePanel()?.getAttribute('data-item-id')).toBe('21');
  });

  it("drops a feed's old position when the feed is opened from its tab", () => {
    const stories = [createStoryItem({ id: 1 }), createStoryItem({ id: 2 })];
    saveSwipePosition({ viewer: { from: 'best' }, storyId: 1, index: 0, scrollY: 300, stories });
    saveSwipePosition({ viewer: { from: 'top' }, storyId: 2, index: 1, scrollY: 0, stories });

    render(<SwipeStoryViewerCore {...baseProps} stories={stories} backState={{ from: 'best' }} />);

    expect(readSwipePosition({ viewer: { from: 'best' } })).toBeNull();
    expect(readSwipePosition({ viewer: { from: 'top' } })?.storyId).toBe(2);
  });

  it('opens a feed from its tab at the top of the page', () => {
    const stories = [createStoryItem({ id: 1 }), createStoryItem({ id: 2 })];

    render(<SwipeStoryViewerCore {...baseProps} stories={stories} backState={{ from: 'best' }} />);

    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it('leaves the page where it is when the viewer opens on a story', () => {
    const stories = [createStoryItem({ id: 1 }), createStoryItem({ id: 2 })];

    render(
      <SwipeStoryViewerCore {...baseProps} stories={stories} initialItemId="1" backState={{ from: 'best' }} />,
    );

    expect(window.scrollTo).not.toHaveBeenCalled();
  });
});

describe('SwipeStoryViewerCore — end-of-feed panel', () => {
  const stories = [createStoryItem({ id: 1 }), createStoryItem({ id: 2 })];
  const backState: LocationState = { from: 'top' };
  const baseProps = {
    stories,
    hasMore: true,
    loadMore: vi.fn().mockResolvedValue(undefined),
    backState,
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it('lets a swipe land on the loading panel after the last story', () => {
    render(<SwipeStoryViewerCore {...baseProps} loading error={null} />);

    swipeToNext();
    swipeToNext();

    expect(activePanel()).toBe(screen.getByTestId('swipe-panel-loading'));
  });

  it('lets a swipe land on the error panel, where Try Again is', async () => {
    vi.useFakeTimers();
    render(<SwipeStoryViewerCore {...baseProps} loading={false} error="Network error" />);
    // Auto-retry runs its backoff before the trailing panel turns into the error.
    for (const ms of [2000, 4000, 8000]) {
      await act(() => vi.advanceTimersByTimeAsync(ms));
    }

    swipeToNext();
    swipeToNext();

    const panel = activePanel() as HTMLElement;
    expect(panel).toBe(screen.getByTestId('swipe-container').lastElementChild);
    expect(within(panel).getByRole('button', { name: 'Try Again' })).toBeInTheDocument();
  });

  it('falls back to the last story when the trailing panel goes away', () => {
    const { rerender } = render(<SwipeStoryViewerCore {...baseProps} loading error={null} />);
    swipeToNext();
    swipeToNext();

    // The load finished without new stories and the feed ended.
    rerender(<SwipeStoryViewerCore {...baseProps} loading={false} error={null} hasMore={false} />);

    expect(screen.queryByTestId('swipe-panel-loading')).not.toBeInTheDocument();
    expect(activePanel()?.getAttribute('data-item-id')).toBe('2');
  });
});

describe('SwipeStoryViewerCore — viewed marks on landing', () => {
  const baseProps = {
    loading: false,
    error: null,
    hasMore: false,
    loadMore: vi.fn().mockResolvedValue(undefined),
  };

  beforeEach(() => {
    clearViewed();
    clearViewedTimes();
    clearSessionViewed();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const markedIds = () =>
    Object.keys(JSON.parse(localStorage.getItem(VIEWED_DETAIL_TIMES_KEY) ?? '{}') as Record<string, number>).map(Number);

  it('marks only the restored story, not the first one it jumps past', () => {
    const stories = Array.from({ length: 21 }, (_, i) => createStoryItem({ id: 100 + i }));
    saveSwipePosition({ viewer: { from: 'best' }, storyId: 110, index: 10, scrollY: 0, stories });

    render(<SwipeStoryViewerCore {...baseProps} stories={[]} initialItemId="110" backState={{ from: 'best' }} />);

    expect(activePanel()?.getAttribute('data-item-id')).toBe('110');
    expect(markedIds()).toEqual([110]);
    expect([...getSessionViewedIds()]).toEqual([110]);
  });

  it('marks only the story Back returns to, not a new first story', () => {
    const stories = [1, 2, 3, 4, 5].map(id => createStoryItem({ id }));

    render(
      <SwipeStoryViewerCore {...baseProps} stories={stories} initialItemId="4" backState={{ from: 'top' }} />,
      { initialEntries: [{ pathname: '/item/4', state: { from: 'top' } }] },
    );

    expect(activePanel()?.getAttribute('data-item-id')).toBe('4');
    expect(markedIds()).toEqual([4]);
  });

  it('marks the story Back returns to when the feed arrives after mount', () => {
    const stories = [1, 2, 3, 4, 5].map(id => createStoryItem({ id }));
    const backState: LocationState = { from: 'top' };
    const props = { ...baseProps, initialItemId: '4', backState };
    const entries = { initialEntries: [{ pathname: '/item/4', state: { from: 'top' } }] };

    const { rerender } = render(<SwipeStoryViewerCore {...props} stories={[]} loading />, entries);
    rerender(<SwipeStoryViewerCore {...props} stories={stories} />);

    expect(activePanel()?.getAttribute('data-item-id')).toBe('4');
    expect(markedIds()).toEqual([4]);
  });

  it('marks the stories a reader swipes to after landing', () => {
    vi.useFakeTimers();
    const stories = [1, 2, 3, 4, 5].map(id => createStoryItem({ id }));

    render(
      <SwipeStoryViewerCore {...baseProps} stories={stories} initialItemId="2" backState={{ from: 'top' }} />,
      { initialEntries: [{ pathname: '/item/2', state: { from: 'top' } }] },
    );
    // Touches are ignored while the landing jump settles.
    act(() => {
      vi.advanceTimersByTime(50);
    });
    swipeToNext();

    expect(activePanel()?.getAttribute('data-item-id')).toBe('3');
    expect(markedIds().sort((a, b) => a - b)).toEqual([2, 3]);
  });

  it('marks the first story when the viewer opens on it', () => {
    const stories = [1, 2, 3].map(id => createStoryItem({ id }));

    render(<SwipeStoryViewerCore {...baseProps} stories={stories} backState={{ from: 'top' }} />);

    expect(markedIds()).toEqual([1]);
  });
});

describe('SwipeStoryViewerCore — stepping without the gesture', () => {
  it('moves between stories from the offscreen buttons and the arrow keys, saying where it landed', () => {
    const stories = [
      createStoryItem({ id: 1, title: 'First' }),
      createStoryItem({ id: 2, title: 'Second' }),
    ];
    render(
      <SwipeStoryViewerCore
        stories={stories}
        loading={false}
        error={null}
        hasMore={false}
        loadMore={vi.fn().mockResolvedValue(undefined)}
        backState={{ from: 'top' }}
      />,
    );
    const previous = screen.getByRole('button', { name: 'Previous story' });
    const next = screen.getByRole('button', { name: 'Next story' });
    const status = screen.getByRole('status');

    expect(previous).toHaveAttribute('aria-disabled', 'true');
    expect(status).toHaveTextContent('');

    act(() => {
      next.click();
    });
    expect(activePanel()?.getAttribute('data-item-id')).toBe('2');
    expect(status).toHaveTextContent('Story 2: Second');
    expect(next).toHaveAttribute('aria-disabled', 'true');

    act(() => {
      next.click();
    });
    expect(activePanel()?.getAttribute('data-item-id')).toBe('2');

    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(activePanel()?.getAttribute('data-item-id')).toBe('1');
    expect(status).toHaveTextContent('Story 1: First');
  });

  const renderStories = () => render(
    <SwipeStoryViewerCore
      stories={[1, 2, 3].map(id => createStoryItem({ id }))}
      loading={false}
      error={null}
      hasMore={false}
      loadMore={vi.fn().mockResolvedValue(undefined)}
      backState={{ from: 'top' }}
    />,
  );
  const press = (target: Element, key: string, repeat = false) => act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true }));
  });

  it('leaves the arrow keys to a code block that scrolls sideways', () => {
    renderStories();
    const codeBlock = (width: number) => {
      const pre = document.createElement('pre');
      Object.defineProperties(pre, { clientWidth: { value: 300 }, scrollWidth: { value: width } });
      within(activePanel() as HTMLElement).getByTestId('fsi').append(pre);
      return pre;
    };

    press(codeBlock(900), 'ArrowRight');
    expect(activePanel()?.getAttribute('data-item-id')).toBe('1');

    press(codeBlock(300), 'ArrowRight');
    expect(activePanel()?.getAttribute('data-item-id')).toBe('2');
  });

  it('leaves the arrow keys to an open menu', () => {
    renderStories();
    // Stands in for the header's More tabs menu, portalled outside the viewer.
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    const item = document.createElement('div');
    item.setAttribute('role', 'menuitem');
    menu.append(item);
    document.body.append(menu);

    press(item, 'ArrowRight');
    expect(activePanel()?.getAttribute('data-item-id')).toBe('1');

    menu.remove();
    press(document.body, 'ArrowRight');
    expect(activePanel()?.getAttribute('data-item-id')).toBe('2');
  });

  it('steps once however long a key is held', () => {
    renderStories();

    press(document.body, 'ArrowRight');
    press(document.body, 'ArrowRight', true);
    press(document.body, 'ArrowRight', true);
    expect(activePanel()?.getAttribute('data-item-id')).toBe('2');

    // Each repeat of a held Enter would click the focused button again.
    const next = screen.getByRole('button', { name: 'Next story' });
    expect(fireEvent.keyDown(next, { key: 'Enter' })).toBe(true);
    expect(fireEvent.keyDown(next, { key: 'Enter', repeat: true })).toBe(false);
  });

  it('keeps focus in the stories when a key steps from inside one', () => {
    renderStories();
    // Stands in for a link in the story.
    const content = within(activePanel() as HTMLElement).getByTestId('fsi');
    content.tabIndex = 0;
    content.focus();

    press(content, 'ArrowRight');

    expect(activePanel()?.getAttribute('data-item-id')).toBe('2');
    // Not the panel landed on: that may be a loading one, about to give way.
    const stories = screen.getByRole('region', { name: 'Stories' });
    expect(document.activeElement).toBe(stories);

    screen.getByRole('button', { name: 'Next story' }).focus();
    expect(stories).not.toHaveAttribute('tabindex');
  });
});

describe('SwipeStoryViewer — opening a feed from an old cache', () => {
  // An hour-old cache, whose first story is second on HN now.
  const cachedIds = Array.from({ length: 12 }, (_, i) => i + 1);

  beforeEach(() => {
    localStorage.setItem('feed:top', JSON.stringify({
      stories: cachedIds.map(id => createStoryItem({ id })),
      timestamp: Date.now() - 3_600_000,
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for the refresh instead of keeping the cached first story', async () => {
    vi.mocked(fetchTopStories).mockResolvedValue([13, ...cachedIds].map(id => createStoryItem({ id })));
    render(<SwipeStoryViewer type="top" />);

    expect(screen.getByTestId('fsi-skeleton')).toBeInTheDocument();
    expect(screen.queryByTestId('fsi')).not.toBeInTheDocument();
    await waitFor(() => expect(activePanel()).toHaveAttribute('data-item-id', '13'));
  });

  it('shows the cache when the refresh fails', async () => {
    vi.mocked(fetchTopStories).mockRejectedValue(new Error('Failed to fetch'));
    render(<SwipeStoryViewer type="top" />);

    await waitFor(() => expect(activePanel()).toHaveAttribute('data-item-id', '1'));
  });

  it('refreshes a feed whose list was saved before its refresh landed', async () => {
    saveListSessionState('top', {
      scrollY: 0, storyIds: cachedIds, position: 0, seenIds: [], hasMore: true, phase: 'firebase', stale: true,
    });
    vi.mocked(fetchTopStories).mockResolvedValue([13, ...cachedIds].map(id => createStoryItem({ id })));
    render(<SwipeStoryViewer type="top" />);

    await waitFor(() => expect(activePanel()).toHaveAttribute('data-item-id', '13'));
  });

  it('shows the cache once the app goes offline, where the refresh never settles', () => {
    vi.mocked(fetchTopStories).mockReturnValue(new Promise(() => { /* never resolves */ }));
    render(<SwipeStoryViewer type="top" />);
    expect(screen.getByTestId('fsi-skeleton')).toBeInTheDocument();
    expect(screen.queryByTestId('fsi')).not.toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new Event('offline'));
    });

    expect(activePanel()).toHaveAttribute('data-item-id', '1');
  });

  it('shows the cache after three seconds when the refresh stalls online', () => {
    vi.useFakeTimers();
    vi.mocked(fetchTopStories).mockReturnValue(new Promise(() => { /* never resolves */ }));
    render(<SwipeStoryViewer type="top" />);

    act(() => {
      vi.advanceTimersByTime(2_999);
    });
    expect(screen.getByTestId('fsi-skeleton')).toBeInTheDocument();
    expect(screen.queryByTestId('fsi')).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(activePanel()).toHaveAttribute('data-item-id', '1');
  });
});
