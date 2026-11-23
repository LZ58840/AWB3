import { describe, expect, it } from 'vitest';
import { addMonths, indexExpiry, weekKey, weekKeys, weekStarts } from '../../src/core/retention';

const at = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) => Date.UTC(y, mo - 1, d, h, mi, s);

// Plan 5.5: `sig:{yyyy-ww}` is the ISO week. The expected keys come from Python `datetime.date.isocalendar()`, not from the code.
describe('weekKey', () => {
  it.each([
    [at(2026, 12, 7), '2026-50'], // Monday 00:00 starts the week
    [at(2026, 12, 8, 10), '2026-50'],
    [at(2026, 12, 13, 23, 59, 59), '2026-50'], // Sunday 23:59:59 ends it
    [at(2026, 12, 14), '2026-51'],
    [at(2026, 1, 1), '2026-01'],
    [at(2026, 12, 31), '2026-53'], // 2026 has 53 weeks
    [at(2027, 1, 3), '2026-53'], // January days of the old ISO year
    [at(2027, 1, 4), '2027-01'],
    [at(2024, 12, 30), '2025-01'], // December days of the new ISO year
    [at(2016, 1, 3), '2015-53'],
    [at(2021, 1, 3), '2020-53'],
  ])('%i is in week %s', (time, key) => {
    expect(weekKey(time)).toBe(key);
  });
});

describe('weekKeys', () => {
  it('gives one key for a window inside one week', () => {
    expect(weekKeys(at(2026, 12, 8), at(2026, 12, 9))).toEqual(['2026-50']);
  });

  it('gives each week from the week of the first time to the week of the last time, oldest first, over the year change', () => {
    expect(weekKeys(at(2026, 12, 20), at(2027, 1, 12))).toEqual(['2026-51', '2026-52', '2026-53', '2027-01', '2027-02']);
  });

  it('takes in the week of the last time when it starts at that time', () => {
    expect(weekKeys(at(2026, 12, 13), at(2026, 12, 14))).toEqual(['2026-50', '2026-51']);
  });

  it('gives 27 keys for 6 months of weeks (Python: weeks 24 to 50 of 2026)', () => {
    const now = at(2026, 12, 8, 10);
    const keys = weekKeys(addMonths(now, -6), now);
    expect([keys.length, keys[0], keys.at(-1)]).toEqual([27, '2026-24', '2026-50']);
  });
});

describe('weekStarts', () => {
  it('gives the Monday 00:00 of each week from the week of the first time to the week of the last time', () => {
    expect(weekStarts(at(2026, 12, 8, 10), at(2026, 12, 22, 5))).toEqual([at(2026, 12, 7), at(2026, 12, 14), at(2026, 12, 21)]);
    expect(weekStarts(at(2026, 12, 8), at(2026, 12, 9))).toEqual([at(2026, 12, 7)]);
  });

  it('is the list that weekKeys names', () => {
    const [from, to] = [at(2026, 12, 20), at(2027, 1, 12)];
    expect(weekStarts(from, to).map(weekKey)).toEqual(weekKeys(from, to));
  });
});

describe('addMonths', () => {
  it.each([
    [at(2026, 12, 8, 10), 6, at(2027, 6, 8, 10)],
    [at(2026, 12, 8, 10), -6, at(2026, 6, 8, 10)],
    [at(2026, 12, 8, 10), 1, at(2027, 1, 8, 10)],
    [at(2026, 12, 8, 10), 0, at(2026, 12, 8, 10)],
    [at(2026, 1, 15), 13, at(2027, 2, 15)],
  ])('%i plus %i months is %i', (time, months, expected) => {
    expect(addMonths(time, months)).toBe(expected);
  });

  // A day that the month lacks gives the last day of the month, not a day of the next month. Expected dates: by hand, from the calendar.
  it.each([
    [at(2026, 8, 31), -6, at(2026, 2, 28)],
    [at(2024, 8, 31), -6, at(2024, 2, 29)], // 2024 is a leap year
    [at(2026, 1, 31), 1, at(2026, 2, 28)],
    [at(2026, 3, 31), 1, at(2026, 4, 30)],
    [at(2026, 3, 31), -1, at(2026, 2, 28)],
    [at(2026, 12, 31), 2, at(2027, 2, 28)],
    [at(2026, 5, 31, 10, 30), 1, at(2026, 6, 30, 10, 30)], // the time of day stays
    [at(2026, 12, 30), -10, at(2026, 2, 28)], // 30 Dec - 10 months = 30 Feb: the last day of Feb
  ])('%i plus %i months is the last day of a short month: %i', (time, months, expected) => {
    expect(addMonths(time, months)).toBe(expected);
  });
});

// Plan 5.4 step 5: the keys of a post end at the end of its ISO week, plus `repostMonths` months and 2 weeks.
describe('indexExpiry', () => {
  it('counts from the end of the week of the post, not from the post', () => {
    // Tue 2026-12-08: the week ends Mon 2026-12-14 00:00; 6 months later is 2027-06-14; 2 weeks later is 2027-06-28.
    expect(indexExpiry(at(2026, 12, 8, 10), 6)).toBe(at(2027, 6, 28));
  });

  it('is the same for every post of one week', () => {
    expect(indexExpiry(at(2026, 12, 7), 6)).toBe(at(2027, 6, 28));
    expect(indexExpiry(at(2026, 12, 13, 23, 59, 59), 6)).toBe(at(2027, 6, 28));
    expect(indexExpiry(at(2026, 12, 14), 6)).toBe(at(2027, 7, 5)); // the next week
  });

  it('follows the months of the setting', () => {
    expect(indexExpiry(at(2026, 12, 8, 10), 1)).toBe(at(2027, 1, 28));
    expect(indexExpiry(at(2026, 12, 8, 10), 8)).toBe(at(2027, 8, 28));
  });
});
