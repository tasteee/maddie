import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDoc, createEditor } from '../src/core';
import {
  CLOUD_DECLINED_STORAGE_KEY,
  CLOUD_INDEX_STORAGE_KEY,
  loadCloudIndex,
  loadDeclinedUploads,
  normalizeCloudProject,
  planReconciliation,
  uniqueProjectName,
  type CloudIndex,
} from '../src/app/cloud-reconcile';
import { CloudSync } from '../src/app/cloud-sync';
import {
  captureSessionFromHash,
  CloudAuthError,
  CloudConflictError,
  DEFAULT_MADDIE_API_URL,
  getApiBaseUrl,
  getSignInUrl,
  MaddieCloudClient,
  SESSION_STORAGE_KEY,
  type CloudProjectFull,
  type CloudProjectMeta,
  type CloudUser,
  type KeyValueStorage,
} from '../src/app/maddie-cloud';
import type { MaddieProject } from '../src/app/project-file';
import { isSameSong, mergeProjects, projectPrints } from '../src/app/project-merge';
import { PROJECT_STORAGE_KEY, Projects } from '../src/app/projects';

function memoryStorage(initial: Record<string, string> = {}): KeyValueStorage & { dump: () => Record<string, string> } {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: (key) => { map.delete(key); },
    dump: () => Object.fromEntries(map.entries()),
  };
}

function makeProject(name: string, pitches: number[] = [], updatedAt = 1_700_000_000_000): MaddieProject {
  const doc = createDoc();
  doc.tracks[0].notes = pitches.map((pitch, i) => ({
    id: `n-${i}`,
    pitch,
    start: i * 480,
    duration: 480,
    velocity: 0.8,
  }));
  return {
    format: 'maddie',
    version: 1,
    name,
    updatedAt,
    doc,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const TEST_USER: CloudUser = {
  id: 'google-sub-123',
  email: 'musician@example.com',
  name: 'Alex Keys',
  picture: 'https://example.com/avatar.png',
};

beforeEach(() => vi.stubGlobal('requestAnimationFrame', () => 1));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('MaddieCloudClient', () => {
  it('resolves API base URL and builds sign-in redirect URL', () => {
    expect(getApiBaseUrl()).toBe(DEFAULT_MADDIE_API_URL);
    expect(getApiBaseUrl('http://localhost:8787///')).toBe('http://localhost:8787');
    expect(getSignInUrl('https://maddie-api.grayrockie.workers.dev/', 'https://tasteee-maddie.pages.dev/'))
      .toBe('https://maddie-api.grayrockie.workers.dev/auth/google?return_to=https%3A%2F%2Ftasteee-maddie.pages.dev%2F');
  });

  it('captures #session=<token> from hash, stores it, and clears the fragment via replaceState', () => {
    const storage = memoryStorage();
    const replaceState = vi.fn();
    const fakeWindow = {
      location: {
        origin: 'https://tasteee-maddie.pages.dev',
        pathname: '/app',
        search: '?foo=1',
        hash: '#session=jwt.part2.sig%3D%3D&view=roll',
      },
      history: { replaceState },
    };

    const token = captureSessionFromHash(storage, fakeWindow);
    expect(token).toBe('jwt.part2.sig==');
    expect(storage.getItem(SESSION_STORAGE_KEY)).toBe('jwt.part2.sig==');
    expect(replaceState).toHaveBeenCalledWith(null, '', '/app?foo=1#view=roll');

    // Fragment with only session clears hash completely.
    const replaceState2 = vi.fn();
    const token2 = captureSessionFromHash(storage, {
      location: { origin: 'http://localhost:5173', pathname: '/', search: '', hash: '#session=abc123' },
      history: { replaceState: replaceState2 },
    });
    expect(token2).toBe('abc123');
    expect(replaceState2).toHaveBeenCalledWith(null, '', '/');
  });

  it('sends Authorization header and wraps /health, /me, and /projects CRUD endpoints', async () => {
    const storage = memoryStorage({ [SESSION_STORAGE_KEY]: 'tok-xyz' });
    const calls: { url: string; method: string; auth: string | null; body: unknown; keepalive?: boolean }[] = [];
    const proj = makeProject('Synth Lead', [60, 64, 67]);
    const meta: CloudProjectMeta = {
      id: 'uuid-1',
      name: 'Synth Lead',
      revision: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    };

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? 'GET',
        auth: headers.get('Authorization'),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        keepalive: init?.keepalive,
      });

      if (url.endsWith('/health')) return jsonResponse({ ok: true, service: 'maddie-api' });
      if (url.endsWith('/me')) return jsonResponse(TEST_USER);
      if (url.endsWith('/projects') && init?.method === 'GET') return jsonResponse({ projects: [meta] });
      if (url.endsWith('/projects/uuid-1') && init?.method === 'GET') return jsonResponse({ project: { ...meta, data: proj } });
      if (url.endsWith('/projects/uuid-1') && init?.method === 'PUT') return jsonResponse({ ok: true, project: { ...meta, revision: 3 } });
      if (url.endsWith('/projects/uuid-1') && init?.method === 'PATCH') return jsonResponse({ ok: true, project: { ...meta, name: 'Renamed' } });
      if (url.endsWith('/projects/uuid-1') && init?.method === 'DELETE') return jsonResponse({ ok: true });
      return jsonResponse({ error: 'Unexpected' }, 500);
    }) as unknown as typeof fetch;

    const client = new MaddieCloudClient({ apiBaseUrl: 'https://api.test', storage, fetchImpl });

    expect(await client.getHealth()).toEqual({ ok: true, service: 'maddie-api' });
    expect(await client.getMe()).toEqual(TEST_USER);
    expect(await client.listProjects()).toEqual([meta]);
    expect(await client.getProject('uuid-1')).toEqual({ ...meta, data: proj });
    expect(await client.putProject('uuid-1', { name: 'Synth Lead', data: proj, baseRevision: 2 }, { keepalive: true }))
      .toMatchObject({ id: 'uuid-1', revision: 3 });
    expect(await client.renameProject('uuid-1', 'Renamed')).toMatchObject({ name: 'Renamed', revision: 2 });
    await client.deleteProject('uuid-1');

    expect(calls[0]).toMatchObject({ url: 'https://api.test/health', auth: null });
    expect(calls[1]).toMatchObject({ url: 'https://api.test/me', auth: 'Bearer tok-xyz' });
    expect(calls[2]).toMatchObject({ url: 'https://api.test/projects', method: 'GET', auth: 'Bearer tok-xyz' });
    expect(calls[3]).toMatchObject({ url: 'https://api.test/projects/uuid-1', method: 'GET', auth: 'Bearer tok-xyz' });
    expect(calls[4]).toMatchObject({
      url: 'https://api.test/projects/uuid-1',
      method: 'PUT',
      auth: 'Bearer tok-xyz',
      keepalive: true,
      body: { name: 'Synth Lead', data: proj, baseRevision: 2 },
    });
    expect(calls[5]).toMatchObject({
      url: 'https://api.test/projects/uuid-1',
      method: 'PATCH',
      body: { name: 'Renamed' },
    });
    expect(calls[6]).toMatchObject({ url: 'https://api.test/projects/uuid-1', method: 'DELETE' });

    client.signOut();
    expect(storage.getItem(SESSION_STORAGE_KEY)).toBeNull();
    expect(client.isSignedIn()).toBe(false);
  });

  it('clears the stored session and throws CloudAuthError on 401 without touching other storage keys', async () => {
    const storage = memoryStorage({
      [SESSION_STORAGE_KEY]: 'expired-token',
      [PROJECT_STORAGE_KEY]: '{"keep":"me"}',
    });
    const onUnauthorized = vi.fn();
    const fetchImpl = vi.fn(async () => jsonResponse({ error: 'Invalid session token' }, 401)) as unknown as typeof fetch;

    const client = new MaddieCloudClient({ apiBaseUrl: 'https://api.test', storage, fetchImpl, onUnauthorized });
    await expect(client.getMe()).rejects.toBeInstanceOf(CloudAuthError);
    expect(storage.getItem(SESSION_STORAGE_KEY)).toBeNull();
    expect(storage.getItem(PROJECT_STORAGE_KEY)).toBe('{"keep":"me"}');
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('surfaces 409 responses as CloudConflictError with current server project metadata', async () => {
    const storage = memoryStorage({ [SESSION_STORAGE_KEY]: 'tok-1' });
    const serverProject: CloudProjectMeta = {
      id: 'uuid-9',
      name: 'Groove',
      revision: 5,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-05T12:00:00.000Z',
    };
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: 'Project changed on another device', project: serverProject }, 409),
    ) as unknown as typeof fetch;

    const client = new MaddieCloudClient({ apiBaseUrl: 'https://api.test', storage, fetchImpl });
    try {
      await client.putProject('uuid-9', { name: 'Groove', data: makeProject('Groove', [60]), baseRevision: 4 });
      expect.unreachable('Should have thrown CloudConflictError');
    } catch (error) {
      expect(error).toBeInstanceOf(CloudConflictError);
      const conflict = error as CloudConflictError;
      expect(conflict.status).toBe(409);
      expect(conflict.serverProject).toEqual(serverProject);
    }
  });
});

describe('Pure reconciliation logic', () => {
  it('generates unique project names', () => {
    expect(uniqueProjectName('Idea', ['Other'])).toBe('Idea');
    expect(uniqueProjectName('Idea', ['Idea'])).toBe('Idea (2)');
    expect(uniqueProjectName('Idea', ['idea', 'Idea (2)', 'Idea (3)'])).toBe('Idea (4)');
  });

  it('compares project content ignoring updatedAt timestamps and key order', () => {
    const a = makeProject('Song', [60, 64], 1000);
    const b = makeProject('Song', [60, 64], 9999);
    const c = makeProject('Song', [60, 65], 1000);
    expect(isSameSong(a, b)).toBe(true);
    expect(isSameSong(a, c)).toBe(false);
  });

  describe('merging two versions', () => {
    const base = makeProject('Song', [60], 1000);
    const later = (change: (file: MaddieProject) => void, updatedAt = 2000): MaddieProject => {
      const file = structuredClone({ ...base, updatedAt });
      change(file);
      return file;
    };
    const merge = (mine: MaddieProject, theirs: MaddieProject) => mergeProjects(mine, theirs, projectPrints(base));
    const louder = (file: MaddieProject) => {
      file.settings = { volume: { level: 0.3, muted: false }, soundId: 'gm-harp' };
      Object.assign(file.doc.tracks[0], { gain: 0.2, muted: true, route: { kind: 'sound', soundId: 'gm-cello' } });
    };
    const addNote = (pitch: number) => (file: MaddieProject) => {
      file.doc.tracks[0].notes.push({ id: 'new-' + pitch, pitch, start: 960, duration: 480, velocity: 0.8 });
    };

    it.each([
      ['notes', addNote(64), addNote(67)],
      ['velocity', (f: MaddieProject) => { f.doc.tracks[0].notes[0].velocity = 0.1; }, (f: MaddieProject) => { f.doc.tracks[0].notes[0].velocity = 0.9; }],
      ['track names', (f: MaddieProject) => { f.doc.tracks[0].name = 'Lead'; }, (f: MaddieProject) => { f.doc.tracks[0].name = 'Bass'; }],
      ['tracks', (f: MaddieProject) => { f.doc.tracks.push({ id: 'x', notes: [] }); }, (f: MaddieProject) => { f.doc.tracks.push({ id: 'y', notes: [] }); }],
      ['bpm', (f: MaddieProject) => { f.doc.tempo = [{ tick: 0, bpm: 90 }]; }, (f: MaddieProject) => { f.doc.tempo = [{ tick: 0, bpm: 140 }]; }],
      ['project name', (f: MaddieProject) => { f.name = 'Mine'; }, (f: MaddieProject) => { f.name = 'Theirs'; }],
    ])('conflicts when both changed the %s', (_, mine, theirs) => {
      expect(merge(later(mine), later(theirs))).toBeUndefined();
    });

    it('never conflicts over volume, instrument, key or marker: the newer one wins', () => {
      const mine = later((file) => { file.settings = { volume: { level: 0.9, muted: false }, soundId: 'piano', marker: 480 }; file.doc.key = { root: 2, scale: 'major' }; }, 2000);
      const theirs = later((file) => { louder(file); file.doc.key = { root: 5, scale: 'minor' }; }, 3000);
      const merged = merge(mine, theirs)!;
      expect(merged.settings).toMatchObject({ volume: { level: 0.3 }, soundId: 'gm-harp', marker: 480 });
      expect(merged.doc.tracks[0]).toMatchObject({ gain: 0.2, muted: true });
      expect(merged.doc.key).toEqual({ root: 5, scale: 'minor' });
      expect(merge(theirs, mine)!.settings).toMatchObject({ soundId: 'gm-harp' });
    });

    it('keeps new notes from one side and volume changes from the other', () => {
      for (const merged of [merge(later(louder), later(addNote(64))), merge(later(addNote(64)), later(louder))]) {
        expect(merged!.doc.tracks[0].notes.map((note) => note.pitch)).toEqual([60, 64]);
        expect(merged!.doc.tracks[0]).toMatchObject({ gain: 0.2, route: { soundId: 'gm-cello' } });
        expect(merged!.settings).toMatchObject({ volume: { level: 0.3 }, soundId: 'gm-harp' });
      }
    });

    it('combines a rename on one side with notes and sections from the other', () => {
      const merged = merge(later((file) => { file.name = 'Renamed'; }), later((file) => {
        addNote(64)(file);
        file.doc.sections = [{ id: 's', name: 'Verse', color: 'red', durationBars: 4 }];
      }))!;
      expect(merged.name).toBe('Renamed');
      expect(merged.doc.tracks[0].notes).toHaveLength(2);
      expect(merged.doc.sections).toHaveLength(1);
    });

    it('asks about different music when it does not know what was last synced, but not about volume', () => {
      expect(mergeProjects(base, later(addNote(64)), undefined)).toBeUndefined();
      expect(mergeProjects(base, later(louder), undefined)).toBeDefined();
    });
  });

  it('classifies cloud-only, local-only, identical same-name, and differing same-name projects', () => {
    const localOnlyFile = makeProject('Local Sketch', [60]);
    const sameIdenticalLocal = makeProject('Shared Same', [62, 66], 1000);
    const sameDiffLocal = makeProject('Beat', [36, 38], 1000);

    const cloudOnlyMeta: CloudProjectMeta = {
      id: 'cloud-only-id',
      name: 'From Laptop',
      revision: 1,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
    };
    const sameIdenticalMeta: CloudProjectMeta = {
      id: 'cloud-ident-id',
      name: 'Shared Same',
      revision: 2,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-03T00:00:00Z',
    };
    const sameDiffMeta: CloudProjectMeta = {
      id: 'cloud-diff-id',
      name: 'Beat',
      revision: 3,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-04T00:00:00Z',
    };

    const plan = planReconciliation(
      [
        { localId: 'loc-1', file: localOnlyFile },
        { localId: 'loc-2', file: sameIdenticalLocal },
        { localId: 'loc-3', file: sameDiffLocal },
      ],
      [cloudOnlyMeta, sameIdenticalMeta, sameDiffMeta],
      {},
      TEST_USER.id,
    );

    expect(plan.cloudOnly).toEqual([cloudOnlyMeta]);
    expect(plan.localOnly).toEqual([{ localId: 'loc-1', file: localOnlyFile }]);
    expect(plan.needsCompare.map((item) => item.localId)).toEqual(['loc-2', 'loc-3']);
  });

  it('handles indexed projects: pullUpdate, renameLocal, pushUpdate, deleteLocal, dirty-deleted, and dual-edit conflict', () => {
    const index: CloudIndex = {
      'id-pull': { id: 'c-pull', revision: 1, updatedAt: '2026-01-01T00:00:00Z', userId: TEST_USER.id },
      'id-rename': { id: 'c-rename', revision: 2, updatedAt: '2026-01-01T00:00:00Z', userId: TEST_USER.id },
      'id-push': { id: 'c-push', revision: 1, updatedAt: '2026-01-01T00:00:00Z', dirty: true, userId: TEST_USER.id },
      'id-del-clean': { id: 'c-del-clean', revision: 1, updatedAt: '2026-01-01T00:00:00Z', userId: TEST_USER.id },
      'id-del-dirty': { id: 'c-del-dirty', revision: 1, updatedAt: '2026-01-01T00:00:00Z', dirty: true, userId: TEST_USER.id },
      'id-dual': { id: 'c-dual', revision: 1, updatedAt: '2026-01-01T00:00:00Z', dirty: true, userId: TEST_USER.id },
      'id-other-user': { id: 'c-other', revision: 4, updatedAt: '2026-01-01T00:00:00Z', userId: 'another-google-sub' },
    };

    const plan = planReconciliation(
      [
        { localId: 'id-pull', file: makeProject('Pull Me', [60]) },
        { localId: 'id-rename', file: makeProject('Old Name', [61]) },
        { localId: 'id-push', file: makeProject('Push Me', [62]) },
        { localId: 'id-del-clean', file: makeProject('Gone', [63]) },
        { localId: 'id-del-dirty', file: makeProject('Unsaved Work', [64]) },
        { localId: 'id-dual', file: makeProject('Dual', [65]) },
        { localId: 'id-other-user', file: makeProject('From Other Account', [66]) },
      ],
      [
        { id: 'c-pull', name: 'Pull Me', revision: 2, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' },
        { id: 'c-rename', name: 'New Name', revision: 2, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
        { id: 'c-push', name: 'Push Me', revision: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
        { id: 'c-dual', name: 'Dual', revision: 2, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' },
      ],
      index,
      TEST_USER.id,
    );

    expect(plan.pullUpdate.map((x) => x.localId)).toEqual(['id-pull']);
    expect(plan.renameLocal.map((x) => x.localId)).toEqual(['id-rename']);
    expect(plan.pushUpdate.map((x) => x.localId)).toEqual(['id-push']);
    expect(plan.deleteLocal.map((x) => x.localId)).toEqual(['id-del-clean']);
    expect(plan.needsCompare.map((x) => x.localId)).toEqual(['id-dual']);
    expect(plan.localOnly.map((x) => ({ id: x.localId, clear: Boolean(x.clearStaleIndex) }))).toEqual([
      { id: 'id-del-dirty', clear: true },
      { id: 'id-other-user', clear: false },
    ]);
  });

  it('uses authoritative cloud metadata name when normalizing PATCH-renamed cloud projects', () => {
    const remote: CloudProjectFull = {
      id: 'c-1',
      name: 'Renamed Via Patch',
      revision: 2,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
      data: makeProject('Stale Inner Name', [60]),
    };
    const normalized = normalizeCloudProject(remote);
    expect(normalized.name).toBe('Renamed Via Patch');
    expect(normalized.doc.tracks[0].notes[0].pitch).toBe(60);
  });
});

interface MockCloudServer {
  projects: Map<string, CloudProjectFull>;
  fetch: typeof fetch;
  requests: { method: string; path: string; body?: unknown; keepalive?: boolean }[];
  failNext?: { status?: number; network?: boolean };
}

function createMockServer(initial: CloudProjectFull[] = []): MockCloudServer {
  const projects = new Map<string, CloudProjectFull>(initial.map((p) => [p.id, structuredClone(p)]));
  const requests: MockCloudServer['requests'] = [];
  const server: MockCloudServer = {
    projects,
    requests,
    fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method, path: url.pathname, body, keepalive: init?.keepalive });

      if (server.failNext) {
        const fail = server.failNext;
        server.failNext = undefined;
        if (fail.network) throw new TypeError('Failed to fetch');
        return jsonResponse({ error: 'Forced error' }, fail.status ?? 500);
      }

      if (url.pathname === '/me') return jsonResponse(TEST_USER);

      if (url.pathname === '/projects' && method === 'GET') {
        const list = [...projects.values()]
          .map(({ id, name, revision, createdAt, updatedAt }) => ({ id, name, revision, createdAt, updatedAt }))
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return jsonResponse({ projects: list });
      }

      const match = url.pathname.match(/^\/projects\/([^/]+)$/);
      if (match) {
        const id = decodeURIComponent(match[1]);
        if (method === 'GET') {
          const existing = projects.get(id);
          if (!existing) return jsonResponse({ error: 'Not found' }, 404);
          return jsonResponse({ project: structuredClone(existing) });
        }
        if (method === 'PUT') {
          const existing = projects.get(id);
          const now = new Date().toISOString();
          if (!existing) {
            const created: CloudProjectFull = {
              id,
              name: body.name,
              revision: 1,
              createdAt: now,
              updatedAt: now,
              data: body.data,
            };
            projects.set(id, structuredClone(created));
            return jsonResponse({ ok: true, project: { id, name: created.name, revision: 1, createdAt: now, updatedAt: now } }, 201);
          }
          if (typeof body.baseRevision === 'number' && body.baseRevision !== existing.revision) {
            return jsonResponse({
              error: 'Project changed on another device',
              project: {
                id: existing.id,
                name: existing.name,
                revision: existing.revision,
                createdAt: existing.createdAt,
                updatedAt: existing.updatedAt,
              },
            }, 409);
          }
          const updated: CloudProjectFull = {
            ...existing,
            name: body.name,
            revision: existing.revision + 1,
            updatedAt: now,
            data: body.data,
          };
          projects.set(id, structuredClone(updated));
          return jsonResponse({
            ok: true,
            project: { id, name: updated.name, revision: updated.revision, createdAt: updated.createdAt, updatedAt: now },
          });
        }
        if (method === 'PATCH') {
          const existing = projects.get(id);
          if (!existing) return jsonResponse({ error: 'Not found' }, 404);
          existing.name = body.name;
          return jsonResponse({
            ok: true,
            project: {
              id: existing.id,
              name: existing.name,
              revision: existing.revision,
              createdAt: existing.createdAt,
              updatedAt: existing.updatedAt,
            },
          });
        }
        if (method === 'DELETE') {
          projects.delete(id);
          return jsonResponse({ ok: true });
        }
      }

      return jsonResponse({ error: 'Not found' }, 404);
    }) as unknown as typeof fetch,
  };
  return server;
}

describe('CloudSync integration with Projects', () => {
  it('reconciles on sign-in: downloads cloud-only, queues local-only without silent upload, links identical, and surfaces conflicts', async () => {
    const storage = memoryStorage({ [SESSION_STORAGE_KEY]: 'valid-token' });
    const editor = createEditor();
    const projects = new Projects(editor, storage);

    // Local projects: 1 local-only, 1 identical to cloud, 1 differing same-name.
    editor.commands.add([{ pitch: 60, velocity: 0.8, start: 0, duration: 480 }]);
    projects.save('Local Only');
    const identicalFile = makeProject('Identical', [64, 67], 1000);
    projects.importProject(identicalFile);
    const identicalSnapshot = structuredClone(projects.snapshot());
    identicalSnapshot.updatedAt = 9999;
    const conflictLocal = makeProject('Conflict Song', [48], 1000);
    projects.importProject(conflictLocal);

    const server = createMockServer([
      {
        id: 'cloud-only-uuid',
        name: 'Cloud Only',
        revision: 1,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-05T00:00:00Z',
        data: makeProject('Cloud Only', [72], 2000),
      },
      {
        id: 'identical-uuid',
        name: 'Identical',
        revision: 3,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-04T00:00:00Z',
        data: identicalSnapshot,
      },
      {
        id: 'conflict-uuid',
        name: 'Conflict Song',
        revision: 2,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-06T00:00:00Z',
        data: makeProject('Conflict Song', [55], 3000),
      },
    ]);

    let uuidCounter = 0;
    const client = new MaddieCloudClient({ apiBaseUrl: 'https://api.test', storage, fetchImpl: server.fetch });
    const sync = new CloudSync(projects, client, {
      storage,
      debounceMs: 5000,
      generateId: () => `gen-uuid-${++uuidCounter}`,
    });

    await sync.init();

    // Cloud-only was downloaded and indexed in maddie.cloudIndex.v1.
    expect(projects.entries.map((e) => e.file.name)).toContain('Cloud Only');
    expect(storage.getItem(CLOUD_INDEX_STORAGE_KEY)).toContain('cloud-only-uuid');
    expect(loadCloudIndex(storage)['cloud-only-uuid']).toMatchObject({ id: 'cloud-only-uuid', revision: 1 });

    // Local-only was NOT uploaded silently; it is offered in pendingUploads.
    expect(sync.pendingUploads.map((p) => p.name)).toEqual(['Local Only']);
    expect(server.requests.filter((r) => r.method === 'PUT')).toHaveLength(0);

    // Identical same-name was linked without conflict.
    const identicalEntry = projects.entries.find((e) => e.file.name === 'Identical')!;
    expect(loadCloudIndex(storage)[identicalEntry.id]).toMatchObject({ id: 'identical-uuid', revision: 3 });

    // Differing same-name surfaced as a conflict; neither side overwritten.
    expect(sync.conflicts).toHaveLength(1);
    expect(sync.conflicts[0].localFile.name).toBe('Conflict Song');
    expect(sync.getProjectSyncStatus(sync.conflicts[0].localId).kind).toBe('conflict');

    // Confirming local-only upload uploads with a fresh UUID and records the index.
    const uploaded = await sync.uploadLocalProjects();
    expect(uploaded).toBe(1);
    expect(sync.pendingUploads).toEqual([]);
    expect(server.projects.has('gen-uuid-1')).toBe(true);
    const localOnlyEntry = projects.entries.find((e) => e.file.name === 'Local Only')!;
    expect(loadCloudIndex(storage)[localOnlyEntry.id]).toMatchObject({ id: 'gen-uuid-1', revision: 1 });

    // Resolve conflict with 'save-copy': loads cloud version and uploads local copy under a unique name.
    const conflictLocalId = sync.conflicts[0].localId;
    const resolved = await sync.resolveConflict(conflictLocalId, 'save-copy');
    expect(resolved).toBe(true);
    expect(sync.conflicts).toHaveLength(0);
    expect(projects.getEntry(conflictLocalId)?.doc.tracks[0].notes[0].pitch).toBe(55);
    const copyEntry = projects.entries.find((e) => e.file.name === 'Conflict Song (2)')!;
    expect(copyEntry).toBeDefined();
    expect(copyEntry.file.doc.tracks[0].notes[0].pitch).toBe(48);
    expect(server.projects.get(copyEntry.id)?.name).toBe('Conflict Song (2)');

    sync.dispose();
  });

  it('replaces a single untouched default blank project with cloud projects on fresh-browser sign-in', async () => {
    const storage = memoryStorage({ [SESSION_STORAGE_KEY]: 'valid-token' });
    const editor = createEditor();
    const projects = new Projects(editor, storage);
    const server = createMockServer([
      {
        id: 'cloud-1',
        name: 'My Studio Track',
        revision: 4,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-05T00:00:00Z',
        data: makeProject('My Studio Track', [60, 67]),
      },
    ]);

    const client = new MaddieCloudClient({ apiBaseUrl: 'https://api.test', storage, fetchImpl: server.fetch });
    const sync = new CloudSync(projects, client, { storage });
    await sync.init();

    expect(sync.pendingUploads).toEqual([]);
    expect(projects.entries).toHaveLength(1);
    expect(projects.current.name).toBe('My Studio Track');
    expect(editor.notes().map((n) => n.pitch)).toEqual([60, 67]);
    sync.dispose();
  });

  it('debounces autosave, sends baseRevision, flushes on keepalive, auto-uploads new projects, renames via PATCH, and deletes', async () => {
    vi.useFakeTimers();
    const storage = memoryStorage({ [SESSION_STORAGE_KEY]: 'valid-token' });
    const editor = createEditor();
    const projects = new Projects(editor, storage);
    const server = createMockServer([
      {
        id: 'song-uuid',
        name: 'Track 1',
        revision: 1,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
        data: makeProject('Track 1', [60]),
      },
    ]);

    let uuidCounter = 0;
    const client = new MaddieCloudClient({ apiBaseUrl: 'https://api.test', storage, fetchImpl: server.fetch });
    const sync = new CloudSync(projects, client, {
      storage,
      generateId: () => `new-uuid-${++uuidCounter}`,
    });

    await sync.init();
    expect(sync.getProjectSyncStatus('song-uuid').kind).toBe('synced');

    // Viewport-only scroll must NOT trigger a cloud PUT.
    editor.setView({ scrollTick: 240 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.requests.filter((r) => r.method === 'PUT')).toHaveLength(0);

    // Substantive note edit saves locally immediately and debounces cloud PUT until 10s after the last edit.
    editor.commands.add([{ pitch: 64, velocity: 0.8, start: 480, duration: 480 }]);
    await Promise.resolve();
    expect(sync.getProjectSyncStatus('song-uuid').kind).toBe('syncing');
    expect(server.requests.filter((r) => r.method === 'PUT')).toHaveLength(0);

    // Another edit before the 10 seconds are up starts the wait again.
    await vi.advanceTimersByTimeAsync(9_000);
    editor.commands.add([{ pitch: 65, velocity: 0.8, start: 960, duration: 480 }]);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(server.requests.filter((r) => r.method === 'PUT')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    const puts = server.requests.filter((r) => r.method === 'PUT');
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ path: '/projects/song-uuid', body: { baseRevision: 1 } });
    expect(loadCloudIndex(storage)['song-uuid'].revision).toBe(2);
    expect(sync.getProjectSyncStatus('song-uuid').kind).toBe('synced');

    // Rename uses PATCH and does not bump revision.
    projects.save('Track 1 Final');
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    const patches = server.requests.filter((r) => r.method === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({ path: '/projects/song-uuid', body: { name: 'Track 1 Final' } });
    expect(server.projects.get('song-uuid')?.name).toBe('Track 1 Final');
    expect(loadCloudIndex(storage)['song-uuid'].revision).toBe(2);

    // Pending edit flushes immediately with keepalive on visibilitychange/unload.
    editor.commands.add([{ pitch: 67, velocity: 0.8, start: 960, duration: 480 }]);
    await Promise.resolve();
    sync.flushPending({ keepalive: true });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    const keepalivePut = server.requests.filter((r) => r.method === 'PUT').at(-1);
    expect(keepalivePut).toMatchObject({ path: '/projects/song-uuid', keepalive: true, body: { baseRevision: 2 } });
    expect(loadCloudIndex(storage)['song-uuid'].revision).toBe(3);

    // New project created while signed in uploads automatically.
    projects.newProject();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.projects.has('new-uuid-1')).toBe(true);

    // Delete removes locally, drops index entry, and calls DELETE /projects/:id.
    projects.deleteProject('song-uuid');
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(projects.getEntry('song-uuid')).toBeUndefined();
    expect(loadCloudIndex(storage)['song-uuid']).toBeUndefined();
    expect(server.projects.has('song-uuid')).toBe(false);
    // Subsequent flush must not resurrect the deleted project.
    projects.flush();
    expect(storage.getItem(PROJECT_STORAGE_KEY)).not.toContain('song-uuid');

    sync.dispose();
  });

  it('handles 409 conflict during autosave without blind retries and supports keep-mine and load-cloud choices', async () => {
    vi.useFakeTimers();
    const storage = memoryStorage({ [SESSION_STORAGE_KEY]: 'valid-token' });
    const editor = createEditor();
    const projects = new Projects(editor, storage);
    const server = createMockServer([
      {
        id: 'collab-uuid',
        name: 'Collab',
        revision: 1,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
        data: makeProject('Collab', [60]),
      },
    ]);

    const client = new MaddieCloudClient({ apiBaseUrl: 'https://api.test', storage, fetchImpl: server.fetch });
    const sync = new CloudSync(projects, client, { storage, debounceMs: 5000 });
    await sync.init();

    // Another device updates the server to revision 2.
    server.projects.set('collab-uuid', {
      id: 'collab-uuid',
      name: 'Collab',
      revision: 2,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-03T00:00:00Z',
      data: makeProject('Collab', [72]),
    });

    // Local device edits and debounced PUT hits 409.
    editor.commands.add([{ pitch: 64, velocity: 0.8, start: 480, duration: 480 }]);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5000);

    expect(sync.getProjectSyncStatus('collab-uuid').kind).toBe('conflict');
    expect(sync.conflicts).toHaveLength(1);
    expect(sync.conflicts[0].serverMeta.revision).toBe(2);

    // Further edits save locally but do NOT blindly retry PUT while conflict is unresolved.
    const putCountAfter409 = server.requests.filter((r) => r.method === 'PUT').length;
    editor.commands.add([{ pitch: 67, velocity: 0.8, start: 960, duration: 480 }]);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.requests.filter((r) => r.method === 'PUT')).toHaveLength(putCountAfter409);

    // Choosing 'keep-mine' uploads using server revision 2 as baseRevision.
    const ok = await sync.resolveConflict('collab-uuid', 'keep-mine');
    expect(ok).toBe(true);
    expect(sync.conflicts).toHaveLength(0);
    expect(loadCloudIndex(storage)['collab-uuid'].revision).toBe(3);
    expect(server.projects.get('collab-uuid')?.revision).toBe(3);

    // Trigger another conflict and resolve via 'load-cloud' to verify editor reloads cloud content.
    server.projects.set('collab-uuid', {
      id: 'collab-uuid',
      name: 'Collab From Cloud',
      revision: 4,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-04T00:00:00Z',
      data: makeProject('Collab From Cloud', [76]),
    });
    editor.commands.add([{ pitch: 69, velocity: 0.8, start: 1440, duration: 480 }]);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sync.conflicts).toHaveLength(1);

    const loaded = await sync.resolveConflict('collab-uuid', 'load-cloud');
    expect(loaded).toBe(true);
    expect(sync.conflicts).toHaveLength(0);
    expect(projects.current.name).toBe('Collab From Cloud');
    expect(editor.notes().map((n) => n.pitch)).toEqual([76]);
    expect(loadCloudIndex(storage)['collab-uuid'].revision).toBe(4);

    sync.dispose();
  });

  it('preserves local edits on network errors and retries on next edit or reconnect; never deletes local projects on 401', async () => {
    vi.useFakeTimers();
    const storage = memoryStorage({ [SESSION_STORAGE_KEY]: 'valid-token' });
    const editor = createEditor();
    const projects = new Projects(editor, storage);
    const server = createMockServer([
      {
        id: 'offline-uuid',
        name: 'Offline Test',
        revision: 1,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
        data: makeProject('Offline Test', [60]),
      },
    ]);

    const client = new MaddieCloudClient({ apiBaseUrl: 'https://api.test', storage, fetchImpl: server.fetch });
    const sync = new CloudSync(projects, client, { storage, debounceMs: 5000, isOnline: () => false });
    await sync.init();

    // Force network error on PUT.
    server.failNext = { network: true };
    editor.commands.add([{ pitch: 62, velocity: 0.8, start: 480, duration: 480 }]);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5000);

    expect(sync.getProjectSyncStatus('offline-uuid').kind).toBe('error');
    // Local edit is still safely saved in localStorage.
    expect(projects.getEntry('offline-uuid')?.doc.tracks[0].notes.map((n) => n.pitch)).toEqual([60, 62]);

    // Reconnect retries and succeeds.
    sync.handleOnline();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(sync.getProjectSyncStatus('offline-uuid').kind).toBe('synced');
    expect(loadCloudIndex(storage)['offline-uuid'].revision).toBe(2);

    // 401 clears session and sets session-expired, preserving all local projects.
    server.failNext = { status: 401 };
    editor.commands.add([{ pitch: 65, velocity: 0.8, start: 960, duration: 480 }]);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5000);

    expect(sync.authState).toBe('session-expired');
    expect(storage.getItem(SESSION_STORAGE_KEY)).toBeNull();
    expect(projects.getEntry('offline-uuid')?.doc.tracks[0].notes.map((n) => n.pitch)).toEqual([60, 62, 65]);
    expect(storage.getItem(PROJECT_STORAGE_KEY)).toContain('Offline Test');

    sync.dispose();
  });

  it('remembers declined local uploads per project and userId across reloads while prompting for new local projects', async () => {
    const storage = memoryStorage({ [SESSION_STORAGE_KEY]: 'valid-token' });
    const editor = createEditor();
    const projects = new Projects(editor, storage);
    const untitledId = projects.activeId;
    // Add a second local project so the default Untitled Project is not auto-removed as a sole placeholder.
    projects.importProject(makeProject('Second Local', [60]));
    const secondId = projects.activeId;

    let currentUser: CloudUser = TEST_USER;
    const server = createMockServer([
      {
        id: 'cloud-existing',
        name: 'Already In Cloud',
        revision: 1,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
        data: makeProject('Already In Cloud', [64]),
      },
    ]);
    const fetchWithUser = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/me')) return jsonResponse(currentUser);
      return server.fetch(input, init);
    }) as unknown as typeof fetch;

    const client = new MaddieCloudClient({ apiBaseUrl: 'https://api.test', storage, fetchImpl: fetchWithUser });
    const attention1: string[] = [];
    const sync1 = new CloudSync(projects, client, { storage });
    sync1.onAttention((e) => attention1.push(e.type));
    await sync1.init();

    // Both local-only projects prompt initially.
    expect(sync1.pendingUploads.map((p) => p.localId).sort()).toEqual([untitledId, secondId].sort());
    expect(attention1).toContain('pending-uploads');

    // User clicks "Keep in this browser" (declines remaining uploads).
    sync1.dismissLocalUploads();
    expect(sync1.pendingUploads).toEqual([]);
    expect(storage.getItem(CLOUD_DECLINED_STORAGE_KEY)).toContain(TEST_USER.id);
    expect(loadDeclinedUploads(storage)[TEST_USER.id]).toEqual(expect.arrayContaining([untitledId, secondId]));
    // Declined projects still show local-only status so the menu offers on-demand Upload.
    expect(sync1.getProjectSyncStatus(untitledId).kind).toBe('local-only');
    sync1.dispose();

    // Reload with the same user: declined projects are NOT re-prompted.
    const reloadedEditor = createEditor();
    const reloadedProjects = new Projects(reloadedEditor, storage);
    const reloadedClient = new MaddieCloudClient({ apiBaseUrl: 'https://api.test', storage, fetchImpl: fetchWithUser });
    const attention2: string[] = [];
    const sync2 = new CloudSync(reloadedProjects, reloadedClient, { storage });
    sync2.onAttention((e) => attention2.push(e.type));
    await sync2.init();

    expect(sync2.pendingUploads).toEqual([]);
    expect(attention2).not.toContain('pending-uploads');
    expect(sync2.getProjectSyncStatus(untitledId).kind).toBe('local-only');

    // User can still upload a declined project on demand from the menu status.
    expect(await sync2.uploadSingleProject(secondId)).toBe(true);
    expect(sync2.getProjectSyncStatus(secondId).kind).toBe('synced');
    expect(loadDeclinedUploads(storage)[TEST_USER.id]).toEqual([untitledId]);

    // Sign out, create a brand-new local-only project, and sign back in: only the new project prompts.
    sync2.signOut();
    reloadedProjects.importProject(makeProject('Brand New Local', [67]));
    const brandNewId = reloadedProjects.activeId;
    reloadedClient.setSession('valid-token-2');
    const attention3: string[] = [];
    sync2.onAttention((e) => attention3.push(e.type));
    await sync2.syncNow();

    expect(sync2.pendingUploads.map((p) => p.localId)).toEqual([brandNewId]);
    expect(attention3).toContain('pending-uploads');
    sync2.dispose();

    // A different Google user is not affected by the first user's declines.
    currentUser = { id: 'google-sub-other', email: 'other@example.com', name: 'Other', picture: null };
    const otherClient = new MaddieCloudClient({ apiBaseUrl: 'https://api.test', storage, fetchImpl: fetchWithUser });
    const syncOther = new CloudSync(reloadedProjects, otherClient, { storage });
    await syncOther.init();
    expect(syncOther.pendingUploads.map((p) => p.localId)).toContain(untitledId);
    syncOther.dispose();
  });
});

describe('CloudSync keeps every edit', () => {
  const ID = 'song-uuid';
  const NOTE = { velocity: 0.8, start: 480, duration: 480 };
  const seed = (pitches: number[], revision = 1, settings?: MaddieProject['settings']): CloudProjectFull => ({
    id: ID, name: 'Song', revision, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z',
    data: { ...makeProject('Song', pitches), settings },
  });
  const cloudPitches = (server: MockCloudServer) =>
    (server.projects.get(ID)!.data as MaddieProject).doc.tracks[0].notes.map((note) => note.pitch).sort();
  const openTab = (storage: KeyValueStorage, fetchImpl: typeof fetch) => {
    const editor = createEditor();
    const projects = new Projects(editor, storage);
    const client = new MaddieCloudClient({ apiBaseUrl: 'https://api.test', storage, fetchImpl });
    const sync = new CloudSync(projects, client, { storage, debounceMs: 5000 });
    const add = async (pitch: number) => {
      editor.commands.add([{ ...NOTE, pitch }]);
      await Promise.resolve();
    };
    return { editor, projects, sync, add };
  };
  /** A browser that synced `Song` before, with one note (60) at revision 1. */
  const syncedBrowser = async () => {
    vi.useFakeTimers();
    const storage = memoryStorage({ [SESSION_STORAGE_KEY]: 'valid-token' });
    const server = createMockServer([seed([60])]);
    const tab = openTab(storage, server.fetch);
    await tab.sync.init();
    return { storage, server, tab };
  };
  /** Signs out, edits, then signs in again on a fresh page. */
  const editSignedOut = async (changeCloud: (server: MockCloudServer) => void) => {
    const { storage, server, tab } = await syncedBrowser();
    tab.sync.signOut();
    await tab.add(64);
    tab.sync.dispose();
    changeCloud(server);
    storage.setItem(SESSION_STORAGE_KEY, 'valid-token');
    const next = openTab(storage, server.fetch);
    await next.sync.init();
    return { server, next };
  };

  it('uploads edits made while signed out', async () => {
    const { server, next } = await editSignedOut(() => {});
    expect(cloudPitches(server)).toEqual([60, 64]);
    expect(next.sync.getProjectSyncStatus(ID).kind).toBe('synced');
  });

  it('asks before replacing edits made while signed out with a newer cloud copy', async () => {
    const { next } = await editSignedOut((server) => server.projects.set(ID, seed([72], 2)));
    expect(next.sync.conflicts.map((conflict) => conflict.localId)).toEqual([ID]);
    expect(next.editor.notes().map((note) => note.pitch)).toEqual([60, 64]);
  });

  it('keeps edits made while signed out when the cloud copy was deleted', async () => {
    const { next } = await editSignedOut((server) => server.projects.delete(ID));
    expect(next.editor.notes().map((note) => note.pitch)).toEqual([60, 64]);
    expect(next.sync.pendingUploads.map((item) => item.localId)).toEqual([ID]);
  });

  it('uploads an edit made while the page is still connecting', async () => {
    const { storage, server, tab } = await syncedBrowser();
    tab.sync.dispose();
    const next = openTab(storage, server.fetch);
    const connecting = next.sync.init();
    await next.add(64);
    await connecting;
    expect(cloudPitches(server)).toEqual([60, 64]);
  });

  it('never replaces an edit made while a newer cloud copy downloads', async () => {
    const { storage, server, tab } = await syncedBrowser();
    tab.sync.dispose();
    server.projects.set(ID, seed([72], 2));
    let next!: ReturnType<typeof openTab>;
    next = openTab(storage, (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/projects/' + ID)) await next.add(64);
      return server.fetch(input, init);
    }) as typeof fetch);
    await next.sync.init();
    expect(next.editor.notes().map((note) => note.pitch)).toEqual([60, 64]);
    expect(next.sync.conflicts).toHaveLength(1);
  });

  it('keeps work started in the blank project while cloud projects download', async () => {
    const storage = memoryStorage({ [SESSION_STORAGE_KEY]: 'valid-token' });
    const server = createMockServer([seed([60])]);
    let tab!: ReturnType<typeof openTab>;
    tab = openTab(storage, (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/projects/' + ID)) await tab.add(64);
      return server.fetch(input, init);
    }) as typeof fetch);
    const blankId = tab.projects.activeId;
    await tab.sync.init();
    expect(tab.projects.activeId).toBe(blankId);
    expect(tab.editor.notes().map((note) => note.pitch)).toEqual([64]);
    expect(tab.projects.getEntry(ID)).toBeDefined();
    expect(tab.sync.pendingUploads.map((item) => item.localId)).toEqual([blankId]);
  });

  it('still counts an edit made during an upload as unsaved', async () => {
    const { storage, server, tab } = await syncedBrowser();
    tab.sync.dispose();
    let editDuringUpload: (() => Promise<void>) | undefined;
    const next = openTab(storage, (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') { await editDuringUpload?.(); editDuringUpload = undefined; }
      return server.fetch(input, init);
    }) as typeof fetch);
    await next.sync.init();
    editDuringUpload = () => next.add(67);
    await next.add(64);
    await vi.advanceTimersByTimeAsync(5000);
    expect(cloudPitches(server)).toEqual([60, 64]);
    expect(loadCloudIndex(storage)[ID].dirty).toBe(true);
    expect(next.sync.getProjectSyncStatus(ID).kind).toBe('syncing');
    // The page dies here, without its closing flush. The next visit uploads the edit.
    next.sync.dispose();
    await openTab(storage, server.fetch).sync.init();
    expect(cloudPitches(server)).toEqual([60, 64, 67]);
  });

  it('does not upload when only the marker moves, and still restores it', async () => {
    const { storage, server, tab } = await syncedBrowser();
    tab.editor.transport.seek(960);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.requests.filter((request) => request.method === 'PUT')).toHaveLength(0);
    expect(openTab(storage, server.fetch).editor.transport.marker).toBe(960);
  });

  it('merges a volume change here with notes from another device, without asking', async () => {
    const { server, tab } = await syncedBrowser();
    tab.editor.setVolume({ level: 0.25, muted: false });
    await Promise.resolve();
    server.projects.set(ID, seed([60, 72], 2));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tab.sync.conflicts).toHaveLength(0);
    expect(tab.editor.notes().map((note) => note.pitch)).toEqual([60, 72]);
    expect(cloudPitches(server)).toEqual([60, 72]);
    expect((server.projects.get(ID)!.data as MaddieProject).settings?.volume?.level).toBe(0.25);
    expect(tab.sync.getProjectSyncStatus(ID).kind).toBe('synced');
  });

  it('merges notes added here with a volume change from another device, without asking', async () => {
    const { server, tab } = await syncedBrowser();
    await tab.add(64);
    server.projects.set(ID, seed([60], 2, { volume: { level: 0.25, muted: false } }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tab.sync.conflicts).toHaveLength(0);
    expect(cloudPitches(server)).toEqual([60, 64]);
    expect(tab.editor.volume.level).toBe(0.25);
  });

  it('keeps a rename from another device when notes were added while signed out', async () => {
    const { server, next } = await editSignedOut((cloud) => { cloud.projects.get(ID)!.name = 'Renamed'; });
    await vi.advanceTimersByTimeAsync(5000);
    expect(next.sync.conflicts).toHaveLength(0);
    expect(next.projects.current.name).toBe('Renamed');
    expect(server.projects.get(ID)!.name).toBe('Renamed');
    expect(cloudPitches(server)).toEqual([60, 64]);
  });

  it('links instead of asking when another device saved the same music', async () => {
    const { server, tab } = await syncedBrowser();
    const attention = vi.fn();
    tab.sync.onAttention(attention);
    await tab.add(64);
    const mine = structuredClone(tab.projects.getEntry(ID)!);
    server.projects.set(ID, { ...seed([], 2), data: { ...mine, settings: { ...mine.settings, marker: 1920 } } });
    await vi.advanceTimersByTimeAsync(5000);
    expect(tab.sync.conflicts).toHaveLength(0);
    expect(attention).not.toHaveBeenCalled();
    expect(tab.sync.getProjectSyncStatus(ID).kind).toBe('synced');
  });

  it('stops reconciling when the session expires partway through', async () => {
    const storage = memoryStorage({ [SESSION_STORAGE_KEY]: 'valid-token' });
    const server = createMockServer([seed([60])]);
    const tab = openTab(storage, (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/projects/' + ID)) server.failNext = { status: 401 };
      return server.fetch(input, init);
    }) as typeof fetch);
    await tab.sync.init();
    expect(tab.sync.authState).toBe('session-expired');
    expect(tab.sync.isReconciling).toBe(false);
  });

  it('shares sync state between tabs, so a second tab does not conflict with the first', async () => {
    const { storage, server, tab: first } = await syncedBrowser();
    const second = openTab(storage, server.fetch);
    await second.sync.init();
    await first.add(64);
    second.projects.refreshLibrary();
    await vi.advanceTimersByTimeAsync(5000);
    await second.add(67);
    await vi.advanceTimersByTimeAsync(5000);
    expect(second.sync.conflicts).toHaveLength(0);
    expect(cloudPitches(server)).toEqual([60, 64, 67]);
  });
});
