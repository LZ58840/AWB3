// Images that AWB cannot check (3.1, U1 to U3). The post stays up, and a report asks a person to look.
import { IMAGE_POST_URL, type ImageSource } from './post';
import type { PostImage, Report } from './types';

// The types that the rules do not read, by the file name: `a.png?x=.gif` is a PNG.
const NOT_PNG_OR_JPG = /^[^?#]*\.(?:gif|gifv|webp|mp4)(?:[?#]|$)/i;

const HOST_MAX = 60; // the text of one report then always fits in the 100 characters of a Reddit report reason

/** The gallery positions that Reddit has not finished or gives no size for. `source` has the images: the post, or the parent of a crosspost. */
export function uncheckedImages(source: ImageSource | undefined, images: PostImage[]): number[] {
  if (!source || !IMAGE_POST_URL.test(source.url) || NOT_PNG_OR_JPG.test(source.url)) return [];
  // S2 (2026-11-15): an 8K PNG had, for some minutes, no gallery entry (single image) or entries with status 0 and no URL (gallery).
  if (source.gallery.length === 0) return images.length === 0 ? [1] : [];
  return source.gallery.flatMap((g, i) => {
    const complete = g.status === 1 && g.width > 0 && g.height > 0; // GalleryMediaStatus.VALID is 1
    return complete || NOT_PNG_OR_JPG.test(g.url) || images.some(({ n }) => n === i + 1) ? [] : [i + 1];
  });
}

/** The host of a link that leaves Reddit. Read with `URL`, not from the text: `https://i.redd.it@evil.example/a` is on evil.example. */
export function otherHost(url: string): string | undefined {
  const host = URL.canParse(url) ? new URL(url).hostname : '';
  return host === '' || /(?:^|\.)(?:reddit\.com|redd\.it)$/.test(host) ? undefined : host.replace(/^www\./, '');
}

// A long host keeps its end: the real domain is there, and an author can write anything before it.
const shortHost = (host: string) => (host.length > HOST_MAX ? `...${host.slice(3 - HOST_MAX)}` : host);

export function uncheckedReports(source: ImageSource | undefined, images: PostImage[]): Report[] {
  const host = source && otherHost(source.url);
  const reasons = host
    ? [`#1: it is on ${shortHost(host)}`]
    : uncheckedImages(source, images).map((n) => `#${n}: Reddit gives no size`);
  return reasons.map((reason) => ({ rule: 'unchecked', text: `AWB could not check image ${reason}` }));
}
