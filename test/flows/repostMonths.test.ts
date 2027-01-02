// Plan 5.5 (last paragraph) and 7.4: the tick compares `health.repostMonthsApplied` with the setting. A change gives the hash keys of the weeks and the
// lists and thumbnails of their posts the end that the new months give, and deletes the weeks that are outside the new window. It runs only while the repost check is on.
import { redis } from '@devvit/web/server';
import { expect, vi } from 'vitest';
import { T0 } from '../sim/clock';
import type { Sim } from '../sim/sim';
import { DAY, test } from './helpers';
import { image, indexKeys, repostSim, VALLEY } from './repostSupport';

const healthOf = async (sim: Sim) => JSON.parse((await sim.keys()).find(({ key }) => key === 'health')!.text) as Record<string, string>;
const endsOf = async (sim: Sim) => Object.fromEntries((await indexKeys(sim)).map(({ key, expiresAt }) => [key, expiresAt]));

test('a shorter history gives the keys of the weeks that stay a nearer end and deletes the weeks outside it', async (fx) => {
  const { sim, inst } = repostSim(fx, { repostMonths: 6 });
  const old = await sim.submit({ images: [VALLEY, image('t1-b.jpg')] });
  await sim.advance('3m');
  expect((await healthOf(sim)).repostMonthsApplied).toBe('6'); // the first tick with the check on writes the months, and changes no key
  expect(await endsOf(sim)).toMatchObject({ 'sig:2026-50': Date.UTC(2027, 5, 28), [`sigidx:${old.id}`]: Date.UTC(2027, 5, 28), [`th:${old.id}:1`]: Date.UTC(2027, 5, 28), [`th:${old.id}:2`]: Date.UTC(2027, 5, 28) });
  vi.setSystemTime(T0 + 100 * DAY); // Thu 2027-03-18, week 2027-11
  const recent = await sim.submit({ images: [image('t1-a.jpg')] });
  await sim.advance('2m');
  expect(await endsOf(sim)).toMatchObject({ 'sig:2027-11': Date.UTC(2027, 9, 6), [`sigidx:${recent.id}`]: Date.UTC(2027, 9, 6) }); // 2027-03-22 + 6 months + 14 days
  inst.set({ repostMonths: 2 });
  await sim.advance('1m');
  const end = Date.UTC(2027, 5, 5); // 2027-03-22 + 2 months + 14 days
  // Week 2026-50 would end on 2027-02-28 now: it is gone, with the list and the thumbnails of its post. The week of the recent post stays, with the nearer end.
  expect(await endsOf(sim)).toEqual({ 'sig:2027-11': end, [`sigidx:${recent.id}`]: end, [`th:${recent.id}:1`]: end });
  expect((await healthOf(sim)).repostMonthsApplied).toBe('2');
});

test('a shorter history also deletes the oldest keys, which are older than the old months and live only in the margin of 3 weeks', async (fx) => {
  const { sim, inst } = repostSim(fx, { repostMonths: 6 });
  const old = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  vi.setSystemTime(Date.UTC(2027, 5, 20, 10)); // the post of 2026-12-08 is older than 6 months, and its keys end on 2027-06-28
  await sim.advance('1m');
  expect(Object.keys(await endsOf(sim)).sort()).toEqual(['sig:2026-50', `sigidx:${old.id}`, `th:${old.id}:1`]);
  inst.set({ repostMonths: 1 });
  await sim.advance('1m');
  expect(await endsOf(sim)).toEqual({});
});

test('a longer history gives the keys that are still there the later end', async (fx) => {
  const { sim, inst } = repostSim(fx, { repostMonths: 2 });
  const post = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  expect(await endsOf(sim)).toMatchObject({ 'sig:2026-50': Date.UTC(2027, 1, 28), [`sigidx:${post.id}`]: Date.UTC(2027, 1, 28) });
  inst.set({ repostMonths: 8 });
  await sim.advance('1m');
  expect(await endsOf(sim)).toMatchObject({ 'sig:2026-50': Date.UTC(2027, 7, 28), [`sigidx:${post.id}`]: Date.UTC(2027, 7, 28), [`th:${post.id}:1`]: Date.UTC(2027, 7, 28) }); // 2026-12-14 + 8 months + 14 days
  expect((await healthOf(sim)).repostMonthsApplied).toBe('8');
});

test('the months are applied only while the repost check is on: a change while it is off waits for it', async (fx) => {
  const { sim, inst } = repostSim(fx, { repostMonths: 6 });
  const post = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  inst.set({ repostMode: 'off', repostMonths: 2 });
  await sim.advance('2m');
  expect((await healthOf(sim)).repostMonthsApplied).toBe('6');
  expect(await endsOf(sim)).toMatchObject({ [`sigidx:${post.id}`]: Date.UTC(2027, 5, 28) });
  inst.set({ repostMode: 'enforce' });
  await sim.advance('1m');
  expect((await healthOf(sim)).repostMonthsApplied).toBe('2');
  expect(await endsOf(sim)).toMatchObject({ 'sig:2026-50': Date.UTC(2027, 1, 28), [`sigidx:${post.id}`]: Date.UTC(2027, 1, 28) });
});

test('the months are not applied in mode Off: a change waits for the mode', async (fx) => {
  const { sim, inst } = repostSim(fx, { repostMonths: 6 });
  const post = await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  inst.set({ mode: 'off', repostMonths: 2 });
  await sim.advance('2m');
  expect((await healthOf(sim)).repostMonthsApplied).toBe('6');
  expect(await endsOf(sim)).toMatchObject({ 'sig:2026-50': Date.UTC(2027, 5, 28), [`sigidx:${post.id}`]: Date.UTC(2027, 5, 28) });
  inst.set({ mode: 'enforce' });
  await sim.advance('1m');
  expect((await healthOf(sim)).repostMonthsApplied).toBe('2');
  expect(await endsOf(sim)).toMatchObject({ 'sig:2026-50': Date.UTC(2027, 1, 28), [`sigidx:${post.id}`]: Date.UTC(2027, 1, 28) });
});

test('a retime that fails does not stop the tick: the quick rules still act, and the next tick tries again', async (fx) => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { sim, inst } = repostSim(fx, { repostMonths: 6, resolutionBad: true, minHorizontal: '600x300' });
  await sim.submit({ images: [VALLEY] });
  await sim.advance('2m');
  inst.set({ repostMonths: 2 });
  const outage = vi.spyOn(redis, 'hKeys').mockRejectedValue(new Error('Redis timed out'));
  const small = await sim.submit({ images: [{ width: 500, height: 300 }] });
  await sim.advance('1m');
  expect(sim.actions(small.id).map(({ type }) => type)).toEqual(['comment', 'distinguish', 'lock', 'remove']);
  expect((await healthOf(sim)).repostMonthsApplied).toBe('6');
  expect(error.mock.calls.map(([line]) => String(line)).some((line) => line.includes('Redis timed out'))).toBe(true);
  outage.mockRestore();
  await sim.advance('1m');
  expect((await healthOf(sim)).repostMonthsApplied).toBe('2');
});
