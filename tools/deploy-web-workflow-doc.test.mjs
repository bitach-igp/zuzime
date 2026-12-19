// T-1704: the comments of .github/workflows/deploy-web.yml say what the web build does since T-1697 (only `terms` and
// `privacy` are required; the other legal kinds get a page when published), and the list of files the workflow requires is
// pinned, so a change to it is a deliberate edit of this test. Node only: `node --test tools/deploy-web-workflow-doc.test.mjs`.
// It reads files and nothing else.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const WORKFLOW = '.github/workflows/deploy-web.yml';
const workflow = () => readFileSync(ROOT + WORKFLOW, 'utf8');

// The leading comment block (every line up to the first line that is not a comment), as one line of text.
const headerComment = (text) => {
  const lines = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('#')) break;
    lines.push(line.replace(/^#\s?/, ''));
  }
  return lines.join(' ').replace(/\s+/g, ' ');
};

// The comment lines directly above the "Build the static site" step, as one line of text.
const buildStepComment = (text) => {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => /^\s*- name: Build the static site\s*$/.test(l));
  assert.ok(at >= 0, 'no "Build the static site" step');
  const out = [];
  for (let i = at - 1; i >= 0 && /^\s*#/.test(lines[i]); i -= 1) out.unshift(lines[i].replace(/^\s*#\s?/, ''));
  return out.join(' ').replace(/\s+/g, ' ');
};

// The files the step "The build has what the stores, passkeys and Stripe need" requires, read from its shell:
// the `required=(...)` array, the `for kind in ...` loop that appends `legal/${kind}.html`, and the appends inside
// an `if` (the Stripe file, checked only when one was given). Returns { always, conditional }, each sorted.
const requiredFiles = (text) => {
  const lines = text.split('\n');
  const from = lines.findIndex((l) => /^\s*- name: The build has what the stores, passkeys and Stripe need\s*$/.test(l));
  assert.ok(from >= 0, 'no "The build has what ..." step');
  const rest = lines.slice(from + 1);
  const next = rest.findIndex((l) => /^\s*- name: /.test(l) || /^\s*# The CI role/.test(l));
  const body = rest.slice(0, next < 0 ? rest.length : next);
  const always = [];
  const conditional = [];
  let kinds = [];
  let depth = 0;
  for (const raw of body) {
    const line = raw.trim();
    if (line.startsWith('#')) continue;
    const array = /^required=\((.*)\)$/.exec(line);
    if (array) {
      always.push(...array[1].split(/\s+/).filter(Boolean));
      continue;
    }
    const loop = /^for kind in (.+); do$/.exec(line);
    if (loop) {
      kinds = loop[1].split(/\s+/).filter(Boolean);
      continue;
    }
    if (/^if \[.*\]; then$/.test(line)) {
      depth += 1;
      continue;
    }
    if (line === 'fi') {
      depth -= 1;
      continue;
    }
    const append = /^required\+=\((.+)\)$/.exec(line);
    if (append) {
      const targets = append[1].replace(/"legal\/\$\{kind\}\.html"/g, kinds.map((k) => `legal/${k}.html`).join(' ')).split(/\s+/).filter(Boolean);
      (depth > 0 ? conditional : always).push(...targets);
    }
  }
  return { always: always.sort(), conditional: conditional.sort() };
};

// "No kind has to be published" phrasing that T-1697 made false.
const STALE = /(?:any|a) kind (?:has no|with no) published version/i;

test('(a) no comment says the build fails when any kind has no published version', () => {
  const text = workflow();
  assert.doesNotMatch(headerComment(text), STALE, 'the header comment is stale');
  assert.doesNotMatch(buildStepComment(text), STALE, 'the comment above the build step is stale');
  const hits = text.split('\n').filter((l) => l.trimStart().startsWith('#') && STALE.test(l.replace(/\s+/g, ' ')));
  assert.deepEqual(hits, []);
});

test('(b) the header comment names terms and privacy as the required kinds and says the others get a page when published', () => {
  const header = headerComment(workflow());
  assert.match(header, /`terms`/, 'terms');
  assert.match(header, /`privacy`/, 'privacy');
  assert.match(header, /FAILS if `terms` or `privacy` has no published version/, 'the failure rule');
  for (const kind of ['cardholder', 'esim', 'insurance', 'p2p', 'funder']) assert.match(header, new RegExp(`\`${kind}\``), kind);
  assert.match(header, /only when (they are )?published/, 'optional kinds get a page only when published');
  assert.match(header, /malformed or (listed )?twice|malformed or doubled/, 'a listed document that is malformed or doubled still fails');
  // The comment above the build step says the same, in fewer words.
  const step = buildStepComment(workflow());
  assert.match(step, /`terms`/);
  assert.match(step, /`privacy`/);
});

test('(c) the required files are delete-account.html, the two legal pages and the files the workflow lists today', () => {
  assert.deepEqual(requiredFiles(workflow()), {
    always: [
      '.well-known/apple-app-site-association',
      '.well-known/assetlinks.json',
      'delete-account.html',
      'index.html',
      'legal.html',
      'legal/privacy.html',
      'legal/terms.html',
      'support.html',
    ],
    conditional: ['.well-known/apple-developer-merchantid-domain-association'],
  });
});

test('(d) the checkers read a changed workflow as changed (the tests bite)', () => {
  const text = workflow();
  // A seventh legal file in the loop, or the delete-account page dropped, changes the pinned list.
  const moreKinds = text.replace('for kind in terms privacy; do', 'for kind in terms privacy esim; do');
  assert.notEqual(moreKinds, text);
  assert.ok(requiredFiles(moreKinds).always.includes('legal/esim.html'));
  const noDelete = text.replace('delete-account.html ', '');
  assert.notEqual(noDelete, text);
  assert.ok(!requiredFiles(noDelete).always.includes('delete-account.html'));
  // The stale header is read as stale.
  const stale = text.replace('FAILS if `terms` or `privacy` has no published', 'FAILS if any kind has no published');
  assert.notEqual(stale, text);
  assert.match(headerComment(stale), STALE);
});
