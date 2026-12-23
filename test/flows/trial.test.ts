import { expect, it } from 'vitest';

it('fails on purpose', () => expect(1).toBe(2));
it('is green on the base already', () => expect(1).toBe(1));
