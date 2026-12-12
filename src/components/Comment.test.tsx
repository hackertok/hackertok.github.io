import { screen, fireEvent } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render } from '../test/test-utils';
import { Comment, CommentTree } from './Comment';
import type { Comment as CommentType } from '../types';
import { createComment } from '../test/factories';

let reducedMotionValue = false;

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn((query: string) => ({
    matches: query.includes('reduced-motion') ? reducedMotionValue : false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    onchange: null,
    dispatchEvent: vi.fn(),
  })),
});

describe('Comment', () => {
  const mockComment = createComment({
    id: 1,
    author: 'testuser',
    text: '<p>This is a test comment</p>',
    createdAt: Date.now() - 3600000,
  });

  const mockCommentWithChildren = createComment({
    id: 2,
    author: 'parentuser',
    text: '<p>Parent comment</p>',
    createdAt: Date.now() - 7200000,
    children: [
      createComment({
        id: 3,
        author: 'childuser',
        text: '<p>Child comment</p>',
        createdAt: Date.now() - 3600000,
      }),
    ],
  });

  afterEach(() => {
    reducedMotionValue = false;
  });

  describe('rendering', () => {
    it('marks the byline chevron as aria-hidden', () => {
      render(<Comment comment={mockComment} />);

      const chevron = screen.getByText('›');
      expect(chevron).toHaveAttribute('aria-hidden', 'true');
    });

    it('sanitizes HTML content', () => {
      const commentWithScript = {
        ...mockComment,
        text: '<p>Safe text</p><script>alert("xss")</script>',
      };
      
      render(<Comment comment={commentWithScript} />);
      
      expect(screen.getByText('Safe text')).toBeInTheDocument();
      expect(screen.queryByText('alert')).not.toBeInTheDocument();
    });

    it('wraps the author byline in a link to /user/:author', () => {
      render(<Comment comment={mockComment} />);

      const authorLink = screen.getByRole('link', { name: 'testuser' });
      expect(authorLink).toHaveAttribute('href', '/user/testuser');
    });

    // The literal HN 'unknown' placeholder (degraded Algolia payloads) and
    // any empty-string fallback must render as a plain span — never a
    // link. See `isKnownAuthor` for the centralised guard rule.
    it.each([
      { label: 'literal "unknown"', author: 'unknown', id: 100 },
      { label: 'empty string', author: '', id: 101 },
    ])(
      'does not render an author link when the author is the $label',
      ({ author, id }) => {
        const guardedComment = createComment({
          id,
          author,
          text: '<p>Anonymous comment</p>',
          createdAt: Date.now() - 3600000,
        });
        render(<Comment comment={guardedComment} />);

        expect(
          screen.queryByRole('link', { name: 'unknown' }),
        ).not.toBeInTheDocument();
        expect(screen.getByText('unknown')).toBeInTheDocument();
      },
    );

    it('renders a deleted comment as a [deleted] row that keeps its replies', () => {
      const deleted = createComment({
        id: 300,
        author: '',
        text: '',
        deleted: true,
        children: [createComment({ id: 301, author: 'replier', text: '<p>Still here</p>' })],
      });
      render(<Comment comment={deleted} />);

      expect(screen.getByText('[deleted]')).toBeInTheDocument();
      expect(screen.queryByText('unknown')).not.toBeInTheDocument();
      expect(screen.queryByRole('link')).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /1 reply/ }));
      expect(screen.getByText('Still here')).toBeInTheDocument();
    });

    it('renders stub moderation/delay placeholders with muted stub styling', () => {
      for (const text of ['[flagged]', '[delayed]', '[dead]', '<p>[delayed]</p>']) {
        const { container, unmount } = render(
          <Comment comment={createComment({ id: 350, author: 'mod', text })} />,
        );
        expect(container.querySelector('.comment-content--stub')).not.toBeNull();
        unmount();
      }

      const { container } = render(
        <Comment comment={createComment({ id: 351, author: 'u', text: '<p>Not [flagged] only</p>' })} />,
      );
      expect(container.querySelector('.comment-content--stub')).toBeNull();
    });

    // OP badge must be a SIBLING (not child) of the author span/link so
    // the link's accessible name stays exactly the handle.
    it('renders an OP badge when storyAuthor matches comment.author', () => {
      render(<Comment comment={mockComment} storyAuthor="testuser" />);

      // Screen readers get "Original poster" as text; the visible "OP" is hidden from them.
      expect(screen.getByText('Original poster')).toBeInTheDocument();
      expect(screen.getByText('OP')).toHaveAttribute('aria-hidden', 'true');
    });

    it('does not render an OP badge when storyAuthor differs from comment.author', () => {
      render(<Comment comment={mockComment} storyAuthor="someone-else" />);

      expect(screen.queryByText('Original poster')).not.toBeInTheDocument();
      expect(screen.queryByText('OP')).not.toBeInTheDocument();
    });

    // 'unknown' story author must NOT decorate every fallback comment
    // author — without `isKnownAuthor(storyAuthor)`, 'unknown' === 'unknown'
    // would surface the badge for every anonymous comment.
    it.each([
      { label: 'literal "unknown"', storyAuthor: 'unknown' },
    ])(
      'does not render OP badge when storyAuthor is the $label',
      ({ storyAuthor }) => {
        const comment = createComment({
          id: 200,
          author: 'unknown',
          text: '<p>Anonymous</p>',
          createdAt: Date.now() - 3600000,
        });
        render(<Comment comment={comment} storyAuthor={storyAuthor} />);

        expect(screen.queryByText('Original poster')).not.toBeInTheDocument();
      },
    );

    // Regression: OP badge inside the Link would change its accessible
    // name to "<author>OP" and break every getByRole('link', { name }) assertion.
    it('keeps the author Link accessible name unchanged when OP', () => {
      render(<Comment comment={mockComment} storyAuthor="testuser" />);

      const link = screen.getByRole('link', { name: 'testuser' });
      expect(link).toHaveAttribute('href', '/user/testuser');
    });

    // The relative time IS the permalink — visible "X ago" text is the
    // link's accessible name. Replaces the old hover-revealed `#` glyph.
    it('wraps the relative time in a permalink to /item/<id>', () => {
      render(<Comment comment={mockComment} />);

      const timeEl = screen.getByText(/ago/i);
      const permalink = timeEl.closest('a');
      expect(permalink).not.toBeNull();
      expect(permalink).toHaveAttribute('href', '/item/1');
    });

    // Integration smoke test for the sanitize → dangerouslySetInnerHTML
    // path. utils/sanitize.test.ts covers sanitizeHtml exhaustively
    // (every URL family); this just pins that a rewritten link actually
    // reaches the rendered DOM via Comment.tsx.
    it.each([
      { kind: 'item', sourcePath: 'item?id=99999', expectedHref: '#/item/99999', expectedText: 'item:99999' },
    ])(
      'rewrites HN $kind links in the rendered DOM',
      ({ sourcePath, expectedHref, expectedText }) => {
        const sourceUrl = `https://news.ycombinator.com/${sourcePath}`;
        const commentWithHnLink = {
          ...mockComment,
          text: `<p>See <a href="${sourceUrl}">${sourceUrl}</a></p>`,
        };
        const { container } = render(<Comment comment={commentWithHnLink} />);
        const link = container.querySelector('.comment-content a');
        expect(link?.getAttribute('href')).toBe(expectedHref);
        expect(link?.textContent).toBe(expectedText);
      },
    );
  });

  describe('nested comments', () => {
    it('renders child comments after expanding replies', () => {
      render(<Comment comment={mockCommentWithChildren} />);
      
      expect(screen.getByText('Parent comment')).toBeInTheDocument();
      expect(screen.queryByText('Child comment')).not.toBeInTheDocument();
      
      fireEvent.click(screen.getByText(/1 reply/i));
      
      expect(screen.getByText('Child comment')).toBeInTheDocument();
    });

    it('applies indentation to child comments', () => {
      render(<Comment comment={mockCommentWithChildren} />);
      
      fireEvent.click(screen.getByText(/1 reply/i));
      
      const childComment = screen.getByText('childuser').closest('.tree-branch');
      expect(childComment).not.toBeNull();
    });

    it('collapses replies when trunk line is clicked', () => {
      render(<Comment comment={mockCommentWithChildren} />);
      
      fireEvent.click(screen.getByText(/1 reply/i));
      expect(screen.getByText('Child comment')).toBeInTheDocument();
      
      fireEvent.click(screen.getByRole('button', { name: /collapse replies/i }));
      expect(screen.queryByText('Child comment')).not.toBeInTheDocument();
      expect(screen.getByText(/1 reply/i)).toBeInTheDocument();
    });

    it('shows a visible Hide replies toggle when expanded and collapses on click', () => {
      render(<Comment comment={mockCommentWithChildren} />);

      expect(screen.queryByRole('button', { name: /hide replies/i })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /1 reply/i }));
      const hideButton = screen.getByRole('button', { name: /hide replies/i });
      expect(hideButton).toHaveAttribute('aria-expanded', 'true');
      hideButton.focus();

      fireEvent.click(hideButton);
      expect(screen.queryByText('Child comment')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /1 reply/i })).toHaveFocus();
    });

    describe('collapse scroll anchoring', () => {
      const rect = (top: number, height: number): DOMRect =>
        ({ top, bottom: top + height, height } as DOMRect);

      afterEach(() => {
        vi.restoreAllMocks();
      });

      it.each([
        {
          label: 'scrolled above viewport with no header',
          header: null,
          rowTop: -420,
          expectedScrollBy: -420,
        },
        {
          label: 'scrolled above viewport with hidden fixed header (reserves header height)',
          header: { position: 'fixed' as const, top: -53, height: 53 },
          rowTop: -300,
          expectedScrollBy: -353,
          swipePanel: true,
        },
        {
          label: 'scrolled above viewport with hidden sticky header (reserves header height)',
          header: { position: 'sticky' as const, top: -53, height: 53 },
          rowTop: -300,
          expectedScrollBy: -353,
          swipePanel: true,
        },
        {
          label: 'in [0, headerHeight) under hidden fixed header (stays put at top=20)',
          header: { position: 'fixed' as const, top: -53, height: 53 },
          rowTop: 20,
          expectedScrollBy: null,
        },
        {
          label: 'in [0, headerHeight) under hidden fixed header (stays put at top=45)',
          header: { position: 'fixed' as const, top: -53, height: 53 },
          rowTop: 45,
          expectedScrollBy: null,
        },
        {
          label: 'in [0, headerHeight) under visible fixed header (scrolls clear)',
          header: { position: 'fixed' as const, top: 0, height: 53 },
          rowTop: 20,
          expectedScrollBy: -33,
        },
        {
          label: 'in [0, headerHeight) when collapse clamps window.scrollY upward',
          header: { position: 'fixed' as const, top: -53, height: 53 },
          rowTop: 20,
          clampScrollY: [1200, 600] as const,
          expectedScrollBy: -33,
        },
        {
          label: 'scrolled above viewport with relative (in-flow desktop) header',
          header: { position: 'relative' as const, top: -800, height: 45 },
          rowTop: -420,
          expectedScrollBy: -420,
        },
        {
          label: 'already in view when collapsed via Hide replies',
          header: null,
          rowTop: 120,
          collapseBy: /hide replies/i,
          expectedScrollBy: null,
        },
      ])(
        '$label',
        ({ header: headerCfg, rowTop, swipePanel, clampScrollY, collapseBy = /collapse replies/i, expectedScrollBy }) => {
          const scrollBySpy = vi.spyOn(window, 'scrollBy').mockImplementation(() => { /* noop */ });
          let currentScrollY = clampScrollY?.[0] ?? 0;
          if (clampScrollY) {
            vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => currentScrollY);
          }

          const commentEl = swipePanel ? (
            <div className="swipe-snap-panel active">
              <Comment comment={mockCommentWithChildren} />
            </div>
          ) : (
            <Comment comment={mockCommentWithChildren} />
          );
          const { container } = render(
            <>
              {headerCfg && <header className="app-header" style={{ position: headerCfg.position }} />}
              {commentEl}
            </>,
          );

          if (headerCfg) {
            const header = container.querySelector<HTMLElement>('.app-header')!;
            vi.spyOn(header, 'getBoundingClientRect').mockReturnValue(rect(headerCfg.top, headerCfg.height));
          }

          fireEvent.click(screen.getByRole('button', { name: /1 reply/i }));
          const row = container.querySelector<HTMLElement>('#comment-2')!;
          vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => {
            if (clampScrollY) currentScrollY = clampScrollY[1];
            return rect(rowTop, 180);
          });

          fireEvent.click(screen.getByRole('button', { name: collapseBy }));
          expect(scrollBySpy.mock.calls).toEqual(
            expectedScrollBy === null ? [] : [[0, expectedScrollBy]],
          );
          expect(container.querySelector<HTMLElement>('.swipe-snap-panel')?.scrollTop ?? 0).toBe(0);
        },
      );
    });

    it('keeps keyboard focus on the replies toggle through expand and collapse', () => {
      render(<Comment comment={mockCommentWithChildren} />);
      const expander = screen.getByRole('button', { name: /1 reply/i });
      expander.focus();

      fireEvent.click(expander);
      const collapse = screen.getByRole('button', { name: /collapse replies/i });
      expect(collapse).toHaveFocus();

      fireEvent.click(collapse);
      expect(screen.getByRole('button', { name: /1 reply/i })).toHaveFocus();
    });

    it('shows direct children count, not total descendants', () => {
      const deepComment = createComment({
        id: 10,
        author: 'topuser',
        text: '<p>Top comment</p>',
        createdAt: Date.now() - 7200000,
        children: [
          createComment({
            id: 11,
            author: 'replyuser',
            text: '<p>Reply</p>',
            createdAt: Date.now() - 3600000,
            children: [
              createComment({
                id: 12,
                author: 'grandchild1',
                text: '<p>Grandchild 1</p>',
                createdAt: Date.now() - 1800000,
              }),
              createComment({
                id: 13,
                author: 'grandchild2',
                text: '<p>Grandchild 2</p>',
                createdAt: Date.now() - 900000,
              }),
            ],
          }),
        ],
      });
      
      render(<Comment comment={deepComment} />);
      
      expect(screen.getByText(/1 reply/i)).toBeInTheDocument();
    });
  });
});

describe('CommentTree', () => {
  const mockComments = [
    createComment({
      id: 1,
      author: 'user1',
      text: '<p>First comment</p>',
      createdAt: Date.now() - 3600000,
    }),
    createComment({
      id: 2,
      author: 'user2',
      text: '<p>Second comment</p>',
      createdAt: Date.now() - 7200000,
    }),
  ];

  it('renders multiple comments', () => {
    render(<CommentTree comments={mockComments} />);
    
    expect(screen.getByText('First comment')).toBeInTheDocument();
    expect(screen.getByText('Second comment')).toBeInTheDocument();
  });

  it('renders empty state for no comments', () => {
    render(<CommentTree comments={[]} />);
    
    expect(screen.getByText(/no comments yet/i)).toBeInTheDocument();
  });

  it('renders empty state for null comments', () => {
    render(<CommentTree comments={null as unknown as CommentType[]} />);
    
    expect(screen.getByText(/no comments yet/i)).toBeInTheDocument();
  });
});
