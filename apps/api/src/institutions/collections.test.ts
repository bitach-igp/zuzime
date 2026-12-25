// Collections (T-0606, TST-INS-006) end to end: a paid fee item produces a receipt number, one journal and
// one settled transfer of kind fee (paid twice is the same receipt); a journal left without its row by a
// crash is caught up on the next read and the next pay; the institution's month lists it with the roster
// name as data; the export over HTTP carries the same totals; staff of another institution are refused.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { runLoad } from '../wallet/loads.ts';
import { CollectionsService, feeKey, receiptNumber, type FeeItemView, type Receipt } from './collections.ts';
import { sheetCells, unzipStored, type ExportFile } from './export.ts';
import { signedUp } from '../test-accounts.ts';
import { decideKyb } from '../test-institution.ts';

let db: TestDatabase;
let app: App;
const NOW = new Date('2026-11-10T09:00:00Z');
let member = '';
let access = '';
let stepUpToken = '';
let passkey: SimPasskeyDevice;
let staffToken = '';
let otherStaffToken = '';
const INST = uuidv7(NOW);
const OTHER = uuidv7(NOW);
let feeId = '';
let bigFeeId = '';
let crashFeeId = '';

const call = (method: string, url: string, body?: unknown, h: Record<string, string> = {}) => dispatch(app, { method, url, headers: { authorization: `Bearer ${access}`, ...h }, rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
const pay = (id: string, key: string, h: Record<string, string> = {}) => call('POST', `/v1/fee-items/${id}/pay`, undefined, { 'idempotency-key': key, 'x-step-up': stepUpToken, ...h });
const available = async () => (await app.services.accounts.purses(member)).find((p) => p.currency === 'ILS')!.available.minor;

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost();
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'institutions.money': true }) });
  const s = app.services;
  const started = await s.otp.start({ phone: '+972509000001', locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  passkey = device;
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
  access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  member = principal.partyId;
  const su = await s.stepUp.start(principal);
  stepUpToken = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  await runLoad(s.loads, { payerPartyId: member, memberPartyId: member, method: 'card', amount: money(30_000n, 'ILS'), paymentMethodId: 'pm_ok' }, 'col-fund', NOW);

  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL'), ($2, 'Other', 'IL')`, [INST, OTHER]);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [uuidv7(NOW), INST, member]);
  feeId = uuidv7(NOW);
  bigFeeId = uuidv7(NOW);
  crashFeeId = uuidv7(NOW);
  await db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at) values ($1, $2, $3, 'Tuition, term 1 <b>', 12000, 'ILS', 'due', '2026-11-30'), ($4, $2, $3, 'Building fund', 500000, 'ILS', 'due', '2026-11-30'), ($5, $2, $3, 'Trip', 3000, 'ILS', 'due', '2026-10-31')`, [feeId, INST, member, bigFeeId, crashFeeId]);
  const staffA = uuidv7(NOW);
  const staffB = uuidv7(NOW);
  await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance'), ($3, $4, 'finance')`, [staffA, INST, staffB, OTHER]);
  staffToken = (await s.tokens.issue({ partyId: await signedUp(s.identity, staffA, ['org_finance']), deviceId: 'web', roles: ['org_finance'] })).accessToken;
  otherStaffToken = (await s.tokens.issue({ partyId: await signedUp(s.identity, staffB, ['org_finance']), deviceId: 'web', roles: ['org_finance'] })).accessToken;
}, 60_000);
afterAll(async () => db.close());

describe('TST-INS-006', () => {
  it('a paid fee item produces a receipt number and one journal; paying again is the same receipt; the member sees it on the list', async () => {
    const before = await available();
    const due = (await call('GET', '/v1/fee-items')).body as { items: FeeItemView[] };
    expect(due.items.map((f) => [f.status, f.description])).toEqual([
      ['due', 'Trip'],
      ['due', 'Tuition, term 1 <b>'],
      ['due', 'Building fund'],
    ]);
    expect((await pay(feeId, 'pay-fee-1', { 'x-step-up': '' })).body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    const r = await pay(feeId, 'pay-fee-1');
    expect(r.status).toBe(200);
    const receipt = r.body as Receipt;
    const journal = (await db.query<{ id: string; kind: string; effective_at: string | Date; metadata: Record<string, unknown> }>(`select id, kind, effective_at, metadata from ledger.journal where idempotency_key = $1`, [feeKey(feeId)])).rows[0]!;
    expect(receipt).toEqual({ receiptNumber: receiptNumber(journal.id, NOW), feeItemId: feeId, institutionId: INST, institutionName: 'Yeshivat Example', memberPartyId: member, description: 'Tuition, term 1 <b>', amount: { minor: '12000', currency: 'ILS' }, paidAt: NOW.toISOString(), journalId: journal.id });
    expect(receipt.receiptNumber).toMatch(/^ZUZ-202611-[0-9A-F]{12}$/);
    expect(receipt.receiptNumber.slice(-12)).toBe(journal.id.replaceAll('-', '').slice(-12).toUpperCase()); // the random tail, never the shared timestamp
    expect(journal.kind).toBe('fee');
    // The payment is a transfer like any other movement: kind fee, settled, carrying the journal.
    const transfer = await app.services.transfers.byKey(feeKey(feeId));
    expect(transfer).toMatchObject({ kind: 'fee', state: 'settled', fromPartyId: member, journalId: journal.id, amount: money(12_000n, 'ILS') });
    expect((await app.services.transfers.history(transfer!.id)).map((h) => h.to)).toEqual(['created', 'submitted', 'settled']);
    expect(journal.metadata).toMatchObject({ institutionId: INST, memberPartyId: member, feeItemId: feeId });
    expect(await available()).toBe(before - 12_000n);
    const sides = (await db.query<{ type: string; amount_minor: string }>(`select a.type::text, p.amount_minor::text from ledger.posting p join ledger.account a on a.id = p.account_id where p.journal_id = $1 order by a.type::text`, [journal.id])).rows;
    expect(sides).toEqual([
      { type: 'institution_master', amount_minor: '-12000' },
      { type: 'wallet', amount_minor: '12000' },
    ]);
    // The fee lands in this institution's own account (T-0613), not a shared one, and the other institution holds nothing.
    expect(await app.services.accounts.institutionBalance(INST, 'ILS')).toEqual(money(12_000n, 'ILS'));
    expect(await app.services.accounts.institutionBalance(OTHER, 'ILS')).toEqual(money(0n, 'ILS'));
    // Again, with any key: the same receipt, nothing more moves.
    expect((await pay(feeId, 'pay-fee-2')).body).toEqual(receipt);
    expect(await available()).toBe(before - 12_000n);
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [feeKey(feeId)])).rows[0]).toEqual({ n: 1 });
    const after = (await call('GET', '/v1/fee-items')).body as { items: FeeItemView[] };
    expect(after.items.find((f) => f.id === feeId)).toMatchObject({ status: 'paid', receipt: { receiptNumber: receipt.receiptNumber } });
    // Not enough for the big one; someone else's fee is not found; a waived fee is final.
    expect((await pay(bigFeeId, 'pay-fee-big')).body).toMatchObject({ code: 'INSUFFICIENT_FUNDS', available: '18000' });
    expect((await pay(uuidv7(NOW), 'pay-fee-ghost')).status).toBe(404);
    await db.query(`update org.fee_item set status = 'waived' where id = $1`, [bigFeeId]);
    expect((await pay(bigFeeId, 'pay-fee-waived')).body).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('a journal the ledger holds without its row (a crash after posting) reads as paid and is caught up by the next pay, with nothing moved twice', async () => {
    // The crash: the fee journal posted (dated in October), then the process died before the row and the transfer were touched.
    const s = app.services;
    const wallet = await s.accounts.memberAccount(member, 'wallet', 'ILS');
    const master = await s.accounts.institutionAccount(INST, 'ILS');
    const posted = await s.ledger.post({ idempotencyKey: feeKey(crashFeeId), kind: 'fee', effectiveAt: new Date('2026-10-20T10:00:00Z'), postings: [{ accountId: wallet, currency: 'ILS', amountMinor: 3_000n }, { accountId: master, currency: 'ILS', amountMinor: -3_000n }], metadata: { institutionId: INST, memberPartyId: member, feeItemId: crashFeeId, description: 'Trip' } });
    const before = await available();
    const list = (await call('GET', '/v1/fee-items')).body as { items: FeeItemView[] };
    expect(list.items.find((f) => f.id === crashFeeId)).toMatchObject({ status: 'paid', receipt: { journalId: posted.id, receiptNumber: receiptNumber(posted.id, new Date('2026-10-20T10:00:00Z')) } });
    expect((await db.query<{ status: string }>('select status from org.fee_item where id = $1', [crashFeeId])).rows[0]).toEqual({ status: 'due' });
    const r = await pay(crashFeeId, 'pay-fee-crash');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ journalId: posted.id, description: 'Trip', amount: { minor: '3000', currency: 'ILS' } });
    expect(await available()).toBe(before);
    expect((await db.query<{ status: string }>('select status from org.fee_item where id = $1', [crashFeeId])).rows[0]).toEqual({ status: 'paid' });
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [feeKey(crashFeeId)])).rows[0]).toEqual({ n: 1 });
  });

  it('the institution\'s staff list the month with roster names as data and export it; the totals equal the ledger; other staff are refused', async () => {
    const owedId = uuidv7(NOW);
    await db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at) values ($1, $2, $3, 'Lab fee', 4500, 'ILS', 'due', '2026-12-15')`, [owedId, INST, member]);
    const list = await dispatch(app, { method: 'GET', url: `/v1/institutions/${INST}/collections?month=2026-11`, headers: { authorization: `Bearer ${staffToken}` }, rawBody: '', now: NOW });
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ month: '2026-11', items: [{ feeItemId: feeId, memberName: 'Noa Example', amount: { minor: '12000', currency: 'ILS' } }], total: [{ minor: '12000', currency: 'ILS' }] });
    // Who still owes (T-0611): the unpaid Lab fee, due next month, with its total in bigint text.
    expect(list.body).toMatchObject({ owed: [{ feeItemId: owedId, memberName: 'Noa Example', description: 'Lab fee', amount: { minor: '4500', currency: 'ILS' }, dueAt: '2026-12-15' }], owedTotal: [{ minor: '4500', currency: 'ILS' }] });
    // October holds the Trip the crash test left on the ledger; September nothing.
    expect((await dispatch(app, { method: 'GET', url: `/v1/institutions/${INST}/collections?month=2026-10`, headers: { authorization: `Bearer ${staffToken}` }, rawBody: '', now: NOW })).body).toMatchObject({ items: [{ feeItemId: crashFeeId, description: 'Trip', amount: { minor: '3000', currency: 'ILS' } }], total: [{ minor: '3000', currency: 'ILS' }] });
    expect((await dispatch(app, { method: 'GET', url: `/v1/institutions/${INST}/collections?month=2026-09`, headers: { authorization: `Bearer ${staffToken}` }, rawBody: '', now: NOW })).body).toMatchObject({ items: [], total: [] });
    expect((await dispatch(app, { method: 'GET', url: `/v1/institutions/${INST}/collections?month=2026-1`, headers: { authorization: `Bearer ${staffToken}` }, rawBody: '', now: NOW })).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await dispatch(app, { method: 'GET', url: `/v1/institutions/${INST}/collections?month=2026-11`, headers: { authorization: `Bearer ${otherStaffToken}` }, rawBody: '', now: NOW })).body).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect((await dispatch(app, { method: 'GET', url: `/v1/institutions/${INST}/collections?month=2026-11`, headers: { authorization: `Bearer ${access}` }, rawBody: '', now: NOW })).body).toMatchObject({ code: 'FORBIDDEN' });

    const csv = await dispatch(app, { method: 'GET', url: `/v1/institutions/${INST}/collections/export?month=2026-11&format=csv`, headers: { authorization: `Bearer ${staffToken}` }, rawBody: '', now: NOW });
    expect(csv.status).toBe(200);
    const f = csv.body as ExportFile;
    expect(f).toMatchObject({ filename: `zuz-${INST.slice(0, 8)}-2026-11-ILS.csv`, rows: 1, totals: { allowancesOut: { minor: '0' }, feesIn: { minor: '12000' }, net: { minor: '12000' } } });
    const text = Buffer.from(f.base64, 'base64').toString('utf8');
    expect(text).toContain('fee,Noa Example,');
    expect(text).toContain('"Tuition, term 1 <b>"');
    const xlsx = (await dispatch(app, { method: 'GET', url: `/v1/institutions/${INST}/collections/export?month=2026-11&format=xlsx`, headers: { authorization: `Bearer ${staffToken}` }, rawBody: '', now: NOW })).body as ExportFile;
    const sheet = sheetCells(unzipStored(new Uint8Array(Buffer.from(xlsx.base64, 'base64'))).get('xl/worksheets/sheet1.xml')!);
    expect(sheet[1]).toEqual(['2026-11-10', expect.any(String), 'fee', 'Noa Example', member, 'Tuition, term 1 <b>', '12000', 'ILS', '₪120.00']);
    expect(sheet).toHaveLength(7);
    expect((await dispatch(app, { method: 'GET', url: `/v1/institutions/${INST}/collections/export?month=2026-11&format=pdf`, headers: { authorization: `Bearer ${staffToken}` }, rawBody: '', now: NOW })).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await dispatch(app, { method: 'GET', url: `/v1/institutions/${INST}/collections/export?month=2026-11&format=csv`, headers: { authorization: `Bearer ${otherStaffToken}` }, rawBody: '', now: NOW })).body).toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('TST-INS-006: a fee is paid only from what the purse holds (T-2012)', () => {
  const T = new Date('2027-03-10T09:00:00Z');
  const inst = uuidv7(T);
  beforeAll(() => db.query(`insert into org.institution (id, name, market) values ($1, 'Seminar Example', 'IL')`, [inst]));
  afterEach(() => vi.restoreAllMocks());

  /** A member holding exactly their one fee of 50 shekels. */
  async function round() {
    const s = app.services;
    const [party, fee] = [uuidv7(T), uuidv7(T)];
    await s.accounts.provisionMember(party);
    await db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at) values ($1, $2, $3, 'Trip', 5000, 'ILS', 'due', '2027-03-31')`, [fee, inst, party]);
    const wallet = await s.accounts.memberAccount(party, 'wallet', 'ILS');
    const partner = await s.accounts.systemAccount('partner_settlement', 'ILS');
    let moves = 0;
    /** Into the purse, or out of it when negative. */
    const move = (amount: bigint) => s.ledger.post({ idempotencyKey: `t2012:${fee}:${(moves += 1)}`, kind: 'load', postings: [{ accountId: partner, currency: 'ILS', amountMinor: amount }, { accountId: wallet, currency: 'ILS', amountMinor: -amount }] });
    await move(5_000n);
    const read = async () => ({
      fee: (await db.query<{ status: string }>('select status from org.fee_item where id = $1', [fee])).rows[0]!.status,
      // This member's transfers, one for each attempt, in the order of their keys.
      transfers: (await db.query<{ state: string; failure_code: string | null }>('select state, failure_code from ops.transfer where from_party_id = $1 order by idempotency_key', [party])).rows.map((x) => (x.failure_code ? `${x.state}:${x.failure_code}` : x.state)),
      journals: (await db.query('select 1 from ledger.journal where idempotency_key = $1', [feeKey(fee)])).rows.length,
      events: (await db.query(`select 1 from ops.outbox where type = 'collection.paid' and aggregate_id = $1`, [fee])).rows.length,
      purse: -(await s.ledger.balance(wallet, 'ILS')),
    });
    /** The transfer the fee's journal names, by its key. */
    const paidBy = async () => (await db.query<{ k: string }>('select t.idempotency_key as k from ledger.journal j join ops.transfer t on t.id = j.transfer_id where j.idempotency_key = $1', [feeKey(fee)])).rows[0]?.k;
    return { party, fee, wallet, move, read, paidBy, pay: () => s.collections.pay(party, fee, T) };
  }
  /** Runs `then` where the payment finds the institution's account: past the check of the purse, before the journal. */
  function beforeJournal(then: () => Promise<unknown>) {
    const { accounts } = app.services;
    const real = accounts.institutionAccount.bind(accounts);
    vi.spyOn(accounts, 'institutionAccount').mockImplementationOnce(async (id, currency) => {
      await then();
      return real(id, currency);
    });
  }

  it('money that leaves between the check and the journal: 422, no journal, the fee due; paid later, one journal and one receipt, which an empty purse answers too', async () => {
    const r = await round();
    beforeJournal(() => r.move(-1n));
    await expect(r.pay()).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS', message: 'Not enough in the purse for this fee', extra: { available: '4999', currency: 'ILS' } });
    expect(await r.read()).toEqual({ fee: 'due', transfers: ['failed:INSUFFICIENT_FUNDS'], journals: 0, events: 0, purse: 4_999n });
    await expect(r.pay()).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    await r.move(1n);
    const receipt = await r.pay();
    const paid = { fee: 'paid', transfers: ['failed:INSUFFICIENT_FUNDS', 'settled'], journals: 1, events: 1, purse: 0n };
    expect(await r.paidBy()).toBe(`${feeKey(r.fee)}:2`);
    expect(await r.read()).toEqual(paid);
    expect(await r.pay()).toEqual(receipt);
    expect(await r.read()).toEqual(paid);
  });

  it.each(['submitted', 'settled', 'failed'] as const)('a payment whose transfer another request has %s before this one submits it goes on, unless the transfer ended unpaid', async (how) => {
    const r = await round();
    const { transfers } = app.services;
    const real = transfers.apply.bind(transfers);
    let first: unknown;
    vi.spyOn(transfers, 'apply').mockImplementationOnce(async (id, event, when, extra) => {
      expect(event).toBe('submit');
      if (how === 'submitted') await real(id, 'submit', when);
      else if (how === 'settled') first = await r.pay();
      else await real(id, 'fail', when, { failureCode: 'STOPPED', reason: 'ended by another' });
      return real(id, event, when, extra);
    });
    if (how === 'failed') {
      await expect(r.pay()).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await r.read()).toEqual({ fee: 'due', transfers: ['failed:STOPPED'], journals: 0, events: 0, purse: 5_000n });
      await r.pay();
      expect(await r.read()).toEqual({ fee: 'paid', transfers: ['failed:STOPPED', 'settled'], journals: 1, events: 1, purse: 0n });
      return;
    }
    const receipt = await r.pay();
    if (how === 'settled') expect(receipt).toEqual(first);
    expect(await r.read()).toEqual({ fee: 'paid', transfers: ['settled'], journals: 1, events: 1, purse: 0n });
  });

  it('a payment that another request settles first answers the same receipt', async () => {
    const r = await round();
    const { transfers } = app.services;
    const real = transfers.apply.bind(transfers);
    let first: unknown;
    let raced = false;
    vi.spyOn(transfers, 'apply').mockImplementation(async (id, event, when, extra) => {
      if (event === 'settle' && !raced) {
        raced = true;
        first = await r.pay();
      }
      return real(id, event, when, extra);
    });
    expect(await r.pay()).toEqual(first);
    expect(await r.read()).toEqual({ fee: 'paid', transfers: ['settled'], journals: 1, events: 1, purse: 0n });
  });

  it('a purse emptied by this fee answers its receipt, not a shortage', async () => {
    const r = await round();
    const { accounts } = app.services;
    const real = accounts.purses.bind(accounts);
    let first: unknown;
    vi.spyOn(accounts, 'purses').mockImplementationOnce(async (party) => {
      first = await r.pay();
      return real(party);
    });
    expect(await r.pay()).toEqual(first);
    expect(await r.read()).toMatchObject({ transfers: ['settled'], journals: 1, purse: 0n });
  });

  /** What happens to a fee between the check and the journal, and the answer it gets. */
  const BETWEEN: readonly [string, string, (fee: string) => Promise<unknown>][] = [
    [
      'given a payment page',
      'This fee is collected through its payment page',
      async (fee) => {
        const batch = uuidv7(T);
        await db.query(`insert into org.fee_batch (id, idempotency_key, institution_id, description, amount_minor, currency, due_at, member_count, request_hash, created_by, created_at) values ($1, $2, $3, 'Trip', 5000, 'ILS', '2027-03-31', 1, 'h', $4, $5)`, [batch, `batch-${batch}`, inst, uuidv7(T), T]);
        await db.query('insert into org.fee_us_collect (fee_item_id, institution_id, batch_id, requested_by, created_at) values ($1, $2, $3, $4, $5)', [fee, inst, batch, uuidv7(T), T]);
      },
    ],
    ['waived', 'This fee was waived', (fee) => db.query(`update org.fee_item set status = 'waived' where id = $1`, [fee])],
    ['marked paid', 'This fee is marked paid without a payment on the ledger', (fee) => db.query(`update org.fee_item set status = 'paid' where id = $1`, [fee])],
  ];
  it.each(BETWEEN)('a fee %s between the check and the journal: 409, no journal, the transfer failed', async (_what, message, happens) => {
    const r = await round();
    beforeJournal(() => happens(r.fee));
    await expect(r.pay()).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message });
    expect(await r.read()).toMatchObject({ transfers: ['failed:IDEMPOTENCY_CONFLICT'], journals: 0, events: 0, purse: 5_000n });
  });

  it('a transfer that ends before the journal takes no journal: 409, the fee due', async () => {
    const r = await round();
    const { transfers } = app.services;
    beforeJournal(async () => transfers.apply((await transfers.byKey(feeKey(r.fee)))!.id, 'fail', T, { failureCode: 'STOPPED' }));
    await expect(r.pay()).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await r.read()).toEqual({ fee: 'due', transfers: ['failed:STOPPED'], journals: 0, events: 0, purse: 5_000n });
  });

  it('a third attempt takes the third key, and a fee is paid once whatever the number of attempts', async () => {
    const r = await round();
    for (let n = 0; n < 2; n += 1) {
      beforeJournal(() => r.move(-1n));
      await expect(r.pay()).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
      await r.move(1n);
    }
    const receipt = await r.pay();
    expect(await r.paidBy()).toBe(`${feeKey(r.fee)}:3`);
    expect(await r.pay()).toEqual(receipt);
    expect(await r.read()).toEqual({ fee: 'paid', transfers: ['failed:INSUFFICIENT_FUNDS', 'failed:INSUFFICIENT_FUNDS', 'settled'], journals: 1, events: 1, purse: 0n });
  });

  /** Runs `then` where a refused attempt is about to end. */
  function beforeEnd(then: (end: () => Promise<unknown>) => Promise<unknown>) {
    const { transfers } = app.services;
    const real = transfers.apply.bind(transfers);
    let done = false;
    vi.spyOn(transfers, 'apply').mockImplementation(async (id, event, when, extra) => {
      if (event === 'fail' && !done) {
        done = true;
        await then(() => real(id, 'fail', when, { failureCode: 'STOPPED' }));
      }
      return real(id, event, when, extra);
    });
  }

  it('a refusal that meets a journal posted by then answers its receipt, and the transfer is not failed', async () => {
    const r = await round();
    const { ledger, accounts, transfers } = app.services;
    let first: { id: string } | undefined;
    beforeJournal(() => r.move(-1n));
    // Another request pays the fee whole, and stops after its journal: the transfer is still submitted.
    beforeEnd(async () => {
      await r.move(1n);
      const t = (await transfers.byKey(feeKey(r.fee)))!;
      const master = await accounts.institutionAccount(inst, 'ILS');
      first = await ledger.post({ idempotencyKey: feeKey(r.fee), kind: 'fee', effectiveAt: T, transferId: t.id, postings: [{ accountId: r.wallet, currency: 'ILS', amountMinor: 5_000n }, { accountId: master, currency: 'ILS', amountMinor: -5_000n }] });
    });
    const receipt = await r.pay();
    expect(receipt.journalId).toBe(first!.id);
    expect(await r.read()).toEqual({ fee: 'paid', transfers: ['settled'], journals: 1, events: 1, purse: 0n });
  });

  it('a refusal of an attempt that another request has ended answers the refusal', async () => {
    const r = await round();
    beforeJournal(() => r.move(-1n));
    beforeEnd((end) => end());
    await expect(r.pay()).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(await r.read()).toEqual({ fee: 'due', transfers: ['failed:STOPPED'], journals: 0, events: 0, purse: 4_999n });
  });

  it.each([new Error('connection lost'), new DomainError('IDEMPOTENCY_CONFLICT', 'Duplicate posting in journal')])('an error of the posting that is no refusal of the fee ends nothing: $message', async (error) => {
    const r = await round();
    vi.spyOn(app.services.ledger, 'postNoOverdraft').mockRejectedValueOnce(error);
    await expect(r.pay()).rejects.toBe(error);
    expect(await r.read()).toEqual({ fee: 'due', transfers: ['submitted'], journals: 0, events: 0, purse: 5_000n });
  });

  /** Fails the next transaction that writes `collection.paid`, after that write. */
  function loseAfterEvent() {
    const real = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation((fn) =>
      real((tx) =>
        fn({
          query: async (sql, args) => {
            const x = await tx.query(sql, args);
            if (sql.includes('ops.outbox') && args?.includes('collection.paid')) throw new Error('connection lost');
            return x as never;
          },
        }),
      ),
    );
  }

  it('the settle, the paid fee and its event are one transaction, on the transfer the journal names', async () => {
    const r = await round();
    beforeJournal(() => r.move(-1n));
    await expect(r.pay()).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    await r.move(1n);
    loseAfterEvent();
    // The second attempt posts its journal and stops in the bookkeeping that follows.
    await expect(r.pay()).rejects.toThrow('connection lost');
    const stopped = { fee: 'due', transfers: ['failed:INSUFFICIENT_FUNDS', 'submitted'], journals: 1, events: 0, purse: 0n };
    expect(await r.read()).toEqual(stopped);
    await expect(r.pay()).rejects.toThrow('connection lost');
    expect(await r.read()).toEqual(stopped);
    vi.restoreAllMocks();
    await r.pay();
    expect(await r.read()).toEqual({ ...stopped, fee: 'paid', transfers: ['failed:INSUFFICIENT_FUNDS', 'settled'], events: 1 });
  });

  it('a journal whose transfer is already settled still marks the fee paid, with its event', async () => {
    const r = await round();
    loseAfterEvent();
    await expect(r.pay()).rejects.toThrow('connection lost');
    vi.restoreAllMocks();
    const { transfers } = app.services;
    const t = (await transfers.byKey(feeKey(r.fee)))!;
    if (t.state !== 'settled') await transfers.apply(t.id, 'settle', T);
    await r.pay();
    expect(await r.read()).toEqual({ fee: 'paid', transfers: ['settled'], journals: 1, events: 1, purse: 0n });
  });

  it.each(['another kind', 'another member'] as const)('a transfer of %s under the key of an attempt is not used: the next number is taken and the fee is paid once', async (whose) => {
    const r = await round();
    const { transfers } = app.services;
    const foreign = whose === 'another kind' ? { kind: 'p2p' as const, fromPartyId: r.party } : { kind: 'fee' as const, fromPartyId: uuidv7(T) };
    const made = await transfers.create({ idempotencyKey: feeKey(r.fee), ...foreign, amount: money(5_000n, 'ILS') }, T);
    await transfers.apply(made.id, 'submit', T);
    const receipt = await r.pay();
    expect(await r.paidBy()).toBe(`${feeKey(r.fee)}:2`);
    expect(await r.pay()).toEqual(receipt);
    expect((await transfers.get(made.id))!.state).toBe('submitted');
    expect(await r.read()).toMatchObject({ fee: 'paid', journals: 1, events: 1, purse: 0n });
  });
});

describe('TST-INS-006: a fee payment that stopped part way is finished by the sweep (T-2104)', () => {
  const T = new Date('2027-05-01T09:00:00Z');
  const at = (seconds: number) => new Date(T.getTime() + seconds * 1000);
  /** Five minutes after the payment stopped. */
  const DUE = at(300);
  /** Past every row a test leaves behind. */
  const MUCH_LATER = new Date('2030-01-01T00:00:00Z');
  const NONE = { paid: 0, stopped: 0, errors: {} };
  const inst = uuidv7(T);
  let sdb: TestDatabase;
  let swept: App;
  beforeAll(async () => {
    sdb = await createTestDatabase();
    swept = createApp({ db: sdb, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T, flags: new StaticFlags(undefined, { 'institutions.money': true }) });
    await sdb.query(`insert into org.institution (id, name, market) values ($1, 'Seminar Example', 'IL')`, [inst]);
  }, 60_000);
  afterAll(async () => sdb.close());
  beforeEach(async () => void (await swept.services.collections.finishStopped(MUCH_LATER)));
  afterEach(() => vi.restoreAllMocks());

  /** A member holding exactly their one fee of 50 shekels. */
  async function round() {
    const s = swept.services;
    const [party, fee] = [uuidv7(T), uuidv7(T)];
    await s.accounts.provisionMember(party);
    await sdb.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at) values ($1, $2, $3, 'Trip', 5000, 'ILS', 'due', '2027-05-31')`, [fee, inst, party]);
    const wallet = await s.accounts.memberAccount(party, 'wallet', 'ILS');
    const partner = await s.accounts.systemAccount('partner_settlement', 'ILS');
    await s.ledger.post({ idempotencyKey: `t2104:${fee}`, kind: 'load', postings: [{ accountId: partner, currency: 'ILS', amountMinor: 5_000n }, { accountId: wallet, currency: 'ILS', amountMinor: -5_000n }] });
    const read = async () => ({
      fee: (await sdb.query<{ status: string }>('select status from org.fee_item where id = $1', [fee])).rows[0]!.status,
      transfers: (await sdb.query<{ state: string; failure_code: string | null }>('select state, failure_code from ops.transfer where from_party_id = $1 order by idempotency_key', [party])).rows.map((x) => (x.failure_code ? `${x.state}:${x.failure_code}` : x.state)),
      journals: (await sdb.query('select 1 from ledger.journal where idempotency_key = $1', [feeKey(fee)])).rows.length,
      events: (await sdb.query(`select 1 from ops.outbox where type = 'collection.paid' and aggregate_id = $1`, [fee])).rows.length,
      purse: -(await s.ledger.balance(wallet, 'ILS')),
    });
    return { party, fee, wallet, read, pay: (now: Date = T) => s.collections.pay(party, fee, now) };
  }
  type Round = Awaited<ReturnType<typeof round>>;
  /** The payment stops at one step, as with a process that ends there. */
  async function stoppedAt(r: Round, step: 'submit' | 'journal' | 'settle', now: Date = T) {
    const { transfers, ledger } = swept.services;
    if (step === 'journal') vi.spyOn(ledger, 'postNoOverdraft').mockRejectedValueOnce(new Error('stopped'));
    else {
      const real = transfers.apply.bind(transfers);
      vi.spyOn(transfers, 'apply').mockImplementation(async (id, event, when, extra) => {
        if (event === step) throw new Error('stopped');
        return real(id, event, when, extra);
      });
    }
    await expect(r.pay(now)).rejects.toThrow('stopped');
    vi.restoreAllMocks();
  }
  /** Runs `then` where the sweep is about to end an attempt: past its read of the rows. */
  function beforeEnd(then: (id: string) => Promise<unknown>) {
    const { transfers } = swept.services;
    const real = transfers.apply.bind(transfers);
    let done = false;
    vi.spyOn(transfers, 'apply').mockImplementation(async (id, event, when, extra) => {
      if (event === 'fail' && !done) {
        done = true;
        await then(id);
      }
      return real(id, event, when, extra);
    });
  }
  const sweep = (now: Date, limit?: number) => swept.services.collections.finishStopped(now, limit);
  const UNTOUCHED = { fee: 'due', journals: 0, events: 0, purse: 5_000n };

  it('a stop after the journal: left alone until five minutes, then the transfer settles, the fee is paid and one event is written; a second run changes nothing', async () => {
    const r = await round();
    await stoppedAt(r, 'settle');
    const stopped = { fee: 'due', transfers: ['submitted'], journals: 1, events: 0, purse: 0n };
    expect(await r.read()).toEqual(stopped);
    expect(await sweep(at(299))).toEqual(NONE);
    expect(await r.read()).toEqual(stopped);
    expect(await sweep(DUE)).toEqual({ ...NONE, paid: 1 });
    const paid = { ...stopped, fee: 'paid', transfers: ['settled'], events: 1 };
    expect(await r.read()).toEqual(paid);
    expect(await sweep(MUCH_LATER)).toEqual(NONE);
    expect(await r.read()).toEqual(paid);
  });

  it.each([
    ['between create and submit', 'submit', 'created'],
    ['between submit and the journal', 'journal', 'submitted'],
  ] as const)('a stop %s: the transfer ends failed, the fee stays due, and the next pay pays once on the next attempt', async (_where, step, state) => {
    const r = await round();
    const { transfers } = swept.services;
    await stoppedAt(r, step);
    expect(await r.read()).toEqual({ ...UNTOUCHED, transfers: [state] });
    expect(await sweep(at(299))).toEqual(NONE);
    expect((await transfers.reportStuck(DUE)).map((x) => x.state)).toContain(state);
    expect(await sweep(DUE)).toEqual({ ...NONE, stopped: 1 });
    expect(await r.read()).toEqual({ ...UNTOUCHED, transfers: ['failed:PAYMENT_STOPPED'] });
    expect((await transfers.reportStuck(DUE)).map((x) => x.state)).not.toContain(state);
    await r.pay(at(301));
    expect(await r.read()).toEqual({ fee: 'paid', transfers: ['failed:PAYMENT_STOPPED', 'settled'], journals: 1, events: 1, purse: 0n });
  });

  it('a stopped payment whose fee then got a payment page: the transfer ends failed with nothing posted, and the purse does not pay the fee', async () => {
    const r = await round();
    await stoppedAt(r, 'journal');
    const batch = uuidv7(T);
    await sdb.query(`insert into org.fee_batch (id, idempotency_key, institution_id, description, amount_minor, currency, due_at, member_count, request_hash, created_by, created_at) values ($1, $2, $3, 'Trip', 5000, 'ILS', '2027-05-31', 1, 'h', $4, $5)`, [batch, `batch-${batch}`, inst, uuidv7(T), T]);
    await sdb.query('insert into org.fee_us_collect (fee_item_id, institution_id, batch_id, requested_by, created_at) values ($1, $2, $3, $4, $5)', [r.fee, inst, batch, uuidv7(T), T]);
    expect(await sweep(DUE)).toEqual({ ...NONE, stopped: 1 });
    const ended = { ...UNTOUCHED, transfers: ['failed:PAYMENT_STOPPED'] };
    expect(await r.read()).toEqual(ended);
    await expect(r.pay(at(301))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'This fee is collected through its payment page' });
    expect(await r.read()).toEqual(ended);
  });

  it('with institutions.money off, a payment already taken is finished and one that took nothing ends', async () => {
    const [taken, empty] = [await round(), await round()];
    await stoppedAt(taken, 'settle');
    await stoppedAt(empty, 'journal');
    const s = swept.services;
    const off = new CollectionsService(sdb, s.ledger, s.accounts, s.transfers, new StaticFlags());
    await expect(off.pay(empty.party, empty.fee, DUE)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    expect(await off.finishStopped(DUE)).toEqual({ ...NONE, paid: 1, stopped: 1 });
    expect(await taken.read()).toEqual({ fee: 'paid', transfers: ['settled'], journals: 1, events: 1, purse: 0n });
    expect(await empty.read()).toEqual({ ...UNTOUCHED, transfers: ['failed:PAYMENT_STOPPED'] });
  });

  it('a journal posted after the sweep read the rows: the transfer is not failed, and the next run finishes it', async () => {
    const r = await round();
    const { ledger, accounts } = swept.services;
    await stoppedAt(r, 'journal');
    const master = await accounts.institutionAccount(inst, 'ILS');
    beforeEnd((id) => ledger.post({ idempotencyKey: feeKey(r.fee), kind: 'fee', effectiveAt: T, transferId: id, postings: [{ accountId: r.wallet, currency: 'ILS', amountMinor: 5_000n }, { accountId: master, currency: 'ILS', amountMinor: -5_000n }] }));
    expect(await sweep(DUE)).toEqual(NONE);
    expect(await r.read()).toEqual({ fee: 'due', transfers: ['submitted'], journals: 1, events: 0, purse: 0n });
    expect(await sweep(DUE)).toEqual({ ...NONE, paid: 1 });
    expect(await r.read()).toEqual({ fee: 'paid', transfers: ['settled'], journals: 1, events: 1, purse: 0n });
  });

  it.each([
    ['hold', 'pending_hold'],
    ['fail', 'failed:ENDED'],
  ] as const)('a transfer that moved after the sweep read it (%s) is left as it is', async (event, state) => {
    const r = await round();
    const { transfers } = swept.services;
    await stoppedAt(r, 'journal');
    const real = transfers.apply.bind(transfers);
    beforeEnd((id) => real(id, event, DUE, event === 'fail' ? { failureCode: 'ENDED' } : { holdReleasesAt: MUCH_LATER }));
    expect(await sweep(DUE)).toEqual(NONE);
    expect(await r.read()).toEqual({ ...UNTOUCHED, transfers: [state] });
  });

  it('takes the oldest first, up to the limit', async () => {
    const [later, older] = [await round(), await round()];
    await stoppedAt(later, 'journal', at(10));
    await stoppedAt(older, 'journal', T);
    expect(await sweep(at(600), 1)).toEqual({ ...NONE, stopped: 1 });
    expect((await older.read()).transfers).toEqual(['failed:PAYMENT_STOPPED']);
    expect((await later.read()).transfers).toEqual(['submitted']);
  });

  it('a row that fails is counted by its error class and the rest go on', async () => {
    const [first, second] = [await round(), await round()];
    await stoppedAt(first, 'journal', T);
    await stoppedAt(second, 'journal', at(1));
    beforeEnd(async () => {
      throw new TypeError('connection lost');
    });
    expect(await sweep(at(600))).toEqual({ paid: 0, stopped: 1, errors: { TypeError: 1 } });
    expect((await first.read()).transfers).toEqual(['submitted']);
    expect((await second.read()).transfers).toEqual(['failed:PAYMENT_STOPPED']);
  });

  it('a fee transfer of another market and a transfer of another kind are left as they are', async () => {
    const { transfers } = swept.services;
    const abroad = new TransferService(sdb, 'US');
    const made = [];
    for (const [service, kind] of [[abroad, 'fee'], [transfers, 'p2p']] as const) {
      const id = uuidv7(T);
      const t = await service.create({ idempotencyKey: `${feeKey(id)}`, kind, fromPartyId: uuidv7(T), amount: money(5_000n, 'ILS') }, T);
      made.push((await service.apply(t.id, 'submit', T)).id);
    }
    expect(await sweep(MUCH_LATER)).toEqual(NONE);
    expect((await transfers.getMany(made)).map((t) => t.state)).toEqual(['submitted', 'submitted']);
  });
});

describe('REQ-NOT-002: collection.paid is written with the fee that becomes paid from the purse (T-1818)', () => {
  const inst = uuidv7(NOW);
  beforeAll(() => db.query(`insert into org.institution (id, name, market) values ($1, 'Seminar Events', 'IL')`, [inst]));
  afterEach(() => vi.restoreAllMocks());

  /** A member holding exactly their one fee of 50 shekels. */
  async function due() {
    const s = app.services;
    const [party, fee] = [uuidv7(NOW), uuidv7(NOW)];
    await s.accounts.provisionMember(party);
    await db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at) values ($1, $2, $3, 'Trip', 5000, 'ILS', 'due', '2026-11-30')`, [fee, inst, party]);
    const load = (n: number) => s.accounts.memberAccount(party, 'wallet', 'ILS').then(async (wallet) => s.ledger.post({ idempotencyKey: `t1818:${fee}:${n}`, kind: 'load', postings: [{ accountId: await s.accounts.systemAccount('partner_settlement', 'ILS'), currency: 'ILS', amountMinor: 5_000n }, { accountId: wallet, currency: 'ILS', amountMinor: -5_000n }] }));
    const read = async () => ({
      fee: (await db.query<{ status: string }>('select status from org.fee_item where id = $1', [fee])).rows[0]!.status,
      journals: (await db.query('select 1 from ledger.journal where idempotency_key = $1', [feeKey(fee)])).rows.length,
      events: (await db.query(`select aggregate_id, payload from ops.outbox where type = 'collection.paid' and (aggregate_id = $1 or payload->>'feeItemId' = $1::text)`, [fee])).rows,
    });
    const event = { aggregate_id: fee, payload: { institutionId: inst, feeItemId: fee, status: 'paid' } };
    return { load, read, event, key: feeKey(fee), pay: () => s.collections.pay(party, fee, NOW) };
  }

  it('one event when the fee is paid, none while it is not, and none when it is paid again', async () => {
    const f = await due();
    await expect(f.pay()).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(await f.read()).toEqual({ fee: 'due', journals: 0, events: [] });
    await f.load(1);
    const receipt = await f.pay();
    expect(await f.read()).toEqual({ fee: 'paid', journals: 1, events: [f.event] });
    expect(await f.pay()).toEqual(receipt);
    expect(await f.read()).toEqual({ fee: 'paid', journals: 1, events: [f.event] });
  });

  it('a fee paid twice at once: both callers have the receipt, with one journal and one event', async () => {
    const f = await due();
    await f.load(1);
    const { transfers } = app.services;
    const real = transfers.apply.bind(transfers);
    let first: unknown;
    let raced = false;
    // The other request runs whole after this one's journal, before it marks the fee.
    vi.spyOn(transfers, 'apply').mockImplementation(async (id, event, when, extra) => {
      if (event === 'settle' && !raced) {
        raced = true;
        first = await f.pay();
      }
      return real(id, event, when, extra);
    });
    expect(await f.pay()).toEqual(first);
    expect(await f.read()).toEqual({ fee: 'paid', journals: 1, events: [f.event] });
  });

  it('a transaction that fails after the event leaves the fee due and no event; the next pay writes both, with nothing moved twice', async () => {
    const f = await due();
    await f.load(1);
    const real = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation((fn) =>
      real((tx) =>
        fn({
          query: async (sql, args) => {
            const r = await tx.query(sql, args);
            if (sql.includes('ops.outbox') && args?.includes('collection.paid')) throw new Error('connection lost');
            return r as never;
          },
        }),
      ),
    );
    await expect(f.pay()).rejects.toThrow('connection lost');
    expect(await f.read()).toEqual({ fee: 'due', journals: 1, events: [] });
    expect((await app.services.transfers.byKey(f.key))!.state).toBe('submitted');
    vi.restoreAllMocks();
    await f.pay();
    expect(await f.read()).toEqual({ fee: 'paid', journals: 1, events: [f.event] });
  });
});

describe('TST-AUTH-003: the 24-hour recovery hold covers paying a fee item (T-1883)', () => {
  // The last minute of a hold: it started RECOVERY_HOLD_MS before `until`.
  const started = NOW.getTime() + 60_000 - RECOVERY_HOLD_MS;
  const until = new Date(started + RECOVERY_HOLD_MS);
  const before = new Date(until.getTime() - 1);
  const refusal = { status: 403, body: { code: 'RECOVERY_HOLD', restrictedUntil: until.toISOString() } };
  let held: Record<string, string>;
  beforeAll(async () => {
    const s = app.services;
    await s.identity.setRestriction(member, until.toISOString(), 'otp_recovery');
    const token = (await s.tokens.issue({ partyId: await signedUp(s.identity, member), deviceId: 'iphone-1', roles: ['member'] })).accessToken;
    const principal = await s.tokens.verifyAccess(token);
    const su = await s.stepUp.start(principal);
    const stepUp = (await s.stepUp.complete(principal, await passkey.authenticate(su.options))).stepUpToken;
    held = { authorization: `Bearer ${token}`, 'idempotency-key': 'pay-held-1', 'x-step-up': stepUp };
  });
  const written = async () => ({
    fees: (await db.query('select * from org.fee_item order by id')).rows,
    transfers: (await db.query('select count(*)::int as n from ops.transfer')).rows[0],
    journals: (await db.query('select count(*)::int as n from ledger.journal')).rows[0],
    audit: (await db.query('select count(*)::int as n from audit.entry')).rows[0],
  });

  it('pay is refused to the last millisecond and writes nothing, works when the hold ends, its replay is refused, and viewing stays open', async () => {
    const id = uuidv7(NOW);
    await db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at) values ($1, $2, $3, 'Books', 1000, 'ILS', 'due', '2026-11-30')`, [id, INST, member]);
    const payAt = (now: Date) => dispatch(app, { method: 'POST', url: `/v1/fee-items/${id}/pay`, headers: held, rawBody: '', now });
    const untouched = await written();
    for (const now of [NOW, before]) expect(await payAt(now)).toMatchObject(refusal);
    expect(await written()).toEqual(untouched);
    expect((await dispatch(app, { method: 'GET', url: '/v1/fee-items', headers: held, rawBody: '', now: NOW })).status).toBe(200);
    expect((await payAt(until)).status).toBe(200);
    expect(await payAt(before)).toMatchObject(refusal);
  });
});

describe('TST-INS-023: the owed rows say which batch a fee came from and whether its payment page was made (T-1813)', () => {
  const US_INST = uuidv7(NOW);
  const BATCH = uuidv7(NOW);
  const [collected, waiting, single] = [uuidv7(NOW), uuidv7(NOW), uuidv7(NOW)];
  const staff = uuidv7(NOW);
  let token = '';
  let us: App;
  const read = async () => (await dispatch(app, { method: 'GET', url: `/v1/institutions/${US_INST}/collections?month=2026-11`, headers: { authorization: `Bearer ${token}` }, rawBody: '', now: NOW })).body as { owed: Record<string, unknown>[]; owedTotal: unknown };

  beforeAll(async () => {
    const host = new SimulatorHost();
    us = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'institutions.usBanking': true }) });
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Collecting School', 'IL')`, [US_INST]);
    await decideKyb(db, US_INST);
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [staff, US_INST]);
    token = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, staff, ['org_finance']), deviceId: 'web', roles: ['org_finance'] })).accessToken;
    await db.query(`insert into org.fee_batch (id, idempotency_key, institution_id, description, amount_minor, currency, due_at, member_count, request_hash, created_by, created_at) values ($1, 'batch-t1813', $2, 'Tuition', 25000, 'USD', '2026-12-01', 2, 'h', $3, $4)`, [BATCH, US_INST, staff, NOW]);
    for (const [id, batch, due] of [[collected, BATCH, '2026-12-01'], [waiting, BATCH, '2026-12-02'], [single, null, '2026-12-03']] as const) {
      await db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at, batch_id) values ($1, $2, $3, 'Tuition', 25000, 'USD', 'due', $4, $5)`, [id, US_INST, member, due, batch]);
    }
    await us.services.usBanking.link(US_INST, staff, { holder: 'institution', usEntity: { legalName: 'American Friends of Collecting School', ein: '12-3456789' } }, 'link-t1813-01', '198.51.100.4', NOW);
    host.simulators['institution-banking'].decide((await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'institution_us_banking' and entity_id = $1`, [US_INST])).rows[0]!.external_id);
    await us.services.usBanking.read(US_INST, NOW);
  }, 60_000);

  it('a batch fee names its batch, a single fee does not, a fee with a payment page says so, and the totals stay as they were', async () => {
    const total = [{ minor: '75000', currency: 'USD' }];
    const before = await read();
    expect(before.owed.map((o) => [o['feeItemId'], o['batchId'], o['usCollection']])).toEqual([[collected, BATCH, undefined], [waiting, BATCH, undefined], [single, undefined, undefined]]);
    expect(before.owedTotal).toEqual(total);
    await us.services.usCollections.collect(US_INST, BATCH, { funders: [{ feeItemId: collected, name: 'Funder', email: 'funder@example.org', mobile: '+14155550100' }] }, staff, NOW);
    // Asked for, with no page answered yet: not one that was made.
    await db.query('insert into org.fee_us_collect (fee_item_id, institution_id, batch_id, requested_by, created_at) values ($1, $2, $3, $4, $5)', [waiting, US_INST, BATCH, staff, NOW]);
    const after = await read();
    expect(after.owed.map((o) => ('usCollection' in o ? [o['feeItemId'], o['usCollection']] : o['feeItemId']))).toEqual([[collected, true], waiting, single]);
    expect(after.owed.map((o) => 'batchId' in o)).toEqual([true, true, false]);
    expect(after.owedTotal).toEqual(total);
    expect(JSON.stringify(after)).not.toContain('funder@example.org');
  });
});

describe('TST-INS-023: the owed total covers every owed fee, whatever number the list shows (T-2171)', () => {
  const BIG = uuidv7(NOW);
  const EMPTY = uuidv7(NOW);
  const read = () => app.services.collections.listForInstitution(BIG, '2026-11');
  const add = (n: number, amount: bigint, currency: string, due: string, status = 'due') =>
    db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at) select gen_random_uuid(), $1, $2, 'Bulk', $3::bigint, $4, $5, $6::date from generate_series(1, $7::int)`, [BIG, member, amount.toString(), currency, status, due, n]);

  beforeAll(async () => {
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Large School', 'IL'), ($2, 'Owed Nothing', 'IL')`, [BIG, EMPTY]);
    await add(501, 100n, 'ILS', '2026-12-01');
    // Falls due after every fee above, so it is past what the list shows.
    await add(1, 700n, 'USD', '2027-01-01');
    await add(1, 9_000n, 'ILS', '2026-10-01', 'paid');
    await add(1, 9_000n, 'USD', '2026-10-01', 'waived');
  }, 60_000);

  it('the list shows the 500 oldest and says how many there are; each currency is totalled over all of them', async () => {
    const r = await read();
    expect(r.owed).toHaveLength(500);
    expect(r.owed.every((o) => o.amount.currency === 'ILS')).toBe(true);
    expect(r.owedCount).toBe(502);
    expect(r.owedTotal).toEqual([{ minor: '50100', currency: 'ILS' }, { minor: '700', currency: 'USD' }]);
  });

  it('nobody owes: no rows, no totals and a count of zero', async () => {
    expect(await app.services.collections.listForInstitution(EMPTY, '2026-11')).toMatchObject({ owed: [], owedTotal: [], owedCount: 0 });
  });
});
