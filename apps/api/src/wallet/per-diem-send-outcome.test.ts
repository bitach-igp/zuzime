// TST-PAY-001 and TST-PAY-012 (T-1733, REQ-PAY-001, REQ-PAY-012): where a per-diem send stands, and the ways it ends. The legs are written by the
// real move workflow over `MemberAccountSimulator` and PGlite; a port spy counts the bank calls. PGlite is one connection: the two-connection
// interleavings are in per-diem-send-outcome.pg.test.ts.
import { randomUUID } from 'node:crypto';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { BillingSimulator, MemberAccountError, MemberAccountSimulator, type MoveInput, type MoveResult } from '@zuz/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StaticFlags } from '../billing/capabilities.ts';
import { EntitlementService } from '../billing/entitlements.ts';
import { MembershipService } from '../billing/memberships.ts';
import { PlanService } from '../billing/plans.ts';
import { DatabaseUnavailableError } from '../db.ts';
import { openCase } from '../ops/cases.ts';
import { linkRef } from '../ops/external-ref.ts';
import { getMarker } from '../ops/workflow-marker.ts';
import { P2P_ENTITLEMENT, P2pLimitService } from '../p2p/limits.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { unresolvedPerDiemMoney } from './closure.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { RESUME_BLOCKED_CASE, resumeBlockedKey } from './per-diem-move-resume.ts';
import { legKey, NOT_SENT, refuseUnsentMove, runPerDiemMove, STUCK_CASE, stuckCaseKey, type PerDiemMoveDeps } from './per-diem-move.ts';
import { endHeldSend, failureCodeOf, finishSend, readSend, SEND_NOTICE_MARKER, type SendOutcomeDeps } from './per-diem-send-outcome.ts';
import { insertSend, mintSendIds, moveSend, sendById, type PerDiemSend, type SendState } from './per-diem-send-store.ts';

const NOW = new Date('2026-12-22T09:00:00Z');
const LATER = new Date('2026-12-22T11:00:00Z');
const PROVIDER = 'crowded';
const AMOUNT = money(2_500n, 'USD');
const CODES = ['INSUFFICIENT_FUNDS', 'SENDER_ACCOUNT_UNAVAILABLE', 'RECIPIENT_UNAVAILABLE', 'NOT_SENT'];

class SpySim extends MemberAccountSimulator {
  moves: string[] = [];
  before: ((key: string) => void) | undefined;
  override: ((key: string) => MoveResult | Error | undefined) | undefined;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.moves.push(key);
    this.before?.(key);
    const o = this.override?.(key);
    if (o instanceof Error) throw o;
    if (o) return o;
    return super.move(input, key);
  }
}
const sim = new SpySim();

let db: TestDatabase;
let limits: P2pLimitService;
let memberships: MembershipService;
let deps: SendOutcomeDeps;
beforeAll(async () => {
  db = await createTestDatabase();
  const plans = new PlanService(db);
  memberships = new MembershipService(db, plans, new BillingSimulator());
  limits = new P2pLimitService(db, memberships, new EntitlementService(db, plans), plans);
  await plans.ensurePlan('club', 'Zuz');
  await plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: { [P2P_ENTITLEMENT]: { limit: '250000', unit: 'minor', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  deps = { db, limits };
}, 60_000);
afterAll(() => db.close());

interface World {
  send: PerDiemSend;
  move: PerDiemMoveDeps;
  senderAccount: string;
  recipientAccount: string;
}

let n = 0;
/** Two students of one institution and a send between them, its plan usage consumed as T-1731's admission does. */
async function world(o: { state?: 'held' | 'started'; funds?: bigint } = {}): Promise<World> {
  sim.moves = [];
  sim.before = undefined;
  sim.override = undefined;
  const k = ++n;
  const home = `h:chap${k}`;
  const inst = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
  const mk = async (i: number) => {
    const id = uuidv7(NOW);
    const party = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, inst, party]);
    const opened = await sim.openAccount({ subjectId: id, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415556${String(1000 + k * 10 + i)}` } }, `open-${id}`);
    if (!('accountRef' in opened)) throw new Error('no account');
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: PROVIDER, externalId: opened.accountRef });
    return { id, party, account: opened.accountRef };
  };
  const s = await mk(1);
  const r = await mk(2);
  sim.credit(s.account, money(o.funds ?? 10_000n, 'USD'));
  const m = await memberships.create({ idempotencyKey: `m-${s.party}`, memberPartyId: s.party, funderPartyId: s.party, funderEmail: 'd@example.com', planCode: 'club' }, NOW);
  await memberships.setStatus(m.id, 'active', NOW);
  const plan = await limits.planFor(s.party);
  const ids = mintSendIds(NOW);
  const state = o.state ?? 'started';
  const send = await db.transaction(async (tx) => {
    await limits.admitPerDiem(tx, s.party, AMOUNT, plan, `${ids.workflowId}:usage`, NOW);
    return insertSend(tx, ids, { fromPartyId: s.party, idempotencyKey: `key-${randomUUID()}`, senderEnrolmentId: s.id, recipientEnrolmentId: r.id, toPartyId: r.party, amount: AMOUNT, market: 'IL', state, ...(state === 'held' ? { holdReleasesAt: LATER } : {}), now: NOW });
  });
  const move: PerDiemMoveDeps = { db, flags: new StaticFlags(undefined, { 'p2p.enabled': true, 'wallet.perDiem': true }), transfers: new TransferService(db), port: sim, provider: PROVIDER, homeOf: async () => home };
  return { send, move, senderAccount: s.account, recipientAccount: r.account };
}

const run = (w: World) =>
  runPerDiemMove(w.move, { workflowId: w.send.workflowId, senderEnrolmentId: w.send.senderEnrolmentId, recipientEnrolmentId: w.send.recipientEnrolmentId, amount: w.send.amount }, NOW).then(
    (o) => o.status,
    (e: unknown) => {
      if (e instanceof DomainError) return e.code;
      throw e;
    },
  );
const refuse = (w: World) => refuseUnsentMove(w.move, w.send, NOW);
const read = (w: World) => readSend(db, w.send);
const finish = (w: World, opts?: { answered?: boolean }) => finishSend(deps, w.send.id, LATER, opts);
const rowOf = async (w: World) => (await sendById(db, w.send.id))!;
const legId = async (w: World, leg: 'out' | 'in' | 'undo') => (await w.move.transfers.byKey(legKey(w.send.workflowId, leg)))!.id;
const givenBack = async (w: World) => (await db.query(`select 1 from billing.entitlement_consumption where idempotency_key = $1`, [`${w.send.workflowId}:usage:return`])).rows.length;
const marker = (w: World) => getMarker(db, SEND_NOTICE_MARKER, w.send.id);
const openCaseFor = (w: World, kind: string, dedupeKey: string) => openCase(db, { kind, dedupeKey, severity: 'high', payload: { workflowId: w.send.workflowId }, now: NOW });
const resolveCases = (w: World) => db.query(`update ops.case set status = 'resolved' where dedupe_key like '%' || $1`, [w.send.workflowId]);

/** `in` and `undo` both rejected: the compensation is held and a stuck case is open. */
const stuckWorld = async () => {
  const w = await world();
  sim.before = (key) => {
    if (key.endsWith(':in')) {
      sim.setStatus(w.recipientAccount, 'frozen');
      sim.setStatus(w.senderAccount, 'closed');
    }
  };
  expect(await run(w)).toBe('stuck');
  return w;
};
/** `in` rejected, `undo` settled: the sender has the money back. */
const returnedWorld = async () => {
  const w = await world();
  sim.before = (key) => {
    if (key.endsWith(':in')) sim.setStatus(w.recipientAccount, 'frozen');
  };
  expect(await run(w)).toBe('failed');
  return w;
};

describe('readSend: where the send stands (TST-PAY-001)', () => {
  it('held: no leg, nothing at the bank', async () => {
    const w = await world({ state: 'held' });
    expect(await read(w)).toEqual({ state: 'held' });
  });

  it('pending: no leg, a `created` leg, a `submitted` leg, and a second leg waiting', async () => {
    const w = await world();
    expect(await read(w)).toEqual({ state: 'pending' });
    await w.move.transfers.create({ idempotencyKey: legKey(w.send.workflowId, 'out'), kind: 'p2p', fromPartyId: w.send.fromPartyId, amount: AMOUNT, note: `pdm1:${w.send.senderEnrolmentId}:${w.send.recipientEnrolmentId}:h=0000000000000000` }, NOW);
    expect(await read(w)).toEqual({ state: 'pending' });
    for (const leg of ['out', 'in'] as const) {
      const v = await world();
      sim.pendingPayment(legKey(v.send.workflowId, leg));
      expect(await run(v)).toBe('pending');
      expect(await read(v)).toEqual({ state: 'pending' });
    }
  });

  it('settled and returned come from the legs, before the row says so', async () => {
    const s = await world();
    expect(await run(s)).toBe('settled');
    expect((await rowOf(s)).state).toBe('started');
    expect(await read(s)).toEqual({ state: 'settled' });
    const r = await returnedWorld();
    expect(await read(r)).toEqual({ state: 'returned' });
    // A case open does not hide an end the legs show.
    await openCaseFor(s, STUCK_CASE, stuckCaseKey(s.send.workflowId));
    expect(await read(s)).toEqual({ state: 'settled' });
  });

  it('failed: the first leg was refused, or the row ended from `held` with no leg', async () => {
    const w = await world({ funds: 100n });
    expect(await run(w)).toBe('INSUFFICIENT_FUNDS');
    expect(await read(w)).toEqual({ state: 'failed', failureCode: 'INSUFFICIENT_FUNDS' });
    const h = await world({ state: 'held' });
    expect(await endHeldSend(deps, h.send.id, 'failed', 'NOT_SENT', NOW)).toBe(true);
    expect(await read(h)).toEqual({ state: 'failed', failureCode: 'NOT_SENT' });
  });

  it('cancelled: the row says so, with no reason', async () => {
    const w = await world({ state: 'held' });
    expect(await endHeldSend(deps, w.send.id, 'cancelled', 'RECOVERY_HOLD', NOW)).toBe(true);
    expect(await read(w)).toEqual({ state: 'cancelled' });
  });

  it('in_review: a held compensation stays so after its case is resolved, and so does a failed `undo`', async () => {
    const w = await stuckWorld();
    expect(await read(w)).toEqual({ state: 'in_review' });
    await resolveCases(w);
    expect(await read(w)).toEqual({ state: 'in_review' });
    await w.move.transfers.apply(await legId(w, 'undo'), 'fail', NOW);
    expect(await read(w)).toEqual({ state: 'in_review' });
    expect(await finish(w)).toBeUndefined();
    expect((await rowOf(w)).state).toBe('started');
  });

  it('in_review: a leg staff released, cancelled or reversed', async () => {
    const released = await stuckWorld();
    await resolveCases(released);
    await released.move.transfers.apply(await legId(released, 'undo'), 'release_hold', NOW);
    expect(await read(released)).toEqual({ state: 'in_review' });
    const cancelled = await world();
    await cancelled.move.transfers.create({ idempotencyKey: legKey(cancelled.send.workflowId, 'out'), kind: 'p2p', fromPartyId: cancelled.send.fromPartyId, amount: AMOUNT, note: `pdm1:${cancelled.send.senderEnrolmentId}:${cancelled.send.recipientEnrolmentId}:h=0000000000000000` }, NOW);
    await cancelled.move.transfers.apply(await legId(cancelled, 'out'), 'cancel', NOW);
    expect(await read(cancelled)).toEqual({ state: 'in_review' });
    for (const leg of ['out', 'in'] as const) {
      const w = await world();
      expect(await run(w)).toBe('settled');
      await w.move.transfers.apply(await legId(w, leg), 'reverse', NOW);
      expect(await read(w)).toEqual({ state: 'in_review' });
      expect(await finish(w)).toBeUndefined();
    }
  });

  it('in_review: an open or investigating stuck or resume-blocked case names the move; a resolved one does not', async () => {
    for (const [kind, key] of [[STUCK_CASE, stuckCaseKey], [RESUME_BLOCKED_CASE, (id: string) => resumeBlockedKey(id, '')]] as const) {
      const w = await world();
      sim.pendingPayment(legKey(w.send.workflowId, 'out'));
      expect(await run(w)).toBe('pending');
      await openCaseFor(w, kind, key(w.send.workflowId));
      expect(await read(w)).toEqual({ state: 'in_review' });
      await db.query(`update ops.case set status = 'investigating' where dedupe_key = $1`, [key(w.send.workflowId)]);
      expect(await read(w)).toEqual({ state: 'in_review' });
      await resolveCases(w);
      expect(await read(w)).toEqual({ state: 'pending' });
    }
  });

  it('a foreign row under `{id}:in` is in_review, never settled, and records nothing', async () => {
    const w = await world();
    const t = await w.move.transfers.create({ idempotencyKey: legKey(w.send.workflowId, 'in'), kind: 'p2p', fromPartyId: uuidv7(NOW), toPartyId: w.send.toPartyId, amount: AMOUNT }, NOW);
    await w.move.transfers.apply(t.id, 'submit', NOW);
    await w.move.transfers.apply(t.id, 'settle', NOW);
    expect(await read(w)).toEqual({ state: 'in_review' });
    expect(await run(w)).toBe('IDEMPOTENCY_CONFLICT');
    expect(await read(w)).toEqual({ state: 'in_review' });
    expect(await finish(w)).toBeUndefined();
  });

  it('a row under a leg key that is not that leg of this send does not count: other parties, other amount, other note', async () => {
    const variants: ((w: World) => Partial<Parameters<TransferService['create']>[0]>)[] = [
      () => ({ fromPartyId: uuidv7(NOW) }),
      () => ({ amount: money(2_501n, 'USD') }),
      (w) => ({ note: `pdm1:${w.send.senderEnrolmentId}:${uuidv7(NOW)}:h=0000000000000000` }),
      (w) => ({ toPartyId: w.send.toPartyId }),
    ];
    for (const over of variants) {
      const w = await world();
      const t = await w.move.transfers.create({ idempotencyKey: legKey(w.send.workflowId, 'out'), kind: 'p2p', fromPartyId: w.send.fromPartyId, amount: AMOUNT, note: `pdm1:${w.send.senderEnrolmentId}:${w.send.recipientEnrolmentId}:h=0000000000000000`, ...over(w) }, NOW);
      await w.move.transfers.apply(t.id, 'submit', NOW);
      await w.move.transfers.apply(t.id, 'fail', NOW, { failureCode: NOT_SENT });
      expect(await read(w)).toEqual({ state: 'in_review' });
      expect(await finish(w)).toBeUndefined();
      expect(await givenBack(w)).toBe(0);
    }
  });

  it('every code of a refused first leg maps into the closed set, and an unknown one is NOT_SENT', async () => {
    const table: [string | undefined, string][] = [
      ['INSUFFICIENT_FUNDS', 'INSUFFICIENT_FUNDS'],
      ['ACCOUNT_FROZEN', 'SENDER_ACCOUNT_UNAVAILABLE'],
      ['ACCOUNT_CLOSED', 'SENDER_ACCOUNT_UNAVAILABLE'],
      ['MEMBER_CLOSED', 'RECIPIENT_UNAVAILABLE'],
      ['REJECTED_UNVERIFIED', 'NOT_SENT'],
      ['NOT_SENT', 'NOT_SENT'],
      ['SOMETHING_NEW', 'NOT_SENT'],
      ['constructor', 'NOT_SENT'],
      [undefined, 'NOT_SENT'],
    ];
    for (const [leg, out] of table) {
      expect(failureCodeOf(leg)).toBe(out);
      expect(CODES).toContain(failureCodeOf(leg));
    }
    // And through the legs the workflow writes: a frozen sender the bank confirms.
    const w = await world();
    sim.setStatus(w.senderAccount, 'frozen');
    expect(await run(w)).toBe('FEATURE_OFF');
    expect(await read(w)).toEqual({ state: 'failed', failureCode: 'SENDER_ACCOUNT_UNAVAILABLE' });
    const u = await world();
    sim.override = () => ({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
    expect(await run(u)).toBe('PROVIDER_UNAVAILABLE');
    expect(await read(u)).toEqual({ state: 'failed', failureCode: 'NOT_SENT' });
  });

  it('the answer of every state holds no leg id, workflow id, bank reference or note marker', async () => {
    const worlds: World[] = [await world({ state: 'held' }), await world(), await returnedWorld(), await stuckWorld()];
    const settled = await world();
    await run(settled);
    const failed = await world({ funds: 100n });
    await run(failed);
    const cancelled = await world({ state: 'held' });
    await endHeldSend(deps, cancelled.send.id, 'cancelled', undefined, NOW);
    worlds.push(settled, failed, cancelled);
    const seen = new Set<string>();
    for (const w of worlds) {
      const answer = await read(w);
      seen.add(answer.state);
      expect(Object.keys(answer).every((k) => k === 'state' || k === 'failureCode')).toBe(true);
      const text = JSON.stringify(answer);
      const secret = (await db.query<{ v: string }>(
        `select id::text as v from ops.transfer where idempotency_key like $1
         union all select external_id from ops.external_ref where entity_id in (select id from ops.transfer where idempotency_key like $1)`,
        [`${w.send.workflowId}:%`],
      )).rows.map((r) => r.v);
      for (const s of [w.send.workflowId, w.senderAccount, 'pdm1:', ...secret]) expect(text).not.toContain(s);
    }
    expect([...seen].sort()).toEqual(['cancelled', 'failed', 'held', 'in_review', 'pending', 'returned', 'settled']);
  });
});

describe('finishSend: an end is recorded once (TST-PAY-012)', () => {
  it('settled gives nothing back; returned and failed give the plan usage back once, with the row', async () => {
    const s = await world();
    await run(s);
    expect(await finish(s)).toEqual({ state: 'settled' });
    expect(await rowOf(s)).toMatchObject({ state: 'settled', endedAt: LATER });
    expect(await givenBack(s)).toBe(0);
    const r = await returnedWorld();
    expect(await finish(r)).toEqual({ state: 'returned' });
    expect((await rowOf(r)).failureCode).toBeUndefined();
    expect(await givenBack(r)).toBe(1);
    const f = await world({ funds: 100n });
    await run(f);
    expect(await finish(f)).toEqual({ state: 'failed', failureCode: 'INSUFFICIENT_FUNDS' });
    expect(await rowOf(f)).toMatchObject({ state: 'failed', failureCode: 'INSUFFICIENT_FUNDS' });
    expect(await givenBack(f)).toBe(1);
    for (const w of [s, r, f]) {
      expect(await finish(w)).toBeUndefined();
      expect(await marker(w)).toBeUndefined();
    }
    expect([await givenBack(s), await givenBack(r), await givenBack(f)]).toEqual([0, 1, 1]);
  });

  it('two at once record one end and one give-back', async () => {
    const w = await returnedWorld();
    const both = await Promise.all([finish(w), finish(w)]);
    expect(both.filter((x) => x !== undefined)).toEqual([{ state: 'returned' }]);
    expect(await givenBack(w)).toBe(1);
  });

  it('a pending, held or in-review send records nothing and makes no bank call', async () => {
    const pending = await world();
    const held = await world({ state: 'held' });
    const review = await stuckWorld();
    sim.moves = [];
    for (const [w, state] of [[pending, 'started'], [held, 'held'], [review, 'started']] as const) {
      expect(await finish(w, { answered: true })).toBeUndefined();
      expect((await rowOf(w)).state).toBe(state);
      expect(await givenBack(w)).toBe(0);
      expect(await marker(w)).toBeUndefined();
    }
    expect(await finishSend(deps, randomUUID(), NOW)).toBeUndefined();
    expect(sim.moves).toHaveLength(0);
  });

  it('`answered` writes the notice marker with the end', async () => {
    const w = await world();
    await run(w);
    expect(await finish(w, { answered: true })).toEqual({ state: 'settled' });
    expect(SEND_NOTICE_MARKER).toBe('perdiem_send_notice');
    expect(await marker(w)).toBe('answered');
  });

  it('a give-back that fails records nothing at all; the next call records both', async () => {
    const w = await returnedWorld();
    const broken: SendOutcomeDeps = { db, limits: { giveBack: async () => Promise.reject(new Error('process died')) } };
    await expect(finishSend(broken, w.send.id, LATER, { answered: true })).rejects.toThrow('process died');
    expect((await rowOf(w)).state).toBe('started');
    expect(await marker(w)).toBeUndefined();
    expect(await finish(w)).toEqual({ state: 'returned' });
    expect(await givenBack(w)).toBe(1);
  });

  it('ends nothing on a database that is unavailable', async () => {
    const w = await returnedWorld();
    const down: SendOutcomeDeps = { limits, db: { query: (t, p) => db.query(t, p), transaction: async () => Promise.reject(new DatabaseUnavailableError(new Error('lost'))) } };
    await expect(finishSend(down, w.send.id, LATER)).rejects.toBeInstanceOf(DatabaseUnavailableError);
    await expect(endHeldSend(down, w.send.id, 'failed', 'NOT_SENT', LATER)).rejects.toBeInstanceOf(DatabaseUnavailableError);
    expect((await rowOf(w)).state).toBe('started');
  });
});

describe('endHeldSend: a held send ends without a move (TST-PAY-012)', () => {
  it('each end from `held` once, with one give-back and no transfer row', async () => {
    for (const [to, code] of [['cancelled', undefined], ['cancelled', 'RECOVERY_HOLD'], ['failed', 'NOT_SENT']] as const) {
      const w = await world({ state: 'held' });
      expect(await endHeldSend(deps, w.send.id, to, code, LATER)).toBe(true);
      expect(await endHeldSend(deps, w.send.id, to, code, LATER)).toBe(false);
      expect(await endHeldSend(deps, w.send.id, 'failed', 'NOT_SENT', LATER)).toBe(false);
      const row = await rowOf(w);
      expect([row.state, row.failureCode, row.endedAt]).toEqual([to, code, LATER]);
      expect(await givenBack(w)).toBe(1);
      expect((await db.query('select 1 from ops.transfer where idempotency_key like $1', [`${w.send.workflowId}:%`])).rows).toHaveLength(0);
      expect(sim.moves).toHaveLength(0);
    }
  });

  it('from `started` or an ended state it changes nothing', async () => {
    for (const to of [undefined, 'settled', 'returned', 'failed'] as const) {
      const w = await world();
      if (to) await db.transaction((tx) => moveSend(tx, w.send.id, 'started', to as SendState, { now: NOW }));
      const before = await rowOf(w);
      expect(await endHeldSend(deps, w.send.id, 'cancelled', undefined, LATER)).toBe(false);
      expect(await rowOf(w)).toEqual(before);
      expect(await givenBack(w)).toBe(0);
    }
    expect(await endHeldSend(deps, randomUUID(), 'cancelled', undefined, LATER)).toBe(false);
  });

  it('against a release at the same moment one wins', async () => {
    const w = await world({ state: 'held' });
    const [ended, released] = await Promise.all([endHeldSend(deps, w.send.id, 'cancelled', undefined, LATER), db.transaction((tx) => moveSend(tx, w.send.id, 'held', 'started', { now: LATER }))]);
    expect([ended, released].filter(Boolean)).toHaveLength(1);
    expect((await rowOf(w)).state).toBe(ended ? 'cancelled' : 'started');
    expect(await givenBack(w)).toBe(ended ? 1 : 0);
  });

  it('on a caller\'s transaction: undone with it', async () => {
    const w = await world({ state: 'held' });
    await expect(
      db.transaction(async (tx) => {
        expect(await endHeldSend(deps, w.send.id, 'cancelled', undefined, LATER, tx)).toBe(true);
        throw new Error('roll back');
      }),
    ).rejects.toThrow('roll back');
    expect((await rowOf(w)).state).toBe('held');
    expect(await givenBack(w)).toBe(0);
  });
});

describe('closing an unsent send blocks nobody (TST-PAY-012)', () => {
  it('with either `org.member` row gone, the move and the send still end, from no leg and from a `created` one; both can close', async () => {
    for (const gone of ['sender', 'recipient'] as const) {
      for (const created of [false, true]) {
        const w = await world();
        if (created) await w.move.transfers.create({ idempotencyKey: legKey(w.send.workflowId, 'out'), kind: 'p2p', fromPartyId: w.send.fromPartyId, amount: AMOUNT, note: `pdm1:${w.send.senderEnrolmentId}:${w.send.recipientEnrolmentId}:h=0000000000000000` }, NOW);
        await db.query('delete from org.member where id = $1', [gone === 'sender' ? w.send.senderEnrolmentId : w.send.recipientEnrolmentId]);
        expect(await refuse(w)).toBe(true);
        expect(await finish(w)).toEqual({ state: 'failed', failureCode: 'NOT_SENT' });
        expect(await rowOf(w)).toMatchObject({ state: 'failed', failureCode: 'NOT_SENT' });
        expect(await givenBack(w)).toBe(1);
        expect(await unresolvedPerDiemMoney(db, w.send.fromPartyId, [w.send.senderEnrolmentId])).toBe(false);
        expect(await unresolvedPerDiemMoney(db, w.send.toPartyId, [w.send.recipientEnrolmentId])).toBe(false);
        expect((await db.query(`select 1 from ops.case where dedupe_key like '%' || $1`, [w.send.workflowId])).rows).toHaveLength(0);
        expect(sim.moves).toHaveLength(0);
      }
    }
  });

  it('a `submitted` leg is never recorded as not sent: the resume finishes it and the end is what the bank did', async () => {
    const w = await world();
    sim.override = () => new MemberAccountError('PROVIDER_UNAVAILABLE', 'down');
    expect(await run(w)).toBe('PROVIDER_UNAVAILABLE');
    expect(await refuse(w)).toBe(false);
    expect(await finish(w)).toBeUndefined();
    expect(await read(w)).toEqual({ state: 'pending' });
    sim.override = undefined;
    expect(await run(w)).toBe('settled');
    expect(await finish(w)).toEqual({ state: 'settled' });
  });
});
