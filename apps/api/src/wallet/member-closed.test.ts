// TST-WAL-012 (T-1336, REQ-WAL-012): no per-diem is opened, and no new per-diem move `out` leg or allowance credit reaches the bank, for a closed
// member. `noneClosed` (`for share` on the user rows) sits inside `open`'s two transactions and under the leg claim; a refused leg is failed
// `MEMBER_CLOSED` with no bank call. PGlite runs one transaction at a time, so the interleavings are made by hooks (a transfer service that
// closes the user after `submit`, a database wrapper that closes it after (A) commits); the lock itself is proven only on real Postgres (a
// two-connection probe: a barrier after the claim's `for share`, the closure waiting on `for update` until the claim commits, is a desktop-handoff follow-up).
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, money, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountError, MemberAccountSimulator, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type MemberAccountView, type MoveInput, type MoveResult, type MoveStatusView, type OpenedMemberAccount, type OpenMemberAccountInput } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import type { TransferEvent } from '../transfers/state-machine.ts';
import { anyClosed, MEMBER_CLOSED, noneClosed } from './member-closed.ts';
import { MemberAccountService, PERDIEM_ACCOUNT_REF, PERDIEM_OWNER_REF, PERDIEM_OPEN_ATTEMPT, PERDIEM_OPEN_OUTCOME, PERDIEM_OPEN_UNCONFIRMED_CASE, unresolvedOpenAttempts } from './member-accounts.ts';
import { creditNote, creditPerDiem, STUCK_CASE as CREDIT_STUCK, stuckCaseKey as creditStuckKey, type PerDiemCreditDeps } from './per-diem-credit.ts';
import { legKey, runPerDiemMove, stuckCaseKey as moveStuckKey, type PerDiemMoveDeps } from './per-diem-move.ts';

const NOW = new Date('2026-12-09T09:00:00Z');
const PROVIDER = 'simulator';
const HOME = 'h:chap1';
const usd = (minor: bigint) => money(minor, 'USD');

/** The simulator with a call-counting spy on everything the bank is asked. */
class Bank extends MemberAccountSimulator {
  opens = 0;
  moves: string[] = [];
  statusReads = 0;
  accountReads = 0;
  override async openAccount(input: OpenMemberAccountInput, key: string): Promise<OpenedMemberAccount> {
    this.opens += 1;
    return super.openAccount(input, key);
  }
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.moves.push(key);
    const o = this.moveOverride?.(key);
    if (o instanceof Error) throw o;
    return o ?? super.move(input, key);
  }
  override async moveStatus(ref: string): Promise<MoveStatusView> {
    this.statusReads += 1;
    return super.moveStatus(ref);
  }
  override async account(ref: string): Promise<MemberAccountView> {
    this.accountReads += 1;
    return super.account(ref);
  }
  moveOverride: ((key: string) => MoveResult | Error | undefined) | undefined;
  resetCalls(): void {
    this.opens = 0;
    this.moves = [];
    this.statusReads = 0;
    this.accountReads = 0;
    this.moveOverride = undefined;
  }
}

/** A transfer service that runs a hook right after a leg is submitted: the gap between admission and the claim. */
class HookedTransfers extends TransferService {
  afterSubmit: (() => Promise<void>) | undefined;
  override async apply(id: string, event: TransferEvent, now: Date, extra: Parameters<TransferService['apply']>[3] = {}) {
    const r = await super.apply(id, event, now, extra);
    if (event === 'submit') {
      const h = this.afterSubmit;
      this.afterSubmit = undefined;
      await h?.();
    }
    return r;
  }
}

let db: TestDatabase;
let host: SimulatorHost;
const bank = new Bank(fixedClock('2026-12-01T00:00:00Z'));
let transfers: HookedTransfers;
let app: App;
let institutionId: string;
let signing: Awaited<ReturnType<typeof generateSigningKey>>;
let seq = 0;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const details = new Map<string, { firstName: string; lastName: string; email: string; mobile: string }>();

beforeAll(async () => {
  db = await createTestDatabase();
  signing = await generateSigningKey();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  host.registry.register('member-account', PROVIDER, () => bank);
  host.registry.bind({ capability: 'member-account', market: 'US', provider: PROVIDER, mode: 'sandbox' });
  app = createApp({ db, registry: host.registry, market: 'US', signingKey: signing, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true }), pii, identity: new PostgresIdentityRepository(db, pii) });
  transfers = new HookedTransfers(db);
  bank.fundHome(HOME, usd(1_000_000n));
  institutionId = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
}, 60_000);
afterAll(async () => db.close());
afterEach(() => {
  bank.fundHome(HOME, usd(1_000_000n));
  bank.resetCalls();
  transfers.afterSubmit = undefined;
});

// ---- fixtures ----

interface Student {
  enrolmentId: string;
  partyId: string;
  accountRef?: string;
}
async function userRow(partyId: string, status: 'active' | 'closed' = 'active'): Promise<void> {
  await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, $4, $5)`, [partyId, randomBytes(32), randomBytes(16), status, NOW]);
}
const closeUser = async (partyId: string): Promise<void> => void (await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [partyId]));
/** A student with a user row; `account` gives the per-diem account at the bank (stored as T-1162 stores it) funded with `funds`. */
async function student(o: { status?: 'active' | 'closed'; account?: boolean; funds?: bigint; partyId?: string; userRow?: boolean } = {}): Promise<Student> {
  seq += 1;
  const enrolmentId = uuidv7(NOW);
  const partyId = o.partyId ?? uuidv7(NOW);
  if (o.userRow !== false && o.partyId === undefined) await userRow(partyId, o.status ?? 'active');
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolmentId, institutionId, partyId]);
  details.set(partyId, { firstName: 'Noa', lastName: 'Example', email: `closed${seq}@example.test`, mobile: `+97250128${String(1000 + seq)}` });
  if (!o.account) return { enrolmentId, partyId };
  const opened = await bank.openAccount({ subjectId: enrolmentId, homeRef: HOME, owner: details.get(partyId)! }, `open-${enrolmentId}`);
  if (!('accountRef' in opened)) throw new Error('owner rejected');
  await linkRef(db, { entityType: PERDIEM_OWNER_REF, entityId: enrolmentId, provider: PROVIDER, externalId: opened.ownerRef });
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolmentId, provider: PROVIDER, externalId: opened.accountRef });
  if (o.funds) bank.credit(opened.accountRef, usd(o.funds));
  bank.resetCalls();
  return { enrolmentId, partyId, accountRef: opened.accountRef };
}

const flags = new StaticFlags(undefined, { 'wallet.perDiem': true, 'p2p.enabled': true });
const service = (d: Database = db): MemberAccountService => new MemberAccountService({ db: d, flags, port: bank, provider: PROVIDER, homeOf: async () => HOME, owners: { read: async (p) => (details.get(p) ? { owner: details.get(p)! } : undefined) }, eligible: async () => true });
const moveDeps = (): PerDiemMoveDeps => ({ db, flags, transfers, port: bank, provider: PROVIDER, homeOf: async () => HOME });
const creditDeps = (): PerDiemCreditDeps => ({ db, flags, transfers, port: bank, provider: PROVIDER, homeOf: async () => HOME });

const codeOf = async (p: Promise<unknown>): Promise<DomainError> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a DomainError');
};
const rows = async <T,>(sql: string, p: unknown[] = []): Promise<T[]> => (await db.query<T>(sql, p)).rows;
const transferRows = (like: string) => rows<{ idempotency_key: string; state: string; failure_code: string | null }>(`select idempotency_key, state, failure_code from ops.transfer where idempotency_key like $1 order by idempotency_key`, [like]);
const casesOf = (kind: string, key: string) => rows<{ status: string }>(`select status from ops.case where kind = $1 and dedupe_key like $2`, [kind, key]);
const refsOf = (e: string) => rows<{ entity_type: string }>(`select entity_type from ops.external_ref where entity_id = $1`, [e]);
const markersOf = (e: string) => rows<{ kind: string; seq: number }>(`select kind, seq from ops.workflow_marker where subject_id = $1 and kind in ($2, $3) order by kind, seq`, [e, PERDIEM_OPEN_ATTEMPT, PERDIEM_OPEN_OUTCOME]);
const wfId = (p: string) => `${p}-${uuidv7(NOW)}`;

describe('TST-WAL-012: the module', () => {
  it('spells the code once, and reads closed rows with and without the lock', async () => {
    expect(MEMBER_CLOSED).toBe('MEMBER_CLOSED');
    const a = await student();
    const b = await student({ status: 'closed' });
    expect(await noneClosed(db, [a.partyId])).toBe(true);
    expect(await noneClosed(db, [a.partyId, b.partyId])).toBe(false);
    expect(await noneClosed(db, [uuidv7(NOW)])).toBe(true);
    expect(await anyClosed(db, [a.partyId])).toBe(false);
    expect(await anyClosed(db, [a.partyId, b.partyId])).toBe(true);
  });

  it('source guard: noneClosed takes `for share` on the user rows', () => {
    const src = readFileSync(new URL('./member-closed.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/identity\.user_account where party_id = any\(\$1::uuid\[\]\) order by party_id for share/);
  });
});

describe('TST-WAL-012: open', () => {
  it('a closed member: 404, no openAccount call, no ref, no marker, no case; an active member opens as today', async () => {
    const closed = await student({ status: 'closed' });
    const e = await codeOf(service().open({ enrolmentId: closed.enrolmentId }, NOW));
    expect(e).toMatchObject({ code: 'NOT_FOUND', message: 'Enrolment not found' });
    expect(bank.opens).toBe(0);
    expect(await refsOf(closed.enrolmentId)).toEqual([]);
    expect(await markersOf(closed.enrolmentId)).toEqual([]);
    expect(await casesOf(PERDIEM_OPEN_UNCONFIRMED_CASE, `per-diem-open:${closed.enrolmentId}:%`)).toEqual([]);

    const active = await student();
    const r = await service().open({ enrolmentId: active.enrolmentId }, NOW);
    expect(r).toMatchObject({ status: 'open', created: true });
    expect(bank.opens).toBe(1);
    expect((await refsOf(active.enrolmentId)).map((x) => x.entity_type).sort()).toEqual(['perdiem_account', 'perdiem_card', 'perdiem_owner']);
  });

  it('a stored account is returned for a closed member: the stored answer comes before the check', async () => {
    const s = await student({ account: true });
    await closeUser(s.partyId);
    expect(await service().open({ enrolmentId: s.enrolmentId }, NOW)).toMatchObject({ created: false, status: 'open' });
    expect(bank.opens).toBe(0);
  });

  it('(B): closed between the attempt and the bank call, a first call is refused with no bank call and its attempt ends `refused`', async () => {
    const s = await student();
    let transactions = 0;
    const hooked: Database = {
      query: (t, p) => db.query(t, p),
      transaction: async <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> => {
        const r = await db.transaction(fn);
        transactions += 1;
        if (transactions === 1) await closeUser(s.partyId);
        return r;
      },
    };
    expect(await codeOf(service(hooked).open({ enrolmentId: s.enrolmentId }, NOW))).toMatchObject({ code: 'NOT_FOUND', message: 'Enrolment not found' });
    expect(bank.opens).toBe(0);
    expect(await refsOf(s.enrolmentId)).toEqual([]);
    expect(await markersOf(s.enrolmentId)).toEqual([
      { kind: PERDIEM_OPEN_ATTEMPT, seq: 1 },
      { kind: PERDIEM_OPEN_OUTCOME, seq: 1 },
    ]);
    // Nothing is unresolved, so no case is needed; the next call is refused at (A) and writes nothing.
    expect(await casesOf(PERDIEM_OPEN_UNCONFIRMED_CASE, `per-diem-open:${s.enrolmentId}:%`)).toEqual([]);
    expect(await codeOf(service().open({ enrolmentId: s.enrolmentId }, NOW))).toMatchObject({ code: 'NOT_FOUND' });
    expect((await markersOf(s.enrolmentId)).length).toBe(2);
  });

  it('(B) as a REPLAY: closed between (A) and (B), no bank call, NO outcome is written, the attempt stays unresolved and a case opens for staff', async () => {
    const s = await student();
    // Written at NOW, as `open` writes it, so it is within the call window: (A) admits a replay of seq 1.
    await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, created_at) values ($1, $2, 1, 'attempt', $3)`, [PERDIEM_OPEN_ATTEMPT, s.enrolmentId, NOW]);
    let transactions = 0;
    const hooked: Database = {
      query: (t, p) => db.query(t, p),
      transaction: async <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> => {
        const r = await db.transaction(fn);
        transactions += 1;
        if (transactions === 1) await closeUser(s.partyId);
        return r;
      },
    };
    expect(await codeOf(service(hooked).open({ enrolmentId: s.enrolmentId }, NOW))).toMatchObject({ code: 'NOT_FOUND', message: 'Enrolment not found' });
    expect(transactions).toBe(2); // it reached (B): (A) admitted the replay
    expect(bank.opens).toBe(0);
    expect(await markersOf(s.enrolmentId)).toEqual([{ kind: PERDIEM_OPEN_ATTEMPT, seq: 1 }]);
    expect(await unresolvedOpenAttempts(db, s.enrolmentId)).toEqual([1]);
    expect(await casesOf(PERDIEM_OPEN_UNCONFIRMED_CASE, `per-diem-open:${s.enrolmentId}:1`)).toEqual([{ status: 'open' }]);
  });

  it('a REPLAY of an unresolved attempt for a closed member: no bank call and no new attempt, but the attempt is NOT hidden: it stays unresolved and a case opens for staff', async () => {
    const s = await student();
    // An attempt written before the member closed (the bank may or may not have been reached): no refs, no outcome.
    await putMarker(db, { kind: PERDIEM_OPEN_ATTEMPT, subjectId: s.enrolmentId, seq: 1, value: 'attempt' });
    await closeUser(s.partyId);
    expect(await codeOf(service().open({ enrolmentId: s.enrolmentId }, NOW))).toMatchObject({ code: 'NOT_FOUND', message: 'Enrolment not found' });
    expect(bank.opens).toBe(0);
    expect(await markersOf(s.enrolmentId)).toEqual([{ kind: PERDIEM_OPEN_ATTEMPT, seq: 1 }]);
    expect(await refsOf(s.enrolmentId)).toEqual([]);
    const c = await casesOf(PERDIEM_OPEN_UNCONFIRMED_CASE, `per-diem-open:${s.enrolmentId}:1`);
    expect(c).toEqual([{ status: 'open' }]);
    // Again: the same case, not a second one.
    await codeOf(service().open({ enrolmentId: s.enrolmentId }, NOW));
    expect(await casesOf(PERDIEM_OPEN_UNCONFIRMED_CASE, `per-diem-open:${s.enrolmentId}:%`)).toHaveLength(1);
  });

  it('source guard: lock order and transaction shape: `org.member for update`, then `for share` on the user row, before the attempt and before the bank call', () => {
    const src = readFileSync(new URL('./member-accounts.ts', import.meta.url), 'utf8');
    expect(src.match(/noneClosed\(tx, /g)?.length).toBe(2);
    const a = src.slice(src.indexOf('private async admit'), src.indexOf('private async call'));
    expect(a.indexOf('lockEnrolment')).toBeLessThan(a.indexOf('noneClosed'));
    expect(a.indexOf('noneClosed')).toBeLessThan(a.indexOf('putAttempt'));
    expect(a.indexOf('noneClosed')).toBeLessThan(a.indexOf('homeOf'));
    const b = src.slice(src.indexOf('private async call'), src.indexOf('Best effort, outside any transaction'));
    expect(b.indexOf('lockEnrolment')).toBeLessThan(b.indexOf('noneClosed'));
    expect(b.indexOf('noneClosed')).toBeLessThan(b.indexOf('port.openAccount'));
    expect(src).toMatch(/Lock order/);
  });
});

describe('TST-WAL-012: the allowance credit', () => {
  it('closed after admission: no move and no account call, the leg failed MEMBER_CLOSED, `rejected` MEMBER_CLOSED, no stuck case; a replay makes no call and answers the identical reason', async () => {
    const s = await student({ account: true });
    const key = wfId('allow');
    transfers.afterSubmit = () => closeUser(s.partyId);
    const first = await creditPerDiem(creditDeps(), { key, enrolmentId: s.enrolmentId, amount: usd(2_500n) }, NOW);
    expect(first).toMatchObject({ status: 'rejected', reason: MEMBER_CLOSED });
    expect(bank.moves).toEqual([]);
    expect(bank.accountReads).toBe(0);
    expect(bank.statusReads).toBe(0);
    expect(await transferRows(key)).toEqual([{ idempotency_key: key, state: 'failed', failure_code: MEMBER_CLOSED }]);
    expect(await casesOf(CREDIT_STUCK, creditStuckKey(key))).toEqual([]);

    const again = await creditPerDiem(creditDeps(), { key, enrolmentId: s.enrolmentId, amount: usd(2_500n) }, NOW);
    expect(again).toMatchObject({ status: 'rejected', reason: MEMBER_CLOSED });
    expect(again.reason).toBe(first.reason);
    expect(bank.moves).toEqual([]);
    expect(bank.accountReads).toBe(0);
    expect(await casesOf(CREDIT_STUCK, creditStuckKey(key))).toEqual([]);
  });

  it('a NEW credit to an already closed member is refused at admission by the plain read: rejected MEMBER_CLOSED, no transfer row, no call', async () => {
    const s = await student({ account: true });
    await closeUser(s.partyId);
    const keys = [wfId('allow'), wfId('allow'), wfId('allow')];
    for (const key of keys) {
      expect(await creditPerDiem(creditDeps(), { key, enrolmentId: s.enrolmentId, amount: usd(2_500n) }, NOW)).toMatchObject({ status: 'rejected', reason: MEMBER_CLOSED });
    }
    for (const key of keys) expect(await transferRows(key)).toEqual([]);
    expect(bank.moves).toEqual([]);
    expect(bank.accountReads).toBe(0);
  });

  it('a NEW credit refused at admission while a `created` row exists under the key returns that row\'s id', async () => {
    const s = await student({ account: true });
    const key = wfId('allow');
    const t = await transfers.create({ idempotencyKey: key, kind: 'allowance', toPartyId: s.partyId, amount: usd(2_500n), note: creditNote(s.enrolmentId, HOME) }, NOW);
    await closeUser(s.partyId);
    const r = await creditPerDiem(creditDeps(), { key, enrolmentId: s.enrolmentId, amount: usd(2_500n) }, NOW);
    expect(r).toMatchObject({ status: 'rejected', reason: MEMBER_CLOSED, transferId: t.id });
  });

  it('a credit whose leg has a payment ref and whose member closes afterwards resumes: moveStatus is called, never a refusal', async () => {
    const s = await student({ account: true, funds: 0n });
    const key = wfId('allow');
    bank.pendingPayment(key);
    expect(await creditPerDiem(creditDeps(), { key, enrolmentId: s.enrolmentId, amount: usd(2_500n) }, NOW)).toMatchObject({ status: 'pending' });
    await closeUser(s.partyId);
    bank.resetCalls();
    const r = await creditPerDiem(creditDeps(), { key, enrolmentId: s.enrolmentId, amount: usd(2_500n) }, NOW);
    expect(r.reason).toBeUndefined();
    expect(r.status).not.toBe('rejected');
    expect(bank.statusReads).toBe(1);
    expect(bank.moves).toEqual([]);
  });
});

describe('TST-WAL-012: the per-diem move', () => {
  const input = (wf: string, a: Student, b: Student) => ({ workflowId: wf, senderEnrolmentId: a.enrolmentId, recipientEnrolmentId: b.enrolmentId, amount: usd(2_500n) });

  it('a NEW move whose recipient is already closed: 404, no `out` row, no call; three fresh workflow ids leave zero transfer rows', async () => {
    const a = await student({ account: true, funds: 10_000n });
    const b = await student({ account: true, status: 'closed' });
    for (const wf of [wfId('mv'), wfId('mv'), wfId('mv')]) {
      expect(await codeOf(runPerDiemMove(moveDeps(), input(wf, a, b), NOW))).toMatchObject({ code: 'NOT_FOUND', message: 'Enrolment not found' });
      expect(await transferRows(`${wf}:%`)).toEqual([]);
    }
    expect(bank.moves).toEqual([]);
    expect(bank.accountReads).toBe(0);
  });

  it('the recipient closes AFTER admission: no move and no account call, `out` failed MEMBER_CLOSED, 404, NO stuck case; a replay makes no call, runs no undo, answers the same and opens no case', async () => {
    const a = await student({ account: true, funds: 10_000n });
    const b = await student({ account: true });
    const wf = wfId('mv');
    transfers.afterSubmit = () => closeUser(b.partyId);
    expect(await codeOf(runPerDiemMove(moveDeps(), input(wf, a, b), NOW))).toMatchObject({ code: 'NOT_FOUND', message: 'Enrolment not found' });
    expect(bank.moves).toEqual([]);
    expect(bank.accountReads).toBe(0);
    expect(await transferRows(`${wf}:%`)).toEqual([{ idempotency_key: legKey(wf, 'out'), state: 'failed', failure_code: MEMBER_CLOSED }]);
    expect(await casesOf('per_diem_move_stuck', moveStuckKey(wf))).toEqual([]);

    expect(await codeOf(runPerDiemMove(moveDeps(), input(wf, a, b), NOW))).toMatchObject({ code: 'NOT_FOUND', message: 'Enrolment not found' });
    expect(bank.moves).toEqual([]);
    expect(bank.accountReads).toBe(0);
    expect(await transferRows(`${wf}:%`)).toHaveLength(1);
    expect(await casesOf('per_diem_move_stuck', moveStuckKey(wf))).toEqual([]);
  });

  it('the SENDER of a move refused for a closed recipient can close: the move reads as ended and no case blocks', async () => {
    const m = await register(`+1212555${String(4000 + seq++)}`);
    const sender = await enrolMember(m);
    const b = await student({ account: true });
    const wf = wfId('mv');
    transfers.afterSubmit = () => closeUser(b.partyId);
    await codeOf(runPerDiemMove(moveDeps(), input(wf, sender, b), NOW));
    expect(await transferRows(`${wf}:%`)).toMatchObject([{ state: 'failed', failure_code: MEMBER_CLOSED }]);
    closeAtBank(sender);
    const r = await dispatch(app, { method: 'POST', url: '/v1/me/closure', headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': `closure-${uuidv7()}`, 'x-step-up': m.stepUp }, rawBody: '', now: NOW });
    expect(r.body).toMatchObject({ state: 'closed' });
  });

  it('`out` settled before the recipient closed: the replay still sends `in` (resuming is never refused)', async () => {
    const a = await student({ account: true, funds: 10_000n });
    const b = await student({ account: true });
    const wf = wfId('mv');
    bank.moveOverride = (k) => (k === legKey(wf, 'in') ? new MemberAccountError('PROVIDER_UNAVAILABLE', 'scripted') : undefined);
    expect(await codeOf(runPerDiemMove(moveDeps(), input(wf, a, b), NOW))).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await transferRows(`${wf}:%`)).map((t) => [t.idempotency_key.split(':').pop(), t.state])).toEqual([['in', 'submitted'], ['out', 'settled']]);
    await closeUser(b.partyId);
    bank.resetCalls();
    expect(await runPerDiemMove(moveDeps(), input(wf, a, b), NOW)).toMatchObject({ status: 'settled' });
    expect(bank.moves).toEqual([legKey(wf, 'in')]);
  });

  it('an `out` leg with a payment ref stored and the recipient closed afterwards: the replay calls moveStatus, never refuses, and settles by the bank answer', async () => {
    const a = await student({ account: true, funds: 10_000n });
    const b = await student({ account: true });
    const wf = wfId('mv');
    bank.pendingPayment(legKey(wf, 'out'));
    expect(await runPerDiemMove(moveDeps(), input(wf, a, b), NOW)).toMatchObject({ status: 'pending', waitingOn: 'out' });
    await closeUser(b.partyId);
    bank.resetCalls();
    const r = await runPerDiemMove(moveDeps(), input(wf, a, b), NOW);
    expect(bank.statusReads).toBe(1);
    expect(bank.moves).not.toContain(legKey(wf, 'out'));
    expect(r.status).not.toBe('failed');
    expect((await transferRows(legKey(wf, 'out')))[0]!.failure_code).not.toBe(MEMBER_CLOSED);
  });
});

describe('TST-WAL-012: with the closure, in either order', () => {
  it('credit first leaves the closure blocked; closure first refuses the credit with no bank call: never a `sent` credit and a closed account', async () => {
    const m = await register(`+1212555${String(5000 + seq++)}`);
    const e = await enrolMember(m);
    const key = wfId('allow');
    bank.pendingPayment(key);
    expect(await creditPerDiem(creditDeps(), { key, enrolmentId: e.enrolmentId, amount: usd(2_500n) }, NOW)).toMatchObject({ status: 'pending' });
    closeAtBank(e);
    const close = () => dispatch(app, { method: 'POST', url: '/v1/me/closure', headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': `closure-${uuidv7()}`, 'x-step-up': m.stepUp }, rawBody: '', now: NOW });
    expect((await close()).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect((await rows<{ status: string }>(`select status::text from identity.user_account where party_id = $1`, [m.partyId]))[0]!.status).toBe('active');

    const m2 = await register(`+1212555${String(5000 + seq++)}`);
    const e2 = await enrolMember(m2);
    closeAtBank(e2);
    expect((await dispatch(app, { method: 'POST', url: '/v1/me/closure', headers: { authorization: `Bearer ${m2.access}`, 'idempotency-key': `closure-${uuidv7()}`, 'x-step-up': m2.stepUp }, rawBody: '', now: NOW })).body).toMatchObject({ state: 'closed' });
    bank.resetCalls();
    const key2 = wfId('allow');
    expect(await creditPerDiem(creditDeps(), { key: key2, enrolmentId: e2.enrolmentId, amount: usd(2_500n) }, NOW)).toMatchObject({ status: 'rejected', reason: MEMBER_CLOSED });
    expect(bank.moves).toEqual([]);
    expect(await transferRows(key2)).toEqual([]);
  });
});

// ---- a registered member with a per-diem account CLOSED at the bank (so the closure's bank gate passes) ----

interface Registered {
  partyId: string;
  access: string;
  stepUp: string;
}
async function register(phone: string): Promise<Registered> {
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
  return { partyId: principal.partyId, access, stepUp };
}
/** The member's enrolment with an OPEN, funded per-diem account; a test closes the account at the bank (`closeAtBank`) when it is the closure's turn. */
const enrolMember = (m: Registered): Promise<Student> => student({ partyId: m.partyId, account: true, funds: 10_000n });
const closeAtBank = (s: Student): void => bank.setStatus(s.accountRef!, 'closed');
