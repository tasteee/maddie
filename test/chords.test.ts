import { describe, expect, it } from 'vitest';
import { CHORD_TYPES, describeChordSuffix, normalizeChordSuffix, chordFitsKey, chordsInKey, dedupeChords, invert, parseKey, pitchClass, scaleMask, voiceChord } from '../src/core';

const type = (id: string) => CHORD_TYPES.find((t) => t.id === id)!;

describe('chords', () => {
  it('has unique ids and interval sets', () => {
    expect(new Set(CHORD_TYPES.map((t) => t.id)).size).toBe(CHORD_TYPES.length);
    expect(new Set(CHORD_TYPES.map((t) => t.intervals.join())).size).toBe(CHORD_TYPES.length);
    expect(CHORD_TYPES.length).toBeGreaterThan(100);
  });

  it('only lists chords made of scale notes', () => {
    for (const name of ['C major', 'A minor', 'D dorian', 'E phrygian', 'B locrian', 'A harmonic minor', 'C minor pentatonic']) {
      const key = parseKey(name)!;
      const mask = scaleMask(key);
      for (const g of chordsInKey(key)) {
        for (const c of g.chords) for (const i of c.type.intervals) expect(mask[pitchClass(c.root + i)]).toBe(true);
      }
    }
  });

  it('finds the diatonic chords of C major', () => {
    const key = parseKey('C major')!;
    const names = chordsInKey(key).flatMap((g) => g.chords.map((c) => c.name));
    expect(names).toEqual(expect.arrayContaining(['C', 'Dm', 'Em', 'F', 'G', 'Am', 'B°', 'Cmaj7', 'G7', 'Bø7', 'Dm9', 'G13', 'Csus2', 'Gsus4', 'Cadd9', 'C6/9', 'Fmaj7♯11', 'C5', 'Cmaj7(no5)']));
    expect(names).not.toContain('Cm');
    expect(names).not.toContain('E');
    expect(chordFitsKey(4, type('7♭9'), parseKey('A harmonic minor'))).toBe(true);
  });

  it('labels degrees', () => {
    const groups = chordsInKey(parseKey('A minor')!);
    expect(groups.map((g) => g.degree)).toEqual(['i', 'ii°', 'III', 'iv', 'v', 'VI', 'VII']);
    expect(chordsInKey(parseKey('C minor pentatonic')!).map((g) => g.degree)).toEqual(['i', '♭III', 'IV', 'v', '♭VII']);
  });

  it('inverts and voices', () => {
    expect(invert([0, 4, 7], 1)).toEqual([4, 7, 12]);
    expect(invert([0, 4, 7], 2)).toEqual([7, 12, 16]);
    expect(invert([0, 4, 7, 14], 1)).toEqual([4, 7, 14, 24]);
    // Lowest note lands on the nearest E to the pointer, chord keeps its root.
    expect(voiceChord(0, [4, 7, 12], 63)).toEqual([64, 67, 72]);
    expect(voiceChord(0, [0, 4, 7], 60)).toEqual([60, 64, 67]);
    expect(voiceChord(0, [0, 4, 7], 66)).toEqual([60, 64, 67]);
    expect(voiceChord(0, [0, 4, 7], 67)).toEqual([72, 76, 79]);
  });
});

describe('chord catalog dedupe', () => {
  it('keeps one chord per root and set of notes, in Maddie spelling', async () => {
    const { scaled } = await import('@tasteee/scaled');
    const key = parseKey('E harmonic minor')!;
    const own = chordsInKey(key).flatMap((g) => g.chords.filter((c) => c.type.family === 'omit'));
    const fromScaled = scaled.getScaleChords({ key: 'E', scale: 'Harmonic Minor scale' }).map((c) => ({
      root: c.rootPitch,
      name: c.symbol,
      type: { id: c.chordType, symbol: c.symbol, name: c.chordType, intervals: c.intervals, family: 'omit' as const },
    }));
    const merged = dedupeChords([...fromScaled, ...own]);
    const keys = merged.map((c) => `${c.root}:${[...c.type.intervals].sort((a, b) => a - b)}`);
    expect(new Set(keys).size).toBe(keys.length);
    const names = merged.map((c) => ('name' in c ? c.name : ''));
    expect(names).toContain('Em(add9)(no5)');
    expect(names).not.toContain('Emin(no5) add 9');
    expect(merged.length).toBeLessThan(fromScaled.length + own.length);
  });

  it('keeps the first of two unknown spellings and leaves different chords alone', () => {
    const t = (id: string, intervals: number[]) => ({ id, symbol: id, name: id, intervals, family: 'triad' as const });
    const out = dedupeChords([
      { root: 0, type: t('a', [0, 4, 7]) },
      { root: 0, type: t('b', [0, 7, 4]) },
      { root: 2, type: t('c', [0, 4, 7]) },
      { root: 0, type: t('d', [0, 4, 14]) },
    ]);
    expect(out.map((c) => c.type.id)).toEqual(['a', 'c', 'd']);
  });
});

describe('chord library spelling (#71)', () => {
  it.each([
    ['maj add 9', 'add9'],
    ['m add 9', 'm(add9)'],
    ['m add 9 11', 'm(add9)(11)'],
    ['min(no5)', 'm(no5)'],
    ['maj(no5)', '(no5)'],
    ['m7 b9', 'm7♭9'],
    ['m b9', 'm♭9'],
    ['5 #11', '5♯11'],
    ['maj7 #11', 'maj7♯11'],
    ['maj(b5)', '(♭5)'],
    ['7(sus4)', '7sus4'],
    ['7(sus4) b9', '7sus4♭9'],
    ['6(sus2 b5)', '6(sus2♭5)'],
    ['maj7 13', 'maj7(13)'],
    ['6 9', '6/9'],
    ['m6 9', 'm6/9'],
    ['dim b9 11', 'dim♭9(11)'],
    ['m11(b9)', 'm11(♭9)'],
    ['maj7', 'maj7'],
  ])('%s → %s', (raw, expected) => {
    expect(normalizeChordSuffix(raw)).toBe(expected);
  });

  it('never leaves spaces, b or # behind', () => {
    for (const raw of ['maj add 9 11', 'm7 11 13', 'dim #9', '5 maj7 #11', 'min11(b5 b9) b13']) {
      expect(normalizeChordSuffix(raw)).not.toMatch(/[\sb#]/);
    }
  });

  it('describes a suffix in plain words', () => {
    expect(describeChordSuffix('m11(♭9)')).toBe('Minor 11 flat 9');
    expect(describeChordSuffix('dim♭9')).toBe('Diminished flat 9');
    expect(describeChordSuffix('')).toBe('Major');
  });
});
