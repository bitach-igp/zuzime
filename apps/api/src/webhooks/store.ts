// Inbound event store (T-0204, REQ-LED-003) over ops.inbound_event: every provider webhook is
// written first, keyed by (provider, event_id), with the raw payload and whether its signature
// verified. Processing happens after the write and is idempotent, so replay is always safe.
//
// A delivery whose signature fails claims nothing (T-0207, REQ-LED-005): it is kept for forensics in
// ops.inbound_rejected, keyed by an id of ours, never by the provider's event id. Were it stored here, a forged
// delivery that arrived first would hold the genuine event's key and get the genuine delivery refused for good.
import { guarded, stdoutMetrics, uuidv7, webhookRejectReason, type Metrics } from '@zuz/domain';
import type { Market } from '@zuz/ports';
import { isPgError, PG, type Database } from '../db.ts';

/**
 * How long an event of a subscription no membership is linked to waits for the link (T-2025). The backlog measure counts it
 * only after that (T-2160).
 */
export const UNKNOWN_SUBSCRIPTION_WAIT_MS = 24 * 60 * 60_000;

/** The subscription a stored billing event names; null for every other row. */
const SUBSCRIPTION = `coalesce(e.payload->'event'->>'subscriptionId', e.payload->'event'->'subscription'->>'subscriptionId')`;
const UNLINKED = `(e.provider = 'stripe' and ${SUBSCRIPTION} is not null and not exists (select 1 from ops.external_ref x where x.entity_type = 'membership' and x.provider = 'stripe' and x.external_id = ${SUBSCRIPTION}))`;
/** The provider's time of the event; a row stored without it stands at its arrival. */
const HAPPENED = `coalesce((e.payload->'event'->>'occurredAt')::timestamptz, e.received_at)`;

export interface InboundEvent {
  provider: string;
  eventId: string;
  receivedAt: string;
  signatureOk: boolean;
  payload: unknown;
  processedAt?: string;
  error?: string;
}

interface Row {
  provider: string;
  event_id: string;
  received_at: string | Date;
  signature_ok: boolean;
  payload: unknown;
  processed_at: string | Date | null;
  error: string | null;
}

export class InboundEventStore {
  private readonly db: Database;
  /** The market whose API this is: every row written carries it (T-0027), and the sweeps read only its rows (T-0028). */
  private readonly market: Market;
  private readonly metrics: Metrics;
  constructor(db: Database, market: Market = 'IL', metrics: Metrics = stdoutMetrics) {
    this.db = db;
    this.market = market;
    this.metrics = guarded(metrics);
  }

  /** Counts one `webhook.rejected{provider,reason}`; also for a forged delivery refused before it has an event id to record. */
  countRejected(provider: string, reason?: string): void {
    this.metrics.webhookRejected(provider, webhookRejectReason(reason));
  }

  /**
   * Returns `duplicate: true` when the verified (provider, eventId) pair was already stored; the stored row wins.
   * A refused delivery is counted, set aside and answered as refused; it never stands in a genuine one's way.
   */
  async record(e: { provider: string; eventId: string; signatureOk: boolean; payload: unknown; receivedAt: Date; reason?: string }): Promise<{ duplicate: boolean; event: InboundEvent }> {
    if (!e.signatureOk) {
      // webhook.rejected{provider,reason} (T-0689): counted before the insert so a failing write does not lose it. The reason is mapped to a
      // closed set; the verifier's text, the event id and the payload never become a label.
      this.countRejected(e.provider, e.reason);
      await this.db.query('insert into ops.inbound_rejected (id, provider, event_id, received_at, payload, market) values ($1, $2, $3, $4, $5, $6)', [uuidv7(e.receivedAt), e.provider, e.eventId, e.receivedAt, JSON.stringify(e.payload), this.market]);
      return { duplicate: false, event: { provider: e.provider, eventId: e.eventId, receivedAt: e.receivedAt.toISOString(), signatureOk: false, payload: e.payload } };
    }
    try {
      await this.db.query('insert into ops.inbound_event (provider, event_id, received_at, signature_ok, payload, market) values ($1, $2, $3, $4, $5, $6)', [e.provider, e.eventId, e.receivedAt, e.signatureOk, JSON.stringify(e.payload), this.market]);
      return { duplicate: false, event: (await this.get(e.provider, e.eventId))! };
    } catch (err) {
      if (isPgError(err, PG.UNIQUE_VIOLATION)) return { duplicate: true, event: (await this.get(e.provider, e.eventId))! };
      throw err;
    }
  }

  async get(provider: string, eventId: string): Promise<InboundEvent | undefined> {
    const r = await this.db.query<Row>('select * from ops.inbound_event where provider = $1 and event_id = $2', [provider, eventId]);
    return r.rows[0] ? toEvent(r.rows[0]) : undefined;
  }

  /**
   * Success sets `processed_at`; an error leaves the event pending with the reason recorded. Neither branch reaches an event that is already
   * processed (T-0795), so a skip note survives: a replay that read the row as pending, losing a race with the worker job that applied it, must not un-apply it.
   */
  async markProcessed(provider: string, eventId: string, at: Date, error?: string): Promise<void> {
    if (error) await this.db.query('update ops.inbound_event set processed_at = null, error = $3 where provider = $1 and event_id = $2 and processed_at is null', [provider, eventId, error]);
    else await this.db.query('update ops.inbound_event set processed_at = $3, error = null where provider = $1 and event_id = $2 and processed_at is null', [provider, eventId, at]);
  }

  /** Processed for good with a note kept (T-0795): an event that can never apply (unknown subscription) leaves the pending set, its reason recorded. */
  async markSkipped(provider: string, eventId: string, at: Date, note: string): Promise<void> {
    await this.db.query('update ops.inbound_event set processed_at = $3, error = $4 where provider = $1 and event_id = $2', [provider, eventId, at, note]);
  }

  /** Verified events never processed or processed with an error, oldest first (the replay tool and the backlog alarm read this). */
  async pending(limit = 100, provider?: string): Promise<InboundEvent[]> {
    const r = await this.db.query<Row>(
      `select * from ops.inbound_event where signature_ok and processed_at is null and ($1::text is null or provider = $1) and market = $3 order by received_at limit $2`,
      [provider ?? null, limit, this.market],
    );
    return r.rows.map(toEvent);
  }

  /**
   * The pending billing events one run takes (T-2160). Each subscription's come in the provider's order, then as received; every
   * subscription's first comes before any subscription's second, so the events waiting behind one leave places for the others.
   * Subscriptions no membership is linked to take at most a quarter of `limit`.
   */
  async pendingBilling(limit: number): Promise<(InboundEvent & { subscriptionId?: string })[]> {
    const r = await this.db.query<Row & { subscription_id: string | null }>(
      `select * from (
         select p.*, row_number() over (partition by p.unlinked order by p.in_subscription, p.happened, p.received_at, p.event_id) as in_pool from (
           select e.*, ${SUBSCRIPTION} as subscription_id, ${UNLINKED} as unlinked, ${HAPPENED} as happened,
                  row_number() over (partition by coalesce(${SUBSCRIPTION}, e.event_id) order by ${HAPPENED}, e.received_at, e.event_id) as in_subscription
             from ops.inbound_event e where e.signature_ok and e.processed_at is null and e.provider = 'stripe' and e.market = $1
         ) p
       ) q where not q.unlinked or q.in_pool <= $2
       order by q.unlinked desc, q.in_subscription, q.happened, q.received_at, q.event_id limit $3`,
      [this.market, Math.floor(limit / 4), limit],
    );
    return r.rows.map((row) => ({ ...toEvent(row), ...(row.subscription_id !== null ? { subscriptionId: row.subscription_id } : {}) }));
  }

  /** How many pending billing events name a subscription no membership is linked to (T-2160). */
  async waitingForMembership(): Promise<number> {
    const r = await this.db.query<{ n: number }>(`select count(*)::int as n from ops.inbound_event e where e.signature_ok and e.processed_at is null and e.market = $1 and ${UNLINKED}`, [this.market]);
    return r.rows[0]?.n ?? 0;
  }

  /** Age of the oldest unprocessed verified event in ms (RUN-05 webhook backlog alert: over 5 minutes pages). */
  async lagMs(now: Date, provider?: string): Promise<number> {
    const r = await this.db.query<{ oldest: string | Date | null }>(
      `select min(e.received_at) as oldest from ops.inbound_event e
        where e.signature_ok and e.processed_at is null and e.market = $1 and ($2::text is null or e.provider = $2) and not (${UNLINKED} and e.received_at >= $3)`,
      [this.market, provider ?? null, new Date(now.getTime() - UNKNOWN_SUBSCRIPTION_WAIT_MS)],
    );
    const oldest = r.rows[0]?.oldest;
    return oldest ? now.getTime() - new Date(oldest).getTime() : 0;
  }

  /** Emits `webhook.lag_s{market}` (RUN-05 alert: over 5 minutes pages): the age of the oldest unapplied verified event, 0 when none. Called by the worker's metrics sweep. */
  async reportLag(now: Date): Promise<number> {
    const ms = await this.lagMs(now);
    this.metrics.webhookLag(Math.max(0, ms) / 1000, this.market);
    return ms;
  }
}

function toEvent(r: Row): InboundEvent {
  return {
    provider: r.provider,
    eventId: r.event_id,
    receivedAt: new Date(r.received_at).toISOString(),
    signatureOk: r.signature_ok,
    payload: r.payload,
    ...(r.processed_at ? { processedAt: new Date(r.processed_at).toISOString() } : {}),
    ...(r.error ? { error: r.error } : {}),
  };
}
