// Billing events (T-0795): the API stores each verified Stripe delivery (T-0794) and applies nothing; this job reads the pending
// `stripe` rows for the worker's market and feeds each to `DunningService.onBillingEvent`, which is idempotent per event id, so a
// replay or a second cycle changes nothing more. It runs only with `billing.stripe` on and a real billing binding.
// Outcomes: applied (or an unmapped event type) is marked processed; an unknown subscription (NOT_FOUND) is processed with the
// error kept, since a retry could never succeed; any other error leaves the event pending for the next cycle and the lag gauge.
import { DomainError, fromWire } from '@zuz/domain';
import type { BillingEvent } from '@zuz/ports';
import type { StoredBillingEvent, StoredBillingPayload } from '@zuz/api/billing/billing-events';
import type { InboundEvent, InboundEventStore } from '@zuz/api/webhooks/store';

export const BILLING_EVENTS_CYCLE_MS = 30_000;
export const BILLING_EVENTS_PROVIDER = 'stripe';

/**
 * ASSUMED (not from a spec): how long an event for an unknown subscription may wait before it is given up on. A subscription is linked
 * to its membership when the request is finished (T-2025), which may be up to 23 hours after the request, so every such event waits at
 * least 24 hours. Within the grace the event stays pending with the error recorded; after it, NOT_FOUND is permanent and it is skipped.
 */
export const NOT_FOUND_GRACE_MS = 24 * 60 * 60_000;

export interface BillingEventsReport {
  ranAt: string;
  /** False when the flag or the binding kept the job idle. */
  active: boolean;
  attempted: number;
  applied: number;
  skipped: number;
  failed: { eventId: string; error: string }[];
  /** Age of the oldest still-pending event after the run, in ms. */
  lagMs: number;
}

/** The stored form back to the port's event: money from wire strings to bigint. */
export function fromStoredBillingEvent(e: StoredBillingEvent): BillingEvent {
  switch (e.type) {
    case 'invoice.paid':
      return { ...e, amount: fromWire(e.amount) };
    case 'invoice.payment_failed':
      return { ...e };
    case 'subscription.updated':
      return { ...e, subscription: { ...e.subscription, price: fromWire(e.subscription.price) } };
  }
}

export class BillingEventsJob {
  private readonly store: InboundEventStore;
  private readonly dunning: { onBillingEvent(event: BillingEvent, now: Date): Promise<unknown> };
  private readonly enabled: () => Promise<boolean>;
  private readonly clock: () => Date;
  private readonly batch: number;
  constructor(
    store: InboundEventStore,
    dunning: { onBillingEvent(event: BillingEvent, now: Date): Promise<unknown> },
    /** `billing.stripe` is on and billing is bound to a real vendor; read on every run. */
    enabled: () => Promise<boolean>,
    clock: () => Date = () => new Date(),
    batch = 200,
  ) {
    this.store = store;
    this.dunning = dunning;
    this.enabled = enabled;
    this.clock = clock;
    this.batch = batch;
  }

  async run(): Promise<BillingEventsReport> {
    const now = this.clock();
    const idle = { ranAt: now.toISOString(), active: false, attempted: 0, applied: 0, skipped: 0, failed: [], lagMs: 0 };
    if (!(await this.enabled())) return idle;
    const pending = await this.store.pending(this.batch, BILLING_EVENTS_PROVIDER);
    let applied = 0;
    let skipped = 0;
    const failed: BillingEventsReport['failed'] = [];
    for (const e of pending) {
      try {
        const payload = e.payload as StoredBillingPayload;
        if ('unmapped' in payload) {
          await this.store.markSkipped(e.provider, e.eventId, now, `unmapped event type ${payload.unmapped.type ?? 'unknown'}`);
          skipped += 1;
        } else {
          await this.apply(e, payload.event, now);
          applied += 1;
        }
      } catch (err) {
        if (err instanceof DomainError && err.code === 'NOT_FOUND' && now.getTime() - new Date(e.receivedAt).getTime() > NOT_FOUND_GRACE_MS) {
          await this.store.markSkipped(e.provider, e.eventId, now, err.message.slice(0, 500));
          skipped += 1;
          continue;
        }
        const error = (err as Error).message.slice(0, 500);
        await this.store.markProcessed(e.provider, e.eventId, now, error);
        failed.push({ eventId: e.eventId, error });
      }
    }
    const left = await this.store.pending(1, BILLING_EVENTS_PROVIDER);
    const lagMs = left[0] ? now.getTime() - new Date(left[0].receivedAt).getTime() : 0;
    return { ranAt: now.toISOString(), active: true, attempted: pending.length, applied, skipped, failed, lagMs };
  }

  private async apply(row: InboundEvent, stored: StoredBillingEvent, now: Date): Promise<void> {
    await this.dunning.onBillingEvent(fromStoredBillingEvent(stored), now);
    await this.store.markProcessed(row.provider, row.eventId, now);
  }
}
