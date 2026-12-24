// T-2000 on real Postgres (REQ-PO-001, REQ-LED-001): a payout and another taker of the same money, on two connections as `club_app`. One takes it, the
// other is told there is not enough, and the balance is never below zero at any posting. PGlite is one connection and cannot overlap them. The first
// is parked right after the account's `wallet:{id}` lock was granted until the second is seen waiting for that lock (bounded, never slept for); then
// both run on. The takers: another payout, one that waits (its reserve), a member-to-member transfer, a card authorisation, an allowance payment.
// The same with none parked, and beside what takes other locks: a cancel, the start of an allowance run (its credit check), and the closure of the
// member's account inside its own transaction (the user row, then the balance rows `for share`), where each side is seen waiting for the other.
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the services under test) both name a
// migrated Postgres 16. Every party and key is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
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
import { runLoad } from '../wallet/loads.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-10T09:00:00Z');
const IBAN = 'IL620108000000099999999';
/** Above the waits of a test and its seeding. */
const TEST_MS = 60_000;
const rnd = () => randomBytes(6).toString('hex');

type Match = (sql: string, params?: readonly unknown[]) => boolean;
/** Parks right before the first statement that matches is sent, or right after it was answered, until `release`. */
function park(when: 'before' | 'after', match: Match) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let enter!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  let held = false;
  const at = async (point: 'before' | 'after', sql: string, params?: readonly unknown[]): Promise<void> => {
    if (held || point !== when || !match(sql, params)) return;
    held = true;
    enter();
    await gate;
  };
  return { entered, release, at };
}
type Park = ReturnType<typeof park>;
/** The advisory lock of the account a journal debits. */
const ACCOUNT_LOCK: Match = (_sql, params) => String(params?.[0]).startsWith('wallet:');
/** The closure's transaction: its first lock, and its lock of the balance rows. */
const CLOSURE_USER: Match = (sql) => /from identity\.user_account where party_id = \$1 for update/.test(sql);
const CLOSURE_BALANCES: Match = (sql) => /from ops\.account_balance .* for share/.test(sql);
/** The lock of the payer's user row in the guard of a payout's reversal (T-1925). */
const PAYER_SHARE: Match = (sql) => /from identity\.user_account where party_id = \$1 for share/.test(sql);
/** The pool as one process sees it: every statement and transaction carries its name, and a lock that is not granted in time is an error. */
const side = (base: Database, name: string, ...parks: readonly Park[]): Database => {
  const transaction = <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
          for (const x of parks) await x.at('before', t, p);
          const r = await raw.query<R>(t, p);
          for (const x of parks) await x.at('after', t, p);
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

  /** A payer holding exactly `minor` (nothing: it is funded later), and what each taker needs. */
  async function payer(who: Who, minor: bigint) {
    const { accounts, ledger, loads } = seed.services;
    const other = await member();
    const party = who === 'member' ? await member() : uuidv7();
    if (who === 'institution') {
      await owner.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [party]);
      await decideKyb(owner, party);
      await verifiedPayoutAccount(owner, party, IBAN, 'Yeshivat Example');
      // Who asks for its payouts: its finance staff.
      await owner.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [other, party]);
    }
    const own = who === 'institution' ? await accounts.institutionAccount(party, 'ILS') : await accounts.memberAccount(party, 'wallet', 'ILS');
    const partner = await accounts.systemAccount('partner_settlement', 'ILS');
    const fund = (amount: bigint) => ledger.post({ idempotencyKey: `t2000-fund-${party}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'ILS', amountMinor: amount }, { accountId: own, currency: 'ILS', amountMinor: -amount }] });
    if (minor > 0n) await fund(minor);
    /** A card load, which a closure can refund. */
    const load = (amount: bigint) => runLoad(loads, { payerPartyId: party, memberPartyId: party, method: 'card', amount: money(amount, 'ILS'), paymentMethodId: 'pm_ok' }, `t2000-load-${party}`, NOW);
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
    return { party, own, fund, load, ask, ready, allowance, balance, least };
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
    const p = park('after', ACCOUNT_LOCK);
    const a = one(side(appDb, names.first, p));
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

  it('two payouts and the cancel of another payout of the same purse, at once, all answer', async () => {
    for (let i = 0; i < 6; i += 1) {
      const l = await payer('member', 380_000n);
      const waiting = await l.ask(seed, 300_000n, `t2000-${rnd()}`);
      expect(waiting.state).toBe('cooling_off');
      const [one, two] = [await l.ready('payout'), await l.ready('payout')];
      const all = await Promise.allSettled([one(side(appDb, 't2000-one')), appOn(side(appDb, 't2000-cancel')).services.payouts.cancel(waiting.id, l.party, NOW), two(side(appDb, 't2000-two'))]);
      expect(all).toMatchObject([{ value: true }, { value: { state: 'cancelled' } }, { value: true }]);
      expect(await l.balance()).toBe(300_000n);
      expect(await l.least()).toBeGreaterThanOrEqual(0n);
    }
  });

  describe('beside the closure of the account, inside the closure\'s own locks', () => {
    const close = (party: string, name: string, ...parks: readonly Park[]) => {
      const c = appOn(side(appDb, name, ...parks)).services.closure.close(party, NOW);
      c.catch(() => undefined);
      return c;
    };
    const reached = (p: Park, call: Promise<unknown>, what: string) => Promise.race([p.entered, call.then(() => { throw new Error(`answered before ${what}`); })]);
    const status = async (party: string) => (await owner.query<{ s: string }>('select status::text as s from identity.user_account where party_id = $1', [party])).rows[0]!.s;

    // The closure read an empty purse and stands before its transaction when 80,000 comes in; a payout takes 40,000 of it.
    it.each(['payout', 'closure'] as const)('the %s has the balance row and the other waits for it: the payout is sent, the closure sees what is left and does not close', async (first) => {
      const l = await payer('member', 0n);
      const names = roundNames('t2000', 'payout', 'closure');
      const begun = park('before', CLOSURE_USER);
      const locked = park('after', CLOSURE_BALANCES);
      const written = park('after', (sql, params) => /insert into ops\.account_balance/.test(sql) && params?.[0] === l.own);
      const c = close(l.party, names.closure, begun, ...(first === 'closure' ? [locked] : []));
      let p: Promise<boolean> | undefined;
      try {
        await reached(begun, c, 'the closure\'s transaction');
        await l.fund(80_000n);
        const send = await l.ready('payout');
        const start = () => {
          p = send(side(appDb, names.payout, ...(first === 'payout' ? [written] : [])));
          p.catch(() => undefined);
          return p;
        };
        if (first === 'payout') {
          await reached(written, start(), 'the payout wrote the balance');
          begun.release();
          await waitForLockWait(owner, { like: '%ops.account_balance%for share%', waiter: names.closure, holder: names.payout });
        } else {
          begun.release();
          await reached(locked, c, 'the closure had the balance rows');
          start();
          await waitForLockWait(owner, { like: '%insert into ops.account_balance%', waiter: names.payout, holder: names.closure });
        }
      } finally {
        for (const x of [begun, locked, written]) x.release();
        await Promise.allSettled([c, p]);
      }
      expect(await p).toBe(true);
      expect(await c).toMatchObject({ state: 'open', refunds: [] });
      expect(await status(l.party)).toBe('active');
      expect(await l.balance()).toBe(40_000n);
      expect(await l.least()).toBe(40_000n);
    });

    // T-1925: a payout with no final state refuses the closure before it refunds anything.
    it('a payout on its way to the lock of the account refuses the closure at once: nothing is refunded and the payout takes its money', async () => {
      const l = await payer('member', 0n);
      await l.load(80_000n);
      const asked = park('before', ACCOUNT_LOCK);
      const p = (await l.ready('payout'))(side(appDb, 't2000-payout', asked));
      p.catch(() => undefined);
      try {
        await reached(asked, p, 'the payout asked for the lock of the account');
        expect(await close(l.party, 't2000-closure')).toMatchObject({ state: 'blocked', blockedReason: 'HOLDS_OUTSTANDING', refunds: [] });
      } finally {
        asked.release();
        await Promise.allSettled([p]);
      }
      expect(await p).toBe(true);
      expect(await status(l.party)).toBe('active');
      expect(await l.balance()).toBe(40_000n);
      expect(await l.least()).toBe(40_000n);
    });

    // T-1925: created after the closure's early look for one, short of funds because the closure set them aside, and so ended with no lock of the closure's.
    it.each([
      ['ends before the closure looks for it again: the account closes', true],
      ['is still open when the closure looks again: the account stays open, and the next Close closes it', false],
    ] as const)('a payout created after the closure\'s early check finds the money set aside and %s', async (_what, endsFirst) => {
      const l = await payer('member', 0n);
      await l.load(80_000n);
      const names = roundNames('t1925', 'payout', 'closure');
      const [setAside, locked, asked] = [park('before', ACCOUNT_LOCK), park('after', CLOSURE_BALANCES), park('before', ACCOUNT_LOCK)];
      const c = close(l.party, names.closure, setAside, locked);
      let p: Promise<boolean> | undefined;
      try {
        await reached(setAside, c, 'the set-aside');
        p = (await l.ready('payout'))(side(appDb, names.payout, asked));
        p.catch(() => undefined);
        await reached(asked, p, 'the payout asked for the lock of the account');
        setAside.release();
        await reached(locked, c, 'the closure had the balance rows');
        if (endsFirst) {
          asked.release();
          // The closure is still parked: the payout needs none of its locks to fail.
          expect(await p).toBe(false);
          expect(await status(l.party)).toBe('active');
        }
      } finally {
        setAside.release();
        locked.release();
        if (endsFirst) asked.release();
        await Promise.allSettled([c]);
      }
      const view = await c;
      if (endsFirst) expect(view).toMatchObject({ state: 'closed', refunds: [{ amount: { minor: '80000' }, state: 'settled' }] });
      else {
        expect(view).toMatchObject({ state: 'blocked', blockedReason: 'HOLDS_OUTSTANDING' });
        expect(await status(l.party)).toBe('active');
        asked.release();
        expect(await p).toBe(false);
        expect(await close(l.party, 't1925-next')).toMatchObject({ state: 'closed' });
      }
      expect(await status(l.party)).toBe('closed');
      expect(await l.balance()).toBe(0n);
      expect(await l.least()).toBe(0n);
    });

    /** A payout at the bank that took the whole purse, as the service holds it, and its posted journals. */
    async function sent(l: Awaited<ReturnType<typeof payer>>) {
      const key = `t1925-${rnd()}`;
      await l.ask(seed, 40_000n, key);
      return (await seed.services.transfers.byKey(key))!;
    }
    const steps = async (t: { id: string; idempotencyKey: string }) =>
      (await owner.query<{ k: string }>('select substr(idempotency_key, length($2) + 2) as k from ledger.journal where transfer_id = $1 order by id', [t.id, t.idempotencyKey])).rows.map((r) => r.k);
    const failOn = (t: Parameters<App['services']['payouts']['fail']>[0], db: Database) => {
      const f = appOn(db).services.payouts.fail(t, 'PAYOUT_FAILED', NOW);
      f.catch(() => undefined);
      return f;
    };

    // T-1925: the closure read no payout and an empty purse, then 40,000 came in and a payout took it: the bank refuses it beside the closing transaction.
    it.each(['reversal', 'closure'] as const)('the %s has the user row and the other waits for it: the account is not closed and the money is back in the wallet', async (first) => {
      const l = await payer('member', 0n);
      const names = roundNames('t1925', 'reversal', 'closure');
      const [begun, closing, reversing] = [park('before', CLOSURE_USER), park('after', CLOSURE_USER), park('after', PAYER_SHARE)];
      const c = close(l.party, names.closure, begun, ...(first === 'closure' ? [closing] : []));
      let f: ReturnType<typeof failOn> | undefined;
      try {
        await reached(begun, c, 'the closure\'s transaction');
        await l.fund(40_000n);
        const t = await sent(l);
        expect(await l.balance()).toBe(0n);
        if (first === 'reversal') {
          f = failOn(t, side(appDb, names.reversal, reversing));
          await reached(reversing, f, 'the reversal had the user row');
          begun.release();
          await waitForLockWait(owner, { like: '%identity.user_account%for update%', waiter: names.closure, holder: names.reversal });
        } else {
          begun.release();
          await reached(closing, c, 'the closure had the user row');
          f = failOn(t, side(appDb, names.reversal));
          await waitForLockWait(owner, { like: '%identity.user_account%for share%', waiter: names.reversal, holder: names.closure });
        }
      } finally {
        for (const x of [begun, closing, reversing]) x.release();
        await Promise.allSettled([c, f]);
      }
      // First the reversal: the closure reads the money back. First the closure: it reads the payout still open.
      expect(await c).toMatchObject(first === 'reversal' ? { state: 'open', refunds: [] } : { state: 'blocked', blockedReason: 'HOLDS_OUTSTANDING', refunds: [] });
      const ended = (await f)!;
      expect(ended.state).toBe('failed');
      expect(await steps(ended)).toEqual(['settle', 'settle:reversal']);
      expect(await status(l.party)).toBe('active');
      expect(await l.balance()).toBe(40_000n);
      expect(await l.least()).toBe(0n);
    });

    // An account closed beside an open payout, which this closure never does: the closing is written by hand, under the closure's lock of the user row.
    it('a reversal that waits for a closing under way reads the account closed and posts nothing: the money stays out of the wallet, in a case for staff', async () => {
      const l = await payer('member', 0n);
      await l.fund(40_000n);
      const t = await sent(l);
      const names = roundNames('t1925', 'reversal', 'closing');
      let commit!: () => void;
      const gate = new Promise<void>((r) => (commit = r));
      let locked!: () => void;
      const taken = new Promise<void>((r) => (locked = r));
      const closing = side(appDb, names.closing).transaction(async (tx) => {
        await tx.query('select status from identity.user_account where party_id = $1 for update', [l.party]);
        await tx.query(`update identity.user_account set status = 'closed' where party_id = $1`, [l.party]);
        locked();
        await gate;
      });
      closing.catch(() => undefined);
      let f: ReturnType<typeof failOn> | undefined;
      try {
        await Promise.race([taken, closing]);
        f = failOn(t, side(appDb, names.reversal));
        await waitForLockWait(owner, { like: '%identity.user_account%for share%', waiter: names.reversal, holder: names.closing });
      } finally {
        commit();
        await Promise.allSettled([closing, f]);
      }
      expect((await f)!.state).toBe('submitted');
      expect(await steps(t)).toEqual(['settle']);
      expect(await status(l.party)).toBe('closed');
      expect(await l.balance()).toBe(0n);
      const cases = await owner.query<{ reason: string }>(`select payload->>'reason' as reason from ops.case where payload->>'transferId' = $1`, [t.id]);
      expect(cases.rows).toEqual([{ reason: 'account_closed' }]);
    });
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
