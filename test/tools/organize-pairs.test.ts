// Tests of tools/organize_pairs.ts: labeled case folders become images/ and calibration-pairs.jsonl, as tools/calibrate.ts reads them.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encode } from 'fast-png';
import { afterAll, describe, expect, it } from 'vitest';
import { decodeRgb, readHeader } from '../../src/core/image/decode';
import { calibrate, readPairs } from '../../tools/calibrate';
import { dirty, organize } from '../../tools/organize_pairs';

const fixtures = fileURLToPath(new URL('../fixtures/images/', import.meta.url));
const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A folder with pairs/<case>/: the files (public fixtures or bytes), manifest.json when a file has a URL, label.json when there is a label. */
function folder(cases: Record<string, { files: Record<string, string | Uint8Array>; label?: object; urls?: Record<string, string> }>): string {
  const dir = mkdtempSync(join(tmpdir(), 'organize-'));
  dirs.push(dir);
  for (const [name, { files, label, urls }] of Object.entries(cases)) {
    const at = join(dir, 'pairs', name);
    mkdirSync(at, { recursive: true });
    for (const [file, from] of Object.entries(files)) {
      if (typeof from === 'string') copyFileSync(join(fixtures, from), join(at, file));
      else writeFileSync(join(at, file), from);
    }
    if (urls) writeFileSync(join(at, 'manifest.json'), JSON.stringify(Object.entries(urls).map(([file, image]) => ({ file, image }))));
    if (label) writeFileSync(join(at, 'label.json'), JSON.stringify(label));
  }
  return dir;
}
const bytes = (file: string) => new Uint8Array(readFileSync(file));

describe('organize', () => {
  it('lists each labeled pair under a name that calibrate.ts finds in images/, and leaves out a case without a label', () => {
    const dir = folder({
      'case-1': { files: { '1.jpg': 't1-a.jpg', '2.jpg': 't1-b.jpg' }, label: { kind: 'od8', subreddit: 'A', pairs: [['2.jpg', '1.jpg']] } },
      'case-repost-x': {
        files: { '1.jpg': 'base-valley.jpg', '2.jpg': 'edit-recompress.jpg' },
        urls: { '1.jpg': 'https://i.redd.it/old.jpg', '2.jpg': 'https://i.ibb.co/q/new.jpg' },
        label: { kind: 'kept', subreddit: 'B', age: '2 months ago', pairs: [['2.jpg', '1.jpg']] },
      },
      'case-9': { files: { '1.jpg': 't1-a.jpg' } },
    });
    expect(organize(dir)).toEqual({ pairs: 2, unlabeled: 1, problems: [] });
    expect(readPairs(dir).pairs.map((p) => [p.kind, p.subreddit, p.query, p.candidate, p.source, p.age])).toEqual([
      ['od8', 'a', 'case-1-2.jpg', 'case-1-1.jpg', 'case-1', undefined],
      ['kept', 'b', 'case-repost-x-2.jpg', 'old.jpg', 'case-repost-x', '2 months ago'], // a Reddit file keeps its Reddit name, as the label files
    ]);
    expect(bytes(join(dir, 'images/old.jpg'))).toEqual(bytes(join(fixtures, 'base-valley.jpg')));
    expect(calibrate(dir).problems).toEqual([]);
  });

  it('makes the other image of a simulated pair once, and it stays the same image to the cascade', () => {
    const dir = folder({ 'case-s': { files: { '2.jpg': 'base-valley.jpg' }, label: { kind: 'simulated', subreddit: 'A', pairs: [['simulated.jpg', '2.jpg']] } } });
    organize(dir);
    const made = bytes(join(dir, 'pairs/case-s/simulated.jpg'));
    expect(made).not.toEqual(bytes(join(fixtures, 'base-valley.jpg')));
    organize(dir);
    expect(bytes(join(dir, 'pairs/case-s/simulated.jpg'))).toEqual(made);
    const report = calibrate(dir);
    expect(report.total.n).toEqual({ kept: 0, reversed: 0, od8: 0, random: 0, phone: 0, simulated: 1, edit: 0 });
    expect(report.total.simulatedRecall).toEqual({ k: 1, n: 1, value: 1 });
  });

  it('shrinks an image over 16 megapixels, which calibrate.ts would leave out', () => {
    const big = encode({ width: 5000, height: 4000, data: new Uint8Array(5000 * 4000 * 3).fill(90), channels: 3, depth: 8 });
    const dir = folder({ 'case-b': { files: { '1.png': big, '2.jpg': 't1-a.jpg' }, label: { kind: 'od8', subreddit: 'A', pairs: [['2.jpg', '1.png']] } } });
    organize(dir);
    const { width, height } = readHeader(bytes(join(dir, 'images/case-b-1.png')));
    expect(width * height).toBeLessThanOrEqual(16e6);
    expect(width / height).toBeCloseTo(1.25, 2);
  }, 60_000);

  it('names a case that it cannot use, and goes on with the others', () => {
    const dir = folder({
      'case-1': { files: { '1.jpg': new Uint8Array([1, 2, 3]) }, label: { kind: 'simulated', subreddit: 'A', pairs: [['simulated.jpg', '1.jpg']] } },
      'case-2': { files: { '1.jpg': 't1-a.jpg', '2.jpg': 't1-b.jpg' }, label: { kind: 'od8', subreddit: 'A', pairs: [['2.jpg', '1.jpg'], ['../../x.jpg', '1.jpg']] } },
      'case-3': { files: { '1.jpg': 't1-a.jpg', '2.jpg': 't1-b.jpg' }, label: { kind: 'od8', subreddit: 'A', pairs: [['2.jpg', '1.jpg']] } },
    });
    const { pairs, problems } = organize(dir);
    expect(pairs).toBe(1);
    expect(problems.map((p) => p.split(':')[0])).toEqual(['case-1', 'case-2']);
    expect(existsSync(join(dir, 'pairs/case-1/simulated.jpg'))).toBe(false);
  });
});

describe('dirty', () => {
  it('is light: at most 5% cropped at each side and at least 60% of the size, for every name', () => {
    const image = decodeRgb(bytes(join(fixtures, 'base-valley.jpg')));
    const sizes = Array.from({ length: 12 }, (_, i) => readHeader(dirty(image, `case-${i}`)));
    for (const { width, height } of sizes) {
      expect(width).toBeLessThanOrEqual(image.width);
      expect(width).toBeGreaterThanOrEqual(Math.floor(image.width * 0.9 * 0.6));
      expect(width / height).toBeGreaterThan((image.width / image.height) * 0.89);
      expect(width / height).toBeLessThan((image.width / image.height) * 1.12);
    }
    expect(new Set(sizes.map((s) => s.width)).size).toBeGreaterThan(5);
  });
});
