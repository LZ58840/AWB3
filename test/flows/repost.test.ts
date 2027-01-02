// Plan 5.4 `rp:` and 7.4 "3.1 repost": the repost flow through the simulator, with real image bytes from the fake image host. A first post is
// stored; a later post that looks like it is reported (report only, the default), or removed (report only off, a match at the removal limit).
import { reddit, redis } from '@devvit/web/server';
import { expect, vi } from 'vitest';
import { decodeGray } from '../../src/core/image/decode';
import { encodeSignature, encodeThumbnail, prepare, rendition, signature, thumbnail } from '../../src/core/image/features';
import { T0 } from '../sim/clock';
import { DAY, recordOf, REMOVAL, test } from './helpers';
import { hashOf, image, indexKeys, queued, REPORT, repostComment, repostSim, thumbnailUrl, VALLEY, VALLEY_AGAIN } from './repostSupport';

/** The end of week 2026-50 (Mon 2026-12-14), 6 months and 2 weeks later: the end of every hash key of a post of 2026-12-08 (plan 5.4 step 5). */
const END = Date.UTC(2027, 5, 28);

test('an image post gets an `rp:` item when repostMode is on and none when it is off: without the setting the check does nothing', async (fx) => {
  const { sim, cdn, inst } = repostSim(fx, { repostMode: 'off' });
  const off = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  expect((await recordOf(sim, off.id))?.status).toBe('done');
  expect((await recordOf(sim, off.id))?.items.rp).toBeUndefined();
  expect(cdn.requests).toEqual([]);
  expect(await indexKeys(sim)).toEqual([]);
  inst.set({ repostMode: 'dry-run' });
  const on = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  expect((await recordOf(sim, on.id))?.items.rp).toMatchObject({ leases: 1, open: false });
  expect(cdn.requests).toEqual([{ url: thumbnailUrl(on), accept: 'image/jpeg' }]); // the 320 px image of Reddit, as JPEG or PNG
  expect(await queued()).toEqual([]);
});

test('the first image post is stored: the list of its keys, its hash and its thumbnail, all until the end of its week plus the months', async (fx) => {
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const keys = Object.fromEntries((await indexKeys(sim)).map((entry) => [entry.key, entry]));
  const gray = prepare(rendition(decodeGray(VALLEY.bytes)));
  expect(Object.keys(keys).sort()).toEqual(['sig:2026-50', `sigidx:${post.id}`, `th:${post.id}:1`]);
  expect(keys[`sigidx:${post.id}`]).toMatchObject({ text: '2026-50:1', expiresAt: END });
  expect(JSON.parse(keys['sig:2026-50']!.text)).toEqual({ [`${post.id}:1`]: `${T0}:${encodeSignature(signature(gray))}` });
  expect(keys['sig:2026-50']!.expiresAt).toBe(END);
  expect(keys[`th:${post.id}:1`]).toMatchObject({ text: encodeThumbnail(thumbnail(gray)), expiresAt: END });
  expect(await recordOf(sim, post.id)).toMatchObject({ status: 'done', firstRepostMode: 'enforce', repost: { status: 'done', next: 1, matches: [] } });
});

test('a re-upload of an earlier post is reported with one call: the reason names the earlier post and the similarity, and AWB writes no comment', async (fx) => {
  const { sim } = repostSim(fx);
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  await sim.advance('3h', { only: [] });
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('2m');
  expect(sim.actions(again.id)).toEqual(REPORT(first));
  expect(sim.actions(first.id)).toEqual([]);
  expect(await sim.audit()).toContainEqual(
    expect.objectContaining({ postId: again.id, kind: 'rp', evt: 'repost', mode: 'enforce', rules: ['repost'], action: 'report', similarity: 100 }),
  );
  expect(await recordOf(sim, again.id)).toMatchObject({
    status: 'done',
    items: { rp: { action: 'report', rules: ['repost'], reported: true } },
    repost: { status: 'done', matches: [{ n: 1, matchPostId: first.id, matchN: 1, matchCreatedAt: T0, gate: 0, variant: 'identity', changedTiles: 0, largestBlock: 0, similarity: 100 }] },
  });
});

test('report only off: a match at the removal limit is removed with the repost section; the quick rules and the repost section are one comment', async (fx) => {
  const { sim } = repostSim(fx, { repostReportOnly: false });
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('2m');
  const text = repostComment({ newUrl: again.gallery[0]!.url, matchId: first.id.slice(3), matchUrl: first.gallery[0]!.url, age: '2 minutes ago', certainty: '100.00%' });
  expect(sim.actions(again.id)).toEqual(REMOVAL(text));
  expect(await recordOf(sim, again.id)).toMatchObject({ items: { rp: { action: 'remove', removed: true, locked: true } } });
});

test('a match below the removal limit is only reported, also when report only is off (D14): a changed block of 3 tiles is 95.31%', async (fx) => {
  const { sim } = repostSim(fx, { repostReportOnly: false });
  const first = await sim.submit({ images: [image('t6-a.jpg')] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [image('t6-b.jpg')] });
  await sim.advance('2m');
  expect(sim.actions(again.id)).toEqual(REPORT(first, 95));
  expect((await recordOf(sim, again.id))?.repost?.matches).toEqual([expect.objectContaining({ similarity: 95.3125, changedTiles: 3, largestBlock: 3 })]);
});

test('a gallery with two matches is reported once: the reason names the best match, not the first, and says 1 more', async (fx) => {
  const { sim } = repostSim(fx);
  await sim.submit({ images: [image('t6-a.jpg')] });
  const best = await sim.submit({ images: [VALLEY] });
  await sim.advance('3m');
  const again = await sim.submit({ images: [image('t6-b.jpg'), VALLEY_AGAIN] }); // 95.31% and 100%
  await sim.advance('3m');
  expect(sim.actions(again.id)).toEqual(REPORT(best, 100, 1));
});

test('a report that Reddit answers with errors is in the app log, because the client does not throw for them; there is no second try', async (fx) => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const { sim } = repostSim(fx);
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const report = vi.spyOn(reddit, 'report').mockResolvedValueOnce({ json: { errors: ['ALREADY_REPORTED'] } });
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('2m');
  const lines = log.mock.calls.map(([line]) => JSON.parse(String(line)) as object);
  expect(lines).toContainEqual(expect.objectContaining({ evt: 'report-errors', postId: again.id, kind: 'rp', reason: 'ALREADY_REPORTED' }));
  await sim.advance('20m');
  expect(report).toHaveBeenCalledTimes(1);
  expect(await recordOf(sim, again.id)).toMatchObject({ repost: { status: 'done' }, items: { rp: { reported: true, errors: 0 } } });
});

test('each image of a gallery has its own match: the comment of a removal names the new image and the old image of each', async (fx) => {
  const { sim } = repostSim(fx, { repostReportOnly: false });
  const first = await sim.submit({ images: [VALLEY, image('t1-a.jpg')] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [image('t1-a.jpg'), VALLEY_AGAIN] }); // the images in the other order
  await sim.advance('2m');
  const id = first.id.slice(3);
  const line = (n: number, newUrl: string, matchUrl: string) => `\n\n\t\t- [Image #${n}](${newUrl}) matched submission [${id}](https://redd.it/${id}) (2 minutes ago, [100.00% certainty](${matchUrl}))`;
  const template = repostComment({ newUrl: 'NEW', matchId: id, matchUrl: 'OLD', age: '2 minutes ago', certainty: '100.00%' });
  expect(template).toContain(line(1, 'NEW', 'OLD')); // the helper writes the line of the legacy text
  const [new1, new2] = [again.gallery[0]!.url, again.gallery[1]!.url];
  const [old1, old2] = [first.gallery[0]!.url, first.gallery[1]!.url];
  expect(sim.actions(again.id)).toEqual(REMOVAL(template.replace(line(1, 'NEW', 'OLD'), line(1, new1, old2) + line(2, new2, old1))));
  expect((await recordOf(sim, again.id))?.repost?.matches).toEqual([
    expect.objectContaining({ n: 1, matchN: 2, similarity: 100 }),
    expect.objectContaining({ n: 2, matchN: 1, similarity: 100 }),
  ]);
});

test('the report limit is a setting: a limit of 100 turns the 3-tile pair (95.3125) into no match', async (fx) => {
  const { sim } = repostSim(fx, { repostReportAt: 100, repostRemoveAt: 100, repostReportOnly: false });
  await sim.submit({ images: [image('t6-a.jpg')] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [image('t6-b.jpg')] });
  await sim.advance('2m');
  expect(sim.actions(again.id)).toEqual([]);
  expect(await recordOf(sim, again.id)).toMatchObject({ repost: { status: 'done', matches: [] } });
});

test('the removal limit is a setting: a limit of 95 turns the 3-tile pair (95.3125, the only match in the index) into a removal; the months are in the text', async (fx) => {
  const { sim } = repostSim(fx, { repostRemoveAt: 95, repostReportOnly: false, repostMonths: 3 });
  const first = await sim.submit({ images: [image('t6-a.jpg')] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [image('t6-b.jpg')] });
  await sim.advance('2m');
  const text = repostComment({ newUrl: again.gallery[0]!.url, matchId: first.id.slice(3), matchUrl: first.gallery[0]!.url, age: '2 minutes ago', certainty: '95.31%' }).replace(
    'submitted in the last 6 months.',
    'submitted in the last 3 months.',
  );
  expect(sim.actions(again.id)).toEqual(REMOVAL(text));
  expect((await recordOf(sim, again.id))?.repost?.matches).toEqual([expect.objectContaining({ matchPostId: first.id, similarity: 95.3125 })]);
});

test('the same background with another character is no match: no call, and the item says so', async (fx) => {
  const { sim } = repostSim(fx, { repostReportOnly: false });
  await sim.submit({ images: [image('t1-a.jpg')] });
  await sim.advance('2m');
  const other = await sim.submit({ images: [image('t1-b.jpg')] });
  await sim.advance('2m');
  expect(sim.actions(other.id)).toEqual([]);
  expect(await recordOf(sim, other.id)).toMatchObject({ repost: { status: 'done', matches: [] } });
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: other.id, kind: 'rp', evt: 'repost', rules: [], action: 'none' }));
});

test('the images of one gallery never match each other', async (fx) => {
  const { sim } = repostSim(fx, { repostReportOnly: false });
  const gallery = await sim.submit({ images: [VALLEY, VALLEY_AGAIN] });
  await sim.advance('2m');
  expect(sim.actions(gallery.id)).toEqual([]);
  expect(Object.keys(await hashOf(sim)).sort()).toEqual([`${gallery.id}:1`, `${gallery.id}:2`]);
  expect(await recordOf(sim, gallery.id)).toMatchObject({ repost: { status: 'done', next: 2, matches: [] } });
});

test('a newer post is never a candidate: the older post, checked late, does not match the newer one that is already stored', async (fx) => {
  const { sim, cdn } = repostSim(fx, { repostReportOnly: false });
  const older = await sim.submit({ images: [VALLEY] });
  cdn.fail(older.gallery[0]!.url, 'notFound'); // the older post cannot be fetched at first: the newer one is stored before it
  await sim.advance('30s');
  const newer = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('30s'); // the tick of minute 1: the older post waits 60 s, the newer one is stored
  expect(Object.keys(await hashOf(sim))).toEqual([`${newer.id}:1`]);
  cdn.serve(older.gallery[0]!.url, VALLEY.bytes);
  await sim.advance('2m');
  expect(sim.actions(older.id)).toEqual([]);
  expect(sim.actions(newer.id)).toEqual([]);
  expect(await recordOf(sim, older.id)).toMatchObject({ repost: { status: 'done', matches: [] } });
});

test('a match whose post was removed is dropped for this search: no action, no delete flow, and the signatures stay (D10)', async (fx) => {
  const { sim } = repostSim(fx, { repostReportOnly: false });
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  await sim.modRemove(first.id, { delivery: 'drop' }); // the PostDelete never arrives
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('2m');
  expect(sim.actions(again.id)).toEqual([]);
  expect(await recordOf(sim, again.id)).toMatchObject({ repost: { status: 'done', matches: [] } });
  expect(await queued()).toEqual([]); // a removal is no reason for the delete flow: only a delete of the author is
  const keys = (await indexKeys(sim)).map(({ key }) => key).sort();
  expect(keys).toEqual(['sig:2026-50', `sigidx:${again.id}`, `sigidx:${first.id}`, `th:${again.id}:1`, `th:${first.id}:1`].sort());
});

test('a removed copy does not hide the alive original: the best 10 matches of an image are kept, and the best alive one is used (D10 keeps the hash of a removed post)', async (fx) => {
  const { sim } = repostSim(fx, { repostReportOnly: false });
  const original = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const copy = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('3m'); // the app removes the copy, a repost of the original; the hash of the copy stays
  expect(sim.actions(copy.id).map(({ type }) => type)).toEqual(['comment', 'distinguish', 'lock', 'remove']);
  const again = await sim.submit({ images: [VALLEY_AGAIN] }); // the same file as the removed copy: the copy is its nearest match
  await sim.advance('2m');
  const text = repostComment({ newUrl: again.gallery[0]!.url, matchId: original.id.slice(3), matchUrl: original.gallery[0]!.url, age: '5 minutes ago', certainty: '100.00%' });
  expect(sim.actions(again.id)).toEqual(REMOVAL(text));
  expect((await recordOf(sim, again.id))?.repost?.matches).toEqual([expect.objectContaining({ n: 1, matchPostId: original.id })]);
  expect(await queued()).toEqual([]); // the removed copy is dropped for this check; it is no reason for the delete flow
});

test('a match whose post the author deleted, with its delete missed, is dropped too', async (fx) => {
  const { sim } = repostSim(fx);
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  await sim.userDelete(first.id, { delivery: 'drop' });
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('2m');
  expect(sim.actions(again.id)).toEqual([]);
  expect(await queued()).toEqual([]);
  expect((await indexKeys(sim)).find(({ key }) => key === `gone:${first.id}`)?.text).toBe('user');
});

// ---- modes

test('repost dry-run while the mode is enforce: the quick rules act, the repost check only writes would-report', async (fx) => {
  const { sim } = repostSim(fx, { repostMode: 'dry-run', resolutionBad: true, minHorizontal: '600x300' });
  await sim.submit({ images: [VALLEY] }); // 640x360 passes the size rule
  await sim.advance('2m');
  const small = await sim.submit({ images: [{ width: 500, height: 300 }] });
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('2m');
  expect(sim.actions(small.id).map(({ type }) => type)).toEqual(['comment', 'distinguish', 'lock', 'remove']);
  expect(sim.actions(again.id)).toEqual([]);
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: again.id, kind: 'rp', evt: 'repost', mode: 'dry-run', action: 'would-report' }));
  expect(await sim.audit()).not.toContainEqual(expect.objectContaining({ kind: 'rp', action: 'report' }));
});

test('repost dry-run: no call changes Reddit, and the audit says would-report with the similarity', async (fx) => {
  const { sim } = repostSim(fx, { repostMode: 'dry-run' });
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('2m');
  expect(sim.actions(again.id)).toEqual([]);
  expect(await sim.audit()).toContainEqual(
    expect.objectContaining({ postId: again.id, kind: 'rp', evt: 'repost', mode: 'dry-run', rules: ['repost'], action: 'would-report', similarity: 100 }),
  );
  expect(await recordOf(sim, again.id)).toMatchObject({ firstRepostMode: 'dry-run', items: { rp: { action: 'would-report' } } });
});

test('repost dry-run with report only off: a match at the removal limit is would-remove', async (fx) => {
  const { sim } = repostSim(fx, { repostMode: 'dry-run', repostReportOnly: false });
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('2m');
  expect(sim.actions(again.id)).toEqual([]);
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: again.id, kind: 'rp', evt: 'repost', action: 'would-remove' }));
});

test('the mode caps the repost mode: mode dry-run with repostMode enforce gives no action', async (fx) => {
  const { sim } = repostSim(fx, { mode: 'dry-run' });
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('2m');
  expect(sim.actions(again.id)).toEqual([]);
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: again.id, kind: 'rp', mode: 'dry-run', action: 'would-report' }));
});

test('a post that the repost check first saw in dry-run gets no action when repostMode is enforce later (firstRepostMode)', async (fx) => {
  const { sim, cdn, inst } = repostSim(fx, { repostMode: 'dry-run' });
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  cdn.fail(again.gallery[0]!.url, 'notFound'); // the first lease happens in dry-run; the check ends after the mode change
  await sim.advance('1m');
  expect(await recordOf(sim, again.id)).toMatchObject({ firstRepostMode: 'dry-run', repost: { next: 0 } });
  inst.set({ repostMode: 'enforce' });
  cdn.serve(again.gallery[0]!.url, VALLEY_AGAIN.bytes);
  await sim.advance('2m');
  expect(sim.actions(again.id)).toEqual([]);
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: again.id, kind: 'rp', mode: 'dry-run', action: 'would-report' }));
});

test('the repost dry-run sees a post that the legacy bot removed as not removed, so the shadow sees what legacy saw', async (fx) => {
  const dry = repostSim(fx, { mode: 'dry-run', repostMode: 'dry-run' });
  await dry.sim.submit({ images: [VALLEY] });
  await dry.sim.advance('2m');
  const legacy = await dry.sim.submit({ images: [VALLEY_AGAIN] });
  await dry.sim.legacyAct(legacy.id, 'remove');
  await dry.sim.advance('2m');
  expect(await dry.sim.audit()).toContainEqual(expect.objectContaining({ postId: legacy.id, kind: 'rp', evt: 'repost', action: 'would-report' }));
});

test('a post that the legacy bot removed is skipped in enforce mode: not stored, not checked (its PostDelete leaves only the tombstone)', async (fx) => {
  const { sim, cdn } = repostSim(fx);
  const legacy = await sim.submit({ images: [VALLEY] });
  await sim.legacyAct(legacy.id, 'remove');
  await sim.advance('2m');
  expect(cdn.requests).toEqual([]);
  expect(await recordOf(sim, legacy.id)).toMatchObject({ status: 'skipped:removed', repost: { status: 'skipped:removed' } });
  expect((await indexKeys(sim)).map(({ key }) => key)).toEqual([`gone:${legacy.id}`]);
});

// ---- posts that are indexed but not searched (5.4 step 1)

test('an approved post and a post of a skip flair are stored but not searched', async (fx) => {
  const { sim } = repostSim(fx, { flairRules: 'Free: skip', mode: 'enforce' });
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const approved = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.approve(approved.id);
  const free = await sim.submit({ images: [VALLEY_AGAIN], flair: 'Free' });
  await sim.advance('2m');
  for (const post of [approved, free]) {
    expect(sim.actions(post.id)).toEqual([]);
    expect(await recordOf(sim, post.id)).toMatchObject({ repost: { status: 'indexed', next: 1, matches: [] } });
    expect((await indexKeys(sim)).map(({ key }) => key)).toContain(`sigidx:${post.id}`);
    expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: post.id, kind: 'rp', evt: 'repost', rules: [], action: 'none', reason: 'index-only' }));
  }
});

for (const repostReportOnly of [true, false]) {
  test(`a post that gets a skip flair while its repost check waits is stored, and not ${repostReportOnly ? 'reported' : 'removed'}`, async (fx) => {
    const { sim } = repostSim(fx, { flairRules: 'Free: skip\nDesktop: horizontal', repostReportOnly });
    await sim.submit({ images: [VALLEY] });
    await sim.advance('2m');
    const again = await sim.submit({ images: [VALLEY_AGAIN], flair: 'Desktop' });
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('fetch failed')); // `new:` passes the post; the first fetch of `rp:` fails
    await sim.runJob('tick');
    expect((await recordOf(sim, again.id))?.items.rp).toMatchObject({ fetchErrors: 1 });
    await sim.setFlair(again.id, 'Free');
    await sim.advance('3m');
    expect(sim.actions(again.id)).toEqual([]);
    expect(await recordOf(sim, again.id)).toMatchObject({ status: 'done', repost: { status: 'indexed', next: 1 } });
  });
}

test('a skip flair that is set for a short time does not end the repost check, of a single image or of a gallery whose first image was read in that time', async (fx) => {
  const { sim } = repostSim(fx, { flairRules: 'Free: skip\nDesktop: horizontal' });
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  for (const images of [[VALLEY_AGAIN], [VALLEY_AGAIN, image('t1-a.jpg')]]) {
    const again = await sim.submit({ images, flair: 'Desktop' });
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('fetch failed')); // `new:` passes the post; the first fetch of `rp:` fails
    await sim.runJob('tick');
    await sim.setFlair(again.id, 'Free');
    await sim.advance('1m');
    expect((await recordOf(sim, again.id))?.repost).toMatchObject({ next: 1, ...(images.length === 1 && { status: 'indexed' }) });
    expect(sim.actions(again.id)).toEqual([]);
    await sim.setFlair(again.id, 'Desktop');
    await sim.advance('3m');
    expect(sim.actions(again.id).map(({ type }) => type)).toEqual(['report']);
    expect((await recordOf(sim, again.id))?.repost).toMatchObject({ status: 'done', matches: expect.arrayContaining([expect.objectContaining({ n: 1 })]) });
  }

  // Two days after the post, a flair change starts nothing.
  const late = await sim.submit({ images: [VALLEY_AGAIN], flair: 'Desktop' });
  vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('fetch failed'));
  await sim.runJob('tick');
  await sim.setFlair(late.id, 'Free');
  await sim.advance('1m');
  expect((await recordOf(sim, late.id))?.repost).toMatchObject({ status: 'indexed' });
  await sim.advance('48h', { only: [] });
  await sim.setFlair(late.id, 'Desktop');
  expect(await queued()).toEqual([]);
});

test('mode off stops the repost flow too: no rp: item, no fetch, nothing stored; and the posts of the off time are not checked later (D6)', async (fx) => {
  const { sim, cdn, inst } = repostSim(fx, { mode: 'off' });
  const post = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  expect(await recordOf(sim, post.id)).toMatchObject({ status: 'skipped:mode-off' });
  expect((await recordOf(sim, post.id))?.items.rp).toBeUndefined();
  expect(cdn.requests).toEqual([]);
  expect(await indexKeys(sim)).toEqual([]);
  expect(await queued()).toEqual([]);
  inst.set({ mode: 'enforce' });
  await sim.advance('2m');
  expect(cdn.requests).toEqual([]);
  expect(sim.actions(post.id)).toEqual([]);
});

test('an rp: item that waits when the mode goes off stops: no more fetch, nothing stored', async (fx) => {
  const { sim, cdn, inst } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  cdn.fail(post.gallery[0]!.url, 'notFound');
  await sim.advance('1m'); // `new:` passed the post; the first fetch failed
  inst.set({ mode: 'off' });
  await sim.advance('3m');
  expect(cdn.requests).toHaveLength(2); // the thumbnail and the original of the first attempt
  expect(await recordOf(sim, post.id)).toMatchObject({ repost: { status: 'skipped:mode-off', next: 0 } });
  expect(await queued()).toEqual([]);
  expect(await indexKeys(sim)).toEqual([]);
});

test('a flair change that makes a skipped post checkable gives it its search', async (fx) => {
  const { sim } = repostSim(fx, { flairRules: 'Free: skip\nDesktop: horizontal' });
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN], flair: 'Free' });
  await sim.advance('2m');
  expect(sim.actions(again.id)).toEqual([]);
  expect((await recordOf(sim, again.id))?.repost?.status).toBe('indexed');
  await sim.setFlair(again.id, 'Desktop');
  await sim.advance('2m');
  expect(sim.actions(again.id)).toEqual(REPORT(first));
  expect((await recordOf(sim, again.id))?.repost?.status).toBe('done');
  expect((await recordOf(sim, again.id))?.items.rp).toMatchObject({ action: 'report', rules: ['repost'], reported: true });
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: again.id, kind: 'rp', evt: 'repost', action: 'report', rules: ['repost'], similarity: 100 }));
});

test('a restarted item acts on its new decision, not on the none of the first run: with report only off the flair change gives a removal', async (fx) => {
  const { sim } = repostSim(fx, { flairRules: 'Free: skip\nDesktop: horizontal', repostReportOnly: false });
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN], flair: 'Free' });
  await sim.advance('2m');
  expect((await recordOf(sim, again.id))?.items.rp).toMatchObject({ action: 'none' }); // the first run only stored the post
  await sim.setFlair(again.id, 'Desktop');
  await sim.advance('2m');
  const text = repostComment({ newUrl: again.gallery[0]!.url, matchId: first.id.slice(3), matchUrl: first.gallery[0]!.url, age: '2 minutes ago', certainty: '100.00%' });
  expect(sim.actions(again.id)).toEqual(REMOVAL(text));
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: again.id, kind: 'rp', evt: 'repost', action: 'remove', similarity: 100 }));
  expect(await recordOf(sim, again.id)).toMatchObject({ items: { rp: { action: 'remove', rules: ['repost'], removed: true, locked: true } }, repost: { status: 'done' } });
});

test('a flair change in the middle of a gallery gives all its images the search: the item starts again, and the first image is searched too', async (fx) => {
  const { sim } = repostSim(fx, { flairRules: 'Free: skip\nDesktop: horizontal' });
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const gallery = await sim.submit({ images: [VALLEY_AGAIN, image('t1-a.jpg'), image('t1-b.jpg')], flair: 'Free' });
  await sim.advance('1m');
  expect((await recordOf(sim, gallery.id))?.repost).toMatchObject({ next: 1, searched: false }); // the first image is stored and not searched; the item is running
  await sim.setFlair(gallery.id, 'Desktop');
  await sim.advance('6m');
  expect(sim.actions(gallery.id)).toEqual(REPORT(first));
  expect(await recordOf(sim, gallery.id)).toMatchObject({ repost: { status: 'done', next: 3, searched: true } });
});

test('a post that a mod removed or the author deleted is not stored; a post that AutoModerator holds is', async (fx) => {
  const { sim } = repostSim(fx);
  const removed = await sim.submit({ images: [VALLEY] });
  const deleted = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.modRemove(removed.id, { delivery: 'drop' });
  await sim.userDelete(deleted.id, { delivery: 'drop' });
  const held = await sim.automodFilter({ images: [image('t1-a.jpg')] });
  await sim.advance('2m');
  expect(await recordOf(sim, removed.id)).toMatchObject({ repost: { status: 'skipped:removed' } });
  expect(await recordOf(sim, deleted.id)).toMatchObject({ status: 'skipped:deleted' }); // its URL is empty: it is no image post any more, and it gets no rp: item
  expect((await recordOf(sim, deleted.id))?.items.rp).toBeUndefined();
  expect((await indexKeys(sim)).map(({ key }) => key).filter((key) => key.startsWith('sigidx:'))).toEqual([`sigidx:${held.id}`]);
});

test('a copy with a typo in its size tag gets two reports, the typo first, then the repost (T5)', async (fx) => {
  const { sim } = repostSim(fx, { resolutionMismatch: true });
  const first = await sim.submit({ title: '[640x360]', images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ title: '[649x360]', images: [VALLEY_AGAIN] });
  await sim.advance('3m');
  expect(sim.actions(again.id)).toEqual([{ type: 'report', reason: 'Title says 649x360, image #1 is 640x360' }, ...REPORT(first)]);
});

test('in dry run, a copy with a typo in its size tag is searched, and a copy that breaks a rule is only stored (T5)', async (fx) => {
  const { sim } = repostSim(fx, { mode: 'dry-run', resolutionMismatch: true });
  await sim.submit({ title: '[640x360]', images: [VALLEY] });
  await sim.advance('2m');
  const typo = await sim.submit({ title: '[649x360]', images: [VALLEY_AGAIN] });
  const broken = await sim.submit({ title: '[1920x1080]', images: [VALLEY_AGAIN] });
  await sim.advance('4m');
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: typo.id, kind: 'rp', evt: 'repost', action: 'would-report' }));
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: broken.id, kind: 'rp', evt: 'repost', action: 'none', reason: 'index-only' }));
});

test('a post that the quick rules removed is not stored and starts no repost work', async (fx) => {
  const { sim, cdn } = repostSim(fx, { resolutionBad: true, minHorizontal: '1920x1080' });
  const small = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  expect(sim.actions(small.id).map(({ type }) => type)).toEqual(['comment', 'distinguish', 'lock', 'remove']);
  expect((await recordOf(sim, small.id))?.items.rp).toBeUndefined();
  expect(cdn.requests).toEqual([]);
});

test('a post that a mod approves while its check waits gets no action and is only stored (AC6)', async (fx) => {
  const { sim, cdn } = repostSim(fx, { repostReportOnly: false });
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  cdn.fail(again.gallery[0]!.url, 'notFound');
  await sim.advance('1m'); // `new:` passed the post; the fetch failed once
  await sim.approve(again.id);
  cdn.serve(again.gallery[0]!.url, VALLEY_AGAIN.bytes);
  await sim.advance('2m');
  expect(sim.actions(again.id)).toEqual([]);
  expect(await recordOf(sim, again.id)).toMatchObject({ status: 'done', repost: { status: 'indexed', next: 1 } });
  expect((await indexKeys(sim)).map(({ key }) => key)).toContain(`sigidx:${again.id}`);
});

test('turning the repost check off stops the items that wait: no more fetch, nothing stored', async (fx) => {
  const { sim, cdn, inst } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  cdn.fail(post.gallery[0]!.url, 'notFound');
  await sim.advance('1m');
  inst.set({ repostMode: 'off' });
  await sim.advance('3m');
  expect(cdn.requests).toHaveLength(2); // the thumbnail and the original of the first attempt
  expect(await recordOf(sim, post.id)).toMatchObject({ repost: { status: 'skipped:repost-off' } });
  expect(await queued()).toEqual([]);
  expect(await indexKeys(sim)).toEqual([]);
});

test('a crosspost is stored with the images of its parent', async (fx) => {
  const { sim } = repostSim(fx);
  sim.install('Other');
  const parent = await sim.submit({ sub: 'Other', images: [VALLEY] });
  const crosspost = await sim.submit({ crosspostOf: parent.id });
  await sim.advance('2m');
  expect(Object.keys(await hashOf(sim))).toEqual([`${crosspost.id}:1`]);
  expect(await recordOf(sim, crosspost.id)).toMatchObject({ repost: { status: 'done', next: 1 } });
});

// ---- retention

test('the keys of an old post end with its week: a post that is checked 150 days late has the same end, also for its thumbnail', async (fx) => {
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  vi.setSystemTime(T0 + 150 * DAY);
  await sim.runJob('tick');
  const keys = Object.fromEntries((await indexKeys(sim)).map((entry) => [entry.key, entry.expiresAt]));
  expect(keys).toEqual({ 'sig:2026-50': END, [`sigidx:${post.id}`]: END, [`th:${post.id}:1`]: END });
});

test('a post that is checked after the end of its keys writes none of them', async (fx) => {
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  vi.setSystemTime(END + DAY);
  await sim.runJob('tick');
  expect(await indexKeys(sim)).toEqual([]);
  expect(await recordOf(sim, post.id)).toMatchObject({ repost: { status: 'done', next: 1 } });
});

test('a copy of a 40-day-old post is reported: the thumbnail lives as long as the hash', async (fx) => {
  const { sim } = repostSim(fx);
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  vi.setSystemTime(T0 + 40 * DAY);
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('2m');
  expect(sim.actions(again.id)).toEqual(REPORT(first));
});

test('a candidate whose thumbnail is missing is skipped, and the audit says so', async (fx) => {
  const { sim } = repostSim(fx);
  const first = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  await redis.del(`th:${first.id}:1`);
  const again = await sim.submit({ images: [VALLEY_AGAIN] });
  await sim.advance('2m');
  expect(sim.actions(again.id)).toEqual([]);
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: again.id, kind: 'rp', evt: 'repost-image-skipped', reason: expect.stringContaining('no thumbnail') }));
});

// ---- many images

// 20 decodes and 20 hash sets are about 2 seconds, 6 with coverage on.
test('a gallery of 20 images is checked one image in a tick (one decode in a request, plan 5.3), so it takes 20 ticks', { timeout: 60_000 }, async (fx) => {
  const { sim } = repostSim(fx);
  const gallery = await sim.submit({ images: Array.from({ length: 20 }, () => VALLEY) });
  await sim.advance('1m');
  expect((await recordOf(sim, gallery.id))?.repost?.next).toBe(1); // the new item and one image
  await sim.advance('18m');
  expect((await recordOf(sim, gallery.id))?.repost?.next).toBe(19);
  expect(await queued()).toEqual([`rp:${gallery.id}`]);
  await sim.advance('1m');
  expect(await queued()).toEqual([]);
  expect(Object.keys(await hashOf(sim))).toHaveLength(20);
  expect((await indexKeys(sim)).find(({ key }) => key === `sigidx:${gallery.id}`)?.text).toBe('2026-50:20');
  expect(await recordOf(sim, gallery.id)).toMatchObject({ repost: { status: 'done', next: 20 }, items: { rp: { leases: 20 } } });
});

test('four removed copies of one file do not hide the alive original: each new copy is matched with it and reported', async (fx) => {
  const { sim } = repostSim(fx);
  const original = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  for (let copy = 1; copy <= 5; copy++) {
    const post = await sim.submit({ images: [VALLEY_AGAIN] });
    await sim.advance('2m');
    expect(sim.actions(post.id).map(({ type }) => type), `copy ${copy}`).toContain('report');
    expect((await recordOf(sim, post.id))?.repost?.matches.map((m) => m.matchPostId), `copy ${copy}`).toEqual([original.id]);
    await sim.modRemove(post.id); // a mod removes it after the report; D10 keeps its hash
    await sim.advance('1m');
  }
});

test('a gallery that began unsearched, then gets a checked flair and an approval, restarts once and ends stored (no restart loop)', async (fx) => {
  const { sim } = repostSim(fx, { flairRules: 'Free: skip\nDesktop: horizontal' });
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  const gallery = await sim.submit({ images: [VALLEY_AGAIN, image('t1-a.jpg'), image('t1-b.jpg')], flair: 'Free' });
  await sim.advance('1m');
  await sim.setFlair(gallery.id, 'Desktop');
  await sim.runJob('tick');
  await sim.approve(gallery.id);
  await sim.advance('8m');
  const rec = await recordOf(sim, gallery.id);
  expect(rec?.repost).toMatchObject({ status: 'indexed', next: 3 });
  expect(rec?.items.rp?.leases).toBeLessThan(10);
  expect(sim.actions(gallery.id)).toEqual([]);
});
