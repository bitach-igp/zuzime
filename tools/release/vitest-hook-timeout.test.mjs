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
// a test needs more than that value.
function listTests(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : listTests(full);
    return /\.test\.tsx?$/.test(e.name) ? [full] : [];
  });
}

test('apps/admin vitest config sets testTimeout to at least 30 000, and no admin test carries a per-test limit at or below it', () => {
  const text = fs.readFileSync(path.join(root, 'apps', 'admin', 'vitest.config.ts'), 'utf8');
  const code = text.replace(/^\s*\/\/.*$/gm, '');
  const m = /testTimeout:\s*([\d_]+)/.exec(code);
  assert.ok(m, 'testTimeout is set');
  const floor = Number(m[1].replaceAll('_', ''));
  assert.ok(floor >= 30_000, `testTimeout is ${m[1]}`);
  const files = listTests(path.join(root, 'apps', 'admin', 'src'));
  assert.ok(files.length > 0, 'the walk finds the admin test files');
  const tooLow = [];
  for (const file of files) {
    const body = fs.readFileSync(file, 'utf8');
    for (const lim of body.matchAll(/\},\s*([\d_]+)\s*\)|\btimeout:\s*([\d_]+)|\btestTimeout:\s*([\d_]+)/g)) {
      const n = Number((lim[1] ?? lim[2] ?? lim[3]).replaceAll('_', ''));
      if (n <= 30_000) tooLow.push(`${path.relative(root, file)}: ${lim[0]}`);
    }
  }
  assert.deepEqual(tooLow, []);
});
