// What the in-house events adapter keeps: its records (WebhookStore) and, apart from them, the signing secrets
// (WebhookSecretStore). No record of the first holds a secret, and no attempt holds more than a status number.
import type { DeliveryAttempt, EventsTx, OutboundEventType } from '@zuz/ports';

export interface StoredEndpoint {
  endpointId: string;
  institutionId: string;
  url: string;
  eventTypes: readonly OutboundEventType[];
  active: boolean;
  previousSecretValidUntil?: string;
}

export interface StoredMessage {
  messageId: string;
  key: string;
  institutionId: string;
  type: OutboundEventType;
  body: string;
  createdAt: string;
}

/** A delivery held under a lease. `claim` numbers the claims of this delivery, so only the latest may write its outcome. */
export interface ClaimedDelivery {
  messageId: string;
  endpointId: string;
  claim: number;
  /** Attempts of the retry ladder already recorded; replays are not counted. */
  attemptsMade: number;
  /** Set by the first recorded attempt: an attempt that would fall after it is not scheduled. */
  giveUpAt?: string;
  body: string;
}

/** The store numbers attempts in the order it records them, per message and endpoint. */
export type NewAttempt = Omit<DeliveryAttempt, 'attemptNumber'>;

export interface WebhookStore {
  /** Put-if-absent by endpoint id; answers what is stored. */
  addEndpoint(endpoint: StoredEndpoint): Promise<StoredEndpoint>;
  endpoint(endpointId: string): Promise<StoredEndpoint | undefined>;
  /** False when there is no such endpoint. An inactive endpoint's deliveries are never claimed. */
  deactivateEndpoint(endpointId: string): Promise<boolean>;
  setPreviousSecretValidUntil(endpointId: string, until: string): Promise<void>;
  /**
   * Put-if-absent by key: the message, and one delivery due at `createdAt` for each active endpoint of its institution
   * subscribed to its type. With `tx` every write goes through it.
   */
  addMessage(message: StoredMessage, tx?: EventsTx): Promise<void>;
  message(messageId: string): Promise<StoredMessage | undefined>;
  /** Due deliveries of active endpoints with no live lease, leased until `now + leaseMs`. Atomic between callers. */
  claimDue(limit: number, now: Date, leaseMs: number): Promise<ClaimedDelivery[]>;
  /**
   * In one step, only while `claim` is still the delivery's latest: stores the attempt, ends the lease and moves the
   * delivery on (`failed` is due again at `nextRetryAt`; any other status ends it). Otherwise writes nothing and
   * answers undefined.
   */
  recordDelivery(claim: Pick<ClaimedDelivery, 'messageId' | 'endpointId' | 'claim'>, attempt: NewAttempt, giveUpAt: string): Promise<DeliveryAttempt | undefined>;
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
}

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
  rotate(endpointId: string, next: { secret: string; rotationKeyHash: string; rotatedAt: string; previousUntil: string }): Promise<WebhookSecret | undefined>;
  /** Success when already gone. */
  remove(endpointId: string): Promise<void>;
}
