import { describe, expect, it } from 'vitest';
import { parseProject } from '../src/app/project-file';
import { chordPitches, parseChord, parsePitch, positionToTick, tickToPosition } from '../mcp/src/music';
import { createMcpServer, createMemoryStore, handleLine } from '../mcp/src/server';
import { songPath } from '../mcp/src/songs';

const decoder = new TextDecoder();

function setup(files: Record<string, string | Uint8Array> = {}) {
  const store = createMemoryStore(files);
  const server = createMcpServer({ store });
  let id = 0;
  const request = async (method: string, params?: Record<string, unknown>) => {
    const response = await server.handle({ jsonrpc: '2.0', id: ++id, method, params });
    if (!response) throw new Error('no response');
    return response as { result?: any; error?: { code: number; message: string } };
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const { result } = await request('tools/call', { name, arguments: args });
    return { isError: !!result.isError, text: result.content[0].text as string, json: () => JSON.parse(result.content[0].text) };
  };
  const ok = async (name: string, args: Record<string, unknown>) => {
    const answer = await call(name, args);
    if (answer.isError) throw new Error(`${name}: ${answer.text}`);
    return answer.json();
  };
  const project = (file: string) => parseProject(decoder.decode(store.files.get(file)!));
  return { store, server, request, call, ok, project };
}

describe('mcp protocol', () => {
  it('initializes with the version the client asks for, or the newest', async () => {
    const { request } = setup();
    const older = await request('initialize', { protocolVersion: '2024-11-05' });
    expect(older.result.protocolVersion).toBe('2024-11-05');
    expect(older.result.capabilities.tools).toBeTruthy();
    const unknown = await request('initialize', { protocolVersion: '1999-01-01' });
    expect(unknown.result.protocolVersion).toBe('2025-06-18');
  });

  it('lists tools with input schemas', async () => {
    const { request } = setup();
    const { result } = await request('tools/list');
    const names = result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain('add_notes');
    expect(names).toContain('export_midi');
    for (const tool of result.tools) expect(tool.inputSchema.type).toBe('object');
  });

  it('answers notifications with nothing and unknown methods with an error', async () => {
    const { server, request } = setup();
    expect(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
    expect((await request('sampling/createMessage')).error?.code).toBe(-32601);
    expect((await request('tools/call', { name: 'nope' })).error?.code).toBe(-32602);
    const bad = await handleLine(server, '{not json');
    expect((bad as { error: { code: number } }).error.code).toBe(-32700);
  });

  it('turns bad input into a tool error the model can read', async () => {
    const { call, ok } = setup();
    await ok('create_song', { file: 'a' });
    const wrongPitch = await call('add_notes', { file: 'a', track: 1, notes: [{ pitch: 'H4', bar: 1 }] });
    expect(wrongPitch.isError).toBe(true);
    expect(wrongPitch.text).toMatch(/note name/);
    const wrongTrack = await call('add_notes', { file: 'a', track: 'Drums', notes: [{ pitch: 'C4', bar: 1 }] });
    expect(wrongTrack.text).toMatch(/This song has: 1\. Track 1/);
    const missing = await call('get_song', { file: 'nothing' });
    expect(missing.text).toMatch(/no song called/);
  });
});

describe('mcp songs', () => {
  it('creates a song Maddie can open', async () => {
    const { ok, project } = setup();
    const song = await ok('create_song', {
      file: 'night drive', bpm: 124, key: 'E harmonic minor', timeSignature: '4/4',
      tracks: ['Keys', 'Bass'], sections: [{ name: 'Intro', bars: 4 }, { name: 'Verse', bars: 8 }],
    });
    expect(song.created).toBe('night drive.maddie');
    expect(song.tracks.map((track: { name: string }) => track.name)).toEqual(['Keys', 'Bass']);
    expect(song.sections).toEqual([{ name: 'Intro', bars: '1–4' }, { name: 'Verse', bars: '5–12' }]);
    const saved = project('night drive.maddie');
    expect(saved.name).toBe('night drive');
    expect(saved.doc.tempo[0].bpm).toBe(124);
    expect(saved.doc.key).toEqual({ root: 4, scale: 'harmonicMinor' });
  });

  it('refuses to overwrite a song unless asked', async () => {
    const { call, ok } = setup();
    await ok('create_song', { file: 'a' });
    expect((await call('create_song', { file: 'a' })).text).toMatch(/already exists/);
    expect((await call('create_song', { file: 'a', overwrite: true })).isError).toBe(false);
  });

  it('adds notes by bar and beat and reads them back', async () => {
    const { ok } = setup();
    await ok('create_song', { file: 'a', bpm: 90 });
    const added = await ok('add_notes', {
      file: 'a', track: 1, notes: [
        { pitch: 'C#4', bar: 1, beat: 1, beats: 1, velocity: 90 },
        { pitch: 'Eb4', bar: 2, beat: 2.5, beats: 0.5 },
      ],
    });
    expect(added.added).toBe(2);
    const { tracks } = await ok('get_notes', { file: 'a' });
    expect(tracks[0].notes.map((note: { id?: string }) => ({ ...note, id: undefined }))).toEqual([
      { pitch: 'C♯4', bar: 1, beat: 1, beats: 1, velocity: 90 },
      { pitch: 'D♯4', bar: 2, beat: 2.5, beats: 0.5, velocity: 100 },
    ]);
  });

  it('writes chord progressions with sharps', async () => {
    const { ok } = setup();
    await ok('create_song', { file: 'a', tracks: ['Keys'] });
    const result = await ok('add_chords', { file: 'a', track: 'keys', chords: [{ chord: 'Bbm7', bar: 1 }, { chord: 'C/E', bar: 2, beats: 2 }] });
    expect(result.chords[0]).toMatch(/^A♯m7 /);
    expect(result.chords[1]).toMatch(/^C\/E /);
    const { tracks } = await ok('get_notes', { file: 'a', track: 1, fromBar: 2, toBar: 2 });
    expect(tracks[0].notes.map((note: { pitch: string }) => note.pitch)).toEqual(['E3', 'C4', 'E4', 'G4']);
    expect(tracks[0].notes.every((note: { beats: number }) => note.beats === 2)).toBe(true);
  });

  it('transforms, copies and deletes notes', async () => {
    const { ok, call } = setup();
    await ok('create_song', { file: 'a', key: 'C major' });
    await ok('add_notes', { file: 'a', track: 1, notes: [{ pitch: 'C4', bar: 1, beat: 1.1 }, { pitch: 'E4', bar: 1, beat: 3 }] });
    await ok('transform_notes', { file: 'a', track: 1, quantize: { grid: '1/16' }, transpose: { degrees: 1 } });
    let { tracks } = await ok('get_notes', { file: 'a', track: 1 });
    expect(tracks[0].notes.map((note: { pitch: string; beat: number }) => [note.pitch, note.beat])).toEqual([['D4', 1], ['F4', 3]]);
    await ok('copy_bars', { file: 'a', fromBar: 1, toBar: 1, to: 2, times: 3 });
    ({ tracks } = await ok('get_notes', { file: 'a', track: 1 }));
    expect(tracks[0].count).toBe(8);
    expect(tracks[0].notes.at(-1).bar).toBe(4);
    expect((await call('delete_notes', { file: 'a', track: 1 })).text).toMatch(/Say which notes/);
    const deleted = await ok('delete_notes', { file: 'a', track: 1, fromBar: 3 });
    expect(deleted).toMatchObject({ deleted: 4, left: 4 });
  });

  it('edits single notes by id', async () => {
    const { ok } = setup();
    await ok('create_song', { file: 'a' });
    const { ids } = await ok('add_notes', { file: 'a', track: 1, notes: [{ pitch: 60, bar: 1 }] });
    const { notes } = await ok('update_notes', { file: 'a', track: 1, changes: [{ id: ids[0], pitch: 'G4', beat: 3, beats: 2, velocity: 64 }] });
    expect(notes[0]).toMatchObject({ pitch: 'G4', bar: 1, beat: 3, beats: 2, velocity: 64 });
  });

  it('changes song settings and tracks', async () => {
    const { ok, call } = setup();
    await ok('create_song', { file: 'a' });
    const song = await ok('set_song', { file: 'a', bpm: 140, key: 'F# dorian', timeSignature: '6/8', name: 'Renamed' });
    expect(song).toMatchObject({ name: 'Renamed', bpm: 140, key: 'F♯ dorian', timeSignature: '6/8' });
    await ok('add_track', { file: 'a', name: 'Drums' });
    expect(await ok('update_track', { file: 'a', track: 'Drums', muted: true, volume: 50 })).toMatchObject({ muted: true, volume: 50 });
    await ok('remove_track', { file: 'a', track: 'Drums' });
    expect((await call('remove_track', { file: 'a', track: 1 })).text).toMatch(/at least one track/);
  });

  it('exports MIDI and imports it back as a new song', async () => {
    const { ok, store } = setup();
    await ok('create_song', { file: 'a', bpm: 100, key: 'A minor', tracks: ['Lead'] });
    await ok('add_notes', { file: 'a', track: 1, notes: [{ pitch: 'A4', bar: 1 }, { pitch: 'C5', bar: 1, beat: 2 }] });
    const exported = await ok('export_midi', { file: 'a' });
    expect(exported.saved).toBe('a.mid');
    expect(store.files.get('a.mid')![0]).toBe(0x4d);
    const imported = await ok('import_midi', { midiFile: 'a.mid', file: 'b' });
    expect(imported).toMatchObject({ created: 'b.maddie', bpm: 100, key: 'A minor' });
    expect(imported.tracks[0].notes).toBe(2);
    const { songs, midiFiles } = await ok('list_songs', {});
    expect(songs.map((song: { file: string }) => song.file)).toEqual(['a.maddie', 'b.maddie']);
    expect(midiFiles).toEqual(['a.mid']);
  });

  it('lists the chords in a key', async () => {
    const { ok } = setup();
    const { degrees } = await ok('chords_in_key', { key: 'A minor' });
    expect(degrees[0]).toEqual({ degree: 'i', chords: ['Am', 'Am7'] });
    expect(degrees[1].degree).toBe('ii°');
  });
});

describe('mcp helpers', () => {
  it('keeps files inside the songs folder', () => {
    expect(songPath('my song', '.maddie')).toBe('my song.maddie');
    expect(songPath('loops/a.mid', '.mid')).toBe('loops/a.mid');
    for (const bad of ['../x', '/etc/passwd', 'C:\\x', 'a//b', '']) expect(() => songPath(bad, '.maddie')).toThrow();
  });

  it('reads pitches the way Maddie writes them', () => {
    expect(parsePitch('C4')).toBe(60);
    expect(parsePitch('c#4')).toBe(61);
    expect(parsePitch('D♭4')).toBe(61);
    expect(parsePitch('B#3')).toBe(60);
    expect(parsePitch('C-1')).toBe(0);
    expect(() => parsePitch('G#9')).toThrow();
  });

  it('reads chord symbols', () => {
    expect(parseChord('Am7').name).toBe('Am7');
    expect(parseChord('Bbmaj7').name).toBe('A♯maj7');
    expect(parseChord('Bdim').name).toBe('B°');
    expect(parseChord('Cm7b5').name).toBe('Cø7');
    expect(parseChord('C6/9').name).toBe('C6/9');
    expect(parseChord('G7b9').name).toBe('G7♭9');
    expect(chordPitches(parseChord('C/G'), 60)).toEqual([55, 60, 64, 67]);
    expect(() => parseChord('Cxyz')).toThrow(/quality/);
  });

  it('turns bar and beat into ticks and back', () => {
    const doc = { ppq: 960, timeSignature: [{ tick: 0, numerator: 3, denominator: 4 }] };
    expect(positionToTick(doc, 2, 1)).toBe(2880);
    expect(positionToTick(doc, 1, 2.5)).toBe(1440);
    expect(tickToPosition(doc, 3840)).toEqual({ bar: 2, beat: 2 });
    expect(() => positionToTick(doc, 1, 4)).toThrow(/past the end/);
  });
});
