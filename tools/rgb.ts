// RGB image edits of the offline tools (make_similarity_fixtures.ts and organize_pairs.ts).
import { encode as encodeJpeg } from 'jpeg-js';
import type { Rgb } from '../src/core/image/decode';
import { resize } from '../src/core/image/features';

export function crop(img: Rgb, x: number, y: number, w: number, h: number): Rgb {
  const data = new Uint8Array(w * h * 3);
  for (let r = 0; r < h; r++) data.set(img.data.subarray(((y + r) * img.width + x) * 3, ((y + r) * img.width + x + w) * 3), r * w * 3);
  return { width: w, height: h, data };
}

/** Area average: shrinks, and repeats pixels when it enlarges. */
export function area(img: Rgb, w: number, h: number): Rgb {
  const data = new Uint8Array(w * h * 3);
  for (let c = 0; c < 3; c++) {
    const plane = new Uint8Array(img.width * img.height);
    for (let i = 0; i < plane.length; i++) plane[i] = img.data[i * 3 + c]!;
    const small = resize({ width: img.width, height: img.height, data: plane }, w, h).data;
    for (let i = 0; i < small.length; i++) data[i * 3 + c] = Math.round(small[i]!);
  }
  return { width: w, height: h, data };
}

export const clamp = (v: number) => Math.min(255, Math.max(0, Math.round(v)));

const rgba = (img: Rgb) => {
  const out = new Uint8Array(img.width * img.height * 4).fill(255);
  for (let i = 0; i < img.width * img.height; i++) out.set(img.data.subarray(i * 3, i * 3 + 3), i * 4);
  return out;
};
export const jpeg = (img: Rgb, quality: number): Uint8Array => encodeJpeg({ data: rgba(img), width: img.width, height: img.height }, quality).data;
