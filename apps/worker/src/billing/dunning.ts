// Dunning, pause/resume and the 10-month term (T-0303). Consumes BillingPort events from the
// webhook store: a failed invoice moves the membership to past_due and schedules the vendor's
// smart retry (3, 5, 7 days); the third failure pauses collection and the membership; a paid
// invoice resumes it; the tenth paid invoice ends the academic-year term at period end.
// A paid invoice takes no further failure (T-2160): one that arrives after the payment was applied is recorded and changes nothing,
// and so is a failure of a membership that is paused or cancelled already.
// The funder is told by push, through NoticeGate (T-1854), which finds their devices and language and asks their preferences.
import { DomainError, uuidv7 } from '@zuz/domain';
import { BillingError, NotifyError, type BillingEvent, type BillingPort, type Market, type SubscriptionStatus } from '@zuz/ports';
import type { Database, SqlClient } from '@zuz/api/db';
import type { Membership, MembershipService } from '@zuz/api/billing/memberships';
import { refOf } from '@zuz/api/ops/external-ref';
import { MAX_TRIES, type NoticeGate } from '@zuz/api/notify/gate';
import { noticeNotSent } from '@zuz/api/notify/tell';

export const DUNNING_SCHEDULE_DAYS: readonly number[] = [3, 5, 7];
export const MAX_ATTEMPTS = 3;

export interface DunningResult {
  membershipId: string;
  status: Membership['status'];
  attempt: number;
  nextRetryAt?: string;
  paidInvoices: number;
}

export function termEnd(createdAt: string, termMonths: number): string {
  const d = new Date(createdAt);
  d.setUTCMonth(d.getUTCMonth() + termMonths);
  return d.toISOString();
}

/** The record, among the dedupe markers, that this invoice's payment was applied. */
const paidMarker = (invoiceId: string): string => `invoice-paid:${invoiceId}`;

export class DunningService {
  private readonly db: Database;
  private readonly memberships: MembershipService;
  private readonly billing: BillingPort;
  private readonly noticeGate: Pick<NoticeGate, 'send'>;
  /** The tries the provider did not take, by key of the notice. */
  private readonly failedTries = new Map<string, number>();
  /** The worker's market: its dedupe markers in ops.inbound_event carry it like every other row (T-0027). */
  private readonly market: Market;
  constructor(
    db: Database,
    memberships: MembershipService,
    billing: BillingPort,
    noticeGate: Pick<NoticeGate, 'send'>,
    market: Market = 'IL',
  ) {
    this.db = db;
    this.memberships = memberships;
    this.billing = billing;
    this.noticeGate = noticeGate;
    this.market = market;
  }

  async onBillingEvent(event: BillingEvent, now: Date): Promise<DunningResult> {
    const subscriptionId = event.type === 'subscription.updated' ? event.subscription.subscriptionId : event.subscriptionId;
    const m = await this.memberships.bySubscriptionRef(subscriptionId);
    if (!m) throw new DomainError('NOT_FOUND', 'No membership for this subscription');
    if (await this.seen(event.eventId)) return this.result(m, await this.paidCount(m.id));
    // The marker is written LAST, in the same transaction as the membership state change (T-0795): a failure anywhere before it leaves no
    // marker, so the worker's retry re-applies the event. Every vendor call carries a key derived from the membership and the event, and
    // every notice a key derived from the event, so a re-application repeats neither.
    if (event.type === 'invoice.payment_failed') {
      // Also where collection has stopped already: there is nothing left to pause, and the events that follow must not wait behind this.
      const spent = m.status === 'paused' || m.status === 'cancelled' || (event.invoiceId !== undefined && (await this.seen(paidMarker(event.invoiceId))));
      if (!spent) return this.onFailed(m, event.eventId, now);
      await this.marker(this.db, event.eventId, now);
      return this.result(m, await this.paidCount(m.id));
    }
    if (event.type === 'invoice.paid') return this.onPaid(m, event.eventId, event.invoiceId, now);
    const s = event.subscription.status;
    if (s === 'cancelled' && m.status !== 'cancelled') await this.commit(m.id, event.eventId, now, 'cancelled');
    else await this.marker(this.db, event.eventId, now);
    return this.result((await this.memberships.get(m.id))!, await this.paidCount(m.id));
  }

  async pause(membershipId: string, reason: string, now: Date): Promise<Membership> {
    const m = await this.must(membershipId);
    if (m.status !== 'active' && m.status !== 'past_due') throw new DomainError('IDEMPOTENCY_CONFLICT', `Cannot pause a ${m.status} membership`);
    await this.billing.pause(await this.subRef(m.id), `pause:${m.id}:${now.getTime()}`);
    await this.memberships.setStatus(m.id, 'paused', now);
    await this.tell(m, 'billing.paused', { reason }, now);
    return (await this.memberships.get(m.id))!;
  }

  async resume(membershipId: string, now: Date): Promise<Membership> {
    const m = await this.must(membershipId);
    if (m.status !== 'paused') throw new DomainError('IDEMPOTENCY_CONFLICT', `Cannot resume a ${m.status} membership`);
    await this.billing.resume(await this.subRef(m.id), `resume:${m.id}:${now.getTime()}`);
    await this.memberships.setStatus(m.id, 'active', now, { dunningAttempts: 0 });
    await this.tell(m, 'billing.resumed', {}, now);
    return (await this.memberships.get(m.id))!;
  }

  private async onFailed(m: Membership, eventId: string, now: Date): Promise<DunningResult> {
    const attempt = m.dunningAttempts + 1;
    if (attempt >= MAX_ATTEMPTS) {
      const ref = await this.subRef(m.id);
      await this.unlessDone(ref, (s) => s === 'paused' || s === 'cancelled', () => this.billing.pause(ref, `dunning-pause:${m.id}:${eventId}`));
      await this.tell(m, 'billing.paused', { reason: 'payment_failed', attempt: String(attempt) }, now, eventId);
      await this.commit(m.id, eventId, now, 'paused', { dunningAttempts: attempt });
      return this.result((await this.memberships.get(m.id))!, await this.paidCount(m.id), attempt);
    }
    const retryDays = DUNNING_SCHEDULE_DAYS[attempt - 1]!;
    const nextRetryAt = new Date(now.getTime() + retryDays * 86_400_000).toISOString();
    await this.tell(m, 'billing.payment_failed', { attempt: String(attempt), retryDays: String(retryDays) }, now, eventId);
    await this.commit(m.id, eventId, now, 'past_due', { dunningAttempts: attempt });
    return { ...this.result((await this.memberships.get(m.id))!, await this.paidCount(m.id), attempt), nextRetryAt };
  }

  private async onPaid(m: Membership, eventId: string, invoiceId: string | undefined, now: Date): Promise<DunningResult> {
    await this.db.query(`insert into billing.entitlement_consumption (idempotency_key, membership_id, key, amount, period_start) values ($1, $2, 'invoice.paid', 1, $3) on conflict do nothing`, [`paid:${eventId}`, m.id, now.toISOString().slice(0, 10)]);
    const paid = await this.paidCount(m.id);
    const reactivate = m.status === 'paused' || m.status === 'past_due';
    if (m.status === 'paused') {
      const ref = await this.subRef(m.id);
      await this.unlessDone(ref, (s) => s !== 'paused', () => this.billing.resume(ref, `resume:${m.id}:${eventId}`));
    }
    if (paid >= m.termMonths) {
      const ref = await this.subRef(m.id);
      await this.unlessDone(ref, (s) => s === 'cancelled', () => this.billing.cancel(ref, 'period_end', `term-end:${m.id}`));
      await this.tell(m, 'billing.term_complete', { termEnd: termEnd(m.createdAt, m.termMonths) }, now, eventId);
    }
    // The state change, the event's marker and the invoice's, or none of them.
    await this.db.transaction(async (tx) => {
      if (reactivate) await this.memberships.setStatus(m.id, 'active', now, { dunningAttempts: 0 }, tx);
      await this.marker(tx, eventId, now);
      if (invoiceId !== undefined) await this.marker(tx, paidMarker(invoiceId), now);
    });
    return this.result((await this.memberships.get(m.id))!, paid);
  }

  /**
   * A vendor call for an event, which is applied again until it succeeds. One the vendor refuses because the subscription is where the
   * call would leave it, or has ended, is done (T-2160): the keys an adapter keeps do not outlive its process.
   */
  private async unlessDone(subscriptionId: string, done: (status: SubscriptionStatus) => boolean, call: () => Promise<unknown>): Promise<void> {
    try {
      await call();
    } catch (e) {
      if (!(e instanceof BillingError && e.code === 'INVALID_STATE') || !done((await this.billing.get(subscriptionId)).status)) throw e;
    }
  }

  /** The state change and the dedupe marker, or neither. */
  private async commit(id: string, eventId: string, now: Date, status: Membership['status'], extra: { dunningAttempts?: number } = {}): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.memberships.setStatus(id, status, now, extra, tx);
      await this.marker(tx, eventId, now);
    });
  }

  /** The dedupe marker is a processed record by construction (processed_at = now): it never reads as a pending webhook. */
  private async marker(client: SqlClient, eventId: string, now: Date): Promise<void> {
    await client.query(`insert into ops.inbound_event (provider, event_id, signature_ok, payload, market, processed_at) values ('stripe', $1, true, $2, $3, $4) on conflict do nothing`, [`dunning:${eventId}`, JSON.stringify({ type: 'dunning' }), this.market, now]);
  }

  private async paidCount(membershipId: string): Promise<number> {
    const r = await this.db.query<{ n: number }>(`select count(*)::int as n from billing.entitlement_consumption where membership_id = $1 and key = 'invoice.paid'`, [membershipId]);
    return r.rows[0]?.n ?? 0;
  }

  private async seen(eventId: string): Promise<boolean> {
    return (await this.db.query(`select 1 from ops.inbound_event where provider = 'stripe' and event_id = $1`, [`dunning:${eventId}`])).rowCount > 0;
  }

  private async subRef(membershipId: string): Promise<string> {
    const ref = await refOf(this.db, 'membership', membershipId, 'stripe');
    if (ref === undefined) throw new DomainError('NOT_FOUND', 'Membership has no vendor subscription');
    return ref;
  }

  private async must(id: string): Promise<Membership> {
    const m = await this.memberships.get(id);
    if (!m) throw new DomainError('NOT_FOUND', 'Membership not found');
    return m;
  }

  /**
   * One push for each event. One the provider did not take is thrown, so the event stays pending and is applied again with its notice, under the next key (an
   * adapter keeps a failure it answered). After the gate's own number of tries the event is applied and one line says the notice was not sent; a pause or a
   * resume by hand, which is done by then and is not applied again, says so at once. The count stays when a try is taken, so an event that is applied again
   * after it asks under the key that was taken. The count is kept in this process only, as an adapter keeps its keys: after a stop between the push and the
   * commit another process can push again, and so can the next try when the provider took the push and its answer was lost.
   */
  private async tell(m: Membership, template: string, data: Record<string, string>, now: Date, eventId?: string): Promise<void> {
    const key = `${template}:${m.id}:${eventId ?? uuidv7()}`;
    const tries = this.failedTries.get(key) ?? 0;
    try {
      await this.noticeGate.send(m.funderPartyId, { channel: 'push', template, data: { membershipId: m.id, ...data }, category: 'money' }, tries === 0 ? key : `${key}:r${tries}`, now);
    } catch (e) {
      if (!(e instanceof NotifyError)) throw e;
      if (eventId !== undefined && tries + 1 < MAX_TRIES) {
        this.failedTries.set(key, tries + 1);
        throw e;
      }
      noticeNotSent(template);
    }
  }

  private result(m: Membership, paidInvoices: number, attempt = m.dunningAttempts): DunningResult {
    return { membershipId: m.id, status: m.status, attempt, paidInvoices };
  }
}
