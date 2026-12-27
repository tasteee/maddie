import {
  barLength,
  CHORD_FAMILIES,
  chordsInKey,
  createDoc,
  createEditor,
  createId,
  formatKeyName,
  fromMidiVelocity,
  getTrackName,
  parseKey,
  SECTION_COLORS,
  timeSigAt,
  toMidiFile,
  type ChordFamily,
  type Editor,
  type Key,
  type MaddieDoc,
  type Note,
  type NoteInput,
  type Section,
  type Tick,
} from '../../src/core';
import type { MaddieProject } from '../../src/app/project-file';
import {
  barRange,
  barsUntil,
  beatsPerBar,
  beatsToTicks,
  chordPitches,
  fail,
  formatPitch,
  ToolInputError,
  formatVelocity,
  parseChord,
  parseGrid,
  parsePitch,
  parseTimeSignature,
  parseVelocity,
  positionToTick,
  ticksToBeats,
  tickToPosition,
} from './music';
import { LiveConflictError } from './live';
import { fileStem, isLiveFile, openSong, saveSong, songPath, type OpenSongT, type ToolContextT } from './songs';

type ArgsT = Record<string, unknown>;
type JsonSchemaT = Record<string, unknown>;

export interface ToolT {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchemaT;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
  run(args: ArgsT, context: ToolContextT): Promise<unknown>;
}

const DEFAULT_VELOCITY = 100;

// ── Schema pieces ─────────────────────────────────────────────────────

const fileArg = { type: 'string', description: 'The song file in the songs folder, like "night drive.maddie" (".maddie" is added if left off), or "live" for the song open in the Maddie app when it is linked. Edits to "live" show up in the app right away, and the person can undo them there.' };
const trackArg = {
  type: ['string', 'integer'],
  description: 'Which track: its name, its id, or its number in the track list (1 is the first track).',
};
const barArg = (what: string) => ({ type: 'integer', minimum: 1, description: `${what} (bar 1 is the first bar).` });
const notesFilter = {
  ids: { type: 'array', items: { type: 'string' }, description: 'Note ids from get_notes. Leave out to use the bar range.' },
  fromBar: barArg('First bar to include'),
  toBar: barArg('Last bar to include'),
  pitch: { type: ['string', 'integer'], description: 'Only notes of this pitch, like "C♯4".' },
};
const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

// ── Helpers ───────────────────────────────────────────────────────────

function text(value: unknown, label: string, { optional = false } = {}): string | undefined {
  if (value === undefined && optional) return undefined;
  if (typeof value !== 'string' || !value.trim()) return fail(`${label} must be some text.`);
  return value.trim();
}

function bool(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') return fail(`${label} must be true or false.`);
  return value;
}

function numberIn(value: unknown, label: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) return fail(`${label} must be a number from ${min} to ${max}.`);
  return value;
}

function list(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || !value.length) return fail(`${label} must be a list with at least one item.`);
  return value;
}

function record(value: unknown, label: string): ArgsT {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail(`${label} must be an object.`);
  return value as ArgsT;
}

function parseSongKey(value: unknown): Key | null {
  if (value === null || value === 'none' || value === '') return null;
  const key = typeof value === 'string' ? parseKey(value) : null;
  if (!key) return fail(`key ${JSON.stringify(value)} isn't a key Maddie knows. Try "A minor", "F♯ dorian", "E harmonic minor" or "none".`);
  return key;
}

const formatTimeSignature = (doc: MaddieDoc) => `${doc.timeSignature[0].numerator}/${doc.timeSignature[0].denominator}`;

/** A track by name, id or 1-based number. */
function findTrack(editor: Editor, input: unknown): string {
  const tracks = editor.trackList;
  const names = tracks.map((track, index) => `${index + 1}. ${getTrackName(track, index)}`).join(', ');
  if (input === undefined) return fail(`Say which track. This song has: ${names}.`);
  if (typeof input === 'number' && Number.isInteger(input) && tracks[input - 1]) return tracks[input - 1].id;
  if (typeof input === 'string') {
    const wanted = input.trim().toLowerCase();
    const byId = tracks.find((track) => track.id === input.trim());
    const byName = tracks.find((track, index) => getTrackName(track, index).toLowerCase() === wanted);
    const byNumber = /^\d+$/.test(wanted) ? tracks[Number(wanted) - 1] : undefined;
    const found = byId ?? byName ?? byNumber;
    if (found) return found.id;
  }
  return fail(`There's no track ${JSON.stringify(input)}. This song has: ${names}.`);
}

function trackLabel(editor: Editor, trackId: string) {
  const index = editor.trackIds.indexOf(trackId);
  return getTrackName(editor.trackList[index], index);
}

/** Make the track the one commands work on. Chord Tracks hold chords that Maddie renders, so their notes can't be edited here. */
function useMidiTrack(editor: Editor, input: unknown): string {
  const trackId = findTrack(editor, input);
  editor.setActiveTrack(trackId);
  if (editor.chordRegions) return fail(`"${trackLabel(editor, trackId)}" is a Chord Track. Its notes come from its chords, so edit them in Maddie, or add a MIDI track with add_track and use add_chords there.`);
  return trackId;
}

function describeNote(doc: MaddieDoc, note: Note) {
  return {
    id: note.id,
    pitch: formatPitch(note.pitch),
    ...tickToPosition(doc, note.start),
    beats: ticksToBeats(doc, note.duration, note.start),
    velocity: formatVelocity(note.velocity),
    ...(note.muted ? { muted: true } : {}),
  };
}

function pickNotes(editor: Editor, trackId: string, args: ArgsT): Note[] {
  const doc = editor.doc;
  const notes = editor.notes(trackId);
  let picked: readonly Note[] = notes;
  if (args.ids !== undefined) {
    const ids = list(args.ids, 'ids');
    const byId = new Map(notes.map((note) => [note.id, note]));
    const missing = ids.filter((id) => typeof id !== 'string' || !byId.has(id));
    if (missing.length) fail(`These note ids aren't on "${trackLabel(editor, trackId)}": ${missing.slice(0, 8).join(', ')}. Use get_notes to see the ids.`);
    picked = ids.map((id) => byId.get(id as string)!);
  }
  if (args.fromBar !== undefined || args.toBar !== undefined) {
    const [start, end] = barRange(doc, args.fromBar, args.toBar);
    picked = picked.filter((note) => note.start >= start && note.start < end);
  }
  if (args.pitch !== undefined) {
    const pitch = parsePitch(args.pitch);
    picked = picked.filter((note) => note.pitch === pitch);
  }
  return [...picked].sort((a, b) => a.start - b.start || a.pitch - b.pitch);
}

const idsOf = (notes: readonly Note[]) => notes.map((note) => note.id);

function songSummary(song: OpenSongT) {
  const { editor, project, file } = song;
  const doc = editor.doc;
  const end = Math.max(editor.contentEnd(), editor.sections.end);
  return {
    file,
    name: project.name,
    bpm: doc.tempo[0].bpm,
    key: doc.key ? formatKeyName(doc.key) : null,
    timeSignature: formatTimeSignature(doc),
    bars: barsUntil(doc, end),
    sections: editor.sections.ranges().map(({ section, startBar, endBar }) => ({
      name: section.name,
      bars: endBar - 1 > startBar ? `${startBar}–${endBar - 1}` : `${startBar}`,
    })),
    tracks: doc.tracks.map((track, index) => {
      const pitches = track.notes.map((note) => note.pitch);
      const chords = track.chordRegions;
      return {
        track: index + 1,
        id: track.id,
        name: getTrackName(track, index),
        kind: chords ? 'chords' : 'midi',
        notes: track.notes.length,
        ...(pitches.length ? { range: `${formatPitch(Math.min(...pitches))}–${formatPitch(Math.max(...pitches))}` } : {}),
        ...(chords ? { chords: chords.map((region) => `${region.symbol} @ bar ${tickToPosition(doc, region.start).bar}`) } : {}),
        ...(track.muted ? { muted: true } : {}),
        ...(track.solo ? { solo: true } : {}),
        ...(track.gain !== undefined && track.gain !== 1 ? { volume: Math.round(track.gain * 100) } : {}),
      };
    }),
  };
}

function setSections(editor: Editor, input: unknown) {
  const items = Array.isArray(input) ? input : fail('sections must be a list like [{ "name": "Verse", "bars": 8 }].');
  const sections: Section[] = items.map((raw, index) => {
    const item = record(raw, `sections[${index}]`);
    const bars = item.bars;
    if (typeof bars !== 'number' || !Number.isInteger(bars) || bars < 1 || bars > 999) fail(`sections[${index}].bars must be a whole number of bars from 1 to 999.`);
    return {
      id: createId(),
      name: text(item.name, `sections[${index}].name`)!,
      color: SECTION_COLORS[index % SECTION_COLORS.length].color,
      durationBars: bars as number,
    };
  });
  editor.transact('Set sections', (tx) => tx.setMeta('sections', sections));
}

async function writeNewSong(context: ToolContextT, file: string, project: MaddieProject, overwrite: unknown) {
  if (isLiveFile(file.replace(/\.maddie$/i, ''))) return fail('"live" is the song open in Maddie. Pick another file name for a new song.');
  if (await context.store.exists(file) && bool(overwrite, 'overwrite') !== true) {
    return fail(`"${file}" already exists. Pick another name, or pass overwrite: true to replace it.`);
  }
  const song: OpenSongT = { file, project, editor: createEditor({ doc: project.doc }) };
  await saveSong(context, song);
  return song;
}

/** Open, change, save, and say what changed. */
async function editSong(context: ToolContextT, args: ArgsT, change: (song: OpenSongT) => unknown) {
  for (let attempt = 1; ; attempt++) {
    const song = await openSong(context, args.file);
    const result = change(song);
    try {
      await saveSong(context, song, context.label);
      return result;
    } catch (error) {
      // The person changed the open song meanwhile: read it again and redo the edit on top, once.
      const isConflict = error instanceof LiveConflictError;
      if (!isConflict || attempt >= 2) throw isConflict ? new ToolInputError('The song kept changing in Maddie while this edit was made. Try again.') : error;
    }
  }
}

// ── Tools ─────────────────────────────────────────────────────────────

const noteItem = object({
  pitch: { type: ['string', 'integer'], description: 'Note name like "C♯4" (C4 is middle C, 60) or a MIDI number.' },
  bar: barArg('Bar the note starts in'),
  beat: { type: 'number', minimum: 1, description: 'Beat in the bar, from 1. Fractions are fine: 2.5 is the "and" of beat 2. Default 1.' },
  beats: { type: 'number', exclusiveMinimum: 0, description: 'Length in beats. 1 = a quarter note in 4/4, 0.5 = an eighth. Default 1.' },
  velocity: { type: 'integer', minimum: 1, maximum: 127, description: `How hard it is played, 1–127. Default ${DEFAULT_VELOCITY}.` },
}, ['pitch', 'bar']);

export const TOOLS: ToolT[] = [
  {
    name: 'list_songs',
    title: 'List songs',
    description: 'List the Maddie songs (.maddie) and MIDI files (.mid) in the songs folder, with each song\'s tempo, key and tracks, and the song open in the Maddie app when it is linked (file "live").',
    inputSchema: object({}),
    annotations: { readOnlyHint: true },
    async run(_args, context) {
      const files = await context.store.list();
      const songs = [];
      for (const { file, modified } of files.filter(({ file }) => /\.maddie$/i.test(file))) {
        try {
          const song = await openSong(context, file);
          const { name, bpm, key, timeSignature, bars, tracks } = songSummary(song);
          songs.push({ file, name, bpm, key, timeSignature, bars, tracks: tracks.map((track) => track.name), modified: new Date(modified).toISOString() });
        } catch (error) {
          songs.push({ file, error: (error as Error).message });
        }
      }
      const midiFiles = files.filter(({ file }) => /\.(mid|midi)$/i.test(file)).map(({ file }) => file);
      const live = context.live?.isLinked ? await openSong(context, 'live').then((song) => {
        const { name, bpm, key, timeSignature, bars, tracks } = songSummary(song);
        return { file: 'live', name, bpm, key, timeSignature, bars, tracks: tracks.map((track) => track.name) };
      }, (error: Error) => ({ file: 'live', error: error.message })) : null;
      return {
        folder: context.store.location,
        live: live ?? 'Not linked. In Maddie, the Project menu has "Live link to AI" to edit the open song here.',
        songs,
        midiFiles,
      };
    },
  },
  {
    name: 'create_song',
    title: 'Create a song',
    description: 'Start a new Maddie song file. Set its tempo, key, time signature, named tracks and section labels up front if you know them.',
    inputSchema: object({
      file: fileArg,
      name: { type: 'string', description: 'The song\'s title. Defaults to the file name.' },
      bpm: { type: 'number', minimum: 20, maximum: 400, description: 'Tempo. Default 120.' },
      key: { type: 'string', description: 'Like "A minor", "F♯ dorian", "E harmonic minor". Leave out for no key.' },
      timeSignature: { type: 'string', description: 'Like "4/4" (default), "3/4" or "6/8".' },
      tracks: { type: 'array', items: { type: 'string' }, description: 'Track names, like ["Piano", "Bass", "Drums"]. Default one track.' },
      sections: { type: 'array', items: object({ name: { type: 'string' }, bars: { type: 'integer', minimum: 1 } }, ['name', 'bars']), description: 'Section labels in order, like [{ "name": "Intro", "bars": 4 }].' },
      overwrite: { type: 'boolean', description: 'Replace a song that already has this file name. Default false.' },
    }, ['file']),
    async run(args, context) {
      const file = songPath(args.file, '.maddie');
      const bpm = numberIn(args.bpm, 'bpm', 20, 400) ?? 120;
      const sig = args.timeSignature === undefined ? { numerator: 4, denominator: 4 } : parseTimeSignature(args.timeSignature);
      const doc = createDoc({
        tempo: [{ tick: 0, bpm }],
        timeSignature: [{ tick: 0, ...sig }],
        key: args.key === undefined ? null : parseSongKey(args.key),
      });
      const editor = createEditor({ doc });
      const names = args.tracks === undefined ? [] : list(args.tracks, 'tracks').map((name, index) => text(name, `tracks[${index}]`)!);
      if (names.length) {
        editor.commands.renameTrack(editor.trackIds[0], names[0]);
        for (const name of names.slice(1)) editor.commands.addTrack({ name });
      }
      if (args.sections !== undefined) setSections(editor, args.sections);
      const project: MaddieProject = { format: 'maddie', version: 1, name: text(args.name, 'name', { optional: true }) ?? fileStem(file), doc: editor.doc };
      const song = await writeNewSong(context, file, project, args.overwrite);
      return { created: file, folder: context.store.location, ...songSummary(song) };
    },
  },
  {
    name: 'get_song',
    title: 'Read a song',
    description: 'A song\'s overview: tempo, key, time signature, length, sections and tracks (with note counts and ranges). Use get_notes for the notes themselves.',
    inputSchema: object({ file: fileArg }, ['file']),
    annotations: { readOnlyHint: true },
    async run(args, context) {
      return songSummary(await openSong(context, args.file));
    },
  },
  {
    name: 'get_notes',
    title: 'Read notes',
    description: 'The notes on one track, or on every track, with each note\'s id, pitch, bar, beat, length in beats and velocity (1–127). Narrow it with fromBar/toBar.',
    inputSchema: object({ file: fileArg, track: { ...trackArg, description: `${trackArg.description} Leave out for every track.` }, fromBar: notesFilter.fromBar, toBar: notesFilter.toBar }, ['file']),
    annotations: { readOnlyHint: true },
    async run(args, context) {
      const { editor } = await openSong(context, args.file);
      const doc = editor.doc;
      const trackIds = args.track === undefined ? editor.trackIds : [findTrack(editor, args.track)];
      const limit = 3000;
      let shown = 0;
      const tracks = trackIds.map((trackId) => {
        const notes = pickNotes(editor, trackId, { fromBar: args.fromBar, toBar: args.toBar });
        const room = Math.max(0, limit - shown);
        shown += Math.min(room, notes.length);
        return {
          track: trackLabel(editor, trackId),
          id: trackId,
          count: notes.length,
          notes: notes.slice(0, room).map((note) => describeNote(doc, note)),
          ...(notes.length > room ? { cutOff: `Only the first ${room} notes are shown. Ask for fewer bars to see the rest.` } : {}),
        };
      });
      return { timeSignature: formatTimeSignature(doc), tracks };
    },
  },
  {
    name: 'set_song',
    title: 'Change song settings',
    description: 'Change a song\'s title, tempo, key or time signature. Notes stay where they are.',
    inputSchema: object({
      file: fileArg,
      name: { type: 'string' },
      bpm: { type: 'number', minimum: 20, maximum: 400 },
      key: { type: 'string', description: 'Like "A minor" or "F♯ dorian". "none" clears it.' },
      timeSignature: { type: 'string', description: 'Like "4/4", "3/4" or "6/8".' },
    }, ['file']),
    async run(args, context) {
      return editSong(context, args, (song) => {
        const { editor } = song;
        const name = text(args.name, 'name', { optional: true });
        if (name) song.project = { ...song.project, name };
        const bpm = numberIn(args.bpm, 'bpm', 20, 400);
        if (bpm !== undefined) editor.commands.setTempo(bpm);
        if (args.key !== undefined) editor.commands.setKey(parseSongKey(args.key));
        if (args.timeSignature !== undefined) {
          const { numerator, denominator } = parseTimeSignature(args.timeSignature);
          editor.commands.setTimeSignature(numerator, denominator);
        }
        return songSummary(song);
      });
    },
  },
  {
    name: 'set_sections',
    title: 'Label song sections',
    description: 'Replace the song\'s section labels (Intro, Verse, Chorus…) shown above the bars. Sections run back to back from bar 1. An empty list removes them. Notes are not moved.',
    inputSchema: object({
      file: fileArg,
      sections: { type: 'array', items: object({ name: { type: 'string' }, bars: { type: 'integer', minimum: 1 } }, ['name', 'bars']) },
    }, ['file', 'sections']),
    async run(args, context) {
      return editSong(context, args, (song) => {
        setSections(song.editor, args.sections);
        return { sections: songSummary(song).sections };
      });
    },
  },
  {
    name: 'add_track',
    title: 'Add a track',
    description: 'Add a MIDI track to the end of the track list.',
    inputSchema: object({ file: fileArg, name: { type: 'string', description: 'Like "Bass". Default "Track N".' } }, ['file']),
    async run(args, context) {
      return editSong(context, args, ({ editor }) => {
        const track = editor.commands.addTrack({ name: text(args.name, 'name', { optional: true }) });
        return { added: track.name, id: track.id, track: editor.trackIds.indexOf(track.id) + 1 };
      });
    },
  },
  {
    name: 'update_track',
    title: 'Change a track',
    description: 'Rename a track, mute or solo it, or set its volume.',
    inputSchema: object({
      file: fileArg,
      track: trackArg,
      name: { type: 'string' },
      muted: { type: 'boolean' },
      solo: { type: 'boolean' },
      volume: { type: 'number', minimum: 0, maximum: 100, description: 'Track volume in percent.' },
    }, ['file', 'track']),
    async run(args, context) {
      return editSong(context, args, ({ editor }) => {
        const trackId = findTrack(editor, args.track);
        const name = text(args.name, 'name', { optional: true });
        if (name) editor.commands.renameTrack(trackId, name);
        const muted = bool(args.muted, 'muted');
        if (muted !== undefined) editor.commands.setTrackMuted(trackId, muted);
        const solo = bool(args.solo, 'solo');
        if (solo !== undefined) editor.commands.setTrackSolo(trackId, solo);
        const volume = numberIn(args.volume, 'volume', 0, 100);
        if (volume !== undefined) editor.commands.setTrackGain(trackId, volume / 100);
        const track = editor.trackList.find((item) => item.id === trackId)!;
        return { track: trackLabel(editor, trackId), muted: !!track.muted, solo: !!track.solo, volume: Math.round((track.gain ?? 1) * 100) };
      });
    },
  },
  {
    name: 'remove_track',
    title: 'Remove a track',
    description: 'Delete a track and all its notes. A song always keeps at least one track.',
    inputSchema: object({ file: fileArg, track: trackArg }, ['file', 'track']),
    annotations: { destructiveHint: true },
    async run(args, context) {
      return editSong(context, args, ({ editor }) => {
        const trackId = findTrack(editor, args.track);
        const name = trackLabel(editor, trackId);
        if (!editor.commands.removeTrack(trackId)) fail('A song needs at least one track, so the last track stays.');
        return { removed: name, tracks: editor.trackList.map((track, index) => getTrackName(track, index)) };
      });
    },
  },
  {
    name: 'add_notes',
    title: 'Add notes',
    description: 'Add notes to a MIDI track. Place each note by bar and beat (both from 1) and give its length in beats.',
    inputSchema: object({ file: fileArg, track: trackArg, notes: { type: 'array', items: noteItem, minItems: 1 } }, ['file', 'track', 'notes']),
    async run(args, context) {
      return editSong(context, args, ({ editor }) => {
        const trackId = useMidiTrack(editor, args.track);
        const doc = editor.doc;
        const inputs: NoteInput[] = list(args.notes, 'notes').map((raw, index) => {
          const note = record(raw, `notes[${index}]`);
          const label = `notes[${index}]`;
          const start = positionToTick(doc, note.bar, note.beat ?? 1, label);
          return {
            pitch: parsePitch(note.pitch, `${label}.pitch`),
            start,
            duration: beatsToTicks(doc, note.beats ?? 1, start, `${label}.beats`),
            velocity: parseVelocity(note.velocity, fromMidiVelocity(DEFAULT_VELOCITY)),
          };
        });
        const added = editor.commands.add(inputs, { select: false });
        return { track: trackLabel(editor, trackId), added: added.length, ids: idsOf(added) };
      });
    },
  },
  {
    name: 'add_chords',
    title: 'Add chords',
    description: 'Write chords as notes on a MIDI track, like a chord progression. Each chord takes a symbol ("Am7", "F♯maj7", "Bbsus2", "C/E"), a bar and beat, and a length in beats. Note names come out as sharps.',
    inputSchema: object({
      file: fileArg,
      track: trackArg,
      chords: {
        type: 'array',
        minItems: 1,
        items: object({
          chord: { type: 'string', description: 'Like "Am", "G7", "Cmaj7", "D♯m7", "Fsus2", "C/E".' },
          bar: barArg('Bar the chord starts in'),
          beat: { type: 'number', minimum: 1, description: 'Beat in the bar, from 1. Default 1.' },
          beats: { type: 'number', exclusiveMinimum: 0, description: 'Length in beats. Default: one whole bar.' },
          inversion: { type: 'integer', minimum: 0, maximum: 6, description: '0 = root position (default), 1 = first inversion…' },
          velocity: { type: 'integer', minimum: 1, maximum: 127 },
        }, ['chord', 'bar']),
      },
      near: { type: ['string', 'integer'], description: 'Where the chords sit: each chord\'s lowest note lands near this pitch. Default "C4".' },
    }, ['file', 'track', 'chords']),
    async run(args, context) {
      return editSong(context, args, ({ editor }) => {
        const trackId = useMidiTrack(editor, args.track);
        const doc = editor.doc;
        const near = args.near === undefined ? 60 : parsePitch(args.near, 'near');
        const written: string[] = [];
        const inputs: NoteInput[] = list(args.chords, 'chords').flatMap((raw, index) => {
          const item = record(raw, `chords[${index}]`);
          const label = `chords[${index}]`;
          const chord = parseChord(item.chord);
          const start = positionToTick(doc, item.bar, item.beat ?? 1, label);
          const beats = item.beats ?? beatsPerBar(doc, item.bar as number) - ((typeof item.beat === 'number' ? item.beat : 1) - 1);
          const duration = beatsToTicks(doc, beats, start, `${label}.beats`);
          const inversion = numberIn(item.inversion, `${label}.inversion`, 0, 6) ?? 0;
          const velocity = parseVelocity(item.velocity, fromMidiVelocity(DEFAULT_VELOCITY));
          const pitches = chordPitches(chord, near, Math.round(inversion));
          written.push(`${chord.name} (${pitches.map(formatPitch).join(' ')})`);
          return pitches.map((pitch) => ({ pitch, start, duration, velocity }));
        });
        const added = editor.commands.add(inputs, { select: false });
        return { track: trackLabel(editor, trackId), chords: written, notesAdded: added.length };
      });
    },
  },
  {
    name: 'update_notes',
    title: 'Edit notes',
    description: 'Change single notes by id: pitch, position, length, velocity or mute. Fields you leave out stay as they are.',
    inputSchema: object({
      file: fileArg,
      track: trackArg,
      changes: {
        type: 'array',
        minItems: 1,
        items: object({
          id: { type: 'string' },
          pitch: { type: ['string', 'integer'] },
          bar: { type: 'integer', minimum: 1 },
          beat: { type: 'number', minimum: 1 },
          beats: { type: 'number', exclusiveMinimum: 0 },
          velocity: { type: 'integer', minimum: 1, maximum: 127 },
          muted: { type: 'boolean' },
        }, ['id']),
      },
    }, ['file', 'track', 'changes']),
    async run(args, context) {
      return editSong(context, args, ({ editor }) => {
        const trackId = useMidiTrack(editor, args.track);
        const doc = editor.doc;
        const changes = list(args.changes, 'changes').map((raw, index) => {
          const item = record(raw, `changes[${index}]`);
          const label = `changes[${index}]`;
          const note = typeof item.id === 'string' ? editor.getNote(item.id, trackId) : undefined;
          if (!note) return fail(`${label}: there's no note with id ${JSON.stringify(item.id)} on "${trackLabel(editor, trackId)}".`);
          const now = tickToPosition(doc, note.start);
          const moves = item.bar !== undefined || item.beat !== undefined;
          const start = moves ? positionToTick(doc, item.bar ?? now.bar, item.beat ?? (item.bar !== undefined ? 1 : now.beat), label) : note.start;
          return {
            id: note.id,
            start,
            ...(item.pitch !== undefined ? { pitch: parsePitch(item.pitch, `${label}.pitch`) } : {}),
            ...(item.beats !== undefined ? { duration: beatsToTicks(doc, item.beats, start, `${label}.beats`) } : {}),
            ...(item.velocity !== undefined ? { velocity: parseVelocity(item.velocity, note.velocity) } : {}),
            ...(item.muted !== undefined ? { muted: bool(item.muted, `${label}.muted`) } : {}),
          };
        });
        editor.commands.update(changes);
        const updated = editor.doc;
        return { track: trackLabel(editor, trackId), notes: changes.map(({ id }) => describeNote(updated, editor.getNote(id, trackId)!)) };
      });
    },
  },
  {
    name: 'transform_notes',
    title: 'Transform notes',
    description: 'Change many notes at once: transpose, move, quantize, set or ramp velocity, humanize, strum chords, or make notes legato. Pick notes by ids, by a bar range, by pitch, or leave all three out for the whole track. Steps run in the order listed.',
    inputSchema: object({
      file: fileArg,
      track: trackArg,
      ...notesFilter,
      transpose: object({ semitones: { type: 'integer' }, degrees: { type: 'integer', description: 'Scale steps in the song\'s key.' } }),
      move: object({ bars: { type: 'integer' }, beats: { type: 'number' } }),
      quantize: object({ grid: { type: 'string', description: '"1/16", "1/8", "1/8T", "1/4." or "bar".' }, strength: { type: 'number', minimum: 0, maximum: 100, description: 'Percent. Default 100.' }, starts: { type: 'boolean', description: 'Snap note starts. Default true.' }, ends: { type: 'boolean', description: 'Snap note ends too.' } }, ['grid']),
      velocity: object({
        set: { type: 'integer', minimum: 1, maximum: 127 },
        add: { type: 'integer', minimum: -126, maximum: 126 },
        scale: { type: 'number', minimum: 0, maximum: 4, description: 'Multiply, like 0.8.' },
        ramp: object({ from: { type: 'integer', minimum: 1, maximum: 127 }, to: { type: 'integer', minimum: 1, maximum: 127 } }, ['from', 'to']),
      }),
      humanize: object({ timing: { type: 'number', minimum: 0, maximum: 0.5, description: 'Most a note moves, in beats, like 0.03.' }, velocity: { type: 'integer', minimum: 0, maximum: 64, description: 'Most velocity changes, like 8.' } }),
      strum: object({ direction: { type: 'string', enum: ['down', 'up'] }, amount: { type: 'number', minimum: 0, maximum: 1 } }, ['direction']),
      legato: { type: 'boolean', description: 'Stretch each note to the start of the next.' },
    }, ['file', 'track']),
    async run(args, context) {
      return editSong(context, args, ({ editor }) => {
        const trackId = useMidiTrack(editor, args.track);
        const doc = editor.doc;
        const notes = pickNotes(editor, trackId, args);
        if (!notes.length) return fail(`No notes on "${trackLabel(editor, trackId)}" match. Use get_notes to see what's there.`);
        const ids = idsOf(notes);
        const firstStart = Math.min(...notes.map((note) => note.start));
        const done: string[] = [];
        if (args.transpose !== undefined) {
          const by = record(args.transpose, 'transpose');
          if (typeof by.degrees === 'number') {
            if (!doc.key) fail('transpose.degrees needs the song to have a key. Set one with set_song, or use semitones.');
            editor.commands.transpose(ids, { degrees: Math.round(by.degrees) });
            done.push(`transposed ${by.degrees} scale steps`);
          } else if (typeof by.semitones === 'number') {
            editor.commands.transpose(ids, { semitones: Math.round(by.semitones) });
            done.push(`transposed ${by.semitones} semitones`);
          } else fail('transpose needs semitones or degrees.');
        }
        if (args.move !== undefined) {
          const by = record(args.move, 'move');
          const bars = numberIn(by.bars, 'move.bars', -9999, 9999) ?? 0;
          const beats = numberIn(by.beats, 'move.beats', -99999, 99999) ?? 0;
          const sig = timeSigAt(firstStart, doc.timeSignature);
          const ticks = Math.round(bars * barLength(sig, doc.ppq) + beats * (doc.ppq * 4) / sig.denominator);
          editor.commands.move(ids, { ticks });
          done.push(`moved ${bars ? `${bars} bars ` : ''}${beats ? `${beats} beats` : ''}`.trim());
        }
        if (args.quantize !== undefined) {
          const q = record(args.quantize, 'quantize');
          const grid = parseGrid(doc, q.grid, firstStart);
          const strength = (numberIn(q.strength, 'quantize.strength', 0, 100) ?? 100) / 100;
          editor.commands.quantize(ids, { grid, strength, starts: bool(q.starts, 'quantize.starts') ?? true, ends: bool(q.ends, 'quantize.ends') ?? false });
          done.push(`quantized to ${q.grid}`);
        }
        if (args.velocity !== undefined) {
          const v = record(args.velocity, 'velocity');
          if (v.set !== undefined) editor.commands.setVelocity(ids, { mode: 'absolute', value: parseVelocity(v.set, 0) });
          if (v.add !== undefined) editor.commands.setVelocity(ids, { mode: 'relative', value: (numberIn(v.add, 'velocity.add', -126, 126) ?? 0) / 127 });
          if (v.scale !== undefined) editor.commands.setVelocity(ids, { mode: 'scale', value: numberIn(v.scale, 'velocity.scale', 0, 4)! });
          if (v.ramp !== undefined) {
            const ramp = record(v.ramp, 'velocity.ramp');
            editor.commands.rampVelocity(ids, parseVelocity(ramp.from, 0), parseVelocity(ramp.to, 0));
          }
          done.push('changed velocity');
        }
        if (args.humanize !== undefined) {
          const h = record(args.humanize, 'humanize');
          const timing = (numberIn(h.timing, 'humanize.timing', 0, 0.5) ?? 0) * doc.ppq;
          const velocity = (numberIn(h.velocity, 'humanize.velocity', 0, 64) ?? 0) / 127;
          editor.commands.humanize(ids, { timing, velocity });
          done.push('humanized');
        }
        if (args.strum !== undefined) {
          const s = record(args.strum, 'strum');
          if (s.direction !== 'down' && s.direction !== 'up') fail('strum.direction must be "down" or "up".');
          editor.commands.strum(ids, s.direction as 'down' | 'up', numberIn(s.amount, 'strum.amount', 0, 1) ?? 0.3);
          done.push(`strummed ${s.direction}`);
        }
        if (bool(args.legato, 'legato')) {
          editor.commands.legato(ids);
          done.push('made legato');
        }
        if (!done.length) fail('Say what to do: transpose, move, quantize, velocity, humanize, strum or legato.');
        return { track: trackLabel(editor, trackId), notes: ids.length, done };
      });
    },
  },
  {
    name: 'delete_notes',
    title: 'Delete notes',
    description: 'Delete notes from a track by ids, by bar range, by pitch, or every note with all: true.',
    inputSchema: object({ file: fileArg, track: trackArg, ...notesFilter, all: { type: 'boolean', description: 'Delete every note on the track.' } }, ['file', 'track']),
    annotations: { destructiveHint: true },
    async run(args, context) {
      return editSong(context, args, ({ editor }) => {
        const trackId = useMidiTrack(editor, args.track);
        const hasFilter = args.ids !== undefined || args.fromBar !== undefined || args.toBar !== undefined || args.pitch !== undefined;
        if (!hasFilter && bool(args.all, 'all') !== true) fail('Say which notes: ids, fromBar/toBar, pitch, or all: true for the whole track.');
        const notes = pickNotes(editor, trackId, args);
        editor.commands.delete(idsOf(notes));
        return { track: trackLabel(editor, trackId), deleted: notes.length, left: editor.notes(trackId).length };
      });
    },
  },
  {
    name: 'copy_bars',
    title: 'Copy bars',
    description: 'Copy the notes in a range of bars to another bar, once or several times in a row. Good for repeating a loop or a chorus. Copies every MIDI track unless you name some.',
    inputSchema: object({
      file: fileArg,
      fromBar: barArg('First bar to copy'),
      toBar: barArg('Last bar to copy'),
      to: barArg('Bar where the first copy starts'),
      times: { type: 'integer', minimum: 1, maximum: 64, description: 'How many copies, back to back. Default 1.' },
      tracks: { type: 'array', items: trackArg, description: 'Tracks to copy. Default every MIDI track.' },
    }, ['file', 'fromBar', 'toBar', 'to']),
    async run(args, context) {
      return editSong(context, args, ({ editor }) => {
        const doc = editor.doc;
        const [start, end] = barRange(doc, args.fromBar, args.toBar);
        const target = positionToTick(doc, args.to, 1, 'to');
        const times = numberIn(args.times, 'times', 1, 64) ?? 1;
        const span = end - start;
        if (target < end && target + span * times > start) fail('The copies would land on top of the bars being copied. Pick a "to" bar after toBar.');
        const trackIds = args.tracks === undefined
          ? doc.tracks.filter((track) => !track.chordRegions).map((track) => track.id)
          : list(args.tracks, 'tracks').map((track) => useMidiTrack(editor, track));
        const copied: Record<string, number> = {};
        for (const trackId of trackIds) {
          editor.setActiveTrack(trackId);
          const source = editor.notes(trackId).filter((note) => note.start >= start && note.start < end);
          const copies: NoteInput[] = [];
          for (let round = 0; round < times; round++) {
            const offset: Tick = target - start + round * span;
            copies.push(...source.map((note) => ({ ...note, id: undefined, start: note.start + offset })));
          }
          if (copies.length) editor.commands.add(copies, { select: false });
          copied[trackLabel(editor, trackId)] = copies.length;
        }
        return { copiedNotes: copied, times };
      });
    },
  },
  {
    name: 'chords_in_key',
    title: 'Chords in a key',
    description: 'The chords that fit a key, by scale degree (i, ii°, III…). Useful before writing a progression.',
    inputSchema: object({
      key: { type: 'string', description: 'Like "A minor" or "E harmonic minor".' },
      families: { type: 'array', items: { type: 'string', enum: CHORD_FAMILIES.map(({ id }) => id) }, description: 'Kinds of chords. Default triad and seventh.' },
    }, ['key']),
    annotations: { readOnlyHint: true },
    async run(args) {
      const key = parseSongKey(args.key) ?? fail('chords_in_key needs a key.');
      const families = new Set<ChordFamily>(args.families === undefined ? ['triad', 'seventh'] : list(args.families, 'families') as ChordFamily[]);
      return {
        key: formatKeyName(key),
        degrees: chordsInKey(key).map(({ degree, chords }) => ({
          degree,
          chords: chords.filter((chord) => families.has(chord.type.family)).map((chord) => chord.name),
        })),
      };
    },
  },
  {
    name: 'export_midi',
    title: 'Export MIDI',
    description: 'Save a song as a standard MIDI file (.mid) in the songs folder, for a DAW like Ableton. One MIDI track per Maddie track, with tempo, time signature, key and section markers.',
    inputSchema: object({
      file: fileArg,
      out: { type: 'string', description: 'The .mid file name. Default: the song\'s name.' },
      includeMuted: { type: 'boolean', description: 'Include muted tracks. Default false, like the app.' },
    }, ['file']),
    async run(args, context) {
      const { editor, file, project, live } = await openSong(context, args.file);
      const stem = live ? project.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').trim() || 'live' : fileStem(file);
      const out = songPath(args.out ?? stem, '.mid');
      const bytes = toMidiFile(editor.doc, { skipMuted: bool(args.includeMuted, 'includeMuted') !== true });
      await context.store.write(out, bytes);
      return { saved: out, folder: context.store.location, bytes: bytes.length };
    },
  },
  {
    name: 'import_midi',
    title: 'Import MIDI',
    description: 'Turn a .mid file in the songs folder into a new Maddie song, one track per MIDI track, keeping its tempo, time signature and key.',
    inputSchema: object({
      midiFile: { type: 'string', description: 'The .mid file in the songs folder.' },
      file: { ...fileArg, description: 'The new song\'s file name. Default: the MIDI file\'s name.' },
      name: { type: 'string' },
      overwrite: { type: 'boolean' },
    }, ['midiFile']),
    async run(args, context) {
      const midiFile = songPath(args.midiFile, '.mid');
      if (!(await context.store.exists(midiFile))) return fail(`There's no "${midiFile}" in ${context.store.location}.`);
      const editor = createEditor();
      try {
        editor.commands.importMidi(await context.store.read(midiFile));
      } catch (error) {
        return fail(`"${midiFile}" couldn't be read as MIDI: ${(error as Error).message}`);
      }
      const file = songPath(args.file ?? fileStem(midiFile), '.maddie');
      const project: MaddieProject = { format: 'maddie', version: 1, name: text(args.name, 'name', { optional: true }) ?? fileStem(midiFile), doc: editor.doc };
      const song = await writeNewSong(context, file, project, args.overwrite);
      return { created: file, ...songSummary(song) };
    },
  },
];

export const INSTRUCTIONS = [
  'These tools read and write Maddie songs (.maddie files) in one songs folder. Maddie is a MIDI composition app (https://tasteee.github.io/maddie).',
  'Positions are bar and beat, both counted from 1. Beat 2.5 is the "and" of beat 2. Lengths are in beats: in 4/4 a beat is a quarter note.',
  'Pitches are note names with an octave: C4 is middle C (MIDI 60). Maddie writes every note name with sharps (C♯, D♯, F♯, G♯, A♯), never flats.',
  'Velocity is 1–127. Each tool saves the file right away. To hear a song file, the person opens it in Maddie (Project menu, Local project folder).',
  'When the Maddie app is linked (list_songs shows "live"), use file "live" to work on the song the person has open: each edit shows up in the app at once as one step they can undo. Prefer "live" when the person talks about the song they have open.',
  'Start with list_songs or get_song. get_notes shows note ids for update_notes, transform_notes and delete_notes.',
].join('\n');
