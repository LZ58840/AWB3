// The fetch of an image from the image hosts of Reddit.
import { ImageRejected, readHeader } from '../core/image/decode';
import type { Size } from '../core/types';

const FETCH_MS = 10_000; // Devvit ends a request at 30 s: a slow image host must not use all of it
const SIZE_MS = 5_000; // the size of an image is read between the quick checks of a tick
const MAX_HEAD = 1024 * 1024; // metadata before the frame header of a JPEG is far smaller
const REDDIT_IMAGE = /^https:\/\/(?:i|preview)\.redd\.it\//; // the two hosts of the domain request (plan 5.7); the end "/" keeps out a port and a user name

/** Only an https URL on the two image hosts of Reddit; no redirect (it could leave them). A status that is not OK is an error. */
export async function openImage(url: string, ms = FETCH_MS, headers: Record<string, string> = {}): Promise<Response> {
  if (!REDDIT_IMAGE.test(url)) throw new Error('not an image URL of Reddit');
  const request = fetch(url, { headers: { Accept: 'image/jpeg', ...headers }, redirect: 'error', signal: AbortSignal.timeout(ms) });
  let timer: NodeJS.Timeout | undefined;
  // The fetch of Devvit may ignore the signal, so a timer ends the wait too. The race handles a later error of the fetch.
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), ms)));
  const response = await Promise.race([request, late]).finally(() => clearTimeout(timer));
  if (!response.ok) {
    await response.body?.cancel(); // the host gets no more of the connection
    throw new Error(`HTTP ${response.status}`);
  }
  return response;
}

/** What is kept of a fetch error: `HTTP nnn`, `timeout`, the reason of a rejected file, or `fetch failed`. The text of an error can name a host or a path, and Redis and the log hold no URL (AC11). */
export const fetchReason = (error: unknown): string =>
  error instanceof ImageRejected ? error.reason : error instanceof Error && /^(?:HTTP \d{3}|timeout)$/.test(error.message) ? error.message : 'fetch failed';

/** The size of a JPEG or PNG from the start of its file. Range: Devvit gives the app a whole answer, not a stream, so a cancel alone saves nothing. */
export async function fetchSize(url: string): Promise<Size> {
  const response = await openImage(url, SIZE_MS, { Range: `bytes=0-${MAX_HEAD - 1}` });
  let head = new Uint8Array();
  for await (const chunk of response.body ?? []) {
    const longer = new Uint8Array(head.length + chunk.length);
    longer.set(head);
    longer.set(chunk, head.length);
    head = longer;
    try {
      return sizeOf(head);
    } catch (error) {
      if (head.length >= MAX_HEAD) throw error; // else the header may be in the next chunk
    }
  }
  return sizeOf(head);
}

function sizeOf(head: Uint8Array): Size {
  const { width, height } = readHeader(head);
  if (width === 0 || height === 0) throw new ImageRejected('unsupported', 'the header has no size');
  return { width, height };
}
