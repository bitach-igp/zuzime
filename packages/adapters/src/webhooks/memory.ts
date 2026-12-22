// In-memory WebhookStore and WebhookSecretStore, for tests. Each method runs without yielding, which is what makes the
// claim and the conditional writes atomic here.
import type { DeliveryAttempt, EventsTx } from '@zuz/ports';
import { ROTATION_KEY_MEMORY_MS, ROTATION_KEYS_KEPT, type ClaimedDelivery, type NewAttempt, type StoredEndpoint, type StoredMessage, type WebhookSecret, type WebhookSecretStore, type WebhookStore } from './types.ts';

interface Delivery {
  messageId: string;
  endpointId: string;
  /** Absent once the delivery has ended. */
  dueAt?: number;
  leaseUntil: number;
  claim: number;
  attemptsMade: number;
  giveUpAt?: string;
}

export class MemoryWebhookStore implements WebhookStore {
  private readonly endpoints = new Map<string, StoredEndpoint>();
  private readonly messages = new Map<string, StoredMessage>();
  private readonly deliveries: Delivery[] = [];
  private readonly log: DeliveryAttempt[] = [];
  private readonly replays = new Map<string, DeliveryAttempt>();

  async addEndpoint(endpoint: StoredEndpoint): Promise<StoredEndpoint> {
    if (!this.endpoints.has(endpoint.endpointId)) this.endpoints.set(endpoint.endpointId, { ...endpoint });
    return { ...this.endpoints.get(endpoint.endpointId)! };
  }

  async endpoint(endpointId: string): Promise<StoredEndpoint | undefined> {
    const found = this.endpoints.get(endpointId);
    return found && { ...found };
  }

  async deactivateEndpoint(endpointId: string): Promise<boolean> {
    const found = this.endpoints.get(endpointId);
    if (found) found.active = false;
    return found !== undefined;
  }

  async setPreviousSecretValidUntil(endpointId: string, until: string): Promise<void> {
    const found = this.endpoints.get(endpointId);
    if (found) found.previousSecretValidUntil = until;
  }

  async addMessage(message: StoredMessage, _tx?: EventsTx): Promise<void> {
    if (this.messages.has(message.messageId)) return;
    this.messages.set(message.messageId, { ...message });
    for (const e of this.endpoints.values()) {
      if (e.active && e.institutionId === message.institutionId && e.eventTypes.includes(message.type)) {
        this.deliveries.push({ messageId: message.messageId, endpointId: e.endpointId, dueAt: Date.parse(message.createdAt), leaseUntil: 0, claim: 0, attemptsMade: 0 });
      }
    }
  }

  async message(messageId: string): Promise<StoredMessage | undefined> {
    return this.messages.get(messageId);
  }

  async claimDue(limit: number, now: Date, leaseMs: number): Promise<ClaimedDelivery[]> {
    const at = now.getTime();
    const due = this.deliveries.filter((d) => d.dueAt !== undefined && d.dueAt <= at && d.leaseUntil <= at && this.endpoints.get(d.endpointId)?.active);
    return due
      .sort((a, b) => a.dueAt! - b.dueAt!)
      .slice(0, limit)
      .map((d) => {
        d.leaseUntil = at + leaseMs;
        d.claim += 1;
        return { messageId: d.messageId, endpointId: d.endpointId, claim: d.claim, attemptsMade: d.attemptsMade, ...(d.giveUpAt ? { giveUpAt: d.giveUpAt } : {}), body: this.messages.get(d.messageId)!.body };
      });
  }

  async recordDelivery(claim: Pick<ClaimedDelivery, 'messageId' | 'endpointId' | 'claim'>, attempt: NewAttempt, giveUpAt: string): Promise<DeliveryAttempt | undefined> {
    const d = this.deliveries.find((x) => x.messageId === claim.messageId && x.endpointId === claim.endpointId);
    if (!d || d.claim !== claim.claim || d.dueAt === undefined) return undefined;
    d.attemptsMade += 1;
    d.giveUpAt = giveUpAt;
    d.leaseUntil = 0;
    if (attempt.status === 'failed' && attempt.nextRetryAt) d.dueAt = Date.parse(attempt.nextRetryAt);
    else delete d.dueAt;
    return this.append(attempt);
  }

  async replayed(key: string): Promise<DeliveryAttempt | undefined> {
    const found = this.replays.get(key);
    return found && { ...found };
  }

  async recordReplay(key: string, attempt: NewAttempt): Promise<DeliveryAttempt> {
    if (!this.replays.has(key)) this.replays.set(key, this.append(attempt));
    return { ...this.replays.get(key)! };
  }

  async attempts(messageId: string): Promise<DeliveryAttempt[]> {
    return this.log.filter((a) => a.messageId === messageId).map((a) => ({ ...a }));
  }

  private append(attempt: NewAttempt): DeliveryAttempt {
    const before = this.log.filter((a) => a.messageId === attempt.messageId && a.endpointId === attempt.endpointId).length;
    const stored = { ...attempt, attemptNumber: before + 1 };
    this.log.push(stored);
    return { ...stored };
  }
}

export class MemoryWebhookSecrets implements WebhookSecretStore {
  private readonly secrets = new Map<string, { secret: WebhookSecret; keys: { hash: string; at: number }[] }>();

  async get(endpointId: string): Promise<WebhookSecret | undefined> {
    const found = this.secrets.get(endpointId);
    return found && { ...found.secret };
  }

  async create(endpointId: string, secret: string): Promise<WebhookSecret> {
    if (!this.secrets.has(endpointId)) this.secrets.set(endpointId, { secret: { current: secret }, keys: [] });
    return (await this.get(endpointId))!;
  }

  async rotate(endpointId: string, next: { secret: string; rotationKeyHash: string; rotatedAt: string; previousUntil: string }): Promise<WebhookSecret | undefined> {
    const found = this.secrets.get(endpointId);
    if (!found) return undefined;
    const at = Date.parse(next.rotatedAt);
    const remembered = found.keys.filter((k) => at - k.at < ROTATION_KEY_MEMORY_MS);
    if (!remembered.some((k) => k.hash === next.rotationKeyHash)) {
      found.secret = { current: next.secret, previous: found.secret.current, previousUntil: next.previousUntil };
      found.keys = [...remembered, { hash: next.rotationKeyHash, at }].slice(-ROTATION_KEYS_KEPT);
    }
    return this.get(endpointId);
  }

  async remove(endpointId: string): Promise<void> {
    this.secrets.delete(endpointId);
  }
}
