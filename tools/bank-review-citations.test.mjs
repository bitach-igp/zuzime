// T-1629 (TST-AUTH-009): every backticked `path:line` or `path:line-line` in docs/bank-review/*.md names a file that exists and has that many
// lines, so a deleted or shortened file fails the build and not a bank reviewer. The admin console is not behind a VPN or SSO any more
// (T-1490 to T-1500, owner answer 8): no bank-review document may say so or cite the deleted session.ts.
// Node only: `node --test tools/bank-review-citations.test.mjs`.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIR = 'docs/bank-review/';
const docs = () => readdirSync(ROOT + DIR).filter((f) => f.endsWith('.md')).sort();
const lineCount = (p) => readFileSync(ROOT + p, 'utf8').replace(/\n$/, '').split('\n').length;

// `path/to/file.ext:12`, `path:12-14`, and the short follow-ons `:13` or `:109-113` after a first citation in the same cell.
const CITE = /`([\w@./-]+\.[a-z]+):(\d+)(?:-(\d+))?`/g;

export const citations = (text) =>
  [...text.matchAll(CITE)].map((m) => ({ path: m[1], from: Number(m[2]), to: Number(m[3] ?? m[2]) }));

test('the citation reader finds a single line and a range', () => {
  assert.deepEqual(citations('see `a/b.ts:3` and `c.tsx:4-9`; not `d.ts` or `:5`'), [
    { path: 'a/b.ts', from: 3, to: 3 },
    { path: 'c.tsx', from: 4, to: 9 },
  ]);
});

test('there are citations to check', () => {
  const n = docs().reduce((a, f) => a + citations(readFileSync(ROOT + DIR + f, 'utf8')).length, 0);
  assert.ok(n > 300, `only ${n} citations found; the reader has drifted`);
});

test('every bank-review citation names an existing file with that many lines', () => {
  const bad = [];
  for (const f of docs()) {
    for (const c of citations(readFileSync(ROOT + DIR + f, 'utf8'))) {
      if (!existsSync(ROOT + c.path)) bad.push(`${f}: ${c.path}:${c.from} (no such file)`);
      else if (c.from < 1 || c.to < c.from || c.to > lineCount(c.path)) bad.push(`${f}: ${c.path}:${c.from}-${c.to} (file has ${lineCount(c.path)} lines)`);
    }
  }
  assert.deepEqual(bad, []);
});

test('no bank-review document puts the admin console behind a VPN or SSO or cites the deleted session.ts', () => {
  for (const f of docs()) {
    const text = readFileSync(ROOT + DIR + f, 'utf8');
    assert.doesNotMatch(text, /auth\/session\.ts/, `${f} cites the deleted apps/admin/src/auth/session.ts`);
    assert.doesNotMatch(text, /\bVPN\b/, `${f} mentions the VPN`);
    assert.doesNotMatch(text, /\bSSO\b/, `${f} mentions SSO`);
  }
});
