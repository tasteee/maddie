import { LitElement, html, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { ref } from 'lit/directives/ref.js';
import { live } from 'lit/directives/live.js';
import { formatKeyName, exportFilename } from '../core';
import type { Editor } from '../core';
import { icons } from '../elements/icons';
import { pickMidiFile, requestMidiExport } from '../elements/midi-io';
import { OutputRouter } from '../engine/output-router';
import { tokens } from '../elements/tokens';
import { allowClicksThroughClosingPopover, showEditorToast } from '../elements/zest';
import { describeSaveResult } from '../elements/save-file';
import type { CloudSync, ConflictChoice } from './cloud-sync';
import { uniqueProjectName, type ProjectConflict } from './cloud-reconcile';
import { downloadProject, projectFilename } from './project-file';
import { importedProjectsMessage, importProjectFiles } from './import-projects';
import {
  folderPermission, listFolderProjects, loadProjectFolder, openFolderProject, projectFolderPicker,
  rememberProjectFolder, saveFolderProject, type ProjectFolder,
} from './project-folder';
import type { LiveLink, LiveLinkStatusT } from './live-link';
import type { Projects } from './projects';
import projectStyles from './project-menu.css?raw';
import { formatRelativeTime, relativeTimeRefreshMs } from './relative-time';

type PopoverT = HTMLElement & { isOpen: boolean };
const LIVE_LINK_LABELS: Record<LiveLinkStatusT, string> = { off: 'Off', searching: 'Looking…', linked: 'Linked', elsewhere: 'In another tab' };
const SAVING_NOTE_DELAY_MS = 600;
type SearchInputT = HTMLElement & { focus: () => void };
type ProjectEntryT = Projects['entries'][number];

const formatCloudDate = (iso?: string) => {
  if (!iso) return 'unknown';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(parsed));
};

const userInitials = (name: string | null, email: string | null) => {
  const source = (name || email || '?').trim();
  const parts = source.split(/\s+/);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return source.slice(0, 2).toUpperCase();
};

@customElement('maddie-project-menu')
export class MaddieProjectMenu extends LitElement {
  static styles = [tokens, unsafeCSS(projectStyles)];

  @property({ attribute: false }) projects?: Projects;
  @property({ attribute: false }) editor?: Editor;
  @property({ attribute: false }) cloud?: CloudSync;
  @property({ attribute: false }) liveLink?: LiveLink;
  @state() private draft: string | null = null;
  @state() private screen: 'menu' | 'library' | 'folder' = 'menu';
  @state() private query = '';
  @state() private folder?: ProjectFolder;
  @state() private folderReady = false;
  @state() private folderFiles: string[] = [];
  @state() private folderBusy = false;
  @state() private replaceFile?: string;
  @state() private deleteTarget: { id: string; name: string; isCloud: boolean } | null = null;
  @state() private uploadsDialogOpen = false;
  @state() private conflictsDialogOpen = false;
  @state() private avatarBroken = false;
  private restoredFolder = false;
  private savingSince: number | null = null;
  private savingCheck?: ReturnType<typeof setTimeout>;
  private folderSources = new Map<string, string>();
  private unsubscribeProjects?: () => void;
  private timeRefresh?: ReturnType<typeof setTimeout>;
  private unsubscribeCloud?: () => void;
  private unsubscribeAttention?: () => void;
  private unsubscribeLiveLink?: () => void;

  connectedCallback() {
    super.connectedCallback();
    this.subscribe();
  }

  disconnectedCallback() {
    this.unsubscribeProjects?.();
    this.unsubscribeCloud?.();
    this.unsubscribeAttention?.();
    this.unsubscribeLiveLink?.();
    clearTimeout(this.timeRefresh);
    clearTimeout(this.savingCheck);
    super.disconnectedCallback();
  }

  protected updated(changed: Map<PropertyKey, unknown>) {
    if (changed.has('projects') || changed.has('cloud') || changed.has('liveLink')) this.subscribe();
    this.scheduleTimeRefresh();
  }

  /** Re-render the open project list when its soonest "Xs/Xm/Xh/Xd ago" label is due to change. */
  private scheduleTimeRefresh() {
    clearTimeout(this.timeRefresh);
    this.timeRefresh = undefined;
    const projects = this.projects;
    if (!projects || this.screen !== 'library') return;
    const now = Date.now();
    let soonest: number | null = null;
    for (const entry of projects.entries) {
      if (entry.id === projects.activeId) continue;
      const wait = relativeTimeRefreshMs(entry.file.updatedAt, now);
      if (wait !== null && (soonest === null || wait < soonest)) soonest = wait;
    }
    if (soonest === null) return;
    this.timeRefresh = setTimeout(() => this.requestUpdate(), soonest + 20);
  }

  private subscribe = () => {
    this.unsubscribeProjects?.();
    this.unsubscribeCloud?.();
    this.unsubscribeAttention?.();
    this.unsubscribeLiveLink?.();
    this.unsubscribeLiveLink = this.liveLink?.onChange(() => this.requestUpdate());
    this.unsubscribeProjects = this.projects?.onChange(() => this.requestUpdate());
    this.unsubscribeCloud = this.cloud?.onChange(() => {
      if (!this.cloud?.user?.picture) this.avatarBroken = false;
      if (this.uploadsDialogOpen && !this.cloud?.pendingUploads.length) this.uploadsDialogOpen = false;
      if (this.conflictsDialogOpen && !this.cloud?.conflicts.length) this.conflictsDialogOpen = false;
      this.requestUpdate();
    });
    this.unsubscribeAttention = this.cloud?.onAttention((event) => {
      if (event.type === 'signed-in' && event.message) {
        showEditorToast(event.message);
      } else if (event.type === 'session-expired') {
        showEditorToast('Session expired — sign in again to sync to cloud.', 'warning');
      } else if (event.type === 'conflict') {
        this.conflictsDialogOpen = true;
        showEditorToast('Cloud sync conflict needs attention.', 'warning');
      } else if (event.type === 'pending-uploads') {
        this.uploadsDialogOpen = true;
      }
    });
  };

  private close = () => {
    const popover = this.renderRoot.querySelector<PopoverT>('z-popover');
    if (popover) popover.isOpen = false;
  };

  private commit = () => {
    const projects = this.projects;
    const value = this.draft?.trim();
    this.draft = null;
    const shouldSave = Boolean(value) && value !== projects?.current.name;
    if (shouldSave && value) projects?.save(value);
  };

  private handleNameKey = (event: KeyboardEvent) => {
    const isCancel = event.key === 'Escape';
    const isCommit = event.key === 'Enter';
    if (isCancel) this.draft = null;
    if (!isCommit) return;
    event.preventDefault();
    this.commit();
    (event.composedPath()[0] as HTMLElement).blur();
    this.close();
  };

  private toggle = (event: CustomEvent<{ open: boolean }>) => {
    const isOwnEvent = event.target === event.currentTarget;
    if (!isOwnEvent) return;
    const isOpen = event.detail.open;
    if (isOpen) this.projects?.refreshLibrary();
    if (!isOpen) this.commit();
    this.query = '';
    this.screen = 'menu';
    this.replaceFile = undefined;
  };

  private showLibrary = () => {
    this.screen = 'library';
    void this.updateComplete.then(() => this.renderRoot.querySelector<SearchInputT>('.project-search')?.focus());
  };

  private hideLibrary = () => {
    this.screen = 'menu';
    this.query = '';
    void this.updateComplete.then(() => this.renderRoot.querySelector<HTMLElement>('.open-project')?.focus());
  };

  private pickProject = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.maddie,application/json';
    input.multiple = true;
    input.addEventListener('change', async () => {
      const files = [...input.files ?? []];
      const { projects } = this;
      if (!files.length || !projects) return;
      const { opened, errors } = await importProjectFiles(projects, files);
      const message = importedProjectsMessage(opened, errors);
      if (message) showEditorToast(message);
    }, { once: true });
    input.click();
  };

  private showFolder = () => {
    this.commit();
    this.screen = 'folder';
    void this.updateComplete.then(() => this.renderRoot.querySelector<HTMLElement>('.folder-back')?.focus());
    void this.folderAction("Couldn't read the project folder.", async () => {
      if (!this.restoredFolder) {
        this.folder = await loadProjectFolder().catch(() => undefined);
        this.restoredFolder = true;
      }
      await this.refreshFolder();
    });
  };

  private hideFolder = () => {
    this.screen = 'menu';
    this.replaceFile = undefined;
    void this.updateComplete.then(() => this.renderRoot.querySelector<HTMLElement>('.open-folder')?.focus());
  };

  private async folderAction(message: string, run: () => Promise<void>) {
    if (this.folderBusy) return;
    this.folderBusy = true;
    try {
      await run();
    } catch (error) {
      const permissionLost = error instanceof DOMException && error.name === 'NotAllowedError';
      if (permissionLost) {
        this.folderReady = false;
        this.folderFiles = [];
      }
      showEditorToast(permissionLost ? 'Allow access to the project folder and try again.' : message);
    } finally {
      this.folderBusy = false;
    }
  }

  private async refreshFolder() {
    const folder = this.folder;
    this.folderReady = Boolean(folder && await folderPermission(folder) === 'granted');
    this.folderFiles = this.folderReady && folder ? await listFolderProjects(folder) : [];
  }

  private chooseFolder = () => {
    const pick = projectFolderPicker();
    if (!pick) return;
    void this.folderAction("Couldn't connect to that folder. Choose a project folder and try again.", async () => {
      let folder: ProjectFolder;
      try {
        folder = await pick();
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        throw error;
      }
      this.folder = folder;
      this.folderReady = false;
      this.folderFiles = [];
      this.folderSources.clear();
      this.replaceFile = undefined;
      await rememberProjectFolder(folder).catch(() => showEditorToast('Folder access is available for this session.'));
      await this.refreshFolder();
    });
  };

  private allowFolder = () => {
    const folder = this.folder;
    if (!folder) return;
    void this.folderAction("Couldn't access the project folder.", async () => {
      if (await folderPermission(folder, true) !== 'granted') {
        showEditorToast('Folder permission was declined.');
        return;
      }
      await this.refreshFolder();
    });
  };

  private disconnectFolder = () => {
    void this.folderAction("Couldn't forget the project folder.", async () => {
      await rememberProjectFolder(null);
      this.folder = undefined;
      this.folderReady = false;
      this.folderFiles = [];
      this.folderSources.clear();
      this.replaceFile = undefined;
    });
  };

  private openFromFolder = (filename: string) => {
    const { folder, projects } = this;
    if (!folder || !projects) return;
    void this.folderAction(`Couldn't open ${filename}.`, async () => {
      const project = await openFolderProject(folder, filename);
      const name = projects.importProject(project);
      this.folderSources.set(projects.activeId, filename);
      this.close();
      showEditorToast('Opened ' + name);
    });
  };

  private saveToFolder = (replace = false) => {
    const { folder, projects } = this;
    if (!folder || !projects) return;
    const project = projects.snapshot();
    const filename = this.folderSources.get(projects.activeId) ?? projectFilename(project.name);
    if (replace && this.replaceFile !== filename) return;
    void this.folderAction(`Couldn't save ${filename}.`, async () => {
      const result = await saveFolderProject(folder, filename, project, replace);
      this.replaceFile = result === 'exists' ? filename : undefined;
      if (result === 'saved') {
        showEditorToast('Saved ' + filename);
        await this.refreshFolder().catch(() => showEditorToast('Saved the project, but the folder list could not be refreshed.'));
      }
    });
  };

  private requestDelete = (id: string, name: string) => {
    this.commit();
    this.close();
    const isCloud = Boolean(this.cloud && this.cloud.authState === 'signed-in' && this.cloud.isCloudBacked(id));
    this.deleteTarget = { id, name, isCloud };
  };

  private confirmDelete = () => {
    const target = this.deleteTarget;
    this.deleteTarget = null;
    if (!target || !this.projects) return;
    const deleted = this.projects.deleteProject(target.id);
    if (deleted) {
      showEditorToast(target.isCloud ? `Deleted ${target.name} from browser and cloud` : `Deleted ${target.name}`);
    }
  };

  private cancelDelete = () => {
    this.deleteTarget = null;
  };

  private handleUploadAll = async () => {
    const cloud = this.cloud;
    if (!cloud) return;
    const count = await cloud.uploadLocalProjects();
    if (count > 0) showEditorToast(`Uploaded ${count} project${count === 1 ? '' : 's'} to cloud`);
    if (!cloud.pendingUploads.length) this.uploadsDialogOpen = false;
  };

  private handleUploadOne = async (localId: string, name: string) => {
    const cloud = this.cloud;
    if (!cloud) return;
    const ok = await cloud.uploadSingleProject(localId);
    if (ok) showEditorToast(`Uploaded ${name} to cloud`);
    if (!cloud.pendingUploads.length) this.uploadsDialogOpen = false;
  };

  private handleResolveConflict = async (conflict: ProjectConflict, choice: ConflictChoice) => {
    const cloud = this.cloud;
    if (!cloud) return;
    const ok = await cloud.resolveConflict(conflict.localId, choice);
    if (ok) {
      const label = choice === 'keep-mine'
        ? `Uploaded your version of ${conflict.localFile.name}`
        : choice === 'load-cloud'
          ? `Loaded cloud version of ${conflict.serverMeta.name}`
          : `Saved your copy and loaded cloud version of ${conflict.serverMeta.name}`;
      showEditorToast(label);
    }
    if (!cloud.conflicts.length) this.conflictsDialogOpen = false;
  };

  private handleResolveAllConflicts = async (choice: ConflictChoice) => {
    const cloud = this.cloud;
    if (!cloud) return;
    await cloud.resolveAllConflicts(choice);
    if (!cloud.conflicts.length) {
      this.conflictsDialogOpen = false;
      showEditorToast('Resolved all sync conflicts');
    }
  };

  private renderEntry = (projects: Projects, entry: ProjectEntryT) => {
    const isCurrent = entry.id === projects.activeId;
    const doc = entry.file.doc;
    const bpm = doc.tempo[0]?.bpm ?? 120;
    const key = doc.key ? formatKeyName(doc.key) : 'No key';
    const open = () => {
      this.close();
      if (isCurrent) return;
      projects.open(entry.id);
      const didOpen = projects.activeId === entry.id;
      if (didOpen) showEditorToast('Opened ' + entry.file.name);
    };
    const remove = (event: Event) => {
      event.stopPropagation();
      this.requestDelete(entry.id, entry.file.name);
    };
    const time = isCurrent ? html`<span class="current">Editing</span>` : formatRelativeTime(entry.file.updatedAt);
    const name = entry.file.name;
    const cloudStatus = this.cloud && this.cloud.authState === 'signed-in'
      ? this.cloud.getProjectSyncStatus(entry.id)
      : null;
    const cloudIcon = cloudStatus?.kind === 'conflict'
      ? html`<span class="warning" title=${cloudStatus.message}>${icons.alert}</span>`
      : cloudStatus?.kind === 'synced'
        ? html`<span class="success" title=${cloudStatus.message}>${icons.cloud}</span>`
        : cloudStatus?.kind === 'error'
          ? html`<span class="error" title=${cloudStatus.message}>${icons.cloudOff}</span>`
          : nothing;

    return html`<div class="project-entry">
      <button type="button" class="project-row" aria-current=${isCurrent} @click=${open}>
        <span class="project-name">${name}<span class="muted">${bpm} BPM · ${key}</span></span>
        <span class="project-meta muted">${cloudIcon}${time}</span>
      </button>
      <button type="button" class="project-delete" aria-label=${`Delete ${name}`} title=${`Delete ${name}`} @click=${remove}>
        ${icons.trash}
      </button>
    </div>`;
  };

  private renderLibrary = (projects: Projects) => {
    const query = this.query.trim().toLowerCase();
    const matches = projects.entries.filter((entry) => entry.file.name.toLowerCase().includes(query));
    const hasMatches = matches.length > 0;
    const entries = hasMatches ? matches.map((entry) => this.renderEntry(projects, entry)) : html`<p>No projects match.</p>`;
    const setQuery = (event: CustomEvent<{ value: string }>) => { this.query = event.detail.value; };
    const isSignedIn = this.cloud?.authState === 'signed-in';

    return html`<div class="projects-header">
      <z-tooltip content="Back to project menu" placement="bottom">
        <z-button is-icon size="xs" kind="ghost" aria-label="Back to project menu" @click=${this.hideLibrary}>${icons.back}</z-button>
      </z-tooltip><strong>Projects</strong>
    </div>
    <z-input class="project-search" aria-label="Search projects" type="search" size="sm"
      placeholder="Search projects" .value=${live(this.query)} @input=${setQuery}></z-input>
    <z-scroll-area class="project-list">${entries}</z-scroll-area>
    <p class="project-footer">${isSignedIn
      ? 'Projects sync to your Google account and stay saved in this browser.'
      : 'Projects are saved in this browser. Export one to back it up.'}</p>`;
  };

  private renderFolder = () => {
    const busy = this.folderBusy;
    const filename = this.replaceFile;
    return html`<div class="projects-header">
      <z-tooltip content="Back to project menu" placement="bottom">
        <z-button class="folder-back" is-icon size="xs" kind="ghost" aria-label="Back to project menu" @click=${this.hideFolder}>${icons.back}</z-button>
      </z-tooltip><strong>Local project folder</strong>
    </div>
    ${this.folder ? html`<p class="folder-caption" title=${this.folder.name}>${this.folder.name}</p>` : nothing}
    ${this.folderReady ? html`
      <button class="project-action" ?disabled=${busy || Boolean(filename)} type="button" @click=${() => this.saveToFolder()}>Save project here<span>.maddie</span></button>
      ${filename ? html`<div class="folder-replace">
        <p role="status">Replace ${filename}?</p>
        <button class="project-action" ?disabled=${busy} type="button" @click=${() => this.saveToFolder(true)}>Replace file</button>
        <button class="project-action" ?disabled=${busy} type="button" @click=${() => { this.replaceFile = undefined; }}>Cancel</button>
      </div>` : nothing}
      <z-separator></z-separator>
      <z-scroll-area class="folder-list" aria-label="Projects in folder">
        ${this.folderFiles.map((name) => html`<button class="project-row" ?disabled=${busy || Boolean(filename)} type="button" title=${name}
          @click=${() => this.openFromFolder(name)}><span class="project-name">${name}</span></button>`)}
        ${!this.folderFiles.length && !busy ? html`<p>No .maddie files in this folder.</p>` : nothing}
      </z-scroll-area>
    ` : this.folder ? html`
      <button class="project-action" ?disabled=${busy} type="button" @click=${this.allowFolder}>Allow folder access</button>
    ` : html`<p class="folder-caption">Choose or create a folder for your .maddie files.</p>`}
    ${busy ? html`<p class="folder-caption" role="status">Working…</p>` : nothing}
    <div class="folder-footer">
      <button class="project-action" ?disabled=${busy} type="button" @click=${this.chooseFolder}>${this.folder ? 'Change folder…' : 'Choose folder…'}</button>
      ${this.folder ? html`<button class="project-action" ?disabled=${busy} type="button" @click=${this.disconnectFolder}>Forget folder</button>` : nothing}
    </div>`;
  };

  private renderSaveStatus = (projects: Projects) => {
    if (projects.storageError) {
      return html`<span class="error" aria-hidden="true">!</span>Couldn't save — export to keep a copy`;
    }
    if (projects.isSaving) return html`Saving…`;

    const cloud = this.cloud;
    if (!cloud || cloud.authState === 'signed-out') {
      return html`<span class="success">${icons.check}</span>Saved in this browser`;
    }

    const status = cloud.getProjectSyncStatus(projects.activeId);
    switch (status.kind) {
      case 'synced':
        return html`<span class="success">${icons.check}</span>${status.message}`;
      case 'syncing':
        return html`<span class="muted">${icons.cloud}</span>${status.message}`;
      case 'conflict':
        return html`<span class="warning">${icons.alert}</span><span>${status.message}</span>
          <button type="button" class="status-link" @click=${() => { this.close(); this.conflictsDialogOpen = true; }}>Resolve…</button>`;
      case 'session-expired':
        return html`<span class="warning">${icons.alert}</span><span>Session expired</span>
          <button type="button" class="status-link" @click=${() => cloud.signIn()}>Sign in</button>`;
      case 'error':
        return html`<span class="error">${icons.cloudOff}</span><span>${status.message}</span>
          <button type="button" class="status-link" @click=${() => void cloud.retryFailed()}>Retry</button>`;
      case 'local-only':
        return html`<span>${icons.cloudOff}</span><span>${status.message}</span>
          <button type="button" class="status-link" ?disabled=${cloud.isBusy}
            @click=${() => void this.handleUploadOne(projects.activeId, projects.current.name)}>Upload</button>`;
    }
  };

  /**
   * A small, always-visible note by the project name that says whether the work is saved,
   * so nobody has to open the menu to find out. The menu's status line has the details.
   */
  private renderSaveNote = (projects: Projects) => {
    const status = this.visibleSaveStatus(projects.saveStatus);
    const savedAt = projects.savedAt;
    const time = savedAt ? new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(savedAt)) : '';
    const cloud = this.cloud;
    const isSignedIn = cloud?.authState === 'signed-in';
    const where = isSignedIn ? 'in this browser and synced to your Google account' : 'in this browser';
    const detail = status === 'error'
      ? "Couldn't save in this browser. Export a .maddie file to keep a copy."
      : status === 'saving'
        ? 'Saving in this browser…'
        : `Saved ${where}${time ? ' at ' + time : ''}`;
    const label = status === 'error' ? 'Not saved' : status === 'saving' ? 'Saving…' : 'Saved';
    return html`<span class="save-note" data-status=${status} role="status" title=${detail} aria-label=${detail}>
      ${status === 'saved' ? icons.check : status === 'error' ? icons.alert : nothing}<span class="save-note-text">${label}</span>
    </span>`;
  };

  /** Most saves finish at once. Show "Saving…" only for one that takes a moment, so the note doesn't flicker. */
  private visibleSaveStatus(status: Projects['saveStatus']): Projects['saveStatus'] {
    if (status !== 'saving') {
      this.savingSince = null;
      clearTimeout(this.savingCheck);
      return status;
    }
    const now = Date.now();
    this.savingSince ??= now;
    const waited = now - this.savingSince;
    if (waited >= SAVING_NOTE_DELAY_MS) return 'saving';
    clearTimeout(this.savingCheck);
    this.savingCheck = setTimeout(() => this.requestUpdate(), SAVING_NOTE_DELAY_MS - waited);
    return 'saved';
  }

  private renderAttentionBanner = () => {
    const cloud = this.cloud;
    if (!cloud) return nothing;
    const conflictCount = cloud.conflicts.length;
    if (conflictCount > 0) {
      return html`<div class="sync-banner is-conflict" role="status">
        <div class="sync-banner-text">
          <span class="warning">${icons.alert}</span>
          <span>${conflictCount} project conflict${conflictCount === 1 ? '' : 's'} need attention.</span>
        </div>
        <div class="sync-banner-actions">
          <z-button size="xs" kind="solid" tone="primary" @click=${() => { this.close(); this.conflictsDialogOpen = true; }}>
            Resolve conflict${conflictCount === 1 ? '' : 's'}…
          </z-button>
        </div>
      </div>`;
    }

    const uploadCount = cloud.pendingUploads.length;
    if (uploadCount > 0) {
      return html`<div class="sync-banner" role="status">
        <div class="sync-banner-text">
          <span>${icons.cloud}</span>
          <span>${uploadCount} local project${uploadCount === 1 ? '' : 's'} ready to upload.</span>
        </div>
        <div class="sync-banner-actions">
          <z-button size="xs" kind="solid" tone="primary" @click=${() => { this.close(); this.uploadsDialogOpen = true; }}>
            Review uploads…
          </z-button>
        </div>
      </div>`;
    }

    return nothing;
  };

  private renderAccountSection = () => {
    const cloud = this.cloud;
    if (!cloud) return nothing;

    if (cloud.authState === 'signed-out' || cloud.authState === 'session-expired') {
      const isExpired = cloud.authState === 'session-expired';
      return html`<z-separator></z-separator>
        <div class="account-section">
          <button class="project-action" type="button" @click=${() => { this.close(); cloud.signIn(); }}>
            <span class="signin-label">${icons.cloud} Sign in with Google</span>
          </button>
          <p class="account-caption">${isExpired
            ? 'Your session expired. Sign in again to resume cloud sync.'
            : 'Sync projects across browsers and computers.'}</p>
        </div>`;
    }

    const user = cloud.user;
    const displayName = user?.name || user?.email || (cloud.authState === 'connecting' ? 'Connecting…' : 'Google account');
    const secondary = user?.name && user?.email ? user.email : '';
    const showImg = Boolean(user?.picture && !this.avatarBroken);

    return html`<z-separator></z-separator>
      <div class="account-section">
        <div class="account-row">
          ${showImg
            ? html`<img class="account-avatar" src=${user!.picture!} alt="" referrerpolicy="no-referrer"
                @error=${() => { this.avatarBroken = true; }} />`
            : html`<span class="account-avatar" aria-hidden="true">${userInitials(user?.name ?? null, user?.email ?? null)}</span>`}
          <div class="account-info">
            <span class="account-name" title=${displayName}>${displayName}</span>
            ${secondary ? html`<span class="account-email" title=${secondary}>${secondary}</span>` : nothing}
          </div>
          <div class="account-actions">
            <z-tooltip content="Sync now" placement="top">
              <z-button is-icon size="xs" kind="ghost" aria-label="Sync now" ?is-disabled=${cloud.isBusy}
                @click=${() => void cloud.syncNow()}>${icons.refresh}</z-button>
            </z-tooltip>
          </div>
        </div>
        <button class="project-action" type="button" @click=${() => { this.close(); cloud.signOut(); showEditorToast('Signed out — projects remain saved in this browser'); }}>
          <span class="signin-label">${icons.logOut} Sign out</span>
        </button>
      </div>`;
  };

  private renderLiveLink = () => {
    const link = this.liveLink;
    if (!link) return nothing;
    const status = link.status;
    const toggle = () => link.setEnabled(!link.isEnabled);
    return html`<button class="project-action live-link" type="button" role="switch" aria-checked=${link.isEnabled ? 'true' : 'false'}
      title="Lets an AI app like Claude edit this song through Maddie's MCP server" @click=${toggle}>
      Live link to AI<span class="live-status ${status}">${LIVE_LINK_LABELS[status]}</span>
    </button>
    ${status === 'searching' ? html`<p class="live-hint">Looking for Maddie's MCP server on this computer. It runs when your AI app starts it.</p>` : nothing}
    ${status === 'elsewhere' ? html`<p class="live-hint">Another Maddie tab has the link. Click to bring it here.</p>` : nothing}`;
  };

  private renderMain = (projects: Projects, ed: Editor) => {
    const name = this.draft ?? projects.current.name;
    const setDraft = (event: CustomEvent<{ value: string }>) => { this.draft = event.detail.value; };
    const action = (run: () => void) => () => {
      this.commit();
      this.close();
      run();
    };
    const newProject = action(() => projects.newProject());
    const importProject = action(this.pickProject);
    const importMidi = action(() => pickMidiFile(ed, this));
    const exportProject = action(() => {
      void downloadProject(projects.snapshot()).then(
        (result) => {
          const message = describeSaveResult(result);
          if (message) showEditorToast(message);
        },
        () => showEditorToast("Couldn't export the project."),
      );
    });
    const exportMidi = action(() => { void requestMidiExport(ed.doc, exportFilename(ed.doc), this, { defaultSoundId: OutputRouter.for(ed).source }, true); });

    return html`<div class="name-field">
      <z-input size="sm" aria-label="Project name" .value=${live(name)} @input=${setDraft}
        @keydown=${this.handleNameKey} @focusout=${this.commit}></z-input>
      <p role="status" class="save-status">${this.renderSaveStatus(projects)}</p>
    </div>
    ${this.renderAttentionBanner()}
    <z-separator></z-separator>
    <button class="project-action" type="button" @click=${newProject}>New project</button>
    <button class="project-action open-project" type="button" @click=${this.showLibrary}>Open project…<span aria-hidden="true">›</span></button>
    ${projectFolderPicker() ? html`<button class="project-action open-folder" type="button" @click=${this.showFolder}>Local project folder…<span aria-hidden="true">›</span></button>` : nothing}
    ${this.renderLiveLink()}
    <z-separator></z-separator>
    <button class="project-action" type="button" @click=${importProject}>Import project…<span>.maddie</span></button>
    <button class="project-action" type="button" @click=${importMidi}>Import MIDI…<span>.mid</span></button>
    <z-separator></z-separator>
    <button class="project-action" type="button" @click=${exportProject}>Export project…<span>.maddie</span></button>
    <button class="project-action" type="button" @click=${exportMidi}>Export MIDI…<span>.mid</span></button>
    <z-separator></z-separator>
    <button class="project-action danger" type="button" @click=${() => this.requestDelete(projects.activeId, projects.current.name)}>
      Delete project…
    </button>
    ${this.renderAccountSection()}`;
  };

  private renderDeleteDialog = () => {
    const target = this.deleteTarget;
    if (!target) return nothing;
    const description = target.isCloud
      ? `This permanently deletes "${target.name}" from this browser and from your Google cloud account. This cannot be undone.`
      : `This permanently deletes "${target.name}" from this browser. This cannot be undone.`;

    return html`<z-alert-dialog
      .isOpen=${true}
      heading="Delete project?"
      description=${description}
      confirmLabel="Delete"
      cancelLabel="Cancel"
      tone="danger"
      @confirm=${this.confirmDelete}
      @cancel=${this.cancelDelete}
    ></z-alert-dialog>`;
  };

  private renderUploadsDialog = () => {
    const cloud = this.cloud;
    if (!cloud || !this.uploadsDialogOpen) return nothing;
    const items = cloud.pendingUploads;
    if (!items.length) return nothing;
    const busy = cloud.isBusy;

    return html`<z-dialog
      .isOpen=${true}
      heading="Upload local projects to cloud?"
      description="These projects are currently saved only in this browser. Upload them to sync across devices, or keep them local."
      @close=${() => { this.uploadsDialogOpen = false; }}
    >
      <div class="dialog-list">
        ${items.map((item) => html`<div class="dialog-item">
          <div class="dialog-item-row">
            <span class="dialog-item-title" title=${item.name}>${item.name}</span>
            <z-button size="xs" kind="outline" ?is-disabled=${busy}
              @click=${() => void this.handleUploadOne(item.localId, item.name)}>Upload</z-button>
          </div>
        </div>`)}
      </div>
      <div slot="footer" class="dialog-footer">
        <z-button size="sm" kind="outline" ?is-disabled=${busy}
          @click=${() => { cloud.dismissLocalUploads(); this.uploadsDialogOpen = false; }}>
          Keep in this browser
        </z-button>
        <z-button size="sm" kind="solid" tone="primary" ?is-disabled=${busy}
          @click=${() => void this.handleUploadAll()}>
          Upload all (${items.length})
        </z-button>
      </div>
    </z-dialog>`;
  };

  private renderConflictsDialog = (projects: Projects) => {
    const cloud = this.cloud;
    if (!cloud || !this.conflictsDialogOpen) return nothing;
    const conflicts = cloud.conflicts;
    if (!conflicts.length) return nothing;
    const busy = cloud.isBusy;
    const existingNames = projects.entries.map((entry) => entry.file.name);

    return html`<z-dialog
      .isOpen=${true}
      heading=${`Resolve sync conflict${conflicts.length === 1 ? '' : 's'}`}
      description="Both this browser and your cloud account have different versions. Choose what to keep — nothing is overwritten without your confirmation."
      @close=${() => { this.conflictsDialogOpen = false; }}
    >
      <div class="dialog-list">
        ${conflicts.map((conflict) => {
          const copyName = uniqueProjectName(conflict.localFile.name, [...existingNames, conflict.serverMeta.name]);
          const reason = conflict.reason === 'revision-conflict'
            ? 'Changed on another device while you edited here.'
            : 'A project with the same name exists in both places with different content.';
          return html`<div class="dialog-item">
            <span class="dialog-item-title" title=${conflict.localFile.name}>${conflict.localFile.name}</span>
            <p class="dialog-item-meta">${reason}</p>
            <p class="dialog-item-meta">Cloud updated: ${formatCloudDate(conflict.serverMeta.updatedAt)} (rev ${conflict.serverMeta.revision})</p>
            <div class="dialog-choices">
              <z-button size="xs" kind="solid" tone="primary" ?is-disabled=${busy}
                @click=${() => void this.handleResolveConflict(conflict, 'keep-mine')}>
                Keep mine
              </z-button>
              <z-button size="xs" kind="outline" ?is-disabled=${busy}
                @click=${() => void this.handleResolveConflict(conflict, 'load-cloud')}>
                Load cloud version
              </z-button>
              <z-button size="xs" kind="outline" ?is-disabled=${busy}
                @click=${() => void this.handleResolveConflict(conflict, 'save-copy')}>
                Save mine as "${copyName}"
              </z-button>
            </div>
          </div>`;
        })}
      </div>
      <div slot="footer" class="dialog-footer">
        ${conflicts.length > 1 ? html`
          <z-button size="sm" kind="outline" ?is-disabled=${busy}
            @click=${() => void this.handleResolveAllConflicts('keep-mine')}>Keep all mine</z-button>
          <z-button size="sm" kind="outline" ?is-disabled=${busy}
            @click=${() => void this.handleResolveAllConflicts('load-cloud')}>Load all cloud</z-button>
          <z-button size="sm" kind="outline" ?is-disabled=${busy}
            @click=${() => void this.handleResolveAllConflicts('save-copy')}>Save all as copies</z-button>
        ` : nothing}
        <z-button size="sm" kind="ghost" ?is-disabled=${busy}
          @click=${() => { this.conflictsDialogOpen = false; }}>Later</z-button>
      </div>
    </z-dialog>`;
  };

  protected render = () => {
    const projects = this.projects;
    const ed = this.editor;
    if (!projects || !ed) return nothing;
    const name = this.draft ?? projects.current.name;
    const panel = this.screen === 'folder' ? this.renderFolder() :
      this.screen === 'library' ? this.renderLibrary(projects) : this.renderMain(projects, ed);

    const cloud = this.cloud;
    const triggerDot = !cloud
      ? nothing
      : cloud.conflicts.length > 0 || cloud.authState === 'session-expired'
        ? html`<span class="trigger-dot warning" aria-hidden="true"></span>`
        : cloud.syncError
          ? html`<span class="trigger-dot danger" aria-hidden="true"></span>`
          : cloud.pendingUploads.length > 0
            ? html`<span class="trigger-dot" aria-hidden="true"></span>`
            : nothing;

    return html`<z-popover ${ref(allowClicksThroughClosingPopover)} placement="bottom-start" offset="6" aria-label="Project" @toggle=${this.toggle}>
      <z-button slot="trigger" kind="ghost" size="md" title=${name}>
        <span class="mark" aria-hidden="true"></span><span class="name">${name}</span>${triggerDot}${icons.chevron}
      </z-button>
      <div class="panel">${panel}</div>
    </z-popover>
    ${this.renderSaveNote(projects)}
    ${this.renderDeleteDialog()}
    ${this.renderUploadsDialog()}
    ${this.renderConflictsDialog(projects)}`;
  };
}
