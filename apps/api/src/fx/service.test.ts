// FX (T-0509, REQ-FX-001/002) end to end over PGlite and the FX simulator with real passkeys and
// step-up. TST-FX-001: a quote shows rate, markup and total and expires at +30 s; converting an expired
// quote answers QUOTE_EXPIRED and a fresh quote converts. TST-FX-002: a 0.75 % plan writes
// fx_markup_bps=75 on the journal, and fx_position and fee_income post, balanced per currency.
// TST-FX-003/004 (T-0513): quotes are priced from the club's published rate and carry its version, the
// journal too; a port rate past its 15 minutes refuses the quote with PROVIDER_UNAVAILABLE until the
// next one is published; a manual rate holds. T-0522: a quote is a row, so one API instance converts
// what another issued, and a quote is spent once.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { applyBps, DomainError, money, uuidv7, type Currency } from '@zuz/domain';
import { applyRate, fixedClock, FxError, FxRouter, FxSimulator, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type FxPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import type { Database, SqlClient } from '../db.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { DEFAULT_FX_MARKUP_BPS } from '../billing/plans.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { Transfer } from '../transfers/service.ts';
import { runLoad } from '../wallet/loads.ts';
import { FX_UNCLEAR_CASE_AFTER_MS, FxService, rateString, reserveKey, settleKey, STALE_CONVERSION_MS, type FxConversionView, type FxQuoteView } from './service.ts';
import { approvalsAsGiven } from '../test-approvals.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-10T09:00:00Z');
let now = NOW;
let member = '';
let access = '';
let stepUpToken = '';

const call = (method: string, url: string, body?: unknown, h: Record<string, string> = {}) => dispatch(app, { method, url, headers: { authorization: `Bearer ${access}`, ...h }, rawBody: body === undefined ? '' : JSON.stringify(body), now });
const quote = (from: { minor: string; currency: string }, to: string, key: string) => call('POST', '/v1/fx/quotes', { from, to }, { 'idempotency-key': key });
const convert = (quoteId: string, key: string, h: Record<string, string> = {}) => call('POST', '/v1/fx/conversions', { quoteId }, { 'idempotency-key': key, 'x-step-up': stepUpToken, ...h });
/** Moves the test clock and the simulators' clock together. */
const advance = (ms: number) => {
  host.clock.advance(ms);
  now = new Date(now.getTime() + ms);
};
/** Finance holds the club rate at 3.70 from `when` (two approvers); a manual rate lasts 24 hours (T-0546), so a test that runs days on sets its own. */
async function holdManual(when: Date) {
  const s = app.services;
  const proposed = await s.rates.propose('USD/ILS', 3_700_000n, { partyId: uuidv7(when), role: 'finance', subject: 'auth0|finance-a' }, 'Fixing', when);
  await s.rates.approve(proposed.rate.id, { partyId: uuidv7(when), role: 'finance' }, when);
  return proposed.rate;
}
const purse = async (currency: 'USD' | 'ILS') => (await app.services.accounts.purses(member)).find((p) => p.currency === currency)!.available.minor;
const systemBalance = async (type: string, currency: string) => BigInt((await db.query<{ b: string }>(`select coalesce(sum(p.amount_minor), 0)::text as b from ledger.posting p join ledger.account a on a.id = p.account_id where a.type = $1 and a.currency = $2`, [type, currency])).rows[0]!.b);

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  app = approvalsAsGiven(createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'fx.enabled': true }) }));
  const s = app.services;
  const started = await s.otp.start({ phone: '+972506000001', locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
  access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  member = principal.partyId;
  const su = await s.stepUp.start(principal);
  stepUpToken = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  await runLoad(s.loads, { payerPartyId: member, memberPartyId: member, method: 'card', amount: money(50_000n, 'USD'), paymentMethodId: 'pm_ok' }, 'fx-fund-usd', now);
  // The worker's refresh job would do this: the club rate is the simulator's mid, published for 15 minutes.
  await s.rates.publishFromPort('USD/ILS', 3_710_000n, now);
}, 60_000);
afterAll(async () => db.close());

describe('TST-FX-001: quotes lock for 30 s', () => {
  it('a $100 → ₪ quote carries the rate, the markup and the total and expires at +30 s; the same key is the same quote', async () => {
    const r = await quote({ minor: '10000', currency: 'USD' }, 'ILS', 'fx-quote-1');
    expect(r.status).toBe(201);
    const q = r.body as FxQuoteView;
    // $100 × 3.71 = ₪371.00 gross; 0.75 % = ₪2.78 markup (half-up); the member receives ₪368.22.
    expect(q).toEqual({ quoteId: expect.any(String), from: { minor: '10000', currency: 'USD' }, total: { minor: '36822', currency: 'ILS' }, markup: { minor: '278', currency: 'ILS' }, markupBps: Number(DEFAULT_FX_MARKUP_BPS), rate: '3.710000', rateVersion: 1, quotedAt: NOW.toISOString(), expiresAt: new Date(NOW.getTime() + 30_000).toISOString() });
    expect(rateString(269_542n)).toBe('0.269542');
    expect((await quote({ minor: '10000', currency: 'USD' }, 'ILS', 'fx-quote-1')).body).toEqual(q);
    // Validation and the balance.
    expect((await quote({ minor: '10000', currency: 'USD' }, 'USD', 'fx-quote-same')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await quote({ minor: '0', currency: 'USD' }, 'ILS', 'fx-quote-zero')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await quote({ minor: '100000', currency: 'USD' }, 'ILS', 'fx-quote-poor')).body).toMatchObject({ code: 'INSUFFICIENT_FUNDS', available: '50000' });
    expect((await quote({ minor: '100', currency: 'ILS' }, 'USD', 'fx-quote-noils')).body).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
  });

  it('converting an expired quote answers QUOTE_EXPIRED and moves nothing; a fresh quote converts once, under the step-up', async () => {
    const q = (await quote({ minor: '10000', currency: 'USD' }, 'ILS', 'fx-quote-2')).body as FxQuoteView;
    advance(30_001);
    const late = await convert(q.quoteId, 'fx-convert-late');
    expect(late.body).toMatchObject({ status: 409, code: 'QUOTE_EXPIRED', quoteId: q.quoteId });
    expect(await purse('USD')).toBe(50_000n);
    expect(await purse('ILS')).toBe(0n);
    expect(await app.services.transfers.byKey('fx-convert-late')).toBeUndefined();
    expect((await convert('fxq_nope', 'fx-convert-ghost')).body).toMatchObject({ code: 'QUOTE_EXPIRED' });

    const fresh = (await quote({ minor: '10000', currency: 'USD' }, 'ILS', 'fx-quote-3')).body as FxQuoteView;
    expect(fresh.quoteId).not.toBe(q.quoteId);
    expect((await convert(fresh.quoteId, 'fx-convert-1', { 'x-step-up': '' })).body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    const c = await convert(fresh.quoteId, 'fx-convert-1');
    expect(c.status).toBe(201);
    expect(c.body).toEqual({ conversionId: expect.any(String), quoteId: fresh.quoteId, from: { minor: '10000', currency: 'USD' }, total: { minor: '36822', currency: 'ILS' }, status: 'settled' });
    expect(await purse('USD')).toBe(40_000n);
    expect(await purse('ILS')).toBe(36_822n);
    // Again with the same key: the same conversion, nothing more moves. The quote is spent for any other key.
    expect((await convert(fresh.quoteId, 'fx-convert-1')).body).toEqual(c.body);
    expect((await convert(fresh.quoteId, 'fx-convert-again')).body).toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(await purse('USD')).toBe(40_000n);
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [settleKey('fx-convert-1')])).rows[0]).toEqual({ n: 1 });
  });
});

describe('TST-FX-002: the markup on the journal', () => {
  it('a 0.75 % plan writes fx_markup_bps=75 on the journal; fx_position and fee_income post, balanced per currency', async () => {
    const t = (await app.services.transfers.byKey('fx-convert-1'))!;
    expect(t).toMatchObject({ kind: 'fx', state: 'settled', fromPartyId: member, toPartyId: member, amount: money(10_000n, 'USD') });
    const j = (await db.query<{ kind: string; metadata: Record<string, unknown> }>(`select kind, metadata from ledger.journal where id = $1`, [t.journalId])).rows[0]!;
    expect(j.kind).toBe('fx');
    expect(j.metadata).toMatchObject({ fx_markup_bps: 75, fx_rate_version: 1, rate: '3.710000', rateScaled: '3710000', from: { minor: '10000', currency: 'USD' }, total: { minor: '36822', currency: 'ILS' }, markup: { minor: '278', currency: 'ILS' }, vendor: { rate: '3.710000', total: { minor: '37100', currency: 'ILS' } } });
    const postings = (await db.query<{ type: string; currency: string; amount_minor: string }>(`select a.type::text, p.currency::text, p.amount_minor::text from ledger.posting p join ledger.account a on a.id = p.account_id where p.journal_id = $1 order by p.currency::text, a.type::text`, [t.journalId])).rows;
    expect(postings).toEqual([
      { type: 'fee_income', currency: 'ILS', amount_minor: '-278' },
      { type: 'fx_position', currency: 'ILS', amount_minor: '37100' },
      { type: 'wallet', currency: 'ILS', amount_minor: '-36822' },
      { type: 'fx_position', currency: 'USD', amount_minor: '-10000' },
      { type: 'pending', currency: 'USD', amount_minor: '10000' }, // paid out of the reserve taken before the vendor call (T-0546)
    ]);
    expect(await systemBalance('fee_income', 'ILS')).toBe(-278n);
    expect(await systemBalance('fx_position', 'ILS')).toBe(37_100n);
    expect(await systemBalance('fx_position', 'USD')).toBe(-10_000n);
  });

  it('the plan\'s own markup wins over the default: a 1.25 % plan writes 125', async () => {
    const s = app.services;
    await s.plans.ensurePlan('premium', 'Premium');
    await s.plans.createVersion({ planCode: 'premium', price: money(9_900n, 'USD'), termMonths: 12, entitlements: {}, fxMarkupBps: 125n, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    const m = await s.memberships.create({ idempotencyKey: `m-fx-${member}`, memberPartyId: member, funderPartyId: member, funderEmail: 'f@example.com', planCode: 'premium' }, now);
    await s.memberships.setStatus(m.id, 'active', now);
    expect(await s.fx.markupFor(member)).toBe(125n);
    const q = (await quote({ minor: '10000', currency: 'USD' }, 'ILS', 'fx-quote-premium')).body as FxQuoteView;
    // ₪371.00 gross; 1.25 % = ₪4.64 (half-up from 4.6375); ₪366.36 received.
    expect(q).toMatchObject({ markupBps: 125, markup: { minor: '464', currency: 'ILS' }, total: { minor: '36636', currency: 'ILS' } });
    const c = (await convert(q.quoteId, 'fx-convert-premium')).body as FxConversionView;
    expect(c.status).toBe('settled');
    const t = (await s.transfers.byKey('fx-convert-premium'))!;
    const meta = (await db.query<{ metadata: Record<string, unknown> }>(`select metadata from ledger.journal where id = $1`, [t.journalId])).rows[0]!.metadata;
    expect(meta['fx_markup_bps']).toBe(125);
    expect(await purse('ILS')).toBe(36_822n + 36_636n);
    // The other way round, with the shekels: the pair's inverse rate.
    const back = (await quote({ minor: '37100', currency: 'ILS' }, 'USD', 'fx-quote-back')).body as FxQuoteView;
    expect(back).toMatchObject({ rate: '0.269542', from: { minor: '37100', currency: 'ILS' } });
    await s.memberships.setStatus(m.id, 'cancelled', now);
    expect(await s.fx.markupFor(member)).toBe(DEFAULT_FX_MARKUP_BPS);
  });

  it('an FX outage leaves the conversion retryable under the same key; the flag off answers FEATURE_OFF', async () => {
    const q = (await quote({ minor: '999999', currency: 'USD' }, 'ILS', 'fx-quote-outage')).body;
    expect(q).toMatchObject({ code: 'INSUFFICIENT_FUNDS' }); // the outage fixture is larger than the purse; fund it
    await runLoad(app.services.loads, { payerPartyId: member, memberPartyId: member, method: 'card', amount: money(1_000_000n, 'USD'), paymentMethodId: 'pm_ok' }, 'fx-fund-big', now);
    const q2 = (await quote({ minor: '999999', currency: 'USD' }, 'ILS', 'fx-quote-outage-2')).body as FxQuoteView;
    const r = await convert(q2.quoteId, 'fx-convert-outage');
    expect(r.body).toMatchObject({ status: 503, code: 'PROVIDER_UNAVAILABLE' });
    const t = (await app.services.transfers.byKey('fx-convert-outage'))!;
    expect(t.state).toBe('submitted');
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [settleKey('fx-convert-outage')])).rows[0]).toEqual({ n: 0 });

    const off = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, identity: app.services.identity, flags: new StaticFlags(undefined, { 'wallet.enabled': true }) });
    await expect(off.services.fx.quote(member, { from: { minor: '100', currency: 'USD' }, to: 'ILS' }, 'fx-off-1', now)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
  });
});

describe('TST-FX-003/004: the club rate behind every quote', () => {
  it('a port rate past its 15 minutes refuses the quote with PROVIDER_UNAVAILABLE and creates nothing; the next published rate prices the next quote and reaches the journal', async () => {
    const s = app.services;
    const later = new Date(NOW.getTime() + 16 * 60_000);
    await expect(s.fx.quote(member, { from: { minor: '10000', currency: 'USD' }, to: 'ILS' }, 'fx-stale-1', later)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const v2 = (await s.rates.publishFromPort('USD/ILS', 3_800_000n, later))!;
    const q = await s.fx.quote(member, { from: { minor: '10000', currency: 'USD' }, to: 'ILS' }, 'fx-stale-2', later);
    // $100 × 3.80 = ₪380.00 gross; 0.75 % = ₪2.85; ₪377.15 received, from rate version 2.
    expect(q).toMatchObject({ rate: '3.800000', rateVersion: v2.version, total: { minor: '37715', currency: 'ILS' }, markup: { minor: '285', currency: 'ILS' } });
    const c = await s.fx.convert(member, { quoteId: q.quoteId }, 'fx-stale-2-convert', later);
    expect(c.status).toBe('settled');
    const t = (await s.transfers.byKey('fx-stale-2-convert'))!;
    const meta = (await db.query<{ metadata: Record<string, unknown> }>(`select metadata from ledger.journal where id = $1`, [t.journalId])).rows[0]!.metadata;
    // The member got the club rate; the vendor filled at its own 3.71, and the journal says both.
    expect(meta).toMatchObject({ fx_rate_version: v2.version, fx_rate_id: v2.id, rate: '3.800000', vendor: { rate: '3.710000' } });
    // A manual rate holds past the port window, for at most 24 hours (T-0546): finance sets 3.70 and a quote 23 hours later uses it; a quote after 24 hours is refused.
    const proposed = { rate: await holdManual(later) };
    const dayLater = new Date(later.getTime() + 23 * 60 * 60_000);
    await expect(s.fx.quote(member, { from: { minor: '10000', currency: 'USD' }, to: 'ILS' }, 'fx-manual-lapsed', new Date(later.getTime() + 24 * 60 * 60_000 + 1))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await s.fx.quote(member, { from: { minor: '10000', currency: 'USD' }, to: 'ILS' }, 'fx-manual-1', dayLater)).toMatchObject({ rate: '3.700000', rateVersion: proposed.rate.version, total: { minor: '36722', currency: 'ILS' } });
  });
});

describe('T-0520: a failed vendor leg closes the conversion (SEQ-08)', () => {
  /** The FX simulator behind a switch: ok, an outage, or a reject at convert. */
  const scripted = () => {
    const sim = host.simulators.fx;
    const port = {
      mode: 'ok' as 'ok' | 'outage' | 'reject' | 'expired',
      /** The vendor quote itself fails (nothing is recorded for the conversion, T-1233). */
      quoteOutage: false,
      quotes: 0,
      /** Runs inside the vendor call (T-0546): what the member can do while the conversion is out at the vendor. */
      during: undefined as undefined | (() => Promise<void>),
      async quote(input: Parameters<FxPort['quote']>[0]) {
        await port.during?.();
        port.quotes += 1;
        if (port.quoteOutage) throw new FxError('PROVIDER_UNAVAILABLE', 'scripted quote outage');
        return sim.quote(input);
      },
      async convert(quoteId: string, key: string) {
        if (port.mode === 'outage') throw new FxError('PROVIDER_UNAVAILABLE', 'scripted outage');
        if (port.mode === 'reject') throw new FxError('VALIDATION_FAILED', 'scripted reject');
        if (port.mode === 'expired') throw new FxError('QUOTE_EXPIRED', 'scripted: the issuer says the quote is gone and nothing filled');
        return sim.convert(quoteId, key);
      },
    };
    const s = app.services;
    const svc = new FxService({ db, port, rates: s.rates, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, plans: s.plans, flags: s.flags });
    return { port, svc };
  };
  const journals = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [settleKey(key)])).rows[0]!.n;
  const usd10 = { from: { minor: '1000', currency: 'USD' }, to: 'ILS' };

  it('a reject fails the conversion and voids the quote with no journal; a replay answers the same', async () => {
    // Two days on: finance holds the manual 3.70 rate again (the earlier one lapsed after 24 hours).
    const t0 = new Date(NOW.getTime() + 2 * 86_400_000);
    await holdManual(t0);
    const { port, svc } = scripted();
    const q = await svc.quote(member, usd10, 'fx-t0520-reject-q', t0);
    port.mode = 'reject';
    await expect(svc.convert(member, { quoteId: q.quoteId }, 'fx-t0520-reject', t0)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const t = (await app.services.transfers.byKey('fx-t0520-reject'))!;
    expect(t).toMatchObject({ state: 'failed', failureCode: 'VALIDATION_FAILED' });
    expect(await journals('fx-t0520-reject')).toBe(0);
    port.mode = 'ok';
    await expect(svc.convert(member, { quoteId: q.quoteId }, 'fx-t0520-reject', t0)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(svc.convert(member, { quoteId: q.quoteId }, 'fx-t0520-reject-2', t0)).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect((await app.services.transfers.history(t.id)).filter((e) => e.to === 'failed')).toHaveLength(1);
  });

  it('an outage stays retryable while the quote lives and settles once; after the quote expired the retry fails it', async () => {
    // Two days on: finance holds the manual 3.70 rate again (the earlier one lapsed after 24 hours).
    const t0 = new Date(NOW.getTime() + 2 * 86_400_000);
    await holdManual(t0);
    const { port, svc } = scripted();
    const q = await svc.quote(member, usd10, 'fx-t0520-retry-q', t0);
    port.mode = 'outage';
    await expect(svc.convert(member, { quoteId: q.quoteId }, 'fx-t0520-retry', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await app.services.transfers.byKey('fx-t0520-retry'))!.state).toBe('submitted');
    port.mode = 'ok';
    expect(await svc.convert(member, { quoteId: q.quoteId }, 'fx-t0520-retry', new Date(t0.getTime() + 10_000))).toMatchObject({ status: 'settled' });
    expect(await journals('fx-t0520-retry')).toBe(1);

    const q2 = await svc.quote(member, usd10, 'fx-t0520-late-q', t0);
    port.mode = 'outage';
    await expect(svc.convert(member, { quoteId: q2.quoteId }, 'fx-t0520-late', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    // T-1233: the vendor was asked, so expiry of the member's quote alone closes nothing; the issuer's definite QUOTE_EXPIRED does.
    port.mode = 'expired';
    const quotesBefore = port.quotes;
    await expect(svc.convert(member, { quoteId: q2.quoteId }, 'fx-t0520-late', new Date(t0.getTime() + 31_000))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(await app.services.transfers.byKey('fx-t0520-late')).toMatchObject({ state: 'failed', failureCode: 'QUOTE_EXPIRED' });
    expect(await journals('fx-t0520-late')).toBe(0);
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, ['fx-t0520-late:unreserve'])).rows[0]!.n).toBe(1);
    expect(port.quotes).toBe(quotesBefore);
  });

  describe('T-0546: the amount is reserved before the vendor call (F51)', () => {
    /** Its own member, so the stale sweep (which voids every stuck conversion) and earlier tests cannot move its purse. */
    let trader = '';
    beforeAll(async () => {
      const s = app.services;
      trader = uuidv7(NOW);
      await s.accounts.provisionMember(trader);
      await s.ledger.post({
        idempotencyKey: `fund:t0546:${trader}`,
        kind: 'load',
        postings: [
          { accountId: await s.accounts.systemAccount('partner_settlement', 'USD'), currency: 'USD', amountMinor: 100_000n },
          { accountId: await s.accounts.memberAccount(trader, 'wallet', 'USD'), currency: 'USD', amountMinor: -100_000n },
        ],
      });
    });
    const purseUsd = async () => {
      const p = (await app.services.accounts.purses(trader)).find((x) => x.currency === 'USD')!;
      return { available: p.available.minor, holds: p.holds.minor };
    };
    const unreserved = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [`${key}:unreserve`])).rows[0]!.n;
    const t0 = new Date(NOW.getTime() + 2 * 86_400_000);
    const ready = async () => {
      if (!(await app.services.rates.current('USD/ILS', t0))) await holdManual(t0);
    };

    it('while the vendor is called the amount is out of `available`; a settled conversion posts from the reserve and leaves nothing held', async () => {
      await ready();
      const { port, svc } = scripted();
      const before = await purseUsd();
      const q = await svc.quote(trader, usd10, 'fx-t0546-ok-q', t0);
      let during: { available: bigint; holds: bigint } | undefined;
      port.during = async () => {
        during = await purseUsd();
      };
      expect(await svc.convert(trader, { quoteId: q.quoteId }, 'fx-t0546-ok', t0)).toMatchObject({ status: 'settled' });
      expect(during).toEqual({ available: before.available - 1_000n, holds: before.holds + 1_000n });
      expect(await purseUsd()).toEqual({ available: before.available - 1_000n, holds: before.holds });
      expect(await unreserved('fx-t0546-ok')).toBe(0);
    });

    it('a vendor reject returns the reserve once, a replay does not return it again', async () => {
      await ready();
      const { port, svc } = scripted();
      const before = await purseUsd();
      const q = await svc.quote(trader, usd10, 'fx-t0546-rej-q', t0);
      port.mode = 'reject';
      await expect(svc.convert(trader, { quoteId: q.quoteId }, 'fx-t0546-rej', t0)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(await purseUsd()).toEqual(before);
      expect(await unreserved('fx-t0546-rej')).toBe(1);
      port.mode = 'ok';
      await expect(svc.convert(trader, { quoteId: q.quoteId }, 'fx-t0546-rej', t0)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(await purseUsd()).toEqual(before);
      expect(await unreserved('fx-t0546-rej')).toBe(1);
    });

    it('a crash after the settle journal posted (before the transfer settled) is finished by a retry or the sweep: never reserved again, never returned', async () => {
      await ready();
      const { svc } = scripted();
      const before = await purseUsd();
      const transfers = app.services.transfers;
      const real = transfers.apply.bind(transfers);
      const crashOnce = async () => {
        let boom = true;
        transfers.apply = async (id, event, at, extra) => {
          if (event === 'settle' && boom) {
            boom = false;
            throw new Error('db down');
          }
          return real(id, event, at, extra);
        };
      };
      // (a) a retry with the same key finishes it.
      const q = await svc.quote(trader, usd10, 'fx-t0546-crash-q', t0);
      await crashOnce();
      await expect(svc.convert(trader, { quoteId: q.quoteId }, 'fx-t0546-crash', t0)).rejects.toThrow('db down');
      transfers.apply = real;
      const t = (await transfers.byKey('fx-t0546-crash'))!;
      expect(t.state).toBe('submitted');
      expect(await journals('fx-t0546-crash')).toBe(1);
      const later = new Date(t0.getTime() + STALE_CONVERSION_MS + 1); // the quote has expired by now
      expect(await svc.convert(trader, { quoteId: q.quoteId }, 'fx-t0546-crash', later)).toMatchObject({ status: 'settled' });
      expect((await transfers.get(t.id))!.state).toBe('settled');
      expect(await unreserved('fx-t0546-crash')).toBe(0);
      expect(await purseUsd()).toEqual({ available: before.available - 1_000n, holds: before.holds });
      // (b) the stale sweep settles it rather than failing it and returning the reserve.
      const q2 = await svc.quote(trader, usd10, 'fx-t0546-crash2-q', t0);
      await crashOnce();
      await expect(svc.convert(trader, { quoteId: q2.quoteId }, 'fx-t0546-crash2', t0)).rejects.toThrow('db down');
      transfers.apply = real;
      const swept = await svc.voidStale(new Date(t0.getTime() + STALE_CONVERSION_MS + 1));
      expect(swept.filter((x) => x.idempotencyKey === 'fx-t0546-crash2').map((x) => x.state)).toEqual(['settled']);
      expect(await unreserved('fx-t0546-crash2')).toBe(0);
      expect(await purseUsd()).toEqual({ available: before.available - 2_000n, holds: before.holds });
    });

    it('an outage keeps the amount reserved while the same key can still retry; the stale sweep leaves it to its key, and an expired retry returns it once', async () => {
      await ready();
      const { port, svc } = scripted();
      const before = await purseUsd();
      const q = await svc.quote(trader, usd10, 'fx-t0546-out-q', t0);
      port.mode = 'outage';
      await expect(svc.convert(trader, { quoteId: q.quoteId }, 'fx-t0546-out', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      expect(await purseUsd()).toEqual({ available: before.available - 1_000n, holds: before.holds + 1_000n });
      // The conversion has an attempt row (the vendor was asked), so the sweep, which calls no vendor, does not list it (T-1233).
      const swept = await svc.voidStale(new Date(t0.getTime() + STALE_CONVERSION_MS + 1));
      expect(swept.map((x) => x.idempotencyKey)).not.toContain('fx-t0546-out');
      expect(await purseUsd()).toEqual({ available: before.available - 1_000n, holds: before.holds + 1_000n });
      expect(await unreserved('fx-t0546-out')).toBe(0);
      port.mode = 'expired';
      await expect(svc.convert(trader, { quoteId: q.quoteId }, 'fx-t0546-out', new Date(t0.getTime() + 31_000))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
      expect(await purseUsd()).toEqual(before);
      expect(await unreserved('fx-t0546-out')).toBe(1);
      expect((await svc.voidStale(new Date(t0.getTime() + 2 * STALE_CONVERSION_MS))).map((x) => x.idempotencyKey)).not.toContain('fx-t0546-out');
      expect(await unreserved('fx-t0546-out')).toBe(1);
      expect(await purseUsd()).toEqual(before);
    });
  });

  it('the sweep fails a stale conversion the vendor was never asked to fill, and only then, once', async () => {
    // Two days on: finance holds the manual 3.70 rate again (the earlier one lapsed after 24 hours).
    const t0 = new Date(NOW.getTime() + 2 * 86_400_000);
    await holdManual(t0);
    const { port, svc } = scripted();
    const q = await svc.quote(member, usd10, 'fx-t0520-stale-q', t0);
    // Unhedged: the vendor quote itself fails, so no attempt row exists and no convert was ever sent (T-1233).
    port.quoteOutage = true;
    await expect(svc.convert(member, { quoteId: q.quoteId }, 'fx-t0520-stale', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    port.quoteOutage = false;
    // Hedged: the outage is at convert, after attempt 1 was recorded; the sweep leaves it.
    const qh = await svc.quote(member, usd10, 'fx-t0520-stale-h-q', t0);
    port.mode = 'outage';
    await expect(svc.convert(member, { quoteId: qh.quoteId }, 'fx-t0520-stale-h', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const hedgedId = (await app.services.transfers.byKey('fx-t0520-stale-h'))!.id;
    const id = (await app.services.transfers.byKey('fx-t0520-stale'))!.id;
    expect((await svc.voidStale(new Date(t0.getTime() + 60_000))).map((t) => t.id)).not.toContain(id);
    expect((await app.services.transfers.get(id))!.state).toBe('submitted');
    const swept = await svc.voidStale(new Date(t0.getTime() + STALE_CONVERSION_MS + 1_000));
    expect(swept.map((t) => t.id)).toContain(id);
    expect(await app.services.transfers.get(id)).toMatchObject({ state: 'failed', failureCode: 'QUOTE_EXPIRED' });
    expect(swept.map((t) => t.id)).not.toContain(hedgedId);
    expect((await app.services.transfers.get(hedgedId))!.state).toBe('submitted');
    expect((await svc.voidStale(new Date(t0.getTime() + STALE_CONVERSION_MS + 60_000))).map((t) => t.id)).not.toContain(id);
    expect(await journals('fx-t0520-stale')).toBe(0);
  });
});

describe('T-0522: quotes are rows, so any API instance converts them (TST-FX-001, ADR-014 decision 8)', () => {
  /** Another API process on the same database: nothing shared but Postgres. */
  const instance = () => {
    const s = app.services;
    return new FxService({ db, port: host.simulators.fx, rates: s.rates, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, plans: s.plans, flags: s.flags });
  };
  const usd10 = { from: { minor: '1000', currency: 'USD' }, to: 'ILS' };
  // Three days on: finance holds the manual 3.70 rate again (the earlier ones lapsed after 24 hours).
  const t0 = new Date(NOW.getTime() + 3 * 86_400_000);
  const at = (ms: number) => new Date(t0.getTime() + ms);
  beforeAll(async () => {
    await holdManual(t0);
  });

  it('a quote issued by one instance converts on another; the same key is the same quote and the same conversion on either', async () => {
    const [a, b] = [instance(), instance()];
    const q = await a.quote(member, usd10, 'fx-t0522-q', t0);
    expect(await b.quote(member, usd10, 'fx-t0522-q', at(1_000))).toEqual(q);
    const c = await b.convert(member, { quoteId: q.quoteId }, 'fx-t0522-c', at(5_000));
    expect(c).toEqual({ conversionId: expect.any(String), quoteId: q.quoteId, from: q.from, total: q.total, status: 'settled' });
    expect(await a.convert(member, { quoteId: q.quoteId }, 'fx-t0522-c', at(60_000))).toEqual(c);
  });

  it('an expired quote is refused QUOTE_EXPIRED on the other instance and creates nothing', async () => {
    const q = await instance().quote(member, usd10, 'fx-t0522-old-q', t0);
    await expect(instance().convert(member, { quoteId: q.quoteId }, 'fx-t0522-old', at(30_001))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(await app.services.transfers.byKey('fx-t0522-old')).toBeUndefined();
  });

  it('a quote is spent once: a conversion under another key, on either instance, is refused and moves nothing', async () => {
    const [a, b] = [instance(), instance()];
    const q = await a.quote(member, usd10, 'fx-t0522-once-q', t0);
    await a.convert(member, { quoteId: q.quoteId }, 'fx-t0522-once', at(1_000));
    const usd = await purse('USD');
    await expect(b.convert(member, { quoteId: q.quoteId }, 'fx-t0522-twice', at(2_000))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    await expect(a.convert(member, { quoteId: q.quoteId }, 'fx-t0522-thrice', at(2_000))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(await app.services.transfers.byKey('fx-t0522-twice')).toBeUndefined();
    expect(await purse('USD')).toBe(usd);
    expect((await db.query(`select spent_key from ops.fx_quote where id = $1`, [q.quoteId])).rows).toEqual([{ spent_key: 'fx-t0522-once' }]);
  });
});

describe('T-1196: the hedge leg on the router (TST-FX-006, TST-FX-007)', () => {
  type Call = { op: 'quote' | 'convert'; provider?: string | undefined; quoteId?: string; key?: string };
  /** A member of its own with a big purse; finance holds the club rate four days on. */
  let trader = '';
  const t0 = new Date(NOW.getTime() + 4 * 86_400_000);
  const at = (ms: number) => new Date(t0.getTime() + ms);
  const usd10 = { from: { minor: '1000', currency: 'USD' }, to: 'ILS' };
  beforeAll(async () => {
    await holdManual(t0);
    const s = app.services;
    trader = uuidv7(NOW);
    await s.accounts.provisionMember(trader);
    await s.ledger.post({
      idempotencyKey: `fund:t1196:${trader}`,
      kind: 'load',
      postings: [
        { accountId: await s.accounts.systemAccount('partner_settlement', 'USD'), currency: 'USD', amountMinor: 100_000_000n },
        { accountId: await s.accounts.memberAccount(trader, 'wallet', 'USD'), currency: 'USD', amountMinor: -100_000_000n },
      ],
    });
  });
  let envSeq = 0;

  /** Two simulators behind a router, each wrapped in a call log; their own clock (10 s vendor lifetime) so a test expires a vendor quote while the member's 30 s quote lives. */
  const env = (mode: 'primary_fallback' | 'exclusive' = 'primary_fallback') => {
    const clock = fixedClock(NOW.toISOString()) as AdvanceableClock;
    const log: Record<'a' | 'b', Call[]> = { a: [], b: [] };
    const hooks = { beforeQuote: undefined as undefined | ((input: { provider?: string | undefined }) => void | Promise<void>), beforeConvert: undefined as undefined | ((call: Call) => void | Promise<void>), afterConvertStart: undefined as undefined | (() => Promise<void>) };
    const wrap = (sim: FxSimulator, calls: Call[]): FxPort => ({
      provider: sim.provider,
      quoteTtlMs: sim.quoteTtlMs,
      quote: async (input) => {
        calls.push({ op: 'quote', provider: input.provider });
        await hooks.beforeQuote?.({ provider: input.provider });
        return sim.quote(input);
      },
      convert: async (quoteId, key) => {
        const call: Call = { op: 'convert', quoteId, key };
        calls.push(call);
        await hooks.beforeConvert?.(call);
        const r = sim.convert(quoteId, key);
        if (hooks.afterConvertStart) await hooks.afterConvertStart();
        return r;
      },
    });
    const a = new FxSimulator(clock, { provider: `prov-a-${++envSeq}`, quoteTtlMs: 10_000 });
    const b = new FxSimulator(clock, { provider: `prov-b-${envSeq}`, quoteTtlMs: 10_000 });
    const port = new FxRouter([wrap(a, log.a), wrap(b, log.b)], { mode });
    const s = app.services;
    const service = (d: Database = db) => new FxService({ db: d, port, rates: s.rates, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, plans: s.plans, flags: s.flags });
    const filled = (sim: FxSimulator) => (sim as unknown as { filled: Map<string, unknown> }).filled.size;
    return { clock, a, b, log, hooks, service, svc: service(), filled };
  };
  /** The simulators' provider names carry a per-environment suffix (their vendor quote ids restart at 1, and ops.external_ref is unique per provider and id); tests compare the plain names. */
  const plain = (s: string) => s.replace(/-\d+(?=:|$)/, '');
  const attempts = async (key: string) => (await db.query<{ attempt: number; provider: string; external_id: string }>(`select a.attempt, a.provider, r.external_id from ops.fx_hedge_attempt a join ops.transfer t on t.id = a.transfer_id join ops.external_ref r on r.entity_type = 'fx_hedge_attempt' and r.entity_id = a.id where t.idempotency_key = $1 order by a.attempt`, [key])).rows.map((r) => ({ ...r, provider: plain(r.provider), external_id: plain(r.external_id) }));
  const meta = async (key: string) => (await db.query<{ metadata: Record<string, unknown> }>(`select metadata from ledger.journal where idempotency_key = $1`, [settleKey(key)])).rows[0]?.metadata;
  const metaOf = async (key: string) => {
    const m = await meta(key);
    return m && { ...m, fx_provider: plain(String(m['fx_provider'])) };
  };
  const journalCount = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [settleKey(key)])).rows[0]!.n;
  const unreserved = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [`${key}:unreserve`])).rows[0]!.n;
  const state = async (key: string) => (await app.services.transfers.byKey(key))!.state;

  it('an outage after the fill on A: the retry calls only A, replays its fill, and one journal names A, attempt 1', async () => {
    const e = env();
    e.a.setOutage({ convert: 'after-fill' });
    const q = await e.svc.quote(trader, usd10, 'h-rev-q', t0);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-rev', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await state('h-rev')).toBe('submitted');
    expect(await attempts('h-rev')).toEqual([{ attempt: 1, provider: 'prov-a', external_id: expect.stringMatching(/^prov-a:/) }]);
    e.a.setOutage({ convert: false });
    expect(await e.svc.convert(trader, { quoteId: q.quoteId }, 'h-rev', at(5_000))).toMatchObject({ status: 'settled' });
    expect(e.log.b).toEqual([]);
    expect(e.log.a.filter((c) => c.op === 'quote')).toHaveLength(1);
    expect(e.log.a.filter((c) => c.op === 'convert').map((c) => c.key)).toEqual(['h-rev', 'h-rev']);
    expect(await journalCount('h-rev')).toBe(1);
    expect(await metaOf('h-rev')).toMatchObject({ fx_provider: 'prov-a', fx_hedge_attempt: 1 });
    expect(e.filled(e.a)).toBe(1);
    expect(e.filled(e.b)).toBe(0);
  });

  it('A down at quote and convert on the retry: PROVIDER_UNAVAILABLE, B untouched, nothing journals; past the member lock the retry still replays A and settles when A answers', async () => {
    const e = env();
    e.a.setOutage({ convert: 'after-fill' });
    const q = await e.svc.quote(trader, usd10, 'h-down-q', t0);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-down', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    e.a.setOutage({ quote: true });
    e.hooks.beforeConvert = () => {
      throw new FxError('PROVIDER_UNAVAILABLE', 'A is still down'); // a down provider answers no replay either
    };
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-down', at(5_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(e.log.b).toEqual([]);
    expect(await journalCount('h-down')).toBe(0);
    expect(await state('h-down')).toBe('submitted');
    // T-1233: past the member lock the vendor was still asked: with A down the retry answers 503, never QUOTE_EXPIRED.
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-down', at(31_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await state('h-down')).toBe('submitted');
    expect(await unreserved('h-down')).toBe(0);
    const logged = [e.log.a.length, e.log.b.length];
    expect((await e.svc.voidStale(at(STALE_CONVERSION_MS + 60_000))).map((t) => t.idempotencyKey)).not.toContain('h-down');
    // T-1235: the sweep replays the hedged row once on its own provider (A is down: it answers nothing) and never asks B.
    expect([e.log.a.length, e.log.b.length]).toEqual([logged[0]! + 1, logged[1]]);
    expect(await state('h-down')).toBe('submitted');
    expect(await unreserved('h-down')).toBe(0);
    // A answers again: the retry replays attempt 1 on A and gets the fill made at t0.
    e.hooks.beforeConvert = undefined;
    e.a.setOutage({ quote: false, convert: false });
    expect(await e.svc.convert(trader, { quoteId: q.quoteId }, 'h-down', at(STALE_CONVERSION_MS + 120_000))).toMatchObject({ status: 'settled' });
    expect(await journalCount('h-down')).toBe(1);
    expect(await metaOf('h-down')).toMatchObject({ fx_provider: 'prov-a', fx_hedge_attempt: 1 });
    expect(await unreserved('h-down')).toBe(0);
    expect(e.log.b).toEqual([]);
  });

  it('A down at quote time on attempt 1: the vendor quote comes from B, attempt 1 names B, and the retry stays on B after A is back', async () => {
    const e = env();
    e.a.setOutage({ quote: true });
    e.b.setOutage({ convert: true });
    const q = await e.svc.quote(trader, usd10, 'h-bq-q', t0);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-bq', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await attempts('h-bq')).map((r) => [r.attempt, r.provider])).toEqual([[1, 'prov-b']]);
    e.a.setOutage({ quote: false });
    e.b.setOutage({ convert: false });
    const aBefore = e.log.a.length;
    expect(await e.svc.convert(trader, { quoteId: q.quoteId }, 'h-bq', at(5_000))).toMatchObject({ status: 'settled' });
    expect(e.log.a).toHaveLength(aBefore);
    expect(await metaOf('h-bq')).toMatchObject({ fx_provider: 'prov-b', fx_hedge_attempt: 1 });
    expect(e.filled(e.a)).toBe(0);
    expect(e.filled(e.b)).toBe(1);
  });

  it('persist before call: the attempt row exists when convert is called and stays after a transport error', async () => {
    const e = env();
    let seen: unknown[] = [];
    e.hooks.beforeConvert = async () => {
      seen = (await attempts('h-persist')).map((r) => r.attempt);
      throw new Error('socket hang up');
    };
    const q = await e.svc.quote(trader, usd10, 'h-persist-q', t0);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-persist', t0)).rejects.toThrow('socket hang up');
    expect(seen).toEqual([1]);
    expect(await attempts('h-persist')).toHaveLength(1);
    expect(await state('h-persist')).toBe('submitted');
    e.hooks.beforeConvert = undefined;
    expect(await e.svc.convert(trader, { quoteId: q.quoteId }, 'h-persist', at(1_000))).toMatchObject({ status: 'settled' });
    expect(await attempts('h-persist')).toHaveLength(1);
  });

  it('two retries of one key on two service instances record one attempt-1 row and one vendor conversion', async () => {
    const e = env();
    const [x, y] = [e.service(), e.service()];
    const q = await x.quote(trader, usd10, 'h-conc-q', t0);
    const [r1, r2] = await Promise.all([x.convert(trader, { quoteId: q.quoteId }, 'h-conc', t0), y.convert(trader, { quoteId: q.quoteId }, 'h-conc', t0)]);
    expect(r1).toEqual(r2);
    expect(await attempts('h-conc')).toHaveLength(1);
    expect(e.filled(e.a)).toBe(1);
    expect(await journalCount('h-conc')).toBe(1);
    expect(await state('h-conc')).toBe('settled');
  });

  it('an overlapping retry replays attempt 1 while it is in flight: no attempt 2, one conversion, one journal', async () => {
    const e = env();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    let entered!: () => void;
    const started = new Promise<void>((r) => (entered = r));
    e.hooks.afterConvertStart = async () => {
      if (!first) return;
      first = false;
      entered();
      await gate; // the first convert is held in flight at the vendor
    };
    const q = await e.svc.quote(trader, usd10, 'h-over-q', t0);
    const p1 = e.service().convert(trader, { quoteId: q.quoteId }, 'h-over', t0);
    await started;
    const r2 = await e.service().convert(trader, { quoteId: q.quoteId }, 'h-over', at(1_000)).then((v) => v, (err: unknown) => err);
    release();
    const r1 = await p1;
    expect(r1).toMatchObject({ status: 'settled' });
    if (r2 instanceof Error) expect(r2).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    else expect(r2).toEqual(r1);
    expect(await attempts('h-over')).toHaveLength(1);
    expect(e.filled(e.a)).toBe(1);
    expect(await journalCount('h-over')).toBe(1);
    expect(e.log.b).toEqual([]);
  });

  it('UNKNOWN_QUOTE from the issuer on attempt 1 leaves the conversion submitted and reserved; the next retry replays attempt 1 under the conversion key', async () => {
    const e = env();
    let thrown = false;
    e.hooks.beforeConvert = () => {
      if (!thrown) {
        thrown = true;
        throw new FxError('UNKNOWN_QUOTE', 'the vendor lost it');
      }
    };
    const q = await e.svc.quote(trader, usd10, 'h-unk-q', t0);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-unk', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await state('h-unk')).toBe('submitted');
    expect(await unreserved('h-unk')).toBe(0);
    expect(await attempts('h-unk')).toHaveLength(1);
    expect(await e.svc.convert(trader, { quoteId: q.quoteId }, 'h-unk', at(1_000))).toMatchObject({ status: 'settled' });
    const converts = e.log.a.filter((c) => c.op === 'convert');
    expect(converts.map((c) => c.key)).toEqual(['h-unk', 'h-unk']);
    expect(converts[1]!.quoteId).toBe(converts[0]!.quoteId);
    expect(e.log.a.filter((c) => c.op === 'quote')).toHaveLength(1);
  });

  it('a QUOTE_EXPIRED on attempt 1 asks one pinned re-quote on the same provider, converts it under {key}:hedge:2 and settles with attempt 2', async () => {
    const e = env();
    let n = 0;
    e.hooks.beforeConvert = () => {
      if (n++ === 0) e.clock.advance(11_000); // the vendor's 10 s lifetime passes between quote and convert; the member's 30 s lock lives
    };
    const q = await e.svc.quote(trader, usd10, 'h-exp-q', t0);
    expect(await e.svc.convert(trader, { quoteId: q.quoteId }, 'h-exp', at(11_000))).toMatchObject({ status: 'settled' });
    expect(e.log.a.filter((c) => c.op === 'quote').map((c) => c.provider && plain(c.provider))).toEqual([undefined, 'prov-a']);
    expect(e.log.a.filter((c) => c.op === 'convert').map((c) => c.key)).toEqual(['h-exp', 'h-exp:hedge:2']);
    expect(e.log.b).toEqual([]);
    expect((await attempts('h-exp')).map((r) => [r.attempt, r.provider])).toEqual([[1, 'prov-a'], [2, 'prov-a']]);
    expect(await metaOf('h-exp')).toMatchObject({ fx_provider: 'prov-a', fx_hedge_attempt: 2 });
    expect(e.filled(e.a)).toBe(1);
  });

  it('a second QUOTE_EXPIRED voids with no third vendor quote and returns the reserve once', async () => {
    const e = env();
    e.hooks.beforeConvert = () => e.clock.advance(11_000);
    const q = await e.svc.quote(trader, usd10, 'h-exp2-q', t0);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-exp2', at(1_000))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(e.log.a.filter((c) => c.op === 'quote')).toHaveLength(2);
    expect(await attempts('h-exp2')).toHaveLength(2);
    expect(await state('h-exp2')).toBe('failed');
    expect(await unreserved('h-exp2')).toBe(1);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-exp2', at(2_000))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(e.log.a.filter((c) => c.op === 'quote')).toHaveLength(2);
    expect(e.log.b).toEqual([]);
  });

  it('a pinned re-quote whose provider is down leaves the conversion submitted; B is never called, and the retry replays the same attempt', async () => {
    const e = env();
    let n = 0;
    e.hooks.beforeConvert = () => {
      if (n++ === 0) {
        e.clock.advance(11_000);
        e.a.setOutage({ quote: true });
      }
    };
    const q = await e.svc.quote(trader, usd10, 'h-pin-q', t0);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-pin', at(1_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await state('h-pin')).toBe('submitted');
    expect(await attempts('h-pin')).toHaveLength(1);
    expect(e.log.b).toEqual([]);
    e.a.setOutage({ quote: false });
    expect(await e.svc.convert(trader, { quoteId: q.quoteId }, 'h-pin', at(2_000))).toMatchObject({ status: 'settled' });
    expect(e.log.b).toEqual([]);
    expect(await metaOf('h-pin')).toMatchObject({ fx_provider: 'prov-a', fx_hedge_attempt: 2 });
  });

  it('with attempts 1 and 2 recorded and attempt 2 failing PROVIDER_UNAVAILABLE, the retry replays attempt 2 under {key}:hedge:2 and never attempt 1 again', async () => {
    const e = env();
    let n = 0;
    e.hooks.beforeConvert = (call) => {
      if (n++ === 0) e.clock.advance(11_000);
      else if (call.key === 'h-high:hedge:2' && n === 2) throw new FxError('PROVIDER_UNAVAILABLE', 'attempt 2 outage');
    };
    const q = await e.svc.quote(trader, usd10, 'h-high-q', t0);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-high', at(1_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await attempts('h-high')).map((r) => r.attempt)).toEqual([1, 2]);
    expect(await e.svc.convert(trader, { quoteId: q.quoteId }, 'h-high', at(2_000))).toMatchObject({ status: 'settled' });
    expect(e.log.a.filter((c) => c.op === 'convert').map((c) => c.key)).toEqual(['h-high', 'h-high:hedge:2', 'h-high:hedge:2']);
    expect(e.log.a.filter((c) => c.op === 'quote')).toHaveLength(2);
    expect(await metaOf('h-high')).toMatchObject({ fx_hedge_attempt: 2 });
  });

  describe('a racing submit (another retry of the key got there first)', () => {
    /** The transfer exists as `created`; the first `submit` this service makes loses the race: `winner` runs as the other request, then submit throws. */
    const race = async (key: string, winner: (id: string) => Promise<void>) => {
      const e = env();
      const q = await e.svc.quote(trader, usd10, `${key}-q`, t0);
      const transfers = app.services.transfers;
      const t = await transfers.create({ idempotencyKey: key, kind: 'fx', fromPartyId: trader, toPartyId: trader, amount: money(1_000n, 'USD') }, t0);
      const real = transfers.apply.bind(transfers);
      transfers.apply = async (id, event, at2, extra) => {
        if (event === 'submit') {
          transfers.apply = real;
          await real(id, 'submit', at2);
          await winner(id);
          throw new Error('lost the race');
        }
        return real(id, event, at2, extra);
      };
      try {
        return { e, q, t, result: await e.svc.convert(trader, { quoteId: q.quoteId }, key, at(1_000)).then((v) => v, (err: unknown) => err) };
      } finally {
        transfers.apply = real;
      }
    };
    const untouched = (e: ReturnType<typeof env>) => {
      expect(e.log.a).toEqual([]);
      expect(e.log.b).toEqual([]);
    };

    it('the other request voided it: the loser answers as a failed replay, asks no vendor, and journals nothing', async () => {
      const { e, result } = await race('h-race-failed', async (id) => {
        await app.services.transfers.apply(id, 'fail', at(500), { failureCode: 'UNSUPPORTED_PAIR', reason: 'vendor refused' });
      });
      expect(result).toMatchObject({ code: 'VALIDATION_FAILED' });
      untouched(e);
      expect(await journalCount('h-race-failed')).toBe(0);
      expect(await attempts('h-race-failed')).toEqual([]);
      expect(await state('h-race-failed')).toBe('failed');
    });

    it('the other request settled it: the loser answers the settled view and calls no vendor', async () => {
      const s = app.services;
      const { e, q, result } = await race('h-race-settled', async (id) => {
        const wallet = await s.accounts.memberAccount(trader, 'wallet', 'USD');
        const pending = await s.accounts.memberAccount(trader, 'pending', 'USD');
        const j = await s.ledger.post({
          idempotencyKey: settleKey('h-race-settled'),
          kind: 'fx',
          transferId: id,
          effectiveAt: at(500),
          postings: [
            { accountId: wallet, currency: 'USD', amountMinor: 1_000n },
            { accountId: pending, currency: 'USD', amountMinor: -1_000n },
          ],
          metadata: { conversionId: 'fxc_other', quoteId: 'cq-other', from: { minor: '1000', currency: 'USD' }, total: { minor: '3672', currency: 'ILS' } },
        });
        await s.transfers.apply(id, 'settle', at(500), { journalId: j.id });
      });
      expect(result).toMatchObject({ conversionId: 'fxc_other', status: 'settled' });
      expect(q.quoteId).toBeDefined();
      untouched(e);
      expect(await journalCount('h-race-settled')).toBe(1);
    });

    it('the other request only submitted it: the loser carries on and settles once', async () => {
      const { e, result } = await race('h-race-submitted', async () => {});
      expect(result).toMatchObject({ status: 'settled' });
      expect(e.log.a.filter((c) => c.op === 'convert')).toHaveLength(1);
      expect(await journalCount('h-race-submitted')).toBe(1);
      expect(await state('h-race-submitted')).toBe('settled');
    });
  });

  describe('T-1233: the member quote never voids a conversion the vendor was asked to fill (TST-FX-001, TST-FX-006)', () => {
    /** A one-shot gate: the held side calls `hit()`, the test awaits `reached`, then `release()`s it. */
    const gate = () => {
      let reach!: () => void;
      let open!: () => void;
      const reached = new Promise<void>((r) => (reach = r));
      const opened = new Promise<void>((r) => (open = r));
      return {
        reached,
        release: open,
        hit: async () => {
          reach();
          await opened;
        },
      };
    };
    /** Never rejects: a request's outcome as a value, so a failing assertion cannot leave an unhandled rejection behind. */
    const outcome = <T>(p: Promise<T>) => p.then((v): unknown => v, (err: unknown): unknown => err);
    const sum = async (id: string, type: string, currency: string) => BigInt((await db.query<{ b: string }>(`select coalesce(sum(p.amount_minor), 0)::text as b from ledger.posting p join ledger.account a on a.id = p.account_id where a.owner_party_id = $1 and a.type = $2 and a.currency = $3`, [id, type, currency])).rows[0]!.b);
    /** Wallet USD and ILS as the member can spend them, and the pending USD balance (a reserve leaves it negative while held). */
    const balances = async (id: string) => {
      const purses = await app.services.accounts.purses(id);
      return { usd: purses.find((p) => p.currency === 'USD')!.available.minor, ils: purses.find((p) => p.currency === 'ILS')!.available.minor, pending: await sum(id, 'pending', 'USD') };
    };
    type Balances = Awaited<ReturnType<typeof balances>>;
    const count = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [key])).rows[0]!.n;
    const converts = (e: ReturnType<typeof env>) => [...e.log.a, ...e.log.b].filter((c) => c.op === 'convert');
    const quotes = (e: ReturnType<typeof env>) => [...e.log.a, ...e.log.b].filter((c) => c.op === 'quote');
    /** The service's private surface the guards are driven through. */
    type Internals = { unreserve(t: Transfer): Promise<void>; post(...a: unknown[]): Promise<unknown>; quoteById(id: string): Promise<{ quote: unknown } | undefined> };
    const internals = (svc: FxService) => svc as unknown as Internals;
    /** What the member lost from the wallet between two snapshots. */
    const lost = (b: Balances, a: Balances) => b.usd - a.usd;

    /** Its own database, services, funded member and held club rate, so other tests' leftovers cannot take a sweep's slots (T-1235 reuses it). */
    const freshFx = async () => {
      const fdb = await createTestDatabase();
      const fhost = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
      const fapp = approvalsAsGiven(createApp({ db: fdb, registry: fhost.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'fx.enabled': true }) }));
      const s = fapp.services;
      const fmember = uuidv7(NOW);
      await s.accounts.provisionMember(fmember);
      await s.ledger.post({
        idempotencyKey: `fund:t1233:${fmember}`,
        kind: 'load',
        postings: [
          { accountId: await s.accounts.systemAccount('partner_settlement', 'USD'), currency: 'USD', amountMinor: 1_000_000n },
          { accountId: await s.accounts.memberAccount(fmember, 'wallet', 'USD'), currency: 'USD', amountMinor: -1_000_000n },
        ],
      });
      await s.rates.publishFromPort('USD/ILS', 3_710_000n, NOW);
      const sim = fhost.simulators.fx;
      const fport = {
        convertDown: false,
        quoteDown: false,
        /** Every vendor call, quote or convert. */
        calls: 0,
        quote: async (input: Parameters<FxPort['quote']>[0]) => {
          fport.calls += 1;
          if (fport.quoteDown) throw new FxError('PROVIDER_UNAVAILABLE', 'scripted quote outage');
          return sim.quote(input);
        },
        convert: async (quoteId: string, key: string) => {
          fport.calls += 1;
          if (fport.convertDown) throw new FxError('PROVIDER_UNAVAILABLE', 'scripted convert outage');
          return sim.convert(quoteId, key);
        },
      };
      const fsvc = new FxService({ db: fdb, port: fport, rates: s.rates, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, plans: s.plans, flags: s.flags });
      return { db: fdb, services: s, member: fmember, port: fport, svc: fsvc, t0: NOW };
    };

    it('interleaving 1: B past the lock replays attempt 1 and settles the fill A is still holding; one journal, no unreserve, nothing given away', async () => {
      const e = env();
      const g = gate();
      let n = 0;
      e.hooks.afterConvertStart = async () => {
        if (n++ === 0) await g.hit(); // the simulator has filled; A's answer is held
      };
      const q = await e.svc.quote(trader, usd10, 'h33-i1-q', t0);
      const before = await balances(trader);
      const a = outcome(e.service().convert(trader, { quoteId: q.quoteId }, 'h33-i1', t0));
      await g.reached;
      const b = await outcome(e.service().convert(trader, { quoteId: q.quoteId }, 'h33-i1', at(31_000)));
      g.release();
      const ra = await a;
      expect(b).toMatchObject({ status: 'settled' });
      expect(ra).toEqual(b);
      expect(await journalCount('h33-i1')).toBe(1);
      expect(await unreserved('h33-i1')).toBe(0);
      expect(await state('h33-i1')).toBe('settled');
      expect(e.filled(e.a)).toBe(1);
      expect(e.log.b).toEqual([]);
      const after = await balances(trader);
      expect(lost(before, after)).toBe(1_000n);
      expect(after.ils - before.ils).toBe(BigInt(q.total.minor));
      expect(after.pending).toBe(before.pending);
    });

    it("interleaving 1, B's replay answers PROVIDER_UNAVAILABLE: B answers 503 and the conversion stays submitted and reserved; A released settles once", async () => {
      const e = env();
      const g = gate();
      let n = 0;
      e.hooks.afterConvertStart = async () => {
        if (n++ === 0) await g.hit();
      };
      let calls = 0;
      e.hooks.beforeConvert = () => {
        if (calls++ === 1) throw new FxError('PROVIDER_UNAVAILABLE', "B's replay: the vendor is down");
      };
      const q = await e.svc.quote(trader, usd10, 'h33-i1b-q', t0);
      const a = outcome(e.service().convert(trader, { quoteId: q.quoteId }, 'h33-i1b', t0));
      await g.reached;
      const b = await outcome(e.service().convert(trader, { quoteId: q.quoteId }, 'h33-i1b', at(31_000)));
      const midState = await state('h33-i1b');
      const midUnreserved = await unreserved('h33-i1b');
      g.release();
      const ra = await a;
      expect(b).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      expect(midState).toBe('submitted');
      expect(midUnreserved).toBe(0);
      expect(ra).toMatchObject({ status: 'settled' });
      expect(await journalCount('h33-i1b')).toBe(1);
      expect(await unreserved('h33-i1b')).toBe(0);
    });

    it('interleaving 2: B voids a conversion no vendor was asked about; A, held in the vendor quote, finds its record refused and calls no convert', async () => {
      const e = env();
      const g = gate();
      let first = true;
      e.hooks.beforeQuote = async () => {
        if (first) {
          first = false;
          await g.hit();
        }
      };
      const q = await e.svc.quote(trader, usd10, 'h33-i2-q', t0);
      const before = await balances(trader);
      const a = outcome(e.service().convert(trader, { quoteId: q.quoteId }, 'h33-i2', t0));
      await g.reached;
      const b = await outcome(e.service().convert(trader, { quoteId: q.quoteId }, 'h33-i2', at(31_000)));
      const midUnreserved = await unreserved('h33-i2');
      g.release();
      const ra = await a;
      expect(b).toMatchObject({ code: 'QUOTE_EXPIRED' });
      expect(midUnreserved).toBe(1);
      expect(ra).toMatchObject({ code: 'QUOTE_EXPIRED' });
      expect(await attempts('h33-i2')).toEqual([]);
      expect(converts(e)).toEqual([]);
      expect(await journalCount('h33-i2')).toBe(0);
      expect(await unreserved('h33-i2')).toBe(1);
      expect(await state('h33-i2')).toBe('failed');
      expect(await balances(trader)).toEqual(before);
    });

    it("the reviewer's case: A reserves and stalls in the vendor quote, B records, converts and settles; A's record is refused on the settled transfer, answers the settled view and returns nothing", async () => {
      const e = env();
      const g = gate();
      let first = true;
      e.hooks.beforeQuote = async () => {
        if (first) {
          first = false;
          await g.hit();
        }
      };
      const q = await e.svc.quote(trader, usd10, 'h33-rev-q', t0);
      const before = await balances(trader);
      const a = outcome(e.service().convert(trader, { quoteId: q.quoteId }, 'h33-rev', t0));
      await g.reached;
      const b = await outcome(e.service().convert(trader, { quoteId: q.quoteId }, 'h33-rev', at(1_000)));
      g.release();
      const ra = await a;
      expect(b).toMatchObject({ status: 'settled' });
      expect(ra).toEqual(b);
      expect(converts(e)).toHaveLength(1);
      expect(await unreserved('h33-rev')).toBe(0);
      expect(await journalCount('h33-rev')).toBe(1);
      expect(await count(reserveKey('h33-rev'))).toBe(1);
      expect((await balances(trader)).pending).toBe(before.pending);
      expect(await state('h33-rev')).toBe('settled');
    });

    it('(guard) unreserve is refused on a submitted transfer, a settled one and a failed one that has its settle journal; on a failed one without it, it posts once', async () => {
      const e = env();
      const svc = e.svc;
      const s = app.services;
      const reserved = async (key: string, mode: 'down' | 'ok') => {
        const q = await svc.quote(trader, usd10, `${key}-q`, t0);
        e.hooks.beforeConvert =
          mode === 'down'
            ? () => {
                throw new FxError('PROVIDER_UNAVAILABLE', 'down');
              }
            : undefined;
        await outcome(svc.convert(trader, { quoteId: q.quoteId }, key, t0));
        return (await s.transfers.byKey(key))!;
      };
      const conflict = { code: 'IDEMPOTENCY_CONFLICT' };
      const submitted = await reserved('h33-ug-sub', 'down');
      expect(submitted.state).toBe('submitted');
      await expect(internals(svc).unreserve(submitted)).rejects.toMatchObject(conflict);
      expect(await unreserved('h33-ug-sub')).toBe(0);
      const settled = await reserved('h33-ug-set', 'ok');
      expect(settled.state).toBe('settled');
      await expect(internals(svc).unreserve(settled)).rejects.toMatchObject(conflict);
      expect(await unreserved('h33-ug-set')).toBe(0);
      // Failed behind a settle journal (an inconsistent row, built by hand): the reserve is not returned.
      const odd = await reserved('h33-ug-odd', 'down');
      await s.ledger.post({
        idempotencyKey: settleKey('h33-ug-odd'),
        kind: 'fx',
        transferId: odd.id,
        effectiveAt: t0,
        postings: [
          { accountId: await s.accounts.memberAccount(trader, 'wallet', 'USD'), currency: 'USD', amountMinor: 1n },
          { accountId: await s.accounts.systemAccount('partner_settlement', 'USD'), currency: 'USD', amountMinor: -1n },
        ],
        metadata: {},
      });
      await s.transfers.apply(odd.id, 'fail', t0, { failureCode: 'QUOTE_EXPIRED', reason: 'test' });
      await expect(internals(svc).unreserve((await s.transfers.get(odd.id))!)).rejects.toMatchObject(conflict);
      expect(await unreserved('h33-ug-odd')).toBe(0);
      // Failed with no settle journal: it posts once, and a second call posts nothing more.
      const failed = await reserved('h33-ug-fail', 'down');
      const closed = await s.transfers.apply(failed.id, 'fail', t0, { failureCode: 'QUOTE_EXPIRED', reason: 'test' });
      const before = await balances(trader);
      await internals(svc).unreserve(closed);
      await internals(svc).unreserve(closed);
      expect(await unreserved('h33-ug-fail')).toBe(1);
      expect((await balances(trader)).usd - before.usd).toBe(1_000n);
    });

    it("interleaving 3: B voids between A's submit and A's reserve; A finds the conversion failed, reserves nothing and answers 409 QUOTE_EXPIRED", async () => {
      const e = env();
      const q = await e.svc.quote(trader, usd10, 'h33-i3-q', t0);
      const before = await balances(trader);
      const transfers = app.services.transfers;
      const real = transfers.apply.bind(transfers);
      let b: unknown;
      transfers.apply = async (id, event, when, extra) => {
        const r = await real(id, event, when, extra);
        if (event === 'submit') {
          transfers.apply = real;
          b = await outcome(e.service().convert(trader, { quoteId: q.quoteId }, 'h33-i3', at(31_000)));
        }
        return r; // after a submit, A's now stale, submitted view
      };
      let ra: unknown;
      try {
        ra = await outcome(e.service().convert(trader, { quoteId: q.quoteId }, 'h33-i3', t0));
      } finally {
        transfers.apply = real;
      }
      expect(b).toMatchObject({ code: 'QUOTE_EXPIRED' });
      expect(ra).toMatchObject({ code: 'QUOTE_EXPIRED' });
      expect(await state('h33-i3')).toBe('failed');
      // T-1965: the reserve is posted only while the transfer is submitted, so there is nothing to return.
      expect(await unreserved('h33-i3')).toBe(0);
      expect(await journalCount('h33-i3')).toBe(0);
      expect(converts(e)).toEqual([]);
      expect(await attempts('h33-i3')).toEqual([]);
      expect(await balances(trader)).toEqual(before);
    });

    it('the record wins the lock: B finds attempt 1 under the lock, does not fail the conversion and replays it; one fill, one settle journal, no unreserve', async () => {
      const e = env();
      const g = gate();
      let held = 0;
      // Only a transaction that inserts the attempt row waits, after it commits (the vendor has not been asked yet).
      const gated: Database = {
        query: ((text: string, params?: readonly unknown[]) => db.query(text, params)) as Database['query'],
        transaction: async (fn) => {
          let inserted = false;
          const r = await db.transaction((tx) =>
            fn({
              query: ((text: string, params?: readonly unknown[]) => {
                if (text.includes('insert into ops.fx_hedge_attempt')) inserted = true;
                return tx.query(text, params);
              }) as SqlClient['query'],
            }),
          );
          if (inserted) {
            held += 1;
            await g.hit();
          }
          return r;
        },
      };
      const q = await e.svc.quote(trader, usd10, 'h33-rec-q', t0);
      const a = outcome(e.service(gated).convert(trader, { quoteId: q.quoteId }, 'h33-rec', t0));
      await g.reached;
      expect(await attempts('h33-rec')).toHaveLength(1);
      const b = await outcome(e.service().convert(trader, { quoteId: q.quoteId }, 'h33-rec', at(31_000)));
      g.release();
      const ra = await a;
      expect(held).toBe(1);
      expect(b).toMatchObject({ status: 'settled' });
      expect(ra).toEqual(b);
      expect(e.filled(e.a)).toBe(1);
      expect(await journalCount('h33-rec')).toBe(1);
      expect(await unreserved('h33-rec')).toBe(0);
      expect(await state('h33-rec')).toBe('settled');
    });

    describe('interleaving 4: a superseded attempt', () => {
      /** A at t0 gets QUOTE_EXPIRED on attempt 1 and is held before recording attempt 2; B at t0 + 31 s is held in its attempt-1 convert. */
      const run = async (key: string, bReplayDown: boolean) => {
        const e = env();
        const aQuote = gate();
        const bConvert = gate();
        const aFill = gate();
        let pinnedHeld = false;
        let fillHeld = false;
        const nth = new Map<string, number>();
        e.hooks.beforeQuote = async (input) => {
          if (input.provider && !pinnedHeld) {
            pinnedHeld = true;
            await aQuote.hit();
          }
        };
        e.hooks.beforeConvert = async (call) => {
          const k = call.key!;
          const n = (nth.get(k) ?? 0) + 1;
          nth.set(k, n);
          if (k === key && n === 1) e.clock.advance(11_000); // the vendor's 10 s lifetime passes; the member's 30 s lock lives for A
          if (k === key && n === 2) await bConvert.hit(); // B's replay of attempt 1
          if (bReplayDown && k === `${key}:hedge:2` && n === 2) throw new FxError('PROVIDER_UNAVAILABLE', "B's replay of attempt 2 is down");
        };
        e.hooks.afterConvertStart = async () => {
          if (nth.get(`${key}:hedge:2`) === 1 && !fillHeld) {
            fillHeld = true;
            await aFill.hit(); // A's attempt-2 fill happened; its answer is held
          }
        };
        const q = await e.svc.quote(trader, usd10, `${key}-q`, t0);
        const before = await balances(trader);
        const a = outcome(e.service().convert(trader, { quoteId: q.quoteId }, key, t0));
        await aQuote.reached;
        const b = outcome(e.service().convert(trader, { quoteId: q.quoteId }, key, at(31_000)));
        await bConvert.reached;
        aQuote.release();
        await aFill.reached;
        bConvert.release();
        const rb = await b;
        const mid = { state: await state(key), unreserved: await unreserved(key) };
        aFill.release();
        const ra = await a;
        return { e, before, ra, rb, mid };
      };

      it("B's definite QUOTE_EXPIRED on attempt 1 is refused by attempt 2; B replays attempt 2, settles, and A answers the same view", async () => {
        const { e, before, ra, rb } = await run('h33-i4', false);
        expect(rb).toMatchObject({ status: 'settled' });
        expect(ra).toEqual(rb);
        expect(await journalCount('h33-i4')).toBe(1);
        expect(await metaOf('h33-i4')).toMatchObject({ fx_hedge_attempt: 2 });
        expect(await unreserved('h33-i4')).toBe(0);
        expect(await state('h33-i4')).toBe('settled');
        expect(e.filled(e.a)).toBe(1);
        expect((await balances(trader)).pending).toBe(before.pending);
      });

      it("variant: B's replay of attempt 2 answers 503; the conversion stays submitted and reserved, and A settles once", async () => {
        const { ra, rb, mid } = await run('h33-i4b', true);
        expect(rb).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
        expect(mid).toEqual({ state: 'submitted', unreserved: 0 });
        expect(ra).toMatchObject({ status: 'settled' });
        expect(await journalCount('h33-i4b')).toBe(1);
        expect(await unreserved('h33-i4b')).toBe(0);
      });
    });

    it('interleaving 5: an after-fill outage at t0, then a retry past the lock replays attempt 1, gets the fill and settles at the quoted total; no unreserve', async () => {
      const e = env();
      e.a.setOutage({ convert: 'after-fill' });
      const q = await e.svc.quote(trader, usd10, 'h33-i5-q', t0);
      const before = await balances(trader);
      await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h33-i5', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      e.a.setOutage({ convert: false });
      const r = await e.svc.convert(trader, { quoteId: q.quoteId }, 'h33-i5', at(31_000));
      expect(r).toMatchObject({ status: 'settled', total: q.total });
      expect(await journalCount('h33-i5')).toBe(1);
      expect(await unreserved('h33-i5')).toBe(0);
      expect(e.filled(e.a)).toBe(1);
      const after = await balances(trader);
      expect(lost(before, after)).toBe(1_000n);
      expect(after.ils - before.ils).toBe(BigInt(q.total.minor));
      expect(after.pending).toBe(before.pending);
    });

    it('no new exposure past the lock: attempt 1 recorded, convert 503; at t0 + 31 s the replay gets a definite QUOTE_EXPIRED and voids with no pinned re-quote', async () => {
      const e = env();
      let n = 0;
      e.hooks.beforeConvert = () => {
        if (n++ === 0) throw new FxError('PROVIDER_UNAVAILABLE', 'nothing filled');
        e.clock.advance(11_000); // the vendor's own 10 s lifetime is over by the replay
      };
      const q = await e.svc.quote(trader, usd10, 'h33-exp-q', t0);
      const before = await balances(trader);
      await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h33-exp', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h33-exp', at(31_000))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
      expect(await state('h33-exp')).toBe('failed');
      expect(await unreserved('h33-exp')).toBe(1);
      expect(quotes(e)).toHaveLength(1);
      expect(converts(e)).toHaveLength(2);
      expect(await attempts('h33-exp')).toHaveLength(1);
      expect(await balances(trader)).toEqual(before);
    });

    describe('a refused vendor quote names its attempt', () => {
      it('the unpinned first quote: a definite VALIDATION_FAILED closes (refused attempt 0); when another request recorded attempt 1 meanwhile the close is refused and the conversion is replayed', async () => {
        const e1 = env();
        e1.hooks.beforeQuote = () => {
          throw new FxError('VALIDATION_FAILED', 'the vendor refuses this quote');
        };
        const q1 = await e1.svc.quote(trader, usd10, 'h33-rq0-q', t0);
        const before = await balances(trader);
        await expect(e1.svc.convert(trader, { quoteId: q1.quoteId }, 'h33-rq0', t0)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
        expect(await state('h33-rq0')).toBe('failed');
        expect(await unreserved('h33-rq0')).toBe(1);
        expect(await balances(trader)).toEqual(before);

        const e = env();
        const g = gate();
        let calls = 0;
        e.hooks.beforeQuote = async () => {
          if (calls++ === 0) {
            await g.hit();
            throw new FxError('VALIDATION_FAILED', "A's quote is refused");
          }
        };
        let conv = 0;
        e.hooks.beforeConvert = () => {
          if (conv++ === 0) throw new FxError('PROVIDER_UNAVAILABLE', "B's convert is down"); // B recorded attempt 1; nothing filled
        };
        const q = await e.svc.quote(trader, usd10, 'h33-rq0b-q', t0);
        const a = outcome(e.service().convert(trader, { quoteId: q.quoteId }, 'h33-rq0b', t0));
        await g.reached;
        const b = await outcome(e.service().convert(trader, { quoteId: q.quoteId }, 'h33-rq0b', at(1_000)));
        expect(b).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
        g.release();
        const ra = await a;
        expect(ra).toMatchObject({ status: 'settled' });
        expect(await attempts('h33-rq0b')).toHaveLength(1);
        expect(await unreserved('h33-rq0b')).toBe(0);
        expect(await journalCount('h33-rq0b')).toBe(1);
      });

      it("the pinned re-quote after attempt 1's QUOTE_EXPIRED: a definite VALIDATION_FAILED closes (refused attempt 1); when another request recorded attempt 2 meanwhile it is refused and attempt 2 is replayed", async () => {
        const e1 = env();
        let first = true;
        e1.hooks.beforeConvert = () => {
          if (first) {
            first = false;
            e1.clock.advance(11_000);
          }
        };
        e1.hooks.beforeQuote = (input) => {
          if (input.provider) throw new FxError('VALIDATION_FAILED', 'the pinned quote is refused');
        };
        const q1 = await e1.svc.quote(trader, usd10, 'h33-rq1-q', t0);
        const before = await balances(trader);
        await expect(e1.svc.convert(trader, { quoteId: q1.quoteId }, 'h33-rq1', t0)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
        expect(await state('h33-rq1')).toBe('failed');
        expect(await unreserved('h33-rq1')).toBe(1);
        expect(await attempts('h33-rq1')).toHaveLength(1);
        expect(await balances(trader)).toEqual(before);

        const e = env();
        const g = gate();
        let pinned = 0;
        e.hooks.beforeQuote = async (input) => {
          if (input.provider && pinned++ === 0) {
            await g.hit();
            throw new FxError('VALIDATION_FAILED', "A's pinned quote is refused");
          }
        };
        let conv = 0;
        e.hooks.beforeConvert = (call) => {
          if (conv++ === 0) e.clock.advance(11_000); // attempt 1 is past the vendor's lifetime
          else if (call.key === 'h33-rq1b:hedge:2' && conv === 3) throw new FxError('PROVIDER_UNAVAILABLE', "B's attempt-2 convert is down");
        };
        const q = await e.svc.quote(trader, usd10, 'h33-rq1b-q', t0);
        const a = outcome(e.service().convert(trader, { quoteId: q.quoteId }, 'h33-rq1b', t0));
        await g.reached;
        const b = await outcome(e.service().convert(trader, { quoteId: q.quoteId }, 'h33-rq1b', at(1_000)));
        expect(b).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
        expect((await attempts('h33-rq1b')).map((r) => r.attempt)).toEqual([1, 2]);
        g.release();
        const ra = await a;
        expect(ra).toMatchObject({ status: 'settled' });
        expect(await unreserved('h33-rq1b')).toBe(0);
        expect(await journalCount('h33-rq1b')).toBe(1);
        expect(await metaOf('h33-rq1b')).toMatchObject({ fx_hedge_attempt: 2 });
      });
    });

    it('crash between fail and unreserve: the replay returns the reserve before it answers, once; a second replay returns nothing more', async () => {
      const e = env();
      let n = 0;
      e.hooks.beforeConvert = () => {
        if (n++ === 0) throw new FxError('PROVIDER_UNAVAILABLE', 'nothing filled');
        e.clock.advance(11_000);
      };
      const q = await e.svc.quote(trader, usd10, 'h33-crash-q', t0);
      const before = await balances(trader);
      await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h33-crash', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      const real = internals(e.svc).unreserve.bind(e.svc);
      let boom = true;
      internals(e.svc).unreserve = async (t) => {
        if (boom) {
          boom = false;
          throw new Error('db down between fail and unreserve');
        }
        return real(t);
      };
      await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h33-crash', at(31_000))).rejects.toThrow('db down between fail and unreserve');
      expect(await state('h33-crash')).toBe('failed');
      expect(await unreserved('h33-crash')).toBe(0);
      await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h33-crash', at(32_000))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
      expect(await unreserved('h33-crash')).toBe(1);
      expect(await balances(trader)).toEqual(before);
      await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h33-crash', at(33_000))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
      expect(await unreserved('h33-crash')).toBe(1);
    });

    it('(guard) the settle journal on a closed transfer is refused IDEMPOTENCY_CONFLICT and nothing posts', async () => {
      const e = env();
      e.hooks.beforeConvert = () => {
        throw new FxError('VALIDATION_FAILED', 'the vendor refuses');
      };
      const q = await e.svc.quote(trader, usd10, 'h33-sg-q', t0);
      await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h33-sg', t0)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      const t = (await app.services.transfers.byKey('h33-sg'))!;
      expect(t.state).toBe('failed');
      const held = (await internals(e.svc).quoteById(q.quoteId))!;
      await expect(internals(e.svc).post(trader, held.quote, held, 'fxc_late', 3_700_000n, money(3_700n, 'ILS'), t.id, 'h33-sg', at(1_000), { provider: 'prov-a', attempt: 1 })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await journalCount('h33-sg')).toBe(0);
    });

    it('the sweep takes no void slot for hedged rows on its own database: with limit 2, three hedged conversions older than an unhedged one hold none; it voids the unhedged one and replays each hedged one once (T-1235)', async () => {
      const f = await freshFx();
      try {
        const keys = ['sw-h1', 'sw-h2', 'sw-h3'];
        f.port.convertDown = true;
        for (const k of keys) {
          const q = await f.svc.quote(f.member, usd10, `${k}-q`, f.t0);
          await expect(f.svc.convert(f.member, { quoteId: q.quoteId }, k, f.t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
        }
        f.port.quoteDown = true;
        const qu = await f.svc.quote(f.member, usd10, 'sw-u-q', f.t0);
        await expect(f.svc.convert(f.member, { quoteId: qu.quoteId }, 'sw-u', new Date(f.t0.getTime() + 1_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
        f.port.quoteDown = false;
        const callsBefore = f.port.calls;
        const swept = await f.svc.voidStale(new Date(f.t0.getTime() + STALE_CONVERSION_MS + 5_000), STALE_CONVERSION_MS, 2);
        expect(swept.map((t) => t.idempotencyKey)).toEqual(['sw-u']);
        expect(f.port.calls).toBe(callsBefore + 3); // the provider is still down: one replay each, none for the void
        for (const k of keys) expect((await f.services.transfers.byKey(k))!.state).toBe('submitted');
        const n = async (suffix: string) => (await f.db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = any($1::text[])`, [keys.map((k) => `${k}${suffix}`)])).rows[0]!.n;
        expect([await n(':reserve'), await n(':unreserve')]).toEqual([3, 0]);
      } finally {
        await f.db.close();
      }
    }, 30_000);

    describe('T-1235: the sweep replays hedged conversions and returns stranded reserves (TST-FX-001, TST-FX-006)', () => {
      type Fresh = Awaited<ReturnType<typeof freshFx>>;
      const HOUR = 3_600_000;
      /** Scripts the port per conversion key (the vendor's answer) and logs the keys converted; a key with no script goes to the simulator. */
      const script = (f: Fresh) => {
        const orig = f.port.convert;
        const modes = new Map<string, 'down' | 'lose' | 'expired' | 'refuse'>();
        const converted: string[] = [];
        f.port.convert = async (quoteId: string, key: string) => {
          converted.push(key);
          const m = modes.get(key);
          if (m === 'down') throw new FxError('PROVIDER_UNAVAILABLE', 'scripted outage');
          if (m === 'expired') throw new FxError('QUOTE_EXPIRED', 'scripted expiry');
          if (m === 'refuse') throw new FxError('VALIDATION_FAILED', 'scripted refusal');
          const r = await orig(quoteId, key);
          if (m === 'lose') throw new FxError('PROVIDER_UNAVAILABLE', 'the answer was lost after the fill');
          return r;
        };
        return { modes, converted };
      };
      const stale = (f: Fresh, extraMs = 5_000) => new Date(f.t0.getTime() + STALE_CONVERSION_MS + extraMs);
      /** A conversion the vendor was asked to fill (attempt 1 recorded) whose answer never came back. */
      const attempt = async (f: Fresh, key: string, outcome: 'down' | 'lose', sc: ReturnType<typeof script>) => {
        sc.modes.set(key, outcome);
        const q = await f.svc.quote(f.member, usd10, `${key}-q`, f.t0);
        await expect(f.svc.convert(f.member, { quoteId: q.quoteId }, key, f.t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
        return q;
      };
      const ilsAvailable = async (f: Fresh) => (await f.services.accounts.purses(f.member)).find((p) => p.currency === 'ILS')?.available.minor ?? 0n;
      const jcount = async (f: Fresh, key: string) => (await f.db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [key])).rows[0]!.n;
      const stateOf = async (f: Fresh, key: string) => (await f.services.transfers.byKey(key))!.state;
      const usdAvailable = async (f: Fresh) => (await f.services.accounts.purses(f.member)).find((p) => p.currency === 'USD')!.available.minor;
      const pendingUsd = async (f: Fresh) => BigInt((await f.db.query<{ b: string }>(`select coalesce(sum(p.amount_minor), 0)::text as b from ledger.posting p join ledger.account a on a.id = p.account_id where a.owner_party_id = $1 and a.type = 'pending' and a.currency = 'USD'`, [f.member])).rows[0]!.b);
      /** The crash between `fail` and `unreserve`: the vendor refuses, the conversion fails, and the reserve return dies once. */
      const strand = async (f: Fresh, sc: ReturnType<typeof script>, key: string) => {
        const svc = internals(f.svc);
        const real = svc.unreserve.bind(f.svc);
        let boom = true;
        svc.unreserve = async (t) => {
          if (boom) {
            boom = false;
            throw new Error('db down between fail and unreserve');
          }
          return real(t);
        };
        sc.modes.set(key, 'refuse');
        const q = await f.svc.quote(f.member, usd10, `${key}-q`, f.t0);
        await expect(f.svc.convert(f.member, { quoteId: q.quoteId }, key, f.t0)).rejects.toThrow('db down between fail and unreserve');
        expect(await stateOf(f, key)).toBe('failed');
        expect(await jcount(f, reserveKey(key))).toBe(1);
        expect(await jcount(f, `${key}:unreserve`)).toBe(0);
      };

      it('hedged, three outcomes: a fill settles, a QUOTE_EXPIRED closes and returns the reserve, an outage stays submitted and is replayed again', async () => {
        const f = await freshFx();
        try {
          const sc = script(f);
          const before = await usdAvailable(f);
          const ilsBefore = await ilsAvailable(f);
          const fillQuote = await attempt(f, 'sw5-fill', 'lose', sc);
          await attempt(f, 'sw5-exp', 'down', sc);
          await attempt(f, 'sw5-down', 'down', sc);
          expect(await usdAvailable(f)).toBe(before - 3_000n);
          sc.modes.delete('sw5-fill');
          sc.modes.set('sw5-exp', 'expired');
          sc.converted.length = 0;
          const swept = await f.svc.voidStale(stale(f));
          expect(swept.map((t) => [t.idempotencyKey, t.state]).sort()).toEqual([
            ['sw5-exp', 'failed'],
            ['sw5-fill', 'settled'],
          ]);
          expect(swept.filter((t) => t.state === 'failed').map((t) => t.idempotencyKey)).toEqual(['sw5-exp']);
          expect(sc.converted.slice().sort()).toEqual(['sw5-down', 'sw5-exp', 'sw5-fill']);
          expect(await jcount(f, settleKey('sw5-fill'))).toBe(1);
          expect(await jcount(f, 'sw5-fill:unreserve')).toBe(0);
          expect(await stateOf(f, 'sw5-exp')).toBe('failed');
          expect(await jcount(f, 'sw5-exp:unreserve')).toBe(1);
          expect(await jcount(f, settleKey('sw5-exp'))).toBe(0);
          expect(await stateOf(f, 'sw5-down')).toBe('submitted');
          expect([await jcount(f, reserveKey('sw5-down')), await jcount(f, 'sw5-down:unreserve'), await jcount(f, settleKey('sw5-down'))]).toEqual([1, 0, 0]);
          // The expired one's reserve is back, the fill spent its own, the outage is still held.
          expect(await usdAvailable(f)).toBe(before - 2_000n);
          expect(await pendingUsd(f)).toBe(-1_000n);
          // The fill credits the member the quoted total (the member's price), not the vendor's.
          expect(await ilsAvailable(f)).toBe(ilsBefore + BigInt(fillQuote.total.minor));
          // A second run replays only the outage again; nothing else moves.
          sc.converted.length = 0;
          expect(await f.svc.voidStale(stale(f, 10_000))).toEqual([]);
          expect(sc.converted).toEqual(['sw5-down']);
          expect(await stateOf(f, 'sw5-down')).toBe('submitted');
          expect(await jcount(f, settleKey('sw5-fill'))).toBe(1);
          expect(await jcount(f, 'sw5-exp:unreserve')).toBe(1);
        } finally {
          await f.db.close();
        }
      }, 30_000);

      it('not starvable: limit 2 and hedgedPerRun 2, five unanswered hedged conversions older than an unhedged one: run 1 voids the unhedged one, runs 1-3 replay all five once, no run makes more than 2 vendor calls', async () => {
        const f = await freshFx();
        try {
          const sc = script(f);
          const keys = ['sw5-s1', 'sw5-s2', 'sw5-s3', 'sw5-s4', 'sw5-s5'];
          for (const k of keys) await attempt(f, k, 'down', sc);
          const qu = await f.svc.quote(f.member, usd10, 'sw5-su-q', f.t0);
          f.port.quoteDown = true;
          await expect(f.svc.convert(f.member, { quoteId: qu.quoteId }, 'sw5-su', new Date(f.t0.getTime() + 1_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
          f.port.quoteDown = false;
          sc.converted.length = 0;
          const runs: string[][] = [];
          const voided: string[][] = [];
          for (let i = 0; i < 3; i++) {
            const before = f.port.calls;
            const swept = await f.svc.voidStale(stale(f, 5_000 + i * 1_000), STALE_CONVERSION_MS, 2, 2);
            voided.push(swept.map((t) => t.idempotencyKey));
            runs.push(sc.converted.splice(0));
            expect(f.port.calls - before).toBeLessThanOrEqual(2);
          }
          expect(voided).toEqual([['sw5-su'], [], []]);
          expect(runs.every((r) => r.length <= 2)).toBe(true);
          expect(runs.flat().sort()).toEqual(keys);
          for (const k of keys) expect(await stateOf(f, k)).toBe('submitted');
          expect(await stateOf(f, 'sw5-su')).toBe('failed');
        } finally {
          await f.db.close();
        }
      }, 30_000);

      describe('T-1206: a hedged conversion left unresolved too long opens one ops case (TST-FX-CASE)', () => {
        const cases = async (f: Fresh) => (await f.db.query<{ id: string; kind: string; severity: string; dedupe_key: string; status: string; payload: Record<string, unknown> }>(`select id, kind, severity, dedupe_key, status, payload from ops.case where kind = 'fx_conversion_unclear' order by opened_at, id`)).rows;
        const atAge = (f: Fresh, ms: number) => new Date(f.t0.getTime() + ms);

        it('an unanswered convert: no case before 1 h; at 1 h exactly one, vendor_unanswered, amounts as strings, no vendor id; later sweeps add none; reserve and state unchanged', async () => {
          const f = await freshFx();
          try {
            const sc = script(f);
            const q = await attempt(f, 'c06-down', 'down', sc);
            const usdBefore = await usdAvailable(f);
            const pendingBefore = await pendingUsd(f);
            expect(await f.svc.voidStale(atAge(f, FX_UNCLEAR_CASE_AFTER_MS - 1))).toEqual([]);
            expect(await cases(f)).toEqual([]);
            expect(await f.svc.voidStale(atAge(f, FX_UNCLEAR_CASE_AFTER_MS))).toEqual([]);
            const opened = await cases(f);
            expect(opened).toHaveLength(1);
            const t = (await f.services.transfers.byKey('c06-down'))!;
            expect(opened[0]).toMatchObject({ kind: 'fx_conversion_unclear', severity: 'high', status: 'open', dedupe_key: `fx_conversion_unclear:${t.id}` });
            expect(opened[0]!.payload).toMatchObject({ transferId: t.id, partyId: f.member, from: { minor: '1000', currency: 'USD' }, total: { minor: q.total.minor, currency: 'ILS' }, reason: 'vendor_unanswered', attempts: 1 });
            expect(typeof (opened[0]!.payload['from'] as { minor: unknown }).minor).toBe('string');
            expect(opened[0]!.payload['hedgeAttemptId']).toBe((await f.db.query<{ id: string }>(`select id from ops.fx_hedge_attempt where transfer_id = $1 order by attempt desc limit 1`, [t.id])).rows[0]!.id);
            const vendorIds = (await f.db.query<{ external_id: string }>(`select r.external_id from ops.external_ref r join ops.fx_hedge_attempt a on a.id = r.entity_id where a.transfer_id = $1`, [t.id])).rows.map((r) => r.external_id);
            expect(vendorIds.length).toBeGreaterThan(0);
            for (const v of vendorIds) expect(JSON.stringify(opened[0]!.payload)).not.toContain(v);
            expect(await f.svc.voidStale(atAge(f, FX_UNCLEAR_CASE_AFTER_MS + 60_000))).toEqual([]);
            expect(await f.svc.voidStale(atAge(f, 2 * FX_UNCLEAR_CASE_AFTER_MS))).toEqual([]);
            expect(await cases(f)).toHaveLength(1);
            expect(await stateOf(f, 'c06-down')).toBe('submitted');
            expect(await usdAvailable(f)).toBe(usdBefore);
            expect(await pendingUsd(f)).toBe(pendingBefore);
            expect([await jcount(f, 'c06-down:unreserve'), await jcount(f, settleKey('c06-down'))]).toEqual([0, 0]);
          } finally {
            await f.db.close();
          }
        }, 30_000);

        it('an after-fill outage cleared before 1 h: the replay settles and no case opens; a conversion settled after its case keeps the case open', async () => {
          const f = await freshFx();
          try {
            const sc = script(f);
            await attempt(f, 'c06-fill', 'lose', sc);
            await attempt(f, 'c06-late', 'down', sc);
            sc.modes.delete('c06-fill');
            const swept = await f.svc.voidStale(atAge(f, 10 * 60_000));
            expect(swept.map((t) => t.idempotencyKey)).toEqual(['c06-fill']);
            expect(await cases(f)).toEqual([]);
            await f.svc.voidStale(atAge(f, FX_UNCLEAR_CASE_AFTER_MS));
            expect(await cases(f)).toHaveLength(1);
            sc.modes.delete('c06-late');
            await f.svc.voidStale(atAge(f, FX_UNCLEAR_CASE_AFTER_MS + 60_000));
            expect(await stateOf(f, 'c06-late')).toBe('settled');
            const c = await cases(f);
            expect(c).toHaveLength(1);
            expect(c[0]!.status).toBe('open'); // staff close it; nothing auto-closes
          } finally {
            await f.db.close();
          }
        }, 30_000);

        it('a definite refusal closes as before with no case; a conversion the vendor was never asked about voids with no case', async () => {
          const f = await freshFx();
          try {
            const sc = script(f);
            await attempt(f, 'c06-ref', 'down', sc);
            sc.modes.set('c06-ref', 'refuse');
            f.port.quoteDown = true;
            const q = await f.svc.quote(f.member, usd10, 'c06-never-q', f.t0);
            await expect(f.svc.convert(f.member, { quoteId: q.quoteId }, 'c06-never', f.t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
            f.port.quoteDown = false;
            expect((await f.db.query(`select 1 from ops.fx_hedge_attempt a join ops.transfer t on t.id = a.transfer_id where t.idempotency_key = 'c06-never'`)).rowCount).toBe(0);
            const swept = await f.svc.voidStale(atAge(f, 2 * FX_UNCLEAR_CASE_AFTER_MS));
            expect(swept.map((t) => [t.idempotencyKey, t.state]).sort()).toEqual([['c06-never', 'failed'], ['c06-ref', 'failed']]);
            expect(await cases(f)).toEqual([]);
          } finally {
            await f.db.close();
          }
        }, 30_000);

        it('unpriceable: with no member quote carrying the conversion, one case opens with reason unpriceable and nothing else moves', async () => {
          const f = await freshFx();
          try {
            const sc = script(f);
            const q = await attempt(f, 'c06-unp', 'down', sc);
            await f.db.query(`update ops.fx_quote set spent_key = null, spent_at = null where id = $1`, [q.quoteId]);
            const usdBefore = await usdAvailable(f);
            await f.svc.voidStale(atAge(f, FX_UNCLEAR_CASE_AFTER_MS));
            await f.svc.voidStale(atAge(f, FX_UNCLEAR_CASE_AFTER_MS + 1_000));
            const c = await cases(f);
            expect(c).toHaveLength(1);
            expect(c[0]!.payload).toMatchObject({ reason: 'unpriceable', from: { minor: '1000', currency: 'USD' } });
            expect(String(c[0]!.payload['summary'])).toContain('no member quote or party');
            expect(await stateOf(f, 'c06-unp')).toBe('submitted');
            expect(await usdAvailable(f)).toBe(usdBefore);
          } finally {
            await f.db.close();
          }
        }, 30_000);

        it('a replay that throws after the fill (the journal post fails) opens one case with reason replay_failed; the conversion stays submitted and reserved', async () => {
          const f = await freshFx();
          try {
            const sc = script(f);
            await attempt(f, 'c06-throw', 'down', sc);
            sc.modes.delete('c06-throw');
            internals(f.svc).post = async () => {
              throw new Error('db down while posting the fill');
            };
            const usdBefore = await usdAvailable(f);
            await f.svc.voidStale(atAge(f, FX_UNCLEAR_CASE_AFTER_MS));
            await f.svc.voidStale(atAge(f, FX_UNCLEAR_CASE_AFTER_MS + 1_000));
            const c = await cases(f);
            expect(c).toHaveLength(1);
            expect(c[0]!.payload).toMatchObject({ reason: 'replay_failed', from: { minor: '1000', currency: 'USD' } });
            expect(String(c[0]!.payload['summary'])).toContain('a fill may exist');
            expect(await stateOf(f, 'c06-throw')).toBe('submitted');
            expect(await usdAvailable(f)).toBe(usdBefore);
            expect(await jcount(f, settleKey('c06-throw'))).toBe(0);
          } finally {
            await f.db.close();
          }
        }, 30_000);

        it('a case-insert failure does not stop the sweep: the next row still opens its case, and the failed one opens on the next lap', async () => {
          const f = await freshFx();
          try {
            const sc = script(f);
            await attempt(f, 'c06-x1', 'down', sc);
            await attempt(f, 'c06-x2', 'down', sc);
            const d = (f.svc as unknown as { d: { db: Database } }).d;
            const real = d.db;
            let boom = true;
            d.db = {
              query: ((sql: string, params?: unknown[]) => {
                if (boom && sql.includes('insert into ops.case')) {
                  boom = false;
                  return Promise.reject(new Error('case insert failed'));
                }
                return real.query(sql, params);
              }) as Database['query'],
              transaction: real.transaction.bind(real),
            };
            await f.svc.voidStale(atAge(f, FX_UNCLEAR_CASE_AFTER_MS));
            expect(await cases(f)).toHaveLength(1);
            await f.svc.voidStale(atAge(f, FX_UNCLEAR_CASE_AFTER_MS + 1_000));
            expect(await cases(f)).toHaveLength(2);
            expect(await stateOf(f, 'c06-x1')).toBe('submitted');
            expect(await stateOf(f, 'c06-x2')).toBe('submitted');
          } finally {
            await f.db.close();
          }
        }, 30_000);
      });

      it('repair: a failed conversion stranded between fail and unreserve gets its reserve back once inside 24 h; a second run does nothing', async () => {
        const f = await freshFx();
        try {
          const sc = script(f);
          const before = await usdAvailable(f);
          await strand(f, sc, 'sw5-r1');
          expect(await usdAvailable(f)).toBe(before - 1_000n);
          const calls = f.port.calls;
          await f.svc.voidStale(new Date(f.t0.getTime() + HOUR));
          expect(await jcount(f, 'sw5-r1:unreserve')).toBe(1);
          expect(await usdAvailable(f)).toBe(before);
          expect(await pendingUsd(f)).toBe(0n);
          expect(f.port.calls).toBe(calls);
          await f.svc.voidStale(new Date(f.t0.getTime() + 2 * HOUR));
          expect(await jcount(f, 'sw5-r1:unreserve')).toBe(1);
          expect(await usdAvailable(f)).toBe(before);
        } finally {
          await f.db.close();
        }
      }, 30_000);

      it('repair: one failed longer ago than 24 h is left alone (reconciliation owns it)', async () => {
        const f = await freshFx();
        try {
          const sc = script(f);
          const before = await usdAvailable(f);
          await strand(f, sc, 'sw5-r2');
          await f.svc.voidStale(new Date(f.t0.getTime() + 25 * HOUR));
          expect(await jcount(f, 'sw5-r2:unreserve')).toBe(0);
          expect(await usdAvailable(f)).toBe(before - 1_000n);
        } finally {
          await f.db.close();
        }
      }, 30_000);

      it('repair: a failed conversion with a settle journal is never touched (no reversal)', async () => {
        const f = await freshFx();
        try {
          const sc = script(f);
          await attempt(f, 'sw5-r3', 'down', sc);
          const t = (await f.services.transfers.byKey('sw5-r3'))!;
          await f.services.ledger.post({
            idempotencyKey: settleKey('sw5-r3'),
            kind: 'fx',
            transferId: t.id,
            effectiveAt: f.t0,
            postings: [
              { accountId: await f.services.accounts.memberAccount(f.member, 'wallet', 'USD'), currency: 'USD', amountMinor: 1n },
              { accountId: await f.services.accounts.systemAccount('partner_settlement', 'USD'), currency: 'USD', amountMinor: -1n },
            ],
            metadata: {},
          });
          await f.services.transfers.apply(t.id, 'fail', f.t0, { failureCode: 'QUOTE_EXPIRED', reason: 'test' });
          await f.svc.voidStale(new Date(f.t0.getTime() + HOUR));
          expect(await jcount(f, 'sw5-r3:unreserve')).toBe(0);
          expect(await stateOf(f, 'sw5-r3')).toBe('failed');
        } finally {
          await f.db.close();
        }
      }, 30_000);
    });
  });

  it('every provider down and no valid club rate: the member quote is still refused PROVIDER_UNAVAILABLE (REQ-FX-004)', async () => {
    const e = env();
    e.a.setOutage({ quote: true });
    e.b.setOutage({ quote: true });
    await expect(e.svc.quote(trader, usd10, 'h-norate-q', new Date(t0.getTime() + 3 * 86_400_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(e.log.a).toEqual([]);
    expect(e.log.b).toEqual([]);
  });

  it('grants: club_app may select and insert on ops.fx_hedge_attempt, is refused update and delete, and a second attempt 1 for one transfer is refused', async () => {
    const transfer = (await app.services.transfers.byKey('h-rev'))!;
    const id = uuidv7(t0);
    expect((await db.asRole('club_app', (c) => c.query(`select id from ops.fx_hedge_attempt where transfer_id = $1`, [transfer.id]))).rowCount).toBe(1);
    await expect(db.asRole('club_app', (c) => c.query(`insert into ops.fx_hedge_attempt (id, transfer_id, attempt, provider, created_at) values ($1, $2, 1, 'prov-a', now())`, [id, transfer.id]))).rejects.toMatchObject({ code: '23505' });
    await db.asRole('club_app', (c) => c.query(`insert into ops.fx_hedge_attempt (id, transfer_id, attempt, provider, created_at) values ($1, $2, 2, 'prov-a', now())`, [id, transfer.id]));
    await expect(db.asRole('club_app', (c) => c.query(`insert into ops.fx_hedge_attempt (id, transfer_id, attempt, provider, created_at) values ($1, $2, 3, 'prov-a', now())`, [uuidv7(t0), transfer.id]))).rejects.toMatchObject({ code: '23514' });
    await expect(db.asRole('club_app', (c) => c.query(`update ops.fx_hedge_attempt set provider = 'x' where id = $1`, [id]))).rejects.toMatchObject({ code: '42501' });
    await expect(db.asRole('club_app', (c) => c.query(`delete from ops.fx_hedge_attempt where id = $1`, [id]))).rejects.toMatchObject({ code: '42501' });
  });
});

describe('T-1234: one quote per conversion key', () => {
  const t0 = new Date(NOW.getTime() + 6 * 86_400_000);
  const at = (ms: number) => new Date(t0.getTime() + ms);
  const usd = (minor: string) => ({ from: { minor, currency: 'USD' }, to: 'ILS' });
  type Port = { mode: 'ok' | 'outage' | 'reject'; converts: number; quote: FxPort['quote']; convert: FxPort['convert'] };
  let m1 = '';
  let m2 = '';
  let svc: FxService;
  let port: Port;

  const fund = async (id: string) => {
    const s = app.services;
    await s.accounts.provisionMember(id);
    await s.ledger.post({
      idempotencyKey: `fund:t1234:${id}`,
      kind: 'load',
      postings: [
        { accountId: await s.accounts.systemAccount('partner_settlement', 'USD'), currency: 'USD', amountMinor: 100_000_000n },
        { accountId: await s.accounts.memberAccount(id, 'wallet', 'USD'), currency: 'USD', amountMinor: -100_000_000n },
      ],
    });
  };
  const avail = async (id: string, currency: 'USD' | 'ILS') => (await app.services.accounts.purses(id)).find((p) => p.currency === currency)!.available.minor;
  /** Sum of the member's postings on one account type; the reserve leaves `pending` at minus the amount held. */
  const posted = async (id: string, type: string, currency: string) => BigInt((await db.query<{ b: string }>(`select coalesce(sum(p.amount_minor), 0)::text as b from ledger.posting p join ledger.account a on a.id = p.account_id where a.owner_party_id = $1 and a.type = $2 and a.currency = $3`, [id, type, currency])).rows[0]!.b);
  const count = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [key])).rows[0]!.n;
  const spentKey = async (quoteId: string) => (await db.query<{ spent_key: string | null }>(`select spent_key from ops.fx_quote where id = $1`, [quoteId])).rows[0]!.spent_key;
  const spentBy = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ops.fx_quote where spent_key = $1`, [key])).rows[0]!.n;
  const transfersUnder = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ops.transfer where idempotency_key = $1`, [key])).rows[0]!.n;
  const conflict = (quoteId?: string) => ({ code: 'IDEMPOTENCY_CONFLICT', ...(quoteId ? { extra: { quoteId } } : {}) });

  /** One-shot gates on `transfers.create`: the matching conversion stops after its claim and before the transfer exists. */
  const gates = new Map<string, { hit: () => void; gate: Promise<void> }>();
  const hold = (party: string, key: string) => {
    let hit!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((r) => (hit = r));
    const gate = new Promise<void>((r) => (release = r));
    gates.set(`${party}:${key}`, { hit, gate });
    return { reached, release };
  };
  let realCreate: App['services']['transfers']['create'];
  beforeAll(async () => {
    await holdManual(t0);
    m1 = uuidv7(NOW);
    m2 = uuidv7(NOW);
    await fund(m1);
    await fund(m2);
    const sim = host.simulators.fx;
    port = {
      mode: 'ok',
      converts: 0,
      quote: async (input) => sim.quote(input),
      convert: async (quoteId, key) => {
        if (port.mode === 'outage') throw new FxError('PROVIDER_UNAVAILABLE', 'scripted outage');
        if (port.mode === 'reject') throw new FxError('VALIDATION_FAILED', 'scripted reject');
        port.converts += 1;
        return sim.convert(quoteId, key);
      },
    };
    const s = app.services;
    svc = new FxService({ db, port, rates: s.rates, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, plans: s.plans, flags: s.flags });
    realCreate = s.transfers.create.bind(s.transfers);
    s.transfers.create = async (input, when) => {
      const k = `${input.fromPartyId}:${input.idempotencyKey}`;
      const g = input.kind === 'fx' ? gates.get(k) : undefined;
      if (g) {
        gates.delete(k);
        g.hit();
        await g.gate;
      }
      return realCreate(input, when);
    };
  });
  afterAll(() => {
    app.services.transfers.create = realCreate;
  });

  it('the mismatch: another quote under a submitted key answers 409, claims and posts nothing; its own quote settles, the other converts under a new key', async () => {
    const q1 = await svc.quote(m1, usd('1000'), 'k34-mm-q1', t0);
    const q2 = await svc.quote(m1, usd('2500'), 'k34-mm-q2', t0);
    const usd0 = await avail(m1, 'USD');
    const ils0 = await avail(m1, 'ILS');
    port.mode = 'outage';
    await expect(svc.convert(m1, { quoteId: q1.quoteId }, 'k34-mm', at(1_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await posted(m1, 'pending', 'USD')).toBe(-1_000n);
    port.mode = 'ok';
    const before = port.converts;
    await expect(svc.convert(m1, { quoteId: q2.quoteId }, 'k34-mm', at(2_000))).rejects.toMatchObject(conflict(q2.quoteId));
    expect(await spentKey(q2.quoteId)).toBeNull();
    expect(await count(settleKey('k34-mm'))).toBe(0);
    expect(port.converts).toBe(before);
    expect(await app.services.transfers.byKey('k34-mm')).toMatchObject({ state: 'submitted', amount: money(1_000n, 'USD') });
    expect(await posted(m1, 'pending', 'USD')).toBe(-1_000n);
    // Its own quote goes on at its own amounts.
    expect(await svc.convert(m1, { quoteId: q1.quoteId }, 'k34-mm', at(3_000))).toMatchObject({ quoteId: q1.quoteId, status: 'settled' });
    expect(await avail(m1, 'USD')).toBe(usd0 - 1_000n);
    expect(await avail(m1, 'ILS')).toBe(ils0 + BigInt(q1.total.minor));
    expect(await posted(m1, 'pending', 'USD')).toBe(0n);
    expect(await count(settleKey('k34-mm'))).toBe(1);
    // The other quote was never spent: it converts under a new key at its own amounts.
    expect(await svc.convert(m1, { quoteId: q2.quoteId }, 'k34-mm-2', at(4_000))).toMatchObject({ quoteId: q2.quoteId, status: 'settled' });
    expect(await avail(m1, 'USD')).toBe(usd0 - 3_500n);
    expect(await avail(m1, 'ILS')).toBe(ils0 + BigInt(q1.total.minor) + BigInt(q2.total.minor));
  });

  it('the race: two first attempts under one key with two quotes; the second answers 409, the first settles at its own amounts', async () => {
    const q1 = await svc.quote(m1, usd('1000'), 'k34-race-q1', t0);
    const q2 = await svc.quote(m1, usd('2500'), 'k34-race-q2', t0);
    const usd0 = await avail(m1, 'USD');
    const g = hold(m1, 'k34-race');
    const converts0 = port.converts;
    const a = svc.convert(m1, { quoteId: q1.quoteId }, 'k34-race', at(1_000));
    await g.reached;
    await expect(svc.convert(m1, { quoteId: q2.quoteId }, 'k34-race', at(1_000))).rejects.toMatchObject(conflict(q2.quoteId));
    g.release();
    expect(await a).toMatchObject({ quoteId: q1.quoteId, status: 'settled' });
    expect(await spentBy('k34-race')).toBe(1);
    expect(await spentKey(q1.quoteId)).toBe('k34-race');
    expect(await spentKey(q2.quoteId)).toBeNull();
    expect(await transfersUnder('k34-race')).toBe(1);
    expect(await count(reserveKey('k34-race'))).toBe(1);
    expect(await count(settleKey('k34-race'))).toBe(1);
    expect(port.converts).toBe(converts0 + 1);
    expect(await avail(m1, 'USD')).toBe(usd0 - 1_000n);
    expect((await app.services.transfers.byKey('k34-race'))!.amount).toEqual(money(1_000n, 'USD'));
  });

  it('a wrong quote id under a submitted key (unknown, another member\'s, spent by another key) answers 409 and keeps the reserve; the retry goes on', async () => {
    const q1 = await svc.quote(m1, usd('1000'), 'k34-wrong-q1', t0);
    const other = await svc.quote(m2, usd('1000'), 'k34-wrong-other', t0);
    const spent = await svc.quote(m1, usd('700'), 'k34-wrong-spent', t0);
    await svc.convert(m1, { quoteId: spent.quoteId }, 'k34-wrong-spender', at(500));
    port.mode = 'outage';
    await expect(svc.convert(m1, { quoteId: q1.quoteId }, 'k34-wrong', at(1_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    port.mode = 'ok';
    const converts1 = port.converts;
    for (const id of ['cq_nope', other.quoteId, spent.quoteId]) {
      await expect(svc.convert(m1, { quoteId: id }, 'k34-wrong', at(2_000))).rejects.toMatchObject(conflict(id));
    }
    expect(await app.services.transfers.byKey('k34-wrong')).toMatchObject({ state: 'submitted' });
    expect(await count('k34-wrong:unreserve')).toBe(0);
    expect(await posted(m1, 'pending', 'USD')).toBe(-1_000n);
    expect(await spentKey(other.quoteId)).toBeNull();
    expect(await spentKey(spent.quoteId)).toBe('k34-wrong-spender');
    expect(port.converts).toBe(converts1);
    expect(await svc.convert(m1, { quoteId: q1.quoteId }, 'k34-wrong', at(3_000))).toMatchObject({ status: 'settled' });
  });

  it('a submitted transfer under the key with no quote carrying it: any presented quote answers 409; nothing is claimed, voided, reserved, asked or posted', async () => {
    const q1 = await svc.quote(m1, usd('1000'), 'k34-nospent-q1', t0);
    port.mode = 'outage';
    await expect(svc.convert(m1, { quoteId: q1.quoteId }, 'k34-nospent', at(1_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    port.mode = 'ok';
    // The key's claim is gone (set up directly): the transfer is submitted and reserved, but no quote carries the key.
    await db.query(`update ops.fx_quote set spent_key = null, spent_at = null where id = $1`, [q1.quoteId]);
    const own = await svc.quote(m1, usd('2500'), 'k34-nospent-q2', t0);
    const before = port.converts;
    const pending = await posted(m1, 'pending', 'USD');
    for (const id of [own.quoteId, q1.quoteId, 'cq_nope']) {
      await expect(svc.convert(m1, { quoteId: id }, 'k34-nospent', at(2_000))).rejects.toMatchObject(conflict(id));
    }
    expect(await spentKey(own.quoteId)).toBeNull();
    expect(await spentKey(q1.quoteId)).toBeNull();
    expect(await app.services.transfers.byKey('k34-nospent')).toMatchObject({ state: 'submitted', amount: money(1_000n, 'USD') });
    expect(await count('k34-nospent:unreserve')).toBe(0);
    expect(await count(settleKey('k34-nospent'))).toBe(0);
    expect(await posted(m1, 'pending', 'USD')).toBe(pending);
    expect(port.converts).toBe(before);
  });

  it('terminal replays are unchanged: a settled key answers its view and a failed key its failed replay, with the other quote unclaimed', async () => {
    const q1 = await svc.quote(m1, usd('1000'), 'k34-term-q1', t0);
    const q2 = await svc.quote(m1, usd('2500'), 'k34-term-q2', t0);
    const settled = await svc.convert(m1, { quoteId: q1.quoteId }, 'k34-term-ok', at(1_000));
    expect(await svc.convert(m1, { quoteId: q2.quoteId }, 'k34-term-ok', at(2_000))).toEqual(settled);
    expect(await spentKey(q2.quoteId)).toBeNull();
    port.mode = 'reject';
    await expect(svc.convert(m1, { quoteId: q2.quoteId }, 'k34-term-bad', at(2_000))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    port.mode = 'ok';
    const q3 = await svc.quote(m1, usd('300'), 'k34-term-q3', t0);
    await expect(svc.convert(m1, { quoteId: q3.quoteId }, 'k34-term-bad', at(3_000))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await spentKey(q3.quoteId)).toBeNull();
  });

  it('two members, one key: both claim before either transfer exists; the second is refused after the first one\'s transfer, releases its quote, and moves nothing', async () => {
    const q1 = await svc.quote(m1, usd('1000'), 'k34-two-q1', t0);
    const q3 = await svc.quote(m2, usd('1500'), 'k34-two-q3', t0);
    const m2usd = await avail(m2, 'USD');
    const m2ils = await avail(m2, 'ILS');
    const m2pending = await posted(m2, 'pending', 'USD');
    const usd1 = await avail(m1, 'USD');
    const g1 = hold(m1, 'k34-two');
    const g2 = hold(m2, 'k34-two');
    const a = svc.convert(m1, { quoteId: q1.quoteId }, 'k34-two', at(1_000));
    await g1.reached;
    const b = svc.convert(m2, { quoteId: q3.quoteId }, 'k34-two', at(1_000));
    b.catch(() => undefined);
    await g2.reached;
    g1.release();
    const settled = await a;
    g2.release();
    await expect(b).rejects.toMatchObject(conflict());
    expect(settled).toMatchObject({ quoteId: q1.quoteId, status: 'settled' });
    expect(await spentKey(q3.quoteId)).toBeNull();
    expect(await transfersUnder('k34-two')).toBe(1);
    expect(await app.services.transfers.byKey('k34-two')).toMatchObject({ fromPartyId: m1, state: 'settled' });
    expect(await avail(m1, 'USD')).toBe(usd1 - 1_000n);
    expect(await avail(m2, 'USD')).toBe(m2usd);
    expect(await avail(m2, 'ILS')).toBe(m2ils);
    expect(await posted(m2, 'pending', 'USD')).toBe(m2pending);
    expect(await count(settleKey('k34-two'))).toBe(1);
    expect(await svc.convert(m2, { quoteId: q3.quoteId }, 'k34-two-2', at(2_000))).toMatchObject({ quoteId: q3.quoteId, status: 'settled' });
    expect(await avail(m2, 'USD')).toBe(m2usd - 1_500n);
  });

  it('two members, one key: the first one\'s transfer already exists at the second\'s claim; 409 at the claim and the quote is not spent', async () => {
    const q1 = await svc.quote(m1, usd('1000'), 'k34-claim-q1', t0);
    const q3 = await svc.quote(m2, usd('1500'), 'k34-claim-q3', t0);
    port.mode = 'outage';
    await expect(svc.convert(m1, { quoteId: q1.quoteId }, 'k34-claim', at(1_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    port.mode = 'ok';
    // The second request read the key before the transfer was there: its own `byKey` sees nothing, the claim's check sees the row.
    const transfers = app.services.transfers;
    const realByKey = transfers.byKey.bind(transfers);
    let first = true;
    transfers.byKey = async (k) => {
      if (first && k === 'k34-claim') {
        first = false;
        return undefined;
      }
      return realByKey(k);
    };
    try {
      await expect(svc.convert(m2, { quoteId: q3.quoteId }, 'k34-claim', at(2_000))).rejects.toMatchObject(conflict());
    } finally {
      transfers.byKey = realByKey;
    }
    expect(await spentKey(q3.quoteId)).toBeNull();
    expect(await transfersUnder('k34-claim')).toBe(1);
  });

  it('a non-FX transfer created under the key after the claim: released, 409, nothing reserved, asked or posted', async () => {
    const q1 = await svc.quote(m1, usd('1000'), 'k34-p2p-q1', t0);
    const usd0 = await avail(m1, 'USD');
    const ils0 = await avail(m1, 'ILS');
    const g = hold(m1, 'k34-p2p');
    const before = port.converts;
    const a = svc.convert(m1, { quoteId: q1.quoteId }, 'k34-p2p', at(1_000));
    a.catch(() => undefined);
    await g.reached;
    const p2p = await app.services.transfers.create({ idempotencyKey: 'k34-p2p', kind: 'p2p', fromPartyId: m1, toPartyId: m2, amount: money(1_000n, 'USD') }, at(1_000));
    g.release();
    await expect(a).rejects.toMatchObject(conflict());
    expect(await spentKey(q1.quoteId)).toBeNull();
    expect(await count(reserveKey('k34-p2p'))).toBe(0);
    expect(await count(settleKey('k34-p2p'))).toBe(0);
    expect(port.converts).toBe(before);
    expect(await app.services.transfers.byKey('k34-p2p')).toMatchObject({ id: p2p.id, kind: 'p2p', state: 'created' });
    expect(await avail(m1, 'USD')).toBe(usd0);
    expect(await avail(m1, 'ILS')).toBe(ils0);
    // Created before the claim: the same 409 (already so at the owner check).
    const q2 = await svc.quote(m1, usd('800'), 'k34-p2p-q2', t0);
    await app.services.transfers.create({ idempotencyKey: 'k34-p2p-early', kind: 'p2p', fromPartyId: m1, toPartyId: m2, amount: money(800n, 'USD') }, at(1_000));
    await expect(svc.convert(m1, { quoteId: q2.quoteId }, 'k34-p2p-early', at(2_000))).rejects.toMatchObject(conflict());
    expect(await spentKey(q2.quoteId)).toBeNull();
  });

  it('the claim lock does not cross keys: a conversion held under K does not stop one under K2', async () => {
    const q1 = await svc.quote(m1, usd('1000'), 'k34-lock-q1', t0);
    const q2 = await svc.quote(m1, usd('900'), 'k34-lock-q2', t0);
    const g = hold(m1, 'k34-lock-a');
    const a = svc.convert(m1, { quoteId: q1.quoteId }, 'k34-lock-a', at(1_000));
    await g.reached;
    expect(await svc.convert(m1, { quoteId: q2.quoteId }, 'k34-lock-b', at(1_000))).toMatchObject({ status: 'settled' });
    g.release();
    expect(await a).toMatchObject({ status: 'settled' });
  });
});

describe('a conversion takes only what the purse holds (T-2012)', () => {
  const t0 = new Date(NOW.getTime() + 20 * 86_400_000);
  const at = (ms: number) => new Date(t0.getTime() + ms);
  const usd10 = { from: { minor: '1000', currency: 'USD' }, to: 'ILS' };
  beforeAll(() => holdManual(t0));

  /** A member holding `minor` cents, a live quote for ten dollars, and the provider's calls counted. */
  async function round(name: string, minor = 1_000n) {
    const s = app.services;
    const sim = host.simulators.fx;
    const vendor = { quotes: 0, converts: 0, down: false };
    const port: FxPort = {
      quote: async (input) => ((vendor.quotes += 1), sim.quote(input)),
      convert: async (quoteId, k) => {
        vendor.converts += 1;
        if (vendor.down) throw new FxError('PROVIDER_UNAVAILABLE', 'scripted outage');
        return sim.convert(quoteId, k);
      },
    };
    const svc = new FxService({ db, port, rates: s.rates, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, plans: s.plans, flags: s.flags });
    const party = uuidv7(NOW);
    const key = `fx-t2012-${name}`;
    await s.accounts.provisionMember(party);
    const wallet = await s.accounts.memberAccount(party, 'wallet', 'USD');
    const partner = await s.accounts.systemAccount('partner_settlement', 'USD');
    let moves = 0;
    /** Into the wallet, or out of it when negative. */
    const move = (amount: bigint) => s.ledger.post({ idempotencyKey: `${key}:move-${(moves += 1)}`, kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: amount }, { accountId: wallet, currency: 'USD', amountMinor: -amount }] });
    await move(minor);
    const q = await svc.quote(party, usd10, `${key}-q`, t0);
    const read = async () => ({
      state: (await s.transfers.byKey(key))?.state,
      code: (await s.transfers.byKey(key))?.failureCode,
      journals: (await db.query<{ k: string }>(`select idempotency_key as k from ledger.journal where idempotency_key in ($1, $2, $3) order by id`, [`${key}:reserve`, `${key}:settle`, `${key}:unreserve`])).rows.map((r) => r.k.slice(key.length + 1)),
      asked: vendor.quotes + vendor.converts,
      wallet: -(await s.ledger.balance(wallet, 'USD')),
    });
    return { svc, party, key, vendor, move, read, convert: (when = at(1_000)) => svc.convert(party, { quoteId: q.quoteId }, key, when), id: async () => (await s.transfers.byKey(key))!.id };
  }
  type Round = Awaited<ReturnType<typeof round>>;
  /** Runs `then` right after the conversion was submitted: past its check of the purse, before its reserve. */
  function afterSubmit(then: () => Promise<unknown>) {
    const { transfers } = app.services;
    const real = transfers.apply.bind(transfers);
    vi.spyOn(transfers, 'apply').mockImplementationOnce(async (id, event, when, extra) => {
      expect(event).toBe('submit');
      const t = await real(id, event, when, extra);
      await then();
      return t;
    });
  }
  afterEach(() => vi.restoreAllMocks());
  const short = (wallet = 0n) => ({ state: 'failed', code: 'INSUFFICIENT_FUNDS', journals: [], asked: 0, wallet });
  const converted = { state: 'settled', code: undefined, journals: ['reserve', 'settle'], asked: 2, wallet: 0n };
  /** A replay of an ended conversion: the code and the conversion's id, and nothing else in the answer. */
  const replayed = async (r: Round) => {
    const e = await r.convert().catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect((e as DomainError).extra).toEqual({ transferId: await r.id() });
  };

  it('money that leaves between the check and the reserve: 422, failed, nothing posted, nobody asked; a replay says so with an empty purse and with a full one', async () => {
    const r = await round('leaves');
    afterSubmit(() => r.move(-400n));
    const e = await r.convert().catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'INSUFFICIENT_FUNDS', message: 'Not enough in the purse to convert' });
    expect((e as DomainError).extra).toEqual({ available: '600', currency: 'USD' });
    expect(await r.read()).toEqual(short(600n));
    const history = async () => (await app.services.transfers.history(await r.id())).map((h) => h.to);
    expect(await history()).toEqual(['created', 'submitted', 'failed']);
    await r.move(-600n);
    await replayed(r);
    expect(await r.read()).toEqual(short());
    await r.move(5_000n);
    await replayed(r);
    expect(await r.read()).toEqual(short(5_000n));
    expect(await history()).toEqual(['created', 'submitted', 'failed']);
    expect((await r.svc.list(r.party)).items).toMatchObject([{ state: 'not_converted', setAside: false }]);
    expect(await r.svc.closeKey(r.party, r.key, at(2_000))).toEqual({ closed: true });
    // A new quote and a new key convert.
    const q = await r.svc.quote(r.party, usd10, `${r.key}-q2`, at(2_000));
    expect(await r.svc.convert(r.party, { quoteId: q.quoteId }, `${r.key}-2`, at(3_000))).toMatchObject({ status: 'settled' });
  });

  it('the exact balance converts', async () => {
    const r = await round('exact');
    expect(await r.convert()).toMatchObject({ status: 'settled' });
    expect(await r.read()).toEqual(converted);
  });

  it('a conversion already reserved goes on with an empty purse and settles once; settled, it answers its first journal', async () => {
    const r = await round('reserved');
    r.vendor.down = true;
    await expect(r.convert()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await r.read()).toMatchObject({ state: 'submitted', journals: ['reserve'], wallet: 0n });
    r.vendor.down = false;
    const first = await r.convert(at(2_000));
    expect(first).toMatchObject({ status: 'settled' });
    expect(await r.convert(at(3_000))).toEqual(first);
    expect(await r.read()).toEqual({ ...converted, asked: 3 });
  });

  it.each(['created', 'submitted'] as const)('a conversion that stopped while it was %s, asked for again with an empty purse, ends the same way', async (stopped) => {
    const r = await round(`stopped-${stopped}`);
    const { transfers, ledger } = app.services;
    if (stopped === 'created') vi.spyOn(transfers, 'apply').mockRejectedValueOnce(new Error('stopped'));
    else vi.spyOn(ledger, 'postNoOverdraft').mockRejectedValueOnce(new Error('stopped'));
    await expect(r.convert()).rejects.toThrow('stopped');
    expect((await r.read()).state).toBe(stopped);
    await r.move(-1_000n);
    await expect(r.convert(at(2_000))).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS', extra: { available: '0', currency: 'USD' } });
    expect(await r.read()).toEqual(short());
    await replayed(r);
  });

  it.each(['reserved', 'settled'] as const)('a shortage found after another request with the key %s it fails nothing: it is answered as it stands', async (how) => {
    const r = await round(`other-${how}`);
    const { ledger } = app.services;
    const real = ledger.postNoOverdraft.bind(ledger);
    let other: unknown;
    vi.spyOn(ledger, 'postNoOverdraft').mockImplementationOnce(async (input, guard) => {
      if (how === 'reserved') await real(input, guard);
      else other = await r.convert();
      throw new DomainError('INSUFFICIENT_FUNDS', 'short', { available: '0', currency: 'USD' });
    });
    const answer = await r.convert();
    expect(answer).toMatchObject({ status: 'settled' });
    if (how === 'settled') expect(answer).toEqual(other);
    expect(await r.read()).toEqual(converted);
  });

  it('a conversion that another request ended first is answered with that end, not as a shortage', async () => {
    const r = await round('ended');
    afterSubmit(async () => {
      await r.move(-1_000n);
      await app.services.transfers.apply(await r.id(), 'fail', at(500), { failureCode: 'QUOTE_EXPIRED', reason: 'stale' });
    });
    await expect(r.convert()).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(await r.read()).toEqual({ ...short(), code: 'QUOTE_EXPIRED' });
  });

  it('a purse emptied by the same key answers that conversion, not a shortage', async () => {
    const r = await round('twin');
    const { transfers } = app.services;
    let first: unknown;
    // This request looks for the key before the other one has made its conversion, and at the purse after.
    vi.spyOn(transfers, 'byKey').mockImplementationOnce(async () => {
      first = await r.convert();
      return undefined;
    });
    expect(await r.convert()).toEqual(first);
    expect(await r.read()).toEqual(converted);
  });

  it('the check before a conversion exists leaves no conversion and no spent quote', async () => {
    const r = await round('before');
    await r.move(-1n);
    await expect(r.convert()).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS', extra: { available: '999', currency: 'USD' } });
    expect(await r.read()).toMatchObject({ state: undefined, journals: [], asked: 0 });
    await r.move(1n);
    expect(await r.convert()).toMatchObject({ status: 'settled' });
  });

  describe('T-2054: a conversion another request settles at the same moment answers as settled', () => {
    /** The settle journal posted and the request died before the transfer settled: the conversion stays `submitted`. */
    async function stopped(name: string) {
      const r = await round(name);
      const submit = app.services.transfers.apply.bind(app.services.transfers);
      vi.spyOn(app.services.transfers, 'apply').mockImplementationOnce(submit).mockRejectedValueOnce(new Error('stopped'));
      await expect(r.convert()).rejects.toThrow('stopped');
      vi.restoreAllMocks();
      expect(await r.read()).toMatchObject({ state: 'submitted', journals: ['reserve', 'settle'] });
      return r;
    }

    it('a retry that loses the settle of a posted journal answers the settled conversion', async () => {
      const r = await stopped('lost-settle');
      const { transfers } = app.services;
      const real = transfers.apply.bind(transfers);
      let first: unknown;
      // The other request settles between this one's read of the transfer and its own settle.
      vi.spyOn(transfers, 'apply').mockImplementationOnce(async (id, event, when, extra) => {
        expect(event).toBe('settle');
        first = await r.convert();
        return real(id, event, when, extra);
      });
      const second = await r.convert();
      expect(second).toMatchObject({ status: 'settled' });
      expect(second).toEqual(first);
      expect(await r.read()).toEqual(converted);
      expect((await transfers.history(await r.id())).filter((e) => e.to === 'settled')).toHaveLength(1);
    });

    it('two retries at once both answer the settled conversion', async () => {
      const r = await stopped('twin-retries');
      const [a, b] = await Promise.all([r.convert(), r.convert()]);
      expect(a).toMatchObject({ status: 'settled' });
      expect(b).toEqual(a);
      expect(await r.read()).toEqual(converted);
    });
  });
});

describe('TST-FX-001, TST-LED-001: a fee that rounds to zero, and an amount that comes to nothing (T-2156)', () => {
  const t0 = new Date(NOW.getTime() + 30 * 86_400_000);
  /** The club's ILS per USD here, and its inverse as the quote prices it. */
  const RATE: Record<Currency, bigint> = { USD: 3_700_000n, ILS: 270_270n };
  const other = (c: Currency): Currency => (c === 'USD' ? 'ILS' : 'USD');
  const PAIRS: Currency[] = ['USD', 'ILS'];
  beforeAll(() => holdManual(t0));

  /** A service whose provider calls are counted. */
  const counted = () => {
    const s = app.services;
    const sim = host.simulators.fx;
    const asked = { calls: 0 };
    const port: FxPort = {
      quote: async (input) => ((asked.calls += 1), sim.quote(input)),
      convert: async (quoteId, key) => ((asked.calls += 1), sim.convert(quoteId, key)),
    };
    return { asked, svc: new FxService({ db, port, rates: s.rates, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, plans: s.plans, flags: s.flags }) };
  };
  /** A member of its own, funded in both currencies. */
  const funded = async (name: string) => {
    const s = app.services;
    const id = uuidv7(NOW);
    await s.accounts.provisionMember(id);
    for (const currency of PAIRS) {
      await s.ledger.post({
        idempotencyKey: `fund:t2156:${name}:${currency}`,
        kind: 'load',
        postings: [
          { accountId: await s.accounts.systemAccount('partner_settlement', currency), currency, amountMinor: 10_000_000n },
          { accountId: await s.accounts.memberAccount(id, 'wallet', currency), currency, amountMinor: -10_000_000n },
        ],
      });
    }
    return id;
  };
  const quoteRows = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ops.fx_quote where idempotency_key = $1`, [key])).rows[0]!.n;
  const pending = async (id: string) => (await db.query<{ currency: string; net: string }>(`select a.currency::text, sum(p.amount_minor)::text as net from ledger.posting p join ledger.account a on a.id = p.account_id where a.owner_party_id = $1 and a.type = 'pending' group by a.currency having sum(p.amount_minor) <> 0`, [id])).rows;
  /** The legs of the key's two journals, as `journal type currency amount`. */
  const legsOf = async (key: string) =>
    (
      await db.query<{ k: string; type: string; currency: string; amount: string }>(
        `select j.idempotency_key as k, a.type::text, p.currency::text, p.amount_minor::text as amount from ledger.journal j join ledger.posting p on p.journal_id = j.id join ledger.account a on a.id = p.account_id where j.idempotency_key in ($1, $2)`,
        [reserveKey(key), settleKey(key)],
      )
    ).rows;

  /**
   * Of an amount that brings `total` and a fee of `markup`: with nothing to receive the quote is refused and leaves nothing; otherwise it
   * converts, each journal balances in each currency, the fee leg is there only for a fee, and the fee shown is the fee booked.
   */
  async function refusedOrSettles(r: ReturnType<typeof counted>, party: string, from: Currency, minor: bigint, total: bigint, markup: bigint, key: string) {
    const before = r.asked.calls;
    const answer = await r.svc.quote(party, { from: { minor: minor.toString(), currency: from }, to: other(from) }, `${key}-q`, t0).catch((e: unknown) => e);
    if (total === 0n) {
      expect(answer).toMatchObject({ code: 'VALIDATION_FAILED', extra: { field: 'amount' } });
      expect([await quoteRows(`${key}-q`), r.asked.calls]).toEqual([0, before]);
      return;
    }
    expect(answer).toMatchObject({ total: { minor: total.toString() }, markup: { minor: markup.toString() } });
    expect(await r.svc.convert(party, { quoteId: (answer as FxQuoteView).quoteId }, key, t0)).toMatchObject({ status: 'settled' });
    const legs = await legsOf(key);
    for (const [k, currencies] of [[reserveKey(key), 1], [settleKey(key), 2]] as const) {
      const sums = new Map<string, bigint>();
      for (const l of legs.filter((x) => x.k === k)) sums.set(l.currency, (sums.get(l.currency) ?? 0n) + BigInt(l.amount));
      expect([...sums.values()]).toEqual(Array.from({ length: currencies }, () => 0n));
    }
    expect(legs.filter((l) => l.type === 'fee_income').map((l) => [l.currency, l.amount])).toEqual(markup === 0n ? [] : [[other(from), (-markup).toString()]]);
  }

  /** `[from, amount, received, fee]`: the last amount of which each fee rounds to zero and the first of which it does not, and a gross of zero and of one. */
  const EDGES: [bigint, [Currency, bigint, bigint, bigint][]][] = [
    [0n, [['USD', 1n, 4n, 0n], ['USD', 200n, 740n, 0n], ['ILS', 1n, 0n, 0n], ['ILS', 2n, 1n, 0n]]],
    [1n, [['USD', 1351n, 4999n, 0n], ['USD', 1352n, 5001n, 1n], ['ILS', 18_498n, 4999n, 0n], ['ILS', 18_499n, 4999n, 1n], ['ILS', 1n, 0n, 0n], ['ILS', 2n, 1n, 0n]]],
    [50n, [['USD', 26n, 96n, 0n], ['USD', 27n, 99n, 1n], ['ILS', 368n, 99n, 0n], ['ILS', 369n, 99n, 1n], ['ILS', 1n, 0n, 0n], ['ILS', 2n, 1n, 0n]]],
    [150n, [['USD', 9n, 33n, 0n], ['USD', 10n, 36n, 1n], ['ILS', 123n, 33n, 0n], ['ILS', 124n, 33n, 1n], ['ILS', 1n, 0n, 0n], ['ILS', 2n, 1n, 0n]]],
  ];

  it.each(EDGES)('a plan fee of %s basis points: at each rounding edge the quote is refused or settles, and no reserve is left', async (fee, edges) => {
    const s = app.services;
    const party = await funded(`fee-${fee}`);
    const planCode = `t2156-${fee}`;
    await s.plans.ensurePlan(planCode, planCode);
    await s.plans.createVersion({ planCode, price: money(9_900n, 'USD'), termMonths: 12, entitlements: {}, fxMarkupBps: fee, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    const m = await s.memberships.create({ idempotencyKey: `m-t2156-${fee}`, memberPartyId: party, funderPartyId: party, funderEmail: 'f@example.com', planCode }, t0);
    await s.memberships.setStatus(m.id, 'active', t0);
    expect(await s.fx.markupFor(party)).toBe(fee);
    const r = counted();
    for (const [from, minor, total, markup] of edges) await refusedOrSettles(r, party, from, minor, total, markup, `t2156-${fee}-${from}-${minor}`);
    expect(await pending(party)).toEqual([]);
  }, 30_000);

  it('over sampled amounts and fees a quote is refused or settles', async () => {
    const party = await funded('property');
    const r = counted();
    let run = 0;
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...PAIRS), fc.oneof(fc.bigInt(1n, 200n), fc.bigInt(1n, 20_000n)), fc.oneof(fc.constantFrom(0n, 1n, 5_000n, 10_000n), fc.bigInt(0n, 10_000n)), async (from, minor, fee) => {
        r.svc.markupFor = async () => fee;
        const gross = money(applyRate(minor, RATE[from]), other(from));
        const markup = applyBps(gross, fee).minor;
        await refusedOrSettles(r, party, from, minor, gross.minor - markup, markup, `t2156-prop-${(run += 1)}`);
      }),
      // The fee takes the whole of what would be received, at all of it and at half of one unit.
      { numRuns: 20, examples: [['USD', 1n, 10_000n], ['ILS', 2n, 5_000n]] },
    );
    expect(await pending(party)).toEqual([]);
  }, 30_000);

  it('a fee that takes all there is to receive is refused for a conversion and for a load quote: no row, no provider call, the same again under the key', async () => {
    const party = await funded('refusal');
    const r = counted();
    r.svc.markupFor = async () => 10_000n;
    const body = { from: { minor: '1000', currency: 'USD' }, to: 'ILS' };
    for (const [key, asked] of [['t2156-all-q', body], ['t2156-all-q', body], ['t2156-load-q', { ...body, memberPartyId: party }]] as const) {
      await expect(r.svc.quote(party, asked, key, t0)).rejects.toMatchObject({ code: 'VALIDATION_FAILED', extra: { field: 'amount' } });
      expect(await quoteRows(key)).toBe(0);
    }
    expect(r.asked.calls).toBe(0);
  });
});

describe('T-1233: invariants over every conversion this file made', () => {
  it('no key has both a settle and an unreserve journal; every terminal conversion nets zero on its pending account', async () => {
    const both = await db.query<{ k: string }>(`select t.idempotency_key as k from ops.transfer t where t.kind = 'fx' and exists (select 1 from ledger.journal where idempotency_key = t.idempotency_key || ':settle') and exists (select 1 from ledger.journal where idempotency_key = t.idempotency_key || ':unreserve')`);
    expect(both.rows).toEqual([]);
    // Two rows are hand-built: 'h33-ug-odd' is failed behind a settle journal (the unreserve guard's refusal case, its reserve is held on purpose),
    // and 'h-race-settled' (T-1196) is settled by a stub that never reserved.
    const open = await db.query<{ k: string; net: string }>(
      `select t.idempotency_key as k, sum(p.amount_minor)::text as net
         from ops.transfer t join ledger.journal j on j.transfer_id = t.id join ledger.posting p on p.journal_id = j.id join ledger.account a on a.id = p.account_id and a.type = 'pending'
        where t.kind = 'fx' and t.state in ('settled', 'failed') and t.idempotency_key not in ('h33-ug-odd', 'h-race-settled')
        group by t.idempotency_key having sum(p.amount_minor) <> 0`,
    );
    expect(open.rows).toEqual([]);
  });
});
