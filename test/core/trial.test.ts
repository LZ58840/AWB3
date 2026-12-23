import { expect, it } from 'vitest';
import { repostAgeText } from '../../src/core/rules/repost';

it('says so when the time is unknown', () => expect(repostAgeText(Number.NaN, 0)).toBe('at an unknown time'));
