import { beforeAll, describe, expect, it } from 'vitest';
import { loadScaled, patternCatalog, type PatternCatalog } from '../src/core';

type Templates = Awaited<ReturnType<typeof loadScaled>>['performanceTemplates'];
let templates: Templates;
let catalog: PatternCatalog;

beforeAll(async () => {
  templates = (await loadScaled()).performanceTemplates;
  catalog = patternCatalog(templates);
});

const nameOf = (name: string, category: string) =>
  catalog.names.get(templates.find((item) => item.name === name && item.category === category)!.id);

describe('Pattern names', () => {
  it('merges phrases, grooves and passages, and keeps every pattern exactly once', () => {
    expect(catalog.groups.map((group) => group.label)).toEqual(['Basslines', 'Grooves', 'Rhythms', 'Arps', 'Strums', 'Melodies']);
    const merged = templates.filter((item) => ['Grooves', 'Phrases', 'Passages'].includes(item.category));
    expect(catalog.groups.find((group) => group.id === 'grooves')!.templates).toHaveLength(merged.length);
    expect(new Set(catalog.templates.map((item) => item.id)).size).toBe(templates.length);
    expect(catalog.templates).toHaveLength(templates.length);
  });

  it('gives every pattern a unique numbered name', () => {
    const names = [...catalog.names.values()];
    expect(new Set(names).size).toBe(templates.length);
    for (const name of names) expect(name).toMatch(/^(Bass|Groove|Rhythm|Arp|Strum|Melody) \d+( \([^()]+\))?$/);
  });

  it('keeps genre, meter, feel and progression, and drops the rest', () => {
    expect(nameOf('EDM Bass 1', 'Bass')).toMatch(/^Bass \d+ \(edm\)$/);
    expect(nameOf('Jazz 1', 'Bass')).toMatch(/\(jazz\)$/);
    expect(nameOf('Melodic Bass 1_minor', 'Bass')).toMatch(/\(melodic, minor\)$/);
    expect(nameOf('Half Shuffle _minor', 'Bass')).toMatch(/\(half shuffle, minor\)$/);
    expect(nameOf('12/8 1 Performance', 'Grooves')).toMatch(/^Groove \d+ \(12\/8\)$/);
    expect(nameOf('Triplet 1 Phrase', 'Phrases')).toMatch(/^Groove \d+ \(triplet feel\)$/);
    expect(nameOf('Progression 1 (I-V-vi-IV)', 'Phrases')).toMatch(/\(I-V-vi-IV\)$/);
    expect(nameOf('Accento', 'Grooves')).toMatch(/^Groove \d+$/);
    expect(nameOf('Avant Garde 1', 'Phrases')).toMatch(/^Groove \d+$/);
  });

  it('trusts the name when the package marks a 3/4 pattern as 4/4', () => {
    expect(nameOf('3/4 2 Phrase', 'Phrases')).toMatch(/\(3\/4\)$/);
  });
});
