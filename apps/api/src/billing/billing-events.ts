// Billing webhooks (T-0794): POST /hooks/stripe verifies a delivery with the billing port's own check (the Stripe adapter's
// `verifyStripeSignature`, 5-minute replay window) and stores it. Nothing is applied here: `DunningService` lives in the worker,
// whose `billing-events` job (T-0795) consumes the stored rows, so the processor leaves every event unprocessed and the webhook
// backlog (`pending`, `lagMs`) shows them until that job runs. The route is bound only on a real billing binding and answers 404
// while `billing.stripe` is off; turning it on waits for the owner (T-0736 W1 to W4, T-0737).
import { DomainError, toWire } from '@zuz/domain';
import { BillingError, type BillingEvent, type BillingPort } from '@zuz/ports';
import type { Processor } from '../webhooks/handler.ts';
import type { InboundEventStore } from '../webhooks/store.ts';
import type { Verified, WebhookVerifier } from '../webhooks/verify.ts';
import type { FeatureFlags } from './capabilities.ts';

export const BILLING_WEBHOOK_PROVIDER = 'stripe';
export const BILLING_WEBHOOK_FLAG = 'billing.stripe';

/** The stored form of a `BillingEvent`: money as wire strings so bigint survives JSON. */
export type StoredBillingEvent =
  | { eventId: string; type: 'invoice.paid'; subscriptionId: string; amount: { minor: string; currency: string }; invoiceId?: string; occurredAt?: string }
  | { eventId: string; type: 'invoice.payment_failed'; subscriptionId: string; attempt: number; invoiceId?: string; occurredAt?: string }
  | { eventId: string; type: 'subscription.updated'; subscription: Omit<Extract<BillingEvent, { type: 'subscription.updated' }>['subscription'], 'price'> & { price: { minor: string; currency: string } }; occurredAt?: string };

/** What `/hooks/stripe` stores: the parsed event, or, for a verified event type the port does not handle, its type for the job to skip. */
export type StoredBillingPayload = { event: StoredBillingEvent } | { unmapped: { code: 'INVALID_STATE'; type?: string } };

export function toStoredBillingEvent(e: BillingEvent): StoredBillingEvent {
  switch (e.type) {
    case 'invoice.paid':
      return { ...e, amount: toWire(e.amount) };
    case 'invoice.payment_failed':
      return { ...e };
    case 'subscription.updated':
      return { ...e, subscription: { ...e.subscription, price: toWire(e.subscription.price) } };
  }
}

/**
 * Verifies with `port.parseWebhook` and returns the event id and the parsed event only; the raw body is never stored, a refused
 * delivery included. `BAD_SIGNATURE` is a refusal (401). `INVALID_STATE` is the adapter's refusal of an unhandled event type, raised
 * after the signature check, so it is stored as `unmapped` for the job to skip. Every other error propagates (5xx, nothing stored,
 * the event id is not consumed and Stripe retries).
 */
export function billingWebhookVerifier(port: BillingPort, flags: Pick<FeatureFlags, 'isOn'>): WebhookVerifier {
  return {
    verify: async (headers, rawBody): Promise<Verified> => {
      if (!(await flags.isOn(BILLING_WEBHOOK_FLAG))) throw new DomainError('NOT_FOUND', 'Unknown provider');
      const peek = peekEvent(rawBody);
      try {
        const event = await port.parseWebhook(headers, rawBody);
        const payload: StoredBillingPayload = { event: toStoredBillingEvent(event) };
        return { ok: true, eventId: event.eventId, payload };
      } catch (e) {
        if (e instanceof BillingError && e.code === 'BAD_SIGNATURE') return { ok: false, eventId: peek.eventId, payload: {}, reason: e.message };
        if (e instanceof BillingError && e.code === 'INVALID_STATE') {
          // The adapter's refusal of an event type it does not handle: genuine (signature checked first), stored for the job to skip.
          const payload: StoredBillingPayload = { unmapped: { code: e.code, ...(peek.type ? { type: peek.type } : {}) } };
          return { ok: true, eventId: peek.eventId, payload };
        }
        // Anything else (a mapped type in a shape the adapter cannot read, a currency we do not hold, a status it does not know) is a 5xx:
        // nothing is stored, so the event id is not consumed and Stripe retries once the adapter can read it.
        throw e;
      }
    },
  };
}

/**
 * The router's processor for `stripe` (T-0795). DunningService lives in the worker, so the API and the `webhook-replay` job never apply a
 * billing event: this answers "not here" for a pending one (the router keeps it pending, repeating the reason
 * the worker job last recorded so a replay never overwrites it) and returns quietly for one the job already applied, so a replay that lost
 * a race with the job can only confirm it processed. Applying stays on the one idempotent path, `DunningService.onBillingEvent`.
 */
export function stripeEventProcessor(store: Pick<InboundEventStore, 'get'>): Processor {
  return async (event) => {
    const current = await store.get(event.provider, event.eventId);
    if (current?.processedAt) return;
    throw new DomainError('FEATURE_OFF', current?.error ?? 'Billing events are applied by the worker job (T-0795)');
  };
}

/** The event id and type as the delivery states them, used only to record a refusal or an unmapped event; bounded, never interpreted. */
function peekEvent(rawBody: string): { eventId: string; type: string | undefined } {
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return { eventId: '', type: undefined };
  }
  if (typeof body !== 'object' || body === null) return { eventId: '', type: undefined };
  const b = body as Record<string, unknown>;
  const id = typeof b['id'] === 'string' ? b['id'] : typeof b['eventId'] === 'string' ? b['eventId'] : '';
  const type = typeof b['type'] === 'string' ? b['type'].slice(0, 100) : undefined;
  return { eventId: id.slice(0, 255), type };
}
