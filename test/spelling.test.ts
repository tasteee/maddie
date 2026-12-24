import { describe, expect, it } from 'vitest';
import { CHORD_TYPES, chordsInKey, detectChord, formatKeyName, parseKey, SCALES, spellPitch, spellPitchClass } from '../src/core';

const spell = (name: string) => {
  const key = parseKey(name)!;
  return SCALES[key.scale].intervals.map((i) => spellPitchClass(key.root + i, key));
};

describe('key-aware spelling', () => {
  it('spells E harmonic minor with D♯', () => {
    expect(spell('E harmonic minor')).toEqual(['E', 'F♯', 'G', 'A', 'B', 'C', 'D♯']);
    expect(spellPitch(63, parseKey('E harmonic minor'))).toBe('D♯4');
  });

  it('uses sharps in sharp keys and flats in flat keys', () => {
    expect(spell('A major')).toEqual(['A', 'B', 'C♯', 'D', 'E', 'F♯', 'G♯']);
    expect(spell('B major')).toEqual(['B', 'C♯', 'D♯', 'E', 'F♯', 'G♯', 'A♯']);
    expect(spell('F minor')).toEqual(['F', 'G', 'A♭', 'B♭', 'C', 'D♭', 'E♭']);
    expect(spell('C# major')).toEqual(['D♭', 'E♭', 'F', 'G♭', 'A♭', 'B♭', 'C']);
    expect(spell('Ab minor')).toEqual(['G♯', 'A♯', 'B', 'C♯', 'D♯', 'E', 'F♯']);
    expect(spell('D♭ major')).toEqual(['D♭', 'E♭', 'F', 'G♭', 'A♭', 'B♭', 'C']);
    expect(spell('A harmonic minor')).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G♯']);
    // Notes outside the key follow its direction.
    expect(spellPitchClass(10, parseKey('E minor'))).toBe('A♯');
    expect(spellPitchClass(1, parseKey('F major'))).toBe('D♭');
  });

  it('avoids E♯, B♯, C♭ and F♭', () => {
    expect(spell('F♯ major')).toEqual(['F♯', 'G♯', 'A♯', 'B', 'C♯', 'D♯', 'F']);
  });

  it('spells five-note scales in the key direction', () => {
    expect(spell('E minor pentatonic')).toEqual(['E', 'G', 'A', 'B', 'D']);
    expect(spell('B major pentatonic')).toEqual(['B', 'C♯', 'D♯', 'F♯', 'G♯']);
  });

  it('keeps the plain names with no key or in C major', () => {
    expect([1, 3, 6, 8, 10].map((pc) => spellPitchClass(pc, null))).toEqual(['C♯', 'E♭', 'F♯', 'A♭', 'B♭']);
    expect([1, 3, 6, 8, 10].map((pc) => spellPitchClass(pc, parseKey('C major')))).toEqual(['C♯', 'E♭', 'F♯', 'A♭', 'B♭']);
  });

  it('names chords for the key', () => {
    const key = parseKey('E harmonic minor')!;
    const groups = chordsInKey(key);
    expect(groups.map((g) => spellPitchClass(g.root, key))).toContain('D♯');
    const names = groups.flatMap((g) => g.chords.map((c) => c.name));
    expect(names).toContain('D♯°');
    expect(names.some((n) => n.startsWith('E♭'))).toBe(false);
    expect(detectChord([63, 66, 69], key)?.name).toBe('D♯°');
    expect(detectChord([63, 66, 69])?.name).toBe('E♭°');
    expect(CHORD_TYPES.length).toBeGreaterThan(0);
  });
});

describe('key names', () => {
  it('shows the scale name, not its id', () => {
    expect(formatKeyName({ root: 4, scale: 'harmonicMinor' })).toBe('E harmonic minor');
    expect(formatKeyName({ root: 4, scale: 'harmonic' })).toBe('E harmonic minor');
    expect(formatKeyName({ root: 4, scale: 'phrygian-dominant' })).toBe('E phrygian dominant');
    expect(formatKeyName({ root: 1, scale: 'major' })).toBe('D♭ major');
  });
});
