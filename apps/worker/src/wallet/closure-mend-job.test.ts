// T-1350 the closure-mend job: it hands the injected clock and its limit to the sweep, keeps the cursor between runs, and reports counts only.
import { describe, expect, it, vi } from 'vitest';
import type { MendDeps } from '@zuz/api/wallet/closure-mend';
import { CLOSURE_MEND_CYCLE_MS, CLOSURE_MEND_LIMIT, ClosureMendJob } from './closure-mend-job.ts';

const NOW = new Date('2026-12-09T09:00:00Z');
const A = '00000000-0000-7000-8000-00000000000a';
const B = '00000000-0000-7000-8000-00000000000b';

/** A db that says the backfill is done and returns the given sweep pages in turn. */
function dbWith(pages: string[][]) {
  const seenAfter: string[] = [];
  const db = {
    transaction: vi.fn(),
    query: vi.fn(async (text: string, params: readonly unknown[] = []) => {
      if (/kind = \$1 and subject_id = \$2 and seq = \$3/.test(text)) return { rows: [{ value: NOW.toISOString() }], rowCount: 1 };
      if (/with closed as/.test(text)) {
        seenAfter.push(String(params[1]));
        return { rows: (pages.shift() ?? []).map((subject_id) => ({ subject_id, timed: true })), rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    }),
  };
  return { db, seenAfter };
}

describe('ClosureMendJob (T-1350)', () => {
  it('runs every 15 minutes with a limit of 50 and reports counts and the run time only', async () => {
    expect(CLOSURE_MEND_CYCLE_MS).toBe(900_000);
    expect(CLOSURE_MEND_LIMIT).toBe(50);
    const { db } = dbWith([]);
    const job = new ClosureMendJob({ db, audit: {}, revoker: { revokeForClosure: async () => undefined } } as unknown as MendDeps, () => NOW);
    expect(await job.run()).toEqual({ ranAt: NOW.toISOString(), marked: 0, audited: 0, grantsEnded: 0, revoked: 0, erased: 0, errors: 0 });
  });

  it('keeps its cursor between runs: a full page continues after its last member, a short page wraps', async () => {
    const { db, seenAfter } = dbWith([[A, B], [A], []]);
    const job = new ClosureMendJob({ db, audit: {}, revoker: { revokeForClosure: async () => undefined } } as unknown as MendDeps, () => NOW, 2);
    await job.run();
    await job.run();
    await job.run();
    const NIL = '00000000-0000-0000-0000-000000000000';
    expect(seenAfter).toEqual([NIL, B, NIL]);
  });
});
