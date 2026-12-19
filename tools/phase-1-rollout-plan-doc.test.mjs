// T-1703: the phase 1 rollout plan says what the merged cards made true, and the sentences they made false are
// gone. Section 3 and the workstream tables name the staging record, the sign-in and KYC bindings, the Home and
// web pages, the label table, the icon and splash and the halt runbook; the old "does not exist" and "open"
// wording does not come back; the one rule an agent session keeps (it does not contact Crowded) is still there.
// Node only: `node --test tools/phase-1-rollout-plan-doc.test.mjs`. It reads files and nothing else.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (p) => readFileSync(ROOT + p, 'utf8');

const PLAN = 'docs/ops/phase-1-rollout-plan.md';

// The text of one numbered "## N." section, up to the next "## " heading.
const section = (text, number) => {
  const start = text.search(new RegExp(`^## ${number}\\. `, 'm'));
  assert.ok(start >= 0, `no "## ${number}." heading`);
  const rest = text.slice(start + 3);
  const end = rest.search(/^## /m);
  return text.slice(start, end < 0 ? text.length : start + 3 + end);
};

// One table row of a section: the line that starts with `| <first cell>` (a bold or plain cell), as one string.
const row = (sectionText, firstCell) => {
  const line = sectionText.split('\n').find((l) => l.replace(/\*/g, '').startsWith(`| ${firstCell}`));
  assert.ok(line, `no table row starting "${firstCell}"`);
  return line;
};

// A bullet (a line starting "- " and its indented continuation lines) as one string.
const bullet = (sectionText, start) => {
  const lines = sectionText.split('\n');
  const from = lines.findIndex((l) => l.startsWith(`- ${start}`));
  assert.ok(from >= 0, `no bullet starting "${start}"`);
  let to = from + 1;
  while (to < lines.length && /^\s+\S/.test(lines[to])) to += 1;
  return lines.slice(from, to).join(' ').replace(/\s+/g, ' ');
};

const plan = () => read(PLAN);

test('(a) the files the plan now points at exist', () => {
  for (const file of [
    'docs/ops/staging-acceptance.md',
    'docs/runbooks/RUN-15-mobile-release-halt.md',
    'docs/setup/notify-aws.md',
    'handoff/done/T-1692-otp-challenge-apply.md',
    'handoff/done/T-1700-otp-start-release-apply.md',
    'apps/web/app/delete-account/page.tsx',
    'apps/mobile/assets/README.md',
  ]) {
    assert.ok(existsSync(ROOT + file), `${file} does not exist`);
  }
});

test('(b) the staging acceptance record is said to exist, with every result not run', () => {
  const text = plan();
  const three = row(section(text, 3), 'Staging acceptance (T-0060)');
  assert.match(three, /`docs\/ops\/staging-acceptance\.md`/);
  assert.match(three, /T-1687/);
  assert.match(three, /NOT RUN/);
  const onePointThree = row(section(text, 5), '1.3');
  assert.match(onePointThree, /T-1687/);
  assert.match(onePointThree, /NOT RUN/);
  // The record holds a fill-in form and nothing run: the plan must not claim a run.
  assert.doesNotMatch(three, /\bPASS(ED)?\b/);
});

test('(c) the old "no record file" wording is gone', () => {
  const text = plan();
  assert.doesNotMatch(text, /There is no `docs\/ops\/staging-acceptance\.md`/);
  assert.doesNotMatch(text, /no such file on `main`/);
  assert.doesNotMatch(text, /T-0060 has no record file/);
  assert.doesNotMatch(text, /\*\*Not recorded\.\*\*/);
});

test('(d) the reviewer path row points at the setup doc and no longer waits on an engineering answer', () => {
  const d4 = row(section(plan(), 4), 'D4');
  assert.match(d4, /docs\/setup\/mobile-release\.md/);
  assert.match(d4, /`review` build/);
  assert.doesNotMatch(d4, /Needs an engineering answer/);
  assert.doesNotMatch(d4, /that I found/);
});

test('(e) the identifiers row no longer calls the bundle id proposed', () => {
  const d1 = row(section(plan(), 4), 'D1');
  assert.doesNotMatch(d1, /Proposed identifiers/);
  assert.doesNotMatch(d1, /to confirm before T-0058 is built/);
  assert.match(d1, /`com\.zuzime\.app`/);
  assert.match(d1, /docs\/setup\/mobile-release\.md/);
  assert.doesNotMatch(row(section(plan(), 5), '0.1'), /Confirm the bundle id/);
});

test('(f) T-1632 is not called open anywhere', () => {
  const text = plan();
  assert.doesNotMatch(text, /T-1632\*{0,2} open/);
  assert.doesNotMatch(text, /open card on the projection feed is T-1632/);
  assert.match(row(section(text, 3), 'Money design'), /T-1632/);
});

test('(g) section 3 states the sign-in, KYC, flag-pin, Home, web, label, art and halt facts', () => {
  const three = section(plan(), 3);
  const signIn = row(three, 'Sign-in in production');
  for (const needle of [/PROVIDER_AUTH_OTP/, /`eum-sms`/, /T-1692/, /T-1700/, /0019/, /0020/, /fresh Postgres/, /staging keeps/i]) {
    assert.match(signIn, needle, String(needle));
  }
  const kyc = row(three, 'KYC in production');
  for (const needle of [/T-1695/, /non-simulated/, /identity banner/]) assert.match(kyc, needle, String(needle));
  assert.match(row(three, 'Production boots with money flags off'), /T-1694/);
  assert.match(row(three, 'Phase 1 features'), /T-1696/);
  const web = row(three, 'Site pages and store assets');
  for (const needle of [/\/delete-account/, /T-1697/, /`terms`/, /`privacy`/, /T-1698/, /T-1691/, /T-1701/]) {
    assert.match(web, needle, String(needle));
  }
  const halt = row(three, 'Release halt');
  for (const needle of [/RUN-15/, /T-1699/]) assert.match(halt, needle, String(needle));
});

test('(h) section 2 says Home shows no money surface while every money capability is off', () => {
  const two = section(plan(), 2);
  const onFromDayOne = bullet(two, '**On from day one');
  assert.match(onFromDayOne, /no money surface/);
  assert.match(onFromDayOne, /T-1696/);
});

test('(i) the workstream rows 3.2, 3.3, 3.7 and 4.4 and the KYC gate carry the new facts', () => {
  const five = section(plan(), 5);
  assert.match(row(five, '3.2'), /\/delete-account/);
  assert.match(row(five, '3.2'), /T-1697/);
  assert.match(row(five, '3.3'), /T-1698/);
  assert.match(row(five, '3.7'), /icon/i);
  assert.match(row(five, '3.7'), /T-1701/);
  assert.match(row(five, '4.4'), /RUN-15/);
  assert.match(row(five, 'KYC'), /T-1695/);
});

test('(j) the rule that an agent session does not contact Crowded stays', () => {
  assert.match(plan(), /An agent session does not contact Crowded, Apple, Google or counsel/);
});

test('(k) the plan adds no open owner question and no PRV id beyond the one it already had', () => {
  const ids = [...plan().matchAll(/PRV-\d+/g)].map((m) => m[0]);
  assert.deepEqual([...new Set(ids)], ['PRV-203']);
});

test('(l) the checker reads a wrong row as wrong (the test bites)', () => {
  assert.throws(() => row('| a | b |', 'Staging acceptance (T-0060)'));
  assert.throws(() => bullet('- x', '**On from day one'));
  assert.throws(() => section('## 1. a\n', 3));
});
