// The scheduled jobs (plan 5.3): the tick works through the queue.
import { context, reddit } from '@devvit/web/server';
import { effectiveRepostMode } from '../core/post';
import type { Config } from '../core/types';
import { settle } from './actions';
import { alert, reasonOf } from './alert';
import { plural, span } from './menu';
import { moderate } from './moderate';
import { forgetPost, moderateRepost } from './repost';
import { logLine, modeOf, type Tick } from './run';
import { readConfig } from './settings';
import { buildReport, SHADOW_DAYS } from './shadow';
import {
  audit, countError, dropPost, enqueue, enqueueUnknown, lease, loadPost, lockTick, newItemState, nextDue, queueStats, readHealth, recentAudit, release, retimeIndex,
  savePost, unlockTick, writeHealth, writeLastError, type Item, type PostRecord,
} from './store';

const MINUTE = 60_000;
const MAX_ITEMS = 5; // items in one tick, apart from the `del:` items: they are short, and a burst of them must not hold back a new post
const BUDGET_MS = 15_000; // a new item starts only while at least 15 of the 30 seconds of a request remain
const MAX_KILLS = 3;
const MAX_ERRORS = 3;
const FRESH_MS = 48 * 60 * MINUTE; // the sweep looks at posts of the last 48 hours
const TICK_STALLED_MS = 5 * MINUTE;
const QUEUE_STALLED_MS = 10 * MINUTE;
const MISMATCH_WINDOW_MS = 24 * 60 * MINUTE;
const REPOST_FETCH_POSTS = 3; // posts that gave up the image fetch in the last hour: the host is the cause, not one image
// A removal and its audit entry come from one attempt, and a retry of a killed attempt follows in 2 to 3 minutes: a newer difference is not final.
const MISMATCH_GRACE_MS = 10 * MINUTE;

// The id of the app account does not change: ask once.
async function appUserId(): Promise<string> {
  const known = await readHealth('appUserId');
  if (known) return known;
  const { id } = (await reddit.getAppUser())!;
  await writeHealth({ appUserId: id });
  return id;
}

/** The item cannot be done: it gets status error, the mods get an alert, and the tick forgets it. A comment of the app on the post gets its removal first. */
async function giveUp(item: Item, cfg: Config, rec: PostRecord, reason: string, leased: number, startedAt: number): Promise<false> {
  const state = rec.items[item.kind]!;
  state.open = false;
  state.error = reason;
  state.flairSkipped = undefined; // given up: a flair change does not start it again
  if (item.kind === 'new') rec.status = 'error';
  else if (item.kind === 'rp') (rec.repost ??= { next: 0, matches: [] }).status = 'error';
  await settle({ item, cfg, rec, state, startedAt });
  await savePost(item.postId, rec);
  await audit({ at: Date.now(), postId: item.postId, kind: item.kind, evt: 'error', mode: modeOf(cfg, rec, item.kind), reason });
  await writeLastError(item, reason);
  await countError();
  await release(item, leased);
  await alert('errors', `AWB stopped work on ${item.kind}:${item.postId} (${reason}). Check the post with "AWB: explain".`);
  return false;
}

/** One attempt at one item (plan 5.3 lease). Gives true when the item is finished or waits; false when it failed or another tick has it. */
async function runItem(item: Item, cfg: Config, appUser: string, tick: Tick): Promise<boolean> {
  const startedAt = Date.now();
  const leased = await lease(item, startedAt);
  if (leased === undefined) return false; // another tick took the item first
  const known = await loadPost(item.postId);
  // A `del:` item of a post that no `new:` item has seen (a post of before the install) makes a record for its counters, and takes it away when it ends
  // well: a post with no record is a post that the sweep must still queue (a post that AutoModerator holds, with its submit trigger lost).
  const temporary = item.kind === 'del' && !known?.items.new;
  const rec =
    known ??
    (item.kind === 'new' || item.kind === 'del' ? { firstMode: cfg.mode, status: item.kind === 'new' ? 'pending' : 'skipped:deleted', items: {} } satisfies PostRecord : undefined);
  if (!rec) {
    // A `src:` item of a post whose record is gone: the first mode is unknown, so the app does nothing.
    await audit({ at: Date.now(), postId: item.postId, kind: item.kind, evt: 'skip', mode: cfg.mode, reason: 'no-record' });
    await release(item, leased);
    return true;
  }
  const state = (rec.items[item.kind] ??= newItemState());
  if (state.open) state.kills += 1; // the last attempt did not end
  state.leases += 1;
  state.open = true;
  if (item.kind === 'rp') rec.firstRepostMode ??= effectiveRepostMode(cfg, 'enforce'); // the repost mode of the first lease (plan 5.2)
  const save = () => savePost(item.postId, rec);
  await save();
  const mode = modeOf(cfg, rec, item.kind);
  // A `del:` item is never given up: the data of a deleted post must go. At the cap it stays, and the mods hear of it once.
  if (state.kills >= MAX_KILLS) {
    logLine(startedAt, { evt: 'error', postId: item.postId, kind: item.kind, mode, reason: 'killed' });
    if (item.kind !== 'del') return giveUp(item, cfg, rec, 'killed', leased, startedAt);
    if (state.kills === MAX_KILLS) await alert('errors', `AWB did not end the delete of the data of ${item.postId} ${MAX_KILLS} times. AWB tries again.`);
  }
  try {
    const flow = item.kind === 'rp' ? moderateRepost : item.kind === 'del' ? forgetPost : moderate;
    const { retryAt } = await flow({ item, cfg, appUserId: appUser, startedAt, rec, state, save, tick });
    state.open = false;
    // A flair change can queue a skipped post again, and its repost and source checks: each starts with new counters. Not while the item waits: the status is then still that of the earlier run.
    const again = item.kind === 'new' ? rec.status.startsWith('skipped:') : item.kind === 'rp' ? rec.repost?.status === 'indexed' : state.flairSkipped;
    if (again && retryAt === undefined) Object.assign(state, { errors: 0, kills: 0, mediaWaits: 0, mediaExtended: undefined });
    await (temporary ? dropPost(item.postId) : save());
    await release(item, leased, retryAt);
    return true;
  } catch (error) {
    state.open = false;
    state.errors += 1;
    logLine(startedAt, { evt: 'error', postId: item.postId, kind: item.kind, mode, error: reasonOf(error), stack: (error as Error).stack });
    if (state.errors >= MAX_ERRORS) {
      if (item.kind !== 'del') return giveUp(item, cfg, rec, reasonOf(error), leased, startedAt);
      if (state.errors === MAX_ERRORS) await alert('errors', `AWB cannot do the delete of the data of ${item.postId} (${reasonOf(error)}). AWB tries again every 15 minutes.`);
    }
    await writeLastError(item, reasonOf(error));
    await save();
    // 1 minute, then 15 minutes: a Reddit outage of a few minutes does not use up the 3 errors. A `del:` item goes on every 15 minutes.
    await release(item, leased, Date.now() + MINUTE * Math.min(15 ** (state.errors - 1), 15));
    return false;
  }
}

/** Plan 5.5, last paragraph: a changed `repostMonths` gives the stored keys their new end, once. The first value that the tick sees is only written down. */
async function applyRepostMonths(months: number): Promise<void> {
  const applied = Number(await readHealth('repostMonthsApplied')); // NaN while none is written
  if (applied === months) return;
  if (!Number.isNaN(applied)) await retimeIndex(applied, months);
  await writeHealth({ repostMonthsApplied: String(months) });
}

export async function tick(): Promise<void> {
  const lock = await lockTick();
  if (lock === undefined) return;
  try {
    const started = Date.now();
    const { config: cfg } = await readConfig();
    // A retime that fails must not stop the items of the tick (the quick rules): the next tick tries again. Mode Off does nothing of the repost flow.
    if (cfg.repost && cfg.mode !== 'off') {
      await applyRepostMonths(cfg.repost.months).catch((error) =>
        console.error(JSON.stringify({ evt: 'error', sub: context.subredditName, reason: 'repostMonths not applied', error: reasonOf(error) })),
      );
    }
    let appUser: string | undefined;
    let worked = 0;
    let succeeded = false;
    const doing: Tick = { decoded: false, failed: false };
    while (worked < MAX_ITEMS && Date.now() - started <= BUDGET_MS) {
      // One decode of an image in a request (plan 5.3): after it, the other kinds of item go on, and the next image is due at the next tick.
      const item = await nextDue(Date.now(), doing.decoded ? 'rp' : undefined);
      if (!item) break;
      if (item.kind !== 'del') worked += 1;
      try {
        appUser ??= await appUserId();
        succeeded = (await runItem(item, cfg, appUser, doing)) || succeeded;
      } catch (error) {
        // The attempt did not even start or end (Redis or Reddit failed outside it): the tick goes on, and the item comes back in a minute.
        console.error(JSON.stringify({ evt: 'error', sub: context.subredditName, postId: item.postId, kind: item.kind, error: reasonOf(error), stack: (error as Error).stack }));
        await Promise.all([enqueue(item, Date.now() + MINUTE), writeLastError(item, reasonOf(error))]).catch(() => undefined);
      }
    }
    // At the end of the tick, so that a killed tick does not look healthy. An error that an item counted in this tick stays (the fetch cap of a repost item).
    await writeHealth({ lastTickAt: String(Date.now()), ...(succeeded && !doing.failed && { errorStreak: '0' }) });
  } finally {
    await unlockTick(lock);
  }
}

/** Every 5 minutes: puts the posts of /new and of the mod queue that the app does not know into the queue (a trigger can be lost). */
export async function sweep(): Promise<void> {
  const subreddit = context.subredditName!;
  const [fresh, held] = await Promise.all([
    reddit.getNewPosts({ subredditName: subreddit, limit: 100 }).all(),
    reddit.getModQueue({ subreddit, type: 'post', limit: 100 }).all(),
  ]);
  const posts = [...new Map([...fresh, ...held].map((post) => [post.id, post])).values()]
    .filter((post) => Date.now() - post.createdAt.getTime() < FRESH_MS);
  if (posts.length > 0) await enqueueUnknown(posts);
}

/**
 * The removals of the app in the last 24 hours: the mod log and the audit must name the same posts (plan 5.4 health, `audit-mismatch`).
 * A removal that is younger than 10 minutes is not final yet.
 */
async function checkAuditMismatch(now: number): Promise<void> {
  const [appUser, entries] = await Promise.all([reddit.getAppUser(), recentAudit(now, 2)]);
  const log = await reddit.getModerationLog({ subredditName: context.subredditName!, moderatorUsernames: [appUser!.username], type: 'removelink', limit: 500 }).all();
  const logged = new Map(log.flatMap(({ target, createdAt }) => (target ? [[target.id, createdAt.getTime()] as const] : [])));
  const audited = new Map(entries.flatMap((e) => ((e.evt === 'decision' || e.evt === 'repost') && e.action === 'remove' ? [[e.postId, e.at] as const] : [])));
  const settled = (at: number) => at >= now - MISMATCH_WINDOW_MS && at <= now - MISMATCH_GRACE_MS;
  const withoutAudit = [...logged].filter(([id, at]) => settled(at) && !audited.has(id)).map(([id]) => id);
  const withoutLog = [...audited].filter(([id, at]) => settled(at) && !logged.has(id)).map(([id]) => id);
  if (withoutAudit.length === 0 && withoutLog.length === 0) return;
  await alert(
    'audit-mismatch',
    [
      'The mod log and the audit of AWB do not agree about the removals of the last 24 hours.',
      ...(withoutAudit.length > 0 ? [`- Removed by AWB with no audit entry: ${withoutAudit.join(', ')}`] : []),
      ...(withoutLog.length > 0 ? [`- Audit entry with no removal in the mod log: ${withoutLog.join(', ')}`] : []),
    ].join('\n\n'),
  );
}

/** Posts that gave up the image fetch (3 errors) in the last hour: a revoked domain or a failing host (plan 5.4 health, `repost-fetch`). */
async function checkRepostFetch(now: number): Promise<void> {
  const posts = new Set((await recentAudit(now, 2)).flatMap((e) => (e.evt === 'repost-skipped' && e.at > now - 60 * MINUTE ? [e.postId] : [])));
  if (posts.size >= REPOST_FETCH_POSTS) {
    await alert('repost-fetch', `AWB could not fetch the images of ${plural(posts.size, 'post')} in the last hour. AWB checks no repost while the image host fails. The quick rules still work.`);
  }
}

/** The first health run of a UTC day writes the numbers of the shadow report into the audit (plan 5.4), so that each day stays readable for 30 days. */
async function writeDailyShadow(cfg: Config, now: number): Promise<void> {
  const day = new Date(now).toISOString().slice(0, 10);
  if (cfg.mode === 'off' || (await readHealth('shadowDay')) === day) return; // nothing to compare while the mode is off
  const report = await buildReport(SHADOW_DAYS, now);
  await audit({
    at: now,
    evt: 'shadow',
    days: SHADOW_DAYS,
    included: report.included,
    tagged: report.included - report.compared,
    compared: report.compared,
    agree: report.agree,
    awbOnly: report.awbOnly.length,
    legacyOnly: report.legacyOnly.length,
    ...(report.p95Ms !== undefined && { p95Ms: report.p95Ms }),
  });
  await writeHealth({ shadowDay: day });
}

/** Every 15 minutes: tells the mods about a stopped tick or queue, a mod log that does not agree with the audit, and settings that turn a rule off (plan 5.4 health). */
export async function health(): Promise<void> {
  const now = Date.now();
  const [{ config, problems }, lastTick, queue] = await Promise.all([readConfig(), readHealth('lastTickAt'), queueStats()]);
  if (problems.length > 0) await alert('config', `AWB does not use these settings, because their values are not valid:\n\n${problems.map((problem) => `- ${problem}`).join('\n')}`);
  if (lastTick === undefined) await alert('tick-stalled', 'No tick of AWB has ended yet. AWB checks no post until the ticks run.');
  else if (now - Number(lastTick) > TICK_STALLED_MS) await alert('tick-stalled', `The last tick of AWB ended ${span(now - Number(lastTick))} ago. AWB checks no post while the ticks do not end.`);
  if (queue.oldest !== undefined && now - queue.oldest > QUEUE_STALLED_MS) {
    await alert('queue-stalled', `The oldest item in the queue of AWB is ${span(now - queue.oldest)} late (${plural(queue.size, 'item')} wait). AWB checks posts slower than they arrive.`);
  }
  await checkAuditMismatch(now);
  if (config.repost) await checkRepostFetch(now);
  await writeDailyShadow(config, now);
}
