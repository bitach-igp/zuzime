// Closure (T-0504, REQ-WAL-005) end to end over the funding simulator. TST-WAL-005: closing with $30
// initiates a refund to the funder's source through FundingPort.refund and the close completes only
// after the refund journal posts; a zero balance closes at once. Also: holds and an overdrawn purse
// block; a refused refund blocks with the reason; a pending refund closes on the next read once the
// vendor confirms; money with no load behind it waits on a payout; a closed account no longer signs in.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, Secret, toWire, uuidv7 } from '@zuz/domain';
import { FederatedIdPError, FundingError, fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createPiiCipher } from '../crypto/pii.ts';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { refundKey, refundSettleKey, type ClosureView } from './closure.ts';
import { linkRef, refOf } from '../ops/external-ref.ts';
import { holdKey, releaseKey, settleKey } from '../transfers/journal-keys.ts';
import { runLoad } from './loads.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { ErasureService } from '../identity/erasure.ts';
import { SocialTokenRevoker } from '../auth/social.ts';
import { mendClosures } from './closure-mend.ts';
import { LedgerCorrections } from '../approvals/ledger-correction.ts';
import { approvalsAsGiven } from '../test-approvals.ts';
import { StaffIdpLinks } from '../institutions/staff-idp-link.ts';
import { ClosureRefunds } from '../admin/closure-refunds.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-02T09:00:00Z');

interface Member {
  partyId: string;
  access: string;
  stepUp: string;
  device: SimPasskeyDevice;
}

async function register(phone: string): Promise<Member> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Dana' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Dana', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  return { partyId: principal.partyId, access, stepUp, device };
}

const close = (m: Member, key = 'closure-1', at = NOW) => dispatch(app, { method: 'POST', url: '/v1/me/closure', headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': key, 'x-step-up': m.stepUp }, rawBody: '', now: at });
const status = (m: Member) => dispatch(app, { method: 'GET', url: '/v1/me/closure', headers: { authorization: `Bearer ${m.access}` }, rawBody: '', now: NOW });
const load = (m: Member, minor: bigint, pm = 'pm_ok', key = `load-${m.partyId}-${minor}-${pm}`) => runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(minor, 'USD'), paymentMethodId: pm }, key, NOW);
const usd = async (partyId: string) => (await app.services.accounts.purses(partyId)).find((p) => p.currency === 'USD')!;
/** Moves a purse's cached balance as a card spend or an incoming transfer would (the cache row may not exist yet). */
const bump = (accountId: string, delta: bigint) => db.query(`insert into ops.account_balance (account_id, balance_minor) values ($1, $2) on conflict (account_id) do update set balance_minor = ops.account_balance.balance_minor + excluded.balance_minor`, [accountId, delta.toString()]);
const journals = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [key])).rows[0]!.n;

const mainPii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  app = approvalsAsGiven(createApp({ db, registry: host.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true }), pii: mainPii, identity: new PostgresIdentityRepository(db, mainPii) }));
}, 60_000);
afterAll(async () => db.close());

describe('TST-WAL-005', () => {
  // A case that fails must not leave a spy on the provider for the next to wrap.
  afterEach(() => void vi.restoreAllMocks());

  it('closing with $30 refunds it to the source of the load and closes only once the refund journal posts', async () => {
    const m = await register('+12125550201');
    const l = await load(m, 3_000n);
    expect((await usd(m.partyId)).available.minor).toBe(3_000n);
    expect((await close(m, 'x')).status).toBe(422); // the key is required
    expect((await dispatch(app, { method: 'POST', url: '/v1/me/closure', headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': 'closure-nostep' }, rawBody: '', now: NOW })).body).toMatchObject({ code: 'STEP_UP_REQUIRED' });

    const r = await close(m);
    expect(r.status).toBe(200);
    const view = r.body as ClosureView;
    expect(view).toMatchObject({ state: 'closed', closedAt: NOW.toISOString(), balances: [{ currency: 'USD', available: { minor: '0' } }, { currency: 'ILS', available: { minor: '0' } }], refunds: [{ amount: { minor: '3000', currency: 'USD' }, state: 'settled' }] });
    const key = refundKey(m.partyId, l.transfer.id);
    const refund = (await app.services.transfers.byKey(key))!;
    expect(refund).toMatchObject({ kind: 'refund', state: 'settled', fromPartyId: m.partyId, amount: money(3_000n, 'USD') });
    expect((await app.services.transfers.history(refund.id)).map((e) => e.to)).toEqual(['created', 'submitted', 'settled']);
    const sides = (await db.query<{ type: string; amount_minor: string }>(`select a.type::text, p.amount_minor::text from ledger.posting p join ledger.account a on a.id = p.account_id where p.journal_id = $1 order by a.type::text`, [refund.journalId])).rows;
    expect(sides).toEqual([
      { type: 'partner_settlement', amount_minor: '-3000' },
      { type: 'pending', amount_minor: '3000' },
    ]);
    expect(await journals(refundSettleKey(key))).toBe(1);
    const vendorLoad = (await app.services.loads.vendorLoadOf(l.transfer.id))!;
    const vendorRefund = (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [refund.id])).rows[0]!.external_id;
    expect(await host.simulators.funding.getRefund(vendorRefund)).toMatchObject({ loadId: vendorLoad, amount: money(3_000n, 'USD'), status: 'succeeded' });
    expect((await app.services.identity.findUser(m.partyId))!.status).toBe('closed');
    expect((await db.query<{ n: number }>(`select count(*)::int as n from audit.entry where action = 'account.closed' and subject = $1`, [m.partyId])).rows[0]).toEqual({ n: 1 });

    // Idempotent: the same call, and a read, report closed without a second refund.
    expect(await app.services.closure.close(m.partyId, NOW)).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
    expect(await app.services.closure.status(m.partyId, NOW)).toMatchObject({ state: 'closed' });
    expect(await journals(refundSettleKey(key))).toBe(1);
    // The closed account no longer signs in: the passkey ceremony is refused at verification.
    const a1 = await app.services.passkeys.authenticate({ deviceId: 'iphone-1' });
    await expect(app.services.passkeys.authenticate({ deviceId: 'iphone-1', response: await m.device.authenticate(a1.options!) })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('a zero balance closes at once, with no refund', async () => {
    const m = await register('+12125550202');
    expect((await status(m)).body).toMatchObject({ state: 'open', refunds: [] });
    const r = await close(m);
    expect(r.body).toMatchObject({ state: 'closed', refunds: [] });
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ops.transfer where kind = 'refund' and from_party_id = $1`, [m.partyId])).rows[0]).toEqual({ n: 0 });
  });

  it('refunds newest load first and only up to what each gave; spent money comes back across loads', async () => {
    const m = await register('+12125550203');
    const a = await load(m, 10_000n, 'pm_ok', 'closure-multi-a');
    const b = await load(m, 2_000n, 'pm_ok', 'closure-multi-b');
    // Spent $9,500 on a card: the ledger shows $2,500 left.
    const wallet = (await usd(m.partyId)).id;
    await bump(wallet, 9_500n);
    expect((await usd(m.partyId)).available.minor).toBe(2_500n);
    const r = (await close(m)).body as ClosureView;
    expect(r.state).toBe('closed');
    const rb = (await app.services.transfers.byKey(refundKey(m.partyId, b.transfer.id)))!;
    const ra = (await app.services.transfers.byKey(refundKey(m.partyId, a.transfer.id)))!;
    expect(rb).toMatchObject({ state: 'settled', amount: money(2_000n, 'USD') });
    expect(ra).toMatchObject({ state: 'settled', amount: money(500n, 'USD') });
    expect((await usd(m.partyId)).available.minor).toBe(0n);
  });

  it('holds and an overdrawn purse block the closure; a disabled auto-reload rule is left off', async () => {
    const m = await register('+12125550204');
    await load(m, 1_000n);
    const purse = await usd(m.partyId);
    await app.services.autoReload.set(m.partyId, purse.id, { threshold: { minor: '5000', currency: 'USD' }, target: { minor: '20000', currency: 'USD' }, method: 'card', paymentMethodId: 'pm_ok' }, NOW);
    const pending = await app.services.accounts.memberAccount(m.partyId, 'pending', 'USD');
    await bump(pending, -400n);
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'HOLDS_OUTSTANDING', refunds: [] });
    await bump(pending, 400n);
    await bump(purse.id, 1_500n);
    expect((await usd(m.partyId)).available.minor).toBe(-500n);
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'OVERDRAWN', refunds: [] });
    expect((await app.services.identity.findUser(m.partyId))!.status).toBe('active');
    expect((await app.services.autoReload.byAccount(purse.id))!.enabled).toBe(true);
    await bump(purse.id, -1_500n);
    expect((await close(m)).body).toMatchObject({ state: 'closed' });
    expect((await app.services.autoReload.byAccount(purse.id))!.enabled).toBe(false);
  });

  it('a refund the vendor refuses blocks the closure with the failure; money with no load behind it waits on a payout', async () => {
    const m = await register('+12125550205');
    await load(m, 2_000n, 'pm_norefund');
    const r = (await close(m)).body as ClosureView;
    expect(r).toMatchObject({ state: 'blocked', blockedReason: 'REFUND_FAILED', refunds: [{ amount: { minor: '2000' }, state: 'failed', failureCode: 'REFUND_REFUSED' }] });
    expect((await usd(m.partyId)).available.minor).toBe(2_000n);
    expect((await app.services.identity.findUser(m.partyId))!.status).toBe('active');
    // Asked again: the failed refund is final for that load, nothing else to try.
    expect((await close(m)).body).toMatchObject({ state: 'blocked', refunds: [{ state: 'failed' }] });
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ops.transfer where kind = 'refund' and from_party_id = $1`, [m.partyId])).rows[0]).toEqual({ n: 1 });

    const p = await register('+12125550206');
    // Money that arrived without a load (a transfer in): nothing to refund against.
    const wallet = (await usd(p.partyId)).id;
    await bump(wallet, -700n);
    expect((await close(p)).body).toMatchObject({ state: 'blocked', blockedReason: 'NO_REFUND_SOURCE', refunds: [] });
  });

  it('a refund the vendor takes time over leaves the closure refunding; the next read settles it and closes', async () => {
    const m = await register('+12125550207');
    await load(m, 4_500n, 'pm_slowrefund');
    const r = (await close(m)).body as ClosureView;
    expect(r).toMatchObject({ state: 'refunding', refunds: [{ amount: { minor: '4500' }, state: 'pending' }] });
    expect(await usd(m.partyId)).toMatchObject({ available: { minor: 0n }, holds: { minor: 4_500n } });
    expect((await status(m)).body).toMatchObject({ state: 'refunding' });
    expect((await close(m)).body).toMatchObject({ state: 'refunding', refunds: [{ state: 'pending' }] });
    const refundId = (await db.query<{ external_id: string }>(`select x.external_id from ops.external_ref x join ops.transfer t on t.id = x.entity_id where x.entity_type = 'refund' and t.from_party_id = $1`, [m.partyId])).rows[0]!.external_id;
    host.simulators.funding.settleRefund(refundId);
    const done = (await status(m)).body as ClosureView;
    expect(done).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
    expect((await usd(m.partyId)).available.minor).toBe(0n);
    expect((await app.services.identity.findUser(m.partyId))!.status).toBe('closed');
    expect(uuidv7(NOW)).toBeTruthy();
  });

  /** A payout with nothing posted for it yet: the member's money is all still in the wallet. */
  const openPayout = (partyId: string) => app.services.transfers.create({ idempotencyKey: `open-payout-${partyId}`, kind: 'payout', fromPartyId: partyId, amount: money(100n, 'ILS') }, NOW);

  it('a payout with no final state refuses the closure with nothing written; once it is cancelled the account closes (T-1925)', async () => {
    const m = await register('+12125559911');
    await load(m, 3_000n);
    const purse = await usd(m.partyId);
    await app.services.autoReload.set(m.partyId, purse.id, { threshold: { minor: '1000', currency: 'USD' }, target: { minor: '2000', currency: 'USD' }, method: 'card', paymentMethodId: 'pm_ok' }, NOW);
    const payout = await openPayout(m.partyId);
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'HOLDS_OUTSTANDING', refunds: [] });
    expect(refund).not.toHaveBeenCalled();
    expect((await db.query<{ enabled: boolean }>('select enabled from ops.auto_reload where party_id = $1', [m.partyId])).rows[0]).toEqual({ enabled: true });
    expect((await usd(m.partyId)).available.minor).toBe(3_000n);
    await app.services.transfers.apply(payout.id, 'cancel', NOW);
    expect((await close(m)).body).toMatchObject({ state: 'closed' });
  });

  it('a payout open when the last refund settles keeps the account open (T-1925)', async () => {
    const m = await register('+12125559912');
    await load(m, 4_500n, 'pm_slowrefund');
    expect((await close(m)).body).toMatchObject({ state: 'refunding' });
    await openPayout(m.partyId);
    const refundId = (await db.query<{ external_id: string }>(`select x.external_id from ops.external_ref x join ops.transfer t on t.id = x.entity_id where x.entity_type = 'refund' and t.from_party_id = $1`, [m.partyId])).rows[0]!.external_id;
    host.simulators.funding.settleRefund(refundId);
    expect((await status(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'HOLDS_OUTSTANDING', refunds: [{ state: 'settled' }] });
    expect((await app.services.identity.findUser(m.partyId))!.status).toBe('active');
  });
});

describe('TST-WAL-005: a load that converted into the other purse (T-0521)', () => {
  const ils = async (partyId: string) => (await app.services.accounts.purses(partyId)).find((p) => p.currency === 'ILS')!;
  const loadIntoIls = (m: Member, key: string) => runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(10_000n, 'USD'), paymentMethodId: 'pm_ok', purse: 'ILS' }, key, NOW);
  const postings = async (journalId: string) =>
    (await db.query<{ type: string; currency: string; amount_minor: string }>(`select a.type::text, p.currency::text, p.amount_minor::text from ledger.posting p join ledger.account a on a.id = p.account_id where p.journal_id = $1 order by p.amount_minor desc`, [journalId])).rows;

  it('refunds what is left to the card in dollars at the load\'s club rate; the club keeps the markup (ADR-015)', async () => {
    await app.services.rates.publishFromPort('USD/ILS', 3_700_000n, NOW);
    const m = await register('+12125550301');
    const l = await loadIntoIls(m, 'load-ils-close-1');
    // $100 at 3.70 less the default 75 bps credits ₪367.22 (T-0519).
    expect((await ils(m.partyId)).available.minor).toBe(36_722n);

    const view = (await close(m, 'closure-ils-1')).body as ClosureView;
    expect(view).toMatchObject({ state: 'closed', refunds: [{ amount: { minor: '36722', currency: 'ILS' }, state: 'settled' }] });
    const refund = (await app.services.transfers.byKey(refundKey(m.partyId, l.transfer.id)))!;
    // ₪367.22 back at 3.70 is $99.2486: rounded down, $99.24. The $100 paid less the refund is the club's.
    expect(refund).toMatchObject({ kind: 'refund', state: 'settled', amount: money(36_722n, 'ILS'), conversion: { received: money(9_924n, 'USD'), markupBps: 0n } });
    expect(await postings(refund.journalId!)).toEqual([
      { type: 'pending', currency: 'ILS', amount_minor: '36722' },
      { type: 'fx_position', currency: 'USD', amount_minor: '9924' },
      { type: 'partner_settlement', currency: 'USD', amount_minor: '-9924' },
      { type: 'fx_position', currency: 'ILS', amount_minor: '-36722' },
    ]);
    // Fee income keeps the load's ₪2.78 markup, and the club's FX position holds the shekels that earned it:
    // long ₪2.78, short the $0.76 that bought them at the club rate.
    const net = await db.query<{ type: string; currency: string; total: string }>(
      `select a.type::text, p.currency::text, sum(p.amount_minor)::text as total from ledger.posting p join ledger.account a on a.id = p.account_id join ledger.journal j on j.id = p.journal_id
        where a.type in ('fx_position', 'fee_income', 'partner_settlement') and j.transfer_id in ($1, $2) group by a.type, p.currency order by 1, 2`,
      [l.transfer.id, refund.id],
    );
    expect(net.rows).toEqual([
      { type: 'fee_income', currency: 'ILS', total: '-278' },
      { type: 'fx_position', currency: 'ILS', total: '278' },
      { type: 'fx_position', currency: 'USD', total: '-76' },
      { type: 'partner_settlement', currency: 'USD', total: '76' },
    ]);
    const vendorRefund = (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [refund.id])).rows[0]!.external_id;
    expect(await host.simulators.funding.getRefund(vendorRefund)).toMatchObject({ amount: money(9_924n, 'USD'), status: 'succeeded' });
    expect((await ils(m.partyId)).available.minor).toBe(0n);
  });

  it('with half of it spent, what is left goes back at the club rate: ₪183.61 back to $49.62', async () => {
    const m = await register('+12125550302');
    const l = await loadIntoIls(m, 'load-ils-close-2');
    await bump((await ils(m.partyId)).id, 18_361n); // a card spend of ₪183.61
    expect((await ils(m.partyId)).available.minor).toBe(18_361n);
    expect((await close(m, 'closure-ils-2')).body).toMatchObject({ state: 'closed', refunds: [{ amount: { minor: '18361', currency: 'ILS' }, state: 'settled' }] });
    const refund = (await app.services.transfers.byKey(refundKey(m.partyId, l.transfer.id)))!;
    // ₪183.61 at 3.70 is $49.6243, rounded down; no markup leg, so fee income is untouched.
    expect(refund.conversion).toMatchObject({ received: money(4_962n, 'USD'), markupBps: 0n });
    expect(await postings(refund.journalId!)).toEqual([
      { type: 'pending', currency: 'ILS', amount_minor: '18361' },
      { type: 'fx_position', currency: 'USD', amount_minor: '4962' },
      { type: 'partner_settlement', currency: 'USD', amount_minor: '-4962' },
      { type: 'fx_position', currency: 'ILS', amount_minor: '-18361' },
    ]);
  });
});

// T-2011 (REQ-WAL-005, REQ-LED-001): the amount of a refund stands in the member's own `pending` before the provider is asked.
describe("TST-WAL-005: a refund's amount is set aside first (T-2011)", () => {
  afterEach(() => void vi.restoreAllMocks());
  const funding = () => host.simulators.funding;
  const close2 = (m: Member) => app.services.closure.close(m.partyId, NOW);
  const read = (m: Member) => app.services.closure.status(m.partyId, NOW);
  const purse = async (m: Member, currency: 'USD' | 'ILS' = 'USD') => {
    const p = (await app.services.accounts.purses(m.partyId)).find((x) => x.currency === currency)!;
    return [p.available.minor, p.holds.minor];
  };
  const keyOf = (m: Member, l: { transfer: { id: string } }) => refundKey(m.partyId, l.transfer.id);
  const refundOf = async (key: string) => (await app.services.transfers.byKey(key))!;
  /** Every journal of the refund: its step after the key, its kind and its legs. */
  const booked = async (key: string) => {
    const r = await db.query<{ step: string; kind: string; legs: string }>(
      `select substr(j.idempotency_key, length(t.idempotency_key) + 2) as step, j.kind, (select string_agg(a.type || ' ' || p.currency || ' ' || p.amount_minor, ', ' order by p.amount_minor desc, a.type::text) from ledger.posting p join ledger.account a on a.id = p.account_id where p.journal_id = j.id) as legs
         from ledger.journal j join ops.transfer t on t.id = j.transfer_id where t.idempotency_key = $1 order by j.id`,
      [key],
    );
    return r.rows.map((x) => `${x.step} ${x.kind}: ${x.legs}`);
  };
  const steps = async (key: string) => (await booked(key)).map((b) => b.split(' ')[0]);
  const vendorOf = async (l: { transfer: { id: string } }) => (await app.services.loads.vendorLoadOf(l.transfer.id))!;
  const vendorRefund = async (key: string) => (await refOf(db, 'refund', (await refundOf(key)).id, 'simulator'))!;
  const walletId = async (m: Member) => (await usd(m.partyId)).id;
  const held = async (m: Member, delta: bigint) => bump(await app.services.accounts.memberAccount(m.partyId, 'pending', 'USD'), delta);
  const HELD = (n: number) => `hold refund_hold: wallet USD ${n}, pending USD -${n}`;
  const PAID = (n: number) => `settle refund: pending USD ${n}, partner_settlement USD -${n}`;
  const BACK = (n: number) => `hold:reversal reversal: pending USD ${n}, wallet USD -${n}`;
  const stopped = new Error('the process stopped');
  /** Runs `real`, then stops there, the first time the arguments match. */
  function stopAfter<T extends object, K extends keyof T & string>(on: T, method: K, when: (...args: unknown[]) => boolean): () => void {
    const real = (on[method] as (...a: unknown[]) => Promise<unknown>).bind(on);
    let done = false;
    const spy = vi.spyOn(on as Record<string, (...a: unknown[]) => Promise<unknown>>, method).mockImplementation(async (...a) => {
      const out = await real(...a);
      if (done || !when(...a)) return out;
      done = true;
      throw stopped;
    });
    return () => {
      spy.mockRestore();
      expect(done, `the run reached ${method}`).toBe(true);
    };
  }

  it('when the provider is asked the wallet is down, pending is up and the refund is submitted; the settle is paid from pending', async () => {
    const m = await register('+12125556001');
    const l = await load(m, 3_000n);
    const key = keyOf(m, l);
    const real = funding().refund.bind(funding());
    const seen: unknown[] = [];
    const spy = vi.spyOn(funding(), 'refund').mockImplementation(async (...a) => {
      seen.push(await purse(m), (await refundOf(key)).state, await steps(key));
      return real(...a);
    });
    expect(await close2(m)).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
    spy.mockRestore();
    expect(seen).toEqual([[0n, 3_000n], 'submitted', ['hold']]);
    expect(await booked(key)).toEqual([HELD(3_000), PAID(3_000)]);
    expect((await app.services.transfers.history((await refundOf(key)).id)).map((e) => e.to)).toEqual(['created', 'submitted', 'settled']);
    expect(await purse(m)).toEqual([0n, 0n]);
  });

  it('a converted load is paid back through its four legs, the first of them from pending', async () => {
    await app.services.rates.publishFromPort('USD/ILS', 3_700_000n, NOW);
    const m = await register('+12125556002');
    const l = await runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(10_000n, 'USD'), paymentMethodId: 'pm_ok', purse: 'ILS' }, 't2011-ils', NOW);
    expect(await close2(m)).toMatchObject({ state: 'closed' });
    expect(await booked(keyOf(m, l))).toEqual(['hold refund_hold: wallet ILS 36722, pending ILS -36722', 'settle refund: pending ILS 36722, fx_position USD 9924, partner_settlement USD -9924, fx_position ILS -36722']);
    expect(await purse(m, 'ILS')).toEqual([0n, 0n]);
  });

  it('a refused refund gives the amount back once, whether the provider answers or refuses the request', async () => {
    for (const [phone, pm, code] of [['+12125556003', 'pm_norefund', 'REFUND_REFUSED'], ['+12125556004', 'pm_ok', 'DECLINED']] as const) {
      const m = await register(phone);
      const l = await load(m, 2_000n, pm);
      const spy = vi.spyOn(funding(), 'refund');
      if (code === 'DECLINED') spy.mockRejectedValueOnce(new FundingError('DECLINED', 'no'));
      const first = await close2(m);
      expect(first).toMatchObject({ state: 'blocked', blockedReason: 'REFUND_FAILED', refunds: [{ state: 'failed', failureCode: code }], balances: [{ available: { minor: '2000' }, holds: { minor: '0' } }, {}] });
      const after = [HELD(2_000), BACK(2_000)];
      expect(await booked(keyOf(m, l))).toEqual(after);
      // Failed is final for the load: asked again, nothing is set aside and the provider is not asked.
      expect(await close2(m)).toMatchObject({ state: 'blocked', refunds: [{ state: 'failed' }] });
      expect(await read(m)).toMatchObject({ state: 'open' });
      expect(await booked(keyOf(m, l))).toEqual(after);
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
      expect(await purse(m)).toEqual([2_000n, 0n]);
    }
  });

  it('a slow refund stands in holds: refunding, no second refund, then closed with both balances at zero', async () => {
    const m = await register('+12125556005');
    const l = await load(m, 4_500n, 'pm_slowrefund');
    const way = { state: 'refunding', balances: [{ available: { minor: '0' }, holds: { minor: '4500' } }, {}], refunds: [{ amount: { minor: '4500' }, state: 'pending' }] };
    expect(await close2(m)).toMatchObject(way);
    const spy = vi.spyOn(funding(), 'refund');
    expect(await close2(m)).toMatchObject(way);
    expect(await read(m)).toMatchObject(way);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(funding().refundCount(await vendorOf(l))).toBe(1);
    funding().settleRefund(await vendorRefund(keyOf(m, l)));
    // A Close reads it as well as a read does.
    expect(await close2(m)).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
    expect(await booked(keyOf(m, l))).toEqual([HELD(4_500), PAID(4_500)]);
    expect(await purse(m)).toEqual([0n, 0n]);
  });

  it('a slow refund that fails later gives the amount back once, and a second read posts nothing', async () => {
    const m = await register('+12125556006');
    const l = await load(m, 4_500n, 'pm_slowrefund');
    await close2(m);
    funding().settleRefund(await vendorRefund(keyOf(m, l)), 'failed');
    expect(await read(m)).toMatchObject({ state: 'blocked', blockedReason: 'REFUND_FAILED', refunds: [{ state: 'failed', failureCode: 'REFUND_REFUSED' }], balances: [{ available: { minor: '4500' }, holds: { minor: '0' } }, {}] });
    await read(m);
    await close2(m);
    expect(await booked(keyOf(m, l))).toEqual([HELD(4_500), BACK(4_500)]);
    expect(await purse(m)).toEqual([4_500n, 0n]);
  });

  it('money that comes in while a refund is under way is refunded to its own load', async () => {
    const m = await register('+12125556007');
    await load(m, 4_500n, 'pm_slowrefund');
    await close2(m);
    const later = await load(m, 700n);
    const v = await close2(m);
    expect([v.state, v.refunds.map((r) => `${r.amount.minor} ${r.state}`).sort()]).toEqual(['refunding', ['4500 pending', '700 settled']]);
    expect(await booked(keyOf(m, later))).toEqual([HELD(700), PAID(700)]);
    expect(await purse(m)).toEqual([0n, 4_500n]);
  });

  // One test per case, so each has its own time budget (T-2094).
  it.each([['lost', '+12125556008'], ['outage', '+12125556009'], ['other', '+12125556010']] as const)('a lost answer and an outage are 503 with the amount aside; a read does not ask again, the next Close ends with one refund (%s)', async (how, phone) => {
    const m = await register(phone);
    const l = await load(m, 3_000n);
    const key = keyOf(m, l);
    const spy = vi.spyOn(funding(), 'refund');
    if (how === 'lost') funding().loseNextRefundAnswer();
    else spy.mockRejectedValueOnce(how === 'outage' ? new FundingError('PROVIDER_UNAVAILABLE', 'down') : new Error('socket hang up'));
    const r = await close(m);
    expect(r.status).toBe(how === 'other' ? 500 : 503);
    if (how !== 'other') expect(r.body).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect([(await refundOf(key)).state, await steps(key), await purse(m)]).toEqual(['submitted', ['hold'], [0n, 3_000n]]);
    expect(await read(m)).toMatchObject({ state: 'refunding' });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await close2(m)).toMatchObject({ state: 'closed' });
    expect(spy.mock.calls.map((c) => [c[0].amount, c[1]])).toEqual([[money(3_000n, 'USD'), key], [money(3_000n, 'USD'), key]]);
    spy.mockRestore();
    expect(funding().refundCount(await vendorOf(l))).toBe(1);
    expect(await booked(key)).toEqual([HELD(3_000), PAID(3_000)]);
  });

  it('a provider that cannot be reached is 503 on a read and on a Close, and ends nothing', async () => {
    const m = await register('+12125556011');
    const l = await load(m, 3_000n, 'pm_slowrefund');
    await close2(m);
    const spy = vi.spyOn(funding(), 'getRefund').mockRejectedValue(new FundingError('PROVIDER_UNAVAILABLE', 'vendor down'));
    for (const r of [await status(m), await close(m)]) expect(r).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
    // An answer that says nothing of the refund ends nothing either.
    spy.mockRejectedValue(new FundingError('UNKNOWN_REFUND', 'which'));
    expect((await status(m)).status).toBe(500);
    spy.mockRestore();
    expect([(await refundOf(keyOf(m, l))).state, await steps(keyOf(m, l)), await purse(m)]).toEqual(['submitted', ['hold'], [0n, 3_000n]]);
  });

  describe('a run that stops after a step is finished by the next Close', () => {
    const s = () => app.services;
    const applied = (event: string) => (...a: unknown[]) => a[1] === event;
    const posted = (step: string) => (...a: unknown[]) => (a[0] as { idempotencyKey: string }).idempotencyKey.endsWith(step);
    const linked = (...a: unknown[]) => /insert into ops\.external_ref/.test(String(a[0])) && (a[1] as unknown[])[0] === 'refund';
    const PATHS: [string, 'pm_ok' | 'pm_norefund', () => () => void][] = [
      ['the create', 'pm_ok', () => stopAfter(s().transfers, 'create', () => true)],
      ['the set-aside', 'pm_ok', () => stopAfter(s().ledger, 'postNoOverdraft', posted(':hold'))],
      ['the submit', 'pm_ok', () => stopAfter(s().transfers, 'apply', applied('submit'))],
      ["the provider's answer", 'pm_ok', () => stopAfter(funding(), 'refund', () => true)],
      ['its reference', 'pm_ok', () => stopAfter(db, 'query', linked)],
      ['the settle journal', 'pm_ok', () => stopAfter(s().ledger, 'post', posted(':settle'))],
      ['the settle', 'pm_ok', () => stopAfter(s().transfers, 'apply', applied('settle'))],
      ["the provider's refusal", 'pm_norefund', () => stopAfter(funding(), 'refund', () => true)],
      ['the return', 'pm_norefund', () => stopAfter(s().ledger, 'post', posted(':hold:reversal'))],
    ];
    it.each(PATHS)('%s (%s)', async (_step, pm, stop) => {
      const m = await register(`+1212555${6100 + PATHS.findIndex((p) => p[0] === _step)}`);
      const l = await load(m, 3_000n, pm);
      const key = keyOf(m, l);
      const reached = stop();
      await expect(close2(m)).rejects.toBe(stopped);
      reached();
      const done = await close2(m);
      expect(funding().refundCount(await vendorOf(l))).toBe(1);
      if (pm === 'pm_ok') {
        expect(done).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
        expect(await booked(key)).toEqual([HELD(3_000), PAID(3_000)]);
        expect((await refundOf(key)).journalId).toBeDefined();
      } else {
        expect(done).toMatchObject({ state: 'blocked', blockedReason: 'REFUND_FAILED', refunds: [{ state: 'failed', failureCode: 'REFUND_REFUSED' }] });
        expect(await booked(key)).toEqual([HELD(3_000), BACK(3_000)]);
      }
      expect(await purse(m)).toEqual([pm === 'pm_ok' ? 0n : 3_000n, 0n]);
    });

    it('the record of the call, before the call: the next run asks under the same key and finishes (T-2230)', async () => {
      const m = await register('+12125556119');
      const l = await load(m, 3_000n);
      const key = keyOf(m, l);
      const ask = vi.spyOn(funding(), 'refund');
      const real = db.transaction.bind(db);
      const spy = vi.spyOn(db, 'transaction').mockImplementation(async (fn) => {
        let recorded = false;
        const out = await real((tx) =>
          fn({
            query: ((t: string, p?: readonly unknown[]) => {
              if (t.includes('insert into ops.workflow_marker') && p?.[0] === 'closure_refund_call') recorded = true;
              return tx.query(t, p);
            }) as typeof tx.query,
          }),
        );
        if (recorded) throw stopped;
        return out;
      });
      await expect(close2(m)).rejects.toBe(stopped);
      spy.mockRestore();
      expect(ask).not.toHaveBeenCalled();
      expect([(await refundOf(key)).state, await steps(key)]).toEqual(['submitted', ['hold']]);
      expect(await close2(m)).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
      expect(ask.mock.calls.map((c) => c[1])).toEqual([key]);
      ask.mockRestore();
      expect(funding().refundCount(await vendorOf(l))).toBe(1);
      expect(await booked(key)).toEqual([HELD(3_000), PAID(3_000)]);
    });

    it('a refusal whose amount was given back is recorded with its code by the next run, which does not ask the provider', async () => {
      const m = await register('+12125556120');
      const l = await load(m, 3_000n);
      const ask = vi.spyOn(funding(), 'refund').mockRejectedValueOnce(new FundingError('DECLINED', 'no'));
      const reached = stopAfter(s().ledger, 'post', posted(':hold:reversal'));
      await expect(close2(m)).rejects.toBe(stopped);
      reached();
      expect((await refundOf(keyOf(m, l))).state).toBe('submitted');
      expect(await read(m)).toMatchObject({ state: 'blocked', blockedReason: 'REFUND_FAILED', refunds: [{ state: 'failed', failureCode: 'DECLINED' }] });
      expect(ask).toHaveBeenCalledTimes(1);
      ask.mockRestore();
      expect(await booked(keyOf(m, l))).toEqual([HELD(3_000), BACK(3_000)]);
    });

    it('a set-aside returned under another key is not returned again, and the refund ends failed', async () => {
      const m = await register('+12125556121');
      const l = await load(m, 3_000n, 'pm_slowrefund');
      const key = keyOf(m, l);
      await close2(m);
      const hold = (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [holdKey(key)])).rows[0]!.id;
      await s().ledger.reverse(hold, 't2011-other-key');
      funding().settleRefund(await vendorRefund(key), 'failed');
      expect(await close2(m)).toMatchObject({ refunds: [{ state: 'failed' }] });
      expect(await journals(`${holdKey(key)}:reversal`)).toBe(0);
      expect(await purse(m)).toEqual([3_000n, 0n]);
    });
  });

  describe('two runs of one refund: the step taken first stands', () => {
    it('two Closes at once, the second told that the provider is unavailable while the first is being answered: one refund, one settle, nothing given back', async () => {
      const m = await register('+12125556090');
      const l = await load(m, 3_000n);
      const real = funding().refund.bind(funding());
      let reached!: () => void;
      let release!: () => void;
      const atProvider = new Promise<void>((r) => (reached = r));
      const held = new Promise<void>((r) => (release = r));
      const spy = vi.spyOn(funding(), 'refund').mockImplementation(async (...a) => {
        if (spy.mock.calls.length > 1) throw new FundingError('PROVIDER_UNAVAILABLE', 'the key is in use');
        reached();
        await held;
        return real(...a);
      });
      const first = close2(m);
      await atProvider;
      await expect(close2(m)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      expect([await purse(m), (await refundOf(keyOf(m, l))).state, await steps(keyOf(m, l))]).toEqual([[0n, 3_000n], 'submitted', ['hold']]);
      release();
      expect(await first).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
      expect(spy.mock.calls.map((c) => c[1])).toEqual([keyOf(m, l), keyOf(m, l)]);
      spy.mockRestore();
      expect(funding().refundCount(await vendorOf(l))).toBe(1);
      expect(await booked(keyOf(m, l))).toEqual([HELD(3_000), PAID(3_000)]);
      expect(await purse(m)).toEqual([0n, 0n]);
    });

    const posted = (step: string) => (...a: unknown[]) => (a[0] as { idempotencyKey: string }).idempotencyKey.endsWith(step);
    /** Another run of the member's closure that stops right after it posted `step`. */
    async function otherRunUpTo(m: Member, method: 'post' | 'postNoOverdraft', step: string): Promise<void> {
      const reached = stopAfter(app.services.ledger, method, posted(step));
      await expect(read(m)).rejects.toBe(stopped);
      reached();
    }
    /** The provider's next answer to a read is given after `first` ran, and says `status`. */
    function answerAfter(first: () => Promise<unknown>, status: 'succeeded' | 'failed'): void {
      const real = funding().getRefund.bind(funding());
      vi.spyOn(funding(), 'getRefund').mockImplementationOnce(async (id) => {
        const before = await real(id);
        await first();
        return { ...before, status };
      });
    }

    it('the amount was returned: a yes that comes late settles nothing, and the refund ends failed', async () => {
      const m = await register('+12125556501');
      const l = await load(m, 3_000n, 'pm_slowrefund');
      await close2(m);
      funding().settleRefund(await vendorRefund(keyOf(m, l)), 'failed');
      answerAfter(() => otherRunUpTo(m, 'post', ':hold:reversal'), 'succeeded');
      expect(await read(m)).toMatchObject({ state: 'refunding' });
      expect(await booked(keyOf(m, l))).toEqual([HELD(3_000), BACK(3_000)]);
      expect(await close2(m)).toMatchObject({ state: 'blocked', blockedReason: 'REFUND_FAILED', refunds: [{ state: 'failed', failureCode: 'REFUND_REFUSED' }] });
      expect(await purse(m)).toEqual([3_000n, 0n]);
    });

    it('the amount was returned before this run wrote its call down: it does not ask the provider (T-2230)', async () => {
      const m = await register('+12125556507');
      const l = await load(m, 3_000n);
      const ask = vi.spyOn(funding(), 'refund').mockRejectedValue(new FundingError('DECLINED', 'no'));
      const query = db.query.bind(db);
      let ran = false;
      // This run has read the refund as unmarked; another is refused, gives the amount back and stops before it records the end.
      const spy = vi.spyOn(db, 'query').mockImplementation((async (t: string, p?: readonly unknown[]) => {
        const out = await query(t, p);
        if (!ran && p?.[0] === 'closure_refund_by_hand') {
          ran = true;
          const reached = stopAfter(app.services.ledger, 'post', posted(':hold:reversal'));
          await expect(close2(m)).rejects.toBe(stopped);
          reached();
        }
        return out;
      }) as typeof db.query);
      await close2(m);
      spy.mockRestore();
      expect(ran).toBe(true);
      expect(ask).toHaveBeenCalledTimes(1);
      expect(await booked(keyOf(m, l))).toEqual([HELD(3_000), BACK(3_000)]);
    });

    it('the refund was paid: a no that comes late returns nothing, and the next run records the settle without asking', async () => {
      const m = await register('+12125556502');
      const l = await load(m, 3_000n, 'pm_slowrefund');
      await close2(m);
      funding().settleRefund(await vendorRefund(keyOf(m, l)));
      answerAfter(() => otherRunUpTo(m, 'post', ':settle'), 'failed');
      expect(await read(m)).toMatchObject({ state: 'refunding' });
      expect(await booked(keyOf(m, l))).toEqual([HELD(3_000), PAID(3_000)]);
      const ask = vi.spyOn(funding(), 'getRefund').mockRejectedValue(new FundingError('PROVIDER_UNAVAILABLE', 'down'));
      ask.mockClear();
      expect(await close2(m)).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
      expect(ask).not.toHaveBeenCalled();
      expect(await purse(m)).toEqual([0n, 0n]);
    });

    it('the same for a refund with no set-aside: once it is paid it does not end failed', async () => {
      const m = await register('+12125556503');
      const l = await load(m, 3_000n);
      const key = keyOf(m, l);
      const t = await app.services.transfers.create({ idempotencyKey: key, kind: 'refund', fromPartyId: m.partyId, amount: money(3_000n, 'USD') }, NOW);
      await app.services.transfers.apply(t.id, 'submit', NOW);
      await linkRef(db, { entityType: 'refund', entityId: t.id, provider: 'simulator', externalId: (await funding().refund({ loadId: await vendorOf(l), amount: money(3_000n, 'USD') }, key)).refundId });
      answerAfter(() => otherRunUpTo(m, 'post', ':settle'), 'failed');
      expect(await read(m)).toMatchObject({ state: 'refunding' });
      expect(await close2(m)).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
      expect(await steps(key)).toEqual(['settle']);
    });

    it.each(['cancel', 'submit'] as const)('another run took the created refund to its %s: nothing is set aside for it afterwards', async (event) => {
      const m = await register(event === 'cancel' ? '+12125556504' : '+12125556505');
      const l = await load(m, 3_000n);
      const real = app.services.transfers.create.bind(app.services.transfers);
      vi.spyOn(app.services.transfers, 'create').mockImplementationOnce(async (...a) => {
        const t = await real(...a);
        await app.services.transfers.apply(t.id, event, NOW);
        return t;
      });
      expect(await close2(m)).toMatchObject(event === 'cancel' ? { state: 'open', refunds: [] } : { state: 'closed' });
      expect(await steps(keyOf(m, l))).toEqual(event === 'cancel' ? [] : ['settle']);
      expect(funding().refundCount(await vendorOf(l))).toBe(event === 'cancel' ? 0 : 1);
    });

    it('a run that found the wallet short does not cancel a refund that another run has set aside since', async () => {
      const m = await register('+12125556506');
      const l = await load(m, 3_000n);
      const id = await walletId(m);
      const [create, apply] = [app.services.transfers.create.bind(app.services.transfers), app.services.transfers.apply.bind(app.services.transfers)];
      vi.spyOn(app.services.transfers, 'create').mockImplementationOnce(async (...a) => {
        const t = await create(...a);
        await bump(id, 1_000n);
        return t;
      });
      const cancel = vi.spyOn(app.services.transfers, 'apply').mockImplementationOnce(async (...a) => {
        expect(a[1]).toBe('cancel');
        cancel.mockRestore();
        await bump(id, -1_000n);
        const reached = stopAfter(app.services.ledger, 'postNoOverdraft', posted(':hold'));
        await expect(close2(m)).rejects.toBe(stopped);
        reached();
        return apply(...a);
      });
      expect(await close2(m)).toMatchObject({ state: 'refunding', balances: [{ available: { minor: '0' }, holds: { minor: '3000' } }, {}] });
      expect(await close2(m)).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
      expect(await booked(keyOf(m, l))).toEqual([HELD(3_000), PAID(3_000)]);
    });
  });

  describe('a wallet that is short under the lock', () => {
    /** The wallet gives `minor` to something else after the refund was created and before its set-aside. */
    async function shortOnce(m: Member, minor: bigint): Promise<() => void> {
      const id = await walletId(m);
      const real = app.services.transfers.create.bind(app.services.transfers);
      const spy = vi.spyOn(app.services.transfers, 'create').mockImplementationOnce(async (...a) => {
        const t = await real(...a);
        await bump(id, minor);
        return t;
      });
      return () => spy.mockRestore();
    }

    it('posts nothing, asks nobody, ends cancelled and off the list; the next Close refunds the load under the numbered key, then the next number', async () => {
      const m = await register('+12125556201');
      const l = await load(m, 8_000n);
      const key = keyOf(m, l);
      const ask = vi.spyOn(funding(), 'refund');
      for (const [n, k] of [key, `${key}:2`].entries()) {
        const restore = await shortOnce(m, 4_000n);
        // What is left can still go back to its load, so the member is offered to close again.
        expect(await close2(m)).toMatchObject({ state: 'open', refunds: [], balances: [{ available: { minor: '4000' }, holds: { minor: '0' } }, {}] });
        restore();
        expect([(await refundOf(k)).state, await steps(k)]).toEqual(['cancelled', []]);
        expect(await read(m)).toMatchObject({ state: 'open', refunds: [] });
        if (n === 0) await bump(await walletId(m), -4_000n);
      }
      expect(ask).not.toHaveBeenCalled();
      expect(await close2(m)).toMatchObject({ state: 'closed', refunds: [{ amount: { minor: '4000' }, state: 'settled' }] });
      expect(await booked(`${key}:3`)).toEqual([HELD(4_000), PAID(4_000)]);
      expect(ask.mock.calls.map((c) => c[1])).toEqual([`${key}:3`]);
      ask.mockRestore();
      expect(funding().refundCount(await vendorOf(l))).toBe(1);
    });

    it('goes on with the other loads: the first is short, the second is refunded with what is left', async () => {
      const m = await register('+12125556202');
      const older = await load(m, 5_000n, 'pm_ok', 't2011-two-older');
      const newer = await load(m, 6_000n, 'pm_ok', 't2011-two-newer');
      const restore = await shortOnce(m, 7_000n);
      expect(await close2(m)).toMatchObject({ state: 'closed', refunds: [{ amount: { minor: '4000' }, state: 'settled' }] });
      restore();
      expect((await refundOf(keyOf(m, newer))).state).toBe('cancelled');
      expect(await refundOf(keyOf(m, older))).toMatchObject({ state: 'settled', amount: money(4_000n, 'USD') });
    });

    it('answers what it then reads: an empty purse closes, money held elsewhere blocks', async () => {
      const [gone, elsewhere] = [await register('+12125556203'), await register('+12125556204')];
      await load(gone, 3_000n);
      let restore = await shortOnce(gone, 3_000n);
      expect(await close2(gone)).toMatchObject({ state: 'closed', refunds: [] });
      restore();
      await load(elsewhere, 3_000n);
      restore = await shortOnce(elsewhere, 3_000n);
      const create = app.services.transfers.apply.bind(app.services.transfers);
      const cancel = vi.spyOn(app.services.transfers, 'apply').mockImplementationOnce(async (...a) => {
        await held(elsewhere, -3_000n);
        return create(...a);
      });
      expect(await close2(elsewhere)).toMatchObject({ state: 'blocked', blockedReason: 'HOLDS_OUTSTANDING', refunds: [] });
      cancel.mockRestore();
      restore();
    });

    it('a refund found created whose money is gone is cancelled, and its load waits for the next Close', async () => {
      const m = await register('+12125556205');
      const l = await load(m, 5_000n);
      const reached = stopAfter(app.services.transfers, 'create', () => true);
      await expect(close2(m)).rejects.toBe(stopped);
      reached();
      await bump(await walletId(m), 1_000n);
      expect(await close2(m)).toMatchObject({ state: 'open', refunds: [] });
      expect((await refundOf(keyOf(m, l))).state).toBe('cancelled');
      expect(await close2(m)).toMatchObject({ state: 'closed', refunds: [{ amount: { minor: '4000' } }] });
    });

    it('a converted load whose first refund was cancelled gives back what is left at the same rate', async () => {
      const m = await register('+12125556206');
      const l = await runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(10_000n, 'USD'), paymentMethodId: 'pm_ok', purse: 'ILS' }, 't2011-ils-short', NOW);
      const ils = await app.services.accounts.memberAccount(m.partyId, 'wallet', 'ILS');
      const real = app.services.transfers.create.bind(app.services.transfers);
      const spy = vi.spyOn(app.services.transfers, 'create').mockImplementationOnce(async (...a) => {
        const t = await real(...a);
        await bump(ils, 18_361n);
        return t;
      });
      expect(await close2(m)).toMatchObject({ state: 'open' });
      spy.mockRestore();
      expect(await close2(m)).toMatchObject({ state: 'closed' });
      expect((await refundOf(`${keyOf(m, l)}:2`)).conversion).toMatchObject({ received: money(4_962n, 'USD') });
    });
  });

  describe('beside other money', () => {
    it('a card hold beside a refund under way blocks, and the refund still reaches its end', async () => {
      const m = await register('+12125556301');
      const l = await load(m, 4_500n, 'pm_slowrefund');
      await close2(m);
      await held(m, -300n);
      expect(await close2(m)).toMatchObject({ state: 'blocked', blockedReason: 'HOLDS_OUTSTANDING' });
      expect((await refundOf(keyOf(m, l))).state).toBe('submitted');
      funding().settleRefund(await vendorRefund(keyOf(m, l)));
      expect(await close2(m)).toMatchObject({ state: 'blocked', blockedReason: 'HOLDS_OUTSTANDING', refunds: [{ state: 'settled' }], balances: [{ available: { minor: '0' }, holds: { minor: '300' } }, {}] });
      await held(m, 300n);
      expect(await close2(m)).toMatchObject({ state: 'closed' });
      expect(await booked(keyOf(m, l))).toEqual([HELD(4_500), PAID(4_500)]);
    });

    it('a set-aside in force that belongs to an ended refund is not a refund under way: it blocks', async () => {
      const m = await register('+12125556302');
      const l = await load(m, 2_000n, 'pm_norefund');
      await close2(m);
      const back = (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [`${holdKey(keyOf(m, l))}:reversal`])).rows[0]!.id;
      await app.services.ledger.reverse(back, 't2011-put-back');
      expect(await purse(m)).toEqual([0n, 2_000n]);
      expect(await close2(m)).toMatchObject({ state: 'blocked', blockedReason: 'HOLDS_OUTSTANDING' });
      expect((await app.services.identity.findUser(m.partyId))!.status).toBe('active');
    });

    it("a staff correction waits for the refund's end, then takes the settle before the set-aside", async () => {
      const m = await register('+12125556304');
      const l = await load(m, 1_200n, 'pm_slowrefund');
      const key = keyOf(m, l);
      await close2(m);
      const corrections = new LedgerCorrections(db, app.services.approvals, app.services.ledger, app.services.audit);
      const propose = async (step: string, n: number) => {
        const journalId = (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [step])).rows[0]!.id;
        return corrections.propose({ journalId, reason: 'booked twice', idempotencyKey: `t2011-corr-${n}` }, { partyId: uuidv7(), role: 'finance' }, NOW);
      };
      await expect(propose(holdKey(key), 1)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining('has not ended') as unknown });
      funding().settleRefund(await vendorRefund(key));
      expect(await read(m)).toMatchObject({ state: 'closed' });
      await expect(propose(holdKey(key), 2)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining('settle of this transfer is in force') as unknown });
      expect((await propose(refundSettleKey(key), 3)).approvals).toBe(0);
    });

    it('a set-aside the closing transaction finds is a refund under way: refunding, and the account stays open', async () => {
      const m = await register('+12125556303');
      const l = await load(m, 900n);
      const key = keyOf(m, l);
      // The purse is empty when it is read; money and a second Close's set-aside come before the transaction.
      const id = await walletId(m);
      await bump(id, 900n);
      const real = db.transaction.bind(db);
      const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) => {
        await bump(id, -900n);
        const t = await app.services.transfers.create({ idempotencyKey: key, kind: 'refund', fromPartyId: m.partyId, amount: money(900n, 'USD') }, NOW);
        await app.services.ledger.postNoOverdraft({ idempotencyKey: holdKey(key), kind: 'refund_hold', transferId: t.id, postings: [{ accountId: id, currency: 'USD', amountMinor: 900n }, { accountId: await app.services.accounts.memberAccount(m.partyId, 'pending', 'USD'), currency: 'USD', amountMinor: -900n }] });
        return real(fn);
      });
      expect(await close2(m)).toMatchObject({ state: 'refunding', balances: [{ available: { minor: '0' }, holds: { minor: '900' } }, {}] });
      spy.mockRestore();
      expect((await app.services.identity.findUser(m.partyId))!.status).toBe('active');
      expect(await close2(m)).toMatchObject({ state: 'closed' });
      expect(await booked(key)).toEqual([HELD(900), PAID(900)]);
    });
  });

  // T-2013 (REQ-LED-001): a load is given back by a refund or by a correction of its journals, never by both.
  describe('a load whose journals were corrected (T-2013)', () => {
    const THURSDAY = new Date('2026-11-05T09:00:00Z');
    let seq = 0;
    const journalId = async (key: string) => (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [key])).rows[0]!.id;
    /** A correction proposed and approved by finance; answers the reversing journal. */
    const correct = async (id: string): Promise<string> => {
      const corrections = new LedgerCorrections(db, app.services.approvals, app.services.ledger, app.services.audit);
      const by = () => ({ partyId: uuidv7(), role: 'finance' });
      const { id: approval } = await corrections.propose({ journalId: id, reason: 'booked twice', idempotencyKey: `t2013-corr-${++seq}` }, by(), NOW);
      await corrections.approve(approval, by(), NOW);
      return (await corrections.approve(approval, by(), NOW)).reversal!.journalId;
    };
    const settleOf = (l: { transfer: { idempotencyKey: string } }) => journalId(settleKey(l.transfer.idempotencyKey));
    /** An ACH load the bank held and released. */
    async function achLoad(m: Member, minor: bigint) {
      const l = await runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'ach', amount: money(minor, 'USD'), paymentMethodId: 'pm_bank' }, `t2013-ach-${m.partyId}`, NOW);
      expect((await app.services.loads.release(l.transfer, THURSDAY)).state).toBe('settled');
      return l;
    }
    const refunds = async (m: Member) => (await db.query<{ key: string; state: string }>(`select idempotency_key as key, state from ops.transfer where kind = 'refund' and from_party_id = $1 order by id`, [m.partyId])).rows.map((r) => [r.key, r.state]);

    it('a corrected settle: the load is not refunded and the provider is not asked for it, the next load is refunded', async () => {
      const m = await register('+12125556601');
      const older = await load(m, 3_000n);
      const newer = await load(m, 2_000n);
      await correct(await settleOf(newer));
      const ask = vi.spyOn(funding(), 'refund');
      expect(await close2(m)).toMatchObject({ state: 'closed', refunds: [{ amount: { minor: '3000' }, state: 'settled' }] });
      expect(ask.mock.calls.map((c) => c[1])).toEqual([keyOf(m, older)]);
      expect(await refunds(m)).toEqual([[keyOf(m, older), 'settled']]);
      expect(funding().refundCount(await vendorOf(newer))).toBe(0);
    });

    it('a corrected release, then its hold: the load is not refunded, the next load is', async () => {
      const m = await register('+12125556602');
      const older = await load(m, 3_000n);
      const ach = await achLoad(m, 2_000n);
      const ask = vi.spyOn(funding(), 'refund');
      await correct(await journalId(releaseKey(ach.transfer.idempotencyKey)));
      // The money stands in the member's holds until the hold is corrected too.
      expect(await close2(m)).toMatchObject({ state: 'blocked', blockedReason: 'HOLDS_OUTSTANDING', refunds: [] });
      await correct(await journalId(holdKey(ach.transfer.idempotencyKey)));
      expect(await close2(m)).toMatchObject({ state: 'closed', refunds: [{ amount: { minor: '3000' }, state: 'settled' }] });
      expect(ask.mock.calls.map((c) => c[1])).toEqual([keyOf(m, older)]);
    });

    it('a corrected release alone, with the holds empty again: the load is still not refunded', async () => {
      const m = await register('+12125556603');
      const ach = await achLoad(m, 2_000n);
      await correct(await journalId(releaseKey(ach.transfer.idempotencyKey)));
      await held(m, 2_000n);
      await bump(await walletId(m), -2_000n);
      const ask = vi.spyOn(funding(), 'refund');
      expect(await close2(m)).toMatchObject({ state: 'blocked', blockedReason: 'NO_REFUND_SOURCE', refunds: [] });
      expect(ask).not.toHaveBeenCalled();
      expect(await refunds(m)).toEqual([]);
    });

    it('put back in force, the load is refunded once', async () => {
      const m = await register('+12125556604');
      const l = await load(m, 3_000n);
      const out = await correct(await settleOf(l));
      await bump(await walletId(m), -100n);
      expect(await close2(m)).toMatchObject({ state: 'blocked', blockedReason: 'NO_REFUND_SOURCE' });
      await bump(await walletId(m), 100n);
      await correct(out);
      expect(await close2(m)).toMatchObject({ state: 'closed', refunds: [{ amount: { minor: '3000' }, state: 'settled' }] });
      expect(await booked(keyOf(m, l))).toEqual([HELD(3_000), PAID(3_000)]);
      expect(funding().refundCount(await vendorOf(l))).toBe(1);
      await expect(correct(await settleOf(l))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    });

    it.each(['the load is corrected', 'the load is settled no more'] as const)('%s between the read of the loads and the create: no refund of it, and the next load is refunded', async (what) => {
      const corrected = what === 'the load is corrected';
      const m = await register(corrected ? '+12125556605' : '+12125556606');
      const older = await load(m, 3_000n);
      const newer = await load(m, 2_000n);
      const real = app.services.transfers.create.bind(app.services.transfers);
      vi.spyOn(app.services.transfers, 'create').mockImplementationOnce(async (...a) => {
        expect(a[0].idempotencyKey).toBe(keyOf(m, newer));
        if (corrected) await correct(await settleOf(newer));
        else await app.services.transfers.apply(newer.transfer.id, 'reverse', NOW);
        return real(...a);
      });
      const ask = vi.spyOn(funding(), 'refund');
      expect((await close2(m)).refunds).toMatchObject([{ amount: { minor: '3000' }, state: 'settled' }]);
      expect(ask.mock.calls.map((c) => c[1])).toEqual([keyOf(m, older)]);
      expect(await refunds(m)).toEqual([[keyOf(m, older), 'settled']]);
      expect(await purse(m)).toEqual([corrected ? 0n : 2_000n, 0n]);
    });

    /** A refund `created` for a load that was corrected before; the member has a second, older load. */
    async function createdEarlier(phone: string) {
      const m = await register(phone);
      const older = await load(m, 3_000n);
      const l = await load(m, 2_000n);
      const out = await correct(await settleOf(l));
      const t = await app.services.transfers.create({ idempotencyKey: keyOf(m, l), kind: 'refund', fromPartyId: m.partyId, amount: money(2_000n, 'USD') }, NOW);
      return { m, older, l, out, id: t.id, key: keyOf(m, l) };
    }

    it('a refund created earlier for it gets its set-aside back once and ends cancelled; the next load is refunded', async () => {
      const { m, older, id, key } = await createdEarlier('+12125556607');
      const ask = vi.spyOn(funding(), 'refund');
      expect(await close2(m)).toMatchObject({ state: 'closed', refunds: [{ amount: { minor: '3000' }, state: 'settled' }] });
      expect(await booked(key)).toEqual([HELD(2_000), BACK(2_000)]);
      expect((await app.services.transfers.history(id)).map((e) => e.to)).toEqual(['created', 'cancelled']);
      expect(ask.mock.calls.map((c) => c[1])).toEqual([keyOf(m, older)]);
      expect(await purse(m)).toEqual([0n, 0n]);
    });

    it('a run that stops after the set-aside came back is finished by the next Close: cancelled and never sent, also when the load is in force again', async () => {
      const { m, l, out, key } = await createdEarlier('+12125556608');
      const reached = stopAfter(app.services.ledger, 'post', (...a) => (a[0] as { idempotencyKey: string }).idempotencyKey === `${holdKey(key)}:reversal`);
      await expect(close2(m)).rejects.toBe(stopped);
      reached();
      expect([(await refundOf(key)).state, await purse(m)]).toEqual(['created', [3_000n, 0n]]);
      await app.services.ledger.reverse(out, 't2013-put-back');
      const ask = vi.spyOn(funding(), 'refund');
      await close2(m);
      expect([(await refundOf(key)).state, await booked(key)]).toEqual(['cancelled', [HELD(2_000), BACK(2_000)]]);
      expect(ask.mock.calls.map((c) => c[1])).not.toContain(key);
      expect(await close2(m)).toMatchObject({ state: 'closed' });
      expect(await booked(`${key}:2`)).toEqual([HELD(2_000), PAID(2_000)]);
      expect(funding().refundCount(await vendorOf(l))).toBe(1);
    });

    it('another run sent the refund before the set-aside was to come back: it goes on, and nothing is given back', async () => {
      const { m, out, key } = await createdEarlier('+12125556609');
      // This run found the load corrected; it is in force again and the refund sent before this run gives the amount back.
      const real = app.services.ledger.post.bind(app.services.ledger);
      const post = vi.spyOn(app.services.ledger, 'post').mockImplementationOnce(async (...a) => {
        expect(a[0].idempotencyKey).toBe(`${holdKey(key)}:reversal`);
        post.mockRestore();
        await app.services.ledger.reverse(out, 't2013-back-again');
        const reached = stopAfter(app.services.transfers, 'apply', (...b) => b[1] === 'submit');
        await expect(close2(m)).rejects.toBe(stopped);
        reached();
        return real(...a);
      });
      await close2(m);
      expect(await close2(m)).toMatchObject({ state: 'closed' });
      expect(await booked(key)).toEqual([HELD(2_000), PAID(2_000)]);
    });

    it('a refund that was sent stands: the correction of its load is refused while the refund is under way and once it was made', async () => {
      const m = await register('+12125556610');
      const l = await load(m, 1_200n, 'pm_slowrefund');
      await close2(m);
      const id = (await refundOf(keyOf(m, l))).id;
      await expect(correct(await settleOf(l))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining(`under way (${id})`) as unknown });
      funding().settleRefund(await vendorRefund(keyOf(m, l)));
      expect(await read(m)).toMatchObject({ state: 'closed' });
      await expect(correct(await settleOf(l))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining(`was made (${id})`) as unknown });
    });
  });

  describe('a refund of before the set-aside', () => {
    /** Submitted with no set-aside; with `ref`, the provider's answer was recorded. */
    async function earlier(m: Member, l: { transfer: { id: string } }, minor: bigint, ref: boolean, submit = true): Promise<string> {
      const key = keyOf(m, l);
      const t = await app.services.transfers.create({ idempotencyKey: key, kind: 'refund', fromPartyId: m.partyId, amount: money(minor, 'USD') }, NOW);
      if (submit) await app.services.transfers.apply(t.id, 'submit', NOW);
      if (ref) await linkRef(db, { entityType: 'refund', entityId: t.id, provider: 'simulator', externalId: (await funding().refund({ loadId: await vendorOf(l), amount: money(minor, 'USD') }, key)).refundId });
      return key;
    }
    const FROM_WALLET = (n: number) => `settle refund: wallet USD ${n}, partner_settlement USD -${n}`;

    it('submitted, it settles from the wallet, read or asked again with the same key', async () => {
      for (const [phone, ref] of [['+12125556401', true], ['+12125556402', false]] as const) {
        const m = await register(phone);
        const l = await load(m, 3_000n);
        const key = await earlier(m, l, 3_000n, ref);
        expect(await close2(m)).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
        expect(await booked(key)).toEqual([FROM_WALLET(3_000)]);
        expect(funding().refundCount(await vendorOf(l))).toBe(1);
        expect(await purse(m)).toEqual([0n, 0n]);
      }
    });

    it('it fails with nothing given back', async () => {
      const m = await register('+12125556403');
      const l = await load(m, 3_000n, 'pm_norefund');
      const key = await earlier(m, l, 3_000n, true);
      expect(await read(m)).toMatchObject({ state: 'blocked', blockedReason: 'REFUND_FAILED' });
      expect(await booked(key)).toEqual([]);
      expect(await purse(m)).toEqual([3_000n, 0n]);
    });

    it('it counts once in what is left: only the rest of the purse goes to another load', async () => {
      const m = await register('+12125556404');
      const slow = await load(m, 3_000n, 'pm_slowrefund');
      const other = await load(m, 2_000n);
      const key = await earlier(m, slow, 3_000n, true);
      await bump(await walletId(m), 500n); // spent: 1,500 of the 4,500 left is not the earlier refund's
      const v = await close2(m);
      expect(v).toMatchObject({ state: 'refunding', balances: [{ available: { minor: '3000' }, holds: { minor: '0' } }, {}] });
      expect(v.refunds.map((r) => `${r.amount.minor} ${r.state}`).sort()).toEqual(['1500 settled', '3000 pending']);
      expect(await close2(m)).toMatchObject({ state: 'refunding', balances: [{ available: { minor: '3000' } }, {}] });
      expect(await booked(keyOf(m, other))).toEqual([HELD(1_500), PAID(1_500)]);
      funding().settleRefund(await vendorRefund(key));
      expect(await read(m)).toMatchObject({ state: 'closed' });
      expect(await booked(key)).toEqual([FROM_WALLET(3_000)]);
    });

    it('created, it is set aside and then sent, for the amount it was made with', async () => {
      const m = await register('+12125556405');
      const l = await load(m, 3_000n);
      const key = await earlier(m, l, 1_000n, false, false);
      expect(await read(m)).toMatchObject({ state: 'refunding' });
      const done = await close2(m);
      expect(await booked(key)).toEqual([HELD(1_000), PAID(1_000)]);
      // As before this card, a load is refunded once: what is left has no source.
      expect(done).toMatchObject({ state: 'blocked', blockedReason: 'NO_REFUND_SOURCE', refunds: [{ amount: { minor: '1000' }, state: 'settled' }] });
    });
  });
});

// T-0692 (REQ-AUTH-005): closing an Apple-linked account revokes the Apple refresh token.
describe('T-0692: closing revokes the Apple token', () => {
  const TOKEN = 'r.apple-refresh-token-secret-0123456789';
  const revokeCalls = () => host.simulators['federated-idp'].revoked;
  const tokenRows = async (partyId: string) => ((await app.services.socialLinks.takeForRevoke(partyId, 'apple')) === undefined ? 0 : 1);
  const cases = async (partyId: string) => (await db.query<{ kind: string; payload: unknown; severity: string }>(`select kind, payload, severity from ops.case where dedupe_key = $1`, [`apple-revoke:${partyId}`])).rows;
  const linkApple = (partyId: string, withToken = true) => app.services.socialLinks.link(partyId, 'apple', { subject: `apple-${partyId}`, ...(withToken ? { refreshToken: TOKEN } : {}) });

  it('revokes once with the unsealed token under closure:{partyId}:apple-revoke, then erases the row; closing twice revokes once', async () => {
    const m = await register('+12125550401');
    await linkApple(m.partyId);
    expect(await tokenRows(m.partyId)).toBe(1);
    const before = revokeCalls().length;
    const spy = vi.spyOn(host.simulators['federated-idp'], 'revoke');
    expect((await close(m)).body).toMatchObject({ state: 'closed' });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('apple', TOKEN, `closure:${m.partyId}:apple-revoke`);
    expect(revokeCalls().slice(before)).toEqual([{ provider: 'apple', refreshToken: TOKEN }]);
    expect(await tokenRows(m.partyId)).toBe(0);
    expect(await cases(m.partyId)).toEqual([]);
    expect(await app.services.closure.close(m.partyId, NOW)).toMatchObject({ state: 'closed' });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('a Google link, a passkey only, and an Apple link without a stored token trigger no revoke', async () => {
    const g = await register('+12125550402');
    await app.services.socialLinks.link(g.partyId, 'google', { subject: `google-${g.partyId}`, refreshToken: TOKEN });
    const p = await register('+12125550403');
    const a = await register('+12125550404');
    await linkApple(a.partyId, false);
    const spy = vi.spyOn(host.simulators['federated-idp'], 'revoke');
    for (const m of [g, p, a]) expect((await close(m, `closure-${m.partyId}`)).body).toMatchObject({ state: 'closed' });
    expect(spy).not.toHaveBeenCalled();
    expect(await cases(a.partyId)).toEqual([]);
    spy.mockRestore();
  });

  it('a revoke with no answer does not block the closure: the link ends, and after the last try one case with no token in it', async () => {
    const m = await register('+12125550405');
    await linkApple(m.partyId);
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'info')];
    const spy = vi.spyOn(host.simulators['federated-idp'], 'revoke').mockRejectedValue(new FederatedIdPError('PROVIDER_UNAVAILABLE', `down, token ${TOKEN}`));
    const r = await close(m);
    expect(r.body).toMatchObject({ state: 'closed' });
    expect(JSON.stringify(r.body)).not.toContain(TOKEN);
    expect(await tokenRows(m.partyId)).toBe(0);
    expect(await cases(m.partyId)).toEqual([]);
    // A second close finds no token and asks no more.
    await app.services.closure.close(m.partyId, NOW);
    expect(spy).toHaveBeenCalledTimes(3);
    const revoker = new SocialTokenRevoker({ db, links: app.services.socialLinks, port: () => host.simulators['federated-idp'] });
    const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
    for (const at of [10, 70, 430]) await revoker.sweep(later(at));
    const rows = await cases(m.partyId);
    expect(rows).toEqual([{ kind: 'apple_revoke_failed', severity: 'high', payload: { partyId: m.partyId, provider: 'apple', failure: 'PROVIDER_UNAVAILABLE', lastTriedAt: later(430).toISOString() } }]);
    expect(JSON.stringify(rows)).not.toContain(TOKEN);
    for (const l of logs) {
      expect(JSON.stringify(l.mock.calls)).not.toContain(TOKEN);
      l.mockRestore();
    }
    spy.mockRestore();
  });

  it('a refund that fails leaves the account open and the Apple token untouched', async () => {
    const m = await register('+12125550406');
    await linkApple(m.partyId);
    await load(m, 1_500n, 'pm_norefund');
    const spy = vi.spyOn(host.simulators['federated-idp'], 'revoke');
    expect((await close(m, 'closure-norefund')).body).not.toMatchObject({ state: 'closed' });
    expect(spy).not.toHaveBeenCalled();
    expect(await tokenRows(m.partyId)).toBe(1);
    spy.mockRestore();
  });

  it('a crash after the account closed but before the revoke is mended by closing again', async () => {
    const m = await register('+12125550407');
    await linkApple(m.partyId);
    await app.services.identity.setUserStatus(m.partyId, 'closed'); // the state a crash leaves behind
    const spy = vi.spyOn(host.simulators['federated-idp'], 'revoke');
    await app.services.closure.close(m.partyId, NOW);
    expect(spy).toHaveBeenCalledWith('apple', TOKEN, `closure:${m.partyId}:apple-revoke`);
    expect(await tokenRows(m.partyId)).toBe(0);
    spy.mockRestore();
  });

  it('a crash between the revoke and the erase ends with no token after a retry, the revoke replayed under the same key', async () => {
    const m = await register('+12125550408');
    const before = revokeCalls().filter((c) => c.refreshToken === TOKEN).length;
    await linkApple(m.partyId);
    const erase = vi.spyOn(app.services.socialLinks, 'unlink').mockRejectedValueOnce(new Error('connection lost'));
    const spy = vi.spyOn(host.simulators['federated-idp'], 'revoke');
    await expect(app.services.closure.close(m.partyId, NOW)).rejects.toThrow('connection lost');
    expect(await tokenRows(m.partyId)).toBe(1);
    expect((await app.services.identity.findUser(m.partyId))!.status).toBe('closed');
    await app.services.closure.close(m.partyId, NOW);
    expect(await tokenRows(m.partyId)).toBe(0);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(new Set(spy.mock.calls.map((c) => c[2]))).toEqual(new Set([`closure:${m.partyId}:apple-revoke`]));
    // The adapter's idempotency store answered the second call from the first: one revoke reached the IdP.
    expect(revokeCalls().filter((c) => c.refreshToken === TOKEN && c.provider === 'apple').length).toBe(before + 1);
    erase.mockRestore();
    spy.mockRestore();
  });
});

// T-1917: a closed account keeps no Apple or Google link and no flow.
describe('closure ends the links (T-1917, TST-AUTH-013)', () => {
  const idp = () => host.simulators['federated-idp'];
  const linkBoth = async (partyId: string) => {
    await app.services.socialLinks.link(partyId, 'apple', { subject: `apple-${partyId}`, refreshToken: 'r.t1917-closure' });
    await app.services.socialLinks.link(partyId, 'google', { subject: `google-${partyId}` });
  };
  const flow = async (partyId: string) => {
    const state = `state-${partyId}-${Math.random()}`;
    await app.services.identity.saveSocialFlow({ flowId: randomUUID(), state, mode: 'link', provider: 'google', deviceId: 'd', challenge: 'c', nonce: 'n', partyId, sessionId: randomUUID() }, NOW.toISOString());
    return state;
  };

  it('revokes first, then both links and the flows are gone, and another member can link the same subjects', async () => {
    const m = await register('+12125550421');
    await linkBoth(m.partyId);
    const state = await flow(m.partyId);
    const real = idp().revoke.bind(idp());
    const atRevoke: unknown[] = [];
    const spy = vi.spyOn(idp(), 'revoke').mockImplementationOnce(async (...args) => {
      atRevoke.push(await app.services.identity.listSocialLinks(m.partyId));
      return real(...args);
    });
    expect((await close(m)).body).toMatchObject({ state: 'closed' });
    spy.mockRestore();
    expect(atRevoke).toEqual([['apple', 'google']]);
    expect(await app.services.identity.listSocialLinks(m.partyId)).toEqual([]);
    expect(await app.services.identity.takeSocialState(state, NOW.toISOString())).toBeUndefined();
    const other = await register('+12125550422');
    await app.services.socialLinks.link(other.partyId, 'apple', { subject: `apple-${m.partyId}` });
    await app.services.socialLinks.link(other.partyId, 'google', { subject: `google-${m.partyId}` });
    // A repeat is harmless and takes nothing from the other member.
    await app.services.closure.close(m.partyId, NOW);
    expect(await app.services.identity.listSocialLinks(other.partyId)).toEqual(['apple', 'google']);
  });

  it('a Google link alone, and a closure the mend sweep finishes, end with no link', async () => {
    const g = await register('+12125550423');
    await app.services.socialLinks.link(g.partyId, 'google', { subject: `google-${g.partyId}` });
    await close(g);
    expect(await app.services.identity.listSocialLinks(g.partyId)).toEqual([]);

    const m = await register('+12125550424');
    await linkBoth(m.partyId);
    const stop = vi.spyOn(SocialTokenRevoker.prototype, 'revokeForClosure').mockRejectedValueOnce(new Error('connection lost'));
    expect((await close(m)).status).not.toBe(200);
    stop.mockRestore();
    expect(await app.services.identity.listSocialLinks(m.partyId)).toEqual(['apple', 'google']);
    const revoker = new SocialTokenRevoker({ db, links: app.services.socialLinks, port: () => idp() });
    await mendClosures({ db, audit: app.services.audit, identity: app.services.identity, tokens: app.services.tokens, approvals: app.services.approvals, revoker }, new Date(NOW.getTime() + 6 * 60_000), 500);
    expect(await app.services.identity.listSocialLinks(m.partyId)).toEqual([]);
  });

  it('erasing a closed account removes its flows', async () => {
    const m = await register('+12125550425');
    await close(m);
    const state = await flow(m.partyId);
    const kept = await flow(randomUUID());
    expect(await app.services.erasure.eraseClosed(m.partyId, NOW)).toBe(true);
    expect(await app.services.identity.takeSocialState(state, NOW.toISOString())).toBeUndefined();
    expect(await app.services.identity.takeSocialState(kept, NOW.toISOString())).toBeDefined();
  });
});

// T-0778: status resolves the pending refunds' vendor ids with one external_ref query, and nothing else changes.
describe('T-0778: closure status reads the pending refunds\' vendor ids in one query', () => {
  type Fate = 'pending' | 'settle' | 'fail' | 'noref';
  interface Spec {
    amounts: bigint[];
    fates: Fate[];
    /** Index of the load whose getRefund throws PROVIDER_UNAVAILABLE. */
    throwAt?: number | undefined;
  }
  interface Setup {
    m: Member;
    loadIds: string[];
    vendorIds: string[];
    vendorLoadIds: string[];
  }
  let phoneSeq = 0;
  const nextPhone = () => `+1212555${String(9000 + phoneSeq++)}`;
  const service = () => app.services.closure;

  /** A member with one pm_slowrefund load per amount, closed once so every load has a pending refund; then each refund meets its fate. */
  async function setup(spec: Spec): Promise<Setup> {
    const m = await register(nextPhone());
    const loadIds: string[] = [];
    const vendorLoadIds: string[] = [];
    for (const [i, amount] of spec.amounts.entries()) {
      const l = await load(m, amount, 'pm_slowrefund', `t0778-${m.partyId}-${i}`);
      loadIds.push(l.transfer.id);
      vendorLoadIds.push((await app.services.loads.vendorLoadOf(l.transfer.id))!);
    }
    const vendorIds: string[] = [];
    if (spec.amounts.length > 0) {
      expect((await service().close(m.partyId, NOW)).state).toBe('refunding');
      for (const [i, loadId] of loadIds.entries()) {
        const t = (await app.services.transfers.byKey(refundKey(m.partyId, loadId)))!;
        // The refunds were created at one clock reading, so their order is a tie on id; pin it to newest load first.
        await db.query(`update ops.transfer set created_at = $2::timestamptz where id = $1`, [t.id, new Date(NOW.getTime() + (loadIds.length - 1 - i) * 1_000).toISOString()]);
        const vendorId = (await refOf(db, 'refund', t.id, 'simulator'))!;
        vendorIds.push(vendorId);
        const fate = spec.fates[i]!;
        if (fate === 'settle') host.simulators.funding.settleRefund(vendorId);
        if (fate === 'fail') host.simulators.funding.settleRefund(vendorId, 'failed');
        if (fate === 'noref') await db.query(`delete from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [t.id]);
      }
    }
    return { m, loadIds, vendorIds, vendorLoadIds };
  }

  /** The pre-change body of ClosureService.status, verbatim but for the ref lookup going through refOf. */
  async function legacyStatus(partyId: string): Promise<ClosureView> {
    const s = service() as unknown as {
      d: { db: typeof db; port: { getRefund(id: string): Promise<unknown> }; provider: string; identity: { findUser(id: string): Promise<{ status: string } | undefined> } };
      refundTransfers(partyId: string): Promise<{ id: string; state: string }[]>;
      applyRefund(t: unknown, refund: unknown, now: Date): Promise<unknown>;
      settle(partyId: string, now: Date): Promise<ClosureView>;
      view(partyId: string, state: string, now: Date): Promise<ClosureView>;
    };
    const user = await s.d.identity.findUser(partyId);
    if (!user) throw new Error('NOT_FOUND');
    if (user.status === 'closed') return s.view(partyId, 'closed', NOW);
    const pending = (await s.refundTransfers(partyId)).filter((t) => t.state === 'submitted');
    if (pending.length === 0) return s.view(partyId, 'open', NOW);
    for (const t of pending) {
      const refundId = await refOf(s.d.db, 'refund', t.id, s.d.provider);
      if (refundId) await s.applyRefund(t, await s.d.port.getRefund(refundId), NOW);
    }
    return s.settle(partyId, NOW);
  }

  /** Runs status (new or the legacy body) and returns everything observable about the outcome, ids replaced by their position. */
  async function observe(which: 'new' | 'legacy', su: Setup, throwAt?: number | undefined) {
    const { m, loadIds, vendorIds, vendorLoadIds } = su;
    const funding = host.simulators.funding;
    const original = funding.getRefund.bind(funding);
    const calls: string[] = [];
    const spy = vi.spyOn(funding, 'getRefund').mockImplementation(async (id: string) => {
      calls.push(id);
      if (throwAt !== undefined && id === vendorIds[throwAt]) throw new FundingError('PROVIDER_UNAVAILABLE', 'vendor down');
      return original(id);
    });
    let outcome: { view: ClosureView } | { error: string };
    try {
      outcome = { view: which === 'new' ? await service().status(m.partyId, NOW) : await legacyStatus(m.partyId) };
    } catch (e) {
      // The code alone: the words of an outage are the API's own since T-2011.
      outcome = { error: (e as { code?: string }).code ?? (e as Error).message };
    } finally {
      spy.mockRestore();
    }
    const transfers = await Promise.all(loadIds.map(async (id) => (await app.services.transfers.byKey(refundKey(m.partyId, id)))!));
    const names = new Map<string, string>([[m.partyId, 'P']]);
    loadIds.forEach((id, i) => names.set(id, `L${i}`));
    transfers.forEach((t, i) => names.set(t.id, `R${i}`));
    vendorIds.forEach((id, i) => names.set(id, `V${i}`));
    vendorLoadIds.forEach((id, i) => names.set(id, `VL${i}`));
    const norm = (v: unknown) => {
      let j = JSON.stringify(v);
      for (const [from, to] of names) j = j.split(from).join(to);
      return JSON.parse(j) as unknown;
    };
    const ids = transfers.map((t) => t.id);
    const events = (await db.query<{ transfer_id: string; from_state: string | null; to_state: string; reason: string | null }>(`select transfer_id, from_state, to_state, reason from ops.transfer_event where transfer_id = any($1::uuid[]) order by id`, [ids])).rows;
    const journalRows = (await db.query<{ id: string; idempotency_key: string; kind: string; transfer_id: string; effective_at: string; metadata: unknown }>(`select j.id, j.idempotency_key, j.kind, j.transfer_id, j.effective_at::text, j.metadata from ledger.journal j where j.kind = 'refund' and j.transfer_id = any($1::uuid[]) order by (select min(p.id) from ledger.posting p where p.journal_id = j.id)`, [ids])).rows;
    const journals = [];
    for (const j of journalRows) {
      const postings = (await db.query<{ type: string; currency: string; amount_minor: string }>(`select a.type::text, p.currency::text, p.amount_minor::text from ledger.posting p join ledger.account a on a.id = p.account_id where p.journal_id = $1 order by p.id`, [j.id])).rows;
      journals.push({ key: j.idempotency_key, kind: j.kind, transfer: j.transfer_id, effectiveAt: j.effective_at, metadata: j.metadata, postings });
    }
    const refs = (await db.query<{ entity_id: string; external_id: string }>(`select entity_id, external_id from ops.external_ref where entity_type = 'refund' and entity_id = any($1::uuid[]) order by external_id`, [ids])).rows;
    const audits = (await db.query<{ action: string; payload: unknown }>(`select action, payload from audit.entry where subject = $1 order by id`, [m.partyId])).rows;
    return norm({
      outcome,
      calls,
      transfers: transfers.map((t) => ({ state: t.state, failureCode: t.failureCode ?? null, amount: toWire(t.amount), settled: t.journalId !== undefined })),
      events,
      journals,
      refs,
      audits: audits.map((a) => ({ action: a.action, payload: a.payload })),
      userStatus: (await app.services.identity.findUser(m.partyId))!.status,
      purses: (await app.services.accounts.purses(m.partyId)).map((p) => ({ c: p.currency, a: p.available.minor.toString(), h: p.holds.minor.toString() })),
    }) as { outcome: { view?: ClosureView; error?: string }; calls: string[]; journals: { key: string }[]; transfers: { state: string }[]; events: unknown[]; audits: unknown[]; userStatus: string; refs: unknown[]; purses: unknown[] };
  }

  /** Counts statements that read ops.external_ref while `fn` runs. */
  async function refQueries(fn: () => Promise<unknown>): Promise<number> {
    const spy = vi.spyOn(db, 'query');
    try {
      await fn();
      return spy.mock.calls.filter((c) => /external_ref/.test(String(c[0]))).length;
    } finally {
      spy.mockRestore();
    }
  }

  // ---- characterization: green before and after ----

  it('three submitted refunds, one without a ref: the other two are asked at the vendor and applied in refund order; the closure keeps refunding', async () => {
    const su = await setup({ amounts: [1_100n, 2_200n, 3_300n], fates: ['settle', 'noref', 'settle'] });
    const o = await observe('new', su);
    expect(o.outcome.view).toMatchObject({ state: 'refunding' });
    // Refunds were created newest load first (L2, L1, L0); the vendor is asked in that order and the one without a ref is skipped.
    expect(o.calls).toEqual(['V2', 'V0']);
    expect(o.transfers.map((t) => t.state)).toEqual(['settled', 'submitted', 'settled']);
    expect(o.journals.map((j) => j.key)).toEqual([`${refundSettleKey(`closure:P:L2`)}`, `${refundSettleKey(`closure:P:L0`)}`]);
    expect(o.userStatus).toBe('active');
    // The same call again is a replay: nothing new is posted, the same two are asked again.
    const again = await observe('new', su);
    expect(again.journals).toEqual(o.journals);
    expect(again.events).toEqual(o.events);
    expect(again.outcome).toEqual(o.outcome);
    // The two settled refunds are not asked about again, and the one without a ref never is.
    expect(again.calls).toEqual([]);
  });

  it('only a refund link under this provider and entity type counts: a link elsewhere is a refund without a ref', async () => {
    const su = await setup({ amounts: [1_000n, 2_000n], fates: ['settle', 'settle'] });
    const t0 = (await app.services.transfers.byKey(refundKey(su.m.partyId, su.loadIds[0]!)))!;
    const t1 = (await app.services.transfers.byKey(refundKey(su.m.partyId, su.loadIds[1]!)))!;
    // L0's refund keeps only a link under another provider; L1's keeps only a link of another entity type.
    await db.query(`update ops.external_ref set provider = 'other-vendor' where entity_type = 'refund' and entity_id = $1`, [t0.id]);
    await db.query(`update ops.external_ref set entity_type = 'transfer' where entity_type = 'refund' and entity_id = $1`, [t1.id]);
    const o = await observe('new', su);
    expect(o.calls).toEqual([]);
    expect(o.transfers.map((t) => t.state)).toEqual(['submitted', 'submitted']);
    expect(o.outcome.view).toMatchObject({ state: 'refunding' });
  });

  it('every refund confirmed: the account closes once, with one audit entry', async () => {
    const su = await setup({ amounts: [900n, 1_800n], fates: ['settle', 'settle'] });
    const o = await observe('new', su);
    expect(o.outcome.view).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }, { state: 'settled' }] });
    expect(o.userStatus).toBe('closed');
    expect(o.audits.filter((a) => (a as { action: string }).action === 'account.closed')).toHaveLength(1);
  });

  it('one refund the vendor refuses fails its transfer and blocks the closure; a pending one stays submitted', async () => {
    const su = await setup({ amounts: [700n, 1_400n, 2_100n], fates: ['fail', 'pending', 'settle'] });
    const o = await observe('new', su);
    expect(o.transfers.map((t) => t.state)).toEqual(['failed', 'submitted', 'settled']);
    expect(o.outcome.view).toMatchObject({ state: 'refunding' });
    expect(o.calls).toEqual(['V2', 'V1', 'V0']);
  });

  it('a vendor error on the second refund propagates after the first was applied; the third is not asked; a retry finishes', async () => {
    const su = await setup({ amounts: [600n, 1_200n, 1_800n], fates: ['settle', 'settle', 'settle'] });
    const o = await observe('new', su, 1);
    expect(o.outcome.error).toBe('PROVIDER_UNAVAILABLE');
    expect(o.calls).toEqual(['V2', 'V1']);
    expect(o.transfers.map((t) => t.state)).toEqual(['submitted', 'submitted', 'settled']);
    const retry = await observe('new', su);
    expect(retry.outcome.view).toMatchObject({ state: 'closed' });
    expect(retry.transfers.map((t) => t.state)).toEqual(['settled', 'settled', 'settled']);
    expect(retry.journals).toHaveLength(3);
  });

  it('one pending refund, and none at all, report the same as before', async () => {
    const one = await setup({ amounts: [1_000n], fates: ['settle'] });
    expect((await observe('new', one)).outcome.view).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
    const none = await setup({ amounts: [], fates: [] });
    const o = await observe('new', none, undefined);
    expect(o.outcome.view).toMatchObject({ state: 'open', refunds: [] });
    expect(o.calls).toEqual([]);
  });

  // ---- statement count ----

  it('status with three submitted refunds, one without a ref, issues one external_ref query', async () => {
    const su = await setup({ amounts: [1_100n, 2_200n, 3_300n], fates: ['settle', 'noref', 'settle'] });
    expect(await refQueries(() => service().status(su.m.partyId, NOW))).toBe(1);
  });

  it('one submitted refund: one external_ref query', async () => {
    const su = await setup({ amounts: [1_500n], fates: ['pending'] });
    expect(await refQueries(() => service().status(su.m.partyId, NOW))).toBe(1);
  });

  it('a closed account and an account with no pending refunds issue no external_ref query', async () => {
    const none = await setup({ amounts: [], fates: [] });
    expect(await refQueries(() => service().status(none.m.partyId, NOW))).toBe(0);
    const done = await setup({ amounts: [800n], fates: ['settle'] });
    await service().status(done.m.partyId, NOW);
    expect((await app.services.identity.findUser(done.m.partyId))!.status).toBe('closed');
    expect(await refQueries(() => service().status(done.m.partyId, NOW))).toBe(0);
    // The vendor refused the only refund: it failed, the account stays open, and nothing is pending any more.
    const blocked = await setup({ amounts: [800n], fates: ['fail'] });
    await service().status(blocked.m.partyId, NOW);
    expect(await refQueries(() => service().status(blocked.m.partyId, NOW))).toBe(0);
  });

  // ---- differential: the new status against the pre-change body, over random scenarios ----

  it('matches the pre-change status byte for byte over random scenarios (views, calls, journals, events, refs, errors)', { timeout: 120_000 }, async () => {
    // mulberry32: a small seeded generator, so a failing scenario replays.
    let seed = 0x778;
    const rnd = (n: number) => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return (((t ^ (t >>> 14)) >>> 0) % n);
    };
    const fateOf = (): Fate => (['pending', 'settle', 'fail', 'noref'] as const)[rnd(4)]!;
    const seen = { empty: 0, closed: 0, refunding: 0, blocked: 0, error: 0, settledThenOpen: 0, noref: 0, many: 0 };
    for (let run = 0; run < 24; run++) {
      const n = run === 0 ? 0 : 1 + rnd(5);
      const amounts = Array.from({ length: n }, () => BigInt(500 + rnd(9_000)));
      const fates = Array.from({ length: n }, fateOf);
      const throwAt = n > 0 && rnd(3) === 0 ? rnd(n) : undefined;
      const spec: Spec = { amounts, fates, throwAt };
      const a = await setup(spec);
      const b = await setup(spec);
      const viaNew = await observe('new', a, throwAt);
      const viaOld = await observe('legacy', b, throwAt);
      expect(viaNew, JSON.stringify({ run, amounts: amounts.map(String), fates, throwAt })).toEqual(viaOld);
      // And once more (a replay, or the retry after an error): still identical, down to the vendor calls it makes.
      const replayNew = await observe('new', a);
      expect(replayNew, JSON.stringify({ run, replay: true })).toEqual(await observe('legacy', b));
      if (n === 0) seen.empty++;
      if (n >= 3) seen.many++;
      if (viaNew.outcome.error) seen.error++;
      else seen[viaNew.outcome.view!.state as 'closed' | 'refunding' | 'blocked']++;
      if (fates.includes('noref')) seen.noref++;
      if (viaNew.transfers.some((t) => t.state === 'settled') && viaNew.transfers.some((t) => t.state === 'submitted')) seen.settledThenOpen++;
    }
    // The generator must reach every branch, or the comparison proves little.
    expect(seen.empty).toBeGreaterThan(0);
    expect(seen.closed).toBeGreaterThan(0);
    expect(seen.refunding).toBeGreaterThan(0);
    expect(seen.blocked + seen.error).toBeGreaterThan(0);
    expect(seen.error).toBeGreaterThan(0);
    expect(seen.noref).toBeGreaterThan(0);
    expect(seen.settledThenOpen).toBeGreaterThan(0);
    expect(seen.many).toBeGreaterThan(0);
  });
});

// T-1261 (REQ-WAL-005, REQ-AUTH-005): erasure at closure is retried until it holds, and it is atomic with its audit row.
describe('T-1261: erasure survives a crash and an audit failure', () => {
  let edb: TestDatabase;
  let eapp: App;
  const epii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

  beforeAll(async () => {
    edb = await createTestDatabase();
    const ehost = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
    eapp = approvalsAsGiven(createApp({ db: edb, registry: ehost.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'phase1.accountErasure': true }), pii: epii, identity: new PostgresIdentityRepository(edb, epii) }));
  }, 60_000);
  afterAll(async () => edb.close());

  async function member(phone: string): Promise<string> {
    const s = eapp.services;
    const started = await s.otp.start({ phone, locale: 'en' });
    const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Dana' });
    const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Dana', response: await device.register(r1.options!) });
    return (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
  }
  const state = async (partyId: string) => (await edb.query<{ status: string; erased_at: Date | null; passkeys: number }>(`select status::text, erased_at, (select count(*)::int from identity.passkey p where p.party_id = u.party_id) as passkeys from identity.user_account u where party_id = $1`, [partyId])).rows[0]!;
  const erasedRows = async (partyId: string) => (await edb.query<{ n: number }>(`select count(*)::int as n from audit.entry where action = 'account.erased' and subject = $1`, [partyId])).rows[0]!.n;

  it('a crash after closed, in the erasure: the second call erases, the third is a no-op that still answers closed; one audit row', async () => {
    const partyId = await member('+12125550701');
    const crash = vi.spyOn(ErasureService.prototype, 'eraseClosed').mockRejectedValueOnce(new Error('connection lost'));
    await expect(eapp.services.closure.close(partyId, NOW)).rejects.toThrow('connection lost');
    expect(await state(partyId)).toMatchObject({ status: 'closed', erased_at: null, passkeys: 1 });
    expect(await erasedRows(partyId)).toBe(0);

    expect((await eapp.services.closure.close(partyId, NOW)).state).toBe('closed');
    expect(await state(partyId)).toMatchObject({ status: 'closed', passkeys: 0 });
    expect((await state(partyId)).erased_at).not.toBeNull();
    expect(await erasedRows(partyId)).toBe(1);

    expect((await eapp.services.closure.close(partyId, NOW)).state).toBe('closed');
    expect(await erasedRows(partyId)).toBe(1);
    crash.mockRestore();
  });

  it('a failing audit write rolls the erasure back; the retry erases once and leaves exactly one account.erased row', async () => {
    const partyId = await member('+12125550702');
    const original = eapp.services.audit.record.bind(eapp.services.audit);
    const spy = vi.spyOn(eapp.services.audit, 'record').mockImplementation(async (input, now, db) => {
      if (input.action === 'account.erased') throw new Error('audit unavailable');
      return original(input, now, db);
    });
    await expect(eapp.services.closure.close(partyId, NOW)).rejects.toThrow('audit unavailable');
    expect(await state(partyId)).toMatchObject({ status: 'closed', erased_at: null, passkeys: 1 });
    expect(await erasedRows(partyId)).toBe(0);
    spy.mockRestore();

    await eapp.services.closure.close(partyId, NOW);
    expect(await state(partyId)).toMatchObject({ status: 'closed', passkeys: 0 });
    expect(await erasedRows(partyId)).toBe(1);
    await eapp.services.closure.close(partyId, NOW);
    expect(await erasedRows(partyId)).toBe(1);
  });
});

// T-1865 (REQ-AGT-008): closing an account ends its assistants.
describe('TST-AGT-008: closing revokes the member\'s active grants (T-1865)', () => {
  /** Two assistants: a member has one active grant for each (T-2251). */
  const CLIENTS = ['https://assistant.example/oauth/client.json', 'https://second.example/oauth/client.json'];
  async function grants(partyId: string): Promise<void> {
    for (const client of CLIENTS) {
      await db.query(`insert into agent.client (client_id, name, metadata, fetched_at) values ($1, 'Assistant', '{}', now()) on conflict do nothing`, [client]);
      await db.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at) values ($1, $2, $3, $4, 'active', $5)`, [uuidv7(), client, partyId, ['balances:read'], NOW]);
    }
  }
  const read = async (partyId: string) => (await db.query<{ status: string; revoked_at: string | Date | null }>('select status, revoked_at from agent.grant where party_id = $1 order by id', [partyId])).rows.map((r) => [r.status, r.revoked_at === null ? null : new Date(r.revoked_at).toISOString()]);
  const markers = async (partyId: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ops.workflow_marker where kind = 'account_closed_grants' and subject_id = $1`, [partyId])).rows[0]!.n;
  const revoked = ['revoked', NOW.toISOString()];
  const active = ['active', null];

  it('closing an empty account revokes both grants and writes one marker (mcp.enabled off); Close again writes nothing more', async () => {
    const m = await register('+12125550501');
    await grants(m.partyId);
    expect((await close(m)).body).toMatchObject({ state: 'closed' });
    expect(await read(m.partyId)).toEqual([revoked, revoked]);
    expect(await markers(m.partyId)).toBe(1);
    // The grants are ended inside a transaction, so its statements are the ones read.
    const original = db.transaction.bind(db);
    const statements: string[] = [];
    const transaction = vi.spyOn(db, 'transaction').mockImplementation(((fn) => original((tx) => fn({ query: (t, p) => (statements.push(t), tx.query(t, p)) }))) as typeof db.transaction);
    await app.services.closure.close(m.partyId, new Date(NOW.getTime() + 60_000));
    expect(statements.filter((text) => /update agent\.grant/.test(text))).toEqual([]);
    transaction.mockRestore();
    expect(await read(m.partyId)).toEqual([revoked, revoked]);
    expect(await markers(m.partyId)).toBe(1);
  });

  it('a closure that is blocked or still refunding leaves the grants active', async () => {
    const blocked = await register('+12125550502');
    await load(blocked, 2_000n, 'pm_norefund');
    const refunding = await register('+12125550503');
    await load(refunding, 4_500n, 'pm_slowrefund');
    for (const [m, state] of [[blocked, 'blocked'], [refunding, 'refunding']] as const) {
      await grants(m.partyId);
      expect((await close(m, `closure-${m.partyId}`)).body).toMatchObject({ state });
      expect(await read(m.partyId)).toEqual([active, active]);
      expect(await markers(m.partyId)).toBe(0);
    }
  });
});

describe('TST-AUTH-003: the 24-hour recovery hold covers closing an account (T-1887)', () => {
  // The last minute of a hold: it started RECOVERY_HOLD_MS before `until`.
  const started = NOW.getTime() + 60_000 - RECOVERY_HOLD_MS;
  const until = new Date(started + RECOVERY_HOLD_MS);
  const before = new Date(until.getTime() - 1);
  const refusal = { status: 403, body: { code: 'RECOVERY_HOLD', restrictedUntil: until.toISOString() } };

  /** Puts a member into the hold, with a token and a step-up issued inside it. */
  async function hold(m: Member): Promise<Member> {
    const s = app.services;
    await s.identity.setRestriction(m.partyId, until.toISOString(), 'otp_recovery');
    const access = (await s.tokens.issue({ partyId: m.partyId, deviceId: 'iphone-1', roles: ['member'] })).accessToken;
    const principal = await s.tokens.verifyAccess(access);
    const su = await s.stepUp.start(principal);
    return { ...m, access, stepUp: (await s.stepUp.complete(principal, await m.device.authenticate(su.options))).stepUpToken };
  }
  const written = async (partyId: string) => ({
    transfers: (await db.query('select * from ops.transfer order by id')).rows,
    events: (await db.query('select count(*)::int as n from ops.transfer_event')).rows[0],
    journals: (await db.query('select count(*)::int as n from ledger.journal')).rows[0],
    autoReload: (await db.query('select * from ops.auto_reload where party_id = $1', [partyId])).rows,
    audit: (await db.query('select count(*)::int as n from audit.entry')).rows[0],
    status: (await app.services.identity.findUser(partyId))!.status,
  });

  it('closing is refused to the last millisecond, writes nothing and calls no provider, and works when the hold ends', async () => {
    const signedUp = await register('+12125550601');
    await load(signedUp, 3_000n);
    await app.services.autoReload.set(signedUp.partyId, (await usd(signedUp.partyId)).id, { threshold: { minor: '1000', currency: 'USD' }, target: { minor: '2000', currency: 'USD' }, method: 'card', paymentMethodId: 'pm_ok' }, NOW);
    const m = await hold(signedUp);
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    const untouched = await written(m.partyId);
    for (const at of [NOW, before]) expect(await close(m, 'held-closure-1', at)).toMatchObject(refusal);
    expect(refund).not.toHaveBeenCalled();
    expect(await written(m.partyId)).toEqual(untouched);
    expect(await close(m, 'held-closure-1', until)).toMatchObject({ status: 200, body: { state: 'closed' } });
    expect(refund).toHaveBeenCalledTimes(1);
    refund.mockRestore();
  });

  it('a closure started before the hold: its refund settles through GET /me/closure, and closing waits for the Close after the hold (T-2014)', async () => {
    const signedUp = await register('+12125550602');
    await load(signedUp, 4_500n, 'pm_slowrefund');
    expect((await close(signedUp, 'held-closure-2')).body).toMatchObject({ state: 'refunding' });
    const m = await hold(signedUp);
    expect(await close(m, 'held-closure-2')).toMatchObject(refusal);
    const refundId = (await db.query<{ external_id: string }>(`select x.external_id from ops.external_ref x join ops.transfer t on t.id = x.entity_id where x.entity_type = 'refund' and t.from_party_id = $1`, [m.partyId])).rows[0]!.external_id;
    host.simulators.funding.settleRefund(refundId);
    expect(await status(m)).toMatchObject({ status: 200, body: { state: 'open', refunds: [{ state: 'settled' }] } });
    expect((await app.services.identity.findUser(m.partyId))!.status).toBe('active');
    expect(await close(m, 'held-closure-3', until)).toMatchObject({ status: 200, body: { state: 'closed' } });
  });
});

describe('TST-WAL-005: the last active admin of an institution hands over before closing (REQ-INS-020, T-2120)', () => {
  afterEach(() => void vi.restoreAllMocks());

  const BLOCKED = { state: 'blocked', blockedReason: 'LAST_INSTITUTION_ADMIN' };
  const institution = async (): Promise<string> => {
    const id = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Example School', 'US')`, [id]);
    return id;
  };
  const seat = (partyId: string, institutionId: string, role: 'admin' | 'finance' | 'staff', active = true) => db.query('insert into org.staff (party_id, institution_id, role, active) values ($1, $2, $3, $4)', [partyId, institutionId, role, active]);
  const accountStatus = async (m: Member) => (await app.services.identity.findUser(m.partyId))!.status;
  const count = async (sql: string, p: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, p)).rows[0]!.n;

  it('the only active admin is blocked before anything changes: no refund, no auto-reload change, no case, no marker', async () => {
    const m = await register('+12125550701');
    await load(m, 3_000n);
    const purse = await usd(m.partyId);
    await app.services.autoReload.set(m.partyId, purse.id, { threshold: { minor: '1000', currency: 'USD' }, target: { minor: '2000', currency: 'USD' }, method: 'card', paymentMethodId: 'pm_ok' }, NOW);
    await seat(m.partyId, await institution(), 'admin');
    const cases = await count('ops.case');
    const asked = vi.spyOn(host.simulators.funding, 'refund');
    const r = await close(m, 'last-admin-1');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ...BLOCKED, refunds: [] });
    expect(asked).not.toHaveBeenCalled();
    expect(await count(`ops.transfer where kind = 'refund' and from_party_id = $1`, [m.partyId])).toBe(0);
    expect((await app.services.autoReload.byAccount(purse.id))!.enabled).toBe(true);
    expect((await usd(m.partyId)).available.minor).toBe(3_000n);
    expect(await count('ops.case')).toBe(cases);
    expect(await count(`ops.workflow_marker where kind = 'account_closed' and subject_id = $1`, [m.partyId])).toBe(0);
    expect(await accountStatus(m)).toBe('active');
  });

  it.each([
    ['+12125550702', 'finance', true],
    ['+12125550703', 'staff', true],
    ['+12125550704', 'admin', false],
  ] as const)('%s: a %s seat (active: %s) does not hold the account open', async (phone, role, active) => {
    const m = await register(phone);
    await seat(m.partyId, await institution(), role, active);
    expect((await close(m, 'no-admin-seat')).body).toMatchObject({ state: 'closed' });
  });

  it('a second active admin lets the account close; once that one is closed it no longer counts, and naming another lets the first close', async () => {
    const [first, second, third] = [await register('+12125550705'), await register('+12125550706'), await register('+12125550707')];
    const inst = await institution();
    await seat(first.partyId, inst, 'admin');
    await seat(second.partyId, inst, 'admin');
    expect((await close(second, 'second-admin')).body).toMatchObject({ state: 'closed' });
    expect((await close(first, 'first-admin-1')).body).toMatchObject(BLOCKED);
    expect(await accountStatus(first)).toBe('active');
    await seat(third.partyId, inst, 'admin');
    expect((await close(first, 'first-admin-2')).body).toMatchObject({ state: 'closed' });
  });

  it('a finance seat, an inactive admin or an admin of another institution is not the second admin', async () => {
    const [m, elsewhere, gone, finance] = [await register('+12125550708'), await register('+12125550709'), await register('+12125550710'), await register('+12125550715')];
    const inst = await institution();
    await seat(m.partyId, inst, 'admin');
    await seat(elsewhere.partyId, await institution(), 'admin');
    await seat(gone.partyId, inst, 'admin', false);
    await seat(finance.partyId, inst, 'finance');
    expect((await close(m, 'alone-admin')).body).toMatchObject(BLOCKED);
  });

  it("the worker's follow of a refund that settled leaves the last admin's account open and the refund settled", async () => {
    const [m, other] = [await register('+12125550711'), await register('+12125550712')];
    const l = await load(m, 4_500n, 'pm_slowrefund');
    expect((await close(m, 'follow-admin-1')).body).toMatchObject({ state: 'refunding' });
    const inst = await institution();
    await seat(m.partyId, inst, 'admin');
    const refund = (await app.services.transfers.byKey(refundKey(m.partyId, l.transfer.id)))!;
    host.simulators.funding.settleRefund((await refOf(db, 'refund', refund.id, 'simulator'))!);
    await app.services.closure.follow(refund.id, NOW);
    expect((await app.services.transfers.get(refund.id))!.state).toBe('settled');
    expect(await accountStatus(m)).toBe('active');
    expect((await close(m, 'follow-admin-2')).body).toMatchObject({ ...BLOCKED, refunds: [{ state: 'settled' }] });
    await seat(other.partyId, inst, 'admin');
    expect((await close(m, 'follow-admin-3')).body).toMatchObject({ state: 'closed' });
  });

  it('a seat that appears after the institution lock was chosen leaves the account open for the next Close', async () => {
    const [m, other] = [await register('+12125550713'), await register('+12125550714')];
    const inst = await institution();
    await seat(other.partyId, inst, 'admin');
    const real = db.transaction.bind(db);
    let seated = false;
    vi.spyOn(db, 'transaction').mockImplementation((fn) =>
      real((tx) =>
        fn({
          query: async <R,>(text: string, params?: readonly unknown[]) => {
            if (!seated && text.includes('institution-staff:') && params?.[0] === m.partyId) {
              seated = true;
              await tx.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [m.partyId, inst]);
            }
            return tx.query<R>(text, params);
          },
        }),
      ),
    );
    expect((await close(m, 'moved-seat-1')).body).toMatchObject({ state: 'open' });
    expect(seated).toBe(true);
    expect(await accountStatus(m)).toBe('active');
    expect((await close(m, 'moved-seat-2')).body).toMatchObject({ state: 'closed' });
  });
});

describe('TST-WAL-005, TST-INS-020: closing ends the sessions and the staff membership (T-2121)', () => {
  afterEach(() => void vi.restoreAllMocks());

  const institution = async (): Promise<string> => {
    const id = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Example School', 'US')`, [id]);
    return id;
  };
  const get = (token: string, url: string) => dispatch(app, { method: 'GET', url, headers: { authorization: `Bearer ${token}` }, rawBody: '', now: NOW });
  const staffAudit = async (partyId: string) => (await db.query<{ action: string; actor_id: string; reason: string }>(`select action, actor_id, reason from audit.entry where subject = $1 and action like 'institution.staff.%' order by seq`, [partyId])).rows;
  const sessions = async (partyId: string) => (await app.services.identity.listSessions(partyId)).map((s) => s.revokedReason ?? 'live');
  const marked = async (partyId: string) => (await db.query<{ kind: string }>(`select kind from ops.workflow_marker where subject_id = $1 and kind in ('account_closed_sessions', 'account_closed_staff') order by kind`, [partyId])).rows.map((r) => r.kind);
  const roles = async (partyId: string) => (await app.services.identity.findUser(partyId))!.roles;

  it('a finance member closes: the staff row ends with one audit entry, the open grant and the sign-in link end, and the app and console tokens stop', async () => {
    const m = await register('+12125550801');
    const inst = await institution();
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [m.partyId, inst]);
    await app.services.identity.setUserRoles(m.partyId, ['member', 'org_finance']);
    const consoleToken = (await app.services.tokens.issue({ partyId: m.partyId, deviceId: 'web-1', roles: ['member', 'org_finance'] })).accessToken;
    const grant = await app.services.approvals.request({ kind: 'staff_grant', subject: `staff:${inst}:${m.partyId}:admin:t2121`, scope: `institution:${inst}`, requestedBy: { partyId: uuidv7(NOW), role: 'org_admin' }, payload: { institutionId: inst, partyId: m.partyId, role: 'admin', reason: 'r' } }, NOW);
    await new StaffIdpLinks({ db, audit: app.services.audit }).link(inst, `idp-${m.partyId}`, m.partyId, { actorId: m.partyId, actorRole: 'org_finance' }, NOW);
    expect((await get(consoleToken, '/v1/me/institution')).status).toBe(200);

    expect(await close(m, 'staff-finance-1')).toMatchObject({ status: 200, body: { state: 'closed', refunds: [] } });

    expect((await db.query('select role, active from org.staff where party_id = $1', [m.partyId])).rows).toEqual([{ role: 'finance', active: false }]);
    expect((await staffAudit(m.partyId)).filter((a) => a.action === 'institution.staff.remove')).toEqual([{ action: 'institution.staff.remove', actor_id: m.partyId, reason: 'account closed' }]);
    expect((await app.services.approvals.get(grant.id))!.status).toBe('expired');
    expect((await db.query('select 1 from org.staff_idp_link where party_id = $1 and unlinked_at is null', [m.partyId])).rows).toHaveLength(0);
    expect((await staffAudit(m.partyId)).filter((a) => a.action === 'institution.staff.idp_unlink')).toEqual([{ action: 'institution.staff.idp_unlink', actor_id: m.partyId, reason: 'account closed' }]);
    expect(await roles(m.partyId)).toEqual(['member']);
    expect(new Set(await sessions(m.partyId))).toEqual(new Set(['account_closed']));
    for (const token of [m.access, consoleToken]) await expect(app.services.tokens.verifyAccess(token)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect((await get(consoleToken, '/v1/me/institution')).status).toBe(401);
    expect((await status(m)).status).toBe(401);
    expect(await marked(m.partyId)).toEqual(['account_closed_sessions', 'account_closed_staff']);
    expect(await app.services.audit.verify()).toMatchObject({ ok: true });

    // Closing again through the service writes nothing more.
    await app.services.closure.close(m.partyId, NOW);
    expect((await staffAudit(m.partyId)).filter((a) => a.action === 'institution.staff.remove')).toHaveLength(1);
  });

  it('a plain member closes: the sessions end, both steps are marked and no staff entry is written', async () => {
    const m = await register('+12125550802');
    expect((await close(m, 'plain-closure-1')).body).toMatchObject({ state: 'closed' });
    expect(new Set(await sessions(m.partyId))).toEqual(new Set(['account_closed']));
    await expect(app.services.tokens.verifyAccess(m.access)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await staffAudit(m.partyId)).toEqual([]);
    expect(await marked(m.partyId)).toEqual(['account_closed_sessions', 'account_closed_staff']);
  });
});

describe('TST-WAL-005: a refund the provider cannot make goes to finance as a case (T-2132)', () => {
  afterEach(() => void vi.restoreAllMocks());
  const funding = () => host.simulators.funding;
  const close2 = (m: Member) => app.services.closure.close(m.partyId, NOW);
  const read = (m: Member) => app.services.closure.status(m.partyId, NOW);
  const keyOf = (m: Member, l: { transfer: { id: string } }) => refundKey(m.partyId, l.transfer.id);
  const refundOf = async (key: string) => (await app.services.transfers.byKey(key))!;
  const purse = async (m: Member, currency: 'USD' | 'ILS' = 'USD') => {
    const p = (await app.services.accounts.purses(m.partyId)).find((x) => x.currency === currency)!;
    return [p.available.minor, p.holds.minor];
  };
  const steps = async (key: string) =>
    (await db.query<{ step: string }>(`select substr(j.idempotency_key, length(t.idempotency_key) + 2) as step from ledger.journal j join ops.transfer t on t.id = j.transfer_id where t.idempotency_key = $1 order by j.id`, [key])).rows.map((r) => r.step);
  const casesOf = async (partyId: string) =>
    (await db.query<{ kind: string; dedupe_key: string; severity: string; status: string; payload: Record<string, unknown> }>(`select kind, dedupe_key, severity::text, status::text, payload from ops.case where kind = 'closure_refund_by_hand' and payload->>'partyId' = $1 order by opened_at, id`, [partyId])).rows;
  const marks = async (refundId: string) => (await db.query(`select 1 from ops.workflow_marker where kind = 'closure_refund_by_hand' and subject_id = $1`, [refundId])).rows.length;
  const no = () => new FundingError('UNSUPPORTED_METHOD', 'no refunds here');
  /** The provider has no refund, for every load or for these vendor loads alone. */
  const noRefund = (...vendorLoads: string[]) => {
    const real = funding().refund.bind(funding());
    return vi.spyOn(funding(), 'refund').mockImplementation(async (input, key) => {
      if (vendorLoads.length === 0 || vendorLoads.includes(input.loadId)) throw no();
      return real(input, key);
    });
  };
  const vendorOf = async (l: { transfer: { id: string } }) => (await app.services.loads.vendorLoadOf(l.transfer.id))!;

  it('the refund stays submitted with its amount aside, one case for finance, and no later Close, read or worker run asks or changes anything', async () => {
    const m = await register('+12125557701');
    const l = await load(m, 3_000n);
    const key = keyOf(m, l);
    const ask = noRefund();
    expect((await close(m)).body).toMatchObject({ state: 'refunding', refunds: [{ amount: { minor: '3000', currency: 'USD' }, state: 'pending' }] });
    const refund = await refundOf(key);
    expect(refund.state).toBe('submitted');
    expect(await purse(m)).toEqual([0n, 3_000n]);
    expect(await steps(key)).toEqual(['hold']);
    expect(await marks(refund.id)).toBe(1);
    const opened = await casesOf(m.partyId);
    expect(opened).toEqual([
      {
        kind: 'closure_refund_by_hand', dedupe_key: `closure_refund_by_hand:${refund.id}`, severity: 'high', status: 'open',
        payload: { transferId: refund.id, loadTransferId: l.transfer.id, partyId: m.partyId, amount: { minor: '3000', currency: 'USD' }, sourceAmount: { minor: '3000', currency: 'USD' } },
      },
    ]);
    expect(ask).toHaveBeenCalledTimes(1);

    // The provider can refund by now: the marked refund is still never sent.
    ask.mockRestore();
    const later = [vi.spyOn(funding(), 'refund'), vi.spyOn(funding(), 'getRefund')];
    expect(await close2(m)).toMatchObject({ state: 'refunding', refunds: [{ state: 'pending' }] });
    expect(await read(m)).toMatchObject({ state: 'refunding', refunds: [{ state: 'pending' }] });
    expect(await app.services.closure.follow(refund.id, NOW)).toEqual({ waits: false });
    for (const spy of later) expect(spy).not.toHaveBeenCalled();
    expect(funding().refundCount(await vendorOf(l))).toBe(0);
    expect(await refundOf(key)).toEqual(refund);
    expect(await steps(key)).toEqual(['hold']);
    expect(await casesOf(m.partyId)).toEqual(opened);
    expect((await app.services.identity.findUser(m.partyId))!.status).toBe('active');
  });

  it('two loads, one that can be refunded and one that cannot: the first settles, the other waits for finance', async () => {
    const m = await register('+12125557702');
    const can = await load(m, 5_000n, 'pm_ok', 't2132-can');
    const cannot = await load(m, 2_000n, 'pm_ok', 't2132-cannot');
    noRefund(await vendorOf(cannot));
    expect(await close2(m)).toMatchObject({ state: 'refunding' });
    expect((await refundOf(keyOf(m, can))).state).toBe('settled');
    expect((await refundOf(keyOf(m, cannot))).state).toBe('submitted');
    expect(await purse(m)).toEqual([0n, 2_000n]);
    expect((await casesOf(m.partyId)).map((c) => c.payload['loadTransferId'])).toEqual([cannot.transfer.id]);
  });

  it('a converted load carries the amount in the purse and the amount in the currency of the source', async () => {
    await app.services.rates.publishFromPort('USD/ILS', 3_700_000n, NOW);
    const m = await register('+12125557703');
    const l = await runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(10_000n, 'USD'), paymentMethodId: 'pm_ok', purse: 'ILS' }, 't2132-ils', NOW);
    noRefund();
    expect(await close2(m)).toMatchObject({ state: 'refunding' });
    expect(await purse(m, 'ILS')).toEqual([0n, 36_722n]);
    expect((await casesOf(m.partyId)).map((c) => c.payload)).toEqual([
      { transferId: (await refundOf(keyOf(m, l))).id, loadTransferId: l.transfer.id, partyId: m.partyId, amount: { minor: '36722', currency: 'ILS' }, sourceAmount: { minor: '9924', currency: 'USD' } },
    ]);
  });

  it('the mark and the case are written together or not at all, and the next run writes both', async () => {
    const m = await register('+12125557704');
    const l = await load(m, 3_000n);
    noRefund();
    const real = db.transaction.bind(db);
    const broken = vi.spyOn(db, 'transaction').mockImplementation((fn) =>
      real((tx) =>
        fn({
          query: ((t: string, p?: readonly unknown[]) => (t.includes('insert into ops.case') ? Promise.reject(new Error('the case write failed')) : tx.query(t, p))) as typeof tx.query,
        }),
      ),
    );
    await expect(close2(m)).rejects.toThrow('the case write failed');
    broken.mockRestore();
    const refund = await refundOf(keyOf(m, l));
    expect([refund.state, await marks(refund.id), (await casesOf(m.partyId)).length, await purse(m)]).toEqual(['submitted', 0, 0, [0n, 3_000n]]);
    expect(await close2(m)).toMatchObject({ state: 'refunding' });
    expect([await marks(refund.id), (await casesOf(m.partyId)).length]).toEqual([1, 1]);
  });

  /** Two runs ask for one refund: `outer` is answered after `inner` was answered and had done all it does. */
  async function twoAnswers(m: Member, outer: 'pending' | 'none'): Promise<void> {
    const real = funding().refund.bind(funding());
    let calls = 0;
    vi.spyOn(funding(), 'refund').mockImplementation(async (input, key) => {
      calls += 1;
      if (calls > 1) {
        if (outer === 'pending') throw no();
        return real(input, key);
      }
      await close2(m);
      if (outer === 'none') throw no();
      return real(input, key);
    });
    await close2(m);
    expect(calls).toBe(2);
    vi.restoreAllMocks();
  }
  const settleAtProvider = async (key: string, to: 'succeeded' | 'failed' = 'succeeded') => funding().settleRefund((await refOf(db, 'refund', (await refundOf(key)).id, 'simulator'))!, to);

  it('one run is told the refund is pending before another is told there is none: it is not marked and ends as any pending refund', async () => {
    const m = await register('+12125557705');
    const l = await load(m, 3_000n, 'pm_slowrefund');
    await twoAnswers(m, 'none');
    const key = keyOf(m, l);
    expect([await marks((await refundOf(key)).id), (await casesOf(m.partyId)).length, await purse(m)]).toEqual([0, 0, [0n, 3_000n]]);
    await settleAtProvider(key);
    expect(await read(m)).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
    expect(await steps(key)).toEqual(['hold', 'settle']);
  });

  it.each(['a read of the closure', 'a Close', "the worker's follow"])('a refund marked before another run is told it is pending: the case says so, and %s reads it and sends nothing', async (who) => {
    const m = await register(who === 'a Close' ? '+12125557711' : who === 'a read of the closure' ? '+12125557712' : '+12125557713');
    const l = await load(m, 3_000n, 'pm_slowrefund');
    await twoAnswers(m, 'pending');
    const key = keyOf(m, l);
    const { id } = await refundOf(key);
    expect(await marks(id)).toBe(1);
    expect((await casesOf(m.partyId)).map((c) => c.payload['providerHasRefund'])).toEqual([true]);
    await settleAtProvider(key);
    const ask = vi.spyOn(funding(), 'refund');
    if (who === 'a read of the closure') await read(m);
    else if (who === 'a Close') await close2(m);
    else await app.services.closure.follow(id, NOW);
    expect(ask).not.toHaveBeenCalled();
    expect((await refundOf(key)).state).toBe('settled');
    expect(await steps(key)).toEqual(['hold', 'settle']);
    expect(await purse(m)).toEqual([0n, 0n]);
  });

  it('a marked refund that the provider then fails keeps its amount aside for finance', async () => {
    const m = await register('+12125557714');
    const l = await load(m, 3_000n, 'pm_slowrefund');
    await twoAnswers(m, 'pending');
    const key = keyOf(m, l);
    await settleAtProvider(key, 'failed');
    expect(await read(m)).toMatchObject({ state: 'refunding', refunds: [{ state: 'pending' }] });
    expect(await close2(m)).toMatchObject({ state: 'refunding' });
    expect([(await refundOf(key)).state, await steps(key), await purse(m)]).toEqual(['submitted', ['hold'], [0n, 3_000n]]);
  });

  it('a run that stops after it kept the reference of a marked refund: the next Close puts it on the case', async () => {
    const m = await register('+12125557715');
    const l = await load(m, 3_000n, 'pm_slowrefund');
    noRefund();
    await close2(m);
    await linkRef(db, { entityType: 'refund', entityId: (await refundOf(keyOf(m, l))).id, provider: 'simulator', externalId: `re_t2132_${m.partyId}` });
    vi.spyOn(funding(), 'getRefund').mockResolvedValue({ refundId: `re_t2132_${m.partyId}`, loadId: await vendorOf(l), amount: money(3_000n, 'USD'), status: 'pending' });
    expect(await close2(m)).toMatchObject({ state: 'refunding' });
    expect((await casesOf(m.partyId)).map((c) => c.payload['providerHasRefund'])).toEqual([true]);
  });

  it("another run's refusal that arrives after the mark returns nothing: the amount stays aside", async () => {
    const m = await register('+12125557706');
    const l = await load(m, 3_000n);
    let calls = 0;
    vi.spyOn(funding(), 'refund').mockImplementation(async () => {
      calls += 1;
      if (calls > 1) throw no();
      // While this run waits for its answer, another run of the closure is told there is no refund.
      await read(m);
      await close2(m);
      throw new FundingError('DECLINED', 'no');
    });
    expect(await close2(m)).toMatchObject({ state: 'refunding', refunds: [{ state: 'pending' }] });
    expect(calls).toBe(2);
    expect([(await refundOf(keyOf(m, l))).state, await steps(keyOf(m, l)), await purse(m)]).toEqual(['submitted', ['hold'], [0n, 3_000n]]);
    expect(await casesOf(m.partyId)).toHaveLength(1);
  });

  it('an amount another run has given back is not marked, and the next run records the failure', async () => {
    const m = await register('+12125557707');
    const l = await load(m, 3_000n);
    let calls = 0;
    const stopped = new Error('the process stopped');
    const post = app.services.ledger.post.bind(app.services.ledger);
    vi.spyOn(funding(), 'refund').mockImplementation(async () => {
      calls += 1;
      if (calls > 1) throw new FundingError('DECLINED', 'no');
      // Another run is refused, gives the amount back and stops before it records the end.
      const stops = vi.spyOn(app.services.ledger, 'post').mockImplementationOnce(async (...a) => {
        await post(...a);
        throw stopped;
      });
      await expect(close2(m)).rejects.toBe(stopped);
      stops.mockRestore();
      throw no();
    });
    await close2(m);
    const refund = await refundOf(keyOf(m, l));
    expect([await marks(refund.id), (await casesOf(m.partyId)).length, await purse(m)]).toEqual([0, 0, [3_000n, 0n]]);
    expect(await read(m)).toMatchObject({ refunds: [{ state: 'failed', failureCode: 'DECLINED' }] });
    expect(await steps(keyOf(m, l))).toEqual(['hold', 'hold:reversal']);
  });

  it('a refund another run has paid is not marked, and the next run records the settle', async () => {
    const m = await register('+12125557710');
    const l = await load(m, 3_000n);
    let calls = 0;
    const stopped = new Error('the process stopped');
    const real = funding().refund.bind(funding());
    const post = app.services.ledger.post.bind(app.services.ledger);
    vi.spyOn(funding(), 'refund').mockImplementation(async (...args) => {
      calls += 1;
      if (calls > 1) return real(...args);
      // Another run is told yes, books the refund and stops before it records the end.
      const stops = vi.spyOn(app.services.ledger, 'post').mockImplementationOnce(async (...a) => {
        await post(...a);
        throw stopped;
      });
      await expect(close2(m)).rejects.toBe(stopped);
      stops.mockRestore();
      throw no();
    });
    await close2(m);
    const refund = await refundOf(keyOf(m, l));
    expect([await marks(refund.id), (await casesOf(m.partyId)).length]).toEqual([0, 0]);
    expect(await read(m)).toMatchObject({ state: 'closed', refunds: [{ state: 'settled' }] });
    expect(await steps(keyOf(m, l))).toEqual(['hold', 'settle']);
  });

  it('a submitted refund with no amount set aside ends as before, with no case', async () => {
    const m = await register('+12125557708');
    const l = await load(m, 3_000n);
    const t = await app.services.transfers.create({ idempotencyKey: keyOf(m, l), kind: 'refund', fromPartyId: m.partyId, amount: money(3_000n, 'USD') }, NOW);
    await app.services.transfers.apply(t.id, 'submit', NOW);
    noRefund();
    expect(await close2(m)).toMatchObject({ refunds: [{ state: 'failed', failureCode: 'UNSUPPORTED_METHOD' }] });
    expect([await marks(t.id), (await casesOf(m.partyId)).length, await purse(m)]).toEqual([0, 0, [3_000n, 0n]]);
  });

  it('every other refusal ends the refund as before, with no case', async () => {
    const m = await register('+12125557709');
    await load(m, 3_000n);
    vi.spyOn(funding(), 'refund').mockRejectedValue(new FundingError('VALIDATION_FAILED', 'no'));
    expect(await close2(m)).toMatchObject({ state: 'blocked', blockedReason: 'REFUND_FAILED', refunds: [{ state: 'failed', failureCode: 'VALIDATION_FAILED' }] });
    expect([(await casesOf(m.partyId)).length, await purse(m)]).toEqual([0, [3_000n, 0n]]);
  });
});

describe('TST-WAL-005, TST-LED-001: a refund returned by hand that the provider may still pay keeps its amount (T-2230)', () => {
  afterEach(() => void vi.restoreAllMocks());
  const funding = () => host.simulators.funding;
  const close2 = (m: Member) => app.services.closure.close(m.partyId, NOW);
  const purse = async (m: Member, currency: 'USD' | 'ILS' = 'USD') => {
    const p = (await app.services.accounts.purses(m.partyId)).find((x) => x.currency === currency)!;
    return [p.available.minor, p.holds.minor];
  };
  /** A spend (above zero) or money received (below zero). */
  const spend = async (m: Member, minor: bigint, currency: 'USD' | 'ILS' = 'USD') => bump(await app.services.accounts.memberAccount(m.partyId, 'wallet', currency), minor);
  const vendorOf = async (l: { transfer: { id: string } }) => (await app.services.loads.vendorLoadOf(l.transfer.id))!;
  const refundOf = async (m: Member, l: { transfer: { id: string } }, n = '') => app.services.transfers.byKey(`${refundKey(m.partyId, l.transfer.id)}${n}`);
  let loads = 0;
  const add = (m: Member, minor: bigint, purse2: 'USD' | 'ILS' = 'USD') => runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(minor, 'USD'), paymentMethodId: 'pm_ok', ...(purse2 === 'ILS' ? { purse: purse2 } : {}) }, `t2230-load-${++loads}`, NOW);
  const rates = () => app.services.rates.publishFromPort('USD/ILS', 3_700_000n, NOW);
  /** What the provider says of the references kept by `keepReference`. */
  let says: 'pending' | 'succeeded' | 'failed' = 'pending';

  /**
   * The next Close meets a provider that cannot refund, finance find the refund of `l` unpaid and return it, and then a reference is kept for it,
   * as of a call that was under way: the provider reads it as `says`.
   */
  async function returnedPayable(m: Member, l: { transfer: { id: string } }): Promise<void> {
    const no = vi.spyOn(funding(), 'refund').mockRejectedValue(new FundingError('UNSUPPORTED_METHOD', 'no refunds here'));
    expect((await close2(m)).state).toBe('refunding');
    no.mockRestore();
    const t = (await refundOf(m, l))!;
    const finance = new ClosureRefunds({ db, approvals: app.services.approvals, audit: app.services.audit, closure: app.services.closure, transfers: app.services.transfers, market: 'US' });
    const actor = (subject: string) => ({ partyId: uuidv7(), role: 'finance' as const, subject });
    const p = await finance.propose(t.id, { outcome: 'not_paid' }, `t2230-${t.id}`, actor('finance-a'), NOW);
    await finance.approve(t.id, p.id, actor('finance-b'), NOW);
    await linkRef(db, { entityType: 'refund', entityId: t.id, provider: 'simulator', externalId: `re_t2230_${t.id}` });
    says = 'pending';
    const real = funding().getRefund.bind(funding());
    vi.spyOn(funding(), 'getRefund').mockImplementation(async (id) => (id.startsWith('re_t2230_') ? { refundId: id, loadId: 'ld', amount: money(1n, 'USD'), status: says } : real(id)));
  }

  it('no other load gives it back while the provider may pay it; once it reads failed, the next Close refunds and closes', async () => {
    const m = await register('+12125558801');
    const older = await add(m, 3_000n);
    const newer = await add(m, 3_000n);
    await spend(m, 3_000n);
    await returnedPayable(m, newer);
    const ask = vi.spyOn(funding(), 'refund');
    for (const read of ['pending', 'succeeded'] as const) {
      says = read;
      expect(await close2(m)).toMatchObject({ state: 'blocked', blockedReason: 'REFUND_FAILED' });
      // Past the minute in which finance's end of the refund is the reason given.
      expect(await app.services.closure.close(m.partyId, new Date(NOW.getTime() + 120_000))).toMatchObject({ state: 'blocked', blockedReason: 'NO_REFUND_SOURCE' });
    }
    expect(ask).not.toHaveBeenCalled();
    expect(await refundOf(m, older)).toBeUndefined();
    expect([await purse(m), (await app.services.identity.findUser(m.partyId))!.status]).toEqual([[3_000n, 0n], 'active']);
    says = 'failed';
    expect(await close2(m)).toMatchObject({ state: 'closed' });
    expect(ask.mock.calls.map((c) => c[0].amount)).toEqual([money(3_000n, 'USD')]);
    expect([funding().refundCount(await vendorOf(older)), funding().refundCount(await vendorOf(newer))]).toEqual([0, 1]);
    expect(await purse(m)).toEqual([0n, 0n]);
  });

  it('of a wallet that holds more, only the rest is refunded', async () => {
    const m = await register('+12125558802');
    const older = await add(m, 4_000n);
    const newer = await add(m, 3_000n);
    await spend(m, 4_000n);
    await returnedPayable(m, newer);
    await spend(m, -2_000n);
    expect(await close2(m)).toMatchObject({ state: 'blocked' });
    expect((await refundOf(m, older))!.amount).toEqual(money(2_000n, 'USD'));
    expect(await purse(m)).toEqual([3_000n, 0n]);
    says = 'failed';
    expect(await close2(m)).toMatchObject({ state: 'closed' });
    expect((await refundOf(m, newer, ':2'))!.amount).toEqual(money(3_000n, 'USD'));
    expect([funding().refundCount(await vendorOf(older)), funding().refundCount(await vendorOf(newer))]).toEqual([1, 1]);
  });

  it.each([['USD', 'ILS'], ['ILS', 'USD']] as const)('the %s amount stays out of %s purse refunds alone: the other purse is refunded in full', async (held, other) => {
    await rates();
    const m = await register(held === 'USD' ? '+12125558803' : '+12125558804');
    const older = await add(m, 3_000n, held);
    const newer = await add(m, 3_000n, held);
    const each = (await purse(m, held))[0]! / 2n;
    await spend(m, each, held);
    await returnedPayable(m, newer);
    await add(m, 5_000n, other);
    expect(await close2(m)).toMatchObject({ state: 'blocked' });
    expect(await refundOf(m, older)).toBeUndefined();
    expect([await purse(m, held), await purse(m, other)]).toEqual([[each, 0n], [0n, 0n]]);
  });
});
