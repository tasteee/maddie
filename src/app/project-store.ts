/**
 * The project library in IndexedDB.
 *
 * localStorage holds about 5 MB for the whole site, and the library used to sit in one value
 * there, so a few dense songs could fill it and stop saving. IndexedDB has far more room.
 *
 * `Projects` works synchronously, so this keeps the library in memory and writes to IndexedDB
 * in the background: only the projects that changed, one record each. Other tabs hear about
 * each write on a BroadcastChannel and apply it right away.
 *
 * Moving over from localStorage never risks the old copy: the library is copied in one
 * transaction, read back and compared, and the localStorage value is only removed on a later
 * page load that finds the copy still there. Anything unexpected keeps the app on localStorage.
 */
import { BACKUP_STORAGE_KEY, PROJECT_STORAGE_KEY, type ProjectLibraryStorage, type StoredShelf } from './projects';

export const LIBRARY_DB_NAME = 'maddie.library';
export const LIBRARY_DB_VERSION = 1;
export const LIBRARY_PROJECTS_STORE = 'projects';
export const LIBRARY_META_STORE = 'meta';
const CHANNEL_NAME = 'maddie.library';
/** After a failed write, try again this often until one works. */
const RETRY_MS = 5000;
const OPEN_TIMEOUT_MS = 4000;

export type SaveStateT = 'saved' | 'saving' | 'error';

/** What is stored: every project's file by id, plus a few named values. */
export interface LibrarySnapshotT {
  projects: Map<string, unknown>;
  meta: Map<string, unknown>;
}

/** One write: projects to put or delete, and named values to set (undefined deletes). */
export interface LibraryChangeT {
  put: Map<string, unknown>;
  remove: Set<string>;
  meta: Map<string, unknown>;
}

/** Where the library lives. IndexedDB in the app; an in-memory stand-in in tests. */
export interface LibraryBackendT {
  load(): Promise<LibrarySnapshotT>;
  /** Writes the whole change at once, or none of it. */
  apply(change: LibraryChangeT): Promise<void>;
  /** Removes everything. */
  clear(): Promise<void>;
}

/** Tells other tabs what a write changed, and hears theirs. */
export interface LibraryChannelT {
  post(message: LibraryMessageT): void;
  listen(listener: (message: LibraryMessageT) => void): void;
}

export type LibraryMessageT = { from: string; change: LibraryChangeT };

const META_ACTIVE = 'activeId';
const META_ORDER = 'order';
const META_BACKUP = 'backup';
/** The localStorage library that was copied in, until a later load confirms the copy lasted. */
const META_MIGRATED = 'migratedFromLocalStorage';
const META_MIGRATED_BACKUP = 'migratedBackupFromLocalStorage';

const emptyChange = (): LibraryChangeT => ({ put: new Map(), remove: new Set(), meta: new Map() });

/** Folds `next` into `into`: the later write wins for each project and each named value. */
function mergeChange(into: LibraryChangeT, next: LibraryChangeT) {
  for (const [id, file] of next.put) {
    into.remove.delete(id);
    into.put.set(id, file);
  }
  for (const id of next.remove) {
    into.put.delete(id);
    into.remove.add(id);
  }
  for (const [key, value] of next.meta) into.meta.set(key, value);
}

/** Puts back a change that failed under the ones made since, which are newer. */
function restoreUnder(failed: LibraryChangeT, newer: LibraryChangeT | null): LibraryChangeT {
  const restored = emptyChange();
  mergeChange(restored, failed);
  if (newer) mergeChange(restored, newer);
  return restored;
}

const isEmptyChange = (change: LibraryChangeT) => !change.put.size && !change.remove.size && !change.meta.size;

/**
 * The library kept in memory and saved to a backend. Implements the storage `Projects` reads
 * and writes, and the backup key it keeps when a saved project can't be read.
 */
export class LibraryStorage implements ProjectLibraryStorage {
  private files = new Map<string, unknown>();
  private order: string[] = [];
  private activeId: string | null = null;
  private backup: string | null = null;
  private version = 0;
  private pending: LibraryChangeT | null = null;
  private inflight: LibraryChangeT | null = null;
  private retry?: ReturnType<typeof setTimeout>;
  private readonly id = Math.random().toString(36).slice(2);
  private statusListeners = new Set<() => void>();
  private remoteListeners = new Set<() => void>();
  state: SaveStateT = 'saved';

  constructor(snapshot: LibrarySnapshotT, private readonly backend: LibraryBackendT, private readonly channel?: LibraryChannelT) {
    this.applySnapshot(snapshot);
    channel?.listen((message) => {
      if (message.from !== this.id) this.applyRemote(message.change);
    });
  }

  /** Called when the save state changes. */
  onStatus(listener: () => void) {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  /** Called after another tab's write changed the library here. */
  onRemoteChange(listener: () => void) {
    this.remoteListeners.add(listener);
    return () => this.remoteListeners.delete(listener);
  }

  /** Null until a library was saved (a backup alone isn't one). */
  readLibrary(): { version: number; value: StoredShelf } | null {
    if (this.activeId === null && !this.files.size) return null;
    const projects = this.order.filter((id) => this.files.has(id)).map((id) => ({ id, file: this.files.get(id) }));
    return { version: this.version, value: { activeId: this.activeId ?? projects[0]?.id ?? '', projects } };
  }

  writeLibrary(value: StoredShelf) {
    const change = emptyChange();
    const next = new Map<string, unknown>();
    for (const { id, file } of value.projects) {
      next.set(id, file);
      // Files are never changed in place, so a new object means a changed project.
      if (this.files.get(id) !== file) change.put.set(id, file);
    }
    for (const id of this.files.keys()) if (!next.has(id)) change.remove.add(id);
    const order = value.projects.map(({ id }) => id);
    const isNewOrder = order.length !== this.order.length || order.some((id, index) => id !== this.order[index]);
    if (isNewOrder) change.meta.set(META_ORDER, order);
    if (value.activeId !== this.activeId) change.meta.set(META_ACTIVE, value.activeId);
    this.files = next;
    this.order = order;
    this.activeId = value.activeId;
    this.version++;
    this.queue(change);
  }

  getItem(key: string): string | null {
    return key === BACKUP_STORAGE_KEY ? this.backup : null;
  }

  setItem(key: string, value: string) {
    if (key !== BACKUP_STORAGE_KEY) throw new Error(`The project library does not store ${key}`);
    this.backup = value;
    const change = emptyChange();
    change.meta.set(META_BACKUP, value);
    this.queue(change);
  }

  /** Settles once every write so far is saved (or has failed). */
  async whenSaved(): Promise<void> {
    while (this.inflight || (this.pending && this.state !== 'error')) {
      await new Promise<void>((resolve) => {
        const stop = this.onStatus(() => {
          stop();
          resolve();
        });
      });
    }
  }

  private queue(change: LibraryChangeT) {
    if (isEmptyChange(change)) return;
    if (!this.pending) this.pending = emptyChange();
    mergeChange(this.pending, change);
    this.write();
  }

  /** Starts the next write now, so it begins before the page can close. One write at a time. */
  private write() {
    if (this.inflight || !this.pending) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    const change = this.pending;
    this.pending = null;
    this.inflight = change;
    this.setState('saving');
    let started: Promise<void>;
    try {
      started = this.backend.apply(change);
    } catch (error) {
      started = Promise.reject(error);
    }
    started.then(() => {
      this.inflight = null;
      try {
        this.channel?.post({ from: this.id, change });
      } catch {
        // Other tabs catch up when they next load. This tab's copy is saved.
      }
      if (this.pending) this.write();
      else this.setState('saved');
    }, (error: unknown) => {
      console.error('Maddie: could not save the project library.', error);
      this.inflight = null;
      this.pending = restoreUnder(change, this.pending);
      this.setState('error');
      this.retry = setTimeout(() => this.write(), RETRY_MS);
    });
  }

  private setState(state: SaveStateT) {
    const changed = state !== this.state;
    this.state = state;
    // 'saving' → 'saving' repeats are quiet; every finish is told, so waiters wake.
    if (changed || state !== 'saving') this.statusListeners.forEach((listener) => listener());
  }

  private applySnapshot({ projects, meta }: LibrarySnapshotT) {
    const order = meta.get(META_ORDER);
    const known = Array.isArray(order) ? order.filter((id): id is string => typeof id === 'string' && projects.has(id)) : [];
    const missing = [...projects.keys()].filter((id) => !known.includes(id));
    this.files = new Map(projects);
    this.order = [...known, ...missing];
    const active = meta.get(META_ACTIVE);
    this.activeId = typeof active === 'string' ? active : null;
    const backup = meta.get(META_BACKUP);
    this.backup = typeof backup === 'string' ? backup : null;
  }

  /** Another tab saved. Take its change, under the writes this tab hasn't finished. */
  private applyRemote(change: LibraryChangeT) {
    for (const [id, file] of change.put) {
      if (this.isOwnUnsaved(id)) continue;
      if (!this.files.has(id)) this.order.push(id);
      this.files.set(id, file);
    }
    for (const id of change.remove) {
      if (this.isOwnUnsaved(id)) continue;
      this.files.delete(id);
    }
    const order = change.meta.get(META_ORDER);
    if (Array.isArray(order)) {
      const known = order.filter((id): id is string => typeof id === 'string' && this.files.has(id));
      this.order = [...known, ...this.order.filter((id) => this.files.has(id) && !known.includes(id))];
    }
    const active = change.meta.get(META_ACTIVE);
    if (typeof active === 'string') this.activeId = active;
    const backup = change.meta.get(META_BACKUP);
    if (typeof backup === 'string') this.backup = backup;
    this.version++;
    this.remoteListeners.forEach((listener) => listener());
  }

  private isOwnUnsaved(id: string) {
    const writes = [this.pending, this.inflight];
    return writes.some((change) => change && (change.put.has(id) || change.remove.has(id)));
  }
}

type ParsedShelfT = { activeId: string; projects: { id: string; file: unknown }[] };

function parseLegacyShelf(raw: string): ParsedShelfT | null {
  try {
    const value = JSON.parse(raw) as Partial<ParsedShelfT> | null;
    if (!value || typeof value.activeId !== 'string' || !Array.isArray(value.projects)) return null;
    const hasValidIds = value.projects.every((entry) => typeof entry?.id === 'string' && entry.id !== '');
    if (!hasValidIds || new Set(value.projects.map((entry) => entry.id)).size !== value.projects.length) return null;
    return value as ParsedShelfT;
  } catch {
    return null;
  }
}

/** The same projects, ids and order. Compared as JSON: what localStorage held. */
function isSameLibrary(snapshot: LibrarySnapshotT, shelf: ParsedShelfT): boolean {
  if (snapshot.projects.size !== shelf.projects.length) return false;
  if (snapshot.meta.get(META_ACTIVE) !== shelf.activeId) return false;
  return shelf.projects.every(({ id, file }) => {
    const stored = snapshot.projects.get(id);
    return stored !== undefined && JSON.stringify(stored) === JSON.stringify(file);
  });
}

export type LocalStorageT = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/**
 * Opens the library on a backend, copying a localStorage library in the first time.
 * Returns null when the library should stay in localStorage: the copy didn't check out, or the
 * localStorage value couldn't be read (then `Projects` reports it, and nothing is changed).
 */
export async function openLibraryStorage(
  backend: LibraryBackendT,
  local: LocalStorageT | null,
  channel?: LibraryChannelT,
): Promise<LibraryStorage | null> {
  const snapshot = await backend.load();
  const legacy = local?.getItem(PROJECT_STORAGE_KEY) ?? null;
  const legacyBackup = local?.getItem(BACKUP_STORAGE_KEY) ?? null;
  const hasLibrary = snapshot.projects.size > 0 || snapshot.meta.has(META_ACTIVE);

  if (hasLibrary) {
    // An earlier load copied the localStorage library in. Finding it here again proves the copy
    // lasted, so the old value can go and free the space. A value that changed since (an older
    // version of the app in another tab) is left alone.
    const cleared = emptyChange();
    if (legacy !== null && snapshot.meta.get(META_MIGRATED) === legacy) {
      local?.removeItem(PROJECT_STORAGE_KEY);
      cleared.meta.set(META_MIGRATED, undefined);
    }
    if (legacyBackup !== null && snapshot.meta.get(META_MIGRATED_BACKUP) === legacyBackup) {
      local?.removeItem(BACKUP_STORAGE_KEY);
      cleared.meta.set(META_MIGRATED_BACKUP, undefined);
    }
    if (!isEmptyChange(cleared)) await backend.apply(cleared).catch(() => {});
    return new LibraryStorage(snapshot, backend, channel);
  }

  if (legacy === null && legacyBackup === null) return new LibraryStorage(snapshot, backend, channel);

  const shelf = legacy === null ? { activeId: '', projects: [] } : parseLegacyShelf(legacy);
  // A library that can't be read stays where it is, untouched. `Projects` says it can't read it.
  if (!shelf) return null;

  const copy = emptyChange();
  for (const { id, file } of shelf.projects) copy.put.set(id, file);
  if (legacy !== null) {
    copy.meta.set(META_ACTIVE, shelf.activeId);
    copy.meta.set(META_ORDER, shelf.projects.map(({ id }) => id));
    copy.meta.set(META_MIGRATED, legacy);
  }
  if (legacyBackup !== null) {
    copy.meta.set(META_BACKUP, legacyBackup);
    copy.meta.set(META_MIGRATED_BACKUP, legacyBackup);
  }
  try {
    await backend.apply(copy);
    const copied = await backend.load();
    const isBackupCopied = legacyBackup === null || copied.meta.get(META_BACKUP) === legacyBackup;
    const isLibraryCopied = legacy === null || isSameLibrary(copied, shelf);
    if (!isLibraryCopied || !isBackupCopied) throw new Error('The copied library does not match the original');
    return new LibraryStorage(copied, backend, channel);
  } catch (error) {
    // Keep using localStorage, where the library still is, and leave no half copy behind.
    console.error('Maddie: could not move projects to IndexedDB. They stay in localStorage.', error);
    await backend.clear().catch(() => {});
    return null;
  }
}

const promised = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

const finished = (transaction: IDBTransaction) => new Promise<void>((resolve, reject) => {
  transaction.oncomplete = () => resolve();
  transaction.onerror = () => reject(transaction.error);
  transaction.onabort = () => reject(transaction.error ?? new Error('The save was aborted'));
});

/** The library's IndexedDB database. Rejects where IndexedDB is missing or blocked. */
export function openIndexedDbBackend(factory: IDBFactory = indexedDB): Promise<LibraryBackendT> {
  return new Promise((resolve, reject) => {
    const request = factory.open(LIBRARY_DB_NAME, LIBRARY_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(LIBRARY_PROJECTS_STORE)) db.createObjectStore(LIBRARY_PROJECTS_STORE);
      if (!db.objectStoreNames.contains(LIBRARY_META_STORE)) db.createObjectStore(LIBRARY_META_STORE);
    };
    request.onblocked = () => reject(new Error('The project library is open in an older tab'));
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      // A newer version of the app in another tab needs the database: let it upgrade.
      // Saving here then fails, and this tab says so.
      db.onversionchange = () => db.close();
      resolve({
        async load() {
          const transaction = db.transaction([LIBRARY_PROJECTS_STORE, LIBRARY_META_STORE], 'readonly');
          const projectStore = transaction.objectStore(LIBRARY_PROJECTS_STORE);
          const metaStore = transaction.objectStore(LIBRARY_META_STORE);
          const [projectKeys, projectValues, metaKeys, metaValues] = await Promise.all([
            promised(projectStore.getAllKeys()), promised(projectStore.getAll()),
            promised(metaStore.getAllKeys()), promised(metaStore.getAll()),
          ]);
          return {
            projects: new Map(projectKeys.map((key, index) => [String(key), projectValues[index]])),
            meta: new Map(metaKeys.map((key, index) => [String(key), metaValues[index]])),
          };
        },
        apply(change) {
          const transaction = db.transaction([LIBRARY_PROJECTS_STORE, LIBRARY_META_STORE], 'readwrite');
          const projectStore = transaction.objectStore(LIBRARY_PROJECTS_STORE);
          const metaStore = transaction.objectStore(LIBRARY_META_STORE);
          for (const id of change.remove) projectStore.delete(id);
          for (const [id, file] of change.put) projectStore.put(file, id);
          for (const [key, value] of change.meta) {
            if (value === undefined) metaStore.delete(key);
            else metaStore.put(value, key);
          }
          return finished(transaction);
        },
        clear() {
          const transaction = db.transaction([LIBRARY_PROJECTS_STORE, LIBRARY_META_STORE], 'readwrite');
          transaction.objectStore(LIBRARY_PROJECTS_STORE).clear();
          transaction.objectStore(LIBRARY_META_STORE).clear();
          return finished(transaction);
        },
      });
    };
  });
}

/** Tabs of the same browser share writes on a BroadcastChannel. */
export function openBroadcastChannel(): LibraryChannelT | undefined {
  if (typeof BroadcastChannel === 'undefined') return undefined;
  const channel = new BroadcastChannel(CHANNEL_NAME);
  return {
    post: (message) => channel.postMessage(message),
    listen: (listener) => channel.addEventListener('message', (event: MessageEvent<LibraryMessageT>) => listener(event.data)),
  };
}

/**
 * The storage for `Projects`: IndexedDB when it opens, otherwise localStorage as before
 * (some private windows and embeds block IndexedDB).
 */
export async function openProjectStorage(local: LocalStorageT | null): Promise<ProjectLibraryStorage | LocalStorageT | null> {
  try {
    // Some browsers can leave an open request hanging. Don't keep the projects waiting on it.
    const backend = await Promise.race([
      openIndexedDbBackend(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('IndexedDB took too long to open')), OPEN_TIMEOUT_MS)),
    ]);
    const library = await openLibraryStorage(backend, local, openBroadcastChannel());
    if (library) return library;
  } catch (error) {
    console.warn('Maddie: IndexedDB is unavailable, so projects are saved in localStorage.', error);
  }
  return local;
}
