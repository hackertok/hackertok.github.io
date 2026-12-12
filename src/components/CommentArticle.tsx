import { useMemo } from 'react';
import { Link } from 'react-router';
import { Clock, CornerUpLeft, MessagesSquare } from 'lucide-react';
import { CommentTree } from './Comment';
import { CommentSkeletonTree } from './CommentSkeleton';
import { StateView } from './StateView';
import { AuthorByline } from './AuthorByline';
import { RelativeTime } from './RelativeTime';
import { isStubCommentHtml, sanitizeHtml } from '../utils/sanitize';
import { isKnownAuthor } from '../api/hn';
import { metaItemClass, metaPillClass } from '../lib/classes';
import type { Comment } from '../types';

interface CommentArticleProps {
  comment: {
    author: string;
    text: string;
    createdAt: number;
    parentId: number | null;
  };
  replies: Comment[];
  itemId: number | null;
  itemTitle: string | null;
  /** The thread title is still being fetched (after `loading` clears). */
  itemTitleLoading?: boolean;
  loading: boolean;
  /** Flagged and deleted replies are still being looked up, so no replies isn't final yet. */
  moreRepliesLoading?: boolean;
  /** Set when the replies failed to load: their section offers a Retry that calls it. */
  onRetryReplies?: () => void;
  articleClassName?: string;
  /** Story author for OP detection. */
  storyAuthor?: string;
}

export function CommentArticle({
  comment,
  replies,
  itemId,
  itemTitle,
  itemTitleLoading = false,
  loading,
  moreRepliesLoading = false,
  onRetryReplies,
  articleClassName = 'mb-4',
  storyAuthor = '',
}: CommentArticleProps) {
  const isOp = isKnownAuthor(storyAuthor) && comment.author === storyAuthor;
  const isDeleted = !comment.author && !comment.text;
  const sanitizedText = useMemo(
    () => comment.text ? sanitizeHtml(comment.text) : '',
    [comment.text],
  );

  return (
    <>
      <article className={`${articleClassName} pb-4 border-b border-border`}>
        {/* Meta row: author, time, parent, thread-title. Icons aria-hidden. */}
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2 text-sm text-muted-foreground mb-3">
          {isDeleted ? (
            <span className={metaItemClass}>[deleted]</span>
          ) : (
            <AuthorByline author={comment.author} isOp={isOp} />
          )}

          <span className={metaItemClass}>
            <Clock aria-hidden className="size-3.5" />
            <RelativeTime timestamp={comment.createdAt} />
          </span>

          {comment.parentId != null && (
            <Link
              to={`/item/${comment.parentId}`}
              state={{ isComment: itemId != null && comment.parentId !== itemId }}
              className={metaPillClass}
            >
              <CornerUpLeft aria-hidden className="size-3.5" />
              parent
            </Link>
          )}

          {(itemId != null || loading) && (
            itemId != null && itemTitle ? (
              // min-w-0 max-w-full enables truncation; shrink-0 keeps icon visible.
              <Link
                to={`/item/${itemId}`}
                state={{ isComment: false }}
                className={`${metaPillClass} min-w-0 max-w-full`}
              >
                <MessagesSquare aria-hidden className="size-3.5 shrink-0" />
                <span className="truncate">{itemTitle}</span>
              </Link>
            ) : itemId != null && (loading || itemTitleLoading) ? (
              // Title still on its way: already a link, because the title
              // fetch has no timeout and can wait out a dropped connection.
              <Link
                to={`/item/${itemId}`}
                state={{ isComment: false }}
                className={metaPillClass}
                aria-label="story"
              >
                <MessagesSquare aria-hidden className="size-3.5 shrink-0" />
                <span className="inline-block h-3 w-48 bg-skeleton rounded animate-pulse align-middle" />
              </Link>
            ) : itemId != null ? (
              // Resolved-but-titleless fallback (parent fetch errored
              // or returned without a title). Show a generic "story"
              // link so the user still has a path back to the root
              // instead of sitting on the skeleton forever.
              <Link
                to={`/item/${itemId}`}
                state={{ isComment: false }}
                className={metaPillClass}
              >
                <MessagesSquare aria-hidden className="size-3.5 shrink-0" />
                story
              </Link>
            ) : (
              <span className={metaItemClass}>
                <MessagesSquare aria-hidden className="size-3.5 shrink-0" />
                <span className="inline-block h-3 w-48 bg-skeleton rounded animate-pulse align-middle" />
              </span>
            )
          )}
        </div>

        {sanitizedText && (
          <div
            className={isStubCommentHtml(sanitizedText) ? 'comment-content comment-content--stub' : 'comment-content'}
            dangerouslySetInnerHTML={{ __html: sanitizedText }}
          />
        )}
      </article>

      <section>
        {loading || (moreRepliesLoading && replies.length === 0) ? (
          // Bridges CommentDetail's initialData progressive-rendering
          // gap: when `comment` is seeded, PageStage skips its skeleton
          // and `replies=[]` would otherwise flash "No replies yet."
          // for the ~100-500ms before the algolia fetch resolves. On
          // cold load PageStage's overlay covers this branch. A comment
          // whose replies are all flagged or deleted has none from
          // Algolia, so it waits for those too.
          <CommentSkeletonTree count={6} />
        ) : onRetryReplies ? (
          <StateView variant="error" compact description="Failed to load replies" action={{ label: 'Retry', onClick: onRetryReplies }} />
        ) : replies.length > 0 ? (
          <CommentTree comments={replies} storyAuthor={storyAuthor} />
        ) : (
          <StateView variant="empty" compact title="No replies yet." />
        )}
      </section>
    </>
  );
}
