// What the app does to a post on Reddit: a removal, or a report. Only this file reads and writes the step markers of an action (`menu.ts` shows them).
import { context, reddit } from '@devvit/web/server';
import type { Comment, Post } from '@devvit/web/server';
import type { T1 } from '@devvit/web/shared';
import { REPORT_REASON, renderComment } from '../core/messages';
import { isAlive, isRemoved } from '../core/post';
import type { Failure } from '../core/types';
import { reasonOf } from './alert';
import { getPost } from './reddit';
import { logLine, modeOf, record, type Run } from './run';

/**
 * What an earlier attempt left, from the saved record: no call to Reddit. `begun`: the id of its comment is known. `removedByApp`: the removal is
 * the app's own, also when a kill came after Reddit removed the post and before the app wrote that down (it notes that in the record, and does not save).
 */
export function resume({ state }: Run, post: Post): { begun: boolean; removedByApp: boolean } {
  if (state.removing && isRemoved(post)) state.removed = true;
  return { begun: state.commentId !== undefined, removedByApp: !!state.removed };
}

/**
 * An attempt that was killed in the comment call may have left a comment on the post: take it as the comment of the item. Asks Reddit only after
 * such a kill. A comment of another item is not taken: a report leaves one, and a source removal must not begin because of it.
 * True when the item has a comment on the post, found now or known before.
 * shortcut: a comment of another item that also lost its id is still taken; compare the texts if that is ever seen.
 */
export async function findLostComment({ rec, state, appUserId, save }: Run, post: Post): Promise<boolean> {
  if (state.replyingAt !== undefined && state.commentId === undefined) {
    const comments = await reddit.getComments({ postId: post.id, depth: 1, sort: 'new', limit: 100 }).all();
    const found = comments.find((c) => c.authorId === appUserId && !Object.values(rec.items).some(({ commentId }) => commentId === c.id));
    if (found) {
      state.commentId = found.id;
      await save();
    }
  }
  return state.commentId !== undefined;
}

/** The comment of R9 and its sticky. Gives the comment when this attempt wrote it. */
async function stickyComment({ state, save }: Run, post: Post, failures: Failure[]): Promise<Comment | undefined> {
  let reply: Comment | undefined;
  if (state.commentId === undefined) {
    state.replyingAt = Date.now();
    await save(); // before the call: a kill can leave a comment of which the app has no id
    reply = await reddit.submitComment({ id: post.id, text: renderComment(context.subredditName!, failures) });
    state.commentId = reply.id;
    await save();
  }
  if (!state.distinguished) {
    await (reply ?? (await reddit.getCommentById(state.commentId as T1))).distinguish(true);
    state.distinguished = true;
    await save();
  }
  return reply;
}

/**
 * R9. Remove: comment, distinguish and sticky, lock, remove. Report: comment, distinguish and sticky, then the comment goes and the post is reported.
 * A marker follows each call, so a retry does only what is left. When it returns, the action is done; a call that fails throws.
 * Call `resume` and `findLostComment` first: without them a retry can comment or remove a second time.
 */
export async function act(run: Run, post: Post, action: 'remove' | 'report', failures: Failure[]): Promise<void> {
  const { state, save } = run;
  const reply = await stickyComment(run, post, failures);
  if (action === 'report') {
    // shortcut: a kill between a call and its marker repeats the call; a second report is safer than none, so there is no guard for it.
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
    return;
  }
  if (!state.locked) {
    await post.lock();
    state.locked = true;
    await save();
  }
  if (!state.removed) {
    state.removing = true;
    await save(); // before the call: a kill after it leaves a removal that the app did not write down (see `resume`)
    await post.remove(false);
    state.removed = true;
    await save();
  }
}

/**
 * The item is given up with a comment of the app on the post: one last try at the removal, so that the comment is true. A post that a mod
 * approved, or that is gone or removed, is left alone. An error only goes to the log: the item is given up anyway. The caller saves the record.
 */
export async function settle(run: Pick<Run, 'item' | 'cfg' | 'rec' | 'state' | 'startedAt'>): Promise<void> {
  const { item, cfg, rec, state, startedAt } = run;
  if (state.commentId === undefined || state.removed) return;
  try {
    if (state.action === 'report') {
      // A report has no removal: its comment says "removed", so the comment goes, and the post stays.
      if (!state.commentRemoved) await (await reddit.getCommentById(state.commentId as T1)).remove();
      state.commentRemoved = true;
      return;
    }
    const post = await getPost(item.postId);
    // Not `stopReason`: nothing comes after this try, so it also leaves alone a post that AutoModerator holds, and any removal, whatever the mode is.
    if (!post || post.approved || !isAlive(post)) return;
    await post.remove(false);
    state.removed = true;
    state.action = 'remove';
    await record(run, { evt: item.kind === 'rp' ? 'repost' : 'decision', rules: state.rules, action: 'remove' });
  } catch (error) {
    logLine(startedAt, { evt: 'error', postId: item.postId, kind: item.kind, mode: modeOf(cfg, rec, item.kind), reason: 'the last try at the removal failed', error: reasonOf(error) });
  }
}
