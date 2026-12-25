// T-2102 on real Postgres (REQ-INS-012): the approval of a payout account record and the recording of a newer one, on two connections as
// `club_app`, take turns. PGlite is one connection and cannot overlap them. One side is parked inside its transaction until the other is seen
// waiting for it (bounded, never slept for); then both run on. T-2125: the same way, the loss of the recorder's role against the approval. Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and
// TEST_PG_URL_APP (`club_app`: the service under test) both name a migrated Postgres 16. Every party and key is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { ApprovalService, type Approver } from '../approvals/service.ts';
import { roleStanding } from '../approvals/standing.ts';
import { AuditService } from '../audit/service.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { InstitutionKyb } from './kyb.ts';
import { PayoutAccounts } from './payout-account.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-01T09:00:00Z');
const OWN = 'IL620108000000099999999';
const OTHER = 'IL070108000000012345678';

/** Parks right after the first statement that matches, inside its transaction, until `release`. */
function park(statement: RegExp) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let enter!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  let parked = false;
  const after = async (sql: string): Promise<void> => {
    if (parked || !statement.test(sql)) return;
    parked = true;
    enter();
    await gate;
  };
  return { entered, release, after };
}
/** The pool as one process sees it: every statement and transaction carries its name, and a lock that is not granted in time is an error. */
const side = (base: Database, name: string, after: (sql: string) => Promise<void> = async () => undefined): Database => {
  const transaction = <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
          const r = await raw.query<R>(t, p);
          await after(t);
          return r;
        },
      });
    });
  return { transaction, query: (t, p) => transaction((tx) => tx.query(t, p)) };
};

run('the approval of a payout account and a newer record take turns on real Postgres', { timeout: 60_000 }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  const actor = (): Approver => ({ partyId: uuidv7(), role: 'compliance' });
  const accounts = (db: Database) => new PayoutAccounts(db, new AuditService(db), roleStanding);

  /** An active compliance member with a real staff account: the recorder of a record. */
  async function member(): Promise<Approver> {
    const by = actor();
    await owner.query(`insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at) values ($1, 'T-2125', $2, $2, 'active', 'invite', $3, $3)`, [by.partyId, randomBytes(32), NOW]);
    await owner.query(`insert into identity.staff_role (id, staff_id, role, granted_at) values ($1, $2, 'compliance', $3)`, [uuidv7(), by.partyId, NOW]);
    return by;
  }

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
  }, 60_000);
  afterAll(async () => { await owner.close(); await appDb.close(); });

  /** An institution on the register, with one account record that waits for its second approval. */
  async function start() {
    const inst = uuidv7();
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
    await new InstitutionKyb(owner, new ApprovalService(owner), new AuditService(owner)).recordCheck(inst, { kind: 'identifier', result: 'clear', provider: 'simulator', evidenceRef: 'sim-registry', detail: { identifier: '580123456', registeredName: 'Yeshivat Example' } }, undefined, NOW);
    const by = await member();
    const record = (db: Database, iban: string) => accounts(db).record(inst, { iban, holderName: 'Yeshivat Example', evidenceRef: 'kyb-file/bank-letter.pdf' }, `t2102-${uuidv7()}`, by, NOW);
    const first = await record(appDb, OWN);
    const approvals = async () => (await owner.query<{ account_id: string }>('select p.account_id from org.payout_account_approval p join org.payout_account a on a.id = p.account_id where a.institution_id = $1', [inst])).rows.map((r) => r.account_id);
    return { inst, by, first, record, approvals };
  }

  it('a newer record that is being written is waited for, and the replaced record is not approved', async () => {
    const { first, record, approvals } = await start();
    const n = roundNames('t2102', 'record', 'approve');
    const gate = park(/^insert into org\.payout_account /);
    const newer = record(side(appDb, n.record, gate.after), OTHER);
    await gate.entered;
    const approve = accounts(side(appDb, n.approve)).approve(first.id, actor(), NOW).then((a) => a.status, (e: unknown) => (e as { code?: string }).code);
    try {
      await waitForLockWait(owner, { like: 'select 1 from org.institution%for update%', waiter: n.approve, holder: n.record });
    } finally {
      gate.release();
    }
    expect((await newer).status).toBe('pending');
    expect(await approve).toBe('IDEMPOTENCY_CONFLICT');
    expect(await approvals()).toEqual([]);
  });

  it('two approvals at once both answer the approved account, with one approval written', async () => {
    const { inst, first, approvals } = await start();
    const n = roundNames('t2102', 'one', 'two');
    const gate = park(/^select id from org\.payout_account where/);
    const one = accounts(side(appDb, n.one, gate.after)).approve(first.id, actor(), NOW);
    await gate.entered;
    const two = accounts(side(appDb, n.two)).approve(first.id, actor(), NOW).then((a) => a.status, (e: unknown) => (e as { code?: string }).code);
    try {
      await waitForLockWait(owner, { like: 'select 1 from org.institution%for update%', waiter: n.two, holder: n.one });
    } finally {
      gate.release();
    }
    expect([(await one).status, await two]).toEqual(['active', 'active']);
    expect(await approvals()).toEqual([first.id]);
    expect((await new AuditService(owner).list(inst, 20)).filter((e) => e.action === 'institution.payout_account.approve')).toHaveLength(1);
  });

  it('a record that arrives during an approval waits until the approval is committed', async () => {
    const { inst, first, record, approvals } = await start();
    const n = roundNames('t2102', 'record', 'approve');
    const gate = park(/^select id from org\.payout_account where/);
    const approve = accounts(side(appDb, n.approve, gate.after)).approve(first.id, actor(), NOW);
    await gate.entered;
    const newer = record(side(appDb, n.record), OTHER);
    try {
      await waitForLockWait(owner, { like: 'insert into org.payout_account %', waiter: n.record, holder: n.approve });
    } finally {
      gate.release();
    }
    await approve;
    const next = await newer;
    expect(await approvals()).toEqual([first.id]);
    expect((await accounts(appDb).list(inst)).map((a) => [a.id, a.status])).toEqual([[next.id, 'pending'], [first.id, 'superseded']]);
  });

  const LOSSES = {
    'the role is revoked': 'update identity.staff_role set revoked_at = $2 where staff_id = $1 and revoked_at is null',
    'the account is suspended': `update identity.staff_account set status = 'suspended', status_changed_at = $2 where id = $1`,
  };
  const outcome = (p: Promise<{ status: string }>) => p.then((a) => a.status, (e: unknown) => (e as { extra?: { reason?: string } }).extra?.reason ?? String(e));

  it.each(Object.entries(LOSSES))('while %s, the approval waits for it, then is refused (T-2125)', async (_, loss) => {
    const { by, first, approvals } = await start();
    const n = roundNames('t2125', 'lose', 'approve');
    const gate = park(/^update identity\.staff_/);
    const lost = side(appDb, n.lose, gate.after).query(loss, [by.partyId, NOW]);
    await gate.entered;
    const approve = outcome(accounts(side(appDb, n.approve)).approve(first.id, actor(), NOW));
    try {
      await waitForLockWait(owner, { like: '%join identity.staff_role%for share%', waiter: n.approve, holder: n.lose });
    } finally {
      gate.release();
    }
    await lost;
    expect(await approve).toBe('recorder_not_in_compliance');
    expect(await approvals()).toEqual([]);
  });

  it.each(Object.entries(LOSSES))('while an approval is being written, %s only after it is committed (T-2125)', async (_, loss) => {
    const { by, first, approvals } = await start();
    const n = roundNames('t2125', 'lose', 'approve');
    // Held at the write, after the read: the lock on the role must still be this transaction's.
    const gate = park(/^insert into org\.payout_account_approval/);
    const approve = outcome(accounts(side(appDb, n.approve, gate.after)).approve(first.id, actor(), NOW));
    await Promise.race([gate.entered, approve]);
    const lost = side(appDb, n.lose).query(loss, [by.partyId, NOW]);
    try {
      await waitForLockWait(owner, { like: 'update identity.staff%', waiter: n.lose, holder: n.approve });
    } finally {
      gate.release();
    }
    expect(await approve).toBe('active');
    await lost;
    expect(await approvals()).toEqual([first.id]);
  });
});
