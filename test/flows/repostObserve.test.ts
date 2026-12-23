// Plan 9, 5.5 and 7.4 (3.1): what the mods and the operator see of the repost check. "AWB: explain" shows the numbers of a match; "AWB: status" shows
// the repost mode, the limits and the fetch problems; each `rp:` and `del:` item writes one log line; every key of the repost index has its TTL and no
// value holds a title, a body or a URL; the 3.1 manifest of the tests is a valid Devvit manifest.
import { parseAppConfigJson } from '@devvit/shared-types/schemas/config-file.v1.js';
import { redis } from '@devvit/web/server';
import { expect, vi } from 'vitest';
import devvit from '../../devvit.json';
import { manifest31, REPOST_HTTP, REPOST_SETTINGS, REPOST_TRIGGERS } from '../sim/manifest31';
import { createSim, type Sim } from '../sim/sim';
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
  // The tests of the repost flows use a copy of devvit.json: the root manifest, which 3.0.3 publishes, has none of the 3.1 additions.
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

const statusLines = async (sim: Sim) => infoText(await sim.menu('AWB: status')).split('\n');

test('AWB: status shows, after the mode, the repost mode, the largest block that each limit allows, and the fetch problems', async (fx) => {
  const { sim } = repostSim(fx);
  expect((await statusLines(sim)).slice(0, 4)).toEqual([
    'Mode: enforce',
    'Repost check: enforce; report only',
    'Repost limits: report at 94% (a changed block of up to 3 tiles of 64), remove at 98% (up to 1 tile)',
    'Repost fetch, 7 days: 0 posts gave up the image fetch, 0 images could not be used',
  ]);
});

test('AWB: status follows the repost settings: dry run, removal on, limits of 90 and 100, and limits that are exact steps of 1.5625', async (fx) => {
  const { sim, inst } = repostSim(fx, { repostMode: 'dry-run', repostReportOnly: false, repostReportAt: 90, repostRemoveAt: 100 });
  expect((await statusLines(sim)).slice(1, 3)).toEqual([
    'Repost check: dry-run; would remove at the removal limit',
    'Repost limits: report at 90% (a changed block of up to 6 tiles of 64), remove at 100% (up to 0 tiles)',
  ]);
  inst.set({ repostReportAt: 93.75, repostRemoveAt: 98.4375 }); // a block of 4 tiles is 93.75% similar and a block of 1 tile 98.4375%: a limit at the step allows it
  expect((await statusLines(sim))[2]).toBe('Repost limits: report at 93.75% (a changed block of up to 4 tiles of 64), remove at 98.4375% (up to 1 tile)');
});

test('AWB: status shows the repost mode that applies: Mode holds it at dry-run or off', async (fx) => {
  const { sim, inst } = repostSim(fx, { mode: 'dry-run', repostMode: 'enforce' });
  expect((await statusLines(sim))[1]).toBe('Repost check: dry-run (set to enforce; Mode holds it at dry-run); report only');
  inst.set({ mode: 'off' });
  expect((await statusLines(sim))[1]).toBe('Repost check: off (set to enforce; Mode holds it at off)');
});

test('AWB: status counts the posts that gave up the image fetch and the images that could not be used, in the last 7 days', async (fx) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined); // a fetch error is logged as an error
  const { sim, cdn } = repostSim(fx);
  const failing = await sim.submit({ images: [VALLEY] });
  cdn.fail(failing.gallery[0]!.url, 'notFound');
  await sim.submit({ images: [image('t3-phone.jpg'), { ...VALLEY, bytes: VALLEY.bytes.slice(0, 3000) }] }); // another shape than the post says; an image that cannot be decoded
  await sim.advance('6m');
  expect((await statusLines(sim))[3]).toBe('Repost fetch, 7 days: 1 post gave up the image fetch, 2 images could not be used');
  await sim.advance('8d', { only: [] });
  expect((await statusLines(sim))[3]).toBe('Repost fetch, 7 days: 0 posts gave up the image fetch, 0 images could not be used');
});

test('AWB: status counts a post once, also when the audit has its give-up of the fetch twice', async (fx) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { sim, cdn } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  cdn.fail(post.gallery[0]!.url, 'notFound');
  await sim.advance('3m');
  const [entry] = (await sim.audit()).filter((e) => (e as { evt: string }).evt === 'repost-skipped') as { at: number }[];
  await redis.zAdd('audit:2026-12-08', { member: JSON.stringify({ ...entry, at: entry!.at + 1 }), score: entry!.at + 1 });
  expect((await statusLines(sim))[3]).toBe('Repost fetch, 7 days: 1 post gave up the image fetch, 0 images could not be used');
});

test('AWB: status does not count a "no thumbnail for N candidates" note as an image that could not be used (that image was used)', async (fx) => {
  const { sim } = repostSim(fx);
  await sim.submit({ images: [VALLEY] });
  await sim.advance('3m');
  const at = Date.parse('2026-12-08T12:00:00Z');
  await redis.zAdd('audit:2026-12-08', { member: JSON.stringify({ at, evt: 'repost-image-skipped', postId: 't3_x', reason: 'no thumbnail for 2 candidates, image #1' }), score: at });
  expect((await statusLines(sim))[3]).toBe('Repost fetch, 7 days: 0 posts gave up the image fetch, 0 images could not be used');
});

test('AWB: status counts the results of the repost check in the last 7 days: each post once, by its last entry', async (fx) => {
  const { sim, inst } = repostSim(fx);
  await sim.submit({ images: [VALLEY] }); // no match: in no count
  await sim.advance('2m');
  const again = async (settings: Record<string, string | boolean>) => {
    inst.set(settings);
    const post = await sim.submit({ images: [VALLEY_AGAIN] });
    await sim.advance('2m');
    return post;
  };
  const reported = await again({});
  expect((await statusLines(sim))[4]).toBe('Repost results, 7 days (posts): 1 reported, 0 removed, 0 would report, 0 would remove');
  await again({ repostReportOnly: false });
  expect((await statusLines(sim))[4]).toBe('Repost results, 7 days (posts): 1 reported, 1 removed, 0 would report, 0 would remove');
  await again({ repostMode: 'dry-run', repostReportOnly: true });
  expect((await statusLines(sim))[4]).toBe('Repost results, 7 days (posts): 1 reported, 1 removed, 1 would report, 0 would remove');
  await again({ repostReportOnly: false });
  expect((await statusLines(sim))[4]).toBe('Repost results, 7 days (posts): 1 reported, 1 removed, 1 would report, 1 would remove');
  const at = Date.now();
  await redis.zAdd('audit:2026-12-08', { member: JSON.stringify({ at, evt: 'repost', postId: reported.id, kind: 'rp', mode: 'enforce', rules: ['repost'], action: 'remove' }), score: at });
  expect((await statusLines(sim))[4]).toBe('Repost results, 7 days (posts): 0 reported, 2 removed, 1 would report, 1 would remove');
  await sim.advance('8d', { only: [] });
  expect((await statusLines(sim))[4]).toBe('Repost results, 7 days (posts): 0 reported, 0 removed, 0 would report, 0 would remove');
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
