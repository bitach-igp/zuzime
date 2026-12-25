// T-1350 the closure-mend job: it hands the injected clock and its limit to the sweep, keeps the cursor between runs, and reports counts only.
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '@zuz/api/app';
import { generateSigningKey } from '@zuz/api/auth/tokens';
import { putMarker } from '@zuz/api/ops/workflow-marker';
import { createRegistry } from '@zuz/api/registry';
import { createTestDatabase } from '@zuz/api/test-db';
import type { MendDeps } from '@zuz/api/wallet/closure-mend';
import { uuidv7 } from '@zuz/domain';
import { buildJobs, loadCatalogueConfig, pgRunLog } from '../jobs.ts';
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
    expect(await job.run()).toEqual({ ranAt: NOW.toISOString(), marked: 0, sessionsEnded: 0, staffEnded: 0, audited: 0, grantsEnded: 0, revoked: 0, erased: 0, errors: 0 });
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

describe('TST-WAL-005, TST-INS-020: the job the worker builds ends the sessions and the staff membership of a closed account (T-2121)', () => {
  it('finishes a closure that stopped after its commit, once', async () => {
    const db = await createTestDatabase();
    try {
      const later = new Date(NOW.getTime() + 6 * 60_000);
      const { registry } = createRegistry('sim');
      const app = createApp({ db, registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => later });
      const s = app.services;
      const partyId = uuidv7(NOW);
      await s.identity.createUser({ partyId, phone: '+12125550900', status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
      const session = await s.tokens.issue({ partyId, deviceId: 'iphone-1' });
      const institutionId = uuidv7(NOW);
      await db.query(`insert into org.institution (id, name, market) values ($1, 'Example School', 'US')`, [institutionId]);
      await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [partyId, institutionId]);
      await s.identity.setUserStatus(partyId, 'closed');
      await putMarker(db, { kind: 'account_closed', subjectId: partyId, value: NOW.toISOString() });

      const job = buildJobs({ app, db, registry, market: 'US', clock: () => later, runs: pgRunLog(db), catalogue: loadCatalogueConfig() }).find((j) => j.name === 'closure-mend')!;
      expect(await job.run()).toMatchObject({ sessionsEnded: 1, staffEnded: 1, errors: 0 });
      expect((await db.query('select active from org.staff where party_id = $1', [partyId])).rows).toEqual([{ active: false }]);
      await expect(s.tokens.verifyAccess(session.accessToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      expect(await job.run()).toMatchObject({ sessionsEnded: 0, staffEnded: 0, errors: 0 });
    } finally {
      await db.close();
    }
  }, 60_000);
});
