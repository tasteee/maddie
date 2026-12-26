import {
  barLength,
  barToTick,
  barsInRange,
  beatLength,
  CHORD_TYPES,
  fromMidiVelocity,
  gridTicks,
  parsePitchClass,
  pitchName,
  timeSigAt,
  toMidiVelocity,
  voiceChord,
  type ChordType,
  type MaddieDoc,
  type Tick,
} from '../../src/core';

/** A mistake in what a tool was given. Its message goes back to the AI so it can fix the call. */
export class ToolInputError extends Error {}

export const fail = (message: string): never => {
  throw new ToolInputError(message);
};

type TimingT = Pick<MaddieDoc, 'ppq' | 'timeSignature'>;

const round = (value: number, places = 4) => Math.round(value * 10 ** places) / 10 ** places;

/** "C4", "c#3", "F♯5", "Db2" (flats are read, but Maddie always writes sharps) or a MIDI number. C4 = 60. */
export function parsePitch(input: unknown, label = 'pitch'): number {
  if (typeof input === 'number') {
    if (Number.isInteger(input) && input >= 0 && input <= 127) return input;
    return fail(`${label} ${input} is not a MIDI note from 0 to 127.`);
  }
  if (typeof input !== 'string') return fail(`${label} must be a note name like "C♯4" or a MIDI number.`);
  const match = /^\s*([a-g][#♯b♭]?)\s*(-?\d+)\s*$/i.exec(input);
  const pitchClass = match ? parsePitchClass(match[1]) : null;
  if (!match || pitchClass === null) return fail(`${label} "${input}" is not a note name like "C♯4" (C4 is middle C).`);
  // B♯ and C♭ cross the octave line: B♯3 is C4.
  const letter = match[1][0].toLowerCase();
  const accidental = match[1].slice(1);
  const octaveShift = letter === 'b' && /[#♯]/.test(accidental) ? 1 : letter === 'c' && /[b♭]/.test(accidental) ? -1 : 0;
  const pitch = (Number(match[2]) + 1 + octaveShift) * 12 + pitchClass;
  if (pitch < 0 || pitch > 127) return fail(`${label} "${input}" is outside the MIDI range (C-1 to G9).`);
  return pitch;
}

export const formatPitch = (pitch: number) => pitchName(pitch);

/** MIDI velocity 1–127 → Maddie's 0–1. */
export function parseVelocity(input: unknown, fallback: number): number {
  if (input === undefined) return fallback;
  if (typeof input !== 'number' || !Number.isFinite(input) || input < 1 || input > 127) {
    return fail(`velocity ${JSON.stringify(input)} must be a number from 1 to 127.`);
  }
  return fromMidiVelocity(input);
}

export const formatVelocity = (velocity: number) => toMidiVelocity(velocity);

const beatTicks = (doc: TimingT, tick: Tick) => beatLength(timeSigAt(tick, doc.timeSignature), doc.ppq);

export function beatsPerBar(doc: TimingT, bar: number) {
  return timeSigAt(barToTick(bar, doc.timeSignature, doc.ppq), doc.timeSignature).numerator;
}

function wholeNumber(input: unknown, label: string, min = 1): number {
  if (typeof input !== 'number' || !Number.isInteger(input) || input < min) return fail(`${label} must be a whole number of ${min} or more.`);
  return input;
}

/** A 1-based bar and beat (beat 2.5 is the "and" of beat 2) → ticks. */
export function positionToTick(doc: TimingT, barInput: unknown, beatInput: unknown = 1, label = 'note'): Tick {
  const bar = wholeNumber(barInput, `${label} bar`);
  if (typeof beatInput !== 'number' || !Number.isFinite(beatInput) || beatInput < 1) {
    return fail(`${label} beat must be a number of 1 or more (beat 1 is the start of the bar).`);
  }
  const barTick = barToTick(bar, doc.timeSignature, doc.ppq);
  const beats = beatsPerBar(doc, bar);
  if (beatInput >= beats + 1) return fail(`${label} beat ${beatInput} is past the end of bar ${bar}, which has ${beats} beats.`);
  return Math.round(barTick + (beatInput - 1) * beatTicks(doc, barTick));
}

/** A length in beats, measured where the note starts → ticks. */
export function beatsToTicks(doc: TimingT, beatsInput: unknown, at: Tick, label = 'beats'): Tick {
  if (typeof beatsInput !== 'number' || !Number.isFinite(beatsInput) || beatsInput <= 0) {
    return fail(`${label} must be a number above 0 (1 = one beat, 0.5 = an eighth note in 4/4).`);
  }
  return Math.max(1, Math.round(beatsInput * beatTicks(doc, at)));
}

/** Ticks → 1-based bar and beat, and a length in beats. */
export function tickToPosition(doc: TimingT, tick: Tick) {
  const [bar] = barsInRange(tick, tick + 1, doc.timeSignature, doc.ppq);
  if (!bar) return { bar: 1, beat: round(1 + tick / doc.ppq) };
  return { bar: bar.index, beat: round(1 + (tick - bar.tick) / beatLength(bar.sig, doc.ppq)) };
}

export const ticksToBeats = (doc: TimingT, ticks: Tick, at: Tick) => round(ticks / beatTicks(doc, at));

/** Bars `from` to `to`, both included → [start, end) in ticks. */
export function barRange(doc: TimingT, fromInput: unknown, toInput: unknown): [Tick, Tick] {
  const from = fromInput === undefined ? 1 : wholeNumber(fromInput, 'fromBar');
  const to = toInput === undefined ? Number.MAX_SAFE_INTEGER : wholeNumber(toInput, 'toBar');
  if (to < from) return fail(`toBar (${to}) comes before fromBar (${from}).`);
  const start = barToTick(from, doc.timeSignature, doc.ppq);
  if (to === Number.MAX_SAFE_INTEGER) return [start, Number.MAX_SAFE_INTEGER];
  const last = barToTick(to, doc.timeSignature, doc.ppq);
  return [start, last + barLength(timeSigAt(last, doc.timeSignature), doc.ppq)];
}

/** The number of bars that hold `end` ticks of music. At least one. */
export function barsUntil(doc: TimingT, end: Tick) {
  if (end <= 0) return 1;
  return tickToPosition(doc, end - 1).bar;
}

/** "1/16", "1/8T" (triplet), "1/8." (dotted) or "bar" → ticks. */
export function parseGrid(doc: TimingT, input: unknown, at: Tick = 0): Tick {
  const isGrid = typeof input === 'string' && /^(bar|1\/(1|2|4|8|16|32|64)[T.]?)$/.test(input);
  if (!isGrid) return fail(`grid ${JSON.stringify(input)} must be like "1/16", "1/8T" (triplet), "1/8." (dotted) or "bar".`);
  return gridTicks(input as string, doc.ppq, timeSigAt(at, doc.timeSignature))!;
}

/** "4/4", "6/8", "3/4". */
export function parseTimeSignature(input: unknown): { numerator: number; denominator: number } {
  const match = typeof input === 'string' ? /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(input) : null;
  const numerator = Number(match?.[1]);
  const denominator = Number(match?.[2]);
  const isPowerOfTwo = (n: number) => n > 0 && (n & (n - 1)) === 0;
  if (!match || numerator < 1 || numerator > 64 || !isPowerOfTwo(denominator) || denominator > 64) {
    return fail(`timeSignature ${JSON.stringify(input)} must be like "4/4", "3/4" or "6/8".`);
  }
  return { numerator, denominator };
}

// ── Chords ────────────────────────────────────────────────────────────

/** Common ways of writing a chord quality, turned into Maddie's own spelling (CHORD_TYPES symbols). */
const QUALITY_ALIASES: Record<string, string> = {
  '': '', maj: '', M: '', major: '',
  min: 'm', '-': 'm', minor: 'm',
  dim: '°', o: '°', aug: '+',
  M7: 'maj7', Maj7: 'maj7', 'Δ': 'maj7', 'Δ7': 'maj7', ma7: 'maj7',
  min7: 'm7', '-7': 'm7',
  m7b5: 'ø7', 'm7♭5': 'ø7', 'ø': 'ø7',
  dim7: '°7', o7: '°7',
  aug7: '+7',
  M9: 'maj9', Maj9: 'maj9', min9: 'm9',
  mMaj7: 'm(maj7)', mM7: 'm(maj7)', minmaj7: 'm(maj7)',
  sus: 'sus4', '7sus': '7sus4',
  add2: 'add9', '2': 'add9',
  '69': '6/9', m69: 'm6/9',
};

const BY_SYMBOL = new Map<string, ChordType>(CHORD_TYPES.map((type) => [type.symbol, type]));

function chordType(quality: string): ChordType | undefined {
  const exact = BY_SYMBOL.get(quality) ?? BY_SYMBOL.get(QUALITY_ALIASES[quality] ?? '\u0000');
  if (exact) return exact;
  // Write accidentals the way Maddie does: b9 → ♭9, #11 → ♯11.
  const spelled = quality.replace(/b(?=\d)/g, '♭').replace(/#(?=\d)/g, '♯');
  return BY_SYMBOL.get(spelled) ?? BY_SYMBOL.get(QUALITY_ALIASES[spelled] ?? '\u0000');
}

export interface ParsedChordT {
  /** Maddie's name for it: `A♯m7`, `C/E`. Always sharps. */
  name: string;
  root: number;
  type: ChordType;
  bass: number | null;
}

/** "Am7", "F#maj7", "Bbsus2", "C/E", "Ddim". */
export function parseChord(input: unknown): ParsedChordT {
  if (typeof input !== 'string' || !input.trim()) return fail('chord must be a chord symbol like "Am7" or "F♯maj7".');
  const [main, bassText, ...rest] = input.trim().split('/');
  // 6/9 is a quality, not a slash chord.
  const isSixNine = /6$/.test(main) && bassText === '9';
  const symbol = isSixNine ? `${main}/9` : main;
  const slash = isSixNine ? rest[0] : bassText;
  const match = /^([A-Ga-g][#♯b♭]?)(.*)$/.exec(symbol);
  const root = match ? parsePitchClass(match[1]) : null;
  if (!match || root === null) return fail(`chord "${input}" doesn't start with a note name.`);
  const type = chordType(match[2].trim());
  if (!type) return fail(`chord "${input}": Maddie doesn't know the quality "${match[2]}". Try m, 7, m7, maj7, dim, aug, sus2, sus4, add9, 6, 9, m9 or 13.`);
  const bass = slash === undefined ? null : parsePitchClass(slash);
  if (slash !== undefined && bass === null) return fail(`chord "${input}": the bass note after "/" isn't a note name.`);
  const rootName = formatPitch(root).replace(/-?\d+$/, '');
  const bassName = bass === null ? '' : `/${formatPitch(bass).replace(/-?\d+$/, '')}`;
  return { name: `${rootName}${type.symbol}${bassName}`, root, type, bass };
}

/**
 * MIDI pitches for a chord. The lowest chord tone sits near `near`.
 * A slash chord adds its bass note below the chord.
 */
export function chordPitches(chord: ParsedChordT, near: number, inversion = 0): number[] {
  const pitches = voiceChord(chord.root, chord.type.intervals, near, inversion);
  if (chord.bass === null) return pitches;
  let bass = pitches[0] - ((pitches[0] - chord.bass) % 12 + 12) % 12;
  if (bass === pitches[0]) return pitches;
  if (bass < 0) bass += 12;
  return [bass, ...pitches.filter((pitch) => pitch !== bass)].sort((a, b) => a - b);
}
