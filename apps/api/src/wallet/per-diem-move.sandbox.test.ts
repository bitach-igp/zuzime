// T-1729 (REQ-PAY-001): the real per-diem move against the Crowded SANDBOX, one cent. OPT-IN, run by a PERSON on their own PC: skipped unless
// CROWDED_SANDBOX_PERDIEM_MOVE=1, which no workflow sets (tools/release/sandbox-contract-workflow.test.mjs). It moves money in the sandbox. The
// variables and the commands are in docs/setup/sandbox-contracts.md; the logic is in test-per-diem-move-check.ts, tested there without a network.
import { describe, expect, it } from 'vitest';
import { perDiemMoveCheckFromEnv } from './test-per-diem-move-check.ts';

const on = process.env.CROWDED_SANDBOX_PERDIEM_MOVE === '1';
describe.skipIf(!on)('Crowded per-diem move sandbox', () => {
  it('moves one cent between two per-diem accounts, proves both legs and the replay, and returns it', async () => {
    const result = await perDiemMoveCheckFromEnv(process.env, { fetch: globalThis.fetch });
    // Value-free by construction: fixed words, states, booleans, counts, milliseconds, error class and code.
    console.info(result?.lines.join('\n'));
    expect(result?.ok).toBe(true);
  }, 900_000);
});
