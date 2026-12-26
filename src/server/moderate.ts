// The flows of plan 5.4: what the app does with one post.
import { reddit } from '@devvit/web/server';
import type { Post } from '@devvit/web/server';
import { NUMBER_SETTINGS } from '../core/config';
import { evaluateQuick, stopReason } from '../core/evaluate';
import { effectiveMode, IMAGE_POST_URL, postImages, singleImageUrl, type ImageSource } from '../core/post';
import { reportReason } from '../core/reasons';
import { checkSource } from '../core/rules/sourceComment';
import type { Config, Failure, Mode, PostImage, RateCandidate, Report } from '../core/types';
import { findLostComment, remove, report, resume } from './actions';
import { alert } from './alert';
import { fetchReason, fetchSize } from './fetch';
import { getPost, inBatches, loadSource, skipInput } from './reddit';
import { logLine, MEDIA_WAITS, record, type Outcome, type Run } from './run';
import { enqueue, rateHistory, recordRate } from './store';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const MEDIA_EXTRA_MS = 10 * MINUTE; // one more chance for a slow gallery, after its 5 waits

// The other posts of the author in the rate window, each with its state now (plan 5.4 step 4). A post that is gone counts as deleted.
// The message of the rule lists every counted post, and the oldest gives the time to wait: all of them are read.
async function rateCandidates(post: Post, hours: number): Promise<RateCandidate[]> {
  const entries = await rateHistory(post.authorId!, post.createdAt.getTime(), hours * HOUR);
  return inBatches(
    entries.filter(({ member }) => member !== post.id),
    async ({ member, score }): Promise<RateCandidate> => {
      const other = await getPost(member);
      return other
        ? { id: member, createdAt: score, removed: other.removed, spam: other.spam, approved: other.approved, removedBy: other.removedBy, removedByCategory: other.removedByCategory, authorName: other.authorName }
        : { id: member, createdAt: score, removed: false, spam: false, approved: false, removedByCategory: 'deleted' };
    },
  );
}

// An image that is not valid yet: it would count if its status were valid (GalleryMediaStatus.VALID is 1).
function hasPendingImages(post: Post, source: Post | undefined, images: PostImage[]): boolean {
  // S2 (2026-11-15): an 8K PNG had, for some minutes, no gallery entry (single image) or entries with status 0 and no URL (gallery).
  if (source && IMAGE_POST_URL.test(source.url) && !NOT_PNG_OR_JPG.test(source.url) && (source.gallery.length === 0 || source.gallery.some((g) => g.status !== 1))) return true;
  const asValid = (p: Post): ImageSource => ({ url: p.url, crosspostParentId: p.crosspostParentId, gallery: p.gallery.map((g) => ({ ...g, status: 1 })) });
  return postImages(asValid(post), source && asValid(source)).length > images.length;
}

/**
 * The end of both flows. A removal that an earlier attempt began (its comment is on the post) is finished as it was decided then: the rules,
 * the mode and the flair at the retry do not matter, because the comment is public, and a comment that says "removed" must have a removal.
 * Otherwise the failures go to Reddit in enforce mode, and in dry-run only to the audit. The action in the audit is what Reddit shows.
 * `reports` count only without a failure: then the post stays up, and one report has them all.
 */
async function decide(run: Run, post: Post, mode: Mode, failures: Failure[], reports: Report[] = []): Promise<void> {
  const { state } = run;
  const began = await findLostComment(run, post);
  const rules = began ? (state.rules ?? []) : [...new Set((failures.length > 0 ? failures : reports).map(({ rule }) => rule))];
  state.rules = rules;
  const action = began || failures.length > 0 ? 'remove' : reports.length > 0 ? 'report' : 'none';
  const acts = began || mode === 'enforce';
  if (acts && action === 'remove') await remove(run, post, failures);
  if (acts && action === 'report') await report(run, post, reportReason(reports.map(({ text }) => text)));
  // Only now: `src:` ends at once when an action is written down, so an early write would leave a "removed" comment on a post that stays up.
  state.action = acts || action === 'none' ? action : `would-${action}`;
  await record(run, { evt: 'decision', rules, action: state.action });
}

// The types that the rules do not read.
const NOT_PNG_OR_JPG = /\.(?:gif|gifv|webp|mp4)(?:[?#]|$)/i;

/**
 * Plan 5.4 `new:` step 6 (3.1): an image post gets an `rp:` item when the repost check is on, whatever the skip reason is: the index holds each
 * image post that is alive (D12), and the item decides whether the post is also searched. A post of mode off gets none (the flow ends before this
 * call). A crosspost has the images of its parent. Without the setting `cfg.repost` is undefined and nothing is queued.
 */
const queueRepost = async (cfg: Config, post: Post): Promise<void> => {
  if (cfg.repost && (post.crosspostParentId || IMAGE_POST_URL.test(post.url))) await enqueue({ kind: 'rp', postId: post.id }, Date.now());
};

/** A removal that an earlier attempt began is finished, unless the post is closed since (approved, deleted, or removed by someone else). */
async function finishRemoval(run: Run, post: Post, mode: Mode, removedByApp: boolean): Promise<Outcome> {
  const { cfg, appUserId, rec } = run;
  // A removal that is done asks for nothing, also not for an approval (`src:` does ask): only its audit entry is left to write.
  const reason = removedByApp ? undefined : stopReason('new', { cfg, mode, post: skipInput(post), appUserId, removedByApp: false, factsOnly: true });
  if (reason) {
    rec.status = `skipped:${reason}`;
    await record(run, { evt: 'skip', reason });
    return {};
  }
  await decide(run, post, mode, []);
  rec.status = 'done';
  return {};
}

/** The `new:` flow (plan 5.4). */
async function moderateNew(run: Run): Promise<Outcome> {
  const { item, cfg, appUserId, rec, state } = run;
  if (rec.status === 'done' || rec.status === 'error') return {};
  const mode = effectiveMode(cfg, rec.firstMode);

  const post = await getPost(item.postId);
  if (!post) {
    rec.status = 'skipped:deleted';
    await record(run, { evt: 'skip', reason: 'deleted' });
    return {};
  }
  rec.createdAt = post.createdAt.getTime();
  const removedByApp = resume(run, post);
  // Before the stop check, as in `src:`: a kill can lose the id of a public comment that says "removed".
  if (await findLostComment(run, post)) return finishRemoval(run, post, mode, removedByApp);
  // Killed, or failed, after the report and before its audit entry. Before the stop check, as in `rp:`: whatever changed since, the report was made.
  if (state.reported) {
    state.action = 'report';
    await record(run, { evt: 'decision', rules: state.rules, action: 'report' });
    rec.status = 'done';
    if (mode !== 'off') await queueRepost(cfg, post);
    return {};
  }
  const reason = stopReason('new', { cfg, mode, post: skipInput(post), appUserId, removedByApp: false, factsOnly: false });
  if (reason === 'mode-off') {
    // "Off: the app does nothing" (TERMS): no data about the post or its author, no audit entry, no log line, no wait for its images, and no repost
    // item (the owner, 2026-11-22: Off means off). The post record keeps the status, so that the sweep does not queue the post again and a later
    // switch to enforce does not check it (D6).
    rec.status = 'skipped:mode-off';
    return {};
  }
  // Legacy counted all the posts of an author, also when the rule was off; the rule can be switched on later. Before the image wait, so that a later post counts this one.
  // The trigger writes it too; this write is for a post that only the sweep finds.
  if (post.authorId) await recordRate(post.authorId, post.id, rec.createdAt, (cfg.rateLimit?.hours ?? NUMBER_SETTINGS.rateLimitHours.def) * HOUR);
  const source = await loadSource(post);
  let images = postImages(post, source);
  let pending = hasPendingImages(post, source, images);
  // For a single NSFW image, Reddit gave no size, also days later (status FAILED, 0x0; seen 2026-12-08): the file has it.
  const file = source && !reason && (pending || images.length === 0) ? singleImageUrl(source.url) : undefined;
  if (file) {
    try {
      images = [{ n: 1, url: file, ...(await fetchSize(file)) }];
      pending = false;
    } catch (error) {
      logLine(run.startedAt, { evt: 'image-size', postId: post.id, kind: item.kind, mode, reason: fetchReason(error) });
    }
  }
  if (pending) {
    if (state.mediaWaits < MEDIA_WAITS) {
      state.mediaWaits += 1;
      return { retryAt: Date.now() + MINUTE };
    }
    if (!state.mediaExtended) {
      // One more chance for a slow gallery: the post is not checked with partial images before this.
      state.mediaExtended = true;
      await record(run, { evt: 'media-timeout' });
      return { retryAt: Date.now() + MEDIA_EXTRA_MS };
    }
  }
  if (!reason && (pending || images.length === 0) && source && IMAGE_POST_URL.test(source.url) && !NOT_PNG_OR_JPG.test(source.url)) {
    await alert(
      `no-images ${post.id}`, // one alert for each post: nobody else checks it
      `AWB did not get the size of every image of an image post: ${post.id}. An image without a size passes the image rules. Check the post by hand. ` +
        'Reddit may give the data of the images in a form that AWB does not expect.',
    );
  }

  if (reason) {
    rec.status = `skipped:${reason}`;
    await record(run, { evt: 'skip', reason });
    await queueRepost(cfg, post);
    return {};
  }

  const history = cfg.rateLimit && post.authorId ? await rateCandidates(post, cfg.rateLimit.hours) : [];
  const { failures, reports } = evaluateQuick(cfg, { id: post.id, createdAt: rec.createdAt, title: post.title, flair: post.flair?.text, images }, history);
  // A post that passed waits for the source check at its deadline. A deadline in the past is due now: an earlier time would look like a stalled queue.
  if (failures.length === 0 && cfg.sourceComment) await enqueue({ kind: 'src', postId: post.id }, Math.max(Date.now(), rec.createdAt + cfg.sourceComment.hours * HOUR));
  await decide(run, post, mode, failures, reports);
  rec.status = 'done';
  if (state.action !== 'remove') await queueRepost(cfg, post); // a post that the app removed is not alive, so it is not stored (D12)
  return {};
}

/** The `src:` flow at the deadline of the source rule (plan 5.4). It decides once. */
async function moderateSrc(run: Run): Promise<Outcome> {
  const { item, cfg, appUserId, rec, state } = run;
  // A second run (the release of the first failed) adds no second decision, and a flair change during the last attempt does not start a check that was given up.
  if (state.action !== undefined || state.error !== undefined) return {};
  const mode = effectiveMode(cfg, rec.firstMode);
  const post = await getPost(item.postId);
  if (!post) {
    await record(run, { evt: 'skip', reason: 'deleted' });
    return {};
  }
  const removedByApp = resume(run, post);
  // Before the stop check: a kill can lose the id of a public comment. A removal that began is finished, whatever the mode and the settings are now.
  const began = await findLostComment(run, post);
  const reason = stopReason('src', { cfg, mode, post: skipInput(post), appUserId, removedByApp, factsOnly: began });
  state.flairSkipped = reason === 'flair-skip';
  if (reason) {
    await record(run, { evt: 'skip', reason });
    return {};
  }
  let failures: Failure[] = [];
  if (!began) {
    const comments = await reddit.getComments({ postId: post.id, depth: 1, limit: 1000 }).all();
    const failure = checkSource(cfg.sourceComment!.hours, post.authorName, comments.map((c) => c.authorName));
    failures = failure ? [failure] : [];
  }
  await decide(run, post, mode, failures);
  return {};
}

export const moderate = (run: Run): Promise<Outcome> => (run.item.kind === 'new' ? moderateNew(run) : moderateSrc(run));
