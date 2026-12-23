// The reads of posts from Reddit that the flows share.
import { reddit } from '@devvit/web/server';
import type { Post } from '@devvit/web/server';
import type { T3 } from '@devvit/web/shared';
import type { SkipInput } from '../core/evaluate';

const READS = 10; // Reddit reads at one time

// A post that Reddit does not know any more: the client throws Error("no post <id>") (Post.getById in @devvit/reddit). Any other error is a
// failure of Reddit or of the network, and the item tries again.
const GONE = /^Error: no post /;
export async function getPost(id: string): Promise<Post | undefined> {
  try {
    return await reddit.getPostById(id as T3);
  } catch (error) {
    if (GONE.test(String(error))) return undefined;
    throw error;
  }
}

/** `work` for each item, `READS` at one time: an author with many posts, or a long list of posts, does not start many reads at once. */
export async function inBatches<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += READS) results.push(...(await Promise.all(items.slice(i, i + READS).map(work))));
  return results;
}

export const skipInput = (post: Post): SkipInput => ({
  removed: post.removed,
  spam: post.spam,
  approved: post.approved,
  removedBy: post.removedBy,
  removedByCategory: post.removedByCategory,
  authorId: post.authorId,
  authorName: post.authorName,
  title: post.title,
  flair: post.flair?.text,
});

/** The post that has the images: a crosspost has those of its parent. */
export const loadSource = async (post: Post): Promise<Post | undefined> => (post.crosspostParentId ? getPost(post.crosspostParentId) : post);
