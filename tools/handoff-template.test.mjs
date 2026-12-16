// T-1658: the handoff request template builds @zuz/tokens first, a request that creates club_app / club_jit
// grants them connect, and a file-writing step runs a committed script. Node only, reads files:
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
