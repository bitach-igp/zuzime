// T-0524 P07 add money (screen rows of TST-WAL-002 card and wallet loads, TST-WAL-003 ACH hold,
// TST-WAL-006 the other purse at the club rate). Money is compared as bigint.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import type { FundApi, FundMember, FxQuote, Load } from '../../src/api.ts';
import { COPY } from '../../src/i18n.ts';
import { recordingOpener, type Opener } from '../../src/linking.ts';
import { createAddMoneyModel, HOSTED_DETAILS, METHODS, methodsFor, type PaymentSheet, parseAmount } from './add-money.model.ts';

const NOW = new Date('2026-11-01T09:00:00Z');
const SELF = '0190a0a0-0000-7000-8000-000000000001';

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

function setup(opts: { ach?: boolean; members?: FundMember[]; opener?: Opener & { opened: string[] }; loads?: (Load | Error)[]; quotes?: (FxQuote | Error)[]; sheet?: 'completed' | 'cancelled' | 'none'; now?: () => Date } = {}) {
  const loads: { input: Parameters<FundApi['createLoad']>[0]; key: string }[] = [];
  const quotes: unknown[] = [];
  const sheets: string[] = [];
  const opener = opts.opener ?? recordingOpener();
  const queue = [...(opts.loads ?? [])];
  const quoteQueue = [...(opts.quotes ?? [])];
  let n = 0;
  const fund: FundApi = {
    members: async () => opts.members ?? [{ partyId: SELF, self: true }],
    async createLoad(input, key) {
      loads.push({ input, key });
      await Promise.resolve();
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
    fx: {
      async quote(input) {
        quotes.push(input);
        const next = quoteQueue.shift() ?? quoteFor(input.from.minor, '37000');
        if (next instanceof Error) throw next;
        return next;
      },
    },
    capabilities: async () => ({ features: { 'funding.ach': opts.ach ?? false } }),
    ...(opts.sheet === 'none' ? {} : { paymentSheet }),
    opener,
    newKey: () => `key-${++n}`,
    now: opts.now ?? (() => NOW),
  });
  return { model, loads, quotes, sheets, opener };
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
    expect(quotes).toEqual([{ from: { minor: '10000', currency: 'USD' }, to: 'ILS' }]);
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
    expect(model.store.get()).toMatchObject({ quote: undefined, notice: { key: 'fund.quote.expired' } });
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
    expect(model.store.get().pending).toEqual({ url: PAGE });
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

  it('A9 the copy says payment page, seventeen keys, no top-up or wallet', () => {
    const keys = Object.keys(COPY.en).filter((k) => k.startsWith('fund.hosted.') || k === 'fund.method.hosted');
    expect(keys).toHaveLength(17);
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
    expect(chk.model.store.get()).toMatchObject({ error: { key: 'fund.hosted.enrolment' }, pending: { url: PAGE }, attemptKey: 'key-1' });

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
    }
    const card = setup({ loads: [refuse(422, 'VALIDATION_FAILED', ENROL, { enrolmentRequired: true })] });
    await card.model.load();
    card.model.setAmount('100');
    await card.model.confirm();
    expect(card.model.store.get().error).toEqual({ key: 'fund.amount.invalid' });
  });

  it('E2 the enrolment copy, English and Hebrew', () => {
    expect(COPY.en['fund.hosted.enrolment']).toBe('You are enrolled at more than one institution, so we cannot tell which one this payment is for. Contact support and we will help.');
    expect(COPY.he['fund.hosted.enrolment']).toBe('אתם רשומים ביותר ממוסד אחד, ולכן אנחנו לא יודעים לאיזה מוסד מיועד התשלום. פנו לתמיכה ונעזור.');
    expect(COPY.en['fund.hosted.enrolment']).not.toMatch(/top[- ]?up|wallet|soon|choose/i);
  });

  it('E3 the server still sends the flag on a VALIDATION_FAILED throw', () => {
    const src = readFileSync(new URL('../../../api/src/wallet/load-payer.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/DomainError\('VALIDATION_FAILED',[^)]*\{ enrolmentRequired: true \}\)/);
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
    expect(t.model.store.get().pending).toEqual({ url: PAGE });
    expect(t.model.store.get()).toMatchObject({ error: { key: 'fund.hosted.pageUnavailable' }, attemptKey: 'key-1' });
    expect(t.opener.opened).toEqual([PAGE]);
  });

  it('A11 the matched strings are pinned against the server source', () => {
    const src = ['loads.ts', 'load-pricing.ts', 'load-accounts.ts'].map((f) => readFileSync(new URL(`../../../api/src/wallet/${f}`, import.meta.url), 'utf8')).join('\n');
    for (const d of [HOSTED_DETAILS.address, ...HOSTED_DETAILS.off, HOSTED_DETAILS.accountPrefix, HOSTED_DETAILS.pageUnusable]) expect(src).toContain(d);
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
