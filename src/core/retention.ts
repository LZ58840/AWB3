// The week keys and the end times of the repost index (plan 5.4 step 5, 5.5). Pure functions on epoch milliseconds, in UTC.

const DAY = 86_400_000;
const WEEK = 7 * DAY;

/** The Monday 00:00 of the ISO week that holds `at`. */
const weekStart = (at: number): number => {
  const date = new Date(at);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
};

/** The ISO week of `at` as `yyyy-ww`, the key of a `sig:` hash. The ISO year is the year of the Thursday of the week. */
export function weekKey(at: number): string {
  const thursday = weekStart(at) + 3 * DAY;
  const year = new Date(thursday).getUTCFullYear();
  return `${year}-${String(Math.floor((thursday - Date.UTC(year, 0, 1)) / WEEK) + 1).padStart(2, '0')}`;
}

/** The Monday 00:00 of each week from the week of `from` to the week of `to`, oldest first. */
export function weekStarts(from: number, to: number): number[] {
  const starts: number[] = [];
  for (let start = weekStart(from); start <= to; start += WEEK) starts.push(start);
  return starts;
}

/** The keys of the weeks from the week of `from` to the week of `to`, oldest first. */
export const weekKeys = (from: number, to: number): string[] => weekStarts(from, to).map(weekKey);

/** `months` calendar months after `at`, before it for a negative number. A day that the month lacks gives the last day of the month (31 Aug - 6 months = 28 Feb). */
export function addMonths(at: number, months: number): number {
  const date = new Date(at);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  date.setUTCDate(Math.min(day, new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()));
  return date.getTime();
}

/** When the keys of a post end: the end of its week, `months` months and 2 weeks later. All posts of a week share this time. */
export const indexExpiry = (createdAt: number, months: number): number => addMonths(weekStart(createdAt) + WEEK, months) + 2 * WEEK;
