// Convert view model (T-0509). TST-FX-001/002 at the screen: the quote shows rate, markup and total and
// counts down from 30 s; confirming an expired quote answers QUOTE_EXPIRED and the screen fetches a
// fresh one; a step-up keeps the quote's key; a fresh quote is a fresh key.
import { beforeEach, describe, expect, it } from 'vitest';
import { ERROR_CODES, money, format } from '@zuz/domain';
import { ApiError, createClient, type ApiProblem } from '@zuz/sdk';
import type { Account, ClosedFxKey, FxApi, FxCloseApi, FxConversion, FxListApi, FxListItem, FxQuote } from '../../src/api.ts';
import { intlLocale } from '../../src/i18n.ts';
import { createConsentGate } from '../../src/consent.ts';
import { createRefusals, type Refusals } from '../../src/refusals.ts';
import { memoryRouter } from '../../src/navigation.ts';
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
  const api: FxApi & FxCloseApi & FxListApi = {
    closeKey: async () => ({ closed: true }),
    conversions: async () => [],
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
    expect(m.store.get()).toMatchObject({ quote: undefined, secondsLeft: 0, notice: { key: 'fx.ranOut' } });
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
    expect(m.store.get()).toMatchObject({ quote: undefined, secondsLeft: 0, notice: { key: 'fx.ranOut' } });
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
  let holdQuote = false;
  const api: FxApi & FxCloseApi & FxListApi = {
    async quote(input) {
      const quoteId = `fxq_${++n}`;
      if (holdQuote) {
        holdQuote = false;
        await new Promise<void>((r) => held.push(r));
      }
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
    conversions: async () => [],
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
    holdNextQuote: () => void (holdQuote = true),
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
    expect(back.lateWords()).toMatchObject([{ key: 'fx.landed', vars: { amount: '$100.00' } }]);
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

describe('T-1962 review: a quote is only for what is typed, and every outcome is told', () => {
  it('an older quote that answers after the amount was typed back is dropped', async () => {
    const t = rig();
    t.s.script.push('lost-before');
    const m = await t.convert();
    m.setAmount('50');
    await m.getQuote();
    t.s.pass(READ_MS);
    t.s.holdNextQuote();
    const quoting = m.getQuote();
    m.setAmount('100');
    t.s.held[0]!();
    await quoting;
    expect([m.store.get().quote, m.store.get().busy]).toEqual([undefined, false]);
    await m.confirm();
    expect(t.s.sent).toHaveLength(1);
  });

  it('a screen under a newer one is not in front of the member: its answer is left as a word', async () => {
    const t = rig();
    t.s.script.push('hold');
    const first = await t.open();
    first.attach();
    await first.getQuote();
    const out = first.confirm();
    await Promise.resolve();
    const newer = await t.open();
    newer.attach();
    t.s.held[0]!();
    await out;
    expect(newer.lateWords()).toMatchObject([{ key: 'fx.landed' }]);
  });

  it.each(['amount', 'member'] as const)('a quote that no longer matches the %s is not converted', async (what) => {
    let who = 'me';
    const t = rig(server(), createUnansweredAsks(), () => who);
    const m = await t.open();
    await m.getQuote();
    if (what === 'member') who = 'them';
    else m.store.patch({ amountText: '50' });
    await m.confirm();
    expect([t.s.sent.length, m.store.get().quote]).toEqual([0, undefined]);
  });
});

/** A small seeded generator, so a failing sequence can be run again by its number. */
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const settled = () => new Promise<void>((r) => setTimeout(r, 0));

describe('T-1962 any order of presses, answers, edits and leavings', () => {
  it('only the typed amount converts, never one the screen promised to check, and what was answered off the screen is told once', async () => {
    const counts = { made: 0, words: 0, closes: 0 };
    for (let seed = 1; seed <= 300; seed += 1) {
      const random = seeded(seed);
      const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
      const refusal = (status: number, code: string, extra: object = {}) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra } as never);
      const asks = createUnansweredAsks();
      let at = T0.getTime();
      let keys = 0;
      let quoteNo = 0;
      const quotes = new Map<string, FxQuote['from']>();
      const made = new Map<string, FxConversion>();
      const closed = new Set<string>();
      const sent = new Set<string>();
      type Call = { key?: string; from: number; answer: (how: 'ok' | 'lost' | 'refused') => void };
      const calls: Call[] = [];
      let screens = 0;
      const owed = new Map<string, number | undefined>();
      let current: { id: number; model: ReturnType<typeof createFxModel>; leave: () => void } | undefined;
      /** The amount the last screen said it had no answer about. */
      let promised: string | undefined;
      const trail: string[] = [];
      const why = () => `seed ${seed}: ${trail.join(', ')}`;
      const render = () => {
        if (!current) return;
        const { model, id } = current;
        promised = model.openLine() === 'this' ? model.store.get().amountText : undefined;
        if (model.store.get().result) return;
        for (const w of model.lateWords()) {
          if (!owed.has(w.id)) continue;
          expect(owed.get(w.id) ?? id, why()).toBe(id);
          owed.set(w.id, id);
        }
      };
      const open = async () => {
        const id = ++screens;
        const held = <T>(key: string | undefined, answer: (how: 'ok' | 'lost' | 'refused') => T) =>
          new Promise<T>((resolve, reject) => {
            calls.push({ ...(key ? { key } : {}), from: id, answer: (how) => { try { resolve(answer(how)); } catch (e) { reject(e); } } });
          });
        const lost = () => new TypeError('Network request failed');
        const fx: FxApi & FxCloseApi & FxListApi = {
          quote: (input) =>
            held(undefined, (how) => {
              if (how === 'lost' && random() < 0.3) throw lost();
              const quoteId = `q${++quoteNo}`;
              quotes.set(quoteId, input.from);
              return { quoteId, from: input.from, total: { minor: '36822', currency: input.to }, markup: { minor: '278', currency: input.to }, markupBps: 75, rate: '3.710000', quotedAt: new Date(at).toISOString(), expiresAt: new Date(at + 30_000).toISOString() } as FxQuote;
            }),
          convert: (quoteId, key) => {
            sent.add(key);
            return held(key, (how) => {
              const have = made.get(key);
              if (!have && closed.has(key)) throw refusal(409, 'IDEMPOTENCY_CONFLICT', { reason: 'start_new_conversion' });
              if (!have && how === 'refused') throw refusal(422, 'INSUFFICIENT_FUNDS');
              const c = have ?? { conversionId: `c${made.size + 1}`, quoteId, from: quotes.get(quoteId)!, total: { minor: '36822', currency: 'ILS' as const }, status: 'settled' as const };
              if (how !== 'lost' || random() < 0.5) made.set(key, c);
              if (how === 'lost') throw lost();
              return c;
            });
          },
          conversions: async () => [],
          closeKey: (key) =>
            held(key, (how): ClosedFxKey => {
              if (how !== 'ok') throw lost();
              const c = made.get(key);
              if (c) return { closed: false, conversion: c };
              closed.add(key);
              return { closed: true };
            }),
        };
        const accounts = async () => ({ items: [{ id: 'u', currency: 'USD', settled: { minor: '50000', currency: 'USD' }, holds: { minor: '0', currency: 'USD' }, available: { minor: '50000', currency: 'USD' } }] as Account[] });
        const model = createFxModel({ fx, accounts, newKey: () => `key-${++keys}`, now: () => new Date(at), asks });
        current = { id, model, leave: model.attach() };
        await model.load();
        model.setAmount('100');
        render();
      };
      await open();
      for (let step = 0; step < 60; step += 1) {
        const action = pick(['press', 'press', 'press', 'press', 'answer', 'answer', 'answer', 'answer', 'edit', 'leave', 'return', 'return', 'wait', 'render', 'signOut'] as const);
        if (action === 'wait') {
          at += pick([READ_MS, 30_000]);
          current?.model.tick();
        }
        if (action === 'render') render();
        if (action === 'return' && !current) await open();
        if (action === 'leave' && current) {
          current.leave();
          current = undefined;
        }
        if (action === 'signOut' && random() < 0.2) {
          asks.clear();
          owed.clear();
          promised = undefined;
          current?.leave();
          current = undefined;
          calls.length = 0;
        }
        if (action === 'edit' && current && !current.model.store.get().result) {
          current.model.setAmount(pick(['100', '50']));
          render();
        }
        if (action === 'press' && current && !current.model.store.get().busy && !current.model.store.get().result) {
          const { model, id } = current;
          const typed = model.store.get().amountText;
          const minor = `${typed}00`;
          const before = new Set(sent);
          const promise = promised === typed;
          const owes = asks.words('local', 'convert').find((w) => w.intent[1] === minor);
          const confirming = model.store.get().quote !== undefined;
          void (confirming ? model.confirm() : model.getQuote());
          await settled();
          const fresh = [...sent].filter((k) => !before.has(k));
          if (promise || owes) expect(fresh, why()).toEqual([]);
          if (owes && owed.has(owes.key)) owed.set(owes.key, id);
          if (confirming && calls.length) {
            const out = model.store.get().converting ? quotes.get(`q${quoteNo}`) : undefined;
            if (out && fresh.length) expect(out.minor, why()).toBe(minor);
          }
          trail.push(`${confirming ? 'confirm' : 'quote'} ${typed}`);
          render();
          continue;
        }
        if (action === 'answer' && calls.length) {
          const [call] = calls.splice(Math.floor(random() * calls.length), 1);
          const how = pick(['ok', 'ok', 'lost', 'refused'] as const);
          const isOpen = () => asks.store.get().items.some((x) => x.key === call!.key);
          const wasOpen = isOpen();
          call!.answer(how);
          await settled();
          trail.push(`answer ${how} ${call!.key ?? 'quote'} from ${call!.from}`);
          const here = current?.id === call!.from;
          if (wasOpen && !isOpen() && !here) {
            owed.set(call!.key!, undefined);
            counts.words += 1;
          }
          if (here) render();
          continue;
        }
        trail.push(action);
      }
      current?.leave();
      current = undefined;
      await open();
      current!.leave();
      expect([...owed].filter(([, by]) => by === undefined), why()).toEqual([]);
      expect(asks.words('local', 'convert'), why()).toEqual([]);
      counts.made += made.size;
      counts.closes += closed.size;
    }
    expect(Math.min(counts.made, counts.words)).toBeGreaterThan(40);
    expect(counts.closes).toBeGreaterThan(5);
  }, 20_000);
});

// T-1966: the conversions the server lists, read when the screen opens and after each answer.
describe('T-1966 the list of conversions', () => {
  const row = (over: Partial<FxListItem> = {}): FxListItem => ({ id: 't-1', createdAt: '2026-11-10T09:00:00Z', from: { minor: '10000', currency: 'USD' }, state: 'processing', setAside: true, ...over });
  /** A model over a club whose list answers from `next`, counting the reads. */
  const listing = () => {
    const s = server();
    const list = { reads: 0, next: (async () => [row()]) as () => Promise<FxListItem[]> };
    s.api.conversions = async () => ((list.reads += 1), list.next());
    return { ...rig(s), s, list };
  };

  it('is read when the screen opens, with the accounts', async () => {
    const t = listing();
    const m = await t.open();
    expect([t.list.reads, m.store.get().conversions, m.store.get().listFailed]).toEqual([1, [row()], false]);
  });

  it('a read that fails says so and drops what was shown, never an empty list; the next read brings it back', async () => {
    const t = listing();
    const m = await t.open();
    t.list.next = async () => Promise.reject(new TypeError('Network request failed'));
    await m.loadConversions();
    expect([m.store.get().conversions, m.store.get().listFailed, m.store.get().mode]).toEqual([undefined, true, 'ready']);
    t.list.next = async () => [];
    await m.loadConversions();
    expect([m.store.get().conversions, m.store.get().listFailed]).toEqual([[], false]);
  });

  it('a list that does not answer does not hold the screen', async () => {
    const t = listing();
    t.list.next = () => new Promise(() => undefined);
    const m = createFxModel({ fx: t.s.api, accounts: async () => ({ items: [] }), newKey: () => 'k', now: t.s.now });
    void m.load();
    await settled();
    expect(m.store.get().mode).toBe('ready');
  });

  it('an older read that answers last is dropped', async () => {
    const t = listing();
    const m = await t.open();
    let release!: () => void;
    t.list.next = () => new Promise((resolve) => (release = () => resolve([row({ id: 'old' })])));
    const older = m.loadConversions();
    t.list.next = async () => [row({ id: 'new' })];
    await m.loadConversions();
    release();
    await older;
    expect(m.store.get().conversions!.map((x) => x.id)).toEqual(['new']);
  });

  it.each(['ok', 'lost-before', 'lost-after'] as const)('is read again after a conversion is answered (%s)', async (how) => {
    const t = listing();
    const m = await t.open();
    if (how !== 'ok') t.s.api.convert = async () => Promise.reject(new TypeError('Network request failed'));
    await m.getQuote();
    const before = t.list.reads;
    await m.confirm();
    await settled();
    expect(t.list.reads).toBeGreaterThan(before);
  });

  it.each([
    ['nothing', async () => ({ closed: true as const })],
    ['processing', async () => ({ closed: false as const })],
    ['no answer', async (): Promise<ClosedFxKey> => Promise.reject(new TypeError('x'))],
  ])('is read again after the key is closed (%s)', async (_n, answer) => {
    const t = listing();
    t.s.api.convert = async () => Promise.reject(new TypeError('Network request failed'));
    await t.convert();
    const back = await t.open();
    t.s.api.closeKey = answer;
    const before = t.list.reads;
    t.s.pass(READ_MS);
    await back.getQuote();
    await settled();
    expect(t.list.reads).toBeGreaterThan(before);
  });
});

describe('M11 the words of a rate that ran out (T-2032)', () => {
  async function quoted(opts: Parameters<typeof fakeFx>[0] = {}) {
    const f = fakeFx(opts);
    let k = 0;
    let fail = false;
    const api = { ...f.api, quote: (...a: Parameters<typeof f.api.quote>) => (fail ? Promise.reject(problem('PROVIDER_UNAVAILABLE', 503)) : f.api.quote(...a)) };
    const m = createFxModel({ fx: api, accounts: f.accounts, newKey: () => `k${++k}`, now: f.nowRef });
    await m.load();
    m.setAmount('100');
    await m.getQuote();
    return { m, f, noMoreQuotes: () => void (fail = true), pass: () => f.setNow(new Date(f.nowRef().getTime() + 31_000)) };
  }

  it('a confirm at zero that gets no new quote claims none', async () => {
    const t = await quoted();
    t.noMoreQuotes();
    t.pass();
    await t.m.confirm();
    expect(t.m.store.get()).toMatchObject({ quote: undefined, convertKey: undefined, secondsLeft: 0, notice: { key: 'fx.ranOut' } });
    expect(t.f.converts).toEqual([]);
  });

  it('a conversion refused as expired with no new quote to be had claims none', async () => {
    const t = await quoted({ expiredOnce: true });
    t.noMoreQuotes();
    await t.m.confirm();
    expect(t.m.store.get()).toMatchObject({ quote: undefined, notice: { key: 'fx.ranOut' } });
  });
});

describe('M11 no word about the rate over a conversion that was sent (T-2032)', () => {
  async function sent(convert: FxApi['convert'], asks = createUnansweredAsks()) {
    const f = fakeFx();
    let k = 0;
    const m = createFxModel({ fx: { ...f.api, convert }, accounts: f.accounts, asks, newKey: () => `k${++k}`, now: f.nowRef });
    await m.load();
    m.setAmount('100');
    await m.getQuote();
    const pass = () => {
      f.setNow(new Date(f.nowRef().getTime() + 31_000));
      m.tick();
    };
    return { m, pass };
  }

  it('while converting, such as at the passkey', async () => {
    let fail!: (e: unknown) => void;
    let key!: string;
    const asks = createUnansweredAsks();
    const t = await sent((_, k) => new Promise((_resolve, reject) => ((key = k), (fail = reject))), asks);
    const converting = t.m.confirm();
    await Promise.resolve();
    // Also once the list has settled its key: the request itself is still out.
    asks.settle(key);
    t.pass();
    expect(t.m.store.get()).toMatchObject({ converting: true, quote: undefined, convertKey: undefined, notice: undefined });
    fail(problem('STEP_UP_REQUIRED', 401));
    await converting;
  });

  it('after a conversion that got no answer', async () => {
    const t = await sent(async () => {
      throw new Error('network');
    });
    await t.m.confirm();
    t.pass();
    expect(t.m.store.get()).toMatchObject({ quote: undefined, notice: undefined });
  });
});

describe('M11 dead ends: fx.enabled off and on (T-1279)', () => {
  const caps = (on: boolean) => async () => ({ features: { 'fx.enabled': on } });
  const featureOff = () => problem('FEATURE_OFF', 404);
  const flush = () => new Promise((r) => setTimeout(r, 0));

  async function screenOf(opts: { capabilities?: () => Promise<{ features: Readonly<Record<string, boolean>> }>; api?: Partial<FxApi & FxCloseApi & FxListApi>; asks?: ReturnType<typeof createUnansweredAsks> } = {}) {
    const f = fakeFx();
    let k = 0;
    const m = createFxModel({ fx: { ...f.api, ...opts.api }, accounts: f.accounts, asks: opts.asks ?? createUnansweredAsks(), newKey: () => `key-000000${++k}`, now: f.nowRef, ...(opts.capabilities ? { capabilities: opts.capabilities } : {}) });
    await m.load();
    await flush();
    const pass = () => f.setNow(new Date(f.nowRef().getTime() + 31_000));
    return { m, f, pass };
  }

  it('with the flag on the screen is open', async () => {
    const t = await screenOf({ capabilities: caps(true) });
    expect(t.m.closed()).toBe(false);
  });

  it('with the flag off the screen is closed before any tap, and no quote is asked for', async () => {
    const t = await screenOf({ capabilities: caps(false) });
    expect(t.m.closed()).toBe(true);
    expect(t.f.quotes).toEqual([]);
  });

  it('a capabilities read that fails changes nothing', async () => {
    const t = await screenOf({ capabilities: async () => Promise.reject(new TypeError('Network request failed')) });
    expect(t.m.closed()).toBe(false);
  });

  it('a capabilities read that never answers holds nothing up', async () => {
    const t = await screenOf({ capabilities: () => new Promise(() => undefined) });
    expect(t.m.store.get().mode).toBe('ready');
    expect(t.m.closed()).toBe(false);
  });

  it('a later read that says on opens the screen again', async () => {
    let on = false;
    const t = await screenOf({ capabilities: () => caps(on)() });
    expect(t.m.closed()).toBe(true);
    on = true;
    await t.m.load();
    await flush();
    expect(t.m.closed()).toBe(false);
  });

  it('a quote refused FEATURE_OFF closes the screen, with no other error beside it', async () => {
    const t = await screenOf({ api: { quote: async () => Promise.reject(featureOff()) } });
    t.m.setAmount('100');
    await t.m.getQuote();
    expect(t.m.closed()).toBe(true);
    expect(t.m.store.get()).toMatchObject({ busy: false, quote: undefined, error: undefined });
  });

  it('a rate that ran out and cannot be asked again does not say "ask for a new one"', async () => {
    let off = false;
    const f = fakeFx();
    const t = await screenOf({ api: { quote: (...a) => (off ? Promise.reject(featureOff()) : f.api.quote(...a)) } });
    t.m.setAmount('100');
    await t.m.getQuote();
    off = true;
    t.pass();
    await t.m.confirm();
    expect(t.m.closed()).toBe(true);
    expect(t.m.store.get()).toMatchObject({ quote: undefined, notice: undefined });
  });

  it('a quote that ran out on the screen is not asked for again once the flag reads off', async () => {
    let on = true;
    const t = await screenOf({ capabilities: () => caps(on)() });
    t.m.setAmount('100');
    await t.m.getQuote();
    t.pass();
    t.m.tick();
    expect(t.m.store.get().notice).toEqual({ key: 'fx.ranOut' });
    on = false;
    await t.m.load();
    await flush();
    expect(t.m.store.get().notice).toBeUndefined();
  });

  it('"here is a fresh one" goes with the fresh quote once the flag reads off', async () => {
    let on = true;
    const t = await screenOf({ capabilities: () => caps(on)() });
    t.m.setAmount('100');
    await t.m.getQuote();
    t.pass();
    await t.m.confirm();
    expect(t.m.store.get()).toMatchObject({ notice: { key: 'fx.expired' }, quote: expect.anything() });
    on = false;
    await t.m.load();
    await flush();
    expect(t.m.store.get()).toMatchObject({ quote: undefined, notice: undefined });
  });

  /** A conversion that went through with its answer lost, then a new screen whose balance reads the test scripts. */
  async function landed(reads: ('ok' | 'fail')[]) {
    const asks = createUnansweredAsks();
    const lost = await screenOf({ asks, api: { convert: async () => Promise.reject(new TypeError('Network request failed')) } });
    lost.m.setAmount('100');
    await lost.m.getQuote();
    await lost.m.confirm();

    const f = fakeFx();
    const done: FxConversion = { conversionId: 'fxc_1', quoteId: 'fxq_1', from: { minor: '10000', currency: 'USD' }, total: { minor: '36822', currency: 'ILS' }, status: 'settled' };
    const m = createFxModel({
      fx: { ...f.api, closeKey: async () => ({ closed: false, conversion: done }) },
      accounts: async () => {
        if (reads.shift() === 'fail') throw new TypeError('Network request failed');
        return f.accounts();
      },
      asks,
      newKey: () => 'key-00000009',
      now: f.nowRef,
    });
    await m.load();
    m.setAmount('100');
    await m.getQuote();
    expect(m.store.get().notice?.key).toBe('fx.wasConverted');
    return { m, f };
  }

  it('balances that cannot be read after a landed conversion say so, and refuse no new amount against the old figure', async () => {
    const t = await landed(['ok', 'fail']);
    expect(t.m.store.get().mode).toBe('error');
    t.f.setNow(new Date(t.f.nowRef().getTime() + READ_MS));
    // More than the balance read before the conversion was found.
    t.m.setAmount('900');
    await t.m.getQuote();
    expect(t.m.store.get().error).toBeUndefined();
    expect(t.f.quotes.map((q) => q.from)).toEqual(['90000']);
  });

  it('balances read after a landed conversion end an earlier failed read', async () => {
    const t = await landed(['fail', 'ok']);
    expect(t.m.store.get()).toMatchObject({ mode: 'ready', accounts: [{ currency: 'USD' }, { currency: 'ILS' }] });
  });

  it('a conversion refused FEATURE_OFF drops the quote and closes the screen', async () => {
    const t = await screenOf({ api: { convert: async () => Promise.reject(featureOff()) } });
    t.m.setAmount('100');
    await t.m.getQuote();
    await t.m.confirm();
    expect(t.m.closed()).toBe(true);
    expect(t.m.store.get()).toMatchObject({ busy: false, converting: false, quote: undefined, convertKey: undefined });
  });

  it('with the flag off a conversion with no answer can still be checked, and then the screen closes', async () => {
    const asks = createUnansweredAsks();
    const lost = await screenOf({
      asks,
      api: {
        convert: async () => {
          throw new TypeError('Network request failed');
        },
      },
    });
    lost.m.setAmount('100');
    await lost.m.getQuote();
    await lost.m.confirm();

    const checked: string[] = [];
    const back = await screenOf({ asks, capabilities: caps(false), api: { quote: async () => Promise.reject(featureOff()), closeKey: async (key) => (checked.push(key), { closed: true }) } });
    expect(back.m.closed()).toBe(false);
    back.m.setAmount('100');
    await back.m.getQuote();
    expect(checked).toHaveLength(1);
    expect(back.m.store.get().notice).toEqual({ key: 'fx.nothingConverted' });
    expect(back.m.closed()).toBe(true);
  });

  it('a closed screen does not ask for the passkey', async () => {
    let on = true;
    const t = await screenOf({ capabilities: () => caps(on)(), api: { convert: async () => Promise.reject(problem('STEP_UP_REQUIRED', 401)) } });
    t.m.setAmount('100');
    await t.m.getQuote();
    await t.m.confirm();
    expect(t.m.store.get().needsStepUp).toBe(true);
    // The only try was refused for the step-up, so no key stays open: the screen closes, and the passkey line with it.
    on = false;
    await t.m.load();
    await flush();
    expect(t.m.closed()).toBe(true);
    expect(t.m.store.get().needsStepUp).toBe(false);
  });

  it('reading the balances again keeps the words about an earlier conversion', async () => {
    let down = true;
    const asks = createUnansweredAsks();
    const lost = await screenOf({ asks, api: { convert: async () => Promise.reject(new TypeError('Network request failed')) } });
    lost.m.setAmount('100');
    await lost.m.getQuote();
    await lost.m.confirm();

    const f = fakeFx();
    const m = createFxModel({
      fx: { ...f.api, closeKey: async () => Promise.reject(problem('IDEMPOTENCY_CONFLICT', 409, { reason: 'other_operation' })) },
      accounts: async () => {
        if (down) throw problem('PROVIDER_UNAVAILABLE', 503);
        return f.accounts();
      },
      asks,
      newKey: () => 'key-00000009',
      now: f.nowRef,
    });
    await m.load();
    m.setAmount('100');
    await m.getQuote();
    expect(m.store.get().error).toEqual({ key: 'fx.unconfirmed' });
    down = false;
    await m.load();
    expect(m.store.get()).toMatchObject({ mode: 'ready', error: { key: 'fx.unconfirmed' } });
  });

  it('a quote that arrives takes the off reading back', async () => {
    const asks = createUnansweredAsks();
    const lost = await screenOf({ asks, api: { convert: async () => Promise.reject(new TypeError('Network request failed')) } });
    lost.m.setAmount('100');
    await lost.m.getQuote();
    await lost.m.confirm();

    const back = await screenOf({ asks, capabilities: caps(false) });
    back.m.setAmount('100');
    await back.m.getQuote();
    expect(back.m.store.get()).toMatchObject({ off: false });
    expect(back.m.store.get().quote).toBeDefined();
  });

  it('a conversion refused for the recovery hold says so, not "try again"', async () => {
    const hold = () => problem('RECOVERY_HOLD', 403, { restrictedUntil: '2026-09-02T00:00:00.000Z' });
    expect(problemFor(hold(), 'en')).toEqual({ key: 'fx.recoveryHold' });
    const t = await screenOf({ api: { convert: async () => Promise.reject(hold()) } });
    t.m.setAmount('100');
    await t.m.getQuote();
    await t.m.confirm();
    expect(t.m.store.get().error).toEqual({ key: 'fx.recoveryHold' });
  });

  it('a quote refused for want of a rate can be asked again (REQ-FX-004)', async () => {
    let down = true;
    const f = fakeFx();
    const t = await screenOf({ api: { quote: (...a) => (down ? Promise.reject(problem('PROVIDER_UNAVAILABLE', 503)) : f.api.quote(...a)) } });
    t.m.setAmount('100');
    await t.m.getQuote();
    expect(t.m.store.get()).toMatchObject({ busy: false, error: { key: 'common.error.unavailable' } });
    expect(t.m.closed()).toBe(false);
    down = false;
    await t.m.getQuote();
    expect(t.m.store.get().quote).toBeDefined();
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

  /** A quote for $100 on the screen; the first convert is refused with `code`. */
  async function quoted(code: 'CONSENT_REQUIRED' | 'RECOVERY_HOLD', refusals: Refusals | undefined, onConvert: () => void = () => {}) {
    const f = fakeFx();
    const sent: string[] = [];
    let k = 0;
    const api = {
      ...f.api,
      convert: async (quoteId: string, key: string) => {
        sent.push(key);
        onConvert();
        if (sent.length === 1) throw gatedBy(code);
        return f.api.convert(quoteId, key);
      },
    };
    const m = createFxModel({ fx: api, accounts: f.accounts, asks: createUnansweredAsks(), newKey: () => `key-000000${++k}`, now: f.nowRef, ...(refusals ? { refusals } : {}) });
    await m.load();
    m.setAmount('100');
    await m.getQuote();
    const kept = () => {
      const x = m.store.get();
      return [x.from, x.amountText, x.quote, x.convertKey, x.busy, x.converting ?? false, x.needsStepUp, x.result, m.openLine()];
    };
    return { m, f, sent, kept };
  }

  it('a consent owed goes to the consent screen once and keeps the quote; pressed again after, it converts once', async () => {
    const h = helper();
    const w = await quoted('CONSENT_REQUIRED', h.refusals);
    const before = w.kept();
    await w.m.confirm();
    expect(w.kept()).toEqual(before);
    expect([w.m.store.get().error, w.m.store.get().notice, w.sent.length]).toEqual([undefined, undefined, 1]);
    expect(h.gate.get()).toEqual({ pending: true, returnTo: '/convert' });
    expect(h.router.history).toEqual([consentAt('/convert')]);
    h.gate.set({ pending: false });
    await w.m.confirm();
    expect([w.sent.length, w.f.converts.length]).toEqual([2, 1]);
  });

  it('a recovery hold reads as the hold sentence with its end and keeps the quote', async () => {
    const h = helper();
    const w = await quoted('RECOVERY_HOLD', h.refusals);
    const before = w.kept();
    await w.m.confirm();
    expect(w.kept()).toEqual(before);
    expect(w.m.store.get().error).toEqual({ key: 'common.recoveryHold', vars: { until } });
    expect([w.sent.length, h.gate.get().pending, h.router.history]).toEqual([1, false, ['/here']]);
  });

  it('a quote that ran out meanwhile is asked for again, and nothing is converted with the old one', async () => {
    const h = helper();
    const w = await quoted('CONSENT_REQUIRED', h.refusals);
    await w.m.confirm();
    w.f.setNow(new Date(T0.getTime() + 31_000));
    await w.m.confirm();
    expect([w.sent.length, w.f.quotes.length]).toEqual([1, 2]);
    expect(w.m.store.get().notice).toEqual({ key: 'fx.expired' });
  });

  it('an answer that arrives after the screen was left moves nobody', async () => {
    const h = helper();
    let leave = () => {};
    const w = await quoted('CONSENT_REQUIRED', h.refusals, () => leave());
    leave = w.m.attach();
    await w.m.confirm();
    expect([h.gate.get(), h.router.history]).toEqual([{ pending: false }, ['/here']]);
  });

  it.each([
    ['CONSENT_REQUIRED', 'common.error.generic'],
    ['RECOVERY_HOLD', 'fx.recoveryHold'],
  ] as const)('without the helper %s is answered in the screen\'s own words', async (code, key) => {
    const w = await quoted(code, undefined);
    await w.m.confirm();
    expect(w.m.store.get()).toMatchObject({ busy: false, error: { key } });
  });
});
