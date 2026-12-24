import { DEFAULT_VOLUME } from '../core';
import { readProject, type MaddieProject } from './project-file';
import type { CloudProjectFull, CloudProjectMeta, KeyValueStorage } from './maddie-cloud';

export const CLOUD_INDEX_STORAGE_KEY = 'maddie.cloudIndex.v1';
export const CLOUD_DECLINED_STORAGE_KEY = 'maddie.cloudDeclined.v1';

export type DeclinedUploadsMap = Record<string, string[]>;

export interface CloudIndexEntry {
  id: string;
  revision: number;
  updatedAt: string;
  dirty?: boolean;
  userId?: string;
}

export type CloudIndex = Record<string, CloudIndexEntry>;

export interface LocalProjectSnapshot {
  localId: string;
  file: MaddieProject;
}

export interface ProjectConflict {
  localId: string;
  localFile: MaddieProject;
  serverMeta: CloudProjectMeta;
  cloudFile?: MaddieProject;
  reason: 'same-name' | 'revision-conflict';
}

export interface ReconciliationPlan {
  inSync: { localId: string; remote: CloudProjectMeta }[];
  renameLocal: { localId: string; remote: CloudProjectMeta }[];
  pushUpdate: { localId: string; file: MaddieProject; indexEntry: CloudIndexEntry }[];
  pullUpdate: { localId: string; remote: CloudProjectMeta }[];
  deleteLocal: { localId: string; indexEntry: CloudIndexEntry }[];
  cloudOnly: CloudProjectMeta[];
  localOnly: { localId: string; file: MaddieProject; clearStaleIndex?: boolean }[];
  needsCompare: { localId: string; file: MaddieProject; remote: CloudProjectMeta; fromIndex: boolean }[];
}

export type ComparisonResolution =
  | { kind: 'identical'; localId: string; remoteMeta: CloudProjectMeta; nameChanged: boolean }
  | { kind: 'conflict'; conflict: ProjectConflict };

export function uniqueProjectName(baseName: string, existingNames: Iterable<string>): string {
  const trimmed = baseName.trim() || 'Untitled Project';
  const taken = new Set<string>();
  for (const name of existingNames) taken.add(name.trim().toLowerCase());
  if (!taken.has(trimmed.toLowerCase())) return trimmed;

  let suffix = 2;
  while (taken.has(`${trimmed} (${suffix})`.toLowerCase())) {
    suffix += 1;
  }
  return `${trimmed} (${suffix})`;
}

export function isPristineBlankProject(file: MaddieProject): boolean {
  if (file.name.trim() !== 'Untitled Project') return false;
  const { doc } = file;
  if (doc.tracks.length !== 1) return false;
  const track = doc.tracks[0];
  if (track.notes.length > 0) return false;
  if (track.chordRegions && track.chordRegions.length > 0) return false;
  if (doc.sections && doc.sections.length > 0) return false;
  if (doc.key !== null) return false;
  if (doc.tempo.length !== 1 || doc.tempo[0].bpm !== 120) return false;
  if (doc.timeSignature.length !== 1 || doc.timeSignature[0].numerator !== 4 || doc.timeSignature[0].denominator !== 4) {
    return false;
  }
  return true;
}

function stableNormalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : stableNormalize(item)));
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    const result: Record<string, unknown> = {};
    for (const [key, val] of entries) {
      result[key] = stableNormalize(val);
    }
    return result;
  }
  return value;
}

/**
 * Deterministic canonical JSON of what the project sounds like: its notes, chords and volume.
 * Excludes `updatedAt`, `name` (handled via metadata/PATCH), and where the user was in the project
 * (marker, scroll, open panels, loop), which differs between devices without being an edit.
 */
function canonicalProjectContent(file: MaddieProject): string {
  return JSON.stringify(
    stableNormalize({
      format: file.format,
      version: file.version,
      doc: file.doc,
      volume: file.settings?.volume ?? DEFAULT_VOLUME,
    }),
  );
}

export function areProjectsContentEqual(a: MaddieProject, b: MaddieProject): boolean {
  // A project with no saved sound plays whatever the default is, so it matches any sound.
  const soundA = a.settings?.soundId;
  const soundB = b.settings?.soundId;
  if (soundA && soundB && soundA !== soundB) return false;
  return canonicalProjectContent(a) === canonicalProjectContent(b);
}

/**
 * Validates and normalizes a downloaded cloud project.
 * Cloud metadata `remote.name` is authoritative because `PATCH /projects/:id`
 * updates the name column without rewriting `data_json`.
 */
export function normalizeCloudProject(remote: CloudProjectFull): MaddieProject {
  const parsed = readProject(remote.data);
  const parsedUpdatedAt = Date.parse(remote.updatedAt);
  const updatedAt = parsed.updatedAt ?? (Number.isFinite(parsedUpdatedAt) ? parsedUpdatedAt : Date.now());
  return {
    ...parsed,
    name: remote.name.trim() || parsed.name,
    updatedAt,
  };
}

/**
 * Pure Phase-1 reconciliation using local project snapshots, server metadata, and the local cloud index.
 */
export function planReconciliation(
  localProjects: readonly LocalProjectSnapshot[],
  cloudMetas: readonly CloudProjectMeta[],
  cloudIndex: CloudIndex,
  currentUserId?: string,
): ReconciliationPlan {
  const plan: ReconciliationPlan = {
    inSync: [],
    renameLocal: [],
    pushUpdate: [],
    pullUpdate: [],
    deleteLocal: [],
    cloudOnly: [],
    localOnly: [],
    needsCompare: [],
  };

  const cloudById = new Map<string, CloudProjectMeta>();
  for (const meta of cloudMetas) cloudById.set(meta.id, meta);

  const matchedLocalIds = new Set<string>();
  const matchedCloudIds = new Set<string>();

  // Step 1: Reconcile projects already linked in cloudIndex (for this user).
  for (const local of localProjects) {
    const entry = cloudIndex[local.localId];
    if (!entry) continue;
    // If the index entry belongs to a different Google account, treat as unindexed.
    if (currentUserId && entry.userId && entry.userId !== currentUserId) continue;

    const remote = cloudById.get(entry.id);
    if (remote) {
      matchedLocalIds.add(local.localId);
      matchedCloudIds.add(remote.id);

      if (remote.revision === entry.revision) {
        if (entry.dirty) {
          plan.pushUpdate.push({ localId: local.localId, file: local.file, indexEntry: entry });
        } else if (remote.name.trim() !== local.file.name.trim()) {
          plan.renameLocal.push({ localId: local.localId, remote });
        } else {
          plan.inSync.push({ localId: local.localId, remote });
        }
      } else {
        if (entry.dirty) {
          plan.needsCompare.push({ localId: local.localId, file: local.file, remote, fromIndex: true });
        } else {
          plan.pullUpdate.push({ localId: local.localId, remote });
        }
      }
    } else {
      matchedLocalIds.add(local.localId);
      if (entry.dirty) {
        // Keep unsynced local work rather than deleting it; let the user decide whether to upload.
        plan.localOnly.push({ localId: local.localId, file: local.file, clearStaleIndex: true });
      } else if (entry.revision === 0) {
        // Brand-new project created while signed in that never finished initial upload.
        plan.pushUpdate.push({ localId: local.localId, file: local.file, indexEntry: entry });
      } else {
        // Previously synced, no local edits, deleted on another device.
        plan.deleteLocal.push({ localId: local.localId, indexEntry: entry });
      }
    }
  }

  // Step 2: Match remaining unindexed local projects with remaining cloud projects by trimmed name.
  const remainingCloud = cloudMetas.filter((meta) => !matchedCloudIds.has(meta.id));
  for (const local of localProjects) {
    if (matchedLocalIds.has(local.localId)) continue;
    const localName = local.file.name.trim();
    const matchIndex = remainingCloud.findIndex(
      (meta) => !matchedCloudIds.has(meta.id) && meta.name.trim() === localName,
    );

    if (matchIndex !== -1) {
      const remote = remainingCloud[matchIndex];
      matchedLocalIds.add(local.localId);
      matchedCloudIds.add(remote.id);
      plan.needsCompare.push({ localId: local.localId, file: local.file, remote, fromIndex: false });
    } else {
      matchedLocalIds.add(local.localId);
      plan.localOnly.push({ localId: local.localId, file: local.file });
    }
  }

  // Step 3: Remaining cloud projects are cloud-only.
  for (const remote of cloudMetas) {
    if (!matchedCloudIds.has(remote.id)) {
      plan.cloudOnly.push(remote);
    }
  }

  return plan;
}

/**
 * Pure Phase-2 resolution after downloading the full cloud payload for a `needsCompare` pair.
 */
export function resolveComparedProject(
  localId: string,
  localFile: MaddieProject,
  remoteFull: CloudProjectFull,
  fromIndex: boolean,
): ComparisonResolution {
  const cloudFile = normalizeCloudProject(remoteFull);
  const remoteMeta: CloudProjectMeta = {
    id: remoteFull.id,
    name: remoteFull.name,
    revision: remoteFull.revision,
    createdAt: remoteFull.createdAt,
    updatedAt: remoteFull.updatedAt,
  };

  if (areProjectsContentEqual(localFile, cloudFile)) {
    return {
      kind: 'identical',
      localId,
      remoteMeta,
      nameChanged: localFile.name.trim() !== cloudFile.name.trim(),
    };
  }

  return {
    kind: 'conflict',
    conflict: {
      localId,
      localFile,
      serverMeta: remoteMeta,
      cloudFile,
      reason: fromIndex ? 'revision-conflict' : 'same-name',
    },
  };
}

export function loadCloudIndex(storage: KeyValueStorage | null): CloudIndex {
  if (!storage) return {};
  try {
    const raw = storage.getItem(CLOUD_INDEX_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const index: CloudIndex = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      if (typeof entry.id === 'string' && typeof entry.revision === 'number' && typeof entry.updatedAt === 'string') {
        index[key] = {
          id: entry.id,
          revision: entry.revision,
          updatedAt: entry.updatedAt,
          ...(entry.dirty === true ? { dirty: true } : {}),
          ...(typeof entry.userId === 'string' ? { userId: entry.userId } : {}),
        };
      }
    }
    return index;
  } catch {
    return {};
  }
}

/** Returns false when the index is only in memory. */
export function saveCloudIndex(storage: KeyValueStorage | null, index: CloudIndex): boolean {
  if (!storage) return false;
  try {
    storage.setItem(CLOUD_INDEX_STORAGE_KEY, JSON.stringify(index));
    return true;
  } catch {
    // Local project storage remains unaffected if quota is hit.
    return false;
  }
}

export function loadDeclinedUploads(storage: KeyValueStorage | null): DeclinedUploadsMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(CLOUD_DECLINED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const map: DeclinedUploadsMap = {};
    for (const [userId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(value)) continue;
      const ids = [...new Set(value.filter((item): item is string => typeof item === 'string' && item.length > 0))];
      if (ids.length) map[userId] = ids;
    }
    return map;
  } catch {
    return {};
  }
}

export function saveDeclinedUploads(storage: KeyValueStorage | null, map: DeclinedUploadsMap): void {
  if (!storage) return;
  try {
    storage.setItem(CLOUD_DECLINED_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Local project storage remains unaffected if quota is hit.
  }
}
