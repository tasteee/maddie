/**
 * General MIDI program numbers (0-based) for Maddie's built-in sounds, so a DAW that
 * reads the exported file picks a matching instrument for each track.
 */
export const GM_PROGRAMS: Readonly<Record<string, number>> = {
  piano: 0, // Acoustic Grand Piano
  'ep-wurlitzer': 4, // Electric Piano 1
  'ep-pianet': 5, // Electric Piano 2
  'gm-harpsichord': 6,
  'gm-marimba': 12,
  'gm-organ': 19, // Church Organ
  'gm-nylon-guitar': 24,
  'gm-steel-guitar': 25,
  'gm-clean-guitar': 27,
  'gm-bass': 32, // Acoustic Bass
  'gm-violin': 40,
  'gm-cello': 42,
  'gm-harp': 46,
  'gm-strings': 48, // String Ensemble 1
  'gm-trumpet': 56,
  'gm-sax': 65, // Alto Sax
  'gm-flute': 73,
};

/** Channel 10 (index 9) is drums in General MIDI, so melodic tracks skip it. */
export const GM_DRUM_CHANNEL = 9;
