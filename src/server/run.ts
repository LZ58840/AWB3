// One attempt at an item: what the tick and the flows share, and what the app writes about it.
import { context } from '@devvit/web/server';
import { effectiveMode, effectiveRepostMode } from '../core/post';
import type { Config, Mode } from '../core/types';
import { audit, type AuditEntry, type Item, type ItemState, type Kind, type PostRecord } from './store';

export const MEDIA_WAITS = 5;

/** What the items of one tick request have done so far: the tick keeps to its budget with it (plan 5.3) and keeps an error that an item counted. */
export interface Tick {
  /** An image was decoded: the tick starts no other `rp:` item. */
  decoded: boolean;
  /** An item counted an error that its end must not erase (the fetch cap of an `rp:` item). */
  failed: boolean;
}

/** One attempt at an item. The flow changes `rec` and `state` and calls `save` after each step that must not be done twice. */
export interface Run {
  item: Item;
  cfg: Config;
  appUserId: string;
  /** When the tick took the item (ms): the `ms` of the log line. */
  startedAt: number;
  rec: PostRecord;
  state: ItemState;
  save: () => Promise<unknown>;
  tick: Tick;
}

/** The mode that governs an item: for `rp:` the repost mode, else the mode of the quick rules (plan 5.2). */
export const modeOf = (cfg: Config, rec: PostRecord, kind: Kind): Mode =>
  kind === 'rp' ? effectiveRepostMode(cfg, rec.firstRepostMode ?? 'enforce') : effectiveMode(cfg, rec.firstMode);

interface LogFields {
  evt: string;
  postId: string;
  kind: Kind;
  mode: Mode;
  rules?: string[];
  action?: string;
  similarity?: number;
  reason?: string;
  error?: string;
  stack?: string;
}

/** One JSON line in the app log (plan 9). It has no title and no URL. */
export function logLine(startedAt: number, { evt, postId, kind, mode, rules = [], action = 'none', ...more }: LogFields): void {
  const line = JSON.stringify({ evt, sub: context.subredditName, postId, kind, mode, rules, action, ms: Date.now() - startedAt, ...more });
  if (evt === 'error') console.error(line);
  else console.log(line);
}

/** What a flow gives back to the tick: nothing, or the time to try the item again. */
export interface Outcome {
  retryAt?: number;
}

/** Writes an audit entry and a log line for it, in the effective mode of the post (for `rp:` the repost mode; `more` can name another). */
export async function record({ item, cfg, rec, startedAt }: Pick<Run, 'item' | 'cfg' | 'rec' | 'startedAt'>, more: Pick<AuditEntry, 'evt'> & Partial<AuditEntry>): Promise<void> {
  const entry: AuditEntry = { at: Date.now(), postId: item.postId, kind: item.kind, mode: modeOf(cfg, rec, item.kind), ...more };
  await audit(entry);
  logLine(startedAt, { evt: entry.evt, postId: entry.postId, kind: entry.kind, mode: entry.mode, rules: entry.rules, action: entry.action, similarity: entry.similarity, reason: entry.reason });
}
