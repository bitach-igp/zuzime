// The per-diem top-up (T-2086, REQ-WAL-016): one collected load on the per-diem rail becomes ONE book payment, home account to the member's per-diem.
// The caller has read that the payment was collected and its hold days are over, and passes what arrived for it (`net`). No journal is posted here.
//
// THE SEND TURN decides, in one transaction, whether attempt `n` may start: the member's user row (`noneClosed`), then the load's row `for update`,
// then everything else is read under them and the write-once `topup_send` marker of `n` is stored with the amount and a digest of the home. A
// failure of the load takes the same row lock and reads `mayHaveToppedUp`, so either it comes first and nothing is ever sent, or it sees the attempt.
// Once the marker is stored the attempt may have reached the bank: every later run resumes it from the marker under the same key, whatever the flags,
// the load's state or the member's account say now. Only a `dismissed` case stops it (T-2088): the leg's `admit` reads the case `for share` in the
// transaction of the bank call and throws, so no call follows a stored dismissal of a case that was there when the call began, and none is under way
// then unless its database connection was lost, which releases the lock while the bank may still be answering. It throws and never answers false:
// that would fail the leg, and call an unanswered payment unsent. A payment the bank already has is still read to its end, which asks for nothing.
//
// An attempt gets a successor only when its transfer is `failed`, which PerDiemLeg writes only on the bank's own rejection; one that is pending or
// unanswered never does. `INSUFFICIENT_FUNDS` starts the next one by itself, up to MAX_ATTEMPTS; every other rejection waits for its case to be
// `resolved`. A case nobody has decided stops a new attempt whatever opened it, and a `dismissed` one stops it for good: a person may have paid by hand.
import { createHash } from 'node:crypto';
import { DomainError, type Money } from '@zuz/domain';
import { isMemberAccountPort, type MemberAccountPort, type MoveRejection } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { openCase } from '../ops/cases.ts';
import { refOf } from '../ops/external-ref.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import type { Transfer, TransferService } from '../transfers/service.ts';
import type { TransferState } from '../transfers/state-machine.ts';
import { reopenableCase } from './load-cases.ts';
import { PER_DIEM_FLAG, perDiemAccountOf } from './member-accounts.ts';
import { noneClosed } from './member-closed.ts';
import { legMemo, PAYMENT_REF, PerDiemLeg, REJECTION_MARKER, UNVERIFIED } from './per-diem-leg.ts';

export const PER_DIEM_LOADS_FLAG = 'wallet.perDiemLoads';
/** The rail a load was begun on, a write-once marker on the load; one without it is on the purse rail. */
export const RAIL_MARKER = 'load_rail';
export const PER_DIEM_RAIL = 'per_diem';
/** The enrolment a hosted load was admitted through, as `loads.ts` pins it (T-1450). */
export const ENROLMENT_MARKER = 'load_hosted_enrolment';
export const SEND_MARKER = 'topup_send';
export const TOPUP_STUCK_CASE = 'per_diem_topup_stuck';
export const topUpCaseKey = (loadId: string): string => `per-diem-topup:${loadId}`;
export const topUpKey = (loadId: string, n: number): string => `topup:${loadId}:${n}`;
/** How long after an `INSUFFICIENT_FUNDS` the next attempt starts by itself, and how many attempts start that way. */
export const RETRY_AFTER_MS = 6 * 60 * 60 * 1000;
export const MAX_ATTEMPTS = 12;
/** One run reads, starts an attempt and reads what follows its rejection; the rest is for other runs that got in between. */
const MAX_TURNS = 5;

/** SQL that is true for a load on the per-diem rail; `loadId` is a column or a parameter of the caller's own query, never a value. */
export const perDiemRailSql = (loadId: string): string => `exists (select 1 from ops.workflow_marker where kind = '${RAIL_MARKER}' and subject_id = ${loadId} and value = '${PER_DIEM_RAIL}')`;
export const isPerDiemRail = async (db: SqlClient, loadId: string): Promise<boolean> => (await getMarker(db, RAIL_MARKER, loadId)) === PER_DIEM_RAIL;

/** True when a top-up of this load was paid or may yet have been. Decide a load's failure on it only in a transaction that holds the load's row `for update`. */
export async function mayHaveToppedUp(tx: SqlClient, loadId: string): Promise<boolean> {
  return (await attemptsOf(tx, loadId)).some((a) => a.transfer?.state !== 'failed');
}

export interface PerDiemTopUpDeps {
  db: Database;
  flags: FeatureFlags;
  transfers: TransferService;
  /** The funding binding, checked with `isMemberAccountPort`. */
  port: MemberAccountPort | undefined;
  /** The ops.external_ref provider name of the per-diem binding. */
  provider: string;
  /** `perDiemHome(...)` (T-1220). It reads with the client it is given. */
  homeOf: (institutionId: string, client?: SqlClient) => Promise<string | undefined>;
  /** How long an attempt may stay pending or unanswered before a person is asked (default 24 hours). */
  stuckAfterMs?: number;
}

export interface PerDiemTopUpInput {
  load: Pick<Transfer, 'id'>;
  /** What arrived for this load after the provider's fee, as the caller read it from the payment. */
  net: Money;
}

export interface TopUpOutcome {
  /** `pending`: the bank has it or has not answered, or another run is at work on it. `waiting`: nothing is at the bank; an attempt is not due, or a flag is off. `stuck`: a person has the case. */
  status: 'settled' | 'pending' | 'waiting' | 'stuck';
  transferId?: string;
}

interface Attempt {
  n: number;
  amount: Money;
  home: string;
  transfer?: { id: string; state: TransferState; failureCode: string; endedAt: Date };
}

/** The attempts of a load, oldest first. Each has its marker; a transfer exists once its leg has begun. */
export async function attemptsOf(db: SqlClient, loadId: string): Promise<Attempt[]> {
  const r = await db.query<{ seq: number; value: string; id: string | null; state: TransferState; failure_code: string | null; updated_at: string | Date }>(
    `select m.seq, m.value, t.id, t.state, t.failure_code, t.updated_at from ops.workflow_marker m
       left join ops.transfer t on t.idempotency_key = 'topup:' || m.subject_id || ':' || m.seq
      where m.kind = $1 and m.subject_id = $2 order by m.seq`,
    [SEND_MARKER, loadId],
  );
  return r.rows.map((x) => {
    const [minor, home] = x.value.split(':') as [string, string];
    return {
      n: x.seq,
      amount: { minor: BigInt(minor), currency: 'USD' },
      home,
      ...(x.id ? { transfer: { id: x.id, state: x.state, failureCode: x.failure_code ?? UNVERIFIED, endedAt: new Date(x.updated_at) } } : {}),
    };
  });
}

const homeTag = (home: string): string => createHash('sha256').update(home).digest('hex').slice(0, 16);

/** What the leg meets when it cannot be sent as it was decided: a person reads it, and nothing is paid. */
class CannotSend extends Error {}

/**
 * Tops the member's per-diem up with `net`, or goes on with the attempt that is there. Refused, with nothing sent: a load that is not on the
 * per-diem rail, one that is not `pending` (unless an attempt of it still runs or settled), and a `net` that is not above zero and within the load.
 */
export async function topUpPerDiem(deps: PerDiemTopUpDeps, input: PerDiemTopUpInput, now: Date): Promise<TopUpOutcome> {
  const load = await deps.transfers.get(input.load.id);
  if (load?.kind !== 'load' || !load.toPartyId || !(await isPerDiemRail(deps.db, load.id))) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This load is not on the per-diem rail');
  return new TopUp(deps, load, load.toPartyId, await getMarker(deps.db, ENROLMENT_MARKER, load.id), input.net, now).run();
}

/**
 * Drives the load's last attempt to its end for the amount it was decided with, and never starts another: for a load whose payment came back, or whose
 * net cannot be read. `undefined`: nothing was paid and nothing can be, because there is no attempt or the bank refused the last one.
 */
export async function finishTopUp(deps: PerDiemTopUpDeps, input: Pick<Transfer, 'id'>, now: Date): Promise<TopUpOutcome | undefined> {
  const last = (await attemptsOf(deps.db, input.id)).at(-1);
  if (!last || last.transfer?.state === 'failed') return undefined;
  const load = await deps.transfers.get(input.id);
  if (load?.kind !== 'load' || !load.toPartyId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This load is not on the per-diem rail');
  return new TopUp(deps, load, load.toPartyId, await getMarker(deps.db, ENROLMENT_MARKER, load.id), last.amount, now).drive(last);
}

export interface TopUpCase {
  loadId: string;
  transferId?: string;
  attempt: number;
  amount: Money;
  why: string;
}

/**
 * The load's one case: opened, or opened again after `resolved` while the load is still stuck. One that is `dismissed` stays so. A case that is not
 * there at the read is only ever inserted: one that others opened and decided since keeps their decision.
 */
export async function openTopUpCase(tx: SqlClient, c: TopUpCase, now: Date): Promise<void> {
  const dedupeKey = topUpCaseKey(c.loadId);
  const found = (await tx.query<{ status: string }>('select status from ops.case where dedupe_key = $1 for update', [dedupeKey])).rows[0];
  const { transferId, amount, attempt, why, loadId } = c;
  const payload = { loadId, ...(transferId ? { transferId } : {}), attempt, amount: { minor: amount.minor.toString(), currency: amount.currency }, why };
  if (!found) await openCase(tx, { kind: TOPUP_STUCK_CASE, dedupeKey, severity: 'high', now, payload });
  else if (found.status === 'resolved') await reopenableCase(tx, { kind: TOPUP_STUCK_CASE, dedupeKey, severity: 'high', now, payload });
}

class TopUp {
  private readonly d: PerDiemTopUpDeps;
  private readonly load: Transfer;
  private readonly partyId: string;
  private readonly enrolmentId: string | undefined;
  private readonly net: Money;
  private readonly now: Date;
  constructor(d: PerDiemTopUpDeps, load: Transfer, partyId: string, enrolmentId: string | undefined, net: Money, now: Date) {
    this.d = d;
    this.load = load;
    this.partyId = partyId;
    this.enrolmentId = enrolmentId;
    this.net = net;
    this.now = now;
  }

  async run(): Promise<TopUpOutcome> {
    for (let i = 0; i < MAX_TURNS; i++) {
      const attempts = await attemptsOf(this.d.db, this.load.id);
      let last = attempts.at(-1);
      if (last && (last.amount.minor !== this.net.minor || last.amount.currency !== this.net.currency)) return this.otherAmount(last);
      if (!last || last.transfer?.state === 'failed') {
        const turn = await this.sendTurn(attempts.length);
        if (turn === 'moved') continue;
        if ('status' in turn) return turn;
        last = turn;
      }
      const end = await this.drive(last);
      // Rejected by the bank: the next send turn says what follows.
      if (end) return end;
    }
    // Other runs keep moving this load on: the caller comes back to it.
    return { status: 'pending' };
  }

  /** `seen`: the attempts the caller read. `moved`: another run has started one since. */
  private async sendTurn(seen: number): Promise<Attempt | TopUpOutcome | 'moved'> {
    const { net, load, d } = this;
    if (typeof net.minor !== 'bigint' || net.currency !== 'USD' || net.currency !== load.amount.currency || net.minor <= 0n || net.minor > load.amount.minor) {
      throw new DomainError('VALIDATION_FAILED', 'The amount to top up must be above zero and within the load');
    }
    const on = isMemberAccountPort(d.port) && (await d.flags.isOn(PER_DIEM_LOADS_FLAG)) && (await d.flags.isOn(PER_DIEM_FLAG));
    return d.db.transaction(async (tx) => {
      const open = await noneClosed(tx, [this.partyId]);
      const state = (await tx.query<{ state: string }>('select state from ops.transfer where id = $1 for update', [load.id])).rows[0]?.state;
      const attempts = await attemptsOf(tx, load.id);
      const last = attempts.at(-1);
      if (attempts.length !== seen || (last && last.transfer?.state !== 'failed')) return 'moved';
      if (state !== 'pending') throw new DomainError('IDEMPOTENCY_CONFLICT', `Cannot top up from a load that is ${state ?? 'missing'}`);

      const n = seen + 1;
      const held = await this.heldBack(tx, last);
      if (held) return held;
      if (!open) return this.stuck(tx, 'member_closed', n);
      if (!on) return { status: 'waiting' };
      const refs = await this.refs(tx, true);
      if (!refs) return this.stuck(tx, 'missing_ref', n);
      const taken = (await tx.query<{ id: string }>('select id from ops.transfer where idempotency_key = $1', [topUpKey(load.id, n)])).rows[0];
      if (taken) return this.stuck(tx, 'key_conflict', n, taken.id);
      const home = homeTag(refs.fromRef);
      if (!(await putMarker(tx, { kind: SEND_MARKER, subjectId: load.id, seq: n, value: `${net.minor}:${home}` }))) return 'moved';
      return { n, amount: net, home };
    });
  }

  /** Why no attempt may follow `last` now, from its rejection and from what people decided on the case; `undefined` when one may. */
  private async heldBack(tx: SqlClient, last: Attempt | undefined): Promise<TopUpOutcome | undefined> {
    const c = (await tx.query<{ status: string; attempt: string | null; why: string | null }>(`select status, payload->>'attempt' as attempt, payload->>'why' as why from ops.case where dedupe_key = $1`, [topUpCaseKey(this.load.id)])).rows[0];
    const t = last?.transfer;
    const byItself = t?.failureCode === 'INSUFFICIENT_FUNDS' && last!.n < MAX_ATTEMPTS;
    // Only a decision on this very rejection lets the next attempt start: a case resolved for an earlier one, or for another reason, is opened again.
    if (t && !byItself && !(c?.status === 'resolved' && c.attempt === String(last!.n) && c.why === t.failureCode)) return this.stuck(tx, t.failureCode, last!.n, t.id);
    if (c && c.status !== 'resolved') return { status: 'stuck', ...(t ? { transferId: t.id } : {}) };
    if (t && byItself && this.now.getTime() - t.endedAt.getTime() < RETRY_AFTER_MS) return { status: 'waiting', transferId: t.id };
    return undefined;
  }

  /** `net` is not what an earlier attempt was for: nothing is sent. A payment the bank already has is still read to its end. */
  private async otherAmount(last: Attempt): Promise<TopUpOutcome> {
    const { db, provider } = this.d;
    const t = last.transfer;
    const stuck = await this.openStuck('amount_changed', last.n, t?.id);
    if (t?.state === 'settled') return { status: 'settled', transferId: t.id };
    const answered = t?.state === 'submitted' && ((await refOf(db, PAYMENT_REF, t.id, provider)) !== undefined || (await getMarker(db, REJECTION_MARKER, t.id)) !== undefined);
    return (answered && (await this.drive(last))) || stuck;
  }

  /** Runs the attempt's one leg as far as the bank lets it go; `undefined` when the bank rejected it. */
  async drive(a: Attempt): Promise<TopUpOutcome | undefined> {
    const { db, transfers, provider, port, stuckAfterMs } = this.d;
    const key = topUpKey(this.load.id, a.n);
    let told: TopUpOutcome | undefined;
    try {
      const leg = await new PerDiemLeg({
        db, transfers, provider, key, kind: 'topup', memo: legMemo(key), amount: a.amount, toPartyId: this.partyId, now: this.now,
        note: `pdt1:${this.enrolmentId}:${this.load.id}:h=${a.home}`,
        port: async () => {
          if (!isMemberAccountPort(port)) throw new CannotSend('missing_binding');
          return port;
        },
        refs: async () => {
          const refs = await this.refs(db, false);
          if (!refs) throw new CannotSend('missing_ref');
          if (homeTag(refs.fromRef) !== a.home) throw new CannotSend('home_changed');
          return refs;
        },
        admit: async (tx) => {
          const c = (await tx.query<{ status: string }>('select status from ops.case where dedupe_key = $1 for share', [topUpCaseKey(this.load.id)])).rows[0];
          if (c?.status === 'dismissed') throw new CannotSend('dismissed');
          return true;
        },
        refine: (reason) => this.confirmed(reason),
        stuck: async (why, ids) => {
          told = await this.openStuck(why, a.n, ids[0]);
        },
        ...(stuckAfterMs !== undefined ? { stuckAfterMs } : {}),
      }).run();
      if (leg.state === 'rejected') return undefined;
      if (leg.state === 'held') return await this.openStuck('held_by_staff', a.n, leg.transfer.id);
      return { status: leg.state, transferId: leg.transfer.id };
    } catch (e) {
      if (!(e instanceof CannotSend || e instanceof DomainError)) throw e;
      const t = await transfers.byKey(key);
      if (e instanceof CannotSend) return this.openStuck(e.message, a.n, t?.id);
      if (e.code === 'PROVIDER_UNAVAILABLE') return { status: 'pending', ...(t ? { transferId: t.id } : {}) };
      // The leg asked for a person, or it was refused before the bank because the key names another transfer.
      return told ?? this.openStuck('key_conflict', a.n, t?.id);
    }
  }

  /** The home account and the member's per-diem in it. `strict`, for a new attempt: the enrolment is also `verified` or `active`. */
  private async refs(db: SqlClient, strict: boolean): Promise<{ fromRef: string; toRef: string } | undefined> {
    if (!this.enrolmentId) return undefined;
    const m = (await db.query<{ institution_id: string; member_party_id: string | null; status: string }>('select institution_id, member_party_id, status from org.member where id = $1', [this.enrolmentId])).rows[0];
    if (!m || m.member_party_id !== this.partyId || (strict && m.status !== 'verified' && m.status !== 'active')) return undefined;
    const toRef = await perDiemAccountOf(db, this.enrolmentId, this.d.provider);
    const fromRef = await this.d.homeOf(m.institution_id, db);
    return fromRef && toRef ? { fromRef, toRef } : undefined;
  }

  /** `ACCOUNT_FROZEN` and `ACCOUNT_CLOSED` are the member's only when the account says so. */
  private async confirmed(reason: MoveRejection): Promise<string> {
    if (reason === 'INSUFFICIENT_FUNDS') return reason;
    try {
      const ref = this.enrolmentId && (await perDiemAccountOf(this.d.db, this.enrolmentId, this.d.provider));
      const status = ref ? (await this.d.port?.account(ref))?.status : undefined;
      if (status === 'frozen') return 'ACCOUNT_FROZEN';
      if (status === 'closed') return 'ACCOUNT_CLOSED';
    } catch {
      // Unreadable is unconfirmed.
    }
    return UNVERIFIED;
  }

  private openStuck(why: string, n: number, transferId?: string): Promise<TopUpOutcome> {
    return this.d.db.transaction((tx) => this.stuck(tx, why, n, transferId));
  }

  /** `openTopUpCase` for this load; the outcome is the same whether the case was opened now or stood before. */
  private async stuck(tx: SqlClient, why: string, attempt: number, transferId?: string): Promise<TopUpOutcome> {
    await openTopUpCase(tx, { loadId: this.load.id, ...(transferId ? { transferId } : {}), attempt, amount: this.net, why }, this.now);
    return { status: 'stuck', ...(transferId ? { transferId } : {}) };
  }
}
