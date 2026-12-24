import { DEFAULT_VOLUME, type Track } from '../core';
import type { MaddieProject } from './project-file';

/**
 * Fingerprints of a project's parts. Kept from the last sync, they show which side changed what.
 * Only `name` and `music` can conflict. The rest never interrupts anyone: the newer save wins.
 */
export type ProjectPrints = {
  name: string;
  /** Tracks, their names, notes, chords and velocities, and the tempo. */
  music: string;
  /** Key, time signature and sections. */
  song: string;
  /** Volume, instrument, mute, solo and color. */
  mix: string;
};

const mixOf = ({ gain, route, muted, solo, color }: Track) => ({ gain, route, muted, solo, color });

/** JSON with sorted keys and without undefined values, so equal content gives equal text. */
const stableJson = (value: unknown): string =>
  JSON.stringify(value, (_, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item);

/** A short non-cryptographic hash (cyrb53), so the sync index stays small. */
const hash = (text: string): string => {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
};

const byId = <T extends { id: string }>(items: readonly T[] | undefined) =>
  items && [...items].sort((a, b) => (a.id < b.id ? -1 : 1));

export const projectPrints = ({ name, doc, settings }: MaddieProject): ProjectPrints => ({
  name: name.trim(),
  music: hash(stableJson({
    ppq: doc.ppq,
    tempo: doc.tempo,
    tracks: doc.tracks.map((track) => ({
      id: track.id, name: track.name, notes: byId(track.notes), chordRegions: byId(track.chordRegions),
    })),
  })),
  song: hash(stableJson({ key: doc.key, timeSignature: doc.timeSignature, sections: doc.sections ?? [] })),
  mix: hash(stableJson({
    volume: settings?.volume ?? DEFAULT_VOLUME,
    soundId: settings?.soundId,
    tracks: Object.fromEntries(doc.tracks.map((track) => [track.id, mixOf(track)])),
  })),
});

/** Same project apart from its name and where the user is in it (marker, scroll, open panels). */
export const isSameSong = (a: MaddieProject, b: MaddieProject): boolean => {
  const [x, y] = [projectPrints(a), projectPrints(b)];
  return x.music === y.music && x.song === y.song && x.mix === y.mix;
};

/**
 * Combines two versions of a project, given the version both came from. Each part comes from the
 * side that changed it. Returns undefined when both changed the music or the name: that's a
 * conflict for the user to settle. Without a base, any difference in those counts as one.
 */
export const mergeProjects = (
  mine: MaddieProject,
  theirs: MaddieProject,
  base: ProjectPrints | undefined,
): MaddieProject | undefined => {
  const a = projectPrints(mine);
  const b = projectPrints(theirs);
  const pick = (part: keyof ProjectPrints): MaddieProject | undefined => {
    if (a[part] === b[part] || b[part] === base?.[part]) return mine;
    if (a[part] === base?.[part]) return theirs;
    return undefined;
  };
  const named = pick('name');
  const music = pick('music');
  if (!named || !music) return undefined;

  const newer = (theirs.updatedAt ?? 0) > (mine.updatedAt ?? 0) ? theirs : mine;
  const song = pick('song') ?? newer;
  const mix = pick('mix') ?? newer;
  const mixTracks = new Map(mix.doc.tracks.map((track) => [track.id, track]));
  return {
    ...mine,
    name: named.name,
    updatedAt: newer.updatedAt,
    doc: {
      ...music.doc,
      key: song.doc.key,
      timeSignature: song.doc.timeSignature,
      sections: song.doc.sections,
      tracks: music.doc.tracks.map((track) => ({ ...track, ...mixOf(mixTracks.get(track.id) ?? track) })),
    },
    settings: { ...mine.settings, volume: mix.settings?.volume, soundId: mix.settings?.soundId },
  };
};
