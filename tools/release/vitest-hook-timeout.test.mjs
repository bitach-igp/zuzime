// T-1434: apps/api and apps/worker build a PGlite schema in `beforeAll` (createTestDatabase), which a loaded runner can push past vitest's
// default 10 s hook timeout. Their vitest configs raise hookTimeout to at least 60 s, change nothing else (no include, pool or environment
// override, so CI's `vitest run .pg.test.ts` still filters the same files), and leave testTimeout alone. Run by the root `pnpm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

for (const app of ['api', 'worker']) {
  test(`apps/${app} vitest config sets hookTimeout to at least 60 000 and nothing else`, () => {
    const text = fs.readFileSync(path.join(root, 'apps', app, 'vitest.config.ts'), 'utf8');
    const code = text.replace(/^\s*\/\/.*$/gm, '');
    const m = /hookTimeout:\s*([\d_]+)/.exec(code);
    assert.ok(m, 'hookTimeout is set');
    assert.ok(Number(m[1].replaceAll('_', '')) >= 60_000, `hookTimeout is ${m[1]}`);
    assert.doesNotMatch(code, /\b(include|exclude|pool|environment|testTimeout|poolOptions|fileParallelism|projects|workspace)\b/);
  });
}

// T-1644: apps/admin walks its own tree with the TypeScript compiler in a few tests, which a loaded runner pushes past vitest's 5 s default.
// Its config sets one package-level testTimeout (the opposite of api/worker above, which leave it alone); a per-test limit stays only where
// a test needs more than that value. The guard reads only what vitest reads as a limit: the trailing number of an it/test/describe call, a
// `{ timeout: N }` options argument of one, and a `testTimeout` setting (vi.setConfig). A bare `f({ ... }, 2)` or a fixture key
// `timeout: 900` inside a test body is not a limit.
const num = (t) => Number(t.replaceAll('_', ''));

// The source with comments removed and the inside of every string, template and regex literal filled with `_`, so what is left is only
// code: a quote in a regex, a `src/**/*.ts` glob or `http://` in a string, or a `test(` named in a message cannot confuse the scan.
function mask(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      for (; j < text.length && text[j] !== c; j++) if (text[j] === '\\') j++;
      out += c + '_'.repeat(Math.max(0, j - i - 1)) + c;
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
      out += ' ';
    } else if (c === '/' && /(^|[(,=:[!&|?{;>+*%~^-]|\breturn|\btypeof|\bcase)\s*$/.test(out)) {
      let j = i + 1;
      for (let inClass = false; j < text.length && (inClass || text[j] !== '/'); j++) {
        if (text[j] === '\\') j++;
        else if (text[j] === '[') inClass = true;
        else if (text[j] === ']') inClass = false;
      }
      out += '/' + '_'.repeat(Math.max(0, j - i - 1)) + '/';
      i = j;
    } else out += c;
  }
  return out;
}

// The top-level arguments of the call whose `(` is at `open` in masked code, as source text.
function callArgs(code, open) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) {
        args.push(code.slice(start, i).trim());
        return args.filter((a) => a !== '');
      }
    } else if (c === ',' && depth === 1) {
      args.push(code.slice(start, i).trim());
      start = i + 1;
    }
  }
  throw new Error('unbalanced call while scanning for per-test limits');
}

function perTestLimits(source) {
  const code = mask(source);
  const found = [];
  for (const m of code.matchAll(/\b(?:it|test|describe)(?:\.\w+)*\s*\(/g)) {
    const args = callArgs(code, m.index + m[0].length - 1);
    const last = args.at(-1) ?? '';
    if (args.length > 1 && /^[\d_]+$/.test(last)) found.push({ n: num(last), text: `${m[0]}... , ${last})` });
    for (const a of args.slice(1)) {
      const o = /^\{[\s\S]*\}$/.exec(a) && /\btimeout:\s*([\d_]+)/.exec(a);
      if (o) found.push({ n: num(o[1]), text: `${m[0]}... { timeout: ${o[1]} }` });
    }
  }
  for (const m of code.matchAll(/\btestTimeout:\s*([\d_]+)/g)) found.push({ n: num(m[1]), text: m[0] });
  return found;
}

function listTests(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : listTests(full);
    return /\.test\.tsx?$/.test(e.name) ? [full] : [];
  });
}

test('perTestLimits reads a trailing number, an options object and a testTimeout setting, and nothing a test body merely contains', () => {
  const limits = (src) => perTestLimits(src).map((l) => l.n);
  assert.deepEqual(limits("it('a', async () => { await x(); }, 30_000);"), [30_000]);
  assert.deepEqual(limits("it.skip('a', () => {}, 60_000); // note"), [60_000]);
  assert.deepEqual(limits("test('a', { timeout: 100 }, () => {});"), [100]);
  assert.deepEqual(limits("describe('a', () => { vi.setConfig({ testTimeout: 10 }); });"), [10]);
  // not limits: a bare call with a trailing number, a fixture key, a number in a string or a template, comments
  assert.deepEqual(limits("it('a', () => { f({ a: 1 }, 2); const o = { timeout: 900 }; const p = [1, 2]; g(h(3), 4); });"), []);
  assert.deepEqual(limits("it('a, 5)', () => { const s = `x, 7)`; expect(retry({ timeout: 800 }, 3)).toBe(1); });"), []);
  assert.deepEqual(limits("// it('a', fn, 5);\n/* test('b', fn, 6) */\nit('c', () => {\n  f(1, 2); // }, 9)\n});"), []);
  assert.deepEqual(limits("const url = 'http://x'; it('a', () => {}, 40_000);"), [40_000]);
  assert.deepEqual(limits("const g = 'src/**/*.ts'; it('a', () => { expect(p).toMatch(/sp\\['error'\\]/g); }, 31_000);"), [31_000]);
  assert.deepEqual(limits("it('a', () => { const m = 'it(\\'x\\', f, 1)'; });"), []);
});

test('apps/admin vitest config sets testTimeout to at least 30 000, and no admin test carries a per-test limit at or below it', () => {
  const config = mask(fs.readFileSync(path.join(root, 'apps', 'admin', 'vitest.config.ts'), 'utf8'));
  const m = /testTimeout:\s*([\d_]+)/.exec(config);
  assert.ok(m, 'testTimeout is set');
  const floor = num(m[1]);
  assert.ok(floor >= 30_000, `testTimeout is ${m[1]}`);
  const files = listTests(path.join(root, 'apps', 'admin', 'src'));
  assert.ok(files.length > 0, 'the walk finds the admin test files');
  const tooLow = [];
  for (const file of files) {
    for (const lim of perTestLimits(fs.readFileSync(file, 'utf8'))) {
      if (lim.n <= floor) tooLow.push(`${path.relative(root, file)}: ${lim.text}`);
    }
  }
  assert.deepEqual(tooLow, []);
});
