import { downloadMidi, fromMidiFile, isMidiFile, MidiParseError, toMidiFile, type Editor, type MaddieDoc, type MidiExportOptions, type MidiImport } from '../core';
import { showEditorToast } from './zest';
import { describeSaveResult, saveEditorFile } from './save-file';
import { Engine } from '../engine/engine';

export const MIDI_ACCEPT = '.mid,.midi,.smf,audio/midi,audio/x-midi';

/** Let the host handle the export, or download it in the browser. */
export const requestMidiExport = (doc: MaddieDoc, filename: string, source: HTMLElement, options?: MidiExportOptions, usePicker = false) => {
  const bytes = toMidiFile(doc, options);
  const go = source.dispatchEvent(
    new CustomEvent('maddie-export', { detail: { bytes, filename }, bubbles: true, composed: true, cancelable: true }),
  );
  if (!go) return;
  if (usePicker) {
    const blob = new Blob([Uint8Array.from(bytes)], { type: 'audio/midi' });
    void saveEditorFile(blob, filename, 'MIDI file', '.mid').then(
      (result) => {
        const message = describeSaveResult(result);
        if (message) showEditorToast(message);
      },
      () => showEditorToast("Couldn't export MIDI."),
    );
    return;
  }
  const name = downloadMidi(doc, filename, options);
  showEditorToast(describeSaveResult({ status: 'downloaded', filename: name })!);
};

/**
 * Append a MIDI file as new tracks in one undoable edit.
 * Fires a cancelable `maddie-import` event from `source` first.
 */
export function importMidiFile(editor: Editor, file: File, source: HTMLElement): Promise<boolean> {
  return importMidiFiles(editor, [file], source);
}

export interface MidiFilesImportOptions {
  /** Replace every track (and take tempo, meter and key from the first file) instead of appending. */
  replace?: boolean;
  /** Runs once the files are read, just before they are applied. Not called when nothing could be read. */
  beforeApply?: () => void;
}

/** Append the readable, accepted files as a single undoable batch. */
export async function importMidiFiles(
  editor: Editor,
  files: readonly File[],
  source: HTMLElement,
  { replace = false, beforeApply }: MidiFilesImportOptions = {},
): Promise<boolean> {
  if (!files.length) return false;
  const engine = Engine.for(editor);
  const imported: { name: string; midi: MidiImport }[] = [];
  const errors: string[] = [];
  let projectChanged = false;
  const unwatch = editor.on('change', ({ patches, origin }) => {
    if (origin === 'load' && !patches.length) projectChanged = true;
  });
  try {
    for (const file of files) {
      if (!isMidiFile(file)) {
        errors.push(`${file.name} isn't a MIDI file`);
        continue;
      }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (projectChanged) break;
        const go = source.dispatchEvent(
          new CustomEvent('maddie-import', { detail: { file, bytes }, bubbles: true, composed: true, cancelable: true }),
        );
        if (projectChanged) break;
        if (go) imported.push({ name: file.name, midi: fromMidiFile(bytes, { ppq: editor.ppq }) });
      } catch (err) {
        errors.push(err instanceof MidiParseError ? `Couldn't read ${file.name}: ${err.message}` : `Couldn't read ${file.name}`);
      }
    }
    if (projectChanged) {
      engine.toast('MIDI import cancelled because the project changed.');
      return false;
    }
    if (imported.length) beforeApply?.();
    const tracks = editor.commands.appendMidiFiles(imported, { replace });
    if (errors.length) {
      const more = errors.length - 1;
      engine.toast(more ? `${errors[0]} · ${more} more files skipped` : errors[0], 'error');
    }
    if (!tracks.length) return false;
    if (tracks[0].notes.length) engine.centerOnNotes({ resetTime: true, animate: true });
    const label = imported.length === 1 ? imported[0].name : `${imported.length} MIDI files`;
    engine.toast(`Imported ${label} · ${tracks.length} ${tracks.length === 1 ? 'track' : 'tracks'}`);
    return true;
  } catch {
    engine.toast('Could not import MIDI files', 'error');
    return false;
  } finally {
    unwatch();
  }
}

/** Open the file picker and import the chosen files. Call from a user gesture. */
export function pickMidiFile(editor: Editor, source: HTMLElement) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = MIDI_ACCEPT;
  input.multiple = true;
  input.addEventListener('change', () => {
    if (input.files) void importMidiFiles(editor, [...input.files], source);
  });
  input.click();
}
