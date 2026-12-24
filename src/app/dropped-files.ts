import { isMidiFile } from '../core';
import { parseProject, type MaddieProject } from './project-file';
import type { Projects } from './projects';

/** True for a Maddie project file (`.maddie`). */
export const isProjectFile = (file: { name: string }) => /\.maddie$/i.test(file.name);

export interface DroppedFilesT<FileT extends { name: string; type?: string }> {
  /** `.maddie` files, opened as projects. */
  projects: FileT[];
  /** MIDI files, which ask whether to start a new project or add to this one. */
  midi: FileT[];
  /** Anything else, skipped. */
  other: FileT[];
}

/** Sorts dropped files by what Maddie does with them, keeping the order they were dropped in. */
export function sortDroppedFiles<FileT extends { name: string; type?: string }>(files: Iterable<FileT>): DroppedFilesT<FileT> {
  const sorted: DroppedFilesT<FileT> = { projects: [], midi: [], other: [] };
  for (const file of files) {
    if (isProjectFile(file)) sorted.projects.push(file);
    else if (isMidiFile(file)) sorted.midi.push(file);
    else sorted.other.push(file);
  }
  return sorted;
}

/** The name for a project started from MIDI files: the first file's name without its extension. */
export const projectNameFromMidi = (files: readonly { name: string }[]): string | undefined => {
  const first = files[0]?.name;
  if (!first) return undefined;
  return first.replace(/\.(mid|midi|smf)$/i, '').trim() || undefined;
};

/** One toast line for files Maddie can't open. */
export const skippedFilesMessage = (files: readonly { name: string }[]): string | undefined => {
  if (!files.length) return undefined;
  if (files.length === 1) return `${files[0].name} isn't a Maddie project or MIDI file`;
  return `Skipped ${files.length} files that aren't Maddie projects or MIDI files`;
};

/** One toast line for the projects that were opened. The first name is the one left open. */
export const openedProjectsMessage = (names: readonly string[]): string | undefined => {
  if (!names.length) return undefined;
  const more = names.length - 1;
  return more ? `Opened ${names[0]} · added ${more} more ${more === 1 ? 'project' : 'projects'}` : `Opened ${names[0]}`;
};

export interface OpenedProjectsT {
  /** Names of the projects that opened, in drop order. The first is the one now open. */
  opened: string[];
  /** One message per file that couldn't be read. */
  errors: string[];
}

/**
 * Reads `.maddie` files and adds each as a new project, with the same checks as Import project.
 * With several files, every one joins the project list and the first one dropped ends up open.
 */
export async function openProjectFiles(
  projects: Pick<Projects, 'importProject'>,
  files: readonly { name: string; text(): Promise<string> }[],
): Promise<OpenedProjectsT> {
  const read: MaddieProject[] = [];
  const errors: string[] = [];
  for (const file of files) {
    try {
      read.push(parseProject(await file.text()));
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      errors.push(reason ? `Couldn't open ${file.name}: ${reason}` : `Couldn't open ${file.name}`);
    }
  }
  // Importing switches to each project in turn, so go backwards to finish on the first one.
  for (const project of [...read].reverse()) projects.importProject(project);
  return { opened: read.map((project) => project.name), errors };
}
