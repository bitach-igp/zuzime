// The in-house events adapter (REQ-NOT-002, ADR-008): Standard Webhooks. `send` only writes; `deliverDue` posts what is
// due under a lease, so delivery is at least once with one `webhook-id`. The transport checks the address at every
// request and follows no redirect. No secret, body or receiver's text leaves here in an error, a log or an attempt.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventsError, RETRY_SCHEDULE_MS, signStandardWebhook, type Clock, type DeliveryAttempt, type Endpoint, type EventsPort, type EventsTx, type OutboundEvent, type OutboundEventType, type RotatedEndpoint } from '@zuz/ports';
import type { pinnedHttps } from '../https/pinned.ts';
import type { ClaimedDelivery, StoredEndpoint, WebhookSecretStore, WebhookStore } from './types.ts';

export type WebhookTransport = ReturnType<typeof pinnedHttps>;

const REQUEST_DEADLINE_MS = 3_000;
const MAX_RESPONSE_BYTES = 1_024;
const ROTATION_OVERLAP_MS = 24 * 3_600_000;
const GIVE_UP_AFTER_MS = 72 * 3_600_000;
const AT_A_TIME = 10;
export const LEASE_MS = 60_000;
/** The most one call claims: posted ten at a time within the request deadline, well inside the lease. */
export const MAX_BATCH = 50;

export interface DeliveryCounts {
  succeeded: number;
  /** Not delivered, to be sent again. */
  failed: number;
  /** Not delivered, and not sent again. */
  exhausted: number;
  /** Claimed, with no outcome written: the claim's own place on the ladder stands. */
  unrecorded: number;
}

const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
const newSecret = (): string => `whsec_${randomBytes(32).toString('base64')}`;
const unknownEndpoint = (): EventsError => new EventsError('UNKNOWN_ENDPOINT', 'No such webhook endpoint');

export interface InHouseEventsDeps {
  store: WebhookStore;
  secrets: WebhookSecretStore;
  transport: WebhookTransport;
  clock: Clock;
}

export class InHouseEvents implements EventsPort {
  private readonly d: InHouseEventsDeps;
  private readonly replaying = new Map<string, Promise<DeliveryAttempt>>();
  constructor(deps: InHouseEventsDeps) {
    this.d = deps;
  }

  async createEndpoint(input: { institutionId: string; url: string; eventTypes: readonly OutboundEventType[] }, key: string): Promise<Endpoint> {
    if (!/^https:\/\//.test(input.url)) throw new EventsError('VALIDATION_FAILED', 'Endpoints must be https');
    const endpointId = `whe_${hash(key).slice(0, 32)}`;
    if ((await this.d.store.endpoint(endpointId))?.active === false) throw unknownEndpoint();
    const secret = await this.d.secrets.create(endpointId, newSecret());
    const stored = await this.d.store.addEndpoint({ endpointId, institutionId: input.institutionId, url: input.url, eventTypes: input.eventTypes, active: true });
    // A delete may have finished while the secret was being written.
    if (!stored.active) {
      await this.d.secrets.remove(endpointId);
      throw unknownEndpoint();
    }
    return { ...stored, secret: secret.current };
  }

  async rotateSecret(endpointId: string, key: string): Promise<RotatedEndpoint> {
    const endpoint = await this.activeEndpoint(endpointId);
    const now = this.d.clock.now();
    const secret = await this.d.secrets.rotate(endpointId, { secret: newSecret(), rotationKeyHash: hash(key), rotatedAt: now.toISOString(), previousUntil: new Date(now.getTime() + ROTATION_OVERLAP_MS).toISOString() });
    if (!secret) throw unknownEndpoint();
    return { ...endpoint, secret: secret.current, previousSecretValidUntil: secret.previousUntil, rotatedAt: secret.rotatedAt };
  }

  /** The endpoint goes inactive first, so no claim or request starts for it; then its secret is removed. */
  async deleteEndpoint(endpointId: string, _key: string): Promise<void> {
    if (!(await this.d.store.deactivateEndpoint(endpointId))) throw unknownEndpoint();
    await this.d.secrets.remove(endpointId);
  }

  async send(event: OutboundEvent, key: string, tx?: EventsTx): Promise<{ messageId: string; attempts: readonly DeliveryAttempt[] }> {
    const messageId = `msg_${hash(key).slice(0, 32)}`;
    const createdAt = this.d.clock.now().toISOString();
    const body = JSON.stringify({ type: event.type, timestamp: createdAt, data: event.payload });
    await this.d.store.addMessage({ messageId, key, institutionId: event.institutionId, type: event.type, body, createdAt }, tx);
    return { messageId, attempts: [] };
  }

  /**
   * One request now, outside the retry ladder. Calls with one key that overlap in this process share the request; in two
   * processes each may post, with the one `webhook-id`, and the first recorded attempt is the answer to the key.
   */
  replay(messageId: string, endpointId: string, key: string): Promise<DeliveryAttempt> {
    let running = this.replaying.get(key);
    if (!running) {
      running = this.replayOnce(messageId, endpointId, key).finally(() => this.replaying.delete(key));
      this.replaying.set(key, running);
    }
    return running;
  }

  private async replayOnce(messageId: string, endpointId: string, key: string): Promise<DeliveryAttempt> {
    const prior = await this.d.store.replayed(key);
    if (prior) return prior;
    const message = await this.d.store.message(messageId);
    if (!message) throw new EventsError('UNKNOWN_MESSAGE', 'No such webhook message');
    await this.activeEndpoint(endpointId);
    const answer = await this.post(endpointId, messageId, message.body);
    if (!answer) throw unknownEndpoint();
    return this.d.store.recordReplay(key, { ...this.newAttempt(messageId, endpointId, answer), status: answer.ok ? 'succeeded' : 'exhausted' });
  }

  async listAttempts(messageId: string): Promise<readonly DeliveryAttempt[]> {
    if (!(await this.d.store.message(messageId))) throw new EventsError('UNKNOWN_MESSAGE', 'No such webhook message');
    return this.d.store.attempts(messageId);
  }

  /**
   * Claims up to `limit` due deliveries (MAX_BATCH at most), posts them ten at a time and counts them. A claim is an
   * attempt: with no outcome written, the delivery comes back on the ladder and is posted seven times at most.
   */
  async deliverDue(limit: number, now: Date): Promise<DeliveryCounts> {
    const queue = await this.d.store.claimDue(Math.min(limit, MAX_BATCH), now, { leaseMs: LEASE_MS, retryAfterMs: RETRY_SCHEDULE_MS, giveUpAfterMs: GIVE_UP_AFTER_MS });
    const counts: DeliveryCounts = { succeeded: 0, failed: 0, exhausted: 0, unrecorded: 0 };
    const work = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const outcome = await this.deliver(next).catch(() => 'unrecorded' as const);
        if (outcome) counts[outcome] += 1;
      }
    };
    await Promise.all(Array.from({ length: Math.min(AT_A_TIME, queue.length) }, work));
    return counts;
  }

  /** Undefined when nothing was to be sent. */
  private async deliver(claim: ClaimedDelivery): Promise<keyof DeliveryCounts | undefined> {
    const answer = await this.post(claim.endpointId, claim.messageId, claim.body);
    if (!answer) return undefined;
    const at = this.d.clock.now().getTime();
    const wait = RETRY_SCHEDULE_MS[claim.position - 1];
    const retry = !answer.ok && wait !== undefined && at + wait < Date.parse(claim.giveUpAt);
    const status = answer.ok ? 'succeeded' : retry ? 'failed' : 'exhausted';
    const kept = await this.d.store.recordDelivery(claim, {
      ...this.newAttempt(claim.messageId, claim.endpointId, answer),
      status,
      ...(retry ? { nextRetryAt: new Date(at + wait).toISOString() } : {}),
    });
    return kept ? status : 'unrecorded';
  }

  /** Undefined when the endpoint was deleted: nothing is sent. A request that got no answer has no status. */
  private async post(endpointId: string, messageId: string, body: string): Promise<{ ok: boolean; responseStatus?: number } | undefined> {
    const secret = await this.d.secrets.get(endpointId).catch(() => undefined);
    // Read after the secret, so a delete made while it was being fetched stops the request.
    const endpoint = await this.d.store.endpoint(endpointId);
    if (!endpoint?.active) return undefined;
    if (!secret) return { ok: false };
    const now = this.d.clock.now();
    const timestamp = Math.floor(now.getTime() / 1000);
    const secrets = [secret.current, ...(secret.previous && secret.previousUntil && Date.parse(secret.previousUntil) > now.getTime() ? [secret.previous] : [])];
    try {
      const response = await this.d.transport(endpoint.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'webhook-id': messageId,
          'webhook-timestamp': String(timestamp),
          'webhook-signature': secrets.map((s) => signStandardWebhook(s, messageId, timestamp, body)).join(' '),
        },
        body,
        deadlineMs: REQUEST_DEADLINE_MS,
        maxBytes: MAX_RESPONSE_BYTES,
      });
      return { ok: response.status >= 200 && response.status < 300, responseStatus: response.status };
    } catch {
      return { ok: false };
    }
  }

  private newAttempt(messageId: string, endpointId: string, answer: { responseStatus?: number }) {
    return { attemptId: `att_${randomUUID()}`, messageId, endpointId, at: this.d.clock.now().toISOString(), ...(answer.responseStatus === undefined ? {} : { responseStatus: answer.responseStatus }) };
  }

  private async activeEndpoint(endpointId: string): Promise<StoredEndpoint> {
    const endpoint = await this.d.store.endpoint(endpointId);
    if (!endpoint?.active) throw unknownEndpoint();
    return endpoint;
  }
}
