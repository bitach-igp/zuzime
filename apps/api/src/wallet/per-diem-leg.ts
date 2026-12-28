// The one-leg bank driver of the per-diem workflows (T-1284, lifted unchanged from the move workflow of T-1163, REQ-PAY-001): drives ONE
// `ops.transfer` through TransferService (create, submit, then settle, fail or hold) against the MemberAccountPort, bank first. The caller
// composes legs and owns the guards, the note format, the case kind and the dedupe key (the `stuck` callback); this module owns what one leg does:
//  - `transfers.create` under the leg key, then a conflict check on kind, note, amount and parties (a replay with different input is IDEMPOTENCY_CONFLICT);
//  - `classify`: a leg whose row already says where it ended (or that a person owns) makes NO port call;
//  - THE CLAIM: the read of the stored payment ref, the port call and the write of the ref run in ONE transaction that first takes
//    `pg_advisory_xact_lock` on the leg key (the transfer rows are not locked, because TransferService uses its own connection), so two processes
//    never both call `move` with no stored ref. The leg's row is re-read under the lock (not `submitted`: nobody is called), the ref is stored for
//    `sent` too (a crash before the settle is recovered by `moveStatus`), and a bank rejection is recorded in the same transaction
//    (`perdiem_rejection` workflow marker) so a waiter or a replay never asks the bank again. PGlite runs one transaction at a time, so the lock
//    is proven only on real Postgres (desktop apply);
//  - the claim transaction may sit idle for the whole bank call (`allowBankCall`), and a claim that loses its connection rejects the leg as
//    DatabaseUnavailableError (pg.ts): the bank may have been asked, so the replay under the same key reads or repeats that key (T-1905);
//  - ADMIT (T-1336, REQ-WAL-012): a caller may pass `admit(tx)`, run under the claim immediately before this leg's FIRST `port.move` (the leg is
//    `submitted` and no payment ref and no rejection marker is stored). False makes no port call: the leg is failed `MEMBER_CLOSED` directly
//    (neither `refine` nor `holdOnRejection`, both of which can ask the bank) and a replay reads that failed row through `classify`. With a
//    payment ref or a rejection marker stored `admit` is never asked: a leg already at the bank always resumes. Why failing is safe: `admit`
//    holds `for share` on the members' user rows until the outcome is written. A bank call for this key could only have been made under an
//    earlier claim whose `admit` passed, and T-1335's closure (`for update` on the same rows) then saw this leg `submitted` (or its ref) and blocked.
//    So `closed` read here means no bank call for this key ever happened. Lock order: the leg's advisory lock, then the user rows `for share`,
//    taken last; nothing is taken while they are held. PGlite cannot run two transactions at once, so the lock is proven only on real Postgres.
//  - `advance`: one transfer event, tolerant of a concurrent move;
//  - the stuck case: `pending`, or PROVIDER_UNAVAILABLE, for `stuckAfterMs` calls the caller's `stuck` callback; so does any port error a retry cannot cure.
// The port key is the leg key, and the memo is supplied by the caller (80 characters at most; `legMemo` makes one). No name, mobile, email,
// vendor ref or account id is in a memo, error or case payload.
import { createHash } from 'node:crypto';
import { DomainError, type Money } from '@zuz/domain';
import { MemberAccountError, type MemberAccountPort, type MoveRejection } from '@zuz/ports';
import { allowBankCall, DatabaseUnavailableError, isPgError, PG, type Database, type SqlClient } from '../db.ts';
import { linkRef, refOf } from '../ops/external-ref.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import { MEMBER_CLOSED } from './member-closed.ts';
import type { Transfer, TransferService } from '../transfers/service.ts';
import type { TransferEvent } from '../transfers/state-machine.ts';

/** The leg lock on a transfer key: the one place its prefix is spelled; the claim of a bank call and the resume worker's `not_sent` write both take it. */
export const lockLeg = async (tx: SqlClient, key: string): Promise<void> => {
  await tx.query(`select pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [`per-diem-move:${key}`]);
};

export const PAYMENT_REF = 'perdiem_payment';
export const REJECTION_MARKER = 'perdiem_rejection';
export const UNVERIFIED = 'REJECTED_UNVERIFIED';
export const MAX_MEMO = 80;
export const DEFAULT_STUCK_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * The leg key in the memo (the bank's read-back matches on it). A key over 80 characters is replaced by a digest of everything before its last
 * `:` so the memo stays within 80 characters and legs of one workflow stay distinguishable (the part after the last `:` is kept).
 */
export function legMemo(key: string): string {
  if (key.length <= MAX_MEMO) return key;
  const i = key.lastIndexOf(':');
  const head = i < 0 ? key : key.slice(0, i);
  const tail = i < 0 ? '' : key.slice(i);
  // A tail too long to leave 16 hex digits (a real allowance key ends in a 37-character party id: 40 digits fit) is folded into the digest.
  const room = MAX_MEMO - 3 - tail.length;
  if (room < 16) return `pd-${createHash('sha256').update(key).digest('hex').slice(0, MAX_MEMO - 3)}`;
  return `pd-${createHash('sha256').update(head).digest('hex').slice(0, Math.min(48, room))}${tail}`;
}

export type LegResult =
  | { state: 'settled'; transfer: Transfer }
  | { state: 'pending'; transfer: Transfer }
  | { state: 'held'; transfer: Transfer }
  | { state: 'rejected'; transfer: Transfer; reason: string };

/** A leg whose row already says where it ended (or that a person owns): no bank call. `undefined`: it still needs the bank. */
export function classify(t: Transfer): LegResult | undefined {
  if (t.state === 'settled') return { state: 'settled', transfer: t };
  if (t.state === 'failed') return { state: 'rejected', transfer: t, reason: t.failureCode ?? UNVERIFIED };
  if (t.state !== 'created' && t.state !== 'submitted') return { state: 'held', transfer: t };
  return undefined;
}

export interface PerDiemLegSpec {
  db: Database;
  transfers: TransferService;
  /** The ops.external_ref provider name of the per-diem binding. */
  provider: string;
  /** The bank binding; called only when a port call is needed, after `refs`. May throw (a binding that is gone). */
  port: () => Promise<MemberAccountPort>;
  /** The transfer's idempotency key, and the key of the port call. */
  key: string;
  kind: 'p2p' | 'allowance' | 'topup';
  /** At most 80 characters (see `legMemo`). */
  memo: string;
  note: string;
  amount: Money;
  fromPartyId?: string;
  toPartyId?: string;
  /** Resolved only when a port call is needed (no payment ref and no rejection marker stored yet). */
  refs: () => Promise<{ fromRef: string; toRef: string }>;
  /** T-1336: run under the claim before this leg's first `port.move` (see ADMIT above); false refuses the leg `MEMBER_CLOSED` with no bank call. */
  admit?: (tx: SqlClient) => Promise<boolean>;
  /** Turns a first rejection into the failure code stored with the transfer. */
  refine?: (reason: MoveRejection) => Promise<string>;
  /** A rejection puts the transfer on hold for staff instead of failing it. */
  holdOnRejection?: boolean;
  /** Opens the caller's case (its kind and dedupe key); `why` is `pending_at_bank`, `provider_unavailable` or `port_refused`. */
  stuck: (why: string, transferIds: string[]) => Promise<void>;
  now: Date;
  /** How long a leg may stay pending or answer PROVIDER_UNAVAILABLE before `stuck` is called (default 24 hours). */
  stuckAfterMs?: number;
}

export class PerDiemLeg {
  private readonly s: PerDiemLegSpec;
  constructor(spec: PerDiemLegSpec) {
    this.s = spec;
  }

  /** Drives the leg as far as the bank lets it go. */
  async run(): Promise<LegResult> {
    const { transfers, provider, db, key, kind, note, amount, fromPartyId, toPartyId } = this.s;
    let t = await transfers.create({ idempotencyKey: key, kind, ...(fromPartyId ? { fromPartyId } : {}), ...(toPartyId ? { toPartyId } : {}), amount, note }, this.s.now);
    if (t.kind !== kind || t.note !== note || t.amount.minor !== amount.minor || t.amount.currency !== amount.currency || t.fromPartyId !== fromPartyId || t.toPartyId !== toPartyId) {
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'This workflow id was used with different input');
    }
    const done = classify(t);
    if (done) return done;
    if (t.state === 'created') t = await this.advance(t, 'submit');
    const after = classify(t);
    if (after) return after;

    let status: 'sent' | 'pending' | 'rejected';
    let reason: MoveRejection | undefined;
    try {
      // Resolved outside the claim (it reads through the pool), and only when no payment ref is stored yet.
      const answered = (await refOf(db, PAYMENT_REF, t.id, provider)) !== undefined || (await getMarker(db, REJECTION_MARKER, t.id)) !== undefined;
      const refs = answered ? undefined : await this.s.refs();
      const port = await this.s.port();
      const memo = this.s.memo;
      const answer = await db.transaction(async (tx): Promise<{ done: true } | { refused: true } | { done: false; status: 'sent' | 'pending' | 'rejected'; reason: MoveRejection | undefined }> => {
        // The claim stays open, idle, for as long as the bank call takes.
        await allowBankCall(tx);
        // A wait for another run of this leg that the statement timeout cuts off is retryable: nothing was asked of the bank here.
        await lockLeg(tx, key).catch((e: unknown) => {
          throw isPgError(e, PG.QUERY_CANCELED) ? new DatabaseUnavailableError(e) : e;
        });
        // Re-read under the claim: a run that waited for the lock finds the first run's work and calls nobody.
        const cur = (await tx.query<{ state: string }>('select state from ops.transfer where id = $1', [t.id])).rows[0];
        if (!cur || cur.state !== 'submitted') return { done: true as const };
        const paymentRef = await refOf(tx, PAYMENT_REF, t.id, provider);
        if (paymentRef) {
          const v = await port.moveStatus(paymentRef);
          return { done: false as const, status: v.status, reason: v.reason };
        }
        const rejected = await getMarker(tx, REJECTION_MARKER, t.id);
        if (rejected) return { done: false as const, status: 'rejected' as const, reason: rejected as MoveRejection };
        if (!refs) throw new MemberAccountError('UNKNOWN_ACCOUNT', 'The payment ref is gone');
        // The last lock of this transaction (T-1336): nothing is taken between here and the bank call.
        if (this.s.admit && !(await this.s.admit(tx))) return { refused: true as const };
        const r = await port.move({ fromRef: refs.fromRef, toRef: refs.toRef, amount, memo }, key);
        if (r.status === 'rejected') {
          // Recorded in the same transaction, so a waiter (or a replay after a crash before `fail`) never asks the bank again.
          await putMarker(tx, { kind: REJECTION_MARKER, subjectId: t.id, value: r.reason });
          return { done: false as const, status: 'rejected' as const, reason: r.reason };
        }
        await linkRef(tx, { entityType: PAYMENT_REF, entityId: t.id, provider, externalId: r.paymentRef });
        return { done: false as const, status: r.status, reason: undefined };
      });
      if ('refused' in answer) return { state: 'rejected', transfer: await this.advance(t, 'fail', { failureCode: MEMBER_CLOSED, reason: 'member closed' }), reason: MEMBER_CLOSED };
      if (answer.done) {
        const fresh = await transfers.get(t.id);
        const r = fresh ? classify(fresh) : undefined;
        if (r) return r;
        throw new DomainError('IDEMPOTENCY_CONFLICT', 'This move is in a state that cannot continue');
      }
      status = answer.status;
      reason = answer.reason;
    } catch (e) {
      throw await this.portError(e, t);
    }

    if (status === 'sent') return { state: 'settled', transfer: await this.advance(t, 'settle') };
    if (status === 'pending') {
      if (this.stuckFor(t)) await this.s.stuck('pending_at_bank', [t.id]);
      return { state: 'pending', transfer: t };
    }
    const code = reason && this.s.refine ? await this.s.refine(reason) : (reason ?? UNVERIFIED);
    if (this.s.holdOnRejection) return { state: 'held', transfer: await this.advance(t, 'hold', { failureCode: code, reason: 'compensating leg rejected' }) };
    return { state: 'rejected', transfer: await this.advance(t, 'fail', { failureCode: code, reason: 'rejected by the bank' }), reason: code };
  }

  private stuckFor(t: Transfer): boolean {
    return this.s.now.getTime() - new Date(t.createdAt).getTime() >= (this.s.stuckAfterMs ?? DEFAULT_STUCK_AFTER_MS);
  }

  /** The leg stays as it is; the replay (or a person) goes on from there. */
  private async portError(e: unknown, t: Transfer): Promise<unknown> {
    if (!(e instanceof MemberAccountError)) return e;
    if (e.code === 'PROVIDER_UNAVAILABLE') {
      if (this.stuckFor(t)) await this.s.stuck('provider_unavailable', [t.id]);
      return new DomainError('PROVIDER_UNAVAILABLE', 'Per-diem moves are unavailable right now. Please try again later.');
    }
    // A key the bank will not answer, or an input it refuses: no retry under a new key without a person reading the vendor first.
    await this.s.stuck('port_refused', [t.id]);
    if (e.code === 'VALIDATION_FAILED') return new DomainError('VALIDATION_FAILED', 'The move was not accepted');
    if (e.code === 'UNKNOWN_ACCOUNT') return new DomainError('NOT_FOUND', 'Per-diem account not found');
    return new DomainError('IDEMPOTENCY_CONFLICT', 'The move could not be completed for this workflow id');
  }

  /** One event; if another process moved the row first, the row as it now is. */
  private async advance(t: Transfer, event: TransferEvent, extra: { failureCode?: string; reason?: string } = {}): Promise<Transfer> {
    try {
      return await this.s.transfers.apply(t.id, event, this.s.now, extra);
    } catch (e) {
      if (e instanceof DomainError && e.code === 'IDEMPOTENCY_CONFLICT') {
        const cur = await this.s.transfers.get(t.id);
        if (cur && cur.state !== t.state) return cur;
      }
      throw e;
    }
  }
}
