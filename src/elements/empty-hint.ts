import { css, html, nothing } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import type { Editor } from '../core';
import type { Engine } from '../engine/engine';
import { MaddieElement } from './base';
import { tokens } from './tokens';
import './zest';

/**
 * While the song has no notes, a short card in the middle of the grid: how to add the first note,
 * and buttons for the shortcuts and (when the app gives one) a demo song.
 * Only its buttons take the mouse, so double-clicking behind the card still adds a note.
 */
@customElement('maddie-empty-hint')
export class MaddieEmptyHint extends MaddieElement {
  static styles = [
    tokens,
    css`
      :host {
        display: grid;
        place-items: center;
        pointer-events: none;
      }
      :host(:not([is-showing])) { display: none; }
      .card {
        display: grid;
        justify-items: center;
        gap: var(--space-2);
        max-width: min(24rem, calc(100% - 2 * var(--space-4)));
        padding: var(--space-4);
        border: 1px solid var(--border-default);
        border-radius: var(--radius-lg);
        background: color-mix(in srgb, var(--surface-overlay) 88%, transparent);
        color: var(--text-primary);
        box-shadow: var(--shadow-overlay);
        text-align: center;
        font: 500 var(--font-size-sm) var(--font-sans);
      }
      h2 { margin: 0; font-size: var(--font-size-md); font-weight: 600; }
      p { margin: 0; color: var(--text-secondary); line-height: 1.45; }
      .actions { display: flex; flex-wrap: wrap; justify-content: center; gap: var(--space-2); margin-top: var(--space-1); }
      .actions > * { pointer-events: auto; }
      kbd {
        padding-inline: 4px;
        border: 1px solid var(--border-default);
        border-radius: var(--radius-sm);
        background: var(--surface-default);
        color: var(--text-primary);
        font: 500 var(--font-size-xs) var(--font-mono);
      }
    `,
  ];

  /** Loads the demo song. No demo button without it. */
  @property({ attribute: false }) onLoadDemo?: () => void;
  /** Opens the shortcuts overlay. No shortcuts button without it. */
  @property({ attribute: false }) onShowShortcuts?: () => void;

  protected attach(editor: Editor, _engine: Engine) {
    const update = () => this.requestUpdate();
    this.track(editor.on('change', update), editor.on('tracks', update));
  }

  render() {
    const ed = this.ed;
    // Chord tracks take chords from the Chords panel, not double-clicks.
    const shouldShow = !!ed && !ed.hasAnyNotes && !ed.chordRegions;
    this.toggleAttribute('is-showing', shouldShow);
    if (!shouldShow) return nothing;
    return html`<div class="card" role="note" aria-labelledby="empty-title">
      <h2 id="empty-title">Add your first note</h2>
      <p>Double-click the grid to add a note. A single click sets where playback and new notes start.
        Press <kbd>Space</kbd> to play.</p>
      <div class="actions">
        ${this.onLoadDemo ? html`<z-button type="button" size="sm" kind="solid" tone="primary" @click=${this.onLoadDemo}>Load demo song</z-button>` : nothing}
        ${this.onShowShortcuts ? html`<z-button type="button" size="sm" kind="soft" tone="secondary" @click=${this.onShowShortcuts}>Shortcuts <kbd>?</kbd></z-button>` : nothing}
      </div>
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'maddie-empty-hint': MaddieEmptyHint;
  }
}
