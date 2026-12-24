/** One velocity stem as drawn in the velocity lane: its line's x, the y of its dot, and the y of its foot. */
export interface VelocityStem<T> {
  item: T;
  x: number;
  /** y of the dot (smaller y is higher). */
  top: number;
  /** y of the stem's foot. */
  bottom: number;
  isSelected?: boolean;
}

/** How far from a stem's line the pointer may be, sideways, and still grab it. */
export const STEM_REACH_X = 6;
/** How far above a stem's dot the pointer may be and still grab it. */
export const DOT_REACH_Y = 6;

/**
 * The stem under the pointer, or null over empty lane.
 * A stem counts from just above its dot down to its foot, so the space above a dot is empty lane.
 * Nearest line wins; where stems share an x (a chord), the dot nearest the pointer wins,
 * and a selected stem wins a near tie.
 */
export function velocityStemAt<T>(stems: Iterable<VelocityStem<T>>, x: number, y: number): T | null {
  let best: T | null = null;
  let bestScore = Infinity;
  for (const stem of stems) {
    const dx = Math.abs(stem.x - x);
    if (dx > STEM_REACH_X) continue;
    const isOnStem = y >= stem.top - DOT_REACH_Y && y <= stem.bottom + 2;
    if (!isOnStem) continue;
    const score = dx + 0.1 * Math.abs(y - stem.top) - (stem.isSelected ? 0.5 : 0);
    if (score >= bestScore) continue;
    bestScore = score;
    best = stem.item;
  }
  return best;
}
