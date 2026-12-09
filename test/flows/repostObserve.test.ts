// Plan 9, 5.5 and 7.4 (3.1): what the mods and the operator see of the repost check. "AWB: explain" shows the numbers of a match; each `rp:` and
// `del:` item writes one log line; every key of the repost index has its TTL and no value holds a title, a body or a URL; the 3.1 manifest of the
// tests is a valid Devvit manifest.
import { parseAppConfigJson } from '@devvit/shared-types/schemas/config-file.v1.js';
import { expect, vi } from 'vitest';
import devvit from '../../devvit.json';
import { manifest31, REPOST_HTTP, REPOST_SETTINGS, REPOST_TRIGGERS } from '../sim/manifest31';
import { createSim } from '../sim/sim';
import { app } from '../../src/server/app';
import { infoText, recordOf, SUB, test } from './helpers';
import { image, queued, repostSim, VALLEY, VALLEY_AGAIN } from './repostSupport';

test('the 3.1 manifest (devvit.json and the additions of the tests) is valid for the Devvit schema, and the app serves each endpoint of it', async (fx) => {
  const config = parseAppConfigJson(
    {
      ...devvit,
      permissions: { ...devvit.permissions, http: REPOST_HTTP },
      triggers: { ...devvit.triggers, ...REPOST_TRIGGERS },
      settings: { ...devvit.settings, subreddit: { ...devvit.settings.subreddit, ...REPOST_SETTINGS } },
    } as never,
    false,
  );
  expect(config.permissions.http).toEqual({ enable: true, domains: ['i.redd.it', 'preview.redd.it'] });
  // The tests of the repost flows use a copy of devvit.json: the root manifest, which 3.0.2 publishes, has none of the 3.1 additions.
  expect(Object.keys(devvit.triggers)).toEqual(['onPostSubmit', 'onPostFlairUpdate']);
  expect(Object.keys(devvit.settings.subreddit)).not.toContain('repostMode');
  const sim = createSim(app, fx, { manifest: manifest31 });
  sim.install(SUB, { repostMode: 'dry-run' });
  expect(sim.unrouted()).toEqual([]);
  expect(await sim.validate('repostMonths', 9)).toEqual({ success: false, error: 'Write a whole number from 1 to 8.' });
  expect(await sim.validate('repostReportAt', 80)).toEqual({ success: false, error: 'Write a number from 85 to 100.' });
  expect(await sim.validate('repostMonths', 6)).toEqual({ success: true });
});

test('AWB: explain shows the repost numbers: the images checked, and for each match the gate distance, the variant, NCC, the tiles and the matched post', async (fx) => {
  const { sim } = repostSim(fx);
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('2m');
  expect(infoText(await sim.menu('AWB: explain', { postId: again.id })).split('\n')).toEqual([
    `Post ${again.id}`,
    'Status: done',
    'First mode: enforce',
    'First repost mode: enforce',
    'Created: 2026-12-08 10:02:00 UTC',
    'new: none; 1 lease, 0 kills, 0 errors, 0 media waits',
    'rp: report; rules repost; 1 lease, 0 kills, 0 errors, 0 fetch errors; comment, distinguish, comment removal and report done',
    'Repost: done; 1 image checked',
    `Repost match for image #1: post ${first.id}, image #1; gate distance 0 (identity); NCC 1.00; changed tiles 0; largest block 0; similarity 100.00%`,
  ]);
  expect(infoText(await sim.menu('AWB: explain', { postId: first.id })).split('\n').slice(-2)).toEqual([
    'rp: none; 1 lease, 0 kills, 0 errors, 0 fetch errors',
    'Repost: done; 1 image checked',
  ]);
});

test('AWB: explain says what an item that only stored, or gave up, did', async (fx) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { sim, cdn } = repostSim(fx, { flairRules: 'Free: skip' });
  const skipped = await sim.submit({ images: [VALLEY], flair: 'Free' });
  const failing = await sim.submit({ images: [VALLEY_AGAIN] });
  cdn.fail(failing.gallery[0]!.url, 'notFound');
  await sim.advance('5m');
  expect(infoText(await sim.menu('AWB: explain', { postId: skipped.id })).split('\n').slice(-2)).toEqual([
    'rp: none; 1 lease, 0 kills, 0 errors, 0 fetch errors',
    'Repost: indexed; 1 image checked',
  ]);
  expect(infoText(await sim.menu('AWB: explain', { postId: failing.id })).split('\n').slice(-2)).toEqual([
    expect.stringMatching(/^rp: .*3 fetch errors; error: HTTP 404$/),
    'Repost: repost-skipped; 0 images checked',
  ]);
});

/** The JSON lines that the app wrote to the console. */
const lines = (...spies: { mock: { calls: unknown[][] } }[]) =>
  spies.flatMap((spy) => spy.mock.calls.map(([line]) => line)).flatMap((line) => (typeof line === 'string' && line.startsWith('{') ? [JSON.parse(line) as Record<string, unknown>] : []));

test('each rp: item writes one line with the fields of section 9 and, for a match, the similarity; a del: item writes the line that says its data is gone, or kept', async (fx) => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const { sim } = repostSim(fx);
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('2m');
  await sim.userDelete(first.id);
  await sim.advance('1m');
  await sim.modRemove(again.id);
  await sim.advance('1m');
  const base = { sub: SUB, ms: 0 };
  expect(lines(log)).toEqual([
    { ...base, evt: 'decision', postId: first.id, kind: 'new', mode: 'enforce', rules: [], action: 'none' },
    { ...base, evt: 'repost', postId: first.id, kind: 'rp', mode: 'enforce', rules: [], action: 'none' },
    { ...base, evt: 'decision', postId: again.id, kind: 'new', mode: 'enforce', rules: [], action: 'none' },
    { ...base, evt: 'repost', postId: again.id, kind: 'rp', mode: 'enforce', rules: ['repost'], action: 'report', similarity: 100 },
    { ...base, evt: 'signatures-deleted', postId: first.id, kind: 'del', mode: 'enforce', rules: [], action: 'none', reason: 'user' },
    { ...base, evt: 'signatures-kept', postId: again.id, kind: 'del', mode: 'enforce', rules: [], action: 'none', reason: 'removed' }, // D10: a removal leaves the data
  ]);
});

test('every key of the repost index has its TTL, and no value holds a title, a body or a URL', async (fx) => {
  const { sim } = repostSim(fx, { repostReportOnly: false });
  const TITLE = 'SECRET-TITLE-OF-A-POST';
  const first = await sim.submit({ title: TITLE, images: [VALLEY] });
  await sim.advance('2m');
  await sim.submit({ title: TITLE, images: [VALLEY_AGAIN] }); // removed as a repost
  const gone = await sim.submit({ title: TITLE, images: [image('t1-a.jpg')] });
  await sim.advance('3m');
  await sim.userDelete(gone.id);
  await sim.advance('2m');
  const keys = await sim.keys();
  expect(keys.map(({ key }) => key)).toEqual(expect.arrayContaining(['sig:2026-50', `sigidx:${first.id}`, `th:${first.id}:1`, `gone:${gone.id}`]));
  for (const { key, expiresAt } of keys) expect(expiresAt !== undefined || key === 'due' || key === 'health', `${key} has no TTL`).toBe(true);
  const values = keys.map(({ text }) => text).join('\n');
  expect(values).not.toContain(TITLE);
  expect(values).not.toMatch(/https?:|redd\.it|reddit\.com|Thank you for contributing/);
});

// The lock, the queue, lastTickAt and the unlock of an idle tick (redis.test.ts): the rest of a tick is its items.
const TICK_OVERHEAD = 8;

test('a tick that does one rp: step, with its report, uses at most 100 Redis calls for the step (plan 7.4)', async (fx) => {
  const { sim, cdn } = repostSim(fx);
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  cdn.fail(again.gallery[0]!.url, 'notFound'); // the first tick does the new: item and a failed step; the second does the step alone
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await sim.advance('1m');
  cdn.serve(again.gallery[0]!.url, VALLEY_AGAIN.bytes);
  const before = sim.redisCalls('tick').length;
  await sim.advance('1m');
  expect(sim.actions(again.id)).not.toEqual([]); // the step searched, found the first post and reported
  const [oneStep] = sim.redisCalls('tick').slice(before);
  expect(oneStep! - TICK_OVERHEAD).toBeLessThanOrEqual(100);
  expect(await queued()).toEqual([]);
  expect(await recordOf(sim, again.id)).toMatchObject({ repost: { status: 'done' } });
});
