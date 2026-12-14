// TST-WAL-010 and TST-ADM-005 (T-1338): staff resolve an unconfirmed per-diem open from the ops queue. `per_diem_open_unconfirmed` and
// `per_diem_closure_blocked` are listed with their summaries; resolving the open case writes outcome `absent` for its seq in the decision's
// transaction (after `org.member for update`), refused 409 when a ref now exists or when a replay or bank-answered marker exists for the seq;
// dismissing writes nothing. The attempt and the case are written through `MemberAccountService.open` with a bank that loses the answer
// before doing any work.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountError, MemberAccountSimulator, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type MemberAccountErrorCode, type OpenedMemberAccount, type OpenMemberAccountInput } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { staffFor } from '../test-staff.ts';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey } from '../wallet/closure.ts';
import { MemberAccountService, OPEN_CALL_WINDOW_MS, OPEN_SETTLE_MS, PERDIEM_ACCOUNT_REF, PERDIEM_OPEN_BANK_ANSWERED, PERDIEM_OPEN_OUTCOME, PERDIEM_OPEN_REPLAY, PERDIEM_OPEN_UNCONFIRMED_CASE, perDiemKey, perDiemOpenUnconfirmedKey, PERDIEM_OPEN_ATTEMPT } from '../wallet/member-accounts.ts';
import type { OwnerDetailsReader } from '../wallet/sub-accounts.ts';
import type { OpsCase } from './cases.ts';

const NOW = new Date('2026-12-08T09:00:00Z');
/** Attempts are written at NOW; a decision is made once the last bank call for them has had time to settle (T-1338). */
const LATER = new Date(NOW.getTime() + OPEN_SETTLE_MS + 1_000);
const PROVIDER = 'simulator';
const HOME = 'h:chap1';
const OPS = { sub: 'ops-admin-a', roles: ['ops'] };
const FINANCE = { sub: 'finance-b', roles: ['finance'] };
const SUPPORT = { sub: 'support-1', roles: ['support'] };
type Who = { sub: string; roles: string[] };

interface Step {
  before?: Error;
  after?: Error;
  answer?: 'closed' | 'frozen';
}
const err = (code: MemberAccountErrorCode): MemberAccountError => new MemberAccountError(code, 'scripted');

/** The simulator with a script: one step per `openAccount` call, the error thrown before or after doing the work. */
class Bank extends MemberAccountSimulator {
  script: Step[] = [];
  override async openAccount(input: OpenMemberAccountInput, key: string): Promise<OpenedMemberAccount> {
    const step = this.script.shift();
    if (step?.before) throw step.before;
    const r = await super.openAccount(input, key);
    if (step?.after) throw step.after;
    return step?.answer && 'accountRef' in r ? { ...r, status: step.answer } : r;
  }
}

let db: TestDatabase;
let host: SimulatorHost;
let app: App;
let privateKey: CryptoKey;
let service: MemberAccountService;
let institutionId: string;
let seq = 0;
/** The app's clock: the staff token's lifetime is judged against it, so a call at another time moves it for the call. */
let clockNow = NOW;
let signing: Awaited<ReturnType<typeof generateSigningKey>>;
const bank = new Bank(fixedClock('2026-12-01T00:00:00Z'));
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const details = new Map<string, OpenMemberAccountInput['owner']>();
const owners: OwnerDetailsReader = {
  read: async (partyId) => {
    const o = details.get(partyId);
    return o ? { owner: o } : undefined;
  },
};
/** Every statement the staff app runs inside a transaction, in order, while `log` is on. */
const statements: string[] = [];
/** When set, a statement matching it throws this error (as the driver would for a lock another transaction holds). */
const failing: { re?: RegExp | undefined; error?: Error | undefined } = {};

interface Member {
  partyId: string;
  access: string;
  stepUp: string;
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
  return { partyId: principal.partyId, access, stepUp };
}
const member = () => register(`+1212555${String(4000 + seq++)}`);
const close = (m: Member) => dispatch(app, { method: 'POST', url: '/v1/me/closure', headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': `closure-${uuidv7()}`, 'x-step-up': m.stepUp }, rawBody: '', now: NOW });

async function enrol(m: Member): Promise<string> {
  const id = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, institutionId, m.partyId]);
  seq += 1;
  details.set(m.partyId, { firstName: 'Noa', lastName: 'Example', email: `pdo${seq}@example.test`, mobile: `+97250128${String(1000 + seq)}` });
  return id;
}

const token = (who: Who, at: Date) =>
  staffFor(db, who.sub, who.roles, { key: privateKey, now: at }).then((x) => x.token(at));
const staff = async (who: Who, method: string, url: string, body?: unknown, at: Date = NOW) => {
  clockNow = at;
  try {
    return await dispatch(app, { method, url: `/v1${url}`, headers: { authorization: `Bearer ${await token(who, at)}` }, rawBody: body === undefined ? '' : JSON.stringify(body), now: at });
  } finally {
    clockNow = NOW;
  }
};
const list = async (query = '') => ((await staff(SUPPORT, 'GET', `/admin/cases${query}`)).body as { items: OpsCase[] }).items;
const decide = (who: Who, id: string, decision: 'resolved' | 'dismissed', note = 'Finance asked the bank: no account exists for this student', at: Date = LATER) => staff(who, 'POST', `/admin/cases/${id}/decisions`, { decision, note }, at);
const openCaseOf = async (e: string, n = 1) => (await db.query<{ id: string; status: string; payload: Record<string, unknown> }>(`select id, status::text, payload from ops.case where kind = $1 and dedupe_key = $2`, [PERDIEM_OPEN_UNCONFIRMED_CASE, perDiemOpenUnconfirmedKey(e, n)])).rows[0]!;
const outcomes = async (e: string) => (await db.query<{ seq: number; value: string }>(`select seq, value from ops.workflow_marker where kind = $1 and subject_id = $2 order by seq`, [PERDIEM_OPEN_OUTCOME, e])).rows.map((x) => `${x.seq}:${x.value}`);
const audits = async (caseId: string) => (await db.query<{ action: string; payload: Record<string, unknown> }>(`select action, payload from audit.entry where subject = $1 and action in ('case.resolved', 'case.dismissed') order by seq`, [caseId])).rows;
const markerCount = async () => Number((await db.query<{ n: string }>('select count(*) as n from ops.workflow_marker')).rows[0]!.n);
const userStatus = async (m: Member) => (await db.query<{ status: string }>(`select status::text as status from identity.user_account where party_id = $1`, [m.partyId])).rows[0]!.status;
const caseStatus = async (id: string) => (await db.query<{ status: string }>('select status::text as status from ops.case where id = $1', [id])).rows[0]!.status;

/** The bank loses the answer before doing any work: the attempt is committed, no ref, the case opens. */
async function lose(e: string): Promise<void> {
  bank.script.push({ before: err('PROVIDER_UNAVAILABLE') });
  await expect(service.open({ enrolmentId: e }, NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
}
/** An enrolment with one lost attempt, its member, and its open case. */
async function stuck(): Promise<{ m: Member; e: string; caseId: string }> {
  const m = await member();
  const e = await enrol(m);
  await lose(e);
  return { m, e, caseId: (await openCaseOf(e)).id };
}

beforeAll(async () => {
  db = await createTestDatabase();
  signing = await generateSigningKey();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  host.registry.register('member-account', PROVIDER, () => bank);
  host.registry.bind({ capability: 'member-account', market: 'US', provider: PROVIDER, mode: 'sandbox' });
  // The app's database records each statement a transaction runs, so a test can see the lock order of a decision.
  const recording: Database = {
    query: (t, p) => db.query(t, p),
    transaction: (fn) => db.transaction((tx) => fn({ query: ((t: string, p?: readonly unknown[]) => {
      statements.push(t);
      if (failing.re?.test(t)) throw failing.error;
      return tx.query(t, p);
    }) as SqlClient['query'] })),
  };
  app = createApp({ db: recording, registry: host.registry, market: 'US', signingKey: signing, issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => clockNow, flags: new StaticFlags(undefined, { 'wallet.enabled': true }), pii, identity: new PostgresIdentityRepository(db, pii) });
  service = new MemberAccountService({ db, flags: new StaticFlags(undefined, { 'wallet.perDiem': true }), port: bank, provider: PROVIDER, homeOf: async () => HOME, owners, eligible: async () => true });
  institutionId = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
}, 60_000);
afterAll(async () => db.close());
afterEach(() => {
  bank.script = [];
});

describe('TST-ADM-005: the per-diem closure cases join the queue', () => {
  it('lists per_diem_open_unconfirmed and per_diem_closure_blocked with their summaries, and ?kind= filters each', async () => {
    const { m, e, caseId } = await stuck();
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    const blocked = (await db.query<{ id: string }>(`select id from ops.case where kind = $1 and dedupe_key = $2`, [PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey(m.partyId)])).rows[0]!.id;
    const all = await list();
    expect(all.find((c) => c.id === caseId)).toMatchObject({ kind: PERDIEM_OPEN_UNCONFIRMED_CASE, status: 'open', summary: `open unconfirmed · attempt 1 · ${e}`, payload: { enrolmentId: e, seq: 1 } });
    expect(all.find((c) => c.id === blocked)).toMatchObject({ kind: PER_DIEM_CLOSURE_CASE, summary: `open unconfirmed · ${e}` });
    expect((await list('?kind=per_diem_open_unconfirmed')).map((c) => c.id)).toContain(caseId);
    expect((await list('?kind=per_diem_open_unconfirmed')).every((c) => c.kind === PERDIEM_OPEN_UNCONFIRMED_CASE)).toBe(true);
    expect((await list('?kind=per_diem_closure_blocked')).map((c) => c.id)).toContain(blocked);
    expect((await list('?kind=per_diem_closure_blocked')).every((c) => c.kind === PER_DIEM_CLOSURE_CASE)).toBe(true);
    expect((await staff(SUPPORT, 'GET', `/admin/cases/${caseId}`)).status).toBe(200);
  });
});

describe('TST-WAL-010: resolving an unconfirmed per-diem open', () => {
  it('ops resolves with a note: outcome absent for that seq, one audit row with the payload, and the member then closes', async () => {
    const { m, e, caseId } = await stuck();
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    const r = await decide(OPS, caseId, 'resolved');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: caseId, status: 'resolved', note: 'Finance asked the bank: no account exists for this student' });
    expect(await outcomes(e)).toEqual(['1:absent']);
    const rows = await audits(caseId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'case.resolved', payload: { kind: PERDIEM_OPEN_UNCONFIRMED_CASE, enrolmentId: e, seq: 1, outcome: 'absent', written: true } });
    expect((await close(m)).body).toMatchObject({ state: 'closed' });
    expect(await userStatus(m)).toBe('closed');
  });

  it('finance may resolve too', async () => {
    const { e, caseId } = await stuck();
    expect((await decide(FINANCE, caseId, 'resolved')).status).toBe(200);
    expect(await outcomes(e)).toEqual(['1:absent']);
  });

  it('dismissed writes no outcome: the attempt keeps blocking', async () => {
    const { m, e, caseId } = await stuck();
    expect((await decide(OPS, caseId, 'dismissed', 'Not sure yet')).status).toBe(200);
    expect(await outcomes(e)).toEqual([]);
    expect((await audits(caseId))[0]).toMatchObject({ action: 'case.dismissed' });
    expect((await audits(caseId))[0]!.payload).not.toHaveProperty('outcome');
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await userStatus(m)).toBe('active');
  });

  it('a support staff member: 403, nothing written', async () => {
    const { m, e, caseId } = await stuck();
    const before = await markerCount();
    expect((await decide(SUPPORT, caseId, 'resolved')).status).toBe(403);
    expect(await caseStatus(caseId)).toBe('open');
    expect(await outcomes(e)).toEqual([]);
    expect(await markerCount()).toBe(before);
    expect(await audits(caseId)).toEqual([]);
    expect((await close(m)).body).toMatchObject({ state: 'blocked' });
  });

  it('a ref stored before the decision (the replay found the account): 409, case still open, no outcome, no audit row', async () => {
    const { e, caseId } = await stuck();
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: e, provider: PROVIDER, externalId: `d:${e}` });
    const r = await decide(OPS, caseId, 'resolved');
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await caseStatus(caseId)).toBe('open');
    expect(await outcomes(e)).toEqual([]);
    expect(await audits(caseId)).toEqual([]);
    // Dismissing is still allowed: the account exists, the case has nothing left to say.
    expect((await decide(OPS, caseId, 'dismissed')).status).toBe(200);
  });

  it('an outcome already refused for that seq: the decision stands, the outcome stays refused, audit written false', async () => {
    const { e, caseId } = await stuck();
    expect(await putMarker(db, { kind: PERDIEM_OPEN_OUTCOME, subjectId: e, seq: 1, value: 'refused' })).toBe(true);
    expect((await decide(OPS, caseId, 'resolved')).status).toBe(200);
    expect(await outcomes(e)).toEqual(['1:refused']);
    expect((await audits(caseId))[0]).toMatchObject({ action: 'case.resolved', payload: { enrolmentId: e, seq: 1, outcome: 'absent', written: false } });
  });

  it('a later attempt (seq 2) still blocks after seq 1 was resolved absent', async () => {
    const { m, e, caseId } = await stuck();
    expect((await decide(OPS, caseId, 'resolved')).status).toBe(200);
    bank.script.push({ before: err('PROVIDER_UNAVAILABLE') });
    await expect(service.open({ enrolmentId: e }, NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await outcomes(e)).toEqual(['1:absent']);
    expect((await openCaseOf(e, 2)).status).toBe('open');
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await userStatus(m)).toBe('active');
  });

  it('resolving twice: the second answers 409 as a decided case does, and writes nothing again', async () => {
    const { e, caseId } = await stuck();
    expect((await decide(OPS, caseId, 'resolved')).status).toBe(200);
    const markers = await markerCount();
    const again = await decide(OPS, caseId, 'resolved');
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await markerCount()).toBe(markers);
    expect(await outcomes(e)).toEqual(['1:absent']);
    expect(await audits(caseId)).toHaveLength(1);
  });

  it('resolving per_diem_closure_blocked writes nothing but the decision and its audit row', async () => {
    const { m, e } = await stuck();
    await close(m);
    const id = (await db.query<{ id: string }>(`select id from ops.case where kind = $1 and dedupe_key = $2`, [PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey(m.partyId)])).rows[0]!.id;
    const before = await markerCount();
    expect((await decide(OPS, id, 'resolved', 'Looked at it')).status).toBe(200);
    expect(await markerCount()).toBe(before);
    expect(await outcomes(e)).toEqual([]);
    expect((await audits(id))[0]!.payload).not.toHaveProperty('outcome');
  });

  it('takes org.member for update after the case row, and reads the markers after that', async () => {
    const { caseId } = await stuck();
    statements.length = 0;
    expect((await decide(OPS, caseId, 'resolved')).status).toBe(200);
    const at = (re: RegExp) => statements.findIndex((s) => re.test(s));
    const caseRow = at(/update ops\.case set status/i);
    const lock = at(/from org\.member where id = \$1 for update nowait/i);
    const read = at(/from ops\.workflow_marker/i);
    const put = at(/insert into ops\.workflow_marker/i);
    expect(caseRow).toBeGreaterThanOrEqual(0);
    expect(lock).toBeGreaterThan(caseRow);
    expect(read).toBeGreaterThan(lock);
    expect(put).toBeGreaterThan(read);
  });

  it('a bank call holding the org.member lock (55P03): 409 open_in_progress, no outcome, no audit row, the case still open; any other error is not mapped', async () => {
    const { e, caseId } = await stuck();
    failing.re = /org\.member where id = \$1 for update nowait/i;
    failing.error = Object.assign(new Error('could not obtain lock on row in relation "member"'), { code: '55P03' });
    try {
      const r = await decide(OPS, caseId, 'resolved');
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', reason: 'open_in_progress' });
    } finally {
      failing.re = undefined;
    }
    expect(await caseStatus(caseId)).toBe('open');
    expect(await outcomes(e)).toEqual([]);
    expect(await audits(caseId)).toEqual([]);
    failing.re = /org\.member where id = \$1 for update nowait/i;
    failing.error = Object.assign(new Error('boom'), { code: '57014' });
    try {
      expect((await decide(OPS, caseId, 'resolved')).status).toBeGreaterThanOrEqual(500);
    } finally {
      failing.re = undefined;
    }
    expect(await caseStatus(caseId)).toBe('open');
    expect(await outcomes(e)).toEqual([]);
    // Once the lock is free the same decision goes through.
    expect((await decide(OPS, caseId, 'resolved')).status).toBe(200);
    expect(await outcomes(e)).toEqual(['1:absent']);
  });

  it('a case whose payload is not an enrolment id and a positive seq is refused 422 and nothing is written', async () => {
    const bad = uuidv7(NOW);
    await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, $2, 'bad-payload-1', 'medium', 'open', $3, $4)`, [bad, PERDIEM_OPEN_UNCONFIRMED_CASE, { enrolmentId: 'not-a-uuid', seq: 1 }, NOW]);
    const worse = uuidv7(NOW);
    await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, $2, 'bad-payload-2', 'medium', 'open', $3, $4)`, [worse, PERDIEM_OPEN_UNCONFIRMED_CASE, { enrolmentId: uuidv7(NOW), seq: 0 }, NOW]);
    const before = await markerCount();
    for (const id of [bad, worse]) {
      expect((await decide(OPS, id, 'resolved')).status).toBe(422);
      expect(await caseStatus(id)).toBe('open');
    }
    expect(await markerCount()).toBe(before);
  });
});

describe('T-1337 review: absent is refused against a replay or a bank answer', () => {
  it('a perdiem_open_replay marker for the seq: 409, case open, no outcome, no audit row', async () => {
    const { e, caseId } = await stuck();
    // A replay of open that is lost again writes the marker under the lock.
    bank.script.push({ before: err('PROVIDER_UNAVAILABLE') });
    await expect(service.open({ enrolmentId: e }, NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await getMarker(db, PERDIEM_OPEN_REPLAY, e, 1)).toBe('replay');
    const r = await decide(OPS, caseId, 'resolved');
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await caseStatus(caseId)).toBe('open');
    expect(await outcomes(e)).toEqual([]);
    expect(await audits(caseId)).toEqual([]);
    expect((await decide(OPS, caseId, 'dismissed')).status).toBe(200);
  });

  it('a perdiem_open_bank_answered marker, even when the case payload lost bankAnswered: 409', async () => {
    const m = await member();
    const e = await enrol(m);
    bank.script.push({ answer: 'closed' });
    await expect(service.open({ enrolmentId: e }, NOW)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    expect(await getMarker(db, PERDIEM_OPEN_BANK_ANSWERED, e, 1)).toBe('closed');
    const c = await openCaseOf(e);
    expect(c.payload).toMatchObject({ bankAnswered: 'closed' });
    await db.query(`update ops.case set payload = payload - 'bankAnswered' where id = $1`, [c.id]);
    const r = await decide(OPS, c.id, 'resolved');
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await caseStatus(c.id)).toBe('open');
    expect(await outcomes(e)).toEqual([]);
    expect(await audits(c.id)).toEqual([]);
  });

  it('a marker for another seq does not stop a resolution of this one', async () => {
    const { e, caseId } = await stuck();
    await putMarker(db, { kind: PERDIEM_OPEN_REPLAY, subjectId: e, seq: 2, value: 'replay' });
    expect((await decide(OPS, caseId, 'resolved')).status).toBe(200);
    expect(await outcomes(e)).toEqual(['1:absent']);
  });
});

describe('T-1338: no bank call after the open window, and absent only after it settles', () => {
  it('the decision answers 409 open_settling until OPEN_SETTLE_MS has passed since the attempt, then succeeds', async () => {
    const { e, caseId } = await stuck();
    for (const at of [NOW, new Date(NOW.getTime() + OPEN_SETTLE_MS - 1)]) {
      const r = await decide(OPS, caseId, 'resolved', undefined, at);
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', reason: 'open_settling' });
      expect(await caseStatus(caseId)).toBe('open');
      expect(await outcomes(e)).toEqual([]);
      expect(await audits(caseId)).toEqual([]);
    }
    expect((await decide(OPS, caseId, 'resolved', undefined, new Date(NOW.getTime() + OPEN_SETTLE_MS))).status).toBe(200);
    expect(await outcomes(e)).toEqual(['1:absent']);
  });

  it('the settle bound covers the call window and the bank client timeout', () => {
    expect(OPEN_SETTLE_MS).toBeGreaterThan(OPEN_CALL_WINDOW_MS + 15_000);
  });

  it('(B) makes no bank call for an attempt older than the window: the run moves to seq 2 and makes one call', async () => {
    const m = await member();
    const e = await enrol(m);
    const calls: { key: string; subjectId: string }[] = [];
    const real = bank.openAccount.bind(bank);
    bank.openAccount = async (input, key) => {
      calls.push({ key, subjectId: input.subjectId });
      return real(input, key);
    };
    let aged = false;
    const aging: Database = {
      query: (t, p) => db.query(t, p),
      transaction: (fn) =>
        db.transaction((tx) =>
          fn({
            query: (async (t: string, p?: readonly unknown[]) => {
              // The first attempt-age read is (B)'s, under the lock: the attempt turns two windows old just before it.
              if (!aged && /select created_at from ops\.workflow_marker/.test(t)) {
                aged = true;
                await tx.query(`update ops.workflow_marker set created_at = created_at - interval '2 minutes' where kind = $1 and subject_id = $2`, [PERDIEM_OPEN_ATTEMPT, e]);
              }
              return tx.query(t, p);
            }) as SqlClient['query'],
          }),
        ),
    };
    const late = new MemberAccountService({ db: aging, flags: new StaticFlags(undefined, { 'wallet.perDiem': true }), port: bank, provider: PROVIDER, homeOf: async () => HOME, owners, eligible: async () => true });
    try {
      expect(await late.open({ enrolmentId: e }, NOW)).toMatchObject({ created: true, status: 'open' });
    } finally {
      bank.openAccount = real;
    }
    expect(aged).toBe(true);
    expect(calls).toEqual([{ key: perDiemKey(e), subjectId: e }]);
    const attempts = (await db.query<{ seq: number }>(`select seq from ops.workflow_marker where kind = $1 and subject_id = $2 order by seq`, [PERDIEM_OPEN_ATTEMPT, e])).rows.map((x) => x.seq);
    expect(attempts).toEqual([1, 2]);
  });

  it('a replay of an old seq makes no call under that seq: a new seq starts, with the same key', async () => {
    const { e } = await stuck();
    const calls: string[] = [];
    const real = bank.openAccount.bind(bank);
    bank.openAccount = async (input, key) => {
      calls.push(key);
      return real(input, key);
    };
    try {
      // Young: a replay under seq 1 (marker written, no new attempt).
      bank.script.push({ before: err('PROVIDER_UNAVAILABLE') });
      await expect(service.open({ enrolmentId: e }, new Date(NOW.getTime() + 1_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      expect(await getMarker(db, PERDIEM_OPEN_REPLAY, e, 1)).toBe('replay');
      expect(calls).toHaveLength(1);
      // Old: no call under seq 1; seq 2 is a first call with the same key and finds the account.
      const old = new Date(NOW.getTime() + OPEN_CALL_WINDOW_MS + 1_000);
      expect(await service.open({ enrolmentId: e }, old)).toMatchObject({ created: true, status: 'open' });
    } finally {
      bank.openAccount = real;
    }
    expect(calls).toEqual([perDiemKey(e), perDiemKey(e)]);
    const seqs = (await db.query<{ seq: number }>(`select seq from ops.workflow_marker where kind = $1 and subject_id = $2 order by seq`, [PERDIEM_OPEN_ATTEMPT, e])).rows.map((x) => x.seq);
    expect(seqs).toEqual([1, 2]);
    expect(await getMarker(db, PERDIEM_OPEN_REPLAY, e, 2)).toBeUndefined();
  });

  it('the closure blocks a young attempt without opening a case, and opens one once the attempt is past the settle bound', async () => {
    const m = await member();
    const e = await enrol(m);
    // The attempt is written and the process dies before any answer: no case from open.
    await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, created_at) values ($1, $2, 1, 'attempt', $3)`, [PERDIEM_OPEN_ATTEMPT, e, NOW]);
    const caseCount = async () => (await db.query(`select 1 from ops.case where kind = $1 and dedupe_key = $2`, [PERDIEM_OPEN_UNCONFIRMED_CASE, perDiemOpenUnconfirmedKey(e, 1)])).rows.length;
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await caseCount()).toBe(0);
    // The service directly: the step-up token would have expired by then.
    const at = async (ms: number) => ({ body: await app.services.closure.close(m.partyId, new Date(NOW.getTime() + ms)) });
    expect((await at(OPEN_SETTLE_MS)).body).toMatchObject({ state: 'blocked' });
    expect(await caseCount()).toBe(0);
    expect((await at(OPEN_SETTLE_MS + 1)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await caseCount()).toBe(1);
  });
});

describe('T-1338: every unresolved attempt blocks, and a refusal needs every earlier outcome', () => {
  const caseKeys = async (e: string) => (await db.query<{ dedupe_key: string }>(`select dedupe_key from ops.case where kind = $1 and dedupe_key like $2 order by dedupe_key`, [PERDIEM_OPEN_UNCONFIRMED_CASE, `per-diem-open:${e}:%`])).rows.map((x) => x.dedupe_key);
  const closureAttempts = async (m: Member) => (await db.query<{ payload: { attempts?: { enrolmentId: string; seq: number }[] } }>(`select payload from ops.case where kind = $1 and dedupe_key = $2`, [PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey(m.partyId)])).rows[0]?.payload.attempts;
  const closeAt = async (m: Member, ms: number) => app.services.closure.close(m.partyId, new Date(NOW.getTime() + ms));

  it('seq 1 lost after the bank opened the account, then a retry 90 s later is refused: the refusal is not an outcome, both seqs block and are listed, seq 1 gets its case after the settle bound', async () => {
    const m = await member();
    const e = await enrol(m);
    bank.script.push({ after: err('PROVIDER_UNAVAILABLE') });
    await expect(service.open({ enrolmentId: e }, NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    bank.script.push({ before: err('VALIDATION_FAILED') });
    await expect(service.open({ enrolmentId: e }, new Date(NOW.getTime() + 90_000))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    // No `refused` for seq 2: seq 1 has no outcome, so the refusal is not definite.
    expect(await outcomes(e)).toEqual([]);
    expect(await closeAt(m, 91_000)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await closureAttempts(m)).toEqual([{ enrolmentId: e, seq: 1 }, { enrolmentId: e, seq: 2 }]);
    // `open` opened both cases at once (each was ambiguous). Seq 1's case write is lost here, as after a crash: the closure opens it, after the settle bound.
    expect(await caseKeys(e)).toEqual([perDiemOpenUnconfirmedKey(e, 1), perDiemOpenUnconfirmedKey(e, 2)]);
    await db.query(`delete from ops.case where kind = $1 and dedupe_key = $2`, [PERDIEM_OPEN_UNCONFIRMED_CASE, perDiemOpenUnconfirmedKey(e, 1)]);
    await closeAt(m, OPEN_SETTLE_MS - 1);
    expect(await caseKeys(e)).toEqual([perDiemOpenUnconfirmedKey(e, 2)]);
    expect(await closeAt(m, OPEN_SETTLE_MS + 1)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await caseKeys(e)).toEqual([perDiemOpenUnconfirmedKey(e, 1), perDiemOpenUnconfirmedKey(e, 2)]);
    expect(await userStatus(m)).toBe('active');
  });

  it('staff resolving both seqs lifts the block; resolving only one does not', async () => {
    const m = await member();
    const e = await enrol(m);
    await lose(e);
    bank.script.push({ before: err('PROVIDER_UNAVAILABLE') });
    await expect(service.open({ enrolmentId: e }, new Date(NOW.getTime() + 90_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const c1 = (await openCaseOf(e, 1)).id;
    const c2 = (await openCaseOf(e, 2)).id;
    expect((await decide(OPS, c1, 'resolved', undefined, LATER)).status).toBe(200);
    expect(await closeAt(m, OPEN_SETTLE_MS + 91_000)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect((await decide(OPS, c2, 'resolved', undefined, new Date(NOW.getTime() + 90_000 + OPEN_SETTLE_MS))).status).toBe(200);
    expect(await outcomes(e)).toEqual(['1:absent', '2:absent']);
    expect(await closeAt(m, 2 * OPEN_SETTLE_MS)).toMatchObject({ state: 'closed' });
  });

  it('a refusal on seq 2 is definite when seq 1 already has an outcome', async () => {
    const m = await member();
    const e = await enrol(m);
    await lose(e);
    expect((await decide(OPS, (await openCaseOf(e, 1)).id, 'resolved')).status).toBe(200);
    bank.script.push({ before: err('VALIDATION_FAILED') });
    await expect(service.open({ enrolmentId: e }, LATER)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await outcomes(e)).toEqual(['1:absent', '2:refused']);
    expect(await closeAt(m, OPEN_SETTLE_MS * 2)).toMatchObject({ state: 'closed' });
  });

  it('the live clock moves past the window between (A) and (B): no bank call for that seq, and seq 2 is used', async () => {
    const m = await member();
    const e = await enrol(m);
    const calls: string[] = [];
    const real = bank.openAccount.bind(bank);
    bank.openAccount = async (input, key) => {
      calls.push(key);
      return real(input, key);
    };
    let offset = 0;
    let delayed = false;
    const hooked: Database = {
      query: (t, p) => db.query(t, p),
      transaction: (fn) =>
        db.transaction((tx) =>
          fn({
            query: (async (t: string, p?: readonly unknown[]) => {
              // (B)'s first age read: the call was held up two windows since (A). The delay ends once seq 2 is written.
              if (!delayed && /select created_at from ops\.workflow_marker/.test(t)) {
                delayed = true;
                offset = 2 * OPEN_CALL_WINDOW_MS;
              }
              else if (offset > 0 && /insert into ops\.workflow_marker/.test(t)) offset = 0;
              return tx.query(t, p);
            }) as SqlClient['query'],
          }),
        ),
    };
    const svc = new MemberAccountService({ db: hooked, flags: new StaticFlags(undefined, { 'wallet.perDiem': true }), port: bank, provider: PROVIDER, homeOf: async () => HOME, owners, eligible: async () => true, clock: { now: () => new Date(NOW.getTime() + offset) } });
    try {
      expect(await svc.open({ enrolmentId: e }, NOW)).toMatchObject({ created: true, status: 'open' });
    } finally {
      bank.openAccount = real;
    }
    expect(calls).toEqual([perDiemKey(e)]);
    const seqs = (await db.query<{ seq: number }>(`select seq from ops.workflow_marker where kind = $1 and subject_id = $2 order by seq`, [PERDIEM_OPEN_ATTEMPT, e])).rows.map((x) => x.seq);
    expect(seqs).toEqual([1, 2]);
  });
});
