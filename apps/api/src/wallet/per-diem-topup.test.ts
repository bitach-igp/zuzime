// TST-WAL-016 (T-2086): one collected load becomes one book payment to the per-diem. PGlite and the MemberAccountSimulator behind a call counter. What the
// member got is read at the bank as bigint. PGlite runs one transaction at a time: the locks are proven in per-diem-topup.pg.test.ts.
import { randomBytes } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7, type Money } from '@zuz/domain';
import { MemberAccountError, MemberAccountSimulator, type MemberAccountPort, type MemberAccountStatus, type MoveInput, type MoveResult } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { openReturnedCase, returnedCaseKey } from './load-cases.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { finishTopUp, isPerDiemRail, MAX_ATTEMPTS, mayHaveToppedUp, openTopUpCase, PER_DIEM_RAIL, perDiemRailSql, RAIL_MARKER, RETRY_AFTER_MS, RETURNED_MARKER, SEND_MARKER, stopTopUp, topUpCaseKey, topUpKey, topUpPerDiem } from './per-diem-topup.ts';

const NOW = new Date('2026-12-28T09:00:00Z');
const HOUR = 3_600_000;
const later = (ms: number) => new Date(NOW.getTime() + ms);
const usd = (minor: bigint) => money(minor, 'USD');
const NET = usd(2_400n);
const PROVIDER = 'simulator';

class Bank extends MemberAccountSimulator {
  moves: string[] = [];
  /** The next move gets no answer, `before` or `after` the bank paid it. */
  outage: 'before' | 'after' | undefined;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.moves.push(key);
    const o = this.outage;
    this.outage = undefined;
    const r = o === 'before' ? undefined : await super.move(input, key);
    if (o) throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'no answer');
    return r!;
  }
}

let db: TestDatabase;
const bank = new Bank();
const homes = new Map<string, string>();
beforeAll(async () => void (db = await createTestDatabase()), 60_000);
afterAll(() => db.close());

interface World { load: { id: string }; party: string; institution: string; home: string; account: string }
const step = async (id: string, ...events: ('submit' | 'hold' | 'release_hold' | 'fail')[]) => {
  for (const e of events) await new TransferService(db).apply(id, e, NOW);
};
/** A member with a funded home and a load of USD 25.00 on the rail, `pending`: collected, its hold over. */
async function world(o: { funds?: bigint; rail?: boolean; linked?: boolean; events?: Parameters<typeof step>[1][] } = {}): Promise<World> {
  const [party, enrolment, institution, home] = [uuidv7(), uuidv7(), uuidv7(), `h:t${randomBytes(6).toString('hex')}`];
  homes.set(institution, home);
  await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'active', $4)`, [party, randomBytes(32), randomBytes(16), NOW]);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institution]);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, institution, party]);
  const opened = await bank.openAccount({ subjectId: enrolment, homeRef: home, owner: { firstName: 'Noa', lastName: 'Example', email: 'noa@example.test', mobile: '+14155550100' } }, `open-${enrolment}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  if (o.linked !== false) await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
  if (o.funds !== 0n) bank.fundHome(home, usd(o.funds ?? 10_000n));
  const load = await new TransferService(db).create({ idempotencyKey: `load-${uuidv7()}`, kind: 'load', fromPartyId: party, toPartyId: party, amount: usd(2_500n) }, NOW);
  if (o.rail !== false) await putMarker(db, { kind: RAIL_MARKER, subjectId: load.id, value: PER_DIEM_RAIL });
  await putMarker(db, { kind: 'load_hosted_enrolment', subjectId: load.id, value: enrolment });
  await step(load.id, ...(o.events ?? (['submit', 'hold', 'release_hold'] as const)));
  return { load, party, institution, home, account: opened.accountRef };
}

interface Opts { on?: boolean; net?: Money; at?: Date; db?: Database; port?: MemberAccountPort | undefined }
const run = (w: World, o: Opts = {}) => {
  const on = o.on ?? true;
  const flags = new StaticFlags(undefined, { 'wallet.perDiem': on, 'wallet.perDiemLoads': on });
  const d = o.db ?? db;
  return topUpPerDiem({ db: d, flags, transfers: new TransferService(d), port: 'port' in o ? o.port : bank, provider: PROVIDER, homeOf: async (id) => homes.get(id) }, { load: w.load, net: o.net ?? NET }, o.at ?? NOW);
};
const calls = (w: World) => bank.moves.filter((k) => k.startsWith(`topup:${w.load.id}:`)).map((k) => Number(k.split(':')[2]));
const credited = async (w: World) => (await bank.account(w.account)).balance.minor;
const caseOf = async (w: World) => (await db.query<{ kind: string; status: string; severity: string; payload: Record<string, unknown> }>('select kind, status, severity, payload from ops.case where dedupe_key = $1', [topUpCaseKey(w.load.id)])).rows[0];
const why = async (w: World) => (await caseOf(w))?.payload['why'];
const decide = (w: World, status: string) => db.query('update ops.case set status = $2 where dedupe_key = $1', [topUpCaseKey(w.load.id), status]);
const topUps = async (w: World) => (await db.query<{ n: number }>(`select count(*)::int as n from ops.transfer where idempotency_key like $1`, [`topup:${w.load.id}:%`])).rows[0]!.n;
/** Stops the process at the k-th statement or commit from now. */
class Crash extends Error {}
const crashing = (k: number): Database => {
  let n = 0;
  const tick = () => {
    if (++n === k) throw new Crash('stopped');
  };
  const wrap = (c: SqlClient): SqlClient => ({ query: (t, p) => (tick(), c.query(t, p)) });
  return { ...wrap(db), query: async (t, p) => (tick(), db.query(t, p)), transaction: async (fn) => { const r = await db.transaction((tx) => fn(wrap(tx))); tick(); return r; } };
};

describe('topUpPerDiem (T-2086, TST-WAL-016)', () => {
  it('U1: a pending rail load is topped up once with what arrived for it, with no journal, and replays call nobody', async () => {
    const w = await world();
    const first = await run(w);
    expect(first.status).toBe('settled');
    await expect(run(w, { on: false, port: undefined })).resolves.toEqual(first);
    expect([calls(w), await credited(w), bank.homeBalance(w.home).minor]).toEqual([[1], 2_400n, 7_600n]);
    const t = (await new TransferService(db).byKey(topUpKey(w.load.id, 1)))!;
    expect(t).toMatchObject({ id: first.transferId, kind: 'topup', state: 'settled', toPartyId: w.party, amount: NET, note: expect.stringMatching(/^pdt1:[0-9a-f-]{36}:[0-9a-f-]{36}:h=[0-9a-f]{16}$/) });
    expect((await db.query('select 1 from ledger.journal')).rows).toEqual([]);
    expect(await caseOf(w)).toBeUndefined();
    const rail = async (id: string) => [await isPerDiemRail(db, id), (await db.query<{ on: boolean }>(`select ${perDiemRailSql('t.id')} as on from ops.transfer t where t.id = $1`, [id])).rows[0]!.on];
    expect([await rail(w.load.id), await rail(t.id)]).toEqual([[true, true], [false, false]]);
  });

  it('U2: a payment pending at the bank is read, one with no answer is asked again under its key, and either is paid once', async () => {
    const slow = await world();
    bank.pendingPayment(topUpKey(slow.load.id, 1));
    expect([(await run(slow)).status, await mayHaveToppedUp(db, slow.load.id), (await run(slow, { on: false })).status]).toEqual(['pending', true, 'settled']);
    expect([calls(slow), await credited(slow)]).toEqual([[1], 2_400n]);
    for (const outage of ['before', 'after'] as const) {
      const w = await world();
      bank.outage = outage;
      expect((await run(w)).status).toBe('pending');
      bank.outage = 'before';
      expect([(await run(w, { at: later(24 * HOUR) })).status, await caseOf(w)]).toMatchObject(['pending', { kind: 'per_diem_topup_stuck', status: 'open', severity: 'high' }]);
      expect((await caseOf(w))!.payload).toEqual({ loadId: w.load.id, transferId: expect.any(String), attempt: 1, amount: { minor: '2400', currency: 'USD' }, why: 'provider_unavailable' });
      expect([(await run(w, { on: false })).status, calls(w), await credited(w)]).toEqual(['settled', [1, 1, 1], 2_400n]);
    }
  });

  it('U3: a refused send turn makes no transfer, no marker and no call', async () => {
    const [conflict, invalid] = [{ code: 'IDEMPOTENCY_CONFLICT' }, { code: 'VALIDATION_FAILED' }];
    const close = (w: World) => db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [w.party]);
    const refusals: [string, World, Opts, object | string, string?][] = [
      ['submitted', await world({ events: ['submit'] }), {}, conflict], ['on hold', await world({ events: ['submit', 'hold'] }), {}, conflict], ['failed', await world({ events: ['submit', 'fail'] }), {}, conflict],
      ['no rail', await world({ rail: false }), {}, conflict], ['nothing arrived', await world(), { net: usd(0n) }, invalid], ['more than the load', await world(), { net: usd(2_501n) }, invalid],
      ['another currency', await world(), { net: money(100n, 'ILS') }, invalid], ['flags off', await world(), { on: false }, 'waiting'], ['no binding', await world(), { port: undefined }, 'waiting'],
      ['closed', await world().then(async (w) => (await close(w), w)), {}, 'stuck', 'member_closed'], ['no account', await world({ linked: false }), {}, 'stuck', 'missing_ref'],
      ['no home', await world().then((w) => (homes.delete(w.institution), w)), {}, 'stuck', 'missing_ref'],
    ];
    for (const [name, w, o, want, reason] of refusals) {
      if (typeof want === 'string') expect(await run(w, o), name).toEqual({ status: want });
      else await expect(run(w, o), name).rejects.toMatchObject(want);
      expect([calls(w), await topUps(w), await mayHaveToppedUp(db, w.load.id), await why(w)], name).toEqual([[], 0, false, reason]);
    }
    // A key that names something else is never taken for an attempt, before the marker or after it.
    for (const marked of [false, true]) {
      const w = await world();
      await new TransferService(db).create({ idempotencyKey: topUpKey(w.load.id, 1), kind: 'fee', amount: NET }, NOW);
      if (marked) await putMarker(db, { kind: SEND_MARKER, subjectId: w.load.id, seq: 1, value: '2400:0123456789abcdef' });
      expect([(await run(w)).status, await why(w), calls(w), await mayHaveToppedUp(db, w.load.id)]).toEqual(['stuck', 'key_conflict', [], marked]);
    }
  });

  it('U3: another net than an earlier attempt sends nothing and opens the case; what the bank already has is read to its end', async () => {
    const w = await world({ funds: 100n });
    await run(w);
    bank.fundHome(w.home, usd(10_000n));
    expect([(await run(w, { net: usd(2_300n), at: later(7 * HOUR) })).status, await why(w), calls(w)]).toEqual(['stuck', 'amount_changed', [1]]);
    const paid = await world();
    bank.pendingPayment(topUpKey(paid.load.id, 1));
    await run(paid);
    expect([(await run(paid, { net: usd(2_300n) })).status, await why(paid), calls(paid), await credited(paid)]).toEqual(['settled', 'amount_changed', [1], 2_400n]);
    const unasked = await world();
    bank.outage = 'before';
    await run(unasked);
    expect([(await run(unasked, { net: usd(2_300n) })).status, calls(unasked), await credited(unasked)]).toEqual(['stuck', [1], 0n]);
  });

  it('U4: INSUFFICIENT_FUNDS is tried again by itself after 6 hours, pays once when funded, and opens one case after the twelfth', async () => {
    const w = await world({ funds: 2_399n });
    expect([(await run(w)).status, (await run(w, { at: later(RETRY_AFTER_MS - 1) })).status, calls(w), await caseOf(w)]).toEqual(['waiting', 'waiting', [1], undefined]);
    bank.fundHome(w.home, usd(1n));
    expect([(await run(w, { at: later(RETRY_AFTER_MS) })).status, calls(w), await credited(w)]).toEqual(['settled', [1, 2], 2_400n]);

    const poor = await world({ funds: 0n });
    for (let i = 0; i < MAX_ATTEMPTS; i++) expect([(await run(poor, { at: later(i * RETRY_AFTER_MS) })).status, (await caseOf(poor))?.payload['attempt']], String(i)).toEqual(i < 11 ? ['waiting', undefined] : ['stuck', 12]);
    expect([(await run(poor, { at: later(1_000 * HOUR) })).status, calls(poor).length, await why(poor)]).toEqual(['stuck', 12, 'INSUFFICIENT_FUNDS']);
  });

  it('U5: a refusal the account confirms, or none can explain, opens a case at once, and only `resolved` starts the next attempt', async () => {
    const w = await world();
    bank.setStatus(w.account, 'frozen');
    expect([(await run(w)).status, await caseOf(w)]).toMatchObject(['stuck', { status: 'open', payload: { attempt: 1, why: 'ACCOUNT_FROZEN' } }]);
    bank.setStatus(w.account, 'open');
    for (const status of ['open', 'investigating', 'dismissed']) {
      await decide(w, status);
      expect([(await run(w, { at: later(48 * HOUR) })).status, calls(w), (await caseOf(w))!.status]).toEqual(['stuck', [1], status]);
    }
    // Resolved, and refused again for the same reason: the earlier decision does not start a third.
    await decide(w, 'resolved');
    bank.setStatus(w.account, 'frozen');
    expect([(await run(w)).status, await caseOf(w), calls(w)]).toMatchObject(['stuck', { status: 'open', payload: { attempt: 2, why: 'ACCOUNT_FROZEN' } }, [1, 2]]);
    expect([(await run(w)).status, calls(w)]).toEqual(['stuck', [1, 2]]);
    bank.setStatus(w.account, 'open');
    await decide(w, 'resolved');
    expect([(await run(w)).status, calls(w), await credited(w)]).toEqual(['settled', [1, 2, 3], 2_400n]);

    const shut = await world();
    bank.setStatus(shut.account, 'closed');
    expect([(await run(shut)).status, await why(shut), calls(shut)]).toEqual(['stuck', 'ACCOUNT_CLOSED', [1]]);
    const odd = await world();
    bank.setStatus(odd.account, 'closed');
    const moveOf = bank.move.bind(bank);
    bank.move = async (i, k) => { const r = await moveOf(i, k); bank.setStatus(odd.account, 'open'); return r; };
    try { await run(odd); } finally { Reflect.deleteProperty(bank, 'move'); }
    expect([await why(odd), calls(odd)]).toEqual(['REJECTED_UNVERIFIED', [1]]);
    // A case resolved for another reason is not a decision on this refusal; one still open or dismissed stops even a retry by itself.
    await db.query(`update ops.case set status = 'resolved', payload = payload || '{"why":"pending_at_bank"}' where dedupe_key = $1`, [topUpCaseKey(odd.load.id)]);
    expect([(await run(odd)).status, await caseOf(odd), calls(odd)]).toMatchObject(['stuck', { status: 'open', payload: { why: 'REJECTED_UNVERIFIED' } }, [1]]);
    const short = await world({ funds: 0n });
    await run(short, { net: usd(2_300n) });
    await run(short);
    bank.fundHome(short.home, usd(9_000n));
    for (const status of ['open', 'dismissed']) {
      await decide(short, status);
      expect([(await run(short, { net: usd(2_300n), at: later(7 * HOUR) })).status, calls(short)]).toEqual(['stuck', [1]]);
    }
  });

  it('U6: stopped at any step, a rerun with both flags off ends in one payment once `topup_send` is stored, and in none before', async () => {
    const seen = { unsent: 0, sent: 0 };
    for (let k = 1, stopped = true; stopped; k++) {
      const w = await world();
      stopped = await run(w, { db: crashing(k) }).then(() => false, (e: unknown) => { if (!(e instanceof Crash)) throw e; return true; });
      const begun = await mayHaveToppedUp(db, w.load.id);
      seen[begun ? 'sent' : 'unsent'] += 1;
      expect([(await run(w, { on: false })).status, await credited(w)], `step ${k}`).toEqual(begun ? ['settled', 2_400n] : ['waiting', 0n]);
    }
    expect(seen.unsent).toBeGreaterThan(5);
    expect(seen.sent).toBeGreaterThan(15);
  }, 60_000);

  it('U9: once the case is `dismissed` no payment is asked for, by a new attempt or by a resume; one the bank already has is read to its end (T-2088)', async () => {
    const dismiss = (w: World) => db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'per_diem_topup_stuck', $2, 'high', 'dismissed', '{}', $3) on conflict (dedupe_key) do update set status = 'dismissed'`, [uuidv7(), topUpCaseKey(w.load.id), NOW]);
    // No answer, paid at the bank or not: before the decision the same key is asked again, after it nobody is.
    for (const [outage, got] of [['before', 0n], ['after', 2_400n]] as const) {
      const w = await world();
      bank.outage = outage;
      await run(w);
      bank.outage = 'before';
      await run(w, { at: later(24 * HOUR) });
      expect([calls(w), (await caseOf(w))!.status]).toEqual([[1, 1], 'open']);
      await decide(w, 'dismissed');
      for (const at of [NOW, later(48 * HOUR)]) expect([(await run(w, { at })).status, calls(w), await credited(w)], outage).toEqual(['stuck', [1, 1], got]);
      expect([await caseOf(w), await mayHaveToppedUp(db, w.load.id)]).toMatchObject([{ status: 'dismissed', payload: { why: 'provider_unavailable' } }, true]);
    }
    const slow = await world();
    bank.pendingPayment(topUpKey(slow.load.id, 1));
    await run(slow);
    await dismiss(slow);
    expect([(await run(slow)).status, calls(slow), await credited(slow)]).toEqual(['settled', [1], 2_400n]);

    // Stopped at any step and then dismissed: the rerun asks for no payment.
    const ends = new Set<string>();
    for (let k = 1, stopped = true; stopped; k++) {
      const w = await world();
      stopped = await run(w, { db: crashing(k) }).then(() => false, (e: unknown) => { if (!(e instanceof Crash)) throw e; return true; });
      await dismiss(w);
      const before = [calls(w), await credited(w)];
      const { status } = await run(w);
      expect([calls(w), await credited(w)], `step ${k}`).toEqual(before);
      ends.add(`${status}, ${before[0]!.toString() ? 'asked' : 'not asked'}`);
    }
    expect([...ends].sort()).toEqual(['settled, asked', 'stuck, asked', 'stuck, not asked']);
  }, 60_000);

  it('U10: a case that others open and decide while the top-up looks for it keeps their decision (T-2087)', async () => {
    for (const status of ['dismissed', 'resolved']) {
      const w = await world({ linked: false });
      // The look finds no case; one is there, decided, before the insert.
      const between: Database = {
        query: (t, p) => db.query(t, p),
        transaction: (fn) => db.transaction((tx) => fn({
          query: async <R,>(t: string, p?: readonly unknown[]) => {
            const r = await tx.query<R>(t, p);
            if (t.includes('from ops.case') && t.endsWith('for update')) await tx.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at, resolution) values ($1, 'per_diem_topup_stuck', $2, 'high', $3, '{"why":"theirs"}', $4, 'Read at the bank')`, [uuidv7(), topUpCaseKey(w.load.id), status, NOW]);
            return r;
          },
        })),
      };
      expect(await run(w, { db: between })).toEqual({ status: 'stuck' });
      expect(await caseOf(w)).toMatchObject({ status, payload: { why: 'theirs' } });
    }
  });

  it('U11: `finishTopUp` drives the attempt that is there for its own amount, and never starts one (T-2087)', async () => {
    const finish = (w: World) => finishTopUp({ db, flags: new StaticFlags(), transfers: new TransferService(db), port: bank, provider: PROVIDER, homeOf: async (id) => homes.get(id) }, w.load, later(48 * HOUR));
    const w = await world();
    expect([await finish(w), calls(w)]).toEqual([undefined, []]);
    bank.outage = 'before';
    await run(w);
    expect([(await finish(w))!.status, calls(w), await credited(w)]).toEqual(['settled', [1, 1], 2_400n]);
    // Refused: no next attempt, however long ago, and no case.
    const poor = await world({ funds: 0n });
    bank.outage = 'before';
    await run(poor);
    expect([await finish(poor), await finish(poor), calls(poor), await mayHaveToppedUp(db, poor.load.id), await caseOf(poor)]).toEqual([undefined, undefined, [1, 1], false, undefined]);
  });

  it('U12: `stopTopUp` ends an attempt no payment was asked for, leaves every other one, and no attempt or call follows it (T-2270)', async () => {
    const stop = (w: World) => stopTopUp({ db, flags: new StaticFlags(), transfers: new TransferService(db), port: bank, provider: PROVIDER, homeOf: async (id) => homes.get(id) }, w.load, 'RETURNED', NOW);
    const attempt = async (w: World) => { const t = await new TransferService(db).byKey(topUpKey(w.load.id, 1)); return [t?.kind, t?.state, t?.failureCode]; };
    const mark = (w: World) => putMarker(db, { kind: SEND_MARKER, subjectId: w.load.id, seq: 1, value: '2400:0123456789abcdef' });
    // Marked only: ended, also when asked twice at once.
    const marked = await world();
    await mark(marked);
    expect([await Promise.all([stop(marked), stop(marked)]), await attempt(marked), await mayHaveToppedUp(db, marked.load.id)]).toEqual([[true, true], ['topup', 'failed', 'PAYMENT_RETURNED'], false]);
    // The next send turn starts nothing and opens no case.
    expect([await run(marked, { at: later(48 * HOUR) }), calls(marked), await caseOf(marked)]).toEqual([{ status: 'stuck' }, [], undefined]);
    // Asked and unanswered: it stays, and nobody is asked again.
    const asked = await world();
    bank.outage = 'before';
    await run(asked);
    expect([await stop(asked), await attempt(asked), (await run(asked)).status, calls(asked), await mayHaveToppedUp(db, asked.load.id)]).toEqual([false, ['topup', 'submitted', undefined], 'stuck', [1], true]);
    // A transfer under the attempt's key that is not its own is not ended.
    const other = await world();
    await new TransferService(db).create({ idempotencyKey: topUpKey(other.load.id, 1), kind: 'fee', amount: NET }, NOW);
    await mark(other);
    expect([await stop(other), await attempt(other)]).toEqual([false, ['fee', 'created', undefined]]);
    // No attempt, and a load that is not `pending`: nothing is stored for the second.
    const none = await world();
    const ended = await world({ events: ['submit', 'fail'] });
    expect([await stop(none), await stop(ended)]).toEqual([true, true]);
    const stored = async (w: World) => (await db.query<{ value: string }>('select value from ops.workflow_marker where kind = $1 and subject_id = $2', [RETURNED_MARKER, w.load.id])).rows.map((r) => r.value);
    expect([await stored(none), await stored(ended)]).toEqual([['RETURNED'], []]);
  });

  it('U7: a home or a binding that is not the one of the send turn pays nothing and opens the case', async () => {
    for (const [reason, change] of [['home_changed', (w: World) => homes.set(w.institution, 'h:another')], ['missing_ref', (w: World) => homes.delete(w.institution)], ['missing_binding', () => undefined]] as const) {
      const w = await world();
      bank.outage = 'before';
      await run(w);
      change(w);
      const o = reason === 'missing_binding' ? { port: undefined } : {};
      expect([(await run(w, o)).status, await why(w), calls(w), await credited(w)], reason).toEqual(['stuck', reason, [1], 0n]);
      expect(await mayHaveToppedUp(db, w.load.id)).toBe(true);
    }
  });

  it('U13: once the payment came back, an unanswered attempt ends `stuck` before its home or the binding is judged: one case in all, and no call (T-2381)', async () => {
    type Change = [string, (w: World) => unknown, Opts];
    const changes: Change[] = [['home changed', (w) => homes.set(w.institution, 'h:another'), {}], ['home gone', (w) => homes.delete(w.institution), {}], ['binding gone', () => undefined, { port: undefined }]];
    for (const [name, change, o] of changes) {
      for (const earlier of [false, true]) {
        const w = await world();
        bank.outage = 'before';
        await run(w);
        // A stuck case that was opened and resolved before the payment came back is not opened again.
        if (earlier) {
          await db.transaction((tx) => openTopUpCase(tx, { loadId: w.load.id, attempt: 1, amount: NET, why: 'provider_unavailable' }, NOW));
          await decide(w, 'resolved');
        }
        const deps = { db, flags: new StaticFlags(), transfers: new TransferService(db), port: 'port' in o ? o.port : bank, provider: PROVIDER, homeOf: async (id: string) => homes.get(id) };
        expect(await stopTopUp(deps, w.load, 'RETURNED', NOW)).toBe(false);
        const load = (await new TransferService(db).get(w.load.id))!;
        await openReturnedCase(db, load, 'ld-returned', 'RETURNED', 'after_topup', NOW);
        change(w);
        for (let i = 0; i < 3; i++) {
          const at = later((i + 1) * 48 * HOUR);
          const swept = [await finishTopUp(deps, w.load, at), await run(w, { ...o, at }), await run(w, { ...o, at, net: usd(2_300n) })];
          expect(swept.map((x) => x?.status), name).toEqual(['stuck', 'stuck', 'stuck']);
          await db.query(`update ops.case set status = 'resolved' where dedupe_key = any($1::text[])`, [[returnedCaseKey(w.load.id), topUpCaseKey(w.load.id)]]);
        }
        const cases = (await db.query<{ kind: string; status: string }>(`select kind, status from ops.case where dedupe_key = any($1::text[]) order by kind`, [[returnedCaseKey(w.load.id), topUpCaseKey(w.load.id)]])).rows;
        expect(cases, name).toEqual([{ kind: 'load_returned_after_release', status: 'resolved' }, ...(earlier ? [{ kind: 'per_diem_topup_stuck', status: 'resolved' }] : [])]);
        expect([calls(w), await credited(w), await mayHaveToppedUp(db, w.load.id)], name).toEqual([[1], 0n, true]);
      }
    }
    // The bank has the payment: it is still read to its end.
    const answered = await world();
    bank.pendingPayment(topUpKey(answered.load.id, 1));
    await run(answered);
    await putMarker(db, { kind: RETURNED_MARKER, subjectId: answered.load.id, value: 'RETURNED' });
    expect([(await run(answered)).status, await credited(answered)]).toEqual(['settled', 2_400n]);
  });

  it('U8: over random orders of run, crash, outage, rejection and refill the per-diem is credited zero times or once', async () => {
    const act = fc.oneof(
      { weight: 4, arbitrary: fc.record({ do: fc.constant('run' as const), on: fc.boolean(), hours: fc.constantFrom(0, 7, 30), crash: fc.option(fc.integer({ min: 1, max: 45 }), { nil: undefined }), outage: fc.constantFrom(undefined, undefined, 'before' as const, 'after' as const), slow: fc.boolean() }) },
      { weight: 1, arbitrary: fc.record({ do: fc.constant('status' as const), to: fc.constantFrom<MemberAccountStatus>('open', 'open', 'frozen', 'closed') }) },
      { weight: 1, arbitrary: fc.record({ do: fc.constant('decide' as const), to: fc.constantFrom('resolved', 'resolved', 'investigating') }) },
      { weight: 1, arbitrary: fc.record({ do: fc.constant('refill' as const) }) },
    );
    await fc.assert(fc.asyncProperty(fc.array(act, { minLength: 3, maxLength: 14 }), async (acts) => {
      const w = await world({ funds: 0n });
      let clock = 0;
      const once = async () => {
        const got = await credited(w);
        expect([0n, 2_400n]).toContain(got);
        if (got > 0n) expect(await mayHaveToppedUp(db, w.load.id)).toBe(true);
      };
      for (const a of acts) {
        if (a.do === 'status') bank.setStatus(w.account, a.to);
        else if (a.do === 'decide') await decide(w, a.to);
        else if (a.do === 'refill') bank.fundHome(w.home, usd(2_400n));
        else {
          clock += a.hours * HOUR;
          bank.outage = a.outage;
          if (a.slow) for (let n = 1; n <= 14; n++) bank.pendingPayment(topUpKey(w.load.id, n));
          await run(w, { on: a.on, at: later(clock), ...(a.crash ? { db: crashing(a.crash) } : {}) }).catch((e: unknown) => { if (!(e instanceof Crash)) throw e; });
          bank.outage = undefined;
        }
        await once();
      }
      // Whatever happened, a funded home, an open account and a resolved case end in exactly one payment.
      bank.setStatus(w.account, 'open');
      bank.fundHome(w.home, usd(2_400n));
      for (let i = 0; i < 4; i++) {
        await decide(w, 'resolved');
        await run(w, { at: later((clock += 7 * HOUR)) });
      }
      expect([(await run(w, { at: later(clock) })).status, await credited(w)]).toEqual(['settled', 2_400n]);
    }), { numRuns: 60 });
  }, 120_000);
});
