// T-1911 (TST-ADM-007, REQ-ADM-007) on real Postgres, two connections as `club_app`: two proposals for one member leave one open
// proposal; two approvals change the tier once; a send and a lowering are judged one after the other; a closure and a change take
// turns, so a closed account is never raised. PGlite runs one transaction at a time, so risk-tier-change.test.ts cannot overlap them.
// Each probe holds one side after a lock it took and sees the other side wait for it in `pg_stat_activity`; none sleeps for it.
// Runs only when TEST_PG_URL (owner: seeds, `pg_stat_activity`, the reads) and TEST_PG_URL_APP (`club_app`: every service under test)
// name a migrated Postgres 16; CI's `postgres` job runs it. Every party is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { createApp } from '../app.ts';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { BillingSimulator } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import { EntitlementService } from '../billing/entitlements.ts';
import { MembershipService } from '../billing/memberships.ts';
import { PlanService } from '../billing/plans.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { PG_WAIT_MS, roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { P2pLimitService, type RiskTier } from './limits.ts';
import { RiskTierChange, RISK_TIER_FLAG } from './risk-tier-change.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-09T09:00:00Z');
const ROUND_MS = 20_000;
/** Above two rounds, each with up to 20 s to the barrier, `PG_WAIT_MS` for the wait and 20 s for both sides: a round's own limit ends it first and names the side. */
const TEST_MS = 100_000;

/** The account row taken by a change or a closure. */
const ACCOUNT_LOCK = /identity\.user_account[\s\S]*for update/i;
const LIMIT_LOCK = /member-send-limit/;
const SET_CLOSED = /update identity\.user_account set status = 'closed'/;
const WAITS_ON_ACCOUNT = '%identity.user_account%for update%';

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};
/** `hold()` signals `entered` and waits until `release()`. */
const barrier = () => {
  const entered = deferred();
  const gate = deferred();
  return { entered: entered.p, release: gate.release, hold: async (): Promise<void> => (entered.release(), gate.p) };
};
const within = async <T,>(p: Promise<T>, what: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error(`${what}: no answer in ${ROUND_MS} ms`)), ROUND_MS)))]);
  } finally {
    clearTimeout(timer);
  }
};

interface Held {
  after: RegExp;
  at: ReturnType<typeof barrier>;
}
const holdAfter = (after: RegExp): Held => ({ after, at: barrier() });

/** The pool with a 15 s `lock_timeout` on every transaction, tagged with `name`, and held once after the first statement matching `held`. */
const side = (base: Database, name: string, held?: Held): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]) => {
          const r = await raw.query<R>(t, p);
          if (held?.after.test(t)) await held.at.hold();
          return r;
        },
      });
    }),
});

run('T-1911 risk tier changes on real Postgres (two connections as club_app)', { timeout: TEST_MS }, () => {
  let app: PgDatabase;
  let admin: PgDatabase;
  let host: SimulatorHost;
  let signing: Awaited<ReturnType<typeof generateSigningKey>>;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const flags = new StaticFlags(undefined, { [RISK_TIER_FLAG]: true, 'wallet.enabled': true });
  /** A compliance person with an active staff account, as an approval asks of the proposer. */
  const officer = async () => {
    const partyId = uuidv7();
    await admin.query(`insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at) values ($1, 'Staff', $2, $2, 'active', 'invite', $3, $3)`, [partyId, Buffer.from(partyId), NOW]);
    await admin.query(`insert into identity.staff_role (id, staff_id, role, granted_at, approval_id) values ($1, $2, 'compliance', $3, $4)`, [uuidv7(), partyId, NOW, uuidv7()]);
    return { partyId, role: 'compliance' };
  };

  const limitsOn = (db: Database): P2pLimitService => {
    const plans = new PlanService(db);
    return new P2pLimitService(db, new MembershipService(db, plans, new BillingSimulator()), new EntitlementService(db, plans), plans);
  };
  const tiersOn = (db: Database): RiskTierChange => new RiskTierChange({ db, approvals: new ApprovalService(db), audit: new AuditService(db), limits: limitsOn(db), flags });
  const closureOn = (db: Database) => createApp({ db, registry: host.registry, market: 'US', signingKey: signing, issuer: 'https://api.zuz.example', clock: () => NOW, flags, pii, identity: new PostgresIdentityRepository(db, pii) }).services.closure;
  const send = (db: Database, partyId: string, minor: bigint): Promise<void> => db.transaction((tx) => limitsOn(db).admitPerDiem(tx, partyId, money(minor, 'ILS'), undefined, `t1911-${uuidv7()}`, NOW));

  /** A fresh member with a T2 check and no money, seeded as the owner. */
  async function member(tier?: RiskTier): Promise<string> {
    const partyId = uuidv7();
    await new PostgresIdentityRepository(admin, pii).createUser({ partyId, phone: `+97250${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`, status: 'active', roles: [], createdAt: NOW.toISOString() });
    await admin.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at) values ($1, $2, 'T2', 'IL', 'simulator', 'approved', $3, $3)`, [`k-${uuidv7()}`, partyId, NOW]);
    if (tier) await limitsOn(admin).setTier(partyId, tier, 'system', 'seed', NOW);
    return partyId;
  }
  const openCount = async (partyId: string): Promise<number> => (await admin.query<{ n: number }>(`select count(*)::int as n from ops.approval_request where kind = 'risk_tier_change' and status = 'awaiting_second_approval' and payload->>'partyId' = $1`, [partyId])).rows[0]!.n;
  const actions = async (partyId: string): Promise<string[]> => (await admin.query<{ action: string }>('select action from audit.entry where subject = $1 and action like $2 order by seq', [partyId, 'risk_tier.%'])).rows.map((r) => r.action);
  const tierOf = (partyId: string) => limitsOn(admin).tierOf(partyId);
  const statusOf = async (partyId: string): Promise<string> => (await admin.query<{ status: string }>('select status::text as status from identity.user_account where party_id = $1', [partyId])).rows[0]!.status;

  /** `first` is held after a lock; `second` starts and is seen waiting for it; then both run out. */
  async function overlap<A, B>(held: Held, waits: { like: string; event?: string }, names: { first: string; second: string }, first: () => Promise<A>, second: () => Promise<B>): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
    const a = first();
    a.catch(() => undefined);
    let b: Promise<B> | undefined;
    try {
      await within(Promise.race([held.at.entered, a]), 'the first side at its barrier');
      b = second();
      b.catch(() => undefined);
      await waitForLockWait(admin, { ...waits, waiter: names.second, holder: names.first, waitMs: PG_WAIT_MS });
    } finally {
      held.at.release();
    }
    return within(Promise.allSettled([a, b!]), 'both sides');
  }

  beforeAll(async () => {
    app = createPgDatabase(appUrl!, { max: 8 });
    admin = createPgDatabase(url!, { max: 3 });
    expect((await app.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    signing = await generateSigningKey();
    host = new SimulatorHost();
    freshSimulatorIds([host]);
  }, 60_000);
  afterAll(async () => {
    await app.close();
    await admin.close();
  });

  it.each([['standard', 'trusted'], ['trusted', 'standard']] as const)('two proposals at once, %s first: one is open and the other is refused', async (one, two) => {
    const m = await member();
    const names = roundNames('t1911', 'first', 'second');
    const held = holdAfter(ACCOUNT_LOCK);
    const [a, b] = await overlap(held, { like: WAITS_ON_ACCOUNT }, names, async () => tiersOn(side(app, names.first, held)).propose(m, one, 'first', await officer(), NOW), async () => tiersOn(side(app, names.second)).propose(m, two, 'second', await officer(), NOW));
    expect(a).toMatchObject({ status: 'fulfilled', value: { to: one } });
    expect(b).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await openCount(m)).toBe(1);
    expect(await actions(m)).toEqual(['risk_tier.proposed']);
  });

  it('two approvals at once change the tier once', async () => {
    const m = await member();
    const p = await tiersOn(app).propose(m, 'standard', 'why', await officer(), NOW);
    const names = roundNames('t1911', 'first', 'second');
    const held = holdAfter(ACCOUNT_LOCK);
    const by = await officer();
    const [a, b] = await overlap(held, { like: WAITS_ON_ACCOUNT }, names, async () => tiersOn(side(app, names.first, held)).approve(p.id, by, NOW), async () => tiersOn(side(app, names.second)).approve(p.id, await officer(), NOW));
    expect(a).toMatchObject({ status: 'fulfilled', value: { status: 'approved' } });
    expect(b).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect((await admin.query('select set_by from ops.risk_tier where party_id = $1', [m])).rows).toEqual([{ set_by: by.partyId }]);
    expect(await actions(m)).toEqual(['risk_tier.proposed', 'risk_tier.approved']);
  });

  it('a send first: the lowering waits for it, and the next send sees the lower tier', async () => {
    const m = await member('standard');
    const p = await tiersOn(app).propose(m, 'new', 'precaution', await officer(), NOW);
    const names = roundNames('t1911', 'send', 'approve');
    const held = holdAfter(LIMIT_LOCK);
    const [a, b] = await overlap(held, { like: '%member-send-limit%', event: 'advisory' }, { first: names.send, second: names.approve }, async () => send(side(app, names.send, held), m, 500_000n), async () => tiersOn(side(app, names.approve)).approve(p.id, await officer(), NOW));
    expect(a.status).toBe('fulfilled');
    expect(b).toMatchObject({ status: 'fulfilled', value: { status: 'approved' } });
    await expect(send(app, m, 500_000n)).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
  });

  it('a lowering first: the send waits for it and is judged by the lower tier', async () => {
    const m = await member('standard');
    const p = await tiersOn(app).propose(m, 'new', 'precaution', await officer(), NOW);
    const names = roundNames('t1911', 'approve', 'send');
    const held = holdAfter(LIMIT_LOCK);
    const [a, b] = await overlap(held, { like: '%member-send-limit%', event: 'advisory' }, { first: names.approve, second: names.send }, async () => tiersOn(side(app, names.approve, held)).approve(p.id, await officer(), NOW), () => send(side(app, names.send), m, 500_000n));
    expect(a).toMatchObject({ status: 'fulfilled', value: { status: 'approved' } });
    expect(b).toMatchObject({ status: 'rejected', reason: { code: 'LIMIT_EXCEEDED' } });
  });

  it('a closure first: a proposal and an approval wait for it and are refused', async () => {
    for (const step of ['propose', 'approve'] as const) {
      const m = await member();
      const id = step === 'approve' ? (await tiersOn(app).propose(m, 'standard', 'why', await officer(), NOW)).id : '';
      const names = roundNames('t1911', 'closure', 'change');
      const held = holdAfter(SET_CLOSED);
      const [a, b] = await overlap(held, { like: WAITS_ON_ACCOUNT }, { first: names.closure, second: names.change }, () => closureOn(side(app, names.closure, held)).close(m, NOW), async () => {
        const tiers = tiersOn(side(app, names.change));
        return step === 'approve' ? tiers.approve(id, await officer(), NOW) : tiers.propose(m, 'standard', 'why', await officer(), NOW);
      });
      expect(a).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
      expect(b).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT', extra: { blockedBy: ['account_closed'] } } });
      expect(await tierOf(m)).toBe('new');
    }
  });

  it('a change first: the closure waits for it, so the account is open when the change applies', async () => {
    for (const step of ['propose', 'approve'] as const) {
      const m = await member();
      const id = step === 'approve' ? (await tiersOn(app).propose(m, 'standard', 'why', await officer(), NOW)).id : '';
      const names = roundNames('t1911', 'change', 'closure');
      const held = holdAfter(ACCOUNT_LOCK);
      const [a, b] = await overlap(held, { like: WAITS_ON_ACCOUNT }, { first: names.change, second: names.closure }, async () => {
        const tiers = tiersOn(side(app, names.change, held));
        return step === 'approve' ? tiers.approve(id, await officer(), NOW) : tiers.propose(m, 'standard', 'why', await officer(), NOW);
      }, () => closureOn(side(app, names.closure)).close(m, NOW));
      expect(a.status).toBe('fulfilled');
      expect(b).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
      expect(await statusOf(m)).toBe('closed');
      expect(await tierOf(m)).toBe(step === 'approve' ? 'standard' : 'new');
    }
  });
});
