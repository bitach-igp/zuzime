// TST-WAL-016, TST-WAL-011, TST-ADM-005 (T-2381): two finance members end a per-diem load whose top-up the bank did not settle. PGlite and the
// MemberAccountSimulator behind a call counter. PGlite runs one transaction at a time: the locks are proven in per-diem-topup-end.pg.test.ts.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { MemberAccountError, MemberAccountSimulator, type MoveInput, type MoveResult } from '@zuz/ports';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { linkRef } from '../ops/external-ref.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { unresolvedPerDiemMoney } from './closure.ts';
import { openPaidAfterFailureCase, openReturnedCase, paidAfterFailureKey, returnedCaseKey } from './load-cases.ts';
import { OPEN_SETTLE_MS, PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { PerDiemLoads } from './per-diem-load.ts';
import { PAYMENT_REF, REJECTION_MARKER } from './per-diem-leg.ts';
import { TopUpEnds } from './per-diem-topup-end.ts';
import { finishTopUp, openTopUpCase, PER_DIEM_RAIL, RAIL_MARKER, RETURNED_MARKER, SEND_MARKER, stopTopUp, topUpCaseKey, topUpKey, topUpPerDiem } from './per-diem-topup.ts';

/** When the top-up was tried, and its case dismissed or its return stored. */
const NOW = new Date('2026-12-28T09:00:00Z');
/** When finance comes to it. */
const AT = new Date(NOW.getTime() + 3_600_000);
const later = (ms: number) => new Date(AT.getTime() + ms);
const NET = money(2_400n, 'USD');
const PROVIDER = 'simulator';
const DAY = '2026-12-28';
const PAID = { outcome: 'topup_paid', reference: 'BNK 1234', paidOn: DAY };
const HAND = { outcome: 'paid_by_hand', reference: 'BNK 5678', paidOn: DAY };
const REPAID = { outcome: 'payer_repaid', reference: 'BNK 9012', paidOn: DAY };

class Bank extends MemberAccountSimulator {
  moves: string[] = [];
  silent = false;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.moves.push(key);
    if (this.silent) {
      this.silent = false;
      throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'no answer');
    }
    return super.move(input, key);
  }
}

let db: TestDatabase;
let ends: TopUpEnds;
let approvals: ApprovalService;
const bank = new Bank();
const homes = new Map<string, string>();
const finance = () => ({ partyId: uuidv7(), subject: uuidv7(), role: 'finance' });
const [first, second] = [finance(), finance()];
beforeAll(async () => {
  db = await createTestDatabase();
  approvals = new ApprovalService(db);
  ends = new TopUpEnds({ db, approvals, audit: new AuditService(db), transfers: new TransferService(db) });
}, 60_000);
afterAll(() => db.close());

type Kind = 'unanswered' | 'refused' | 'marked' | 'absent';
interface World { load: { id: string }; party: string; enrolment: string; home: string; account: string }

const deps = () => ({ db, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'wallet.perDiem': true, 'wallet.perDiemLoads': true }), transfers: new TransferService(db), port: bank, provider: PROVIDER, homeOf: async (id: string) => homes.get(id) });
const run = (w: World, at = NOW) => topUpPerDiem(deps(), { load: w.load, net: NET }, at);

/** A `pending` rail load whose attempt is `kind`; nothing yet stops a bank call for it. */
async function world(kind: Kind = 'unanswered', o: { funds?: bigint } = {}): Promise<World> {
  const [party, enrolment, institution, home] = [uuidv7(), uuidv7(), uuidv7(), `h:t${randomBytes(6).toString('hex')}`];
  homes.set(institution, home);
  await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'active', $4)`, [party, randomBytes(32), randomBytes(16), NOW]);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institution]);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, institution, party]);
  const opened = await bank.openAccount({ subjectId: enrolment, homeRef: home, owner: { firstName: 'Noa', lastName: 'Example', email: 'noa@example.test', mobile: '+14155550100' } }, `open-${enrolment}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
  bank.fundHome(home, money(o.funds ?? (kind === 'refused' ? 1n : 10_000n), 'USD'));
  const transfers = new TransferService(db);
  const load = await transfers.create({ idempotencyKey: `load-${uuidv7()}`, kind: 'load', fromPartyId: party, toPartyId: party, amount: money(2_500n, 'USD') }, NOW);
  await putMarker(db, { kind: RAIL_MARKER, subjectId: load.id, value: PER_DIEM_RAIL });
  await putMarker(db, { kind: 'load_hosted_enrolment', subjectId: load.id, value: enrolment });
  for (const e of ['submit', 'hold', 'release_hold'] as const) await transfers.apply(load.id, e, NOW);
  const w = { load, party, enrolment, home, account: opened.accountRef };
  if (kind === 'unanswered') bank.silent = true;
  if (kind === 'unanswered' || kind === 'refused') await run(w);
  if (kind === 'marked') await putMarker(db, { kind: SEND_MARKER, subjectId: load.id, seq: 1, value: '2400:0123456789abcdef' });
  return w;
}

const openCase = (w: World) => db.transaction((tx) => openTopUpCase(tx, { loadId: w.load.id, attempt: 1, amount: NET, why: 'provider_unavailable' }, NOW));
const setCase = (w: World, status: string, at: Date | null = NOW) => db.query('update ops.case set status = $2, decided_at = $3 where dedupe_key = $1', [topUpCaseKey(w.load.id), status, at]);
const dismiss = async (w: World, at: Date | null = NOW) => {
  await openCase(w);
  await setCase(w, 'dismissed', at);
};
/** The payment came back, stored `at`; the case of it is opened as the sweep opens it. */
async function comeBack(w: World, at = NOW) {
  await putMarker(db, { kind: RETURNED_MARKER, subjectId: w.load.id, value: 'RETURNED' });
  await db.query('update ops.workflow_marker set created_at = $3 where kind = $1 and subject_id = $2', [RETURNED_MARKER, w.load.id, at]);
  await openReturnedCase(db, (await new TransferService(db).get(w.load.id))!, 'ld-returned', 'RETURNED', 'after_topup', NOW);
}

const attempt = (w: World) => new TransferService(db).byKey(topUpKey(w.load.id, 1));
const states = async (w: World) => {
  const t = await attempt(w);
  const load = (await new TransferService(db).get(w.load.id))!;
  return { load: load.state, ...(load.failureCode ? { loadCode: load.failureCode } : {}), attempt: t?.state, ...(t?.failureCode ? { attemptCode: t.failureCode } : {}) };
};
const caseStatus = async (key: string) => (await db.query<{ status: string }>('select status from ops.case where dedupe_key = $1', [key])).rows[0]?.status;
const audits = async (w: World) => (await db.query<{ action: string; reason: string; payload: Record<string, unknown> }>('select action, reason, payload from audit.entry where subject = $1 order by seq', [`transfer:${w.load.id}`])).rows;
const journals = async () => (await db.query('select 1 from ledger.journal')).rows.length;
const calls = (w: World) => bank.moves.filter((k) => k.startsWith(`topup:${w.load.id}:`)).length;
const snapshot = async (w: World) => ({ ...(await states(w)), case: await caseStatus(topUpCaseKey(w.load.id)), audits: (await audits(w)).length, calls: calls(w) });

const propose = (w: World, body: unknown, by = first, at = AT, key = `end-${uuidv7()}`) => ends.propose(w.load.id, body, key, by, at);
const approve = (w: World, p: { id: string }, by = second, at = AT) => ends.approve(w.load.id, p.id, by, at);
const end = async (w: World, body: unknown) => approve(w, await propose(w, body));
const refused = (reason: string) => ({ code: 'IDEMPOTENCY_CONFLICT', extra: { reason } });

/** Every sweep, release and return of the load, with every flag on. */
async function everything(w: World): Promise<void> {
  const d = deps();
  const rail = new PerDiemLoads(d, d, { vendorLoadOf: async () => 'ld-1', readVendor: async () => vendor('succeeded'), recordAsked: async () => undefined, holdUnknown: async () => undefined, unknownLoadOpen: async () => false });
  const vendor = (status: 'succeeded' | 'failed') => ({ loadId: 'ld-1', method: 'card' as const, amount: money(2_500n, 'USD'), status, metadata: { feeMinor: '100', feeCovered: 'false' }, ...(status === 'failed' ? { failureCode: 'RETURNED' } : {}) });
  const load = async () => (await d.transfers.get(w.load.id))!;
  const at = later(72 * 3_600_000);
  await rail.settle(await load(), vendor('succeeded'), at);
  await rail.release(await load(), at);
  await run(w, at).catch((e: unknown) => expect(e).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' }));
  await finishTopUp(d, w.load, at);
  await stopTopUp(d, w.load, 'RETURNED', at);
  expect(await unresolvedPerDiemMoney(db, w.party, [w.enrolment]), 'the closure').toBe(false);
  await rail.fail(await load(), 'RETURNED', at);
  await rail.release(await load(), at);
  await finishTopUp(d, w.load, at);
  expect(await unresolvedPerDiemMoney(db, w.party, [w.enrolment]), 'the closure after a return').toBe(false);
}

describe('TopUpEnds (T-2381)', () => {
  const failed = (code: string) => ({ attempt: 'failed', attemptCode: code });
  const table: [typeof PAID, Kind, object][] = [
    [PAID, 'unanswered', { load: 'settled', attempt: 'settled' }],
    [HAND, 'unanswered', { load: 'settled', ...failed('NOT_PAID') }],
    [HAND, 'refused', { load: 'settled', ...failed('INSUFFICIENT_FUNDS') }],
    [HAND, 'marked', { load: 'settled', ...failed('NOT_PAID') }],
    [HAND, 'absent', { load: 'settled', attempt: undefined }],
    [REPAID, 'unanswered', { load: 'failed', loadCode: 'PAYER_REPAID', ...failed('NOT_PAID') }],
    [REPAID, 'refused', { load: 'failed', loadCode: 'PAYER_REPAID', ...failed('INSUFFICIENT_FUNDS') }],
    [REPAID, 'marked', { load: 'failed', loadCode: 'PAYER_REPAID', ...failed('NOT_PAID') }],
    [REPAID, 'absent', { load: 'failed', loadCode: 'PAYER_REPAID', attempt: undefined }],
  ];

  it.each(table)('%o over an attempt that is %s ends the attempt and the load together, with no journal and no call after', async (body, kind, want) => {
    const w = await world(kind);
    await dismiss(w);
    const before = calls(w);
    const p = await propose(w, body);
    expect(p).toMatchObject({ loadId: w.load.id, status: 'awaiting_second_approval', approvals: 1, required: 2, requestedBy: first.partyId, loadState: 'pending' });
    expect((await states(w)).load).toBe('pending');
    expect(await approve(w, p)).toMatchObject({ id: p.id, status: 'approved', approvals: 2, loadState: (want as { load: string }).load, ...body });
    expect(await states(w)).toEqual(want);
    expect(await caseStatus(topUpCaseKey(w.load.id))).toBe('dismissed');
    const number = kind === 'absent' ? {} : { attempt: 1 };
    const entry = { approvalId: p.id, transferId: w.load.id, ...body, ...number, requestedBy: first.partyId };
    expect(await audits(w)).toEqual([
      { action: 'topup_end.propose', reason: expect.any(String), payload: { ...entry, status: 'awaiting_second_approval' } },
      { action: 'topup_end.approve', reason: expect.any(String), payload: { ...entry, status: 'approved' } },
    ]);
    // A repeat answers the same and writes nothing more.
    expect(await approve(w, p)).toMatchObject({ status: 'approved' });
    expect((await audits(w)).length).toBe(2);
    await everything(w);
    expect([await states(w), calls(w), await journals()]).toEqual([want, before, 0]);
  });

  it('an outcome that does not fit the attempt is 409, and nothing is written', async () => {
    for (const kind of ['refused', 'marked', 'absent'] as const) {
      const w = await world(kind);
      await dismiss(w);
      const before = await snapshot(w);
      await expect(propose(w, PAID), kind).rejects.toMatchObject(refused('no_submitted_attempt'));
      expect(await snapshot(w)).toEqual(before);
    }
  });

  it('a load whose payment came back: each case is resolved as its outcome says, and no payment by hand is recorded', async () => {
    const w = await world();
    await openCase(w);
    await comeBack(w);
    await expect(propose(w, HAND)).rejects.toMatchObject(refused('payment_returned'));
    const p = await propose(w, { outcome: 'payer_repaid' });
    await approve(w, p);
    expect(await states(w)).toEqual({ load: 'failed', loadCode: 'RETURNED', attempt: 'failed', attemptCode: 'NOT_PAID' });
    expect([await caseStatus(topUpCaseKey(w.load.id)), await caseStatus(returnedCaseKey(w.load.id))]).toEqual(['resolved', 'resolved']);
    await everything(w);
    expect(calls(w)).toBe(1);

    const paid = await world();
    await openCase(paid);
    await setCase(paid, 'investigating', null);
    await comeBack(paid);
    await end(paid, PAID);
    expect(await states(paid)).toEqual({ load: 'settled', attempt: 'settled' });
    expect([await caseStatus(topUpCaseKey(paid.load.id)), await caseStatus(returnedCaseKey(paid.load.id))]).toEqual(['resolved', 'open']);
    await everything(paid);
    expect([await states(paid), calls(paid), await journals()]).toEqual([{ load: 'settled', attempt: 'settled' }, 1, 0]);

    const none = await world('absent');
    await comeBack(none);
    await end(none, { outcome: 'payer_repaid' });
    expect([await states(none), await caseStatus(topUpCaseKey(none.load.id))]).toEqual([{ load: 'failed', loadCode: 'RETURNED', attempt: undefined }, undefined]);
  });

  it('a load for which a bank call can still start is 409: a case that is not there, open or resolved', async () => {
    for (const status of [undefined, 'open', 'investigating', 'resolved']) {
      const w = await world();
      if (status) {
        await openCase(w);
        await setCase(w, status);
      }
      const before = await snapshot(w);
      for (const body of [PAID, HAND, REPAID]) await expect(propose(w, body), String(status)).rejects.toMatchObject(refused('bank_call_may_start'));
      expect(await snapshot(w)).toEqual(before);
    }
  });

  it('a dismissal or a return is taken only once it has stood for OPEN_SETTLE_MS', async () => {
    const at = (ms: number) => new Date(NOW.getTime() + ms);
    for (const stop of [dismiss, comeBack]) {
      const w = await world();
      await stop(w);
      await expect(propose(w, PAID, first, at(OPEN_SETTLE_MS - 1))).rejects.toMatchObject(refused('too_soon'));
      await expect(propose(w, PAID, first, at(OPEN_SETTLE_MS))).resolves.toMatchObject({ status: 'awaiting_second_approval' });
    }
    // A dismissal that carries no time is not one that has stood.
    const w = await world();
    await dismiss(w, null);
    await expect(propose(w, PAID, first, later(365 * 86_400_000))).rejects.toMatchObject(refused('too_soon'));
    // Either of the two, once it has stood, is enough.
    const both = await world();
    await dismiss(both, at(3_600_000 - 1));
    await comeBack(both, NOW);
    await expect(propose(both, PAID)).resolves.toMatchObject({ status: 'awaiting_second_approval' });
    // And it is read again at the approval.
    const moved = await world();
    await dismiss(moved);
    const p = await propose(moved, PAID);
    await setCase(moved, 'dismissed', AT);
    await expect(approve(moved, p)).rejects.toMatchObject(refused('too_soon'));
    expect((await states(moved)).load).toBe('pending');
  });

  it('an attempt with a payment ref or a refusal of the bank stored is ended by the bank alone', async () => {
    const stores: [string, (transferId: string) => Promise<unknown>][] = [
      ['ref', (id) => linkRef(db, { entityType: PAYMENT_REF, entityId: id, provider: PROVIDER, externalId: `pay-${id}` })],
      ['refusal', (id) => putMarker(db, { kind: REJECTION_MARKER, subjectId: id, value: 'INSUFFICIENT_FUNDS' })],
    ];
    for (const [name, store] of stores) {
      const late = await world();
      await dismiss(late);
      const proposals = await propose(late, HAND);
      await store((await attempt(late))!.id);
      const before = await snapshot(late);
      await expect(approve(late, proposals), name).rejects.toMatchObject(refused('bank_answered'));
      expect([await snapshot(late), (await approvals.get(proposals.id))!.approvals], name).toEqual([before, 1]);
      const early = await world();
      await dismiss(early);
      await store((await attempt(early))!.id);
      for (const body of [PAID, HAND, REPAID]) await expect(propose(early, body), name).rejects.toMatchObject(refused('bank_answered'));
    }
    // The sweep reads the payment to its end as before.
    const slow = await world('absent');
    bank.pendingPayment(topUpKey(slow.load.id, 1));
    await run(slow);
    await dismiss(slow);
    await expect(propose(slow, HAND)).rejects.toMatchObject(refused('bank_answered'));
    expect((await run(slow, AT)).status).toBe('settled');
    await expect(propose(slow, HAND)).rejects.toMatchObject(refused('attempt_ended'));
  });

  it('a transfer under the attempt’s key that is not its own is left alone', async () => {
    const w = await world('marked');
    await new TransferService(db).create({ idempotencyKey: topUpKey(w.load.id, 1), kind: 'fee', amount: NET }, NOW);
    await dismiss(w);
    await expect(propose(w, REPAID)).rejects.toMatchObject(refused('key_conflict'));
    expect((await states(w)).attempt).toBe('created');
  });

  it('only a `pending` load on the per-diem rail of this market is taken', async () => {
    const w = await world();
    await dismiss(w);
    const p = await propose(w, PAID);
    await new TransferService(db).apply(w.load.id, 'fail', NOW);
    const before = await snapshot(w);
    await expect(approve(w, p)).rejects.toMatchObject(refused('not_pending'));
    expect([await snapshot(w), (await approvals.get(p.id))!.approvals]).toEqual([before, 1]);
    await expect(propose(w, PAID)).rejects.toMatchObject(refused('not_pending'));
    const purse = await new TransferService(db).create({ idempotencyKey: `load-${uuidv7()}`, kind: 'load', fromPartyId: w.party, toPartyId: w.party, amount: NET }, NOW);
    await expect(ends.propose(purse.id, PAID, `end-${uuidv7()}`, first, AT)).rejects.toMatchObject(refused('not_per_diem'));
    for (const id of [uuidv7(), 'nope', (await attempt(w))!.id]) await expect(ends.propose(id, PAID, `end-${uuidv7()}`, first, AT)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const il = await world();
    await dismiss(il);
    const us = new TopUpEnds({ db, approvals, audit: new AuditService(db), transfers: new TransferService(db, 'US') });
    await expect(us.propose(il.load.id, PAID, `end-${uuidv7()}`, first, AT)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('an attempt marked after the proposal is not ended by it', async () => {
    const w = await world('absent');
    await dismiss(w);
    const p = await propose(w, HAND);
    await putMarker(db, { kind: SEND_MARKER, subjectId: w.load.id, seq: 1, value: '2400:0123456789abcdef' });
    await expect(approve(w, p)).rejects.toMatchObject(refused('changed'));
    expect([await states(w), (await approvals.get(p.id))!.approvals]).toEqual([{ load: 'pending', attempt: undefined }, 1]);
  });

  it('two finance members: not one person twice, and no other role', async () => {
    const w = await world();
    await dismiss(w);
    for (const role of ['admin', 'ops', 'support', 'compliance']) await expect(propose(w, PAID, { ...first, role })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await audits(w)).toEqual([]);
    const p = await propose(w, PAID);
    await expect(approve(w, p, first)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(ends.reject(w.load.id, p.id, 'not there', first, AT)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(approve(w, p, { ...second, role: 'admin' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await states(w)).load).toBe('pending');
    await approve(w, p);
    await expect(approve(w, p, first)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(approve(w, p, { ...second, role: 'admin' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('one proposal is open per load; a replay writes nothing, a changed body under its key is refused, and an expired one is replaced', async () => {
    const w = await world();
    await dismiss(w);
    const p = await propose(w, HAND, first, AT, 'topup-end-key-1');
    expect(await propose(w, HAND, first, AT, 'topup-end-key-1')).toEqual(p);
    expect((await audits(w)).length).toBe(1);
    for (const [body, by] of [[{ ...HAND, reference: 'BNK 0000' }, first], [{ ...HAND, paidOn: '2026-12-29' }, first], [PAID, first], [HAND, second]] as const) {
      await expect(propose(w, body, by, AT, 'topup-end-key-1')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    }
    await expect(propose(w, PAID, second)).rejects.toMatchObject(refused('proposal_open'));
    const late = later(8 * 86_400_000);
    await expect(approve(w, p, second, late)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect([(await approvals.get(p.id))!.status, (await states(w)).load]).toEqual(['expired', 'pending']);
    const next = await propose(w, PAID, second, late);
    expect(next.id).not.toBe(p.id);
    await expect(approve(w, p, second, late)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await approve(w, next, first, late);
    expect((await states(w)).load).toBe('settled');
  });

  it('a rejection leaves the load and its case as they are, and another proposal may follow', async () => {
    const w = await world();
    await dismiss(w);
    const p = await propose(w, HAND);
    const before = await snapshot(w);
    for (const reason of ['', '  ', 'x'.repeat(501), 'paid to IL620108000000099999999']) await expect(ends.reject(w.load.id, p.id, reason, second, AT)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await ends.reject(w.load.id, p.id, 'not at the bank', second, AT)).toMatchObject({ status: 'rejected', loadState: 'pending' });
    expect(await snapshot(w)).toEqual({ ...before, audits: 2 });
    await expect(approve(w, p)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(propose(w, PAID)).resolves.toMatchObject({ status: 'awaiting_second_approval' });
    const other = await world();
    await dismiss(other);
    await expect(ends.approve(other.load.id, p.id, second, AT)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('T-2394: the case of a payment on a load whose payer was repaid holds `repaid`, when it opens and when it reopens; no other load’s does', async () => {
    const open = async (w: World, paymentId: string) => openPaidAfterFailureCase(db, (await new TransferService(db).get(w.load.id))!, 'ld-1', 'succeeded', [paymentId], AT);
    const row = async (w: World) => (await db.query<{ status: string; payload: Record<string, unknown> }>('select status, payload from ops.case where dedupe_key = $1', [paidAfterFailureKey(w.load.id)])).rows[0]!;

    // A load that came back: the approval has no reference and no day.
    const back = await world('absent');
    await comeBack(back);
    const p = await end(back, { outcome: 'payer_repaid' });
    await open(back, 'p:1');
    expect((await row(back)).payload['repaid']).toEqual({ approvalId: p.id });
    await db.query(`update ops.case set status = 'resolved' where dedupe_key = $1`, [paidAfterFailureKey(back.load.id)]);
    await open(back, 'p:2');
    expect(await row(back)).toMatchObject({ status: 'open', payload: { paymentIds: ['p:1', 'p:2'], repaid: { approvalId: p.id } } });

    // Another outcome, and a load that no one ended, though each has failed.
    const byHand = await world('absent');
    await dismiss(byHand);
    await end(byHand, HAND);
    const plain = await world('absent');
    await db.query(`update ops.transfer set state = 'failed', failure_code = 'RETURNED' where id = any($1::uuid[])`, [[byHand.load.id, plain.load.id]]);
    for (const w of [byHand, plain]) {
      await open(w, 'p:1');
      expect((await row(w)).payload).not.toHaveProperty('repaid');
    }
  });

  it('a proposal is checked for shape: the outcome, a reference that is no account number, and the day', async () => {
    const w = await world();
    await dismiss(w);
    const bad: unknown[] = [
      null, {}, { outcome: 'paid', reference: 'A1', paidOn: DAY }, { ...PAID, extra: 1 },
      { outcome: 'topup_paid' }, { outcome: 'paid_by_hand', reference: 'A1' }, { outcome: 'payer_repaid' }, { outcome: 'payer_repaid', paidOn: DAY }, { outcome: 'payer_repaid', reference: 'A1' },
      { ...PAID, reference: ' ' }, { ...PAID, reference: '...' }, { ...PAID, reference: 'a'.repeat(65) }, { ...PAID, reference: 'a@b' },
      { ...PAID, reference: 'IL62 0108 0000 0009 9999 999' }, { ...PAID, reference: '4111 1111 1111 1111' },
      { ...PAID, paidOn: '2026-13-01' }, { ...PAID, paidOn: 'yesterday' }, { ...PAID, paidOn: '2026-12-27' }, { ...PAID, paidOn: '2026-12-29' },
    ];
    for (const body of bad) await expect(propose(w, body), JSON.stringify(body)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await audits(w)).toEqual([]);
  });
});
