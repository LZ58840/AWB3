import { ORIENTATIONS, orientationOf } from '../post';
import type { Failure, Orientation, PostImage, Size, TypoConfig } from '../types';

// The pattern of legacy `ResolutionMismatch` (rules.py:42), with at most 6 digits: Number() of a very long text is Infinity.
const TAG = /[([]\s?([0-9]{3,6})\s?[Xx×]\s?([0-9]{3,6})\s?[)\]]/g;

export const titleTags = (title: string): Size[] =>
  [...title.matchAll(TAG)].map((m) => ({ width: Number(m[1]), height: Number(m[2]) }));

const mismatches = (tagged: Size[], images: PostImage[]) => images.filter((i) => !tagged.some((t) => t.width === i.width && t.height === i.height));

export function checkMismatch(title: string, images: PostImage[]): Failure | undefined {
  const tagged = titleTags(title);
  const mismatched = mismatches(tagged, images).map(({ width, height }) => ({ width, height }));
  return tagged.length > 0 && mismatched.length > 0 ? { rule: 'resolutionMismatch', tagged, mismatched } : undefined;
}

/** True when at most `n` edits make `a` into `b`: a digit changed, added, missing, or swapped with its neighbour. */
function within(a: string, b: string, n: number): boolean {
  if (a === b) return true;
  if (a !== '' && a[0] === b[0]) return within(a.slice(1), b.slice(1), n);
  if (n === 0) return false;
  const [x, y] = [a.slice(1), b.slice(1)];
  return within(x, y, n - 1) || within(x, b, n - 1) || within(a, y, n - 1) || (a[0] === b[1] && a[1] === b[0] && within(a.slice(2), b.slice(2), n - 1));
}

/** One text for each image that `checkMismatch` fails, when a small typo in a tag explains all of them; else none. */
export function sizeTypos(title: string, images: PostImage[], { typoEdits, acceptSwapped }: TypoConfig): string[] {
  const tagged = titleTags(title);
  const near = (a: number, b: number) => within(String(a), String(b), typoEdits);
  const mismatched = mismatches(tagged, images);
  const texts = mismatched.flatMap((i) => {
    const tag = tagged.find((t) => (near(t.width, i.width) && near(t.height, i.height)) || (acceptSwapped && t.width === i.height && t.height === i.width));
    return tag ? [`Title says ${tag.width}x${tag.height}, image #${i.n} is ${i.width}x${i.height}`] : [];
  });
  return texts.length === mismatched.length ? texts : [];
}

export function checkResolutionBad(min: Partial<Record<Orientation, Size>>, images: PostImage[]): Failure | undefined {
  const sections = ORIENTATIONS.flatMap((orientation) => {
    const m = min[orientation];
    const bad = m ? images.filter((i) => orientationOf(i) === orientation && (i.width < m.width || i.height < m.height)) : [];
    return m && bad.length > 0 ? [{ orientation, min: m, images: bad }] : [];
  });
  return sections.length > 0 ? { rule: 'resolutionBad', sections } : undefined;
}

const SIZE = /^(\d{1,6})\s*[xX×]\s*(\d{1,6})$/;

/** Parses a minimum-size setting. An empty value gives undefined. Throws a message for the mod when the value is bad. */
export function parseSize(text: string): Size | undefined {
  const t = text.trim();
  if (t === '') return undefined;
  const m = SIZE.exec(t);
  if (!m) throw new Error('Write the size as WxH, for example 1920x1080.');
  return { width: Number(m[1]), height: Number(m[2]) };
}
