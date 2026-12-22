// TST-PAY-001 (and TST-WAL-002 for the flags) the per-diem move workflow (T-1163, REQ-PAY-001, ADR-019 consequence (b), R3): two legs through
// the institution's home account, bank first, a compensating leg, a case when the compensation is rejected. Over the MemberAccountSimulator
// and PGlite; the port is spied on to count and order calls. Money asserts compare bigint.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { MemberAccountError, MemberAccountSimulator, type MoveInput, type MoveResult, type MoveStatusView } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import { DatabaseUnavailableError } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import type { TransferEvent } from '../transfers/state-machine.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { legKey, legMemo, NOT_SENT, parseMoveNote, refuseUnsentMove, runPerDiemMove, stuckCaseKey, type PerDiemMoveDeps } from './per-diem-move.ts';

const NOW = new Date('2026-12-07T09:00:00Z');
const PROVIDER = 'crowded';
const usd = (minor: bigint) => money(minor, 'USD');

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());

class SpySim extends MemberAccountSimulator {
  moves: { input: MoveInput; key: string }[] = [];
  statusReads: string[] = [];
  /** Runs before the vendor sees a move with this key (to change the vendor's side mid-workflow). */
  before: ((key: string) => void) | undefined;
  /** Answers instead of the simulator. */
  override: ((key: string) => MoveResult | Error | undefined) | undefined;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.moves.push({ input, key });
    this.before?.(key);
    const o = this.override?.(key);
    if (o instanceof Error) throw o;
    if (o) return o;
    return super.move(input, key);
  }
  /** Answers a status read instead of the simulator. */
  statusOverride: (() => MoveStatusView) | undefined;
  override async moveStatus(ref: string) {
    this.statusReads.push(ref);
    return this.statusOverride?.() ?? super.moveStatus(ref);
  }
  reset() {
    this.moves = [];
    this.statusReads = [];
    this.before = undefined;
    this.override = undefined;
    this.statusOverride = undefined;
  }
}
const sim = new SpySim();
let n = 0;

interface World {
  wf: string;
  sender: string;
  recipient: string;
  senderAccount: string;
  recipientAccount: string;
  senderParty: string;
  recipientParty: string;
  home: string;
  deps: PerDiemMoveDeps;
  input: { workflowId: string; senderEnrolmentId: string; recipientEnrolmentId: string; amount: ReturnType<typeof usd> };
}

/** A fresh institution with its own home, two students with per-diems, the sender holding $100.00. */
async function world(o: { flags?: Record<string, boolean>; port?: PerDiemMoveDeps['port']; home?: string | undefined; funds?: bigint; stuckAfterMs?: number; wf?: string } = {}): Promise<World> {
  sim.reset();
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
  sim.credit(s.account, usd(o.funds ?? 10_000n));
  sim.reset();
  const wf = o.wf ?? `wf-${k}-${uuidv7(NOW)}`;
  const deps: PerDiemMoveDeps = {
    db,
    flags: new StaticFlags(undefined, { 'p2p.enabled': true, 'wallet.perDiem': true, ...(o.flags ?? {}) }),
    transfers: new TransferService(db),
    port: 'port' in o ? o.port : sim,
    provider: PROVIDER,
    homeOf: async () => ('home' in o ? o.home : home),
    ...(o.stuckAfterMs !== undefined ? { stuckAfterMs: o.stuckAfterMs } : {}),
  };
  return { wf, sender: s.id, recipient: r.id, senderAccount: s.account, recipientAccount: r.account, senderParty: s.party, recipientParty: r.party, home, deps, input: { workflowId: wf, senderEnrolmentId: s.id, recipientEnrolmentId: r.id, amount: usd(2_500n) } };
}

async function instOf(enrolmentId: string): Promise<string> {
  return (await db.query<{ institution_id: string }>('select institution_id from org.member where id = $1', [enrolmentId])).rows[0]!.institution_id;
}
const bal = async (acct: string) => (await sim.account(acct)).balance.minor;
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a DomainError');
};
const transfersOf = async (wf: string) =>
  (
    await db.query<{ idempotency_key: string; kind: string; state: string; from_party_id: string | null; to_party_id: string | null; amount_minor: string; journal_id: string | null; failure_code: string | null }>(
      `select idempotency_key, kind, state, from_party_id, to_party_id, amount_minor, journal_id, failure_code from ops.transfer where idempotency_key like $1 order by idempotency_key`,
      [`${wf}:%`],
    )
  ).rows;
const casesOf = async (wf: string) => (await db.query<{ kind: string; severity: string; dedupe_key: string; status: string; payload: Record<string, unknown> }>(`select kind, severity, dedupe_key, status, payload from ops.case where dedupe_key = $1`, [stuckCaseKey(wf)])).rows;
const outcome = (w: World, now = NOW) => runPerDiemMove(w.deps, w.input, now);
const legName = (key: string) => key.split(':').pop();

describe('the per-diem move workflow (T-1163)', () => {
  it('happy path: out then in through the home, one settled transfer per leg, no journal', async () => {
    const w = await world();
    const r = await outcome(w);
    expect(r.status).toBe('settled');
    expect(sim.moves.map((m) => m.key)).toEqual([legKey(w.wf, 'out'), legKey(w.wf, 'in')]);
    expect(sim.moves[0]!.input).toMatchObject({ fromRef: w.senderAccount, toRef: w.home, amount: usd(2_500n), memo: `${w.wf}:out` });
    expect(sim.moves[1]!.input).toMatchObject({ fromRef: w.home, toRef: w.recipientAccount, amount: usd(2_500n), memo: `${w.wf}:in` });
    expect(await bal(w.senderAccount)).toBe(7_500n);
    expect(await bal(w.recipientAccount)).toBe(2_500n);
    expect(sim.homeBalance(w.home).minor).toBe(0n);
    const t = await transfersOf(w.wf);
    expect(t.map((x) => [legName(x.idempotency_key), x.kind, x.state, BigInt(x.amount_minor), x.journal_id])).toEqual([
      ['in', 'p2p', 'settled', 2500n, null],
      ['out', 'p2p', 'settled', 2500n, null],
    ]);
    expect(t.find((x) => x.idempotency_key.endsWith(':out'))).toMatchObject({ from_party_id: w.senderParty, to_party_id: null });
    expect(t.find((x) => x.idempotency_key.endsWith(':in'))).toMatchObject({ from_party_id: null, to_party_id: w.recipientParty });
    expect(r.transfers.in).toBeDefined();
  });

  it('a replay after the end makes no port call and answers the same outcome, with one transfer per leg', async () => {
    const w = await world();
    const a = await outcome(w);
    sim.moves = [];
    const b = await outcome(w);
    expect(b).toEqual(a);
    expect(sim.moves).toHaveLength(0);
    expect(sim.statusReads).toHaveLength(0);
    expect(await transfersOf(w.wf)).toHaveLength(2);
    expect(await bal(w.recipientAccount)).toBe(2_500n);
  });

  it('is FEATURE_OFF with either flag off or a binding that is not a MemberAccountPort, with no call and no row', async () => {
    for (const flags of [{ 'p2p.enabled': false }, { 'wallet.perDiem': false }]) {
      const w = await world({ flags });
      expect((await code(outcome(w))).code).toBe('FEATURE_OFF');
      expect(sim.moves).toHaveLength(0);
      expect(await transfersOf(w.wf)).toHaveLength(0);
    }
    for (const port of [undefined, {} as never]) {
      const w = await world({ port });
      expect((await code(outcome(w))).code).toBe('FEATURE_OFF');
      expect(await transfersOf(w.wf)).toHaveLength(0);
    }
  });

  it('refuses the shape before anything: id, amount, the same member, a side with no account or no home, two homes', async () => {
    const w = await world();
    const bad = async (input: Partial<World['input']>, c: string) => {
      expect((await code(runPerDiemMove(w.deps, { ...w.input, ...input }, NOW))).code).toBe(c);
      expect(sim.moves).toHaveLength(0);
    };
    await bad({ workflowId: 'x'.repeat(121) }, 'VALIDATION_FAILED');
    await bad({ workflowId: 'abc' }, 'VALIDATION_FAILED');
    await bad({ workflowId: 'Noa Example moves' }, 'VALIDATION_FAILED');
    await bad({ amount: usd(0n) }, 'VALIDATION_FAILED');
    await bad({ amount: { minor: 5n, currency: 'ILS' } }, 'VALIDATION_FAILED');
    await bad({ amount: { minor: 5 as unknown as bigint, currency: 'USD' } }, 'VALIDATION_FAILED');
    await bad({ recipientEnrolmentId: w.sender }, 'VALIDATION_FAILED');
    await bad({ recipientEnrolmentId: uuidv7(NOW) }, 'NOT_FOUND');
    // a recipient with no per-diem account
    const bare = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Bare', $3, 'active')`, [bare, await instOf(w.sender), uuidv7(NOW)]);
    await bad({ recipientEnrolmentId: bare }, 'FEATURE_OFF');
    expect(await transfersOf(w.wf)).toHaveLength(0);

    const none = await world({ home: undefined });
    expect((await code(outcome(none))).code).toBe('FEATURE_OFF');
    expect(sim.moves).toHaveLength(0);

    // two institutions with two different homes
    const two = await world();
    const other = await world();
    const otherInst = await instOf(other.sender);
    await db.query('update org.member set institution_id = $1 where id = $2', [otherInst, two.recipient]);
    two.deps.homeOf = async (id) => (id === otherInst ? other.home : two.home);
    expect((await code(runPerDiemMove(two.deps, two.input, NOW))).code).toBe('VALIDATION_FAILED');
    expect(sim.moves).toHaveLength(0);
    expect(await transfersOf(two.wf)).toHaveLength(0);
  });

  it('a pending first leg waits (no second leg), and a later moveStatus of sent resumes it', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    const a = await outcome(w);
    expect(a).toMatchObject({ status: 'pending', waitingOn: 'out' });
    expect(sim.moves).toHaveLength(1);
    expect((await transfersOf(w.wf)).map((x) => [legName(x.idempotency_key), x.state])).toEqual([['out', 'submitted']]);
    const b = await outcome(w);
    expect(b.status).toBe('settled');
    expect(sim.statusReads).toHaveLength(1);
    expect(sim.moves.map((m) => m.key)).toEqual([legKey(w.wf, 'out'), legKey(w.wf, 'in')]);
    expect(await bal(w.recipientAccount)).toBe(2_500n);
  });

  it('a pending second leg waits and resumes without a second movement', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'in'));
    expect(await outcome(w)).toMatchObject({ status: 'pending', waitingOn: 'in' });
    expect((await outcome(w)).status).toBe('settled');
    expect(await bal(w.recipientAccount)).toBe(2_500n);
    expect(await bal(w.senderAccount)).toBe(7_500n);
  });

  it('a lost vendor answer is pending, never a second movement', async () => {
    const w = await world();
    sim.losePaymentAnswer(legKey(w.wf, 'out'));
    expect(await outcome(w)).toMatchObject({ status: 'pending', waitingOn: 'out' });
    expect(await bal(w.senderAccount)).toBe(7_500n);
    expect((await outcome(w)).status).toBe('settled');
    expect(await bal(w.senderAccount)).toBe(7_500n);
    expect(await bal(w.recipientAccount)).toBe(2_500n);
    expect(await transfersOf(w.wf)).toHaveLength(2);
  });

  it('a first leg rejected INSUFFICIENT_FUNDS is 422 INSUFFICIENT_FUNDS: nothing moved, no second leg, the same answer on replay with no call', async () => {
    const w = await world({ funds: 100n });
    expect((await code(outcome(w))).code).toBe('INSUFFICIENT_FUNDS');
    expect(sim.moves).toHaveLength(1);
    expect((await transfersOf(w.wf)).map((x) => [legName(x.idempotency_key), x.state, x.failure_code])).toEqual([['out', 'failed', 'INSUFFICIENT_FUNDS']]);
    expect(await bal(w.senderAccount)).toBe(100n);
    expect((await code(outcome(w))).code).toBe('INSUFFICIENT_FUNDS');
    expect(sim.moves).toHaveLength(1);
  });

  it('a first leg rejected for a frozen or closed account is FEATURE_OFF naming the status, once the account confirms it', async () => {
    for (const status of ['frozen', 'closed'] as const) {
      const w = await world();
      sim.setStatus(w.senderAccount, status);
      const e = await code(outcome(w));
      expect(e.code).toBe('FEATURE_OFF');
      expect(e.message).toContain(status);
      expect((await transfersOf(w.wf)).map((x) => x.state)).toEqual(['failed']);
      const calls = sim.moves.length;
      expect((await code(outcome(w))).message).toContain(status);
      expect(sim.moves).toHaveLength(calls);
    }
  });

  it('a frozen rejection the account does not confirm tells the student nothing about the account: a case, a failed leg, 503', async () => {
    const w = await world();
    sim.override = () => ({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
    const e = await code(outcome(w));
    expect(e.code).toBe('PROVIDER_UNAVAILABLE');
    expect(e.message).not.toMatch(/frozen|closed/i);
    expect((await transfersOf(w.wf)).map((x) => x.state)).toEqual(['failed']);
    const cs = await casesOf(w.wf);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ kind: 'per_diem_move_stuck', severity: 'high' });
    expect((await code(outcome(w))).code).toBe('PROVIDER_UNAVAILABLE');
    expect(await casesOf(w.wf)).toHaveLength(1);
  });

  it('a second leg rejected (the recipient frozen meanwhile) runs the compensating leg: the sender is whole and the move failed', async () => {
    const w = await world();
    sim.before = (key) => {
      if (key === legKey(w.wf, 'in')) sim.setStatus(w.recipientAccount, 'frozen');
    };
    const r = await outcome(w);
    expect(r.status).toBe('failed');
    expect(sim.moves.map((m) => m.key)).toEqual([legKey(w.wf, 'out'), legKey(w.wf, 'in'), legKey(w.wf, 'undo')]);
    expect(sim.moves[2]!.input).toMatchObject({ fromRef: w.home, toRef: w.senderAccount, amount: usd(2_500n), memo: `${w.wf}:undo` });
    expect(await bal(w.senderAccount)).toBe(10_000n);
    expect(await bal(w.recipientAccount)).toBe(0n);
    expect(sim.homeBalance(w.home).minor).toBe(0n);
    const t = await transfersOf(w.wf);
    expect(t.map((x) => [legName(x.idempotency_key), x.state])).toEqual([['in', 'failed'], ['out', 'settled'], ['undo', 'settled']]);
    expect(t.find((x) => x.idempotency_key.endsWith(':undo'))).toMatchObject({ to_party_id: w.senderParty });
    expect(await casesOf(w.wf)).toHaveLength(0);
    const calls = sim.moves.length;
    expect(await outcome(w)).toEqual(r);
    expect(sim.moves).toHaveLength(calls);
  });

  it('a compensating leg that is itself rejected leaves the money in the home, holds the transfer and opens ONE case', async () => {
    const w = await world();
    sim.before = (key) => {
      if (key === legKey(w.wf, 'in')) {
        sim.setStatus(w.recipientAccount, 'frozen');
        sim.setStatus(w.senderAccount, 'closed');
      }
    };
    const r = await outcome(w);
    expect(r.status).toBe('stuck');
    expect(sim.homeBalance(w.home).minor).toBe(2_500n);
    expect(await bal(w.senderAccount)).toBe(7_500n);
    const t = await transfersOf(w.wf);
    expect(t.map((x) => [legName(x.idempotency_key), x.state])).toEqual([['in', 'failed'], ['out', 'settled'], ['undo', 'pending_hold']]);
    const cs = await casesOf(w.wf);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ kind: 'per_diem_move_stuck', severity: 'high', dedupe_key: `per-diem-move:${w.wf}`, status: 'open' });
    const ids = (await db.query<{ id: string }>(`select id from ops.transfer where idempotency_key like $1`, [`${w.wf}:%`])).rows.map((x) => x.id).sort();
    expect([...(cs[0]!.payload.transferIds as string[])].sort()).toEqual(ids);
    expect(cs[0]!.payload.amount).toEqual({ minor: '2500', currency: 'USD' });
    const text = JSON.stringify(cs[0]!.payload);
    for (const s of ['Noa', 'Example', 'owner@', w.senderAccount, w.recipientAccount, w.home, w.senderParty]) expect(text).not.toContain(s);
    // a replay: no call, no second case, the same answer
    const calls = sim.moves.length;
    expect(await outcome(w)).toEqual(r);
    expect(sim.moves).toHaveLength(calls);
    expect(await casesOf(w.wf)).toHaveLength(1);
  });

  it('PROVIDER_UNAVAILABLE waits for the replay: 503, the leg stays submitted, no second movement; after the window a person is asked', async () => {
    const w = await world({ stuckAfterMs: 60_000 });
    let down = true;
    sim.override = () => (down ? new MemberAccountError('PROVIDER_UNAVAILABLE', 'Simulated outage') : undefined);
    expect((await code(outcome(w))).code).toBe('PROVIDER_UNAVAILABLE');
    expect((await transfersOf(w.wf)).map((x) => x.state)).toEqual(['submitted']);
    expect(await casesOf(w.wf)).toHaveLength(0);
    expect((await code(outcome(w, new Date(NOW.getTime() + 120_000)))).code).toBe('PROVIDER_UNAVAILABLE');
    expect(await casesOf(w.wf)).toHaveLength(1);
    down = false;
    expect((await outcome(w)).status).toBe('settled');
    expect(await transfersOf(w.wf)).toHaveLength(2);
    expect(await bal(w.recipientAccount)).toBe(2_500n);
  });

  it('a port refusal a retry cannot cure opens the case and maps without the vendor words', async () => {
    const w = await world();
    sim.override = () => new MemberAccountError('IDEMPOTENCY_CONFLICT', 'vendor words');
    const e = await code(outcome(w));
    expect(e.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(e.message).not.toContain('vendor');
    expect(await casesOf(w.wf)).toHaveLength(1);
  });

  it('a replay with different input is IDEMPOTENCY_CONFLICT and moves nothing', async () => {
    const w = await world();
    await outcome(w);
    sim.moves = [];
    expect((await code(runPerDiemMove(w.deps, { ...w.input, amount: usd(2_600n) }, NOW))).code).toBe('IDEMPOTENCY_CONFLICT');
    expect(sim.moves).toHaveLength(0);
  });

  it('the memo carries the workflow id for the read-back and stays within 80 characters, keeping the legs distinct', async () => {
    expect(legMemo('wf-123456', 'out')).toBe('wf-123456:out');
    const long = 'a'.repeat(120);
    const memos = (['out', 'in', 'undo'] as const).map((l) => legMemo(long, l));
    expect(new Set(memos).size).toBe(3);
    for (const m of memos) expect(m.length).toBeLessThanOrEqual(80);
    const w = await world({ wf: long });
    expect((await outcome(w)).status).toBe('settled');
    expect(sim.moves.map((m) => m.input.memo)).toEqual([legMemo(long, 'out'), legMemo(long, 'in')]);
    expect(legKey(long, 'undo').length).toBeLessThanOrEqual(128);
  });

  describe('resume, claim and replay checks (T-1163 review)', () => {
    /** The second leg is down: `out` settled, `in` waits submitted. */
    const outSettledInDown = async (w: World) => {
      sim.override = (key) => (key === legKey(w.wf, 'in') ? new MemberAccountError('PROVIDER_UNAVAILABLE', 'down') : undefined);
      expect((await code(outcome(w))).code).toBe('PROVIDER_UNAVAILABLE');
      expect((await transfersOf(w.wf)).map((x) => [legName(x.idempotency_key), x.state])).toEqual([['in', 'submitted'], ['out', 'settled']]);
      sim.override = undefined;
    };

    it('the flag turned off after `out` settled: the replay still finishes the move', async () => {
      const w = await world();
      await outSettledInDown(w);
      w.deps.flags = new StaticFlags(undefined, { 'p2p.enabled': false, 'wallet.perDiem': false });
      expect((await outcome(w)).status).toBe('settled');
      expect(await bal(w.recipientAccount)).toBe(2_500n);
      expect(sim.homeBalance(w.home).minor).toBe(0n);
    });

    it('a student withdrawn after `out` settled: the replay still finishes the move; a rejected `in` is compensated', async () => {
      const w = await world();
      await outSettledInDown(w);
      await db.query(`update org.member set status = 'removed' where id in ($1, $2)`, [w.sender, w.recipient]);
      expect((await outcome(w)).status).toBe('settled');
      const v = await world();
      await outSettledInDown(v);
      await db.query(`update org.member set status = 'removed' where id = $1`, [v.sender]);
      v.deps.flags = new StaticFlags(undefined, { 'p2p.enabled': false });
      sim.setStatus(v.recipientAccount, 'frozen');
      expect((await outcome(v)).status).toBe('failed');
      expect(await bal(v.senderAccount)).toBe(10_000n);
      expect(sim.homeBalance(v.home).minor).toBe(0n);
    });

    it('a resume that needs a ref which is gone (no home) opens the stuck case instead of stranding the money silently', async () => {
      const w = await world();
      await outSettledInDown(w);
      w.deps.homeOf = async () => undefined;
      expect((await code(outcome(w))).code).toBe('FEATURE_OFF');
      expect(await casesOf(w.wf)).toHaveLength(1);
      expect(sim.homeBalance(w.home).minor).toBe(2_500n);
      w.deps.port = undefined;
      expect((await code(outcome(w))).code).toBe('FEATURE_OFF');
      expect(await casesOf(w.wf)).toHaveLength(1);
    });

    it('a replay with another recipient (or the same stored legs under a different kind) is IDEMPOTENCY_CONFLICT and creates no `in`', async () => {
      const w = await world();
      await outSettledInDown(w);
      const other = await world();
      const calls = sim.moves.length;
      expect((await code(runPerDiemMove(w.deps, { ...w.input, recipientEnrolmentId: other.recipient }, NOW))).code).toBe('IDEMPOTENCY_CONFLICT');
      expect(sim.moves).toHaveLength(calls);
      expect((await transfersOf(w.wf)).map((x) => legName(x.idempotency_key))).toEqual(['in', 'out']);
      // a stored `out` of another kind is not ours
      const k = await world();
      await k.deps.transfers.create({ idempotencyKey: legKey(k.wf, 'out'), kind: 'load', fromPartyId: k.senderParty, amount: k.input.amount, note: `pdm1:${k.sender}:${k.recipient}` }, NOW);
      expect((await code(outcome(k))).code).toBe('IDEMPOTENCY_CONFLICT');
      expect(sim.moves).toHaveLength(0);
    });

    it('a leg that stays pending at the bank is aged into the stuck case', async () => {
      const w = await world({ stuckAfterMs: 60_000 });
      sim.pendingPayment(legKey(w.wf, 'out'));
      sim.statusOverride = () => ({ status: 'pending' });
      expect((await outcome(w)).status).toBe('pending');
      expect(await casesOf(w.wf)).toHaveLength(0);
      expect((await outcome(w, new Date(NOW.getTime() + 120_000))).status).toBe('pending');
      const cs = await casesOf(w.wf);
      expect(cs).toHaveLength(1);
      expect(cs[0]!.payload).toMatchObject({ why: 'pending_at_bank', leg: 'out' });
      expect(sim.moves).toHaveLength(1);
    });

    it('a crash between the port answer and the settle is recovered by the stored ref: no second move', async () => {
      const w = await world();
      class Crashy extends TransferService {
        crash = true;
        override async apply(id: string, event: TransferEvent, now: Date, extra = {}) {
          if (event === 'settle' && this.crash) {
            this.crash = false;
            throw new Error('process died');
          }
          return super.apply(id, event, now, extra);
        }
      }
      const crashy = new Crashy(db);
      w.deps.transfers = crashy;
      await expect(outcome(w)).rejects.toThrow('process died');
      expect(sim.moves).toHaveLength(1);
      expect((await outcome(w)).status).toBe('settled');
      expect(sim.moves.map((m) => m.key)).toEqual([legKey(w.wf, 'out'), legKey(w.wf, 'in')]);
      expect(sim.statusReads).toHaveLength(1);
      expect(await bal(w.senderAccount)).toBe(7_500n);
      expect(await bal(w.recipientAccount)).toBe(2_500n);
    });

    it('a rejection is recorded with the claim: a replay after a crash before `fail` does not ask the bank again', async () => {
      const w = await world({ funds: 100n });
      class Crashy extends TransferService {
        crash = true;
        override async apply(id: string, event: TransferEvent, now: Date, extra = {}) {
          if (event === 'fail' && this.crash) {
            this.crash = false;
            throw new Error('process died');
          }
          return super.apply(id, event, now, extra);
        }
      }
      w.deps.transfers = new Crashy(db);
      await expect(outcome(w)).rejects.toThrow('process died');
      expect(sim.moves).toHaveLength(1);
      expect((await code(outcome(w))).code).toBe('INSUFFICIENT_FUNDS');
      expect(sim.moves).toHaveLength(1);
      expect((await transfersOf(w.wf)).map((x) => [legName(x.idempotency_key), x.state, x.failure_code])).toEqual([['out', 'failed', 'INSUFFICIENT_FUNDS']]);
    });

    it('a stored rejection answers the replay even if the home changed since: no refs are resolved, no call, the stored error', async () => {
      const w = await world({ funds: 100n });
      class Crashy extends TransferService {
        override async apply(id: string, event: TransferEvent, now: Date, extra = {}) {
          if (event === 'fail') throw new Error('process died');
          return super.apply(id, event, now, extra);
        }
      }
      w.deps.transfers = new Crashy(db);
      await expect(outcome(w)).rejects.toThrow('process died');
      const marker = await db.query<{ value: string }>(`select value from ops.workflow_marker where kind = 'perdiem_rejection'`);
      expect(marker.rows.map((r) => r.value)).toContain('INSUFFICIENT_FUNDS');
      expect((await db.query(`select 1 from ops.external_ref where entity_type = 'perdiem_rejection'`)).rows).toHaveLength(0);
      w.deps.transfers = new TransferService(db);
      w.deps.homeOf = async () => 'h:elsewhere';
      expect((await code(outcome(w))).code).toBe('INSUFFICIENT_FUNDS');
      expect(sim.moves).toHaveLength(1);
      expect(await casesOf(w.wf)).toHaveLength(0);
    });

    it('under the claim a leg whose row already ended is not sent again, even when the caller read it stale', async () => {
      const w = await world({ funds: 100n });
      expect((await code(outcome(w))).code).toBe('INSUFFICIENT_FUNDS');
      expect(sim.moves).toHaveLength(1);
      class Stale extends TransferService {
        override async create(...a: Parameters<TransferService['create']>) {
          const t = await super.create(...a);
          return t.state === 'failed' ? { ...t, state: 'submitted' as const } : t;
        }
      }
      w.deps.transfers = new Stale(db);
      expect((await code(outcome(w))).code).toBe('INSUFFICIENT_FUNDS');
      expect(sim.moves).toHaveLength(1);
      expect((await transfersOf(w.wf)).map((x) => x.state)).toEqual(['failed']);
    });

    it('an `out` that is still created (nothing sent) is not running: the kill-switch applies', async () => {
      const w = await world({ flags: { 'p2p.enabled': false } });
      await w.deps.transfers.create({ idempotencyKey: legKey(w.wf, 'out'), kind: 'p2p', fromPartyId: w.senderParty, amount: w.input.amount, note: `pdm1:${w.sender}:${w.recipient}:h=0000000000000000` }, NOW);
      expect((await code(outcome(w))).code).toBe('FEATURE_OFF');
      expect(sim.moves).toHaveLength(0);
    });

    it('a home that changed since the first leg is never paid from: the stuck case, no call', async () => {
      const w = await world();
      await outSettledInDown(w);
      const calls = sim.moves.length;
      w.deps.homeOf = async () => 'h:elsewhere';
      expect((await code(outcome(w))).code).toBe('FEATURE_OFF');
      expect(sim.moves).toHaveLength(calls);
      const cs = await casesOf(w.wf);
      expect(cs).toHaveLength(1);
      expect(cs[0]!.payload).toMatchObject({ why: 'home_changed' });
      expect(sim.homeBalance(w.home).minor).toBe(2_500n);
      const note = (await db.query<{ note: string }>(`select note from ops.transfer where idempotency_key = $1`, [legKey(w.wf, 'out')])).rows[0]!.note;
      expect(note).not.toContain('h:');
    });

    it('a member row that is gone, or has no party, on resume opens the case instead of only failing', async () => {
      const w = await world();
      await outSettledInDown(w);
      await db.query('update org.member set member_party_id = null where id = $1', [w.recipient]);
      expect((await code(outcome(w))).code).toBe('FEATURE_OFF');
      expect((await casesOf(w.wf))[0]!.payload).toMatchObject({ why: 'cannot_resume' });
      const v = await world();
      await outSettledInDown(v);
      await db.query('delete from org.member where id = $1', [v.sender]);
      expect((await code(outcome(v))).code).toBe('FEATURE_OFF');
      expect(await casesOf(v.wf)).toHaveLength(1);
    });

    it('after staff release a held compensation the replay still answers stuck with no call; once staff settle it, failed', async () => {
      const w = await world();
      sim.before = (key) => {
        if (key === legKey(w.wf, 'in')) {
          sim.setStatus(w.recipientAccount, 'frozen');
          sim.setStatus(w.senderAccount, 'closed');
        }
      };
      const r = await outcome(w);
      expect(r.status).toBe('stuck');
      const calls = sim.moves.length;
      await w.deps.transfers.apply(r.transfers.undo!, 'release_hold', NOW, { reason: 'staff' });
      expect(await outcome(w)).toEqual(r);
      expect(sim.moves).toHaveLength(calls);
      await w.deps.transfers.apply(r.transfers.undo!, 'settle', NOW);
      expect((await outcome(w)).status).toBe('failed');
      expect(sim.moves).toHaveLength(calls);
      expect(await casesOf(w.wf)).toHaveLength(1);
    });
  });
});

describe('refuseUnsentMove: a move that sent nothing is closed so it can never leave later (T-1733, TST-PAY-012)', () => {
  const unsent = (w: World) => ({ workflowId: w.wf, fromPartyId: w.senderParty, senderEnrolmentId: w.sender, recipientEnrolmentId: w.recipient, amount: w.input.amount });
  const refuse = (w: World) => refuseUnsentMove(w.deps, unsent(w), NOW);
  const legsOf = async (w: World) => (await transfersOf(w.wf)).map((x) => [legName(x.idempotency_key), x.state, x.failure_code]);
  const anyCase = async (w: World) => (await db.query(`select 1 from ops.case where payload->>'workflowId' = $1 or dedupe_key like '%' || $1`, [w.wf])).rows.length;
  const CLOSED = 'This move was closed before it was sent';
  /** The `out` leg as a run writes it, left `created` (a run that died between create and submit). */
  const createdOut = async (w: World) => {
    class Dies extends TransferService {
      override async apply(..._a: Parameters<TransferService['apply']>): Promise<never> {
        throw new Error('process died');
      }
    }
    await expect(runPerDiemMove({ ...w.deps, transfers: new Dies(db) }, w.input, NOW)).rejects.toThrow('process died');
    expect(await legsOf(w)).toEqual([['out', 'created', null]]);
  };

  it('with no leg it makes the `out` leg and fails it NOT_SENT; a run afterwards asks the bank nothing', async () => {
    const w = await world();
    expect(NOT_SENT).toBe('NOT_SENT');
    expect(await refuse(w)).toBe(true);
    expect(await legsOf(w)).toEqual([['out', 'failed', 'NOT_SENT']]);
    const row = (await db.query<{ from_party_id: string; to_party_id: string | null; amount_minor: string; note: string }>('select from_party_id, to_party_id, amount_minor, note from ops.transfer where idempotency_key = $1', [legKey(w.wf, 'out')])).rows[0]!;
    expect(row).toMatchObject({ from_party_id: w.senderParty, to_party_id: null });
    expect(BigInt(row.amount_minor)).toBe(2_500n);
    expect(parseMoveNote(row.note)).toMatchObject({ senderEnrolmentId: w.sender, recipientEnrolmentId: w.recipient });
    const e = await code(outcome(w));
    expect([e.code, e.message]).toEqual(['IDEMPOTENCY_CONFLICT', CLOSED]);
    expect(sim.moves).toHaveLength(0);
    expect(await anyCase(w)).toBe(0);
    // A second refusal changes nothing.
    expect(await refuse(w)).toBe(false);
    expect(await legsOf(w)).toEqual([['out', 'failed', 'NOT_SENT']]);
  });

  it('with a `created` leg it fails that leg, and a run afterwards asks the bank nothing', async () => {
    const w = await world();
    await createdOut(w);
    expect(await refuse(w)).toBe(true);
    expect(await legsOf(w)).toEqual([['out', 'failed', 'NOT_SENT']]);
    expect((await code(outcome(w))).message).toBe(CLOSED);
    expect(sim.moves).toHaveLength(0);
    expect(await anyCase(w)).toBe(0);
  });

  it('with a leg already past `created` it answers false and changes nothing', async () => {
    const submitted = await world();
    sim.pendingPayment(legKey(submitted.wf, 'out'));
    expect((await outcome(submitted)).status).toBe('pending');
    const settled = await world();
    expect((await outcome(settled)).status).toBe('settled');
    const held = await world();
    await createdOut(held);
    const id = (await held.deps.transfers.byKey(legKey(held.wf, 'out')))!.id;
    await held.deps.transfers.apply(id, 'submit', NOW);
    await held.deps.transfers.apply(id, 'hold', NOW, { reason: 'staff' });
    for (const [w, state] of [[submitted, 'submitted'], [settled, 'settled'], [held, 'pending_hold']] as const) {
      const before = await transfersOf(w.wf);
      expect(await refuse(w)).toBe(false);
      expect(await transfersOf(w.wf)).toEqual(before);
      expect(before.find((x) => x.idempotency_key.endsWith(':out'))!.state).toBe(state);
    }
    // A leg the bank refused keeps its own code.
    const refused = await world({ funds: 100n });
    expect((await code(outcome(refused))).code).toBe('INSUFFICIENT_FUNDS');
    expect(await refuse(refused)).toBe(false);
    expect(await legsOf(refused)).toEqual([['out', 'failed', 'INSUFFICIENT_FUNDS']]);
  });

  /** The race: `run` is stopped at one point, the refusal runs to its end, then `run` goes on. */
  const race = async (point: 'after the first read' | 'between create and submit' | 'after its submit was refused') => {
    const w = await world();
    let fired = false;
    const fire = async () => {
      if (fired) return;
      fired = true;
      expect(await refuse(w)).toBe(true);
    };
    class Paused extends TransferService {
      override async byKey(key: string) {
        const t = await super.byKey(key);
        if (point === 'after the first read' && key === legKey(w.wf, 'out') && !fired) await fire();
        return t;
      }
      override async create(...a: Parameters<TransferService['create']>) {
        const t = await super.create(...a);
        if (point === 'between create and submit' && t.state === 'created') await fire();
        return t;
      }
      override async apply(...a: Parameters<TransferService['apply']>) {
        if (point === 'after its submit was refused' && a[1] === 'submit' && !fired) {
          // The refusal wins between the run's create and its submit; the submit is then refused, and the run stops there once more.
          await fire();
          return super.apply(...a).catch(async (e: unknown) => {
            expect(await refuse(w)).toBe(false);
            throw e;
          });
        }
        return super.apply(...a);
      }
    }
    const e = await code(runPerDiemMove({ ...w.deps, transfers: new Paused(db) }, w.input, NOW));
    expect(fired).toBe(true);
    expect(e.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(sim.moves).toHaveLength(0);
    expect(await legsOf(w)).toEqual([['out', 'failed', 'NOT_SENT']]);
    expect(await anyCase(w)).toBe(0);
    return { w, e };
  };
  it('the race: a run paused after its first read makes zero port calls, IDEMPOTENCY_CONFLICT and no case', async () => {
    await race('after the first read');
  });

  it('the race: a run paused between create and submit is refused by the leg itself, with no case', async () => {
    const { e } = await race('between create and submit');
    expect(e.message).toBe(CLOSED);
  });

  it('the race: a run paused after its submit was refused goes on to the same refusal', async () => {
    const { e } = await race('after its submit was refused');
    expect(e.message).toBe(CLOSED);
  });

  it('the race, a replay whose enrolment row is gone: answered before the sides are read, no case', async () => {
    for (const gone of ['sender', 'recipient'] as const) {
      const w = await world();
      await createdOut(w);
      await db.query('delete from org.member where id = $1', [w[gone]]);
      expect(await refuse(w)).toBe(true);
      const e = await code(outcome(w));
      expect([e.code, e.message]).toEqual(['IDEMPOTENCY_CONFLICT', CLOSED]);
      expect(sim.moves).toHaveLength(0);
      expect(await anyCase(w)).toBe(0);
    }
  });

  it('ends nothing on a database that is unavailable', async () => {
    const w = await world();
    await createdOut(w);
    const down = new TransferService({ query: (t, p) => db.query(t, p), transaction: async () => Promise.reject(new DatabaseUnavailableError(new Error('lost'))) });
    await expect(refuseUnsentMove({ transfers: down }, unsent(w), NOW)).rejects.toBeInstanceOf(DatabaseUnavailableError);
    expect(await legsOf(w)).toEqual([['out', 'created', null]]);
  });
});
