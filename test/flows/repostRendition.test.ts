// The image that the repost check reads (S6, 2026-12-05; D17): the 320 px thumbnail of Reddit for the first image of a post, and the original, made
// smaller by the app, for the other images of a gallery (the owner, 2026-12-16: Reddit signs no small URL for them).
import { expect, vi } from 'vitest';
import { decodeGray, decodeRgb } from '../../src/core/image/decode';
import { encodeSignature, prepare, rendition, signature } from '../../src/core/image/features';
import { area, jpeg } from '../../tools/rgb';
import { recordOf, test } from './helpers';
import { hashOf, image, indexKeys, repostSim, thumbnailUrl, VALLEY, VALLEY_AGAIN } from './repostSupport';

const actions = (calls: { type: string }[]) => calls.map(({ type }) => type);
const REPORTED = ['report'];
const small = jpeg(area(decodeRgb(VALLEY.bytes), 320, 180), 85); // a real 320 px file
const NO_DATA = { url: '', width: 0, height: 0, status: 2 }; // what Reddit gives for a single NSFW image

test('D17: an image over 16 megapixels is checked with its thumbnail, and its original is not fetched', async (fx) => {
  const { sim, cdn } = repostSim(fx);
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const big = await sim.submit({ images: [{ width: 7680, height: 4320 }] });
  cdn.fail(big.gallery[0]!.url, 'huge');
  cdn.serve(thumbnailUrl(big), small);
  await sim.advance('2m');
  expect(cdn.requests.map(({ url }) => url)).toEqual([thumbnailUrl(first), thumbnailUrl(big)]);
  expect(actions(sim.actions(big.id))).toEqual(REPORTED);
  expect(Object.keys(await hashOf(sim))).toContain(`${big.id}:1`);
});

test('a gallery: the first image comes from the thumbnail, the others from their originals; an original over 16 megapixels is skipped', async (fx) => {
  const { sim, cdn } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY, image('t1-a.jpg'), { width: 1000, height: 1000 }] });
  cdn.fail(post.gallery[2]!.url, 'huge');
  await sim.advance('4m');
  expect(cdn.requests.map(({ url }) => url)).toEqual([thumbnailUrl(post), post.gallery[1]!.url, post.gallery[2]!.url]);
  const stored = await hashOf(sim);
  expect(Object.keys(stored).sort()).toEqual([`${post.id}:1`, `${post.id}:2`]);
  expect(stored[`${post.id}:2`]).toContain(encodeSignature(signature(prepare(rendition(decodeGray(image('t1-a.jpg').bytes)))))); // the original, at 320 px
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: post.id, evt: 'repost-image-skipped', reason: 'too-large, image #3' }));
});

test('the thumbnail of another image of the gallery is not used for the first one: the file name decides, not the place', async (fx) => {
  const { sim, cdn } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY, image('t1-a.jpg')] });
  const world = sim.world.posts.get(post.id)!;
  world.cover = world.gallery[1]!;
  await sim.advance('3m');
  expect(cdn.requests.map(({ url }) => url)).toEqual([post.gallery[0]!.url, thumbnailUrl(world)]);
});

test('a single NSFW image, for which Reddit gives no size, is stored and found; the comment has its i.redd.it URL; the blurred image is not read', async (fx) => {
  const { sim, cdn } = repostSim(fx, { repostReportOnly: false }); // a removal has the URLs in its comment
  const first = await sim.submit({ images: [VALLEY] });
  const url = first.gallery[0]!.url;
  sim.world.posts.get(first.id)!.gallery = [NO_DATA];
  await sim.advance('2m');
  expect(Object.keys(await hashOf(sim))).toEqual([`${first.id}:1`]);
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  const againUrl = again.gallery[0]!.url;
  sim.world.posts.get(again.id)!.gallery = [NO_DATA];
  await sim.advance('2m');
  expect(actions(sim.actions(again.id))).toEqual(['comment', 'distinguish', 'lock', 'remove']);
  const { text } = sim.actions(again.id)[0] as { text: string };
  expect(text).toContain(`(${againUrl})`);
  expect(text).toContain(`(${url})`);
  expect(text).not.toContain('preview.redd.it');
  expect(cdn.requests.filter(({ url: u }) => u.includes('blur'))).toEqual([]);
});

test('a crosspost is checked with the thumbnail of its parent', async (fx) => {
  const { sim, cdn } = repostSim(fx);
  const parent = await sim.submit({ images: [VALLEY] });
  sim.world.posts.get(parent.id)!.gallery = [NO_DATA];
  await sim.advance('2m');
  const cross = await sim.submit({ crosspostOf: parent.id });
  await sim.advance('2m');
  expect(cdn.requests.map(({ url }) => url).filter((u) => u.includes('width=320'))).toEqual([thumbnailUrl(parent), thumbnailUrl(parent)]);
  expect(actions(sim.actions(cross.id))).toEqual(REPORTED);
});

test('a post without a thumbnail yet waits a minute and is no fetch error; after 5 waits the original is used', async (fx) => {
  const { sim, cdn } = repostSim(fx);
  const [slow, never] = [await sim.submit({ images: [VALLEY] }), await sim.submit({ images: [image('t1-a.jpg')] })];
  const world = sim.world.posts;
  const cover = world.get(slow.id)!.cover;
  for (const { id } of [slow, never]) world.get(id)!.cover = undefined;
  await sim.advance('2m');
  expect(cdn.requests).toEqual([]);
  world.get(slow.id)!.cover = cover;
  await sim.advance('3m');
  expect(cdn.requests.map(({ url }) => url)).toEqual([thumbnailUrl(slow)]);
  await sim.advance('5m');
  expect((await recordOf(sim, never.id))?.items.rp?.mediaWaits).toBe(5);
  expect(cdn.requests.map(({ url }) => url).sort()).toEqual([never.gallery[0]!.url, thumbnailUrl(slow)].sort());
  for (const { id } of [slow, never]) {
    expect((await recordOf(sim, id))?.repost).toMatchObject({ status: 'done', next: 1 });
    expect((await recordOf(sim, id))?.items.rp?.fetchErrors).toBeUndefined();
  }
});

test('no URL of a thumbnail is in Redis or in the log (AC11)', async (fx) => {
  const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error')];
  const { sim, cdn } = repostSim(fx);
  const [post, bad] = [await sim.submit({ images: [VALLEY] }), await sim.submit({ images: [image('t1-a.jpg')] })];
  cdn.fail(thumbnailUrl(bad), 'notFound');
  await sim.advance('3m');
  expect(cdn.requests.map(({ url }) => url)).toEqual([thumbnailUrl(post), thumbnailUrl(bad), bad.gallery[0]!.url]);
  expect(await indexKeys(sim)).not.toEqual([]);
  expect([...(await sim.keys()).map(({ text }) => text), ...logs.flatMap((log) => log.mock.calls.map(String))].join('\n')).not.toContain('redd.it');
});

test('the thumbnail may be one pixel off the exact shape: a very wide image at 320 px is not another image', async (fx) => {
  const { sim, cdn } = repostSim(fx);
  const wide = await sim.submit({ images: [{ width: 7000, height: 300 }] }); // 320x13.7
  cdn.serve(thumbnailUrl(wide), jpeg(area(decodeRgb(VALLEY.bytes), 320, 13), 85));
  await sim.advance('2m');
  expect(Object.keys(await hashOf(sim))).toEqual([`${wide.id}:1`]);
});

for (const [fault, reason] of [['notFound', 'HTTP 404'], ['webp', 'webp'], ['shape', 'unsupported']] as const) {
  test(`a thumbnail that cannot be used (${fault}) gives way to the original in the same attempt, with a log line`, async (fx) => {
    const log = vi.spyOn(console, 'log');
    const { sim, cdn } = repostSim(fx);
    const post = await sim.submit({ images: [VALLEY] });
    if (fault === 'shape') cdn.serve(thumbnailUrl(post), jpeg(area(decodeRgb(VALLEY.bytes), 320, 320), 85));
    else cdn.fail(thumbnailUrl(post), fault);
    await sim.advance('1m');
    expect(cdn.requests.map(({ url }) => url)).toEqual([thumbnailUrl(post), post.gallery[0]!.url]);
    expect(Object.keys(await hashOf(sim))).toEqual([`${post.id}:1`]);
    expect((await recordOf(sim, post.id))?.items.rp?.fetchErrors).toBeUndefined();
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(expect.objectContaining({ evt: 'repost-thumbnail', postId: post.id, reason }));
  });
}

for (const fault of ['timeout', 'badLength'] as const) {
  test(`a thumbnail that fails on the connection (${fault}) is no reason to read the original: the item waits and tries again`, async (fx) => {
    const { sim, cdn } = repostSim(fx);
    const post = await sim.submit({ images: [VALLEY] });
    cdn.serve(thumbnailUrl(post), small);
    cdn.fail(thumbnailUrl(post), fault);
    await sim.advance('1m');
    expect(cdn.requests.map(({ url }) => url)).toEqual([thumbnailUrl(post)]);
    expect((await recordOf(sim, post.id))?.items.rp).toMatchObject({ fetchErrors: 1 });
    expect(await indexKeys(sim)).toEqual([]);
  });
}
