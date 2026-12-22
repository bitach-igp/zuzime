// T-1431 (TST-PAY-002) on real Postgres. G2: one member's sends in TWO currencies share no wallet lock (the lock is per wallet account), yet the plan's
// P2P counter is one number. PGlite is one connection and cannot overlap them; here an owner transaction holds the member's usage row and both sends
// are parked inside their posting transactions (the
// second behind the first on the member's limit lock since T-1731), then released together: exactly one settles, the other fails before its money moves.
// Runs only when TEST_PG_URL (owner: seeds, the row lock, `pg_stat_activity`, the reads) and TEST_PG_URL_APP (`club_app`: the app under test, so the
// `update` grant on billing.entitlement_usage is exercised by the real role) both name a migrated Postgres 16; see
// handoff/desktop/T-1431-plan-usage-race.md. A skip is a failure there. "Waiting" is observed in `pg_stat_activity` (bounded 10 s), never slept for.
// Every party, plan and key is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { periodStart } from '../billing/entitlements.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { dispatch } from '../server.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { P2P_ENTITLEMENT } from './limits.ts';
import { settleKey } from './send.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-10T09:00:00Z');
const WAIT_MS = 10_000;
const rnd = () => randomBytes(6).toString('hex');
const phone = () => `+9725${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;

run('the plan usage of a P2P send on real Postgres', () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let seed: App;
  let sut: App;

  async function member(): Promise<string> {
    const s = seed.services;
    const started = await s.otp.start({ phone: phone(), locale: 'he' });
    const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const deviceId = `d-${rnd()}`;
    const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Noa' });
    const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Noa', response: await device.register(r1.options!) });
    const principal = await s.tokens.verifyAccess(r2.tokens!.accessToken);
    const session = await s.kyc.start(principal.partyId, 'T1', `kyc-${principal.partyId}`, NOW);
    await dispatch(seed, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${principal.partyId}`, sessionId: session.sessionId, status: 'approved' }), now: NOW });
    return principal.partyId;
  }
  async function fund(partyId: string, currency: 'ILS' | 'USD', minor: bigint): Promise<void> {
    const wallet = await seed.services.accounts.memberAccount(partyId, 'wallet', currency);
    const partner = await seed.services.accounts.systemAccount('partner_settlement', currency);
    await seed.services.ledger.post({ idempotencyKey: `load:${partyId}:${currency}`, kind: 'load', postings: [{ accountId: partner, currency, amountMinor: minor }, { accountId: wallet, currency, amountMinor: -minor }] });
  }
  const available = async (partyId: string, currency: 'ILS' | 'USD') => (await seed.services.accounts.purses(partyId)).find((p) => p.currency === currency)!.available.minor;

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    const host = new SimulatorHost();
    freshSimulatorIds([host]); // the database outlives the run: a second run must not meet the first run's vendor ids
    const common = { identity: new InMemoryIdentityRepository(), registry: host.registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'p2p.enabled': true }) };
    seed = createApp({ ...common, db: owner });
    sut = createApp({ ...common, db: appDb });
  }, 90_000);
  afterAll(async () => { await owner.close(); await appDb.close(); });

  /** Polls until at least `n` club_app backends wait on a lock in a send's posting: on the usage row, or before it on the member's limit lock (T-1731). */
  async function waitForWaiters(n: number): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const r = await owner.query<{ c: string }>(`select count(*)::text as c from pg_stat_activity where usename = 'club_app' and wait_event_type = 'Lock' and (query like '%billing.entitlement_usage%' or query like '%member-send-limit%')`);
      if (Number(r.rows[0]!.c) >= n) return;
      if (Date.now() > deadline) throw new Error(`fewer than ${n} sends waiting on the usage row after ${WAIT_MS} ms`);
      await new Promise((r2) => setTimeout(r2, 25));
    }
  }

  it('G2 two sends in two currencies, forced to overlap: exactly one settles, the other fails before its money moves', async () => {
    const [a, b] = [await member(), await member()];
    await seed.services.p2pLimits.setTier(a, 'trusted', 'staff:ops-1', 'test', NOW);
    const planCode = `t1431-${rnd()}`;
    await seed.services.plans.ensurePlan(planCode, planCode);
    await seed.services.plans.createVersion({ planCode, price: money(4_900n, 'USD'), termMonths: 10, entitlements: { [P2P_ENTITLEMENT]: { limit: '61000', unit: 'minor', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    const ms = await seed.services.memberships.create({ idempotencyKey: `m-${a}`, memberPartyId: a, funderPartyId: a, funderEmail: 'a@example.com', planCode }, NOW);
    await seed.services.memberships.setStatus(ms.id, 'active', NOW);
    await fund(a, 'ILS', 500_000n);
    await fund(a, 'USD', 500_000n);

    // B becomes a known pair (neither send below holds) and A's usage row exists, at 1,000.
    const first = await sut.services.p2p.send(a, { toPartyId: b, amount: { minor: '1000', currency: 'ILS' } }, `g2-first-${rnd()}`, NOW);
    expect(first.state).toBe('settled');
    const start = periodStart('month', NOW, new Date(ms.createdAt));
    const usedOf = async () => (await owner.query<{ used: string }>('select used::text as used from billing.entitlement_usage where membership_id = $1 and key = $2 and period_start = $3', [ms.id, P2P_ENTITLEMENT, start])).rows[0]!.used;
    expect(await usedOf()).toBe('1000');

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const got = new Promise<void>((r) => (locked = r));
    const holder = owner.transaction(async (tx) => {
      await tx.query('select 1 from billing.entitlement_usage where membership_id = $1 and key = $2 and period_start = $3 for update', [ms.id, P2P_ENTITLEMENT, start]);
      locked();
      await gate;
    });
    await got;
    const keys = { ILS: `g2-ils-${rnd()}`, USD: `g2-usd-${rnd()}` };
    try {
      const sends = (['ILS', 'USD'] as const).map((currency) =>
        sut.services.p2p.send(a, { toPartyId: b, amount: { minor: '40000', currency } }, keys[currency], NOW).then((v) => ({ ok: true as const, currency, v }), (e: unknown) => ({ ok: false as const, currency, e })),
      );
      await waitForWaiters(2); // each posting transaction is parked under its own wallet lock: one on the usage row, the other behind it on the limit lock
      release();
      await holder;
      const res = await Promise.all(sends);
      const won = res.filter((r) => r.ok);
      const lost = res.filter((r) => !r.ok);
      expect(won).toHaveLength(1);
      expect(won[0]).toMatchObject({ v: { state: 'settled' } });
      expect(lost).toHaveLength(1);
      const loser = lost[0]!;
      const loserKey = keys[loser.currency];
      const t = (await owner.query<{ state: string; failure_code: string | null }>('select state::text as state, failure_code from ops.transfer where idempotency_key = $1', [loserKey])).rows[0]!;
      expect(t).toMatchObject({ state: 'failed', failure_code: 'LIMIT_EXCEEDED' });
      expect((await owner.query<{ n: number }>('select count(*)::int as n from ledger.journal where idempotency_key = $1', [settleKey(loserKey)])).rows[0]!.n).toBe(0);
      expect(loser).toMatchObject({ e: { code: 'LIMIT_EXCEEDED', extra: { limitedBy: 'entitlement', remaining: '20000' } } });
      expect(await usedOf()).toBe('41000');
      // A's two purses lost 40,000 in exactly one currency.
      const ilsLost = 499_000n - (await available(a, 'ILS'));
      const usdLost = 500_000n - (await available(a, 'USD'));
      expect(loser.currency === 'ILS' ? [usdLost, ilsLost] : [ilsLost, usdLost]).toEqual([40_000n, 0n]);
    } finally {
      release();
      await holder.catch(() => undefined);
    }
  }, 60_000);
});
