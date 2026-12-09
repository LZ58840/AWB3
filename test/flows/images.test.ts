// A post whose URL says "image post of Reddit" but gives no usable image is a sign that a guess about the post data is wrong (plan S2): it
// would pass all the image rules without a word. The alert `no-images` says so, once for each post.
import { encode as encodeJpeg } from 'jpeg-js';
import { expect, vi } from 'vitest';
import { app } from '../../src/server/app';
import { createCdn } from '../sim/cdn';
import { createSim, type Sim } from '../sim/sim';
import { recordOf, SUB, test } from './helpers';

const rule = { mode: 'enforce', resolutionBad: true, minHorizontal: '1920x1080' };
const unreadable = { width: 0, height: 0 }; // Reddit gives the post, and AWB cannot read the size of its image
const noImages = (mail: { subject: string }) => mail.subject.includes('no-images');

test('an image post with no usable image passes the image rules and sends the alert no-images, once for each post', async (fx) => {
  const sim = createSim(app, fx);
  sim.install(SUB, rule);
  const post = await sim.submit({ images: [unreadable] });
  await sim.advance('2m');
  expect(sim.actions(post.id)).toEqual([]);
  expect(sim.modmail().filter(noImages)).toEqual([expect.objectContaining({ bodyMarkdown: expect.stringContaining(post.id) })]);
  const second = await sim.submit({ images: [unreadable] });
  await sim.advance('2m');
  expect(sim.modmail().filter(noImages).map(({ subject }) => subject.split(' ').at(-1))).toEqual([post.id, second.id]);
});

test('a gallery of Reddit with no usable image sends the alert too; dry-run also', async (fx) => {
  const sim = createSim(app, fx);
  sim.install(SUB, { ...rule, mode: 'dry-run' });
  await sim.submit({ images: [unreadable, unreadable] });
  await sim.advance('2m');
  expect(sim.modmail().filter(noImages)).toHaveLength(1);
});

test('no alert for a text post, a link post, a GIF, a post with a usable image, or a crosspost of such a post', async (fx) => {
  const sim = createSim(app, fx);
  sim.install(SUB, rule);
  await sim.submit({});
  await sim.submit({ kind: 'link', url: 'https://example.com/a.jpg' });
  await sim.submit({ images: [{ width: 800, height: 600, url: 'https://i.redd.it/x.gif' }] });
  const parent = await sim.submit({ images: [{ width: 1920, height: 1080 }] });
  await sim.submit({ crosspostOf: parent.id });
  await sim.advance('2m');
  expect(sim.modmail()).toEqual([]);
});

test('mode off sends no alert about images', async (fx) => {
  const sim = createSim(app, fx);
  sim.install(SUB, { mode: 'off' });
  await sim.submit({ images: [unreadable] });
  await sim.advance('2m');
  expect(sim.modmail()).toEqual([]);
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
  expect(sim.modmail()).toEqual([]);
});

test('an entry that Reddit calls valid, but with no size, is checked with the file too', async (fx) => {
  createCdn().serve(URL, jpegOf(1997, 1500));
  const sim = createSim(app, fx);
  sim.install(SUB, aspect);
  const post = await sim.submit({ images: [{ ...unreadable, url: URL }] });
  await sim.advance('1m');
  expect(sim.actions(post.id)).toContainEqual({ type: 'remove', spam: false });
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
  await submitNsfw(sim, { author: 'artist' });
  await sim.advance('17m');
  expect(cdn.requests).toEqual([]);
  expect(sim.modmail()).toEqual([]); // nobody must check the image of an author who is exempt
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

test('when the size stays unknown after all the waits, the post passes and the mods get the alert no-images', async (fx) => {
  createCdn().fail(URL, 'webp');
  const log = vi.spyOn(console, 'log');
  const sim = createSim(app, fx);
  sim.install(SUB, aspect);
  const post = await submitNsfw(sim);
  await sim.advance('17m');
  expect(sim.actions(post.id)).toEqual([]);
  expect((await recordOf(sim, post.id))?.status).toBe('done');
  expect(log.mock.calls.map(([text]) => String(text)).find((text) => text.includes('image-size'))).toContain('"reason":"webp"');
  expect(sim.modmail().filter(noImages)).toEqual([expect.objectContaining({ bodyMarkdown: expect.stringContaining(post.id) })]);
});

test('a gallery with one image that Reddit never finishes is checked with the others, and the mods get the alert no-images', async (fx) => {
  const sim = createSim(app, fx);
  sim.install(SUB, aspect);
  const post = await sim.submit({ images: [{ width: 1920, height: 1080 }, { width: 1997, height: 1500 }] });
  sim.world.posts.get(post.id)!.gallery[1] = { url: '', width: 0, height: 0, status: 2 };
  await sim.advance('17m');
  expect((await recordOf(sim, post.id))?.status).toBe('done');
  expect(sim.modmail().filter(noImages)).toHaveLength(1);
});
