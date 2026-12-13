// T-1479 (widened from T-1478): the workflow engine named in ADR-002 is gone, so no tracked file in the repo may mention it, except the
// decision records and history listed below. The pattern is built from two halves and this file is excluded from the scan, so even a
// raw `rg -i` finds nothing here. A file in the allow-list that no longer matches is fine: history may be edited later.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const WORD = new RegExp('tem' + 'poral', 'i');
const SELF = 'apps/api/src/no-temporal.test.ts';

/** Exact files and directory prefixes (ending in `/`), one reason each. No test file is on this list. */
const ALLOWED: ReadonlyArray<readonly [string, string]> = [
  ['docs/adr/ADR-002.md', 'the decision history and its amendment'],
  ['docs/adr/ADR-012.md', 'option text of a decided ADR, with a dated note'],
  ['docs/ops/deploy-readiness.md', 'the D1 record'],
  ['docs/ops/autopilot-log.md', 'the log'],
  ['specs/tasks/', 'older cards, T-1478 and T-1479'],
  ['handoff/done/', 'recorded runs'],
  ['db/migrations/', 'hashed, forward-only'],
  ['tools/generate-scaffold.py', 'the one-time ADR stub generator'],
  ['pnpm-lock.yaml', 'lockfile (no hit today)'],
];
const allowed = (file: string): boolean => ALLOWED.some(([p]) => (p.endsWith('/') ? file.startsWith(p) : file === p));

const tracked = (): string[] =>
  execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 })
    .toString('utf8')
    .split('\0')
    .filter((f) => f !== '');

describe('T-1479: no reference to the removed workflow engine outside the decision records', () => {
  it('no tracked file outside the allow-list matches, with its line', () => {
    const files = tracked();
    expect(files.length).toBeGreaterThan(500);
    const hits: string[] = [];
    for (const file of files) {
      if (file === SELF || allowed(file)) continue;
      const abs = path.join(ROOT, file);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
      const lines = fs.readFileSync(abs, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (WORD.test(line)) hits.push(`${file}:${i + 1}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it('the scan reads real files: the allow-list is what keeps the decision records out', () => {
    const files = tracked();
    expect(files).toContain('docs/adr/ADR-002.md');
    expect(files).toContain('infra/terraform/envs/staging/main.tf');
    expect(allowed('docs/adr/ADR-002.md')).toBe(true);
    expect(allowed('specs/tasks/T-1479.md')).toBe(true);
    expect(allowed('infra/terraform/envs/staging/main.tf')).toBe(false);
    expect(allowed('apps/api/src/config.test.ts')).toBe(false);
  });
});
