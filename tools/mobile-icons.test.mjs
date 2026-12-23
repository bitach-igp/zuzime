// T-1939 (REQ-UX-001): the member app's icons. The list, the Lucide shapes, the generated PNG files and the generated map agree.
// Reads the PNG headers and pixels in Node; no browser. The files are made by tools/brand/make-mobile-icons.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { mapSource } from './brand/make-mobile-icons.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const at = (...p) => path.join(ROOT, ...p);
const icons = JSON.parse(fs.readFileSync(at('tools/brand/mobile-icons.json'), 'utf8'));
const PNG_DIR = at('apps/mobile/assets/icons');
const SVG_DIR = at('tools/brand/lucide');
const MAP = at('apps/mobile/src/components/icons.generated.ts');
const SCALES = [
  [1, ''],
  [2, '@2x'],
  [3, '@3x'],
];
// Metro takes `name.web.png` in place of `name.png` in a web build, whose images have no densities: it holds the 3x pixels.
const FILES = [...SCALES, [3, '.web']];

/** 8-bit RGBA, not interlaced: the pixels row by row. */
function readPng(file) {
  const data = fs.readFileSync(file);
  assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${file} is not a PNG`);
  let width = 0;
  let height = 0;
  const idat = [];
  for (let at = 8; at < data.length; ) {
    const length = data.readUInt32BE(at);
    const type = data.toString('latin1', at + 4, at + 8);
    const body = data.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      assert.deepEqual([body[8], body[9], body[12]], [8, 6, 0], `${file}: 8-bit RGBA, not interlaced`);
    }
    if (type === 'IDAT') idat.push(body);
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? pixels[y * stride + x - 4] : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y > 0 ? pixels[(y - 1) * stride + x - 4] : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      const add = [0, a, b, (a + b) >> 1, paeth][filter];
      pixels[y * stride + x] = (raw[y * (stride + 1) + 1 + x] + add) & 255;
    }
  }
  return { width, height, pixels };
}

const PLAIN = [
  'plus', 'arrow-up-right', 'arrow-down-left', 'arrow-left-right', 'chevron-right', 'chevron-left', 'check', 'coffee', 'utensils', 'train-front',
  'shopping-cart', 'shopping-bag', 'credit-card', 'receipt', 'undo-2', 'landmark', 'link', 'user-round', 'shield-check', 'moon', 'bell', 'gift',
  'users', 'heart-handshake', 'file-text', 'lock', 'smartphone', 'qr-code', 'scan-line', 'calendar-days',
];
const TABS = { 'tab-home': 'house', 'tab-card': 'credit-card', 'tab-club': 'compass', 'tab-pay': 'send', 'tab-help': 'life-buoy' };

test('the list is the set of the card: names, Lucide files and strokes, no name twice', () => {
  const want = [
    ...PLAIN.map((name) => ({ name, lucide: name, stroke: 2 })),
    ...Object.entries(TABS).flatMap(([name, lucide]) => [
      { name, lucide, stroke: 1.75 },
      { name: `${name}-active`, lucide, stroke: 2.25 },
    ]),
  ];
  const by = (a, b) => a.name.localeCompare(b.name);
  assert.equal(new Set(icons.map((i) => i.name)).size, icons.length, 'a name is listed twice');
  assert.deepEqual([...icons].sort(by), want.sort(by));
});

test('the Lucide shapes are exactly the listed ones, with the licence beside them and beside the images', () => {
  const want = [...new Set(icons.map((i) => `${i.lucide}.svg`)), 'LICENSE'].sort();
  assert.deepEqual(fs.readdirSync(SVG_DIR).sort(), want);
  const licence = fs.readFileSync(path.join(SVG_DIR, 'LICENSE'), 'utf8');
  assert.match(licence, /ISC License/);
  assert.match(licence, /The MIT License/);
  assert.equal(fs.readFileSync(path.join(PNG_DIR, 'LICENSE'), 'utf8'), licence);
});

test('each icon has its three files and its web file, and no other file is there', () => {
  const want = [...icons.flatMap((i) => FILES.map(([, suffix]) => `${i.name}${suffix}.png`)), 'LICENSE'].sort();
  assert.deepEqual(fs.readdirSync(PNG_DIR).sort(), want);
});

test('each file is 24, 48 or 72 pixels, white wherever visible, and nothing reaches the edge at 3x', () => {
  for (const { name } of icons) {
    for (const [scale, suffix] of FILES) {
      const file = `${name}${suffix}.png`;
      const { width, height, pixels } = readPng(path.join(PNG_DIR, file));
      assert.deepEqual([width, height], [24 * scale, 24 * scale], file);
      let solid = 0;
      let tinted = 0;
      let edge = 0;
      for (let p = 0; p < width * height; p++) {
        const [r, g, b, a] = pixels.subarray(p * 4, p * 4 + 4);
        if (a === 0) continue;
        if (r !== 255 || g !== 255 || b !== 255) tinted++;
        if (a === 255) solid++;
        const x = p % width;
        const y = Math.floor(p / width);
        if (x === 0 || y === 0 || x === width - 1 || y === height - 1) edge++;
      }
      assert.equal(tinted, 0, `${file} has visible pixels that are not white`);
      assert.ok(solid >= 4 * scale, `${file} has no solid stroke`);
      if (scale === 3) assert.equal(edge, 0, `${file} is clipped at its edge`);
    }
  }
});

test('the web file is the 3x picture', () => {
  for (const { name } of icons) {
    assert.ok(readPng(path.join(PNG_DIR, `${name}.web.png`)).pixels.equals(readPng(path.join(PNG_DIR, `${name}@3x.png`)).pixels), name);
  }
});

test('no two icons are the same picture, at any size', () => {
  for (const [, suffix] of FILES) {
    const seen = new Map();
    for (const { name } of icons) {
      const key = readPng(path.join(PNG_DIR, `${name}${suffix}.png`)).pixels.toString('base64');
      assert.equal(seen.get(key), undefined, `${name}${suffix} is the same picture as ${seen.get(key)}`);
      seen.set(key, name);
    }
  }
});

test('each -active file has more ink than its inactive one', () => {
  const ink = (file) => readPng(path.join(PNG_DIR, file)).pixels.reduce((sum, byte, i) => (i % 4 === 3 ? sum + byte : sum), 0);
  const active = icons.filter((i) => i.name.endsWith('-active'));
  assert.equal(active.length, Object.keys(TABS).length);
  for (const { name } of active) {
    for (const [, suffix] of FILES) {
      assert.ok(ink(`${name}${suffix}.png`) > ink(`${name.replace(/-active$/, '')}${suffix}.png`), `${name}${suffix}`);
    }
  }
});

test('the generated map has one line for each listed icon and is what the script writes now', () => {
  const source = fs.readFileSync(MAP, 'utf8');
  for (const { name } of icons) assert.match(source, new RegExp(`from '\\.\\./\\.\\./assets/icons/${name}\\.png';`), name);
  assert.equal(source.match(/^import /gm).length, icons.length);
  assert.equal(source, mapSource(icons.map((i) => i.name)));
});
