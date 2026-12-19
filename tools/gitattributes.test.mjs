// T-1709: the root .gitattributes sets no merge driver. T-1582 carried `docs/ops/autopilot-log.md merge=union` for the shared
// append-only log; since T-0098 each card writes its own docs/ops/autopilot-log/T-NNNN.md and the old file is frozen, so nothing
// appends to a shared file any more and the driver is gone. A merge attribute added later has to be a deliberate change to this test.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ATTR_FILE = `${ROOT}/.gitattributes`;

const attrLines = () =>
  readFileSync(ATTR_FILE, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));

test('.gitattributes exists and no line of it sets a merge driver', () => {
  assert.ok(existsSync(ATTR_FILE), '.gitattributes is missing at the repo root');
  const merge = attrLines().filter((l) => /(^|\s)-?merge(=|\s|$)/.test(l));
  assert.deepEqual(merge, [], 'the union driver of T-1582 is retired: the log is one file per card');
});

test('the frozen log is not named by any attribute', () => {
  assert.deepEqual(attrLines().filter((l) => l.includes('autopilot-log')), []);
});
