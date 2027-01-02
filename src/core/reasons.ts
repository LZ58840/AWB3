// The reasons of the reports. A report writes no comment, so its reason is all that a mod reads. Each function here keeps its text to REPORT_REASON_MAX.
import { bare } from './messages';

/** The longest report reason that Reddit takes. */
export const REPORT_REASON_MAX = 100;

/** The best match and the number of the other images of the post that match. Rounded down: 100% means that no part of the image changed. At most 80 characters. */
export function repostReason(matches: { matchPostId: string; similarity: number }[]): string {
  const best = matches.reduce((a, b) => (b.similarity > a.similarity ? b : a)); // at a tie, the first image
  const more = matches.length > 1 ? `, ${matches.length - 1} more` : '';
  return `Possible repost of https://redd.it/${bare(best.matchPostId)} (${Math.floor(best.similarity)}% similar${more})`;
}

/** The texts of the reports of one post (at least one), as many as fit; the others are counted. */
export function reportReason(texts: string[]): string {
  const more = (kept: number) => (kept < texts.length ? `; +${texts.length - kept} more` : '');
  for (let kept = texts.length; kept > 0; kept--) {
    const reason = texts.slice(0, kept).join('; ') + more(kept);
    if (reason.length <= REPORT_REASON_MAX) return reason;
  }
  return texts[0]!.slice(0, REPORT_REASON_MAX - more(1).length) + more(1);
}
