// Images that AWB cannot check (3.1, U1 to U5): the post stays up and gets one report with the reason. Without it, a link to another host, or an
// image that Reddit gives no size for, would pass all the image rules without a word.
import { encode as encodeJpeg } from 'jpeg-js';
import { expect, vi } from 'vitest';
import { app } from '../../src/server/app';
import { A4 } from '../core/appendix';
import { createCdn } from '../sim/cdn';
import { createSim, type Sim } from '../sim/sim';
import { recordOf, REMOVAL, SUB, test } from './helpers';

const rule = { mode: 'enforce', resolutionBad: true, minHorizontal: '1920x1080' };
const unreadable = { width: 0, height: 0 }; // Reddit gives the post, and AWB cannot read the size of its image
const good = { width: 1920, height: 1080 };
const NO_SIZE = (n: number) => `AWB could not check image #${n}: Reddit gives no size`;
const ON_IMGUR = 'AWB could not check image #1: it is on imgur.com';
const REPORT = (reason: string) => [{ type: 'report', reason }];
const imgur = { kind: 'link', url: 'https://imgur.com/a/abc' } as const; // an album: the link names no file

test('an image post with no size is reported after all the waits, once and with no alert (U2)', async (fx) => {
  createCdn(); // it serves no file, so the header gives no size either
  const sim = createSim(app, fx);
  sim.install(SUB, rule);
  const post = await sim.submit({ images: [unreadable] });
  await sim.advance('15m');
  expect(sim.actions(post.id)).toEqual([]);
  await sim.advance('10m');
  expect(sim.actions(post.id)).toEqual(REPORT(NO_SIZE(1)));
  expect(sim.modmail()).toEqual([]);
});

test('a gallery with no usable image gives one report that names each image; dry-run only writes it in the audit (U2)', async (fx) => {
  const sim = createSim(app, fx);
  const inst = sim.install(SUB, rule);
  const post = await sim.submit({ images: [unreadable, unreadable] });
  await sim.advance('17m');
  expect(sim.actions(post.id)).toEqual([{ type: 'report', reason: expect.stringMatching(/^AWB could not check image #1: Reddit gives no size.*\+1 more$/) }]);
  inst.set({ mode: 'dry-run' });
  const dry = await sim.submit({ images: [unreadable, unreadable] });
  await sim.advance('17m');
  expect(sim.actions(dry.id)).toEqual([]);
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: dry.id, evt: 'decision', action: 'would-report', rules: ['unchecked'] }));
  expect(sim.modmail()).toEqual([]);
});

test('of a text post, a video, a GIF, a gallery of GIFs, a complete post, its crosspost and a link to another host, only the link is reported (U3)', async (fx) => {
  const sim = createSim(app, fx);
  sim.install(SUB, rule);
  const gif = (n: number) => ({ width: 800, height: 600, url: `https://i.redd.it/x${n}.gif` });
  const parent = await sim.submit({ images: [good] });
  const quiet = [
    parent,
    await sim.submit({}),
    await sim.submit({ kind: 'video' }),
    await sim.submit({ images: [gif(1)] }),
    await sim.submit({ images: [gif(2), gif(3)] }),
    await sim.submit({ crosspostOf: parent.id }),
  ];
  const link = await sim.submit({ kind: 'link', url: 'https://example.com/a.jpg' });
  await sim.advance('17m');
  for (const post of quiet) expect(sim.actions(post.id)).toEqual([]);
  expect(sim.actions(link.id)).toEqual(REPORT('AWB could not check image #1: it is on example.com'));
  expect(sim.modmail()).toEqual([]);
});

test('a link to another host, and a crosspost of it, are reported at the first look with no fetch (U1)', async (fx) => {
  const cdn = createCdn();
  const sim = createSim(app, fx);
  sim.install(SUB, rule);
  const post = await sim.submit(imgur);
  const cross = await sim.submit({ crosspostOf: post.id });
  await sim.advance('2m');
  expect(sim.actions(post.id)).toEqual(REPORT(ON_IMGUR));
  expect(sim.actions(cross.id)).toEqual(REPORT(ON_IMGUR));
  expect(cdn.requests).toEqual([]);
});

test('dry-run writes would-report for a link to another host; neither the audit nor the log has the host', async (fx) => {
  const log = vi.spyOn(console, 'log');
  const sim = createSim(app, fx);
  sim.install(SUB, { ...rule, mode: 'dry-run' });
  const post = await sim.submit(imgur);
  await sim.advance('2m');
  expect(sim.actions(post.id)).toEqual([]);
  const audit = await sim.audit();
  expect(audit).toContainEqual(expect.objectContaining({ postId: post.id, evt: 'decision', action: 'would-report', rules: ['unchecked'] }));
  expect(JSON.stringify([audit, log.mock.calls])).not.toContain('imgur');
});

test('an exempt author, a skip flair and mode off give no report; a normal post does', async (fx) => {
  const sim = createSim(app, fx);
  const inst = sim.install(SUB, { ...rule, exceptAuthors: 'artist', flairRules: 'Meta: skip' });
  const normal = await sim.submit(imgur);
  const quiet = [await sim.submit({ ...imgur, author: 'artist' }), await sim.submit({ ...imgur, flair: 'Meta' })];
  await sim.advance('2m');
  inst.set({ mode: 'off' });
  quiet.push(await sim.submit(imgur));
  await sim.advance('2m');
  expect(sim.actions(normal.id)).toEqual(REPORT(ON_IMGUR));
  for (const post of quiet) expect(sim.actions(post.id)).toEqual([]);
});

test('a post that breaks a rule is removed and not reported, also in dry-run (U4)', async (fx) => {
  const sim = createSim(app, fx);
  const inst = sim.install(SUB, { ...rule, rateLimit: true, rateLimitHours: 24, rateLimitPosts: 1 });
  const removal = REMOVAL(expect.any(String) as unknown as string);
  const first = await sim.submit(imgur);
  await sim.advance('1m');
  const second = await sim.submit(imgur); // over the rate limit
  const gallery = await sim.submit({ images: [{ width: 800, height: 600 }, unreadable], author: 'bob' });
  await sim.advance('17m');
  expect(sim.actions(first.id)).toEqual(REPORT(ON_IMGUR));
  expect(sim.actions(second.id)).toEqual(removal);
  expect(sim.actions(gallery.id)).toEqual(removal);
  inst.set({ mode: 'dry-run' });
  const dry = await sim.submit(imgur);
  await sim.advance('2m');
  expect(sim.actions(dry.id)).toEqual([]);
  expect((await sim.audit()).filter((entry) => (entry as { postId: string }).postId === dry.id)).toEqual([expect.objectContaining({ action: 'would-remove', rules: ['rateLimit'] })]);
});

test('a reported post still gets the source check at its deadline (U5)', async (fx) => {
  const sim = createSim(app, fx);
  sim.install(SUB, { mode: 'enforce', sourceComment: true, sourceHours: 1 });
  const silent = await sim.submit(imgur);
  const sourced = await sim.submit(imgur);
  await sim.comment(sourced.id, 'alice', 'Source: https://example.com/art');
  await sim.advance('2m');
  expect(sim.actions(silent.id)).toEqual(REPORT(ON_IMGUR));
  await sim.advance('61m');
  expect(sim.actions(silent.id)).toEqual([...REPORT(ON_IMGUR), ...REMOVAL(A4)]);
  expect(sim.actions(sourced.id)).toEqual(REPORT(ON_IMGUR));
});

test('a size typo and an image with no size give one report with both rules', async (fx) => {
  const sim = createSim(app, fx);
  sim.install(SUB, { mode: 'enforce', resolutionMismatch: true });
  const post = await sim.submit({ title: '[1980x1080] Sunset', images: [good, unreadable] });
  await sim.advance('17m');
  const actions = sim.actions(post.id);
  expect(actions).toEqual([{ type: 'report', reason: expect.stringMatching(/^Title says 1980x1080, image #1 is 1920x1080; /) }]);
  expect((actions[0] as { reason: string }).reason.length).toBeLessThanOrEqual(100);
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: post.id, evt: 'decision', action: 'report', rules: ['resolutionMismatch', 'unchecked'] }));
});

// Seen on r/Animewallpaper (2026-12-08): a single NSFW image has the right URL, but its gallery entry stays at status 2 (FAILED) with no URL and size 0x0.
const jpegOf = (width: number, height: number) => new Uint8Array(encodeJpeg({ width, height, data: new Uint8Array(width * height * 4) }, 50).data);
const aspect = { mode: 'enforce', aspectRatio: true, aspectHorizontal: '16:10 to none' };
const URL = 'https://i.redd.it/nsfw1.jpeg';
const submitNsfw = async (sim: Sim, over: Record<string, unknown> = {}) => {
  const post = await sim.submit({ images: [{ width: 1997, height: 1500, url: URL }], ...over });
  sim.world.posts.get(post.id)!.gallery = [{ url: '', width: 0, height: 0, status: 2 }];
  return post;
};

test('an image whose data Reddit does not give is checked at the first look, with the size in the header of the file', async (fx) => {
  const cdn = createCdn();
  cdn.serve(URL, jpegOf(1997, 1500));
  const sim = createSim(app, fx);
  sim.install(SUB, aspect);
  const post = await submitNsfw(sim);
  await sim.advance('1m');
  expect((sim.actions(post.id)[0] as { text: string }).text).toContain(`[Image #1 (1.331:1)](${URL}) is too tall.`);
  expect(sim.actions(post.id)).toContainEqual({ type: 'remove', spam: false });
  expect(cdn.requests.map(({ url }) => url)).toEqual([URL]);
  cdn.serve(URL, jpegOf(1920, 1080));
  const passes = await submitNsfw(sim);
  await sim.advance('17m');
  expect((await recordOf(sim, passes.id))?.status).toBe('done');
  expect(sim.actions(passes.id)).toEqual([]); // the file gave the size, so there is nothing to report
});

test('an entry that Reddit calls valid, but with no size, is checked with the file too', async (fx) => {
  createCdn().serve(URL, jpegOf(1997, 1500));
  const sim = createSim(app, fx);
  sim.install(SUB, aspect);
  const post = await sim.submit({ images: [{ ...unreadable, url: URL }] });
  const gifEntry = await sim.submit({ images: [{ width: 1997, height: 1500, url: URL }] });
  sim.world.posts.get(gifEntry.id)!.gallery[0]!.url = 'https://i.redd.it/other.gif'; // a size, but not the file of the post
  await sim.advance('1m');
  for (const { id } of [post, gifEntry]) expect(sim.actions(id)).toContainEqual({ type: 'remove', spam: false });
});

test('a crosspost of such a post is checked with the file of the parent', async (fx) => {
  createCdn().serve(URL, jpegOf(1997, 1500));
  const sim = createSim(app, fx);
  sim.install(SUB, aspect);
  const parent = await submitNsfw(sim);
  const cross = await sim.submit({ crosspostOf: parent.id });
  await sim.advance('2m');
  expect(sim.actions(cross.id)).toContainEqual({ type: 'remove', spam: false });
});

test('no file is fetched for a post whose data is complete, or for a post that is skipped', async (fx) => {
  const cdn = createCdn();
  const sim = createSim(app, fx);
  sim.install(SUB, { ...aspect, exceptAuthors: 'artist' });
  await sim.submit({ images: [{ width: 1920, height: 1080 }] });
  const exempt = await submitNsfw(sim, { author: 'artist' });
  await sim.advance('17m');
  expect(cdn.requests).toEqual([]);
  expect(sim.actions(exempt.id)).toEqual([]); // nobody must check the image of an author who is exempt
});

test('a fetch that fails is tried again at the next look; the log has the reason and no URL', async (fx) => {
  const cdn = createCdn();
  cdn.fail(URL, 'notFound');
  const log = vi.spyOn(console, 'log');
  const sim = createSim(app, fx);
  sim.install(SUB, aspect);
  const post = await submitNsfw(sim);
  await sim.advance('1m');
  expect(sim.actions(post.id)).toEqual([]);
  const line = log.mock.calls.map(([text]) => String(text)).find((text) => text.includes('image-size'))!;
  expect(JSON.parse(line)).toMatchObject({ evt: 'image-size', postId: post.id, reason: 'HTTP 404' });
  expect(line).not.toContain('redd.it');
  cdn.serve(URL, jpegOf(1997, 1500));
  await sim.advance('1m');
  expect(sim.actions(post.id)).toContainEqual({ type: 'remove', spam: false });
});

test('when the size stays unknown after all the waits, the post is reported (a .jpeg name with WebP data)', async (fx) => {
  createCdn().fail(URL, 'webp');
  const log = vi.spyOn(console, 'log');
  const sim = createSim(app, fx);
  sim.install(SUB, aspect);
  const post = await submitNsfw(sim);
  await sim.advance('17m');
  expect(sim.actions(post.id)).toEqual(REPORT(NO_SIZE(1)));
  expect((await recordOf(sim, post.id))?.status).toBe('done');
  expect(log.mock.calls.map(([text]) => String(text)).find((text) => text.includes('image-size'))).toContain('"reason":"webp"');
  expect(sim.modmail()).toEqual([]);
});

test('a gallery with one image that Reddit never finishes, or gives no size for, is reported with the number of that image', async (fx) => {
  const sim = createSim(app, fx);
  sim.install(SUB, aspect);
  const unfinished = await sim.submit({ images: [good, { width: 1997, height: 1500 }] });
  sim.world.posts.get(unfinished.id)!.gallery[1] = { url: '', width: 0, height: 0, status: 2 };
  const sizeless = await sim.submit({ images: [good, unreadable] });
  await sim.advance('15m');
  for (const { id } of [unfinished, sizeless]) expect(sim.actions(id)).toEqual([]);
  await sim.advance('2m');
  for (const { id } of [unfinished, sizeless]) expect(sim.actions(id)).toEqual(REPORT(NO_SIZE(2)));
  expect((await recordOf(sim, unfinished.id))?.status).toBe('done');
  expect(sim.modmail()).toEqual([]);
});
