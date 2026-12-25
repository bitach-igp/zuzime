// In-memory WebhookStore and WebhookSecretStore, for tests. Each method runs without yielding, which is what makes the
// claim and the conditional writes atomic here.
import { randomUUID } from 'node:crypto';
import type { DeliveryAttempt, EventsTx } from '@zuz/ports';
import { ENDPOINT_SHARE, ROTATION_KEY_MEMORY_MS, ROTATION_KEYS_KEPT, type ClaimedDelivery, type ClaimRef, type Ladder, type NewAttempt, type RotatedSecret, type StoredEndpoint, type StoredMessage, type WebhookSecret, type WebhookSecretStore, type WebhookStore } from './types.ts';

interface Delivery {
  messageId: string;
  endpointId: string;
  /** Absent once the delivery has ended, as every delivery of an inactive endpoint has. */
  dueAt?: number;
  position: number;
  /** The claims handed back since the last one that was not. */
  handedBack: number;
  /** The latest claim's entry in the list, until its outcome is written. */
  listed?: DeliveryAttempt;
  giveUpAt?: string;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export class MemoryWebhookStore implements WebhookStore {
  private readonly endpoints = new Map<string, StoredEndpoint>();
  private readonly messages = new Map<string, StoredMessage>();
  private readonly deliveries: Delivery[] = [];
  private readonly log: DeliveryAttempt[] = [];
  /** Entries of `log` whose claim made no request: they keep their number and are not listed. */
  private readonly handedBack = new Set<DeliveryAttempt>();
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
    for (const d of this.deliveries) if (d.endpointId === endpointId) delete d.dueAt;
    return found !== undefined;
  }

  async addMessage(message: StoredMessage, _tx?: EventsTx): Promise<void> {
    if (this.messages.has(message.messageId)) return;
    this.messages.set(message.messageId, { ...message });
    for (const e of this.endpoints.values()) {
      if (e.active && e.institutionId === message.institutionId && e.eventTypes.includes(message.type)) {
        this.deliveries.push({ messageId: message.messageId, endpointId: e.endpointId, dueAt: Date.parse(message.createdAt), position: 0, handedBack: 0 });
      }
    }
  }

  async message(messageId: string): Promise<StoredMessage | undefined> {
    return this.messages.get(messageId);
  }

  async claimDue(limit: number, now: Date, ladder: Ladder): Promise<ClaimedDelivery[]> {
    const at = now.getTime();
    const due = this.deliveries.filter((d) => d.dueAt !== undefined && d.dueAt <= at);
    due.sort((a, b) => a.dueAt! - b.dueAt! || byText(a.messageId, b.messageId) || byText(a.endpointId, b.endpointId));
    const taken = new Map<string, number>();
    const share: { d: Delivery; turn: number }[] = [];
    const over: Delivery[] = [];
    for (const d of due) {
      const turn = (taken.get(d.endpointId) ?? 0) + 1;
      taken.set(d.endpointId, turn);
      if (turn > ENDPOINT_SHARE) over.push(d);
      else share.push({ d, turn });
    }
    // The sort is stable: within one turn the order by age stays.
    share.sort((a, b) => a.turn - b.turn);
    return [...share.map(({ d }) => d), ...over]
      .slice(0, limit)
      .map((d) => {
        d.position += 1;
        // The claim before this one has no outcome and was not handed back.
        if (d.listed) d.handedBack = 0;
        const { body, createdAt: messageCreatedAt } = this.messages.get(d.messageId)!;
        d.listed = this.append({ attemptId: `att_${randomUUID()}`, messageId: d.messageId, endpointId: d.endpointId, status: 'pending', at: now.toISOString() });
        const giveUpAt = (d.giveUpAt ??= new Date(at + ladder.giveUpAfterMs).toISOString());
        const wait = ladder.retryAfterMs[d.position - 1];
        if (wait !== undefined && at + ladder.leaseMs + wait < Date.parse(giveUpAt)) d.dueAt = at + ladder.leaseMs + wait;
        else delete d.dueAt;
        return { messageId: d.messageId, endpointId: d.endpointId, attemptId: d.listed.attemptId, position: d.position, giveUpAt, body, messageCreatedAt, handedBack: d.handedBack };
      });
  }

  async recordDelivery(claim: ClaimRef, attempt: NewAttempt): Promise<DeliveryAttempt | undefined> {
    const d = this.delivery(claim);
    if (!d?.listed || d.listed.attemptId !== claim.attemptId) return undefined;
    if (attempt.status === 'failed' && attempt.nextRetryAt && this.endpoints.get(d.endpointId)?.active) d.dueAt = Date.parse(attempt.nextRetryAt);
    else delete d.dueAt;
    const stored = { ...attempt, attemptId: d.listed.attemptId, attemptNumber: d.listed.attemptNumber };
    this.log[this.log.indexOf(d.listed)] = stored;
    delete d.listed;
    d.handedBack = 0;
    return { ...stored };
  }

  async giveBack(claim: ClaimRef, dueAt: Date): Promise<boolean> {
    const d = this.delivery(claim);
    if (!d?.listed || d.listed.attemptId !== claim.attemptId || !this.endpoints.get(d.endpointId)?.active) return false;
    if (d.position === 1) delete d.giveUpAt;
    d.position -= 1;
    d.handedBack += 1;
    d.dueAt = dueAt.getTime();
    this.handedBack.add(d.listed);
    delete d.listed;
    return true;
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
    return this.log.filter((a) => a.messageId === messageId && !this.handedBack.has(a)).map((a) => ({ ...a }));
  }

  private delivery(of: { messageId: string; endpointId: string }): Delivery | undefined {
    return this.deliveries.find((d) => d.messageId === of.messageId && d.endpointId === of.endpointId);
  }

  /** Adds an entry under the next number of its message and endpoint; answers the stored entry itself. */
  private append(attempt: NewAttempt): DeliveryAttempt {
    const last = Math.max(0, ...this.log.filter((a) => a.messageId === attempt.messageId && a.endpointId === attempt.endpointId).map((a) => a.attemptNumber));
    const stored = { ...attempt, attemptNumber: last + 1 };
    this.log.push(stored);
    return stored;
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

  async rotate(endpointId: string, next: { secret: string; rotationKeyHash: string; rotatedAt: string; previousUntil: string }): Promise<RotatedSecret | undefined> {
    const found = this.secrets.get(endpointId);
    if (!found) return undefined;
    const at = Date.parse(next.rotatedAt);
    const remembered = found.keys.filter((k) => at - k.at < ROTATION_KEY_MEMORY_MS);
    if (!remembered.some((k) => k.hash === next.rotationKeyHash)) {
      found.secret = { current: next.secret, previous: found.secret.current, previousUntil: next.previousUntil, rotatedAt: next.rotatedAt };
      found.keys = [...remembered, { hash: next.rotationKeyHash, at }].slice(-ROTATION_KEYS_KEPT);
    }
    // A remembered key was remembered by a rotation, which wrote both times.
    return (await this.get(endpointId)) as RotatedSecret;
  }

  async remove(endpointId: string): Promise<void> {
    this.secrets.delete(endpointId);
  }
}
