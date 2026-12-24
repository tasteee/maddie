import type { ScaledT } from '@tasteee/scaled/types';

type TemplateT = ScaledT.PerformanceTemplateT;

export type PatternGroup = {
  id: string;
  label: string;
  /** What the group's patterns play, in a few words. */
  hint: string;
  templates: readonly TemplateT[];
};

export type PatternCatalog = {
  groups: readonly PatternGroup[];
  /** Every pattern, group by group. */
  templates: readonly TemplateT[];
  /** The name to show, by template id. Projects save the id, so names can change freely. */
  names: ReadonlyMap<string, string>;
};

const GROUPS = [
  { id: 'bass', label: 'Basslines', noun: 'Bass', hint: 'A single low line', categories: ['Bass'] },
  // The package's three categories overlap: each has chords, single notes, and mixes of both.
  { id: 'grooves', label: 'Grooves', noun: 'Groove', hint: 'Chords and single notes together', categories: ['Grooves', 'Phrases', 'Passages'] },
  { id: 'rhythms', label: 'Rhythms', noun: 'Rhythm', hint: 'Full chords, played in rhythm', categories: ['Rhythms'] },
  { id: 'arps', label: 'Arps', noun: 'Arp', hint: 'Chord notes, one at a time', categories: ['Sequences'] },
  { id: 'strums', label: 'Strums', noun: 'Strum', hint: 'Guitar-style strums', categories: ['StrummedSequences'] },
  { id: 'melodies', label: 'Melodies', noun: 'Melody', hint: 'A single lead line', categories: ['Melody'] },
];

/** Package subcategories that tell the user something. The rest ("Con Moto", "Adagio") don't. */
const SUBCATEGORY_TAGS: Record<string, string> = {
  'EDM Bass': 'edm',
  'Funk Bass': 'funk',
  'House Bass': 'house',
  'Jazz Bass': 'jazz',
  'Melodic Bass': 'melodic',
  'Pop Bass': 'pop',
  'Punk Bass': 'punk',
  'Rock Bass': 'rock',
  'Sidechain Bass': 'sidechain',
  'Synthwave Bass': 'synthwave',
  'Trance Bass': 'trance',
  'Trap Bass': 'trap',
  'Urban Bass': 'urban',
  'Synth Sequences': 'synth',
  'Triplet Feel': 'triplet feel',
  Fast: 'fast',
  Slow: 'slow',
};

/** The useful part of a package name: its meter, feel, genre, or chord progression. */
const mainTag = ({ name, subcategory, timeSignature }: TemplateT): string => {
  // The name comes first: a few 3/4 and 6/8 patterns are marked 4/4 in the package's data.
  const meter = /^\d+\/\d+/.exec(name)?.[0];
  if (meter) return meter;
  const { numerator, denominator } = timeSignature;
  if (numerator !== 4 || denominator !== 4) return `${numerator}/${denominator}`;
  const progression = /^Progression \d+ \((.+)\)$/.exec(name)?.[1];
  if (progression) return progression;
  const feel = /^(?:(?:Half|Offbeat|Upbeat) )?Shuffle|^Slow Waltz/.exec(name)?.[0];
  if (feel) return feel.toLowerCase();
  if (name.startsWith('Riff ')) return 'riff';
  return SUBCATEGORY_TAGS[subcategory] ?? '';
};

const createCatalog = (source: readonly TemplateT[]): PatternCatalog => {
  const known = new Set(GROUPS.flatMap((group) => group.categories));
  const added = [...new Set(source.map((item) => item.category as string))].filter((category) => !known.has(category));
  const definitions = [...GROUPS, ...added.map((category) => ({ id: category, label: category, noun: category, hint: '', categories: [category] }))];
  const names = new Map<string, string>();
  const groups = definitions.flatMap(({ id, label, noun, hint, categories }) => {
    // Plain patterns first, then each tag together, so all the 12/8 grooves sit side by side.
    const tagged = categories
      .flatMap((category) => source.filter((item) => item.category === category))
      .map((template) => ({ template, tag: mainTag(template) }))
      .sort((a, b) => a.tag.localeCompare(b.tag, 'en', { numeric: true }));
    if (!tagged.length) return [];
    tagged.forEach(({ template, tag }, index) => {
      const tags = [tag, template.name.endsWith('_minor') ? 'minor' : ''].filter(Boolean).join(', ');
      names.set(template.id, `${noun} ${index + 1}${tags ? ` (${tags})` : ''}`);
    });
    return [{ id, label, hint, templates: tagged.map((item) => item.template) }];
  });
  return { groups, templates: groups.flatMap((group) => group.templates), names };
};

const catalogs = new WeakMap<readonly TemplateT[], PatternCatalog>();

/** Groups and names for the pattern library, in words that mean something to the user. */
export const patternCatalog = (templates: readonly TemplateT[]): PatternCatalog => {
  let catalog = catalogs.get(templates);
  if (!catalog) catalogs.set(templates, catalog = createCatalog(templates));
  return catalog;
};
