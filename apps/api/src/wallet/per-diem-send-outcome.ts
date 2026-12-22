// Where a per-diem send stands and how it ends (T-1733, REQ-PAY-001, REQ-PAY-012). The send's row says what the member asked for; the legs in
// `ops.transfer` are the only record of money, so an end the legs show is the answer whatever the row or a case says. A leg counts only when it
// is the leg this send's move writes: kind `p2p`, that leg's parties, the send's amount, and the `out` leg's note naming the send's two
// enrolments. A send is recorded `failed` or `cancelled` only when nothing can still reach the bank: from `held` (a move runs only after `held` to
// `started` has committed), or from legs that ended (a `started` send that sent nothing is closed first by `refuseUnsentMove`, per-diem-move.ts).
// Nothing here calls the bank or changes a leg, and nothing here ends a send on an error: a database that does not answer is thrown to the caller.
// LOCK ORDER of an end: the send's row, then the plan's usage row (and no other send's row, limit lock or wallet).
import { DomainError } from '@zuz/domain';
import type { Database, SqlClient } from '../db.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import type { P2pLimitService } from '../p2p/limits.ts';
import { usageKey } from '../p2p/send.ts';
import type { TransferState } from '../transfers/state-machine.ts';
import { RESUME_BLOCKED_CASE, resumeBlockedKey } from './per-diem-move-resume.ts';
import { legKey, parseMoveNote, STUCK_CASE, stuckCaseKey, type MoveLeg } from './per-diem-move.ts';
import { lockSend, moveSend, sendById, type PerDiemSend } from './per-diem-send-store.ts';

export type SendStandingState = 'held' | 'pending' | 'in_review' | 'settled' | 'returned' | 'failed' | 'cancelled';
export type SendFailureCode = 'INSUFFICIENT_FUNDS' | 'SENDER_ACCOUNT_UNAVAILABLE' | 'RECIPIENT_UNAVAILABLE' | 'NOT_SENT';

/** What a member may be told: no leg, workflow id, bank reference, note or case. */
export interface SendStanding {
  state: SendStandingState;
  /** With `failed` only. */
  failureCode?: SendFailureCode;
}

export interface SendOutcomeDeps {
  db: Database;
  limits: Pick<P2pLimitService, 'giveBack'>;
}

/** `ops.workflow_marker` kind of a send whose end the sender was already told (T-1901 sends no notice for it); subject: the send's id. */
export const SEND_NOTICE_MARKER = 'perdiem_send_notice';

/** The first leg's stored code, or a row's, as the closed set a member reads. */
export function failureCodeOf(code: string | undefined): SendFailureCode {
  switch (code) {
    case 'INSUFFICIENT_FUNDS':
      return 'INSUFFICIENT_FUNDS';
    // Stored only when the sender's own account confirms the status (`explainFirstRejection`).
    case 'ACCOUNT_FROZEN':
    case 'ACCOUNT_CLOSED':
    case 'SENDER_ACCOUNT_UNAVAILABLE':
      return 'SENDER_ACCOUNT_UNAVAILABLE';
    case 'MEMBER_CLOSED':
    case 'RECIPIENT_UNAVAILABLE':
      return 'RECIPIENT_UNAVAILABLE';
    default:
      return 'NOT_SENT';
  }
}

interface LegRow {
  key: string;
  kind: string;
  from_party_id: string | null;
  to_party_id: string | null;
  amount_minor: string;
  currency: string;
  state: TransferState;
  failure_code: string | null;
  note: string | null;
}

interface Legs {
  /** The legs that are this send's. */
  own: Partial<Record<MoveLeg, LegRow>>;
  /** A row under one of the keys that is not. */
  foreign: boolean;
}

/** One statement, so the three legs are one snapshot. */
async function legsOf(db: SqlClient, send: PerDiemSend): Promise<Legs> {
  const keys = (['out', 'in', 'undo'] as const).map((leg) => legKey(send.workflowId, leg));
  const r = await db.query<LegRow>(
    `select idempotency_key as key, kind::text as kind, from_party_id, to_party_id, amount_minor::text as amount_minor, currency::text as currency, state::text as state, failure_code, note
       from ops.transfer where idempotency_key = any($1::text[])`,
    [keys],
  );
  const byKey = new Map(r.rows.map((row) => [row.key, row]));
  const [out, inn, undo] = keys.map((k) => byKey.get(k));
  const is = (row: LegRow, from: string | null, to: string | null): boolean =>
    row.kind === 'p2p' && row.from_party_id === from && row.to_party_id === to && BigInt(row.amount_minor) === send.amount.minor && row.currency === send.amount.currency;
  const note = parseMoveNote(out?.note);
  const ownOut = out && is(out, send.fromPartyId, null) && note?.senderEnrolmentId === send.senderEnrolmentId && note.recipientEnrolmentId === send.recipientEnrolmentId ? out : undefined;
  const sibling = (row: LegRow | undefined, to: string): LegRow | undefined => (row && ownOut && row.note === ownOut.note && is(row, null, to) ? row : undefined);
  const ownIn = sibling(inn, send.toPartyId);
  const ownUndo = sibling(undo, send.fromPartyId);
  return {
    own: { ...(ownOut ? { out: ownOut } : {}), ...(ownIn ? { in: ownIn } : {}), ...(ownUndo ? { undo: ownUndo } : {}) },
    foreign: (!!out && !ownOut) || (!!inn && !ownIn) || (!!undo && !ownUndo),
  };
}

/** The end the legs show, if they show one. */
function endOfLegs({ out, in: inn, undo }: Legs['own']): SendStanding | undefined {
  if (out?.state === 'failed') return { state: 'failed', failureCode: failureCodeOf(out.failure_code ?? undefined) };
  if (out?.state !== 'settled') return undefined;
  if (inn?.state === 'settled') return { state: 'settled' };
  if (inn?.state === 'failed' && undo?.state === 'settled') return { state: 'returned' };
  return undefined;
}

/** A leg a person owns: held, released, cancelled or reversed by staff, or a compensation that failed. */
function legInReview({ own, foreign }: Legs): boolean {
  const owned = Object.values(own).some((l) => l.state === 'pending_hold' || l.state === 'pending' || l.state === 'cancelled' || l.state === 'reversed');
  return foreign || owned || own.undo?.state === 'failed';
}

async function caseOpen(db: SqlClient, workflowId: string): Promise<boolean> {
  const r = await db.query(`select 1 from ops.case where dedupe_key = any($1::text[]) and kind = any($2::text[]) and status in ('open', 'investigating') limit 1`, [
    [stuckCaseKey(workflowId), resumeBlockedKey(workflowId, '')],
    [STUCK_CASE, RESUME_BLOCKED_CASE],
  ]);
  return r.rows.length > 0;
}

async function standingOf(db: SqlClient, send: PerDiemSend): Promise<SendStanding> {
  const legs = await legsOf(db, send);
  const end = endOfLegs(legs.own);
  if (end) return end;
  const noLeg = !legs.foreign && Object.keys(legs.own).length === 0;
  if (send.state === 'held' && noLeg) return { state: 'held' };
  if (send.state === 'cancelled' && noLeg) return { state: 'cancelled' };
  if (send.state === 'failed' && noLeg) return { state: 'failed', failureCode: failureCodeOf(send.failureCode) };
  // A row that says more than its legs (a leg reversed after the end was recorded) is a person's to read.
  if (send.state !== 'started' || legInReview(legs) || (await caseOpen(db, send.workflowId))) return { state: 'in_review' };
  return { state: 'pending' };
}

/** The state a member sees, from the row as it is now and the legs. The caller has already decided the member may see this send. */
export async function readSend(db: SqlClient, send: Pick<PerDiemSend, 'id'>): Promise<SendStanding> {
  const row = await sendById(db, send.id);
  if (!row) throw new DomainError('NOT_FOUND', 'Send not found');
  return standingOf(db, row);
}

/**
 * Records the end of a `started` send whose legs ended, once: the row moves and, for `failed` and `returned`, the plan usage goes back, in one
 * transaction. Answers what this call recorded, and nothing when it recorded nothing. `answered`: the caller is telling the sender now.
 */
export async function finishSend(deps: SendOutcomeDeps, sendId: string, now: Date, opts: { answered?: boolean } = {}): Promise<SendStanding | undefined> {
  return deps.db.transaction(async (tx) => {
    const send = await lockSend(tx, sendId);
    if (!send || send.state !== 'started') return undefined;
    const end = endOfLegs((await legsOf(tx, send)).own);
    if (!end || (end.state !== 'settled' && end.state !== 'returned' && end.state !== 'failed')) return undefined;
    await moveSend(tx, send.id, 'started', end.state, { now, ...(end.failureCode ? { failureCode: end.failureCode } : {}) });
    if (end.state !== 'settled') await deps.limits.giveBack(usageKey(send.workflowId), tx);
    if (opts.answered) await putMarker(tx, { kind: SEND_NOTICE_MARKER, subjectId: send.id, value: 'answered' });
    return end;
  });
}

/**
 * The one way a `held` send ends without a move: `cancelled` (by the member, or for a recovery hold) or `failed` (`NOT_SENT`), with the plan usage
 * given back, in one transaction. True iff this call ended it. With `tx` it runs on the caller's transaction, which a throw must roll back.
 */
export async function endHeldSend(
  deps: SendOutcomeDeps,
  sendId: string,
  to: 'cancelled' | 'failed',
  code: 'RECOVERY_HOLD' | 'NOT_SENT' | undefined,
  now: Date,
  tx?: SqlClient,
): Promise<boolean> {
  const end = async (c: SqlClient): Promise<boolean> => {
    const send = await lockSend(c, sendId);
    if (!send || send.state !== 'held') return false;
    await moveSend(c, send.id, 'held', to, { now, ...(code ? { failureCode: code } : {}) });
    await deps.limits.giveBack(usageKey(send.workflowId), c);
    return true;
  };
  return tx ? end(tx) : deps.db.transaction(end);
}
