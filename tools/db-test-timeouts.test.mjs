// T-1708: a test or a `beforeEach` that builds a real-schema database in its own body carries an explicit timeout, so vitest's
// 5 s test default cannot fail it on a loaded runner. Hooks that run once (`beforeAll`) are bounded by the package hookTimeout and are not read.
// The `beforeEach` timeout in `apps/api/src/bootstrap/bootstrap.test.ts` documents intent: the package hook timeout is already 60 s.
// A `beforeAll` that relies on the package hook timeout is out of scope. Each scanned file must also hold at least one database
// builder call, so a renamed helper cannot make the scan pass silently (T-1717).
// Node only: `node --test tools/db-test-timeouts.test.mjs`. It reads the test files as text and runs nothing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const FILES = [
  'apps/api/src/auth-otp-binding.test.ts', 'apps/api/src/audit/service.test.ts', 'apps/api/src/bootstrap/bootstrap.test.ts',
  'apps/api/src/fx/service.test.ts', 'apps/api/src/main.test.ts', 'apps/worker/src/fx/refresh-rates.test.ts',
  'apps/worker/src/jobs.test.ts', 'apps/demo/src/staff.test.ts',
];
// The calls that build a database; `freshFx` is the fx test's helper that wraps one.
const BUILDERS = /\b(createTestDatabase|createMigratedPGlite|freshFx)\(/g;
const BLOCKS = /\b(?:(it|test)(?:\.\w+)*|(beforeEach))\(/g;

// Same length as the input: comments, strings, template text and regex literals become spaces (newlines kept), code stays.
export function mask(src) {
  const out = src.split('');
  const blank = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; };
  const braces = []; // one entry per open `${` of a template: the depth of code braces inside it
  let i = 0, last = ''; // last: the last code character that is not a space
  const template = (from) => { // scans template text from `from`; returns where code resumes (after the closing backtick or at `${`)
    let k = from;
    while (k < src.length) {
      if (src[k] === '\\') k += 2;
      else if (src[k] === '`') { blank(from, k); return k + 1; }
      else if (src[k] === '$' && src[k + 1] === '{') { blank(from, k); braces.push(0); last = '{'; return k + 2; }
      else k++;
    }
    return k;
  };
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (c === '/' && n === '/') { const e = src.indexOf('\n', i); const end = e < 0 ? src.length : e; blank(i, end); i = end; }
    else if (c === '/' && n === '*') { const e = src.indexOf('*/', i + 2); const end = e < 0 ? src.length : e + 2; blank(i, end); i = end; }
    else if (c === "'" || c === '"') { let k = i + 1; while (k < src.length && src[k] !== c && src[k] !== '\n') k += src[k] === '\\' ? 2 : 1; blank(i + 1, k); last = c; i = k + 1; }
    else if (c === '`') { last = c; i = template(i + 1); }
    else if (c === '/' && (last === '' || '(,=:[!&|?{};>'.includes(last) || /\breturn$/.test(src.slice(Math.max(0, i - 8), i).trimEnd()))) { // a regex literal: after an operator, `=>`, `>`, `${` or `return`
      let k = i + 1, cls = false;
      while (k < src.length && src[k] !== '\n' && (cls || src[k] !== '/')) { if (src[k] === '\\') k++; else if (src[k] === '[') cls = true; else if (src[k] === ']') cls = false; k++; }
      blank(i + 1, k); last = '/'; i = k + 1;
    } else {
      if (braces.length && c === '{') braces[braces.length - 1]++;
      if (braces.length && c === '}') { if (braces[braces.length - 1] === 0) { braces.pop(); i = template(i + 1); continue; } braces[braces.length - 1]--; }
      if (!/\s/.test(c)) last = c;
      i++;
    }
  }
  return out.join('');
}

// The index of the bracket that closes the one at `open`, and the top-level arguments (as [start, end) pairs) between them.
export function args(m, open) {
  const list = [];
  let depth = 0, from = open + 1;
  for (let k = open; k < m.length; k++) {
    const c = m[k];
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) { depth--; if (depth === 0) { if (m.slice(from, k).trim()) list.push([from, k]); return { close: k, list }; } }
    else if (c === ',' && depth === 1) { list.push([from, k]); from = k + 1; }
  }
  return { close: m.length, list };
}

// How many database builder calls the code of `src` holds (comments, strings and regexes do not count).
export function builderCount(src) {
  return [...mask(src).matchAll(BUILDERS)].length;
}

// Every database build inside a test or a beforeEach whose own arguments carry no timeout: `[line, builder]` pairs.
export function unbounded(src) {
  const m = mask(src);
  const lineOf = (k) => src.slice(0, k).split('\n').length;
  const blocks = [];
  for (const b of m.matchAll(BLOCKS)) {
    let open = b.index + b[0].length - 1;
    let a = args(m, open);
    if (m[a.close + 1] === '(') { open = a.close + 1; a = args(m, open); } // `it.each(table)(name, fn, timeout)`
    blocks.push({ open, close: a.close, timeout: a.list.length >= (b[2] ? 2 : 3) });
  }
  const found = [];
  for (const b of m.matchAll(BUILDERS)) {
    const inner = blocks.filter((x) => x.open < b.index && b.index < x.close).sort((p, q) => q.open - p.open)[0];
    if (inner && !inner.timeout) found.push([lineOf(b.index), b[1]]);
  }
  return found;
}

test('the scanner reads a test, a beforeEach, a template and a regex the way the rule needs', () => {
  const t = (body) => unbounded(`describe('x', () => {\n${body}\n});`).map(([, name]) => name);
  assert.deepEqual(t("it('a', async () => { await createTestDatabase(); });"), ['createTestDatabase']);
  assert.deepEqual(t("it('a', async () => { await createTestDatabase(); }, 60_000);"), []);
  assert.deepEqual(t("test('a', async () => { await freshFx(); });"), ['freshFx']);
  assert.deepEqual(t("beforeEach(async () => { db = await createTestDatabase(); });"), ['createTestDatabase']);
  assert.deepEqual(t("beforeEach(async () => { db = await createTestDatabase(); }, 60_000);"), []);
  assert.deepEqual(t("beforeAll(async () => { db = await createTestDatabase(); });"), []);
  assert.deepEqual(t("it.each([1, 2])('a %s', async (x) => { await createTestDatabase(); });"), ['createTestDatabase']);
  assert.deepEqual(t("it.each([1, 2])('a %s', async (x) => { await createTestDatabase(); }, 60_000);"), []);
  assert.deepEqual(t("it('createTestDatabase( in a name', async () => { /* createTestDatabase( */ const r = /['\"]/; const s = `${1}createTestDatabase(`; });"), []);
  assert.deepEqual(t("it('a', async () => { const s = `${await createTestDatabase()}`; });"), ['createTestDatabase']);
});

test('a file that holds no database builder is reported, a file that holds one is not', () => {
  assert.equal(builderCount("it('a', async () => { await somethingElse(); });"), 0);
  assert.equal(builderCount("// createTestDatabase(\nconst s = 'freshFx(';"), 0);
  assert.equal(builderCount("it('a', async () => { await createMigratedPGlite(); });"), 1);
  assert.equal(builderCount("const f = () => freshFx(); createTestDatabase();"), 2);
});

test('a regex literal after =>, return, > or ${ does not swallow the rest of the line', () => {
  const t = (body) => unbounded(`describe('x', () => {\n${body}\n});`).map(([, name]) => name);
  assert.deepEqual(t("it('a', async () => { const f = () => /['\"]/; await createTestDatabase(); });"), ['createTestDatabase']);
  assert.deepEqual(t("it('a', async () => { const f = (s) => { return /['\"]/.test(s); }; await createTestDatabase(); });"), ['createTestDatabase']);
  assert.deepEqual(t("it('a', async () => { const b = 1 > /['\"]/.lastIndex; await createTestDatabase(); });"), ['createTestDatabase']);
  assert.deepEqual(t("it('a', async () => { const s = `${/['\"]/.test('x')}`; await createTestDatabase(); });"), ['createTestDatabase']);
});

for (const file of FILES) {
  test(`${file}: holds at least one database builder`, () => {
    assert.ok(builderCount(readFileSync(ROOT + file, 'utf8')) >= 1, 'no createTestDatabase, createMigratedPGlite or freshFx call is left in the file');
  });

  test(`${file}: every database built inside a test or a beforeEach has an explicit timeout`, () => {
    const found = unbounded(readFileSync(ROOT + file, 'utf8'));
    assert.deepEqual(found, [], `no timeout on the block that builds a database at line:builder ${found.map(([l, n]) => `${l}:${n}`).join(' ')}`);
  });
}
