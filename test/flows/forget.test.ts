// Plan 5.4 `del:` and AC18, with D10 (the owner, 2026-11-22): an onPostDelete trigger queues `del:{postId}`. For a delete of the author the item deletes
// what `sigidx` lists (the hash field, the thumbnails, the list) and writes the tombstone `user` (repostMonths + 1 months). For a removal it writes
// the tombstone `removed` (1 day) and keeps the signatures: a mod can approve the post again. A post that AutoModerator holds is left alone. A tombstone
// `user` that comes while an `rp:` step runs makes that step delete what it wrote. The item keeps no record of a post that the app did not know.
import { reddit, redis, settings } from '@devvit/web/server';
import { expect, vi } from 'vitest';
import { app } from '../../src/server/app';
import { markGone } from '../../src/server/store';
import { postDelete } from '../sim/events';
import type { Sim } from '../sim/sim';
import { deferred, holdAt, killAt, recordOf, SUB, test } from './helpers';
import { image, indexKeys, queued, REPORT, repostSim, VALLEY, VALLEY_AGAIN } from './repostSupport';

const goneOf = async (sim: Sim, postId: string) => (await indexKeys(sim)).find(({ key }) => key === `gone:${postId}`);

test('a user delete removes the hash, the thumbnail and the list of the post within one tick, and leaves a tombstone for repostMonths + 1 months', async (fx) => {
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  expect((await indexKeys(sim)).map(({ key }) => key).sort()).toEqual(['sig:2026-50', `sigidx:${post.id}`, `th:${post.id}:1`]);
  await sim.userDelete(post.id);
  expect(await queued()).toEqual([`del:${post.id}`]);
  await sim.advance('1m');
  expect(await indexKeys(sim)).toEqual([expect.objectContaining({ key: `gone:${post.id}`, text: 'user', expiresAt: Date.UTC(2027, 6, 8, 10, 3) })]); // 2026-12-08 10:03 + 7 months
  expect(await queued()).toEqual([]);
  expect(await recordOf(sim, post.id)).toMatchObject({ status: 'done', repost: { status: 'done' } }); // the record stays: metadata only
});

test('a gallery loses the hash fields and the thumbnails of all its images', async (fx) => {
  const { sim } = repostSim(fx);
  const gallery = await sim.submit({ images: [VALLEY, image('t1-a.jpg'), image('t1-b.jpg')] });
  await sim.advance('3m'); // one image in a tick
  expect((await indexKeys(sim)).map(({ key }) => key).sort()).toEqual(['sig:2026-50', `sigidx:${gallery.id}`, `th:${gallery.id}:1`, `th:${gallery.id}:2`, `th:${gallery.id}:3`]);
  await sim.userDelete(gallery.id);
  await sim.advance('1m');
  expect((await indexKeys(sim)).map(({ key }) => key)).toEqual([`gone:${gallery.id}`]);
});

test('D10: a removal by a mod keeps the hash, the thumbnail and the list of the post, and leaves a tombstone for one day', async (fx) => {
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  await sim.modRemove(post.id);
  expect(await goneOf(sim, post.id)).toBeUndefined(); // the tick decides: it reads the post first
  await sim.advance('1m');
  const keys = await indexKeys(sim);
  expect(keys.map(({ key }) => key).sort()).toEqual([`gone:${post.id}`, 'sig:2026-50', `sigidx:${post.id}`, `th:${post.id}:1`]);
  expect(keys.find(({ key }) => key === `gone:${post.id}`)).toMatchObject({ text: 'removed', expiresAt: Date.UTC(2026, 11, 9, 10, 3) });
});

test('D10: a mod removes the original and approves it again: its signatures stayed, so a re-upload matches it', async (fx) => {
  const { sim } = repostSim(fx);
  const original = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  await sim.modRemove(original.id);
  await sim.advance('1m'); // the delete flow runs: the tombstone of one day, no delete of data
  expect((await indexKeys(sim)).map(({ key }) => key)).toContain(`sigidx:${original.id}`);
  await sim.approve(original.id);
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('2m');
  expect(sim.actions(again.id)).toEqual(REPORT(original));
});

test('D10: a removal by the app itself (a repost removal) keeps the signatures of the removed post too, and leaves the tombstone of one day', async (fx) => {
  const { sim } = repostSim(fx, { repostReportOnly: false });
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [image('edit-recompress.jpg')] });
  await sim.advance('3m');
  expect(sim.actions(again.id).map(({ type }) => type)).toEqual(['comment', 'distinguish', 'lock', 'remove']);
  const keys = (await indexKeys(sim)).map(({ key }) => key);
  expect(keys).toEqual(expect.arrayContaining([`sigidx:${first.id}`, `th:${first.id}:1`, `sigidx:${again.id}`, `th:${again.id}:1`, `gone:${again.id}`]));
  expect((await goneOf(sim, again.id))?.text).toBe('removed');
});

test('the trigger of a user delete writes the tombstone at once; a removal waits for the tick', async (fx) => {
  const { sim } = repostSim(fx);
  const [deleted, removed] = [await sim.submit({ images: [VALLEY] }), await sim.submit({ images: [image('edit-recompress.jpg')] })];
  await sim.advance('2m');
  await sim.userDelete(deleted.id);
  await sim.modRemove(removed.id);
  expect((await goneOf(sim, deleted.id))?.text).toBe('user');
  expect(await goneOf(sim, removed.id)).toBeUndefined();
  expect((await queued()).sort()).toEqual([`del:${deleted.id}`, `del:${removed.id}`]);
});

test('the trigger queues the delete flow before it writes the tombstone: when the settings fail, the item is there and does the work', async (fx) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  vi.spyOn(settings, 'getAll').mockRejectedValueOnce(new Error('the settings are down'));
  await expect(sim.userDelete(post.id)).rejects.toThrow('gave 500');
  expect(await queued()).toEqual([`del:${post.id}`]);
  await sim.advance('1m');
  expect((await indexKeys(sim)).map(({ key }) => key)).toEqual([`gone:${post.id}`]);
});

test('Off means off: in mode Off the delete of an author is still taken care of (privacy), and a removal leaves no tombstone and no log line', async (fx) => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const { sim, inst } = repostSim(fx);
  const [deleted, removed] = [await sim.submit({ images: [VALLEY] }), await sim.submit({ images: [image('t1-a.jpg')] })];
  await sim.advance('3m'); // both are stored: one image in a tick
  inst.set({ mode: 'off' });
  log.mockClear();
  await sim.userDelete(deleted.id);
  await sim.modRemove(removed.id);
  await sim.advance('2m');
  // The data of the deleted post is gone, with the tombstone of its author; the removed post has no tombstone and keeps its data (D10).
  expect((await indexKeys(sim)).map(({ key }) => key).sort()).toEqual([`gone:${deleted.id}`, 'sig:2026-50', `sigidx:${removed.id}`, `th:${removed.id}:1`].sort());
  const lines = log.mock.calls.map(([line]) => JSON.parse(String(line)) as { evt: string; postId: string });
  expect(lines.map(({ evt, postId }) => [evt, postId])).toEqual([['signatures-deleted', deleted.id]]);
});

test('a post that AutoModerator holds keeps its data, also when its filter sends PostDelete; the repost check reads it as any post (AC6)', async (fx) => {
  const { sim } = repostSim(fx);
  const original = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const held = await sim.automodFilter({ images: [image('edit-recompress.jpg')], sendDelete: true });
  await sim.advance('2m');
  expect(await goneOf(sim, held.id)).toBeUndefined();
  expect((await indexKeys(sim)).map(({ key }) => key)).toEqual(expect.arrayContaining([`sigidx:${held.id}`, `sigidx:${original.id}`]));
  expect(sim.actions(held.id).map(({ type }) => type)).toEqual(['report']); // it is a repost, and it was checked
});

test('a delete during an rp: step leaves no signature: the step finds the tombstone after it wrote its keys and deletes them', async (fx) => {
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  const hold = holdAt(globalThis, 'fetch');
  const tick = sim.runJob('tick');
  await hold.reached; // the step has read the post, and waits for the image
  await markGone(post.id, 'user', 6); // the delete flow wrote the tombstone meanwhile
  hold.release();
  await tick;
  expect((await indexKeys(sim)).map(({ key }) => key)).toEqual([`gone:${post.id}`]);
});

test('a removal during an rp: step keeps what the step wrote (D10): only the tombstone of a user delete takes it back', async (fx) => {
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  const hold = holdAt(globalThis, 'fetch');
  const tick = sim.runJob('tick');
  await hold.reached;
  await markGone(post.id, 'removed', 6);
  hold.release();
  await tick;
  expect((await indexKeys(sim)).map(({ key }) => key).sort()).toEqual([`gone:${post.id}`, 'sig:2026-50', `sigidx:${post.id}`, `th:${post.id}:1`]);
});

test('a delete between the writes of an rp: step and its check of the tombstone leaves no signature: the check comes after the writes', async (fx) => {
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  const original = redis.get.bind(redis);
  const reached = deferred();
  const gate = deferred();
  let reads = 0;
  vi.spyOn(redis, 'get').mockImplementation((async (key: string) => {
    // The first read of the tombstone is the check at the start of the item; the second is the check after the writes: it waits.
    if (key === `gone:${post.id}` && (reads += 1) === 2) {
      reached.resolve();
      await gate.promise;
    }
    return original(key);
  }) as never);
  const tick = sim.runJob('tick');
  await reached.promise;
  expect((await indexKeys(sim)).map(({ key }) => key).sort()).toEqual(['sig:2026-50', `sigidx:${post.id}`, `th:${post.id}:1`]); // all written
  await markGone(post.id, 'user', 6);
  gate.resolve();
  await tick;
  expect((await indexKeys(sim)).map(({ key }) => key)).toEqual([`gone:${post.id}`]);
});

test('a delete after the first image of a gallery leaves no signature of any image: the item does not store the second one', async (fx) => {
  const { sim } = repostSim(fx);
  const gallery = await sim.submit({ images: [VALLEY, image('t1-a.jpg')] });
  await sim.advance('1m'); // one image in a tick: the first one is stored
  expect((await recordOf(sim, gallery.id))?.repost?.next).toBe(1);
  await sim.userDelete(gallery.id);
  await sim.advance('1m');
  expect((await indexKeys(sim)).map(({ key }) => key)).toEqual([`gone:${gallery.id}`]);
  expect(await recordOf(sim, gallery.id)).toMatchObject({ repost: { status: 'skipped:deleted', next: 1 } });
});

test('a user tombstone stops an rp: item before it fetches anything', async (fx) => {
  const { sim, cdn } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  await markGone(post.id, 'user', 6);
  await sim.advance('2m');
  expect(cdn.requests).toEqual([]);
  expect(await recordOf(sim, post.id)).toMatchObject({ repost: { status: 'skipped:deleted' } });
  expect((await indexKeys(sim)).map(({ key }) => key)).toEqual([`gone:${post.id}`]);
});

test('a delete of a post that Reddit no longer knows (it is older than the install) gives a long tombstone and no error', async (fx) => {
  const { sim } = repostSim(fx);
  const ghost = await sim.submit({ images: [VALLEY], delivery: 'drop' });
  sim.world.posts.delete(ghost.id);
  const body = postDelete(ghost, sim.world.addUser('alice'), sim.world.subs.get(SUB)!, 'MODERATOR', Date.now());
  const response = await app.request('/internal/triggers/post-delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  expect(response.status).toBe(200);
  await sim.advance('1m');
  expect(await goneOf(sim, ghost.id)).toMatchObject({ text: 'user', expiresAt: Date.UTC(2027, 6, 8, 10, 1) });
  expect(await recordOf(sim, ghost.id)).toBeUndefined(); // the item made a record for its counters and took it away when it ended well
  expect(sim.modmail()).toEqual([]);
});

test('a post that AutoModerator holds, whose submit trigger was lost, still gets new: from the sweep: the delete flow leaves no record behind', async (fx) => {
  const { sim } = repostSim(fx);
  const held = await sim.submit({ images: [VALLEY], delivery: 'drop' }); // the PostSubmit never comes
  sim.world.automodFilter(held.id, { sendDelete: true });
  const [event] = sim.world.drain(); // the PostDelete of the filter does
  await app.request('/internal/triggers/post-delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event!.body) });
  await sim.advance('1m');
  expect(await recordOf(sim, held.id)).toBeUndefined(); // the item did nothing, and a post with no record is a post that the sweep must queue
  await sim.advance('6m'); // the sweep reads the mod queue at minute 5, the tick of minute 6 checks the post
  expect(await recordOf(sim, held.id)).toMatchObject({ status: 'done', items: { new: { leases: 1 } } });
});

test('a del: item is never given up: after 3 errors it tries again every 15 minutes, the mods get one alert, and the delete is done when Reddit works again', async (fx) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  await sim.userDelete(post.id);
  const outage = vi.spyOn(reddit, 'getPostById').mockRejectedValue(new Error('HTTP 503'));
  await sim.advance('2m'); // the tries of minutes 3 and 4 fail; the next one is 15 minutes after minute 4
  expect((await recordOf(sim, post.id))?.items.del).toMatchObject({ errors: 2 });
  await sim.advance('15m'); // the third error: the alert, and the item stays
  expect((await recordOf(sim, post.id))?.items.del).toMatchObject({ errors: 3 });
  expect(await queued()).toEqual([`del:${post.id}`]);
  expect(sim.modmail().filter(({ subject }) => subject.includes('errors'))).toHaveLength(1);
  await sim.advance('15m'); // the fourth error: 15 minutes later again, and no second alert
  expect((await recordOf(sim, post.id))?.items.del).toMatchObject({ errors: 4 });
  expect(await queued()).toEqual([`del:${post.id}`]);
  expect(sim.modmail().filter(({ subject }) => subject.includes('errors'))).toHaveLength(1);
  outage.mockRestore();
  await sim.advance('15m');
  expect((await indexKeys(sim)).map(({ key }) => key)).toEqual([`gone:${post.id}`]);
  expect(await queued()).toEqual([]);
});

test('a del: item that is killed 3 times is not given up either: the next try does the delete, and the mods get one alert', async (fx) => {
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  await sim.userDelete(post.id);
  for (let attempt = 0; attempt < 3; attempt++) {
    const killed = killAt(reddit, 'getPostById');
    void sim.runJob('tick');
    await killed;
    await sim.advance('2m', { only: [] }); // the lock and the lease run out
  }
  await sim.runJob('tick'); // this lease finds the 3rd kill
  expect((await indexKeys(sim)).map(({ key }) => key)).toEqual([`gone:${post.id}`]);
  expect(await queued()).toEqual([]);
  expect(sim.modmail().filter(({ subject }) => subject.includes('errors'))).toHaveLength(1);
});

test('a trigger body that is not a post delete is an error with a JSON body', async (fx) => {
  repostSim(fx);
  const response = await app.request('/internal/triggers/post-delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'PostDelete has no post' });
});

test('the delete flow works when the repost check is off: the data of an earlier time goes, and the tombstone uses the default months', async (fx) => {
  const { sim, inst } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  inst.set({ repostMode: 'off' });
  await sim.userDelete(post.id);
  await sim.advance('1m');
  expect(await indexKeys(sim)).toEqual([expect.objectContaining({ key: `gone:${post.id}`, text: 'user', expiresAt: Date.UTC(2027, 6, 8, 10, 3) })]);
});

test('the months of the setting set the tombstone and the end of the keys: 2 months give 3 months for a user delete', async (fx) => {
  const { sim } = repostSim(fx, { repostMonths: 2 });
  const post = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  expect((await indexKeys(sim)).find(({ key }) => key === `sigidx:${post.id}`)?.expiresAt).toBe(Date.UTC(2027, 1, 28)); // 2026-12-14 + 2 months + 14 days
  await sim.userDelete(post.id);
  await sim.advance('1m');
  expect((await goneOf(sim, post.id))?.expiresAt).toBe(Date.UTC(2027, 2, 8, 10, 3)); // 2026-12-08 10:03 + 3 months
});

test('a tick during the settings read of the trigger cannot keep the data of an author delete (the tombstone comes before the item)', async (fx) => {
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const stale = await reddit.getPostById(post.id); // the post as it reads before the delete
  const hold = holdAt(settings, 'getAll');
  const deleting = sim.userDelete(post.id);
  await hold.reached;
  vi.spyOn(reddit, 'getPostById').mockResolvedValueOnce(stale); // a tick now reads the post before Reddit shows the delete
  await sim.runJob('tick');
  hold.release();
  await deleting;
  await sim.advance('5m');
  expect((await indexKeys(sim)).map((k) => k.key)).toEqual([`gone:${post.id}`]);
  expect(await queued()).toEqual([]);
});

test('a removal does not replace the delete record of the author: a job that began before the delete cannot shorten it to one day', async (fx) => {
  const { sim } = repostSim(fx);
  await sim.runJob('tick');
  await markGone('t3_x', 'user', 6);
  await markGone('t3_x', 'removed', 6);
  expect(await goneOf(sim, 't3_x')).toMatchObject({ text: 'user' });
});
