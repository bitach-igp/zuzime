// T-1693: the rollout plan's definition of done for phase 1 (section 8, item 1) and the decision row that
// records it say the same thing, and the old one-build wording does not come back. The store reviewers get the
// `review` build first; the `production` build is submitted for its own review after it; release is under our
// control. Node only: `node --test tools/phase-1-store-builds-doc.test.mjs`. It reads files and nothing else.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (p) => readFileSync(ROOT + p, 'utf8');

const PLAN = 'docs/ops/phase-1-rollout-plan.md';
const DECISIONS = 'docs/ops/phase-1-decisions.md';
const MOBILE = 'docs/setup/mobile-release.md';

// The text of one numbered "## N." section, up to the next "## " heading.
const section = (text, number) => {
  const start = text.search(new RegExp(`^## ${number}\\. `, 'm'));
  assert.ok(start >= 0, `no "## ${number}." heading`);
  const rest = text.slice(start + 3);
  const end = rest.search(/^## /m);
  return text.slice(start, end < 0 ? text.length : start + 3 + end);
};

// One numbered list item (a line starting "N. " and its indented continuation lines).
const item = (sectionText, number) => {
  const lines = sectionText.split('\n');
  const from = lines.findIndex((l) => l.startsWith(`${number}. `));
  assert.ok(from >= 0, `no list item ${number}.`);
  let to = from + 1;
  while (to < lines.length && /^\s+\S/.test(lines[to])) to += 1;
  return lines.slice(from, to).join(' ').replace(/\s+/g, ' ');
};

// One bullet of the decisions file (a line starting "- **H1** " and its indented continuation lines).
const decisionRow = (text, id) => {
  const lines = text.split('\n');
  const from = lines.findIndex((l) => l.startsWith(`- **${id}** `));
  assert.ok(from >= 0, `no decision row ${id}`);
  let to = from + 1;
  while (to < lines.length && /^\s+\S/.test(lines[to])) to += 1;
  return lines.slice(from, to).join(' ').replace(/\s+/g, ' ');
};

// What a statement of the criterion says. Both the plan item and the decision row are read the same way, so
// they are compared fact by fact, not by their exact words.
const facts = (text) => {
  const review = text.search(/`review` build/);
  const production = text.search(/`production` build/);
  return {
    names_review_build: review >= 0,
    names_production_build: production >= 0,
    review_before_production: review >= 0 && production >= 0 && review < production,
    both_stores: /Apple and (by )?Google/.test(text),
    production_own_review: /own review/.test(text),
    release_under_our_control: /release is under our control/i.test(text),
  };
};

const ALL_TRUE = {
  names_review_build: true,
  names_production_build: true,
  review_before_production: true,
  both_stores: true,
  production_own_review: true,
  release_under_our_control: true,
};

const planItem = () => item(section(read(PLAN), 8), 1);
const decision = () => decisionRow(read(DECISIONS), 'H1');

test('(a) section 8 item 1 says the review build, then the production build on its own review, release ours', () => {
  assert.deepEqual(facts(planItem()), ALL_TRUE, planItem());
});

test('(b) decision row H1 is under a heading dated 2026-12-19 and says the same things', () => {
  const text = read(DECISIONS);
  const at = text.indexOf('- **H1** ');
  assert.ok(at >= 0, 'no row H1');
  const headings = [...text.slice(0, at).matchAll(/^## (.+)$/gm)];
  assert.match(headings.at(-1)?.[1] ?? '', /^H\. Decided 2026-12-19$/, 'row H1 is not under "## H. Decided 2026-12-19"');
  assert.deepEqual(facts(decision()), ALL_TRUE, decision());
});

test('(c) the plan item and the decision row agree fact by fact', () => {
  assert.deepEqual(facts(planItem()), facts(decision()));
});

test('(d) the decision row names section 8 item 1 and the setup doc, and no person', () => {
  const row = decision();
  assert.match(row, /section 8 item 1/);
  assert.match(row, /docs\/setup\/mobile-release\.md/);
  assert.doesNotMatch(row, /\b(Zvi|Kathleen|Kyle|owner|founder)\b/i);
});

test('(e) the old one-build wording is gone from the docs and the cards', () => {
  // Anywhere: the criterion worded as one build version approved by both stores. ("The same build" also appears in
  // cards about CodeBuild and about tests, which are not store builds, so it is banned only near a store word.)
  const OLD = [/approved the same/i, /same build version/i, /same (build|binary|version)[^.\n]{0,80}(Apple|Google|store|App Review|approv)/i];
  // In the three documents that state the criterion: no "same build" or "same binary" at all.
  const STRICT = [PLAN, DECISIONS, MOBILE];
  const walk = (dir) =>
    readdirSync(ROOT + dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.md') ? [join(dir, e.name)] : [],
    );
  const hits = [];
  for (const file of [...walk('docs'), ...walk('specs')]) {
    const text = readFileSync(ROOT + file, 'utf8');
    for (const re of OLD) if (re.test(text)) hits.push(`${file}: ${re}`);
  }
  for (const file of STRICT) if (/same (build|binary)/i.test(read(file))) hits.push(`${file}: same build or same binary`);
  assert.deepEqual(hits, []);
});

test('(f) the mobile release runbook says the production build is submitted after the review build is approved', () => {
  const text = read(MOBILE);
  const eight = section(text, 8);
  assert.match(eight, /`production` build[^.]*own (store )?review[^.]*after[^.]*`review` build[^.]*approved/i, 'section 8');
  const row = text.split('\n').find((l) => l.startsWith('| `production` |')) ?? '';
  assert.match(row, /own (store )?review/i, 'the section 3 production row');
  assert.match(row, /`review` build/, 'the section 3 production row names the review build');
});

test('(g) the checker reads a wrong item as wrong (the test bites)', () => {
  const bad = [
    '1. Apple and Google both approved one build version; release is under our control.',
    '1. The `production` build, then the `review` build, each approved by Apple and Google on its own review; release is under our control.',
    '1. The `review` build is approved by Apple and Google, then the `production` build; release is under our control.',
  ];
  for (const b of bad) assert.notDeepEqual(facts(b), ALL_TRUE, b);
});
