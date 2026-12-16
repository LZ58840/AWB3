// The fetch of an image (plan 5.4 step 2), after the security review: the function itself allows only https URLs on the two image hosts of Reddit,
// follows no redirect, reads the body as a stream with a cap of 20 MiB, and trusts a Content-Length only when it is a number. A fetch error is
// stored as `HTTP nnn` or `fetch failed`, so that no host or path of an error text reaches Redis. A fetch that gives up counts as an error (plan 5.3).
import { expect, vi } from 'vitest';
import { fetchImage } from '../../src/server/repost';
import { createCdn } from '../sim/cdn';
import { infoText, recordOf, test } from './helpers';
import { hashOf, image, originalOnly, repostSim, VALLEY } from './repostSupport';

test('fetchImage fetches only an https URL on i.redd.it or preview.redd.it, and asks for nothing else', async () => {
  const cdn = createCdn();
  cdn.serve('https://preview.redd.it/p1.jpg', VALLEY.bytes);
  cdn.serve('https://i.redd.it/p2.jpg', VALLEY.bytes);
  const bad = ['http://i.redd.it/p2.jpg', 'https://example.com/p2.jpg', 'https://i.redd.it.example.com/p2.jpg', 'https://example.com/https://i.redd.it/p2.jpg', 'https://i.redd.it:8443/p2.jpg', 'https://user@i.redd.it/p2.jpg', 'i.redd.it/p2.jpg', ''];
  for (const url of bad) await expect(fetchImage(url), JSON.stringify(url)).rejects.toThrow('not an image URL of Reddit');
  expect(cdn.requests).toEqual([]);
  expect(await fetchImage('https://preview.redd.it/p1.jpg')).toEqual(VALLEY.bytes);
  expect(await fetchImage('https://i.redd.it/p2.jpg')).toEqual(VALLEY.bytes);
});

test('the fetch of an image does not follow a redirect and asks for JPEG or PNG', async (fx) => {
  const { sim } = repostSim(fx);
  await sim.submit({ images: [VALLEY] });
  const original = globalThis.fetch.bind(globalThis);
  let seen: RequestInit | undefined;
  vi.spyOn(globalThis, 'fetch').mockImplementationOnce((input, init) => {
    seen = init;
    return original(input, init);
  });
  await sim.advance('1m');
  expect(seen).toMatchObject({ redirect: 'error', headers: { Accept: 'image/jpeg' } });
});

test('the body is read as a stream that stops at 20 MiB, also when the host sends no length', async (fx) => {
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  originalOnly(sim, post);
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls > 40) controller.close();
      else controller.enqueue(new Uint8Array(1024 * 1024));
    },
  });
  vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => new Response(body, { status: 200 }));
  await sim.advance('2m');
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: post.id, kind: 'rp', evt: 'repost-image-skipped', reason: 'too-large, image #1' }));
  expect(pulls).toBeLessThanOrEqual(23); // 20 MiB and the chunks that the stream had read ahead, not the 40 MiB that the host would send
});

test('a Content-Length that is no number is ignored: the length check is for a number only', async (fx) => {
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => new Response(VALLEY.bytes as BodyInit, { status: 200, headers: { 'content-length': 'many' } }));
  await sim.advance('1m');
  expect(Object.keys(await hashOf(sim))).toEqual([`${post.id}:1`]); // stored at the first try
  expect((await recordOf(sim, post.id))?.items.rp?.fetchErrors).toBeUndefined();
});

test('a fetch error is stored as HTTP nnn or fetch failed: no host or path of the error text is in any Redis value', async (fx) => {
  const { sim } = repostSim(fx);
  const post = await sim.submit({ images: [VALLEY] });
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('request to i.redd.it/x.jpg failed, reason: getaddrinfo ENOTFOUND i.redd.it'));
  await sim.advance('3m');
  expect(await recordOf(sim, post.id)).toMatchObject({ repost: { status: 'repost-skipped' }, items: { rp: { fetchErrors: 3, error: 'fetch failed' } } });
  expect(await sim.audit()).toContainEqual(expect.objectContaining({ postId: post.id, kind: 'rp', evt: 'repost-skipped', reason: 'fetch failed' }));
  const values = (await sim.keys()).map(({ text }) => text).join('\n');
  expect(values).not.toContain('redd.it');
  expect(values).not.toContain('ENOTFOUND');
});

test('the fetch cap counts as an error: the streak and the last error say so, and a success in the same tick does not erase it', async (fx) => {
  const { sim, cdn } = repostSim(fx);
  const failing = await sim.submit({ images: [VALLEY] });
  cdn.fail(failing.gallery[0]!.url, 'notFound');
  await sim.advance('2m'); // the fetch errors 1 and 2
  const fine = await sim.submit({ images: [image('t1-a.jpg')] }); // this post is done in tick 3, with the third fetch error of the first
  await sim.advance('1m');
  expect(await recordOf(sim, failing.id)).toMatchObject({ repost: { status: 'repost-skipped' } });
  expect(await recordOf(sim, fine.id)).toMatchObject({ repost: { status: 'done' } });
  const lines = infoText(await sim.menu('AWB: status')).split('\n');
  expect(lines).toContain('Errors in a row: 1');
  expect(lines).toContain(`Last error: 2026-12-08 10:03 rp:${failing.id}: HTTP 404`);
});
