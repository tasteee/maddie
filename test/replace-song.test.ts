import { describe, expect, it } from 'vitest';
import { createEditor, type MaddieDoc } from '../src/core';

const note = (id: string, pitch: number, start: number) => ({ id, pitch, start, duration: 480, velocity: 0.8 });

function song(): MaddieDoc {
  return {
    version: 1, ppq: 960, tempo: [{ tick: 0, bpm: 120 }], timeSignature: [{ tick: 0, numerator: 4, denominator: 4 }], key: null, sections: [],
    tracks: [
      { id: 'a', name: 'Keys', notes: [note('n1', 60, 0), note('n2', 64, 480)] },
      { id: 'b', name: 'Bass', gain: 0.5, notes: [note('n3', 36, 0)] },
    ],
  };
}

describe('replaceSong', () => {
  it('makes the song match in one undo step', () => {
    const editor = createEditor({ doc: song() });
    const next = structuredClone(editor.doc) as MaddieDoc;
    next.tempo = [{ tick: 0, bpm: 90 }];
    next.key = { root: 9, scale: 'minor' };
    next.tracks[0].notes = [{ ...next.tracks[0].notes[0], pitch: 62 }, note('n4', 67, 960)];
    next.tracks[1] = { ...next.tracks[1], gain: undefined, muted: true };
    next.tracks.push({ id: 'c', name: 'Lead', notes: [note('n5', 72, 0)] });
    editor.commands.replaceSong(next, 'Claude: edit');
    expect(editor.doc.tempo[0].bpm).toBe(90);
    expect(editor.doc.key).toEqual({ root: 9, scale: 'minor' });
    expect(editor.doc.tracks.map((track) => track.id)).toEqual(['a', 'b', 'c']);
    expect(editor.doc.tracks[0].notes.map((n) => [n.id, n.pitch])).toEqual([['n1', 62], ['n4', 67]]);
    expect(editor.doc.tracks[1].muted).toBe(true);
    expect(editor.doc.tracks[1].gain).toBeUndefined();
    expect(editor.history.canUndo).toBe(true);
    editor.undo();
    expect(editor.doc).toEqual(song());
    expect(editor.history.canUndo).toBe(false);
  });

  it('removes and reorders tracks, and keeps notes exact even where they overlap', () => {
    const editor = createEditor({ doc: song() });
    const next = structuredClone(editor.doc) as MaddieDoc;
    next.tracks = [{ ...next.tracks[1], notes: [note('n3', 36, 0), note('n6', 36, 240)] }];
    editor.commands.replaceSong(next);
    expect(editor.doc.tracks.map((track) => track.id)).toEqual(['b']);
    expect(editor.doc.tracks[0].notes.map((n) => [n.id, n.start, n.duration])).toEqual([['n3', 0, 480], ['n6', 240, 480]]);
    const order = structuredClone(song());
    order.tracks.reverse();
    editor.commands.replaceSong(order);
    expect(editor.doc.tracks.map((track) => track.id)).toEqual(['b', 'a']);
    editor.undo();
    editor.undo();
    expect(editor.doc).toEqual(song());
  });

  it('refuses a song with other timing', () => {
    const editor = createEditor({ doc: song() });
    expect(() => editor.commands.replaceSong({ ...song(), ppq: 480 })).toThrow(/timing/);
  });
});
