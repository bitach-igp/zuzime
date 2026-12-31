// Loads (T-0501, REQ-WAL-002; T-0502, REQ-WAL-003) end to end. TST-WAL-002: a $100 Apple Pay load posts
// partner_settlement → wallet on success; requires_action returns the client secret and stores it
// nowhere; the webhook settles or fails the transfer once; the workflow id is the Idempotency-Key, and
// so is the vendor pull's key. An ACH load is held in pending until the bank's hold date (TST-WAL-003's
// release job is tested in the worker). TST-WAL-006: a load names the purse it credits; into the other
// currency it converts at the club rate, priced once, and a missing or stale rate refuses it before the
// vendor is asked. Over the funding simulator and PGlite with a real passkey and step-up.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { FundingAccountError, FundingAccountSimulator, FundingError, FundingSimulator, fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type FundingCreditPort, type FundingPort, type Load as VendorLoad } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { FakeStripe, StripeFundingAdapter } from '@zuz/adapters';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import type { Database } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService, type Transfer } from '../transfers/service.ts';
import { applyVendorState, creditAttemptState, creditKey, HELD_RECHECK_MS, holdKey, loadState, LoadService, recordCreditBegan, recordCreditOutcome, releaseKey, runLoad, settleKey, type CreditOutcome, type LoadInput, type LoadView } from './loads.ts';
import { seedTransfer } from '../test-seed.ts';
import { CASE_AFTER_NOT_SUCCEEDED, creditMayHaveMoved, recordCreditFinal, recordCreditFlap, type CreditFinal } from './load-credit.ts';
import { honestCreditVendor } from './honest-credit-vendor.ts';
import { openCase } from '../ops/cases.ts';
import { OpsCases } from '../admin/cases.ts';
import { ownerFailedMarker } from './sub-account-markers.ts';
import { OWNER_FAILED_CASE, ownerCaseKey, ownerKind } from './sub-accounts.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-02T09:00:00Z'); // a Monday: an ACH hold of 3 business days ends Thursday
let member = '';
let access = '';
let stepUpToken = '';
let signingKey: Awaited<ReturnType<typeof generateSigningKey>>;

const USD_100 = { minor: '10000', currency: 'USD' };
const call = (method: string, url: string, body?: unknown, h: Record<string, string> = {}) => dispatch(app, { method, url, headers: { authorization: `Bearer ${access}`, ...h }, rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
const load = (body: Record<string, unknown>, key: string, h: Record<string, string> = {}) => call('POST', '/v1/loads', { memberPartyId: member, amount: USD_100, method: 'apple_pay', paymentMethodId: 'pm_ok', ...body }, { 'idempotency-key': key, 'x-step-up': stepUpToken, ...h });
const hook = (w: { headers: Record<string, string>; rawBody: string }) => dispatch(app, { method: 'POST', url: '/v1/hooks/funding', headers: w.headers, rawBody: w.rawBody, now: NOW });

const available = async (party = member) => (await app.services.accounts.purses(party)).find((p) => p.currency === 'USD')!.available.minor;
const journals = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [settleKey(key)])).rows[0]!.n;
const vendorLoadOf = (transferId: string) => app.services.loads.vendorLoadOf(transferId);

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  signingKey = await generateSigningKey();
  app = createApp({ db, registry: host.registry, market: 'US', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true }) });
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

describe('POST /loads (TST-WAL-002)', () => {
  it('the gate: the flag first, then the step-up, then the key', async () => {
    const off = createApp({ db, registry: host.registry, market: 'US', signingKey, identity: app.services.identity, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags() });
    const r = await dispatch(off, { method: 'POST', url: '/v1/loads', headers: { authorization: `Bearer ${access}` }, rawBody: '{}', now: NOW });
    expect(r.body).toMatchObject({ code: 'FEATURE_OFF' });
    expect((await load({}, 'load-gate-1', { 'x-step-up': '' })).body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect((await load({}, 'short')).status).toBe(422);
  });

  it('a $100 Apple Pay load settles at once: partner_settlement → wallet, one journal keyed by the workflow id, the vendor pull keyed by the Idempotency-Key', async () => {
    const key = 'load-apple-100';
    const before = await available();
    const r = await load({}, key);
    expect(r.status).toBe(201);
    const view = r.body as LoadView;
    expect(view).toEqual({ id: expect.any(String), state: 'settled', amount: USD_100 });
    expect(await available()).toBe(before + 10_000n);

    const t = (await app.services.transfers.byKey(key))!;
    expect(t).toMatchObject({ id: view.id, kind: 'load', state: 'settled', toPartyId: member, fromPartyId: member, amount: money(10_000n, 'USD') });
    expect((await app.services.transfers.history(t.id)).map((e) => e.to)).toEqual(['created', 'submitted', 'settled']);
    const j = (await db.query<{ kind: string; transfer_id: string; postings: number }>(`select j.kind, j.transfer_id, (select count(*)::int from ledger.posting p where p.journal_id = j.id) as postings from ledger.journal j where j.id = $1`, [t.journalId])).rows[0];
    expect(j).toEqual({ kind: 'load', transfer_id: t.id, postings: 2 });
    const sides = (await db.query<{ type: string; amount_minor: string }>(`select a.type, p.amount_minor::text from ledger.posting p join ledger.account a on a.id = p.account_id where p.journal_id = $1 order by a.type::text`, [t.journalId])).rows;
    expect(sides).toEqual([
      { type: 'partner_settlement', amount_minor: '10000' },
      { type: 'wallet', amount_minor: '-10000' },
    ]);

    // The vendor pull carried the key: the same input with the same key at the simulator is the same load.
    const vendorLoad = (await vendorLoadOf(t.id))!;
    const again = await host.simulators.funding.createLoad({ customerId: member, method: 'apple_pay', amount: money(10_000n, 'USD'), paymentMethodId: 'pm_ok' }, key);
    expect(again.loadId).toBe(vendorLoad);
  });

  it('a replay with the same key returns the same load and posts nothing; the key of another operation is refused', async () => {
    const before = await available();
    const first = (await load({}, 'load-apple-100')).body as LoadView;
    expect(first.state).toBe('settled');
    expect(await available()).toBe(before);
    expect(await journals('load-apple-100')).toBe(1);

    await app.services.transfers.create({ idempotencyKey: 'p2p-not-a-load', kind: 'p2p', fromPartyId: member, toPartyId: uuidv7(NOW), amount: money(100n, 'USD') }, NOW);
    expect((await load({}, 'p2p-not-a-load')).body).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('validates the body and refuses a stranger\'s purse; bank methods wait on their own cards', async () => {
    expect((await load({ amount: { minor: '-5', currency: 'USD' } }, 'load-bad-amount-1')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await load({ amount: { minor: '500', currency: 'EUR' } }, 'load-bad-amount-2')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await load({ method: 'wire' }, 'load-bad-method-1')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await load({ method: 'rtp' }, 'load-rtp-later')).body).toMatchObject({ code: 'FEATURE_OFF' });
    const s = app.services;
    const achOff = new LoadService({ db, port: host.simulators.funding, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: new StaticFlags(undefined, { 'wallet.enabled': true }), provider: 'simulator' });
    await expect(achOff.request(member, { memberPartyId: member, amount: USD_100, method: 'ach', paymentMethodId: 'pm_bank' }, 'load-ach-off-1', NOW)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    expect((await load({ memberPartyId: uuidv7(NOW) }, 'load-stranger-1')).body).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(await app.services.transfers.byKey('load-stranger-1')).toBeUndefined();
  });

  it('a funder loads the purse of a member they fund', async () => {
    const kid = uuidv7(NOW);
    await app.services.plans.ensurePlan('club', 'Zuz');
    await app.services.plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    const m = await app.services.memberships.create({ idempotencyKey: 'm-kid-load', memberPartyId: kid, funderPartyId: member, funderEmail: 'f@example.com', planCode: 'club' }, NOW);
    await app.services.memberships.setStatus(m.id, 'cancelled', NOW);
    expect((await load({ memberPartyId: kid, method: 'card' }, 'load-kid-cancelled')).body).toMatchObject({ code: 'FORBIDDEN' });
    await app.services.memberships.setStatus(m.id, 'active', NOW);
    const r = await load({ memberPartyId: kid, method: 'card' }, 'load-kid-1');
    expect(r.body).toMatchObject({ state: 'settled' });
    expect(await available(kid)).toBe(10_000n);
    expect((await app.services.transfers.byKey('load-kid-1'))!).toMatchObject({ fromPartyId: member, toPartyId: kid });
  });

  it('a funded member is loaded when their id is sent in capitals, and another member is still refused (T-2385)', async () => {
    const kid = uuidv7(NOW);
    await app.services.plans.ensurePlan('club', 'Zuz');
    const m = await app.services.memberships.create({ idempotencyKey: 'm-kid-capitals', memberPartyId: kid, funderPartyId: member, funderEmail: 'f@example.com', planCode: 'club' }, NOW);
    await app.services.memberships.setStatus(m.id, 'active', NOW);
    expect(kid.toUpperCase()).not.toBe(kid);
    const r = await load({ memberPartyId: kid.toUpperCase(), method: 'card' }, 'load-kid-capitals');
    expect(r.body).toMatchObject({ state: 'settled' });
    expect(await available(kid)).toBe(10_000n);
    expect((await app.services.transfers.byKey('load-kid-capitals'))!).toMatchObject({ fromPartyId: member, toPartyId: kid });
    expect((await load({ memberPartyId: uuidv7(NOW).toUpperCase() }, 'load-stranger-capitals')).body).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(await app.services.transfers.byKey('load-stranger-capitals')).toBeUndefined();
  });

  it('a decline fails the transfer with the vendor code and posts nothing', async () => {
    const before = await available();
    const r = await load({ paymentMethodId: 'pm_declined' }, 'load-declined-1');
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ state: 'failed', amount: USD_100 });
    const t = (await app.services.transfers.byKey('load-declined-1'))!;
    expect(t).toMatchObject({ state: 'failed', failureCode: 'DECLINED' });
    expect(t.journalId).toBeUndefined();
    expect(await available()).toBe(before);
    expect((await load({ paymentMethodId: 'pm_declined' }, 'load-declined-1')).body).toMatchObject({ state: 'failed' });
  });

  it('a vendor outage answers 503 and leaves the transfer submitted; the same key then completes it', async () => {
    const r = await load({ paymentMethodId: 'pm_outage' }, 'load-outage-1');
    expect(r.body).toMatchObject({ status: 503, code: 'PROVIDER_UNAVAILABLE' });
    const t = (await app.services.transfers.byKey('load-outage-1'))!;
    expect(t.state).toBe('submitted');
    expect(await vendorLoadOf(t.id)).toBeUndefined();
    const before = await available();
    expect((await load({}, 'load-outage-1')).body).toMatchObject({ id: t.id, state: 'settled' });
    expect(await available()).toBe(before + 10_000n);
    expect((await app.services.transfers.history(t.id)).map((e) => e.to)).toEqual(['created', 'submitted', 'settled']);
  });
});

describe('the webhook (/hooks/funding)', () => {
  it('a second notice of a settled load changes nothing; a forged one is refused; an unknown load is acknowledged', async () => {
    const t = (await app.services.transfers.byKey('load-apple-100'))!;
    const vendorLoad = (await vendorLoadOf(t.id))!;
    const before = await available();
    const ok = await hook(host.simulators.funding.webhookFor(vendorLoad, 'succeeded'));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ duplicate: false });
    expect(await journals('load-apple-100')).toBe(1);
    expect(await available()).toBe(before);
    expect((await app.services.transfers.history(t.id)).map((e) => e.to)).toEqual(['created', 'submitted', 'settled']);

    const forged = host.simulators.funding.webhookFor(vendorLoad, 'succeeded');
    expect((await hook({ ...forged, headers: { 'x-sim-signature': 'nope' } })).status).toBe(401);

    const unknown = await hook({ headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: 'evt-unknown-1', loadId: 'load_999999', status: 'succeeded', amount: USD_100 }) });
    expect(unknown.status).toBe(200);
    const stored = (await db.query<{ processed_at: string | null; error: string | null }>(`select processed_at, error from ops.inbound_event where provider = 'funding' and event_id = 'evt-unknown-1'`)).rows[0];
    expect(stored).toMatchObject({ error: null });
    expect(stored?.processed_at).not.toBeNull();
  });

  it('an ACH load is held in the pending purse until Thursday; the vendor confirming during the hold leaves it held (REQ-WAL-003)', async () => {
    const key = 'load-held-ach-1';
    const before = await available();
    const r = await load({ method: 'ach', paymentMethodId: 'pm_bank', amount: { minor: '5000', currency: 'USD' } }, key);
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ id: expect.any(String), state: 'on_hold', amount: { minor: '5000', currency: 'USD' }, holdUntil: '2026-11-05' });
    const t = (await app.services.transfers.byKey(key))!;
    expect(t).toMatchObject({ state: 'pending_hold', holdReleasesAt: '2026-11-05T09:00:00.000Z' });
    expect(loadState(t)).toBe('on_hold');
    const purse = (await app.services.accounts.purses(member)).find((p) => p.currency === 'USD')!;
    expect(purse.available.minor).toBe(before);
    expect(purse.holds.minor).toBe(5_000n);
    expect(await journals(key)).toBe(0);
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1 and kind = 'load_hold'`, [holdKey(key)])).rows[0]).toEqual({ n: 1 });

    const vendorLoad = (await vendorLoadOf(t.id))!;
    expect((await hook(host.simulators.funding.webhookFor(vendorLoad, 'succeeded'))).status).toBe(200);
    expect((await load({ method: 'ach', paymentMethodId: 'pm_bank', amount: { minor: '5000', currency: 'USD' } }, key)).body).toMatchObject({ id: t.id, state: 'on_hold', holdUntil: '2026-11-05' });
    expect(await available()).toBe(before);
    expect((await app.services.transfers.history(t.id)).map((e) => e.to)).toEqual(['created', 'submitted', 'pending_hold']);
  });

  it('an ACH return during the hold fails the load once and reverses the hold, so the money leaves the pending purse', async () => {
    const key = 'load-held-ach-2';
    const r = await load({ method: 'ach', paymentMethodId: 'pm_bank', amount: { minor: '7000', currency: 'USD' } }, key);
    expect(r.body).toMatchObject({ state: 'on_hold' });
    const t = (await app.services.transfers.byKey(key))!;
    const holdsBefore = (await app.services.accounts.purses(member)).find((p) => p.currency === 'USD')!.holds.minor;
    const before = await available();
    const vendorLoad = (await vendorLoadOf(t.id))!;
    expect((await hook(host.simulators.funding.webhookFor(vendorLoad, 'failed'))).status).toBe(200);
    expect((await hook(host.simulators.funding.webhookFor(vendorLoad, 'failed'))).status).toBe(200);
    expect(await app.services.transfers.get(t.id)).toMatchObject({ state: 'failed', failureCode: 'VENDOR_FAILED' });
    const purse = (await app.services.accounts.purses(member)).find((p) => p.currency === 'USD')!;
    expect(purse.holds.minor).toBe(holdsBefore - 7_000n);
    expect(purse.available.minor).toBe(before);
    expect(await journals(key)).toBe(0);
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where reverses_id = $1`, [t.journalId])).rows[0]).toEqual({ n: 1 });
    expect((await app.services.transfers.history(t.id)).filter((e) => e.to === 'failed')).toHaveLength(1);
  });
});

describe('requires_action (a scripted vendor)', () => {
  const secret = 'pi_secret_never_stored_7f3a';
  const loads = new Map<string, VendorLoad>();
  const port: FundingPort = {
    async createLoad(input, key) {
      const existing = loads.get(key);
      if (existing) return { ...existing };
      const l: VendorLoad = { loadId: `vl_${loads.size + 1}`, method: input.method, amount: input.amount, status: 'requires_action', clientSecret: secret };
      loads.set(key, l);
      return { ...l };
    },
    async getLoad(id) {
      const l = [...loads.values()].find((x) => x.loadId === id);
      if (!l) throw new FundingError('UNKNOWN_LOAD', id);
      return { ...l };
    },
    async refund() {
      throw new FundingError('VALIDATION_FAILED', 'not in this script');
    },
    async getRefund(id) {
      throw new FundingError('UNKNOWN_REFUND', id);
    },
    async parseWebhook(headers, rawBody) {
      if (headers['x-sig'] !== 'ok') throw new FundingError('BAD_SIGNATURE', 'nope');
      const b = JSON.parse(rawBody) as { eventId: string; loadId: string; status: VendorLoad['status'] };
      const l = [...loads.values()].find((x) => x.loadId === b.loadId);
      if (!l) throw new FundingError('UNKNOWN_LOAD', b.loadId);
      const { clientSecret: _s, ...rest } = l;
      return { eventId: b.eventId, load: { ...rest, status: b.status } };
    },
  };

  it('returns the client secret to the member only, then the webhook settles exactly once', async () => {
    const s = app.services;
    const svc = new LoadService({ db, port, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: s.flags, provider: 'scripted' });
    const key = 'load-sheet-1';
    const view = await svc.request(member, { memberPartyId: member, amount: USD_100, method: 'card', paymentMethodId: 'pm_sheet' }, key, NOW);
    expect(view).toEqual({ id: expect.any(String), state: 'requires_action', amount: USD_100, clientSecret: secret });
    const t = (await s.transfers.byKey(key))!;
    expect(t.state).toBe('submitted');
    const leaks = await db.query<{ n: number }>(
      `select (select count(*) from ops.transfer where note like $1)::int + (select count(*) from ops.transfer_event where reason like $1)::int + (select count(*) from ops.outbox where payload::text like $1)::int
            + (select count(*) from ops.external_ref where external_id like $1)::int + (select count(*) from ops.inbound_event where payload::text like $1)::int as n`,
      [`%${secret}%`],
    );
    expect(leaks.rows[0]).toEqual({ n: 0 });
    // Asked again while the sheet is open: the same load, the secret again, still nothing posted.
    expect(await svc.request(member, { memberPartyId: member, amount: USD_100, method: 'card', paymentMethodId: 'pm_sheet' }, key, NOW)).toMatchObject({ id: t.id, state: 'requires_action', clientSecret: secret });
    expect(await journals(key)).toBe(0);

    const before = await available();
    const verifier = svc.webhookVerifier();
    const notice = async (eventId: string, status: VendorLoad['status']) => {
      const raw = JSON.stringify({ eventId, loadId: 'vl_1', status });
      const v = await verifier.verify({ 'x-sig': 'ok' }, raw, NOW);
      expect(v.ok).toBe(true);
      expect(JSON.stringify(v.payload)).not.toContain(secret);
      return svc.applyWebhook({ provider: 'scripted', eventId, receivedAt: NOW.toISOString(), signatureOk: true, payload: v.payload }, NOW);
    };
    expect(await notice('evt-sheet-1', 'processing')).toMatchObject({ state: 'submitted' });
    expect(await notice('evt-sheet-2', 'succeeded')).toMatchObject({ id: t.id, state: 'settled' });
    expect(await notice('evt-sheet-3', 'succeeded')).toMatchObject({ state: 'settled' });
    expect(await available()).toBe(before + 10_000n);
    expect(await journals(key)).toBe(1);
    await expect(notice('evt-sheet-4', 'failed')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await verifier.verify({ 'x-sig': 'bad' }, JSON.stringify({ eventId: 'evt-forged' }), NOW))).toMatchObject({ ok: false, eventId: 'evt-forged', reason: 'bad signature' });
    expect(await svc.request(member, { memberPartyId: member, amount: USD_100, method: 'card' }, key, NOW)).toEqual({ id: t.id, state: 'settled', amount: USD_100 });
  });
});

describe('TST-WAL-006: loads into the chosen purse', () => {
  const MIN = 60_000;
  const purse = async (currency: 'USD' | 'ILS', party = member) => {
    const p = (await app.services.accounts.purses(party)).find((x) => x.currency === currency)!;
    return { available: p.available.minor, holds: p.holds.minor };
  };
  const postingsOf = async (key: string) =>
    (
      await db.query<{ type: string; currency: string; amount_minor: string }>(
        `select a.type::text as type, p.currency::text, p.amount_minor::text from ledger.posting p join ledger.account a on a.id = p.account_id join ledger.journal j on j.id = p.journal_id where j.idempotency_key = $1 order by p.amount_minor desc`,
        [key],
      )
    ).rows;
  const metadataOf = async (key: string) => (await db.query<{ metadata: Record<string, unknown> }>(`select metadata from ledger.journal where idempotency_key = $1`, [key])).rows[0]!.metadata;
  /** The simulator, counting the pulls: a refused load must never reach the vendor. */
  const counting = () => {
    const sim = host.simulators.funding;
    const port = {
      pulls: 0,
      createLoad(input: Parameters<FundingPort['createLoad']>[0], key: string) {
        port.pulls += 1;
        return sim.createLoad(input, key);
      },
      getLoad: (id: string) => sim.getLoad(id),
      refund: (input: Parameters<FundingPort['refund']>[0], key: string) => sim.refund(input, key),
      getRefund: (id: string) => sim.getRefund(id),
      parseWebhook: (headers: Record<string, string>, rawBody: string) => sim.parseWebhook(headers, rawBody),
    };
    const s = app.services;
    return { port, svc: new LoadService({ db, port, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: s.flags, provider: 'simulator', rates: s.rates, markups: s.fx }) };
  };

  it('the same purse changes nothing; an unknown purse is refused; with no rate published the load is refused before the vendor', async () => {
    const r = await load({ purseCurrency: 'USD' }, 'load-same-purse-1');
    expect(r.body).toEqual({ id: expect.any(String), state: 'settled', amount: USD_100 });
    expect(await postingsOf(settleKey('load-same-purse-1'))).toEqual([
      { type: 'partner_settlement', currency: 'USD', amount_minor: '10000' },
      { type: 'wallet', currency: 'USD', amount_minor: '-10000' },
    ]);
    expect((await load({ purseCurrency: 'EUR' }, 'load-purse-eur-1')).body).toMatchObject({ code: 'VALIDATION_FAILED' });

    const { port, svc } = counting();
    await expect(svc.request(member, { memberPartyId: member, amount: USD_100, method: 'apple_pay', paymentMethodId: 'pm_ok', purseCurrency: 'ILS' }, 'load-ils-no-rate', NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(port.pulls).toBe(0);
    expect(await app.services.transfers.byKey('load-ils-no-rate')).toBeUndefined();
    expect((await load({ purseCurrency: 'ILS' }, 'load-ils-no-rate-2')).body).toMatchObject({ status: 503, code: 'PROVIDER_UNAVAILABLE' });
  });

  it('$100 into the shekel purse at 3.70 credits ₪367.22 after the 75 bps plan markup, in one journal through fx_position and fee income, and a replay keeps its price', async () => {
    const v1 = (await app.services.rates.publishFromPort('USD/ILS', 3_700_000n, NOW))!;
    const usdBefore = await purse('USD');
    const ilsBefore = await purse('ILS');
    const r = await load({ purseCurrency: 'ILS' }, 'load-into-ils-1');
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ id: expect.any(String), state: 'settled', amount: USD_100, credited: { minor: '36722', currency: 'ILS' }, rateVersion: v1.version });
    expect((await purse('ILS')).available).toBe(ilsBefore.available + 36_722n);
    expect(await purse('USD')).toEqual(usdBefore);

    expect(await postingsOf(settleKey('load-into-ils-1'))).toEqual([
      { type: 'fx_position', currency: 'ILS', amount_minor: '37000' },
      { type: 'partner_settlement', currency: 'USD', amount_minor: '10000' },
      { type: 'fee_income', currency: 'ILS', amount_minor: '-278' },
      { type: 'fx_position', currency: 'USD', amount_minor: '-10000' },
      { type: 'wallet', currency: 'ILS', amount_minor: '-36722' },
    ]);
    expect(await metadataOf(settleKey('load-into-ils-1'))).toMatchObject({ fx_rate_version: v1.version, fx_rate_id: v1.id, rate: '3.700000', fx_markup_bps: 75, loaded: USD_100, credited: { minor: '36722', currency: 'ILS' }, markup: { minor: '278', currency: 'ILS' } });
    const t = (await app.services.transfers.byKey('load-into-ils-1'))!;
    expect(t.conversion).toMatchObject({ received: money(36_722n, 'ILS'), rateVersion: v1.version, markupBps: 75n });

    // A new rate does not re-price a replay; the next load takes it.
    const v2 = (await app.services.rates.publishFromPort('USD/ILS', 3_800_000n, NOW))!;
    expect(v2.version).toBeGreaterThan(v1.version);
    expect((await load({ purseCurrency: 'ILS' }, 'load-into-ils-1')).body).toMatchObject({ credited: { minor: '36722', currency: 'ILS' }, rateVersion: v1.version });
    expect(await journals('load-into-ils-1')).toBe(1);
    expect((await purse('ILS')).available).toBe(ilsBefore.available + 36_722n);

    // ₪370.00 into the dollar purse: the inverse rate, rounded half up, gives $97.37 gross; less 75 bps ($0.73).
    const back = await load({ amount: { minor: '37000', currency: 'ILS' }, purseCurrency: 'USD' }, 'load-into-usd-1');
    expect(back.body).toMatchObject({ state: 'settled', amount: { minor: '37000', currency: 'ILS' }, credited: { minor: '9664', currency: 'USD' }, rateVersion: v2.version });
  });

  it('an ACH hold credits the pending shekel purse, and the release moves the credited amount within it', async () => {
    const key = 'load-ach-ils-1';
    const before = await purse('ILS');
    const r = await load({ method: 'ach', paymentMethodId: 'pm_bank', purseCurrency: 'ILS' }, key);
    expect(r.body).toMatchObject({ state: 'on_hold', holdUntil: '2026-11-05', amount: USD_100, credited: { minor: '37715', currency: 'ILS' } });
    expect(await purse('ILS')).toEqual({ available: before.available, holds: before.holds + 37_715n });
    expect(await postingsOf(holdKey(key))).toEqual([
      { type: 'fx_position', currency: 'ILS', amount_minor: '38000' },
      { type: 'partner_settlement', currency: 'USD', amount_minor: '10000' },
      { type: 'fee_income', currency: 'ILS', amount_minor: '-285' },
      { type: 'fx_position', currency: 'USD', amount_minor: '-10000' },
      { type: 'pending', currency: 'ILS', amount_minor: '-37715' },
    ]);

    const thursday = new Date('2026-11-05T09:00:00Z');
    const released = await app.services.loads.release((await app.services.transfers.byKey(key))!, thursday);
    expect(released.state).toBe('settled');
    expect(await purse('ILS')).toEqual({ available: before.available + 37_715n, holds: before.holds });
    expect(await postingsOf(releaseKey(key))).toEqual([
      { type: 'pending', currency: 'ILS', amount_minor: '37715' },
      { type: 'wallet', currency: 'ILS', amount_minor: '-37715' },
    ]);
  });

  it('the purse owner\'s plan sets the markup: a 25 bps plan keeps more of the load', async () => {
    const kid = uuidv7(NOW);
    await app.services.plans.ensurePlan('lean', 'Zuz Lean');
    await app.services.plans.createVersion({ planCode: 'lean', price: money(9_900n, 'USD'), termMonths: 12, entitlements: {}, fxMarkupBps: 25n, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    const m = await app.services.memberships.create({ idempotencyKey: 'm-kid-lean', memberPartyId: kid, funderPartyId: member, funderEmail: 'f@example.com', planCode: 'lean' }, NOW);
    await app.services.memberships.setStatus(m.id, 'active', NOW);
    // $100 at 3.80 is ₪380.00 gross; 25 bps is ₪0.95.
    const r = await load({ memberPartyId: kid, purseCurrency: 'ILS' }, 'load-kid-lean-1');
    expect(r.body).toMatchObject({ state: 'settled', credited: { minor: '37905', currency: 'ILS' } });
    expect(await metadataOf(settleKey('load-kid-lean-1'))).toMatchObject({ fx_markup_bps: 25, markup: { minor: '95', currency: 'ILS' } });
  });

  it('a stale rate refuses a converted load before the vendor, while a same-currency load still goes', async () => {
    const later = new Date(NOW.getTime() + 20 * MIN); // the port rate is good for 15 minutes
    const { port, svc } = counting();
    const body = { memberPartyId: member, amount: USD_100, method: 'apple_pay', paymentMethodId: 'pm_ok' };
    await expect(svc.request(member, { ...body, purseCurrency: 'ILS' }, 'load-ils-stale-1', later)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(port.pulls).toBe(0);
    expect(await app.services.transfers.byKey('load-ils-stale-1')).toBeUndefined();
    expect(await svc.request(member, { ...body, purseCurrency: 'USD' }, 'load-usd-stale-1', later)).toMatchObject({ state: 'settled', amount: USD_100 });
    expect(port.pulls).toBe(1);
  });

  it('an auto-reload rule tops up the purse of its own currency', async () => {
    const party = uuidv7(NOW);
    const ils = (await app.services.accounts.purses(party)).find((p) => p.currency === 'ILS')!;
    const ils50 = { minor: '5000', currency: 'ILS' };
    await app.services.autoReload.set(party, ils.id, { threshold: ils50, target: { minor: '20000', currency: 'ILS' }, method: 'card', paymentMethodId: 'pm_ok' }, NOW);
    const out = await app.services.autoReload.attempt((await app.services.autoReload.byAccount(ils.id))!, NOW);
    expect(out.outcome).toBe('loaded');
    expect(out.run!.transfer).toMatchObject({ state: 'settled', amount: money(20_000n, 'ILS') });
    expect(out.run!.transfer.conversion).toBeUndefined();
    expect(await purse('ILS', party)).toEqual({ available: 20_000n, holds: 0n });
    expect(await purse('USD', party)).toEqual({ available: 0n, holds: 0n });
  });

  it('the stale-load sweep also picks up a load held for the bank\'s hold days, so a return during the hold is found (F05)', async () => {
    const old = new Date(NOW.getTime() - 3_600_000);
    const [held, settled] = [uuidv7(), uuidv7()];
    await seedTransfer(db, { id: held, kind: 'load', state: 'pending_hold', market: 'US', at: old });
    await seedTransfer(db, { id: settled, kind: 'load', state: 'settled', market: 'US', at: old });
    const stale = (await app.services.loads.stale(NOW, 60_000, 1000)).map((t) => t.id);
    expect(stale).toContain(held);
    expect(stale).not.toContain(settled);
  });

  describe('a held load is asked about once per interval (T-0558, TST-WAL-003)', () => {
    const achLoad = (key: string) => load({ method: 'ach', paymentMethodId: 'pm_bank', amount: { minor: '1500', currency: 'USD' } }, key);
    const staleIds = async (at: Date) => (await app.services.loads.stale(at, 60_000, 1000)).map((t) => t.id);
    const HOUR = 3_600_000;

    it('a never-asked hold is swept; once asked it waits out HELD_RECHECK_MS, and a due hold is swept every cycle', async () => {
      expect((await achLoad('load-asked-1')).status).toBe(201);
      const t = (await app.services.transfers.byKey('load-asked-1'))!;
      expect(t).toMatchObject({ state: 'pending_hold', holdReleasesAt: '2026-11-05T09:00:00.000Z' });
      const t0 = new Date(NOW.getTime() + HOUR);
      expect(await staleIds(t0)).toContain(t.id); // no marker: asked on its first sweep
      await app.services.loads.recordAsked(t.id, t0);
      expect(await staleIds(new Date(t0.getTime() + HOUR))).not.toContain(t.id);
      expect(await staleIds(new Date(t0.getTime() + HELD_RECHECK_MS - 1))).not.toContain(t.id);
      expect(await staleIds(new Date(t0.getTime() + HELD_RECHECK_MS))).toContain(t.id); // asked again after the interval
      // A fresh marker never hides a due hold: asked every cycle until it releases.
      const due = new Date('2026-11-05T09:01:00Z');
      await app.services.loads.recordAsked(t.id, new Date(due.getTime() - 60_000));
      expect(await staleIds(due)).toContain(t.id);
      // The marker is one row per load, upserted.
      await app.services.loads.recordAsked(t.id, due);
      expect((await db.query(`select 1 from ops.load_check where transfer_id = $1`, [t.id])).rows).toHaveLength(1);
    });

    it('the marker is about held loads only: a submitted load with a marker is still swept', async () => {
      const id = uuidv7();
      await seedTransfer(db, { id, kind: 'load', state: 'submitted', market: 'US', at: new Date(NOW.getTime() - HOUR) });
      await app.services.loads.recordAsked(id, NOW);
      expect(await staleIds(NOW)).toContain(id);
    });

    it('the marker never moves backwards, and release() itself writes it for an ordinary read (N1, N2)', async () => {
      expect((await achLoad('load-asked-release-1')).status).toBe(201);
      const t = (await app.services.transfers.byKey('load-asked-release-1'))!;
      const at = new Date(NOW.getTime() + HOUR);
      expect((await app.services.loads.release(t, at)).state).toBe('settled');
      const marker = async () => (await db.query<{ last_asked_at: Date }>(`select last_asked_at from ops.load_check where transfer_id = $1`, [t.id])).rows[0]!.last_asked_at.getTime();
      expect(await marker()).toBe(at.getTime());
      await app.services.loads.recordAsked(t.id, new Date(at.getTime() - HOUR)); // an older clock reading
      expect(await marker()).toBe(at.getTime());
      await app.services.loads.recordAsked(t.id, new Date(at.getTime() + HOUR));
      expect(await marker()).toBe(at.getTime() + HOUR);
    });

    it('an UNKNOWN_LOAD hold records its marker, opens one case, and is not swept again inside the interval', async () => {
      expect((await achLoad('load-asked-unknown-1')).status).toBe(201);
      const t = (await app.services.transfers.byKey('load-asked-unknown-1'))!;
      const ask = vi.spyOn(host.simulators.funding, 'getLoad').mockRejectedValue(new FundingError('UNKNOWN_LOAD', 'no such load'));
      const at = new Date(NOW.getTime() + HOUR);
      expect((await app.services.loads.release(t, at)).state).toBe('pending_hold');
      ask.mockRestore();
      expect((await db.query<{ last_asked_at: Date }>(`select last_asked_at from ops.load_check where transfer_id = $1`, [t.id])).rows[0]!.last_asked_at.getTime()).toBe(at.getTime());
      expect((await db.query(`select 1 from ops.case where kind = 'load_unknown' and dedupe_key = $1`, [`load-unknown:${t.id}`])).rows).toHaveLength(1);
      expect(await staleIds(new Date(at.getTime() + HOUR))).not.toContain(t.id);
    });
  });

  describe('a fail racing a hold, and a load the vendor does not know (T-0547)', () => {
    const holds = async () => (await app.services.accounts.purses(member)).find((p) => p.currency === 'USD')!.holds.minor;
    const reversals = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [`${holdKey(key)}:reversal`])).rows[0]!.n;
    const achLoad = (key: string) => load({ method: 'ach', paymentMethodId: 'pm_bank', amount: { minor: '3000', currency: 'USD' } }, key);

    it('a fail between the hold journal and the row moving to held reverses the journal; after a fail before the journal posts, no hold is posted (T-1996)', async () => {
      // (b) The fail runs after the hold journal is posted and before the row says held: it sees `submitted` and must still reverse it.
      const before = await holds();
      const realApply = app.services.transfers.apply.bind(app.services.transfers);
      const spy = vi.spyOn(app.services.transfers, 'apply').mockImplementation(async (id, event, now, extra) => {
        if (event === 'hold') await app.services.loads.fail((await app.services.transfers.get(id))!, 'RETURNED', NOW);
        return realApply(id, event, now, extra);
      });
      await achLoad('load-race-b-1');
      spy.mockRestore();
      expect((await app.services.transfers.byKey('load-race-b-1'))!.state).toBe('failed');
      expect(await holds()).toBe(before);
      expect(await reversals('load-race-b-1')).toBe(1);
      // (a) The fail runs before the journal exists: nothing to reverse then, and the hold's guard finds the row failed, so it posts nothing.
      const realPost = app.services.ledger.post.bind(app.services.ledger);
      const post = vi.spyOn(app.services.ledger, 'post').mockImplementation(async (input, guard) => {
        if (input.idempotencyKey === holdKey('load-race-a-1')) await app.services.loads.fail((await app.services.transfers.byKey('load-race-a-1'))!, 'RETURNED', NOW);
        return realPost(input, guard);
      });
      await achLoad('load-race-a-1');
      post.mockRestore();
      expect((await app.services.transfers.byKey('load-race-a-1'))!.state).toBe('failed');
      expect(await holds()).toBe(before);
      expect(await reversals('load-race-a-1')).toBe(0);
      expect((await db.query('select 1 from ledger.journal where idempotency_key = $1', [holdKey('load-race-a-1')])).rows).toEqual([]);
    });

    it('a held load the vendor does not know opens one case and is not asked again', async () => {
      expect((await achLoad('load-unknown-1')).status).toBe(201);
      const t = (await app.services.transfers.byKey('load-unknown-1'))!;
      const beforeAvailable = await available();
      const ask = vi.spyOn(host.simulators.funding, 'getLoad').mockRejectedValue(new FundingError('UNKNOWN_LOAD', 'no such load'));
      expect((await app.services.loads.release(t, NOW)).state).toBe('pending_hold');
      expect((await app.services.loads.release(t, NOW)).state).toBe('pending_hold');
      expect(ask).toHaveBeenCalledTimes(1);
      ask.mockRestore();
      expect((await db.query(`select 1 from ops.case where kind = 'load_unknown' and dedupe_key = $1`, [`load-unknown:${t.id}`])).rows).toHaveLength(1);
      expect(await app.services.loads.unknownLoadOpen(t.id)).toBe(true);
      // Nothing was credited while the case was open; once people resolve it the vendor is asked again and the load goes on.
      expect(await available()).toBe(beforeAvailable);
      await db.query(`update ops.case set status = 'resolved' where dedupe_key = $1`, [`load-unknown:${t.id}`]);
      expect(await app.services.loads.unknownLoadOpen(t.id)).toBe(false);
      expect((await app.services.loads.release(t, NOW)).state).toBe('settled');
      expect(await available()).toBe(beforeAvailable + 3_000n);
    });

    it('a case people resolved while the vendor still does not know the load is reopened, with what was decided kept, and the vendor is not asked again until they act (T-0680)', async () => {
      expect((await achLoad('load-unknown-2')).status).toBe(201);
      const t = (await app.services.transfers.byKey('load-unknown-2'))!;
      const key = `load-unknown:${t.id}`;
      const ask = vi.spyOn(host.simulators.funding, 'getLoad').mockRejectedValue(new FundingError('UNKNOWN_LOAD', 'no such load'));
      await app.services.loads.release(t, NOW);
      await db.query(`update ops.case set status = 'dismissed', resolution = 'looked, will check with the bank', decided_by = 'staff-1', assigned_to = 'staff-1' where dedupe_key = $1`, [key]);
      expect(await app.services.loads.unknownLoadOpen(t.id)).toBe(false);
      // The vendor is asked again, still does not know the load: the same case reopens (never a silent stall).
      expect((await app.services.loads.release(t, NOW)).state).toBe('pending_hold');
      const reopened = (await db.query<{ status: string; resolution: string | null; payload: { reopened?: { was: string; resolution: string | null } } }>(`select status, resolution, payload from ops.case where dedupe_key = $1`, [key])).rows;
      expect(reopened).toHaveLength(1);
      expect(reopened[0]).toMatchObject({ status: 'open', resolution: null });
      // Nothing of the earlier decision or assignment lingers on the reopened case.
      expect((await db.query(`select 1 from ops.case where dedupe_key = $1 and decided_by is null and assigned_to is null and disposition is null`, [key])).rows).toHaveLength(1);
      expect(reopened[0]!.payload.reopened).toMatchObject({ was: 'dismissed', resolution: 'looked, will check with the bank' });
      expect(await app.services.loads.unknownLoadOpen(t.id)).toBe(true);
      // Open again: not asked, not reopened twice.
      const asks = ask.mock.calls.length;
      await app.services.loads.release(t, NOW);
      expect(ask.mock.calls.length).toBe(asks);
      ask.mockRestore();
    });
  });

  it('held and submitted loads take turns: the one never asked is first, whichever state it is in (T-0539, T-1461)', async () => {
    const asked = (id: string, at: Date) => app.services.loads.recordAsked(id, at);
    const pos = async () => (await app.services.loads.stale(NOW, 60_000, 1000)).map((t) => t.id);
    const [held, submitted, heldOld, submittedNew] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
    // A held load never asked, older than a `submitted` load asked a minute ago: the held one is first.
    await seedTransfer(db, { id: held, kind: 'load', state: 'pending_hold', market: 'US', at: new Date(NOW.getTime() - 9_000_000) });
    await seedTransfer(db, { id: submitted, kind: 'load', state: 'submitted', market: 'US', at: new Date(NOW.getTime() - 7_200_000) });
    await asked(submitted, new Date(NOW.getTime() - 60_000));
    const first = await pos();
    expect(first).toContain(held);
    expect(first.indexOf(held)).toBeLessThan(first.indexOf(submitted));
    // A `submitted` load never asked is ahead of a held load asked HELD_RECHECK_MS ago (which is due for another read).
    await seedTransfer(db, { id: heldOld, kind: 'load', state: 'pending_hold', market: 'US', at: new Date(NOW.getTime() - 9_000_000) });
    await seedTransfer(db, { id: submittedNew, kind: 'load', state: 'submitted', market: 'US', at: new Date(NOW.getTime() - 3_600_000) });
    await asked(heldOld, new Date(NOW.getTime() - HELD_RECHECK_MS));
    const second = await pos();
    expect(second).toContain(heldOld);
    expect(second).toContain(submittedNew);
    expect(second.indexOf(submittedNew)).toBeLessThan(second.indexOf(heldOld));
  });

  it('a release that dies after the row moved to pending is finished by the vendor\'s confirmation, a retry or the sweep, and never credits twice (T-0543, F09)', async () => {
    const crashAtSettle = async (run: () => Promise<unknown>) => {
      const transfers = app.services.transfers;
      const real = transfers.apply.bind(transfers);
      let boom = true;
      transfers.apply = async (id, event, at, extra) => {
        if (event === 'settle' && boom) {
          boom = false;
          throw new Error('db down');
        }
        return real(id, event, at, extra);
      };
      try {
        await expect(run()).rejects.toThrow('db down');
      } finally {
        transfers.apply = real;
      }
    };
    const stuck = async (key: string) => {
      const r = await load({ method: 'ach', paymentMethodId: 'pm_bank', amount: { minor: '5000', currency: 'USD' } }, key);
      const t = (await app.services.transfers.byKey(key))!;
      expect(r.body).toMatchObject({ state: 'on_hold' });
      await crashAtSettle(() => app.services.loads.release(t, new Date('2026-11-05T09:00:00Z')));
      const pending = (await app.services.transfers.get(t.id))!;
      expect(pending.state).toBe('pending');
      return pending;
    };
    const count = async (k: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [k])).rows[0]!.n;

    // (a) the vendor says it succeeded (webhook) while the row is pending: it settles the release, it does not post a second credit.
    const before = await available();
    const a = await stuck('load-pending-hook-1');
    expect(await available()).toBe(before + 5_000n); // the release journal already credited the wallet
    expect((await hook(host.simulators.funding.webhookFor((await vendorLoadOf(a.id))!, 'succeeded'))).status).toBe(200);
    expect((await app.services.transfers.get(a.id))!.state).toBe('settled');
    expect(await available()).toBe(before + 5_000n);
    expect(await count(settleKey('load-pending-hook-1'))).toBe(0);

    // (b) the member's retry with the same key.
    const b = await stuck('load-pending-retry-1');
    const again = await load({ method: 'ach', paymentMethodId: 'pm_bank', amount: { minor: '5000', currency: 'USD' } }, 'load-pending-retry-1');
    expect(again.body).toMatchObject({ id: b.id, state: 'settled' });
    expect(await available()).toBe(before + 10_000n);
    expect(await count(settleKey('load-pending-retry-1'))).toBe(0);
    expect(await count(releaseKey('load-pending-retry-1'))).toBe(1);

    // (c) the sweep picks a stuck pending load up, and asking the vendor finishes it the same way.
    const c = await stuck('load-pending-sweep-1');
    const sweepAt = new Date('2026-11-05T10:00:00Z');
    expect((await app.services.loads.stale(sweepAt, 60_000, 1000)).map((t) => t.id)).toContain(c.id);
    const { applyVendorState } = await import('./loads.ts');
    const vendor = await host.simulators.funding.getLoad((await vendorLoadOf(c.id))!);
    expect((await applyVendorState(app.services.loads, c, vendor, c.idempotencyKey, sweepAt)).transfer.state).toBe('settled');
    expect(await available()).toBe(before + 15_000n);
    expect(await count(settleKey('load-pending-sweep-1'))).toBe(0);
  });

  it('a pending load takes its turn: first while never asked, behind the held loads once it is asked (T-0543, T-1461)', async () => {
    const [held1, held2, held3, pending] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
    const ancient = new Date(NOW.getTime() - 30 * 86_400_000);
    for (const id of [held1, held2, held3]) {
      await seedTransfer(db, { id, kind: 'load', state: 'pending_hold', market: 'US', at: ancient });
      await app.services.loads.recordAsked(id, new Date(NOW.getTime() - HELD_RECHECK_MS)); // due for another read, asked long ago
    }
    await seedTransfer(db, { id: pending, kind: 'load', state: 'pending', market: 'US', at: new Date(NOW.getTime() - 86_400_000) });
    const ids = async () => (await app.services.loads.stale(NOW, 60_000, 1000)).map((t) => t.id);
    const before = await ids();
    for (const id of [held1, held2, held3]) {
      expect(before).toContain(id);
      expect(before).toContain(pending);
      expect(before.indexOf(pending)).toBeLessThan(before.indexOf(id));
    }
    // Asked now, a pending load goes behind the held ones: it has lost its priority, and its money is already in the wallet.
    await app.services.loads.recordAsked(pending, NOW);
    const after = await ids();
    for (const id of [held1, held2, held3]) expect(after.indexOf(id)).toBeLessThan(after.indexOf(pending));
  });

  it('the stale-load sweep sees only this market\'s loads, so it asks only this market\'s provider (T-0028)', async () => {
    const old = new Date(NOW.getTime() - 3_600_000);
    const [us, il] = [uuidv7(), uuidv7()];
    await seedTransfer(db, { id: us, kind: 'load', state: 'submitted', market: 'US', at: old });
    await seedTransfer(db, { id: il, kind: 'load', state: 'submitted', market: 'IL', at: old });
    const stale = (await app.services.loads.stale(NOW, 60_000, 1000)).map((t) => t.id);
    expect(stale).toContain(us);
    expect(stale).not.toContain(il);
  });

});

describe('a returned ACH debit through the real Stripe adapter (T-0539, F05)', () => {
  const HOLD_END = new Date('2026-11-05T09:00:00Z'); // Monday + 3 business days
  const clock = fixedClock(NOW.toISOString()) as AdvanceableClock;
  // One fake for the file's tests: its ids advance like Stripe's, so two loads never share a vendor id.
  let shared: { fake: FakeStripe; svc: LoadService } | undefined;
  const stripe = () => {
    if (shared) return shared;
    const fake = new FakeStripe({ secretKey: 'sk_test_fake_key', webhookSecret: 'whsec_fake_signing_secret', clock });
    const port = new StripeFundingAdapter({ secretKey: 'sk_test_fake_key', webhookSecret: 'whsec_fake_signing_secret', fetch: fake.fetch, clock });
    const s = app.services;
    shared = { fake, svc: new LoadService({ db, port, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: s.flags, provider: 'stripe' }) };
    return shared;
  };
  const heldLoad = async (svc: LoadService, party: string, key: string) => {
    const run = await runLoad(svc, { payerPartyId: party, memberPartyId: party, method: 'ach', amount: money(8_000n, 'USD'), paymentMethodId: 'pm_us_bank_ok' }, key, NOW);
    return { run, loadId: (await svc.vendorLoadOf(run.transfer.id))! };
  };
  const journals = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [key])).rows[0]!.n;
  const newParty = async () => {
    const party = uuidv7(NOW);
    await app.services.accounts.provisionMember(party);
    return party;
  };

  it('the payment_failed webhook fails the held load and reverses the hold once; a repeat changes nothing', async () => {
    const { fake, svc } = stripe();
    const party = await newParty();
    const key = `stripe-ach-hook-${party}`;
    const { run, loadId } = await heldLoad(svc, party, key);
    expect(run.transfer).toMatchObject({ state: 'pending_hold' });
    const hook = fake.settlePaymentIntent(loadId, 'returned');
    const v = await svc.webhookVerifier().verify(hook.headers, hook.rawBody, NOW);
    expect(v.ok).toBe(true);
    const event = { provider: 'funding', eventId: v.eventId, receivedAt: NOW.toISOString(), signatureOk: true, payload: v.payload };
    expect(await svc.applyWebhook(event, NOW)).toMatchObject({ state: 'failed', failureCode: 'insufficient_funds' });
    expect(await svc.applyWebhook(event, NOW)).toMatchObject({ state: 'failed' });
    expect(await journals(`${holdKey(key)}:reversal`)).toBe(1);
    expect(await available(party)).toBe(0n);
  });

  // T-0781 security guard: the live Stripe funding receiver (app.ts binds `loads.webhookVerifier()`, which calls the adapter's
  // verifyStripeSignature with a 5-minute tolerance) refuses a forged, a missing and a replayed (stale) signature.
  it('the Stripe funding receiver refuses a forged, a missing and a stale signature, and accepts one at the edge of the window', async () => {
    const { fake, svc } = stripe();
    const party = await newParty();
    const { loadId } = await heldLoad(svc, party, `stripe-ach-sig-${party}`);
    const hook = fake.settlePaymentIntent(loadId, 'returned');
    const verify = (headers: Record<string, string>, body = hook.rawBody) => svc.webhookVerifier().verify(headers, body, NOW);
    expect((await verify(hook.headers)).ok).toBe(true);
    const t = Math.floor(NOW.getTime() / 1000);
    expect(await verify({ 'stripe-signature': `t=${t},v1=${'0'.repeat(64)}` })).toMatchObject({ ok: false, reason: 'bad signature' });
    expect(await verify(new FakeStripe({ secretKey: 'sk_test_fake_key', webhookSecret: 'whsec_some_other_secret', clock }).sign(hook.rawBody))).toMatchObject({ ok: false });
    expect(await verify({})).toMatchObject({ ok: false, reason: 'bad signature' });
    // A captured, correctly signed delivery replayed after the window is refused; at the edge it still verifies.
    expect(await verify(fake.sign(hook.rawBody, 301))).toMatchObject({ ok: false, reason: 'bad signature' });
    expect((await verify(fake.sign(hook.rawBody, 300))).ok).toBe(true);
    // A body altered after signing is refused.
    expect((await verify(hook.headers, hook.rawBody + ' ')).ok).toBe(false);
  });

  it('with the webhook lost, the release on the hold date asks Stripe, fails the load and credits nothing', async () => {
    const { fake, svc } = stripe();
    const party = await newParty();
    const key = `stripe-ach-lost-${party}`;
    const { run, loadId } = await heldLoad(svc, party, key);
    fake.settlePaymentIntent(loadId, 'returned'); // the bank returned it; nobody told us
    const after = await svc.release((await app.services.transfers.get(run.transfer.id))!, HOLD_END);
    expect(after).toMatchObject({ state: 'failed', failureCode: 'insufficient_funds' });
    expect(await journals(releaseKey(key))).toBe(0);
    expect(await journals(`${holdKey(key)}:reversal`)).toBe(1);
    expect(await available(party)).toBe(0n);
    await expect(svc.release(after, HOLD_END)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });
});


describe('applyVendorLoad: re-read the load, then move its transfer (T-0703)', () => {
  const svcOver = (getLoad: FundingPort['getLoad']) => {
    const s = app.services;
    return new LoadService({ db, port: { getLoad } as unknown as FundingPort, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: s.flags, provider: 'scripted' });
  };
  const vendor = (over: Partial<VendorLoad> & { metadata?: unknown }): VendorLoad => ({ loadId: 'v:1', method: 'hosted', status: 'processing', amount: money(10_000n, 'USD'), ...over }) as VendorLoad;
  const newTransfer = async (key: string, vendorId: string) => {
    const party = uuidv7(NOW);
    await app.services.accounts.provisionMember(party);
    const svc = svcOver(async () => vendor({}));
    const t = await svc.submit(await svc.begin({ payerPartyId: party, memberPartyId: party, method: 'hosted', amount: money(10_000n, 'USD') }, key, NOW), NOW);
    await svc.link(t, vendor({ loadId: vendorId }));
    return t;
  };

  it('a load the vendor does not know, or no transfer owns, is ignored', async () => {
    const unknown = svcOver(async () => Promise.reject(new FundingError('UNKNOWN_LOAD', 'Unknown load')));
    expect(await unknown.applyVendorLoad('v:none', NOW)).toBeUndefined();
    const unowned = svcOver(async () => vendor({ loadId: 'v:nobody', status: 'succeeded' }));
    expect(await unowned.applyVendorLoad('v:nobody', NOW)).toBeUndefined();
    await expect(svcOver(async () => Promise.reject(new FundingError('PROVIDER_UNAVAILABLE', 'down'))).applyVendorLoad('v:x', NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('a load asked for by one of its payments is found through the id the transfer is linked under, and is settled once, whatever the repeat', async () => {
    const t = await newTransfer('avl-alias-0001', 'v:intent-1');
    const svc = svcOver(async () => vendor({ loadId: 'v:payment-1', status: 'succeeded', metadata: { intentLoadId: 'v:intent-1' } }));
    expect(await svc.applyVendorLoad('v:payment-1', NOW)).toMatchObject({ id: t.id, state: 'settled' });
    expect(await svc.applyVendorLoad('v:payment-1', NOW)).toMatchObject({ id: t.id, state: 'settled' });
    expect(await journals('avl-alias-0001')).toBe(1);
    // The journal names the id the transfer is linked under, not the payment's.
    const meta = (await db.query<{ metadata: { loadId: string } }>(`select metadata from ledger.journal where idempotency_key = $1`, [settleKey('avl-alias-0001')])).rows[0]!.metadata;
    expect(meta.loadId).toBe('v:intent-1');
  });

  describe('a return after release opens a case and moves nothing (T-0742, TST-WAL-003)', () => {
    const returnedCases = async (transferId: string) => (await db.query<{ kind: string; severity: string; status: string; payload: Record<string, unknown> }>(`select kind, severity, status, payload from ops.case where dedupe_key = $1`, [`load-returned:${transferId}`])).rows;
    const journalCount = async (transferId: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where transfer_id = $1`, [transferId])).rows[0]!.n;
    const settledLoad = async (key: string, vendorId: string) => {
      const t = await newTransfer(key, vendorId);
      await svcOver(async () => vendor({ loadId: vendorId, status: 'succeeded' })).applyVendorLoad(vendorId, NOW);
      return { t, party: t.toPartyId };
    };

    it('a settled load the vendor now reads RETURNED opens ONE high case with ids, amount and code; no journal, no state change, the balance stays; a repeat opens no second', async () => {
      const { t, party } = await settledLoad('avl-late-0001', 'v:intent-2');
      const balance = await available(party);
      const journalsBefore = await journalCount(t.id);
      expect(balance).toBe(10_000n);
      const late = svcOver(async () => vendor({ loadId: 'v:intent-2', status: 'failed', failureCode: 'RETURNED' }));
      expect(await late.applyVendorLoad('v:intent-2', NOW)).toMatchObject({ id: t.id, state: 'settled' });
      expect(await late.applyVendorLoad('v:intent-2', NOW)).toMatchObject({ id: t.id, state: 'settled' });
      expect(await returnedCases(t.id)).toEqual([{ kind: 'load_returned_after_release', severity: 'high', status: 'open', payload: expect.objectContaining({ transferId: t.id, loadId: 'v:intent-2', amount: { minor: '10000', currency: 'USD' }, memberPartyId: party, failureCode: 'RETURNED' }) }]);
      expect(await journalCount(t.id)).toBe(journalsBefore);
      expect((await app.services.transfers.get(t.id))!.state).toBe('settled');
      expect(await available(party)).toBe(balance);
    });

    it('a REFUNDED or CANCELLED read opens the same kind of case with that code; a resolved case is reopened by a later read, the decision kept in the payload', async () => {
      const { t } = await settledLoad('avl-late-0002', 'v:intent-3');
      const svc = (code: string) => svcOver(async () => vendor({ loadId: 'v:intent-3', status: 'failed', failureCode: code }));
      await svc('REFUNDED').applyVendorLoad('v:intent-3', NOW);
      expect(await returnedCases(t.id)).toMatchObject([{ status: 'open', payload: { failureCode: 'REFUNDED' } }]);
      await db.query(`update ops.case set status = 'resolved' where dedupe_key = $1`, [`load-returned:${t.id}`]);
      await svc('CANCELLED').applyVendorLoad('v:intent-3', NOW);
      expect(await returnedCases(t.id)).toMatchObject([{ status: 'open', payload: { failureCode: 'CANCELLED', reopened: { was: 'resolved' } } }]);
    });

    it('a return BEFORE release still fails the load and opens no case; a failed read with no failure code is VENDOR_FAILED', async () => {
      const t = await newTransfer('avl-early-001', 'v:intent-4');
      const early = svcOver(async () => vendor({ loadId: 'v:intent-4', status: 'failed', failureCode: 'RETURNED' }));
      expect(await early.applyVendorLoad('v:intent-4', NOW)).toMatchObject({ id: t.id, state: 'failed' });
      expect(await returnedCases(t.id)).toEqual([]);
      const { t: t2 } = await settledLoad('avl-late-0003', 'v:intent-5');
      await svcOver(async () => vendor({ loadId: 'v:intent-5', status: 'failed' })).applyVendorLoad('v:intent-5', NOW);
      expect(await returnedCases(t2.id)).toMatchObject([{ payload: { failureCode: 'VENDOR_FAILED' } }]);
    });
  });
});

describe('a hosted load needs the member\'s funding account (T-0740, TST-WAL-002)', () => {
  type Details = { firstName: string; lastName: string; email: string; mobile: string; dateOfBirth?: string };
  let n = 0;
  /** One vendor for the block: its contact refs are unique per provider in ops.external_ref. */
  const accounts = new FundingAccountSimulator();
  /** A fresh payer each time, so the vendor's party-and-mobile rules never cross between cases. Fake details, never a real person's. */
  const setup = (over: { email?: string; details?: boolean } = {}) => {
    const s = app.services;
    n += 1;
    const party = uuidv7(NOW);
    const ensure = vi.spyOn(accounts, 'ensureAccount');
    ensure.mockReset();
    const sim = host.simulators.funding;
    const seen: Parameters<FundingPort['createLoad']>[0][] = [];
    const port: FundingPort = {
      async createLoad(input, key) {
        seen.push(input);
        return sim.createLoad({ ...input, method: 'card', paymentMethodId: 'pm_ok' }, key);
      },
      getLoad: (id) => sim.getLoad(id),
      refund: (input, key) => sim.refund(input, key),
      getRefund: (id) => sim.getRefund(id),
      parseWebhook: (headers, rawBody) => sim.parseWebhook(headers, rawBody),
    };
    const stored: Details = { firstName: 'Test', lastName: 'Member', email: over.email ?? `member${n}@example.test`, mobile: `+1415555${String(1000 + n).padStart(4, '0')}` };
    const details = { read: vi.fn(async (): Promise<Details | undefined> => (over.details === false ? undefined : stored)) };
    const deps = { db, port, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true }), provider: 'simulator-funding' };
    const svc = new LoadService({ ...deps, fundingAccounts: accounts, details });
    return { party, svc, accounts, ensure, details, seen, stored, port };
  };
  const hostedBody = (party: string) => ({ memberPartyId: party, amount: USD_100, method: 'hosted', consent: true });
  const refs = async (party: string) => (await db.query<{ entity_type: string; provider: string; external_id: string }>(`select entity_type, provider, external_id from ops.external_ref where entity_id = $1 order by entity_type`, [party])).rows;
  const transfersOf = async (party: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ops.transfer where from_party_id = $1`, [party])).rows[0]!.n;
  const cases = async (party: string) => (await db.query<{ kind: string; payload: unknown }>(`select kind, payload from ops.case where dedupe_key = $1`, [`funding-account:${party}`])).rows;

  it('no stored details: 422 VALIDATION_FAILED with detailsRequired, before any vendor call and with no transfer', async () => {
    const t = setup({ details: false });
    await expect(t.svc.request(t.party, hostedBody(t.party), 'hosted-nodetails-1', NOW, { payerIp: '203.0.113.7' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED', extra: { detailsRequired: true } });
    expect(t.ensure).not.toHaveBeenCalled();
    expect(t.seen).toHaveLength(0);
    expect(await transfersOf(t.party)).toBe(0);
    expect(await refs(t.party)).toEqual([]);
  });

  it('with details: ensureAccount once under funding-account:{partyId}, both refs written, and the pull carries the contact ref', async () => {
    const t = setup();
    const view = await t.svc.request(t.party, hostedBody(t.party), 'hosted-first-001', NOW, { payerIp: '203.0.113.7' });
    expect(view.state).toBe('settled'); // the scripted vendor answers a card here; the hosted request fields are T-0714
    expect(t.ensure).toHaveBeenCalledTimes(1);
    expect(t.ensure.mock.calls[0]![1]).toBe(`funding-account:${t.party}`);
    expect(t.ensure.mock.calls[0]![0]).toMatchObject({ partyId: t.party, firstName: 'Test', mobile: t.stored.mobile });
    const rows = await refs(t.party);
    expect(rows.map((r) => [r.entity_type, r.provider])).toEqual([['funding_account', 'simulator-funding'], ['funding_contact', 'simulator-funding']]);
    const contact = rows.find((r) => r.entity_type === 'funding_contact')!.external_id;
    expect(t.seen[0]!.customerId).toBe(contact);
    expect(t.seen[0]!.customerId).not.toBe(t.party);
    expect(JSON.stringify(view)).not.toContain(rows.find((r) => r.entity_type === 'funding_account')!.external_id);
    expect(JSON.stringify(view)).not.toContain(contact);
  });

  it('the second hosted load makes no ensureAccount call and reads no details: the rows are read first', async () => {
    const t = setup();
    await t.svc.request(t.party, hostedBody(t.party), 'hosted-twice-001', NOW, { payerIp: '203.0.113.7' });
    t.ensure.mockClear();
    t.details.read.mockClear();
    await t.svc.request(t.party, hostedBody(t.party), 'hosted-twice-002', NOW, { payerIp: '203.0.113.7' });
    expect(t.ensure).not.toHaveBeenCalled();
    expect(t.details.read).not.toHaveBeenCalled();
    expect(await refs(t.party)).toHaveLength(2);
    expect(t.seen[1]!.customerId).toBe(t.seen[0]!.customerId);
  });

  it.each(['rejected', 'archived', 'frozen'])('a %s member is refused with FEATURE_OFF naming the status, nothing created, before the transfer begins', async (status) => {
    const t = setup({ email: `${status}@example.test` });
    const err = await t.svc.request(t.party, hostedBody(t.party), `hosted-${status}-01`, NOW, { payerIp: '203.0.113.7' }).catch((e: unknown) => e as Error);
    expect(err).toMatchObject({ code: 'FEATURE_OFF' });
    const text = JSON.stringify([(err as Error).message, (err as { extra?: unknown }).extra]);
    expect(text).toContain(status);
    expect(text).not.toContain(t.stored.mobile);
    expect(text).not.toContain('Member');
    expect(t.seen).toHaveLength(0);
    expect(await transfersOf(t.party)).toBe(0);
    expect(await refs(t.party)).toEqual([]);
  });

  it('a closed account is refused the same way', async () => {
    const t = setup();
    t.ensure.mockResolvedValueOnce({ contactRef: 'c:9', accountRef: 'a:9', status: 'closed' });
    await expect(t.svc.request(t.party, hostedBody(t.party), 'hosted-closed-01', NOW, { payerIp: '203.0.113.7' })).rejects.toMatchObject({ code: 'FEATURE_OFF', message: expect.stringContaining('closed') });
    expect(await refs(t.party)).toEqual([]);
  });

  it.each(['DUPLICATE_MOBILE', 'PARTY_CONFLICT'] as const)('%s is 409 IDEMPOTENCY_CONFLICT with a fixed message and one case for people', async (code) => {
    const t = setup();
    t.ensure.mockRejectedValue(new FundingAccountError(code, `vendor text with ${t.stored.mobile}`));
    for (const k of ['hosted-conflict-a1', 'hosted-conflict-a2']) {
      const err = await t.svc.request(t.party, hostedBody(t.party), k, NOW, { payerIp: '203.0.113.7' }).catch((e: unknown) => e as Error);
      expect(err).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect((err as Error).message).not.toContain(t.stored.mobile);
    }
    const rows = await cases(t.party);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe('load_account_conflict');
    expect(JSON.stringify(rows[0]!.payload)).not.toContain(t.stored.mobile);
    expect(JSON.stringify(rows[0]!.payload)).not.toContain('Member');
    expect(await refs(t.party)).toEqual([]);
    expect(await transfersOf(t.party)).toBe(0);
  });

  it('a vendor outage is PROVIDER_UNAVAILABLE and nothing is created', async () => {
    const t = setup({ email: 'outage@example.test' });
    await expect(t.svc.request(t.party, hostedBody(t.party), 'hosted-outage-01', NOW, { payerIp: '203.0.113.7' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await refs(t.party)).toEqual([]);
    expect(await transfersOf(t.party)).toBe(0);
    expect(t.seen).toHaveLength(0);
  });

  it('a hosted load for another member is FORBIDDEN, and without the account dependencies the hosted path is FEATURE_OFF', async () => {
    const t = setup();
    const other = uuidv7(NOW);
    await expect(t.svc.request(t.party, hostedBody(other), 'hosted-other-001', NOW, { payerIp: '203.0.113.7' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(t.ensure).not.toHaveBeenCalled();
    const s = app.services;
    const bare = new LoadService({ db, port: t.port, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true }), provider: 'simulator-funding' });
    await expect(bare.request(t.party, hostedBody(t.party), 'hosted-bare-0001', NOW, { payerIp: '203.0.113.7' })).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    expect(await transfersOf(t.party)).toBe(0);
  });

  it("the payer's own party id in capitals makes a hosted load their own (T-2385)", async () => {
    const t = setup();
    expect(t.party.toUpperCase()).not.toBe(t.party);
    const view = await t.svc.request(t.party, hostedBody(t.party.toUpperCase()), 'hosted-capitals-1', NOW, { payerIp: '203.0.113.7' });
    expect(view.state).toBe('settled');
    expect(t.ensure.mock.calls[0]![0]).toMatchObject({ partyId: t.party });
    expect((await app.services.transfers.byKey('hosted-capitals-1'))!).toMatchObject({ fromPartyId: t.party, toPartyId: t.party });
  });

  it('every other method passes the party id as the customer, with no account call', async () => {
    const t = setup();
    await t.svc.request(t.party, { memberPartyId: t.party, amount: USD_100, method: 'apple_pay', paymentMethodId: 'pm_ok' }, 'hosted-apple-0001', NOW);
    expect(t.seen[0]!.customerId).toBe(t.party);
    expect(t.ensure).not.toHaveBeenCalled();
    expect(t.details.read).not.toHaveBeenCalled();
  });
});

describe('a card load credits the vendor wallet before its journal (T-0705, TST-WAL-003)', () => {
  /** After the rows' own updated_at (set by the database clock), so the sweep finds them. */
  const LATER = new Date('2100-01-01T00:00:00Z');
  let nth = 0;
  const setup = async () => {
    const s = app.services;
    // One provider name per vendor instance: each simulator numbers its loads from 1, and the link is unique per provider.
    nth += 1;
    const provider = `simulator-credit-${nth}`;
    const sim = new FundingSimulator(fixedClock(NOW.toISOString()), { credit: true });
    const svc = new LoadService({ db, port: sim, credit: sim as Required<FundingSimulator>, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: s.flags, provider });
    const party = uuidv7(NOW);
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('funding_account', $1, $3, $2)`, [party, `a:${party}`, provider]);
    const spy = vi.spyOn(sim as Required<FundingSimulator>, 'creditWallet');
    const body = { memberPartyId: party, amount: USD_100, method: 'card', paymentMethodId: 'pm_ok' };
    return { sim, svc, party, spy, body };
  };
  const caseRows = async (key: string) => (await db.query<{ status: string; payload: { attempt: number; reasonCode: string } }>(`select c.status, c.payload from ops.case c join ops.transfer t on c.dedupe_key = 'load-credit:' || t.id where t.idempotency_key = $1`, [key])).rows;

  it('credits first, then posts the single settle journal; a replay credits and posts nothing more', async () => {
    const t = await setup();
    const key = 'card-credit-0001';
    const view = await t.svc.request(t.party, t.body, key, NOW);
    expect(view.state).toBe('settled');
    expect(t.spy).toHaveBeenCalledTimes(1);
    expect(t.spy.mock.calls[0]![1]).toBe(`${key}:credit:1`);
    expect(t.spy.mock.calls[0]![0]).toMatchObject({ accountRef: `a:${t.party}`, amount: money(10_000n, 'USD') });
    expect(await journals(key)).toBe(1);
    await t.svc.request(t.party, t.body, key, NOW);
    expect(t.spy).toHaveBeenCalledTimes(1);
    expect(await journals(key)).toBe(1);
  });

  it('a refusal posts no journal, leaves the load submitted and opens one case; resolving it retries with :credit:2', async () => {
    const t = await setup();
    const key = 'card-credit-refuse';
    t.sim.failNext('ACCOUNT_UNAVAILABLE');
    const view = await t.svc.request(t.party, t.body, key, NOW);
    expect(view.state).not.toBe('settled');
    expect(await journals(key)).toBe(0);
    expect((await app.services.transfers.byKey(key))!.state).toBe('submitted');
    expect(await caseRows(key)).toMatchObject([{ status: 'open', payload: { reasonCode: 'ACCOUNT_UNAVAILABLE', attempt: 1 } }]);

    // While open the sweep does not credit again.
    const stale = await t.svc.stale(LATER, 0);
    for (const x of stale) await t.svc.applyVendorLoad((await t.svc.vendorLoadOf(x.id))!, LATER);
    expect(t.spy).toHaveBeenCalledTimes(1);

    await db.query(`update ops.case set status = 'resolved' where dedupe_key = 'load-credit:' || $1`, [(await app.services.transfers.byKey(key))!.id]);
    for (const x of await t.svc.stale(LATER, 0)) await t.svc.applyVendorLoad((await t.svc.vendorLoadOf(x.id))!, LATER);
    expect(t.spy.mock.calls.map((c) => c[1])).toEqual([`${key}:credit:1`, `${key}:credit:2`]);
    expect((await app.services.transfers.byKey(key))!.state).toBe('settled');
    expect(await journals(key)).toBe(1);
    expect(await caseRows(key)).toHaveLength(1);
  });

  it('a pending credit posts nothing and the retry uses the same key; a vendor without the credit step posts as before', async () => {
    const t = await setup();
    t.sim.pendNext();
    const key = 'card-credit-pending';
    await t.svc.request(t.party, t.body, key, NOW);
    expect(await journals(key)).toBe(0);
    expect(await caseRows(key)).toEqual([]);
    for (const x of await t.svc.stale(LATER, 0)) await t.svc.applyVendorLoad((await t.svc.vendorLoadOf(x.id))!, LATER);
    expect(t.spy.mock.calls.map((c) => c[1])).toEqual([`${key}:credit:1`, `${key}:credit:1`]);
    expect(await journals(key)).toBe(1);
    expect((await app.services.transfers.byKey(key))!.state).toBe('settled');
  });

  it('a funder loading a member credits the MEMBER\'s vendor account, never the funder\'s; the funder having no account does not block; the member having none is NO_ACCOUNT', async () => {
    const t = await setup();
    const s = app.services;
    const funder = uuidv7(NOW);
    const member2 = uuidv7(NOW);
    const noAccount = uuidv7(NOW);
    const provider = (await db.query<{ p: string }>(`select provider as p from ops.external_ref where entity_id = $1 and entity_type = 'funding_account'`, [t.party])).rows[0]!.p;
    // The funder has an account too, to show it is never the one credited; the member's is what the ledger credits.
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('funding_account', $1, $2, 'a:funder'), ('funding_account', $3, $2, 'a:member')`, [funder, provider, member2]);
    const members = { forMember: async (id: string) => ({ funderPartyId: funder, status: 'active', id }) } as unknown as typeof s.memberships;
    const svc = new LoadService({ db, port: t.sim, credit: t.sim as Required<FundingSimulator>, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: members, flags: s.flags, provider });
    const body = (m: string) => ({ memberPartyId: m, amount: USD_100, method: 'card', paymentMethodId: 'pm_ok' });
    expect((await svc.request(funder, body(member2), 'funder-load-0001', NOW)).state).toBe('settled');
    expect(t.spy.mock.calls[0]![0]).toMatchObject({ accountRef: 'a:member' });
    expect(await journals('funder-load-0001')).toBe(1);

    // The member has no account ref: refused NO_ACCOUNT, no call, no journal.
    const before = t.spy.mock.calls.length;
    await svc.request(funder, body(noAccount), 'funder-load-0002', NOW);
    expect(t.spy.mock.calls.length).toBe(before);
    expect(await journals('funder-load-0002')).toBe(0);
    expect(await caseRows('funder-load-0002')).toMatchObject([{ status: 'open', payload: { reasonCode: 'NO_ACCOUNT' } }]);
  });

  it('an outage is PROVIDER_UNAVAILABLE and nothing posts; a request the vendor will never accept (an ILS load) opens one case and is not an error each cycle; NOT_SUCCEEDED after a succeeded read is pending, no case', async () => {
    const t = await setup();
    t.sim.outageNext();
    await expect(t.svc.request(t.party, t.body, 'card-credit-outage', NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await journals('card-credit-outage')).toBe(0);
    expect(await caseRows('card-credit-outage')).toEqual([]);

    const ils = { ...t.body, amount: { minor: '10000', currency: 'ILS' } };
    await t.svc.request(t.party, ils, 'card-credit-ils01', NOW);
    expect(await caseRows('card-credit-ils01')).toMatchObject([{ status: 'open', payload: { reasonCode: 'VALIDATION_FAILED' } }]);
    expect(await journals('card-credit-ils01')).toBe(0);
    const ilsCalls = () => t.spy.mock.calls.filter((c) => String(c[1]).startsWith('card-credit-ils01')).length;
    const calls = ilsCalls();
    for (const x of await t.svc.stale(LATER, 0)) await t.svc.applyVendorLoad((await t.svc.vendorLoadOf(x.id))!, LATER);
    expect(ilsCalls()).toBe(calls);
    expect(await caseRows('card-credit-ils01')).toHaveLength(1);

    t.spy.mockResolvedValueOnce({ status: 'refused', reasonCode: 'NOT_SUCCEEDED' });
    await t.svc.request(t.party, t.body, 'card-credit-flap01', NOW);
    expect(await caseRows('card-credit-flap01')).toEqual([]);
    expect(await journals('card-credit-flap01')).toBe(0);
    for (const x of await t.svc.stale(LATER, 0)) await t.svc.applyVendorLoad((await t.svc.vendorLoadOf(x.id))!, LATER);
    expect(await journals('card-credit-flap01')).toBe(1);
  });

  describe('the member account is checked again at the credit, and a return before the journal opens a case (T-0742)', () => {
    const returnedCase = async (key: string) => (await db.query<{ kind: string; severity: string; status: string; payload: Record<string, unknown> }>(`select c.kind, c.severity, c.status, c.payload from ops.case c join ops.transfer t on c.dedupe_key = 'load-returned:' || t.id where t.idempotency_key = $1`, [key])).rows;

    it('a wallet account frozen after the first load is not credited: no credit call, no journal, one ACCOUNT_FROZEN case; once it is open and the case resolved, the retry credits', async () => {
      const t = await setup();
      const s = app.services;
      const provider = (await db.query<{ p: string }>(`select provider as p from ops.external_ref where entity_id = $1 and entity_type = 'funding_account'`, [t.party])).rows[0]!.p;
      const accounts = new FundingAccountSimulator();
      const ensured = await accounts.ensureAccount({ partyId: t.party, firstName: 'Test', lastName: 'Member', email: 'gate@example.test', mobile: '+14155552001' }, `funding-account:${t.party}`);
      if (!('accountRef' in ensured)) throw new Error('no account');
      await db.query(`update ops.external_ref set external_id = $3 where entity_id = $1 and entity_type = 'funding_account' and provider = $2`, [t.party, provider, ensured.accountRef]);
      const svc = new LoadService({ db, port: t.sim, credit: t.sim as Required<FundingSimulator>, fundingAccounts: accounts, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: s.flags, provider });
      accounts.setStatus(ensured.accountRef, 'frozen');
      const key = 'card-frozen-0001';
      expect((await svc.request(t.party, t.body, key, NOW)).state).not.toBe('settled');
      expect(t.spy).not.toHaveBeenCalled();
      expect(await journals(key)).toBe(0);
      expect(await caseRows(key)).toMatchObject([{ status: 'open', payload: { reasonCode: 'ACCOUNT_FROZEN', attempt: 1 } }]);
      accounts.setStatus(ensured.accountRef, 'open');
      await db.query(`update ops.case set status = 'resolved' where dedupe_key = 'load-credit:' || $1`, [(await s.transfers.byKey(key))!.id]);
      for (const x of await svc.stale(LATER, 0)) await svc.applyVendorLoad((await svc.vendorLoadOf(x.id))!, LATER);
      expect(t.spy.mock.calls.map((c) => c[1])).toEqual([`${key}:credit:2`]);
      expect(await journals(key)).toBe(1);
    });

    it('a return after the vendor credited the wallet but before our journal posted fails the load, reverses the hold only, and opens ONE high case; a repeat opens no second; no case when the vendor never credited', async () => {
      const t = await setup();
      const s = app.services;
      const provider = (await db.query<{ p: string }>(`select provider as p from ops.external_ref where entity_id = $1 and entity_type = 'funding_account'`, [t.party])).rows[0]!.p;
      let returned = false;
      let dieOnPost = true;
      const port: FundingPort = { createLoad: (i, k) => t.sim.createLoad(i, k), getLoad: async (id) => { const l = await t.sim.getLoad(id); return returned ? { ...l, status: 'failed', failureCode: 'RETURNED' } : l; }, refund: (i, k) => t.sim.refund(i, k), getRefund: (id) => t.sim.getRefund(id), parseWebhook: (h, b) => t.sim.parseWebhook(h, b) };
      const ledger = new Proxy(s.ledger, { get: (target, prop) => (prop === 'post' && dieOnPost ? async () => { dieOnPost = false; throw new Error('crash before the journal'); } : Reflect.get(target, prop, target)) }) as typeof s.ledger;
      const svc = new LoadService({ db, port, credit: t.sim as Required<FundingSimulator>, ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: s.flags, provider });
      const key = 'card-credit-return1';
      await expect(svc.request(t.party, t.body, key, NOW)).rejects.toThrow('crash before the journal');
      const transfer = (await s.transfers.byKey(key))!;
      expect(transfer.state).toBe('submitted');
      expect(t.sim.creditCount((await svc.vendorLoadOf(transfer.id))!)).toBe(1);
      expect(await journals(key)).toBe(0);

      returned = true;
      for (const x of await svc.stale(LATER, 0)) await svc.applyVendorLoad((await svc.vendorLoadOf(x.id))!, LATER);
      for (const x of await svc.stale(LATER, 0)) await svc.applyVendorLoad((await svc.vendorLoadOf(x.id))!, LATER);
      expect((await s.transfers.byKey(key))!.state).toBe('failed');
      expect(await journals(key)).toBe(0);
      expect(await available(t.party)).toBe(0n);
      const rows = await returnedCase(key);
      expect(rows).toEqual([{ kind: 'load_returned_after_release', severity: 'high', status: 'open', payload: expect.objectContaining({ transferId: transfer.id, amount: { minor: '10000', currency: 'USD' }, failureCode: 'RETURNED', reasonCode: 'RETURNED', stage: 'before_journal' }) }]);
      expect(JSON.stringify(rows[0]!.payload)).not.toMatch(/@|\+\d{8}/);
    });

    describe('a real credit step writes its outcome, and a later return reads it (T-0742)', () => {
      /** The outcome attempt 1 of a load recorded, read through the typed reader (empty when none). */
      const outcomes = async (key: string) => {
        const tr = (await app.services.transfers.byKey(key))!;
        const provider = (await db.query<{ p: string }>(`select provider as p from ops.external_ref where entity_id = $1 and entity_type = 'funding_account'`, [tr.toPartyId])).rows[0]!.p;
        const state = await creditAttemptState(db, { transferId: tr.id, provider, attempt: 1 });
        return state.outcome ? [state.outcome] : [];
      };
      /** The service over a vendor whose reads can be flipped to a return, with an injectable failure of the outcome write. */
      const build = async () => {
        const t = await setup();
        const s = app.services;
        const provider = (await db.query<{ p: string }>(`select provider as p from ops.external_ref where entity_id = $1 and entity_type = 'funding_account'`, [t.party])).rows[0]!.p;
        const ctl = { returned: false, dieOnOutcome: false, dieOnPost: false };
        const port: FundingPort = { createLoad: (i, k) => t.sim.createLoad(i, k), getLoad: async (id) => { const l = await t.sim.getLoad(id); return ctl.returned ? { ...l, status: 'failed', failureCode: 'RETURNED' } : l; }, refund: (i, k) => t.sim.refund(i, k), getRefund: (id) => t.sim.getRefund(id), parseWebhook: (h, b) => t.sim.parseWebhook(h, b) };
        const flaky = new Proxy(db, { get: (target, prop) => (prop === 'query' ? (async (text: string, params?: readonly unknown[]) => { if (ctl.dieOnOutcome && params?.[0] === 'credit_outcome') { ctl.dieOnOutcome = false; throw new Error('outcome write failed'); } return (target.query as (t: string, p?: readonly unknown[]) => Promise<unknown>)(text, params); }) : Reflect.get(target, prop, target)) }) as typeof db;
        const ledger = new Proxy(s.ledger, { get: (target, prop) => (prop === 'post' && ctl.dieOnPost ? async () => { ctl.dieOnPost = false; throw new Error('crash before the journal'); } : Reflect.get(target, prop, target)) }) as typeof s.ledger;
        const svc = new LoadService({ db: flaky, port, credit: t.sim as Required<FundingSimulator>, ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: s.flags, provider });
        const sweep = async () => { for (const x of await svc.stale(LATER, 0)) await svc.applyVendorLoad((await svc.vendorLoadOf(x.id))!, LATER); };
        return { ...t, svc, ctl, sweep, s };
      };

      it('(a) a refusal that opens no credit case (NOT_SUCCEEDED) writes a :refused outcome; a return then opens NO case', async () => {
        const t = await build();
        const key = 'real-refused-0001';
        t.spy.mockResolvedValueOnce({ status: 'refused', reasonCode: 'NOT_SUCCEEDED' });
        await t.svc.request(t.party, t.body, key, NOW);
        expect(await outcomes(key)).toEqual(['refused']);
        expect(await caseRows(key)).toEqual([]);
        t.ctl.returned = true;
        await t.sweep();
        expect((await t.s.transfers.byKey(key))!.state).toBe('failed');
        expect(await returnedCase(key)).toEqual([]);
      });

      it('(b) a pending credit writes a :pending outcome; a return then opens the case', async () => {
        const t = await build();
        const key = 'real-pending-0001';
        t.sim.pendNext();
        await t.svc.request(t.party, t.body, key, NOW);
        expect(await outcomes(key)).toEqual(['pending']);
        t.ctl.returned = true;
        await t.sweep();
        expect((await t.s.transfers.byKey(key))!.state).toBe('failed');
        expect(await returnedCase(key)).toMatchObject([{ status: 'open', payload: { stage: 'before_journal' } }]);
        expect(t.spy).toHaveBeenCalledTimes(1);
      });

      it('(c) the vendor credited and the outcome write failed: a return opens the case (crash window), and a healthy cycle instead replays the SAME key and writes the outcome', async () => {
        const t = await build();
        const key = 'real-window-0001';
        t.ctl.dieOnOutcome = true;
        await expect(t.svc.request(t.party, t.body, key, NOW)).rejects.toThrow('outcome write failed');
        expect(await outcomes(key)).toEqual([]);
        expect((await t.s.transfers.byKey(key))!.state).toBe('submitted');
        expect(t.sim.creditCount((await t.svc.vendorLoadOf((await t.s.transfers.byKey(key))!.id))!)).toBe(1);
        // A healthy next cycle: the same key, the outcome written, the one journal.
        await t.sweep();
        expect(t.spy.mock.calls.map((c) => c[1])).toEqual([`${key}:credit:1`, `${key}:credit:1`]);
        expect(await outcomes(key)).toEqual(['credited']);
        expect(await journals(key)).toBe(1);

        // And the other order: the window, then the return.
        const u = await build();
        const key2 = 'real-window-0002';
        u.ctl.dieOnOutcome = true;
        await expect(u.svc.request(u.party, u.body, key2, NOW)).rejects.toThrow('outcome write failed');
        u.ctl.returned = true;
        await u.sweep();
        expect((await u.s.transfers.byKey(key2))!.state).toBe('failed');
        expect(await returnedCase(key2)).toMatchObject([{ status: 'open', payload: { stage: 'before_journal' } }]);
        expect(u.spy).toHaveBeenCalledTimes(1);
      });
    });

    describe('characterization: the credit markers a real credit step leaves, byte for byte (T-0761)', () => {
      /** Every credit marker row of a load, as `type=external_id`, in a stable order. */
      const markers = async (key: string) => (await db.query<{ kind: string; seq: number; value: string }>(`select m.kind, m.seq, m.value from ops.workflow_marker m join ops.transfer t on m.subject_id = t.id where t.idempotency_key = $1 and m.kind in ('credit_began', 'credit_outcome') order by m.kind, m.seq`, [key])).rows.map((r) => `${r.kind}:${r.seq}=${r.value}`);
      const sweepOf = async (svc: { stale(n: Date, a: number): Promise<{ id: string }[]>; vendorLoadOf(id: string): Promise<string | undefined>; applyVendorLoad(l: string, n: Date): Promise<unknown> }) => { for (const x of await svc.stale(LATER, 0)) await svc.applyVendorLoad((await svc.vendorLoadOf(x.id))!, LATER); };
      const returnedCaseCount = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ops.case c join ops.transfer t on c.dedupe_key = 'load-returned:' || t.id where t.idempotency_key = $1`, [key])).rows[0]!.n;
      /** A service whose vendor reads a return once `ctl.returned` is set; the credit goes to the simulator. */
      const build = async () => {
        const t = await setup();
        const s = app.services;
        const provider = (await db.query<{ p: string }>(`select provider as p from ops.external_ref where entity_id = $1 and entity_type = 'funding_account'`, [t.party])).rows[0]!.p;
        const ctl = { returned: false };
        const port: FundingPort = { createLoad: (i, k) => t.sim.createLoad(i, k), getLoad: async (id) => { const l = await t.sim.getLoad(id); return ctl.returned ? { ...l, status: 'failed', failureCode: 'RETURNED' } : l; }, refund: (i, k) => t.sim.refund(i, k), getRefund: (id) => t.sim.getRefund(id), parseWebhook: (h, b) => t.sim.parseWebhook(h, b) };
        const svc = new LoadService({ db, port, credit: t.sim as Required<FundingSimulator>, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: s.flags, provider });
        return { ...t, svc, ctl, s };
      };

      it('none: a load that never reached the vendor credit (no account) leaves no marker', async () => {
        const t = await build();
        await db.query(`delete from ops.external_ref where entity_type = 'funding_account' and entity_id = $1`, [t.party]);
        const key = 'char-none-00001';
        await t.svc.request(t.party, t.body, key, NOW);
        expect(await markers(key)).toEqual([]);
        expect(t.spy).not.toHaveBeenCalled();
        t.ctl.returned = true;
        await sweepOf(t.svc);
        expect((await t.s.transfers.byKey(key))!.state).toBe('failed');
        expect(await returnedCaseCount(key)).toBe(0);
      });

      it('began: an outage after the marker leaves the marker alone; a return then opens the case; a healthy replay reuses the key and writes the outcome', async () => {
        const t = await build();
        const key = 'char-began-0001';
        t.sim.outageNext();
        await expect(t.svc.request(t.party, t.body, key, NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
        expect(await markers(key)).toEqual([`credit_began:1=${key}:credit:1`]);
        await sweepOf(t.svc);
        expect(t.spy.mock.calls.map((c) => c[1])).toEqual([`${key}:credit:1`, `${key}:credit:1`]);
        expect(await markers(key)).toEqual([`credit_began:1=${key}:credit:1`, `credit_outcome:1=credited`]);
        expect(await journals(key)).toBe(1);

        const u = await build();
        const key2 = 'char-began-0002';
        u.sim.outageNext();
        await expect(u.svc.request(u.party, u.body, key2, NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
        u.ctl.returned = true;
        await sweepOf(u.svc);
        expect((await u.s.transfers.byKey(key2))!.state).toBe('failed');
        expect(await returnedCaseCount(key2)).toBe(1);
        expect(u.spy).toHaveBeenCalledTimes(1);
      });

      it('credited: marker then a :credited outcome; a replay of the request adds no row and no call', async () => {
        const t = await build();
        const key = 'char-credited-1';
        await t.svc.request(t.party, t.body, key, NOW);
        const expected = [`credit_began:1=${key}:credit:1`, `credit_outcome:1=credited`];
        expect(await markers(key)).toEqual(expected);
        // T-0769: a credit writes no funding_credit row to ops.external_ref any more.
        expect((await db.query(`select 1 from ops.external_ref r join ops.transfer t on r.entity_id = t.id where t.idempotency_key = $1 and r.entity_type like 'funding_credit%'`, [key])).rows.length).toBe(0);
        await t.svc.request(t.party, t.body, key, NOW);
        await sweepOf(t.svc);
        expect(await markers(key)).toEqual(expected);
        expect(t.spy).toHaveBeenCalledTimes(1);
      });

      it('pending: a :pending outcome that stays first even when the replay is credited; a return opens the case', async () => {
        const t = await build();
        const key = 'char-pending-01';
        t.sim.pendNext();
        await t.svc.request(t.party, t.body, key, NOW);
        expect(await markers(key)).toEqual([`credit_began:1=${key}:credit:1`, `credit_outcome:1=pending`]);
        await sweepOf(t.svc);
        expect(t.spy.mock.calls.map((c) => c[1])).toEqual([`${key}:credit:1`, `${key}:credit:1`]);
        expect(await journals(key)).toBe(1);
        expect(await markers(key)).toEqual([`credit_began:1=${key}:credit:1`, `credit_outcome:1=pending`]);

        const u = await build();
        const key2 = 'char-pending-02';
        u.sim.pendNext();
        await u.svc.request(u.party, u.body, key2, NOW);
        u.ctl.returned = true;
        await sweepOf(u.svc);
        expect(await returnedCaseCount(key2)).toBe(1);
      });

      it('refused: a :refused outcome and one credit case; a return while the case is open opens no returned case', async () => {
        const t = await build();
        const key = 'char-refused-01';
        t.sim.failNext('ACCOUNT_UNAVAILABLE');
        await t.svc.request(t.party, t.body, key, NOW);
        expect(await markers(key)).toEqual([`credit_began:1=${key}:credit:1`, `credit_outcome:1=refused`]);
        expect(await caseRows(key)).toMatchObject([{ status: 'open', payload: { attempt: 1 } }]);
        t.ctl.returned = true;
        await sweepOf(t.svc);
        expect((await t.s.transfers.byKey(key))!.state).toBe('failed');
        expect(await returnedCaseCount(key)).toBe(0);
      });

      it('retry after a refusal: the next attempt takes the next key and its own marker pair; the refused attempt stays final', async () => {
        const t = await build();
        const key = 'char-retry-0001';
        t.sim.failNext('ACCOUNT_UNAVAILABLE');
        await t.svc.request(t.party, t.body, key, NOW);
        await db.query(`update ops.case set status = 'resolved' where dedupe_key = 'load-credit:' || $1`, [(await t.s.transfers.byKey(key))!.id]);
        await sweepOf(t.svc);
        expect(t.spy.mock.calls.map((c) => c[1])).toEqual([`${key}:credit:1`, `${key}:credit:2`]);
        expect(await markers(key)).toEqual([`credit_began:1=${key}:credit:1`, `credit_began:2=${key}:credit:2`, `credit_outcome:1=refused`, `credit_outcome:2=credited`]);
        expect(await journals(key)).toBe(1);
      });

      it('maybe-moved reads each attempt: refused attempt 1 with its case resolved is no money moved; a begun attempt 2 is', async () => {
        const t = await build();
        const key = 'char-retry-0002';
        t.sim.failNext('ACCOUNT_UNAVAILABLE');
        await t.svc.request(t.party, t.body, key, NOW);
        await db.query(`update ops.case set status = 'resolved' where dedupe_key = 'load-credit:' || $1`, [(await t.s.transfers.byKey(key))!.id]);
        t.ctl.returned = true;
        await sweepOf(t.svc);
        expect((await t.s.transfers.byKey(key))!.state).toBe('failed');
        expect(await returnedCaseCount(key)).toBe(0);

        const u = await build();
        const key2 = 'char-retry-0003';
        u.sim.failNext('ACCOUNT_UNAVAILABLE');
        await u.svc.request(u.party, u.body, key2, NOW);
        await db.query(`update ops.case set status = 'resolved' where dedupe_key = 'load-credit:' || $1`, [(await u.s.transfers.byKey(key2))!.id]);
        u.sim.outageNext();
        await expect(sweepOf(u.svc)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
        expect(await markers(key2)).toEqual([`credit_began:1=${key2}:credit:1`, `credit_began:2=${key2}:credit:2`, `credit_outcome:1=refused`]);
        u.ctl.returned = true;
        await sweepOf(u.svc);
        expect(await returnedCaseCount(key2)).toBe(1);
      });
    });

    describe('fail() reads only our own credit records and never calls the vendor credit', () => {
      /** A returned ACH read over a transfer whose credit records we script: `markers` are the rows the credit step leaves. */
      const returnedWith = async (tag: string, markers: { began?: boolean; outcome?: 'credited' | 'pending' | 'refused'; final?: CreditFinal; openCase?: boolean }) => {
        const t = await setup();
        const s = app.services;
        const provider = (await db.query<{ p: string }>(`select provider as p from ops.external_ref where entity_id = $1 and entity_type = 'funding_account'`, [t.party])).rows[0]!.p;
        const port: FundingPort = { createLoad: (i, k) => t.sim.createLoad(i, k), getLoad: async (id) => ({ ...(await t.sim.getLoad(id)), status: 'failed', failureCode: 'RETURNED' }), refund: (i, k) => t.sim.refund(i, k), getRefund: (id) => t.sim.getRefund(id), parseWebhook: (h, b) => t.sim.parseWebhook(h, b) };
        const svc = new LoadService({ db, port, credit: t.sim as Required<FundingSimulator>, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: s.flags, provider });
        const key = `ret-${tag}-0001`;
        const ach = await t.sim.createLoad({ customerId: t.party, method: 'ach', amount: money(10_000n, 'USD'), paymentMethodId: 'pm_ok' }, key);
        const tr = await svc.submit(await svc.begin({ payerPartyId: t.party, memberPartyId: t.party, method: 'ach', amount: money(10_000n, 'USD') }, key, NOW), NOW);
        await svc.link(tr, ach);
        const attempt = { transferId: tr.id, workflowId: key, provider, attempt: 1 };
        if (markers.began) await recordCreditBegan(db, attempt);
        if (markers.outcome) await recordCreditOutcome(db, { ...attempt, outcome: markers.outcome });
        if (markers.final) await recordCreditFinal(db, { ...attempt, final: markers.final });
        if (markers.openCase) await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'load_credit_refused', $2, 'high', 'open', '{"attempt":1}', $3)`, [uuidv7(NOW), `load-credit:${tr.id}`, NOW]);
        t.spy.mockClear();
        const moved = await svc.applyVendorLoad(ach.loadId, LATER);
        return { t, key, state: moved?.state, cases: (await returnedCase(key)).length, calls: t.spy.mock.calls.length };
      };

      it.each([
        ['no marker', {}, 0],
        ['a refused outcome', { began: true, outcome: 'refused' }, 0],
        ['a refused outcome behind an open credit case', { began: true, outcome: 'refused', openCase: true }, 0],
        ['pending, then a final refusal behind an open credit case', { began: true, outcome: 'pending', final: 'refused', openCase: true }, 0],
        ['a request turned down, behind an open credit case', { began: true, final: 'rejected', openCase: true }, 0],
        ['a credited outcome behind an open credit case', { began: true, outcome: 'credited', openCase: true }, 1],
        ['no answer behind an open credit case', { began: true, openCase: true }, 1],
        ['a credited outcome', { began: true, outcome: 'credited' }, 1],
        ['a pending outcome', { began: true, outcome: 'pending' }, 1],
        ['a crash between the call and its outcome (marker, no outcome)', { began: true }, 1],
      ] as const)('%s: the load fails, the vendor credit is never called, %i case(s)', async (name, markers, cases) => {
        const r = await returnedWith(`${name.replace(/\W+/g, '').slice(0, 12)}${Object.values(markers).join('')}`, markers as never);
        expect(r.state).toBe('failed');
        expect(r.calls).toBe(0);
        expect(r.cases).toBe(cases);
      });

      it('a near-miss suffix (refused_later) is not `refused`: it reads as may-have-moved, the load fails, no vendor call, one case', async () => {
        const r = await returnedWith('nearmiss', { began: true, outcome: 'refused_later' } as never);
        expect(r.state).toBe('failed');
        expect(r.calls).toBe(0);
        expect(r.cases).toBe(1);
      });

      it('a stored outcome suffix that is none of the three reads as may-have-moved: the load fails, no vendor call, one case', async () => {
        const r = await returnedWith('oddsuffix', { began: true, outcome: 'weird' } as never);
        expect(r.state).toBe('failed');
        expect(r.calls).toBe(0);
        expect(r.cases).toBe(1);
      });
    });
  });

  describe('a credit answered NOT_SUCCEEDED with no case opens ONE case after the third answer for the same key (T-0786, TST-WAL-003)', () => {
    /** The service over an HONEST vendor (the first answer per key stored and replayed) whose load reads can flip to a return and whose flap-marker write can fail once. */
    const world = async () => {
      const t = await setup();
      const s = app.services;
      const provider = (await db.query<{ p: string }>(`select provider as p from ops.external_ref where entity_id = $1 and entity_type = 'funding_account'`, [t.party])).rows[0]!.p;
      const vendor = honestCreditVendor(t.sim);
      const ctl = { returned: false, dieOnFlap: false };
      const port: FundingPort = { createLoad: (i, k) => t.sim.createLoad(i, k), getLoad: async (id) => { const l = await t.sim.getLoad(id); return ctl.returned ? { ...l, status: 'failed', failureCode: 'RETURNED' } : l; }, refund: (i, k) => t.sim.refund(i, k), getRefund: (id) => t.sim.getRefund(id), parseWebhook: (h, b) => t.sim.parseWebhook(h, b) };
      const flaky = new Proxy(db, { get: (target, prop) => (prop === 'query' ? (async (text: string, params?: readonly unknown[]) => { if (ctl.dieOnFlap && text.startsWith('insert into ops.workflow_marker') && String(params?.[0]).startsWith('credit_flap')) { ctl.dieOnFlap = false; throw new Error('flap write failed'); } return (target.query as (t: string, p?: readonly unknown[]) => Promise<unknown>)(text, params); }) : Reflect.get(target, prop, target)) }) as typeof db;
      const svc = new LoadService({ db: flaky, port, credit: vendor, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: s.flags, provider });
      const sweep = async () => { for (const x of await svc.stale(LATER, 0)) await svc.applyVendorLoad((await svc.vendorLoadOf(x.id))!, LATER); };
      const flaps = async (key: string) => (await db.query<{ kind: string; seq: number; value: string }>(`select m.kind, m.seq, m.value from ops.workflow_marker m join ops.transfer t on t.id = m.subject_id where m.kind like 'credit_flap:%' and t.idempotency_key = $1 order by m.kind, m.seq`, [key])).rows;
      const resolve = async (key: string) => { await db.query(`update ops.case set status = 'resolved' where dedupe_key = 'load-credit:' || $1`, [(await s.transfers.byKey(key))!.id]); };
      const state = async (key: string) => (await s.transfers.byKey(key))!.state;
      return { ...t, s, svc, vendor, ctl, sweep, flaps, resolve, state };
    };
    const refusedCase = (attempt: number, reasonCode = 'NOT_SUCCEEDED') => [{ status: 'open', payload: expect.objectContaining({ reasonCode, attempt }) }];

    it('(1) the vendor refuses NOT_SUCCEEDED for the key: the same key is sent three times, the third answer opens exactly one case, no journal, the load stays submitted, and the open case stops the vendor calls', async () => {
      const w = await world();
      const key = 'flap-three-0001';
      w.vendor.script.push('NOT_SUCCEEDED');
      await w.svc.request(w.party, w.body, key, NOW);
      expect(await caseRows(key)).toEqual([]);
      await w.sweep();
      expect(await caseRows(key)).toEqual([]);
      expect(w.vendor.calls).toEqual([`${key}:credit:1`, `${key}:credit:1`]);
      await w.sweep();
      expect(w.vendor.calls).toEqual([`${key}:credit:1`, `${key}:credit:1`, `${key}:credit:1`]);
      expect(await caseRows(key)).toMatchObject(refusedCase(1));
      expect((await caseRows(key))).toHaveLength(1);
      const row = (await db.query<{ kind: string; severity: string; payload: Record<string, unknown> }>(`select c.kind, c.severity, c.payload from ops.case c join ops.transfer t on c.dedupe_key = 'load-credit:' || t.id where t.idempotency_key = $1`, [key])).rows[0]!;
      expect(row).toMatchObject({ kind: 'load_credit_refused', severity: 'high', payload: { reasonCode: 'NOT_SUCCEEDED', attempt: 1, amount: { minor: '10000', currency: 'USD' } } });
      // Sweeps after that open no second case and ask the vendor nothing while it is open (as for any open credit case).
      await w.sweep();
      await w.sweep();
      expect(w.vendor.calls).toHaveLength(3);
      expect(await caseRows(key)).toHaveLength(1);
      expect(await journals(key)).toBe(0);
      expect(await w.state(key)).toBe('submitted');
      expect(await w.flaps(key)).toEqual([1, 2, 3].map((seq) => ({ kind: 'credit_flap:1', seq, value: `${key}:credit:1` })));
      expect(w.svc.refusedCount).toBe(1);
    }, 120_000);

    it('(2) control: a real refusal opens one case at once, takes no flap marker, and resolving it takes :credit:2 (unchanged)', async () => {
      const w = await world();
      const key = 'flap-real-0001';
      w.vendor.script.push('ACCOUNT_UNAVAILABLE');
      await w.svc.request(w.party, w.body, key, NOW);
      expect(await caseRows(key)).toMatchObject(refusedCase(1, 'ACCOUNT_UNAVAILABLE'));
      await w.sweep();
      expect(w.vendor.calls).toEqual([`${key}:credit:1`]);
      expect(await w.flaps(key)).toEqual([]);
      await w.resolve(key);
      await w.sweep();
      expect(w.vendor.calls).toEqual([`${key}:credit:1`, `${key}:credit:2`]);
      expect(await w.state(key)).toBe('settled');
      expect(await journals(key)).toBe(1);
      expect(await caseRows(key)).toHaveLength(1);
    }, 120_000);

    it('(3) what a flap that clears can reach: two answers then the load is returned opens no credit case from this path and no returned case; one flap per load and per transfer never adds up; pending and an outage are not counted', async () => {
      const w = await world();
      const a = 'flap-clear-0001';
      w.vendor.script.push('NOT_SUCCEEDED');
      await w.svc.request(w.party, w.body, a, NOW);
      await w.sweep();
      expect(await w.flaps(a)).toHaveLength(2);
      w.ctl.returned = true;
      await w.sweep();
      await w.sweep();
      expect(await w.state(a)).toBe('failed');
      expect(await caseRows(a)).toEqual([]);
      expect((await db.query(`select 1 from ops.case c join ops.transfer t on c.dedupe_key = 'load-returned:' || t.id where t.idempotency_key = $1`, [a])).rows).toEqual([]);
      expect(w.vendor.calls).toEqual([`${a}:credit:1`, `${a}:credit:1`]);
      expect(await journals(a)).toBe(0);

      // Another load: its first answer counts for it alone; the counts of two transfers never add up.
      const w2 = await world();
      const b = 'flap-clear-0002';
      const c = 'flap-clear-0003';
      w2.vendor.script.push('NOT_SUCCEEDED', 'NOT_SUCCEEDED');
      await w2.svc.request(w2.party, w2.body, b, NOW);
      await w2.svc.request(w2.party, w2.body, c, NOW);
      await w2.sweep();
      expect(await caseRows(b)).toEqual([]);
      expect(await caseRows(c)).toEqual([]);
      expect(await w2.flaps(b)).toHaveLength(2);
      expect(await w2.flaps(c)).toHaveLength(2);
      await w2.sweep();
      expect(await caseRows(b)).toHaveLength(1);
      expect(await caseRows(c)).toHaveLength(1);

      // A pending answer and an outage are not NOT_SUCCEEDED answers: nothing is counted, and the load then credits under the same key.
      const w3 = await world();
      const d = 'flap-clear-0004';
      w3.vendor.script.push('pending', 'outage');
      await w3.svc.request(w3.party, w3.body, d, NOW);
      await expect(w3.sweep()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      await w3.sweep();
      expect(w3.vendor.calls).toEqual([`${d}:credit:1`, `${d}:credit:1`, `${d}:credit:1`]);
      expect(await w3.flaps(d)).toEqual([]);
      expect(await caseRows(d)).toEqual([]);
      expect(await journals(d)).toBe(1);
    }, 120_000);

    it('(4) resolving the case takes :credit:2 and credits once with one journal; a second flap run on :credit:2 counts from zero and reopens the case at attempt 2', async () => {
      const w = await world();
      const key = 'flap-resolve-0001';
      w.vendor.script.push('NOT_SUCCEEDED');
      await w.svc.request(w.party, w.body, key, NOW);
      await w.sweep();
      await w.sweep();
      expect(await caseRows(key)).toMatchObject(refusedCase(1));
      await w.resolve(key);
      await w.sweep();
      expect(w.vendor.calls.at(-1)).toBe(`${key}:credit:2`);
      expect(w.vendor.calls.filter((k) => k === `${key}:credit:1`)).toHaveLength(3);
      expect(await w.state(key)).toBe('settled');
      expect(await journals(key)).toBe(1);
      expect(w.sim.creditCount((await w.svc.vendorLoadOf((await w.s.transfers.byKey(key))!.id))!)).toBe(1);
      expect(await caseRows(key)).toHaveLength(1);

      const w2 = await world();
      const key2 = 'flap-resolve-0002';
      w2.vendor.script.push('NOT_SUCCEEDED');
      await w2.svc.request(w2.party, w2.body, key2, NOW);
      await w2.sweep();
      await w2.sweep();
      await w2.resolve(key2);
      w2.vendor.script.push('NOT_SUCCEEDED');
      await w2.sweep();
      expect(await caseRows(key2)).toMatchObject([{ status: 'resolved' }]);
      await w2.sweep();
      expect(await caseRows(key2)).toMatchObject([{ status: 'resolved' }]);
      await w2.sweep();
      expect(w2.vendor.calls.slice(3)).toEqual([`${key2}:credit:2`, `${key2}:credit:2`, `${key2}:credit:2`]);
      expect(await caseRows(key2)).toMatchObject(refusedCase(2));
      expect((await w2.flaps(key2)).map((r) => `${r.kind}:${r.seq}`)).toEqual(['credit_flap:1:1', 'credit_flap:1:2', 'credit_flap:1:3', 'credit_flap:2:1', 'credit_flap:2:2', 'credit_flap:2:3']);
    }, 120_000);

    it('(5a) crash: the flap marker write is lost after the vendor answered: the next cycle replays the same key and counts it, so the case opens one cycle later', async () => {
      const w = await world();
      const key = 'flap-lost-marker-1';
      w.vendor.script.push('NOT_SUCCEEDED');
      w.ctl.dieOnFlap = true;
      await expect(w.svc.request(w.party, w.body, key, NOW)).rejects.toThrow('flap write failed');
      expect(await w.flaps(key)).toEqual([]);
      await w.sweep();
      await w.sweep();
      expect(await caseRows(key)).toEqual([]);
      expect(await w.flaps(key)).toHaveLength(2);
      await w.sweep();
      expect(await caseRows(key)).toMatchObject(refusedCase(1));
      expect(w.vendor.calls).toEqual(Array(4).fill(`${key}:credit:1`));
      expect(await journals(key)).toBe(0);
    }, 120_000);

    it('(5b) crash: the vendor answered and we never heard (an outage-looking error): nothing is counted, the same key is asked again and the replayed answer is counted from there', async () => {
      const w = await world();
      const key = 'flap-lost-answer-1';
      w.vendor.script.push('NOT_SUCCEEDED');
      w.vendor.loseNextAnswer = true;
      await expect(w.svc.request(w.party, w.body, key, NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      expect(await w.flaps(key)).toEqual([]);
      await w.sweep();
      await w.sweep();
      expect(await caseRows(key)).toEqual([]);
      await w.sweep();
      expect(await caseRows(key)).toMatchObject(refusedCase(1));
      expect(w.vendor.calls).toEqual(Array(4).fill(`${key}:credit:1`));
    }, 120_000);

    it('(5c) two sweeps racing on the answer that reaches the third open ONE case, and racing sweeps after it open no second', async () => {
      const w = await world();
      const key = 'flap-race-0001';
      w.vendor.script.push('NOT_SUCCEEDED');
      await w.svc.request(w.party, w.body, key, NOW);
      await w.sweep();
      await Promise.all([w.sweep(), w.sweep()]);
      expect(await caseRows(key)).toMatchObject(refusedCase(1));
      expect(await caseRows(key)).toHaveLength(1);
      const calls = w.vendor.calls.length;
      await Promise.all([w.sweep(), w.sweep(), w.sweep()]);
      expect(w.vendor.calls).toHaveLength(calls);
      expect(await caseRows(key)).toHaveLength(1);
      expect((await w.flaps(key)).length).toBeLessThanOrEqual(3);
      expect(await journals(key)).toBe(0);
    }, 120_000);

    it('(5d) a return after N-1 answers is the existing return handling: the load fails with no credit case and no returned case (the outcome is refused: no money moved under that key)', async () => {
      const w = await world();
      const key = 'flap-return-0001';
      w.vendor.script.push('NOT_SUCCEEDED');
      await w.svc.request(w.party, w.body, key, NOW);
      await w.sweep();
      const tr = (await w.s.transfers.byKey(key))!;
      expect(await creditMayHaveMoved({ db, provider: 'p' }, tr, 'ld_x')).toBeUndefined();
      w.ctl.returned = true;
      await w.sweep();
      expect(await w.state(key)).toBe('failed');
      expect(await caseRows(key)).toEqual([]);
    }, 120_000);

    describe('the counter (unit)', () => {
      const fresh = () => ({ transferId: uuidv7(NOW), workflowId: `flapunit-${uuidv7(NOW)}`, provider: 'flap-unit' });
      const rows = async (transferId: string) => (await db.query<{ kind: string; seq: number; value: string }>(`select kind, seq, value from ops.workflow_marker where subject_id = $1 and kind like 'credit_flap:%' order by kind, seq`, [transferId])).rows;

      it('counts 1, 2, 3 and then stays at 3 without a fourth row; every row carries the credit key', async () => {
        const a = fresh();
        expect(CASE_AFTER_NOT_SUCCEEDED).toBe(3);
        expect(await recordCreditFlap(db, { ...a, attempt: 1 })).toBe(1);
        expect(await recordCreditFlap(db, { ...a, attempt: 1 })).toBe(2);
        expect(await recordCreditFlap(db, { ...a, attempt: 1 })).toBe(3);
        expect(await recordCreditFlap(db, { ...a, attempt: 1 })).toBe(3);
        expect(await rows(a.transferId)).toEqual([1, 2, 3].map((seq) => ({ kind: 'credit_flap:1', seq, value: creditKey(a.workflowId, 1) })));
      });

      it('attempts and transfers count separately', async () => {
        const a = fresh();
        const b = fresh();
        await recordCreditFlap(db, { ...a, attempt: 1 });
        await recordCreditFlap(db, { ...a, attempt: 1 });
        expect(await recordCreditFlap(db, { ...a, attempt: 2 })).toBe(1);
        expect(await recordCreditFlap(db, { ...b, attempt: 1 })).toBe(1);
        expect((await rows(a.transferId)).map((r) => `${r.kind}:${r.seq}`)).toEqual(['credit_flap:1:1', 'credit_flap:1:2', 'credit_flap:2:1']);
      });

      it('writes the first absent seq (a crash window or a lost race leaves a gap), and a row already there is never overwritten', async () => {
        const a = fresh();
        await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value) values ('credit_flap:1', $1, 2, 'earlier-value')`, [a.transferId]);
        expect(await recordCreditFlap(db, { ...a, attempt: 1 })).toBe(2);
        expect(await recordCreditFlap(db, { ...a, attempt: 1 })).toBe(3);
        expect(await rows(a.transferId)).toEqual([
          { kind: 'credit_flap:1', seq: 1, value: creditKey(a.workflowId, 1) },
          { kind: 'credit_flap:1', seq: 2, value: 'earlier-value' },
          { kind: 'credit_flap:1', seq: 3, value: creditKey(a.workflowId, 1) },
        ]);
      });
    });
  });
});

describe('the typed credit-marker functions (T-0761)', () => {
  const fresh = () => ({ transferId: uuidv7(NOW), workflowId: `typed-${uuidv7(NOW)}`, provider: 'typed-marker-provider' });
  const read = (a: { transferId: string; provider: string }, attempt = 1) => creditAttemptState(db, { transferId: a.transferId, provider: a.provider, attempt });
  const stored = async (transferId: string) => (await db.query<{ kind: string; seq: number; value: string }>(`select kind, seq, value from ops.workflow_marker where subject_id = $1 order by kind, seq`, [transferId])).rows;
  const legacyRows = async (transferId: string) => (await db.query(`select 1 from ops.external_ref where entity_id = $1 and entity_type like 'funding_credit%'`, [transferId])).rows.length;

  it('no rows reads { began: false }', async () => {
    const a = fresh();
    expect(await read(a)).toEqual({ began: false });
  });

  it('began only reads { began: true }, with no outcome key', async () => {
    const a = fresh();
    await recordCreditBegan(db, { ...a, attempt: 1 });
    expect(await read(a)).toEqual({ began: true });
    expect(await stored(a.transferId)).toEqual([{ kind: 'credit_began', seq: 1, value: `${a.workflowId}:credit:1` }]);
    // A second and a third call under the key leave the one `credit_repeat` marker beside it (T-1999).
    for (let i = 0; i < 2; i += 1) await recordCreditBegan(db, { ...a, attempt: 1 });
    expect(await stored(a.transferId)).toEqual(['credit_began', 'credit_repeat'].map((kind) => ({ kind, seq: 1, value: `${a.workflowId}:credit:1` })));
    expect(await read(a)).toEqual({ began: true });
  });

  it.each(['credited', 'pending', 'refused'] as const satisfies readonly CreditOutcome[])('began plus %s reads back typed and stores the same bytes', async (outcome) => {
    const a = fresh();
    await recordCreditBegan(db, { ...a, attempt: 1 });
    await recordCreditOutcome(db, { ...a, attempt: 1, outcome });
    expect(await read(a)).toEqual({ began: true, outcome });
    expect(await stored(a.transferId)).toEqual([
      { kind: 'credit_began', seq: 1, value: creditKey(a.workflowId, 1) },
      { kind: 'credit_outcome', seq: 1, value: outcome },
    ]);
    expect(await legacyRows(a.transferId)).toBe(0);
  });

  it('an outcome with no marker is not a began attempt', async () => {
    const a = fresh();
    await recordCreditOutcome(db, { ...a, attempt: 1, outcome: 'credited' });
    expect(await read(a)).toEqual({ began: false });
  });

  it('a stored suffix that is none of the three reads as pending', async () => {
    const a = fresh();
    await recordCreditBegan(db, { ...a, attempt: 1 });
    await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value) values ('credit_outcome', $1, 1, 'refused_later')`, [a.transferId]);
    expect(await read(a)).toEqual({ began: true, outcome: 'pending' });
  });

  it('a second outcome with another value keeps the first', async () => {
    const a = fresh();
    await recordCreditBegan(db, { ...a, attempt: 1 });
    await recordCreditOutcome(db, { ...a, attempt: 1, outcome: 'pending' });
    await recordCreditOutcome(db, { ...a, attempt: 1, outcome: 'credited' });
    expect(await read(a)).toEqual({ began: true, outcome: 'pending' });
    await recordCreditOutcome(db, { ...a, attempt: 1, outcome: 'refused' });
    expect((await stored(a.transferId)).filter((r) => r.kind === 'credit_outcome' && r.seq === 1)).toHaveLength(1);
  });

  it('attempts and transfers are separate: attempt 2 does not see attempt 1, another transfer sees nothing', async () => {
    const a = fresh();
    await recordCreditBegan(db, { ...a, attempt: 1 });
    await recordCreditOutcome(db, { ...a, attempt: 1, outcome: 'refused' });
    expect(await read(a, 2)).toEqual({ began: false });
    // T-0769: the marker is keyed by the transfer id, which implies the provider, so the provider argument no longer scopes the read.
    expect(await read({ transferId: a.transferId, provider: 'other-provider' })).toEqual({ began: true, outcome: 'refused' });
    expect(await read({ transferId: uuidv7(NOW), provider: a.provider })).toEqual({ began: false });
    await recordCreditBegan(db, { ...a, attempt: 2 });
    expect(await read(a, 2)).toEqual({ began: true });
    expect(await read(a, 1)).toEqual({ began: true, outcome: 'refused' });
  });
});

describe('the credit markers against a reference model (T-0769 differential: green on external_ref and on workflow_marker)', () => {
  type Op = { op: 'began' | 'pending' | 'credited' | 'refused'; attempt: number };
  /** The reference: first writer wins per (kind, attempt); an outcome without a began marker reads as not begun. */
  const model = (ops: Op[], attempt: number): { began: boolean; outcome?: CreditOutcome } => {
    const began = new Set<number>();
    const out = new Map<number, CreditOutcome>();
    for (const o of ops) {
      if (o.op === 'began') began.add(o.attempt);
      else if (!out.has(o.attempt)) out.set(o.attempt, o.op);
    }
    if (!began.has(attempt)) return { began: false };
    const outcome = out.get(attempt);
    return outcome ? { began: true, outcome } : { began: true };
  };
  it('400 random write sequences (1,600 reads) read back exactly as the model says, for every attempt', async () => {
    let seed = 0x7a69;
    const rnd = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed % n; };
    const kinds: Op['op'][] = ['began', 'pending', 'credited', 'refused'];
    for (let i = 0; i < 400; i++) {
      const a = { transferId: uuidv7(NOW), workflowId: `diff-${uuidv7(NOW)}`, provider: 'diff-provider' };
      const ops: Op[] = Array.from({ length: rnd(8) }, () => ({ op: kinds[rnd(4)]!, attempt: 1 + rnd(3) }));
      for (const o of ops) {
        if (o.op === 'began') await recordCreditBegan(db, { ...a, attempt: o.attempt });
        else await recordCreditOutcome(db, { ...a, attempt: o.attempt, outcome: o.op });
      }
      const states = await Promise.all([1, 2, 3, 4].map((n) => creditAttemptState(db, { transferId: a.transferId, provider: a.provider, attempt: n })));
      states.forEach((st, k) => expect(st).toEqual(model(ops, k + 1)));
    }
  }, 120_000);
});

describe('the failed-owner rule is enforced on the credit path (T-0763, TST-WAL-003, TST-WAL-002)', () => {
  const LATER = new Date('2100-01-01T00:00:00Z');
  let nth = 0;
  const setup = async () => {
    const s = app.services;
    nth += 1;
    const provider = `simulator-owner-${nth}`;
    const sim = new FundingSimulator(fixedClock(NOW.toISOString()), { credit: true });
    const svc = new LoadService({ db, port: sim, credit: sim as Required<FundingSimulator>, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: s.flags, provider });
    const party = uuidv7(NOW);
    await s.accounts.provisionMember(party);
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('funding_account', $1, $3, $2)`, [party, `a:${party}`, provider]);
    const spy = vi.spyOn(sim as Required<FundingSimulator>, 'creditWallet');
    const body = { memberPartyId: party, amount: USD_100, method: 'card', paymentMethodId: 'pm_ok' };
    // T-0770: the owner marker is a workflow marker of kind `subaccount_owner:{provider}`, subject the party.
    const marker = (value: string, entityId = party, prov = provider) => db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value) values ($1, $2, 0, $3)`, [ownerKind(prov), entityId, value]);
    const clear = () => db.query(`delete from ops.workflow_marker where kind like 'subaccount\\_owner:%' and subject_id = $1`, [party]);
    /** The worker sweep's own steps (stale, read the vendor, apply its state), without the worker package. */
    const sweep = async () => {
      for (const x of await svc.stale(LATER, 0)) {
        const vendorId = await svc.vendorLoadOf(x.id);
        if (!vendorId) continue; // another test's load, under another provider
        await applyVendorState(svc, x, await sim.getLoad(vendorId), x.idempotencyKey, LATER);
      }
    };
    return { sim, svc, party, spy, body, provider, marker, clear, sweep };
  };
  const ownerCases = async (party: string) => (await db.query<{ kind: string; severity: string; status: string; payload: Record<string, unknown> }>(`select kind, severity, status, payload from ops.case where dedupe_key = $1`, [ownerCaseKey(party)])).rows;
  const creditCases = async (key: string) => (await db.query(`select 1 from ops.case c join ops.transfer t on c.dedupe_key = 'load-credit:' || t.id where t.idempotency_key = $1`, [key])).rows.length;
  const creditMarkers = async (key: string) => (await db.query(`select 1 from ops.workflow_marker m join ops.transfer t on m.subject_id = t.id where t.idempotency_key = $1 and m.kind in ('credit_began', 'credit_outcome')`, [key])).rows.length;
  const settleJournals = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [settleKey(key)])).rows[0]!.n;
  const balance = async (party: string) => (await app.services.accounts.purses(party)).find((p) => p.currency === 'USD')!.available.minor;

  it('a failed-owner load the vendor has taken is not credited: no vendor call, no journal, no credit marker, one owner case and no credit case; a replay and a sweep change nothing; once the marker is gone the sweep credits once', async () => {
    const t = await setup();
    const key = 'owner-fail-0001';
    await t.marker(ownerFailedMarker(t.party));
    const view = await t.svc.request(t.party, t.body, key, NOW);
    expect(view.state).not.toBe('settled');
    const tr = (await app.services.transfers.byKey(key))!;
    expect(tr.state).toBe('submitted');
    expect(t.spy).not.toHaveBeenCalled();
    expect(await settleJournals(key)).toBe(0);
    expect(await creditMarkers(key)).toBe(0);
    expect(await creditCases(key)).toBe(0);
    expect(await ownerCases(t.party)).toEqual([{ kind: OWNER_FAILED_CASE, severity: 'medium', status: 'open', payload: { partyId: t.party } }]);
    expect(await balance(t.party)).toBe(0n);

    // A second apply and the sweep, three cycles: nothing moves and nothing new opens.
    await t.svc.applyVendorLoad((await t.svc.vendorLoadOf(tr.id))!, LATER);
    await t.sweep();
    await t.sweep();
    expect(t.spy).not.toHaveBeenCalled();
    expect(await settleJournals(key)).toBe(0);
    expect(await creditMarkers(key)).toBe(0);
    expect(await creditCases(key)).toBe(0);
    expect(await ownerCases(t.party)).toHaveLength(1);
    expect((await app.services.transfers.byKey(key))!.state).toBe('submitted');

    // The owner marker is cleared (SQL: nothing in the code clears it today, see the card's open question): the next sweep credits.
    await t.clear();
    await t.sweep();
    expect(t.spy).toHaveBeenCalledTimes(1);
    expect(t.spy.mock.calls[0]![1]).toBe(`${key}:credit:1`);
    expect(await settleJournals(key)).toBe(1);
    expect((await app.services.transfers.byKey(key))!.state).toBe('settled');
    expect(await balance(t.party)).toBe(10_000n);
    expect(await ownerCases(t.party)).toHaveLength(1);
    await t.sweep();
    expect(t.spy).toHaveBeenCalledTimes(1);
    expect(await settleJournals(key)).toBe(1);
  });

  it('the owner case is the one sub-accounts.ts opened: an existing case is reused, not duplicated, and its fields are left alone', async () => {
    const t = await setup();
    await openCase(db, { kind: OWNER_FAILED_CASE, dedupeKey: ownerCaseKey(t.party), severity: 'medium', payload: { partyId: t.party }, now: NOW });
    await t.marker(ownerFailedMarker(t.party));
    await t.svc.request(t.party, t.body, 'owner-case-0001', NOW);
    await t.sweep();
    expect(await ownerCases(t.party)).toEqual([{ kind: OWNER_FAILED_CASE, severity: 'medium', status: 'open', payload: { partyId: t.party } }]);
  });

  it('a load the vendor still holds (ACH on hold) is not an owner case yet: nothing to credit, so no case', async () => {
    const t = await setup();
    await t.marker(ownerFailedMarker(t.party));
    await t.svc.request(t.party, { ...t.body, method: 'ach' }, 'owner-ach-00001', NOW);
    expect(await ownerCases(t.party)).toEqual([]);
    expect(t.spy).not.toHaveBeenCalled();
  });

  it.each([
    ['no marker at all (a platform or non-sub-account purse)', undefined],
    ['the owner marker for a different state (`o:{party}:ok`)', (p: string) => `o:${p}:ok`],
    ['a failed marker that names another party', () => `o:${uuidv7(NOW)}:failed`],
    ['a failed marker with a suffix', (p: string) => `${ownerFailedMarker(p)}:x`],
  ] as const)('%s credits exactly as before: one vendor call, one journal, no owner case', async (_name, value) => {
    const t = await setup();
    const key = `owner-ok-${(nth + 1000).toString()}`;
    if (value) await t.marker(value(t.party));
    const view = await t.svc.request(t.party, t.body, key, NOW);
    expect(view.state).toBe('settled');
    expect(t.spy).toHaveBeenCalledTimes(1);
    expect(t.spy.mock.calls[0]![1]).toBe(`${key}:credit:1`);
    expect(await settleJournals(key)).toBe(1);
    expect(await ownerCases(t.party)).toEqual([]);
  });

  it('with NO credit port (the app as wired today) a failed-owner load is not settled or journaled, opens one owner case, and settles normally once the marker is gone', async () => {
    const t = await setup();
    const s = app.services;
    const svc = new LoadService({ db, port: t.sim, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: s.flags, provider: t.provider });
    const key = 'owner-noport-001';
    await t.marker(ownerFailedMarker(t.party));
    expect((await svc.request(t.party, t.body, key, NOW)).state).not.toBe('settled');
    expect((await s.transfers.byKey(key))!.state).toBe('submitted');
    expect(await settleJournals(key)).toBe(0);
    expect(await balance(t.party)).toBe(0n);
    expect(await ownerCases(t.party)).toHaveLength(1);
    expect(await creditCases(key)).toBe(0);
    expect(await creditMarkers(key)).toBe(0);
    for (const x of await svc.stale(LATER, 0)) if (await svc.vendorLoadOf(x.id)) await applyVendorState(svc, x, await t.sim.getLoad((await svc.vendorLoadOf(x.id))!), x.idempotencyKey, LATER);
    expect(await settleJournals(key)).toBe(0);
    expect(await ownerCases(t.party)).toHaveLength(1);
    await t.clear();
    for (const x of await svc.stale(LATER, 0)) if (await svc.vendorLoadOf(x.id)) await applyVendorState(svc, x, await t.sim.getLoad((await svc.vendorLoadOf(x.id))!), x.idempotencyKey, LATER);
    expect(await settleJournals(key)).toBe(1);
    expect(await balance(t.party)).toBe(10_000n);
  });

  it('the owner block comes before the account gate: a failed owner with NO funding account ref, or a frozen account, opens the owner case and NO load_credit_refused case', async () => {
    const noAccount = await setup();
    await db.query(`delete from ops.external_ref where entity_type = 'funding_account' and entity_id = $1`, [noAccount.party]);
    await noAccount.marker(ownerFailedMarker(noAccount.party));
    await noAccount.svc.request(noAccount.party, noAccount.body, 'owner-noacct-001', NOW);
    await noAccount.sweep();
    expect(await ownerCases(noAccount.party)).toHaveLength(1);
    expect(await creditCases('owner-noacct-001')).toBe(0);
    expect(noAccount.spy).not.toHaveBeenCalled();

    const t = await setup();
    const s = app.services;
    const accounts = new FundingAccountSimulator();
    const ensured = await accounts.ensureAccount({ partyId: t.party, firstName: 'Test', lastName: 'Member', email: 'owner-frozen@example.test', mobile: '+14155552002' }, `funding-account:${t.party}`);
    if (!('accountRef' in ensured)) throw new Error('no account');
    await db.query(`update ops.external_ref set external_id = $3 where entity_id = $1 and entity_type = 'funding_account' and provider = $2`, [t.party, t.provider, ensured.accountRef]);
    const svc = new LoadService({ db, port: t.sim, credit: t.sim as Required<FundingSimulator>, fundingAccounts: accounts, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: s.flags, provider: t.provider });
    accounts.setStatus(ensured.accountRef, 'frozen');
    await t.marker(ownerFailedMarker(t.party));
    await svc.request(t.party, t.body, 'owner-frozen-001', NOW);
    expect(await ownerCases(t.party)).toHaveLength(1);
    expect(await creditCases('owner-frozen-001')).toBe(0);
    expect(await creditMarkers('owner-frozen-001')).toBe(0);
    expect(t.spy).not.toHaveBeenCalled();
  });

  it('a failed marker stored under another provider does not block this provider\'s credit', async () => {
    const t = await setup();
    const key = 'owner-prov-0001';
    await t.marker(ownerFailedMarker(t.party), t.party, 'some-other-provider');
    expect((await t.svc.request(t.party, t.body, key, NOW)).state).toBe('settled');
    expect(t.spy).toHaveBeenCalledTimes(1);
    expect(await ownerCases(t.party)).toEqual([]);
  });

  // T-0788: staff resolve or dismiss the owner case through OpsCases (the admin decision path); resolving clears the marker in the decision's transaction.
  const staff = { subject: 'ops-a', partyId: uuidv7(NOW), role: 'ops' };
  const ownerCaseId = async (party: string) => (await db.query<{ id: string }>(`select id from ops.case where dedupe_key = $1`, [ownerCaseKey(party)])).rows[0]!.id;
  const hasMarker = async (provider: string, party: string) => (await db.query(`select 1 from ops.workflow_marker where kind = $1 and subject_id = $2`, [ownerKind(provider), party])).rows.length === 1;

  it('staff resolving the owner case lets the next credit through: marker gone, one credit under the same key, one journal, balance equals the load (T-0788)', async () => {
    const t = await setup();
    const key = 'owner-resolve-001';
    await t.marker(ownerFailedMarker(t.party));
    await t.svc.request(t.party, t.body, key, NOW);
    expect(t.spy).not.toHaveBeenCalled();
    await new OpsCases(db, app.services.audit, t.provider).decide(await ownerCaseId(t.party), 'resolved', 'Owner re-invited', staff, NOW);
    expect(await hasMarker(t.provider, t.party)).toBe(false);
    await t.sweep();
    expect(t.spy).toHaveBeenCalledTimes(1);
    expect(t.spy.mock.calls[0]![1]).toBe(`${key}:credit:1`);
    expect(await settleJournals(key)).toBe(1);
    expect(await balance(t.party)).toBe(10_000n);
    expect((await ownerCases(t.party))[0]!.status).toBe('resolved');
    await t.sweep();
    expect(t.spy).toHaveBeenCalledTimes(1);
  });

  it('dismissing the owner case keeps the marker, so credits stay blocked, and the next blocked load REOPENS the case with the dismissal kept in its payload (T-0788)', async () => {
    const t = await setup();
    const key = 'owner-dismiss-001';
    await t.marker(ownerFailedMarker(t.party));
    await t.svc.request(t.party, t.body, key, NOW);
    await new OpsCases(db, app.services.audit, t.provider).decide(await ownerCaseId(t.party), 'dismissed', 'Not now', staff, NOW);
    expect(await hasMarker(t.provider, t.party)).toBe(true);
    expect((await ownerCases(t.party))[0]!.status).toBe('dismissed');
    await t.sweep();
    expect(t.spy).not.toHaveBeenCalled();
    expect(await settleJournals(key)).toBe(0);
    const rows = await ownerCases(t.party);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: OWNER_FAILED_CASE, status: 'open', payload: { partyId: t.party, reopened: { was: 'dismissed' } } });
    // Open again: a further blocked cycle neither duplicates nor rewrites it.
    await t.sweep();
    expect(await ownerCases(t.party)).toEqual(rows);
  });

  it('a case resolved while the marker still stands (no provider configured, so nothing cleared) reopens on the next blocked load instead of leaving a silent block (T-0788)', async () => {
    const t = await setup();
    await t.marker(ownerFailedMarker(t.party));
    await t.svc.request(t.party, t.body, 'owner-silent-001', NOW);
    await new OpsCases(db, app.services.audit).decide(await ownerCaseId(t.party), 'resolved', 'Done', staff, NOW);
    await t.sweep();
    expect(t.spy).not.toHaveBeenCalled();
    expect((await ownerCases(t.party))[0]!.status).toBe('open');
  });

  it('resolving party A\'s case never unblocks party B under the same provider (T-0788)', async () => {
    const a = await setup();
    const b = await setup();
    await a.marker(ownerFailedMarker(a.party));
    await a.svc.request(a.party, a.body, 'owner-iso-a0001', NOW);
    // B's marker under A's provider name: a different party, same provider.
    await a.marker(ownerFailedMarker(b.party), b.party);
    await new OpsCases(db, app.services.audit, a.provider).decide(await ownerCaseId(a.party), 'resolved', 'A fixed', staff, NOW);
    expect(await hasMarker(a.provider, a.party)).toBe(false);
    expect(await hasMarker(a.provider, b.party)).toBe(true);
  });

  it('another member\'s failed owner does not block this member', async () => {
    const t = await setup();
    await t.marker(ownerFailedMarker(uuidv7(NOW)), uuidv7(NOW));
    expect((await t.svc.request(t.party, t.body, 'owner-other-0001', NOW)).state).toBe('settled');
  });
});

// The public surface of wallet/loads.ts (T-0764): the importers (app, institutions/ach, intents/service, the worker through
// @zuz/api/wallet/loads and the test files) keep importing every name from here, however the file is split. A move that drops
// or renames one fails here, not at some importer's runtime.
describe('the export surface of wallet/loads (T-0764)', () => {
  it('keeps every runtime export it had before the split', async () => {
    const mod = await import('./loads.ts');
    expect(Object.keys(mod).sort()).toEqual([
      'ACH_FLAG', 'EXPIRY_GRACE_MS', 'FUNDING_PROVIDER', 'HELD_RECHECK_MS', 'HOLD_JOURNAL_KIND', 'INSTITUTION_DEPOSIT_JOURNAL_KIND', 'LATE_PAYMENT_WATCH_MS', 'LOAD_JOURNAL_KIND', 'LOAD_METHODS',
      'LoadService', 'NO_CHARGE_FOUND', 'PURSE_CURRENCIES', 'RELEASE_JOURNAL_KIND', 'SEND_SETTLED_MS', 'UNANSWERED_CASE_AFTER_MS', 'WALLET_FLAG', 'applyVendorState', 'creditAttemptState', 'creditKey', 'fundingAccountKey',
      'holdKey', 'loadState', 'recordCreditBegan', 'recordCreditOutcome', 'releaseKey', 'runLoad', 'settleKey',
    ]);
  });
});

// The order of the early returns in the vendor credit step (T-0766, TST-WAL-003; T-0763 put the owner block ahead of the no-credit-port
// return and the account gates). Every query and vendor call is recorded as a label, so a reorder of the kind/vendor guard, the owner block,
// the port guard, the credit-case check, the succeeded check, the account gates, the began marker or the vendor call changes a trace here.
describe('the order of the early returns in the credit step (T-0766)', () => {
  const party = uuidv7(NOW);
  const ref = 'acct_order_1';
  interface World {
    ownerFailed?: boolean;
    credit?: { status: string; attempt?: number };
    accountRef?: boolean;
    accountStatus?: string;
    /** How many `credit_flap:1` rows (seqs 1..n) are already on record (T-0786). */
    flaps?: number;
    /** The attempt's `began` marker is already there: the key was sent before (T-1999). */
    asked?: boolean;
  }
  const run = async (w: World, o: { port?: boolean; kind?: string; vendor?: Partial<VendorLoad> | null; result?: { status: string; reasonCode?: string }; error?: unknown; turn?: Error } = {}) => {
    const trace: string[] = [];
    const fake = {
      async query(text: string, params: readonly unknown[] = []) {
        let rows: unknown[] = [];
        if (text.includes('from ops.workflow_marker') && params[0] === ownerKind('p')) {
          trace.push('owner-markers');
          rows = w.ownerFailed ? [{ value: `o:${party}:failed` }] : [];
        } else if (text.includes("entity_type = 'funding_account'")) {
          trace.push('account-ref');
          rows = w.accountRef === false ? [] : [{ external_id: ref }];
        } else if (text.startsWith('select status, payload from ops.case')) {
          trace.push('credit-case');
          rows = w.credit ? [{ status: w.credit.status, payload: w.credit.attempt === undefined ? {} : { attempt: w.credit.attempt } }] : [];
        } else if (text.startsWith('insert into ops.case')) {
          trace.push(params[1] === OWNER_FAILED_CASE ? 'owner-case' : `credit-case-open:${String(params[1])}:${String(params[2])}:${(params[4] as { reasonCode?: string }).reasonCode ?? ''}:${(params[4] as { attempt?: number }).attempt ?? ''}`);
          rows = [{ id: 'row' }];
        } else if (text.startsWith('select seq, value from ops.workflow_marker') && String(params[0]).startsWith('credit_flap')) {
          trace.push(`flap-read:${String(params[0])}`);
          rows = Array.from({ length: w.flaps ?? 0 }, (_, i) => ({ seq: i + 1, value: 'k' }));
        } else if (text.startsWith('insert into ops.workflow_marker') && String(params[0]).startsWith('credit_flap')) {
          trace.push(`flap-write:${String(params[0])}:${String(params[2])}=${String(params[3])}`);
        } else if (text.startsWith('insert into ops.workflow_marker')) {
          const fresh = !(w.asked && params[0] === 'credit_began');
          trace.push(params[0] === 'credit_repeat' ? `repeat:${String(params[2])}` : params[0] === 'credit_final' ? `final:${String(params[2])}=${String(params[3])}` : params[0] === 'credit_outcome' ? `outcome:${String(params[0])}:${String(params[2])}=${String(params[3])}` : `began:${String(params[0])}:${String(params[2])}=${String(params[3])}`);
          return { rows, rowCount: fresh ? 1 : 0 };
        } else {
          trace.push(`unexpected: ${text}`);
        }
        return { rows, rowCount: rows.length };
      },
      // The one transaction: the turn under the load's row lock and the began marker (T-1996); the vendor is asked after it.
      async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
        trace.push('begin');
        const r = await fn(fake);
        trace.push('commit');
        return r;
      },
    };
    const port = {
      async creditWallet(_i: unknown, key: string) {
        trace.push(`vendor-call:${key}`);
        if (o.error !== undefined) throw o.error;
        return o.result ?? { status: 'credited' as const };
      },
    };
    const fundingAccounts = {
      async account() {
        trace.push('account-gate');
        return { status: w.accountStatus ?? 'open' };
      },
    };
    const svc = new LoadService({ db: fake, port: {} as FundingPort, ...(o.port === false ? {} : { credit: port as never }), fundingAccounts: fundingAccounts as never, ledger: {} as never, accounts: {} as never, transfers: {} as never, memberships: {} as never, flags: {} as never, provider: 'p' } as never);
    const transfer = { id: 'tr_1', kind: o.kind ?? 'load', toPartyId: party, idempotencyKey: 'order-key-0001', amount: money(10000n, 'USD') };
    const vendor = o.vendor === null ? undefined : { loadId: 'ld_1', status: 'succeeded', ...o.vendor };
    let proceed: boolean | undefined;
    let error: unknown;
    try {
      proceed = await (svc as unknown as { creditStep(t: unknown, v: unknown, n: Date, turn: () => Promise<void>): Promise<boolean> }).creditStep(transfer, vendor, NOW, async () => { trace.push('turn'); if (o.turn) throw o.turn; });
    } catch (e) {
      error = e;
    }
    return { proceed, error, trace, svc };
  };

  it('guard first: a deposit, or no vendor load, returns true before anything is read, owner failed or not', async () => {
    expect(await run({ ownerFailed: true }, { kind: 'deposit' })).toMatchObject({ proceed: true, trace: [] });
    expect(await run({ ownerFailed: true }, { vendor: null })).toMatchObject({ proceed: true, trace: [] });
  });

  it('owner block second: a failed owner stops the step with or without a credit port, ahead of the credit case, the succeeded check and the account', async () => {
    const stacked = { ownerFailed: true, credit: { status: 'open' }, accountRef: false };
    expect(await run(stacked, { vendor: { status: 'processing' } })).toMatchObject({ proceed: false, trace: ['owner-markers', 'owner-case'] });
    expect(await run(stacked, { port: false })).toMatchObject({ proceed: false, trace: ['owner-markers', 'owner-case'] });
    // An owner block is neither a credit nor a refusal: both counters the sweep report reads stay 0.
    const blocked = await run(stacked);
    expect(blocked.svc.refusedCount).toBe(0);
    expect(blocked.svc.creditedCount).toBe(0);
  });

  it('port guard third: a clean owner and no credit port returns true having read only the owner markers', async () => {
    expect(await run({ credit: { status: 'open' }, accountRef: false }, { port: false, vendor: { status: 'processing' } })).toMatchObject({ proceed: true, trace: ['owner-markers'] });
  });

  it('credit-case check fourth: an open (or investigating) case stops the step before the succeeded check and the account', async () => {
    for (const status of ['open', 'investigating']) {
      expect(await run({ credit: { status }, accountRef: false }, { vendor: { status: 'processing' } })).toMatchObject({ proceed: false, trace: ['owner-markers', 'credit-case'] });
    }
  });

  it('succeeded check fifth: a vendor load that has not succeeded stops the step before the account and writes no case', async () => {
    expect(await run({ accountRef: false }, { vendor: { status: 'processing' } })).toMatchObject({ proceed: false, trace: ['owner-markers', 'credit-case'] });
  });

  it('account gates sixth: no account ref opens NO_ACCOUNT, a blocked account opens ACCOUNT_FROZEN, both before the began marker and the vendor call', async () => {
    expect(await run({ accountRef: false })).toMatchObject({ proceed: false, trace: ['owner-markers', 'credit-case', 'account-ref', 'credit-case-open:load_credit_refused:load-credit:tr_1:NO_ACCOUNT:1'] });
    expect(await run({ accountStatus: 'frozen', credit: { status: 'resolved', attempt: 2 } })).toMatchObject({ proceed: false, trace: ['owner-markers', 'credit-case', 'account-ref', 'account-gate', 'credit-case-open:load_credit_refused:load-credit:tr_1:ACCOUNT_FROZEN:3'] });
  });

  it('began marker seventh, then the vendor call under the attempt key, then the outcome', async () => {
    const r = await run({});
    expect(r).toMatchObject({ proceed: true });
    expect(r.trace).toEqual(['owner-markers', 'credit-case', 'account-ref', 'account-gate', 'begin', 'turn', 'began:credit_began:1=order-key-0001:credit:1', 'commit', 'vendor-call:order-key-0001:credit:1', 'outcome:credit_outcome:1=credited']);
    expect(r.svc.creditedCount).toBe(1);
    expect(r.svc.refusedCount).toBe(0);
  });

  it('a load that lost its turn (T-1996) writes no began marker and asks the vendor nothing', async () => {
    const lost = new DomainError('IDEMPOTENCY_CONFLICT', 'ended');
    const r = await run({}, { turn: lost });
    expect(r.error).toBe(lost);
    expect(r.trace).toEqual(['owner-markers', 'credit-case', 'account-ref', 'account-gate', 'begin', 'turn']);
  });

  it('counts a new refusal once on the service: NO_ACCOUNT bumps refusedCount, not creditedCount', async () => {
    const r = await run({ accountRef: false });
    expect(r.svc.refusedCount).toBe(1);
    expect(r.svc.creditedCount).toBe(0);
  });

  it('a refusal writes its outcome, then its final marker and the credit case in one transaction, and counts once (a mutant that opens the case first, or writes no outcome, fails)', async () => {
    const r = await run({}, { result: { status: 'refused', reasonCode: 'INSUFFICIENT_LIMIT' } });
    expect(r).toMatchObject({ proceed: false });
    expect(r.trace).toEqual([
      'owner-markers', 'credit-case', 'account-ref', 'account-gate', 'begin', 'turn', 'began:credit_began:1=order-key-0001:credit:1', 'commit', 'vendor-call:order-key-0001:credit:1',
      'outcome:credit_outcome:1=refused', 'begin', 'final:1=refused', 'credit-case-open:load_credit_refused:load-credit:tr_1:INSUFFICIENT_LIMIT:1', 'commit',
    ]);
    expect(r.svc.refusedCount).toBe(1);
    expect(r.svc.creditedCount).toBe(0);
  });

  it('a refusal that carries no reason code is stored with the default REFUSED', async () => {
    const r = await run({}, { result: { status: 'refused' } });
    expect(r.trace.at(-2)).toBe('credit-case-open:load_credit_refused:load-credit:tr_1:REFUSED:1');
    expect(r.svc.refusedCount).toBe(1);
  });

  it.each(['VALIDATION_FAILED', 'UNKNOWN_LOAD'] as const)('a request turned down with %s writes no outcome, then its final marker and the case in one transaction', async (code) => {
    const r = await run({}, { error: new FundingError(code, 'no') });
    expect(r.proceed).toBe(false);
    expect(r.trace.slice(-5)).toEqual(['vendor-call:order-key-0001:credit:1', 'begin', 'final:1=rejected', `credit-case-open:load_credit_refused:load-credit:tr_1:${code}:1`, 'commit']);
    expect(r.svc.refusedCount).toBe(1);
  });

  it('a key sent before leaves its repeat marker with the turn, and when it is turned down the case opens with no final marker', async () => {
    const r = await run({ asked: true }, { error: new FundingError('UNKNOWN_LOAD', 'no') });
    expect(r.proceed).toBe(false);
    expect(r.trace.slice(4)).toEqual(['begin', 'turn', 'began:credit_began:1=order-key-0001:credit:1', 'repeat:1', 'commit', 'vendor-call:order-key-0001:credit:1', 'credit-case-open:load_credit_refused:load-credit:tr_1:UNKNOWN_LOAD:1']);
    expect(r.svc.refusedCount).toBe(1);
  });

  it('a key sent before and refused writes the final marker: a refusal is the key\'s answer to every call', async () => {
    const r = await run({ asked: true }, { result: { status: 'refused', reasonCode: 'PAYMENT_FAILED' } });
    expect(r.trace.slice(-4)).toEqual(['begin', 'final:1=refused', 'credit-case-open:load_credit_refused:load-credit:tr_1:PAYMENT_FAILED:1', 'commit']);
  });

  it('a `pending` vendor answer writes its outcome, opens no case and moves neither counter', async () => {
    const r = await run({}, { result: { status: 'pending' } });
    expect(r.proceed).toBe(false);
    expect(r.trace.at(-1)).toBe('outcome:credit_outcome:1=pending');
    expect(r.trace.some((t) => t.startsWith('credit-case-open'))).toBe(false);
    expect(r.svc.creditedCount).toBe(0);
    expect(r.svc.refusedCount).toBe(0);
  });

  it('NOT_SUCCEEDED is the vendor read flapping: its outcome is written as refused, then counted; below the third answer no case opens and refusedCount does not move', async () => {
    const r = await run({}, { result: { status: 'refused', reasonCode: 'NOT_SUCCEEDED' } });
    expect(r.proceed).toBe(false);
    expect(r.trace.slice(-3)).toEqual(['outcome:credit_outcome:1=refused', 'flap-read:credit_flap:1', 'flap-write:credit_flap:1:1=order-key-0001:credit:1']);
    expect(r.trace.some((t) => t.startsWith('credit-case-open'))).toBe(false);
    expect(r.svc.refusedCount).toBe(0);
    expect(r.svc.creditedCount).toBe(0);
  });

  it('the third NOT_SUCCEEDED answer for a key opens the credit case (reasonCode NOT_SUCCEEDED, this attempt, counted as a refusal); the second does not; attempt 2 counts its own', async () => {
    const second = await run({ flaps: 1 }, { result: { status: 'refused', reasonCode: 'NOT_SUCCEEDED' } });
    expect(second.trace.some((t) => t.startsWith('credit-case-open'))).toBe(false);
    expect(second.trace.at(-1)).toBe('flap-write:credit_flap:1:2=order-key-0001:credit:1');
    const third = await run({ flaps: 2 }, { result: { status: 'refused', reasonCode: 'NOT_SUCCEEDED' } });
    expect(third.proceed).toBe(false);
    expect(third.trace.slice(-5)).toEqual(['flap-write:credit_flap:1:3=order-key-0001:credit:1', 'begin', 'final:1=refused', 'credit-case-open:load_credit_refused:load-credit:tr_1:NOT_SUCCEEDED:1', 'commit']);
    expect(third.svc.refusedCount).toBe(1);
    const next = await run({ flaps: 0, credit: { status: 'resolved', attempt: 1 } }, { result: { status: 'refused', reasonCode: 'NOT_SUCCEEDED' } });
    expect(next.trace.some((t) => t.startsWith('credit-case-open'))).toBe(false);
    expect(next.trace.at(-1)).toBe('flap-write:credit_flap:2:1=order-key-0001:credit:2');
  });

  it('a provider outage on the credit call surfaces as the mapped DomainError, writes no outcome and no case', async () => {
    const raw = new FundingError('PROVIDER_UNAVAILABLE', 'vendor down');
    const r = await run({}, { error: raw });
    expect(r.error).not.toBe(raw);
    expect(r.error).toBeInstanceOf(DomainError);
    expect(r.error).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: 'Funding is temporarily unavailable; try again with the same key' });
    expect(r.trace.at(-1)).toBe('vendor-call:order-key-0001:credit:1');
    expect(r.svc.refusedCount).toBe(0);
  });
});

describe('creditMayHaveMoved reads every attempt on record, and no case (T-1999)', () => {
  const ANSWERS = {
    nothing: {}, credited: { outcomes: ['credited'] }, pending: { outcomes: ['pending'] }, refused: { outcomes: ['refused'] }, 'pending, then refused': { outcomes: ['pending', 'refused'], final: 'refused' },
    'turned down': { final: 'rejected' }, 'turned down, the key sent more than once': { repeat: true, final: 'rejected' }, 'refused, the key sent more than once': { repeat: true, outcomes: ['refused'], final: 'refused' },
    'pending, then turned down': { outcomes: ['pending'], final: 'rejected' }, 'credited beside a refusal': { outcomes: ['credited'], final: 'refused' }, 'credited beside a turned down request': { outcomes: ['credited'], final: 'rejected' },
    'refused, then credited': { outcomes: ['refused', 'credited'] }, 'pending, refused, then credited': { outcomes: ['pending', 'credited'], final: 'refused' }, 'refused for good, then credited': { outcomes: ['refused', 'credited'], final: 'refused' },
  } as const satisfies Record<string, { repeat?: true; outcomes?: readonly CreditOutcome[]; final?: CreditFinal }>;
  const MOVED = new Set<string>(['nothing', 'credited', 'pending', 'pending, then turned down', 'credited beside a refusal', 'credited beside a turned down request', 'turned down, the key sent more than once', 'refused, then credited', 'pending, refused, then credited', 'refused for good, then credited']);
  type Answer = keyof typeof ANSWERS;
  const read = async (attempts: readonly Answer[], caseOf?: { status: string; attempt: number }) => {
    const id = uuidv7();
    const a = { transferId: id, workflowId: `moved-${id}`, provider: 'p' };
    for (const [i, name] of attempts.entries()) {
      const how: { repeat?: true; outcomes?: readonly CreditOutcome[]; final?: CreditFinal } = ANSWERS[name];
      expect(await recordCreditBegan(db, { ...a, attempt: i + 1 })).toBe(true);
      if (how.repeat) expect(await recordCreditBegan(db, { ...a, attempt: i + 1 })).toBe(false);
      for (const outcome of how.outcomes ?? []) await recordCreditOutcome(db, { ...a, attempt: i + 1, outcome });
      if (how.final) await recordCreditFinal(db, { ...a, attempt: i + 1, final: how.final });
    }
    if (caseOf) await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'load_credit_refused', $2, 'high', $3, $4, $5)`, [uuidv7(NOW), `load-credit:${id}`, caseOf.status, { attempt: caseOf.attempt }, NOW]);
    return creditMayHaveMoved({ db, provider: 'p' }, { id, idempotencyKey: a.workflowId } as unknown as Transfer, 'ld_1');
  };

  it('no attempt: undefined', async () => {
    expect(await read([])).toBeUndefined();
  });

  it.each(Object.keys(ANSWERS) as Answer[])('an attempt answered "%s", first, between or last among refused ones, whatever the case', async (name) => {
    const expected = MOVED.has(name) ? 'ld_1' : undefined;
    for (const attempts of [[name], [name, 'refused', 'refused'], ['refused', name, 'refused'], ['refused', 'turned down', name]] as Answer[][]) {
      for (const c of [undefined, { status: 'open', attempt: 1 }, { status: 'investigating', attempt: 3 }, { status: 'resolved', attempt: 2 }]) expect(await read(attempts, c), `${attempts.join(' | ')} ${JSON.stringify(c)}`).toBe(expected);
    }
  });

  it('the final record of an attempt is written once', async () => {
    const id = uuidv7();
    const a = { transferId: id, workflowId: `final-${id}`, provider: 'p', attempt: 1 };
    await recordCreditFinal(db, { ...a, final: 'refused' });
    await recordCreditFinal(db, { ...a, final: 'rejected' });
    expect((await db.query(`select kind, seq, value from ops.workflow_marker where subject_id = $1`, [id])).rows).toEqual([{ kind: 'credit_final', seq: 1, value: 'refused' }]);
  });
});

// T-1996 (REQ-WAL-002, REQ-WAL-003, REQ-LED-001): a run may stop after any journal and before any state; whoever comes next (webhook, sweep, the
// member's retry, the release job) ends the load the same way, and the journals and the state always agree.
describe.each([
  ['a same-currency', undefined, { settled: { 'partner_settlement USD': 5_000n, 'wallet USD': -5_000n }, held: { 'partner_settlement USD': 5_000n, 'pending USD': -5_000n } }, 5_000n],
  ['a converted', 'ILS', { settled: { 'fee_income ILS': -139n, 'fx_position ILS': 18_500n, 'fx_position USD': -5_000n, 'partner_settlement USD': 5_000n, 'wallet ILS': -18_361n }, held: { 'fee_income ILS': -139n, 'fx_position ILS': 18_500n, 'fx_position USD': -5_000n, 'partner_settlement USD': 5_000n, 'pending ILS': -18_361n } }, 18_361n],
] as const)('%s load ends the same wherever a run stops (T-1996, TST-WAL-002, TST-WAL-003)', (_kind, into, BOOKED, credited) => {
  const MON = new Date('2026-11-09T09:00:00Z');
  const DUE = new Date('2026-11-12T09:00:00Z');
  const HOLD_UNTIL = '2026-11-12T09:00:00.000Z';
  type Status = 'succeeded' | 'on_hold' | 'failed' | 'processing';
  type Stop = { after: (key: string) => string } | { before: 'settled' | 'pending_hold' | 'pending' | 'failed' };
  let seq = 0;

  beforeAll(async () => {
    await app.services.rates.publishFromPort('USD/ILS', 3_700_000n, MON);
  });

  /** A database whose process ends right after the journal commits, or while the state is being written: nothing it does afterwards arrives. */
  const upTo = (key: string, stop?: Stop): Database => {
    let ended = false;
    const alive = () => {
      if (ended) throw new Error('process stopped');
    };
    return {
      query: (t, p) => (ended ? Promise.reject(new Error('process stopped')) : db.query(t, p)),
      transaction: async (fn) => {
        alive();
        let last = false;
        const out = await db.transaction((tx) => fn({
          query: (t, p) => {
            alive();
            if (stop && 'after' in stop && t.trimStart().startsWith('insert into ledger.journal ') && p?.[1] === stop.after(key)) last = true;
            if (stop && 'before' in stop && t.trimStart().startsWith('update ops.transfer set state') && p?.[1] === stop.before) {
              ended = true;
              alive();
            }
            return tx.query(t, p);
          },
        }));
        if (last) ended = true;
        alive();
        return out;
      },
    };
  };

  /** One new member's load, and what each process of the club runs on it. */
  const start = (method: 'card' | 'ach') => {
    seq += 1;
    const key = `t1996-${into ?? 'USD'}-${String(seq).padStart(4, '0')}`;
    const party = uuidv7(MON);
    const input: LoadInput = { payerPartyId: party, memberPartyId: party, method, amount: money(5_000n, 'USD'), paymentMethodId: method === 'ach' ? 'pm_bank' : 'pm_ok', ...(into ? { purse: into } : {}) };
    const vendor: { status: Status } = { status: method === 'ach' ? 'on_hold' : 'succeeded' };
    const answer = (l: VendorLoad): VendorLoad => {
      const { holdUntil: _h, failureCode: _f, ...rest } = l;
      return { ...rest, status: vendor.status, ...(vendor.status === 'on_hold' ? { holdUntil: HOLD_UNTIL } : {}), ...(vendor.status === 'failed' ? { failureCode: 'RETURNED' } : {}) };
    };
    const sim = host.simulators.funding;
    const port: FundingPort = { createLoad: async (i, k) => answer(await sim.createLoad(i, k)), getLoad: async (id) => answer(await sim.getLoad(id)), refund: (i, k) => sim.refund(i, k), getRefund: (id) => sim.getRefund(id), parseWebhook: (h, b) => sim.parseWebhook(h, b) };
    const service = (stop?: Stop, credit?: FundingCreditPort, through: (d: Database) => Database = (d) => d): LoadService => {
      const at = through(upTo(key, stop));
      const ledger = new PostgresLedger(at);
      return new LoadService({ db: at, port, ledger, accounts: new AccountService(at, ledger), transfers: new TransferService(at, 'US'), memberships: app.services.memberships, flags: app.services.flags, provider: 'simulator', rates: app.services.rates, markups: app.services.fx, ...(credit ? { credit } : {}) });
    };
    const row = async (): Promise<Transfer> => (await app.services.transfers.byKey(key))!;
    const run = (svc: LoadService, at = MON) => runLoad(svc, input, key, at);
    const hook = async (svc: LoadService, status: Status, at = DUE) => {
      vendor.status = status;
      const l = answer(await sim.getLoad((await svc.vendorLoadOf((await row()).id))!));
      return svc.applyWebhook({ provider: 'funding', eventId: `evt-${uuidv7()}`, receivedAt: at.toISOString(), signatureOk: true, payload: { load: { ...l, amount: USD_50 } } }, at);
    };
    const sweep = async (svc: LoadService, at = DUE) => {
      const t = await row();
      expect((await svc.stale(at, 0, 10_000)).map((x) => x.id)).toContain(t.id);
      return svc.applyVendorLoad((await svc.vendorLoadOf(t.id))!, at);
    };
    /** The release job: held loads whose date has come. */
    const release = async (svc: LoadService, at = DUE) => {
      const t = await row();
      return t.state === 'pending_hold' ? svc.release(t, at) : t;
    };
    /** The journals of the load by the part of the key after the workflow id. */
    const posted = async () => (await db.query<{ k: string }>(`select substr(idempotency_key, length($1) + 2) as k from ledger.journal where transfer_id = $2 order by k`, [key, (await row()).id])).rows.map((r) => r.k);
    const net = async () => Object.fromEntries((await db.query<{ k: string; n: string }>(`select a.type::text || ' ' || p.currency::text as k, sum(p.amount_minor)::text as n from ledger.posting p join ledger.account a on a.id = p.account_id join ledger.journal j on j.id = p.journal_id where j.transfer_id = $1 group by 1 having sum(p.amount_minor) <> 0 order by 1`, [(await row()).id])).rows.map((r) => [r.k, BigInt(r.n)]));
    const purse = async () => {
      const p = (await app.services.accounts.purses(party)).find((x) => x.currency === (into ?? 'USD'))!;
      return { available: p.available.minor, holds: p.holds.minor };
    };
    /** The cases that tell finance of a payment on a load that only fails from here (T-2159). */
    const told = async () => (await db.query<{ status: string; severity: string; payload: Record<string, unknown> }>(`select status, severity, payload from ops.case where kind = 'load_paid_after_failure' and dedupe_key = $1`, [`load-paid-after-failure:${(await row()).id}`])).rows;
    const expectEnd = async (end: 'settled' | 'failed', note: string) => {
      const t = await row();
      expect(t.state, note).toBe(end);
      expect(await net(), note).toEqual(end === 'settled' ? BOOKED.settled : {});
      expect(await purse(), note).toEqual({ available: end === 'settled' ? credited : 0n, holds: 0n });
      const keys = await posted();
      if (end === 'settled') {
        expect(keys, note).toEqual(method === 'card' ? ['settle'] : ['hold', 'release']);
        expect(t.journalId, note).toBe((await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [method === 'card' ? settleKey(key) : releaseKey(key)])).rows[0]!.id);
      } else {
        const first = keys.filter((k) => !k.includes(':'));
        expect(keys, note).toEqual(first.flatMap((k) => [k, `${k}:reversal`]).sort());
        expect(t.failureCode, note).toBe('RETURNED');
      }
      expect((await app.services.transfers.history(t.id)).filter((e) => e.to === end), note).toHaveLength(1);
    };
    return { key, party, vendor, service, row, run, hook, sweep, release, posted, net, purse, told, expectEnd };
  };
  type Load = ReturnType<typeof start>;
  const USD_50 = { minor: '5000', currency: 'USD' };
  const ends = (p: Promise<unknown>) => expect(p).rejects.toThrow('process stopped');

  /** Every point a run can stop at: how the load gets there, and where its row is then. */
  const POINTS: readonly { name: string; method: 'card' | 'ach'; state: string; posted: string[]; reach: (l: Load) => Promise<void> }[] = [
    { name: 'after the settle journal', method: 'card', state: 'submitted', posted: ['settle'], reach: (l) => ends(l.run(l.service({ after: settleKey }))) },
    { name: 'before the settled state', method: 'card', state: 'submitted', posted: ['settle'], reach: (l) => ends(l.run(l.service({ before: 'settled' }))) },
    { name: 'after the hold journal', method: 'ach', state: 'submitted', posted: ['hold'], reach: (l) => ends(l.run(l.service({ after: holdKey }))) },
    { name: 'before the held state', method: 'ach', state: 'submitted', posted: ['hold'], reach: (l) => ends(l.run(l.service({ before: 'pending_hold' }))) },
    { name: 'after the release journal', method: 'ach', state: 'pending_hold', posted: ['hold', 'release'], reach: async (l) => { await l.run(l.service()); await ends(l.release(l.service({ after: releaseKey }))); } },
    { name: 'before the pending state', method: 'ach', state: 'pending_hold', posted: ['hold', 'release'], reach: async (l) => { await l.run(l.service()); await ends(l.release(l.service({ before: 'pending' }))); } },
    { name: 'before a release settles', method: 'ach', state: 'pending', posted: ['hold', 'release'], reach: async (l) => { await l.run(l.service()); await ends(l.release(l.service({ before: 'settled' }))); } },
  ];
  const reversal = (of: (key: string) => string) => (key: string) => `${of(key)}:reversal`;
  /** The same for a failure, which may itself find a load whose journal is posted and whose row has not moved. */
  const FAILING: readonly { name: string; method: 'card' | 'ach'; state: string; posted: string[]; reach: (l: Load) => Promise<void> }[] = [
    ...(['submitted', 'pending_hold'] as const).flatMap((state) => [{ after: reversal(holdKey) }, { before: 'failed' as const }].map((stop) => ({
      name: `${'after' in stop ? 'after the reversal of the hold' : 'before the failed state'}, the row ${state}`, method: 'ach' as const, state, posted: ['hold', 'hold:reversal'],
      reach: async (l: Load) => {
        if (state === 'submitted') await ends(l.run(l.service({ after: holdKey })));
        else await l.run(l.service());
        await ends(l.hook(l.service(stop), 'failed'));
      },
    }))),
    ...[{ after: reversal(holdKey) }, { after: reversal(releaseKey) }, { before: 'failed' as const }].map((stop, i) => ({
      name: `${['after the reversal of the hold', 'after the reversal of the release', 'before the failed state'][i]!}, the release posted`, method: 'ach' as const, state: 'pending_hold',
      posted: i === 0 ? ['hold', 'hold:reversal', 'release'] : ['hold', 'hold:reversal', 'release', 'release:reversal'],
      reach: async (l: Load) => {
        await l.run(l.service());
        await ends(l.release(l.service({ after: releaseKey })));
        await ends(l.hook(l.service(stop), 'failed'));
      },
    })),
    ...[{ after: reversal(settleKey) }, { before: 'failed' as const }].map((stop) => ({
      name: `${'after' in stop ? 'after the reversal of the settle' : 'before the failed state'}, the settle posted`, method: 'card' as const, state: 'submitted', posted: ['settle', 'settle:reversal'],
      reach: async (l: Load) => {
        await ends(l.run(l.service({ after: settleKey })));
        await ends(l.hook(l.service(stop), 'failed'));
      },
    })),
  ];
  /** The three calls that may come next; the release job follows each, as it does every cycle. */
  const NEXT = {
    webhook: (l: Load, status: Status) => l.hook(l.service(), status),
    sweep: (l: Load, status: Status) => { l.vendor.status = status; return l.sweep(l.service()); },
    replay: (l: Load, status: Status) => { l.vendor.status = status; return l.run(l.service(), DUE); },
  };
  const at = async (point: (typeof POINTS)[number]) => {
    const l = start(point.method);
    await point.reach(l);
    expect((await l.row()).state).toBe(point.state);
    expect(await l.posted()).toEqual(point.posted);
    return l;
  };

  describe.each(POINTS)('stopped $name', (point) => {
    it.each(['succeeded', 'on_hold', 'failed'] as const)('the vendor then reads %s', async (status) => {
      for (const [how, next] of Object.entries(NEXT)) {
        const l = await at(point);
        await next(l, status);
        await l.release(l.service());
        await l.expectEnd(status === 'failed' ? 'failed' : 'settled', how);
      }
    });
  });

  describe.each(FAILING)('a failure stopped $name', (point) => {
    it('the next call ends it failed', async () => {
      for (const [how, next] of Object.entries(NEXT)) {
        const l = await at(point);
        await next(l, 'failed');
        await l.release(l.service());
        await l.expectEnd('failed', how);
      }
    });
    it('nothing is posted or settled on it meanwhile, whatever the vendor reads, and it still ends failed', async () => {
      const l = await at(point);
      const before = await l.posted();
      for (const status of ['succeeded', 'on_hold'] as const) {
        l.vendor.status = status;
        const t = await l.row();
        const again = t.state === 'pending_hold' ? l.service().release(t, DUE) : status === 'succeeded' ? l.hook(l.service(), status) : l.service().hold(t, HOLD_UNTIL, DUE);
        // Held or submitted, the load answers as it stands, and finance is told (T-2159, T-2232).
        await expect(again).resolves.toMatchObject({ state: point.state });
        expect(await l.told()).toHaveLength(1);
        expect((await l.row()).state).toBe(point.state);
        expect(await l.posted()).toEqual(before);
      }
      await l.hook(l.service(), 'failed');
      await l.expectEnd('failed', 'after the other answers');
    });
  });

  const stoppedAt = (name: string) => () => at(FAILING.find((f) => f.name === name)!);
  /** A release that began, then a failure that reversed its journals and stopped before the state. */
  const stoppedPending = async () => {
    const l = await at(POINTS.find((p) => p.name === 'before a release settles')!);
    await ends(l.hook(l.service({ before: 'failed' }), 'failed'));
    return l;
  };

  it.each([
    ['the settle reversed, the row submitted', 'submitted', stoppedAt('before the failed state, the settle posted')],
    ['the hold reversed, the row submitted', 'submitted', stoppedAt('before the failed state, the row submitted')],
    ['the hold reversed, the row pending_hold', 'pending_hold', stoppedAt('before the failed state, the row pending_hold')],
    ['the release reversed, the row pending', 'pending', stoppedPending],
  ] as const)('a reversed load the vendor reads as paid is one case for finance from the first sweep, and no sweep fails on it (T-2159): %s', async (_name, state, reach) => {
    const l = await reach();
    expect((await l.row()).state).toBe(state);
    const before = await l.posted();
    l.vendor.status = 'processing';
    await l.sweep(l.service()).catch(() => undefined);
    expect(await l.told()).toEqual([]);
    l.vendor.status = 'succeeded';
    for (let pass = 1; pass <= 3; pass += 1) {
      await expect(l.sweep(l.service()), `pass ${pass}`).resolves.toMatchObject({ state });
      expect(await l.told(), `pass ${pass}`).toMatchObject([{ status: 'open', severity: 'high', payload: { reason: 'journal_reversed', vendorStatus: 'succeeded', memberPartyId: l.party } }]);
    }
    expect(await l.posted()).toEqual(before);
    l.vendor.status = 'failed';
    await l.sweep(l.service());
    await l.expectEnd('failed', 'the next failure');
  });

  it('the release of a held load whose hold is reversed answers it as it stands while the vendor shows the money: one case, no journal, no credit; a failed read then fails it once (T-2232)', async () => {
    const l = await stoppedAt('before the failed state, the row pending_hold')();
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('funding_account', $1, 'simulator', $2)`, [l.party, `a:${l.party}`]);
    const credit = vi.fn(async () => ({ status: 'credited' as const }));
    const before = await l.posted();
    const row = await l.row();
    for (const status of ['succeeded', 'on_hold'] as const) {
      l.vendor.status = status;
      await expect(l.release(l.service(undefined, { creditWallet: credit })), status).resolves.toEqual(row);
    }
    expect(await l.row()).toEqual(row);
    expect(await l.told()).toMatchObject([{ status: 'open', payload: { reason: 'journal_reversed', vendorStatus: 'succeeded', memberPartyId: l.party } }]);
    expect(await l.posted()).toEqual(before);
    expect(credit).not.toHaveBeenCalled();
    l.vendor.status = 'failed';
    await l.release(l.service(undefined, { creditWallet: credit }));
    await l.release(l.service());
    await l.expectEnd('failed', 'the failed read');
    expect(credit).not.toHaveBeenCalled();
  });

  it('a load with nothing reversed opens no such case', async () => {
    const l = start('ach');
    await l.run(l.service());
    await l.sweep(l.service());
    l.vendor.status = 'succeeded';
    await l.release(l.service());
    expect(await l.told()).toEqual([]);
    await l.expectEnd('settled', 'released');
  });

  it('a hold posted and still not recorded is held first, then released on its date', async () => {
    const l = start('ach');
    await ends(l.run(l.service({ after: holdKey })));
    await l.hook(l.service(), 'succeeded', MON);
    expect(await l.row()).toMatchObject({ state: 'pending_hold', holdReleasesAt: HOLD_UNTIL });
    expect(await l.net()).toEqual(BOOKED.held);
    expect(await l.purse()).toEqual({ available: 0n, holds: credited });
    await l.release(l.service());
    await l.expectEnd('settled', 'released');
  });

  const enrol = (l: Load) => db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, convert_to($2::text, 'UTF8'), 'x', 'active', $3)`, [l.party, l.key, MON]);
  const close = (l: Load) => db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [l.party]);
  /** Runs the load up to its first journal: the row is submitted and linked, nothing is posted. */
  const unposted = async (l: Load, step: 'hold' | 'settle') => {
    const svc = l.service();
    vi.spyOn(svc, step).mockRejectedValue(new Error('not yet'));
    await expect(l.run(svc)).rejects.toThrow('not yet');
    expect((await l.row()).state).toBe('submitted');
    expect(await l.posted()).toEqual([]);
  };

  /** A failure that has read the load and not yet recorded it, while `other` runs to its end or to its stop. */
  const failWhile = async (l: Load, other: () => Promise<unknown>) => {
    const svc = l.service();
    const transfers = svc.closedRefundDeps.transfers;
    const real = transfers.apply.bind(transfers);
    let once = true;
    transfers.apply = async (...a: Parameters<typeof real>) => {
      if (once) {
        once = false;
        await other();
      }
      return real(...a);
    };
    await svc.fail(await l.row(), 'RETURNED', DUE);
    expect(once).toBe(false);
  };

  it.each([
    ['a hold posts and is recorded', 'ach', undefined],
    ['a hold posts and its run stops', 'ach', { after: holdKey }],
    ['a settle posts and its run stops', 'card', { after: settleKey }],
  ] as const)('a failure that looked before %s reverses it', async (_name, method, stop) => {
    const l = start(method);
    await unposted(l, method === 'ach' ? 'hold' : 'settle');
    await failWhile(l, async () => (stop ? ends(l.run(l.service(stop))) : l.run(l.service())));
    await l.expectEnd('failed', 'the failure');
  });

  it('a failure that looked before a release posts and its run stops reverses the hold, and that release posts nothing', async () => {
    const l = start('ach');
    await l.run(l.service());
    // The hold is reversed by then: no release posts behind it.
    await failWhile(l, () => expect(l.release(l.service({ after: releaseKey }))).resolves.toMatchObject({ state: 'pending_hold' }));
    await l.expectEnd('failed', 'the failure');
    expect(await l.posted()).toEqual(['hold', 'hold:reversal']);
  });

  it('a release that looked before a failure ran to its end posts nothing, whether or not its own run stops there', async () => {
    for (const stop of [undefined, { after: releaseKey }]) {
      const l = start('ach');
      await l.run(l.service());
      const svc = l.service(stop);
      const ledger = svc.closedRefundDeps.ledger;
      const real = ledger.post.bind(ledger);
      ledger.post = async (...a: Parameters<typeof real>) => {
        await l.hook(l.service(), 'failed');
        return real(...a);
      };
      await expect(l.release(svc)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      await l.expectEnd('failed', 'the failure');
      expect(await l.posted()).toEqual(['hold', 'hold:reversal']);
    }
  });

  it('a release posts only for a load that is still held and whose hold is not reversed, as the row and the journals are when it posts', async () => {
    for (const change of ['reversed', 'failed'] as const) {
      const l = start('ach');
      await l.run(l.service());
      const svc = l.service();
      const ledger = svc.closedRefundDeps.ledger;
      const real = ledger.post.bind(ledger);
      ledger.post = async (...a: Parameters<typeof real>) => {
        if (change === 'reversed') await ends(l.hook(l.service({ after: reversal(holdKey) }), 'failed'));
        else await db.query(`update ops.transfer set state = 'failed' where id = $1`, [(await l.row()).id]);
        return real(...a);
      };
      await expect(l.release(svc)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await l.posted()).not.toContain('release');
      if (change === 'failed') continue;
      await l.hook(l.service(), 'failed');
      await l.expectEnd('failed', 'the next failure');
    }
  });

  it.each([
    ['settled', 'settle', 'card', settleKey, 'submitted', false],
    ['settled by the run that finishes it', 'settle', 'card', settleKey, 'submitted', true],
    ['held', 'hold', 'ach', holdKey, 'submitted', false],
    ['pending', 'release_hold', 'ach', holdKey, 'pending_hold', false],
    ['settled by its release', 'settle', 'ach', holdKey, 'pending', false],
  ] as const)('no load is recorded %s once a failure reversed its journal, even one that stopped there', async (_name, event, method, first, stays, resumed) => {
    const l = start(method);
    if (stays !== 'submitted') await l.run(l.service());
    if (resumed) await ends(l.run(l.service({ after: first })));
    const svc = l.service();
    const transfers = svc.closedRefundDeps.transfers;
    const real = transfers.apply.bind(transfers);
    let met = false;
    transfers.apply = async (...a: Parameters<typeof real>) => {
      if (a[1] === event) {
        met = true;
        const status = l.vendor.status;
        await ends(l.hook(l.service({ after: reversal(first) }), 'failed'));
        l.vendor.status = status;
      }
      return real(...a);
    };
    await expect(stays === 'submitted' ? l.run(svc) : l.release(svc)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(met).toBe(true);
    expect((await l.row()).state).toBe(stays);
    await l.hook(l.service(), 'failed');
    await l.expectEnd('failed', 'the next failure');
  });

  it('a load whose journal a failure reversed asks the vendor for no credit', async () => {
    for (const point of [FAILING.find((f) => f.name === 'after the reversal of the settle, the settle posted')!, FAILING.find((f) => f.name === 'after the reversal of the hold, the row pending_hold')!]) {
      const l = await at(point);
      const credit = vi.fn(async () => ({ status: 'credited' as const }));
      const svc = l.service(undefined, { creditWallet: credit });
      await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('funding_account', $1, 'simulator', $2)`, [l.party, `a:${l.party}`]);
      l.vendor.status = 'succeeded';
      await expect(point.method === 'card' ? l.hook(svc, 'succeeded') : l.release(svc)).resolves.toMatchObject({ state: point.state });
      expect(credit).not.toHaveBeenCalled();
    }
  });

  /** A load up to its credit: the settle of a submitted card load, or the release of a held one, with a vendor that credits and counts. */
  const crediting = async (what: 'settle' | 'release') => {
    const l = start(what === 'settle' ? 'card' : 'ach');
    if (what === 'settle') await unposted(l, 'settle');
    else await l.run(l.service());
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('funding_account', $1, 'simulator', $2)`, [l.party, `a:${l.party}`]);
    l.vendor.status = 'succeeded';
    const id = (await l.row()).id;
    const asked: string[] = [];
    const vendor: FundingCreditPort = {
      creditWallet: async () => {
        asked.push((await app.services.transfers.get(id))!.state);
        return { status: 'credited' };
      },
    };
    const go = async (through?: (d: Database) => Database, port = vendor) => {
      const svc = l.service(undefined, port, through);
      const t = await l.row();
      return what === 'settle' ? svc.settle(t, { loadId: (await l.service().vendorLoadOf(id))!, method: 'card', amount: money(5_000n, 'USD'), status: 'succeeded' }, l.key, DUE) : svc.release(t, DUE);
    };
    const fail = async (through?: (d: Database) => Database) => l.service(undefined, vendor, through).fail(await l.row(), 'RETURNED', DUE);
    const returned = async () => (await db.query<{ payload: { stage: string } }>('select payload from ops.case where dedupe_key = $1', [`load-returned:${id}`])).rows.map((r) => r.payload.stage);
    const began = async () => (await db.query(`select 1 from ops.workflow_marker where kind = 'credit_began' and subject_id = $1`, [id])).rows.length;
    return { l, asked, vendor, go, fail, returned, began };
  };
  /** One load is made and ended per statement of a run, tens of them in one test. */
  const EACH_STATEMENT_MS = 60_000;
  /** Calls `at` before each statement the process sends, inside a transaction or not. */
  const eachStatement = (at: () => void) => (d: Database): Database => ({
    query: async (t, p) => { at(); return d.query(t, p); },
    transaction: (fn) => d.transaction((tx) => fn({ query: async (t, p) => { at(); return tx.query(t, p); } })),
  });
  /** Calls `at` before each statement or transaction the process sends on its own, where another process may run to its end. */
  const eachTurn = (at: () => Promise<void>) => (d: Database): Database => ({
    query: async (t, p) => { await at(); return d.query(t, p); },
    transaction: async (fn) => { await at(); return d.transaction(fn); },
  });
  const nth = (n: number, then: () => Promise<void>) => {
    let i = 0;
    return { at: async () => { i += 1; if (i === n) await then(); }, reached: () => i >= n };
  };

  describe.each(['settle', 'release'] as const)('the vendor credit of a %s and a failure take turns', { timeout: EACH_STATEMENT_MS }, (what) => {
    it('stopped before any statement, the next failure leaves one case for a credit that began and none for one that did not', async () => {
      let credited = 0;
      for (let n = 1; ; n += 1) {
        const c = await crediting(what);
        let i = 0;
        let over = false;
        const die = () => {
          i += 1;
          if (i === n) over = true;
          if (over) throw new Error('process stopped');
        };
        const [ran] = await Promise.allSettled([c.go(eachStatement(die))]);
        if (!over) {
          expect(ran!.status).toBe('fulfilled');
          break;
        }
        if (c.asked.length > 0) credited += 1;
        const began = await c.began();
        expect(began, `statement ${n}`).toBeGreaterThanOrEqual(c.asked.length);
        const [failed] = await Promise.allSettled([c.fail()]);
        // A run that had settled the load by then keeps it.
        const end = (await c.l.row()).state;
        expect(end, `statement ${n}`).toBe(failed!.status === 'fulfilled' ? 'failed' : 'settled');
        if (end === 'settled') continue;
        await c.l.expectEnd('failed', `statement ${n}`);
        expect(await c.returned(), `statement ${n}`).toEqual(began ? ['before_journal'] : []);
      }
      expect(credited).toBeGreaterThan(0);
    });

    it('a failure that runs to its end before any of its statements: the vendor is not asked afterwards, and a credit it made leaves one case', async () => {
      let refused = 0;
      let credited = 0;
      for (let n = 1; ; n += 1) {
        const c = await crediting(what);
        const turn = nth(n, async () => { await c.fail().catch(() => undefined); });
        const [ran] = await Promise.allSettled([c.go(eachTurn(turn.at))]);
        if (!turn.reached()) {
          expect(ran!.status).toBe('fulfilled');
          break;
        }
        expect(c.asked, `turn ${n}`).not.toContain('failed');
        const end = (await c.l.row()).state;
        await c.l.expectEnd(end as 'settled' | 'failed', `turn ${n}`);
        if (end === 'settled') continue;
        expect(await c.returned(), `turn ${n}`).toEqual(c.asked.length > 0 ? ['before_journal'] : []);
        if (c.asked.length > 0) credited += 1;
        else refused += 1;
      }
      expect(refused).toBeGreaterThan(0);
      expect(credited).toBeGreaterThan(0);
    });

    it('the case carries the stage the load had under its lock (T-2159): settled after the failure read it is after_release, the failure first is before_journal', async () => {
      const c = await crediting(what);
      const svc = c.l.service(undefined, c.vendor);
      const transfers = svc.closedRefundDeps.transfers;
      const real = transfers.get.bind(transfers);
      let once = true;
      transfers.get = async (...a: Parameters<typeof real>) => {
        const read = await real(...a);
        if (once) {
          once = false;
          await c.go();
        }
        return read;
      };
      await expect(svc.fail(await c.l.row(), 'RETURNED', DUE)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(once).toBe(false);
      await c.l.expectEnd('settled', 'the settle');
      expect(await c.returned()).toEqual(['after_release']);

      const d = await crediting(what);
      const lost: FundingCreditPort = { creditWallet: async (i, k) => { await d.vendor.creditWallet(i, k); throw new Error('process stopped'); } };
      await expect(d.go(undefined, lost)).rejects.toThrow('process stopped');
      await d.fail();
      await d.l.expectEnd('failed', 'the failure');
      expect(await d.returned()).toEqual(['before_journal']);
    });

    it('a failure that runs while the vendor answers leaves one case, and the journal is refused', async () => {
      const c = await crediting(what);
      const slow: FundingCreditPort = { creditWallet: async (i, k) => { const r = await c.vendor.creditWallet(i, k); await c.fail(); return r; } };
      await expect(c.go(undefined, slow)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      await c.l.expectEnd('failed', 'the failure');
      expect(await c.returned()).toEqual(['before_journal']);
      await expect(c.fail()).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await c.returned()).toEqual(['before_journal']);
    });

    it('a credit that begins, and stops once the vendor credited, before any statement of a failure is in its one case', async () => {
      let credited = 0;
      for (let n = 1; ; n += 1) {
        const c = await crediting(what);
        const lost: FundingCreditPort = { creditWallet: async (i, k) => { await c.vendor.creditWallet(i, k); throw new Error('process stopped'); } };
        const turn = nth(n, async () => { await c.go(undefined, lost).catch(() => undefined); });
        await c.fail(eachTurn(turn.at));
        if (!turn.reached()) break;
        await c.l.expectEnd('failed', `turn ${n}`);
        expect(c.asked, `turn ${n}`).not.toContain('failed');
        expect(await c.returned(), `turn ${n}`).toEqual(c.asked.length > 0 ? ['before_journal'] : []);
        if (c.asked.length > 0) credited += 1;
      }
      expect(credited).toBeGreaterThan(1);
    });
  });

  it('a settle whose journal another run posted and a failure reversed, both stopping there, asks the vendor for no credit after that', { timeout: EACH_STATEMENT_MS }, async () => {
    let refused = 0;
    for (let n = 1; ; n += 1) {
      const c = await crediting('settle');
      let asked = 0;
      const turn = nth(n, async () => {
        if ((await c.l.posted()).length > 0) return;
        asked = c.asked.length;
        await ends(c.l.run(c.l.service({ after: settleKey }), DUE));
        await ends(c.l.hook(c.l.service({ after: reversal(settleKey) }), 'failed'));
        c.l.vendor.status = 'succeeded';
        if (asked === 0) refused += 1;
      });
      const [ran] = await Promise.allSettled([c.go(eachTurn(turn.at))]);
      if (!turn.reached()) break;
      const row = await c.l.row();
      if (row.state === 'settled') continue;
      // A run that meets the reversal at its look answers the load as it stands; one that meets it later is refused. Neither settles it.
      expect(ran!.status === 'fulfilled' ? ran!.value : ran!.reason, `turn ${n}`).toMatchObject(ran!.status === 'fulfilled' ? { state: 'submitted' } : { code: 'IDEMPOTENCY_CONFLICT' });
      expect(c.asked.length, `turn ${n}`).toBe(asked);
      await c.fail();
      await c.l.expectEnd('failed', `turn ${n}`);
    }
    expect(refused).toBeGreaterThan(1);
  });

  it('a load refused for a closed member is not credited by a run that read the member open', async () => {
    const c = await crediting('settle');
    await enrol(c.l);
    // The refusal books the money to suspense between that run's look and its credit.
    let once = true;
    const svc = c.l.service(undefined, c.vendor, (d) => ({
      query: async (t, p) => {
        const r = await d.query<never>(t, p);
        if (once && t.includes("entity_type = 'funding_account'")) {
          once = false;
          await close(c.l);
          await c.l.service(undefined, c.vendor).hold(await c.l.row(), HOLD_UNTIL, DUE);
        }
        return r;
      },
      transaction: (fn) => d.transaction(fn),
    }));
    await expect(svc.settle(await c.l.row(), { loadId: (await svc.vendorLoadOf((await c.l.row()).id))!, method: 'card', amount: money(5_000n, 'USD'), status: 'succeeded' }, c.l.key, DUE)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await c.l.posted()).toEqual(['closed']);
    expect(c.asked).toEqual([]);
    expect(await c.began()).toBe(0);
  });

  it('a release of a load whose hold is reversed is refused for a closed member as for an open one: nothing is booked to suspense and nothing is refunded', async () => {
    const l = await at(FAILING.find((f) => f.name === 'after the reversal of the hold, the row pending_hold')!);
    await enrol(l);
    await close(l);
    l.vendor.status = 'succeeded';
    await expect(l.release(l.service())).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'The hold was already reversed' });
    expect(await l.posted()).toEqual(['hold', 'hold:reversal']);
    await l.hook(l.service(), 'failed');
    await l.expectEnd('failed', 'the next failure');
  });

  it('a failure and a settled load: the settled one stands, with nothing reversed', async () => {
    const l = start('card');
    await ends(l.run(l.service({ after: settleKey })));
    const svc = l.service();
    const ledger = svc.closedRefundDeps.ledger;
    const real = ledger.reverse.bind(ledger);
    ledger.reverse = async (...a: Parameters<typeof real>) => {
      await l.run(l.service(), DUE);
      return real(...a);
    };
    await expect(svc.fail(await l.row(), 'RETURNED', DUE)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await l.expectEnd('settled', 'the settle');
  });

  it('a return of a load whose journal was corrected under another key posts nothing more (T-1998)', async () => {
    // A settled load, by card and by a released hold: the return is for a person.
    for (const method of ['card', 'ach'] as const) {
      const l = start(method);
      await l.run(l.service());
      if (method === 'ach') {
        l.vendor.status = 'succeeded';
        await l.release(l.service());
      }
      await l.expectEnd('settled', method);
      const t = await l.row();
      for (const step of method === 'card' ? [settleKey] : [releaseKey, holdKey]) {
        const id = (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [step(l.key)])).rows[0]!.id;
        await app.services.ledger.reverse(id, `approval-${step(l.key)}:reverse`);
      }
      const keys = await l.posted();
      l.vendor.status = 'failed';
      const svc = l.service();
      const loadId = (await svc.vendorLoadOf(t.id))!;
      for (let i = 0; i < 2; i += 1) expect((await svc.applyVendorLoad(loadId, DUE))!.state).toBe('settled');
      await expect(svc.fail(t, 'RETURNED', DUE)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await l.posted()).toEqual(keys);
      expect(await l.net()).toEqual({});
      expect(await l.purse()).toEqual({ available: 0n, holds: 0n });
      expect((await db.query<{ kind: string }>(`select kind from ops.case where dedupe_key = $1`, [`load-returned:${t.id}`])).rows).toEqual([{ kind: 'load_returned_after_release' }]);
    }
    // A load still held: the failure is recorded over the correction.
    const h = start('ach');
    await h.run(h.service());
    await app.services.ledger.reverse((await h.row()).journalId!, `approval-${h.key}:reverse`);
    await h.hook(h.service(), 'failed');
    expect(await h.row()).toMatchObject({ state: 'failed', failureCode: 'RETURNED' });
    expect(await h.posted()).toHaveLength(2);
    expect(await h.net()).toEqual({});
  });

  it('a suspense booking of a load refused MEMBER_CLOSED stays when a return that looked before it is recorded after it', async () => {
    const l = start('ach');
    await enrol(l);
    await unposted(l, 'hold');
    await close(l);
    await l.run(l.service());
    expect(await l.posted()).toEqual(['closed']);
    const svc = l.service();
    const ledger = svc.closedRefundDeps.ledger;
    const real = ledger.reverse.bind(ledger);
    let once = true;
    ledger.reverse = async (...a: Parameters<typeof real>) => {
      if (once) await l.service().fail(await l.row(), 'MEMBER_CLOSED', DUE);
      once = false;
      return real(...a);
    };
    await expect(svc.fail(await l.row(), 'RETURNED', DUE)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await l.row()).toMatchObject({ state: 'failed', failureCode: 'MEMBER_CLOSED' });
    expect(await l.posted()).toEqual(['closed']);
  });

  it('a journal posted before the member closed is finished, not refused: no suspense booking, no refund', async () => {
    for (const [method, stop] of [['card', { after: settleKey }], ['ach', { after: releaseKey }]] as const) {
      const l = start(method);
      await enrol(l);
      if (method === 'ach') await l.run(l.service());
      await ends(method === 'ach' ? l.release(l.service(stop)) : l.run(l.service(stop)));
      await close(l);
      const refund = vi.spyOn(host.simulators.funding, 'refund');
      l.vendor.status = 'succeeded';
      if (method === 'ach') await l.release(l.service());
      else await l.hook(l.service(), 'succeeded');
      expect(refund).not.toHaveBeenCalled();
      refund.mockRestore();
      await l.expectEnd('settled', method);
      expect((await db.query(`select 1 from ops.case where dedupe_key like '%' || $1`, [(await l.row()).id])).rows).toEqual([]);
    }
  });
});

describe('GET /loads/{id}: a member reads their own load (T-2158, TST-WAL-002, TST-WAL-003)', () => {
  const at = (ms: number) => new Date(NOW.getTime() + ms);
  const read = (id: string, o: { now?: Date; token?: string; app?: App } = {}) =>
    dispatch(o.app ?? app, { method: 'GET', url: `/v1/loads/${id}`, headers: { authorization: `Bearer ${o.token ?? access}` }, rawBody: '', now: o.now ?? NOW });
  const vendor = () => host.simulators.funding;
  const secret = 'pi_secret_of_a_read_1c9d';
  let n = 0;
  let other = '';

  beforeAll(async () => {
    const s = app.services;
    const started = await s.otp.start({ phone: '+12125550188', locale: 'en' });
    const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-read', deviceName: 'Noa' });
    const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-read', deviceName: 'Noa', response: await device.register(r1.options!) });
    other = r2.tokens!.accessToken;
  });
  afterEach(() => vi.restoreAllMocks());

  /** A card load the vendor left waiting: submitted and linked. `says` is what the vendor answers on the next read. */
  const waiting = async () => {
    const real = vendor().createLoad.bind(vendor());
    const create = vi.spyOn(vendor(), 'createLoad').mockImplementationOnce(async (i, k) => ({ ...(await real(i, k)), status: 'requires_action', clientSecret: secret }));
    const key = `load-read-${++n}-key`;
    const posted = (await load({ method: 'card' }, key)).body as LoadView;
    create.mockRestore();
    expect(posted).toMatchObject({ state: 'requires_action', clientSecret: secret });
    const says: Partial<VendorLoad> = { status: 'processing' };
    // The simulator's own read, so a second spy in one test never calls the first.
    const realGet = (Object.getPrototypeOf(vendor()) as FundingSimulator).getLoad.bind(vendor());
    const asked = vi.spyOn(vendor(), 'getLoad').mockImplementation(async (id) => ({ ...(await realGet(id)), ...says }));
    return { id: posted.id, key, says, asked };
  };

  it('a settled, a held and a declined load answer the Load that POST /loads answered, with no step-up and no key, and the vendor is not asked', async () => {
    for (const [body, key] of [
      [{}, 'load-read-settled'],
      [{ method: 'ach', paymentMethodId: 'pm_bank' }, 'load-read-held'],
      [{ paymentMethodId: 'pm_declined' }, 'load-read-declined'],
    ] as const) {
      const posted = (await load(body, key)).body as LoadView;
      const asked = vi.spyOn(vendor(), 'getLoad');
      const r = await read(posted.id);
      expect(r.status).toBe(200);
      expect(r.body).toEqual(posted);
      expect(asked).not.toHaveBeenCalled();
      asked.mockRestore();
    }
  });

  it('a load not yet sent answers created, and one whose request got no answer answers processing: the vendor is not asked', async () => {
    const t = await app.services.transfers.create({ idempotencyKey: 'load-read-created', kind: 'load', fromPartyId: member, toPartyId: member, amount: money(10_000n, 'USD') }, NOW);
    expect((await read(t.id)).body).toEqual({ id: t.id, state: 'created', amount: USD_100 });
    await load({ paymentMethodId: 'pm_outage' }, 'load-read-unlinked');
    const unlinked = (await app.services.transfers.byKey('load-read-unlinked'))!;
    const asked = vi.spyOn(vendor(), 'getLoad');
    const found = vi.spyOn(vendor(), 'findLoad');
    expect((await read(unlinked.id)).body).toEqual({ id: unlinked.id, state: 'processing', amount: USD_100 });
    expect(asked).not.toHaveBeenCalled();
    expect(found).not.toHaveBeenCalled();
  });

  it('another member\'s id, a load someone else made for the member, a send, a deposit, an unknown id and a malformed id are all 404, and the vendor is not asked', async () => {
    const w = await waiting();
    const make = (kind: 'p2p' | 'load' | 'deposit', from: string, key: string) =>
      app.services.transfers.create({ idempotencyKey: key, kind, fromPartyId: from, toPartyId: member, amount: money(100n, 'USD') }, NOW);
    const send = await make('p2p', member, 'load-read-a-send');
    const forMe = await make('load', uuidv7(NOW), 'load-read-for-me');
    const deposit = await make('deposit', member, 'load-read-deposit');
    expect((await read(w.id, { token: other })).body).toMatchObject({ status: 404, code: 'NOT_FOUND' });
    for (const id of [send.id, forMe.id, deposit.id, uuidv7(NOW), 'not-a-uuid']) expect((await read(id)).body, id).toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(w.asked).not.toHaveBeenCalled();
  });

  it('a waiting load is asked about and moved: requires_action carries no client secret; succeeded settles with one journal; failed and on_hold follow', async () => {
    const w = await waiting();
    w.says.status = 'requires_action';
    w.says.clientSecret = secret;
    const first = await read(w.id);
    expect(first.body).toEqual({ id: w.id, state: 'requires_action', amount: USD_100 });
    expect(JSON.stringify(first.body)).not.toContain(secret);
    const before = await available();
    w.says.status = 'succeeded';
    expect((await read(w.id, { now: at(10_000) })).body).toEqual({ id: w.id, state: 'settled', amount: USD_100 });
    expect((await read(w.id, { now: at(20_000) })).body).toEqual({ id: w.id, state: 'settled', amount: USD_100 });
    expect(w.asked).toHaveBeenCalledTimes(2);
    expect(await journals(w.key)).toBe(1);
    expect(await available()).toBe(before + 10_000n);

    const f = await waiting();
    f.says.status = 'failed';
    expect((await read(f.id)).body).toEqual({ id: f.id, state: 'failed', amount: USD_100 });
    const h = await waiting();
    h.says.status = 'on_hold';
    h.says.holdUntil = '2026-11-05T09:00:00.000Z';
    expect((await read(h.id)).body).toEqual({ id: h.id, state: 'on_hold', amount: USD_100, holdUntil: '2026-11-05' });
  });

  it('ten reads in a second ask the vendor once, together or one by one; it is asked again 10 seconds after the last ask', async () => {
    const together = await waiting();
    const all = await Promise.all(Array.from({ length: 10 }, (_, i) => read(together.id, { now: at(i * 100) })));
    expect(all.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(together.asked).toHaveBeenCalledTimes(1);
    together.asked.mockRestore();

    const w = await waiting();
    for (let i = 0; i < 10; i += 1) expect((await read(w.id, { now: at(i * 100) })).body).toMatchObject({ state: 'processing' });
    expect((await read(w.id, { now: at(9_999) })).status).toBe(200);
    expect(w.asked).toHaveBeenCalledTimes(1);
    await read(w.id, { now: at(10_000) });
    expect(w.asked).toHaveBeenCalledTimes(2);
  });

  it('when the vendor is down, does not know the load or answers another amount, the stored state is answered and nothing moves', async () => {
    for (const answer of [
      () => Promise.reject(new FundingError('PROVIDER_UNAVAILABLE', 'down')),
      () => Promise.reject(new FundingError('UNKNOWN_LOAD', 'gone')),
      () => Promise.resolve({ loadId: 'vl_x', method: 'card' as const, status: 'succeeded' as const, amount: money(1n, 'USD') }),
    ]) {
      const w = await waiting();
      const loadId = (await vendorLoadOf(w.id))!;
      w.asked.mockImplementation(async () => ({ ...(await answer()), loadId }));
      const r = await read(w.id);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ id: w.id, state: 'processing', amount: USD_100 });
      expect(await app.services.transfers.get(w.id)).toMatchObject({ state: 'submitted' });
      expect(await journals(w.key)).toBe(0);
      w.asked.mockRestore();
    }
  });

  it('with wallet.enabled off a load made before is still followed', async () => {
    const w = await waiting();
    const off = createApp({ db, registry: host.registry, market: 'US', signingKey, identity: app.services.identity, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags() });
    w.says.status = 'succeeded';
    const r = await read(w.id, { app: off });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id: w.id, state: 'settled', amount: USD_100 });
  });
});

describe('a load names its member by a uuid (T-2385, TST-WAL-002)', () => {
  it('a text that is no uuid is 422 on memberPartyId, for every method, with no transfer and an unspent quote', async () => {
    await app.services.rates.publishFromPort('USD/ILS', 3_700_000n, NOW);
    const fx = createApp({ db, registry: host.registry, market: 'US', signingKey, identity: app.services.identity, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'fx.enabled': true }) }).services.fx;
    const { quoteId } = await fx.quote(member, { from: USD_100, to: 'ILS', memberPartyId: member }, 'q-no-uuid', NOW);
    const cases: Record<string, Record<string, unknown>> = {
      text: { memberPartyId: 'not-an-id', quoteId, purseCurrency: 'ILS' },
      padded: { memberPartyId: `${member} `, quoteId, purseCurrency: 'ILS' },
      number: { memberPartyId: 7 },
      missing: { memberPartyId: undefined },
      hosted: { memberPartyId: 'not-an-id', method: 'hosted', consent: true },
    };
    for (const [name, body] of Object.entries(cases)) {
      const res = await load(body, `load-no-uuid-${name}`);
      expect(res.status, name).toBe(422);
      expect(res.body, name).toMatchObject({ code: 'VALIDATION_FAILED', field: 'memberPartyId' });
      expect(await app.services.transfers.byKey(`load-no-uuid-${name}`), name).toBeUndefined();
    }
    expect((await db.query<{ spent_key: string | null }>('select spent_key from ops.fx_quote where id = $1', [quoteId])).rows[0]).toEqual({ spent_key: null });
  });
});
