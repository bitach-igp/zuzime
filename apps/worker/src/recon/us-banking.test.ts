// TST-INS-026 nightly reconciliation of the linked US accounts (T-0654, REQ-INS-026). A clean day opens no case; each break type opens one case
// keyed by the provider's reference (a payment with no row is created through the T-0652 insert and noted, a row with no payment, an amount
// mismatch, an outbound debit with no funding request, a payment for a page we never made); a rerun opens none; a provider page boundary
// mid-day loses nothing; an outage is retried with back-off and then costs one case for the institution; the flag off asks the provider nothing.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, InstitutionBankingError, type AdvanceableClock, type CollectedPayment, type InstitutionBankingPort, type Market } from '@zuz/ports';
import { createApp, type App } from '@zuz/api/app';
import { generateSigningKey } from '@zuz/api/auth/tokens';
import { StaticFlags } from '@zuz/api/billing/capabilities';
import { linkRef } from '@zuz/api/ops/external-ref';
import { createRegistry } from '@zuz/api/registry';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { decideKyb } from '@zuz/api/test-institution';
import { israelDayStart, previousIsraelDay, UsBankingRecon } from './us-banking.ts';

let db: TestDatabase;
let app: App;
let host: ReturnType<typeof createRegistry>['simulators'];
let entityRef = '';
// The provider's clock is 2026-11-01T09:00Z (noon-ish in Israel): the run at 05:30 on the 2nd reconciles the 1st.
const RUN = new Date('2026-11-02T03:30:00Z');
const INST = uuidv7(RUN);
const BATCH = uuidv7(RUN);
const ACTOR = uuidv7(RUN);
const items = Array.from({ length: 7 }, () => uuidv7(RUN));
const sim = () => host.simulators['institution-banking'];
const port = () => host.registry.resolve<InstitutionBankingPort>('institution-banking', 'IL');
const cases = async () => (await db.query<{ reason: string; ref: string }>(`select payload->>'reason' as reason, payload->>'externalId' as ref from ops.case where kind = 'recon_break' order by payload->>'reason', payload->>'externalId'`)).rows;
const intentOf = async (i: number) => (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'fee_item_us_intent' and entity_id = $1`, [items[i]])).rows[0]!.external_id;
// `on`: true is `institutions.usBanking` alone (as before), false is none, or the flag keys that are on (T-1520).
const job = (on: boolean | readonly string[] = true, clock = () => RUN, sleep: (ms: number) => Promise<void> = async () => undefined, markets: readonly Market[] = ['US', 'IL'], covers: readonly Market[] = ['IL']) =>
  new UsBankingRecon(db, new StaticFlags(undefined, Object.fromEntries((on === true ? ['institutions.usBanking'] : on === false ? [] : on).map((k) => [k, true]))), app.services.usCollections, port, 'IL', covers, () => markets, clock, sleep);

beforeAll(async () => {
  db = await createTestDatabase();
  host = createRegistry('sim', fixedClock('2026-11-01T09:00:00Z') as AdvanceableClock).simulators;
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => RUN, flags: new StaticFlags(undefined, { 'institutions.usBanking': true }) });
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Reconciled School', 'IL')`, [INST]);
  await decideKyb(db, INST);
  await app.services.usBanking.link(INST, ACTOR, { holder: 'institution', usEntity: { legalName: 'American Friends of Reconciled School', ein: '12-3456789' } }, 'recon-link-0001', '198.51.100.4', RUN);
  entityRef = (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'institution_us_banking' and entity_id = $1`, [INST])).rows[0]!.external_id;
  sim().decide(entityRef);
  await app.services.usBanking.read(INST, RUN);
  (sim() as unknown as { pageSize: number }).pageSize = 2;
  const member = uuidv7(RUN);
  await db.query(`insert into org.fee_batch (id, idempotency_key, institution_id, description, amount_minor, currency, due_at, member_count, request_hash, created_by, created_at) values ($1, 'recon-batch-01', $2, 'Tuition', 25000, 'USD', '2026-12-01', 7, 'h', $3, $4)`, [BATCH, INST, member, RUN]);
  for (const id of items) await db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at, created_at, batch_id) values ($1, $2, $3, 'Tuition', 25000, 'USD', 'due', '2026-12-01', $4, $5)`, [id, INST, member, RUN, BATCH]);
  const funders = items.map((feeItemId, i) => ({ feeItemId, name: `Funder ${i}`, email: `f${i}@example.org`, mobile: `+1415555020${i}` }));
  await app.services.usCollections.collect(INST, BATCH, { funders }, ACTOR, RUN);
}, 120_000);
afterAll(async () => db.close());

describe('the nightly US banking reconciliation (TST-INS-026, T-0654)', () => {
  it('knows the Israel day: 2026-11-01 starts at 22:00Z the evening before', () => {
    expect(israelDayStart('2026-11-01').toISOString()).toBe('2026-10-31T22:00:00.000Z');
    expect(israelDayStart('2026-07-01').toISOString()).toBe('2026-06-30T21:00:00.000Z');
  });

  it('the day before is by the calendar, also on the nights the clocks change', () => {
    expect(previousIsraelDay(new Date('2026-10-25T21:30:00Z'))).toBe('2026-10-24'); // 23:30 on the fall-back day
    expect(previousIsraelDay(new Date('2027-03-26T22:30:00Z'))).toBe('2027-03-26'); // 00:30 after spring-forward, 03-27
    expect(previousIsraelDay(new Date('2026-11-02T03:30:00Z'))).toBe('2026-11-01');
  });

  it('a clean day opens no case, and the flag off asks the provider nothing', async () => {
    expect(await job().run(RUN)).toMatchObject({ day: '2026-11-01', institutions: 1, clean: 1, breaks: 0, outages: 0 });
    expect(await cases()).toEqual([]);
    const read = vi.spyOn(port(), 'collectPayments');
    expect(await job(false).run(RUN)).toMatchObject({ skipped: 'flag_off' });
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
  });

  it('each break type opens one case keyed by the provider reference; a payment the hint missed is recorded and noted; nothing is lost across pages; a rerun opens none', async () => {
    // Funders pay five pages; one is told to us (the hint), the rest are not.
    const refs: string[] = [];
    for (let i = 0; i < 5; i++) refs.push(sim().pay(await intentOf(i)).payment.paymentRef);
    await app.services.usCollections.reconcileEntity(port(), entityRef, new Date(0), RUN, 'simulator'); // all five recorded, as the hint would
    // Break 1: a payment the hint missed. Remove its row to look as if the hint never came.
    await db.query(`delete from org.fee_external_payment where provider_payment_ref = $1`, [refs[1]]).catch(() => undefined);
    // The table is insert-only for the app role but the test connection owns it; if the delete was refused the next assertion would say so.
    await db.query(`update org.fee_item set status = 'due' where id = $1`, [items[1]]);
    // Break 2: the recorded amount differs from the provider's.
    await db.query(`update org.fee_external_payment set amount_minor = 24000 where provider_payment_ref = $1`, [refs[2]]);
    // Break 3: a row the provider never listed (recorded yesterday).
    await db.query(`insert into org.fee_external_payment (id, fee_item_id, kind, provider_payment_ref, amount_minor, currency, at) values ($1, $2, 'payment', 'pay_ghost_0001', 25000, 'USD', '2026-11-01T10:00:00Z')`, [uuidv7(RUN), items[5]]);
    // Break 4: money out that no funding request explains; one that a request explains is fine.
    sim().post(entityRef, 'credit', money(20_000_000n, 'USD'), 'Wire in');
    sim().post(entityRef, 'debit', money(7_700n, 'USD'), 'ACH to a stranger');
    const quote = uuidv7(RUN);
    await db.query(`insert into org.us_funding_quote (id, institution_id, amount_minor, fee_minor, currency, expires_at, created_by, created_at) values ($1, $2, 90000, 0, 'USD', $3, $4, $3)`, [quote, INST, RUN, ACTOR]);
    await db.query(`insert into org.us_funding_request (id, institution_id, idempotency_key, quote_id, holder, amount_minor, currency, reference, requested_by, created_at) values ($1, $2, 'recon-fund-01', $3, 'institution', 90000, 'USD', 'ZUZ-RECON001', $4, $5)`, [uuidv7(RUN), INST, quote, ACTOR, RUN]);
    await db.query(`insert into org.us_funding_event (id, request_id, kind, payload, at) select $1, id, 'sending', '{}', $2 from org.us_funding_request where reference = 'ZUZ-RECON001'`, [uuidv7(RUN), RUN]);
    sim().post(entityRef, 'debit', money(90_000n, 'USD'), 'ACH ZUZ-RECON001 funding');
    // The ZUZ- reference is public: the same text on a debit of another amount, or a second debit of the same amount, is not explained by that one request.
    sim().post(entityRef, 'debit', money(5_000_000n, 'USD'), 'memo ZUZ-RECON001');
    sim().post(entityRef, 'debit', money(90_000n, 'USD'), 'again ZUZ-RECON001');

    const first = await job().run(RUN);
    expect(first).toMatchObject({ institutions: 1, clean: 0, breaks: 6 });
    const found = await cases();
    expect(found.map((c) => c.reason)).toEqual(['amount_mismatch', 'outbound_without_request', 'outbound_without_request', 'outbound_without_request', 'payment_row_created', 'row_without_payment']);
    expect(found.find((c) => c.reason === 'amount_mismatch')!.ref).toBe(refs[2]);
    expect(found.find((c) => c.reason === 'payment_row_created')!.ref).toBe(refs[1]);
    expect(found.find((c) => c.reason === 'row_without_payment')!.ref).toBe('pay_ghost_0001');
    // The missed payment was recorded through the T-0652 insert and marks its fee paid.
    expect((await db.query<{ status: string }>('select status from org.fee_item where id = $1', [items[1]])).rows[0]!.status).toBe('paid');
    // A rerun finds the same mismatch, the same ghost and the same debit, and opens nothing new.
    const before = (await cases()).length;
    await job().run(RUN);
    expect((await cases()).length).toBe(before);
  });

  it('a payment for a page we never made is a case', async () => {
    // A second collection on the same account that the fee tables know nothing about.
    const col = await sim().createCollection({ entityRef, title: 'Someone else', amount: money(1_100n, 'USD'), idempotencyKey: 'stray-collection-1' });
    const page = await sim().createPaymentPage({ collectionRef: col.collectionRef, funder: { name: 'Stray', email: 's@example.org', mobile: '+14155550299' }, idempotencyKey: 'stray-page-0001' });
    const paid = sim().pay(page.intentRef).payment;
    await job().run(RUN);
    expect((await cases()).find((c) => c.reason === 'payment_without_page')!.ref).toBe(paid.paymentRef);
  });

  it('an outage is retried with back-off, then costs one case for the institution; the day is read on the next run that can', async () => {
    const down = vi.spyOn(port(), 'collectPayments').mockImplementation(() => {
      throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'down');
    });
    const sleeps: number[] = [];
    const report = await job(true, () => RUN, async (ms) => void sleeps.push(ms)).run(RUN);
    expect(report).toMatchObject({ institutions: 1, outages: 1 });
    expect(sleeps).toEqual([1000, 2000]);
    const outage = () => db.query(`select 1 from ops.case where kind = 'recon_break' and payload->>'reason' = 'provider_outage'`).then((r) => r.rows.length);
    expect(await outage()).toBe(1);
    // Down again the same day: still one case.
    await job(true, () => RUN, async () => undefined).run(RUN);
    expect(await outage()).toBe(1);
    down.mockRestore();
    // The next night the account is readable: a payment of the lost day that the hint missed is recorded now.
    const col = await sim().createCollection({ entityRef, title: 'Lost day', amount: money(25_000n, 'USD'), idempotencyKey: 'lost-day-col-01' });
    expect(col.collectionRef).toBeTruthy();
    const next = new Date('2026-11-03T03:30:00Z');
    expect(await job(true, () => next).run(next)).toMatchObject({ day: '2026-11-02', outages: 0 });
    expect((await db.query(`select 1 from ops.case where payload->>'reason' = 'provider_outage' and payload->>'recoveredAt' is null`)).rows).toHaveLength(0);
  });

  it('an account the bank will not answer for is its own reason, not an outage', async () => {
    const closed = vi.spyOn(port(), 'collectPayments').mockImplementation(() => {
      throw new InstitutionBankingError('NOT_APPROVED', 'closed');
    });
    const day = new Date('2026-11-04T03:30:00Z');
    expect(await job(true, () => day).run(day)).toMatchObject({ outages: 1 });
    closed.mockRestore();
    expect((await db.query(`select 1 from ops.case where payload->>'reason' = 'account_unreadable' and payload->>'day' = '2026-11-03'`)).rows).toHaveLength(1);
  });

  it('a run that finishes after 06:00 Israel time says so with one case', async () => {
    const late = new Date('2026-11-02T05:00:00Z'); // 07:00 in Israel
    expect(await job(true, () => late).run(RUN)).toMatchObject({ withinDeadline: false });
    expect((await db.query(`select 1 from ops.case where payload->>'reason' = 'deadline_missed'`)).rows).toHaveLength(1);
    await job(true, () => late).run(RUN);
    expect((await db.query(`select 1 from ops.case where payload->>'reason' = 'deadline_missed'`)).rows).toHaveLength(1);
  });
});

// T-1472: a payment on a hosted load's intent leaves `payment_without_page` only while the hosted-load recon reads that load.
describe('U1: hosted-load payments and payment_without_page (T-1472, TST-LED-004)', () => {
  const DAY = 86_400_000;
  let n = 0;
  // The simulator names its own provider; a hosted load is linked under `crowded` and the cover now needs it (T-1476), so the rig names the institution's accounts and intents `crowded` too.
  const nameBank = (provider: string) => db.query(`update ops.external_ref set provider = $1 where entity_type in ('institution_us_banking', 'fee_item_us_intent')`, [provider]);
  beforeAll(async () => {
    await nameBank('crowded');
  });
  afterAll(async () => {
    await nameBank('sim');
  });
  /** A load transfer, linked as `crowded:<chapter>:<intent>`, in the state and age given; its payment as the bank lists it. */
  async function load(f: { state: string; ageDays: number; code?: string; provider?: string }): Promise<CollectedPayment> {
    n += 1;
    const t = await app.services.transfers.create({ idempotencyKey: `u1-load-${n}-${uuidv7(RUN)}`, kind: 'load', fromPartyId: uuidv7(RUN), toPartyId: uuidv7(RUN), amount: money(10_000n, 'USD') }, RUN);
    await db.query(`update ops.transfer set state = $2, market = 'US', failure_code = $3, updated_at = $4 where id = $1`, [t.id, f.state, f.code ?? null, new Date(RUN.getTime() - f.ageDays * DAY)]);
    const provider = f.provider ?? (await db.query<{ provider: string }>(`select provider from ops.external_ref where entity_type = 'institution_us_banking' and entity_id = $1`, [INST])).rows[0]!.provider;
    await linkRef(db, { entityType: 'transfer', entityId: t.id, provider, externalId: `crowded:ch${n}:int${n}` });
    return payment(`ch${n}:col${n}:int${n}`);
  }
  const payment = (intentRef: string): CollectedPayment => {
    n += 1;
    return { paymentRef: `u1pay${n}`, intentRef, collectionRef: 'ch:col', amount: money(10_000n, 'USD'), status: 'paid', paidAt: new Date('2026-11-01T09:00:00Z') } as CollectedPayment;
  };

  const run = async (payments: CollectedPayment[], markets?: readonly Market[]) => {
    const read = vi.spyOn(port(), 'collectPayments').mockImplementation(async function* () {
      yield* payments;
    });
    try {
      await job(true, () => RUN, async () => undefined, ...(markets ? [markets] : [])).run(RUN);
    } finally {
      read.mockRestore();
    }
  };
  const withoutPage = async () => (await cases()).filter((c) => c.reason === 'payment_without_page').map((c) => c.ref);

  it('skips only a payment on a load the hosted recon reads; every other payment keeps its break', async () => {
    const covered = await load({ state: 'settled', ageDays: 5 });
    const closed = await load({ state: 'failed', ageDays: 1, code: 'MEMBER_CLOSED' });
    const expired = await load({ state: 'failed', ageDays: 121, code: 'PAGE_EXPIRED' });
    const unlinked = payment('chx:colx:intx');
    const otherName = await load({ state: 'settled', ageDays: 5, provider: 'stripe' });
    const fee = sim().pay(await intentOf(6)).payment; // a fee with no earlier payment
    await run([covered, closed, expired, unlinked, otherName, fee]);
    const broken = await withoutPage();
    expect(broken).not.toContain(covered.paymentRef);
    expect(broken).not.toContain(fee.paymentRef);
    expect(broken).toEqual(expect.arrayContaining([closed.paymentRef, expired.paymentRef, unlinked.paymentRef, otherName.paymentRef]));
    expect((await cases()).find((c) => c.ref === fee.paymentRef)?.reason).toBe('payment_row_created');
  });

  it('a further payment of a fee that has a recorded one is written and opens the fee\'s own case, not payment_row_created; a rerun opens none (T-2015)', async () => {
    const further = sim().pay(await intentOf(5)).payment; // this fee has the payment recorded above
    const opened = async () => (await db.query<{ kind: string; reason: string }>(`select kind, payload->>'reason' as reason from ops.case where payload->>'paymentRef' = $1 or payload->>'externalId' = $1`, [further.paymentRef])).rows;
    for (let night = 0; night < 2; night++) {
      await run([further]);
      expect(await opened()).toEqual([{ kind: 'us_fee_collection', reason: 'paid_twice' }]);
      expect((await db.query(`select 1 from org.fee_external_payment where provider_payment_ref = $1 and kind = 'payment'`, [further.paymentRef])).rows).toHaveLength(1);
    }
  });

  describe('a recorded payment that the provider now lists as declined or refunded (T-2018)', () => {
    /** A paid fee with its page and a payment recorded at `at`; answers that payment as the provider lists it. `linked`: the page is known to be the fee's. */
    const recorded = async (at: string, status: CollectedPayment['status'], linked = true) => {
      const fee = uuidv7(RUN);
      const p = { ...payment(`page_${fee}`), amount: money(25_000n, 'USD'), status, paidAt: new Date(at) };
      await db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at, created_at, batch_id) values ($1, $2, $3, 'Tuition', 25000, 'USD', 'paid', '2026-12-01', $4, $5)`, [fee, INST, uuidv7(RUN), RUN, BATCH]);
      if (linked) await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('fee_item_us_intent', $1, 'crowded', $2)`, [fee, p.intentRef]);
      await db.query(`insert into org.fee_external_payment (id, fee_item_id, kind, provider_payment_ref, amount_minor, currency, at) values ($1, $2, 'payment', $3, 25000, 'USD', $4)`, [uuidv7(RUN), fee, p.paymentRef, at]);
      return p;
    };
    const opened = async (ref: string) => (await db.query<{ c: string }>(`select kind || ' ' || (payload->>'reason') as c from ops.case where payload->>'paymentRef' = $1 or payload->>'externalId' = $1 order by 1`, [ref])).rows.map((r) => r.c);
    const [TEN_DAYS_AGO, THAT_DAY] = ['2026-10-23T09:00:00Z', '2026-11-01T10:00:00Z'];

    it.each([
      ['declined', 'returned', TEN_DAYS_AGO],
      ['refunded', 'refunded', TEN_DAYS_AGO],
      ['declined', 'returned', THAT_DAY],
      ['refunded', 'refunded', THAT_DAY],
    ] as const)('%s: one fee case with the reason %s and one refund row for a payment of %s; a rerun opens none', async (status, reason, at) => {
      const p = await recorded(at, status);
      const applied = vi.spyOn(app.services.usCollections, 'applyPayment');
      for (let night = 0; night < 2; night++) {
        await run([p]);
        expect(applied).toHaveBeenCalledTimes(1); // not handed over again once its refund row is there
        expect(await opened(p.paymentRef)).toEqual([`us_fee_collection ${reason}`]);
        expect((await db.query<{ kind: string }>('select kind from org.fee_external_payment where provider_payment_ref = $1 order by seq', [p.paymentRef])).rows.map((r) => r.kind)).toEqual(['payment', 'refund']);
      }
      applied.mockRestore();
    });

    it.each(['declined', 'refunded'] as const)('a %s payment of an earlier day that was never recorded is left as it is', async (status) => {
      const p = await recorded(TEN_DAYS_AGO, status);
      await db.query('delete from org.fee_external_payment where provider_payment_ref = $1', [p.paymentRef]);
      await run([p]);
      expect(await opened(p.paymentRef)).toEqual([]);
      expect((await db.query('select 1 from org.fee_external_payment where provider_payment_ref = $1', [p.paymentRef])).rows).toEqual([]);
    });

    it('a returned payment that is listed as paid again opens one more fee case and no break; a rerun opens none', async () => {
      const p = await recorded(TEN_DAYS_AGO, 'declined');
      await run([p]);
      for (let night = 0; night < 2; night++) {
        await run([{ ...p, status: 'paid' }]);
        expect(await opened(p.paymentRef)).toEqual(['us_fee_collection paid_after_return', 'us_fee_collection returned']);
      }
    });

    it('a recorded payment that is still listed as paid is not handed over', async () => {
      const p = await recorded(TEN_DAYS_AGO, 'paid');
      const applied = vi.spyOn(app.services.usCollections, 'applyPayment');
      await run([p]);
      expect(applied).not.toHaveBeenCalled();
      applied.mockRestore();
      expect(await opened(p.paymentRef)).toEqual([]);
    });

    it('a payment that comes with the return of the earlier one counts, whichever the provider lists first', async () => {
      for (const flip of [false, true]) {
        const gone = await recorded(TEN_DAYS_AGO, 'declined');
        const next = { ...payment(gone.intentRef), amount: gone.amount };
        await run(flip ? [next, gone] : [gone, next]);
        expect(await opened(gone.paymentRef)).toEqual(['us_fee_collection returned']);
        expect(await opened(next.paymentRef)).toEqual(['recon_break payment_row_created']);
      }
    });

    it('a row recorded that day whose payment is declined and could not be written as returned keeps its break', async () => {
      const p = await recorded(THAT_DAY, 'declined', false);
      await run([p]);
      expect(await opened(p.paymentRef)).toEqual(['recon_break row_for_declined_payment']);
    });
  });

  it('a recently capped market loses the cover: the same kind of payment breaks', async () => {
    const before = await load({ state: 'settled', ageDays: 5 });
    await run([before]);
    expect(await withoutPage()).not.toContain(before.paymentRef);
    await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'recon_break', 'hosted-load-recon:capped:US:2026-11-01', 'medium', 'open', '{}', $2)`, [uuidv7(RUN), RUN]);
    const capped = await load({ state: 'settled', ageDays: 5 });
    await run([capped]);
    expect(await withoutPage()).toContain(capped.paymentRef);
  });

  // T-1477: the cover follows the 120-day window, less the one-day margin (119 days).
  it('U3: a load inside the window (less a day) covers its payment; the margin day and older keep the break', async () => {
    await db.query(`delete from ops.case where dedupe_key like 'hosted-load-recon:capped:%'`);
    const settled31 = await load({ state: 'settled', ageDays: 31 });
    const expired31 = await load({ state: 'failed', ageDays: 31, code: 'PAGE_EXPIRED' });
    const settled118 = await load({ state: 'settled', ageDays: 118 });
    const margin = await load({ state: 'settled', ageDays: 120 });
    const older = await load({ state: 'settled', ageDays: 121 });
    await run([settled31, expired31, settled118, margin, older], ['US', 'IL']);
    const broken = await withoutPage();
    expect(broken).not.toContain(settled31.paymentRef);
    expect(broken).not.toContain(expired31.paymentRef);
    expect(broken).not.toContain(settled118.paymentRef);
    expect(broken).toEqual(expect.arrayContaining([margin.paymentRef, older.paymentRef]));
    const amount = (await db.query<{ a: { minor: string } }>(`select payload->'amount' as a from ops.case where kind = 'recon_break' and payload->>'externalId' = $1 and payload->>'reason' = 'payment_without_page'`, [margin.paymentRef])).rows[0]!.a;
    expect(BigInt(amount.minor)).toBe(10_000n);
  });

  // T-1476: the cover also needs the load's market bound to crowded now, else the hosted recon reads nothing and the payment would be reconciled nowhere.
  it('U2: a market whose funding is not bound to crowded loses the cover; a link not under crowded never had it', async () => {
    await db.query(`delete from ops.case where dedupe_key like 'hosted-load-recon:capped:%'`);
    const bound = await load({ state: 'settled', ageDays: 5 });
    await run([bound], ['US', 'IL']);
    expect(await withoutPage()).not.toContain(bound.paymentRef);
    const moved = await load({ state: 'settled', ageDays: 5 });
    await run([moved], ['IL']);
    expect(await withoutPage()).toContain(moved.paymentRef);
    const raised = (await cases()).find((c) => c.ref === moved.paymentRef && c.reason === 'payment_without_page');
    expect(raised).toBeDefined();
    const amount = (await db.query<{ a: { minor: string } }>(`select payload->'amount' as a from ops.case where kind = 'recon_break' and payload->>'externalId' = $1 and payload->>'reason' = 'payment_without_page'`, [moved.paymentRef])).rows[0]!.a;
    expect(BigInt(amount.minor)).toBe(10_000n);
    const none = await load({ state: 'settled', ageDays: 5 });
    await run([none], []);
    expect(await withoutPage()).toContain(none.paymentRef);
    // Controls, with no market bound: a fee-item page payment still takes its row path, an intent linked to nothing still breaks.
    // A fresh fee page: the simulator answers a repeat pay with the first payment, so an old page would test nothing.
    const freshItem = uuidv7(RUN);
    await db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at, created_at, batch_id) values ($1, $2, $3, 'Tuition', 25000, 'USD', 'due', '2026-12-01', $4, $5)`, [freshItem, INST, uuidv7(RUN), RUN, BATCH]);
    await app.services.usCollections.collect(INST, BATCH, { funders: [{ feeItemId: freshItem, name: 'Funder U2', email: 'u2@example.org', mobile: '+14155550288' }] }, ACTOR, RUN);
    const fee = sim().pay((await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'fee_item_us_intent' and entity_id = $1`, [freshItem])).rows[0]!.external_id).payment;
    const unlinked = payment('chy:coly:inty');
    await run([fee, unlinked], []);
    expect((await cases()).find((c) => c.ref === fee.paymentRef)?.reason).toBe('payment_row_created');
    expect(await withoutPage()).not.toContain(fee.paymentRef);
    expect(await withoutPage()).toContain(unlinked.paymentRef);
    // A link not under crowded is not the hosted recon's, even when it is under the institution's own provider name.
    await nameBank('sim');
    try {
      const other = await load({ state: 'settled', ageDays: 5, provider: 'sim' });
      await run([other], ['US', 'IL']);
      expect(await withoutPage()).toContain(other.paymentRef);
    } finally {
      await nameBank('crowded');
    }
  });
});

// T-1520 (owner decision F7): the recon runs on `institutions.usBankingRecon` alone, and finds what it finds with `institutions.usBanking`.
describe('R7: the recon-only flag (T-1520, TST-INS-026)', () => {
  const RUN2 = new Date('2026-11-20T03:30:00Z'); // reconciles 2026-11-19, a day the earlier cases left alone
  const stray: CollectedPayment = { paymentRef: 'r7pay0001', intentRef: 'chr7:colr7:intr7', collectionRef: 'chr7:colr7', amount: money(1_100n, 'USD'), status: 'paid', paidAt: new Date('2026-11-19T09:00:00Z') } as CollectedPayment;
  const dayCases = async () => (await db.query<{ reason: string; ref: string }>(`select payload->>'reason' as reason, payload->>'externalId' as ref from ops.case where kind = 'recon_break' and payload->>'day' = '2026-11-19'`)).rows;

  it('a clean day opens no case and a payment for a page we never made opens payment_without_page, as with institutions.usBanking', async () => {
    const only = ['institutions.usBankingRecon'];
    expect(await job(only, () => RUN2).run(RUN2)).toMatchObject({ day: '2026-11-19', institutions: 1, clean: 1, breaks: 0, outages: 0 });
    expect(await dayCases()).toEqual([]);
    const read = vi.spyOn(port(), 'collectPayments').mockImplementation(async function* () {
      yield stray;
    });
    try {
      expect(await job(only, () => RUN2).run(RUN2)).toMatchObject({ day: '2026-11-19', institutions: 1, breaks: 1 });
    } finally {
      read.mockRestore();
    }
    expect(await dayCases()).toEqual([{ reason: 'payment_without_page', ref: 'r7pay0001' }]);
  });
});

// T-2298: a worker told both markets reads the US institutions too, each through its own market's port, in one run.
describe('the institutions of each market the worker is told to cover (T-2298, TST-INS-026)', () => {
  const RUN3 = new Date('2026-11-25T03:30:00Z'); // reconciles 2026-11-24
  const stray: CollectedPayment = { paymentRef: 'r8pay0001', intentRef: 'chr8:colr8:intr8', collectionRef: 'chr8:colr8', amount: money(1_100n, 'USD'), status: 'paid', paidAt: new Date('2026-11-24T09:00:00Z') } as CollectedPayment;
  const dayCases = async () => (await db.query<{ reason: string; ref: string; inst: string }>(`select payload->>'reason' as reason, payload->>'externalId' as ref, payload->>'institutionId' as inst from ops.case where kind = 'recon_break' and payload->>'day' = '2026-11-24'`)).rows;
  const run = async (covers: readonly Market[]) => {
    const asked: Market[] = [];
    const byMarket = (m: Market) => (asked.push(m), host.registry.resolve<InstitutionBankingPort>('institution-banking', m));
    const flags = new StaticFlags(undefined, { 'institutions.usBankingRecon': true });
    return { report: await new UsBankingRecon(db, flags, app.services.usCollections, byMarket, 'IL', covers, () => ['US', 'IL'], () => RUN3, async () => undefined).run(RUN3), asked };
  };

  it('with IL alone a US institution is not read; with IL and US one run reads it once and opens one case for its break', async () => {
    await db.query(`update org.institution set market = 'US' where id = $1`, [INST]);
    const read = vi.spyOn(port(), 'collectPayments').mockImplementation(async function* () {
      yield stray;
    });
    try {
      expect(await run(['IL'])).toMatchObject({ report: { institutions: 0, breaks: 0 }, asked: [] });
      expect(read).not.toHaveBeenCalled();
      expect(await run(['IL', 'US'])).toMatchObject({ report: { institutions: 1, breaks: 1 }, asked: ['US'] });
      expect(read).toHaveBeenCalledTimes(1);
      expect(await dayCases()).toEqual([{ reason: 'payment_without_page', ref: 'r8pay0001', inst: INST }]);
      // The next run the same day finds the case it opened.
      expect(await run(['IL', 'US'])).toMatchObject({ report: { institutions: 1, breaks: 0 } });
      expect(await dayCases()).toHaveLength(1);
    } finally {
      read.mockRestore();
      await db.query(`update org.institution set market = 'IL' where id = $1`, [INST]);
    }
  });
});
