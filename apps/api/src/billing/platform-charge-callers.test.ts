// T-1527 G14: `PlatformFeeCharges.charge` is the only caller of the platform-charge port. A new caller must route through the gate or change this test in review.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '../../../..');
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === 'node_modules' || e.name === 'dist') return [];
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });

describe('platform charge callers (T-1527)', () => {
  it('G14 collectPlatformCharge appears only in the charge gate', () => {
    const files = [...walk(path.join(root, 'apps')), ...walk(path.join(root, 'packages'))]
      .map((f) => path.relative(root, f).split(path.sep).join('/'))
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !/^packages\/ports\/src\/platform-charge[^/]*\.ts$/.test(f));
    expect(files.length).toBeGreaterThan(100);
    const callers = files.filter((f) => readFileSync(path.join(root, f), 'utf8').includes('collectPlatformCharge'));
    expect(callers).toEqual(['apps/api/src/billing/platform-fee-charges.ts']);
  });
});
