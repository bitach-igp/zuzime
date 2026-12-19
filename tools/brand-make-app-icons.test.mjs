// T-1702: `tools/brand/make-app-icons.py` refuses to run when it would overwrite its own input: no `--out`, or an `--out` that
// resolves to the same directory as `--assets`. The refusals happen before any file is opened, so the tests need no artwork:
// they point `--assets` at an empty temp directory and assert the exit code, the message and that nothing was written.
// Node only (`node --test tools/brand-make-app-icons.test.mjs`); it skips with a reason when python3, Pillow or numpy is missing,
// because no workflow installs them (the script is documentation of a cleanup, not a build step).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./brand/make-app-icons.py', import.meta.url));

const have = spawnSync('python3', ['-I', '-c', 'import PIL, numpy'], { encoding: 'utf8' });
const skip =
  have.error || have.status !== 0
    ? 'python3 with Pillow and numpy is not installed here (the script is not part of the build)'
    : false;

const run = (args) => spawnSync('python3', ['-I', SCRIPT, ...args], { encoding: 'utf8' });
const withDir = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'make-app-icons-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('without --out the script refuses, says why and writes nothing', { skip }, () => {
  withDir((dir) => {
    writeFileSync(join(dir, 'marker.txt'), 'untouched');
    const r = run(['--assets', dir]);
    assert.notEqual(r.status, 0, 'exit code');
    assert.match(r.stderr, /--out is required/);
    assert.deepEqual(readdirSync(dir), ['marker.txt']);
  });
});

test('an --out that is the same directory as --assets is refused, however it is spelled', { skip }, () => {
  withDir((dir) => {
    mkdirSync(join(dir, 'art'));
    symlinkSync(join(dir, 'art'), join(dir, 'link'));
    // The `..` spelling is a template string: `join` would normalise it away before the script sees it.
    const same = [join(dir, 'art'), join(dir, 'art') + '/', `${dir}/art/../art`, join(dir, 'link')];
    for (const out of same) {
      const r = run(['--assets', join(dir, 'art'), '--out', out]);
      assert.notEqual(r.status, 0, `exit code for ${out.slice(dir.length)}`);
      assert.match(r.stderr, /same directory as --assets/, `message for ${out.slice(dir.length)}`);
    }
    assert.deepEqual(readdirSync(join(dir, 'art')), []);
  });
});

test('the default --assets with no --out is refused too (the committed PNGs are not overwritten)', { skip }, () => {
  // Run from a temp cwd so the relative default `apps/mobile/assets` does not even exist; the refusal comes first.
  withDir((dir) => {
    const r = spawnSync('python3', ['-I', SCRIPT], { encoding: 'utf8', cwd: dir });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /--out is required/);
    assert.deepEqual(readdirSync(dir), []);
  });
});

test('the docstring calls the enclosing circle an estimate, not an exact smallest circle', () => {
  const text = readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(text, /smallest enclosing circle/);
  assert.match(text, /minimum-enclosing-circle estimate/);
});
