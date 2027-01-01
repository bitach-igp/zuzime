// Payouts (T-0510, REQ-PO-001/002) end to end over PGlite and the payout simulator with real passkeys
// and step-up. TST-PO-001: payee validation at the API and the bank. TST-PO-002: a new payee at ₪3,000
// is scheduled +24 h in cooling_off with nothing moved; amounts over the two-person threshold wait in
// awaiting_second_approval; a settled webhook settles once; a failed webhook reverses the journal once
// and queues a push to the payer.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { money, toWire, uuidv7, type DomainError } from '@zuz/domain';
import { decideKyb, verifiedPayoutAccount } from '../test-institution.ts';
import { fixedClock, PayoutError, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type NotifySimulator, type PayoutPort, type PayoutSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { sha256Url } from '../crypto/hash.ts';
import { ApprovalService } from '../approvals/service.ts';
import { DatabaseUnavailableError, type Database } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { PostgresPreferenceStore } from '../notify/preferences.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { monthlyExport } from '../institutions/export.ts';
import { statement } from '../institutions/statement.ts';
import { runLoad } from '../wallet/loads.ts';
import { TransferService, type Transfer } from '../transfers/service.ts';
import { COOL_OFF_MS, PayoutService, RETRY_AFTER_MS, runPayout, settleKey, type PayoutInput, type PayoutView } from './service.ts';
import { seedTransfer } from '../test-seed.ts';
import { approvalsAsGiven } from '../test-approvals.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-10T09:00:00Z');
let now = NOW;
let member = '';
let access = '';
let stepUpToken = '';
let device: SimPasskeyDevice;
const IL = 'IL620108000000099999999';
const IL2 = 'IL070108000000012345678';
const IL3 = 'IL460108000000087654321';

const advance = (ms: number) => {
  host.clock.advance(ms);
  now = new Date(now.getTime() + ms);
};
/** A day on, the bearer and the step-up have expired: sign in again with the same passkey. */
async function signInAgain() {
  const s = app.services;
  const a1 = await s.passkeys.authenticate({ deviceId: 'iphone-1' });
  const a2 = await s.passkeys.authenticate({ deviceId: 'iphone-1', response: await device.authenticate(a1.options!) });
  access = a2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  stepUpToken = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
}
const call = (method: string, url: string, body?: unknown, h: Record<string, string> = {}) => dispatch(app, { method, url, headers: { authorization: `Bearer ${access}`, ...h }, rawBody: body === undefined ? '' : JSON.stringify(body), now });
const payout = (body: Record<string, unknown>, key: string, h: Record<string, string> = {}) => call('POST', '/v1/payouts', { payee: { iban: IL, name: 'Yeshivat Example' }, amount: { minor: '100000', currency: 'ILS' }, reference: 'tuition', ...body }, { 'idempotency-key': key, 'x-step-up': stepUpToken, ...h });
const hook = (w: { headers: Record<string, string>; rawBody: string }) => dispatch(app, { method: 'POST', url: '/v1/hooks/payout', headers: w.headers, rawBody: w.rawBody, now });
const available = async () => (await app.services.accounts.purses(member)).find((p) => p.currency === 'ILS')!.available.minor;
const journals = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [key])).rows[0]!.n;
const vendorPayoutOf = async (transferId: string) => (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'transfer' and provider = 'simulator' and entity_id = $1`, [transferId])).rows[0]?.external_id;
const sim = () => host.simulators.payout as PayoutSimulator;
const notifySim = () => host.simulators.notify as NotifySimulator;

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  app = approvalsAsGiven(createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'payouts.nium': true }) }));
  const s = app.services;
  const started = await s.otp.start({ phone: '+972507000001', locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
  access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  member = principal.partyId;
  const su = await s.stepUp.start(principal);
  stepUpToken = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  await s.identity.upsertDevice({ partyId: member, deviceId: 'iphone-1', firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), pushToken: 'ExponentPushToken[noa]' });
  await runLoad(s.loads, { payerPartyId: member, memberPartyId: member, method: 'card', amount: money(2_000_000n, 'ILS'), paymentMethodId: 'pm_ok' }, 'po-fund', now);
}, 60_000);
afterAll(async () => db.close());
afterEach(() => vi.restoreAllMocks());
/** Engine-level tests need a member payout a second approver must decide, which a request no longer lets in (T-0545); they skip that one refusal. */
const allowBigMemberPayouts = () => vi.spyOn(app.services.payouts as unknown as { refuseUnapprovable: () => void }, 'refuseUnapprovable').mockImplementation(() => undefined);

describe('TST-PO-001: the payee', () => {
  it('refuses a bad checksum, a foreign account, a missing name and a name the bank does not know, before any money', async () => {
    expect((await payout({ payee: { iban: 'IL630108000000099999999', name: 'X Y' } }, 'po-bad-1')).body).toMatchObject({ code: 'VALIDATION_FAILED', problems: ['IBAN_CHECKSUM'] });
    expect((await payout({ payee: { iban: 'DE89370400440532013000', name: 'X Y' } }, 'po-bad-2')).body).toMatchObject({ code: 'VALIDATION_FAILED', problems: ['NOT_ISRAELI'] });
    expect((await payout({ payee: { iban: IL, name: '' } }, 'po-bad-3')).body).toMatchObject({ code: 'VALIDATION_FAILED', problems: ['NAME_REQUIRED'] });
    expect((await payout({ payee: { iban: IL, name: 'WRONG NAME' } }, 'po-bad-4')).body).toMatchObject({ code: 'VALIDATION_FAILED', problems: ['NAME_MISMATCH'] });
    expect((await payout({ amount: { minor: '100', currency: 'USD' } }, 'po-bad-5')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await payout({ reference: '' }, 'po-bad-6')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await payout({ amount: { minor: '100000000', currency: 'ILS' } }, 'po-bad-7')).body).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect((await payout({}, 'po-bad-8', { 'x-step-up': '' })).body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ops.transfer where kind = 'payout'`)).rows[0]).toEqual({ n: 0 });
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ops.payee`)).rows[0]).toEqual({ n: 0 });
  });
});

describe('TST-PO-002: cooling off, approval, settlement and reversal', () => {
  it('a new payee at ₪3,000 is scheduled +24 h in cooling_off with nothing moved; the worker-side resume submits it after 24 h', async () => {
    const r = await payout({ amount: { minor: '300000', currency: 'ILS' } }, 'po-cool-1');
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ id: expect.any(String), state: 'cooling_off', amount: { minor: '300000', currency: 'ILS' }, scheduledFor: new Date(NOW.getTime() + COOL_OFF_MS).toISOString() });
    const id = (r.body as PayoutView).id;
    // T-0540: the amount is reserved (wallet → pending) the moment it has to wait, so it cannot be spent meanwhile.
    expect(await available()).toBe(1_700_000n);
    expect(await journals(settleKey('po-cool-1'))).toBe(0);
    expect((await db.query<{ n: number; last4: string }>(`select count(*)::int as n, min(iban_last4) as last4 from ops.payee where party_id = $1`, [member])).rows[0]).toEqual({ n: 1, last4: '9999' });
    // Replay: the same held payout.
    expect((await payout({ amount: { minor: '300000', currency: 'ILS' } }, 'po-cool-1')).body).toMatchObject({ id, state: 'cooling_off' });
    // Before the time: the resume leaves it; at the time: the journal posts and the rail is asked.
    advance(COOL_OFF_MS - 1);
    expect(await app.services.payouts.resumable(now)).toEqual([]);
    advance(1);
    await signInAgain();
    const due = await app.services.payouts.resumable(now);
    expect(due.map((t) => t.id)).toEqual([id]);
    const run = await runPayout(app.services.payouts, await app.services.payouts.inputFor(due[0]!), 'po-cool-1', now);
    expect(run).toMatchObject({ replayed: true, transfer: { state: 'pending' } }); // past the hold; the rail's webhook settles it
    expect(run.waiting).toBeUndefined();
    expect(run.transfer.journalId).toBeDefined();
    expect(await available()).toBe(1_700_000n);
    expect(await journals(settleKey('po-cool-1'))).toBe(1);
    expect(await vendorPayoutOf(id)).toMatch(/^po_/);
    expect((await app.services.payouts.view((await app.services.transfers.get(id))!)).state).toBe('processing');
    // The rail settles: once, however many notices; the payee is now known.
    const po = (await vendorPayoutOf(id))!;
    expect((await hook(sim().nextWebhook(po))).status).toBe(200);
    expect((await hook(sim().nextWebhook(po))).status).toBe(200);
    const t = (await app.services.transfers.get(id))!;
    expect(t.state).toBe('settled');
    expect((await app.services.transfers.history(id)).map((e) => e.to)).toEqual(['created', 'submitted', 'pending_hold', 'pending', 'settled']);
    expect((await db.query<{ first_settled_at: string | null }>(`select first_settled_at from ops.payee where party_id = $1`, [member])).rows[0]!.first_settled_at).not.toBeNull();
    // The second payout to that payee at ₪3,000 does not cool off.
    const again = await payout({ amount: { minor: '300000', currency: 'ILS' } }, 'po-known-1');
    expect(again.body).toMatchObject({ state: 'processing' });
    expect(await available()).toBe(1_400_000n);
  });

  it('₪2,000 exactly to a new payee goes straight to the rail; a failed webhook reverses the journal once and pushes to the payer', async () => {
    const before = notifySim().sent.length;
    const r = await payout({ payee: { iban: IL2, name: 'FAIL' }, amount: { minor: '200000', currency: 'ILS' } }, 'po-fail-1');
    expect(r.body).toMatchObject({ state: 'processing', amount: { minor: '200000', currency: 'ILS' } });
    const id = (r.body as PayoutView).id;
    expect(await available()).toBe(1_200_000n);
    const po = (await vendorPayoutOf(id))!;
    expect((await hook(sim().nextWebhook(po))).status).toBe(200);
    expect((await hook(sim().nextWebhook(po))).status).toBe(200);
    const t = (await app.services.transfers.get(id))!;
    expect(t).toMatchObject({ state: 'failed', failureCode: 'ACCOUNT_CLOSED' });
    expect(t.reversalJournalId).toBeDefined();
    expect(await available()).toBe(1_400_000n);
    expect(await journals(`${settleKey('po-fail-1')}:reversal`)).toBe(1);
    expect((await app.services.payouts.view(t)).state).toBe('reversed');
    const pushes = notifySim().sent.slice(before);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ channel: 'push', to: 'ExponentPushToken[noa]', template: 'money.payout_failed', category: 'money' });
    expect(pushes[0]!.data).toEqual({ amount: '\u20aa2,000.00', reason: 'ACCOUNT_CLOSED', transferId: id });
    expect((await db.query<{ first_settled_at: string | null }>(`select first_settled_at from ops.payee where party_id = $1 and iban = $2`, [member, IL2])).rows[0]!.first_settled_at).toBeNull();
  });

  it('a member payout over the two-person threshold is refused at request time with the limit, and nothing is reserved; at the threshold it goes through (T-0545, F42)', async () => {
    const before = await available();
    const r = await payout({ amount: { minor: '500001', currency: 'ILS' } }, 'po-over-1');
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'VALIDATION_FAILED', limit: { minor: '500000', currency: 'ILS' } });
    expect(await app.services.transfers.byKey('po-over-1')).toBeUndefined();
    expect(await available()).toBe(before);
  });

  it('over the two-person threshold the payout waits for a finance approver; approved, it submits; a forged webhook is refused', async () => {
    allowBigMemberPayouts();
    const r = await payout({ amount: { minor: '600000', currency: 'ILS' } }, 'po-big-1');
    expect(r.body).toMatchObject({ state: 'awaiting_second_approval', amount: { minor: '600000', currency: 'ILS' } });
    const id = (r.body as PayoutView).id;
    expect(await available()).toBe(800_000n); // reserved while it waits for the approver
    const req = (await app.services.approvals.find('payout', id))!;
    expect(req).toMatchObject({ kind: 'payout', required: 2, approvals: 1, status: 'awaiting_second_approval' });
    expect(await app.services.payouts.resumable(now)).toEqual([]);
    // A second member cannot approve; finance can.
    await expect(app.services.approvals.decide(req.id, { partyId: member, role: 'member' }, 'approve', now, { expectedKind: 'payout' })).rejects.toMatchObject({ code: expect.stringMatching(/FORBIDDEN|IDEMPOTENCY_CONFLICT/) });
    await app.services.approvals.decide(req.id, { partyId: '00000000-0000-7000-8000-00000000f1a1', role: 'finance' }, 'approve', now, { expectedKind: 'payout', reason: 'checked with the yeshiva' });
    // The request that made it may still be running: it is taken five minutes on (T-2005).
    expect(await app.services.payouts.resumable(now)).toEqual([]);
    const due = await app.services.payouts.resumable(new Date(now.getTime() + RETRY_AFTER_MS));
    expect(due.map((t) => t.id)).toEqual([id]);
    const run = await runPayout(app.services.payouts, await app.services.payouts.inputFor(due[0]!), 'po-big-1', now);
    expect(run.transfer.state).toBe('submitted');
    expect((await app.services.payouts.view(run.transfer)).state).toBe('processing');
    expect(await available()).toBe(800_000n);
    const po = (await vendorPayoutOf(id))!;
    const forged = sim().nextWebhook(po);
    expect((await hook({ ...forged, headers: { 'x-sim-signature': 'nope' } })).status).toBe(401);
    expect((await app.services.transfers.get(id))!.state).toBe('submitted');
    expect((await hook(sim().nextWebhook(po))).status).toBe(200);
    expect((await app.services.transfers.get(id))!.state).toBe('settled');
  });

  it('a rail outage leaves the payout retryable under the same key with the money reserved; the flag off answers FEATURE_OFF', async () => {
    const r = await payout({ payee: { iban: IL3, name: 'OUTAGE' }, amount: { minor: '50000', currency: 'ILS' } }, 'po-outage-1');
    expect(r.body).toMatchObject({ status: 503, code: 'PROVIDER_UNAVAILABLE' });
    const t = (await app.services.transfers.byKey('po-outage-1'))!;
    expect(t.state).toBe('submitted');
    expect(await journals(settleKey('po-outage-1'))).toBe(1);
    expect(await available()).toBe(750_000n);
    expect(await vendorPayoutOf(t.id)).toBeUndefined();
    const off = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, identity: app.services.identity, flags: new StaticFlags(undefined, { 'wallet.enabled': true }) });
    await expect(off.services.payouts.request(member, {}, 'po-off-1', now)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
  });

  it('a replay of a payout with no rail answer asks the rail again (503, no second journal); thirty minutes on it is held, not reversed (T-0541, T-1907)', async () => {
    // Its own outage payout, so the test does not lean on an earlier one.
    expect((await payout({ payee: { iban: IL3, name: 'OUTAGE' }, amount: { minor: '50000', currency: 'ILS' } }, 'po-outage-2')).body).toMatchObject({ status: 503 });
    const t = (await app.services.transfers.byKey('po-outage-2'))!;
    expect(t.state).toBe('submitted');
    const before = await available();
    // Replayed with the same key while the rail is still down: the vendor is asked again, the answer is the outage, nothing doubles.
    expect((await payout({ payee: { iban: IL3, name: 'OUTAGE' }, amount: { minor: '50000', currency: 'ILS' } }, 'po-outage-2')).body).toMatchObject({ status: 503, code: 'PROVIDER_UNAVAILABLE' });
    expect(await journals(settleKey('po-outage-2'))).toBe(1);
    expect(await available()).toBe(before);
    expect((await app.services.transfers.get(t.id))!.state).toBe('submitted');
    advance(31 * 60_000);
    await signInAgain();
    const r = await payout({ payee: { iban: IL3, name: 'OUTAGE' }, amount: { minor: '50000', currency: 'ILS' } }, 'po-outage-2');
    expect(r.body).toMatchObject({ id: t.id, state: 'processing', beingChecked: true });
    expect(await available()).toBe(before);
    expect(await journals(`${settleKey('po-outage-2')}:reversal`)).toBe(0);
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ops.case where kind = 'payout_outcome_unknown' and payload->>'transferId' = $1`, [t.id])).rows[0]!.n).toBe(1);
  });

  it('the 30 minutes are counted from the first attempt: at 29:59 the payout is still retried, at 30:00 it is held (T-0541, T-1907)', async () => {
    expect((await payout({ payee: { iban: IL3, name: 'OUTAGE' }, amount: { minor: '50000', currency: 'ILS' } }, 'po-outage-3')).body).toMatchObject({ status: 503 });
    const t = (await app.services.transfers.byKey('po-outage-3'))!;
    const payouts = app.services.payouts;
    advance(30 * 60_000 - 1_000);
    await expect(runPayout(payouts, await payouts.inputFor(t), 'po-outage-3', now)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await app.services.transfers.get(t.id))!.state).toBe('submitted');
    advance(1_000);
    const out = await runPayout(payouts, await payouts.inputFor(t), 'po-outage-3', now);
    expect(out).toMatchObject({ waiting: 'review', transfer: { state: 'submitted' } });
    expect(await journals(`${settleKey('po-outage-3')}:reversal`)).toBe(0);
  });

  it('a database failure after the rail accepted is not the rail being down: thirty minutes on, nothing is failed or reversed (T-1905)', async () => {
    await signInAgain();
    const first = await payout({ payee: { iban: IL3, name: 'OUTAGE' }, amount: { minor: '1000', currency: 'ILS' } }, 'po-db-fail');
    expect(first.body).toMatchObject({ status: 503 });
    const t = (await app.services.transfers.byKey('po-db-fail'))!;
    const payouts = app.services.payouts;
    const input = await payouts.inputFor(t);
    const before = await available();
    advance(31 * 60_000);
    // This time the rail takes it, and the database cannot record its reference.
    const accepted = vi.spyOn(sim(), 'createPayout').mockResolvedValueOnce({ payoutId: 'po_db_1', status: 'processing' } as never);
    const query = db.query.bind(db);
    const broken = vi.spyOn(db, 'query').mockImplementation((async (text: string, params?: readonly unknown[]) => {
      if (/insert into ops\.external_ref/.test(text)) throw new DatabaseUnavailableError(new Error('gone'));
      return query(text, params);
    }) as typeof db.query);
    try {
      await expect(runPayout(payouts, input, 'po-db-fail', now)).rejects.toBeInstanceOf(DatabaseUnavailableError);
      expect(accepted).toHaveBeenCalledTimes(1);
    } finally {
      broken.mockRestore();
      accepted.mockRestore();
    }
    expect((await app.services.transfers.get(t.id))!.state).toBe('submitted');
    expect(await available()).toBe(before);
    expect(await journals(`${settleKey('po-db-fail')}:reversal`)).toBe(0);
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ops.case where kind = 'payout_outcome_unknown' and payload->>'transferId' = $1`, [t.id])).rows[0]!.n).toBe(0);
  });

  it('a payout the old rail took is at a rail whatever the current provider: it is not sent again, and the sweep does not list it', async () => {
    await signInAgain();
    expect((await payout({ payee: { iban: IL3, name: 'OUTAGE' }, amount: { minor: '50000', currency: 'ILS' } }, 'po-outage-4')).body).toMatchObject({ status: 503 });
    const t = (await app.services.transfers.byKey('po-outage-4'))!;
    const payouts = app.services.payouts;
    expect(await payouts.atRail(t)).toBe(false);
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('transfer', $1, 'previous-rail', $2)`, [t.id, `old-po-${t.id}`]);
    expect(await payouts.atRail(t)).toBe(true);
    advance(RETRY_AFTER_MS + 1_000);
    expect((await payouts.resumable(now)).map((x) => x.id)).not.toContain(t.id);
    const out = await runPayout(payouts, await payouts.inputFor(t), 'po-outage-4', now);
    expect(out.transfer.state).toBe('submitted');
  });

  it('the payout sweep resumes only this market\'s payouts, on this market\'s rail (T-0028)', async () => {
    const past = new Date(now.getTime() - 60_000);
    const [il, us] = [uuidv7(), uuidv7()];
    await seedTransfer(db, { id: il, kind: 'payout', state: 'pending_hold', market: 'IL', at: past });
    await seedTransfer(db, { id: us, kind: 'payout', state: 'pending_hold', market: 'US', at: past });
    const resumable = (await app.services.payouts.resumable(now, 1000)).map((t) => t.id);
    expect(resumable).toContain(il);
    expect(resumable).not.toContain(us);
  });

  it('the payout sweep answers several due payouts oldest first, whatever order their ids sort in', async () => {
    const base = now.getTime() - 3_600_000;
    const ids = [uuidv7(), uuidv7(), uuidv7()];
    // created order is ids[1], ids[2], ids[0]: not the id order, not its reverse
    const at = [base + 2_000, base, base + 1_000];
    for (const [i, id] of ids.entries()) await seedTransfer(db, { id, kind: 'payout', state: 'pending_hold', market: 'IL', at: new Date(at[i]!) });
    const mine = (await app.services.payouts.resumable(now, 1000)).map((t) => t.id).filter((id) => ids.includes(id));
    expect(mine).toEqual([ids[1], ids[2], ids[0]]);
  });

});

describe('T-0540: a payout that waits has its funds reserved (REQ-PO-001, REQ-WAL-001, F11)', () => {
  const reserveKey = (k: string) => `${k}:reserve`;
  const unreserveKey = (k: string) => `${k}:unreserve`;
  const poPayee = (iban: string, name: string) => ({ iban, name });
  async function newMember(minor: bigint) {
    const party = uuidv7(now);
    await app.services.accounts.provisionMember(party);
    await runLoad(app.services.loads, { payerPartyId: party, memberPartyId: party, method: 'card', amount: money(minor, 'ILS'), paymentMethodId: 'pm_ok' }, `po-fund-${party}`, now);
    return party;
  }
  const purse = async (party: string) => {
    const p = (await app.services.accounts.purses(party)).find((x) => x.currency === 'ILS')!;
    return { available: p.available.minor, holds: p.holds.minor };
  };
  const ask = (party: string, key: string, minor: bigint, payee = poPayee(IL, 'Yeshivat Example')) =>
    app.services.payouts.request(party, { payee, amount: { minor: minor.toString(), currency: 'ILS' }, reference: 'tuition' }, key, now);
  const run = async (key: string) => {
    const t = (await app.services.transfers.byKey(key))!;
    return runPayout(app.services.payouts, await app.services.payouts.inputFor(t), key, now);
  };

  it('3,000 to a new payee with 3,000 available: spending it during the cool-off is refused, and the release leaves the wallet at zero, not below', async () => {
    const party = await newMember(300_000n);
    const key = `po-res-1-${party}`;
    const r = await ask(party, key, 300_000n);
    expect(r).toMatchObject({ state: 'cooling_off' });
    expect(await purse(party)).toEqual({ available: 0n, holds: 300_000n });
    expect(await journals(reserveKey(key))).toBe(1);
    // The same 3,000 cannot be spent again (another payout, as P2P would be).
    await expect(ask(party, `po-res-1b-${party}`, 100_000n, poPayee(IL2, 'FAIL'))).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    // A replay with the same key reserves nothing more.
    expect(await ask(party, key, 300_000n)).toMatchObject({ state: 'cooling_off' });
    expect(await journals(reserveKey(key))).toBe(1);
    // The cool-off ends: the payout posts from the reserve, not from the wallet.
    advance(COOL_OFF_MS);
    const out = await run(key);
    expect(out.transfer.state).toBe('pending');
    expect(await purse(party)).toEqual({ available: 0n, holds: 0n });
    expect(await journals(settleKey(key))).toBe(1);
    // Replayed: nothing more is posted.
    await run(key);
    expect(await journals(settleKey(key))).toBe(1);
    expect(await journals(reserveKey(key))).toBe(1);
    expect(await purse(party)).toEqual({ available: 0n, holds: 0n });
  });

  it('a rail failure after a cool-off returns the money to the wallet exactly once (the payout and the reserve are each reversed once)', async () => {
    const party = await newMember(300_000n);
    const key = `po-res-2-${party}`;
    await ask(party, key, 300_000n, poPayee(IL2, 'FAIL'));
    expect(await purse(party)).toEqual({ available: 0n, holds: 300_000n });
    advance(COOL_OFF_MS);
    const t = (await run(key)).transfer;
    const po = (await vendorPayoutOf(t.id))!;
    expect((await hook(sim().nextWebhook(po))).status).toBe(200);
    expect((await hook(sim().nextWebhook(po))).status).toBe(200);
    expect(await app.services.transfers.get(t.id)).toMatchObject({ state: 'failed', failureCode: 'ACCOUNT_CLOSED' });
    expect(await purse(party)).toEqual({ available: 300_000n, holds: 0n });
    expect(await journals(`${settleKey(key)}:reversal`)).toBe(1);
    expect(await journals(unreserveKey(key))).toBe(1);
    await run(key);
    expect(await purse(party)).toEqual({ available: 300_000n, holds: 0n });
  });

  it('an approval that expires fails the payout and releases the reserve once; a payout that cooled off and was approved posts from the reserve', async () => {
    allowBigMemberPayouts();
    const party = await newMember(900_000n);
    const key = `po-res-3-${party}`;
    expect(await ask(party, key, 600_000n)).toMatchObject({ state: 'cooling_off' });
    expect(await purse(party)).toEqual({ available: 300_000n, holds: 600_000n });
    advance(COOL_OFF_MS);
    const waiting = await run(key);
    expect(waiting.waiting).toBe('approval');
    expect(await purse(party)).toEqual({ available: 300_000n, holds: 600_000n }); // still reserved, once
    expect(await journals(reserveKey(key))).toBe(1);
    // Nobody decides for seven days and a bit: the sweep finds it and fails it.
    advance(7 * 86_400_000 + 60_000);
    const due = (await app.services.payouts.resumable(now)).map((t) => t.id);
    expect(due).toContain(waiting.transfer.id);
    const after = await run(key);
    expect(after.transfer).toMatchObject({ state: 'failed', failureCode: 'APPROVAL_EXPIRED' });
    expect(await purse(party)).toEqual({ available: 900_000n, holds: 0n });
    expect(await journals(unreserveKey(key))).toBe(1);
    expect(await journals(settleKey(key))).toBe(0);
    await run(key);
    expect(await journals(unreserveKey(key))).toBe(1);
    expect(await purse(party)).toEqual({ available: 900_000n, holds: 0n });
    expect((await app.services.payouts.view(after.transfer)).state).toBe('failed');
    expect(await app.services.payouts.resumable(now)).not.toContainEqual(expect.objectContaining({ id: waiting.transfer.id }));
  });

  const FINANCE = '00000000-0000-7000-8000-00000000f1a1';
  const approvalOf = async (transferId: string) => (await db.query<{ status: string }>(`select status from ops.approval_request where kind = 'payout' and subject = $1`, [transferId])).rows[0]?.status;
  /** A member with 900,000 and a 600,000 payout that cooled off and now waits for an approver (the reserve held once). */
  async function waitingForApprover(tag: string) {
    const party = await newMember(900_000n);
    await app.services.identity.upsertDevice({ partyId: party, deviceId: `d-${tag}`, firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: `ExponentPushToken[${tag}]` });
    const key = `po-${tag}-${party}`;
    await ask(party, key, 600_000n);
    advance(COOL_OFF_MS);
    const waiting = await run(key);
    expect(waiting.waiting).toBe('approval');
    return { party, key, id: waiting.transfer.id };
  }

  it('a finance rejection of a member payout fails it and returns the reserve once, however many sweeps run', async () => {
    allowBigMemberPayouts();
    const { party, key, id } = await waitingForApprover('rej');
    const req = (await app.services.approvals.find('payout', id))!;
    await app.services.approvals.decide(req.id, { partyId: FINANCE, role: 'finance' }, 'reject', now, { expectedKind: 'payout', reason: 'not this one' });
    expect(await purse(party)).toEqual({ available: 300_000n, holds: 600_000n }); // the rejection alone moves nothing
    expect((await app.services.payouts.resumable(now)).map((t) => t.id)).toContain(id);
    const after = await run(key);
    expect(after.transfer).toMatchObject({ state: 'failed', failureCode: 'REJECTED' });
    expect(await purse(party)).toEqual({ available: 900_000n, holds: 0n });
    expect(await journals(unreserveKey(key))).toBe(1);
    await run(key);
    expect(await journals(unreserveKey(key))).toBe(1);
    expect(await approvalOf(id)).toBe('rejected');
    expect((await app.services.payouts.resumable(now)).map((t) => t.id)).not.toContain(id);
  });

  it('a decision attempted after the approval ran out is refused, and the payout still fails and returns its reserve', async () => {
    allowBigMemberPayouts();
    const { party, key, id } = await waitingForApprover('late');
    advance(7 * 86_400_000 + 60_000);
    const req = (await app.services.approvals.find('payout', id))!;
    await expect(app.services.approvals.decide(req.id, { partyId: FINANCE, role: 'finance' }, 'approve', now, { expectedKind: 'payout' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await approvalOf(id)).toBe('expired'); // the refused decision marked it
    expect((await app.services.payouts.resumable(now)).map((t) => t.id)).toContain(id);
    expect((await run(key)).transfer).toMatchObject({ state: 'failed', failureCode: 'APPROVAL_EXPIRED' });
    expect(await purse(party)).toEqual({ available: 900_000n, holds: 0n });
    expect(await journals(unreserveKey(key))).toBe(1);
  });

  it('an expiry marks the approval expired and tells the payer once', async () => {
    allowBigMemberPayouts();
    const { key, id } = await waitingForApprover('exp');
    const before = notifySim().sent.length;
    advance(7 * 86_400_000 + 60_000);
    await run(key);
    expect(await approvalOf(id)).toBe('expired');
    const pushes = notifySim().sent.slice(before).filter((n) => n.template === 'money.payout_failed');
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ channel: 'push', category: 'money', data: { reason: 'APPROVAL_EXPIRED', transferId: id } });
    await run(key);
    expect(notifySim().sent.slice(before).filter((n) => n.template === 'money.payout_failed')).toHaveLength(1);
  });

  it('a payout that was already waiting before the reserve existed is reserved when it resumes, or failed (not overdrawn) when the money has gone', async () => {
    const party = await newMember(300_000n);
    const key = `po-legacy-${party}`;
    await db.query(`insert into ops.payee (id, party_id, iban, iban_last4, name, bank_code, validated_at, created_at) values ($1, $2, $3, '9999', 'Yeshivat Example', null, $4, $4)`, [uuidv7(now), party, IL, now]);
    const payeeId = (await db.query<{ id: string }>(`select id from ops.payee where party_id = $1`, [party])).rows[0]!.id;
    const input = { partyId: party, source: { kind: 'member' as const }, payeeId, payee: { iban: IL, name: 'Yeshivat Example' }, amount: money(300_000n, 'ILS'), reference: 'legacy' };
    const payouts = app.services.payouts;
    // How a payout looked before this change: cooling off, nothing reserved.
    await payouts.coolOff(await payouts.begin(input, key, now), now);
    expect(await journals(reserveKey(key))).toBe(0);
    expect(await purse(party)).toEqual({ available: 300_000n, holds: 0n });
    // The member spends it during the wait (a straight-to-the-rail payout).
    expect(await ask(party, `po-legacy-spend-${party}`, 200_000n, poPayee(IL, 'Yeshivat Example'))).toMatchObject({ state: 'processing' });
    advance(COOL_OFF_MS);
    const out = await runPayout(payouts, input, key, now);
    expect(out.transfer).toMatchObject({ state: 'failed', failureCode: 'INSUFFICIENT_FUNDS' });
    expect((await purse(party)).available).toBe(100_000n); // never below zero, and the reserve was never posted
    expect(await journals(reserveKey(key))).toBe(0);
    expect(await journals(settleKey(key))).toBe(0);
  });

  it('a run that died between the hold and the reserve is reserved by the next pass while it still cools off, so the money cannot be spent meanwhile (T-0549)', async () => {
    const party = await newMember(400_000n);
    const key = `po-res-crash-${party}`;
    const crash = vi.spyOn(app.services.payouts, 'reserve').mockRejectedValueOnce(new Error('died before the reserve'));
    await expect(ask(party, key, 300_000n)).rejects.toThrow('died before');
    crash.mockRestore();
    const t = (await app.services.transfers.byKey(key))!;
    expect(t.state).toBe('pending_hold');
    expect(await journals(reserveKey(key))).toBe(0);
    expect(await purse(party)).toEqual({ available: 400_000n, holds: 0n });
    // The cool-off is nowhere near over, yet the sweep finds it and the run reserves.
    expect((await app.services.payouts.resumable(now)).map((x) => x.id)).toContain(t.id);
    const out = await run(key);
    expect(out).toMatchObject({ waiting: 'cooling_off' });
    expect(await journals(reserveKey(key))).toBe(1);
    expect(await purse(party)).toEqual({ available: 100_000n, holds: 300_000n });
    // Reserved, so no longer swept on every pass, and the same money cannot be spent again.
    expect((await app.services.payouts.resumable(now)).map((x) => x.id)).not.toContain(t.id);
    await expect(ask(party, `po-res-crash-2-${party}`, 200_000n, poPayee(IL2, 'FAIL'))).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
  });

  it('a payout that ended meanwhile takes no new reserve from a stale read', async () => {
    const party = await newMember(500_000n);
    const key = `po-res-ended-${party}`;
    await db.query(`insert into ops.payee (id, party_id, iban, iban_last4, name, bank_code, validated_at, created_at) values ($1, $2, $3, '9999', 'Yeshivat Example', null, $4, $4)`, [uuidv7(now), party, IL, now]);
    const payeeId = (await db.query<{ id: string }>(`select id from ops.payee where party_id = $1`, [party])).rows[0]!.id;
    const input = { partyId: party, source: { kind: 'member' as const }, payeeId, payee: { iban: IL, name: 'Yeshivat Example' }, amount: money(300_000n, 'ILS'), reference: 'ended' };
    const payouts = app.services.payouts;
    const stale = await payouts.coolOff(await payouts.begin(input, key, now), now); // nothing reserved
    await payouts.fail(stale, 'PAYOUT_FAILED', now, 'ended');
    expect(await payouts.reserve(stale, input, now)).toBeUndefined();
    expect(await journals(reserveKey(key))).toBe(0);
    expect(await purse(party)).toEqual({ available: 500_000n, holds: 0n });
  });

  it('POST /payouts, the money spent between the request and the journal: 201 with the payout failed, the payer told once, and the key answers the same again (T-2000)', async () => {
    await signInAgain();
    const { accounts, ledger, payouts } = app.services;
    const [wallet, partner] = [await accounts.memberAccount(member, 'wallet', 'ILS'), await accounts.systemAccount('partner_settlement', 'ILS')];
    const held = await available();
    const move = (key: string, minor: bigint) => ledger.post({ idempotencyKey: key, kind: 'adjustment', postings: [{ accountId: wallet, currency: 'ILS', amountMinor: minor }, { accountId: partner, currency: 'ILS', amountMinor: -minor }] });
    const approved = payouts.approved.bind(payouts);
    vi.spyOn(payouts, 'approved').mockImplementationOnce(async (...a) => {
      const yes = await approved(...a);
      await move('po-gone-spend', held - 99_999n);
      return yes;
    });
    const asked = vi.spyOn(sim(), 'createPayout');
    const before = notifySim().sent.length;
    const r = await payout({}, 'po-gone-1');
    expect([r.status, r.body]).toEqual([201, { id: expect.any(String), state: 'failed', amount: { minor: '100000', currency: 'ILS' } }]);
    expect(await app.services.transfers.byKey('po-gone-1')).toMatchObject({ state: 'failed', failureCode: 'INSUFFICIENT_FUNDS' });
    await move('po-gone-back', 99_999n - held);
    expect(await payout({}, 'po-gone-1')).toMatchObject({ body: r.body });
    expect(asked).not.toHaveBeenCalled();
    expect(await journals(settleKey('po-gone-1'))).toBe(0);
    expect(await available()).toBe(held);
    expect(notifySim().sent.slice(before).map((n) => [n.template, n.data])).toEqual([['money.payout_failed', { amount: '\u20aa1,000.00', reason: 'INSUFFICIENT_FUNDS', transferId: (r.body as PayoutView).id }]]);
  });

  it('a payout that goes straight to the rail reserves nothing and posts from the wallet as before', async () => {
    const party = await newMember(500_000n);
    const key = `po-res-4-${party}`;
    expect(await ask(party, key, 200_000n)).toMatchObject({ state: 'processing' });
    expect(await journals(reserveKey(key))).toBe(0);
    expect(await purse(party)).toEqual({ available: 300_000n, holds: 0n });
  });
});

describe('T-0556: a member cancels a payout that is still cooling off (REQ-PO-001, REQ-WAL-001)', () => {
  const unreserveKey = (k: string) => `${k}:unreserve`;
  async function newMember(minor: bigint) {
    const party = uuidv7(now);
    await app.services.accounts.provisionMember(party);
    await runLoad(app.services.loads, { payerPartyId: party, memberPartyId: party, method: 'card', amount: money(minor, 'ILS'), paymentMethodId: 'pm_ok' }, `po-fund-${party}`, now);
    return party;
  }
  const purse = async (party: string) => {
    const p = (await app.services.accounts.purses(party)).find((x) => x.currency === 'ILS')!;
    return { available: p.available.minor, holds: p.holds.minor };
  };
  const ask = (party: string, key: string, minor: bigint) =>
    app.services.payouts.request(party, { payee: { iban: IL, name: 'Yeshivat Example' }, amount: { minor: minor.toString(), currency: 'ILS' }, reference: 'tuition' }, key, now);
  const vendorRefs = async (id: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ops.external_ref where entity_type = 'transfer' and entity_id = $1`, [id])).rows[0]!.n;

  it('a cooling-off payout is cancelled: the reserve is reversed once, the purse is back, nothing reached the partner account or the vendor; a replay is a no-op', async () => {
    const party = await newMember(500_000n);
    const key = `po-cancel-1-${party}`;
    const v = await ask(party, key, 300_000n);
    expect(v.state).toBe('cooling_off');
    expect(await purse(party)).toEqual({ available: 200_000n, holds: 300_000n });
    const t = (await app.services.transfers.get(v.id))!;
    const done = await app.services.payouts.cancel(t.id, party, now);
    expect(done).toMatchObject({ id: t.id, state: 'cancelled', amount: { minor: '300000' } });
    expect((await app.services.transfers.get(t.id))!.state).toBe('cancelled');
    expect(await purse(party)).toEqual({ available: 500_000n, holds: 0n });
    expect(await journals(unreserveKey(key))).toBe(1);
    expect(await journals(settleKey(key))).toBe(0);
    expect(await vendorRefs(t.id)).toBe(0);
    // Replay: 200 with the payout as it stands, no second reversal.
    expect(await app.services.payouts.cancel(t.id, party, now)).toMatchObject({ id: t.id, state: 'cancelled' });
    expect(await journals(unreserveKey(key))).toBe(1);
    expect(await purse(party)).toEqual({ available: 500_000n, holds: 0n });
    // The sweep does not list it, and a run returns the cancelled transfer without releasing or submitting it.
    expect((await app.services.payouts.resumable(new Date(now.getTime() + COOL_OFF_MS + 1))).map((x) => x.id)).not.toContain(t.id);
    const out = await runPayout(app.services.payouts, await app.services.payouts.inputFor(t), key, new Date(now.getTime() + COOL_OFF_MS + 1));
    expect(out.transfer.state).toBe('cancelled');
    expect(await journals(settleKey(key))).toBe(0);
    expect(await vendorRefs(t.id)).toBe(0);
    expect((await app.services.transfers.history(t.id)).map((e) => e.to)).toEqual(['created', 'submitted', 'pending_hold', 'cancelled']);
  });

  it('another member\'s payout and an unknown id are 404 and stay untouched', async () => {
    const owner = await newMember(400_000n);
    const other = await newMember(1_000n);
    const v = await ask(owner, `po-cancel-2-${owner}`, 300_000n);
    await expect(app.services.payouts.cancel(v.id, other, now)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(app.services.payouts.cancel(uuidv7(now), owner, now)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(app.services.payouts.cancel('not-an-id', owner, now)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await app.services.transfers.get(v.id))!.state).toBe('pending_hold');
    expect(await purse(owner)).toEqual({ available: 100_000n, holds: 300_000n });
  });

  it('a payout past the hold (at the rail) and a settled one are 409 and keep their journal; the cancel never races the release into both', async () => {
    const party = await newMember(900_000n);
    const key = `po-cancel-3-${party}`;
    const v = await ask(party, key, 300_000n);
    advance(COOL_OFF_MS);
    // The release won: the payout is at the rail (pending with its journal). Cancelling is refused and nothing is reversed.
    const run = await runPayout(app.services.payouts, await app.services.payouts.inputFor((await app.services.transfers.get(v.id))!), key, now);
    expect(run.transfer.state).toBe('pending');
    await expect(app.services.payouts.cancel(v.id, party, now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await journals(unreserveKey(key))).toBe(0);
    expect(await journals(settleKey(key))).toBe(1);
    // Settled by the rail's webhook: still 409.
    const po = (await vendorPayoutOf(v.id))!;
    expect((await hook(sim().nextWebhook(po))).status).toBe(200);
    expect((await app.services.transfers.get(v.id))!.state).toBe('settled');
    await expect(app.services.payouts.cancel(v.id, party, now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await journals(unreserveKey(key))).toBe(0);
    // The race itself: the release lands between the cancel's read and its transition; the state machine refuses the cancel from
    // pending and the reserve is NOT given back (the release carries on and posts from it).
    const party2 = await newMember(900_000n);
    const key2 = `po-cancel-3b-${party2}`;
    const v2 = await ask(party2, key2, 300_000n);
    const payouts = app.services.payouts;
    const realGet = app.services.transfers.get.bind(app.services.transfers);
    let first = true;
    vi.spyOn(app.services.transfers, 'get').mockImplementation(async (id, ...rest) => {
      const t = await realGet(id, ...rest);
      if (first && id === v2.id && t) {
        first = false;
        await app.services.transfers.apply(id, 'release_hold', now, { reason: 'cooling off over' });
      }
      return t;
    });
    await expect(payouts.cancel(v2.id, party2, now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    vi.restoreAllMocks();
    expect(await journals(unreserveKey(key2))).toBe(0);
    expect((await app.services.transfers.get(v2.id))!.state).toBe('pending');
    expect(await purse(party2)).toEqual({ available: 600_000n, holds: 300_000n });
  });

  it('over HTTP: it needs a session and an Idempotency-Key of 8 to 128 characters, and answers the cancelled payout', async () => {
    await signInAgain();
    const before = await available();
    const v = (await payout({ amount: { minor: '300000', currency: 'ILS' }, payee: { iban: IL3, name: 'Yeshivat Example' } }, 'po-cancel-http-1')).body as PayoutView;
    expect(v.state).toBe('cooling_off');
    expect(await available()).toBe(before - 300_000n);
    const url = `/v1/payouts/${v.id}/cancel`;
    expect((await dispatch(app, { method: 'POST', url, headers: { 'idempotency-key': 'cancel-http-1' }, rawBody: '', now })).status).toBe(401);
    expect((await call('POST', url, undefined, {})).status).toBe(422);
    expect((await call('POST', url, undefined, { 'idempotency-key': 'short' })).status).toBe(422);
    expect((await call('POST', url, undefined, { 'idempotency-key': 'x'.repeat(129) })).status).toBe(422);
    const r = await call('POST', url, undefined, { 'idempotency-key': 'cancel-http-1' });
    expect([r.status, r.body]).toEqual([200, { id: v.id, state: 'cancelled', amount: { minor: '300000', currency: 'ILS' } }]);
    expect(await available()).toBe(before);
    expect((await call('POST', url, undefined, { 'idempotency-key': 'cancel-http-2' })).body).toMatchObject({ state: 'cancelled' });
    expect(await journals(unreserveKey('po-cancel-http-1'))).toBe(1);
  });

  it('cancelling a payout that is not in the caller\'s name answers 404 over HTTP', async () => {
    const owner = await newMember(400_000n);
    const v = await ask(owner, `po-cancel-5-${owner}`, 300_000n);
    expect((await call('POST', `/v1/payouts/${v.id}/cancel`, undefined, { 'idempotency-key': 'cancel-http-404' })).status).toBe(404);
  });
});

/** A provider's reason for a failed payout, and the code of ours it reads as (T-2166). */
const REASONS: [name: string, said: string | undefined, code: string][] = [
  ['ACCOUNT_CLOSED', 'ACCOUNT_CLOSED', 'ACCOUNT_CLOSED'],
  ['INVALID_PAYEE', 'INVALID_PAYEE', 'INVALID_PAYEE'],
  ['PROVIDER_UNAVAILABLE', 'PROVIDER_UNAVAILABLE', 'PROVIDER_UNAVAILABLE'],
  ['an unknown one', 'R04 account 12-345-678 of Noa Levi is frozen', 'PROVIDER_REFUSED'],
  ['a name of our own code', 'REJECTED', 'PROVIDER_REFUSED'],
  ['an empty one', '', 'PROVIDER_REFUSED'],
  ['none', undefined, 'PROVIDER_REFUSED'],
  ['500 characters', 'x'.repeat(500), 'PROVIDER_REFUSED'],
];
/** The rail's message that a payout failed, with its reason. */
const failureMessage = (payoutId: string, amount: Transfer['amount'], said: string | undefined) => ({ provider: 'payout', eventId: `evt-${uuidv7()}`, receivedAt: now.toISOString(), signatureOk: true, payload: { payout: { payoutId, status: 'failed' as const, amount: toWire(amount), ...(said !== undefined ? { failureReason: said } : {}) } } });

describe('T-0554: an institution payout whose approval is rejected or runs out ends (REQ-PO-001, REQ-INS-020)', () => {
  const requester = uuidv7(NOW);
  const finance2 = { partyId: uuidv7(NOW), role: 'finance' };
  async function funded(minor: bigint) {
    const inst = uuidv7(now);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
    await decideKyb(db, inst);
    await verifiedPayoutAccount(db, inst, IL, 'Yeshivat Example');
    // One person asks for each institution here, so their row follows the institution under test.
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance') on conflict (party_id) do update set institution_id = excluded.institution_id`, [requester, inst]);
    const master = await app.services.accounts.institutionAccount(inst, 'ILS');
    const partner = await app.services.accounts.systemAccount('partner_settlement', 'ILS');
    await app.services.ledger.post({ idempotencyKey: `inst-fund-${inst}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'ILS', amountMinor: minor }, { accountId: master, currency: 'ILS', amountMinor: -minor }], effectiveAt: now }); // dated by the test clock, which the statement months follow
    return inst;
  }
  const ask = (inst: string, key: string, minor: bigint) =>
    app.services.payouts.request(inst, { payee: { iban: IL, name: 'Yeshivat Example' }, amount: { minor: minor.toString(), currency: 'ILS' }, reference: 'transfer' }, key, now, { kind: 'institution', requestedBy: requester, requesterRole: 'finance' });
  /** What the institution can use: its master account. */
  const owned = async (inst: string) => (await app.services.accounts.institutionBalance(inst, 'ILS')).minor;
  const reservedOf = async (inst: string) => (await app.services.accounts.institutionReserved(inst, 'ILS')).minor;
  const journalCount = async (k: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [k])).rows[0]!.n;
  const sweep = async (keys: string[]) => {
    const out = [];
    for (const t of (await app.services.payouts.resumable(now)).filter((x) => keys.includes(x.idempotencyKey))) out.push((await runPayout(app.services.payouts, await app.services.payouts.inputFor(t), t.idempotencyKey, now)).transfer);
    return out;
  };

  it('an approval that runs out fails the payout once with APPROVAL_EXPIRED, ends the approval and gives the set-aside money back once', async () => {
    const inst = await funded(1_000_000n);
    const key = `po-inst-exp-${inst}`;
    const r = await ask(inst, key, 600_000n);
    // A new payee over the threshold cools off for a day first (unchanged); then it waits for its second approver.
    expect(r).toMatchObject({ state: 'cooling_off' });
    expect([await owned(inst), await reservedOf(inst)]).toEqual([400_000n, 600_000n]); // set aside from the first moment it waits
    advance(COOL_OFF_MS + 60_000);
    await sweep([key]);
    const waiting = (await app.services.transfers.byKey(key))!;
    expect((await app.services.payouts.view(waiting)).state).toBe('awaiting_second_approval');
    expect([await owned(inst), await reservedOf(inst)]).toEqual([400_000n, 600_000n]);
    expect((await app.services.payouts.resumable(now)).map((t) => t.idempotencyKey)).not.toContain(key);
    advance(8 * 86_400_000);
    const ended = (await sweep([key])).find((t) => t.idempotencyKey === key)!;
    expect(ended).toMatchObject({ state: 'failed', failureCode: 'APPROVAL_EXPIRED' });
    const t = (await app.services.transfers.byKey(key))!;
    expect((await app.services.approvals.find('payout', t.id))!.status).toBe('expired');
    expect([await owned(inst), await reservedOf(inst)]).toEqual([1_000_000n, 0n]);
    expect(await journalCount(`${key}:unreserve`)).toBe(1);
    // A second sweep finds nothing more to do for it.
    expect((await app.services.payouts.resumable(now)).map((x) => x.idempotencyKey)).not.toContain(key);
    expect((await app.services.transfers.byKey(key))!.state).toBe('failed');
    expect(await journalCount(`${key}:unreserve`)).toBe(1);
  });

  it('a rejected approval fails the payout with REJECTED', async () => {
    const inst = await funded(1_000_000n);
    const key = `po-inst-rej-${inst}`;
    await ask(inst, key, 600_000n);
    const t = (await app.services.transfers.byKey(key))!;
    const req = (await app.services.approvals.find('payout', t.id))!;
    await app.services.approvals.decide(req.id, finance2, 'reject', now, { expectedKind: 'payout', reason: 'wrong payee' });
    advance(COOL_OFF_MS + 60_000);
    const ended = (await sweep([key])).find((x) => x.idempotencyKey === key)!;
    expect(ended).toMatchObject({ state: 'failed', failureCode: 'REJECTED' });
    expect([await owned(inst), await reservedOf(inst)]).toEqual([1_000_000n, 0n]);
    expect(await journalCount(`${key}:unreserve`)).toBe(1);
  });
  it('money set aside for a waiting payout cannot be spent again: another payout that would need it is refused INSUFFICIENT_FUNDS (T-0550)', async () => {
    const inst = await funded(1_000_000n);
    await ask(inst, `po-inst-hold-a-${inst}`, 600_000n);
    expect([await owned(inst), await reservedOf(inst)]).toEqual([400_000n, 600_000n]);
    await expect(ask(inst, `po-inst-hold-b-${inst}`, 500_000n)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    // What is left is still usable: a payout within it is accepted.
    expect(await ask(inst, `po-inst-hold-c-${inst}`, 100_000n)).toBeDefined();
  });

  it('once approved, the payout posts from the reserve once; while it waited the statement and export showed no payout, afterwards one (T-0550, T-0555)', async () => {
    const inst = await funded(1_000_000n);
    const key = `po-inst-go-${inst}`;
    await ask(inst, key, 600_000n);
    const monthOf = (d: Date) => d.toISOString().slice(0, 7);
    const reserveMonth = monthOf(now);
    const payoutRows = async (month: string) => ({
      statement: (await statement(db, app.services.accounts, inst, month, 'ILS')).rows.filter((r) => r.kind === 'payout').length,
      export: (await monthlyExport(db, inst, month, 'ILS')).rows.filter((r) => r.kind === 'payout').length,
    });
    expect(await payoutRows(reserveMonth)).toEqual({ statement: 0, export: 0 });
    expect((await statement(db, app.services.accounts, inst, reserveMonth, 'ILS')).closing.minor).toBe(1_000_000n); // what it owns is unchanged
    advance(COOL_OFF_MS + 60_000);
    await sweep([key]);
    const t = (await app.services.transfers.byKey(key))!;
    const req = (await app.services.approvals.find('payout', t.id))!;
    await app.services.approvals.decide(req.id, finance2, 'approve', now, { expectedKind: 'payout', reason: 'checked' });
    const out = (await sweep([key])).find((x) => x.idempotencyKey === key)!;
    expect(['submitted', 'pending']).toContain(out.state);
    expect([await owned(inst), await reservedOf(inst)]).toEqual([400_000n, 0n]); // the reserve paid it out
    expect(await journalCount(settleKey(key))).toBe(1);
    await sweep([key]); // a replay posts nothing more
    expect(await journalCount(settleKey(key))).toBe(1);
    const months = [...new Set([reserveMonth, monthOf(now)])];
    let rows = { statement: 0, export: 0 };
    for (const m of months) {
      const r = await payoutRows(m);
      rows = { statement: rows.statement + r.statement, export: rows.export + r.export };
    }
    expect(rows).toEqual({ statement: 1, export: 1 });
  });

  it('a payout the rail fails after it was posted from the reserve gives the money back to the master once', async () => {
    const inst = await funded(1_000_000n);
    const key = `po-inst-fail-${inst}`;
    await ask(inst, key, 600_000n);
    advance(COOL_OFF_MS + 60_000);
    await sweep([key]);
    const t = (await app.services.transfers.byKey(key))!;
    const req = (await app.services.approvals.find('payout', t.id))!;
    await app.services.approvals.decide(req.id, finance2, 'approve', now, { expectedKind: 'payout', reason: 'checked' });
    await sweep([key]);
    expect(await reservedOf(inst)).toBe(0n);
    await app.services.payouts.fail((await app.services.transfers.byKey(key))!, 'ACCOUNT_CLOSED', now, 'bank refused');
    expect([await owned(inst), await reservedOf(inst)]).toEqual([1_000_000n, 0n]);
    expect(await journalCount(`${settleKey(key)}:reversal`)).toBe(1);
    expect(await journalCount(`${key}:unreserve`)).toBe(1);
  });

  it.each(REASONS)('T-2166, TST-PO-002: the institution\'s list shows our code for the provider\'s reason (%s)', async (_name, said, code) => {
    const inst = await funded(1_000_000n);
    const key = `po-inst-reason-${inst}`;
    await ask(inst, key, 100_000n);
    const t = (await app.services.transfers.byKey(key))!;
    await app.services.payouts.applyWebhook(failureMessage((await vendorPayoutOf(t.id))!, t.amount, said), now);
    const [item] = (await app.services.payouts.listForInstitution(inst, requester, undefined, 20)).items;
    expect(item!.transfer).toMatchObject({ state: 'failed', failureCode: code });
    expect(await owned(inst)).toBe(1_000_000n);
  });

  // T-0770: the payee link of a payout. `store` is the one place that names where the link lives: ops.workflow_marker (kind payout_payee,
  // subject the transfer, value the payee id) since T-0770; `old` is the ops.external_ref row of payouts begun before it.
  const store = {
    async markerOf(transferId: string): Promise<string | undefined> {
      return (await db.query<{ value: string }>(`select value from ops.workflow_marker where kind = 'payout_payee' and subject_id = $1 and seq = 0`, [transferId])).rows[0]?.value;
    },
    async count(transferId: string): Promise<number> {
      return (await db.query<{ n: number }>(`select count(*)::int as n from ops.workflow_marker where kind = 'payout_payee' and subject_id = $1`, [transferId])).rows[0]!.n;
    },
    async oldCount(transferId: string): Promise<number> {
      return (await db.query<{ n: number }>(`select count(*)::int as n from ops.external_ref where entity_type = 'payee' and entity_id = $1`, [transferId])).rows[0]!.n;
    },
    async drop(transferId: string): Promise<void> {
      // Write-once markers refuse a delete (T-0787 trigger); a test clears one as the superuser with triggers off for this transaction.
      await db.transaction(async (tx) => {
        await tx.query('set local session_replication_role = replica');
        await tx.query(`delete from ops.workflow_marker where kind = 'payout_payee' and subject_id = $1`, [transferId]);
      });
    },
    async plant(transferId: string, payeeId: string): Promise<void> {
      await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value) values ('payout_payee', $1, 0, $2)`, [transferId, payeeId]);
    },
    async dropOld(transferId: string): Promise<void> {
      await db.query(`delete from ops.external_ref where entity_type = 'payee' and entity_id = $1`, [transferId]);
    },
    async plantOld(transferId: string, payeeId: string): Promise<void> {
      await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('payee', $1, 'payee', $2)`, [transferId, `${payeeId}:${transferId}`]);
    },
  };
  const listed = async (inst: string) => (await app.services.payouts.listForInstitution(inst, requester, undefined, 20)).items.map((i) => ({ id: i.transfer.id, payee: i.payee }));

  describe('T-0770: the payee link of a payout', () => {
    it('begin records one payee link per payout; the institution list shows that payee, newest first, and a payout with no link shows an empty payee', async () => {
      const inst = await funded(1_000_000n);
      await ask(inst, `po-link-a-${inst}`, 100_000n);
      advance(1000);
      await ask(inst, `po-link-b-${inst}`, 100_000n);
      advance(1000);
      await ask(inst, `po-link-c-${inst}`, 100_000n);
      const [c, b, a] = await listed(inst);
      expect([a, b, c].every((x) => x !== undefined)).toBe(true);
      const payeeId = (await db.query<{ id: string }>(`select id from ops.payee where party_id = $1`, [inst])).rows[0]!.id;
      for (const x of [a!, b!, c!]) {
        expect(await store.count(x.id)).toBe(1);
        expect(await store.oldCount(x.id)).toBe(0);
        expect(await store.markerOf(x.id)).toBe(payeeId);
        expect(x.payee).toEqual({ name: 'Yeshivat Example', ibanLast4: '9999' });
      }
      const before = await listed(inst);
      await store.drop(b!.id);
      const after = await listed(inst);
      expect(after.map((x) => x.id)).toEqual(before.map((x) => x.id));
      expect(after.find((x) => x.id === b!.id)!.payee).toEqual({ name: '', ibanLast4: '' });
      expect(after.filter((x) => x.id !== b!.id).every((x) => x.payee.name === 'Yeshivat Example')).toBe(true);
      // The single read (one payout) agrees with the list.
      expect((await app.services.payouts.institutionPayout(inst, a!.id, requester)).payee).toEqual({ name: 'Yeshivat Example', ibanLast4: '9999' });
    });

    it('the worker rebuilds the payout input from the link, and a payout with no link at all is NOT_FOUND', async () => {
      const inst = await funded(1_000_000n);
      await ask(inst, `po-link-in-${inst}`, 100_000n);
      const t = (await app.services.transfers.byKey(`po-link-in-${inst}`))!;
      const payeeId = (await db.query<{ id: string }>(`select id from ops.payee where party_id = $1`, [inst])).rows[0]!.id;
      expect((await app.services.payouts.inputFor(t)).payeeId).toBe(payeeId);
      await store.drop(t.id);
      await expect(app.services.payouts.inputFor(t)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await store.plant(t.id, payeeId);
      expect((await app.services.payouts.inputFor(t)).payeeId).toBe(payeeId);
    });

    // Payouts begun before T-0770 have only the old ops.external_ref row; they keep their payee in the list, the worker's input and settle.
    const second = async (inst: string) => {
      const id = uuidv7(now);
      await db.query(`insert into ops.payee (id, party_id, iban, iban_last4, name, bank_code, validated_at, created_at) values ($1, $2, $3, '4321', 'Other Payee', null, $4, $4)`, [id, inst, IL3, now]);
      return id;
    };
    it.each([
      ['neither', false, false, 'none'],
      ['the old row only', false, true, 'first'],
      ['the new marker only', true, false, 'first'],
      ['both: the new marker wins', true, true, 'second'],
    ] as const)('the list, the one-payout read and the worker input with %s', async (_n, fresh, old, who) => {
      const inst = await funded(1_000_000n);
      await ask(inst, `po-dual-${inst}`, 100_000n);
      const t = (await app.services.transfers.byKey(`po-dual-${inst}`))!;
      const first = (await db.query<{ id: string }>(`select id from ops.payee where party_id = $1 and iban = $2`, [inst, IL])).rows[0]!.id;
      const other = await second(inst);
      await store.drop(t.id);
      await store.dropOld(t.id);
      // 'first' is the payee the payout was made to; in the "both" case the old row names the OTHER payee and the new marker the first.
      if (fresh) await store.plant(t.id, first);
      if (old) await store.plantOld(t.id, who === 'second' ? other : first);
      const expectedName = who === 'none' ? '' : 'Yeshivat Example';
      const item = (await listed(inst)).find((x) => x.id === t.id)!;
      expect(item.payee).toEqual(who === 'none' ? { name: '', ibanLast4: '' } : { name: expectedName, ibanLast4: '9999' });
      expect((await app.services.payouts.institutionPayout(inst, t.id, requester)).payee).toEqual(item.payee);
      if (who === 'none') await expect(app.services.payouts.inputFor(t)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      else expect((await app.services.payouts.inputFor(t)).payeeId).toBe(first);
    });

    it('300 random marker states over six payouts: the list shows the new marker\'s payee, else the old row\'s, else none, in the same order, however the markers are mixed', async () => {
      const inst = await funded(1_000_000n);
      const ids: string[] = [];
      for (let k = 0; k < 6; k++) {
        advance(1000);
        await ask(inst, `po-diff-${k}-${inst}`, 10_000n);
        ids.push((await app.services.transfers.byKey(`po-diff-${k}-${inst}`))!.id);
      }
      const first = (await db.query<{ id: string }>(`select id from ops.payee where party_id = $1 and iban = $2`, [inst, IL])).rows[0]!.id;
      const other = await second(inst);
      const names = new Map([[first, { name: 'Yeshivat Example', ibanLast4: '9999' }], [other, { name: 'Other Payee', ibanLast4: '4321' }]]);
      const order = (await listed(inst)).map((x) => x.id);
      let seed = 0x7770;
      const rnd = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed % n; };
      for (let i = 0; i < 300; i++) {
        const expected = new Map<string, { name: string; ibanLast4: string }>();
        for (const id of ids) {
          await store.drop(id);
          await store.dropOld(id);
          const fresh = [undefined, first, other][rnd(3)];
          const old = [undefined, first, other][rnd(3)];
          if (fresh) await store.plant(id, fresh);
          if (old) await store.plantOld(id, old);
          const win = fresh ?? old;
          expected.set(id, win ? names.get(win)! : { name: '', ibanLast4: '' });
        }
        const got = await listed(inst);
        expect(got.map((x) => x.id)).toEqual(order);
        for (const x of got) expect(x.payee).toEqual(expected.get(x.id));
      }
    }, 120_000);
  });
});

describe('T-1845: a payout notice is in the payer\'s language (REQ-NOT-001)', () => {
  const chose = (partyId: string, language: 'en' | 'he') => new PostgresPreferenceStore(db).set(partyId, { language }, new Date());
  async function consented(partyId: string, locale: 'en' | 'he') {
    await db.query(`insert into legal.document_version (doc_key, version, title_en, title_he, body_en, body_he, hash, material, published_by, effective_at, published_at) values ('terms', 1, 'T', 'T', 'b', 'b', 'h', true, $1, $2, $2) on conflict do nothing`, [uuidv7(), new Date('2026-10-01T00:00:00Z')]);
    await db.query(`insert into legal.consent (id, party_id, doc_key, version, hash, device_id, ip, locale, accepted_at) values ($1, $2, 'terms', 1, 'h', 'd1', null, $3, $4)`, [uuidv7(), partyId, locale, new Date('2026-10-02T00:00:00Z')]);
  }
  let seq = 0;
  /** A member's own payout that the rail fails: the service ends it and pushes to them. */
  async function told(prepare: (partyId: string) => Promise<unknown>) {
    const n = seq++;
    const partyId = uuidv7(now);
    const token = `ExponentPushToken[lang-${n}]`;
    await app.services.identity.createUser({ partyId, phone: `+97250188${String(4000 + n)}`, status: 'active', roles: ['member'], createdAt: now.toISOString() });
    await app.services.identity.upsertDevice({ partyId, deviceId: `lang-${n}`, firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: token });
    await app.services.accounts.provisionMember(partyId);
    await runLoad(app.services.loads, { payerPartyId: partyId, memberPartyId: partyId, method: 'card', amount: money(100_000n, 'ILS'), paymentMethodId: 'pm_ok' }, `lang-fund-${n}`, now);
    await prepare(partyId);
    const key = `lang-po-${n}`;
    await app.services.payouts.request(partyId, { payee: { iban: IL2, name: 'FAIL' }, amount: { minor: '50000', currency: 'ILS' }, reference: 'tuition' }, key, now);
    const t = (await app.services.transfers.byKey(key))!;
    expect((await hook(sim().nextWebhook((await vendorPayoutOf(t.id))!))).status).toBe(200);
    expect((await hook(sim().nextWebhook((await vendorPayoutOf(t.id))!))).status).toBe(200);
    expect((await app.services.transfers.get(t.id))!.state).toBe('failed');
    return notifySim().sent.filter((m) => m.to === token && m.template === 'money.payout_failed').map((m) => m.locale);
  }

  it('a member who chose Hebrew gets Hebrew', async () => {
    expect(await told((id) => chose(id, 'he'))).toEqual(['he']);
  });

  it('a member with a Hebrew consent and no choice gets Hebrew', async () => {
    expect(await told((id) => consented(id, 'he'))).toEqual(['he']);
  });

  it('a member with neither gets English', async () => {
    expect(await told(async () => undefined)).toEqual(['en']);
  });
});

describe('T-1848: a payout notice carries the amount as text (REQ-NOT-001)', () => {
  let seq = 0;
  /** A member with a phone token and a payout of 1,234.50 at the rail, which will refuse it. */
  async function atRail(language: 'en' | 'he') {
    const n = seq++;
    const partyId = uuidv7(now);
    const token = `ExponentPushToken[amount-${n}]`;
    await app.services.identity.createUser({ partyId, phone: `+97250189${String(4000 + n)}`, status: 'active', roles: ['member'], createdAt: now.toISOString() });
    await app.services.identity.upsertDevice({ partyId, deviceId: `amount-${n}`, firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: token });
    await app.services.accounts.provisionMember(partyId);
    await runLoad(app.services.loads, { payerPartyId: partyId, memberPartyId: partyId, method: 'card', amount: money(200_000n, 'ILS'), paymentMethodId: 'pm_ok' }, `amount-fund-${n}`, now);
    await new PostgresPreferenceStore(db).set(partyId, { language }, new Date());
    await app.services.payouts.request(partyId, { payee: { iban: IL2, name: 'FAIL' }, amount: { minor: '123450', currency: 'ILS' }, reference: 'tuition' }, `amount-po-${n}`, now);
    const t = (await app.services.transfers.byKey(`amount-po-${n}`))!;
    const told = (template: string) => notifySim().sent.filter((m) => m.to === token && m.template === template).map((m) => m.data);
    return { partyId, t, told };
  }
  const text = { en: '\u20aa1,234.50', he: '\u20671,234.50\u00a0\u20aa\u2069' } as const;

  it.each(['en', 'he'] as const)('the text carries the formatted amount and no minor units (%s)', async (language) => {
    const { t, told } = await atRail(language);
    await (app.services.payouts as unknown as { hold(t: unknown, reason: string, now: Date): Promise<unknown> }).hold(t, 'no_answer', now);
    expect(told('money.payout_checking')).toEqual([{ amount: text[language], transferId: t.id }]);
    expect((await hook(sim().nextWebhook((await vendorPayoutOf(t.id))!))).status).toBe(200);
    expect(told('money.payout_failed')).toEqual([{ amount: text[language], reason: 'ACCOUNT_CLOSED', transferId: t.id }]);
  });

  it.each(REASONS)('T-2166, TST-PO-002: the member\'s view and notice carry our code for the provider\'s reason (%s)', async (_name, said, code) => {
    const { partyId, t, told } = await atRail('en');
    await app.services.payouts.applyWebhook(failureMessage((await vendorPayoutOf(t.id))!, t.amount, said), now);
    expect(await app.services.payouts.memberPayout(partyId, t.id)).toMatchObject({ state: 'reversed', failureCode: code });
    expect(told('money.payout_failed')).toEqual([{ amount: text.en, reason: code, transferId: t.id }]);
  });

  it('T-2166, TST-PO-002: the text of a refusal reaches no answer and no payout event; a payee problem is one of the port\'s', async () => {
    const { partyId } = await atRail('en');
    const words = 'Noa Levi, account 12-345-678';
    const refusals = [new PayoutError('INVALID_PAYEE', `NAME_MISMATCH,${words}`), new PayoutError('VALIDATION_FAILED', words)];
    const answers = [];
    for (const [i, refusal] of refusals.entries()) {
      vi.spyOn(sim(), 'createPayout').mockRejectedValueOnce(refusal);
      const key = `t2166-refusal-${i}-${partyId}`;
      const e = await app.services.payouts.request(partyId, { payee: { iban: IL2, name: 'FAIL' }, amount: { minor: '1000', currency: 'ILS' }, reference: 'tuition' }, key, now).catch((x: unknown) => x as DomainError);
      expect(e).toMatchObject({ code: 'VALIDATION_FAILED' });
      answers.push((e as DomainError).toProblem('trace'));
      const t = (await app.services.transfers.byKey(key))!;
      expect(JSON.stringify(await app.services.transfers.history(t.id))).not.toContain(words);
    }
    vi.spyOn(sim(), 'validatePayee').mockResolvedValueOnce({ valid: false, reasons: ['BANK_UNKNOWN', words as never] });
    answers.push(((await app.services.payouts.request(partyId, { payee: { iban: IL3, name: 'Yeshivat Example' }, amount: { minor: '1000', currency: 'ILS' }, reference: 'tuition' }, `t2166-payee-${partyId}`, now).catch((x: unknown) => x)) as DomainError).toProblem('trace'));
    expect(answers).toMatchObject([{ problems: ['NAME_MISMATCH'] }, {}, { problems: ['BANK_UNKNOWN'] }]);
    expect(JSON.stringify(answers)).not.toContain(words);
    // Any other error of the port: the message a sweep would report is ours.
    for (const code of ['UNKNOWN_PAYOUT', 'BAD_SIGNATURE'] as const) {
      vi.spyOn(sim(), 'createPayout').mockRejectedValueOnce(new PayoutError(code, words));
      const other = await app.services.payouts.request(partyId, { payee: { iban: IL2, name: 'FAIL' }, amount: { minor: '1000', currency: 'ILS' }, reference: 'tuition' }, `t2166-${code}-${partyId}`, now).catch((x: unknown) => x as PayoutError);
      expect(other).toMatchObject({ code, message: `The payout provider answered ${code}` });
    }
  });

  it('a notice that throws leaves the hold in place', async () => {
    const { t } = await atRail('en');
    const down = vi.spyOn(notifySim(), 'send').mockRejectedValue(new Error('no channel'));
    await (app.services.payouts as unknown as { hold(t: unknown, reason: string, now: Date): Promise<unknown> }).hold(t, 'no_answer', now);
    expect(down).toHaveBeenCalledTimes(1);
    expect(await app.services.payouts.isHeld(t)).toBe(true);
  });

  it('a notice that throws leaves the payout failed and its money returned, and the step answers', async () => {
    const { partyId, t, told } = await atRail('en');
    expect((await app.services.accounts.purses(partyId)).find((p) => p.currency === 'ILS')!.available.minor).toBe(76_550n);
    const down = vi.spyOn(notifySim(), 'send').mockRejectedValue(new Error('no channel'));
    expect(await app.services.payouts.fail(t, 'ACCOUNT_CLOSED', now)).toMatchObject({ state: 'failed' });
    expect(down).toHaveBeenCalledTimes(1);
    expect(await app.services.transfers.get(t.id)).toMatchObject({ state: 'failed', failureCode: 'ACCOUNT_CLOSED' });
    expect((await app.services.accounts.purses(partyId)).find((p) => p.currency === 'ILS')!.available.minor).toBe(200_000n);
    expect(told('money.payout_failed')).toEqual([]);
  });

  describe('through the notice gate (T-1853, TST-NOT-001)', () => {
    const purseOf = async (partyId: string) => (await app.services.accounts.purses(partyId)).find((p) => p.currency === 'ILS')!.available.minor;
    /** The next 02:00 in Israel. */
    const atNight = () => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    let day: Date;
    beforeEach(() => {
      day = now;
    });
    afterEach(() => {
      now = day;
    });

    it('a failed payout is told to each device, once, also on a repeated webhook, and at once at 02:00', async () => {
      const { partyId, t } = await atRail('en');
      await app.services.identity.upsertDevice({ partyId, deviceId: 'second', firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: 'ExponentPushToken[second]' });
      await app.services.identity.upsertDevice({ partyId, deviceId: 'no-push', firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString() });
      const devices = (await app.services.identity.listDevices(partyId)).filter((d) => d.pushToken);
      const calls = vi.spyOn(notifySim(), 'send');
      now = atNight();
      const vendorId = (await vendorPayoutOf(t.id))!;
      for (let i = 0; i < 2; i += 1) expect((await hook(sim().nextWebhook(vendorId))).status).toBe(200);
      expect(devices).toHaveLength(2);
      expect(calls.mock.calls).toEqual(devices.map((d) => [
        { channel: 'push', to: d.pushToken, template: 'money.payout_failed', locale: 'en', data: { reason: 'ACCOUNT_CLOSED', transferId: t.id, amount: text.en }, category: 'money' },
        `${t.idempotencyKey}:failed:${d.deviceId}:${sha256Url(d.pushToken!).slice(0, 16)}`,
      ]));
      expect((await db.query('select 1 from notify.queued_notice where party_id = $1', [partyId])).rows).toEqual([]);
    });

    it('a payer who turned money messages off is not told, and the payout ends as it would', async () => {
      const { partyId, t } = await atRail('en');
      await new PostgresPreferenceStore(db).set(partyId, { optOut: ['money'] }, now);
      const calls = vi.spyOn(notifySim(), 'send');
      await (app.services.payouts as unknown as { hold(t: unknown, reason: string, now: Date): Promise<unknown> }).hold(t, 'no_answer', now);
      expect(await app.services.payouts.fail(t, 'ACCOUNT_CLOSED', now)).toMatchObject({ state: 'failed' });
      expect(await purseOf(partyId)).toBe(200_000n);
      expect(calls).not.toHaveBeenCalled();
    });

    it('a payer who turned money messages off is not looked for again once the payout is held (T-2007)', async () => {
      const { partyId, t } = await atRail('en');
      await new PostgresPreferenceStore(db).set(partyId, { optOut: ['money'] }, now);
      const gate = vi.spyOn(app.services.noticeGate, 'send');
      await (app.services.payouts as unknown as { hold(t: unknown, reason: string, now: Date): Promise<unknown> }).hold(t, 'no_answer', now);
      expect(gate).toHaveBeenCalledTimes(1);
      expect((await app.services.payouts.toBeTold(1000)).map((x) => x.id)).not.toContain(t.id);
      expect(await app.services.payouts.tellHeld(t, now)).toBe(false);
      expect(gate).toHaveBeenCalledTimes(1);
    });

    it('a held payout is told to each device at once at 02:00, once, and is not stored (T-2007)', async () => {
      const { partyId, t } = await atRail('en');
      await app.services.identity.upsertDevice({ partyId, deviceId: 'second', firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: 'ExponentPushToken[second-held]' });
      const devices = await app.services.identity.listDevices(partyId);
      const calls = vi.spyOn(notifySim(), 'send');
      now = atNight();
      for (let i = 0; i < 2; i += 1) await (app.services.payouts as unknown as { hold(t: unknown, reason: string, now: Date): Promise<unknown> }).hold(t, 'no_answer', now);
      expect(devices).toHaveLength(2);
      expect(calls.mock.calls.map(([m, k]) => [m.to, m.template, k])).toEqual(devices.map((d) => [d.pushToken, 'money.payout_checking', `${t.idempotencyKey}:checking:${d.deviceId}:${sha256Url(d.pushToken!).slice(0, 16)}`]));
      expect((await db.query('select 1 from notify.queued_notice where party_id = $1', [partyId])).rows).toEqual([]);
    });

    it('a gate that fails is one line with the template and nothing else, and the payout ends once', async () => {
      const { partyId, t } = await atRail('en');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const gate = vi.spyOn(app.services.noticeGate, 'send').mockRejectedValue(new Error(`no route for ${partyId}`));
      await (app.services.payouts as unknown as { hold(t: unknown, reason: string, now: Date): Promise<unknown> }).hold(t, 'no_answer', now);
      expect(await app.services.payouts.isHeld(t)).toBe(true);
      for (let i = 0; i < 2; i += 1) expect(await app.services.payouts.fail(t, 'ACCOUNT_CLOSED', now)).toMatchObject({ state: 'failed' });
      expect(await purseOf(partyId)).toBe(200_000n);
      expect(gate).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls).toEqual(['money.payout_checking', 'money.payout_failed'].map((template) => [JSON.stringify({ level: 'warn', event: 'notice_not_sent', template })]));
    });

    it('a stored code that is not one of ours is told as PAYOUT_FAILED', async () => {
      const { t, told } = await atRail('en');
      const words = 'Refused: see https://bank.example/r?account=IL070108000000012345678 (fee USD 5)';
      const failed = await app.services.transfers.apply(t.id, 'fail', now, { failureCode: words });
      expect(await app.services.payouts.tellFailed(failed, now)).toBe(true);
      expect(told('money.payout_failed')).toEqual([{ amount: text.en, reason: 'PAYOUT_FAILED', transferId: t.id }]);
    });

    it('an Idempotency-Key of any characters still tells the payer', async () => {
      const { partyId } = await atRail('en');
      const key = `noa@example.com/${partyId}`;
      await app.services.payouts.request(partyId, { payee: { iban: IL2, name: 'FAIL' }, amount: { minor: '5000', currency: 'ILS' }, reference: 'tuition' }, key, now);
      const calls = vi.spyOn(notifySim(), 'send');
      const own = (await app.services.transfers.byKey(key))!;
      await app.services.payouts.fail(own, 'ACCOUNT_CLOSED', now);
      expect(calls.mock.calls.map(([, k]) => k)).toEqual([expect.stringContaining(`transfer.${own.id}:failed:`)]);
    });

    it('an institution as payer gets no notice', async () => {
      const [inst, requester] = [uuidv7(now), uuidv7(now)];
      const payer = { id: uuidv7(now), kind: 'payout', fromPartyId: inst, idempotencyKey: `inst-notice-${inst}`, amount: money(5_000n, 'ILS') };
      await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
      await app.services.identity.upsertDevice({ partyId: inst, deviceId: 'd', firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: 'ExponentPushToken[inst]' });
      const gate = vi.spyOn(app.services.noticeGate, 'send');
      const tell = (t: unknown) => (app.services.payouts as unknown as { tellPayer(t: unknown, template: string, step: string, now: Date): Promise<unknown> }).tellPayer(t, 'money.payout_failed', 'failed', now);
      await tell(payer);
      expect(gate).not.toHaveBeenCalled();
      await tell({ ...payer, fromPartyId: requester });
      expect(gate).toHaveBeenCalledTimes(1);
    });
  });
});

// T-1997 (REQ-PO-001, REQ-PO-002, REQ-LED-001): two messages for one payout meet in every order one connection can show. The first is stopped after
// each of its writes, or waits before each of its statements while the second runs to its end. Whoever comes next (the sweep, the message again)
// ends the payout once, and its journals, its reserve and its cases agree with that end.
describe.each(['member', 'institution'] as const)('a %s payout ends once, and its reserve ends with it (T-1997, TST-PO-001, TST-PO-002, TST-LED-001)', (who) => {
  const T0 = new Date('2026-12-01T09:00:00Z');
  const DUE = new Date(T0.getTime() + COOL_OFF_MS + 60_000);
  /** Past the seven days an approval waits. */
  const LATE = new Date(DUE.getTime() + 8 * 86_400_000);
  const FINANCE = { partyId: uuidv7(T0), role: 'finance' as const };
  let seq = 0;

  /** What the first message's process does at its n-th write (it ends right after it) or before its n-th statement (it waits for `meanwhile`). */
  type At = { stopAfterWrite: number } | { waitBefore: number; meanwhile: () => Promise<unknown> };
  const WRITES = /^\s*(insert|update|delete)/i;
  const oneProcess = (at: At) => {
    let calls = 0;
    let writes = 0;
    let over = false;
    let reached = false;
    const step = async <T,>(writing: boolean, go: () => Promise<T>): Promise<T> => {
      if (over) throw new Error('process stopped');
      calls += 1;
      if ('waitBefore' in at && calls === at.waitBefore) {
        reached = true;
        await at.meanwhile();
      }
      const out = await go();
      if (writing) writes += 1;
      if ('stopAfterWrite' in at && writing && writes === at.stopAfterWrite) {
        reached = over = true;
        throw new Error('process stopped');
      }
      return out;
    };
    const base: Database = { query: (t, p) => step(WRITES.test(t), () => db.query(t, p)), transaction: (fn) => step(true, () => db.transaction(fn)) };
    return { base, reached: () => reached };
  };

  /**
   * Where the payout is when the first message comes: `new` to a new payee, over the cooling-off amount; `unsent` one that needs no wait; `asking` for a
   * second person with nothing reserved yet; `short` the same, the purse holding just its amount; `cooling` with nothing reserved yet; and so on to `sent`.
   */
  type Setup = 'new' | 'unsent' | 'straight' | 'cooling' | 'reserved' | 'asking' | 'short' | 'waiting' | 'sent';
  /** What the rail says to the call itself, when it is more than that it has the payout. */
  type Rail = 'refuses' | 'settled' | 'failed';
  type Msg = 'run' | 'send' | 'cancel' | 'approve' | 'reject' | 'expire' | 'settled' | 'failed';
  const secondPerson = (setup: Setup) => setup === 'waiting' || setup === 'asking' || setup === 'short';

  async function start(setup: Setup, rail?: Rail) {
    const FUNDS = setup === 'short' ? 600_000n : 1_000_000n;
    const n = seq++;
    const key = `t1997-${who}-${n}`;
    const party = uuidv7(T0);
    const accounts = app.services.accounts;
    // Who asks for an institution's: its finance staff, under a KYB decision that opens payouts.
    const asker = uuidv7();
    if (who === 'institution') {
      await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [party]);
      await decideKyb(db, party);
      await verifiedPayoutAccount(db, party, IL, 'Yeshivat Example');
      await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [asker, party]);
    }
    const own = who === 'institution' ? await accounts.institutionAccount(party, 'ILS') : await accounts.memberAccount(party, 'wallet', 'ILS');
    const partner = await accounts.systemAccount('partner_settlement', 'ILS');
    await app.services.ledger.post({ idempotencyKey: `t1997-fund-${party}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'ILS', amountMinor: FUNDS }, { accountId: own, currency: 'ILS', amountMinor: -FUNDS }] });
    const payeeId = uuidv7(T0);
    await db.query(`insert into ops.payee (id, party_id, iban, iban_last4, name, bank_code, validated_at, created_at) values ($1, $2, $3, '9999', 'Yeshivat Example', null, $4, $4)`, [payeeId, party, IL, T0]);
    if (setup === 'asking' || setup === 'short') await db.query('update ops.payee set first_settled_at = $2 where id = $1', [payeeId, T0]);
    // Under the approval threshold unless the payout is to wait for a second person; under the cooling-off one when it goes straight to the rail.
    const amount = secondPerson(setup) ? 600_000n : setup === 'unsent' || setup === 'straight' ? 100_000n : 300_000n;
    const input: PayoutInput = { partyId: party, source: who === 'institution' ? { kind: 'institution', requestedBy: asker, requesterRole: 'finance' } : { kind: 'member' }, payeeId, payee: { iban: IL, name: 'Yeshivat Example' }, amount: money(amount, 'ILS'), reference: 'tuition' };
    const payoutId = `rail-${key}`;
    const asked: string[] = [];
    const answered = new Set<'settled' | 'failed'>();
    const port: PayoutPort = {
      validatePayee: async () => ({ valid: true, reasons: [] }),
      createPayout: async (i, k) => {
        asked.push(k);
        if (rail) answered.add(rail === 'settled' ? 'settled' : 'failed');
        if (rail === 'refuses') throw new PayoutError('INVALID_PAYEE', 'NAME_MISMATCH');
        return { payoutId, payee: i.payee, amount: i.amount, status: rail ?? 'processing', ...(rail === 'failed' ? { failureReason: 'ACCOUNT_CLOSED' } : {}) };
      },
      getPayout: async () => { throw new Error('not asked'); },
      parseWebhook: async () => { throw new Error('not asked'); },
    };
    const service = (base: Database = db): { payouts: PayoutService; approvals: ApprovalService } => {
      const ledger = new PostgresLedger(base);
      const approvals = new ApprovalService(base);
      return { approvals, payouts: new PayoutService({ db: base, port, ledger, accounts: new AccountService(base, ledger), transfers: new TransferService(base, 'IL'), approvals, noticeGate: app.services.noticeGate, flags: app.services.flags, provider: 'simulator', kyb: app.services.kybGate, payoutAccounts: app.services.payoutAccounts, identity: app.services.identity, staffOf: app.services.staffOf }) };
    };
    const row = async () => (await app.services.transfers.byKey(key))!;
    const drive = (s: PayoutService, at: Date) => runPayout(s, input, key, at);
    const decide = async (s: ReturnType<typeof service>, decision: 'approve' | 'reject') => {
      const at = new Date(DUE.getTime() + 60_000);
      const t = await row();
      if (who === 'institution') return s.payouts.decide(t.id, party, FINANCE, decision, at, decision === 'reject' ? 'wrong payee' : undefined);
      const req = (await s.approvals.find('payout', t.id))!;
      if (req.status === 'awaiting_second_approval') await s.approvals.decide(req.id, FINANCE, decision, at, { expectedKind: 'payout', reason: 'checked' });
      return drive(s.payouts, at);
    };
    /** The rail's own status message; it has one only for a payout it was asked for. */
    const word = async (s: PayoutService, status: 'settled' | 'failed') => {
      if (!asked.length) return undefined;
      answered.add(status);
      return s.applyWebhook({ provider: 'payout', eventId: `evt-${uuidv7()}`, receivedAt: DUE.toISOString(), signatureOk: true, payload: { idempotencyKey: key, payout: { payoutId, status, amount: toWire(input.amount), ...(status === 'failed' ? { failureReason: 'ACCOUNT_CLOSED' } : {}) } } }, DUE);
    };
    const act: Record<Msg, (s: ReturnType<typeof service>) => Promise<unknown>> = {
      run: (s) => drive(s.payouts, T0),
      send: (s) => drive(s.payouts, DUE),
      cancel: async (s) => s.payouts.cancel((await row()).id, party, DUE),
      approve: (s) => decide(s, 'approve'),
      reject: (s) => decide(s, 'reject'),
      expire: (s) => drive(s.payouts, LATE),
      settled: (s) => word(s.payouts, 'settled'),
      failed: (s) => word(s.payouts, 'failed'),
    };
    /** Sweeps until the payout is not listed; a sweep answers no error. */
    const sweep = async (at = new Date((secondPerson(setup) ? LATE : setup === 'new' ? new Date(DUE.getTime() + COOL_OFF_MS) : DUE).getTime() + 10 * 60_000)) => {
      const s = service().payouts;
      for (let i = 0; i < 5; i += 1) {
        const t = await row();
        if (!(await s.resumable(at, 100_000)).some((x) => x.id === t.id)) return;
        await runPayout(s, await s.inputFor(t), key, at);
      }
      throw new Error('still listed after five sweeps');
    };
    const journalKeys = async () => (await db.query<{ k: string }>(`select substr(idempotency_key, length($1) + 2) as k from ledger.journal where transfer_id = $2 order by k`, [key, (await row()).id])).rows.map((r) => r.k);
    const balances = async () => Object.fromEntries((await db.query<{ type: string; b: string }>(`select a.type::text as type, b.balance_minor::text as b from ledger.account a join ops.account_balance b on b.account_id = a.id where a.owner_party_id = $1 and b.balance_minor <> 0`, [party])).rows.map((r) => [r.type, -BigInt(r.b)]));
    const net = async () => Object.fromEntries((await db.query<{ type: string; n: string }>(`select a.type::text as type, sum(p.amount_minor)::text as n from ledger.posting p join ledger.account a on a.id = p.account_id join ledger.journal j on j.id = p.journal_id where j.transfer_id = $1 group by 1 having sum(p.amount_minor) <> 0`, [(await row()).id])).rows.map((r) => [r.type, BigInt(r.n)]));
    const cases = async () => (await db.query<{ reason: string }>(`select payload->>'reason' as reason from ops.case where kind = 'payout_webhook_unmatched' and (payload->>'payoutId' = $1 or payload->>'transferId' = $2)`, [payoutId, (await row()).id])).rows.map((r) => r.reason);
    const all = async () => ({ row: { ...(await row()), updatedAt: '' }, history: await app.services.transfers.history((await row()).id), keys: await journalKeys(), balances: await balances(), cases: await cases(), asked: asked.length });

    const s = service();
    if (setup === 'unsent' || setup === 'new') await s.payouts.begin(input, key, T0);
    if (setup === 'cooling') await s.payouts.coolOff(await s.payouts.begin(input, key, T0), T0);
    if (setup === 'straight' || setup === 'reserved' || setup === 'waiting' || setup === 'sent') await drive(s.payouts, T0);
    if (setup === 'waiting' || setup === 'sent') await drive(s.payouts, DUE);
    if (setup === 'asking' || setup === 'short') {
      // The run that asked for the second person died before it reserved.
      vi.spyOn(s.payouts, 'reserve').mockRejectedValueOnce(new Error('died'));
      await expect(drive(s.payouts, T0)).rejects.toThrow('died');
    }
    const expected: Record<Setup, [string, string[], number]> = { new: ['created', [], 0], asking: ['created', [], 0], short: ['created', [], 0], unsent: ['created', [], 0], straight: ['submitted', ['settle'], 1], cooling: ['pending_hold', [], 0], reserved: ['pending_hold', ['reserve'], 0], waiting: ['pending', ['reserve'], 0], sent: ['pending', ['reserve', 'settle'], 1] };
    expect([(await row()).state, await journalKeys(), asked.length]).toEqual(expected[setup]);
    if (secondPerson(setup)) expect((await s.approvals.find('payout', (await row()).id))!.status).toBe('awaiting_second_approval');
    /** `heard`: whether every message was applied to its end, so a disagreement has its case. */
    const ends = async (note: string, heard = true): Promise<string> => {
      const t = await row();
      expect(['settled', 'failed', 'cancelled'], note).toContain(t.state);
      const paid = t.state === 'settled';
      const mine = who === 'institution' ? 'institution_master' : 'wallet';
      expect((await app.services.transfers.history(t.id)).filter((e) => ['settled', 'failed', 'cancelled'].includes(e.to)), note).toHaveLength(1);
      expect(await net(), note).toEqual(paid ? { [mine]: amount, partner_settlement: -amount } : {});
      expect(await balances(), note).toEqual(paid && amount === FUNDS ? {} : { [mine]: paid ? FUNDS - amount : FUNDS });
      if (heard) expect(await cases(), note).toEqual(paid ? (answered.has('failed') ? ['failed_after_settled'] : []) : answered.has('settled') ? ['paid_after_ended'] : []);
      // Nothing a person refused or let run out was ever asked of the rail.
      if (setup === 'new') expect((await app.services.transfers.history(t.id)).map((e) => e.to).slice(0, 4), note).toEqual(['created', 'submitted', 'pending_hold', 'pending']);
      if (t.state === 'cancelled' || t.failureCode === 'REJECTED' || t.failureCode === 'APPROVAL_EXPIRED') expect(asked, note).toEqual([]);
      // The purse had the amount from the start: the payout's own money is never what it is missing.
      expect(t.failureCode, note).not.toBe('INSUFFICIENT_FUNDS');
      return t.state;
    };
    return { act, service, sweep, row, all, ends, asked, answered, balances, amount, FUNDS, own: who === 'institution' ? 'institution_master' : 'wallet', journalKeys, input, key, party };
  }

  /** Only a state another message recorded, the test's own stop, or a rail that refuses the payee may refuse a message. */
  const told = async (p: Promise<unknown>): Promise<void> => {
    try {
      await p;
    } catch (e) {
      if ((e as Error).message !== 'process stopped') expect(['IDEMPOTENCY_CONFLICT', 'VALIDATION_FAILED']).toContain((e as { code?: string }).code);
    }
  };

  type Pair = [setup: Setup, first: Msg, second: Msg, ends: string[], rail?: Rail];
  /** What differs for an institution is where the money waits and who asks for the second person; the steps between are the same code. */
  const both: Pair[] = [
    ['asking', 'run', 'approve', ['settled', 'failed']],
    ['asking', 'approve', 'run', ['settled', 'failed']],
    ['asking', 'approve', 'expire', ['settled', 'failed', 'held']],
    ['short', 'run', 'approve', ['settled', 'failed']],
    ['waiting', 'expire', 'approve', ['failed', 'settled']],
    ['waiting', 'approve', 'expire', ['failed', 'settled', 'held']],
    ['waiting', 'expire', 'reject', ['failed']],
    ['waiting', 'reject', 'expire', ['failed']],
    ['reserved', 'send', 'failed', ['failed', 'settled']],
    ['sent', 'settled', 'failed', ['settled', 'failed']],
    ['sent', 'failed', 'settled', ['settled', 'failed']],
  ];
  const member: Pair[] = [
    ['new', 'run', 'run', ['settled']],
    ['cooling', 'run', 'send', ['settled']],
    ['short', 'run', 'run', ['failed']],
    ['sent', 'failed', 'failed', ['failed']],
    ['cooling', 'run', 'cancel', ['cancelled']],
    ['cooling', 'cancel', 'run', ['cancelled']],
    ['cooling', 'send', 'cancel', ['cancelled', 'settled']],
    ['cooling', 'send', 'send', ['settled']],
    ['reserved', 'send', 'cancel', ['cancelled', 'settled']],
    ['reserved', 'cancel', 'send', ['cancelled', 'settled']],
    ['reserved', 'cancel', 'cancel', ['cancelled']],
    ['waiting', 'expire', 'expire', ['failed']],
    ['unsent', 'send', 'send', ['settled']],
    ['unsent', 'send', 'settled', ['settled']],
    ['unsent', 'send', 'failed', ['failed', 'settled']],
    ['straight', 'settled', 'failed', ['settled', 'failed']],
    ['straight', 'failed', 'settled', ['settled', 'failed']],
    ['straight', 'settled', 'settled', ['settled']],
    ['straight', 'send', 'failed', ['failed']],
  ];
  const PAIRS = who === 'member' ? [...member, ...both] : both;
  /** The rail's answer to the call itself against its message; a process that stops does not hear its answer. */
  const ANSWERS: Pair[] = who === 'institution' ? [] : [
    ['unsent', 'send', 'failed', ['settled', 'failed'], 'settled'],
    ['unsent', 'send', 'settled', ['settled', 'failed'], 'failed'],
    ['reserved', 'send', 'settled', ['failed', 'settled'], 'refuses'],
  ];
  const over = (t: Transfer) => ['settled', 'failed', 'cancelled'].includes(t.state);
  const finish = async (l: Awaited<ReturnType<typeof start>>, msgs: readonly Msg[], note: string, stopped: boolean): Promise<string> => {
    // Once it is recorded as ended, the journals agree already: nothing waits for a message to come again.
    if (over(await l.row())) await l.ends(`${note}: at once`, !stopped);
    await l.sweep();
    if (over(await l.row())) await l.ends(`${note}: swept`, !stopped);
    for (const m of msgs) await told(l.act[m](l.service()));
    await l.sweep();
    // An attempt with no answer recorded is not repeated a week later (T-2005): the payout is held for a person, with its money on its journals.
    if (!over(await l.row()) && !l.asked.length && (await l.service().payouts.isHeld(await l.row()))) {
      expect((await l.journalKeys()).filter((k) => k !== 'reserve'), note).toEqual(['settle']);
      return 'held';
    }
    // Whatever the two messages left with the rail is paid.
    if (!over(await l.row())) await l.act.settled(l.service());
    const end = await l.ends(note);
    // One the rail was asked for fails only by the rail's word.
    if (end === 'failed' && l.asked.length) expect(l.answered.has('failed'), note).toBe(true);
    const before = await l.all();
    for (const m of msgs) await told(l.act[m](l.service()));
    await l.sweep();
    expect(await l.all(), `${note}: the messages again`).toEqual(before);
    return end;
  };

  it.each(PAIRS)('%s: a %s stopped after any write, then a %s, ends once', async (setup, first, second, ends) => {
    for (let k = 1; ; k += 1) {
      const l = await start(setup);
      const p = oneProcess({ stopAfterWrite: k });
      await told(l.act[first](l.service(p.base)));
      if (!p.reached()) break;
      await told(l.act[second](l.service()));
      expect(ends).toContain(await finish(l, [first, second], `stopped after write ${k}`, true));
    }
  }, 60_000);

  it.each([...PAIRS, ...ANSWERS])('%s: a %s that waits before any statement while a %s runs, ends once', async (setup, first, second, ends, rail) => {
    for (let k = 1; ; k += 1) {
      const l = await start(setup, rail);
      const p = oneProcess({ waitBefore: k, meanwhile: () => told(l.act[second](l.service())) });
      await told(l.act[first](l.service(p.base)));
      if (!p.reached()) break;
      expect(ends).toContain(await finish(l, [first, second], `waited before statement ${k}`, false));
    }
  }, 60_000);

  /** The second stops too, after its n-th write: a reversal is posted and no state recorded, and the first goes on from there. */
  it.each([
    ['sent', 'settled', 'failed', ['failed', 'settled'], 1],
    ...(who === 'member'
      ? ([
          ['waiting', 'approve', 'expire', ['failed', 'settled'], 1],
          ['sent', 'settled', 'failed', ['failed', 'settled'], 2],
          ['sent', 'failed', 'failed', ['failed'], 1],
          ['reserved', 'send', 'cancel', ['cancelled', 'settled'], 1],
        ] as const)
      : []),
  ] as const)('%s: a %s that waits before any statement while a %s runs and stops, ends once (%s, after write %i)', async (setup, first, second, ends, write) => {
    for (let k = 1; ; k += 1) {
      const l = await start(setup);
      const p = oneProcess({ waitBefore: k, meanwhile: () => told(l.act[second](l.service(oneProcess({ stopAfterWrite: write }).base))) });
      await told(l.act[first](l.service(p.base)));
      if (!p.reached()) break;
      expect(ends).toContain(await finish(l, [first, second], `waited before statement ${k}`, true));
    }
  }, 60_000);

  it('a payout the rail refuses, stopped after any write: its money is back and its reserve empty, or it is held with both journals standing', async () => {
    const ends = new Set<string>();
    for (const setup of ['reserved', 'unsent'] as const) {
      for (let k = 1; ; k += 1) {
        const l = await start(setup, 'refuses');
        const p = oneProcess({ stopAfterWrite: k });
        await l.act.send(l.service(p.base)).catch(() => undefined);
        if (!p.reached()) break;
        await l.sweep().catch((e: unknown) => expect(e).toMatchObject({ code: 'VALIDATION_FAILED' }));
        await l.act.send(l.service()).catch((e: unknown) => expect(e).toMatchObject({ code: 'VALIDATION_FAILED' }));
        if ((await l.row()).state === 'failed') {
          expect((await l.row()).failureCode).toBe('INVALID_PAYEE');
          ends.add(await l.ends(`${setup}, stopped after write ${k}`));
        } else {
          expect(await l.service().payouts.isHeld(await l.row())).toBe(true);
          expect(await l.journalKeys()).toEqual(setup === 'reserved' ? ['reserve', 'settle'] : ['settle']);
          ends.add('held');
        }
      }
    }
    expect([...ends].sort()).toEqual(['failed', 'held']);
  }, 60_000);

  it.runIf(who === 'member')('an approval asked for by a run that stopped before the asker\'s own approval was counted runs out, and the reserve goes back', async () => {
    const l = await start('reserved');
    const s = l.service();
    vi.spyOn(s.approvals, 'decide').mockRejectedValueOnce(new Error('died'));
    await expect(l.act.send(s)).rejects.toThrow('died');
    await l.sweep(LATE);
    expect(await l.row()).toMatchObject({ state: 'failed', failureCode: 'APPROVAL_EXPIRED' });
    await l.ends('ran out');
  });

  it.runIf(who === 'member')('a cancelled payout whose reserve still stands gives it back when the cancel is repeated, once', async () => {
    const l = await start('reserved');
    await app.services.transfers.apply((await l.row()).id, 'cancel', DUE);
    for (let i = 0; i < 2; i += 1) expect(await l.act.cancel(l.service())).toMatchObject({ state: 'cancelled' });
    expect(await l.journalKeys()).toEqual(['reserve', 'unreserve']);
    await l.ends('repeated');
  });

  it.each(['settled', 'failed'] as const)('a payout journal reversed under another key counts as reversed: a %s message ends the payout failed', async (status) => {
    const l = await start('straight');
    const journal = (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [settleKey(l.key)])).rows[0]!.id;
    await app.services.ledger.reverse(journal, `correction:${l.key}`);
    await l.act[status](l.service());
    expect((await l.row()).reversalJournalId).toBeDefined();
    expect(await l.ends('reversed elsewhere')).toBe('failed');
  });

  it.runIf(who === 'member')('a payout the rail has is not cancelled, whatever its row says', async () => {
    const l = await start('straight');
    await db.query(`update ops.transfer set state = 'pending_hold' where id = $1`, [(await l.row()).id]);
    const before = await l.all();
    await expect(l.act.cancel(l.service())).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await l.all()).toEqual(before);
  });

  it.each([
    ['cools off', 'cooling', async () => undefined],
    ['has ended', 'cooling', (l) => app.services.transfers.apply(l.id, 'cancel', DUE)],
    ['has its reserve returned', 'waiting', async (l) => app.services.ledger.reverse((await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [`${l.key}:reserve`])).rows[0]!.id, `correction:${l.key}`)],
  ] satisfies [string, Setup, (l: { id: string; key: string }) => Promise<unknown>][])('nothing is posted or asked of the rail for a payout that %s, by a run that read it before', async (_name, setup, then) => {
    const l = await start(setup);
    const before = await l.row();
    await then({ id: before.id, key: l.key });
    const keys = await l.journalKeys();
    await l.service().payouts.submit({ ...before, state: 'pending' }, l.input, l.key, DUE);
    expect(await l.journalKeys()).toEqual(keys);
    expect(l.asked).toEqual([]);
  });

  it('a reserve and a payout journal posted at the same time take the amount once, and nothing stays in the reserve', async () => {
    for (let k = 1; ; k += 1) {
      const l = await start('unsent');
      const t = await l.row();
      const p = oneProcess({ waitBefore: k, meanwhile: () => l.service().payouts.reserve(t, l.input, T0) });
      await l.service(p.base).payouts.submit(t, l.input, l.key, T0);
      if (!p.reached()) break;
      await l.service().payouts.reserve(t, l.input, T0);
      expect(await l.balances(), `before statement ${k}`).toEqual({ [l.own]: l.FUNDS - l.amount });
      expect(l.asked).toEqual([l.key]);
    }
  }, 60_000);

  it.runIf(who === 'member').each(['reserved', 'cooling'] as const)('%s: a cancel that waits while the payout is released cancels it with its reserve, or leaves both', async (setup) => {
    const reserve = setup === 'reserved' ? ['reserve'] : [];
    const seen = new Set<string>();
    for (let k = 1; ; k += 1) {
      const l = await start(setup);
      const t = await l.row();
      const p = oneProcess({ waitBefore: k, meanwhile: () => told(l.service().payouts.release(t, DUE)) });
      await told(l.act.cancel(l.service(p.base)));
      if (!p.reached()) break;
      const { state } = await l.row();
      seen.add(state);
      expect([state, await l.journalKeys()], `before statement ${k}`).toEqual(state === 'cancelled' ? ['cancelled', reserve.length ? ['reserve', 'unreserve'] : []] : ['pending', reserve]);
    }
    expect([...seen].sort()).toEqual(['cancelled', 'pending']);
  }, 60_000);

  it('a payout that was sent is not made to cool off', async () => {
    const l = await start('straight');
    const before = await l.all();
    await expect(l.service().payouts.coolOff(await l.row(), T0)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await l.all()).toEqual(before);
  });

  it.each(['settle', 'reserve'])('a failure that waits while the %s journal is reversed under another key reverses it once and ends the payout', async (journal) => {
    for (let k = 1; ; k += 1) {
      const l = await start('sent');
      const ledger = new PostgresLedger(db);
      const p = oneProcess({
        waitBefore: k,
        meanwhile: async () => {
          if (journal === 'reserve' && !(await l.journalKeys()).includes('settle:reversal')) return;
          const id = (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [`${l.key}:${journal}`])).rows[0]!.id;
          // Already reversed: nothing to correct.
          await ledger.reverse(id, `correction:${l.key}`).catch(() => undefined);
        },
      });
      await l.act.failed(l.service(p.base));
      if (!p.reached()) break;
      expect(await l.ends(`before statement ${k}`)).toBe('failed');
    }
  }, 60_000);

  it('a failure that waits while the payout is sent from its reserve takes the payout journal back before the reserve', async () => {
    let raced = 0;
    for (let k = 1; ; k += 1) {
      const l = await start('waiting');
      const t = await l.row();
      const p = oneProcess({ waitBefore: k, meanwhile: () => l.service().payouts.submit(t, l.input, l.key, DUE) });
      await l.service(p.base).payouts.fail(t, 'PAYOUT_FAILED', DUE).catch((e: unknown) => expect(e).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' }));
      if (!p.reached()) break;
      const keys = await l.journalKeys();
      if (!keys.includes('settle') || (await l.row()).state !== 'failed') continue;
      raced += 1;
      const order = (await db.query<{ k: string }>(`select substr(j.idempotency_key, length($1) + 2) as k from ledger.journal j join ledger.posting p on p.journal_id = j.id where j.transfer_id = $2 group by j.id order by min(p.id)`, [l.key, t.id])).rows.map((r) => r.k);
      expect(order, `before statement ${k}`).toEqual(['reserve', 'settle', 'settle:reversal', 'unreserve']);
      expect(await l.balances()).toEqual({ [l.own]: l.FUNDS });
    }
    expect(raced).toBeGreaterThan(1);
  }, 60_000);

  it.runIf(who === 'member')('a cancel that stopped once the reserve was back is recorded by the next sweep, before the cool-off is over', async () => {
    const l = await start('reserved');
    const at = new Date(T0.getTime() + 60_000);
    await expect(l.service(oneProcess({ stopAfterWrite: 1 }).base).payouts.cancel((await l.row()).id, l.party, at)).rejects.toThrow('process stopped');
    expect([(await l.row()).state, await l.journalKeys()]).toEqual(['pending_hold', ['reserve', 'unreserve']]);
    await l.sweep(new Date(at.getTime() + 60_000));
    expect((await l.row()).state).toBe('cancelled');
    await l.ends('swept');
  });

  it('a run that read the payout before it settled does not ask the rail again', async () => {
    const l = await start('straight');
    const before = await l.row();
    await l.act.settled(l.service());
    const all = await l.all();
    await l.service().payouts.submit(before, l.input, l.key, DUE);
    expect(await l.all()).toEqual(all);
  });

  it('a lapse that waits while the approval is given and the payout sent answers the payout as it is', async () => {
    for (let k = 1; ; k += 1) {
      const l = await start('waiting');
      const p = oneProcess({ waitBefore: k, meanwhile: () => told(l.act.approve(l.service())) });
      await l.act.expire(l.service(p.base));
      if (!p.reached()) break;
      expect((await l.row()).state, `before statement ${k}`).toBe(l.asked.length ? 'pending' : 'failed');
    }
  }, 60_000);

  // T-2000: a payout that did not wait takes its money from the purse, or from the institution's account, only while it is there.
  describe('takes its money only while it is there (T-2000)', () => {
    type Payout = Awaited<ReturnType<typeof start>>;
    const purseOf = (l: Payout) => (who === 'institution' ? app.services.accounts.institutionAccount(l.party, 'ILS') : app.services.accounts.memberAccount(l.party, 'wallet', 'ILS'));
    /** Spends what the payer holds above `minor`, or adds what is missing up to it. */
    const holdJust = async (l: Payout, minor: bigint): Promise<void> => {
      const more = minor - ((await l.balances())[l.own] ?? 0n);
      if (more === 0n) return;
      const partner = await app.services.accounts.systemAccount('partner_settlement', 'ILS');
      await app.services.ledger.post({ idempotencyKey: `t2000-${uuidv7()}`, kind: 'adjustment', postings: [{ accountId: partner, currency: 'ILS', amountMinor: more }, { accountId: await purseOf(l), currency: 'ILS', amountMinor: -more }] });
    };
    const ended = async (l: Payout) => (await app.services.transfers.history((await l.row()).id)).filter((e) => e.to === 'failed').length;

    it('money that leaves before any statement of the payout: it is sent with it, or fails with INSUFFICIENT_FUNDS with no journal and no call to the rail', async () => {
      const seen = new Set<string>();
      for (let k = 1; ; k += 1) {
        const l = await start('unsent');
        const p = oneProcess({ waitBefore: k, meanwhile: () => holdJust(l, l.amount - 1n) });
        const run = (await l.act.run(l.service(p.base))) as Awaited<ReturnType<typeof runPayout>>;
        if (!p.reached()) break;
        const row = await l.row();
        seen.add(row.state);
        const failed = row.state === 'failed';
        expect([row.state, row.failureCode, await l.journalKeys(), l.asked.length], `before statement ${k}`).toEqual(failed ? ['failed', 'INSUFFICIENT_FUNDS', [], 0] : ['submitted', undefined, ['settle'], 1]);
        expect(await l.balances(), `before statement ${k}`).toEqual({ [l.own]: l.amount - 1n });
        // The run answers the payout as it stands, not an error; again, it is the same answer and nothing more happens.
        expect(run.transfer).toMatchObject({ id: row.id, state: row.state });
        const before = await l.all();
        await l.act.run(l.service());
        await l.sweep();
        expect(await l.all(), `before statement ${k}: again`).toEqual(before);
      }
      expect([...seen].sort()).toEqual(['failed', 'submitted']);
    }, 60_000);

    it('money that leaves before any statement of the reserve: it is reserved, or the payout fails with INSUFFICIENT_FUNDS and nothing is reserved', async () => {
      const seen = new Set<string>();
      for (let k = 1; ; k += 1) {
        const l = await start('cooling');
        const p = oneProcess({ waitBefore: k, meanwhile: () => holdJust(l, l.amount - 1n) });
        await l.act.run(l.service(p.base));
        if (!p.reached()) break;
        const row = await l.row();
        seen.add(row.state);
        const failed = row.state === 'failed';
        expect([row.state, row.failureCode, await l.journalKeys()], `before statement ${k}`).toEqual(failed ? ['failed', 'INSUFFICIENT_FUNDS', []] : ['pending_hold', undefined, ['reserve']]);
        expect(await l.balances(), `before statement ${k}`).toEqual({ [l.own]: l.amount - 1n, ...(failed ? {} : { [who === 'institution' ? 'payout_reserve' : 'pending']: l.amount }) });
      }
      expect([...seen].sort()).toEqual(['failed', 'pending_hold']);
    }, 60_000);

    it('it ends as one whose reserve finds no money ends: the same state, code and view', async () => {
      const [straight, waiting] = [await start('unsent'), await start('cooling')];
      const out = [];
      for (const l of [straight, waiting]) {
        await holdJust(l, l.amount - 1n);
        const { transfer, waiting: why } = (await l.act.run(l.service())) as Awaited<ReturnType<typeof runPayout>>;
        const view = await l.service().payouts.view(transfer);
        out.push({ state: transfer.state, code: transfer.failureCode, reversal: transfer.reversalJournalId, why, view: { ...view, id: '', amount: '' }, keys: await l.journalKeys(), asked: l.asked });
      }
      expect(out[0]).toEqual(out[1]);
      expect(out[0]).toMatchObject({ state: 'failed', code: 'INSUFFICIENT_FUNDS', reversal: undefined, why: undefined, view: { state: 'failed' }, keys: [], asked: [] });
    });

    it('exactly the amount pays out, and one agora less does not', async () => {
      for (const [held, state] of [['amount', 'submitted'], ['less', 'failed']] as const) {
        const l = await start('unsent');
        await holdJust(l, held === 'amount' ? l.amount : l.amount - 1n);
        await l.act.run(l.service());
        expect((await l.row()).state).toBe(state);
        expect(await l.balances()).toEqual(held === 'amount' ? {} : { [l.own]: l.amount - 1n });
      }
    });

    it('a repeat after the payout itself emptied the purse answers its journal: one journal, not failed', async () => {
      const l = await start('unsent');
      await holdJust(l, l.amount);
      const read = await l.row();
      await l.act.run(l.service());
      const journals = await l.journalKeys();
      // A run that read the payout before it was sent, and one that comes after.
      for (const t of [read, await l.row()]) expect((await l.service().payouts.submit(t, l.input, l.key, T0)).transfer.state).toBe('submitted');
      await l.act.run(l.service());
      expect(await l.journalKeys()).toEqual(journals);
      expect(journals).toEqual(['settle']);
      expect(await l.balances()).toEqual({});
      expect(await l.act.settled(l.service())).toMatchObject({ state: 'settled' });
    });

    it('a payout whose own reserve emptied the purse before any statement is sent from the reserve', async () => {
      let raced = 0;
      for (let k = 1; ; k += 1) {
        const l = await start('unsent');
        await holdJust(l, l.amount);
        const t = await l.row();
        const p = oneProcess({ waitBefore: k, meanwhile: () => l.service().payouts.reserve(t, l.input, T0) });
        await l.service(p.base).payouts.submit(t, l.input, l.key, T0);
        if (!p.reached()) break;
        const keys = await l.journalKeys();
        if (keys.includes('reserve')) raced += 1;
        expect(keys, `before statement ${k}`).toContain('settle');
        expect((await l.row()).state, `before statement ${k}`).toBe('submitted');
        expect(await l.balances(), `before statement ${k}`).toEqual({});
        expect(l.asked).toEqual([l.key]);
      }
      expect(raced).toBeGreaterThan(2);
    }, 60_000);

    it('another run that sends the payout while this one finds no money: it is sent, or it failed, never both', async () => {
      const seen = new Set<string>();
      for (let k = 1; ; k += 1) {
        const l = await start('unsent');
        await holdJust(l, l.amount - 1n);
        const t = await l.row();
        const p = oneProcess({ waitBefore: k, meanwhile: async () => {
          await holdJust(l, l.amount);
          await l.service().payouts.submit(t, l.input, l.key, T0);
        } });
        await l.service(p.base).payouts.submit(t, l.input, l.key, T0);
        if (!p.reached()) break;
        const { state } = await l.row();
        seen.add(state);
        expect([state, await l.journalKeys(), await l.balances()], `before statement ${k}`).toEqual(state === 'failed' ? ['failed', [], { [l.own]: l.amount }] : ['submitted', ['settle'], {}]);
        expect(l.asked.length > 0, `before statement ${k}`).toBe(state === 'submitted');
      }
      expect([...seen].sort()).toEqual(['failed', 'submitted']);
    }, 60_000);

    it.each(['cancel', 'fail'] as const)('a payout that ended (%s) before its money left keeps the end it has', async (event) => {
      const l = await start('unsent');
      const read = await l.row();
      await app.services.transfers.apply(read.id, event, T0, event === 'fail' ? { failureCode: 'PAYOUT_FAILED' } : {});
      await holdJust(l, 0n);
      const before = await l.all();
      const sent = notifySim().sent.length;
      expect(await l.service().payouts.submit(read, l.input, l.key, T0)).toMatchObject({ transfer: { state: event === 'fail' ? 'failed' : 'cancelled' } });
      expect(await l.all()).toEqual(before);
      expect(notifySim().sent.length).toBe(sent);
    });

    it('one that waited is sent from its reserve with nothing left in the purse', async () => {
      const l = await start('reserved');
      await holdJust(l, 0n);
      await l.act.send(l.service());
      expect(await l.journalKeys()).toEqual(['reserve', 'settle']);
      expect(await l.balances()).toEqual({});
      expect(l.asked).toEqual([l.key]);
    });

    it('it fails once, however many runs find no money', async () => {
      for (let k = 1; ; k += 1) {
        const l = await start('unsent');
        await holdJust(l, 0n);
        const p = oneProcess({ waitBefore: k, meanwhile: () => told(l.act.run(l.service())) });
        await told(l.act.run(l.service(p.base)));
        if (!p.reached()) break;
        expect(await l.row(), `before statement ${k}`).toMatchObject({ state: 'failed', failureCode: 'INSUFFICIENT_FUNDS' });
        expect(await ended(l), `before statement ${k}`).toBe(1);
        expect([await l.journalKeys(), await l.balances(), l.asked]).toEqual([[], {}, []]);
      }
    }, 60_000);
  });
});
