import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEditor } from '../src/core';
import { Engine } from '../src/engine/engine';
import { modKeyLabel } from '../src/engine/keymap';
import { deleteTrackFromKey, isTrackDeleteKey } from '../src/engine/track-delete';

const PPQ = 960;
const note = (pitch: number, start = 0) => ({ pitch, start, duration: PPQ / 2, velocity: 0.8 });
const key = (value: string, extra: Partial<KeyboardEvent> = {}) => ({ key: value, isComposing: false, ...extra }) as KeyboardEvent;

const buildThreeTracks = () => {
  const editor = createEditor();
  editor.commands.add([note(60)]);
  const bass = editor.commands.addTrack({ name: 'Bass' });
  editor.commands.add([note(36, PPQ)]);
  const keys = editor.commands.addTrack({ name: 'Keys' });
  const toasts: string[] = [];
  Engine.for(editor).onToast((toast) => toasts.push(toast.message));
  return { editor, firstId: editor.trackIds[0], bassId: bass.id, keysId: keys.id, toasts };
};

describe('track delete key', () => {
  // The engine redraws on a frame after each edit.
  beforeEach(() => vi.stubGlobal('requestAnimationFrame', () => 0));
  afterEach(() => vi.unstubAllGlobals());

  it('takes plain Delete and Backspace only', () => {
    expect(isTrackDeleteKey(key('Delete'))).toBe(true);
    expect(isTrackDeleteKey(key('Backspace'))).toBe(true);
    expect(isTrackDeleteKey(key('Backspace', { metaKey: true }))).toBe(false);
    expect(isTrackDeleteKey(key('Delete', { shiftKey: true }))).toBe(false);
    expect(isTrackDeleteKey(key('Delete', { isComposing: true }))).toBe(false);
    expect(isTrackDeleteKey(key('d'))).toBe(false);
  });

  it('removes the track, activates the one that took its place, and undo brings it back with its notes', () => {
    const { editor, firstId, bassId, keysId, toasts } = buildThreeTracks();
    editor.setActiveTrack(bassId);
    expect(deleteTrackFromKey(editor, bassId)).toBe(true);
    expect(editor.trackIds).toEqual([firstId, keysId]);
    expect(editor.activeTrackId).toBe(keysId);
    expect(toasts).toEqual([`Deleted Bass · ${modKeyLabel} Z to undo`]);
    editor.undo();
    expect(editor.trackIds).toEqual([firstId, bassId, keysId]);
    expect(editor.notes(bassId).map((n) => n.pitch)).toEqual([36]);
  });

  it('activates the previous track when the last one is deleted', () => {
    const { editor, bassId, keysId } = buildThreeTracks();
    editor.setActiveTrack(keysId);
    deleteTrackFromKey(editor, keysId);
    expect(editor.activeTrackId).toBe(bassId);
  });

  it('keeps the only track and says why', () => {
    const editor = createEditor();
    const toasts: string[] = [];
    Engine.for(editor).onToast((toast) => toasts.push(toast.message));
    expect(deleteTrackFromKey(editor, editor.trackIds[0])).toBe(false);
    expect(editor.trackIds).toHaveLength(1);
    expect(toasts).toEqual(['A project keeps at least one track']);
  });
});
