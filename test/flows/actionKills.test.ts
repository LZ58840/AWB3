// A kill at each step of an action (src/server/actions.ts), and the last try before an item is given up: no step is lost, none is done twice,
// and a post that must stay is not removed.
import { reddit } from '@devvit/web/server';
import { expect, vi } from 'vitest';
import type { Sim } from '../sim/sim';
import type { Post } from '../sim/world';
import { deferred, infoText, recordOf, test, type Fx } from './helpers';
import { repostSim, VALLEY, VALLEY_AGAIN } from './repostSupport';

/** The requests of the app, as `method {JSON of the request}`. */
const CALLS = {
  comment: /^Comment /,
  distinguish: /^Distinguish /,
  lock: /^Lock /,
  remove: /^Remove .*"t3_/,
  report: /^Report /,
  'audit entry': /^ZAdd .*"audit:.*(decision.*remove|repost.*(report|remove))/,
};
type Call = keyof typeof CALLS;
const STEPS = { remove: ['comment', 'distinguish', 'lock', 'remove'], report: ['report'] } satisfies Record<string, Call[]>;
type Action = keyof typeof STEPS;
const types = (sim: Sim, post: Post) => sim.actions(post.id).map(({ type }) => type);

/** `fault` answers each request `call` of the app in place of Reddit or Redis; it gets the real request. The result ends that. */
function replace({ config }: Fx, call: Call, fault: (send: () => Promise<unknown>) => Promise<unknown>): () => void {
  const use = vi.mocked(config.use);
  const real = use.getMockImplementation()!;
  use.mockImplementation(((definition: never) =>
    new Proxy(real(definition) as object, {
      get(plugin, method) {
        const rpc = Reflect.get(plugin, method) as (...args: unknown[]) => Promise<unknown>;
        if (typeof rpc !== 'function') return rpc;
        return (...args: unknown[]) => {
          const send = () => rpc.apply(plugin, args);
          return CALLS[call].test(`${String(method)} ${JSON.stringify(args[0])}`) ? fault(send) : send();
        };
      },
    })) as never);
  return () => use.mockImplementation(real);
}

/** A tick that dies in `call`, before Reddit did it or after. Then the lock and the lease run out. */
async function killedTick(fx: Fx, sim: Sim, call: Call, when: 'before' | 'after' = 'before') {
  const dying = deferred();
  const end = replace(fx, call, async (send) => {
    if (when === 'after') await send();
    dying.resolve();
    return new Promise(() => undefined);
  });
  void sim.runJob('tick');
  await dying.promise;
  end();
  await sim.advance('2m', { only: [] });
}

/** A post that the next tick removes (a quick rule) or reports (a repost). */
async function due(fx: Fx, action: Action) {
  const { sim, inst } = repostSim(fx, action === 'remove' ? { resolutionBad: true, minHorizontal: '1920x1080' } : {});
  if (action === 'remove') return { sim, inst, post: await sim.submit({ images: [VALLEY] }) };
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  return { sim, inst, post: await sim.submit({ images: [VALLEY_AGAIN] }) };
}

for (const action of ['remove', 'report'] as const) {
  for (const call of [...STEPS[action], 'audit entry'] as const) {
    test(`${action}: a kill before the ${call}: the retry does each step that is left, and no step twice`, async (fx) => {
      const { sim, post } = await due(fx, action);
      await killedTick(fx, sim, call);
      await sim.runJob('tick');
      expect(types(sim, post)).toEqual(STEPS[action]);
    });
  }
}

test('a comment whose id was lost and found again, then 2 kills: the app still knows it when it gives up, and removes the post', async (fx) => {
  const { sim, post } = await due(fx, 'remove');
  await killedTick(fx, sim, 'comment', 'after');
  await killedTick(fx, sim, 'distinguish');
  await killedTick(fx, sim, 'distinguish');
  await sim.runJob('tick');
  expect(types(sim, post)).toEqual(['comment', 'remove']);
});

test('the comment of a repost removal that is half done is not taken for the comment of a source removal whose comment call failed: the source check decides again', async (fx) => {
  const { sim } = repostSim(fx, { repostReportOnly: false, sourceComment: true, sourceHours: 0.5 });
  const first = await sim.submit({ images: [VALLEY] });
  await sim.comment(first.id, first.author, 'Source: https://example.com');
  await sim.advance('2m');
  const post = await sim.submit({ images: [VALLEY_AGAIN], delivery: 'drop' }); // the sweep finds it at its source deadline: both checks run in one outage
  await sim.advance('30m', { only: ['tick'] });
  await sim.runJob('sweep');
  const outage = replace(fx, 'lock', async () => Promise.reject(new Error('HTTP 500')));
  const send = reddit.submitComment.bind(reddit);
  const comment = vi.spyOn(reddit, 'submitComment').mockImplementationOnce(send).mockRejectedValueOnce(new Error('HTTP 500'));
  await sim.runJob('tick');
  expect(comment).toHaveBeenCalledTimes(2);
  expect(types(sim, post)).toEqual(['comment', 'distinguish']);
  await sim.comment(post.id, post.author, 'Source: https://example.com');
  await sim.advance('1m', { only: ['tick'] }); // the retry of the repost removal fails too, so the post is still up at the retry of the source check
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: post.id, kind: 'src', evt: 'decision', action: 'none' }));
  outage();
  await sim.advance('20m', { only: ['tick'] });
  expect(types(sim, post)).toEqual(STEPS.remove);
});

// ---- a report leaves nothing on the post, so only `reported` in the record says that it was made

const CHANGES: [string, (sim: Sim, post: Post, inst: ReturnType<typeof repostSim>['inst']) => unknown][] = [
  ['nothing changes', () => undefined],
  ['the repost mode goes to dry-run', (_sim, _post, inst) => inst.set({ repostMode: 'dry-run' })],
  ['the repost check goes off', (_sim, _post, inst) => inst.set({ repostMode: 'off' })],
  ['a mod approves the post', (sim, { id }) => sim.approve(id)],
  ['a mod removes the post', (sim, { id }) => sim.modRemove(id)],
];
for (const [name, change] of CHANGES) {
  test(`a report that is made, a kill before its audit entry, then ${name}: no second report, and the audit says report`, async (fx) => {
    const { sim, inst, post } = await due(fx, 'report');
    await killedTick(fx, sim, 'audit entry');
    await change(sim, post, inst);
    await sim.runJob('tick');
    expect(types(sim, post)).toEqual(['report']);
    expect(((await sim.audit()) as { postId: string; evt: string }[]).filter((e) => e.postId === post.id && e.evt === 'repost')).toEqual([
      expect.objectContaining({ kind: 'rp', rules: ['repost'], action: 'report', similarity: 100 }),
    ]);
    expect(await recordOf(sim, post.id)).toMatchObject({ repost: { status: 'done' }, items: { rp: { action: 'report', rules: ['repost'], reported: true } } });
  });
}

test('a repost removal that is done, a kill before its audit entry, then a mod approves the post: the audit says remove', async (fx) => {
  const { sim } = repostSim(fx, { repostReportOnly: false });
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const post = await sim.submit({ images: [VALLEY_AGAIN] });
  await killedTick(fx, sim, 'audit entry');
  await sim.approve(post.id);
  await sim.runJob('tick');
  expect(types(sim, post)).toEqual(STEPS.remove);
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: post.id, kind: 'rp', evt: 'repost', action: 'remove' }));
});

for (const [settings, expected] of [[{}, 'report'], [{ repostReportOnly: false }, 'remove']] as const) {
  test(`a repost ${expected} whose audit entry fails once with an error: the retry writes it, and makes no call again`, async (fx) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { sim } = repostSim(fx, settings);
    await sim.submit({ images: [VALLEY] });
    await sim.advance('2m');
    const post = await sim.submit({ images: [VALLEY_AGAIN] });
    const outage = replace(fx, 'audit entry', () => Promise.reject(new Error('Redis timed out')));
    await sim.runJob('tick');
    outage();
    expect(types(sim, post)).toEqual(STEPS[expected]);
    await sim.advance('2m');
    expect(types(sim, post)).toEqual(STEPS[expected]);
    expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: post.id, evt: 'repost', action: expected, similarity: 100 }));
    expect((await recordOf(sim, post.id))?.repost?.status).toBe('done');
  });
}

test('a repost removal whose comment call failed, then the repost check goes off: "AWB: explain" shows no removal', async (fx) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { sim, inst } = repostSim(fx, { repostReportOnly: false });
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const post = await sim.submit({ images: [VALLEY_AGAIN] });
  const outage = replace(fx, 'comment', () => Promise.reject(new Error('HTTP 500')));
  await sim.runJob('tick');
  outage();
  inst.set({ repostMode: 'off' });
  await sim.advance('2m');
  expect(types(sim, post)).toEqual([]);
  expect((await recordOf(sim, post.id))?.repost?.status).toBe('skipped:repost-off');
  expect(infoText(await sim.menu('AWB: explain', { postId: post.id }))).not.toContain('rp: remove');
});

// ---- the last try of an item that is given up after 3 kills

test('3 kills after the comment of a repost removal: the last try removes the post, and the audit has it as a repost', async (fx) => {
  const { sim } = repostSim(fx, { repostReportOnly: false });
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const post = await sim.submit({ images: [VALLEY_AGAIN] });
  for (let kill = 0; kill < 3; kill++) await killedTick(fx, sim, 'distinguish');
  await sim.runJob('tick');
  expect(types(sim, post)).toEqual(['comment', 'remove']);
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: post.id, kind: 'rp', evt: 'repost', rules: ['repost'], action: 'remove' }));
});

for (const [name, change] of [
  ['approved', (sim, { id }) => sim.approve(id)],
  ['removed', (sim, { id }) => sim.modRemove(id)],
] as [string, (sim: Sim, post: Post) => Promise<void>][]) {
  test(`3 kills after the comment, then a mod ${name} the post: the app leaves it alone`, async (fx) => {
    const { sim, post } = await due(fx, 'remove');
    for (let kill = 0; kill < 3; kill++) await killedTick(fx, sim, 'distinguish');
    await change(sim, post);
    await sim.runJob('tick');
    expect(types(sim, post)).toEqual(['comment']);
    expect((await recordOf(sim, post.id))?.status).toBe('error');
  });
}

test('3 kills in the report call: the item is given up with no comment and no report, and the post stays', async (fx) => {
  const { sim, post } = await due(fx, 'report');
  for (let kill = 0; kill < 3; kill++) await killedTick(fx, sim, 'report');
  await sim.runJob('tick');
  expect(types(sim, post)).toEqual([]);
  expect((await recordOf(sim, post.id))?.repost?.status).toBe('error');
  expect(await reddit.getPostById(post.id)).toMatchObject({ removed: false, locked: false });
});

test('the removal fails each time, also in the last try: the item is given up once, with one alert', async (fx) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { sim, post } = await due(fx, 'remove');
  replace(fx, 'remove', () => Promise.reject(new Error('HTTP 500')));
  await sim.advance('40m');
  expect(types(sim, post)).toEqual(['comment', 'distinguish', 'lock']);
  expect(await recordOf(sim, post.id)).toMatchObject({ status: 'error', items: { new: { leases: 3, errors: 3 } } });
  expect(sim.modmail()).toHaveLength(1);
});
