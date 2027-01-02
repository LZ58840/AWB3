// The report reasons (3.1, S1 to S4). A report writes no comment, so the reason must say it all, in the 100 characters that Reddit allows.
import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { REPORT_REASON_MAX, reportReason, repostReason } from '../../src/core/reasons';

const match = (n: number, matchPostId: string, similarity: number) => ({ n, matchPostId, similarity });

test('a repost with one match: the link to the old post and the similarity', () => {
  expect(repostReason([match(1, 't3_1yed4jb', 98)])).toBe('Possible repost of https://redd.it/1yed4jb (98% similar)');
});

test('a repost with three matches: the link is that of the most similar one, wherever it is, and the others are counted', () => {
  expect(repostReason([match(1, 't3_1aaaaaa', 95.3125), match(2, 't3_1yed4jb', 100), match(3, 't3_1cccccc', 96.875)])).toBe('Possible repost of https://redd.it/1yed4jb (100% similar, 2 more)');
});

test('three images that copy the images of one old post are "2 more" too: the images of the new post are counted, not the old posts', () => {
  expect(repostReason([match(1, 't3_1yed4jb', 100), match(2, 't3_1yed4jb', 100), match(3, 't3_1yed4jb', 100)])).toBe('Possible repost of https://redd.it/1yed4jb (100% similar, 2 more)');
});

test('at a tie, the first image gives the link', () => {
  expect(repostReason([match(1, 't3_1first', 100), match(2, 't3_1second', 100)])).toBe('Possible repost of https://redd.it/1first (100% similar, 1 more)');
});

test('the similarity is rounded down: 100% means that no part of the image changed', () => {
  expect(repostReason([match(1, 't3_1yed4jb', 98.4375)])).toContain('(98% similar)');
  expect(repostReason([match(1, 't3_1yed4jb', 99.99)])).toContain('(99% similar)');
});

test('the reason of 1 to 20 matches has at most 100 characters', async () => {
  expect(REPORT_REASON_MAX).toBe(100);
  const id = fc.string({ unit: fc.constantFrom('0', '9', 'a', 'z'), minLength: 6, maxLength: 10 }).map((s) => `t3_${s}`);
  const matches = fc.array(fc.record({ matchPostId: id, similarity: fc.double({ min: 85, max: 100, noNaN: true }) }), { minLength: 1, maxLength: 20 });
  await fc.assert(fc.asyncProperty(matches, async (found) => repostReason(found).length <= REPORT_REASON_MAX));
});

const typo = (n: number, tag = '1980x1080', size = '1920x1080') => `Title says ${tag}, image #${n} is ${size}`;

test('one reason holds the texts of a post: two size typos fit, and the others are counted (S4)', () => {
  expect(typeof reportReason).toBe('function');
  expect(reportReason([typo(1)])).toBe('Title says 1980x1080, image #1 is 1920x1080');
  expect(reportReason([typo(1), typo(2)])).toBe('Title says 1980x1080, image #1 is 1920x1080; Title says 1980x1080, image #2 is 1920x1080');
  expect(reportReason([typo(1), typo(2), typo(3)])).toBe('Title says 1980x1080, image #1 is 1920x1080; Title says 1980x1080, image #2 is 1920x1080; +1 more');
});

test('a reason that is too long is cut to 100 characters, and still counts the texts that it leaves out (S4)', () => {
  expect(typeof reportReason).toBe('function');
  const long = Array.from({ length: 20 }, (_, i) => typo(i + 1, '192000x108000', '192001x108000'));
  expect(reportReason(long)).toBe('Title says 192000x108000, image #1 is 192001x108000; +19 more');
  expect(reportReason(['x'.repeat(300)])).toBe('x'.repeat(100));
  expect(reportReason(['x'.repeat(300), 'y'])).toBe(`${'x'.repeat(91)}; +1 more`);
});
