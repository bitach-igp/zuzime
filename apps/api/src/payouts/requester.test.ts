// T-2026 (REQ-PO-002, REQ-INS-004): an institution's payout keeps the person who asked for it, and every payout goes to the bank only while the
// checks of its request still hold: the requester is under no account recovery hold and, for an institution's, is still its finance staff and its
// KYB decision opens payouts. One already sent is followed as before. A process here stops right after one of its writes.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { money, toWire, uuidv7 } from '@zuz/domain';
import { PayoutError, type PayoutPort, type PayoutSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { ApprovalService } from '../approvals/service.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb, verifiedPayoutAccount } from '../test-institution.ts';
import { TransferService } from '../transfers/service.ts';
import { COOL_OFF_MS, PayoutService, runPayout, type PayoutInput, type PayoutSource } from './service.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const IBAN = 'IL620108000000099999999';
const OTHER_IBAN = 'IL070108000000012345678';
const FUNDS = 2_000_000n;
/** One approver, no cool-off needed once the payee is known. */
const SMALL = 100_000n;
/** To a new payee this cools off; one approver. */
const COOLS = 300_000n;
/** Needs a second finance member. */
const BIG = 600_000n;

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
let now = new Date('2026-12-01T09:00:00Z');
let on = true;
let seq = 0;
const flags: FeatureFlags = { isOn: (key) => key !== 'payouts.nium' || on, keys: () => ['payouts.nium'] };
const advance = (ms: number) => void (now = new Date(now.getTime() + ms));
const sim = () => host.simulators.payout as PayoutSimulator;
const rows = async <T,>(sql: string, args: unknown[]) => (await db.query<T>(sql, args)).rows;

/** The calls of the rail, by key. */
let asked: string[] = [];

/** One process: with `stopAfter`, it stops right after its n-th write. */
function service(stopAfter = 0): { payouts: PayoutService; stopped: () => boolean } {
  let writes = 0;
  let stopped = false;
  const step = async <T,>(writing: boolean, go: () => Promise<T>): Promise<T> => {
    if (stopped) throw new Error('process stopped');
    const out = await go();
    if (writing && (writes += 1) === stopAfter) {
      stopped = true;
      throw new Error('process stopped');
    }
    return out;
  };
  const base: Database = { query: (t, p) => step(/^\s*(insert|update)/i.test(t), () => db.query(t, p)), transaction: (fn) => step(true, () => db.transaction(fn)) };
  const s = app.services;
  const rail = sim();
  const port: PayoutPort = { validatePayee: (i) => rail.validatePayee(i), getPayout: (i) => rail.getPayout(i), parseWebhook: (h, b) => rail.parseWebhook(h, b), createPayout: (i, k) => step(true, () => rail.createPayout(i, k)) };
  const ledger = new PostgresLedger(base);
  const noticeGate = { send: ((...a) => (stopped ? Promise.reject(new Error('process stopped')) : s.noticeGate.send(...a))) as typeof s.noticeGate.send };
  return { stopped: () => stopped, payouts: new PayoutService({ db: base, port, ledger, accounts: new AccountService(base, ledger), transfers: new TransferService(base, 'IL'), approvals: new ApprovalService(base), noticeGate, flags, provider: 'simulator', kyb: s.kybGate, payoutAccounts: s.payoutAccounts, identity: s.identity, staffOf: s.staffOf }) };
}

type Block = 'recovery_hold' | 'not_finance_staff' | 'kyb_closed' | 'account_changed';
const BLOCKS: Block[] = ['recovery_hold', 'not_finance_staff', 'kyb_closed', 'account_changed'];
const restrict = (partyId: string, ms: number) => app.services.identity.setRestriction(partyId, new Date(now.getTime() + ms).toISOString(), 'otp_recovery');

/** A payer with money: an institution with two finance members, or a member; and the one payout asked for. */
async function start(minor = SMALL, o: { member?: boolean; known?: boolean } = { known: true }) {
  const party = uuidv7();
  const [a, b] = [uuidv7(), uuidv7()];
  const key = `t2026-${++seq}-payout`;
  const accounts = app.services.accounts;
  if (!o.member) {
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [party]);
    await decideKyb(db, party);
    await verifiedPayoutAccount(db, party, IBAN, 'Yeshivat Example');
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $3, 'finance'), ($2, $3, 'finance')`, [a, b, party]);
  }
  const own = o.member ? await accounts.memberAccount(party, 'wallet', 'ILS') : await accounts.institutionAccount(party, 'ILS');
  const partner = await accounts.systemAccount('partner_settlement', 'ILS');
  await app.services.ledger.post({ idempotencyKey: `t2026-fund-${party}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'ILS', amountMinor: FUNDS }, { accountId: own, currency: 'ILS', amountMinor: -FUNDS }] });
  const payeeId = uuidv7();
  await db.query(`insert into ops.payee (id, party_id, iban, iban_last4, name, bank_code, validated_at, created_at, first_settled_at) values ($1, $2, $3, '9999', 'Yeshivat Example', null, $4, $4, $5)`, [payeeId, party, IBAN, now, o.known ? now : null]);
  const source = (who: string): PayoutSource => (o.member ? { kind: 'member' } : { kind: 'institution', requestedBy: who, requesterRole: 'finance' });
  const amount = money(minor, 'ILS');
  const body = { payee: { iban: IBAN, name: 'Yeshivat Example' }, amount: toWire(amount), reference: 'roof' };
  const input = (who = a): PayoutInput => ({ partyId: party, source: source(who), payeeId, payee: { iban: IBAN, name: 'Yeshivat Example' }, amount, reference: 'roof' });
  const row = () => app.services.transfers.byKey(key);
  const live = async () => (await row())!;
  const requester = o.member ? party : a;
  const p = {
    party, a, b, key, amount, input, row, live, payeeId,
    ask: (who = a, s = service()) => s.payouts.request(party, body, key, now, source(who)),
    /** The worker's sweep, for this payout alone. */
    sweep: async () => {
      const s = service();
      const [t] = (await s.payouts.resumable(now, 100_000)).filter((x) => x.idempotencyKey === key);
      return t && s.payouts.resume(t, now);
    },
    decide: async (who: string, decision: 'approve' | 'reject' = 'approve') => service().payouts.decide((await live()).id, party, { partyId: who, role: 'finance' }, decision, now, decision === 'reject' ? 'no' : undefined),
    /** Takes the check away from the requester (or the institution) and gives it back. */
    block: async (kind: Block) => {
      if (kind === 'recovery_hold') await restrict(requester, 30 * DAY);
      else if (kind === 'not_finance_staff') await db.query(`update org.staff set role = 'admin' where party_id = $1`, [a]);
      else if (kind === 'account_changed') await verifiedPayoutAccount(db, party, OTHER_IBAN, 'Yeshivat Example');
      else await decideKyb(db, party, 'rejected');
    },
    unblock: async (kind: Block) => {
      if (kind === 'recovery_hold') await restrict(requester, -MIN);
      else if (kind === 'not_finance_staff') await db.query(`update org.staff set role = 'finance' where party_id = $1`, [a]);
      else if (kind === 'account_changed') await verifiedPayoutAccount(db, party, IBAN, 'Yeshivat Example');
      else await decideKyb(db, party);
    },
    request: async () => app.services.approvals.find('payout', (await live()).id),
    decisions: async () => (await rows<{ decided_by: string }>('select d.decided_by from ops.approval_decision d join ops.approval_request r on r.id = d.request_id where r.subject = $1 order by d.at, d.decided_by', [(await live()).id])).map((r) => r.decided_by),
    journals: async () => (await rows<{ k: string }>(`select substr(idempotency_key, length($1) + 2) as k from ledger.journal where transfer_id = (select id from ops.transfer where idempotency_key = $1) order by k`, [key])).map((r) => r.k),
    balances: async () => Object.fromEntries((await rows<{ type: string; b: string }>(`select a.type::text as type, b.balance_minor::text as b from ledger.account a join ops.account_balance b on b.account_id = a.id where a.owner_party_id = $1 and b.balance_minor <> 0`, [party])).map((r) => [r.type, -BigInt(r.b)])),
    cases: async () => (await rows<{ payload: Record<string, unknown> }>(`select payload from ops.case where kind = 'payout_outcome_unknown' and payload->>'transferId' = $1`, [(await live()).id])).map((r) => r.payload),
    asked: () => asked.filter((k) => k === key).length,
  };
  return p;
}
type Payout = Awaited<ReturnType<typeof start>>;

/** Runs A's request in a process that stops after the first write after which `when` holds. */
async function stopWhen(make: () => Promise<Payout>, when: (p: Payout) => Promise<boolean>): Promise<Payout> {
  for (let n = 1; n < 20; n += 1) {
    const p = await make();
    const s = service(n);
    await p.ask(p.a, s).catch(() => undefined);
    if (!s.stopped()) break;
    if ((await p.row()) && (await when(p))) return p;
  }
  throw new Error('no such stop');
}
/** The requester's approval is recorded and nothing is posted: ready to send. */
const unsent = (minor = SMALL, member = false) => stopWhen(() => start(minor, { member, known: true }), async (p) => (await p.request())?.approvals === 1 && (await p.journals()).length === 0);

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags });
  const create = sim().createPayout.bind(sim());
  vi.spyOn(sim(), 'createPayout').mockImplementation((i, k) => (asked.push(k), create(i, k)));
}, 60_000);
afterAll(async () => db.close());
beforeEach(() => {
  on = true;
  asked = [];
});

describe('the person who asked stays the requester (T-2026, TST-INS-004)', () => {
  it('stopped at any write before the approval request: a second finance member repeats under the key, the requester stays the first, and only the second can approve', async () => {
    let stops = 0;
    for (let n = 1; n < 20; n += 1) {
      const p = await start(BIG);
      const s = service(n);
      await p.ask(p.a, s).catch(() => undefined);
      if (!(await p.row())) continue;
      if (await p.request()) break;
      stops += 1;
      expect(await p.ask(p.b)).toMatchObject({ state: 'awaiting_second_approval' });
      expect(await p.request()).toMatchObject({ requestedBy: p.a, approvals: 1 });
      await expect(p.decide(p.a)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await p.decide(p.b)).toMatchObject({ idempotencyKey: p.key });
      expect([p.asked(), await p.journals()], `stopped after write ${n}`).toEqual([1, ['reserve', 'settle']]);
    }
    // Among them, the stop right after the write that creates the transfer.
    expect(stops).toBeGreaterThanOrEqual(2);
  }, 60_000);

  it('the sweep alone goes on with one stopped right after its transfer was written, under the recorded name', async () => {
    const p = await stopWhen(() => start(BIG), async () => true);
    expect(await p.request()).toBeUndefined();
    advance(6 * MIN);
    expect(await p.sweep()).toMatchObject({ waiting: 'approval' });
    expect(await p.request()).toMatchObject({ requestedBy: p.a, approvals: 1 });
  });

  it('a run that carries another person\'s name, as the loser of two requests under one key does, records that person nowhere', async () => {
    const p = await stopWhen(() => start(BIG), async (q) => !(await q.request()));
    await runPayout(service().payouts, p.input(p.b), p.key, now);
    expect(await p.request()).toMatchObject({ requestedBy: p.a, approvals: 1 });
    expect(await p.decisions()).toEqual([p.a]);
  });

  it('for a payout with only the approval request\'s requester, that person stands for it', async () => {
    const p = await start(SMALL);
    const t = await app.services.transfers.create({ idempotencyKey: p.key, kind: 'payout', fromPartyId: p.party, amount: p.amount, note: 'roof' }, now);
    await putMarker(db, { kind: 'payout_payee', subjectId: t.id, value: p.payeeId });
    await app.services.approvals.request({ kind: 'payout', subject: t.id, scope: p.party, requestedBy: { partyId: p.a, role: 'finance' }, amount: p.amount }, now);
    await p.block('not_finance_staff');
    advance(6 * MIN);
    expect(await p.sweep()).toMatchObject({ waiting: 'not_allowed' });
    await p.unblock('not_finance_staff');
    await p.sweep();
    expect(p.asked()).toBe(1);
  });

  it('a payout with no requester recorded does not go on: a repeat answers it as it stands, and the sweep ends it after a day with no money moved', async () => {
    const p = await start(BIG);
    const t = await app.services.transfers.create({ idempotencyKey: p.key, kind: 'payout', fromPartyId: p.party, amount: p.amount, note: 'roof' }, now);
    await putMarker(db, { kind: 'payout_payee', subjectId: t.id, value: p.payeeId });
    const untouched = async () => expect([await p.request(), await p.journals(), p.asked(), await p.balances()]).toEqual([undefined, [], 0, { institution_master: FUNDS }]);
    expect(await p.ask(p.b)).toMatchObject({ id: t.id, state: 'awaiting_second_approval' });
    expect(await runPayout(service().payouts, p.input(p.b), p.key, now)).toMatchObject({ waiting: 'not_allowed', transfer: { id: t.id, state: 'created' } });
    await untouched();
    advance(23 * HOUR);
    expect(await p.sweep()).toMatchObject({ waiting: 'not_allowed', transfer: { state: 'created' } });
    await untouched();
    advance(HOUR);
    expect(await p.sweep()).toMatchObject({ transfer: { state: 'failed', failureCode: 'PAYOUT_FAILED' } });
    await untouched();
    expect([await p.cases(), await p.sweep()]).toEqual([[], undefined]);
  });
});

describe('an approval reads payouts.nium (T-2026, TST-PO-002)', () => {
  it('with the flag off an approval is FEATURE_OFF and records nothing; a rejection works', async () => {
    const [p, q] = [await start(BIG), await start(BIG)];
    for (const x of [p, q]) await x.ask();
    on = false;
    await expect(p.decide(p.b)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    expect([await p.decisions(), (await p.request())!.status, await p.journals()]).toEqual([[p.a], 'awaiting_second_approval', ['reserve']]);
    expect(await q.decide(q.b, 'reject')).toMatchObject({ state: 'failed', failureCode: 'REJECTED' });
    on = true;
    await p.decide(p.b);
    expect(p.asked()).toBe(1);
  });
});

describe('a payout is sent only while the checks of its request hold (T-2026, TST-PO-002, TST-INS-004)', () => {
  /** After the block is lifted, the sweep alone sends it, once. */
  const sentOnce = async (p: Payout) => {
    advance(6 * MIN);
    await p.sweep();
    await p.sweep();
    expect([p.asked(), (await p.journals()).filter((k) => k === 'settle')]).toEqual([1, ['settle']]);
    expect((await p.live()).journalId).toBeDefined();
  };

  it.each(BLOCKS)('%s: a repeat of the request sends nothing, nor does the sweep; once it holds again the sweep sends it once', async (kind) => {
    const p = await unsent();
    await p.block(kind);
    // The repeat is a second finance member's: the checks are the requester's. A closed KYB refuses the repeat itself.
    if (kind === 'kyb_closed') await expect(p.ask(p.b)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    else expect(await p.ask(p.b)).toMatchObject({ id: (await p.live()).id });
    advance(6 * MIN);
    expect(await p.sweep()).toMatchObject({ waiting: 'not_allowed' });
    expect([p.asked(), await p.journals(), await p.balances(), await p.cases()]).toEqual([0, [], { institution_master: FUNDS }, []]);
    await p.unblock(kind);
    await sentOnce(p);
  });

  it.each(BLOCKS)('%s: an approval is recorded and sends nothing; once it holds again the sweep sends it once', async (kind) => {
    const p = await start(BIG);
    await p.ask();
    await p.block(kind);
    expect(await p.decide(p.b)).toMatchObject({ state: 'created' });
    advance(6 * MIN);
    expect(await p.sweep()).toMatchObject({ waiting: 'not_allowed' });
    expect([(await p.request())!.status, p.asked(), await p.journals()]).toEqual(['approved', 0, ['reserve']]);
    await p.unblock(kind);
    await sentOnce(p);
  });

  it.each(BLOCKS)('%s: the end of a cool-off sends nothing; once it holds again the sweep sends it once', async (kind) => {
    const p = await start(COOLS, {});
    await p.ask();
    await p.block(kind);
    advance(COOL_OFF_MS);
    expect(await p.sweep()).toMatchObject({ waiting: 'not_allowed' });
    expect([p.asked(), await p.journals()]).toEqual([0, ['reserve']]);
    await p.unblock(kind);
    await sentOnce(p);
  });

  it('a member under a recovery hold: a payout past its cool-off stays cancellable and unsent, and goes once the hold ends', async () => {
    const [p, q] = [await start(COOLS, { member: true }), await start(COOLS, { member: true })];
    for (const x of [p, q]) {
      await x.ask();
      await x.block('recovery_hold');
    }
    advance(COOL_OFF_MS);
    for (const x of [p, q]) {
      expect(await x.sweep()).toMatchObject({ waiting: 'not_allowed', transfer: { state: 'pending_hold' } });
      expect(await x.ask()).toMatchObject({ state: 'cooling_off' });
      expect([x.asked(), await x.journals()]).toEqual([0, ['reserve']]);
    }
    expect(await service().payouts.cancel((await q.live()).id, q.party, now)).toMatchObject({ state: 'cancelled' });
    expect(await q.balances()).toEqual({ wallet: FUNDS });
    await p.unblock('recovery_hold');
    await sentOnce(p);
  });

  it.each([true, false])('one with nothing set aside ends after a day while the check does not hold, with no money moved (member: %s)', async (member) => {
    const p = await unsent(SMALL, member);
    await p.block('recovery_hold');
    advance(23 * HOUR);
    expect(await p.sweep()).toMatchObject({ waiting: 'not_allowed' });
    advance(HOUR);
    expect(await p.sweep()).toMatchObject({ transfer: { state: 'failed', failureCode: 'PAYOUT_FAILED' } });
    expect([p.asked(), await p.journals(), await p.cases(), await p.balances()]).toEqual([0, [], [], member ? { wallet: FUNDS } : { institution_master: FUNDS }]);
  });

  it('one that waits for its second person ends by the approval\'s expiry, with no case', async () => {
    const p = await start(BIG);
    await p.ask();
    await p.block('not_finance_staff');
    advance(8 * DAY);
    expect(await p.sweep()).toMatchObject({ transfer: { state: 'failed', failureCode: 'APPROVAL_EXPIRED' } });
    expect([p.asked(), await p.cases(), await p.balances()]).toEqual([0, [], { institution_master: FUNDS }]);
  });

  it('one that still waits for its second person with nothing set aside is not ended by the day', async () => {
    const p = await stopWhen(() => start(BIG, {}), async (q) => (await q.live()).state === 'submitted' && (await q.journals()).length === 0);
    await p.block('not_finance_staff');
    advance(25 * HOUR);
    expect(await p.sweep()).toMatchObject({ transfer: { state: 'pending_hold' } });
    expect(await p.journals()).toEqual(['reserve']);
  });

  // A changed account keeps an unanswered one from being asked again (T-2102, below).
  it.each(BLOCKS.filter((k) => k !== 'account_changed'))('%s: a payout already sent is followed and finished as before', async (kind) => {
    // One the rail answered, and one whose journal is posted and whose call had no answer.
    const answered = await start(SMALL);
    await answered.ask();
    const lost = await unsent();
    const rail = vi.mocked(sim().createPayout);
    const real = rail.getMockImplementation()!;
    rail.mockImplementationOnce(async (_i, k) => {
      asked.push(k);
      throw new PayoutError('PROVIDER_UNAVAILABLE', 'timeout');
    });
    await expect(lost.ask()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    rail.mockImplementation(real);
    for (const p of [answered, lost]) await p.block(kind);
    advance(6 * MIN);
    await lost.sweep();
    expect([lost.asked(), (await lost.live()).journalId]).toEqual([2, expect.any(String)]);
    const [ref] = await rows<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'transfer' and entity_id = $1`, [(await answered.live()).id]);
    await service().payouts.answer(await answered.live(), { payoutId: ref!.external_id, status: 'settled' }, now);
    expect((await answered.live()).state).toBe('settled');
    expect([await answered.cases(), await lost.cases()]).toEqual([[], []]);
  });
});

describe('one that waits for a check with money set aside goes to a person once (T-2026, TST-PO-002)', () => {
  it.each(BLOCKS)('%s: nothing at 23 hours, one case at 24 naming the check, none later, and no money moved', async (kind) => {
    const p = await start(BIG);
    await p.ask();
    await p.block(kind);
    await p.decide(p.b);
    advance(23 * HOUR);
    await p.sweep();
    expect(await p.cases()).toEqual([]);
    advance(HOUR);
    expect(await p.sweep()).toMatchObject({ waiting: 'not_allowed' });
    const one = [{ reason: 'not_allowed', check: kind, transferId: (await p.live()).id, amount: { minor: '600000', currency: 'ILS' }, provider: 'simulator', runbook: 'RUN-01', summary: 'A payout for a person to check (not allowed)' }];
    expect(await p.cases()).toEqual(one);
    advance(DAY);
    await p.sweep();
    expect(await p.cases()).toEqual(one);
    expect([await p.journals(), p.asked(), (await p.live()).state, await p.balances()]).toEqual([['reserve'], 0, 'created', { institution_master: FUNDS - BIG, payout_reserve: BIG }]);
    // It still goes once the check holds, and is not held for the case.
    await p.unblock(kind);
    await p.sweep();
    expect([p.asked(), await p.journals()]).toEqual([1, ['reserve', 'settle']]);
  });

  it('its case stands beside one opened later for another reason', async () => {
    const p = await start(BIG);
    await p.ask();
    await p.block('kyb_closed');
    await p.decide(p.b);
    advance(DAY);
    await p.sweep();
    await p.unblock('kyb_closed');
    vi.mocked(sim().createPayout).mockRejectedValueOnce(new PayoutError('PROVIDER_UNAVAILABLE', 'timeout')).mockRejectedValueOnce(new PayoutError('PROVIDER_UNAVAILABLE', 'timeout'));
    await expect(p.sweep()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    advance(31 * MIN);
    await expect(p.sweep()).resolves.toMatchObject({ waiting: 'review' });
    expect((await p.cases()).map((c) => c['reason']).sort()).toEqual(['no_answer', 'not_allowed']);
  });
});

/** A later payout account record that no second compliance member has approved yet. */
const waitingAccount = (party: string, iban: string) =>
  db.query(`insert into org.payout_account (id, institution_id, idempotency_key, currency, iban, holder_name, evidence_ref, recorded_by, recorded_at) values ($1, $2, $3, 'ILS', $4, 'Yeshivat Example', 'test fixture', $5, now())`, [uuidv7(), party, `t2102-${uuidv7()}`, iban, uuidv7()]);
const attempts = async (p: Payout) => (await rows<{ n: number }>(`select count(*)::int as n from ops.workflow_marker where kind = 'payout_attempt' and subject_id = $1`, [(await p.live()).id]))[0]!.n;

describe('an institution payout goes only to the account verified when it is sent (T-2102, TST-INS-012)', () => {
  it.each([IBAN, OTHER_IBAN])('nothing is sent while a later account record waits for its second approval (%s)', async (iban) => {
    const p = await unsent();
    await waitingAccount(p.party, iban);
    advance(6 * MIN);
    expect(await p.sweep()).toMatchObject({ waiting: 'not_allowed', blocked: 'account_changed' });
    expect([p.asked(), await p.journals(), await p.balances()]).toEqual([0, [], { institution_master: FUNDS }]);
  });

  it('one with nothing set aside ends after a day while another account is verified, with no money moved', async () => {
    const p = await unsent();
    await p.block('account_changed');
    advance(24 * HOUR);
    expect(await p.sweep()).toMatchObject({ transfer: { state: 'failed', failureCode: 'PAYOUT_FAILED' } });
    expect([p.asked(), await p.journals(), await p.balances()]).toEqual([0, [], { institution_master: FUNDS }]);
  });
});

/** Asked once, with no usable answer: no reference is recorded. */
async function unanswered(minor = SMALL): Promise<Payout> {
  const p = await unsent(minor);
  vi.mocked(sim().createPayout).mockImplementationOnce(async (_i, k) => {
    asked.push(k);
    throw new PayoutError('PROVIDER_UNAVAILABLE', 'timeout');
  });
  await expect(p.ask()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  return p;
}

describe('the account is read again before each call of the rail, and a payout with no reference goes only to the verified one (T-2102, TST-INS-012)', () => {
  const changes = { replaced: (p: Payout) => p.block('account_changed'), waiting: (p: Payout) => waitingAccount(p.party, OTHER_IBAN) };

  it.each(['replaced', 'waiting'] as const)('account %s: the sweep and a repeat hold it for a person, with nothing asked again and nothing returned', async (change) => {
    for (const again of ['sweep', 'ask'] as const) {
      const p = await unanswered();
      await changes[change](p);
      advance(6 * MIN);
      if (again === 'sweep') expect(await p.sweep()).toMatchObject({ waiting: 'review' });
      else expect(await p.ask(p.b)).toMatchObject({ state: 'processing', beingChecked: true });
      expect(await p.cases()).toMatchObject([{ reason: 'account_changed' }]);
      // Held: it is not asked again, also once the account is verified again.
      await p.unblock('account_changed');
      advance(6 * MIN);
      await p.sweep();
      await p.ask(p.b);
      expect([p.asked(), await p.journals(), (await p.live()).state, await p.balances()]).toEqual([1, ['settle'], 'submitted', { institution_master: FUNDS - SMALL }]);
    }
  });

  it('with its money taken from the reserve, it is held the same way', async () => {
    const p = await start(BIG);
    await p.ask();
    vi.mocked(sim().createPayout).mockImplementationOnce(async (_i, k) => {
      asked.push(k);
      throw new PayoutError('PROVIDER_UNAVAILABLE', 'timeout');
    });
    await expect(p.decide(p.b)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await p.block('account_changed');
    advance(6 * MIN);
    expect(await p.sweep()).toMatchObject({ waiting: 'review' });
    expect([p.asked(), await p.journals(), await p.balances()]).toEqual([1, ['reserve', 'settle'], { institution_master: FUNDS - BIG }]);
  });

  it('an account replaced after the checks and before the call: the rail is not asked, and a person looks at it', async () => {
    const p = await unsent();
    advance(6 * MIN);
    // The read of the journal's provider comes after the checks and the journal, before the call.
    const query = db.query.bind(db);
    let ran = false;
    const spy = vi.spyOn(db, 'query').mockImplementation(async (t: string, args?: readonly unknown[]) => {
      if (!ran && t.includes(`metadata->>'provider'`)) {
        ran = true;
        await p.block('account_changed');
      }
      return query(t, args);
    });
    try {
      expect(await p.sweep()).toMatchObject({ waiting: 'review' });
    } finally {
      spy.mockRestore();
    }
    expect([ran, p.asked(), await p.journals(), await p.balances()]).toEqual([true, 0, ['settle'], { institution_master: FUNDS - SMALL }]);
    expect(await p.cases()).toMatchObject([{ reason: 'account_changed' }]);
  });

  it('one with a reference is followed and finished as before', async () => {
    const p = await start(SMALL);
    await p.ask();
    await p.block('account_changed');
    advance(6 * MIN);
    await p.sweep();
    const [ref] = await rows<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'transfer' and entity_id = $1`, [(await p.live()).id]);
    await service().payouts.answer(await p.live(), { payoutId: ref!.external_id, status: 'settled' }, now);
    expect([(await p.live()).state, p.asked(), await p.cases()]).toEqual(['settled', 1, []]);
  });
});

/** The payout journal is posted and the rail has not been asked: a run stopped between the two. */
const posted = (minor = SMALL, member = false) =>
  stopWhen(() => start(minor, { member, known: true }), async (p) => (await p.journals()).includes('settle') && (await attempts(p)) === 0);

describe('a posted payout the rail was never asked for goes only after the checks and the flag (T-2102, TST-PO-002)', () => {
  const sentOnce = async (p: Payout) => {
    advance(6 * MIN);
    await p.sweep();
    await p.sweep();
    expect([p.asked(), (await p.journals()).filter((k) => k === 'settle')]).toEqual([1, ['settle']]);
  };

  it.each(BLOCKS)('%s: the sweep and a repeat send nothing while it does not hold, then it goes once', async (kind) => {
    const p = await posted();
    await p.block(kind);
    if (kind === 'kyb_closed') await expect(p.ask(p.b)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    else await p.ask(p.b);
    advance(6 * MIN);
    expect(await p.sweep()).toMatchObject({ waiting: 'not_allowed', blocked: kind });
    expect([p.asked(), await p.journals()]).toEqual([0, ['settle']]);
    await p.unblock(kind);
    await sentOnce(p);
  });

  it.each([true, false])('with payouts.nium off it waits; with it on it goes once (member: %s)', async (member) => {
    const p = await posted(SMALL, member);
    on = false;
    advance(6 * MIN);
    expect(await p.sweep()).toMatchObject({ waiting: 'switched_off' });
    expect([p.asked(), await p.journals()]).toEqual([0, ['settle']]);
    on = true;
    await sentOnce(p);
  });

  it('one that waits for a check a day after its journal, with no reserve, goes to a person once', async () => {
    const p = await posted();
    await p.block('account_changed');
    advance(23 * HOUR);
    await p.sweep();
    expect(await p.cases()).toEqual([]);
    advance(HOUR);
    await p.sweep();
    await p.sweep();
    expect(await p.cases()).toMatchObject([{ reason: 'not_allowed', check: 'account_changed' }]);
    expect([p.asked(), await p.journals()]).toEqual([0, ['settle']]);
  });
});

describe('the case of a payout not allowed, and one with no requester (T-2102, TST-PO-002)', () => {
  /** Runs `during` at the read of the journal's provider, the last one before the case takes the payout's row. */
  const beforeTheCase = async (during: () => Promise<unknown>, turn: () => Promise<unknown>) => {
    const query = db.query.bind(db);
    let ran = false;
    const spy = vi.spyOn(db, 'query').mockImplementation(async (t: string, args?: readonly unknown[]) => {
      if (!ran && t.includes(`metadata->>'provider'`)) {
        ran = true;
        await during();
      }
      return query(t, args);
    });
    try {
      await turn();
    } finally {
      spy.mockRestore();
    }
    expect(ran).toBe(true);
  };

  it('no case is opened for a payout another run sent before the case took the row', async () => {
    const p = await start(BIG);
    await p.ask();
    await p.block('not_finance_staff');
    await p.decide(p.b);
    advance(DAY);
    await beforeTheCase(async () => {
      await p.unblock('not_finance_staff');
      await service().payouts.resume(await p.live(), now);
    }, p.sweep);
    expect([p.asked(), await p.journals()]).toEqual([1, ['reserve', 'settle']]);
    expect(await p.cases()).toEqual([]);
  });

  it('no case is opened for a payout whose money went back before the case took the row', async () => {
    const p = await start(COOLS, { member: true });
    await p.ask();
    await p.block('recovery_hold');
    advance(COOL_OFF_MS);
    // The member's cancel stops once the reserve is back, before the state is recorded.
    await beforeTheCase(async () => service(1).payouts.cancel((await p.live()).id, p.party, now).catch(() => undefined), p.sweep);
    expect([await p.journals(), (await p.live()).state]).toEqual([['reserve', 'unreserve'], 'pending_hold']);
    expect(await p.cases()).toEqual([]);
  });

  /** A payout with no requester recorded, cooling off. */
  const nobodys = async () => {
    const p = await start(BIG);
    const t = await app.services.transfers.create({ idempotencyKey: p.key, kind: 'payout', fromPartyId: p.party, amount: p.amount, note: 'roof' }, now);
    await putMarker(db, { kind: 'payout_payee', subjectId: t.id, value: p.payeeId });
    const held = await service().payouts.coolOff(t, now);
    return { p, held };
  };

  it('with its money set aside it goes to a person once, a day after that, and no money moves', async () => {
    const { p, held } = await nobodys();
    await service().payouts.reserve(held, p.input(), now);
    advance(23 * HOUR);
    await p.sweep();
    expect(await p.cases()).toEqual([]);
    advance(HOUR);
    expect(await p.sweep()).toMatchObject({ waiting: 'not_allowed' });
    await p.sweep();
    expect(await p.cases()).toMatchObject([{ reason: 'not_allowed', check: 'no_requester' }]);
    expect([p.asked(), await p.journals(), await p.balances()]).toEqual([0, ['reserve'], { institution_master: FUNDS - BIG, payout_reserve: BIG }]);
  });

  it('cooling off with nothing set aside it ends after a day, with no money moved', async () => {
    const { p } = await nobodys();
    advance(24 * HOUR);
    expect(await p.sweep()).toMatchObject({ transfer: { state: 'failed', failureCode: 'PAYOUT_FAILED' } });
    expect([p.asked(), await p.journals(), await p.cases(), await p.balances()]).toEqual([0, [], [], { institution_master: FUNDS }]);
  });
});

describe('the requester\'s own approval of an institution\'s payout is written only while they still may (T-2166, TST-PO-002, TST-INS-011)', () => {
  /** What can stop holding between the request and its approval: how it is taken and given back, the check that names it and the refusal. */
  const LOSSES = ['inactive_row', 'other_institution', 'lost_role', 'kyb_not_approved', 'institution_on_hold', 'recovery_hold', 'account_changed'] as const;
  type Loss = (typeof LOSSES)[number];
  const SAID: Record<Loss, [Block, string]> = {
    inactive_row: ['not_finance_staff', 'FORBIDDEN'],
    other_institution: ['not_finance_staff', 'FORBIDDEN'],
    lost_role: ['not_finance_staff', 'FORBIDDEN'],
    kyb_not_approved: ['kyb_closed', 'FEATURE_OFF'],
    institution_on_hold: ['kyb_closed', 'FEATURE_OFF'],
    recovery_hold: ['recovery_hold', 'RECOVERY_HOLD'],
    account_changed: ['account_changed', 'IDEMPOTENCY_CONFLICT'],
  };
  const lose = async (p: Payout, loss: Loss): Promise<void> => {
    if (loss === 'inactive_row') await db.query('update org.staff set active = false where party_id = $1', [p.a]);
    else if (loss === 'other_institution') {
      const other = uuidv7();
      await db.query(`insert into org.institution (id, name, market) values ($1, 'Another Yeshiva', 'IL')`, [other]);
      await db.query('update org.staff set institution_id = $2 where party_id = $1', [p.a, other]);
    } else if (loss === 'institution_on_hold') {
      await db.query(`insert into org.kyb_check (id, institution_id, kind, result, provider, evidence_ref, checked_at) values ($1, $2, 'sanctions', 'hit', 'compliance', 'test fixture', $3)`, [uuidv7(), p.party, now]);
    } else await p.block(loss === 'lost_role' ? 'not_finance_staff' : loss === 'kyb_not_approved' ? 'kyb_closed' : loss);
  };
  const giveBack = async (p: Payout, loss: Loss): Promise<void> => {
    if (loss === 'inactive_row') await db.query('update org.staff set active = true where party_id = $1', [p.a]);
    else if (loss === 'other_institution') await db.query('update org.staff set institution_id = $2 where party_id = $1', [p.a, p.party]);
    else if (loss === 'institution_on_hold') {
      const [hit] = await rows<{ id: string }>(`select id from org.kyb_check where institution_id = $1 and kind = 'sanctions'`, [p.party]);
      await db.query(`insert into org.kyb_disposition (id, check_id, outcome, note, decided_by, decided_at) values ($1, $2, 'false_positive', 'test fixture', $3, $4)`, [uuidv7(), hit!.id, uuidv7(), now]);
    } else await p.unblock(loss === 'lost_role' ? 'not_finance_staff' : loss === 'kyb_not_approved' ? 'kyb_closed' : loss);
  };
  /** The payout's transfer is written and its approval is not: asked for, and no more. */
  const askedOnly = () => stopWhen(() => start(SMALL), async () => true);
  const nothingWritten = async (p: Payout) => expect([await p.request(), await p.decisions(), await p.journals(), p.asked(), await p.balances()]).toEqual([undefined, [], [], 0, { institution_master: FUNDS }]);
  const ended = async (p: Payout) => expect(await p.live()).toMatchObject({ state: 'failed', failureCode: 'PAYOUT_FAILED' });
  /** What was taken is given back: the refused payout stays ended, to the sweep and to a repeat of its key. */
  const neverSent = async (p: Payout, loss: Loss) => {
    await ended(p);
    await giveBack(p, loss);
    advance(6 * MIN);
    expect(await p.sweep()).toBeUndefined();
    expect(await p.ask()).toMatchObject({ state: 'failed' });
    expect(await p.ask(p.b)).toMatchObject({ state: 'failed' });
    await nothingWritten(p);
  };

  it.each(LOSSES)('%s after asking, met by the sweep: the payout ends at once with no approval row, and is never sent', async (loss) => {
    const p = await askedOnly();
    await lose(p, loss);
    advance(6 * MIN);
    expect(await p.sweep()).toMatchObject({ transfer: { state: 'failed', failureCode: 'PAYOUT_FAILED' } });
    await nothingWritten(p);
    await neverSent(p, loss);
  });

  it.each(LOSSES)('%s after asking, met by a repeat: refused, the payout ends at once, and is never sent', async (loss) => {
    const p = await askedOnly();
    await lose(p, loss);
    await expect(p.ask(p.b)).rejects.toMatchObject({ code: SAID[loss][1] });
    await nothingWritten(p);
    await neverSent(p, loss);
  });

  it.each(['inactive_row', 'other_institution', 'lost_role', 'recovery_hold'] as const)('%s at the first request: refused with no approval row, and never sent', async (loss) => {
    const p = await start(SMALL);
    await lose(p, loss);
    await expect(p.ask()).rejects.toMatchObject({ code: SAID[loss][1] });
    await nothingWritten(p);
    await neverSent(p, loss);
  });

  it('a payout another run approved first is not ended by a run whose check does not hold', async () => {
    const p = await askedOnly();
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) => {
      // The other run stops right after the approval.
      await runPayout(service(2).payouts, p.input(), p.key, now).catch(() => undefined);
      await lose(p, 'lost_role');
      return transaction(fn);
    });
    try {
      expect(await p.ask(p.b)).toMatchObject({ state: 'awaiting_second_approval' });
    } finally {
      spy.mockRestore();
    }
    expect([await p.request(), (await p.live()).state, p.asked()]).toMatchObject([{ requestedBy: p.a, approvals: 1 }, 'created', 0]);
  });

  it('a run whose check holds writes no approval for a payout another run has just refused and ended', async () => {
    const p = await askedOnly();
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) => {
      await lose(p, 'lost_role');
      await expect(p.ask(p.b)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await giveBack(p, 'lost_role');
      return transaction(fn);
    });
    try {
      expect(await p.ask(p.b)).toMatchObject({ state: 'failed' });
    } finally {
      spy.mockRestore();
    }
    await ended(p);
    await nothingWritten(p);
  });

  it('a request with no approval on it is closed as its refused payout ends', async () => {
    const p = await askedOnly();
    await db.query(`insert into ops.approval_request (id, kind, subject, payload, amount_minor, currency, required, scope, requested_by, status, expires_at, created_at) values ($1, 'payout', $2, '{}', $3, 'ILS', 1, $4, $5, 'pending', $6, $7)`, [uuidv7(), (await p.live()).id, SMALL.toString(), p.party, p.a, new Date(now.getTime() + 7 * DAY), now]);
    await lose(p, 'lost_role');
    await expect(p.ask(p.b)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await ended(p);
    expect([await p.request(), await p.decisions()]).toMatchObject([{ status: 'expired', approvals: 0 }, []]);
  });

  it('one with money set aside and no approval is not ended: it waits, goes to a person after a day, and is sent once the check holds', async () => {
    const p = await askedOnly();
    await service().payouts.reserve(await p.live(), p.input(), now);
    await lose(p, 'lost_role');
    await expect(p.ask(p.b)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    advance(6 * MIN);
    expect(await p.sweep()).toMatchObject({ waiting: 'not_allowed', blocked: 'not_finance_staff', transfer: { state: 'created' } });
    expect([await p.request(), await p.journals()]).toEqual([undefined, ['reserve']]);
    advance(24 * HOUR);
    await p.sweep();
    expect(await p.cases()).toMatchObject([{ reason: 'not_allowed', check: 'not_finance_staff' }]);
    await giveBack(p, 'lost_role');
    await p.sweep();
    expect([p.asked(), await p.journals()]).toEqual([1, ['reserve', 'settle']]);
  });

  it('a role lost as the approval\'s transaction starts is seen by it', async () => {
    const p = await askedOnly();
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) => {
      await lose(p, 'lost_role');
      return transaction(fn);
    });
    try {
      await expect(p.ask(p.b)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    await nothingWritten(p);
  });

  it('the role, under a lock, and the KYB decision with its hold are read in the transaction that writes the approval, before it', async () => {
    const p = await start(SMALL);
    const transaction = db.transaction.bind(db);
    const ran: string[][] = [];
    const spy = vi.spyOn(db, 'transaction').mockImplementation((fn) => transaction((tx) => {
      const sql: string[] = [];
      ran.push(sql);
      return fn({ query: (t, args) => (sql.push(t), tx.query(t, args)) });
    }));
    try {
      await p.ask();
    } finally {
      spy.mockRestore();
    }
    const writing = ran.filter((sql) => sql.some((t) => t.includes('insert into ops.approval_decision')));
    expect(writing).toHaveLength(1);
    const written = writing[0]!.findIndex((t) => t.includes('insert into ops.approval_request'));
    for (const read of [/from org\.staff .* for share/, /from org\.kyb_decision/, /from org\.kyb_check/]) {
      const at = writing[0]!.findIndex((t) => read.test(t));
      expect(at, String(read)).toBeGreaterThanOrEqual(0);
      expect(at, String(read)).toBeLessThan(written);
    }
  });

  it('a member\'s own approval is written as before: their hold is read when the payout is sent', async () => {
    const p = await stopWhen(() => start(SMALL, { member: true, known: true }), async (q) => (await rows(`select 1 as n from ops.workflow_marker where kind = 'payout_payee' and subject_id = $1`, [(await q.live()).id])).length === 1);
    expect(await p.request()).toBeUndefined();
    await p.block('recovery_hold');
    advance(6 * MIN);
    expect(await p.sweep()).toMatchObject({ waiting: 'not_allowed', blocked: 'recovery_hold' });
    expect([await p.request(), p.asked()]).toMatchObject([{ requestedBy: p.party, approvals: 1 }, 0]);
  });

  describe('a repeat refused at the KYB check ends only an unapproved payout with nothing set aside or sent (T-2231, TST-PO-001, TST-PO-002)', () => {
    /** Everything a repeat could change about a payout. */
    const stands = async (p: Payout) => [await p.live(), await p.request(), await p.decisions(), await p.journals(), await p.balances(), p.asked()];
    const refusedRepeat = async (p: Payout) => {
      await p.block('kyb_closed');
      await expect(p.ask(p.b)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    };
    const leftAlone = async (p: Payout) => {
      const before = await stands(p);
      await refusedRepeat(p);
      expect(await stands(p)).toEqual(before);
    };
    const terminalEvents = async (p: Payout) => (await app.services.transfers.history((await p.live()).id)).filter((e) => e.to === 'failed').length;

    it.each([SMALL, BIG])('one whose approval is written stands (%s)', async (minor) => {
      const p = await unsent(minor);
      await leftAlone(p);
      expect((await p.live()).state).toBe('created');
    });

    it.each(['reserve', 'settle'] as const)('one with its %s journal and no approval stands', async (step) => {
      const p = await askedOnly();
      if (step === 'reserve') await service().payouts.reserve(await p.live(), p.input(), now);
      else {
        const [from, to] = [await app.services.accounts.institutionAccount(p.party, 'ILS'), await app.services.accounts.systemAccount('partner_settlement', 'ILS')];
        await app.services.ledger.post({ idempotencyKey: `${p.key}:settle`, kind: 'payout', transferId: (await p.live()).id, postings: [{ accountId: from, currency: 'ILS', amountMinor: SMALL }, { accountId: to, currency: 'ILS', amountMinor: -SMALL }] });
      }
      await leftAlone(p);
      expect([(await p.live()).state, await p.journals()]).toEqual(['created', [step]]);
    });

    it('one waiting for its second approver, with its amount set aside, stands', async () => {
      const p = await start(BIG);
      await p.ask();
      await leftAlone(p);
      expect(await p.journals()).toEqual(['reserve']);
    });

    it('a sent one stands', async () => {
      const p = await start(SMALL);
      await p.ask();
      expect(p.asked()).toBe(1);
      await leftAlone(p);
      expect((await p.live()).state).toBe('submitted');
    });

    it('a key that names another institution\'s payout changes nothing', async () => {
      const [p, other] = [await askedOnly(), await start(SMALL)];
      const before = await stands(p);
      await other.block('kyb_closed');
      const body = { payee: { iban: IBAN, name: 'Yeshivat Example' }, amount: toWire(p.amount), reference: 'roof' };
      await expect(service().payouts.request(other.party, body, p.key, now, { kind: 'institution', requestedBy: other.a, requesterRole: 'finance' })).rejects.toMatchObject({ code: 'FEATURE_OFF' });
      expect(await stands(p)).toEqual(before);
    });

    it('a key that names another kind of operation of the institution changes nothing', async () => {
      const p = await start(SMALL);
      await app.services.transfers.create({ idempotencyKey: p.key, kind: 'deposit', fromPartyId: p.party, amount: p.amount }, now);
      await leftAlone(p);
      expect((await p.live()).state).toBe('created');
    });

    it('an ended one is answered FEATURE_OFF again and ends no second time', async () => {
      const p = await askedOnly();
      await refusedRepeat(p);
      await ended(p);
      await leftAlone(p);
      expect(await terminalEvents(p)).toBe(1);
    });

    it('a request with no approval on it is closed as the payout ends', async () => {
      const p = await askedOnly();
      await db.query(`insert into ops.approval_request (id, kind, subject, payload, amount_minor, currency, required, scope, requested_by, status, expires_at, created_at) values ($1, 'payout', $2, '{}', $3, 'ILS', 1, $4, $5, 'pending', $6, $7)`, [uuidv7(), (await p.live()).id, SMALL.toString(), p.party, p.a, new Date(now.getTime() + 7 * DAY), now]);
      await refusedRepeat(p);
      await ended(p);
      expect([await p.request(), await p.decisions()]).toMatchObject([{ status: 'expired', approvals: 0 }, []]);
    });

    it('a KYB read that fails ends nothing', async () => {
      const p = await askedOnly();
      const spy = vi.spyOn(app.services.kybGate, 'require').mockRejectedValueOnce(new Error('read failed'));
      try {
        await expect(p.ask(p.b)).rejects.toThrow('read failed');
      } finally {
        spy.mockRestore();
      }
      expect((await p.live()).state).toBe('created');
      await nothingWritten(p);
    });
  });
});
