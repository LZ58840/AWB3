/**
 * Make the input of tools/calibrate.ts from the labeled case folders (plan S9). Run: npx tsx tools/organize_pairs.ts [DIR]
 * DIR: default test/fixtures/private (gitignored, because it holds real images).
 *
 * It reads each DIR/pairs/<case>/label.json: {"kind", "subreddit", "age"?, "pairs": [[new file, older file], ...]} (the kinds of
 * calibrate.ts --help). tools/fetch_reposts.py writes it; for other cases the agent writes it. A case without it is left out.
 * It writes DIR/images/ (the files of the pairs; one over 16 megapixels is made smaller) and DIR/calibration-pairs.jsonl (all of it
 * again at each run: change label.json, not this file). For a "simulated" pair it first makes simulated.jpg: the older file with a
 * light random crop, resize, noise and JPEG compression. The name of the case is the random seed, so the copy can be made again.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeRgb, readHeader, type Rgb } from '../src/core/image/decode';
import { area, clamp, crop, jpeg } from './rgb';

const MAX_PIXELS = 16e6; // calibrate.ts and the app decode no larger image
const READ_MEGAPIXELS = 60; // a real 8900x4797 file is 43

interface Label {
  kind: string;
  subreddit: string;
  age?: string | null;
  pairs: [query: string, candidate: string][];
}

/** Random numbers from 0 to 1 (mulberry32), the same for the same name. */
function random(name: string): () => number {
  let a = createHash('sha256').update(name).digest().readUInt32LE();
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** A repost as users make it: up to 5% cropped at each side, 60 to 100% of the size, noise of up to 4 gray levels, JPEG quality 60 to 90. */
export function dirty(image: Rgb, name: string): Uint8Array {
  const next = random(name);
  const cut = (side: number) => Math.floor(side * 0.05 * next());
  const [left, right, top, bottom] = [cut(image.width), cut(image.width), cut(image.height), cut(image.height)];
  const cropped = crop(image, left, top, image.width - left - right, image.height - top - bottom);
  const scale = Math.min(0.6 + 0.4 * next(), Math.sqrt(MAX_PIXELS / (cropped.width * cropped.height)));
  const small = area(cropped, Math.max(1, Math.floor(cropped.width * scale)), Math.max(1, Math.floor(cropped.height * scale)));
  const noise = 4 * next();
  const data = small.data.map((v) => clamp(v + noise * (2 * next() - 1)));
  return jpeg({ ...small, data }, Math.round(60 + 30 * next()));
}

const read = (file: string) => new Uint8Array(readFileSync(file));

/** The file name in images/. A Reddit image keeps its Reddit name, so that calibrate.ts sees a pair that a label file has too. */
function imageName(folder: string, file: string): string {
  const manifest = join(folder, 'manifest.json');
  const entries = existsSync(manifest) ? (JSON.parse(readFileSync(manifest, 'utf8')) as { file?: string; image?: string }[]) : [];
  const url = entries.find((e) => e.file === file)?.image;
  const at = url ? new URL(url) : undefined;
  return at && /^(i|preview)\.redd\.it$/.test(at.hostname) ? basename(at.pathname) : `${basename(folder)}-${file}`;
}

function copyImage(from: string, to: string): void {
  const bytes = read(from);
  const { width, height } = readHeader(bytes);
  if (width * height <= MAX_PIXELS) return copyFileSync(from, to);
  const scale = Math.sqrt(MAX_PIXELS / (width * height));
  writeFileSync(to, jpeg(area(decodeRgb(bytes, READ_MEGAPIXELS), Math.floor(width * scale), Math.floor(height * scale)), 95)); // the readers look at the bytes, not at the extension
}

/** `pairs`: the number of pairs in the list. `unlabeled`: the cases without label.json. `problems`: the cases that are left out, with the reason. */
export function organize(dir: string): { pairs: number; unlabeled: number; problems: string[] } {
  const problems: string[] = [];
  const lines: string[] = [];
  let unlabeled = 0;
  mkdirSync(join(dir, 'images'), { recursive: true });
  for (const name of readdirSync(join(dir, 'pairs')).sort()) {
    const folder = join(dir, 'pairs', name);
    if (!existsSync(join(folder, 'label.json'))) {
      unlabeled++;
      continue;
    }
    try {
      const { kind, subreddit, age, pairs } = JSON.parse(readFileSync(join(folder, 'label.json'), 'utf8')) as Label;
      const bad = pairs.flat().find((file) => file !== basename(file));
      if (bad) throw new Error(`not a file name: ${bad}`);
      if (kind === 'simulated') {
        for (const [query, candidate] of pairs) {
          if (!existsSync(join(folder, query))) writeFileSync(join(folder, query), dirty(decodeRgb(read(join(folder, candidate)), READ_MEGAPIXELS), name));
        }
      }
      for (const file of new Set(pairs.flat())) copyImage(join(folder, file), join(dir, 'images', imageName(folder, file)));
      for (const [query, candidate] of pairs) {
        lines.push(JSON.stringify({ kind, subreddit, query: imageName(folder, query), candidate: imageName(folder, candidate), source: name, ...(age && { age }) }));
      }
    } catch (e) {
      problems.push(`${name}: ${(e as Error).message}`);
    }
  }
  writeFileSync(join(dir, 'calibration-pairs.jsonl'), `# Written by tools/organize_pairs.ts from pairs/*/label.json\n${lines.join('\n')}\n`);
  return { pairs: lines.length, unlabeled, problems };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = resolve(process.argv[2] ?? fileURLToPath(new URL('../test/fixtures/private', import.meta.url)));
  const { pairs, unlabeled, problems } = organize(dir);
  for (const problem of problems) console.error(`left out: ${problem}`);
  console.log(`${pairs} pairs in ${join(dir, 'calibration-pairs.jsonl')}; ${problems.length} cases left out; ${unlabeled} cases have no label.json`);
}
