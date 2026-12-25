// TST-INS-029 (T-1296, REQ-INS-029): `sweepOrphanLegs` gives a bank leg with no payment row its row and ONE `allowance_late_leg` case, and makes no
// bank call. Over PGlite, the MemberAccountSimulator and the real activities; the orphan is made the way a crashed attempt leaves it: `creditPerDiem`
// ran, `recordPayment` never did. The clock is injected (`creditPerDiem`'s `now` is the transfer's `created_at`; the sweep's `now` is the second
// argument). Money asserts compare bigint.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { MemberAccountError, MemberAccountSimulator, type MoveInput, type MoveResult } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { ApprovalService } from '../../approvals/service.ts';
import { AuditService } from '../../audit/service.ts';
import { StaticFlags } from '../../billing/capabilities.ts';
import { AccountService } from '../../ledger/accounts.ts';
import { PostgresLedger } from '../../ledger/post.ts';
import { linkRef } from '../../ops/external-ref.ts';
import { putMarker } from '../../ops/workflow-marker.ts';
import { createTestDatabase, type TestDatabase } from '../../test-db.ts';
import { decideKyb } from '../../test-institution.ts';
import { TransferService } from '../../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from '../../wallet/member-accounts.ts';
import { creditPerDiem } from '../../wallet/per-diem-credit.ts';
import { perDiemHome } from '../../wallet/per-diem-home.ts';
import { InstitutionCredit } from '../credit.ts';
import { KybGate } from '../kyb-gate.ts';
import { InstitutionKyb } from '../kyb.ts';
import { InstitutionUsBanking } from '../us-banking.ts';
import { ALLOWANCE_ATTEMPT_STALE_MS, LATE_LEG_CASE, lateLegKey, PostgresAllowanceActivities, RAIL_KIND, STARTED_KIND } from './activities.ts';
import { orphanBlockedKey, ORPHAN_LEG, sweepOrphanLedgerLegs, sweepOrphanLegs } from './orphan-legs.ts';
import { resumePendingAllowances, type ResumeDeps } from './resume.ts';
import { transferKey, workflowId } from './workflow.ts';

const NOW = new Date('2026-12-08T08:00:00Z');
const HOUR = 60 * 60_000;
const PROVIDER = 'simulator';
const usd = (minor: bigint) => money(minor, 'USD');
const DATE = '2026-12-10';

class SpySim extends MemberAccountSimulator {
  calls = 0;
  down = false;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.calls += 1;
    if (this.down) throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'Simulated outage');
    return super.move(input, key);
  }
  override async moveStatus(ref: string) {
    this.calls += 1;
    return super.moveStatus(ref);
  }
}

let db: TestDatabase;
let host: SimulatorHost;
let banking: InstitutionUsBanking;
let acts: PostgresAllowanceActivities;
let transfers: TransferService;
let sim: SpySim;
let deps: ResumeDeps;
let n = 0;
let ledger: PostgresLedger;
let accounts: AccountService;

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  const approvals = new ApprovalService(db);
  const audit = new AuditService(db);
  const kyb = new KybGate(new InstitutionKyb(db, approvals, audit));
  const bank = host.simulators['institution-banking'];
  const platform = await bank.createEntity({ holder: 'platform', institutionId: uuidv7(NOW), legalName: 'holder_platform_subaccounts Israel Global Pay, LLC', ein: '98-7654321', idempotencyKey: 'platform-setup-0001' });
  bank.decide(platform.entityRef);
  banking = new InstitutionUsBanking({ db, flags: new StaticFlags(undefined, { 'institutions.usBanking': true }), audit, kyb, registry: host.registry, platformEntityRef: () => platform.entityRef });
  ledger = new PostgresLedger(db);
  accounts = new AccountService(db, ledger);
  transfers = new TransferService(db);
  sim = new SpySim();
  const flags = { isOn: async (k: string) => k === 'wallet.perDiem', keys: () => ['wallet.perDiem'] } as unknown as StaticFlags;
  const homeOf = perDiemHome({ banking, kyb, provider: PROVIDER });
  acts = new PostgresAllowanceActivities(db, ledger, accounts, approvals, transfers, new InstitutionCredit(db, approvals, audit, kyb), () => NOW, { flags, port: sim, provider: PROVIDER, kyb, homeOf });
  deps = { db, flags, transfers, port: sim, provider: PROVIDER, homeOf, payments: acts };
}, 60_000);
afterAll(async () => db.close());
// A pass reads every pending row in the database, so a test starts with none left over from another one.
beforeEach(async () => {
  await db.query(`update org.allowance_payment set status = 'failed', error = 'residue' where status = 'pending'`);
  await db.query(`update org.allowance_run set status = 'failed' where status = 'running'`);
});

interface School {
  id: string;
  scheduleId: string;
  home: string;
  wf: string;
}
interface Student {
  party: string;
  enrolment: string;
}

async function school(funds = 100_000n): Promise<School> {
  n += 1;
  const id = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
  await decideKyb(db, id);
  await banking.link(id, uuidv7(NOW), { holder: 'institution', usEntity: { legalName: `ent_ok Friends ${n}`, ein: '12-3456789' } }, `own-link-${n}-0001`, '198.51.100.4', NOW);
  const ref = (await banking.account(id))!.ref!;
  await banking.onProviderApplication(ref, host.simulators['institution-banking'].decide(ref), NOW);
  const home = `h:${ref}`;
  sim.fundHome(home, usd(funds));
  const scheduleId = uuidv7();
  await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', 2500, 'USD', 'weekly', '[]', $3)`, [scheduleId, id, uuidv7()]);
  return { id, scheduleId, home, wf: workflowId(scheduleId, DATE) };
}

async function student(s: School): Promise<Student> {
  n += 1;
  const party = uuidv7(NOW);
  const enrolment = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, s.id, party]);
  const opened = await sim.openAccount({ subjectId: enrolment, homeRef: s.home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415557${String(1000 + n)}` } }, `open-${enrolment}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
  return { party, enrolment };
}

const bal = async (st: Student) => {
  const ref = (await db.query<{ external_id: string }>('select external_id from ops.external_ref where entity_type = $1 and entity_id = $2', [PERDIEM_ACCOUNT_REF, st.enrolment])).rows[0]!.external_id;
  return (await sim.account(ref)).balance.minor;
};

const keyOf = (s: School, st: Student) => transferKey(s.wf, st.party);
const row = async (s: School, st: Student) => (await db.query<{ status: string; error: string | null; attempts: number }>('select status, error, attempts from org.allowance_payment where workflow_id = $1 and member_party_id = $2', [s.wf, st.party])).rows[0];
const runRow = async (s: School) => (await db.query<{ status: string; failures: number }>('select status, failures from org.allowance_run where workflow_id = $1', [s.wf])).rows[0]!;
const events = async (s: School) => (await db.query(`select 1 from ops.outbox where type = 'allowance.run.completed' and payload->>'workflowId' = $1`, [s.wf])).rowCount;
const cases = async (s: School) => (await db.query<{ dedupe_key: string; severity: string; payload: Record<string, unknown> }>(`select dedupe_key, severity, payload from ops.case where kind = $1 and payload->>'workflowId' = $2`, [LATE_LEG_CASE, s.wf])).rows;
const blockedCases = async (key: string) => (await db.query<{ kind: string; severity: string; payload: Record<string, unknown> }>('select kind, severity, payload from ops.case where dedupe_key = $1', [orphanBlockedKey(key)])).rows;
const sweep = (now = NOW, limit = 50) => sweepOrphanLegs({ db }, now, limit);
const AGO = (ms: number) => new Date(NOW.getTime() - ms);

// A sweep reads every orphan in the database, so a test starts with none left over from another one.
beforeEach(async () => {
  await db.query(`update ops.transfer set created_at = 'infinity' where kind = 'allowance'`);
});

/** The run as a crashed attempt left it: its attempts started (markers 0..attempts-1), the per-diem rail chosen, the status as given. */
async function seedRun(s: School, status: 'running' | 'completed' | 'failed', attempts = 1, rail = 'per_diem'): Promise<void> {
  await db.query(
    `insert into org.allowance_run (workflow_id, schedule_id, run_date, status, member_count, total_minor, currency, failures, started_at) values ($1, $2, $3, $4, 1, 2500, 'USD', 0, $5)`,
    [s.wf, s.scheduleId, DATE, status, AGO(5 * HOUR)],
  );
  await putMarker(db, { kind: RAIL_KIND, subjectId: s.scheduleId, seq: Math.floor(Date.parse(`${DATE}T00:00:00Z`) / 86_400_000), value: rail });
  for (let i = 0; i < attempts; i += 1) await putMarker(db, { kind: STARTED_KIND(DATE), subjectId: s.scheduleId, seq: i, value: String(AGO(5 * HOUR).getTime()) });
}

/** The leg the crashed attempt created and sent; no row is written. */
async function orphan(s: School, st: Student, at: Date, how: 'settled' | 'pending' = 'settled') {
  if (how === 'pending') sim.pendingPayment(keyOf(s, st));
  return creditPerDiem(deps, { key: keyOf(s, st), enrolmentId: st.enrolment, amount: usd(2_500n) }, at);
}

/** A leg-shaped transfer under any key, as an old crashed attempt could leave it. */
async function rawLeg(key: string, at: Date, note: string | null = 'pda1:00000000-0000-0000-0000-000000000001:h=0123456789abcdef') {
  await transfers.create({ idempotencyKey: key, kind: 'allowance', toPartyId: uuidv7(NOW), amount: usd(2_500n), ...(note ? { note } : {}) }, at);
}

describe('sweepOrphanLegs (TST-INS-029)', () => {
  it('a settled leg 2 hours old with no row, under a completed run: ONE paid row, the run stays completed, no event, ONE case; a second sweep does nothing', async () => {
    const s = await school();
    const a = await student(s);
    await seedRun(s, 'completed');
    expect((await orphan(s, a, AGO(2 * HOUR))).status).toBe('settled');
    expect(await row(s, a)).toBeUndefined();
    const calls = sim.calls;
    expect(await sweep()).toEqual({ recorded: 1, blocked: 0 });
    expect(await row(s, a)).toEqual({ status: 'paid', error: ORPHAN_LEG, attempts: 0 });
    expect(await runRow(s)).toMatchObject({ status: 'completed', failures: 0 });
    expect(await events(s)).toBe(0);
    const c = await cases(s);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ dedupe_key: lateLegKey(s.wf, 0), severity: 'high', payload: { workflowId: s.wf, attempt: 0, transferKey: keyOf(s, a), status: 'paid' } });
    expect(Object.keys(c[0]!.payload).sort()).toEqual(['attempt', 'status', 'transferKey', 'workflowId']);
    expect(await bal(a)).toBe(2_500n);
    expect(await sweep()).toEqual({ recorded: 0, blocked: 0 });
    expect(await cases(s)).toHaveLength(1);
    expect(sim.calls).toBe(calls);
  });

  it('the same leg 30 minutes old is untouched; both sides of the stale age: exactly the age is untouched, one millisecond more is recorded', async () => {
    const s = await school();
    const a = await student(s);
    await seedRun(s, 'completed');
    await orphan(s, a, AGO(30 * 60_000));
    expect(await sweep()).toEqual({ recorded: 0, blocked: 0 });
    expect(await row(s, a)).toBeUndefined();
    expect(await cases(s)).toHaveLength(0);
    const born = AGO(30 * 60_000);
    expect(await sweep(new Date(born.getTime() + ALLOWANCE_ATTEMPT_STALE_MS))).toEqual({ recorded: 0, blocked: 0 });
    expect(await row(s, a)).toBeUndefined();
    expect(await sweep(new Date(born.getTime() + ALLOWANCE_ATTEMPT_STALE_MS + 1))).toEqual({ recorded: 1, blocked: 0 });
    expect((await row(s, a))?.status).toBe('paid');
  });

  it('a submitted leg gets a PENDING row (never failed), and the resume pass then settles it', async () => {
    const s = await school();
    const a = await student(s);
    await seedRun(s, 'completed');
    expect((await orphan(s, a, AGO(2 * HOUR), 'pending')).status).toBe('pending');
    const calls = sim.calls;
    expect(await sweep()).toEqual({ recorded: 1, blocked: 0 });
    expect(sim.calls).toBe(calls);
    expect(await row(s, a)).toEqual({ status: 'pending', error: ORPHAN_LEG, attempts: 0 });
    expect((await cases(s))[0]?.payload).toMatchObject({ status: 'pending' });
    expect(await resumePendingAllowances(deps, NOW)).toMatchObject({ paid: 1 });
    expect((await row(s, a))?.status).toBe('paid');
    expect(await runRow(s)).toMatchObject({ status: 'completed' });
    expect(await bal(a)).toBe(2_500n);
  });

  it('a failed leg gets a failed row with its code', async () => {
    const s = await school();
    const a = await student(s);
    await seedRun(s, 'failed');
    await orphan(s, a, AGO(2 * HOUR));
    await db.query(`update ops.transfer set state = 'failed', failure_code = 'INSUFFICIENT_FUNDS' where idempotency_key = $1`, [keyOf(s, a)]);
    expect(await sweep()).toEqual({ recorded: 1, blocked: 0 });
    expect(await row(s, a)).toEqual({ status: 'failed', error: 'INSUFFICIENT_FUNDS', attempts: 0 });
    expect((await cases(s))[0]?.payload).toMatchObject({ status: 'failed' });
  });

  it('a leg that already has a row, and a ledger-rail transfer (no pda1 note), are untouched', async () => {
    const s = await school();
    const a = await student(s);
    const b = await student(s);
    await seedRun(s, 'completed');
    await orphan(s, a, AGO(2 * HOUR));
    await db.query(`insert into org.allowance_payment (workflow_id, member_party_id, transfer_key, status, attempts) values ($1, $2, $3, 'paid', 1)`, [s.wf, a.party, keyOf(s, a)]);
    await rawLeg(keyOf(s, b), AGO(2 * HOUR), null);
    expect(await sweep()).toEqual({ recorded: 0, blocked: 0 });
    expect(await row(s, a)).toMatchObject({ status: 'paid', error: null, attempts: 1 });
    expect(await row(s, b)).toBeUndefined();
    expect(await cases(s)).toHaveLength(0);
    expect(await blockedCases(keyOf(s, b))).toHaveLength(0);
  });

  it('an unparseable key, and a key whose run does not exist: the case, no row, no port call; each is opened once and then skipped', async () => {
    const calls = sim.calls;
    const bad = `allowance:not-a-run:${uuidv7(NOW)}`;
    const ghost = `allowance:${uuidv7(NOW)}:2026-12-11:${uuidv7(NOW)}`;
    await rawLeg(bad, AGO(3 * HOUR));
    await rawLeg(ghost, AGO(2 * HOUR));
    expect(await sweep()).toEqual({ recorded: 0, blocked: 2 });
    for (const [key, reason] of [[bad, 'unparseable_key'], [ghost, 'run_not_found']] as const) {
      const c = await blockedCases(key);
      expect(c).toEqual([{ kind: LATE_LEG_CASE, severity: 'high', payload: { transferKey: key, reason } }]);
      expect((await db.query('select 1 from org.allowance_payment where transfer_key = $1', [key])).rowCount).toBe(0);
    }
    expect(await sweep()).toEqual({ recorded: 0, blocked: 0 });
    expect(await blockedCases(bad)).toHaveLength(1);
    expect(sim.calls).toBe(calls);
  });

  it('ROTATION: an unhandleable leg at the front of the queue never blocks the legs behind it, even with limit 1', async () => {
    const s = await school();
    const [a, b] = [await student(s), await student(s)];
    await seedRun(s, 'completed');
    const bad = `allowance:not-a-run:${uuidv7(NOW)}`;
    await rawLeg(bad, AGO(4 * HOUR));
    await orphan(s, a, AGO(3 * HOUR));
    await orphan(s, b, AGO(2 * HOUR));
    expect(await sweep(NOW, 1)).toEqual({ recorded: 0, blocked: 1 });
    expect(await sweep(NOW, 1)).toEqual({ recorded: 1, blocked: 0 });
    expect(await sweep(NOW, 1)).toEqual({ recorded: 1, blocked: 0 });
    expect(await sweep(NOW, 1)).toEqual({ recorded: 0, blocked: 0 });
    expect((await row(s, a))?.status).toBe('paid');
    expect((await row(s, b))?.status).toBe('paid');
    expect(await blockedCases(bad)).toHaveLength(1);
    // The two real legs share ONE late-leg case (same workflow and attempt).
    expect(await cases(s)).toHaveLength(1);
  });

  it('limit is honoured, oldest first', async () => {
    const s = await school();
    const [a, b, c] = [await student(s), await student(s), await student(s)];
    await seedRun(s, 'completed');
    await orphan(s, c, AGO(2 * HOUR));
    await orphan(s, a, AGO(4 * HOUR));
    await orphan(s, b, AGO(3 * HOUR));
    expect(await sweep(NOW, 2)).toEqual({ recorded: 2, blocked: 0 });
    expect((await row(s, a))?.status).toBe('paid');
    expect((await row(s, b))?.status).toBe('paid');
    expect(await row(s, c)).toBeUndefined();
    expect(await sweep(NOW, 2)).toEqual({ recorded: 1, blocked: 0 });
    expect((await row(s, c))?.status).toBe('paid');
  });

  it('the case names the LATEST attempt, and a still-running run is not changed (the accepted extra case)', async () => {
    const s = await school();
    const a = await student(s);
    await seedRun(s, 'running', 2);
    await orphan(s, a, AGO(2 * HOUR));
    expect(await sweep()).toEqual({ recorded: 1, blocked: 0 });
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    expect(await events(s)).toBe(0);
    const c = await cases(s);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ dedupe_key: lateLegKey(s.wf, 1), payload: { attempt: 1 } });
  });

  it('a row that appears between the read and the run lock is not overwritten and opens no case', async () => {
    const s = await school();
    const a = await student(s);
    await seedRun(s, 'completed');
    await orphan(s, a, AGO(2 * HOUR));
    // The live attempt's `recordPayment` wins the lock first: the sweep's own read still lists the leg, its re-check finds the row.
    let first = true;
    const racing = {
      db: Object.assign(Object.create(db) as TestDatabase, {
        transaction: async <T,>(fn: Parameters<TestDatabase['transaction']>[0]) => {
          if (first) {
            first = false;
            await db.query(`insert into org.allowance_payment (workflow_id, member_party_id, transfer_key, status, attempts) values ($1, $2, $3, 'paid', 1)`, [s.wf, a.party, keyOf(s, a)]);
          }
          return db.transaction(fn) as Promise<T>;
        },
      }),
    };
    expect(await sweepOrphanLegs(racing, NOW)).toEqual({ recorded: 0, blocked: 0 });
    expect(await row(s, a)).toMatchObject({ status: 'paid', error: null, attempts: 1 });
    expect(await cases(s)).toHaveLength(0);
  });
  it('a transient error never strands a leg: the first pass throws and opens one case, the next pass records the leg', async () => {
    const s = await school();
    const a = await student(s);
    await seedRun(s, 'completed');
    await orphan(s, a, AGO(2 * HOUR));
    let first = true;
    const flaky = {
      db: Object.assign(Object.create(db) as TestDatabase, {
        transaction: async <T,>(fn: Parameters<TestDatabase['transaction']>[0]) => {
          if (first) {
            first = false;
            throw new Error('connection reset');
          }
          return db.transaction(fn) as Promise<T>;
        },
      }),
    };
    await expect(sweepOrphanLegs(flaky, NOW)).rejects.toThrow('connection reset');
    expect(await row(s, a)).toBeUndefined();
    expect(await blockedCases(keyOf(s, a))).toEqual([{ kind: LATE_LEG_CASE, severity: 'high', payload: { transferKey: keyOf(s, a), reason: 'error' } }]);
    expect(await sweepOrphanLegs(flaky, NOW)).toEqual({ recorded: 1, blocked: 0 });
    expect((await row(s, a))?.status).toBe('paid');
    expect(await blockedCases(keyOf(s, a))).toHaveLength(1);
  });

  it('a structurally blocked leg is skipped while its case is open and looked at again once a person closes it; the reopen clears the decision and keeps it under payload.reopened', async () => {
    const bad = `allowance:not-a-run:${uuidv7(NOW)}`;
    await rawLeg(bad, AGO(2 * HOUR));
    expect(await sweep()).toEqual({ recorded: 0, blocked: 1 });
    expect(await sweep()).toEqual({ recorded: 0, blocked: 0 });
    await db.query(`update ops.case set status = 'resolved', resolved_at = $2, resolved_by = $3, resolution = 'checked by hand', assigned_to = 'staff-1', assigned_at = $2 where dedupe_key = $1`, [orphanBlockedKey(bad), AGO(HOUR), uuidv7(NOW)]);
    expect(await sweep()).toEqual({ recorded: 0, blocked: 1 });
    const c = (await db.query<{ status: string; resolved_at: string | null; resolved_by: string | null; resolution: string | null; assigned_to: string | null; assigned_at: string | null; payload: { reason: string; reopened: { was: string; resolution: string } } }>('select status, resolved_at, resolved_by, resolution, assigned_to, assigned_at, payload from ops.case where dedupe_key = $1', [orphanBlockedKey(bad)])).rows[0]!;
    expect(c).toMatchObject({ status: 'open', resolved_at: null, resolved_by: null, resolution: null, assigned_to: null, assigned_at: null, payload: { reason: 'unparseable_key', reopened: { was: 'resolved', resolution: 'checked by hand' } } });
    expect(await sweep()).toEqual({ recorded: 0, blocked: 0 });
  });

  it('an investigating case keeps its leg skipped and the row is not touched', async () => {
    const bad = `allowance:not-a-run:${uuidv7(NOW)}`;
    await rawLeg(bad, AGO(2 * HOUR));
    expect(await sweep()).toEqual({ recorded: 0, blocked: 1 });
    await db.query(`update ops.case set status = 'investigating', assigned_to = 'staff-1', assigned_at = $2 where dedupe_key = $1`, [orphanBlockedKey(bad), NOW]);
    const before = (await db.query('select * from ops.case where dedupe_key = $1', [orphanBlockedKey(bad)])).rows;
    expect(await sweep()).toEqual({ recorded: 0, blocked: 0 });
    expect((await db.query('select * from ops.case where dedupe_key = $1', [orphanBlockedKey(bad)])).rows).toEqual(before);
  });

  it('a leg under a run on the ledger rail gets no row: blocked with rail_conflict', async () => {
    const s = await school();
    const a = await student(s);
    await seedRun(s, 'completed', 1, 'ledger');
    await orphan(s, a, AGO(2 * HOUR));
    expect(await sweep()).toEqual({ recorded: 0, blocked: 1 });
    expect(await row(s, a)).toBeUndefined();
    expect(await cases(s)).toHaveLength(0);
    expect(await blockedCases(keyOf(s, a))).toEqual([{ kind: LATE_LEG_CASE, severity: 'high', payload: { transferKey: keyOf(s, a), reason: 'rail_conflict' } }]);
    expect(await sweep()).toEqual({ recorded: 0, blocked: 0 });
  });
});

describe('an open ledger transfer with no payment row, under a run that ended (T-2176, TST-INS-003, TST-LED-001)', () => {
  const ledgerSweep = (now = NOW, limit = 50) => sweepOrphanLedgerLegs({ db }, now, limit);
  const state = async (key: string) => (await transfers.byKey(key))?.state;
  /** A ledger transfer of the run that stopped before its journal, or after it when `journal`. */
  async function leg(s: School, st: Student, at: Date, o: { submit?: boolean; journal?: boolean } = {}) {
    const t = await transfers.create({ idempotencyKey: keyOf(s, st), kind: 'allowance', toPartyId: st.party, amount: usd(2_500n) }, at);
    if (o.submit ?? true) await transfers.apply(t.id, 'submit', at);
    if (!o.journal) return undefined;
    await accounts.provisionMember(st.party);
    const [master, wallet] = [await accounts.institutionAccount(s.id, 'USD'), await accounts.memberAccount(st.party, 'wallet', 'USD')];
    return ledger.post({ idempotencyKey: `${keyOf(s, st)}:settle`, kind: 'allowance', transferId: t.id, effectiveAt: at, postings: [{ accountId: master, currency: 'USD', amountMinor: 2_500n }, { accountId: wallet, currency: 'USD', amountMinor: -2_500n }] });
  }
  const journals = async () => (await db.query<{ n: number }>('select count(*)::int as n from ledger.journal')).rows[0]!.n;

  it('with a journal it is settled and recorded paid, with none it ends failed unsent; one case, and a second sweep does nothing', async () => {
    const s = await school();
    const [a, b, c] = [await student(s), await student(s), await student(s)];
    await seedRun(s, 'failed', 1, 'ledger');
    const j = await leg(s, a, AGO(2 * HOUR), { journal: true });
    await leg(s, b, AGO(2 * HOUR));
    await leg(s, c, AGO(2 * HOUR), { submit: false });
    const before = await journals();
    expect(await ledgerSweep()).toEqual({ recorded: 3 });
    expect([await state(keyOf(s, a)), await state(keyOf(s, b)), await state(keyOf(s, c))]).toEqual(['settled', 'failed', 'failed']);
    expect(await row(s, a)).toMatchObject({ status: 'paid', error: null });
    expect(await row(s, b)).toMatchObject({ status: 'failed', error: 'run_stopped' });
    expect(await row(s, c)).toMatchObject({ status: 'failed', error: 'run_stopped' });
    expect((await db.query<{ journal_id: string }>('select journal_id from org.allowance_payment where transfer_key = $1', [keyOf(s, a)])).rows[0]!.journal_id).toBe(j!.id);
    expect(await journals()).toBe(before);
    expect(await cases(s)).toHaveLength(1);
    expect(await events(s)).toBe(0);
    expect(await ledgerSweep()).toEqual({ recorded: 0 });
    expect(await cases(s)).toHaveLength(1);
  });

  it('left alone: a young one, one under a running run, one with a row, a per-diem run and a per-diem leg', async () => {
    const [young, running, rowed, perDiem] = [await school(), await school(), await school(), await school()];
    const [a, b, c, d] = [await student(young), await student(running), await student(rowed), await student(perDiem)];
    await seedRun(young, 'failed', 1, 'ledger');
    await seedRun(running, 'running', 1, 'ledger');
    await seedRun(rowed, 'failed', 1, 'ledger');
    await seedRun(perDiem, 'failed');
    await leg(young, a, AGO(ALLOWANCE_ATTEMPT_STALE_MS));
    await leg(running, b, AGO(2 * HOUR));
    await leg(rowed, c, AGO(2 * HOUR));
    await db.query(`insert into org.allowance_payment (workflow_id, member_party_id, transfer_key, status, attempts, error) values ($1, $2, $3, 'failed', 1, 'x')`, [rowed.wf, c.party, keyOf(rowed, c)]);
    await leg(perDiem, d, AGO(2 * HOUR));
    const noted = await student(young);
    await rawLeg(keyOf(young, noted), AGO(2 * HOUR));
    expect(await ledgerSweep()).toEqual({ recorded: 0 });
    for (const key of [keyOf(young, a), keyOf(running, b), keyOf(rowed, c), keyOf(perDiem, d)]) expect(await state(key)).toBe('submitted');
    expect(await state(keyOf(young, noted))).toBe('created');
  });

  it('oldest first within the limit; an older one under a running run takes no place in it', async () => {
    const [s, live] = [await school(), await school()];
    const [a, b, c] = [await student(s), await student(s), await student(live)];
    await seedRun(s, 'completed', 1, 'ledger');
    await seedRun(live, 'running', 1, 'ledger');
    await leg(live, c, AGO(4 * HOUR));
    await leg(s, a, AGO(2 * HOUR));
    await leg(s, b, AGO(3 * HOUR));
    expect(await ledgerSweep(NOW, 1)).toEqual({ recorded: 1 });
    expect([await state(keyOf(s, a)), await state(keyOf(s, b))]).toEqual(['submitted', 'failed']);
  });

  it('a run that started again between the read and the lock keeps its transfer; a failed one never stops the others', async () => {
    const [s, t] = [await school(), await school()];
    const [a, b] = [await student(s), await student(t)];
    await seedRun(s, 'failed', 1, 'ledger');
    await seedRun(t, 'failed', 1, 'ledger');
    await leg(s, a, AGO(3 * HOUR));
    await leg(t, b, AGO(2 * HOUR));
    let calls = 0;
    const racing = {
      db: Object.assign(Object.create(db) as TestDatabase, {
        transaction: async <T,>(fn: Parameters<TestDatabase['transaction']>[0]) => {
          calls += 1;
          if (calls === 1) throw new Error('connection reset');
          await db.query(`update org.allowance_run set status = 'running' where workflow_id = $1`, [t.wf]);
          return db.transaction(fn) as Promise<T>;
        },
      }),
    };
    await expect(sweepOrphanLedgerLegs(racing, NOW)).rejects.toThrow('connection reset');
    expect(calls).toBe(2);
    expect([await state(keyOf(s, a)), await state(keyOf(t, b))]).toEqual(['submitted', 'submitted']);
  });
});
