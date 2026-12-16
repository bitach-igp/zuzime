// T-1658: the handoff request template builds @zuz/tokens first, a request that creates club_app / club_jit
// grants them connect, and a file-writing step runs a committed script. T-1659: the CONNECT rule says why, and a
// request names its base commit as a literal sha. Node only, reads files:
// `node --test tools/handoff-template.test.mjs`.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const readme = readFileSync(`${ROOT}handoff/README.md`, 'utf8');
const TOKENS = 'pnpm --filter @zuz/tokens build';

test('the fenced template starts with install, then the tokens build', () => {
  const fence = readme.match(/```\n(Task: [\s\S]*?)```/);
  assert.ok(fence, 'template fence not found');
  const steps = [...fence[1].matchAll(/^(\d+)\. (.+)$/gm)].map((m) => [m[1], m[2].trim()]);
  assert.deepEqual(steps[0], ['1', 'pnpm install --frozen-lockfile']);
  assert.deepEqual(steps[1], ['2', TOKENS]);
});

test('the README names the connect grant and the committed-script rule', () => {
  assert.ok(readme.includes('grant connect on database club to club_app, club_jit'));
  assert.match(readme, /committed script/i);
  assert.match(readme, /never an inline PowerShell one-liner/i);
});

test('requests from T-1658 on that run the demo, screenshots or a console build tokens first', () => {
  const dir = `${ROOT}handoff/desktop/`;
  if (!existsSync(dir)) return;
  const needsTokens = /pnpm --filter @zuz\/demo|tools\/screenshots|\bconsole\b/i;
  for (const f of readdirSync(dir)) {
    const n = f.match(/^T-(\d+)/);
    if (!n || Number(n[1]) < 1658 || !f.endsWith('.md')) continue;
    const lines = readFileSync(dir + f, 'utf8').split('\n');
    const steps = lines.filter((l) => /^\d+\. /.test(l));
    const at = steps.findIndex((l) => needsTokens.test(l));
    if (at < 0) continue;
    const built = steps.findIndex((l) => l.includes(TOKENS));
    assert.ok(built >= 0 && built < at, `${f}: ${TOKENS} must come before the step that runs it`);
  }
});

test('the README says why a request grants connect and never computes its base commit', () => {
  // a rule is one bullet of the list, however it is wrapped
  const lines = readme.split(/\n(?=- )/).map((b) => b.replace(/\s*\n\s*/g, ' '));
  const connect = lines.filter((l) => l.includes('db/roles.sql') && l.includes('db/prepare.mjs'));
  assert.equal(connect.length, 1, 'one rule names db/roles.sql and db/prepare.mjs together');
  assert.match(connect[0], /grant connect on database club to club_app, club_jit/);
  const base = lines.filter((l) => l.includes('git merge-base HEAD origin/main'));
  assert.ok(base.length >= 1, 'a rule names the merge-base command');
  for (const l of base) assert.match(l, /never/i, 'the merge-base command appears only in a rule that says never');
});

// The env names are the ones the suites read: db/it/harness.mjs ROLES (TEST_PG_URL_APP / _JIT / _READONLY) and
// apps/api/src/cards/jit.pg.test.ts (TEST_PG_JIT_URL).
test('requests from T-1659 on never compute a merge base, and a roles.sql request that logs in as a service role grants connect', () => {
  const dir = `${ROOT}handoff/desktop/`;
  if (!existsSync(dir)) return;
  const logins = /TEST_PG_URL_APP|TEST_PG_URL_JIT|TEST_PG_JIT_URL|TEST_PG_URL_READONLY/;
  for (const f of readdirSync(dir)) {
    const n = f.match(/^T-(\d+)/);
    if (!n || Number(n[1]) < 1659 || !f.endsWith('.md')) continue;
    const text = readFileSync(dir + f, 'utf8');
    assert.ok(!text.includes('merge-base HEAD'), `${f}: name the base commit as a literal sha, not merge-base HEAD`);
    if (text.includes('db/roles.sql') && logins.test(text)) {
      assert.ok(text.includes('grant connect on database'), `${f}: a service-role login needs its own grant connect step`);
    }
  }
});
