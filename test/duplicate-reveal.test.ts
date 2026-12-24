import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEditor, type Note } from '../src/core';
import { Engine } from '../src/engine/engine';
import { actions } from '../src/engine/keymap';

const bar = 1920;
const note = (id: string, start: number, duration = 480): Note => ({ id, start, duration, pitch: 60, velocity: 0.7 });

// #72: Ctrl+D on a selection whose copy lands off-screen scrolls the view to the copy.
describe('duplicate reveals the copy', () => {
  // The engine schedules redraws with requestAnimationFrame, which Node doesn't have.
  beforeEach(() => vi.stubGlobal('requestAnimationFrame', () => 0));
  afterEach(() => vi.unstubAllGlobals());

  it('scrolls to a copy that lands past the right edge', () => {
    const ed = createEditor({ doc: { ppq: 480, tracks: [{ id: 't', notes: [note('a', 0), note('b', 15 * bar, 480)] }] } });
    Engine.for(ed).viewport = { width: 800, height: 400 };
    ed.setView({ pxPerTick: 0.05, scrollTick: 0 });
    ed.select(['a', 'b']);
    actions.duplicate(ed);
    const copies = ed.selectedNotes;
    const copyStart = Math.min(...copies.map((n) => n.start));
    expect(copyStart).toBeGreaterThan(800 / 0.05);
    expect(ed.view.scrollTick).toBeGreaterThan(0);
    expect(ed.view.scrollTick).toBeLessThanOrEqual(copyStart);
  });

  it('leaves the view alone when the copy already shows', () => {
    const ed = createEditor({ doc: { ppq: 480, tracks: [{ id: 't', notes: [note('a', 0, 240)] }] } });
    Engine.for(ed).viewport = { width: 800, height: 400 };
    ed.setView({ pxPerTick: 0.05, scrollTick: 0 });
    ed.select(['a']);
    actions.duplicate(ed);
    expect(ed.view.scrollTick).toBe(0);
  });
});
