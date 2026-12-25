// TST-CRD-003, settlement (T-0410): the processor's clearing for an approved authorisation ends its hold
// once, however often it arrives: pending gives back what was held, partner_settlement takes what was
// claimed, and the difference comes from or goes back to the purse that paid. A converted hold (T-0409)
// clears in the authorisation currency at the hold's own rate. A hold nobody clears within 7 days is
// released to the purse that paid, markup and all: the member pays the conversion only on what was spent
// (ADR-016, T-0411).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7, type Currency } from '@zuz/domain';
import { LedgerCorrections } from '../approvals/ledger-correction.ts';
import type { Database } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { type CardIssuingPort, type CardIssuingSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { provisionAuthorisationSystemAccounts } from '../ledger/accounts.ts';
import { holdKey } from './jit.ts';
import { CardSettlementService, endKey, HOLD_RELEASE_MS, lateKey } from './settlement.ts';
import { approvalsAsGiven } from '../test-approvals.ts';

let db: TestDatabase;
let app: App;
let sim: CardIssuingSimulator;
const NOW = new Date('2026-11-01T09:00:00Z');
let now = NOW;
const MERCHANT = { name: 'Super-Pharm', mcc: '5912', country: 'IL' };

interface Member {
  card: string;
  wallet: Record<Currency, string>;
  pending: Record<Currency, string>;
}
let noa: Member;
let ari: Member;

/** What the member sees in an account (wallet and pending are credit-normal). */
const held = async (account: string, currency: Currency) => -(await app.services.ledger.balance(account, currency));
const partner = async (currency: Currency) => app.services.ledger.balance(await app.services.accounts.systemAccount('partner_settlement', currency), currency);
const feeIncome = async (currency: Currency) => -(await app.services.ledger.balance(await app.services.accounts.systemAccount('fee_income', currency), currency));

async function member(name: string): Promise<Member> {
  const party = uuidv7(NOW);
  const s = await app.services.kyc.start(party, 'T2', `kyc-${name}`, NOW);
  await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${name}`, sessionId: s.sessionId, status: 'approved' }), now: NOW });
  const card = (await db.query<{ processor_card_id: string }>(`select processor_card_id from cards.card where party_id = $1`, [party])).rows[0]!.processor_card_id;
  const acct = (type: 'wallet' | 'pending', c: Currency) => app.services.accounts.memberAccount(party, type, c);
  return { card, wallet: { ILS: await acct('wallet', 'ILS'), USD: await acct('wallet', 'USD') }, pending: { ILS: await acct('pending', 'ILS'), USD: await acct('pending', 'USD') } };
}

async function load(account: string, currency: Currency, minor: bigint, key: string) {
  const p = await app.services.accounts.systemAccount('partner_settlement', currency);
  await app.services.ledger.post({ idempotencyKey: key, kind: 'load', postings: [{ accountId: p, currency, amountMinor: minor }, { accountId: account, currency, amountMinor: -minor }] });
}

async function authorize(m: Member, minor: bigint, currency: Currency): Promise<string> {
  const signed = sim.authorize(m.card, { amount: { minor, currency }, merchant: MERCHANT, channel: 'pos' });
  const r = await dispatch(app, { method: 'POST', url: '/v1/jit/card-authorizations', headers: signed.headers, rawBody: signed.rawBody, now });
  expect(r.body).toMatchObject({ result: 'APPROVED' });
  return (JSON.parse(signed.rawBody) as { authId: string }).authId;
}

const clear = (authId: string, minor: bigint, currency: Currency, eventId?: string) => {
  const signed = sim.clear(authId, { minor, currency }, eventId);
  return dispatch(app, { method: 'POST', url: '/v1/hooks/card-issuing', headers: signed.headers, rawBody: signed.rawBody, now });
};

const journals = async (authId: string) =>
  (await db.query<{ idempotency_key: string; kind: string }>(`select idempotency_key, kind from ledger.journal where idempotency_key like $1 order by idempotency_key`, [`${holdKey(authId)}%`])).rows;

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost();
  sim = host.registry.resolve<CardIssuingPort>('card-issuing', 'IL') as CardIssuingSimulator;
  app = approvalsAsGiven(createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags: new StaticFlags(undefined, { 'card.virtual': true }) }));
  noa = await member('noa');
  ari = await member('ari');
  await load(noa.wallet.ILS, 'ILS', 50_000n, 'load:noa');
  await load(ari.wallet.ILS, 'ILS', 50_000n, 'load:ari');
  await app.services.rates.publishFromPort('USD/ILS', 3_700_000n, NOW);
  await provisionAuthorisationSystemAccounts(db); // T-0413: a converted authorisation only reads these
}, 60_000);
afterAll(async () => db.close());

describe('clearing (TST-CRD-003)', () => {
  it('moves the hold pending → partner_settlement once, however often the processor sends it', async () => {
    const wallet = await held(noa.wallet.ILS, 'ILS');
    const owed = await partner('ILS');
    const authId = await authorize(noa, 1_800n, 'ILS');
    expect(await held(noa.pending.ILS, 'ILS')).toBe(1_800n);

    expect(await clear(authId, 1_800n, 'ILS')).toMatchObject({ status: 200, body: { duplicate: false } });
    expect(await clear(authId, 1_800n, 'ILS')).toMatchObject({ status: 200, body: { duplicate: true } });
    // The processor resends under a new event id: the hold already ended, nothing moves.
    expect(await clear(authId, 1_800n, 'ILS', `clr_${authId}_again`)).toMatchObject({ status: 200 });

    expect(await held(noa.pending.ILS, 'ILS')).toBe(0n);
    expect(await held(noa.wallet.ILS, 'ILS')).toBe(wallet - 1_800n);
    expect(await partner('ILS')).toBe(owed - 1_800n);
    expect(await journals(authId)).toEqual([{ idempotency_key: holdKey(authId), kind: 'auth_hold' }, { idempotency_key: endKey(authId), kind: 'card_clearing' }]);
  });

  it('a clearing above the hold draws the difference from the wallet; below it gives the rest back', async () => {
    const wallet = await held(noa.wallet.ILS, 'ILS');
    const tip = await authorize(noa, 1_000n, 'ILS');
    await clear(tip, 1_200n, 'ILS'); // a restaurant tip
    expect(await held(noa.wallet.ILS, 'ILS')).toBe(wallet - 1_200n);

    const fuel = await authorize(noa, 1_000n, 'ILS');
    await clear(fuel, 700n, 'ILS');
    expect(await held(noa.wallet.ILS, 'ILS')).toBe(wallet - 1_900n);
    expect(await held(noa.pending.ILS, 'ILS')).toBe(0n);
  });

  it('a converted hold clears in dollars: more claimed converts with the markup; less costs what the cleared amount costs (T-0411)', async () => {
    const shekels = await held(ari.wallet.ILS, 'ILS');
    const fees = await feeIncome('ILS');
    const owed = await partner('USD');
    const over = await authorize(ari, 5_000n, 'USD'); // $50 × 3.70 = ₪185.00 + ₪1.39 at 75 bps
    expect(await held(ari.wallet.ILS, 'ILS')).toBe(shekels - 18_639n);
    await clear(over, 5_200n, 'USD'); // $2 more: ₪7.40 + ₪0.06 (5.55 rounds up)
    expect(await held(ari.wallet.ILS, 'ILS')).toBe(shekels - 18_639n - 746n);
    expect(await feeIncome('ILS')).toBe(fees + 139n + 6n);
    expect(await held(ari.pending.USD, 'USD')).toBe(0n);
    expect(await partner('USD')).toBe(owed - 5_200n);

    const under = await authorize(ari, 5_000n, 'USD');
    // $45 costs ₪166.50 + ₪1.25 at 75 bps (1.24875 rounds up): of the ₪186.39 held, ₪18.64 goes back, ₪0.14 of it markup.
    await clear(under, 4_500n, 'USD');
    expect(await held(ari.wallet.ILS, 'ILS')).toBe(shekels - 18_639n - 746n - 16_775n); // the $45 cost ₪167.75 in all
    expect(await feeIncome('ILS')).toBe(fees + 139n + 6n + 125n);
    expect(await held(ari.pending.USD, 'USD')).toBe(0n);
  });

  it('a clearing in another currency, or for an authorisation never held, ends nothing and stays pending for replay', async () => {
    const authId = await authorize(noa, 300n, 'ILS');
    await clear(authId, 300n, 'USD');
    await clear('auth_unknown', 300n, 'ILS');
    expect(await journals(authId)).toEqual([{ idempotency_key: holdKey(authId), kind: 'auth_hold' }]);
    const failed = await db.query<{ event_id: string; processed_at: Date | null; error: string }>(`select event_id, processed_at, error from ops.inbound_event where provider = 'card-issuing' and event_id = any($1::text[]) order by event_id`, [[`clr_${authId}`, 'clr_auth_unknown']]);
    expect(failed.rows).toEqual([
      { event_id: `clr_${authId}`, processed_at: null, error: 'A clearing settles in the authorisation currency' },
      { event_id: 'clr_auth_unknown', processed_at: null, error: 'No hold for authorisation auth_unknown' },
    ]);
    // The processor's corrected event in shekels ends the hold.
    await clear(authId, 300n, 'ILS', `clr_${authId}_ils`);
    expect((await journals(authId)).map((j) => j.kind)).toEqual(['auth_hold', 'card_clearing']);
  });
});

describe('release after 7 days (TST-CRD-003)', () => {
  it('releases an unclaimed hold to the wallet once; a clearing that comes later draws from the wallet', async () => {
    now = NOW;
    const wallet = await held(noa.wallet.ILS, 'ILS');
    const authId = await authorize(noa, 500n, 'ILS');
    // Not yet due a second before 7 days.
    expect((await app.services.settlement.releaseExpired(new Date(NOW.getTime() + HOLD_RELEASE_MS - 1_000))).released).toBe(0);

    now = new Date(NOW.getTime() + HOLD_RELEASE_MS + 60_000);
    const r = await app.services.settlement.releaseExpired(now);
    expect(r).toMatchObject({ released: 1, errors: [] });
    expect(r.oldestOpenMs).toBeLessThan(HOLD_RELEASE_MS);
    expect((await app.services.settlement.releaseExpired(now)).released).toBe(0);
    expect(await held(noa.wallet.ILS, 'ILS')).toBe(wallet);
    expect(await held(noa.pending.ILS, 'ILS')).toBe(0n);

    // Late presentment: the merchant claims after the release; the whole amount comes from the wallet, once.
    await clear(authId, 500n, 'ILS');
    await clear(authId, 500n, 'ILS', `clr_${authId}_again`);
    expect(await held(noa.wallet.ILS, 'ILS')).toBe(wallet - 500n);
    expect(await held(noa.pending.ILS, 'ILS')).toBe(0n);
    expect(await journals(authId)).toEqual([
      { idempotency_key: holdKey(authId), kind: 'auth_hold' },
      { idempotency_key: endKey(authId), kind: 'auth_release' },
      { idempotency_key: lateKey(authId), kind: 'card_clearing' },
    ]);
  });

  it('a cleared hold is never released', async () => {
    now = NOW;
    const authId = await authorize(noa, 400n, 'ILS');
    await clear(authId, 400n, 'ILS');
    now = new Date(NOW.getTime() + HOLD_RELEASE_MS + 120_000);
    await app.services.settlement.releaseExpired(now);
    expect(await journals(authId)).toEqual([{ idempotency_key: holdKey(authId), kind: 'auth_hold' }, { idempotency_key: endKey(authId), kind: 'card_clearing' }]);
  });

  it('a converted hold released unspent goes back to the purse that paid whole, markup included (T-0411)', async () => {
    now = NOW;
    const shekels = await held(ari.wallet.ILS, 'ILS');
    const fees = await feeIncome('ILS');
    await authorize(ari, 1_000n, 'USD'); // $10 × 3.70 = ₪37.00 + ₪0.28
    expect(await held(ari.wallet.ILS, 'ILS')).toBe(shekels - 3_728n);
    now = new Date(NOW.getTime() + HOLD_RELEASE_MS + 180_000);
    expect((await app.services.settlement.releaseExpired(now)).released).toBe(1);
    expect(await held(ari.wallet.ILS, 'ILS')).toBe(shekels);
    expect(await held(ari.pending.USD, 'USD')).toBe(0n);
    expect(await feeIncome('ILS')).toBe(fees);
  });
});

const FINANCE = [uuidv7(), uuidv7(), uuidv7()] as const;
const finance = (i: 0 | 1 | 2) => ({ partyId: FINANCE[i], role: 'finance' });
const corrections = (over: Database = db) => new LedgerCorrections(over, app.services.approvals, over === db ? app.services.ledger : new PostgresLedger(over), app.services.audit);
const holdJournal = async (authId: string) => (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [holdKey(authId)])).rows[0]!.id;
const reversals = async (authId: string) => (await db.query('select 1 from ledger.journal where reverses_id = $1', [await holdJournal(authId)])).rows.length;
/** A correction of the hold, proposed and given its first approval: the second approval executes it. */
async function proposeCorrection(authId: string): Promise<string> {
  const c = await corrections().propose({ journalId: await holdJournal(authId), reason: 'posted in error', idempotencyKey: `corr-${authId}` }, finance(0), now);
  await corrections().approve(c.id, finance(1), now);
  return c.id;
}
const correct = async (authId: string) => corrections().approve(await proposeCorrection(authId), finance(2), now);
const clearingEvent = (authId: string, minor: string, currency: Currency) => ({ provider: 'card-issuing', eventId: `clr_${authId}_direct`, receivedAt: now.toISOString(), signatureOk: true, payload: { eventId: `clr_${authId}_direct`, type: 'authorization.cleared', authId, amount: { minor, currency } } });
/** A database on which `first` commits after the caller's earlier reads and before its next transaction. */
function preceded(first: () => Promise<unknown>): Database {
  let pending: (() => Promise<unknown>) | undefined = first;
  return {
    query: (t, p) => db.query(t, p),
    transaction: async (fn) => {
      const run = pending;
      pending = undefined;
      await run?.();
      return db.transaction(fn);
    },
  };
}
/** Each authorisation gets its own minute, clear of the card's per-minute velocity control. */
let minutes = 0;
const fresh = () => new Date(NOW.getTime() + ++minutes * 61_000);
const settlementOn = (over: Database) => new CardSettlementService(over, new PostgresLedger(over), new AccountService(over, new PostgresLedger(over)));
const later = (from: Date) => new Date(from.getTime() + HOLD_RELEASE_MS + 60_000);

describe('a corrected hold is over (TST-CRD-003, T-1899)', () => {
  beforeAll(async () => {
    await load(noa.wallet.ILS, 'ILS', 500_000n, 'load:noa:corrected');
    await load(ari.wallet.ILS, 'ILS', 2_000_000n, 'load:ari:corrected');
  });

  it('is not released after 7 days, gives the held amount back once, and is not the oldest open hold', async () => {
    now = fresh();
    await app.services.settlement.releaseExpired(later(now));
    const wallet = await held(noa.wallet.ILS, 'ILS');
    const authId = await authorize(noa, 900n, 'ILS');
    await correct(authId);
    expect(await held(noa.wallet.ILS, 'ILS')).toBe(wallet);

    expect(await app.services.settlement.releaseExpired(later(now))).toEqual({ released: 0, errors: [], oldestOpenMs: 0 });
    expect(await held(noa.wallet.ILS, 'ILS')).toBe(wallet);
    expect(await held(noa.pending.ILS, 'ILS')).toBe(0n);
    expect(await journals(authId)).toEqual([{ idempotency_key: holdKey(authId), kind: 'auth_hold' }]);
  });

  it('takes no place in the release sweep\'s batch', async () => {
    now = fresh();
    const corrected = await authorize(noa, 100n, 'ILS');
    await correct(corrected);
    now = fresh();
    const open = await authorize(noa, 100n, 'ILS');
    expect(await app.services.settlement.releaseExpired(later(now), 1)).toMatchObject({ released: 1, errors: [] });
    expect((await journals(open)).map((j) => j.kind)).toEqual(['auth_hold', 'auth_release']);
  });

  it('a clearing after it charges the purse the whole claim once, however often the event arrives', async () => {
    now = fresh();
    const wallet = await held(noa.wallet.ILS, 'ILS');
    const owed = await partner('ILS');
    const authId = await authorize(noa, 1_000n, 'ILS');
    await correct(authId);

    expect(await clear(authId, 1_300n, 'ILS')).toMatchObject({ status: 200, body: { duplicate: false } });
    await clear(authId, 1_300n, 'ILS');
    await clear(authId, 1_300n, 'ILS', `clr_${authId}_again`);
    expect(await held(noa.wallet.ILS, 'ILS')).toBe(wallet - 1_300n);
    expect(await held(noa.pending.ILS, 'ILS')).toBe(0n);
    expect(await partner('ILS')).toBe(owed - 1_300n);
    expect(await journals(authId)).toEqual([{ idempotency_key: holdKey(authId), kind: 'auth_hold' }, { idempotency_key: lateKey(authId), kind: 'card_clearing' }]);
  });

  it('a late clearing of a corrected converted hold converts the whole claim at the hold rate and markup, once', async () => {
    now = fresh();
    const shekels = await held(ari.wallet.ILS, 'ILS');
    const fees = await feeIncome('ILS');
    const owed = await partner('USD');
    const authId = await authorize(ari, 8_000n, 'USD');
    await correct(authId);
    expect(await held(ari.wallet.ILS, 'ILS')).toBe(shekels);

    await clear(authId, 12_000n, 'USD'); // $120 × 3.70 = ₪444.00 + ₪3.33 at 75 bps
    await clear(authId, 12_000n, 'USD', `clr_${authId}_again`);
    expect(await held(ari.wallet.ILS, 'ILS')).toBe(shekels - 44_733n);
    expect(await feeIncome('ILS')).toBe(fees + 333n);
    expect(await held(ari.pending.USD, 'USD')).toBe(0n);
    expect(await partner('USD')).toBe(owed - 12_000n);
  });

  it('the same clearing applied twice at once answers one journal, on an open hold and on a corrected one', async () => {
    now = fresh();
    for (const corrected of [false, true]) {
      const authId = await authorize(noa, 700n, 'ILS');
      if (corrected) await correct(authId);
      const event = clearingEvent(authId, '700', 'ILS');
      const [a, b] = await Promise.all([app.services.settlement.applyClearing(event, now), app.services.settlement.applyClearing(event, now)]);
      expect(a).toEqual(b);
      expect(a.late).toBe(corrected);
    }
  });

  it('a clearing reads what ended the hold in its posting transaction: a correction committed just before it makes it late', async () => {
    now = fresh();
    const wallet = await held(noa.wallet.ILS, 'ILS');
    const authId = await authorize(noa, 600n, 'ILS');
    const id = await proposeCorrection(authId);
    const r = await settlementOn(preceded(() => corrections().approve(id, finance(2), now))).applyClearing(clearingEvent(authId, '600', 'ILS'), now);
    expect(r.late).toBe(true);
    expect(await held(noa.wallet.ILS, 'ILS')).toBe(wallet - 600n);
    expect(await held(noa.pending.ILS, 'ILS')).toBe(0n);
  });

  it('a release reads what ended the hold in its posting transaction: a correction committed just before it releases nothing', async () => {
    now = fresh();
    const wallet = await held(noa.wallet.ILS, 'ILS');
    const authId = await authorize(noa, 650n, 'ILS');
    const id = await proposeCorrection(authId);
    expect(await settlementOn(preceded(() => corrections().approve(id, finance(2), now))).releaseExpired(later(now))).toMatchObject({ released: 0, errors: [] });
    expect(await held(noa.wallet.ILS, 'ILS')).toBe(wallet);
    expect(await held(noa.pending.ILS, 'ILS')).toBe(0n);
  });

  it('a correction reads what ended the hold in its posting transaction: a clearing or a release committed just before it refuses it', async () => {
    now = fresh();
    for (const end of ['clearing', 'release'] as const) {
      const wallet = await held(noa.wallet.ILS, 'ILS');
      const authId = await authorize(noa, 550n, 'ILS');
      const id = await proposeCorrection(authId);
      const first = () => (end === 'clearing' ? app.services.settlement.applyClearing(clearingEvent(authId, '550', 'ILS'), now) : app.services.settlement.releaseExpired(later(now)));
      await expect(corrections(preceded(first)).approve(id, finance(2), now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await reversals(authId)).toBe(0);
      expect(await held(noa.wallet.ILS, 'ILS')).toBe(end === 'clearing' ? wallet - 550n : wallet);
      expect(await held(noa.pending.ILS, 'ILS')).toBe(0n);
    }
  });

  it('each writer takes the hold\'s lock in its posting transaction, ahead of what it reads and writes', async () => {
    const transactions: string[][] = [];
    const recording: Database = {
      query: (t, p) => db.query(t, p),
      transaction: (fn) =>
        db.transaction((tx) => {
          const log: string[] = [];
          transactions.push(log);
          return fn({ query: <R,>(t: string, p?: readonly unknown[]) => (log.push(t), tx.query<R>(t, p)) });
        }),
    };
    const writers: ((authId: string) => Promise<unknown>)[] = [
      (authId) => settlementOn(recording).applyClearing(clearingEvent(authId, '100', 'ILS'), now),
      () => settlementOn(recording).releaseExpired(later(now)),
      async (authId) => corrections(recording).approve(await proposeCorrection(authId), finance(2), now),
      // The correction that puts a corrected release back in force.
      async (authId) => {
        await app.services.settlement.releaseExpired(later(now));
        const out = (await correctJournal((await endJournal(authId))!)).reversal!.journalId;
        const c = await corrections().propose({ journalId: out, reason: 'posted in error', idempotencyKey: `back-${authId}` }, finance(0), now);
        await corrections().approve(c.id, finance(1), now);
        transactions.length = 0;
        await corrections(recording).approve(c.id, finance(2), now);
      },
    ];
    for (const write of writers) {
      now = fresh();
      const authId = await authorize(noa, 100n, 'ILS');
      transactions.length = 0;
      await write(authId);
      const posting = transactions.filter((log) => log.some((t) => t.includes('insert into ledger.journal')));
      expect(posting).toHaveLength(1);
      // A correction posts in a savepoint of the transaction that records its approval (T-2150): the posting starts there.
      const from = Math.max(0, posting[0]!.indexOf('savepoint ledger_posting'));
      const at = (needle: string) => posting[0]!.slice(from).findIndex((t) => t.includes(needle));
      expect(at("hashtextextended('card-hold:'")).toBeGreaterThan(-1);
      // The one statement of the posting ahead of the lock is the ledger's replay check of the writer's own key.
      expect(at("hashtextextended('card-hold:'")).toBeLessThanOrEqual(from === 0 ? 1 : 2);
      expect(at("hashtextextended('card-hold:'")).toBeLessThan(at('insert into ledger.journal'));
    }
  });

  it('property: in every order of correction, clearing, a second clearing event and the 7-day release, pending ends at zero and the purse pays exactly the claim', async () => {
    type Op = 'propose' | 'execute' | 'clear' | 'clearAgain' | 'release';
    const orders = (ops: Op[]): Op[][] => (ops.length === 0 ? [[]] : ops.flatMap((o) => orders(ops.filter((x) => x !== o)).map((rest) => [o, ...rest])));
    const all = orders(['propose', 'execute', 'clear', 'clearAgain', 'release']).filter((o) => o.indexOf('propose') < o.indexOf('execute'));
    expect(all).toHaveLength(60);
    const refused = async (p: Promise<unknown>) => p.then(() => undefined, (e: { code?: string }) => expect(e.code).toBe('IDEMPOTENCY_CONFLICT'));
    for (const [i, order] of all.entries()) {
      now = fresh();
      await app.services.rates.publishFromPort('USD/ILS', 3_700_000n, now); // a club rate is good for minutes, and the test clock moves
      // Shekels claim above the hold; dollars claim below it (amounts whose conversion has no remainder).
      const c = i % 2 === 0 ? { m: noa, ccy: 'ILS' as const, hold: 1_000n, claim: 1_300n, cost: 1_300n } : { m: ari, ccy: 'USD' as const, hold: 8_000n, claim: 4_000n, cost: 14_911n };
      const wallet = await held(c.m.wallet.ILS, 'ILS');
      const pending = await held(c.m.pending[c.ccy], c.ccy);
      const authId = await authorize(c.m, c.hold, c.ccy);
      let id: string | undefined;
      let over = false;
      for (const op of order) {
        if (op === 'propose') await refused(proposeCorrection(authId).then((x) => (id = x)));
        else if (op === 'execute') {
          if (id) await refused(corrections().approve(id, finance(2), now));
        } else if (op === 'release') await app.services.settlement.releaseExpired(later(now));
        else await clear(authId, c.claim, c.ccy, `clr_${authId}_${op}`);
        over ||= op !== 'propose' && (op !== 'execute' || id !== undefined);
        if (over) expect(await held(c.m.pending[c.ccy], c.ccy), `${order.join(',')} at ${op}`).toBe(pending);
      }
      expect(pending, order.join(',')).toBe(0n);
      expect(wallet - (await held(c.m.wallet.ILS, 'ILS')), order.join(',')).toBe(c.cost);
    }
  }, 120_000);

  const endJournal = async (authId: string) => (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [endKey(authId)])).rows[0]?.id;
  /** The last journal of the line of corrections that starts at `id`: the one a further correction names. */
  const tip = async (id: string): Promise<string> => {
    const r = await db.query<{ id: string }>('select id from ledger.journal where reverses_id = $1', [id]);
    return r.rows[0] ? tip(r.rows[0].id) : id;
  };
  let attempts = 0;
  const correctJournal = async (journalId: string) => {
    const c = await corrections().propose({ journalId, reason: 'posted in error', idempotencyKey: `corr-any-${++attempts}` }, finance(0), now);
    await corrections().approve(c.id, finance(1), now);
    return corrections().approve(c.id, finance(2), now);
  };
  const purse = async () => ({ wallet: await held(noa.wallet.ILS, 'ILS'), pending: await held(noa.pending.ILS, 'ILS') });
  const nothingOpen = { released: 0, errors: [], oldestOpenMs: 0 };

  it('a release corrected and then its hold: the hold stays over, and a clearing is late and charged in full', async () => {
    now = fresh();
    await app.services.settlement.releaseExpired(later(now));
    const { wallet } = await purse();
    const authId = await authorize(noa, 1_000n, 'ILS');
    await app.services.settlement.releaseExpired(later(now));
    await correctJournal((await endJournal(authId))!);
    expect(await purse()).toEqual({ wallet: wallet - 1_000n, pending: 1_000n });
    expect(await app.services.settlement.releaseExpired(later(now))).toEqual(nothingOpen);
    expect(await purse()).toEqual({ wallet: wallet - 1_000n, pending: 1_000n });

    await correctJournal(await holdJournal(authId));
    expect(await purse()).toEqual({ wallet, pending: 0n });
    expect(await app.services.settlement.releaseExpired(later(now))).toEqual(nothingOpen);

    await clear(authId, 1_300n, 'ILS');
    await clear(authId, 1_300n, 'ILS', `clr_${authId}_again`);
    expect(await purse()).toEqual({ wallet: wallet - 1_300n, pending: 0n });
    expect((await journals(authId)).map((j) => j.idempotency_key)).toEqual([holdKey(authId), endKey(authId), lateKey(authId)]);
  });

  it('a clearing after a corrected release, with the hold in force, is late; correcting the hold then leaves the claim charged', async () => {
    now = fresh();
    const { wallet } = await purse();
    const authId = await authorize(noa, 1_000n, 'ILS');
    await app.services.settlement.releaseExpired(later(now));
    await correctJournal((await endJournal(authId))!);

    await clear(authId, 1_300n, 'ILS');
    expect(await purse()).toEqual({ wallet: wallet - 2_300n, pending: 1_000n });
    expect(await app.services.settlement.releaseExpired(later(now))).toEqual(nothingOpen);

    await correctJournal(await holdJournal(authId));
    expect(await purse()).toEqual({ wallet: wallet - 1_300n, pending: 0n });
  });

  it('property: with corrections of the hold, of its clearing or release and of their reversals in any order, pending is never below zero and the purse pays what the journals in force say', async () => {
    type Op = 'hold' | 'end' | 'clear' | 'release';
    const orders = (ops: Op[]): Op[][] => (ops.length === 0 ? [[]] : [...new Set(ops)].flatMap((o) => orders(ops.toSpliced(ops.indexOf(o), 1)).map((rest) => [o, ...rest])));
    const all = orders(['hold', 'end', 'end', 'clear', 'clear', 'release']);
    expect(all).toHaveLength(180);
    for (const [i, order] of all.entries()) {
      now = fresh();
      await app.services.rates.publishFromPort('USD/ILS', 3_700_000n, now);
      // `holdCost` and `claimCost` are what the amounts cost in the paying purse's currency.
      const c = i % 2 === 0 ? { m: noa, ccy: 'ILS' as const, hold: 1_000n, claim: 1_300n, holdCost: 1_000n, claimCost: 1_300n } : { m: ari, ccy: 'USD' as const, hold: 8_000n, claim: 4_000n, holdCost: 29_822n, claimCost: 14_911n };
      const wallet = await held(c.m.wallet.ILS, 'ILS');
      const pending = await held(c.m.pending[c.ccy], c.ccy);
      expect(pending, order.join(',')).toBe(0n);
      const authId = await authorize(c.m, c.hold, c.ccy);
      let holdCorrected = false;
      let end: 'clearing' | 'release' | undefined;
      let endCorrections = 0;
      let late = false;
      const endInForce = () => end !== undefined && endCorrections % 2 === 0;
      const check = async (step: string) => {
        const expected = (holdCorrected ? 0n : c.holdCost) + (endInForce() ? (end === 'release' ? -c.holdCost : c.claimCost - c.holdCost) : 0n) + (late ? c.claimCost : 0n);
        expect(await held(c.m.pending[c.ccy], c.ccy), `pending: ${order.join(',')} at ${step}`).toBe(holdCorrected || endInForce() ? 0n : c.hold);
        expect(wallet - (await held(c.m.wallet.ILS, 'ILS')), `purse: ${order.join(',')} at ${step}`).toBe(expected);
      };
      const attempt = async (journalId: string, allowed: boolean, step: string) => {
        if (allowed) await correctJournal(journalId);
        else await expect(correctJournal(journalId), `${order.join(',')} at ${step}`).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
        return allowed;
      };
      for (const [n, op] of order.entries()) {
        const step = `${n}:${op}`;
        if (op === 'hold') holdCorrected = (await attempt(await holdJournal(authId), !holdCorrected && !endInForce(), step)) || holdCorrected;
        else if (op === 'end') {
          if (end && (await attempt(await tip((await endJournal(authId))!), !(holdCorrected && endCorrections % 2 === 1), step))) endCorrections += 1;
        } else {
          if (op === 'release') await app.services.settlement.releaseExpired(later(now));
          else await clear(authId, c.claim, c.ccy, `clr_${authId}_${n}`);
          if (!end && !holdCorrected) end = op === 'release' ? 'release' : 'clearing';
          else if (op === 'clear' && end !== 'clearing') late = true;
        }
        // The correction of a hold is final at every point.
        if (holdCorrected) await attempt(await tip(await holdJournal(authId)), false, step);
        await check(step);
      }
      // A refused correction of the hold is accepted once its clearing or release is out of force.
      if (!holdCorrected && !endInForce()) {
        await correctJournal(await holdJournal(authId));
        holdCorrected = true;
        await check('the hold, last');
      }
      expect(await held(c.m.pending[c.ccy], c.ccy), order.join(',')).toBe(0n);
    }
  }, 400_000);
});
