type SavePickerT = (options: {
  suggestedName: string;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<{
  name?: string;
  createWritable: () => Promise<{ write: (blob: Blob) => Promise<void>; close: () => Promise<void> }>;
}>;

/** How a save ended, so callers can tell the user where the file went. */
export type SaveResultT =
  | { status: 'saved'; filename: string }
  | { status: 'downloaded'; filename: string }
  | { status: 'cancelled' };

/** Start a browser download. The link is attached first, because some browsers ignore clicks on detached links. */
export const downloadBlob = (blob: Blob, filename: string) => {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.append(link);
  link.click();
  link.remove();
  // Revoking too soon can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
};

export const saveEditorFile = async (blob: Blob, filename: string, description: string, extension: string): Promise<SaveResultT> => {
  const picker = (window as Window & { showSaveFilePicker?: SavePickerT }).showSaveFilePicker;
  if (picker) {
    try {
      const handle = await picker.call(window, {
        suggestedName: filename,
        types: [{ description, accept: { [blob.type]: [extension] } }],
      });
      const file = await handle.createWritable();
      await file.write(blob);
      await file.close();
      return { status: 'saved', filename: handle.name || filename };
    } catch (error) {
      const wasCancelled = error instanceof DOMException && error.name === 'AbortError';
      if (wasCancelled) return { status: 'cancelled' };
      const canDownload = error instanceof DOMException && error.name === 'SecurityError';
      if (!canDownload) throw error;
    }
  }

  downloadBlob(blob, filename);
  return { status: 'downloaded', filename };
};

/** The toast that confirms an export, or null when the user cancelled. */
export const describeSaveResult = (result: SaveResultT): string | null => {
  if (result.status === 'saved') return `Exported ${result.filename}`;
  if (result.status === 'downloaded') return `Downloaded ${result.filename}`;
  return null;
};
