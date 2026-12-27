import type { Locator, Page } from '@playwright/test';
import { createEditor, toMidiFile } from '../src/core';
import { test, expect } from './fixtures/maddie';
import { makeProject } from './fixtures/mock-api';

type DroppedT = { name: string; type: string; bytes: number[] };

const midiFile = (name: string): DroppedT => {
  const source = createEditor();
  source.commands.add([{ pitch: 60, velocity: 0.8, start: 0, duration: 480 }, { pitch: 67, velocity: 0.8, start: 480, duration: 480 }]);
  return { name, type: 'audio/midi', bytes: [...toMidiFile(source.doc)] };
};

const projectFile = (name: string): DroppedT => ({
  name: `${name}.maddie`,
  type: 'application/json',
  bytes: [...new TextEncoder().encode(JSON.stringify(makeProject(name, { pitches: [60, 64, 67] })))],
});

/** Fires the drag events a real file drop sends, over the piano roll area. */
async function dragFiles(page: Page, files: DroppedT[], steps: readonly ('dragenter' | 'dragover' | 'drop')[]) {
  await page.evaluate(({ files, steps }) => {
    const transfer = new DataTransfer();
    for (const file of files) transfer.items.add(new File([new Uint8Array(file.bytes)], file.name, { type: file.type }));
    const target = document.querySelector('maddie-editor')!;
    for (const type of steps) {
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer }));
    }
  }, { files, steps });
}

/** Fires one drag event carrying a MIDI file at an element (found through shadow roots). */
async function dragOn(target: Locator, type: 'dragenter' | 'dragover' | 'drop') {
  await target.evaluate((el, type) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array([0])], 'Riff.mid', { type: 'audio/midi' }));
    el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer }));
  }, type);
}

test.describe('Dropping files', () => {
  test('a .maddie file opens as a project, with an overlay while dragging', async ({ maddie, page, mockApi }) => {
    void mockApi;
    await maddie.goto('/');
    const dropZone = page.locator('maddie-drop-zone');

    await dragFiles(page, [projectFile('Dropped Tune')], ['dragenter', 'dragover']);
    await expect(dropZone.getByText('Drop to open')).toBeVisible();

    await dragFiles(page, [projectFile('Dropped Tune')], ['drop']);
    await expect(dropZone.getByText('Drop to open')).toBeHidden();
    await expect(maddie.menuTrigger).toContainText('Dropped Tune');
  });

  test('a MIDI file can start a new project named after it', async ({ maddie, page, mockApi }) => {
    void mockApi;
    await maddie.goto('/');
    const dropZone = page.locator('maddie-drop-zone');

    await dragFiles(page, [midiFile('Riff.mid')], ['dragenter', 'dragover', 'drop']);
    await expect(dropZone.getByText('Open Riff.mid')).toBeVisible();
    await dropZone.getByRole('button', { name: 'New project' }).click();

    await expect(maddie.menuTrigger).toContainText('Riff');
    await expect(page.getByRole('tab', { name: 'Riff' })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Track 1' })).toHaveCount(0);
  });

  test('a MIDI file can be added to the open project', async ({ maddie, page, mockApi }) => {
    void mockApi;
    await maddie.goto('/');
    const before = (await maddie.menuTrigger.innerText()).trim();
    const dropZone = page.locator('maddie-drop-zone');

    await dragFiles(page, [midiFile('Riff.mid')], ['dragenter', 'dragover', 'drop']);
    await dropZone.getByRole('button', { name: 'Add to this project' }).click();

    await expect(page.getByRole('tab', { name: 'Riff' })).toBeVisible();
    await expect(maddie.menuTrigger).toContainText(before);
  });

  test('cancelling the MIDI question changes nothing', async ({ maddie, page, mockApi }) => {
    void mockApi;
    await maddie.goto('/');
    const dropZone = page.locator('maddie-drop-zone');

    await dragFiles(page, [midiFile('Riff.mid')], ['dragenter', 'dragover', 'drop']);
    await dropZone.getByRole('button', { name: 'Cancel' }).click();

    await expect(dropZone.getByText('Open Riff.mid')).toBeHidden();
    await expect(page.getByRole('tab', { name: 'Riff' })).toHaveCount(0);
  });

  test("the piano roll's drop hint only shows while files are dragged over it", async ({ maddie, page, mockApi }) => {
    void mockApi;
    await maddie.goto('/');
    const roll = page.locator('maddie-piano-roll');
    const dropZone = page.locator('maddie-drop-zone');

    // In the app the page-wide overlay takes the drag, so the roll's own hint never shows.
    await dragOn(roll, 'dragenter');
    await dragOn(roll, 'dragover');
    await expect(dropZone.getByText('Drop to open')).toBeVisible();
    await expect(roll).not.toHaveAttribute('dropping');
    await page.keyboard.press('Escape');
    await expect(dropZone.getByText('Drop to open')).toBeHidden();

    // On its own (no app taking file drops), the roll shows its hint, and any end of the drag clears it.
    await dropZone.evaluate((el) => { (el as unknown as { projects?: unknown }).projects = undefined; });

    await dragOn(roll, 'dragenter');
    await expect(roll).toHaveAttribute('dropping');
    await dragOn(page.locator('body'), 'drop');
    await expect(roll).not.toHaveAttribute('dropping');

    // A drag that leaves without a dragleave (out of the window, or a lost event) times out.
    await dragOn(roll, 'dragenter');
    await expect(roll).toHaveAttribute('dropping');
    await expect(roll).not.toHaveAttribute('dropping', { timeout: 2_000 });

    await dragOn(roll, 'dragenter');
    await expect(roll).toHaveAttribute('dropping');
    await page.keyboard.press('Escape');
    await expect(roll).not.toHaveAttribute('dropping');
  });
});
