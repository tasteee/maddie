/** Pure helpers for the track tab strip's sideways scrolling (#70). Positions are in scroll content pixels. */

export type ScrollDirectionT = 'start' | 'end';

export type TabSpanT = { start: number; end: number };

export type RevealInputT = {
  /** The scroll position to plan from: the current one, or where a smooth scroll is already heading. */
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
  /** Width the fade covers on each edge while that side has more to scroll. */
  edgeSize: number;
  tabs: readonly TabSpanT[];
  direction: ScrollDirectionT;
};

const EPSILON = 1;

export const getMaxScroll = (clientWidth: number, scrollWidth: number) => Math.max(0, scrollWidth - clientWidth);

export const getScrollEdges = (scrollLeft: number, clientWidth: number, scrollWidth: number) => {
  const max = getMaxScroll(clientWidth, scrollWidth);
  return { canScrollStart: scrollLeft > EPSILON, canScrollEnd: scrollLeft < max - EPSILON };
};

/**
 * Where to scroll so the next tab that is hidden, cut off, or under the fade on that side shows in full.
 * Returns the new scrollLeft, clamped to the scrollable range.
 */
export const getRevealScroll = (input: RevealInputT): number => {
  const { scrollLeft, clientWidth, scrollWidth, edgeSize, tabs, direction } = input;
  const max = getMaxScroll(clientWidth, scrollWidth);
  const clamp = (value: number) => Math.min(max, Math.max(0, value));
  const { canScrollStart, canScrollEnd } = getScrollEdges(scrollLeft, clientWidth, scrollWidth);
  const viewStart = scrollLeft + (canScrollStart ? edgeSize : 0);
  const viewEnd = scrollLeft + clientWidth - (canScrollEnd ? edgeSize : 0);

  if (direction === 'end') {
    const index = tabs.findIndex((tab) => tab.end > viewEnd + EPSILON);
    const tab = tabs[index];
    if (!tab) return clamp(max);
    const isLast = index === tabs.length - 1;
    // Keep the tab clear of the fade that will still show past it.
    const target = isLast ? max : tab.end - clientWidth + edgeSize;
    return clamp(Math.max(target, scrollLeft + EPSILON));
  }

  const reversed = [...tabs].reverse();
  const reversedIndex = reversed.findIndex((tab) => tab.start < viewStart - EPSILON);
  const tab = reversed[reversedIndex];
  if (!tab) return 0;
  const isFirst = reversedIndex === reversed.length - 1;
  const target = isFirst ? 0 : tab.start - edgeSize;
  return clamp(Math.min(target, scrollLeft - EPSILON));
};

type WheelLikeT = Pick<WheelEvent, 'deltaX' | 'deltaY' | 'deltaMode' | 'ctrlKey'>;

const LINE_HEIGHT = 16;

/**
 * Pixels a vertical mouse wheel should move the strip sideways, or 0 when the browser should handle it:
 * horizontal trackpad swipes, pinch zoom (ctrlKey), or nothing left to scroll that way.
 */
export const getWheelScroll = (event: WheelLikeT, scrollLeft: number, clientWidth: number, scrollWidth: number) => {
  if (event.ctrlKey) return 0;
  const isVertical = Math.abs(event.deltaY) > Math.abs(event.deltaX);
  if (!isVertical) return 0;
  const unit = event.deltaMode === 1 ? LINE_HEIGHT : event.deltaMode === 2 ? clientWidth : 1;
  const delta = event.deltaY * unit;
  const max = getMaxScroll(clientWidth, scrollWidth);
  const next = Math.min(max, Math.max(0, scrollLeft + delta));
  return next - scrollLeft;
};
