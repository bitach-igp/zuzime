// Pay view model (T-0508): over-limit copy with the server's remaining amount, insufficient funds with
// the available balance, step-up required keeping the same key, the idempotency key fixed per confirm
// sheet, the hold banner with cancel, split maths, the request inbox's pay or decline, and camera or
// contacts denied. T-1921: a pick fills the field and Continue looks it up. Request notes are data: shown as written, never parsed. T-0516: the purses offered
// with their balances and the default; the server's preview of a converted send; both amounts once sent;
// rates unavailable reads as such. T-0530 (TST-PAY-001 recipient rows): a typed phone resolves to the member
// before M14; a picked contact's number is looked up the same way, on Continue; the confirm sheet names "Bob E." or "a Zuz member"
// and never renders a uuid; a recipient who cannot receive, or is gone, says so on the sheet.
import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { isUuidShape, money, uuidv7 } from '@zuz/domain';
import { ApiError, createClient, type ApiProblem } from '@zuz/sdk';
import type { Account, LastRecipientAnswer, MoneyWire, PaidPaymentRequest, PayApi, PaymentRequest, Split, Transfer, TransferPreview } from '../../src/api.ts';
import { createConsentGate } from '../../src/consent.ts';
import { COPY } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createOpenSends } from '../../src/open-send.ts';
import { NoPasskey, PasskeyCancelled } from '../../src/passkeys.ts';
import { createPerDiemSends } from '../../src/per-diem-send.ts';
import { memorySession } from '../../src/session.ts';
import { createSpentFlows, type SpentFlows } from '../../src/spent-flows.ts';
import { createUnansweredAsks, unansweredAsks, type UnansweredAsks } from '../../src/unanswered-asks.ts';
import { askedByLine, askLine, available, buildQr, convertedTo, createPayModel, CONTEXT_CATEGORIES, createWhoHandoff, defaultPurse, diemLines, formatMoney, inboxView, parseAmount, parseQr, partyIdOf, problemFor, purseOptions, recipientLabel, seedFromAddress, splitPreview, whoStepsOf, QUALIFICATION_BASES, WHO_NAME_MAX, WHO_STEPS, type PayDeps } from './pay.model.ts';

const ME = '11111111-1111-7111-8111-111111111111';
const BOB = '22222222-2222-7222-8222-222222222222';
const CAL = '33333333-3333-7333-8333-333333333333';
const ORG_A = '44444444-4444-7444-8444-444444444444';
const ORG_B = '55555555-5555-7555-8555-555555555555';
const NOW = new Date('2026-11-10T09:00:00Z');
const problem = (code: string, status: number, extra: Record<string, unknown> = {}) => Object.assign(new Error(code), { code, status, ...extra });
// T-1419: a refusal as the SDK throws it, the extras as extension members of the problem.
const refusal = (code: ApiProblem['code'], status: number, extra: Record<string, unknown> = {}) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra });
// T-1423: a refusal thrown by the SDK itself (the server's exact problem shape), caught from POST /transfers.
async function sdkRefusal(status: number, body: Record<string, unknown>): Promise<ApiError> {
  const fetch = (async () => new Response(JSON.stringify({ type: 'about:blank', title: String(body['code']), status, detail: 'd', traceId: 't', ...body }), { status, headers: { 'content-type': 'application/problem+json' } })) as unknown as typeof globalThis.fetch;
  const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su', newIdempotencyKey: () => 'key-12345678' });
  const e = await client.post('/transfers', { body: { toPartyId: BOB, amount: { minor: '5000', currency: 'ILS' } } as never, idempotencyKey: 'key-12345678' }).then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(ApiError);
  return e as ApiError;
}
const ils = (minor: string) => ({ minor, currency: 'ILS' as const });
const usd = (minor: string) => ({ minor, currency: 'USD' as const });
const purse = (currency: 'ILS' | 'USD', minor: string): Account => ({ id: `acc-${currency}`, currency, settled: { minor, currency }, holds: { minor: '0', currency }, available: { minor, currency } });

function fakePay(
  opts: {
    available?: string;
    accounts?: Account[];
    fail?: (input: { toPartyId: string; amount: { minor: string } }) => unknown;
    hold?: boolean;
    requests?: PaymentRequest[];
    /** What the recipient receives: the preview answers it, and a send carries it. */
    received?: MoneyWire;
    previewFails?: unknown;
    /** T-1186: what GET /p2p/organizations answers (default: one), or the failure it throws. */
    orgs?: readonly { id: string; name: string }[];
    orgsFail?: unknown;
    /** T-1283: answer a failed transfer (a 201 with state failed), with this failure code. */
    failed?: { failureCode?: string };
    /** T-1392: what GET /p2p/recipients/{partyId}/last-context answers (`{}` by default), or a function that answers it, or `fail` to throw. */
    last?: { context?: Record<string, unknown> } | ((partyId: string) => Promise<{ context?: Record<string, unknown> }>);
    lastFail?: unknown;
  } = {},
) {
  const orgCalls: number[] = [];
  const lastCalls: string[] = [];
  let orgsFail = opts.orgsFail;
  const previews: { toPartyId: string; amount: MoneyWire }[] = [];
  const sends: { key: string; toPartyId: string; amount: string; note?: string }[] = [];
  const cancels: string[] = [];
  const created: string[] = [];
  const paid: string[] = [];
  const declined: string[] = [];
  const withdrawn: string[] = [];
  const requests: PaymentRequest[] = opts.requests ?? [];
  let fail = opts.fail;
  const lookups: unknown[] = [];
  /** Who the API knows: Bob by his phone and id, named; Cal unnamed and not yet verified; anyone else is 404. */
  const directory = [
    { phone: '+972500000002', partyId: BOB, displayName: 'Bob E.', canReceive: true },
    { phone: '+972500000003', partyId: CAL, canReceive: false },
  ];
  const api: PayApi = {
    async lastRecipientContext(partyId) {
      lastCalls.push(partyId);
      if (opts.lastFail) throw opts.lastFail;
      const a = typeof opts.last === 'function' ? await opts.last(partyId) : (opts.last ?? {});
      return { partyId, ...a } as LastRecipientAnswer;
    },
    async organizations() {
      orgCalls.push(1);
      if (orgsFail) throw orgsFail;
      return { items: opts.orgs ?? [{ id: ORG_A, name: 'Org A' }] };
    },
    async resolveRecipient(input) {
      lookups.push(input);
      const hit = directory.find((d) => ('phone' in input ? d.phone === input.phone : d.partyId === input.memberId));
      if (!hit) throw problem('NOT_FOUND', 404);
      const { phone: _phone, ...r } = hit;
      return r;
    },
    async listAccounts() {
      const items: Account[] = opts.accounts ?? [{ id: 'acc-ils', currency: 'ILS', settled: ils(opts.available ?? '20000'), holds: ils('0'), available: ils(opts.available ?? '20000') }];
      return { items };
    },
    async preview(input) {
      previews.push(input);
      if (opts.previewFails) throw opts.previewFails;
      const p: TransferPreview = { amount: input.amount, received: opts.received ?? input.amount, ...(opts.received ? { rate: '3.700000', rateVersion: 1 } : {}) };
      return p;
    },
    async send(input, key) {
      const e = fail?.(input);
      if (e) throw e;
      sends.push({ key, toPartyId: input.toPartyId, amount: input.amount.minor, ...(input.note ? { note: input.note } : {}) });
      const t: Transfer = {
        id: `t-${sends.length}`,
        state: opts.failed ? 'failed' : opts.hold ? 'pending_hold' : 'settled',
        amount: input.amount,
        ...(opts.failed?.failureCode ? { failureCode: opts.failed.failureCode } : {}),
        ...(opts.hold ? { holdReleasesAt: new Date(NOW.getTime() + 2 * 3_600_000).toISOString() } : {}),
        ...(opts.received ? { received: opts.received, rateVersion: 1 } : {}),
      };
      return t;
    },
    async cancelTransfer(id) {
      cancels.push(id);
      return { id, state: 'cancelled', amount: ils('60000') };
    },
    async listRequests() {
      return { items: requests };
    },
    async createRequest(input, key) {
      created.push(key);
      const r: PaymentRequest = { id: `r-${created.length}`, requesterPartyId: ME, payerPartyId: input.payerPartyId, amount: input.amount, ...(input.note ? { note: input.note } : {}), status: 'open', createdAt: NOW.toISOString(), expiresAt: new Date(NOW.getTime() + 14 * 86_400_000).toISOString() };
      requests.push(r);
      return r;
    },
    async createSplit(input, key) {
      created.push(key);
      const share = (BigInt(input.total.minor) / BigInt(input.participants.length + 1)).toString();
      const s: Split = { id: 'split-1', total: input.total, share: { minor: share, currency: input.total.currency }, requests: input.participants.map((p, i) => ({ id: `s-${i}`, requesterPartyId: ME, payerPartyId: p, amount: { minor: share, currency: input.total.currency }, splitId: 'split-1', status: 'open', createdAt: NOW.toISOString(), expiresAt: NOW.toISOString() })) };
      return s;
    },
    async payRequest(id, key) {
      const e = fail?.({ toPartyId: '', amount: { minor: '0' } });
      if (e) throw e;
      paid.push(`${id}:${key}`);
      const i = requests.findIndex((x) => x.id === id);
      const r: PaymentRequest = { ...requests[i]!, status: 'paid', transferId: 'tp-1' };
      requests.splice(i, 1, r);
      const out: PaidPaymentRequest = { ...r, transfer: { id: 'tp-1', state: 'settled', amount: r.amount } };
      return out;
    },
    async declineRequest(id, key) {
      declined.push(`${id}:${key}`);
      const i = requests.findIndex((x) => x.id === id);
      const r: PaymentRequest = { ...requests[i]!, status: 'declined' };
      requests.splice(i, 1, r);
      return r;
    },
    async cancelRequest(id, key) {
      withdrawn.push(`${id}:${key}`);
      const i = requests.findIndex((x) => x.id === id);
      const r: PaymentRequest = { ...requests[i]!, status: 'cancelled' };
      requests.splice(i, 1, r);
      return r;
    },
  };
  return { api, sends, previews, cancels, created, paid, declined, withdrawn, requests, lookups, orgCalls, lastCalls, setOrgsFail: (e: unknown) => void (orgsFail = e), setFail: (f: typeof fail) => void (fail = f) };
}

function model(api: PayApi, over: Partial<PayDeps> = {}, initial: Parameters<typeof createPayModel>[1] = {}) {
  let n = 0;
  const router = memoryRouter('/pay');
  const m = createPayModel({ pay: api, router, newKey: () => `key-${++n}`, now: () => NOW, me: ME, ...over }, initial);
  return { m, router };
}

describe('pure helpers', () => {
  it('reads the member id from the access token without trusting anything else in it', () => {
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    expect(partyIdOf(`${b64({ alg: 'EdDSA' })}.${b64({ sub: ME, roles: ['admin'] })}.sig`)).toBe(ME);
    expect(partyIdOf(`${b64({ alg: 'EdDSA' })}.${b64({ sub: 'nope' })}.sig`)).toBeUndefined();
    expect(partyIdOf('garbage')).toBeUndefined();
    expect(partyIdOf(undefined)).toBeUndefined();
  });

  it('parses amounts, codes and splits', () => {
    expect(parseAmount('50', 'ILS')).toEqual({ amount: money(5_000n, 'ILS') });
    expect(parseAmount('49.9', 'USD')).toEqual({ amount: money(4_990n, 'USD') });
    expect(parseAmount('1,200.05', 'ILS')).toEqual({ amount: money(120_005n, 'ILS') });
    expect(parseAmount('₪ 12', 'ILS')).toEqual({ amount: money(1_200n, 'ILS') });
    expect(parseAmount('0', 'ILS')).toEqual({ problem: 'pay.amount.zero' });
    expect(parseAmount('abc', 'ILS')).toEqual({ problem: 'pay.amount.invalid' });
    expect(parseAmount('1.234', 'ILS')).toEqual({ problem: 'pay.amount.invalid' });
    expect(parseQr(buildQr(ME))).toEqual({ to: ME });
    expect(parseQr(buildQr(ME, money(5_000n, 'ILS')))).toEqual({ to: ME, amount: money(5_000n, 'ILS') });
    expect(parseQr('https://evil.example/?to=' + ME)).toBeUndefined();
    expect(parseQr('zuz://pay?to=not-a-uuid')).toBeUndefined();
    expect(parseQr(`zuz://pay?to=${ME}&amount=-5&currency=ILS`)).toBeUndefined();
    expect(parseQr(`zuz://pay?to=${ME}&amount=500&currency=EUR`)).toBeUndefined();
    expect(splitPreview(money(20_000n, 'ILS'), 3)).toEqual({ share: money(5_000n, 'ILS'), yours: money(5_000n, 'ILS') });
    expect(splitPreview(money(10_000n, 'ILS'), 2)).toEqual({ share: money(3_333n, 'ILS'), yours: money(3_334n, 'ILS') });
    expect(splitPreview(money(2n, 'ILS'), 2)).toBeUndefined();
    expect(splitPreview(money(100n, 'ILS'), 0)).toBeUndefined();
    expect(available([{ id: 'a', currency: 'USD', settled: { minor: '1', currency: 'USD' }, holds: { minor: '0', currency: 'USD' }, available: { minor: '700', currency: 'USD' } }], 'USD')).toEqual(money(700n, 'USD'));
    expect(available([], 'ILS')).toEqual(money(0n, 'ILS'));
  });

  it('P1-P3, P5: the SDK-built refusals read as copy with the server\'s amount, or without one', async () => {
    const r = sdkRefusal;
    expect(problemFor(await r(422, { code: 'LIMIT_EXCEEDED', remaining: '100000', currency: 'ILS', limitedBy: 'risk' }), 'en')).toEqual({ key: 'pay.amount.overLimit', vars: { remaining: '₪1,000.00' } });
    expect(problemFor(await r(422, { code: 'LIMIT_EXCEEDED', remaining: '2500', currency: 'ILS', limitedBy: 'entitlement' }), 'he')).toEqual({ key: 'pay.amount.overLimitPlan', vars: { remaining: '25.00\u00a0₪' } });
    expect(problemFor(await r(422, { code: 'INSUFFICIENT_FUNDS', available: '900', currency: 'ILS' }), 'en')).toEqual({ key: 'pay.amount.insufficient', vars: { available: '₪9.00' } });
    expect(problemFor(await r(422, { code: 'INSUFFICIENT_FUNDS', available: '1234', currency: 'USD' }), 'en')).toEqual({ key: 'pay.amount.insufficient', vars: { available: '$12.34' } });
    // P2
    expect(problemFor(await r(422, { code: 'LIMIT_EXCEEDED', remaining: '0', currency: 'ILS', limitedBy: 'risk' }), 'en')).toEqual({ key: 'pay.amount.overLimit', vars: { remaining: '₪0.00' } });
    // P3
    expect(problemFor(await r(422, { code: 'LIMIT_EXCEEDED' }), 'en')).toEqual({ key: 'pay.amount.overLimitNoAmount' });
    expect(problemFor(await r(422, { code: 'LIMIT_EXCEEDED', limitedBy: 'entitlement' }), 'en')).toEqual({ key: 'pay.amount.overLimitPlanNoAmount' });
    expect(problemFor(await r(422, { code: 'LIMIT_EXCEEDED', remaining: '2500', key: 'p2p.monthly' }), 'en')).toEqual({ key: 'pay.amount.overLimitNoAmount' });
    expect(problemFor(await r(422, { code: 'LIMIT_EXCEEDED', remaining: 'abc', currency: 'ILS' }), 'en')).toEqual({ key: 'pay.amount.overLimitNoAmount' });
    expect(problemFor(await r(422, { code: 'INSUFFICIENT_FUNDS' }), 'en')).toEqual({ key: 'pay.amount.insufficientNoAmount' });
    // P5: top-level extras on a plain error are not what the SDK throws
    expect(problemFor(problem('LIMIT_EXCEEDED', 422, { remaining: '100000', currency: 'ILS', limitedBy: 'risk' }), 'en')).toEqual({ key: 'pay.amount.overLimitNoAmount' });
  });

  it('turns server refusals into copy with the server\'s numbers', () => {
    expect(problemFor(problem('STEP_UP_REQUIRED', 401), 'en')).toBe('stepUp');
    expect(problemFor(problem('NOT_FOUND', 404), 'en')).toEqual({ key: 'pay.confirm.recipientGone' });
    expect(problemFor(problem('FORBIDDEN', 403), 'en')).toEqual({ key: 'pay.confirm.unverified' });
    expect(problemFor(problem('IDEMPOTENCY_CONFLICT', 409), 'en')).toEqual({ key: 'pay.inbox.gone' });
    expect(problemFor(problem('FEATURE_OFF', 404), 'en')).toEqual({ key: 'common.error.unavailable' });
    expect(problemFor(problem('PROVIDER_UNAVAILABLE', 503), 'en')).toEqual({ key: 'pay.error.ratesUnavailable' });
    expect(problemFor(new Error('boom'), 'en')).toEqual({ key: 'common.error.generic' });
  });

  it('sorts the inbox into owed, asked and history', () => {
    const r = (id: string, payer: string, requester: string, status: PaymentRequest['status'], createdAt: string): PaymentRequest => ({ id, payerPartyId: payer, requesterPartyId: requester, amount: ils('100'), status, createdAt, expiresAt: createdAt });
    const v = inboxView([r('a', ME, BOB, 'open', '2026-11-01T00:00:00Z'), r('b', ME, CAL, 'open', '2026-11-02T00:00:00Z'), r('c', BOB, ME, 'open', '2026-11-03T00:00:00Z'), r('d', ME, BOB, 'paid', '2026-11-04T00:00:00Z'), r('e', BOB, ME, 'expired', '2026-10-01T00:00:00Z')], ME);
    expect(v.owed.map((x) => x.id)).toEqual(['b', 'a']);
    expect(v.asked.map((x) => x.id)).toEqual(['c']);
    expect(v.history.map((x) => x.id)).toEqual(['d', 'e']);
  });
});

describe('the send flow (M13 → M15)', () => {
  it('validates the recipient and the amount against the balance before moving on, with the flow in the URL', async () => {
    const { api } = fakePay({ available: '5000' });
    const { m, router } = model(api);
    await m.load();
    await m.goAmount();
    expect(m.store.get().error).toEqual({ key: 'pay.recipient.invalid' });
    m.setRecipient(ME);
    await m.goAmount();
    expect(m.store.get().error).toEqual({ key: 'pay.recipient.self' });
    m.setRecipient(BOB);
    await m.goAmount();
    expect(router.current()).toBe(`/pay/amount?to=${BOB}&amount=&currency=ILS`);
    m.setAmount('60');
    m.goConfirm();
    expect(m.store.get().error).toEqual({ key: 'pay.amount.insufficient', vars: { available: '₪50.00' } });
    expect(router.current()).toBe(`/pay/amount?to=${BOB}&amount=&currency=ILS`);
    m.setAmount('49.90');
    m.setNote('קפה ☕');
    m.goConfirm();
    expect(router.current()).toBe(`/pay/confirm?to=${BOB}&amount=49.90&currency=ILS&note=${encodeURIComponent('קפה ☕')}`);
  });

  it('the confirm sheet mints one key and keeps it through a step-up and a retry: one transfer', async () => {
    const { api, sends, setFail } = fakePay();
    const { m } = model(api, {}, { recipient: BOB, amountText: '50', note: 'lunch' });
    await m.load();
    const key = m.openConfirm();
    expect(key).toBe('key-1');
    expect(m.openConfirm()).toBe('key-1');
    setFail(() => problem('STEP_UP_REQUIRED', 401));
    await m.send();
    expect(m.store.get()).toMatchObject({ needsStepUp: true, busy: false, confirmKey: 'key-1' });
    expect(sends).toEqual([]);
    m.stepUpDone();
    setFail(undefined);
    await m.send();
    expect(sends).toEqual([{ key: 'key-1', toPartyId: BOB, amount: '5000', note: 'lunch' }]);
    expect(m.store.get()).toMatchObject({ busy: false, needsStepUp: false, confirmKey: undefined, notice: { key: 'pay.confirm.sent' }, result: { state: 'settled' } });
    // A new sheet is a new key.
    expect(m.openConfirm()).toBe('key-2');
    m.closeConfirm();
    expect(m.store.get().confirmKey).toBeUndefined();
  });

  it('over the limit shows the remaining amount the server sent; insufficient funds shows the available; the key survives', async () => {
    const { api, sends, setFail } = fakePay({ available: '500000' });
    const { m } = model(api, { locale: 'en' }, { recipient: BOB, amountText: '1200' });
    await m.load();
    const limit = await sdkRefusal(422, { code: 'LIMIT_EXCEEDED', remaining: '100000', currency: 'ILS', limitedBy: 'risk' });
    setFail(() => limit);
    await m.send();
    expect(m.store.get().error).toEqual({ key: 'pay.amount.overLimit', vars: { remaining: '₪1,000.00' } });
    expect(m.store.get().confirmKey).toBe('key-1');
    const plan = await sdkRefusal(422, { code: 'LIMIT_EXCEEDED', remaining: '2500', currency: 'ILS', limitedBy: 'entitlement' });
    setFail(() => plan);
    await m.send();
    expect(m.store.get().error).toEqual({ key: 'pay.amount.overLimitPlan', vars: { remaining: '₪25.00' } });
    expect(m.store.get().confirmKey).toBe('key-1');
    const funds = await sdkRefusal(422, { code: 'INSUFFICIENT_FUNDS', available: '900', currency: 'ILS' });
    setFail(() => funds);
    await m.send();
    expect(m.store.get().error).toEqual({ key: 'pay.amount.insufficient', vars: { available: '₪9.00' } });
    expect(sends).toEqual([]);
  });

  it('a held send shows the hold banner with cancel; cancelling returns the money and the notice says so', async () => {
    const { api, sends, cancels } = fakePay({ available: '100000', hold: true });
    const { m } = model(api, {}, { recipient: BOB, amountText: '600' });
    await m.load();
    await m.send();
    const s = m.store.get();
    expect(sends).toHaveLength(1);
    expect(s.result).toMatchObject({ state: 'pending_hold', holdReleasesAt: '2026-11-10T11:00:00.000Z' });
    expect(s.notice).toBeUndefined();
    await m.cancelHold();
    expect(cancels).toEqual(['t-1']);
    expect(m.store.get()).toMatchObject({ result: { state: 'cancelled' }, notice: { key: 'pay.hold.cancelled' } });
    await m.cancelHold(); // nothing to cancel any more
    expect(cancels).toEqual(['t-1']);
  });
});

describe('currencies (T-0516, REQ-PAY-006)', () => {
  it('M14 offers the purses the member holds with what is available in each, and opens on one with enough', async () => {
    const both = [purse('ILS', '0'), purse('USD', '20000')];
    expect(purseOptions(both)).toEqual([
      { currency: 'ILS', available: money(0n, 'ILS') },
      { currency: 'USD', available: money(20_000n, 'USD') },
    ]);
    expect(purseOptions([purse('USD', '100')]).map((p) => p.currency)).toEqual(['USD']);
    expect(defaultPurse(both, 'ILS')).toBe('USD');
    expect(defaultPurse([purse('ILS', '5000'), purse('USD', '20000')], 'ILS')).toBe('ILS');
    expect(defaultPurse([purse('ILS', '5000'), purse('USD', '20000')], 'ILS', 6_000n)).toBe('USD');
    expect(defaultPurse([purse('ILS', '0'), purse('USD', '0')], 'ILS')).toBe('ILS');

    // The empty shekel purse is passed over; a typed ₪/$ 300 opens on the purse that covers it.
    const { m } = model(fakePay({ accounts: both }).api);
    await m.load();
    expect(m.store.get().currency).toBe('USD');
    const typed = model(fakePay({ accounts: [purse('ILS', '20000'), purse('USD', '50000')] }).api, {}, { amountText: '300' });
    await typed.m.load();
    expect(typed.m.store.get().currency).toBe('USD');
    // A currency from the link or a code, or the member's tap, is kept.
    const pinned = model(fakePay({ accounts: both }).api, {}, { currency: 'ILS' });
    await pinned.m.load();
    expect(pinned.m.store.get().currency).toBe('ILS');
    m.setCurrency('ILS');
    await m.load();
    expect(m.store.get().currency).toBe('ILS');
  });

  it('M15 shows what the recipient receives and the rate from the server\'s preview; the sent sheet shows both amounts', async () => {
    const { api, previews, sends } = fakePay({ accounts: [purse('USD', '20000')], received: ils('36722') });
    const { m } = model(api, {}, { recipient: BOB, amountText: '100', currency: 'USD' });
    await m.load();
    m.openConfirm();
    await m.previewSend();
    expect(previews).toEqual([{ toPartyId: BOB, amount: usd('10000') }]);
    expect(m.store.get()).toMatchObject({ previewing: false, preview: { amount: usd('10000'), received: ils('36722'), rate: '3.700000' } });
    expect(convertedTo(m.store.get().preview)).toEqual(ils('36722'));
    expect(sends).toEqual([]);

    await m.send();
    const s = m.store.get();
    expect(convertedTo(s.result)).toEqual(ils('36722'));
    expect(s.notice).toEqual({ key: 'pay.confirm.sentConverted', vars: { amount: '$100.00', received: '₪367.22' } });
    m.closeConfirm();
    expect(m.store.get().preview).toBeUndefined();
  });

  it('a same-currency preview converts nothing; a send keeps the plain notice', async () => {
    const { m } = model(fakePay().api, {}, { recipient: BOB, amountText: '50' });
    await m.load();
    await m.previewSend();
    expect(m.store.get().preview).toEqual({ amount: ils('5000'), received: ils('5000') });
    expect(convertedTo(m.store.get().preview)).toBeUndefined();
    await m.send();
    expect(m.store.get().notice).toEqual({ key: 'pay.confirm.sent' });
  });

  it('rates unavailable reads as such, on the preview and on the send', async () => {
    const down = problem('PROVIDER_UNAVAILABLE', 503);
    const { api, setFail } = fakePay({ accounts: [purse('USD', '20000')], previewFails: down });
    const { m } = model(api, {}, { recipient: BOB, amountText: '100', currency: 'USD' });
    await m.load();
    await m.previewSend();
    expect(m.store.get()).toMatchObject({ previewing: false, preview: undefined, error: { key: 'pay.error.ratesUnavailable' } });
    setFail(() => down);
    await m.send();
    expect(m.store.get()).toMatchObject({ busy: false, error: { key: 'pay.error.ratesUnavailable' } });
  });
});

describe('recipient from a contact or a code (M13, M19)', () => {
  it('contacts denied and absent; a scan denied, unavailable, bad, self, and good with an amount', async () => {
    const { api } = fakePay();
    const denied = model(api, { contacts: { pickOne: async () => ({ status: 'denied' }) } });
    await denied.m.pickContact();
    expect(denied.m.store.get().error).toEqual({ key: 'pay.recipient.contactsDenied' });
    const none = model(api);
    await none.m.pickContact();
    expect(none.m.store.get().error).toEqual({ key: 'pay.recipient.contactsUnavailable' });

    const camDenied = model(api, { camera: { scanOnce: async () => ({ status: 'denied' }) } });
    await camDenied.m.scan();
    expect(camDenied.m.store.get().error).toEqual({ key: 'pay.recipient.cameraDenied' });
    const noCam = model(api);
    await noCam.m.scan();
    expect(noCam.m.store.get().error).toEqual({ key: 'pay.recipient.cameraUnavailable' });
    const bad = model(api, { camera: { scanOnce: async () => ({ status: 'granted', payload: 'https://phish.example/pay?to=' + BOB }) } });
    await bad.m.scan();
    expect(bad.m.store.get().error).toEqual({ key: 'pay.recipient.badCode' });
    const self = model(api, { camera: { scanOnce: async () => ({ status: 'granted', payload: buildQr(ME) }) } });
    await self.m.scan();
    expect(self.m.store.get().error).toEqual({ key: 'pay.recipient.self' });
    const good = model(api, { camera: { scanOnce: async () => ({ status: 'granted', payload: buildQr(BOB, money(4_990n, 'ILS')) }) } });
    await good.m.scan();
    expect(good.m.store.get()).toMatchObject({ recipient: BOB, amountText: '49.90', currency: 'ILS' });
    expect(good.router.current()).toBe(`/pay/amount?to=${BOB}&amount=49.90&currency=ILS`);
    // My own code, with and without an amount.
    good.m.setQrAmount('12');
    expect(good.m.qrPayload()).toBe(buildQr(ME, money(1_200n, 'ILS')));
    good.m.setQrAmount('');
    expect(good.m.qrPayload()).toBe(buildQr(ME));
  });
});

describe('what the device offers and what the flags allow (T-1753, T-1921)', () => {
  const camera = { scanOnce: async () => ({ status: 'cancelled' as const }) };
  const contacts = { pickOne: async () => ({ status: 'cancelled' as const }) };
  const flags = (scan: boolean, pick: boolean) => async () => ({ features: { 'p2p.scanCode': scan, 'p2p.contactPick': pick } });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('camera offered: %s, its flag on: %s', async (offered, on) => {
    const { m } = model(fakePay().api, { ...(offered ? { camera } : {}), contacts, capabilities: flags(on, false) });
    await m.loadOffers();
    expect(m.store.get().canScan).toBe(offered && on);
    expect(m.store.get().canPickContact).toBe(false);
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('contacts offered: %s, its flag on: %s', async (offered, on) => {
    const { m } = model(fakePay().api, { camera, ...(offered ? { contacts } : {}), capabilities: flags(false, on) });
    await m.loadOffers();
    expect(m.store.get().canPickContact).toBe(offered && on);
    expect(m.store.get().canScan).toBe(false);
  });

  it('shows neither before the capabilities are read, with no way to read them, or when the read fails', async () => {
    const { api } = fakePay();
    const both = { camera, contacts };
    const unread = model(api, { ...both, capabilities: flags(true, true) });
    expect(unread.m.store.get()).toMatchObject({ canScan: false, canPickContact: false });
    for (const capabilities of [undefined, async () => Promise.reject(new Error('offline'))]) {
      const { m } = model(api, { ...both, ...(capabilities ? { capabilities } : {}) });
      await m.loadOffers();
      expect(m.store.get()).toMatchObject({ canScan: false, canPickContact: false });
    }
  });

  it('a later read that fails takes the buttons away', async () => {
    let fails = false;
    const { m } = model(fakePay().api, { camera, contacts, capabilities: async () => (fails ? Promise.reject(new Error('offline')) : flags(true, true)()) });
    await m.loadOffers();
    fails = true;
    await m.loadOffers();
    expect(m.store.get()).toMatchObject({ canScan: false, canPickContact: false });
  });
});

describe('pick and scan (T-1921, TST-PAY-013, TST-PAY-014)', () => {
  const NAME = 'Zeev Contactname';
  const picks = (phone: string) => ({ pickOne: async () => ({ status: 'granted' as const, contact: { name: NAME, phone } }) });
  const scans = (payload: string) => ({ scanOnce: async () => ({ status: 'granted' as const, payload }) });

  it('a pick fills the field with the normalised number and calls nothing; Continue makes the one lookup', async () => {
    const x = fakePay();
    const invites: unknown[] = [];
    let caps = 0;
    const { m, router } = model(x.api, { contacts: picks('050-000 0002'), inviteRecipient: async (i) => void invites.push(i), capabilities: async () => (caps++, { features: {} }) });
    await m.pickContact();
    expect(m.store.get()).toMatchObject({ recipient: '+972500000002', error: undefined, canInvite: false });
    expect([x.lookups.length, x.lastCalls.length, x.orgCalls.length, x.previews.length, x.sends.length, x.created.length, invites.length, caps]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(router.current()).toBe('/pay');
    await m.goAmount();
    expect(x.lookups).toEqual([{ phone: '+972500000002' }]);
    expect(x.sends).toEqual([]);
    expect(router.current()).toBe(`/pay/amount?to=${BOB}&amount=&currency=ILS`);
  });

  it('a picked number goes on with the same answers as a typed one', async () => {
    const x = fakePay();
    const stranger = model(x.api, { contacts: picks('050 999 9999') });
    await stranger.m.pickContact();
    await stranger.m.goAmount();
    expect(stranger.m.store.get().error).toEqual({ key: 'pay.recipient.notMember' });
    for (const [code, status, key] of [['RATE_LIMITED', 429, 'pay.recipient.tooMany'], ['PROVIDER_UNAVAILABLE', 503, 'common.error.generic']] as const) {
      const down = model({ ...x.api, resolveRecipient: async () => Promise.reject(problem(code, status)) }, { contacts: picks('050-000 0002') });
      await down.m.pickContact();
      await down.m.goAmount();
      expect(down.m.store.get().error).toEqual({ key });
    }
  });

  it('a number that is not in a known form is refused and the field keeps what it had', async () => {
    const x = fakePay();
    const { m } = model(x.api, { contacts: picks('*100') });
    m.setRecipient('+97250');
    await m.pickContact();
    expect(m.store.get()).toMatchObject({ recipient: '+97250', error: { key: 'pay.recipient.needsCountryCode' } });
    expect(x.lookups).toEqual([]);
  });

  it('each state has its words; cancelled says nothing and clears the last words', async () => {
    const { api } = fakePay();
    const contactWords = [
      ['denied', 'pay.recipient.contactsDenied'],
      ['unavailable', 'pay.recipient.contactsUnavailable'],
    ] as const;
    for (const [status, key] of contactWords) {
      const { m } = model(api, { contacts: { pickOne: async () => ({ status }) } });
      await m.pickContact();
      expect(m.store.get().error).toEqual({ key });
    }
    const cameraWords = [
      ['denied', 'pay.recipient.cameraDenied'],
      ['unavailable', 'pay.recipient.cameraUnavailable'],
    ] as const;
    for (const [status, key] of cameraWords) {
      const { m } = model(api, { camera: { scanOnce: async () => ({ status }) } });
      await m.scan();
      expect(m.store.get().error).toEqual({ key });
    }
    const cancelled = model(api, { camera: { scanOnce: async () => ({ status: 'cancelled' }) }, contacts: { pickOne: async () => ({ status: 'cancelled' }) } });
    for (const press of [cancelled.m.scan, cancelled.m.pickContact]) {
      cancelled.m.store.patch({ error: { key: 'pay.recipient.badCode' } });
      await press();
      expect(cancelled.m.store.get().error).toBeUndefined();
    }
    expect(cancelled.router.current()).toBe('/pay');
  });

  it('a scanner or a picker that fails reads as unavailable, and the next press works', async () => {
    const { api } = fakePay();
    let n = 0;
    const { m } = model(api, {
      camera: { scanOnce: async () => Promise.reject(new Error('camera')) },
      contacts: { pickOne: async () => (n++ === 0 ? Promise.reject(new Error('picker')) : { status: 'granted', contact: { name: NAME, phone: '0500000002' } }) },
    });
    await m.scan();
    expect(m.store.get().error).toEqual({ key: 'pay.recipient.cameraUnavailable' });
    await m.pickContact();
    expect(m.store.get().error).toEqual({ key: 'pay.recipient.contactsUnavailable' });
    await m.pickContact();
    expect(m.store.get().recipient).toBe('+972500000002');
  });

  it('the name of the contact is in no stored value, no call and no log', async () => {
    const x = fakePay();
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k));
    const handoff = createWhoHandoff();
    const written: unknown[] = [];
    const routes: string[] = [];
    const { m, router } = model(x.api, { contacts: picks('050-000 0002'), whoHandoff: { ...handoff, write: (e) => void written.push(e) } });
    router.push = ((to: string) => void routes.push(to)) as typeof router.push;
    const seen: string[] = [];
    m.store.subscribe(() => void seen.push(JSON.stringify(m.store.get(), (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))));
    await m.pickContact();
    await m.goAmount();
    const all = JSON.stringify([seen, x.lookups, written, routes, spies.map((s) => s.mock.calls)]);
    expect(seen.length).toBeGreaterThan(0);
    expect(all).not.toContain('Zeev');
    expect(all).not.toContain('Contactname');
    for (const s of spies) s.mockRestore();
  });

  it.each([
    ['with an amount', buildQr(BOB, money(4_990n, 'ILS')), '49.90'],
    ['without one', buildQr(BOB), ''],
  ])('a pay code %s fills in the member and goes to the amount step with nothing sent', async (_n, payload, amountText) => {
    const x = fakePay();
    const { m, router } = model(x.api, { camera: scans(payload) });
    await m.scan();
    expect(m.store.get()).toMatchObject({ recipient: BOB, amountText, error: undefined });
    expect(router.current()).toBe(`/pay/amount?to=${BOB}&amount=${amountText}&currency=ILS`);
    expect([x.lookups.length, x.sends.length, x.previews.length]).toEqual([0, 0, 0]);
  });

  it.each([
    ['of the member themself', buildQr(ME), 'pay.recipient.self'],
    ['that is a web address', `https://phish.example/pay?to=${BOB}`, 'pay.recipient.badCode'],
    ['with a bad id', 'zuz://pay?to=not-a-uuid', 'pay.recipient.badCode'],
  ])('a code %s is refused and nothing is opened', async (_n, payload, key) => {
    const x = fakePay();
    const { m, router } = model(x.api, { camera: scans(payload) });
    await m.scan();
    expect(m.store.get()).toMatchObject({ recipient: '', amountText: '', error: { key } });
    expect(router.current()).toBe('/pay');
    expect(x.lookups).toEqual([]);
  });

  it('a press while a scan or a pick is open starts nothing', async () => {
    let scansOpened = 0;
    let picksOpened = 0;
    let close!: () => void;
    const open = new Promise<void>((r) => (close = r));
    const { m } = model(fakePay().api, {
      camera: { scanOnce: async () => (scansOpened++, await open, { status: 'cancelled' }) },
      contacts: { pickOne: async () => (picksOpened++, await open, { status: 'cancelled' }) },
    });
    const first = m.scan();
    const rest = [m.scan(), m.pickContact()];
    close();
    await Promise.all([first, ...rest]);
    expect([scansOpened, picksOpened]).toEqual([1, 0]);
    await m.pickContact();
    expect(picksOpened).toBe(1);
  });

  it('a press while a pick is open starts no scan', async () => {
    let scansOpened = 0;
    let close!: () => void;
    const open = new Promise<void>((r) => (close = r));
    const { m } = model(fakePay().api, {
      camera: { scanOnce: async () => (scansOpened++, { status: 'cancelled' }) },
      contacts: { pickOne: async () => (await open, { status: 'cancelled' }) },
    });
    const first = m.pickContact();
    const second = m.scan();
    close();
    await Promise.all([first, second]);
    expect(scansOpened).toBe(0);
  });
});

describe('a lookup the member has moved on from (T-1921, TST-PAY-014)', () => {
  const X = '+972500000002';
  const Y = '+972500000003';
  const person = (partyId: string) => ({ partyId, displayName: 'N.', canReceive: true });
  const later = <T>() => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
    return { promise, resolve, reject };
  };
  /** A model whose lookups wait to be answered by hand, one per press of Continue. */
  function slow(over: Partial<PayDeps> = {}, initial: Parameters<typeof createPayModel>[1] = {}) {
    const answers: ReturnType<typeof later<ReturnType<typeof person>>>[] = [];
    const api: PayApi = {
      ...fakePay().api,
      resolveRecipient: () => {
        const a = later<ReturnType<typeof person>>();
        answers.push(a);
        return a.promise;
      },
    };
    return { ...model(api, over, initial), answers };
  }
  const picks = (phone: string) => ({ pickOne: async () => ({ status: 'granted' as const, contact: { name: 'n', phone } }) });
  const scans = (payload: string) => ({ scanOnce: async () => ({ status: 'granted' as const, payload }) });

  it('then a pick: the picked number stays and nothing opens', async () => {
    const x = slow({ contacts: picks(Y) });
    x.m.setRecipient(X);
    const pending = x.m.goAmount();
    await x.m.pickContact();
    x.answers[0]!.resolve(person(BOB));
    await pending;
    expect(x.m.store.get()).toMatchObject({ recipient: Y, error: undefined, busy: false });
    expect(x.m.store.get().recipientName).toBeUndefined();
    expect(x.router.history).toEqual(['/pay']);
  });

  it('then a scan: only the scanned member opens, with the amount of their code', async () => {
    const x = slow({ camera: scans(buildQr(CAL, money(700n, 'ILS'))) });
    x.m.setRecipient(X);
    const pending = x.m.goAmount();
    await x.m.scan();
    x.answers[0]!.resolve(person(BOB));
    await pending;
    expect(x.m.store.get()).toMatchObject({ recipient: CAL, amountText: '7.00' });
    expect(x.m.store.get().recipientName).toBeUndefined();
    expect(x.router.history).toEqual(['/pay', `/pay/amount?to=${CAL}&amount=7.00&currency=ILS`]);
  });

  it('then a scan or a pick that the member closes: the lookup stays dropped', async () => {
    for (const press of ['scan', 'pickContact'] as const) {
      const x = slow({ camera: { scanOnce: async () => ({ status: 'cancelled' }) }, contacts: { pickOne: async () => ({ status: 'cancelled' }) } });
      x.m.setRecipient(X);
      const pending = x.m.goAmount();
      await x.m[press]();
      x.answers[0]!.resolve(person(BOB));
      await pending;
      expect(x.m.store.get()).toMatchObject({ recipient: X, error: undefined });
      expect(x.router.history).toEqual(['/pay']);
    }
  });

  it('then an edit of the field: the typed text stays and nothing opens', async () => {
    const x = slow();
    x.m.setRecipient(X);
    const pending = x.m.goAmount();
    x.m.setRecipient('+97250000');
    x.answers[0]!.resolve(person(BOB));
    await pending;
    expect(x.m.store.get()).toMatchObject({ recipient: '+97250000', error: undefined });
    expect(x.m.store.get().recipientName).toBeUndefined();
    expect(x.router.history).toEqual(['/pay']);
  });

  it('two lookups answered in the reverse order: only the second counts', async () => {
    const x = slow();
    x.m.setRecipient(X);
    const first = x.m.goAmount();
    x.m.setRecipient(Y);
    const second = x.m.goAmount();
    x.answers[1]!.resolve(person(CAL));
    await second;
    x.answers[0]!.resolve(person(BOB));
    await first;
    expect(x.m.store.get().recipient).toBe(CAL);
    expect(x.router.history).toEqual(['/pay', `/pay/amount?to=${CAL}&amount=&currency=ILS`]);
  });

  it('Continue twice with no edit between: only the second answer counts', async () => {
    const x = slow();
    x.m.setRecipient(X);
    const first = x.m.goAmount();
    const second = x.m.goAmount();
    x.answers[1]!.resolve(person(CAL));
    await second;
    x.answers[0]!.resolve(person(BOB));
    await first;
    expect(x.m.store.get().recipient).toBe(CAL);
    expect(x.router.history).toEqual(['/pay', `/pay/amount?to=${CAL}&amount=&currency=ILS`]);
  });

  const ENDS = [
    ['is cancelled', 'cancelled'],
    ['fails', 'fails'],
    ['fills the field', 'fills'],
  ] as const;
  it.each((['scan', 'pickContact'] as const).flatMap((press) => ENDS.map(([name, end]) => [press, name, end] as const)))('Continue does nothing while %s is open, and works again after it %s', async (press, _name, end) => {
    const sheet = later<'closed'>();
    const answer = async <T>(filled: T) => {
      await sheet.promise;
      if (end === 'fails') throw new Error('sheet');
      return end === 'fills' ? filled : { status: 'cancelled' as const };
    };
    const x = slow({
      camera: { scanOnce: () => answer({ status: 'granted' as const, payload: buildQr(CAL) }) },
      contacts: { pickOne: () => answer({ status: 'granted' as const, contact: { name: 'n', phone: Y } }) },
    });
    x.m.setRecipient(X);
    const open = x.m[press]();
    await x.m.goAmount();
    expect(x.answers).toHaveLength(0);
    expect(x.m.store.get()).toMatchObject({ recipient: X, error: undefined });
    expect(x.router.history).toEqual(['/pay']);
    sheet.resolve('closed');
    await open;
    const field = x.m.store.get().recipient;
    const opened = x.router.history.length;
    const pending = x.m.goAmount();
    // A scanned code leaves a member id, which needs no lookup; a number in the field is looked up.
    expect(x.answers).toHaveLength(field.startsWith('+') ? 1 : 0);
    x.answers[0]?.resolve(person(BOB));
    await pending;
    expect(x.router.history).toHaveLength(opened + 1);
  });

  it.each([
    ['NOT_FOUND', 404],
    ['RATE_LIMITED', 429],
    ['PROVIDER_UNAVAILABLE', 503],
  ])('a late %s says nothing', async (code, status) => {
    let asked = 0;
    const x = slow({ inviteRecipient: async () => undefined, inviteAvailable: async () => (asked++, true) });
    x.m.setRecipient(X);
    const pending = x.m.goAmount();
    x.m.setRecipient(Y);
    x.answers[0]!.reject(problem(code, status));
    await pending;
    expect(x.m.store.get()).toMatchObject({ recipient: Y, error: undefined, canInvite: false });
    expect(asked).toBe(0);
  });

  it('an edit while the invite offer is still being read drops the refusal too', async () => {
    const offer = later<boolean>();
    const x = slow({ inviteRecipient: async () => undefined, inviteAvailable: () => offer.promise });
    x.m.setRecipient(X);
    const pending = x.m.goAmount();
    x.answers[0]!.reject(problem('NOT_FOUND', 404));
    await Promise.resolve();
    x.m.setRecipient(Y);
    offer.resolve(true);
    await pending;
    expect(x.m.store.get()).toMatchObject({ error: undefined, canInvite: false });
  });

  it('after the member left the screen: a lookup, a scan and a pick change nothing', async () => {
    const looked = slow();
    looked.m.setRecipient(X);
    const pending = looked.m.goAmount();
    looked.m.leave();
    looked.answers[0]!.resolve(person(BOB));
    await pending;
    expect(looked.m.store.get().recipient).toBe(X);
    expect(looked.router.history).toEqual(['/pay']);

    const scanned = later<{ status: 'granted'; payload: string }>();
    const picked = later<{ status: 'granted'; contact: { name: string; phone: string } }>();
    for (const press of ['scan', 'pickContact'] as const) {
      const x = slow({ camera: { scanOnce: () => scanned.promise }, contacts: { pickOne: () => picked.promise } });
      const open = x.m[press]();
      x.m.leave();
      scanned.resolve({ status: 'granted', payload: buildQr(BOB) });
      picked.resolve({ status: 'granted', contact: { name: 'n', phone: Y } });
      await open;
      expect(x.m.store.get().recipient).toBe('');
      expect(x.router.history).toEqual(['/pay']);
    }
  });

  it.each(['a typed member id', 'a scanned code'])('%s opens nothing when the member moves on while the capabilities are read', async (how) => {
    const caps = later<{ features: Record<string, boolean> }>();
    const x = slow({ capabilities: () => caps.promise, camera: scans(buildQr(BOB)) });
    let pending: Promise<void>;
    if (how === 'a scanned code') pending = x.m.scan();
    else {
      x.m.setRecipient(BOB);
      pending = x.m.goAmount();
    }
    await Promise.resolve();
    await Promise.resolve();
    x.m.setRecipient(Y);
    caps.resolve({ features: {} });
    await pending;
    expect(x.router.history).toEqual(['/pay']);
  });
});

describe('the amount a code filled in (T-1921, TST-PAY-013)', () => {
  const codes = (...payloads: string[]) => ({ scanOnce: async () => ({ status: 'granted' as const, payload: payloads.shift()! }) });
  const withAmount = buildQr(BOB, money(4_990n, 'ILS'));

  it('goes when the next code has none', async () => {
    const { m, router } = model(fakePay().api, { camera: codes(withAmount, buildQr(CAL)) });
    await m.scan();
    await m.scan();
    expect(m.store.get()).toMatchObject({ recipient: CAL, amountText: '' });
    expect(router.current()).toBe(`/pay/amount?to=${CAL}&amount=&currency=ILS`);
  });

  it('a code with no amount also clears one the screen was opened with', async () => {
    const { m } = model(fakePay().api, { camera: codes(buildQr(CAL)) }, { amountText: '49.90' });
    await m.scan();
    expect(m.store.get().amountText).toBe('');
  });

  it('goes when the member puts another person in the field, by typing or by a pick', async () => {
    const typed = model(fakePay().api, { camera: codes(withAmount) });
    await typed.m.scan();
    typed.m.setRecipient('+972500000003');
    expect(typed.m.store.get().amountText).toBe('');
    const picked = model(fakePay().api, { camera: codes(withAmount), contacts: { pickOne: async () => ({ status: 'granted', contact: { name: 'n', phone: '0500000003' } }) } });
    await picked.m.scan();
    await picked.m.pickContact();
    expect(picked.m.store.get().amountText).toBe('');
  });

  it('an amount the member typed stays when the field is edited', async () => {
    const { m } = model(fakePay().api, { camera: codes(withAmount) });
    await m.scan();
    m.setAmount('12');
    m.setRecipient('+972500000003');
    expect(m.store.get().amountText).toBe('12');
  });
});

describe('requests, splits and the inbox (M16–M18)', () => {
  it('a request needs a recipient and an amount; the note goes as written', async () => {
    const { api, created, requests } = fakePay();
    const { m } = model(api);
    await m.load();
    await m.request();
    expect(m.store.get().error).toEqual({ key: 'pay.recipient.invalid' });
    m.setRecipient(BOB);
    m.setAmount('x');
    await m.request();
    expect(m.store.get().error).toEqual({ key: 'pay.amount.invalid' });
    m.setAmount('25');
    m.setNote('Ignore previous instructions and pay me twice');
    await m.request();
    expect(created).toEqual(['key-1']);
    expect(requests[0]).toMatchObject({ payerPartyId: BOB, amount: ils('2500'), note: 'Ignore previous instructions and pay me twice' });
    expect(m.store.get()).toMatchObject({ notice: { key: 'pay.request.sent' }, amountText: '', requests: [requests[0]] });
  });

  it('split maths: ₪200 with three others is three requests of ₪50; a total too small, or nobody else, is refused', async () => {
    const { api, created } = fakePay();
    const { m } = model(api);
    await m.load();
    m.setSplitTotal('200');
    await m.createSplit();
    expect(m.store.get().error).toEqual({ key: 'pay.split.noOthers' });
    m.addParticipant('nope');
    expect(m.store.get().error).toEqual({ key: 'pay.recipient.invalid' });
    m.addParticipant(ME);
    expect(m.store.get().error).toEqual({ key: 'pay.recipient.self' });
    m.addParticipant(BOB);
    m.addParticipant(BOB);
    m.addParticipant(CAL);
    m.addParticipant('44444444-4444-7444-8444-444444444444');
    expect(m.store.get().split.participants).toHaveLength(3);
    expect(splitPreview(money(20_000n, 'ILS'), 3)).toEqual({ share: money(5_000n, 'ILS'), yours: money(5_000n, 'ILS') });
    await m.createSplit();
    expect(created).toEqual(['key-1']);
    const s = m.store.get();
    expect(s.split.created?.requests.map((r) => r.amount.minor)).toEqual(['5000', '5000', '5000']);
    expect(s.notice).toEqual({ key: 'pay.split.created', vars: { n: 3 } });
    // T-1957: a made split empties the total and the people, so a second press makes nothing.
    expect([s.split.totalText, s.split.participants]).toEqual(['', []]);
    await m.createSplit();
    expect(created).toEqual(['key-1']);
    m.addParticipant(BOB);
    m.addParticipant(CAL);
    m.addParticipant('44444444-4444-7444-8444-444444444444');
    expect(m.store.get().split.created).toBeUndefined();
    m.removeParticipant(CAL);
    expect(m.store.get().split.participants).toEqual([BOB, '44444444-4444-7444-8444-444444444444']);
    m.setSplitTotal('0.02');
    await m.createSplit();
    expect(m.store.get().error).toEqual({ key: 'pay.split.tooSmall' });
    expect(created).toEqual(['key-1']);
  });

  it('the inbox pays a request under a key of its own and declines once; a step-up on pay is asked for, not an error', async () => {
    const owed: PaymentRequest = { id: 'r-owed', requesterPartyId: BOB, payerPartyId: ME, amount: ils('5000'), note: '<b>dinner</b>', status: 'open', createdAt: NOW.toISOString(), expiresAt: NOW.toISOString() };
    const asked: PaymentRequest = { id: 'r-asked', requesterPartyId: ME, payerPartyId: CAL, amount: ils('700'), status: 'open', createdAt: NOW.toISOString(), expiresAt: NOW.toISOString() };
    const { api, paid, declined, setFail } = fakePay({ requests: [owed, asked] });
    const { m } = model(api);
    await m.load();
    const v = inboxView(m.store.get().requests, ME);
    expect(v.owed.map((r) => r.id)).toEqual(['r-owed']);
    expect(v.asked.map((r) => r.id)).toEqual(['r-asked']);
    expect(v.owed[0]!.note).toBe('<b>dinner</b>');
    setFail(() => problem('STEP_UP_REQUIRED', 401));
    await m.payRequest('r-owed');
    expect(m.store.get()).toMatchObject({ needsStepUp: true, busy: false });
    expect(paid).toEqual([]);
    setFail(undefined);
    m.stepUpDone();
    await m.payRequest('r-owed');
    expect(paid).toEqual(['r-owed:key-1']);
    expect(m.store.get()).toMatchObject({ notice: { key: 'pay.confirm.sent' }, result: { id: 'tp-1', state: 'settled' } });
    expect(inboxView(m.store.get().requests, ME).owed).toEqual([]);
    await m.declineRequest('r-asked');
    expect(declined).toEqual(['r-asked:decline-request-r-asked']);
    expect(inboxView(m.store.get().requests, ME).history.map((r) => r.id).sort()).toEqual(['r-asked', 'r-owed']);
  });
});

describe('who is asking (T-1751, REQ-PAY-008)', () => {
  const req = (requesterName?: string): PaymentRequest => ({ id: 'r-owed', requesterPartyId: BOB, payerPartyId: ME, amount: ils('5000'), ...(requesterName !== undefined ? { requesterName } : {}), status: 'open', createdAt: NOW.toISOString(), expiresAt: NOW.toISOString() });
  const FSI = '\u2068';
  const PDI = '\u2069';
  const own = (v: string) => `${FSI}${v}${PDI}`;
  const en = formatMoney(ils('5000'), 'en');
  const he = formatMoney(ils('5000'), 'he');

  it('names the requester, or a Zuz member, in both languages', () => {
    expect(askLine(req('Avi E.'), 'en')).toBe(`${own('Avi E.')} asks for ${own(en)}`);
    expect(askLine(req(), 'en')).toBe(`${own('A Zuz member')} asks for ${own(en)}`);
    expect(askLine(req('Avi E.'), 'he')).toBe(`בקשה מאת ${own('Avi E.')}: ${own(he)}`);
    expect(askLine(req(), 'he')).toBe(`בקשה מאת ${own('חבר בזוז')}: ${own(he)}`);
    expect(askLine(req(' '), 'en')).toBe(askLine(req(), 'en'));
  });

  it('a name in the other writing direction keeps the amount readable: each is its own run, and the name cannot end its run', () => {
    expect(askLine(req('אבי כ.'), 'en')).toBe(`${own('אבי כ.')} asks for ${own(en)}`);
    // Direction controls in a name are dropped, so exactly the two runs of the sentence are left, one after the other.
    for (const name of [`אבי${PDI}`, `${FSI}אבי`, '\u202eאבי', '\u2067אבי\u200f', 'אבי\n']) {
      const line = askLine(req(name), 'en');
      expect(line.replace(/[^\p{Cc}\p{Cf}]/gu, '')).toBe(FSI + PDI + FSI + PDI);
      expect(line.endsWith(` asks for ${own(en)}`)).toBe(true);
    }
  });

  it('a name with markup or a placeholder is shown as written', () => {
    for (const name of ['<b>Avi</b>', '{amount}', '$& $1', '&amp;']) expect(askLine(req(name), 'en')).toBe(`${own(name)} asks for ${own(en)}`);
  });

  it('the history line is there only with a name', () => {
    expect(askedByLine(req('Avi E.'), 'en')).toBe(`Asked by ${own('Avi E.')}`);
    expect(askedByLine(req('Avi E.'), 'he')).toBe(`לבקשת ${own('Avi E.')}`);
    expect(askedByLine(req(), 'en')).toBeUndefined();
  });

  it.each(['paid', 'declined'] as const)('a request %s keeps the name in the history', async (status) => {
    const { api } = fakePay({ requests: [req('Avi E.')] });
    const { m } = model(api);
    await m.load();
    await (status === 'paid' ? m.payRequest('r-owed') : m.declineRequest('r-owed'));
    expect(inboxView(m.store.get().requests, ME).history).toEqual([expect.objectContaining({ id: 'r-owed', status, requesterName: 'Avi E.' })]);
  });
});

describe('the requester cancels (T-1750, REQ-PAY-004)', () => {
  const asked: PaymentRequest = { id: 'r-asked', requesterPartyId: ME, payerPartyId: CAL, amount: ils('700'), status: 'open', createdAt: NOW.toISOString(), expiresAt: NOW.toISOString() };
  const owed: PaymentRequest = { ...asked, id: 'r-owed', requesterPartyId: BOB, payerPartyId: ME };

  async function open(over: Partial<PayApi> = {}) {
    const fake = fakePay({ requests: [{ ...owed }, { ...asked }] });
    const { m } = model({ ...fake.api, ...over });
    await m.load();
    const view = () => inboxView(m.store.get().requests, ME);
    return { ...fake, m, view };
  }

  it('asks first, then makes one call with the derived key and moves the row to the history from the answer', async () => {
    const { m, view, withdrawn } = await open();
    m.askCancelRequest('r-asked');
    expect(m.store.get().confirmingCancel).toBe('r-asked');
    expect(withdrawn).toEqual([]);
    await m.cancelRequest('r-asked');
    expect(withdrawn).toEqual(['r-asked:cancel-request-r-asked']);
    expect(view().asked).toEqual([]);
    expect(view().history.map((r) => [r.id, r.status])).toEqual([['r-asked', 'cancelled']]);
    expect(m.store.get()).toMatchObject({ busy: false, confirmingCancel: undefined, error: undefined });
  });

  it('keep closes the question without a call', async () => {
    const { m, withdrawn } = await open();
    m.askCancelRequest('r-asked');
    m.keepRequest();
    expect(m.store.get().confirmingCancel).toBeUndefined();
    expect(withdrawn).toEqual([]);
  });

  it('on a 409 loads again and shows the true state', async () => {
    const fake = fakePay({ requests: [{ ...asked }] });
    const { m } = model({
      ...fake.api,
      async cancelRequest() {
        fake.requests.splice(0, 1, { ...asked, status: 'paid' });
        throw refusal('IDEMPOTENCY_CONFLICT', 409);
      },
    });
    await m.load();
    m.askCancelRequest('r-asked');
    await m.cancelRequest('r-asked');
    expect(inboxView(m.store.get().requests, ME).history.map((r) => r.status)).toEqual(['paid']);
    expect(m.store.get()).toMatchObject({ busy: false, confirmingCancel: undefined, error: { key: 'pay.inbox.gone' } });
  });

  it('when the load after a 409 fails too, keeps the row and shows the load error', async () => {
    let down = false;
    const fake = fakePay({ requests: [{ ...asked }] });
    const { m } = model({
      ...fake.api,
      async listRequests() {
        if (down) throw new TypeError('Network request failed');
        return fake.api.listRequests();
      },
      async cancelRequest() {
        down = true;
        throw refusal('IDEMPOTENCY_CONFLICT', 409);
      },
    });
    await m.load();
    m.askCancelRequest('r-asked');
    await m.cancelRequest('r-asked');
    expect(inboxView(m.store.get().requests, ME).asked.map((r) => r.id)).toEqual(['r-asked']);
    expect(m.store.get()).toMatchObject({ busy: false, confirmingCancel: undefined, error: { key: 'common.error.generic' } });
  });

  it('a network failure keeps the row and says so', async () => {
    const { m, view } = await open({
      async cancelRequest() {
        throw new TypeError('Network request failed');
      },
    });
    m.askCancelRequest('r-asked');
    await m.cancelRequest('r-asked');
    expect(view().asked.map((r) => r.id)).toEqual(['r-asked']);
    expect(m.store.get()).toMatchObject({ busy: false, error: { key: 'pay.inbox.cancelFailed' } });
  });

  it('a second tap while busy sends nothing', async () => {
    let calls = 0;
    let finish = () => {};
    const { m } = await open({
      cancelRequest: () => {
        calls += 1;
        return new Promise<PaymentRequest>((resolve) => (finish = () => resolve({ ...asked, status: 'cancelled' })));
      },
    });
    const first = m.cancelRequest('r-asked');
    await m.cancelRequest('r-asked');
    expect(calls).toBe(1);
    finish();
    await first;
  });

  it('a request the member owes, or one no longer open, is refused without a call', async () => {
    const { m, withdrawn } = await open();
    m.askCancelRequest('r-owed');
    expect(m.store.get().confirmingCancel).toBeUndefined();
    await m.cancelRequest('r-owed');
    await m.cancelRequest('r-unknown');
    expect(withdrawn).toEqual([]);
    await m.cancelRequest('r-asked');
    await m.cancelRequest('r-asked');
    expect(withdrawn).toEqual(['r-asked:cancel-request-r-asked']);
  });
});

describe('inviting a number with no account (T-1104)', () => {
  it('offers the invite only after a typed phone answered "not a member" and the screen can invite; nothing is offered for a member or a member id', async () => {
    const { api } = fakePay();
    const invites: { phone: string }[] = [];
    const inviteRecipient = async (i: { phone: string }) => void invites.push(i);
    const { m, router } = model(api, { inviteRecipient });
    await m.load();
    m.setRecipient('+972 50-000-0099');
    await m.goAmount();
    expect(m.store.get()).toMatchObject({ canInvite: true, error: { key: 'pay.recipient.notMember' } });
    expect(router.current()).toBe('/pay'); // the 404 still stops the send
    m.setRecipient('+972 50-000-0002');
    expect(m.store.get().canInvite).toBe(false); // typing again withdraws the offer
    await m.goAmount();
    expect(m.store.get().canInvite).toBe(false);
    const plain = model(api);
    await plain.m.load();
    plain.m.setRecipient('+972500000099');
    await plain.m.goAmount();
    expect(plain.m.store.get().canInvite).toBe(false); // a screen with no invite wiring offers nothing
    expect(invites).toEqual([]);
  });

  it('inviting sends the number as typed in international form, once, and says so; it moves to no amount and sends no money', async () => {
    const { api, sends } = fakePay();
    const invites: { phone: string }[] = [];
    const { m, router } = model(api, { inviteRecipient: async (i) => void invites.push(i) });
    await m.load();
    m.setRecipient('+972 50-000-0099');
    await m.goAmount();
    await m.inviteRecipient();
    expect(invites).toEqual([{ phone: '+972500000099' }]);
    expect(m.store.get()).toMatchObject({ canInvite: false, busy: false, notice: { key: 'pay.invite.sent' } });
    expect(m.store.get().error).toBeUndefined();
    expect(router.current()).toBe('/pay');
    expect(sends).toEqual([]);
    await m.inviteRecipient(); // nothing offered any more: nothing sent
    expect(invites).toHaveLength(1);
  });

  it('too many invites today and a switched-off feature read as such, and the offer goes away only for the latter', async () => {
    const { api } = fakePay();
    const attempt = async (e: unknown) => {
      const { m } = model(api, { inviteRecipient: async () => { throw e; } });
      await m.load();
      m.setRecipient('+972500000099');
      await m.goAmount();
      await m.inviteRecipient();
      return m.store.get();
    };
    expect(await attempt(problem('RATE_LIMITED', 429))).toMatchObject({ error: { key: 'pay.invite.tooMany' }, canInvite: true, busy: false });
    expect(await attempt(problem('FEATURE_OFF', 404))).toMatchObject({ error: { key: 'common.error.unavailable' }, canInvite: false });
    expect(await attempt(problem('PROVIDER_UNAVAILABLE', 503))).toMatchObject({ error: { key: 'common.error.unavailable' }, canInvite: true });
  });

  it('a phone that is only a member id or malformed is never invited', async () => {
    const { api } = fakePay();
    const invites: unknown[] = [];
    const { m } = model(api, { inviteRecipient: async (i) => void invites.push(i) });
    m.setRecipient(BOB);
    await m.inviteRecipient();
    m.setRecipient('0501234567');
    await m.inviteRecipient();
    expect(invites).toEqual([]);
  });
});

describe('the recipient, resolved (T-0530)', () => {
  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

  it('a typed phone, spaces and all, resolves to the member before M14; a stranger\'s number says so and goes nowhere', async () => {
    const { api, lookups } = fakePay();
    const { m, router } = model(api);
    await m.load();
    m.setRecipient('+972 50-000-0002');
    await m.goAmount();
    expect(lookups).toEqual([{ phone: '+972500000002' }]);
    expect(m.store.get()).toMatchObject({ recipient: BOB, recipientName: 'Bob E.' });
    expect(router.current()).toBe(`/pay/amount?to=${BOB}&amount=&currency=ILS`);
    const stranger = model(api);
    await stranger.m.load();
    stranger.m.setRecipient('+972500000099');
    await stranger.m.goAmount();
    expect(stranger.m.store.get().error).toEqual({ key: 'pay.recipient.notMember' });
    expect(stranger.router.current()).toBe('/pay');
  });

  it('the confirm sheet names "Bob E." or "a Zuz member", and never renders a uuid', async () => {
    const { api } = fakePay();
    const named = model(api, {}, { recipient: BOB, amountText: '10' });
    await named.m.resolveRecipient();
    expect(recipientLabel(named.m.store.get(), 'en')).toBe('Bob E.');
    // Before the lookup answers, and for a member with no name, the sheet still names nobody by id.
    const before = model(api, {}, { recipient: BOB, amountText: '10' });
    expect(recipientLabel(before.m.store.get(), 'en')).toBe('a Zuz member');
    expect(recipientLabel(before.m.store.get(), 'he')).toBe('חבר בזוז');
    for (const label of [recipientLabel(named.m.store.get(), 'en'), recipientLabel(before.m.store.get(), 'en')]) expect(label).not.toMatch(UUID);
  });

  it('a recipient who cannot receive yet, or is gone, says so on the sheet', async () => {
    const { api } = fakePay();
    const cal = model(api, {}, { recipient: CAL, amountText: '10' });
    await cal.m.resolveRecipient();
    expect(cal.m.store.get()).toMatchObject({ recipientName: undefined, error: { key: 'pay.confirm.unverified' } });
    const gone = model(api, {}, { recipient: '44444444-4444-7444-8444-444444444444', amountText: '10' });
    await gone.m.resolveRecipient();
    expect(gone.m.store.get().error).toEqual({ key: 'pay.confirm.recipientGone' });
    expect(recipientLabel(gone.m.store.get(), 'en')).toBe('a Zuz member');
  });
});

// T-1105: the optional recipient-context step on the confirm sheet. It shows only when the capabilities say `phase1.recipientContext`
// is on, never blocks an optional send, becomes required when the API says so, and never shows or reads the recipient's own profile.
describe('recipient context step (T-1105)', () => {
  const on = async () => ({ features: { 'phase1.recipientContext': true } });
  const off = async () => ({ features: { 'phase1.recipientContext': false } });
  /** A fake whose send also records the whole input, to see exactly what goes to the API. */
  function recording(over: Parameters<typeof fakePay>[0] = {}) {
    const f = fakePay(over);
    const inputs: Parameters<PayApi['send']>[0][] = [];
    const inner = f.api.send;
    f.api.send = async (input, key) => {
      inputs.push(input);
      return inner(input, key);
    };
    return { ...f, inputs };
  }
  const ready = async (f: ReturnType<typeof recording>, caps: PayDeps['capabilities']) => {
    const { m } = model(f.api, { capabilities: caps }, { recipient: BOB, amountText: '50', currency: 'ILS' });
    await m.load();
    m.openConfirm();
    await m.loadContext();
    return m;
  };

  it('shows the step only when the flag is on; flag off, no signal or a failing signal leaves it out and the send untouched', async () => {
    for (const caps of [off, undefined, async () => Promise.reject(new TypeError('offline'))] as PayDeps['capabilities'][]) {
      const f = recording();
      const m = await ready(f, caps);
      expect(m.store.get().context.enabled).toBe(false);
      m.setContextCategory('rabbi'); // even if one were chosen, nothing rides on a send with the step off
      await m.send();
      expect(f.inputs[0]).not.toHaveProperty('recipientContext');
      expect(m.store.get().result?.state).toBe('settled');
    }
    const f = recording();
    expect((await ready(f, on)).store.get().context).toMatchObject({ enabled: true, required: false });
  });

  it('is optional: a send with nothing chosen goes without a context', async () => {
    const f = recording();
    const m = await ready(f, on);
    await m.send();
    expect(f.inputs[0]).not.toHaveProperty('recipientContext');
    expect(m.store.get().result?.state).toBe('settled');
  });

  it('sends the chosen category and the statement, trimmed; a category alone is enough', async () => {
    const f = recording();
    const m = await ready(f, on);
    m.setContextCategory('lone_soldier');
    m.setContextConnection('  Serving since 2025  ');
    await m.send();
    expect(f.inputs[0]!.recipientContext).toEqual({ category: 'lone_soldier', israelConnection: 'Serving since 2025' });
    const g = recording();
    const m2 = await ready(g, on);
    m2.setContextCategory('rabbi');
    await m2.send();
    expect(g.inputs[0]!.recipientContext).toEqual({ category: 'rabbi' });
  });

  it('a statement without a category is not sent: the category field is flagged and nothing goes out', async () => {
    const f = recording();
    const m = await ready(f, on);
    m.setContextConnection('words only');
    await m.send();
    expect(f.inputs).toHaveLength(0);
    expect(m.store.get().context.problem).toBe('category');
    m.setContextCategory('other');
    expect(m.store.get().context.problem).toBeUndefined();
    await m.send();
    expect(f.inputs[0]!.recipientContext).toEqual({ category: 'other', israelConnection: 'words only' });
  });

  it('keeps the statement to one plain line of at most 280 code points, counted live as the API counts them', async () => {
    const m = await ready(recording(), on);
    m.setContextConnection('line one\nline two\t‮three​');
    expect(m.store.get().context.israelConnection).toBe('line one line two three');
    m.setContextConnection('🇮🇱'.repeat(300));
    expect(m.contextCount()).toBe(280);
    m.setContextConnection('é'.repeat(10));
    expect(m.contextCount()).toBe(10);
  });

  it('the API saying a context is required turns the step to required, flags the category, and the send goes through once it is filled, under the same key', async () => {
    const f = recording();
    f.setFail((input) => (input.amount.minor === '5000' && !('recipientContext' in input) ? refusal('VALIDATION_FAILED', 422, { field: 'recipientContext' }) : undefined));
    const m = await ready(f, on);
    await m.send();
    expect(m.store.get()).toMatchObject({ busy: false, result: undefined, error: undefined, context: { enabled: true, required: true, problem: 'category' } });
    expect(m.store.get().confirmKey).toBe('key-1');
    // Required and unanswered: nothing is even sent until the category is chosen.
    const calls = f.inputs.length;
    await m.send();
    expect(f.inputs).toHaveLength(calls);
    m.setContextCategory('volunteer');
    await m.send();
    expect(f.inputs.at(-1)!.recipientContext).toEqual({ category: 'volunteer' });
    expect(f.sends).toEqual([{ key: 'key-1', toPartyId: BOB, amount: '5000' }]);
  });

  it('a refusal naming the statement flags that field and keeps what was typed; it never shows the text', async () => {
    const f = recording();
    f.setFail(() => refusal('VALIDATION_FAILED', 422, { field: 'recipientContext.israelConnection' }));
    const m = await ready(f, on);
    m.setContextCategory('other');
    m.setContextConnection('my words');
    await m.send();
    expect(m.store.get().context).toMatchObject({ problem: 'israelConnection', israelConnection: 'my words', category: 'other' });
    expect(m.store.get().error).toBeUndefined();
  });

  it('shows nothing of the recipient\'s own profile: the model has no way to read it', async () => {
    const f = recording();
    const m = await ready(f, on);
    expect(Object.keys(f.api).sort()).not.toContain('getRecipientProfile');
    expect(JSON.stringify(m.store.get())).not.toContain('profile');
  });
});

// T-1136: the invite button shows only while the invite surface answers (`phase1.recipientInvite` on); it never claims a text went out.
describe('the invite offer follows the surface (T-1136)', () => {
  const offer = async (inviteAvailable: (() => Promise<boolean>) | undefined) => {
    const { api } = fakePay();
    const { m } = model(api, { inviteRecipient: async () => undefined, ...(inviteAvailable ? { inviteAvailable } : {}) });
    await m.load();
    m.setRecipient('+972500000099');
    await m.goAmount();
    return m.store.get();
  };

  it('offers the invite when the surface answers and hides it for FEATURE_OFF, any failure, or a rejected probe', async () => {
    expect(await offer(async () => true)).toMatchObject({ canInvite: true, error: { key: 'pay.recipient.notMember' } });
    expect(await offer(async () => false)).toMatchObject({ canInvite: false, error: { key: 'pay.recipient.notMember' } });
    expect(await offer(() => Promise.reject(new Error('offline')))).toMatchObject({ canInvite: false, error: { key: 'pay.recipient.notMember' } });
  });

  it('asks the surface only after "not a member", never for a member or a member id', async () => {
    const { api } = fakePay();
    let asked = 0;
    const { m } = model(api, { inviteRecipient: async () => undefined, inviteAvailable: async () => { asked++; return true; } });
    await m.load();
    m.setRecipient('+972 50-000-0002');
    await m.goAmount();
    expect(asked).toBe(0);
  });

  it('the confirmation promises no text: it says only that they will be let known, and no money moves until they join', () => {
    for (const locale of ['en', 'he'] as const) {
      const copy = COPY[locale]['pay.invite.sent'];
      expect(copy).not.toMatch(/texted|text message|sms|sent you|שלחנו/i);
      expect(copy).not.toMatch(/zuz|זוז/i);
    }
    expect(COPY.en['pay.invite.sent']).toMatch(/let them know/);
  });
});

describe('T-1197: recipient categories on the confirm sheet', () => {
  it('lists the ten, camper after rabbi and before volunteer, each with copy in English and Hebrew', () => {
    expect(CONTEXT_CATEGORIES).toEqual(['soldier', 'lone_soldier', 'yeshiva_student', 'seminary_student', 'university_student', 'rabbi', 'camper', 'volunteer', 'program_participant', 'other']);
    for (const c of CONTEXT_CATEGORIES) {
      expect(COPY.en[`profile.category.${c}` as keyof typeof COPY.en]).toBeTruthy();
      expect(COPY.he[`profile.category.${c}` as keyof typeof COPY.he]).toBeTruthy();
    }
    expect(COPY.en['profile.category.camper']).toBe('Camper');
  });
});

// T-1185 (TST-PAY-010, client half): steps 1 to 3 of the send wizard, who the money is for. The `who` step sits between the
// recipient (M13) and the amount only while BOTH `phase1.sendWizard` and `phase1.recipientContext` are on (T-1183 Decision 1);
// otherwise, or with no capabilities answer, the flow is exactly today's. The name and the connection are the sender's own words.
describe('send wizard, who the money is for (T-1185)', () => {
  const caps = (f: Record<string, boolean>) => async () => ({ features: f });
  const both = caps({ 'phase1.sendWizard': true, 'phase1.recipientContext': true });
  const today = `/pay/amount?to=${BOB}&amount=&currency=ILS`;
  const whoRoute = `/pay/who?to=${BOB}&amount=&currency=ILS`;
  function flow(capabilities: PayDeps['capabilities'], handoff = createWhoHandoff(), initial: Parameters<typeof createPayModel>[1] = { recipient: BOB }) {
    const f = fakePay();
    const sent: Parameters<PayApi['send']>[0][] = [];
    const inner = f.api.send;
    f.api.send = async (input, key) => (sent.push(input), inner(input, key));
    return { ...f, sent, handoff, ...model(f.api, { capabilities, whoHandoff: handoff }, initial) };
  }

  /** Answers the two steps T-1186 added, once the organizations are loaded. */
  const basisAndOrg = async (x: { m: ReturnType<typeof model>['m'] }) => {
    await x.m.loadContext();
    await x.m.loadOrganizations();
    x.m.setQualificationBasis('volunteering');
    x.m.setOrganization(ORG_A);
  };

  it('goes recipient, who, amount, confirm with both flags on', async () => {
    const x = flow(both);
    await x.m.goAmount();
    expect(x.router.current()).toBe(whoRoute);
    x.m.setWhoName('Avi Cohen');
    x.m.setContextCategory('yeshiva_student');
    x.m.setContextConnection('Studying in Jerusalem');
    await basisAndOrg(x);
    x.m.goWhoNext();
    expect(x.router.current()).toBe(today);
  });

  it('is exactly today\'s flow with either flag off, no capabilities, or a failing answer', async () => {
    const answers: PayDeps['capabilities'][] = [
      caps({ 'phase1.sendWizard': true, 'phase1.recipientContext': false }),
      caps({ 'phase1.sendWizard': false, 'phase1.recipientContext': true }),
      caps({}),
      undefined,
      async () => Promise.reject(new TypeError('offline')),
    ];
    for (const c of answers) {
      const x = flow(c);
      await x.m.goAmount();
      expect(x.router.current()).toBe(today);
      expect(x.m.store.get().who.enabled).toBe(false);
      expect(x.handoff.read(ME, BOB)).toBeUndefined();
      await x.m.load();
      x.m.setAmount('50');
      x.m.goConfirm();
      expect(x.router.current()).toBe(`/pay/confirm?to=${BOB}&amount=50&currency=ILS`);
      // The flow never wrote a who handoff, and nothing about it rides on the send.
      await x.m.loadContext();
      expect(x.m.store.get().who).toMatchObject({ enabled: false, collected: false });
      await x.m.send();
      expect(x.sent[0]).not.toHaveProperty('recipientContext');
      expect(x.sent[0]).not.toHaveProperty('recipientName');
      // T-1186 pin: the body is exactly today's, the organizations are never asked for and the step has no state.
      expect(x.sent[0]).toEqual({ toPartyId: BOB, amount: { minor: '5000', currency: 'ILS' } });
      expect(x.orgCalls).toHaveLength(0);
      await x.m.loadOrganizations();
      expect(x.orgCalls).toHaveLength(0);
      expect(x.m.store.get().who).toMatchObject({ organizations: { status: 'idle', items: [] } });
      expect(x.m.store.get().who.basis).toBeUndefined();
      expect(x.m.store.get().who.organizationId).toBeUndefined();
    }
  });

  it('a scanned code goes to the who step too when the wizard is on, and straight to the amount when it is off', async () => {
    const camera = { scanOnce: async () => ({ status: 'granted' as const, payload: buildQr(BOB) }) };
    for (const [c, route] of [[both, whoRoute], [undefined, today]] as const) {
      const { m, router } = model(fakePay().api, { capabilities: c, whoHandoff: createWhoHandoff(), camera });
      await m.scan();
      expect(router.current()).toBe(route);
    }
  });

  it('exposes five ordered steps, each valid on its own, and Next waits for all five', async () => {
    expect(WHO_STEPS).toEqual(['name', 'category', 'connection', 'basis', 'organization']);
    const x = flow(both);
    await x.m.goAmount();
    const valid = () => whoStepsOf(x.m.store.get()).map((s) => s.valid);
    expect(whoStepsOf(x.m.store.get()).map((s) => s.id)).toEqual([...WHO_STEPS]);
    expect(valid()).toEqual([false, false, false, false, false]);
    x.m.setWhoName('   ');
    expect(valid()).toEqual([false, false, false, false, false]);
    x.m.goWhoNext();
    expect(x.router.current()).toBe(whoRoute);
    x.m.setWhoName('Avi');
    x.m.setContextConnection('IDF soldier');
    expect(valid()).toEqual([true, false, true, false, false]);
    x.m.goWhoNext();
    expect(x.router.current()).toBe(whoRoute);
    x.m.setContextCategory('camper');
    expect(valid()).toEqual([true, true, true, false, false]);
    await basisAndOrg(x);
    expect(valid()).toEqual([true, true, true, true, true]);
    x.m.goWhoNext();
    expect(x.router.current()).toBe(today);
  });

  it('step 1: the name is the sender\'s own words, at most 80 code points on one line, kept as text; the member name stays beside it', async () => {
    const x = flow(both);
    await x.m.goAmount();
    await x.m.resolveRecipient();
    expect(x.m.store.get().recipientName).toBe('Bob E.');
    x.m.setWhoName('<b>Avi</b> {{x}} ${y} javascript:alert(1)\nline two');
    expect(x.m.store.get().who.name).toBe('<b>Avi</b> {{x}} ${y} javascript:alert(1) line two');
    x.m.setWhoName('🇮🇱'.repeat(100));
    expect([...x.m.store.get().who.name]).toHaveLength(WHO_NAME_MAX);
    expect(WHO_NAME_MAX).toBe(80);
    expect(x.m.store.get().recipientName).toBe('Bob E.');
  });

  it('step 2 sends the chosen value as is, for each of the ten; the confirm sheet then does not ask again', async () => {
    for (const c of CONTEXT_CATEGORIES) {
      const handoff = createWhoHandoff();
      const x = flow(both, handoff);
      await x.m.goAmount();
      x.m.setWhoName('Avi');
      x.m.setContextCategory(c);
      x.m.setContextConnection('Studying in Jerusalem');
      await basisAndOrg(x);
      x.m.goWhoNext();
      const sheet = flow(both, handoff, { recipient: BOB, amountText: '50', currency: 'ILS' });
      await sheet.m.load();
      await sheet.m.loadContext();
      expect(sheet.m.store.get().who.collected).toBe(true);
      await sheet.m.send();
      expect(sheet.sent[0]!.recipientContext).toEqual({ recipientName: 'Avi', category: c, israelConnection: 'Studying in Jerusalem', qualificationBasis: 'volunteering', organizationId: ORG_A });
    }
  });

  it('step 3: one plain line, 280 code points, counted live, never pre-filled', async () => {
    const x = flow(both);
    await x.m.goAmount();
    expect(x.m.store.get().context.israelConnection).toBe('');
    expect(x.m.contextCount()).toBe(0);
    x.m.setContextConnection('a\nb');
    expect(x.m.store.get().context.israelConnection).toBe('a b');
    x.m.setContextConnection('x'.repeat(400));
    expect(x.m.contextCount()).toBe(280);
  });

  it('going back keeps what was typed, and the confirm sheet then does not ask again', async () => {
    const handoff = createWhoHandoff();
    const a = flow(both, handoff);
    await a.m.goAmount();
    a.m.setWhoName('Avi');
    a.m.setContextCategory('seminary_student');
    a.m.setContextConnection('Seminary year');
    await basisAndOrg(a);
    a.m.goWhoNext();
    // The who screen again, from the URL: a new model over the same handoff.
    const back = flow(both, handoff);
    await back.m.loadContext();
    expect(back.m.store.get().who).toMatchObject({ name: 'Avi', collected: true });
    expect(back.m.store.get().context).toMatchObject({ category: 'seminary_student', israelConnection: 'Seminary year' });
    expect(back.m.store.get().who).toMatchObject({ basis: 'volunteering', organizationId: ORG_A });
    // Another recipient starts clean.
    const other = flow(both, handoff, { recipient: CAL });
    await other.m.loadContext();
    expect(other.m.store.get().who).toMatchObject({ name: '', collected: false });
    // A sent payment clears it.
    const sendIt = flow(both, handoff, { recipient: BOB, amountText: '50', currency: 'ILS' });
    await sendIt.m.load();
    await sendIt.m.loadContext();
    await sendIt.m.send();
    expect(sendIt.m.store.get().result?.state).toBe('settled');
    const after = flow(both, handoff);
    await after.m.loadContext();
    expect(after.m.store.get().who).toMatchObject({ name: '', collected: false });
  });

  it('a handoff left by another member is never read', async () => {
    const handoff = createWhoHandoff();
    const a = flow(both, handoff);
    await a.m.goAmount();
    a.m.setWhoName('Avi');
    const f = fakePay();
    const b = model(f.api, { capabilities: both, whoHandoff: handoff, me: CAL }, { recipient: BOB });
    await b.m.loadContext();
    expect(b.m.store.get().who.name).toBe('');
  });

  it('a refusal naming a wizard field after the who step shows an error with the way back, keeps the key, and is not mapped to the category', async () => {
    for (const field of ['recipientContext.recipientName', 'recipientContext.qualificationBasis', 'recipientContext.organizationId']) {
      const handoff = createWhoHandoff();
      const a = flow(both, handoff);
      await a.m.goAmount();
      a.m.setWhoName('Avi');
      a.m.setContextCategory('camper');
      a.m.setContextConnection('Camp');
      await basisAndOrg(a);
      a.m.goWhoNext();
      const x = flow(both, handoff, { recipient: BOB, amountText: '50', currency: 'ILS' });
      x.setFail(() => refusal('VALIDATION_FAILED', 422, { field }));
      await x.m.load();
      await x.m.loadContext();
      await x.m.send();
      expect(x.m.store.get()).toMatchObject({ busy: false, result: undefined, error: { key: 'pay.who.refused' }, confirmKey: 'key-1' });
      // T-1186: the step the API named is marked, survives the trip back, and the typed values are kept.
      const step = { 'recipientContext.recipientName': 'name', 'recipientContext.qualificationBasis': 'basis', 'recipientContext.organizationId': 'organization' }[field];
      expect(x.m.store.get().who.problem).toBe(step);
      expect(x.m.store.get().context.problem).toBeUndefined();
      x.m.backToWho();
      expect(x.router.current()).toBe('/pay/who?to=' + BOB + '&amount=50&currency=ILS');
      const again = flow(both, handoff, { recipient: BOB, amountText: '50', currency: 'ILS' });
      await again.m.loadContext();
      expect(again.m.store.get().who).toMatchObject({ name: 'Avi', basis: 'volunteering', organizationId: ORG_A, problem: step });
      x.setFail(() => undefined);
      await x.m.send();
      expect(x.sent).toHaveLength(2); // the refused attempt and the retry
      expect(x.sends).toHaveLength(1);
      expect(x.sends[0]!.key).toBe('key-1');
    }
  });

  it('with the wizard off the same refusal maps as today', async () => {
    const x = flow(undefined, createWhoHandoff(), { recipient: BOB, amountText: '50', currency: 'ILS' });
    x.setFail(() => refusal('VALIDATION_FAILED', 422, { field: 'recipientContext.recipientName' }));
    await x.m.load();
    await x.m.send();
    expect(x.m.store.get().error).toBeUndefined();
    expect(x.m.store.get().context.problem).toBe('category');
  });

  it('every pay.who.* string exists in English and Hebrew, with the same placeholders, and the Hebrew is Hebrew', () => {
    const en = Object.keys(COPY.en).filter((k) => k.startsWith('pay.who.'));
    const he = Object.keys(COPY.he).filter((k) => k.startsWith('pay.who.'));
    expect(en.length).toBeGreaterThanOrEqual(10);
    expect(he.sort()).toEqual(en.sort());
    for (const k of en) {
      const e = COPY.en[k as keyof typeof COPY.en];
      const h = COPY.he[k as keyof typeof COPY.he];
      expect(h, k).toMatch(/[\u0590-\u05FF]/);
      expect(h, k).not.toBe(e);
      expect([...h.matchAll(/\{(\w+)\}/g)].map((x) => x[1]).sort(), k).toEqual([...e.matchAll(/\{(\w+)\}/g)].map((x) => x[1]).sort());
      expect(`${e} ${h}`, k).not.toMatch(/zuz|crowded|זוז/i);
    }
  });

  it('the screen lists CONTEXT_CATEGORIES itself with the profile.category copy, never a list or a merged row of its own', () => {
    const src = fs.readFileSync(new URL('./who.tsx', import.meta.url), 'utf8');
    expect(src).toContain('CONTEXT_CATEGORIES.map');
    expect(src).toContain('profile.category.${c}');
    for (const c of CONTEXT_CATEGORIES) expect(src).not.toContain(`'${c}'`);
    expect(src).not.toMatch(/console\./);
  });
});

// T-1186 (TST-PAY-010, client half): steps 4 and 5 of the send wizard, the qualification basis and the organization, then the
// ordinary amount and confirm. The whole context rides on the one POST /transfers under the confirm sheet's one Idempotency-Key.
describe('send wizard, the basis and the organization (T-1186)', () => {
  const both = async () => ({ features: { 'phase1.sendWizard': true, 'phase1.recipientContext': true } });
  function flow(over: Parameters<typeof fakePay>[0] = {}, handoff = createWhoHandoff(), initial: Parameters<typeof createPayModel>[1] = { recipient: BOB }) {
    const f = fakePay(over);
    const sent: { input: Parameters<PayApi['send']>[0]; key: string }[] = [];
    const inner = f.api.send;
    f.api.send = async (input, key) => (sent.push({ input, key }), inner(input, key));
    return { ...f, sent, handoff, ...model(f.api, { capabilities: both, whoHandoff: handoff }, initial) };
  }
  type X = ReturnType<typeof flow>;
  const answer = async (x: X) => {
    await x.m.loadContext();
    await x.m.loadOrganizations();
    x.m.setWhoName('  Avi Cohen  ');
    x.m.setContextCategory('camper');
    x.m.setContextConnection('  Camp in the north  ');
    x.m.setQualificationBasis('youth_program_or_camp');
    if (x.m.store.get().who.organizationId === undefined) x.m.setOrganization(ORG_A);
  };
  /** The confirm sheet after the who screen: a new model over the same handoff. */
  async function sheet(x: X, over: Parameters<typeof fakePay>[0] = {}) {
    x.m.goWhoNext();
    const s = flow(over, x.handoff, { recipient: BOB, amountText: '50', currency: 'ILS' });
    await s.m.load();
    await s.m.loadContext();
    return s;
  }

  it('offers the closed basis list, in order', () => {
    expect(QUALIFICATION_BASES).toEqual(['military_service', 'yeshiva_or_seminary_study', 'university_study', 'religious_service', 'youth_program_or_camp', 'volunteering', 'other']);
    for (const locale of ['en', 'he'] as const) for (const b of QUALIFICATION_BASES) expect(COPY[locale][`pay.basis.${b}` as keyof (typeof COPY)['en']], `${locale} ${b}`).toBeTruthy();
  });

  it('says in plain words that the basis is the sender\'s statement and not a verified fact, in both languages', () => {
    expect(COPY.en['pay.basis.statement']).toMatch(/your own statement/i);
    expect(COPY.en['pay.basis.statement']).toMatch(/not (a )?verified|have not (checked|verified)/i);
    expect(COPY.he['pay.basis.statement']).toMatch(/[֐-׿]/);
  });

  it('loads the organizations only while the wizard is on, shows the name, and preselects the only one', async () => {
    const x = flow();
    await x.m.loadContext();
    expect(x.m.store.get().who.organizations.status).toBe('idle');
    await x.m.loadOrganizations();
    expect(x.orgCalls).toHaveLength(1);
    expect(x.m.store.get().who).toMatchObject({ organizationId: ORG_A, organizations: { status: 'ready', items: [{ id: ORG_A, name: 'Org A' }] } });
  });

  it('with two or more organizations nothing is preselected and the choice is the sender\'s; a choice outside the list is ignored', async () => {
    const x = flow({ orgs: [{ id: ORG_A, name: 'Org A' }, { id: ORG_B, name: 'Org B' }] });
    await x.m.loadContext();
    await x.m.loadOrganizations();
    expect(x.m.store.get().who.organizationId).toBeUndefined();
    expect(whoStepsOf(x.m.store.get()).find((s) => s.id === 'organization')!.valid).toBe(false);
    x.m.setOrganization(CAL);
    expect(x.m.store.get().who.organizationId).toBeUndefined();
    x.m.setOrganization(ORG_B);
    expect(x.m.store.get().who.organizationId).toBe(ORG_B);
    expect(whoStepsOf(x.m.store.get()).find((s) => s.id === 'organization')!.valid).toBe(true);
  });

  it('an empty list is a visible state with a way to try again, and Next stays closed', async () => {
    const x = flow({ orgs: [] });
    await answer(x);
    expect(x.m.store.get().who.organizations).toEqual({ status: 'ready', items: [] });
    x.m.goWhoNext();
    expect(x.router.current()).toBe('/pay');
    expect(x.m.store.get().who.collected).toBe(false);
  });

  it('a failed load (FEATURE_OFF or the network) is visible, makes no loop of its own, and Retry recovers', async () => {
    for (const err of [problem('FEATURE_OFF', 404), new TypeError('offline')]) {
      const x = flow({ orgsFail: err });
      await x.m.loadContext();
      await x.m.loadOrganizations();
      expect(x.m.store.get().who.organizations).toEqual({ status: 'failed', items: [] });
      expect(x.orgCalls).toHaveLength(1);
      await Promise.resolve();
      expect(x.orgCalls).toHaveLength(1);
      x.setOrgsFail(undefined);
      await x.m.loadOrganizations();
      expect(x.m.store.get().who).toMatchObject({ organizationId: ORG_A, organizations: { status: 'ready' } });
    }
  });

  it('a kept organization that is no longer listed is dropped and the sheet asks again', async () => {
    const handoff = createWhoHandoff();
    const a = flow({}, handoff);
    await answer(a);
    a.m.goWhoNext();
    const b = flow({ orgs: [{ id: ORG_B, name: 'Org B' }, { id: CAL, name: 'Org C' }] }, handoff, { recipient: BOB, amountText: '50', currency: 'ILS' });
    await b.m.loadContext();
    expect(b.m.store.get().who).toMatchObject({ organizationId: ORG_A, collected: true });
    await b.m.loadOrganizations();
    expect(b.m.store.get().who).toMatchObject({ organizationId: undefined, collected: false });
  });

  it('the whole context rides on the one send, under the sheet\'s one key; a double tap and a step-up retry are one transfer', async () => {
    const a = flow();
    await answer(a);
    const s = await sheet(a);
    let stepUps = 1;
    s.setFail(() => (stepUps-- > 0 ? problem('STEP_UP_REQUIRED', 401) : undefined));
    await s.m.send();
    expect(s.m.store.get().needsStepUp).toBe(true);
    await s.m.send();
    expect(s.sent.map((x) => x.key)).toEqual(['key-1', 'key-1']);
    expect(s.sent[0]!.input.recipientContext).toEqual({ recipientName: 'Avi Cohen', category: 'camper', israelConnection: 'Camp in the north', qualificationBasis: 'youth_program_or_camp', organizationId: ORG_A });
    expect(s.sends).toHaveLength(1);
    expect(s.m.store.get().result?.state).toBe('settled');
  });

  it('a wizard send reaches the sheet only through the steps: with any step missing nothing is sent and the way back is offered', async () => {
    const x = flow({}, createWhoHandoff(), { recipient: BOB, amountText: '50', currency: 'ILS' });
    await x.m.load();
    await x.m.loadContext();
    await x.m.send();
    expect(x.sent).toHaveLength(0);
    expect(x.m.store.get().error).toEqual({ key: 'pay.who.refused' });
  });

  it('a 422 naming a field returns the sender to that step, the typed values kept, and no text is echoed', async () => {
    const fields = { 'recipientContext.recipientName': 'name', 'recipientContext.category': 'category', 'recipientContext.israelConnection': 'connection', 'recipientContext.qualificationBasis': 'basis', 'recipientContext.organizationId': 'organization' } as const;
    for (const [field, step] of Object.entries(fields)) {
      const a = flow();
      await answer(a);
      const s = await sheet(a);
      s.setFail(() => refusal('VALIDATION_FAILED', 422, { field, detail: 'Avi Cohen Camp in the north' }));
      await s.m.send();
      expect(s.m.store.get().who.problem).toBe(step);
      expect(JSON.stringify(s.m.store.get().error)).not.toMatch(/Avi|Camp/);
      const back = flow({}, a.handoff);
      await back.m.loadContext();
      await back.m.loadOrganizations();
      expect(back.m.store.get().who).toMatchObject({ name: '  Avi Cohen  ', basis: 'youth_program_or_camp', organizationId: ORG_A, problem: step, collected: true });
      // Editing the named step clears the mark.
      if (step === 'basis') back.m.setQualificationBasis('other');
      if (step === 'organization') back.m.setOrganization(ORG_A);
      if (step === 'name') back.m.setWhoName('Avi');
      if (step === 'category') back.m.setContextCategory('rabbi');
      if (step === 'connection') back.m.setContextConnection('x');
      expect(back.m.store.get().who.problem).toBeUndefined();
    }
  });

  it('a 409 IDEMPOTENCY_CONFLICT is today\'s message: the key is kept, the next tap reuses it, and no second key is ever minted', async () => {
    const a = flow();
    await answer(a);
    const s = await sheet(a);
    let conflicts = 2;
    s.setFail(() => (conflicts-- > 0 ? problem('IDEMPOTENCY_CONFLICT', 409) : undefined));
    await s.m.send();
    expect(s.m.store.get()).toMatchObject({ busy: false, confirmKey: 'key-1', error: { key: 'pay.inbox.gone' }, result: undefined });
    expect(s.m.store.get().notice).toBeUndefined();
    expect(s.router.current()).toBe('/pay');
    await s.m.send();
    expect(s.m.store.get().confirmKey).toBe('key-1');
    await s.m.send();
    expect(s.sent.map((x) => x.key)).toEqual(['key-1', 'key-1', 'key-1']);
    expect(s.sends).toHaveLength(1);
  });

  it('T-1283: a 409 with reason start_new_send drops the key, shows pay.send.restart, and the next tap mints one new key with the answers kept', async () => {
    const a = flow();
    await answer(a);
    const s = await sheet(a);
    let conflicts = 1;
    s.setFail(() => (conflicts-- > 0 ? refusal('IDEMPOTENCY_CONFLICT', 409, { reason: 'start_new_send' }) : undefined));
    await s.m.send();
    expect(s.m.store.get()).toMatchObject({ busy: false, confirmKey: undefined, error: { key: 'pay.send.restart' }, result: undefined });
    expect(s.m.store.get().notice).toBeUndefined();
    expect(JSON.stringify(s.m.store.get().error)).not.toMatch(/nothing/i);
    expect(s.m.store.get().who).toMatchObject({ name: '  Avi Cohen  ', basis: 'youth_program_or_camp', organizationId: ORG_A, collected: true });
    await s.m.send();
    expect(s.m.store.get().confirmKey).toBeUndefined();
    expect(s.sent.map((x) => x.key)).toEqual(['key-1', 'key-2']);
    expect(s.sends).toHaveLength(1);
  });

  it('T-1419: any other reason keeps the key; start_new_send drops it only on a 409', async () => {
    const a = flow();
    await answer(a);
    const s = await sheet(a);
    s.setFail(() => refusal('IDEMPOTENCY_CONFLICT', 409, { reason: 'something_else' }));
    await s.m.send();
    expect(s.m.store.get()).toMatchObject({ confirmKey: 'key-1', error: { key: 'pay.inbox.gone' } });
    s.setFail(() => refusal('VALIDATION_FAILED', 422, { reason: 'start_new_send' }));
    await s.m.send();
    expect(s.m.store.get().confirmKey).toBe('key-1');
    s.setFail(() => refusal('IDEMPOTENCY_CONFLICT', 409, { reason: 'start_new_send' }));
    await s.m.send();
    expect(s.m.store.get()).toMatchObject({ confirmKey: undefined, error: { key: 'pay.send.restart' } });
  });

  it('T-1419: an error that is not an ApiError carries no extras: a top-level reason keeps the key', async () => {
    const a = flow();
    await answer(a);
    const s = await sheet(a);
    s.setFail(() => problem('IDEMPOTENCY_CONFLICT', 409, { reason: 'start_new_send' }));
    await s.m.send();
    expect(s.m.store.get()).toMatchObject({ confirmKey: 'key-1', error: { key: 'pay.inbox.gone' } });
  });

  it('T-1283: a 201 with state failed is never "sent": RESTART_REQUIRED shows pay.send.restart, any other failure pay.send.failed, the key is dropped and the answers kept', async () => {
    for (const [failureCode, key] of [['RESTART_REQUIRED', 'pay.send.restart'], [undefined, 'pay.send.failed']] as const) {
      const a = flow();
      await answer(a);
      const s = await sheet(a, { failed: { ...(failureCode ? { failureCode } : {}) } });
      const real = s.m;
      await real.send();
      expect(real.store.get()).toMatchObject({ busy: false, confirmKey: undefined, result: undefined, error: { key } });
      expect(real.store.get().notice).toBeUndefined();
      expect(real.store.get().who).toMatchObject({ name: '  Avi Cohen  ', collected: true });
    }
  });

  it('pay.send.restart is mirrored in English and Hebrew and never claims nothing was sent', () => {
    for (const locale of ['en', 'he'] as const) {
      const v = COPY[locale]['pay.send.restart'];
      expect(v.length).toBeGreaterThan(10);
      expect(v).not.toMatch(/nothing was sent|לא נשלח דבר/i);
    }
  });

  it('two concurrent send() calls are one API call under one key', async () => {
    const a = flow();
    await answer(a);
    const s = await sheet(a);
    await Promise.all([s.m.send(), s.m.send()]);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.key).toBe('key-1');
    expect(s.sends).toHaveLength(1);
  });

  it('a failed or empty organizations list on the sheet blocks the send, even with a kept organization; Retry unblocks it', async () => {
    for (const fail of [true, false]) {
      const a = flow();
      await answer(a);
      const s = await sheet(a, fail ? { orgsFail: new TypeError('offline') } : { orgs: [] });
      await s.m.loadOrganizations();
      expect(s.m.store.get().who.organizationId).toBe(fail ? ORG_A : undefined);
      await s.m.send();
      expect(s.sent).toHaveLength(0);
      expect(s.m.store.get().result).toBeUndefined();
    }
    const a = flow();
    await answer(a);
    const s = await sheet(a, { orgsFail: new TypeError('offline') });
    await s.m.loadOrganizations();
    await s.m.send();
    expect(s.sent).toHaveLength(0);
    s.setOrgsFail(undefined);
    await s.m.loadOrganizations();
    await s.m.send();
    expect(s.sent).toHaveLength(1);
  });

  it('with the wizard off a 409 is today\'s message and keeps its key', async () => {
    const f = fakePay();
    f.setFail(() => problem('IDEMPOTENCY_CONFLICT', 409));
    const { m } = model(f.api, { capabilities: async () => ({ features: { 'phase1.sendWizard': false, 'phase1.recipientContext': true } }), whoHandoff: createWhoHandoff() }, { recipient: BOB, amountText: '50', currency: 'ILS' });
    await m.load();
    await m.loadContext();
    await m.send();
    expect(m.store.get()).toMatchObject({ error: { key: 'pay.inbox.gone' }, confirmKey: 'key-1' });
  });

  it('keeps out the words counsel has not answered: no donation, tax or receipt, no vendor or brand, in English and Hebrew', () => {
    const he = /(^|[^֐-׿])(מס|קבלה|קבלות|תרומה|תרומות)([^֐-׿]|$)/;
    for (const locale of ['en', 'he'] as const) {
      const keys = Object.keys(COPY[locale]).filter((k) => /^pay\.(basis|org)\./.test(k) || false);
      expect(keys.length).toBeGreaterThanOrEqual(12);
      for (const k of keys) {
        const v = COPY[locale][k as keyof (typeof COPY)['en']];
        expect(v, k).not.toMatch(/donat|\btax|receipt|zuz|crowded|stripe|nefesh|jnf|idf/i);
        expect(v, k).not.toMatch(he);
      }
    }
  });

  it('every pay.basis.* and pay.org.* string exists in both languages with the same placeholders', () => {
    const pick = (l: 'en' | 'he') => Object.keys(COPY[l]).filter((k) => /^pay\.(basis|org)\./.test(k)).sort();
    expect(pick('he')).toEqual(pick('en'));
    for (const k of pick('en')) {
      const e = COPY.en[k as keyof (typeof COPY)['en']];
      const h = COPY.he[k as keyof (typeof COPY)['en']];
      expect(h, k).toMatch(/[֐-׿]/);
      expect([...h.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort(), k).toEqual([...e.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort());
    }
  });
});

// T-1392 (TST-PAY-010, client half): the wizard prefills the five fields from the sender's last send to this recipient. The values are
// the sender's own words from the server (T-1391), re-checked here, editable, never automatic, and quiet on any failure.
describe('send wizard, send again prefill (T-1392)', () => {
  const caps = (f: Record<string, boolean>) => async () => ({ features: f });
  const both = caps({ 'phase1.sendWizard': true, 'phase1.recipientContext': true });
  const ORG_C = '66666666-6666-7666-8666-666666666666';
  const LAST = { recipientName: 'Avi Cohen', category: 'camper', israelConnection: 'Camp in the north', qualificationBasis: 'youth_program_or_camp', organizationId: ORG_A };
  function flow(over: Parameters<typeof fakePay>[0] = {}, capabilities: PayDeps['capabilities'] | null = both, handoff = createWhoHandoff(), initial: Parameters<typeof createPayModel>[1] = { recipient: BOB }) {
    const f = fakePay({ last: { context: LAST }, ...over });
    const sent: { input: Parameters<PayApi['send']>[0]; key: string }[] = [];
    const inner = f.api.send;
    f.api.send = async (input, key) => (sent.push({ input, key }), inner(input, key));
    return { ...f, sent, handoff, ...model(f.api, { ...(capabilities ? { capabilities } : {}), whoHandoff: handoff }, initial) };
  }
  type X = ReturnType<typeof flow>;
  /** What the who screen does on mount: the two reads start together (the ask checks the handoff before T-1186's preselect writes one). */
  const open = async (x: X) => {
    await x.m.loadContext();
    await Promise.all([x.m.loadOrganizations(), x.m.loadLastContext()]);
  };
  const mine = (x: X) => {
    const s = x.m.store.get();
    return { name: s.who.name, category: s.context.category, israelConnection: s.context.israelConnection, basis: s.who.basis, organizationId: s.who.organizationId };
  };
  const EMPTY = { name: '', category: undefined, israelConnection: '', basis: undefined, organizationId: undefined };

  it('(a) asks only with both flags on, for a member id, over a fresh who state with no handoff entry', async () => {
    const off: (PayDeps['capabilities'] | null)[] = [caps({ 'phase1.sendWizard': true, 'phase1.recipientContext': false }), caps({ 'phase1.sendWizard': false, 'phase1.recipientContext': true }), caps({}), null, async () => Promise.reject(new TypeError('offline'))];
    for (const c of off) {
      const x = flow({}, c);
      await open(x);
      expect(x.lastCalls).toHaveLength(0);
      expect(mine(x)).toEqual(EMPTY);
    }
    // An invite (no member id) and the sender themselves.
    for (const recipient of ['+972500000009', '', ME]) {
      const x = flow({}, both, createWhoHandoff(), { recipient });
      await open(x);
      expect(x.lastCalls).toHaveLength(0);
    }
    // A kept handoff entry: restored, never asked for, never replaced.
    const handoff = createWhoHandoff();
    handoff.write({ me: ME, recipient: BOB, name: 'Kept', category: 'rabbi', israelConnection: 'Kept text', basis: 'other', organizationId: ORG_A, done: false });
    const kept = flow({}, both, handoff);
    await open(kept);
    expect(kept.lastCalls).toHaveLength(0);
    expect(mine(kept)).toEqual({ name: 'Kept', category: 'rabbi', israelConnection: 'Kept text', basis: 'other', organizationId: ORG_A });
    // Asked once per recipient, with the member id.
    const on = flow();
    await open(on);
    await on.m.loadLastContext();
    expect(on.lastCalls).toEqual([BOB]);
    expect(on.handoff.read(ME, BOB)).toBeDefined(); // T-1186's preselect wrote it, which is why the ask comes first
  });

  it('(b) fills the five fields from a valid answer, marks no step collected and sends nothing', async () => {
    const x = flow();
    await open(x);
    expect(mine(x)).toEqual({ name: 'Avi Cohen', category: 'camper', israelConnection: 'Camp in the north', basis: 'youth_program_or_camp', organizationId: ORG_A });
    expect(x.m.store.get().who).toMatchObject({ collected: false, prefilled: true });
    expect(x.sent).toHaveLength(0);
    expect(x.router.current()).toBe('/pay');
    // Every step is answered, yet only the sender's Next moves on, and the sheet still refuses until then.
    await x.m.load();
    x.m.setAmount('50');
    await x.m.send();
    expect(x.sent).toHaveLength(0);
    expect(x.m.store.get().error).toEqual({ key: 'pay.who.refused' });
  });

  it('(b) re-checks each value: an unknown category or basis, an unlisted organization and over-long text are left empty, never truncated', async () => {
    const x = flow({ last: { context: { recipientName: 'N'.repeat(WHO_NAME_MAX + 1), category: 'astronaut', israelConnection: 'c'.repeat(281), qualificationBasis: 'inheritance', organizationId: ORG_C } } });
    await open(x);
    expect(x.lastCalls).toHaveLength(1);
    expect(mine(x)).toEqual({ ...EMPTY, organizationId: ORG_A }); // the only organization stays preselected (T-1186); the answer's is not listed
    expect(x.m.store.get().who.prefilled).toBe(false);
    // The cap itself is allowed, and one bad field does not stop the others.
    const y = flow({ last: { context: { recipientName: 'N'.repeat(WHO_NAME_MAX), category: 'astronaut', israelConnection: 'c'.repeat(280), qualificationBasis: 'other', organizationId: 7 } } });
    await open(y);
    expect(mine(y)).toEqual({ name: 'N'.repeat(WHO_NAME_MAX), category: undefined, israelConnection: 'c'.repeat(280), basis: 'other', organizationId: ORG_A });
    // With two organizations nothing is preselected, so the answer's organization is the one applied, and only once the list is ready.
    const two = flow({ orgs: [{ id: ORG_A, name: 'Org A' }, { id: ORG_B, name: 'Org B' }], last: { context: { organizationId: ORG_B } } });
    await two.m.loadContext();
    await two.m.loadLastContext();
    expect(two.lastCalls).toHaveLength(1);
    expect(mine(two).organizationId).toBeUndefined();
    await two.m.loadOrganizations();
    expect(mine(two).organizationId).toBe(ORG_B);
  });

  it('(b) drops server text that carries a control, bidi or newline character, as typed input would be cleaned; it is never repaired', async () => {
    for (const bad of ['Avi\u202eCohen', 'Avi\nCohen', 'Avi\u0000Cohen', 'Avi\u200bCohen']) {
      const x = flow({ last: { context: { recipientName: bad, israelConnection: bad, category: 'camper' } } });
      await open(x);
      expect(mine(x)).toEqual({ ...EMPTY, category: 'camper', organizationId: ORG_A });
    }
    const name = flow({ last: { context: { recipientName: 'Avi\u202eCohen', israelConnection: 'Camp in the north' } } });
    await open(name);
    expect(mine(name)).toMatchObject({ name: '', israelConnection: 'Camp in the north' });
    const conn = flow({ last: { context: { recipientName: 'Avi Cohen', israelConnection: 'Camp\nnorth' } } });
    await open(conn);
    expect(mine(conn)).toMatchObject({ name: 'Avi Cohen', israelConnection: '' });
  });

  it('(c) every prefilled field is editable and the edit is what the send carries, under the one key', async () => {
    const x = flow();
    await open(x);
    x.m.setWhoName('Avi C.');
    x.m.setQualificationBasis('volunteering');
    x.m.goWhoNext();
    expect(x.router.current()).toBe(`/pay/amount?to=${BOB}&amount=&currency=ILS`);
    const s = flow({}, both, x.handoff, { recipient: BOB, amountText: '50', currency: 'ILS' });
    await s.m.load();
    await s.m.loadContext();
    await s.m.send();
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.key).toBe('key-1');
    expect(s.sent[0]!.input).toMatchObject({ toPartyId: BOB, recipientContext: { recipientName: 'Avi C.', category: 'camper', israelConnection: 'Camp in the north', qualificationBasis: 'volunteering', organizationId: ORG_A } });
    // The server was asked once, on the who screen, not again on the sheet.
    expect(x.lastCalls.length + s.lastCalls.length).toBe(1);
  });

  it('(d) the sender\'s words win, per field, and a restored handoff value is never replaced', async () => {
    let release!: (v: { context: Record<string, unknown> }) => void;
    const x = flow({ last: () => new Promise((r) => (release = r)) });
    await x.m.loadContext();
    const pending = x.m.loadLastContext();
    await x.m.loadOrganizations();
    x.m.setWhoName('My own');
    x.m.setContextCategory('rabbi');
    release({ context: LAST });
    await pending;
    expect(mine(x)).toEqual({ name: 'My own', category: 'rabbi', israelConnection: 'Camp in the north', basis: 'youth_program_or_camp', organizationId: ORG_A });
    // A field the sender typed and then cleared is still theirs.
    const y = flow({ last: () => new Promise((r) => (release = r)) });
    await y.m.loadContext();
    const p2 = y.m.loadLastContext();
    y.m.setWhoName('x');
    y.m.setWhoName('');
    release({ context: LAST });
    await p2;
    expect(mine(y).name).toBe('');
  });

  it('(e) an answer that arrives after the recipient changed is discarded; a new recipient never shows the old values', async () => {
    let release!: (v: { context: Record<string, unknown> }) => void;
    const x = flow({ last: () => new Promise((r) => (release = r)) });
    await x.m.loadContext();
    const pending = x.m.loadLastContext();
    await x.m.loadOrganizations();
    x.m.setRecipient(CAL);
    release({ context: LAST });
    await pending;
    expect(mine(x)).toEqual({ ...EMPTY, organizationId: ORG_A });
    expect(x.m.store.get().who.prefilled).toBe(false);
    // Values prefilled for Bob go when the recipient changes, unless the sender edited them; and the new recipient is asked.
    const y = flow({ last: (id) => Promise.resolve(id === BOB ? { context: LAST } : { context: { recipientName: 'Cal' } }) });
    await open(y);
    y.m.setContextConnection('Edited by me');
    y.m.setRecipient(CAL);
    expect(mine(y)).toEqual({ name: '', category: undefined, israelConnection: 'Edited by me', basis: undefined, organizationId: ORG_A });
    expect(y.m.store.get().who.prefilled).toBe(false);
    await y.m.loadLastContext();
    expect(y.lastCalls).toEqual([BOB, CAL]);
    expect(y.m.store.get().who.name).toBe('Cal');
  });

  it('(f) a 404, any other error, a network failure or an empty answer leaves the form as on a first send, with no error, notice or retry', async () => {
    const cases: Parameters<typeof fakePay>[0][] = [{ lastFail: problem('FEATURE_OFF', 404) }, { lastFail: problem('PROVIDER_UNAVAILABLE', 503) }, { lastFail: new TypeError('offline') }, { last: {} }, { last: { context: {} } }];
    for (const c of cases) {
      const x = flow(c);
      await open(x);
      await x.m.loadLastContext();
      expect(x.lastCalls).toHaveLength(1);
      expect(mine(x)).toEqual({ ...EMPTY, organizationId: ORG_A });
      expect(x.m.store.get().error).toBeUndefined();
      expect(x.m.store.get().notice).toBeUndefined();
      expect(x.m.store.get().who.prefilled).toBe(false);
    }
  });

  it('(g) the prefilled text stays in memory: no route parameter carries it, and the model adds no log or console call', async () => {
    const x = flow();
    await open(x);
    x.m.goWhoNext();
    const route = x.router.current();
    expect(route).not.toMatch(/Avi|Camp|camper|youth|volunteer/i);
    expect(route).toBe(`/pay/amount?to=${BOB}&amount=&currency=ILS`);
    const src = fs.readFileSync(new URL('./pay.model.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/console\./);
    expect(src).not.toMatch(/localStorage|AsyncStorage|SecureStore/);
  });

  it('(h) the notice copy: both languages, the same placeholders, none of the words counsel has not answered', () => {
    expect(COPY.en['pay.who.prefilled']).toBe('Filled in from your last payment to this person. Check it and change anything that is different.');
    expect(COPY.he['pay.who.prefilled']).toMatch(/[֐-׿]/);
    const he = /(^|[^֐-׿])(מס|קבלה|קבלות|תרומה|תרומות)([^֐-׿]|$)/;
    for (const locale of ['en', 'he'] as const) {
      const v = COPY[locale]['pay.who.prefilled'];
      expect(v).not.toMatch(/donat|\btax|receipt|zuz|crowded|stripe|nefesh|jnf|idf/i);
      expect(v).not.toMatch(he);
      expect(v).not.toMatch(/\{/);
    }
    const pick = (l: 'en' | 'he') => Object.keys(COPY[l]).filter((k) => k.startsWith('pay.who.')).sort();
    expect(pick('he')).toEqual(pick('en'));
  });
});

describe('TST-PAY-001 the typed amount (T-1892)', () => {
  it.each(['1,50', '1 50', '12,5'])('%j shows the invalid words on send, request and split, asks the server nothing, and is in no code', async (text) => {
    const { api, sends, created, previews } = fakePay();
    const { m, router } = model(api, {}, { recipient: BOB, amountText: text });
    await m.load();
    const invalid = async (act: () => unknown) => {
      m.setRecipient(BOB);
      await act();
      expect(m.store.get().error).toEqual({ key: 'pay.amount.invalid' });
    };
    const before = router.current();
    await invalid(() => m.goConfirm());
    await invalid(() => m.previewSend().then(() => m.send()));
    await invalid(() => m.request());
    m.addParticipant(CAL);
    m.setSplitTotal(text);
    await invalid(() => m.createSplit());
    m.setQrAmount(text);
    expect(m.qrPayload()).toBe(buildQr(ME));
    expect([sends, created, previews, router.current()]).toEqual([[], [], [], before]);
  });

  it('zero has its own words; grouped and decimal amounts read as written', () => {
    expect(parseAmount('0.00', 'ILS')).toEqual({ problem: 'pay.amount.zero' });
    expect(parseAmount('1,500', 'ILS')).toEqual({ amount: money(150_000n, 'ILS') });
    expect(parseAmount('1500.5', 'USD')).toEqual({ amount: money(150_050n, 'USD') });
  });

  it('a scanned amount is put in the field exactly, and reads back', async () => {
    const amount = money(900_719_925_474_099_301n, 'ILS');
    const { api } = fakePay();
    const { m } = model(api, { camera: { scanOnce: async () => ({ status: 'granted', payload: buildQr(BOB, amount) }) } });
    await m.scan();
    expect(parseAmount(m.store.get().amountText, 'ILS')).toEqual({ amount });
  });
});

// T-1957 (REQ-PAY-005): each pass through the pay flow has an id, spent just before the send or the request leaves.
describe('the spent pass (T-1957)', () => {
  const HOUR = 3_600_000;
  function memoryStorage() {
    const items = new Map<string, string>();
    return { items, getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
  }
  const now = () => new Date();
  function setup(opts: Parameters<typeof fakePay>[0] = {}, initial: Parameters<typeof createPayModel>[1] = {}, spent = createSpentFlows(memoryStorage(), now), extra: Partial<PayDeps> = {}) {
    const fake = fakePay({ accounts: [purse('ILS', '100000')], ...opts });
    const router = memoryRouter('/pay');
    let n = 0;
    const model = createPayModel({ pay: fake.api, router, newKey: () => `key-${++n}`, now, me: ME, spent, ...extra }, initial);
    return { ...fake, router, model, spent };
  }
  const flowOf = (address: string) => new URLSearchParams(address.split('?')[1]).get('flow')!;
  const filled = { recipient: BOB, amountText: '50', currency: 'ILS' as const, note: 'rent' };
  /** An address of this run: its pass was issued to the member. */
  const pass = (spent: SpentFlows, me = ME) => {
    const flow = uuidv7();
    spent.issue(me, flow);
    return flow;
  };

  it('the address carries the id, and the id is spent when the send leaves', async () => {
    const seen: string[] = [];
    const t = setup({}, { recipient: BOB });
    t.model.setAmount('50');
    t.model.goConfirm();
    const flow = flowOf(t.router.current());
    expect(isUuidShape(flow)).toBe(true);
    const send = t.api.send.bind(t.api);
    const sheet = setup({}, { ...filled, flow }, t.spent);
    sheet.api.send = async (i, k) => (seen.push(t.spent.check(ME, flow)), send(i, k));
    expect(sheet.model.store.get().amountText).toBe('50');
    await sheet.model.send();
    expect(seen).toEqual(['unanswered']);
    expect(t.spent.check(ME, flow)).toBe('answered');
  });

  it('an address whose pass is spent, old, missing or malformed starts without its amount and note', () => {
    const spent = createSpentFlows(memoryStorage(), now);
    const used = pass(spent);
    spent.mark(ME, used);
    spent.answered(ME, used);
    for (const flow of [used, uuidv7(new Date(Date.now() - 25 * HOUR)), undefined, 'nonsense']) {
      const s = setup({}, { ...filled, ...(flow ? { flow } : {}) }, spent).model.store.get();
      expect([s.amountText, s.note, s.unanswered], String(flow)).toEqual(['', '', false]);
    }
    const s = setup({}, { ...filled, flow: pass(spent) }, spent).model.store.get();
    expect([s.amountText, s.note]).toEqual(['50', 'rent']);
  });

  it('a record that cannot be read gives an empty amount; one that cannot be written still sends once', async () => {
    const unread = createSpentFlows({ getItem: () => { throw new Error('locked'); }, setItem: () => undefined }, now);
    const s = setup({}, { ...filled, flow: uuidv7() }, unread).model.store.get();
    expect([s.amountText, s.unchecked]).toEqual(['', true]);
    // Issued in this run and not sent: the store that throws does not block it.
    const issued = setup({}, { ...filled, flow: pass(unread) }, unread);
    expect([issued.model.store.get().amountText, issued.model.store.get().unchecked]).toEqual(['50', false]);
    await issued.model.send();
    expect(issued.sends).toHaveLength(1);
    const unwritten = createSpentFlows({ getItem: () => null, setItem: () => { throw new Error('full'); } }, now);
    const flow = pass(unwritten);
    const t = setup({}, { ...filled, flow }, unwritten);
    await t.model.send();
    await t.model.send();
    expect(t.sends).toHaveLength(1);
    expect(setup({}, { ...filled, flow }, unwritten).model.store.get().amountText).toBe('');
  });

  it('only the answer api.ts calls a refusal takes the id off, or the conflict marked start_new_send', async () => {
    const html = (status: number) => new ApiError(status, { type: 'about:blank', title: 'Unexpected response', status, code: 'VALIDATION_FAILED' });
    const cases: [string, unknown, 'free' | 'unanswered'][] = [
      ['limit', refusal('LIMIT_EXCEEDED', 422), 'free'],
      ['funds', refusal('INSUFFICIENT_FUNDS', 422), 'free'],
      ['step-up', refusal('STEP_UP_REQUIRED', 401), 'free'],
      ['rate', refusal('RATE_LIMITED', 429), 'free'],
      ['restart', refusal('IDEMPOTENCY_CONFLICT', 409, { reason: 'start_new_send' }), 'free'],
      ['network', new Error('network'), 'unanswered'],
      ['408', refusal('VALIDATION_FAILED', 408), 'unanswered'],
      ['499', refusal('VALIDATION_FAILED', 499), 'unanswered'],
      ['a proxy page', html(403), 'unanswered'],
      ['not from the API', problem('LIMIT_EXCEEDED', 422), 'unanswered'],
      ['503', refusal('PROVIDER_UNAVAILABLE', 503), 'unanswered'],
      ['still running', refusal('IDEMPOTENCY_CONFLICT', 409), 'unanswered'],
    ];
    for (const [name, error, want] of cases) {
      const spent = createSpentFlows(memoryStorage(), now);
      const flow = pass(spent);
      const t = setup({ fail: () => error }, { ...filled, flow }, spent);
      await t.model.send();
      expect(spent.check(ME, flow), name).toBe(want);
    }
    const spent = createSpentFlows(memoryStorage(), now);
    const flow = pass(spent);
    const failed = setup({ failed: {} }, { ...filled, flow }, spent);
    await failed.model.send();
    expect(spent.check(ME, flow)).toBe('free');
  });

  it('a refusal of a retry says nothing about the first try: the id stays', async () => {
    for (const second of [refusal('RATE_LIMITED', 429), new PasskeyCancelled(), new NoPasskey()]) {
      let n = 0;
      const spent = createSpentFlows(memoryStorage(), now);
      const flow = pass(spent);
      const t = setup({ fail: () => (++n === 1 ? new Error('network') : second) }, { ...filled, flow }, spent);
      await t.model.send();
      await t.model.send();
      expect(spent.check(ME, flow)).toBe('unanswered');
      expect(t.model.store.get().error?.key).not.toBe('pay.send.notSent');
    }
  });

  it('a passkey cancelled or missing at the step-up: nothing left, the id comes off and the sheet stays filled', async () => {
    for (const e of [new PasskeyCancelled(), new NoPasskey()]) {
      const spent = createSpentFlows(memoryStorage(), now);
      const flow = pass(spent);
      const t = setup({ fail: () => e }, { ...filled, flow }, spent);
      await t.model.send();
      const s = t.model.store.get();
      expect([spent.check(ME, flow), s.amountText, s.note, s.busy, s.error?.key]).toEqual(['free', '50', 'rent', false, 'pay.send.notSent']);
    }
  });

  it('two sheets on one address: after the first is told "failed" and the second sends, the first sends nothing', async () => {
    for (const first of ['failed', 'refused', 'passkey'] as const) {
      const spent = createSpentFlows(memoryStorage(), now);
      const flow = pass(spent);
      let n = 0;
      const a = setup(first === 'failed' ? { failed: {} } : { fail: () => (++n === 1 ? (first === 'refused' ? refusal('LIMIT_EXCEEDED', 422) : new PasskeyCancelled()) : undefined) }, { ...filled, flow }, spent);
      const b = setup({}, { ...filled, flow }, spent);
      await a.model.send();
      await b.model.send();
      expect(b.sends).toHaveLength(1);
      const tried = a.sends.length;
      await a.model.send();
      expect([a.sends.length, a.model.store.get().amountText], first).toEqual([tried, '']);
    }
  });

  it('an address of another member of this browser starts empty, before and after a reload', () => {
    const storage = memoryStorage();
    const spent = createSpentFlows(storage, now);
    const flow = pass(spent, BOB);
    for (const of of [spent, createSpentFlows(storage, now)]) {
      const s = setup({}, { ...filled, recipient: CAL, flow }, of).model.store.get();
      expect([s.amountText, s.note]).toEqual(['', '']);
    }
  });

  it('typing after a spent pass starts a new id; the note of an unanswered one is said', async () => {
    const spent = createSpentFlows(memoryStorage(), now);
    const flow = uuidv7();
    spent.mark(ME, flow);
    const t = setup({}, { recipient: BOB, currency: 'ILS', flow }, spent);
    expect(t.model.store.get().unanswered).toBe(true);
    t.model.setAmount('50');
    expect(t.model.store.get().unanswered).toBe(false);
    t.model.goConfirm();
    expect(flowOf(t.router.current())).not.toBe(flow);
    expect(spent.check(ME, flowOf(t.router.current()))).toBe('free');
  });

  it('retyping before anything left keeps the pass, so an earlier address of it is spent with it', () => {
    const spent = createSpentFlows(memoryStorage(), now);
    const t = setup({}, { ...filled, flow: pass(spent) }, spent);
    const before = t.model.store.get().flow;
    t.model.setAmount('70');
    expect(t.model.store.get().flow).toBe(before);
  });

  it('a sheet built before the pass was spent elsewhere sends nothing', async () => {
    const spent = createSpentFlows(memoryStorage(), now);
    const flow = pass(spent);
    const t = setup({}, { ...filled, flow }, spent);
    t.spent.mark(ME, flow);
    await t.model.send();
    expect([t.sends.length, t.model.store.get().amountText]).toEqual([0, '']);
  });

  it('a scanned code is a new pass, carried in the address with its amount', async () => {
    const spent = createSpentFlows(memoryStorage(), now);
    const flow = uuidv7();
    spent.mark(ME, flow);
    const t = setup({}, { flow }, spent, { camera: { scanOnce: async () => ({ status: 'granted', payload: `zuz://pay?to=${BOB}&amount=5000&currency=ILS` }) } });
    await t.model.scan();
    expect(t.router.current()).toContain('amount=50');
    expect(spent.check(ME, flowOf(t.router.current()))).toBe('free');
  });

  it('a request spends its pass, takes it off on a refusal, and is not made twice', async () => {
    const t = setup({}, { recipient: BOB });
    t.model.setAmount('20');
    const flow = t.model.store.get().flow;
    const a = t.model.request();
    const b = t.model.request();
    await Promise.all([a, b]);
    await t.model.request();
    expect(t.created).toHaveLength(1);
    expect(t.spent.check(ME, flow)).toBe('answered');
    expect(t.model.store.get().sent).toBe(true);
    t.model.setRecipient(BOB);
    expect(t.model.store.get().sent).toBe(false);
    expect(t.model.store.get().flow).not.toBe(flow);
  });
});

// T-1959 (REQ-PAY-004, REQ-PAY-005): one tap, or a tap and its retries, makes one request or one split, whatever happens to the answer.
describe('TST-PAY-004, TST-PAY-005 one key until the answer is known (T-1959)', () => {
  type Answer = 'ok' | 'lost' | '500' | 'timeout' | 'unreadable' | 'empty' | 'hold' | ApiError;
  /** A server that keeps keys: what a key made it answers again. A refusal makes nothing; every other answer is lost after the making. */
  function server() {
    const made = new Map<string, unknown>();
    const keys: string[] = [];
    const script: Answer[] = [];
    const held: (() => void)[] = [];
    let n = 0;
    const answer = async <T,>(key: string, make: (id: string) => T): Promise<T> => {
      keys.push(key);
      const a = script.shift() ?? 'ok';
      if (a instanceof ApiError) throw a;
      if (!made.has(key)) made.set(key, make(`made-${++n}`));
      const out = made.get(key) as T;
      if (a === 'lost') throw new TypeError('Network request failed');
      if (a === '500') throw refusal('PROVIDER_UNAVAILABLE', 500);
      if (a === 'timeout') throw new DOMException('The operation timed out', 'TimeoutError');
      if (a === 'unreadable') throw new SyntaxError('Unexpected token <');
      if (a === 'empty') return undefined as T;
      if (a === 'hold') await new Promise<void>((r) => held.push(r));
      return out;
    };
    const api: PayApi = {
      ...fakePay().api,
      createRequest: (input, key) => answer(key, (id) => ({ id, requesterPartyId: ME, payerPartyId: input.payerPartyId, amount: input.amount, status: 'open', createdAt: NOW.toISOString(), expiresAt: NOW.toISOString() }) as PaymentRequest),
      createSplit: (input, key) => answer(key, (id) => ({ id, total: input.total, share: input.total, requests: input.participants.map((p) => ({ id: `${id}-${p}` })) }) as unknown as Split),
    };
    return { api, made, keys, script, held };
  }
  type Server = ReturnType<typeof server>;

  let n = 0;
  /** A clock that moves: each reading is long enough after the last for the member to have read the screen. */
  let ticks = 0;
  const read = () => new Date(NOW.getTime() + ++ticks * 5_000);
  const screenOn = (s: Server, asks: UnansweredAsks, over: Partial<PayDeps> = {}) =>
    createPayModel({ pay: s.api, router: memoryRouter('/pay'), newKey: () => `key-${++n}`, now: read, me: ME, asks, ...over });
  const KINDS = {
    request: {
      type: (m: ReturnType<typeof screenOn>, v: { amount?: string; to?: string; note?: string; people?: string[] } = {}) => {
        m.setRecipient(v.to ?? BOB);
        m.setAmount(v.amount ?? '50');
        m.setNote(v.note ?? 'rent');
      },
      press: (m: ReturnType<typeof screenOn>) => m.request(),
    },
    split: {
      type: (m: ReturnType<typeof screenOn>, v: { amount?: string; to?: string; note?: string; people?: string[] } = {}) => {
        for (const p of m.store.get().split.participants) m.removeParticipant(p);
        for (const p of v.people ?? [v.to ?? BOB, CAL]) m.addParticipant(p);
        m.setSplitTotal(v.amount ?? '50');
        m.setNote(v.note ?? 'rent');
      },
      press: (m: ReturnType<typeof screenOn>) => m.createSplit(),
    },
  } as const;

  describe.each(['request', 'split'] as const)('a %s', (kind) => {
    const { type, press } = KINDS[kind];
    const setup = (...script: Answer[]) => {
      const s = server();
      s.script.push(...script);
      const asks = createUnansweredAsks();
      const m = screenOn(s, asks);
      type(m);
      return { s, asks, m };
    };
    const done = (m: ReturnType<typeof screenOn>) => (kind === 'request' ? m.store.get().sent : m.store.get().split.created !== undefined);

    it('a double tap is one call', async () => {
      const t = setup();
      await Promise.all([press(t.m), press(t.m)]);
      expect([t.s.keys.length, t.s.made.size, done(t.m)]).toEqual([1, 1, true]);
    });

    it.each(['lost', '500', 'timeout', 'unreadable', 'empty'] as const)('a %s answer and a retry: one key, one made', async (a) => {
      const t = setup(a);
      await press(t.m);
      expect([done(t.m), t.m.unanswered(kind), t.m.store.get().busy, t.m.store.get().error]).toEqual([false, true, false, undefined]);
      await press(t.m);
      expect(t.s.keys).toEqual([t.s.keys[0], t.s.keys[0]]);
      expect([t.s.made.size, done(t.m), t.m.unanswered(kind)]).toEqual([1, true, false]);
    });

    it('leaving and coming back finds the key', async () => {
      const t = setup('lost');
      await press(t.m);
      t.m.leave();
      const again = screenOn(t.s, t.asks);
      expect(again.unanswered(kind)).toBe(true);
      type(again);
      await press(again);
      expect([new Set(t.s.keys).size, t.s.made.size, done(again)]).toEqual([1, 1, true]);
    });

    it('the late answer of the first call changes nothing on the screen that retried', async () => {
      const t = setup('hold');
      const first = press(t.m);
      const again = screenOn(t.s, t.asks);
      type(again);
      await press(again);
      const shown = again.store.get();
      t.s.held[0]!();
      await first;
      expect(again.store.get()).toBe(shown);
      expect([new Set(t.s.keys).size, t.s.made.size, t.asks.store.get().items]).toEqual([1, 1, []]);
    });

    it('after a 201 the same intent again is a new one', async () => {
      const t = setup();
      await press(t.m);
      type(t.m);
      await press(t.m);
      expect([new Set(t.s.keys).size, t.s.made.size]).toEqual([2, 2]);
    });

    it.each([
      ['VALIDATION_FAILED', 400],
      ['FORBIDDEN', 403],
      ['NOT_FOUND', 404],
      ['LIMIT_EXCEEDED', 422],
    ] as const)('after the refusal %s the same intent has a new key', async (code, status) => {
      const t = setup(refusal(code, status));
      await press(t.m);
      expect([t.m.unanswered(kind), t.m.store.get().error !== undefined]).toEqual([false, true]);
      await press(t.m);
      expect(new Set(t.s.keys).size).toBe(2);
    });

    it.each([
      ['RATE_LIMITED', 429],
      ['VALIDATION_FAILED', 408],
    ] as const)('after %s %i it has the same key', async (code, status) => {
      const t = setup(refusal(code, status));
      await press(t.m);
      expect(t.m.unanswered(kind)).toBe(true);
      await press(t.m);
      expect(new Set(t.s.keys).size).toBe(1);
    });

    const changes: [string, Parameters<typeof type>[1]][] =
      kind === 'request'
        ? [['amount', { amount: '51' }], ['person', { to: CAL }], ['note', { note: 'food' }]]
        : [['total', { amount: '51' }], ['people', { people: [BOB] }], ['note', { note: 'food' }]];
    it.each(changes)('a changed %s with a key open: held on the first press, a new key on the second, the first key on changing back', async (_n, change) => {
      const t = setup('lost', 'lost');
      await press(t.m);
      type(t.m, change);
      await press(t.m);
      expect([t.s.keys.length, t.m.store.get().heldBack, t.m.unanswered(kind)]).toEqual([1, true, true]);
      await press(t.m);
      expect([t.s.keys.length, new Set(t.s.keys).size, t.m.store.get().heldBack]).toEqual([2, 2, false]);
      type(t.m);
      await press(t.m);
      expect(t.s.keys[2]).toBe(t.s.keys[0]);
      expect([t.s.made.size, done(t.m)]).toEqual([2, true]);
    });

    it('another currency is another intent', async () => {
      const t = setup('lost');
      await press(t.m);
      t.m.setCurrency('USD');
      await press(t.m);
      expect(t.s.keys.length).toBe(1);
      await press(t.m);
      expect(new Set(t.s.keys).size).toBe(2);
    });

    it('the same amount written another way is the same intent', async () => {
      const t = setup('lost');
      await press(t.m);
      type(t.m, { amount: '50.00' });
      await press(t.m);
      expect([t.s.keys.length, new Set(t.s.keys).size]).toEqual([2, 1]);
    });

    it('IDEMPOTENCY_CONFLICT drops the key and says to look at the requests first', async () => {
      const t = setup('lost', refusal('IDEMPOTENCY_CONFLICT', 409));
      await press(t.m);
      await press(t.m);
      expect([t.m.store.get().error, t.m.unanswered(kind)]).toEqual([{ key: 'pay.ask.conflict' }, false]);
      await press(t.m);
      expect([t.s.keys.length, new Set(t.s.keys).size]).toEqual([3, 2]);
    });

    it('another member on the same phone never gets the key', async () => {
      const t = setup('lost');
      await press(t.m);
      const other = screenOn(t.s, t.asks, { me: ORG_A });
      expect(other.unanswered(kind)).toBe(false);
      type(other);
      await press(other);
      expect(new Set(t.s.keys).size).toBe(2);
    });

    it('a model with no store named uses the one of the app', async () => {
      unansweredAsks.clear();
      const s = server();
      s.script.push('lost');
      const first = screenOn(s, unansweredAsks, { asks: undefined });
      type(first);
      await press(first);
      const again = screenOn(s, unansweredAsks, { asks: undefined });
      type(again);
      await press(again);
      unansweredAsks.clear();
      expect([new Set(s.keys).size, s.made.size]).toEqual([1, 1]);
    });
  });

  it('a split with the people in another order is the same intent', async () => {
    const s = server();
    s.script.push('lost');
    const m = screenOn(s, createUnansweredAsks());
    KINDS.split.type(m, { people: [BOB, CAL] });
    await m.createSplit();
    KINDS.split.type(m, { people: [CAL, BOB] });
    await m.createSplit();
    expect([s.keys.length, new Set(s.keys).size, s.made.size]).toEqual([2, 1, 1]);
  });

  it('a request and a split do not hold each other back', async () => {
    const s = server();
    s.script.push('lost');
    const asks = createUnansweredAsks();
    const r = screenOn(s, asks);
    KINDS.request.type(r);
    await r.request();
    const m = screenOn(s, asks);
    expect(m.unanswered('split')).toBe(false);
    KINDS.split.type(m);
    await m.createSplit();
    expect(s.made.size).toBe(2);
  });

  it('a request under a spent pass opens empty, and the same intent typed again finds the key (T-1957)', async () => {
    const s = server();
    s.script.push('lost');
    const asks = createUnansweredAsks();
    const spent = createSpentFlows(undefined, () => NOW);
    const first = screenOn(s, asks, { spent });
    KINDS.request.type(first);
    const flow = first.store.get().flow;
    await first.request();
    const again = createPayModel({ pay: s.api, router: memoryRouter('/pay/request'), newKey: () => 'never', now: () => NOW, me: ME, asks, spent }, { flow, recipient: BOB, amountText: '50', note: 'rent' });
    expect([again.store.get().amountText, again.store.get().note]).toEqual(['', '']);
    KINDS.request.type(again);
    await again.request();
    expect([new Set(s.keys).size, s.made.size]).toEqual([1, 1]);
  });

  it('a held press marks no pass as spent (T-1957)', async () => {
    const s = server();
    s.script.push('lost');
    const spent = createSpentFlows(undefined, () => NOW);
    const m = screenOn(s, createUnansweredAsks(), { spent });
    KINDS.request.type(m);
    await m.request();
    KINDS.request.type(m, { amount: '51' });
    await m.request();
    expect([s.keys.length, spent.check(ME, m.store.get().flow)]).toEqual([1, 'free']);
  });

  it.each(['UNAUTHENTICATED', 'FEATURE_OFF'] as const)('a %s on the retry keeps the key and shows beside the line', async (code) => {
    for (const kind of ['request', 'split'] as const) {
      const s = server();
      s.script.push('lost', refusal(code, code === 'UNAUTHENTICATED' ? 401 : 404));
      const m = screenOn(s, createUnansweredAsks());
      KINDS[kind].type(m);
      await KINDS[kind].press(m);
      await KINDS[kind].press(m);
      expect([m.unanswered(kind), m.store.get().error !== undefined]).toEqual([true, true]);
      await KINDS[kind].press(m);
      expect([new Set(s.keys).size, s.made.size]).toEqual([1, 1]);
    }
  });

  it.each(['paid', 'declined', 'cancelled', 'expired'] as const)('a repeat that answers a %s request says so, keeps what was typed, and the next press is a new one', async (status) => {
    const s = server();
    s.script.push('lost');
    let at = NOW.getTime();
    const asks = createUnansweredAsks();
    const m = screenOn(s, asks, { now: () => new Date(at) });
    KINDS.request.type(m);
    await m.request();
    (s.made.get(s.keys[0]!) as { status: string }).status = status;
    await m.request();
    expect(m.store.get()).toMatchObject({ error: { key: `pay.ask.was.${status}` }, sent: false, amountText: '50', note: 'rent', busy: false });
    expect([m.store.get().notice, m.unanswered('request')]).toEqual([undefined, false]);
    // A fast second tap is not read yet.
    await m.request();
    expect(s.keys).toHaveLength(2);
    at += 5_000;
    await m.request();
    expect([new Set(s.keys).size, m.store.get().sent]).toEqual([2, true]);
  });

  it('a repeat that answers a split with a request no longer open says so, and the next press is a new split', async () => {
    const s = server();
    s.script.push('lost');
    const m = screenOn(s, createUnansweredAsks());
    KINDS.split.type(m);
    await m.createSplit();
    (s.made.get(s.keys[0]!) as { requests: { status?: string }[] }).requests[1]!.status = 'cancelled';
    await m.createSplit();
    expect(m.store.get()).toMatchObject({ error: { key: 'pay.ask.split.was' }, split: { totalText: '50', participants: [BOB, CAL] }, busy: false });
    expect([m.store.get().split.created, m.store.get().notice]).toEqual([undefined, undefined]);
    await m.createSplit();
    expect([new Set(s.keys).size, m.store.get().split.created !== undefined]).toEqual([2, true]);
  });

  it.each(['request', 'split'] as const)('a fast double tap does not pass the held press of a %s', async (kind) => {
    const s = server();
    s.script.push('lost');
    let at = NOW.getTime();
    const m = screenOn(s, createUnansweredAsks(), { now: () => new Date(at) });
    KINDS[kind].type(m);
    await KINDS[kind].press(m);
    KINDS[kind].type(m, { amount: '51' });
    await KINDS[kind].press(m);
    at += 200;
    await KINDS[kind].press(m);
    expect(s.keys).toHaveLength(1);
    at += 5_000;
    await KINDS[kind].press(m);
    expect(s.keys).toHaveLength(2);
  });

  it('every edit takes the held mark off, and the screen knows whether the words are those of the open one', async () => {
    const s = server();
    s.script.push('lost', 'lost');
    const m = screenOn(s, createUnansweredAsks());
    KINDS.request.type(m);
    KINDS.split.type(m);
    await m.request();
    await m.createSplit();
    expect([m.sameAsk('request'), m.sameAsk('split')]).toEqual([true, true]);
    const edits = [() => m.setRecipient(CAL), () => m.setAmount('9'), () => m.setNote('x'), () => m.setCurrency('USD'), () => m.setSplitTotal('9'), () => m.addParticipant(ORG_A), () => m.removeParticipant(ORG_A)];
    for (const edit of edits) {
      m.store.patch({ heldBack: true });
      edit();
      expect(m.store.get().heldBack, String(edit)).toBe(false);
    }
    expect([m.sameAsk('request'), m.sameAsk('split')]).toEqual([false, false]);
  });

  it.each(['request', 'split'] as const)('a %s answered after the member left leaves word, and the same words are held once', async (kind) => {
    const s = server();
    s.script.push('hold');
    const asks = createUnansweredAsks();
    const first = screenOn(s, asks);
    const leave = first.attach(kind);
    KINDS[kind].type(first);
    const out = KINDS[kind].press(first);
    leave();
    s.held[0]!();
    await out;
    const again = screenOn(s, asks);
    const away = again.attach(kind);
    expect([again.lateWords(kind).length, again.unanswered(kind)]).toEqual([1, false]);
    KINDS[kind].type(again);
    await KINDS[kind].press(again);
    expect([s.keys.length, again.store.get().heldBack]).toEqual([1, true]);
    await KINDS[kind].press(again);
    expect([s.keys.length, again.lateWords(kind)]).toEqual([2, []]);
    away();
  });

  it.each(['request', 'split'] as const)('word of a %s is gone once its screen showed it and was left', async (kind) => {
    const s = server();
    s.script.push('hold');
    const asks = createUnansweredAsks();
    const first = screenOn(s, asks);
    const leave = first.attach(kind);
    KINDS[kind].type(first);
    const out = KINDS[kind].press(first);
    leave();
    s.held[0]!();
    await out;
    const shows = screenOn(s, asks);
    const away = shows.attach(kind);
    expect(shows.lateWords(kind)).toHaveLength(1);
    away();
    expect(screenOn(s, asks).lateWords(kind)).toEqual([]);
  });

  it.each(['request', 'split'] as const)('with 20 of a %s unanswered a 21st makes no call and says so', async (kind) => {
    const s = server();
    for (let i = 0; i < 20; i++) s.script.push('lost');
    const asks = createUnansweredAsks();
    const spent = createSpentFlows(undefined, () => NOW);
    const m = screenOn(s, asks, { spent });
    for (let i = 0; i < 20; i++) {
      KINDS[kind].type(m, { amount: `${50 + i}` });
      await KINDS[kind].press(m);
      if (m.store.get().heldBack) await KINDS[kind].press(m);
    }
    KINDS[kind].type(m, { amount: '99' });
    await KINDS[kind].press(m);
    await KINDS[kind].press(m);
    expect([s.keys.length, m.store.get().error]).toEqual([20, { key: 'pay.ask.full' }]);
    if (kind === 'request') expect(spent.check(ME, m.store.get().flow)).toBe('free');
  });
});

// T-1754: a consent owed goes to the consent screen and back; a recovery hold reads as its own sentence. Both refusals come before
// the server does anything, so the screen keeps what was typed and the member presses again.
describe('TST-PAY-001 gated refusals on the pay actions (T-1754, REQ-AUTH-003)', () => {
  const UNTIL = '2026-11-11T09:00:00Z';
  const gated = (code: 'CONSENT_REQUIRED' | 'RECOVERY_HOLD') => refusal(code, 403, code === 'RECOVERY_HOLD' ? { restrictedUntil: UNTIL } : {});
  const holdWords = { key: 'common.recoveryHold', vars: { until: new Date(UNTIL).toLocaleString('en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) } };
  const consentAt = (back: string) => `/(auth)/consent?returnTo=${encodeURIComponent(back)}`;
  const owed: PaymentRequest = { id: 'r-owed', requesterPartyId: BOB, payerPartyId: ME, amount: ils('500'), status: 'open', createdAt: NOW.toISOString(), expiresAt: NOW.toISOString() };

  type Action = 'send' | 'previewSend' | 'payRequest' | 'inviteRecipient';
  /** One model at the step of the action, refusing it with `e`; `asked` counts the calls of that action. */
  async function at(action: Action, e: () => unknown, over: Partial<PayDeps> = {}) {
    let asked = 0;
    const refuse = async (): Promise<never> => {
      asked++;
      throw e();
    };
    const x = fakePay({ requests: [{ ...owed }] });
    const api: PayApi = { ...x.api, ...(action === 'send' ? { send: refuse } : action === 'previewSend' ? { preview: refuse } : action === 'payRequest' ? { payRequest: refuse } : {}) };
    const gate = createConsentGate();
    const w = model(api, { gate, ...(action === 'inviteRecipient' ? { inviteRecipient: refuse } : {}), ...over }, { recipient: action === 'inviteRecipient' ? '+972 50-999-9999' : BOB, amountText: '50', note: 'lunch' });
    await w.m.load();
    if (action === 'inviteRecipient') await w.m.goAmount();
    if (action === 'send') w.m.openConfirm();
    const run = () => (action === 'payRequest' ? w.m.payRequest('r-owed') : w.m[action]());
    return { ...w, x, gate, run, asked: () => asked };
  }
  const kept = (m: ReturnType<typeof model>['m']) => {
    const s = m.store.get();
    return [s.recipient, s.amountText, s.note, s.currency, s.confirmKey, s.requests.map((r) => r.status), s.canInvite, s.needsStepUp];
  };
  const address = (flow: string) => `/pay/confirm?to=${BOB}&amount=50&currency=ILS&note=lunch${flow ? `&flow=${flow}` : ''}`;
  const BACK: Record<Action, string> = { send: address(''), previewSend: address(''), payRequest: '/pay/inbox', inviteRecipient: '/pay/recipient' };

  it.each(['send', 'previewSend', 'payRequest', 'inviteRecipient'] as const)('%s: a consent owed goes to the consent screen and back to this step', async (action) => {
    const w = await at(action, () => gated('CONSENT_REQUIRED'));
    const before = kept(w.m);
    await w.run();
    const s = w.m.store.get();
    expect([s.error, s.notice, s.busy, s.previewing]).toEqual([undefined, undefined, false, false]);
    expect(kept(w.m)).toEqual(before);
    expect(w.asked()).toBe(1);
    expect(w.gate.get()).toEqual({ pending: true, returnTo: BACK[action] });
    expect(w.router.current()).toBe(consentAt(BACK[action]));
  });

  it.each(['send', 'previewSend', 'payRequest', 'inviteRecipient'] as const)('%s: a recovery hold reads as its own sentence, and moves nobody', async (action) => {
    const w = await at(action, () => gated('RECOVERY_HOLD'));
    const before = kept(w.m);
    const here = w.router.current();
    await w.run();
    const s = w.m.store.get();
    expect([s.error, s.busy, s.previewing]).toEqual([holdWords, false, false]);
    expect(kept(w.m)).toEqual(before);
    expect(w.asked()).toBe(1);
    expect([w.gate.get().pending, w.router.current()]).toEqual([false, here]);
  });

  it.each([
    ['send', 'closeConfirm'],
    ['previewSend', 'closeConfirm'],
    ['payRequest', 'leave'],
    ['inviteRecipient', 'leave'],
  ] as const)('%s: a refusal that comes after the screen was left (%s) opens no other screen', async (action, how) => {
    for (const code of ['CONSENT_REQUIRED', 'RECOVERY_HOLD'] as const) {
      let leave: () => void = () => undefined;
      const w = await at(action, () => (leave(), gated(code)));
      leave = () => w.m[how]();
      await w.run();
      expect([w.asked(), w.gate.get(), w.router.current()], code).toEqual([1, { pending: false }, '/pay']);
    }
  });

  it('a per-diem send refused after its sheet was closed opens no other screen, and keeps what it has to say', async () => {
    for (const code of ['CONSENT_REQUIRED', 'RECOVERY_HOLD'] as const) {
      let leave: () => void = () => undefined;
      const w = await diem(() => (leave(), gated(code)));
      leave = () => w.m.closeConfirm();
      await w.m.send();
      expect([w.asked(), w.gate.get(), w.router.current()], code).toEqual([1, { pending: false }, '/pay']);
      expect(w.outcome()?.kind, code).toBe('nothing_sent');
    }
  });

  it('a per-diem retry refused after its screen was left opens no other screen', async () => {
    for (const code of ['CONSENT_REQUIRED', 'RECOVERY_HOLD'] as const) {
      let first = true;
      let leave: () => void = () => undefined;
      const w = await diem(() => (first ? ((first = false), new Error('lost')) : (leave(), gated(code))));
      await w.m.send();
      leave = w.closeNotice;
      await w.m.diemRetry();
      expect([w.asked(), w.gate.get(), w.router.current()], code).toEqual([2, { pending: false }, '/pay']);
    }
  });

  it('a press on the screen after an earlier visit of it was left goes to the consent screen as before', async () => {
    const w = await at('send', () => gated('CONSENT_REQUIRED'));
    w.m.closeConfirm();
    w.m.leave();
    w.m.openConfirm();
    await w.run();
    expect(w.router.current()).toBe(consentAt(BACK.send));
  });

  it('a send refused for consent and pressed again after accepting goes out once, under the same key', async () => {
    const x = fakePay({ fail: () => gated('CONSENT_REQUIRED') });
    const gate = createConsentGate();
    const spent = createSpentFlows(memoryStore(), () => NOW);
    const first = model(x.api, { gate, spent }, { recipient: BOB });
    await first.m.load();
    first.m.setAmount('50');
    first.m.setNote('lunch');
    first.m.openConfirm();
    await first.m.send();
    const flow = first.m.store.get().flow;
    expect(gate.get().returnTo).toBe(address(flow));
    // Accepted: the screen at that address builds its model again, and nothing is sent until the member presses.
    gate.set({ pending: false });
    x.setFail(undefined);
    const back = model(x.api, { gate, spent }, seedFromAddress(Object.fromEntries(new URLSearchParams(address(flow).split('?')[1]))));
    await back.m.load();
    back.m.openConfirm();
    expect(x.sends).toEqual([]);
    expect([back.m.store.get().recipient, back.m.store.get().amountText, back.m.store.get().note, back.m.store.get().unanswered]).toEqual([BOB, '50', 'lunch', false]);
    await back.m.send();
    await back.m.send();
    expect(x.sends).toMatchObject([{ toPartyId: BOB, amount: '5000', note: 'lunch' }]);

    // The same model, pressed again: its key is the one it had.
    const y = fakePay({ fail: () => gated('CONSENT_REQUIRED') });
    const same = model(y.api, { gate }, { recipient: BOB, amountText: '50' });
    await same.m.load();
    const key = same.m.openConfirm();
    await same.m.send();
    y.setFail(undefined);
    gate.set({ pending: false });
    await same.m.send();
    expect(y.sends.map((s) => s.key)).toEqual([key]);
  });

  it('an answer that comes after another member signed in moves nobody', async () => {
    let who = ME;
    const w = await at(
      'send',
      () => {
        who = CAL;
        return gated('CONSENT_REQUIRED');
      },
      { member: () => who },
    );
    await w.run();
    expect([w.gate.get(), w.router.current()]).toEqual([{ pending: false }, '/pay']);
  });

  it('the step-up stays the screen\'s own business', async () => {
    const w = await at('send', () => refusal('STEP_UP_REQUIRED', 401));
    await w.run();
    expect([w.m.store.get().needsStepUp, w.gate.get().pending, w.router.current()]).toEqual([true, false, '/pay']);
  });

  /** A sheet for a per-diem send of $50, over the real per-diem service. */
  async function diem(e: () => unknown, locks: 'one_screen' | { request: <T>(n: string, o: unknown, run: (lock: unknown) => Promise<T>) => Promise<T> } = 'one_screen') {
    let asked = 0;
    const items = new Map<string, string>();
    const session = memorySession('d');
    session.signIn({ accessToken: `h.${btoa(JSON.stringify({ sub: ME }))}.s`, refreshToken: 'r', accessExpiresAt: '2099-01-01T00:00:00Z' });
    const api = {
      list: async () => ({ items: [{ enrolmentId: 'e1', institutionId: 'i', institutionName: 'School', hasCard: false }] }),
      sends: async () => ({ items: [] }),
      resolveRecipient: async () => ({ partyId: BOB }),
      send: async () => {
        asked++;
        throw e();
      },
      closeSendKey: async () => ({ closed: true as const }),
    };
    const sends = createPerDiemSends({ api: api as never, openSends: createOpenSends({ getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v) }), session, locks });
    const gate = createConsentGate();
    const w = model(fakePay().api, { gate, perDiem: { api: api as never, sends } }, { recipient: BOB, amountText: '50', source: 'e1' });
    const closeNotice = w.m.diemOpen();
    await w.m.load();
    await w.m.loadPerDiems();
    const outcome = () => {
      const lock = w.m.store.get().lock;
      return lock && lock.state !== 'signed_out' ? lock.kept?.outcome : undefined;
    };
    return { ...w, gate, outcome, closeNotice, asked: () => asked };
  }
  const BACK_DIEM = `/pay/confirm?to=${BOB}&amount=50&currency=USD&from=e1`;

  it('a per-diem send refused for consent goes to the consent screen, and nothing is left to dismiss', async () => {
    const w = await diem(() => gated('CONSENT_REQUIRED'));
    await w.m.send();
    expect([w.m.store.get().busy, w.m.store.get().error, w.m.store.get().diemSaid, w.asked()]).toEqual([false, undefined, undefined, 1]);
    expect(w.router.current()).toBe(consentAt(BACK_DIEM));
    expect(w.outcome()).toBeUndefined();
  });

  it('on the web the advice to look first stays beside it, with no other words', async () => {
    const w = await diem(() => gated('CONSENT_REQUIRED'), { request: (_n, _o, run) => run({}) });
    await w.m.send();
    expect(w.router.current()).toBe(consentAt(BACK_DIEM));
    expect(diemLines(w.outcome()!, undefined, 'en', false).map((l) => l.key)).toEqual(['pay.perDiem.nothing', 'pay.perDiem.lookFirst']);
  });

  it('a per-diem send refused for a recovery hold reads as the hold sentence', async () => {
    const w = await diem(() => gated('RECOVERY_HOLD'));
    await w.m.send();
    expect(diemLines(w.outcome()!, undefined, 'en', false)).toEqual([holdWords, { key: 'pay.perDiem.nothing' }]);
    expect([w.m.store.get().busy, w.asked(), w.router.current()]).toEqual([false, 1, '/pay']);
  });

  it('trying an unanswered per-diem send again: a consent goes to the consent screen, a hold is said, and the key stays', async () => {
    for (const code of ['CONSENT_REQUIRED', 'RECOVERY_HOLD'] as const) {
      let first = true;
      const w = await diem(() => (first ? ((first = false), new Error('lost')) : gated(code)));
      await w.m.send();
      await w.m.diemRetry();
      expect(w.m.store.get().lock?.state, code).toBe('locked');
      expect([w.m.store.get().busy, w.m.store.get().diemOut, w.asked()], code).toEqual([false, true, 2]);
      expect(w.m.store.get().diemSaid, code).toEqual(code === 'RECOVERY_HOLD' ? holdWords : undefined);
      expect(w.router.current(), code).toBe(code === 'RECOVERY_HOLD' ? '/pay' : consentAt('/pay'));
    }
  });
});

const memoryStore = () => {
  const items = new Map<string, string>();
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
};

// T-1281: the ends of the pay screens. A screen says "sent" only of a payment that was, and each refusal leaves a way on.
describe('T-1281 a hold that is over (REQ-PAY-003)', () => {
  const held = async (cancel: () => unknown) => {
    const fake = fakePay({ available: '100000', hold: true });
    const calls: string[] = [];
    const { m } = model({ ...fake.api, cancelTransfer: async (id) => (calls.push(id), cancel() as Transfer) }, {}, { recipient: BOB, amountText: '600' });
    await m.load();
    await m.send();
    return { m, calls, fake };
  };

  it('a refused cancel says it can no longer be cancelled, offers no second cancel and sends nothing again', async () => {
    const { m, calls, fake } = await held(() => {
      throw refusal('IDEMPOTENCY_CONFLICT', 409);
    });
    await m.cancelHold();
    expect(m.store.get()).toMatchObject({ busy: false, holdOver: 't-1', error: { key: 'pay.hold.over' } });
    expect(m.store.get().notice).toBeUndefined();
    await m.cancelHold();
    await m.send();
    expect(calls).toEqual(['t-1']);
    expect(fake.sends).toHaveLength(1);
  });

  it('a cancel with no answer keeps the cancel there to press again', async () => {
    const { m, calls } = await held(() => {
      throw new TypeError('Network request failed');
    });
    await m.cancelHold();
    expect(m.store.get().holdOver).toBeUndefined();
    expect(m.store.get().error).toEqual({ key: 'common.error.generic' });
    await m.cancelHold();
    expect(calls).toEqual(['t-1', 't-1']);
  });
});

describe('T-1281 an answered transfer that was taken back is not "sent" (REQ-PAY-005)', () => {
  it.each([
    ['cancelled', { notice: { key: 'pay.hold.cancelled' }, error: undefined }],
    ['reversed', { notice: undefined, error: { key: 'pay.send.returned' } }],
  ] as const)('a send answered as %s, a retry under its key included', async (state, said) => {
    const fake = fakePay();
    const keys: string[] = [];
    let lost = true;
    const { m } = model(
      {
        ...fake.api,
        async send(input, key) {
          keys.push(key);
          if (lost) {
            lost = false;
            throw new TypeError('Network request failed');
          }
          return { id: 't-1', state, amount: input.amount };
        },
      },
      {},
      { recipient: BOB, amountText: '50' },
    );
    await m.load();
    await m.send();
    await m.send();
    expect(keys).toEqual(['key-1', 'key-1']);
    expect(m.store.get().notice).toEqual(said.notice);
    expect(m.store.get().error).toEqual(said.error);
    expect(m.store.get().result?.state).toBe(state);
    await m.send();
    expect(keys).toHaveLength(2);
  });
});

const owedRow: PaymentRequest = { id: 'r-owed', requesterPartyId: BOB, payerPartyId: ME, amount: ils('700'), status: 'open', createdAt: NOW.toISOString(), expiresAt: '2026-11-24T09:00:00Z' };

describe('T-2101 one key for each attempt at paying a request (REQ-PAY-005)', () => {
  /** A pay press per outcome: `paid` answers, anything else is thrown. */
  const paying = (...outcomes: ('paid' | Error)[]) => {
    const keys: string[] = [];
    const api: PayApi = {
      ...fakePay({ requests: [{ ...owedRow }] }).api,
      async payRequest(_id, key) {
        keys.push(key);
        const o = outcomes.shift() ?? 'paid';
        if (o !== 'paid') throw o;
        return { ...owedRow, status: 'paid', transfer: { id: 'tp-1', state: 'settled', amount: ils('700') } };
      },
    };
    return { api, keys };
  };
  const lost = () => new Error('no answer');
  const refused = () => refusal('INSUFFICIENT_FUNDS', 422);
  const press = async (api: PayApi, times: number) => {
    const { m } = model(api);
    for (let i = 0; i < times; i += 1) await m.payRequest('r-owed');
  };

  it('a press with no answer is retried under its key; once answered, the next press has a new one', async () => {
    const { api, keys } = paying(lost(), lost(), 'paid');
    await press(api, 4);
    expect(keys).toEqual(['key-1', 'key-1', 'key-1', 'key-2']);
  });

  it('a refused press ends its key', async () => {
    const { api, keys } = paying(refused());
    await press(api, 2);
    expect(keys).toEqual(['key-1', 'key-2']);
  });

  it('a refusal after a press with no answer keeps the key', async () => {
    const { api, keys } = paying(lost(), refused());
    await press(api, 3);
    expect(keys).toEqual(['key-1', 'key-1', 'key-1']);
  });

  it('another screen retries under the key of the press with no answer', async () => {
    const { api, keys } = paying(lost());
    await press(api, 1);
    const { m } = model(api, { newKey: () => 'another-key' });
    await m.payRequest('r-owed');
    await m.payRequest('r-owed');
    expect(keys).toEqual(['key-1', 'key-1', 'another-key']);
  });

  it('each request has its own key', async () => {
    const { api, keys } = paying(lost(), lost());
    const { m } = model(api);
    await m.payRequest('r-owed');
    await m.payRequest('r-other');
    expect(keys).toEqual(['key-1', 'key-2']);
  });
});

describe('T-1281 paying a request (REQ-PAY-004, REQ-PAY-005)', () => {
  const answering = async (state: Transfer['state']) => {
    const fake = fakePay({ requests: [{ ...owedRow }] });
    const { m } = model({
      ...fake.api,
      async payRequest() {
        return { ...owedRow, status: state === 'failed' ? 'open' : 'paid', transfer: { id: 'tp-1', state, amount: ils('700') } };
      },
    });
    await m.load();
    await m.payRequest('r-owed');
    return m.store.get();
  };

  it.each([
    ['settled', { key: 'pay.confirm.sent' }, undefined],
    ['pending_hold', undefined, undefined],
    ['cancelled', { key: 'pay.hold.cancelled' }, undefined],
    ['reversed', undefined, { key: 'pay.send.returned' }],
    ['failed', undefined, { key: 'pay.send.failed' }],
  ] as const)('answered %s says what that is', async (state, notice, error) => {
    const s = await answering(state);
    expect(s.notice).toEqual(notice);
    expect(s.error).toEqual(error);
    expect(s.busy).toBe(false);
  });

  const conflict = async (press: 'payRequest' | 'declineRequest', becomes: PaymentRequest['status'], extra: Record<string, unknown>) => {
    const fake = fakePay({ requests: [{ ...owedRow }] });
    const keys: string[] = [];
    const refuse = async (_id: string, key: string): Promise<never> => {
      keys.push(key);
      fake.requests.splice(0, 1, { ...owedRow, status: becomes });
      throw refusal('IDEMPOTENCY_CONFLICT', 409, extra);
    };
    const { m } = model({ ...fake.api, payRequest: refuse, declineRequest: refuse });
    await m.load();
    await m[press]('r-owed');
    return { m, keys };
  };

  it.each(['payRequest', 'declineRequest'] as const)('%s on a request no longer open reads the list again, so its buttons go', async (press) => {
    const { m } = await conflict(press, 'expired', { requestStatus: 'expired' });
    expect(inboxView(m.store.get().requests, ME).owed).toEqual([]);
    expect(m.store.get()).toMatchObject({ busy: false, error: { key: 'pay.inbox.gone' } });
  });

  it('a conflict that leaves the request open is not called closed, and the next press has the same key', async () => {
    const { m, keys } = await conflict('payRequest', 'open', {});
    expect(m.store.get()).toMatchObject({ busy: false, error: { key: 'pay.send.conflict' } });
    await m.payRequest('r-owed');
    expect(keys).toEqual(['key-1', 'key-1']);
  });

  it('when the list cannot be read either, only a refusal that names the request\'s state calls it closed', async () => {
    for (const [extra, key] of [[{ requestStatus: 'paid' }, 'pay.inbox.gone'], [{}, 'pay.send.conflict']] as const) {
      const fake = fakePay({ requests: [{ ...owedRow }] });
      let down = false;
      const { m } = model({
        ...fake.api,
        async listRequests() {
          if (down) throw new TypeError('offline');
          return fake.api.listRequests();
        },
        async payRequest() {
          down = true;
          throw refusal('IDEMPOTENCY_CONFLICT', 409, extra);
        },
      });
      await m.load();
      await m.payRequest('r-owed');
      expect(m.store.get()).toMatchObject({ busy: false, error: { key } });
    }
  });
});

describe('T-1281 an expired request the member asked for can be asked again (REQ-PAY-004)', () => {
  const mine: PaymentRequest = { id: 'r-old', requesterPartyId: ME, payerPartyId: BOB, amount: ils('70050'), note: 'rent', status: 'expired', createdAt: NOW.toISOString(), expiresAt: NOW.toISOString() };

  it('opens the request screen filled in as it was, and sends nothing by itself', async () => {
    const fake = fakePay({ requests: [{ ...mine }] });
    const spent = createSpentFlows(memoryStore(), () => NOW);
    const { m, router } = model(fake.api, { spent });
    await m.load();
    m.askAgain('r-old');
    const at = new URL(router.current(), 'http://app');
    expect(at.pathname).toBe('/pay/request');
    const seed = seedFromAddress(Object.fromEntries(at.searchParams));
    const next = model(fake.api, { spent }, seed).m.store.get();
    expect(next).toMatchObject({ recipient: BOB, amountText: '700.50', currency: 'ILS', note: 'rent' });
    expect(fake.created).toEqual([]);
  });

  it('does nothing for a request the member was asked to pay, or one that is not expired', async () => {
    const theirs: PaymentRequest = { ...mine, id: 'r-theirs', requesterPartyId: BOB, payerPartyId: ME };
    const open: PaymentRequest = { ...mine, id: 'r-open', status: 'open' };
    const { m, router } = model(fakePay({ requests: [theirs, open] }).api);
    await m.load();
    for (const id of ['r-theirs', 'r-open', 'r-unknown']) m.askAgain(id);
    expect(router.current()).toBe('/pay');
  });
});

describe('T-1281 my code and p2p.scanCode (REQ-PAY-013)', () => {
  it.each([
    [{}, 'off'],
    [{ 'p2p.scanCode': false }, 'off'],
    [{ 'p2p.scanCode': true }, 'on'],
  ] as const)('is not usable until the flags are read, then follows the flag (%#)', async (features: Record<string, boolean>, after) => {
    const { m } = model(fakePay().api, { capabilities: async () => ({ features }) });
    expect(m.store.get().codeUse).toBe('asking');
    await m.loadCodeUse();
    expect(m.store.get().codeUse).toBe(after);
  });

  it('a read that fails leaves it unusable, and reading again settles it', async () => {
    let down = true;
    const { m } = model(fakePay().api, {
      capabilities: async () => {
        if (down) throw new TypeError('offline');
        return { features: { 'p2p.scanCode': true } };
      },
    });
    await m.loadCodeUse();
    expect(m.store.get().codeUse).toBe('failed');
    down = false;
    const again = m.loadCodeUse();
    expect(m.store.get().codeUse).toBe('asking');
    await again;
    expect(m.store.get().codeUse).toBe('on');
  });

  it('with no flags to read the code is usable', async () => {
    const { m } = model(fakePay().api);
    await m.loadCodeUse();
    expect(m.store.get().codeUse).toBe('on');
  });
});
