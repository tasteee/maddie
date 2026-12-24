import { createId } from '../core';
import { parseProject, type MaddieProject } from './project-file';
import type { Projects } from './projects';

export interface ImportedProjectsT {
  /** The names the projects were saved under, in the order the files were picked. The first is left open. */
  opened: string[];
  /** One message per file that couldn't be read. */
  errors: string[];
}

/**
 * Reads `.maddie` files and adds each one as a new project. A file whose name is already taken
 * becomes a numbered copy, like "Glass Teeth (2)". With several files, the first one picked ends up open.
 */
export async function importProjectFiles(
  projects: Pick<Projects, 'importProject' | 'open'>,
  files: readonly { name: string; text(): Promise<string> }[],
): Promise<ImportedProjectsT> {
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
  // Import in the order picked, so copies are numbered in that order, then go back to the first one.
  const ids = read.map(() => createId());
  const opened = read.map((project, i) => projects.importProject(project, ids[i]));
  if (ids.length > 1) projects.open(ids[0]);
  return { opened, errors };
}

/** One toast line for an import. The first name is the project left open. */
export function importedProjectsMessage(opened: readonly string[], errors: readonly string[] = []): string | undefined {
  const more = opened.length - 1;
  const parts: string[] = [];
  if (opened.length) parts.push(more ? `Opened ${opened[0]} · added ${more} more ${more === 1 ? 'project' : 'projects'}` : `Opened ${opened[0]}`);
  if (errors.length) parts.push(errors.length === 1 ? errors[0] : `${errors.length} files couldn't be opened`);
  return parts.join(' · ') || undefined;
}
