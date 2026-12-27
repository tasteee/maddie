import { barLength, barsInRange, beatLength, gridTicksInRange, MIN_BAR_PX, MIN_LINE_PX, pitchClass, resolveGrid, snapTick, timeSigAt, type Editor, type Note, type NoteColorMode } from '../core';
import type { NoteDisplay } from '../engine/animation';
import { clamp, easeOut } from '../engine/ease';
import type { DisplayView, Engine } from '../engine/engine';
import { crisp } from '../engine/interact';
import { mix, normalizeColor, withAlpha } from '../engine/theme';
import type { Palette } from './tokens';

export interface NoteState {
  selected: boolean;
  hovered: boolean;
  /** 0–1 flash while the playhead crosses the note. */
  playing: number;
}

export interface NoteStyle {
  fill?: string;
  outline?: string;
}

// Most music lives here; notes outside clamp to the ends.
const PITCH_LOW = 24; // C1
const PITCH_HIGH = 88; // E6

/**
 * Base color for a note in the current color mode.
 * `pitch`: hue sweeps C1 → E6 (clamped), lightness lifts slightly with pitch.
 * `pitch-class`: 12 hues, every C the same.
 */
export function noteBase(p: Palette, pitch: number, mode: NoteColorMode, selected: boolean): string {
  if (mode === 'mono') return selected ? p['note-selected'] : p.note;
  const key = `${mode}:${mode === 'pitch' ? Math.round(pitch) : pitchClass(Math.round(pitch))}`;
  let c = p.pitchCache.get(key);
  if (!c) {
    const { lightness, chroma, hueLow, hueHigh } = p.pitch;
    let t: number;
    let l = lightness;
    if (mode === 'pitch') {
      t = clamp((pitch - PITCH_LOW) / (PITCH_HIGH - PITCH_LOW), 0, 1);
      l = lightness - 0.06 + t * 0.12;
    } else {
      t = pitchClass(Math.round(pitch)) / 12;
    }
    // Linear (the long way round the wheel): 265 → 15 sweeps indigo, cyan, green, yellow, orange, red.
    const hue = (((mode === 'pitch' ? hueLow + (hueHigh - hueLow) * t : hueLow + t * 360) % 360) + 360) % 360;
    c = normalizeColor(`oklch(${l} ${chroma} ${hue})`);
    p.pitchCache.set(key, c);
  }
  return c;
}

/** Fill for a note: base color, faded by velocity, lit while playing or hovered. */
export function noteFill(p: Palette, base: string, note: { velocity: number; muted?: boolean }, state: NoteState) {
  const vel = state.selected ? 1 : p.noteMinOpacity + (1 - p.noteMinOpacity) * note.velocity;
  let color = withAlpha(base, note.muted ? vel * 0.3 : vel);
  if (state.hovered && !state.selected) color = mix(color, withAlpha(base, 1), 0.4);
  if (state.playing > 0) color = mix(withAlpha(base, 1), p.dark ? 'rgba(255,255,255,1)' : 'rgba(0,0,0,1)', 0.28 * state.playing);
  return color;
}

// How strongly a ghost note shows. Muted tracks sit further back than playing ones.
const GHOST_EDGE_ALPHA = 0.45;
const GHOST_MUTED_EDGE_ALPHA = 0.3;

/** Track colors are CSS colors. Canvas needs rgba, and the conversion is slow, so each is converted once. */
export function resolveTrackColor(p: Palette, color: string): string {
  const cacheKey = `track:${color}`;
  const cached = p.pitchCache.get(cacheKey);
  if (cached) return cached;
  const token = /^var\((--accent-spark-[1-5])\)$/.exec(color)?.[1];
  const value = token ? p.trackTokens.getPropertyValue(token).trim() : color;
  const resolved = normalizeColor(value);
  p.pitchCache.set(cacheKey, resolved);
  return resolved;
}

/**
 * Notes of the other tracks, in their own colors, drawn behind the active track.
 * Read-only: they never take part in hit-testing or selection.
 */
export function drawGhostNotes(
  ctx: CanvasRenderingContext2D,
  engine: Engine,
  v: DisplayView,
  p: Palette,
  width: number,
  height: number,
  now: number,
) {
  const from = v.scrollTick;
  const to = from + width / v.pxPerTick;
  const ghosts = engine.editor.view.ghostNotes || engine.editor.sections.contentSelection ? engine.ghostNotes(from, to) : [];
  const rowHeight = v.rowHeight;
  const radius = p.noteRadius;
  const inner = Math.max(2, rowHeight - 2);
  ctx.lineWidth = 1;
  for (const ghost of ghosts) {
    const note = ghost.note;
    const rowAlpha = engine.rows.alphaOf(Math.round(note.pitch), now);
    if (rowAlpha <= 0.01) continue;
    // Whole pixels, like the active track's notes, so ghosts end on their grid line too.
    const startX = (note.start - v.scrollTick) * v.pxPerTick;
    const x = Math.round(startX);
    const noteWidth = Math.max(3, Math.round(startX + note.duration * v.pxPerTick) - x);
    const row = engine.rows.rowOf(note.pitch, now);
    const y = (row - v.scrollRow) * rowHeight + 1;
    const isOffscreen = x > width || x + noteWidth < 0 || y > height || y + inner < 0;
    if (isOffscreen) continue;
    const color = resolveTrackColor(p, ghost.color);
    const edgeAlpha = ghost.selected ? 0.95 : ghost.isAudible ? GHOST_EDGE_ALPHA : GHOST_MUTED_EDGE_ALPHA;
    ctx.globalAlpha = rowAlpha;
    ctx.strokeStyle = withAlpha(color, edgeAlpha);
    noteRect(ctx, x + 0.5, y + 0.5, Math.max(0, noteWidth - 1), inner - 1, radius);
    if (ghost.selected) {
      ctx.fillStyle = withAlpha(color, 0.26);
      ctx.fill();
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

/** How bright a note flashes while the playhead is on it. */
export function playingFlash(editor: Editor, note: Note, position: number): number {
  if (!editor.transport.playing) return 0;
  if (position < note.start || position >= note.start + note.duration) return 0;
  return 0.35 + 0.65 * (1 - easeOut(clamp((position - note.start) / (editor.ppq / 2), 0, 1)));
}

/** Vertical grid: subdivisions, beats, bars. Lines fade in/out with zoom. */
export function drawTimeGrid(
  ctx: CanvasRenderingContext2D,
  editor: Editor,
  engine: Engine,
  v: DisplayView,
  p: Palette,
  width: number,
  top: number,
  height: number,
  now: number,
) {
  const { ppq, meta } = editor;
  const from = v.scrollTick;
  const to = from + width / v.pxPerTick;
  const bars = barsInRange(Math.max(0, from - ppq * 16), to, meta.timeSignature, ppq);
  const gridFade = engine.motion.slow > 0 ? easeOut(clamp((now - engine.gridChangedAt) / engine.motion.slow, 0, 1)) : 1;
  const tickPadding = 1 / v.pxPerTick;
  const x = (t: number) => (t - from) * v.pxPerTick;

  ctx.lineWidth = 1;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    const barEnd = bars[i + 1]?.tick ?? bar.tick + barLength(bar.sig, ppq);
    const beat = beatLength(bar.sig, ppq);
    const showBeats = beat * v.pxPerTick >= MIN_LINE_PX;
    const grid = resolveGrid(editor.view.grid, ppq, v.pxPerTick, bar.sig);
    // Subdivisions.
    if (gridFade > 0.01 && grid * v.pxPerTick >= MIN_LINE_PX) {
      ctx.strokeStyle = withAlpha(p['line-sub'], gridFade);
      ctx.beginPath();
      for (const tick of gridTicksInRange(Math.max(bar.tick, from - tickPadding), Math.min(barEnd, to + tickPadding), grid, bar.sig.tick)) {
        const beatTick = bar.tick + Math.round((tick - bar.tick) / beat) * beat;
        if (Math.abs(tick - bar.tick) <= 0.5 || (showBeats && Math.abs(tick - beatTick) <= 0.5)) continue;
        const xx = crisp(x(tick));
        ctx.moveTo(xx, top);
        ctx.lineTo(xx, top + height);
      }
      ctx.stroke();
    }
    // Beats.
    if (showBeats) {
      ctx.strokeStyle = p['line-beat'];
      ctx.beginPath();
      for (let t = bar.tick + beat; t < barEnd - 0.5; t += beat) {
        const xx = x(t);
        if (xx < -1 || xx > width + 1) continue;
        ctx.moveTo(crisp(xx), top);
        ctx.lineTo(crisp(xx), top + height);
      }
      ctx.stroke();
    }
  }
  // Bars (thinned when zoomed far out).
  const barPx = (bars[0] ? barLength(bars[0].sig, ppq) : ppq * 4) * v.pxPerTick;
  const every = barPx >= MIN_BAR_PX ? 1 : Math.pow(2, Math.ceil(Math.log2(MIN_BAR_PX / barPx)));
  ctx.strokeStyle = p['line-bar'];
  ctx.beginPath();
  for (const bar of bars) {
    if ((bar.index - 1) % every) continue;
    const xx = x(bar.tick);
    if (xx < -1 || xx > width + 1) continue;
    ctx.moveTo(crisp(xx), top);
    ctx.lineTo(crisp(xx), top + height);
  }
  ctx.stroke();
}

/**
 * The drawn grid line nearest `tick`: bar lines (thinned when zoomed out), beat lines,
 * and subdivisions, each only while the grid draws it at this zoom.
 */
export function nearestVisibleLine(editor: Editor, tick: number, pxPerTick: number): number {
  const { ppq, meta } = editor;
  const sigs = meta.timeSignature;
  const sig = timeSigAt(Math.max(0, tick), sigs);
  const near = barsInRange(Math.max(0, tick - ppq * 32), tick + ppq * 32, sigs, ppq);
  const firstSig = near[0]?.sig;
  const barTicks = firstSig ? barLength(firstSig, ppq) : ppq * 4;
  const barPx = barTicks * pxPerTick;
  const barEvery = barPx >= MIN_BAR_PX ? 1 : Math.pow(2, Math.ceil(Math.log2(MIN_BAR_PX / barPx)));
  const candidates = near.filter((bar) => (bar.index - 1) % barEvery === 0).map((bar) => bar.tick);

  const beat = beatLength(sig, ppq);
  const areBeatsDrawn = beat * pxPerTick >= MIN_LINE_PX;
  if (areBeatsDrawn) candidates.push(snapTick(tick, beat, sigs));
  const grid = resolveGrid(editor.view.grid, ppq, pxPerTick, sig);
  const areSubdivisionsDrawn = grid * pxPerTick >= MIN_LINE_PX;
  if (areSubdivisionsDrawn) candidates.push(snapTick(tick, grid, sigs));

  const hasCandidates = candidates.length > 0;
  if (!hasCandidates) return Math.max(0, Math.round(tick));
  let nearest = candidates[0];
  for (const candidate of candidates) {
    const isCloser = Math.abs(candidate - tick) < Math.abs(nearest - tick);
    if (isCloser) nearest = candidate;
  }
  return Math.max(0, nearest);
}

/** Loop region tint. */
export function drawLoop(ctx: CanvasRenderingContext2D, editor: Editor, v: DisplayView, p: Palette, height: number, alpha = 0.025) {
  const loop = editor.transport.loop;
  if (!loop.enabled || loop.end <= loop.start) return;
  const x0 = (loop.start - v.scrollTick) * v.pxPerTick;
  const x1 = (loop.end - v.scrollTick) * v.pxPerTick;
  ctx.fillStyle = withAlpha(p.loop, alpha);
  ctx.fillRect(x0, 0, x1 - x0, height);
}

/** A stationary insert marker, and the playhead where it rests while stopped. */
export function drawPlayhead(ctx: CanvasRenderingContext2D, editor: Editor, v: DisplayView, p: Palette, height: number) {
  const x = (tick: number) => Math.round((tick - v.scrollTick) * v.pxPerTick);
  const markerX = x(editor.view.cursor);
  ctx.fillStyle = withAlpha(p.playhead, 0.8);
  for (let y = 0; y < height; y += 8) {
    ctx.fillRect(markerX, y, 1, Math.min(5, height - y));
  }
  // While playing, the moving playhead is a DOM line over the canvas (see CanvasElement), so a frame can move it without a redraw.
  if (editor.transport.playing) return;
  const playheadX = x(editor.transport.position);
  if (playheadX !== markerX) {
    ctx.fillStyle = p.playhead;
    ctx.fillRect(playheadX, 0, 1, height);
  }
}

/**
 * How the notes under the playhead flash right now, as a short key. Two playback frames with the
 * same key draw the same flashes, so a canvas whose only moving part is the flash can skip the second.
 */
export function flashKey(editor: Editor, notes: readonly Note[], position: number): string {
  let key = '';
  for (const note of notes) {
    const flash = playingFlash(editor, note, position);
    if (flash > 0) key += `${note.id}:${Math.round(flash * FLASH_STEPS)};`;
  }
  return key;
}

/** While only the flash changes, redraw at most this often (ms). */
export const FLASH_FRAME_MS = 30;

/** Flash levels a redraw can tell apart: enough for a smooth fade, few enough to skip frames once a note holds steady. */
const FLASH_STEPS = 40;

/** The end of a note keeps only a slight rounding, so it reads as reaching its grid line. */
const NOTE_END_RADIUS = 1;

/** A note's path: its full width, with softer corners at the start than at the end. */
export function noteRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const start = Math.max(0, Math.min(r, w / 2, h / 2));
  const end = Math.min(start, NOTE_END_RADIUS);
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, [start, end, end, start]);
}

/**
 * A thin darker line just inside a note's end. Notes are drawn to their full length, so
 * back-to-back notes touch; this keeps where one ends and the next starts easy to see.
 */
export function drawNoteEndEdge(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  if (w < 4 || h < 3) return;
  const end = Math.min(r, NOTE_END_RADIUS, w / 2, h / 2);
  const fill = ctx.fillStyle;
  ctx.fillStyle = 'rgba(0, 0, 0, 0.3)';
  ctx.fillRect(x + w - 1, y + end, 1, h - end * 2);
  ctx.fillStyle = fill;
}

/** Rounded rect path (radius clamped to size). */
export function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, rr);
}

export type { NoteDisplay };
