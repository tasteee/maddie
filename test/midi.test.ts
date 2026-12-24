import { describe, expect, it } from 'vitest';
import { createEditor, exportFilename, fromMidiFile, keySignature, parseKey, parseKeyText, sectionsFromMarkers, toMidiFile, type Section } from '../src/core';

/** Minimal SMF reader, just enough to check what we wrote. */
function readMidi(bytes: Uint8Array) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const str = (o: number) => String.fromCharCode(...bytes.slice(o, o + 4));
  expect(str(0)).toBe('MThd');
  const format = dv.getUint16(8);
  const ntracks = dv.getUint16(10);
  const ppq = dv.getUint16(12);
  let o = 14;
  const tracks: Array<Array<{ tick: number; status: number; data: number[] }>> = [];
  for (let t = 0; t < ntracks; t++) {
    expect(str(o)).toBe('MTrk');
    const len = dv.getUint32(o + 4);
    const end = o + 8 + len;
    o += 8;
    let tick = 0;
    const evs: Array<{ tick: number; status: number; data: number[] }> = [];
    const vlq = () => {
      let n = 0;
      let b: number;
      do {
        b = bytes[o++];
        n = (n << 7) | (b & 0x7f);
      } while (b & 0x80);
      return n;
    };
    while (o < end) {
      tick += vlq();
      const status = bytes[o++];
      if (status === 0xff) {
        const type = bytes[o++];
        const l = vlq();
        evs.push({ tick, status: 0xff00 | type, data: [...bytes.slice(o, o + l)] });
        o += l;
      } else {
        // Program change and channel pressure carry one data byte, the rest two.
        const size = (status & 0xf0) === 0xc0 || (status & 0xf0) === 0xd0 ? 1 : 2;
        evs.push({ tick, status, data: [...bytes.slice(o, o + size)] });
        o += size;
      }
    }
    tracks.push(evs);
  }
  return { format, ppq, tracks };
}

describe('midi export', () => {
  it('writes a type 1 file with tempo, time sig, key and notes', () => {
    const ed = createEditor({ doc: { key: parseKey('C minor'), tempo: [{ tick: 0, bpm: 124 }] } });
    ed.commands.add([
      { pitch: 60, start: 0, duration: 480, velocity: 1 },
      { pitch: 63, start: 480, duration: 240, velocity: 0.5 },
      { pitch: 67, start: 480, duration: 240, velocity: 0.5, muted: true },
    ]);
    const { format, ppq, tracks } = readMidi(toMidiFile(ed.doc));
    expect(format).toBe(1);
    expect(ppq).toBe(960);
    expect(tracks).toHaveLength(2);

    const tempo = tracks[0].find((e) => e.status === 0xff51)!;
    const us = (tempo.data[0] << 16) | (tempo.data[1] << 8) | tempo.data[2];
    expect(Math.round(60_000_000 / us)).toBe(124);
    expect(tracks[0].find((e) => e.status === 0xff58)!.data.slice(0, 2)).toEqual([4, 2]);
    expect(tracks[0].find((e) => e.status === 0xff59)!.data).toEqual([0xfd, 1]); // 3 flats, minor

    const notes = tracks[1].filter((e) => (e.status & 0xf0) === 0x90 || (e.status & 0xf0) === 0x80);
    expect(notes).toEqual([
      { tick: 0, status: 0x90, data: [60, 127] },
      { tick: 480, status: 0x80, data: [60, 0] }, // off before on at the same tick
      { tick: 480, status: 0x90, data: [63, 64] },
      { tick: 720, status: 0x80, data: [63, 0] },
    ]);
  });

  it('encodes long delta times as variable-length quantities', () => {
    const ed = createEditor();
    ed.commands.add([{ pitch: 60, start: 200_000, duration: 100, velocity: 0.8 }]);
    const { tracks } = readMidi(toMidiFile(ed.doc));
    expect(tracks[1].find((e) => e.status === 0x90)!.tick).toBe(200_000);
  });
});

describe('midi import', () => {
  const vlq = (n: number) => {
    const out = [n & 0x7f];
    while ((n >>= 7)) out.unshift((n & 0x7f) | 0x80);
    return out;
  };
  const file = (ppq: number, ...tracks: number[][]) => {
    const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
    const chunks = tracks.flatMap((t) => [0x4d, 0x54, 0x72, 0x6b, ...u32(t.length), ...t]);
    return new Uint8Array([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, tracks.length > 1 ? 1 : 0, 0, tracks.length, ppq >> 8, ppq & 0xff, ...chunks]);
  };

  it('round-trips an exported doc', () => {
    const ed = createEditor({ doc: { key: parseKey('A minor'), tempo: [{ tick: 0, bpm: 124 }] } });
    ed.commands.add([
      { pitch: 60, start: 0, duration: 480, velocity: 1 },
      { pitch: 64, start: 480, duration: 240, velocity: 0.5 },
    ]);
    const m = fromMidiFile(toMidiFile(ed.doc));
    expect(m.tempo).toEqual([{ tick: 0, bpm: 124 }]);
    expect(m.timeSignature).toEqual([{ tick: 0, numerator: 4, denominator: 4 }]);
    expect(m.key).toEqual({ root: 9, scale: 'minor' });
    expect(m.notes.map(({ pitch, start, duration }) => [pitch, start, duration])).toEqual([
      [60, 0, 480],
      [64, 480, 240],
    ]);
    expect(m.notes[1].velocity).toBeCloseTo(64 / 127);
  });

  it('handles running status, note-on velocity 0, and rescales ppq', () => {
    // ppq 96: C4 on, then running-status E4 on, both ended by note-on vel 0.
    const track = [
      ...vlq(0), 0x90, 60, 100,
      ...vlq(0), 64, 80, // running status
      ...vlq(48), 60, 0, // = note off
      ...vlq(48), 0x80, 64, 0,
      ...vlq(0), 0xff, 0x2f, 0,
    ];
    const m = fromMidiFile(file(96, track));
    expect(m.notes.map(({ pitch, start, duration }) => [pitch, start, duration])).toEqual([
      [64, 0, 960],
      [60, 0, 480],
    ]);
  });

  it('replaces notes in one undoable step', () => {
    const ed = createEditor();
    ed.commands.add([{ pitch: 72, start: 0, duration: 240, velocity: 0.5 }]);
    const src = createEditor({ doc: { tempo: [{ tick: 0, bpm: 90 }] } });
    src.commands.add([
      { pitch: 48, start: 0, duration: 960, velocity: 0.8 },
      { pitch: 50, start: 960, duration: 960, velocity: 0.8 },
    ]);
    ed.commands.importMidi(toMidiFile(src.doc));
    expect(ed.notes().map((n) => n.pitch)).toEqual([48, 50]);
    expect(ed.meta.tempo[0].bpm).toBe(90);
    ed.undo();
    expect(ed.notes().map((n) => n.pitch)).toEqual([72]);
    expect(ed.meta.tempo[0].bpm).toBe(120);
  });

  it('rejects non-MIDI input', () => {
    expect(() => fromMidiFile(new Uint8Array([1, 2, 3]))).toThrow('Not a MIDI file');
  });
});

describe('export filename', () => {
  it('is [key]-[scale]-[bpm]-DDMMYYYY-HHMM', () => {
    const date = new Date(2026, 9, 6, 9, 5);
    expect(exportFilename({ key: parseKey('C# harmonic minor'), tempo: [{ tick: 0, bpm: 124 }] }, date)).toBe('C#-HarmonicMinor-124-06102026-0905.mid');
    expect(exportFilename({ key: null, tempo: [{ tick: 0, bpm: 90.5 }] }, date)).toBe('90.5-06102026-0905.mid');
  });
});

describe('midi export for DAWs', () => {
  const section = (name: string, durationBars: number): Section => ({ id: name, name, color: 'red', durationBars });
  const textOf = (data: number[]) => new TextDecoder().decode(new Uint8Array(data));

  it('puts each track on its own channel, skipping drums, with a program change for its sound', () => {
    const ed = createEditor();
    ed.commands.add([{ pitch: 60, start: 0, duration: 480, velocity: 0.8 }]);
    const tracks = Array.from({ length: 10 }, (_, i) => ed.commands.addTrack({ name: `T${i + 2}`, notes: [{ pitch: 40 + i, start: 0, duration: 480, velocity: 0.8 }] }));
    ed.commands.setTrackRoute(tracks[0].id, { kind: 'sound', soundId: 'gm-bass' });
    ed.commands.setTrackRoute(tracks[1].id, { kind: 'midi', portId: null, channel: 5 });
    const midi = readMidi(toMidiFile(ed.doc, { defaultSoundId: 'piano' }));
    const channelOf = (track: number) => midi.tracks[track].find((e) => (e.status & 0xf0) === 0x90)!.status & 0x0f;
    const programOf = (track: number) => midi.tracks[track].find((e) => (e.status & 0xf0) === 0xc0)?.data[0];
    const channels = midi.tracks.slice(1).map((_, i) => channelOf(i + 1));
    expect(channels[2]).toBe(5); // routed to MIDI channel 5
    expect(new Set(channels).size).toBe(11);
    expect(channels).not.toContain(9); // channel 10 is left for drums
    expect(programOf(1)).toBe(0); // follows the project's piano
    expect(programOf(2)).toBe(32); // acoustic bass
    expect(programOf(3)).toBeUndefined(); // an external synth picks its own sound
    expect(midi.tracks[1].find((e) => (e.status & 0xf0) === 0xc0)!.status & 0x0f).toBe(channels[0]);
  });

  it('keeps the channel an imported part came in on', () => {
    const ed = createEditor();
    ed.commands.add([{ pitch: 60, start: 0, duration: 480, velocity: 0.8, channel: 3 }]);
    const midi = readMidi(toMidiFile(ed.doc));
    expect(midi.tracks[1].find((e) => (e.status & 0xf0) === 0x90)!.status).toBe(0x93);
  });

  it('writes a marker at the start of each section and ends the first track with the last section', () => {
    const ed = createEditor({ doc: { sections: [section('Intro', 4), section('Verse', 8), section('Chorus', 8)] } });
    ed.commands.add([{ pitch: 60, start: 0, duration: 480, velocity: 0.8 }]);
    const midi = readMidi(toMidiFile(ed.doc));
    const bar = 960 * 4;
    const markers = midi.tracks[0].filter((e) => e.status === 0xff06).map((e) => [e.tick, textOf(e.data)]);
    expect(markers).toEqual([[0, 'Intro'], [4 * bar, 'Verse'], [12 * bar, 'Chorus']]);
    expect(midi.tracks[0].find((e) => e.status === 0xff2f)!.tick).toBe(20 * bar);
  });

  it('round-trips sections and their lengths through export and import', () => {
    const src = createEditor({ doc: { sections: [section('Intro', 4), section('Verse', 8), section('Chorus', 6)] } });
    src.commands.add([{ pitch: 60, start: 0, duration: 480, velocity: 0.8 }]);
    const ed = createEditor();
    ed.commands.importMidi(toMidiFile(src.doc));
    expect(ed.meta.sections.map(({ name, durationBars }) => [name, durationBars])).toEqual([['Intro', 4], ['Verse', 8], ['Chorus', 6]]);
  });

  it('builds sections from markers snapped to bars, with one before a late first marker', () => {
    const bar = 960 * 4;
    const sections = sectionsFromMarkers({
      markers: [{ tick: 2 * bar + 30, name: 'Verse' }, { tick: 6 * bar - 20, name: 'Hook' }],
      conductorEnd: 0,
      notes: [{ pitch: 60, start: 9 * bar, duration: 100, velocity: 0.5 }],
      timeSignature: [{ tick: 0, numerator: 4, denominator: 4 }],
    }, 960);
    expect(sections.map(({ name, durationBars }) => [name, durationBars])).toEqual([['Section', 2], ['Verse', 4], ['Hook', 4]]);
    expect(sectionsFromMarkers({ markers: [], conductorEnd: 0, notes: [], timeSignature: [] }, 960)).toEqual([]);
  });

  it('keeps the exact key, and gives every scale a key signature', () => {
    const doc = createEditor({ doc: { key: parseKey('E harmonic minor') } }).doc;
    const midi = readMidi(toMidiFile(doc));
    expect(midi.tracks[0].find((e) => e.status === 0xff59)!.data).toEqual([1, 1]); // E minor: one sharp
    expect(textOf(midi.tracks[0].find((e) => e.status === 0xff01)!.data)).toBe('maddie:key=E harmonicMinor');
    expect(fromMidiFile(toMidiFile(doc)).key).toEqual({ root: 4, scale: 'harmonicMinor' });

    expect(keySignature({ root: 2, scale: 'dorian' })).toEqual([0, 0]); // D Dorian reads as C major
    expect(keySignature({ root: 7, scale: 'mixolydian' })).toEqual([0, 0]);
    expect(keySignature({ root: 1, scale: 'major' })).toEqual([7, 0]); // C♯ major, not D♭
    expect(keySignature({ root: 10, scale: 'minor' })).toEqual([7, 1]); // A♯ minor, not B♭
    expect(keySignature({ root: 9, scale: 'majorPentatonic' })).toEqual([3, 0]);
    expect(parseKeyText('maddie:key=C# lydian')).toEqual({ root: 1, scale: 'lydian' });
    expect(parseKeyText('maddie:key=C# nope')).toBeNull();
    expect(parseKeyText('something else')).toBeNull();
  });
});

describe('midi import of damaged or unusual files', () => {
  const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  const header = (format: number, ntracks: number, ppq = 96) => [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, format, 0, ntracks, ppq >> 8, ppq & 0xff];
  const chunk = (bytes: number[], length = bytes.length) => [0x4d, 0x54, 0x72, 0x6b, ...u32(length), ...bytes];
  const note = [0, 0x90, 60, 100, 48, 0x80, 60, 0];
  const end = [0, 0xff, 0x2f, 0];

  it('ignores a tempo of 0 instead of making the bpm Infinity', () => {
    const m = fromMidiFile(new Uint8Array([...header(0, 1), ...chunk([0, 0xff, 0x51, 3, 0, 0, 0, ...note, ...end])]));
    expect(m.tempo).toEqual([{ tick: 0, bpm: 120 }]);
  });

  it('keeps tempos inside 20 to 400 BPM', () => {
    // 1 microsecond per quarter would be 60,000,000 BPM.
    const m = fromMidiFile(new Uint8Array([...header(0, 1), ...chunk([0, 0xff, 0x51, 3, 0, 0, 1, ...note, ...end])]));
    expect(m.tempo[0].bpm).toBe(400);
  });

  it('skips a time signature with an impossible denominator', () => {
    const m = fromMidiFile(new Uint8Array([...header(0, 1), ...chunk([0, 0xff, 0x58, 4, 4, 40, 24, 8, ...note, ...end])]));
    expect(m.timeSignature).toEqual([{ tick: 0, numerator: 4, denominator: 4 }]);
  });

  it('rejects format 2 files', () => {
    expect(() => fromMidiFile(new Uint8Array([...header(2, 1), ...chunk([...note, ...end])]))).toThrow('Format 2');
  });

  it('rejects data bytes above 127', () => {
    expect(() => fromMidiFile(new Uint8Array([...header(0, 1), ...chunk([0, 0x90, 60, 0x80 | 100, ...end])]))).toThrow('above 127');
  });

  it('keeps the notes before a file that ends partway through a track', () => {
    const bytes = [...note, 0, 0x90, 64];
    const m = fromMidiFile(new Uint8Array([...header(0, 1), ...chunk(bytes, bytes.length + 20)]));
    expect(m.isTruncated).toBe(true);
    expect(m.notes.map((n) => n.pitch)).toEqual([60]);
  });

  it('counts the controller, pitch bend and program events it reads past', () => {
    // Program 5, sustain down, a centered bend (no change), then a real bend.
    const track = [0, 0xc0, 5, 0, 0xb0, 64, 127, 0, 0xe0, 0, 64, 0, 0xe0, 0, 80, ...note, ...end];
    const m = fromMidiFile(new Uint8Array([...header(0, 1), ...chunk(track)]));
    expect(m.skipped).toMatchObject({ programChanges: 1, controllers: 1, sustain: 1, pitchBends: 1 });
    expect(m.isTruncated).toBe(false);
    expect(m.notes).toHaveLength(1);
  });

  it('reads a note-less file without notes', () => {
    const m = fromMidiFile(new Uint8Array([...header(0, 1), ...chunk([...end])]));
    expect(m.notes).toEqual([]);
    expect(m.tracks).toEqual([]);
  });
});
