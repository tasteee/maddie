import { describe, expect, it } from 'vitest';
import { createEditor, formatKey } from '../src/core';
import { DEMO_TEMPO, demoBass, demoChords, demoLead, loadDemoSong } from '../src/app/demo-song';
import { defaultKeymap } from '../src/engine/keymap';
import { EDITOR_SHORTCUTS, findUnboundHelpCombos, formatCombo, SHORTCUT_GROUPS } from '../src/engine/shortcut-help';

describe('loadDemoSong', () => {
  it('fills an empty project with the chords, bass and lead tracks', () => {
    const editor = createEditor();
    expect(loadDemoSong(editor)).toBe(true);
    expect(editor.trackList.map((track) => track.name)).toEqual(['Chords', 'Bass', 'Lead']);
    expect(editor.doc.tracks.map((track) => track.notes.length))
      .toEqual([demoChords().length, demoBass().length, demoLead().length]);
    expect(editor.meta.tempo).toEqual([{ tick: 0, bpm: DEMO_TEMPO }]);
    expect(editor.meta.key && formatKey(editor.meta.key)).toBe('C Minor');
    expect(editor.activeTrackId).toBe(editor.trackIds[0]);
  });

  it('is one undo step back to the empty project', () => {
    const editor = createEditor();
    const emptyTrackIds = editor.trackIds;
    const tempo = editor.meta.tempo;
    loadDemoSong(editor);
    editor.undo();
    expect(editor.trackIds).toEqual(emptyTrackIds);
    expect(editor.hasAnyNotes).toBe(false);
    expect(editor.meta.tempo).toEqual(tempo);
    editor.redo();
    expect(editor.trackIds).toHaveLength(3);
  });

  it('never touches a project that already has notes', () => {
    const editor = createEditor();
    editor.commands.add([{ pitch: 60, start: 0, duration: 240, velocity: 0.8 }]);
    expect(loadDemoSong(editor)).toBe(false);
    expect(editor.trackIds).toHaveLength(1);
    expect(editor.doc.tracks[0].notes).toHaveLength(1);
  });
});

describe('shortcuts help', () => {
  it('lists only shortcuts that exist', () => {
    expect(findUnboundHelpCombos()).toEqual([]);
  });

  it('catches a listed shortcut that nothing handles', () => {
    expect(findUnboundHelpCombos([{ title: 'Test', rows: [{ combos: ['mod+k'], label: 'Nothing' }] }])).toEqual(['mod+k']);
  });

  it('opens with ? and lists the core editing keys', () => {
    expect(EDITOR_SHORTCUTS).toContain('?');
    const listed = new Set(SHORTCUT_GROUPS.flatMap((group) => group.rows.flatMap((row) => row.combos ?? [])));
    for (const combo of ['?', 'space', 'mod+d', 'mod+a', 'arrowleft', 'arrowup', 'backspace', '/']) expect(listed).toContain(combo);
    expect(defaultKeymap['?']).toBeUndefined(); // the editor element owns it, next to its other overlays
  });

  it('formats bindings for each platform', () => {
    expect(formatCombo('mod+shift+z', false)).toEqual(['Ctrl', 'Shift', 'Z']);
    expect(formatCombo('mod+shift+z', true)).toEqual(['⌘', '⇧', 'Z']);
    expect(formatCombo('alt+arrowup', false)).toEqual(['Alt', '↑']);
    expect(formatCombo('s+t+g', false)).toEqual(['S', 'T', 'G']);
    expect(formatCombo('space', true)).toEqual(['Space']);
    expect(formatCombo('?', false)).toEqual(['?']);
    expect(formatCombo('+', false)).toEqual(['+']);
  });
});
