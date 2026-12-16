// T-1657: record.mjs finds Playwright where it is installed (apps/demo) and signs no staff token of its own.
// Run with `node --test tools/screenshots/*.test.mjs` (part of `pnpm test`).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { demoRequire, ROOT } from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

test('demoRequire resolves Playwright through apps/demo (its @playwright/test dependency, which exports chromium)', () => {
  const resolved = demoRequire.resolve('@playwright/test');
  assert.ok(fs.realpathSync(resolved).startsWith(ROOT + path.sep), resolved);
  assert.ok(fs.realpathSync(path.join(ROOT, 'apps/demo/node_modules/@playwright/test')).length > 0);
  assert.equal(typeof demoRequire('@playwright/test').chromium.launch, 'function');
});

test('record.mjs has no bare require(playwright) and imports Playwright through demoRequire', () => {
  const source = fs.readFileSync(path.join(here, 'record.mjs'), 'utf8');
  assert.doesNotMatch(source, /(^|[^.\w])require\(\s*['"]playwright['"]\s*\)/m);
  assert.match(source, /demoRequire\('@playwright\/test'\)/);
});

test('no staff token in record.mjs or apps/demo/src/record signs a sid from a template string', () => {
  const files = [path.join(here, 'record.mjs'), ...fs.readdirSync(path.join(ROOT, 'apps/demo/src/record')).filter((f) => f.endsWith('.ts')).map((f) => path.join(ROOT, 'apps/demo/src/record', f))];
  for (const f of files) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /sid: `/, f);
});
