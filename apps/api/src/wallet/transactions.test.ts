// TST-WAL-008 a purse's transactions (T-0536, REQ-WAL-008): Dana's $500.00 load and three card authorisations, as the
// ledger records them. Newest first: the $12.00 hold at MCC 5814 in IL is out and pending; the authorisation that
// cleared reads settled, once; the one released reads reversed, and its release is no row of its own; the load is in
// and settled. Fifty a page, and the cursor continues without repeats. Another member's purse answers 404, as does
// one that is not a purse; with wallet.enabled off, FEATURE_OFF.
//
// TST-WAL-008 the rows add up to the balance (T-1891, REQ-WAL-002/008), on journals made by the load, send, card,
// payout and conversion services against the simulators: a released bank load and a released held send are rows in,
// a card spend shows what the purse gave in the end, and over any wallet "in minus out, without reversed card spends"
// is its balance.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { money, uuidv7, type Currency } from '@zuz/domain';
import type { CardIssuingPort, CardIssuingSimulator, PayoutSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { runSend } from '../p2p/send.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { releaseKey, runLoad } from './loads.ts';
import { FOLDED, KIND, OFF_WALLET, type Transaction } from './transactions.ts';
import { signedUp } from '../test-accounts.ts';

let db: TestDatabase;
let app: App;
let off: App;
const NOW = new Date('2026-11-10T09:00:00Z');
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const people: Record<string, { partyId: string; token: string }> = {};
let wallet: string;

const list = (who: string, account: string, query = '', a: App = app) => dispatch(a, { method: 'GET', url: `/v1/accounts/${account}/transactions${query}`, headers: { authorization: `Bearer ${people[who]!.token}` }, rawBody: '', now: NOW });

async function post(kind: string, key: string, legs: [string, bigint][], when: Date, metadata: Record<string, unknown> = {}, currency: Currency = 'USD') {
  await app.services.ledger.post({ idempotencyKey: key, kind, effectiveAt: when, postings: legs.map(([accountId, amountMinor]) => ({ accountId, currency, amountMinor })), metadata });
}

beforeAll(async () => {
  db = await createTestDatabase();
  const opts = { db, registry: new SimulatorHost().registry, market: 'US' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW };
  app = createApp({ ...opts, flags: new StaticFlags(undefined, { 'wallet.enabled': true }) });
  off = createApp({ ...opts, identity: app.services.identity, flags: new StaticFlags(undefined, { 'wallet.enabled': false }) });
  for (const who of ['dana', 'avi']) {
    const partyId = uuidv7(NOW);
    people[who] = { partyId, token: (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, partyId), deviceId: 'phone', roles: ['member'] })).accessToken };
  }
  const { accounts } = app.services;
  wallet = await accounts.memberAccount(people['dana']!.partyId, 'wallet', 'USD');
  const pending = await accounts.memberAccount(people['dana']!.partyId, 'pending', 'USD');
  const partner = await accounts.systemAccount('partner_settlement', 'USD');
  await post('load', 'tx-load', [[partner, 50_000n], [wallet, -50_000n]], at(0));
  // An authorisation that cleared, one released, and one still held.
  await post('auth_hold', 'tx-hold-a1', [[wallet, 3_000n], [pending, -3_000n]], at(1), { authId: 'a1', mcc: '5411', country: 'US' });
  await post('card_clearing', 'tx-hold-a1:end', [[pending, 3_000n], [partner, -3_000n]], at(2), { authId: 'a1' });
  await post('auth_hold', 'tx-hold-a2', [[wallet, 800n], [pending, -800n]], at(3), { authId: 'a2', mcc: '5812', country: 'IL' });
  await post('auth_release', 'tx-hold-a2:end', [[pending, 800n], [wallet, -800n]], at(4), { authId: 'a2' });
  await post('auth_hold', 'tx-hold-a3', [[wallet, 1_200n], [pending, -1_200n]], at(5), { authId: 'a3', mcc: '5814', country: 'IL' });
}, 60_000);
afterAll(async () => db.close());

describe("a purse's transactions (TST-WAL-008, T-0536)", () => {
  it('newest first: a held card spend pending with its category and country, a cleared one settled once, a released one reversed, the load in', async () => {
    const r = await list('dana', wallet);
    expect(r.status).toBe(200);
    const items = (r.body as { items: Transaction[] }).items;
    expect(items.map((t) => [t.kind, t.direction, t.amount.minor, t.state, t.mcc ?? null, t.country ?? null])).toEqual([
      ['card', 'out', '1200', 'pending', '5814', 'IL'],
      ['card', 'out', '800', 'reversed', '5812', 'IL'],
      ['card', 'out', '3000', 'settled', '5411', 'US'],
      ['load', 'in', '50000', 'settled', null, null],
    ]);
    expect(items[0]).toMatchObject({ amount: { currency: 'USD' }, at: at(5).toISOString() });
    expect(r.body).not.toHaveProperty('nextCursor');
  });

  it('since drops an older row and keeps one exactly on the bound; the cursor works with it; without it the page is as before (TST-WAL-008, T-1869)', async () => {
    const { transactions } = app.services;
    const dana = people['dana']!.partyId;
    const times = async (since?: Date, cursor?: string, limit = 50) => transactions.page(wallet, dana, cursor, limit, since);
    expect((await times(at(3))).items.map((t) => t.at)).toEqual([at(5).toISOString(), at(3).toISOString()]);
    const first = await times(at(3), undefined, 1);
    expect(first.items.map((t) => t.at)).toEqual([at(5).toISOString()]);
    const second = await times(at(3), first.nextCursor, 1);
    expect(second.items.map((t) => t.at)).toEqual([at(3).toISOString()]);
    expect(second).not.toHaveProperty('nextCursor');
    expect((await transactions.forAccount(wallet, undefined, 50, at(3))).items).toHaveLength(2);
    expect((await times()).items).toHaveLength(4);
  });

  it('pages by the cursor without repeats, even when rows share a millisecond', async () => {
    const partner = await app.services.accounts.systemAccount('partner_settlement', 'USD');
    for (let i = 0; i < 60; i++) await post('load', `tx-many-${i}`, [[partner, 100n], [wallet, -100n]], at(10));
    const first = await list('dana', wallet);
    const page1 = first.body as { items: Transaction[]; nextCursor?: string };
    expect(page1.items).toHaveLength(50);
    const page2 = (await list('dana', wallet, `?cursor=${page1.nextCursor}`)).body as { items: Transaction[]; nextCursor?: string };
    expect(page2.items).toHaveLength(14);
    expect(page2.nextCursor).toBeUndefined();
    expect(new Set([...page1.items, ...page2.items].map((t) => t.id)).size).toBe(64);
    expect(((await list('dana', wallet, '?limit=5')).body as { items: Transaction[] }).items).toHaveLength(5);
    expect((await list('dana', wallet, '?cursor=bm90LWEtY3Vyc29y')).status).toBe(422);
  });

  it("another member's purse, or one that is not a wallet, answers 404; with wallet.enabled off, FEATURE_OFF", async () => {
    expect((await list('avi', wallet)).status).toBe(404);
    const pending = await app.services.accounts.memberAccount(people['dana']!.partyId, 'pending', 'USD');
    expect((await list('dana', pending)).status).toBe(404);
    expect((await list('dana', 'not-an-id')).status).toBe(404);
    const r = await list('dana', wallet, '', off);
    expect([r.status, (r.body as { code: string }).code]).toEqual([404, 'FEATURE_OFF']);
  });
});

/** Journals made by the services themselves, in the IL market, on one clock that only moves forward. */
describe('the rows add up to the balance (TST-WAL-008, T-1891)', () => {
  let store: TestDatabase;
  let il: App;
  let host: SimulatorHost;
  let now = new Date('2026-11-01T09:00:00Z');
  let serial = 0;
  const key = (what: string) => `${what}-${String(++serial).padStart(6, '0')}`;
  const tick = (ms = 2 * 60_000) => (now = new Date(now.getTime() + ms));
  const IBAN = 'IL070108000000012345678';

  interface Person {
    partyId: string;
    wallet: Record<Currency, string>;
  }

  async function person(): Promise<Person> {
    const s = il.services;
    const partyId = await signedUp(s.identity, uuidv7(now));
    const session = await s.kyc.start(partyId, 'T2', key('kyc'), now);
    await dispatch(il, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: key('evt'), sessionId: session.sessionId, status: 'approved' }), now });
    return { partyId, wallet: { ILS: await s.accounts.memberAccount(partyId, 'wallet', 'ILS'), USD: await s.accounts.memberAccount(partyId, 'wallet', 'USD') } };
  }

  const rates = () => il.services.rates.publishFromPort('USD/ILS', 3_710_000n + BigInt(++serial % 2) * 1_000n, now);
  const load = (who: Person, minor: bigint, currency: Currency, k = key('load')) => runLoad(il.services.loads, { payerPartyId: who.partyId, memberPartyId: who.partyId, method: 'card', amount: money(minor, currency), paymentMethodId: 'pm_ok' }, k, now);
  const bankLoad = (who: Person, minor: bigint, k = key('ach')) => runLoad(il.services.loads, { payerPartyId: who.partyId, memberPartyId: who.partyId, method: 'ach', amount: money(minor, 'ILS'), paymentMethodId: 'pm_bank' }, k, now);
  const releaseLoad = async (k: string) => il.services.loads.release((await il.services.transfers.byKey(k))!, now);
  const send = (from: Person, to: Person, minor: bigint, currency: Currency, k = key('send')) => runSend(il.services.p2p, { fromPartyId: from.partyId, toPartyId: to.partyId, amount: money(minor, currency) }, k, now);
  const journalId = async (k: string) => (await store.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [k])).rows[0]!.id;
  /** What finance's approved ledger correction posts (approvals/ledger-correction.ts). */
  const correct = async (k: string) => il.services.ledger.reverse(await journalId(k), `${key('correction')}:reverse`, { effectiveAt: now });
  const card = () => host.registry.resolve<CardIssuingPort>('card-issuing', 'IL') as CardIssuingSimulator;

  async function authorize(who: Person, minor: bigint, currency: Currency = 'ILS'): Promise<string> {
    const id = (await store.query<{ processor_card_id: string }>(`select processor_card_id from cards.card where party_id = $1`, [who.partyId])).rows[0]!.processor_card_id;
    const signed = card().authorize(id, { amount: { minor, currency }, merchant: { name: 'Super-Pharm', mcc: '5912', country: currency === 'ILS' ? 'IL' : 'US' }, channel: 'pos' });
    const r = await dispatch(il, { method: 'POST', url: '/v1/jit/card-authorizations', headers: signed.headers, rawBody: signed.rawBody, now });
    expect(r.body).toMatchObject({ result: 'APPROVED' });
    return (JSON.parse(signed.rawBody) as { authId: string }).authId;
  }
  async function clear(authId: string, minor: bigint, currency: Currency = 'ILS'): Promise<void> {
    const signed = card().clear(authId, { minor, currency });
    expect((await dispatch(il, { method: 'POST', url: '/v1/hooks/card-issuing', headers: signed.headers, rawBody: signed.rawBody, now })).status).toBe(200);
  }
  /** Eight days on, every hold still open is released. */
  const expire = async () => {
    tick(8 * 86_400_000);
    expect((await il.services.settlement.releaseExpired(now)).errors).toEqual([]);
  };

  async function payout(who: Person, minor: bigint, outcome: 'pays' | 'FAIL'): Promise<void> {
    const view = await il.services.payouts.request(who.partyId, { payee: { iban: IBAN, name: outcome === 'FAIL' ? 'FAIL' : 'Dana Example' }, amount: { minor: minor.toString(), currency: 'ILS' }, reference: 'tuition' }, key('payout'), now);
    if (outcome === 'pays') return;
    const po = (await store.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'transfer' and entity_id = $1`, [view.id])).rows[0]!.external_id;
    for (let i = 0; i < 2; i++) {
      const w = (host.simulators.payout as PayoutSimulator).nextWebhook(po);
      await dispatch(il, { method: 'POST', url: '/v1/hooks/payout', headers: w.headers, rawBody: w.rawBody, now });
    }
  }

  const rows = async (who: Person, currency: Currency = 'ILS') => (await il.services.transactions.forAccount(who.wallet[currency], undefined, 100)).items;
  const brief = (items: Transaction[]) => items.map((t) => `${t.kind} ${t.direction} ${t.amount.minor} ${t.state}`);

  /** The sum, walked page by page: rows in minus rows out, without reversed card spends, and the ledger's balance. */
  async function sums(account: string, currency: Currency, size: number): Promise<{ rows: bigint; balance: bigint }> {
    let cursor: string | undefined;
    let total = 0n;
    const seen = new Set<string>();
    do {
      const page = await il.services.transactions.forAccount(account, cursor, size);
      for (const t of page.items) {
        expect(seen.has(t.id)).toBe(false);
        seen.add(t.id);
        if (t.kind === 'card' && t.state === 'reversed') continue;
        total += t.direction === 'in' ? BigInt(t.amount.minor) : -BigInt(t.amount.minor);
      }
      cursor = page.nextCursor;
    } while (cursor);
    return { rows: total, balance: -(await il.services.ledger.balance(account, currency)) };
  }

  beforeAll(async () => {
    store = await createTestDatabase();
    host = new SimulatorHost();
    il = createApp({ db: store, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'p2p.enabled': true, 'card.virtual': true, 'payouts.nium': true, 'funding.ach': true, 'fx.enabled': true }) });
    // A card authorisation only reads the system accounts it converts through, so they are made here; and what is asserted is money, not the decision's time budget.
    for (const currency of ['ILS', 'USD'] as const) for (const name of ['fx_position', 'fee_income'] as const) await il.services.accounts.systemAccount(name, currency);
    (il.services.jit as unknown as { budgetMs: number }).budgetMs = 10_000;
  }, 60_000);
  afterAll(async () => store.close());

  it('a bank load on hold is no row; released, it is one load row in with the amount and the time of the credit; a return then adds a reversal out', async () => {
    const who = await person();
    await bankLoad(who, 7_000n, 'ach-held');
    expect(await rows(who)).toEqual([]);
    const credited = tick(3 * 86_400_000);
    await releaseLoad('ach-held');
    const one = await rows(who);
    expect(brief(one)).toEqual(['load in 7000 settled']);
    expect(one[0]!.at).toBe(credited.toISOString());
    tick();
    await correct(releaseKey('ach-held'));
    expect(brief(await rows(who))).toEqual(['reversal out 7000 settled', 'load in 7000 settled']);
    tick();
    await load(who, 900n, 'ILS'); // without a hold: one row, as before
    expect(brief(await rows(who))).toEqual(['load in 900 settled', 'reversal out 7000 settled', 'load in 7000 settled']);
  });

  it.each(['ILS', 'USD'] as const)('a held send gives the recipient no row until released, then one p2p row in %s; the sender has one row throughout', async (receives) => {
    const from = await person();
    const to = await person();
    await il.services.preferences.set(to.partyId, { receiveCurrency: receives }, now);
    await load(from, 100_000n, 'ILS');
    await rates();
    tick();
    const k = key('held');
    expect((await send(from, to, 60_000n, 'ILS', k)).held).toBe(true);
    expect([await rows(to, 'ILS'), await rows(to, 'USD')]).toEqual([[], []]);
    const sender = await rows(from);
    expect(brief(sender)).toEqual(['p2p out 60000 settled', 'load in 100000 settled']);
    const credited = tick(3 * 3_600_000);
    expect((await send(from, to, 60_000n, 'ILS', k)).transfer.state).toBe('settled');
    const received = (await il.services.transfers.byKey(k))!.conversion?.received.minor ?? 60_000n;
    const got = await rows(to, receives);
    expect(brief(got)).toEqual([`p2p in ${received} settled`]);
    expect(got[0]!.at).toBe(credited.toISOString());
    expect(Object.keys(got[0]!).sort()).toEqual(['amount', 'at', 'direction', 'id', 'kind', 'state']);
    expect(await rows(from)).toEqual(sender);
  });

  it('a cancelled held send leaves the sender the hold and its reversal, and the recipient nothing', async () => {
    const from = await person();
    const to = await person();
    await load(from, 100_000n, 'ILS');
    tick();
    const run = await send(from, to, 60_000n, 'ILS');
    tick();
    await il.services.p2p.cancel(from.partyId, run.transfer.id, now);
    expect(brief(await rows(from))).toEqual(['reversal in 60000 settled', 'p2p out 60000 settled', 'load in 100000 settled']);
    expect(await rows(to)).toEqual([]);
  });

  it('a card spend is one row with what the purse gave in the end; its id and place stay', async () => {
    const who = await person();
    await load(who, 100_000n, 'ILS');
    tick();
    const less = await authorize(who, 500n);
    tick();
    const more = await authorize(who, 100n);
    const held = await rows(who);
    expect(brief(held)).toEqual(['card out 100 pending', 'card out 500 pending', 'load in 100000 settled']);
    tick();
    await clear(less, 120n);
    await clear(more, 118n);
    const cleared = await rows(who);
    expect(brief(cleared)).toEqual(['card out 118 settled', 'card out 120 settled', 'load in 100000 settled']);
    expect(cleared.map((t) => [t.id, t.at])).toEqual(held.map((t) => [t.id, t.at]));
    await clear(less, 450n); // a second clearing event for one authorisation changes nothing
    expect(await rows(who)).toEqual(cleared);

    const late = await authorize(who, 700n);
    tick();
    await authorize(who, 800n);
    await expire();
    expect(brief((await rows(who)).slice(0, 2))).toEqual(['card out 800 reversed', 'card out 700 reversed']);
    await clear(late, 650n);
    expect(brief((await rows(who)).slice(0, 2))).toEqual(['card out 800 reversed', 'card out 650 settled']);
    expect((await sums(who.wallet.ILS, 'ILS', 2)).rows).toBe(100_000n - 118n - 120n - 650n);
  });

  it('a card spend paid from the other currency shows what that purse gave', async () => {
    const who = await person();
    await load(who, 100_000n, 'ILS');
    await rates();
    tick();
    const auth = await authorize(who, 2_000n, 'USD');
    const gave = async () => 100_000n + (await il.services.ledger.balance(who.wallet.ILS, 'ILS'));
    const held = await gave();
    expect(brief((await rows(who)).slice(0, 1))).toEqual([`card out ${held} pending`]);
    await clear(auth, 1_500n, 'USD');
    const charged = await gave();
    expect(charged).toBeLessThan(held);
    expect(brief((await rows(who)).slice(0, 1))).toEqual([`card out ${charged} settled`]);
  });

  it('a spend that clears for nothing from the paying purse is still money out, at zero', async () => {
    const who = await person();
    await load(who, 100_000n, 'USD');
    await rates();
    tick();
    const auth = await authorize(who, 2_000n, 'ILS');
    await clear(auth, 1n, 'ILS'); // one agora is under one cent
    expect(brief((await rows(who, 'USD')).slice(0, 1))).toEqual(['card out 0 settled']);
  });

  it('a page costs the same number of queries whatever it holds', async () => {
    const who = await person();
    await load(who, 100_000n, 'ILS');
    for (let i = 0; i < 6; i++) {
      tick();
      await clear(await authorize(who, 300n), 200n);
    }
    const spy = vi.spyOn(store, 'query');
    const cost = async (size: number) => {
      spy.mockClear();
      expect((await il.services.transactions.page(who.wallet.ILS, who.partyId, undefined, size)).items).toHaveLength(size);
      return spy.mock.calls.length;
    };
    expect([await cost(1), await cost(7)]).toEqual([2, 2]);
    spy.mockRestore();
  });

  it('property: over every kind of journal the services post, the rows of each wallet add up to its balance, page by page', async () => {
    const OPS = ['load', 'bankReleased', 'bankReturned', 'loadCorrected', 'send', 'sendConverted', 'heldReleased', 'heldConverted', 'heldCancelled', 'convert', 'payoutPays', 'payoutFails', 'cardHeld', 'cardCleared', 'cardReleased', 'cardLate', 'cardConverted', 'cardCorrected', 'fee', 'addon', 'allowance', 'refund'] as const;
    const step = fc.record({ op: fc.constantFrom(...OPS), amount: fc.bigInt({ min: 100n, max: 900n }), clears: fc.bigInt({ min: 1n, max: 1_100n }) });
    // Every operation at least once in each run, in a generated order, then some again.
    const program = fc.tuple(fc.shuffledSubarray([...OPS], { minLength: OPS.length, maxLength: OPS.length }), fc.array(step, { minLength: OPS.length, maxLength: OPS.length }), fc.array(step, { maxLength: 8 })).map(([order, sizes, more]) => [...order.map((op, i) => ({ ...sizes[i]!, op })), ...more]);

    await fc.assert(
      fc.asyncProperty(program, fc.integer({ min: 1, max: 9 }), async (steps, size) => {
        const [me, friend, held, converting, cancelling] = [await person(), await person(), await person(), await person(), await person()];
        const abroad = await person();
        await il.services.preferences.set(converting.partyId, { receiveCurrency: 'USD' }, now);
        await il.services.preferences.set(abroad.partyId, { receiveCurrency: 'USD' }, now);
        await load(me, 1_000_000n, 'ILS');
        await il.services.p2pLimits.setTier(me.partyId, 'trusted', 'test', 'several held sends in one month', now);

        const holdThenEnd = async (to: Person, minor: bigint, end: 'release' | 'cancel') => {
          const k = key('held');
          const run = await send(me, to, minor, 'ILS', k);
          tick(3 * 3_600_000);
          await rates();
          if (!run.held) return;
          if (end === 'release') await send(me, to, minor, 'ILS', k);
          else await il.services.p2p.cancel(me.partyId, run.transfer.id, now);
        };
        /** The kinds no member action here posts: one journal each, as their services write them, out of or into the purse. */
        const post = async (kind: string, minor: bigint) => {
          const other = await il.services.accounts.systemAccount('partner_settlement', 'ILS');
          const out = kind === 'allowance' ? -minor : minor;
          await il.services.ledger.post({ idempotencyKey: key(kind), kind, effectiveAt: now, postings: [{ accountId: me.wallet.ILS, currency: 'ILS', amountMinor: out }, { accountId: other, currency: 'ILS', amountMinor: -out }] });
        };

        for (const { op, amount, clears } of steps) {
          tick();
          await rates();
          switch (op) {
            case 'load':
              await load(me, amount, 'ILS');
              break;
            case 'bankReleased':
            case 'bankReturned':
            case 'loadCorrected': {
              const k = key('ach');
              await bankLoad(me, amount, k);
              tick();
              if (op === 'bankReturned') await il.services.loads.fail((await il.services.transfers.byKey(k))!, 'R01', now);
              else await releaseLoad(k);
              if (op === 'loadCorrected') await correct(releaseKey(k));
              break;
            }
            case 'send':
              await send(me, friend, amount, 'ILS');
              break;
            case 'sendConverted':
              await send(me, abroad, amount, 'ILS');
              break;
            case 'heldReleased':
              await holdThenEnd(held, 50_000n + amount, 'release');
              break;
            case 'heldConverted':
              await holdThenEnd(converting, 50_000n + amount, 'release');
              break;
            case 'heldCancelled':
              await holdThenEnd(cancelling, 50_000n + amount, 'cancel');
              break;
            case 'convert': {
              const q = await il.services.fx.quote(me.partyId, { from: { minor: (amount * 100n).toString(), currency: 'ILS' }, to: 'USD' }, key('quote'), now);
              await il.services.fx.convert(me.partyId, { quoteId: q.quoteId }, key('convert'), now);
              break;
            }
            case 'payoutPays':
              await payout(me, amount, 'pays');
              break;
            case 'payoutFails':
              await payout(me, amount, 'FAIL');
              break;
            case 'cardHeld':
              await authorize(me, amount);
              break;
            case 'cardCleared':
              await clear(await authorize(me, amount), clears);
              break;
            case 'cardReleased':
              await authorize(me, amount);
              await expire();
              break;
            case 'cardLate': {
              const auth = await authorize(me, amount);
              await expire();
              await clear(auth, clears);
              break;
            }
            case 'cardConverted': {
              // A dollar spend: the shekel purse pays it, converted, unless an earlier conversion left enough dollars. The test above fixes the conversion.
              const auth = await authorize(me, 5_000n + amount, 'USD');
              await clear(auth, 4_000n + clears, 'USD');
              break;
            }
            case 'cardCorrected': {
              const auth = await authorize(me, amount);
              await clear(auth, clears);
              await correct(`jit:${auth}:end`);
              break;
            }
            default:
              await post(op, amount);
          }
        }

        for (const who of [me, friend, held, converting, cancelling, abroad]) {
          for (const currency of ['ILS', 'USD'] as const) {
            const s = await sums(who.wallet[currency], currency, size);
            expect(s.rows).toBe(s.balance);
          }
        }
      }),
      { numRuns: 3, endOnFailure: true },
    );
  }, 300_000);
});

/** Every journal kind the code posts, read from the source: a call to the ledger with its `kind`. */
describe('every journal kind the code posts is placed (TST-WAL-008, T-1891)', () => {
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' ? [] : sources(join(dir, e.name))) : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [join(dir, e.name)] : []));

  /** The string a constant name stands for in a file: defined there, or in the file it is imported from. */
  function constant(file: string, name: string): string {
    const text = readFileSync(file, 'utf8');
    const own = new RegExp(`const ${name} = '([a-z0-9_]+)'`).exec(text);
    if (own) return own[1]!;
    const from = new RegExp(`import \\{[^}]*\\b${name}\\b[^}]*\\} from '(\\.[^']+)'`).exec(text);
    if (!from) throw new Error(`${file}: cannot resolve the journal kind ${name}`);
    return constant(join(dirname(file), from[1]!), name);
  }

  it('is a row by name, folded into a card spend, or never on a wallet', () => {
    const posted = new Map<string, string>();
    let calls = 0;
    const dirs = [join(root, 'apps/api/src'), join(root, 'apps/worker/src')];
    for (const file of dirs.flatMap(sources)) {
      const text = readFileSync(file, 'utf8');
      const call = file.endsWith(join('ledger', 'post.ts')) ? /return this\.post\(/g : /\bledger\s*\.\s*post(?:NoOverdraft)?\(|\.postNoOverdraft\(/g;
      for (const found of text.matchAll(call)) {
        calls += 1;
        const kind = /\bkind: (?:journalKind\(\w+, (\w+)\)|'([a-z0-9_]+)'|([A-Z0-9_]+))/.exec(text.slice(found.index, found.index + 400));
        if (!kind) throw new Error(`${file}: a ledger post whose kind this test cannot read`);
        const [, byTransfer, literal, name] = kind;
        posted.set(literal ?? constant(file, (byTransfer ?? name)!), file);
        if (byTransfer) posted.set(constant(join(root, 'apps/api/src/wallet/load-workflow.ts'), 'INSTITUTION_DEPOSIT_JOURNAL_KIND'), file);
      }
    }
    expect(calls).toBeGreaterThanOrEqual(20);
    const placed = [...Object.keys(KIND), ...FOLDED, ...OFF_WALLET];
    expect([...posted].filter(([kind]) => !placed.includes(kind))).toEqual([]);
    expect(new Set(placed).size).toBe(placed.length);
    expect([...posted.keys()]).toEqual(expect.arrayContaining(['load', 'load_release', 'p2p_release', 'auth_hold', 'card_clearing', 'auth_release', 'reversal']));
  });
});
