// T-2000 on real Postgres (REQ-PO-001, REQ-LED-001): a payout and another taker of the same money, on two connections as `club_app`. One takes it, the
// other is told there is not enough, and the balance is never below zero at any posting. PGlite is one connection and cannot overlap them. The first
// is parked right after the account's `wallet:{id}` lock was granted until the second is seen waiting for that lock (bounded, never slept for); then
// both run on. The takers: another payout, one that waits (its reserve), a member-to-member transfer, a card authorisation, an allowance payment.
// The same with none parked, and beside what takes other locks: a cancel, an account closure, the start of an allowance run (its credit check).
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the services under test) both name a
// migrated Postgres 16. Every party and key is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import type { CardIssuingPort, CardIssuingSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { PostgresAllowanceActivities } from '../institutions/allowance/activities.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { dispatch } from '../server.ts';
import { decideKyb, verifiedPayoutAccount } from '../test-institution.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-10T09:00:00Z');
const IBAN = 'IL620108000000099999999';
/** Above the waits of a test and its seeding. */
const TEST_MS = 60_000;
const rnd = () => randomBytes(6).toString('hex');

/** Parks right after the first `wallet:{id}` lock was granted, until `release`. */
function park() {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let enter!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  let held = false;
  const after = async (params?: readonly unknown[]): Promise<void> => {
    if (held || !String(params?.[0]).startsWith('wallet:')) return;
    held = true;
    enter();
    await gate;
  };
  return { entered, release, after };
}
/** The pool as one process sees it: every statement and transaction carries its name, and a lock that is not granted in time is an error. */
const side = (base: Database, name: string, after: (params?: readonly unknown[]) => Promise<void> = async () => undefined): Database => {
  const transaction = <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
          const r = await raw.query<R>(t, p);
          await after(p);
          return r;
        },
      });
    });
  return { transaction, query: (t, p) => transaction((tx) => tx.query(t, p)) };
};

run('a payout takes only money that is there, on real Postgres', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let host: SimulatorHost;
  let seed: App;
  let appOn: (db: Database) => App;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 12, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    host = new SimulatorHost();
    freshSimulatorIds([host]);
    const common = { registry: host.registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, pii, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'payouts.nium': true, 'p2p.enabled': true, 'card.virtual': true, 'institutions.money': true }) };
    appOn = (db) => {
      const app = createApp({ ...common, db, identity: new PostgresIdentityRepository(db, pii) });
      // A card's answer waits here for a parked lock, longer than its decision budget.
      (app.services.jit as unknown as { budgetMs: number }).budgetMs = 30_000;
      return app;
    };
    seed = appOn(owner);
  }, 90_000);
  afterAll(async () => { await owner.close(); await appDb.close(); });

  type Who = 'member' | 'institution';
  /** `payout` goes straight to the rail; `cooling` cools off, so it takes the money for its reserve. */
  type Taker = 'payout' | 'cooling' | 'transfer' | 'card' | 'allowance';
  const AMOUNT: Record<Taker, bigint> = { payout: 40_000n, cooling: 300_000n, transfer: 40_000n, card: 40_000n, allowance: 40_000n };

  async function member(): Promise<string> {
    const party = uuidv7();
    await new PostgresIdentityRepository(owner, pii).createUser({ partyId: party, phone: `+9725${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`, status: 'active', roles: [], createdAt: NOW.toISOString() });
    const s = await seed.services.kyc.start(party, 'T2', `kyc-${party}`, NOW);
    await dispatch(seed, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${party}`, sessionId: s.sessionId, status: 'approved' }), now: NOW });
    return party;
  }

  /** A payer holding exactly `minor`, and what each taker needs. */
  async function payer(who: Who, minor: bigint) {
    const { accounts, ledger } = seed.services;
    const other = await member();
    const party = who === 'member' ? await member() : uuidv7();
    if (who === 'institution') {
      await owner.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [party]);
      await decideKyb(owner, party);
      await verifiedPayoutAccount(owner, party, IBAN, 'Yeshivat Example');
    }
    const own = who === 'institution' ? await accounts.institutionAccount(party, 'ILS') : await accounts.memberAccount(party, 'wallet', 'ILS');
    const partner = await accounts.systemAccount('partner_settlement', 'ILS');
    await ledger.post({ idempotencyKey: `t2000-fund-${party}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'ILS', amountMinor: minor }, { accountId: own, currency: 'ILS', amountMinor: -minor }] });
    const cardId = who === 'member' ? (await owner.query<{ id: string }>('select processor_card_id as id from cards.card where party_id = $1', [party])).rows[0]!.id : '';

    const ask = (app: App, amount: bigint, key: string) =>
      app.services.payouts.request(party, { payee: { iban: IBAN, name: 'Yeshivat Example' }, amount: { minor: amount.toString(), currency: 'ILS' }, reference: 'tuition' }, key, NOW, who === 'institution' ? { kind: 'institution', requestedBy: other, requesterRole: 'finance' } : { kind: 'member' });
    /** An allowance run of one member, as the console leaves it when it starts. */
    const allowance = async () => {
      const [scheduleId, date] = [uuidv7(), '2026-12-10'];
      const wf = `allowance:${scheduleId}:${date}`;
      await owner.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', $3, 'ILS', 'weekly', '[]', $4)`, [scheduleId, party, AMOUNT.allowance.toString(), other]);
      await owner.query(`insert into org.allowance_run (workflow_id, schedule_id, run_date, status, member_count, total_minor, currency) values ($1, $2, $3, 'preview', 1, $4, 'ILS')`, [wf, scheduleId, date, AMOUNT.allowance.toString()]);
      const on = (app: App, db: Database) => { const s = app.services; return new PostgresAllowanceActivities(db, s.ledger, s.accounts, s.approvals, s.transfers, s.institutionCredit, () => NOW); };
      const total = { minor: AMOUNT.allowance, currency: 'ILS' as const };
      return {
        start: (db: Database) => on(appOn(db), db).startRun({ workflowId: wf, scheduleId, runDate: date, memberCount: 1, total } as Parameters<PostgresAllowanceActivities['startRun']>[0]),
        pay: (db: Database) => on(appOn(db), db).payMember(wf, `${wf}:${other}`, other, total),
      };
    };
    const refused = (e: unknown): boolean => {
      if ((e as { code?: string }).code === 'INSUFFICIENT_FUNDS') return false;
      throw e;
    };
    /** Readied before the race; the call answers whether it took the money, and any refusal but for funds is thrown. */
    const ready = async (what: Taker): Promise<(db: Database) => Promise<boolean>> => {
      const key = `t2000-${rnd()}`;
      if (what === 'transfer') return (db) => appOn(db).services.p2p.send(party, { toPartyId: other, amount: { minor: AMOUNT.transfer.toString(), currency: 'ILS' } }, key, NOW).then((v) => (expect(v.state).toBe('settled'), true), refused);
      if (what === 'allowance') {
        const { pay } = await allowance();
        return (db) => pay(db).then((v) => (expect(v.status).toBe('paid'), true), refused);
      }
      if (what === 'card') {
        const signed = (host.registry.resolve<CardIssuingPort>('card-issuing', 'IL') as CardIssuingSimulator).authorize(cardId, { amount: { minor: AMOUNT.card, currency: 'ILS' }, merchant: { name: 'Super-Pharm', mcc: '5912', country: 'IL' }, channel: 'pos' });
        return async (db) => {
          const { outcome } = await appOn(db).services.jit.handle(signed.headers, signed.rawBody, NOW);
          if (!outcome!.decision.approve) expect(outcome!.decision.reason).toBe('INSUFFICIENT_FUNDS');
          return outcome!.decision.approve;
        };
      }
      return async (db) => {
        const v = await ask(appOn(db), AMOUNT[what], key).catch((e: unknown) => {
          refused(e);
          return undefined;
        });
        // Read as short before it began: no payout was made of it.
        if (!v) return expect(await seed.services.transfers.byKey(key)).toBeUndefined(), false;
        const took = v.state !== 'failed';
        const t = (await seed.services.transfers.byKey(key))!;
        const asked = (await owner.query(`select 1 from ops.workflow_marker where kind = 'payout_attempt' and subject_id = $1`, [t.id])).rows.length;
        const journals = (await owner.query<{ k: string }>('select substr(idempotency_key, length($2) + 2) as k from ledger.journal where transfer_id = $1', [t.id, key])).rows.map((r) => r.k);
        const sent = took && what === 'payout';
        expect({ state: v.state, code: t.failureCode, journals, asked }).toEqual({ state: sent ? 'processing' : took ? 'cooling_off' : 'failed', code: took ? undefined : 'INSUFFICIENT_FUNDS', journals: took ? [sent ? 'settle' : 'reserve'] : [], asked: sent ? 1 : 0 });
        return took;
      };
    };
    const balance = async () => -(await ledger.balance(own, 'ILS'));
    /** The least the payer's account held after any posting: the account's lock makes the order of its postings the order of its balances. */
    const least = async () => -BigInt((await owner.query<{ m: string }>('select max(s)::text as m from (select sum(amount_minor) over (order by id) as s from ledger.posting where account_id = $1) x', [own])).rows[0]!.m);
    return { party, ask, ready, allowance, balance, least };
  }

  const RACES: readonly [Who, Taker, Taker][] = [
    ['member', 'payout', 'payout'],
    ...(['cooling', 'transfer', 'card'] as const).flatMap((x): [Who, Taker, Taker][] => [['member', 'payout', x], ['member', x, 'payout']]),
    ['institution', 'payout', 'payout'],
    ...(['cooling', 'allowance'] as const).flatMap((x): [Who, Taker, Taker][] => [['institution', 'payout', x], ['institution', x, 'payout']]),
  ];

  it.each(RACES)('%s: a %s holding the lock of the account makes a %s wait; the first takes the money, the second is told there is not enough', async (who, first, second) => {
    const funds = AMOUNT[first] > AMOUNT[second] ? AMOUNT[first] : AMOUNT[second];
    const l = await payer(who, funds);
    const [one, two] = [await l.ready(first), await l.ready(second)];
    const names = roundNames('t2000', 'first', 'second');
    const p = park();
    const a = one(side(appDb, names.first, p.after));
    a.catch(() => undefined);
    let b: Promise<boolean> | undefined;
    try {
      await Promise.race([p.entered, a.then(() => { throw new Error('the first took no lock of the account'); })]);
      b = two(side(appDb, names.second));
      b.catch(() => undefined);
      await waitForLockWait(owner, { like: '%pg_advisory_xact_lock%', waiter: names.second, holder: names.first, event: 'advisory' });
    } finally {
      p.release();
      await Promise.allSettled([a, b]);
    }
    expect([await a, await b]).toEqual([true, false]);
    expect(await l.balance()).toBe(funds - AMOUNT[first]);
    expect(await l.least()).toBeGreaterThanOrEqual(0n);
  });

  it.each([
    ['member', ['payout', 'transfer', 'payout', 'card']],
    ['institution', ['payout', 'allowance', 'payout', 'allowance']],
  ] as const)('%s: four at once, none parked, for what two of them need: two take it and nothing is left', async (who, takers) => {
    for (let i = 0; i < 6; i += 1) {
      const l = await payer(who, 80_000n);
      const calls = await Promise.all(takers.map((x) => l.ready(x)));
      const took = await Promise.all(calls.map((call, n) => call(side(appDb, `t2000-many-${n}`))));
      expect(took.filter(Boolean)).toHaveLength(2);
      expect(await l.balance()).toBe(0n);
      expect(await l.least()).toBe(0n);
    }
  });

  it('a payout, the cancel of another payout of the same purse and the closure of the account, at once, all answer', async () => {
    for (let i = 0; i < 6; i += 1) {
      const l = await payer('member', 380_000n);
      const waiting = await l.ask(seed, 300_000n, `t2000-${rnd()}`);
      expect(waiting.state).toBe('cooling_off');
      const [one, two] = [await l.ready('payout'), await l.ready('payout')];
      const all = await Promise.allSettled([
        one(side(appDb, 't2000-one')),
        appOn(side(appDb, 't2000-cancel')).services.payouts.cancel(waiting.id, l.party, NOW),
        appOn(side(appDb, 't2000-closure')).services.closure.close(l.party, NOW),
        two(side(appDb, 't2000-two')),
      ]);
      for (const r of all) expect(r).toMatchObject({ status: 'fulfilled' });
      expect([all[0], all[1], all[3]]).toMatchObject([{ value: true }, { value: { state: 'cancelled' } }, { value: true }]);
      expect(await l.balance()).toBe(300_000n);
      expect(await l.least()).toBeGreaterThanOrEqual(0n);
    }
  });

  it('payouts, the start of an allowance run and an allowance payment of one institution, at once, all answer', async () => {
    for (let i = 0; i < 6; i += 1) {
      const l = await payer('institution', 200_000n);
      const [one, two, paid] = [await l.ready('payout'), await l.ready('payout'), await l.ready('allowance')];
      const { start } = await l.allowance();
      const all = await Promise.allSettled([one(side(appDb, 't2000-one')), start(side(appDb, 't2000-start')), paid(side(appDb, 't2000-paid')), two(side(appDb, 't2000-two'))]);
      expect(all).toMatchObject([{ value: true }, { status: 'fulfilled' }, { value: true }, { value: true }]);
      expect(await l.balance()).toBe(80_000n);
    }
  });
});
