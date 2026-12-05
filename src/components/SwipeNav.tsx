import { useEffect, useEffectEvent, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { insideSidewaysScroller } from '../hooks/useSwipeScroll';

interface SwipeNavProps {
  /** What a panel holds, for the button labels. */
  noun: 'story' | 'comment';
  hasPrevious: boolean;
  hasNext: boolean;
  onStep: (direction: 1 | -1) => void;
  /** Where the viewer is, e.g. "Story 3: …". */
  announcement: string;
  /**
   * The panel the viewer is on. The announcement is spoken on landing there,
   * and not again as the rest of it loads, like the author or what's hidden.
   */
  current: number | string | undefined;
}

const NAV_LABELS = { story: 'Stories', comment: 'Comments' } as const;

// Widgets the arrow keys belong to. The header's menu, for one, lets ←/→
// through unused, and they'd step the page it hides.
const OWNS_ARROW_KEYS = 'input, textarea, select, [role="menu"], [role="menubar"], [role="listbox"], [role="tablist"], [role="radiogroup"], [role="slider"]';

// A held key steps once rather than racing through the panels, each story of
// which would be marked viewed and leave the feed.
const ignoreHeldEnter = (event: ReactKeyboardEvent) => {
  if (event.repeat && event.key === 'Enter') event.preventDefault();
};

/**
 * The swipe viewers' way around their gesture, which screen readers take
 * over and keyboards and switches can't make: previous/next buttons kept
 * offscreen until focused (like the skip link, so touch readers never see
 * them), the arrow keys, and a status line saying where each step lands.
 * Render it outside the swipe container, whose children must all be panels.
 */
export function SwipeNav({ noun, hasPrevious, hasNext, onStep, announcement, current }: SwipeNavProps) {
  // Silent until a step from here: a page load needs no announcing, and swipes
  // are made by readers who can see where they landed.
  const [speaks, setSpeaks] = useState(false);
  const [landing, setLanding] = useState({ current, spoken: '' });
  if (landing.current !== current) {
    setLanding({ current, spoken: speaks ? announcement : '' });
  }

  const canGo = (direction: 1 | -1) => (direction === 1 ? hasNext : hasPrevious);
  const go = (direction: 1 | -1) => {
    if (!canGo(direction)) return;
    setSpeaks(true);
    onStep(direction);
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || target.closest(OWNS_ARROW_KEYS))) return;
    const direction = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (direction === 0 || !canGo(direction)) return;
    if (target instanceof Element && insideSidewaysScroller(target)) return;
    event.preventDefault();
    if (event.repeat) return;
    go(direction);
  });

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  return (
    <>
      <nav aria-label={NAV_LABELS[noun]}>
        <button
          type="button"
          className="swipe-nav-button"
          data-direction="previous"
          aria-disabled={!hasPrevious}
          aria-keyshortcuts="ArrowLeft"
          onKeyDown={ignoreHeldEnter}
          onClick={() => go(-1)}
        >
          Previous {noun}
        </button>
        <button
          type="button"
          className="swipe-nav-button"
          data-direction="next"
          aria-disabled={!hasNext}
          aria-keyshortcuts="ArrowRight"
          onKeyDown={ignoreHeldEnter}
          onClick={() => go(1)}
        >
          Next {noun}
        </button>
      </nav>
      <div role="status" className="sr-only">
        {landing.spoken}
      </div>
    </>
  );
}
