// T-1348 (REQ-WAL-012, REQ-WAL-010, REQ-WAL-011): the closure / per-diem lock pair of T-1335 and T-1336, on two real Postgres connections as `club_app`.
// T-1353 (REQ-WAL-012, REQ-WAL-005) grows it to the rest of the closure's locks: (a') a per-diem move's first leg (the `out` leg, the member the
// recipient) holds `for share` like the credit's claim; (c') `open` for a second enrolment races the closure in 10 rounds each order, each order FORCED with barriers (no random skew), so the closed-first
// order runs every time and a split with a zero fails; (d) T-1345's
// `for share` on the member's `ops.account_balance` row waits for a posting that has written its upsert; (e) T-1351's load journal guard
// (`for share` on the user row) orders a load's credit against the closure in both orders. Test and handoff only: a probe that fails is a FINDING.
// T-2089 (REQ-WAL-016) adds (h): the send turn of a per-diem top-up (`for share` on the user row) and the closure, each order forced, then unforced.
// PGlite runs one transaction at a time, so `closure-per-diem-race.test.ts` and `member-closed.test.ts` can only drive the two sides one after the
// other; here the row lock on `identity.user_account` orders them. The closure takes `for update`; the leg claim and `open` take `for share`.
// Runs only when TEST_PG_URL (owner: seeds, `pg_stat_activity`) and TEST_PG_URL_APP (`club_app`: every service under test) name a migrated Postgres 16;
// CI's `postgres` job runs it. (c) and (c') hold one side with a barrier and confirm the wait in `pg_stat_activity`; each describe ends with a "both orders ran" check. A probe whose expected outcome does not hold is a FINDING (see `phase1-races.pg.test.ts`): report it, fix it in a card.
// The closure runs through its OWN app on its own wrapped `Database` (same pool), so a barrier pauses only the closure's transaction. "Waiting" is
// observed in `pg_stat_activity` (bounded 5 s), never slept for. Every transaction sets a 15 s `lock_timeout`, so a hang fails instead of stalling CI.
// The simulators' ids carry a per-run prefix (`freshSimulatorIds`), so a database kept between runs is fine.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, money, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountSimulator, type AdvanceableClock, type MoveInput, type MoveResult, type OpenedMemberAccount, type OpenMemberAccountInput } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { TransferService } from '../transfers/service.ts';
import { PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey } from './closure.ts';
import { closedKey, closedRefundKey } from './load-closed.ts';
import { settleKey, type LoadInput } from './loads.ts';
import { MemberAccountService, PERDIEM_ACCOUNT_REF, PER_DIEM_FLAG } from './member-accounts.ts';
import { MEMBER_CLOSED } from './member-closed.ts';
import { creditPerDiem, type PerDiemCreditOutcome } from './per-diem-credit.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { PG_WAIT_MS, roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { PAYMENT_REF } from './per-diem-leg.ts';
import { PER_DIEM_LOADS_FLAG, PER_DIEM_RAIL, RAIL_MARKER, topUpCaseKey, topUpKey, topUpPerDiem, type TopUpOutcome } from './per-diem-topup.ts';
import { legKey, MOVE_FLAG, runPerDiemMove, type PerDiemMoveOutcome } from './per-diem-move.ts';

const url = process.env['TEST_PG_URL'];
/** CI's `postgres` job sets both: the owner URL and `club_app`'s. */
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const NOW = new Date('2026-12-09T09:00:00Z');
const PROVIDER = 'simulator';
const HOME = 'h:chap1';
const ROUNDS = 10;
const WAIT_MS = PG_WAIT_MS;
const ROUND_MS = 20_000;

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};
/** A barrier: `hold()` signals `entered` and waits until `release()`. Every probe releases its barriers in a `finally`, so nothing stays blocked. */
const barrier = () => {
  const entered = deferred();
  const gate = deferred();
  return { entered: entered.p, release: gate.release, hold: async (): Promise<void> => (entered.release(), gate.p) };
};
type Barrier = ReturnType<typeof barrier>;
const quiet = <T,>(p: Promise<T>): Promise<T> => (p.catch(() => undefined), p);
const within = async <T,>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error(`${what}: no answer in ${ms} ms`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
};

/** The simulator with a call log (moves by key, opens by enrolment) and an optional gate that holds one key's `move` before it answers `pending`. */
class Bank extends MemberAccountSimulator {
  moves: string[] = [];
  opens: string[] = [];
  gates = new Map<string, () => Promise<void>>();
  override async openAccount(input: OpenMemberAccountInput, key: string): Promise<OpenedMemberAccount> {
    this.opens.push(input.subjectId);
    return super.openAccount(input, key);
  }
  override async move(_input: MoveInput, key: string): Promise<MoveResult> {
    this.moves.push(key);
    await this.gates.get(key)?.();
    return { paymentRef: `pay-${key}`, status: 'pending' };
  }
  movesOf(key: string): number {
    return this.moves.filter((k) => k === key).length;
  }
}

interface Hooks {
  /** This side's `application_name` (T-1433): every transaction of the wrapped pool carries it, so `waitForLockWait` sees this side's own backend and no other file's. */
  name?: string;
  /** Held before the closure's `for update` statement runs: its transaction has begun and holds no lock. */
  beforeLock?: Barrier;
  /** Held after `status = 'closed'` and before the commit: the closure holds `for update`. */
  afterClose?: Barrier;
  /** Runs after every statement of the transaction with its text and parameters (T-1353: a barrier after one statement of a posting). */
  afterQuery?: (text: string, params: readonly unknown[] | undefined) => Promise<void>;
}
const FOR_UPDATE = /identity\.user_account[\s\S]*for update/i;
const SET_CLOSED = /update identity\.user_account set status = 'closed'/;
/** `noneClosed`: the credit journal guard's read of the member's user row (T-1351). */
const FOR_SHARE_USER = /identity\.user_account[\s\S]*for share/i;
/** The pool with a session-style 15 s `lock_timeout` on every transaction, tagged with `hooks.name` when given, and, optionally, the closure's barriers. */
const wrap = (base: Database, hooks: Hooks = {}): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      if (hooks.name) await tagTransaction(raw, hooks.name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]) => {
          if (hooks.beforeLock && FOR_UPDATE.test(t)) await hooks.beforeLock.hold();
          const r = await raw.query<R>(t, p);
          if (hooks.afterClose && SET_CLOSED.test(t)) await hooks.afterClose.hold();
          if (hooks.afterQuery) await hooks.afterQuery(t, p);
          return r;
        },
      });
    }),
});

interface Member {
  partyId: string;
  enrolmentId: string;
}

run('T-1348, T-1353 closure locks on real Postgres (two connections as club_app)', () => {
  let app: PgDatabase;
  let admin: PgDatabase;
  let host: SimulatorHost;
  let signing: Awaited<ReturnType<typeof generateSigningKey>>;
  let institutionId: string;
  let seq = 0;
  let phones = 0;
  let closedFirst = 0;
  let claimFirst = 0;
  let openClosed = 0;
  let openFirst = 0;
  const openWhy: Record<string, number> = {};
  const bank = new Bank(fixedClock('2026-12-01T00:00:00Z'));
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const flags = new StaticFlags(undefined, { [PER_DIEM_FLAG]: true, [MOVE_FLAG]: true, 'wallet.enabled': true });

  const closureApp = (hooks: Hooks = {}): App => {
    const db = wrap(app, hooks);
    return createApp({ db, registry: host.registry, market: 'US', signingKey: signing, issuer: 'https://api.zuz.example', clock: () => NOW, flags, pii, identity: new PostgresIdentityRepository(db, pii) });
  };
  const owners = { read: async (p: string) => ({ owner: { firstName: 'Noa', lastName: 'Example', email: `lock-${p}@example.test`, mobile: `+97250127${String(1000 + (seq % 8999))}` } }) };
  const opener = (db: Database): MemberAccountService => new MemberAccountService({ db, flags, port: bank, provider: PROVIDER, homeOf: async () => HOME, owners, eligible: async () => true });
  const mover = (db: Database) => ({ db, flags, transfers: new TransferService(db), port: bank, provider: PROVIDER, homeOf: async () => HOME });
  const creditKey = (m: Member): string => `allowance:t1348:${uuidv7()}:${m.partyId}`;
  const credit = (db: Database, enrolmentId: string, key: string): Promise<PerDiemCreditOutcome> =>
    creditPerDiem({ db, flags, transfers: new TransferService(db), port: bank, provider: PROVIDER, homeOf: async () => HOME }, { key, enrolmentId, amount: money(2_500n, 'USD') }, NOW);

  // ---- fixtures: seeded as the owner, so club_app is only ever the service under test ----
  /** The user row through the repository (as the owner): the phone is really sealed, because the closure's `findUser` opens it. */
  async function seedUser(partyId: string): Promise<void> {
    phones += 1;
    await new PostgresIdentityRepository(admin, pii).createUser({ partyId, phone: `+97250125${String(1000 + phones)}`, status: 'active', roles: [], createdAt: NOW.toISOString() });
  }
  async function enrol(partyId: string): Promise<string> {
    const id = uuidv7(NOW);
    await admin.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, institutionId, partyId]);
    return id;
  }
  /** A fresh active member whose one enrolment has a per-diem account CLOSED at the bank (so the closure's gate passes) and no other money. */
  async function member(): Promise<Member> {
    seq += 1;
    const partyId = uuidv7(NOW);
    await seedUser(partyId);
    const enrolmentId = await enrol(partyId);
    const opened = await bank.openAccount({ subjectId: enrolmentId, homeRef: HOME, owner: { firstName: 'Noa', lastName: 'Example', email: `lock${seq}@example.test`, mobile: `+97250126${String(1000 + (seq % 8999))}` } }, `open-${enrolmentId}`);
    if (!('accountRef' in opened)) throw new Error('owner rejected');
    bank.setStatus(opened.accountRef, 'closed');
    await linkRef(admin, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolmentId, provider: PROVIDER, externalId: opened.accountRef });
    return { partyId, enrolmentId };
  }
  const one = async <T,>(sql: string, p: unknown[]): Promise<T | undefined> => (await admin.query<T>(sql, p)).rows[0];
  const journalCount = async (key: string): Promise<number> => (await one<{ n: number }>('select count(*)::int as n from ledger.journal where idempotency_key = $1', [key]))!.n;
  const transferOf = (id: string) => one<{ state: string; failure_code: string | null }>('select state::text as state, failure_code from ops.transfer where id = $1', [id]);
  /** A fresh active member with no enrolment and no money: the purse the closure races a posting or a load over (T-1353 (d), (e)). */
  async function plainMember(): Promise<Member> {
    const partyId = uuidv7(NOW);
    await seedUser(partyId);
    return { partyId, enrolmentId: '' };
  }
  /** A card load as `runLoad` leaves it before the vendor's answer is applied: pulled, linked, `submitted`. No funding credit port is wired, so branch 3 of `refuseClosed` applies. */
  async function pulledLoad(partyId: string): Promise<{ id: string; workflowId: string; vendorLoadId: string }> {
    const svc = closureApp().services.loads;
    const workflowId = `t1353-load-${uuidv7()}`;
    const input: LoadInput = { payerPartyId: partyId, memberPartyId: partyId, method: 'card', amount: money(5_000n, 'USD'), paymentMethodId: 'pm_ok' };
    const transfer = await svc.submit(await svc.begin(input, workflowId, NOW), NOW);
    const vendor = await svc.pull(input, workflowId);
    await svc.link(transfer, vendor);
    return { id: transfer.id, workflowId, vendorLoadId: vendor.loadId };
  }
  const userStatus = async (m: Member): Promise<string | undefined> => (await one<{ s: string }>('select status::text as s from identity.user_account where party_id = $1', [m.partyId]))?.s;
  const legOf = (key: string) => one<{ id: string; state: string; failure_code: string | null }>('select id, state::text as state, failure_code from ops.transfer where idempotency_key = $1', [key]);
  const refCount = async (entityId: string, type?: string): Promise<number> => (await one<{ n: number }>(`select count(*)::int as n from ops.external_ref where entity_id = $1 and ($2::text is null or entity_type = $2)`, [entityId, type ?? null]))!.n;
  const closureCase = (m: Member) => one<{ status: string; payload: { why?: string } }>('select status::text, payload from ops.case where kind = $1 and dedupe_key = $2', [PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey(m.partyId)]);
  /** Waits until the `waiter` side's own backend is blocked by the `holder` side's on a lock in a statement matching `like` (T-1433: `waitForLockWait`, shared). */
  const waiting = (like: string, waiter: string, holder: string): Promise<void> => waitForLockWait(admin, { like, waiter, holder });

  beforeAll(async () => {
    app = createPgDatabase(appUrl!, { max: 8 });
    admin = createPgDatabase(url!, { max: 2 });
    expect((await app.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    signing = await generateSigningKey();
    host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
    freshSimulatorIds([host, bank]);
    host.registry.register('member-account', PROVIDER, () => bank);
    host.registry.bind({ capability: 'member-account', market: 'US', provider: PROVIDER, mode: 'sandbox' });
    institutionId = uuidv7(NOW);
    await admin.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
  }, 60_000);
  afterAll(async () => {
    console.log(`T-1348 rounds: ${closedFirst} closed-first, ${claimFirst} claim-first`);
    console.log(`T-1353 rounds: ${openClosed} closed-first, ${openFirst} open-first (${Object.entries(openWhy).map(([k, v]) => `${k} ${v}`).join(', ')})`);
    await app.close();
    await admin.close();
  });

  it('(a) the claim first: a credit holding `for share` across the bank call makes the closure wait, and the closure then blocks on the leg', async () => {
    const m = await member();
    const key = creditKey(m);
    const side = roundNames('t1353', 'closure', 'credit');
    const hooks: Hooks = { name: side.closure, beforeLock: barrier() };
    const b1 = barrier();
    bank.gates.set(key, b1.hold);
    let closing: Promise<unknown> | undefined;
    let crediting: Promise<PerDiemCreditOutcome> | undefined;
    try {
      closing = quiet(closureApp(hooks).services.closure.close(m.partyId, NOW));
      await within(Promise.race([hooks.beforeLock!.entered, closing]), WAIT_MS, 'closure at its barrier');
      crediting = quiet(credit(wrap(app, { name: side.credit }), m.enrolmentId, key));
      await within(Promise.race([b1.entered, crediting]), WAIT_MS, 'claim inside the bank call');
      hooks.beforeLock!.release();
      await waiting('%identity.user_account%for update%', side.closure, side.credit);
    } finally {
      hooks.beforeLock!.release();
      b1.release();
    }
    const [view, out] = await within(Promise.all([closing!, crediting!]), ROUND_MS, 'closure and credit');
    expect(view).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(out).toMatchObject({ status: 'pending' });
    expect(await userStatus(m)).toBe('active');
    const leg = await legOf(key);
    expect(leg?.state).toBe('submitted');
    expect(await refCount(leg!.id, PAYMENT_REF)).toBe(1);
    expect((await closureCase(m))?.payload.why).toBe('money_in_flight');
    expect(bank.movesOf(key)).toBe(1);
  }, 60_000);

  it('(b) the closure first: a closure holding `for update` makes `open` and the claim wait; then `open` answers 404 and the claim MEMBER_CLOSED', async () => {
    const m = await member();
    const second = await enrol(m.partyId);
    const key = creditKey(m);
    const side = roundNames('t1353', 'closure', 'open', 'credit');
    const hooks: Hooks = { name: side.closure, afterClose: barrier() };
    const openDb = wrap(app, { name: side.open });
    const creditDb = wrap(app, { name: side.credit });
    let closing: Promise<unknown> | undefined;
    let opening: Promise<unknown> | undefined;
    let crediting: Promise<PerDiemCreditOutcome> | undefined;
    try {
      closing = quiet(closureApp(hooks).services.closure.close(m.partyId, NOW));
      await within(Promise.race([hooks.afterClose!.entered, closing]), WAIT_MS, 'closure at its barrier');
      opening = quiet(opener(openDb).open({ enrolmentId: second }, NOW));
      await waiting('%identity.user_account%for share%', side.open, side.closure);
      // The credit's plain admission read sees `active` (the closure has not committed), so it reaches the claim.
      crediting = quiet(credit(creditDb, m.enrolmentId, key));
      await waiting('%identity.user_account%for share%', side.credit, side.closure);
    } finally {
      hooks.afterClose!.release();
    }
    const [view, openAnswer, out] = await within(Promise.allSettled([closing!, opening!, crediting!]), ROUND_MS, 'closure, open and credit');
    expect(view).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
    expect(await userStatus(m)).toBe('closed');
    expect(openAnswer.status).toBe('rejected');
    expect((openAnswer as PromiseRejectedResult).reason).toBeInstanceOf(DomainError);
    expect((openAnswer as PromiseRejectedResult).reason).toMatchObject({ code: 'NOT_FOUND', message: 'Enrolment not found' });
    expect(bank.opens).not.toContain(second);
    expect(await refCount(second)).toBe(0);
    expect(out).toMatchObject({ status: 'fulfilled', value: { status: 'rejected', reason: MEMBER_CLOSED } });
    expect(bank.movesOf(key)).toBe(0);
    expect(await legOf(key)).toMatchObject({ state: 'failed', failure_code: MEMBER_CLOSED });
  }, 60_000);

  it("(a') a per-diem move's first leg to the member: a move holding `for share` across the bank call makes the closure wait, then the closure blocks on the leg", async () => {
    const m = await member();
    const sender = await member();
    const workflowId = `t1353-move-${uuidv7()}`;
    const key = legKey(workflowId, 'out');
    const side = roundNames('t1353', 'closure', 'move');
    const hooks: Hooks = { name: side.closure, beforeLock: barrier() };
    const b1 = barrier();
    bank.gates.set(key, b1.hold);
    let closing: Promise<unknown> | undefined;
    let moving: Promise<PerDiemMoveOutcome> | undefined;
    try {
      closing = quiet(closureApp(hooks).services.closure.close(m.partyId, NOW));
      await within(Promise.race([hooks.beforeLock!.entered, closing]), WAIT_MS, 'closure at its barrier');
      moving = quiet(runPerDiemMove(mover(wrap(app, { name: side.move })), { workflowId, senderEnrolmentId: sender.enrolmentId, recipientEnrolmentId: m.enrolmentId, amount: money(2_500n, 'USD') }, NOW));
      await within(Promise.race([b1.entered, moving]), WAIT_MS, 'first leg inside the bank call');
      hooks.beforeLock!.release();
      await waiting('%identity.user_account%for update%', side.closure, side.move);
    } finally {
      hooks.beforeLock!.release();
      b1.release();
    }
    const [view, out] = await within(Promise.all([closing!, moving!]), ROUND_MS, 'closure and move');
    expect(view).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(out).toMatchObject({ status: 'pending', waitingOn: 'out' });
    expect(await userStatus(m)).toBe('active');
    const leg = await legOf(key);
    expect(leg?.state).toBe('submitted');
    expect(await refCount(leg!.id, PAYMENT_REF)).toBe(1);
    expect((await closureCase(m))?.payload.why).toBe('money_in_flight');
    expect(bank.movesOf(key)).toBe(1);
  }, 60_000);

  describe('(c) no deadlock: the closure and a credit, each order forced', () => {
    /** The closure holds `for update` (paused after `status = 'closed'`); the credit's claim waits on it. */
    const closedRound = async (i: number): Promise<void> => {
      const m = await member();
      const key = creditKey(m);
      const side = roundNames('t1353', 'closure', 'credit');
      const hooks: Hooks = { name: side.closure, afterClose: barrier() };
      let closing: Promise<unknown> | undefined;
      let crediting: Promise<PerDiemCreditOutcome> | undefined;
      try {
        closing = quiet(closureApp(hooks).services.closure.close(m.partyId, NOW));
        await within(Promise.race([hooks.afterClose!.entered, closing]), WAIT_MS, `round ${i}: closure at its barrier`);
        // The credit's plain admission read sees `active` (nothing is committed), so it reaches the claim.
        crediting = quiet(credit(wrap(app, { name: side.credit }), m.enrolmentId, key));
        await waiting('%identity.user_account%for share%', side.credit, side.closure);
      } finally {
        hooks.afterClose!.release();
      }
      const [a, b] = await within(Promise.allSettled([closing!, crediting!]), ROUND_MS, `round ${i} (closure first)`);
      for (const s of [a, b]) {
        if (s.status === 'rejected') expect(String((s.reason as { code?: string }).code ?? s.reason)).not.toMatch(/^(40P01|55P03)$/);
      }
      expect(a).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
      expect(b).toMatchObject({ status: 'fulfilled', value: { status: 'rejected', reason: MEMBER_CLOSED } });
      expect(bank.movesOf(key)).toBe(0);
      expect(await legOf(key)).toMatchObject({ state: 'failed', failure_code: MEMBER_CLOSED });
      expect(await userStatus(m)).toBe('closed');
      closedFirst += 1;
    };
    /** The claim holds `for share` (paused after it); the closure, past its gate, waits on `for update`. */
    const claimRound = async (i: number): Promise<void> => {
      const m = await member();
      const key = creditKey(m);
      const side = roundNames('t1353', 'closure', 'credit');
      const hooks: Hooks = { name: side.closure, beforeLock: barrier() };
      const held = barrier();
      const claimer = wrap(app, { name: side.credit, afterQuery: async (t) => (FOR_SHARE_USER.test(t) ? held.hold() : undefined) });
      let closing: Promise<unknown> | undefined;
      let crediting: Promise<PerDiemCreditOutcome> | undefined;
      try {
        closing = quiet(closureApp(hooks).services.closure.close(m.partyId, NOW));
        await within(Promise.race([hooks.beforeLock!.entered, closing]), WAIT_MS, `round ${i}: closure at its barrier`);
        crediting = quiet(credit(claimer, m.enrolmentId, key));
        await within(Promise.race([held.entered, crediting]), WAIT_MS, `round ${i}: claim after its lock`);
        hooks.beforeLock!.release();
        await waiting('%identity.user_account%for update%', side.closure, side.credit);
      } finally {
        hooks.beforeLock!.release();
        held.release();
      }
      const [a, b] = await within(Promise.allSettled([closing!, crediting!]), ROUND_MS, `round ${i} (claim first)`);
      for (const s of [a, b]) {
        if (s.status === 'rejected') expect(String((s.reason as { code?: string }).code ?? s.reason)).not.toMatch(/^(40P01|55P03)$/);
      }
      expect(a).toMatchObject({ status: 'fulfilled', value: { state: 'blocked', blockedReason: 'PER_DIEM_OPEN' } });
      expect(b.status).toBe('fulfilled');
      expect(['pending', 'settled']).toContain((b as PromiseFulfilledResult<PerDiemCreditOutcome>).value.status);
      expect((await closureCase(m))?.payload.why).toBe('money_in_flight');
      expect(bank.movesOf(key)).toBe(1);
      expect(await userStatus(m)).toBe('active');
      claimFirst += 1;
    };
    it(`${ROUNDS} rounds, the closure holds the lock first (forced)`, async () => {
      const before = closedFirst;
      for (let i = 0; i < ROUNDS; i += 1) await closedRound(i);
      expect(closedFirst - before).toBe(ROUNDS);
    }, ROUNDS * ROUND_MS);
    it(`${ROUNDS} rounds, the claim holds the lock first (forced)`, async () => {
      const before = claimFirst;
      for (let i = 0; i < ROUNDS; i += 1) await claimRound(i);
      expect(claimFirst - before).toBe(ROUNDS);
    }, ROUNDS * ROUND_MS);
    it('(c) both orders ran', () => {
      expect(closedFirst).toBeGreaterThanOrEqual(1);
      expect(claimFirst).toBeGreaterThanOrEqual(1);
    });
  });

  describe("(c') no deadlock: the closure and `open` for a second enrolment, each order forced", () => {
    const closedRound = async (i: number): Promise<void> => {
      const m = await member();
      const second = await enrol(m.partyId);
      const side = roundNames('t1353', 'closure', 'open');
      const hooks: Hooks = { name: side.closure, afterClose: barrier() };
      let closing: Promise<unknown> | undefined;
      let opening: Promise<unknown> | undefined;
      try {
        closing = quiet(closureApp(hooks).services.closure.close(m.partyId, NOW));
        await within(Promise.race([hooks.afterClose!.entered, closing]), WAIT_MS, `round ${i}: closure at its barrier`);
        opening = quiet(opener(wrap(app, { name: side.open })).open({ enrolmentId: second }, NOW));
        await waiting('%identity.user_account%for share%', side.open, side.closure);
      } finally {
        hooks.afterClose!.release();
      }
      const [closure, opened] = await within(Promise.allSettled([closing!, opening!]), ROUND_MS, `round ${i} (closure first)`);
      for (const s of [closure, opened]) {
        if (s.status === 'rejected') expect(String((s.reason as { code?: string }).code ?? s.reason)).not.toMatch(/^(40P01|55P03)$/);
      }
      expect(closure).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
      expect(opened.status).toBe('rejected');
      expect((opened as PromiseRejectedResult).reason).toBeInstanceOf(DomainError);
      expect((opened as PromiseRejectedResult).reason).toMatchObject({ code: 'NOT_FOUND', message: 'Enrolment not found' });
      expect(bank.opens).not.toContain(second);
      expect(await refCount(second)).toBe(0);
      expect(await userStatus(m)).toBe('closed');
      openClosed += 1;
    };
    const openRound = async (i: number): Promise<void> => {
      const m = await member();
      const second = await enrol(m.partyId);
      const side = roundNames('t1353', 'closure', 'open');
      const hooks: Hooks = { name: side.closure, beforeLock: barrier() };
      const held = barrier();
      // The first `for share` statement of `open` is (A)'s `noneClosed`; later matches pass through the released barrier.
      const holder = wrap(app, { name: side.open, afterQuery: async (t) => (FOR_SHARE_USER.test(t) ? held.hold() : undefined) });
      let closing: Promise<unknown> | undefined;
      let opening: Promise<unknown> | undefined;
      try {
        closing = quiet(closureApp(hooks).services.closure.close(m.partyId, NOW));
        await within(Promise.race([hooks.beforeLock!.entered, closing]), WAIT_MS, `round ${i}: closure at its barrier`);
        opening = quiet(opener(holder).open({ enrolmentId: second }, NOW));
        await within(Promise.race([held.entered, opening]), WAIT_MS, `round ${i}: open after its lock`);
        hooks.beforeLock!.release();
        await waiting('%identity.user_account%for update%', side.closure, side.open);
      } finally {
        hooks.beforeLock!.release();
        held.release();
      }
      const [closure, opened] = await within(Promise.allSettled([closing!, opening!]), ROUND_MS, `round ${i} (open first)`);
      for (const s of [closure, opened]) {
        if (s.status === 'rejected') expect(String((s.reason as { code?: string }).code ?? s.reason)).not.toMatch(/^(40P01|55P03)$/);
      }
      expect(closure).toMatchObject({ status: 'fulfilled', value: { state: 'blocked', blockedReason: 'PER_DIEM_OPEN' } });
      expect(opened.status).toBe('fulfilled');
      expect(bank.opens.filter((s) => s === second)).toHaveLength(1);
      expect(await refCount(second, PERDIEM_ACCOUNT_REF)).toBe(1);
      expect(await userStatus(m)).toBe('active');
      // `account_open`: the ref was written before the closure's lock or read under it. `open_unconfirmed`: the closure's gate read the attempt
      // marker (committed before the bank call) first; the same block, seen earlier. Neither is pinned.
      const why = (await closureCase(m))?.payload.why ?? 'none';
      expect(['account_open', 'open_unconfirmed']).toContain(why);
      openWhy[why] = (openWhy[why] ?? 0) + 1;
      openFirst += 1;
    };
    it(`${ROUNDS} rounds, the closure holds the lock first (forced)`, async () => {
      const before = openClosed;
      for (let i = 0; i < ROUNDS; i += 1) await closedRound(i);
      expect(openClosed - before).toBe(ROUNDS);
    }, ROUNDS * ROUND_MS);
    it(`${ROUNDS} rounds, \`open\` holds the lock first (forced)`, async () => {
      const before = openFirst;
      for (let i = 0; i < ROUNDS; i += 1) await openRound(i);
      expect(openFirst - before).toBe(ROUNDS);
    }, ROUNDS * ROUND_MS);
    it("(c') both orders ran", () => {
      expect(openClosed).toBeGreaterThanOrEqual(1);
      expect(openFirst).toBeGreaterThanOrEqual(1);
    });
  });

  it('(d) T-1345: a posting that has written its balance upsert makes the closure wait on its `for share` of the balance row; released, the closure re-reads the credit and answers open', async () => {
    const m = await plainMember();
    const accounts = closureApp().services.accounts;
    const wallet = await accounts.memberAccount(m.partyId, 'wallet', 'USD');
    const suspense = await accounts.systemAccount('suspense', 'USD');
    const k = `t1353-d-${uuidv7()}`;
    // The row must exist (a row not yet inserted cannot be locked): one credit and its debit leave the wallet's row at zero, so the purse reads empty.
    const seed = new PostgresLedger(wrap(app));
    await seed.post({ idempotencyKey: `${k}:in`, kind: 'adjustment', effectiveAt: NOW, postings: [{ accountId: suspense, currency: 'USD', amountMinor: 1_000n }, { accountId: wallet, currency: 'USD', amountMinor: -1_000n }] });
    await seed.post({ idempotencyKey: `${k}:out`, kind: 'adjustment', effectiveAt: NOW, postings: [{ accountId: suspense, currency: 'USD', amountMinor: -1_000n }, { accountId: wallet, currency: 'USD', amountMinor: 1_000n }] });
    const side = roundNames('t1353', 'closure', 'posting');
    const afterUpsert = barrier();
    const posting = new PostgresLedger(wrap(app, { name: side.posting, afterQuery: async (t, p) => (/insert into ops\.account_balance/.test(t) && p?.[0] === wallet ? afterUpsert.hold() : undefined) }));
    let posted: Promise<unknown> | undefined;
    let closing: Promise<unknown> | undefined;
    try {
      posted = quiet(posting.post({ idempotencyKey: `${k}:credit`, kind: 'adjustment', effectiveAt: NOW, postings: [{ accountId: suspense, currency: 'USD', amountMinor: 2_500n }, { accountId: wallet, currency: 'USD', amountMinor: -2_500n }] }));
      await within(Promise.race([afterUpsert.entered, posted]), WAIT_MS, 'posting after its upsert');
      closing = quiet(closureApp({ name: side.closure }).services.closure.close(m.partyId, NOW));
      await waiting('%ops.account_balance%for share%', side.closure, side.posting);
    } finally {
      afterUpsert.release();
    }
    const [view] = await within(Promise.all([closing!, posted!]), ROUND_MS, 'closure and posting');
    expect(view).toMatchObject({ state: 'open' });
    expect(await userStatus(m)).toBe('active');
    expect(await journalCount(`${k}:credit`)).toBe(1);
    expect((await accounts.purses(m.partyId)).find((p) => p.currency === 'USD')!.available.minor).toBe(2_500n);
  }, 60_000);

  describe('(e) T-1351: the load credit journal guard against the closure', () => {
    it('the load first: a journal paused after its guard makes the closure wait on `for update`; released, the load posts and the closure answers open with the credit', async () => {
      const m = await plainMember();
      const load = await pulledLoad(m.partyId);
      const side = roundNames('t1353', 'closure', 'load');
      const afterGuard = barrier();
      const loading = closureApp({ name: side.load, afterQuery: async (t) => (FOR_SHARE_USER.test(t) ? afterGuard.hold() : undefined) });
      let applying: Promise<unknown> | undefined;
      let closing: Promise<unknown> | undefined;
      try {
        applying = quiet(loading.services.loads.applyVendorLoad(load.vendorLoadId, NOW));
        await within(Promise.race([afterGuard.entered, applying]), WAIT_MS, 'load journal after its guard');
        closing = quiet(closureApp({ name: side.closure }).services.closure.close(m.partyId, NOW));
        await waiting('%identity.user_account%for update%', side.closure, side.load);
      } finally {
        afterGuard.release();
      }
      const [view] = await within(Promise.all([closing!, applying!]), ROUND_MS, 'closure and load');
      expect(view).toMatchObject({ state: 'open' });
      expect(await userStatus(m)).toBe('active');
      expect(await transferOf(load.id)).toMatchObject({ state: 'settled', failure_code: null });
      expect(await journalCount(settleKey(load.workflowId))).toBe(1);
      expect(await journalCount(closedKey(load.workflowId))).toBe(0);
      expect((await closureApp().services.accounts.purses(m.partyId)).find((p) => p.currency === 'USD')!.available.minor).toBe(5_000n);
    }, 60_000);

    it('the closure first: a closure holding `for update` makes the guard wait; then it reads `closed`, no load journal, the suspense journal, the load failed MEMBER_CLOSED, a refund transfer', async () => {
      const m = await plainMember();
      const load = await pulledLoad(m.partyId);
      const side = roundNames('t1353', 'closure', 'load');
      const hooks: Hooks = { name: side.closure, afterClose: barrier() };
      let closing: Promise<unknown> | undefined;
      let applying: Promise<unknown> | undefined;
      try {
        closing = quiet(closureApp(hooks).services.closure.close(m.partyId, NOW));
        await within(Promise.race([hooks.afterClose!.entered, closing]), WAIT_MS, 'closure at its barrier');
        // The load's plain read sees `active` (the closure has not committed), so it reaches the journal's guard.
        applying = quiet(closureApp({ name: side.load }).services.loads.applyVendorLoad(load.vendorLoadId, NOW));
        await waiting('%identity.user_account%for share%', side.load, side.closure);
      } finally {
        hooks.afterClose!.release();
      }
      const [view] = await within(Promise.all([closing!, applying!]), ROUND_MS, 'closure and load');
      expect(view).toMatchObject({ state: 'closed' });
      expect(await userStatus(m)).toBe('closed');
      expect(await journalCount(settleKey(load.workflowId))).toBe(0);
      expect(await journalCount(closedKey(load.workflowId))).toBe(1);
      expect(await transferOf(load.id)).toMatchObject({ state: 'failed', failure_code: MEMBER_CLOSED });
      expect(await one('select id from ops.transfer where idempotency_key = $1 and kind = $2', [closedRefundKey(load.id), 'refund'])).toBeDefined();
      expect((await closureApp().services.accounts.purses(m.partyId)).find((p) => p.currency === 'USD')!.available.minor).toBe(0n);
    }, 60_000);
  });

  describe("(f) T-2120: an institution keeps an active admin when the last two change at once", () => {
    /** A new institution whose only admins are two fresh members with no money. */
    async function adminPair(): Promise<{ institution: string; first: Member; second: Member }> {
      const institution = uuidv7(NOW);
      await admin.query(`insert into org.institution (id, name, market) values ($1, 'Example School', 'US')`, [institution]);
      const [first, second] = [await plainMember(), await plainMember()];
      for (const m of [first, second]) await admin.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [m.partyId, institution]);
      return { institution, first, second };
    }
    const activeAdmins = async (institution: string): Promise<string[]> =>
      (
        await admin.query<{ party_id: string }>(
          `select s.party_id from org.staff s join identity.user_account u on u.party_id = s.party_id where s.institution_id = $1 and s.active and s.role = 'admin' and u.status <> 'closed'`,
          [institution],
        )
      ).rows.map((r) => r.party_id);
    /** Whether the member's staff row is still active, whatever the account's status. */
    const seatStands = async (m: Member): Promise<boolean | undefined> => (await one<{ active: boolean }>('select active from org.staff where party_id = $1', [m.partyId]))?.active;
    const LAST = { state: 'blocked', blockedReason: 'LAST_INSTITUTION_ADMIN' };
    const HELD_WRITE = { removed: /update org\.staff set active = false/, demoted: /insert into org\.staff /, approved: /insert into org\.staff / };
    type Kind = keyof typeof HELD_WRITE;

    /** The change that takes the second admin's seat: a removal, a move to staff, or the approval of a grant to finance. */
    async function prepare(kind: Kind, p: { institution: string; first: Member; second: Member }): Promise<(a: App) => Promise<unknown>> {
      const { institution, first, second } = p;
      if (kind === 'removed') return (a) => a.services.team.change(institution, first.partyId, second.partyId, { active: false }, `t2120-${uuidv7()}`, NOW);
      if (kind === 'demoted') return (a) => a.services.team.change(institution, first.partyId, second.partyId, { role: 'staff' }, `t2120-${uuidv7()}`, NOW);
      const approvals = closureApp().services.approvals;
      const by = { partyId: first.partyId, role: 'org_admin' };
      const grant = await approvals.request({ kind: 'staff_grant', subject: `staff:${institution}:${second.partyId}:finance:t2120`, scope: `institution:${institution}`, requestedBy: by, payload: { institutionId: institution, partyId: second.partyId, role: 'finance', reason: 'r' } }, NOW);
      await approvals.decide(grant.id, by, 'approve', NOW, { expectedKind: 'staff_grant', reason: 'proposed' });
      // The second approver holds an admin row, which is what an approval asks, on a closed account: not one of the two active admins.
      const approver = await plainMember();
      await admin.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [approver.partyId, institution]);
      await admin.query(`update identity.user_account set status = 'closed' where party_id = $1`, [approver.partyId]);
      return (a) => a.services.team.approve(institution, approver.partyId, grant.id, NOW);
    }

    it('the two close at once: the second waits for the first, then is blocked', async () => {
      const p = await adminPair();
      const side = roundNames('t2120', 'closure', 'other');
      const hooks: Hooks = { name: side.closure, afterClose: barrier() };
      let closing: Promise<unknown> | undefined;
      let other: Promise<unknown> | undefined;
      try {
        closing = quiet(closureApp(hooks).services.closure.close(p.first.partyId, NOW));
        await within(Promise.race([hooks.afterClose!.entered, closing]), WAIT_MS, 'closure at its barrier');
        other = quiet(closureApp({ name: side.other }).services.closure.close(p.second.partyId, NOW));
        await waiting('%pg_advisory_xact_lock%', side.other, side.closure);
      } finally {
        hooks.afterClose!.release();
      }
      const [a, b] = await within(Promise.all([closing!, other!]), ROUND_MS, 'two closures');
      expect(a).toMatchObject({ state: 'closed' });
      expect(b).toMatchObject(LAST);
      expect(await activeAdmins(p.institution)).toEqual([p.second.partyId]);
    }, 60_000);

    it(`${ROUNDS} rounds of both closing with no forced order: exactly one closes each time`, async () => {
      for (let i = 0; i < ROUNDS; i += 1) {
        const p = await adminPair();
        const views = await within(Promise.all([p.first, p.second].map((m) => closureApp().services.closure.close(m.partyId, NOW))), ROUND_MS, `round ${i}`);
        expect(views.map((v) => v.state).sort()).toEqual(['blocked', 'closed']);
        expect(await activeAdmins(p.institution)).toHaveLength(1);
      }
    }, ROUNDS * ROUND_MS);

    it('a grant that makes the closing member an admin is being approved: the closure waits for it and leaves the account open', async () => {
      const p = await adminPair();
      const member = await plainMember();
      await admin.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [member.partyId, p.institution]);
      const approvals = closureApp().services.approvals;
      const by = { partyId: p.first.partyId, role: 'org_admin' };
      const grant = await approvals.request({ kind: 'staff_grant', subject: `staff:${p.institution}:${member.partyId}:admin:t2120`, scope: `institution:${p.institution}`, requestedBy: by, payload: { institutionId: p.institution, partyId: member.partyId, role: 'admin', reason: 'r' } }, NOW);
      await approvals.decide(grant.id, by, 'approve', NOW, { expectedKind: 'staff_grant', reason: 'proposed' });
      const side = roundNames('t2120', 'closure', 'change');
      const held = barrier();
      const changer = closureApp({ name: side.change, afterQuery: async (t) => (HELD_WRITE.approved.test(t) ? held.hold() : undefined) });
      let closing: Promise<unknown> | undefined;
      let changing: Promise<unknown> | undefined;
      try {
        changing = quiet(changer.services.team.approve(p.institution, p.second.partyId, grant.id, NOW));
        await within(Promise.race([held.entered, changing]), WAIT_MS, 'grant after its write');
        closing = quiet(closureApp({ name: side.closure }).services.closure.close(member.partyId, NOW));
        await waiting('%pg_advisory_xact_lock%', side.closure, side.change);
      } finally {
        held.release();
      }
      const [view] = await within(Promise.all([closing!, changing!]), ROUND_MS, 'closure and grant');
      expect(view).toMatchObject({ state: 'open' });
      expect(await userStatus(member)).toBe('active');
    }, 60_000);

    it.each(Object.keys(HELD_WRITE) as Kind[])('the closure first, then the other admin %s: the change waits and is refused', async (kind) => {
      const p = await adminPair();
      const change = await prepare(kind, p);
      const side = roundNames('t2120', 'closure', 'change');
      // The closure ends the closer's staff row in a transaction after the one that closes the account. It is held between the two (at the
      // sessions step's lock of the user row) until the change has answered, so the change reads a closed account with its admin row standing.
      const between = barrier();
      let closedRow = false;
      const hooks: Hooks = {
        name: side.closure,
        afterClose: barrier(),
        afterQuery: async (t) => {
          if (SET_CLOSED.test(t)) closedRow = true;
          else if (closedRow && FOR_UPDATE.test(t)) await between.hold();
        },
      };
      let closing: Promise<unknown> | undefined;
      let changing: Promise<unknown> | undefined;
      try {
        closing = quiet(closureApp(hooks).services.closure.close(p.first.partyId, NOW));
        await within(Promise.race([hooks.afterClose!.entered, closing]), WAIT_MS, 'closure at its barrier');
        changing = quiet(change(closureApp({ name: side.change })));
        await waiting('%pg_advisory_xact_lock%', side.change, side.closure);
        hooks.afterClose!.release();
        await within(Promise.race([between.entered, closing]), WAIT_MS, 'closure after its commit');
        await within(Promise.allSettled([changing]), ROUND_MS, 'change');
        expect(await seatStands(p.first)).toBe(true);
      } finally {
        hooks.afterClose!.release();
        between.release();
      }
      const [closed, changed] = await within(Promise.allSettled([closing!, changing!]), ROUND_MS, 'closure and change');
      expect(closed).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
      expect(changed).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
      expect(await activeAdmins(p.institution)).toEqual([p.second.partyId]);
    }, 60_000);

    it('the closure finishes, its staff step too, then the other admin approved: the closer no longer counts, so the grant waits and no seat changes', async () => {
      const p = await adminPair();
      const change = await prepare('approved', p);
      const side = roundNames('t2120', 'closure', 'change');
      const hooks: Hooks = { name: side.closure, afterClose: barrier() };
      // The change's first advisory lock is granted when the closure commits; the change is held there until the closure has answered.
      const held = barrier();
      const changer = closureApp({ name: side.change, afterQuery: async (t) => (/pg_advisory_xact_lock/.test(t) ? held.hold() : undefined) });
      let closing: Promise<unknown> | undefined;
      let changing: Promise<unknown> | undefined;
      try {
        closing = quiet(closureApp(hooks).services.closure.close(p.first.partyId, NOW));
        await within(Promise.race([hooks.afterClose!.entered, closing]), WAIT_MS, 'closure at its barrier');
        changing = quiet(change(changer));
        await waiting('%pg_advisory_xact_lock%', side.change, side.closure);
        hooks.afterClose!.release();
        await within(Promise.race([held.entered, changing]), WAIT_MS, 'change after its lock');
        await within(Promise.allSettled([closing]), ROUND_MS, 'closure');
        expect(await seatStands(p.first)).toBe(false);
      } finally {
        hooks.afterClose!.release();
        held.release();
      }
      const [closed, changed] = await within(Promise.allSettled([closing!, changing!]), ROUND_MS, 'closure and change');
      expect(closed).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
      expect(changed).toMatchObject({ status: 'fulfilled', value: { grant: { status: 'awaiting_second_approval' } } });
      expect((changed as PromiseFulfilledResult<{ staff?: unknown }>).value.staff).toBeUndefined();
      expect(await activeAdmins(p.institution)).toEqual([p.second.partyId]);
    }, 60_000);

    it.each(Object.keys(HELD_WRITE) as Kind[])('the other admin %s first, then the closure: it waits and is blocked', async (kind) => {
      const p = await adminPair();
      const change = await prepare(kind, p);
      const side = roundNames('t2120', 'closure', 'change');
      const held = barrier();
      const changer = closureApp({ name: side.change, afterQuery: async (t) => (HELD_WRITE[kind].test(t) ? held.hold() : undefined) });
      let closing: Promise<unknown> | undefined;
      let changing: Promise<unknown> | undefined;
      try {
        changing = quiet(change(changer));
        await within(Promise.race([held.entered, changing]), WAIT_MS, 'change after its write');
        closing = quiet(closureApp({ name: side.closure }).services.closure.close(p.first.partyId, NOW));
        await waiting('%pg_advisory_xact_lock%', side.closure, side.change);
      } finally {
        held.release();
      }
      const [closed, changed] = await within(Promise.allSettled([closing!, changing!]), ROUND_MS, 'closure and change');
      expect(changed.status).toBe('fulfilled');
      expect(closed).toMatchObject({ status: 'fulfilled', value: LAST });
      expect(await activeAdmins(p.institution)).toEqual([p.first.partyId]);
    }, 60_000);
  });

  describe('(g) T-2121: a refresh of the session against the closure', () => {
    /** A fresh member with no money, signed in on one device. */
    async function signedIn(): Promise<{ m: Member; refreshToken: string }> {
      const m = await plainMember();
      const { refreshToken } = await closureApp().services.tokens.issue({ partyId: m.partyId, deviceId: 'phone-1' });
      return { m, refreshToken };
    }
    const refresh = (a: App, token: string) => a.services.tokens.refresh(token, 'phone-1');
    const live = async (m: Member): Promise<number> => (await one<{ n: number }>('select count(*)::int as n from identity.session where party_id = $1 and revoked_at is null', [m.partyId]))!.n;

    it('the refresh first: the closure waits for it, then ends the session it rotated', async () => {
      const { m, refreshToken } = await signedIn();
      const side = roundNames('t2121', 'closure', 'refresh');
      const held = barrier();
      const refresher = closureApp({ name: side.refresh, afterQuery: async (t) => (FOR_SHARE_USER.test(t) ? held.hold() : undefined) });
      let refreshing: ReturnType<typeof refresh> | undefined;
      let closing: Promise<unknown> | undefined;
      try {
        refreshing = quiet(refresh(refresher, refreshToken));
        await within(Promise.race([held.entered, refreshing]), WAIT_MS, 'refresh after its lock');
        closing = quiet(closureApp({ name: side.closure }).services.closure.close(m.partyId, NOW));
        await waiting('%identity.user_account%for update%', side.closure, side.refresh);
      } finally {
        held.release();
      }
      const [view, pair] = await within(Promise.all([closing!, refreshing!]), ROUND_MS, 'closure and refresh');
      expect(view).toMatchObject({ state: 'closed' });
      expect(await live(m)).toBe(0);
      await expect(closureApp().services.tokens.verifyAccess(pair.accessToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      await expect(refresh(closureApp(), pair.refreshToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    }, 60_000);

    it('the closure first: a refresh waits for it and is refused', async () => {
      const { m, refreshToken } = await signedIn();
      const side = roundNames('t2121', 'closure', 'refresh');
      const hooks: Hooks = { name: side.closure, afterClose: barrier() };
      let closing: Promise<unknown> | undefined;
      let refreshing: Promise<unknown> | undefined;
      try {
        closing = quiet(closureApp(hooks).services.closure.close(m.partyId, NOW));
        await within(Promise.race([hooks.afterClose!.entered, closing]), WAIT_MS, 'closure at its barrier');
        refreshing = quiet(refresh(closureApp({ name: side.refresh }), refreshToken));
        await waiting('%identity.user_account%for share%', side.refresh, side.closure);
      } finally {
        hooks.afterClose!.release();
      }
      const [closed, refreshed] = await within(Promise.allSettled([closing!, refreshing!]), ROUND_MS, 'closure and refresh');
      expect(closed).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
      expect(refreshed).toMatchObject({ status: 'rejected', reason: { code: 'UNAUTHENTICATED' } });
      expect(await live(m)).toBe(0);
    }, 60_000);

    it('the sessions end under the lock of the user row: a refresh that arrives meanwhile waits and is refused', async () => {
      const { m, refreshToken } = await signedIn();
      const side = roundNames('t2121', 'closure', 'refresh');
      const held = barrier();
      let committing = false;
      // The closure's second `for update` of the user row, the one after the account is closed, is the sessions step's.
      const closer = closureApp({
        name: side.closure,
        afterQuery: async (t) => {
          if (SET_CLOSED.test(t)) committing = true;
          else if (committing && FOR_UPDATE.test(t)) await held.hold();
        },
      });
      let closing: Promise<unknown> | undefined;
      let refreshing: Promise<unknown> | undefined;
      try {
        closing = quiet(closer.services.closure.close(m.partyId, NOW));
        await within(Promise.race([held.entered, closing]), WAIT_MS, 'sessions step after its lock');
        refreshing = quiet(refresh(closureApp({ name: side.refresh }), refreshToken));
        await waiting('%identity.user_account%for share%', side.refresh, side.closure);
      } finally {
        held.release();
      }
      const [closed, refreshed] = await within(Promise.allSettled([closing!, refreshing!]), ROUND_MS, 'closure and refresh');
      expect(closed).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
      expect(refreshed).toMatchObject({ status: 'rejected', reason: { code: 'UNAUTHENTICATED' } });
      expect(await live(m)).toBe(0);
    }, 60_000);
  });

  describe('(h) T-2089: the send turn of a per-diem top-up against the closure', () => {
    /** A load of the member on the per-diem rail as the provider left it, `submitted`, so the closure's gate passes. `collect` ends its hold. */
    async function railLoad(m: Member): Promise<{ id: string; collect: () => Promise<void> }> {
      const transfers = new TransferService(app);
      const { id } = await transfers.create({ idempotencyKey: `t2089-load-${uuidv7()}`, kind: 'load', fromPartyId: m.partyId, toPartyId: m.partyId, amount: money(2_500n, 'USD') }, NOW);
      await putMarker(app, { kind: RAIL_MARKER, subjectId: id, value: PER_DIEM_RAIL });
      await putMarker(app, { kind: 'load_hosted_enrolment', subjectId: id, value: m.enrolmentId });
      await transfers.apply(id, 'submit', NOW);
      return { id, collect: async () => void (await transfers.apply(id, 'hold', NOW), await transfers.apply(id, 'release_hold', NOW)) };
    }
    const topUpFlags = new StaticFlags(undefined, { [PER_DIEM_FLAG]: true, [PER_DIEM_LOADS_FLAG]: true });
    const topUp = (db: Database, id: string): Promise<TopUpOutcome> =>
      topUpPerDiem({ db, flags: topUpFlags, transfers: new TransferService(db), port: bank, provider: PROVIDER, homeOf: async () => HOME }, { load: { id }, net: money(2_400n, 'USD') }, NOW);
    const caseWhy = async (id: string) => (await one<{ why: string }>(`select payload->>'why' as why from ops.case where dedupe_key = $1`, [topUpCaseKey(id)]))?.why;

    it('the send turn first: the closure waits for it, then blocks, and the payment is sent once', async () => {
      const m = await member();
      const load = await railLoad(m);
      const side = roundNames('t2089', 'closure', 'topup');
      const hooks: Hooks = { name: side.closure, beforeLock: barrier() };
      const held = barrier();
      let closing: Promise<unknown> | undefined;
      let sending: Promise<TopUpOutcome> | undefined;
      try {
        closing = quiet(closureApp(hooks).services.closure.close(m.partyId, NOW));
        await within(Promise.race([hooks.beforeLock!.entered, closing]), WAIT_MS, 'closure at its barrier');
        await load.collect();
        sending = quiet(topUp(wrap(app, { name: side.topup, afterQuery: async (t) => (FOR_SHARE_USER.test(t) ? held.hold() : undefined) }), load.id));
        await within(Promise.race([held.entered, sending]), WAIT_MS, 'send turn after its lock');
        hooks.beforeLock!.release();
        await waiting('%identity.user_account%for update%', side.closure, side.topup);
      } finally {
        hooks.beforeLock!.release();
        held.release();
      }
      const [view, sent] = await within(Promise.all([closing!, sending!]), ROUND_MS, 'closure and top-up');
      expect(view).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
      expect((await closureCase(m))?.payload.why).toBe('money_in_flight');
      expect(sent).toMatchObject({ status: 'pending' });
      expect([await userStatus(m), bank.movesOf(topUpKey(load.id, 1))]).toEqual(['active', 1]);
    }, 60_000);

    it('the closure first: the send turn waits for it, then sends nothing and opens the case', async () => {
      const m = await member();
      const load = await railLoad(m);
      const side = roundNames('t2089', 'closure', 'topup');
      const hooks: Hooks = { name: side.closure, afterClose: barrier() };
      let closing: Promise<unknown> | undefined;
      let sending: Promise<TopUpOutcome> | undefined;
      try {
        closing = quiet(closureApp(hooks).services.closure.close(m.partyId, NOW));
        await within(Promise.race([hooks.afterClose!.entered, closing]), WAIT_MS, 'closure at its barrier');
        await load.collect();
        sending = quiet(topUp(wrap(app, { name: side.topup }), load.id));
        await waiting('%identity.user_account%for share%', side.topup, side.closure);
      } finally {
        hooks.afterClose!.release();
      }
      const [view, sent] = await within(Promise.all([closing!, sending!]), ROUND_MS, 'closure and top-up');
      expect(view).toMatchObject({ state: 'closed' });
      expect(sent).toEqual({ status: 'stuck' });
      expect([await userStatus(m), bank.movesOf(topUpKey(load.id, 1)), await caseWhy(load.id)]).toEqual(['closed', 0, 'member_closed']);
    }, 60_000);

    it(`${ROUNDS} rounds with no forced order, the load collected as the closure runs: exactly one of the two is done`, async () => {
      for (let i = 0; i < ROUNDS; i += 1) {
        const m = await member();
        const load = await railLoad(m);
        const [view] = await within(Promise.all([closureApp().services.closure.close(m.partyId, NOW), load.collect().then(() => topUp(wrap(app), load.id))]), ROUND_MS, `round ${i}`);
        const closed = (view as { state: string }).state === 'closed';
        expect([await userStatus(m), bank.movesOf(topUpKey(load.id, 1))]).toEqual(closed ? ['closed', 0] : ['active', 1]);
      }
    }, ROUNDS * ROUND_MS);
  });
});
