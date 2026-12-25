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

/** A delivery held under a lease. Each claim is one step of the retry ladder. */
export interface ClaimedDelivery {
  messageId: string;
  endpointId: string;
  /** Of the attempt this claim lists. It tells claims apart: after a hand-back the next claim has the same `position`. */
  attemptId: string;
  /** The delivery's place on the retry ladder, written by this claim. It is not the listed `attemptNumber`, which replays share. */
  position: number;
  /** Set by the first claim: no attempt is scheduled at or after it. */
  giveUpAt: string;
  body: string;
  messageCreatedAt: string;
  /** How many claims of this delivery, the ones just before this one, were handed back in a row. */
  handedBack: number;
}

/** The most one claim takes of one endpoint's due deliveries while other endpoints have due ones. */
export const ENDPOINT_SHARE = 5;

export interface Ladder {
  leaseMs: number;
  /** The wait after position n is `retryAfterMs[n - 1]`; a position with none is the last. */
  retryAfterMs: readonly number[];
  giveUpAfterMs: number;
}

/** Names one claim of one delivery. */
export type ClaimRef = Pick<ClaimedDelivery, 'messageId' | 'endpointId' | 'attemptId'>;

/** An outcome, without the number the list gives it. */
export type NewAttempt = Omit<DeliveryAttempt, 'attemptNumber'>;

export interface WebhookStore {
  /** Put-if-absent by endpoint id; answers what is stored. */
  addEndpoint(endpoint: StoredEndpoint): Promise<StoredEndpoint>;
  endpoint(endpointId: string): Promise<StoredEndpoint | undefined>;
  /**
   * False when there is no such endpoint. An inactive endpoint's deliveries are never claimed, and those stored before the call end with it:
   * none is due again, whatever a claim of theirs writes later.
   */
  deactivateEndpoint(endpointId: string): Promise<boolean>;
  /**
   * Put-if-absent by key: the message, and one delivery due at `createdAt` for each active endpoint of its institution
   * subscribed to its type. With `tx` every write goes through it.
   */
  addMessage(message: StoredMessage, tx?: EventsTx): Promise<void>;
  message(messageId: string): Promise<StoredMessage | undefined>;
  /**
   * Takes due deliveries of active endpoints: first at most ENDPOINT_SHARE of each endpoint, one of each in turn (every
   * endpoint's longest due, then every second, and so on), then, for the places left over, the longest due that remain.
   * Within one turn, and among those left over, the longest due comes first, then by message and by endpoint; the answer
   * is in the order taken. It does so atomically between callers, and in the same write moves each one place up
   * the ladder, lists a `pending` attempt under the next number of its message and endpoint, and sets what holds if no
   * outcome is ever recorded: the attempt failed when the lease ended, so the delivery is due again one rung after
   * `now + leaseMs`, or never when that place is the last or the time would reach `giveUpAt`.
   */
  claimDue(limit: number, now: Date, ladder: Ladder): Promise<ClaimedDelivery[]>;
  /**
   * In one step, only while `claim` is the delivery's latest and has no outcome: its pending attempt takes this one, keeping
   * its number, and the delivery moves on (`failed` is due again at `nextRetryAt`; any other status ends it).
   * Otherwise writes nothing and answers undefined.
   */
  recordDelivery(claim: ClaimRef, attempt: NewAttempt): Promise<DeliveryAttempt | undefined>;
  /**
   * For a claim that made no request. In one step, only while `claim` is the delivery's latest, has no outcome and its
   * endpoint is active: the delivery goes back to the place before the claim, without a give-up time when that was the first,
   * and is due at `dueAt`. The attempt leaves the list; its number is not given again. Otherwise writes nothing and answers false.
   */
  giveBack(claim: ClaimRef, dueAt: Date): Promise<boolean>;
  replayed(key: string): Promise<DeliveryAttempt | undefined>;
  /** Put-if-absent by key, under the next number of its message and endpoint; leaves the delivery as it is. */
  recordReplay(key: string, attempt: NewAttempt): Promise<DeliveryAttempt>;
  /** In the order the numbers were given, without the claims that were handed back. */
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
  /** Undefined when there is no secret; throws when that cannot be told or the secret cannot be read. */
  get(endpointId: string): Promise<WebhookSecret | undefined>;
  /**
   * Put-if-absent: never overwrites; answers the stored secret. A store that removes a secret by scheduling its deletion
   * (Secrets Manager) throws EventsError UNKNOWN_ENDPOINT while that deletion is pending; the in-memory store creates anew.
   */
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
