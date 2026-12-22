// The release of held per-diem sends (T-1736, REQ-PAY-003, REQ-AUTH-003): a send whose hold has ended moves to `started` and its one move runs.
//
// Directly before each release and again directly before the move, `mayStart` is read, and nothing goes to the bank on any answer but `ok`. A send
// due more than `SEND_LATE_MS` ago is ended unsent whatever it would answer. With a flag off or no binding nothing is released, and late sends are
// still ended. No lock and no transaction is held over `mayStart` or a bank call: the release is one conditional update, so two passes, or a pass
// and the member's cancel, have one winner.
//
// A row that throws is counted and the pass goes on; a database that does not answer ends nothing. Counts only in the result. A `started` send
// whose move did not finish here is not read again by this pass (T-1926), and nothing hosts it yet.
import { DomainError } from '@zuz/domain';
import { isMemberAccountPort } from '@zuz/ports';
import type { P2pLimitService } from '../p2p/limits.ts';
import { PER_DIEM_FLAG } from './member-accounts.ts';
import { MOVE_FLAG, refuseUnsentMove, runPerDiemMove, type PerDiemMoveDeps } from './per-diem-move.ts';
import { endHeldSend, finishSend } from './per-diem-send-outcome.ts';
import { dueHeldSends, moveSend, type PerDiemSend, type SendCursor, type SendPage } from './per-diem-send-store.ts';
import type { PerDiemSendService } from './per-diem-send.ts';

/** How many held sends one pass reads. ASSUMED. */
export const SEND_SWEEP_LIMIT = 20;
/** A send due longer ago than this is never started. ASSUMED. */
export const SEND_LATE_MS = 24 * 60 * 60 * 1000;

export interface PerDiemSendSweepDeps extends PerDiemMoveDeps {
  limits: Pick<P2pLimitService, 'giveBack'>;
  sends: Pick<PerDiemSendService, 'mayStart'>;
}

export interface SendSweepResult {
  /** Held sends this pass moved to `started`. */
  released: number;
  /** Moves this pass ran. */
  started: number;
  /** Sends this pass ended without running a move. */
  ended: number;
  /** Ends recorded from the legs after a move. */
  finished: number;
  errors: number;
  /** The cursor for the next pass, kept by the caller. */
  next: SendCursor | undefined;
  /** The first error of a row, for the caller to raise after it has kept `next`. */
  fault?: unknown;
}

const isLate = (send: PerDiemSend, now: Date): boolean => now.getTime() - (send.holdReleasesAt ?? send.createdAt).getTime() > SEND_LATE_MS;

/** Whether anything may be released or started now. Read again for every send. */
const mayMove = async (deps: PerDiemSendSweepDeps): Promise<boolean> => isMemberAccountPort(deps.port) && (await deps.flags.isOn(MOVE_FLAG)) && (await deps.flags.isOn(PER_DIEM_FLAG));

const moveOf = (s: PerDiemSend) => ({ workflowId: s.workflowId, fromPartyId: s.fromPartyId, senderEnrolmentId: s.senderEnrolmentId, recipientEnrolmentId: s.recipientEnrolmentId, amount: s.amount });

/** Ends a `started` send that sent nothing. A leg past `created` is left as it is, and the bank's answer stands. */
async function closeUnsent(deps: PerDiemSendSweepDeps, send: PerDiemSend, now: Date, result: SendSweepResult): Promise<void> {
  await refuseUnsentMove(deps, moveOf(send), now);
  if (await finishSend(deps, send.id, now)) result.ended += 1;
}

/** The one move of a `started` send, then the record of its end if it has one. */
async function start(deps: PerDiemSendSweepDeps, send: PerDiemSend, now: Date, result: SendSweepResult): Promise<void> {
  if ((await deps.sends.mayStart(send, now)) !== 'ok') return closeUnsent(deps, send, now, result);
  try {
    result.started += 1;
    await runPerDiemMove(deps, moveOf(send), now);
  } catch (e) {
    // Anything that is not a refusal says nothing about the send.
    if (!(e instanceof DomainError)) throw e;
    if (e.code !== 'PROVIDER_UNAVAILABLE') await refuseUnsentMove(deps, moveOf(send), now);
  }
  if (await finishSend(deps, send.id, now)) result.finished += 1;
}

async function held(deps: PerDiemSendSweepDeps, send: PerDiemSend, now: Date, result: SendSweepResult): Promise<void> {
  const end = async (to: 'cancelled' | 'failed', code: 'RECOVERY_HOLD' | 'NOT_SENT'): Promise<void> => {
    if (await endHeldSend(deps, send.id, to, code, now)) result.ended += 1;
  };
  if (isLate(send, now)) return end('failed', 'NOT_SENT');
  if (!(await mayMove(deps))) return;
  const may = await deps.sends.mayStart(send, now);
  if (may === 'recovery') return end('cancelled', 'RECOVERY_HOLD');
  if (may !== 'ok') return end('failed', 'NOT_SENT');
  // Only from `held`: another pass or a cancel that got here first leaves nothing to do.
  if (!(await deps.db.transaction((tx) => moveSend(tx, send.id, 'held', 'started', { now })))) return;
  result.released += 1;
  await start(deps, send, now, result);
}

/**
 * One pass over a page of this market's due held sends, oldest first. A row that throws is `fault`, next to the cursor; a throw of the read
 * itself is thrown, and the caller keeps the cursor it had.
 */
export async function sweepPerDiemSends(deps: PerDiemSendSweepDeps, now: Date, opts: { limit?: number; after?: SendCursor | undefined } = {}): Promise<SendSweepResult> {
  const found: SendPage = await dueHeldSends(deps.db, deps.transfers.market, now, { limit: opts.limit ?? SEND_SWEEP_LIMIT, after: opts.after });
  const result: SendSweepResult = { released: 0, started: 0, ended: 0, finished: 0, errors: 0, next: found.next };
  for (const send of found.sends) {
    try {
      await held(deps, send, now, result);
    } catch (e) {
      result.errors += 1;
      if (!('fault' in result)) result.fault = e;
    }
  }
  return result;
}
