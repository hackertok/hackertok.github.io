/**
 * Shared desktop-constrained page column. Keeps prose within a comfortable
 * reading measure (~74-82ch) and matches `.page-state-center-padded` in
 * `src/index.css` so full-page states keep identical gutters at every
 * rem-scaled breakpoint.
 */
export const pageContainerClass = 'max-w-3xl mx-auto px-4 md:px-8';

/**
 * Shared meta-row classNames. `metaItemClass` = non-clickable spans;
 * `metaPillClass` = clickable variant with hover backdrop and negative
 * margin to cancel padding so gap rhythm stays consistent.
 *
 * `active:` mirrors `hover:` because Tailwind scopes `hover:` behind
 * `@media (hover: hover)`, leaving a tap with no feedback otherwise.
 */
export const metaItemClass = 'inline-flex items-center gap-1.5';

export const metaPillClass =
  'inline-flex items-center gap-1.5 px-1.5 py-0.5 -mx-1.5 -my-0.5 rounded-lg hover:bg-muted hover:text-foreground active:bg-muted active:text-foreground transition-colors';
