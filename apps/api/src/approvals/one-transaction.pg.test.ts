// T-1894, T-1990 (REQ-ADM-001, REQ-ADM-002, REQ-ADM-003, REQ-INS-008) on real Postgres, two connections as `club_app`: the second
// approval of a money setting, a flag or a KYB decision and its effect are one transaction, and so is each proposal. Each race holds side A inside its transaction after a marked statement, sees side B's
// own backend blocked by it (T-1433 `waitForLockWait`), then releases A. PGlite is one connection and cannot show any of it. Runs only
// when TEST_PG_URL (owner) and TEST_PG_URL_APP (club_app) name a migrated Postgres (CI's `postgres` job).
// T-2124: the same way, the loss of an approver's role against the last approval.
// T-2178: the same way, a proposer's withdrawal against the second approval.
// T-2295: the same way, the withdrawal of a gate's sign-off against the approval of the flip it was signed for.
import { randomBytes, randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gatesFor, Secret, uuidv7 } from '@zuz/domain';
import { KybSimulator } from '@zuz/ports';
import { approvalSubject as ruleSubject, parseRule, PriceRules } from '../addons/price-rules.ts';
import { InstitutionAdmin, removeStaffRow } from '../admin/institutions.ts';
import { StaffRepository } from '../admin/staff-repository.ts';
import { TeamService } from '../admin/team.ts';
import { AuditService } from '../audit/service.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { approvalSubject as versionSubject, parseVersion, PlanCatalogue } from '../billing/plan-catalogue.ts';
import { PlanService } from '../billing/plans.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { InstitutionTeam } from '../institutions/team.ts';
import type { Database, SqlClient } from '../db.ts';
import { FlagService } from '../flags/service.ts';
import { RateService } from '../fx/rates.ts';
import { InstitutionCredit } from '../institutions/credit.ts';
import { KYB_CHECKS_FLAG, KybChecks } from '../institutions/kyb-checks.ts';
import { KybGate } from '../institutions/kyb-gate.ts';
import { InstitutionKyb } from '../institutions/kyb.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { decideKyb } from '../test-institution.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { ApprovalService, type ApprovalKind, type Approver } from './service.ts';
import { roleStanding } from './standing.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const NOW = new Date('2026-12-10T09:00:00Z');
const later = (ms: number): Date => new Date(NOW.getTime() + ms);
/** The statement in `decide` that takes the request's row. */
const REQUEST_ROW = 'where r.id = $1 for update';
/** The statements that take an institution's credit lock and a flag's lock (the audit chain's lock is written differently). */
const CREDIT_LOCK = "hashtextextended('institution-credit:";
const FLAG_LOCK = "hashtextextended('flag-state:";
/** A flag no other suite on this database reads. */
const FLAG = 'esim.holafly';

const person = (role: string): Approver & { subject: string } => ({ partyId: uuidv7(NOW), role, subject: `auth0|t1894-${uuidv7(NOW)}` });

/** The checklist of a flip (T-2295) is information in `test`; the races about it state `prod`. */
function services(db: Database, appEnv = 'test') {
  const approvals = new ApprovalService(db);
  const audit = new AuditService(db);
  const kyb = new InstitutionKyb(db, approvals, audit);
  return {
    approvals,
    flags: new FlagService(db, approvals, audit, appEnv),
    kyb,
    checks: new KybChecks({ db, kyb, flags: new StaticFlags(undefined, { [KYB_CHECKS_FLAG]: true }), port: () => new KybSimulator(), provider: () => 'simulator' }),
    rates: new RateService(db, approvals, audit),
    credit: new InstitutionCredit(db, approvals, audit, new KybGate(kyb)),
    rules: new PriceRules(db, approvals, audit),
    plans: new PlanCatalogue(db, new PlanService(db), approvals, audit),
  };
}
type Services = ReturnType<typeof services>;

run('T-1894 an approval and its effect on two real connections', () => {
  let owner: PgDatabase;
  let app: PgDatabase;
  const providers: string[] = [];
  /** The flag back at its registry default (off), with no row. */
  const resetFlag = () => owner.query('delete from ops.flag_state where key = $1', [FLAG]);

  beforeAll(() => void ((owner = createPgDatabase(url!, { max: 2 })), (app = createPgDatabase(appUrl!, { max: 8 }))));
  afterAll(async () => {
    await owner.query(`update ops.fx_rate set status = 'superseded', superseded_at = now() where pair = 'USD/ILS' and status = 'active'`);
    await resetFlag();
    await owner.query('update addons.price_rule set active = false where provider = any($1::text[])', [providers]);
    await app.close();
    await owner.close();
  });

  const count = async (from: string, params: unknown[]): Promise<number> => (await owner.query<{ n: number }>(`select count(*)::int as n from ${from}`, params)).rows[0]!.n;

  /** The pool, each transaction tagged with the side's name; with a marker, it is held after that statement until released. */
  function side(name: string, marker?: string, appEnv?: string) {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    const gate = new Promise<void>((r) => (release = r));
    const db: Database = {
      query: (t, p) => app.query(t, p),
      transaction: (fn) =>
        app.transaction(async (raw) => {
          await tagTransaction(raw, name);
          const tx: SqlClient = {
            query: async (t, p) => {
              const r = await raw.query(t, p);
              if (marker && t.includes(marker)) {
                enter();
                await gate;
              }
              return r as never;
            },
          };
          return fn(tx);
        }),
    };
    return { s: services(db, appEnv), entered, release };
  }

  /** A holds after `marker`; B is seen blocked by it in a statement containing `like`; then A goes on. Both outcomes, settled. */
  async function race<A, B>(marker: string, like: string, first: (s: Services) => Promise<A>, second: (s: Services) => Promise<B>, appEnv?: string): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
    const names = roundNames('t1894', 'a', 'b');
    const a = side(names.a, marker, appEnv);
    const b = side(names.b, undefined, appEnv);
    const settle = <T,>(p: Promise<T>): Promise<PromiseSettledResult<T>> => p.then((value) => ({ status: 'fulfilled' as const, value }), (reason: unknown) => ({ status: 'rejected' as const, reason }));
    const pa = settle(first(a.s));
    let pb: Promise<PromiseSettledResult<B>> | undefined;
    try {
      await Promise.race([a.entered, pa]);
      pb = settle(second(b.s));
      await waitForLockWait(owner, { like: `%${like}%`, waiter: names.b, holder: names.a });
    } finally {
      a.release();
    }
    return Promise.all([pa, pb]);
  }

  async function freshPortRate(): Promise<void> {
    await owner.query(`update ops.fx_rate set status = 'superseded', superseded_at = now() where pair = 'USD/ILS' and status = 'active'`);
    // Twice: the active row is then never the pair's first row.
    await services(app).rates.publishFromPort('USD/ILS', 3_700_000n, NOW);
    await services(app).rates.publishFromPort('USD/ILS', 3_710_000n, NOW);
  }
  const proposeRate = async (): Promise<string> => (await services(app).rates.propose('USD/ILS', 3_800_000n, person('finance'), 'T-1894 fixing', NOW)).rate.id;
  const activeRates = async () => (await owner.query<{ id: string; source: string }>(`select id, source from ops.fx_rate where pair = 'USD/ILS' and status = 'active'`)).rows;
  const rateAudits = (ids: string[]) => count(`audit.entry where action = 'fx_rate.activate' and payload->>'rateId' = any($1::text[])`, [ids]);

  async function institution(): Promise<string> {
    const id = uuidv7();
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'T-1894 institution', 'IL')`, [id]);
    await decideKyb(owner, id);
    return id;
  }
  const proposeLimit = async (inst: string, minor: string): Promise<string> =>
    (await services(app).credit.propose({ idempotencyKey: `t1894-${uuidv7()}`, institutionId: inst, limit: { minor, currency: 'ILS' }, reason: 'T-1894 line' }, person('admin'), NOW)).id;

  /** A flag request names its day: each run starts from a day of its own, so it meets no request of an earlier run on the same database. */
  let day = Date.now() + randomInt(1, 36_500) * 86_400_000;
  const now = (days = 0): Date => new Date(day + days * 86_400_000);
  const proposeFlag = async (value: boolean, days = 0): Promise<string> => (await services(app).flags.propose(FLAG, value, person('admin'), 'T-1990', now(days))).id;
  /** A second open request for the change `first` asks for, as a proposal on another day leaves one: its subject, and its proposer's approval. */
  const secondRequest = async (first: string, days: number): Promise<string> => {
    const { approvals } = services(app);
    const { subject, payload } = (await approvals.get(first))!;
    const by = person('admin');
    const { id } = await approvals.request({ kind: 'flag_flip', subject: `${subject.slice(0, -10)}${now(days).toISOString().slice(0, 10)}`, scope: 'platform', requestedBy: by, payload }, now(days));
    await approvals.decide(id, by, 'approve', now(days), { expectedKind: 'flag_flip' });
    return id;
  };
  const flagAudits = (requests: string[]) => count(`audit.entry where action = 'flag.flip' and payload->>'approvalId' = any($1::text[])`, [requests]);
  const flagRow = async () => (await owner.query<{ value: boolean; approval_id: string }>('select value, approval_id from ops.flag_state where key = $1', [FLAG])).rows;

  /** An institution whose record supports an approval. */
  async function cleared(): Promise<string> {
    const inst = uuidv7();
    const party = uuidv7();
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'T-1990 institution', 'IL')`, [inst]);
    await owner.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'active', $4)`, [party, randomBytes(32), randomBytes(16), NOW]);
    await owner.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, 'T2', 'IL', 'simulator', 'approved', $3, $3::timestamptz + interval '1 day', $3)`, [`kyc-${party}`, party, NOW]);
    const { kyb } = services(app);
    const chair = (await kyb.addPerson(inst, { fullName: 'Rav Chair', roles: ['control'], partyId: party }, `t1940-${party}`, person('compliance'), NOW)).id;
    for (const kind of ['registry', 'identifier', 'exempt_status', 'sanctions', 'pep'] as const) await kyb.recordCheck(inst, { kind, result: 'clear', provider: 'simulator' }, undefined, NOW);
    for (const kind of ['sanctions', 'pep'] as const) await kyb.recordCheck(inst, { kind, personId: chair, result: 'clear', provider: 'simulator' }, undefined, NOW);
    return inst;
  }
  const requestStatus = async (id: string) => (await services(app).approvals.get(id))!;

  /** One request of each kind, ready for its second approval: how to approve it, and how many effects and audit rows it has. */
  interface Ready {
    request: string;
    role: string;
    approve: (s: Services, by: Approver) => Promise<unknown>;
    effects: () => Promise<number>;
    audits: () => Promise<number>;
  }
  const kinds: Record<'credit_limit' | 'fx_rate' | 'price_rule' | 'plan_version' | 'flag_flip' | 'kyb_decision', () => Promise<Ready>> = {
    flag_flip: async () => {
      await resetFlag();
      const request = await proposeFlag(true);
      return {
        request,
        role: 'admin',
        approve: (s: Services, by: Approver) => s.flags.approve(request, by, now()),
        effects: () => count('ops.flag_state where approval_id = $1 and value', [request]),
        audits: () => flagAudits([request]),
      };
    },
    kyb_decision: async () => {
      const inst = await cleared();
      const request = (await services(app).kyb.decide(inst, { status: 'approved', risk: 'high' }, `t1940-${uuidv7()}`, person('compliance'), NOW)).approval!.id;
      return {
        request,
        role: 'compliance',
        approve: (s: Services, by: Approver) => s.kyb.approveDecision(request, by, NOW),
        effects: () => count('org.kyb_decision where institution_id = $1', [inst]),
        audits: () => count(`audit.entry where action = 'institution.kyb.decide' and subject = $1`, [inst]),
      };
    },
    credit_limit: async () => {
      const inst = await institution();
      const request = await proposeLimit(inst, '500000');
      return {
        request,
        role: 'admin',
        approve: (s: Services, by: Approver) => s.credit.approve(request, by, NOW),
        effects: () => count('ops.institution_credit_limit where institution_id = $1', [inst]),
        audits: () => count(`audit.entry where action = 'institution.credit.set' and subject = $1`, [inst]),
      };
    },
    fx_rate: async () => {
      await freshPortRate();
      const id = await proposeRate();
      return {
        request: (await services(app).rates.get(id))!.approvalId!,
        role: 'finance',
        approve: (s: Services, by: Approver) => s.rates.approve(id, by, NOW),
        effects: () => count(`ops.fx_rate where id = $1 and status = 'active'`, [id]),
        audits: () => rateAudits([id]),
      };
    },
    price_rule: async () => {
      const provider = `t1894-${randomBytes(4).toString('hex')}`;
      providers.push(provider);
      const input = parseRule({ kind: 'esim', provider, marginBps: 2500, floor: { minor: '0', currency: 'USD' }, reason: 'T-1894 margin' });
      const id = (await services(app).rules.propose(input, person('finance'), NOW)).rule.id;
      return {
        request: (await services(app).approvals.find('price_rule', ruleSubject(id)))!.id,
        role: 'finance',
        approve: (s: Services, by: Approver) => s.rules.approve(id, by, NOW),
        effects: () => count('addons.price_rule where id = $1 and active', [id]),
        audits: () => count(`audit.entry where action = 'price_rule.activate' and payload->>'ruleId' = $1`, [id]),
      };
    },
    plan_version: async () => {
      const planCode = `club-t1894-${randomBytes(4).toString('hex')}`;
      const input = parseVersion({ planCode, name: 'T-1894', market: 'IL', price: { minor: '18000', currency: 'ILS' }, termMonths: 10, reason: 'T-1894 price' }, NOW);
      const version = (await services(app).plans.propose(input, person('finance'), NOW)).version.version;
      return {
        request: (await services(app).approvals.find('plan_version', versionSubject(planCode, version)))!.id,
        role: 'finance',
        approve: (s: Services, by: Approver) => s.plans.approve(planCode, version, by, NOW),
        effects: () => count(`billing.plan_version where plan_code = $1 and state = 'active'`, [planCode]),
        audits: () => count(`audit.entry where action = 'plan_version.activate' and subject = $1`, [`${planCode}:${version}`]),
      };
    },
  };

  it.each(['credit_limit', 'fx_rate', 'price_rule', 'plan_version', 'flag_flip', 'kyb_decision'] as const)('two approvers at once on one %s request: one decision completes it, with one effect and one audit row', async (kind) => {
    const k = await kinds[kind]();
    const [a, b] = await race(REQUEST_ROW, REQUEST_ROW, (s) => k.approve(s, person(k.role)), (s) => k.approve(s, person(k.role)));
    expect(a.status).toBe('fulfilled');
    expect(b).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await count(`ops.approval_decision where request_id = $1 and decision = 'approve'`, [k.request])).toBe(2);
    expect([await k.effects(), await k.audits()]).toEqual([1, 1]);
  }, 20_000);

  it('two manual rates approved at once: both are applied one after the other, one stays in force, each has its audit row', async () => {
    await freshPortRate();
    const [first, second] = [await proposeRate(), await proposeRate()];
    const out = await race("set status = 'active'", 'ops.fx_rate', (s) => s.rates.approve(first, person('finance'), NOW), (s) => s.rates.approve(second, person('finance'), later(1000)));
    expect(out.map((o) => o.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await activeRates()).toEqual([{ id: second, source: 'manual' }]);
    expect(await rateAudits([first, second])).toBe(2);
  }, 20_000);

  it('the feed publishing while a manual rate is being approved waits for it and leaves the manual rate in force', async () => {
    await freshPortRate();
    const id = await proposeRate();
    const [a, b] = await race("set status = 'active'", 'ops.fx_rate', (s) => s.rates.approve(id, person('finance'), NOW), (s) => s.rates.publishFromPort('USD/ILS', 3_720_000n, later(1000)));
    expect(a.status).toBe('fulfilled');
    expect(b).toEqual({ status: 'fulfilled', value: undefined });
    expect(await activeRates()).toEqual([{ id, source: 'manual' }]);
  }, 20_000);

  it('a manual rate approved while the feed is publishing waits for it and then supersedes the published rate', async () => {
    await freshPortRate();
    const id = await proposeRate();
    const [a, b] = await race('insert into ops.fx_rate', 'ops.fx_rate', (s) => s.rates.publishFromPort('USD/ILS', 3_720_000n, NOW), (s) => s.rates.approve(id, person('finance'), later(1000)));
    expect([a.status, b.status]).toEqual(['fulfilled', 'fulfilled']);
    expect(await activeRates()).toEqual([{ id, source: 'manual' }]);
    expect(await rateAudits([id])).toBe(1);
  }, 20_000);

  it.each(['withdrawal', 'approval'] as const)('a proposer\'s withdrawal and the second approval of a manual rate at once, the %s first: the other is refused, with one effect and one audit row (T-2178)', async (what) => {
    await freshPortRate();
    const proposer = person('finance');
    const id = (await services(app).rates.propose('USD/ILS', 3_800_000n, proposer, 'T-2178 fixing', NOW)).rate.id;
    const withdraw = (s: Services) => s.rates.reject(id, proposer, 'T-2178 typed wrong', NOW);
    const approve = (s: Services) => s.rates.approve(id, person('finance'), NOW);
    const [first, second] = what === 'withdrawal' ? ([withdraw, approve] as const) : ([approve, withdraw] as const);
    const [a, b] = await race<unknown, unknown>(REQUEST_ROW, REQUEST_ROW, first, second);
    expect(a.status).toBe('fulfilled');
    expect(b).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    const rate = (await services(app).rates.get(id))!;
    const withdrawn = what === 'withdrawal';
    expect([rate.status, (await requestStatus(rate.approvalId!)).status]).toEqual(withdrawn ? ['rejected', 'rejected'] : ['active', 'approved']);
    expect(await count('ops.approval_decision where request_id = $1', [rate.approvalId!])).toBe(withdrawn ? 1 : 2);
    expect([await rateAudits([id]), await count(`audit.entry where action = 'fx_rate.withdraw' and payload->>'rateId' = $1`, [id])]).toEqual(withdrawn ? [0, 1] : [1, 0]);
  }, 20_000);

  it('two credit limits of one institution approved at once: the later one is in force, and each audit row names the limit before it', async () => {
    const inst = await institution();
    const [first, second] = [await proposeLimit(inst, '500000'), await proposeLimit(inst, '700000')];
    // The one applied second carries the earlier clock reading.
    const out = await race('insert into ops.institution_credit_limit', 'pg_advisory_xact_lock', (s) => s.credit.approve(first, person('admin'), later(60_000)), (s) => s.credit.approve(second, person('admin'), NOW));
    expect(out.map((o) => o.status)).toEqual(['fulfilled', 'fulfilled']);
    expect((await services(app).credit.limit(inst, 'ILS')).minor).toBe(700_000n);
    const audit = await owner.query<{ from: string; to: string }>(`select payload->>'fromMinor' as "from", payload->>'toMinor' as "to" from audit.entry where action = 'institution.credit.set' and subject = $1 order by seq`, [inst]);
    expect(audit.rows).toEqual([{ from: '0', to: '500000' }, { from: '500000', to: '700000' }]);
  }, 20_000);

  describe('a sign-off withdrawn while the flip it was signed for is approved, in production (T-2295)', () => {
    const ready = async () => {
      await resetFlag();
      day += 30 * 86_400_000;
      const signer = person('admin');
      await owner.query(`insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at) values ($1, 'Ada', '\\x00', $2, 'active', 'founding', $3, $3)`, [signer.partyId, randomBytes(16), NOW]);
      const gate = (id: string, outcome: string) => (s: Services) => s.flags.signGate(FLAG, { gate: id, outcome, note: 'CI run 4711' }, signer, `t2295-${uuidv7()}`, NOW);
      for (const g of gatesFor(FLAG)) await gate(g.id, 'met')(services(app));
      const request = (await services(app, 'prod').flags.propose(FLAG, true, person('admin'), 'T-2295', now())).id;
      return { request, withdraw: gate('security', 'withdrawn'), approve: (s: Services) => s.flags.approve(request, person('admin'), now()) };
    };

    it('the withdrawal first: the approval waits for it, is refused with that gate, and the request stays open', async () => {
      const { request, withdraw, approve } = await ready();
      const [a, b] = await race<unknown, unknown>('insert into ops.flag_gate_signoff', FLAG_LOCK, withdraw, approve, 'prod');
      expect(a.status).toBe('fulfilled');
      expect(b).toMatchObject({ status: 'rejected', reason: { code: 'VALIDATION_FAILED', extra: { missingGates: ['security'] } } });
      expect(await flagRow()).toEqual([]);
      expect(await requestStatus(request)).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });
      expect(await flagAudits([request])).toBe(0);
    }, 20_000);

    it('the approval first: the withdrawal waits for it, the flag is on, and the withdrawal is of the next checklist', async () => {
      const { request, withdraw, approve } = await ready();
      const [a, b] = await race<unknown, unknown>(FLAG_LOCK, FLAG_LOCK, approve, withdraw, 'prod');
      expect([a.status, b.status]).toEqual(['fulfilled', 'fulfilled']);
      expect(await flagRow()).toEqual([{ value: true, approval_id: request }]);
      expect((await services(app).flags.signoffs()).get(FLAG)?.map((s) => [s.gate, s.outcome])).toEqual([['security', 'withdrawn']]);
    }, 20_000);
  });

  describe('T-1990', () => {
    it.each(['at its registry default', 'changed before'] as const)('two requests for one flag at once, the flag %s: the second waits, finds the flag changed, and stays undecided', async (from) => {
      await resetFlag();
      day += 30 * 86_400_000;
      if (from === 'changed before') await services(app).flags.approve(await proposeFlag(true), person('admin'), now());
      const to = from !== 'changed before';
      const first = await proposeFlag(to, 1);
      const second = await secondRequest(first, 2);
      expect(second).not.toBe(first);
      const [a, b] = await race('insert into ops.flag_state', FLAG_LOCK, (s) => s.flags.approve(first, person('admin'), now(3)), (s) => s.flags.approve(second, person('admin'), now(3)));
      expect(a.status).toBe('fulfilled');
      expect(b).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
      expect(await flagRow()).toEqual([{ value: to, approval_id: first }]);
      expect(await requestStatus(second)).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });
      expect(await flagAudits([first, second])).toBe(1);
    }, 20_000);

    /** Every way a decision closes credit: one person's two, and the lapse of an approval past its review date. */
    const closing = {
      'a rejection': (s: Services, inst: string) => s.kyb.decide(inst, { status: 'rejected', reasons: ['Closed'] }, `t1940-${uuidv7()}`, person('compliance'), NOW),
      'an approval with limits': (s: Services, inst: string) => s.kyb.decide(inst, { status: 'approved_with_limits', risk: 'low' }, `t1940-${uuidv7()}`, person('compliance'), NOW),
      'the lapse of an overdue approval': (s: Services) => s.kyb.refreshOverdue(NOW),
    };
    it.each(Object.keys(closing) as (keyof typeof closing)[])('%s first, then the approval of a credit limit: the approval waits, is refused, and stays undecided', async (what) => {
      const inst = await cleared();
      await owner.query(`insert into org.kyb_decision (id, institution_id, status, risk, reasons, decided_by, decided_at) values ($1, $2, 'approved', 'low', '{}', $3, '2020-01-01T00:00:00Z')`, [uuidv7(), inst, uuidv7()]);
      const request = await proposeLimit(inst, '500000');
      const [a, b] = await race<unknown, unknown>('insert into org.kyb_decision', CREDIT_LOCK, (s) => closing[what](s, inst), (s) => s.credit.approve(request, person('admin'), NOW));
      expect(a.status).toBe('fulfilled');
      expect(b).toMatchObject({ status: 'rejected', reason: { code: 'FEATURE_OFF' } });
      expect(await count('ops.institution_credit_limit where institution_id = $1', [inst])).toBe(0);
      expect(await requestStatus(request)).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });
    }, 20_000);

    it('the approval of a credit limit first, then a KYB rejection: the rejection waits and is applied after the limit', async () => {
      const inst = await institution();
      const request = await proposeLimit(inst, '500000');
      const [a, b] = await race('insert into ops.institution_credit_limit', CREDIT_LOCK, (s) => s.credit.approve(request, person('admin'), NOW), (s) => s.kyb.decide(inst, { status: 'rejected', reasons: ['Closed'] }, `t1940-${uuidv7()}`, person('compliance'), NOW));
      expect([a.status, b.status]).toEqual(['fulfilled', 'fulfilled']);
      expect(await count('ops.institution_credit_limit where institution_id = $1', [inst])).toBe(1);
      const trail = await owner.query<{ action: string }>(`select action from audit.entry where subject = $1 and action in ('institution.credit.set', 'institution.kyb.decide') order by seq`, [inst]);
      expect(trail.rows.map((r) => r.action)).toEqual(['institution.credit.set', 'institution.kyb.decide']);
      expect((await services(app).kyb.current(inst)).status).toBe('rejected');
    }, 20_000);

    const kybTrail = async (inst: string) => (await owner.query<{ from: string; to: string }>(`select payload->>'from' as "from", payload->>'to' as "to" from audit.entry where subject = $1 and action = 'institution.kyb.decide' order by seq`, [inst])).rows;
    const proposeHigh = async (inst: string) => (await services(app).kyb.decide(inst, { status: 'approved', risk: 'high' }, `t2115-${uuidv7()}`, person('compliance'), NOW)).approval!.id;
    const reject = (inst: string) => (s: Services) => s.kyb.decide(inst, { status: 'rejected', reasons: ['Closed'] }, `t2115-${uuidv7()}`, person('compliance'), NOW);

    it('a rejection first, then the second review of a high-risk approval (T-2115): the review waits, is refused, and the rejection stands', async () => {
      const inst = await cleared();
      const request = await proposeHigh(inst);
      const [a, b] = await race<unknown, unknown>('insert into org.kyb_decision', CREDIT_LOCK, reject(inst), (s) => s.kyb.approveDecision(request, person('compliance'), NOW));
      expect(a.status).toBe('fulfilled');
      expect(b).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
      expect(await kybTrail(inst)).toEqual([{ from: 'needs_more_info', to: 'rejected' }]);
      expect(await requestStatus(request)).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });
      expect((await services(app).kyb.current(inst)).status).toBe('rejected');
    }, 20_000);

    it('the second review of a high-risk approval first, then a rejection (T-2115): the rejection waits and stands last', async () => {
      const inst = await cleared();
      const request = await proposeHigh(inst);
      const [a, b] = await race<unknown, unknown>('insert into org.kyb_decision', CREDIT_LOCK, (s) => s.kyb.approveDecision(request, person('compliance'), NOW), reject(inst));
      expect([a.status, b.status]).toEqual(['fulfilled', 'fulfilled']);
      expect(await kybTrail(inst)).toEqual([{ from: 'needs_more_info', to: 'approved' }, { from: 'approved', to: 'rejected' }]);
      expect((await services(app).kyb.current(inst)).status).toBe('rejected');
    }, 20_000);

    it('two provider runs of one institution at once (T-2115): the second waits, has not screened the first one\'s name, and is refused', async () => {
      const inst = await cleared();
      const runAs = (legalName: string) => (s: Services) => s.checks.run(inst, { identifier: '580123456', legalName }, uuidv7(), NOW);
      const [a, b] = await race<unknown, unknown>('insert into org.kyb_check', CREDIT_LOCK, runAs('Sanctioned Name Example'), runAs('Plain Name Example'));
      expect(a.status).toBe('fulfilled');
      expect(b).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
      expect(await count(`org.kyb_check where institution_id = $1 and kind = 'identifier' and detail->>'legalName' = 'Plain Name Example'`, [inst])).toBe(0);
      expect(await services(app).kyb.openSanctionsMatches(inst)).toHaveLength(1);
    }, 20_000);

    it('one proposal sent twice at once: the second waits, answers the same request and writes nothing', async () => {
      const inst = await institution();
      const [by, key] = [person('admin'), `t1940-${uuidv7()}`];
      const propose = (s: Services) => s.credit.propose({ idempotencyKey: key, institutionId: inst, limit: { minor: '500000', currency: 'ILS' }, reason: 'T-1990 line' }, by, NOW);
      const [a, b] = await race('insert into ops.approval_request', 'insert into ops.approval_request', propose, propose);
      if (a.status !== 'fulfilled' || b.status !== 'fulfilled') throw new Error('both answer the request');
      expect(b.value).toMatchObject({ id: a.value.id, status: 'awaiting_second_approval', approvals: 1 });
      expect(await count('ops.approval_decision where request_id = $1', [a.value.id])).toBe(1);
      expect(await count(`audit.entry where action = 'institution.credit.propose' and subject = $1`, [inst])).toBe(1);
    }, 20_000);

    it('two manual rates proposed at once are numbered one after the other', async () => {
      await freshPortRate();
      const propose = (s: Services) => s.rates.propose('USD/ILS', 3_800_000n, person('finance'), 'T-1990 fixing', NOW);
      const [a, b] = await race('insert into ops.fx_rate', 'ops.fx_rate', propose, propose);
      if (a.status !== 'fulfilled' || b.status !== 'fulfilled') throw new Error('both are proposed');
      expect(b.value.rate.version).toBe(a.value.rate.version + 1);
    }, 20_000);

    it.each(['a new plan', 'a plan with a version'] as const)('two versions of %s proposed at once are numbered one after the other', async (which) => {
      const planCode = `club-t1940-${randomBytes(4).toString('hex')}`;
      const propose = (s: Services) => s.plans.propose(parseVersion({ planCode, name: 'T-1990', market: 'IL', price: { minor: '18000', currency: 'ILS' }, termMonths: 10, reason: 'T-1990 price' }, NOW), person('finance'), NOW);
      const start = which === 'a new plan' ? 0 : (await propose(services(app))).version.version;
      const out = await race('insert into billing.plan_version', 'billing.plan', propose, propose);
      expect(out.map((o) => (o.status === 'fulfilled' ? o.value.version.version : o.reason))).toEqual([start + 1, start + 2]);
    }, 20_000);
  });
});

/** The statement that takes the share lock on the role rows. */
const ROLE_ROWS = 'for share';

run('T-2124 the loss of a role and the last approval, on two real connections', () => {
  let owner: PgDatabase;
  let app: PgDatabase;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

  beforeAll(() => void ((owner = createPgDatabase(url!, { max: 2 })), (app = createPgDatabase(appUrl!, { max: 6 }))));
  afterAll(async () => {
    await app.close();
    await owner.close();
  });

  const held = (db: Database) => new ApprovalService(db, roleStanding);

  /** As the other suite's `side`: tagged transactions, held after a marked statement until released. */
  function side(name: string, marker?: string) {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    const gate = new Promise<void>((r) => (release = r));
    const db: Database = {
      query: (t, p) => app.query(t, p),
      transaction: (fn) =>
        app.transaction(async (raw) => {
          await tagTransaction(raw, name);
          return fn({
            query: async (t, p) => {
              const r = await raw.query(t, p);
              if (marker && t.includes(marker)) {
                enter();
                await gate;
              }
              return r as never;
            },
          });
        }),
    };
    return { db, entered, release };
  }

  /** A holds after `marker`; B is seen blocked by it in a statement containing `like`; then A goes on. Both outcomes, settled. */
  async function race<A, B>(marker: string, like: string, first: (db: Database) => Promise<A>, second: (db: Database) => Promise<B>): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
    const names = roundNames('t2124', 'a', 'b');
    const a = side(names.a, marker);
    const b = side(names.b);
    const settle = <T,>(p: Promise<T>): Promise<PromiseSettledResult<T>> => p.then((value) => ({ status: 'fulfilled' as const, value }), (reason: unknown) => ({ status: 'rejected' as const, reason }));
    const pa = settle(first(a.db));
    let pb: Promise<PromiseSettledResult<B>> | undefined;
    try {
      await Promise.race([a.entered, pa]);
      pb = settle(second(b.db));
      await waitForLockWait(owner, { like: `%${like}%`, waiter: names.b, holder: names.a });
    } finally {
      a.release();
    }
    return Promise.all([pa, pb]);
  }

  async function zuz(role: string, partyId: string = uuidv7()): Promise<Approver> {
    await owner.query(`insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at) values ($1, 'T-2124', $2, $2, 'active', 'invite', $3, $3)`, [partyId, randomBytes(32), NOW]);
    await owner.query('insert into identity.staff_role (id, staff_id, role, granted_at) values ($1, $2, $3, $4)', [uuidv7(), partyId, role, NOW]);
    return { partyId, role };
  }
  async function financeAt(institutionId: string): Promise<Approver> {
    const partyId = uuidv7();
    await owner.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [partyId, institutionId]);
    return { partyId, role: 'finance' };
  }

  /** A request with one approval, and the person who gives the last one. */
  async function waiting(kind: ApprovalKind, scope: string, person: () => Promise<Approver>) {
    const [first, last] = [await person(), await person()];
    const approvals = held(app);
    let r = await approvals.request({ kind, subject: `t2124:${uuidv7()}`, scope, requestedBy: first, ...(kind === 'payout' ? { amount: { minor: 800_000n, currency: 'ILS' as const } } : {}) }, NOW);
    if (r.approvals === 0) r = await approvals.decide(r.id, first, 'approve', NOW, { expectedKind: kind });
    expect(r).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });
    return { id: r.id, first, approve: (db: Database) => held(db).decide(r.id, last, 'approve', NOW, { expectedKind: kind }) };
  }
  const status = async (id: string) => (await held(app).get(id))!.status;

  const losses = {
    'its role is revoked': { statement: 'update identity.staff_role', lose: (by: Approver) => (db: Database) => db.transaction((tx) => tx.query('update identity.staff_role set revoked_at = $2 where staff_id = $1 and revoked_at is null', [by.partyId, NOW])) },
    'its account is suspended': { statement: 'update identity.staff_account', lose: (by: Approver) => (db: Database) => db.transaction((tx) => tx.query(`update identity.staff_account set status = 'suspended' where id = $1`, [by.partyId])) },
  };

  describe.each(Object.keys(losses) as (keyof typeof losses)[])('the first approver: %s', (what) => {
    const { statement, lose } = losses[what];
    it('the loss committed first: the last approval waits for it, and the request waits for another approver', async () => {
      const w = await waiting('fx_rate', 'platform', () => zuz('finance'));
      const [a, b] = await race<unknown, unknown>(statement, ROLE_ROWS, lose(w.first), w.approve);
      expect([a.status, b.status]).toEqual(['fulfilled', 'fulfilled']);
      expect(await status(w.id)).toBe('awaiting_second_approval');
    }, 20_000);

    it('the approval first: the loss waits for it, and the request is approved', async () => {
      const w = await waiting('fx_rate', 'platform', () => zuz('finance'));
      const [a, b] = await race<unknown, unknown>(ROLE_ROWS, statement, w.approve, lose(w.first));
      expect([a.status, b.status]).toEqual(['fulfilled', 'fulfilled']);
      expect(await status(w.id)).toBe('approved');
    }, 20_000);
  });

  describe('the removal of an institution\'s staff member', () => {
    const REMOVE = 'update org.staff set active = false';
    async function payout() {
      const inst = uuidv7();
      await owner.query(`insert into org.institution (id, name, market) values ($1, 'T-2124 institution', 'IL')`, [inst]);
      const w = await waiting('payout', inst, () => financeAt(inst));
      const remove = (db: Database) => db.transaction((tx) => removeStaffRow(tx, held(db), inst, w.first.partyId, NOW));
      return { ...w, remove };
    }

    it('the removal first: the last approval waits for it, and the request waits for another approver', async () => {
      const w = await payout();
      const [a, b] = await race<unknown, unknown>(REMOVE, ROLE_ROWS, w.remove, w.approve);
      expect([a.status, b.status]).toEqual(['fulfilled', 'fulfilled']);
      expect(await status(w.id)).toBe('awaiting_second_approval');
    }, 20_000);

    it('the approval first: the removal waits for it, and the request is approved', async () => {
      const w = await payout();
      const [a, b] = await race<unknown, unknown>(ROLE_ROWS, REMOVE, w.approve, w.remove);
      expect([a.status, b.status]).toEqual(['fulfilled', 'fulfilled']);
      expect(await status(w.id)).toBe('approved');
    }, 20_000);
  });

  const team = (db: Database) => new TeamService({ repo: new StaffRepository(db, pii), approvals: held(db), audit: new AuditService(db), clock: { now: () => NOW } });
  const actor = (p: Approver) => ({ subject: p.partyId, partyId: p.partyId });

  // The subject's account id sorts before the proposer's: the order in which a proposal locks the two.
  it.each(['its proposer proposes on its subject again', 'its subject proposes on its proposer'] as const)('a staff change is approved while %s: the proposal waits for the approval, and both finish', async (which) => {
    const [low, mid, high] = [uuidv7(), uuidv7(), uuidv7()].sort() as [string, string, string];
    const [subject, proposer, approver] = [await zuz('admin', low), await zuz('admin', mid), await zuz('admin', high)];
    const first = await team(app).propose(actor(proposer), { kind: 'roles', staffId: subject.partyId, roles: ['admin', 'ops'] });
    const [by, on] = which === 'its proposer proposes on its subject again' ? [proposer, subject] : [subject, proposer];
    const [a, b] = await race<unknown, unknown>(ROLE_ROWS, '', (db) => team(db).approve(first.requestId, actor(approver)), (db) => team(db).propose(actor(by), { kind: 'roles', staffId: on.partyId, roles: ['admin', 'finance'] }));
    expect([a, b].map((o) => (o.status === 'fulfilled' ? o.status : o.reason))).toEqual(['fulfilled', 'fulfilled']);
    expect(await status(first.requestId)).toBe('approved');
  }, 20_000);

  it('two staff grants, each approved by the other\'s person: the second waits, finds its approver\'s role changed, and waits for another', async () => {
    const inst = uuidv7();
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'T-2124 institution', 'IL')`, [inst]);
    const admin = async () => {
      const partyId = uuidv7();
      await owner.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [partyId, inst]);
      return partyId;
    };
    const staffTeam = (db: Database) =>
      new InstitutionTeam({ db, identity: { findUser: async () => undefined, setUserRoles: async () => {} }, approvals: held(db), audit: new AuditService(db), notify: {} as never, webLinks: {} as never });
    const [proposer1, proposer2, person1, person2] = [await admin(), await admin(), await admin(), await admin()];
    const propose = async (by: string, on: string) => (await staffTeam(app).change(inst, by, on, { role: 'finance' }, `t2124-${uuidv7()}`, NOW)).grant!.id;
    const [first, second] = [await propose(proposer1, person1), await propose(proposer2, person2)];
    // Team approvals of one institution take turns at its admin lock (T-2120), ahead of the role rows.
    const [a, b] = await race<unknown, unknown>('insert into ops.approval_decision', 'pg_advisory_xact_lock', (db) => staffTeam(db).approve(inst, person2, first, NOW), (db) => staffTeam(db).approve(inst, person1, second, NOW));
    expect([a, b].map((o) => (o.status === 'fulfilled' ? o.status : o.reason))).toEqual(['fulfilled', 'fulfilled']);
    expect([await status(first), await status(second)]).toEqual(['approved', 'awaiting_second_approval']);
  }, 20_000);

  it('two staff grants approved from the console, each proposed by the other\'s person: both take the role rows in ascending id, and both finish', async () => {
    const inst = uuidv7();
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'T-2124 institution', 'IL')`, [inst]);
    const [low, high] = [uuidv7(), uuidv7()].sort() as [string, string];
    for (const partyId of [low, high]) await owner.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [partyId, inst]);
    const identity = { findUser: async (partyId: string) => ({ partyId, phone: '+972500000000', status: 'active' as const, roles: [] }), setUserRoles: async () => {} } as never;
    const console = (db: Database) => new InstitutionAdmin(db, identity, held(db), new AuditService(db));
    const proposals = new InstitutionTeam({ db: app, identity, approvals: held(app), audit: new AuditService(app), notify: {} as never, webLinks: {} as never });
    const propose = async (by: string, on: string) => (await proposals.change(inst, by, on, { role: 'finance' }, `t2124-${uuidv7()}`, NOW)).grant!.id;
    // Each grant's person is the other's proposer: the first has its person at the lower id, the second at the higher.
    const [first, second] = [await propose(high, low), await propose(low, high)];
    // As grants of the admin role: an approval of a lower one waits at the institution's admin lock (T-2155), ahead of the role rows.
    await owner.query(`update ops.approval_request set payload = jsonb_set(payload, '{role}', '"admin"') where id = any($1::uuid[])`, [[first, second]]);
    const [one, two] = [await zuz('admin'), await zuz('admin')];
    // The first is held after its first `org.staff` row lock, which in ascending id is its person's `for update`.
    const [a, b] = await race('from org.staff where party_id', 'org.staff', (db) => console(db).approve(first, one, NOW), (db) => console(db).approve(second, two, NOW));
    expect([a, b].map((o) => (o.status === 'fulfilled' ? o.value.grant!.status : o.reason))).toEqual(['approved', 'approved']);
    expect([await status(first), await status(second)]).toEqual(['approved', 'approved']);
  }, 20_000);

  it('two staff changes approved at once, one of them on the other\'s approver: they take turns at the floor lock, and both are applied', async () => {
    const [p1, a1, p2, a2, subject] = [await zuz('admin'), await zuz('admin'), await zuz('admin'), await zuz('admin'), await zuz('support')];
    const first = await team(app).propose(actor(p1), { kind: 'roles', staffId: subject.partyId, roles: ['ops'] });
    const second = await team(app).propose(actor(p2), { kind: 'roles', staffId: a1.partyId, roles: ['admin', 'ops'] });
    const [a, b] = await race<unknown, unknown>(ROLE_ROWS, 'pg_advisory_xact_lock', (db) => team(db).approve(first.requestId, actor(a1)), (db) => team(db).approve(second.requestId, actor(a2)));
    expect([a.status, b.status]).toEqual(['fulfilled', 'fulfilled']);
    expect([await status(first.requestId), await status(second.requestId)]).toEqual(['approved', 'approved']);
  }, 20_000);
});
