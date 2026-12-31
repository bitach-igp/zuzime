// TST-WAL-016, TST-ADM-005 (T-2381) on real Postgres, connections as `club_app`: finance's approval against a leg that is run again, against a payment
// that comes back and against a second approval. One end is written and no bank call follows it. CI's `postgres` job sets both URLs.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { MemberAccountError, MemberAccountSimulator, type MoveInput, type MoveResult } from '@zuz/ports';
import { OpsCases } from '../admin/cases.ts';
import { ApprovalService } from '../approvals/service.ts';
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
import { PerDiemLoads } from './per-diem-load.ts';
import { TopUpEnds, type TopUpEndOutcome } from './per-diem-topup-end.ts';
import { openTopUpCase, PER_DIEM_RAIL, RAIL_MARKER, SEND_MARKER, topUpCaseKey, topUpKey, topUpPerDiem } from './per-diem-topup.ts';

const [ownerUrl, appUrl] = [process.env['TEST_PG_URL'], process.env['TEST_PG_URL_APP']];
const NOW = new Date('2026-12-28T09:00:00Z');
const AT = new Date(NOW.getTime() + 3_600_000);
const NET = money(2_400n, 'USD');
const finance = () => ({ partyId: uuidv7(), subject: uuidv7(), role: 'finance' });

/** A stop: one side waits `at` it, the other learns that it is `reached` and lets it `go`. */
const stop = () => {
  let [reach, go] = [(): void => undefined, (): void => undefined];
  const reached = new Promise<void>((r) => (reach = r));
  const open = new Promise<void>((r) => (go = r));
  return { at: () => (reach(), open), reached, go: () => go() };
};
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

(ownerUrl && appUrl ? describe : describe.skip)('finance ends a stuck per-diem load on real Postgres (T-2381, connections as club_app)', { timeout: 60_000 }, () => {
  let [owner, one, two] = [] as unknown as [PooledPgDatabase, PooledPgDatabase, PooledPgDatabase];
  class Bank extends MemberAccountSimulator {
    calls: string[] = [];
    silent = false;
    override async move(input: MoveInput, key: string): Promise<MoveResult> {
      this.calls.push(key);
      if (this.silent) {
        this.silent = false;
        throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'no answer');
      }
      return super.move(input, key);
    }
  }
  const bank = new Bank();
  freshSimulatorIds([bank]);
  beforeAll(() => void ([owner, one, two] = [createPgDatabase(ownerUrl!, { max: 2 }), createPgDatabase(appUrl!, { max: 6 }), createPgDatabase(appUrl!, { max: 6 })]));
  afterAll(async () => void (await Promise.all([owner.close(), one.close(), two.close()])));

  /** A `pending` rail load whose attempt got no answer, or was only marked, with its case dismissed and finance's proposal made. */
  async function world(outcome: TopUpEndOutcome = 'paid_by_hand', kind: 'unanswered' | 'marked' = 'unanswered') {
    const [party, enrolment, institution, home] = [uuidv7(), uuidv7(), uuidv7(), `h:t2381${randomBytes(6).toString('hex')}`];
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

    const deps = (db: Database) => ({ db, flags: new StaticFlags(undefined, { 'wallet.perDiem': true, 'wallet.perDiemLoads': true }), transfers: new TransferService(db, 'US'), port: bank, provider: 'crowded', homeOf: async () => home });
    const run = (db: Database) => topUpPerDiem(deps(db), { load, net: NET }, AT).then((r) => r.status, (e: { code?: string }) => e.code);
    /** The provider says the payment came back. */
    const comesBack = (db: Database) => new PerDiemLoads(deps(db), deps(db), { vendorLoadOf: async () => 'ld-returned', readVendor: async () => { throw new Error('not read'); }, recordAsked: async () => undefined, holdUnknown: async () => undefined, unknownLoadOpen: async () => false }).fail(load, 'RETURNED', AT);
    if (kind === 'unanswered') {
      bank.silent = true;
      expect(await run(one)).toBe('pending');
    } else {
      await putMarker(one, { kind: SEND_MARKER, subjectId: load.id, seq: 1, value: '2400:0123456789abcdef' });
    }
    await one.transaction((tx) => openTopUpCase(tx, { loadId: load.id, attempt: 1, amount: NET, why: 'provider_unavailable' }, NOW));
    const id = (await owner.query<{ id: string }>('select id from ops.case where dedupe_key = $1', [topUpCaseKey(load.id)])).rows[0]!.id;
    await new OpsCases(one, new AuditService(one)).decide(id, 'dismissed', 'Read at the bank', finance(), NOW);

    const ends = (db: Database) => new TopUpEnds({ db, approvals: new ApprovalService(db), audit: new AuditService(db), transfers: new TransferService(db, 'US') });
    const body = { outcome, reference: 'BNK 1234', paidOn: '2026-12-28' };
    const proposal = await ends(one).propose(load.id, body, `end-${uuidv7()}`, finance(), AT);
    const approve = (db: Database, by = finance()) => ends(db).approve(load.id, proposal.id, by, AT);
    const facts = async () => {
      const state = async (where: string, v: string) => (await owner.query<{ state: string }>(`select state from ops.transfer where ${where} = $1`, [v])).rows[0]?.state;
      const events = (await owner.query<{ to_state: string }>('select to_state from ops.transfer_event where transfer_id = $1 and to_state in ($2, $3)', [load.id, 'settled', 'failed'])).rows.map((e) => e.to_state);
      const approved = (await owner.query(`select 1 from audit.entry where action = 'topup_end.approve' and subject = $1`, [`transfer:${load.id}`])).rows.length;
      const journals = (await owner.query('select 1 from ledger.journal where transfer_id = $1', [load.id])).rows.length;
      return { load: await state('id', load.id), attempt: await state('idempotency_key', topUpKey(load.id, 1)), ends: events, approved, journals, calls: bank.calls.filter((k) => k.includes(load.id)).length };
    };
    return { load, run, comesBack, approve, facts, names: roundNames('t2381', 'first', 'second') };
  }
  const HAND = { load: 'settled', attempt: 'failed', ends: ['settled'], approved: 1, journals: 0, calls: 1 };

  it('a leg run again while the approval is open waits for it, finds the attempt ended and asks nobody', async () => {
    const w = await world();
    const gate = stop();
    const approved = w.approve(side(one, w.names.first, gate.at));
    await gate.reached;
    const again = w.run(side(two, w.names.second));
    await waitForLockWait(owner, { like: '%pg_advisory_xact_lock%', waiter: w.names.second, holder: w.names.first });
    gate.go();
    expect((await approved).status).toBe('approved');
    // The run had read the attempt before the end: it reads the failed row and no new attempt follows a load that ended.
    expect(['IDEMPOTENCY_CONFLICT', 'stuck']).toContain(await again);
    expect(await w.facts()).toEqual(HAND);
  });

  it('an approval that meets a leg under way waits for it', async () => {
    const w = await world();
    const gate = stop();
    const held = one.transaction(async (tx) => {
      await tagTransaction(tx, w.names.first);
      await tx.query(`select pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [`per-diem-move:${topUpKey(w.load.id, 1)}`]);
      await gate.at();
      // What a call that was under way leaves behind.
      const t = (await tx.query<{ id: string }>('select id from ops.transfer where idempotency_key = $1', [topUpKey(w.load.id, 1)])).rows[0]!;
      await linkRef(tx, { entityType: 'perdiem_payment', entityId: t.id, provider: 'crowded', externalId: `pay-${t.id}` });
    });
    await gate.reached;
    const approved = w.approve(side(two, w.names.second)).catch((e: unknown) => e);
    await waitForLockWait(owner, { like: '%pg_advisory_xact_lock%', waiter: w.names.second, holder: w.names.first });
    gate.go();
    await held;
    expect(await approved).toMatchObject({ extra: { reason: 'bank_answered' } });
    expect(await w.facts()).toEqual({ load: 'pending', attempt: 'submitted', ends: [], approved: 0, journals: 0, calls: 1 });
  });

  it('a payment that comes back while the approval is open waits for it and finds the load ended', async () => {
    const w = await world('payer_repaid');
    const gate = stop();
    const approved = w.approve(side(one, w.names.first, gate.at));
    await gate.reached;
    const back = w.comesBack(side(two, w.names.second));
    await waitForLockWait(owner, { like: '%ops.transfer%for update', waiter: w.names.second, holder: w.names.first });
    gate.go();
    expect([(await approved).loadState, (await back).state]).toEqual(['failed', 'failed']);
    expect(await w.facts()).toEqual({ ...HAND, load: 'failed', ends: ['failed'] });
  });

  it('an approval that meets the store of a return waits for it and reads it: no payment by hand is recorded', async () => {
    const w = await world('paid_by_hand');
    const gate = stop();
    // The first transaction of the return is its `fail`, refused under the load's row; the next stores the marker under the same lock.
    let turn = 0;
    const back = w.comesBack({
      query: (t, p) => one.query(t, p),
      transaction: (fn) => one.transaction(async (tx) => {
        await tagTransaction(tx, w.names.first);
        const r = await fn(tx);
        if (++turn === 1) await gate.at();
        return r;
      }),
    });
    await gate.reached;
    const approved = w.approve(side(two, w.names.second)).catch((e: unknown) => e);
    await waitForLockWait(owner, { like: '%ops.transfer%for update', waiter: w.names.second, holder: w.names.first });
    gate.go();
    await back;
    expect(await approved).toMatchObject({ extra: { reason: 'payment_returned' } });
    expect(await w.facts()).toEqual({ load: 'pending', attempt: 'submitted', ends: [], approved: 0, journals: 0, calls: 1 });
  });

  it('the attempt’s transfer inserted by a run while the approval writes it: nothing of the end is kept', async () => {
    const w = await world('paid_by_hand', 'marked');
    const gate = stop();
    const inserted = one.transaction(async (tx) => {
      await tagTransaction(tx, w.names.first);
      await tx.query(`insert into ops.transfer (id, idempotency_key, kind, amount_minor, currency, state, created_at, updated_at, market) values ($1, $2, 'topup', 2400, 'USD', 'created', $3, $3, 'US')`, [uuidv7(), topUpKey(w.load.id, 1), NOW]);
      await gate.at();
    });
    await gate.reached;
    const approved = w.approve(side(two, w.names.second)).catch((e: unknown) => e);
    await waitForLockWait(owner, { like: '%insert into ops.transfer%', waiter: w.names.second, holder: w.names.first });
    gate.go();
    await inserted;
    expect(await approved).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'changed' } });
    expect(await w.facts()).toEqual({ load: 'pending', attempt: 'created', ends: [], approved: 0, journals: 0, calls: 0 });
  });

  it('a second approval waits for the first and is refused', async () => {
    const w = await world('topup_paid');
    const gate = stop();
    const first = w.approve(side(one, w.names.first, gate.at));
    await gate.reached;
    const second = w.approve(side(two, w.names.second)).catch((e: unknown) => e);
    await waitForLockWait(owner, { like: '%pg_advisory_xact_lock%', waiter: w.names.second, holder: w.names.first });
    gate.go();
    expect([(await first).status, await second]).toMatchObject(['approved', { code: 'IDEMPOTENCY_CONFLICT' }]);
    expect(await w.facts()).toEqual({ ...HAND, attempt: 'settled' });
  });

  it('left to run at once, the approval, the leg, the return and a second approval end the load once and make no call', async () => {
    for (let i = 0; i < 24; i++) {
      const w = await world(i % 2 ? 'payer_repaid' : 'paid_by_hand', i % 3 ? 'unanswered' : 'marked');
      const calls = (await w.facts()).calls;
      const quiet = (e: { code?: string }) => e.code ?? 'error';
      const sides = [() => w.approve(one).then((r) => r.status, quiet), () => w.run(two), () => w.approve(two).then((r) => r.status, quiet), ...(i % 4 < 2 ? [() => w.comesBack(one).then((t) => t.state, quiet)] : [])];
      if (i % 5 > 2) sides.reverse();
      const got = await Promise.all(sides.map((s) => s()));
      const f = await w.facts();
      expect(f.calls, `${i}: ${got.join()}`).toBe(calls);
      expect(f.journals).toBe(0);
      expect(f.ends.length, `${i}: ${got.join()}`).toBeLessThanOrEqual(1);
      expect(f.approved).toBeLessThanOrEqual(1);
      if (f.approved) expect([f.load, f.attempt], `${i}: ${got.join()}`).toEqual([i % 2 ? 'failed' : 'settled', 'failed']);
      // A return that came first leaves the load to its own rules, and finance to another proposal.
      else expect(i % 4 < 2, `${i}: ${got.join()}`).toBe(true);
      await w.run(one);
      expect((await w.facts()).calls).toBe(calls);
    }
  });
});
