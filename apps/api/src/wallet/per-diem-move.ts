// The per-diem move workflow (T-1163, REQ-PAY-001, ADR-019 consequence (b), R3): one student-to-student move is TWO legs through the
// institution's home account, composed here and never by the port (T-1159 refuses a one-call member-to-member move):
//   `{id}:out`  the sender's per-diem to the home account            (ops.transfer, kind p2p, fromPartyId = the sender)
//   `{id}:in`   the home account to the recipient's per-diem          (toPartyId = the recipient)
//   `{id}:undo` the compensating leg, the home account back to the sender (toPartyId = the sender), only when `in` was rejected
// Every leg is an `ops.transfer` driven through TransferService (create, submit, then settle or fail; a rejected compensation is held for
// staff) whose idempotency key is `{id}:{leg}`, and that same string is the port key and the memo, so a replay finds its own work and the
// bank's read-back can match the payment. A replay re-runs the same steps: a settled or failed leg is read from its row and makes NO port
// call; a leg left `submitted` asks the port again under the same key (or `moveStatus` once a payment ref is stored).
// This workflow posts NO ledger journal: Zuz's journal follows the bank and never leads it (P2, a later card). Nothing binds or hosts it
// here, and it is off behind `p2p.enabled` AND `wallet.perDiem`, so building it moves no money.
//
// The guard, in order, each step before any row or port call: the workflow id (ASCII, 5 to 120 characters); both flags and a binding that
// passes `isMemberAccountPort` (FEATURE_OFF); the amount (positive USD, `bigint`, within the port's cent range); two different enrolments;
// both enrolments (`org.member`, a party and verified or active, else NOT_FOUND); each side's stored per-diem account and each institution's
// home (none is FEATURE_OFF); one home for both (else 422 VALIDATION_FAILED); two different accounts. A replay whose input differs from the
// stored legs is IDEMPOTENCY_CONFLICT.
// Outcomes: `settled` (both legs), `pending` (a leg is pending at the bank: `waitingOn` names it, nothing later has started), `failed` (the
// recipient's leg was rejected and the compensation settled: the sender is whole), `stuck` (the compensation was rejected: the money stays in
// the home account, the transfer is `pending_hold` and ONE `per_diem_move_stuck` case is open for a person). Errors: a first leg rejected
// INSUFFICIENT_FUNDS is 422 INSUFFICIENT_FUNDS; rejected ACCOUNT_FROZEN or ACCOUNT_CLOSED is FEATURE_OFF naming the status ONLY when `account`
// confirms the student's account has that status (the adapter reads a rejected checking account the same way, T-1161), otherwise the leg is
// failed, a case is opened and the caller gets PROVIDER_UNAVAILABLE (a retry goes under a new workflow id); PROVIDER_UNAVAILABLE leaves the leg
// `submitted` for the replay and is 503, and after `stuckAfterMs` of that, or on any port error that a retry cannot cure, the same case is opened.
// RESUME FIRST: once `{id}:out` exists the workflow is running, and a replay finishes it (completes `in`, or runs `undo`) from the stored legs
// WITHOUT the admission guards: a flag turned off, a student withdrawn, an unlinked account or a missing home after the first leg must never
// strand the sender's money in the home account. Every leg carries `pdm1:{senderEnrolmentId}:{recipientEnrolmentId}` in the transfer note (internal
// ids only), compared with the input on every replay (a different recipient, amount or kind is IDEMPOTENCY_CONFLICT). If a resume needs a ref that
// is gone, the stuck case is opened and the caller gets FEATURE_OFF. A leg that staff released, cancelled or reversed answers `stuck` (a person owns it).
// THE CLAIM: the read of the stored payment ref, the port call and the write of the ref run in ONE transaction that first takes
// `pg_advisory_xact_lock` on the leg key (the T-1162 pattern; the transfer rows are not locked, because TransferService uses its own connection), so
// two processes never both call `move` with no stored ref. The ref is stored for `sent` too, so a crash between the port answer and the settle is
// recovered by `moveStatus`. PGlite runs one transaction at a time, so the lock is proven only on real Postgres (desktop apply).
// Under the claim the leg's row is re-read first (not `submitted`: nobody is called), and a bank rejection is recorded in the same transaction
// (`perdiem_rejection` workflow marker, not an external ref), so a waiter or a replay after a crash before `fail` never asks the bank again. `out` still `created` means nothing was
// sent: it is a new move and every guard applies. The note also carries a digest of the home (`:h=`, no vendor id); a resume that would pay from
// another home, or whose member row is gone or has no party, opens the stuck case (`home_changed`, `cannot_resume`) and pays nothing.
// T-1336 (REQ-WAL-012): a CLOSED member is never paid or debited by a NEW move. The strict admission (a new move only) reads `anyClosed` on both parties
// (plain, no lock, an early exit: 404 `NOT_FOUND`, no transfer row, so fresh workflow ids leave nothing behind). The `{id}:out` leg alone also passes
// `admit` to the leg driver (`noneClosed`, `for share`, under the claim before its first bank call): a refusal fails `out` `MEMBER_CLOSED` with no
// bank call, and `firstLegError` answers it 404 and opens NO case (the default branch would open a `rejection_unexplained` case that blocks the OTHER
// party's closure). `in` and `undo` never get one: they finish a move that already started. A resume never runs the plain read.
// No name, mobile, email, vendor ref or account id is in a memo, error, case payload or log line.
// T-1284: THE CLAIM and everything else that drives ONE leg at the bank (create and conflict check, claim, advance, the stuck test) live in
// per-diem-leg.ts (`PerDiemLeg`); this file keeps the guards, the note, the three-leg composition, the resume rules and the case.
// T-1733 (REQ-PAY-012): `refuseUnsentMove` closes a move that sent nothing, by failing its `out` leg `NOT_SENT` while it is still `created`. A
// run reads that leg as closed: `IDEMPOTENCY_CONFLICT`, no bank call and NO case.
import { createHash } from 'node:crypto';
import { DomainError, type Money } from '@zuz/domain';
import { isMemberAccountPort, type MemberAccountPort, type MoveRejection } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { openCase } from '../ops/cases.ts';
import type { TransferService } from '../transfers/service.ts';
import { PER_DIEM_FLAG, perDiemAccountOf } from './member-accounts.ts';
import { anyClosed, MEMBER_CLOSED, noneClosed } from './member-closed.ts';
import { legMemo as keyMemo, PAYMENT_REF, PerDiemLeg, REJECTION_MARKER, UNVERIFIED, type LegResult } from './per-diem-leg.ts';

// The one-leg driver lives in per-diem-leg.ts (T-1284); these names stay importable from here.
export { PAYMENT_REF, REJECTION_MARKER };

export const MOVE_FLAG = 'p2p.enabled';
export const STUCK_CASE = 'per_diem_move_stuck';
/** The `out` leg's `failureCode` when the move was closed before anything went to the bank (T-1733). */
export const NOT_SENT = 'NOT_SENT';
const closedUnsent = (): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', 'This move was closed before it was sent');
export const MAX_WORKFLOW_ID = 120;
const MIN_WORKFLOW_ID = 5;
const MAX_CENTS = BigInt(Number.MAX_SAFE_INTEGER);

export type MoveLeg = 'out' | 'in' | 'undo';
export const legKey = (workflowId: string, leg: MoveLeg): string => `${workflowId}:${leg}`;
export const stuckCaseKey = (workflowId: string): string => `per-diem-move:${workflowId}`;

/** The workflow id in the memo (the read-back matches on it); a long id is replaced by its digest so the memo stays within 80 characters. */
export const legMemo = (workflowId: string, leg: MoveLeg): string => keyMemo(legKey(workflowId, leg));

export interface PerDiemMoveDeps {
  db: Database;
  flags: FeatureFlags;
  transfers: TransferService;
  /** The funding binding, checked with `isMemberAccountPort`. */
  port: MemberAccountPort | undefined;
  /** The ops.external_ref provider name of the per-diem binding. */
  provider: string;
  /** `perDiemHome(...)` (T-1220): `h:<chapterId>` or `undefined`. */
  homeOf: (institutionId: string, client?: SqlClient) => Promise<string | undefined>;
  /** How long a leg may answer PROVIDER_UNAVAILABLE before a person is asked (default 24 hours). */
  stuckAfterMs?: number;
}

export interface PerDiemMoveInput {
  workflowId: string;
  senderEnrolmentId: string;
  recipientEnrolmentId: string;
  amount: Money;
}

export interface PerDiemMoveOutcome {
  status: 'settled' | 'pending' | 'failed' | 'stuck';
  /** With `pending`: the leg that waits at the bank. */
  waitingOn?: MoveLeg;
  /** The ids of the legs that exist. */
  transfers: { out: string; in?: string; undo?: string };
}

interface Side {
  partyId: string;
  accountRef: string | undefined;
  homeRef: string | undefined;
}

export const NOTE_PREFIX = 'pdm1:';
const HOME_TAG = ':h=';
const MOVE_NOTE = /^pdm1:([^:]+):([^:]+):h=([0-9a-f]{16})$/;

/** The one reader of a move note (T-1321): the two internal enrolment ids and the home tag, or `undefined` when the note is not a move's. */
export function parseMoveNote(note: string | null | undefined): { senderEnrolmentId: string; recipientEnrolmentId: string; homeTag: string } | undefined {
  const m = MOVE_NOTE.exec(note ?? '');
  return m ? { senderEnrolmentId: m[1]!, recipientEnrolmentId: m[2]!, homeTag: m[3]! } : undefined;
}

/** A digest of the home ref: the note holds no vendor id. */
const homeTag = (home: string | undefined): string => createHash('sha256').update(home ?? 'none').digest('hex').slice(0, 16);

export async function runPerDiemMove(deps: PerDiemMoveDeps, input: PerDiemMoveInput, now: Date): Promise<PerDiemMoveOutcome> {
  const { workflowId, amount } = input;
  if (typeof workflowId !== 'string' || workflowId.length < MIN_WORKFLOW_ID || workflowId.length > MAX_WORKFLOW_ID || !/^[A-Za-z0-9._:-]+$/.test(workflowId)) {
    throw new DomainError('VALIDATION_FAILED', 'The workflow id must be 5 to 120 letters, digits or . _ : -');
  }
  if (typeof amount?.minor !== 'bigint' || amount.currency !== 'USD' || amount.minor <= 0n || amount.minor > MAX_CENTS) throw new DomainError('VALIDATION_FAILED', 'The amount must be a positive USD amount');
  if (input.senderEnrolmentId === input.recipientEnrolmentId) throw new DomainError('VALIDATION_FAILED', 'A per-diem cannot send to itself');

  const existing = await deps.transfers.byKey(legKey(workflowId, 'out'));
  // Closed unsent (T-1733): answered before the sides are read, so a member row that is gone opens no `cannot_resume` case.
  if (existing?.state === 'failed' && existing.failureCode === NOT_SENT) throw closedUnsent();
  // Money may have moved once `out` left `created`; until then it is a new move and every admission guard applies (the kill-switch included).
  const running = existing !== undefined && existing.state !== 'created';
  const port = isMemberAccountPort(deps.port) ? deps.port : undefined;
  const base = `${NOTE_PREFIX}${input.senderEnrolmentId}:${input.recipientEnrolmentId}`;
  let sender: Side;
  let recipient: Side;
  let run: Runner;
  let storedHome: string | undefined;
  if (!running) {
    if (!(await deps.flags.isOn(MOVE_FLAG)) || !(await deps.flags.isOn(PER_DIEM_FLAG)) || !port) throw new DomainError('FEATURE_OFF', 'Per-diem moves are not enabled');
    sender = await resolve(deps, input.senderEnrolmentId, true);
    recipient = await resolve(deps, input.recipientEnrolmentId, true);
    if (sender.homeRef !== recipient.homeRef) throw new DomainError('VALIDATION_FAILED', 'Both per-diems must be in the same home');
    if (sender.accountRef === recipient.accountRef) throw new DomainError('VALIDATION_FAILED', 'A per-diem cannot send to itself');
    if (await anyClosed(deps.db, [sender.partyId, recipient.partyId])) throw new DomainError('NOT_FOUND', 'Enrolment not found');
    run = new Runner(deps, port, workflowId, amount, `${base}${HOME_TAG}${homeTag(sender.homeRef)}`, now);
  } else {
    // A running workflow resumes from what is stored: no flag, status, account or home guard (a missing ref is found only if a call needs it).
    const m = parseMoveNote(existing.note);
    if (!m || `${NOTE_PREFIX}${m.senderEnrolmentId}:${m.recipientEnrolmentId}` !== base) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This workflow id was used with different input');
    storedHome = m.homeTag;
    run = new Runner(deps, port, workflowId, amount, existing.note ?? '', now);
    try {
      sender = await resolve(deps, input.senderEnrolmentId, false);
      recipient = await resolve(deps, input.recipientEnrolmentId, false);
    } catch (e) {
      // A deleted member row or a null party: a person reads it; nothing is paid from here.
      if (e instanceof DomainError && e.code === 'NOT_FOUND') throw await run.cannotResume('out');
      throw e;
    }
  }

  const home = sender.homeRef;
  const refs = (leg: MoveLeg, pick: () => [string | undefined, string | undefined]) => async (): Promise<{ fromRef: string; toRef: string }> => {
    // Never pay from a home other than the one the first leg was made against.
    if (storedHome !== undefined && homeTag(home) !== storedHome) throw await run.cannotResume(leg, 'home_changed');
    const [fromRef, toRef] = pick();
    if (!fromRef || !toRef) throw await run.cannotResume(leg);
    return { fromRef, toRef };
  };

  // Leg 1: the sender's per-diem to the home account. Bank first: nothing else starts until it is sent.
  const admit = (tx: SqlClient): Promise<boolean> => noneClosed(tx, [sender.partyId, recipient.partyId]);
  const out = await run.leg('out', { fromPartyId: sender.partyId, refs: refs('out', () => [sender.accountRef, home]), admit }, (reason) => run.explainFirstRejection(reason, sender.accountRef));
  if (out.state === 'rejected') throw await run.firstLegError(out.reason);
  if (out.state === 'pending') return run.outcome('pending', out.transfer.id, 'out');
  if (out.state === 'held') return run.stuck('out', out.transfer.id);

  // Leg 2: the home account to the recipient's per-diem.
  const inn = await run.leg('in', { toPartyId: recipient.partyId, refs: refs('in', () => [home, recipient.accountRef]) });
  if (inn.state === 'settled') return run.outcome('settled', out.transfer.id, undefined, inn.transfer.id);
  if (inn.state === 'pending') return run.outcome('pending', out.transfer.id, 'in', inn.transfer.id);
  if (inn.state === 'held') return run.stuck('in', out.transfer.id, inn.transfer.id);

  // The recipient's leg was rejected: the money sits in the home account, so it goes back to the sender, never half done.
  const undo = await run.leg('undo', { toPartyId: sender.partyId, refs: refs('undo', () => [home, sender.accountRef]) }, undefined, true);
  if (undo.state === 'settled') return run.outcome('failed', out.transfer.id, undefined, inn.transfer.id, undo.transfer.id);
  if (undo.state === 'pending') return run.outcome('pending', out.transfer.id, 'undo', inn.transfer.id, undo.transfer.id);
  return run.stuck('undo', out.transfer.id, inn.transfer.id, undo.transfer.id, 'compensation_rejected');
}

/** What closing an unsent move needs, every value from the send's own row. */
export interface UnsentMove {
  workflowId: string;
  fromPartyId: string;
  senderEnrolmentId: string;
  recipientEnrolmentId: string;
  amount: Money;
}

/**
 * Closes a move that sent nothing (T-1733): makes the `out` leg if it is missing and fails it `NOT_SENT`, only while it is `created` under its
 * row lock. A run submits a leg under that same lock before it claims it, so one of the two wins: after `true` no bank call for this move was or
 * ever will be made; `false` means the leg is past `created` (at the bank, or ended) and nothing changed. It reads no enrolment, account, home or
 * flag. Anything but that refusal is thrown, and the caller has ended nothing.
 */
export async function refuseUnsentMove(deps: Pick<PerDiemMoveDeps, 'transfers'>, move: UnsentMove, now: Date): Promise<boolean> {
  // A leg made here names no home, so no run's note equals it: left `created` by a crash, it can still never be sent.
  const note = `${NOTE_PREFIX}${move.senderEnrolmentId}:${move.recipientEnrolmentId}${HOME_TAG}${homeTag(undefined)}`;
  const out = await deps.transfers.create({ idempotencyKey: legKey(move.workflowId, 'out'), kind: 'p2p', fromPartyId: move.fromPartyId, amount: move.amount, note }, now);
  const moved = new Error('the leg is past created');
  try {
    await deps.transfers.apply(out.id, 'fail', now, {
      failureCode: NOT_SENT,
      reason: 'closed before it was sent',
      guard: async (_tx, current) => {
        if (current.state !== 'created') throw moved;
      },
    });
  } catch (e) {
    if (e === moved) return false;
    throw e;
  }
  return true;
}

/** `strict`: the admission guards of a new move. Not strict: only what a resume cannot do without (the party); refs may be missing. */
async function resolve(deps: PerDiemMoveDeps, enrolmentId: string, strict: boolean): Promise<Side> {
  const m = (await deps.db.query<{ institution_id: string; member_party_id: string | null; status: string }>('select institution_id, member_party_id, status from org.member where id = $1', [enrolmentId])).rows[0];
  if (!m || !m.member_party_id || (strict && m.status !== 'verified' && m.status !== 'active')) throw new DomainError('NOT_FOUND', 'Enrolment not found');
  const accountRef = await perDiemAccountOf(deps.db, enrolmentId, deps.provider);
  if (strict && !accountRef) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not available for this member');
  const homeRef = await deps.homeOf(m.institution_id);
  if (strict && !homeRef) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not available for this institution');
  return { partyId: m.member_party_id, accountRef, homeRef };
}

interface LegSpec {
  fromPartyId?: string;
  toPartyId?: string;
  /** Resolved only when a port call is needed. */
  refs: () => Promise<{ fromRef: string; toRef: string }>;
  /** The `out` leg only (T-1336): see `PerDiemLegSpec.admit`. */
  admit?: (tx: SqlClient) => Promise<boolean>;
}

class Runner {
  private readonly d: PerDiemMoveDeps;
  private readonly port: MemberAccountPort | undefined;
  private readonly workflowId: string;
  private readonly amount: Money;
  private readonly note: string;
  private readonly now: Date;
  constructor(d: PerDiemMoveDeps, port: MemberAccountPort | undefined, workflowId: string, amount: Money, note: string, now: Date) {
    this.d = d;
    this.port = port;
    this.workflowId = workflowId;
    this.amount = amount;
    this.note = note;
    this.now = now;
  }

  outcome(status: PerDiemMoveOutcome['status'], out: string, waitingOn?: MoveLeg, inn?: string, undo?: string): PerDiemMoveOutcome {
    return { status, ...(waitingOn ? { waitingOn } : {}), transfers: { out, ...(inn ? { in: inn } : {}), ...(undo ? { undo } : {}) } };
  }

  /** A leg a person owns (held, released, cancelled or reversed by staff, or a rejected compensation): the case is opened once and the answer is `stuck`. */
  async stuck(leg: MoveLeg, out: string, inn?: string, undo?: string, why = 'held_by_staff'): Promise<PerDiemMoveOutcome> {
    await this.openStuckCase(why, leg, [out, ...(inn ? [inn] : []), ...(undo ? [undo] : [])]);
    return this.outcome('stuck', out, undefined, inn, undo);
  }

  /** A resume that needs a ref which is gone: a person reads it; the caller is told only that moves are off. */
  async cannotResume(leg: MoveLeg, why = 'cannot_resume'): Promise<DomainError> {
    const found = await Promise.all((['out', 'in', 'undo'] as const).map((l) => this.d.transfers.byKey(legKey(this.workflowId, l))));
    await this.openStuckCase(why, leg, found.flatMap((t) => (t ? [t.id] : [])));
    return new DomainError('FEATURE_OFF', 'Per-diem moves are not available right now');
  }

  /** Drives one leg as far as the bank lets it go (the driver is `PerDiemLeg`). `refine` turns a first rejection into the failure code stored with the transfer. */
  async leg(leg: MoveLeg, spec: LegSpec, refine?: (reason: MoveRejection) => Promise<string>, holdOnRejection = false): Promise<LegResult> {
    const key = legKey(this.workflowId, leg);
    return new PerDiemLeg({
      db: this.d.db,
      transfers: this.d.transfers,
      provider: this.d.provider,
      port: async () => this.port ?? (await this.noPort(leg)),
      key,
      kind: 'p2p',
      memo: legMemo(this.workflowId, leg),
      note: this.note,
      amount: this.amount,
      ...(spec.fromPartyId ? { fromPartyId: spec.fromPartyId } : {}),
      ...(spec.toPartyId ? { toPartyId: spec.toPartyId } : {}),
      refs: spec.refs,
      ...(spec.admit ? { admit: spec.admit } : {}),
      ...(refine ? { refine } : {}),
      holdOnRejection,
      stuck: (why, transferIds) => this.openStuckCase(why, leg, transferIds),
      now: this.now,
      ...(this.d.stuckAfterMs !== undefined ? { stuckAfterMs: this.d.stuckAfterMs } : {}),
    }).run();
  }

  private async noPort(leg: MoveLeg): Promise<never> {
    throw await this.cannotResume(leg);
  }

  /** `ACCOUNT_FROZEN` and `ACCOUNT_CLOSED` are the student's only when the account says so (the adapter cannot tell it from the checking account). */
  async explainFirstRejection(reason: MoveRejection, accountRef: string | undefined): Promise<string> {
    if (reason === 'INSUFFICIENT_FUNDS') return reason;
    try {
      const v = accountRef && this.port ? await this.port.account(accountRef) : undefined;
      if (v?.status === 'frozen') return 'ACCOUNT_FROZEN';
      if (v?.status === 'closed') return 'ACCOUNT_CLOSED';
    } catch {
      // Unreadable is unconfirmed: the student is told nothing about their account.
    }
    return UNVERIFIED;
  }

  async firstLegError(code: string): Promise<DomainError> {
    // T-1336: first, and with no case: no bank call was made and nothing is stuck (the default branch below would block the other party's closure).
    if (code === MEMBER_CLOSED) return new DomainError('NOT_FOUND', 'Enrolment not found');
    // T-1733: the same for a move closed unsent while this run was already past its first read.
    if (code === NOT_SENT) return closedUnsent();
    if (code === 'INSUFFICIENT_FUNDS') return new DomainError('INSUFFICIENT_FUNDS', 'There is not enough money in the per-diem account');
    if (code === 'ACCOUNT_FROZEN') return new DomainError('FEATURE_OFF', 'Your per-diem account is frozen');
    if (code === 'ACCOUNT_CLOSED') return new DomainError('FEATURE_OFF', 'Your per-diem account is closed');
    const out = await this.d.transfers.byKey(legKey(this.workflowId, 'out'));
    await this.openStuckCase('rejection_unexplained', 'out', out ? [out.id] : []);
    return new DomainError('PROVIDER_UNAVAILABLE', 'The move could not be completed right now. Please try again later.');
  }

  async openStuckCase(why: string, leg: MoveLeg, transferIds: string[]): Promise<void> {
    await openCase(this.d.db, {
      kind: STUCK_CASE,
      dedupeKey: stuckCaseKey(this.workflowId),
      severity: 'high',
      payload: { workflowId: this.workflowId, why, leg, transferIds, amount: { minor: this.amount.minor.toString(), currency: this.amount.currency } },
      now: this.now,
    });
  }
}
