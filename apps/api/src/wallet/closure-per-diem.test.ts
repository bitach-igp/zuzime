// TST-WAL-010 and TST-WAL-005 (T-1332, REQ-WAL-010): closing a Zuz account waits for the member's per-diem accounts to be closed at the bank.
// An open or frozen account, one unknown to the bank, or one no binding can read blocks the closure with PER_DIEM_OPEN and opens one staff case;
// an outage answers 503 and writes nothing. Over dispatch(app), PGlite, the MemberAccountSimulator bound as `member-account` and the funding simulator.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountError, MemberAccountSimulator, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type MemberAccountView } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { linkRef } from '../ops/external-ref.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey, refundKey, refundSettleKey } from './closure.ts';
import { runLoad } from './loads.ts';
import { PERDIEM_ACCOUNT_REF, PERDIEM_OWNER_REF } from './member-accounts.ts';

const NOW = new Date('2026-12-08T09:00:00Z');
const PROVIDER = 'simulator';

/** The simulator with a switch for what `account` answers, and a count of its reads. */
class Bank extends MemberAccountSimulator {
  mode: 'ok' | 'down' | 'unknown' = 'ok';
  reads = 0;
  override async account(ref: string): Promise<MemberAccountView> {
    this.reads += 1;
    if (this.mode === 'down') throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'bank is down');
    if (this.mode === 'unknown') throw new MemberAccountError('UNKNOWN_ACCOUNT', 'unknown');
    return super.account(ref);
  }
}

let db: TestDatabase;
let host: SimulatorHost;
let bareHost: SimulatorHost;
const bank = new Bank(fixedClock('2026-12-01T00:00:00Z'));
let app: App;
let bare: App; // no member-account binding
let institutionId: string;
let seq = 0;

interface Member {
  partyId: string;
  access: string;
  stepUp: string;
  device: SimPasskeyDevice;
}

async function register(a: App, phone: string): Promise<Member> {
  const s = a.services;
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
const member = (a: App = app) => register(a, `+1212555${String(1000 + seq++)}`);

const close = (m: Member, a: App = app, key = `closure-${uuidv7()}`) => dispatch(a, { method: 'POST', url: '/v1/me/closure', headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': key, 'x-step-up': m.stepUp }, rawBody: '', now: NOW });
const status = (m: Member, a: App = app) => dispatch(a, { method: 'GET', url: '/v1/me/closure', headers: { authorization: `Bearer ${m.access}` }, rawBody: '', now: NOW });
const load = (m: Member, minor: bigint, pm = 'pm_ok') => runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(minor, 'USD'), paymentMethodId: pm }, `load-${m.partyId}-${minor}-${pm}`, NOW);

async function enrol(m: Member): Promise<string> {
  const id = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, institutionId, m.partyId]);
  return id;
}
/** An enrolment whose per-diem account is open at the simulated bank (funded when `cents` is given) and stored as T-1162 stores it. */
async function perDiem(m: Member, o: { cents?: bigint; status?: 'open' | 'frozen' | 'closed'; provider?: string; ref?: string } = {}): Promise<{ enrolmentId: string; ref: string }> {
  const enrolmentId = await enrol(m);
  seq += 1;
  const opened = await bank.openAccount({ subjectId: enrolmentId, homeRef: 'h:chap1', owner: { firstName: 'Noa', lastName: 'Example', email: `noa${seq}@example.test`, mobile: `+97250125${String(1000 + seq)}` } }, `open-${enrolmentId}`);
  if (!('accountRef' in opened)) throw new Error('owner rejected');
  if (o.cents) bank.credit(opened.accountRef, money(o.cents, 'USD'));
  if (o.status && o.status !== 'open') bank.setStatus(opened.accountRef, o.status);
  const ref = o.ref ?? opened.accountRef;
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolmentId, provider: o.provider ?? PROVIDER, externalId: ref });
  return { enrolmentId, ref };
}

const userStatus = async (m: Member) => (await app.services.identity.findUser(m.partyId))!.status;
const closedRows = async (m: Member) => (await db.query<{ n: number }>(`select count(*)::int as n from audit.entry where action = 'account.closed' and subject = $1`, [m.partyId])).rows[0]!.n;
const cases = async (m: Member) => (await db.query<{ status: string; severity: string; payload: Record<string, unknown> }>(`select status::text, severity::text, payload from ops.case where kind = $1 and dedupe_key = $2`, [PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey(m.partyId)])).rows;
const refundCount = async (m: Member) => (await db.query<{ n: number }>(`select count(*)::int as n from ops.transfer where kind = 'refund' and from_party_id = $1`, [m.partyId])).rows[0]!.n;
const journals = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [key])).rows[0]!.n;
const reload = async (m: Member) => {
  const account = await app.services.accounts.memberAccount(m.partyId, 'wallet', 'USD');
  await db.query(`insert into ops.auto_reload (id, party_id, account_id, currency, enabled, threshold_minor, target_minor, method, payment_method_id, market) values ($1, $2, $3, 'USD', true, 1000, 5000, 'card', 'pm_ok', 'US')`, [uuidv7(NOW), m.partyId, account]);
};
const reloadEnabled = async (m: Member) => (await db.query<{ enabled: boolean }>(`select enabled from ops.auto_reload where party_id = $1`, [m.partyId])).rows[0]?.enabled;
const settleRefunds = async (m: Member) => {
  const r = await db.query<{ external_id: string }>(`select x.external_id from ops.external_ref x join ops.transfer t on t.id = x.entity_id where x.entity_type = 'refund' and t.from_party_id = $1`, [m.partyId]);
  for (const x of r.rows) host.simulators.funding.settleRefund(x.external_id);
};

function build(h: SimulatorHost, flags: Record<string, boolean> = { 'wallet.enabled': true }, extra: object = {}): App {
  return createApp({ db, registry: h.registry, market: 'US', signingKey: signing, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, flags), pii, identity: new PostgresIdentityRepository(db, pii), ...extra });
}
let signing: Awaited<ReturnType<typeof generateSigningKey>>;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

beforeAll(async () => {
  db = await createTestDatabase();
  signing = await generateSigningKey();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  host.registry.register('member-account', PROVIDER, () => bank);
  host.registry.bind({ capability: 'member-account', market: 'US', provider: PROVIDER, mode: 'sandbox' });
  app = build(host);
  bareHost = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  bare = build(bareHost);
  institutionId = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
}, 60_000);
afterAll(async () => db.close());

describe('TST-WAL-010: an open per-diem blocks the closure', () => {
  it('USD 25.00 at the bank, purses empty: blocked PER_DIEM_OPEN, nothing moved, one case with ids and why only', async () => {
    const m = await member();
    await perDiem(m, { cents: 2_500n });
    await reload(m);
    const r = await close(m);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await userStatus(m)).toBe('active');
    expect(await reloadEnabled(m)).toBe(true);
    expect(await refundCount(m)).toBe(0);
    expect(await closedRows(m)).toBe(0);
    // The member can still sign in.
    const a1 = await app.services.passkeys.authenticate({ deviceId: 'iphone-1' });
    await expect(app.services.passkeys.authenticate({ deviceId: 'iphone-1', response: await m.device.authenticate(a1.options!) })).resolves.toBeTruthy();
    const c = await cases(m);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ status: 'open', severity: 'medium', payload: { partyId: m.partyId, why: 'account_open' } });
    const text = JSON.stringify(c[0]!.payload);
    // An id is random hex and may hold these digits by chance: the amount is looked for in the rest.
    expect(text.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'id')).not.toContain('2500');
    expect(text).not.toContain('d:');
    expect(Object.keys(c[0]!.payload).sort()).toEqual(['enrolmentIds', 'partyId', 'why']);
  });

  it('the same call twice leaves one open case', async () => {
    const m = await member();
    await perDiem(m, { cents: 100n });
    await close(m);
    expect((await close(m)).body).toMatchObject({ blockedReason: 'PER_DIEM_OPEN' });
    expect(await cases(m)).toHaveLength(1);
  });

  it('a zero balance still blocks, and so does a frozen account', async () => {
    const z = await member();
    await perDiem(z);
    expect((await close(z)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    const f = await member();
    await perDiem(f, { status: 'frozen' });
    expect((await close(f)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await userStatus(f)).toBe('active');
  });

  it('once the bank reads closed, the next POST closes; the case is left for staff', async () => {
    const m = await member();
    const p = await perDiem(m, { cents: 500n });
    await close(m);
    bank.setStatus(p.ref, 'closed');
    expect((await close(m)).body).toMatchObject({ state: 'closed' });
    expect(await userStatus(m)).toBe('closed');
    expect(await closedRows(m)).toBe(1);
    expect(await cases(m)).toMatchObject([{ status: 'open' }]);
  });

  it('purses holding USD 30.00 and an open per-diem: blocked, and FundingPort.refund is never called', async () => {
    const m = await member();
    await load(m, 3_000n);
    await perDiem(m, { cents: 100n });
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(refund).not.toHaveBeenCalled();
    refund.mockRestore();
    expect(await refundCount(m)).toBe(0);
    expect((await app.services.accounts.purses(m.partyId)).find((p) => p.currency === 'USD')!.available.minor).toBe(3_000n);
  });

  it('a refund sent before the per-diem was opened reaches its end at the next Close, asked under its own key; no new refund begins and the account stays open (T-2011)', async () => {
    const m = await member();
    const first = await load(m, 3_000n);
    host.simulators.funding.loseNextRefundAnswer();
    expect((await close(m)).status).toBe(503);
    const key = refundKey(m.partyId, first.transfer.id);
    expect((await app.services.transfers.byKey(key))!.state).toBe('submitted');
    await load(m, 1_000n);
    await perDiem(m, { cents: 100n });
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN', refunds: [{ state: 'settled' }] });
    expect(refund.mock.calls.map((c) => c[1])).toEqual([key]);
    refund.mockRestore();
    expect((await app.services.transfers.byKey(key))!.state).toBe('settled');
    expect(await journals(refundSettleKey(key))).toBe(1);
    expect(await refundCount(m)).toBe(1);
    const usd = (await app.services.accounts.purses(m.partyId)).find((p) => p.currency === 'USD')!;
    expect([usd.available.minor, usd.holds.minor]).toEqual([1_000n, 0n]);
    expect(await userStatus(m)).toBe('active');
  });

  it('a resolved case is reopened by the next POST while the member is still blocked', async () => {
    const m = await member();
    await perDiem(m, { cents: 100n });
    await close(m);
    await db.query(`update ops.case set status = 'resolved', resolved_at = $2, resolution = 'checked' where dedupe_key = $1`, [perDiemClosureCaseKey(m.partyId), NOW]);
    await close(m);
    const c = await cases(m);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ status: 'open', payload: { why: 'account_open', reopened: { was: 'resolved' } } });
  });

  it('an investigating case is never touched', async () => {
    const m = await member();
    await perDiem(m, { cents: 100n });
    await close(m);
    await db.query(`update ops.case set status = 'investigating' where dedupe_key = $1`, [perDiemClosureCaseKey(m.partyId)]);
    await close(m);
    expect(await cases(m)).toMatchObject([{ status: 'investigating', payload: { why: 'account_open' } }]);
  });

  it('UNKNOWN_ACCOUNT from the bank blocks with why unknown_account', async () => {
    const m = await member();
    await perDiem(m);
    bank.mode = 'unknown';
    try {
      expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    } finally {
      bank.mode = 'ok';
    }
    expect(await cases(m)).toMatchObject([{ payload: { why: 'unknown_account' } }]);
  });

  it('no binding: a ref stored under crowded is unreadable and blocks (fail secure)', async () => {
    const m = await member(bare);
    await perDiem(m, { status: 'closed', provider: 'crowded' });
    const r = await close(m, bare);
    expect(r.body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await cases(m)).toMatchObject([{ payload: { why: 'unreadable' } }]);
  });

  it('a ref under another provider than the bound one is unreadable, and account is not called', async () => {
    const m = await member();
    await perDiem(m, { status: 'closed', provider: 'crowded' });
    const before = bank.reads;
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(bank.reads).toBe(before);
    expect(await cases(m)).toMatchObject([{ payload: { why: 'unreadable' } }]);
  });

  it('an enrolment with only an owner ref closes as REQ-WAL-005 says; a member with no enrolment too, with no bank read', async () => {
    const o = await member();
    const enrolmentId = await enrol(o);
    await linkRef(db, { entityType: PERDIEM_OWNER_REF, entityId: enrolmentId, provider: PROVIDER, externalId: 'o:chap1:1' });
    const none = await member();
    const before = bank.reads;
    expect((await close(o)).body).toMatchObject({ state: 'closed' });
    expect((await close(none)).body).toMatchObject({ state: 'closed' });
    expect(bank.reads).toBe(before);
    expect(await cases(o)).toHaveLength(0);
  });
});

describe('TST-WAL-010: the bank is unavailable', () => {
  it('on POST: 503 PROVIDER_UNAVAILABLE, no case, auto-reload unchanged, no refund transfer', async () => {
    const m = await member();
    await load(m, 2_000n);
    await perDiem(m, { status: 'closed' });
    await reload(m);
    bank.mode = 'down';
    try {
      const r = await close(m);
      expect(r.status).toBe(503);
      expect(r.body).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    } finally {
      bank.mode = 'ok';
    }
    expect(await cases(m)).toHaveLength(0);
    expect(await reloadEnabled(m)).toBe(true);
    expect(await refundCount(m)).toBe(0);
    expect(await userStatus(m)).toBe('active');
  });

  it('at the settle step: refund writes stand, the user stays active, and the retry closes with one refund journal', async () => {
    const m = await member();
    const l = await load(m, 4_000n, 'pm_slowrefund');
    await perDiem(m, { status: 'closed' });
    expect((await close(m)).body).toMatchObject({ state: 'refunding' });
    bank.mode = 'down';
    try {
      await settleRefunds(m);
      const r = await status(m);
      expect(r.status).toBe(503);
      expect(r.body).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      expect(await userStatus(m)).toBe('active');
      expect(await closedRows(m)).toBe(0);
      expect((await app.services.transfers.byKey(refundKey(m.partyId, l.transfer.id)))!.state).toBe('settled');
      expect(await journals(refundSettleKey(refundKey(m.partyId, l.transfer.id)))).toBe(1);
      expect(await cases(m)).toHaveLength(0);
    } finally {
      bank.mode = 'ok';
    }
    // With the refund settled no refund is pending, so a GET reads 'open' and does not reach settle(); the POST re-runs it and closes.
    expect((await status(m)).body).toMatchObject({ state: 'open' });
    expect((await close(m)).body).toMatchObject({ state: 'closed' });
    expect(await journals(refundSettleKey(refundKey(m.partyId, l.transfer.id)))).toBe(1);
    expect(await closedRows(m)).toBe(1);
  });
});

describe('TST-WAL-005: the closing step re-checks the per-diem', () => {
  it('a per-diem opened while a refund was pending blocks at GET; the refund still settles, the user is not closed', async () => {
    const m = await member();
    const l = await load(m, 4_000n, 'pm_slowrefund');
    expect((await close(m)).body).toMatchObject({ state: 'refunding' });
    await perDiem(m, { cents: 700n });
    await settleRefunds(m);
    const r = await status(m);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    const key = refundKey(m.partyId, l.transfer.id);
    expect((await app.services.transfers.byKey(key))!.state).toBe('settled');
    expect(await journals(refundSettleKey(key))).toBe(1);
    expect(await userStatus(m)).toBe('active');
    expect(await closedRows(m)).toBe(0);
    expect(await cases(m)).toMatchObject([{ status: 'open', payload: { why: 'account_open' } }]);
  });
});

describe('TST-WAL-010: a blocked closure does not erase', () => {
  it('with phase1.accountErasure on, nothing is erased', async () => {
    const eapp = build(host, { 'wallet.enabled': true, 'phase1.accountErasure': true }, { identity: new PostgresIdentityRepository(db, pii) });
    const m = await member(eapp);
    await perDiem(m, { cents: 100n });
    expect((await close(m, eapp)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    const row = (await db.query<{ status: string; erased_at: Date | null; passkeys: number }>(`select status::text, erased_at, (select count(*)::int from identity.passkey p where p.party_id = u.party_id) as passkeys from identity.user_account u where party_id = $1`, [m.partyId])).rows[0]!;
    expect(row).toMatchObject({ status: 'active', erased_at: null, passkeys: 1 });
  });
});
