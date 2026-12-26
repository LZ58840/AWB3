// Plan 5.3 "No second comment", 5.4 step 8 and the rule of `finishRemoval` for the repost item: a removal that began (its comment is on the post)
// is finished as it was decided, whatever the mode and the settings are at the retry (a mod approval stops a removal that is not done yet), because a comment that says "removed" must
// have its removal. A report that was not made left nothing on the post, so it is decided again. An item that starts again decides again too: the none of its first run does not stay.
import { reddit } from '@devvit/web/server';
import { expect, vi } from 'vitest';
import { deferred, infoText, killAt, recordOf, REMOVAL, test, type Fx } from './helpers';
import { repostComment, repostSim, VALLEY, VALLEY_AGAIN } from './repostSupport';

const types = (calls: { type: string }[]) => calls.map(({ type }) => type);

/** A removal that began and was killed in its distinguish call: the comment is on the post, and nothing else was done. */
async function killedAfterComment(fx: Fx) {
  const { sim, inst } = repostSim(fx, { repostReportOnly: false });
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
test('a removal that began stops when a mod approved the post meanwhile: no lock, no removal (the mod wins, as finishRemoval of new:)', async (fx) => {
  const { sim, again } = await killedAfterComment(fx);
  await sim.approve(again.id);
  await sim.advance('3m');
  expect(types(sim.actions(again.id))).toEqual(['comment']);
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: again.id, kind: 'rp', evt: 'skip', reason: 'approved' }));
});

test('a removal that began is finished when the repost mode goes to dry-run at the retry: the lock and the removal are made', async (fx) => {
  const { sim, inst, again, text } = await killedAfterComment(fx);
  inst.set({ repostMode: 'dry-run' });
  await sim.advance('3m');
  expect(sim.actions(again.id)).toEqual(REMOVAL(text));
  expect(await recordOf(sim, again.id)).toMatchObject({ repost: { status: 'done' }, items: { rp: { action: 'remove', removed: true } } });
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: again.id, kind: 'rp', evt: 'repost', action: 'remove' }));
});

/** A report that was killed in its call, before Reddit had it: nothing is on the post. */
async function killedBeforeReport(fx: Fx) {
  const { sim, inst } = repostSim(fx);
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  const killed = killAt(reddit, 'report');
  void sim.runJob('tick');
  await killed;
  return { sim, inst, again };
}

test('a report that was not made, then the repost mode goes to dry-run: no report, and the audit says would-report', async (fx) => {
  const { sim, inst, again } = await killedBeforeReport(fx);
  inst.set({ repostMode: 'dry-run' });
  await sim.advance('3m');
  expect(sim.actions(again.id)).toEqual([]);
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: again.id, kind: 'rp', evt: 'repost', action: 'would-report', similarity: 100 }));
  expect(await sim.audit()).not.toContainEqual(expect.objectContaining({ kind: 'rp', action: 'report' }));
});

test('a report that was not made, then the repost check goes off: no report, and "AWB: explain" shows none', async (fx) => {
  const { sim, inst, again } = await killedBeforeReport(fx);
  inst.set({ repostMode: 'off' });
  await sim.advance('3m');
  expect(sim.actions(again.id)).toEqual([]);
  expect((await recordOf(sim, again.id))?.repost?.status).toBe('skipped:repost-off');
  expect(infoText(await sim.menu('AWB: explain', { postId: again.id }))).toContain('\nrp: 2 leases, 1 kill, 0 errors, 0 fetch errors\n');
});

test('a report that was not made, then a mod approves the post: no report, and the post is only stored', async (fx) => {
  const { sim, again } = await killedBeforeReport(fx);
  await sim.approve(again.id);
  await sim.advance('3m');
  expect(sim.actions(again.id)).toEqual([]);
  expect((await recordOf(sim, again.id))?.repost?.status).toBe('indexed');
});

test('a restarted item that is killed 3 times in its report call: no comment, no report, the post stays, and the none of the first run is gone', async (fx) => {
  const { sim } = repostSim(fx, { flairRules: 'Free: skip\nDesktop: horizontal' });
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN], flair: 'Free' });
  await sim.advance('2m'); // the first run only stores the post: its action is none
  expect((await recordOf(sim, again.id))?.items.rp).toMatchObject({ action: 'none' });
  await sim.setFlair(again.id, 'Desktop'); // the post is checked now: the item starts again
  for (let attempt = 0; attempt < 3; attempt++) {
    const killed = killAt(reddit, 'report');
    void sim.runJob('tick');
    await killed;
    await sim.advance('2m', { only: [] }); // the lock and the lease run out
  }
  await sim.runJob('tick'); // this lease finds the 3rd kill
  expect(sim.actions(again.id)).toEqual([]);
  expect(await reddit.getPostById(again.id)).toMatchObject({ removed: false, locked: false });
  const rec = await recordOf(sim, again.id);
  expect(rec).toMatchObject({ repost: { status: 'error' }, items: { rp: { kills: 3 } } });
  expect(rec?.items.rp?.action).toBeUndefined();
});
