import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { Editor } from '../core';
import { icons } from '../elements/icons';
import { importMidiFiles } from '../elements/midi-io';
import { tokens } from '../elements/tokens';
import { showEditorToast } from '../elements/zest';
import { openedProjectsMessage, openProjectFiles, projectNameFromMidi, skippedFilesMessage, sortDroppedFiles } from './dropped-files';
import type { Projects } from './projects';

// dragover repeats while a drag is over the page (at least every ~550ms by spec).
// If it stops without a drop or a final dragleave, the drag ended somewhere else.
const DRAG_IDLE_MS = 700;

const hasFiles = (event: DragEvent) => [...(event.dataTransfer?.types ?? [])].includes('Files');

/**
 * Lets people drop files anywhere on the page.
 *
 * - `.maddie` files open as projects, like Import project.
 * - MIDI files ask whether to start a new project from them or add their tracks to this one.
 * - Anything else is skipped with a toast.
 *
 * It listens on `window` in the capture phase and calls `preventDefault()`, which tells the
 * piano roll's own "drop MIDI on the grid" handler to step aside.
 */
@customElement('maddie-drop-zone')
export class MaddieDropZone extends LitElement {
  static styles = [
    tokens,
    css`
      :host { display: contents; }
      .overlay {
        position: fixed;
        inset: 0;
        z-index: 1000;
        display: grid;
        place-items: center;
        padding: var(--space-4);
        pointer-events: none;
        background: color-mix(in oklch, var(--surface-page) 72%, transparent);
        animation: fade var(--_motion-fast, 120ms) ease-out;
      }
      .target {
        position: absolute;
        inset: var(--space-3);
        border: 2px dashed color-mix(in oklch, var(--accent-secondary) 70%, transparent);
        border-radius: var(--radius-lg);
      }
      .card {
        position: relative;
        display: grid;
        justify-items: center;
        gap: var(--space-1);
        max-width: 22rem;
        padding: var(--space-4) var(--space-5);
        border: 1px solid var(--border-default);
        border-radius: var(--radius-lg);
        background: var(--surface-overlay);
        color: var(--text-primary);
        text-align: center;
        box-shadow: var(--shadow-lg, 0 10px 30px rgb(0 0 0 / 12%));
      }
      .card strong { font-size: var(--font-size-md); }
      .card span { color: var(--text-secondary); font-size: var(--font-size-sm); }
      .card svg { width: 22px; height: 22px; color: var(--accent-secondary); }
      .dialog-footer { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); width: 100%; }
      @keyframes fade { from { opacity: 0; } }
    `,
  ];

  @property({ attribute: false }) projects?: Projects;
  @property({ attribute: false }) editor?: Editor;
  @state() private isDragging = false;
  @state() private pendingMidi: File[] | null = null;
  private depth = 0;
  private idleTimer?: ReturnType<typeof setTimeout>;

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('dragenter', this.onDragEnter, true);
    window.addEventListener('dragover', this.onDragOver, true);
    window.addEventListener('dragleave', this.onDragLeave, true);
    window.addEventListener('drop', this.onDrop, true);
    window.addEventListener('dragend', this.onDragEnd, true);
    window.addEventListener('keydown', this.onKeyDown, true);
  }

  disconnectedCallback() {
    window.removeEventListener('dragenter', this.onDragEnter, true);
    window.removeEventListener('dragover', this.onDragOver, true);
    window.removeEventListener('dragleave', this.onDragLeave, true);
    window.removeEventListener('drop', this.onDrop, true);
    window.removeEventListener('dragend', this.onDragEnd, true);
    window.removeEventListener('keydown', this.onKeyDown, true);
    this.endDrag();
    super.disconnectedCallback();
  }

  /** Only take over drags once the app has wired up the project list and editor. */
  private accepts(event: DragEvent) {
    return Boolean(this.projects && this.editor) && hasFiles(event);
  }

  private onDragEnter = (event: DragEvent) => {
    if (!this.accepts(event)) return;
    event.preventDefault();
    this.depth++;
    this.startDrag();
  };

  private onDragOver = (event: DragEvent) => {
    if (!this.accepts(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    this.startDrag();
  };

  private onDragLeave = (event: DragEvent) => {
    if (!this.accepts(event)) return;
    this.depth = Math.max(0, this.depth - 1);
    if (this.depth === 0) this.endDrag();
  };

  private onDrop = (event: DragEvent) => {
    if (!this.accepts(event)) return;
    event.preventDefault();
    this.endDrag();
    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length) void this.openFiles(files);
  };

  private onDragEnd = () => {
    if (this.isDragging) this.endDrag();
  };

  private onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && this.isDragging) this.endDrag();
  };

  private startDrag() {
    this.isDragging = true;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.endDrag(), DRAG_IDLE_MS);
  }

  private endDrag() {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    this.depth = 0;
    this.isDragging = false;
  }

  /** Opens dropped files: projects first, then the MIDI question (which then means the newly opened project). */
  async openFiles(files: readonly File[]) {
    const projects = this.projects;
    if (!projects) return;
    const sorted = sortDroppedFiles(files);
    const notes: string[] = [];
    let isProblem = false;
    if (sorted.projects.length) {
      const { opened, errors } = await openProjectFiles(projects, sorted.projects);
      const openedNote = openedProjectsMessage(opened);
      if (openedNote) notes.push(openedNote);
      if (errors.length) {
        isProblem = true;
        notes.push(errors.length === 1 ? errors[0] : `${errors[0]} · ${errors.length - 1} more couldn't be opened`);
      }
    }
    const skipped = skippedFilesMessage(sorted.other);
    if (skipped) {
      isProblem = true;
      notes.push(skipped);
    }
    if (notes.length) showEditorToast(notes.join(' · '), isProblem ? 'warning' : undefined);
    // A new drop replaces a question that's still open.
    if (sorted.midi.length) this.pendingMidi = sorted.midi;
  }

  private startNewProject = () => {
    const files = this.pendingMidi;
    const { projects, editor } = this;
    this.pendingMidi = null;
    if (!files || !projects || !editor) return;
    const name = projectNameFromMidi(files);
    // The new project is only made once the files have been read, so a broken file leaves this one alone.
    void importMidiFiles(editor, files, this, {
      replace: true,
      beforeApply: () => {
        projects.newProject();
        if (name) projects.save(name);
      },
    });
  };

  private addToProject = () => {
    const files = this.pendingMidi;
    const editor = this.editor;
    this.pendingMidi = null;
    if (files && editor) void importMidiFiles(editor, files, this);
  };

  private cancel = () => {
    this.pendingMidi = null;
  };

  private renderQuestion() {
    const files = this.pendingMidi;
    const projects = this.projects;
    if (!files?.length || !projects) return nothing;
    const isOne = files.length === 1;
    const subject = isOne ? files[0].name : `${files.length} MIDI files`;
    const description = isOne
      ? `Start a new project from this file, or add its tracks to "${projects.current.name}".`
      : `Start a new project from these files, or add their tracks to "${projects.current.name}".`;
    return html`<z-dialog .isOpen=${true} heading=${`Open ${subject}`} description=${description} @close=${this.cancel}>
      <div slot="footer" class="dialog-footer">
        <z-button size="sm" kind="ghost" @click=${this.cancel}>Cancel</z-button>
        <z-button size="sm" kind="outline" @click=${this.addToProject}>Add to this project</z-button>
        <z-button size="sm" kind="solid" tone="primary" @click=${this.startNewProject}>New project</z-button>
      </div>
    </z-dialog>`;
  }

  protected render() {
    const overlay = this.isDragging
      ? html`<div class="overlay" aria-hidden="true">
          <div class="target"></div>
          <div class="card">
            ${icons.upload}
            <strong>Drop to open</strong>
            <span>A .maddie project opens right away. For MIDI files, you choose a new project or this one.</span>
          </div>
        </div>`
      : nothing;
    return html`${overlay}${this.renderQuestion()}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'maddie-drop-zone': MaddieDropZone;
  }
}
