// The texts of a payment request (T-1752, REQ-PAY-004): one to the payer when a request arrives, one to the requester when it is
// declined. A paid request is told by the send's own `money.p2p_received`, so nothing here speaks of a payment.
//
// Each goes out after the change it tells of is committed and outside any transaction, and nothing here throws: a text that fails is one
// line with the event and the request id, and is not asked for again once its marker is taken. As with `money.p2p_received` it goes through `NoticeGate` (T-1853):
// a member who turned money messages off gets none, and in quiet hours it waits for their end, then goes whatever became of the request meanwhile. So does a
// text the provider did not take at first. An account that is closed when the request is made or declined gets none.
//
// The payer is a person another member chose, so the arrival text has two more rules. A number on the opt-out list (opt-out.ts) when the
// request is made gets none. A requester's requests send at most REQUEST_TEXTS_PER_DAY in any 24 hours: every request takes a marker, whoever is asked,
// counted under the requester's lock before anything else is read. A marker is kept whatever becomes of the text or the request, so a
// decline, a cancel or a failure gives none back, and one request never takes two.
//
// A run that ended before the marker was taken is finished by a retry of the call: its replay hands the stored requests over again, and
// each one that is open and has no marker is told. What remains: a text whose marker was taken and that the gate did not take, or whose
// process ended before it was asked, is not sent. A request past the limit is made as usual and shows in the inbox; its marker says so and
// counts for nothing, so it is never told, by a later replay either.
//
// The data is the amount and the request id: never a name, a note or a link.
import type { IdentityRepository, UserAccount } from '../auth/repository.ts';
import type { Database } from '../db.ts';
import type { NoticeGate } from '../notify/gate.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import type { PhoneOptOutService } from './opt-out.ts';
import { MAX_PARTICIPANTS, type PaymentRequest } from './requests.ts';

export const REQUEST_RECEIVED_TEMPLATE = 'p2p.request_received';
export const REQUEST_DECLINED_TEMPLATE = 'p2p.request_declined';
/** Arrival texts the requests of one member may send in any 24 hours: the largest split tells everyone in it. */
export const REQUEST_TEXTS_PER_DAY = MAX_PARTICIPANTS;
const DAY_MS = 24 * 60 * 60_000;
/** One row per request: the requester, a running number, when (ms), and the request as the claim. */
const MARKER_KIND = 'request_text';
/** The time in the marker of a request past the limit: outside every window. */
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

  /** Takes the request's marker. True when this call took it and the requester is within the limit. The count is read after the lock is granted. */
  private claim(request: PaymentRequest, now: Date): Promise<boolean> {
    return this.d.db.transaction(async (tx) => {
      await tx.query(`select pg_advisory_xact_lock(hashtextextended('request-text:' || $1::text, 0))`, [request.requesterPartyId]);
      const r = await tx.query<{ recent: number; last: number | null }>(
        `select count(*) filter (where value::bigint > $3)::int as recent, max(seq) as last from ops.workflow_marker where kind = $1 and subject_id = $2`,
        [MARKER_KIND, request.requesterPartyId, now.getTime() - DAY_MS],
      );
      const { recent, last } = r.rows[0]!;
      const within = recent < REQUEST_TEXTS_PER_DAY;
      const taken = await putMarker(tx, { kind: MARKER_KIND, subjectId: request.requesterPartyId, seq: (last ?? 0) + 1, value: within ? String(now.getTime()) : PAST_LIMIT, claim: request.id });
      return taken && within;
    });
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
