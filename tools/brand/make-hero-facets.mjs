// The balance card's facets (T-1944): hero-facets.svg drawn as a transparent PNG, 350 by 216 points at 1x, 2x and 3x (and
// the 3x again as `facets.web.png`), because React Native has no polygon. Pure Node, so the pixels do not depend on a
// browser: each pixel is the mean of 4 by 4 samples. The same Node writes the same bytes. Run by hand, not in a build:
//   node tools/brand/make-hero-facets.mjs [out-directory]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES = 4;

/** The shapes of the drawing, in order: a test of "is this point inside", a colour and an opacity. */
function shapes(svg) {
  return [...svg.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<(polygon|path)\s([^>]*?)\/?>/g)].map(([, tag, attributes]) => {
    const a = Object.fromEntries([...attributes.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    const colour = a[tag === 'polygon' ? 'fill' : 'stroke'];
    const rgb = [1, 3, 5].map((i) => parseInt(colour.slice(i, i + 2), 16));
    const pairs = (text) => text.trim().split(/[\s,]+/).map(Number).reduce((out, n, i) => (i % 2 ? (out[out.length - 1].push(n), out) : [...out, [n]]), []);
    if (tag === 'polygon') {
      const points = pairs(a.points);
      // Even-odd rule: a ray to the right crosses the outline an odd number of times.
      const inside = (x, y) => points.reduce((odd, [x1, y1], i) => {
        const [x2, y2] = points[(i + 1) % points.length];
        return (y1 > y) !== (y2 > y) && x < x1 + ((y - y1) / (y2 - y1)) * (x2 - x1) ? !odd : odd;
      }, false);
      return { inside, rgb, alpha: Number(a['fill-opacity']), left: Math.min(...points.map(([x]) => x)) };
    }
    const segments = a.d.split('M').filter(Boolean).flatMap((part) => pairs(part).slice(1).map((end, i) => [pairs(part)[i], end]));
    const half = Number(a['stroke-width']) / 2;
    const near = (x, y, [[x1, y1], [x2, y2]]) => {
      const t = Math.max(0, Math.min(1, ((x - x1) * (x2 - x1) + (y - y1) * (y2 - y1)) / ((x2 - x1) ** 2 + (y2 - y1) ** 2)));
      return Math.hypot(x - x1 - t * (x2 - x1), y - y1 - t * (y2 - y1)) <= half;
    };
    // One path is painted once, so where its lines meet is no brighter.
    return { inside: (x, y) => segments.some((s) => near(x, y, s)), rgb, alpha: Number(a['stroke-opacity']), left: Math.min(...segments.flat().map(([x]) => x)) - half };
  });
}

/** RGBA pixels, straight alpha: each shape laid over the ones before it. */
function draw(list, width, height, scale) {
  const pixels = Buffer.alloc(width * height * 4);
  const start = Math.floor(Math.max(0, Math.min(...list.map((s) => s.left))) * scale);
  for (let py = 0; py < height; py++) {
    for (let px = start; px < width; px++) {
      const sum = [0, 0, 0, 0];
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const x = (px + (sx + 0.5) / SAMPLES) / scale;
          const y = (py + (sy + 0.5) / SAMPLES) / scale;
          let red = 0;
          let green = 0;
          let blue = 0;
          let alpha = 0;
          for (const s of list) {
            if (!s.inside(x, y)) continue;
            red = s.rgb[0] * s.alpha + red * (1 - s.alpha);
            green = s.rgb[1] * s.alpha + green * (1 - s.alpha);
            blue = s.rgb[2] * s.alpha + blue * (1 - s.alpha);
            alpha = s.alpha + alpha * (1 - s.alpha);
          }
          sum[0] += red;
          sum[1] += green;
          sum[2] += blue;
          sum[3] += alpha;
        }
      }
      if (sum[3] > 0) pixels.set([sum[0] / sum[3], sum[1] / sum[3], sum[2] / sum[3], (sum[3] / SAMPLES ** 2) * 255].map(Math.round), (py * width + px) * 4);
    }
  }
  return pixels;
}

function crc32(bytes) {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

/** An 8-bit RGBA PNG holding only what the pixels need, every row unfiltered. */
function encodePng(width, height, rgba) {
  const chunk = (type, body) => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, 'latin1');
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const out = path.resolve(process.argv[2] ?? path.join(here, '../../apps/mobile/assets/hero'));
const list = shapes(fs.readFileSync(path.join(here, 'hero-facets.svg'), 'utf8'));
fs.mkdirSync(out, { recursive: true });
for (const [scale, names] of [[1, ['facets.png']], [2, ['facets@2x.png']], [3, ['facets@3x.png', 'facets.web.png']]]) {
  const png = encodePng(350 * scale, 216 * scale, draw(list, 350 * scale, 216 * scale, scale));
  for (const name of names) fs.writeFileSync(path.join(out, name), png);
}
