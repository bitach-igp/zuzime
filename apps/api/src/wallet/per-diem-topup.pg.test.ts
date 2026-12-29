// TST-WAL-016 (T-2086) on real Postgres, two connections as `club_app`: the send turn against another run, a failure of the load and a closure of the
// member, and a dismissal of its case against the bank call (T-2088). CI's `postgres` job sets both URLs.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { MemberAccountError, MemberAccountSimulator, type MoveInput, type MoveResult } from '@zuz/ports';
import { OpsCases } from '../admin/cases.ts';
import { AuditService } from '../audit/service.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { createPgDatabase, type PooledPgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { mayHaveToppedUp, PER_DIEM_RAIL, RAIL_MARKER, topUpCaseKey, topUpPerDiem } from './per-diem-topup.ts';

const [ownerUrl, appUrl] = [process.env['TEST_PG_URL'], process.env['TEST_PG_URL_APP']];
const NOW = new Date('2026-12-28T09:00:00Z');
const NET = money(2_400n, 'USD');

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};
/** A stop two sides share: one waits `at` it, the other learns that it is `reached` and lets it `go`. */
const stop = () => {
  const [reached, open] = [deferred(), deferred()];
  return { at: () => (reached.release(), open.p), reached: reached.p, go: open.release };
};
class Bank extends MemberAccountSimulator {
  calls: string[] = [];
  /** Runs inside the bank call, before the bank pays. */
  during: () => Promise<void> = async () => undefined;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.calls.push(key);
    await this.during();
    return super.move(input, key);
  }
}
/** Names every transaction of this side; `beforeCommit` runs in its first one. */
const side = (base: Database, name: string, beforeCommit: () => Promise<void> = async () => undefined): Database => {
  let first = true;
  return {
    query: (t, p) => base.query(t, p),
    transaction: (fn) => base.transaction(async (tx) => {
      await tagTransaction(tx, name);
      const r = await fn(tx);
      if (first) {
        first = false;
        await beforeCommit();
      }
      return r;
    }),
  };
};

(ownerUrl && appUrl ? describe : describe.skip)('topUpPerDiem on real Postgres (T-2086, two connections as club_app)', { timeout: 40_000 }, () => {
  let [owner, one, two] = [] as unknown as [PooledPgDatabase, PooledPgDatabase, PooledPgDatabase];
  const bank = new Bank();
  freshSimulatorIds([bank]);
  beforeAll(() => void ([owner, one, two] = [createPgDatabase(ownerUrl!, { max: 2 }), createPgDatabase(appUrl!, { max: 5 }), createPgDatabase(appUrl!, { max: 5 })]));
  afterAll(async () => void (await Promise.all([owner.close(), one.close(), two.close()])));

  async function world() {
    const [party, enrolment, institution, home] = [uuidv7(), uuidv7(), uuidv7(), `h:t2086${randomBytes(6).toString('hex')}`];
    await owner.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'active', $4)`, [party, randomBytes(32), randomBytes(16), NOW]);
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'US')`, [institution]);
    await owner.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, institution, party]);
    const opened = await bank.openAccount({ subjectId: enrolment, homeRef: home, owner: { firstName: 'Noa', lastName: 'Example', email: 'noa@example.test', mobile: '+14155550100' } }, `open-${enrolment}`);
    if (!('accountRef' in opened)) throw new Error('no account');
    await linkRef(one, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: 'crowded', externalId: opened.accountRef });
    bank.fundHome(home, money(10_000n, 'USD'));
    const transfers = new TransferService(one, 'US');
    const load = await transfers.create({ idempotencyKey: `load-${uuidv7()}`, kind: 'load', fromPartyId: party, toPartyId: party, amount: money(2_500n, 'USD') }, NOW);
    await putMarker(one, { kind: RAIL_MARKER, subjectId: load.id, value: PER_DIEM_RAIL });
    await putMarker(one, { kind: 'load_hosted_enrolment', subjectId: load.id, value: enrolment });
    for (const e of ['submit', 'hold', 'release_hold'] as const) await transfers.apply(load.id, e, NOW);
    const flags = new StaticFlags(undefined, { 'wallet.perDiem': true, 'wallet.perDiemLoads': true });
    const topUp = (db: Database) => topUpPerDiem({ db, flags, transfers: new TransferService(db, 'US'), port: bank, provider: 'crowded', homeOf: async () => home }, { load, net: NET }, NOW);
    /** As a returned payment fails its load: under the load's row, only when nothing was sent. `true` when it did. */
    const fail = (db: Database) => new TransferService(db, 'US').apply(load.id, 'fail', NOW, { guard: async (tx) => { if (await mayHaveToppedUp(tx, load.id)) throw new Error('topped up'); } }).then(() => true, (e: Error) => { if (e.message !== 'topped up') throw e; return false; });
    const facts = async () => [bank.calls.filter((k) => k.includes(load.id)).length, (await bank.account(opened.accountRef)).balance.minor];
    return { party, load, topUp, fail, facts, names: roundNames('t2086', 'first', 'second') };
  }
  const SEND_TURN = 'select state from ops.transfer%for update';

  it('two runs at once send one payment', async () => {
    const w = await world();
    const gate = stop();
    const first = w.topUp(side(one, w.names.first, gate.at));
    await gate.reached;
    const second = w.topUp(side(two, w.names.second));
    await waitForLockWait(owner, { like: SEND_TURN, waiter: w.names.second, holder: w.names.first });
    gate.go();
    expect([(await first).status, await second]).toEqual(['settled', await first]);
    expect(await w.facts()).toEqual([1, 2_400n]);
    for (let i = 0; i < 10; i++) {
      const free = await world();
      expect((await Promise.all([one, two, one, two].map((db) => free.topUp(db)))).map((r) => r.status)).toEqual(Array(4).fill('settled'));
      expect(await free.facts()).toEqual([1, 2_400n]);
    }
  });

  it('a load failed under its row lock before the send turn is never sent', async () => {
    const w = await world();
    const gate = stop();
    const failed = w.fail(side(one, w.names.first, gate.at));
    await gate.reached;
    const sent = w.topUp(side(two, w.names.second)).catch((e: unknown) => e);
    await waitForLockWait(owner, { like: SEND_TURN, waiter: w.names.second, holder: w.names.first });
    gate.go();
    expect([await failed, await sent]).toMatchObject([true, { code: 'IDEMPOTENCY_CONFLICT' }]);
    expect(await w.facts()).toEqual([0, 0n]);
  });

  it('a failure of the load that comes after the send turn reads `mayHaveToppedUp` true, before any transfer exists', async () => {
    const w = await world();
    const gate = stop();
    const sent = w.topUp(side(one, w.names.first, gate.at));
    await gate.reached;
    const failed = w.fail(side(two, w.names.second));
    await waitForLockWait(owner, { like: '%ops.transfer%for update', waiter: w.names.second, holder: w.names.first });
    gate.go();
    expect([await failed, (await sent).status, await w.facts()]).toEqual([false, 'settled', [1, 2_400n]]);
  });

  it('a send turn against an open closure waits for it, sends nothing and opens the case', async () => {
    const w = await world();
    const gate = stop();
    const closed = side(one, w.names.first, gate.at).transaction((tx) => tx.query(`update identity.user_account set status = 'closed' where party_id = $1`, [w.party]));
    await gate.reached;
    const sent = w.topUp(side(two, w.names.second));
    await waitForLockWait(owner, { like: '%identity.user_account%for share', waiter: w.names.second, holder: w.names.first });
    gate.go();
    await closed;
    expect([(await sent).status, await w.facts()]).toEqual(['stuck', [0, 0n]]);
    expect((await owner.query(`select payload->>'why' as why from ops.case where dedupe_key = $1`, [topUpCaseKey(w.load.id)])).rows).toEqual([{ why: 'member_closed' }]);
  });

  /** An unanswered attempt with its open case, and staff's dismissal of it. */
  async function unanswered() {
    const w = await world();
    bank.during = async () => { throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'no answer'); };
    expect((await w.topUp(one)).status).toBe('pending');
    bank.during = async () => undefined;
    const id = uuidv7(NOW);
    await owner.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'per_diem_topup_stuck', $2, 'high', 'open', '{}', $3)`, [id, topUpCaseKey(w.load.id), NOW]);
    const dismiss = (db: Database) => new OpsCases(db, new AuditService(db)).decide(id, 'dismissed', 'Paid by hand', { subject: 'finance-b', partyId: uuidv7(NOW), role: 'finance' }, NOW);
    return { ...w, dismiss };
  }

  it('a resume that meets a dismissal not yet committed waits for it and asks for no payment', async () => {
    const w = await unanswered();
    const gate = stop();
    const dismissed = w.dismiss(side(one, w.names.first, gate.at));
    await gate.reached;
    const resumed = w.topUp(side(two, w.names.second));
    await waitForLockWait(owner, { like: '%ops.case%for share', waiter: w.names.second, holder: w.names.first });
    gate.go();
    expect([(await dismissed).status, (await resumed).status, await w.facts()]).toEqual(['dismissed', 'stuck', [1, 0n]]);
  });

  it('a dismissal during the bank call is taken only once the call has ended, so none is under way after it', async () => {
    const w = await unanswered();
    const gate = stop();
    bank.during = gate.at;
    const resumed = w.topUp(side(one, w.names.first));
    await gate.reached;
    bank.during = async () => undefined;
    const dismissed = w.dismiss(side(two, w.names.second));
    await waitForLockWait(owner, { like: '%update ops.case%', waiter: w.names.second, holder: w.names.first });
    gate.go();
    expect([(await resumed).status, (await dismissed).status, await w.facts()]).toEqual(['settled', 'dismissed', [2, 2_400n]]);
  });
});
