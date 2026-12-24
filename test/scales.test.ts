import { describe, expect, it } from 'vitest';
import { EDITOR_SCALE_IDS, SCALES, getEditorScaleId, parseKey, scaleMask } from '../src/core';

describe('scale catalog', () => {
  it('offers each scale in the picker only once', () => {
    const seen = new Map<string, string>();
    for (const id of EDITOR_SCALE_IDS) {
      const signature = SCALES[id].intervals.join(',');
      expect(seen.get(signature), `${id} has the same notes as ${seen.get(signature)}`).toBeUndefined();
      seen.set(signature, id);
    }
  });

  it('gives each picker scale its own name', () => {
    const names = EDITOR_SCALE_IDS.map((id) => SCALES[id].name.toLowerCase());
    expect(new Set(names).size).toBe(names.length);
  });

  it('still loads projects saved with the old Balinese scale', () => {
    const key = parseKey('E balinese');
    expect(key).toEqual({ root: 4, scale: 'balinese' });
    expect(scaleMask(key!)).toEqual(scaleMask({ root: 4, scale: 'pelog' }));
    expect(getEditorScaleId('balinese')).toBe('pelog');
  });

  it('finds Pelog when searching for Balinese', () => {
    expect(SCALES.pelog.name.toLowerCase()).toContain('balinese');
  });
});
