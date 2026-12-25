// TST-PAY-003 and TST-PAY-012 (T-1926) on real Postgres, two connections as `club_app`: the send sweep against another sweep, against the member's
// cancel while its transaction is open, and against the move resume while the sweep's bank call is in flight. CI's `postgres` job sets both URLs.
// The sweep and the resume read the whole market, so each case records its send at a time of its own and passes a cursor just before it.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { MemberAccountSimulator, type MoveInput, type MoveResult } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createPgDatabase, type PooledPgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { resumePerDiemMoves } from './per-diem-move-resume.ts';
import { legKey, type PerDiemMoveDeps } from './per-diem-move.ts';
import { endHeldSend } from './per-diem-send-outcome.ts';
import { insertSend, mintSendIds, sendById, type PerDiemSend } from './per-diem-send-store.ts';
import { sweepPerDiemSends, type PerDiemSendSweepDeps } from './per-diem-send-sweep.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const PROVIDER = 'crowded';
const MIN = 60_000;
const AMOUNT = money(2_500n, 'USD');
/** A test here makes one session wait for another, so the suite sets its own limit: a slow runner does not fail it. */
const TEST_MS = 40_000;

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};

class SpySim extends MemberAccountSimulator {
  calls: string[] = [];
  /** Holds one bank call, so its claim stays open. */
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

/** Every transaction of this side carries `name`, so a lock wait can be told apart. */
const named = (base: Database, name: string): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (tx) => {
      await tagTransaction(tx, name);
      return fn(tx);
    }),
});

run('T-1926 the per-diem send sweep on real Postgres (two connections as club_app)', { timeout: TEST_MS }, () => {
  let owner: PooledPgDatabase;
  let one: PooledPgDatabase;
  let two: PooledPgDatabase;
  const sim = new SpySim();
  freshSimulatorIds([sim]);
  const homes = new Map<string, string>();

  beforeAll(() => {
    owner = createPgDatabase(ownerUrl!, { max: 2 });
    one = createPgDatabase(appUrl!, { max: 5 });
    two = createPgDatabase(appUrl!, { max: 5 });
  });
  afterAll(async () => {
    await Promise.all([owner.close(), one.close(), two.close()]);
  });

  interface World {
    send: PerDiemSend;
    senderAccount: string;
    /** When the send was recorded. */
    t: Date;
    at: (ms: number) => Date;
    /** Just before this send, on either page. */
    after: { createdAt: Date; id: string };
  }

  async function world(state: 'held' | 'started'): Promise<World> {
    const t = new Date(Date.UTC(2100, 0, 1) + randomInt(0, 2 ** 40));
    const inst = uuidv7();
    const home = `h:t1926${randomBytes(6).toString('hex')}`;
    homes.set(inst, home);
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'US')`, [inst]);
    const mk = async () => {
      const id = uuidv7();
      const party = uuidv7();
      await owner.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, inst, party]);
      const opened = await sim.openAccount({ subjectId: id, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: `t1926-${randomUUID()}@example.test`, mobile: `+1415${String(randomInt(1_000_000, 9_999_999))}` } }, `open-${id}`);
      if (!('accountRef' in opened) || !opened.accountRef) throw new Error('not opened');
      await linkRef(one, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: PROVIDER, externalId: opened.accountRef });
      return { id, party, account: opened.accountRef };
    };
    const s = await mk();
    const r = await mk();
    sim.credit(s.account, money(10_000n, 'USD'));
    const at = (ms: number) => new Date(t.getTime() + ms);
    const send = await one.transaction((tx) =>
      insertSend(tx, mintSendIds(t), { fromPartyId: s.party, idempotencyKey: `key-${randomUUID()}`, senderEnrolmentId: s.id, recipientEnrolmentId: r.id, toPartyId: r.party, amount: AMOUNT, market: 'US', state, ...(state === 'held' ? { holdReleasesAt: at(MIN) } : {}), now: t }),
    );
    return { send, senderAccount: s.account, t, at, after: { createdAt: at(-1), id: '00000000-0000-0000-0000-000000000000' } };
  }

  const moveDeps = (db: Database): PerDiemMoveDeps => ({ db, flags: new StaticFlags(undefined, { 'p2p.enabled': true, 'wallet.perDiem': true }), transfers: new TransferService(db, 'US'), port: sim, provider: PROVIDER, homeOf: async (id) => homes.get(id) });
  const sweepDeps = (db: Database, mayStart: () => Promise<void> = async () => undefined): PerDiemSendSweepDeps => ({
    ...moveDeps(db),
    limits: { giveBack: async () => undefined },
    sends: {
      mayStart: async () => {
        await mayStart();
        return 'ok';
      },
    },
  });
  const sweep = (w: World, deps: PerDiemSendSweepDeps) => sweepPerDiemSends(deps, w.at(2 * MIN), { limit: 1, after: { held: w.after, started: w.after } });
  /** Both sides stop in their first check, so both are past it before either goes on. */
  const together = () => {
    let arrived = 0;
    const both = deferred();
    return () => {
      let first = true;
      return async () => {
        if (!first) return;
        first = false;
        if (++arrived === 2) both.release();
        await both.p;
      };
    };
  };
  const facts = async (w: World) => ({
    state: (await sendById(owner, w.send.id))!.state,
    calls: (['out', 'in'] as const).map((l) => sim.calls.filter((k) => k === legKey(w.send.workflowId, l)).length),
    paid: 10_000n - (await sim.account(w.senderAccount)).balance.minor,
  });

  it('two passes past the check make one release and one bank call for each leg', async () => {
    const w = await world('held');
    const meet = together();
    const [x, y] = await Promise.all([sweep(w, sweepDeps(one, meet())), sweep(w, sweepDeps(two, meet()))]);
    expect([x.released + y.released, x.errors + y.errors]).toEqual([1, 0]);
    expect(await facts(w)).toEqual({ state: 'settled', calls: [1, 1], paid: AMOUNT.minor });
  });

  it('a pass against an open cancel waits for it and then does nothing', async () => {
    const w = await world('held');
    const names = roundNames('t1926', 'cancel', 'sweep');
    const locked = deferred();
    const go = deferred();
    const cancel = one.transaction(async (tx) => {
      await tagTransaction(tx, names.cancel);
      expect(await endHeldSend({ db: one, limits: { giveBack: async () => undefined } }, w.send.id, 'cancelled', undefined, w.t, tx)).toBe(true);
      locked.release();
      await go.p;
    });
    await locked.p;
    const passed = sweep(w, sweepDeps(named(two, names.sweep)));
    await waitForLockWait(owner, { like: 'update ops.per_diem_send%', waiter: names.sweep, holder: names.cancel });
    go.release();
    await cancel;
    expect([(await passed).released, (await passed).errors]).toEqual([0, 0]);
    expect(await facts(w)).toEqual({ state: 'cancelled', calls: [0, 0], paid: 0n });
  });

  it('two passes on one unsent `started` send make one bank call for each leg', async () => {
    const w = await world('started');
    const meet = together();
    const [x, y] = await Promise.all([sweep(w, sweepDeps(one, meet())), sweep(w, sweepDeps(two, meet()))]);
    expect([x.started + y.started, x.errors + y.errors]).toEqual([2, 0]);
    expect(await facts(w)).toEqual({ state: 'settled', calls: [1, 1], paid: AMOUNT.minor });
  });

  it('the move resume waits on the leg claim of a bank call the sweep has in flight, and asks the bank nothing of its own', async () => {
    const w = await world('started');
    const names = roundNames('t1926', 'sweep', 'resume');
    const entered = deferred();
    const gate = deferred();
    sim.gate = { key: legKey(w.send.workflowId, 'out'), entered: entered.release, wait: gate.p };
    const passed = sweep(w, sweepDeps(named(one, names.sweep)));
    await entered.p;
    sim.gate = undefined;
    const resumed = resumePerDiemMoves(moveDeps(named(two, names.resume)), w.at(10 * MIN), { limit: 1, after: w.after });
    await waitForLockWait(owner, { like: '%pg_advisory_xact_lock%', waiter: names.resume, holder: names.sweep, event: 'advisory' });
    gate.release();
    expect([(await passed).errors, (await resumed).errors]).toEqual([0, 0]);
    expect(await facts(w)).toEqual({ state: 'settled', calls: [1, 1], paid: AMOUNT.minor });
  });
});
