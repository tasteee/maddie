import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  barsInRange,
  buildRowMap,
  createEditor,
  detectKey,
  formatKey,
  formatBBT,
  fromMidiVelocity,
  gridTicks,
  gridTicksInRange,
  nearestInScale,
  parseKey,
  remapVelocities,
  secondsToTicks,
  snapTick,
  ticksToSeconds,
  toMidiVelocity,
  transposeDegrees,
} from '../src/core';
import { demoSong } from '../src/app/demo-song';

const PPQ = 960;

describe('music', () => {
  it('converts velocity at the edges', () => {
    expect(toMidiVelocity(1)).toBe(127);
    expect(toMidiVelocity(0)).toBe(1);
    expect(fromMidiVelocity(127)).toBe(1);
  });

  it('parses grids', () => {
    expect(gridTicks('1/16', PPQ)).toBe(240);
    expect(gridTicks('1/8T', PPQ)).toBe(320);
    expect(gridTicks('1/8.', PPQ)).toBe(720);
    expect(gridTicks('auto', PPQ)).toBeNull();
  });

  it('snaps', () => {
    expect(snapTick(130, 240)).toBe(240);
    expect(snapTick(110, 240)).toBe(0);
    expect(snapTick(239, 240, [], 'floor')).toBe(0);
  });

  it('keeps dotted grid positions aligned with snapping across a bar line', () => {
    const grid = gridTicks('1/4.', PPQ)!;
    const sigs = [{ tick: 0, numerator: 4, denominator: 4 }, { tick: PPQ * 8, numerator: 6, denominator: 8 }];
    const secondBar = [...gridTicksInRange(PPQ * 4, PPQ * 8, grid, sigs[0].tick)];
    expect(secondBar).toEqual([4320, 5760, 7200]);
    expect(secondBar.map((tick) => snapTick(tick, grid, sigs))).toEqual(secondBar);
    expect([...gridTicksInRange(PPQ * 8, PPQ * 11, grid, sigs[1].tick)]).toEqual([7680, 9120]);
  });

  it('parses keys and moves by scale degree', () => {
    const key = parseKey('C minor')!;
    expect(key).toEqual({ root: 0, scale: 'minor' });
    expect(parseKey('F# dorian')).toEqual({ root: 6, scale: 'dorian' });
    expect(nearestInScale(64, key)).toBe(65); // E → F (tie goes up)
    expect(transposeDegrees(60, 2, key)).toBe(63); // C → E♭
    expect(transposeDegrees(60, -1, key)).toBe(58); // C → B♭
  });

  it('converts ticks ↔ seconds through tempo changes', () => {
    const tempo = [
      { tick: 0, bpm: 120 },
      { tick: PPQ * 4, bpm: 60 },
    ];
    expect(ticksToSeconds(PPQ * 4, tempo, PPQ)).toBeCloseTo(2);
    expect(ticksToSeconds(PPQ * 5, tempo, PPQ)).toBeCloseTo(3);
    expect(secondsToTicks(3, tempo, PPQ)).toBeCloseTo(PPQ * 5);
  });

  it('lists bars across time signature changes', () => {
    const sigs = [
      { tick: 0, numerator: 4, denominator: 4 },
      { tick: PPQ * 8, numerator: 3, denominator: 4 },
    ];
    const bars = barsInRange(0, PPQ * 14, sigs, PPQ);
    expect(bars.map((b) => b.index)).toEqual([1, 2, 3, 4]);
    expect(bars[3].tick).toBe(PPQ * 11);
    expect(formatBBT(PPQ * 9, sigs, PPQ)).toBe('3.2.1');
  });

  it('folds rows to the scale', () => {
    const map = buildRowMap({ fold: 'scale', key: parseKey('C major') });
    expect(map.length).toBe(75);
    expect(map.rowOf(61)).toBeNull();
    expect(map.virtual[61]).toBe(map.rowOf(62)! + 0.5);
  });

  it('never folds away a pitch that has notes', () => {
    const map = buildRowMap({ fold: 'scale', key: parseKey('C minor'), used: [64] });
    expect(map.rowOf(64)).not.toBeNull();
    expect(map.rows.find((r) => r.pitch === 64)!.inScale).toBe(false);
  });
});

describe('editor', () => {
  const note = (pitch: number, start: number) => ({ pitch, start, duration: 240, velocity: 0.8 });

  it('folds to pitches from the active track or the whole project', () => {
    const ed = createEditor({ doc: { tracks: [
      { id: 'lead', notes: [{ id: 'a', ...note(60, 0) }, { id: 'b', ...note(67, 240) }] },
      { id: 'bass', notes: [{ id: 'c', ...note(48, 0) }] },
      { id: 'empty', notes: [] },
    ] } });
    const pitches = () => ed.rowMap.rows.map(({ pitch }) => pitch);
    ed.setView({ fold: 'track' });
    expect(pitches()).toEqual([67, 60]);
    ed.setActiveTrack('bass');
    expect(pitches()).toEqual([48]);
    ed.setActiveTrack('empty');
    // Nothing to fold to on an empty track, so the fold turns off.
    expect(ed.view.fold).toBe('none');
    expect(ed.rowMap.length).toBe(128);
    ed.setView({ fold: 'used' });
    expect(pitches()).toEqual([67, 60, 48]);
    ed.setActiveTrack('lead');
    expect(pitches()).toEqual([67, 60, 48]);
  });

  it('refuses to fold to notes that are not there, so the first note never collapses the view', () => {
    const ed = createEditor({ doc: { tracks: [{ id: 'lead', notes: [] }, { id: 'bass', notes: [] }] } });
    expect(ed.canFold('track')).toBe(false);
    expect(ed.canFold('used')).toBe(false);
    ed.setView({ fold: 'track' });
    expect(ed.view.fold).toBe('none');
    ed.setView({ fold: 'used' });
    expect(ed.view.fold).toBe('none');
    ed.commands.add([note(60, 0)]);
    expect(ed.view.fold).toBe('none');
    expect(ed.rowMap.length).toBe(128);
    expect(ed.canFold('track')).toBe(true);
    ed.setActiveTrack('bass');
    expect(ed.canFold('track')).toBe(false);
    expect(ed.canFold('used')).toBe(true);
  });

  it('turns a fold to notes off when the last note goes', () => {
    const ed = createEditor({ doc: { tracks: [{ id: 'lead', notes: [{ id: 'a', ...note(60, 0) }] }] } });
    ed.setView({ fold: 'track' });
    expect(ed.view.fold).toBe('track');
    ed.commands.delete(['a']);
    expect(ed.view.fold).toBe('none');
    ed.undo();
    expect(ed.notes()).toHaveLength(1);
    ed.setView({ fold: 'used' });
    ed.redo();
    expect(ed.view.fold).toBe('none');
  });

  it('adds, moves and undoes', () => {
    const ed = createEditor();
    const [a] = ed.commands.add([note(60, 0)]);
    ed.commands.move([a.id], { ticks: 240, pitches: 2 });
    expect(ed.getNote(a.id)).toMatchObject({ start: 240, pitch: 62 });
    ed.undo();
    expect(ed.getNote(a.id)).toMatchObject({ start: 0, pitch: 60 });
    ed.undo();
    expect(ed.notes()).toHaveLength(0);
    ed.redo();
    ed.redo();
    expect(ed.getNote(a.id)).toMatchObject({ start: 240, pitch: 62 });
  });

  it('coalesces a gesture into one undo step', () => {
    const ed = createEditor();
    const [a] = ed.commands.add([note(60, 0)]);
    for (let i = 1; i <= 5; i++) ed.commands.setVelocity([a.id], { value: i / 10 }, { gestureId: 'g1' });
    ed.undo();
    expect(ed.getNote(a.id)!.velocity).toBe(0.8);
  });

  it('lets beforechange veto an edit', () => {
    const ed = createEditor();
    ed.on('beforechange', (e) => e.preventDefault());
    ed.commands.add([note(60, 0)]);
    expect(ed.notes()).toHaveLength(0);
    expect(ed.history.canUndo).toBe(false);
  });

  it('restores selection with undo', () => {
    const ed = createEditor();
    const [a, b] = ed.commands.add([note(60, 0), note(62, 240)]);
    ed.select([a.id]);
    ed.commands.delete();
    expect(ed.selection.size).toBe(0);
    ed.undo();
    expect([...ed.selection]).toEqual([a.id]);
    expect(ed.getNote(b.id)).toBeTruthy();
  });

  it('queries notes by range', () => {
    const ed = createEditor();
    ed.commands.add([note(60, 0), note(62, 960), { ...note(64, 0), duration: 4000 }]);
    expect(ed.notesInRange(1000, 1100).map((n) => n.pitch).sort()).toEqual([62, 64]);
  });

  it('duplicates after the selection and pastes at the cursor', () => {
    const ed = createEditor();
    ed.commands.add([note(60, 0), note(64, 240)]);
    const copies = ed.commands.duplicate();
    expect(copies.map((n) => n.start)).toEqual([480, 720]);
    ed.commands.copy();
    ed.setView({ cursor: 3840 });
    expect(ed.commands.paste().map((n) => n.start)).toEqual([3840, 4080]);
  });

  it('quantizes with strength', () => {
    const ed = createEditor();
    const [a] = ed.commands.add([note(60, 100)]);
    ed.commands.quantize([a.id], { grid: 240, strength: 0.5 });
    expect(ed.getNote(a.id)!.start).toBe(50);
  });

  it('quantizes note ends alone, keeping each start', () => {
    const ed = createEditor();
    const [a, b] = ed.commands.add([{ ...note(60, 50), duration: 400 }, { ...note(62, 500), duration: 30 }]);
    ed.commands.quantize([a.id, b.id], { grid: 240, starts: false, ends: true });
    expect(ed.getNote(a.id)).toMatchObject({ start: 50, duration: 430 }); // end 450 → 480
    expect(ed.getNote(b.id)).toMatchObject({ start: 500, duration: 220 }); // end 530 would round back to 480, so the next line, 720
  });

  it('quantizes starts and ends together', () => {
    const ed = createEditor();
    const [a] = ed.commands.add([{ ...note(60, 250), duration: 200 }]);
    ed.commands.quantize([a.id], { grid: 240, ends: true });
    expect(ed.getNote(a.id)).toMatchObject({ start: 240, duration: 240 });
  });

  it('leaves notes alone when neither starts nor ends are on', () => {
    const ed = createEditor();
    const [a] = ed.commands.add([note(60, 100)]);
    ed.commands.quantize([a.id], { grid: 240, starts: false, ends: false });
    expect(ed.getNote(a.id)!.start).toBe(100);
  });

  it('quantizes with the saved Quantize settings', () => {
    const ed = createEditor();
    const [a] = ed.commands.add([{ ...note(60, 130), duration: 100 }]);
    ed.setView({ quantizeGrid: '1/16', quantizeStrength: 100, quantizeStarts: false, quantizeEnds: true });
    ed.commands.quantizeWithSettings([a.id]);
    expect(ed.getNote(a.id)).toMatchObject({ start: 130, duration: 110 }); // end 230 → 240 on the 1/16 grid
  });

  it('transposes by scale degree', () => {
    const ed = createEditor({ doc: { key: parseKey('C major') } });
    const [a] = ed.commands.add([note(60, 0)]);
    ed.commands.transpose([a.id], { degrees: 2 });
    expect(ed.getNote(a.id)!.pitch).toBe(64);
  });

  it('stretches the selection as one block', () => {
    const ed = createEditor();
    const notes = ed.commands.add([0, 1, 2, 3].map((i) => note(60, 960 + i * 240)));
    ed.commands.stretch(undefined, 2);
    expect(notes.map((n) => ed.getNote(n.id)!.start)).toEqual([960, 1440, 1920, 2400]);
    expect(notes.map((n) => ed.getNote(n.id)!.duration)).toEqual([480, 480, 480, 480]);
    ed.commands.stretch(undefined, 0.5);
    expect(notes.map((n) => ed.getNote(n.id)!.start)).toEqual([960, 1200, 1440, 1680]);
    expect(notes.map((n) => ed.getNote(n.id)!.duration)).toEqual([240, 240, 240, 240]);
  });

  it('humanizes within bounds', () => {
    const ed = createEditor();
    const notes = ed.commands.add(Array.from({ length: 20 }, (_, i) => note(60, 960 + i * 240)));
    ed.commands.humanize(undefined, { timing: 30, velocity: 0.1 });
    notes.forEach((n) => {
      const h = ed.getNote(n.id)!;
      expect(Math.abs(h.start - n.start)).toBeLessThanOrEqual(30);
      expect(Math.abs(h.velocity - n.velocity)).toBeLessThanOrEqual(0.1 + 1e-9);
    });
    ed.undo();
    expect(ed.getNote(notes[0].id)!.start).toBe(960);
  });

  it('humanize never moves notes before the floor it is given', () => {
    const ed = createEditor();
    const notes = ed.commands.add([note(60, 960), note(62, 970), note(64, 1200)]);
    // Every jitter pulls as early as it can.
    ed.commands.humanize(undefined, { timing: 60, earliest: 960, random: () => 0 });
    expect(notes.map((n) => ed.getNote(n.id)!.start)).toEqual([960, 960, 1140]);
  });
});

describe('velocity range', () => {
  const n = (id: string, velocity: number, start = 0) => ({ id, pitch: 60, start, duration: 1, velocity });
  it('rescales a spread into the new range', () => {
    const out = remapVelocities([n('a', 0.4), n('b', 0.5), n('c', 0.6)], 0.4, 0.5);
    expect(out.map((c) => +c.velocity.toFixed(3))).toEqual([0.4, 0.45, 0.5]);
  });
  it('ramps equal velocities by time', () => {
    const out = remapVelocities([n('b', 0.5, 2), n('a', 0.5, 1), n('c', 0.5, 3)], 0.2, 0.4);
    expect(Object.fromEntries(out.map((c) => [c.id, +c.velocity.toFixed(3)]))).toEqual({ a: 0.2, b: 0.3, c: 0.4 });
  });
  it('sets a single value', () => {
    expect(remapVelocities([n('a', 0.1), n('b', 0.9)], 0.7, 0.7).map((c) => c.velocity)).toEqual([0.7, 0.7]);
  });
});

describe('computer keyboard', () => {
  beforeEach(() => vi.stubGlobal('requestAnimationFrame', () => 0));
  afterEach(() => vi.unstubAllGlobals());

  it.each([false, true])('zooms with = and − and leaves the octave alone (keyboard on: %s)', async (computerKeyboard) => {
    const { computerKeyDown } = await import('../src/engine/computer-keyboard');
    const { defaultKeymap, HeldShortcuts } = await import('../src/engine/keymap');
    const ed = createEditor();
    ed.setView({ computerKeyboard });
    const { keyboardBase, pxPerTick } = ed.view;
    const shortcuts = new HeldShortcuts(ed, () => defaultKeymap);
    const press = (key: string, code: string) => {
      const event = { key, code, repeat: false, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false } as KeyboardEvent;
      shortcuts.keyDown(event, () => computerKeyDown(ed, event));
      shortcuts.keyUp(event);
    };
    press('=', 'Equal');
    expect(ed.view.pxPerTick).toBeGreaterThan(pxPerTick);
    press('-', 'Minus');
    expect(ed.view.pxPerTick).toBeCloseTo(pxPerTick);
    press('+', 'NumpadAdd');
    expect(ed.view.pxPerTick).toBeGreaterThan(pxPerTick);
    expect(ed.view.keyboardBase).toBe(keyboardBase);
  });

  it('lays the letter keys out from the Z row up', async () => {
    const { KEY_OFFSETS } = await import('../src/engine/computer-keyboard');
    expect(KEY_OFFSETS.get('KeyZ')).toBe(0);
    expect(KEY_OFFSETS.get('KeyX')).toBe(1);
    expect(KEY_OFFSETS.get('KeyA')).toBe(7); // row above continues where Z row ended
    expect(KEY_OFFSETS.get('KeyQ')).toBe(16);
    expect([...KEY_OFFSETS.keys()]).toHaveLength(26);
    expect([...KEY_OFFSETS.keys()].every((code) => /^Key[A-Z]$/.test(code))).toBe(true);
  });
});

describe('computer keyboard mapping', () => {
  it('maps each key to a semitone by default', async () => {
    const { pitchForOffset } = await import('../src/engine/computer-keyboard');
    const ed = createEditor();
    ed.transact('key', (tx) => tx.setMeta('key', { root: 2, scale: 'minor' }));
    expect([0, 1, 2, 3].map((o) => pitchForOffset(ed, o))).toEqual([36, 37, 38, 39]);
  });
  it('maps keys to scale steps from the tonic when scale mode is on', async () => {
    const { pitchForOffset, keyLabelsByPitch } = await import('../src/engine/computer-keyboard');
    const ed = createEditor();
    ed.transact('key', (tx) => tx.setMeta('key', { root: 2, scale: 'minor' })); // D minor
    ed.setView({ keyboardScale: true });
    // D E F G A B♭ C D
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((o) => pitchForOffset(ed, o))).toEqual([38, 40, 41, 43, 45, 46, 48, 50]);
    expect(keyLabelsByPitch(ed).get(38)).toBe('Z');
    expect(keyLabelsByPitch(ed).has(39)).toBe(false);
  });
  it('falls back to semitones with no key', async () => {
    const { pitchForOffset } = await import('../src/engine/computer-keyboard');
    const ed = createEditor();
    ed.setView({ keyboardScale: true });
    expect(pitchForOffset(ed, 1)).toBe(37);
  });
});

describe('pitch nudge through folds', () => {
  const setup = (fold: 'scale' | 'used') => {
    const ed = createEditor();
    ed.transact('key', (tx) => tx.setMeta('key', { root: 0, scale: 'major' })); // C major
    ed.setView({ fold });
    return ed;
  };

  it('scale fold: steps to the next scale note', () => {
    const ed = setup('scale');
    const [n] = ed.commands.add([{ pitch: 64, start: 0, duration: 120, velocity: 0.8 }]); // E4
    ed.commands.nudgePitch([n.id], 1);
    expect(ed.getNote(n.id)!.pitch).toBe(65); // F4
    ed.commands.nudgePitch([n.id], 1);
    expect(ed.getNote(n.id)!.pitch).toBe(67); // G4, skips F♯
  });
  it('scale fold: an off-scale note steps onto the scale', () => {
    const ed = setup('scale');
    const [n] = ed.commands.add([{ pitch: 61, start: 0, duration: 120, velocity: 0.8 }]); // C♯4
    ed.commands.nudgePitch([n.id], 1);
    expect(ed.getNote(n.id)!.pitch).toBe(62);
    ed.commands.nudgePitch([n.id], -1);
    expect(ed.getNote(n.id)!.pitch).toBe(60);
  });
  it('used fold: moves between used rows, blocked at the edge', () => {
    const ed = setup('used');
    const [a, , c] = ed.commands.add([
      { pitch: 60, start: 0, duration: 120, velocity: 0.8 },
      { pitch: 67, start: 0, duration: 120, velocity: 0.8 },
      { pitch: 72, start: 480, duration: 120, velocity: 0.8 },
    ]);
    ed.setView({ fold: 'used' }); // folding to notes needs notes first
    ed.commands.nudgePitch([a.id], 1);
    expect(ed.getNote(a.id)!.pitch).toBe(67);
    // Top row selected with another: nothing has room above, so nothing moves.
    ed.commands.nudgePitch([a.id, c.id], 1);
    expect(ed.getNote(a.id)!.pitch).toBe(67);
    expect(ed.getNote(c.id)!.pitch).toBe(72);
  });
});

describe('pitch nudge audition', () => {
  it('plays the moved chord, cuts the previous one, stops after 0.5s', async () => {
    const { vi } = await import('vitest');
    vi.useFakeTimers();
    const log: string[] = [];
    const ed = createEditor({
      output: { noteOn: (e) => log.push(`on ${e.pitch}`), noteOff: (e) => log.push(`off ${e.pitch}`), allNotesOff: () => {} },
    });
    const chord = ed.commands.add([60, 64, 67].map((pitch) => ({ pitch, start: 0, duration: 480, velocity: 0.8 })));
    ed.commands.nudgePitch(chord.map((n) => n.id), 1);
    expect(log).toEqual(['on 61', 'on 65', 'on 68']);
    log.length = 0;
    ed.commands.nudgePitch(chord.map((n) => n.id), 1);
    expect(log).toEqual(['off 61', 'off 65', 'off 68', 'on 62', 'on 66', 'on 69']);
    log.length = 0;
    vi.advanceTimersByTime(500);
    expect(log).toEqual(['off 62', 'off 66', 'off 69']);
    vi.useRealTimers();
  });
});

describe('detectKey', () => {
  const mk = (pitches: number[], dur = 480) => pitches.map((pitch, i) => ({ pitch, start: i * dur, duration: dur }));

  it('finds C major from a C major scale and cadence', () => {
    const g = detectKey(mk([60, 62, 64, 65, 67, 69, 71, 72, 67, 60]))!;
    expect(formatKey(g.key)).toBe('C Major');
    expect(g.fit).toBe(1);
  });

  it('finds A minor from the relative minor notes', () => {
    const g = detectKey(mk([45, 57, 60, 64, 62, 60, 59, 57, 52, 57]))!;
    expect(formatKey(g.key)).toBe('A Minor');
  });

  it('prefers harmonic minor when the raised 7th shows up', () => {
    const g = detectKey(mk([45, 57, 59, 60, 62, 64, 65, 68, 69, 64, 57]))!;
    expect(formatKey(g.key)).toBe('A Harmonic Minor');
    expect(g.outside).toBe(0);
  });

  it('picks the closest scale when nothing fits perfectly', () => {
    const g = detectKey(mk([60, 62, 64, 65, 67, 69, 71, 72, 60, 61]))!;
    expect(g.key.root).toBe(0);
    expect(g.outside).toBe(1);
    expect(g.fit).toBeLessThan(1);
  });

  it('finds C minor in the demo song (not its relative major)', () => {
    expect(formatKey(detectKey(demoSong())!.key)).toBe('C Minor');
  });

  it('prefers major over a mode that fits equally well', () => {
    // The C major note set, centered on D, would read as D Dorian without the major/minor head start.
    const g = detectKey(mk([62, 64, 65, 67, 69, 71, 72, 74, 69, 62]))!;
    expect(['major', 'minor']).toContain(g.key.scale);
  });

  it('prefers major or minor over a pentatonic that fits equally well', () => {
    const g = detectKey(mk([60, 62, 64, 67, 69, 67, 64, 62, 60]))!;
    expect(['major', 'minor']).toContain(g.key.scale);
  });

  it('returns null with no notes', () => {
    expect(detectKey([])).toBeNull();
  });
});

describe('transport', () => {
  it('starts at the earliest selected section and returns to the insert marker on stop', async () => {
    vi.useFakeTimers();
    const played: { pitch: number; duration?: number }[] = [];
    const audioContext = { currentTime: 1, state: 'running', outputLatency: 0 } as unknown as AudioContext;
    const ed = createEditor({
      audioContext,
      doc: { sections: ['intro', 'verse', 'outro'].map((id) => ({ id, name: id, durationBars: 1, color: 'blue' })) },
      output: { noteOn: ({ note, duration }) => played.push({ pitch: note.pitch, duration }), noteOff: () => {}, allNotesOff: () => {} },
    });
    ed.transport.setMetronome({ enabled: false });
    try {
      ed.commands.add([{ pitch: 67, start: PPQ * 4, duration: PPQ, velocity: 0.8 }]);
      ed.setInsertMarker(PPQ);
      ed.transport.setLoop({ enabled: true, start: PPQ, end: PPQ * 2 });
      ed.sections.select(['outro', 'verse']);
      await ed.transport.toggle();
      expect(ed.transport.position).toBe(PPQ * 4);
      expect(played).toEqual([{ pitch: 67, duration: 0.5 }]);
      expect(ed.transport.marker).toBe(PPQ);
      ed.transport.toggle();
      expect(ed.transport.position).toBe(PPQ);
      expect(ed.transport.loop.enabled).toBe(true);

      ed.sections.select(['outro']);
      await ed.transport.toggle();
      expect(ed.transport.playing).toBe(true);
      expect(ed.transport.position).toBe(PPQ * 8);
      ed.transport.toggle();

      ed.sections.select([]);
      await ed.transport.toggle();
      expect(ed.transport.position).toBe(PPQ);
    } finally {
      if (ed.transport.playing) ed.transport.stop();
      vi.useRealTimers();
    }
  });

  it('pastes at the insert marker and resumes from the last stop without moving it', async () => {
    vi.useFakeTimers();
    const audioContext = { currentTime: 1, state: 'running', outputLatency: 0 };
    const ed = createEditor({ audioContext: audioContext as unknown as AudioContext });
    ed.transport.setMetronome({ enabled: false });
    try {
      const [note] = ed.commands.add([{ pitch: 60, start: 0, duration: PPQ * 16, velocity: 0.8 }]);
      ed.select([note.id]);
      ed.commands.copy();
      ed.setInsertMarker(PPQ);
      await ed.transport.play();
      ed.setInsertMarker(PPQ * 4);
      expect(ed.commands.paste()[0].start).toBe(PPQ * 4);
      audioContext.currentTime = 1.5;
      const stoppedAt = ed.transport.position;
      expect(stoppedAt).toBeLessThan(ed.transport.marker);
      ed.transport.toggle();
      await ed.transport.resume();
      expect(ed.transport.position).toBe(stoppedAt);
      expect(ed.transport.marker).toBe(PPQ * 4);
      ed.transport.toggle();
      ed.transport.toggle();
      expect(ed.transport.position).toBe(PPQ * 4);
    } finally {
      ed.transport.stop();
      vi.useRealTimers();
    }
  });

  it('jumps from stopped or playing and chases only the remaining audible notes', async () => {
    vi.useFakeTimers();
    const audioContext = { currentTime: 1, state: 'running', outputLatency: 0 };
    const played: { pitch: number; duration: number | undefined }[] = [];
    const ed = createEditor({
      audioContext: audioContext as unknown as AudioContext,
      doc: { tempo: [{ tick: 0, bpm: 120 }] },
      output: { noteOn: ({ note, duration }) => played.push({ pitch: note.pitch, duration }), noteOff: () => {}, allNotesOff: () => {} },
    });
    ed.transport.setMetronome({ enabled: false });
    try {
      ed.commands.add([
        { pitch: 60, start: 0, duration: PPQ * 4, velocity: 0.8 },
        { pitch: 62, start: 0, duration: PPQ * 2, velocity: 0.8 },
        { pitch: 64, start: 0, duration: PPQ * 4, velocity: 0.8, muted: true },
        { pitch: 65, start: PPQ * 2, duration: PPQ, velocity: 0.8 },
      ]);
      ed.setInsertMarker(PPQ);
      await ed.transport.jump(PPQ * 2);
      expect(ed.transport.position).toBe(PPQ * 2);
      expect(played).toEqual([{ pitch: 60, duration: 1 }, { pitch: 65, duration: 0.5 }]);
      played.length = 0;
      await ed.transport.jump(PPQ * 3);
      expect(ed.transport.position).toBe(PPQ * 3);
      expect(played).toEqual([{ pitch: 60, duration: 0.5 }]);
      expect(ed.transport.marker).toBe(PPQ);
      expect(ed.view.cursor).toBe(PPQ);
    } finally {
      ed.transport.stop();
      vi.useRealTimers();
    }
  });

  it('chases notes that start just before the loop on every pass', async () => {
    vi.useFakeTimers();
    const audioContext = { currentTime: 1, state: 'running', outputLatency: 0, resume: async () => {} };
    const played: number[] = [];
    const ed = createEditor({
      audioContext: audioContext as unknown as AudioContext,
      doc: { tempo: [{ tick: 0, bpm: 120 }] },
      output: { noteOn: (e) => played.push(e.note.pitch), noteOff: () => {}, allNotesOff: () => {} },
    });
    ed.transport.setMetronome({ enabled: false });
    try {
      // Nudged 10 ticks before the loop start, still sounding when the loop begins.
      ed.commands.add([{ pitch: 60, start: PPQ * 4 - 10, duration: PPQ / 2, velocity: 0.8 }]);
      ed.transport.setLoop({ enabled: true, start: PPQ * 4, end: PPQ * 5 });
      ed.transport.seek(PPQ * 4);
      await ed.transport.play();
      expect(played).toEqual([60]);
      // One beat at 120 bpm is half a second: run the clock past the loop end.
      for (let i = 0; i < 30; i++) {
        audioContext.currentTime += 0.025;
        vi.advanceTimersByTime(25);
      }
      expect(played).toEqual([60, 60]);
    } finally {
      if (ed.transport.playing) ed.transport.stop();
      vi.useRealTimers();
    }
  });

  it('plays notes that start exactly on the play marker', async () => {
    const { vi } = await import('vitest');
    vi.useFakeTimers();
    const audioContext = { currentTime: 1, state: 'running', outputLatency: 0, resume: async () => {} } as unknown as AudioContext;
    for (const bpm of [90, 96, 120, 124, 140]) {
      const played: number[] = [];
      const ed = createEditor({
        audioContext,
        doc: { tempo: [{ tick: 0, bpm }] },
        output: { noteOn: (e) => played.push(e.note.start), noteOff: () => {}, allNotesOff: () => {} },
      });
      ed.transport.setMetronome({ enabled: false });
      // One note per 16th over 16 bars: every marker position the grid can snap to.
      const starts = Array.from({ length: 256 }, (_, i) => i * (PPQ / 4));
      ed.commands.add(starts.map((start) => ({ pitch: 60, start, duration: PPQ / 4, velocity: 0.8 })));
      for (const start of starts) {
        played.length = 0;
        ed.transport.seek(start);
        await ed.transport.play();
        ed.transport.stop();
        expect(played[0], `${bpm} bpm, marker at ${start}`).toBe(start);
      }
    }
    vi.useRealTimers();
  });

  it('jumps while playing, keeping the marker when asked', async () => {
    const { vi } = await import('vitest');
    vi.useFakeTimers();
    const audioContext = { currentTime: 1, state: 'running', outputLatency: 0, resume: async () => {} } as unknown as AudioContext;
    const ed = createEditor({ audioContext });
    ed.transport.setMetronome({ enabled: false });
    ed.transport.seek(PPQ);
    await ed.transport.play();
    ed.transport.seek(PPQ * 8, { marker: false });
    expect(ed.transport.playing).toBe(true);
    expect(ed.transport.marker).toBe(PPQ);
    (audioContext as { currentTime: number }).currentTime = 2;
    expect(ed.transport.position).toBeGreaterThan(PPQ * 8);
    ed.transport.seek(ed.transport.marker); // back to where play started
    expect(ed.transport.playing).toBe(true);
    ed.transport.stop();
    expect(ed.transport.position).toBe(PPQ);
    vi.useRealTimers();
  });

  it('moves the marker while playing without touching playback', async () => {
    const { vi } = await import('vitest');
    vi.useFakeTimers();
    const audioContext = { currentTime: 1, state: 'running', outputLatency: 0, resume: async () => {} } as unknown as AudioContext;
    const ed = createEditor({ audioContext });
    ed.transport.setMetronome({ enabled: false });
    ed.transport.seek(PPQ);
    await ed.transport.play();
    ed.transport.setMarker(PPQ * 12);
    expect(ed.transport.marker).toBe(PPQ * 12);
    (audioContext as { currentTime: number }).currentTime = 1.5;
    expect(ed.transport.position).toBeLessThan(PPQ * 4);
    ed.transport.stop();
    expect(ed.transport.position).toBe(PPQ * 12);
    vi.useRealTimers();
  });

  it('starts at the loop start when the marker is outside the loop', async () => {
    const { vi } = await import('vitest');
    vi.useFakeTimers();
    const audioContext = { currentTime: 1, state: 'running', outputLatency: 0, resume: async () => {} } as unknown as AudioContext;
    const ed = createEditor({ audioContext });
    ed.transport.setMetronome({ enabled: false });
    ed.transport.setLoop({ start: PPQ * 4, end: PPQ * 8, enabled: true });
    ed.transport.seek(PPQ * 20);
    await ed.transport.play();
    expect(ed.transport.position).toBe(PPQ * 4);
    ed.transport.stop();
    expect(ed.transport.position).toBe(PPQ * 20);
    vi.useRealTimers();
  });
});

describe('arrow keys without a selection', () => {
  it('step the play marker along the grid', async () => {
    const { vi } = await import('vitest');
    vi.stubGlobal('requestAnimationFrame', () => 0);
    const { actions } = await import('../src/engine/keymap');
    const ed = createEditor();
    ed.setView({ grid: '1/16', snap: true });
    const step = ed.commands.gridTicks();
    ed.transport.seek(step * 2 + 37); // off the grid
    actions.nudgeRight(ed);
    expect(ed.transport.marker).toBe(step * 3);
    actions.nudgeRight(ed);
    expect(ed.transport.marker).toBe(step * 4);
    ed.transport.seek(step * 2 + 37);
    actions.nudgeLeft(ed);
    expect(ed.transport.marker).toBe(step * 2);
    actions.nudgeLeft(ed);
    actions.nudgeLeft(ed);
    actions.nudgeLeft(ed);
    expect(ed.transport.marker).toBe(0);
    vi.unstubAllGlobals();
  });

  it('still nudge selected notes', async () => {
    const { actions } = await import('../src/engine/keymap');
    const ed = createEditor();
    const [n] = ed.commands.add([{ pitch: 60, start: 0, duration: 240, velocity: 0.8 }]);
    actions.nudgeRight(ed);
    expect(ed.notes()[0].start).toBe(ed.commands.gridTicks());
    expect(ed.transport.marker).toBe(0);
    expect(n.id).toBe(ed.notes()[0].id);
  });

  it('land off-grid notes on grid lines, not a grid step away', async () => {
    const { actions } = await import('../src/engine/keymap');
    const ed = createEditor();
    ed.setView({ grid: '1/16', snap: true });
    const g = ed.commands.gridTicks();
    ed.commands.add([
      { pitch: 60, start: g * 2 + 37, duration: g + 50, velocity: 0.8 },
      { pitch: 64, start: g * 3 + 37, duration: g, velocity: 0.8 },
    ]);
    const starts = () => ed.notes().map((n) => n.start).sort((a, b) => a - b);
    actions.nudgeRight(ed);
    expect(starts()).toEqual([g * 3, g * 4]); // first note on the next line, spacing kept
    actions.nudgeLeft(ed);
    expect(starts()).toEqual([g * 2, g * 3]);

    const first = () => ed.notes().find((n) => n.pitch === 60)!;
    ed.select([first().id]);
    actions.lengthen(ed); // end at 3g + 50 → 4g
    expect(first().start + first().duration).toBe(g * 4);
    actions.shorten(ed);
    actions.shorten(ed); // never collapses past the start
    expect(first().start + first().duration).toBe(g * 3);
  });
});

describe('quantize keys', () => {
  const note = (pitch: number, start: number) => ({ pitch, start, duration: 240, velocity: 0.8 });
  const ctrlU = { key: 'u', code: 'KeyU', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false } as KeyboardEvent;

  it('Ctrl+U quantizes the selected notes with the Quantize settings', async () => {
    const { handleKey } = await import('../src/engine/keymap');
    const ed = createEditor();
    const [a, b] = ed.commands.add([note(60, 100), note(62, 1000)]);
    ed.select([a.id]);
    ed.setView({ quantizeGrid: '1/4', quantizeStrength: 50 });
    expect(handleKey(ed, ctrlU)).toBe(true);
    expect(ed.getNote(a.id)!.start).toBe(50);
    expect(ed.getNote(b.id)!.start).toBe(1000);
  });

  it('Ctrl+U quantizes the whole track when nothing is selected', async () => {
    const { handleKey } = await import('../src/engine/keymap');
    const ed = createEditor();
    const [a, b] = ed.commands.add([note(60, 100), note(62, 1000)], { select: false });
    ed.setView({ quantizeGrid: '1/4' });
    expect(handleKey(ed, ctrlU)).toBe(true);
    expect([ed.getNote(a.id)!.start, ed.getNote(b.id)!.start]).toEqual([0, 960]);
  });
});

describe('mute keys', () => {
  const key = (value: string) => ({ key: value, code: value === '0' ? 'Digit0' : `Key${value.toUpperCase()}` }) as KeyboardEvent;

  it('0 mutes selected notes and M mutes the active track', async () => {
    const { defaultKeymap, handleKey } = await import('../src/engine/keymap');
    const ed = createEditor();
    ed.commands.add([{ pitch: 60, start: 0, duration: 240, velocity: 0.8 }]);
    expect(defaultKeymap['n+m']).toBeUndefined();
    expect(handleKey(ed, key('0'))).toBe(true);
    expect(ed.notes()[0].muted).toBe(true);
    expect(handleKey(ed, key('0'))).toBe(true);
    expect(ed.notes()[0].muted).toBe(false);
    expect(ed.trackList[0].muted).toBeFalsy();
    const other = ed.commands.addTrack({ activate: false });
    expect(handleKey(ed, key('m'))).toBe(true);
    expect(ed.notes()[0].muted).toBe(false);
    expect(ed.trackList.find((track) => track.id === ed.activeTrackId)?.muted).toBe(true);
    expect(ed.trackList.find((track) => track.id === other.id)?.muted).toBeFalsy();
  });

  it('0 without selected notes leaves notes and track mute unchanged', async () => {
    const { handleKey } = await import('../src/engine/keymap');
    const ed = createEditor();
    ed.commands.add([{ pitch: 60, start: 0, duration: 240, velocity: 0.8 }]);
    ed.select([]);
    handleKey(ed, key('0'));
    expect(ed.notes()[0].muted).toBeFalsy();
    expect(ed.trackList[0].muted).toBeFalsy();
  });
});

describe('held keyboard shortcuts', () => {
  beforeEach(() => vi.stubGlobal('requestAnimationFrame', () => 0));
  afterEach(() => vi.unstubAllGlobals());

  const keyEvent = (key: string, options: Partial<KeyboardEvent> = {}) =>
    ({ key, code: key === '/' ? 'Slash' : 'Key' + key.toUpperCase(), ...options }) as KeyboardEvent;

  it('toggles snap once when S, T, and G overlap in either order without soloing the track', async () => {
    const { defaultKeymap, HeldShortcuts } = await import('../src/engine/keymap');
    const ed = createEditor();
    const openPalette = vi.fn();
    const shortcuts = new HeldShortcuts(ed, () => ({ ...defaultKeymap, t: openPalette }));
    const wasSnapping = ed.view.snap;
    for (const key of ['s', 't', 'g']) shortcuts.keyDown(keyEvent(key));
    expect(ed.view.snap).toBe(!wasSnapping);
    shortcuts.keyDown(keyEvent('g', { repeat: true }));
    expect(ed.view.snap).toBe(!wasSnapping);
    for (const key of ['s', 't', 'g']) shortcuts.keyUp(keyEvent(key));
    for (const key of ['g', 't', 's']) shortcuts.keyDown(keyEvent(key));
    expect(ed.view.snap).toBe(wasSnapping);
    for (const key of ['g', 't', 's']) shortcuts.keyUp(keyEvent(key));
    expect(ed.trackList[0].solo).toBeFalsy();
    expect(openPalette).not.toHaveBeenCalled();
    shortcuts.keyDown(keyEvent('t'));
    expect(openPalette).not.toHaveBeenCalled();
    shortcuts.keyUp(keyEvent('t'));
    expect(openPalette).toHaveBeenCalledTimes(1);
  });

  it('leaves Follow and Loop unchanged for bare F and L and keeps the loop-selection command', async () => {
    const { actions, handleKey, modKeyLabel } = await import('../src/engine/keymap');
    const ed = createEditor();
    const [note] = ed.commands.add([{ pitch: 60, start: 240, duration: 480, velocity: 0.8 }]);
    ed.select([note.id]);

    expect(handleKey(ed, keyEvent('f'))).toBe(false);
    expect(handleKey(ed, keyEvent('l'))).toBe(false);
    expect(ed.view.follow).toBe(false);
    expect(ed.transport.loop.enabled).toBe(false);
    actions.toggleLoop(ed);
    const range = ed.transport.loop;
    expect(range.enabled).toBe(true);
    expect(range.end).toBeGreaterThan(range.start);
    actions.toggleLoop(ed);
    expect(ed.transport.loop).toEqual({ ...range, enabled: false });
    expect(ed.selection.has(note.id)).toBe(true);
    handleKey(ed, keyEvent('l', modKeyLabel === '⌘' ? { metaKey: true } : { ctrlKey: true }));
    expect(ed.transport.loop).toEqual({ start: 240, end: 720, enabled: true });
  });

  it('does not run letter shortcuts or letter chords when QWERTY note input is on', async () => {
    const { defaultKeymap, HeldShortcuts } = await import('../src/engine/keymap');
    const ed = createEditor();
    const openPalette = vi.fn();
    const shortcuts = new HeldShortcuts(ed, () => ({ ...defaultKeymap, t: openPalette }));
    const snap = ed.view.snap;
    shortcuts.keyDown(keyEvent('t'));
    ed.setView({ computerKeyboard: true });
    shortcuts.keyUp(keyEvent('t'));
    for (const key of ['s', 't', 'g', 'l']) shortcuts.keyDown(keyEvent(key));
    for (const key of ['s', 't', 'g', 'l']) shortcuts.keyUp(keyEvent(key));
    expect(openPalette).not.toHaveBeenCalled();
    expect(ed.view.snap).toBe(snap);
    expect(ed.trackList[0].solo).toBeFalsy();
    expect(ed.transport.loop.enabled).toBe(false);
  });

  it('solos the active track on S release and cancels a pending tap when shortcuts are cleared', async () => {
    const { defaultKeymap, HeldShortcuts } = await import('../src/engine/keymap');
    const ed = createEditor();
    const other = ed.commands.addTrack();
    const shortcuts = new HeldShortcuts(ed, () => defaultKeymap);
    shortcuts.keyDown(keyEvent('s'));
    expect(ed.trackList[1].solo).toBeFalsy();
    shortcuts.keyUp(keyEvent('s'));
    expect(ed.trackList.find((track) => track.id === other.id)?.solo).toBe(true);
    expect(ed.trackList[0].solo).toBeFalsy();
    shortcuts.keyDown(keyEvent('s'));
    shortcuts.clear();
    shortcuts.keyUp(keyEvent('s'));
    expect(ed.trackList[1].solo).toBe(true);
    shortcuts.keyDown(keyEvent('s'));
    shortcuts.keyUp(keyEvent('s'));
    expect(ed.trackList[1].solo).toBe(false);
  });

  it('fires registered singles on release and cancels only the keys used by a combination', async () => {
    const { defaultKeymap, HeldShortcuts } = await import('../src/engine/keymap');
    const ed = createEditor();
    const fired: string[] = [];
    const keymap = {
      ...defaultKeymap,
      j: () => fired.push('j'),
      k: () => fired.push('k'),
      'j+k': () => fired.push('j+k'),
    };
    const shortcuts = new HeldShortcuts(ed, () => keymap);
    shortcuts.keyDown(keyEvent('m'));
    shortcuts.keyDown(keyEvent('k'));
    shortcuts.keyDown(keyEvent('j'));
    expect(fired).toEqual(['j+k']);
    expect(ed.trackList[0].muted).toBeFalsy();
    shortcuts.keyDown(keyEvent('j', { repeat: true }));
    for (const key of ['k', 'j', 'm']) shortcuts.keyUp(keyEvent(key));
    expect(fired).toEqual(['j+k']);
    expect(ed.trackList[0].muted).toBe(true);
    shortcuts.keyDown(keyEvent('j'));
    expect(fired).toEqual(['j+k']);
    shortcuts.keyUp(keyEvent('j'));
    expect(fired).toEqual(['j+k', 'j']);
  });

  it('cycles grid division and feel independently and reports each selection', async () => {
    const { actions, defaultKeymap } = await import('../src/engine/keymap');
    const { Engine } = await import('../src/engine/engine');
    const ed = createEditor();
    const toasts: string[] = [];
    Engine.for(ed).onToast((toast) => toasts.push(toast.message));
    expect(defaultKeymap['g+d']).toBeUndefined();
    expect(defaultKeymap['g+f']).toBeUndefined();

    ed.setView({ grid: '1/64T' });
    actions.cycleGridDivision(ed);
    expect(ed.view.grid).toBe('1/4T');
    actions.cycleGridFeel(ed);
    expect(ed.view.grid).toBe('1/4.');
    actions.cycleGridFeel(ed);
    expect(ed.view.grid).toBe('1/4');
    actions.cycleGridFeel(ed);
    expect(ed.view.grid).toBe('1/4T');
    ed.setView({ grid: 'auto' });
    actions.cycleGridFeel(ed);
    expect(ed.view.grid).toBe('auto');
    actions.cycleGridDivision(ed);
    expect(ed.view.grid).toBe('1/4');
    expect(ed.view.follow).toBe(false);
    expect(toasts).toEqual([
      'Grid Division · 1/4', 'Grid Feel · Dotted', 'Grid Feel · Straight', 'Grid Feel · Triplet',
      'Grid Feel · Select a note division to change the feel', 'Grid Division · 1/4',
    ]);
  });

  it('cycles the fold choices and skips Key when no key is set', async () => {
    const { actions, defaultKeymap } = await import('../src/engine/keymap');
    const { Engine } = await import('../src/engine/engine');
    const ed = createEditor();
    expect(defaultKeymap['f+k']).toBeUndefined();
    const toasts: string[] = [];
    Engine.for(ed).onToast((toast) => toasts.push(toast.message));
    const cycle = () => {
      actions.cycleFold(ed);
      return ed.view.fold;
    };

    // With no notes there is nothing to fold to.
    expect(cycle()).toBe('none');
    expect(toasts.splice(0)).toEqual(['Fold · Add notes first']);
    ed.commands.add([{ pitch: 60, start: 0, duration: 240, velocity: 0.8 }]);
    expect([cycle(), cycle(), cycle()]).toEqual(['track', 'used', 'none']);
    ed.transact('Key', (tx) => tx.setMeta('key', { root: 0, scale: 'major' }));
    expect([cycle(), cycle(), cycle(), cycle()]).toEqual(['track', 'used', 'scale', 'none']);
    expect(toasts).toEqual([
      'Fold · Track Notes', 'Fold · Project Notes', 'Fold · Off',
      'Fold · Track Notes', 'Fold · Project Notes', 'Fold · Key', 'Fold · Off',
    ]);
  });

  it('uses slash as a modifier for panels even with MIDI enabled', async () => {
    const { defaultKeymap, HeldShortcuts } = await import('../src/engine/keymap');
    const ed = createEditor();
    ed.setView({ computerKeyboard: true, chordsPanel: false, suggestionsOpen: true, velocityLaneOpen: true });
    const openPanels = vi.fn();
    const shortcuts = new HeldShortcuts(ed, () => ({ ...defaultKeymap, '/': openPanels }));
    expect(defaultKeymap.h).toBeUndefined();
    const notes: string[] = [];
    const down = (key: string, options?: Partial<KeyboardEvent>) =>
      shortcuts.keyDown(keyEvent(key, options), () => {
        if (key === '/') return false;
        notes.push(key);
        return true;
      });
    down('s');
    shortcuts.keyUp(keyEvent('s'));
    expect(down('/')).toBe(true);
    for (const key of ['c', 's', 'v']) {
      expect(down(key)).toBe(true);
      if (key !== 'v') shortcuts.keyUp(keyEvent(key));
    }
    shortcuts.keyUp(keyEvent('/'));
    expect(down('v', { repeat: true })).toBe(true);
    shortcuts.keyUp(keyEvent('v'));
    down('v');
    expect(notes).toEqual(['s', 'v']);
    expect(ed.view.chordsPanel).toBe(true);
    expect(ed.view.suggestionsOpen).toBe(false);
    expect(ed.view.velocityLaneOpen).toBe(false);
    expect(ed.trackList[0].solo).toBeFalsy();
    expect(openPanels).not.toHaveBeenCalled();
    down('/');
    expect(openPanels).not.toHaveBeenCalled();
    shortcuts.keyUp(keyEvent('/'));
    expect(openPanels).toHaveBeenCalledTimes(1);
  });
});

describe('output router', () => {
  it('picks the host sound and applies it as the editor output', async () => {
    const { OutputRouter } = await import('../src/engine/output-router');
    const ed = createEditor();
    const mk = () => ({ noteOn() {}, noteOff() {}, allNotesOff() {} });
    const a = mk();
    const b = mk();
    const router = OutputRouter.for(ed);
    router.setSounds([
      { id: 'a', label: 'A', output: a },
      { id: 'b', label: 'B', output: b },
    ]);
    expect(ed.output).toBe(a);
    router.selectSound('b');
    expect(ed.output).toBe(b);
  });
});

describe('fresh project defaults', () => {
  it('starts quiet: new notes at velocity 70, main volume 70%, metronome 50%', () => {
    const ed = createEditor();
    expect(toMidiVelocity(ed.view.noteVelocity)).toBe(70);
    expect(ed.volume).toEqual({ level: 0.7, muted: false });
    expect(ed.transport.metronome.volume).toBe(0.5);
    ed.commands.add([{ pitch: 60, start: 0, duration: PPQ, velocity: ed.view.noteVelocity }]);
    expect(toMidiVelocity(ed.notes().find((n) => n.pitch === 60)!.velocity)).toBe(70);
  });
});

describe('metronome', () => {
  it('is on at 50% by default and reports each click', async () => {
    const { vi } = await import('vitest');
    vi.useFakeTimers();
    const ctx = { currentTime: 1, state: 'running', outputLatency: 0, resume: async () => {} } as unknown as AudioContext;
    const ed = createEditor({ audioContext: ctx, output: { noteOn: () => {}, noteOff: () => {}, allNotesOff: () => {}, click: () => {} } });
    expect(ed.transport.metronome).toEqual({ enabled: true, volume: 0.5 });
    const clicks: boolean[] = [];
    ed.transport.onClick((e) => clicks.push(e.accent));
    await ed.transport.play();
    expect(clicks).toEqual([true]);
    ed.transport.stop();
    vi.useRealTimers();
  });
});

describe('chord audition', () => {
  it('releases sounding notes and cancels pending performance hits when the preview stops', async () => {
    const { vi } = await import('vitest');
    vi.useFakeTimers();
    try {
      const on = vi.fn();
      const off = vi.fn();
      const ed = createEditor({ output: { noteOn: on, noteOff: off, allNotesOff: vi.fn() } });
      const stop = ed.auditionNotes([
        { id: 'first', pitch: 60, start: 0, duration: ed.ppq, velocity: 0.8 },
        { id: 'second', pitch: 64, start: ed.ppq, duration: ed.ppq, velocity: 0.8 },
      ], 0);
      stop?.();
      vi.runAllTimers();
      expect(on).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pitch: 60 }));
      expect(off).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pitch: 60 }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('humanizes velocity to 60–80 and strums within 40ms, then releases every note', async () => {
    const { vi } = await import('vitest');
    vi.useFakeTimers();
    const on: Array<{ pitch: number; velocity: number }> = [];
    const off: number[] = [];
    const ed = createEditor({
      output: { noteOn: (e) => on.push({ pitch: e.pitch, velocity: e.velocity }), noteOff: (e) => off.push(e.pitch), allNotesOff: () => {} },
    });
    ed.setVolume({ level: 1 });
    ed.auditionChord([60, 64, 67], 0.5, undefined, { humanize: true });
    vi.advanceTimersByTime(41);
    expect(on.map((n) => n.pitch).sort()).toEqual([60, 64, 67]);
    for (const n of on) {
      expect(n.velocity * 127).toBeGreaterThanOrEqual(59.99);
      expect(n.velocity * 127).toBeLessThanOrEqual(80.01);
    }
    vi.advanceTimersByTime(500);
    expect(off.sort()).toEqual([60, 64, 67]);
    vi.useRealTimers();
  });
});

describe('grid modifier', () => {
  it('switches a size between straight, triplet and dotted', async () => {
    const { setGridModifier, getGridModifier, getStraightGrid } = await import('../src/core');
    expect(setGridModifier('1/8', 'triplet')).toBe('1/8T');
    expect(setGridModifier('1/8', 'dotted')).toBe('1/8.');
    expect(setGridModifier('1/8T', 'dotted')).toBe('1/8.');
    expect(setGridModifier('1/8.', 'straight')).toBe('1/8');
    expect(getGridModifier('1/16T')).toBe('triplet');
    expect(getGridModifier('1/16.')).toBe('dotted');
    expect(getGridModifier('1/16')).toBe('straight');
    expect(getStraightGrid('1/16T')).toBe('1/16');
    expect(getStraightGrid('1/16.')).toBe('1/16');
  });

  it('leaves auto and bar alone', async () => {
    const { setGridModifier, canHaveModifier, getGridModifier } = await import('../src/core');
    for (const grid of ['auto', 'bar']) {
      expect(canHaveModifier(grid)).toBe(false);
      expect(setGridModifier(grid, 'triplet')).toBe(grid);
      expect(getGridModifier(grid)).toBe('straight');
    }
  });

  it('sizes a triplet at two thirds and a dotted grid at one and a half', async () => {
    const { gridTicks } = await import('../src/core');
    expect(gridTicks('1/8T', 960)).toBe(320);
    expect(gridTicks('1/8', 960)).toBe(480);
    expect(gridTicks('1/8.', 960)).toBe(720);
  });
});


describe('precise nudges', () => {
  it('step by half, then a quarter, of the finest visible line spacing', async () => {
    const { vi } = await import('vitest');
    vi.stubGlobal('requestAnimationFrame', () => 0);
    const { actions } = await import('../src/engine/keymap');
    const { visibleLineTicks } = await import('../src/core');
    const ed = createEditor();
    // Zoomed out on the auto grid: quarter notes are the finest lines drawn.
    ed.setView({ grid: 'auto', snap: true, pxPerTick: 20 / PPQ });
    const visible = visibleLineTicks('auto', PPQ, ed.view.pxPerTick);
    expect(visible).toBe(PPQ);
    ed.commands.add([{ pitch: 60, start: PPQ * 4, duration: PPQ, velocity: 0.8 }]);
    actions.nudgeFinerRight(ed);
    expect(ed.selectedNotes[0].start).toBe(PPQ * 4 + PPQ / 2);
    actions.nudgeFinestLeft(ed);
    expect(ed.selectedNotes[0].start).toBe(PPQ * 4 + PPQ / 4);
  });

  it('never goes finer than 1/64', async () => {
    const { actions } = await import('../src/engine/keymap');
    const ed = createEditor();
    ed.setView({ grid: '1/64', snap: true, pxPerTick: 1 });
    ed.commands.add([{ pitch: 60, start: PPQ, duration: PPQ, velocity: 0.8 }]);
    actions.nudgeFinestRight(ed);
    expect(ed.selectedNotes[0].start).toBe(PPQ + PPQ / 16);
  });
});

describe('ruler drag zoom', () => {
  it('zooms in when dragged down and out when dragged up, like Ableton', async () => {
    const { rulerZoomFactor } = await import('../src/engine/interact');
    expect(rulerZoomFactor(40)).toBeGreaterThan(1);
    expect(rulerZoomFactor(-40)).toBeLessThan(1);
    expect(rulerZoomFactor(0)).toBe(1);
  });

  it('wheel and pinch over the ruler zoom around the pointer', async () => {
    const { handleRulerWheel } = await import('../src/engine/interact');
    const ed = createEditor();
    ed.setView({ scrollTick: 960 });
    const wheel = (deltaY: number, mods: Partial<WheelEvent> = {}) => {
      const preventDefault = vi.fn();
      handleRulerWheel(ed, { deltaX: 0, deltaY, deltaMode: 0, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, preventDefault, ...mods } as unknown as WheelEvent, 200);
      return preventDefault;
    };
    const tickAtPointer = () => ed.view.scrollTick + 200 / ed.view.pxPerTick;
    const start = ed.view.pxPerTick;
    const anchor = tickAtPointer();

    expect(wheel(40)).toHaveBeenCalled(); // scroll down: zoom in, like dragging down
    expect(ed.view.pxPerTick).toBeGreaterThan(start);
    expect(tickAtPointer()).toBeCloseTo(anchor, 6);
    const zoomedIn = ed.view.pxPerTick;
    wheel(-40); // scroll up: zoom out
    expect(ed.view.pxPerTick).toBeLessThan(zoomedIn);
    const before = ed.view.pxPerTick;
    expect(wheel(-20, { ctrlKey: true })).toHaveBeenCalled(); // pinch out: zoom in
    expect(ed.view.pxPerTick).toBeGreaterThan(before);
    expect(tickAtPointer()).toBeCloseTo(anchor, 6);
  });
});
