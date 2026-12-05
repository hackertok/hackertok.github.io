import { useParams } from 'react-router';
import { useEffect } from 'react';
import { useItemWithComments } from '../hooks/useItemWithComments';
import { isPollOption } from '../api/hn';
import { CommentDetail, CommentSkeletonTree, StateView, CommentsSection, ItemArticle, ItemArticleSkeleton, PageStage, PollOptionArticle } from '../components';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useNetworkStatus } from '../hooks/useNetworkStatus';
import { useAutoRetry } from '../hooks/useAutoRetry';
import { htmlToText } from '../utils/sanitize';

const articleClassName = 'mb-6 pb-4 border-b border-border';

export function ItemDetail() {
  const { id } = useParams();
  const { item, comments, itemLoading, commentsLoading, error, isNotFound, commentsError, refresh, retryComments } = useItemWithComments(id ?? '');

  const { isOnline } = useNetworkStatus();
  const { isRetrying: isItemRetrying, resetRetry: resetItemRetry } = useAutoRetry({
    error: isNotFound ? null : error,
    retryFn: refresh,
    isOnline,
  });
  const documentTitle = (!id || isNotFound || (!itemLoading && !item))
    ? 'Item not found'
    : error ? 'Failed to load item'
    // A poll option's text is its title, as on HN.
    : item && isPollOption(item) ? (htmlToText(item.text) || 'Poll option')
    : (item && 'title' in item ? item.title : undefined);
  useDocumentTitle(documentTitle);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [id]);
  
  if (!id) {
    return (
      <div className="page-state-center-padded">
        <StateView variant="not-found" action={{ label: 'Back to Home', to: '/' }} />
      </div>
    );
  }

  // CRITICAL: branches below MUST gate on `!itemLoading` — the early
  // `(itemLoading && !item)` skeleton short-circuit is gone, so
  // without these gates loading would fall through to not-found
  // (item is null during load) or attempt the CommentDetail redirect.

  if (error && !isItemRetrying) {
    return (
      <div className="page-state-center-padded">
        <StateView
          variant={isNotFound ? 'not-found' : 'error'}
          title={isNotFound ? undefined : 'Failed to load item'}
          description={isNotFound ? undefined : error}
          action={isNotFound ? { label: 'Back to Home', to: '/' } : { label: 'Try Again', onClick: () => { resetItemRetry(); void refresh().catch(() => { /* error state set internally */ }); } }}
        />
      </div>
    );
  }

  // Pre-emptive retry skeleton while useAutoRetry is between attempts.
  if (error && isItemRetrying) {
    return (
      <div className="max-w-6xl mx-auto px-4 md:px-8 lg:px-16 xl:px-24 py-4">
        <ItemArticleSkeleton className={articleClassName} />
        <CommentSkeletonTree count={12} />
      </div>
    );
  }

  if (!itemLoading && !item) {
    return (
      <div className="page-state-center-padded">
        <StateView variant="not-found" action={{ label: 'Back to Home', to: '/' }} />
      </div>
    );
  }

  if (!itemLoading && item?.type === 'comment') {
    return <CommentDetail commentId={id} initialData={{ author: item.author, text: item.text, createdAt: item.createdAt, parentId: item.parent }} />;
  }

  if (!itemLoading && item && isPollOption(item)) {
    return (
      <div className="max-w-6xl mx-auto px-4 md:px-8 lg:px-16 xl:px-24 py-4">
        <PollOptionArticle option={item} />
      </div>
    );
  }

  const story = item && item.type !== 'comment' && !isPollOption(item) ? item : null;
  const awaitsPollOptions = story?.type === 'poll' && !story.pollOptions && commentsLoading;

  return (
    <div className="max-w-6xl mx-auto px-4 md:px-8 lg:px-16 xl:px-24 py-4">
      {/* Two stages, so the header shows as soon as the item lands while
          the comments (often seconds slower) keep their skeleton. They
          must stay siblings: the stage CSS matches descendants, so a
          nested stage would take its state from the outer one. A poll's
          options come with its comments, so its header waits for them
          rather than grow when they land. */}
      <PageStage loading={itemLoading || awaitsPollOptions} skeleton={<ItemArticleSkeleton className={articleClassName} />}>
        {story && <ItemArticle item={story} className={articleClassName} />}
      </PageStage>
      <PageStage loading={itemLoading || commentsLoading} skeleton={<CommentSkeletonTree count={12} />}>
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
    </div>
  );
}
