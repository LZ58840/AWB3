// fetchSize reads the size of an image from the start of its file (a post whose data has no size), and not more of the file than it needs.
import { encode as encodeJpeg } from 'jpeg-js';
import { expect, onTestFinished, vi } from 'vitest';
import { fetchSize } from '../../src/server/fetch';
import { test } from './helpers';

const URL = 'https://i.redd.it/a.jpeg';
const KIB = 1024;
const jpeg = new Uint8Array(encodeJpeg({ width: 40, height: 30, data: new Uint8Array(40 * 30 * 4) }, 50).data);
/** The JPEG with `segments` APP1 segments of 60 KiB (an EXIF or a colour profile) before its frame header. */
const withMetadata = (segments: number) => {
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, (60 * KIB) >> 8, 0]), Buffer.alloc(60 * KIB - 2)]);
  return new Uint8Array(Buffer.concat([jpeg.subarray(0, 2), ...Array.from({ length: segments }, () => app1), jpeg.subarray(2)]));
};
/** Serves `bytes` in chunks; then, with `endless`, zeros without an end. */
function serve(bytes: Uint8Array, { chunk = 16 * KIB, endless = false, status = 200 } = {}) {
  let at = 0;
  const seen = { read: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const part = at < bytes.length ? bytes.subarray(at, at + chunk) : endless ? new Uint8Array(chunk) : undefined;
      if (!part) return controller.close();
      at += part.length;
      seen.read += part.length;
      controller.enqueue(part);
    },
    cancel: () => void (seen.cancelled = true),
  });
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status }));
  return seen;
}

test('the size comes from the first chunk, and the rest of the file is cancelled', async () => {
  const seen = serve(jpeg, { endless: true });
  expect(await fetchSize(URL)).toEqual({ width: 40, height: 30 });
  expect(seen.cancelled).toBe(true);
  expect(seen.read).toBeLessThan(64 * KIB);
});

test('a frame header after 180 KiB of metadata, or cut by very small chunks, is found', async () => {
  serve(withMetadata(3));
  expect(await fetchSize(URL)).toEqual({ width: 40, height: 30 });
  serve(jpeg, { chunk: 7 });
  expect(await fetchSize(URL)).toEqual({ width: 40, height: 30 });
});

test('a file with no size in its first 1 MiB, a file that is not an image, and an HTTP error are errors; the stream is cancelled', async () => {
  const seen = serve(withMetadata(30), { endless: true });
  await expect(fetchSize(URL)).rejects.toThrow('JPEG without a frame header');
  expect(seen.cancelled).toBe(true);
  expect(seen.read).toBeLessThan(1200 * KIB);
  serve(new Uint8Array([1, 2, 3]));
  await expect(fetchSize(URL)).rejects.toThrow('not a JPEG or PNG image');
  const refused = serve(jpeg, { status: 403, endless: true });
  await expect(fetchSize(URL)).rejects.toThrow('HTTP 403');
  expect(refused.cancelled).toBe(true);
});

test('only the first 1 MiB is asked for: Devvit gives the app a whole answer, not a stream', async () => {
  serve(jpeg, { status: 206 });
  expect(await fetchSize(URL)).toEqual({ width: 40, height: 30 });
  expect(vi.mocked(globalThis.fetch).mock.lastCall![1]!.headers).toMatchObject({ Range: 'bytes=0-1048575' });
});

test('a fetch that never ends is an error after 5 s, also when the platform ignores the abort signal', async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise(() => undefined));
  const result = expect(fetchSize(URL)).rejects.toThrow('timeout');
  await vi.advanceTimersByTimeAsync(5_000);
  await result;
});

test('only an https URL on the image hosts of Reddit is fetched', async () => {
  const fetched = vi.spyOn(globalThis, 'fetch');
  await expect(fetchSize('https://example.com/a.jpeg')).rejects.toThrow('not an image URL of Reddit');
  expect(fetched).not.toHaveBeenCalled();
});
