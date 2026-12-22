// Spikes S2, S3 and S4 of the AWB3 plan (section 2), S5, S6 (the fetch probe and the scan of 50 posts), and S8. This app only writes JSON lines to its log (read
// them with `devvit logs`, see ../README.md). Each line has the key s2, s3, s4, s6 or evt (S8). The script extract.mjs reads the s2 to s6 lines.
// Only the menu items "S3: app comments and removes this post" and "S8: canary post" change the subreddit.
import { context, media, reddit, redis, settings, type Post } from '@devvit/web/server';
import { decode as decodePng, encode as encodePng } from 'fast-png';
import { decode as decodeJpeg } from 'jpeg-js';
import type { MenuItemRequest, T3, UiResponse } from '@devvit/web/shared';
import { Hono, type Context } from 'hono';
import { decodeGray } from '../../../src/core/image/decode';
import { rendition } from '../../../src/core/image/features';

export const app = new Hono();

// An undefined value must not vanish from the line: for the S2 question, undefined differs from an empty string.
const log = (record: object) => console.log(JSON.stringify(record, (_key, value) => (value === undefined ? '[undefined]' : value)));
const attempt = async <T>(fn: () => Promise<T> | T): Promise<{ ok: T } | { error: string }> => {
  try {
    return { ok: await fn() };
  } catch (error) {
    const cause = (error as Error)?.cause; // fetch failed: the reason (a redirect, DNS) is only in the cause
    return { error: cause ? `${error}; cause ${cause}` : String(error) };
  }
};
// An allow-list: a header that is not named here is not logged. The names come from the Header enum of @devvit/shared-types, without
// devvit-context (a signed JWT), devvit-post-data (developer data of a custom post), traceparent and tracestate.
const LOGGED_HEADERS = new Set([
  'devvit-accept-language', 'devvit-accept-timezone', 'devvit-actor', 'devvit-app', 'devvit-app-user', 'devvit-canary', 'devvit-comment', 'devvit-debug',
  'devvit-featured-games', 'devvit-gql-host', 'devvit-installation', 'devvit-mod-permissions', 'devvit-post', 'devvit-post-author', 'devvit-remote-hostname',
  'devvit-stream-id', 'devvit-subreddit', 'devvit-subreddit-name', 'devvit-user', 'devvit-user-agent', 'devvit-user-name', 'devvit-user-snoovatar-url', 'devvit-version',
]);
const headersOf = (c: Context) => Object.fromEntries(Object.entries(c.req.header()).filter(([name]) => LOGGED_HEADERS.has(name)));
// The shape of a setting value, never the value: a setting can be a secret. A select setting shows as an array, as in array[1] of string.
const kind = (value: unknown): string =>
  Array.isArray(value) ? `array[${value.length}]${value.length ? ` of ${[...new Set(value.map(kind))].join('|')}` : ''}` : value === null ? 'null' : typeof value;
const typed = (value: unknown) => (value instanceof Date ? { type: 'Date', value: value.toISOString(), ms: value.getTime() } : { type: typeof value, value });

// The URL rule of plan 5.2 (IMAGE_URL in src/core/post.ts): png, jpg and jpeg on the two Reddit image hosts, without the query.
// shortcut: a copy, so that this spike builds without the main app; copy the rule again if src/core/post.ts changes it.
const normalize = (url: string) => {
  const file = /^https?:\/\/(?:i|preview)\.redd\.it\/(\w+\.(?:png|jpg|jpeg))(?:\?.*)?$/.exec(url)?.[1];
  return file ? `https://i.redd.it/${file}` : null;
};
const FETCH_HOST = /^https:\/\/(?:i|preview)\.redd\.it\//;
const MAX_BODY = 20 * 1024 * 1024; // the probe reads at most 20 MiB of a body

const describe = (p: Post) => ({
  id: p.id, title: p.title, url: p.url, permalink: p.permalink, createdAt: typed(p.createdAt), removed: p.removed, spam: p.spam, approved: p.approved,
  removedBy: p.removedBy, removedByCategory: p.removedByCategory, crosspostParentId: p.crosspostParentId,
  gallery: p.gallery.map((entry) => ({ ...entry, normalized: normalize(entry.url) })), thumbnail: p.thumbnail, flair: p.flair, authorName: p.authorName, authorId: p.authorId,
});

/** S6: one fetch of the smallest image URL on a host of the domain request. */
async function probeFetch(id: string, urls: { from: string; url: string; width: number; height: number }[]) {
  const smallest = urls.filter(({ url }) => FETCH_HOST.test(url)).sort((a, b) => a.width * a.height - b.width * b.height)[0];
  if (!smallest) return log({ s6: 'fetch', at: Date.now(), id, skipped: 'no i.redd.it or preview.redd.it URL' });
  const result = await attempt(async () => {
    const res = await fetch(smallest.url, { headers: { Accept: 'image/jpeg' }, redirect: 'error', signal: AbortSignal.timeout(10_000) }); // a hang gives an error line
    const answer = { status: res.status, contentType: res.headers.get('content-type'), contentLength: res.headers.get('content-length') };
    if (Number(answer.contentLength) > MAX_BODY) {
      await res.body?.cancel();
      return { ...answer, skipped: 'content-length is over 20 MiB' };
    }
    let bytes = 0;
    let head = Buffer.alloc(0);
    let truncated = false;
    for await (const chunk of res.body ?? []) { // the body is a stream: stop at the cap, and the loop cancels the rest
      head = Buffer.concat([head, chunk.subarray(0, 16)]).subarray(0, 16);
      bytes += chunk.byteLength;
      if (bytes > MAX_BODY) {
        truncated = true;
        break;
      }
    }
    return { ...answer, bytes, ...(truncated ? { truncated } : {}), first16: head.toString('hex') };
  });
  log({ s6: 'fetch', at: Date.now(), id, ...smallest, ...result });
}

/** S2: the post as the API shows it now, with the parent of a crosspost, the enriched thumbnail, and (S6) the fetch of the smallest image. */
async function dumpPost(id: T3, via: string) {
  const at = Date.now();
  try {
    const post = await reddit.getPostById(id);
    const enriched = await attempt(() => post.getEnrichedThumbnail());
    const parentId = post.crosspostParentId;
    const parent = parentId ? await attempt(async () => describe(await reddit.getPostById(parentId))) : undefined;
    log({ s2: 'post', via, at, ...describe(post), enriched, parent });
    if (await settings.get('fetchProbe')) {
      await probeFetch(id, [
        ...post.gallery.map(({ url, width, height }) => ({ from: 'gallery', url, width, height })),
        ...(post.thumbnail ? [{ from: 'thumbnail', ...post.thumbnail }] : []),
        ...('ok' in enriched && enriched.ok ? [{ from: 'enriched', ...enriched.ok.image }] : []),
      ]);
    }
  } catch (error) {
    log({ s2: 'post', via, at, id, error: String(error) });
  }
}

// S3: every trigger writes the whole request. The name of the trigger is the last part of the path (devvit.json).
app.post('/internal/triggers/:name', async (c) => {
  const name = c.req.param('name');
  const body = await c.req.json().catch(() => null);
  log({ s3: name, at: Date.now(), headers: headersOf(c), body });
  // The comment trigger has a post too, but the lookup is for the post triggers only. getPostById also takes an id without the t3_ prefix.
  const id = name === 'onCommentCreate' ? undefined : (body?.post?.id ?? body?.postId ?? body?.targetPost?.id);
  if (id) await dumpPost(id, body.action ? `${name}:${body.action}` : name);
  return c.json({});
});

// The first line of each menu request: if a request writes nothing else, it shows whether the request reached the app (S4).
const menu = (path: string, handler: (request: MenuItemRequest, c: Context) => Promise<string>) =>
  app.post(path, async (c) => {
    log({ menu: path, at: Date.now(), start: true, rssMb: rssMb() });
    return c.json<UiResponse>({ showToast: await handler(await c.req.json<MenuItemRequest>(), c) });
  });

menu('/internal/menu/dump-post', async ({ targetId }) => {
  await dumpPost(targetId as T3, 'menu');
  return `S2: logged ${targetId}`;
});

// 2026-12-08: posts of another subreddit (the menu of a post works only where this build is installed). The ids come from a setting, so that no real id is in the code.
menu('/internal/menu/dump-listed', async () => {
  const ids = (await settings.get<string>('dumpIds'))?.match(/t3_\w+/g) ?? [];
  for (const id of ids) await dumpPost(id as T3, 'listed');
  return `S2: ${ids.length} posts read; see the log`;
});

// S2 (h): does the app see filtered and removed posts in /new and in the mod queue?
menu('/internal/menu/dump-listings', async () => {
  const subreddit = context.subredditName;
  const row = (p: Post) => ({ id: p.id, removed: p.removed, spam: p.spam, removedByCategory: p.removedByCategory });
  log({
    s2: 'listings', at: Date.now(), subreddit,
    new: await attempt(async () => (await reddit.getNewPosts({ subredditName: subreddit, limit: 25 }).all()).map(row)),
    modQueue: await attempt(async () => (await reddit.getModQueue({ subreddit, type: 'post', limit: 25 }).all()).map(row)),
  });
  return 'S2: logged the listings';
});

// S3: the guesses of the plan that no trigger shows. Redis key: a new one for each click, so that the first set is not held by the last click.
menu('/internal/menu/probe-platform', async (request, c) => {
  const key = `spike:nx:${Date.now()}`;
  const expiration = new Date(Date.now() + 60_000);
  log({
    s3: 'probe', at: Date.now(), headers: headersOf(c), body: request,
    context: {
      appSlug: context.appSlug, appVersion: context.appVersion, subredditId: context.subredditId, subredditName: context.subredditName, userId: context.userId, username: context.username,
    },
    redisNx: [await attempt(() => redis.set(key, '1', { nx: true, expiration })), await attempt(() => redis.set(key, '2', { nx: true, expiration }))],
    settings: await attempt(async () => Object.fromEntries(Object.entries(await settings.getAll()).map(([key, value]) => [key, kind(value)]))),
    appUser: await attempt(async () => {
      const user = await reddit.getAppUser();
      return { id: user?.id, username: user?.username };
    }),
  });
  return 'S3: logged the probe';
});

// S3: the app account writes a comment (its own onCommentCreate) and removes the post (onPostDelete and onModAction of the app).
menu('/internal/menu/app-acts', async ({ targetId }) => {
  const id = targetId as T3;
  const comment = await reddit.submitComment({ id, text: 'S3 probe: the app account wrote this comment.' });
  await reddit.remove(id, false);
  log({ s3: 'app-acts', at: Date.now(), postId: id, commentId: comment.id });
  await dumpPost(id, 'menu:app-acts');
  return 'S3: the app commented and removed this post';
});

// S4: platform limits. Each step writes its own line, so a timeout still leaves the steps before it in the log.
const timed = async <T>(fn: () => Promise<T> | T) => {
  const start = performance.now();
  const result = await attempt(fn);
  return { ms: Math.round(performance.now() - start), ...('error' in result ? result : {}) };
};
const rssMb = () => Math.round(process.memoryUsage().rss / 2 ** 20);
const S4_HASHES = 35; // plan S4: 35 hGetAll of 600 KB (50 fields of 12 KB) and 50 get of 12 KB
const S4_STRINGS = 50;
// Pseudo-random text, different for each seed: a layer that compresses would make repeated text look faster than real data.
const chunk12k = (seed: number) => {
  let state = seed + 1;
  return Array.from({ length: 12 * 1024 }, () => ((state = (Math.imul(state, 1103515245) + 12345) >>> 0) % 36).toString(36)).join('');
};

export async function probeRedis() {
  const hashKeys = Array.from({ length: S4_HASHES }, (_, i) => `spike:s4:h${i}`);
  const stringKeys = Array.from({ length: S4_STRINGS }, (_, i) => `spike:s4:s${i}`);
  const write = await timed(async () => {
    for (const [i, key] of hashKeys.entries()) {
      await redis.hSet(key, Object.fromEntries(Array.from({ length: 50 }, (_, f) => [`f${f}`, chunk12k(i * 50 + f)])));
      await redis.expire(key, 600);
    }
    for (const [i, key] of stringKeys.entries()) await redis.set(key, chunk12k(10_000 + i), { expiration: new Date(Date.now() + 600_000) });
  });
  log({ s4: 'redis-write', at: Date.now(), ...write });
  const steps: [string, () => Promise<unknown>][] = [
    ['hGetAllSequential', async () => { for (const key of hashKeys) await redis.hGetAll(key); }],
    ['hGetAllParallel', () => Promise.all(hashKeys.map((key) => redis.hGetAll(key)))],
    ['getSequential', async () => { for (const key of stringKeys) await redis.get(key); }],
    ['getParallel', () => Promise.all(stringKeys.map((key) => redis.get(key)))],
    ['mGet', () => redis.mGet(stringKeys)],
  ];
  for (const [step, fn] of steps) log({ s4: 'redis', at: Date.now(), step, ...(await timed(fn)) });
}

/** S4: the fetch and the decode of the image of one post. Each step writes its own line, and the app waits between the two. */
async function probeDecode(id: T3) {
  let step = 'fetch'; // the step that an error comes from
  try {
    const post = await reddit.getPostById(id);
    const url = normalize(post.url) ?? post.gallery.map((entry) => normalize(entry.url)).find(Boolean);
    if (!url) return log({ s4: 'fetch', at: Date.now(), id, skipped: 'no i.redd.it or preview.redd.it URL' });
    const fetchStart = performance.now();
    const res = await fetch(url, { headers: { Accept: 'image/jpeg' }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of res.body ?? []) { // a throw in the loop cancels the rest of the stream
      bytes += chunk.byteLength;
      if (bytes > MAX_BODY) throw new Error('the body is over 20 MiB');
      chunks.push(chunk);
    }
    log({ s4: 'fetch', at: Date.now(), id, url, status: res.status, contentType: res.headers.get('content-type'), bytes, ms: Math.round(performance.now() - fetchStart) });
    // Devvit sends the log lines in the background. The decode blocks the event loop, and a request that is killed then loses the lines
    // that were not sent. This wait lets the start line and the fetch line go out first.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    step = 'decode';
    const body = Buffer.concat(chunks);
    const magic = body.toString('hex', 0, 4);
    const png = magic === '89504e47';
    if (!png && !magic.startsWith('ffd8')) throw new Error(`not a PNG or JPEG (first bytes ${magic})`);
    const rssMbBefore = rssMb();
    const decodeStart = performance.now();
    const image = decodeGray(body); // the decode of 3.1 (16 MP limit), then its 320 px copy
    const small = rendition(image);
    log({
      s4: 'decode', at: Date.now(), id, format: png ? 'png' : 'jpeg', width: image.width, height: image.height, rendition: `${small.width}x${small.height}`,
      ms: Math.round(performance.now() - decodeStart), rssMbBefore, rssMbAfter: rssMb(),
    });
  } catch (error) {
    log({ s4: step, at: Date.now(), id, error: String(error) });
  }
}

const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]); // the smallest valid module

// Two items, so that each request stays well under the 30 s limit (the first build did all in one and logged nothing).
menu('/internal/menu/probe-limits', async () => {
  log({ s4: 'wasm', at: Date.now(), ...(await timed(() => WebAssembly.instantiate(EMPTY_WASM))) });
  await probeRedis();
  return 'S4: logged WebAssembly and Redis';
});

menu('/internal/menu/probe-decode', async ({ targetId }) => {
  await probeDecode(targetId as T3);
  return `S4: logged the decode of ${targetId}`;
});

// S8: the canary chain of plan 7.7 in one click. The app makes the image (all rows alike, so the PNG has about 5 KB): no fetch is needed.
// Devvit makes an image post later, so submitPost can throw "is being created asynchronously" although the post comes. The error is a
// result, not a failure. The trigger lines (s3, s2) of the new post show the rest: that the trigger came, and the gallery.
const canaryImage = () => {
  const [width, height] = [640, 360];
  const data = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    const red = (255 * (i % width)) / width;
    data.set([red, 255 - red, 128], i * 3);
  }
  return `data:image/png;base64,${Buffer.from(encodePng({ width, height, data, channels: 3 })).toString('base64')}`;
};

menu('/internal/menu/s8-canary', async () => {
  const title = `[canary] S8 ${new Date().toISOString()}`;
  const upload = await attempt(() => media.upload({ url: canaryImage(), type: 'image' }));
  const submit =
    'ok' in upload
      ? await attempt(async () => ({ id: (await reddit.submitPost({ subredditName: context.subredditName, title, kind: 'image', imageUrls: [upload.ok.mediaUrl] })).id }))
      : { skipped: 'the upload failed' };
  log({ evt: 's8', at: Date.now(), title, upload, submit });
  return `S8: logged ${title}`;
});

// S6 scan (plan section 10, week 6): the renditions of the last 50 image posts of r/Animewallpaper. One line per post, then a summary.
// Pass rule of S6: the enriched thumbnail is a JPEG or PNG of 320 to 1080 px (decoded width) for > 95% of 50 posts.
const SCAN_SUBREDDIT = 'Animewallpaper';
const SCAN_POSTS = 50;
const formatOf = (head: Buffer) => {
  const hex = head.toString('hex', 0, 4);
  if (hex === '89504e47') return 'png';
  if (hex.startsWith('ffd8')) return 'jpeg';
  if (hex === '52494646' && head.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return hex.startsWith('47494638') ? 'gif' : hex;
};
const fetchImage = async (url: string) => {
  if (!FETCH_HOST.test(url)) throw new Error('host not allowed');
  return fetch(url, { headers: { Accept: 'image/jpeg' }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
};
const SCAN_MAX_BODY = 4 * 1024 * 1024; // up to 20 fetches run at once; a 1080 px thumbnail is far smaller
const MAX_DECODE_MP = 16; // as 3.1 (plan 5.4); S4: an 8K decode ended the request on Devvit

/** The whole body (≤ 4 MiB): type, bytes and the decoded size. */
async function scanRendition(url: string) {
  const start = performance.now();
  const res = await fetchImage(url);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of res.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > SCAN_MAX_BODY) throw new Error('the body is over 4 MiB');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  const format = formatOf(body);
  const answer = { status: res.status, contentType: res.headers.get('content-type'), bytes, ms: Math.round(performance.now() - start), format };
  if (format !== 'png' && format !== 'jpeg') return answer;
  if (format === 'png' && body.length >= 24 && body.readUInt32BE(16) * body.readUInt32BE(20) > MAX_DECODE_MP * 1e6) { // the IHDR size; fast-png has no limit
    return { ...answer, header: `${body.readUInt32BE(16)}x${body.readUInt32BE(20)}`, skipped: `over ${MAX_DECODE_MP} MP: not decoded` };
  }
  try {
    const image = format === 'png' ? decodePng(body) : decodeJpeg(body, { useTArray: true, maxResolutionInMP: MAX_DECODE_MP, maxMemoryUsageInMB: 512 });
    return { ...answer, decoded: `${image.width}x${image.height}` };
  } catch (error) {
    return { ...answer, error: `decode: ${error}` };
  }
}

/** Only the head of the body (the type), then the rest is cancelled: a gallery URL can be the 8K original. */
async function scanHead(url: string) {
  const start = performance.now();
  const res = await fetchImage(url);
  const reader = res.body?.getReader();
  const first = reader ? await reader.read() : undefined;
  await reader?.cancel();
  const head = Buffer.from((first?.value ?? new Uint8Array()).subarray(0, 16));
  // ms: if it grows with content-length, Devvit's fetch buffers the whole body (then the cancel saves nothing)
  return { status: res.status, contentType: res.headers.get('content-type'), contentLength: res.headers.get('content-length'), ms: Math.round(performance.now() - start), format: formatOf(head) };
}

async function scanEnriched(post: Post) {
  const thumbnail = await attempt(() => post.getEnrichedThumbnail());
  const image = 'ok' in thumbnail ? thumbnail.ok?.image : undefined;
  return 'error' in thumbnail ? thumbnail
    : !image ? { skipped: 'no enriched thumbnail' }
    : !FETCH_HOST.test(image.url) ? { ...image, skipped: 'not on i.redd.it or preview.redd.it' }
    : { ...image, ...(await attempt(() => scanRendition(image.url))) };
}

async function scanPost(post: Post) {
  const entry = post.gallery[0];
  const [enriched, gallery] = await Promise.all([
    scanEnriched(post),
    entry ? attempt(() => scanHead(entry.url)).then((result) => ({ url: entry.url, width: entry.width, height: entry.height, status: entry.status, ...result })) : { skipped: 'no gallery entry' },
  ]);
  const ageMin = post.createdAt instanceof Date ? Math.round((Date.now() - post.createdAt.getTime()) / 60_000) : undefined; // a new post can have no images yet
  const width = Number('ok' in enriched && 'decoded' in enriched.ok ? enriched.ok.decoded.split('x')[0] : 0);
  const usable = width >= 320 && width <= 1080;
  log({ s6: 'scan', at: Date.now(), id: post.id, ageMin, enriched, gallery, usable });
  return usable;
}

menu('/internal/menu/s6-scan', async () => {
  const started = Date.now();
  const listed = await attempt(() => reddit.getNewPosts({ subredditName: SCAN_SUBREDDIT, limit: 100 }).all());
  if ('error' in listed) {
    log({ s6: 'scan-summary', at: Date.now(), subreddit: SCAN_SUBREDDIT, error: listed.error });
    return `S6: the listing failed: ${listed.error}`;
  }
  const posts = listed.ok.filter((post) => normalize(post.url) || post.gallery.length).slice(0, SCAN_POSTS);
  const results: boolean[] = [];
  let stopped = false;
  for (let i = 0; i < posts.length; i += 10) { // 10 at a time; no new group after 15 s (a group can take 10 s more), because Devvit ends the request at 30 s
    if (Date.now() - started > 15_000) {
      stopped = true;
      break;
    }
    results.push(...(await Promise.all(posts.slice(i, i + 10).map(scanPost))));
  }
  const usable = results.filter(Boolean).length;
  const pass = !stopped && posts.length >= SCAN_POSTS && usable > 0.95 * posts.length;
  log({
    s6: 'scan-summary', at: Date.now(), subreddit: SCAN_SUBREDDIT, listed: listed.ok.length, posts: posts.length, scanned: results.length, usable, share: posts.length ? usable / posts.length : 0,
    ...(stopped ? { stopped } : {}), pass, ms: Date.now() - started, rssMb: rssMb(),
  });
  return `S6: ${usable} of ${posts.length} posts have a 320–1080 px JPEG or PNG (pass ${pass}${stopped ? `; stopped after ${results.length} posts` : ''})`;
});

app.onError((error, c) => {
  console.error(`route error; ${error.stack}`);
  return c.json({ error: error.message }, 500);
});
