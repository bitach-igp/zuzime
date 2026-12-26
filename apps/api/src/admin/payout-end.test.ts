// TST-PO-002, TST-ADM-002, TST-ADM-005, TST-LED-001 (T-2163, REQ-PO-002, REQ-ADM-002, REQ-ADM-005, REQ-LED-001): two finance members end a
// payout that is held as unconfirmed, on PGlite with the real migrations. Money is asserted on the ledger and the accounts, as `bigint`.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, money, Secret, toWire, uuidv7 } from '@zuz/domain';
import { fixedClock, PayoutError, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type NotifySimulator, type PayoutSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { ApprovalService } from '../approvals/service.ts';
import { roleStanding } from '../approvals/standing.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { CHECKING_TEMPLATE, COOL_OFF_MS, FAILED_TEMPLATE, PayoutService, runPayout, settleKey, STRANDED_AFTER_MS, type PayoutSource } from '../payouts/service.ts';
import { dispatch } from '../server.ts';
import { approvalsAsGiven } from '../test-approvals.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService, type Transfer } from '../transfers/service.ts';
import { decideKyb, verifiedPayoutAccount } from '../test-institution.ts';
import type { FinanceActor } from './closure-refunds.ts';
import { PayoutEnds, type PayoutEnd } from './payout-end.ts';

const IBAN = 'IL620108000000099999999';
const FUNDS = 1_000_000n;
/** Over the cool-off threshold, so the money of a new payee is set aside before it is sent. */
const AMOUNT = 300_000n;

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
let now = new Date('2026-12-22T09:00:00Z');
let n = 0;

const finA: FinanceActor = { partyId: uuidv7(), role: 'finance', subject: 'finance-a' };
const finB: FinanceActor = { partyId: uuidv7(), role: 'finance', subject: 'finance-b' };
const finC: FinanceActor = { partyId: uuidv7(), role: 'finance', subject: 'finance-c' };

const advance = (ms: number) => {
  host.clock.advance(ms);
  now = new Date(now.getTime() + ms);
};
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(now);
const paid = () => ({ outcome: 'paid', reference: 'FT 2026/12-22.7', paidOn: today() });
const NOT_PAID = { outcome: 'not_paid' };

const sim = () => host.simulators.payout as PayoutSimulator;
const pushes = () => (host.simulators.notify as NotifySimulator).sent;
const told = (transferId: string, template: string) => pushes().filter((p) => p.template === template && p.data['transferId'] === transferId).length;
const rows = async <T>(sql: string, args: unknown[] = []) => (await db.query<T>(sql, args)).rows;
const transfer = async (key: string) => (await app.services.transfers.byKey(key))!;

type Who = 'member' | 'institution';
interface Party {
  who: Who;
  id: string;
  source: PayoutSource;
}

async function party(who: Who): Promise<Party> {
  const s = app.services;
  if (who === 'institution') {
    const id = uuidv7();
    const asker = uuidv7();
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
    await decideKyb(db, id);
    await verifiedPayoutAccount(db, id, IBAN, 'Yeshivat Example');
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [asker, id]);
    const partner = await s.accounts.systemAccount('partner_settlement', 'ILS');
    const own = await s.accounts.institutionAccount(id, 'ILS');
    await s.ledger.post({ idempotencyKey: `t2163-fund-${id}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'ILS', amountMinor: FUNDS }, { accountId: own, currency: 'ILS', amountMinor: -FUNDS }] });
    return { who, id, source: { kind: 'institution', requestedBy: asker, requesterRole: 'finance' } };
  }
  const phone = `+97250191${String(1000 + ++n)}`;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const deviceId = `phone-${n}`;
  const session = { otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Noa' };
  const r1 = await s.passkeys.register(session);
  const r2 = await s.passkeys.register({ ...session, response: await device.register(r1.options!) });
  const { partyId } = await s.tokens.verifyAccess(r2.tokens!.accessToken);
  await s.identity.upsertDevice({ partyId, deviceId, firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: `ExponentPushToken[${deviceId}]` });
  const partner = await s.accounts.systemAccount('partner_settlement', 'ILS');
  const wallet = await s.accounts.memberAccount(partyId, 'wallet', 'ILS');
  await s.ledger.post({ idempotencyKey: `t2163-fund-${partyId}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'ILS', amountMinor: FUNDS }, { accountId: wallet, currency: 'ILS', amountMinor: -FUNDS }] });
  return { who, id: partyId, source: { kind: 'member' } };
}

interface Sent {
  party: Party;
  key: string;
  id: string;
}
interface Held extends Sent {
  payoutId: string;
}

async function ask(p: Party, key: string): Promise<void> {
  await app.services.payouts.request(p.id, { payee: { iban: IBAN, name: 'Yeshivat Example' }, amount: toWire(money(AMOUNT, 'ILS')), reference: 'tuition' }, key, now, p.source);
}
const resume = async (key: string) => {
  const t = await transfer(key);
  return runPayout(app.services.payouts, await app.services.payouts.inputFor(t), key, now);
};

/** A payout that cooled off, then was sent with the rail's answer lost, then met the rail down 31 minutes on: held. */
async function held(who: Who = 'member'): Promise<Held> {
  const p = await party(who);
  const key = `t2163-po-${++n}`;
  await ask(p, key);
  advance(COOL_OFF_MS + 60_000);
  const down = new PayoutError('PROVIDER_UNAVAILABLE', 'rail down');
  const real = sim().createPayout.bind(sim());
  let payoutId = '';
  vi.spyOn(sim(), 'createPayout').mockImplementationOnce(async (input, k) => {
    payoutId = (await real(input, k)).payoutId;
    throw down;
  });
  await expect(resume(key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  advance(STRANDED_AFTER_MS + 60_000);
  vi.spyOn(sim(), 'createPayout').mockRejectedValue(down);
  const run = await resume(key);
  vi.restoreAllMocks();
  expect(run.waiting).toBe('review');
  return { party: p, key, id: run.transfer.id, payoutId };
}

/** A held payout with its money set aside and no payout journal: the run stopped after the release. */
async function reservedOnly(): Promise<Sent> {
  const p = await party('member');
  const key = `t2163-po-${++n}`;
  await ask(p, key);
  advance(COOL_OFF_MS + 60_000);
  const real = app.services.ledger.postNoOverdraft.bind(app.services.ledger);
  vi.spyOn(app.services.ledger, 'postNoOverdraft').mockImplementation((input, guard) => (input.idempotencyKey === settleKey(key) ? Promise.reject(new Error('stopped')) : real(input, guard)));
  await expect(resume(key)).rejects.toThrow('stopped');
  vi.restoreAllMocks();
  const { id } = await transfer(key);
  await putMarker(db, { kind: 'payout_unconfirmed', subjectId: id, value: 'held' });
  return { party: p, key, id };
}

const ends = () => new PayoutEnds({ db, approvals: app.services.approvals, audit: app.services.audit, payouts: app.services.payouts, transfers: app.services.transfers });
const propose = (payoutId: string, body: unknown = paid(), by = finA, key = `t2163-end-${++n}`) => ends().propose(payoutId, body, key, by, now);
const approve = (p: PayoutEnd, by = finB) => ends().approve(p.payoutId, p.id, by, now);
const reject = (p: PayoutEnd, by = finB, reason: unknown = 'The bank shows another day') => ends().reject(p.payoutId, p.id, reason, by, now);
const end = async (h: Sent, body: unknown = paid()) => approve(await propose(h.id, body));

/** The rail's next status message for a payout, with the status the case asks for. */
function message(payoutId: string, status: 'settled' | 'failed') {
  const w = sim().nextWebhook(payoutId);
  return { headers: w.headers, rawBody: JSON.stringify({ ...(JSON.parse(w.rawBody) as object), status }) };
}
const hook = async (payoutId: string, status: 'settled' | 'failed') => dispatch(app, { method: 'POST', url: '/v1/hooks/payout', ...message(payoutId, status), now });

/** What an account holds, as its owner reads it (the accounts are credit-normal). */
const balance = async (accountId: string) => -(await app.services.ledger.balance(accountId, 'ILS'));
async function money_(p: Party): Promise<{ own: bigint; reserve: bigint }> {
  const a = app.services.accounts;
  const own = p.who === 'member' ? await a.memberAccount(p.id, 'wallet', 'ILS') : await a.institutionAccount(p.id, 'ILS');
  const reserve = p.who === 'member' ? await a.memberAccount(p.id, 'pending', 'ILS') : await a.institutionPayoutReserveAccount(p.id, 'ILS');
  return { own: await balance(own), reserve: await balance(reserve) };
}
const journals = async (transferId: string) =>
  rows<{ key: string; sum: string }>(`select j.idempotency_key as key, sum(x.amount_minor)::text as sum from ledger.journal j join ledger.posting x on x.journal_id = j.id where j.transfer_id = $1 group by j.id order by j.id`, [transferId]);
/** The steps of the payout's journals, each of which balances. */
async function steps(h: Sent): Promise<string[]> {
  const all = await journals(h.id);
  for (const j of all) expect(BigInt(j.sum)).toBe(0n);
  return all.map((j) => j.key.slice(h.key.length + 1)).sort();
}
const cases = (transferId: string) =>
  rows<{ kind: string; dedupe_key: string; status: string; decided_by: string | null; resolution: string | null; payload: Record<string, unknown> }>(
    `select kind, dedupe_key, status::text, decided_by, resolution, payload from ops.case where payload->>'transferId' = $1 order by dedupe_key`,
    [transferId],
  );
const audits = async (transferId: string) => rows<{ action: string; actor_id: string; reason: string; payload: Record<string, unknown> }>('select action, actor_id, reason, payload from audit.entry where subject = $1 order by seq', [`transfer:${transferId}`]);
const written = async () =>
  (
    await rows<Record<string, number>>(
      `select (select count(*)::int from ops.approval_request) as requests, (select count(*)::int from ops.approval_decision) as decisions,
              (select count(*)::int from audit.entry) as audits, (select count(*)::int from ledger.journal) as journals,
              (select count(*)::int from ops.transfer_event) as events, (select count(*)::int from ops.case) as cases,
              (select count(*)::int from ops.case where status <> 'open') as decided`,
    )
  )[0]!;
/** The call is refused with this code, and nothing is written. */
async function refused(call: () => Promise<unknown>, code: string, message_?: RegExp): Promise<DomainError> {
  const before = await written();
  const e = await call().then(() => undefined, (x: unknown) => x as DomainError);
  expect(e, 'refused').toBeInstanceOf(DomainError);
  expect(e!.code).toBe(code);
  if (message_) expect(e!.message).toMatch(message_);
  expect(await written()).toEqual(before);
  return e!;
}

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(now.toISOString()) as AdvanceableClock);
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  app = approvalsAsGiven(createApp({ pii, identity: new PostgresIdentityRepository(db, pii), db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'payouts.nium': true }) }));
}, 60_000);
afterAll(async () => db.close());
afterEach(() => void vi.restoreAllMocks());

describe('TST-PO-002 TST-LED-001: two finance members end a held payout (T-2163)', () => {
  it.each(['member', 'institution'] as const)('paid, a %s\'s payout: the proposal moves nothing, the second approval settles it over its own journal, once', async (who) => {
    const h = await held(who);
    const before = await written();
    const body = paid();
    const p = await propose(h.id, body);
    expect(p).toMatchObject({ payoutId: h.id, outcome: 'paid', reference: body.reference, paidOn: body.paidOn, status: 'awaiting_second_approval', approvals: 1, required: 2, requestedBy: finA.partyId, payoutState: 'processing' });
    expect((await written()).journals).toBe(before.journals);

    expect(await approve(p)).toMatchObject({ id: p.id, status: 'approved', approvals: 2, payoutState: 'settled' });
    expect(await steps(h)).toEqual(['reserve', 'settle']);
    expect(await money_(h.party)).toEqual({ own: FUNDS - AMOUNT, reserve: 0n });
    const t = await transfer(h.key);
    expect(t.journalId).toBe((await rows<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [settleKey(h.key)]))[0]!.id);
    // The payee has been paid: a later payout to it does not cool off.
    expect((await rows('select 1 from ops.payee where party_id = $1 and first_settled_at is not null', [h.party.id])).length).toBe(1);
    expect(told(h.id, CHECKING_TEMPLATE)).toBe(who === 'member' ? 1 : 0);
    expect(told(h.id, FAILED_TEMPLATE)).toBe(0);
    expect(await cases(h.id)).toMatchObject([{ kind: 'payout_outcome_unknown', status: 'resolved', decided_by: 'finance-b', resolution: `paid (approval ${p.id})` }]);
    expect((await audits(h.id)).map((a) => [a.action, a.actor_id])).toEqual([['payout_end.propose', finA.partyId], ['payout_end.approve', finB.partyId]]);
    expect((await audits(h.id))[1]!.payload).toMatchObject({ approvalId: p.id, outcome: 'paid', reference: body.reference, paidOn: body.paidOn, status: 'approved', requestedBy: finA.partyId });

    // A repeat of the approval, by the same or a third finance member, writes nothing.
    const after = await written();
    for (const by of [finB, finC]) expect(await approve(p, by)).toMatchObject({ status: 'approved', payoutState: 'settled' });
    expect(await written()).toEqual(after);
  });

  it.each(['member', 'institution'] as const)('not paid, a %s\'s payout: the money goes back where it came from and the payout reads failed, told once', async (who) => {
    const h = await held(who);
    expect(await money_(h.party)).toEqual({ own: FUNDS - AMOUNT, reserve: 0n });
    const p = await propose(h.id, NOT_PAID);
    expect(p).toMatchObject({ outcome: 'not_paid', approvals: 1, status: 'awaiting_second_approval' });
    expect(p).not.toHaveProperty('reference');

    expect(await approve(p)).toMatchObject({ status: 'approved', payoutState: 'failed' });
    expect(await steps(h)).toEqual(['reserve', 'settle', 'settle:reversal', 'unreserve']);
    expect(await money_(h.party)).toEqual({ own: FUNDS, reserve: 0n });
    expect(await transfer(h.key)).toMatchObject({ state: 'failed', failureCode: 'PAYOUT_NOT_PAID' });
    expect(told(h.id, FAILED_TEMPLATE)).toBe(who === 'member' ? 1 : 0);
    expect(await cases(h.id)).toMatchObject([{ status: 'resolved', resolution: `not_paid (approval ${p.id})` }]);
    expect((await audits(h.id)).map((a) => a.action)).toEqual(['payout_end.propose', 'payout_end.approve']);

    await approve(p);
    await app.services.payouts.tellFailed(await transfer(h.key), now);
    expect(told(h.id, FAILED_TEMPLATE)).toBe(who === 'member' ? 1 : 0);
  });

  it('a notice of the failure that no run took stays with the sweep, and a repeat of the approval gives it', async () => {
    const h = await held();
    const p = await propose(h.id, NOT_PAID);
    vi.spyOn(app.services.payouts, 'tellFailed').mockRejectedValueOnce(new Error('stopped'));
    expect(await approve(p)).toMatchObject({ status: 'approved', payoutState: 'failed' });
    expect(told(h.id, FAILED_TEMPLATE)).toBe(0);
    expect((await app.services.payouts.failedToBeTold(new Date(now.getTime() + 600_000), 1000)).map((t) => t.id)).toContain(h.id);
    await approve(p);
    await approve(p);
    expect(told(h.id, FAILED_TEMPLATE)).toBe(1);
  });

  it('paid, for a held payout whose payout journal is not posted yet: it is posted under its own key, from the reserve', async () => {
    const h = await reservedOnly();
    expect(await money_(h.party)).toEqual({ own: FUNDS - AMOUNT, reserve: AMOUNT });
    expect(await end(h)).toMatchObject({ payoutState: 'settled' });
    expect(await steps(h)).toEqual(['reserve', 'settle']);
    expect(await money_(h.party)).toEqual({ own: FUNDS - AMOUNT, reserve: 0n });
    expect((await transfer(h.key)).journalId).toBeTruthy();
  });

  it('takes the reserve\'s wallet lock, then the payer\'s row, then the payout\'s, before the request\'s', async () => {
    const h = await reservedOnly();
    const p = await propose(h.id);
    const log: string[] = [];
    const spy = (c: SqlClient): SqlClient => ({ query: (text, params) => (log.push(`${text} ${String(params?.[0] ?? '')}`), c.query(text, params)) });
    const spied: Database = { query: spy(db).query, transaction: (fn) => db.transaction((tx) => fn(spy(tx))) };
    await new PayoutEnds({ db: spied, approvals: app.services.approvals, audit: app.services.audit, payouts: app.services.payouts, transfers: app.services.transfers }).approve(h.id, p.id, finB, now);
    const reserve = await app.services.accounts.memberAccount(h.party.id, 'pending', 'ILS');
    const at = [
      (q: string) => q.includes('pg_advisory_xact_lock') && q.endsWith(`wallet:${reserve}`),
      (q: string) => /identity\.user_account.*for share/s.test(q),
      (q: string) => /from ops\.transfer where id = \$1 for update/.test(q),
      (q: string) => /from ops\.approval_request.*for update/s.test(q),
    ].map((is) => log.findIndex(is));
    expect(at[0]).toBeGreaterThanOrEqual(0);
    expect([...at].sort((x, y) => x - y)).toEqual(at);
  });

  it('an approval that waits for a second one that stands ends nothing (T-2124)', async () => {
    const h = await held();
    const p = await propose(h.id);
    const zuz = async (): Promise<FinanceActor> => {
      const id = uuidv7();
      await db.query(`insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at) values ($1, 'T-2163', $2, $2, 'active', 'invite', $3, $3)`, [id, Buffer.from(id), now]);
      await db.query(`insert into identity.staff_role (id, staff_id, role, granted_at) values ($1, $2, 'finance', $3)`, [uuidv7(), id, now]);
      return { partyId: id, role: 'finance', subject: id };
    };
    // The proposer holds no finance role any more.
    const counted = new PayoutEnds({ db, approvals: new ApprovalService(db, roleStanding), audit: app.services.audit, payouts: app.services.payouts, transfers: app.services.transfers });
    const before = await written();
    expect(await counted.approve(h.id, p.id, await zuz(), now)).toMatchObject({ status: 'awaiting_second_approval', payoutState: 'processing' });
    expect(await written()).toEqual({ ...before, decisions: before['decisions']! + 1, audits: before['audits']! + 1 });
    expect(await counted.approve(h.id, p.id, await zuz(), now)).toMatchObject({ status: 'approved', payoutState: 'settled' });
  });

  type NotSettled = [how: string, make: () => Promise<Sent>, answer: (t: Transfer) => Transfer, journals: string[]];
  it.each<NotSettled>([
    ['a payout that ended another way', () => held(), (t) => ({ ...t, state: 'failed', failureCode: 'PAYOUT_FAILED' }), ['reserve', 'settle']],
    ['a payout that is not posted as settled', reservedOnly, (t) => t, ['reserve']],
  ])('paid, when the settle step answers %s: the approval is refused and nothing of it is kept', async (_how, make, answer, journalsBefore) => {
    const h = await make();
    const p = await propose(h.id);
    const spy = vi.spyOn(PayoutService.prototype, 'settle').mockImplementation(async (t) => answer(t));
    await refused(() => approve(p), 'IDEMPOTENCY_CONFLICT');
    expect(spy).toHaveBeenCalledTimes(1);
    expect((await app.services.approvals.get(p.id))!.status).toBe('awaiting_second_approval');
    expect(await cases(h.id)).toMatchObject(journalsBefore.length > 1 ? [{ status: 'open' }] : []);
    expect((await audits(h.id)).map((a) => a.action)).toEqual(['payout_end.propose']);
    expect(await steps(h)).toEqual(journalsBefore);
    expect((await transfer(h.key)).state).toBe('pending');
    spy.mockRestore();
    expect(await approve(p)).toMatchObject({ status: 'approved', payoutState: 'settled' });
  });

  it('one that fails to write its audit entry leaves the decision, the journals, the state and the case as they were', async () => {
    const h = await held();
    const p = await propose(h.id, NOT_PAID);
    const before = await written();
    vi.spyOn(app.services.audit, 'record').mockRejectedValueOnce(new Error('audit down'));
    await expect(approve(p)).rejects.toThrow('audit down');
    expect(await written()).toEqual(before);
    expect((await transfer(h.key)).state).toBe('pending');
    expect(told(h.id, FAILED_TEMPLATE)).toBe(0);
  });
});

describe('TST-ADM-002 TST-ADM-005: who decides, and which payout (T-2163)', () => {
  it('the proposer neither approves nor rejects, and only finance does any of it', async () => {
    const h = await held();
    for (const role of ['admin', 'ops', 'support', 'compliance']) await refused(() => propose(h.id, paid(), { ...finA, partyId: uuidv7(), role }), 'FORBIDDEN');
    const p = await propose(h.id);
    await refused(() => approve(p, finA), 'FORBIDDEN');
    await refused(() => reject(p, finA), 'FORBIDDEN');
    for (const role of ['admin', 'ops', 'support']) {
      await refused(() => approve(p, { ...finB, role }), 'FORBIDDEN');
      await refused(() => reject(p, { ...finB, role }), 'FORBIDDEN');
    }
    await approve(p);
    await refused(() => approve(p, finA), 'FORBIDDEN');
    await refused(() => approve(p, { ...finC, role: 'ops' }), 'FORBIDDEN');
  });

  it('a payout that is not held is not ended here', async () => {
    const cooling = await party('member');
    const coolingKey = `t2163-po-${++n}`;
    await ask(cooling, coolingKey);
    const sent = await party('member');
    const sentKey = `t2163-po-${++n}`;
    await ask(sent, sentKey);
    advance(COOL_OFF_MS + 60_000);
    await resume(sentKey);
    for (const key of [coolingKey, sentKey]) await refused(() => transfer(key).then((t) => propose(t.id)), 'IDEMPOTENCY_CONFLICT', /held as unconfirmed|not waiting/);
  });

  it('a payout that has ended is not proposed, and one the bank ends after the proposal refuses the approval with nothing posted', async () => {
    for (const [status, outcome] of [['settled', 'not_paid'], ['failed', 'paid']] as const) {
      const h = await held();
      const p = await propose(h.id, outcome === 'paid' ? paid() : NOT_PAID);
      expect((await hook(h.payoutId, status)).status).toBe(200);
      await refused(() => approve(p), 'IDEMPOTENCY_CONFLICT');
      // With no proposal open, the payout's state is what refuses another.
      await reject(p);
      await refused(() => propose(h.id), 'IDEMPOTENCY_CONFLICT', /not waiting/);
      expect((await transfer(h.key)).state).toBe(status);
    }
  });

  it('a payout whose money is going back is not ended here', async () => {
    const h = await held();
    const p = await propose(h.id);
    // The bank's failure is stopped after it returned the payout journal, before the payout is recorded as failed.
    vi.spyOn(app.services.transfers, 'apply').mockRejectedValueOnce(new Error('stopped'));
    await expect(app.services.payouts.fail(await transfer(h.key), 'PAYOUT_FAILED', now)).rejects.toThrow('stopped');
    vi.restoreAllMocks();
    await refused(() => approve(p), 'IDEMPOTENCY_CONFLICT', /going back/);
    await refused(() => propose(h.id), 'IDEMPOTENCY_CONFLICT', /going back/);
  });

  it('not paid gives nothing back to a closed account: it is refused at the proposal and at the approval; paid still ends it', async () => {
    const h = await held();
    const p = await propose(h.id, NOT_PAID);
    await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [h.party.id]);
    await refused(() => approve(p), 'IDEMPOTENCY_CONFLICT', /closed/);
    expect(await money_(h.party)).toEqual({ own: FUNDS - AMOUNT, reserve: 0n });
    await reject(p);
    await refused(() => propose(h.id, NOT_PAID), 'IDEMPOTENCY_CONFLICT', /closed/);
    expect(await end(h)).toMatchObject({ payoutState: 'settled' });
  });

  it('one proposal is open for each payout; a replay of its key writes nothing, and a rejected or lapsed one can be made again', async () => {
    const h = await held();
    const key = `t2163-end-replay-${++n}`;
    const body = paid();
    const p = await propose(h.id, body, finA, key);
    const before = await written();
    expect(await propose(h.id, body, finA, key)).toEqual(p);
    expect(await written()).toEqual(before);
    await refused(() => propose(h.id, NOT_PAID, finA, key), 'IDEMPOTENCY_CONFLICT');
    await refused(() => propose(h.id, { ...body, reference: 'another' }, finA, key), 'IDEMPOTENCY_CONFLICT');
    await refused(() => propose(h.id, body, finB, key), 'IDEMPOTENCY_CONFLICT');
    await refused(() => propose(h.id, NOT_PAID, finC), 'IDEMPOTENCY_CONFLICT', /open/);

    expect(await reject(p)).toMatchObject({ status: 'rejected', payoutState: 'processing' });
    expect(await cases(h.id)).toMatchObject([{ status: 'open' }]);
    expect((await audits(h.id)).at(-1)).toMatchObject({ action: 'payout_end.reject', reason: 'The bank shows another day' });
    await refused(() => approve(p, finC), 'IDEMPOTENCY_CONFLICT');

    const second = await propose(h.id, NOT_PAID);
    advance(8 * 86_400_000);
    await expect(approve(second)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await app.services.approvals.get(second.id))!.status).toBe('expired');
    const third = await propose(h.id, NOT_PAID);
    expect(third.status).toBe('awaiting_second_approval');
    expect((await transfer(h.key)).state).toBe('pending');
  });

  it('a decision names a proposal of this payout; an unknown payout or proposal is not found', async () => {
    const h = await held();
    const other = await held();
    const p = await propose(h.id);
    await refused(() => ends().approve(other.id, p.id, finB, now), 'NOT_FOUND');
    await refused(() => ends().approve(h.id, uuidv7(), finB, now), 'NOT_FOUND');
    await refused(() => ends().approve(h.id, undefined, finB, now), 'VALIDATION_FAILED');
    await refused(() => propose(uuidv7()), 'NOT_FOUND');
    await refused(() => propose('not-an-id'), 'NOT_FOUND');
    await refused(() => reject(p, finB, '  '), 'VALIDATION_FAILED');
    await refused(() => reject(p, finB, `paid to ${IBAN}`), 'VALIDATION_FAILED');
  });

  it('takes a payout of its own market and nothing else', async () => {
    const h = await held();
    const other = new PayoutEnds({ db, approvals: app.services.approvals, audit: app.services.audit, payouts: app.services.payouts, transfers: new TransferService(db, 'US') });
    await refused(() => other.propose(h.id, paid(), `t2163-end-${++n}`, finA, now), 'NOT_FOUND');
    const load = await app.services.transfers.create({ idempotencyKey: `t2163-other-${++n}`, kind: 'deposit', fromPartyId: h.party.id, amount: money(100n, 'ILS') }, now);
    await refused(() => propose(load.id), 'NOT_FOUND');
  });

  it('takes a reference and a day, or neither: an account or card number is refused and never quoted', async () => {
    const h = await held();
    const body = paid();
    for (const reference of [IBAN, 'IL62 0108 0000 0009 9999 999', 'IL62-0108-0000-0009-9999-999', 'GB29 NWBK 6016 1331 9268 19', '4111 1111 1111 1111', 'a'.repeat(65), 'ref_1', 'ref:1', '---', '', 7]) {
      const e = await refused(() => propose(h.id, { ...body, reference }), 'VALIDATION_FAILED');
      if (typeof reference === 'string' && reference.length > 5) expect(e.message).not.toContain(reference);
    }
    const day = (offset: number) => new Date(Date.parse(`${today()}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
    for (const paidOn of [day(1), day(-30), '2026-02-30', '22/12/2026', undefined]) await refused(() => propose(h.id, { ...body, paidOn }), 'VALIDATION_FAILED');
    await refused(() => propose(h.id, { outcome: 'not_paid', reference: 'x' }), 'VALIDATION_FAILED');
    await refused(() => propose(h.id, { outcome: 'not_paid', paidOn: today() }), 'VALIDATION_FAILED');
    await refused(() => propose(h.id, { outcome: 'returned' }), 'VALIDATION_FAILED');
    await refused(() => propose(h.id, { ...body, note: 'x' }), 'VALIDATION_FAILED');
    expect((await propose(h.id, { outcome: 'paid', reference: 'a'.repeat(64), paidOn: today() })).approvals).toBe(1);
  });
});

describe('TST-PO-002 TST-LED-001: the bank\'s answer after a hand-made end (T-2163)', () => {
  it.each([
    ['paid', 'settled'],
    ['not_paid', 'failed'],
  ] as const)('ended %s, then the bank says %s: nothing is posted and no case is opened', async (outcome, status) => {
    const h = await held();
    await end(h, outcome === 'paid' ? paid() : NOT_PAID);
    const before = await written();
    const state = (await transfer(h.key)).state;
    for (let i = 0; i < 2; i += 1) expect((await hook(h.payoutId, status)).status).toBe(200);
    expect(await written()).toEqual(before);
    expect((await transfer(h.key)).state).toBe(state);
    expect(told(h.id, FAILED_TEMPLATE)).toBe(outcome === 'paid' ? 0 : 1);
  });

  it.each([
    ['paid', 'failed', 'settled'],
    ['not_paid', 'settled', 'failed'],
  ] as const)('ended %s, then the bank says %s: nothing is posted, and the case opens again with both, once', async (outcome, status, state) => {
    const h = await held();
    const p = await end(h, outcome === 'paid' ? paid() : NOT_PAID);
    const before = await written();
    const holds = await money_(h.party);
    for (let i = 0; i < 2; i += 1) expect((await hook(h.payoutId, status)).status).toBe(200);
    expect(await written()).toEqual({ ...before, cases: before['cases']! + 1 });
    expect((await transfer(h.key)).state).toBe(state);
    expect(await money_(h.party)).toEqual(holds);
    const [first, again] = await cases(h.id);
    expect(first).toMatchObject({ status: 'resolved' });
    expect(again).toMatchObject({ kind: 'payout_outcome_unknown', status: 'open', dedupe_key: `payout_outcome_unknown:${h.id}:bank_${status}`, payload: { reason: 'answer_differs', transferId: h.id, byHand: { outcome, approvalId: p.id }, bank: { status, payoutId: h.payoutId } } });
  });

  it('a refusal the rail answers to a call made before the end is kept with the hand-made end too', async () => {
    const p = await party('member');
    const key = `t2163-po-${++n}`;
    await ask(p, key);
    advance(COOL_OFF_MS + 60_000);
    let proposal: PayoutEnd | undefined;
    vi.spyOn(sim(), 'createPayout').mockImplementationOnce(async () => {
      const { id } = await transfer(key);
      await putMarker(db, { kind: 'payout_unconfirmed', subjectId: id, value: 'held' });
      proposal = await end({ party: p, key, id });
      throw new PayoutError('INVALID_PAYEE', 'closed account');
    });
    await resume(key);
    const { id, state } = await transfer(key);
    expect(state).toBe('settled');
    expect(await money_(p)).toEqual({ own: FUNDS - AMOUNT, reserve: 0n });
    expect(await cases(id)).toMatchObject([{ dedupe_key: `payout_outcome_unknown:${id}:bank_failed`, payload: { byHand: { outcome: 'paid', approvalId: proposal!.id }, bank: { status: 'failed' } } }]);
  });
});
