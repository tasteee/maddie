const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/**
 * Short "edited" label for a project row. Never says "now": anything under a
 * minute reads as seconds, then minutes, hours and days, and after a week a
 * short date (with the year when it isn't this year).
 */
export const formatRelativeTime = (stamp: number | undefined, now = Date.now()): string => {
  if (!stamp) return '';
  const elapsed = Math.max(0, now - stamp);
  if (elapsed < MINUTE) return `${Math.max(1, Math.floor(elapsed / SECOND))}s ago`;
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)}h ago`;
  if (elapsed < WEEK) return `${Math.floor(elapsed / DAY)}d ago`;
  const date = new Date(stamp);
  const isThisYear = date.getFullYear() === new Date(now).getFullYear();
  const options: Intl.DateTimeFormatOptions = isThisYear
    ? { month: 'short', day: 'numeric' }
    : { month: 'short', day: 'numeric', year: 'numeric' };
  return new Intl.DateTimeFormat(undefined, options).format(date);
};

/** How soon a label made from `stamp` will next change, so the list can re-render then. */
export const relativeTimeRefreshMs = (stamp: number | undefined, now = Date.now()): number | null => {
  if (!stamp) return null;
  const elapsed = Math.max(0, now - stamp);
  if (elapsed < MINUTE) return SECOND;
  if (elapsed < HOUR) return MINUTE - (elapsed % MINUTE);
  if (elapsed < DAY) return HOUR - (elapsed % HOUR);
  if (elapsed < WEEK) return DAY - (elapsed % DAY);
  return null;
};
