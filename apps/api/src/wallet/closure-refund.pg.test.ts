// T-2011 on real Postgres (TST-WAL-005, REQ-WAL-005, REQ-LED-001): a closure sets a refund's amount aside beside another taker of the same money, on two
// connections as `club_app`. One of them takes it, no posting leaves the wallet below zero, and the provider is asked only when the set-aside took it.
// PGlite is one connection and cannot overlap them. The first is parked right after a lock was granted until the second is seen waiting for that lock
// (bounded, never slept for); then both run on. The same for two Closes, for the two ends of one refund, and for the closure's own transaction.
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the services under test) both name a
// migrated Postgres 16. Every party and key is random per run.
// T-2133 (TST-ADM-002): also two finance members at one refund paid by hand: two proposals, two approvals, an approval and a rejection.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { FundingError, type CardIssuingPort, type CardIssuingSimulator, type FundingPort, type Refund } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { ClosureRefunds, type FinanceActor, type HandSettlement } from '../admin/closure-refunds.ts';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { dispatch } from '../server.ts';
import { approvalsAsGiven } from '../test-approvals.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { refundKey, type ClosureView } from './closure.ts';
import { runLoad } from './loads.ts';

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
const WALLET_LOCK: Match = (_sql, params) => String(params?.[0]).startsWith('wallet:');
/** The lock of the refund's row in the guard of a journal. */
const REFUND_ROW: Match = (sql) => sql === 'select state from ops.transfer where id = $1 for update';
const CLOSURE_USER: Match = (sql) => /from identity\.user_account where party_id = \$1 for update/.test(sql);
const CLOSURE_BALANCES: Match = (sql) => /from ops\.account_balance .* for share/.test(sql);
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
const reached = (p: Park, call: Promise<unknown>, what: string) => Promise.race([p.entered, call.then(() => { throw new Error(`answered before ${what}`); })]);

run('TST-WAL-005: a refund of a closure takes only money that is there, on real Postgres (T-2011)', { timeout: TEST_MS }, () => {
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
    const common = { registry: host.registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, pii, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'payouts.nium': true, 'p2p.enabled': true, 'card.virtual': true }) };
    appOn = (db) => {
      const app = createApp({ ...common, db, identity: new PostgresIdentityRepository(db, pii) });
      // A card's answer waits here for a parked lock, longer than its decision budget.
      (app.services.jit as unknown as { budgetMs: number }).budgetMs = 30_000;
      return app;
    };
    seed = appOn(owner);
  }, 90_000);
  afterAll(async () => { await owner.close(); await appDb.close(); });

  async function member(): Promise<string> {
    const party = uuidv7();
    await new PostgresIdentityRepository(owner, pii).createUser({ partyId: party, phone: `+9725${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`, status: 'active', roles: [], createdAt: NOW.toISOString() });
    const s = await seed.services.kyc.start(party, 'T2', `kyc-${party}`, NOW);
    await dispatch(seed, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${party}`, sessionId: s.sessionId, status: 'approved' }), now: NOW });
    return party;
  }

  /** A payout goes straight to the rail and takes the money for its journal (T-2000); one that cools off takes it for its reserve. */
  type Taker = 'card' | 'transfer' | 'payout' | 'payout that cools off';
  const AMOUNT: Record<Taker, bigint> = { card: 40_000n, transfer: 40_000n, payout: 40_000n, 'payout that cools off': 300_000n };

  async function closing() {
    const party = await member();
    const other = await member();
    const { accounts, ledger, transfers, loads } = seed.services;
    const wallet = await accounts.memberAccount(party, 'wallet', 'ILS');
    const pending = await accounts.memberAccount(party, 'pending', 'ILS');
    const load = async (minor: bigint, pm = 'pm_ok') => {
      const l = await runLoad(loads, { payerPartyId: party, memberPartyId: party, method: 'card', amount: money(minor, 'ILS'), paymentMethodId: pm }, `t2011-load-${rnd()}`, NOW);
      return { key: refundKey(party, l.transfer.id), vendor: (await loads.vendorLoadOf(l.transfer.id))! };
    };
    const close = (db: Database, port?: Partial<FundingPort>): Promise<ClosureView> => {
      const { closure } = appOn(db).services;
      if (port) (closure as unknown as { d: { port: Partial<FundingPort> } }).d.port = port;
      const c = closure.close(party, NOW);
      c.catch(() => undefined);
      return c;
    };
    const send = (db: Database, minor: bigint, key = `t2011-${rnd()}`) => appOn(db).services.p2p.send(party, { toPartyId: other, amount: { minor: minor.toString(), currency: 'ILS' } }, key, NOW);
    const payout = (db: Database, minor: bigint) => appOn(db).services.payouts.request(party, { payee: { iban: IBAN, name: 'Yeshivat Example' }, amount: { minor: minor.toString(), currency: 'ILS' }, reference: 'tuition' }, `t2011-${rnd()}`, NOW, { kind: 'member' });
    /** Whether the other taker got its money; any refusal but for funds is thrown. */
    const refused = (e: unknown): boolean => {
      if ((e as { code?: string }).code === 'INSUFFICIENT_FUNDS') return false;
      throw e;
    };
    const take = async (what: Taker): Promise<(db: Database) => Promise<boolean>> => {
      if (what === 'transfer') return (db) => send(db, AMOUNT.transfer).then((v) => v.state === 'settled', refused);
      if (what === 'payout' || what === 'payout that cools off')
        return (db) =>
          payout(db, AMOUNT[what]).then((v) => {
            const took = v.state !== 'failed';
            if (took) expect(v.state).toBe(what === 'payout' ? 'processing' : 'cooling_off');
            return took;
          }, refused);
      const cardId = (await owner.query<{ id: string }>('select processor_card_id as id from cards.card where party_id = $1', [party])).rows[0]!.id;
      const signed = (host.registry.resolve<CardIssuingPort>('card-issuing', 'IL') as CardIssuingSimulator).authorize(cardId, { amount: { minor: AMOUNT.card, currency: 'ILS' }, merchant: { name: 'Super-Pharm', mcc: '5912', country: 'IL' }, channel: 'pos' });
      return async (db) => {
        const { outcome } = await appOn(db).services.jit.handle(signed.headers, signed.rawBody, NOW);
        if (!outcome!.decision.approve) expect(outcome!.decision.reason).toBe('INSUFFICIENT_FUNDS');
        return outcome!.decision.approve;
      };
    };
    const purse = async () => [-(await ledger.balance(wallet, 'ILS')), -(await ledger.balance(pending, 'ILS'))];
    /** The least an account held after any posting. */
    const least = async (account: string) => -BigInt((await owner.query<{ m: string | null }>('select max(s)::text as m from (select sum(amount_minor) over (order by id) as s from ledger.posting where account_id = $1) x', [account])).rows[0]!.m ?? 0);
    const neverBelowZero = async () => {
      expect(await least(wallet)).toBeGreaterThanOrEqual(0n);
      expect(await least(pending)).toBeGreaterThanOrEqual(0n);
    };
    const refund = async (key: string) => {
      const t = await transfers.byKey(key);
      const j = await owner.query<{ step: string }>('select substr(idempotency_key, length($1) + 2) as step from ledger.journal where transfer_id = $2 order by id', [key, t?.id ?? null]);
      return { state: t?.state, journals: j.rows.map((r) => r.step) };
    };
    const status = async () => (await owner.query<{ s: string }>('select status::text as s from identity.user_account where party_id = $1', [party])).rows[0]!.s;
    return { party, wallet, load, close, send, payout, take, purse, neverBelowZero, refund, status };
  }
  const asked = (vendor: string) => host.simulators.funding.refundCount(vendor);
  const PAID = { state: 'settled', journals: ['hold', 'settle'] };
  const NEVER_SENT = { state: 'cancelled', journals: [] };

  /** Both sides, the second seen waiting for the lock the first holds. */
  async function overlap<A, B>(first: (db: Database) => Promise<A>, lock: Match, second: (db: Database) => Promise<B>, wait: { like: string; event?: string }): Promise<[A, B]> {
    const names = roundNames('t2011', 'first', 'second');
    const p = park('after', lock);
    const a = first(side(appDb, names.first, p));
    a.catch(() => undefined);
    let b: Promise<B> | undefined;
    try {
      await reached(p, a, 'the first had the lock');
      b = second(side(appDb, names.second));
      b.catch(() => undefined);
      await waitForLockWait(owner, { ...wait, waiter: names.second, holder: names.first });
    } finally {
      p.release();
      await Promise.allSettled([a, b]);
    }
    return [await a, await b];
  }
  const ON_WALLET = { like: '%pg_advisory_xact_lock%', event: 'advisory' };

  it.each(['card', 'transfer', 'payout', 'payout that cools off'] as const)('the set-aside has the lock of the wallet and a %s waits: the refund is paid, the other is told there is not enough', async (what) => {
    const m = await closing();
    const l = await m.load(AMOUNT[what]);
    const [view, took] = await overlap(m.close, WALLET_LOCK, await m.take(what), ON_WALLET);
    expect(took).toBe(false);
    expect(view).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
    expect(await m.refund(l.key)).toEqual(PAID);
    expect(asked(l.vendor)).toBe(1);
    expect(await m.purse()).toEqual([0n, 0n]);
    await m.neverBelowZero();
  });

  it.each([['card', 'blocked', 'HOLDS_OUTSTANDING'], ['transfer', 'closed', undefined]] as const)('a %s has the lock of the wallet and the set-aside waits: the other takes the money, no refund is asked for, the closure is %s', async (what, state, reason) => {
    const m = await closing();
    const l = await m.load(AMOUNT[what]);
    const [took, view] = await overlap(await m.take(what), WALLET_LOCK, m.close, ON_WALLET);
    expect(took).toBe(true);
    expect([view.state, view.blockedReason, view.refunds]).toEqual([state, reason, []]);
    expect(await m.refund(l.key)).toEqual(NEVER_SENT);
    expect(asked(l.vendor)).toBe(0);
    expect((await m.purse())[0]).toBe(0n);
    await m.neverBelowZero();
  });

  // T-1925: a payout with no final state refuses the Close before any set-aside, so it never waits for the payout's lock.
  it.each(['payout', 'payout that cools off'] as const)('a %s has the lock of the wallet: a Close is refused at once, with nothing set aside and no refund asked for', async (what) => {
    const m = await closing();
    const l = await m.load(AMOUNT[what]);
    const p = park('after', WALLET_LOCK);
    const a = (await m.take(what))(side(appDb, 't1925-payout', p));
    a.catch(() => undefined);
    try {
      await reached(p, a, 'the payout had the lock');
      const view = await m.close(side(appDb, 't1925-close'));
      expect([view.state, view.blockedReason, view.refunds]).toEqual(['blocked', 'HOLDS_OUTSTANDING', []]);
    } finally {
      p.release();
      await Promise.allSettled([a]);
    }
    expect(await a).toBe(true);
    expect(await m.refund(l.key)).toEqual({ state: undefined, journals: [] });
    expect(asked(l.vendor)).toBe(0);
    expect(await m.status()).toBe('active');
    await m.neverBelowZero();
  });

  it('a payout that goes straight to the rail after the closure read the purse: the refund of the whole load is not sent, what is left goes back at the next Close', async () => {
    const m = await closing();
    const l = await m.load(80_000n);
    const p = park('before', WALLET_LOCK);
    const c = m.close(side(appDb, 't2011-late', p));
    let sent: string;
    try {
      await reached(p, c, 'the set-aside asked for the lock of the wallet');
      const v = await m.payout(appDb, 40_000n);
      expect(v.state).toBe('processing');
      sent = v.id;
    } finally {
      p.release();
      await Promise.allSettled([c]);
    }
    expect(await c).toMatchObject({ state: 'open', refunds: [], balances: [{}, { available: { minor: '40000' }, holds: { minor: '0' } }] });
    expect(await m.refund(l.key)).toEqual(NEVER_SENT);
    expect(asked(l.vendor)).toBe(0);
    // T-1925: what is left goes back once the payout has its end.
    expect(await m.close(appDb)).toMatchObject({ state: 'blocked', blockedReason: 'HOLDS_OUTSTANDING', refunds: [] });
    const { payouts, transfers } = seed.services;
    await payouts.settle((await transfers.get(sent))!, NOW);
    expect(await m.close(appDb)).toMatchObject({ state: 'closed', refunds: [{ amount: { minor: '40000' }, state: 'settled' }] });
    expect(await m.refund(`${l.key}:2`)).toEqual(PAID);
    expect(await m.purse()).toEqual([0n, 0n]);
    await m.neverBelowZero();
  });

  it('a payout asked for while the provider is asked for the refund finds nothing in the purse, and no lock is held meanwhile', async () => {
    const m = await closing();
    const l = await m.load(80_000n);
    const { funding } = host.simulators;
    let answer: unknown;
    const port: Partial<FundingPort> = {
      refund: async (input, key) => {
        // Each of these takes the wallet's lock, the refund's row or the balance rows, and would wait for a lock still held.
        answer = await m.payout(side(appDb, 't2011-meanwhile'), 40_000n).catch((e: unknown) => (e as { code: string }).code);
        await side(appDb, 't2011-locks').transaction(async (tx) => {
          await tx.query(`select 1 from identity.user_account where party_id = $1 for update nowait`, [m.party]);
          await tx.query(`select 1 from ops.transfer where idempotency_key = $1 for update nowait`, [l.key]);
          await tx.query(`select 1 from ops.account_balance where account_id = $1 for update nowait`, [m.wallet]);
          expect((await tx.query<{ got: boolean }>(`select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as got`, [`wallet:${m.wallet}`])).rows[0]!.got).toBe(true);
        });
        return funding.refund(input, key);
      },
    };
    expect(await m.close(appDb, port)).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
    expect(answer).toBe('INSUFFICIENT_FUNDS');
    expect(await m.refund(l.key)).toEqual(PAID);
    await m.neverBelowZero();
  });

  it('two Closes, the second waiting for the lock of the first: one transfer, one set-aside, one refund at the provider, one settle', async () => {
    const m = await closing();
    const l = await m.load(80_000n);
    const both = await overlap(m.close, WALLET_LOCK, m.close, ON_WALLET);
    for (const v of both) expect(['closed', 'refunding']).toContain(v.state);
    expect(await m.close(appDb)).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
    expect(await m.refund(l.key)).toEqual(PAID);
    expect(await m.refund(`${l.key}:2`)).toEqual({ state: undefined, journals: [] });
    expect(asked(l.vendor)).toBe(1);
    expect(await m.purse()).toEqual([0n, 0n]);
  });

  // T-2132: two Closes are both waiting for the provider's answer; the first marks the refund while the second's answer arrives.
  it.each(['UNSUPPORTED_METHOD', 'DECLINED', 'pending'] as const)('two Closes at once with a provider that cannot refund, the second answered %s while the first marks it: one refund, one mark, one case, the amount aside', async (second) => {
    const m = await closing();
    const l = await m.load(80_000n, 'pm_slowrefund');
    const { funding } = host.simulators;
    let asked2 = 0;
    let secondAsked!: () => void;
    let answer!: () => void;
    const atProvider = new Promise<void>((r) => (secondAsked = r));
    const answered = new Promise<void>((r) => (answer = r));
    let firstAsked!: () => void;
    const firstAtProvider = new Promise<void>((r) => (firstAsked = r));
    let answerFirst!: () => void;
    const firstAnswered = new Promise<void>((r) => (answerFirst = r));
    const port: Partial<FundingPort> = {
      refund: async (input, key) => {
        asked2 += 1;
        if (asked2 === 1) {
          firstAsked();
          await firstAnswered;
          throw new FundingError('UNSUPPORTED_METHOD', 'no refunds here');
        }
        secondAsked();
        await answered;
        if (second === 'pending') return funding.refund(input, key);
        throw new FundingError(second, 'no');
      },
      getRefund: (id) => funding.getRefund(id),
    };
    const names = roundNames('t2132', 'first', 'second');
    const marked = park('after', (sql, params) => /insert into ops\.workflow_marker/.test(sql) && params?.[0] === 'closure_refund_by_hand');
    const a = m.close(side(appDb, names.first, marked), port);
    let b: Promise<ClosureView> | undefined;
    try {
      await firstAtProvider;
      b = m.close(side(appDb, names.second), port);
      await atProvider;
      answerFirst();
      await reached(marked, a, 'the first wrote its mark');
      answer();
      await waitForLockWait(owner, { like: '%from ops.transfer where id = $1 for update%', waiter: names.second, holder: names.first });
    } finally {
      answerFirst();
      answer();
      marked.release();
      await Promise.allSettled([a, b]);
    }
    for (const v of [await a, await b!]) expect(v).toMatchObject({ state: 'refunding', refunds: [{ state: 'pending' }] });
    expect(await m.close(appDb, port)).toMatchObject({ state: 'refunding' });
    expect(asked2).toBe(2);
    expect(await m.refund(l.key)).toEqual({ state: 'submitted', journals: ['hold'] });
    expect(await m.refund(`${l.key}:2`)).toEqual({ state: undefined, journals: [] });
    const counts = await owner.query<{ flagged: string | null; marks: number; cases: number }>(
      `select (select (payload->>'providerHasRefund') from ops.case where kind = 'closure_refund_by_hand' and payload->>'partyId' = $2) as flagged, (select count(*)::int from ops.workflow_marker w join ops.transfer t on t.id = w.subject_id where w.kind = 'closure_refund_by_hand' and t.idempotency_key = $1) as marks,
              (select count(*)::int from ops.case where kind = 'closure_refund_by_hand' and payload->>'partyId' = $2) as cases`,
      [l.key, m.party],
    );
    expect(counts.rows[0]).toEqual({ flagged: second === 'pending' ? 'true' : null, marks: 1, cases: 1 });
    expect(await m.purse()).toEqual([0n, 80_000n]);
    expect(await m.status()).toBe('active');
  });

  it('three Closes and a read at once, none parked, all answer, and each load is refunded once', async () => {
    for (let i = 0; i < 6; i += 1) {
      const m = await closing();
      const loads = [await m.load(30_000n), await m.load(50_000n)];
      const app = appOn(side(appDb, 't2011-read'));
      const all = await Promise.allSettled([m.close(side(appDb, 't2011-a')), m.close(side(appDb, 't2011-b')), app.services.closure.status(m.party, NOW), m.close(side(appDb, 't2011-c'))]);
      expect(all.map((r) => r.status === 'rejected' ? String(r.reason) : 'answered')).toEqual(Array(4).fill('answered'));
      expect(await m.close(appDb)).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }, { state: 'settled' }] });
      for (const l of loads) {
        expect(await m.refund(l.key)).toEqual(PAID);
        expect(asked(l.vendor)).toBe(1);
      }
      expect(await m.purse()).toEqual([0n, 0n]);
      await m.neverBelowZero();
    }
  });

  it.each(['settle', 'return'] as const)('the settle and the return of one refund at once: the %s has the row first and is the one that is posted', async (first) => {
    const m = await closing();
    const l = await m.load(80_000n, 'pm_slowrefund');
    expect((await m.close(appDb)).state).toBe('refunding');
    const { funding } = host.simulators;
    const saying = (status: Refund['status']): Partial<FundingPort> => ({ getRefund: async (id) => ({ ...(await funding.getRefund(id)), status, ...(status === 'failed' ? { failureCode: 'REFUND_REFUSED' } : {}) }) });
    const [settle, giveBack] = [(db: Database) => m.close(db, saying('succeeded')), (db: Database) => m.close(db, saying('failed'))];
    const [one, two] = first === 'settle' ? [settle, giveBack] : [giveBack, settle];
    await overlap(one, REFUND_ROW, two, { like: '%from ops.transfer where id = $1 for update%' });
    expect(await m.refund(l.key)).toEqual(first === 'settle' ? PAID : { state: 'failed', journals: ['hold', 'hold:reversal'] });
    expect(await m.purse()).toEqual([first === 'settle' ? 0n : 80_000n, 0n]);
    expect(await m.status()).toBe(first === 'settle' ? 'closed' : 'active');
    await m.neverBelowZero();
  });

  // One Close read an empty purse and stands before its closing transaction when a load comes in; a second Close sets that load's refund aside.
  it.each(['set-aside', 'closing transaction'] as const)('the %s has the balance rows and the other waits: the account is never closed with money aside', async (first) => {
    const m = await closing();
    const names = roundNames('t2011', 'closing', 'refunding');
    const begun = park('before', CLOSURE_USER);
    const locked = park('after', CLOSURE_BALANCES);
    const written = park('after', (sql, params) => /insert into ops\.account_balance/.test(sql) && params?.[0] === m.wallet);
    const c = m.close(side(appDb, names.closing, begun, ...(first === 'set-aside' ? [] : [locked])));
    let r: Promise<ClosureView> | undefined;
    let l: Awaited<ReturnType<typeof m.load>>;
    try {
      await reached(begun, c, 'the closing transaction');
      // A slow refund: its amount still stands aside when both have answered.
      l = await m.load(80_000n, 'pm_slowrefund');
      if (first === 'set-aside') {
        r = m.close(side(appDb, names.refunding, written));
        await reached(written, r, 'the set-aside wrote the balance');
        begun.release();
        await waitForLockWait(owner, { like: '%ops.account_balance%for share%', waiter: names.closing, holder: names.refunding });
      } else {
        begun.release();
        await reached(locked, c, 'the closure had the balance rows');
        r = m.close(side(appDb, names.refunding));
        await waitForLockWait(owner, { like: '%insert into ops.account_balance%', waiter: names.refunding, holder: names.closing });
      }
    } finally {
      for (const x of [begun, locked, written]) x.release();
      await Promise.allSettled([c, r]);
    }
    expect((await c).state).toBe(first === 'set-aside' ? 'refunding' : 'open');
    expect(await r).toMatchObject({ state: 'refunding' });
    expect(await m.status()).toBe('active');
    expect(await m.purse()).toEqual([0n, 80_000n]);
    const id = (await owner.query<{ id: string }>(`select x.external_id as id from ops.external_ref x join ops.transfer t on t.id = x.entity_id where x.entity_type = 'refund' and t.idempotency_key = $1`, [l.key])).rows[0]!.id;
    host.simulators.funding.settleRefund(id);
    expect(await m.close(appDb)).toMatchObject({ state: 'closed' });
    expect(await m.refund(l.key)).toEqual(PAID);
    expect(await m.purse()).toEqual([0n, 0n]);
  });

  it('two Closes, a transfer, a card and a load of one purse at once, none parked: all answer and nothing is below zero', async () => {
    for (let i = 0; i < 6; i += 1) {
      const m = await closing();
      await m.load(60_000n);
      const card = await m.take('card');
      const all = await Promise.allSettled([m.close(side(appDb, 't2011-many-a')), m.send(side(appDb, 't2011-many-s'), 25_000n).catch((e: unknown) => (e as { code: string }).code), card(side(appDb, 't2011-many-c')), m.load(10_000n).catch((e: unknown) => (e as { code: string }).code), m.close(side(appDb, 't2011-many-b'))]);
      expect(all.map((r) => r.status === 'rejected' ? String(r.reason) : 'answered')).toEqual(Array(5).fill('answered'));
      await m.neverBelowZero();
      const after = await m.close(appDb);
      expect(await m.status()).toBe(after.state === 'closed' ? 'closed' : 'active');
      if (after.state === 'closed') expect(await m.purse()).toEqual([0n, 0n]);
    }
  });

  /** Finance at one refund paid by hand (T-2133), as one process sees it. */
  const finance = (db: Database) => {
    const app = approvalsAsGiven(appOn(db));
    return new ClosureRefunds({ db, approvals: app.services.approvals, audit: app.services.audit, closure: app.services.closure, transfers: app.services.transfers, market: 'IL' });
  };
  const staff = (): FinanceActor => ({ partyId: uuidv7(), role: 'finance', subject: `finance-${rnd()}` });
  const PAID_BY_HAND = { outcome: 'paid', reference: 'FT 26344/2', paidOn: '2026-12-10' };
  const REFUND_LOCK: Match = (sql) => sql === 'select 1 from ops.transfer where id = $1 for update';
  const ON_REFUND = { like: '%from ops.transfer where id = $1 for update%' };
  const outcome = (p: Promise<HandSettlement>): Promise<string> => p.then((v) => v.status, (e: unknown) => (e as { code: string }).code);
  /** A member whose Close met a provider that cannot refund: one refund, to be paid by hand. */
  async function byHand() {
    const m = await closing();
    const l = await m.load(80_000n);
    expect((await m.close(appDb, { refund: async () => Promise.reject(new FundingError('UNSUPPORTED_METHOD', 'no refunds here')) })).state).toBe('refunding');
    const id = (await seed.services.transfers.byKey(l.key))!.id;
    const ends = async () => ({
      ...(await m.refund(l.key)),
      requests: (await owner.query<{ s: string }>(`select status as s from ops.approval_request where kind = 'closure_refund' and payload->>'transferId' = $1 order by created_at, id`, [id])).rows.map((r) => r.s),
      audits: (await owner.query<{ a: string }>('select action as a from audit.entry where subject = $1 order by seq', [`transfer:${id}`])).rows.map((r) => r.a),
    });
    return { m, id, ends };
  }

  it('two proposals for one refund at once, the second waiting for the first: one is open, the other is refused', async () => {
    const { id, ends } = await byHand();
    const [a, b] = await overlap((db) => outcome(finance(db).propose(id, PAID_BY_HAND, `t2133-${rnd()}`, staff(), NOW)), REFUND_LOCK, (db) => outcome(finance(db).propose(id, PAID_BY_HAND, `t2133-${rnd()}`, staff(), NOW)), ON_REFUND);
    expect([a, b]).toEqual(['awaiting_second_approval', 'IDEMPOTENCY_CONFLICT']);
    expect(await ends()).toMatchObject({ requests: ['awaiting_second_approval'], audits: ['closure_refund.propose'] });
  });

  it('one key used for two refunds at once: the second waits for the first and is refused', async () => {
    const [one, two] = [await byHand(), await byHand()];
    const key = `t2133-${rnd()}`;
    const keyLock: Match = (_sql, params) => String(params?.[0]).startsWith('closure-refund:');
    const [a, b] = await overlap((db) => outcome(finance(db).propose(one.id, PAID_BY_HAND, key, staff(), NOW)), keyLock, (db) => outcome(finance(db).propose(two.id, PAID_BY_HAND, key, staff(), NOW)), ON_WALLET);
    expect([a, b]).toEqual(['awaiting_second_approval', 'IDEMPOTENCY_CONFLICT']);
    expect(await two.ends()).toMatchObject({ requests: [], audits: [] });
  });

  it.each([
    ['approval', 'approval', 'paid'],
    ['approval', 'rejection', 'paid'],
    ['rejection', 'approval', 'paid'],
    ['approval', 'approval', 'not_paid'],
    ['approval', 'rejection', 'not_paid'],
    ['rejection', 'approval', 'not_paid'],
  ] as const)('%s first and %s second, of one proposal at once (%s): one end, one journal', async (first, second, how) => {
    const { m, id, ends } = await byHand();
    const p = await finance(appDb).propose(id, how === 'paid' ? PAID_BY_HAND : { outcome: how }, `t2133-${rnd()}`, staff(), NOW);
    const decide = (what: 'approval' | 'rejection') => (db: Database) => outcome(what === 'approval' ? finance(db).approve(id, p.id, staff(), NOW) : finance(db).reject(id, p.id, 'not at the bank', staff(), NOW));
    const [a, b] = await overlap(decide(first), REFUND_LOCK, decide(second), ON_REFUND);
    expect([a, b]).toEqual([first === 'approval' ? 'approved' : 'rejected', 'IDEMPOTENCY_CONFLICT']);
    const approved = first === 'approval';
    expect(await ends()).toEqual({
      state: !approved ? 'submitted' : how === 'paid' ? 'settled' : 'failed',
      journals: !approved ? ['hold'] : how === 'paid' ? ['hold', 'settle'] : ['hold', 'hold:reversal'],
      requests: [approved ? 'approved' : 'rejected'],
      audits: ['closure_refund.propose', approved ? 'closure_refund.approve' : 'closure_refund.reject'],
    });
    expect(await m.purse()).toEqual(!approved ? [0n, 80_000n] : how === 'paid' ? [0n, 0n] : [80_000n, 0n]);
    expect(await m.status()).toBe(approved && how === 'paid' ? 'closed' : 'active');
    await m.neverBelowZero();
  });

  // T-2230: a second Close read the refund as unmarked before the mark was made. It writes its call down under the refund's row, where an approval
  // reads it.
  it.each([
    ['call', 'paid'],
    ['call', 'not_paid'],
    ['approval', 'paid'],
    ['approval', 'not_paid'],
  ] as const)("a call's record and finance's approval at once, the %s first (%s): one of them wins and the money leaves once", async (first, how) => {
    const m = await closing();
    const l = await m.load(80_000n);
    const { funding } = host.simulators;
    const names = roundNames('t2230', 'call', 'approval');
    const before = park('before', REFUND_ROW);
    const recorded = park('after', REFUND_ROW);
    const decided = park('after', REFUND_LOCK);
    let answerNow!: () => void;
    const answerable = new Promise<void>((r) => (answerNow = r));
    let askedNow!: () => void;
    const providerAsked = new Promise<void>((r) => (askedNow = r));
    const second: Partial<FundingPort> = {
      refund: async (input, key) => {
        askedNow();
        await answerable;
        return funding.refund(input, key);
      },
    };
    let b: Promise<ClosureView> | undefined;
    const port: Partial<FundingPort> = {
      refund: async () => {
        b = m.close(side(appDb, names.call, before, ...(first === 'call' ? [recorded] : [])), second);
        await reached(before, Promise.race([b, providerAsked]), "the second took the refund's row");
        throw new FundingError('UNSUPPORTED_METHOD', 'no refunds here');
      },
    };
    let a: Promise<string> | undefined;
    try {
      expect((await m.close(appDb, port)).state).toBe('refunding');
      const id = (await seed.services.transfers.byKey(l.key))!.id;
      const p = await finance(appDb).propose(id, how === 'paid' ? PAID_BY_HAND : { outcome: how }, `t2230-${rnd()}`, staff(), NOW);
      const approve = () => outcome(finance(side(appDb, names.approval, ...(first === 'approval' ? [decided] : []))).approve(id, p.id, staff(), NOW));
      if (first === 'call') {
        before.release();
        await reached(recorded, b!, 'the call was written down');
        a = approve();
        await waitForLockWait(owner, { ...ON_REFUND, waiter: names.approval, holder: names.call });
        recorded.release();
      } else {
        a = approve();
        await reached(decided, a, 'the approval had the refund');
        before.release();
        await waitForLockWait(owner, { ...ON_REFUND, waiter: names.call, holder: names.approval });
        decided.release();
      }
      expect(await a).toBe(first === 'call' ? 'IDEMPOTENCY_CONFLICT' : 'approved');
    } finally {
      for (const x of [before, recorded, decided]) x.release();
      answerNow();
      await Promise.allSettled([a, b]);
    }
    await b;
    const byProvider = first === 'call' || how === 'not_paid';
    expect(asked(l.vendor)).toBe(byProvider ? 1 : 0);
    expect(await m.refund(l.key)).toEqual(first === 'call' || how === 'paid' ? PAID : { state: 'failed', journals: ['hold', 'hold:reversal'] });
    expect(await m.refund(`${l.key}:2`)).toEqual(first === 'approval' && how === 'not_paid' ? PAID : { state: undefined, journals: [] });
    expect(await m.purse()).toEqual([0n, 0n]);
    await m.neverBelowZero();
  });
});
