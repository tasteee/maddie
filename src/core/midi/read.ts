import { parsePitchClass } from '../music/pitch';
import { SCALES } from '../music/scale';
import { fromMidiVelocity } from '../music/velocity';
import type { Key, NoteInput, ScaleId, TempoEvent, TimeSigEvent } from '../types';
import { MADDIE_KEY_PREFIX } from './write';

/** The notes of one MIDI track chunk. */
export type MidiTrackT = {
  /** From the track-name meta event, if the file has one. */
  name?: string;
  /** Rescaled to `ppq`, sorted by start. */
  notes: NoteInput[];
};

export interface MidiImport {
  /** Ticks per quarter in the file (notes are already rescaled to `ppq`). */
  sourcePpq: number;
  format: number;
  tempo: TempoEvent[];
  timeSignature: TimeSigEvent[];
  key: Key | null;
  /** All notes from every track, rescaled to `ppq`, sorted by start. */
  notes: NoteInput[];
  /** One entry per MIDI track that has notes (a tempo-only track is left out), in file order. */
  tracks: MidiTrackT[];
  trackNames: string[];
  /** Marker meta events, sorted by tick. Maddie writes one at the start of each section. */
  markers: MidiMarkerT[];
  /** Where the first track ends. Maddie ends it where the last section ends. */
  conductorEnd: number;
  /** Performance events that were read past: the imported notes play without them. */
  skipped: MidiSkippedT;
  /** The file ended partway through an event or a track. The notes before that point are kept. */
  isTruncated: boolean;
}

export type MidiMarkerT = { tick: number; name: string };

/** Events in the file that Maddie reads past, counted so an import can say what it left out. */
export type MidiSkippedT = {
  /** Control changes (sustain pedal, mod wheel, volume…). */
  controllers: number;
  /** Of those, sustain pedal changes, which change how long notes ring. */
  sustain: number;
  /** Pitch bends away from center (a reset to center changes nothing). */
  pitchBends: number;
  programChanges: number;
  aftertouch: number;
  sysex: number;
};

/** Reads the exact key from a `maddie:key=E harmonicMinor` text event. */
export function parseKeyText(value: string): Key | null {
  if (!value.startsWith(MADDIE_KEY_PREFIX)) return null;
  const [rootName, scale] = value.slice(MADDIE_KEY_PREFIX.length).trim().split(/\s+/);
  const root = rootName ? parsePitchClass(rootName) : null;
  if (root === null || !scale || !Object.prototype.hasOwnProperty.call(SCALES, scale)) return null;
  return { root, scale: scale as ScaleId };
}

export interface MidiImportOptions {
  /** Target ticks per quarter (default 960). */
  ppq?: number;
}

/** Major key root (pitch class) by sharps/flats count, −7 … +7. */
const SF_TO_MAJOR: Record<number, number> = { [-7]: 11, [-6]: 6, [-5]: 1, [-4]: 8, [-3]: 3, [-2]: 10, [-1]: 5, 0: 0, 1: 7, 2: 2, 3: 9, 4: 4, 5: 11, 6: 6, 7: 1 };

export class MidiParseError extends Error {}

/** True for a file named .mid, .midi or .smf, or typed as MIDI. */
export const isMidiFile = (file: { name: string; type?: string }) =>
  /\.(mid|midi|smf)$/i.test(file.name) || file.type === 'audio/midi' || file.type === 'audio/x-midi';

const MIN_BPM = 20;
const MAX_BPM = 400;
/** 2^6: a 64th note. Larger powers aren't real meters. */
const MAX_DENOMINATOR_POWER = 6;

/** Parse a Standard MIDI File (type 0 or 1). */
export function fromMidiFile(input: ArrayBuffer | Uint8Array, { ppq = 960 }: MidiImportOptions = {}): MidiImport {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o: number) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (bytes.length < 14 || tag(0) !== 'MThd') throw new MidiParseError('Not a MIDI file');

  const headerLen = dv.getUint32(4);
  if (headerLen < 6 || 8 + headerLen > bytes.length) throw new MidiParseError('The file header is damaged');
  const format = dv.getUint16(8);
  const ntracks = dv.getUint16(10);
  const division = dv.getUint16(12);
  if (format === 2) throw new MidiParseError('Format 2 MIDI files (separate patterns) are not supported');
  if (format > 2) throw new MidiParseError('Unknown MIDI file format');
  if (division & 0x8000) throw new MidiParseError('SMPTE time division is not supported');
  const sourcePpq = division || 480;
  const scale = (t: number) => Math.round((t * ppq) / sourcePpq);

  const tempo: TempoEvent[] = [];
  const timeSignature: TimeSigEvent[] = [];
  let key: Key | null = null;
  let exactKey: Key | null = null;
  const markers: MidiMarkerT[] = [];
  let conductorEnd = 0;
  const notes: NoteInput[] = [];
  const trackNames: string[] = [];
  const tracks: MidiTrackT[] = [];
  const skipped: MidiSkippedT = { controllers: 0, sustain: 0, pitchBends: 0, programChanges: 0, aftertouch: 0, sysex: 0 };
  let isTruncated = false;

  let o = 8 + headerLen;
  for (let t = 0; t < ntracks && o + 8 <= bytes.length; t++) {
    const len = dv.getUint32(o + 4);
    const isTrack = tag(o) === 'MTrk';
    o += 8;
    if (o + len > bytes.length) isTruncated = true;
    const end = Math.min(bytes.length, o + len);
    if (!isTrack) {
      o = end;
      continue;
    }
    let tick = 0;
    let status = 0;
    const trackNotes: NoteInput[] = [];
    let trackName: string | undefined;
    // Open notes per channel+pitch (a stack, so overlapping same-pitch notes pair FIFO).
    const open = new Map<number, Array<{ tick: number; velocity: number }>>();

    const vlq = () => {
      let n = 0;
      for (let i = 0; i < 4 && o < end; i++) {
        const b = bytes[o++];
        n = (n << 7) | (b & 0x7f);
        if (!(b & 0x80)) break;
      }
      return n;
    };

    const close = (ch: number, pitch: number, at: number) => {
      const stack = open.get((ch << 7) | pitch);
      const on = stack?.shift();
      if (!on) return;
      const note: NoteInput = {
        pitch,
        start: scale(on.tick),
        duration: Math.max(1, scale(at) - scale(on.tick)),
        velocity: fromMidiVelocity(on.velocity),
        channel: ch,
      };
      notes.push(note);
      trackNotes.push(note);
    };

    while (o < end) {
      tick += vlq();
      if (o >= end) {
        // A delta time with no event after it.
        isTruncated = true;
        break;
      }
      let b = bytes[o];
      if (b & 0x80) {
        o++;
        if (b < 0xf0) status = b; // running status applies to channel messages only
      } else {
        // Running status: reuse the previous status byte. A data byte before any status is damage.
        if (!status) throw new MidiParseError('A track starts with a data byte instead of an event');
        b = status;
      }

      if (b === 0xff) {
        const type = bytes[o++];
        const l = vlq();
        if (o + l > end) {
          isTruncated = true;
          break;
        }
        const d = bytes.subarray(o, o + l);
        o += l;
        const microsPerQuarter = l === 3 ? (d[0] << 16) | (d[1] << 8) | d[2] : 0;
        if (type === 0x51 && microsPerQuarter > 0) {
          // A tempo of 0 would make the bpm Infinity. Keep it inside the range Maddie can play.
          const bpm = Math.round((60_000_000 / microsPerQuarter) * 100) / 100;
          tempo.push({ tick: scale(tick), bpm: Math.max(MIN_BPM, Math.min(MAX_BPM, bpm)) });
        } else if (type === 0x58 && l >= 2 && d[0] >= 1 && d[1] <= MAX_DENOMINATOR_POWER) {
          timeSignature.push({ tick: scale(tick), numerator: d[0], denominator: Math.pow(2, d[1]) });
        }
        else if (type === 0x59 && l === 2 && !key) {
          const sf = (d[0] << 24) >> 24;
          const major = SF_TO_MAJOR[sf] ?? 0;
          key = d[1] ? { root: (major + 9) % 12, scale: 'minor' } : { root: major, scale: 'major' };
        } else if (type === 0x03 && l) {
          const name = new TextDecoder().decode(d);
          trackNames.push(name);
          trackName ??= name;
        } else if (type === 0x06 && l) {
          const name = new TextDecoder().decode(d).trim();
          if (name) markers.push({ tick: scale(tick), name });
        } else if (type === 0x01 && l && !exactKey) {
          exactKey = parseKeyText(new TextDecoder().decode(d));
        }
        else if (type === 0x2f) break;
        continue;
      }
      if (b === 0xf0 || b === 0xf7) {
        o += vlq(); // sysex
        skipped.sysex++;
        continue;
      }
      if (b > 0xf0) throw new MidiParseError('A track has a system message where a note event belongs');

      const kind = b & 0xf0;
      const ch = b & 0x0f;
      const dataBytes = kind === 0xc0 || kind === 0xd0 ? 1 : 2;
      if (o + dataBytes > end) {
        isTruncated = true;
        break;
      }
      const d1 = bytes[o++];
      const d2 = dataBytes === 2 ? bytes[o++] : 0;
      if (d1 > 0x7f || d2 > 0x7f) throw new MidiParseError('A note event has a value above 127');
      if (kind === 0xc0) skipped.programChanges++;
      else if (kind === 0xd0 || kind === 0xa0) skipped.aftertouch++;
      else if (kind === 0xb0) {
        skipped.controllers++;
        if (d1 === 64) skipped.sustain++;
      } else if (kind === 0xe0 && ((d2 << 7) | d1) !== 0x2000) skipped.pitchBends++;
      if (dataBytes === 1) continue;
      if (kind === 0x90 && d2 > 0) {
        const k = (ch << 7) | d1;
        if (!open.has(k)) open.set(k, []);
        open.get(k)!.push({ tick, velocity: d2 });
      } else if (kind === 0x80 || kind === 0x90) {
        close(ch, d1, tick);
      }
    }
    // Close anything left hanging at the end of the track.
    for (const [k, stack] of open) while (stack.length) close(k >> 7, k & 0x7f, tick);
    if (t === 0) conductorEnd = scale(tick);
    o = end;
    if (trackNotes.length) {
      trackNotes.sort((a, b) => a.start - b.start || b.pitch - a.pitch);
      tracks.push({ name: trackName, notes: trackNotes });
    }
  }

  const dedupe = <T extends { tick: number }>(evs: T[]) =>
    evs.sort((a, b) => a.tick - b.tick).filter((e, i, arr) => i === arr.length - 1 || arr[i + 1].tick !== e.tick);

  notes.sort((a, b) => a.start - b.start || b.pitch - a.pitch);
  return {
    sourcePpq,
    format,
    tempo: tempo.length ? dedupe(tempo) : [{ tick: 0, bpm: 120 }],
    timeSignature: timeSignature.length ? dedupe(timeSignature) : [{ tick: 0, numerator: 4, denominator: 4 }],
    key: exactKey ?? key,
    notes,
    tracks,
    trackNames,
    markers: markers.sort((a, b) => a.tick - b.tick),
    conductorEnd,
    skipped,
    isTruncated,
  };
}
