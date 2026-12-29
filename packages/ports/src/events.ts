// EventsPort (REQ-NOT-002): outbound Standard Webhooks to institutions. Headers webhook-id,
// webhook-timestamp, webhook-signature (HMAC-SHA256 "v1,<base64>"), per-endpoint secret with a 24 h
// rotation overlap, retries at 5 s, 5 m, 30 m, 2 h, 8 h, 24 h (then 72 h give-up), and a replay UI.

export type OutboundEventType =
  | 'member.onboarded'
  | 'membership.status_changed'
  | 'allowance.run.completed'
  | 'collection.paid'
  | 'payout.status_changed'
  | 'roster.import.completed';

export interface Endpoint {
  endpointId: string;
  institutionId: string;
  url: string;
  /** Standard Webhooks secret, "whsec_" + base64. Returned once at creation / rotation; stored encrypted. */
  secret: string;
  /** Previous secret, valid until this time (24 h overlap). */
  previousSecretValidUntil?: string;
  /** When the rotation that made `secret` happened; absent before the first. */
  rotatedAt?: string;
  eventTypes: readonly OutboundEventType[];
  active: boolean;
}

export interface OutboundEvent {
  type: OutboundEventType;
  institutionId: string;
  /** Thin payload: ids only; receivers fetch details (Tab 3 §5). */
  payload: Record<string, string>;
}

/** `pending`: the attempt was taken up and no outcome is recorded (yet, or at all). */
export type AttemptStatus = 'pending' | 'succeeded' | 'failed' | 'exhausted';

export interface DeliveryAttempt {
  attemptId: string;
  messageId: string;
  endpointId: string;
  attemptNumber: number;
  status: AttemptStatus;
  responseStatus?: number;
  at: string;
  nextRetryAt?: string;
}

/** The caller's open transaction: what a port writes in `send` goes through it, so it commits or rolls back with the caller. */
export interface EventsTx {
  query<R = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<{ rows: R[]; rowCount: number }>;
}

export interface RotatedEndpoint extends Endpoint {
  /** When the rotation that made `secret` happened: the latest one, also when an earlier key is repeated. */
  rotatedAt: string;
}

export interface EventsPort {
  /**
   * A repeat of the key creates nothing: it answers the endpoint with its current secret, and `rotatedAt` when a rotation made
   * that secret. The key of a deleted endpoint is UNKNOWN_ENDPOINT.
   */
  createEndpoint(input: { institutionId: string; url: string; eventTypes: readonly OutboundEventType[] }, idempotencyKey: string): Promise<Endpoint>;
  /**
   * The replaced secret stays valid for 24 h. A rotation with another key inside that time keeps only the secret it replaces:
   * the older one stops at once. A repeat of a key used in the last 24 h rotates nothing: it answers the current secret and the
   * time of the rotation that made it.
   */
  rotateSecret(endpointId: string, idempotencyKey: string): Promise<RotatedEndpoint>;
  /** Deactivates the endpoint at the provider: no later `send` targets it, and `replay` and `rotateSecret` answer UNKNOWN_ENDPOINT. Idempotent. */
  deleteEndpoint(endpointId: string, idempotencyKey: string): Promise<void>;
  /**
   * Enqueues to every active endpoint subscribed to the type. Idempotent by key: one message id per key.
   * `attempts` are those made during the call; a port that delivers later answers none, and `listAttempts` has them.
   */
  send(event: OutboundEvent, idempotencyKey: string, tx?: EventsTx): Promise<{ messageId: string; attempts: readonly DeliveryAttempt[] }>;
  /** Re-sends an existing message to one endpoint (replay UI). */
  replay(messageId: string, endpointId: string, idempotencyKey: string): Promise<DeliveryAttempt>;
  listAttempts(messageId: string): Promise<readonly DeliveryAttempt[]>;
}

export type EventsErrorCode = 'UNKNOWN_ENDPOINT' | 'UNKNOWN_MESSAGE' | 'VALIDATION_FAILED' | 'PROVIDER_UNAVAILABLE';

export class EventsError extends Error {
  readonly code: EventsErrorCode;
  constructor(
    code: EventsErrorCode,
    message: string,
  ) {
    super(message);
    this.code = code;
    this.name = 'EventsError';
  }
}

/** Retry schedule from REQ-NOT-002, in milliseconds after the previous attempt. */
export const RETRY_SCHEDULE_MS: readonly number[] = [5_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 8 * 3_600_000, 24 * 3_600_000];
