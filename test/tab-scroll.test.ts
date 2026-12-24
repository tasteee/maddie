import { describe, expect, it } from 'vitest';
import { getRevealScroll, getScrollEdges, getWheelScroll } from '../src/elements/tab-scroll';

// Ten 100px tabs with 6px gaps after a 12px inset, in a 300px strip.
const tabs = Array.from({ length: 10 }, (_, index) => {
  const start = 12 + index * 106;
  return { start, end: start + 100 };
});
const scrollWidth = tabs[tabs.length - 1].end + 8;
const clientWidth = 300;
const max = scrollWidth - clientWidth;
const base = { clientWidth, scrollWidth, edgeSize: 36, tabs };
const wheel = (deltaY: number, extra: Partial<WheelEvent> = {}) => ({ deltaX: 0, deltaY, deltaMode: 0, ctrlKey: false, ...extra });

describe('track tab scroll edges', () => {
  it('shows only the end fade at the start, both mid-way, and only the start fade at the end', () => {
    expect(getScrollEdges(0, clientWidth, scrollWidth)).toEqual({ canScrollStart: false, canScrollEnd: true });
    expect(getScrollEdges(200, clientWidth, scrollWidth)).toEqual({ canScrollStart: true, canScrollEnd: true });
    expect(getScrollEdges(max, clientWidth, scrollWidth)).toEqual({ canScrollStart: true, canScrollEnd: false });
  });

  it('shows no fades when the tabs fit', () => {
    expect(getScrollEdges(0, 300, 300)).toEqual({ canScrollStart: false, canScrollEnd: false });
  });
});

describe('caret reveal', () => {
  it('scrolls so the next cut-off tab clears the end fade', () => {
    const target = getRevealScroll({ ...base, scrollLeft: 0, direction: 'end' });
    // Tab 3 (index 2) ends at 324, past the 264px edge of the view.
    expect(target).toBe(tabs[2].end - clientWidth + 36);
    const fadeStart = target + clientWidth - 36;
    expect(tabs[2].end).toBeLessThanOrEqual(fadeStart);
  });

  it('moves one more tab per click', () => {
    const first = getRevealScroll({ ...base, scrollLeft: 0, direction: 'end' });
    const second = getRevealScroll({ ...base, scrollLeft: first, direction: 'end' });
    expect(second).toBe(tabs[3].end - clientWidth + 36);
  });

  it('scrolls all the way to the end for the last tab', () => {
    const target = getRevealScroll({ ...base, scrollLeft: max - 20, direction: 'end' });
    expect(target).toBe(max);
  });

  it('reveals the previous tab clear of the start fade', () => {
    const scrollLeft = 500;
    const target = getRevealScroll({ ...base, scrollLeft, direction: 'start' });
    const hidden = [...tabs].reverse().find((tab) => tab.start < scrollLeft + 36 - 1)!;
    expect(target).toBe(hidden.start - 36);
  });

  it('scrolls back to 0 for the first tab', () => {
    expect(getRevealScroll({ ...base, scrollLeft: 30, direction: 'start' })).toBe(0);
  });

  it('never leaves the scrollable range', () => {
    expect(getRevealScroll({ ...base, scrollLeft: max, direction: 'end' })).toBe(max);
    expect(getRevealScroll({ ...base, scrollLeft: 0, direction: 'start' })).toBe(0);
  });
});

describe('wheel scroll', () => {
  it('turns a vertical wheel into a sideways scroll', () => {
    expect(getWheelScroll(wheel(100), 0, clientWidth, scrollWidth)).toBe(100);
    expect(getWheelScroll(wheel(-100), 200, clientWidth, scrollWidth)).toBe(-100);
  });

  it('scales line and page wheel modes', () => {
    expect(getWheelScroll(wheel(3, { deltaMode: 1 }), 0, clientWidth, scrollWidth)).toBe(48);
    expect(getWheelScroll(wheel(1, { deltaMode: 2 }), 0, clientWidth, scrollWidth)).toBe(300);
  });

  it('stops at the edges and leaves the wheel alone there', () => {
    expect(getWheelScroll(wheel(-100), 0, clientWidth, scrollWidth)).toBe(0);
    expect(getWheelScroll(wheel(500), max - 50, clientWidth, scrollWidth)).toBe(50);
    expect(getWheelScroll(wheel(100), max, clientWidth, scrollWidth)).toBe(0);
  });

  it('leaves horizontal swipes, pinch zoom, and strips that fit to the browser', () => {
    expect(getWheelScroll(wheel(10, { deltaX: 40 }), 0, clientWidth, scrollWidth)).toBe(0);
    expect(getWheelScroll(wheel(100, { ctrlKey: true }), 0, clientWidth, scrollWidth)).toBe(0);
    expect(getWheelScroll(wheel(100), 0, 300, 300)).toBe(0);
  });
});
