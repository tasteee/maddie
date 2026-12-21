import type { MaddieProject } from './project-file';

export const DEFAULT_MADDIE_API_URL = 'https://maddie-api.grayrockie.workers.dev';
export const SESSION_STORAGE_KEY = 'maddie.session.v1';

export type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface CloudUser {
  id: string;
  email: string | null;
  name: string | null;
  picture: string | null;
}

export interface CloudProjectMeta {
  id: string;
  name: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface CloudProjectFull extends CloudProjectMeta {
  data: MaddieProject;
}

export interface PutProjectInput {
  name: string;
  data: MaddieProject;
  baseRevision?: number;
}

export interface RequestOptions {
  keepalive?: boolean;
  signal?: AbortSignal;
}

export class CloudAuthError extends Error {
  readonly status = 401;
  constructor(message = 'Session expired. Sign in again to resume cloud sync.') {
    super(message);
    this.name = 'CloudAuthError';
  }
}

export class CloudConflictError extends Error {
  readonly status = 409;
  readonly serverProject: CloudProjectMeta;

  constructor(message: string, serverProject: CloudProjectMeta) {
    super(message);
    this.name = 'CloudConflictError';
    this.serverProject = serverProject;
  }
}

export class CloudApiError extends Error {
  readonly status?: number;
  readonly isNetworkError: boolean;

  constructor(message: string, options?: { status?: number; isNetworkError?: boolean }) {
    super(message);
    this.name = 'CloudApiError';
    this.status = options?.status;
    this.isNetworkError = options?.isNetworkError ?? false;
  }
}

export function getApiBaseUrl(override?: string): string {
  const configured = override ?? (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env?.VITE_MADDIE_API_URL;
  const raw = typeof configured === 'string' && configured.trim() ? configured.trim() : DEFAULT_MADDIE_API_URL;
  return raw.replace(/\/+$/, '');
}

export function getSignInUrl(apiBaseUrl: string, returnTo: string): string {
  const base = apiBaseUrl.replace(/\/+$/, '');
  return `${base}/auth/google?return_to=${encodeURIComponent(returnTo)}`;
}

interface HashWindowLike {
  location: Pick<Location, 'hash' | 'pathname' | 'search' | 'origin'>;
  history: Pick<History, 'replaceState'>;
}

/**
 * Reads `#session=<token>` from the URL fragment once, stores it in `maddie.session.v1`,
 * and strips the fragment via `history.replaceState`. Returns the token if captured.
 */
export function captureSessionFromHash(
  storage: KeyValueStorage | null,
  win: HashWindowLike | undefined = typeof window !== 'undefined' ? window : undefined,
): string | null {
  if (!win) return null;
  const hash = win.location.hash;
  if (!hash || hash.length < 2) return null;

  const params = new URLSearchParams(hash.slice(1));
  const token = params.get('session')?.trim();
  if (!token) return null;

  try {
    storage?.setItem(SESSION_STORAGE_KEY, token);
  } catch {
    // Storage may be blocked; still clear the token from the URL bar.
  }

  params.delete('session');
  const remaining = params.toString();
  const nextUrl = `${win.location.pathname}${win.location.search}${remaining ? `#${remaining}` : ''}`;
  try {
    win.history.replaceState(null, '', nextUrl);
  } catch {
    // Ignore history restrictions in sandboxed iframes.
  }

  return token;
}

export interface MaddieCloudClientOptions {
  apiBaseUrl?: string;
  storage?: KeyValueStorage | null;
  fetchImpl?: typeof fetch;
  onUnauthorized?: () => void;
  navigate?: (url: string) => void;
  getReturnTo?: () => string;
}

export class MaddieCloudClient {
  readonly apiBaseUrl: string;
  private readonly storage: KeyValueStorage | null;
  private readonly fetchImpl: typeof fetch;
  private readonly onUnauthorizedCallback?: () => void;
  private readonly navigateImpl?: (url: string) => void;
  private readonly getReturnToImpl?: () => string;
  private memoryToken: string | null = null;

  constructor(options: MaddieCloudClientOptions = {}) {
    this.apiBaseUrl = getApiBaseUrl(options.apiBaseUrl);
    this.storage = options.storage !== undefined ? options.storage : safeLocalStorage();
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.onUnauthorizedCallback = options.onUnauthorized;
    this.navigateImpl = options.navigate;
    this.getReturnToImpl = options.getReturnTo;
  }

  captureSession(win?: HashWindowLike): string | null {
    const token = captureSessionFromHash(this.storage, win);
    if (token) this.memoryToken = token;
    return token;
  }

  getSession(): string | null {
    try {
      const stored = this.storage?.getItem(SESSION_STORAGE_KEY);
      if (stored && stored.trim()) {
        this.memoryToken = stored.trim();
        return this.memoryToken;
      }
      if (this.storage) {
        this.memoryToken = null;
        return null;
      }
    } catch {
      // Fall back to in-memory token if storage fails.
    }
    return this.memoryToken;
  }

  setSession(token: string | null): void {
    const clean = token?.trim() || null;
    this.memoryToken = clean;
    try {
      if (clean) this.storage?.setItem(SESSION_STORAGE_KEY, clean);
      else this.storage?.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // Ignore storage errors; memoryToken remains updated.
    }
  }

  isSignedIn(): boolean {
    return this.getSession() !== null;
  }

  signIn(): void {
    const returnTo = this.getReturnToImpl
      ? this.getReturnToImpl()
      : `${window.location.origin}${window.location.pathname}`;
    const url = getSignInUrl(this.apiBaseUrl, returnTo);
    if (this.navigateImpl) this.navigateImpl(url);
    else window.location.assign(url);
  }

  signOut(): void {
    this.setSession(null);
  }

  async getHealth(): Promise<{ ok: boolean; service: string }> {
    return this.request<{ ok: boolean; service: string }>('/health', { method: 'GET' }, false);
  }

  async getMe(): Promise<CloudUser> {
    return this.request<CloudUser>('/me', { method: 'GET' }, true);
  }

  async listProjects(): Promise<CloudProjectMeta[]> {
    const res = await this.request<{ projects: CloudProjectMeta[] }>('/projects', { method: 'GET' }, true);
    return Array.isArray(res.projects) ? res.projects : [];
  }

  async getProject(id: string): Promise<CloudProjectFull> {
    const res = await this.request<{ project: CloudProjectFull }>(
      `/projects/${encodeURIComponent(id)}`,
      { method: 'GET' },
      true,
    );
    return res.project;
  }

  async putProject(id: string, input: PutProjectInput, options?: RequestOptions): Promise<CloudProjectMeta> {
    const payload: Record<string, unknown> = {
      name: input.name,
      data: input.data,
    };
    if (typeof input.baseRevision === 'number') {
      payload.baseRevision = input.baseRevision;
    }
    const body = JSON.stringify(payload);
    // Keepalive requests are capped at ~64 KB in browsers.
    const useKeepalive = Boolean(options?.keepalive) && body.length <= 60_000;
    const res = await this.request<{ ok: true; project: CloudProjectMeta }>(
      `/projects/${encodeURIComponent(id)}`,
      {
        method: 'PUT',
        body,
        keepalive: useKeepalive,
        signal: options?.signal,
      },
      true,
    );
    return res.project;
  }

  async renameProject(id: string, name: string): Promise<CloudProjectMeta> {
    const res = await this.request<{ ok: true; project: CloudProjectMeta }>(
      `/projects/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ name }),
      },
      true,
    );
    return res.project;
  }

  async deleteProject(id: string): Promise<void> {
    await this.request<{ ok: true }>(
      `/projects/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
      true,
    );
  }

  private async request<T>(path: string, init: RequestInit, requireAuth: boolean): Promise<T> {
    const headers: Record<string, string> = {};
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (requireAuth) {
      const token = this.getSession();
      if (!token) {
        this.onUnauthorizedCallback?.();
        throw new CloudAuthError('Not signed in.');
      }
      headers['Authorization'] = `Bearer ${token}`;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.apiBaseUrl}${path}`, {
        ...init,
        headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
      });
    } catch (error) {
      throw new CloudApiError(
        error instanceof Error ? error.message : 'Network error communicating with Maddie Cloud.',
        { isNetworkError: true },
      );
    }

    let parsed: Record<string, unknown> | null = null;
    try {
      const text = await response.text();
      if (text) parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }

    if (response.status === 401) {
      this.setSession(null);
      this.onUnauthorizedCallback?.();
      const message = typeof parsed?.error === 'string' ? parsed.error : 'Session expired. Sign in again.';
      throw new CloudAuthError(message);
    }

    if (response.status === 409) {
      const message = typeof parsed?.error === 'string' ? parsed.error : 'Project changed on another device.';
      const serverProject = parsed?.project as CloudProjectMeta | undefined;
      if (serverProject && typeof serverProject.id === 'string' && typeof serverProject.revision === 'number') {
        throw new CloudConflictError(message, serverProject);
      }
      throw new CloudApiError(message, { status: 409 });
    }

    if (!response.ok) {
      const message = typeof parsed?.error === 'string'
        ? parsed.error
        : `Cloud request failed (${response.status}).`;
      throw new CloudApiError(message, { status: response.status });
    }

    return parsed as T;
  }
}

function safeLocalStorage(): KeyValueStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}
