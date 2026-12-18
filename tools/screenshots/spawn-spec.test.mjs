// T-1674: the screenshots stack starts and stops its children the way each platform needs. Pure: nothing is spawned or killed here.
// Run with `node --test tools/screenshots/*.test.mjs` (part of `pnpm test`).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { childErrorLine, isRunDirectly, spawnSpec, stopPlan, watchChild } from './spawn-spec.mjs';

const NEXT = ['exec', 'next', 'dev', '-p', '3100'];
const NODE = '/usr/bin/node'; // an absolute path, as process.execPath is

test('win32 runs the pnpm shim through the shell: node cannot spawn a .cmd without one, and the command and arguments are fixed constants', () => {
  const s = spawnSpec('win32', 'pnpm', NEXT);
  assert.equal(s.options.shell, true);
  // T-1689: one command string, the same words as before, joined by single spaces (the arguments passed the allow-list first).
  assert.equal(s.command, 'pnpm exec next dev -p 3100');
  assert.deepEqual(s.args, []);
});

test('T-1689: a shell spawn passes no arguments array, which is what Node warns about (DEP0190); a spawn without a shell keeps its array', () => {
  const shelled = spawnSpec('win32', 'npx', ['--yes', 'tool@1.2.3']);
  assert.equal(shelled.options.shell, true);
  assert.deepEqual(shelled.args, []);
  assert.equal(shelled.command, 'npx --yes tool@1.2.3');
  assert.equal(spawnSpec('win32', 'pnpm', []).command, 'pnpm');
  const direct = spawnSpec('win32', 'C:\\nodejs\\node.exe', ['a', 'b']);
  assert.equal(direct.options.shell, false);
  assert.deepEqual(direct.args, ['a', 'b']);
  for (const platform of ['linux', 'darwin']) assert.deepEqual(spawnSpec(platform, 'pnpm', NEXT).args, NEXT);
});

test('T-1689: the allow-list is checked before the command string is built, and a space is still refused (the list is not loosened)', () => {
  assert.throws(() => spawnSpec('win32', 'pnpm', ['exec', 'a b']), /not a plain/);
  assert.throws(() => spawnSpec('win32', 'pnpm', ['exec', 'C:\\Users\\A B\\x']), /not a plain/);
  assert.throws(() => spawnSpec('win32', 'pnpm', ['exec', '"C:\\Users\\A B\\x"']), /not a plain/);
  assert.throws(() => spawnSpec('win32', 'pnpm', ['exec', 'x&calc']), /not a plain/);
});

test('T-1689: the generated spawn call never prints DEP0190 (a child node, deprecations thrown, runs a shell spawn built by spawnSpec)', () => {
  const code = `
    import { spawn } from 'node:child_process';
    import { spawnSpec } from ${JSON.stringify(new URL('./spawn-spec.mjs', import.meta.url).href)};
    const s = spawnSpec('win32', 'pnpm', ['--version']);
    const c = spawn(s.command, s.args, { shell: s.options.shell, stdio: 'ignore' });
    c.on('error', () => process.exit(0));
    c.on('exit', () => process.exit(0));
  `;
  const r = spawnSync(process.execPath, ['--pending-deprecation', '--throw-deprecation', '--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.doesNotMatch(`${r.stdout}${r.stderr}`, /DEP0190/);
  assert.equal(r.status, 0, r.stderr);
});

test('T-1689: a child that sits in a directory with a space starts through the shell form (the cwd is an option, never part of the command string)', (t) => {
  if (spawnSync('pnpm', ['--version'], { shell: process.platform === 'win32' }).status !== 0) return t.skip('pnpm is not on this PATH');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zuz spawn spec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // pnpm reads the nearest package.json above its cwd, so a stray or empty one in a parent of the temp dir (a user's home on a PC) would fail this test; an own manifest stops the search here.
  fs.writeFileSync(path.join(dir, 'package.json'), '{}\n');
  const s = spawnSpec('win32', 'pnpm', ['--version']);
  assert.ok(!s.command.includes(dir) && !s.command.includes(' spawn spec'));
  const r = spawnSync(s.command, s.args, { shell: true, cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\d+\.\d+\.\d+/);
  const direct = spawnSpec('linux', process.execPath, ['-p', 'process.cwd()']);
  const d = spawnSync(direct.command, direct.args, { cwd: dir, encoding: 'utf8' });
  assert.equal(fs.realpathSync(d.stdout.trim()), fs.realpathSync(dir));
});

test('T-1689: node run without a shell keeps a path or argument with spaces as one argument (the spawn quotes it; nothing is added by hand)', () => {
  const spec = 'C:\\Users\\A B\\kesher club\\apps\\mobile\\cli.js';
  const s = spawnSpec('win32', 'C:\\Program Files\\nodejs\\node.exe', [spec, '--port', '8081']);
  assert.deepEqual(s.args, [spec, '--port', '8081']);
  assert.ok(!s.args.some((a) => a.startsWith('"')));
  const echoed = spawnSync(process.execPath, ['-p', 'process.argv[1]', spec], { encoding: 'utf8' });
  assert.equal(echoed.stdout.trim(), spec);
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

// T-1689 (1): the "run directly" guard. The old form compared import.meta.url with `file://${process.argv[1]}`, false on Windows.
test('T-1689: the guard is true for the Windows pair (a drive path and its file URL), a path with a space, and a drive letter of the other case', () => {
  const win = { windows: true, realpath: (p) => p };
  assert.equal(isRunDirectly('file:///C:/x/y/stack.mjs', 'C:\\x\\y\\stack.mjs', win), true);
  assert.equal(isRunDirectly('file:///C:/dev/my%20dir/kesher-club/stack.mjs', 'C:\\dev\\my dir\\kesher-club\\stack.mjs', win), true);
  assert.equal(isRunDirectly('file:///C:/x/y/stack.mjs', 'c:\\X\\Y\\Stack.mjs', win), true);
  assert.equal(isRunDirectly('file:///C:/x/y/stack.mjs', 'C:/x/y/stack.mjs', win), true);
  // The form the code used to compare with is not equal to the file URL on Windows, which is the bug.
  assert.notEqual('file:///C:/x/y/stack.mjs', `file://${'C:\\x\\y\\stack.mjs'}`);
});

test('T-1689: the guard is false for another file, another directory and a missing argv[1] on Windows', () => {
  const win = { windows: true, realpath: (p) => p };
  assert.equal(isRunDirectly('file:///C:/x/y/stack.mjs', 'C:\\x\\y\\record.mjs', win), false);
  assert.equal(isRunDirectly('file:///C:/x/y/stack.mjs', 'C:\\x\\z\\stack.mjs', win), false);
  assert.equal(isRunDirectly('file:///C:/x/y/stack.mjs', 'D:\\x\\y\\stack.mjs', win), false);
  assert.equal(isRunDirectly('file:///C:/x/y/stack.mjs', undefined, win), false);
  assert.equal(isRunDirectly('file:///C:/x/y/stack.mjs', '', win), false);
});

test('T-1689: the guard on POSIX is true for the same path and case-sensitive, and a path with a space or a percent sign is encoded once', () => {
  const posix = { windows: false, realpath: (p) => p };
  assert.equal(isRunDirectly('file:///home/u/stack.mjs', '/home/u/stack.mjs', posix), true);
  assert.equal(isRunDirectly('file:///home/u/my%20dir/100%25/stack.mjs', '/home/u/my dir/100%/stack.mjs', posix), true);
  assert.equal(isRunDirectly('file:///home/u/stack.mjs', '/Home/u/stack.mjs', posix), false);
  assert.equal(isRunDirectly('file:///home/u/stack.mjs', '/home/u/record.mjs', posix), false);
});

test('T-1689: the guard resolves a link to the real file (the loader names the real path), and a path that cannot be resolved still compares as written', () => {
  const link = { windows: false, realpath: (p) => (p === '/link/stack.mjs' ? '/real/stack.mjs' : p) };
  assert.equal(isRunDirectly('file:///real/stack.mjs', '/link/stack.mjs', link), true);
  assert.equal(isRunDirectly('file:///real/other.mjs', '/link/stack.mjs', link), false);
  const missing = { windows: false, realpath: () => { throw new Error('ENOENT'); } };
  assert.equal(isRunDirectly('file:///a/stack.mjs', '/a/stack.mjs', missing), true);
  assert.equal(isRunDirectly('file:///a/stack.mjs', '/b/stack.mjs', missing), false);
});

test('T-1689: on this machine a test file started by node --test is "run directly" under its own real argv[1] (a Windows desktop runs this too)', (t) => {
  if (process.execArgv.includes('--test')) return t.skip('run in the test runner process, not in its own process');
  assert.equal(isRunDirectly(import.meta.url, process.argv[1]), true);
  assert.equal(isRunDirectly(new URL('./stack.mjs', import.meta.url).href, process.argv[1]), false);
});

// T-1689 (2): a child's `error` event (a failed spawn) is handled, logged safely, and stops the rest.
test('T-1689: an error event on a child is handled (no throw), marks it not alive, logs one safe line and stops the rest once', () => {
  const child = new EventEmitter();
  const entry = { name: 'admin', child, alive: true };
  const lines = [];
  let stopped = 0;
  watchChild(entry, child, { log: (l) => lines.push(l), onFail: () => { stopped += 1; } });
  const err = Object.assign(new Error('spawn C:\\Users\\secret name\\pnpm ENOENT token=abc123'), { code: 'ENOENT' });
  assert.doesNotThrow(() => child.emit('error', err));
  assert.equal(entry.alive, false);
  assert.equal(stopped, 1);
  assert.deepEqual(lines, ['admin could not start or be signalled (ENOENT)']);
  assert.doesNotThrow(() => child.emit('error', err));
  assert.equal(stopped, 1, 'a second error does not stop the rest again');
  assert.equal(lines.length, 1);
});

test('T-1689: an error on a child that did start (it has a pid: a signal or kill failed) leaves it alive until its exit, so the stop still signals it; the rest are stopped', () => {
  const child = Object.assign(new EventEmitter(), { pid: 4242 });
  const entry = { name: 'admin', child, alive: true };
  const lines = [];
  let stopped = 0;
  watchChild(entry, child, { log: (l) => lines.push(l), onFail: () => { stopped += 1; } });
  child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' }));
  assert.equal(entry.alive, true, 'a running child stays alive until it exits, or the stop would skip its tree');
  assert.equal(stopped, 1);
  assert.deepEqual(lines, ['admin could not start or be signalled (EPERM)']);
  child.emit('exit', 1, null);
  assert.equal(entry.alive, false);
});

test('T-1689: without the handler an error event on a child throws (the bug), and an exit still marks the child not alive and stops nothing', () => {
  assert.throws(() => new EventEmitter().emit('error', new Error('x')));
  const child = new EventEmitter();
  const entry = { name: 'member', child, alive: true };
  let stopped = 0;
  watchChild(entry, child, { log: () => undefined, onFail: () => { stopped += 1; } });
  child.emit('exit', 0, null);
  assert.equal(entry.alive, false);
  assert.equal(stopped, 0);
});

test('T-1689: the error line holds the child name and an error code only, never the message, a path or an argument', () => {
  assert.equal(childErrorLine('stack', Object.assign(new Error('boom C:\\secret'), { code: 'EACCES' })), 'stack could not start or be signalled (EACCES)');
  assert.equal(childErrorLine('stack', new Error('boom C:\\secret')), 'stack could not start or be signalled (error)');
  assert.equal(childErrorLine('stack', Object.assign(new Error('x'), { code: 'bad code; rm -rf' })), 'stack could not start or be signalled (error)');
  assert.equal(childErrorLine('stack', 'a string'), 'stack could not start or be signalled (error)');
  assert.equal(childErrorLine('stack', null), 'stack could not start or be signalled (error)');
});

test('T-1689: a real spawn of a missing program reaches the handler and does not crash the process', async () => {
  const child = spawn('zuz-no-such-program-1689', [], { stdio: 'ignore' });
  const entry = { name: 'x', child, alive: true };
  const lines = [];
  await new Promise((resolve) => { watchChild(entry, child, { log: (l) => lines.push(l), onFail: resolve }); });
  assert.equal(entry.alive, false);
  assert.deepEqual(lines, ['x could not start or be signalled (ENOENT)']);
});

test('T-1689: stack.mjs uses the guard helper (not its own file:// comparison) and the child watcher, and stops once', async () => {
  const source = fs.readFileSync(new URL('./stack.mjs', import.meta.url), 'utf8');
  assert.match(source, /isRunDirectly\(import\.meta\.url, process\.argv\[1\]\)/);
  assert.doesNotMatch(source, /file:\/\/\$\{process\.argv/);
  assert.match(source, /watchChild\(entry, child,.*onFail: \(\) => void stop\(\)/);
  assert.match(source, /stopping \?\?= stopAll\(\)/);
  assert.doesNotMatch(source, /child\.on\('exit'/);
});
