// T-2183 (REQ-ADM-005, TST-ADM-005) on real Postgres, two connections as `club_app`: a decision that names the version of a case is taken only while
// the case still has it, under the row lock, against a second decision with the same version and against a job that adds facts to the case while
// the decision is on its way. PGlite is one connection and cannot show it.
// Runs only when TEST_PG_URL (owner) and TEST_PG_URL_APP (club_app) name a migrated Postgres 16 (CI's postgres job); elsewhere it is skipped.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { AuditService } from '../audit/service.ts';
import type { Database } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { LOAD_PAID_TWICE_CASE, upsertPaymentCase } from '../wallet/load-cases.ts';
import { OpsCases } from './cases.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const NOW = new Date('2026-12-07T10:00:00Z');
/** A test here makes one session wait for another, so the suite sets its own limit: a slow runner does not fail it. */
const TEST_MS = 40_000;
const FIRST = { subject: 't2183-ops-a', partyId: uuidv7(NOW), role: 'ops' };
const SECOND = { subject: 't2183-finance-b', partyId: uuidv7(NOW), role: 'finance' };

/** `hold` waits until `release`; `held` resolves once it does. */
const gate = () => {
  let release!: () => void;
  let entered!: () => void;
  const open = new Promise<void>((r) => (release = r));
  const held = new Promise<void>((r) => (entered = r));
  return { held, release, hold: () => (entered(), open) };
};

run('TST-ADM-005: the version of a case on real Postgres (T-2183)', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let app: PgDatabase;

  beforeAll(() => {
    owner = createPgDatabase(url!, { max: 2 });
    app = createPgDatabase(appUrl!, { max: 8 });
  });
  afterAll(async () => {
    await app.close();
    await owner.close();
  });

  /** The queue as one side sees it: its transactions carry `name`, and with `hold` each waits there before it commits. */
  const side = (name: string, hold?: () => Promise<void>): OpsCases => {
    const db: Database = {
      query: (t, p) => app.query(t, p),
      transaction: (fn) =>
        app.transaction(async (tx) => {
          await tagTransaction(tx, name);
          const out = await fn(tx);
          await hold?.();
          return out;
        }),
    };
    return new OpsCases(db, new AuditService(db));
  };

  /** Starts `first`, which stops at the gate with its transaction open, starts `second`, proves it waits for the first, then lets both finish. */
  const race = async <A, B>(names: { first: string; second: string }, first: (hold: () => Promise<void>) => Promise<A>, second: () => Promise<B>) => {
    const g = gate();
    const one = first(g.hold);
    one.catch(() => undefined);
    let two: Promise<B> | undefined;
    try {
      await Promise.race([g.held, one]);
      two = second();
      two.catch(() => undefined);
      await waitForLockWait(owner, { like: '%ops.case%', waiter: names.second, holder: names.first });
    } finally {
      g.release();
    }
    return Promise.allSettled([one, two!] as const);
  };

  /** An open paid-twice case with two payments, and its version as a person reads it. */
  const paidTwice = async () => {
    const id = uuidv7();
    const dedupeKey = `t2183:${id}`;
    await upsertPaymentCase(app, { kind: LOAD_PAID_TWICE_CASE, dedupeKey, severity: 'high', now: NOW, payload: { transferId: id }, paymentIds: ['pay_1', 'pay_2'] });
    const caseId = (await owner.query<{ id: string }>('select id from ops.case where dedupe_key = $1', [dedupeKey])).rows[0]!.id;
    return { id: caseId, dedupeKey, version: (await side('t2183-read').get(caseId)).version };
  };
  const row = async (id: string) => (await owner.query<{ status: string; decided_by: string | null; decision_note: string | null }>('select status, decided_by, decision_note from ops.case where id = $1', [id])).rows[0];
  const audits = async (id: string) => (await owner.query<{ action: string }>('select action from audit.entry where subject = $1 order by seq', [id])).rows.map((r) => r.action);

  it('two decisions with one version at once: one stands, the other answers IDEMPOTENCY_CONFLICT', async () => {
    const { id, version } = await paidTwice();
    const names = roundNames('t2183', 'first', 'second');
    const [a, b] = await race(
      names,
      (hold) => side(names.first, hold).decide(id, 'resolved', 'One payment refunded', FIRST, NOW, version),
      () => side(names.second).decide(id, 'dismissed', 'Nothing to refund', SECOND, NOW, version),
    );
    expect(a).toMatchObject({ status: 'fulfilled', value: { status: 'resolved' } });
    expect(b).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await row(id)).toEqual({ status: 'resolved', decided_by: FIRST.subject, decision_note: 'One payment refunded' });
    expect(await audits(id)).toEqual(['case.resolved']);
  });

  it('a job that adds facts between the read and the decision: the version that was read answers IDEMPOTENCY_CONFLICT, the new one is taken', async () => {
    const { id, dedupeKey, version } = await paidTwice();
    const names = roundNames('t2183', 'first', 'second');
    const [job, decided] = await race(
      names,
      (hold) =>
        app.transaction(async (tx) => {
          await tagTransaction(tx, names.first);
          await upsertPaymentCase(tx, { kind: LOAD_PAID_TWICE_CASE, dedupeKey, severity: 'high', now: NOW, payload: {}, paymentIds: ['pay_3'] });
          await hold();
        }),
      () => side(names.second).decide(id, 'resolved', 'One payment refunded', FIRST, NOW, version),
    );
    expect(job.status).toBe('fulfilled');
    expect(decided).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'case_changed' } } });
    expect(await row(id)).toEqual({ status: 'open', decided_by: null, decision_note: null });
    expect(await audits(id)).toEqual([]);

    const after = await side('t2183-read').get(id);
    expect(after.payload['paymentIds']).toEqual(['pay_1', 'pay_2', 'pay_3']);
    expect(after.version).not.toBe(version);
    await expect(side('t2183-after').decide(id, 'resolved', 'Two payments refunded', FIRST, NOW, after.version)).resolves.toMatchObject({ status: 'resolved' });
    expect(await audits(id)).toEqual(['case.resolved']);
  });
});
