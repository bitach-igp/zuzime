// What the in-house events adapter keeps: its records (WebhookStore) and, apart from them, the signing secrets
// (WebhookSecretStore). No record of the first holds a secret, and no attempt holds more than a status number.
import type { DeliveryAttempt, EventsTx, OutboundEventType } from '@zuz/ports';

export interface StoredEndpoint {
  endpointId: string;
  institutionId: string;
  url: string;
  eventTypes: readonly OutboundEventType[];
  active: boolean;
}

export interface StoredMessage {
  messageId: string;
  key: string;
  institutionId: string;
  type: OutboundEventType;
  body: string;
  createdAt: string;
}

/** A delivery held under a lease. Each claim is one attempt of the retry ladder. */
export interface ClaimedDelivery {
  messageId: string;
  endpointId: string;
  /** The number of the attempt about to be made, written by this claim; only the latest claim may write an outcome. */
  attempt: number;
  /** Set by the first claim: no attempt is scheduled at or after it. */
  giveUpAt: string;
  body: string;
}

export interface Ladder {
  leaseMs: number;
  /** The wait after attempt n is `retryAfterMs[n - 1]`; an attempt with none is the last. */
  retryAfterMs: readonly number[];
  giveUpAfterMs: number;
}

/**
 * The store numbers attempts per message and endpoint: a delivery's is its claim's `attempt`, a replay's follows the last
 * one claimed or recorded, and neither repeats an earlier number.
 */
export type NewAttempt = Omit<DeliveryAttempt, 'attemptNumber'>;

export interface WebhookStore {
  /** Put-if-absent by endpoint id; answers what is stored. */
  addEndpoint(endpoint: StoredEndpoint): Promise<StoredEndpoint>;
  endpoint(endpointId: string): Promise<StoredEndpoint | undefined>;
  /** False when there is no such endpoint. An inactive endpoint's deliveries are never claimed. */
  deactivateEndpoint(endpointId: string): Promise<boolean>;
  /**
   * Put-if-absent by key: the message, and one delivery due at `createdAt` for each active endpoint of its institution
   * subscribed to its type. With `tx` every write goes through it.
   */
  addMessage(message: StoredMessage, tx?: EventsTx): Promise<void>;
  message(messageId: string): Promise<StoredMessage | undefined>;
  /**
   * Takes due deliveries of active endpoints, atomically between callers, and in the same write counts the attempt and
   * sets what holds if no outcome is ever recorded: the attempt failed when the lease ended, so the delivery is due again
   * one rung after `now + leaseMs`, or never when that attempt is the last or the time would reach `giveUpAt`.
   */
  claimDue(limit: number, now: Date, ladder: Ladder): Promise<ClaimedDelivery[]>;
  /**
   * In one step, only while `claim.attempt` is still the delivery's latest: stores the attempt and moves the delivery on
   * (`failed` is due again at `nextRetryAt`; any other status ends it). Otherwise writes nothing and answers undefined.
   */
  recordDelivery(claim: Pick<ClaimedDelivery, 'messageId' | 'endpointId' | 'attempt'>, attempt: NewAttempt): Promise<DeliveryAttempt | undefined>;
  replayed(key: string): Promise<DeliveryAttempt | undefined>;
  /** Put-if-absent by key; leaves the delivery's schedule as it is. */
  recordReplay(key: string, attempt: NewAttempt): Promise<DeliveryAttempt>;
  attempts(messageId: string): Promise<DeliveryAttempt[]>;
}

export interface WebhookSecret {
  current: string;
  previous?: string;
  /** When `previous` stops verifying. */
  previousUntil?: string;
  /** When `current` was made by a rotation; absent before the first. */
  rotatedAt?: string;
}

export type RotatedSecret = WebhookSecret & { rotatedAt: string; previousUntil: string };

/** A rotation key is remembered this long, and at most this many of them for one endpoint (the oldest goes first). */
export const ROTATION_KEY_MEMORY_MS = 24 * 3_600_000;
export const ROTATION_KEYS_KEPT = 100;

export interface WebhookSecretStore {
  get(endpointId: string): Promise<WebhookSecret | undefined>;
  /** Put-if-absent: never overwrites; answers the stored secret. */
  create(endpointId: string, secret: string): Promise<WebhookSecret>;
  /**
   * `current` becomes `previous` and `secret` the current one, atomically. A call whose key hash is among those remembered
   * (ROTATION_KEY_MEMORY_MS before `rotatedAt`, ROTATION_KEYS_KEPT) changes nothing and answers the secrets as they are.
   * Undefined when there is no secret: a rotation never creates one.
   */
  rotate(endpointId: string, next: { secret: string; rotationKeyHash: string; rotatedAt: string; previousUntil: string }): Promise<RotatedSecret | undefined>;
  /** Success when already gone. */
  remove(endpointId: string): Promise<void>;
}
