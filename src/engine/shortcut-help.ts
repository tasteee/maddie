import { defaultKeymap } from './keymap';

/** Shortcuts `<maddie-editor>` adds on top of `defaultKeymap`: its palettes, menus and the help overlay. */
export const EDITOR_SHORTCUTS = ['?', '/', 't', 'g', 'f'] as const;

/** One line of the help overlay: keymap bindings (`combos`), or a mouse gesture described in words. */
export type ShortcutRow = { label: string; combos?: readonly string[]; gesture?: string };
export type ShortcutGroup = { title: string; rows: readonly ShortcutRow[] };

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    title: 'Mouse',
    rows: [
      { gesture: 'Double-click the grid', label: 'Add a note' },
      { gesture: 'Double-click a note', label: 'Delete the note' },
      { gesture: 'Click the grid', label: 'Set where playback and new notes start' },
    ],
  },
  {
    title: 'Playback',
    rows: [
      { combos: ['space'], label: 'Play or pause' },
      { combos: ['shift+space'], label: 'Resume playback' },
      { combos: ['mod+space'], label: 'Play the selection' },
      { combos: ['enter'], label: 'Stop' },
      { combos: ['r'], label: 'Record' },
      { combos: ['mod+l'], label: 'Loop the selection' },
    ],
  },
  {
    title: 'Editing',
    rows: [
      { combos: ['mod+z'], label: 'Undo' },
      { combos: ['mod+shift+z'], label: 'Redo' },
      { combos: ['mod+a'], label: 'Select all' },
      { combos: ['escape'], label: 'Deselect' },
      { combos: ['mod+d'], label: 'Duplicate' },
      { combos: ['mod+c', 'mod+x', 'mod+v'], label: 'Copy, cut, paste' },
      { combos: ['backspace'], label: 'Delete selected notes' },
      { combos: ['mod+u', 'q'], label: 'Quantize the selection, or the whole track' },
      { combos: ['0'], label: 'Mute or unmute selected notes' },
      { combos: ['n+l'], label: 'Legato' },
    ],
  },
  {
    title: 'Moving notes',
    rows: [
      { combos: ['arrowleft', 'arrowright'], label: 'Move by one grid step' },
      { combos: ['mod+arrowleft', 'mod+arrowright'], label: 'Move by a finer step' },
      { combos: ['arrowup', 'arrowdown'], label: 'Up or down a semitone' },
      { combos: ['shift+arrowup', 'shift+arrowdown'], label: 'Up or down an octave' },
      { combos: ['shift+arrowleft', 'shift+arrowright'], label: 'Shorten or lengthen' },
      { combos: ['alt+arrowup', 'alt+arrowdown'], label: 'Velocity up or down' },
    ],
  },
  {
    title: 'View and tracks',
    rows: [
      { combos: ['=', '-'], label: 'Zoom in or out' },
      { combos: ['alt+=', 'alt+-'], label: 'Taller or shorter rows' },
      { combos: ['g'], label: 'Grid menu' },
      { combos: ['f'], label: 'Fold menu' },
      { combos: ['s+t+g'], label: 'Snap on or off' },
      { combos: ['/'], label: 'Panels' },
      { combos: ['t'], label: 'Loop, follow, metronome' },
      { combos: ['m'], label: 'Mute the track' },
      { combos: ['s'], label: 'Solo the track' },
      { combos: ['mod+shift+e'], label: 'Export MIDI' },
      { combos: ['?'], label: 'Show these shortcuts' },
    ],
  },
];

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

const NAMED_KEYS: Record<string, string> = {
  space: 'Space', enter: 'Enter', escape: 'Esc', backspace: 'Backspace', delete: 'Delete',
  arrowleft: '←', arrowright: '→', arrowup: '↑', arrowdown: '↓',
};

/** A keymap binding as the keys to press, e.g. `mod+shift+z` → `['Ctrl', 'Shift', 'Z']` (`['⌘', '⇧', 'Z']` on a Mac). */
export function formatCombo(combo: string, mac = isMac): string[] {
  const modifierLabels: Record<string, string> = {
    mod: mac ? '⌘' : 'Ctrl',
    ctrl: mac ? '⌃' : 'Ctrl',
    alt: mac ? '⌥' : 'Alt',
    shift: mac ? '⇧' : 'Shift',
  };
  // A lone "+" binding is the key itself, not a separator.
  const keys = combo === '+' ? ['+'] : combo.split('+');
  return keys.map((key) => modifierLabels[key] ?? NAMED_KEYS[key] ?? key.toUpperCase());
}

/** Every binding the help lists that neither `defaultKeymap` nor the editor handles. Empty when the help is accurate. */
export function findUnboundHelpCombos(groups = SHORTCUT_GROUPS): string[] {
  const bound = new Set<string>([...Object.keys(defaultKeymap), ...EDITOR_SHORTCUTS]);
  return groups.flatMap((group) => group.rows.flatMap((row) => row.combos ?? [])).filter((combo) => !bound.has(combo));
}
