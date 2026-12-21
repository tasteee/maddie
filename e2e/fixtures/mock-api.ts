import type { Page, Route } from '@playwright/test';
import { createDoc } from '../../src/core';
import {
  DEFAULT_MADDIE_API_URL,
  type CloudProjectFull,
  type CloudProjectMeta,
  type CloudUser,
} from '../../src/app/maddie-cloud';
import type { MaddieProject } from '../../src/app/project-file';

export const DEFAULT_TEST_TOKEN = 'fake-token';

export const DEFAULT_TEST_USER: CloudUser = {
  id: 'google-sub-e2e-1',
  email: 'alex.keys@example.com',
  name: 'Alex Keys',
  picture: null,
};

export interface MockCloudProject extends CloudProjectFull {}

export interface MockApiRequest {
  method: string;
  path: string;
  url: string;
  auth: string | null;
  body: unknown;
  status: number;
  aborted?: boolean;
}

export interface SeedProjectOptions {
  id?: string;
  revision?: number;
  createdAt?: string;
  updatedAt?: string;
}

type RequestWaiter = {
  predicate: (req: MockApiRequest) => boolean;
  resolve: (req: MockApiRequest) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const BLOCKED_EXTERNAL_HOSTS = [
  'accounts.google.com',
  'oauth2.googleapis.com',
  'www.googleapis.com',
  'openidconnect.googleapis.com',
];

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function cleanProjectId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) ? id : null;
}

function cleanProjectName(value: unknown, fallback = 'Untitled project'): string {
  if (typeof value !== 'string') return fallback;
  const name = value.trim().slice(0, 200);
  return name || fallback;
}

function toMeta(row: MockCloudProject): CloudProjectMeta {
  return {
    id: row.id,
    name: row.name,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Builds a valid MaddieProject using the real `createDoc()` helper instead of
 * hand-rolling document JSON.
 */
export function makeProject(
  name: string,
  options: { pitches?: number[]; bpm?: number; updatedAt?: number } = {},
): MaddieProject {
  const doc = createDoc();
  if (options.bpm !== undefined) {
    doc.tempo = [{ tick: 0, bpm: options.bpm }];
  }
  const pitches = options.pitches ?? [];
  doc.tracks[0].notes = pitches.map((pitch, index) => ({
    id: `n-${index}`,
    pitch,
    start: index * 480,
    duration: 480,
    velocity: 0.8,
  }));
  return {
    format: 'maddie',
    version: 1,
    name,
    updatedAt: options.updatedAt ?? 1_766_300_000_000,
    doc,
  };
}

/**
 * Builds the exact localStorage payload for `maddie.projects.v1`.
 */
export function makeLocalShelf(
  projects: readonly { id: string; file: MaddieProject }[],
  activeId?: string,
): string {
  const resolvedActiveId = activeId ?? projects[0]?.id ?? '';
  return JSON.stringify({
    activeId: resolvedActiveId,
    projects: projects.map(({ id, file }) => ({ id, file })),
  });
}

/**
 * In-memory mock implementation of `worker/worker.js` for Playwright browser tests.
 * Intercepts every network request via `page.route` so no test can ever hit
 * `maddie-api.grayrockie.workers.dev` or Google OAuth.
 */
export class MockCloudApi {
  readonly apiOrigin: string;
  user: CloudUser;
  expectedToken: string;
  readonly store = new Map<string, MockCloudProject>();
  readonly requests: MockApiRequest[] = [];
  readonly escapedRequests: string[] = [];

  private abortMethods = new Set<string>();
  private forceUnauthorized = false;
  private waiters = new Set<RequestWaiter>();
  private seedCounter = 0;

  constructor(options?: { user?: CloudUser; token?: string; apiBaseUrl?: string }) {
    this.apiOrigin = new URL(options?.apiBaseUrl ?? DEFAULT_MADDIE_API_URL).origin;
    this.user = { ...(options?.user ?? DEFAULT_TEST_USER) };
    this.expectedToken = options?.token ?? DEFAULT_TEST_TOKEN;
  }

  seedProject(file: MaddieProject, options: SeedProjectOptions = {}): MockCloudProject {
    const id = options.id ?? `cloud-proj-${++this.seedCounter}`;
    const now = options.updatedAt ?? new Date(1_766_300_000_000 + this.seedCounter * 1_000).toISOString();
    const record: MockCloudProject = {
      id,
      name: cleanProjectName(file.name),
      revision: options.revision ?? 1,
      createdAt: options.createdAt ?? now,
      updatedAt: now,
      data: clone(file),
    };
    this.store.set(id, record);
    return clone(record);
  }

  /**
   * Simulates another device modifying a cloud project directly in D1:
   * mutates data, bumps revision, and advances updatedAt.
   */
  simulateRemoteEdit(
    id: string,
    mutate: (file: MaddieProject) => MaddieProject,
    options?: { name?: string },
  ): MockCloudProject {
    const existing = this.store.get(id);
    if (!existing) throw new Error(`MockCloudApi: cannot simulate remote edit for missing project "${id}"`);
    const nextData = mutate(clone(existing.data));
    const nextName = cleanProjectName(options?.name ?? nextData.name, existing.name);
    nextData.name = nextName;
    const updated: MockCloudProject = {
      ...existing,
      name: nextName,
      revision: existing.revision + 1,
      updatedAt: new Date(Math.max(Date.now(), Date.parse(existing.updatedAt) + 1_000)).toISOString(),
      data: nextData,
    };
    this.store.set(id, updated);
    return clone(updated);
  }

  getProject(id: string): MockCloudProject | undefined {
    const row = this.store.get(id);
    return row ? clone(row) : undefined;
  }

  findByName(name: string): MockCloudProject | undefined {
    const needle = name.trim();
    for (const row of this.store.values()) {
      if (row.name.trim() === needle) return clone(row);
    }
    return undefined;
  }

  listProjects(): MockCloudProject[] {
    return [...this.store.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((row) => clone(row));
  }

  setAbortMethods(methods: readonly string[]): void {
    this.abortMethods = new Set(methods.map((m) => m.toUpperCase()));
  }

  setForceUnauthorized(value: boolean): void {
    this.forceUnauthorized = value;
  }

  resetRequests(): void {
    this.requests.length = 0;
  }

  /**
   * Resolves with the next API request matching `predicate`.
   * Always call this BEFORE triggering the UI action that causes the request.
   */
  waitForNextRequest(
    predicate: (req: MockApiRequest) => boolean,
    timeoutMs = 15_000,
  ): Promise<MockApiRequest> {
    return new Promise<MockApiRequest>((resolve, reject) => {
      const waiter: RequestWaiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for matching mock API request.`));
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  async attach(page: Page): Promise<void> {
    await page.route('**/*', async (route) => {
      const request = route.request();
      const rawUrl = request.url();

      if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:')) {
        await route.continue();
        return;
      }

      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        await route.continue();
        return;
      }

      // Allow local Vite dev server requests.
      if (
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') &&
        parsed.port === '5173'
      ) {
        await route.continue();
        return;
      }

      // Handle mocked Maddie Cloud API requests.
      if (parsed.origin === this.apiOrigin) {
        await this.handleApiRoute(route, parsed);
        return;
      }

      // Fail any attempt to contact real Google OAuth or production Cloudflare Workers.
      if (
        BLOCKED_EXTERNAL_HOSTS.includes(parsed.hostname) ||
        parsed.hostname.endsWith('.workers.dev')
      ) {
        this.escapedRequests.push(`${request.method()} ${rawUrl}`);
        await route.abort('failed');
        return;
      }

      // Abort unrelated third-party requests (e.g., smplr audio sample CDNs) so tests
      // stay fast and deterministic without depending on external network access.
      await route.abort('blockedbyclient');
    });
  }

  private corsHeaders(route: Route): Record<string, string> {
    const origin = route.request().headers()['origin'] || 'http://localhost:5173';
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
  }

  private async respondJson(
    route: Route,
    body: unknown,
    status: number,
    recorded: Omit<MockApiRequest, 'status'>,
  ): Promise<void> {
    const entry: MockApiRequest = { ...recorded, status };
    this.recordRequest(entry);
    await route.fulfill({
      status,
      headers: {
        'Content-Type': 'application/json',
        ...this.corsHeaders(route),
      },
      body: JSON.stringify(body),
    });
  }

  private recordRequest(entry: MockApiRequest): void {
    this.requests.push(entry);
    for (const waiter of [...this.waiters]) {
      if (waiter.predicate(entry)) {
        clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
        waiter.resolve(entry);
      }
    }
  }

  private async handleApiRoute(route: Route, url: URL): Promise<void> {
    const request = route.request();
    const method = request.method().toUpperCase();
    const path = url.pathname;

    if (method === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: this.corsHeaders(route),
        body: '',
      });
      return;
    }

    // Never allow a test to trigger real Google OAuth redirects.
    if (path === '/auth/google' || path === '/auth/callback') {
      this.escapedRequests.push(`${method} ${url.toString()}`);
      await route.abort('failed');
      return;
    }

    const headers = request.headers();
    const auth = headers['authorization'] ?? null;
    const rawBody = request.postData();
    let parsedBody: unknown = undefined;
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = rawBody;
      }
    }

    const baseRecord: Omit<MockApiRequest, 'status'> = {
      method,
      path,
      url: url.toString(),
      auth,
      body: parsedBody,
    };

    if (this.abortMethods.has(method)) {
      this.recordRequest({ ...baseRecord, status: 0, aborted: true });
      await route.abort('failed');
      return;
    }

    if (path === '/health' && method === 'GET') {
      await this.respondJson(route, { ok: true, service: 'maddie-api' }, 200, baseRecord);
      return;
    }

    if (path === '/auth/logout' && method === 'POST') {
      await this.respondJson(route, { ok: true }, 200, baseRecord);
      return;
    }

    // Authenticated endpoints require Authorization: Bearer <expectedToken>.
    const expectedAuth = `Bearer ${this.expectedToken}`;
    if (this.forceUnauthorized || auth !== expectedAuth) {
      await this.respondJson(route, { error: 'Invalid session token' }, 401, baseRecord);
      return;
    }

    if (path === '/me' && method === 'GET') {
      await this.respondJson(route, clone(this.user), 200, baseRecord);
      return;
    }

    if (path === '/projects' && method === 'GET') {
      const projects = [...this.store.values()]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map(toMeta);
      await this.respondJson(route, { projects }, 200, baseRecord);
      return;
    }

    if (path === '/projects' && method === 'POST') {
      const body = parsedBody as Record<string, unknown> | undefined;
      if (!body || typeof body.data !== 'object' || body.data === null) {
        await this.respondJson(route, { error: 'Body must include data object' }, 400, baseRecord);
        return;
      }
      const id = cleanProjectId(body.id) ?? crypto.randomUUID();
      if (this.store.has(id)) {
        await this.respondJson(route, { error: 'Project already exists', id }, 409, baseRecord);
        return;
      }
      const now = new Date().toISOString();
      const name = cleanProjectName(body.name);
      const created: MockCloudProject = {
        id,
        name,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        data: clone(body.data as MaddieProject),
      };
      this.store.set(id, created);
      await this.respondJson(route, { ok: true, project: toMeta(created) }, 201, baseRecord);
      return;
    }

    const match = path.match(/^\/projects\/([^/]+)$/);
    if (match) {
      const id = cleanProjectId(decodeURIComponent(match[1]));
      if (!id) {
        await this.respondJson(route, { error: 'Invalid project id' }, 400, baseRecord);
        return;
      }

      if (method === 'GET') {
        const row = this.store.get(id);
        if (!row) {
          await this.respondJson(route, { error: 'Project not found' }, 404, baseRecord);
          return;
        }
        await this.respondJson(route, { project: clone(row) }, 200, baseRecord);
        return;
      }

      if (method === 'PUT') {
        const body = parsedBody as Record<string, unknown> | undefined;
        if (!body || typeof body.data !== 'object' || body.data === null) {
          await this.respondJson(route, { error: 'Body must include data object' }, 400, baseRecord);
          return;
        }
        const existing = this.store.get(id);
        const now = new Date().toISOString();
        const name = cleanProjectName(body.name, existing?.name ?? 'Untitled project');

        if (!existing) {
          const created: MockCloudProject = {
            id,
            name,
            revision: 1,
            createdAt: now,
            updatedAt: now,
            data: clone(body.data as MaddieProject),
          };
          this.store.set(id, created);
          await this.respondJson(route, { ok: true, project: toMeta(created) }, 201, baseRecord);
          return;
        }

        if (typeof body.baseRevision === 'number' && body.baseRevision !== existing.revision) {
          await this.respondJson(
            route,
            { error: 'Project changed on another device', project: toMeta(existing) },
            409,
            baseRecord,
          );
          return;
        }

        const updated: MockCloudProject = {
          ...existing,
          name,
          revision: existing.revision + 1,
          updatedAt: now,
          data: clone(body.data as MaddieProject),
        };
        this.store.set(id, updated);
        await this.respondJson(route, { ok: true, project: toMeta(updated) }, 200, baseRecord);
        return;
      }

      if (method === 'PATCH') {
        // Rename only: intentionally does not bump revision, matching worker/worker.js.
        const existing = this.store.get(id);
        if (!existing) {
          await this.respondJson(route, { error: 'Project not found' }, 404, baseRecord);
          return;
        }
        const body = parsedBody as Record<string, unknown> | undefined;
        const name = cleanProjectName(body?.name, existing.name);
        const updated: MockCloudProject = { ...existing, name };
        this.store.set(id, updated);
        await this.respondJson(route, { ok: true, project: toMeta(updated) }, 200, baseRecord);
        return;
      }

      if (method === 'DELETE') {
        this.store.delete(id);
        await this.respondJson(route, { ok: true }, 200, baseRecord);
        return;
      }
    }

    await this.respondJson(route, { error: 'Not found' }, 404, baseRecord);
  }
}
