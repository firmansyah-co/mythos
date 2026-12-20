// The visual regression set (M4's exit gate): screens the browser e2e reaches, each drawn in both
// themes and at both target sizes, and compared with the picture of it kept in e2e/visual/.
//
// What is kept is the screen four times smaller, each pixel the mean of the 4×4 it replaces:
// layout, colour, a badge, a border or a focus ring still moves it, and the set stays small
// enough for git. Values that change from run to run are covered before the picture is taken:
// live values, clock times, dates, process ids, and the port the run gave the simulated device. What covers them is drawn in magenta, so the
// kept picture shows what is not compared.
//
// The pictures are Chromium's on Linux. Another browser build may draw text a little apart: a
// set red everywhere after a Chromium update is redrawn (`MYTHOS_E2E_VISUALS=write`), looked at,
// and committed with the reason.
//
// This module is pure (PNG in and out, the comparison, the page scripts as text) so the
// workbench's tests run it: see visual.test.mjs.
import { crc32, deflateSync, inflateSync } from 'node:zlib';

/** The screens of the set, by the name the e2e photographs them under. */
export const VISUAL_SET = [
  'e2e_0_sign_in_refused',
  'e2e_2_filled_form',
  'e2e_4_live_tags_after_save',
  'e2e_5a_hmi_arrange',
  'e2e_5b_hmi_preview',
  'e2e_6_operator_runtime',
  'e2e_6f_ladder_editor',
  'e2e_6i_fbd_editor',
  'e2e_6l_sfc_editor',
  'e2e_8m_faceplate_type',
  'e2e_8m_faceplate_popup',
  'e2e_8_settings_users',
];

/** The two target sizes of M4: the desktop the e2e runs at, and the tablet. */
export const SIZES = [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
];

/** How many times smaller the kept picture is than the screen. */
export const SCALE = 4;

/**
 * A pixel differs when one of its channels moved by more than DELTA (of 255), and the picture
 * differs when more than ALLOWED pixels do.
 */
export const DELTA = 4;
export const ALLOWED = 0;

/** What changes from run to run: covered before the picture is taken. */
export const MASK_SELECTORS = [
  '.iofield__value', // an HMI field's value and unit
  '.faceplate__value', // a faceplate's value and unit
  '.faceplate-popup__table td:nth-child(2)', // the diagnostic popup's values
  '[data-testid="tag-row"] > td.num', // the tag table's values
  '.card .props dd.mono', // the task cards' counts and the time of the last batch
  'input[aria-label="Port"]', // the simulated device's port, which the run is given
];
/** Clock times with seconds, dates, process ids and a device's address and port, wherever their text is. */
export const MASK_PATTERN = String.raw`\b\d{1,2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:\s?[AP]M)?|\b\d{1,2}/\d{1,2}/\d{4}\b|\b\d{4}-\d{2}-\d{2}\b|\bPID \d+\b|\b\d{1,3}(?:\.\d{1,3}){3}:\d+\b`;
export const MASK_COLOUR = [255, 0, 255];

/** The pixels of a PNG as Chromium writes one, and as pngOf does (8 bits a channel, RGB or RGBA, not interlaced). */
export function pngPixels(png) {
  let width = 0, height = 0, channels = 4;
  const idat = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    const type = png.toString('ascii', at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || (data[9] !== 2 && data[9] !== 6) || data[12] !== 0) throw new Error('not an 8-bit RGB or RGBA PNG without interlace');
      channels = data[9] === 6 ? 4 : 3;
    }
    if (type === 'IDAT') idat.push(data);
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? out[y * stride + i - channels] : 0;
      const b = y > 0 ? out[(y - 1) * stride + i] : 0;
      const c = y > 0 && i >= channels ? out[(y - 1) * stride + i - channels] : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      out[y * stride + i] = (raw[y * (stride + 1) + 1 + i] + [0, a, b, (a + b) >> 1, paeth][filter]) & 255;
    }
  }
  return {
    width,
    height,
    channels,
    data: out,
    pixel: (x, y) => [...out.subarray(y * stride + x * channels, y * stride + x * channels + 3)],
  };
}

const chunk = (type, data) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
};

/** An RGB picture as a PNG. Each row takes the filter that leaves the smallest sum (PNG §12.8). */
export function pngOf({ width, height, rgb }) {
  const stride = width * 3;
  const rows = Buffer.alloc(height * (stride + 1));
  const line = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    let best = 0, bestSum = Infinity;
    for (let filter = 0; filter < 5; filter++) {
      let sum = 0;
      for (let i = 0; i < stride; i++) {
        const x = rgb[y * stride + i];
        const a = i >= 3 ? rgb[y * stride + i - 3] : 0;
        const b = y > 0 ? rgb[(y - 1) * stride + i] : 0;
        const c = y > 0 && i >= 3 ? rgb[(y - 1) * stride + i - 3] : 0;
        const p = a + b - c;
        const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
        const v = (x - [0, a, b, (a + b) >> 1, paeth][filter]) & 255;
        line[i] = v;
        sum += v < 128 ? v : 256 - v;
      }
      if (sum < bestSum) {
        bestSum = sum;
        best = filter;
        line.copy(rows, y * (stride + 1) + 1);
      }
    }
    rows[y * (stride + 1)] = best;
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8; // bits a channel
  head[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** The picture `factor` times smaller, each pixel the mean of the factor×factor block it replaces. */
export function shrink({ width, height, channels, data }, factor) {
  const w = Math.floor(width / factor), h = Math.floor(height / factor);
  const rgb = Buffer.alloc(w * h * 3);
  const n = factor * factor;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let dy = 0; dy < factor; dy++) {
          const row = (y * factor + dy) * width * channels;
          for (let dx = 0; dx < factor; dx++) sum += data[row + (x * factor + dx) * channels + c];
        }
        rgb[(y * w + x) * 3 + c] = Math.round(sum / n);
      }
    }
  }
  return { width: w, height: h, rgb };
}

const rgbOf = (picture) => picture.rgb ?? picture.data;
const channelsOf = (picture) => (picture.rgb ? 3 : picture.channels);

/**
 * How `actual` differs from `expected`: the pixels whose channel moved by more than `delta`, the
 * largest move, and the box round them, in the pictures' own pixels.
 */
export function compare(expected, actual, delta = DELTA) {
  if (expected.width !== actual.width || expected.height !== actual.height) {
    return { sameSize: false, expected: [expected.width, expected.height], actual: [actual.width, actual.height] };
  }
  const e = rgbOf(expected), a = rgbOf(actual), ec = channelsOf(expected), ac = channelsOf(actual);
  let differing = 0, worst = 0;
  let left = Infinity, top = Infinity, right = -1, bottom = -1;
  for (let y = 0; y < expected.height; y++) {
    for (let x = 0; x < expected.width; x++) {
      const i = (y * expected.width + x) * ec, j = (y * actual.width + x) * ac;
      const moved = Math.max(Math.abs(e[i] - a[j]), Math.abs(e[i + 1] - a[j + 1]), Math.abs(e[i + 2] - a[j + 2]));
      if (moved > worst) worst = moved;
      if (moved > delta) {
        differing += 1;
        left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x); bottom = Math.max(bottom, y);
      }
    }
  }
  return { sameSize: true, differing, worst, box: differing ? [left, top, right + 1, bottom + 1] : null };
}

/** `actual` paled, with the pixels that differ from `expected` in magenta: where to look. */
export function diffPicture(expected, actual, delta = DELTA) {
  const { width, height } = actual;
  const e = rgbOf(expected), a = rgbOf(actual), ec = channelsOf(expected), ac = channelsOf(actual);
  const rgb = Buffer.alloc(width * height * 3);
  for (let p = 0; p < width * height; p++) {
    const i = p * ec, j = p * ac;
    const moved = Math.max(Math.abs(e[i] - a[j]), Math.abs(e[i + 1] - a[j + 1]), Math.abs(e[i + 2] - a[j + 2]));
    for (let c = 0; c < 3; c++) rgb[p * 3 + c] = moved > delta ? MASK_COLOUR[c] : 160 + Math.round(a[j + c] * 0.37);
  }
  return { width, height, rgb };
}

/** The kept picture's file in e2e/visual/: the screen, its size and its theme. */
export const pictureName = (name, { width, height }, theme) => `${name}.${width}x${height}.${theme}.png`;

/**
 * Run in the page before the pictures of a screen: no animation, transition or caret, so a
 * picture is of a screen at rest.
 */
export const STILL_ON = `(() => { const style = document.createElement('style'); style.setAttribute('data-e2e-still', '');
  style.textContent = '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }';
  document.head.append(style); return true; })()`;
export const STILL_OFF = `(() => { document.querySelectorAll('style[data-e2e-still]').forEach((style) => style.remove()); return true; })()`;

/** Two frames, so what was changed is drawn; false after half a second without them. */
export const FRAMES = `new Promise((done) => { const late = setTimeout(() => done(false), 500);
  requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(late); done(true); })); })`;

/**
 * Run in the page: covers what MASK_SELECTORS and MASK_PATTERN find with magenta boxes, in the top
 * layer (a popover) so they are drawn over a modal dialog too. Returns how many it drew.
 */
export const MASK_ON = `(() => {
  const boxes = [];
  const add = (r) => { if (r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight) boxes.push(r); };
  for (const el of document.querySelectorAll(${JSON.stringify(MASK_SELECTORS.join(', '))})) add(el.getBoundingClientRect());
  const pattern = new RegExp(${JSON.stringify(MASK_PATTERN)}, 'g');
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    for (const match of node.textContent.matchAll(pattern)) {
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      const rects = [...range.getClientRects()];
      if (rects.length) rects.forEach(add); else if (node.parentElement) add(node.parentElement.getBoundingClientRect());
    }
  }
  const layer = document.createElement('div');
  layer.setAttribute('data-e2e-masks', '');
  layer.popover = 'manual';
  layer.style.cssText = 'position: fixed; inset: 0; margin: 0; padding: 0; border: 0; width: 100vw; height: 100vh; overflow: visible; background: transparent; pointer-events: none;';
  for (const r of boxes) {
    const box = document.createElement('div');
    box.style.cssText = 'position: fixed; background: rgb(${MASK_COLOUR.join(', ')});'
      + 'left: ' + (Math.floor(r.left) - 1) + 'px; top: ' + (Math.floor(r.top) - 1) + 'px;'
      + 'width: ' + (Math.ceil(r.right) - Math.floor(r.left) + 2) + 'px; height: ' + (Math.ceil(r.bottom) - Math.floor(r.top) + 2) + 'px;';
    layer.append(box);
  }
  document.body.append(layer);
  layer.showPopover();
  return boxes.length;
})()`;
export const MASK_OFF = `(() => { for (const layer of document.querySelectorAll('[data-e2e-masks]')) { layer.hidePopover(); layer.remove(); } return true; })()`;
