import type { Editor } from '../core';
import { checkProjectFile, readProject, type MaddieProject } from './project-file';

/**
 * The live link to Maddie's MCP server (mcp/ in this repo). The server runs on the person's own
 * computer, next to their AI app, and listens on 127.0.0.1. When the link is on, this tab connects
 * to it, and the AI can read the open song and change it. Each change is one undo step.
 * The messages are described in mcp/src/live.ts.
 */
export const LIVE_LINK_URL = 'ws://127.0.0.1:4747';
export const LIVE_LINK_STORAGE_KEY = 'maddie.liveLink.v1';
const PROTOCOL = 1;
/** Close code the server sends when a newer tab took the link. */
const REPLACED_CODE = 4001;
const RETRY_MS = [1000, 2000, 4000, 8000];

/**
 * - `off`: the person hasn't turned it on.
 * - `searching`: on, but no server answered yet (it starts with the AI app). Keeps trying.
 * - `linked`: the AI can see and edit the open song.
 * - `elsewhere`: another Maddie tab took the link. Turning it on again here takes it back.
 */
export type LiveLinkStatusT = 'off' | 'searching' | 'linked' | 'elsewhere';

export interface LiveSocketT {
  readyState: number;
  send(text: string): void;
  close(): void;
  onopen: (() => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
}

/** The parts of the project library the link uses. */
export interface LiveProjectsT {
  readonly current: { name: string };
  snapshot(): MaddieProject;
  save(name: string): void;
}

export interface LiveLinkOptionsT {
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  url?: string;
  createSocket?: (url: string) => LiveSocketT;
  /** Tell the person what happened (a toast in the app). */
  notify?: (message: string) => void;
}

export class LiveLink {
  private socket: LiveSocketT | null = null;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private listeners = new Set<() => void>();
  private revision = 0;
  private _status: LiveLinkStatusT = 'off';
  private readonly url: string;
  private readonly createSocket: (url: string) => LiveSocketT;
  private readonly notify: (message: string) => void;

  constructor(private readonly editor: Editor, private readonly projects: LiveProjectsT, private readonly options: LiveLinkOptionsT = {}) {
    this.url = options.url ?? LIVE_LINK_URL;
    this.createSocket = options.createSocket ?? ((url) => new WebSocket(url) as unknown as LiveSocketT);
    this.notify = options.notify ?? (() => {});
    // Any change, from the person or the AI, makes a new revision. An AI edit based on an older one is refused.
    editor.on('change', () => this.revision++);
    if (this.readSetting()) this.start();
  }

  get status() { return this._status; }
  get isEnabled() { return this._status !== 'off'; }

  onChange(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  setEnabled(isEnabled: boolean) {
    this.writeSetting(isEnabled);
    if (isEnabled) this.start();
    else this.stop();
  }

  private start() {
    this.stop(false);
    this.attempts = 0;
    this.setStatus('searching');
    this.connect();
  }

  private stop(isOff = true) {
    clearTimeout(this.retryTimer);
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onclose = null;
      socket.onmessage = null;
      socket.close();
    }
    if (isOff) this.setStatus('off');
  }

  private connect() {
    let socket: LiveSocketT;
    try {
      socket = this.createSocket(this.url);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      this.attempts = 0;
      socket.send(JSON.stringify({ type: 'hello', app: 'maddie', protocol: PROTOCOL }));
      this.setStatus('linked');
      this.notify('Live link on: your AI can now edit this song');
    };
    socket.onmessage = (event) => {
      if (typeof event.data === 'string') this.receive(socket, event.data);
    };
    socket.onerror = () => {};
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      const wasLinked = this._status === 'linked';
      if (event.code === REPLACED_CODE) {
        this.setStatus('elsewhere');
        this.notify('Live link moved to another Maddie tab');
        return;
      }
      if (wasLinked) this.notify('Live link lost. Looking for the MCP server again…');
      this.setStatus('searching');
      this.scheduleRetry();
    };
  }

  private scheduleRetry() {
    clearTimeout(this.retryTimer);
    const wait = RETRY_MS[Math.min(this.attempts, RETRY_MS.length - 1)];
    this.attempts++;
    this.retryTimer = setTimeout(() => {
      if (this._status === 'searching') this.connect();
    }, wait);
  }

  private receive(socket: LiveSocketT, text: string) {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    const id = message.id;
    if (typeof id !== 'number') return;
    const reply = (body: Record<string, unknown>) => socket.send(JSON.stringify({ id, ...body }));
    if (message.type === 'get') {
      reply({ type: 'song', revision: this.revision, project: this.projects.snapshot() });
      return;
    }
    if (message.type === 'apply') {
      if (message.revision !== this.revision) {
        reply({ type: 'error', code: 'changed', message: 'The song changed in Maddie.' });
        return;
      }
      const label = typeof message.label === 'string' && message.label.trim() ? message.label.trim() : 'Edit song';
      try {
        this.apply(message.project, label);
      } catch (error) {
        reply({ type: 'error', code: 'invalid', message: (error as Error).message });
        return;
      }
      reply({ type: 'applied', revision: this.revision });
      return;
    }
    reply({ type: 'error', code: 'unknown', message: `This version of Maddie doesn't know "${String(message.type)}". Reload Maddie to update it.` });
  }

  private apply(input: unknown, label: string) {
    const { name, doc } = (input ?? {}) as Partial<MaddieProject>;
    // Checked the way an outside file is, so a bad edit is refused whole and the song stays as it was.
    const checked = checkProjectFile(readProject({ format: 'maddie', version: 1, name, doc }));
    this.editor.commands.replaceSong(checked.doc, `AI: ${label}`);
    if (checked.name !== this.projects.current.name) this.projects.save(checked.name);
    this.notify(`AI: ${label}. Undo takes it back.`);
  }

  private setStatus(status: LiveLinkStatusT) {
    if (this._status === status) return;
    this._status = status;
    for (const listener of this.listeners) listener();
  }

  private readSetting() {
    try {
      return this.options.storage?.getItem(LIVE_LINK_STORAGE_KEY) === 'on';
    } catch {
      return false;
    }
  }

  private writeSetting(isEnabled: boolean) {
    try {
      this.options.storage?.setItem(LIVE_LINK_STORAGE_KEY, isEnabled ? 'on' : 'off');
    } catch {}
  }
}
