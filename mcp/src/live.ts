import type { MaddieProject } from '../../src/app/project-file';
import type { MaddieDoc } from '../../src/core';

/**
 * The live link: the Maddie app in a browser connects to this server over a WebSocket on 127.0.0.1,
 * and the tools can then read and change the song open there (file "live").
 *
 * Messages are JSON. The server asks, the app answers with the same id:
 *   server → app  { type: 'hello', server: 'maddie-mcp', protocol: 1 }
 *   app → server  { type: 'hello', app: 'maddie', protocol: 1 }
 *   server → app  { id, type: 'get' }
 *   app → server  { id, type: 'song', revision, project }
 *   server → app  { id, type: 'apply', revision, label, project: { name, doc } }
 *   app → server  { id, type: 'applied', revision }  or  { id, type: 'error', code, message }
 * `revision` changes whenever the song changes in the app. An apply made from an older revision is
 * refused with code 'changed', so an edit the person made meanwhile is never overwritten.
 */
export const LIVE_PROTOCOL = 1;
export const LIVE_PORT = 4747;
/** The name tools take for the song open in the app. */
export const LIVE_FILE = 'live';

export interface LiveConnectionT {
  send(text: string): void;
  close(code?: number, reason?: string): void;
}

/** The app changed the song between our read and our write. The tool runs again on the new song. */
export class LiveConflictError extends Error {}
/** The app isn't linked, or stopped answering. */
export class LiveUnavailableError extends Error {}

type PendingT = { resolve: (message: Record<string, unknown>) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

/** Close code for a tab that another tab replaced. The app stops retrying when it sees it. */
export const REPLACED_CODE = 4001;

export class LiveLink {
  private connection: LiveConnectionT | null = null;
  private pending = new Map<number, PendingT>();
  private nextId = 1;
  private listeners = new Set<() => void>();

  constructor(private readonly timeoutMs = 8000, private readonly version = '') {}

  get isLinked() {
    return this.connection !== null;
  }

  onChange(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** A new app tab connected. The newest tab wins, so an old tab never answers for the one in use. */
  attach(connection: LiveConnectionT) {
    const previous = this.connection;
    this.connection = connection;
    if (previous) {
      this.failPending('Maddie was opened in another tab, so the live link moved there. Try again.');
      previous.close(REPLACED_CODE, 'Linked in another tab');
    }
    connection.send(JSON.stringify({ type: 'hello', server: 'maddie-mcp', protocol: LIVE_PROTOCOL, version: this.version }));
    this.emit();
  }

  detach(connection: LiveConnectionT) {
    if (this.connection !== connection) return;
    this.connection = null;
    this.failPending('The Maddie app closed the live link.');
    this.emit();
  }

  receive(connection: LiveConnectionT, text: string) {
    if (connection !== this.connection) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    const id = typeof message.id === 'number' ? message.id : undefined;
    const waiting = id === undefined ? undefined : this.pending.get(id);
    if (!waiting || id === undefined) return;
    this.pending.delete(id);
    clearTimeout(waiting.timer);
    waiting.resolve(message);
  }

  /** The song open in the app, and its revision. */
  async getSong(): Promise<{ project: MaddieProject; revision: number }> {
    const answer = await this.request({ type: 'get' });
    if (answer.type !== 'song' || typeof answer.revision !== 'number') throw new LiveUnavailableError('The Maddie app sent an answer this server doesn\'t understand. Reload Maddie to update it.');
    return { project: answer.project as MaddieProject, revision: answer.revision };
  }

  /** Put the changed song into the app as one undo step. */
  async applySong(project: { name: string; doc: MaddieDoc }, revision: number, label: string): Promise<number> {
    const answer = await this.request({ type: 'apply', revision, label, project });
    if (answer.type === 'applied' && typeof answer.revision === 'number') return answer.revision;
    if (answer.type === 'error' && answer.code === 'changed') throw new LiveConflictError('The song changed in Maddie while this edit was made.');
    const reason = typeof answer.message === 'string' ? answer.message : 'it gave no reason';
    throw new LiveUnavailableError(`Maddie didn't take the change: ${reason}`);
  }

  private request(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const connection = this.connection;
    if (!connection) return Promise.reject(new LiveUnavailableError(NOT_LINKED));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new LiveUnavailableError('The Maddie app didn\'t answer. Check that its tab is still open.'));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      connection.send(JSON.stringify({ id, ...body }));
    });
  }

  private failPending(message: string) {
    for (const [id, waiting] of this.pending) {
      clearTimeout(waiting.timer);
      waiting.reject(new LiveUnavailableError(message));
      this.pending.delete(id);
    }
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }
}

export const NOT_LINKED = 'Maddie isn\'t linked right now. In Maddie, open the Project menu and turn on "Live link to AI", with this MCP server running. Or work on a song file instead.';
