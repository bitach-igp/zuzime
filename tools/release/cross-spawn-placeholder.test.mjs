// T-1547: the exact shell the admin and console Dockerfiles run on Next's vendored cross-spawn, run against a fixture
// standalone tree that has the pnpm layout (`node_modules/.pnpm/next@x/node_modules/next`, and `apps/<app>/node_modules/next`
// a symlink into it, as `next build` writes it). The snippet is read out of the Dockerfile, not copied here, so the test
// breaks if the Dockerfile and what it claims drift apart. No Docker daemon needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OLD = '7.0.6'; // the vulnerable vendored version string (the fixed one is 7.1.0)

// The RUN that handles cross-spawn, split on its ` && ` joints: [presence check, replacement, startup guard].
function steps(app) {
  const text = fs.readFileSync(path.join(root, 'apps', app, 'Dockerfile'), 'utf8');
  const m = text.match(/^RUN (find apps\/[a-z]+\/\.next\/standalone -type d -path '\*\/next\/dist\/compiled\/cross-spawn' \| grep -q \. \\\n(?:[^\n]*\\\n)*[^\n]*)/m);
  assert.ok(m, `${app}: no RUN that checks the vendored cross-spawn path`);
  const pieces = m[1].split(/ \\\n && /);
  assert.equal(pieces.length, 3, `${app}: expected presence check, replacement, guard`);
  return pieces;
}

function sh(cmd, cwd) {
  const r = spawnSync('/bin/sh', ['-c', cmd], { cwd, encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

// A fake Next with the require chain server.js walks: next -> start-server -> install-dependencies -> helpers/install ->
// next/dist/compiled/cross-spawn (a bare specifier, resolved from the standalone app's node_modules/next symlink).
function fixture(app, { copies = 1, withCrossSpawn = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xspawn-'));
  fs.cpSync(path.join(root, 'tools/release/removed-cross-spawn'), path.join(dir, 'tools/release/removed-cross-spawn'), { recursive: true });
  const standalone = path.join(dir, 'apps', app, '.next/standalone');
  for (let i = 0; i < copies; i++) {
    const next = path.join(standalone, `node_modules/.pnpm/next@16.${i}.0_react@19/node_modules/next`);
    const w = (rel, body) => {
      fs.mkdirSync(path.dirname(path.join(next, rel)), { recursive: true });
      fs.writeFileSync(path.join(next, rel), body);
    };
    w('package.json', '{"name":"next","version":"16.0.0","main":"./index.js"}');
    w('index.js', 'module.exports = {};');
    w('dist/server/lib/start-server.js', "require('../../lib/install-dependencies'); exports.startServer = () => {};");
    w('dist/lib/install-dependencies.js', "require('./helpers/install');");
    w('dist/lib/helpers/install.js', "const spawn = require('next/dist/compiled/cross-spawn'); exports.install = () => spawn('npm', []);");
    if (withCrossSpawn) {
      w('dist/compiled/cross-spawn/package.json', `{"name":"cross-spawn","version":"${OLD}","main":"index.js"}`);
      w('dist/compiled/cross-spawn/index.js', `// cross-spawn ${OLD}\nmodule.exports = function spawn() { return '${OLD}'; };`);
      w('dist/compiled/cross-spawn/LICENSE', `cross-spawn ${OLD} MIT`);
    }
    // only the first copy is the one the app resolves `next` to, as in a pnpm workspace
    if (i === 0) {
      fs.mkdirSync(path.join(standalone, 'apps', app, 'node_modules'), { recursive: true });
      fs.symlinkSync(path.relative(path.join(standalone, 'apps', app, 'node_modules'), next), path.join(standalone, 'apps', app, 'node_modules/next'));
    }
  }
  return { dir, standalone };
}

function filesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.isSymbolicLink()).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

function vendoredDirs(standalone) {
  return [...new Set(filesUnder(standalone).map((f) => path.dirname(f)))].filter((d) => d.endsWith(path.join('next/dist/compiled/cross-spawn')));
}

for (const app of ['admin', 'console']) {
  test(`${app}: the Dockerfile's replacement leaves a require()-able placeholder, no old file, in every copy of Next`, () => {
    const [present, replace, guard] = steps(app);
    const { dir, standalone } = fixture(app, { copies: 2 });
    // The fixture really starts as the vulnerable layout.
    assert.equal(vendoredDirs(standalone).length, 2);
    assert.ok(filesUnder(standalone).some((f) => fs.readFileSync(f, 'utf8').includes(OLD)));

    for (const [name, cmd] of [['presence check', present], ['replacement', replace], ['guard', guard]]) {
      const r = sh(cmd, dir);
      assert.equal(r.code, 0, `${name} failed: ${r.out}`);
    }

    for (const d of vendoredDirs(standalone)) {
      assert.deepEqual(fs.readdirSync(d).sort(), ['index.js', 'package.json'], `${d} holds exactly the placeholder`);
      const pkg = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8'));
      assert.notEqual(pkg.name, 'cross-spawn');
      assert.notEqual(pkg.version, OLD);
      // require() works from a fresh process, and calling it throws a clear error
      const r = spawnSync(process.execPath, ['-e', `
        const f = require(${JSON.stringify(d)});
        let msg = null;
        try { f('npm', ['x']); } catch (e) { msg = e.message; }
        if (!msg || !/removed/.test(msg)) { console.error('call did not throw clearly:', msg); process.exit(3); }
      `], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    }
    // no file anywhere in the standalone output still names the vulnerable version
    const stale = filesUnder(standalone).filter((f) => fs.readFileSync(f, 'utf8').includes(OLD));
    assert.deepEqual(stale, []);
    // and the guard is real: the app resolves Next through its symlink and gets the placeholder, not the original
    const resolved = spawnSync(process.execPath, ['-e', "console.log(require.resolve('next/dist/compiled/cross-spawn'))"], {
      cwd: path.join(standalone, 'apps', app), encoding: 'utf8',
    });
    assert.equal(resolved.status, 0, resolved.stderr);
    assert.match(fs.realpathSync(resolved.stdout.trim()), /next@16\.0\.0_react@19\/node_modules\/next\/dist\/compiled\/cross-spawn\/index\.js$/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test(`${app}: the build fails when Next's vendored path is missing (a Next release moved it)`, () => {
    const [present] = steps(app);
    const { dir } = fixture(app, { withCrossSpawn: false });
    assert.notEqual(sh(present, dir).code, 0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test(`${app}: the whole RUN fails when the placeholder source is not in the build context`, () => {
    const [present, replace] = steps(app);
    const { dir, standalone } = fixture(app);
    fs.rmSync(path.join(dir, 'tools'), { recursive: true });
    assert.equal(sh(present, dir).code, 0);
    assert.notEqual(sh(replace, dir).code, 0, 'cp must fail loudly, not leave an empty directory behind silently');
    assert.ok(vendoredDirs(standalone).length <= 1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test(`${app}: the guard fails on the T-1542 layout (vendored directory deleted) and names the missing module`, () => {
    const [, , guard] = steps(app);
    const { dir, standalone } = fixture(app);
    for (const d of vendoredDirs(standalone)) fs.rmSync(d, { recursive: true });
    const r = sh(guard, dir);
    assert.notEqual(r.code, 0, 'the guard must reject a standalone output without the vendored path');
    assert.match(r.out, /Cannot find module 'next\/dist\/compiled\/cross-spawn'/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test(`${app}: the guard fails when a module in the startup chain is unresolvable for any other reason`, () => {
    const [, replace, guard] = steps(app);
    const { dir, standalone } = fixture(app);
    assert.equal(sh(replace, dir).code, 0);
    fs.rmSync(path.join(standalone, `node_modules/.pnpm/next@16.0.0_react@19/node_modules/next/dist/lib/helpers/install.js`));
    assert.notEqual(sh(guard, dir).code, 0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
}
