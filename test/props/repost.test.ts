// Plan 7.4 "Properties" (the 3.1 subset): random sequences of events with the repost flows (`rp:` and `del:`) keep the invariants. The seed rules are
// those of sequences.test.ts: a fixed seed here, AWB_PROPS_SEED for another one, AWB_PROPS_RUNS for more or fewer runs. heph runs 200 runs in 4
// parts with 4 fixed seeds (BUILD): a part of 25 can have no decision of the repost check, and then fails. A failure prints the seed, the path and the shrunk sequence.
import { reddit } from '@devvit/web/server';
import * as fc from 'fast-check';
import { expect, vi } from 'vitest';
import { HOUR, test, type Fx } from '../flows/helpers';
import { image, repostSim } from '../flows/repostSupport';
import type { Delivery, Sim } from '../sim/sim';
import type { Post } from '../sim/world';

const SEED = Number(process.env.AWB_PROPS_SEED ?? 20261122);
const RUNS = Number(process.env.AWB_PROPS_RUNS ?? 100);

const MODES = ['off', 'dry-run', 'enforce'] as const;
type Mode = (typeof MODES)[number];

// Pictures 0 to 3 are two files of one picture (a recompressed copy is a repost), 4 is another picture, 5 is below the size limit of the quick rules.
const PICTURES = [image('base-valley.jpg'), image('edit-recompress.jpg'), image('base-valley.jpg'), image('edit-recompress.jpg'), image('t1-a.jpg'), { width: 500, height: 300 }];
const SETTINGS = { repostReportOnly: true, flairRules: 'Free: skip\nDesktop: horizontal', resolutionBad: true, minHorizontal: '600x300' };

const delivery = fc.constantFrom<Delivery>('once', 'duplicate', 'reorder', 'drop');
const post = fc.nat(30); // an earlier post, by its place in the list
const flair = fc.constantFrom<string | undefined>('Free', 'Desktop', 'Other', undefined);
const picture = fc.nat(PICTURES.length - 1);
const command = fc.oneof(
  { weight: 8, arbitrary: fc.record({ t: fc.constant('submit' as const), picture, flair, author: fc.constantFrom('alice', 'bob'), delivery }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('filter' as const), picture, sendDelete: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('remove' as const), post, delivery }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('delete' as const), post, delivery }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('approve' as const), post }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('flair' as const), post, flair, delivery }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('mode' as const), mode: fc.constantFrom(...MODES) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('repostMode' as const), mode: fc.constantFrom(...MODES) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('reportOnly' as const), on: fc.boolean() }) },
  // Reddit fails once: the next read of a post, or the next comment.
  { weight: 1, arbitrary: fc.record({ t: fc.constant('fail' as const), what: fc.constantFrom('getPostById', 'submitComment') }) },
  { weight: 8, arbitrary: fc.record({ t: fc.constant('advance' as const), minutes: fc.constantFrom(1, 2, 3, 5) }) },
);
const mode = fc.constantFrom<Mode>('enforce', 'enforce', 'dry-run', 'off');
const scenario = fc.record({ mode, repostMode: mode, commands: fc.array(command, { minLength: 4, maxLength: 18 }) });
type Scenario = typeof scenario extends fc.Arbitrary<infer S> ? S : never;

type Entry = { postId: string; kind: string; evt: string; action?: string };
const REMOVAL = 'comment,distinguish,lock,remove';
const REPORT = 'comment,distinguish,removeComment,report';

/** The posts that the app must leave alone: approved, deleted by the author, or removed by someone else (a filter keeps a post open). */
const closed = (sim: Sim) =>
  new Set<string>(
    [...sim.world.posts.values()]
      .filter((p) => p.approved || p.deleted || ((p.removed || p.spam) && p.removedBy !== sim.world.app.name.toLowerCase() && p.removedByCategory !== 'automod_filtered'))
      .map((p) => p.id),
  );

/** One run: the commands, then enough time for all the work; the invariants hold after each step and at the end. */
async function run(fx: Fx, { mode: first, repostMode: firstRepost, commands }: Scenario) {
  vi.restoreAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined); // an injected failure is logged as an error
  const { sim, inst } = repostSim(fx, { ...SETTINGS, mode: first, repostMode: firstRepost });
  let modeNow: Mode = first;
  let repostModeNow: Mode = firstRepost;
  const posts: Post[] = [];
  const deletedByAuthor = new Set<string>(); // the delete event of each of these was delivered
  let seen = 0;
  try {
    // No mutation in dry-run or off (the report and the removal of its comment also need the repost mode); none on a post that was approved, deleted
    // or removed by someone else before the step.
    const step = async (change: () => Promise<unknown>) => {
      const before = closed(sim);
      await change();
      for (const action of sim.world.actions.slice(seen)) {
        expect(before.has(action.postId), `${action.type} on ${action.postId}, which was closed before`).toBe(false);
        expect(modeNow, `${action.type} on ${action.postId} while the mode is ${modeNow}`).toBe('enforce');
        if (action.type === 'report' || action.type === 'removeComment') expect(repostModeNow, `${action.type} on ${action.postId} while the repost mode is ${repostModeNow}`).toBe('enforce');
      }
      seen = sim.world.actions.length;
    };
    for (const cmd of commands) {
      await step(async () => {
        if (cmd.t === 'submit') posts.push(await sim.submit({ author: cmd.author, flair: cmd.flair, images: [PICTURES[cmd.picture]!], delivery: cmd.delivery }));
        else if (cmd.t === 'filter') posts.push(await sim.automodFilter({ images: [PICTURES[cmd.picture]!], sendDelete: cmd.sendDelete }));
        else if (cmd.t === 'mode') {
          inst.set({ mode: cmd.mode });
          modeNow = cmd.mode;
        } else if (cmd.t === 'repostMode') {
          inst.set({ repostMode: cmd.mode });
          repostModeNow = cmd.mode;
        } else if (cmd.t === 'reportOnly') inst.set({ repostReportOnly: cmd.on });
        else if (cmd.t === 'advance') await sim.advance(`${cmd.minutes}m`);
        else if (cmd.t === 'fail') vi.spyOn(reddit, cmd.what).mockRejectedValueOnce(new Error('HTTP 500'));
        else if (posts.length > 0) {
          const target = posts[cmd.post % posts.length]!;
          if (cmd.t === 'remove') await sim.modRemove(target.id, { delivery: cmd.delivery });
          else if (cmd.t === 'delete') {
            await sim.userDelete(target.id, { delivery: cmd.delivery });
            if (cmd.delivery !== 'drop') deletedByAuthor.add(target.id);
          } else if (cmd.t === 'approve') await sim.approve(target.id);
          else await sim.setFlair(target.id, cmd.flair, { delivery: cmd.delivery });
        }
      });
    }
    // Time for the held events, the sweep, the queue and the retries; the health job runs on the result.
    await step(async () => {
      await sim.advance('6m');
      vi.setSystemTime(Date.now() + 2 * HOUR);
      await sim.advance('45m');
      await sim.runJob('health');
    });

    const keys = await sim.keys();
    const audit = (await sim.audit()) as Entry[];
    // No key without a TTL except the queue and the health hash.
    for (const { key, expiresAt } of keys) expect(expiresAt !== undefined || key === 'due' || key === 'health', `${key} has no TTL`).toBe(true);
    for (const p of posts) {
      // Each post gets no call, one removal or one report; the action has one audit entry.
      const types = sim.actions(p.id).map(({ type }) => type).join();
      expect(types === '' || types === REMOVAL || types === REPORT, `${p.id}: ${types}`).toBe(true);
      const acted = audit.filter((e) => e.postId === p.id && (e.evt === 'decision' || e.evt === 'repost') && (e.action === 'remove' || e.action === 'report')).length;
      expect(acted, `${p.id}: audit entries of its action (${types})`).toBe(types === '' ? 0 : 1);
    }
    // AC18 and D10: no data without its list `sigidx`, and no data of a post that its author deleted (the event came).
    const lists = new Set(keys.filter(({ key }) => key.startsWith('sigidx:')).map(({ key }) => key.slice('sigidx:'.length)));
    const fields = keys.filter(({ key }) => key.startsWith('sig:')).flatMap(({ text }) => Object.keys(JSON.parse(text) as Record<string, string>));
    for (const field of fields) expect(lists.has(field.slice(0, field.lastIndexOf(':'))), `hash field ${field} has no list`).toBe(true);
    for (const { key } of keys.filter(({ key }) => key.startsWith('th:'))) expect(lists.has(key.slice('th:'.length, key.lastIndexOf(':'))), `${key} has no list`).toBe(true);
    for (const id of deletedByAuthor) {
      expect(lists.has(id), `${id} was deleted by its author but has a list`).toBe(false);
      expect(fields.some((field) => field.startsWith(`${id}:`)), `${id} was deleted by its author but has a hash field`).toBe(false);
      expect(keys.some(({ key }) => key.startsWith(`th:${id}:`)), `${id} was deleted by its author but has a thumbnail`).toBe(false);
    }
    // Liveness: the `rp:` item of a post that nothing closed ended with a status.
    const stillClosed = closed(sim);
    for (const p of posts) {
      const stored = keys.find(({ key }) => key === `post:${p.id}`);
      if (!stored || stillClosed.has(p.id)) continue;
      const rec = JSON.parse(stored.text) as { items: Record<string, unknown>; repost?: { status?: string } };
      if (rec.items.rp) expect(rec.repost?.status, `${p.id}: the rp: item did not end`).toBeDefined();
    }
    return {
      indexed: fields.length > 0,
      deleted: deletedByAuthor.size > 0,
      decided: audit.some(({ evt, action }) => evt === 'repost' && action !== undefined && action !== 'none'),
    };
  } finally {
    await inst.redis.clear(); // as in sequences.test.ts: one run leaves few keys, and the store is shared by all runs
  }
}

test('random sequences with the repost flows keep the invariants', { timeout: 180_000 }, async (fx) => {
  const seen = { runs: 0, indexed: 0, deleted: 0, decided: 0 };
  await fc.assert(
    fc.asyncProperty(scenario, async (input) => {
      const result = await run(fx, input);
      seen.runs += 1;
      seen.indexed += result.indexed ? 1 : 0;
      seen.deleted += result.deleted ? 1 : 0;
      seen.decided += result.decided ? 1 : 0;
    }),
    { numRuns: RUNS, seed: SEED },
  );
  process.stderr.write(`props (repost): seed ${SEED}, ${JSON.stringify(seen)}\n`);
  // The property is not empty: many runs store images, many have a post that its author deleted, and some have a decision of the repost check.
  expect(seen.runs).toBe(RUNS);
  expect(seen.indexed, 'runs with stored images').toBeGreaterThan(RUNS / 10);
  expect(seen.deleted, 'runs with a delete of an author').toBeGreaterThan(RUNS / 10);
  expect(seen.decided, 'runs with a decision of the repost check').toBeGreaterThan(0);
});
