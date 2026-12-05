import { useItemWithComments } from '../hooks/useItemWithComments';
import { useNetworkStatus } from '../hooks/useNetworkStatus';
import { useAutoRetry } from '../hooks/useAutoRetry';
import { isPollOption } from '../api/hn';
import { CommentSkeletonTree, ItemArticleSkeleton, PanelArticleSkeleton } from './CommentSkeleton';
import { CommentsSection } from './CommentsSection';
import { FullScreenChrome } from './FullScreenChrome';
import { ItemArticle } from './ItemArticle';
import { PageStage } from './PageStage';
import { StateView } from './StateView';
import type { StoryItem } from '../types';

// Bare-context wrapper matching post-load chrome.
export function FullScreenItemSkeletonPanel() {
  return (
    <FullScreenChrome>
      <PanelArticleSkeleton />
      <CommentSkeletonTree count={12} />
    </FullScreenChrome>
  );
}

/** Swipe-viewer full-screen item (stories/jobs only). */
interface FullScreenItemProps {
  itemId: number;
  initialItem?: StoryItem;
  isPriority?: boolean;
  deferComments?: boolean;
}

export function FullScreenItem({ itemId, initialItem, isPriority = true, deferComments = false }: FullScreenItemProps) {
  const { item, comments, itemLoading, commentsLoading, error, isNotFound, commentsError, refresh, retryComments } = useItemWithComments(itemId, {
    initialItem: initialItem ?? null,
    isPriority,
    deferComments,
  });

  const { isOnline } = useNetworkStatus();
  const { isRetrying } = useAutoRetry({
    error: isNotFound ? null : error,
    retryFn: refresh,
    isOnline,
  });

  // Branches below MUST gate on `!itemLoading` (same rule as
  // ItemDetail) so they don't fire during the skeleton phase.

  if (error && !isRetrying) {
    return (
      <div className="full-screen-state">
        <StateView
          variant={isNotFound ? 'not-found' : 'error'}
          title={isNotFound ? undefined : 'Failed to load item'}
          description={isNotFound ? undefined : error}
          action={isNotFound ? undefined : { label: 'Retry', onClick: () => void refresh().catch(() => { /* error state set internally */ }) }}
        />
      </div>
    );
  }

  if (error && isRetrying) {
    return <FullScreenItemSkeletonPanel />;
  }

  // The swipe viewer only gets stories and jobs: a poll option, like a
  // comment, has no story to show here.
  if (!itemLoading && (!item || item.type === 'comment' || isPollOption(item))) {
    return (
      <div className="full-screen-state">
        <StateView variant="not-found" />
      </div>
    );
  }

  const story = item && item.type !== 'comment' && !isPollOption(item) ? item : null;
  const awaitsPollOptions = story?.type === 'poll' && !story.pollOptions && commentsLoading;

  return (
    <FullScreenChrome>
      {/* Sibling header and comments stages, as in ItemDetail: a panel
          usually has its item already, so its header shows at once,
          unless it's a poll still waiting for its options.
          `triggerWhen={isPriority}` holds the entrance animation
          for offscreen swipe panels (distance > 1) until the user
          swipes to them — otherwise prefetched panels would burn
          their cascade in the dark behind the focal panel. */}
      <PageStage loading={itemLoading || awaitsPollOptions} skeleton={<ItemArticleSkeleton />} triggerWhen={isPriority}>
        {story && <ItemArticle item={story} />}
      </PageStage>
      <PageStage
        loading={itemLoading || commentsLoading}
        skeleton={<CommentSkeletonTree count={12} />}
        triggerWhen={isPriority}
      >
        {story && (
          <section>
            <CommentsSection
              comments={comments}
              commentsError={commentsError}
              onRetry={retryComments}
              storyAuthor={story.author}
            />
          </section>
        )}
      </PageStage>
    </FullScreenChrome>
  );
}
