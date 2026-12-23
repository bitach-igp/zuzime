// Delivers due outbound webhooks (T-1826, REQ-NOT-002): the step the `outbox-publish` job runs after its publish. It never throws, so the
// publish result stands whatever happens here. A run is one claim of WEBHOOK_DELIVERY_BATCH, posted ten at a time by the adapter with
// three seconds for each request: six seconds. Reading signing secrets that are not cached can add up to six seconds to each of the two
// rounds, 18 seconds with the posts; the publish and the database come on top. The scheduler starts the next run only when this one has
// ended, and a delivery's lease lasts 60 seconds.
import type { FeatureFlags } from '@zuz/api/billing/capabilities';
import { WEBHOOKS_FLAG } from '@zuz/api/events/outbound';
import { errorClassOf, loggedClass } from '@zuz/api/events/store';
import type { Metrics } from '@zuz/domain';
import type { EventsPort } from '@zuz/ports';

/** The most one run claims. */
export const WEBHOOK_DELIVERY_BATCH = 20;

/** An events port that delivers later than `send`: the in-house adapter. The simulator delivers as it sends and has none of this. */
interface DeliversDue {
  deliverDue(limit: number, now: Date): Promise<{ succeeded: number; failed: number; exhausted: number; unrecorded: number; deferred: number }>;
}

export interface WebhookDeliveryRun {
  delivered: number;
  /** Not delivered, to be sent again. */
  retried: number;
  /** Not delivered, and not sent again. */
  exhausted: number;
  /** With no outcome written, posted or not. */
  unrecorded: number;
  /** Handed back with no request made, because the signing secret could not be read; due again after one lease. */
  deferred: number;
  /** The class of the error that ended the run; absent when it ran to its end. */
  deliveryError?: string;
}

export interface WebhookDeliveryDeps {
  port: EventsPort;
  flags: Pick<FeatureFlags, 'isOn'>;
  metrics: Pick<Metrics, 'put'>;
  clock: () => Date;
}

export class WebhookDelivery {
  private readonly d: WebhookDeliveryDeps;
  constructor(deps: WebhookDeliveryDeps) {
    this.d = deps;
  }

  async run(): Promise<WebhookDeliveryRun> {
    const nothing = { delivered: 0, retried: 0, exhausted: 0, unrecorded: 0, deferred: 0 };
    const port = this.d.port as EventsPort & Partial<DeliversDue>;
    if (typeof port.deliverDue !== 'function') return nothing;
    try {
      if (!(await this.d.flags.isOn(WEBHOOKS_FLAG))) return nothing;
      const { succeeded, failed, exhausted, unrecorded, deferred } = await port.deliverDue(WEBHOOK_DELIVERY_BATCH, this.d.clock());
      if (succeeded + failed + exhausted + unrecorded + deferred > 0) {
        this.d.metrics.put({ 'webhook.delivery_succeeded': succeeded, 'webhook.delivery_failed': failed, 'webhook.delivery_exhausted': exhausted, 'webhook.delivery_unrecorded': unrecorded, 'webhook.delivery_deferred': deferred });
      }
      return { delivered: succeeded, retried: failed, exhausted, unrecorded, deferred };
    } catch (e) {
      // The port answers a failed request with a count, so what arrives here is the flag read or the claim of the batch: both count as a failed claim.
      this.d.metrics.put({ 'webhook.claim_failed': 1 });
      return { ...nothing, deliveryError: loggedClass(errorClassOf(e)) };
    }
  }
}
