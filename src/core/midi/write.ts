import { pitchClassName } from '../music/pitch';
import { SCALES } from '../music/scale';
import { barToTick } from '../music/timeline';
import { toMidiVelocity } from '../music/velocity';
import type { Key, MaddieDoc, Track } from '../types';
import { GM_DRUM_CHANNEL, GM_PROGRAMS } from './gm';

export interface MidiExportOptions {
  /** Skip muted notes (default true). */
  skipMuted?: boolean;
  /** Only these tracks (default: all). */
  tracks?: string[];
  /**
   * The project's default sound, used for the instrument of tracks that follow it.
   * Leave it out, or pass a sound with no General MIDI match, to write no program change for them.
   */
  defaultSoundId?: string;
}

/** Text meta event that keeps the exact key, e.g. `maddie:key=E harmonicMinor`. Maddie reads it back first. */
export const MADDIE_KEY_PREFIX = 'maddie:key=';

/**
 * Major-key accidentals by pitch class (C=0 … B=11): sharps (+) or flats (−).
 * Sharp spellings win wherever MIDI allows them (C♯ and B, not D♭ and C♭).
 */
const MAJOR_SF = [0, 7, 2, -3, 4, -1, 6, 1, -4, 3, -2, 5];

/** How far below the root the parent major scale of each church mode starts. */
const MODE_PARENT: Partial<Record<Key['scale'], number>> = { dorian: 2, phrygian: 4, lydian: 5, mixolydian: 7, locrian: 11 };
/**
 * Key signature meta values (sharps/flats, major 0 or minor 1) for any scale, so DAWs show
 * the right accidentals. Church modes use their parent major's signature (D Dorian gets C major). Other scales use
 * the minor signature of the root when they have a minor third, and the major one otherwise.
 */
export function keySignature(key: Key): [number, number] {
  const parent = MODE_PARENT[key.scale];
  if (parent !== undefined) return [MAJOR_SF[(key.root - parent + 12) % 12], 0];
  const intervals = SCALES[key.scale]?.intervals ?? [];
  const isMinor = key.scale === 'minor' || (intervals.includes(3) && !intervals.includes(4));
  return isMinor ? [MAJOR_SF[(key.root + 3) % 12], 1] : [MAJOR_SF[key.root], 0];
}

/** The text that keeps the exact key, e.g. `maddie:key=E harmonicMinor`. */
export const keyText = (key: Key) => `${MADDIE_KEY_PREFIX}${pitchClassName(key.root).replace('♯', '#')} ${key.scale}`;

/** The channels a track's notes already carry (imported notes keep the channel they came in on). */
const noteChannels = (track: Track) =>
  new Set(track.notes.flatMap((note) => (note.channel === undefined ? [] : [note.channel & 0x0f])));

/** Melodic channels in the order tracks get them: 1–9, then 11–16. */
const AUTO_CHANNELS = Array.from({ length: 16 }, (_, ch) => ch).filter((ch) => ch !== GM_DRUM_CHANNEL);

/**
 * The channel each track's notes go out on. A track routed to a MIDI port keeps its channel,
 * a track whose notes all share one channel (an imported part) keeps that one, and every other
 * track gets the next melodic channel, so each part lands on its own channel in a DAW.
 */
export function trackChannels(tracks: readonly Track[]): number[] {
  const fixed = tracks.map((track) => {
    if (track.route?.kind === 'midi') return (track.route.channel ?? 0) & 0x0f;
    const channels = noteChannels(track);
    return channels.size === 1 ? [...channels][0] : undefined;
  });
  const taken = new Set(fixed.filter((ch): ch is number => ch !== undefined));
  const free = AUTO_CHANNELS.filter((ch) => !taken.has(ch));
  const pool = free.length ? free : AUTO_CHANNELS;
  let next = 0;
  return fixed.map((ch) => ch ?? pool[next++ % pool.length]);
}

/** The General MIDI program for a track's sound, or undefined when it has none. */
export function trackProgram(track: Track, defaultSoundId?: string): number | undefined {
  if (track.route?.kind === 'midi') return undefined;
  const soundId = track.route?.kind === 'sound' ? track.route.soundId : defaultSoundId;
  return soundId === undefined ? undefined : GM_PROGRAMS[soundId];
}

/** Variable-length quantity. */
function vlq(n: number): number[] {
  const out = [n & 0x7f];
  while ((n >>= 7)) out.unshift((n & 0x7f) | 0x80);
  return out;
}

const text = (s: string) => [...new TextEncoder().encode(s)];
const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

interface Ev {
  tick: number;
  /** Lower sorts first at the same tick: meta, note-off, note-on. */
  order: number;
  bytes: number[];
}

/** One track chunk. `endTick` places the end-of-track event later than the last event. */
function chunk(events: Ev[], endTick = 0): number[] {
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const body: number[] = [];
  let last = 0;
  for (const e of events) {
    body.push(...vlq(e.tick - last), ...e.bytes);
    last = e.tick;
  }
  body.push(...vlq(Math.max(0, endTick - last)), 0xff, 0x2f, 0); // end of track
  return [...text('MTrk'), ...u32(body.length), ...body];
}

const metaEvent = (type: number, data: number[]) => [0xff, type, ...vlq(data.length), ...data];

/**
 * Standard MIDI File (type 1). Track 0 holds tempo, time signature, key and a marker at the start
 * of each section; one track per Maddie track holds the notes, on its own channel, with a program
 * change for its sound so DAWs like Ableton pick a matching instrument.
 */
export function toMidiFile(doc: MaddieDoc, { skipMuted = true, tracks, defaultSoundId }: MidiExportOptions = {}): Uint8Array {
  const meta: Ev[] = [];
  for (const t of doc.tempo) {
    const us = Math.round(60_000_000 / t.bpm);
    meta.push({ tick: Math.round(t.tick), order: 0, bytes: [0xff, 0x51, 3, (us >> 16) & 0xff, (us >> 8) & 0xff, us & 0xff] });
  }
  for (const s of doc.timeSignature) {
    meta.push({ tick: Math.round(s.tick), order: 0, bytes: [0xff, 0x58, 4, s.numerator, Math.log2(s.denominator), 24, 8] });
  }
  if (doc.key) {
    const [sf, minor] = keySignature(doc.key);
    meta.push({ tick: 0, order: 0, bytes: [0xff, 0x59, 2, sf & 0xff, minor] });
    meta.push({ tick: 0, order: 0, bytes: metaEvent(0x01, text(keyText(doc.key))) });
  }
  let bar = 1;
  let sectionsEnd = 0;
  for (const section of doc.sections ?? []) {
    const tick = Math.round(barToTick(bar, doc.timeSignature, doc.ppq));
    meta.push({ tick, order: 0, bytes: metaEvent(0x06, text(section.name || 'Section')) });
    bar += Math.max(1, section.durationBars);
    sectionsEnd = Math.round(barToTick(bar, doc.timeSignature, doc.ppq));
  }

  // The conductor track ends where the last section ends, so the song's length survives a round trip.
  const chunks = [chunk(meta, sectionsEnd)];
  const exported = doc.tracks.filter((track) => !tracks || tracks.includes(track.id));
  const channels = trackChannels(exported);
  exported.forEach((track, index) => {
    const evs: Ev[] = [];
    const channel = channels[index];
    // A part that came in on several channels (a type 0 file, say) keeps them, unless it's routed to one.
    const mixed = track.route?.kind !== 'midi' && noteChannels(track).size > 1;
    if (track.name) evs.push({ tick: 0, order: 0, bytes: metaEvent(0x03, text(track.name)) });
    const program = trackProgram(track, defaultSoundId);
    if (program !== undefined) {
      const used = mixed ? new Set(track.notes.map((note) => (note.channel ?? channel) & 0x0f)) : new Set([channel]);
      for (const ch of used) if (ch !== GM_DRUM_CHANNEL) evs.push({ tick: 0, order: 0, bytes: [0xc0 | ch, program & 0x7f] });
    }
    for (const n of track.notes) {
      if (skipMuted && n.muted) continue;
      const ch = (mixed ? n.channel ?? channel : channel) & 0x0f;
      const start = Math.round(n.start);
      const end = Math.max(start + 1, Math.round(n.start + n.duration));
      evs.push({ tick: start, order: 2, bytes: [0x90 | ch, n.pitch & 0x7f, toMidiVelocity(n.velocity)] });
      evs.push({ tick: end, order: 1, bytes: [0x80 | ch, n.pitch & 0x7f, 0] });
    }
    chunks.push(chunk(evs));
  });

  const header = [...text('MThd'), ...u32(6), 0, 1, 0, chunks.length, (doc.ppq >> 8) & 0x7f, doc.ppq & 0xff];
  return new Uint8Array([...header, ...chunks.flat()]);
}

/**
 * Default export name: `[key]-[scale]-[bpm]-DDMMYYYY-HHMM.mid`, e.g. `C#-Minor-124-06102026-1305.mid`.
 * Key and scale are left out when the doc has no key.
 */
export function exportFilename(doc: Pick<MaddieDoc, 'key' | 'tempo'>, date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const bpm = Math.round((doc.tempo[0]?.bpm ?? 120) * 100) / 100;
  const stamp = `${pad(date.getDate())}${pad(date.getMonth() + 1)}${date.getFullYear()}-${pad(date.getHours())}${pad(date.getMinutes())}`;
  const key = doc.key ? [pitchClassName(doc.key.root).replace('♯', '#'), SCALES[doc.key.scale].name.replace(/\s+/g, '')] : [];
  return `${[...key, bpm, stamp].join('-')}.mid`;
}

/** Browser helper: download the doc as a .mid file. Returns the file name used. */
export function downloadMidi(doc: MaddieDoc, filename = exportFilename(doc), options?: MidiExportOptions): string {
  const blob = new Blob([toMidiFile(doc, options) as BlobPart], { type: 'audio/midi' });
  const name = filename.endsWith('.mid') ? filename : `${filename}.mid`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.style.display = 'none';
  // Some browsers ignore clicks on links that are not in the document.
  document.body.append(a);
  a.click();
  a.remove();
  // Revoking too soon can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return name;
}
