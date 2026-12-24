import { css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { live } from 'lit/directives/live.js';
import {
  accentChords, CHORD_ACCENTS, chordLevelAt, clearChordDynamics, formatBBT, GRID_OPTIONS, gridTicks, humanizeChords, levelChords,
  pitchName, pitchRangeChords, rampChords, toMidiVelocity, type ChordAccentT, type ChordRegion, type Editor,
} from '../core';
import type { Engine } from '../engine/engine';
import { altKeyLabel, modKeyLabel } from '../engine/keymap';
import { MaddieElement } from './base';
import { dividerStyles, partStyles } from './controls';
import { icons } from './icons';
import { tokens } from './tokens';
import './zest';

class SelectionControls extends MaddieElement {
  static styles = [
    tokens,
    partStyles,
    dividerStyles,
    css`
      :host {
        display: flex;
        align-items: center;
        gap: var(--space-2);
        height: var(--maddie-inspector-height, 56px);
        padding: 0 var(--space-3);
        background-color: var(--_surface);
        border-top: 1px solid var(--_border);
        box-sizing: border-box;
        overflow-x: auto;
        scrollbar-width: none;
        container-type: inline-size;
        color: var(--_text);
        font-size: var(--font-size-sm);
        font-weight: 500;
      }
      .summary {
        display: flex;
        align-items: center;
        gap: var(--space-2);
        min-width: 8.5rem;
        white-space: nowrap;
      }
      .count {
        font-weight: 600;
        color: var(--_text);
      }
      .range {
        font-family: var(--_font-mono);
      }
      .group {
        display: flex;
        align-items: center;
        gap: var(--space-1);
        white-space: nowrap;
        transition: opacity var(--_motion-fast) var(--_ease);
      }
      .group[part~='actions'] {
        margin-inline-start: auto;
      }
      z-number-input {
        width: 4.75rem;
      }
      z-number-range-input {
        width: 6.5rem;
      }
      z-button.icon {
        width: var(--control-height-xs);
      }
      /* Batch-edit menus: compact, like the bar they open from. */
      z-popover {
        --z-popover-padding: var(--space-2-5);
        --z-popover-min-width: 0;
      }
      .panel.compact {
        gap: var(--space-2);
        width: 13.5rem;
        min-width: 0;
      }
      .panel-head {
        display: flex;
        flex-direction: column;
        gap: var(--space-0-5);
      }
      .panel-head .hint {
        line-height: 1.3;
      }
      .dash {
        color: var(--_text-faint);
      }
      z-button.num {
        font-family: var(--_font-mono);
      }
    `,
  ];

  protected get notes() {
    return this.ed?.selectedNotes ?? [];
  }

  /** A Zest slider in whole percent, labeled by a field. */
  protected percent(label: string, value: number, min: number, max: number, step: number, onValue: (v: number) => void) {
    return html`<z-field label=${label}><z-slider
      tone="primary"
      min=${min}
      max=${max}
      step=${step}
      does-show-value
      value-suffix="%"
      .value=${live(value)}
      @input=${(e: CustomEvent<{ value: number }>) => onValue(e.detail.value)}
    ></z-slider></z-field>`;
  }

  /** A trigger and a compact panel of settings: a title, one line on what it does, the fields, then Apply. */
  protected settings(title: string, description: string, fields: unknown, apply: () => void) {
    return html`<z-popover placement="top-start" aria-label=${`${title} options`}>
      <z-button slot="trigger" kind="ghost" size="xs" aria-label=${title}>${title}${icons.chevron}</z-button>
      <div class="panel compact">
        <div class="panel-head">
          <z-text size="sm" weight="600">${title}</z-text>
          <span class="hint">${description}</span>
        </div>
        ${fields}
        <z-button kind="solid" tone="primary" size="xs" is-full-width @click=${apply}>Apply</z-button>
      </div>
    </z-popover>`;
  }

  /** Text on an outlined button, with a tooltip. */
  protected textButton(label: string, text: string, tipText: string, onClick: () => void) {
    return html`<z-tooltip content=${tipText} placement="top"
      ><z-button class="num" kind="outline" size="xs" aria-label=${label} @click=${onClick}>${text}</z-button></z-tooltip
    >`;
  }
}

/**
 * The Notes bar: the velocity lane's header row, holding every batch edit for the selection.
 * Velocity (value, Humanize, Ramp), then Quantize and Strum, then Transpose and Length
 * (these tuck into a More menu when the bar is narrow), and the note actions at the far right.
 * Chord tracks get chord velocity and its shaping instead.
 */
@customElement('maddie-velocity-controls')
export class MaddieVelocityControls extends SelectionControls {
  static styles = [...SelectionControls.styles, css`
    :host {
      flex: 1;
      min-width: 0;
      height: 100%;
      padding: 0;
      margin-inline-start: var(--space-2);
      border: 0;
      background: transparent;
    }
    z-toolbar.edit {
      flex: 1 1 auto;
      min-width: 0;
    }
  `];

  /** Display velocity as MIDI 0–127 (default) or percent. */
  @property({ attribute: 'velocity-display' }) velocityDisplay: 'midi' | 'percent' = 'midi';

  /**
   * The selection that last showed a low–high range. It keeps the range control while you edit,
   * even once both ends match, so the bar doesn't jump under the pointer. A new selection starts fresh.
   */
  private rangeSelection?: string;

  protected attach(editor: Editor) {
    const update = () => this.requestUpdate();
    this.track(editor.on('selection', update), editor.on('change', update), editor.on('tracks', update), editor.on('view', update));
  }

  private vel(v: number) {
    return this.velocityDisplay === 'midi' ? toMidiVelocity(v) : Math.round(v * 100);
  }

  private fromVel(v: number) {
    return this.velocityDisplay === 'midi' ? v / 127 : v / 100;
  }

  /** Set the selection's velocity range: one number sets every note, two refit them between low and high. */
  private setVelocity(lo: number, hi: number) {
    this.ed?.commands.setVelocityRange(undefined, this.fromVel(Math.min(lo, hi)), this.fromVel(Math.max(lo, hi)));
  }

  /**
   * One number when the selection shares a velocity, a low–high range when it doesn't.
   * `selection` names the selected items, so a range stays a range until the selection changes.
   */
  private velocityInput(selection: string, lo: number, hi: number, setLevel: (v: number) => void, setRange: (lo: number, hi: number) => void, levelLabel = 'Velocity') {
    const max = this.velocityDisplay === 'midi' ? 127 : 100;
    const isSpread = lo !== hi;
    if (isSpread) this.rangeSelection = selection;
    else if (this.rangeSelection !== selection) this.rangeSelection = undefined;
    const blurOnEnter = (e: KeyboardEvent) => e.key === 'Enter' && (e.composedPath()[0] as HTMLElement).blur();

    if (this.rangeSelection === selection) {
      const change = (e: CustomEvent<{ value: [number | null, number | null] }>) => {
        const [low, high] = e.detail.value;
        if (low === null || high === null) return;
        setRange(low, high);
      };
      return html`<z-number-range-input size="xs" aria-label="Velocity range" min="0" max=${max} step="1"
        .value=${live([lo, hi])} @change=${change} @keydown=${blurOnEnter}></z-number-range-input>`;
    }
    return html`<z-number-input size="xs" aria-label=${levelLabel} min="0" max=${max} step="1"
      .value=${live(lo)} @change=${(e: CustomEvent<{ value: number }>) => setLevel(e.detail.value)} @keydown=${blurOnEnter}></z-number-input>`;
  }

  private humanize() {
    const ed = this.ed;
    if (!ed) return;
    const notes = this.notes;
    if (!notes.length) return;
    const firstStart = Math.min(...notes.map((n) => n.start));
    const grid = ed.commands.gridTicks(firstStart);
    // The grid line at or before the first note: a section or bar start, so Play from there still hears every note.
    const earliest = ed.view.humanizeKeepStart ? Math.floor(firstStart / grid) * grid : undefined;
    ed.commands.humanize(undefined, {
      timing: Math.round((grid * ed.view.humanizeTiming) / 100 / 2),
      velocity: ed.view.humanizeVelocity / 100 / 2,
      earliest,
    });
  }

  private rampVelocity() {
    const ed = this.ed;
    if (!ed) return;
    ed.commands.rampVelocity(undefined, ed.view.rampFrom / 100, ed.view.rampTo / 100);
  }

  private quantize() {
    const ed = this.ed;
    if (!ed) return;
    const { quantizeGrid, quantizeStrength } = ed.view;
    const grid = quantizeGrid === 'current' ? undefined : (gridTicks(quantizeGrid, ed.ppq) ?? undefined);
    ed.commands.quantize(undefined, { grid, strength: quantizeStrength / 100 });
  }

  private strum() {
    const ed = this.ed;
    if (!ed) return;
    ed.commands.strum(undefined, ed.view.strumDirection, ed.view.strumAmount / 100);
  }

  private transpose(semitones: number) {
    const ed = this.ed;
    if (!ed) return;
    ed.commands.nudgePitch(undefined, semitones);
  }

  /** Ramp the selected chords as one line from the first to the last, or each on its own. */
  @state() private isRampOneLine = true;
  @state() private chordAccent: ChordAccentT = 'downbeats';

  private shapeChords(label: string, shape: (selected: readonly ChordRegion[]) => ChordRegion[]) {
    const ed = this.ed;
    if (!ed) return;
    const selected = ed.selectedChordRegions;
    if (!selected.length) return;
    try {
      ed.chordTrack.commitChanged(shape(selected), label);
    } catch (error) {
      this.engine?.toast((error as Error).message, 'error');
    }
  }

  /**
   * Chord velocity: level, humanize, ramp and accent. The shaping is stored on each chord,
   * so it survives every later edit (move, resize, inversion, a new pattern).
   */
  private renderChordVelocity(ed: Editor, selected: readonly ChordRegion[]) {
    const levels = selected.map((region) => this.vel(chordLevelAt(region, region.start)));
    const lowest = Math.min(...levels);
    const highest = Math.max(...levels);
    const isShaped = selected.some((region) => !!region.dynamics);
    const range = selected[0].dynamics?.pitchRange;
    const sharesRange = !!range && selected.every(({ dynamics }) => dynamics?.pitchRange?.min === range.min && dynamics.pitchRange.max === range.max);
    const setRange = (min: number, max: number) => this.shapeChords('Chord velocity', (regions) => pitchRangeChords(regions, this.fromVel(min), this.fromVel(max)));
    const setLevel = (value: number) => {
      if (sharesRange) setRange(value, value);
      else this.shapeChords('Chord velocity', (regions) => levelChords(regions, this.fromVel(value)));
    };
    const humanize = () => {
      const amount = ed.view.humanizeVelocity / 100 / 2;
      const seed = Math.floor(Math.random() * 0x7fffffff);
      this.shapeChords('Humanize chords', (regions) => humanizeChords(regions, amount, seed));
    };
    const ramp = () => {
      const from = ed.view.rampFrom / 100;
      const to = ed.view.rampTo / 100;
      this.shapeChords('Ramp chords', (regions) => rampChords(regions, from, to, this.isRampOneLine));
    };
    const accent = () => this.shapeChords('Accent chords', (regions) => accentChords(regions, this.chordAccent));
    const reset = () => this.shapeChords('Reset chord velocity', (regions) => clearChordDynamics(regions));
    const levelLabel = lowest === highest ? 'Velocity' : 'Velocity (sets every chord)';
    const selection = selected.map((region) => region.id).join();
    // A shared pitch range shows as low–high; otherwise one level that sets every chord.
    const lo = sharesRange ? this.vel(range.min) : highest;
    const hi = sharesRange ? this.vel(range.max) : highest;

    return html`<div class="group" part="group velocity">
        ${this.velocityInput(selection, lo, hi, setLevel, setRange, levelLabel)}
        ${this.settings(
          'Humanize',
          'Random velocity spread, the same take until you apply again',
          html`${this.percent('Velocity', ed.view.humanizeVelocity, 0, 50, 1, (v) => ed.setView({ humanizeVelocity: v }))}`,
          humanize,
        )}
        ${this.settings(
          'Ramp',
          'Velocity in a straight line from start to end',
          html`${this.percent('Start', ed.view.rampFrom, 0, 100, 1, (v) => ed.setView({ rampFrom: v }))}
            ${this.percent('End', ed.view.rampTo, 0, 100, 1, (v) => ed.setView({ rampTo: v }))}
            <z-switch size="sm" label="One line across the chords" ?is-checked=${this.isRampOneLine}
              @change=${(event: CustomEvent<{ checked: boolean }>) => { this.isRampOneLine = event.detail.checked; }}></z-switch>`,
          ramp,
        )}
        ${this.settings(
          'Accent',
          'Louder hits on the chosen beats, softer elsewhere',
          html`<z-field label="Accent"><z-select size="xs" .options=${CHORD_ACCENTS} .value=${live(this.chordAccent)}
              @change=${(event: CustomEvent<{ value: ChordAccentT }>) => { this.chordAccent = event.detail.value; }}></z-select></z-field>`,
          accent,
        )}
        ${isShaped ? this.textButton('Reset velocity', 'Reset', 'Back to one velocity: no ramp, humanize or accent', reset) : nothing}
      </div>`;
  }

  private renderNoteTools(ed: Editor) {
    const notes = this.notes;
    const vels = notes.map((note) => this.vel(note.velocity));
    const vLo = Math.min(...vels);
    const vHi = Math.max(...vels);
    const selection = [...ed.selection].join();
    const folded = ed.view.fold !== 'none';
    const step = folded ? 'a row' : ed.view.scaleLock && ed.key ? 'a scale step' : 'a semitone';
    const currentGrid = GRID_OPTIONS.find((o) => o.value === ed.view.grid)?.label ?? ed.view.grid;

    return html`<div class="group" part="group velocity">
        ${this.velocityInput(selection, vLo, vHi, (v) => this.setVelocity(v, v), (lo, hi) => this.setVelocity(lo, hi))}
        ${this.settings(
          'Humanize',
          'Random nudges to timing and velocity',
          html`${this.percent('Timing', ed.view.humanizeTiming, 0, 100, 5, (v) => ed.setView({ humanizeTiming: v }))}
            ${this.percent('Velocity', ed.view.humanizeVelocity, 0, 50, 1, (v) => ed.setView({ humanizeVelocity: v }))}
            <z-switch size="sm" label="Don't move before the first grid line" ?is-checked=${ed.view.humanizeKeepStart}
              @change=${(event: CustomEvent<{ checked: boolean }>) => ed.setView({ humanizeKeepStart: event.detail.checked })}></z-switch>`,
          () => this.humanize(),
        )}
        ${this.settings(
          'Ramp',
          'Velocity steps evenly from the first note to the last',
          html`${this.percent('First note', ed.view.rampFrom, 0, 100, 1, (v) => ed.setView({ rampFrom: v }))}
            ${this.percent('Last note', ed.view.rampTo, 0, 100, 1, (v) => ed.setView({ rampTo: v }))}`,
          () => this.rampVelocity(),
        )}
      </div>
      <z-separator is-vertical></z-separator>
      <div class="group" part="group timing">
        ${this.settings(
          'Quantize',
          'Move note starts onto the grid   Q',
          html`<z-field label="Snap to"><z-select
                size="xs"
                .options=${[
                  { value: 'current', label: `Grid (${currentGrid})` },
                  ...GRID_OPTIONS.filter((o) => o.value !== 'auto').map((o) => ({ value: o.value, label: o.label })),
                ]}
                .value=${live(ed.view.quantizeGrid)}
                @change=${(e: CustomEvent<{ value: string }>) => ed.setView({ quantizeGrid: e.detail.value })}
              ></z-select></z-field>
            ${this.percent('Strength', ed.view.quantizeStrength, 0, 100, 5, (v) => ed.setView({ quantizeStrength: v }))}`,
          () => this.quantize(),
        )}
        ${this.settings(
          'Strum',
          'Spread chords so the notes sound one after another',
          html`<z-field label="Direction"><z-select
                size="xs"
                .options=${[
                  { value: 'down', label: 'Down (low to high)' },
                  { value: 'up', label: 'Up (high to low)' },
                ]}
                .value=${live(ed.view.strumDirection)}
                @change=${(e: CustomEvent<{ value: 'down' | 'up' }>) => ed.setView({ strumDirection: e.detail.value })}
              ></z-select></z-field>
            ${this.percent('Amount', ed.view.strumAmount, 0, 100, 5, (v) => ed.setView({ strumAmount: v }))}`,
          () => this.strum(),
        )}
      </div>
      <z-separator is-vertical></z-separator>
      <z-toolbar class="edit" part="group edit" size="sm" overflow="menu" aria-label="Transpose and length">
        <div class="group" part="group transpose">
          <span class="label">Transpose</span>
          <z-button-group>
            ${this.textButton('Octave down', '−12', 'Octave down   ⇧ ↓', () => this.transpose(-12))}
            ${this.textButton('Down', '−1', `Down ${step}   ↓`, () => this.transpose(-1))}
            ${this.textButton('Up', '+1', `Up ${step}   ↑`, () => this.transpose(1))}
            ${this.textButton('Octave up', '+12', 'Octave up   ⇧ ↑', () => this.transpose(12))}
          </z-button-group>
        </div>
        <z-separator is-vertical></z-separator>
        <div class="group" part="group length">
          <span class="label">Length</span>
          <z-button-group>
            ${this.textButton('Half length', '×½', 'Half length · keeps spacing   ⌥ ⇧ ←', () => ed.commands.stretch(undefined, 0.5))}
            ${this.textButton('Double length', '×2', 'Double length · keeps spacing   ⌥ ⇧ →', () => ed.commands.stretch(undefined, 2))}
          </z-button-group>
        </div>
      </z-toolbar>
      <div class="group" part="group actions">
        ${iconAction('Legato', 'Legato · extend to next note   N + L', icons.legato, () => ed.commands.legato())}
        ${iconAction('Mute selected notes', 'Mute selected notes   0', icons.mute, () => ed.commands.toggleMute())}
        ${iconAction('Duplicate', `Duplicate   ${modKeyLabel} D`, icons.duplicate, () => ed.commands.duplicate())}
        ${iconAction('Delete', 'Delete   ⌫', icons.trash, () => ed.commands.delete(), 'danger')}
      </div>`;
  }

  private renderTools(ed: Editor) {
    if (ed.chordRegions) {
      const selected = ed.selectedChordRegions;
      return selected.length ? this.renderChordVelocity(ed, selected) : nothing;
    }
    return this.notes.length ? this.renderNoteTools(ed) : nothing;
  }

  render() {
    return this.ed ? this.renderTools(this.ed) : nothing;
  }
}

/** The selection summary below the piano roll. Batch edits live in the Notes bar above it. */
@customElement('maddie-inspector')
export class MaddieInspector extends SelectionControls {
  protected attach(editor: Editor, _engine: Engine) {
    const reset = () => { editor.stopChord(); this.requestUpdate(); };
    this.track(editor.on('selection', reset), editor.on('change', reset), editor.on('tracks', reset),
      editor.on('view', () => this.requestUpdate()), () => editor.stopChord());
  }

  /** The velocity new notes get, so a remembered default is never a surprise. */
  private renderNewNoteVelocity(ed: Editor) {
    const tip = `Velocity for new notes. ${altKeyLabel}-click a note to use its velocity, or ${altKeyLabel}-drag a note to change it.`;
    const velocity = toMidiVelocity(ed.view.noteVelocity);
    return html`<z-tooltip content=${tip} placement="top"
      ><z-badge class="new-velocity" size="sm" aria-label=${`New notes velocity ${velocity}`}
        >New notes · ${velocity}</z-badge
      ></z-tooltip
    >`;
  }

  /** Chord tracks: what's selected, and Render to MIDI. */
  private renderChordInspector(ed: Editor) {
    const selected = ed.selectedChordRegions;
    const hasChords = !!ed.chordRegions?.length;
    const hasSelection = selected.length > 0;
    return html`<div class="summary" role="status">
      ${hasSelection
        ? html`<z-text size="sm" weight="600">${selected.length === 1 ? `${selected[0].symbol} · bar ${formatBBT(selected[0].start, ed.meta.timeSignature, ed.ppq).split('.')[0]}` : selected.length + ' chords selected'}</z-text>`
        : nothing}
    </div>
    ${hasChords ? html`<div class="group" part="actions">
      <z-button size="sm" kind="outline"
        title="Convert this track to editable MIDI notes" @click=${() => ed.chordTrack.renderToMidi()}>Render to MIDI</z-button>
    </div>` : nothing}`;
  }

  render() {
    const ed = this.ed;
    if (!ed) return nothing;
    if (ed.chordRegions) return this.renderChordInspector(ed);
    const notes = this.notes;
    if (!notes.length) return html`<div class="summary" role="status">${this.renderNewNoteVelocity(ed)}</div>`;

    const pitches = notes.map((n) => n.pitch);
    const lo = Math.min(...pitches);
    const hi = Math.max(...pitches);
    return html`<div class="summary" role="status" aria-live="polite">
      <span class="count">${notes.length} ${notes.length === 1 ? 'note' : 'notes'}</span>
      <z-badge class="range" size="sm">${lo === hi ? pitchName(lo) : `${pitchName(lo)}–${pitchName(hi)}`}</z-badge>
      ${this.renderNewNoteVelocity(ed)}
    </div>`;
  }
}

/** Icon-only action with a tooltip above it (the bar sits at the bottom). */
function iconAction(label: string, tipText: string, icon: unknown, onClick: () => void, tone: 'neutral' | 'danger' = 'neutral') {
  return html`<z-tooltip content=${tipText} placement="top"
    ><z-button class="icon" kind="ghost" size="xs" is-icon tone=${tone} aria-label=${label} @click=${onClick}>${icon}</z-button></z-tooltip
  >`;
}


declare global {
  interface HTMLElementTagNameMap {
    'maddie-inspector': MaddieInspector;
    'maddie-velocity-controls': MaddieVelocityControls;
  }
}
