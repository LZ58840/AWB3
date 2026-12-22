// Spikes S2 and S3 (plan section 2), S5 and the local part of S6: the playtest app in spikes/s2s3 writes what Reddit sends, and what
// the API answers, to the log with console.log. The harness of @devvit/test drives each route here; the test reads the JSON lines back.
// S8 (the canary chain) adds one menu item and the workflow .github/workflows/s8-canary.yml; its tests are at the end of this file.
// extract.test.ts tests the script that reads the real log.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunAs } from '@devvit/protos/types/devvit/plugin/redditapi/common/common_msg.js';
import { Header } from '@devvit/shared-types/Header.js';
import { parseAppConfigJson } from '@devvit/shared-types/schemas/config-file.v1.js';
import { createDevvitTest, type DevvitFixtures } from '@devvit/test/server/vitest';
import { context, reddit, settings } from '@devvit/web/server';
import { decode as decodePng, encode as encodePng } from 'fast-png';
import { encode as encodeJpeg } from 'jpeg-js';
import { afterAll, expect, onTestFinished, vi } from 'vitest';
import devvit from '../../spikes/s2s3/devvit.json';
import { app } from '../../spikes/s2s3/src/app';

const test = createDevvitTest(); // subreddit testsub (t5_testsub), user testuser

type Line = Record<string, any>;
type Mocks = DevvitFixtures['mocks'];

/** Collects the JSON lines of console.log from now on, without the start line of a menu request (its own test). The harness undoes the spy after the test. */
const capture = ({ starts = false } = {}) => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  return () => log.mock.calls.map(([line]) => JSON.parse(line as string) as Line).filter((line) => starts || !line.start);
};
const send = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const trigger = (name: keyof typeof devvit.triggers, body: unknown, headers?: Record<string, string>) => send(devvit.triggers[name], body, headers);
const menu = (endpoint: string, body: unknown) => send(endpoint, body);
const endpointOf = (label: string) => devvit.menu.items.find((item) => item.label === label)!.endpoint;

const PNG = 'https://i.redd.it/abc123.png';
/** The Post class is not exported at run time: spy on the prototype of an instance (the post t3_p1 must exist). */
const enrichedThumbnail = async (image: { url: string; width: number; height: number }) =>
  vi.spyOn(Object.getPrototypeOf(await reddit.getPostById('t3_p1')), 'getEnrichedThumbnail').mockResolvedValue({ image, isObfuscatedDefault: false });
const addPost = (mocks: Mocks, over: Record<string, unknown> = {}) =>
  mocks.reddit.linksAndComments.addPost({
    id: 't3_p1', title: 'S2-01 png 1920x1080 single', author: 'alice', authorFullname: 't2_alice', createdUtc: 1_780_000_000, linkFlairText: 'Desktop',
    url: PNG, gallery: [{ url: PNG, width: 1920, height: 1080, status: 1 }], ...over,
  });

test('devvit.json: the app that the owner registered, with Reddit, Redis and the two fetch domains', () => {
  const config = parseAppConfigJson(devvit as never, false);
  expect(config.name).toBe('animewallpaperbotv3'); // Reddit approves a fetch domain for one app, so this build must be that app
  expect(config.permissions.reddit).toMatchObject({ enable: true, scope: 'moderator' });
  expect(config.permissions.redis).toBe(true);
  expect(config.permissions.http).toEqual({ enable: true, domains: ['i.redd.it', 'preview.redd.it'] });
  expect(config.permissions.media).toBe(true); // S8: media.upload (Devvit docs, "Media Uploads": enable the media permission)
});

test('devvit.json: six triggers, nine moderator menu items, a fetch switch, a select setting and a list of posts', () => {
  expect(Object.keys(devvit.triggers)).toEqual([
    'onPostSubmit', 'onPostFlairUpdate', 'onPostDelete', 'onCommentCreate', 'onAutomoderatorFilterPost', 'onModAction',
  ]);
  expect(devvit.menu.items.map(({ label, location, forUserType }) => [label, location, forUserType])).toEqual([
    ['S2: dump post', 'post', 'moderator'],
    ['S3: app comments and removes this post', 'post', 'moderator'],
    ['S2: dump listings', 'subreddit', 'moderator'],
    ['S3: probe platform', 'subreddit', 'moderator'],
    ['S4: WebAssembly and Redis', 'subreddit', 'moderator'],
    ['S4: decode this post', 'post', 'moderator'],
    ['S8: canary post', 'subreddit', 'moderator'],
    ['S6: scan 50 posts', 'subreddit', 'moderator'],
    ['S2: dump listed posts', 'subreddit', 'moderator'],
  ]);
  expect(devvit.settings.subreddit).toMatchObject({ fetchProbe: { type: 'boolean', defaultValue: false }, probeSelect: { type: 'select' }, dumpIds: { type: 'string', defaultValue: '' } });
});

test('the build script writes the server entry of devvit.json; the dev script is the same command in watch mode', () => {
  const { server, scripts } = devvit;
  expect(scripts.build).toMatch(/^esbuild src\/index\.ts /);
  expect(scripts.build).toContain(`--outfile=${server.dir}/${server.entry}`);
  // Plain --watch ends when the playtest closes its stdin; --watch=forever left orphan watchers that printed errors during npm ci.
  expect(scripts.dev).toBe(`${scripts.build} --watch`);
});

for (const [name, path] of Object.entries(devvit.triggers)) {
  test(`${name}: the endpoint of devvit.json answers {} and logs the trigger name`, async () => {
    const lines = capture();
    const res = await send(path, { type: name });
    expect([res.status, await res.json(), lines().map((line) => line.s3)]).toEqual([200, {}, [name]]);
  });
}

test('a trigger logs the s3 line: the devvit headers without tokens, the whole body, the time', async () => {
  const lines = capture();
  const body = { type: 'CommentCreate', comment: { id: 't1_c1', body: 'hi', createdAt: 1_780_000_000_000 }, author: { id: 't2_a', name: 'alice', accountType: 1 }, post: { id: 't3_p1' } };
  // devvit-context is a signed JWT (BaseContextFromMetadata in @devvit/shared-types): it is a token, although its name does not say so.
  const headers = { 'devvit-app': 'x', 'devvit-subreddit-name': 'testsub', authorization: 'Bearer secret', cookie: 'a=b', 'devvit-auth-token': 'secret', 'devvit-context': 'a.b.c', 'x-other': '1' };
  const before = Date.now();
  await trigger('onCommentCreate', body, headers);
  expect(lines()).toEqual([{ s3: 'onCommentCreate', at: expect.any(Number), headers: { 'devvit-app': 'x', 'devvit-subreddit-name': 'testsub' }, body }]); // no post lookup
  expect(lines()[0]!.at).toBeGreaterThanOrEqual(before);
});

// The allow-list of the logged headers. It is the Header enum of @devvit/shared-types without devvit-context (a signed JWT), devvit-post-data
// (developer data of a custom post), traceparent and tracestate. A header that is not in this list is not logged, whatever its name is.
const LOGGED_HEADERS = [
  'devvit-accept-language', 'devvit-accept-timezone', 'devvit-actor', 'devvit-app', 'devvit-app-user', 'devvit-canary', 'devvit-comment', 'devvit-debug',
  'devvit-featured-games', 'devvit-gql-host', 'devvit-installation', 'devvit-mod-permissions', 'devvit-post', 'devvit-post-author', 'devvit-remote-hostname',
  'devvit-stream-id', 'devvit-subreddit', 'devvit-subreddit-name', 'devvit-user', 'devvit-user-agent', 'devvit-user-name', 'devvit-user-snoovatar-url', 'devvit-version',
];

test('only the allow-listed devvit headers are logged: a header that the list does not name is not, even a new devvit header', async () => {
  const lines = capture();
  const names = [...Object.values(Header), 'devvit-some-new-header', 'devvit-api-key', 'x-other', 'authorization', 'cookie'];
  await trigger('onCommentCreate', { type: 'CommentCreate' }, Object.fromEntries(names.map((name) => [name, 'value'])));
  expect(Object.keys(lines()[0]!.headers).sort()).toEqual(LOGGED_HEADERS);
});

test('a post trigger then logs the post as the API shows it: the S2 fields, the URL rule, the enriched thumbnail', async ({ mocks }) => {
  const lines = capture();
  addPost(mocks, {
    gallery: [{ url: PNG, width: 1920, height: 1080, status: 1 }, { url: 'https://preview.redd.it/def456.jpg?width=640&format=pjpg', width: 640, height: 360, status: 1 }],
  });
  await trigger('onPostSubmit', { type: 'PostSubmit', post: { id: 't3_p1' } });
  const [s3, s2, ...rest] = lines();
  expect([s3!.s3, rest]).toEqual(['onPostSubmit', []]); // the trigger line comes first; no fetch while fetchProbe is off
  expect(s2).toMatchObject({
    s2: 'post', via: 'onPostSubmit', at: expect.any(Number), id: 't3_p1', title: 'S2-01 png 1920x1080 single', url: PNG, permalink: '/r/testsub/comments/p1/',
    createdAt: { type: 'Date', value: '2026-05-28T20:26:40.000Z', ms: 1_780_000_000_000 }, removed: false, spam: false, approved: false,
    authorName: 'alice', authorId: 't2_alice', flair: expect.objectContaining({ text: 'Desktop' }),
    gallery: [
      { url: PNG, width: 1920, height: 1080, status: 1, normalized: PNG },
      { url: 'https://preview.redd.it/def456.jpg?width=640&format=pjpg', width: 640, height: 360, status: 1, normalized: 'https://i.redd.it/def456.jpg' },
    ],
  });
  expect(s2!.enriched.error).toMatch(/not implemented/); // the harness does not fake it; the app logs the error instead of failing
});

test('the enriched thumbnail is logged; the URL rule gives null for a host or a type that it does not accept', async ({ mocks }) => {
  const lines = capture();
  addPost(mocks, { url: 'https://example.com/a.jpg', gallery: [{ url: 'https://external-preview.redd.it/a.jpg?s=1', width: 600, height: 400, status: 1 }, { url: 'https://i.redd.it/anim.gif', width: 100, height: 100, status: 1 }] });
  await enrichedThumbnail({ url: 'https://preview.redd.it/e.jpg', width: 640, height: 360 });
  await trigger('onPostFlairUpdate', { type: 'PostFlairUpdate', post: { id: 't3_p1' } });
  const s2 = lines()[1]!;
  expect(s2.gallery.map((entry: Line) => entry.normalized)).toEqual([null, null]);
  expect(s2.enriched).toEqual({ ok: { image: { url: 'https://preview.redd.it/e.jpg', width: 640, height: 360 }, isObfuscatedDefault: false } });
});

test('a value that is undefined is logged as [undefined], so that it differs from an empty string', async ({ mocks }) => {
  const lines = capture();
  addPost(mocks, { removedBy: '', removedByCategory: 'moderator' });
  await trigger('onPostDelete', { type: 'PostDelete', postId: 't3_p1' });
  expect(lines()[1]).toMatchObject({ via: 'onPostDelete', removedBy: '', crosspostParentId: '[undefined]', removedByCategory: 'moderator' });
});

test('a post id without the t3_ prefix in the body still finds the post', async ({ mocks }) => {
  const lines = capture();
  addPost(mocks);
  await trigger('onPostSubmit', { type: 'PostSubmit', post: { id: 'p1' } });
  expect(lines()[1]).toMatchObject({ s2: 'post', id: 't3_p1', title: 'S2-01 png 1920x1080 single' });
});

test('menu "S2: dump listed posts" logs each post of the setting, also after one that the API cannot give', async ({ mocks }) => {
  addPost(mocks, { removed: true, removedBy: 'AnimewallpaperBot', url: 'https://i.redd.it/abc123', gallery: [] });
  addPost(mocks, { id: 't3_p2' });
  vi.spyOn(settings, 'get').mockImplementation(async (name) => (name === 'dumpIds' ? ' t3_p1, t3_missing  t3_p2 ' : undefined) as never);
  const lines = capture();
  const res = await menu(endpointOf('S2: dump listed posts'), { location: 'subreddit', targetId: 't5_testsub' });
  expect(await res.json()).toEqual({ showToast: 'S2: 3 posts read; see the log' });
  expect(lines().map(({ via, id }) => [via, id])).toEqual([['listed', 't3_p1'], ['listed', 't3_missing'], ['listed', 't3_p2']]);
  expect(lines()[0]).toMatchObject({ removed: true, removedBy: 'AnimewallpaperBot', url: 'https://i.redd.it/abc123', gallery: [] });
  expect(lines()[1]!.error).toBeTruthy();
});

test('a crosspost also logs its parent post: the S2 (b) images come from there', async ({ mocks }) => {
  const lines = capture();
  addPost(mocks, { id: 't3_parent', title: 'parent', gallery: [{ url: PNG, width: 3840, height: 2160, status: 1 }] });
  addPost(mocks, { id: 't3_x1', title: 'S2-10 crosspost single', url: 'https://www.reddit.com/r/testsub/comments/x1/', gallery: [], crosspostParent: 't3_parent' });
  await trigger('onPostSubmit', { type: 'PostSubmit', post: { id: 't3_x1' } });
  const s2 = lines()[1]!;
  expect(s2).toMatchObject({ id: 't3_x1', crosspostParentId: 't3_parent', gallery: [] });
  expect(s2.parent.ok).toMatchObject({ id: 't3_parent', url: PNG, gallery: [{ width: 3840, height: 2160, normalized: PNG }] });
});

test('a post that the API cannot give logs the error; the route still answers, and the trigger line came first', async () => {
  const lines = capture();
  const res = await trigger('onPostDelete', { type: 'PostDelete', postId: 't3_gone', source: 1 });
  expect(res.status).toBe(200);
  expect(lines().map((line) => [line.s3 ?? line.s2, line.error ? 'error' : 'ok'])).toEqual([['onPostDelete', 'ok'], ['post', 'error']]);
  expect(lines()[1]).toMatchObject({ s2: 'post', via: 'onPostDelete', id: 't3_gone', error: expect.stringMatching(/\S/) });
});

test('onModAction looks up the target post and names the action; an action without a target post logs only the trigger', async ({ mocks }) => {
  const lines = capture();
  addPost(mocks, { removed: true, removedBy: 'mod1', removedByCategory: 'moderator' });
  await trigger('onModAction', { type: 'ModAction', action: 'removelink', targetPost: { id: 't3_p1' } });
  await trigger('onModAction', { type: 'ModAction', action: 'lock', targetComment: { id: 't1_c1' } });
  expect(lines().map((line) => line.s3 ?? `${line.s2}:${line.via}`)).toEqual(['onModAction', 'post:onModAction:removelink', 'onModAction']);
});

test('onAutomoderatorFilterPost looks up the post in body.post', async ({ mocks }) => {
  const lines = capture();
  addPost(mocks, { removed: true, removedBy: 'AutoModerator', removedByCategory: 'automod_filtered' });
  await trigger('onAutomoderatorFilterPost', { type: 'AutomoderatorFilterPost', post: { id: 't3_p1' }, author: 't2_alice', reason: 'title word' });
  expect(lines()[1]).toMatchObject({ s2: 'post', via: 'onAutomoderatorFilterPost', removed: true, removedBy: 'AutoModerator', removedByCategory: 'automod_filtered' });
});

// S6 (local part of the plan): one fetch of the smallest image URL on a host that the domain request names.
const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01];
const SMALL = 'https://preview.redd.it/small.jpg?width=320&format=pjpg';
const fetchPost = (mocks: Mocks) =>
  addPost(mocks, {
    gallery: [{ url: PNG, width: 1920, height: 1080, status: 1 }, { url: SMALL, width: 320, height: 180, status: 1 }],
    thumbnail: 'https://b.thumbs.redditmedia.com/t.jpg', thumbnailWidth: 140, thumbnailHeight: 78, // the smallest, but not a host of the request
  });

test('S6: with fetchProbe off the app does not fetch', async ({ mocks }) => {
  capture();
  const fetch = vi.spyOn(globalThis, 'fetch');
  fetchPost(mocks);
  await trigger('onPostSubmit', { type: 'PostSubmit', post: { id: 't3_p1' } });
  expect(fetch).not.toHaveBeenCalled();
});

test('S6: with fetchProbe on the app fetches the smallest i.redd.it or preview.redd.it URL once, as image/jpeg, and logs the answer', async ({ mocks }) => {
  const lines = capture();
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array([...JPEG_HEAD, 0xaa, 0xbb]), { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': '18' } }));
  mocks.settings.put('fetchProbe', true);
  fetchPost(mocks);
  await enrichedThumbnail({ url: 'https://preview.redd.it/e.jpg', width: 640, height: 360 }); // larger than the gallery image that is chosen
  await trigger('onPostSubmit', { type: 'PostSubmit', post: { id: 't3_p1' } });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(SMALL, { headers: { Accept: 'image/jpeg' }, redirect: 'error', signal: expect.any(AbortSignal) }); // a redirect is an error, not a second fetch
  expect(lines()[2]).toEqual({
    s6: 'fetch', at: expect.any(Number), id: 't3_p1', from: 'gallery', url: SMALL, width: 320, height: 180,
    ok: { status: 200, contentType: 'image/jpeg', contentLength: '18', bytes: 18, first16: 'ffd8ffe000104a464946000101000001' },
  });
});

// A body of 64 MiB in chunks of 1 MiB. `cancelled` tells that the app stopped reading.
const MIB = 1024 * 1024;
const bigBody = () => {
  const state = { pulls: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++state.pulls > 64) controller.close();
      else controller.enqueue(new Uint8Array(MIB));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { state, body };
};
const fetchWith = async (mocks: Mocks, response: Response) => {
  const lines = capture();
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
  mocks.settings.put('fetchProbe', true);
  fetchPost(mocks);
  await trigger('onPostSubmit', { type: 'PostSubmit', post: { id: 't3_p1' } });
  return lines().find((line) => line.s6)!;
};

test('S6: the app reads at most 20 MiB of a body: it stops, cancels the stream, and logs that the body was cut', async ({ mocks }) => {
  const { state, body } = bigBody();
  const s6 = await fetchWith(mocks, new Response(body, { status: 200, headers: { 'content-type': 'image/jpeg' } }));
  expect(s6.ok).toEqual({ status: 200, contentType: 'image/jpeg', contentLength: null, bytes: 21 * MIB, truncated: true, first16: '00'.repeat(16) }); // the chunk that crosses the cap is the last
  expect(state.cancelled).toBe(true);
  expect(state.pulls).toBeLessThan(25);
});

test('S6: a content-length over 20 MiB is checked first: the app does not read the body and cancels it', async ({ mocks }) => {
  const { state, body } = bigBody();
  const s6 = await fetchWith(mocks, new Response(body, { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(20 * MIB + 1) } }));
  expect(s6.ok).toEqual({ status: 200, contentType: 'image/jpeg', contentLength: String(20 * MIB + 1), skipped: 'content-length is over 20 MiB' });
  expect(state.cancelled).toBe(true);
  expect(state.pulls).toBeLessThanOrEqual(2); // only the read-ahead of the stream itself
});

test('S6: the first 16 bytes are right when the chunks of the stream are shorter than 16 bytes', async ({ mocks }) => {
  const parts = [JPEG_HEAD.slice(0, 5), JPEG_HEAD.slice(5, 9), [...JPEG_HEAD.slice(9), 0xaa, 0xbb]]; // 5, 4 and 9 bytes
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(new Uint8Array(part));
      controller.close();
    },
  });
  const s6 = await fetchWith(mocks, new Response(body, { status: 200 }));
  expect(s6.ok).toMatchObject({ bytes: 18, first16: 'ffd8ffe000104a464946000101000001' });
});

test('S6: a content-length of exactly 20 MiB is read', async ({ mocks }) => {
  const s6 = await fetchWith(mocks, new Response(new Uint8Array(JPEG_HEAD), { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(20 * MIB) } }));
  expect(s6.ok).toMatchObject({ bytes: 16, first16: 'ffd8ffe000104a464946000101000001' });
  expect(s6.ok.truncated).toBeUndefined();
});

test('S6: a failed fetch (domain not approved yet) is logged; a post without such a URL is logged as skipped', async ({ mocks }) => {
  const lines = capture();
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('domain not allowed'));
  mocks.settings.put('fetchProbe', true);
  fetchPost(mocks);
  addPost(mocks, { id: 't3_p2', url: 'https://example.com/a.jpg', gallery: [] });
  const [first, second] = [await trigger('onPostSubmit', { type: 'PostSubmit', post: { id: 't3_p1' } }), await trigger('onPostSubmit', { type: 'PostSubmit', post: { id: 't3_p2' } })];
  expect([first.status, second.status]).toEqual([200, 200]);
  expect(lines().filter((line) => line.s6).map((line) => [line.id, line.error ?? line.skipped, line.ok])).toEqual([
    ['t3_p1', 'Error: domain not allowed', undefined],
    ['t3_p2', 'no i.redd.it or preview.redd.it URL', undefined],
  ]);
});

// S6 scan (plan section 10, week 6): the rendition of the last 50 image posts of r/Animewallpaper; pass when > 95% are a 320–1080 px JPEG or PNG.
const SCAN = 'S6: scan 50 posts';
const jpegs = new Map<string, Uint8Array>(); // encoded once per size: 100 encodes made a test slow under full-suite load
const jpegOf = (width: number, height: number) => {
  const key = `${width}x${height}`;
  if (!jpegs.has(key)) jpegs.set(key, new Uint8Array(encodeJpeg({ data: new Uint8Array(width * height * 4).fill(200), width, height }, 80).data));
  return jpegs.get(key)!.slice(); // a Response may own its bytes
};
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
const PNG_HEAD = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** A post of the listing: n gives the ids; the enriched thumbnail is t<n>.jpg on preview.redd.it, 320x180, unless `enriched` says otherwise. */
const scanPost = (n: number, enriched: () => Promise<unknown> = async () => ({ image: { url: `https://preview.redd.it/t${n}.jpg?s=x`, width: 320, height: 180 }, isObfuscatedDefault: false })) => ({
  id: `t3_s${n}`, url: `https://i.redd.it/g${n}.png`, gallery: [{ url: `https://preview.redd.it/g${n}.png?auto=webp&s=y`, width: 3840, height: 2160, status: 1 }], getEnrichedThumbnail: enriched,
});
const listing = (...posts: object[]) => vi.spyOn(reddit, 'getNewPosts').mockReturnValue({ all: async () => posts } as never);
/** fetch by URL: a thumbnail t<n>.jpg gives a 320x180 JPEG (WebP for the ids in `webp`), a gallery URL gives a PNG head. */
const scanFetch = (webp: number[] = []) =>
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    const n = Number(/\/[tg](\d+)\./.exec(url)?.[1]);
    if (url.includes('/g')) return new Response(PNG_HEAD, { status: 200, headers: { 'content-type': 'image/png', 'content-length': '9000000' } });
    return webp.includes(n) ? new Response(WEBP, { status: 200, headers: { 'content-type': 'image/webp' } }) : new Response(jpegOf(320, 180), { status: 200, headers: { 'content-type': 'image/jpeg' } });
  });

test('menu "S6: scan 50 posts" reads 100 posts of r/Animewallpaper, keeps the first 50 image posts, fetches two URLs of each as image/jpeg, and logs one line per post and a summary', async () => {
  const lines = capture();
  const text = { id: 't3_text', url: 'https://www.reddit.com/r/Animewallpaper/comments/x/', gallery: [], getEnrichedThumbnail: async () => undefined };
  const getNew = listing(text, ...Array.from({ length: 52 }, (_, n) => scanPost(n)));
  const fetch = scanFetch([3, 7]); // 2 of 50 are WebP: 48 of 50 = 96% > 95%
  const res = await menu(endpointOf(SCAN), { location: 'subreddit', targetId: 't5_testsub' });
  expect(await res.json()).toEqual({ showToast: 'S6: 48 of 50 posts have a 320–1080 px JPEG or PNG (pass true)' });
  expect(getNew).toHaveBeenCalledExactlyOnceWith({ subredditName: 'Animewallpaper', limit: 100 });
  expect(fetch).toHaveBeenCalledTimes(100); // posts 50 and 51 are not fetched; the text post has no image
  expect(fetch).toHaveBeenCalledWith('https://preview.redd.it/t0.jpg?s=x', { headers: { Accept: 'image/jpeg' }, redirect: 'error', signal: expect.any(AbortSignal) });
  expect(fetch).toHaveBeenCalledWith('https://preview.redd.it/g0.png?auto=webp&s=y', { headers: { Accept: 'image/jpeg' }, redirect: 'error', signal: expect.any(AbortSignal) });
  const scans = lines().filter((line) => line.s6 === 'scan');
  expect(scans.map((line) => line.id)).toEqual(Array.from({ length: 50 }, (_, n) => `t3_s${n}`));
  expect(scans[0]).toEqual({
    s6: 'scan', at: expect.any(Number), id: 't3_s0', ageMin: '[undefined]', // the fake post has no createdAt
    enriched: { url: 'https://preview.redd.it/t0.jpg?s=x', width: 320, height: 180, ok: { status: 200, contentType: 'image/jpeg', bytes: expect.any(Number), ms: expect.any(Number), format: 'jpeg', decoded: '320x180' } },
    gallery: { url: 'https://preview.redd.it/g0.png?auto=webp&s=y', width: 3840, height: 2160, status: 1, ok: { status: 200, contentType: 'image/png', contentLength: '9000000', ms: expect.any(Number), format: 'png' } },
    usable: true,
  });
  expect(scans[3]).toMatchObject({ enriched: { ok: { contentType: 'image/webp', format: 'webp' } }, usable: false });
  expect(lines().at(-1)).toEqual({ s6: 'scan-summary', at: expect.any(Number), subreddit: 'Animewallpaper', listed: 53, posts: 50, scanned: 50, usable: 48, share: 0.96, pass: true, ms: expect.any(Number), rssMb: expect.any(Number) });
});

test('menu "S6: scan 50 posts": usable needs a decoded width of 320 to 1080 px; pass needs 50 posts and > 95%', async () => {
  const lines = capture();
  const sized = (n: number, width: number) => scanPost(n, async () => ({ image: { url: `https://preview.redd.it/t${n}.jpg`, width, height: 100 }, isObfuscatedDefault: false }));
  listing(sized(1, 319), sized(2, 320), sized(3, 1080), sized(4, 1081));
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    const width = [0, 319, 320, 1080, 1081][Number(/\/t(\d)\./.exec(url)?.[1])];
    return new Response(width ? jpegOf(width, 100) : PNG_HEAD, { status: 200 }); // the decoded width counts, not the width of the API
  });
  await menu(endpointOf(SCAN), { location: 'subreddit', targetId: 't5_testsub' });
  expect(lines().filter((line) => line.s6 === 'scan').map((line) => [line.enriched.ok.decoded, line.usable])).toEqual([['319x100', false], ['320x100', true], ['1080x100', true], ['1081x100', false]]);
  expect(lines().at(-1)).toMatchObject({ posts: 4, usable: 2, share: 0.5, pass: false });
});

test('menu "S6: scan 50 posts": the gallery fetch reads only the head and cancels the rest of the body', async () => {
  capture();
  const { state, body } = bigBody();
  listing(scanPost(0));
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => (String(input).includes('/g') ? new Response(body, { status: 200 }) : new Response(jpegOf(320, 180), { status: 200 })));
  await menu(endpointOf(SCAN), { location: 'subreddit', targetId: 't5_testsub' });
  expect(state.cancelled).toBe(true);
  expect(state.pulls).toBeLessThanOrEqual(2);
});

test('menu "S6: scan 50 posts" logs each failure on its post and goes on: thumbnail error, no thumbnail, other host, fetch error, no gallery, bytes that do not decode', async () => {
  const lines = capture();
  listing(
    scanPost(1, async () => { throw new Error('no thumbnail api'); }),
    scanPost(2, async () => undefined),
    scanPost(3, async () => ({ image: { url: 'https://b.thumbs.redditmedia.com/t3.jpg', width: 140, height: 78 }, isObfuscatedDefault: false })),
    scanPost(4),
    { ...scanPost(5), gallery: [] },
    scanPost(6),
  );
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes('/t4.')) throw new Error('domain not allowed');
    if (url.includes('/t6.')) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]), { status: 200 }); // a JPEG head, then nothing
    return new Response(url.includes('/g') ? PNG_HEAD : jpegOf(320, 180), { status: 200 });
  });
  expect((await menu(endpointOf(SCAN), { location: 'subreddit', targetId: 't5_testsub' })).status).toBe(200);
  const scans = lines().filter((line) => line.s6 === 'scan');
  expect(scans.map((line) => [line.id, line.enriched.error ?? line.enriched.skipped ?? line.enriched.ok.error ?? line.enriched.ok.decoded, line.gallery.skipped ?? line.gallery.ok?.format, line.usable])).toEqual([
    ['t3_s1', 'Error: no thumbnail api', 'png', false],
    ['t3_s2', 'no enriched thumbnail', 'png', false],
    ['t3_s3', 'not on i.redd.it or preview.redd.it', 'png', false],
    ['t3_s4', 'Error: domain not allowed', 'png', false],
    ['t3_s5', '320x180', 'no gallery entry', true],
    ['t3_s6', expect.stringMatching(/^decode: /), 'png', false],
  ]);
});

test('menu "S6: scan 50 posts" logs a listing error in the summary and answers 200', async () => {
  const lines = capture();
  vi.spyOn(reddit, 'getNewPosts').mockImplementation(() => { throw new Error('forbidden'); });
  const res = await menu(endpointOf(SCAN), { location: 'subreddit', targetId: 't5_testsub' });
  expect(await res.json()).toEqual({ showToast: 'S6: the listing failed: Error: forbidden' });
  expect(lines()).toEqual([{ s6: 'scan-summary', at: expect.any(Number), subreddit: 'Animewallpaper', error: 'Error: forbidden' }]);
});

test('menu "S6: scan 50 posts": pass is false for 47 of 50 usable, and for 49 of 49 (fewer than 50 posts)', async () => {
  const lines = capture();
  listing(...Array.from({ length: 50 }, (_, n) => scanPost(n)));
  scanFetch([1, 2, 3]);
  await menu(endpointOf(SCAN), { location: 'subreddit', targetId: 't5_testsub' });
  expect(lines().at(-1)).toMatchObject({ posts: 50, usable: 47, pass: false });
  listing(...Array.from({ length: 49 }, (_, n) => scanPost(n)));
  scanFetch(); // all JPEG
  await menu(endpointOf(SCAN), { location: 'subreddit', targetId: 't5_testsub' });
  expect(lines().at(-1)).toMatchObject({ posts: 49, usable: 49, pass: false });
});

test('menu "S6: scan 50 posts" works on at most 10 posts at a time, and starts no new group of 10 after 15 s', async () => {
  const lines = capture();
  let now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  let inFlight = 0;
  let most = 0;
  const slow = (n: number) => scanPost(n, async () => {
    most = Math.max(most, ++inFlight);
    await new Promise((resolve) => setTimeout(resolve, 1));
    inFlight--;
    now += 1_000; // 10 posts = 10 s per group
    return { image: { url: `https://preview.redd.it/t${n}.jpg`, width: 320, height: 180 }, isObfuscatedDefault: false };
  });
  listing(...Array.from({ length: 50 }, (_, n) => slow(n)));
  scanFetch();
  await menu(endpointOf(SCAN), { location: 'subreddit', targetId: 't5_testsub' });
  expect(most).toBe(10);
  expect(lines().filter((line) => line.s6 === 'scan')).toHaveLength(20); // groups at 0 s and 10 s; at 20 s it stops
  expect(lines().at(-1)).toMatchObject({ posts: 50, scanned: 20, usable: 20, stopped: true, pass: false, ms: 20_000, rssMb: expect.any(Number) });
});

test('menu "S6: scan 50 posts": a gallery URL on another host is not fetched; a PNG thumbnail is decoded; one over 16 MP is not', async () => {
  const lines = capture();
  const png = (width: number, height: number) => new Uint8Array(encodePng({ width, height, data: new Uint8Array(width * height * 3), channels: 3 }));
  const big = Buffer.from(png(10, 10)); // an IHDR that says 5000x4000 (20 MP): only the header is read
  big.writeUInt32BE(5000, 16);
  big.writeUInt32BE(4000, 20);
  listing({ ...scanPost(1), gallery: [{ url: 'https://external-preview.redd.it/x.png?s=1', width: 1, height: 1, status: 1 }] }, scanPost(2));
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    return new Response(url.includes('/g') ? PNG_HEAD : url.includes('/t1.') ? png(640, 360) : big, { status: 200 });
  });
  await menu(endpointOf(SCAN), { location: 'subreddit', targetId: 't5_testsub' });
  expect(fetch.mock.calls.map(([url]) => String(url))).not.toContain('https://external-preview.redd.it/x.png?s=1');
  const [first, second] = lines().filter((line) => line.s6 === 'scan');
  expect(first).toMatchObject({ enriched: { ok: { format: 'png', decoded: '640x360' } }, gallery: { error: 'Error: host not allowed' }, usable: true });
  expect(second).toMatchObject({ enriched: { ok: { format: 'png', header: '5000x4000', skipped: 'over 16 MP: not decoded' } }, usable: false });
});

test('menu "S2: dump post" logs the post of the menu target and shows a toast', async ({ mocks }) => {
  const lines = capture();
  addPost(mocks);
  const res = await menu(endpointOf('S2: dump post'), { location: 'post', targetId: 't3_p1' });
  expect(await res.json()).toEqual({ showToast: expect.stringContaining('t3_p1') });
  expect(lines()).toEqual([expect.objectContaining({ s2: 'post', via: 'menu', id: 't3_p1' })]);
});

test('menu "S2: dump listings" logs id, removed, spam and category of /new and the mod queue (limit 25)', async () => {
  const lines = capture();
  const rows = (...posts: object[]) => ({ all: async () => posts }) as never;
  const getNew = vi.spyOn(reddit, 'getNewPosts').mockReturnValue(rows({ id: 't3_a', removed: false, spam: false, removedByCategory: undefined, title: 'x' }));
  const getQueue = vi.spyOn(reddit, 'getModQueue').mockReturnValue(rows({ id: 't3_b', removed: true, spam: false, removedByCategory: 'automod_filtered' }));
  await menu(endpointOf('S2: dump listings'), { location: 'subreddit', targetId: 't5_testsub' });
  expect(getNew).toHaveBeenCalledExactlyOnceWith({ subredditName: 'testsub', limit: 25 });
  expect(getQueue).toHaveBeenCalledExactlyOnceWith({ subreddit: 'testsub', type: 'post', limit: 25 });
  expect(lines()).toEqual([{
    s2: 'listings', at: expect.any(Number), subreddit: 'testsub',
    new: { ok: [{ id: 't3_a', removed: false, spam: false, removedByCategory: '[undefined]' }] },
    modQueue: { ok: [{ id: 't3_b', removed: true, spam: false, removedByCategory: 'automod_filtered' }] },
  }]);
});

test('menu "S2: dump listings" logs an API error instead of failing', async () => {
  const lines = capture();
  vi.spyOn(reddit, 'getNewPosts').mockImplementation(() => { throw new Error('boom'); });
  vi.spyOn(reddit, 'getModQueue').mockReturnValue({ all: async () => [] } as never);
  expect((await menu(endpointOf('S2: dump listings'), { location: 'subreddit', targetId: 't5_testsub' })).status).toBe(200);
  expect(lines()[0]).toMatchObject({ new: { error: 'Error: boom' }, modQueue: { ok: [] } });
});

test('menu "S3: probe platform" logs headers, context, two nx sets, the settings and the app user', async ({ mocks, headers }) => {
  const lines = capture();
  mocks.settings.put('probeSelect', ['b']);
  mocks.settings.put('fetchProbe', false);
  mocks.reddit.users.addUser({ id: 't2_app', name: context.appName }); // getAppUser reads the user that is named like the app
  const set = vi.spyOn(mocks.redis.plugin, 'Set');
  const res = await send(endpointOf('S3: probe platform'), { location: 'subreddit', targetId: 't5_testsub' }, headers);
  expect(res.status).toBe(200);
  const [probe] = lines();
  expect(probe).toMatchObject({
    s3: 'probe', at: expect.any(Number), body: { location: 'subreddit', targetId: 't5_testsub' },
    context: { appSlug: context.appSlug, appVersion: expect.any(String), subredditId: 't5_testsub', subredditName: 'testsub', userId: 't2_testuser', username: 'testuser' },
    settings: { ok: { fetchProbe: 'boolean', probeSelect: 'array[1] of string' } }, // the keys and the types, not the values
    appUser: { ok: { id: 't2_app', username: context.appName } },
  });
  expect(probe!.headers).toMatchObject({ 'devvit-user': 't2_testuser', 'devvit-user-name': 'testuser' }); // a menu request carries the user, a trigger does not
  expect(probe!.redisNx).toHaveLength(2);
  const calls = set.mock.calls.map(([request]) => request);
  expect(calls.map(({ value, nx }) => [value, nx])).toEqual([['1', true], ['2', true]]); // the second set asks for nx too ...
  expect(calls[0]!.key).toBe(calls[1]!.key); // ... on the same key, with an expiration
  expect(calls[0]!.expiration).toBeGreaterThan(0);
  expect(await mocks.redis.plugin.Get({ key: calls[0]!.key })).toMatchObject({ value: '1' }); // the second set did not overwrite
});

test('menu "S3: probe platform" logs the type of each setting and never a value: a secret setting stays out of the log', async ({ mocks }) => {
  const lines = capture();
  for (const [key, value] of Object.entries({ apiKey: 'sk-secret-123', retries: 3, enabled: true, mode: 'dry-run', modes: ['a', 'b'], none: [] })) mocks.settings.put(key, value);
  await menu(endpointOf('S3: probe platform'), { location: 'subreddit', targetId: 't5_testsub' });
  const probe = lines()[0]!;
  expect(probe.settings).toEqual({ ok: { apiKey: 'string', retries: 'number', enabled: 'boolean', mode: 'string', modes: 'array[2] of string', none: 'array[0]' } });
  for (const secret of ['sk-secret-123', 'dry-run']) expect(JSON.stringify(probe), secret).not.toContain(secret);
});

test('menu "S3: app comments and removes this post": the app comments, removes, and logs the post after', async ({ mocks }) => {
  const lines = capture();
  addPost(mocks);
  const comment = vi.spyOn(reddit, 'submitComment').mockResolvedValue({ id: 't1_app' } as never);
  const remove = vi.spyOn(reddit, 'remove').mockResolvedValue(undefined);
  const res = await menu(endpointOf('S3: app comments and removes this post'), { location: 'post', targetId: 't3_p1' });
  expect(res.status).toBe(200);
  expect(comment).toHaveBeenCalledExactlyOnceWith({ id: 't3_p1', text: expect.stringContaining('S3') });
  expect(remove).toHaveBeenCalledExactlyOnceWith('t3_p1', false);
  expect(lines().map((line) => line.s3 ?? `${line.s2}:${line.via}`)).toEqual(['app-acts', 'post:menu:app-acts']);
  expect(lines()[0]).toMatchObject({ postId: 't3_p1', commentId: 't1_app' });
});

test('a route that throws answers 500 with the message', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(reddit, 'submitComment').mockRejectedValue(new Error('no permission'));
  const res = await menu(endpointOf('S3: app comments and removes this post'), { location: 'post', targetId: 't3_p1' });
  expect([res.status, await res.json()]).toEqual([500, { error: 'no permission' }]);
});

// The two halves of the spike: extract.mjs must read the keys that this app writes (extract.test.ts has a sample that is made by hand).
const work = mkdtempSync(join(tmpdir(), 's2s3-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

test('extract.mjs reads what the app writes: a post trigger, the listings, the probe and the fetch', async ({ mocks }) => {
  const lines = capture();
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array(JPEG_HEAD), { status: 200, headers: { 'content-type': 'image/jpeg' } }));
  mocks.settings.put('fetchProbe', true);
  addPost(mocks, { title: 'S2-99 contract', gallery: [{ url: PNG, width: 1920, height: 1080, status: 1 }, { url: SMALL, width: 320, height: 180, status: 1 }] });
  vi.spyOn(reddit, 'getNewPosts').mockReturnValue({ all: async () => [{ id: 't3_p1', removed: false, spam: false, url: 'https://www.reddit.com/r/x/', gallery: [] }] } as never);
  vi.spyOn(reddit, 'getModQueue').mockReturnValue({ all: async () => [] } as never);
  const body = { type: 'PostSubmit', post: { id: 't3_p1', title: 'S2-99 contract', createdAt: 1_780_000_000_000 }, author: { id: 't2_alice', name: 'alice' } };
  await trigger('onPostSubmit', body, { 'devvit-app': 'x' });
  await menu(endpointOf('S2: dump listings'), { location: 'subreddit', targetId: 't5_testsub' });
  await menu(endpointOf('S3: probe platform'), { location: 'subreddit', targetId: 't5_testsub' });
  await menu(endpointOf('S6: scan 50 posts'), { location: 'subreddit', targetId: 't5_testsub' }); // the listing has no image post

  const log = join(work, 'app.jsonl');
  writeFileSync(log, lines().map((line) => JSON.stringify({ severity: 1, message: JSON.stringify(line) })).join('\n'));
  const script = fileURLToPath(new URL('../../spikes/s2s3/extract.mjs', import.meta.url));
  const text = execFileSync(process.execPath, [script, log, join(work, 'out')], { encoding: 'utf8' });
  expect(text).toContain('wrote 1 fixtures');
  expect(text).toMatch(/\| S2-99 contract \| onPostSubmit \| false \| false \| false \|/);
  expect(text).toContain('| S2-99 contract | https://i.redd.it/abc123.png | 1920x1080/1 320x180/1 | - | https://i.redd.it/abc123.png https://i.redd.it/small.jpg | 2 | [undefined] |');
  expect(text).toMatch(/\| S2-99 contract \| onPostSubmit \+0\.0s \(delay [\d.]+s\) \|/);
  expect(text).toContain('dump 1 new: S2-99 contract (removed=false spam=false category=[undefined])');
  expect(text).toContain('- headers on triggers: devvit-app; user headers: none');
  expect(text).toMatch(/- probe redisNx: \[\{"ok":/);
  expect(text).toMatch(/- S6 scan of r\/\w+: 0 of 0 image posts usable \(share 0, pass false; 1 posts listed, 0 scanned\)/); // the script gives the subreddit an alias
  expect(text).not.toContain('- fetch probe undefined');
  expect(text).toContain('- fetch probe S2-99 contract: gallery 320x180 {"status":200,"contentType":"image/jpeg","contentLength":null,"bytes":16,"first16":"ffd8ffe000104a464946000101000001"}');
});

test('a menu request writes a start line first, before any work (S4: a request that times out still shows that it arrived)', async () => {
  const lines = capture({ starts: true });
  await menu(endpointOf('S3: probe platform'), { location: 'subreddit', targetId: 't5_testsub' });
  expect(lines()[0]).toEqual({ menu: endpointOf('S3: probe platform'), at: expect.any(Number), start: true, rssMb: expect.any(Number) });
});

test('menu "S4: WebAssembly and Redis" logs WebAssembly, then the Redis write and each read step, each step on its own line', { timeout: 60_000 }, async ({ mocks }) => {
  const lines = capture();
  const hGetAll = vi.spyOn(mocks.redis.plugin, 'HGetAll');
  const res = await menu(endpointOf('S4: WebAssembly and Redis'), { location: 'subreddit', targetId: 't5_testsub' });
  expect(res.status).toBe(200);
  const got = lines();
  expect(got.map((l) => [l.s4, l.step ?? null])).toEqual([
    ['wasm', null], ['redis-write', null],
    ['redis', 'hGetAllSequential'], ['redis', 'hGetAllParallel'], ['redis', 'getSequential'], ['redis', 'getParallel'], ['redis', 'mGet'],
  ]);
  for (const line of got) expect(line, JSON.stringify(line)).not.toHaveProperty('error');
  for (const line of got) expect(line.ms, JSON.stringify(line)).toEqual(expect.any(Number));
  expect(hGetAll).toHaveBeenCalledTimes(70); // 35 one after the other, 35 at once
  const hash = await mocks.redis.plugin.HGetAll({ key: 'spike:s4:h0' });
  expect(Object.keys(hash.fieldValues)).toHaveLength(50);
  expect(Object.values(hash.fieldValues).join('').length).toBe(600 * 1024); // 600 KB a hash
  expect(new Set(Object.values(hash.fieldValues)).size).toBe(50); // no repeated values
  for (const key of ['spike:s4:h0', 'spike:s4:h34', 'spike:s4:s49']) expect((await mocks.redis.plugin.ExpireTime({ key })).value, key).toBeGreaterThan(0); // every key expires
});

// S4: the decode of the image of one post. The images are small and made here; the fetch is mocked, as in the S6 tests above.
const rgba = (width: number, height: number) => ({ width, height, data: new Uint8Array(width * height * 4).fill(128) });
const PNG_BYTES = encodePng({ ...rgba(24, 16), channels: 4 });
const JPEG_BYTES = encodeJpeg(rgba(40, 24), 90).data;
const fetchBytes = (bytes: Uint8Array, contentType: string) =>
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': contentType } }));

/** Sends the menu request for t3_p1. A fake setTimeout and Date end the 1 s wait of the app at once, and `at` shows how long it was. */
const decodePost = async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  onTestFinished(() => void vi.useRealTimers()); // fake timers are global; the harness does not undo them
  const request = Promise.resolve(menu(endpointOf('S4: decode this post'), { location: 'post', targetId: 't3_p1' }));
  let answered = false;
  void request.then(() => (answered = true));
  while (!answered) await vi.advanceTimersByTimeAsync(1000);
  return request;
};

test('menu "S4: decode this post" fetches the image, logs the fetch, waits 1 s, then decodes the PNG and logs the decode', async ({ mocks }) => {
  const lines = capture();
  const fetch = fetchBytes(PNG_BYTES, 'image/png');
  addPost(mocks);
  const res = await decodePost();
  expect(fetch).toHaveBeenCalledExactlyOnceWith(PNG, { headers: { Accept: 'image/jpeg' }, redirect: 'error', signal: expect.any(AbortSignal) });
  expect([res.status, await res.json()]).toEqual([200, { showToast: 'S4: logged the decode of t3_p1' }]);
  const [fetched, decoded] = lines();
  expect(fetched).toEqual({ s4: 'fetch', at: expect.any(Number), id: 't3_p1', url: PNG, status: 200, contentType: 'image/png', bytes: PNG_BYTES.length, ms: expect.any(Number) });
  expect(decoded).toEqual({
    s4: 'decode', at: expect.any(Number), id: 't3_p1', format: 'png', width: 24, height: 16, rendition: '24x16', ms: expect.any(Number), rssMbBefore: expect.any(Number), rssMbAfter: expect.any(Number),
  });
  expect(decoded!.at - fetched!.at).toBe(1000); // Devvit can send the fetch line during this wait, before the decode blocks the event loop
});

test('menu "S4: decode this post" decodes a JPEG; the URL of the post goes through the URL rule, so a preview URL gives the i.redd.it file', async ({ mocks }) => {
  const lines = capture();
  const fetch = fetchBytes(JPEG_BYTES, 'image/jpeg');
  addPost(mocks, { url: 'https://preview.redd.it/pic.jpeg?width=640&format=pjpg&s=sig' });
  await decodePost();
  expect(fetch).toHaveBeenCalledExactlyOnceWith('https://i.redd.it/pic.jpeg', expect.anything());
  expect(lines()).toMatchObject([{ s4: 'fetch', url: 'https://i.redd.it/pic.jpeg', contentType: 'image/jpeg', bytes: JPEG_BYTES.length }, { s4: 'decode', format: 'jpeg', width: 40, height: 24 }]);
});

test('menu "S4: decode this post" runs the decoder of 3.1: an original over 320 px wide is logged at 320 px wide after the decode', async ({ mocks }) => {
  const lines = capture();
  fetchBytes(encodeJpeg(rgba(800, 480), 90).data, 'image/jpeg');
  addPost(mocks);
  await decodePost();
  expect(lines()[1]).toMatchObject({ s4: 'decode', format: 'jpeg', width: 800, height: 480, rendition: '320x192' });
});

test('menu "S4: decode this post" logs the 16 MP limit of 3.1 as a decode error, before it decodes', async ({ mocks }) => {
  const lines = capture();
  const big = new Uint8Array(PNG_BYTES);
  new DataView(big.buffer).setUint32(16, 4001); // the IHDR width: 4001 x 4001 is over 16 MP
  new DataView(big.buffer).setUint32(20, 4001);
  fetchBytes(big, 'image/png');
  addPost(mocks);
  await decodePost();
  expect(lines()[1]).toMatchObject({ s4: 'decode', error: expect.stringContaining('over 16 megapixels') });
});

test('menu "S4: decode this post" takes the first gallery entry on i.redd.it or preview.redd.it, as its i.redd.it original, when the post URL is not an image', async ({ mocks }) => {
  const lines = capture();
  const fetch = fetchBytes(PNG_BYTES, 'image/png');
  const entry = (url: string) => ({ url, width: 24, height: 16, status: 1 });
  addPost(mocks, {
    url: 'https://www.reddit.com/gallery/g1',
    gallery: [entry('https://external-preview.redd.it/x.png'), entry('https://preview.redd.it/g2.png?auto=webp&s=abc'), entry('https://i.redd.it/g3.png')],
  });
  await decodePost();
  expect(fetch).toHaveBeenCalledExactlyOnceWith('https://i.redd.it/g2.png', expect.anything());
  expect(lines()).toMatchObject([{ s4: 'fetch', url: 'https://i.redd.it/g2.png' }, { s4: 'decode', format: 'png' }]);
});

test('menu "S4: decode this post" logs skipped for a post without a usable image URL, and fetches nothing', async ({ mocks }) => {
  const lines = capture();
  const fetch = vi.spyOn(globalThis, 'fetch');
  addPost(mocks, { url: 'https://example.com/a.jpg', gallery: [{ url: 'https://external-preview.redd.it/a.jpg?s=1', width: 600, height: 400, status: 1 }] });
  const res = await decodePost();
  expect(fetch).not.toHaveBeenCalled();
  expect([res.status, (await res.json()).showToast]).toEqual([200, 'S4: logged the decode of t3_p1']);
  expect(lines()).toEqual([{ s4: 'fetch', at: expect.any(Number), id: 't3_p1', skipped: 'no i.redd.it or preview.redd.it URL' }]);
});

test('menu "S4: decode this post" logs a failed fetch (domain not approved yet) and does not decode', async ({ mocks }) => {
  const lines = capture();
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('domain not allowed'));
  addPost(mocks);
  const res = await decodePost();
  expect(res.status).toBe(200);
  expect(lines()).toEqual([{ s4: 'fetch', at: expect.any(Number), id: 't3_p1', error: 'Error: domain not allowed' }]);
});

test('menu "S4: decode this post" reads at most 20 MiB of a body: it stops, cancels the stream, and logs an error', async ({ mocks }) => {
  const lines = capture();
  const { state, body } = bigBody();
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 200 }));
  addPost(mocks);
  await decodePost();
  expect(lines()).toEqual([{ s4: 'fetch', at: expect.any(Number), id: 't3_p1', error: expect.stringContaining('20 MiB') }]);
  expect(state.cancelled).toBe(true);
  expect(state.pulls).toBeLessThan(25);
});

test('menu "S4: decode this post" logs the status of the fetch, then a decode error for bytes that are no PNG or JPEG', async ({ mocks }) => {
  const lines = capture();
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>denied</html>', { status: 403, headers: { 'content-type': 'text/html' } }));
  addPost(mocks);
  await decodePost();
  expect(lines()).toMatchObject([{ s4: 'fetch', status: 403, contentType: 'text/html' }, { s4: 'decode', error: expect.stringContaining('not a PNG or JPEG') }]);
});

// S8, the canary chain of plan 7.7: one menu item uploads a PNG that the app makes (media.upload) and posts it as an image post, as the app.
const NOW = new Date('2026-11-22T18:30:00.000Z');
const TITLE = '[canary] S8 2026-11-22T18:30:00.000Z';
const MEDIA_URL = 'https://i.redd.it/bogus-for-testing/media-1.png'; // the answer of the media mock of @devvit/test to the first upload
const canaryClick = () => menu(endpointOf('S8: canary post'), { location: 'subreddit', targetId: 't5_testsub' });
/** The title has the time. Only Date is fake, so the async mocks still run. */
const clockAtNow = () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => void vi.useRealTimers());
  vi.setSystemTime(NOW);
};

test('menu "S8: canary post" uploads one generated PNG as a data URL, submits an image post with the uploaded URL as the app, and logs one s8 line', async ({ mocks }) => {
  const lines = capture();
  clockAtNow();
  const submit = vi.spyOn(mocks.reddit.linksAndComments.plugin, 'Submit');
  const res = await canaryClick();
  expect([res.status, await res.json()]).toEqual([200, { showToast: `S8: logged ${TITLE}` }]);
  expect(mocks.media.uploads).toEqual([{ type: 'image', url: expect.stringMatching(/^data:image\/png;base64,/) }]);
  const image = decodePng(Buffer.from(mocks.media.uploads[0]!.url.split(',')[1]!, 'base64')); // a real PNG
  expect([image.width, image.height]).toEqual([640, 360]);
  expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'image', sr: 'testsub', title: TITLE, imageUrls: [MEDIA_URL], runAs: RunAs.APP }), expect.anything());
  expect(lines()).toEqual([{ evt: 's8', at: NOW.getTime(), title: TITLE, upload: { ok: { mediaId: 'media-1', mediaUrl: MEDIA_URL } }, submit: { ok: { id: expect.stringMatching(/^t3_/) } } }]);
});

test('menu "S8: canary post": a submit with no post id (Devvit makes an image post later, and then throws) is logged as an error; the route answers 200', async ({ mocks }) => {
  const lines = capture();
  clockAtNow();
  vi.spyOn(mocks.reddit.linksAndComments.plugin, 'Submit').mockResolvedValue({ json: { errors: [] } } as never);
  expect((await canaryClick()).status).toBe(200);
  expect(lines()).toEqual([{ evt: 's8', at: NOW.getTime(), title: TITLE, upload: { ok: expect.objectContaining({ mediaUrl: MEDIA_URL }) }, submit: { error: expect.stringContaining('asynchronously') } }]);
});

test('menu "S8: canary post": a failed upload is logged, nothing is submitted, and the route answers 200', async ({ mocks }) => {
  const lines = capture();
  clockAtNow();
  const submit = vi.spyOn(mocks.reddit.linksAndComments.plugin, 'Submit');
  vi.spyOn(mocks.media.plugin, 'Upload').mockRejectedValue(new Error('media is off'));
  expect((await canaryClick()).status).toBe(200);
  expect(submit).not.toHaveBeenCalled();
  expect(lines()).toEqual([{ evt: 's8', at: NOW.getTime(), title: TITLE, upload: { error: 'Error: media is off' }, submit: { skipped: 'the upload failed' } }]);
});

// The workflow cannot run here: it reads the log with the token of the owner. So the tests read the file, and run its check step (plain
// bash) on the lines of the app. BUILD lists the file as an input of test_spikes.
const workflowFile = fileURLToPath(new URL('../../.github/workflows/s8-canary.yml', import.meta.url));
const yaml = createRequire(import.meta.url)('js-yaml') as { safeLoad(text: string): any }; // js-yaml 3 has no types (see tools/legacy_settings.ts)
type Step = { name?: string; env?: Record<string, string>; run?: string };
const workflowSteps = () => yaml.safeLoad(readFileSync(workflowFile, 'utf8')).jobs.canary.steps as Step[];
const stepNamed = (name: string) => workflowSteps().find((step) => step.name === name)!;

test('S8 workflow: started by hand only; the secret goes to the one step that logs in; the log reader ends after 120 s', () => {
  const text = readFileSync(workflowFile, 'utf8');
  const doc = yaml.safeLoad(text);
  expect(Object.keys(doc.on)).toEqual(['workflow_dispatch']); // no push, no pull_request, no schedule
  expect(doc.permissions).toEqual({ contents: 'read' });
  expect([doc.env, doc.jobs.canary.env]).toEqual([undefined, undefined]); // no step gets the token from a wider scope
  const read = stepNamed('Read the app log');
  expect(read.env).toEqual({ DEVVIT_AUTH_TOKEN: '${{ secrets.DEVVIT_AUTH_TOKEN }}' });
  expect(workflowSteps().filter((step) => step.env)).toEqual([read]);
  expect(text.match(/secrets\./g)).toHaveLength(1);
  expect(text).not.toContain('upload-artifact'); // the log has the names of real Reddit users: no step keeps it as an artifact
  expect(read.run).toMatch(/timeout 120 \S*devvit" logs r\/LZ58840 animewallpaperbotv3 .*--json .*\[ \$\? -eq 124 \]/); // exit code 124 = the timeout; any other code fails the step
});

test('S8 workflow: its checks pass on the lines that the app writes for the canary chain, and each check fails when its line is missing', async ({ mocks }) => {
  const lines = capture({ starts: true });
  clockAtNow();
  await canaryClick();
  // Reddit makes the post (an image, so it has a gallery) and sends the trigger. The author is the app.
  addPost(mocks, { id: 't3_canary', title: TITLE, author: context.appName, gallery: [{ url: 'https://i.redd.it/canary1.png', width: 640, height: 360, status: 1 }] });
  await trigger('onPostSubmit', { type: 'PostSubmit', post: { id: 't3_canary', title: TITLE }, author: { name: context.appName } });
  const all = lines();
  // devvit logs --json writes a console.log line as JSON with the record as a string in "message" (see extract.test.ts).
  const run = (records: Line[]) => {
    writeFileSync(join(work, 's8.jsonl'), records.map((record) => JSON.stringify({ severity: 1, message: JSON.stringify(record) })).join('\n'));
    return spawnSync('bash', ['-e', '-c', stepNamed('Check the canary lines').run!], { env: { PATH: process.env.PATH, RUNNER_TEMP: work }, encoding: 'utf8' });
  };
  const check = (records: Line[]) => {
    const { status, stdout } = run(records);
    return [status, stdout.match(/FAIL \(\d\)/)?.[0] ?? 'no FAIL'];
  };
  const otherPost = (record: Line) => (record.s3 ? { ...record, body: { ...record.body, post: { ...record.body.post, title: 'S2-01 png 1920x1080 single' } } } : record);
  expect(check(all)).toEqual([0, 'no FAIL']);
  expect(check(all.filter((record) => record.evt !== 's8'))).toEqual([1, 'FAIL (4)']);
  expect(check(all.filter((record) => record.s3 !== 'onPostSubmit'))).toEqual([1, 'FAIL (3)']);
  expect(check(all.map(otherPost))).toEqual([1, 'FAIL (3)']); // the trigger of another post does not count
  expect(check(all.map((record) => (record.s2 ? { ...record, gallery: [] } : record)))).toEqual([1, 'FAIL (2)']);
  // The log has the names of real Reddit users, in the lines that the checks read. The output of the step shows the s8 line and nothing else of it.
  const NAME = 'some_real_user';
  const named = (record: Line) => (record.s3 ? { ...record, body: { ...record.body, author: { name: NAME } } } : record.s2 ? { ...record, authorName: NAME } : record);
  expect(JSON.stringify(all.map(named)).split(NAME).length - 1).toBeGreaterThanOrEqual(2); // the post line and the trigger line have the name
  expect(check(all.map(named))).toEqual([0, 'no FAIL']);
  expect(run(all.map(named)).stdout).not.toContain(NAME);
});
