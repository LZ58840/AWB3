// The order of the calls and of the stop reasons in the three flows: when a flow looks for a lost comment, which reason wins when two are
// true, and what a skip still does.
import { reddit } from '@devvit/web/server';
import { expect, vi } from 'vitest';
import { A4 } from '../core/appendix';
import type { Sim } from '../sim/sim';
import type { Post } from '../sim/world';
import { deferred, recordOf, REMOVAL, test, type Fx } from './helpers';
import { queued, repostComment, repostSim, VALLEY, VALLEY_AGAIN } from './repostSupport';

type Installation = ReturnType<typeof repostSim>['inst'];
const types = (calls: { type: string }[]) => calls.map(({ type }) => type);
const skips = async (sim: Sim, kind: string) =>
  ((await sim.audit()) as { evt: string; kind: string; reason?: string }[]).filter((e) => e.evt === 'skip' && e.kind === kind).map(({ reason }) => reason);
const rateEntry = async (sim: Sim) => (await sim.keys()).find(({ key }) => key === 'rl:t2_alice')?.text;

/** Runs a tick that dies after Reddit made the comment: before the app has the answer (`comment`), or in the next call (`distinguish`). */
async function killedIn(call: 'comment' | 'distinguish', sim: Sim, post: Post) {
  const submit = reddit.submitComment.bind(reddit);
  const dying = deferred();
  const die = () => {
    dying.resolve();
    return new Promise<never>(() => undefined);
  };
  vi.spyOn(reddit, 'submitComment').mockImplementationOnce(async (options) => {
    const reply = await submit(options);
    if (call === 'comment') return die();
    reply.distinguish = die;
    return reply;
  });
  void sim.runJob('tick');
  await dying.promise;
  expect(types(sim.actions(post.id))).toEqual(['comment']);
}

/** A removal of the `new:` or the `src:` flow that was killed. The retry comes when the lease of 2 minutes ends. */
async function killedRemoval(fx: Fx, kind: 'new' | 'src', call: 'comment' | 'distinguish') {
  const { sim, inst } = repostSim(fx, kind === 'new' ? { resolutionBad: true, minHorizontal: '1920x1080' } : { sourceComment: true, sourceHours: 1 });
  const post = await sim.submit({ images: [VALLEY] });
  if (kind === 'src') {
    await sim.advance('59m');
    await sim.advance('1m', { only: [] }); // the deadline, and no tick yet
  }
  await killedIn(call, sim, post);
  return { sim, inst, post };
}

/** A removal of the `rp:` flow that was killed in its comment call: the comment is on the post, and the app does not know it. */
async function killedRepostRemoval(fx: Fx) {
  const { sim, inst } = repostSim(fx, { repostReportOnly: false });
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await killedIn('comment', sim, again);
  const text = repostComment({ newUrl: again.gallery[0]!.url, matchId: first.id.slice(3), matchUrl: first.gallery[0]!.url, age: '2 minutes ago', certainty: '100.00%' });
  return { sim, inst, again, text };
}

// ---- an action that was killed

test('a source removal that is killed in the distinguish call: the retry finishes it with the lock and the removal', async (fx) => {
  const { sim, post } = await killedRemoval(fx, 'src', 'distinguish');
  await sim.advance('3m');
  expect(sim.actions(post.id)).toEqual(REMOVAL(A4));
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: post.id, kind: 'src', evt: 'decision', action: 'remove', rules: ['sourceComment'] }));
});

for (const kind of ['new', 'src'] as const) {
  test(`${kind}: a removal that began is finished when the mode is off at the retry`, async (fx) => {
    const { sim, inst, post } = await killedRemoval(fx, kind, 'distinguish');
    inst.set({ mode: 'off' });
    await sim.advance('3m');
    expect(types(sim.actions(post.id))).toEqual(['comment', 'distinguish', 'lock', 'remove']);
  });

  test(`${kind}: a removal that began stops when a mod approved the post meanwhile`, async (fx) => {
    const { sim, post } = await killedRemoval(fx, kind, 'distinguish');
    await sim.approve(post.id);
    await sim.advance('3m');
    expect(types(sim.actions(post.id))).toEqual(['comment']);
    expect(await skips(sim, kind)).toEqual(['approved']);
  });

  test(`${kind}: a removal that is killed in the comment call, then a mod removes the post: the retry stops`, async (fx) => {
    const { sim, post } = await killedRemoval(fx, kind, 'comment');
    await sim.modRemove(post.id);
    const search = vi.spyOn(reddit, 'getComments');
    await sim.advance('3m');
    expect(await skips(sim, kind)).toEqual(['removed']);
    expect(search).toHaveBeenCalledTimes(1); // it looks for the comment first, because a setting must not stop a removal that began
  });
}

test('new: a removal that is killed in the comment call, then the flair becomes a skip flair: the retry finds the comment and finishes the removal', async (fx) => {
  const { sim, inst, post } = await killedRemoval(fx, 'new', 'comment');
  inst.set({ flairRules: 'Free: skip' });
  await sim.setFlair(post.id, 'Free');
  await sim.advance('3m');
  expect(types(sim.actions(post.id))).toEqual(['comment', 'distinguish', 'lock', 'remove']);
});

test('src: a removal that is killed in the comment call, then a mod removes the comment and sets a skip flair: the post stays', async (fx) => {
  const { sim, inst, post } = await killedRemoval(fx, 'src', 'comment');
  const [comment] = await reddit.getComments({ postId: post.id }).all();
  sim.world.comments.get(comment!.id)!.removed = true;
  inst.set({ flairRules: 'Free: skip' });
  await sim.setFlair(post.id, 'Free');
  await sim.advance('3m');
  expect(types(sim.actions(post.id))).toEqual(['comment']);
  expect(await skips(sim, 'src')).toEqual(['flair-skip']);
});

test('src: a removal that is killed in the comment call, then a mod removes the comment as spam and sets a skip flair: the post stays', async (fx) => {
  const { sim, inst, post } = await killedRemoval(fx, 'src', 'comment');
  const [comment] = await reddit.getComments({ postId: post.id }).all();
  Object.assign(sim.world.comments.get(comment!.id)!, { removed: false, spam: true }); // Reddit marks a post like this (world.ts); for a comment it is not measured
  inst.set({ flairRules: 'Free: skip' });
  await sim.setFlair(post.id, 'Free');
  await sim.advance('3m');
  expect(types(sim.actions(post.id))).toEqual(['comment']);
  expect(await skips(sim, 'src')).toEqual(['flair-skip']);
});

test('a removal of new: that began and stops for an approval queues no rp: item', async (fx) => {
  const { sim, post } = await killedRemoval(fx, 'new', 'distinguish');
  await sim.approve(post.id);
  await sim.advance('3m');
  expect((await recordOf(sim, post.id))?.status).toBe('skipped:approved');
  expect((await recordOf(sim, post.id))?.items.rp).toBeUndefined();
  expect(await queued()).toEqual([]);
});

test('rp: a removal that is killed in the comment call, then a mod removes the post: the retry stops before it looks for the comment', async (fx) => {
  const { sim, again } = await killedRepostRemoval(fx);
  await sim.modRemove(again.id);
  const search = vi.spyOn(reddit, 'getComments');
  await sim.advance('3m');
  expect((await recordOf(sim, again.id))?.repost?.status).toBe('skipped:removed');
  expect(search).not.toHaveBeenCalled();
  expect(types(sim.actions(again.id))).toEqual(['comment']);
});

test('rp: a removal that is killed in the comment call, then the repost check goes off: the retry finds the comment first, and finishes the removal', async (fx) => {
  const { sim, inst, again, text } = await killedRepostRemoval(fx);
  inst.set({ repostMode: 'off' });
  await sim.advance('3m');
  expect(sim.actions(again.id)).toEqual(REMOVAL(text));
});

// ---- two reasons to stop: the first of the flow is written down (for `new:` see stopReason in test/core/evaluate.test.ts)

type Change = (sim: Sim, post: Post, inst: Installation) => unknown;
const approve: Change = (sim, { id }) => sim.approve(id);
const modRemove: Change = (sim, { id }) => sim.modRemove(id, { delivery: 'drop' });
const userDelete: Change = (sim, { id }) => sim.userDelete(id, { delivery: 'drop' }); // no tombstone: the flow reads the post
const set = (values: Record<string, string | boolean>): Change => (_sim, _post, inst) => inst.set(values);

const SRC_ORDER: [string, Change[], string][] = [
  ['an approved post, with the mode off', [approve, set({ mode: 'off' })], 'approved'],
  ['a removed post, with the mode off', [modRemove, set({ mode: 'off' })], 'removed'],
  ['a deleted post, with the mode off', [userDelete, set({ mode: 'off' })], 'deleted'],
  ['a removed post that its author then deleted', [modRemove, userDelete], 'removed'],
  ['the mode and the source rule both off', [set({ mode: 'off', sourceComment: false })], 'mode-off'],
];
for (const [name, changes, reason] of SRC_ORDER) {
  test(`src: ${name}: the reason is ${reason}`, async (fx) => {
    const { sim, inst } = repostSim(fx, { sourceComment: true, sourceHours: 1 });
    const post = await sim.submit({ images: [VALLEY] });
    await sim.advance('2m');
    for (const change of changes) await change(sim, post, inst);
    await sim.advance('60m');
    expect(await skips(sim, 'src')).toEqual([reason]);
  });
}

const RP_ORDER: [string, Change[], string][] = [
  ['a removed post, with the repost check off', [modRemove, set({ repostMode: 'off' })], 'removed'],
  ['a deleted post, with the repost check off', [userDelete, set({ repostMode: 'off' })], 'deleted'],
  ['a removed post that its author then deleted', [modRemove, userDelete], 'deleted'], // not the order of new: and src:
  ['the mode and the repost check both off', [set({ mode: 'off', repostMode: 'off' })], 'repost-off'],
];
for (const [name, changes, reason] of RP_ORDER) {
  test(`rp: ${name}: the reason is ${reason}`, async (fx) => {
    const { sim, cdn, inst } = repostSim(fx);
    const post = await sim.submit({ images: [VALLEY] });
    cdn.fail(post.gallery[0]!.url, 'notFound');
    await sim.advance('1m'); // `new:` passed the post; the first fetch failed, so the item waits
    for (const change of changes) await change(sim, post, inst);
    await sim.advance('2m');
    expect((await recordOf(sim, post.id))?.repost?.status).toBe(`skipped:${reason}`);
  });
}

// ---- what a skip in new: still does. The submit trigger writes the rate entry too, so these posts come from the sweep.

test('a skipped post that only the sweep finds gets its rate entry and its rp: item', async (fx) => {
  const { sim } = repostSim(fx, { flairRules: 'Free: skip' });
  const post = await sim.submit({ images: [VALLEY], flair: 'Free', delivery: 'drop' });
  await sim.advance('6m'); // the sweep at minute 5, the tick at minute 6
  expect(await rateEntry(sim)).toContain(post.id);
  expect(await recordOf(sim, post.id)).toMatchObject({ status: 'skipped:flair-skip', repost: { status: 'indexed' } });
});

test('a skipped post gets its rate entry at the first look, and waits for its images before the skip is written', async (fx) => {
  const { sim } = repostSim(fx, { flairRules: 'Free: skip' });
  const post = await sim.submit({ images: [{ ...VALLEY, status: 0 }], flair: 'Free', delivery: 'drop' });
  await sim.advance('6m');
  expect(await rateEntry(sim)).toContain(post.id);
  expect(await recordOf(sim, post.id)).toMatchObject({ status: 'pending', items: { new: { mediaWaits: 1 } } });
  expect(await skips(sim, 'new')).toEqual([]);
});

test('mode off wins over an approval in new:, and the post gets no rate entry, no audit entry and no rp: item', async (fx) => {
  const { sim } = repostSim(fx, { mode: 'off' });
  const post = await sim.submit({ images: [VALLEY], delivery: 'drop' });
  await sim.approve(post.id);
  await sim.advance('6m');
  expect((await recordOf(sim, post.id))?.status).toBe('skipped:mode-off');
  expect(await rateEntry(sim)).toBeUndefined();
  expect(await sim.audit()).toEqual([]);
  expect((await recordOf(sim, post.id))?.items.rp).toBeUndefined();
});
