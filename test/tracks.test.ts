import { describe, expect, it, vi } from 'vitest';
import {
  createEditor, describeTrackSilence, fromMidiFile, getAudibleTrackIds, getTrackSilence, isMuteOverriddenBySolo, toMidiFile,
} from '../src/core';

const PPQ = 960;
const note = (pitch: number, start = 0) => ({ pitch, start, duration: PPQ / 2, velocity: 0.8 });

const buildTwoTrackEditor = () => {
  const editor = createEditor();
  editor.commands.add([note(60)]);
  const second = editor.commands.addTrack({ name: 'Bass' });
  editor.commands.add([note(36, PPQ)]);
  return { editor, firstId: editor.trackIds[0], secondId: second.id };
};

describe('track api', () => {
  it('adds a track, makes it active, and undoes cleanly', () => {
    const editor = createEditor();
    const track = editor.commands.addTrack({ name: 'Lead' });
    expect(editor.trackIds).toHaveLength(2);
    expect(editor.activeTrackId).toBe(track.id);
    editor.undo();
    expect(editor.trackIds).toHaveLength(1);
    expect(editor.activeTrackId).toBe(editor.trackIds[0]);
    editor.redo();
    expect(editor.trackIds).toHaveLength(2);
    expect(editor.trackList[1].name).toBe('Lead');
  });

  it('names and colors new tracks without repeats', () => {
    const editor = createEditor();
    const second = editor.commands.addTrack();
    const third = editor.commands.addTrack();
    expect(second.name).toBe('Track 2');
    expect(third.name).toBe('Track 3');
    expect(new Set([second.color, third.color]).size).toBe(2);
  });

  it('removes a track with its notes, and undo brings both back', () => {
    const { editor, firstId, secondId } = buildTwoTrackEditor();
    expect(editor.commands.removeTrack(secondId)).toBe(true);
    expect(editor.trackIds).toEqual([firstId]);
    expect(editor.activeTrackId).toBe(firstId);
    editor.undo();
    expect(editor.trackIds).toEqual([firstId, secondId]);
    expect(editor.notes(secondId).map((n) => n.pitch)).toEqual([36]);
  });

  it('duplicates a chord track in place with new identities and one undo step', () => {
    const region = {
      id: 'chord', symbol: 'C', root: 0, intervals: [0, 4, 7], pitches: [60, 64, 67],
      start: 0, duration: PPQ / 2, velocity: 0.8,
    };
    const editor = createEditor({
      doc: {
        tracks: [
          { id: 'source', name: 'Chords', muted: true, solo: true, chordRegions: [region],
            notes: [{ ...note(60), id: 'source-note', chordRegionId: region.id }] },
          { id: 'bass', name: 'Bass', notes: [] },
        ],
      },
    });
    const copy = editor.commands.duplicateTrack('source')!;
    expect(editor.trackIds).toEqual(['source', copy.id, 'bass']);
    expect(editor.activeTrackId).toBe(copy.id);
    expect(copy).toMatchObject({ name: 'Chords copy', muted: true, solo: false });
    expect(copy.color).toBe(editor.getTrackColor('source'));
    expect(copy.chordRegions?.[0].id).not.toBe(region.id);
    expect(copy.notes[0].id).not.toBe('source-note');
    expect(copy.notes[0].chordRegionId).toBe(copy.chordRegions?.[0].id);
    editor.undo();
    expect(editor.trackIds).toEqual(['source', 'bass']);
    editor.redo();
    expect(editor.notes(copy.id)).toEqual(copy.notes);
  });

  it('keeps the last track', () => {
    const editor = createEditor();
    expect(editor.commands.removeTrack(editor.trackIds[0])).toBe(false);
    expect(editor.trackIds).toHaveLength(1);
  });

  it('renames, recolors, mutes and solos with undo', () => {
    const { editor, firstId } = buildTwoTrackEditor();
    editor.commands.renameTrack(firstId, '  Piano ');
    editor.commands.setTrackColor(firstId, '#ff0000');
    editor.commands.setTrackMuted(firstId, true);
    editor.commands.setTrackSolo(firstId, true);
    expect(editor.trackList[0]).toMatchObject({ name: 'Piano', color: '#ff0000', muted: true, solo: true });
    expect(editor.doc.tracks[0]).toMatchObject({ name: 'Piano', muted: true, solo: true });
    editor.undo();
    editor.undo();
    editor.undo();
    editor.undo();
    expect(editor.trackList[0].name).toBeUndefined();
    expect(editor.trackList[0].muted).toBeUndefined();
    editor.redo();
    expect(editor.trackList[0].name).toBe('Piano');
  });

  it('fires a tracks event for list, meta and active changes', () => {
    const { editor, firstId } = buildTwoTrackEditor();
    const activeIds: string[] = [];
    editor.on('tracks', (e) => activeIds.push(e.activeId));
    editor.setActiveTrack(firstId);
    editor.commands.renameTrack(firstId, 'A');
    editor.commands.addTrack();
    // Set active, rename, add (list change), then the new track becomes active.
    expect(activeIds).toHaveLength(4);
    expect(activeIds[0]).toBe(firstId);
  });

  it('clears the selection when the active track changes', () => {
    const { editor, firstId, secondId } = buildTwoTrackEditor();
    editor.select(editor.notes().map((n) => n.id));
    expect(editor.selection.size).toBe(1);
    editor.setActiveTrack(firstId);
    expect(editor.selection.size).toBe(0);
    editor.setActiveTrack(secondId);
    expect(editor.notes().map((n) => n.pitch)).toEqual([36]);
  });

  it('rejects an unknown active track', () => {
    const editor = createEditor();
    expect(() => editor.setActiveTrack('nope')).toThrow();
  });

  it('edits the active track only', () => {
    const { editor, firstId, secondId } = buildTwoTrackEditor();
    expect(editor.notes(firstId)).toHaveLength(1);
    expect(editor.notes(secondId)).toHaveLength(1);
    editor.setActiveTrack(firstId);
    editor.commands.selectAll();
    editor.commands.delete();
    expect(editor.notes(firstId)).toHaveLength(0);
    expect(editor.notes(secondId)).toHaveLength(1);
  });
});

describe('reading across tracks', () => {
  it('returns notes with their track ids', () => {
    const { editor, firstId, secondId } = buildTwoTrackEditor();
    const found = editor.notesAllTracks(0, PPQ * 4);
    // Order by pitch: track ids come from the clock, so sorting them as strings is not stable.
    const byPitchDescending = found.map((e) => [e.trackId, e.note.pitch] as const).sort((a, b) => b[1] - a[1]);
    expect(byPitchDescending).toEqual([
      [firstId, 60],
      [secondId, 36],
    ]);
    expect(editor.notesAllTracks(PPQ, PPQ * 2).map((e) => e.trackId)).toEqual([secondId]);
  });

  it('takes the content end across tracks', () => {
    const { editor, firstId } = buildTwoTrackEditor();
    expect(editor.contentEnd(firstId)).toBe(PPQ / 2);
    expect(editor.contentEnd()).toBe(PPQ + PPQ / 2);
  });

  it('knows which tracks are audible', () => {
    const { editor, firstId, secondId } = buildTwoTrackEditor();
    expect(editor.isTrackAudible(firstId) && editor.isTrackAudible(secondId)).toBe(true);
    editor.commands.setTrackMuted(firstId, true);
    expect(editor.isTrackAudible(firstId)).toBe(false);
    editor.commands.setTrackSolo(firstId, true);
    // Solo wins over mute; a solo elsewhere silences the rest.
    expect([...getAudibleTrackIds(editor.trackList)]).toEqual([firstId]);
    editor.commands.setTrackMuted(firstId, false);
    expect(editor.isTrackAudible(firstId)).toBe(true);
    expect(editor.isTrackAudible(secondId)).toBe(false);
    // Unsoloing brings the mute back.
    editor.commands.setTrackMuted(firstId, true);
    editor.commands.setTrackSolo(firstId, false);
    expect(editor.isTrackAudible(firstId)).toBe(false);
    expect(editor.isTrackAudible(secondId)).toBe(true);
  });

  it('flags a mute that a solo overrides', () => {
    expect(isMuteOverriddenBySolo({ id: 'a', muted: true, solo: true })).toBe(true);
    expect(isMuteOverriddenBySolo({ id: 'a', muted: true })).toBe(false);
    expect(isMuteOverriddenBySolo({ id: 'a', solo: true })).toBe(false);
  });

  it('schedules only audible tracks', () => {
    const { editor, firstId, secondId } = buildTwoTrackEditor();
    const ids = () => editor.notesStartingAudible(0, PPQ * 4).map((e) => e.trackId).sort();
    expect(ids()).toEqual([firstId, secondId].sort());
    editor.commands.setTrackMuted(secondId, true);
    expect(ids()).toEqual([firstId]);
    editor.commands.setTrackMuted(secondId, false);
    editor.commands.setTrackSolo(secondId, true);
    expect(ids()).toEqual([secondId]);
  });

  it('reports notes in any track', () => {
    const editor = createEditor();
    expect(editor.hasAnyNotes).toBe(false);
    const second = editor.commands.addTrack({ notes: [note(60)] });
    editor.setActiveTrack(editor.trackIds[0]);
    expect(editor.notes()).toHaveLength(0);
    expect(editor.hasAnyNotes).toBe(true);
    expect(editor.notes(second.id)).toHaveLength(1);
  });

  it('plays notes from every audible track', async () => {
    vi.useFakeTimers();
    const audioContext = { currentTime: 1, state: 'running', outputLatency: 0, resume: async () => {} } as unknown as AudioContext;
    const played: number[] = [];
    const editor = createEditor({
      audioContext,
      output: { noteOn: (e) => played.push(e.pitch), noteOff: () => {}, allNotesOff: () => {} },
    });
    editor.transport.setMetronome({ enabled: false });
    editor.commands.add([note(60)]);
    editor.commands.addTrack({ notes: [note(48)] });
    const muted = editor.commands.addTrack({ notes: [note(72)] });
    editor.commands.setTrackMuted(muted.id, true);
    await editor.transport.play();
    editor.transport.stop();
    expect(played.sort()).toEqual([48, 60]);
    vi.useRealTimers();
  });

  it('applies independent gain during playback without editing note velocity', async () => {
    vi.useFakeTimers();
    try {
      const audioContext = { currentTime: 1, state: 'running', outputLatency: 0 } as AudioContext;
      const noteOn = vi.fn();
      const noteOff = vi.fn();
      const editor = createEditor({ audioContext, output: { noteOn, noteOff, allNotesOff: () => {} } });
      editor.transport.setMetronome({ enabled: false });
      const lead = editor.activeTrackId;
      editor.commands.add([note(60)]);
      const bass = editor.commands.addTrack({ notes: [note(48)] });
      const silent = editor.commands.addTrack({ notes: [note(72)] });
      editor.setVolume({ level: 0.5 });
      editor.commands.setTrackGain(bass.id, 0.5, { gestureId: 'bass gain' });
      editor.commands.setTrackGain(bass.id, 0.25, { gestureId: 'bass gain' });
      editor.undo();
      expect(editor.getTrackGain(bass.id)).toBe(1);
      editor.redo();
      editor.commands.setTrackGain(silent.id, 0);

      await editor.transport.play();
      editor.transport.stop();

      expect(noteOn.mock.calls.map(([event]) => [event.pitch, event.velocity])).toEqual([[60, 0.4], [48, 0.1]]);
      expect(noteOff.mock.calls.map(([event]) => event.pitch)).toEqual([60, 48]);
      expect(editor.notes(lead)[0].velocity).toBe(0.8);
      expect(editor.notes(bass.id)[0].velocity).toBe(0.8);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('document sync', () => {
  it('moves the active track off a removed one by remote patches', () => {
    const { editor, firstId, secondId } = buildTwoTrackEditor();
    expect(editor.activeTrackId).toBe(secondId);
    const track = { ...editor.trackList[1], notes: [...editor.notes(secondId)] };
    editor.applyPatches([{ op: 'track-remove', track, index: 1 }]);
    expect(editor.activeTrackId).toBe(firstId);
    expect(editor.trackIds).toEqual([firstId]);
  });

  it('keeps the active track when setDoc still has it', () => {
    const { editor, secondId } = buildTwoTrackEditor();
    editor.setDoc(editor.doc);
    expect(editor.activeTrackId).toBe(secondId);
  });
});

describe('midi import into tracks', () => {
  const buildSource = () => {
    const source = createEditor();
    source.commands.add([note(60), note(64, PPQ)]);
    source.commands.renameTrack(source.activeTrackId, 'Melody');
    source.commands.addTrack({ name: 'Bass', notes: [note(36)] });
    return toMidiFile(source.doc);
  };

  it('reads one entry per MIDI track', () => {
    const midi = fromMidiFile(buildSource());
    expect(midi.tracks.map((t) => [t.name, t.notes.length])).toEqual([
      ['Melody', 2],
      ['Bass', 1],
    ]);
    expect(midi.notes).toHaveLength(3);
  });

  it('makes a Maddie track per MIDI track and replaces all tracks', () => {
    const editor = createEditor();
    editor.commands.add([note(90)]);
    editor.commands.addTrack({ name: 'Old', notes: [note(91)] });
    editor.commands.importMidi(buildSource());
    expect(editor.trackList.map((t) => t.name)).toEqual(['Melody', 'Bass']);
    expect(editor.notes(editor.trackIds[1]).map((n) => n.pitch)).toEqual([36]);
    expect(editor.activeTrackId).toBe(editor.trackIds[0]);
    expect(editor.notes().map((n) => n.pitch).sort((a, b) => a - b)).toEqual([60, 64]);
  });

  it('undoes the whole import in one step', () => {
    const editor = createEditor();
    editor.commands.add([note(90)]);
    const oldId = editor.trackIds[0];
    editor.commands.importMidi(buildSource());
    editor.undo();
    expect(editor.trackIds).toEqual([oldId]);
    expect(editor.notes().map((n) => n.pitch)).toEqual([90]);
    expect(editor.activeTrackId).toBe(oldId);
  });

  it('appends tracks when not replacing', () => {
    const editor = createEditor();
    editor.commands.add([note(90)]);
    editor.commands.importMidi(buildSource(), { replace: false });
    expect(editor.trackIds).toHaveLength(3);
    expect(editor.notes(editor.trackIds[0]).map((n) => n.pitch)).toEqual([90]);
  });

  it('appends named MIDI files in one undo step, with one color per source file', () => {
    const editor = createEditor({ doc: { tempo: [{ tick: 0, bpm: 108 }] } });
    editor.commands.add([note(90)]);
    const original = editor.doc;
    const single = createEditor();
    single.commands.add([note(72)]);

    const added = editor.commands.appendMidiFiles([
      { name: 'Arrangement.MIDI', midi: fromMidiFile(buildSource()) },
      { name: 'Fill.mid', midi: fromMidiFile(toMidiFile(single.doc)) },
    ]);

    expect(editor.trackList.slice(1).map((track) => track.name)).toEqual(['Arrangement — Melody', 'Arrangement — Bass', 'Fill']);
    expect(added.map((track) => track.notes.map((n) => n.pitch))).toEqual([[60, 64], [36], [72]]);
    expect(added[0].color).toBe(added[1].color);
    expect(new Set([editor.getTrackColor(original.tracks[0].id), added[0].color, added[2].color]).size).toBe(3);
    expect(editor.activeTrackId).toBe(added[0].id);
    expect(editor.meta.tempo[0].bpm).toBe(108);
    editor.undo();
    expect(editor.doc).toEqual(original);
    editor.redo();
    expect(editor.trackIds.slice(1)).toEqual(added.map((track) => track.id));
  });

  it('replaces every track and takes the first file\'s tempo when asked', () => {
    const editor = createEditor({ doc: { tempo: [{ tick: 0, bpm: 108 }] } });
    editor.commands.add([note(90)]);
    const oldIds = editor.trackIds;
    const fast = createEditor({ doc: { tempo: [{ tick: 0, bpm: 140 }] } });
    fast.commands.add([note(72)]);

    const added = editor.commands.appendMidiFiles([
      { name: 'Fast.mid', midi: fromMidiFile(toMidiFile(fast.doc)) },
      { name: 'Arrangement.mid', midi: fromMidiFile(buildSource()) },
    ], { replace: true });

    expect(editor.trackIds).toEqual(added.map((track) => track.id));
    expect(editor.trackIds.some((id) => oldIds.includes(id))).toBe(false);
    expect(editor.trackList.map((track) => track.name)).toEqual(['Fast', 'Arrangement — Melody', 'Arrangement — Bass']);
    expect(editor.meta.tempo[0].bpm).toBe(140);
    expect(editor.activeTrackId).toBe(added[0].id);
    editor.undo();
    expect(editor.trackIds).toEqual(oldIds);
    expect(editor.meta.tempo[0].bpm).toBe(108);
  });

  it('merges into the active track on request', () => {
    const editor = createEditor();
    editor.commands.addTrack({ name: 'Keep', notes: [note(80)] });
    const keepId = editor.activeTrackId;
    editor.commands.importMidi(buildSource(), { tracks: 'merge' });
    expect(editor.trackIds).toHaveLength(2);
    expect(editor.notes().map((n) => n.pitch).sort((a, b) => a - b)).toEqual([36, 60, 64]);
    expect(editor.activeTrackId).toBe(keepId);
  });
});

describe('getTrackSilence', () => {
  const track = (id: string, extra: Partial<{ muted: boolean; solo: boolean; name: string }> = {}) => ({ id, color: '#000', ...extra });

  it('is null for a track that plays', () => {
    expect(getTrackSilence([track('a'), track('b')], 'a')).toBeNull();
    expect(getTrackSilence([track('a', { solo: true }), track('b')], 'a')).toBeNull();
  });

  it('says muted when the track itself is muted, even with a solo elsewhere', () => {
    expect(getTrackSilence([track('a', { muted: true }), track('b', { solo: true })], 'a')).toEqual({ kind: 'muted' });
  });

  it('names the soloed tracks when a solo leaves this one out', () => {
    const tracks = [track('a'), track('b', { solo: true, name: 'Bass' }), track('c', { solo: true })];
    expect(getTrackSilence(tracks, 'a')).toEqual({ kind: 'solo', soloedNames: ['Bass', 'Track 3'] });
  });

  it('is null for a soloed track that is also muted, since solo wins', () => {
    expect(getTrackSilence([track('a', { muted: true, solo: true }), track('b')], 'a')).toBeNull();
  });
});

describe('describeTrackSilence', () => {
  it('says what keeps the track quiet', () => {
    expect(describeTrackSilence({ kind: 'muted' })).toBe('This track is muted');
    expect(describeTrackSilence({ kind: 'solo', soloedNames: ['Bass'] })).toBe('Bass is soloed');
    expect(describeTrackSilence({ kind: 'solo', soloedNames: ['Bass', 'Keys'] })).toBe('Bass and Keys are soloed');
    expect(describeTrackSilence({ kind: 'solo', soloedNames: ['Bass', 'Keys', 'Pad'] })).toBe('3 other tracks are soloed');
  });
});
