import { css, html } from 'lit';
import { confirmPlainChordPlacement } from './zest';
import { showEditorToast } from './zest';
import { customElement } from 'lit/decorators.js';
import {
  CHORD_SETTING_LABELS,
  clampPitch,
  createId,
  degreeOf,
  inScale,
  loadScaled,
  isBlackKey,
  nearestInScale,
  pitchClass,
  pitchOfDegree,
  resolveGrid,
  snapTick,
  timeSigAt,
  toMidiVelocity,
  type ChordRegion,
  type ChordDraft,
  type ChordTrackEdit,
  type ChordSettingsKind,
  type Editor,
  type Note,
  type NoteId,
} from '../core';
import type { ChordDrag, ChordDragPhase, DisplayView, Engine, Toast } from '../engine/engine';
import { clamp, easeOut } from '../engine/ease';
import { clampScrollRow, handleWheel, maxScrollTick } from '../engine/interact';
import { mix, normalizeColor, withAlpha } from '../engine/theme';
import { CanvasElement } from './canvas-element';
import { icons } from './icons';
import { importMidiFiles } from './midi-io';
import { drawGhostNotes, drawNoteEndEdge, drawPlayhead, drawTimeGrid, FLASH_FRAME_MS, flashKey, noteFill, noteRect, playingFlash, resolveTrackColor, roundRect, type NoteState, type NoteStyle } from './paint';
import type { Palette } from './tokens';
import './zest';

const CHORD_ZONE_PX = 10;
const PASTE_CHORD_SETTINGS = [
  { isHeading: true, label: 'Paste chord settings' },
  ...Object.entries(CHORD_SETTING_LABELS).map(([value, label]) => ({ value, label })),
];
const stopMenuPointer = (event: Event) => event.stopPropagation();

type ChordDropPlanT =
  | { kind: 'place'; start: number; draft: ChordDraft; label: string }
  | { kind: 'edit'; start: number; draft: ChordDraft; edit: ChordTrackEdit; newId: string; label: string; commitLabel: string; insertion?: number };

const QUARTERS = ['', '¼', '½', '¾'];

/** "¾ bar", "1¼ bars", or beats when it isn't a quarter-bar step. */
const formatBars = (duration: number, bar: number) => {
  const quarters = Math.round((duration / bar) * 4);
  const isQuarterStep = Math.abs(quarters * bar / 4 - duration) < 1;
  if (!isQuarterStep) {
    const beats = Math.round((duration / (bar / 4)) * 100) / 100;
    return `${beats} ${beats === 1 ? 'beat' : 'beats'}`;
  }
  const whole = Math.floor(quarters / 4);
  const part = QUARTERS[quarters % 4];
  const isUnderOne = whole === 0;
  if (isUnderOne) return `${part} bar`;
  const isOne = quarters === 4;
  if (isOne) return '1 bar';
  return `${whole}${part} bars`;
};

type Zone = 'body' | 'start' | 'end';

interface Hit {
  note: Note;
  zone: Zone;
}

interface Gesture {
  move(e: PointerEvent): void;
  up(e: PointerEvent): void;
  cancel(): void;
}

const DRAG_THRESHOLD = 3;
/** How long the drop hint stays without a new drag event before it hides itself. */
const DROP_IDLE_MS = 700;
/** How far unselected notes fade toward the grid while something is selected. */
const SELECTION_FADE = 0.62;
const SELECTION_FADE_MS = 120;

/**
 * The note grid. Drag to select, move and resize notes. Double-click to add or delete.
 * Right-drag a note up or down to change its velocity (the whole selection if it is selected).
 * Renders on canvas; all state lives in the editor and engine.
 */
@customElement('maddie-piano-roll')
export class MaddiePianoRoll extends CanvasElement {
  static styles = [
    ...CanvasElement.styles,
    css`
      :host {
        min-height: 160px;
        background: var(--_row-white);
      }
      :host(:focus-visible) {
        outline: 3px solid var(--_focus);
        outline-offset: -3px;
      }
      .drop {
        position: absolute;
        inset: var(--space-2);
        display: grid;
        place-items: center;
        border: 2px dashed color-mix(in oklch, var(--_accent) 70%, transparent);
        border-radius: var(--_radius-sm);
        background: color-mix(in oklch, var(--_bg) 78%, transparent);
        pointer-events: none;
        opacity: 0;
        transform: scale(0.985);
        transition:
          opacity var(--_motion-fast) var(--_ease),
          transform var(--_motion-medium) var(--_ease);
      }
      .drop .icon {
        width: 1rem;
        height: 1rem;
      }
      :host([dropping]) .drop {
        opacity: 1;
        transform: none;
      }
      .marquee {
        position: absolute;
        display: none;
        pointer-events: none;
        border: 1px solid color-mix(in oklab, var(--_accent) 85%, transparent);
        background: color-mix(in oklab, var(--_accent) 10%, transparent);
        border-radius: 3px;
      }
    `,
  ];

  /** Per-note style override. Return `undefined` fields to keep defaults. */
  noteStyle?: (note: Note, state: NoteState) => NoteStyle | undefined;

  protected playheadKind: 'line' | 'marker' | null = 'line';
  /** The note flashes the canvas shows now (see `flashKey`). */
  private drawnFlashKey = '';
  private gesture: Gesture | null = null;
  private hover: { id: NoteId | null; zone: Zone | null } = { id: null, zone: null };
  private marquee!: HTMLElement;
  private lastPointer: PointerEvent | null = null;
  private autoScrollRaf = 0;
  private chordMenuTarget?: { editor: Editor; trackId: string; id: string; clientX: number; clientY: number };

  protected renderOverlay() {
    const chordMenu = [
      { value: 'copy', label: 'Copy chord settings' },
      { value: 'paste', label: 'Paste chord settings…', isDisabled: !this.ed?.chordTrack.hasCopiedSettings },
    ];
    return html`<div class="marquee" part="marquee"></div>
      <div class="drop" part="drop" aria-hidden="true">
        <z-badge size="md" kind="soft" tone="primary"><span slot="start">${icons.upload}</span>Drop MIDI files to add tracks</z-badge>
      </div>
      <z-context-menu .items=${chordMenu} @pointerdown=${stopMenuPointer} @wheel=${stopMenuPointer} @select=${this.onChordMenuSelect}>
        <span id="chord-menu-anchor"></span>
      </z-context-menu>
      <z-context-menu .items=${PASTE_CHORD_SETTINGS} @pointerdown=${stopMenuPointer} @wheel=${stopMenuPointer} @select=${this.onChordSettingsPaste}>
        <span id="chord-paste-anchor"></span>
      </z-context-menu>`;
  }

  connectedCallback() {
    super.connectedCallback();
    if (!this.hasAttribute('tabindex')) this.tabIndex = 0;
    this.setAttribute('role', 'application');
    this.setAttribute('aria-label', 'Piano roll');
    this.addEventListener('pointerdown', this.onPointerDown);
    this.addEventListener('pointermove', this.onHoverMove);
    this.addEventListener('pointerleave', this.onLeave);
    this.addEventListener('wheel', this.onWheel, { passive: false });
    this.addEventListener('contextmenu', this.onContextMenu);
    this.addEventListener('keydown', this.onContextMenuKey);
    this.addEventListener('dblclick', this.onDoubleClick);
    this.addEventListener('dragenter', this.onDragEnter);
    this.addEventListener('dragover', this.onDragOver);
    this.addEventListener('dragleave', this.onDragLeave);
    this.addEventListener('drop', this.onDrop);
    window.addEventListener('drop', this.onWindowDragEnd, true);
    window.addEventListener('dragend', this.onWindowDragEnd, true);
    window.addEventListener('keydown', this.onWindowKeyDown, true);
  }

  disconnectedCallback() {
    window.removeEventListener('drop', this.onWindowDragEnd, true);
    window.removeEventListener('dragend', this.onWindowDragEnd, true);
    window.removeEventListener('keydown', this.onWindowKeyDown, true);
    this.hideDropHint();
    super.disconnectedCallback();
  }

  // ── Drag & drop MIDI ────────────────────────────────────────────

  private dragDepth = 0;
  private dropIdleTimer?: ReturnType<typeof setTimeout>;

  // A host page can take file drops itself (Maddie's app opens .maddie files and asks about MIDI):
  // it calls `preventDefault()` on the drag events before they reach the roll, and the roll steps aside.
  private hasFiles(e: DragEvent) {
    return !e.defaultPrevented && [...(e.dataTransfer?.types ?? [])].includes('Files');
  }

  /** Shows "Drop MIDI files to add tracks" and keeps it up only while drag events keep coming. */
  private showDropHint() {
    this.toggleAttribute('dropping', true);
    clearTimeout(this.dropIdleTimer);
    // dragover repeats while a drag is over the roll (at least every ~550ms by spec). If it stops with no
    // drop or final dragleave (the drag left the window, was dropped elsewhere, or a dragleave was lost
    // inside the shadow tree), the drag is over, so the hint goes too.
    this.dropIdleTimer = setTimeout(this.hideDropHint, DROP_IDLE_MS);
  }

  private hideDropHint = () => {
    clearTimeout(this.dropIdleTimer);
    this.dropIdleTimer = undefined;
    this.dragDepth = 0;
    this.toggleAttribute('dropping', false);
  };

  private onDragEnter = (e: DragEvent) => {
    if (!this.hasFiles(e)) {
      // The page took this drag over, so its own overlay is showing: never show both.
      if (e.defaultPrevented) this.hideDropHint();
      return;
    }
    e.preventDefault();
    this.dragDepth++;
    this.showDropHint();
  };

  private onDragOver = (e: DragEvent) => {
    if (!this.hasFiles(e)) {
      if (e.defaultPrevented) this.hideDropHint();
      return;
    }
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    this.showDropHint();
  };

  private onDragLeave = () => {
    if (!this.hasAttribute('dropping')) return;
    if (--this.dragDepth <= 0) this.hideDropHint();
  };

  private onDrop = (e: DragEvent) => {
    // Any drop ends the drag, including one the page handled itself.
    this.hideDropHint();
    if (!this.hasFiles(e)) return;
    e.preventDefault();
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length && this.ed) void importMidiFiles(this.ed, files, this);
  };

  /** A drop or drag end anywhere on the page, or Escape, also ends the drag over the roll. */
  private onWindowDragEnd = () => {
    if (this.hasAttribute('dropping')) this.hideDropHint();
  };

  private onWindowKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && this.hasAttribute('dropping')) this.hideDropHint();
  };

  private showToast = (toast: Toast) => {
    showEditorToast(toast.message, toast.kind);
  };

  protected firstUpdated() {
    super.firstUpdated();
    this.marquee = this.renderRoot.querySelector('.marquee')!;
  }

  protected attach(editor: Editor, engine: Engine) {
    super.attach(editor, engine);
    const warmChordTools = () => {
      if (editor.chordRegions?.some((region) => region.performance)) void loadScaled().catch(() => {});
    };
    warmChordTools();
    window.addEventListener('keydown', this.trackAlt, true);
    window.addEventListener('keyup', this.trackAlt, true);
    this.track(editor.on('tracks', warmChordTools), editor.on('view', () => this.updateCursor()), engine.onToast(this.showToast), engine.onChordDrag(this.onChordDrag),
      () => {
        window.removeEventListener('keydown', this.trackAlt, true);
        window.removeEventListener('keyup', this.trackAlt, true);
      });
  }

  // ── Chord drop (from <maddie-chords>) ───────────────────────────

  /**
   * Where a dragged chord would land, and what dropping it does:
   * - empty space: place, 1 bar or fitted to end where the next chord starts;
   * - a chord's body: replace it (the new chord takes its start and length);
   * - a seam between two touching chords: insert, sliding the later chords right.
   * Nothing ever overlaps. Alt only skips snapping.
   */
  private chordDropPlan(drag: ChordDrag, isAltDown: boolean): ChordDropPlanT | undefined {
    const ed = this.ed!;
    const { x, y } = this.local(drag);
    const isOutside = x < 0 || y < 0 || x > this.width || y > this.height;
    if (isOutside) return;
    const view = ed.view;
    const pointerTick = this.tickAt(x);
    const zoneTicks = CHORD_ZONE_PX / view.pxPerTick;
    const bar = drag.draft.region.duration;
    const regions = ed.chordRegions;
    const end = (region: ChordRegion) => region.start + region.duration;

    if (regions) {
      for (let index = 0; index + 1 < regions.length; index++) {
        const left = regions[index];
        const right = regions[index + 1];
        const isTouching = end(left) === right.start;
        const isNearSeam = Math.abs(pointerTick - right.start) <= zoneTicks;
        if (!isTouching || !isNearSeam) continue;
        const at = right.start;
        const inserted = { ...drag.draft.region, id: createId(), start: at };
        const shifted = regions.map((region) => (region.start >= at ? { ...region, start: region.start + bar } : region));
        const moved = regions.length - index - 1;
        const edit = ed.chordTrack.prepare([...shifted, inserted]);
        if (!edit) return;
        const label = `Insert · moves ${moved} ${moved === 1 ? 'chord' : 'chords'}`;
        return { kind: 'edit', start: at, draft: drag.draft, edit, newId: inserted.id, label, insertion: at, commitLabel: 'Insert chord' };
      }
      const target = regions.find((region) => pointerTick >= region.start && pointerTick < end(region));
      if (target) {
        const isInBody = pointerTick - target.start > zoneTicks && end(target) - pointerTick > zoneTicks;
        if (!isInBody) return;
        const fitted = ed.chordTrack.fitDraft(drag.draft, target.duration);
        const replacement = { ...fitted.region, id: createId(), start: target.start };
        const edit = ed.chordTrack.prepare([...regions.filter((region) => region !== target), replacement]);
        if (!edit) return;
        return { kind: 'edit', start: target.start, draft: fitted, edit, newId: replacement.id, label: `Replace ${target.symbol}`, commitLabel: 'Replace chord' };
      }
    }

    const start = this.snap(pointerTick, { altKey: isAltDown }, 'floor');
    const next = regions?.find((region) => region.start > start);
    const room = next ? next.start - start : bar;
    const minimum = this.gridAt(start);
    const hasRoom = room >= Math.min(minimum, bar);
    if (!hasRoom) return;
    const duration = Math.min(bar, room);
    const draft = ed.chordTrack.fitDraft(drag.draft, duration);
    const isFitted = duration < bar;
    const label = isFitted ? `Fits ${formatBars(duration, bar)}` : '';
    return { kind: 'place', start, draft, label };
  }

  private revealChord(pitches: readonly number[]) {
    const ed = this.ed!;
    const rows = pitches.map((pitch) => ed.rowMap.rowOf(pitch) ?? ed.rowMap.virtual[pitch]);
    const { rowHeight, scrollRow = 0 } = ed.view;
    const top = scrollRow ?? 0;
    const hi = Math.min(...rows);
    const lo = Math.max(...rows);
    if (hi < top || lo >= top + this.height / rowHeight) {
      const center = (hi + lo) / 2 - this.height / rowHeight / 2;
      ed.setView({ scrollRow: clampScrollRow(ed, center) });
    }
  }

  private onChordDrag = async (drag: ChordDrag, phase: ChordDragPhase) => {
    const ed = this.ed;
    const engine = this.engine;
    if (!ed || !engine) return;
    const plan = phase === 'cancel' ? undefined : this.chordDropPlan(drag, this.isAltDown);
    if (!plan) {
      if (drag.overGrid || phase !== 'move') engine.clearPreview();
      drag.overGrid = false;
      drag.label = undefined;
      return;
    }
    const draft = plan.draft;
    const notes = draft.notes.map((note) => ({ ...note, start: plan.start + note.start }));
    const pitches = notes.length ? notes.map((note) => note.pitch) : draft.region.pitches;
    drag.label = plan.label || undefined;
    if (phase === 'move') {
      if (!drag.overGrid) this.revealChord(pitches);
      drag.overGrid = true;
      const isEdit = plan.kind === 'edit';
      if (isEdit) engine.previewChords(plan.edit, plan.insertion);
      if (!isEdit) engine.setPreview({ added: notes }, ed.view.snap);
      return;
    }
    const isMidiTrack = !ed.chordRegions;
    // On a regular track, take the preview notes down while the confirm is open, so nothing
    // looks placed before the user says yes (#111).
    if (isMidiTrack) engine.clearPreview();
    const isConfirmed = isMidiTrack ? await confirmPlainChordPlacement(this) : true;
    if (!isConfirmed) {
      engine.clearPreview();
      return;
    }
    try {
      const isEdit = plan.kind === 'edit';
      const isAdded = isEdit
        ? ed.chordTrack.commit(plan.edit, plan.commitLabel, [plan.newId])
        : ed.chordTrack.placeDraft(draft, plan.start);
      if (isAdded) {
        this.revealChord(pitches);
        ed.chordTrack.auditionPitches([draft.region]);
      }
      this.focus({ preventScroll: true });
    } catch (error) {
      engine.toast((error as Error).message, 'error');
    }
    engine.clearPreview();
  };

  /** Alt while dragging a chord from the panel skips snapping. The drag lives in another element, so track it here. */
  private isAltDown = false;
  private trackAlt = (event: KeyboardEvent) => {
    const wasAltDown = this.isAltDown;
    this.isAltDown = event.altKey;
    const hover = this.lastHover;
    if (wasAltDown !== this.isAltDown && hover && !this.gesture) this.updateCursor({ clientX: hover.clientX, clientY: hover.clientY, altKey: this.isAltDown });
  };

  protected resized() {
    if (!this.engine || !this.ed) return;
    this.engine.viewport = { width: this.width, height: this.height };
    const v = this.ed.view;
    if (v.scrollRow === null) this.centerOnContent();
    else this.ed.setView({ scrollRow: clampScrollRow(this.ed, v.scrollRow) });
  }

  /** Scroll so the notes (or middle C) are vertically centered. */
  centerOnContent() {
    this.engine?.centerOnNotes();
  }

  // ── Coordinates ─────────────────────────────────────────────────

  private tickAt(x: number) {
    const v = this.ed!.view;
    return v.scrollTick + x / v.pxPerTick;
  }

  private rowAt(y: number) {
    const v = this.ed!.view;
    return (v.scrollRow ?? 0) + y / v.rowHeight;
  }

  private pitchAt(y: number) {
    const ed = this.ed!;
    const pitch = ed.rowMap.pitchAt(this.rowAt(y));
    return ed.view.scaleLock && ed.key ? nearestInScale(pitch, ed.key) : pitch;
  }

  private gridAt(tick: number) {
    const ed = this.ed!;
    return resolveGrid(ed.view.grid, ed.ppq, ed.view.pxPerTick, timeSigAt(tick, ed.meta.timeSignature));
  }

  private snap(tick: number, e: { altKey: boolean }, mode: 'round' | 'floor' | 'ceil' = 'round') {
    const ed = this.ed!;
    if (!ed.view.snap || e.altKey) return Math.max(0, Math.round(tick));
    return Math.max(0, snapTick(tick, this.gridAt(tick), ed.meta.timeSignature, mode));
  }

  private noteRect(n: Note) {
    const ed = this.ed!;
    const v = ed.view;
    const row = ed.rowMap.rowOf(n.pitch);
    if (row === null) return null;
    return {
      x: (n.start - v.scrollTick) * v.pxPerTick,
      y: (row - (v.scrollRow ?? 0)) * v.rowHeight,
      w: Math.max(3, n.duration * v.pxPerTick),
      h: v.rowHeight,
    };
  }

  private hitTest(x: number, y: number): Hit | null {
    const ed = this.ed!;
    const engine = this.engine!;
    const from = this.tickAt(x - 10);
    const to = this.tickAt(x + 10);
    const notes = engine.visibleNotes(from, to);
    // Selected notes draw on top, so test them first.
    notes.sort((a, b) => Number(ed.isNoteSelected(b.id)) - Number(ed.isNoteSelected(a.id)));
    for (const n of notes) {
      const r = this.noteRect(n);
      if (!r || x < r.x || x > r.x + r.w || y < r.y || y > r.y + r.h) continue;
      const edge = clamp(r.w * 0.25, 3, 8);
      const zone: Zone = x > r.x + r.w - edge ? 'end' : x < r.x + edge && r.w > 12 ? 'start' : 'body';
      return { note: n, zone };
    }
    return null;
  }

  // ── Pointer ─────────────────────────────────────────────────────

  private onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    if (!this.ed?.chordRegions || this.gesture || e.composedPath().some((node) => node instanceof Element && node.localName === 'z-context-menu')) return;
    const { x, y } = this.local(e);
    const pitchedHit = this.hitTest(x, y)?.note.chordRegionId;
    const chord = this.hitRegion(x, y, pitchedHit);
    if (chord) this.openChordMenu(chord.region, e.clientX, e.clientY);
    else this.dismissChordMenus();
  };

  private onContextMenuKey = (event: KeyboardEvent) => {
    if (event.target !== this || event.defaultPrevented || (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))) return;
    const ed = this.ed;
    const region = ed?.selectedChordRegions[0];
    if (!ed || !region) return;
    event.preventDefault();
    const box = this.getBoundingClientRect();
    const rect = this.regionRect(region, this.engine!.displayView(performance.now()));
    this.openChordMenu(region, box.left + clamp(rect.x, 0, this.width), box.top + rect.y);
  };

  private openChordMenu(region: ChordRegion, clientX: number, clientY: number) {
    const editor = this.ed;
    if (!editor) return;
    this.dismissChordMenus();
    if (!editor.selection.has(region.id)) editor.select([region.id]);
    this.focus({ preventScroll: true });
    const target = { editor, trackId: editor.activeTrackId, id: region.id, clientX, clientY };
    this.chordMenuTarget = target;
    this.requestUpdate();
    void this.updateComplete.then(() => {
      if (target === this.chordMenuTarget) this.showChordMenu('chord-menu-anchor');
    });
  }

  private dismissChordMenus() {
    this.chordMenuTarget = undefined;
    for (const menu of this.renderRoot.querySelectorAll('z-context-menu')) {
      menu.shadowRoot?.querySelector<HTMLElement>(':popover-open')?.hidePopover();
    }
  }

  private showChordMenu(anchor: string) {
    const target = this.chordMenuTarget;
    if (!target || target.editor !== this.ed || target.trackId !== target.editor.activeTrackId) return;
    this.renderRoot.querySelector(`#${anchor}`)?.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: target.clientX, clientY: target.clientY,
    }));
  }

  private onChordMenuSelect = (event: CustomEvent<{ value: string }>) => {
    event.stopPropagation();
    const target = this.chordMenuTarget;
    if (!target || target.editor !== this.ed || target.trackId !== target.editor.activeTrackId) return;
    if (event.detail.value === 'copy') {
      if (target.editor.chordTrack.copySettings(target.id)) this.engine?.toast('Chord settings copied');
    } else if (event.detail.value === 'paste' && target.editor.chordTrack.hasCopiedSettings) {
      const panel = (event.currentTarget as HTMLElement).shadowRoot?.querySelector('[popover]');
      const openPasteMenu = () => {
        if (target === this.chordMenuTarget) this.showChordMenu('chord-paste-anchor');
      };
      // The original menu stays in the top layer through its closing animation.
      if (panel?.matches(':popover-open')) panel.addEventListener('toggle', openPasteMenu, { once: true });
      else openPasteMenu();
    }
  };

  private onChordSettingsPaste = (event: CustomEvent<{ value: ChordSettingsKind }>) => {
    event.stopPropagation();
    const target = this.chordMenuTarget;
    if (!target || target.editor !== this.ed || target.trackId !== target.editor.activeTrackId) return;
    void target.editor.chordTrack.pasteSettings(event.detail.value).catch((error: Error) => this.engine?.toast(error.message, 'error'));
  };

  private onPointerDown = (e: PointerEvent) => {
    const ed = this.ed;
    if (!ed || this.gesture) return;
    this.focus({ preventScroll: true });
    const { x, y } = this.local(e);

    if (e.button === 1) return this.begin(e, this.panGesture(e));
    if (e.button === 2) {
      if (ed.chordRegions) return;
      const rightHit = this.hitTest(x, y);
      if (!rightHit) return;
      return this.begin(e, this.velocityGesture(e, rightHit.note));
    }
    if (e.button !== 0) return;

    const hit = this.hitTest(x, y);

    if (ed.chordRegions) {
      const chord = this.hitRegion(x, y, hit?.note.chordRegionId);
      if (chord) {
        if (chord.edge === 'body' && ed.sections.isContentSelected(ed.activeTrackId, chord.region.id)) {
          return this.begin(e, this.sectionContentGesture(e, chord.region));
        }
        ed.sections.clearContentSelection();
        return this.begin(e, this.regionGesture(e, chord.region, chord.edge));
      }
      ed.sections.select([]);
      ed.sections.clearContentSelection();
      return this.begin(e, this.marqueeGesture(e));
    }

    if (hit) {
      // Alt (Option on Mac): drag a note up or down to change its velocity, or click it to use its velocity for new notes.
      if (hit.zone === 'body' && e.altKey) return this.begin(e, this.velocityGesture(e, hit.note, { isAdoptOnClick: true }));
      if (hit.zone === 'body' && ed.sections.isContentSelected(ed.activeTrackId, hit.note.id)) {
        return this.begin(e, this.sectionContentGesture(e, hit.note));
      }
      ed.sections.clearContentSelection();
      if (hit.zone !== 'body') return this.begin(e, this.resizeGesture(e, hit));
      return this.begin(e, this.moveGesture(e, hit.note));
    }
    ed.sections.select([]);
    ed.sections.clearContentSelection();
    return this.begin(e, this.marqueeGesture(e));
  };

  private onDoubleClick = (e: MouseEvent) => {
    const ed = this.ed;
    if (!ed || ed.chordRegions) return;
    const { x, y } = this.local(e);
    const hit = this.hitTest(x, y);
    if (hit) {
      ed.commands.delete([hit.note.id]);
      return;
    }
    const start = this.snap(this.tickAt(x), e, 'floor');
    const pitch = this.pitchAt(y);
    ed.commands.add([{ pitch, start, duration: this.defaultLength(start), velocity: ed.view.noteVelocity }]);
    ed.audition(pitch);
  };

  private begin(e: PointerEvent, gesture: Gesture) {
    this.gesture = gesture;
    this.hover = { id: null, zone: null };
    this.engine?.setHover(null);
    this.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      this.lastPointer = ev;
      gesture.move(ev);
      this.autoScroll();
    };
    const end = (ev: PointerEvent, cancel = false) => {
      this.removeEventListener('pointermove', move);
      this.removeEventListener('pointerup', up);
      this.removeEventListener('pointercancel', cancelled);
      window.removeEventListener('keydown', esc, true);
      cancelAnimationFrame(this.autoScrollRaf);
      this.autoScrollRaf = 0;
      if (this.hasPointerCapture(ev.pointerId)) this.releasePointerCapture(ev.pointerId);
      this.gesture = null;
      this.lastPointer = null;
      if (cancel) gesture.cancel();
      else gesture.up(ev);
      this.engine?.clearPreview();
      this.engine && (this.engine.held = new Set());
      this.marquee.style.display = 'none';
      this.updateCursor(ev);
    };
    const up = (ev: PointerEvent) => end(ev);
    const cancelled = (ev: PointerEvent) => end(ev, true);
    const esc = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.stopPropagation();
      ev.preventDefault();
      end(e, true);
    };
    this.addEventListener('pointermove', move);
    this.addEventListener('pointerup', up);
    this.addEventListener('pointercancel', cancelled);
    window.addEventListener('keydown', esc, true);
  }

  /** Scroll horizontally when dragging near a time-axis edge. */
  private autoScroll() {
    if (this.autoScrollRaf) return;
    const step = () => {
      this.autoScrollRaf = 0;
      const e = this.lastPointer;
      const ed = this.ed;
      if (!e || !ed || !this.gesture) return;
      const { x } = this.local(e);
      const edge = 28;
      const speed = (d: number) => Math.sign(d) * Math.min(24, Math.pow(Math.abs(d) / edge, 1.6) * 10);
      const dx = x < edge ? speed(x - edge) : x > this.width - edge ? speed(x - (this.width - edge)) : 0;
      if (!dx) return;
      const v = ed.view;
      ed.setView({
        scrollTick: Math.min(v.scrollTick + dx / v.pxPerTick, maxScrollTick(ed)),
      });
      this.gesture.move(e);
      this.autoScrollRaf = requestAnimationFrame(step);
    };
    this.autoScrollRaf = requestAnimationFrame(step);
  }

  private regionRect(region: ChordRegion, view: Pick<DisplayView, 'scrollTick' | 'scrollRow' | 'pxPerTick' | 'rowHeight'>, pitches = region.pitches) {
    const map = this.ed!.rowMap;
    const rows = pitches.map((pitch) => map.rowOf(pitch) ?? map.virtual[pitch]);
    const y = clamp((Math.min(...rows) - (view.scrollRow ?? 0)) * view.rowHeight - 17, 0, Math.max(0, this.height - 17));
    const bottom = clamp((Math.max(...rows) + 1 - (view.scrollRow ?? 0)) * view.rowHeight + 2, y + 17, Math.max(y + 17, this.height));
    return { x: (region.start - view.scrollTick) * view.pxPerTick, y, w: Math.max(3, region.duration * view.pxPerTick), h: bottom - y };
  }

  private hitRegion(x: number, y: number, owner?: string) {
    const ed = this.ed!;
    const engine = this.engine!;
    const view = engine.displayView(performance.now());
    const notes = engine.visibleNotes(view.scrollTick, view.scrollTick + this.width / view.pxPerTick);
    let hit: { region: ChordRegion; edge: Zone } | null = null;
    for (const { region, box } of this.regionBoxes(ed.chordRegions ?? [], view, notes)) {
      const inside = x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;
      if (!inside && owner !== region.id) continue;
      const edge = Math.min(7, box.w / 4);
      const zone: Zone = x > box.x + box.w - edge ? 'end' : x < box.x + edge ? 'start' : 'body';
      hit = { region, edge: zone };
      if (owner === region.id) break;
    }
    return hit;
  }

  private regionGesture(down: PointerEvent, region: ChordRegion, edge: Zone): Gesture {
    const ed = this.ed!;
    const engine = this.engine!;
    const source = ed.chordRegions;
    const track = ed.activeTrackId;
    const origin = this.local(down);
    const add = down.shiftKey || down.metaKey || down.ctrlKey;
    const wasSelected = ed.selection.has(region.id);
    if (!wasSelected) ed.select([region.id], add ? 'add' : 'replace');
    const selected = ed.selectedChordRegions;
    // Holding a chord's body plays it on a loop, pattern and all, until the mouse comes up.
    const isBody = edge === 'body';
    const stopLoop = isBody ? ed.chordTrack.auditionLoop(region) : undefined;
    let dragging = false;
    let edit: ChordTrackEdit | undefined;
    let lastPosition = '';
    let error = '';
    const move = (event: PointerEvent) => {
      if (ed.activeTrackId !== track || ed.chordRegions !== source) return;
      const p = this.local(event);
      if (!dragging && Math.hypot(p.x - origin.x, p.y - origin.y) < DRAG_THRESHOLD) return;
      // The held-chord preview is for listening; once the chord moves, it stops.
      if (!dragging) stopLoop?.();
      dragging = true;
      const raw = this.tickAt(p.x) - this.tickAt(origin.x) + (edge === 'end' ? region.start + region.duration : region.start);
      const tick = this.snap(raw, event);
      const octave = edge === 'body' ? Math.round((this.pitchAt(p.y) - this.pitchAt(origin.y)) / 12) : 0;
      const location = tick + ':' + octave;
      if (lastPosition === location) return;
      lastPosition = location;
      const regions = edge === 'body' ? ed.chordTrack.planMove(region.id, tick, octave, selected) : ed.chordTrack.planResize(region.id, edge, tick);
      try {
        edit = regions && ed.chordTrack.prepare(regions);
        error = '';
      } catch (cause) {
        edit = undefined;
        error = (cause as Error).message;
      }
      if (edit) {
        const placed = edit.regions.find((item) => item.id === region.id)!;
        const reordered = edit.regions.some((item, i) => item.id !== source?.[i]?.id);
        engine.previewChords(edit, reordered ? placed.start : undefined);
      } else engine.clearPreview();
    };
    return {
      move,
      up: (event) => {
        stopLoop?.();
        if (ed.activeTrackId !== track || ed.chordRegions !== source) return;
        if (!dragging) {
          if (wasSelected) ed.select([region.id], add ? 'toggle' : 'replace');
          return;
        }
        move(event);
        if (edit) ed.chordTrack.commit(edit, edge === 'body' ? 'Move chords' : 'Resize chord');
        else if (error) engine.toast(error, 'error');
      },
      cancel() {
        stopLoop?.();
      },
    };
  }

  private defaultLength(at: number) {
    const ed = this.ed!;
    return ed.view.noteLength ?? Math.max(this.gridAt(at), ed.ppq / 4);
  }

  /** Vertical move for a set of notes: by rows, or by scale degree when locked. */
  private shiftPitch(anchor: Note, targetPitch: number) {
    const ed = this.ed!;
    const key = ed.key;
    if (ed.view.scaleLock && key) {
      const d = degreeOf(nearestInScale(targetPitch, key), key) - degreeOf(nearestInScale(anchor.pitch, key), key);
      return (p: number) => clampPitch(pitchOfDegree(degreeOf(nearestInScale(p, key), key) + d, key));
    }
    const map = ed.rowMap;
    const from = map.rowOf(anchor.pitch) ?? map.virtual[anchor.pitch];
    const to = map.rowOf(targetPitch) ?? map.virtual[targetPitch];
    const dRow = Math.round(to - from);
    return (p: number) => {
      const row = map.rowOf(p);
      return row === null ? clampPitch(p + (targetPitch - anchor.pitch)) : map.pitchAt(clamp(row + dRow, 0, map.length - 1));
    };
  }

  private sectionContentGesture(down: PointerEvent, anchor: Note | ChordRegion): Gesture {
    const ed = this.ed!;
    const engine = this.engine!;
    const source = ed.doc;
    const selection = ed.sections.contentSelection;
    const track = ed.activeTrackId;
    const origin = this.local(down);
    const startTick = this.tickAt(origin.x);
    const notes = ed.selectedNotes;
    const regions = ed.chordRegions;
    const selectedRegions = new Set(ed.selection);
    const anchorBar = ed.sections.barAt(anchor.start);
    const anchorLine = ed.sections.barToTick(anchorBar);
    let offset = 0;
    let dragging = false;
    const current = () => ed.doc === source && ed.activeTrackId === track && ed.sections.contentSelection === selection;
    const move = (event: PointerEvent) => {
      if (!current()) return;
      const x = this.local(event).x;
      if (!dragging && Math.abs(x - origin.x) < DRAG_THRESHOLD) return;
      dragging = true;
      const bars = ed.sections.barAt(anchorLine + this.tickAt(x) - startTick, true) - anchorBar;
      offset = ed.sections.contentBarOffset(anchor.start, bars);
      engine.sectionContentOffset = offset;
      engine.setPreview({
        overrides: new Map(notes.map((note) => [note.id, { ...note, start: note.start + offset }])),
        regions: regions?.map((region) => selectedRegions.has(region.id) ? { ...region, start: region.start + offset } : region),
        sectionMove: offset ? { start: anchor.start + offset, bars: ed.sections.barAt(anchorLine + offset) - anchorBar } : undefined,
      }, true);
      this.setCursor('grabbing');
    };
    return {
      move,
      up: (event) => {
        move(event);
        engine.sectionContentOffset = 0;
        if (!current()) return;
        if (!dragging) {
          ed.select([anchor.id], down.shiftKey || down.metaKey || down.ctrlKey ? 'toggle' : 'replace');
          return;
        }
        try {
          ed.sections.moveContent(offset);
        } catch (error) {
          engine.toast((error as Error).message, 'error');
        }
      },
      cancel: () => { engine.sectionContentOffset = 0; },
    };
  }

  private moveGesture(down: PointerEvent, anchor: Note): Gesture {
    const ed = this.ed!;
    const engine = this.engine!;
    const wasSelected = ed.selection.has(anchor.id);
    if (down.shiftKey) ed.select([anchor.id], 'toggle');
    else if (!wasSelected) ed.select([anchor.id]);
    if (!ed.selection.has(anchor.id)) return { move() {}, up() {}, cancel() {} };

    const origin = this.local(down);
    const originTick = this.tickAt(origin.x);
    const originPitch = this.pitchAt(origin.y);
    const notes = ed.selectedNotes;
    const minStart = Math.min(...notes.map((n) => n.start));
    const gestureId = createId();
    let dragging = false;
    let moved: Note[] = [];
    let copy = false;
    let lastPitch = anchor.pitch;
    ed.audition(anchor.pitch, anchor.velocity);

    return {
      move: (e) => {
        const p = this.local(e);
        if (!dragging && Math.hypot(p.x - origin.x, p.y - origin.y) < DRAG_THRESHOLD) return;
        dragging = true;
        let dx = this.tickAt(p.x) - originTick;
        let targetPitch = this.pitchAt(p.y);
        if (e.shiftKey) {
          // Lock to the dominant axis.
          if (Math.abs(p.x - origin.x) > Math.abs(p.y - origin.y)) targetPitch = originPitch;
          else dx = 0;
        }
        const newStart = dx === 0 ? anchor.start : this.snap(anchor.start + dx, e);
        const dt = Math.max(-minStart, newStart - anchor.start);
        const shift = this.shiftPitch(anchor, anchor.pitch + (targetPitch - originPitch));
        moved = notes.map((n) => ({ ...n, start: n.start + dt, pitch: shift(n.pitch) }));
        copy = e.metaKey || e.ctrlKey;
        if (copy) {
          engine.setPreview({ added: moved.map((n) => ({ ...n, id: `copy:${n.id}` })) }, ed.view.snap);
        } else {
          engine.setPreview({ overrides: new Map(moved.map((n) => [n.id, n])) }, ed.view.snap && !e.altKey);
        }
        const a = moved.find((n) => n.id === anchor.id)!;
        if (a.pitch !== lastPitch) {
          lastPitch = a.pitch;
          ed.audition(a.pitch, a.velocity);
        }
        this.setCursor(copy ? 'copy' : 'grabbing');
      },
      up: () => {
        if (!dragging) {
          // Click on a note in a group selects just that note.
          if (!down.shiftKey && wasSelected && ed.selection.size > 1) ed.select([anchor.id]);
          return;
        }
        if (copy) {
          ed.commands.add(moved.map(({ id: _id, ...n }) => n), { gestureId });
        } else {
          ed.commands.update(moved.map(({ id, start, pitch }) => ({ id, start, pitch })), 'Move notes', { gestureId });
        }
      },
      cancel: () => {},
    };
  }

  private resizeGesture(down: PointerEvent, hit: Hit): Gesture {
    const ed = this.ed!;
    const engine = this.engine!;
    if (!ed.selection.has(hit.note.id)) ed.select([hit.note.id], down.shiftKey ? 'add' : 'replace');
    const notes = ed.selectedNotes;
    const anchor = hit.note;
    const edge = hit.zone;
    const originTick = this.tickAt(this.local(down).x);
    const min = (n: Note) => (ed.view.snap && !down.altKey ? Math.min(this.gridAt(n.start), n.duration) : Math.max(1, ed.ppq / 64));
    let resized: Note[] = [];

    return {
      move: (e) => {
        const dx = this.tickAt(this.local(e).x) - originTick;
        if (edge === 'end') {
          const end = anchor.start + anchor.duration;
          const delta = this.snap(end + dx, e) - end;
          resized = notes.map((n) => ({ ...n, duration: Math.max(min(n), n.duration + delta) }));
        } else {
          const delta = this.snap(anchor.start + dx, e) - anchor.start;
          resized = notes.map((n) => {
            const end = n.start + n.duration;
            const start = clamp(n.start + delta, 0, end - min(n));
            return { ...n, start, duration: end - start };
          });
        }
        engine.setPreview({ overrides: new Map(resized.map((n) => [n.id, n])) }, ed.view.snap && !e.altKey);
      },
      up: () => {
        if (!resized.length) return;
        ed.commands.update(resized.map(({ id, start, duration }) => ({ id, start, duration })), 'Resize notes');
        const a = resized.find((n) => n.id === anchor.id);
        if (a) ed.setView({ noteLength: a.duration });
      },
      cancel: () => {},
    };
  }

  private marqueeGesture(down: PointerEvent): Gesture {
    const ed = this.ed!;
    const origin = this.local(down);
    const initial = down.shiftKey || down.metaKey || down.ctrlKey ? [...ed.selection] : [];
    let dragging = false;
    // Notes inside the box. Each one plays as it enters, so a fast sweep sounds like a chord.
    let inside = new Set<NoteId>();

    return {
      move: (e) => {
        const p = this.local(e);
        if (!dragging && Math.hypot(p.x - origin.x, p.y - origin.y) < DRAG_THRESHOLD) return;
        dragging = true;
        const x0 = Math.min(origin.x, p.x);
        const x1 = Math.max(origin.x, p.x);
        const y0 = Math.min(origin.y, p.y);
        const y1 = Math.max(origin.y, p.y);
        Object.assign(this.marquee.style, {
          display: 'block',
          left: `${x0}px`,
          top: `${y0}px`,
          width: `${x1 - x0}px`,
          height: `${y1 - y0}px`,
        });
        const hits = ed
          .notesInRange(this.tickAt(x0), this.tickAt(x1))
          .filter((n) => {
            const r = this.noteRect(n);
            return r && r.y + r.h > y0 && r.y < y1;
          });
        const played = new Set<number>();
        for (const n of hits) {
          if (inside.has(n.id) || n.muted || played.has(n.pitch)) continue;
          played.add(n.pitch);
          ed.audition(n.pitch, n.velocity);
        }
        inside = new Set(hits.map((n) => n.id));
        ed.select([...initial, ...inside]);
      },
      up: () => {
        if (dragging || down.shiftKey || down.metaKey || down.ctrlKey) return;
        ed.clearSelection();
        this.engine?.pauseFollow();
        ed.setInsertMarker(this.snap(this.tickAt(origin.x), down, 'floor'));
      },
      cancel: () => ed.select(initial),
    };
  }


  /**
   * Drag a note up or down to change its velocity (selected notes move together). The note plays
   * on press and again at its new velocity on release, and that velocity becomes the one for new notes.
   * With `isAdoptOnClick`, a click without a drag takes the note's velocity for new notes.
   */
  private velocityGesture(down: PointerEvent, hit: Note, { isAdoptOnClick = false } = {}): Gesture {
    const ed = this.ed!;
    const engine = this.engine!;
    if (!ed.selection.has(hit.id)) ed.select([hit.id]);
    const notes = ed.selectedNotes;
    const y0 = this.local(down).y;
    let dragging = false;
    let changed: Note[] = [];
    this.auditionNote(hit, hit.velocity);
    this.setCursor('ns-resize');
    return {
      move: (e) => {
        const dy = y0 - this.local(e).y;
        if (!dragging && Math.abs(dy) < DRAG_THRESHOLD) return;
        dragging = true;
        const d = dy / 160;
        changed = notes.map((n) => ({ ...n, velocity: clamp(n.velocity + d, 0, 1) }));
        engine.setPreview({ overrides: new Map(changed.map((n) => [n.id, n])) });
        this.setCursor('ns-resize');
      },
      up: () => {
        if (!changed.length) {
          if (isAdoptOnClick) this.adoptVelocity(hit.velocity);
          return;
        }
        ed.commands.update(changed.map(({ id, velocity }) => ({ id, velocity })), 'Change velocity');
        const velocity = changed.find((n) => n.id === hit.id)?.velocity ?? ed.view.noteVelocity;
        ed.setView({ noteVelocity: velocity });
        this.auditionNote(hit, velocity);
      },
      cancel: () => {},
    };
  }

  /** Play a note at a velocity, if its track can be heard. */
  private auditionNote(note: Note, velocity: number) {
    const ed = this.ed;
    if (!ed || note.muted || velocity <= 0 || !ed.isTrackAudible(ed.activeTrackId)) return;
    ed.audition(note.pitch, velocity);
  }

  /** New notes use this velocity from now on. */
  private adoptVelocity(velocity: number) {
    const ed = this.ed;
    if (!ed) return;
    ed.setView({ noteVelocity: velocity });
    this.engine?.toast(`New notes will use velocity ${toMidiVelocity(velocity)}`);
  }

  private panGesture(down: PointerEvent): Gesture {
    const ed = this.ed!;
    const start = { x: down.clientX, y: down.clientY, tick: ed.view.scrollTick, row: ed.view.scrollRow ?? 0 };
    this.engine?.pauseFollow();
    this.setCursor('grabbing');
    return {
      move: (e) => {
        const v = ed.view;
        ed.setView({
          scrollTick: Math.min(start.tick - (e.clientX - start.x) / v.pxPerTick, maxScrollTick(ed)),
          scrollRow: clampScrollRow(ed, start.row - (e.clientY - start.y) / v.rowHeight),
        });
      },
      up: () => {},
      cancel: () => {},
    };
  }

  // ── Hover & cursor ──────────────────────────────────────────────

  private onHoverMove = (e: PointerEvent) => {
    if (this.gesture || !this.ed) return;
    this.lastHover = e;
    this.updateCursor(e);
  };

  /** Where the pointer last hovered, so pressing or releasing Alt can update the cursor in place. */
  private lastHover: { clientX: number; clientY: number } | null = null;

  private onLeave = () => {
    this.lastHover = null;
    if (this.gesture) return;
    this.hover = { id: null, zone: null };
    this.engine?.setHover(null);
    this.engine?.invalidate();
  };

  private updateCursor(e?: { clientX: number; clientY: number; altKey?: boolean }) {
    const ed = this.ed;
    if (!ed || this.gesture) return;
    let hit: Hit | null = null;
    if (e) {
      const { x, y } = this.local(e);
      if (x >= 0 && y >= 0 && x <= this.width && y <= this.height) {
        hit = this.hitTest(x, y);
      }
    }
    const prev = this.hover;
    this.hover = { id: hit?.note.id ?? null, zone: hit?.zone ?? null };
    this.engine?.setHover(this.hover.id);
    if (prev.id !== this.hover.id) this.engine?.invalidate();
    if (ed.chordRegions && e) {
      const { x, y } = this.local(e);
      const chord = this.hitRegion(x, y, hit?.note.chordRegionId);
      return this.setCursor(chord ? (chord.edge === 'body' ? 'grab' : 'ew-resize') : 'default');
    }
    const isAltDown = e?.altKey ?? this.isAltDown;
    if (hit && hit.zone === 'body' && isAltDown) return this.setCursor('ns-resize');
    if (hit) return this.setCursor(hit.zone === 'body' ? 'grab' : 'ew-resize');
    this.setCursor('default');
  }

  private setCursor(cursor: string) {
    if (this.style.cursor !== cursor) this.style.cursor = cursor;
  }

  private onWheel = (e: WheelEvent) => {
    if (!this.ed) return;
    const { x, y } = this.local(e);
    handleWheel(this.ed, e, x, y);
    this.updateCursor(e);
  };

  // ── Drawing ─────────────────────────────────────────────────────

  private *regionBoxes(regions: readonly ChordRegion[], view: DisplayView, notes: readonly Note[]) {
    const pitchesByRegion = new Map<string, Set<number>>();
    for (const note of notes) {
      if (!note.chordRegionId) continue;
      const pitches = pitchesByRegion.get(note.chordRegionId) ?? new Set<number>();
      pitches.add(note.pitch);
      pitchesByRegion.set(note.chordRegionId, pitches);
    }
    for (const region of regions) {
      const x = (region.start - view.scrollTick) * view.pxPerTick;
      if (x >= this.width || x + Math.max(3, region.duration * view.pxPerTick) <= 0) continue;
      const pitches = [...region.pitches, ...pitchesByRegion.get(region.id) ?? []];
      yield { region, box: this.regionRect(region, view, pitches) };
    }
  }

  private drawRegions(ctx: CanvasRenderingContext2D, ed: Editor, engine: Engine, view: DisplayView, p: Palette, color: string, notes: readonly Note[]) {
    const regions = engine.preview.regions ?? ed.chordRegions;
    if (!regions) return;
    ctx.save();
    ctx.font = `600 11px ${p.font}`;
    ctx.textBaseline = 'middle';
    for (const { region, box } of this.regionBoxes(regions, view, notes)) {
      const selected = ed.selection.has(region.id);
      const opacity = region.muted ? 0.5 : 1;
      ctx.fillStyle = withAlpha(color, (selected ? 0.22 : 0.10) * opacity);
      ctx.strokeStyle = withAlpha(color, (selected ? 0.95 : 0.55) * opacity);
      ctx.setLineDash(region.muted ? [4, 3] : []);
      roundRect(ctx, box.x + 0.5, box.y + 0.5, Math.max(1, box.w - 1), box.h - 1, 4);
      ctx.fill();
      ctx.stroke();
      ctx.save();
      ctx.beginPath();
      ctx.rect(box.x + 2, box.y + 1, Math.max(0, box.w - 4), 16);
      ctx.clip();
      ctx.fillStyle = region.muted ? withAlpha(p.text, 0.65) : p.text;
      ctx.fillText(region.symbol, box.x + 6, box.y + 9);
      ctx.restore();
    }
    if (engine.preview.insertion !== undefined) {
      ctx.fillStyle = p.accent;
      const x = (engine.preview.insertion - view.scrollTick) * view.pxPerTick;
      ctx.fillRect(x - 1.5, 0, 3, this.height);
    }
    ctx.restore();
  }

  private fade = { from: 0, to: 0, at: 0 };

  /** 0 → 1 as a selection appears, eased over a short fade. Keeps frames coming until it settles. */
  private selectionFade(hasSelection: boolean, now: number, engine: Engine): number {
    const target = hasSelection ? 1 : 0;
    const isNewTarget = target !== this.fade.to;
    if (isNewTarget) {
      const current = this.fadeAt(now);
      this.fade = { from: current, to: target, at: now };
    }
    const amount = this.fadeAt(now);
    const isSettled = amount === this.fade.to;
    if (!isSettled) engine.invalidate();
    return amount;
  }

  private fadeAt(now: number): number {
    const progress = clamp((now - this.fade.at) / SELECTION_FADE_MS, 0, 1);
    const eased = progress >= 1 ? 1 : easeOut(progress);
    return this.fade.from + (this.fade.to - this.fade.from) * eased;
  }

  /** A selected note: a ring in the text color, with a thin gap of grid color between it and the note. */
  private drawSelectionRing(ctx: CanvasRenderingContext2D, p: Palette, x: number, y: number, width: number, height: number, radius: number, outline?: string) {
    ctx.lineWidth = 1;
    ctx.strokeStyle = p.bg;
    roundRect(ctx, x - 0.5, y - 0.5, width + 1, height + 1, radius + 0.5);
    ctx.stroke();
    ctx.lineWidth = 2;
    ctx.strokeStyle = outline ?? p.text;
    roundRect(ctx, x - 2, y - 2, width + 4, height + 4, radius + 2);
    ctx.stroke();
  }

  /** While playing, only a change in which notes flash, or a take being recorded, changes this canvas. */
  protected redrawsDuringPlayback(now: number, ed: Editor, engine: Engine): boolean {
    if (ed.recorder.recording) return true;
    // The flash fades at most 30 times a second: smooth enough, and half the redraws while notes fade.
    if (now - this.drawnAt < FLASH_FRAME_MS) return false;
    const pos = ed.transport.position;
    return flashKey(ed, engine.visibleNotes(pos, pos + 1), pos) !== this.drawnFlashKey;
  }

  protected draw(ctx: CanvasRenderingContext2D, now: number, ed: Editor, engine: Engine, p: Palette) {
    const { width: w, height: h } = this;
    const v = engine.displayView(now);
    const rows = engine.rows;
    const rh = v.rowHeight;
    const key = ed.key;
    const highlight = ed.view.scaleHighlight && key;

    // Rows. One meaning per shade: with a key shown, rows mark the scale (out = darker, root = tinted)
    // and the keyboard alone shows black/white. Without a key, rows mark black keys.
    ctx.fillStyle = p['row-white'];
    ctx.fillRect(0, 0, w, h);
    const rootTint = withAlpha(p.scale, 0.07);
    for (const pitch of rows.pitches()) {
      const y = (rows.rowOf(pitch, now) - v.scrollRow) * rh;
      if (y > h || y + rh < 0) continue;
      const alpha = rows.alphaOf(pitch, now);
      if (alpha <= 0.01) continue;
      const fill = highlight
        ? !inScale(pitch, key)
          ? p['row-out']
          : pitchClass(pitch) === key.root
            ? rootTint
            : null
        : isBlackKey(pitch)
          ? p['row-black']
          : null;
      if (fill) {
        ctx.globalAlpha = alpha;
        ctx.fillStyle = fill;
        ctx.fillRect(0, y, w, rh);
        ctx.globalAlpha = 1;
      }
      // Octave boundary under each C, faint line under the rest.
      ctx.fillStyle = pitchClass(pitch) === 0 ? p.border : p['line-row'];
      ctx.fillRect(0, Math.round(y + rh) - 1, w, 1);
    }

    if (ed.sections.selected.size) {
      ctx.fillStyle = withAlpha(p.scale, 0.09);
      for (const { section, start, end } of ed.sections.ranges()) {
        if (ed.sections.selected.has(section.id)) {
          ctx.fillRect((start - v.scrollTick) * v.pxPerTick, 0, (end - start) * v.pxPerTick, h);
        }
      }
    }
    drawTimeGrid(ctx, ed, engine, v, p, w, 0, h, now);

    // Other tracks sit behind the active one.
    drawGhostNotes(ctx, engine, v, p, w, h, now);

    // Notes. Unselected first, selected on top.
    const from = v.scrollTick;
    const to = from + w / v.pxPerTick;
    const notes = engine.visibleNotes(from, to);
    const isSelected = (n: Note) => ed.chordRegions && n.chordRegionId ? ed.selection.has(n.chordRegionId) : ed.isNoteSelected(n.id);
    notes.sort((a, b) => Number(isSelected(a)) - Number(isSelected(b)));
    const pos = ed.transport.position;
    const dragging = engine.previewing;
    const radius = p.noteRadius;
    ctx.textBaseline = 'middle';
    ctx.font = `600 10px ${p.font}`;

    // The active track's notes keep the track color, drawn fully solid (other tracks are ghosts).
    const activeTrackColor = resolveTrackColor(p, ed.getTrackColor(ed.activeTrackId));
    this.drawRegions(ctx, ed, engine, v, p, activeTrackColor, notes);

    // While anything is selected, the other notes fade toward the grid so the selection stands out.
    const hasSelection = notes.some(isSelected);
    const fadeAmount = this.selectionFade(hasSelection, now, engine);
    const fadedColor = (color: string) => mix(color, p.bg, SELECTION_FADE * fadeAmount);

    const isTrackAudible = ed.isTrackAudible(ed.activeTrackId);
    // TODO(design): Decide whether inactive notes should become editable.
    const drawNote = (n: Note, d: ReturnType<typeof engine.notes.resolve>, state: NoteState) => {
      // Snap both ends to whole pixels, the way grid lines are drawn, so every note ends
      // exactly on the line where it ends (no gap, and the same at every zoom and scroll).
      const startX = (d.start - v.scrollTick) * v.pxPerTick;
      const x = Math.round(startX);
      const nw = Math.max(3, Math.round(startX + d.duration * v.pxPerTick) - x);
      if (x > w || x + nw < 0) return;
      const row = rows.rowOf(d.pitch, now);
      const isSilent = !isTrackAudible || Boolean(n.muted);
      const alpha = d.alpha * rows.alphaOf(Math.round(d.pitch), now) * (isSilent ? 0.3 : 1);
      if (alpha <= 0.01) return;
      const inner = Math.max(2, rh - 2);
      const nh = inner * d.scale;
      const y = (row - v.scrollRow) * rh + 1 + (inner - nh) / 2;
      if (y > h || y + nh < 0) return;
      const style = this.noteStyle?.(n, state);
      const ownColor = style?.fill ? normalizeColor(style.fill) : activeTrackColor;
      const shouldFade = !state.selected && fadeAmount > 0;
      const base = shouldFade ? fadedColor(ownColor) : ownColor;
      ctx.globalAlpha = alpha;
      noteRect(ctx, x, y, nw, nh, radius);
      ctx.fillStyle = noteFill(p, base, { velocity: 1 }, state);
      ctx.fill();
      drawNoteEndEdge(ctx, x, y, nw, nh, radius);
      // Chord-track notes sit inside the chord's own box, which already shows selection.
      const shouldRing = state.selected && !ed.chordRegions;
      if (shouldRing) this.drawSelectionRing(ctx, p, x, y, nw, nh, radius, style?.outline);
      ctx.globalAlpha = 1;
    };

    for (const n of notes) {
      const d = engine.notes.resolve(n, now);
      const selected = isSelected(n) || n.id.startsWith('copy:');
      drawNote(n, d, {
        selected,
        hovered: !dragging && engine.hoverId === n.id,
        playing: playingFlash(ed, n, pos),
      });
    }
    for (const { note, display } of engine.notes.resolveDying(now)) {
      drawNote(note, display, { selected: false, hovered: false, playing: 0 });
    }

    // Notes being recorded: grow from their start to the playhead.
    if (ed.recorder.recording) {
      for (const r of ed.recorder.held) {
        const note: Note = { id: `rec-${r.pitch}`, pitch: r.pitch, start: r.start, duration: 0, velocity: r.velocity };
        const duration = Math.max(1, pos - r.start);
        drawNote(note, { start: r.start, duration, pitch: r.pitch, velocity: r.velocity, alpha: 1, scale: 1 }, { selected: false, hovered: false, playing: 1 });
      }
    }

    drawPlayhead(ctx, ed, v, p, h);
    this.drawnFlashKey = flashKey(ed, engine.visibleNotes(pos, pos + 1), pos);
    const shift = engine.preview.sectionMove;
    if (shift) {
      ctx.save();
      ctx.font = `600 11px ${p.font}`;
      ctx.textBaseline = 'middle';
      const label = `${shift.bars > 0 ? '+' : ''}${shift.bars} ${Math.abs(shift.bars) === 1 ? 'bar' : 'bars'}`;
      const width = ctx.measureText(label).width + 14;
      const x = clamp((shift.start - v.scrollTick) * v.pxPerTick + 8, 4, Math.max(4, w - width - 4));
      ctx.fillStyle = p.bg;
      ctx.strokeStyle = p.accent;
      roundRect(ctx, x, 7, width, 20, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = p.text;
      ctx.fillText(label, x + 7, 17);
      ctx.restore();
    }
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'maddie-piano-roll': MaddiePianoRoll;
  }
}
