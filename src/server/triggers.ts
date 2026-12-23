// The trigger handlers add work to the queue (plan 5.1); a new post also gets its rate entry here.
import { EventSource, type OnPostDeleteRequest, type OnPostFlairUpdateRequest, type OnPostSubmitRequest } from '@devvit/web/shared';
import { NUMBER_SETTINGS } from '../core/config';
import { readConfig, repostMonths } from './settings';
import { enqueue, loadPost, markGone, recordRate } from './store';

const SKIPPED_RECHECK_MS = 48 * 3_600_000;

export async function onPostSubmit({ post }: OnPostSubmitRequest): Promise<void> {
  if (!post) throw new Error('PostSubmit has no post');
  await enqueue({ kind: 'new', postId: post.id }, Date.now()); // the queue time; the post time (ms in the payload, S3) is read with the post
  // A post that its author deletes before the tick has no author id to read (S2 (f)), but the payload has it. Mode off keeps no author data (TERMS).
  const { config } = await readConfig();
  if (config.mode !== 'off' && post.authorId) {
    await recordRate(post.authorId, post.id, post.createdAt, (config.rateLimit?.hours ?? NUMBER_SETTINGS.rateLimitHours.def) * 3_600_000);
  }
}

/**
 * A post that was skipped and is under 48 hours old gets a second look: its flair is the reason that it was skipped, or that it fails (legacy L§1.0).
 * So does a later check that a skip flair stopped (else an author could set such a flair for a short time to avoid it): the repost check of a post that
 * `rp:` stored without acting on it, and a source check that ended for the flair.
 * shortcut: a source deadline (`sourceHours`) of about 48 hours or more is not covered; make the time follow the deadline when a subreddit sets that.
 * shortcut: a flair change while the attempt that saw the skip flair still runs starts nothing; the next flair change does. Also look at `open` if that is ever seen.
 */
export async function onPostFlairUpdate({ post }: OnPostFlairUpdateRequest): Promise<void> {
  if (!post) throw new Error('PostFlairUpdate has no post');
  const rec = await loadPost(post.id);
  if (rec?.createdAt === undefined || Date.now() - rec.createdAt >= SKIPPED_RECHECK_MS) return;
  if (rec.status.startsWith('skipped:')) {
    await enqueue({ kind: 'new', postId: post.id }, Date.now());
    return;
  }
  if (rec.repost?.status === 'indexed') await enqueue({ kind: 'rp', postId: post.id }, Date.now());
  if (rec.items.src?.flairSkipped) {
    const hours = (await readConfig()).config.sourceComment?.hours ?? 0; // a mod can make the deadline later after the check stopped
    await enqueue({ kind: 'src', postId: post.id }, Math.max(Date.now(), rec.createdAt + hours * 3_600_000));
  }
}

/**
 * Plan 5.4 `del:`: each delete and each removal queues the delete flow of the post. The delete of the author is known here, so its tombstone is
 * written now: the earliest point that closes the race with a running `rp:` step. For any other delete the item reads the post, because an
 * AutoModerator filter can send this event too and the post then stays checkable. The item is queued
 * after the tombstone, also when the settings or the tombstone fail; the item then reads the post and does the work.
 */
export async function onPostDelete({ postId, source }: OnPostDeleteRequest): Promise<void> {
  if (!postId) throw new Error('PostDelete has no post');
  try {
    if (source === EventSource.USER) await markGone(postId, 'user', repostMonths((await readConfig()).config));
  } finally {
    await enqueue({ kind: 'del', postId }, Date.now()); // after the tombstone, so that no tick runs the item without it
  }
}
