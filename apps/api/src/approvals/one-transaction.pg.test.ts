// T-1894 (REQ-ADM-001, REQ-ADM-003, REQ-INS-008) on real Postgres, two connections as `club_app`: the second approval of a money
// setting and its effect are one transaction. Each race holds side A inside its transaction after a marked statement, sees side B's
// own backend blocked by it (T-1433 `waitForLockWait`), then releases A. PGlite is one connection and cannot show any of it. Runs only
// when TEST_PG_URL (owner) and TEST_PG_URL_APP (club_app) name a migrated Postgres (CI's `postgres` job).
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { approvalSubject as ruleSubject, parseRule, PriceRules } from '../addons/price-rules.ts';
import { AuditService } from '../audit/service.ts';
import { approvalSubject as versionSubject, parseVersion, PlanCatalogue } from '../billing/plan-catalogue.ts';
import { PlanService } from '../billing/plans.ts';
import type { Database, SqlClient } from '../db.ts';
import { RateService } from '../fx/rates.ts';
import { InstitutionCredit } from '../institutions/credit.ts';
import { KybGate } from '../institutions/kyb-gate.ts';
import { InstitutionKyb } from '../institutions/kyb.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { decideKyb } from '../test-institution.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { ApprovalService, type Approver } from './service.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const NOW = new Date('2026-12-10T09:00:00Z');
const later = (ms: number): Date => new Date(NOW.getTime() + ms);
/** The statement in `decide` that takes the request's row. */
const REQUEST_ROW = 'where r.id = $1 for update';

const person = (role: string): Approver & { subject: string } => ({ partyId: uuidv7(NOW), role, subject: `auth0|t1894-${uuidv7(NOW)}` });

function services(db: Database) {
  const approvals = new ApprovalService(db);
  const audit = new AuditService(db);
  return {
    approvals,
    rates: new RateService(db, approvals, audit),
    credit: new InstitutionCredit(db, approvals, audit, new KybGate(new InstitutionKyb(db, approvals, audit))),
    rules: new PriceRules(db, approvals, audit),
    plans: new PlanCatalogue(db, new PlanService(db), approvals, audit),
  };
}
type Services = ReturnType<typeof services>;

run('T-1894 an approval and its effect on two real connections', () => {
  let owner: PgDatabase;
  let app: PgDatabase;
  const providers: string[] = [];

  beforeAll(() => void ((owner = createPgDatabase(url!, { max: 2 })), (app = createPgDatabase(appUrl!, { max: 8 }))));
  afterAll(async () => {
    await owner.query(`update ops.fx_rate set status = 'superseded', superseded_at = now() where pair = 'USD/ILS' and status = 'active'`);
    await owner.query('update addons.price_rule set active = false where provider = any($1::text[])', [providers]);
    await app.close();
    await owner.close();
  });

  const count = async (from: string, params: unknown[]): Promise<number> => (await owner.query<{ n: number }>(`select count(*)::int as n from ${from}`, params)).rows[0]!.n;

  /** The pool, each transaction tagged with the side's name; with a marker, it is held after that statement until released. */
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
    return { s: services(db), entered, release };
  }

  /** A holds after `marker`; B is seen blocked by it in a statement containing `like`; then A goes on. Both outcomes, settled. */
  async function race<A, B>(marker: string, like: string, first: (s: Services) => Promise<A>, second: (s: Services) => Promise<B>): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
    const names = roundNames('t1894', 'a', 'b');
    const a = side(names.a, marker);
    const b = side(names.b);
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

  /** One request of each kind, ready for its second approval: how to approve it, and how many effects and audit rows it has. */
  interface Ready {
    request: string;
    role: string;
    approve: (s: Services, by: Approver) => Promise<unknown>;
    effects: () => Promise<number>;
    audits: () => Promise<number>;
  }
  const kinds: Record<'credit_limit' | 'fx_rate' | 'price_rule' | 'plan_version', () => Promise<Ready>> = {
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

  it.each(['credit_limit', 'fx_rate', 'price_rule', 'plan_version'] as const)('two approvers at once on one %s request: one decision completes it, with one effect and one audit row', async (kind) => {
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
});
