// T-1714: the owner's row-link probe run (T-1682, 2026-12-20) is recorded in docs/vendors/crowded/README.md as dated facts.
// Shallow on purpose: the section must have no TO FILL IN left, must name each fact by its key word, and, the repository
// being public, must hold no email, uuid or long digit run. No network, no money.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const HEADING = '## Row-to-payment probe (owner-run) 2026-12-18';

export function sectionOf(markdown) {
  const start = markdown.indexOf(HEADING);
  if (start < 0) return '';
  const next = markdown.indexOf('\n## ', start + HEADING.length);
  return markdown.slice(start, next < 0 ? undefined : next);
}

const section = sectionOf(readFileSync(new URL('../docs/vendors/crowded/README.md', import.meta.url), 'utf8'));

test('the section exists and no question is left to fill in', () => {
  assert.ok(section.length > 200, 'the section is missing');
  assert.ok(!/TO FILL IN/i.test(section));
  assert.match(section, /2026-12-20/);
});

const KEY_WORDS = {
  'a: no payment field equals a row id': ['rowIdEqualsPaymentField', 'rowIdAccountPairEqualsPaymentField'],
  'b: the book move rows share one id': ['sharedId', 'idEqualsChapterRowId', 'reference in summary'],
  'c: the ACH debit row carries the description, not the addenda': ['summaryHasDescription', 'summaryHasAddenda', 'titleHasAddenda', 'fee.status', 'compare against the addenda text the probe sent', 'transactionTags'],
  'c: what sendAch sends': ["'ZUZ'", '`addenda`', 'sendAch'],
  'd: no fee row in 90 seconds': ['feeRowAppearedAfterSeconds=never', 'second 90'],
  'e: the simulate': ['simulate', 'returned', 'keysAdded'],
  'f: the cancel is refused': ['CANNOT_CANCEL:', 'HTTP 400', 'not in a cancellable state', 'requestId'],
  'g: the timing': ['firstSeenAtSecond'],
  'what the probe did not show': ['not shown by the probe'],
};

for (const [fact, words] of Object.entries(KEY_WORDS)) {
  test(`the section records ${fact}`, () => {
    for (const w of words) assert.ok(section.includes(w), `missing: ${w}`);
  });
}

test('the section holds no email, uuid or digit run of six or more', () => {
  assert.equal(section.match(/[\w.+-]+@[\w-]+\.[\w.-]+/g), null);
  assert.equal(section.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi), null);
  assert.equal(section.match(/\d{6,}/g), null);
});

test('the safety patterns bite', () => {
  assert.ok(/[\w.+-]+@[\w-]+\.[\w.-]+/.test('a@b.co'));
  assert.ok(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test('8a3743e5-ec04-4fbd-b9c5-fca85ff5acb5'));
  assert.ok(/\d{6,}/.test('123456'));
  assert.equal(sectionOf('# x'), '');
});
