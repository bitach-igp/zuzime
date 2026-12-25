// T-0524 P07 add money (screen rows of TST-WAL-002 card and wallet loads, TST-WAL-003 ACH hold,
// TST-WAL-006 the other purse at the club rate). Money is compared as bigint.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { ERROR_CODES } from '@zuz/domain';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import type { FundApi, FundMember, FxQuote, Load, MyPerDiem } from '../../src/api.ts';
import { COPY } from '../../src/i18n.ts';
import { NoPasskey, PasskeyCancelled } from '../../src/passkeys.ts';
import { createPendingLoadStore, type PendingLoad, type PendingLoadStore } from '../../src/pending-load.ts';
import { createConsentGate } from '../../src/consent.ts';
import { createRefusals, type Refusals } from '../../src/refusals.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { recordingOpener, type Opener } from '../../src/linking.ts';
import { createAddMoneyModel, HOSTED_DETAILS, REQUEST_TIMEOUT_MS, RETURN_GAP_MS, METHODS, methodsFor, offeredMethods, type PaymentSheet, parseAmount, type AddMoneyModel, type AddMoneyState } from './add-money.model.ts';

const NOW = new Date('2026-11-01T09:00:00Z');
const SELF = '0190a0a0-0000-7000-8000-000000000001';

const enrolled = (enrolmentId: string, institutionName: string): MyPerDiem => ({ enrolmentId, institutionId: `inst-${enrolmentId}`, institutionName, hasCard: false });
const A = enrolled('0190a0a0-0000-7000-8000-0000000000a1', 'North Seminary');
const B = enrolled('0190a0a0-0000-7000-8000-0000000000b1', 'ישיבת הדרום (Beit Shemesh)');
const TWO = [A, B] as const;

class Problem extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const quoteFor = (fromMinor: string, totalMinor: string, expiresInS = 30): FxQuote => ({ quoteId: 'q1', from: { minor: fromMinor, currency: 'USD' }, total: { minor: totalMinor, currency: 'ILS' }, markup: { minor: '278', currency: 'ILS' }, markupBps: 75, rate: '3.7000', rateVersion: 12, quotedAt: NOW.toISOString(), expiresAt: new Date(NOW.getTime() + expiresInS * 1000).toISOString() });

function setup(opts: { ach?: boolean; wallet?: boolean; members?: FundMember[]; opener?: Opener & { opened: string[] }; loads?: (Load | Error)[]; quotes?: (FxQuote | Error)[]; sheet?: 'completed' | 'cancelled' | 'none'; now?: () => Date; pending?: PendingLoadStore; partyId?: () => string | undefined; onPost?: () => unknown; onActive?: (listener: () => void) => () => void; lists?: (readonly MyPerDiem[] | Error | Promise<unknown>)[]; refusals?: Refusals; keysFrom?: number } = {}) {
  const loads: { input: Parameters<FundApi['createLoad']>[0]; key: string }[] = [];
  const quotes: unknown[] = [];
  const sheets: string[] = [];
  const opener = opts.opener ?? recordingOpener();
  const queue = [...(opts.loads ?? [])];
  const lists = [...(opts.lists ?? [])];
  const reads = { lists: 0 };
  const quoteQueue = [...(opts.quotes ?? [])];
  let n = opts.keysFrom ?? 0;
  const fund: FundApi = {
    members: async () => opts.members ?? [{ partyId: SELF, self: true }],
    async createLoad(input, key) {
      loads.push({ input, key });
      await Promise.resolve();
      await opts.onPost?.();
      const next = queue.shift() ?? { id: 'l1', amount: input.amount, state: 'settled' };
      if (next instanceof Error) throw next;
      return next;
    },
  };
  const paymentSheet: PaymentSheet = {
    async present(clientSecret) {
      sheets.push(clientSecret);
      return opts.sheet === 'cancelled' ? 'cancelled' : 'completed';
    },
  };
  const model = createAddMoneyModel({
    fund,
    perDiem: {
      async list() {
        reads.lists += 1;
        const next = await (lists.shift() ?? TWO);
        if (next instanceof Error) throw next;
        return { items: next as readonly MyPerDiem[] };
      },
    },
    fx: {
      async quote(input) {
        quotes.push(input);
        const next = quoteQueue.shift() ?? quoteFor(input.from.minor, '37000');
        if (next instanceof Error) throw next;
        return next;
      },
    },
    capabilities: async () => ({ features: { 'funding.ach': opts.ach ?? false, ...(opts.wallet === undefined ? {} : { 'wallet.enabled': opts.wallet }) } }),
    ...(opts.sheet === 'none' ? {} : { paymentSheet }),
    opener,
    newKey: () => `key-${++n}`,
    now: opts.now ?? (() => NOW),
    ...(opts.pending ? { pending: opts.pending } : {}),
    ...(opts.partyId ? { partyId: opts.partyId } : {}),
    ...(opts.onActive ? { onActive: opts.onActive } : {}),
    ...(opts.refusals ? { refusals: opts.refusals } : {}),
  });
  return { model, loads, quotes, sheets, opener, reads };
}

describe('P07 add money (T-0524)', () => {
  it('a card load into the same purse settles once and the receipt shows what was paid and credited', async () => {
    const { model, loads } = setup();
    await model.load();
    expect(model.store.get()).toMatchObject({ mode: 'ready', memberPartyId: SELF, method: 'card' });
    model.setAmount('50');
    await model.confirm();
    expect(loads).toEqual([{ input: { memberPartyId: SELF, amount: { minor: '5000', currency: 'USD' }, method: 'card', purseCurrency: 'USD' }, key: 'key-1' }]);
    const r = model.store.get().receipt!;
    expect(r.paid.minor).toBe(5000n);
    expect(r.credited.minor).toBe(5000n);
    expect(r.state).toBe('settled');
  });

  it('the purse choice drives the quote; the receipt keeps both amounts and the rate version (TST-WAL-006)', async () => {
    const { model, quotes, loads } = setup({ loads: [{ id: 'l1', amount: { minor: '10000', currency: 'USD' }, credited: { minor: '37000', currency: 'ILS' }, rateVersion: 12, state: 'settled' }] });
    await model.load();
    model.setAmount('100');
    expect(quotes).toEqual([]);
    await model.setPurse('ILS');
    expect(quotes).toEqual([{ from: { minor: '10000', currency: 'USD' }, to: 'ILS', memberPartyId: SELF }]);
    expect(model.store.get().quote).toMatchObject({ rateVersion: 12, total: { minor: '37000' } });
    await model.confirm();
    expect(loads[0]!.input).toMatchObject({ amount: { minor: '10000', currency: 'USD' }, purseCurrency: 'ILS' });
    const r = model.store.get().receipt!;
    expect([r.paid.minor, r.paid.currency, r.credited.minor, r.credited.currency, r.rateVersion]).toEqual([10000n, 'USD', 37000n, 'ILS', 12]);
  });

  it('an expired quote asks again instead of loading, and QUOTE_EXPIRED from the server re-quotes too', async () => {
    let now = NOW;
    const { model, quotes, loads } = setup({ now: () => now, loads: [new Problem('QUOTE_EXPIRED', 409)] });
    await model.load();
    model.setAmount('100');
    await model.setPurse('ILS');
    now = new Date(NOW.getTime() + 31_000);
    model.tick();
    expect(model.store.get()).toMatchObject({ quote: undefined, notice: { key: 'fund.quote.ranOut' } });
    await model.confirm();
    expect(loads).toHaveLength(0);
    expect(quotes).toHaveLength(2);

    now = NOW;
    await model.confirm();
    expect(loads).toHaveLength(1);
    expect(quotes).toHaveLength(3);
    expect(model.store.get().notice).toEqual({ key: 'fund.quote.expired' });
  });

  it('requires_action hands the client secret to the payment sheet; completed shows processing, cancelled keeps the attempt', async () => {
    const pending: Load = { id: 'l1', amount: { minor: '2500', currency: 'USD' }, state: 'requires_action', clientSecret: 'pi_secret_1' };
    const done = setup({ loads: [pending] });
    await done.model.load();
    done.model.setAmount('25');
    await done.model.confirm();
    expect(done.sheets).toEqual(['pi_secret_1']);
    expect(done.model.store.get().receipt).toMatchObject({ state: 'processing' });

    const cancelled = setup({ loads: [pending, pending], sheet: 'cancelled' });
    await cancelled.model.load();
    cancelled.model.setAmount('25');
    await cancelled.model.confirm();
    expect(cancelled.model.store.get()).toMatchObject({ receipt: undefined, notice: { key: 'fund.sheet.cancelled' }, attemptKey: 'key-1' });
    await cancelled.model.confirm();
    expect(cancelled.loads.map((l) => l.key)).toEqual(['key-1', 'key-1']);
  });

  it('ACH shows only while funding.ach is on, and an on_hold load shows its release date (TST-WAL-003)', async () => {
    const off = setup({ ach: false });
    await off.model.load();
    off.model.setMethod('ach');
    expect(off.model.store.get().method).toBe('card');

    const on = setup({ ach: true, loads: [{ id: 'l1', amount: { minor: '5000', currency: 'USD' }, state: 'on_hold', holdUntil: '2026-11-04' }] });
    await on.model.load();
    on.model.setMethod('ach');
    on.model.setAmount('50');
    await on.model.confirm();
    expect(on.loads[0]!.input.method).toBe('ach');
    expect(on.model.store.get().receipt).toMatchObject({ state: 'on_hold', holdUntil: '2026-11-04' });
    expect(on.model.store.get().receipt!.credited.minor).toBe(5000n);
  });

  it('LIMIT_EXCEEDED and FEATURE_OFF show their copy; a declined load says nothing was charged', async () => {
    for (const [error, key] of [[new Problem('LIMIT_EXCEEDED', 422), 'fund.limit'], [new Problem('FEATURE_OFF', 404), 'fund.off']] as const) {
      const { model } = setup({ loads: [error] });
      await model.load();
      model.setAmount('50');
      await model.confirm();
      expect(model.store.get().error).toEqual({ key });
    }
    const declined = setup({ loads: [{ id: 'l1', amount: { minor: '5000', currency: 'USD' }, state: 'failed' }] });
    await declined.model.load();
    declined.model.setAmount('50');
    await declined.model.confirm();
    expect(declined.model.store.get()).toMatchObject({ error: { key: 'fund.declined' }, receipt: undefined });
  });

  it('a double tap is one load, and a retry after a network error reuses the attempt key', async () => {
    const { model, loads } = setup({ loads: [new TypeError('Failed to fetch')] });
    await model.load();
    model.setAmount('50');
    await Promise.all([model.confirm(), model.confirm()]);
    expect(loads).toHaveLength(1);
    expect(model.store.get().error).toEqual({ key: 'common.error.generic' });
    await Promise.all([model.confirm(), model.confirm()]);
    expect(loads.map((l) => l.key)).toEqual(['key-1', 'key-1']);
    expect(model.store.get().receipt!.paid.minor).toBe(5000n);
    await model.confirm();
    expect(loads).toHaveLength(2);
  });

  it('a step-up refusal asks for the passkey and keeps the attempt; changing the amount starts a new one', async () => {
    const { model, loads } = setup({ loads: [new Problem('STEP_UP_REQUIRED', 401)] });
    await model.load();
    model.setAmount('50');
    await model.confirm();
    expect(model.store.get()).toMatchObject({ needsStepUp: true, attemptKey: 'key-1' });
    model.setAmount('60');
    expect(model.store.get()).toMatchObject({ needsStepUp: false, attemptKey: undefined });
    await model.confirm();
    expect(loads.map((l) => [l.key, l.input.amount.minor])).toEqual([['key-1', '5000'], ['key-2', '6000']]);
  });
});

const OTHER = '0190a0a0-0000-7000-8000-000000000002';
const PAGE = 'https://pay.simulator.invalid/l1';
const AMOUNT = { minor: '10000', currency: 'USD' } as const;
const pageLoad = (url = PAGE): Load => ({ id: 'l1', amount: AMOUNT, state: 'requires_action', action: { type: 'payment_page', url, expiresAt: '2026-11-01T10:00:00Z' } });
const refuse = (status: number, code: string, detail?: string, extra: Record<string, unknown> = {}) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...(detail ? { detail } : {}), ...extra } as ApiProblem);
const HOSTED_BODY = { memberPartyId: SELF, amount: AMOUNT, method: 'hosted', purseCurrency: 'USD', consent: true };

async function hosted(opts: Parameters<typeof setup>[0] = {}) {
  const t = setup({ ach: true, ...opts });
  await t.model.load();
  t.model.setMethod('hosted');
  t.model.setAmount('100');
  t.model.setConsent(true);
  return t;
}

describe('payment page (T-1451)', () => {
  it('A1 hosted is offered only with funding.ach and a self-load', async () => {
    expect(methodsFor(true, true, true)).toEqual(['card', 'apple_pay', 'google_pay', 'ach', 'hosted']);
    const on = setup({ ach: true, members: [{ partyId: SELF, self: true }, { partyId: OTHER, self: false }] });
    await on.model.load();
    on.model.setMethod('hosted');
    expect(on.model.store.get().method).toBe('hosted');
    on.model.setMember(OTHER);
    expect(on.model.store.get().method).toBe('card');
    on.model.setMethod('hosted');
    expect(on.model.store.get().method).toBe('card');
    const off = setup({ ach: false });
    await off.model.load();
    off.model.setMethod('hosted');
    expect(off.model.store.get().method).toBe('card');
  });

  it('A2 consent is explicit and alone puts consent: true on the wire', async () => {
    const { model, loads } = await hosted();
    model.setConsent(false);
    await model.confirm();
    expect(loads).toHaveLength(0);
    expect(model.store.get().error).toEqual({ key: 'fund.hosted.consent.needed' });
    model.setConsent(true);
    await model.confirm();
    expect(loads).toEqual([{ input: HOSTED_BODY, key: 'key-1' }]);
    model.setAmount('50');
    expect(model.store.get().consent).toBe(false);
    const card = setup();
    await card.model.load();
    card.model.setAmount('100');
    await card.model.confirm();
    expect(card.loads[0]!.input).toEqual({ memberPartyId: SELF, amount: AMOUNT, method: 'card', purseCurrency: 'USD' });
    expect('consent' in card.loads[0]!.input).toBe(false);
  });

  it('A3 the page opens in the browser, not the payment sheet', async () => {
    const { model, opener, sheets } = await hosted({ loads: [pageLoad()] });
    await model.confirm();
    expect(opener.opened).toEqual([PAGE]);
    expect(sheets).toEqual([]);
    expect(model.store.get().pending).toEqual({ url: PAGE, expiresAt: '2026-11-01T10:00:00Z' });
    expect(model.store.get()).toMatchObject({ attemptKey: 'key-1', receipt: undefined, error: undefined });
  });

  it('A4 check replays the same key until the bank answers', async () => {
    const settled: Load = { id: 'l1', amount: AMOUNT, state: 'settled' };
    const t = await hosted({ loads: [pageLoad(), pageLoad(), settled] });
    await t.model.confirm();
    await t.model.checkPending();
    expect(t.loads[1]).toEqual({ input: HOSTED_BODY, key: 'key-1' });
    expect(t.model.store.get().notice).toEqual({ key: 'fund.hosted.stillPending' });
    expect(t.opener.opened).toHaveLength(1);
    await t.model.reopen();
    expect(t.opener.opened).toHaveLength(2);
    expect(t.loads).toHaveLength(2);
    await t.model.checkPending();
    const s = t.model.store.get();
    expect(s.receipt).toMatchObject({ state: 'settled' });
    expect([s.receipt!.paid.minor, s.receipt!.credited.minor]).toEqual([10000n, 10000n]);
    expect([s.pending, s.attemptKey]).toEqual([undefined, undefined]);
    expect(t.loads.map((l) => l.key)).toEqual(['key-1', 'key-1', 'key-1']);

    const held = await hosted({ loads: [pageLoad(), { id: 'l1', amount: AMOUNT, state: 'on_hold', holdUntil: '2026-11-04' }] });
    await held.model.confirm();
    await held.model.checkPending();
    expect(held.model.store.get().receipt).toMatchObject({ state: 'on_hold', holdUntil: '2026-11-04' });

    const failed = await hosted({ loads: [pageLoad(), { id: 'l1', amount: AMOUNT, state: 'failed' }] });
    await failed.model.confirm();
    await failed.model.checkPending();
    expect(failed.model.store.get()).toMatchObject({ error: { key: 'fund.hosted.failed' } });
    expect([failed.model.store.get().receipt, failed.model.store.get().pending, failed.model.store.get().attemptKey]).toEqual([undefined, undefined, undefined]);

    const first = await hosted({ loads: [{ id: 'l1', amount: AMOUNT, state: 'failed' }] });
    await first.model.confirm();
    expect(first.model.store.get().error).toEqual({ key: 'fund.hosted.failed' });
    const card = setup({ loads: [{ id: 'l1', amount: AMOUNT, state: 'failed' }] });
    await card.model.load();
    card.model.setAmount('100');
    await card.model.confirm();
    expect(card.model.store.get().error).toEqual({ key: 'fund.declined' });
  });

  it('A5 refusals read as their copy and no toggle drops the key', async () => {
    const unusable = 'The funding provider sent an unusable payment page';
    const cases: [Error, string][] = [
      [refuse(422, 'VALIDATION_FAILED', 'Confirm that you agree to pay on the payment page', { field: 'consent' }), 'fund.hosted.consent.needed'],
      [refuse(422, 'VALIDATION_FAILED', 'Your funding details are needed first', { detailsRequired: true }), 'fund.hosted.details'],
      [refuse(422, 'VALIDATION_FAILED', 'Your funding details were not accepted', { detailsRequired: true }), 'fund.hosted.details'],
      [refuse(422, 'VALIDATION_FAILED', 'Your network address could not be read; try again'), 'fund.hosted.address'],
      [refuse(404, 'FEATURE_OFF', 'Payment-page loads are not enabled'), 'fund.hosted.off'],
      [refuse(404, 'FEATURE_OFF', 'Hosted loads are not enabled'), 'fund.hosted.off'],
      [refuse(404, 'FEATURE_OFF', 'Your funding account is frozen'), 'fund.hosted.account'],
      [refuse(404, 'FEATURE_OFF', 'Your funding account is not set up'), 'fund.hosted.account'],
      [refuse(503, 'PROVIDER_UNAVAILABLE', unusable), 'fund.hosted.pageUnavailable'],
      [refuse(422, 'VALIDATION_FAILED', 'This funding method is not supported'), 'common.error.generic'],
      [refuse(422, 'VALIDATION_FAILED', 'The vendor load differs from the transfer'), 'common.error.generic'],
      [refuse(422, 'VALIDATION_FAILED'), 'common.error.generic'],
      [refuse(404, 'FEATURE_OFF', 'The wallet is not enabled'), 'fund.off'],
      [refuse(503, 'PROVIDER_UNAVAILABLE', 'Funding is temporarily unavailable; try again with the same key'), 'common.error.unavailable'],
    ];
    for (const [err, key] of cases) {
      const { model } = await hosted({ loads: [err] });
      await model.confirm();
      expect(model.store.get().error).toEqual({ key });
      expect(model.store.get().attemptKey).toBe('key-1');
      if (key === 'fund.hosted.consent.needed') expect(model.store.get().consent).toBe(false);
    }
    const page = await hosted({ loads: [refuse(503, 'PROVIDER_UNAVAILABLE', unusable)] });
    await page.model.confirm();
    page.model.setConsent(false);
    page.model.setConsent(true);
    await page.model.confirm();
    expect(page.loads.map((l) => l.key)).toEqual(['key-1', 'key-1']);
    const consent = await hosted({ loads: [refuse(422, 'VALIDATION_FAILED', 'Confirm that you agree to pay on the payment page', { field: 'consent' })] });
    await consent.model.confirm();
    consent.model.setConsent(true);
    await consent.model.confirm();
    expect(consent.loads.map((l) => l.key)).toEqual(['key-1', 'key-1']);
    for (const [err, key] of [[refuse(404, 'FEATURE_OFF', 'Hosted loads are not enabled'), 'fund.off'], [refuse(422, 'VALIDATION_FAILED', 'Your network address could not be read; try again'), 'fund.amount.invalid'], [refuse(503, 'PROVIDER_UNAVAILABLE', unusable), 'common.error.unavailable']] as const) {
      const card = setup({ loads: [err] });
      await card.model.load();
      card.model.setAmount('100');
      await card.model.confirm();
      expect(card.model.store.get().error).toEqual({ key });
    }
  });

  it('A6 a page that will not open keeps the pending state', async () => {
    let calls = 0;
    const opener = recordingOpener();
    opener.openURL = async () => {
      calls += 1;
      throw new Error('no browser');
    };
    const t = await hosted({ loads: [pageLoad()], opener });
    await t.model.confirm();
    expect(t.model.store.get()).toMatchObject({ pending: { url: PAGE }, notice: { key: 'fund.hosted.pageUnavailable' } });
    await t.model.reopen();
    expect(calls).toBe(2);
  });

  it('A7 a double tap on check is one request', async () => {
    const t = await hosted({ loads: [pageLoad(), pageLoad()] });
    await t.model.confirm();
    await Promise.all([t.model.checkPending(), t.model.checkPending()]);
    expect(t.loads).toHaveLength(2);
  });

  it('A8 pins: a client secret still goes to the sheet, neither is still generic', async () => {
    const sheet = setup({ ach: true, loads: [{ id: 'l1', amount: AMOUNT, state: 'requires_action', clientSecret: 's1' }] });
    await sheet.model.load();
    sheet.model.setMethod('card');
    sheet.model.setAmount('100');
    await sheet.model.confirm();
    expect(sheet.sheets).toEqual(['s1']);
    const none = setup({ loads: [{ id: 'l1', amount: AMOUNT, state: 'requires_action' }] });
    await none.model.load();
    none.model.setAmount('100');
    await none.model.confirm();
    expect(none.model.store.get().error).toEqual({ key: 'common.error.generic' });
  });

  it('A9 the copy says payment page, twenty-three keys, no top-up or wallet', () => {
    const keys = Object.keys(COPY.en).filter((k) => k.startsWith('fund.hosted.') || k === 'fund.method.hosted');
    expect(keys).toHaveLength(23);
    for (const k of keys) {
      expect(COPY.en[k as keyof typeof COPY.en]).not.toMatch(/top[- ]?up|wallet/i);
    }
    expect(COPY.en['fund.method.hosted']).toBe('Payment page');
    expect(COPY.en['fund.hosted.failed']).not.toContain('Nothing was charged');
  });

  const ENROL = 'Choose the institution to pay into';

  it('E1 the enrolmentRequired refusal reads as its copy, and only the exact shape matches', async () => {
    const t = await hosted({ loads: [refuse(422, 'VALIDATION_FAILED', ENROL, { enrolmentRequired: true })] });
    await t.model.confirm();
    expect(t.model.store.get().error).toEqual({ key: 'fund.hosted.enrolment' });
    expect(t.model.store.get().attemptKey).toBe('key-1');
    expect(t.model.store.get().consent).toBe(true);
    expect(t.loads).toHaveLength(1);

    const chk = await hosted({ loads: [pageLoad(), refuse(422, 'VALIDATION_FAILED', ENROL, { enrolmentRequired: true })] });
    await chk.model.confirm();
    await chk.model.checkPending();
    expect(chk.model.store.get()).toMatchObject({ error: { key: 'fund.hosted.enrolment.support' }, pending: { url: PAGE }, attemptKey: 'key-1' });
    expect([chk.model.store.get().institutions, chk.reads.lists]).toEqual([undefined, 0]);

    const cases: [Error, string][] = [
      [refuse(422, 'VALIDATION_FAILED', undefined, { enrolmentRequired: true }), 'fund.hosted.enrolment'],
      [refuse(422, 'VALIDATION_FAILED', 'Some other text', { enrolmentRequired: true }), 'fund.hosted.enrolment'],
      [refuse(422, 'VALIDATION_FAILED', ENROL, { enrolmentRequired: 'true' }), 'common.error.generic'],
      [refuse(422, 'VALIDATION_FAILED', ENROL, { enrolmentRequired: 1 }), 'common.error.generic'],
      [refuse(422, 'VALIDATION_FAILED', ENROL, { enrolmentRequired: false }), 'common.error.generic'],
      [refuse(404, 'FEATURE_OFF', 'Your per-diem account is not set up', { enrolmentRequired: true }), 'fund.off'],
      [refuse(422, 'VALIDATION_FAILED', ENROL, { enrolmentRequired: true, detailsRequired: true }), 'fund.hosted.details'],
      [refuse(422, 'VALIDATION_FAILED', ENROL, { enrolmentRequired: true, field: 'consent' }), 'fund.hosted.consent.needed'],
    ];
    for (const [err, key] of cases) {
      const x = await hosted({ loads: [err] });
      await x.model.confirm();
      expect(x.model.store.get().error).toEqual({ key });
      expect(x.model.store.get().attemptKey).toBe('key-1');
      expect(x.reads.lists).toBe(key === 'fund.hosted.enrolment' ? 1 : 0);
    }
    const card = setup({ loads: [refuse(422, 'VALIDATION_FAILED', ENROL, { enrolmentRequired: true })] });
    await card.model.load();
    card.model.setAmount('100');
    await card.model.confirm();
    expect(card.model.store.get().error).toEqual({ key: 'fund.amount.invalid' });
  });

  it('E2 the enrolment copy, English and Hebrew', () => {
    expect(COPY.en['fund.hosted.enrolment']).toBe('Choose the institution this payment is for.');
    expect(COPY.he['fund.hosted.enrolment']).toBe('בחרו לאיזה מוסד מיועד התשלום.');
    expect(COPY.en['fund.hosted.enrolment.support']).toBe('You are enrolled at more than one institution, so we cannot tell which one this payment is for. Contact support and we will help.');
    expect(COPY.he['fund.hosted.enrolment.support']).toBe('אתם רשומים ביותר ממוסד אחד, ולכן אנחנו לא יודעים לאיזה מוסד מיועד התשלום. פנו לתמיכה ונעזור.');
    expect(COPY.en['fund.hosted.enrolment.gone']).toBe('You cannot pay into that institution right now. Choose again.');
    expect(COPY.he['fund.hosted.enrolment.gone']).toBe('לא ניתן כרגע לשלם למוסד שבחרתם. בחרו שוב.');
  });

  it('E3 the server still sends the flag on a VALIDATION_FAILED throw', () => {
    const src = readFileSync(new URL('../../../api/src/wallet/load-payer.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/DomainError\('VALIDATION_FAILED',[^)]*\{ enrolmentRequired: true \}\)/);
    expect(src).toMatch(/DomainError\('VALIDATION_FAILED',[^)]*\{ field: 'enrolmentId' \}\)/);
  });

  it('A10 only https is opened', async () => {
    for (const url of ['http://pay.example/x', 'javascript:alert(1)', 'not a url']) {
      const t = await hosted({ loads: [pageLoad(url)] });
      await t.model.confirm();
      expect(t.opener.opened).toEqual([]);
      expect(t.model.store.get()).toMatchObject({ error: { key: 'fund.hosted.pageUnavailable' }, attemptKey: 'key-1' });
      expect(t.model.store.get().pending).toBeUndefined();
    }
    const t = await hosted({ loads: [pageLoad(), pageLoad('http://pay.example/x')] });
    await t.model.confirm();
    await t.model.checkPending();
    expect(t.model.store.get().pending).toEqual({ url: PAGE, expiresAt: '2026-11-01T10:00:00Z' });
    expect(t.model.store.get()).toMatchObject({ error: { key: 'fund.hosted.pageUnavailable' }, attemptKey: 'key-1' });
    expect(t.opener.opened).toEqual([PAGE]);
  });

  it('A11 the matched strings are pinned against the server source', () => {
    const src = ['loads.ts', 'load-pricing.ts', 'load-accounts.ts', 'load-payer.ts'].map((f) => readFileSync(new URL(`../../../api/src/wallet/${f}`, import.meta.url), 'utf8')).join('\n');
    for (const d of [HOSTED_DETAILS.address, ...HOSTED_DETAILS.off, HOSTED_DETAILS.accountPrefix, HOSTED_DETAILS.pageUnusable, HOSTED_DETAILS.enrolment, HOSTED_DETAILS.institution]) expect(src).toContain(d);
    expect(src).toContain('detailsRequired: true');
    expect(src).toContain("field: 'consent'");
  });
});

describe('TST-WAL-002 card and wallet loads (REQ-WAL-002, REQ-WAL-003)', () => {
  describe('methods that can complete (T-1768)', () => {
    const BOTH: FundMember[] = [{ partyId: SELF, self: true }, { partyId: OTHER, self: false }];
    const table: [sheet: boolean, ach: boolean, self: boolean, offered: string[], fallback: string | undefined][] = [
      [true, true, true, ['card', 'apple_pay', 'google_pay', 'ach', 'hosted'], 'hosted'],
      [true, true, false, ['card', 'apple_pay', 'google_pay', 'ach'], 'card'],
      [true, false, true, ['card', 'apple_pay', 'google_pay'], 'card'],
      [true, false, false, ['card', 'apple_pay', 'google_pay'], 'card'],
      [false, true, true, ['hosted'], 'hosted'],
      [false, true, false, [], undefined],
      [false, false, true, [], undefined],
      [false, false, false, [], undefined],
    ];

    it.each(table)('sheet %s, funding.ach %s, self %s', async (sheet, ach, self, offered, fallback) => {
      expect(methodsFor(ach, self, sheet)).toEqual(offered);
      const { model } = setup({ ach, members: [{ partyId: self ? SELF : OTHER, self }], ...(sheet ? {} : { sheet: 'none' as const }) });
      await model.load();
      expect(model.store.get().method).toBe(fallback);
      for (const m of METHODS.filter((x) => !offered.includes(x))) {
        model.setMethod(m);
        expect(model.store.get().method).toBe(fallback);
      }
    });

    it('a chosen method that is still offered stays chosen across a reload and a change of member', async () => {
      const { model } = setup({ ach: true, members: BOTH });
      await model.load();
      model.setMethod('ach');
      await model.load();
      expect(model.store.get().method).toBe('ach');
      model.setMember(OTHER);
      expect(model.store.get().method).toBe('ach');
    });

    it('with no sheet and ACH on, a self load is on the payment page at once and is sent as hosted', async () => {
      const { model, loads } = setup({ ach: true, sheet: 'none' });
      await model.load();
      expect(model.store.get().method).toBe('hosted');
      model.setAmount('100');
      model.setConsent(true);
      await model.confirm();
      expect(loads).toEqual([{ input: HOSTED_BODY, key: 'key-1' }]);
    });

    it('with no sheet, another member leaves no method and submit sends nothing; changing back selects the page again', async () => {
      const { model, loads, quotes } = setup({ ach: true, sheet: 'none', members: BOTH });
      await model.load();
      model.setAmount('100');
      model.setMember(OTHER);
      expect(model.store.get().method).toBeUndefined();
      await model.confirm();
      expect(loads).toEqual([]);
      await model.setPurse('ILS');
      await model.confirm();
      await model.requote();
      expect([loads, quotes]).toEqual([[], []]);
      model.setMember(SELF);
      expect(model.store.get().method).toBe('hosted');
    });

    it('with no sheet bound, a load that answers with a client secret reads as a generic error and keeps the attempt', async () => {
      const { model } = setup({ ach: true, sheet: 'none', loads: [{ id: 'l1', amount: AMOUNT, state: 'requires_action', clientSecret: 's1' }] });
      await model.load();
      model.setAmount('100');
      model.setConsent(true);
      await model.confirm();
      expect(model.store.get()).toMatchObject({ error: { key: 'common.error.generic' }, attemptKey: 'key-1', busy: false, receipt: undefined });
    });
  });
});

describe('TST-WAL-002 the typed amount (T-1892)', () => {
  it.each(['1,50', '1 50', '12,5'])('%j shows the invalid words and asks for no quote and no load', async (text) => {
    const { model, quotes, loads } = setup();
    await model.load();
    model.setAmount(text);
    await model.setPurse('ILS');
    await model.requote();
    await model.confirm();
    expect(model.store.get().error).toEqual({ key: 'fund.amount.invalid' });
    expect([quotes, loads]).toEqual([[], []]);
  });

  it('zero has its own words; grouped and decimal amounts read as written', () => {
    expect(parseAmount('0', 'USD')).toEqual({ problem: 'fund.amount.zero' });
    expect(parseAmount('1,500', 'USD')).toEqual({ amount: { minor: 150_000n, currency: 'USD' } });
    expect(parseAmount('1500.5', 'ILS')).toEqual({ amount: { minor: 150_050n, currency: 'ILS' } });
  });
});

describe('TST-WAL-002 the pending payment survives (T-1769)', () => {
  const lost = () => new TypeError('Failed to fetch');
  const done: Load = { id: 'l1', amount: AMOUNT, state: 'settled' };
  const me = { id: SELF as string | undefined };
  /** A screen over a shared record store, so a second call is a second screen or the app after a restart. */
  async function screenOver(pending: PendingLoadStore, opts: Parameters<typeof setup>[0] = {}) {
    const t = setup({ ach: true, pending, partyId: () => me.id, ...opts });
    await t.model.load();
    return t;
  }
  const fresh = () => {
    me.id = SELF;
    return createPendingLoadStore();
  };
  async function pay(pending: PendingLoadStore, opts: Parameters<typeof setup>[0] = {}, amount = '100') {
    const t = await screenOver(pending, opts);
    t.model.setMethod('hosted');
    t.model.setAmount(amount);
    t.model.setConsent(true);
    await t.model.confirm();
    return t;
  }

  async function payCard(pending: PendingLoadStore, opts: Parameters<typeof setup>[0] = {}) {
    const t = await screenOver(pending, opts);
    t.model.setMethod('card');
    t.model.setAmount('100');
    await t.model.confirm();
    return t;
  }
  /** A phone's store, kept across launches. */
  const phone = () => {
    const items = new Map<string, string>();
    return { WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6, getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), deleteItemAsync: async (k: string) => void items.delete(k) };
  };

  it('a new model posts the same key and body and shows the pending card', async () => {
    const pending = fresh();
    await pay(pending, { loads: [pageLoad()] });
    const next = await screenOver(pending, { loads: [pageLoad()] });
    expect(next.loads).toEqual([{ input: HOSTED_BODY, key: 'key-1' }]);
    expect(next.model.store.get()).toMatchObject({ pending: { url: PAGE }, held: { amount: { minor: 10000n, currency: 'USD' }, restored: true } });
    expect(next.opener.opened).toEqual([]);
  });

  it('the record is written before the first post', async () => {
    const pending = fresh();
    const seen: unknown[] = [];
    const t = await screenOver(pending, { onPost: () => seen.push(pending.read(SELF)) });
    t.model.setAmount('100');
    t.model.setMethod('card');
    await t.model.confirm();
    expect(seen).toEqual([{ partyId: SELF, key: 'key-1', body: { memberPartyId: SELF, amount: AMOUNT, method: 'card', purseCurrency: 'USD' } }]);
  });

  it('an answer lost after the server accepted is recovered by the next model under the same key', async () => {
    const pending = fresh();
    const first = await pay(pending, { loads: [lost()] });
    expect(first.model.store.get().held).toMatchObject({ restored: false });
    const next = await screenOver(pending, { loads: [done] });
    expect(next.loads).toEqual([{ input: HOSTED_BODY, key: 'key-1' }]);
    expect(next.model.store.get().receipt).toMatchObject({ state: 'settled' });
    expect(pending.read(SELF)).toBeUndefined();
  });

  it('while it is pending the form cannot start another payment', async () => {
    const pending = fresh();
    const t = await pay(pending, { loads: [lost(), lost()] });
    t.model.setAmount('5');
    t.model.setMember(OTHER);
    t.model.startOver();
    expect(t.model.store.get()).toMatchObject({ amountText: '100', attemptKey: 'key-1', memberPartyId: SELF });
    await t.model.confirm();
    expect(t.loads.map((l) => [l.key, l.input.amount.minor])).toEqual([['key-1', '10000'], ['key-1', '10000']]);
  });

  it('a second screen opened before the first post shows the payment and posts nothing of its own', async () => {
    const pending = fresh();
    const a = await screenOver(pending, { loads: [lost()] });
    const b = await screenOver(pending);
    for (const x of [a, b]) {
      x.model.setMethod('card');
      x.model.setAmount('100');
    }
    b.model.setAmount('7');
    await Promise.all([a.model.confirm(), b.model.confirm()]);
    expect([a.loads.length, b.loads.length]).toEqual([1, 0]);
    expect(b.model.store.get()).toMatchObject({ held: { amount: { minor: 10000n, currency: 'USD' }, restored: true }, busy: false });
  });

  it.each([
    ['settled', { ...done }],
    ['on_hold', { ...done, state: 'on_hold', holdUntil: '2026-11-04' }],
    ['failed', { ...done, state: 'failed' }],
    ['a 422', refuse(422, 'VALIDATION_FAILED')],
    ['a limit', refuse(422, 'LIMIT_EXCEEDED')],
    ['a passkey step-up refusal', refuse(401, 'STEP_UP_REQUIRED')],
    ['a cancelled passkey', new PasskeyCancelled()],
    ['a flag that is off', refuse(404, 'FEATURE_OFF')],
    ['no passkey on the device', new NoPasskey()],
    ['too many requests', refuse(429, 'RATE_LIMITED')],
  ] as const)('%s on the first post clears the record and the next payment has a new key', async (_name, answer) => {
    const pending = fresh();
    const t = await pay(pending, { loads: [answer as Load | Error] });
    expect([pending.read(SELF), t.model.store.get().held]).toEqual([undefined, undefined]);
    t.model.startOver();
    t.model.setAmount('50');
    t.model.setConsent(true);
    await t.model.confirm();
    expect(t.loads.map((l) => l.key)).toEqual(['key-1', 'key-2']);
  });

  it.each([
    ['a lost answer', lost()],
    ['a server error', refuse(500, 'INTERNAL')],
    ['an unavailable provider', refuse(503, 'PROVIDER_UNAVAILABLE')],
    ['a conflict', refuse(409, 'IDEMPOTENCY_CONFLICT')],
    ['a request timeout', refuse(408, 'TIMEOUT')],
  ])('%s keeps the record', async (_name, answer) => {
    const pending = fresh();
    await pay(pending, { loads: [answer] });
    expect(pending.read(SELF)?.key).toBe('key-1');
  });

  it.each([
    ['a step-up refusal', refuse(401, 'STEP_UP_REQUIRED')],
    ['a cancelled passkey', new PasskeyCancelled()],
    ['a flag that is off', refuse(404, 'FEATURE_OFF')],
    ['a closed account', refuse(403, 'FORBIDDEN')],
    ['an unreadable address', refuse(422, 'VALIDATION_FAILED', HOSTED_DETAILS.address)],
    ['no passkey on the device', new NoPasskey()],
  ])('%s on a repeat of a card payment keeps the record: an earlier post may have made the load', async (_name, answer) => {
    const pending = fresh();
    await payCard(pending, { loads: [lost()] });
    const next = await screenOver(pending, { loads: [answer] });
    expect(pending.read(SELF)?.key).toBe('key-1');
    expect(next.model.store.get()).toMatchObject({ held: { restored: true }, busy: false });
  });

  it.each([
    ['consent', refuse(422, 'VALIDATION_FAILED', undefined, { field: 'consent' })],
    ['details', refuse(422, 'VALIDATION_FAILED', undefined, { detailsRequired: true })],
    ['enrolment', refuse(422, 'VALIDATION_FAILED', undefined, { enrolmentRequired: true })],
    ['limit', refuse(422, 'LIMIT_EXCEEDED')],
  ])('a %s refusal on a repeat says no load exists and clears the record', async (_name, answer) => {
    const pending = fresh();
    await pay(pending, { loads: [lost()] });
    const next = await screenOver(pending, { loads: [answer] });
    expect([pending.read(SELF), next.model.store.get().held, next.model.store.get().attemptKey]).toEqual([undefined, undefined, undefined]);
  });

  it.each([
    ['a flag that is off', refuse(404, 'FEATURE_OFF'), 'fund.off'],
    ['a closed account', refuse(403, 'FORBIDDEN'), 'common.error.generic'],
    ['an unreadable address', refuse(422, 'VALIDATION_FAILED', HOSTED_DETAILS.address), 'fund.hosted.address'],
  ] as const)('%s on a repeat, with no page ever answered, clears the record and returns the form with its words', async (_name, answer, key) => {
    const pending = fresh();
    await pay(pending, { loads: [lost()] });
    const next = await screenOver(pending, { loads: [answer] });
    expect(pending.read(SELF)).toBeUndefined();
    expect(next.model.store.get()).toMatchObject({ held: undefined, attemptKey: undefined, error: { key }, busy: false });
  });

  it.each([
    ['a step-up refusal', refuse(401, 'STEP_UP_REQUIRED')],
    ['a cancelled passkey', new PasskeyCancelled()],
    ['no passkey on the device', new NoPasskey()],
    ['a request timeout', refuse(408, 'TIMEOUT')],
    ['a conflict', refuse(409, 'IDEMPOTENCY_CONFLICT')],
    ['too many requests', refuse(429, 'RATE_LIMITED')],
    ['a server error', refuse(500, 'INTERNAL')],
  ])('%s on a repeat of a page payment keeps the record', async (_name, answer) => {
    const pending = fresh();
    await pay(pending, { loads: [lost()] });
    await screenOver(pending, { loads: [answer] });
    expect(pending.read(SELF)?.key).toBe('key-1');
  });

  it.each([
    ['another institution', refuse(422, 'VALIDATION_FAILED', undefined, { enrolmentRequired: true })],
    ['a closed account', refuse(403, 'FORBIDDEN')],
    ['a limit', refuse(422, 'LIMIT_EXCEEDED')],
  ])('after a restart, %s never clears a load the server has answered with', async (_name, answer) => {
    const secure = phone();
    const pending = fresh();
    pending.bind(secure);
    await pay(pending, { loads: [pageLoad()] });
    pending.bind(secure);
    const next = await screenOver(pending, { loads: [answer] });
    expect(pending.read(SELF)).toMatchObject({ key: 'key-1', answered: true });
    expect(next.model.store.get()).toMatchObject({ held: { restored: true } });
  });

  it('a screen with an older copy of the record keeps one another screen has had answered', async () => {
    const pending = fresh();
    await pay(pending, { loads: [lost()] });
    const older = await screenOver(pending, { loads: [lost(), refuse(403, 'FORBIDDEN')] });
    await screenOver(pending, { loads: [pageLoad()] });
    await older.model.checkPending();
    expect(pending.read(SELF)).toMatchObject({ key: 'key-1', answered: true });
  });

  /** A first post still out while a second screen repeats it, is refused and so clears the record. */
  async function clearedWhileOut(pending: PendingLoadStore, late: Load, then: (other: Awaited<ReturnType<typeof screenOver>>) => unknown = () => undefined) {
    return pay(pending, {
      loads: [late],
      onPost: async () => {
        const other = await screenOver(pending, { loads: [refuse(403, 'FORBIDDEN')] });
        expect(pending.read(SELF)).toBeUndefined();
        await then(other);
      },
    });
  }

  it('a page that arrives after the record was cleared is recorded again', async () => {
    const pending = fresh();
    const t = await clearedWhileOut(pending, pageLoad());
    expect(pending.read(SELF)).toMatchObject({ key: 'key-1', answered: true });
    expect(t.model.store.get()).toMatchObject({ pending: { url: PAGE }, held: { restored: false } });
  });

  it('a page that arrives after a sign-out is not recorded, also when the same member is back', async () => {
    const pending = fresh();
    const t = await clearedWhileOut(pending, pageLoad(), () => pending.clear());
    expect(pending.read(SELF)).toBeUndefined();
    expect(t.opener.opened).toEqual([]);
  });

  it('a late page leaves a newer payment in place and is not opened', async () => {
    const pending = fresh();
    const newer: PendingLoad = { partyId: SELF, key: 'key-newer', body: { memberPartyId: SELF, amount: { minor: '700', currency: 'USD' }, method: 'hosted', purseCurrency: 'USD', consent: true } };
    const t = await clearedWhileOut(pending, pageLoad(), () => pending.write(SELF, newer));
    expect(pending.read(SELF)).toEqual(newer);
    expect(t.opener.opened).toEqual([]);
    expect(t.model.store.get()).toMatchObject({ held: { amount: { minor: 700n, currency: 'USD' } }, attemptKey: 'key-newer', busy: false });
  });

  it('the form returns on the account the payment was for', async () => {
    const pending = fresh();
    const members: FundMember[] = [{ partyId: SELF, self: true }, { partyId: OTHER, self: false }];
    const first = await screenOver(pending, { members, loads: [lost()] });
    first.model.setMember(OTHER);
    first.model.setMethod('card');
    first.model.setAmount('100');
    await first.model.confirm();
    const next = await screenOver(pending, { members, loads: [refuse(422, 'LIMIT_EXCEEDED')] });
    expect(next.model.store.get()).toMatchObject({ held: undefined, memberPartyId: OTHER });
    const gone = fresh();
    gone.write(SELF, { partyId: SELF, key: 'key-old', body: { memberPartyId: OTHER, amount: AMOUNT, method: 'card', purseCurrency: 'USD' } });
    const without = await screenOver(gone, { loads: [refuse(422, 'LIMIT_EXCEEDED')] });
    expect(without.model.store.get().memberPartyId).toBe(SELF);
  });

  it('a refusal after the server has answered with a load keeps the record', async () => {
    const pending = fresh();
    const t = await pay(pending, { loads: [pageLoad(), refuse(422, 'LIMIT_EXCEEDED')] });
    await t.model.checkPending();
    expect(pending.read(SELF)?.key).toBe('key-1');
  });

  it('a first post refused after another screen repeated it keeps the record', async () => {
    const pending = fresh();
    let next: Awaited<ReturnType<typeof screenOver>> | undefined;
    await payCard(pending, { loads: [refuse(403, 'FORBIDDEN')], onPost: async () => void (next = await screenOver(pending, { loads: [lost()] })) });
    expect(next!.loads.map((l) => l.key)).toEqual(['key-1']);
    expect(pending.read(SELF)?.key).toBe('key-1');
  });

  it('a payment sheet is not opened by the repeat on opening, only by the member', async () => {
    const pending = fresh();
    const sheet: Load = { id: 'l1', amount: AMOUNT, state: 'requires_action', clientSecret: 's1' };
    const t = await screenOver(pending, { loads: [lost()] });
    t.model.setMethod('card');
    t.model.setAmount('100');
    await t.model.confirm();
    const next = await screenOver(pending, { loads: [sheet, sheet] });
    expect(next.sheets).toEqual([]);
    await next.model.checkPending();
    expect(next.sheets).toEqual(['s1']);
    expect(next.model.store.get().receipt).toMatchObject({ state: 'processing' });
    expect(pending.read(SELF)?.key).toBe('key-1');
    next.model.startOver();
    expect(next.model.store.get()).toMatchObject({ receipt: undefined, held: { amount: { minor: 10000n, currency: 'USD' } } });
  });

  it.each([
    ['settled', done],
    ['lost', lost()],
    ['refused', refuse(422, 'VALIDATION_FAILED')],
    ['a payment page', pageLoad()],
  ])('a late answer (%s) after sign-out neither writes nor clears the next member\'s record', async (_name, answer) => {
    const pending = fresh();
    const theirs: PendingLoad = { partyId: OTHER, key: 'key-other', body: { memberPartyId: OTHER, amount: AMOUNT, method: 'card', purseCurrency: 'USD' } };
    const t = await pay(pending, {
      loads: [answer as Load | Error],
      onPost: () => {
        pending.clear();
        me.id = OTHER;
        pending.write(OTHER, theirs);
      },
    });
    expect(pending.read(OTHER)).toEqual(theirs);
    expect(t.opener.opened).toEqual([]);
    expect(t.model.store.get()).toMatchObject({ error: undefined, receipt: undefined, busy: false });
    await t.model.checkPending();
    expect(t.loads).toHaveLength(1);
  });

  it('a record that cannot be written still pays', async () => {
    const pending = fresh();
    pending.bind({ WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6, getItem: () => null, setItem: () => { throw new Error('full'); }, deleteItemAsync: async () => undefined });
    const t = await pay(pending, { loads: [done] });
    expect(t.model.store.get().receipt).toMatchObject({ state: 'settled' });
  });
});

describe('TST-WAL-002 return and expiry (T-1770)', () => {
  const lost = () => new TypeError('Failed to fetch');
  const done: Load = { id: 'l1', amount: AMOUNT, state: 'settled' };
  const failed: Load = { id: 'l1', amount: AMOUNT, state: 'failed' };
  const held: Load = { id: 'l1', amount: AMOUNT, state: 'on_hold', holdUntil: '2026-11-04' };
  /** After the expiry of `pageLoad()`. */
  const LATER = new Date('2026-11-01T10:00:01Z').getTime();
  const me = { id: SELF as string | undefined };
  const clock = { ms: NOW.getTime() };
  afterEach(() => vi.useRealTimers());

  /** The app's front: `back()` is the member returning to it. */
  function front() {
    const listeners = new Set<() => void>();
    return { listeners, onActive: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)), back: () => listeners.forEach((l) => l()) };
  }
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const fresh = () => {
    me.id = SELF;
    clock.ms = NOW.getTime();
    return createPendingLoadStore();
  };
  async function screenOver(pending: PendingLoadStore, opts: Parameters<typeof setup>[0] = {}) {
    const app = front();
    const t = setup({ ach: true, pending, partyId: () => me.id, now: () => new Date(clock.ms), onActive: app.onActive, ...opts });
    const close = t.model.watch();
    await t.model.load();
    return { ...t, app, close };
  }
  /** A screen that has just opened the payment page. */
  async function pay(pending: PendingLoadStore, loads: (Load | Error)[], opts: Parameters<typeof setup>[0] = {}) {
    const t = await screenOver(pending, { loads, ...opts });
    t.model.setMethod('hosted');
    t.model.setAmount('100');
    t.model.setConsent(true);
    await t.model.confirm();
    return t;
  }
  const back = async (t: { app: ReturnType<typeof front> }) => {
    t.app.back();
    await flush();
  };
  /** A request held open until the test answers it. */
  function gate() {
    let open!: () => void;
    const shut = new Promise<void>((r) => (open = r));
    return { shut, open };
  }
  /** A phone's store, kept across launches; `full` makes its next writes fail. */
  function phone() {
    const items = new Map<string, string>();
    const state = { full: false };
    return { state, items, WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6, getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { if (state.full) throw new Error('full'); items.set(k, v); }, deleteItemAsync: async (k: string) => void items.delete(k) };
  }

  it('a return with a payment pending posts once with the same key and body and opens no page', async () => {
    const t = await pay(fresh(), [pageLoad(), pageLoad()]);
    await back(t);
    expect(t.loads).toEqual([{ input: HOSTED_BODY, key: 'key-1' }, { input: HOSTED_BODY, key: 'key-1' }]);
    expect(t.opener.opened).toEqual([PAGE]);
    expect(t.model.store.get().notice).toEqual({ key: 'fund.hosted.stillPending' });
  });

  it('a return opens no payment sheet', async () => {
    const sheet: Load = { id: 'l1', amount: AMOUNT, state: 'requires_action', clientSecret: 's1' };
    const pending = fresh();
    await pay(pending, [lost()]);
    const next = await screenOver(pending, { loads: [lost(), sheet] });
    await back(next);
    clock.ms += RETURN_GAP_MS;
    await back(next);
    expect(next.sheets).toEqual([]);
  });

  it('two returns within 5 seconds make one check, and a later one checks again', async () => {
    const t = await pay(fresh(), [pageLoad(), pageLoad(), pageLoad()]);
    await back(t);
    clock.ms += RETURN_GAP_MS - 1;
    await back(t);
    expect(t.loads).toHaveLength(2);
    clock.ms += 1;
    await back(t);
    expect(t.loads).toHaveLength(3);
  });

  it('a return within 5 seconds of a check by button sends nothing', async () => {
    const t = await pay(fresh(), [pageLoad(), pageLoad()]);
    await t.model.checkPending();
    await back(t);
    expect(t.loads).toHaveLength(2);
  });

  it('a phone clock set back does not stop the next return from checking', async () => {
    const t = await pay(fresh(), [pageLoad(), pageLoad(), pageLoad()]);
    await back(t);
    clock.ms -= 3_600_000;
    await back(t);
    expect(t.loads).toHaveLength(3);
  });

  it('a return during a check posts nothing more', async () => {
    const g = gate();
    let posts = 0;
    const t = await pay(fresh(), [pageLoad(), pageLoad()], { onPost: () => (++posts > 1 ? g.shut : undefined) });
    await back(t);
    clock.ms += RETURN_GAP_MS;
    await back(t);
    expect(t.loads).toHaveLength(2);
    g.open();
    await flush();
  });

  it('a check refused for an expired quote asks for no new quote and makes no new key', async () => {
    const t = await screenOver(fresh(), { loads: [lost(), refuse(409, 'QUOTE_EXPIRED')] });
    t.model.setMethod('card');
    t.model.setAmount('100');
    await t.model.setPurse('ILS');
    await t.model.confirm();
    await back(t);
    expect([t.loads.map((l) => l.key), t.quotes.length]).toEqual([['key-2', 'key-2'], 1]);
    expect(t.model.store.get().notice).toBeUndefined();
  });

  it('with nothing pending a return sends nothing', async () => {
    const t = await screenOver(fresh());
    await back(t);
    expect(t.loads).toEqual([]);
    const after = await pay(fresh(), [done]);
    clock.ms += RETURN_GAP_MS;
    await back(after);
    expect(after.loads).toHaveLength(1);
  });

  it('after the screen closed the listener is removed and nothing is sent', async () => {
    const t = await pay(fresh(), [pageLoad()]);
    const [kept] = t.app.listeners;
    t.close();
    expect(t.app.listeners.size).toBe(0);
    kept!();
    await t.model.checkPending();
    expect(t.loads).toHaveLength(1);
  });

  it('a screen closed before its account is read sends nothing', async () => {
    const pending = fresh();
    await pay(pending, [lost()]);
    const t = setup({ ach: true, pending, partyId: () => me.id });
    const close = t.model.watch();
    const loading = t.model.load();
    close();
    await loading;
    expect(t.loads).toEqual([]);
  });

  it.each([
    ['signed out', (_p: PendingLoadStore) => void (me.id = undefined)],
    ['signed out and in again', (p: PendingLoadStore) => p.clear()],
    ['another member', (_p: PendingLoadStore) => void (me.id = OTHER)],
  ])('after the member %s a return sends nothing', async (_name, leave) => {
    const pending = fresh();
    const t = await pay(pending, [pageLoad()]);
    leave(pending);
    await back(t);
    expect(t.loads).toHaveLength(1);
  });

  it('a page past its expiry and still waiting is said to be expired, is not opened again and keeps the key', async () => {
    const t = await pay(fresh(), [pageLoad(), pageLoad()]);
    expect(t.model.store.get().pending).toEqual({ url: PAGE, expiresAt: '2026-11-01T10:00:00Z' });
    clock.ms = LATER;
    await back(t);
    expect(t.model.store.get()).toMatchObject({ pending: { expired: true }, attemptKey: 'key-1', held: { restored: false } });
    await t.model.reopen();
    expect(t.opener.opened).toEqual([PAGE]);
    await t.model.confirm();
    expect(t.loads.map((l) => l.key)).toEqual(['key-1', 'key-1', 'key-1']);
  });

  it('an open screen turns expired on the clock alone, sends nothing and frees nothing', async () => {
    const pending = fresh();
    const t = await pay(pending, [pageLoad()]);
    clock.ms = LATER - 2000;
    t.model.tick();
    expect(t.model.store.get().pending?.expired).toBeUndefined();
    clock.ms = LATER;
    t.model.tick();
    expect(t.model.store.get()).toMatchObject({ pending: { expired: true }, attemptKey: 'key-1' });
    expect(t.loads).toHaveLength(1);
    expect(pending.read(SELF)?.key).toBe('key-1');
  });

  it('reopen judges the expiry when pressed', async () => {
    const t = await pay(fresh(), [pageLoad()]);
    clock.ms = LATER;
    await t.model.reopen();
    expect(t.opener.opened).toEqual([PAGE]);
    expect(t.model.store.get().pending?.expired).toBe(true);
  });

  it('a phone clock that is ahead shows the words early and still opens the first page', async () => {
    const pending = fresh();
    clock.ms = LATER;
    const t = await pay(pending, [pageLoad()]);
    expect(t.opener.opened).toEqual([PAGE]);
    expect(t.model.store.get()).toMatchObject({ pending: { expired: true }, attemptKey: 'key-1' });
    expect(pending.read(SELF)?.key).toBe('key-1');
  });

  it.each([
    ['still waiting', pageLoad()],
    ['no answer', lost()],
    ['a server error', refuse(500, 'INTERNAL')],
    ['a refusal', refuse(403, 'FORBIDDEN')],
  ])('after the expiry, %s keeps the record and the key', async (_name, answer) => {
    const pending = fresh();
    const t = await pay(pending, [pageLoad(), answer as Load | Error]);
    clock.ms = LATER;
    await back(t);
    expect(pending.read(SELF)?.key).toBe('key-1');
    expect(t.model.store.get()).toMatchObject({ pending: { url: PAGE }, attemptKey: 'key-1', held: { restored: false } });
  });

  it('a check after the expiry that answers failed frees the member, and the next payment has a new key', async () => {
    const pending = fresh();
    const t = await pay(pending, [pageLoad(), failed, pageLoad()]);
    clock.ms = LATER;
    await back(t);
    expect([pending.read(SELF), t.model.store.get().held, t.model.store.get().pending]).toEqual([undefined, undefined, undefined]);
    t.model.setConsent(true);
    await t.model.confirm();
    expect(t.loads.map((l) => l.key)).toEqual(['key-1', 'key-1', 'key-2']);
  });

  it('a check after the expiry that answers settled shows the receipt', async () => {
    const t = await pay(fresh(), [pageLoad(), done]);
    clock.ms = LATER;
    await back(t);
    expect(t.model.store.get()).toMatchObject({ receipt: { state: 'settled' }, pending: undefined });
  });

  it('a request that never answers ends as unknown after the bound, and the next check is sent', async () => {
    vi.useFakeTimers();
    const pending = fresh();
    let posts = 0;
    const t = await screenOver(pending, { onPost: () => (++posts === 1 ? new Promise(() => undefined) : undefined), loads: [done] });
    t.model.setMethod('card');
    t.model.setAmount('100');
    void t.model.confirm();
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
    expect(t.model.store.get().busy).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.model.store.get()).toMatchObject({ busy: false, attemptKey: 'key-1', held: { restored: false }, error: { key: 'common.error.generic' } });
    expect(pending.read(SELF)?.key).toBe('key-1');
    await back(t);
    expect(t.loads.map((l) => l.key)).toEqual(['key-1', 'key-1']);
    expect(t.model.store.get().receipt).toMatchObject({ state: 'settled' });
  });

  /** A first post past its bound, then repeated and refused on the same screen, so the record is let go; `answer()` then lets the first one answer. */
  async function lateAfterRefusal(late: Load, pending: PendingLoadStore) {
    vi.useFakeTimers();
    const g = gate();
    let posts = 0;
    const t = await screenOver(pending, { onPost: () => (++posts === 1 ? g.shut : undefined), loads: [refuse(403, 'FORBIDDEN'), late] });
    t.model.setMethod('hosted');
    t.model.setAmount('100');
    t.model.setConsent(true);
    void t.model.confirm();
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    await t.model.checkPending();
    expect(pending.read(SELF)).toBeUndefined();
    const answer = async () => {
      g.open();
      await vi.advanceTimersByTimeAsync(0);
    };
    return { ...t, answer };
  }

  it('a load that answers past the bound is recorded and not shown or opened', async () => {
    const pending = fresh();
    const t = await lateAfterRefusal(pageLoad(), pending);
    const before = t.model.store.get();
    await t.answer();
    expect(pending.read(SELF)).toMatchObject({ key: 'key-1', answered: true });
    expect(t.model.store.get()).toBe(before);
    expect(t.opener.opened).toEqual([]);
  });

  it('an answer past the bound leaves a newer attempt and a signed-out phone alone', async () => {
    const newer: PendingLoad = { partyId: SELF, key: 'key-newer', body: { memberPartyId: SELF, amount: AMOUNT, method: 'card', purseCurrency: 'USD' } };
    const pending = fresh();
    const t = await lateAfterRefusal(pageLoad(), pending);
    pending.write(SELF, newer);
    await t.answer();
    expect(pending.read(SELF)).toEqual(newer);
    const out = fresh();
    const u = await lateAfterRefusal(pageLoad(), out);
    out.clear();
    await u.answer();
    expect(out.read(SELF)).toBeUndefined();
  });

  it.each([
    ['settled', done, { receipt: { state: 'settled' } }],
    ['on hold', held, { receipt: { state: 'on_hold' } }],
    ['failed', failed, { error: { key: 'fund.hosted.failed' } }],
  ])('a final answer (%s) that arrives after the close shows at the next visit, once', async (_name, answer, shows) => {
    const pending = fresh();
    const g = gate();
    let posts = 0;
    const t = await screenOver(pending, { loads: [answer], onPost: () => (++posts === 1 ? g.shut : undefined) });
    t.model.setMethod('hosted');
    t.model.setAmount('100');
    t.model.setConsent(true);
    const paying = t.model.confirm();
    t.close();
    g.open();
    await paying;
    expect(pending.read(SELF)).toMatchObject({ key: 'key-1', answered: true });
    const next = await screenOver(pending, { loads: [answer] });
    expect(next.loads).toEqual([{ input: HOSTED_BODY, key: 'key-1' }]);
    expect(next.model.store.get()).toMatchObject(shows);
    expect(pending.read(SELF)).toBeUndefined();
    const third = await screenOver(pending);
    expect([third.loads, third.model.store.get().receipt, third.model.store.get().error]).toEqual([[], undefined, undefined]);
  });

  it('a final answer another screen has already shown is not kept by a closed one', async () => {
    const pending = fresh();
    const g = gate();
    let posts = 0;
    const t = await screenOver(pending, { loads: [done], onPost: () => (++posts === 1 ? g.shut : undefined) });
    t.model.setAmount('100');
    t.model.setMethod('card');
    const paying = t.model.confirm();
    t.close();
    await screenOver(pending, { loads: [done] });
    g.open();
    await paying;
    expect(pending.read(SELF)).toBeUndefined();
  });

  it.each([
    ['a flag that is off', refuse(404, 'FEATURE_OFF')],
    ['a closed account', refuse(403, 'FORBIDDEN')],
    ['an unreadable address', refuse(422, 'VALIDATION_FAILED', HOSTED_DETAILS.address)],
  ])('an answer whose save failed, then a restart and %s, keeps the record', async (_name, refusal) => {
    const secure = phone();
    const first = fresh();
    first.bind(secure);
    // The record is saved before the request; the save of what the answer said fails.
    await pay(first, [pageLoad()], { onPost: () => void (secure.state.full = true) });
    secure.state.full = false;
    const restarted = createPendingLoadStore();
    restarted.bind(secure);
    const next = await screenOver(restarted, { loads: [refusal, refusal] });
    expect(restarted.read(SELF)?.key).toBe('key-1');
    expect(next.model.store.get()).toMatchObject({ attemptKey: 'key-1', held: { restored: true } });
    clock.ms += RETURN_GAP_MS;
    await back(next);
    expect(restarted.read(SELF)?.key).toBe('key-1');
  });

  it('a failed answer takes away the receipt an earlier check showed', async () => {
    const processing: Load = { id: 'l1', amount: AMOUNT, state: 'processing' };
    const t = await pay(fresh(), [pageLoad(), processing, failed]);
    await t.model.checkPending();
    expect(t.model.store.get().receipt).toMatchObject({ state: 'processing' });
    clock.ms += RETURN_GAP_MS;
    await back(t);
    expect(t.model.store.get()).toMatchObject({ receipt: undefined, error: { key: 'fund.hosted.failed' } });
  });

  it('a payment is marked as of unknown outcome after a check with no answer, until the next answer', async () => {
    const t = await pay(fresh(), [pageLoad(), lost(), pageLoad()]);
    expect(t.model.store.get().held).toEqual({ amount: { minor: 10000n, currency: 'USD' }, restored: false });
    await t.model.checkPending();
    expect(t.model.store.get().held).toMatchObject({ unknown: true });
    await t.model.checkPending();
    expect(t.model.store.get().held).toEqual({ amount: { minor: 10000n, currency: 'USD' }, restored: false });
  });

  it('a screen closed when its quote is refused as expired says nothing of a fresh one', async () => {
    const g = gate();
    const t = await screenOver(fresh(), { loads: [refuse(409, 'QUOTE_EXPIRED')], onPost: () => g.shut });
    t.model.setMethod('card');
    t.model.setAmount('100');
    await t.model.setPurse('ILS');
    const paying = t.model.confirm();
    t.close();
    g.open();
    await paying;
    expect([t.model.store.get().notice, t.quotes.length]).toEqual([undefined, 1]);
  });

  /** A first post past its bound; `refuseLate(error)` then lets it end in that refusal. */
  async function pastBound(pending: PendingLoadStore, opts: Parameters<typeof setup>[0] = {}) {
    vi.useFakeTimers();
    let refuseLate!: (e: Error) => Promise<unknown>;
    const out = new Promise<never>((_ok, no) => (refuseLate = (e) => (no(e), vi.advanceTimersByTimeAsync(0))));
    let posts = 0;
    const t = await screenOver(pending, { onPost: () => (++posts === 1 ? out : undefined), ...opts });
    t.model.setMethod('card');
    t.model.setAmount('100');
    void t.model.confirm();
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    return { ...t, refuseLate };
  }

  it.each([
    ['a cancelled passkey', new PasskeyCancelled()],
    ['no passkey on the device', new NoPasskey()],
    ['a refusal', refuse(422, 'LIMIT_EXCEEDED')],
  ])('%s that ends a first post past its bound lets the record go as in time', async (_name, error) => {
    const pending = fresh();
    const t = await pastBound(pending);
    await t.refuseLate(error);
    expect([pending.read(SELF), t.model.store.get().held]).toEqual([undefined, undefined]);
  });

  it.each([
    ['a lost answer', lost()],
    ['a server error', refuse(500, 'INTERNAL')],
    ['a conflict', refuse(409, 'IDEMPOTENCY_CONFLICT')],
  ])('%s past the bound keeps the record', async (_name, error) => {
    const pending = fresh();
    const t = await pastBound(pending);
    await t.refuseLate(error);
    expect(pending.read(SELF)?.key).toBe('key-1');
    expect(t.model.store.get().held).toBeDefined();
  });

  it('a late refusal keeps the record once the same key has been posted again', async () => {
    const pending = fresh();
    const t = await pastBound(pending, { loads: [lost()] });
    await t.model.checkPending();
    await t.refuseLate(new PasskeyCancelled());
    expect(pending.read(SELF)?.key).toBe('key-1');
    expect(t.model.store.get().held).toBeDefined();
  });

  it('a late refusal keeps the record after the member changed', async () => {
    const pending = fresh();
    const t = await pastBound(pending);
    me.id = OTHER;
    await t.refuseLate(new PasskeyCancelled());
    expect(pending.peek()?.key).toBe('key-1');
  });

  it('a late refusal of a repeat after a restart keeps the record', async () => {
    const secure = phone();
    const first = fresh();
    first.bind(secure);
    await pay(first, [lost()]);
    const restarted = createPendingLoadStore();
    restarted.bind(secure);
    vi.useFakeTimers();
    let refuseLate!: (e: Error) => void;
    const out = new Promise<never>((_ok, no) => (refuseLate = no));
    void screenOver(restarted, { onPost: () => out });
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    refuseLate(new PasskeyCancelled());
    await vi.advanceTimersByTimeAsync(0);
    expect(restarted.read(SELF)?.key).toBe('key-1');
  });

  /** A request held open until the test releases it, to its screen's next answer, or refuses it. */
  function openRequest() {
    let release!: () => void;
    let refusal!: (e: Error) => void;
    const request = new Promise<void>((ok, no) => {
      release = ok;
      refusal = no;
    });
    return { request, release, refusal };
  }
  /** A screen whose nth load request is the held one, whatever the others answer. */
  async function screenHolding(pending: PendingLoadStore, nth: number, out: Promise<unknown>, loads: (Load | Error)[] = []) {
    let posts = 0;
    return screenOver(pending, { loads, onPost: () => (++posts === nth ? out : undefined) });
  }
  async function confirmHosted(t: Awaited<ReturnType<typeof screenOver>>) {
    t.model.setMethod('hosted');
    t.model.setAmount('100');
    t.model.setConsent(true);
    void t.model.confirm();
    await vi.advanceTimersByTimeAsync(0);
  }
  const forbidden = () => refuse(403, 'FORBIDDEN');

  it('a late refusal of the first post keeps a page another screen has been answered with since the record was let go', async () => {
    vi.useFakeTimers();
    const pending = fresh();
    const first = openRequest();
    const a = await screenHolding(pending, 1, first.request, [forbidden()]);
    await confirmHosted(a);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    const b = await screenOver(pending, { loads: [lost(), pageLoad()] });
    await a.model.checkPending();
    expect(pending.read(SELF)).toBeUndefined();
    await b.model.checkPending();
    expect(pending.read(SELF)).toMatchObject({ key: 'key-1', answered: true });
    first.refusal(new PasskeyCancelled());
    await vi.advanceTimersByTimeAsync(0);
    expect(pending.read(SELF)).toMatchObject({ key: 'key-1', answered: true });
  });

  it.each([
    ['past the bound', REQUEST_TIMEOUT_MS],
    ['within the bound', 0],
  ])('a refusal of the first post %s lets nothing go while another screen is still sending the key', async (_name, wait) => {
    vi.useFakeTimers();
    const pending = fresh();
    const first = openRequest();
    const repeat = openRequest();
    const a = await screenHolding(pending, 1, first.request);
    await confirmHosted(a);
    const c = await screenHolding(pending, 2, repeat.request, [lost(), pageLoad()]);
    await screenOver(pending, { loads: [forbidden()] });
    expect(pending.read(SELF)).toBeUndefined();
    void c.model.checkPending();
    await vi.advanceTimersByTimeAsync(wait);
    first.refusal(new PasskeyCancelled());
    await vi.advanceTimersByTimeAsync(0);
    expect(a.model.store.get().held).toBeDefined();
    // The held request now ends, with the next of its screen's answers.
    repeat.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(pending.read(SELF)).toMatchObject({ key: 'key-1', answered: true });
  });

  it('a late refusal keeps a record that says the server has answered', async () => {
    const pending = fresh();
    const t = await pastBound(pending);
    const record = pending.read(SELF)!;
    pending.write(SELF, { ...record, answered: true });
    await t.refuseLate(new PasskeyCancelled());
    expect(pending.read(SELF)).toMatchObject({ key: 'key-1', answered: true });
    expect(t.model.store.get().held).toBeDefined();
  });

  it('a passkey cancelled past the bound on the only post brings the form back with its words, and the member can go on', async () => {
    const pending = fresh();
    const t = await pastBound(pending, { loads: [new PasskeyCancelled(), done] });
    await t.refuseLate(new PasskeyCancelled());
    expect([pending.read(SELF), t.model.store.get().held]).toEqual([undefined, undefined]);
    expect(t.model.store.get()).toMatchObject({ needsStepUp: true, error: undefined, busy: false });
    // Cancelled again, on the same key: still nothing was sent, so still nothing is held.
    await t.model.confirm();
    expect([pending.read(SELF), t.model.store.get().held]).toEqual([undefined, undefined]);
    await t.model.confirm();
    expect(t.model.store.get()).toMatchObject({ needsStepUp: false, receipt: { state: 'settled' } });
  });

  it('a passkey cancelled twice in time on one key leaves nothing held either time', async () => {
    const pending = fresh();
    const t = await screenOver(pending, { loads: [new PasskeyCancelled(), new PasskeyCancelled()] });
    t.model.setMethod('card');
    t.model.setAmount('100');
    await t.model.confirm();
    await t.model.confirm();
    expect(t.loads.map((l) => l.key)).toEqual(['key-1', 'key-1']);
    expect([pending.read(SELF), t.model.store.get().held]).toEqual([undefined, undefined]);
  });

  it('a refusal past the bound shows its own words', async () => {
    const t = await pastBound(fresh());
    await t.refuseLate(refuse(422, 'LIMIT_EXCEEDED'));
    expect(t.model.store.get().error).toEqual({ key: 'fund.limit' });
  });
});

describe('a load on its way for the first time holds the way back; a read or a check does not (T-1943)', () => {
  it('sending is true while confirm posts, and false while a quote is read or a pending payment is checked', async () => {
    const seen: (boolean | undefined)[] = [];
    const out: { model?: AddMoneyModel } = {};
    const t = await hosted({ loads: [pageLoad(), pageLoad()], onPost: () => seen.push(out.model!.store.get().sending) });
    const model = (out.model = t.model);
    await model.confirm();
    expect(model.store.get().sending).toBe(false);
    await model.checkPending();
    await model.confirm(); // held: this is a check too
    expect(seen).toEqual([true, false, false]);

    const quoted: (boolean | undefined)[] = [];
    const q = setup();
    await q.model.load();
    q.model.setAmount('100');
    q.model.store.subscribe(() => quoted.push(q.model.store.get().sending));
    await q.model.setPurse('ILS');
    await q.model.requote();
    expect(q.quotes.length).toBeGreaterThan(0);
    expect(quoted).not.toContain(true);
  });

  it('a refused load lets go', async () => {
    const t = setup({ loads: [refuse(422, 'LIMIT_EXCEEDED')] });
    await t.model.load();
    t.model.setAmount('100');
    await t.model.confirm();
    expect([t.model.store.get().sending, t.model.store.get().busy]).toEqual([false, false]);
  });
});

describe('TST-WAL-002 choose the institution (T-1781)', () => {
  const which = () => refuse(422, 'VALIDATION_FAILED', 'Choose the institution to pay into', { enrolmentRequired: true });
  const notUsable = () => refuse(422, 'VALIDATION_FAILED', HOSTED_DETAILS.enrolment, { field: 'enrolmentId' });
  const lost = () => new TypeError('Failed to fetch');
  const done: Load = { id: 'l1', amount: AMOUNT, state: 'settled' };
  const BOTH: FundMember[] = [{ partyId: SELF, self: true }, { partyId: OTHER, self: false }];
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  /** A member whose first Confirm has been answered with the question. */
  async function asked(opts: Parameters<typeof setup>[0] = {}) {
    const t = await hosted({ ...opts, loads: [which(), ...(opts.loads ?? [])] });
    await t.model.confirm();
    await flush();
    return { ...t, s: () => t.model.store.get() };
  }
  const names = (t: { model: AddMoneyModel }) => t.model.store.get().institutions?.items.map((i) => i.name);
  const posted = (t: Awaited<ReturnType<typeof setup>>) => t.loads.map((l) => [l.key, l.input.enrolmentId]);

  it('the refusal shows both names, chooses neither and keeps the amount and the consent', async () => {
    const t = await asked();
    expect(names(t)).toEqual([A.institutionName, B.institutionName]);
    expect(t.s()).toMatchObject({ enrolmentId: undefined, amountText: '100', consent: true, busy: false, held: undefined, error: { key: 'fund.hosted.enrolment' } });
  });

  it('Confirm sends nothing until one is picked; the next request has its id and a new key', async () => {
    const t = await asked({ loads: [pageLoad()] });
    await t.model.confirm();
    expect(t.loads).toHaveLength(1);
    t.model.chooseInstitution(B.enrolmentId);
    expect(t.s()).toMatchObject({ enrolmentId: B.enrolmentId, consent: true, amountText: '100', error: undefined });
    await t.model.confirm();
    expect(t.loads).toEqual([{ input: HOSTED_BODY, key: 'key-1' }, { input: { ...HOSTED_BODY, enrolmentId: B.enrolmentId }, key: 'key-2' }]);
  });

  it('another pick is another request under another key; the same pick again keeps the key', async () => {
    const t = await asked({ loads: [refuse(429, 'RATE_LIMITED'), refuse(429, 'RATE_LIMITED'), pageLoad()] });
    for (const id of [A.enrolmentId, A.enrolmentId, B.enrolmentId]) {
      t.model.chooseInstitution(id);
      await t.model.confirm();
    }
    expect(posted(t)).toEqual([['key-1', undefined], ['key-2', A.enrolmentId], ['key-2', A.enrolmentId], ['key-3', B.enrolmentId]]);
  });

  it('only an institution that is shown can be picked', async () => {
    const t = await asked();
    t.model.chooseInstitution('0190a0a0-0000-7000-8000-0000000000ff');
    expect(t.s().enrolmentId).toBeUndefined();
    const before = await hosted();
    before.model.chooseInstitution(A.enrolmentId);
    expect(before.model.store.get().enrolmentId).toBeUndefined();
  });

  it('a payment that is out or pending keeps its institution: a pick then changes nothing', async () => {
    let press = (): void => undefined;
    let posts = 0;
    const t = await asked({ loads: [pageLoad(), pageLoad()], onPost: () => (++posts === 2 ? press() : undefined) });
    press = () => t.model.chooseInstitution(B.enrolmentId);
    t.model.chooseInstitution(A.enrolmentId);
    await t.model.confirm();
    press();
    expect(t.s()).toMatchObject({ enrolmentId: A.enrolmentId, attemptKey: 'key-2', pending: { url: PAGE } });
    await t.model.checkPending();
    expect(posted(t)).toEqual([['key-1', undefined], ['key-2', A.enrolmentId], ['key-2', A.enrolmentId]]);
  });

  it('the choice is kept through a new amount and another method, and goes only with the payment page', async () => {
    const t = await asked({ loads: [done, pageLoad()] });
    t.model.chooseInstitution(A.enrolmentId);
    t.model.setAmount('70');
    t.model.setMethod('card');
    await t.model.confirm();
    expect('enrolmentId' in t.loads[1]!.input).toBe(false);
    t.model.startOver();
    t.model.setMethod('hosted');
    t.model.setAmount('80');
    t.model.setConsent(true);
    expect(t.s().enrolmentId).toBe(A.enrolmentId);
    await t.model.confirm();
    expect(t.loads[2]!.input).toMatchObject({ method: 'hosted', enrolmentId: A.enrolmentId });
  });

  it('changing the member drops the choice and an answer of the list that is still out; pressing the same member does not', async () => {
    const t = await asked({ members: BOTH });
    t.model.chooseInstitution(A.enrolmentId);
    t.model.setMember(SELF);
    expect(t.s().enrolmentId).toBe(A.enrolmentId);
    t.model.setMember(OTHER);
    expect([t.s().enrolmentId, t.s().institutions]).toEqual([undefined, undefined]);
    let answer!: (v: unknown) => void;
    const slow = await asked({ members: BOTH, lists: [new Promise((r) => (answer = r))] });
    expect(slow.s().institutions?.status).toBe('loading');
    slow.model.setMember(OTHER);
    answer(TWO);
    await flush();
    expect(slow.s().institutions).toBeUndefined();
  });

  it('a member changed while the request was out is asked nothing about the one before', async () => {
    let press = (): void => undefined;
    const t = await hosted({ members: BOTH, loads: [which()], onPost: () => press() });
    press = () => t.model.setMember(OTHER);
    await t.model.confirm();
    await flush();
    expect(t.model.store.get()).toMatchObject({ memberPartyId: OTHER, institutions: undefined, error: undefined, busy: false });
    expect(t.reads.lists).toBe(0);
  });

  it.each([['lost', lost()], ['unavailable', refuse(503, 'PROVIDER_UNAVAILABLE')]])('a list that fails (%s) offers Retry, sends nothing meanwhile, and Retry reads it again', async (_name, error) => {
    const t = await asked({ lists: [error, TWO] });
    expect(t.s().institutions).toMatchObject({ status: 'failed', items: [] });
    await t.model.confirm();
    expect(t.loads).toHaveLength(1);
    await t.model.retryInstitutions();
    expect(names(t)).toEqual([A.institutionName, B.institutionName]);
    await t.model.retryInstitutions();
    expect(t.reads.lists).toBe(2);
  });

  it('a list that never answers is a failed one after the bound', async () => {
    vi.useFakeTimers();
    try {
      const t = await asked({ lists: [new Promise(() => undefined)] });
      expect(t.s()).toMatchObject({ busy: false, institutions: { status: 'loading' } });
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
      expect(t.s().institutions?.status).toBe('failed');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([['one', [A]], ['none', []], ['a list that is off', refuse(404, 'FEATURE_OFF')]] as const)('with %s to choose from it shows the support line and sends nothing', async (_name, list) => {
    const t = await asked({ lists: [list as readonly MyPerDiem[] | Error] });
    expect(t.s()).toMatchObject({ institutions: { status: 'support', items: [], line: 'fund.hosted.enrolment.support' }, error: undefined });
    t.model.setAmount('60');
    t.model.setConsent(true);
    await t.model.confirm();
    expect(t.loads).toHaveLength(1);
  });

  it.each([
    ['an enrolment that is no longer usable', notUsable],
    ['the field alone', () => refuse(422, 'VALIDATION_FAILED', 'Some other text', { field: 'enrolmentId' })],
    ['an institution that takes no payment', () => refuse(404, 'FEATURE_OFF', HOSTED_DETAILS.institution)],
  ])('%s clears the choice, reads the list again and asks again', async (_name, refusal) => {
    const C = enrolled('0190a0a0-0000-7000-8000-0000000000c1', 'West College');
    const t = await asked({ loads: [refusal(), pageLoad()], lists: [TWO, [B, C]] });
    t.model.chooseInstitution(A.enrolmentId);
    await t.model.confirm();
    await flush();
    expect(names(t)).toEqual([B.institutionName, 'West College']);
    expect(t.s()).toMatchObject({ enrolmentId: undefined, held: undefined, amountText: '100', consent: true, error: { key: 'fund.hosted.enrolment.gone' } });
    await t.model.confirm();
    expect(t.loads).toHaveLength(2);
    t.model.chooseInstitution(C.enrolmentId);
    await t.model.confirm();
    expect(posted(t)).toEqual([['key-1', undefined], ['key-2', A.enrolmentId], ['key-3', C.enrolmentId]]);
  });

  it('when one is left after a refusal it is shown and still not chosen for the member', async () => {
    const t = await asked({ loads: [notUsable(), pageLoad()], lists: [TWO, [B]] });
    t.model.chooseInstitution(A.enrolmentId);
    await t.model.confirm();
    await flush();
    expect([names(t), t.s().enrolmentId]).toEqual([[B.institutionName], undefined]);
    await t.model.confirm();
    expect(t.loads).toHaveLength(2);
  });

  it('when none is left after a refusal the line sends the member to support', async () => {
    const t = await asked({ loads: [notUsable()], lists: [TWO, lost(), []] });
    t.model.chooseInstitution(A.enrolmentId);
    await t.model.confirm();
    await flush();
    expect(t.s()).toMatchObject({ institutions: { status: 'failed' }, enrolmentId: undefined });
    await t.model.retryInstitutions();
    expect(t.s()).toMatchObject({ institutions: { status: 'support', line: 'fund.hosted.account' }, error: undefined });
    await t.model.confirm();
    expect(t.loads).toHaveLength(2);
  });

  it('a member with one enrolment sees no choice: nothing is read, no id is sent, and an institution that takes no payment reads as before', async () => {
    const t = await hosted({ loads: [pageLoad()] });
    await t.model.confirm();
    expect([posted(t), t.reads.lists, t.model.store.get().institutions]).toEqual([[['key-1', undefined]], 0, undefined]);
    const off = await hosted({ loads: [refuse(404, 'FEATURE_OFF', HOSTED_DETAILS.institution)] });
    await off.model.confirm();
    expect([off.model.store.get().error, off.reads.lists]).toEqual([{ key: 'fund.off' }, 0]);
  });

  describe('the kept request', () => {
    /** A phone's store, kept across launches. */
    const phone = () => {
      const items = new Map<string, string>();
      return { WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6, getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), deleteItemAsync: async (k: string) => void items.delete(k) };
    };
    /** A payment into the first institution whose answer was `answer`; then the app after a restart, answered with `next`. */
    async function restarted(answer: Load | Error, next: (Load | Error)[], opts: Parameters<typeof setup>[0] = {}) {
      const secure = phone();
      const launch = () => {
        const pending = createPendingLoadStore();
        pending.bind(secure);
        return pending;
      };
      const t = await asked({ pending: launch(), partyId: () => SELF, loads: [answer] });
      t.model.chooseInstitution(A.enrolmentId);
      await t.model.confirm();
      const pending = launch();
      const again = setup({ ach: true, pending, partyId: () => SELF, loads: next, ...opts });
      await again.model.load();
      await flush();
      return { ...again, pending, first: t.loads.at(-1)! };
    }

    it.each([['a payment page', pageLoad()], ['a lost answer', lost()]])('after %s a restart posts the same id under the same key', async (_name, answer) => {
      const t = await restarted(answer, [pageLoad()]);
      expect(t.first).toEqual({ input: { ...HOSTED_BODY, enrolmentId: A.enrolmentId }, key: 'key-2' });
      expect(t.loads).toEqual([t.first]);
      expect(t.model.store.get()).toMatchObject({ pending: { url: PAGE }, attemptKey: 'key-2' });
    });

    it('a repeat of a request with no answer yet that names an enrolment no longer usable is let go, and the member is asked', async () => {
      const t = await restarted(lost(), [notUsable(), pageLoad()], { lists: [[B]] });
      expect(t.pending.read(SELF)).toBeUndefined();
      expect(t.model.store.get()).toMatchObject({ held: undefined, attemptKey: undefined, enrolmentId: undefined, error: { key: 'fund.hosted.enrolment.gone' } });
      expect(names(t)).toEqual([B.institutionName]);
    });

    it('a repeat of a request with no answer yet into an institution that takes no payment is let go, and the member is asked', async () => {
      const t = await restarted(lost(), [refuse(404, 'FEATURE_OFF', HOSTED_DETAILS.institution), pageLoad()], { lists: [TWO] });
      expect(t.pending.read(SELF)).toBeUndefined();
      expect(t.model.store.get()).toMatchObject({ held: undefined, attemptKey: undefined, enrolmentId: undefined, error: { key: 'fund.hosted.enrolment.gone' } });
      expect(names(t)).toEqual([A.institutionName, B.institutionName]);
    });

    it.each([
      ['other words', refuse(404, 'FEATURE_OFF', 'The wallet is not enabled')],
      ['the words of an institution under another code', refuse(403, 'FORBIDDEN', HOSTED_DETAILS.institution)],
    ])('a repeat refused with %s keeps the request as it is and asks nothing', async (_name, refusal) => {
      const t = await restarted(lost(), [refusal, pageLoad()]);
      expect(t.model.store.get()).toMatchObject({ held: { restored: true }, attemptKey: 'key-2' });
      expect([t.pending.read(SELF)?.key, t.reads.lists]).toEqual(['key-2', 0]);
      await t.model.checkPending();
      expect(t.loads).toEqual([t.first, t.first]);
    });

    it('the same field with other words may hide a load that was made, so the request is kept as it is', async () => {
      const t = await restarted(lost(), [refuse(422, 'VALIDATION_FAILED', 'Some other text', { field: 'enrolmentId' }), pageLoad()]);
      expect(t.model.store.get()).toMatchObject({ held: { restored: true }, attemptKey: 'key-2', error: { key: 'fund.hosted.account' }, institutions: undefined });
      await t.model.checkPending();
      expect(t.loads).toEqual([t.first, t.first]);
    });

    it.each([['a conflict', refuse(409, 'IDEMPOTENCY_CONFLICT')], ['an unusable enrolment', notUsable()]])('%s on a payment with a page keeps the pending payment, its id and its key', async (_name, refusal) => {
      const t = await asked({ loads: [pageLoad(), refusal, pageLoad()] });
      t.model.chooseInstitution(A.enrolmentId);
      await t.model.confirm();
      await t.model.checkPending();
      expect(t.s()).toMatchObject({ pending: { url: PAGE }, held: { restored: false }, attemptKey: 'key-2', enrolmentId: A.enrolmentId });
      expect(t.reads.lists).toBe(1);
      await t.model.checkPending();
      expect(posted(t).slice(1)).toEqual([['key-2', A.enrolmentId], ['key-2', A.enrolmentId], ['key-2', A.enrolmentId]]);
    });

    it('a question that comes after the bound is asked as well', async () => {
      vi.useFakeTimers();
      try {
        let refuseLate!: (e: Error) => void;
        const out = new Promise<never>((_ok, no) => (refuseLate = no));
        const t = await hosted({ onPost: () => out });
        void t.model.confirm();
        await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
        refuseLate(which());
        await vi.advanceTimersByTimeAsync(0);
        expect(names(t)).toEqual([A.institutionName, B.institutionName]);
        expect(t.model.store.get()).toMatchObject({ held: undefined, error: { key: 'fund.hosted.enrolment' } });
      } finally {
        vi.useRealTimers();
      }
    });

    it('another screen\'s payment for another member takes the choice away with the member', async () => {
      const pending = createPendingLoadStore();
      const t = await asked({ members: BOTH, pending, partyId: () => SELF, loads: [refuse(422, 'LIMIT_EXCEEDED')] });
      t.model.chooseInstitution(A.enrolmentId);
      pending.write(SELF, { partyId: SELF, key: 'key-other', body: { memberPartyId: OTHER, amount: AMOUNT, method: 'card', purseCurrency: 'USD' } });
      await t.model.confirm();
      expect(t.s()).toMatchObject({ memberPartyId: OTHER, enrolmentId: undefined, institutions: undefined, attemptKey: 'key-other' });
    });
  });
});

/** A quote answered when the test says so. */
function later() {
  let answer!: (q: FxQuote) => void;
  let fail!: (e: Error) => void;
  const quote = new Promise<FxQuote>((resolve, reject) => ((answer = resolve), (fail = reject))) as unknown as FxQuote;
  return { quote, answer, fail };
}
const ANOTHER_MEMBER = '0190aaaa-0000-7000-8000-0000000000ff';

describe('P07 a quote stands only beside what it was asked for (T-2032, TST-WAL-006)', () => {
  const CHANGES = {
    amount: (m: AddMoneyModel) => m.setAmount('200'),
    currency: (m: AddMoneyModel) => void m.setCurrency('ILS'),
    purse: (m: AddMoneyModel) => void m.setPurse('USD'),
    member: (m: AddMoneyModel) => m.setMember(ANOTHER_MEMBER),
  };
  async function asking(quotes: FxQuote[]) {
    const t = setup({ quotes, members: [{ partyId: SELF, self: true }, { partyId: ANOTHER_MEMBER, self: false }] });
    await t.model.load();
    t.model.setAmount('100');
    return { ...t, first: t.model.setPurse('ILS') };
  }

  it.each(Object.keys(CHANGES) as (keyof typeof CHANGES)[])('an answer that comes after the %s changed is dropped', async (what) => {
    const one = later();
    const t = await asking([one.quote]);
    CHANGES[what](t.model);
    one.answer(quoteFor('10000', '37000'));
    await t.first;
    expect(t.model.store.get()).toMatchObject({ quote: undefined, secondsLeft: 0, busy: false, error: undefined });
  });

  it('a refusal of a quote for an amount that is gone says nothing', async () => {
    const one = later();
    const t = await asking([one.quote]);
    t.model.setAmount('200');
    one.fail(new Problem('LIMIT_EXCEEDED', 422));
    await t.first;
    expect(t.model.store.get()).toMatchObject({ error: undefined, busy: false });
  });

  it('with a newer quote on its way, the older answer neither shows nor ends the wait', async () => {
    const one = later();
    const two = later();
    const t = await asking([one.quote, two.quote]);
    t.model.setAmount('200');
    const second = t.model.requote();
    one.answer(quoteFor('10000', '37000'));
    await t.first;
    expect(t.model.store.get()).toMatchObject({ quote: undefined, busy: true });
    two.answer(quoteFor('20000', '74000'));
    await second;
    expect(t.model.store.get()).toMatchObject({ quote: { total: { minor: '74000' } }, busy: false });
  });
});

describe('P07 the words of a rate that ran out (T-2032, TST-WAL-006)', () => {
  async function quoted(opts: Parameters<typeof setup>[0] = {}) {
    let now = NOW;
    const t = setup({ now: () => now, ...opts });
    await t.model.load();
    t.model.setAmount('100');
    await t.model.setPurse('ILS');
    return { ...t, pass: () => void (now = new Date(NOW.getTime() + 31_000)) };
  }
  const first = quoteFor('10000', '37000');

  it('says to ask for a new one, and the words go once one is asked for and stands', async () => {
    const t = await quoted();
    t.pass();
    t.model.tick();
    expect(t.model.store.get().notice).toEqual({ key: 'fund.quote.ranOut' });
    await t.model.requote();
    expect(t.model.store.get()).toMatchObject({ quote: { quoteId: 'q1' }, notice: undefined });
  });

  it('a confirm at zero that gets no new quote claims none, and drops the old one', async () => {
    const t = await quoted({ quotes: [first, new Problem('PROVIDER_UNAVAILABLE', 503)] });
    t.pass();
    await t.model.confirm();
    expect(t.model.store.get()).toMatchObject({ quote: undefined, secondsLeft: 0, notice: { key: 'fund.quote.ranOut' }, error: { key: 'common.error.unavailable' } });
    expect(t.loads).toHaveLength(0);
  });

  it('a load refused as expired with no new quote to be had claims none', async () => {
    const t = await quoted({ quotes: [first, new Problem('PROVIDER_UNAVAILABLE', 503)], loads: [new Problem('QUOTE_EXPIRED', 409)] });
    await t.model.confirm();
    expect(t.model.store.get()).toMatchObject({ quote: undefined, notice: { key: 'fund.quote.ranOut' } });
  });
});

describe('P07 no word about the rate over a payment that was sent (T-2032, TST-WAL-006)', () => {
  const usd = { minor: '10000', currency: 'USD' as const };
  async function sent(opts: Parameters<typeof setup>[0] = {}) {
    let now = NOW;
    const t = setup({ now: () => now, ...opts });
    await t.model.load();
    t.model.setAmount('100');
    await t.model.setPurse('ILS');
    /** The lock runs out, and the screen's clock ticks. */
    const pass = () => {
      now = new Date(NOW.getTime() + 31_000);
      t.model.tick();
    };
    return { ...t, pass };
  }
  const silent = { quote: undefined, secondsLeft: 0, notice: undefined };

  it('while the request is in flight', async () => {
    let answer!: () => void;
    const t = await sent({ onPost: () => new Promise<void>((resolve) => (answer = resolve)) });
    const confirming = t.model.confirm();
    await Promise.resolve();
    t.pass();
    expect(t.model.store.get()).toMatchObject({ sending: true, ...silent });
    answer();
    await confirming;
  });

  it('over a payment that is held because no answer came', async () => {
    const t = await sent({ loads: [new Problem('PROVIDER_UNAVAILABLE', 503)] });
    await t.model.confirm();
    t.pass();
    expect(t.model.store.get()).toMatchObject({ held: { unknown: true }, ...silent });
  });

  it('over a payment pending on its page, also before the lock ends', async () => {
    const page = { url: 'https://pay.example/1', expiresAt: new Date(NOW.getTime() + 600_000).toISOString() };
    const t = await sent({ loads: [{ id: 'l1', amount: usd, state: 'requires_action', action: { type: 'payment_page', ...page } }] });
    await t.model.confirm();
    expect(t.model.store.get().pending).toBeDefined();
    t.model.tick();
    expect(t.model.store.get()).toMatchObject(silent);
  });

  it('over a receipt', async () => {
    const t = await sent();
    await t.model.confirm();
    t.pass();
    expect(t.model.store.get()).toMatchObject({ receipt: { state: 'settled' }, ...silent });
  });
});

describe('TST-WAL-002 no dead ends on Add money (T-1278)', () => {
  it('with the wallet off the model says so', async () => {
    const { model } = setup({ wallet: false, ach: true });
    await model.load();
    expect(model.store.get()).toMatchObject({ mode: 'ready', off: true });
  });

  it.each([true, undefined])('with the wallet flag %s it does not', async (wallet) => {
    const { model } = setup(wallet === undefined ? {} : { wallet });
    await model.load();
    expect(model.store.get()).toMatchObject({ mode: 'ready', off: false });
  });

  it('with the wallet off a payment not yet finished is still checked and kept', async () => {
    const pending = createPendingLoadStore();
    pending.write(SELF, { partyId: SELF, key: 'earlier-key', body: { memberPartyId: SELF, amount: { minor: '10000', currency: 'USD' }, method: 'card', purseCurrency: 'USD' } });
    const { model, loads } = setup({ wallet: false, pending, partyId: () => SELF, loads: [new Problem('FEATURE_OFF', 404)] });
    await model.load();
    expect(loads.map((l) => l.key)).toEqual(['earlier-key']);
    expect(model.store.get().held).toMatchObject({ amount: { minor: 10000n, currency: 'USD' } });
  });
});

describe('consent and recovery hold (T-1755, REQ-AUTH-003)', () => {
  const UNTIL = '2026-11-02T09:00:00Z';
  const gatedBy = (code: 'CONSENT_REQUIRED' | 'RECOVERY_HOLD') => new ApiError(ERROR_CODES[code], { type: 'about:blank', title: code, status: ERROR_CODES[code], code, ...(code === 'RECOVERY_HOLD' ? { restrictedUntil: UNTIL } : {}) } as ApiProblem);
  const until = new Date(UNTIL).toLocaleString('en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const consentAt = (back: string) => `/(auth)/consent?returnTo=${encodeURIComponent(back)}`;
  function helper() {
    const gate = createConsentGate();
    const router = memoryRouter('/here');
    return { gate, router, refusals: createRefusals({ gate, router, locale: 'en' }) };
  }
  const BACK = `/fund/add-money?member=${SELF}`;
  afterEach(() => vi.useRealTimers());

  async function form(method: 'card' | 'hosted', code: 'CONSENT_REQUIRED' | 'RECOVERY_HOLD', over: Parameters<typeof setup>[0] = {}) {
    const h = helper();
    const pending = createPendingLoadStore();
    const s = setup({ ach: true, refusals: h.refusals, pending, partyId: () => SELF, loads: [gatedBy(code)], ...over });
    await s.model.load();
    s.model.setAmount('100');
    s.model.setMethod(method);
    if (method === 'hosted') s.model.setConsent(true);
    const kept = () => {
      const x = s.model.store.get();
      return [x.memberPartyId, x.amountText, x.currency, x.purse, x.method, x.consent, x.quote?.quoteId, x.held, x.receipt, x.busy, x.sending ?? false];
    };
    return { ...s, ...h, pending, kept };
  }

  it.each(['card', 'hosted'] as const)('a %s load with a consent owed goes to the consent screen once and keeps the form', async (method) => {
    const w = await form(method, 'CONSENT_REQUIRED');
    const before = w.kept();
    await w.model.confirm();
    expect(w.kept()).toEqual(before);
    expect([w.model.store.get().error, w.model.store.get().notice, w.model.store.get().needsStepUp]).toEqual([undefined, undefined, false]);
    expect(w.loads).toHaveLength(1);
    expect(w.pending.read(SELF)).toBeUndefined();
    expect(w.gate.get()).toEqual({ pending: true, returnTo: BACK });
    expect(w.router.history).toEqual([consentAt(BACK)]);
  });

  it.each(['card', 'hosted'] as const)('a %s load in a recovery hold reads as the hold sentence and keeps the form', async (method) => {
    const w = await form(method, 'RECOVERY_HOLD');
    const before = w.kept();
    await w.model.confirm();
    expect(w.kept()).toEqual(before);
    expect(w.model.store.get().error).toEqual({ key: 'common.recoveryHold', vars: { until } });
    expect(w.loads).toHaveLength(1);
    expect([w.gate.get().pending, w.router.history]).toEqual([false, ['/here']]);
  });

  it('nothing is sent again until the member presses, and then once, under the same key', async () => {
    const w = await form('card', 'CONSENT_REQUIRED');
    await w.model.confirm();
    w.gate.set({ pending: false });
    const reopened = setup({ pending: w.pending, partyId: () => SELF, refusals: w.refusals });
    await reopened.model.load();
    expect([reopened.loads, w.loads.length]).toEqual([[], 1]);
    await w.model.confirm();
    expect(w.loads.map((l) => l.key)).toEqual(['key-1', 'key-1']);
    expect(w.model.store.get().receipt).toMatchObject({ state: 'settled' });
  });

  it('a quote that ran out meanwhile is asked for again, and nothing is sent with the old one', async () => {
    let now = NOW;
    const w = await form('card', 'CONSENT_REQUIRED', { now: () => now });
    await w.model.setPurse('ILS');
    await w.model.confirm();
    now = new Date(NOW.getTime() + 31_000);
    await w.model.confirm();
    expect([w.loads.length, w.quotes.length]).toEqual([1, 2]);
    expect(w.model.store.get().notice).toEqual({ key: 'fund.quote.expired' });
  });

  it.each([
    ['CONSENT_REQUIRED', undefined, [consentAt(BACK)]],
    ['RECOVERY_HOLD', { key: 'common.recoveryHold', vars: { until } }, ['/here']],
  ] as const)('the check of an unfinished payment answered %s keeps the payment', async (code, error, history) => {
    const h = helper();
    const pending = createPendingLoadStore();
    pending.write(SELF, { partyId: SELF, key: 'earlier-key', body: { memberPartyId: SELF, amount: { minor: '10000', currency: 'USD' }, method: 'card', purseCurrency: 'USD' } });
    const s = setup({ refusals: h.refusals, pending, partyId: () => SELF, loads: [gatedBy(code)] });
    await s.model.load();
    expect(s.loads.map((l) => l.key)).toEqual(['earlier-key']);
    expect(s.model.store.get()).toMatchObject({ busy: false, held: { amount: { minor: 10000n, currency: 'USD' } } });
    expect([s.model.store.get().error, pending.read(SELF)?.key, h.router.history]).toEqual([error, 'earlier-key', history]);
  });

  it.each([
    ['CONSENT_REQUIRED', undefined, [consentAt(BACK)]],
    ['RECOVERY_HOLD', { key: 'common.recoveryHold', vars: { until } }, ['/here']],
  ] as const)('%s that arrives past the time bound has the same next step', async (code, error, history) => {
    vi.useFakeTimers();
    let answer!: () => void;
    const wait = new Promise<void>((r) => (answer = r));
    const w = await form('card', code, { onPost: () => wait });
    const sent = w.model.confirm();
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    await sent;
    expect(w.router.history).toEqual(['/here']);
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect([w.model.store.get().error, w.model.store.get().held, w.router.history]).toEqual([error, undefined, history]);
  });

  it('an answer that arrives after the screen closed moves nobody', async () => {
    let leave = () => {};
    const w = await form('card', 'CONSENT_REQUIRED', { onPost: () => leave() });
    leave = w.model.watch();
    await w.model.confirm();
    expect([w.gate.get(), w.router.history]).toEqual([{ pending: false }, ['/here']]);
  });

  it.each(['CONSENT_REQUIRED', 'RECOVERY_HOLD'] as const)('without the helper %s is answered in the screen\'s own words', async (code) => {
    const s = setup({ loads: [gatedBy(code)] });
    await s.model.load();
    s.model.setAmount('100');
    await s.model.confirm();
    expect(s.model.store.get()).toMatchObject({ busy: false, error: { key: 'common.error.generic' } });
  });
});

describe('the load is charged at the quote the member saw (T-2062, TST-WAL-006)', () => {
  const lost = () => new TypeError('Failed to fetch');
  const spent = () => refuse(409, 'QUOTE_EXPIRED', undefined, { quoteId: 'q1', quoteSpent: true });
  const done: Load = { id: 'l1', amount: AMOUNT, state: 'settled' };
  const PLAIN = { memberPartyId: SELF, amount: AMOUNT, method: 'card', purseCurrency: 'ILS' };
  const QUOTED = { ...PLAIN, quoteId: 'q1' };
  const named = (quoteId = 'q1', memberPartyId = SELF): FxQuote => ({ ...quoteFor('10000', '37000'), quoteId, memberPartyId });
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  function gate() {
    let open!: () => void;
    const shut = new Promise<void>((r) => (open = r));
    return { shut, open };
  }

  /** A screen over a shared record store, so a second call is a second screen or the app after a restart. */
  async function screen(pending: PendingLoadStore, opts: Parameters<typeof setup>[0] = {}) {
    const t = setup({ pending, partyId: () => SELF, ...opts });
    await t.model.load();
    return t;
  }
  /** $100 into the shekel purse by card, confirmed once. */
  async function pay(pending: PendingLoadStore, opts: Parameters<typeof setup>[0] = {}) {
    const t = await screen(pending, { quotes: [named()], ...opts });
    t.model.setAmount('100');
    await t.model.setPurse('ILS');
    await t.model.confirm();
    return t;
  }

  it('the quote names the member whose purse is loaded, also one the payer funds, and the load carries it', async () => {
    const t = setup({ members: [{ partyId: SELF, self: true }, { partyId: ANOTHER_MEMBER, self: false }], quotes: [named('q1', ANOTHER_MEMBER.toUpperCase())] });
    await t.model.load();
    t.model.setMember(ANOTHER_MEMBER);
    t.model.setAmount('100');
    await t.model.setPurse('ILS');
    expect(t.quotes).toEqual([{ from: AMOUNT, to: 'ILS', memberPartyId: ANOTHER_MEMBER }]);
    await t.model.confirm();
    expect(t.loads.map((l) => l.input)).toEqual([{ ...QUOTED, memberPartyId: ANOTHER_MEMBER }]);
  });

  it.each([
    ['an older server, which names no member', quoteFor('10000', '37000')],
    ['a quote that names someone else', named('q1', ANOTHER_MEMBER)],
  ])('%s: the load is sent without a quote', async (_name, quote) => {
    const t = await pay(createPendingLoadStore(), { quotes: [quote] });
    expect(t.loads.map((l) => l.input)).toStrictEqual([PLAIN]);
  });

  it('a load into the same currency carries no quote', async () => {
    const t = await screen(createPendingLoadStore(), { quotes: [named()] });
    t.model.setAmount('100');
    await t.model.setPurse('ILS');
    await t.model.setPurse('USD');
    await t.model.confirm();
    expect(t.loads.map((l) => l.input)).toStrictEqual([{ ...PLAIN, purseCurrency: 'USD' }]);
  });

  it('a refused quote lets the payment go, reads a new one and sends nothing until the member confirms again', async () => {
    const pending = createPendingLoadStore();
    const t = await pay(pending, { quotes: [named(), named('q2')], loads: [spent()] });
    expect(t.loads).toHaveLength(1);
    expect(t.model.store.get()).toMatchObject({ held: undefined, quote: { quoteId: 'q2' }, notice: { key: 'fund.quote.expired' } });
    expect(pending.read(SELF)).toBeUndefined();
    await t.model.confirm();
    expect(t.loads.map((l) => l.input.quoteId)).toEqual(['q1', 'q2']);
  });

  it('a lost answer, then a restart: the same request is repeated, let go on a spent quote, and the form is shown again with a new quote', async () => {
    const phone = new Map<string, string>();
    const secure = { WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6, getItem: (k: string) => phone.get(k) ?? null, setItem: (k: string, v: string) => void phone.set(k, v), deleteItemAsync: async (k: string) => void phone.delete(k) };
    const launch = () => {
      const store = createPendingLoadStore();
      store.bind(secure);
      return store;
    };
    const first = await pay(launch(), { loads: [lost()] });
    expect(first.model.store.get().held).toBeDefined();

    const pending = launch();
    const next = await screen(pending, { loads: [spent()], quotes: [named('q2')], keysFrom: 10 });
    expect(next.loads).toEqual([{ input: QUOTED, key: 'key-2' }]); // the repeat, and nothing else
    expect(pending.read(SELF)).toBeUndefined();
    expect(next.quotes).toEqual([{ from: AMOUNT, to: 'ILS', memberPartyId: SELF }]);
    expect(next.model.store.get()).toMatchObject({ held: undefined, receipt: undefined, amountText: '100', currency: 'USD', purse: 'ILS', memberPartyId: SELF, method: 'card', attemptKey: undefined, quote: { quoteId: 'q2' }, notice: { key: 'fund.quote.expired' } });
    await next.model.confirm();
    expect(next.loads.map((l) => l.input.quoteId)).toEqual(['q1', 'q2']);
    expect(next.loads[1]!.key).toBe('key-12');
  });

  it('a lost answer, then a check in the same run: let go on a spent quote, and the next confirm is under a new key', async () => {
    const pending = createPendingLoadStore();
    const t = await pay(pending, { quotes: [named(), named('q2')], loads: [lost(), spent()] });
    await t.model.confirm(); // the payment is held, so this checks it
    expect(t.model.store.get()).toMatchObject({ held: undefined, quote: { quoteId: 'q2' } });
    expect(t.loads).toHaveLength(2);
    await t.model.confirm();
    expect(t.loads.map((l) => [l.key, l.input.quoteId])).toEqual([['key-2', 'q1'], ['key-2', 'q1'], ['key-4', 'q2']]);
  });

  it.each([
    ['a conflict', refuse(409, 'IDEMPOTENCY_CONFLICT')],
    ['a conflict that carries the field', refuse(409, 'IDEMPOTENCY_CONFLICT', undefined, { quoteSpent: true })],
    ['an expired quote not said to be spent', refuse(409, 'QUOTE_EXPIRED')],
    ['a field that is not true', refuse(409, 'QUOTE_EXPIRED', undefined, { quoteSpent: 'true' })],
    ['an error with no problem body', new Problem('QUOTE_EXPIRED', 409)],
    ['a server error', refuse(500, 'INTERNAL')],
    ['a lost answer', lost()],
  ])('%s on the repeat keeps the payment, and every repeat is the same request', async (_name, answer) => {
    const pending = createPendingLoadStore();
    await pay(pending, { loads: [lost()] });
    const next = await screen(pending, { loads: [answer, done] });
    expect(pending.read(SELF)?.body).toEqual(QUOTED);
    expect(next.model.store.get().held).toBeDefined();
    expect(next.quotes).toEqual([]);
    await next.model.confirm();
    expect(next.loads).toEqual([{ input: QUOTED, key: 'key-2' }, { input: QUOTED, key: 'key-2' }]);
  });

  it('a payment sent without a quote is not let go by the field', async () => {
    const pending = createPendingLoadStore();
    await pay(pending, { quotes: [quoteFor('10000', '37000')], loads: [lost()] });
    await screen(pending, { loads: [spent()] });
    expect(pending.read(SELF)?.body).toStrictEqual(PLAIN);
  });

  it('a payment the server has already answered with a load is not let go by the field', async () => {
    const pending = createPendingLoadStore();
    const t = await pay(pending, { sheet: 'cancelled', loads: [{ id: 'l1', amount: AMOUNT, state: 'requires_action', clientSecret: 's' }, spent()] });
    await t.model.confirm();
    expect(t.loads).toHaveLength(2);
    expect(pending.read(SELF)).toMatchObject({ answered: true, body: QUOTED });
  });

  it('a late refusal of an older quote leaves the later payment recorded', async () => {
    const pending = createPendingLoadStore();
    const one = gate();
    const two = gate();
    let posts = 0;
    const a = await screen(pending, { quotes: [named(), named('q2')], loads: [spent(), lost()], onPost: () => (++posts === 1 ? one.shut : undefined) });
    a.model.setAmount('100');
    await a.model.setPurse('ILS');
    const paying = a.model.confirm();
    const b = setup({ pending, partyId: () => SELF, loads: [spent()], onPost: () => two.shut });
    const opening = b.model.load(); // takes up the payment of q1 and repeats it
    await flush();
    expect(b.loads.map((l) => l.input.quoteId)).toEqual(['q1']);
    one.open();
    await paying;
    await a.model.confirm(); // q2, whose answer is lost
    const later = pending.read(SELF);
    expect(later?.body.quoteId).toBe('q2');
    two.open();
    await opening;
    expect(pending.read(SELF)).toEqual(later);
    await b.model.confirm(); // takes up the later payment and sends nothing
    expect(b.loads).toHaveLength(1);
    expect(b.model.store.get().held).toBeDefined();
  });

  it('a refusal of a quote the record no longer holds leaves the record', async () => {
    const pending = createPendingLoadStore();
    await pay(pending, { loads: [lost()] });
    const other = { key: 'key-2', body: { ...QUOTED, method: 'card', purseCurrency: 'ILS', quoteId: 'q2' } } as const;
    const next = await screen(pending, { loads: [spent()], onPost: () => pending.write(SELF, { partyId: SELF, ...other }) });
    expect(next.loads.map((l) => l.input.quoteId)).toEqual(['q1']);
    expect(pending.read(SELF)).toMatchObject(other);
  });

  describe('one key, one quote', () => {
    // The provider refuses the request after the server has made the transfer under the key and claimed the quote for it: the same key
    // with another quote would answer IDEMPOTENCY_CONFLICT for good.
    const providerRefuses = () => refuse(422, 'VALIDATION_FAILED');
    async function refusedOnce(quotes: FxQuote[]) {
      const clock = { ms: NOW.getTime() };
      const t = await pay(createPendingLoadStore(), { quotes, loads: [providerRefuses()], now: () => new Date(clock.ms) });
      expect(t.model.store.get()).toMatchObject({ held: undefined, attemptKey: 'key-2' });
      return { ...t, clock };
    }

    it('a new quote after a refusal is sent under a new key', async () => {
      const t = await refusedOnce([named(), named('q2')]);
      t.clock.ms += 31_000;
      await t.model.confirm(); // the rate ran out: a new quote, nothing sent
      expect(t.loads).toHaveLength(1);
      await t.model.confirm();
      expect(t.loads.map((l) => [l.key, l.input.quoteId])).toEqual([['key-2', 'q1'], ['key-4', 'q2']]);
    });

    it('the same quote still held repeats the same request under the same key', async () => {
      const t = await refusedOnce([named()]);
      await t.model.confirm();
      expect(t.loads).toEqual([{ input: QUOTED, key: 'key-2' }, { input: QUOTED, key: 'key-2' }]);
    });

    it('with an older server, which is sent no quote, the key stays as before', async () => {
      const t = await refusedOnce([quoteFor('10000', '37000'), quoteFor('10000', '37500')]);
      t.clock.ms += 31_000;
      await t.model.confirm();
      await t.model.confirm();
      expect(t.loads).toEqual([{ input: PLAIN, key: 'key-2' }, { input: PLAIN, key: 'key-2' }]);
    });
  });

  it('a payment put back on the form asks for the payment page consent again', async () => {
    const pending = createPendingLoadStore();
    const hosted = { ach: true, quotes: [named()] };
    const b = await screen(pending, { ...hosted, loads: [spent()], quotes: [named(), named('q2')] });
    b.model.setMethod('hosted');
    b.model.setAmount('7');
    await b.model.setPurse('ILS');
    b.model.setConsent(true);
    const a = await screen(pending, { ...hosted, loads: [lost()] });
    a.model.setMethod('hosted');
    a.model.setAmount('100');
    await a.model.setPurse('ILS');
    a.model.setConsent(true);
    await a.model.confirm();
    await b.model.confirm(); // takes up the other screen's payment
    await b.model.confirm(); // checks it: its quote is spent
    expect(b.model.store.get()).toMatchObject({ held: undefined, amountText: '100', method: 'hosted', consent: false });
    await b.model.confirm();
    expect(b.loads).toHaveLength(1);
    expect(b.model.store.get().error).toEqual({ key: 'fund.hosted.consent.needed' });
  });

  it('a load that failed drops its quote, so the next one is priced anew', async () => {
    const t = await pay(createPendingLoadStore(), { loads: [{ ...done, state: 'failed' }] });
    expect(t.model.store.get()).toMatchObject({ quote: undefined, secondsLeft: 0, error: { key: 'fund.declined' } });
  });
});

describe('TST-WAL-002 taking over a payment left open (T-2207)', () => {
  const BOTH: FundMember[] = [{ partyId: SELF, self: true }, { partyId: OTHER, self: false }];
  const left = (memberPartyId: string, method: 'card' | 'hosted'): PendingLoad => ({ partyId: SELF, key: 'key-left', body: { memberPartyId, amount: AMOUNT, method, purseCurrency: 'USD' } });

  /** A screen with `method` chosen for `from`, which then finds a payment recorded elsewhere. */
  async function takeOver(sheet: boolean, from: string, method: 'ach' | 'hosted', record: PendingLoad) {
    const pending = createPendingLoadStore();
    const t = setup({ ach: true, members: BOTH, pending, partyId: () => SELF, ...(sheet ? {} : { sheet: 'none' as const }) });
    await t.model.load();
    t.model.setMember(from);
    t.model.setMethod(method);
    expect(t.model.store.get().method).toBe(method);
    const seen: AddMoneyState[] = [];
    t.model.store.subscribe(() => void seen.push(t.model.store.get()));
    pending.write(SELF, record);
    await t.model.confirm();
    expect(t.loads).toEqual([]);
    // No state on the way holds a way to pay that its person is not offered.
    for (const s of seen) if (s.method) expect(offeredMethods(s)).toContain(s.method);
    return t.model.store.get();
  }

  it('for a person not offered the chosen method, the first offered takes its place', async () => {
    expect(await takeOver(true, SELF, 'hosted', left(OTHER, 'card'))).toMatchObject({ memberPartyId: OTHER, method: 'card', attemptKey: 'key-left' });
  });

  it('for a person offered no method, none is chosen', async () => {
    const s = await takeOver(false, SELF, 'hosted', left(OTHER, 'card'));
    expect([s.memberPartyId, s.method]).toEqual([OTHER, undefined]);
  });

  it('a chosen method that the person is offered stays, whatever the payment used', async () => {
    expect(await takeOver(true, OTHER, 'ach', left(SELF, 'card'))).toMatchObject({ memberPartyId: SELF, method: 'ach' });
  });
});
