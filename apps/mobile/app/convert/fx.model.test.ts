// Convert view model (T-0509). TST-FX-001/002 at the screen: the quote shows rate, markup and total and
// counts down from 30 s; confirming an expired quote answers QUOTE_EXPIRED and the screen fetches a
// fresh one; a step-up keeps the quote's key; a fresh quote is a fresh key.
import { describe, expect, it } from 'vitest';
import { money, format } from '@zuz/domain';
import { ApiError, createClient } from '@zuz/sdk';
import type { Account, FxApi, FxConversion, FxQuote } from '../../src/api.ts';
import { intlLocale } from '../../src/i18n.ts';
import { createFxModel, markupPercent, other, parseAmount, problemFor } from './fx.model.ts';

const T0 = new Date('2026-11-10T09:00:00Z');
const problem = (code: string, status: number, extra: Record<string, unknown> = {}) => Object.assign(new Error(code), { code, status, ...extra });

// T-1423: a refusal thrown by the SDK itself, caught from the given POST.
async function sdkRefusal(status: number, body: Record<string, unknown>, path: '/fx/quotes' | '/fx/conversions' = '/fx/quotes'): Promise<ApiError> {
  const fetch = (async () => new Response(JSON.stringify({ type: 'about:blank', title: String(body['code']), status, detail: 'd', traceId: 't', ...body }), { status, headers: { 'content-type': 'application/problem+json' } })) as unknown as typeof globalThis.fetch;
  const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su', newIdempotencyKey: () => 'key-12345678' });
  const e = await client.post(path, { body: { from: { minor: '10000', currency: 'USD' }, to: 'ILS', quoteId: 'fxq_1' } as never, idempotencyKey: 'key-12345678' }).then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(ApiError);
  return e as ApiError;
}

/** `serverAheadMs`: how far the server's clock runs ahead of the phone's (T-0533). */
function fakeFx(opts: { expiredOnce?: boolean; stepUpOnce?: boolean; serverAheadMs?: number; failQuote?: unknown; failConvert?: unknown } = {}) {
  const quotes: { key: string; from: string; to: string }[] = [];
  const converts: { quoteId: string; key: string }[] = [];
  let expired = opts.expiredOnce ?? false;
  let stepUp = opts.stepUpOnce ?? false;
  let n = 0;
  let now = T0;
  const server = () => now.getTime() + (opts.serverAheadMs ?? 0);
  const api: FxApi = {
    async quote(input, key) {
      if (opts.failQuote) throw opts.failQuote;
      quotes.push({ key, from: input.from.minor, to: input.to });
      const minor = BigInt(input.from.minor);
      const gross = input.to === 'ILS' ? minor * 371n / 100n : minor * 269_542n / 1_000_000n;
      const markup = (gross * 75n + 5_000n) / 10_000n;
      const q: FxQuote = { quoteId: `fxq_${++n}`, from: input.from, total: { minor: (gross - markup).toString(), currency: input.to }, markup: { minor: markup.toString(), currency: input.to }, markupBps: 75, rate: input.to === 'ILS' ? '3.710000' : '0.269542', quotedAt: new Date(server()).toISOString(), expiresAt: new Date(server() + 30_000).toISOString() };
      return q;
    },
    async convert(quoteId, key) {
      if (opts.failConvert) throw opts.failConvert;
      if (stepUp) {
        stepUp = false;
        throw problem('STEP_UP_REQUIRED', 401);
      }
      if (expired) {
        expired = false;
        throw problem('QUOTE_EXPIRED', 409, { quoteId });
      }
      converts.push({ quoteId, key });
      const c: FxConversion = { conversionId: `fxc_${converts.length}`, quoteId, from: { minor: '10000', currency: 'USD' }, total: { minor: '36822', currency: 'ILS' }, status: 'settled' };
      return c;
    },
  };
  const accounts = async () => ({ items: [{ id: 'u', currency: 'USD', settled: { minor: '50000', currency: 'USD' }, holds: { minor: '0', currency: 'USD' }, available: { minor: '50000', currency: 'USD' } }, { id: 'i', currency: 'ILS', settled: { minor: '0', currency: 'ILS' }, holds: { minor: '0', currency: 'ILS' }, available: { minor: '0', currency: 'ILS' } }] as Account[] });
  return { api, accounts, quotes, converts, setNow: (d: Date) => void (now = d), nowRef: () => now };
}

describe('helpers', () => {
  it('parses amounts, swaps currencies and formats the markup', () => {
    expect(parseAmount('100', 'USD')).toEqual({ amount: { minor: 10_000n, currency: 'USD' } });
    expect(parseAmount('0', 'USD')).toEqual({ problem: 'fx.amount.zero' });
    expect(parseAmount('x', 'USD')).toEqual({ problem: 'fx.amount.invalid' });
    expect(other('USD')).toBe('ILS');
    expect(other('ILS')).toBe('USD');
    expect(markupPercent(75)).toBe('0.75%');
    expect(markupPercent(100)).toBe('1%');
    expect(markupPercent(0)).toBe('0%');
    expect(problemFor(problem('QUOTE_EXPIRED', 409), 'en')).toBe('expired');
  });

  it('X1, X4: the SDK-built INSUFFICIENT_FUNDS reads the server\'s amount, or says there is none', async () => {
    const e = await sdkRefusal(422, { code: 'INSUFFICIENT_FUNDS', available: '1234', currency: 'USD' });
    expect(problemFor(e, 'en')).toEqual({ key: 'fx.insufficient', vars: { available: '$12.34' } });
    expect(problemFor(e, 'he')).toEqual({ key: 'fx.insufficient', vars: { available: format(money(1234n, 'USD'), intlLocale('he')) } });
    expect(problemFor(await sdkRefusal(422, { code: 'INSUFFICIENT_FUNDS' }), 'en')).toEqual({ key: 'fx.insufficientNoAmount' });
    expect(problemFor(await sdkRefusal(422, { code: 'INSUFFICIENT_FUNDS', available: '1234', currency: 'EUR' }), 'en')).toEqual({ key: 'fx.insufficientNoAmount' });
  });
});

describe('TST-FX-001/002 at the screen', () => {
  it('a $100 quote shows rate, markup and total, counts down 30 s, and converts once under the quote\'s key', async () => {
    const f = fakeFx();
    let k = 0;
    const m = createFxModel({ fx: f.api, accounts: f.accounts, newKey: () => `k${++k}`, now: f.nowRef });
    await m.load();
    expect(m.store.get()).toMatchObject({ mode: 'ready', from: 'USD' });
    m.setAmount('100');
    await m.getQuote();
    const s = m.store.get();
    expect(f.quotes).toEqual([{ key: 'k1', from: '10000', to: 'ILS' }]);
    expect(s.quote).toMatchObject({ rate: '3.710000', markupBps: 75, markup: { minor: '278', currency: 'ILS' }, total: { minor: '36822', currency: 'ILS' } });
    expect(s).toMatchObject({ convertKey: 'k2', secondsLeft: 30 });
    f.setNow(new Date(T0.getTime() + 12_000));
    m.tick();
    expect(m.store.get().secondsLeft).toBe(18);
    await m.confirm();
    expect(f.converts).toEqual([{ quoteId: 'fxq_1', key: 'k2' }]);
    expect(m.store.get()).toMatchObject({ result: { conversionId: 'fxc_1', status: 'settled' }, quote: undefined, notice: { key: 'fx.done', vars: { total: '₪368.22' } } });
    m.reset();
    expect(m.store.get()).toMatchObject({ amountText: '', result: undefined });
  });

  it('a phone clock days behind the server still sees a 30 s lock, and the quote drops 30 s later, not days (T-0533)', async () => {
    const f = fakeFx({ serverAheadMs: 5 * 86_400_000 });
    const m = createFxModel({ fx: f.api, accounts: f.accounts, newKey: () => 'k', now: f.nowRef });
    await m.load();
    m.setAmount('100');
    await m.getQuote();
    expect(m.store.get().secondsLeft).toBe(30);
    f.setNow(new Date(T0.getTime() + 31_000));
    m.tick();
    expect(m.store.get()).toMatchObject({ quote: undefined, secondsLeft: 0, notice: { key: 'fx.expired' } });
  });

  it('the countdown reaching zero drops the quote; confirming at zero, or getting QUOTE_EXPIRED, fetches a fresh quote with a fresh key', async () => {
    const f = fakeFx({ expiredOnce: true });
    let k = 0;
    const m = createFxModel({ fx: f.api, accounts: f.accounts, newKey: () => `k${++k}`, now: f.nowRef });
    await m.load();
    m.setAmount('100');
    await m.getQuote();
    expect(m.store.get().quote?.quoteId).toBe('fxq_1');
    // The server says expired (its clock is the one that counts): a fresh quote, a fresh key, and the member is told.
    await m.confirm();
    expect(f.converts).toEqual([]);
    expect(m.store.get()).toMatchObject({ quote: { quoteId: 'fxq_2' }, convertKey: 'k4', notice: { key: 'fx.expired' }, busy: false });
    // The clock runs out locally: the quote is dropped with the notice, and a confirm at zero refreshes instead of calling the server.
    f.setNow(new Date(f.nowRef().getTime() + 31_000));
    m.tick();
    expect(m.store.get()).toMatchObject({ quote: undefined, secondsLeft: 0, notice: { key: 'fx.expired' } });
    await m.getQuote();
    expect(m.store.get().quote?.quoteId).toBe('fxq_3');
    f.setNow(new Date(f.nowRef().getTime() + 31_000));
    await m.confirm();
    expect(f.converts).toEqual([]);
    expect(m.store.get().quote?.quoteId).toBe('fxq_4');
    await m.confirm();
    expect(f.converts).toEqual([{ quoteId: 'fxq_4', key: 'k8' }]);
  });

  it('a step-up keeps the quote and its key; insufficient funds and bad amounts are refused before any quote', async () => {
    const f = fakeFx({ stepUpOnce: true });
    let k = 0;
    const m = createFxModel({ fx: f.api, accounts: f.accounts, newKey: () => `k${++k}`, now: f.nowRef });
    await m.load();
    m.setAmount('abc');
    await m.getQuote();
    expect(m.store.get().error).toEqual({ key: 'fx.amount.invalid' });
    m.setAmount('600');
    await m.getQuote();
    expect(m.store.get().error).toEqual({ key: 'fx.insufficient', vars: { available: '$500.00' } });
    expect(f.quotes).toEqual([]);
    m.swap();
    expect(m.store.get().from).toBe('ILS');
    m.swap();
    m.setAmount('100');
    await m.getQuote();
    await m.confirm();
    expect(m.store.get()).toMatchObject({ needsStepUp: true, quote: { quoteId: 'fxq_1' }, convertKey: 'k2' });
    m.stepUpDone();
    await m.confirm();
    expect(f.converts).toEqual([{ quoteId: 'fxq_1', key: 'k2' }]);
  });
});

describe('T-1423 the server\'s amount at the screen', () => {
  it('X2: a quote refused for funds shows the server\'s available, not the cached purse', async () => {
    const failQuote = await sdkRefusal(422, { code: 'INSUFFICIENT_FUNDS', available: '20000', currency: 'USD' });
    const f = fakeFx({ failQuote });
    const m = createFxModel({ fx: f.api, accounts: f.accounts, newKey: () => 'k', now: f.nowRef });
    await m.load();
    m.setAmount('100');
    await m.getQuote();
    expect(m.store.get()).toMatchObject({ error: { key: 'fx.insufficient', vars: { available: '$200.00' } }, quote: undefined, busy: false });
  });

  it('X3: a conversion refused for funds shows the server\'s available and keeps the quote and key', async () => {
    const failConvert = await sdkRefusal(422, { code: 'INSUFFICIENT_FUNDS', available: '5000', currency: 'USD' }, '/fx/conversions');
    const f = fakeFx({ failConvert });
    let k = 0;
    const m = createFxModel({ fx: f.api, accounts: f.accounts, newKey: () => `k${++k}`, now: f.nowRef });
    await m.load();
    m.setAmount('100');
    await m.getQuote();
    const { quote, convertKey } = m.store.get();
    await m.confirm();
    expect(m.store.get()).toMatchObject({ error: { key: 'fx.insufficient', vars: { available: '$50.00' } }, quote, convertKey, busy: false });
    expect(f.converts).toEqual([]);
  });
});

describe('TST-FX-001 the typed amount (T-1892)', () => {
  it.each(['1,50', '1 50', '12,5'])('%j shows the invalid words and asks for no quote', async (text) => {
    const f = fakeFx();
    const m = createFxModel({ fx: f.api, accounts: f.accounts, newKey: () => 'k', now: f.nowRef });
    await m.load();
    m.setAmount(text);
    await m.getQuote();
    expect(m.store.get().error).toEqual({ key: 'fx.amount.invalid' });
    expect(f.quotes).toEqual([]);
  });

  it('grouped and decimal amounts read as written', () => {
    expect(parseAmount('1,500', 'USD')).toEqual({ amount: { minor: 150_000n, currency: 'USD' } });
    expect(parseAmount('1500.5', 'ILS')).toEqual({ amount: { minor: 150_050n, currency: 'ILS' } });
  });
});
