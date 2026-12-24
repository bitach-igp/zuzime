// The sender is told when a per-diem send came back or never left (T-1901, REQ-NOT-001, REQ-PAY-012): one SMS through `NoticeGate` for a send that
// ended `returned` or `failed`, or was cancelled for a recovery hold. A send the member cancelled, and a settled one, get none, and the recipient is
// never told: the bank-row notices (T-1223) already tell each side when money leaves or arrives. It reads the send's row and legs and moves no money.
//
// The marker (`SEND_NOTICE_MARKER`) is written after ANY answer of the gate: from a stored text on, the gate owns its delivery, and the key gets the
// same answer again, so a crash before the marker adds no second text. A call that throws writes none, and a later run asks again. A closed account,
// and a row whose legs do not show the state the row holds, get no notice and no marker.
//
// A `dropped` answer is final for its key (no phone, or a text refused for good, such as an unbound template), so it writes one warn line with the
// event and the send id: nothing else says so, since the scheduler does not log these counts.
//
// A page is read after `after` when given and the caller keeps `next`, so rows that are never marked do not hold the page. It never throws for a row
// or for a read: what went wrong is `errors` and `fault`. The data is the amount: no name, note, reason, id or institution.
import type { Market } from '@zuz/ports';
import type { IdentityRepository } from '../auth/repository.ts';
import type { Database } from '../db.ts';
import type { GateOutcome, NoticeGate } from '../notify/gate.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { readSend, SEND_NOTICE_MARKER } from './per-diem-send-outcome.ts';
import { sendById, type SendCursor } from './per-diem-send-store.ts';

export const SEND_RETURNED_TEMPLATE = 'money.per_diem_send_returned';
export const SEND_FAILED_TEMPLATE = 'money.per_diem_send_failed';
export const SEND_CANCELLED_TEMPLATE = 'money.per_diem_send_cancelled';
export const SEND_NOTICE_DROPPED_EVENT = 'per_diem_send.notice_dropped';
/** How many sends one run reads. */
export const SEND_NOTICE_LIMIT = 20;
/** A send that ended longer ago than this is not told. */
export const SEND_NOTICE_LOOKBACK_MS = 48 * 3_600_000;

export interface SendNoticeDeps {
  db: Database;
  noticeGate: Pick<NoticeGate, 'send'>;
  identity: Pick<IdentityRepository, 'findUser'>;
  market: Market;
}

export interface SendNoticeResult {
  /** Sends this run marked whose text the gate sent or queued. */
  told: number;
  /** Sends this run marked whose text will not go. */
  dropped: number;
  /** Sends this run marked whose text the member's preferences keep back. */
  suppressed: number;
  errors: number;
  /** Where the next run starts, kept by the caller; `undefined` starts again from the oldest. */
  next: SendCursor | undefined;
  /** The first error, for the caller to raise after it has kept `next`. */
  fault?: unknown;
}

export async function tellSenders(deps: SendNoticeDeps, now: Date, { limit = SEND_NOTICE_LIMIT, after }: { limit?: number; after?: SendCursor | undefined } = {}): Promise<SendNoticeResult> {
  const result: SendNoticeResult = { told: 0, dropped: 0, suppressed: 0, errors: 0, next: after };
  const fail = (e: unknown): void => {
    result.errors += 1;
    result.fault ??= e;
  };
  let due: { id: string; ended_at: Date }[];
  try {
    const r = await deps.db.query<{ id: string; ended_at: Date }>(
      `select s.id, s.ended_at from ops.per_diem_send s
        where s.market = $1 and s.state in ('returned', 'failed', 'cancelled') and (s.state <> 'cancelled' or s.failure_code = 'RECOVERY_HOLD') and s.ended_at >= $2
          and not exists (select 1 from ops.workflow_marker m where m.kind = $3 and m.subject_id = s.id and m.seq = 0)
          and (s.ended_at, s.id) > ($4, $5)
        order by s.ended_at, s.id limit $6`,
      [deps.market, new Date(now.getTime() - SEND_NOTICE_LOOKBACK_MS), SEND_NOTICE_MARKER, after ? after.createdAt : '-infinity', after ? after.id : '00000000-0000-0000-0000-000000000000', limit],
    );
    due = r.rows;
  } catch (e) {
    fail(e);
    return result;
  }
  // The cursor's time is the end of the send here, not its creation.
  const last = due[due.length - 1];
  result.next = due.length >= limit && last ? { createdAt: last.ended_at, id: last.id } : undefined;
  for (const { id } of due) {
    try {
      const answer = await tell(deps, id, now);
      if (answer) result[answer === 'dropped' || answer === 'suppressed' ? answer : 'told'] += 1;
    } catch (e) {
      fail(e);
    }
  }
  return result;
}

/** The gate's answer, when this call marked the send with it. */
async function tell(deps: SendNoticeDeps, id: string, now: Date): Promise<GateOutcome['action'] | undefined> {
  const send = await sendById(deps.db, id);
  if (!send) return undefined;
  const { state } = await readSend(deps.db, send);
  if (state !== send.state) return undefined;
  const user = await deps.identity.findUser(send.fromPartyId);
  if (!user || user.status === 'closed') return undefined;
  const template = state === 'returned' ? SEND_RETURNED_TEMPLATE : state === 'failed' ? SEND_FAILED_TEMPLATE : SEND_CANCELLED_TEMPLATE;
  const answer = await deps.noticeGate.send(send.fromPartyId, { channel: 'sms', template, data: {}, amount: send.amount, category: 'money' }, `per-diem-send:${send.id}:${state}`, now);
  if (answer.action === 'dropped') console.warn(JSON.stringify({ level: 'warn', event: SEND_NOTICE_DROPPED_EVENT, sendId: send.id }));
  return (await putMarker(deps.db, { kind: SEND_NOTICE_MARKER, subjectId: send.id, value: answer.action })) ? answer.action : undefined;
}
