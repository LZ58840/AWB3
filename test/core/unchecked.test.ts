import { describe, expect, it } from 'vitest';
import { postImages, type ImageSource } from '../../src/core/post';
import { otherHost, uncheckedImages, uncheckedReports } from '../../src/core/unchecked';
import { img } from './helpers';

type Entry = ImageSource['gallery'][number];
const GALLERY = 'https://www.reddit.com/gallery/abc';
const entry = (o: Partial<Entry> = {}): Entry => ({ url: 'https://i.redd.it/a.png', width: 1920, height: 1080, status: 1, ...o });
const noSize = entry({ width: 0, height: 0 });
const notFinished = entry({ url: '', width: 0, height: 0, status: 2 });
const post = (url: string, ...gallery: Entry[]): ImageSource => ({ url, gallery });
const unchecked = (source: ImageSource) => uncheckedImages(source, postImages(source));

// Expected values: criterion U1 (every host that is not reddit.com or redd.it).
describe('otherHost', () => {
  it.each([
    ['https://imgur.com/a/abc', 'imgur.com'],
    ['https://www.imgur.com/a/abc', 'imgur.com'],
    ['https://i.imgur.com/a.png', 'i.imgur.com'],
    ['HTTPS://IMGUR.COM/a', 'imgur.com'],
    ['http://example.com:8080/a.png', 'example.com'],
    ['https://i.redd.it@evil.example/a.png', 'evil.example'],
    ['https://notreddit.com/a.png', 'notreddit.com'],
    ['https://reddit.com.evil.example/a.png', 'reddit.com.evil.example'],
  ])('%s is on %s', (url, host) => expect(otherHost(url)).toBe(host));

  it.each([
    'https://i.redd.it/a.png',
    'https://preview.redd.it/a.png?width=640',
    'https://v.redd.it/abc',
    'https://redd.it/abc',
    'https://reddit.com/r/a/comments/b',
    'https://www.reddit.com/gallery/abc',
    'https://old.reddit.com/r/a',
    'HTTPS://WWW.REDDIT.COM/r/a',
    '/r/a/comments/b',
    '',
  ])('%j is on no other host', (url) => expect(otherHost(url)).toBeUndefined());
});

// Expected values: criteria U2 and U3.
describe('uncheckedImages', () => {
  it('names the gallery positions that are not finished or have no size', () => {
    expect(unchecked(post(GALLERY, entry(), noSize, entry(), notFinished))).toEqual([2, 4]);
    expect(unchecked(post(GALLERY, entry({ width: 0 }), entry({ height: 0 }), entry({ status: 0 })))).toEqual([1, 2, 3]);
    expect(unchecked(post(GALLERY, entry(), entry()))).toEqual([]);
  });

  it('is image 1 for an image post with no entry, unless the file gave the size', () => {
    const single = post('https://i.redd.it/a.png');
    expect(unchecked(single)).toEqual([1]);
    expect(uncheckedImages(single, [img(1920, 1080)])).toEqual([]);
    expect(uncheckedImages(post('https://i.redd.it/a.png', notFinished), [img(1920, 1080)])).toEqual([]);
  });

  it('leaves out GIF, WebP and video files, alone and in a gallery', () => {
    for (const type of ['gif', 'gifv', 'webp', 'mp4', 'GIF', 'gif?width=640']) {
      const url = `https://i.redd.it/a.${type}`;
      expect(unchecked(post(url))).toEqual([]); // Reddit has no gallery entry for a new image for some minutes
      expect(unchecked(post(url, { ...notFinished, url }))).toEqual([]);
      expect(unchecked(post(GALLERY, { ...noSize, url }, noSize))).toEqual([2]);
    }
  });

  it('reads the type from the file name, not from the query or the fragment', () => {
    for (const end of ['?x=.gif', '#.gif', '?x=.gif#a']) expect(unchecked(post(`https://i.redd.it/a.png${end}`, noSize))).toEqual([1]);
  });

  it('leaves out an entry that has a size, whatever its URL is', () => {
    expect(unchecked(post(GALLERY, entry({ url: '' }), entry({ url: 'https://i.redd.it/a.gif' })))).toEqual([]);
  });

  it('is empty for a post that is no image post, and for a parent that is gone', () => {
    for (const url of ['https://www.reddit.com/r/a/comments/b', 'https://v.redd.it/abc', 'https://imgur.com/a.png']) expect(unchecked(post(url, noSize))).toEqual([]);
    expect(uncheckedImages(undefined, [])).toEqual([]);
  });
});

describe('uncheckedReports', () => {
  it('has one entry for another host', () => {
    expect(uncheckedReports(post('https://www.imgur.com/a/abc'), [])).toEqual([{ rule: 'unchecked', text: 'AWB could not check image #1: it is on imgur.com' }]);
  });

  // Expected texts: the owner's decision of 2027-01-02. One entry for each image never fitted twice in the 100 characters, so only the first was named.
  it.each([
    [[noSize, entry()], 'AWB could not check image #1: Reddit gives no size'],
    [[noSize, entry(), notFinished], 'AWB could not check images #1, #3: Reddit gives no size'],
    [Array(5).fill(noSize), 'AWB could not check images #1, #2, #3, #4, #5: Reddit gives no size'],
    [Array(6).fill(noSize), 'AWB could not check images #1, #2, #3, #4, #5 and 1 more: Reddit gives no size'],
    [[...Array(8).fill(entry()), ...Array(12).fill(noSize)], 'AWB could not check images #9, #10, #11, #12, #13 and 7 more: Reddit gives no size'],
  ])('names up to five images with no size in one entry, and counts the others (%#)', (gallery: Entry[], text) => {
    const source = post(GALLERY, ...gallery);
    expect(uncheckedReports(source, postImages(source))).toEqual([{ rule: 'unchecked', text }]);
    expect(text.length).toBeLessThanOrEqual(100);
  });

  it('has no entry for a post that is complete, a text post, a video or a parent that is gone', () => {
    const complete = post(GALLERY, entry());
    expect(uncheckedReports(complete, postImages(complete))).toEqual([]);
    for (const url of ['https://www.reddit.com/r/a/comments/b', 'https://v.redd.it/abc']) expect(uncheckedReports(post(url), [])).toEqual([]);
    expect(uncheckedReports(undefined, [])).toEqual([]);
  });

  it('cuts a long host at its start, so that the text is at most 100 characters and shows the real domain', () => {
    const host = `preview.redd.it.${'abcdefghi.'.repeat(18)}evil.example`;
    const [report] = uncheckedReports(post(`https://${host}/a.png`), []);
    expect(report!.text).toBe(`AWB could not check image #1: it is on ...${host.slice(-57)}`);
    expect(report!.text.length).toBeLessThanOrEqual(100);
  });
});
