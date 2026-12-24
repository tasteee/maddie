import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDoc, createEditor } from '../src/core';
import { importedProjectsMessage, importProjectFiles } from '../src/app/import-projects';
import type { MaddieProject } from '../src/app/project-file';
import { Projects } from '../src/app/projects';

function memoryStorage() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
}

const project = (name: string): MaddieProject => ({ format: 'maddie', version: 1, name, doc: createDoc() });
const file = (name: string, contents: unknown) => ({ name, text: async () => typeof contents === 'string' ? contents : JSON.stringify(contents) });

beforeEach(() => vi.stubGlobal('requestAnimationFrame', () => 1));
afterEach(() => vi.unstubAllGlobals());

describe('importing projects', () => {
  it('names a copy "Glass Teeth (2)" when the name is taken', () => {
    const projects = new Projects(createEditor(), memoryStorage());
    projects.save('Glass Teeth');
    expect(projects.importProject(project('Glass Teeth'))).toBe('Glass Teeth (2)');
    expect(projects.importProject(project('glass teeth'))).toBe('glass teeth (3)');
    expect(projects.current.name).toBe('glass teeth (3)');
    expect(projects.entries.map((entry) => entry.file.name).sort())
      .toEqual(['Glass Teeth', 'Glass Teeth (2)', 'glass teeth (3)']);
  });

  it('keeps the name when nothing else has it', () => {
    const projects = new Projects(createEditor(), memoryStorage());
    projects.save('Safeword');
    expect(projects.importProject(project('Fulfill Me'))).toBe('Fulfill Me');
  });

  it('imports several files at once, numbers copies in the order picked, and leaves the first one open', async () => {
    const projects = new Projects(createEditor(), memoryStorage());
    projects.save('Glass Teeth');
    const result = await importProjectFiles(projects, [
      file('a.maddie', project('Glass Teeth')),
      file('broken.maddie', '{nope'),
      file('b.maddie', project('Glass Teeth')),
      file('c.maddie', project('Safeword')),
    ]);
    expect(result.opened).toEqual(['Glass Teeth (2)', 'Glass Teeth (3)', 'Safeword']);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/^Couldn't open broken\.maddie/);
    expect(projects.current.name).toBe('Glass Teeth (2)');
    expect(projects.entries).toHaveLength(4);
  });

  it('sums up the import in one line', () => {
    expect(importedProjectsMessage(['Glass Teeth (2)'])).toBe('Opened Glass Teeth (2)');
    expect(importedProjectsMessage(['A', 'B', 'C'])).toBe('Opened A · added 2 more projects');
    expect(importedProjectsMessage(['A', 'B'], ["Couldn't open x.maddie"])).toBe("Opened A · added 1 more project · Couldn't open x.maddie");
    expect(importedProjectsMessage([], ['one', 'two'])).toBe("2 files couldn't be opened");
    expect(importedProjectsMessage([])).toBeUndefined();
  });
});
