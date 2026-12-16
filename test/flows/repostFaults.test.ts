// Plan 5.3 (`fetchErrors`), 5.4 `rp:` step 2 and AC15: what a failing image host or a bad image does to the repost check. A fetch error waits 60
// seconds and counts; three of them end the check (`repost-skipped`) and, on three posts in an hour, alert the mods. An image that cannot be
// used (WebP, too large, another shape, not decodable) is skipped with an audit entry and is not tried again. The quick rules do not wait for any of it.
import { reddit, redis } from '@devvit/web/server';
import { expect, vi } from 'vitest';
import { fixture } from '../image/helpers';
import { T0 } from '../sim/clock';
import { deferred, HOUR, killAt, MINUTE, recordOf, test } from './helpers';
import { hashOf, indexKeys, originalOnly, queued, REPORT, repostComment, repostSim, VALLEY, VALLEY_AGAIN } from './repostSupport';

const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => undefined); // a fetch error is logged as an error

for (const fault of ['notFound', 'timeout', 'badLength'] as const) {
  test(`${fault}: the fetch is tried 3 times, 60 seconds apart; then the post gets no repost check, and the audit and the item say so`, async (fx) => {
    quiet();
    const { sim, cdn } = repostSim(fx);
    const post = await sim.submit({ images: [VALLEY] });
    originalOnly(sim, post);
    cdn.fail(post.gallery[0]!.url, fault);
    await sim.advance('1m');
    expect(await recordOf(sim, post.id)).toMatchObject({ status: 'done', repost: { next: 0 }, items: { rp: { fetchErrors: 1 } } });
    expect(await redis.zScore('due', `rp:${post.id}`)).toBe(T0 + 2 * MINUTE); // the wait is 60 seconds
    await sim.advance('1m');
    expect(await recordOf(sim, post.id)).toMatchObject({ items: { rp: { fetchErrors: 2 } } });
    expect(await redis.zScore('due', `rp:${post.id}`)).toBe(T0 + 3 * MINUTE);
    await sim.advance('1m');
    expect(await recordOf(sim, post.id)).toMatchObject({ repost: { status: 'repost-skipped', next: 0 }, items: { rp: { fetchErrors: 3, open: false } } });
    expect(await queued()).toEqual([]);
    expect(cdn.requests).toHaveLength(3);
    expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: post.id, kind: 'rp', evt: 'repost-skipped', mode: 'enforce' }));
    expect(await indexKeys(sim)).toEqual([]);
  });
}

test('a restarted item starts with no fetch error: the count of the first run does not carry over', async (fx) => {
  const { sim, cdn } = repostSim(fx, { flairRules: 'Free: skip\nDesktop: horizontal' });
  const post = await sim.submit({ images: [VALLEY], flair: 'Free' });
  cdn.fail(post.gallery[0]!.url, 'notFound');
  await sim.advance('1m'); // the first run: fetch error 1
  expect((await recordOf(sim, post.id))?.items.rp).toMatchObject({ fetchErrors: 1 });
  await sim.setFlair(post.id, 'Desktop'); // the post is checked now: the item starts again
  await sim.advance('1m');
  expect((await recordOf(sim, post.id))?.items.rp).toMatchObject({ fetchErrors: 1 }); // not 2
});

test('a fetch that fails once and then works goes on: the image is stored, and the item keeps its one fetch error', async (fx) => {
  quiet();
  const { sim, cdn } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  cdn.fail(post.gallery[0]!.url, 'timeout');
  await sim.advance('1m');
  cdn.serve(post.gallery[0]!.url, VALLEY.bytes);
  await sim.advance('1m');
  expect(Object.keys(await hashOf(sim))).toEqual([`${post.id}:1`]);
  expect(await recordOf(sim, post.id)).toMatchObject({ repost: { status: 'done', next: 1 }, items: { rp: { fetchErrors: 1 } } });
});

test('AC15: while the image host fails, a post that fails a quick rule is removed at the first tick, and 3 posts with no repost check alert the mods once', async (fx) => {
  quiet();
  const { sim, cdn } = repostSim(fx, { resolutionBad: true, minHorizontal: '600x300' });
  const posts = [];
  for (let i = 0; i < 3; i++) {
    const post = await sim.submit({ images: [VALLEY] });
    cdn.fail(post.gallery[0]!.url, 'notFound');
    posts.push(post);
  }
  const small = await sim.submit({ images: [{ width: 500, height: 300 }] });
  await sim.advance('1m');
  expect(sim.actions(small.id).map(({ type }) => type)).toEqual(['comment', 'distinguish', 'lock', 'remove']);
  await sim.advance('8m');
  for (const post of posts) expect((await recordOf(sim, post.id))?.repost?.status).toBe('repost-skipped');
  expect(sim.modmail()).toEqual([]); // the health job has not run yet
  await sim.runJob('health');
  expect(sim.modmail()).toEqual([expect.objectContaining({ subject: expect.stringContaining('repost-fetch'), bodyMarkdown: expect.stringContaining('3 posts') })]);
  await sim.runJob('health');
  expect(sim.modmail()).toHaveLength(1); // once in 6 hours
});

test('repost-fetch: two posts are not enough, and a post that was skipped more than an hour ago does not count', async (fx) => {
  quiet();
  const { sim, cdn } = repostSim(fx);
  const post = async () => {
    const made = await sim.submit({ images: [VALLEY] });
    cdn.fail(made.gallery[0]!.url, 'notFound');
    return made;
  };
  await post();
  await post();
  await sim.advance('5m', { only: ['tick'] });
  await sim.runJob('health');
  expect(sim.modmail().filter(({ subject }) => subject.includes('repost-fetch'))).toEqual([]);
  await sim.advance(`${HOUR / MINUTE}m`, { only: [] });
  await post();
  await sim.advance('5m', { only: ['tick'] });
  await sim.runJob('health'); // 3 posts were skipped, but 2 of them more than an hour ago
  expect(sim.modmail().filter(({ subject }) => subject.includes('repost-fetch'))).toEqual([]);
});

test('audit-mismatch: the removal of a repost has its audit entry, so the mod log and the audit agree', async (fx) => {
  const { sim } = repostSim(fx, { repostReportOnly: false });
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('2m');
  expect(sim.actions(again.id).map(({ type }) => type)).toContain('remove');
  await sim.advance('11m', { only: ['tick'] }); // the removal is now over 10 minutes old: the health job counts it
  await sim.runJob('health');
  expect(sim.modmail()).toEqual([]);
});

test('repost-fetch: no alert while the repost check is off', async (fx) => {
  const { sim, cdn, inst } = repostSim(fx);
  for (let i = 0; i < 3; i++) {
    const post = await sim.submit({ images: [VALLEY] });
    cdn.fail(post.gallery[0]!.url, 'notFound');
  }
  await sim.advance('8m');
  inst.set({ repostMode: 'off' });
  await sim.runJob('health');
  expect(sim.modmail().filter(({ subject }) => subject.includes('repost-fetch'))).toEqual([]);
  inst.set({ repostMode: 'enforce' });
  await sim.runJob('health');
  expect(sim.modmail().filter(({ subject }) => subject.includes('repost-fetch'))).toHaveLength(1);
});

// ---- images that cannot be used

test('a WebP image is skipped with an audit entry and no retry; the other images of the post are stored', async (fx) => {
  const { sim, cdn } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY, VALLEY_AGAIN] });
  cdn.fail(post.gallery[0]!.url, 'webp');
  await sim.advance('2m');
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: post.id, kind: 'rp', evt: 'repost-image-skipped', mode: 'enforce', reason: 'webp, image #1' }));
  expect(Object.keys(await hashOf(sim))).toEqual([`${post.id}:2`]);
  expect(await recordOf(sim, post.id)).toMatchObject({ repost: { status: 'done', next: 2 }, items: { rp: { leases: 2 } } });
  expect((await recordOf(sim, post.id))?.items.rp?.fetchErrors).toBeUndefined();
});

test('an image over 16 megapixels is skipped from its header', async (fx) => {
  const { sim, cdn } = repostSim(fx);
  const post = await sim.submit({ images: [{ width: 1000, height: 1000, bytes: VALLEY.bytes }] }); // the header that the host serves says 20000x20000: also 1:1
  originalOnly(sim, post);
  cdn.fail(post.gallery[0]!.url, 'huge');
  await sim.advance('2m');
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: post.id, kind: 'rp', evt: 'repost-image-skipped', reason: 'too-large, image #1' }));
  expect(cdn.requests).toHaveLength(1); // no retry
  expect(await indexKeys(sim)).toEqual([]);
});

test('an image that declares more than 20 MiB is skipped before its body is read, and the connection is let go', async (fx) => {
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  originalOnly(sim, post);
  let pulls = 0;
  let cancelled = false;
  // highWaterMark 0: the stream reads nothing until a reader asks for a chunk.
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls += 1;
        controller.enqueue(VALLEY.bytes);
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => new Response(body, { status: 200, headers: { 'content-length': String(21 * 1024 * 1024) } }));
  await sim.advance('2m');
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: post.id, kind: 'rp', evt: 'repost-image-skipped', reason: 'too-large, image #1' }));
  expect([pulls, cancelled]).toEqual([0, true]);
});

test('an image of another shape than the post says is skipped; so is an image that cannot be decoded', async (fx) => {
  const { sim } = repostSim(fx);
  const shape = await sim.submit({ images: [{ width: 640, height: 360, bytes: fixture('t3-phone.jpg') }] }); // 295x640 served for 640x360
  const broken = await sim.submit({ images: [{ width: 640, height: 360, bytes: VALLEY.bytes.slice(0, 3000) }] });
  await sim.advance('3m');
  const skipped = (await sim.audit()).filter((entry) => (entry as { evt: string }).evt === 'repost-image-skipped');
  expect(skipped).toEqual([
    expect.objectContaining({ postId: shape.id, reason: 'unsupported, image #1' }),
    expect.objectContaining({ postId: broken.id, reason: 'unsupported, image #1' }),
  ]);
  expect(await indexKeys(sim)).toEqual([]);
});

// ---- kills

test('3 kills in the image fetch stop the repost check: status error, an audit entry and one alert; the quick rules were done', async (fx) => {
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  for (let attempt = 0; attempt < 3; attempt++) {
    const killed = killAt(globalThis, 'fetch');
    void sim.runJob('tick');
    await killed;
    await sim.advance('2m', { only: [] }); // the lock and the lease run out
  }
  await sim.runJob('tick');
  expect(await recordOf(sim, post.id)).toMatchObject({ status: 'done', repost: { status: 'error' }, items: { new: { leases: 1 }, rp: { kills: 3 } } });
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: post.id, kind: 'rp', evt: 'error', reason: 'killed' }));
  expect(sim.modmail()).toEqual([expect.objectContaining({ subject: expect.stringContaining('errors') })]);
});

// A kill in the distinguish call of a report, with the same helpers as removal.test.ts for the removal.
const types = (calls: { type: string }[]) => calls.map(({ type }) => type);
type Reply = Awaited<ReturnType<typeof reddit.submitComment>>;

/** A report that comes to its comment: the first post is stored, the second is a repost of it, and the next tick starts the report. */
async function reportToStart(fx: Parameters<typeof repostSim>[0]) {
  const { sim } = repostSim(fx);
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  return { sim, first, again };
}

test('a kill in the distinguish call of a report: the retry goes on with the same comment, and the report comes once', async (fx) => {
  const { sim, first, again } = await reportToStart(fx);
  const dying = deferred();
  const submit = reddit.submitComment.bind(reddit);
  vi.spyOn(reddit, 'submitComment').mockImplementationOnce(async (options) => {
    const reply = await submit(options);
    reply.distinguish = () => {
      dying.resolve();
      return new Promise(() => undefined);
    };
    return reply;
  });
  void sim.runJob('tick');
  await dying.promise;
  expect(types(sim.actions(again.id))).toEqual(['comment']);
  await sim.advance('3m'); // the lock of 45 seconds and the lease of 2 minutes run out
  const text = repostComment({ newUrl: again.gallery[0]!.url, matchId: first.id.slice(3), matchUrl: first.gallery[0]!.url, age: '2 minutes ago', certainty: '100.00%' });
  expect(sim.actions(again.id)).toEqual(REPORT(text));
  expect(await recordOf(sim, again.id)).toMatchObject({ repost: { status: 'done' }, items: { rp: { kills: 1, action: 'report', reported: true } } });
});

test('3 kills after the comment of a report: the app removes its comment, and the post stays', async (fx) => {
  const { sim, again } = await reportToStart(fx);
  let dying = deferred();
  const hang = (reply: Reply) => {
    reply.distinguish = () => {
      dying.resolve();
      return new Promise(() => undefined);
    };
    return reply;
  };
  const [submit, lookup] = [reddit.submitComment.bind(reddit), reddit.getCommentById.bind(reddit)];
  vi.spyOn(reddit, 'submitComment').mockImplementationOnce(async (options) => hang(await submit(options)));
  vi.spyOn(reddit, 'getCommentById').mockImplementation(async (id) => hang(await lookup(id)));
  for (let attempt = 0; attempt < 3; attempt++) {
    dying = deferred();
    void sim.runJob('tick');
    await dying.promise;
    await sim.advance('2m', { only: [] }); // the lock and the lease run out
  }
  await sim.runJob('tick'); // this lease finds the 3rd kill
  expect(types(sim.actions(again.id))).toEqual(['comment', 'removeComment']);
  expect(await recordOf(sim, again.id)).toMatchObject({ repost: { status: 'error' }, items: { rp: { kills: 3, action: 'report', commentRemoved: true } } });
  expect(await reddit.getPostById(again.id)).toMatchObject({ removed: false, locked: false });
});
