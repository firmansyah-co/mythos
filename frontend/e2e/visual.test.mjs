// The visual regression set's pure parts, fed pictures with known pixels: the PNG reader and
// writer, the shrinking, the comparison, and what is covered before a picture is taken. Run with
// the workbench's tests (`pnpm test`, from frontend/), so CI and scripts/check.sh run them.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  ALLOWED, DELTA, MASK_COLOUR, MASK_PATTERN, MASK_SELECTORS, SCALE, SIZES, VISUAL_SET,
  compare, diffPicture, pictureName, pngOf, pngPixels, shrink,
} from './visual.mjs';

// Written by Python's zlib and struct, not by pngOf: 4×5 RGB, row y on filter y (None, Sub, Up,
// Average, Paeth), so each way a row can be packed is read once.
const OTHER_ENCODER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAFCAIAAADtz9qMAAAAQklEQVR42mNgYDhhy3uiSurEdvUTjIKpQA47BDEJpjIIprILpvIJpooyK51KUd/Jp75TSH2nKAtIhpddkJdPkFcGABpeDkDixckwAAAAAElFTkSuQmCC',
  'base64'
);
const OTHER_PIXELS = [
  [0, 0, 200], [61, 13, 200], [122, 26, 200], [183, 39, 200],
  [17, 101, 200], [78, 114, 207], [139, 127, 214], [200, 140, 221],
  [34, 202, 200], [95, 215, 214], [156, 228, 228], [217, 241, 242],
  [51, 47, 200], [112, 60, 221], [173, 73, 242], [234, 86, 7],
  [68, 148, 200], [129, 161, 228], [190, 174, 0], [251, 187, 28],
];

// CRC-32 (ISO 3309), written here from its polynomial rather than taken from zlib.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crcOf = (bytes) => {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** A picture of pseudo-random pixels, the same each run. */
const picture = (width, height, seed = 7) => {
  const rgb = Buffer.alloc(width * height * 3);
  let s = seed;
  for (let i = 0; i < rgb.length; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    rgb[i] = s >> 16 & 255;
  }
  return { width, height, rgb };
};

test('reads a PNG another encoder wrote, each of its rows packed by a different filter', () => {
  const read = pngPixels(OTHER_ENCODER);
  assert.deepEqual([read.width, read.height, read.channels], [4, 5, 3]);
  const pixels = [];
  for (let y = 0; y < 5; y++) for (let x = 0; x < 4; x++) pixels.push(read.pixel(x, y));
  assert.deepEqual(pixels, OTHER_PIXELS);
});

test('writes a PNG of the picture: its header, its chunks each with their CRC, and pixels that read back', () => {
  const original = picture(37, 23);
  const png = pngOf(original);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunks = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    const type = png.toString('ascii', at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + length);
    assert.equal(png.readUInt32BE(at + 8 + length), crcOf(png.subarray(at + 4, at + 8 + length)), `the CRC of ${type}`);
    chunks.push({ type, data });
    at += 12 + length;
  }
  assert.deepEqual(chunks.map((c) => c.type), ['IHDR', 'IDAT', 'IEND']);
  // 37 wide, 23 high, 8 bits a channel, RGB, deflate, adaptive filters, not interlaced.
  assert.deepEqual([...chunks[0].data], [0, 0, 0, 37, 0, 0, 0, 23, 8, 2, 0, 0, 0]);
  const rows = inflateSync(chunks[1].data);
  assert.equal(rows.length, 23 * (37 * 3 + 1));
  for (let y = 0; y < 23; y++) assert.ok(rows[y * (37 * 3 + 1)] <= 4, `row ${y} names a filter PNG has`);
  const read = pngPixels(png);
  assert.deepEqual([read.width, read.height, read.channels], [37, 23, 3]);
  assert.ok(read.data.equals(original.rgb));
});

test('packs a smooth picture with the filters that suit it, and reads it back', () => {
  // A gradient: each pixel predicts its neighbours, so None is never the smallest row.
  const width = 40, height = 12;
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rgb.set([x * 3 + y * 5, x * 2 + 40, 200 - y * 4], (y * width + x) * 3);
  }
  const png = pngOf({ width, height, rgb });
  const idat = png.subarray(8 + 25 + 8, 8 + 25 + 8 + png.readUInt32BE(8 + 25));
  const rows = inflateSync(idat);
  const filters = new Set(Array.from({ length: height }, (_, y) => rows[y * (width * 3 + 1)]));
  assert.ok(!filters.has(0), `filters used: ${[...filters]}`);
  assert.ok(pngPixels(png).data.equals(rgb));
});

test('shrinks a picture by the mean of each block, RGBA as RGB', () => {
  // 8×4 RGBA: the left block's red counts 0 to 15, the right block's is 200 throughout.
  const data = Buffer.alloc(8 * 4 * 4);
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 8; x++) {
      const i = (y * 8 + x) * 4;
      data[i] = x < 4 ? y * 4 + x : 200;
      data[i + 1] = x < 4 ? 10 : 11;
      data[i + 2] = x < 4 ? 0 : 255;
      data[i + 3] = 255;
    }
  }
  const small = shrink({ width: 8, height: 4, channels: 4, data }, 4);
  assert.deepEqual([small.width, small.height], [2, 1]);
  // The mean of 0..15 is 7.5, rounded to 8.
  assert.deepEqual([...small.rgb], [8, 10, 0, 200, 11, 255]);
});

test('compare counts the pixels moved by more than DELTA, and the box round them', () => {
  const expected = picture(20, 10);
  const same = compare(expected, { ...expected, rgb: Buffer.from(expected.rgb) });
  assert.deepEqual(same, { sameSize: true, differing: 0, worst: 0, box: null });

  const nudged = Buffer.from(expected.rgb);
  const at = (3 * 20 + 5) * 3 + 1; // x 5, y 3, green
  nudged[at] = nudged[at] < 128 ? nudged[at] + DELTA : nudged[at] - DELTA;
  assert.deepEqual(compare(expected, { ...expected, rgb: nudged }), { sameSize: true, differing: 0, worst: DELTA, box: null });

  const moved = Buffer.from(expected.rgb);
  moved[at] = moved[at] < 128 ? moved[at] + DELTA + 1 : moved[at] - DELTA - 1;
  const far = (8 * 20 + 17) * 3; // x 17, y 8, red
  moved[far] = moved[far] < 128 ? 255 : 0;
  const corner = 2; // x 0, y 0, blue
  moved[corner] = moved[corner] < 128 ? moved[corner] + DELTA + 1 : moved[corner] - DELTA - 1;
  const result = compare(expected, { ...expected, rgb: moved });
  assert.equal(result.differing, 3);
  assert.deepEqual(result.box, [0, 0, 18, 9]);
  assert.ok(result.worst > 127);

  assert.deepEqual(compare(expected, picture(20, 11)), { sameSize: false, expected: [20, 10], actual: [20, 11] });
});

test('compare reads a PNG that was read back as it reads the picture that was written', () => {
  const written = picture(12, 9, 3);
  assert.deepEqual(compare(pngPixels(pngOf(written)), written), { sameSize: true, differing: 0, worst: 0, box: null });
});

test('the picture of the differences marks in magenta the pixels that differ, and pales the rest', () => {
  const expected = picture(6, 4);
  const actual = { ...expected, rgb: Buffer.from(expected.rgb) };
  actual.rgb[(2 * 6 + 1) * 3] ^= 0xff; // x 1, y 2
  const diff = diffPicture(expected, actual);
  for (let p = 0; p < 24; p++) {
    const pixel = [...diff.rgb.subarray(p * 3, p * 3 + 3)];
    if (p === 2 * 6 + 1) assert.deepEqual(pixel, MASK_COLOUR);
    else assert.ok(pixel.every((c) => c >= 160), `pixel ${p} is paled: ${pixel}`);
  }
});

test('the pattern covers the clocks, dates and process ids a run shows, and leaves the rest', () => {
  const covered = (text) => [...text.matchAll(new RegExp(MASK_PATTERN, 'g'))].map((m) => m[0]);
  assert.deepEqual(covered('Last batch 04:22:04.963'), ['04:22:04.963']);
  assert.deepEqual(covered('updated 04:32:29.697'), ['04:32:29.697']);
  assert.deepEqual(covered('12/21/2026, 4:21:57 AM'), ['12/21/2026', '4:21:57 AM']);
  assert.deepEqual(covered('published 2026-11-22'), ['2026-11-22']);
  assert.deepEqual(covered('RUNNING · PID 310319'), ['PID 310319']);
  // The default visual fixture and an explicit four-digit override.
  assert.deepEqual(covered('Modbus TCP 127.0.0.1:15040 unit 1'), ['127.0.0.1:15040']);
  assert.deepEqual(covered('Modbus TCP 127.0.0.1:1514 unit 1'), ['127.0.0.1:1514']);
  for (const kept of ['ratio 3/4', 'v1.2.3', 'at 12:30', 'TON T#5s', 'Configured 3', 'build 0.1.0', 'http://127.0.0.1/releases']) {
    assert.deepEqual(covered(kept), [], kept);
  }
});

test('each mask selector is one a page can query', () => {
  for (const selector of MASK_SELECTORS) assert.doesNotThrow(() => document.querySelectorAll(selector), selector);
});

test('every screen of the set is one the e2e photographs, and each is named once', () => {
  const workbench = readFileSync(resolve(__dirname, 'workbench.mjs'), 'utf8');
  const shots = new Set([...workbench.matchAll(/\bshot(?:Of)?\((?:[^()']*,\s*)?'([^']+)'\)/g)].map((m) => m[1]));
  for (const name of VISUAL_SET) assert.ok(shots.has(name), `the e2e photographs ${name}`);
  assert.equal(new Set(VISUAL_SET).size, VISUAL_SET.length);
});

test('the set is drawn at the two target sizes, a quarter of each, and allows no pixel to differ', () => {
  assert.deepEqual(SIZES, [{ width: 1440, height: 900 }, { width: 1024, height: 768 }]);
  for (const size of SIZES) {
    assert.equal(size.width % SCALE, 0);
    assert.equal(size.height % SCALE, 0);
  }
  assert.equal(SCALE, 4);
  assert.equal(ALLOWED, 0);
  assert.equal(pictureName('e2e_6i_fbd_editor', SIZES[1], 'dark'), 'e2e_6i_fbd_editor.1024x768.dark.png');
});
