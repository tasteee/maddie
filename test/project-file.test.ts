import { describe, expect, it } from 'vitest';
import { createDoc, createEditor, type MaddieDoc } from '../src/core';
import { parseProject, readProject, type MaddieProject } from '../src/app/project-file';

const project = (edit: (doc: MaddieDoc) => void = () => {}): string => {
  const doc = createDoc();
  edit(doc);
  const file: MaddieProject = { format: 'maddie', version: 1, name: 'Checked', doc };
  return JSON.stringify(file);
};

describe('.maddie files from outside the app', () => {
  it('opens a project Maddie wrote', () => {
    const editor = createEditor();
    editor.commands.add([{ pitch: 60, start: 0, duration: 480, velocity: 0.8 }]);
    const file: MaddieProject = { format: 'maddie', version: 1, name: 'Mine', doc: editor.doc };
    expect(parseProject(JSON.stringify(file)).doc.tracks[0].notes).toHaveLength(1);
  });

  it('rejects a timing resolution far above what Maddie writes', () => {
    expect(() => parseProject(project((doc) => { doc.ppq = 1_000_000; }))).toThrow('ticks per beat');
  });

  it('rejects tempos outside 20 to 400 BPM', () => {
    expect(() => parseProject(project((doc) => { doc.tempo = [{ tick: 0, bpm: 900 }]; }))).toThrow('900 BPM');
    expect(() => parseProject(project((doc) => { doc.tempo = [{ tick: 0, bpm: 5 }]; }))).toThrow('5 BPM');
  });

  it('rejects a time signature whose beat is not a power of two', () => {
    expect(() => parseProject(project((doc) => { doc.timeSignature = [{ tick: 0, numerator: 7, denominator: 6 }]; }))).toThrow('7/6');
  });

  it('rejects two notes with the same id in different tracks', () => {
    const json = project((doc) => {
      doc.tracks[0].notes.push({ id: 'same', pitch: 60, start: 0, duration: 480, velocity: 0.8 });
      doc.tracks.push({ ...doc.tracks[0], id: 'second', notes: [{ id: 'same', pitch: 62, start: 0, duration: 480, velocity: 0.8 }] });
    });
    expect(() => parseProject(json)).toThrow('share the id');
  });

  it('keeps opening saved projects that only fail the outside-file checks', () => {
    // A library saved before these checks may hold such a project: it must not be dropped.
    const json = project((doc) => { doc.tempo = [{ tick: 0, bpm: 900 }]; });
    expect(readProject(JSON.parse(json)).doc.tempo[0].bpm).toBe(900);
  });
});
