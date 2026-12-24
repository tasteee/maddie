import { getTrackName } from '../core/tracks';
import type { Editor } from '../core';
import { Engine } from './engine';
import { modKeyLabel } from './keymap';

/** Keys that delete a track while its header has focus. */
export const isTrackDeleteKey = (event: KeyboardEvent): boolean => {
  const isDeleteKey = event.key === 'Delete' || event.key === 'Backspace';
  const hasModifier = event.ctrlKey || event.metaKey || event.altKey || event.shiftKey;
  return isDeleteKey && !hasModifier && !event.isComposing;
};

/**
 * Delete or Backspace on a track header: remove that track and its notes as one undo step.
 * The track that takes its place becomes active (the one before it, when it was last).
 * The last track stays, with a note saying why. A toast says how to undo.
 * Returns true when a track was removed.
 */
export function deleteTrackFromKey(editor: Editor, trackId: string): boolean {
  const engine = Engine.for(editor);
  const index = editor.trackIds.indexOf(trackId);
  const track = editor.trackList[index];
  if (!track) return false;
  const isLastTrack = editor.trackIds.length <= 1;
  if (isLastTrack) {
    engine.toast('A project keeps at least one track', 'warning');
    return false;
  }
  const name = getTrackName(track, index);
  const didRemove = editor.commands.removeTrack(trackId);
  if (didRemove) engine.toast(`Deleted ${name} · ${modKeyLabel} Z to undo`);
  return didRemove;
}
