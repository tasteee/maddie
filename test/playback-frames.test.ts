import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEditor } from '../src/core';

const g = globalThis as { requestAnimationFrame?: unknown; cancelAnimationFrame?: unknown };
const saved = { raf: g.requestAnimationFrame, caf: g.cancelAnimationFrame };
let queue: FrameRequestCallback[] = [];

describe('playback frames', () => {
  beforeEach(() => {
    queue = [];
    g.requestAnimationFrame = (callback: FrameRequestCallback) => queue.push(callback);
    g.cancelAnimationFrame = () => {};
  });
  afterEach(() => {
    g.requestAnimationFrame = saved.raf;
    g.cancelAnimationFrame = saved.caf;
  });

  let clock = 1000;
  const runFrame = () => {
    const callback = queue.shift();
    clock += 16;
    callback?.(clock);
  };

  it('marks frames that only playback asked for, so canvases can skip them', async () => {
    const { Engine } = await import('../src/engine/engine');
    const ed = createEditor();
    const engine = Engine.for(ed);
    const seen: boolean[] = [];
    engine.addRenderer(() => seen.push(engine.playbackFrame));
    ed.transport.state = 'playing';

    runFrame();
    runFrame();
    runFrame();
    expect(seen).toEqual([false, true, true]);

    // Any real change makes the next frame a full one.
    engine.setHover('n1');
    runFrame();
    runFrame();
    expect(seen.slice(3)).toEqual([false, true]);

    // Stopped, frames stop too.
    ed.transport.state = 'stopped';
    runFrame();
    expect(queue).toHaveLength(0);
  });

  it('keeps the flash key steady once a note stops fading', async () => {
    const { flashKey } = await import('../src/elements/paint');
    const ed = createEditor();
    ed.transport.state = 'playing';
    const note = { id: 'a', pitch: 60, start: 0, duration: ed.ppq * 4, velocity: 0.8 };
    // Fading in its first half beat: the key changes, so the canvas redraws.
    expect(flashKey(ed, [note], ed.ppq * 0.05)).not.toBe(flashKey(ed, [note], ed.ppq * 0.25));
    // Holding after that: the key stays, so playback frames can skip the canvas.
    expect(flashKey(ed, [note], ed.ppq * 1)).toBe(flashKey(ed, [note], ed.ppq * 3));
    // After the note ends there is nothing to flash.
    expect(flashKey(ed, [note], ed.ppq * 5)).toBe('');
  });
});
