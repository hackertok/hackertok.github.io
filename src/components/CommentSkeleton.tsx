interface CommentSkeletonProps {
  lineCount?: number;
  widths?: number[];
}

// Heights ≤ real Comment to prevent PageStage contraction on swap.
function CommentSkeleton({ lineCount = 3, widths = [1, 0.92, 0.75] }: CommentSkeletonProps) {
  return (
    <div className="py-2">
      <div className="flex items-center gap-2 mb-0.5 min-h-5">
        <div className="w-2 h-2 bg-accent/30 rounded-sm" />
        <div className="h-3.5 bg-skeleton rounded" style={{ width: `${60 + widths[0] * 40}px` }} />
        <div className="h-3.5 bg-skeleton rounded w-16" />
      </div>

      <div className="ml-[20px] pt-2 space-y-2">
        {Array.from({ length: lineCount }, (_, i) => (
          <div
            key={i}
            className="h-4 bg-skeleton rounded"
            style={{ width: `${widths[i % widths.length] * 100}%` }}
          />
        ))}
      </div>
    </div>
  );
}

interface CommentSkeletonTreeProps {
  count?: number;
}

export function CommentSkeletonTree({ count = 12 }: CommentSkeletonTreeProps) {
  // Varied lengths + widths so the skeleton doesn't read as repeating
  // identical rows.
  const comments = [
    { lines: 4, widths: [0.95, 1, 0.88, 0.45] },
    { lines: 2, widths: [0.92, 0.65] },
    { lines: 3, widths: [0.85, 0.78, 0.4] },
    { lines: 1, widths: [0.72] },
    { lines: 5, widths: [1, 0.95, 0.98, 0.82, 0.35] },
    { lines: 3, widths: [0.9, 0.88, 0.55] },
    { lines: 2, widths: [0.85, 0.6] },
    { lines: 4, widths: [1, 0.92, 0.95, 0.7] },
    { lines: 3, widths: [0.88, 0.82, 0.48] },
    { lines: 2, widths: [0.75, 0.52] },
    { lines: 1, widths: [0.68] },
    { lines: 3, widths: [0.95, 0.9, 0.6] },
  ];

  return (
    <div className="space-y-0 animate-pulse">
      {comments.slice(0, count).map((item, i) => (
        <CommentSkeleton 
          key={i} 
          lineCount={item.lines}
          widths={item.widths}
        />
      ))}
    </div>
  );
}

/**
 * Skeleton matching `CommentArticle`'s shape. Inner content only: the
 * consumer supplies the chrome. Takes the same `articleClassName`.
 */
export function CommentArticleSkeleton({ articleClassName = 'mb-4' }: { articleClassName?: string }) {
  return (
    <div className="animate-pulse">
      <article className={`${articleClassName} pb-4 border-b border-border`}>
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2 mb-3 min-h-5">
          <div className="h-3.5 bg-skeleton rounded w-20" />
          <div className="h-3.5 bg-skeleton rounded w-16" />
          <div className="h-3.5 bg-skeleton rounded w-12" />
          <div className="h-3.5 bg-skeleton rounded w-40" />
        </div>
        <div className="space-y-2">
          <div className="h-4 bg-skeleton rounded w-full" />
          <div className="h-4 bg-skeleton rounded w-3/4" />
        </div>
      </article>
      <CommentSkeletonTree count={6} />
    </div>
  );
}

/**
 * Skeleton matching `ItemArticle`'s shape, with the same `className`
 * (and default). Exactly as tall as the shortest real header, a one-line
 * title over one meta row: taller would contract the PageStage, and
 * shorter would drop the comments below as the story lands.
 */
export function ItemArticleSkeleton({ className = 'mb-4 pb-4 border-b border-border' }: { className?: string }) {
  return (
    <div className={`${className} animate-pulse`}>
      {/* One line of the h1: `text-xl md:text-2xl` at `leading-snug`. */}
      <div className="mb-2 flex items-center text-xl md:text-2xl h-[1.375em]">
        <div className="h-6 md:h-7 bg-skeleton rounded w-4/5" />
      </div>

      {/* Meta — 5 pills (points / domain / time / user / comments). */}
      <div className="flex items-center gap-x-3.5 gap-y-2 min-h-5 mb-2">
        <div className="h-3 bg-skeleton rounded w-12" />
        <div className="h-3 bg-skeleton rounded w-20" />
        <div className="h-3 bg-skeleton rounded w-14" />
        <div className="h-3 bg-skeleton rounded w-16" />
        <div className="h-3 bg-skeleton rounded w-16" />
      </div>
    </div>
  );
}

/**
 * The swipe panel's header skeleton, for before anything of the story is
 * known. It stands in no PageStage, so unlike `ItemArticleSkeleton` it is sized
 * to the typical header rather than the shortest: the panel that replaces it
 * arrives with its header, and the comments skeleton below stays put when the
 * two match. Below `sm` a meta row wraps once and most titles take two lines.
 */
export function PanelArticleSkeleton() {
  return (
    <div className="mb-4 pb-4 border-b border-border animate-pulse">
      <div className="mb-2 text-xl">
        <div className="flex items-center h-[1.375em]">
          <div className="h-6 bg-skeleton rounded w-full sm:w-4/5" />
        </div>
        <div className="flex items-center h-[1.375em] sm:hidden">
          <div className="h-6 bg-skeleton rounded w-1/2" />
        </div>
      </div>

      {/* Meta — points / domain / time, then user / comments / share, on one
          row from `sm` up and wrapped once below it. */}
      <div className="mb-2 sm:flex sm:gap-x-3.5">
        <div className="flex items-center gap-x-3.5 min-h-5 max-sm:mb-2">
          <div className="h-3 bg-skeleton rounded w-12" />
          <div className="h-3 bg-skeleton rounded w-20" />
          <div className="h-3 bg-skeleton rounded w-14" />
        </div>
        <div className="flex items-center gap-x-3.5 min-h-5">
          <div className="h-3 bg-skeleton rounded w-16" />
          <div className="h-3 bg-skeleton rounded w-16" />
          <div className="h-3 bg-skeleton rounded w-12" />
        </div>
      </div>
    </div>
  );
}
