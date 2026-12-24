import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEditor } from '../src/core';
import {
  isProjectFile, openedProjectsMessage, openProjectFiles, projectNameFromMidi, skippedFilesMessage, sortDroppedFiles,
} from '../src/app/dropped-files';
import { Projects } from '../src/app/projects';

const file = (name: string, type = '', body = '') => ({ name, type, text: async () => body });

function memoryStorage() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
}

beforeEach(() => vi.stubGlobal('requestAnimationFrame', () => 1));
afterEach(() => vi.unstubAllGlobals());

describe('dropped files', () => {
  it('sorts projects, MIDI and other files, keeping drop order', () => {
    const sorted = sortDroppedFiles([
      file('B.mid'), file('Song.maddie'), file('cover.png', 'image/png'), file('a.MIDI'),
      file('Other.MADDIE'), file('no-extension', 'audio/midi'), file('notes.json', 'application/json'),
    ]);
    expect(sorted.projects.map((f) => f.name)).toEqual(['Song.maddie', 'Other.MADDIE']);
    expect(sorted.midi.map((f) => f.name)).toEqual(['B.mid', 'a.MIDI', 'no-extension']);
    expect(sorted.other.map((f) => f.name)).toEqual(['cover.png', 'notes.json']);
  });

  it('recognises project files by extension only', () => {
    expect(isProjectFile({ name: 'tune.maddie' })).toBe(true);
    expect(isProjectFile({ name: 'tune.maddie.mid' })).toBe(false);
    expect(isProjectFile({ name: 'maddie' })).toBe(false);
  });

  it('names a MIDI project after the first file', () => {
    expect(projectNameFromMidi([{ name: 'Verse idea.mid' }, { name: 'Bass.mid' }])).toBe('Verse idea');
    expect(projectNameFromMidi([{ name: '.mid' }])).toBeUndefined();
    expect(projectNameFromMidi([])).toBeUndefined();
  });

  it('words the toasts', () => {
    expect(skippedFilesMessage([])).toBeUndefined();
    expect(skippedFilesMessage([{ name: 'cover.png' }])).toBe("cover.png isn't a Maddie project or MIDI file");
    expect(skippedFilesMessage([{ name: 'a.png' }, { name: 'b.txt' }])).toBe("Skipped 2 files that aren't Maddie projects or MIDI files");
    expect(openedProjectsMessage([])).toBeUndefined();
    expect(openedProjectsMessage(['Song'])).toBe('Opened Song');
    expect(openedProjectsMessage(['Song', 'B', 'C'])).toBe('Opened Song · added 2 more projects');
  });

  it('opens dropped projects, leaves the first one open, and reports broken files', async () => {
    const editor = createEditor();
    const projects = new Projects(editor, memoryStorage());
    projects.save('Before');
    const before = projects.activeId;

    const makeFile = (name: string, pitch: number) => {
      const source = createEditor();
      source.commands.add([{ pitch, velocity: 0.8, start: 0, duration: 240 }]);
      return JSON.stringify({ format: 'maddie', version: 1, name, doc: source.doc });
    };

    const result = await openProjectFiles(projects, [
      file('First.maddie', '', makeFile('First', 60)),
      file('Broken.maddie', '', '{ not json'),
      file('Second.maddie', '', makeFile('Second', 72)),
    ]);

    expect(result.opened).toEqual(['First', 'Second']);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/^Couldn't open Broken\.maddie/);
    expect(projects.activeId).not.toBe(before);
    expect(projects.current.name).toBe('First');
    expect(editor.notes().map((n) => n.pitch)).toEqual([60]);
    expect(projects.entries.map((entry) => entry.file.name).sort()).toEqual(['Before', 'First', 'Second']);
  });

  it('leaves the current project alone when nothing could be read', async () => {
    const editor = createEditor();
    const projects = new Projects(editor, memoryStorage());
    const before = projects.activeId;
    const result = await openProjectFiles(projects, [file('Broken.maddie', '', '[]')]);
    expect(result.opened).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(projects.activeId).toBe(before);
  });
});
