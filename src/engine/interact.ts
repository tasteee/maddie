import type { Editor } from '../core';
import { clamp } from './ease';
import { Engine } from './engine';

/** Furthest the view can scroll right. */
export function maxScrollTick(editor: Editor) {
  const bar = editor.ppq * 4;
  return Math.max(Math.max(editor.contentEnd(), editor.sections.end) + bar * 16, bar * 64);
}

export function clampScrollRow(editor: Editor, row: number, rowHeight = editor.view.rowHeight) {
  return clamp(row, 0, Engine.for(editor).maxScrollRow(rowHeight));
}

/**
 * Time zoom for a vertical drag on the ruler, as in Ableton Live:
 * dragging down (positive dy) zooms in, dragging up zooms out.
 */
export function rulerZoomFactor(dy: number) {
  return Math.exp(dy * 0.02);
}

/** Zoom time by `factor`, keeping the tick under `x` in place. */
export function zoomTimeAt(editor: Editor, factor: number, x: number) {
  const v = editor.view;
  const anchor = v.scrollTick + x / v.pxPerTick;
  editor.setView({ pxPerTick: v.pxPerTick * factor });
  const applied = editor.view.pxPerTick;
  editor.setView({ scrollTick: Math.min(anchor - x / applied, maxScrollTick(editor)) });
}

/**
 * Wheel over the ruler. A vertical wheel zooms time, in the same direction as dragging the ruler:
 * scrolling down zooms in, up zooms out. Pinch (ctrl/⌘ + wheel) zooms as everywhere else,
 * and a sideways swipe still scrolls. Both zooms keep the tick under the pointer in place.
 */
export function handleRulerWheel(editor: Editor, e: WheelEvent, x: number) {
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
  const dx = e.deltaX * unit;
  const dy = e.deltaY * unit;
  const isPlainVertical = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && Math.abs(dy) > Math.abs(dx);
  if (!isPlainVertical) return handleWheel(editor, e, x, 0, { vertical: false });
  e.preventDefault();
  zoomTimeAt(editor, Math.exp(clamp(dy, -80, 80) * 0.01), x);
}

/**
 * Shared wheel / trackpad handling.
 * - wheel / two-finger: scroll
 * - shift+wheel: horizontal scroll
 * - ⌘/ctrl+wheel or pinch: zoom time, anchored at the pointer
 * - alt+wheel: zoom rows, anchored at the pointer
 */
export function handleWheel(editor: Editor, e: WheelEvent, x: number, y: number, { vertical = true, horizontal = true } = {}) {
  e.preventDefault();
  const v = editor.view;
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
  let dx = e.deltaX * unit;
  let dy = e.deltaY * unit;

  if ((e.ctrlKey || e.metaKey) && horizontal) {
    zoomTimeAt(editor, Math.exp(-clamp(dy, -80, 80) * 0.01), x);
    return;
  }

  if (e.altKey && vertical) {
    const factor = Math.exp(-clamp(dy || dx, -80, 80) * 0.006);
    const anchor = (v.scrollRow ?? 0) + y / v.rowHeight;
    editor.setView({ rowHeight: v.rowHeight * factor });
    const rh = editor.view.rowHeight;
    editor.setView({ scrollRow: clampScrollRow(editor, anchor - y / rh, rh) });
    return;
  }

  if (e.shiftKey && !dx) {
    dx = dy;
    dy = 0;
  }
  const next: { scrollTick?: number; scrollRow?: number } = {};
  if (horizontal && dx) next.scrollTick = Math.min(v.scrollTick + dx / v.pxPerTick, maxScrollTick(editor));
  if (vertical && dy) next.scrollRow = clampScrollRow(editor, (v.scrollRow ?? 0) + dy / v.rowHeight);
  const didScroll = (horizontal && dx !== 0) || (vertical && dy !== 0);
  if (didScroll) Engine.for(editor).pauseFollow();
  editor.setView(next);
}

/** Pixel-crisp 1px line position. */
export const crisp = (v: number) => Math.round(v) + 0.5;
