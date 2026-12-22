// TST-PAY-012 and TST-PAY-005 (T-1733) on real Postgres: closing an unsent send, ending a held one and recording an end, against the move, the resume
// pass and each other, on two real connections. One side is stopped (or killed) before EVERY statement and before and after EVERY commit while
// the other runs, and the forced waits show which lock decides. The invariant after each: a send recorded `failed` or `cancelled` never had a
// bank call, its usage went back exactly once and no case is open. CI's `postgres` job sets both URLs and fails on a skip.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { BillingSimulator, MemberAccountSimulator, type MoveInput, type MoveResult } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import { EntitlementService } from '../billing/entitlements.ts';
import { MembershipService } from '../billing/memberships.ts';
import { PlanService } from '../billing/plans.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { P2P_ENTITLEMENT, P2pLimitService } from '../p2p/limits.ts';
import { createPgDatabase, type PooledPgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { resumePerDiemMoves } from './per-diem-move-resume.ts';
import { legKey, refuseUnsentMove, runPerDiemMove, type PerDiemMoveDeps } from './per-diem-move.ts';
import { endHeldSend, finishSend, readSend } from './per-diem-send-outcome.ts';
import { insertSend, lockSend, mintSendIds, moveSend, sendById, type PerDiemSend } from './per-diem-send-store.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date();
/** Old enough for the resume pass to select a move. */
const LATER = new Date(NOW.getTime() + 10 * 60 * 1000);
const PROVIDER = 'crowded';
const AMOUNT = money(2_500n, 'USD');
const LONG = 120_000;

class SpySim extends MemberAccountSimulator {
  calls: string[] = [];
  /** Held around one bank call: the claim is open while it waits. */
  gate: { key: string; entered: () => void; wait: Promise<void> } | undefined;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.calls.push(key);
    const g = this.gate;
    if (g?.key === key) {
      g.entered();
      await g.wait;
    }
    return super.move(input, key);
  }
}

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};

/** Runs `hook` before step `at` of one side: each statement, and before the begin, before the commit and after the commit of each transaction. */
function stepper(base: Database, at: number, hook: () => Promise<void>): { db: Database; reached: () => boolean } {
  let n = 0;
  let reached = false;
  const tick = async () => {
    if (++n === at) {
      reached = true;
      await hook();
    }
  };
  const db: Database = {
    query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
      await tick();
      return base.query<R>(t, p);
    },
    transaction: async <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> => {
      await tick();
      const out = await base.transaction(async (raw) => {
        const r = await fn({
          query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
            await tick();
            return raw.query<R>(t, p);
          },
        });
        await tick();
        return r;
      });
      await tick();
      return out;
    },
  };
  return { db, reached: () => reached };
}

/** One side under a name, holding its transaction after the first statement that contains `marker`. */
function side(base: Database, name: string, marker?: string): { db: Database; entered: Promise<void>; release: () => void } {
  const entered = deferred();
  const gate = deferred();
  let held = false;
  return {
    entered: entered.p,
    release: gate.release,
    db: {
      query: (t, p) => base.query(t, p),
      transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
        base.transaction(async (raw) => {
          await tagTransaction(raw, name);
          return fn({
            query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
              const r = await raw.query<R>(t, p);
              if (marker && !held && t.includes(marker)) {
                held = true;
                entered.release();
                await gate.p;
              }
              return r;
            },
          });
        }),
    },
  };
}

class Crash extends Error {}

run('T-1733 ending a per-diem send on real Postgres (two connections as club_app)', () => {
  let owner: PooledPgDatabase;
  let one: PooledPgDatabase;
  let two: PooledPgDatabase;
  let limits: P2pLimitService;
  let memberships: MembershipService;
  const sim = new SpySim();
  const billing = new BillingSimulator();
  freshSimulatorIds([sim, billing]);
  const planCode = `t1733-${randomBytes(6).toString('hex')}`;
  const homes = new Map<string, string>();

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 2 });
    one = createPgDatabase(appUrl!, { max: 5 });
    two = createPgDatabase(appUrl!, { max: 5 });
    const plans = new PlanService(one);
    memberships = new MembershipService(one, plans, billing);
    limits = new P2pLimitService(one, memberships, new EntitlementService(one, plans), plans);
    await plans.ensurePlan(planCode, planCode);
    await plans.createVersion({ planCode, price: money(900n, 'USD'), termMonths: 10, entitlements: { [P2P_ENTITLEMENT]: { limit: '250000', unit: 'minor', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  }, LONG);
  afterAll(async () => {
    await Promise.all([owner.close(), one.close(), two.close()]);
  });

  interface World {
    send: PerDiemSend;
    senderAccount: string;
  }

  async function world(state: 'held' | 'started' = 'started'): Promise<World> {
    const inst = uuidv7();
    const home = `h:t1733${randomBytes(6).toString('hex')}`;
    homes.set(inst, home);
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'US')`, [inst]);
    const mk = async () => {
      const id = uuidv7();
      const party = uuidv7();
      await owner.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, inst, party]);
      const opened = await sim.openAccount({ subjectId: id, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: `t1733-${randomUUID()}@example.test`, mobile: `+1415${String(randomInt(1_000_000, 9_999_999))}` } }, `open-${id}`);
      if (!('accountRef' in opened) || !opened.accountRef) throw new Error('not opened');
      await linkRef(one, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: PROVIDER, externalId: opened.accountRef });
      return { id, party, account: opened.accountRef };
    };
    const s = await mk();
    const r = await mk();
    sim.credit(s.account, money(10_000n, 'USD'));
    const m = await memberships.create({ idempotencyKey: `m-${s.party}`, memberPartyId: s.party, funderPartyId: s.party, funderEmail: 'd@example.com', planCode }, NOW);
    await memberships.setStatus(m.id, 'active', NOW);
    const plan = await limits.planFor(s.party);
    const ids = mintSendIds(NOW);
    const send = await one.transaction(async (tx) => {
      await limits.admitPerDiem(tx, s.party, AMOUNT, plan, `${ids.workflowId}:usage`, NOW);
      return insertSend(tx, ids, { fromPartyId: s.party, idempotencyKey: `key-${randomUUID()}`, senderEnrolmentId: s.id, recipientEnrolmentId: r.id, toPartyId: r.party, amount: AMOUNT, market: 'US', state, ...(state === 'held' ? { holdReleasesAt: LATER } : {}), now: NOW });
    });
    return { send, senderAccount: s.account };
  }

  const moveDeps = (db: Database): PerDiemMoveDeps => ({
    db,
    flags: new StaticFlags(undefined, { 'p2p.enabled': true, 'wallet.perDiem': true }),
    transfers: new TransferService(db, 'US'),
    port: sim,
    provider: PROVIDER,
    homeOf: async (id) => homes.get(id),
  });
  const outcomeDeps = (db: Database) => ({ db, limits });
  const move = (db: Database, w: World) =>
    runPerDiemMove(moveDeps(db), { workflowId: w.send.workflowId, senderEnrolmentId: w.send.senderEnrolmentId, recipientEnrolmentId: w.send.recipientEnrolmentId, amount: w.send.amount }, NOW).then(
      (o) => o.status as string,
      (e: unknown) => (e as { code?: string }).code ?? Promise.reject(e),
    );
  /** What the sweep does to a send it must not start. */
  const close = async (db: Database, w: World) => {
    const refused = await refuseUnsentMove(moveDeps(db), w.send, NOW);
    await finishSend(outcomeDeps(db), w.send.id, NOW);
    return refused;
  };
  /** Release (T-1736): `held` to `started` under the row lock, then the move. */
  const release = async (db: Database, w: World) => {
    const moved = await db.transaction(async (tx) => {
      await lockSend(tx, w.send.id);
      return moveSend(tx, w.send.id, 'held', 'started', { now: NOW });
    });
    if (moved) await move(db, w);
    return moved;
  };

  const outCalls = (w: World) => sim.calls.filter((k) => k === legKey(w.send.workflowId, 'out')).length;
  const facts = async (w: World) => {
    const row = (await sendById(owner, w.send.id))!;
    const legs = (await owner.query<{ key: string; state: string; code: string | null }>(`select idempotency_key as key, state::text as state, failure_code as code from ops.transfer where idempotency_key like $1`, [`${w.send.workflowId}:%`])).rows;
    const cases = (await owner.query(`select 1 from ops.case where dedupe_key like '%' || $1`, [w.send.workflowId])).rows.length;
    const back = (await owner.query(`select 1 from billing.entitlement_consumption where idempotency_key = $1`, [`${w.send.workflowId}:usage:return`])).rows.length;
    // What left the sender's account at the bank. A replay after a crash repeats the port call under the same key, so calls are not payments.
    const paid = 10_000n - (await sim.account(w.senderAccount)).balance.minor;
    return { row, out: legs.find((l) => l.key.endsWith(':out')), cases, back, calls: outCalls(w), paid };
  };
  /** True at every quiet point, whatever ran or died before it. */
  const safe = async (w: World, at: string) => {
    const f = await facts(w);
    const ended = f.row.state === 'failed' || f.row.state === 'cancelled';
    expect([0n, AMOUNT.minor], `${at}: at most one payment`).toContain(f.paid);
    if (ended) {
      expect(f.calls, `${at}: recorded ${f.row.state} with no bank call`).toBe(0);
      expect(f.out === undefined || (f.out.state === 'failed' && f.out.code === 'NOT_SENT'), `${at}: the first leg can never leave`).toBe(true);
    }
    if (f.calls > 0) expect(['started', 'settled'], `${at}: asked of the bank`).toContain(f.row.state);
    if (f.row.state === 'settled') expect(f.paid, `${at}: paid once`).toBe(AMOUNT.minor);
    expect(f.back, `${at}: usage`).toBe(ended ? 1 : 0);
    expect(f.cases, `${at}: no case`).toBe(0);
    expect((await readSend(owner, w.send)).state === 'failed', `${at}: read`).toBe(f.row.state === 'failed' || f.out?.state === 'failed');
    return f;
  };
  /** The next sweep: close what was never sent, else drive what was, then record. Every send ends. */
  const sweep = async (at: string, w: World) => {
    await safe(w, at);
    if ((await sendById(owner, w.send.id))!.state === 'held') expect(await endHeldSend(outcomeDeps(one), w.send.id, 'failed', 'NOT_SENT', NOW)).toBe(true);
    else if (!(await close(one, w))) await move(one, w);
    await finishSend(outcomeDeps(one), w.send.id, NOW);
    const f = await safe(w, `${at}, after the sweep`);
    expect(['settled', 'failed', 'cancelled'], `${at}: ended`).toContain(f.row.state);
    return f.row.state;
  };

  /** `a` is stopped before step `at`; `b` runs to its end, or as far as `a`'s locks let it; then `a` goes on. False once `a` has no step `at`. */
  async function interleave(at: number, a: (db: Database) => Promise<unknown>, b: (db: Database) => Promise<unknown>): Promise<boolean> {
    let other: Promise<unknown> = Promise.resolve();
    const s = stepper(one, at, async () => {
      other = b(two);
      other.catch(() => undefined);
      await Promise.race([other.catch(() => undefined), new Promise((r) => setTimeout(r, 250))]);
    });
    await a(s.db);
    await other;
    return s.reached();
  }
  /** `a` dies before step `at` (an open transaction rolls back). False once `a` has no step `at`. */
  async function crash(at: number, a: (db: Database) => Promise<unknown>): Promise<boolean> {
    const s = stepper(one, at, async () => {
      throw new Crash(`died at ${at}`);
    });
    await a(s.db).catch((e: unknown) => {
      if (!(e instanceof Crash)) throw e;
    });
    return s.reached();
  }
  /** Every step of one side, until it has no more. */
  async function everyStep(state: 'held' | 'started', one_: (at: number, w: World) => Promise<boolean>, check: (at: string, w: World) => Promise<string>): Promise<{ steps: number; ends: Set<string> }> {
    const ends = new Set<string>();
    for (let at = 1; at <= 200; at++) {
      const w = await world(state);
      const reached = await one_(at, w);
      ends.add(await check(`step ${at}`, w));
      if (!reached) return { steps: at - 1, ends };
    }
    throw new Error('more than 200 steps');
  }
  const settleDown = async (at: string, w: World) => {
    await finishSend(outcomeDeps(one), w.send.id, NOW);
    const f = await safe(w, at);
    return f.row.state === 'started' ? sweep(at, w) : f.row.state;
  };

  it('a run stopped before every step while the send is closed: not sent, or sent once and never recorded failed', async () => {
    const r = await everyStep('started', (at, w) => interleave(at, (db) => move(db, w), (db) => close(db, w)), settleDown);
    expect(r.steps).toBeGreaterThan(15);
    expect([...r.ends].sort()).toEqual(['failed', 'settled']);
  }, LONG);

  it('the closing stopped before every step while a run goes: the same', async () => {
    const r = await everyStep('started', (at, w) => interleave(at, (db) => close(db, w), (db) => move(db, w)), settleDown);
    expect(r.steps).toBeGreaterThan(10);
    expect([...r.ends].sort()).toEqual(['failed', 'settled']);
  }, LONG);

  it('a run that dies before every step: the next sweep ends the send', async () => {
    const r = await everyStep('started', (at, w) => crash(at, (db) => move(db, w)), sweep);
    expect([...r.ends].sort()).toEqual(['failed', 'settled']);
  }, LONG);

  it('a closing that dies before every step: a run sends nothing once the leg is failed, and the next sweep ends the send', async () => {
    const r = await everyStep('started', (at, w) => crash(at, (db) => close(db, w)), sweep);
    expect([...r.ends]).toEqual(['failed']);
    const again = await everyStep('started', (at, w) => crash(at, (db) => close(db, w)), async (label, w) => {
      await move(one, w);
      return settleDown(label, w);
    });
    // A closing that died with the leg only made leaves a leg no run can send; one that died before it left nothing, and the run sends.
    expect([...again.ends].sort()).toEqual(['failed', 'settled']);
  }, LONG);

  it('two closings, one stopped before every step: one end, one give-back', async () => {
    const r = await everyStep('started', (at, w) => interleave(at, (db) => close(db, w), (db) => close(db, w)), settleDown);
    expect([...r.ends]).toEqual(['failed']);
  }, LONG);

  it('a held send ended while it is released, either side stopped before every step: one wins', async () => {
    const end = (db: Database, w: World) => endHeldSend(outcomeDeps(db), w.send.id, 'cancelled', undefined, NOW);
    for (const stopped of ['end', 'release'] as const) {
      const r = await everyStep('held', (at, w) => (stopped === 'end' ? interleave(at, (db) => end(db, w), (db) => release(db, w)) : interleave(at, (db) => release(db, w), (db) => end(db, w))), settleDown);
      expect([...r.ends].sort(), stopped).toEqual(['cancelled', 'settled']);
    }
    const twice = await everyStep('held', (at, w) => interleave(at, (db) => end(db, w), (db) => end(db, w)), settleDown);
    expect([...twice.ends]).toEqual(['cancelled']);
    const died = await everyStep('held', (at, w) => crash(at, (db) => end(db, w)), async (label, w) => {
      const f = await safe(w, label);
      return f.row.state === 'held' ? sweep(label, w) : f.row.state;
    });
    expect([...died.ends].sort()).toEqual(['cancelled', 'failed']);
  }, LONG);

  it('the resume pass, stopped before every step or running under a stopped closing, on a submitted leg: the closing answers false', async () => {
    const submitted = async (w: World) => {
      // A run that died after `submit` and before the claim.
      const moveSteps = stepper(one, 0, async () => undefined);
      const transfers = new TransferService(moveSteps.db, 'US');
      const apply = transfers.apply.bind(transfers);
      transfers.apply = async (...args) => {
        const t = await apply(...args);
        if (args[1] === 'submit') throw new Crash('died after submit');
        return t;
      };
      await expect(runPerDiemMove({ ...moveDeps(one), transfers }, { workflowId: w.send.workflowId, senderEnrolmentId: w.send.senderEnrolmentId, recipientEnrolmentId: w.send.recipientEnrolmentId, amount: w.send.amount }, NOW)).rejects.toThrow('died after submit');
    };
    const resume = (db: Database) => resumePerDiemMoves(moveDeps(db), LATER, { limit: 500 });
    const closing = async (db: Database, w: World) => {
      expect(await close(db, w)).toBe(false);
    };
    const record = (db: Database, w: World) => finishSend(outcomeDeps(db), w.send.id, NOW);
    for (const [stopped, other] of [['resume', 'closing'], ['closing', 'resume'], ['resume', 'record'], ['record', 'resume']] as const) {
      const sides = { resume, closing, record };
      const r = await everyStep(
        'started',
        async (at, w) => {
          await submitted(w);
          const reached = await interleave(at, (db) => sides[stopped](db, w), (db) => sides[other](db, w));
          // Whenever both sides ran, the resume pass itself finished the move: nothing below had to.
          if (reached || stopped === 'resume') expect((await facts(w)).out?.state, `${stopped} stopped at ${at}`).toBe('settled');
          return reached;
        },
        settleDown,
      );
      expect(r.steps, stopped).toBeGreaterThan(3);
      expect([...r.ends], stopped).toEqual(['settled']);
    }
  }, LONG);

  it('a held send ended while the same member records another: neither waits on the other in a circle', async () => {
    const another = (db: Database, w: World) =>
      (async () => {
        const plan = await limits.planFor(w.send.fromPartyId);
        const ids = mintSendIds(NOW);
        await db.transaction(async (tx) => {
          await limits.admitPerDiem(tx, w.send.fromPartyId, AMOUNT, plan, `${ids.workflowId}:usage`, NOW);
          await insertSend(tx, ids, { fromPartyId: w.send.fromPartyId, idempotencyKey: `key-${randomUUID()}`, senderEnrolmentId: w.send.senderEnrolmentId, recipientEnrolmentId: w.send.recipientEnrolmentId, toPartyId: w.send.toPartyId, amount: AMOUNT, market: 'US', state: 'held', holdReleasesAt: LATER, now: NOW });
        });
      })();
    const end = (db: Database, w: World) => endHeldSend(outcomeDeps(db), w.send.id, 'cancelled', undefined, NOW);
    for (const stopped of ['end', 'another'] as const) {
      const sides = { end, another };
      const r = await everyStep('held', (at, w) => interleave(at, (db) => sides[stopped](db, w), (db) => sides[stopped === 'end' ? 'another' : 'end'](db, w)), async (label, w) => {
        // On the last pass the stopped side has no such step, so the other never ran.
        await end(one, w);
        return settleDown(label, w);
      });
      expect([...r.ends], stopped).toEqual(['cancelled']);
    }
  }, LONG);

  describe('the lock that decides, forced', () => {
    const forced = async (holderMarker: string, waiting: { like: string; event?: string }, holder: (db: Database) => Promise<unknown>, waiter: (db: Database) => Promise<unknown>) => {
      const names = roundNames('t1733', 'holder', 'waiter');
      const h = side(one, names.holder, holderMarker);
      const held = holder(h.db);
      await h.entered;
      const waits = waiter(side(two, names.waiter).db);
      try {
        await waitForLockWait(owner, { ...waiting, waiter: names.waiter, holder: names.holder });
      } finally {
        h.release();
      }
      return Promise.all([held, waits]);
    };
    const refuse = (db: Database, w: World) => refuseUnsentMove(moveDeps(db), w.send, NOW);

    it('the leg row: a `submit` that holds it makes the closing answer false; a closing that holds it refuses the `submit`', async () => {
      const a = await world();
      const [, refused] = await forced(`update ops.transfer set state`, { like: '%from ops.transfer where id = $1 for update%' }, (db) => move(db, a), async (db) => {
        // The leg exists by now: the refusal's create finds it and its `fail` waits for the row.
        return refuse(db, a);
      });
      expect(refused).toBe(false);
      expect(await settleDown('submit first', a)).toBe('settled');

      const b = await world();
      const leg = await new TransferService(one, 'US').create({ idempotencyKey: legKey(b.send.workflowId, 'out'), kind: 'p2p', fromPartyId: b.send.fromPartyId, amount: AMOUNT, note: `pdm1:${b.send.senderEnrolmentId}:${b.send.recipientEnrolmentId}:h=0000000000000000` }, NOW);
      expect(leg.state).toBe('created');
      const [closed] = await forced(`update ops.transfer set state`, { like: '%from ops.transfer where id = $1 for update%' }, (db) => refuse(db, b), (db) => new TransferService(db, 'US').apply(leg.id, 'submit', NOW).catch((e: unknown) => (e as { code: string }).code));
      expect(closed).toBe(true);
      expect(await settleDown('closing first', b)).toBe('failed');
    }, LONG);

    it('the leg key: an uncommitted `out` leg of either side makes the other wait for it', async () => {
      const a = await world();
      const [closed, answer] = await forced('insert into ops.transfer (', { like: 'insert into ops.transfer (%' }, (db) => refuse(db, a), (db) => move(db, a));
      expect([closed, answer]).toEqual([true, 'IDEMPOTENCY_CONFLICT']);
      expect(await settleDown('the closing made the leg', a)).toBe('failed');
      const b = await world();
      const [status, refused] = await forced('insert into ops.transfer (', { like: 'insert into ops.transfer (%' }, (db) => move(db, b), (db) => refuse(db, b));
      // Whoever takes the row first after the insert decides; both answers are safe.
      expect(await settleDown(`the run made the leg (${String(status)}, ${String(refused)})`, b)).toBe(refused ? 'failed' : 'settled');
    }, LONG);

    it('the send row: two records of one end, and a cancel against a release', async () => {
      const a = await world();
      expect(await move(one, a)).toBe('settled');
      const record = (db: Database) => finishSend(outcomeDeps(db), a.send.id, NOW, { answered: true });
      expect(await forced('for update', { like: '%from ops.per_diem_send where id = $1 for update%' }, record, record)).toEqual([{ state: 'settled' }, undefined]);

      const cancel = (db: Database, w: World) => endHeldSend(outcomeDeps(db), w.send.id, 'cancelled', undefined, NOW);
      const b = await world('held');
      expect(await forced('for update', { like: '%from ops.per_diem_send where id = $1 for update%' }, (db) => cancel(db, b), (db) => release(db, b))).toEqual([true, false]);
      expect(await settleDown('cancel first', b)).toBe('cancelled');
      const c = await world('held');
      expect(await forced('for update', { like: '%from ops.per_diem_send where id = $1 for update%' }, (db) => release(db, c), (db) => cancel(db, c))).toEqual([true, false]);
      expect(await settleDown('release first', c)).toBe('settled');
    }, LONG);

    it('a bank call in flight under its claim: the closing answers false without waiting and nothing is recorded', async () => {
      const w = await world();
      const entered = deferred();
      const go = deferred();
      sim.gate = { key: legKey(w.send.workflowId, 'out'), entered: entered.release, wait: go.p };
      const running = move(one, w);
      await entered.p;
      try {
        expect(await refuseUnsentMove(moveDeps(two), w.send, NOW)).toBe(false);
        expect(await finishSend(outcomeDeps(two), w.send.id, NOW)).toBeUndefined();
        expect(await readSend(two, w.send)).toEqual({ state: 'pending' });
      } finally {
        go.release();
        sim.gate = undefined;
      }
      expect(await running).toBe('settled');
      expect(await settleDown('in flight', w)).toBe('settled');
    }, LONG);
  });
});
