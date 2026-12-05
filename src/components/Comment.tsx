import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { flushSync } from 'react-dom';
import { Link } from 'react-router';
import { isKnownAuthor } from '../api/hn';
import { isStubCommentHtml, sanitizeHtml } from '../utils/sanitize';
import { OpWrap } from './AuthorByline';
import { StateView } from './StateView';
import { RelativeTime } from './RelativeTime';
import { decayDelay } from '../lib/staggerDelay';
import { metaPillClass } from '../lib/classes';
import type { Comment as CommentType } from '../types';

interface CommentProps {
  comment: CommentType;
  /** Story author for OP detection (forwarded recursively). */
  storyAuthor?: string;
  /** Cascade slot index for stagger animation. */
  stageIdx?: number;
}

// Memoized: the swipe viewer re-renders every mounted panel on each swipe.
export const Comment = memo(function Comment({ comment, storyAuthor = '', stageIdx }: CommentProps) {
  const [repliesExpanded, setRepliesExpanded] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const expandButtonRef = useRef<HTMLButtonElement>(null);
  const collapseButtonRef = useRef<HTMLButtonElement>(null);
  const moveFocusRef = useRef(false);

  // Each toggle unmounts the button that was pressed, which would drop focus
  // to <body>. If it had focus, hand it to the button that replaces it.
  // When collapsing a tall branch whose header scrolled out of view, anchor
  // the viewport back to the collapsed comment so the reader isn't dropped
  // onto unrelated threads below (mirrors PollOptions).
  const toggleReplies = (e: MouseEvent<HTMLButtonElement>, expanded: boolean) => {
    moveFocusRef.current = e.currentTarget === document.activeElement;
    if (expanded) {
      setRepliesExpanded(true);
      return;
    }

    const row = rowRef.current;
    // Both desktop and swipe viewers scroll `window` (`.swipe-snap-panel.active`
    // is normal document flow). When `.app-header` is fixed or sticky, reserve
    // its full height whenever we actually scroll up (since an upward scroll on
    // `< md` non-swipe reveals a hidden `-translate-y-full` header), but only
    // *trigger* anchoring against `headerHeight` if the header is currently
    // visible or browser scroll-clamping during collapse already scrolled up.
    // Otherwise a visible comment in `[0, headerHeight)` while the header is
    // hidden stays put instead of jumping or unexpectedly revealing the header.
    const header = document.querySelector<HTMLElement>('.app-header');
    const headerPos = header ? getComputedStyle(header).position : '';
    const headerRect =
      header && (headerPos === 'fixed' || headerPos === 'sticky')
        ? header.getBoundingClientRect()
        : null;
    const headerHeight = headerRect ? headerRect.height : 0;
    const headerVisible = headerRect ? headerRect.bottom > 1 : false;
    const scrollYBefore = window.scrollY;

    flushSync(() => setRepliesExpanded(false));

    if (!row) return;
    const topAfter = row.getBoundingClientRect().top;
    const willShowHeader = headerVisible || window.scrollY < scrollYBefore;
    const triggerTop = willShowHeader ? headerHeight : 0;
    if (topAfter < triggerTop && typeof window.scrollBy === 'function') {
      window.scrollBy(0, topAfter - headerHeight);
    }
  };

  useEffect(() => {
    if (!moveFocusRef.current) return;
    moveFocusRef.current = false;
    (repliesExpanded ? collapseButtonRef : expandButtonRef).current?.focus({ preventScroll: true });
  }, [repliesExpanded]);

  const sanitizedText = useMemo(
    () => comment.text ? sanitizeHtml(comment.text) : '',
    [comment.text]
  );

  const hasChildren = comment.children && comment.children.length > 0;

  const isStub = sanitizedText ? isStubCommentHtml(sanitizedText) : false;

  const contentBlock = sanitizedText ? (
    <div
      className={isStub ? 'comment-content comment-content--stub' : 'comment-content'}
      dangerouslySetInnerHTML={{ __html: sanitizedText }}
    />
  ) : null;

  const isOp = isKnownAuthor(storyAuthor) && comment.author === storyAuthor;

  // Top-level comments get a cascade slot (stagger-fade); nested
  // children appear instantly when the user expands a thread.
  const wrapperClass = stageIdx !== undefined ? 'py-2 comment-row stagger-fade' : 'py-2 comment-row';
  const wrapperStyle: CSSProperties | undefined =
    stageIdx !== undefined
      ? ({ '--stagger-delay': `${decayDelay(stageIdx)}ms` } as CSSProperties)
      : undefined;

  return (
    <div ref={rowRef} className={wrapperClass} style={wrapperStyle} id={`comment-${comment.id}`}>
      {/* Compact byline — lucide meta row is for the focal comment. */}
      <div className="flex items-center gap-2 text-sm text-muted-foreground mb-0.5 comment-byline">
        <span className="text-accent/80 text-base leading-none" aria-hidden="true">›</span>
        {comment.deleted ? (
          <span>[deleted]</span>
        ) : (
          <>
            {isOp ? (
              <OpWrap>
                <Link
                  to={`/user/${comment.author}`}
                  className="text-foreground hover:text-accent active:text-accent transition-colors"
                >
                  {comment.author}
                </Link>
              </OpWrap>
            ) : isKnownAuthor(comment.author) ? (
              <Link
                to={`/user/${comment.author}`}
                className="text-foreground hover:text-accent active:text-accent transition-colors"
              >
                {comment.author}
              </Link>
            ) : (
              <span className="text-foreground">
                {comment.author || 'unknown'}
              </span>
            )}
            <span className="text-muted-foreground">·</span>
            {/* Time IS the permalink (HN convention). `state.isComment:
                true` lets MobileStoryRoute short-circuit straight
                to SwipeCommentViewer without a resolver round-trip. */}
            <Link
              to={`/item/${comment.id}`}
              state={{ isComment: true }}
              className={metaPillClass}
            >
              <RelativeTime timestamp={comment.createdAt} />
            </Link>
          </>
        )}
      </div>

      {hasChildren ? (
        <div className="tree-trunk">
          {repliesExpanded && (
            <button
              ref={collapseButtonRef}
              type="button"
              className="tree-trunk-collapse"
              onClick={(e) => toggleReplies(e, false)}
              aria-expanded={true}
              aria-label="Collapse replies"
            />
          )}

          {contentBlock}

          {!repliesExpanded && (
            <div className="tree-branch tree-branch--last pt-2">
              {/* Replies expander — negative margin compensates padding for tree alignment. */}
              <button
                ref={expandButtonRef}
                type="button"
                onClick={(e) => toggleReplies(e, true)}
                className="inline-flex items-center gap-1.5 px-2 py-1 -mx-2 -my-1 rounded-lg text-sm text-muted-foreground hover:bg-muted hover:text-foreground active:bg-muted active:text-foreground transition-colors"
                aria-expanded={false}
              >
                <span className="inline-block rotate-90 text-accent/80 text-base leading-none" aria-hidden="true">›</span>
                {comment.children.length} {comment.children.length === 1 ? 'reply' : 'replies'}
              </button>
            </div>
          )}

          {/* Children re-mount on every expand (React's conditional render). */}
          {repliesExpanded && comment.children.map((child) => (
            <div key={child.id} className="tree-branch">
              <Comment comment={child} storyAuthor={storyAuthor} />
            </div>
          ))}

          {repliesExpanded && (
            <div className="tree-branch tree-branch--last tree-collapse-row pt-2">
              <button
                type="button"
                onClick={(e) => toggleReplies(e, false)}
                className="inline-flex items-center gap-1.5 px-2 py-1 -mx-2 -my-1 rounded-lg text-sm text-muted-foreground hover:bg-muted hover:text-foreground active:bg-muted active:text-foreground transition-colors"
                aria-expanded={true}
              >
                <span className="inline-block -rotate-90 text-accent/80 text-base leading-none" aria-hidden="true">›</span>
                Hide replies
              </button>
            </div>
          )}
        </div>
      ) : contentBlock ? (
        <div className="ml-[20px] pt-2">{contentBlock}</div>
      ) : null}
    </div>
  );
});

interface CommentTreeProps {
  comments: CommentType[];
  storyAuthor?: string;
  /**
   * Slot offset for the cascade. CommentsSection passes `1` (slot 0
   * is the story-header leader); CommentArticle inherits `0` so the
   * focal article doesn't burn slots already owned by the page cascade.
   */
  startIdx?: number;
}

export function CommentTree({ comments, storyAuthor = '', startIdx = 0 }: CommentTreeProps) {
  if (!comments || comments.length === 0) {
    return <StateView variant="empty" compact title="No comments yet." />;
  }

  return (
    <div className="space-y-0">
      {comments.map((comment, i) => (
        <Comment
          key={comment.id}
          comment={comment}
          storyAuthor={storyAuthor}
          stageIdx={startIdx + i}
        />
      ))}
    </div>
  );
}
