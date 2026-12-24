import { createDoc, createId, DEFAULT_METRONOME, DEFAULT_VOLUME, type Editor, type ViewState } from '../core';
import { Engine } from '../engine/engine';
import { releaseAll } from '../engine/computer-keyboard';
import { MidiInput } from '../engine/midi-input';
import { MIDI_SOURCE, OutputRouter } from '../engine/output-router';
import { uniqueProjectName } from './cloud-reconcile';
import { PROJECT_VIEW_KEYS, readProject, restoreProjectView, type MaddieProject } from './project-file';
import { isSameSong, mergeProjects, projectPrints } from './project-merge';

export { uniqueProjectName };

export type ProjectEvent =
  | { type: 'edit'; id: string }
  | { type: 'rename'; id: string; name: string }
  | { type: 'create'; id: string }
  | { type: 'import'; id: string }
  | { type: 'open'; id: string; previousId: string }
  | { type: 'delete'; id: string };

export const PROJECT_STORAGE_KEY = 'maddie.projects.v1';
export const BACKUP_STORAGE_KEY = 'maddie.projects.v1.backup';
const EMPTY_LOOP = { enabled: false, start: 0, end: 0 };
const UNTITLED = 'Untitled Project';
const VIEWPORT_KEYS = new Set<keyof ViewState>(['scrollTick', 'scrollRow', 'pxPerTick', 'rowHeight']);

type ProjectEntry = { id: string; file: MaddieProject };
type ProjectShelf = { activeId: string; projects: ProjectEntry[] };
export type ProjectStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** The library as a store keeps it, before each project is checked. */
export type StoredShelf = { activeId: string; projects: { id: string; file: unknown }[] };

/**
 * A store that keeps the library as objects and saves in the background (see project-store.ts).
 * It still takes the backup key through `getItem` and `setItem`.
 */
export interface ProjectLibraryStorage extends ProjectStorage {
  /** The library, with a version that changes on every write here and every change from another tab. */
  readLibrary(): { version: number; value: StoredShelf } | null;
  writeLibrary(value: StoredShelf): void;
  /** Whether the writes so far are saved. */
  readonly state: 'saved' | 'saving' | 'error';
  onStatus(listener: () => void): () => void;
}

const isLibraryStorage = (storage: ProjectStorage | null): storage is ProjectLibraryStorage =>
  !!storage && typeof (storage as Partial<ProjectLibraryStorage>).writeLibrary === 'function';

export type SaveStatusT = 'saving' | 'saved' | 'error';

export class Projects {
  private projects = new Map<string, MaddieProject>();
  private listeners = new Set<() => void>();
  private eventListeners = new Set<(event: ProjectEvent) => void>();
  private dirty = new Set<string>();
  private deleted = new Set<string>();
  private active: string;
  /** The active project as this tab last read or wrote it. Another tab can save a newer one. */
  private stored: MaddieProject;
  private pendingSave = false;
  private hasContentEdit = false;
  private viewportSave?: ReturnType<typeof setTimeout>;
  private switching = false;
  private lastRaw?: string | null;
  private lastVersion?: number;
  private lastShelf?: ProjectShelf;
  private readonly router: OutputRouter;
  private readonly midi: MidiInput;
  private readonly engine: Engine;
  storageError = '';
  /** When the library was last saved in this browser, or null before the first save. */
  savedAt: number | null = null;

  constructor(private readonly editor: Editor, private readonly storage: ProjectStorage | null) {
    this.router = OutputRouter.for(editor);
    this.midi = MidiInput.for(editor);
    this.engine = Engine.for(editor);
    let shelf: ProjectShelf | undefined;
    try { shelf = this.readShelf(); }
    catch { this.storageError = 'Saved projects could not be read.'; }
    for (const project of shelf?.projects ?? []) this.projects.set(project.id, project.file);
    this.active = shelf?.activeId || createId();
    if (!this.projects.has(this.active)) {
      this.projects.set(this.active, this.blank());
      this.dirty.add(this.active);
    }
    this.stored = this.current;
    this.load(this.current);

    editor.on('change', this.schedule);
    editor.on('tracks', this.schedule);
    editor.on('view', ({ view, prev }) => {
      const settingsChanged = PROJECT_VIEW_KEYS.some((key) => !VIEWPORT_KEYS.has(key) && view[key] !== prev[key]);
      if (settingsChanged) this.schedulePlace();
      else if (view.scrollRow !== prev.scrollRow || view.scrollTick !== prev.scrollTick ||
        view.pxPerTick !== prev.pxPerTick || view.rowHeight !== prev.rowHeight) this.scheduleViewport();
    });
    const transport = editor.transport;
    let { loop, metronome, marker } = transport;
    let volume = editor.volume;
    editor.on('transport', () => {
      const markerMoved = marker !== transport.marker;
      const changed = loop !== transport.loop ||
        metronome.volume !== transport.metronome.volume || metronome.enabled !== transport.metronome.enabled ||
        volume.level !== editor.volume.level || volume.muted !== editor.volume.muted;
      ({ loop, metronome, marker } = transport);
      volume = editor.volume;
      if (changed) this.schedule();
      else if (markerMoved) this.schedulePlace();
    });
    let { source, portId } = this.router;
    this.router.onChange(() => {
      if (source === this.router.source && portId === this.router.portId) return;
      ({ source, portId } = this.router);
      this.schedule();
    });
    if (isLibraryStorage(storage)) storage.onStatus(() => this.onLibraryStatus(storage));
    if (shelf) this.savedAt = this.current.updatedAt ?? null;
    if (!shelf) this.flush();
  }

  get isSaving() {
    return this.pendingSave || (isLibraryStorage(this.storage) && this.storage.state === 'saving');
  }

  /** Whether the work in this tab is saved in this browser. */
  get saveStatus(): SaveStatusT {
    if (this.storageError) return 'error';
    return this.isSaving ? 'saving' : 'saved';
  }

  /** Background saves report here: a failure is shown once, and a later success clears it. */
  private onLibraryStatus(storage: ProjectLibraryStorage) {
    if (storage.state === 'error') this.reportStorageError();
    if (storage.state === 'saved') {
      this.storageError = '';
      this.savedAt = Date.now();
    }
    this.notify();
  }

  private reportStorageError() {
    if (this.storageError) return;
    this.storageError = 'Browser storage is unavailable or full. Export a .maddie file to keep a copy.';
    this.engine.toast(this.storageError, 'error');
  }
  get activeId() { return this.active; }
  get current() { return this.projects.get(this.active)!; }
  get entries(): ProjectEntry[] {
    return [...this.projects].map(([id, file]) => ({ id, file })).reverse()
      .sort((a, b) => (b.file.updatedAt ?? 0) - (a.file.updatedAt ?? 0));
  }

  onChange(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onProjectEvent(listener: (event: ProjectEvent) => void) {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  getEntry(id: string): MaddieProject | undefined {
    if (id === this.active) return this.snapshot();
    return this.projects.get(id);
  }

  snapshot(): MaddieProject {
    return {
      ...this.current,
      doc: this.editor.doc,
      settings: {
        ...this.current.settings,
        activeTrackId: this.editor.activeTrackId,
        loop: this.editor.transport.loop,
        marker: this.editor.transport.marker,
        volume: this.editor.volume,
        metronomeEnabled: this.editor.transport.metronome.enabled,
        metronomeVolume: this.editor.transport.metronome.volume,
        fold: this.editor.view.fold,
        view: this.editor.view,
        soundId: this.router.source || undefined,
        midiPortId: this.router.portId,
      },
    };
  }

  newProject(id = createId()) {
    const names = new Set(this.entries.map((entry) => entry.file.name));
    const candidates = Array.from({ length: names.size + 1 }, (_, index) => UNTITLED + ' ' + (index + 2));
    const blank = this.blank();
    blank.name = candidates.find((name) => !names.has(name)) ?? UNTITLED;
    this.switchTo(id, blank);
    this.emitEvent({ type: 'create', id });
  }

  /**
   * Adds the file as a new project and opens it. When another project already has its name,
   * the copy gets a numbered name like "Glass Teeth (2)" so the two can be told apart.
   * Returns the name the project was saved under.
   */
  importProject(file: MaddieProject, id = createId()): string {
    const others = this.entries.filter((entry) => entry.id !== id).map((entry) => entry.file.name);
    const name = uniqueProjectName(file.name, others);
    this.switchTo(id, name === file.name ? file : { ...file, name });
    this.emitEvent({ type: 'import', id });
    return name;
  }

  open(id: string) {
    if (id === this.active) return;
    this.refreshLibrary();
    const file = this.projects.get(id);
    if (!file) return;
    const previousId = this.active;
    this.switchTo(id, file);
    this.emitEvent({ type: 'open', id, previousId });
  }

  deleteProject(id: string, options?: { external?: boolean }): boolean {
    if (!this.projects.has(id)) return false;
    const isCurrent = id === this.active;
    if (isCurrent) {
      releaseAll(this.editor);
      this.editor.transport.cancelStart();
      this.midi.resetPerformance();
      this.editor.stopChord();
      this.editor.recorder.stop();
      if (this.editor.transport.state !== 'stopped') this.editor.transport.stop();
      clearTimeout(this.viewportSave);
      this.viewportSave = undefined;
      this.pendingSave = false;
      this.hasContentEdit = false;
    }

    this.projects.delete(id);
    this.dirty.delete(id);
    this.deleted.add(id);

    if (isCurrent) {
      const next = this.entries[0];
      if (next) {
        this.active = next.id;
        this.stored = next.file;
        this.load(next.file);
      } else {
        const freshId = createId();
        const blank = this.blank();
        this.active = freshId;
        this.projects.set(freshId, blank);
        this.dirty.add(freshId);
        this.stored = blank;
        this.load(blank);
      }
    }

    this.flush();
    this.notify();
    if (!options?.external) this.emitEvent({ type: 'delete', id });
    return true;
  }

  upsertExternalProject(
    id: string,
    file: MaddieProject,
    options?: { activate?: boolean; reloadIfActive?: boolean },
  ) {
    this.deleted.delete(id);
    const isCurrent = id === this.active;
    if (options?.activate && !isCurrent) {
      this.switchTo(id, file);
      return;
    }
    this.projects.set(id, file);
    this.dirty.add(id);
    if (isCurrent && (options?.reloadIfActive || options?.activate)) {
      clearTimeout(this.viewportSave);
      this.viewportSave = undefined;
      this.pendingSave = false;
      this.hasContentEdit = false;
      this.load(file);
    }
    this.flush();
    this.notify();
  }

  renameExternalProject(id: string, name: string) {
    const existing = this.projects.get(id);
    if (!existing) return;
    const trimmed = name.trim();
    if (!trimmed || existing.name === trimmed) return;
    this.projects.set(id, { ...existing, name: trimmed });
    this.dirty.add(id);
    this.flush();
    this.notify();
  }

  refreshLibrary = () => {
    try {
      const shelf = this.readShelf();
      let changed = false;
      for (const { id, file } of shelf?.projects ?? []) {
        if (id === this.active) {
          changed = this.refreshActive(file) || changed;
          continue;
        }
        if (this.dirty.has(id) || this.deleted.has(id) || this.projects.get(id) === file) continue;
        this.projects.set(id, file);
        changed = true;
      }
      if (changed) this.notify();
    } catch {
      // Leave the working copy intact. The next save reports storage errors.
    }
  };

  /** Shows another tab's save of the open project, unless this tab has edits of its own to save. */
  private refreshActive(file: MaddieProject): boolean {
    if (file === this.stored || this.hasContentEdit || this.dirty.has(this.active)) return false;
    if (!isSameSong(file, this.stored)) {
      // Swapping the notes would drop the ones being recorded. The next save merges instead.
      if (this.editor.recorder.recording) return false;
      this.stored = file;
      this.adopt(file);
      return true;
    }
    this.stored = file;
    if (file.name === this.current.name) return false;
    this.projects.set(this.active, { ...this.current, name: file.name });
    return true;
  }

  /**
   * Another tab saved the open project since this tab last read it. Merges the two, or keeps both
   * when both changed the music or the name. Returns the id of the other version's copy, if any.
   */
  private mergeStored(theirs: MaddieProject): string | undefined {
    const ours = this.current;
    const merged = mergeProjects(ours, theirs, projectPrints(this.stored));
    this.stored = theirs;
    if (merged) {
      if (isSameSong(merged, ours)) this.projects.set(this.active, { ...ours, name: merged.name });
      else this.adopt(merged);
      return;
    }
    const copyId = createId();
    const copyName = uniqueProjectName(theirs.name, [ours.name, ...this.entries.map((entry) => entry.file.name)]);
    this.projects.set(copyId, { ...theirs, name: copyName });
    this.dirty.add(copyId);
    this.engine.toast('Also edited in another tab. That version is saved as “' + copyName + '”.');
    return copyId;
  }

  /** Puts another tab's version in the editor, and leaves this tab's marker, track and scroll alone. */
  private adopt(file: MaddieProject) {
    const { activeTrackId, marker, fold, view } = this.snapshot().settings!;
    this.projects.set(this.active, { ...file, settings: { ...file.settings, activeTrackId, marker, fold, view } });
    this.switching = true;
    try {
      this.editor.capture.clear();
      this.editor.setDoc(file.doc);
      this.editor.transport.setLoop(file.settings?.loop ?? EMPTY_LOOP);
      this.restoreSound(file);
    } finally {
      this.switching = false;
    }
  }

  save(name: string) {
    const prevName = this.current.name;
    const nextName = name.trim() || prevName;
    this.projects.set(this.active, { ...this.current, name: nextName, updatedAt: Date.now() });
    this.dirty.add(this.active);
    const saved = this.flush();
    this.notify();
    if (nextName !== prevName) this.emitEvent({ type: 'rename', id: this.active, name: nextName });
    return saved;
  }

  flush = (): boolean => {
    const wasEdited = this.pendingSave;
    const hadContentEdit = this.hasContentEdit;
    clearTimeout(this.viewportSave);
    this.viewportSave = undefined;
    this.pendingSave = false;
    this.hasContentEdit = false;
    if (this.switching) return false;
    const file = this.snapshot();
    if (wasEdited) file.updatedAt = Date.now();
    this.projects.set(this.active, file);
    // Write only what this tab changed. Its copy can be older than the one another tab saved.
    if (wasEdited) this.dirty.add(this.active);
    let copyId: string | undefined;
    const emitEvents = () => {
      if (copyId) this.emitEvent({ type: 'create', id: copyId });
      if (hadContentEdit) this.emitEvent({ type: 'edit', id: this.active });
    };
    try {
      const shelf = this.readShelf();
      const projects = new Map((shelf?.projects ?? []).map(({ id, file }) => [id, file]));
      const isWritingActive = this.dirty.has(this.active);
      const theirs = projects.get(this.active);
      if (isWritingActive) {
        this.deleted.delete(this.active);
        if (theirs && theirs !== this.stored) copyId = this.mergeStored(theirs);
      }
      for (const id of this.deleted) projects.delete(id);
      for (const id of this.dirty) {
        const entry = this.projects.get(id);
        if (entry) projects.set(id, entry);
      }
      // Another tab may have deleted this tab's project. Don't point the library at a missing one.
      const activeId = projects.has(this.active) ? this.active : shelf?.activeId ?? this.active;
      const next = { activeId, projects: [...projects].map(([id, file]) => ({ id, file })) };
      if (!this.storage) throw new Error('Storage unavailable');
      const isLibrary = isLibraryStorage(this.storage);
      if (isLibrary) {
        // Saves in the background. `onLibraryStatus` hears whether it worked.
        (this.storage as ProjectLibraryStorage).writeLibrary(next);
        this.lastVersion = (this.storage as ProjectLibraryStorage).readLibrary()?.version;
      } else {
        const json = JSON.stringify(next);
        if (json !== this.lastRaw) this.storage.setItem(PROJECT_STORAGE_KEY, json);
        this.lastRaw = json;
        this.savedAt = Date.now();
      }
      this.lastShelf = next;
      if (isWritingActive) this.stored = this.current;
      this.dirty.clear();
      this.deleted.clear();
      this.refreshLibrary();
      if (this.storageError && !isLibrary) {
        this.storageError = '';
        this.notify();
      }
      if (wasEdited || copyId) this.notify();
      emitEvents();
      return true;
    } catch {
      this.reportStorageError();
      this.notify();
      emitEvents();
      return false;
    }
  };

  private schedule = () => {
    if (this.switching) return;
    this.hasContentEdit = true;
    this.schedulePlace();
  };

  /** Saves where the user is in the project (marker, panels) in this browser. It isn't an edit to sync. */
  private schedulePlace() {
    if (this.switching) return;
    if (this.pendingSave && this.viewportSave === undefined) return;
    clearTimeout(this.viewportSave);
    this.viewportSave = undefined;
    this.markPending();
    // Batch events from a single edit while persisting before the next user action.
    queueMicrotask(() => {
      if (this.pendingSave && this.viewportSave === undefined) this.flush();
    });
  }

  private scheduleViewport() {
    if (this.switching || this.pendingSave) return;
    // Scrolling and playhead follow can update on every frame.
    this.viewportSave = setTimeout(this.flush, 250);
    this.markPending();
  }

  private markPending() {
    if (this.pendingSave) return;
    this.pendingSave = true;
    this.notify();
  }

  private switchTo(id: string, file: MaddieProject) {
    releaseAll(this.editor);
    this.editor.transport.cancelStart();
    this.midi.resetPerformance();
    this.editor.stopChord();
    this.editor.recorder.stop();
    if (this.editor.transport.state !== 'stopped') this.editor.transport.stop();
    this.flush();
    this.active = id;
    this.projects.set(id, file);
    this.dirty.add(id);
    this.stored = file;
    this.load(file);
    this.flush();
    this.notify();
  }

  private load(file: MaddieProject) {
    this.switching = true;
    try {
      const ed = this.editor;
      const { activeTrackId, loop, marker, metronomeEnabled, metronomeVolume } = file.settings ?? {};
      const view = restoreProjectView(file.settings);
      view.cursor = marker ?? view.cursor;
      ed.capture.clear();
      ed.setDoc(file.doc);
      ed.setActiveTrack(activeTrackId && ed.trackIds.includes(activeTrackId) ? activeTrackId : ed.trackIds[0]);
      ed.transport.seek(view.cursor);
      ed.transport.setLoop(loop ?? EMPTY_LOOP);
      ed.transport.setMetronome({
        enabled: metronomeEnabled ?? DEFAULT_METRONOME.enabled,
        volume: metronomeVolume ?? DEFAULT_METRONOME.volume,
      });
      // Apply folding before the saved scroll position so row reflow doesn't shift it.
      ed.setView({ fold: view.fold, scrollRow: null });
      if (view.scrollRow !== null && this.engine.viewport.height) {
        view.scrollRow = Math.min(view.scrollRow, this.engine.maxScrollRow(view.rowHeight));
      }
      // App settings belong to the person, not the project: opening a project must not reset them.
      ed.setView({ ...view, ghostNotes: ed.view.ghostNotes });
      if (view.scrollRow === null) this.engine.centerOnNotes();
      const source = this.restoreSound(file);
      if (view.midiInput || source === MIDI_SOURCE) void this.restoreMidiAccess();
    } finally {
      this.switching = false;
    }
  }

  private restoreSound({ settings }: MaddieProject): string {
    const { soundId, midiPortId, volume } = settings ?? {};
    const sounds = this.router.sounds;
    const source = soundId === MIDI_SOURCE || !sounds.length
      ? soundId ?? ''
      : (sounds.find((sound) => sound.id === soundId) ?? sounds[0]).id;
    this.router.restoreRoute(source, midiPortId ?? null);
    this.editor.setVolume(volume ?? DEFAULT_VOLUME);
    return source;
  }

  private async restoreMidiAccess() {
    if (typeof navigator === 'undefined' || !navigator.permissions) return;
    try {
      const permission = await navigator.permissions.query({ name: 'midi' });
      if (permission.state !== 'granted') return;
      if (this.editor.view.midiInput) void this.midi.request();
      if (this.router.source === MIDI_SOURCE) void this.router.request();
    } catch {
      // MIDI can still be enabled from the input or output controls.
    }
  }

  private readShelf(): ProjectShelf | undefined {
    const storage = this.storage;
    if (isLibraryStorage(storage)) {
      const stored = storage.readLibrary();
      if (!stored) {
        this.lastVersion = undefined;
        this.lastShelf = undefined;
        return;
      }
      if (stored.version === this.lastVersion) return this.lastShelf;
      const shelf = this.checkShelf(stored.value, () => JSON.stringify(stored.value));
      this.lastVersion = stored.version;
      return this.lastShelf = shelf;
    }
    const raw = storage?.getItem(PROJECT_STORAGE_KEY) ?? null;
    if (raw === this.lastRaw) return this.lastShelf;
    if (!raw) {
      this.lastRaw = raw;
      this.lastShelf = undefined;
      return;
    }
    const shelf = this.checkShelf(JSON.parse(raw), () => raw);
    this.lastRaw = raw;
    return this.lastShelf = shelf;
  }

  /** Checks each saved project. `raw` gives the library's text, for the backup. */
  private checkShelf(input: unknown, raw: () => string): ProjectShelf {
    const value = input as Partial<ProjectShelf> | null;
    if (!value || typeof value.activeId !== 'string' || !Array.isArray(value.projects)) throw new Error('Invalid project library');
    // One bad project must not take the whole library with it. Skip it, say why, keep a copy.
    const projects: ProjectEntry[] = [];
    let hasRejected = false;
    for (const entry of value.projects) {
      try {
        const hasId = typeof entry?.id === 'string' && entry.id !== '';
        if (!hasId) throw new Error('Invalid project identifier');
        projects.push({ id: entry.id, file: readProject(entry.file) });
      } catch (error) {
        hasRejected = true;
        console.error('Maddie: skipped a saved project that failed validation.', entry?.id, (error as Error).message);
      }
    }
    if (hasRejected) this.keepBackup(raw());
    if (new Set(projects.map((project) => project.id)).size !== projects.length) throw new Error('Duplicate project identifier');
    return { activeId: value.activeId, projects };
  }

  // The next save rewrites the library without the skipped projects, so keep the original once.
  private keepBackup(raw: string) {
    try {
      const hasBackup = this.storage?.getItem(BACKUP_STORAGE_KEY) != null;
      if (hasBackup) return;
      this.storage?.setItem(BACKUP_STORAGE_KEY, raw);
    } catch {
      // Storage is full or unavailable. The original stays in place until the next save.
    }
  }

  private blank(): MaddieProject {
    return { format: 'maddie', version: 1, name: UNTITLED, doc: createDoc(), updatedAt: Date.now() };
  }

  private notify() {
    this.listeners.forEach((listener) => listener());
  }

  private emitEvent(event: ProjectEvent) {
    this.eventListeners.forEach((listener) => listener(event));
  }
}
