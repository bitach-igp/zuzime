// T-1580: the repo is public on GitHub but is not open source. LICENSE is an all-rights-reserved notice
// for ZuZ LLC; every workspace package says UNLICENSED; the README points at LICENSE.
// Node only: `node --test tools/license.test.mjs`. It reads files and nothing else.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (p) => readFileSync(root + p, 'utf8');
// The notice is hard-wrapped; phrases are checked with line breaks and runs of spaces collapsed.
const flat = (p) => read(p).replace(/\s+/g, ' ');

// Names of licences that would let others use the code. The notice must not name them at all, so nothing
// here is allowlisted: the third-party sentence points at the licence files without naming a licence.
const BANNED = [
  ['MIT', /\bMIT\b/i],
  ['Apache', /\bApache\b/i],
  ['GPL', /\bGPL\b/i],
  ['BSD', /\bBSD\b/i],
  ['PolyForm', /\bPolyForm\b/i],
  ['Creative Commons', /\bCreative\s+Commons\b/i],
];

test('LICENSE exists, names ZuZ LLC and reserves all rights', () => {
  assert.ok(existsSync(root + 'LICENSE'), 'LICENSE is missing at the repo root');
  const t = read('LICENSE');
  assert.match(t, /ZuZ LLC/);
  assert.match(t, /an Arizona limited liability company/);
  assert.match(t, /Copyright \(c\) 2026 ZuZ LLC\. All rights reserved\./);
  assert.ok(t.split('\n').length <= 70, 'LICENSE is meant to stay short (about 60 lines)');
});

test('LICENSE grants nothing but the one GitHub exception, and says so plainly', () => {
  const t = flat('LICENSE');
  for (const verb of ['use', 'copy', 'modify', 'merge', 'publish', 'distribute', 'sublicense', 'sell', 'run', 'deploy']) {
    assert.match(t, new RegExp(`\\b${verb}\\b`, 'i'), `the no-grant clause names "${verb}"`);
  }
  assert.match(t, /derivative works/i);
  assert.match(t, /commercial or non-commercial/i);
  assert.match(t, /GitHub's Terms of Service/);
  assert.match(t, /view and fork/i);
  assert.match(t, /not from ZuZ LLC/i);
  assert.match(t, /only permission/i);
});

test('LICENSE leaves trademarks and patents unlicensed and third-party components alone', () => {
  const t = flat('LICENSE');
  assert.match(t, /trademarks?/i);
  assert.match(t, /\bZuZ\b/);
  assert.match(t, /Israel Global Pay/);
  assert.match(t, /patent/i);
  assert.match(t, /third-party/i);
  assert.match(t, /\.claude\/skills\/\*\/LICENSE/);
  assert.match(t, /does not relicense/i);
});

test('LICENSE carries a plain no-warranty disclaimer and a separate-written-agreement clause', () => {
  const t = flat('LICENSE');
  assert.match(t, /\bas is\b/i);
  assert.match(t, /warrant/i);
  assert.match(t, /liab/i);
  assert.match(t, /separate written agreement signed by ZuZ LLC/i);
  // No contact address is invented: the only route named is the repository owner.
  assert.match(t, /contact ZuZ LLC through the repository owner/i);
  assert.doesNotMatch(t, /[\w.+-]+@[\w-]+\.[\w.]+/, 'no e-mail address in the notice');
});

test('LICENSE names no open-source or non-commercial licence', () => {
  const t = flat('LICENSE');
  for (const [label, re] of BANNED) assert.doesNotMatch(t, re, `LICENSE must not mention ${label}`);
});

test('the banned-word check does catch each licence name (guard against a dead regex)', () => {
  for (const [label, s] of [['MIT', 'the MIT licence'], ['Apache', 'apache 2'], ['GPL', 'GPL-3'], ['BSD', 'a bsd clause'], ['PolyForm', 'polyform noncommercial'], ['Creative Commons', 'creative  commons']]) {
    assert.ok(BANNED.find(([l]) => l === label)[1].test(s), label);
  }
  assert.ok(!BANNED[0][1].test('permit commit'), 'MIT must match a whole word only');
});

// The workspace is `apps/*` and `packages/*` (pnpm-workspace.yaml) plus the root.
const workspaceManifests = () => {
  const found = ['package.json'];
  for (const dir of ['apps', 'packages']) {
    for (const e of readdirSync(root + dir, { withFileTypes: true })) {
      if (e.isDirectory() && existsSync(`${root}${dir}/${e.name}/package.json`)) found.push(`${dir}/${e.name}/package.json`);
    }
  }
  return found;
};

test('the root and every workspace package.json is private and UNLICENSED', () => {
  const files = workspaceManifests();
  assert.ok(files.length >= 15, `expected the root and the apps and packages, found ${files.length}`);
  for (const f of files) {
    const p = JSON.parse(read(f));
    assert.equal(p.private, true, `${f}: "private" must be true`);
    assert.equal(p.license, 'UNLICENSED', `${f}: "license" must be "UNLICENSED"`);
  }
});

test('pnpm-workspace.yaml still lists only apps/* and packages/* (so the test above sees every package)', () => {
  const ws = read('pnpm-workspace.yaml');
  const globs = [...ws.matchAll(/^\s*-\s*["']?([^"'\n]+?)["']?\s*$/gm)].map((m) => m[1]);
  assert.deepEqual(globs.sort(), ['apps/*', 'packages/*']);
});

test('README has a Licence section that links LICENSE and says all rights are reserved', () => {
  const r = read('README.md');
  assert.match(r, /^## Licence\s*$/m);
  const section = r.split(/^## Licence\s*$/m)[1].split(/^## /m)[0];
  assert.match(section, /\]\(\.?\/?LICENSE\)/);
  assert.match(section, /All rights reserved\./);
  assert.match(section, /Viewing and forking on GitHub is permitted by GitHub's terms; no other use is licensed\./);
});

test('no doc or agent rulebook says the repo is open source or names an open-source licence for it', () => {
  for (const f of ['AGENTS.md', 'CLAUDE.md', 'README.md']) {
    const t = read(f);
    assert.doesNotMatch(t, /\bopen[- ]source\b/i, `${f} must not call the repo open source`);
    for (const [label, re] of BANNED) assert.doesNotMatch(t, re, `${f} must not mention ${label}`);
  }
});
