import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { screen, waitFor, fireEvent, act } from '@testing-library/react';
import { render } from '../test/test-utils';
import { Routes, Route } from 'react-router';
import { ItemDetail } from './ItemDetail';
import { http, HttpResponse, delay } from 'msw';
import { server } from '../mocks/server';
import { hnSdk } from '../api/hnSdk';
import { ALGOLIA_API } from '../config/api';
import { mockAlgoliaCommentItem } from '../mocks/handlers';
import type { FirebaseItem } from '../types';

const defaultItem: FirebaseItem = {
  id: 12345,
  title: 'Rust Is the Future of JavaScript Infrastructure',
  url: 'https://leerob.io/blog/rust',
  by: 'leerob',
  score: 284,
  time: Math.floor(Date.now() / 1000) - 3600,
  descendants: 137,
  kids: [1001, 1002, 1003, 1004],
  type: 'story',
};

// Render ItemDetail inside a route so useParams() resolves :id
function renderItemDetail(itemId: number) {
  return render(
    <Routes>
      <Route path="/item/:id" element={<ItemDetail />} />
    </Routes>,
    { initialEntries: [`/item/${itemId}`] }
  );
}

describe('ItemDetail', () => {
  beforeEach(() => {
    vi.spyOn(hnSdk, 'readItem').mockImplementation(async (id) => {
      if (Number(id) === 12345) return defaultItem;
      return null;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    server.resetHandlers();
  });

  describe('back-to-home action on not-found', () => {
    beforeEach(() => {
      vi.spyOn(hnSdk, 'readItem').mockResolvedValue(null);
    });

    it('links to / with "Back to Home" label', async () => {
      renderItemDetail(99999999);

      const link = await screen.findByRole('link', { name: /back to home/i });
      expect(link).toHaveAttribute('href', '/');
    });
  });

  it('shows a poll option on its own page, linked to its poll', async () => {
    vi.spyOn(hnSdk, 'readItem').mockImplementation(async (id) => (
      Number(id) === 126810
        ? { id: 126810, text: 'Yes, ban them<p>I&#x27;m tired of polls', by: 'pg', score: 30, time: 1204403652, poll: 126809, type: 'pollopt' }
        : { id: 126809, title: 'Poll: Ban Polls?', by: 'pg', score: 46, time: 1204403652, parts: [126810], type: 'poll' }
    ));
    renderItemDetail(126810);

    // Its paragraphs kept, as in a comment.
    expect((await screen.findByText('Yes, ban them')).innerHTML).toBe("Yes, ban them<p>I'm tired of polls</p>");
    expect(screen.getByText('30 points')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Poll: Ban Polls\?/ })).toHaveAttribute('href', '/item/126809');
    expect(document.title).toBe("Yes, ban them I'm tired of polls | HackerTok");
  });

  it('does not say "No comments yet." while the comments load', async () => {
    server.use(http.get(`${ALGOLIA_API}/search`, () => delay('infinite')));
    renderItemDetail(12345);

    await screen.findByRole('heading', { level: 1 });

    expect(screen.queryByText('No comments yet.')).not.toBeInTheDocument();
  });

  it('reveals the story header while its comments keep their skeleton', async () => {
    server.use(http.get(`${ALGOLIA_API}/search`, () => delay('infinite')));
    renderItemDetail(12345);

    const headerStage = (await screen.findByRole('heading', { level: 1 })).closest('.page-stage');
    // `fade-skeleton` lifts the stage CSS that holds its content at opacity 0.
    await waitFor(() => expect(headerStage).toHaveClass('fade-skeleton'));
    const commentsStage = headerStage?.nextElementSibling;
    expect(commentsStage).toHaveClass('page-stage');
    expect(commentsStage).not.toHaveClass('fade-skeleton');
    expect(commentsStage?.querySelector('.skeleton-overlay')).toBeInTheDocument();
  });

  it("holds a poll's header until its options arrive with the comments", async () => {
    vi.spyOn(hnSdk, 'readItem').mockImplementation(async (id) => (
      Number(id) === 126810
        ? { id: 126810, text: 'Yes, ban them', by: 'pg', score: 30, time: 1204403652, poll: 126809, type: 'pollopt' }
        : { id: 126809, title: 'Poll: Ban Polls?', by: 'pg', score: 46, time: 1204403652, parts: [126810], type: 'poll' }
    ));
    let releaseComments: (() => void) | undefined;
    const commentsHeld = new Promise<void>(resolve => { releaseComments = resolve; });
    // Resolving to nothing falls through to the default handler.
    server.use(http.get(`${ALGOLIA_API}/search`, () => commentsHeld));
    renderItemDetail(126809);

    const headerStage = (await screen.findByRole('heading', { level: 1 })).closest('.page-stage');
    await act(() => new Promise(resolve => setTimeout(resolve, 100)));
    expect(headerStage).not.toHaveClass('fade-skeleton');

    releaseComments?.();
    await waitFor(() => expect(headerStage).toHaveClass('fade-skeleton'));
    expect(screen.getByText('Yes, ban them')).toBeInTheDocument();
  });

  describe('comments that keep failing', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('keeps the story on screen through every automatic comments retry', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let commentRequests = 0;
      server.use(
        http.get(`${ALGOLIA_API}/search`, () => {
          commentRequests++;
          return new HttpResponse(null, { status: 503 });
        }),
      );

      const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

      renderItemDetail(12345);

      await screen.findByRole('heading', { level: 1 });
      // The first load, then three retries 2s, 4s and 8s apart.
      for (let requests = 1; requests <= 4; requests++) {
        for (let step = 0; step < 100 && commentRequests < requests; step++) await advance(100);
        await advance(100);
        expect(commentRequests).toBe(requests);
        expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
      }

      for (let step = 0; step < 20 && !screen.queryByRole('button', { name: 'Retry' }); step++) await advance(100);
      const retry = screen.getByRole('button', { name: 'Retry' });
      expect(screen.getByText('Failed to load comments')).toBeInTheDocument();
      expect(screen.queryByText('Failed to load item')).not.toBeInTheDocument();
      expect(commentRequests).toBe(4);

      server.use(
        http.get(`${ALGOLIA_API}/search`, () => HttpResponse.json({
          hits: [{ objectID: '1001', author: 'patio11', comment_text: 'Loaded on retry', created_at_i: 1000, parent_id: 12345, story_id: 12345 }],
          nbHits: 1, page: 0, nbPages: 1, hitsPerPage: 200,
        })),
      );
      fireEvent.click(retry);

      expect(await screen.findByText('Loaded on retry')).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    });

    it('keeps a comment on screen through every automatic replies retry', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const text = 'The wasm-bindgen approach is really interesting.';
      vi.spyOn(hnSdk, 'readItem').mockImplementation(async (id) => (
        Number(id) === 1001
          ? { id: 1001, by: 'patio11', text, time: Math.floor(Date.now() / 1000) - 1800, parent: 12345, type: 'comment' }
          : defaultItem
      ));
      let repliesRequests = 0;
      server.use(
        http.get(`${ALGOLIA_API}/items/:id`, () => {
          repliesRequests++;
          return new HttpResponse(null, { status: 503 });
        }),
      );

      const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

      renderItemDetail(1001);

      await screen.findByText(text);
      // The first load, then three retries 2s, 4s and 8s apart.
      for (let requests = 1; requests <= 4; requests++) {
        for (let step = 0; step < 100 && repliesRequests < requests; step++) await advance(100);
        await advance(100);
        expect(repliesRequests).toBe(requests);
        expect(screen.getByText(text)).toBeInTheDocument();
      }

      for (let step = 0; step < 20 && !screen.queryByRole('button', { name: 'Retry' }); step++) await advance(100);
      const retry = screen.getByRole('button', { name: 'Retry' });
      expect(screen.getByText('Failed to load replies')).toBeInTheDocument();
      expect(screen.queryByText('Failed to load comment')).not.toBeInTheDocument();
      expect(screen.getByText('patio11')).toBeInTheDocument();
      expect(repliesRequests).toBe(4);

      server.use(
        http.get(`${ALGOLIA_API}/items/:id`, () => HttpResponse.json(mockAlgoliaCommentItem)),
      );
      fireEvent.click(retry);

      expect(await screen.findByText('tptacek')).toBeInTheDocument();
      expect(screen.getByText('patio11')).toBeInTheDocument();
    });
  });

  describe('comment detection', () => {
    it('renders CommentDetail when item.type is comment', async () => {
      vi.spyOn(hnSdk, 'readItem').mockImplementation(async (id) => {
        if (Number(id) === 1001) {
          return { id: 1001, by: 'patio11', text: 'The wasm-bindgen approach is really interesting.', time: Math.floor(Date.now() / 1000) - 1800, parent: 12345, type: 'comment' };
        }
        return { id: Number(id), title: 'Rust Is the Future of JavaScript Infrastructure', by: 'leerob', score: 284, time: Math.floor(Date.now() / 1000) - 3600, descendants: 137, type: 'story' };
      });

      server.use(
        http.get(`${ALGOLIA_API}/items/:id`, () => {
          return HttpResponse.json(mockAlgoliaCommentItem);
        }),
      );

      renderItemDetail(1001);

      await waitFor(() => {
        expect(screen.getByText('patio11')).toBeInTheDocument();
      });

      const parentLink = await screen.findByRole('link', { name: 'parent' });
      expect(parentLink).toBeInTheDocument();

      // "points" is item-specific — its absence proves we routed to
      // CommentDetail (not ItemArticle).
      expect(screen.queryByText(/points/)).not.toBeInTheDocument();
    });

    it('shows [flagged] for a killed comment before its own request returns', async () => {
      vi.spyOn(hnSdk, 'readItem').mockImplementation(async (id) => (
        Number(id) === 1001
          ? { id: 1001, by: 'patio11', text: 'Praise the iLord.', dead: true, time: Math.floor(Date.now() / 1000) - 1800, parent: 12345, type: 'comment' }
          : defaultItem
      ));
      server.use(
        http.get(`${ALGOLIA_API}/items/:id`, () => new Promise<never>(() => { /* never resolves */ })),
      );

      renderItemDetail(1001);

      expect(await screen.findByText('[flagged]')).toBeInTheDocument();
      expect(screen.queryByText('Praise the iLord.')).not.toBeInTheDocument();
    });
  });
});
