import { describe, expect, it } from 'vitest';
import { chordsInKey, detectChord, formatKeyName, parseKey, pitchClassName, pitchName, SCALES } from '../src/core';

describe('note names', () => {
  it('uses sharps everywhere, never flats', () => {
    const names = Array.from({ length: 12 }, (_, pc) => pitchClassName(pc));
    expect(names).toEqual(['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B']);
    expect(pitchName(63)).toBe('D♯4');
  });

  it('spells E harmonic minor with D♯', () => {
    const key = parseKey('E harmonic minor')!;
    expect(SCALES[key.scale].intervals.map((i) => pitchClassName(key.root + i))).toEqual(['E', 'F♯', 'G', 'A', 'B', 'C', 'D♯']);
    const names = chordsInKey(key).flatMap((g) => g.chords.map((c) => c.name));
    expect(names).toContain('D♯°');
    expect(chordsInKey(null).map((g) => pitchClassName(g.root)).join('')).not.toContain('♭');
    expect(detectChord([63, 66, 69], key)?.name).toBe('D♯°');
  });

  it('names flat keys with sharps too', () => {
    expect(formatKeyName(parseKey('Bb major')!)).toBe('A♯ major');
  });
});

describe('key names', () => {
  it('shows the scale name, not its id', () => {
    expect(formatKeyName({ root: 4, scale: 'harmonicMinor' })).toBe('E harmonic minor');
    expect(formatKeyName({ root: 4, scale: 'harmonic' })).toBe('E harmonic minor');
    expect(formatKeyName({ root: 4, scale: 'phrygian-dominant' })).toBe('E phrygian dominant');
  });
});
