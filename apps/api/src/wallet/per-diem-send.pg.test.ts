// TST-PAY-005 (T-1734) on real Postgres: two `PerDiemSendService.start` calls under one key on two connections. The first is held inside its insert
// transaction while the second is forced to wait on the key lock; both end with the one send, one row and two legs. The second loser is one whose
// own check refuses it, so it goes through the read that precedes a refusal. And (T-1924) a cancel and a release of one held send, each in turn holding the row. CI's `postgres` job sets both URLs and fails on a skip.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, Secret, uuidv7, type DomainError } from '@zuz/domain';
import { BillingSimulator, MemberAccountSimulator, type MemberAccountView, type MoveInput, type MoveResult } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import { EntitlementService } from '../billing/entitlements.ts';
import { MembershipService } from '../billing/memberships.ts';
import { PlanService } from '../billing/plans.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { P2pLimitService } from '../p2p/limits.ts';
import { createPgDatabase, type PooledPgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { PerDiemRecipients } from './per-diem-recipient.ts';
import { lockSend, moveSend, sendById } from './per-diem-send-store.ts';
import { PerDiemSendService } from './per-diem-send.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const PROVIDER = 'crowded';
const LONG = 120_000;

class SpySim extends MemberAccountSimulator {
  calls: string[] = [];
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.calls.push(key);
    return super.move(input, key);
  }
}

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};

/** One side under a name; with `marker` it holds its transaction after the first statement that contains it. */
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

async function world(owner: Database, one: Database, sim: SpySim, homes: Map<string, string>) {
  const inst = uuidv7();
  const home = `h:t1734${randomBytes(6).toString('hex')}`;
  homes.set(inst, home);
  await owner.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'US')`, [inst]);
  const mk = async () => {
    const id = uuidv7();
    const party = randomUUID();
    await owner.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, inst, party]);
    const opened = await sim.openAccount({ subjectId: id, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: `t1734-${randomUUID()}@example.test`, mobile: `+1415${String(randomInt(1_000_000, 9_999_999))}` } }, `open-${id}`);
    if (!('accountRef' in opened) || !opened.accountRef) throw new Error('not opened');
    await linkRef(one, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: PROVIDER, externalId: opened.accountRef });
    return { id, party, account: opened.accountRef };
  };
  const a = await mk();
  const b = await mk();
  sim.credit(a.account, money(10_000n, 'USD'));
  return { a, b };
}

/** `short`: this side's balance read answers that nothing is available, so its own check refuses the send. */
function service(db: Database, short: boolean, sim: SpySim, billing: BillingSimulator, homes: Map<string, string>): PerDiemSendService {
  const port = !short
    ? sim
    : Object.assign(Object.create(sim) as SpySim, {
        account: async (ref: string): Promise<MemberAccountView> => ({ ...(await sim.account(ref)), available: money(0n, 'USD') }),
      });
  const identity = { findUser: async (id: string) => ({ partyId: id, status: 'active' }) as never, getRestriction: async () => undefined };
  const kyc = { isApproved: async () => true, requireApproved: async () => undefined };
  const homeOf = async (id: string) => homes.get(id);
  const plans = new PlanService(db);
  return new PerDiemSendService({
    db,
    flags: new StaticFlags(undefined, { 'p2p.enabled': true, 'wallet.perDiem': true }),
    market: 'US',
    transfers: new TransferService(db, 'US'),
    port,
    provider: PROVIDER,
    homeOf,
    recipients: new PerDiemRecipients({ db, provider: PROVIDER, homeOf, identity, kyc }),
    limits: new P2pLimitService(db, new MembershipService(db, plans, billing), new EntitlementService(db, plans), plans),
    identity,
    kyc,
    preferences: { receiveCurrencyOf: async (_party, sent) => sent },
    displayNames: { getMany: async () => new Map() },
    pii: createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) }),
  });
}

run('T-1734 two starts under one key on real Postgres (two connections as club_app)', () => {
  let owner: PooledPgDatabase;
  let one: PooledPgDatabase;
  let two: PooledPgDatabase;
  const sim = new SpySim();
  const billing = new BillingSimulator();
  freshSimulatorIds([sim, billing]);
  const homes = new Map<string, string>();

  beforeAll(() => {
    owner = createPgDatabase(ownerUrl!, { max: 2 });
    one = createPgDatabase(appUrl!, { max: 5 });
    two = createPgDatabase(appUrl!, { max: 5 });
  });
  afterAll(async () => {
    await Promise.all([owner.close(), one.close(), two.close()]);
  });

  it.each([
    ['passes every check', false],
    ['its own check would refuse', true],
  ])(
    'the second waits on the key lock and gets the send: a loser that %s',
    async (_name, short) => {
      const { a, b } = await world(owner, one, sim, homes);
      const names = roundNames('t1734', 'first', 'second');
      const first = side(one, names.first, 'insert into ops.per_diem_send');
      const second = side(two, names.second);
      const key = `key-${randomUUID()}`;
      const body = { toPartyId: b.party, amount: { minor: '2500', currency: 'USD' } };
      sim.calls = [];
      const winner = service(first.db, false, sim, billing, homes).start(a.party, a.id, body, key, new Date());
      await first.entered;
      const loser = service(second.db, short, sim, billing, homes).start(a.party, a.id, body, key, new Date());
      // Both are settled below; this keeps an early refusal from going unhandled while the wait is watched.
      loser.catch(() => undefined);
      try {
        await waitForLockWait(owner, { like: '%member-send-key%', waiter: names.second, holder: names.first, event: 'advisory' });
      } finally {
        first.release();
      }
      const [won, lost] = await Promise.all([winner, loser]);
      expect(won.state).toBe('settled');
      expect(lost.id).toBe(won.id);
      const r = await owner.query<{ sends: number; legs: number }>(
        `select (select count(*)::int from ops.per_diem_send where from_party_id = $1) as sends,
                (select count(*)::int from ops.transfer where from_party_id = $1 or to_party_id = $2) as legs`,
        [a.party, b.party],
      );
      expect(r.rows[0]).toEqual({ sends: 1, legs: 2 });
      expect(sim.calls).toHaveLength(2);
    },
    LONG,
  );
});

run('T-1924 a cancel against a release on real Postgres (two connections as club_app)', () => {
  let owner: PooledPgDatabase;
  let one: PooledPgDatabase;
  let two: PooledPgDatabase;
  const sim = new SpySim();
  const billing = new BillingSimulator();
  freshSimulatorIds([sim, billing]);
  const homes = new Map<string, string>();

  beforeAll(() => {
    owner = createPgDatabase(ownerUrl!, { max: 2 });
    one = createPgDatabase(appUrl!, { max: 5 });
    two = createPgDatabase(appUrl!, { max: 5 });
  });
  afterAll(async () => {
    await Promise.all([owner.close(), one.close(), two.close()]);
  });

  /** What `release` (T-1736) does before its move: `held` to `started` under the row lock. */
  const release = (db: Database, id: string) =>
    db.transaction(async (tx) => (await lockSend(tx, id))?.state === 'held' && moveSend(tx, id, 'held', 'started', { now: new Date() }));

  it.each(['cancel', 'release'] as const)(
    'the %s gets the row first, the other waits on it and changes nothing',
    async (winner) => {
      const { a, b } = await world(owner, one, sim, homes);
      // Above the hold threshold.
      sim.credit(a.account, money(10_000n, 'USD'));
      const held = await service(one, false, sim, billing, homes).start(a.party, a.id, { toPartyId: b.party, amount: { minor: '20000', currency: 'USD' } }, `key-${randomUUID()}`, new Date());
      expect(held.state).toBe('held');
      sim.calls = [];
      const returns = vi.spyOn(P2pLimitService.prototype, 'giveBack');
      const names = roundNames('t1924', 'first', 'second');
      const first = side(one, names.first, 'update ops.per_diem_send set state');
      const second = side(two, names.second);
      const cancel = (db: Database) =>
        service(db, false, sim, billing, homes)
          .cancel(a.party, held.id, new Date())
          .then((v): string => v.state, (e: unknown) => (e as DomainError).code);
      const leading = winner === 'cancel' ? cancel(first.db) : release(first.db, held.id);
      await first.entered;
      const trailing = winner === 'cancel' ? release(second.db, held.id) : cancel(second.db);
      trailing.catch(() => undefined);
      try {
        await waitForLockWait(owner, { like: '%ops.per_diem_send where id = $1 for update%', waiter: names.second, holder: names.first });
      } finally {
        first.release();
      }
      expect(await Promise.all([leading, trailing])).toEqual(winner === 'cancel' ? ['cancelled', false] : [true, 'IDEMPOTENCY_CONFLICT']);
      expect((await sendById(owner, held.id))?.state).toBe(winner === 'cancel' ? 'cancelled' : 'started');
      // The member's usage goes back only with the cancel, once.
      expect(returns).toHaveBeenCalledTimes(winner === 'cancel' ? 1 : 0);
      returns.mockRestore();
      expect(sim.calls).toEqual([]);
    },
    LONG,
  );
});
