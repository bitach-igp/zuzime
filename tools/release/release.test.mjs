// Tests for tools/release (T-0049). Run with `node --test tools/release/*.test.mjs` (the root `pnpm test` does).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyIgnoreList, parseDay, validateIgnoreList } from './ignore-list.mjs';
import { parseArgs, run } from './check-findings.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TODAY = '2026-11-10';
const entry = (over = {}) => ({
  id: 'CVE-2026-0001',
  image: 'zuz/api',
  reason: 'not reachable: the library is only used at build time',
  owner: '@zvi',
  signedOn: '2026-11-05',
  expires: '2026-12-05',
  ...over,
});

test('the committed ignore list is well formed', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(root, '.github/security/image-scan-ignore.json'), 'utf8'));
  assert.deepEqual(validateIgnoreList(doc, TODAY), []);
});

test('parseDay accepts real dates only', () => {
  assert.equal(parseDay('2026-02-30'), null);
  assert.equal(parseDay('2026-2-3'), null);
  assert.equal(parseDay(20261105), null);
  assert.notEqual(parseDay('2026-02-28'), null);
});

test('a well formed 30-day entry passes; 31 days fails', () => {
  assert.deepEqual(validateIgnoreList({ entries: [entry()] }, TODAY), []);
  const long = validateIgnoreList({ entries: [entry({ expires: '2026-12-06' })] }, TODAY);
  assert.equal(long.length, 1);
  assert.match(long[0], /more than 30 days/);
});

test('malformed entries fail', () => {
  assert.ok(validateIgnoreList(null, TODAY).length > 0);
  assert.ok(validateIgnoreList({ entries: 'x' }, TODAY).length > 0);
  assert.ok(validateIgnoreList({ entries: [entry({ owner: 'zvi' })] }, TODAY).length > 0);
  assert.ok(validateIgnoreList({ entries: [entry({ reason: ' ' })] }, TODAY).length > 0);
  assert.ok(validateIgnoreList({ entries: [entry({ expires: 'soon' })] }, TODAY).length > 0);
  assert.ok(validateIgnoreList({ entries: [entry({ expires: '2026-11-01' })] }, TODAY).length > 0);
  assert.ok(validateIgnoreList({ entries: [entry({ signedOn: '2026-11-20', expires: '2026-11-25' })] }, TODAY).length > 0);
  assert.ok(validateIgnoreList({ entries: [{ ...entry(), extra: 1 }] }, TODAY).length > 0);
  const noId = entry();
  delete noId.id;
  assert.ok(validateIgnoreList({ entries: [noId] }, TODAY).length > 0);
});

test('an active entry excuses its finding; an expired one does not; the image must match', () => {
  const doc = { entries: [entry(), entry({ id: 'CVE-2026-0002', signedOn: '2026-10-01', expires: '2026-10-31' }), entry({ id: 'CVE-2026-0003', image: 'zuz/worker' }), entry({ id: 'CVE-2026-0004', image: '*' })] };
  assert.deepEqual(validateIgnoreList(doc, TODAY), []);
  const findings = ['CVE-2026-0001', 'CVE-2026-0002', 'CVE-2026-0003', 'CVE-2026-0004', 'CVE-2026-0005'].map((id) => ({ id }));
  const { ignored, blocking } = applyIgnoreList(doc, 'zuz/api', findings, TODAY);
  assert.deepEqual(ignored.map((f) => f.id), ['CVE-2026-0001', 'CVE-2026-0004']);
  assert.deepEqual(blocking.map((f) => f.id), ['CVE-2026-0002', 'CVE-2026-0003', 'CVE-2026-0005']);
});

test('an entry is still in force on its expiry day', () => {
  const doc = { entries: [entry({ expires: TODAY })] };
  assert.equal(applyIgnoreList(doc, 'zuz/api', [{ id: 'CVE-2026-0001' }], TODAY).blocking.length, 0);
  assert.equal(applyIgnoreList(doc, 'zuz/api', [{ id: 'CVE-2026-0001' }], '2026-11-11').blocking.length, 1);
});

test('the CLI exit codes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-gate-'));
  const write = (name, value) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    return file;
  };
  const list = write('ignore.json', { entries: [entry()] });
  const none = write('none.json', []);
  const excused = write('excused.json', [{ id: 'CVE-2026-0001' }]);
  const bad = write('bad.json', [{ id: 'CVE-2026-9999', package: 'openssl', fixedIn: '3.0.1' }]);
  assert.equal(run({ ignore: list, today: TODAY }).code, 0);
  assert.equal(run({ ignore: list, image: 'zuz/api', findings: none, today: TODAY }).code, 0);
  assert.equal(run({ ignore: list, image: 'zuz/api', findings: excused, today: TODAY }).code, 0);
  const blocked = run({ ignore: list, image: 'zuz/api', findings: bad, today: TODAY });
  assert.equal(blocked.code, 1);
  assert.match(blocked.lines.join('\n'), /CVE-2026-9999 in openssl \(fixed in 3\.0\.1\)/);
  assert.equal(run({ ignore: write('malformed.json', '{nope'), today: TODAY }).code, 1);
  assert.equal(run({ ignore: write('long.json', { entries: [entry({ expires: '2027-01-01' })] }), today: TODAY }).code, 1);
  assert.equal(run({ ignore: path.join(dir, 'missing.json'), today: TODAY }).code, 1);
  assert.equal(run({ today: TODAY }).code, 2);
});

test('every Dockerfile builds from the same digest-pinned node base', () => {
  const files = ['apps/api', 'apps/worker', 'apps/admin', 'apps/console', 'tools/migrate'].map((d) => path.join(root, d, 'Dockerfile'));
  const refs = new Set();
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const nodeFroms = [...text.matchAll(/^FROM\s+(node:\S+)/gm)].map((m) => m[1]);
    assert.ok(nodeFroms.length > 0, `${file} has no node FROM`);
    for (const ref of nodeFroms) refs.add(ref);
  }
  assert.equal(refs.size, 1, `the Dockerfiles use different bases: ${[...refs].join(', ')}`);
  assert.match([...refs][0], /^node:22\.24\.0-bookworm-slim@sha256:[0-9a-f]{64}$/);
});

test('the node base is at least 22.23.4 (T-1542: the release gate blocked 22.22.0 on node, openssl, perl and gnutls findings)', () => {
  const m = fs.readFileSync(path.join(root, 'apps/api/Dockerfile'), 'utf8').match(/^FROM node:(\d+)\.(\d+)\.(\d+)-bookworm-slim@/m);
  assert.ok(m, 'api Dockerfile has a versioned node base');
  const [major, minor, patch] = m.slice(1).map(Number);
  assert.equal(major, 22);
  assert.ok(minor > 23 || (minor === 23 && patch >= 4), `node ${major}.${minor}.${patch} is older than 22.23.4`);
});

test('no image ships a cross-spawn older than 7.1.0: npm is removed from the app runtimes, Next\'s vendored copy from the standalone (T-1542)', () => {
  const npmRm = /rm -rf \/usr\/local\/lib\/node_modules\/npm \/usr\/local\/bin\/npm \/usr\/local\/bin\/npx/;
  for (const app of ['api', 'worker', 'admin', 'console']) {
    const text = fs.readFileSync(path.join(root, 'apps', app, 'Dockerfile'), 'utf8');
    assert.match(text, npmRm, `${app} removes the base image's npm`);
    // npm is removed as root: before USER node
    assert.ok(text.search(npmRm) < text.indexOf('\nUSER node'), `${app} removes npm before USER node`);
    // ...and in the runtime stage (the last FROM), where it changes the shipped image.
    assert.ok(text.search(npmRm) > text.lastIndexOf('\nFROM '), `${app} removes npm in the runtime stage`);
  }
  for (const app of ['admin', 'console']) {
    const text = fs.readFileSync(path.join(root, 'apps', app, 'Dockerfile'), 'utf8');
    const rm = text.indexOf("next/dist/compiled/cross-spawn'");
    assert.ok(rm > text.indexOf(`pnpm --filter @zuz/${app} build`), `${app} replaces Next's vendored cross-spawn once the app is built`);
    assert.ok(!/-prune -exec rm -rf \{\} \+/.test(text), `${app} deletes the vendored directory: the server's startup requires it (T-1547)`);
    assert.ok(rm < text.lastIndexOf('FROM '), `${app} replaces it in the build stage, before the runtime stage copies the standalone`);
  }
});

// T-1548: the release gate blocked zuz/migrate on cross-spawn 7.0.6 (CVE-2026-137199), which sits in the base image's bundled npm.
// The migrate image runs `node db/prepare.mjs`, psql and the Atlas binary and never npm, so npm goes as root before USER node.
test('the migrate image removes the base image\'s npm in its runtime stage (T-1548)', () => {
  const npmRm = /rm -rf \/usr\/local\/lib\/node_modules\/npm \/usr\/local\/bin\/npm \/usr\/local\/bin\/npx/;
  const text = fs.readFileSync(path.join(root, 'tools/migrate/Dockerfile'), 'utf8');
  assert.match(text, npmRm, 'migrate removes the base image\'s npm');
  assert.ok(text.search(npmRm) < text.indexOf('\nUSER node'), 'migrate removes npm before USER node');
  assert.ok(text.search(npmRm) > text.lastIndexOf('\nFROM '), 'migrate removes npm in the runtime stage');
  assert.ok(!/\b(npm|npx)\b/.test(text.replace(npmRm, '').replace(/^#.*$/gm, '')), 'nothing else in the migrate Dockerfile uses npm or npx');
});

// T-1549: run 49388678269 on main e9a696ec blocked zuz/api and zuz/worker on cross-spawn 7.0.6 (CVE-2026-137199) for image
// digests that had passed in the first run. The SBOM names the file: /root/.cache/node/corepack/v1/pnpm/10.28.0/dist/node_modules/
// cross-spawn, the pnpm that `corepack prepare` downloaded into root's cache at build time (pnpm bundles its own cross-spawn).
// The runtime starts `node` and never pnpm. A file deleted by a later RUN stays in the layer that wrote it (only a whiteout hides
// it), so `corepack prepare` and the deletion of its cache are one RUN instruction: the cache is in no layer of the image.
test('api and worker download pnpm and delete it again in one RUN, so no layer keeps it (T-1549)', () => {
  for (const app of ['api', 'worker']) {
    const text = fs.readFileSync(path.join(root, 'apps', app, 'Dockerfile'), 'utf8');
    const code = text.replace(/^#.*$/gm, '');
    // instructions with their continuation lines joined
    const instructions = code.replace(/\\\n/g, ' ').split('\n').filter((l) => /^[A-Z]+ /.test(l));
    const prepare = instructions.filter((l) => l.includes('corepack prepare'));
    assert.equal(prepare.length, 1, `${app} has one corepack prepare`);
    const run = prepare[0];
    assert.match(run, /^RUN /, `${app} prepares pnpm in a RUN`);
    const at = (needle) => run.indexOf(needle);
    assert.ok(at('corepack enable') >= 0 && at('corepack enable') < at('corepack prepare'), `${app} enables corepack first`);
    assert.ok(at('pnpm install') > at('corepack prepare'), `${app} installs after preparing pnpm, in the same RUN`);
    assert.ok(at('pnpm store prune') > at('pnpm install'), `${app} prunes the store after the install`);
    assert.ok(at('corepack disable') > at('pnpm store prune'), `${app} disables the corepack shims after the last pnpm command`);
    assert.ok(at('rm -rf /root/.cache/node/corepack') > at('pnpm store prune'), `${app} removes root's corepack cache (the pnpm download) in the RUN that wrote it, after the last pnpm command`);
    assert.ok(at('rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx') > at('pnpm install'), `${app} still removes npm after the install`);
    assert.ok(at('chown -R node:node /app') > at('rm -rf /root/.cache/node/corepack'), `${app} chowns after the removals`);
    // the sources are copied before the RUN that installs from them, and nothing pnpm or corepack follows
    const idx = instructions.indexOf(run);
    assert.ok(instructions.findIndex((l) => /^COPY /.test(l)) < idx, `${app} copies the sources before the install RUN`);
    assert.ok(idx > instructions.findLastIndex((l) => /^FROM /.test(l)), `${app} does it in the runtime stage`);
    assert.ok(instructions.indexOf('USER node') > idx, `${app} removes it as root, before USER node`);
    assert.ok(!instructions.slice(idx + 1).some((l) => /\b(pnpm|corepack)\b/.test(l)), `${app} runs no pnpm or corepack after it`);
    assert.ok(!/COREPACK_HOME/.test(code), `${app} keeps corepack's default cache directory, the one the rm names`);
  }
});

test('admin and console ship no corepack download: it stays in the build stage (T-1549)', () => {
  for (const app of ['admin', 'console']) {
    const text = fs.readFileSync(path.join(root, 'apps', app, 'Dockerfile'), 'utf8');
    const runtime = text.slice(text.lastIndexOf('\nFROM ')).replace(/^#.*$/gm, '');
    assert.ok(!/corepack|pnpm/.test(runtime), `${app} runtime stage has no corepack or pnpm`);
    assert.ok(!/COPY --from=build [^\n]*(\.cache|corepack)/.test(runtime), `${app} copies no corepack cache from the build stage`);
  }
});

// T-1550: run 49388678269 blocked zuz/migrate on CVE-2026-111497 in github.com/andybalholm/brotli (fixed in 1.2.7). The SBOM puts
// it in /usr/local/bin/atlas (a Go binary: `go version -m` of Atlas 1.3.8 lists brotli v1.2.0; 1.3.9 and 1.3.10 too; 1.4.0 and
// later list v1.2.7). The Atlas binary is the only Go program in the image, so the pin moves, not a layer on top of it.
test('the migrate image\'s Atlas is 1.4.0 or later, the first line built with brotli 1.2.7 (T-1550)', () => {
  const text = fs.readFileSync(path.join(root, 'tools/migrate/Dockerfile'), 'utf8');
  const m = text.match(/^ARG ATLAS_IMAGE=arigaio\/atlas:(\d+)\.(\d+)\.(\d+)(@sha256:[0-9a-f]{64})?$/m);
  assert.ok(m, 'migrate Dockerfile pins ARG ATLAS_IMAGE=arigaio/atlas:<major.minor.patch>@sha256:<digest>');
  const [major, minor] = m.slice(1, 3).map(Number);
  assert.ok(major > 1 || (major === 1 && minor >= 4), `Atlas ${m.slice(1, 4).join('.')} is older than 1.4.0 (brotli 1.2.0, CVE-2026-111497)`);
  // the three places that must agree (db/README.md) agree on that version, and CI pins a checksum for it
  const version = m.slice(1, 4).join('.');
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); // every regex metacharacter, backslash included (CodeQL js/incomplete-sanitization)
  assert.match(fs.readFileSync(path.join(root, 'db/migrate.mjs'), 'utf8'), new RegExp(`ATLAS_IMAGE = 'arigaio/atlas:${escaped}(@sha256:[0-9a-f]{64})?'`));
  const ci = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, new RegExp(`ATLAS_VERSION: v${escaped}\\s*$`, 'm'));
  assert.match(ci, /ATLAS_SHA256: [0-9a-f]{64}\s*$/m);
});

// T-1550 (review): a tag can be moved and nothing in the image checked the binary. The reference carries the OCI index digest,
// db/migrate.mjs (what a developer's `--docker` runs) names the same image, and the Dockerfile refuses a binary whose SHA-256 is
// not ATLAS_SHA256 of ci.yml (Ariga's published checksum of the release binary the CI job installs).
test('the migrate image takes Atlas by digest and checks the binary\'s SHA-256 against the one ci.yml pins (T-1550)', () => {
  const text = fs.readFileSync(path.join(root, 'tools/migrate/Dockerfile'), 'utf8');
  const arg = text.match(/^ARG ATLAS_IMAGE=(\S+)$/m)?.[1];
  assert.match(arg ?? '', /^arigaio\/atlas:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/, 'the Atlas image reference carries an @sha256 digest');
  assert.equal(fs.readFileSync(path.join(root, 'db/migrate.mjs'), 'utf8').match(/ATLAS_IMAGE = '([^']+)'/)?.[1], arg, 'db/migrate.mjs runs the same image reference');
  const ci = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  const ciSum = ci.match(/ATLAS_SHA256: ([0-9a-f]{64})\s*$/m)?.[1];
  assert.ok(ciSum, 'ci.yml pins ATLAS_SHA256');
  const code = text.replace(/^#.*$/gm, '');
  const copy = code.indexOf('COPY --from=atlas /atlas /usr/local/bin/atlas');
  const check = code.match(/^RUN echo "([0-9a-f]{64}) {2}\/usr\/local\/bin\/atlas" \| sha256sum -c -$/m);
  assert.ok(copy > 0 && check, 'a RUN checks /usr/local/bin/atlas with sha256sum -c -');
  assert.equal(check[1], ciSum, 'the Dockerfile checks the SHA-256 that ci.yml pins');
  assert.ok(check.index > copy, 'the check follows the COPY of the binary');
  assert.ok(check.index < code.indexOf('\nUSER node'), 'the check runs as root, before USER node');
});

// T-1547: T-1542 deleted Next's vendored cross-spawn on the premise that only Next's CLI requires it. The live console and
// admin containers died at start (`Cannot find module 'next/dist/compiled/cross-spawn'`, required by
// next/dist/lib/helpers/install.js while server.js loads `next/dist/server/lib/start-server`). The directory is now replaced
// by a placeholder that is not cross-spawn, and the build proves the startup require chain resolves.
const PLACEHOLDER = path.join(root, 'tools/release/removed-cross-spawn');
const CS = "'*/next/dist/compiled/cross-spawn'";

test('admin and console replace Next\'s vendored cross-spawn with the placeholder; they do not delete it (T-1547)', () => {
  for (const app of ['admin', 'console']) {
    const text = fs.readFileSync(path.join(root, 'apps', app, 'Dockerfile'), 'utf8');
    const standalone = `apps/${app}/.next/standalone`;
    // the T-1542 deletion is gone: nothing removes the vendored directory itself
    assert.ok(!/-prune -exec rm -rf \{\} \+/.test(text), `${app} still deletes the vendored cross-spawn directory`);
    // the build still fails loudly when the path is missing (before) ...
    assert.ok(text.includes(`find ${standalone} -type d -path ${CS} | grep -q .`), `${app} must fail when the vendored path is missing`);
    // ... writes the placeholder (copied from the repo, verified byte for byte, exactly two files) ...
    assert.match(text, /cp tools\/release\/removed-cross-spawn\/index\.js tools\/release\/removed-cross-spawn\/package\.json "\$d"\//, `${app} copies the placeholder in`);
    assert.match(text, /cmp "\$d\/index\.js" tools\/release\/removed-cross-spawn\/index\.js/, `${app} checks the placeholder index.js landed`);
    assert.match(text, /cmp "\$d\/package\.json" tools\/release\/removed-cross-spawn\/package\.json/, `${app} checks the placeholder package.json landed`);
    assert.match(text, /test "\$\(ls -A "\$d" \| wc -l\)" -eq 2/, `${app} fails if any original file survives next to the placeholder`);
    // ... and the replacement is an `-exec ... {} +`, so a failing directory fails find and the RUN
    assert.match(text, /-prune -exec sh -c '[^\n]*' sh \{\} \+/, `${app} replacement must propagate failure (-exec ... +)`);
  }
});

test('the placeholder is honest: not cross-spawn at any version, loads, and throws when called (T-1547)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLACEHOLDER, 'package.json'), 'utf8'));
  assert.notEqual(pkg.name, 'cross-spawn');
  assert.equal(pkg.name, 'zuz-removed-cross-spawn');
  assert.equal(pkg.version, '0.0.0');
  assert.match(pkg.description, /removed/i);
  assert.deepEqual(fs.readdirSync(PLACEHOLDER).sort(), ['index.js', 'package.json']);
  const r = spawnSync(process.execPath, ['-e', `
    const f = require(${JSON.stringify(path.join(PLACEHOLDER, 'index.js'))});
    if (typeof f !== 'function') throw new Error('not a function');
    for (const call of [() => f('ls'), () => f.sync('ls')]) {
      let threw = null;
      try { call(); } catch (e) { threw = e; }
      if (!(threw instanceof Error) || !/removed/.test(threw.message)) throw new Error('did not throw clearly');
    }
  `]);
  assert.equal(r.status, 0, String(r.stderr));
});

test('admin and console prove the server\'s startup require chain resolves, after the replacement and before the runtime stage (T-1547)', () => {
  for (const app of ['admin', 'console']) {
    const text = fs.readFileSync(path.join(root, 'apps', app, 'Dockerfile'), 'utf8');
    const replace = text.indexOf('cp tools/release/removed-cross-spawn/');
    const guard = text.indexOf(`cd apps/${app}/.next/standalone/apps/${app} && node -e`);
    assert.ok(replace > text.indexOf(`pnpm --filter @zuz/${app} build`), `${app} replaces after building`);
    assert.ok(guard > replace, `${app} runs the require guard after the replacement`);
    assert.ok(guard < text.lastIndexOf('\nFROM '), `${app} runs the guard in the build stage, before the runtime stage`);
    const line = text.slice(guard, text.indexOf('\n', guard));
    // exactly what server.js requires, then the module that failed live, then the vendored path itself
    for (const mod of ['next', 'next/dist/server/lib/start-server', 'next/dist/lib/install-dependencies', 'next/dist/compiled/cross-spawn']) {
      assert.ok(line.includes(`require('${mod}')`), `${app}'s guard requires ${mod}`);
    }
    // the guard is part of the same RUN chain as the replacement, so its failure fails the build
    const run = text.slice(text.lastIndexOf('\nRUN find', guard), guard);
    assert.ok(/ \\\n && \($/.test(run), `${app}'s guard must be chained with && to the replacement`);
  }
});

test('no Dockerfile or doc still claims the server never requires the vendored cross-spawn (T-1547, T-1542 premise)', () => {
  for (const file of ['apps/admin/Dockerfile', 'apps/console/Dockerfile', 'docs/setup/release.md']) {
    const text = fs.readFileSync(path.join(root, file), 'utf8').replace(/\s+/g, ' ');
    assert.ok(!/never (?:`)?server\.js/.test(text), `${file} still says only the CLI requires it, never server.js`);
    assert.ok(!/only (?:its )?CLI commands such as `next upgrade` require it/.test(text), `${file} repeats the T-1542 premise`);
  }
});

test('admin and console build @zuz/tokens before the app', () => {
  for (const app of ['admin', 'console']) {
    const text = fs.readFileSync(path.join(root, 'apps', app, 'Dockerfile'), 'utf8');
    assert.ok(text.indexOf('pnpm --filter @zuz/tokens build') > 0, `${app} must build tokens`);
    assert.ok(text.indexOf('pnpm --filter @zuz/tokens build') < text.indexOf(`pnpm --filter @zuz/${app} build`));
  }
});

test('ids and images are checked for typos', () => {
  assert.deepEqual(validateIgnoreList({ entries: [entry({ id: 'GHSA-cfgh-2345-wxrv' }), entry({ image: '*' })] }, TODAY), []);
  assert.equal(validateIgnoreList({ entries: [entry({ id: 'cve-2026-0001' })] }, TODAY).length, 1);
  assert.equal(validateIgnoreList({ entries: [entry({ id: 'CVE-26-1' })] }, TODAY).length, 1);
  assert.equal(validateIgnoreList({ entries: [entry({ image: 'zuz/apii' })] }, TODAY).length, 1);
});

test('--help prints the usage and exits 0', () => {
  const r = run(parseArgs(['--help']));
  assert.equal(r.code, 0);
  assert.match(r.lines[0], /usage:/);
});

test('a failing check fails a `| tee` pipeline under pipefail, as the release step does (regression)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-pipe-'));
  const ignore = path.join(dir, 'ignore.json');
  const findings = path.join(dir, 'findings.json');
  fs.writeFileSync(ignore, '{"entries":[]}');
  fs.writeFileSync(findings, '[{"id":"CVE-2026-9999"}]');
  const cli = path.join(root, 'tools/release/check-findings.mjs');
  const pipeline = `node "${cli}" --ignore "${ignore}" --image zuz/api --findings "${findings}" | tee /dev/null`;
  assert.equal(spawnSync('bash', ['-e', '-c', pipeline]).status, 0, 'without pipefail the failure is lost');
  assert.notEqual(spawnSync('bash', ['-e', '-c', `set -o pipefail; ${pipeline}`]).status, 0);
});

test('the release workflow keeps pipefail and the enhanced-scanning guard on its gate steps', () => {
  const yml = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8');
  const step = (name) => {
    const start = yml.indexOf(`- name: ${name}`);
    assert.ok(start > 0, `step "${name}" is missing`);
    const next = yml.indexOf('\n      - ', start + 1);
    return yml.slice(start, next > 0 ? next : undefined);
  };
  assert.match(step('Fail on critical findings that have a fix'), /set -o pipefail/);
  assert.match(step('Fail on critical findings that have a fix'), /PARTIAL/);
  assert.match(step('Fail on critical findings that have a fix'), /SUPPRESSED/);
  assert.match(step('Attach the SBOM to the ECR image'), /set -o pipefail/);
  assert.match(step('Attach the SBOM to the ECR image'), /-gt 0/);
  assert.match(step('Require enhanced scanning on the registry'), /get-registry-scanning-configuration/);
});

// T-0095: release on merge. The repo has no YAML dependency, so the workflow is read by indentation, as deploy-workflow.test.mjs does,
// for exactly the layout release.yml uses.
const releaseYml = () => fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8');
/** The lines under `header` (at `indent` spaces) up to the next line at that indent or shallower; comments and blanks skipped. */
const yamlBlock = (text, header, indent) => {
  const lines = text.split('\n');
  const start = lines.indexOf(`${' '.repeat(indent)}${header}`);
  assert.notEqual(start, -1, `missing ${header}`);
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (l.trim() === '' || l.trimStart().startsWith('#')) continue;
    if (l.length - l.trimStart().length <= indent) break;
    out.push(l);
  }
  return out;
};
/** A step's text, from its `- name:` line to the next step of the same job. */
const releaseStep = (text, name) => {
  const start = text.indexOf(`- name: ${name}`);
  assert.ok(start > 0, `step "${name}" is missing`);
  const next = text.indexOf('\n      - ', start + 1);
  return text.slice(start, next > 0 ? next : undefined);
};

test('T-0095: release runs on every push to main except docs-only changes, and can still be started by hand', () => {
  const on = yamlBlock(releaseYml(), 'on:', 0);
  assert.deepEqual(on.filter((l) => /^ {2}\S/.test(l)), ['  push:', '  workflow_dispatch:']);
  const push = yamlBlock(on.join('\n'), 'push:', 2);
  assert.deepEqual(push.filter((l) => /^ {4}\S/.test(l)), ['    branches: [main]', '    paths-ignore:']);
  const ignored = yamlBlock(push.join('\n'), 'paths-ignore:', 4).map((l) => l.trim().replace(/^- /, '').replace(/^"(.*)"$/, '$1'));
  assert.deepEqual(ignored, ['specs/**', 'docs/**', 'handoff/**', 'review/**', '**/*.md']);
  // No other trigger: not pull_request (a pull request's code never reaches the registry), not a schedule.
  assert.doesNotMatch(on.join('\n'), /pull_request|schedule|workflow_run/);
  assert.match(yamlBlock(on.join('\n'), 'workflow_dispatch:', 2).join('\n'), /ref:[\s\S]*required: true/);
});

test('T-1424: on push, resolve (and so every job) waits for RELEASE_ON_MERGE; a dispatch is unaffected', () => {
  const yml = releaseYml();
  const resolve = yamlBlock(yml, 'resolve:', 2);
  const gate = resolve.filter((l) => /^ {4}if:/.test(l));
  assert.deepEqual(gate.map((l) => l.trim()), ["if: ${{ github.event_name != 'push' || vars.RELEASE_ON_MERGE == 'true' }}"]);
  // Every other job reaches resolve through `needs`, so the gate skips the whole run on push.
  const jobs = yamlBlock(yml, 'jobs:', 0).filter((l) => /^ {2}[\w-]+:$/.test(l)).map((l) => l.trim().slice(0, -1));
  assert.deepEqual(jobs, ['resolve', 'image', 'record', 'summary', 'deploy-staging', 'handoff', 'remigrate-preview']);
  const needs = {};
  for (const id of jobs.slice(1)) {
    const n = yamlBlock(yml, `${id}:`, 2).find((l) => /^ {4}needs:/.test(l));
    assert.ok(n, `${id} has needs`);
    needs[id] = n.replace(/^\s*needs:\s*/, '').replace(/[[\]\s]/g, '').split(',');
  }
  const reaches = (id, seen = new Set()) => id === 'resolve' || (!seen.has(id) && needs[id]?.some((d) => reaches(d, seen.add(id))));
  for (const id of jobs) assert.ok(reaches(id), `${id} has a path to resolve`);
  // Only resolve carries an event-based gate: no other job is left running alone on a push.
  assert.doesNotMatch(yml.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n').replace(gate[0], ''), /RELEASE_ON_MERGE/);
});

test('T-0095: resolve builds github.sha on push and inputs.ref when dispatched, and still refuses a commit not on main', () => {
  const yml = releaseYml();
  const resolve = yamlBlock(yml, 'resolve:', 2).join('\n');
  const REF = "${{ github.event_name == 'push' && github.sha || inputs.ref }}";
  // The checkout and the resolution both take the one expression; no bare inputs.ref is left to be empty on push.
  assert.equal(resolve.split(REF).length - 1, 2, 'the checkout ref and REF both use the push-or-dispatch expression');
  assert.doesNotMatch(resolve.replaceAll(REF, ''), /inputs\.ref/);
  const commit = releaseStep(yml, 'Resolve the ref and require it on main');
  assert.match(commit, /REF: \$\{\{ github\.event_name == 'push' && github\.sha \|\| inputs\.ref \}\}/);
  assert.match(commit, /git merge-base --is-ancestor "\$sha" origin\/main/);
  assert.match(commit, /is not on main[\s\S]*exit 1/);
  assert.match(commit, /tag=sha-\$\{sha:0:12\}/);
  // On push the run's ref is main (the trigger allows no other branch), so the main-only check holds for both events.
  assert.match(releaseStep(yml, 'Require a run from main and the AWS variables'), /"\$GITHUB_REF" != "refs\/heads\/main"/);
});

test('T-0095: the region is the AWS_REGION repository variable, required up front, and no region is written in the file', () => {
  const yml = releaseYml();
  assert.doesNotMatch(yml, /\b[a-z]{2}-(?:north|south|east|west|central|northeast|southeast|northwest|southwest)-\d\b/);
  assert.doesNotMatch(yml, /env\.AWS_REGION/);
  assert.doesNotMatch(yml, /^env:/m);
  const regions = [...yml.matchAll(/aws-region: (.*)$/gm)].map((m) => m[1]);
  assert.ok(regions.length > 0);
  for (const r of regions) assert.equal(r, '${{ vars.AWS_REGION }}');
  const guard = releaseStep(yml, 'Require a run from main and the AWS variables');
  assert.match(guard, /REGION: \$\{\{ vars\.AWS_REGION \}\}/);
  assert.match(guard, /-z "\$REGION"/);
  assert.match(guard, /AWS_REGION/);
});

test('T-0095: one release per commit at a time, never cancelled, and no commit dropped as a superseded pending run', () => {
  const concurrency = yamlBlock(releaseYml(), 'concurrency:', 0).map((l) => l.trim());
  assert.deepEqual(concurrency, ["group: release-${{ github.event_name == 'push' && github.sha || inputs.ref }}", 'cancel-in-progress: false']);
  // T-0030's single `release` group kept only the newest pending run, so a burst of merges would have skipped commits.
  assert.doesNotMatch(releaseYml(), /^ {2}group: release$/m);
});

test('T-0095: the image job serialises per resolved commit and image, so a dispatch of `main` and the push run never race to push one tag', () => {
  const image = yamlBlock(releaseYml(), 'image:', 2).join('\n');
  const concurrency = yamlBlock(image, 'concurrency:', 4).map((l) => l.trim());
  assert.deepEqual(concurrency, ['group: release-${{ needs.resolve.outputs.sha }}-${{ matrix.app }}', 'cancel-in-progress: false']);
});

test('T-0095: the summary still prints the tag and exposes it as a job output', () => {
  const yml = releaseYml();
  assert.match(yamlBlock(yml, 'summary:', 2).join('\n'), /outputs:\n\s+tag: \$\{\{ needs\.resolve\.outputs\.tag \}\}/);
  assert.match(releaseStep(yml, 'Print the tag for terraform apply'), /image_tag=\$\{TAG\}/);
});

// T-0086: release.yml runs as its own role, zuz-github-release, the only role that may push to the release repositories (zuz/*); the
// non-prod role, which every pull-request preview job assumes, no longer pushes a release image.
test('T-0086: every role-to-assume outside the handoff job is AWS_RELEASE_ROLE_ARN, and AWS_CI_ROLE_ARN appears nowhere in the file', () => {
  const yml = releaseYml();
  // T-0079: the handoff job is the one other place a role is assumed (its own test below); every other job is the release role.
  const rest = yml.slice(0, yml.indexOf('\n  handoff:\n'));
  const roles = [...rest.matchAll(/role-to-assume: (.*)$/gm)].map((m) => m[1]);
  assert.ok(roles.length > 0, 'release.yml assumes a role');
  for (const r of roles) assert.equal(r, '${{ vars.AWS_RELEASE_ROLE_ARN }}');
  assert.doesNotMatch(yml, /AWS_CI_ROLE_ARN/);
  assert.doesNotMatch(yml, /AWS_CI_ROLE_PROD_ARN|AWS_STAGING_DEPLOY_ROLE_ARN/);
});

test('T-0086: resolve requires AWS_RELEASE_ROLE_ARN before anything is built', () => {
  const guard = releaseStep(releaseYml(), 'Require a run from main and the AWS variables');
  assert.match(guard, /ROLE: \$\{\{ vars\.AWS_RELEASE_ROLE_ARN \}\}/);
  assert.match(guard, /-z "\$ROLE"/);
  assert.match(guard, /Set the repository variables AWS_RELEASE_ROLE_ARN,/);
  // The guard is in resolve, which every image job needs.
  assert.ok(yamlBlock(releaseYml(), 'resolve:', 2).join('\n').includes('vars.AWS_RELEASE_ROLE_ARN'));
  assert.match(yamlBlock(releaseYml(), 'image:', 2).join('\n'), /^ {4}needs: resolve$/m);
});

test('T-0086: release pushes only to the release repositories zuz/<app>, never to a preview repository', () => {
  const yml = releaseYml();
  const tags = [...yml.matchAll(/^\s+tags: (.*)$/gm)].map((m) => m[1]);
  assert.deepEqual(tags, ['${{ steps.ecr.outputs.registry }}/zuz/${{ matrix.app }}:${{ env.TAG }}']);
  assert.doesNotMatch(yml, /zuz-preview/);
});

// T-0087: the rerun rule (decision 3 of T-0075) and the release record. The step scripts are run for real under `bash -e` with stub `aws`
// and `docker` commands first on the PATH, as deploy-workflow.test.mjs runs deploy.yml's (skipped where bash or jq is missing).
const haveTools = ['bash', 'jq'].every((c) => spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0) && process.platform !== 'win32';
const maybe = haveTools ? test : test.skip;

/** The `run: |` script of a step's text, dedented. */
const runOf = (stepText) => {
  const lines = stepText.split('\n');
  const at = lines.findIndex((l) => /^\s+run: \|$/.test(l));
  assert.notEqual(at, -1, 'the step has a `run: |` script');
  const indent = lines[at].length - lines[at].trimStart().length;
  const body = [];
  for (const l of lines.slice(at + 1)) {
    if (l.trim() !== '' && l.length - l.trimStart().length <= indent) break;
    body.push(l);
  }
  const strip = Math.min(...body.filter((l) => l.trim() !== '').map((l) => l.length - l.trimStart().length));
  return body.map((l) => l.slice(strip)).join('\n');
};
/** A job's text (its block under `jobs:`), so steps of the same name in two jobs are told apart. */
const jobText = (name) => yamlBlock(releaseYml(), `${name}:`, 2).join('\n');

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const RTAG = 'sha-0123456789ab';
const dg = (c) => `sha256:${c.repeat(64)}`;
const APPS = ['admin', 'api', 'console', 'migrate', 'worker'];

/**
 * A scratch directory with stub `aws` and `docker` first on the PATH; every call is appended to $STUB/calls.
 * The stub `aws` answers `ecr describe-images` from the file `ecr` (missing: ImageNotFoundException; DENIED: AccessDenied),
 * `ssm get-parameter` from the file `param` (missing: ParameterNotFound; DENIED: AccessDenied) and `ssm put-parameter` with success.
 * The stub `docker` answers `buildx imagetools inspect` from the file `image`.
 */
function stubs() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-wf-'));
  const answer = (file, missing) => `f="$STUB/${file}"
  if [ ! -f "$f" ]; then echo "An error occurred (${missing}) when calling the operation: not found" >&2; exit 254; fi
  if [ "$(cat "$f")" = "DENIED" ]; then echo "An error occurred (AccessDeniedException) when calling the operation: not allowed" >&2; exit 254; fi
  cat "$f"`;
  fs.writeFileSync(
    path.join(dir, 'aws'),
    `#!/usr/bin/env bash
STUB="${dir}"
printf 'aws %s\\n' "$*" >> "$STUB/calls"
case "$1 $2" in
  "ecr describe-images") ${answer('ecr', 'ImageNotFoundException')} ;;
  "ssm get-parameter") ${answer('param', 'ParameterNotFound')} ;;
  "ssm put-parameter") echo '{"Version": 1, "Tier": "Standard"}' ;;
  *) echo "unexpected aws call: $*" >&2; exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(dir, 'docker'),
    `#!/usr/bin/env bash
STUB="${dir}"
printf 'docker %s\\n' "$*" >> "$STUB/calls"
if [ "$1 $2 $3" = "buildx imagetools inspect" ]; then cat "$STUB/image"; exit 0; fi
echo "unexpected docker call: $*" >&2; exit 2
`,
    { mode: 0o755 },
  );
  const out = path.join(dir, 'github_output');
  fs.writeFileSync(out, '');
  return {
    dir,
    write: (name, content) => fs.writeFileSync(path.join(dir, name), content),
    calls: () => (fs.existsSync(path.join(dir, 'calls')) ? fs.readFileSync(path.join(dir, 'calls'), 'utf8') : ''),
    outputs: () => Object.fromEntries(fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])),
    run(script, env, cwd = dir) {
      return spawnSync('bash', ['-e', '-c', script], {
        cwd,
        env: { PATH: `${dir}${path.delimiter}${process.env['PATH']}`, HOME: dir, GITHUB_OUTPUT: out, ...env },
        encoding: 'utf8',
        timeout: 30000,
      });
    },
    done: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
const withStubs = (fn) => {
  const sb = stubs();
  try {
    return fn(sb);
  } finally {
    sb.done();
  }
};

// ---- the image job: "Is this tag already in ECR?" ----
const existingScript = () => runOf(releaseStep(jobText('image'), 'Is this tag already in ECR?'));
const existingEnv = { APP: 'api', TAG: RTAG, SHA, REGISTRY_ID: '111111111111', REGISTRY: '111111111111.dkr.ecr.example.amazonaws.com' };
const described = (digest) => JSON.stringify({ imageDetails: [{ imageDigest: digest, imageTags: [RTAG] }] });
const imageWith = (labels) => JSON.stringify({ architecture: 'amd64', os: 'linux', config: labels === undefined ? {} : { Labels: labels } });
const recordOf = (images) => JSON.stringify({ commit: SHA, tag: RTAG, images });

maybe('T-0087: the tag absent (ImageNotFoundException) means build: found=false, and no label or record is read', () => {
  withStubs((sb) => {
    const r = sb.run(existingScript(), existingEnv);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(sb.outputs()['found'], 'false');
    assert.doesNotMatch(sb.calls(), /docker|ssm/);
  });
});

maybe("T-0087: the tag present with this commit's revision label is a rerun of the same commit: found=true, and the log says so", () => {
  withStubs((sb) => {
    sb.write('ecr', described(dg('a')));
    sb.write('image', imageWith({ 'org.opencontainers.image.revision': SHA }));
    const r = sb.run(existingScript(), existingEnv);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(sb.outputs()['found'], 'true');
    assert.match(r.stdout, /skipping/i);
    assert.match(r.stdout, /rerun of the same commit/);
    // The label is read from the image the tag points to, by digest, not by tag.
    assert.match(sb.calls(), new RegExp(`docker buildx imagetools inspect ${existingEnv.REGISTRY}/zuz/api@${dg('a')}`));
    assert.match(sb.calls(), new RegExp(`aws ssm get-parameter --name /zuz/release/images/${RTAG}`));
  });
});

maybe('T-0087: a multi-platform index counts only when every platform carries this commit', () => {
  withStubs((sb) => {
    sb.write('ecr', described(dg('a')));
    const cfg = (rev) => ({ config: { Labels: { 'org.opencontainers.image.revision': rev } } });
    sb.write('image', JSON.stringify({ 'linux/amd64': cfg(SHA), 'linux/arm64': cfg(SHA) }));
    assert.equal(sb.run(existingScript(), existingEnv).status, 0);
    sb.write('image', JSON.stringify({ 'linux/amd64': cfg(SHA), 'linux/arm64': cfg(OTHER_SHA) }));
    assert.notEqual(sb.run(existingScript(), existingEnv).status, 0);
  });
});

maybe('T-0087: the tag present with another commit, or no label, fails with an error naming the repository, tag, label and commit', () => {
  for (const [labels, shown] of [
    [{ 'org.opencontainers.image.revision': OTHER_SHA }, OTHER_SHA],
    [{ 'org.opencontainers.image.revision': SHA.slice(0, 12) }, SHA.slice(0, 12)],
    [{ other: 'x' }, 'none'],
    [undefined, 'none'],
  ]) {
    withStubs((sb) => {
      sb.write('ecr', described(dg('a')));
      sb.write('image', imageWith(labels));
      const r = sb.run(existingScript(), existingEnv);
      assert.notEqual(r.status, 0, `label ${shown} must fail`);
      const error = r.stdout.split('\n').find((l) => l.startsWith('::error::'));
      assert.ok(error, 'an ::error:: line');
      for (const part of ['zuz/api', RTAG, shown, SHA]) assert.ok(error.includes(part), `the error names ${part}: ${error}`);
      // Nothing is built: the step fails before it writes `found`, so "Build and push" never runs.
      assert.equal(sb.outputs()['found'], undefined);
      assert.doesNotMatch(sb.calls(), /ssm put-parameter/);
    });
  }
});

maybe('T-0087: the tag present with the right label, but the record names another digest (or none) for this app, fails', () => {
  for (const images of [
    { admin: dg('1'), api: dg('b'), console: dg('3'), migrate: dg('4'), worker: dg('5') },
    { admin: dg('1'), console: dg('3'), migrate: dg('4'), worker: dg('5') },
  ]) {
    withStubs((sb) => {
      sb.write('ecr', described(dg('a')));
      sb.write('image', imageWith({ 'org.opencontainers.image.revision': SHA }));
      sb.write('param', recordOf(images));
      const r = sb.run(existingScript(), existingEnv);
      assert.notEqual(r.status, 0);
      assert.match(r.stdout, /::error::.*\/zuz\/release\/images\/sha-0123456789ab/);
      assert.equal(sb.outputs()['found'], undefined);
    });
  }
  // The record naming this very digest is a rerun after the record was written: found=true.
  withStubs((sb) => {
    sb.write('ecr', described(dg('a')));
    sb.write('image', imageWith({ 'org.opencontainers.image.revision': SHA }));
    sb.write('param', recordOf({ admin: dg('1'), api: dg('a'), console: dg('3'), migrate: dg('4'), worker: dg('5') }));
    const r = sb.run(existingScript(), existingEnv);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(sb.outputs()['found'], 'true');
  });
});

maybe('T-0087: any other aws error fails the step (describe-images or reading the record)', () => {
  withStubs((sb) => {
    sb.write('ecr', 'DENIED');
    const r = sb.run(existingScript(), existingEnv);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /AccessDenied/);
    assert.equal(sb.outputs()['found'], undefined);
  });
  withStubs((sb) => {
    sb.write('ecr', described(dg('a')));
    sb.write('image', imageWith({ 'org.opencontainers.image.revision': SHA }));
    sb.write('param', 'DENIED');
    const r = sb.run(existingScript(), existingEnv);
    assert.notEqual(r.status, 0);
    assert.equal(sb.outputs()['found'], undefined);
  });
});

// ---- the record job ----
const recordJob = () => jobText('record');
const buildScript = () => runOf(releaseStep(recordJob(), 'Validate the digests and build the record'));
const writeScript = () => runOf(releaseStep(recordJob(), 'Write the release record once'));
const fiveDigests = { admin: dg('1'), api: dg('2'), console: dg('3'), migrate: dg('4'), worker: dg('5') };
const expectedRecord = JSON.stringify({ commit: SHA, images: fiveDigests, tag: RTAG });

/** Runs the build step over `files` (app -> file content) then, as GitHub would, the write step only if the build step passed. */
function recordRun(sb, files) {
  const dir = path.join(sb.dir, 'digests');
  fs.mkdirSync(dir, { recursive: true });
  for (const [app, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, `digest-${app}.txt`), content);
  const build = sb.run(buildScript(), { SHA, TAG: RTAG, DIR: 'digests' });
  if (build.status !== 0) return { build };
  const write = sb.run(writeScript(), { TAG: RTAG, RECORD: sb.outputs()['digests'] ?? '' });
  return { build, write };
}
const filesOf = (digests) => Object.fromEntries(Object.entries(digests).map(([app, d]) => [app, `${d}\n`]));

maybe('T-0087: the record absent: one put-parameter, a String, without --overwrite, whose value is jq -S -c of the record', () => {
  withStubs((sb) => {
    const { build, write } = recordRun(sb, filesOf(fiveDigests));
    assert.equal(build.status, 0, build.stderr);
    assert.equal(sb.outputs()['digests'], expectedRecord);
    assert.equal(write?.status, 0, write?.stderr);
    const puts = sb.calls().split('\n').filter((l) => l.startsWith('aws ssm put-parameter'));
    assert.equal(puts.length, 1);
    assert.match(puts[0], new RegExp(`--name /zuz/release/images/${RTAG}( |$)`));
    assert.match(puts[0], /--type String( |$)/);
    assert.match(puts[0], /--tier Standard( |$)/);
    assert.doesNotMatch(puts[0], /--overwrite/);
    assert.ok(puts[0].includes(`--value ${expectedRecord}`), puts[0]);
  });
});

maybe('T-0087: the record present with the same value: no put-parameter, success (a stored value in another key order is the same)', () => {
  for (const stored of [expectedRecord, JSON.stringify({ tag: RTAG, images: { worker: dg('5'), migrate: dg('4'), console: dg('3'), api: dg('2'), admin: dg('1') }, commit: SHA })]) {
    withStubs((sb) => {
      sb.write('param', stored);
      const { write } = recordRun(sb, filesOf(fiveDigests));
      assert.equal(write?.status, 0, write?.stderr);
      assert.doesNotMatch(sb.calls(), /put-parameter/);
    });
  }
});

maybe('T-0087: the record present with another value fails, and nothing is written', () => {
  for (const stored of [JSON.stringify({ commit: SHA, images: { ...fiveDigests, api: dg('9') }, tag: RTAG }), JSON.stringify({ commit: OTHER_SHA, images: fiveDigests, tag: RTAG }), 'not json']) {
    withStubs((sb) => {
      sb.write('param', stored);
      const { write } = recordRun(sb, filesOf(fiveDigests));
      assert.notEqual(write?.status, 0);
      assert.match(write?.stdout ?? '', /::error::.*\/zuz\/release\/images\/sha-0123456789ab/);
      assert.doesNotMatch(sb.calls(), /put-parameter/);
    });
  }
});

maybe('T-0087: any other aws error reading the record fails, and nothing is written', () => {
  withStubs((sb) => {
    sb.write('param', 'DENIED');
    const { write } = recordRun(sb, filesOf(fiveDigests));
    assert.notEqual(write?.status, 0);
    assert.doesNotMatch(sb.calls(), /put-parameter/);
  });
});

maybe('T-0087: a missing digest file or a malformed digest fails before any aws call', () => {
  const cases = [
    ...APPS.map((app) => Object.fromEntries(Object.entries(filesOf(fiveDigests)).filter(([a]) => a !== app))),
    { ...filesOf(fiveDigests), api: `sha256:${'A'.repeat(64)}\n` },
    { ...filesOf(fiveDigests), api: `sha256:${'a'.repeat(63)}\n` },
    { ...filesOf(fiveDigests), api: `sha512:${'a'.repeat(64)}\n` },
    { ...filesOf(fiveDigests), api: `${dg('a')}\n${dg('b')}\n` },
    { ...filesOf(fiveDigests), api: '' },
    { ...filesOf(fiveDigests), worker: `${dg('a')}; echo pwned\n` },
  ];
  for (const files of cases) {
    withStubs((sb) => {
      const { build, write } = recordRun(sb, files);
      assert.notEqual(build.status, 0, JSON.stringify(Object.keys(files)));
      assert.equal(write, undefined);
      assert.match(build.stdout, /::error::/);
      assert.equal(sb.calls(), '', 'no aws call');
    });
  }
  // A commit that is not 40 hex, or a tag that is not its sha-<12 hex>, fails too.
  for (const env of [{ SHA: SHA.slice(0, 39), TAG: RTAG }, { SHA, TAG: 'sha-fedcba987654' }]) {
    withStubs((sb) => {
      const dir = path.join(sb.dir, 'digests');
      fs.mkdirSync(dir);
      for (const [app, c] of Object.entries(filesOf(fiveDigests))) fs.writeFileSync(path.join(dir, `digest-${app}.txt`), c);
      assert.notEqual(sb.run(buildScript(), { ...env, DIR: 'digests' }).status, 0);
      assert.equal(sb.calls(), '');
    });
  }
});

// ---- the workflow's shape ----
test('T-0087: "Build and push" keeps the revision label of the resolved commit', () => {
  assert.match(releaseStep(jobText('image'), 'Build and push'), /^\s+labels: org\.opencontainers\.image\.revision=\$\{\{ needs\.resolve\.outputs\.sha \}\}$/m);
});

test('T-0087: each image leg saves its digest and uploads it as the artifact digest-<app>', () => {
  const image = jobText('image');
  const save = releaseStep(image, 'Save the digest for the record');
  assert.match(save, /DIGEST: \$\{\{ steps\.digest\.outputs\.digest \}\}/);
  assert.match(save, /> "digest-\$\{APP\}\.txt"/);
  const upload = releaseStep(image, 'Upload the digest to the run');
  assert.match(upload, /uses: actions\/upload-artifact@v4/);
  assert.match(upload, /name: digest-\$\{\{ matrix\.app \}\}/);
  assert.match(upload, /path: digest-\$\{\{ matrix\.app \}\}\.txt/);
  assert.match(upload, /if-no-files-found: error/);
  // Saved after the digest is resolved.
  assert.ok(image.indexOf('- name: Resolve the image digest') < image.indexOf('- name: Save the digest for the record'));
});

test('T-0087: record needs resolve and image, runs as the release role, downloads the five digests and exposes the record as `digests`', () => {
  const record = recordJob();
  assert.match(record, /^ {4}needs: \[resolve, image\]$/m);
  assert.match(record, /outputs:\n\s+digests: \$\{\{ steps\.build\.outputs\.digests \}\}/);
  assert.match(releaseStep(record, 'Download the digests'), /uses: actions\/download-artifact@v4[\s\S]*pattern: digest-\*[\s\S]*merge-multiple: true/);
  assert.match(releaseStep(record, 'Assume the release role (OIDC)'), /role-to-assume: \$\{\{ vars\.AWS_RELEASE_ROLE_ARN \}\}/);
  // Validation needs no credentials: it comes before the role is assumed.
  assert.ok(record.indexOf('- name: Validate the digests and build the record') < record.indexOf('- name: Assume the release role (OIDC)'));
  assert.ok(record.indexOf('- name: Assume the release role (OIDC)') < record.indexOf('- name: Write the release record once'));
  assert.match(releaseStep(record, 'Write the release record once'), /RECORD: \$\{\{ steps\.build\.outputs\.digests \}\}/);
  // Two runs for one commit (a push run and a dispatch of `main` land in different workflow groups) never write the record together.
  assert.deepEqual(yamlBlock(record, 'concurrency:', 4).map((l) => l.trim()), ['group: release-record-${{ needs.resolve.outputs.sha }}', 'cancel-in-progress: false']);
});

test('T-0087: summary needs record, prints the five digests and exposes them as its output `digests`', () => {
  const summary = jobText('summary');
  assert.match(summary, /^ {4}needs: \[resolve, image, record\]$/m);
  assert.match(summary, /outputs:\n\s+tag: \$\{\{ needs\.resolve\.outputs\.tag \}\}\n\s+digests: \$\{\{ needs\.record\.outputs\.digests \}\}/);
  const print = releaseStep(summary, 'Print the tag for terraform apply');
  assert.match(print, /DIGESTS: \$\{\{ needs\.record\.outputs\.digests \}\}/);
  assert.match(print, /jq -r '\.images \| to_entries\[\]/);
  assert.match(print, /\/zuz\/release\/images\/\$\{TAG\}/);
});

maybe("T-0087: the summary's print step lists each app with its digest", () => {
  withStubs((sb) => {
    const summaryFile = path.join(sb.dir, 'summary.md');
    const r = sb.run(runOf(releaseStep(jobText('summary'), 'Print the tag for terraform apply')), { SHA, TAG: RTAG, DIGESTS: expectedRecord, GITHUB_STEP_SUMMARY: summaryFile });
    assert.equal(r.status, 0, r.stderr);
    const text = fs.readFileSync(summaryFile, 'utf8');
    for (const [app, d] of Object.entries(fiveDigests)) assert.ok(text.includes(`${app}: \`${d}\``), `${app} in the summary`);
    assert.match(text, /image_tag=sha-0123456789ab/);
  });
});

// T-0079: staging deploys on every release, then the tag is proposed to the AWS prod pipeline.
test('T-0079: deploy-staging calls deploy.yml with the release tag once the images, their record and the summary succeeded', () => {
  const job = jobText('deploy-staging');
  assert.match(job, /^ {4}needs: \[resolve, summary\]$/m);
  assert.match(job, /^ {4}uses: \.\/\.github\/workflows\/deploy\.yml$/m);
  assert.match(job, /^ {6}image_tag: \$\{\{ needs\.resolve\.outputs\.tag \}\}$/m);
  assert.doesNotMatch(job, /environment:/);
});

// T-1559: a called workflow reads an environment secret only if the caller passes it (docs.github.com, "Reuse workflows", "Using inputs and
// secrets in a reusable workflow": "The caller workflow must still pass the secret", and without it the secret "resolves to an empty string
// ... The workflow run doesn't show an error"). Release run 49410305815 reached deploy.yml's pager check with PAGER empty. Pass that one secret
// by name, never `secrets: inherit` (which hands the called file every repository and organization secret).
test('T-1559: deploy-staging passes the one secret deploy.yml reads, by name, and does not inherit', () => {
  const job = jobText('deploy-staging');
  const passed = yamlBlock(job, 'secrets:', 4).map((l) => l.trim());
  assert.deepEqual(passed, ['PAGER_ENDPOINT: ${{ secrets.PAGER_ENDPOINT }}']);
  assert.doesNotMatch(job, /\binherit\b/);
  assert.doesNotMatch(releaseYml().replace(/^\s*#.*$/gm, ''), /secrets:\s*inherit/, 'no job of release.yml inherits every secret');
  // What the called file declares is what the caller passes, and what it reads.
  const deploy = fs.readFileSync(path.join(root, '.github/workflows/deploy.yml'), 'utf8').replace(/^\s*#.*$/gm, '');
  const read = [...new Set([...deploy.matchAll(/\bsecrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]))].filter((n) => n !== 'GITHUB_TOKEN');
  assert.deepEqual(read, ['PAGER_ENDPOINT']);
  const declared = /^ {2}workflow_call:\n(?: {4}.*\n|\n)*?^ {4}secrets:\n((?: {6,}.*\n)+)/m.exec(deploy);
  assert.ok(declared, 'workflow_call declares its secrets');
  assert.deepEqual([...declared[1].matchAll(/^ {6}([A-Za-z0-9_]+):$/gm)].map((m) => m[1]), ['PAGER_ENDPOINT']);
  assert.match(declared[1], /^ {8}required: true$/m);
});

test('T-0079: handoff needs deploy-staging, has no environment, exactly contents read and id-token write, and no prod credential but the two roles', () => {
  const yml = releaseYml();
  const job = jobText('handoff');
  assert.match(job, /^ {4}needs: \[resolve, deploy-staging\]$/m);
  assert.doesNotMatch(yml.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'), /^\s+environment:/m, 'no job of release.yml declares an environment');
  assert.deepEqual(yamlBlock(job, 'permissions:', 4).map((l) => l.trim()).sort(), ['contents: read', 'id-token: write']);
  assert.deepEqual(yamlBlock(yml, 'permissions:', 0).map((l) => l.trim()).sort(), ['contents: read', 'id-token: write']);
  const roles = [...job.matchAll(/role-to-assume: (.*)$/gm)].map((m) => m[1]);
  assert.deepEqual(roles, ['${{ vars.AWS_PROD_HANDOFF_ROLE_ARN }}', '${{ vars.AWS_PROD_PIPELINE_STARTER_ROLE_ARN }}']);
  assert.match(releaseStep(job, "Chain to the pipeline's starter role"), /role-chaining: true/);
  // Its only AWS calls start and read one pipeline execution; nothing of Terraform, ECS or SSM.
  const code = job.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  const calls = [...code.matchAll(/\baws ([a-z0-9-]+ [a-z0-9-]+)/g)].map((m) => m[1]);
  assert.deepEqual(calls, ['codepipeline start-pipeline-execution', 'codepipeline get-pipeline-execution']);
  assert.doesNotMatch(code, /terraform|aws ecs|put-parameter|AWS_PROD_ACCOUNT_ID|#\{variables/);
  assert.doesNotMatch(yml, /#\{variables\./);
  assert.doesNotMatch(job, /uses: actions\/checkout/);
});

test('T-0079: handoff starts the pipeline at the release commit and records the tag and the staging run', () => {
  const start = releaseStep(jobText('handoff'), 'Start the prod pipeline for this commit');
  assert.match(start, /PIPELINE: \$\{\{ vars\.PROD_PIPELINE_NAME \}\}/);
  assert.match(start, /SHA: \$\{\{ needs\.resolve\.outputs\.sha \}\}/);
  assert.match(start, /RUN_URL: \$\{\{ github\.server_url \}\}\/\$\{\{ github\.repository \}\}\/actions\/runs\/\$\{\{ github\.run_id \}\}/);
  assert.match(start, /start-pipeline-execution --name "\$PIPELINE" --source-revisions "actionName=Source,revisionType=COMMIT_ID,revisionValue=\$\{SHA\}"/);
  assert.match(start, /--variables "name=IMAGE_TAG,value=\$\{TAG\}" "name=STAGING_RUN_URL,value=\$\{RUN_URL\}"/);
  assert.match(start, /get-pipeline-execution --pipeline-name "\$PIPELINE" --pipeline-execution-id/);
  // Expressions reach the script only through env.
  assert.doesNotMatch(runOf(start), /\$\{\{/);
});

function handoffCheck(extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
  try {
    const out = path.join(dir, 'out');
    const summary = path.join(dir, 'summary');
    fs.writeFileSync(out, '');
    fs.writeFileSync(summary, '');
    const r = spawnSync('bash', ['-e', '-c', runOf(releaseStep(jobText('handoff'), 'Check the handoff variables'))], {
      env: { PATH: process.env['PATH'], GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary, HANDOFF_ROLE: 'arn:h', STARTER_ROLE: 'arn:s', PIPELINE: 'p', REGION: 'r', ...extra },
      encoding: 'utf8',
    });
    return { ...r, out: fs.readFileSync(out, 'utf8'), summary: fs.readFileSync(summary, 'utf8') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

maybe('T-0079: with all the variables set the handoff proceeds', () => {
  const r = handoffCheck({});
  assert.equal(r.status, 0);
  assert.equal(r.out.trim(), 'ready=true');
});

maybe('T-0079: with any handoff variable unset the job ends green with a warning and says no prod release was proposed; every later step is skipped', () => {
  for (const name of ['HANDOFF_ROLE', 'STARTER_ROLE', 'PIPELINE']) {
    const r = handoffCheck({ [name]: '' });
    assert.equal(r.status, 0, name);
    assert.match(r.stdout, /^::warning::/m, name);
    assert.equal(r.out.trim(), 'ready=false', name);
    assert.match(r.summary, /No prod release was proposed/, name);
  }
  const job = jobText('handoff');
  for (const name of ['Assume the handoff role (OIDC)', 'Chain to the pipeline\'s starter role', 'Start the prod pipeline for this commit']) {
    assert.match(releaseStep(job, name), /if: \$\{\{ steps\.check\.outputs\.ready == 'true' \}\}/, name);
  }
});

maybe('T-0079: the start step passes the commit, tag and run URL to a stub aws and refuses a tag that is not the commit\'s', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-start-'));
  try {
    fs.writeFileSync(path.join(dir, 'aws'), `#!/usr/bin/env bash\necho "$*" >> "${dir}/calls"\ncase "$2" in start-pipeline-execution) echo exec-1 ;; *) echo InProgress ;; esac\n`, { mode: 0o755 });
    const summary = path.join(dir, 'summary');
    fs.writeFileSync(summary, '');
    const script = runOf(releaseStep(jobText('handoff'), 'Start the prod pipeline for this commit'));
    const run = (extra) =>
      spawnSync('bash', ['-e', '-c', script], {
        env: { PATH: `${dir}${path.delimiter}${process.env['PATH']}`, GITHUB_STEP_SUMMARY: summary, PIPELINE: 'prod-pipe', SHA, TAG: RTAG, RUN_URL: 'https://github.com/o/r/actions/runs/9', ...extra },
        encoding: 'utf8',
      });
    assert.equal(run({}).status, 0);
    const calls = fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n');
    assert.equal(calls.length, 2);
    assert.equal(calls[0], `codepipeline start-pipeline-execution --name prod-pipe --source-revisions actionName=Source,revisionType=COMMIT_ID,revisionValue=${SHA} --variables name=IMAGE_TAG,value=${RTAG} name=STAGING_RUN_URL,value=https://github.com/o/r/actions/runs/9 --query pipelineExecutionId --output text`);
    assert.match(calls[1], /^codepipeline get-pipeline-execution --pipeline-name prod-pipe --pipeline-execution-id exec-1 /);
    assert.match(fs.readFileSync(summary, 'utf8'), /Proposed sha-0123456789ab/);
    assert.equal(run({ TAG: 'sha-fedcba987654' }).status, 1);
    assert.equal(fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').length, 2, 'no call for a mismatched tag');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
