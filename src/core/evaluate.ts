import { isDeleted, skipsAsRemoved } from './post';
import { checkAspect } from './rules/aspectRatio';
import { checkFlair } from './rules/flair';
import { checkRateLimit } from './rules/rateLimit';
import { checkMismatch, checkResolutionBad, sizeTypos } from './rules/resolution';
import type { Config, Failure, Mode, PostSnapshot, PostState, RateCandidate, Report } from './types';

export interface SkipInput extends PostState {
  /** Undefined for a deleted account. */
  authorId?: string;
  authorName: string;
  title: string;
  flair?: string;
}

export type StopReason =
  | 'app-post'
  | 'approved'
  | 'removed'
  | 'deleted'
  | 'mode-off'
  | 'rule-off'
  | 'repost-off'
  | 'except-author'
  | 'flair-skip';

export interface StopInput {
  cfg: Config;
  /** The effective mode of the flow: for `rp` the repost mode. */
  mode: Mode;
  post: SkipInput;
  appUserId: string;
  /** The removal on the post is the app's own: it is no reason to stop. */
  removedByApp: boolean;
  /** Ask only about the post, not about the settings: an action that began is finished whatever the settings are now. */
  factsOnly: boolean;
}

const CHECKS: Record<StopReason, (input: StopInput) => boolean> = {
  'app-post': ({ cfg, post, appUserId }) => post.authorId === appUserId && !(cfg.canary && post.title.startsWith('[canary]')), // OD6
  approved: ({ post }) => post.approved,
  removed: ({ post, mode, removedByApp }) => skipsAsRemoved(post, mode) && !removedByApp,
  deleted: ({ post }) => isDeleted(post),
  'mode-off': ({ mode }) => mode === 'off',
  'rule-off': ({ cfg }) => !cfg.sourceComment,
  'repost-off': ({ cfg }) => !cfg.repost,
  'except-author': ({ cfg, post }) => cfg.exceptAuthors.includes(post.authorName),
  'flair-skip': ({ cfg, post }) => post.flair !== undefined && cfg.flairRules.get(post.flair) === 'skip',
};

/** What a mod, the author or the platform did to the post. Every other reason is a setting. */
const FACTS: StopReason[] = ['approved', 'removed', 'deleted'];

/** The reasons of each flow. The first one that is true is written down, so the order counts. */
const REASONS = {
  // Mode off is first: the app then keeps only the status of the post (no audit entry, no log line, no author data), whatever else is true.
  new: ['mode-off', 'app-post', 'approved', 'removed', 'deleted', 'except-author', 'flair-skip'],
  // No app-post and no except-author: only a post that passed `new:` gets a source check. An author who is exempt since then is still checked.
  src: ['approved', 'removed', 'deleted', 'mode-off', 'rule-off', 'flair-skip'],
  // No approved: such a post is stored and not searched (for an action that began, `finishBegun` asks it). No app-post, except-author and flair-skip: the index holds every image post that is alive (D12).
  // Deleted is before removed, unlike in the other flows: the status in the post record has always been this one.
  rp: ['deleted', 'removed', 'repost-off', 'mode-off'],
} satisfies Record<string, StopReason[]>;

/** Why the flow leaves the post alone, or undefined. */
export const stopReason = (flow: keyof typeof REASONS, input: StopInput): StopReason | undefined =>
  REASONS[flow].find((reason: StopReason) => (!input.factsOnly || FACTS.includes(reason)) && CHECKS[reason](input));

/**
 * The quick rules R2 to R6 in legacy order. `history`: the other posts of the author that are near the post in time;
 * it is needed only when the rate-limit rule is on. When the only failure is a size tag with a small typo, it is a report and no failure.
 */
export function evaluateQuick(cfg: Config, post: PostSnapshot, history: RateCandidate[]): { failures: Failure[]; reports: Report[] } {
  const failures = [
    checkFlair(cfg.flairRules, post.flair, post.images),
    cfg.resolutionMismatch ? checkMismatch(post.title, post.images) : undefined,
    cfg.resolutionBad && checkResolutionBad(cfg.resolutionBad, post.images),
    cfg.aspectRatio && checkAspect(cfg.aspectRatio, post.images),
    cfg.rateLimit && checkRateLimit(cfg.rateLimit, post.createdAt, history),
  ].filter((f) => f !== undefined);
  const typos = cfg.resolutionMismatch && failures.length === 1 && failures[0]!.rule === 'resolutionMismatch' ? sizeTypos(post.title, post.images, cfg.resolutionMismatch) : [];
  return typos.length > 0 ? { failures: [], reports: typos.map((text) => ({ rule: 'resolutionMismatch', text })) } : { failures, reports: [] };
}
