// The texts of a payment request (T-1752, REQ-PAY-004): one to the payer when a request arrives, one to the requester when it is
// declined. A paid request is told by the send's own `money.p2p_received`, so nothing here speaks of a payment.
//
// Each goes out after the change it tells of is committed and outside any transaction, and nothing here throws: a text that fails is one
// line with the event and the request id, and is not sent again. As with `money.p2p_received` it goes at once, at any hour, without
// reading the member's quiet hours or categories (T-1853 moves these senders behind the gate that does). A closed account gets none.
//
// The payer is a person another member chose, so the arrival text has two more rules. A number on the opt-out list (opt-out.ts) gets
// none. A requester's requests send at most REQUEST_TEXTS_PER_DAY in any 24 hours, whoever they ask: each text takes a marker before it
// is sent, counted under the requester's lock. A marker is kept whatever becomes of the text or the request, so a decline, a cancel or
// a failure gives none back, and one request never takes two. A request past the limit is made as usual and shows in the inbox.
//
// The data is the amount and the request id: never a name, a note or a link.
import type { NotifyPort } from '@zuz/ports';
import type { IdentityRepository, UserAccount } from '../auth/repository.ts';
import type { Database } from '../db.ts';
import { noticeAmount } from '../notify/amount.ts';
import { memberLanguage } from '../notify/language.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import type { PhoneOptOutService } from './opt-out.ts';
import { MAX_PARTICIPANTS, type PaymentRequest } from './requests.ts';

export const REQUEST_RECEIVED_TEMPLATE = 'p2p.request_received';
export const REQUEST_DECLINED_TEMPLATE = 'p2p.request_declined';
/** Arrival texts the requests of one member may send in any 24 hours: the largest split tells everyone in it. */
export const REQUEST_TEXTS_PER_DAY = MAX_PARTICIPANTS;
const DAY_MS = 24 * 60 * 60_000;
/** One row per arrival text: the requester, a running number, when (ms), and the request as the claim. */
const MARKER_KIND = 'request_text';

interface Deps {
  db: Database;
  notify: NotifyPort;
  identity: Pick<IdentityRepository, 'findUser'>;
  optOuts: Pick<PhoneOptOutService, 'isOptedOut'>;
}

export class PaymentRequestNotices {
  private readonly d: Deps;
  constructor(d: Deps) {
    this.d = d;
  }

  /** Tells each payer of these requests, which one call of one requester made. Never throws. */
  async received(requests: readonly PaymentRequest[], now: Date): Promise<void> {
    const event = 'payment_request.received_text_failed';
    const due: { payer: UserAccount; request: PaymentRequest }[] = [];
    // One at a time: they all wait for the same lock.
    for (const request of requests) {
      await this.quietly(event, request, async () => {
        const payer = await this.open(request.payerPartyId);
        if (payer && !(await this.d.optOuts.isOptedOut(payer.phone)) && (await this.claim(request, now))) due.push({ payer, request });
      });
    }
    await Promise.all(due.map(({ payer, request }) => this.quietly(event, request, () => this.text(payer, REQUEST_RECEIVED_TEMPLATE, request, `request:${request.id}:received`))));
  }

  /** Tells the requester that the payer said no. Never throws. */
  async declined(request: PaymentRequest): Promise<void> {
    await this.quietly('payment_request.declined_text_failed', request, async () => {
      const requester = await this.open(request.requesterPartyId);
      if (requester) await this.text(requester, REQUEST_DECLINED_TEMPLATE, request, `request:${request.id}:declined`);
    });
  }

  private async open(partyId: string): Promise<UserAccount | undefined> {
    const user = await this.d.identity.findUser(partyId);
    return user?.status === 'closed' ? undefined : user;
  }

  /** Takes one of the requester's texts for this request, or answers false. The count is read after the lock is granted. */
  private claim(request: PaymentRequest, now: Date): Promise<boolean> {
    return this.d.db.transaction(async (tx) => {
      await tx.query(`select pg_advisory_xact_lock(hashtextextended('request-text:' || $1::text, 0))`, [request.requesterPartyId]);
      const r = await tx.query<{ recent: number; last: number | null }>(
        `select count(*) filter (where value::bigint > $3)::int as recent, max(seq) as last from ops.workflow_marker where kind = $1 and subject_id = $2`,
        [MARKER_KIND, request.requesterPartyId, now.getTime() - DAY_MS],
      );
      const { recent, last } = r.rows[0]!;
      if (recent >= REQUEST_TEXTS_PER_DAY) return false;
      return putMarker(tx, { kind: MARKER_KIND, subjectId: request.requesterPartyId, seq: (last ?? 0) + 1, value: String(now.getTime()), claim: request.id });
    });
  }

  private async text(to: UserAccount, template: string, request: PaymentRequest, key: string): Promise<void> {
    const locale = await memberLanguage(this.d.db, to.partyId);
    const sent = await this.d.notify.send({ channel: 'sms', to: to.phone, template, locale, data: { amount: noticeAmount(request.amount, locale), requestId: request.id }, category: 'money' }, key);
    if (sent.status === 'failed') throw new Error('the text was refused');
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
