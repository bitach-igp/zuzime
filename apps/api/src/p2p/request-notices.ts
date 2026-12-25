// The texts of a payment request (T-1752, REQ-PAY-004): one to the payer when a request arrives, one to the requester when it is
// declined. A paid request is told by the send's own `money.p2p_received`, so nothing here speaks of a payment.
//
// Each goes out after the change it tells of is committed and outside any transaction, and nothing here throws: a text that fails is one
// line with the event and the request id, and is not asked for again once its marker is taken. As with `money.p2p_received` it goes through `NoticeGate` (T-1853):
// a member who turned money messages off gets none, and in quiet hours it waits for their end, then goes whatever became of the request meanwhile. So does a
// text the provider did not take at first. An account that is closed when the request is made or declined gets none.
//
// The payer is a person another member chose, so the arrival text has more rules. A number on the opt-out list (opt-out.ts) when the
// request is made gets none. A requester's requests send at most REQUEST_TEXTS_PER_DAY in any 24 hours, and one payer gets at most
// PAYER_TEXTS_PER_DAY in any 24 hours from everyone together (T-2130). Every request takes two markers, one of the requester and one of the
// payer, in one transaction: the requester's lock is taken first, then the payer's, and both counts are read after both are held, before
// anything else is read. A text goes out only when both limits have room. Markers are kept whatever becomes of the text or the request, so
// a decline, a cancel or a failure gives none back, and one request never takes a second pair.
//
// A run that ended before the markers were taken is finished by a retry of the call: its replay hands the stored requests over again, and
// each one that is open and has no marker is told. What remains: a text whose markers were taken and that the gate did not take, or whose
// process ended before it was asked, is not sent. A request past either limit is made as usual and shows in the inbox; both its markers say
// so and count for nothing, so it is never told, by a later replay either.
//
// The data is the amount and the request id: never a name, a note or a link.
import type { IdentityRepository, UserAccount } from '../auth/repository.ts';
import type { Database, SqlClient } from '../db.ts';
import type { NoticeGate } from '../notify/gate.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import type { PhoneOptOutService } from './opt-out.ts';
import { MAX_PARTICIPANTS, type PaymentRequest } from './requests.ts';

export const REQUEST_RECEIVED_TEMPLATE = 'p2p.request_received';
export const REQUEST_DECLINED_TEMPLATE = 'p2p.request_declined';
/** Arrival texts the requests of one member may send in any 24 hours: the largest split tells everyone in it. */
export const REQUEST_TEXTS_PER_DAY = MAX_PARTICIPANTS;
/** Arrival texts one payer gets in any 24 hours, from everyone together. */
export const PAYER_TEXTS_PER_DAY = 20;
const DAY_MS = 24 * 60 * 60_000;
/** One row per request of each kind: the subject (requester, or payer), a running number, when (ms), and the request as the claim. */
const MARKER_KIND = 'request_text';
const PAYER_MARKER_KIND = 'request_text_payer';
/** The time in the markers of a request past a limit: outside every window. */
const PAST_LIMIT = '0';

interface Deps {
  db: Database;
  noticeGate: Pick<NoticeGate, 'send'>;
  identity: Pick<IdentityRepository, 'findUser'>;
  optOuts: Pick<PhoneOptOutService, 'isOptedOut'>;
}

export class PaymentRequestNotices {
  private readonly d: Deps;
  constructor(d: Deps) {
    this.d = d;
  }

  /** Tells each payer of these requests of one requester, new or replayed: the open ones, not being paid, that have no marker yet. Never throws. */
  async received(requests: readonly PaymentRequest[], now: Date): Promise<void> {
    const event = 'payment_request.received_text_failed';
    const due: { payer: UserAccount; request: PaymentRequest }[] = [];
    // One at a time: they all wait for the same lock.
    for (const request of requests.filter((r) => r.status === 'open' && !r.transferId && Date.parse(r.expiresAt) > now.getTime())) {
      await this.quietly(event, request, async () => {
        if (!(await this.claim(request, now))) return;
        const payer = await this.open(request.payerPartyId);
        if (payer && !(await this.d.optOuts.isOptedOut(payer.phone))) due.push({ payer, request });
      });
    }
    await Promise.all(due.map(({ payer, request }) => this.quietly(event, request, () => this.text(payer, REQUEST_RECEIVED_TEMPLATE, request, `request:${request.id}:received`, now))));
  }

  /** Tells the requester that the payer said no. Never throws. */
  async declined(request: PaymentRequest, now: Date): Promise<void> {
    await this.quietly('payment_request.declined_text_failed', request, async () => {
      const requester = await this.open(request.requesterPartyId);
      if (requester) await this.text(requester, REQUEST_DECLINED_TEMPLATE, request, `request:${request.id}:declined`, now);
    });
  }

  private async open(partyId: string): Promise<UserAccount | undefined> {
    const user = await this.d.identity.findUser(partyId);
    return user?.status === 'closed' ? undefined : user;
  }

  /**
   * Takes the request's markers. True when this call took them and both the requester and the payer are within their limit. Every
   * claim locks the requester, then the payer, each in its own name space, so two claims cannot wait for each other. The counts are
   * read after both locks are granted.
   */
  private claim(request: PaymentRequest, now: Date): Promise<boolean> {
    const { id, requesterPartyId, payerPartyId } = request;
    return this.d.db.transaction(async (tx) => {
      await tx.query(`select pg_advisory_xact_lock(hashtextextended('request-text:' || $1::text, 0))`, [requesterPartyId]);
      await tx.query(`select pg_advisory_xact_lock(hashtextextended('request-text-payer:' || $1::text, 0))`, [payerPartyId]);
      const requester = await this.counted(tx, MARKER_KIND, requesterPartyId, now);
      const payer = await this.counted(tx, PAYER_MARKER_KIND, payerPartyId, now);
      const within = requester.recent < REQUEST_TEXTS_PER_DAY && payer.recent < PAYER_TEXTS_PER_DAY;
      const value = within ? String(now.getTime()) : PAST_LIMIT;
      const taken = await putMarker(tx, { kind: MARKER_KIND, subjectId: requesterPartyId, seq: requester.next, value, claim: id });
      if (taken) await putMarker(tx, { kind: PAYER_MARKER_KIND, subjectId: payerPartyId, seq: payer.next, value, claim: id });
      return taken && within;
    });
  }

  /** The subject's markers of the last 24 hours, and the number its next one takes. */
  private async counted(tx: SqlClient, kind: string, subjectId: string, now: Date): Promise<{ recent: number; next: number }> {
    const r = await tx.query<{ recent: number; last: number | null }>(
      `select count(*) filter (where value::bigint > $3)::int as recent, max(seq) as last from ops.workflow_marker where kind = $1 and subject_id = $2`,
      [kind, subjectId, now.getTime() - DAY_MS],
    );
    const { recent, last } = r.rows[0]!;
    return { recent, next: (last ?? 0) + 1 };
  }

  private async text(to: UserAccount, template: string, request: PaymentRequest, key: string, now: Date): Promise<void> {
    const told = await this.d.noticeGate.send(to.partyId, { channel: 'sms', template, data: { requestId: request.id }, amount: request.amount, category: 'money' }, key, now);
    if (told.action === 'dropped') throw new Error('the text was refused');
  }

  /** The error itself is never written: its text can hold the phone. */
  private async quietly(event: string, request: PaymentRequest, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch {
      console.warn(JSON.stringify({ level: 'warn', event, requestId: request.id }));
    }
  }
}
