import { checkProjectFile, parseProject, readProject, type MaddieProject } from '../../src/app/project-file';
import { createEditor, type Editor } from '../../src/core';
import { LIVE_FILE, NOT_LINKED, type LiveLink } from './live';
import { fail } from './music';

/**
 * Where songs live. The server only reads and writes through this, so tests can use memory
 * and the stdio server can use one folder on disk. Every path is relative to that folder.
 */
export interface SongStoreT {
  /** Shown to the AI so it can tell the person where files went. */
  readonly location: string;
  /** Files in the folder (not in subfolders). */
  list(): Promise<{ file: string; modified: number }[]>;
  read(file: string): Promise<Uint8Array>;
  write(file: string, data: Uint8Array | string): Promise<void>;
  exists(file: string): Promise<boolean>;
}

/**
 * A file name inside the songs folder. Adds `extension` when it's missing.
 * Refuses absolute paths and `..`, so a tool can never reach outside the folder.
 */
export function songPath(input: unknown, extension: '.maddie' | '.mid'): string {
  if (typeof input !== 'string' || !input.trim()) return fail(`file must be a file name like "my song${extension}".`);
  const path = input.trim().replace(/\\/g, '/');
  const parts = path.split('/');
  const isOutside = path.startsWith('/') || /^[a-z]:/i.test(path) || parts.some((part) => part === '..' || part === '');
  if (isOutside) return fail(`file "${input}" must be a name inside the songs folder, not a path outside it.`);
  const hasExtension = extension === '.mid' ? /\.(mid|midi)$/i.test(path) : /\.maddie$/i.test(path);
  return hasExtension ? path : `${path}${extension}`;
}

export const fileStem = (file: string) => (file.split('/').pop() ?? file).replace(/\.(maddie|mid|midi)$/i, '');

/** What every tool works with: the songs folder, and the live link to the open app when there is one. */
export interface ToolContextT {
  store: SongStoreT;
  live?: LiveLink;
  /** The name of the edit, as the app's undo shows it for the open song. */
  label?: string;
}

export interface OpenSongT {
  file: string;
  project: MaddieProject;
  editor: Editor;
  /** Set for the song open in the app: the revision it was read at. */
  live?: { revision: number };
}

export const isLiveFile = (file: unknown) => typeof file === 'string' && file.trim().toLowerCase() === LIVE_FILE;

const decoder = new TextDecoder();

export async function openSong({ store, live }: ToolContextT, fileInput: unknown): Promise<OpenSongT> {
  if (isLiveFile(fileInput)) {
    if (!live?.isLinked) return fail(NOT_LINKED);
    const { project, revision } = await live.getSong();
    try {
      readProject(project);
    } catch (error) {
      return fail(`The song open in Maddie couldn't be read: ${(error as Error).message}`);
    }
    return { file: LIVE_FILE, project, editor: createEditor({ doc: project.doc }), live: { revision } };
  }
  const file = songPath(fileInput, '.maddie');
  if (!(await store.exists(file))) return fail(`There's no song called "${file}" in ${store.location}. Use list_songs to see the songs, or create_song to start one.`);
  let project: MaddieProject;
  try {
    project = parseProject(decoder.decode(await store.read(file)));
  } catch (error) {
    return fail(`"${file}" couldn't be opened: ${(error as Error).message}`);
  }
  return { file, project, editor: createEditor({ doc: project.doc }) };
}

/**
 * Write the song back. The result is checked the way Maddie checks a file you open, so the app can always open it.
 * The song open in the app goes back to the app instead, as one undo step named `label`.
 */
export async function saveSong({ store, live }: ToolContextT, song: OpenSongT, label = 'Edit song') {
  if (song.live) {
    const doc = song.editor.doc;
    checkProjectFile(readProject(JSON.parse(JSON.stringify({ ...song.project, doc }))));
    if (!live) return fail(NOT_LINKED);
    song.live.revision = await live.applySong({ name: song.project.name, doc }, song.live.revision, label);
    song.project = { ...song.project, doc };
    return;
  }
  const project: MaddieProject = { ...song.project, doc: song.editor.doc, updatedAt: Date.now() };
  const activeTrackId = project.settings?.activeTrackId;
  const hasActiveTrack = !activeTrackId || project.doc.tracks.some((track) => track.id === activeTrackId);
  if (!hasActiveTrack) project.settings = { ...project.settings, activeTrackId: project.doc.tracks[0].id };
  const json = JSON.stringify(project);
  checkProjectFile(readProject(JSON.parse(json)));
  await store.write(song.file, json);
  song.project = project;
}
