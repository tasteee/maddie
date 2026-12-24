import { css, html } from 'lit';
import { customElement } from 'lit/decorators.js';
import { formatCombo, SHORTCUT_GROUPS, type ShortcutRow } from '../engine/shortcut-help';
import { MaddieElement } from './base';
import { icons } from './icons';
import { tokens } from './tokens';

/** The keyboard and mouse reference. `?` opens it; Esc, `?` or a click outside closes it. */
@customElement('maddie-shortcuts-help')
export class MaddieShortcutsHelp extends MaddieElement {
  static styles = [tokens, css`
    :host { display: contents; }
    dialog {
      box-sizing: border-box;
      width: min(46rem, calc(100vw - 2rem));
      max-height: calc(100dvh - 2rem);
      margin: min(8dvh, 4rem) auto auto;
      padding: var(--space-2);
      border: 1px solid var(--border-default);
      border-radius: var(--radius-lg);
      background: var(--surface-overlay);
      color: var(--text-primary);
      box-shadow: var(--shadow-overlay);
      font: 500 var(--font-size-sm) var(--font-sans);
    }
    dialog[open] { display: flex; flex-direction: column; }
    dialog::backdrop { background: rgb(0 0 0 / 22%); }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: var(--space-1) var(--space-2) var(--space-2);
      border-bottom: 1px solid var(--border-default);
    }
    h2 { margin: 0; font-size: var(--font-size-md); font-weight: 600; }
    h3 { margin: 0 0 var(--space-1); color: var(--text-secondary); font-size: var(--font-size-xs); font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; }
    button { font: inherit; color: inherit; border: 0; background: transparent; cursor: pointer; }
    button:focus-visible { outline: 2px solid var(--border-focus); outline-offset: -2px; }
    .dismiss { display: grid; place-items: center; width: 28px; height: 28px; border-radius: var(--radius-sm); color: var(--text-secondary); }
    .dismiss:hover { background: var(--surface-subtle); }
    .dismiss svg { width: 14px; height: 14px; }
    .groups {
      overflow: auto;
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(19rem, 1fr));
      gap: var(--space-4);
      padding: var(--space-3) var(--space-2) var(--space-2);
    }
    dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: var(--space-1) var(--space-3); margin: 0; align-items: center; }
    dt { display: flex; flex-wrap: wrap; gap: 2px; align-items: center; color: var(--text-secondary); font-size: var(--font-size-xs); }
    dd { margin: 0; }
    .gesture { color: var(--text-secondary); }
    .or { padding-inline: 2px; }
    kbd {
      display: inline-grid;
      place-items: center;
      box-sizing: border-box;
      min-width: 1.5rem;
      height: 1.5rem;
      padding-inline: var(--space-1);
      border: 1px solid var(--border-default);
      border-radius: var(--radius-sm);
      background: var(--surface-default);
      color: var(--text-primary);
      font: 500 var(--font-size-xs) var(--font-mono);
    }
  `];

  private get dialog() { return this.renderRoot.querySelector('dialog'); }

  get isOpen() { return !!this.dialog?.open; }

  async open() {
    await this.updateComplete;
    const dialog = this.dialog;
    if (dialog && !dialog.open) dialog.showModal();
  }

  close = () => this.dialog?.close();

  toggle() {
    if (this.isOpen) this.close();
    else void this.open();
  }

  private onKeyDown = (event: KeyboardEvent) => {
    // Keys pressed here are for the dialog, not the editor behind it.
    event.stopPropagation();
    if (event.key === '?') {
      event.preventDefault();
      this.close();
    }
  };

  private renderKeys(row: ShortcutRow) {
    if (row.gesture) return html`<span class="gesture">${row.gesture}</span>`;
    return (row.combos ?? []).map((combo, index) => html`${index ? html`<span class="or" aria-hidden="true">/</span>` : ''}${
      formatCombo(combo).map((key) => html`<kbd>${key}</kbd>`)}`);
  }

  protected render() {
    return html`<dialog aria-labelledby="shortcuts-title" @keydown=${this.onKeyDown} @keyup=${(event: Event) => event.stopPropagation()}
      @mousedown=${(event: Event) => event.stopPropagation()}
      @click=${(event: MouseEvent) => { if (event.target === event.currentTarget) this.close(); }}>
      <header><h2 id="shortcuts-title">Shortcuts</h2>
        <button class="dismiss" type="button" autofocus aria-label="Close shortcuts" @click=${this.close}>${icons.close}</button>
      </header>
      <div class="groups">
        ${SHORTCUT_GROUPS.map((group) => html`<section>
          <h3>${group.title}</h3>
          <dl>${group.rows.map((row) => html`<dt>${this.renderKeys(row)}</dt><dd>${row.label}</dd>`)}</dl>
        </section>`)}
      </div>
    </dialog>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'maddie-shortcuts-help': MaddieShortcutsHelp;
  }
}
