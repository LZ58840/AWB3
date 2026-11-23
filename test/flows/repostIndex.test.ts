// Plan 5.4 steps 4 and 5 and 5.5, after the reviews: the hash of a week and its end are one transaction (a kill between two calls leaves no hash
// without an end), a field that cannot be read is skipped and deleted and does not stop the search, and a candidate is a post of the window.
import { redis } from '@devvit/web/server';
import { expect, vi } from 'vitest';
import { T0 } from '../sim/clock';
import { deferred, recordOf, test } from './helpers';
import { hashOf, indexKeys, REPORT, repostComment, repostSim, VALLEY, VALLEY_AGAIN } from './repostSupport';

type Call = (...args: unknown[]) => unknown;

test('the hash of a week and its end are written in one transaction: a request that dies at the expire leaves no hash without an end', async (fx) => {
  const { sim } = repostSim(fx);
  await sim.submit({ images: [VALLEY] });
  const plugin = fx.mocks.redis.plugin as unknown as Record<string, Call>;
  const expire = vi.spyOn(plugin, 'Expire');
  const run = expire.getMockImplementation()!;
  const reached = deferred();
  expire.mockImplementation(function (this: unknown, ...args: unknown[]) {
    if ((args[0] as { key: string }).key !== 'sig:2026-50') return run.apply(this, args);
    reached.resolve();
    return new Promise(() => undefined); // the request dies in the call that gives the hash its end
  });
  void sim.runJob('tick');
  await reached.promise;
  for (const { key, expiresAt } of await indexKeys(sim)) expect(expiresAt, `${key} has no end`).toBeDefined();
});

test('when EXEC aborts, the transaction of the hash is tried again: the field and its end are there, and the item had no error', async (fx) => {
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  const plugin = fx.mocks.redis.plugin as unknown as Record<string, Call>;
  const transactions = new Set<string>(); // the transactions that write a hash of the index
  const hset = vi.spyOn(plugin, 'HSet');
  const hsetRun = hset.getMockImplementation()!;
  hset.mockImplementation(function (this: unknown, ...args: unknown[]) {
    const { key, transactionId } = args[0] as { key: string; transactionId?: { id: string } };
    if (key.startsWith('sig:') && transactionId) transactions.add(transactionId.id);
    return hsetRun.apply(this, args);
  });
  const exec = vi.spyOn(plugin, 'Exec');
  const execRun = exec.getMockImplementation() ?? plugin.Exec!.bind(plugin);
  let aborted = 0;
  exec.mockImplementation(function (this: unknown, ...args: unknown[]) {
    if (transactions.has((args[0] as { id: string }).id) && aborted === 0) {
      aborted += 1;
      return { response: [] }; // what Redis answers when a watched key changed: nothing was done
    }
    return execRun.apply(this, args);
  });
  await sim.advance('2m');
  expect(aborted).toBe(1);
  expect(Object.keys(await hashOf(sim))).toEqual([`${post.id}:1`]);
  expect((await indexKeys(sim)).find(({ key }) => key === 'sig:2026-50')?.expiresAt).toBeDefined();
  expect((await recordOf(sim, post.id))?.items.rp).toMatchObject({ errors: 0 });
});

test('an EXEC that aborts 5 times in a row is an error of the item, and the item tries again: the hash is not lost', async (fx) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  const plugin = fx.mocks.redis.plugin as unknown as Record<string, Call>;
  const transactions = new Set<string>();
  const hset = vi.spyOn(plugin, 'HSet');
  const hsetRun = hset.getMockImplementation()!;
  hset.mockImplementation(function (this: unknown, ...args: unknown[]) {
    const { key, transactionId } = args[0] as { key: string; transactionId?: { id: string } };
    if (key.startsWith('sig:') && transactionId) transactions.add(transactionId.id);
    return hsetRun.apply(this, args);
  });
  const exec = vi.spyOn(plugin, 'Exec');
  const execRun = exec.getMockImplementation() ?? plugin.Exec!.bind(plugin);
  let aborted = 0;
  exec.mockImplementation(function (this: unknown, ...args: unknown[]) {
    if (transactions.has((args[0] as { id: string }).id) && aborted < 5) {
      aborted += 1;
      return { response: [] };
    }
    return execRun.apply(this, args);
  });
  await sim.advance('1m');
  expect(aborted).toBe(5);
  expect((await indexKeys(sim)).filter(({ key }) => key.startsWith('sig:'))).toEqual([]); // nothing of the hash was written
  expect((await recordOf(sim, post.id))?.items.rp).toMatchObject({ errors: 1 });
  await sim.advance('1m'); // the item tries again after a minute
  expect(Object.keys(await hashOf(sim))).toEqual([`${post.id}:1`]);
  expect((await recordOf(sim, post.id))?.repost).toMatchObject({ status: 'done', next: 1 });
});

test('a field of the hash that cannot be read is skipped and deleted: the search goes on, finds the match, and the item has no error', async (fx) => {
  const { sim } = repostSim(fx);
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const old = Buffer.from([9, 0, 1, 0, 1, 0]).toString('base64'); // a format of another version
  await redis.hSet('sig:2026-50', { 't3_old:1': `${T0 - 1}:${old}`, 't3_cut:1': `${T0 - 1}:AAAA`, 't3_nodate:1': 'nonsense' });
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('2m');
  const text = repostComment({ newUrl: again.gallery[0]!.url, matchId: first.id.slice(3), matchUrl: first.gallery[0]!.url, age: '2 minutes ago', certainty: '100.00%' });
  expect(sim.actions(again.id)).toEqual(REPORT(text));
  expect(Object.keys(await hashOf(sim)).sort()).toEqual([`${again.id}:1`, `${first.id}:1`].sort()); // the three fields that nobody could read are gone
  expect((await recordOf(sim, again.id))?.items.rp).toMatchObject({ errors: 0 });
});

test('a candidate is a post of the window: a post of the week of the window start that is older than the window is none, although its thumbnail is there', async (fx) => {
  const { sim } = repostSim(fx, { repostMonths: 1 });
  vi.setSystemTime(Date.UTC(2027, 1, 4, 10)); // Thu 2027-02-04, week 2027-05
  await sim.submit({ images: [VALLEY] });
  await sim.runJob('tick');
  vi.setSystemTime(Date.UTC(2027, 2, 5, 10)); // Fri 2027-03-05: the window of 1 month starts on Fri 2027-02-05, in the same week; the first post is 29 days old
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.runJob('tick');
  expect(sim.actions(again.id)).toEqual([]);
  expect(await recordOf(sim, again.id)).toMatchObject({ repost: { status: 'done', matches: [] } });
  expect(await sim.audit()).not.toContainEqual(expect.objectContaining({ evt: 'repost-image-skipped' })); // not a candidate without a thumbnail either: it has its thumbnail, and it is out of the window
});
