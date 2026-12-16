// Shared parts of the repost flow tests (plan 7.4, 3.1): a fake image host, fixture images, and the comment of a repost.
import { redis } from '@devvit/web/server';
import { expect } from 'vitest';
import { app } from '../../src/server/app';
import { A5 } from '../core/appendix';
import { fixture } from '../image/helpers';
import { createCdn } from '../sim/cdn';
import { manifest31 } from '../sim/manifest31';
import { createSim, type Sim } from '../sim/sim';
import type { Post } from '../sim/world';
import { SUB, type Fx } from './helpers';

/** An image of test/fixtures/images for `sim.submit`: the fake image host serves `bytes` at its URL. The fixtures are 640x360 unless said. */
export const image = (name: string, width = 640, height = 360) => ({ width, height, bytes: fixture(name) });
export const VALLEY = image('base-valley.jpg');
/** The same picture, recompressed: at the defaults a stage-3 similarity of 100. */
export const VALLEY_AGAIN = image('edit-recompress.jpg');

/** A world with the fake image host and one installation in enforce mode, with the repost check in enforce mode (report only, the default). */
export function repostSim(fx: Fx, settings: Record<string, string | number | boolean> = {}) {
  const cdn = createCdn();
  const sim = createSim(app, fx, { cdn, manifest: manifest31 }); // the repost settings and the delete trigger are not in devvit.json yet
  const inst = sim.install(SUB, { mode: 'enforce', repostMode: 'enforce', ...settings });
  expect(sim.unrouted(), 'the app serves each endpoint of the 3.1 manifest').toEqual([]);
  return { sim, cdn, inst };
}

/** The URL of the 320 px image that Reddit gives for the first image of a post. */
export const thumbnailUrl = (post: Post) => `https://preview.redd.it/${post.cover!.url.split('/').pop()}?width=320&auto=webp&s=0`;

/** Makes the app read the original of a single image: the thumbnail of the post shows another file, as for the later images of a gallery. */
export const originalOnly = (sim: Sim, { id }: Post) => void (sim.world.posts.get(id)!.cover = { url: 'https://i.redd.it/other.jpg', width: 640, height: 360, status: 1 });

/** The keys of the repost index and its delete records that the app wrote and that still exist (plan 5.5). */
export const indexKeys = async (sim: Sim) => (await sim.keys()).filter(({ key }) => /^(sig|sigidx|th|gone):/.test(key));

/** The fields of the hash of week 2026-50 (Mon 2026-12-07): `postId:n` to its value. */
export async function hashOf(sim: Sim): Promise<Record<string, string>> {
  const entry = (await indexKeys(sim)).find(({ key }) => key === 'sig:2026-50');
  expect(entry, 'the hash of week 2026-50').toBeDefined();
  return JSON.parse(entry!.text) as Record<string, string>;
}

export const queued = async () => (await redis.zRange('due', 0, -1, { by: 'rank' })).map(({ member }) => member);

/** The calls of a report (plan R9): the comment, its sticky, the removal of the comment, the report. */
export const REPORT = (text: string) => [
  { type: 'comment', commentId: expect.any(String), text },
  { type: 'distinguish', commentId: expect.any(String), sticky: true },
  { type: 'removeComment', commentId: expect.any(String), spam: false },
  { type: 'report', reason: 'Submission flagged for manual review (see comment)' },
];

/**
 * The comment of a repost: L Appendix A5 with the facts of the test in place of its invented ones. `certainty` is the similarity as the
 * message writes it, `age` the age of the match.
 */
export const repostComment = (m: { newUrl: string; matchId: string; matchUrl: string; age: string; certainty: string }) =>
  A5.replace('https://i.redd.it/new.png', m.newUrl)
    .replaceAll('1abcde', m.matchId)
    .replace('https://i.redd.it/old.png', m.matchUrl)
    .replace('2 months ago', m.age)
    .replace('87.65%', m.certainty);
