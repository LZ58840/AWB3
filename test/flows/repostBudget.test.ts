// Plan 5.3 "Budget": a tick decodes at most one image (every image comes from the original path while S6 is open), the other items of the tick go on
// after the decode, and a tick stays within its Redis calls (tick <= 250).
import { redis } from '@devvit/web/server';
import { expect, vi } from 'vitest';
import { nextDue } from '../../src/server/store';
import { recordOf, test } from './helpers';
import { image, queued, repostSim, VALLEY } from './repostSupport';

test('nextDue gives the first item that is due, and passes over the kind that it is told to pass over', async () => {
  await redis.zAdd('due', { member: 'rp:t3_a', score: 1 }, { member: 'new:t3_b', score: 2 }, { member: 'rp:t3_c', score: 3 }, { member: 'src:t3_d', score: 99 });
  expect(await nextDue(10)).toEqual({ kind: 'rp', postId: 't3_a' });
  expect(await nextDue(10, 'rp')).toEqual({ kind: 'new', postId: 't3_b' });
  expect(await nextDue(1, 'rp')).toBeUndefined(); // only an rp: item is due
  expect(await nextDue(0, 'rp')).toBeUndefined();
  expect(await nextDue(0)).toBeUndefined();
});

test('nextDue reads one item when it passes over no kind, and at most 50 when it does', async () => {
  const zRange = vi.spyOn(redis, 'zRange');
  await nextDue(10);
  await nextDue(10, 'rp');
  expect(zRange.mock.calls.map(([, , , options]) => (options as { limit?: { count: number } } | undefined)?.limit?.count)).toEqual([1, 50]);
});

test('one decode in a tick: of two new posts, one is stored in the tick and the other waits for the next tick', async (fx) => {
  const { sim } = repostSim(fx);
  const [a, b] = [await sim.submit({ images: [VALLEY] }), await sim.submit({ images: [image('t1-a.jpg')] })];
  await sim.advance('1m');
  expect((await recordOf(sim, a.id))?.repost).toMatchObject({ status: 'done', next: 1 });
  expect((await recordOf(sim, b.id))?.items.rp).toBeUndefined(); // its item is in the queue, and has not started
  expect(await queued()).toEqual([`rp:${b.id}`]);
  await sim.advance('1m');
  expect((await recordOf(sim, b.id))?.repost).toMatchObject({ status: 'done', next: 1 });
  expect(await queued()).toEqual([]);
});

test('the decode of an image does not hold back the other items of the tick: a source check that is due is done after it, and the next decode waits', async (fx) => {
  const { sim } = repostSim(fx, { sourceComment: true, sourceHours: 1 });
  const early = await sim.submit({ images: [VALLEY] }); // its source check is due at 11:00
  await sim.advance('2m');
  await sim.advance('58m', { only: [] }); // 11:00, with no job run
  const [a, b] = [await sim.submit({ images: [image('t1-a.jpg')] }), await sim.submit({ images: [image('t1-b.jpg')] })];
  await sim.runJob('tick');
  expect((await recordOf(sim, a.id))?.repost).toMatchObject({ next: 1 });
  expect((await recordOf(sim, b.id))?.items.rp).toBeUndefined(); // the second decode waits for the next tick
  expect((await recordOf(sim, early.id))?.items.src).toMatchObject({ action: 'remove' }); // the source check came after the decode, in the same tick
  expect((await queued()).filter((member) => member.startsWith('rp:'))).toEqual([`rp:${b.id}`]);
});

test('a tick with 3 new posts and one repost step that finds a match uses at most 250 Redis calls, with 8 months of history (plan 5.3)', async (fx) => {
  const { sim } = repostSim(fx, { repostMonths: 8 });
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const before = sim.redisCalls('tick').length;
  const posts = [];
  for (const name of ['edit-recompress.jpg', 't1-a.jpg', 't1-b.jpg']) posts.push(await sim.submit({ images: [image(name)] }));
  await sim.advance('1m');
  const [busy] = sim.redisCalls('tick').slice(before);
  expect(busy).toBeLessThanOrEqual(250);
  expect(sim.actions(posts[0]!.id).map(({ type }) => type)).toEqual(['comment', 'distinguish', 'removeComment', 'report']); // the one step of the tick: a repost of the first post
});
