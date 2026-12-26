import { describe, expect, it } from 'vitest';
import { evaluateQuick, stopReason } from '../../src/core/evaluate';
import { renderComment } from '../../src/core/messages';
import { effectiveMode } from '../../src/core/post';
import { parseAspect } from '../../src/core/rules/aspectRatio';
import type { SkipInput, StopInput, StopReason } from '../../src/core/evaluate';
import type { Config, Mode, Orientation, PostSnapshot, RateCandidate } from '../../src/core/types';
import { A1, A2, A3 } from './appendix';
import { cfg, img, state } from './helpers';

const APP = 't2_app';
const post = (o: Partial<SkipInput> = {}): SkipInput => ({
  ...state(),
  authorId: 't2_user',
  authorName: 'Artist',
  title: 'Nice wallpaper',
  flair: 'Desktop',
  ...o,
});

const ask = (cfg: Config, mode: Mode, post: SkipInput): StopInput => ({ cfg, mode, post, appUserId: APP, removedByApp: false, factsOnly: false });
const newStop = (c: Config, firstMode: Mode, p: SkipInput) => stopReason('new', ask(c, effectiveMode(c, firstMode), p));

// Plan 5.4 step 3 (R1): each check, in the `new:` flow. The result is saved as the status `skipped:{reason}`.
describe('stopReason: the checks', () => {
  it('does not skip an ordinary post', () => {
    expect(newStop(cfg(), 'enforce', post())).toBeUndefined();
    expect(newStop(cfg({ mode: 'dry-run' }), 'dry-run', post())).toBeUndefined();
  });

  it('skips a post of the app account', () => {
    expect(newStop(cfg(), 'enforce', post({ authorId: APP }))).toBe('app-post');
  });

  // OD6: an app-account post is not skipped only when the canary setting is on AND the title starts with [canary].
  it.each([
    ['both', true, '[canary] fixture', undefined],
    ['the setting is off', false, '[canary] fixture', 'app-post'],
    ['the title has no prefix', true, 'fixture [canary]', 'app-post'],
    ['neither', false, 'fixture', 'app-post'],
  ])('canary exception: %s', (_name, canary, title, expected) => {
    expect(newStop(cfg({ canary }), 'enforce', post({ authorId: APP, title }))).toBe(expected);
  });

  it('does not take a post with an unknown author for a post of the app', () => {
    expect(newStop(cfg(), 'enforce', post({ authorId: undefined }))).toBeUndefined();
  });

  it('does not skip a post whose removedBy and removedByCategory are empty texts', () => {
    expect(newStop(cfg(), 'enforce', post({ removedBy: '', removedByCategory: '' }))).toBeUndefined();
  });

  it('skips an approved post', () => {
    expect(newStop(cfg(), 'enforce', post({ approved: true }))).toBe('approved');
  });

  it('skips a removed post, but not an AutoMod-filtered one (AC6)', () => {
    const byMod = post({ removed: true, removedByCategory: 'moderator', removedBy: 'SomeMod' });
    const filtered = post({ removed: true, removedByCategory: 'automod_filtered' });
    expect(newStop(cfg(), 'enforce', byMod)).toBe('removed');
    expect(newStop(cfg(), 'enforce', filtered)).toBeUndefined();
  });

  it('does not skip a removal by the legacy bot while the effective mode is dry-run (plan 5.2)', () => {
    const byLegacy = post({ removed: true, removedByCategory: 'moderator', removedBy: 'AnimewallpaperBot' });
    expect(newStop(cfg({ mode: 'dry-run' }), 'dry-run', byLegacy)).toBeUndefined();
    expect(newStop(cfg({ mode: 'enforce' }), 'dry-run', byLegacy)).toBeUndefined(); // first mode dry-run
    expect(newStop(cfg({ mode: 'enforce' }), 'enforce', byLegacy)).toBe('removed');
  });

  it('gives "removed", not "deleted", when the removed flag is set and the category is deleted', () => {
    // Plan 5.2: isRemoved = removed || ...; the skip "removed" check comes before the skip "deleted" check.
    expect(newStop(cfg(), 'enforce', post({ removed: true, removedByCategory: 'deleted' }))).toBe('removed');
  });

  it('skips a deleted post', () => {
    expect(newStop(cfg(), 'enforce', post({ removedByCategory: 'deleted' }))).toBe('deleted');
    expect(newStop(cfg(), 'enforce', post({ removedByCategory: 'author' }))).toBe('deleted');
  });

  it('skips when the effective mode is off: the mode now, or the mode at the first lease', () => {
    expect(newStop(cfg({ mode: 'off' }), 'enforce', post())).toBe('mode-off');
    expect(newStop(cfg({ mode: 'enforce' }), 'off', post())).toBe('mode-off');
  });

  it('skips an author in exceptAuthors, by exact name (legacy L§1.9)', () => {
    const c = cfg({ exceptAuthors: ['AutoModerator', 'Artist'] });
    expect(newStop(c, 'enforce', post())).toBe('except-author');
    expect(newStop(c, 'enforce', post({ authorName: 'artist' }))).toBeUndefined();
  });

  it('skips a skip flair, and only that flair', () => {
    const flairRules = new Map<string, 'skip' | Orientation[]>([
      ['Other', 'skip'],
      ['Desktop', ['horizontal']],
    ]);
    const c = cfg({ flairRules });
    expect(newStop(c, 'enforce', post({ flair: 'Other' }))).toBe('flair-skip');
    expect(newStop(c, 'enforce', post({ flair: 'Desktop' }))).toBeUndefined();
    expect(newStop(c, 'enforce', post({ flair: undefined }))).toBeUndefined();
  });

  // `src:` asked with `?? ''` before: the same, because no rule can have an empty flair (parseFlairRules).
  it('src: skips a skip flair, and does not skip a post without a flair', () => {
    const c = cfg({ sourceComment: { hours: 1 }, flairRules: new Map([['Other', 'skip' as const]]) });
    expect(stopReason('src', ask(c, 'enforce', post({ flair: 'Other' })))).toBe('flair-skip');
    expect(stopReason('src', ask(c, 'enforce', post({ flair: undefined })))).toBeUndefined();
    expect(stopReason('src', ask(c, 'enforce', post({ flair: '' })))).toBeUndefined();
  });
});

describe('stopReason: the reasons of each flow', () => {
  // Every reason is true here. `CLEAR` makes one of them false.
  const EVERY: StopInput = ask(
    cfg({ exceptAuthors: ['Artist'], flairRules: new Map([['Other', 'skip' as const]]) }),
    'off',
    post({ authorId: APP, approved: true, removed: true, removedByCategory: 'deleted', flair: 'Other' }),
  );
  const repost = { mode: 'enforce' as const, reportOnly: false, months: 6, reportAt: 94, removeAt: 98, gate: 22, ncc: 0.8, minTiles: 85 };
  const settings = (o: Partial<Config>) => (i: StopInput): StopInput => ({ ...i, cfg: { ...i.cfg, ...o } });
  const facts = (o: Partial<SkipInput>) => (i: StopInput): StopInput => ({ ...i, post: { ...i.post, ...o } });
  const CLEAR: Record<StopReason, (i: StopInput) => StopInput> = {
    'app-post': facts({ authorId: 't2_user' }),
    approved: facts({ approved: false }),
    removed: facts({ removed: false }),
    deleted: facts({ removedByCategory: undefined }),
    'mode-off': (i) => ({ ...i, mode: 'enforce' }),
    'rule-off': settings({ sourceComment: { hours: 1 } }),
    'repost-off': settings({ repost }),
    'except-author': settings({ exceptAuthors: [] }),
    'flair-skip': facts({ flair: 'Desktop' }),
  };
  /** The reasons that the flow gives one after the other, when each one that it gave becomes false. */
  const reasons = (flow: Parameters<typeof stopReason>[0], more: Partial<StopInput> = {}): StopReason[] => {
    const given: StopReason[] = [];
    let input = { ...EVERY, ...more };
    for (let reason = stopReason(flow, input); reason && !given.includes(reason); reason = stopReason(flow, input)) {
      given.push(reason);
      input = CLEAR[reason](input);
    }
    return given;
  };

  it.each([
    ['new', ['mode-off', 'app-post', 'approved', 'removed', 'deleted', 'except-author', 'flair-skip'], ['approved', 'removed', 'deleted']],
    ['src', ['approved', 'removed', 'deleted', 'mode-off', 'rule-off', 'flair-skip'], ['approved', 'removed', 'deleted']],
    ['rp', ['deleted', 'removed', 'repost-off', 'mode-off'], ['deleted', 'removed']],
  ] as const)('%s: every reason in its order, only the facts for an action that began, and no "removed" for a removal of the app', (flow, all, onlyFacts) => {
    expect(reasons(flow)).toEqual(all);
    expect(reasons(flow, { factsOnly: true })).toEqual(onlyFacts);
    expect(reasons(flow, { removedByApp: true })).toEqual(all.filter((r) => r !== 'removed'));
  });
});

// R2 to R6 in legacy order (flair, mismatch, bad resolution, aspect ratio, rate limit), then the comment text.
describe('evaluateQuick', () => {
  const T = Date.UTC(2024, 11, 4, 11, 35, 0);
  const snapshot = (o: Partial<PostSnapshot> = {}): PostSnapshot => ({ id: 'cur', createdAt: T, title: 'Nice art', images: [], ...o });
  const SUB = 'Animewallpaper';
  const TYPO = { typoEdits: 1, acceptSwapped: true }; // the defaults

  it('gives no failure when every rule is off', () => {
    expect(evaluateQuick(cfg(), snapshot({ images: [img(100, 100)] }), []).failures).toEqual([]);
  });

  it('renders L Appendix A1: a Desktop post, one 1600x1200 image, tag [1920x1080]', () => {
    const config = cfg({
      resolutionMismatch: TYPO,
      resolutionBad: { horizontal: { width: 1920, height: 1080 } },
      aspectRatio: { horizontal: parseAspect('16:10 to none') },
      flairRules: new Map([['Desktop', ['horizontal' as const]]]),
    });
    const post = snapshot({
      title: 'Nice wallpaper [1920x1080]',
      flair: 'Desktop',
      images: [{ n: 1, url: 'https://i.redd.it/abc123.png', width: 1600, height: 1200 }],
    });
    expect(renderComment(SUB, evaluateQuick(config, post, []).failures)).toBe(A1);
  });

  it('renders L Appendix A2: a vertical image under the Desktop flair', () => {
    const config = cfg({ flairRules: new Map([['Desktop', ['horizontal' as const]]]) });
    const post = snapshot({ flair: 'Desktop', images: [{ n: 1, url: 'https://i.redd.it/v1.jpg', width: 900, height: 1600 }] });
    expect(renderComment(SUB, evaluateQuick(config, post, []).failures)).toBe(A2);
  });

  it('renders L Appendix A3: the fifth post in 24 hours with a limit of 4 (deleted posts count)', () => {
    const MIN = 60_000;
    const HOUR = 60 * MIN;
    const earlier = (id: string, before: number): RateCandidate => ({ id, createdAt: T - before, ...state() });
    const history = [earlier('p1', 20 * HOUR + 15 * MIN), earlier('p2', 5 * HOUR), earlier('p3', HOUR + MIN), earlier('p4', 30_000)];
    const config = cfg({ rateLimit: { hours: 24, posts: 4, countDeleted: true } });
    expect(renderComment(SUB, evaluateQuick(config, snapshot(), history).failures)).toBe(A3);
  });

  it('runs the rules in legacy order: flair, mismatch, bad resolution, aspect ratio, rate limit', () => {
    const config = cfg({
      flairRules: new Map([['Desktop', ['horizontal' as const]]]),
      resolutionMismatch: TYPO,
      resolutionBad: { vertical: { width: 900, height: 1600 } },
      aspectRatio: { vertical: parseAspect('9:21 to 10:16') },
      rateLimit: { hours: 24, posts: 1, countDeleted: false },
    });
    const post = snapshot({ title: '[1920x1080]', flair: 'Desktop', images: [img(800, 1000)] });
    const history = [{ id: 'old', createdAt: T - 60_000, ...state() }];
    expect(evaluateQuick(config, post, history).failures.map((f) => f.rule)).toEqual([
      'flair',
      'resolutionMismatch',
      'resolutionBad',
      'aspectRatio',
      'rateLimit',
    ]);
  });

  it('does not run the mismatch rule when it is off, although the title has a tag that no image matches', () => {
    const post = snapshot({ title: '[1920x1080]', images: [img(800, 600)] });
    expect(evaluateQuick(cfg({ resolutionMismatch: undefined }), post, []).failures).toEqual([]);
  });

  it('does not run a rule that is off, also when its input would fail', () => {
    const config = cfg({ resolutionMismatch: TYPO });
    const post = snapshot({ title: '[1920x1080]', images: [img(800, 600)] });
    expect(evaluateQuick(config, post, []).failures.map((f) => f.rule)).toEqual(['resolutionMismatch']);
  });

  // D1: the number is the gallery position. Legacy would write "#1, #2" here.
  it('numbers failed images by gallery position (D1)', () => {
    const config = cfg({ flairRules: new Map([['Desktop', ['horizontal' as const]]]) });
    const post = snapshot({
      flair: 'Desktop',
      images: [img(1920, 1080, 1), img(900, 1600, 2, 'https://i.redd.it/b.png'), img(800, 1500, 3, 'https://i.redd.it/c.png')],
    });
    expect(renderComment(SUB, evaluateQuick(config, post, []).failures)).toContain(
      '\t- [Image #2](https://i.redd.it/b.png), [Image #3](https://i.redd.it/c.png) are vertical.',
    );
  });

  // 3.1, T4: a small typo in a size tag is a report only when nothing else fails.
  const typo = (n: number) => ({ rule: 'resolutionMismatch', text: `Title says 1980x1080, image #${n} is 1920x1080` });

  it('gives a report for each image and no failure when a typo explains every mismatch', () => {
    const post = snapshot({ title: '[1980x1080]', images: [img(1920, 1080, 1), img(1920, 1080, 2)] });
    expect(evaluateQuick(cfg({ resolutionMismatch: TYPO }), post, [])).toEqual({ failures: [], reports: [typo(1), typo(2)] });
    expect(evaluateQuick(cfg(), post, [])).toEqual({ failures: [], reports: [] });
  });

  it('gives only failures, with every mismatch in them, when another image is no typo or another rule fails', () => {
    const real = snapshot({ title: '[1980x1080]', images: [img(1920, 1080, 1), img(1600, 1200, 2)] });
    expect(evaluateQuick(cfg({ resolutionMismatch: TYPO }), real, [])).toEqual({
      failures: [{ rule: 'resolutionMismatch', tagged: [{ width: 1980, height: 1080 }], mismatched: [{ width: 1920, height: 1080 }, { width: 1600, height: 1200 }] }],
      reports: [],
    });
    const small = evaluateQuick(cfg({ resolutionMismatch: TYPO, resolutionBad: { horizontal: { width: 2560, height: 1440 } } }), snapshot({ title: '[1980x1080]', images: [img(1920, 1080)] }), []);
    expect(small).toEqual({ failures: [expect.objectContaining({ rule: 'resolutionMismatch' }), expect.objectContaining({ rule: 'resolutionBad' })], reports: [] });
  });
});
