import { describe, expect, it } from 'vitest';
import { formatRelativeTime, relativeTimeRefreshMs } from '../src/app/relative-time';

const now = new Date(2026, 11, 24, 12, 0, 0).getTime();
const ago = (ms: number) => now - ms;
const s = 1_000;
const m = 60 * s;
const h = 60 * m;
const d = 24 * h;

describe('formatRelativeTime', () => {
  it('never says "now"', () => {
    for (const ms of [0, 10, 999, 1_000, 30 * s, 59 * s]) {
      expect(formatRelativeTime(ago(ms), now)).not.toMatch(/now/i);
    }
  });

  it('shows seconds under a minute, with 1s as the floor', () => {
    expect(formatRelativeTime(ago(0), now)).toBe('1s ago');
    expect(formatRelativeTime(ago(400), now)).toBe('1s ago');
    expect(formatRelativeTime(ago(5 * s), now)).toBe('5s ago');
    expect(formatRelativeTime(ago(59 * s + 999), now)).toBe('59s ago');
  });

  it('treats future stamps (clock skew) as just edited', () => {
    expect(formatRelativeTime(now + 5 * s, now)).toBe('1s ago');
  });

  it('shows minutes, hours and days', () => {
    expect(formatRelativeTime(ago(m), now)).toBe('1m ago');
    expect(formatRelativeTime(ago(59 * m), now)).toBe('59m ago');
    expect(formatRelativeTime(ago(h), now)).toBe('1h ago');
    expect(formatRelativeTime(ago(23 * h + 59 * m), now)).toBe('23h ago');
    expect(formatRelativeTime(ago(d), now)).toBe('1d ago');
    expect(formatRelativeTime(ago(6 * d), now)).toBe('6d ago');
  });

  it('switches to a short date after a week, adding the year only for other years', () => {
    const lastWeek = ago(10 * d);
    expect(formatRelativeTime(lastWeek, now)).toBe(
      new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(lastWeek)),
    );
    const lastYear = new Date(2025, 5, 1).getTime();
    expect(formatRelativeTime(lastYear, now)).toBe(
      new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(lastYear)),
    );
  });

  it('returns an empty label without a stamp', () => {
    expect(formatRelativeTime(undefined, now)).toBe('');
    expect(formatRelativeTime(0, now)).toBe('');
  });
});

describe('relativeTimeRefreshMs', () => {
  it('ticks every second under a minute, then waits for the next unit change', () => {
    expect(relativeTimeRefreshMs(ago(5 * s), now)).toBe(s);
    expect(relativeTimeRefreshMs(ago(m + 15 * s), now)).toBe(45 * s);
    expect(relativeTimeRefreshMs(ago(2 * h + 10 * m), now)).toBe(50 * m);
    expect(relativeTimeRefreshMs(ago(3 * d), now)).toBe(d);
    expect(relativeTimeRefreshMs(ago(30 * d), now)).toBeNull();
    expect(relativeTimeRefreshMs(undefined, now)).toBeNull();
  });
});
