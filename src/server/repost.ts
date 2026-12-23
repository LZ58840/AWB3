// The `rp:` flow (plan 5.4, 3.1): one image of a post at a time, fetched from Reddit's image host, hashed, searched in the index of earlier posts,
// stored, and, after the last image, acted on. The `del:` flow: the data of a post that its author deleted goes (D10: a removal leaves it).
import { reddit } from '@devvit/web/server';
import type { Post } from '@devvit/web/server';
import type { T1 } from '@devvit/web/shared';
import { stopReason } from '../core/evaluate';
import { decodeGray, ImageRejected, MAX_BYTES, readHeader } from '../core/image/decode';
import { type Gray, prepare, type QueryVariant, rendition, thumbnail, variants } from '../core/image/features';
import { compare, gate } from '../core/image/match';
import { REPORT_REASON } from '../core/messages';
import { isAlive, isDeleted, postImages, singleImageUrl } from '../core/post';
import { addMonths } from '../core/retention';
import { repostAction } from '../core/rules/repost';
import type { Failure, Mode, PostImage, RepostMatch } from '../core/types';
import { reasonOf } from './alert';
import { fetchReason, openImage } from './fetch';
import { getPost, inBatches, logLine, MEDIA_WAITS, modeOf, record, recoverComment, remove, removedBefore, skipInput, stickyComment, type Outcome, type Run } from './moderate';
import { repostMonths } from './settings';
import {
  countError, dropSignatures, enqueue, findSignatures, goneKind, markGone, putSignature, readThumbnails, writeLastError, type RepostMatchRecord, type RepostRecord,
} from './store';

const MINUTE = 60_000;
const MAX_FETCH_ERRORS = 3;
const SHAPE_TOLERANCE = 0.01; // an image whose shape is more than 1% off the shape that the post gives is another image

/** The thumbnail of a post was not used: the app log says why, because the check goes on without it. */
const logThumbnail = ({ startedAt, item, cfg, rec }: Run, reason: string): void =>
  logLine(startedAt, { evt: 'repost-thumbnail', postId: item.postId, kind: 'rp', mode: modeOf(cfg, rec, 'rp'), reason });

/**
 * The URL of the bytes to check. Reddit signs one small image (320 px wide) for a post: that of its cover, so an image of any size is checked (D17).
 * The other images of a gallery come from their originals: the header and the 16 MP limit bound the cost, and an original over 16 MP is skipped.
 * The URL has a signature and is never stored. Undefined: the post has no thumbnail. The client gives nothing or throws, and
 * it also throws when Reddit fails.
 */
async function sourceUrl(run: Run, source: Post, image: PostImage): Promise<string | undefined> {
  try {
    const url = (await source.getEnrichedThumbnail())?.image.url;
    if (url) return singleImageUrl(url) === image.url ? url : image.url; // the file name says which image it is
    logThumbnail(run, 'no thumbnail');
  } catch (error) {
    logThumbnail(run, reasonOf(error));
  }
  return undefined;
}

/**
 * Plan 5.4 step 2: the bytes of one image, as JPEG or PNG. The body is a stream that stops at the size limit; a length that the host declares is trusted
 * when it is a number. A failure of the host, the network or the length is an error; a size over the limit is a rejection.
 */
export async function fetchImage(url: string): Promise<Uint8Array> {
  const response = await openImage(url);
  const header = response.headers.get('content-length');
  const declared = header !== null && /^\d+$/.test(header) ? Number(header) : undefined;
  if (declared !== undefined && declared > MAX_BYTES) {
    await response.body?.cancel(); // the host gets no more of the connection
    throw new ImageRejected('too-large', `${declared} bytes is over ${MAX_BYTES}`);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body ?? []) {
    total += chunk.byteLength;
    if (total > MAX_BYTES) throw new ImageRejected('too-large', `more than ${MAX_BYTES} bytes`); // the loop ends, and the rest of the stream is cancelled
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  if (declared !== undefined && total !== declared) throw new Error(`${total} bytes of ${declared}`); // a cut download
  return bytes;
}

/** The header says what the post says, within 1% or the rounding to whole pixels; WebP and other formats are rejected by the header read. */
function checkShape(bytes: Uint8Array, image: PostImage): Uint8Array {
  const { width, height } = readHeader(bytes);
  if (image.width > 0 && Math.abs(height - (width * image.height) / image.width) > Math.max(1, height * SHAPE_TOLERANCE)) {
    throw new ImageRejected('unsupported', `${width}x${height} is not the shape of ${image.width}x${image.height}`);
  }
  return bytes;
}

/** The post that has the images: a crosspost has those of its parent. */
const sourceOf = async (post: Post): Promise<Post | undefined> => (post.crosspostParentId ? getPost(post.crosspostParentId) : post);

/** The images of a post. A single NSFW image has no size in the data of Reddit (seen 2026-12-08): it is here with the size 0x0. */
function imagesOf(post: Post, source: Post | undefined): PostImage[] {
  const images = postImages(post, source);
  const single = source && images.length === 0 ? singleImageUrl(source.url) : undefined;
  return single ? [{ n: 1, url: single, width: 0, height: 0 }] : images;
}

// shortcut: an image keeps its best 10 matches, each of another post. D10 keeps the hash of a removed post, so removed copies can be the best matches and
// hide the original that is alive; 10 copies of an image that were all removed still hide it. Read the posts in the search if the shadow shows such a miss.
const KEPT_MATCHES = 10;
const byBest = (a: RepostMatchRecord, b: RepostMatchRecord): number => b.similarity - a.similarity || b.ncc - a.ncc;

/**
 * Plan 5.4 step 4: the gate over the hashes of the window (other posts, older than this one), then stages 2 and 3 for each candidate that has a
 * thumbnail. Gives the best matches (best first, each of another post), and how many candidates had no thumbnail.
 */
async function search(run: Run, post: { id: string; createdAt: number }, image: PostImage, query: QueryVariant[], small: Gray): Promise<{ matches: RepostMatchRecord[]; skipped: number }> {
  const repost = run.cfg.repost!;
  const stored = (await findSignatures(addMonths(post.createdAt, -repost.months), post.createdAt)).filter(({ postId }) => postId !== post.id);
  const byId = new Map(stored.map((s) => [s.id, s]));
  const hits = gate(query, stored, repost.gate);
  const thumbnails = await readThumbnails(hits.map(({ id }) => id));
  const best = new Map<string, RepostMatchRecord>(); // the best image pair of each older post
  let skipped = 0;
  for (const [i, hit] of hits.entries()) {
    const candidate = thumbnails[i];
    if (!candidate) {
      skipped += 1;
      continue;
    }
    const decision = compare(small, candidate, hit.variant, repost);
    if (decision.action === 'none') continue;
    const found = byId.get(hit.id)!;
    const match: RepostMatchRecord = {
      n: image.n,
      matchPostId: found.postId,
      matchN: found.n,
      matchCreatedAt: found.createdAt,
      gate: hit.distance,
      variant: hit.variant,
      ncc: decision.ncc,
      changedTiles: decision.changedTiles,
      largestBlock: decision.largestBlock,
      similarity: decision.similarity,
    };
    const earlier = best.get(match.matchPostId);
    if (!earlier || byBest(match, earlier) < 0) best.set(match.matchPostId, match);
  }
  return { matches: [...best.values()].sort(byBest).slice(0, KEPT_MATCHES), skipped };
}

/** R9 report: the comment and its sticky, then the comment goes and the post is reported. A marker follows each call, so a retry does only what is left. */
async function report(run: Run, post: Post, failures: Failure[]): Promise<void> {
  // shortcut: a kill between a call and its marker repeats the call; a second report is safer than none, so there is no guard for it.
  const { state, save } = run;
  const reply = await stickyComment(run, post, failures);
  if (!state.commentRemoved) {
    await (reply ?? (await reddit.getCommentById(state.commentId as T1))).remove();
    state.commentRemoved = true;
    await save();
  }
  if (!state.reported) {
    await reddit.report(post, { reason: REPORT_REASON });
    state.reported = true;
    await save();
  }
}

/**
 * An action that began in an earlier attempt (its comment is on the post) ends as it was decided, whatever the mode, the settings and the approval
 * are now, as `finishRemoval` does for `new:`: a comment that says "removed" must have its removal, and a report must take its comment away.
 */
async function finishBegun(run: Run, post: Post): Promise<Outcome> {
  const { rec, state } = run;
  const progress = rec.repost!;
  // A mod approval wins over a removal that is not done yet, as in `finishRemoval` of `new:`.
  if (state.action === 'remove' && post.approved && !state.removed) {
    progress.status = 'done';
    await record(run, { evt: 'skip', reason: 'approved' });
    return {};
  }
  await (state.action === 'remove' ? remove(run, post, []) : report(run, post, []));
  progress.status = 'done';
  const similarity = progress.matches.length > 0 ? Math.max(...progress.matches.map((m) => m.similarity)) : undefined;
  await record(run, { evt: 'repost', rules: ['repost'], action: state.action, ...(similarity !== undefined && { similarity }) });
  return {};
}

/**
 * Plan 5.4 steps 6 and 7. A match whose post is not alive any more is dropped for this check, and the next best match of its image takes its place
 * (D10: the hash of a removed post stays); the post of a match that its author deleted (or that is gone) goes to the delete flow, which mends a delete
 * that was missed (a removed post does not). The best of the matches that are left gets what the repost mode says: in dry-run the audit only, in enforce
 * a removal (report only off and a similarity at the removal limit) or a report. The decision is kept before the first call, so that a retry, or a
 * give-up, goes on with it whatever the settings are then.
 */
async function conclude(run: Run, post: Post, images: PostImage[], mode: Mode, searched: boolean): Promise<Outcome> {
  const { cfg, rec, state } = run;
  const repost = cfg.repost!;
  const progress = rec.repost!;
  const finish = async (status: 'done' | 'indexed', action: 'none' | 'remove' | 'report' | 'would-remove' | 'would-report', more: { reason?: string; similarity?: number } = {}) => {
    progress.status = status;
    state.action = action;
    await record(run, { evt: 'repost', rules: action === 'none' ? [] : ['repost'], action, ...more });
    return {};
  };
  if (!searched) return finish('indexed', 'none', { reason: 'index-only' });

  const ids = [...new Set(progress.matches.map(({ matchPostId }) => matchPostId))];
  const loaded = await inBatches(ids, getPost);
  const olds = new Map(ids.map((id, i) => [id, loaded[i]] as const));
  const dead = ids.filter((id) => !olds.get(id) || !isAlive(olds.get(id)!));
  await Promise.all(dead.filter((id) => !olds.get(id) || isDeleted(olds.get(id)!)).map((id) => enqueue({ kind: 'del', postId: id }, Date.now())));
  // `search` gave the matches of an image best first: the first one that is alive is the best one that is alive.
  progress.matches = progress.matches.filter(({ matchPostId }) => !dead.includes(matchPostId)).filter((m, i, alive) => alive.findIndex(({ n }) => n === m.n) === i);
  if (progress.matches.length === 0) return finish('done', 'none');

  const matches = await inBatches(progress.matches, async (m): Promise<RepostMatch> => {
    const old = olds.get(m.matchPostId)!;
    return {
      n: m.n,
      url: images.find(({ n }) => n === m.n)!.url,
      matchPostId: m.matchPostId,
      matchUrl: imagesOf(old, await sourceOf(old)).find(({ n }) => n === m.matchN)?.url ?? old.url,
      matchCreatedAt: m.matchCreatedAt,
      similarity: m.similarity,
    };
  });
  const similarity = Math.max(...progress.matches.map((m) => m.similarity));
  const decision = repostAction(repost, similarity);
  state.rules = ['repost'];
  if (mode !== 'enforce') return finish('done', `would-${decision}`, { similarity });
  state.action = decision;
  await run.save(); // before the first call
  const failures: Failure[] = [{ rule: 'repost', months: repost.months, createdAt: post.createdAt.getTime(), matches }];
  await (decision === 'remove' ? remove(run, post, failures) : report(run, post, failures));
  return finish('done', decision, { similarity });
}

/**
 * The `rp:` item (plan 5.4). Each attempt does one image: fetch, features, search, store; the attempt after the last image concludes. The post is
 * searched, and acted on, only when `new:` passed it (no skip reason, no failed rule) and the repost mode is on; every other alive image post is only
 * stored. Mode Off and repostMode off stop the item (no fetch, nothing stored), except for an action that began: that one is finished.
 */
export async function moderateRepost(run: Run): Promise<Outcome> {
  const { item, cfg, appUserId, rec, state } = run;
  const mode = modeOf(cfg, rec, 'rp');
  const eligible = rec.status === 'done' && !rec.items.new?.rules?.length;
  const earlier = rec.repost;
  // An item that did not search the post starts again when the post is checked now (a flair change gave a skipped post its check): one that only stored
  // it, or one that runs and began without the check, so that its first images are searched too. It decides again: the none of its first run does not stay.
  const unsearched = earlier?.status === undefined && earlier?.searched === false;
  const restart = (earlier?.status === 'indexed' || unsearched) && eligible && mode !== 'off';
  if (earlier?.status && !restart) return {};
  if (restart) {
    state.action = undefined;
    state.rules = undefined;
    state.fetchErrors = 0; // the errors of the first run do not count for this one
  }
  const progress: RepostRecord = (rec.repost = restart || !earlier ? { next: 0, matches: [] } : earlier);
  const stop = (status: RepostRecord['status']): Outcome => {
    progress.status = status;
    return {};
  };

  if ((await goneKind(item.postId)) === 'user') return stop('skipped:deleted');
  const post = await getPost(item.postId);
  if (!post) return stop('skipped:deleted');
  removedBefore(run, post);
  const asked = { cfg, mode, post: skipInput(post), appUserId, removedByApp: !!state.removed };
  const fact = stopReason('rp', { ...asked, factsOnly: true }); // before the search for a lost comment: a closed post needs none
  if (fact) return stop(`skipped:${fact}`);
  await recoverComment(run, post);
  if (state.commentId !== undefined) return finishBegun(run, post);
  const reason = stopReason('rp', { ...asked, factsOnly: false });
  if (reason) return stop(`skipped:${reason}`);

  const source = await sourceOf(post);
  const images = imagesOf(post, source);
  const searched = eligible && !post.approved;
  const image = images[progress.next];
  if (!image) return conclude(run, post, images, mode, searched);
  progress.searched ??= eligible;
  // The image is done, used or not: the next attempt takes the next one, or concludes. Its matches and the count change together, so a retry never has a match twice.
  const done = async (found: RepostMatchRecord[] = []): Promise<Outcome> => {
    progress.matches.push(...found);
    progress.next += 1;
    await run.save();
    return progress.next < images.length ? { retryAt: Date.now() } : conclude(run, post, images, mode, searched);
  };
  const skip = async (reason: string): Promise<Outcome> => {
    await record(run, { evt: 'repost-image-skipped', reason: `${reason}, image #${image.n}` });
    return done();
  };

  let url = await sourceUrl(run, source!, image);
  if (!url) {
    // A new post may have no thumbnail yet (not measured: the youngest post of S6 was 17 minutes old). After the waits the original is better than nothing.
    if (state.mediaWaits < MEDIA_WAITS) {
      state.mediaWaits += 1;
      return { retryAt: Date.now() + MINUTE };
    }
    url = image.url;
  }
  let bytes: Uint8Array;
  try {
    try {
      bytes = checkShape(await fetchImage(url), image);
    } catch (error) {
      const reason = fetchReason(error);
      // The original is next when the host answered. Not after a timeout or a broken connection: two slow fetches can pass the 30 s of a request.
      if (url === image.url || !(error instanceof ImageRejected || reason.startsWith('HTTP'))) throw error;
      logThumbnail(run, reason);
      bytes = checkShape(await fetchImage(image.url), image);
    }
  } catch (error) {
    if (error instanceof ImageRejected) return skip(error.reason);
    // A failure of the host or the network: wait 60 s. Three of them end the check; the quick rules never waited for it, and the cap is an error of the app.
    state.fetchErrors = (state.fetchErrors ?? 0) + 1;
    if (state.fetchErrors < MAX_FETCH_ERRORS) return { retryAt: Date.now() + MINUTE };
    state.error = fetchReason(error);
    progress.status = 'repost-skipped';
    await record(run, { evt: 'repost-skipped', reason: state.error });
    await countError();
    await writeLastError(item, state.error);
    run.tick.failed = true;
    return {};
  }
  let gray: Gray;
  try {
    run.tick.decoded = true; // the one decode of this request (plan 5.3): the tick starts no other rp: item
    gray = prepare(rendition(decodeGray(bytes)));
  } catch (error) {
    return skip(error instanceof ImageRejected ? error.reason : 'unsupported');
  }

  const query = variants(gray); // the identity comes first: its signature is the one that is stored
  const small = thumbnail(gray);
  const created = { id: post.id, createdAt: post.createdAt.getTime() };
  const { matches, skipped } = searched ? await search(run, created, image, query, small) : { matches: [], skipped: 0 };
  if (skipped > 0) await record(run, { evt: 'repost-image-skipped', reason: `no thumbnail for ${skipped} candidate${skipped === 1 ? '' : 's'}, image #${image.n}` });
  await putSignature(created, { n: image.n, last: images.at(-1)!.n, sig: query[0]!.sig, thumbnail: small }, cfg.repost!.months);
  return done(matches);
}

/**
 * The `del:` item (plan 5.4, D10 of the owner, 2026-11-22). A post that its author deleted, or that is gone, gets the tombstone `user` first, so that an
 * `rp:` step that runs now deletes what it writes, and then loses the data that `sigidx` lists. Any other delete (a removal by a mod, an admin or the app)
 * gets the tombstone `removed` for one day and keeps its data: a mod can approve the post again, and then it is a candidate again. A post that
 * AutoModerator holds is left alone: it stays checkable. In mode Off a removal is left alone too (Off means off: no tombstone, no log line); the data
 * of an author who deleted goes in any mode, because the author asked for it.
 */
export async function forgetPost(run: Run): Promise<Outcome> {
  const { item, cfg, rec, startedAt } = run;
  const post = await getPost(item.postId);
  if (post?.removedByCategory === 'automod_filtered' && !isDeleted(post)) return {};
  const user = !post || isDeleted(post) || (await goneKind(item.postId)) === 'user';
  if (!user && modeOf(cfg, rec, 'del') === 'off') return {};
  await markGone(item.postId, user ? 'user' : 'removed', repostMonths(cfg));
  if (user) await dropSignatures(item.postId);
  logLine(startedAt, { evt: user ? 'signatures-deleted' : 'signatures-kept', postId: item.postId, kind: 'del', mode: modeOf(cfg, rec, 'del'), reason: user ? 'user' : 'removed' });
  return {};
}
