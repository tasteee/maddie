import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEditor } from '../src/core';

const g = globalThis as { requestAnimationFrame?: unknown; cancelAnimationFrame?: unknown };
const saved = { raf: g.requestAnimationFrame, caf: g.cancelAnimationFrame };

describe('removed notes and the delete fade', () => {
  beforeEach(() => {
    g.requestAnimationFrame ??= () => 0;
    g.cancelAnimationFrame ??= () => {};
  });
  afterEach(() => {
    g.requestAnimationFrame = saved.raf;
    g.cancelAnimationFrame = saved.caf;
  });

  const setup = async () => {
    const { actions } = await import('../src/engine/keymap');
    const { Engine } = await import('../src/engine/engine');
    const ed = createEditor();
    const engine = Engine.for(ed);
    ed.transact('add', (tx) => {
      for (let i = 0; i < 4; i++) tx.add({ id: `n${i}`, pitch: 60 + i, start: i * 480, duration: 480, velocity: 100 });
    });
    return { ed, engine, actions };
  };

  it('fades notes the user deletes', async () => {
    const { ed, engine, actions } = await setup();
    actions.selectAll(ed);
    actions.delete(ed);
    expect(engine.notes.resolveDying(performance.now()).length).toBe(4);
  });

  it('clears undone notes at once, with no fading ghosts (#61)', async () => {
    const { ed, engine, actions } = await setup();
    actions.selectAll(ed);
    actions.duplicate(ed);
    expect(ed.notes().length).toBe(8);
    ed.undo();
    expect(ed.notes().length).toBe(4);
    expect(engine.notes.resolveDying(performance.now())).toEqual([]);
    ed.redo();
    actions.selectAll(ed);
    ed.undo();
    expect(engine.notes.resolveDying(performance.now())).toEqual([]);
  });
});
