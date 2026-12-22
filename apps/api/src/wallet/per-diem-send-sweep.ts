// The per-diem sends nobody is waiting on (T-1736, T-1926, REQ-PAY-003, REQ-PAY-012, REQ-AUTH-003): a held send is released once its hold ends, a
// `started` send whose caller went away is run again under its own workflow id, and an end the legs show is recorded.
//
// Directly before each release and each start, `mayStart` is read, and nothing goes to the bank on any answer but `ok`. A send due more than
// `SEND_LATE_MS` ago is ended unsent whatever it would answer. With a flag off or no binding nothing is released or started; ends are still
// recorded and late sends still ended, with their usage given back. This file takes no lock and opens no transaction around `mayStart` or a move:
// the release is one conditional update, so two passes, or a pass and the member's cancel, have one winner. The move itself holds its leg claim,
// a transaction, over each bank call (per-diem-leg.ts), so two runs of one move make one bank call for a leg.
//
// A send with no first leg, or one still `created`, is this pass's to start; `resumePerDiemMoves` selects only a first leg past that.
//
// A row that throws is counted and the pass goes on; a database that does not answer ends nothing. Counts only in the result.
import { DomainError } from '@zuz/domain';
import { isMemberAccountPort } from '@zuz/ports';
import type { P2pLimitService } from '../p2p/limits.ts';
import { PER_DIEM_FLAG } from './member-accounts.ts';
import { reopenableCase } from './load-cases.ts';
import { RESUME_BLOCKED_CASE, resumeBlockedKey } from './per-diem-move-resume.ts';
import { legKey, MOVE_FLAG, refuseUnsentMove, runPerDiemMove, type PerDiemMoveDeps } from './per-diem-move.ts';
import { endHeldSend, finishSend } from './per-diem-send-outcome.ts';
import { dueHeldSends, moveSend, startedSends, type PerDiemSend, type SendCursor, type SendPage, type SendPageOptions } from './per-diem-send-store.ts';
import type { PerDiemSendService } from './per-diem-send.ts';

/** How many rows one pass reads of the held sends, and of the started ones. ASSUMED. */
export const SEND_SWEEP_LIMIT = 20;
/** A send due longer ago than this is never started. ASSUMED. */
export const SEND_LATE_MS = 24 * 60 * 60 * 1000;
/** A `started` send that changed this recently is left to whoever changed it. */
export const SEND_RESTART_AFTER_MS = 60 * 1000;

export interface PerDiemSendSweepDeps extends PerDiemMoveDeps {
  limits: Pick<P2pLimitService, 'giveBack'>;
  sends: Pick<PerDiemSendService, 'mayStart'>;
}

export interface SendSweepCursors {
  held?: SendCursor | undefined;
  started?: SendCursor | undefined;
}

export interface SendSweepResult {
  /** Held sends this pass moved to `started`. */
  released: number;
  /** Moves this pass ran. */
  started: number;
  /** Sends this pass ended without running a move. */
  ended: number;
  /** Ends recorded from the legs after a move, or for a move that ran earlier. */
  finished: number;
  /** Resume-blocked cases this pass opened or reopened. */
  blocked: number;
  errors: number;
  /** The cursors for the next pass, kept by the caller. */
  next: SendSweepCursors;
  /** The first error, for the caller to raise after it has kept `next`. */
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

async function started(deps: PerDiemSendSweepDeps, send: PerDiemSend, now: Date, result: SendSweepResult): Promise<void> {
  const out = await deps.transfers.byKey(legKey(send.workflowId, 'out'));
  if (!out || out.state === 'created') {
    if (now.getTime() - send.updatedAt.getTime() <= SEND_RESTART_AFTER_MS) return;
    if (isLate(send, now)) return closeUnsent(deps, send, now, result);
    if (await mayMove(deps)) await start(deps, send, now, result);
    return;
  }
  // A first leg staff cancelled or reversed: no pass can end the send, so a person is asked.
  if (out.state === 'cancelled' || out.state === 'reversed') {
    const opened = await reopenableCase(deps.db, {
      kind: RESUME_BLOCKED_CASE,
      dedupeKey: resumeBlockedKey(send.workflowId, out.id),
      severity: 'high',
      payload: { workflowId: send.workflowId, reason: `out_${out.state}` },
      now,
    });
    if (opened) result.blocked += 1;
    return;
  }
  if (await finishSend(deps, send.id, now)) result.finished += 1;
}

/**
 * One pass over this market's due held sends and its started ones, a page of each, oldest first. It never throws for a row or for a read: the
 * first error is `fault`, next to the cursors.
 */
export async function sweepPerDiemSends(deps: PerDiemSendSweepDeps, now: Date, opts: { limit?: number; after?: SendSweepCursors } = {}): Promise<SendSweepResult> {
  const market = deps.transfers.market;
  const limit = opts.limit ?? SEND_SWEEP_LIMIT;
  const result: SendSweepResult = { released: 0, started: 0, ended: 0, finished: 0, blocked: 0, errors: 0, next: {} };
  const fail = (e: unknown): void => {
    result.errors += 1;
    if (!('fault' in result)) result.fault = e;
  };
  const pass = async (key: keyof SendSweepCursors, read: (o: SendPageOptions) => Promise<SendPage>, each: typeof held): Promise<void> => {
    const after = opts.after?.[key];
    let found: SendPage;
    try {
      found = await read({ limit, after });
    } catch (e) {
      result.next[key] = after;
      return fail(e);
    }
    result.next[key] = found.next;
    for (const send of found.sends) {
      try {
        await each(deps, send, now, result);
      } catch (e) {
        fail(e);
      }
    }
  };
  await pass('held', (o) => dueHeldSends(deps.db, market, now, o), held);
  await pass('started', (o) => startedSends(deps.db, market, o), started);
  return result;
}
