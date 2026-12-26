// devvit.json is the contract between Devvit and the app: the simulator reads its routes, crons, menus and settings.
import { readFileSync } from 'node:fs';
import { parseAppConfigJson } from '@devvit/shared-types/schemas/config-file.v1.js';
import { expect, test, vi } from 'vitest';
import devvit from '../../devvit.json';

const settings = devvit.settings.subreddit as Record<string, { type: string; validationEndpoint?: string }>;

test('the Devvit CLI schema and cross-field checks accept devvit.json', () => {
  const warn = vi.spyOn(console, 'warn');
  const config = parseAppConfigJson(devvit as never, false);
  expect(warn).not.toHaveBeenCalled(); // an unknown $schema only warns
  expect(config.permissions.redis).toBe(true);
});

test('the validator has teeth: a route outside /internal is rejected', () => {
  expect(() => parseAppConfigJson({ ...devvit, triggers: { onPostSubmit: '/api/oops' } } as never, false)).toThrow(/pattern/);
});

test('permissions: Reddit with moderator scope, Redis, and fetch from the two image hosts of Reddit only', () => {
  const { permissions } = parseAppConfigJson(devvit as never, false);
  expect(permissions.reddit).toMatchObject({ enable: true, scope: 'moderator' });
  expect(permissions.http).toEqual({ enable: true, domains: ['i.redd.it', 'preview.redd.it'] });
  expect(permissions.media).toBe(false);
});

test('only the triggers and cron jobs that do work: post submit, flair update, post delete, tick, sweep and health', () => {
  expect(devvit.triggers).toEqual({
    onPostSubmit: '/internal/triggers/post-submit',
    onPostFlairUpdate: '/internal/triggers/post-flair-update',
    onPostDelete: '/internal/triggers/post-delete',
  });
  expect(devvit.scheduler.tasks).toEqual({
    tick: { endpoint: '/internal/cron/tick', cron: '* * * * *' },
    sweep: { endpoint: '/internal/cron/sweep', cron: '*/5 * * * *' },
    health: { endpoint: '/internal/cron/health', cron: '*/15 * * * *' },
  });
});

test('sourceIgnores keep the tools and the private fixtures out of the review archive', () => {
  expect(devvit.sourceIgnores).toEqual(['tools/**', 'test/fixtures/private/**']);
});

test('three moderator menu items; each form name that a menu can show has a submit route', () => {
  expect(devvit.menu.items.map(({ label, location, forUserType }) => [label, location, forUserType])).toEqual([
    ['AWB: status', 'subreddit', 'moderator'],
    ['AWB: explain', 'post', 'moderator'],
    ['AWB: shadow report', 'subreddit', 'moderator'],
  ]);
  expect(Object.keys(devvit.forms).sort()).toEqual(['info', 'shadowReport']);
});

test('the install settings of plan section 5.6, in display order', () => {
  expect(Object.keys(settings)).toEqual([
    'mode', 'exceptAuthors', 'flairRules',
    'resolutionMismatch', 'resolutionTypoEdits', 'resolutionAcceptSwapped',
    'resolutionBad', 'minHorizontal', 'minVertical', 'minSquare',
    'aspectRatio', 'aspectHorizontal', 'aspectVertical',
    'rateLimit', 'rateLimitHours', 'rateLimitPosts', 'rateLimitCountDeleted',
    'sourceComment', 'sourceHours',
    'repostMode', 'repostReportOnly', 'repostMonths', 'repostReportAt', 'repostRemoveAt', 'repostGate', 'repostNcc', 'repostMinTiles',
  ]);
});

test('free-form settings have a validation route named after the setting; toggles and selects have none', () => {
  for (const [name, setting] of Object.entries(settings)) {
    const free = !['boolean', 'select'].includes(setting.type);
    expect(setting.validationEndpoint, name).toBe(free ? `/internal/settings/validate/${name}` : undefined);
  }
});

test('plan defaults: everything off, one typo in a size tag, rate limit 24 h and 4 posts, source 1 h, a repost is only reported', () => {
  const defaults = Object.fromEntries(Object.entries(devvit.settings.subreddit).map(([name, s]) => [name, (s as { defaultValue?: unknown }).defaultValue]));
  expect(defaults).toMatchObject({
    mode: 'off', exceptAuthors: '', flairRules: '', resolutionMismatch: false, resolutionTypoEdits: 1, resolutionAcceptSwapped: true, resolutionBad: false, aspectRatio: false,
    rateLimit: false, rateLimitHours: 24, rateLimitPosts: 4, rateLimitCountDeleted: false, sourceComment: false, sourceHours: 1,
    repostMode: 'off', repostReportOnly: true, repostMonths: 6, repostReportAt: 94, repostRemoveAt: 98, repostGate: 22, repostNcc: 0.8, repostMinTiles: 85,
  });
});

test('the documents follow the app: PRIVACY has no 30-day thumbnail, and README has the key of every setting', () => {
  const read = (name: string) => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');
  expect(read('PRIVACY.md')).not.toMatch(/30 days from the creation time of the post/);
  const readme = read('README.md');
  expect(Object.keys(settings).filter((key) => !readme.includes(`(\`${key}\`)`))).toEqual([]);
});
