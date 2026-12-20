// Generates build/icon.ico from the LoomWeave mark ("shuttle": two threads
// crossing, one over one under). Pure Node: writes 32-bit BGRA BMP frames
// inside an ICO container, no image library needed.
//
//   node scripts/make-icon.mjs
//
// The mark is drawn by sampling the same two polylines the topbar SVG uses,
// with round caps/joins, so the icon and the in-app logo stay identical.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(root, 'build/icon.ico');

// Mark geometry in a -1..1 box (same as the SVG viewBox -12 -8 24 16).
const A = [[-10, -4], [-2.5, -4], [2.5, 4], [10, 4]];   // over thread
const B = [[-10, 4], [-2.5, 4], [2.5, -4], [10, -4]];   // under thread
const STROKE = 2.4;
const BG = [10, 10, 10];        // #0a0a0a, matches the app's --bg
const FG = [230, 230, 230];     // #e6e6e6, matches --fg
const FG_DIM = [125, 125, 125]; // under thread at ~50% over BG

const distSeg = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
  const cx = ax + t * dx, cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
};
const distPath = (px, py, path) => {
  let d = Infinity;
  for (let i = 0; i < path.length - 1; i++) d = Math.min(d, distSeg(px, py, path[i][0], path[i][1], path[i + 1][0], path[i + 1][1]));
  return d;
};

// Render one square frame. Returns { size, pixels: Uint8Array BGRA }.
function render(size) {
  const px = new Uint8Array(size * size * 4);
  // Fit the 24x16 mark into the square with padding; the mark is wider than
  // tall so the vertical extent gets extra room.
  const pad = size * 0.18;
  const scale = (size - pad * 2) / 20;   // 20 = mark width (-10..10)
  const cx = size / 2, cy = size / 2;
  const half = STROKE / 2;
  // Rounded-rectangle background: corner radius scales with the icon so the
  // 16px frame stays legible (about 22% of the side). Coverage is the
  // fraction of the pixel inside the rounded rect, applied to alpha so the
  // corners are transparent on whatever surface Windows composites the icon.
  // Small frames need a slightly larger ratio: at 16px a 22% radius is only
  // 3.5px and the 1px anti-alias ramp leaves the corner almost square.
  const radius = size * (size <= 16 ? 0.27 : 0.22);
  const rampPx = 1;
  const edgeW = 1.5;         // device pixels; a hairline so the icon reads on dark taskbars
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const mx = (x + 0.5 - cx) / scale;
      const my = (y + 0.5 - cy) / scale;
      // Signed distance to the rounded rect centred on the icon.
      const qx = Math.abs(x + 0.5 - cx) - (size / 2 - radius), qy = Math.abs(y + 0.5 - cy) - (size / 2 - radius);
      const dRR = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
      const covBG = Math.max(0, Math.min(1, (rampPx - dRR) / rampPx));
      const edge = dRR > -edgeW;   // inside the outermost ring = edge
      const dA = distPath(mx, my, A);
      const dB = distPath(mx, my, B);
      // Anti-alias with a 1px ramp in device pixels.
      const ramp = 1 / scale;
      const covA = Math.max(0, Math.min(1, (half + ramp - dA) / ramp));
      const covB = Math.max(0, Math.min(1, (half + ramp - dB) / ramp));
      // Composite: under thread first (dim), over thread on top (full).
      const base = edge ? [38, 38, 38] : BG;
      let r = base[0], g = base[1], b = base[2];
      r += (FG_DIM[0] - r) * covB; g += (FG_DIM[1] - g) * covB; b += (FG_DIM[2] - b) * covB;
      r += (FG[0] - r) * covA; g += (FG[1] - g) * covA; b += (FG[2] - b) * covA;
      const i = (y * size + x) * 4;
      px[i] = Math.round(b); px[i + 1] = Math.round(g); px[i + 2] = Math.round(r); px[i + 3] = Math.round(255 * covBG);
    }
  }
  return { size, pixels: px };
}

// ICO container: header + directory + BMP frames (with the AND mask rows,
// which are required by the format even for 32-bit alpha icons).
function buildIco(frames) {
  const headerSize = 6 + frames.length * 16;
  const parts = [];
  let offset = headerSize;
  const dir = [];
  for (const f of frames) {
    const { size, pixels } = f;
    const bmpHeaderSize = 40;
    const maskRowBytes = Math.ceil(size / 32) * 4;
    const maskSize = maskRowBytes * size;
    const dataSize = bmpHeaderSize + pixels.length + maskSize;
    const h = Buffer.alloc(bmpHeaderSize);
    h.writeUInt32LE(bmpHeaderSize, 0);
    h.writeInt32LE(size, 4);
    h.writeInt32LE(size * 2, 8);    // height doubled: XOR + AND images
    h.writeUInt16LE(1, 12);
    h.writeUInt16LE(32, 14);
    h.writeUInt32LE(0, 16);         // BI_RGB, uncompressed
    h.writeUInt32LE(pixels.length + maskSize, 20);
    h.writeInt32LE(2835, 24); h.writeInt32LE(2835, 28);
    h.writeUInt32LE(0, 32); h.writeUInt32LE(0, 36);
    const bmp = Buffer.alloc(pixels.length);
    // BMP rows are bottom-up.
    const row = size * 4;
    for (let y = 0; y < size; y++) Buffer.from(pixels.buffer, (size - 1 - y) * row, row).copy(bmp, y * row);
    // AND mask: 1 = transparent for renderers that ignore the alpha channel.
    // Mirror the rounded corners (alpha < 128) so they drop out everywhere.
    const mask = Buffer.alloc(maskSize, 0);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const a = pixels[((size - 1 - y) * size + x) * 4 + 3];
        if (a < 128) { const byte = y * maskRowBytes + (x >> 3); mask[byte] |= 0x80 >> (x & 7); }
      }
    }
    const frame = Buffer.concat([h, bmp, mask]);
    dir.push({ size: size === 256 ? 0 : size, offset, dataSize });
    parts.push(frame);
    offset += dataSize;
  }
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(frames.length, 4);
  const dirBuf = Buffer.alloc(frames.length * 16);
  frames.forEach((_, i) => {
    const d = dir[i];
    dirBuf.writeUInt8(d.size, i * 16); dirBuf.writeUInt8(d.size, i * 16 + 1);
    dirBuf.writeUInt8(0, i * 16 + 2); dirBuf.writeUInt8(0, i * 16 + 3);
    dirBuf.writeUInt16LE(1, i * 16 + 4); dirBuf.writeUInt16LE(32, i * 16 + 6);
    dirBuf.writeUInt32LE(d.dataSize, i * 16 + 8); dirBuf.writeUInt32LE(d.offset, i * 16 + 12);
  });
  return Buffer.concat([header, dirBuf, ...parts]);
}

mkdirSync(resolve(root, 'build'), { recursive: true });
const sizes = [16, 32, 48, 256];
const ico = buildIco(sizes.map(render));
writeFileSync(OUT, ico);
console.log(`wrote ${OUT} (${sizes.join('/')} px, ${ico.length} bytes)`);
