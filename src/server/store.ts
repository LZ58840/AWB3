// Redis keys and what they hold (plan 5.5). Only this file names a key.
import { redis } from '@devvit/web/server';
import { decodeSignature, decodeThumbnail, encodeSignature, encodeThumbnail, type Gray, type Signature } from '../core/image/features';
import { addMonths, indexExpiry, weekKey, weekKeys, weekStarts } from '../core/retention';
import type { Mode } from '../core/types';

const DAY = 86_400_000;

export type Kind = 'new' | 'src' | 'rp' | 'del';
export interface Item {
  kind: Kind;
  postId: string;
}

// ---- The queue: a sorted set of `kind:postId` members, scored by the time at which they are due (ms).
const DUE = 'due';
const LEASE_MS = 2 * 60_000;
const memberOf = ({ kind, postId }: Item): string => `${kind}:${postId}`;
const itemOf = (member: string): Item => ({
  kind: member.slice(0, member.indexOf(':')) as Kind,
  postId: member.slice(member.indexOf(':') + 1),
});

export const enqueue = (item: Item, score: number): Promise<number> => redis.zAdd(DUE, { member: memberOf(item), score });

/** The item that is due first, if one is due at `now`. Items of the kind `except` are passed over (the tick does one decode: plan 5.3). */
export async function nextDue(now: number, except?: Kind): Promise<Item | undefined> {
  // shortcut: 50 items are read when one kind is passed over; more than 50 due `rp:` items in front of the others delay them until the next tick.
  const due = await redis.zRange(DUE, 0, now, { by: 'score', limit: { offset: 0, count: except === undefined ? 1 : 50 } });
  return due.map(({ member }) => itemOf(member)).find((item) => item.kind !== except);
}

/** The sweep: adds `new:` for each post that has no record and does not wait in the queue yet. */
export async function enqueueUnknown(posts: { id: string }[]): Promise<number> {
  const [records, waiting] = await Promise.all([redis.mGet(posts.map(({ id }) => `post:${id}`)), redis.zRange(DUE, 0, -1, { by: 'rank' })]);
  const queued = new Set(waiting.map(({ member }) => member));
  const now = Date.now(); // the queue time (by its post time, an old post would look late at once); one score for all: equal scores sort by member, so older posts go first
  const members = posts
    .filter(({ id }, i) => records[i] === null && !queued.has(`new:${id}`))
    .map(({ id }) => ({ member: `new:${id}`, score: now }));
  if (members.length > 0) await redis.zAdd(DUE, ...members);
  return members.length;
}

type Tx = Awaited<ReturnType<typeof redis.watch>>;

/**
 * One transaction on `key`: WATCH, then `check`; if it says yes, MULTI, `queue`, EXEC. Gives 'ran' when EXEC committed, 'no' when `check` said no,
 * and 'raced' when another client changed `key` after the WATCH (EXEC then commits nothing). A transaction that does not reach EXEC is
 * discarded, also when `check` throws: Redis has few transactions for an installation, and an open one holds a place.
 * A committed EXEC gives one result for each queued command; an aborted one gives none (Redis answers nil; the tests answer `[]`, because the
 * harness has no WATCH semantics).
 */
async function guarded(key: string, check: () => Promise<boolean>, queue: (tx: Tx) => Promise<unknown>): Promise<'ran' | 'no' | 'raced'> {
  const tx = await redis.watch(key);
  let executed = false;
  try {
    if (!(await check())) return 'no';
    await tx.multi();
    await queue(tx);
    executed = true; // EXEC ends the transaction, also when it aborts
    const results = await tx.exec();
    return Array.isArray(results) && results.length > 0 ? 'ran' : 'raced';
  } finally {
    if (!executed) await tx.discard();
  }
}

/**
 * Takes an item for 2 minutes: until then no tick sees it as due. Gives the lease score, or nothing when the item is not due any more
 * (another tick leased or finished it) or when another client changed the queue at the same time. A compare-and-set on the score: two
 * ticks that read the same item cannot both take it.
 */
export async function lease(item: Item, now: number): Promise<number | undefined> {
  const member = memberOf(item);
  const taken = await guarded(
    DUE,
    async () => {
      const score = await redis.zScore(DUE, member);
      return score !== undefined && score <= now;
    },
    (tx) => tx.zAdd(DUE, { member, score: now + LEASE_MS }),
  );
  return taken === 'ran' ? now + LEASE_MS : undefined;
}

/**
 * Ends a lease: removes the item, or, with `retryAt`, makes it due again then. Only if its score is still the lease score:
 * another score means that a trigger put the item back during the work, and the item stays for another look. A transaction that
 * another client aborts is tried again; after 5 tries the lease ends by itself, and the guards of the flows (`status` done, `action`, `error`) see to it that the second run changes nothing.
 */
export async function release(item: Item, leased: number, retryAt?: number): Promise<void> {
  const member = memberOf(item);
  for (let attempt = 0; attempt < 5; attempt++) {
    const done = await guarded(
      DUE,
      async () => (await redis.zScore(DUE, member)) === leased,
      (tx) => (retryAt === undefined ? tx.zRem(DUE, [member]) : tx.zAdd(DUE, { member, score: retryAt })),
    );
    if (done !== 'raced') return;
  }
}

// ---- The tick lock. It ends by itself after 45 s, so a killed tick does not hold up the tick of the next minute.
const LOCK = 'lock:tick';

/** Takes the lock. Gives its value (the time at which it ends and a random part), or nothing when another tick holds it. */
export async function lockTick(): Promise<string | undefined> {
  const value = `${Date.now() + 45_000}:${crypto.randomUUID()}`;
  return (await redis.set(LOCK, value, { nx: true, expiration: new Date(Date.now() + 45_000) })) === 'OK' ? value : undefined;
}

/** Gives the lock back, if it is still the lock of this tick: after 45 s another tick may hold it, and that lock stays. */
export async function unlockTick(value: string): Promise<void> {
  await guarded(LOCK, async () => (await redis.get(LOCK)) === value, (tx) => tx.del(LOCK));
}

/** How many items wait, and the due time of the first one. */
export async function queueStats(): Promise<{ size: number; oldest?: number }> {
  const [size, [first]] = await Promise.all([redis.zCard(DUE), redis.zRange(DUE, 0, 0, { by: 'rank' })]);
  return { size, oldest: first?.score };
}

// ---- Health: facts of the app itself. No TTL.
const HEALTH = 'health';
export const readHealth = (field: string): Promise<string | undefined> => redis.hGet(HEALTH, field);
export const writeHealth = (fields: Record<string, string>): Promise<number> => redis.hSet(HEALTH, fields);
export const countError = (): Promise<number> => redis.hIncrBy(HEALTH, 'errorStreak', 1);

/** What failed last, for "AWB: status": the time, the item and the reason (no URL). */
export const writeLastError = (item: Item, reason: string): Promise<number> =>
  writeHealth({ lastError: `${new Date().toISOString().slice(0, 16).replace('T', ' ')} ${item.kind}:${item.postId}: ${reason}` });

/** Gives a post record away (the delete flow made it for a post that the app did not know). */
export const dropPost = (postId: string): Promise<void> => redis.del(`post:${postId}`);

// ---- The rate history of an author: a sorted set of post ids by creation time. It lives as long as the rate window.
export async function recordRate(authorId: string, postId: string, createdAt: number, windowMs: number): Promise<void> {
  const key = `rl:${authorId}`;
  await redis.zAdd(key, { member: postId, score: createdAt });
  await redis.zRemRangeByScore(key, 0, createdAt - windowMs);
  await redis.expire(key, Math.ceil(windowMs / 1000));
}

/** The posts of the author in the window around `createdAt`; the rule decides the edges. */
export const rateHistory = (authorId: string, createdAt: number, windowMs: number) =>
  redis.zRange(`rl:${authorId}`, createdAt - windowMs, createdAt, { by: 'score' });

// ---- The post record: what the app decided about a post and where it stands. No title, body or URL (plan 5.5).
/** The state of one item of a post. `open`: an attempt runs, or was killed. The rest are the step markers of an action. */
export interface ItemState {
  open: boolean;
  leases: number;
  kills: number;
  errors: number;
  mediaWaits: number;
  error?: string;
  /** The decision of the item: the rules that failed, and what the app did or would do. */
  rules?: string[];
  action?: 'none' | 'remove' | 'report' | 'would-remove' | 'would-report';
  replyingAt?: number;
  commentId?: string;
  distinguished?: boolean;
  locked?: boolean;
  reported?: boolean;
  /** `rp:` only: the fetches that failed (3 end the check, plan 5.3). */
  fetchErrors?: number;
  /** Written before `post.remove()`: a kill after the call leaves a removal that the app did not write down. */
  removing?: boolean;
  removed?: boolean;
  /** The one extra wait after `media-timeout` (10 minutes) has been given. */
  mediaExtended?: boolean;
  /** `src:` only: a skip flair ended the check. A flair change starts it again. */
  flairSkipped?: boolean;
}
export const newItemState = (): ItemState => ({ open: false, leases: 0, kills: 0, errors: 0, mediaWaits: 0 });

/** The best match of one image: the post and image that it matches and the numbers of the three stages (plan 5.4 step 4). No URL: Redis holds none. */
export interface RepostMatchRecord {
  /** Gallery positions of the new image and of the matched image. */
  n: number;
  matchPostId: string;
  matchN: number;
  matchCreatedAt: number;
  /** The Hamming distance of the gate, and the variant of the new image that gave it. */
  gate: number;
  variant: string;
  ncc: number;
  changedTiles: number;
  largestBlock: number;
  similarity: number;
}

/** The progress and the result of the `rp:` item, one image at a time (plan 5.4). */
export interface RepostRecord {
  /** The images done. */
  next: number;
  /** The best 10 matches of each image, each of another post, best first (`search`); `conclude` keeps the best one that is alive for each image. */
  matches: RepostMatchRecord[];
  /**
   * Whether the check was due when the first image was done (the post had passed `new:`). An item that began without it (a flair change gave the post
   * its check later) starts again when the check is due, so that all its images are searched.
   */
  searched?: boolean;
  /** None while the item runs. `indexed`: stored, and not acted on (not searched, or searched under a skip flair). `done`: searched and decided. `repost-skipped`: the fetch failed 3 times. */
  status?: 'done' | 'indexed' | 'error' | 'repost-skipped' | `skipped:${string}`;
}

export interface PostRecord {
  /** The mode at the first look at the post (plan 5.2 "effective mode"). */
  firstMode: Mode;
  /** The repost mode at the first lease of the `rp:` item. */
  firstRepostMode?: Mode;
  status: 'pending' | 'done' | 'error' | `skipped:${string}`;
  createdAt?: number;
  items: Partial<Record<Kind, ItemState>>;
  repost?: RepostRecord;
}

export async function loadPost(postId: string): Promise<PostRecord | undefined> {
  const text = await redis.get(`post:${postId}`);
  return text === undefined ? undefined : (JSON.parse(text) as PostRecord);
}

/** The records of many posts, in the order of `postIds`; undefined for a post with no record. */
export async function loadPosts(postIds: string[]): Promise<(PostRecord | undefined)[]> {
  if (postIds.length === 0) return [];
  return (await redis.mGet(postIds.map((id) => `post:${id}`))).map((text) => (text ? (JSON.parse(text) as PostRecord) : undefined));
}

export const savePost = (postId: string, record: PostRecord): Promise<string> =>
  redis.set(`post:${postId}`, JSON.stringify(record), { expiration: new Date(Date.now() + 30 * DAY) });

// ---- The audit: one entry for each decision and each error, in the sorted set of its day.
export interface AuditEntry {
  at: number;
  postId: string;
  kind: Kind;
  /** `repost`: the decision of an `rp:` item. `repost-image-skipped`: one image could not be used. `repost-skipped`: the fetch failed 3 times. */
  evt: 'decision' | 'skip' | 'media-timeout' | 'error' | 'repost' | 'repost-image-skipped' | 'repost-skipped';
  mode: Mode;
  rules?: string[];
  action?: 'none' | 'remove' | 'report' | 'would-remove' | 'would-report';
  reason?: string;
  similarity?: number;
}

/** The numbers of the shadow report, written once a day (plan 5.4): counts and times, no post and no title. */
export interface ShadowEntry {
  at: number;
  evt: 'shadow';
  days: number;
  included: number;
  tagged: number;
  compared: number;
  agree: number;
  awbOnly: number;
  legacyOnly: number;
  p95Ms?: number;
}

type AuditRecord = AuditEntry | ShadowEntry;
export const isShadow = (entry: AuditRecord): entry is ShadowEntry => entry.evt === 'shadow';

export async function audit(entry: AuditRecord): Promise<void> {
  const key = `audit:${new Date(entry.at).toISOString().slice(0, 10)}`;
  await redis.zAdd(key, { member: JSON.stringify(entry), score: entry.at });
  await redis.expire(key, 30 * (DAY / 1000));
}

/** The audit entries of the UTC day of `now` and of the days before it, `days` days in all, oldest first. */
export async function recentAudit(now: number, days: number): Promise<AuditRecord[]> {
  const keys = Array.from({ length: days }, (_, i) => `audit:${new Date(now - (days - 1 - i) * DAY).toISOString().slice(0, 10)}`);
  const lists = await Promise.all(keys.map((key) => redis.zRange(key, 0, -1, { by: 'rank' })));
  return lists.flat().map(({ member }) => JSON.parse(member) as AuditRecord);
}

// ---- The repost index (plan 5.5, 3.1): one hash field for each image, the list of what a post holds, the thumbnails, and the tombstones.
const secondsUntil = (at: number): number => Math.ceil((at - Date.now()) / 1000);
const expiresIn = (seconds: number) => ({ expiration: new Date(Date.now() + seconds * 1000) });

export interface StoredSignature {
  /** `postId:n`, the field of the hash and the end of the key of the thumbnail. */
  id: string;
  postId: string;
  n: number;
  createdAt: number;
  sig: Signature;
}

/** A hash field and the end of its key, as one transaction: a request that dies between two calls leaves no hash without an end. An EXEC that another client aborts is tried again. */
async function putField(key: string, field: string, value: string, seconds: number): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const done = await guarded(
      key,
      async () => true,
      async (tx) => {
        await tx.hSet(key, { [field]: value });
        await tx.expire(key, seconds);
      },
    );
    if (done === 'ran') return;
  }
  throw new Error(`the hash ${key} is busy`);
}

/**
 * Plan 5.4 step 5, in this order: the list of what the post holds, the hash of the image, its thumbnail; then, when its author deleted the post
 * meanwhile (the tombstone `user`), all of it goes again. A removal leaves the data (D10). `last` is the highest gallery position of the post. All three
 * have the end that the week of the post gives, also when the post is checked late; after that end nothing is written.
 */
export async function putSignature(post: { id: string; createdAt: number }, image: { n: number; last: number; sig: Signature; thumbnail: Gray }, months: number): Promise<void> {
  const week = weekKey(post.createdAt);
  const seconds = secondsUntil(indexExpiry(post.createdAt, months));
  if (seconds > 0) {
    await redis.set(`sigidx:${post.id}`, `${week}:${image.last}`, expiresIn(seconds));
    await putField(`sig:${week}`, `${post.id}:${image.n}`, `${post.createdAt}:${encodeSignature(image.sig)}`, seconds);
    await redis.set(`th:${post.id}:${image.n}`, encodeThumbnail(image.thumbnail), expiresIn(seconds));
  }
  if ((await redis.get(`gone:${post.id}`)) === 'user') await dropSignatures(post.id);
}

/** What `sigidx` lists goes: the hash fields, the thumbnails and, last, the list. A post with no list holds nothing. */
export async function dropSignatures(postId: string): Promise<void> {
  const listed = await redis.get(`sigidx:${postId}`);
  if (listed === undefined) return;
  const [week, last] = listed.split(':') as [string, string];
  const ns = Array.from({ length: Number(last) }, (_, i) => i + 1);
  await redis.hDel(`sig:${week}`, ns.map((n) => `${postId}:${n}`));
  await redis.del(...ns.map((n) => `th:${postId}:${n}`), `sigidx:${postId}`);
}

/**
 * The hashes of the images of posts from `from` up to, not including, `to` (the window of the repost check: a newer post is no candidate). A field that
 * cannot be read (another version, a cut value) is skipped and deleted: one bad field must not stop the search for each post of the window.
 */
export async function findSignatures(from: number, to: number): Promise<StoredSignature[]> {
  const weeks = weekKeys(from, to);
  const hashes = await Promise.all(weeks.map((week) => redis.hGetAll(`sig:${week}`)));
  const found: StoredSignature[] = [];
  const deleted: Promise<number>[] = [];
  hashes.forEach((fields, w) => {
    const bad: string[] = [];
    for (const [id, value] of Object.entries(fields)) {
      const colon = value.indexOf(':');
      const createdAt = colon > 0 ? Number(value.slice(0, colon)) : NaN;
      if (createdAt < from || createdAt >= to) continue; // not NaN: a value with no time is bad
      const cut = id.lastIndexOf(':');
      try {
        if (!Number.isFinite(createdAt) || cut < 1) throw new Error('bad field');
        found.push({ id, postId: id.slice(0, cut), n: Number(id.slice(cut + 1)), createdAt, sig: decodeSignature(value.slice(colon + 1)) });
      } catch {
        bad.push(id);
      }
    }
    if (bad.length > 0) deleted.push(redis.hDel(`sig:${weeks[w]}`, bad));
  });
  await Promise.all(deleted);
  return found;
}

/**
 * Plan 5.5, last paragraph: a new `repostMonths` gives the hash key of each week of the old and the new window, and the lists and thumbnails of the posts
 * of the week, the end that the new months give. A week whose end has passed is outside the new window: it goes, with the lists and thumbnails of its posts.
 * The loop starts 3 weeks before the window: the keys live that much longer (`indexExpiry`).
 */
export async function retimeIndex(oldMonths: number, newMonths: number): Promise<void> {
  const now = Date.now();
  for (const start of weekStarts(addMonths(now, -Math.max(oldMonths, newMonths)) - 21 * DAY, now)) {
    const key = `sig:${weekKey(start)}`;
    const fields = await redis.hKeys(key); // `postId:n`, also the end of the key of the thumbnail
    const others = [...new Set(fields.map((field) => `sigidx:${field.slice(0, field.lastIndexOf(':'))}`)), ...fields.map((field) => `th:${field}`)];
    const seconds = secondsUntil(indexExpiry(start, newMonths));
    if (seconds <= 0) await redis.del(key, ...others);
    else await Promise.all([key, ...others].map((k) => redis.expire(k, seconds)));
  }
}

/** The thumbnails of `ids` (`postId:n`) in one read; undefined for one that is not there (it has ended, or its post is deleted). */
export async function readThumbnails(ids: string[]): Promise<(Gray | undefined)[]> {
  if (ids.length === 0) return [];
  return (await redis.mGet(ids.map((id) => `th:${id}`))).map((text) => (text ? decodeThumbnail(text) : undefined));
}

/** A tombstone: `user` for a post that its author deleted (or that is gone), `removed` for any other delete. It closes the race with a running `rp:` step. */
export type Gone = 'user' | 'removed';
export const goneKind = (postId: string): Promise<string | undefined> => redis.get(`gone:${postId}`);
export const markGone = (postId: string, kind: Gone, months: number): Promise<string> =>
  // `nx`: a removal never replaces the record of the author, which can come while the item of the removal runs.
  redis.set(`gone:${postId}`, kind, { nx: kind === 'removed', expiration: new Date(kind === 'user' ? addMonths(Date.now(), months + 1) : Date.now() + DAY) });
