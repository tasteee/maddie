import { css, html, nothing } from 'lit';
import type { Editor } from '../core';
import type { Engine } from '../engine/engine';
import { luminance, ThemeReader } from '../engine/theme';
import { MaddieElement } from './base';
import { PALETTE_TOKENS, tokens, type Palette } from './tokens';

/** An element that draws on a canvas every engine frame. */
export abstract class CanvasElement extends MaddieElement {
  static styles = [
    tokens,
    css`
      :host {
        display: block;
        position: relative;
        overflow: hidden;
        user-select: none;
        -webkit-user-select: none;
        touch-action: none;
        outline: none;
      }
      canvas {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        display: block;
      }
      /* The moving playhead. A transform moves it without redrawing the canvas under it. */
      .playhead {
        position: absolute;
        top: 0;
        left: 0;
        display: none;
        pointer-events: none;
        will-change: transform;
      }
      .playhead.isShown {
        display: block;
      }
      .playhead.line {
        width: 1px;
        height: 100%;
        background: var(--_playhead);
      }
      .playhead.marker {
        top: auto;
        bottom: 1px;
        left: -4.5px;
        width: 0;
        height: 0;
        border-left: 4.5px solid transparent;
        border-right: 4.5px solid transparent;
        border-top: 9px solid var(--_playhead);
      }
    `,
  ];

  protected canvas!: HTMLCanvasElement;
  protected ctx!: CanvasRenderingContext2D;
  protected width = 0;
  protected height = 0;
  protected palette: Palette | null = null;
  private theme: ThemeReader | null = null;
  private ro: ResizeObserver | null = null;

  /** Draw the playhead as a DOM overlay while playing: a full-height `line`, a ruler `marker`, or none. */
  protected playheadKind: 'line' | 'marker' | null = null;
  private playheadEl: HTMLElement | null = null;
  private playheadX = Number.NaN;
  private isPlayheadShown = false;
  /** Frame time of the last redraw. */
  protected drawnAt = -Infinity;

  protected render() {
    const playhead = this.playheadKind ? html`<div class="playhead ${this.playheadKind}" part="playhead" aria-hidden="true"></div>` : nothing;
    return html`<canvas part="canvas"></canvas>${playhead}${this.renderOverlay()}`;
  }

  protected renderOverlay(): unknown {
    return null;
  }

  protected firstUpdated() {
    this.canvas = this.renderRoot.querySelector('canvas')!;
    this.ctx = this.canvas.getContext('2d')!;
    this.theme = new ThemeReader(this.shadowRoot!, () => {
      this.palette = null;
      this.engine?.invalidate();
    });
    this.ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      this.width = width;
      this.height = height;
      this.resized();
      this.engine?.invalidate();
    });
    this.ro.observe(this);
    // Canvas text uses whatever font is loaded at draw time: redraw when web fonts arrive.
    document.fonts?.addEventListener('loadingdone', this.onFonts);
  }

  private onFonts = () => this.engine?.invalidate();

  disconnectedCallback() {
    super.disconnectedCallback();
    this.ro?.disconnect();
    document.fonts?.removeEventListener('loadingdone', this.onFonts);
  }

  protected attach(_editor: Editor, engine: Engine) {
    this.track(engine.addRenderer((now) => this.frame(now)));
  }

  /** Re-read theme tokens. Call after changing CSS in ways the sentinel can't see. */
  refreshTheme() {
    this.theme?.refresh();
  }

  protected resized() {}

  protected getPalette(): Palette {
    if (!this.palette && this.theme) {
      const p = {} as Palette;
      for (const t of PALETTE_TOKENS) p[t] = this.theme.color(t);
      p.noteMinOpacity = this.theme.number('note-min-opacity', 0.32);
      p.noteRadius = this.theme.number('note-radius', 3);
      p.font = this.theme.value('font') || 'system-ui';
      p.fontMono = this.theme.value('font-mono') || 'monospace';
      p.dark = luminance(p.bg) < 0.4;
      const num = (t: string, fallback: number) => {
        const n = parseFloat(this.theme!.value(t));
        return Number.isFinite(n) ? n : fallback;
      };
      p.pitch = {
        lightness: num('pitch-lightness', p.dark ? 0.72 : 0.64),
        chroma: num('pitch-chroma', p.dark ? 0.15 : 0.18),
        hueLow: num('pitch-hue-low', 265),
        hueHigh: num('pitch-hue-high', 15),
      };
      p.pitchCache = new Map();
      p.trackTokens = getComputedStyle(this);
      this.palette = p;
    }
    return this.palette!;
  }

  private frame(now: number) {
    if (!this.canvas || !this.ed || !this.engine || !this.width || !this.height) return;
    this.moveOverlay(now, this.ed, this.engine);
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(this.width * dpr);
    const h = Math.round(this.height * dpr);
    const isResized = this.canvas.width !== w || this.canvas.height !== h;
    // A frame that only moves the playhead redraws only the canvases whose picture changes.
    const canSkip = this.engine.playbackFrame && !isResized && !this.redrawsDuringPlayback(now, this.ed, this.engine);
    if (canSkip) return;
    this.drawnAt = now;
    if (isResized) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw(this.ctx, now, this.ed, this.engine, this.getPalette());
  }

  /**
   * Called on frames where only playback moved (see `Engine.playbackFrame`). Return false when
   * this canvas would draw the same picture, so the frame skips it. Redraws by default.
   */
  protected redrawsDuringPlayback(_now: number, _editor: Editor, _engine: Engine): boolean {
    return true;
  }

  /** Called every frame, drawn or skipped: moves the playhead overlay. */
  protected moveOverlay(now: number, editor: Editor, engine: Engine) {
    if (!this.playheadKind) return;
    this.playheadEl ??= this.renderRoot.querySelector<HTMLElement>('.playhead');
    const el = this.playheadEl;
    if (!el) return;
    const isShown = editor.transport.playing;
    if (isShown !== this.isPlayheadShown) {
      this.isPlayheadShown = isShown;
      el.classList.toggle('isShown', isShown);
    }
    if (!isShown) return;
    const v = engine.displayView(now);
    const x = Math.round((editor.transport.position - v.scrollTick) * v.pxPerTick);
    if (x === this.playheadX) return;
    this.playheadX = x;
    el.style.transform = `translateX(${x}px)`;
  }

  protected abstract draw(ctx: CanvasRenderingContext2D, now: number, editor: Editor, engine: Engine, palette: Palette): void;

  /** Pointer position relative to this element. */
  protected local(e: { clientX: number; clientY: number }) {
    const r = this.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
}
