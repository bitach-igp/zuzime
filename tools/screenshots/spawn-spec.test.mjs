// T-1674: the screenshots stack starts and stops its children the way each platform needs. Pure: nothing is spawned or killed here.
// Run with `node --test tools/screenshots/*.test.mjs` (part of `pnpm test`).
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSpec, stopPlan } from './spawn-spec.mjs';

const NEXT = ['exec', 'next', 'dev', '-p', '3100'];
const NODE = '/usr/bin/node'; // an absolute path, as process.execPath is

test('win32 runs the pnpm shim through the shell: node cannot spawn a .cmd without one, and the command and arguments are fixed constants', () => {
  const s = spawnSpec('win32', 'pnpm', NEXT);
  assert.equal(s.command, 'pnpm');
  assert.deepEqual(s.args, NEXT);
  assert.equal(s.options.shell, true);
});

test('win32 does not detach (no new console window, no process group to signal) and hides the console window', () => {
  const s = spawnSpec('win32', 'pnpm', NEXT);
  assert.equal(s.options.detached, false);
  assert.equal(s.options.windowsHide, true);
});

test('win32 runs node itself without a shell (its path may hold spaces)', () => {
  const s = spawnSpec('win32', 'C:\\Program Files\\nodejs\\node.exe', ['--version']);
  assert.equal(s.options.shell, false);
  assert.equal(s.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(s.args, ['--version']);
});

for (const platform of ['linux', 'darwin']) {
  test(`${platform} keeps the direct spawn and its own process group: no shell, detached`, () => {
    for (const [command, args] of [['pnpm', NEXT], [NODE, ['src/record/stack.ts']]]) {
      const s = spawnSpec(platform, command, args);
      assert.equal(s.command, command);
      assert.deepEqual(s.args, args);
      assert.equal(s.options.shell, false);
      assert.equal(s.options.detached, true);
      assert.equal(s.options.windowsHide, undefined);
    }
  });
}

test('a shimmed command is never given a shell with an argument that cmd.exe would read as syntax', () => {
  for (const bad of ['3100 & calc', 'a|b', 'a>b', 'a<b', 'a^b', '%PATH%', '"x"', 'a b', '', 'a;b', '$(x)', '`x`', 'a\nb', 'a&b', 'a&&b', 'a|b', 'a(b)', "a'b", 'a!b', 'a*b', 'a\\b']) {
    assert.throws(() => spawnSpec('win32', 'pnpm', ['exec', bad]), /not a plain|argument/i, JSON.stringify(bad));
  }
  assert.throws(() => spawnSpec('win32', 'pnpm', 'exec'), /array|args/i);
});

test('win32 stops a child and everything it started with taskkill on its pid: /T the tree, /F forced', () => {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    assert.deepEqual(stopPlan('win32', 4242, signal), { kind: 'taskkill', command: 'taskkill', args: ['/pid', '4242', '/T', '/F'] });
  }
});

for (const platform of ['linux', 'darwin']) {
  test(`${platform} signals the child's process group (the negative pid) with the signal given`, () => {
    assert.deepEqual(stopPlan(platform, 4242, 'SIGTERM'), { kind: 'signal', pid: -4242, signal: 'SIGTERM' });
    assert.deepEqual(stopPlan(platform, 4242, 'SIGKILL'), { kind: 'signal', pid: -4242, signal: 'SIGKILL' });
  });
}

test('a pid that is not a positive integer is refused on every platform (a -1 would signal every process, a string would reach taskkill)', () => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    for (const pid of [0, -1, 1.5, NaN, undefined, '42', '42 /F', null]) {
      assert.throws(() => stopPlan(platform, pid, 'SIGTERM'), /pid/i, `${platform} ${String(pid)}`);
    }
  }
});

test('stack.mjs starts and stops every child through these helpers and no longer calls process.kill(-pid) or spawn(...detached: true) itself', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('./stack.mjs', import.meta.url), 'utf8');
  assert.match(source, /spawnSpec\(process\.platform,/);
  assert.match(source, /stopPlan\(process\.platform,/);
  assert.doesNotMatch(source, /process\.kill\(-/);
  assert.doesNotMatch(source, /detached:\s*true/);
});
