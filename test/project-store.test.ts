import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDoc, createEditor } from '../src/core';
import type { MaddieProject } from '../src/app/project-file';
import { BACKUP_STORAGE_KEY, PROJECT_STORAGE_KEY, Projects } from '../src/app/projects';
import {
  LibraryStorage, openLibraryStorage,
  type LibraryBackendT, type LibraryChangeT, type LibraryChannelT, type LibraryMessageT, type LibrarySnapshotT,
} from '../src/app/project-store';

/** IndexedDB stand-in: values are copied in and out, and a write applies whole or not at all. */
class MemoryBackend implements LibraryBackendT {
  projects = new Map<string, unknown>();
  meta = new Map<string, unknown>();
  writes: LibraryChangeT[] = [];
  failWrites = 0;
  /** Simulates a copy that doesn't come back the same. */
  dropOnLoad = false;

  async load(): Promise<LibrarySnapshotT> {
    const projects = new Map([...this.projects].map(([id, file]) => [id, structuredClone(file)]));
    if (this.dropOnLoad) projects.clear();
    return { projects, meta: new Map([...this.meta].map(([key, value]) => [key, structuredClone(value)])) };
  }

  async apply(change: LibraryChangeT) {
    if (this.failWrites > 0) {
      this.failWrites--;
      throw new Error('QuotaExceededError');
    }
    this.writes.push(change);
    for (const id of change.remove) this.projects.delete(id);
    for (const [id, file] of change.put) this.projects.set(id, structuredClone(file));
    for (const [key, value] of change.meta) {
      if (value === undefined) this.meta.delete(key);
      else this.meta.set(key, structuredClone(value));
    }
  }

  async clear() {
    this.projects.clear();
    this.meta.clear();
  }
}

function memoryLocalStorage(seed: Record<string, string> = {}) {
  const values = new Map(Object.entries(seed));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

/** Tabs on one channel, delivered right away like BroadcastChannel (never to the sender). */
function memoryChannel() {
  const listeners = new Set<(message: LibraryMessageT) => void>();
  return (): LibraryChannelT => ({
    post: (message) => listeners.forEach((listener) => listener(structuredClone(message))),
    listen: (listener) => { listeners.add(listener); },
  });
}

const project = (name: string): MaddieProject => ({ format: 'maddie', version: 1, name, doc: createDoc(), updatedAt: 1 });
const shelf = (...names: string[]) => JSON.stringify({
  activeId: 'p-' + names[0],
  projects: names.map((name) => ({ id: 'p-' + name, file: project(name) })),
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => vi.stubGlobal('requestAnimationFrame', () => 1));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('moving the library from localStorage to IndexedDB', () => {
  it('copies every project in and keeps the localStorage copy until a later load finds it', async () => {
    const backend = new MemoryBackend();
    const raw = shelf('Glass Teeth', 'Safeword');
    const local = memoryLocalStorage({ [PROJECT_STORAGE_KEY]: raw });

    const library = await openLibraryStorage(backend, local);
    expect(library).toBeInstanceOf(LibraryStorage);
    expect(library!.readLibrary()!.value.projects.map(({ id }) => id)).toEqual(['p-Glass Teeth', 'p-Safeword']);
    expect(local.getItem(PROJECT_STORAGE_KEY)).toBe(raw);

    // The next page load finds the copy still there, so the old value goes.
    const reopened = await openLibraryStorage(backend, local);
    expect(reopened!.readLibrary()!.value.projects).toHaveLength(2);
    expect(local.getItem(PROJECT_STORAGE_KEY)).toBeNull();
  });

  it('opens the copied library in Projects with the same active project', async () => {
    const backend = new MemoryBackend();
    const local = memoryLocalStorage({ [PROJECT_STORAGE_KEY]: shelf('Glass Teeth', 'Safeword') });
    const projects = new Projects(createEditor(), await openLibraryStorage(backend, local));
    expect(projects.activeId).toBe('p-Glass Teeth');
    expect(projects.entries.map(({ file }) => file.name).sort()).toEqual(['Glass Teeth', 'Safeword']);
  });

  it('leaves a localStorage value it can not read where it is', async () => {
    const backend = new MemoryBackend();
    const local = memoryLocalStorage({ [PROJECT_STORAGE_KEY]: '{not json' });
    expect(await openLibraryStorage(backend, local)).toBeNull();
    expect(local.getItem(PROJECT_STORAGE_KEY)).toBe('{not json');
    expect(backend.projects.size).toBe(0);
  });

  it('stays on localStorage, with no half copy, when the copy does not read back the same', async () => {
    const backend = new MemoryBackend();
    backend.dropOnLoad = true;
    const raw = shelf('Glass Teeth');
    const local = memoryLocalStorage({ [PROJECT_STORAGE_KEY]: raw });
    expect(await openLibraryStorage(backend, local)).toBeNull();
    expect(local.getItem(PROJECT_STORAGE_KEY)).toBe(raw);
    expect(backend.projects.size).toBe(0);
    expect(backend.meta.size).toBe(0);
  });

  it('leaves a localStorage value alone when it changed after the copy', async () => {
    const backend = new MemoryBackend();
    const local = memoryLocalStorage({ [PROJECT_STORAGE_KEY]: shelf('Glass Teeth') });
    await openLibraryStorage(backend, local);
    // An older version of the app in another tab kept saving there.
    local.setItem(PROJECT_STORAGE_KEY, shelf('Glass Teeth', 'Later'));
    await openLibraryStorage(backend, local);
    expect(local.getItem(PROJECT_STORAGE_KEY)).toBe(shelf('Glass Teeth', 'Later'));
  });

  it('copies the backup of skipped projects too', async () => {
    const backend = new MemoryBackend();
    const local = memoryLocalStorage({ [PROJECT_STORAGE_KEY]: shelf('Glass Teeth'), [BACKUP_STORAGE_KEY]: 'old library' });
    const library = await openLibraryStorage(backend, local);
    expect(library!.getItem(BACKUP_STORAGE_KEY)).toBe('old library');
    await openLibraryStorage(backend, local);
    expect(local.getItem(BACKUP_STORAGE_KEY)).toBeNull();
  });
});

describe('saving the library in the background', () => {
  it('writes only the projects that changed', async () => {
    const backend = new MemoryBackend();
    const library = (await openLibraryStorage(backend, memoryLocalStorage({ [PROJECT_STORAGE_KEY]: shelf('A', 'B') })))!;
    backend.writes = [];
    const { value } = library.readLibrary()!;
    const edited = { ...(value.projects[1].file as MaddieProject), name: 'B2' };
    library.writeLibrary({ activeId: value.activeId, projects: [value.projects[0], { id: 'p-B', file: edited }] });
    await library.whenSaved();
    expect(backend.writes).toHaveLength(1);
    expect([...backend.writes[0].put.keys()]).toEqual(['p-B']);
    expect((backend.projects.get('p-B') as MaddieProject).name).toBe('B2');
  });

  it('saves edits made in Projects, and reopens them', async () => {
    const backend = new MemoryBackend();
    const editor = createEditor();
    const projects = new Projects(editor, await openLibraryStorage(backend, null));
    editor.commands.add([{ pitch: 60, velocity: 0.8, start: 0, duration: 300 }]);
    projects.save('Lantern Waltz');
    expect(projects.saveStatus).toBe('saving');
    await settle();
    expect(projects.saveStatus).toBe('saved');

    const restored = createEditor();
    const reopened = new Projects(restored, await openLibraryStorage(backend, null));
    expect(reopened.current.name).toBe('Lantern Waltz');
    expect(restored.notes().map((note) => note.pitch)).toEqual([60]);
  });

  it('keeps unsaved work when a write fails, says so, and saves it on the retry', async () => {
    vi.useFakeTimers();
    const backend = new MemoryBackend();
    const editor = createEditor();
    const projects = new Projects(editor, await openLibraryStorage(backend, null));
    await vi.advanceTimersByTimeAsync(0);
    backend.failWrites = 1;
    projects.save('Fulfill Me');
    await vi.advanceTimersByTimeAsync(0);
    expect(projects.saveStatus).toBe('error');
    expect(projects.storageError).toContain('Export a .maddie file');
    await vi.advanceTimersByTimeAsync(5000);
    expect(projects.saveStatus).toBe('saved');
    expect([...backend.projects.values()].map((file) => (file as MaddieProject).name)).toContain('Fulfill Me');
  });

  it('shows another tab’s save right away', async () => {
    const backend = new MemoryBackend();
    const channel = memoryChannel();
    const first = createEditor();
    const firstProjects = new Projects(first, await openLibraryStorage(backend, null, channel()));
    await settle();
    const second = createEditor();
    const secondLibrary = (await openLibraryStorage(backend, null, channel()))!;
    const secondProjects = new Projects(second, secondLibrary);
    secondLibrary.onRemoteChange(() => secondProjects.refreshLibrary());

    first.commands.addTrack({ name: 'Bass' });
    await settle();
    expect(second.trackList.map((track) => track.name)).toContain('Bass');
    expect(secondProjects.entries).toHaveLength(1);
    expect(firstProjects.activeId).toBe(secondProjects.activeId);
  });

  it('does not lose a project another tab added while this tab was behind', async () => {
    const backend = new MemoryBackend();
    const raw = shelf('A');
    const one = (await openLibraryStorage(backend, memoryLocalStorage({ [PROJECT_STORAGE_KEY]: raw })))!;
    // No channel: this tab never hears about the other tab's new project.
    const other = (await openLibraryStorage(backend, null))!;
    const otherValue = other.readLibrary()!.value;
    other.writeLibrary({ ...otherValue, projects: [...otherValue.projects, { id: 'p-New', file: project('New') }] });
    await other.whenSaved();

    const { value } = one.readLibrary()!;
    one.writeLibrary({ ...value, projects: [{ ...value.projects[0], file: { ...(value.projects[0].file as MaddieProject), name: 'A2' } }] });
    await one.whenSaved();
    expect([...backend.projects.keys()].sort()).toEqual(['p-A', 'p-New']);
  });
});
