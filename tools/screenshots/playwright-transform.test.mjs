// T-1662 (TST-AUTH-009): Playwright compiles the recordings' specs and everything they import with its own bundled Babel
// TypeScript transform, which is stricter than tsc (it refuses a `declare` class field, T-1657's failed desktop run).
// Run that transform over the sources the demo loads, so the refusal shows up here and not on the desktop.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { demoRequire, ROOT } from './lib.mjs';

function loadTransform() {
  try {
    const pwRequire = createRequire(demoRequire.resolve('@playwright/test'));
    const { babelTransform } = pwRequire('playwright/lib/transform/babelBundle');
    assert.equal(typeof babelTransform, 'function');
    return babelTransform;
  } catch (e) {
    throw new Error(`Playwright's Babel transform (playwright/lib/transform/babelBundle, babelTransform) is not reachable from apps/demo: ${e.message}. A Playwright upgrade that moved it must update this test.`, { cause: e });
  }
}

test("Playwright's own Babel transform compiles every source under packages/ports, packages/domain and apps/demo", () => {
  const babelTransform = loadTransform();
  const out = execFileSync('git', ['ls-files', '-z', '--', 'packages/ports/src', 'packages/domain/src', 'apps/demo/src'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const files = out.split('\0').filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'));
  assert.ok(files.length > 50, 'found the sources');
  const failed = [];
  for (const f of files) {
    const file = path.join(ROOT, f);
    try {
      babelTransform(readFileSync(file, 'utf8'), file, true, [], []);
    } catch (e) {
      failed.push(`${f}: ${String(e?.message ?? e).split('\n')[0]}`);
    }
  }
  assert.deepEqual(failed, [], `Playwright's loader cannot compile:\n${failed.join('\n')}`);
});
