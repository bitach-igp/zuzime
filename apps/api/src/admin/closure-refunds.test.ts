// TST-WAL-005, TST-ADM-002, TST-ADM-005 (T-2133, REQ-WAL-005, REQ-ADM-002, REQ-ADM-005): two finance members settle a closure refund that was paid
// by hand, or was not, on PGlite with the real migrations. Money is asserted on the ledger and the purses, as `bigint`.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, money, Secret, uuidv7 } from '@zuz/domain';
import { FundingError, fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { linkRef } from '../ops/external-ref.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { approvalsAsGiven } from '../test-approvals.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { settleKey } from '../transfers/journal-keys.ts';
import { refundKey } from '../wallet/closure.ts';
import { runLoad } from '../wallet/loads.ts';
import { followRefunds } from '../wallet/refund-follow.ts';
import { ClosureRefunds, type FinanceActor, type HandSettlement } from './closure-refunds.ts';

const NOW = new Date('2026-11-02T09:00:00Z');
const DAY = '2026-11-02';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
let phones = 0;
let keys = 0;

const finA: FinanceActor = { partyId: uuidv7(), role: 'finance', subject: 'finance-a' };
const finB: FinanceActor = { partyId: uuidv7(), role: 'finance', subject: 'finance-b' };
const finC: FinanceActor = { partyId: uuidv7(), role: 'finance', subject: 'finance-c' };

const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  app = approvalsAsGiven(createApp({ db, registry: host.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true }), pii, identity: new PostgresIdentityRepository(db, pii) }));
  await app.services.rates.publishFromPort('USD/ILS', 3_700_000n, NOW);
}, 60_000);
afterAll(async () => db.close());
afterEach(() => void vi.restoreAllMocks());

const funding = () => host.simulators.funding;
const service = (market: 'US' | 'IL' = 'US') => new ClosureRefunds({ db, approvals: app.services.approvals, audit: app.services.audit, closure: app.services.closure, transfers: app.services.transfers, market });
const close = (party: string) => app.services.closure.close(party, NOW);

async function register(): Promise<string> {
  const s = app.services;
  const started = await s.otp.start({ phone: `+1212555${String(8000 + ++phones)}`, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const session = { otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Dana' };
  const first = await s.passkeys.register(session);
  const done = await s.passkeys.register({ ...session, response: await device.register(first.options!) });
  return (await s.tokens.verifyAccess(done.tokens!.accessToken)).partyId;
}

const load = (party: string, minor: bigint, pm = 'pm_ok', purse?: 'ILS') => runLoad(app.services.loads, { payerPartyId: party, memberPartyId: party, method: 'card', amount: money(minor, 'USD'), paymentMethodId: pm, ...(purse ? { purse } : {}) }, `t2133-load-${++keys}`, NOW);

const noRefunds = () => vi.spyOn(funding(), 'refund').mockRejectedValue(new FundingError('UNSUPPORTED_METHOD', 'no refunds here'));

interface Waiting {
  party: string;
  /** The refund transfers, in the order of the loads. */
  refunds: { id: string; key: string; loadId: string }[];
}

/** A member whose Close met a provider that cannot refund: each load's refund waits to be paid by hand. */
async function waiting(amounts: bigint[] = [3_000n], o: { pm?: string; purse?: 'ILS' } = {}): Promise<Waiting> {
  const party = await register();
  const loads = [];
  for (const a of amounts) loads.push(await load(party, a, o.pm, o.purse));
  const spy = noRefunds();
  expect((await close(party)).state).toBe('refunding');
  spy.mockRestore();
  const refunds = [];
  for (const l of loads) {
    const key = refundKey(party, l.transfer.id);
    refunds.push({ id: (await app.services.transfers.byKey(key))!.id, key, loadId: (await app.services.loads.vendorLoadOf(l.transfer.id))! });
  }
  return { party, refunds };
}

const PAID = { outcome: 'paid', reference: 'FT 2026/11-02.7', paidOn: DAY };
const NOT_PAID = { outcome: 'not_paid' };
const propose = (refundId: string, body: unknown = PAID, by = finA, key = `t2133-key-${++keys}`, now = NOW) => service().propose(refundId, body, key, by, now);
const approve = (p: HandSettlement, by = finB, now = NOW) => service().approve(p.refundId, p.id, by, now);
const reject = (p: HandSettlement, by = finB, reason: unknown = 'The bank shows another day', now = NOW) => service().reject(p.refundId, p.id, reason, by, now);
/** Proposed by one and approved by another. */
const settle = async (refundId: string, body: unknown = PAID) => approve(await propose(refundId, body));

const stateOf = async (id: string) => (await app.services.transfers.get(id))!.state;
const statusOf = async (party: string) => (await app.services.identity.findUser(party))!.status;
/** Every purse, `[available, holds]`. */
const purse = async (party: string, currency: 'USD' | 'ILS' = 'USD') => {
  const p = (await app.services.accounts.purses(party)).find((x) => x.currency === currency)!;
  return [p.available.minor, p.holds.minor];
};
const steps = async (key: string) =>
  (await db.query<{ step: string }>(`select substr(j.idempotency_key, length(t.idempotency_key) + 2) as step from ledger.journal j join ops.transfer t on t.id = j.transfer_id where t.idempotency_key = $1 order by j.id`, [key])).rows.map((r) => r.step);
const journal = async (key: string) => (await db.query<{ id: string; kind: string; metadata: Record<string, unknown> }>('select id, kind, metadata from ledger.journal where idempotency_key = $1', [key])).rows[0]!;
const legs = async (journalId: string) =>
  (await db.query<{ type: string; currency: string; amount_minor: string }>(`select a.type::text, p.currency::text, p.amount_minor::text from ledger.posting p join ledger.account a on a.id = p.account_id where p.journal_id = $1 order by p.currency::text, a.type::text`, [journalId])).rows.map((r) => [r.type, r.currency, BigInt(r.amount_minor)]);
const sums = async (journalId: string) => (await db.query<{ s: string }>('select sum(amount_minor)::text as s from ledger.posting where journal_id = $1 group by currency', [journalId])).rows.map((r) => BigInt(r.s));
const audits = async (refundId: string) => (await db.query<{ action: string; actor_id: string; reason: string; payload: Record<string, unknown> }>(`select action, actor_id, reason, payload from audit.entry where subject = $1 order by seq`, [`transfer:${refundId}`])).rows;
const caseOf = async (refundId: string) => (await db.query<{ status: string; decided_by: string | null; resolution: string | null }>(`select status::text, decided_by, resolution from ops.case where dedupe_key = $1`, [`closure_refund_by_hand:${refundId}`])).rows[0];
const lateCases = async (refundId: string) => (await db.query<{ kind: string; severity: string; payload: Record<string, unknown> }>(`select kind, severity::text, payload from ops.case where dedupe_key = $1`, [`refund-recon:US:${refundId}:refund_ended_by_hand`])).rows;
/** Everything a proposal or a decision can write. */
const written = async () =>
  (
    await db.query<Record<string, number>>(
      `select (select count(*)::int from ops.approval_request) as requests, (select count(*)::int from ops.approval_decision) as decisions,
              (select count(*)::int from audit.entry) as audits, (select count(*)::int from ledger.journal) as journals,
              (select count(*)::int from ops.transfer_event) as events, (select count(*)::int from ops.case where status <> 'open') as decided`,
    )
  ).rows[0]!;
/** The call is refused with this code, and nothing is written. */
async function refused(call: () => Promise<unknown>, code: string, message?: RegExp): Promise<void> {
  const before = await written();
  const e = await call().then(() => undefined, (x: unknown) => x as DomainError);
  expect(e, 'refused').toBeInstanceOf(DomainError);
  expect(e!.code).toBe(code);
  if (message) expect(e!.message).toMatch(message);
  expect(await written()).toEqual(before);
}

describe('TST-WAL-005: a refund finance paid at the bank settles (T-2133)', () => {
  it('the proposal is the first of two approvals and moves nothing; the second posts the settle journal once, the purse reads zero, the account closes and the case is resolved', async () => {
    const { party, refunds: [r] } = await waiting();
    const before = await written();
    const p = await propose(r!.id);
    expect(p).toMatchObject({ refundId: r!.id, outcome: 'paid', reference: PAID.reference, paidOn: DAY, status: 'awaiting_second_approval', approvals: 1, required: 2, requestedBy: finA.partyId, refundState: 'submitted' });
    expect((await written()).journals).toBe(before.journals);
    expect([await purse(party), await statusOf(party)]).toEqual([[0n, 3_000n], 'active']);

    expect(await approve(p)).toMatchObject({ id: p.id, status: 'approved', approvals: 2, refundState: 'settled' });
    const settled = await journal(settleKey(r!.key));
    expect(settled.kind).toBe('refund');
    expect(settled.metadata).toMatchObject({ closure: true, byHand: true, approvalId: p.id });
    expect(await legs(settled.id)).toEqual([['partner_settlement', 'USD', -3_000n], ['pending', 'USD', 3_000n]]);
    expect(await sums(settled.id)).toEqual([0n]);
    expect(await steps(r!.key)).toEqual(['hold', 'settle']);
    expect((await app.services.transfers.get(r!.id))!.journalId).toBe(settled.id);
    expect(await purse(party)).toEqual([0n, 0n]);
    expect(await statusOf(party)).toBe('closed');
    expect(await caseOf(r!.id)).toEqual({ status: 'resolved', decided_by: 'finance-b', resolution: `paid (approval ${p.id})` });
    expect((await audits(r!.id)).map((a) => [a.action, a.actor_id])).toEqual([['closure_refund.propose', finA.partyId], ['closure_refund.approve', finB.partyId]]);
    expect((await audits(r!.id))[1]!.payload).toMatchObject({ approvalId: p.id, transferId: r!.id, outcome: 'paid', reference: PAID.reference, paidOn: DAY, status: 'approved', requestedBy: finA.partyId });
    expect((await db.query(`select 1 from audit.entry where action = 'account.closed' and subject = $1`, [party])).rows).toHaveLength(1);

    // A repeat of the approval, by any second finance member, writes nothing more.
    const after = await written();
    expect(await approve(p)).toMatchObject({ status: 'approved', refundState: 'settled' });
    expect(await approve(p, finC)).toMatchObject({ status: 'approved' });
    expect(await written()).toEqual(after);
    await refused(() => approve(p, finA), 'FORBIDDEN');
    await refused(() => approve(p, { ...finC, role: 'ops' }), 'FORBIDDEN');
  });

  it('a converted load is paid from the purse through the conversion position to the currency of the source, at the rate of the refund', async () => {
    const { party, refunds: [r] } = await waiting([10_000n], { purse: 'ILS' });
    await settle(r!.id);
    const settled = await journal(settleKey(r!.key));
    expect(await legs(settled.id)).toEqual([
      ['fx_position', 'ILS', -36_722n],
      ['pending', 'ILS', 36_722n],
      ['fx_position', 'USD', 9_924n],
      ['partner_settlement', 'USD', -9_924n],
    ]);
    expect(await sums(settled.id)).toEqual([0n, 0n]);
    expect(settled.metadata).toMatchObject({ byHand: true, fromPurse: { minor: '36722', currency: 'ILS' }, toSource: { minor: '9924', currency: 'USD' } });
    expect([await purse(party, 'ILS'), await statusOf(party)]).toEqual([[0n, 0n], 'closed']);
  });

  it('two refunds, one still open: the account stays open until the other ends too', async () => {
    const { party, refunds: [a, b] } = await waiting([5_000n, 2_000n]);
    await settle(a!.id);
    expect([await stateOf(a!.id), await stateOf(b!.id), await statusOf(party), await purse(party)]).toEqual(['settled', 'submitted', 'active', [0n, 2_000n]]);
    await settle(b!.id);
    expect([await statusOf(party), await purse(party)]).toEqual(['closed', [0n, 0n]]);
  });

  it('a Close asked before an account recovery: the refund settles and the account stays open', async () => {
    const { party, refunds: [r] } = await waiting();
    await db.query(`insert into identity.restriction (party_id, until, reason) values ($1, $2, 'otp_recovery')`, [party, new Date(NOW.getTime() + 3_600_000)]);
    await settle(r!.id);
    expect([await stateOf(r!.id), await statusOf(party), await purse(party)]).toEqual(['settled', 'active', [0n, 0n]]);
  });

  it('a closing step that could not run after the decision is finished by a repeat of the approval, with nothing posted again', async () => {
    const { party, refunds: [r] } = await waiting();
    const p = await propose(r!.id);
    vi.spyOn(app.services.closure, 'closeByHand').mockRejectedValueOnce(new DomainError('PROVIDER_UNAVAILABLE', 'down'));
    await expect(approve(p)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect([await stateOf(r!.id), await statusOf(party)]).toEqual(['settled', 'active']);
    await approve(p);
    expect([await statusOf(party), await steps(r!.key)]).toEqual(['closed', ['hold', 'settle']]);
  });

  it('the decision, the settle, the case and the audit entry are written together or not at all', async () => {
    const { party, refunds: [r] } = await waiting();
    const p = await propose(r!.id);
    const before = await written();
    vi.spyOn(app.services.audit, 'record').mockRejectedValueOnce(new Error('the audit write failed'));
    await expect(approve(p)).rejects.toThrow('the audit write failed');
    expect(await written()).toEqual(before);
    expect([await stateOf(r!.id), await purse(party), (await caseOf(r!.id))!.status]).toEqual(['submitted', [0n, 3_000n], 'open']);
    expect(await approve(p)).toMatchObject({ status: 'approved' });
  });
});

describe('TST-WAL-005: a refund finance did not pay goes back to the wallet (T-2133)', () => {
  it('the wallet has the amount again, the refund ends failed once, and the next Close starts again', async () => {
    const { party, refunds: [r] } = await waiting();
    const p = await propose(r!.id, NOT_PAID);
    expect(p).toMatchObject({ outcome: 'not_paid', status: 'awaiting_second_approval' });
    expect(p).not.toHaveProperty('reference');
    expect(await approve(p)).toMatchObject({ status: 'approved', refundState: 'failed' });
    const back = await journal(`${r!.key}:hold:reversal`);
    expect(back.metadata).toMatchObject({ byHand: true, approvalId: p.id, failureCode: 'NOT_PAID' });
    expect(await legs(back.id)).toEqual([['pending', 'USD', 3_000n], ['wallet', 'USD', -3_000n]]);
    expect(await app.services.transfers.get(r!.id)).toMatchObject({ state: 'failed', failureCode: 'NOT_PAID' });
    expect([await purse(party), await statusOf(party)]).toEqual([[3_000n, 0n], 'active']);
    expect(await caseOf(r!.id)).toMatchObject({ status: 'resolved', resolution: `not_paid (approval ${p.id})` });
    expect((await audits(r!.id)).map((a) => a.action)).toEqual(['closure_refund.propose', 'closure_refund.approve']);
    const after = await written();
    await approve(p);
    expect(await written()).toEqual(after);
    expect(await steps(r!.key)).toEqual(['hold', 'hold:reversal']);

    // The next Close refunds the load again, under its next key.
    const again = await close(party);
    expect([again.state, again.refunds.map((x) => x.state).sort()]).toEqual(['closed', ['failed', 'settled']]);
    expect(await app.services.transfers.byKey(`${r!.key}:2`)).toMatchObject({ state: 'settled', amount: money(3_000n, 'USD') });
    expect(await purse(party)).toEqual([0n, 0n]);
  });

  it('a next Close at a provider that still cannot refund marks the new refund, which finance can then pay', async () => {
    const { party, refunds: [r] } = await waiting();
    await settle(r!.id, NOT_PAID);
    const spy = noRefunds();
    expect((await close(party)).state).toBe('refunding');
    spy.mockRestore();
    const next = (await app.services.transfers.byKey(`${r!.key}:2`))!;
    expect((await caseOf(next.id))!.status).toBe('open');
    await settle(next.id);
    expect([await statusOf(party), await purse(party)]).toEqual(['closed', [0n, 0n]]);
  });
});

describe('TST-ADM-002: two different finance members decide (T-2133)', () => {
  it('the proposer neither approves nor rejects, and only finance proposes or decides', async () => {
    const { refunds: [r] } = await waiting();
    for (const role of ['ops', 'admin', 'support', 'compliance']) await refused(() => propose(r!.id, PAID, { ...finA, role }), 'FORBIDDEN');
    const p = await propose(r!.id);
    await refused(() => approve(p, finA), 'FORBIDDEN');
    await refused(() => reject(p, finA), 'FORBIDDEN');
    for (const role of ['ops', 'admin']) {
      await refused(() => approve(p, { ...finB, role }), 'FORBIDDEN');
      await refused(() => reject(p, { ...finB, role }), 'FORBIDDEN');
    }
  });

  it('a rejection ends the proposal with nothing moved, and another can be made', async () => {
    const { party, refunds: [r] } = await waiting();
    const p = await propose(r!.id);
    expect(await reject(p)).toMatchObject({ status: 'rejected', refundState: 'submitted' });
    expect([await steps(r!.key), await purse(party), (await caseOf(r!.id))!.status]).toEqual([['hold'], [0n, 3_000n], 'open']);
    expect((await audits(r!.id)).map((a) => [a.action, a.reason])).toEqual([['closure_refund.propose', expect.any(String)], ['closure_refund.reject', 'The bank shows another day']]);
    await refused(() => approve(p), 'IDEMPOTENCY_CONFLICT');
    expect(await settle(r!.id, NOT_PAID)).toMatchObject({ status: 'approved' });
  });

  it('one proposal is open for a refund; a replay of its key answers it, and a changed body or another refund under that key is refused', async () => {
    const { refunds: [a, b] } = await waiting([5_000n, 2_000n]);
    const p = await propose(a!.id, PAID, finA, 't2133-same-key');
    const before = await written();
    expect(await propose(a!.id, PAID, finA, 't2133-same-key')).toEqual(p);
    expect(await written()).toEqual(before);
    for (const body of [NOT_PAID, { ...PAID, reference: 'other' }, { ...PAID, paidOn: '2026-11-03' }]) await refused(() => propose(a!.id, body, finA, 't2133-same-key'), 'IDEMPOTENCY_CONFLICT');
    await refused(() => propose(a!.id, PAID, finC, 't2133-same-key'), 'IDEMPOTENCY_CONFLICT');
    await refused(() => propose(b!.id, PAID, finA, 't2133-same-key'), 'IDEMPOTENCY_CONFLICT');
    await refused(() => propose(a!.id, NOT_PAID, finC), 'IDEMPOTENCY_CONFLICT', /open/);
  });

  it('an expired proposal can be neither approved nor in the way of a new one', async () => {
    const { refunds: [a, b] } = await waiting([5_000n, 2_000n]);
    const old = await propose(a!.id);
    const late = new Date(old.expiresAt);
    await expect(approve(old, finB, late)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await app.services.approvals.get(old.id))!.status).toBe('expired');
    expect(await steps(a!.key)).toEqual(['hold']);
    expect(await approve(await propose(a!.id, PAID, finA, 't2133-again', late), finB, late)).toMatchObject({ status: 'approved' });
    // One that no decision met is marked expired by the next proposal.
    const unmet = await propose(b!.id);
    expect(await propose(b!.id, PAID, finA, 't2133-after', new Date(unmet.expiresAt))).toMatchObject({ status: 'awaiting_second_approval' });
    expect((await app.services.approvals.get(unmet.id))!.status).toBe('expired');
  });

  it('a rejection of an expired proposal is refused and marks it expired', async () => {
    const { refunds: [r] } = await waiting();
    const p = await propose(r!.id);
    await expect(reject(p, finB, 'late', new Date(p.expiresAt))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await app.services.approvals.get(p.id))!.status).toBe('expired');
  });

  it('a request that still waits for another approval ends nothing, and the next finance member completes it', async () => {
    const { party, refunds: [r] } = await waiting();
    const p = await propose(r!.id);
    // The proposer lost the role: their approval no longer counts (standing.ts).
    Object.assign(app.services.approvals, { standing: async (_tx: unknown, _req: unknown, given: { partyId: string }[]) => given.filter((a) => a.partyId !== finA.partyId) });
    try {
      expect(await approve(p)).toMatchObject({ status: 'awaiting_second_approval', refundState: 'submitted' });
      expect([await steps(r!.key), await purse(party), (await caseOf(r!.id))!.status]).toEqual([['hold'], [0n, 3_000n], 'open']);
      expect((await audits(r!.id)).map((a) => a.action)).toEqual(['closure_refund.propose', 'closure_refund.approve']);
      expect(await approve(p, finC)).toMatchObject({ status: 'approved', refundState: 'settled' });
      expect(await steps(r!.key)).toEqual(['hold', 'settle']);
    } finally {
      approvalsAsGiven(app);
    }
  });

  it('a decision names a proposal of this refund', async () => {
    const { refunds: [a, b] } = await waiting([5_000n, 2_000n]);
    const p = await propose(a!.id);
    await refused(() => service().approve(b!.id, p.id, finB, NOW), 'NOT_FOUND');
    await refused(() => service().reject(b!.id, p.id, 'no', finB, NOW), 'NOT_FOUND');
    await refused(() => service().approve(a!.id, uuidv7(), finB, NOW), 'NOT_FOUND');
    await refused(() => service().approve(a!.id, 'x', finB, NOW), 'VALIDATION_FAILED');
    await refused(() => service().approve(a!.id, undefined, finB, NOW), 'VALIDATION_FAILED');
  });
});

describe('TST-ADM-005: only a refund that waits to be paid by hand is settled (T-2133)', () => {
  it('a refund that is not marked is refused, with either outcome', async () => {
    const party = await register();
    await load(party, 3_000n, 'pm_slowrefund');
    expect((await close(party)).state).toBe('refunding');
    const [t] = (await db.query<{ id: string }>(`select id from ops.transfer where kind = 'refund' and from_party_id = $1`, [party])).rows;
    for (const body of [PAID, NOT_PAID]) await refused(() => propose(t!.id, body), 'IDEMPOTENCY_CONFLICT');
  });

  it('a refund with its amount aside and no reference, whose provider answer was lost, is not marked and is refused', async () => {
    const party = await register();
    await load(party, 3_000n);
    vi.spyOn(funding(), 'refund').mockRejectedValue(new FundingError('PROVIDER_UNAVAILABLE', 'down'));
    await expect(close(party)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const [t] = (await db.query<{ id: string }>(`select id from ops.transfer where kind = 'refund' and from_party_id = $1`, [party])).rows;
    expect([await stateOf(t!.id), await purse(party)]).toEqual(['submitted', [0n, 3_000n]]);
    for (const body of [PAID, NOT_PAID]) await refused(() => propose(t!.id, body), 'IDEMPOTENCY_CONFLICT', /to be paid by hand|wait to be paid/);
  });

  it('a marked refund with no amount set aside is refused', async () => {
    const party = await register();
    const l = await load(party, 3_000n);
    const t = await app.services.transfers.create({ idempotencyKey: refundKey(party, l.transfer.id), kind: 'refund', fromPartyId: party, amount: money(3_000n, 'USD') }, NOW);
    await app.services.transfers.apply(t.id, 'submit', NOW);
    await putMarker(db, { kind: 'closure_refund_by_hand', subjectId: t.id, value: l.transfer.id });
    for (const body of [PAID, NOT_PAID]) await refused(() => propose(t.id, body), 'IDEMPOTENCY_CONFLICT');
  });

  it('a refund that has ended is refused, also when it ends between the proposal and the approval', async () => {
    const { refunds: [a, b] } = await waiting([5_000n, 2_000n]);
    const p = await propose(a!.id);
    await settle(b!.id);
    await refused(() => propose(b!.id), 'IDEMPOTENCY_CONFLICT');
    await app.services.transfers.apply(a!.id, 'fail', NOW, { failureCode: 'SEED' });
    await refused(() => approve(p), 'IDEMPOTENCY_CONFLICT');
    await reject(p);
    await refused(() => propose(a!.id), 'IDEMPOTENCY_CONFLICT', /moved on/);
  });

  it.each(['settle', 'return'] as const)('a refund whose %s journal is posted already, before its end is recorded, is refused', async (what) => {
    const { party, refunds: [r] } = await waiting();
    const p = await propose(r!.id);
    const { accounts, ledger } = app.services;
    const pending = await accounts.memberAccount(party, 'pending', 'USD');
    const other = what === 'settle' ? await accounts.systemAccount('partner_settlement', 'USD') : await accounts.memberAccount(party, 'wallet', 'USD');
    const postings = [{ accountId: pending, currency: 'USD' as const, amountMinor: 3_000n }, { accountId: other, currency: 'USD' as const, amountMinor: -3_000n }];
    await ledger.post(
      what === 'settle'
        ? { idempotencyKey: settleKey(r!.key), kind: 'refund', transferId: r!.id, postings }
        : { idempotencyKey: `${r!.key}:hold:reversal`, kind: 'reversal', reversesId: (await journal(`${r!.key}:hold`)).id, transferId: r!.id, postings },
    );
    await refused(() => approve(p), 'IDEMPOTENCY_CONFLICT');
  });

  it('a refund of another market, a transfer that is no closure refund and an unknown id are not found', async () => {
    const { party, refunds: [r] } = await waiting();
    const loadId = (await db.query<{ id: string }>(`select id from ops.transfer where kind = 'load' and to_party_id = $1`, [party])).rows[0]!.id;
    await refused(() => service('IL').propose(r!.id, PAID, 't2133-market', finA, NOW), 'NOT_FOUND');
    for (const id of [loadId, uuidv7(), 'nothing']) await refused(() => propose(id), 'NOT_FOUND');
  });
});

describe('TST-WAL-005: a refund the provider may still pay is not settled by hand (T-2133)', () => {
  const link = (refundId: string, provider = 'simulator') => linkRef(db, { entityType: 'refund', entityId: refundId, provider, externalId: `re_t2133_${refundId}` });
  const says = (status: 'pending' | 'succeeded' | 'failed') => vi.spyOn(funding(), 'getRefund').mockResolvedValue({ refundId: 're', loadId: 'ld', amount: money(3_000n, 'USD'), status });

  it.each([['paid', PAID], ['not_paid', NOT_PAID]] as const)('%s is refused while the provider has a reference that does not read failed, at the proposal and at the approval', async (_name, body) => {
    const { refunds: [r] } = await waiting();
    const p = await propose(r!.id, body);
    await reject(p);
    const again = await propose(r!.id, body);
    await link(r!.id);
    for (const status of ['pending', 'succeeded'] as const) {
      says(status);
      await refused(() => approve(again), 'IDEMPOTENCY_CONFLICT', /provider/);
      await refused(() => propose(r!.id, body), 'IDEMPOTENCY_CONFLICT', /provider/);
    }
    vi.spyOn(funding(), 'getRefund').mockRejectedValue(new FundingError('UNKNOWN_REFUND', 'never heard of it'));
    await refused(() => approve(again), 'IDEMPOTENCY_CONFLICT', /provider/);
    vi.spyOn(funding(), 'getRefund').mockRejectedValue(new FundingError('PROVIDER_UNAVAILABLE', 'down'));
    await refused(() => approve(again), 'PROVIDER_UNAVAILABLE');
  });

  it('a reference that a fresh read says failed does not stop either outcome', async () => {
    const { party, refunds: [a, b] } = await waiting([5_000n, 2_000n]);
    await link(a!.id);
    await link(b!.id);
    const ask = says('failed');
    expect(await settle(a!.id)).toMatchObject({ status: 'approved', refundState: 'settled' });
    expect(await settle(b!.id, NOT_PAID)).toMatchObject({ status: 'approved', refundState: 'failed' });
    expect(ask).toHaveBeenCalledTimes(4);
    expect(await purse(party)).toEqual([2_000n, 0n]);
    expect([...(await lateCases(a!.id)), ...(await lateCases(b!.id))]).toEqual([]);
  });

  it('a replay of a proposal answers it, whatever the provider has since', async () => {
    const { refunds: [r] } = await waiting();
    const p = await propose(r!.id, PAID, finA, 't2133-replay');
    await link(r!.id);
    const ask = says('pending');
    expect(await propose(r!.id, PAID, finA, 't2133-replay')).toEqual(p);
    expect(ask).not.toHaveBeenCalled();
  });

  it('a reference at another provider, which cannot be read, is refused', async () => {
    const { refunds: [r] } = await waiting();
    await link(r!.id, 'other');
    const ask = says('failed');
    await refused(() => propose(r!.id), 'IDEMPOTENCY_CONFLICT', /provider/);
    expect(ask).not.toHaveBeenCalled();
  });

  it('a reference kept between the fresh read and the decision refuses the approval', async () => {
    const { refunds: [r] } = await waiting();
    const p = await propose(r!.id);
    const real = app.services.closure.byHandReferences.bind(app.services.closure);
    vi.spyOn(app.services.closure, 'byHandReferences').mockImplementation(async (id) => {
      const found = await real(id);
      await link(r!.id);
      return found;
    });
    await refused(() => approve(p), 'IDEMPOTENCY_CONFLICT', /provider/);
  });

  it.each([
    ['paid', 'succeeded', 'pm_ok', 0n],
    ['paid', 'pending', 'pm_slowrefund', 0n],
    ['not_paid', 'succeeded', 'pm_ok', 3_000n],
    ['not_paid', 'pending', 'pm_slowrefund', 3_000n],
  ] as const)('a provider answer after a %s settle that reads %s opens one case for it and posts nothing', async (outcome, vendorStatus, pm, wallet) => {
    const body = outcome === 'paid' ? PAID : NOT_PAID;
    const party = await register();
    const l = await load(party, 3_000n, pm);
    const key = refundKey(party, l.transfer.id);
    const real = funding().refund.bind(funding());
    let calls = 0;
    let atTheEnd: string[] = [];
    vi.spyOn(funding(), 'refund').mockImplementation(async (input, k) => {
      calls += 1;
      if (calls > 1) throw new FundingError('UNSUPPORTED_METHOD', 'no refunds here');
      // While this run waits for its answer, another run marks the refund and finance settle it.
      await close(party);
      await settle((await app.services.transfers.byKey(key))!.id, body);
      atTheEnd = await steps(key);
      return real(input, k);
    });
    await close(party);
    expect(calls).toBe(2);
    const t = (await app.services.transfers.byKey(key))!;
    expect(await lateCases(t.id)).toEqual([
      { kind: 'recon_break', severity: 'high', payload: { reason: 'refund_ended_by_hand', transferId: t.id, provider: 'simulator', refundId: expect.any(String), vendorStatus, amount: { minor: '3000', currency: 'USD' } } },
    ]);
    expect(atTheEnd).toEqual(['hold', outcome === 'paid' ? 'settle' : 'hold:reversal']);
    expect(await steps(key)).toEqual(atTheEnd);
    expect(t.state).toBe(outcome === 'paid' ? 'settled' : 'failed');
    expect((await purse(party))[0]).toBe(wallet);
  });
});

describe('TST-WAL-005, TST-LED-001: a refund with a call that has no answer is not ended by hand (T-2230)', () => {
  const no = (code: 'UNSUPPORTED_METHOD' | 'DECLINED' | 'PROVIDER_UNAVAILABLE' = 'UNSUPPORTED_METHOD') => new FundingError(code, 'no');
  const ENDS = [['paid', PAID], ['not_paid', NOT_PAID]] as const;
  const callsOf = async (refundId: string) => (await db.query<{ seq: number }>(`select seq from ops.workflow_marker where kind = 'closure_refund_call' and subject_id = $1 order by seq`, [refundId])).rows.map((r) => r.seq);
  const flagged = async (refundId: string) => (await db.query<{ f: string | null }>(`select payload->>'providerHasRefund' as f from ops.case where dedupe_key = $1`, [`closure_refund_by_hand:${refundId}`])).rows[0]!.f;
  const refundOfLoad = async (party: string, loadId: string): Promise<Waiting> => {
    const key = refundKey(party, loadId);
    return { party, refunds: [{ id: (await app.services.transfers.byKey(key))!.id, key, loadId: (await app.services.loads.vendorLoadOf(loadId))! }] };
  };

  /** A marked refund with a call under way: a second run asks under the same key while the first is answered, and its own answer does not come. */
  async function unanswered(pm = 'pm_ok'): Promise<Waiting> {
    const party = await register();
    const l = await load(party, 3_000n, pm);
    let calls = 0;
    const spy = vi.spyOn(funding(), 'refund').mockImplementation(async () => {
      calls += 1;
      if (calls > 1) throw no('PROVIDER_UNAVAILABLE');
      await expect(close(party)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      throw no();
    });
    expect((await close(party)).state).toBe('refunding');
    expect(calls).toBe(2);
    spy.mockRestore();
    return refundOfLoad(party, l.transfer.id);
  }

  /** A second run that read the refund as unmarked: it writes its call down when `go` is called, and the provider gives it no answer. */
  async function lateCall(): Promise<Waiting & { go: () => Promise<void> }> {
    const party = await register();
    const l = await load(party, 3_000n);
    let calls = 0;
    let release!: () => void;
    let second: Promise<string> | undefined;
    const spy = vi.spyOn(funding(), 'refund').mockImplementation(async () => {
      calls += 1;
      if (calls > 1) throw no('PROVIDER_UNAVAILABLE');
      const gate = new Promise<void>((r) => (release = r));
      let reached!: () => void;
      const atRecord = new Promise<void>((r) => (reached = r));
      const real = db.transaction.bind(db);
      vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) => {
        reached();
        await gate;
        return real(fn);
      });
      second = close(party).then((v) => v.state, (e: DomainError) => e.code);
      await Promise.race([atRecord, second.then((v) => expect.fail(`the second run answered ${v} with nothing written down`))]);
      throw no();
    });
    expect((await close(party)).state).toBe('refunding');
    const go = async () => {
      release();
      expect(await second).toBe('PROVIDER_UNAVAILABLE');
      expect(calls).toBe(2);
      spy.mockRestore();
    };
    return { ...(await refundOfLoad(party, l.transfer.id)), go };
  }

  it('the call is written down before the provider is asked, with no transaction open, and a refusal after it', async () => {
    const party = await register();
    const l = await load(party, 3_000n);
    const seen: number[][] = [];
    vi.spyOn(funding(), 'refund').mockImplementation(async (_input, key) => {
      // PGlite has one connection: this read answers only when no transaction is open.
      seen.push(await callsOf((await app.services.transfers.byKey(key))!.id));
      throw no();
    });
    await close(party);
    const { refunds: [r] } = await refundOfLoad(party, l.transfer.id);
    expect(seen).toEqual([[1]]);
    expect((await db.query(`select seq, value from ops.workflow_marker where kind = 'closure_refund_refused' and subject_id = $1`, [r!.id])).rows).toEqual([{ seq: 1, value: 'UNSUPPORTED_METHOD' }]);
  });

  it.each(ENDS)('%s is refused while a call has no answer, and nothing is posted', async (_name, body) => {
    const { party, refunds: [r] } = await unanswered();
    await refused(() => propose(r!.id, body), 'IDEMPOTENCY_CONFLICT', /may still pay/);
    expect([await steps(r!.key), await purse(party), (await caseOf(r!.id))!.status]).toEqual([['hold'], [0n, 3_000n], 'open']);
  });

  it.each(ENDS)('a call that starts between the proposal and the approval refuses the approval of %s', async (_name, body) => {
    const { party, refunds: [r], go } = await lateCall();
    const p = await propose(r!.id, body);
    await go();
    await refused(() => approve(p), 'IDEMPOTENCY_CONFLICT', /may still pay/);
    expect([await steps(r!.key), await purse(party), await stateOf(r!.id)]).toEqual([['hold'], [0n, 3_000n], 'submitted']);
  });

  it.each([
    ['UNSUPPORTED_METHOD', 'paid', PAID, 'settled', 0n],
    ['UNSUPPORTED_METHOD', 'not_paid', NOT_PAID, 'failed', 3_000n],
    ['DECLINED', 'paid', PAID, 'settled', 0n],
    ['DECLINED', 'not_paid', NOT_PAID, 'failed', 3_000n],
  ] as const)('the same key is asked until it is answered: after %s, which answers the earlier call too, finance ends it %s', async (code, _name, body, state, wallet) => {
    const { party, refunds: [r] } = await unanswered();
    const ask = vi.spyOn(funding(), 'refund').mockRejectedValueOnce(no('PROVIDER_UNAVAILABLE')).mockRejectedValueOnce(no(code));
    await expect(close(party)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await refused(() => propose(r!.id, body), 'IDEMPOTENCY_CONFLICT', /may still pay/);
    expect((await close(party)).state).toBe('refunding');
    expect(ask.mock.calls.map((c) => c[1])).toEqual([r!.key, r!.key]);
    // Answered: a marked refund is not sent again.
    await close(party);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(await settle(r!.id, body)).toMatchObject({ status: 'approved', refundState: state });
    expect((await purse(party))[0]).toBe(wallet);
  });

  it('answered with a refund, the provider pays it once and finance have nothing to end', async () => {
    const { party, refunds: [r] } = await unanswered();
    expect((await close(party)).state).toBe('closed');
    expect([await stateOf(r!.id), await steps(r!.key), await flagged(r!.id), funding().refundCount(r!.loadId)]).toEqual(['settled', ['hold', 'settle'], 'true', 1]);
    // The refund has its end, and the provider reads it as paid: finance have nothing to end.
    await refused(() => propose(r!.id), 'IDEMPOTENCY_CONFLICT', /provider/);
  });

  it('answered with a refund that is pending, finance wait until the provider reads it failed', async () => {
    const { party, refunds: [r] } = await unanswered('pm_slowrefund');
    expect((await close(party)).state).toBe('refunding');
    await refused(() => propose(r!.id, NOT_PAID), 'IDEMPOTENCY_CONFLICT', /may still pay/);
    funding().settleRefund((await db.query<{ id: string }>(`select external_id as id from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [r!.id])).rows[0]!.id, 'failed');
    expect(await settle(r!.id, NOT_PAID)).toMatchObject({ status: 'approved', refundState: 'failed' });
  });

  it("the worker asks a marked refund again while a call has no answer, and not once it has one", async () => {
    const { party, refunds: [r] } = await unanswered();
    const ask = vi.spyOn(funding(), 'refund').mockRejectedValue(no());
    const sweep = (minutes: number) => followRefunds({ ...app.services.loads.closedRefundDeps, port: funding(), closure: app.services.closure }, new Date(NOW.getTime() + minutes * 60_000), 500);
    const mine = () => ask.mock.calls.filter((c) => c[1] === r!.key).length;
    await sweep(11);
    expect(mine()).toBe(1);
    await sweep(25 * 60);
    expect(mine()).toBe(1);
    expect(await settle(r!.id)).toMatchObject({ status: 'approved', refundState: 'settled' });
    expect(await purse(party)).toEqual([0n, 0n]);
  });
});

describe('TST-ADM-005: what a proposal may say (T-2133)', () => {
  it('takes a reference of 1 to 64 letters, digits, spaces, dots, hyphens and slashes', async () => {
    const { refunds: [r] } = await waiting();
    for (const reference of ['7', 'FT26306/AB-12.4', 'אסמכתא 889-12', 'x'.repeat(64), '2026 11 02 17']) {
      const p = await propose(r!.id, { ...PAID, reference });
      expect(p.reference).toBe(reference);
      await reject(p);
    }
    expect((await propose(r!.id, { ...PAID, reference: '  FT 12  ' })).reference).toBe('FT 12');
  });

  it('refuses any other reference, one that reads as an IBAN or a card number, and never quotes it', async () => {
    const { refunds: [r] } = await waiting();
    const bad = [
      '', '   ', '- / .', 'x'.repeat(65), 'ref#12', 'ref_12', 'a\nb', 12, undefined,
      'IL620108000000099999999', 'IL62 0108 0000 0009 9999 999', 'il62-0108-0000-0009-9999-999', 'paid to IL62.0108.0000.0009.9999.999 ok',
      // A mistyped one still reads as an account, grouped or not.
      'IL630108000000099999999', 'IL63 0108 0000 0009 9999 999', 'GB82 WEST 1234 5698 7654 32', 'DE89/3704/0044/0532/0130/00',
      '4111111111111111', '4111 1111 1111 1111', 'card 4111-1111-1111-1111', '3782.822463.10005',
    ];
    for (const reference of bad) {
      const e = await propose(r!.id, { ...PAID, reference }).then(() => undefined, (x: unknown) => x as DomainError);
      expect(e?.code, String(reference)).toBe('VALIDATION_FAILED');
      if (typeof reference === 'string' && reference.trim().length > 4) expect(e!.message).not.toContain(reference.trim());
    }
    await refused(() => propose(r!.id, { ...PAID, reference: '4111111111111111' }), 'VALIDATION_FAILED');
  });

  it('refuses a day that is in the future, before the refund or not a day, and any field the outcome does not take', async () => {
    const { refunds: [r] } = await waiting();
    for (const paidOn of ['2026-11-03', '2026-11-01', '2026-02-30', '02/11/2026', '2026-11-02T09:00:00Z', 20261102, undefined]) await refused(() => propose(r!.id, { ...PAID, paidOn }), 'VALIDATION_FAILED');
    for (const body of [null, 'paid', {}, { outcome: 'maybe' }, { ...PAID, iban: 'x' }, { ...NOT_PAID, reference: 'FT 1' }, { ...NOT_PAID, paidOn: DAY }, { ...PAID, note: 'n' }]) await refused(() => propose(r!.id, body), 'VALIDATION_FAILED');
  });

  it('refuses a day that the calendar does not have, inside the days it would take', async () => {
    const { refunds: [r] } = await waiting();
    const now = new Date('2026-12-05T12:00:00Z');
    await refused(() => propose(r!.id, { ...PAID, paidOn: '2026-11-31' }, finA, 't2133-cal-1', now), 'VALIDATION_FAILED');
    expect(await propose(r!.id, { ...PAID, paidOn: '2026-11-30' }, finA, 't2133-cal-2', now)).toMatchObject({ paidOn: '2026-11-30' });
  });

  it('the day is read in the time of the market', async () => {
    const { refunds: [r] } = await waiting();
    // 2026-11-03T03:00Z is still 2 November in New York.
    const now = new Date('2026-11-03T03:00:00Z');
    await refused(() => propose(r!.id, { ...PAID, paidOn: '2026-11-03' }, finA, 't2133-ny-1', now), 'VALIDATION_FAILED');
    expect(await propose(r!.id, PAID, finA, 't2133-ny-2', now)).toMatchObject({ paidOn: DAY });
  });

  it('a rejection takes a reason of at most 500 characters that reads as no account', async () => {
    const { refunds: [r] } = await waiting();
    const p = await propose(r!.id);
    for (const reason of ['', '  ', 'x'.repeat(501), null, 'sent to IL62 0108 0000 0009 9999 999', 'card 4111 1111 1111 1111']) await refused(() => reject(p, finB, reason), 'VALIDATION_FAILED');
  });
});
