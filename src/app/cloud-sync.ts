import {
  CloudApiError,
  CloudAuthError,
  CloudConflictError,
  type CloudProjectFull,
  type CloudProjectMeta,
  type CloudUser,
  type KeyValueStorage,
  type MaddieCloudClient,
} from './maddie-cloud';
import {
  isPristineBlankProject,
  loadCloudIndex,
  loadDeclinedUploads,
  normalizeCloudProject,
  planReconciliation,
  saveCloudIndex,
  saveDeclinedUploads,
  uniqueProjectName,
  type CloudIndex,
  type CloudIndexEntry,
  type DeclinedUploadsMap,
  type ProjectConflict,
} from './cloud-reconcile';
import type { MaddieProject } from './project-file';
import { isSameSong, mergeProjects, projectPrints } from './project-merge';
import type { ProjectEvent, Projects } from './projects';

export type CloudAuthState = 'signed-out' | 'connecting' | 'signed-in' | 'session-expired';

export type ProjectSyncStatusKind =
  | 'local-only'
  | 'syncing'
  | 'synced'
  | 'error'
  | 'conflict'
  | 'session-expired';

export interface ProjectSyncStatus {
  kind: ProjectSyncStatusKind;
  message: string;
}

export interface PendingLocalUpload {
  localId: string;
  name: string;
}

export type ConflictChoice = 'keep-mine' | 'load-cloud' | 'save-copy';

export interface CloudSyncAttentionEvent {
  type: 'pending-uploads' | 'conflict' | 'session-expired' | 'signed-in';
  message?: string;
}

export interface CloudSyncOptions {
  storage?: KeyValueStorage | null;
  debounceMs?: number;
  generateId?: () => string;
  isOnline?: () => boolean;
}

const DEFAULT_DEBOUNCE_MS = 10_000;

function defaultGenerateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function defaultIsOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
}

export class CloudSync {
  private readonly storage: KeyValueStorage | null;
  private readonly debounceMs: number;
  private readonly generateId: () => string;
  private readonly isOnlineFn: () => boolean;

  private cloudIndex: CloudIndex;
  /** False while the index is only in memory (no storage, or storage is full). */
  private isIndexStored: boolean;
  private declinedUploads: DeclinedUploadsMap;
  private listeners = new Set<() => void>();
  private attentionListeners = new Set<(event: CloudSyncAttentionEvent) => void>();
  private unsubProjects: () => void;

  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private inFlight = new Set<string>();
  private resyncAfterFlight = new Set<string>();
  private projectErrors = new Map<string, string>();
  private conflictMap = new Map<string, ProjectConflict>();
  private pendingUploadIds = new Set<string>();
  private autoTrackIds = new Set<string>();
  private deletedCloudIds = new Set<string>();
  /** Counts edits per project, so an upload can tell whether it sent the latest one. */
  private editCounts = new Map<string, number>();

  private _authState: CloudAuthState = 'signed-out';
  private _user: CloudUser | null = null;
  private _isReconciling = false;
  private _syncError: string | null = null;
  private _busyAction = false;
  private hasSyncedOnce = false;

  constructor(
    private readonly projects: Projects,
    readonly client: MaddieCloudClient,
    options: CloudSyncOptions = {},
  ) {
    this.storage = options.storage !== undefined ? options.storage : safeLocalStorage();
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.generateId = options.generateId ?? defaultGenerateId;
    this.isOnlineFn = options.isOnline ?? defaultIsOnline;
    this.isIndexStored = this.storage !== null;
    this.cloudIndex = loadCloudIndex(this.storage);
    this.declinedUploads = loadDeclinedUploads(this.storage);
    this.unsubProjects = this.projects.onProjectEvent((event) => this.handleProjectEvent(event));
  }

  get authState(): CloudAuthState { return this._authState; }
  get user(): CloudUser | null { return this._user; }
  get isReconciling(): boolean { return this._isReconciling; }
  get isBusy(): boolean { return this._busyAction || this._isReconciling; }
  get syncError(): string | null { return this._syncError; }

  get conflicts(): ProjectConflict[] {
    return [...this.conflictMap.values()];
  }

  get pendingUploads(): PendingLocalUpload[] {
    const items: PendingLocalUpload[] = [];
    for (const localId of this.pendingUploadIds) {
      const file = this.projects.getEntry(localId);
      if (file) items.push({ localId, name: file.name });
    }
    return items;
  }

  get hasAttention(): boolean {
    return (
      this.conflictMap.size > 0 ||
      this.pendingUploadIds.size > 0 ||
      this._authState === 'session-expired' ||
      Boolean(this._syncError) ||
      this.projectErrors.size > 0
    );
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onAttention(listener: (event: CloudSyncAttentionEvent) => void): () => void {
    this.attentionListeners.add(listener);
    return () => this.attentionListeners.delete(listener);
  }

  dispose(): void {
    this.unsubProjects();
    this.clearTimers();
    this.listeners.clear();
    this.attentionListeners.clear();
  }

  /** Reads what other tabs have synced. Every change is stored at once, so nothing here is lost. */
  refreshIndex(): void {
    this.readIndex();
    this.notify();
  }

  private readIndex(): CloudIndex {
    if (this.isIndexStored) this.cloudIndex = loadCloudIndex(this.storage);
    return this.cloudIndex;
  }

  private setIndexEntry(localId: string, entry: CloudIndexEntry | undefined): void {
    // Tabs share the index, so change one entry in the latest copy rather than rewriting them all.
    this.readIndex();
    if (entry) this.cloudIndex[localId] = entry;
    else delete this.cloudIndex[localId];
    this.isIndexStored = saveCloudIndex(this.storage, this.cloudIndex);
  }

  /** `file` is the project as the cloud has it now. Leave it out when only its details changed. */
  private markSynced(localId: string, meta: CloudProjectMeta, file?: MaddieProject, dirty = false): void {
    const synced = file ?? this.projects.getEntry(localId);
    const base = (file ? undefined : this.readIndex()[localId]?.base) ?? (synced && projectPrints(synced));
    this.setIndexEntry(localId, {
      id: meta.id,
      revision: meta.revision,
      updatedAt: meta.updatedAt,
      ...(dirty ? { dirty: true } : {}),
      userId: this._user?.id ?? this.cloudIndex[localId]?.userId,
      ...(base ? { base: { ...base, name: meta.name.trim() } } : {}),
    });
  }

  private markDirty(localId: string): void {
    this.editCounts.set(localId, (this.editCounts.get(localId) ?? 0) + 1);
    const entry = this.readIndex()[localId];
    if (entry && !entry.dirty) this.setIndexEntry(localId, { ...entry, dirty: true });
  }

  isCloudBacked(localId: string): boolean {
    const entry = this.cloudIndex[localId];
    if (!entry) return false;
    if (this._user && entry.userId && entry.userId !== this._user.id) return false;
    return true;
  }

  getConflict(localId: string): ProjectConflict | undefined {
    return this.conflictMap.get(localId);
  }

  getProjectSyncStatus(localId: string): ProjectSyncStatus {
    if (this.conflictMap.has(localId)) {
      return { kind: 'conflict', message: 'Conflict needs attention' };
    }
    if (this._authState === 'session-expired') {
      return { kind: 'session-expired', message: 'Session expired — sign in again' };
    }
    if (this._authState === 'signed-out') {
      return { kind: 'local-only', message: 'Saved in this browser' };
    }
    if (this._isReconciling || this.inFlight.has(localId) || this.timers.has(localId)) {
      return { kind: 'syncing', message: 'Syncing to cloud…' };
    }
    const projectErr = this.projectErrors.get(localId);
    if (projectErr) {
      return {
        kind: 'error',
        message: this.isOnlineFn() ? 'Cloud sync failed — saved in this browser' : 'Offline — saved in this browser',
      };
    }
    if (this.isCloudBacked(localId)) {
      const entry = this.cloudIndex[localId];
      if (this._syncError && (entry?.dirty || !this.hasSyncedOnce)) {
        return {
          kind: 'error',
          message: this.isOnlineFn() ? 'Cloud sync failed — saved in this browser' : 'Offline — saved in this browser',
        };
      }
      if (entry?.dirty) {
        return { kind: 'syncing', message: 'Syncing to cloud…' };
      }
      return { kind: 'synced', message: 'Saved to cloud' };
    }
    if (this._syncError && !this.hasSyncedOnce) {
      return {
        kind: 'error',
        message: this.isOnlineFn() ? 'Cloud sync failed — saved in this browser' : 'Offline — saved in this browser',
      };
    }
    return { kind: 'local-only', message: 'Saved in this browser only' };
  }

  async init(): Promise<void> {
    const captured = this.client.captureSession();
    if (!this.client.isSignedIn()) {
      this._authState = 'signed-out';
      this.notify();
      return;
    }
    await this.syncNow({ justSignedIn: Boolean(captured) });
  }

  signIn(): void {
    this.client.signIn();
  }

  signOut(): void {
    this.clearTimers();
    this.inFlight.clear();
    this.resyncAfterFlight.clear();
    this.projectErrors.clear();
    this.conflictMap.clear();
    this.pendingUploadIds.clear();
    this.autoTrackIds.clear();
    this._syncError = null;
    this._user = null;
    this._isReconciling = false;
    this._authState = 'signed-out';
    this.hasSyncedOnce = false;
    this.client.signOut();
    this.notify();
  }

  async syncNow(options?: { justSignedIn?: boolean }): Promise<void> {
    if (!this.client.isSignedIn()) {
      this._authState = 'signed-out';
      this.notify();
      return;
    }
    if (this._isReconciling) return;

    this._isReconciling = true;
    this._authState = this._user ? 'signed-in' : 'connecting';
    this._syncError = null;
    this.notify();

    try {
      const [me, cloudMetas] = await Promise.all([
        this.client.getMe(),
        this.client.listProjects(),
      ]);

      this._user = me;
      this._authState = 'signed-in';
      this.hasSyncedOnce = true;

      const localEntries = this.projects.entries;
      let pristinePlaceholderId: string | null = null;
      if (
        localEntries.length === 1 &&
        !this.hasIndexForUser(localEntries[0].id, me.id) &&
        isPristineBlankProject(localEntries[0].file)
      ) {
        if (cloudMetas.length > 0) {
          pristinePlaceholderId = localEntries[0].id;
        } else {
          // Empty browser + empty cloud: auto-track once the user starts editing, don't nag to upload blank.
          this.autoTrackIds.add(localEntries[0].id);
        }
      }

      const localSnapshots = localEntries
        .filter((entry) => entry.id !== pristinePlaceholderId && !this.autoTrackIds.has(entry.id))
        .map((entry) => ({ localId: entry.id, file: entry.file }));

      this.readIndex();
      const plan = planReconciliation(localSnapshots, cloudMetas, this.cloudIndex, me.id);

      // 1. In-sync projects: ensure index has userId and latest metadata.
      for (const { localId, remote } of plan.inSync) {
        this.markSynced(localId, remote);
        this.conflictMap.delete(localId);
        this.projectErrors.delete(localId);
      }

      // 2. Rename-only updates from another device (PATCH does not bump revision).
      for (const { localId, remote } of plan.renameLocal) {
        this.projects.renameExternalProject(localId, remote.name);
        this.markSynced(localId, remote);
      }

      // 3. Delete propagation from another device (clean indexed projects missing from server).
      for (const { localId } of plan.deleteLocal) {
        this.setIndexEntry(localId, undefined);
        this.conflictMap.delete(localId);
        this.projectErrors.delete(localId);
        this.projects.deleteProject(localId, { external: true });
      }

      // 4. Pull newer revisions where local has no unsynced edits.
      let addedConflicts = 0;
      for (const { localId, remote } of plan.pullUpdate) {
        try {
          const full = await this.client.getProject(remote.id);
          // Edited while it was downloading: never replace that edit.
          if (this.readIndex()[localId]?.dirty) {
            if (this.linkOrConflict(localId, full, true)) addedConflicts += 1;
            continue;
          }
          const normalized = normalizeCloudProject(full);
          this.projects.upsertExternalProject(localId, normalized, { reloadIfActive: true });
          this.markSynced(localId, full, normalized);
          this.conflictMap.delete(localId);
          this.projectErrors.delete(localId);
        } catch (error) {
          if (this.handleError(error, localId)) return;
        }
      }

      // 5. Cloud-only projects: download and add to local storage + cloud index.
      let newestCloudId: string | null = null;
      // The user can start working in the blank project while the cloud ones download.
      const isPlaceholderBlank = () => {
        const file = pristinePlaceholderId ? this.projects.getEntry(pristinePlaceholderId) : undefined;
        return Boolean(file && isPristineBlankProject(file));
      };
      for (const remote of plan.cloudOnly) {
        try {
          const full = await this.client.getProject(remote.id);
          const normalized = normalizeCloudProject(full);
          const shouldActivate = !newestCloudId && isPlaceholderBlank();
          this.projects.upsertExternalProject(full.id, normalized, { activate: shouldActivate });
          this.markSynced(full.id, full, normalized);
          if (!newestCloudId) newestCloudId = full.id;
        } catch (error) {
          if (this.handleError(error, remote.id)) return;
        }
      }

      const keptPlaceholderId = isPlaceholderBlank() ? null : pristinePlaceholderId;
      if (pristinePlaceholderId && newestCloudId && !keptPlaceholderId) {
        this.projects.deleteProject(pristinePlaceholderId, { external: true });
      }

      // 6. Compare same-name or dual-modified projects before touching either copy.
      for (const item of plan.needsCompare) {
        try {
          const full = await this.client.getProject(item.remote.id);
          if (this.linkOrConflict(item.localId, full, item.fromIndex)) addedConflicts += 1;
        } catch (error) {
          if (this.handleError(error, item.localId)) return;
        }
      }

      // 7. Local-only projects: never upload silently; collect non-declined ones for explicit confirmation.
      const existingLocalIds = new Set(this.projects.entries.map((entry) => entry.id));
      const existingDeclined = this.declinedUploads[me.id] ?? [];
      const prunedDeclined = existingDeclined.filter((id) => existingLocalIds.has(id));
      if (prunedDeclined.length !== existingDeclined.length) {
        if (prunedDeclined.length) this.declinedUploads[me.id] = prunedDeclined;
        else delete this.declinedUploads[me.id];
        saveDeclinedUploads(this.storage, this.declinedUploads);
      }
      const declinedSet = new Set(prunedDeclined);

      this.pendingUploadIds.clear();
      for (const item of plan.localOnly) {
        if (item.clearStaleIndex) this.setIndexEntry(item.localId, undefined);
        if (!declinedSet.has(item.localId)) {
          this.pendingUploadIds.add(item.localId);
        }
      }
      if (keptPlaceholderId && this.projects.getEntry(keptPlaceholderId)) this.pendingUploadIds.add(keptPlaceholderId);

      // 8. Push clean dirty local edits where server revision has not moved.
      for (const item of plan.pushUpdate) {
        await this.uploadProject(item.localId);
        if (this._authState !== 'signed-in') return;
      }

      this._isReconciling = false;
      this.notify();

      if (options?.justSignedIn) {
        this.emitAttention({
          type: 'signed-in',
          message: `Signed in as ${me.name || me.email || 'Google user'}`,
        });
      }
      if (addedConflicts > 0) {
        this.emitAttention({ type: 'conflict' });
      } else if (this.pendingUploadIds.size > 0) {
        this.emitAttention({ type: 'pending-uploads' });
      }
    } catch (error) {
      this.handleError(error);
    } finally {
      this._isReconciling = false;
      this.notify();
    }
  }

  /**
   * Merges a project with its downloaded cloud copy. Asks the user only when both changed the
   * music or the name, and returns true then.
   */
  private linkOrConflict(localId: string, full: CloudProjectFull, fromIndex: boolean): boolean {
    const file = this.projects.getEntry(localId);
    if (!file) return false;
    const entry = this.readIndex()[localId];
    const cloudFile = normalizeCloudProject(full);
    const merged = mergeProjects(file, cloudFile, entry?.id === full.id ? entry.base : undefined);
    if (!merged) {
      const { data: _, ...serverMeta } = full;
      const reason = fromIndex ? 'revision-conflict' : 'same-name';
      this.conflictMap.set(localId, { localId, localFile: file, serverMeta, cloudFile, reason });
      return true;
    }
    if (!isSameSong(merged, file)) this.projects.upsertExternalProject(localId, merged, { reloadIfActive: true });
    else this.projects.renameExternalProject(localId, merged.name);
    const isCloudBehind = !isSameSong(merged, cloudFile) || merged.name.trim() !== cloudFile.name.trim();
    this.markSynced(localId, full, cloudFile, isCloudBehind);
    if (isCloudBehind) this.scheduleUpload(localId);
    this.conflictMap.delete(localId);
    return false;
  }

  async uploadLocalProjects(localIds?: readonly string[]): Promise<number> {
    if (this._authState !== 'signed-in' || !this._user) return 0;
    const targets = localIds ? [...localIds] : [...this.pendingUploadIds];
    if (!targets.length) return 0;

    this._busyAction = true;
    this.notify();
    let uploaded = 0;

    try {
      for (const localId of targets) {
        const file = this.projects.getEntry(localId);
        if (!file) {
          this.pendingUploadIds.delete(localId);
          continue;
        }
        const cloudId = this.generateId();
        this.setIndexEntry(localId, {
          id: cloudId,
          revision: 0,
          updatedAt: new Date().toISOString(),
          dirty: true,
          userId: this._user.id,
        });
        this.pendingUploadIds.delete(localId);
        this.autoTrackIds.delete(localId);
        this.clearDeclinedUpload(localId, this._user.id);

        const ok = await this.uploadProject(localId);
        if (ok) uploaded += 1;
        if (this._authState !== 'signed-in') break;
      }
    } finally {
      this._busyAction = false;
      this.notify();
    }

    return uploaded;
  }

  dismissLocalUploads(localIds?: readonly string[]): void {
    const targets = localIds ? [...localIds] : [...this.pendingUploadIds];
    for (const id of targets) this.pendingUploadIds.delete(id);
    if (this._user && targets.length) {
      const next = new Set(this.declinedUploads[this._user.id] ?? []);
      for (const id of targets) next.add(id);
      this.declinedUploads[this._user.id] = [...next];
      saveDeclinedUploads(this.storage, this.declinedUploads);
    }
    this.notify();
  }

  async uploadSingleProject(localId: string): Promise<boolean> {
    if (this._authState !== 'signed-in' || !this._user) return false;
    if (this.isCloudBacked(localId)) return this.uploadProject(localId);
    const count = await this.uploadLocalProjects([localId]);
    return count > 0;
  }

  async resolveConflict(localId: string, choice: ConflictChoice): Promise<boolean> {
    const conflict = this.conflictMap.get(localId);
    if (!conflict || this._authState !== 'signed-in' || !this._user) return false;

    this._busyAction = true;
    this.notify();

    try {
      if (choice === 'keep-mine') {
        const file = this.projects.getEntry(localId) ?? conflict.localFile;
        const editCount = this.editCounts.get(localId);
        const meta = await this.client.putProject(conflict.serverMeta.id, {
          name: file.name,
          data: file,
          baseRevision: conflict.serverMeta.revision,
        });
        const isStale = this.editCounts.get(localId) !== editCount;
        this.markSynced(localId, meta, file, isStale);
        this.conflictMap.delete(localId);
        this.projectErrors.delete(localId);
        if (isStale) this.scheduleUpload(localId);
        this.notify();
        return true;
      }

      let cloudFile = conflict.cloudFile;
      let serverMeta: CloudProjectMeta = conflict.serverMeta;
      if (!cloudFile) {
        const full = await this.client.getProject(conflict.serverMeta.id);
        cloudFile = normalizeCloudProject(full);
        serverMeta = {
          id: full.id,
          name: full.name,
          revision: full.revision,
          createdAt: full.createdAt,
          updatedAt: full.updatedAt,
        };
      }

      if (choice === 'load-cloud') {
        this.cancelTimer(localId);
        this.projects.upsertExternalProject(localId, cloudFile, { reloadIfActive: true });
        this.markSynced(localId, serverMeta, cloudFile);
        this.conflictMap.delete(localId);
        this.projectErrors.delete(localId);
        this.notify();
        return true;
      }

      // choice === 'save-copy': keep cloud version under its name, save local version under a unique name & upload it.
      const localFile = this.projects.getEntry(localId) ?? conflict.localFile;
      const existingNames = [
        ...this.projects.entries.map((entry) => entry.file.name),
        serverMeta.name,
      ];
      const copyName = uniqueProjectName(localFile.name, existingNames);
      const copyFile = { ...localFile, name: copyName, updatedAt: Date.now() };
      const copyId = this.generateId();
      const wasActive = this.projects.activeId === localId;

      this.cancelTimer(localId);
      // Activate the user's copy first when resolving the currently open project so flushing
      // the editor does not overwrite the cloud file written to `localId`.
      this.projects.upsertExternalProject(copyId, copyFile, { activate: wasActive });
      this.projects.upsertExternalProject(localId, cloudFile, { reloadIfActive: false });
      this.markSynced(localId, serverMeta, cloudFile);
      this.setIndexEntry(copyId, {
        id: copyId,
        revision: 0,
        updatedAt: new Date().toISOString(),
        dirty: true,
        userId: this._user.id,
      });
      this.conflictMap.delete(localId);
      this.projectErrors.delete(localId);

      await this.uploadProject(copyId);
      this.notify();
      return true;
    } catch (error) {
      if (error instanceof CloudConflictError) {
        // Server changed again while user was deciding; refresh the conflict state instead of retrying blindly.
        this.conflictMap.set(localId, {
          ...conflict,
          localFile: this.projects.getEntry(localId) ?? conflict.localFile,
          serverMeta: error.serverProject,
          cloudFile: undefined,
        });
        void this.refreshConflictPayload(localId, error.serverProject.id);
        this.notify();
        return false;
      }
      this.handleError(error, localId);
      this.notify();
      return false;
    } finally {
      this._busyAction = false;
      this.notify();
    }
  }

  async resolveAllConflicts(choice: ConflictChoice): Promise<void> {
    const ids = [...this.conflictMap.keys()];
    for (const id of ids) {
      await this.resolveConflict(id, choice);
      if (this._authState !== 'signed-in') break;
    }
  }

  async deleteProject(localId: string): Promise<boolean> {
    return this.projects.deleteProject(localId);
  }

  flushPending(options?: { keepalive?: boolean }): void {
    if (this._authState !== 'signed-in') return;
    const pendingIds = [...this.timers.keys()];
    for (const localId of pendingIds) {
      this.cancelTimer(localId);
      void this.uploadProject(localId, options);
    }
  }

  handleOnline(): void {
    if (!this.client.isSignedIn()) return;
    if (!this.hasSyncedOnce) {
      void this.syncNow();
      return;
    }
    void this.retryFailed();
  }

  async retryFailed(): Promise<void> {
    if (!this.client.isSignedIn()) return;
    if (!this.hasSyncedOnce) {
      await this.syncNow();
      return;
    }
    this._syncError = null;
    const dirtyIds = new Set<string>([...this.projectErrors.keys()]);
    for (const [localId, entry] of Object.entries(this.cloudIndex)) {
      if (entry.dirty && (!this._user || !entry.userId || entry.userId === this._user.id)) {
        dirtyIds.add(localId);
      }
    }
    if (dirtyIds.size === 0) {
      await this.syncNow();
      return;
    }
    this.notify();
    for (const localId of dirtyIds) {
      if (this.conflictMap.has(localId)) continue;
      await this.uploadProject(localId);
      if (this._authState !== 'signed-in') return;
    }
  }

  private handleProjectEvent(event: ProjectEvent): void {
    if (event.type === 'delete') {
      this.handleLocalDelete(event.id);
      return;
    }

    if (this._authState !== 'signed-in') {
      // Remember the change, so the next sync uploads it instead of replacing it with the cloud copy.
      if (event.type === 'edit' || event.type === 'rename') this.markDirty(event.id);
      return;
    }

    switch (event.type) {
      case 'create':
      case 'import': {
        this.autoTrackIds.delete(event.id);
        this.pendingUploadIds.delete(event.id);
        const cloudId = this.generateId();
        this.setIndexEntry(event.id, {
          id: cloudId,
          revision: 0,
          updatedAt: new Date().toISOString(),
          dirty: true,
          userId: this._user?.id,
        });
        this.notify();
        void this.uploadProject(event.id);
        break;
      }

      case 'edit': {
        this.promoteAutoTracked(event.id);
        if (!this.isCloudBacked(event.id)) return;
        this.markDirty(event.id);
        this.projectErrors.delete(event.id);
        if (this.conflictMap.has(event.id)) {
          this.notify();
          return;
        }
        this.scheduleUpload(event.id);
        break;
      }

      case 'rename': {
        this.promoteAutoTracked(event.id);
        if (!this.isCloudBacked(event.id)) return;
        const entry = this.cloudIndex[event.id];
        if (this.conflictMap.has(event.id)) {
          this.markDirty(event.id);
          this.notify();
          return;
        }
        if (entry.revision > 0) {
          void this.patchCloudRename(event.id, event.name);
        } else {
          this.markDirty(event.id);
          this.scheduleUpload(event.id);
        }
        break;
      }

      case 'open': {
        if (this.timers.has(event.previousId)) {
          this.cancelTimer(event.previousId);
          void this.uploadProject(event.previousId);
        }
        this.notify();
        break;
      }
    }
  }

  private promoteAutoTracked(localId: string): void {
    if (!this.autoTrackIds.has(localId) || this.isCloudBacked(localId)) return;
    this.autoTrackIds.delete(localId);
    this.setIndexEntry(localId, {
      id: this.generateId(),
      revision: 0,
      updatedAt: new Date().toISOString(),
      dirty: true,
      userId: this._user?.id,
    });
  }

  private scheduleUpload(localId: string): void {
    this.cancelTimer(localId);
    const timer = setTimeout(() => {
      this.timers.delete(localId);
      void this.uploadProject(localId);
    }, this.debounceMs);
    this.timers.set(localId, timer);
    this.notify();
  }

  private cancelTimer(localId: string): void {
    const existing = this.timers.get(localId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.timers.delete(localId);
    }
  }

  private clearTimers(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private async uploadProject(localId: string, options?: { keepalive?: boolean }): Promise<boolean> {
    if (this._authState !== 'signed-in' || this.conflictMap.has(localId)) return false;
    const entry = this.readIndex()[localId];
    if (!entry || !this.isCloudBacked(localId)) return false;

    const file = this.projects.getEntry(localId);
    if (!file) return false;

    if (this.inFlight.has(localId)) {
      this.resyncAfterFlight.add(localId);
      return false;
    }

    this.cancelTimer(localId);
    this.inFlight.add(localId);
    this.projectErrors.delete(localId);
    this.notify();
    const editCount = this.editCounts.get(localId);

    try {
      const meta = await this.client.putProject(
        entry.id,
        {
          name: file.name,
          data: file,
          baseRevision: entry.revision > 0 ? entry.revision : undefined,
        },
        options,
      );

      if (this.deletedCloudIds.has(entry.id)) {
        this.deletedCloudIds.delete(entry.id);
        void this.client.deleteProject(entry.id).catch(() => {});
        return true;
      }

      // Only update index if the project was not deleted locally while the upload was in flight.
      if (this.projects.getEntry(localId) && this.readIndex()[localId]?.id === entry.id) {
        this.markSynced(localId, meta, file, this.editCounts.get(localId) !== editCount);
      }

      if (this.projectErrors.size === 0) this._syncError = null;
      return true;
    } catch (error) {
      if (error instanceof CloudConflictError) {
        let full: CloudProjectFull | undefined;
        try {
          full = await this.client.getProject(error.serverProject.id);
        } catch (downloadError) {
          if (downloadError instanceof CloudAuthError) {
            this.handleError(downloadError, localId);
            return false;
          }
          // Ask the user anyway. resolveConflict downloads the cloud copy when it's needed.
        }
        if (this._authState !== 'signed-in' || !this.projects.getEntry(localId)) return false;
        if (full) {
          if (!this.linkOrConflict(localId, full, true)) return true;
        } else {
          this.conflictMap.set(localId, {
            localId,
            localFile: file,
            serverMeta: error.serverProject,
            reason: 'revision-conflict',
          });
        }
        this.resyncAfterFlight.delete(localId);
        this.emitAttention({ type: 'conflict' });
        return false;
      }
      this.handleError(error, localId);
      return false;
    } finally {
      this.inFlight.delete(localId);
      if (
        this.resyncAfterFlight.has(localId) &&
        this._authState === 'signed-in' &&
        !this.conflictMap.has(localId) &&
        !this.projectErrors.has(localId)
      ) {
        this.resyncAfterFlight.delete(localId);
        this.scheduleUpload(localId);
      } else {
        this.resyncAfterFlight.delete(localId);
        this.notify();
      }
    }
  }

  private async patchCloudRename(localId: string, name: string): Promise<void> {
    const entry = this.cloudIndex[localId];
    if (!entry || this._authState !== 'signed-in') return;
    this.projectErrors.delete(localId);
    this.notify();

    try {
      const meta = await this.client.renameProject(entry.id, name);
      if (this.readIndex()[localId]?.id === entry.id) {
        const current = this.cloudIndex[localId];
        const base = current.base && { ...current.base, name: meta.name.trim() };
        this.setIndexEntry(localId, { ...current, revision: meta.revision, updatedAt: meta.updatedAt, base });
      }
      this.notify();
    } catch (error) {
      if (error instanceof CloudApiError && error.status === 404) {
        // Project wasn't on the server yet; upload it with its new name.
        this.setIndexEntry(localId, { ...entry, revision: 0, dirty: true });
        await this.uploadProject(localId);
        return;
      }
      this.markDirty(localId);
      this.handleError(error, localId);
      this.notify();
    }
  }

  private handleLocalDelete(localId: string): void {
    this.cancelTimer(localId);
    this.resyncAfterFlight.delete(localId);
    this.pendingUploadIds.delete(localId);
    this.autoTrackIds.delete(localId);
    this.clearDeclinedUpload(localId);
    this.conflictMap.delete(localId);
    this.projectErrors.delete(localId);

    const entry = this.cloudIndex[localId];
    const shouldDeleteRemote = Boolean(
      entry &&
      this._authState === 'signed-in' &&
      (!this._user || !entry.userId || entry.userId === this._user.id) &&
      entry.revision > 0,
    );

    if (entry) {
      if (this.inFlight.has(localId) && this._authState === 'signed-in') {
        this.deletedCloudIds.add(entry.id);
      }
      this.setIndexEntry(localId, undefined);
    }

    this.notify();

    if (shouldDeleteRemote && entry) {
      void this.client.deleteProject(entry.id).catch((error) => {
        this.handleError(error);
        this.notify();
      });
    }
  }

  private async refreshConflictPayload(localId: string, cloudId: string): Promise<void> {
    try {
      const full = await this.client.getProject(cloudId);
      const current = this.conflictMap.get(localId);
      if (!current || current.serverMeta.id !== cloudId) return;
      this.conflictMap.set(localId, {
        ...current,
        serverMeta: {
          id: full.id,
          name: full.name,
          revision: full.revision,
          createdAt: full.createdAt,
          updatedAt: full.updatedAt,
        },
        cloudFile: normalizeCloudProject(full),
      });
      this.notify();
    } catch {
      // Keep the conflict metadata intact; resolveConflict will retry GET when needed.
    }
  }

  private handleError(error: unknown, localId?: string): boolean {
    if (error instanceof CloudAuthError) {
      this.clearTimers();
      this.inFlight.clear();
      this.resyncAfterFlight.clear();
      this.pendingUploadIds.clear();
      this._user = null;
      this._authState = 'session-expired';
      this._syncError = error.message;
      this.emitAttention({ type: 'session-expired', message: error.message });
      return true;
    }

    const message = error instanceof Error ? error.message : 'Cloud sync failed.';
    if (localId) this.projectErrors.set(localId, message);
    this._syncError = message;
    if (this._authState === 'connecting' && this.client.isSignedIn()) {
      this._authState = 'signed-in';
    }
    return false;
  }

  private hasIndexForUser(localId: string, userId: string): boolean {
    const entry = this.cloudIndex[localId];
    return Boolean(entry && (!entry.userId || entry.userId === userId));
  }

  private clearDeclinedUpload(localId: string, userId?: string): void {
    const userIds = userId ? [userId] : Object.keys(this.declinedUploads);
    let changed = false;
    for (const uid of userIds) {
      const current = this.declinedUploads[uid];
      if (!current || !current.includes(localId)) continue;
      const next = current.filter((id) => id !== localId);
      if (next.length) this.declinedUploads[uid] = next;
      else delete this.declinedUploads[uid];
      changed = true;
    }
    if (changed) saveDeclinedUploads(this.storage, this.declinedUploads);
  }

  private notify(): void {
    this.listeners.forEach((listener) => listener());
  }

  private emitAttention(event: CloudSyncAttentionEvent): void {
    this.attentionListeners.forEach((listener) => listener(event));
  }
}

function safeLocalStorage(): KeyValueStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}
