import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeSaveResult, saveEditorFile } from '../src/elements/save-file';

const blob = new Blob(['{}'], { type: 'application/json' });

function stubDocument() {
  const link = { href: '', download: '', style: { display: '' }, click: vi.fn(), remove: vi.fn() };
  const append = vi.fn();
  vi.stubGlobal('document', { createElement: vi.fn(() => link), body: { append } });
  vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:test'), revokeObjectURL: vi.fn() });
  return { link, append };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('saveEditorFile', () => {
  it('reports the name the user picked in the save dialog', async () => {
    const write = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const showSaveFilePicker = vi.fn(async () => ({ name: 'my song.maddie', createWritable: async () => ({ write, close }) }));
    vi.stubGlobal('window', { showSaveFilePicker });
    const result = await saveEditorFile(blob, 'Glass Teeth.maddie', 'Maddie project', '.maddie');
    expect(result).toEqual({ status: 'saved', filename: 'my song.maddie' });
    expect(write).toHaveBeenCalledWith(blob);
    expect(close).toHaveBeenCalled();
  });

  it('reports a cancelled save dialog', async () => {
    const showSaveFilePicker = vi.fn(async () => { throw new DOMException('cancelled', 'AbortError'); });
    vi.stubGlobal('window', { showSaveFilePicker });
    const result = await saveEditorFile(blob, 'Glass Teeth.maddie', 'Maddie project', '.maddie');
    expect(result).toEqual({ status: 'cancelled' });
  });

  it('downloads through a link attached to the page when there is no save dialog', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', {});
    const { link, append } = stubDocument();
    const result = await saveEditorFile(blob, 'Glass Teeth.maddie', 'Maddie project', '.maddie');
    expect(result).toEqual({ status: 'downloaded', filename: 'Glass Teeth.maddie' });
    expect(append).toHaveBeenCalledWith(link);
    expect(link.download).toBe('Glass Teeth.maddie');
    expect(link.click).toHaveBeenCalled();
    expect(link.remove).toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:test');
  });

  it('falls back to a download when the save dialog is blocked', async () => {
    const showSaveFilePicker = vi.fn(async () => { throw new DOMException('blocked', 'SecurityError'); });
    vi.stubGlobal('window', { showSaveFilePicker });
    stubDocument();
    const result = await saveEditorFile(blob, 'Glass Teeth.maddie', 'Maddie project', '.maddie');
    expect(result).toEqual({ status: 'downloaded', filename: 'Glass Teeth.maddie' });
  });
});

describe('describeSaveResult', () => {
  it('names the exported file', () => {
    expect(describeSaveResult({ status: 'saved', filename: 'glass-teeth.maddie' })).toBe('Exported glass-teeth.maddie');
    expect(describeSaveResult({ status: 'downloaded', filename: 'glass-teeth.mid' })).toBe('Downloaded glass-teeth.mid');
  });

  it('stays quiet when the user cancelled', () => {
    expect(describeSaveResult({ status: 'cancelled' })).toBeNull();
  });
});
