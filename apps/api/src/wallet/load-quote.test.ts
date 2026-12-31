// TST-WAL-006 (T-2059, T-2061; REQ-WAL-006, REQ-FX-002): the markup and total a payer is shown when adding money are the ones the load charges.
// A quote naming the member to be loaded is priced with that member's markup under the load's own permission check, needs no balance, is
// refused by POST /fx/conversions, and POST /loads given its id charges it once. Over the funding simulator and PGlite with a real passkey.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-02T09:00:00Z');
let member = '';
let access = '';
let stepUpToken = '';
let signingKey: Awaited<ReturnType<typeof generateSigningKey>>;

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  signingKey = await generateSigningKey();
  app = createApp({ db, registry: host.registry, market: 'US', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'fx.enabled': true }) });
  const s = app.services;
  const started = await s.otp.start({ phone: '+12125550100', locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Dana' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Dana', response: await device.register(r1.options!) });
  access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  member = principal.partyId;
  const su = await s.stepUp.start(principal);
  stepUpToken = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
}, 60_000);
afterAll(async () => db.close());

const USD_100 = { minor: '10000', currency: 'USD' };
const call = (method: string, url: string, body: unknown, h: Record<string, string> = {}, now = NOW) => dispatch(app, { method, url, headers: { authorization: `Bearer ${access}`, ...h }, rawBody: JSON.stringify(body), now });
const load = (body: Record<string, unknown>, key: string, now = NOW) => call('POST', '/v1/loads', { memberPartyId: member, amount: USD_100, method: 'apple_pay', paymentMethodId: 'pm_ok', purseCurrency: 'ILS', ...body }, { 'idempotency-key': key, 'x-step-up': stepUpToken }, now);
const quote = (key: string, body: Record<string, unknown> = {}, now = NOW) => call('POST', '/v1/fx/quotes', { from: USD_100, to: 'ILS', memberPartyId: member, ...body }, { 'idempotency-key': key }, now);
const later = (ms: number) => new Date(NOW.getTime() + ms);
const spentKey = async (quoteId: string) => (await db.query<{ spent_key: string | null }>('select spent_key from ops.fx_quote where id = $1', [quoteId])).rows[0]!.spent_key;
interface Quote { quoteId: string; markupBps: number; total: { minor: string; currency: string }; rateVersion: number }
const quoted = async (key: string, body: Record<string, unknown> = {}) => (await quote(key, body)).body as Quote;
const purse = async (party: string, currency: 'USD' | 'ILS') => (await app.services.accounts.purses(party)).find((p) => p.currency === currency)!.available.minor;
const byKey = (key: string) => app.services.transfers.byKey(key);

/** A member this payer funds, on a plan whose markup is not the default. */
const kid = async (name: string): Promise<string> => {
  const id = uuidv7(NOW);
  const m = await app.services.memberships.create({ idempotencyKey: `m-${name}`, memberPartyId: id, funderPartyId: member, funderEmail: 'f@example.com', planCode: 'lean' }, NOW);
  await app.services.memberships.setStatus(m.id, 'active', NOW);
  return id;
};

describe('the shown markup and total are the charged ones', () => {
  beforeAll(async () => {
    await app.services.rates.publishFromPort('USD/ILS', 3_700_000n, NOW);
    await app.services.plans.ensurePlan('lean', 'Zuz Lean');
    await app.services.plans.createVersion({ planCode: 'lean', price: money(9_900n, 'USD'), termMonths: 12, entitlements: {}, fxMarkupBps: 25n, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  });

  it('a quote for adding money is given to a payer with an empty purse', async () => {
    expect(await purse(member, 'USD')).toBe(0n);
    expect((await quote('q-empty-purse')).body).toMatchObject({ total: { currency: 'ILS' } });
  });

  it('a funder is shown the markup and total that the load for their member charges', async () => {
    const child = await kid('own-rate');
    const q = await quoted('q-for-kid', { memberPartyId: child });
    expect(q.markupBps).toBe(25);
    const charged = await load({ memberPartyId: child, quoteId: q.quoteId }, 'load-for-kid');
    expect(charged.body).toMatchObject({ credited: q.total, rateVersion: q.rateVersion });
    expect(Number((await byKey('load-for-kid'))!.conversion!.markupBps)).toBe(q.markupBps);
    expect(await purse(child, 'ILS')).toBe(BigInt(q.total.minor));
  });

  it('the quote has the permission check of the load', async () => {
    const stranger = uuidv7(NOW);
    expect((await quote('q-stranger', { memberPartyId: stranger })).body).toMatchObject({ code: 'FORBIDDEN' });
    const closed = await kid('closed');
    await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $2, 'closed', $3)`, [closed, randomBytes(16), NOW]);
    expect((await quote('q-closed', { memberPartyId: closed })).body).toMatchObject({ code: 'FORBIDDEN' });
    expect((await quote('q-not-an-id', { memberPartyId: 7 })).status).toBe(422);
  });

  it('one quote key names one member', async () => {
    await quoted('q-one-member');
    expect((await quote('q-one-member', { memberPartyId: await kid('second') })).body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await quote('q-one-member', { memberPartyId: undefined })).body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('POST /fx/conversions refuses a load quote and nothing moves', async () => {
    expect((await load({ purseCurrency: 'USD' }, 'fund-own-usd')).status).toBe(201);
    const q = await quoted('q-not-convertible');
    const res = await call('POST', '/v1/fx/conversions', { quoteId: q.quoteId }, { 'idempotency-key': 'convert-load-quote', 'x-step-up': stepUpToken });
    expect(res.body).toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(res.body).not.toHaveProperty('quoteSpent');
    expect(await byKey('convert-load-quote')).toBeUndefined();
    expect(await purse(member, 'USD')).toBe(10_000n);
    expect((await load({ quoteId: q.quoteId }, 'load-after-convert')).status).toBe(201);
  });

  it('the load charges the accepted quote after the rate moved, and its replay answers after the quote expired', async () => {
    const q = await quoted('q-locked');
    await app.services.rates.publishFromPort('USD/ILS', 3_750_000n, NOW);
    const first = await load({ quoteId: q.quoteId }, 'load-locked');
    expect(first.body).toMatchObject({ state: 'settled', credited: q.total, rateVersion: q.rateVersion });
    expect((await load({ quoteId: q.quoteId }, 'load-locked', later(60_000))).body).toMatchObject({ id: (first.body as { id: string }).id, credited: q.total });
    // A request under a key that names a load is not taken for another quote's.
    const other = await quoted('q-other-for-key');
    expect((await load({ quoteId: other.quoteId }, 'load-locked')).body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('an expired quote is refused and no transfer is made', async () => {
    const q = await quoted('q-expires');
    const res = await load({ quoteId: q.quoteId }, 'load-expired', later(31_000));
    expect(res.body).toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(await byKey('load-expired')).toBeUndefined();
  });

  it('a quote refused to a load makes no transfer afterwards, under that key or another', async () => {
    const q = await quoted('q-refused');
    expect((await load({ quoteId: q.quoteId }, 'load-void', later(31_000))).body).toMatchObject({ code: 'QUOTE_EXPIRED' });
    // A request of the same key that looked at its clock before the quote expired.
    expect((await load({ quoteId: q.quoteId }, 'load-void')).body).toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect((await load({ quoteId: q.quoteId }, 'load-void-other')).body).toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(await byKey('load-void')).toBeUndefined();
    expect(await byKey('load-void-other')).toBeUndefined();
  });

  it('a refusal says the quote is spent only when this server has spent or voided it (T-2061)', async () => {
    const q = await quoted('q-says-spent');
    const refusal = { code: 'QUOTE_EXPIRED', quoteId: q.quoteId, quoteSpent: true };
    // Voided by this refusal, then found voided: under the same key and under another.
    expect((await load({ quoteId: q.quoteId }, 'load-says-spent', later(31_000))).body).toMatchObject(refusal);
    expect((await load({ quoteId: q.quoteId }, 'load-says-spent')).body).toMatchObject(refusal);
    expect((await load({ quoteId: q.quoteId }, 'load-says-spent-other')).body).toMatchObject(refusal);
    // Charged by another load.
    const charged = await quoted('q-says-charged');
    expect((await load({ quoteId: charged.quoteId }, 'load-says-charged')).status).toBe(201);
    expect((await load({ quoteId: charged.quoteId }, 'load-says-charged-other')).body).toMatchObject({ code: 'QUOTE_EXPIRED', quoteSpent: true });
  });

  it('a refusal that spent nothing of the payer does not say so (T-2061)', async () => {
    const child = await kid('says-nothing');
    const theirs = await app.services.fx.quote(child, { from: USD_100, to: 'ILS', memberPartyId: child }, 'q-says-theirs', NOW);
    // A quote a conversion claimed under this very key, its transfer not yet made: something may still be made under the key.
    const claimed = (await call('POST', '/v1/fx/quotes', { from: { minor: '1', currency: 'USD' }, to: 'ILS' }, { 'idempotency-key': 'q-says-claimed' })).body as Quote;
    await db.query('update ops.fx_quote set spent_key = $2, spent_at = $3 where id = $1', [claimed.quoteId, 'load-says-claimed', NOW]);
    for (const [name, quoteId] of [['theirs', theirs.quoteId], ['unknown', 'cq_unknown'], ['claimed', claimed.quoteId]] as const) {
      const res = await load({ quoteId }, `load-says-${name}`);
      expect(res.body, name).toMatchObject({ code: 'QUOTE_EXPIRED' });
      expect(res.body, name).not.toHaveProperty('quoteSpent');
    }
  });

  it("a load that names a conversion's quote leaves it unspent (T-2062)", async () => {
    const q = (await call('POST', '/v1/fx/quotes', { from: USD_100, to: 'ILS' }, { 'idempotency-key': 'q-conversion-kept' })).body as Quote;
    if (!q.quoteId) throw new Error('no quote');
    const res = await load({ quoteId: q.quoteId }, 'load-with-conversion-quote');
    expect(res.body).toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(res.body).not.toHaveProperty('quoteSpent');
    expect(await spentKey(q.quoteId)).toBeNull();
    expect(await byKey('load-with-conversion-quote')).toBeUndefined();
  });

  it('a load quote answers with its member, also on replay, and a conversion quote with none (T-2061)', async () => {
    const child = await kid('echo');
    // As the books write the id, whatever case the request used.
    for (let i = 0; i < 2; i++) expect((await quote('q-echo-kid', { memberPartyId: child.toUpperCase() })).body).toMatchObject({ memberPartyId: child });
    const conversion = await quote('q-echo-conversion', { memberPartyId: undefined, from: { minor: '1', currency: 'USD' } });
    expect(conversion.status).toBe(201);
    expect(conversion.body).not.toHaveProperty('memberPartyId');
  });

  it("a load with the member's id in capitals goes on once, and a repeat in either case answers it (T-2385)", async () => {
    const child = await kid('capitals');
    const capitals = child.toUpperCase();
    expect(capitals).not.toBe(child);
    const q = await quoted('q-capitals', { memberPartyId: child });
    const first = await load({ memberPartyId: capitals, quoteId: q.quoteId }, 'load-capitals');
    expect(first.body).toMatchObject({ state: 'settled', credited: q.total });
    const { id } = first.body as { id: string };
    for (const memberPartyId of [child, capitals]) expect((await load({ memberPartyId, quoteId: q.quoteId }, 'load-capitals')).body).toMatchObject({ id, state: 'settled', credited: q.total });
    expect(await spentKey(q.quoteId)).toBe('load-capitals');
    expect((await db.query<{ n: number }>('select count(*)::int as n from ops.transfer where to_party_id = $1', [child])).rows[0]).toEqual({ n: 1 });
    expect(await purse(child, 'ILS')).toBe(BigInt(q.total.minor));
  });

  it('a transfer left created with its quote claimed is finished by a repeat in capitals (T-2385)', async () => {
    const child = await kid('capitals-left');
    const q = await quoted('q-capitals-left', { memberPartyId: child });
    // The first step alone: the transfer is inserted and the quote claimed, and nothing is submitted.
    await app.services.loads.begin({ payerPartyId: member, memberPartyId: child, method: 'apple_pay', paymentMethodId: 'pm_ok', amount: money(10_000n, 'USD'), purse: 'ILS', quoteId: q.quoteId }, 'load-capitals-left', NOW);
    const left = (await byKey('load-capitals-left'))!;
    expect(left.state).toBe('created');
    expect(await spentKey(q.quoteId)).toBe('load-capitals-left');
    const again = await load({ memberPartyId: child.toUpperCase(), quoteId: q.quoteId }, 'load-capitals-left');
    expect(again.body).toMatchObject({ id: left.id, state: 'settled', credited: q.total });
    expect(await purse(child, 'ILS')).toBe(BigInt(q.total.minor));
  });

  it('a replay of a quoted load without its quote is a conflict', async () => {
    const q = await quoted('q-replay-bare');
    expect((await load({ quoteId: q.quoteId }, 'load-replay-bare')).status).toBe(201);
    expect((await load({}, 'load-replay-bare')).body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await load({}, 'load-bare-twice')).status).toBe(201);
    expect((await load({}, 'load-bare-twice')).status).toBe(201);
  });

  it('a quote for more than the books can hold is refused as invalid', async () => {
    // Over the largest stored amount as asked, and only once converted.
    for (const minor of ['9223372036854775808', '9000000000000000000']) {
      const res = await quote(`q-huge-${minor}`, { from: { minor, currency: 'USD' } });
      expect(res.status, minor).toBe(422);
      expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    }
    // Shekels over the bound convert to dollars under it, so the amount as asked is what is refused.
    const shekels = await quote('q-huge-ils', { from: { minor: '9223372036854775808', currency: 'ILS' }, to: 'USD' });
    expect(shekels.status).toBe(422);
    expect(shekels.body).toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('a load of more than the books can hold is refused as invalid and no transfer is made', async () => {
    // Over the largest stored amount as asked, and only once converted.
    const cases = [['as-asked', '9223372036854775808', 'USD'], ['converted', '9000000000000000000', 'ILS']] as const;
    for (const [name, minor, purseCurrency] of cases) {
      const res = await load({ amount: { minor, currency: 'USD' }, purseCurrency }, `load-huge-${name}`);
      expect(res.status, name).toBe(422);
      expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(await byKey(`load-huge-${name}`), name).toBeUndefined();
    }
  });

  it('a member gets 30 new quotes a minute, and a replay is not counted', async () => {
    const at = later(60_000);
    const statuses: number[] = [];
    for (let i = 0; i < 30; i++) statuses.push((await quote(`q-rate-${i}`, {}, at)).status);
    expect(new Set(statuses)).toEqual(new Set([201]));
    const over = await quote('q-rate-over', {}, at);
    expect(over.status).toBe(429);
    expect(over.body).toMatchObject({ code: 'RATE_LIMITED', retryAfterSeconds: 60 });
    expect((await quote('q-rate-0', {}, at)).status).toBe(201);
    expect((await quote('q-rate-next-minute', {}, later(120_000))).status).toBe(201);
  });

  it('a quote that does not match the load is refused and no transfer is made', async () => {
    const child = await kid('mismatch');
    const conversion = (await call('POST', '/v1/fx/quotes', { from: USD_100, to: 'ILS' }, { 'idempotency-key': 'q-conversion-kind' })).body as Quote;
    const theirs = await app.services.fx.quote(child, { from: USD_100, to: 'ILS', memberPartyId: child }, 'q-another-payer', NOW);
    // A refusal spends the quote, so each mismatch gets its own.
    const fresh = async (name: string) => (await quoted(`q-mismatch-${name}`)).quoteId;
    const cases: Record<string, Record<string, unknown>> = {
      amount: { quoteId: await fresh('amount'), amount: { minor: '10001', currency: 'USD' } },
      member: { quoteId: await fresh('member'), memberPartyId: child },
      samePurse: { quoteId: await fresh('same-purse'), purseCurrency: 'USD' },
      from: { quoteId: await fresh('from'), amount: { minor: '10000', currency: 'ILS' }, purseCurrency: 'USD' },
      conversionQuote: { quoteId: conversion.quoteId },
      unknown: { quoteId: 'cq_unknown' },
      anotherPayer: { quoteId: theirs.quoteId, memberPartyId: child },
    };
    expect(conversion.quoteId).toBeDefined();
    for (const [name, body] of Object.entries(cases)) {
      expect((await load(body, `load-mismatch-${name}`)).body, name).toMatchObject({ code: 'QUOTE_EXPIRED' });
      expect(await byKey(`load-mismatch-${name}`), name).toBeUndefined();
    }
    // Only the payer's own quote is spent by a refusal.
    expect(await spentKey(theirs.quoteId)).toBeNull();
    expect((await load({ quoteId: 5 }, 'load-mismatch-type')).status).toBe(422);
  });

  it('a quote is charged once, also by two loads at once', async () => {
    const q = await quoted('q-charged-once');
    const keys = ['load-once-a', 'load-once-b'];
    const both = await Promise.all(keys.map((k) => load({ quoteId: q.quoteId }, k)));
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(both.find((r) => r.status === 409)!.body).toMatchObject({ code: 'QUOTE_EXPIRED', quoteSpent: true });
    expect((await Promise.all(keys.map(byKey))).filter(Boolean)).toHaveLength(1);
    expect((await load({ quoteId: q.quoteId }, 'load-once-c')).body).toMatchObject({ code: 'QUOTE_EXPIRED' });
  });

  it('a request without the new fields is served as before', async () => {
    const unfunded = (await call('POST', '/v1/fx/quotes', { from: { minor: '99999999', currency: 'USD' }, to: 'ILS' }, { 'idempotency-key': 'q-old-client' })).body;
    expect(unfunded).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect((await load({}, 'load-old-client')).body).toMatchObject({ state: 'settled', credited: { currency: 'ILS' } });
  });
});
