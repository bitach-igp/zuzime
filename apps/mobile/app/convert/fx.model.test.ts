// Convert view model (T-0509). TST-FX-001/002 at the screen: the quote shows rate, markup and total and
// counts down from 30 s; confirming an expired quote answers QUOTE_EXPIRED and the screen fetches a
// fresh one; a step-up keeps the quote's key; a fresh quote is a fresh key.
import { beforeEach, describe, expect, it } from 'vitest';
import { money, format } from '@zuz/domain';
import { ApiError, createClient } from '@zuz/sdk';
import type { Account, ClosedFxKey, FxApi, FxCloseApi, FxConversion, FxQuote } from '../../src/api.ts';
import { intlLocale } from '../../src/i18n.ts';
import { createUnansweredAsks, READ_MS, unansweredAsks } from '../../src/unanswered-asks.ts';
import { createFxModel, markupPercent, other, parseAmount, problemFor } from './fx.model.ts';

const T0 = new Date('2026-11-10T09:00:00Z');
beforeEach(() => unansweredAsks.clear());
const problem = (code: string, status: number, extra: Record<string, unknown> = {}) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra } as never);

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
  const api: FxApi & FxCloseApi = {
    closeKey: async () => ({ closed: true }),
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

// T-1962: one key for one amount until its answer is known, against a server that keeps keys as T-1965 does.
type Convert = 'ok' | 'lost-after' | 'lost-before' | 'pending' | 'hold' | { throws: unknown };

function server() {
  const quotes = new Map<string, { minor: string; currency: 'USD' | 'ILS' }>();
  const made = new Map<string, FxConversion>();
  const pending = new Set<string>();
  const closed = new Set<string>();
  const sent: { quoteId: string; key: string }[] = [];
  const closes: { key: string; member: string }[] = [];
  const script: Convert[] = [];
  const held: (() => void)[] = [];
  let n = 0;
  let closeFails: unknown;
  let now = T0.getTime();
  const problem = (status: number, code: string, extra: object = {}) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra } as never);
  const settle = (quoteId: string, key: string): FxConversion => {
    const from = quotes.get(quoteId)!;
    const c = made.get(key) ?? { conversionId: `fxc_${made.size + 1}`, quoteId, from, total: { minor: '36822', currency: 'ILS' as const }, status: 'settled' as const };
    made.set(key, c);
    return c;
  };
  const api: FxApi & FxCloseApi = {
    async quote(input) {
      const quoteId = `fxq_${++n}`;
      quotes.set(quoteId, input.from);
      return { quoteId, from: input.from, total: { minor: '36822', currency: input.to }, markup: { minor: '278', currency: input.to }, markupBps: 75, rate: '3.710000', quotedAt: new Date(now).toISOString(), expiresAt: new Date(now + 30_000).toISOString() } as FxQuote;
    },
    async convert(quoteId, key) {
      sent.push({ quoteId, key });
      const how = script.shift() ?? 'ok';
      if (typeof how === 'object') throw how.throws;
      if (made.has(key)) return made.get(key)!;
      if (closed.has(key)) throw problem(409, 'IDEMPOTENCY_CONFLICT', { reason: 'start_new_conversion' });
      if (how === 'lost-before') throw new TypeError('Network request failed');
      if (how === 'pending') {
        pending.add(key);
        throw problem(503, 'PROVIDER_UNAVAILABLE');
      }
      if (how === 'hold') {
        await new Promise<void>((r) => held.push(r));
        if (closed.has(key)) throw problem(409, 'IDEMPOTENCY_CONFLICT', { reason: 'start_new_conversion' });
      }
      const c = settle(quoteId, key);
      if (how === 'lost-after') throw new TypeError('Network request failed');
      return c;
    },
    async closeKey(key, member) {
      closes.push({ key, member });
      if (closeFails) throw closeFails;
      const c = made.get(key);
      if (c) return { closed: false, conversion: c } as ClosedFxKey;
      if (pending.has(key)) return { closed: false };
      closed.add(key);
      return { closed: true };
    },
  };
  return {
    api, sent, closes, made, quotes, problem, script, held,
    failClose: (e: unknown) => void (closeFails = e),
    pass: (ms: number) => void (now += ms),
    now: () => new Date(now),
  };
}

function rig(s = server(), asks = createUnansweredAsks(), member = () => 'me') {
  let k = 0;
  const open = async (amount = '100', available = '50000') => {
    const accounts = async () => ({ items: [{ id: 'u', currency: 'USD', settled: { minor: available, currency: 'USD' }, holds: { minor: '0', currency: 'USD' }, available: { minor: available, currency: 'USD' } }] as Account[] });
    const m = createFxModel({ fx: s.api, accounts, newKey: () => `key-${++k}`, now: s.now, asks, member });
    await m.load();
    m.setAmount(amount);
    return m;
  };
  /** A quote and a confirm on a new screen. */
  const convert = async (amount = '100') => {
    const m = await open(amount);
    await m.getQuote();
    await m.confirm();
    return m;
  };
  return { s, asks, open, convert };
}
const keys = (s: ReturnType<typeof server>) => [...new Set(s.sent.map((x) => x.key))];

describe('T-1962 one amount keeps one key until its answer is known', () => {
  it('a double tap makes one call', async () => {
    const t = rig();
    const m = await t.open();
    await m.getQuote();
    await Promise.all([m.confirm(), m.confirm()]);
    expect([t.s.sent.length, t.s.made.size]).toEqual([1, 1]);
  });

  it.each([
    ['a lost answer', 'lost-before' as Convert],
    ['a 500', { throws: Object.assign(new Error('x'), { status: 500 }) } as Convert],
    ['a timeout', { throws: Object.assign(new Error('timed out'), { name: 'AbortError' }) } as Convert],
    ['an answer that cannot be read', { throws: new SyntaxError('Unexpected token <') } as Convert],
  ])('%s: confirming again while the quote lives sends the same key and quote, and converts once', async (_n, how) => {
    const t = rig();
    t.s.script.push(how);
    const m = await t.open();
    await m.getQuote();
    await m.confirm();
    expect(m.openLine()).toBe('this');
    await m.confirm();
    expect(t.s.sent).toEqual([t.s.sent[0], t.s.sent[0]]);
    expect([t.s.made.size, m.openLine(), m.store.get().result?.conversionId]).toEqual([1, undefined, 'fxc_1']);
  });

  it('an unreadable 201 keeps the key', async () => {
    const t = rig();
    const real = t.s.api.convert;
    t.s.api.convert = async (q, k) => (await real(q, k), {} as FxConversion);
    const m = await t.convert();
    expect([m.openLine(), m.store.get().result]).toEqual(['this', undefined]);
  });

  it('left and come back: the key is closed before any quote, and a call that landed is told, not repeated', async () => {
    const t = rig();
    t.s.script.push('lost-after');
    await t.convert();
    const back = await t.open('100', '40000');
    await back.getQuote();
    expect(t.s.closes).toEqual([{ key: keys(t.s)[0], member: 'me' }]);
    expect(back.store.get()).toMatchObject({ quote: undefined, notice: { key: 'fx.wasConverted', vars: { total: '₪368.22' } } });
    expect([t.s.sent.length, t.s.made.size, back.openLine()]).toEqual([1, 1, undefined]);
    // A fast second tap does not quote; a read one does, under a new key.
    await back.getQuote();
    expect(back.store.get().quote).toBeUndefined();
    t.s.pass(READ_MS);
    await back.getQuote();
    await back.confirm();
    expect([keys(t.s).length, t.s.made.size]).toEqual([2, 2]);
  });

  it('closed: told that nothing was converted, with a fresh quote that a fast tap cannot confirm', async () => {
    const t = rig();
    t.s.script.push('lost-before');
    await t.convert();
    const back = await t.open();
    await back.getQuote();
    expect(back.store.get()).toMatchObject({ notice: { key: 'fx.nothingConverted' }, quote: { quoteId: 'fxq_2' } });
    await back.confirm();
    expect(t.s.sent).toHaveLength(1);
    t.s.pass(READ_MS);
    await back.confirm();
    expect(t.s.sent).toHaveLength(2);
    expect([keys(t.s).length, t.s.made.size]).toEqual([2, 1]);
  });

  it('the amount set aside does not stand in the way of closing its key', async () => {
    const t = rig();
    t.s.script.push('pending');
    await t.convert('400');
    const back = await t.open('400', '10000');
    await back.getQuote();
    expect(t.s.closes).toHaveLength(1);
    expect(back.store.get()).toMatchObject({ notice: { key: 'fx.processing' }, quote: undefined });
  });

  it('still being processed: the key stays, no quote is asked, and another amount is a new one only after the line', async () => {
    const t = rig();
    t.s.script.push('pending');
    await t.convert();
    const back = await t.open();
    for (let i = 0; i < 2; i += 1) await back.getQuote();
    expect([back.openLine(), back.store.get().quote, t.s.quotes.size, t.s.closes.length]).toEqual(['this', undefined, 1, 2]);
    back.setAmount('50');
    expect(back.openLine()).toBe('other');
    await back.getQuote();
    expect(back.store.get().quote).toBeUndefined();
    t.s.pass(READ_MS);
    await back.getQuote();
    await back.confirm();
    expect([keys(t.s).length, t.s.made.size]).toEqual([2, 1]);
  });

  it.each([
    ['no answer', new TypeError('Network request failed'), 'fx.checkFailed'],
    ['a refusal', new ApiError(429, { type: 'about:blank', title: 'RATE_LIMITED', status: 429, code: 'RATE_LIMITED' } as never), 'fx.checkFailed'],
    ['a conflict with no reason', new ApiError(409, { type: 'about:blank', title: 'IDEMPOTENCY_CONFLICT', status: 409, code: 'IDEMPOTENCY_CONFLICT' } as never), 'fx.checkFailed'],
  ])('close answers %s: the key stays and no quote is asked; a later try closes it', async (_n, e, words) => {
    const t = rig();
    t.s.script.push('lost-before');
    await t.convert();
    t.s.failClose(e);
    const back = await t.open();
    await back.getQuote();
    expect([back.store.get().error?.key, back.store.get().quote, back.openLine(), back.store.get().busy]).toEqual([words, undefined, 'this', false]);
    t.s.failClose(undefined);
    await back.getQuote();
    expect(back.store.get().notice?.key).toBe('fx.nothingConverted');
  });

  it('another operation holds the key: it goes, and the member is sent to support', async () => {
    const t = rig();
    t.s.script.push('lost-before');
    await t.convert();
    t.s.failClose(t.s.problem(409, 'IDEMPOTENCY_CONFLICT', { reason: 'other_operation' }));
    const back = await t.open();
    await back.getQuote();
    expect([back.store.get().error?.key, back.store.get().quote, back.openLine()]).toEqual(['fx.unconfirmed', undefined, undefined]);
  });

  it('the first call still running when the key is closed: it converts nothing, and its late refusal touches nothing newer', async () => {
    const t = rig();
    t.s.script.push('hold');
    const first = await t.open();
    const leave = first.attach();
    await first.getQuote();
    const out = first.confirm();
    await Promise.resolve();
    leave();
    const back = await t.open();
    await back.getQuote();
    expect(back.store.get().notice?.key).toBe('fx.nothingConverted');
    t.s.pass(READ_MS);
    t.s.script.push('lost-before');
    await back.confirm();
    t.s.held[0]!();
    await out;
    expect([t.s.made.size, back.openLine()]).toEqual([0, 'this']);
  });

  it('a lone QUOTE_EXPIRED ends the key and quotes again; after an unknown try it closes first', async () => {
    const lone = rig();
    lone.s.script.push({ throws: lone.s.problem(409, 'QUOTE_EXPIRED') });
    const m = await lone.convert();
    expect([lone.s.closes.length, m.store.get().quote?.quoteId, m.openLine()]).toEqual([0, 'fxq_2', undefined]);
    const t = rig();
    t.s.script.push('lost-before', { throws: t.s.problem(409, 'QUOTE_EXPIRED') });
    const n = await t.convert();
    await n.confirm();
    expect(t.s.closes).toHaveLength(1);
    expect(n.store.get()).toMatchObject({ notice: { key: 'fx.nothingConverted' }, quote: { quoteId: 'fxq_2' } });
  });

  it('the quote run out on the screen with an unknown try: confirming at zero closes first', async () => {
    const t = rig();
    t.s.script.push('lost-after');
    const m = await t.convert();
    t.s.pass(31_000);
    await m.confirm();
    expect([t.s.closes.length, t.s.sent.length, m.store.get().notice?.key, m.store.get().quote]).toEqual([1, 1, 'fx.wasConverted', undefined]);
  });

  it.each([
    ['QUOTE_EXPIRED with a transfer', 409, 'QUOTE_EXPIRED', { transferId: 't1' }],
    ['VALIDATION_FAILED with a transfer', 400, 'VALIDATION_FAILED', { transferId: 't1' }],
    ['a closed key', 409, 'IDEMPOTENCY_CONFLICT', { reason: 'start_new_conversion' }],
  ])('%s is final, whatever is out: the key goes and it says nothing was converted', async (_n, status, code, extra) => {
    const t = rig();
    t.s.script.push('lost-before', { throws: t.s.problem(status, code, extra) });
    const m = await t.convert();
    await m.confirm();
    expect([m.openLine(), m.store.get().notice?.key, m.store.get().error, t.s.closes.length]).toEqual([undefined, 'fx.notConverted', undefined, 0]);
    expect(m.store.get().quote?.quoteId).toBe('fxq_2');
  });

  it('a conflict keeps the key and drops the quote, so the next press closes it', async () => {
    const t = rig();
    t.s.script.push({ throws: t.s.problem(409, 'IDEMPOTENCY_CONFLICT') });
    const m = await t.convert();
    expect([m.openLine(), m.store.get().quote]).toEqual(['this', undefined]);
    await m.getQuote();
    expect(t.s.closes).toHaveLength(1);
  });

  it('a screen left before the answer: the next one is told, and the same amount is not quoted unread', async () => {
    const t = rig();
    t.s.script.push('hold');
    const first = await t.open();
    const leave = first.attach();
    await first.getQuote();
    const out = first.confirm();
    await Promise.resolve();
    leave();
    t.s.held[0]!();
    await out;
    const back = await t.open();
    const leaveBack = back.attach();
    expect(back.landed()).toBe(true);
    await back.getQuote();
    expect(back.store.get().quote).toBeUndefined();
    t.s.pass(READ_MS);
    await back.getQuote();
    expect(back.store.get().quote).toBeDefined();
    leaveBack();
    expect(t.asks.landed('me', 'convert')).toBe(false);
  });

  it('a screen left while the close answers: a conversion it found is kept for the next screen, and no quote is asked', async () => {
    const t = rig();
    t.s.script.push('lost-after');
    await t.convert();
    const back = await t.open();
    const leave = back.attach();
    const closing = back.getQuote();
    leave();
    await closing;
    expect([t.asks.landed('me', 'convert'), t.s.quotes.size]).toEqual([true, 1]);
  });

  it('the amount changed while the key was closing: no quote for the old one', async () => {
    const t = rig();
    t.s.script.push('lost-before');
    await t.convert();
    const back = await t.open();
    const closing = back.getQuote();
    back.setAmount('50');
    await closing;
    expect([back.store.get().quote, t.s.quotes.size]).toEqual([undefined, 1]);
  });

  it('another member never gets the key, and sign-out empties it', async () => {
    let who = 'me';
    const t = rig(server(), createUnansweredAsks(), () => who);
    t.s.script.push('lost-before');
    await t.convert();
    who = 'them';
    const theirs = await t.open();
    expect(theirs.openLine()).toBeUndefined();
    await theirs.getQuote();
    await theirs.confirm();
    expect([keys(t.s).length, t.s.closes.length]).toEqual([2, 0]);
    who = 'me';
    t.asks.clear();
    expect((await t.open()).openLine()).toBeUndefined();
  });

  it('twenty amounts without an answer: a 21st is neither quoted nor sent, and one of the twenty still closes', async () => {
    const t = rig();
    for (let i = 1; i <= 20; i += 1) await t.asks.send({ member: 'me', kind: 'convert', intent: ['USD', String(i * 100)] }, () => `old-${i}`, async () => Promise.reject(new TypeError('x')), () => true).catch(() => undefined);
    const m = await t.open('100.5');
    await m.getQuote();
    t.s.pass(READ_MS);
    await m.getQuote();
    expect([m.store.get().error?.key, t.s.quotes.size]).toEqual(['fx.full', 0]);
    m.setAmount('1');
    await m.getQuote();
    expect(t.s.closes).toEqual([{ key: 'old-1', member: 'me' }]);
  });
});
