import { checkProjectFile, parseProject, readProject, type MaddieProject } from '../../src/app/project-file';
import { createEditor, type Editor } from '../../src/core';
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

export interface OpenSongT {
  file: string;
  project: MaddieProject;
  editor: Editor;
}

const decoder = new TextDecoder();

export async function openSong(store: SongStoreT, fileInput: unknown): Promise<OpenSongT> {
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

/** Write the song back. The result is checked the way Maddie checks a file you open, so the app can always open it. */
export async function saveSong(store: SongStoreT, song: OpenSongT) {
  const project: MaddieProject = { ...song.project, doc: song.editor.doc, updatedAt: Date.now() };
  const activeTrackId = project.settings?.activeTrackId;
  const hasActiveTrack = !activeTrackId || project.doc.tracks.some((track) => track.id === activeTrackId);
  if (!hasActiveTrack) project.settings = { ...project.settings, activeTrackId: project.doc.tracks[0].id };
  const json = JSON.stringify(project);
  checkProjectFile(readProject(JSON.parse(json)));
  await store.write(song.file, json);
  song.project = project;
}
