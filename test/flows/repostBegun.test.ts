// Plan 5.3 "No second comment", 5.4 step 8 and the rule of `finishRemoval` for the repost item: an action that began (its comment is on the post)
// is finished as it was decided, whatever the mode and the settings are at the retry (a mod approval stops a removal that is not done yet), because a comment that says "removed" must
// have its removal and a report must take its comment away. An item that starts again decides again: the none of its first run does not stay.
import { reddit } from '@devvit/web/server';
import { expect, vi } from 'vitest';
import { deferred, recordOf, REMOVAL, test, type Fx } from './helpers';
import { REPORT, repostComment, repostSim, VALLEY, VALLEY_AGAIN } from './repostSupport';

const types = (calls: { type: string }[]) => calls.map(({ type }) => type);
type Reply = Awaited<ReturnType<typeof reddit.submitComment>>;

/** An action that began and was killed in its distinguish call: the comment is on the post, and nothing else was done. */
async function killedAfterComment(fx: Fx, settings: Record<string, string | number | boolean> = {}) {
  const { sim, inst } = repostSim(fx, settings);
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  const dying = deferred();
  const submit = reddit.submitComment.bind(reddit);
  vi.spyOn(reddit, 'submitComment').mockImplementationOnce(async (options) => {
    const reply = await submit(options);
    reply.distinguish = () => {
      dying.resolve();
      return new Promise(() => undefined); // the request dies in the distinguish call
    };
    return reply;
  });
  void sim.runJob('tick');
  await dying.promise;
  expect(types(sim.actions(again.id))).toEqual(['comment']);
  const text = repostComment({ newUrl: again.gallery[0]!.url, matchId: first.id.slice(3), matchUrl: first.gallery[0]!.url, age: '2 minutes ago', certainty: '100.00%' });
  return { sim, inst, again, text };
}

// The retry comes at minute 4 (the lease of 2 minutes ends then): 3 minutes after the kill are enough.
for (const [name, change] of [
  ['dry-run', { repostMode: 'dry-run' }],
  ['off', { repostMode: 'off' }],
  ['mode off', { mode: 'off' }],
] as const) {
  test(`a report that began is finished when the repost mode is ${name} at the retry: the calls are made, once, and the audit says report`, async (fx) => {
    const { sim, inst, again, text } = await killedAfterComment(fx);
    inst.set(change);
    await sim.advance('3m');
    expect(sim.actions(again.id)).toEqual(REPORT(text));
    expect(await recordOf(sim, again.id)).toMatchObject({ repost: { status: 'done' }, items: { rp: { action: 'report', commentRemoved: true, reported: true } } });
    expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: again.id, kind: 'rp', evt: 'repost', action: 'report', similarity: 100 }));
    expect(await sim.audit()).not.toContainEqual(expect.objectContaining({ kind: 'rp', action: 'would-report' }));
  });
}

test('a report that began is finished although a mod approved the post meanwhile', async (fx) => {
  const { sim, again, text } = await killedAfterComment(fx);
  await sim.approve(again.id);
  await sim.advance('3m');
  expect(sim.actions(again.id)).toEqual(REPORT(text));
  expect(await recordOf(sim, again.id)).toMatchObject({ repost: { status: 'done' }, items: { rp: { action: 'report', reported: true } } });
});

test('a removal that began stops when a mod approved the post meanwhile: no lock, no removal (the mod wins, as finishRemoval of new:)', async (fx) => {
  const { sim, again } = await killedAfterComment(fx, { repostReportOnly: false });
  await sim.approve(again.id);
  await sim.advance('3m');
  expect(types(sim.actions(again.id))).toEqual(['comment']);
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: again.id, kind: 'rp', evt: 'skip', reason: 'approved' }));
});

test('a removal that began is finished when the repost mode goes to dry-run at the retry: the lock and the removal are made', async (fx) => {
  const { sim, inst, again, text } = await killedAfterComment(fx, { repostReportOnly: false });
  inst.set({ repostMode: 'dry-run' });
  await sim.advance('3m');
  expect(sim.actions(again.id)).toEqual(REMOVAL(text));
  expect(await recordOf(sim, again.id)).toMatchObject({ repost: { status: 'done' }, items: { rp: { action: 'remove', removed: true } } });
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: again.id, kind: 'rp', evt: 'repost', action: 'remove' }));
});

test('a restarted item that is killed 3 times after its comment removes the comment, and the post stays (its decision is the new one, a report)', async (fx) => {
  const { sim } = repostSim(fx, { flairRules: 'Free: skip\nDesktop: horizontal' });
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN], flair: 'Free' });
  await sim.advance('2m'); // the first run only stores the post: its action is none
  expect((await recordOf(sim, again.id))?.items.rp).toMatchObject({ action: 'none' });
  await sim.setFlair(again.id, 'Desktop'); // the post is checked now: the item starts again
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
  expect(await reddit.getPostById(again.id)).toMatchObject({ removed: false, locked: false });
  expect(await recordOf(sim, again.id)).toMatchObject({ repost: { status: 'error' }, items: { rp: { kills: 3, action: 'report', commentRemoved: true } } });
});
