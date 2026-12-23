// A kill after Reddit removed the post, before the app wrote it down: the retry of `src:` and `rp:` takes the removal for its own, and does not
// skip the post as removed by someone else (`new:` has this test in removal.test.ts).
import { reddit } from '@devvit/web/server';
import { expect, vi } from 'vitest';
import type { Sim } from '../sim/sim';
import type { Post } from '../sim/world';
import { deferred, test, type Fx } from './helpers';
import { repostSim, VALLEY, VALLEY_AGAIN } from './repostSupport';

const STEPS = ['comment', 'distinguish', 'lock', 'remove'];
const types = (sim: Sim, post: Post) => sim.actions(post.id).map(({ type }) => type);

/** A source removal at its deadline, or the removal of a repost: due, and no tick yet. */
async function due(fx: Fx, kind: 'src' | 'rp') {
  const { sim } = repostSim(fx, kind === 'src' ? { sourceComment: true, sourceHours: 1 } : { repostReportOnly: false });
  const first = await sim.submit({ images: [VALLEY] });
  if (kind === 'rp') {
    await sim.advance('2m');
    return { sim, post: await sim.submit({ images: [VALLEY_AGAIN] }) };
  }
  await sim.advance('59m');
  await sim.advance('1m', { only: [] });
  return { sim, post: first };
}

for (const [kind, evt] of [['src', 'decision'], ['rp', 'repost']] as const) {
  test(`${kind}: a removal that is killed after Reddit did it: the retry makes no second removal, and the audit says remove`, async (fx) => {
    const { sim, post } = await due(fx, kind);
    const load = reddit.getPostById.bind(reddit);
    const dying = deferred();
    vi.spyOn(reddit, 'getPostById').mockImplementation(async (id) => {
      const found = await load(id);
      const remove = found.remove.bind(found);
      found.remove = async (...args: Parameters<typeof remove>) => {
        await remove(...args);
        dying.resolve();
        return new Promise<void>(() => undefined); // the answer never comes
      };
      return found;
    });
    void sim.runJob('tick');
    await dying.promise;
    vi.mocked(reddit.getPostById).mockRestore();
    expect(types(sim, post)).toEqual(STEPS);
    await sim.advance('3m');
    expect(types(sim, post)).toEqual(STEPS);
    const entries = ((await sim.audit()) as { kind: string; postId: string; evt: string; action?: string }[]).filter((e) => e.kind === kind && e.postId === post.id);
    expect(entries).toEqual([expect.objectContaining({ evt, action: 'remove' })]);
  });
}
