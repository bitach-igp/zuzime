// TST-WAL-010 and TST-WAL-012 (T-1337): a per-diem open whose bank answer was lost is never invisible to the closure. `open()` commits a numbered
// `perdiem_open_attempt` marker before the bank call; the closure reads an unresolved attempt as `open_unconfirmed`. Over PGlite and a
// MemberAccountSimulator whose `openAccount` is scripted to throw chosen errors before or after doing the work, with a call-counting spy.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountError, MemberAccountSimulator, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type MemberAccountErrorCode, type MemberAccountView, type OpenedMemberAccount, type OpenMemberAccountInput } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey } from './closure.ts';
import { MemberAccountService, OPEN_OUTCOMES, OPEN_SETTLE_MS, PERDIEM_OPEN_BANK_ANSWERED, PERDIEM_OPEN_REPLAY, PERDIEM_OPEN_ATTEMPT, PERDIEM_OPEN_OUTCOME, PERDIEM_OPEN_UNCONFIRMED_CASE, perDiemKey, perDiemOpenUnconfirmedKey, unresolvedOpenAttempt } from './member-accounts.ts';
import type { OwnerDetailsReader } from './sub-accounts.ts';

const NOW = new Date('2026-12-08T09:00:00Z');
/** T-1338: after the attempt's settle bound, when the closure opens the unconfirmed case itself. */
const LATER = new Date(NOW.getTime() + OPEN_SETTLE_MS + 1_000);
const PROVIDER = 'simulator';
const HOME = 'h:chap1';

interface Step {
  before?: Error;
  after?: Error;
  /** Answer with this status instead of the account's own (a closed or frozen account). */
  answer?: 'closed' | 'frozen';
}
const err = (code: MemberAccountErrorCode): MemberAccountError => new MemberAccountError(code, 'scripted');

/** The simulator with a script (one step per `openAccount` call), a call spy, and a hook on the n-th `account` read. */
class Bank extends MemberAccountSimulator {
  calls: { key: string; subjectId: string }[] = [];
  /** Distinct accounts the simulator answered, by subject (the enrolment id). */
  opened = new Map<string, string[]>();
  script: Step[] = [];
  /** Called when a scripted error is thrown, before it propagates. */
  onThrow: (() => void) | undefined;
  private armed: { left: number; run: () => Promise<void> } | undefined;
  override async openAccount(input: OpenMemberAccountInput, key: string): Promise<OpenedMemberAccount> {
    this.calls.push({ key, subjectId: input.subjectId });
    const step = this.script.shift();
    if (step?.before) {
      this.onThrow?.();
      throw step.before;
    }
    const r = await super.openAccount(input, key);
    if ('accountRef' in r) this.opened.set(input.subjectId, [...new Set([...(this.opened.get(input.subjectId) ?? []), r.accountRef])]);
    if (step?.after) {
      this.onThrow?.();
      throw step.after;
    }
    return step?.answer && 'accountRef' in r ? { ...r, status: step.answer } : r;
  }
  armOnRead(n: number, run: () => Promise<void>): void {
    this.armed = { left: n, run };
  }
  override async account(ref: string): Promise<MemberAccountView> {
    if (this.armed && --this.armed.left === 0) {
      const { run } = this.armed;
      this.armed = undefined;
      await run();
    }
    return super.account(ref);
  }
  openedFor(subjectId: string): string[] {
    return this.opened.get(subjectId) ?? [];
  }
  callsFor(subjectId: string): { key: string; subjectId: string }[] {
    return this.calls.filter((c) => c.subjectId === subjectId);
  }
}

interface Ev {
  tx: number | undefined;
  sql: string;
}
/** Records every statement by client with a COMMIT marker after each transaction; `failOn` makes a matching statement inside a transaction throw once. */
class Recorder {
  events: Ev[] = [];
  failOn: RegExp | undefined;
  private nextTx = 1;
  private readonly base: Database;
  constructor(base: Database) {
    this.base = base;
  }
  readonly db: Database = {
    query: (t, p) => {
      this.events.push({ tx: undefined, sql: t });
      return this.base.query(t, p);
    },
    transaction: async <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> => {
      const id = this.nextTx++;
      const out = await this.base.transaction((raw) =>
        fn({
          query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
            this.events.push({ tx: id, sql: t });
            if (this.failOn?.test(t)) {
              this.failOn = undefined;
              throw new Error('simulated crash');
            }
            return raw.query<R>(t, p);
          },
        }),
      );
      this.events.push({ tx: id, sql: 'COMMIT' });
      return out;
    },
  };
  closureTx(): number | undefined {
    return this.events.find((e) => e.tx !== undefined && /identity\.user_account[\s\S]*for update/i.test(e.sql))?.tx;
  }
  reset(): void {
    this.events = [];
    this.failOn = undefined;
  }
}

let db: TestDatabase;
let host: SimulatorHost;
const bank = new Bank(fixedClock('2026-12-01T00:00:00Z'));
let app: App;
let recorded: App;
let rec: Recorder;
let service: MemberAccountService;
let recService: MemberAccountService;
let institutionId: string;
let seq = 0;
let signing: Awaited<ReturnType<typeof generateSigningKey>>;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

/** Owner details by party id; a test changes an entry to model details edited between attempts, or deletes it for "none stored". */
const details = new Map<string, OpenMemberAccountInput['owner']>();
let eligible = true;
const owners: OwnerDetailsReader = {
  read: async (partyId) => {
    const o = details.get(partyId);
    return o ? { owner: o } : undefined;
  },
};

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
const member = () => register(`+1212555${String(3000 + seq++)}`);
const close = (m: Member) => dispatch(app, { method: 'POST', url: '/v1/me/closure', headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': `closure-${uuidv7()}`, 'x-step-up': m.stepUp }, rawBody: '', now: NOW });
/** The service directly, at another time: the step-up token would have expired by then. */
const closeAt = async (m: Member, at: Date) => ({ body: await app.services.closure.close(m.partyId, at) });

/** An enrolment of the member with owner details of its own (the bank keeps one mobile per home). */
async function enrol(m: Member): Promise<string> {
  const id = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, institutionId, m.partyId]);
  seq += 1;
  details.set(m.partyId, { firstName: 'Noa', lastName: 'Example', email: `att${seq}@example.test`, mobile: `+97250127${String(1000 + seq)}` });
  return id;
}
const open = (e: string, s: MemberAccountService = service) => s.open({ enrolmentId: e }, NOW);
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
  throw new Error('expected a DomainError');
};
const markers = async (e: string) => (await db.query<{ kind: string; seq: number; value: string }>(`select kind, seq, value from ops.workflow_marker where subject_id = $1 and kind in ($2, $3) order by kind, seq`, [e, PERDIEM_OPEN_ATTEMPT, PERDIEM_OPEN_OUTCOME])).rows;
const attempts = async (e: string) => (await markers(e)).filter((x) => x.kind === PERDIEM_OPEN_ATTEMPT).map((x) => x.seq);
const outcomes = async (e: string) => (await markers(e)).filter((x) => x.kind === PERDIEM_OPEN_OUTCOME).map((x) => `${x.seq}:${x.value}`);
const refRows = async (e: string) => (await db.query<{ entity_type: string; external_id: string }>(`select entity_type, external_id from ops.external_ref where entity_id = $1 order by entity_type`, [e])).rows;
const unconfirmed = async (e: string) => (await db.query<{ dedupe_key: string; status: string; severity: string; payload: { enrolmentId?: string; seq?: number } }>(`select dedupe_key, status, severity, payload from ops.case where kind = $1 and dedupe_key like $2 order by dedupe_key`, [PERDIEM_OPEN_UNCONFIRMED_CASE, `per-diem-open:${e}:%`])).rows;
const closureCase = async (m: Member) => (await db.query<{ payload: { why?: string; attempts?: { enrolmentId: string; seq: number }[] } }>(`select payload from ops.case where kind = $1 and dedupe_key = $2`, [PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey(m.partyId)])).rows;
const userStatus = async (m: Member) => (await db.query<{ status: string }>(`select status::text as status from identity.user_account where party_id = $1`, [m.partyId])).rows[0]!.status;

function build(extra: object = {}): App {
  return createApp({ db, registry: host.registry, market: 'US', signingKey: signing, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true }), pii, identity: new PostgresIdentityRepository(db, pii), ...extra });
}
const serviceOn = (d: Database): MemberAccountService => new MemberAccountService({ db: d, flags: new StaticFlags(undefined, { 'wallet.perDiem': true }), port: bank, provider: PROVIDER, homeOf: async () => HOME, owners, eligible: async () => eligible });

beforeAll(async () => {
  db = await createTestDatabase();
  signing = await generateSigningKey();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  host.registry.register('member-account', PROVIDER, () => bank);
  host.registry.bind({ capability: 'member-account', market: 'US', provider: PROVIDER, mode: 'sandbox' });
  app = build();
  rec = new Recorder(db);
  recorded = build({ db: rec.db, identity: new PostgresIdentityRepository(rec.db, pii) });
  service = serviceOn(db);
  recService = serviceOn(rec.db);
  institutionId = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
}, 60_000);
afterAll(async () => db.close());
afterEach(() => {
  bank.script = [];
  bank.onThrow = undefined;
  eligible = true;
  rec.reset();
});

/** attempt 1 opens the account at the bank and loses the answer. */
async function lose(e: string, s: MemberAccountService = service): Promise<void> {
  bank.script.push({ after: err('PROVIDER_UNAVAILABLE') });
  expect(await codeOf(open(e, s))).toBe('PROVIDER_UNAVAILABLE');
}

describe('TST-WAL-010: an open whose bank answer was lost blocks the closure', () => {
  it('the markers and the case are spelled once', () => {
    expect([PERDIEM_OPEN_ATTEMPT, PERDIEM_OPEN_OUTCOME, PERDIEM_OPEN_UNCONFIRMED_CASE]).toEqual(['perdiem_open_attempt', 'perdiem_open_outcome', 'per_diem_open_unconfirmed']);
    expect([...OPEN_OUTCOMES]).toEqual(['refused', 'absent']);
    expect(perDiemOpenUnconfirmedKey('e1', 2)).toBe('per-diem-open:e1:2');
  });

  it('lost answer: 503, no ref, attempt 1 with no outcome, one case; the closure answers blocked PER_DIEM_OPEN (open_unconfirmed), user active', async () => {
    const m = await member();
    const e = await enrol(m);
    await lose(e);
    expect(bank.openedFor(e)).toHaveLength(1);
    expect(await refRows(e)).toEqual([]);
    expect(await attempts(e)).toEqual([1]);
    expect(await outcomes(e)).toEqual([]);
    expect(await unresolvedOpenAttempt(db, e)).toBe(1);
    const c = await unconfirmed(e);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ dedupe_key: perDiemOpenUnconfirmedKey(e, 1), status: 'open', severity: 'medium', payload: { enrolmentId: e, seq: 1 } });
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await userStatus(m)).toBe('active');
    const cc = await closureCase(m);
    expect(cc).toHaveLength(1);
    expect(cc[0]!.payload.why).toBe('open_unconfirmed');
    expect(cc[0]!.payload.attempts).toEqual([{ enrolmentId: e, seq: 1 }]);
  });

  it('a replay of open clears it: no attempt 2, the same key, the account the bank opened, refs stored; closed at the bank, the member closes', async () => {
    const m = await member();
    const e = await enrol(m);
    await lose(e);
    const r = await open(e);
    expect(await attempts(e)).toEqual([1]);
    const calls = bank.callsFor(e);
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.key)).toEqual([perDiemKey(e), perDiemKey(e)]);
    expect(calls[0]!.key).toBe(`perdiem-account:${e}`);
    expect(bank.openedFor(e)).toHaveLength(1);
    expect(r).toMatchObject({ created: true, accountRef: bank.openedFor(e)[0] });
    expect((await refRows(e)).map((x) => x.entity_type)).toEqual(['perdiem_account', 'perdiem_card', 'perdiem_owner']);
    expect(await unresolvedOpenAttempt(db, e)).toBeUndefined();
    bank.setStatus(bank.openedFor(e)[0]!, 'closed');
    expect((await close(m)).body).toMatchObject({ state: 'closed' });
  });

  it.each(['VALIDATION_FAILED', 'DUPLICATE_MOBILE', 'IDEMPOTENCY_CONFLICT'] as const)('a first call refused with %s records outcome refused, opens no case, and the member closes', async (code) => {
    const m = await member();
    const e = await enrol(m);
    bank.script.push({ before: err(code) });
    await codeOf(open(e));
    expect(await attempts(e)).toEqual([1]);
    expect(await outcomes(e)).toEqual(['1:refused']);
    expect(await unresolvedOpenAttempt(db, e)).toBeUndefined();
    expect(await unconfirmed(e)).toEqual([]);
    expect((await close(m)).body).toMatchObject({ state: 'closed' });
  });

  it('a first call answered IDEMPOTENCY_CONFLICT after an earlier attempt staff resolved absent stays ambiguous: the key is bound', async () => {
    const m = await member();
    const e = await enrol(m);
    await lose(e);
    await putMarker(db, { kind: PERDIEM_OPEN_OUTCOME, subjectId: e, seq: 1, value: 'absent' });
    bank.script.push({ before: err('IDEMPOTENCY_CONFLICT') });
    await codeOf(open(e));
    expect(await attempts(e)).toEqual([1, 2]);
    expect(await outcomes(e)).toEqual(['1:absent']);
    expect(await unresolvedOpenAttempt(db, e)).toBe(2);
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
  });

  it.each(['IDEMPOTENCY_CONFLICT', 'DUPLICATE_MOBILE', 'VALIDATION_FAILED'] as const)('a replay refused with %s stays ambiguous: no outcome, no attempt 2, one case, still blocked', async (code) => {
    const m = await member();
    const e = await enrol(m);
    await lose(e);
    bank.script.push({ before: err(code) });
    await codeOf(open(e));
    expect(await attempts(e)).toEqual([1]);
    expect(await outcomes(e)).toEqual([]);
    expect(await unconfirmed(e)).toHaveLength(1);
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect((await closureCase(m))[0]!.payload.why).toBe('open_unconfirmed');
  });

  it('a replay with owner details changed since is refused by the simulator itself (IDEMPOTENCY_CONFLICT) and stays ambiguous', async () => {
    const m = await member();
    const e = await enrol(m);
    await lose(e);
    details.set(m.partyId, { ...details.get(m.partyId)!, firstName: 'Noah' });
    expect(await codeOf(open(e))).toBe('IDEMPOTENCY_CONFLICT');
    expect(await outcomes(e)).toEqual([]);
    expect(await unconfirmed(e)).toHaveLength(1);
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
  });

  it('PROVIDER_UNAVAILABLE thrown before the work still blocks (Zuz cannot tell)', async () => {
    const m = await member();
    const e = await enrol(m);
    bank.script.push({ before: err('PROVIDER_UNAVAILABLE') });
    expect(await codeOf(open(e))).toBe('PROVIDER_UNAVAILABLE');
    expect(bank.openedFor(e)).toHaveLength(0);
    expect(await outcomes(e)).toEqual([]);
    expect(await unconfirmed(e)).toHaveLength(1);
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
  });

  it('an unknown Error blocks and is rethrown as it was', async () => {
    const m = await member();
    const e = await enrol(m);
    bank.script.push({ before: new Error('socket hang up') });
    await expect(open(e)).rejects.toThrow('socket hang up');
    expect(await outcomes(e)).toEqual([]);
    expect(await unconfirmed(e)).toHaveLength(1);
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
  });

  it('a crash inside the second transaction after the bank answered: the attempt is unresolved, no case from open, the closure blocks and opens it', async () => {
    const m = await member();
    const e = await enrol(m);
    rec.failOn = /insert into ops\.external_ref/;
    await expect(open(e, recService)).rejects.toThrow('simulated crash');
    expect(bank.callsFor(e)).toHaveLength(1);
    expect(await refRows(e)).toEqual([]);
    expect(await attempts(e)).toEqual([1]);
    expect(await outcomes(e)).toEqual([]);
    expect(await unconfirmed(e)).toEqual([]);
    // T-1338: a young attempt blocks the closure but opens no case; once it is past OPEN_SETTLE_MS the closure opens it.
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await unconfirmed(e)).toEqual([]);
    expect((await closeAt(m, new Date(NOW.getTime() + OPEN_SETTLE_MS))).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await unconfirmed(e)).toEqual([]);
    expect((await closeAt(m, LATER)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    const c = await unconfirmed(e);
    expect(c).toHaveLength(1);
    expect(c[0]!.dedupe_key).toBe(perDiemOpenUnconfirmedKey(e, 1));
    // The closure's own retry opens nothing twice.
    expect((await closeAt(m, LATER)).body).toMatchObject({ state: 'blocked' });
    expect(await unconfirmed(e)).toHaveLength(1);
  });

  it('a new attempt after a refusal: attempt 2 is a first call; losing its answer blocks again', async () => {
    const m = await member();
    const e = await enrol(m);
    bank.script.push({ before: err('VALIDATION_FAILED') });
    await codeOf(open(e));
    expect(await outcomes(e)).toEqual(['1:refused']);
    await lose(e);
    expect(await attempts(e)).toEqual([1, 2]);
    expect(await unresolvedOpenAttempt(db, e)).toBe(2);
    expect((await unconfirmed(e)).map((c) => c.dedupe_key)).toEqual([perDiemOpenUnconfirmedKey(e, 2)]);
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
  });

  it('a VALIDATION_FAILED on the first call of seq 2 records refused for seq 2', async () => {
    const m = await member();
    const e = await enrol(m);
    bank.script.push({ before: err('VALIDATION_FAILED') }, { before: err('VALIDATION_FAILED') });
    await codeOf(open(e));
    await codeOf(open(e));
    expect(await attempts(e)).toEqual([1, 2]);
    expect(await outcomes(e)).toEqual(['1:refused', '2:refused']);
    expect(await unconfirmed(e)).toEqual([]);
    expect((await close(m)).body).toMatchObject({ state: 'closed' });
  });

  it('a refused admission writes no attempt and makes no port call', async () => {
    const m = await member();
    const e = await enrol(m);
    eligible = false;
    expect(await codeOf(open(e))).toBe('VALIDATION_FAILED');
    eligible = true;
    details.delete(m.partyId);
    expect(await codeOf(open(e))).toBe('VALIDATION_FAILED');
    expect(await attempts(e)).toEqual([]);
    expect(bank.callsFor(e)).toHaveLength(0);
  });

  it('two opens in a row for a new enrolment: one attempt, one openAccount call', async () => {
    const m = await member();
    const e = await enrol(m);
    const a = await open(e);
    const b = await open(e);
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(await attempts(e)).toEqual([1]);
    expect(bank.callsFor(e)).toHaveLength(1);
    expect(await outcomes(e)).toEqual([]);
  });
});

/** A database whose pool queries and transactions can be intercepted; everything else passes through. */
function hooked(base: Database, h: { beforeQuery?: () => Promise<void>; beforeTx?: (n: number) => Promise<void> }): Database {
  let txs = 0;
  return {
    query: async (t, p) => {
      await h.beforeQuery?.();
      return base.query(t, p);
    },
    transaction: async (fn) => {
      txs += 1;
      await h.beforeTx?.(txs);
      return base.transaction(fn);
    },
  };
}

describe('TST-WAL-010: a definite refusal is recorded under the lock and a replay re-checks it', () => {
  it('P2 replays seq 1 while P1 is refused: no closure passes with an account open at the bank', async () => {
    const m = await member();
    const e = await enrol(m);
    // P1's first call is refused (nothing made); P2 runs in the window right after P1's (B) ends, with details freshly edited, opens the
    // account at the bank and loses the answer. With `refused` written after the lock was released, P1's write then landed after P2's call.
    bank.script.push({ before: err('DUPLICATE_MOBILE') }, { after: err('PROVIDER_UNAVAILABLE') });
    let ran = false;
    const p2 = async (): Promise<void> => {
      if (ran) return;
      ran = true;
      details.set(m.partyId, { ...details.get(m.partyId)!, email: `edited${seq}@example.test` });
      expect(await codeOf(open(e))).toBe('PROVIDER_UNAVAILABLE');
    };
    bank.onThrow = () => {
      bank.onThrow = undefined;
      armed = true;
    };
    let armed = false;
    const p1Service = serviceOn(hooked(db, { beforeQuery: async () => (armed ? p2() : undefined) }));
    expect(await codeOf(open(e, p1Service))).toBe('IDEMPOTENCY_CONFLICT');
    await p2();
    expect(bank.openedFor(e)).toHaveLength(1);
    expect(await unresolvedOpenAttempt(db, e)).toBeDefined();
    expect((await unconfirmed(e)).length).toBeGreaterThan(0);
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await userStatus(m)).toBe('active');
  });

  it('(B) of a replay re-checks the outcome under the lock: no bank call for a resolved seq, (A) runs again and writes the next attempt', async () => {
    const m = await member();
    const e = await enrol(m);
    await lose(e);
    expect(bank.callsFor(e)).toHaveLength(1);
    // Between this call's (A) and (B), the seq it chose is resolved (what T-1338's staff resolution writes).
    const racing = serviceOn(hooked(db, { beforeTx: async (n) => void (n === 2 && (await putMarker(db, { kind: PERDIEM_OPEN_OUTCOME, subjectId: e, seq: 1, value: 'absent' }))) }));
    const r = await open(e, racing);
    expect(await attempts(e)).toEqual([1, 2]);
    expect(await outcomes(e)).toEqual(['1:absent']);
    expect(bank.callsFor(e)).toHaveLength(2);
    expect(r.created).toBe(true);
    expect(await unresolvedOpenAttempt(db, e)).toBeUndefined();
  });

  it.each(['IDEMPOTENCY_CONFLICT', 'DUPLICATE_MOBILE'] as const)('a replay runs between a first call\'s (A) and (B): the first call refused with %s is not definite', async (code) => {
    const m = await member();
    const e = await enrol(m);
    // P2's full open (a replay of seq 1) opens the account and loses the answer; then P1's (B) is refused with details older than P2's.
    bank.script.push({ after: err('PROVIDER_UNAVAILABLE') }, { before: err(code) });
    const p1 = serviceOn(hooked(db, { beforeTx: async (n) => void (n === 2 && (await codeOf(open(e))) === 'PROVIDER_UNAVAILABLE') }));
    expect(await codeOf(open(e, p1))).toBeDefined();
    expect(bank.callsFor(e)).toHaveLength(2);
    expect(bank.openedFor(e)).toHaveLength(1);
    expect(await getMarker(db, PERDIEM_OPEN_REPLAY, e, 1)).toBe('replay');
    expect(await attempts(e)).toEqual([1]);
    expect(await outcomes(e)).toEqual([]);
    expect(await unresolvedOpenAttempt(db, e)).toBe(1);
    const c = await unconfirmed(e);
    expect(c).toHaveLength(1);
    expect(c[0]!.status).toBe('open');
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
  });

  it.each(['frozen', 'closed'] as const)('a %s answer: FEATURE_OFF, no refs, no outcome, the case names the answer, the closure stays blocked', async (status) => {
    const m = await member();
    const e = await enrol(m);
    bank.script.push({ answer: status });
    expect(await codeOf(open(e))).toBe('FEATURE_OFF');
    expect(await refRows(e)).toEqual([]);
    expect(await attempts(e)).toEqual([1]);
    expect(await outcomes(e)).toEqual([]);
    const c = await unconfirmed(e);
    expect(c).toHaveLength(1);
    expect(c[0]!.payload).toEqual({ enrolmentId: e, seq: 1, bankAnswered: status });
    expect(await getMarker(db, PERDIEM_OPEN_BANK_ANSWERED, e, 1)).toBe(status);
    expect((await close(m)).body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
  });
});

describe('TST-WAL-012: the re-check under the closure lock reads an attempt', () => {
  it('an attempt written during the last bank read blocks under the lock; its case is written after the commit, on the pool', async () => {
    const m = await member();
    // One enrolment whose account is closed at the bank: the bank reads happen.
    const e1 = await enrol(m);
    const opened = await bank.openAccount({ subjectId: e1, homeRef: HOME, owner: details.get(m.partyId)! }, `open-${e1}`);
    if (!('accountRef' in opened)) throw new Error('owner rejected');
    bank.setStatus(opened.accountRef, 'closed');
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('perdiem_account', $1, $2, $3)`, [e1, PROVIDER, opened.accountRef]);
    const e2 = await enrol(m);
    bank.armOnRead(2, async () => void (await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, created_at) values ($1, $2, 1, 'attempt', $3)`, [PERDIEM_OPEN_ATTEMPT, e2, NOW])));
    rec.reset();
    expect(await recorded.services.closure.close(m.partyId, LATER)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await userStatus(m)).toBe('active');
    const id = rec.closureTx();
    expect(id).toBeDefined();
    const commitAt = rec.events.findIndex((x) => x.tx === id && x.sql === 'COMMIT');
    const caseInserts = rec.events.map((x, i) => ({ x, i })).filter(({ x }) => /insert into ops\.case/.test(x.sql));
    expect(commitAt).toBeGreaterThan(-1);
    // Both the closure case and the unconfirmed case: on the pool, after the commit.
    expect(caseInserts).toHaveLength(2);
    for (const c of caseInserts) {
      expect(c.x.tx).toBeUndefined();
      expect(c.i).toBeGreaterThan(commitAt);
    }
    expect(rec.events.filter((x) => x.tx === id).some((x) => /ops\.case/.test(x.sql) && /insert|update/i.test(x.sql))).toBe(false);
    const cc = await closureCase(m);
    expect(cc[0]!.payload.why).toBe('open_unconfirmed');
    expect(cc[0]!.payload.attempts).toEqual([{ enrolmentId: e2, seq: 1 }]);
    expect((await unconfirmed(e2)).map((c) => c.dedupe_key)).toEqual([perDiemOpenUnconfirmedKey(e2, 1)]);
  });
});
