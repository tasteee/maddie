import { describe, expect, it } from 'vitest';
import { velocityStemAt, type VelocityStem } from '../src/engine/velocity-hit';

const stem = (item: string, x: number, top: number, extra: Partial<VelocityStem<string>> = {}): VelocityStem<string> => ({
  item, x, top, bottom: 100, ...extra,
});

describe('velocityStemAt', () => {
  it('finds a stem on its dot and along its line', () => {
    const stems = [stem('a', 50, 40)];
    expect(velocityStemAt(stems, 50, 40)).toBe('a');
    expect(velocityStemAt(stems, 53, 80)).toBe('a');
    expect(velocityStemAt(stems, 50, 35)).toBe('a');
  });

  it('treats the space above a dot and away from any line as empty lane', () => {
    const stems = [stem('a', 50, 40)];
    expect(velocityStemAt(stems, 50, 10)).toBeNull();
    expect(velocityStemAt(stems, 70, 60)).toBeNull();
    expect(velocityStemAt([], 50, 60)).toBeNull();
  });

  it('picks the nearest line', () => {
    const stems = [stem('a', 50, 40), stem('b', 56, 40)];
    expect(velocityStemAt(stems, 51, 60)).toBe('a');
    expect(velocityStemAt(stems, 55, 60)).toBe('b');
  });

  it('picks the dot nearest the pointer when stems share an x', () => {
    const stems = [stem('loud', 50, 20), stem('soft', 50, 80)];
    expect(velocityStemAt(stems, 50, 22)).toBe('loud');
    expect(velocityStemAt(stems, 50, 78)).toBe('soft');
    // Above the soft dot but on the loud stem's line.
    expect(velocityStemAt(stems, 50, 50)).toBe('loud');
  });

  it('prefers a selected stem in a near tie', () => {
    const stems = [stem('a', 50, 40), stem('b', 50, 40, { isSelected: true })];
    expect(velocityStemAt(stems, 50, 40)).toBe('b');
  });
});
