// TST-WAL-016 (T-2087) on real Postgres, two connections as `club_app`: a payment that comes back and the release of the same load (the send turn of its
// top-up), at once and in each order. A return stored before the bank call stops that call (T-2270); one that comes during the call waits for its end, and the
// load ends as the payment does. CI's `postgres` job sets both URLs.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { BillingSimulator, MemberAccountError, MemberAccountSimulator, type FundingPort, type Load, type MoveInput, type MoveResult } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import { MembershipService } from '../billing/memberships.ts';
import { PlanService } from '../billing/plans.ts';
import type { Database } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { linkRef } from '../ops/external-ref.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { createPgDatabase, type PooledPgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { TransferService } from '../transfers/service.ts';
import { returnedCaseKey } from './load-cases.ts';
import { LoadService } from './loads.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { ENROLMENT_MARKER, PER_DIEM_RAIL, RAIL_MARKER } from './per-diem-topup.ts';

const [ownerUrl, appUrl] = [process.env['TEST_PG_URL'], process.env['TEST_PG_URL_APP']];
const NOW = new Date('2026-12-28T09:00:00Z');
const AMOUNT = money(2_500n, 'USD');

/** A stop: one side waits `at` it, the other learns that it is `reached` and lets it `go`. */
const stop = () => {
  let [reach, go] = [(): void => undefined, (): void => undefined];
  const reached = new Promise<void>((r) => (reach = r));
  const open = new Promise<void>((r) => (go = r));
  return { at: () => (reach(), open), reached, go: () => go() };
};
/** Names every transaction of this side; `beforeCommit` runs in the first one that goes through, `afterCommit` once that one is committed. */
const side = (base: Database, name: string, beforeCommit: () => Promise<void> = async () => undefined, afterCommit: () => Promise<void> = async () => undefined): Database => {
  let first = true;
  return {
    query: (t, p) => base.query(t, p),
    transaction: async (fn) => {
      let mine = false;
      const r = await base.transaction(async (tx) => {
        await tagTransaction(tx, name);
        const out = await fn(tx);
        mine = first;
        first = false;
        if (mine) await beforeCommit();
        return out;
      });
      if (mine) await afterCommit();
      return r;
    },
  };
};

(ownerUrl && appUrl ? describe : describe.skip)('a returned payment and the release of a rail load on real Postgres (T-2087)', { timeout: 60_000 }, () => {
  let [owner, one, two] = [] as unknown as [PooledPgDatabase, PooledPgDatabase, PooledPgDatabase];
  class Bank extends MemberAccountSimulator {
    moves: string[] = [];
    /** Runs inside the next bank call, before the bank pays. */
    during: (() => Promise<void>) | undefined;
    override async move(input: MoveInput, key: string): Promise<MoveResult> {
      this.moves.push(key);
      const f = this.during;
      this.during = undefined;
      await f?.();
      return super.move(input, key);
    }
  }
  const bank = new Bank();
  freshSimulatorIds([bank]);
  beforeAll(() => void ([owner, one, two] = [createPgDatabase(ownerUrl!, { max: 2 }), createPgDatabase(appUrl!, { max: 5 }), createPgDatabase(appUrl!, { max: 5 })]));
  afterAll(async () => void (await Promise.all([owner.close(), one.close(), two.close()])));

  /** A collected rail load whose hold is over, `pending`, with a funded home. */
  async function world() {
    const [party, enrolment, institution, home, loadId] = [uuidv7(), uuidv7(), uuidv7(), `h:t2087${randomBytes(6).toString('hex')}`, `ld_${randomBytes(8).toString('hex')}`];
    await owner.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'active', $4)`, [party, randomBytes(32), randomBytes(16), NOW]);
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'US')`, [institution]);
    await owner.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, institution, party]);
    const opened = await bank.openAccount({ subjectId: enrolment, homeRef: home, owner: { firstName: 'Noa', lastName: 'Example', email: 'noa@example.test', mobile: '+14155550100' } }, `open-${enrolment}`);
    if (!('accountRef' in opened)) throw new Error('no account');
    await linkRef(one, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: 'crowded', externalId: opened.accountRef });
    bank.fundHome(home, money(10_000n, 'USD'));
    const transfers = new TransferService(one, 'US');
    const { id } = await transfers.create({ idempotencyKey: `load-${uuidv7()}`, kind: 'load', fromPartyId: party, toPartyId: party, amount: AMOUNT }, NOW);
    await putMarker(one, { kind: RAIL_MARKER, subjectId: id, value: PER_DIEM_RAIL });
    await putMarker(one, { kind: ENROLMENT_MARKER, subjectId: id, value: enrolment });
    await linkRef(one, { entityType: 'transfer', entityId: id, provider: 'crowded', externalId: loadId });
    for (const e of ['submit', 'hold', 'release_hold'] as const) await transfers.apply(id, e, NOW);

    const service = (db: Database, status: Load['status']) => {
      const ledger = new PostgresLedger(db);
      const read: Load = { loadId, method: 'card', amount: AMOUNT, status, metadata: { feeMinor: '100', feeCovered: 'true' }, ...(status === 'failed' ? { failureCode: 'RETURNED' } : {}) };
      return new LoadService({
        db, port: { getLoad: async () => read } as unknown as FundingPort, ledger, accounts: new AccountService(db, ledger), transfers: new TransferService(db, 'US'), provider: 'crowded',
        memberships: new MembershipService(db, new PlanService(db), new BillingSimulator()), flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'wallet.perDiem': true, 'wallet.perDiemLoads': true }),
        perDiemRail: { port: bank, provider: 'crowded', homeOf: async () => home },
      });
    };
    /** Each side applies what it read of the payment; the release read it before it came back. */
    const release = (db: Database) => service(db, 'succeeded').applyVendorLoad(loadId, NOW).then((t) => t!.state);
    const comesBack = (db: Database) => service(db, 'failed').applyVendorLoad(loadId, NOW).then((t) => t!.state);
    const facts = async () => {
      const cases = (await owner.query<{ stage: string }>(`select payload->>'stage' as stage from ops.case where dedupe_key = $1 or payload->>'loadId' = $2`, [returnedCaseKey(id), id])).rows.map((c) => c.stage);
      const journals = (await owner.query('select 1 from ledger.journal where transfer_id = $1', [id])).rows.length;
      return { state: (await transfers.get(id))!.state, inPerDiem: (await bank.account(opened.accountRef)).balance.minor, cases, journals, moves: bank.moves.filter((k) => k.includes(id)).length };
    };
    return { release, comesBack, facts, names: roundNames('t2087', 'first', 'second') };
  }

  it('the return first: the release waits for the load’s row, finds it failed and sends nothing', async () => {
    const w = await world();
    const gate = stop();
    const back = w.comesBack(side(one, w.names.first, gate.at));
    await gate.reached;
    const released = w.release(side(two, w.names.second));
    await waitForLockWait(owner, { like: 'select state from ops.transfer%for update', waiter: w.names.second, holder: w.names.first });
    gate.go();
    expect([await back, await released, await w.facts()]).toEqual(['failed', 'failed', { state: 'failed', inPerDiem: 0n, cases: [], journals: 0, moves: 0 }]);
  });

  it('the return after the send turn and before the bank call: the attempt is ended, the load fails and the release sends nothing (T-2270)', async () => {
    const w = await world();
    const gate = stop();
    const released = w.release(side(one, w.names.first, undefined, gate.at));
    await gate.reached;
    const back = await w.comesBack(two);
    gate.go();
    expect([back, await released, await w.facts()]).toEqual(['failed', 'failed', { state: 'failed', inPerDiem: 0n, cases: [], journals: 0, moves: 0 }]);
  });

  it('the bank call first: the return waits for its end, asks for nothing more, and the load settles with one case (T-2270)', async () => {
    const w = await world();
    const gate = stop();
    bank.during = gate.at;
    const released = w.release(side(one, w.names.first));
    await gate.reached;
    const back = w.comesBack(side(two, w.names.second));
    await waitForLockWait(owner, { like: '%ops.transfer%for update', waiter: w.names.second, holder: w.names.first });
    gate.go();
    expect([await released, await back]).toEqual(['settled', 'settled']);
    const f = await w.facts();
    expect(f).toMatchObject({ state: 'settled', inPerDiem: 2_500n, journals: 0, moves: 1 });
    // Read before the release settled the load, or after it.
    expect(['after_topup', 'after_release']).toContain(f.cases.join());
  });

  it('a return being stored while an unanswered top-up is run again: the run waits for it and asks for no payment (T-2270)', async () => {
    const w = await world();
    bank.during = async () => { throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'no answer'); };
    expect(await w.release(one)).toBe('pending');
    const gate = stop();
    const back = w.comesBack(side(one, w.names.first, gate.at));
    await gate.reached;
    const again = w.release(side(two, w.names.second));
    await waitForLockWait(owner, { like: '%ops.transfer%for share', waiter: w.names.second, holder: w.names.first });
    gate.go();
    expect([await back, await again, await w.facts()]).toEqual(['pending', 'pending', { state: 'pending', inPerDiem: 0n, cases: ['after_topup'], journals: 0, moves: 1 }]);
  });

  it('left to run at once, a load ends failed or stays pending with nothing paid, or it settles paid once', async () => {
    for (let i = 0; i < 25; i++) {
      const w = await world();
      const sides = [w.release(one), w.comesBack(two), w.release(two)];
      await Promise.all(i % 2 ? sides.reverse() : sides);
      const f = await w.facts();
      const paid = f.state === 'settled';
      expect(['failed', 'pending', 'settled']).toContain(f.state);
      expect([f.inPerDiem, f.moves, f.journals], f.state).toEqual(paid ? [2_500n, 1, 0] : [0n, 0, 0]);
      if (!paid) expect(f.cases, f.state).toEqual(f.state === 'failed' ? [] : ['after_topup']);
    }
  });
});
