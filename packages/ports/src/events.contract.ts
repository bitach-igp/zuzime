// EventsPort contract (TST-NOT-002 at the port layer): Standard Webhooks headers, exact retry
// schedule, replay, secret rotation with overlap. A port may deliver inside `send` or later: `settle` runs
// what is due, and attempts are read through `listAttempts`.
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EventsError, RETRY_SCHEDULE_MS, type EventsPort } from './events.ts';

export interface EventsContractOptions {
  /** A receiver url that returns 500 for every delivery. */
  failingUrl: string;
  goodUrl: string;
  /** Runs the deliveries that are due after `send` or `replay`; nothing to do for a port that delivers as it sends. */
  settle: (port: EventsPort) => Promise<void>;
  /** Returns the last signed request the port sent (simulator: `delivered`; sandbox: a request bin). */
  lastRequest: (port: EventsPort) => Promise<{ headers: Record<string, string>; body: string }>;
  /** Advances time and runs due retries; returns the attempts it produced. */
  runRetriesAfter: (port: EventsPort, ms: number) => Promise<readonly { attemptNumber: number; status: string }[]>;
}

export function eventsContract(name: string, make: () => EventsPort, opts: EventsContractOptions): void {
  describe(`EventsPort contract: ${name}`, () => {
    const event = { type: 'collection.paid' as const, institutionId: 'org_1', payload: { collectionItemId: 'ci_1' } };

    it('signs deliveries per Standard Webhooks and sends once per key', async () => {
      const port = make();
      const ep = await port.createEndpoint({ institutionId: 'org_1', url: opts.goodUrl, eventTypes: ['collection.paid'] }, 'ep-1');
      expect(ep.secret).toMatch(/^whsec_/);
      const a = await port.send(event, 'send-1');
      const b = await port.send(event, 'send-1');
      expect(b.messageId).toBe(a.messageId);
      await opts.settle(port);
      expect((await port.listAttempts(a.messageId)).map((x) => x.status)).toEqual(['succeeded']);
      const req = await opts.lastRequest(port);
      expect(req.headers['webhook-id']).toBe(a.messageId);
      expect(req.headers['webhook-timestamp']).toMatch(/^\d+$/);
      const expected = `v1,${createHmac('sha256', Buffer.from(ep.secret.slice(6), 'base64')).update(`${a.messageId}.${req.headers['webhook-timestamp']}.${req.body}`).digest('base64')}`;
      expect(req.headers['webhook-signature']).toBe(expected);
      expect(JSON.parse(req.body)).toMatchObject({ type: 'collection.paid', data: { collectionItemId: 'ci_1' } });
    });

    it('a 500 from the receiver retries at 5 s, 5 m, 30 m, 2 h, 8 h, 24 h and then gives up (REQ-NOT-002)', async () => {
      const port = make();
      await port.createEndpoint({ institutionId: 'org_1', url: opts.failingUrl, eventTypes: ['collection.paid'] }, 'ep-2');
      const sent = await port.send(event, 'send-2');
      await opts.settle(port);
      const [attempt] = await port.listAttempts(sent.messageId);
      expect(attempt).toMatchObject({ status: 'failed', attemptNumber: 1 });
      expect(Date.parse(attempt!.nextRetryAt!) - Date.parse(attempt!.at)).toBe(RETRY_SCHEDULE_MS[0]);
      let n = 2;
      for (const ms of RETRY_SCHEDULE_MS) {
        const produced = await opts.runRetriesAfter(port, ms);
        expect(produced.map((p) => p.attemptNumber)).toContain(n);
        n += 1;
      }
      const all = await port.listAttempts(sent.messageId);
      expect(all.at(-1)).toMatchObject({ attemptNumber: 7, status: 'exhausted' });
      expect(await opts.runRetriesAfter(port, 72 * 3_600_000)).toEqual([]);
    });

    it('replay re-sends an existing message to one endpoint, idempotently', async () => {
      const port = make();
      const ep = await port.createEndpoint({ institutionId: 'org_1', url: opts.goodUrl, eventTypes: ['collection.paid'] }, 'ep-3');
      const sent = await port.send(event, 'send-3');
      await opts.settle(port);
      const r1 = await port.replay(sent.messageId, ep.endpointId, 'replay-1');
      await opts.settle(port);
      const r2 = await port.replay(sent.messageId, ep.endpointId, 'replay-1');
      expect(r2).toEqual(r1);
      expect(r1.attemptNumber).toBe(2);
      expect((await port.listAttempts(sent.messageId)).length).toBe(2);
    });

    it('rotating a secret keeps the previous one valid for 24 h', async () => {
      const port = make();
      const ep = await port.createEndpoint({ institutionId: 'org_1', url: opts.goodUrl, eventTypes: ['collection.paid'] }, 'ep-4');
      const rotated = await port.rotateSecret(ep.endpointId, 'rot-1');
      expect(rotated.secret).not.toBe(ep.secret);
      expect(rotated.previousSecretValidUntil).toBeTruthy();
      expect(Date.parse(rotated.previousSecretValidUntil!) - Date.parse(rotated.rotatedAt)).toBe(24 * 3_600_000);
      expect(await port.rotateSecret(ep.endpointId, 'rot-1')).toEqual(rotated);
      const again = await port.rotateSecret(ep.endpointId, 'rot-2');
      expect(again.secret).not.toBe(rotated.secret);
      // The first key again: nothing rotates, and the answer is the current secret with the time it was made.
      expect(await port.rotateSecret(ep.endpointId, 'rot-1')).toEqual(again);
    });

    it('a repeated creation answers the same endpoint and secret, with `rotatedAt` once a rotation made the secret (TST-NOT-002)', async () => {
      const port = make();
      const create = () => port.createEndpoint({ institutionId: 'org_1', url: opts.goodUrl, eventTypes: ['collection.paid'] }, 'ep-9');
      const first = await create();
      const repeat = await create();
      expect(repeat).toMatchObject({ endpointId: first.endpointId, secret: first.secret });
      expect(first.rotatedAt).toBeUndefined();
      expect(repeat.rotatedAt).toBeUndefined();
      const rotated = await port.rotateSecret(first.endpointId, 'rot-9');
      expect(await create()).toMatchObject({ endpointId: first.endpointId, secret: rotated.secret, rotatedAt: rotated.rotatedAt });
    });

    it('a deleted endpoint is no longer sent to, replayed or rotated, and delete is idempotent', async () => {
      const port = make();
      const gone = await port.createEndpoint({ institutionId: 'org_1', url: opts.goodUrl, eventTypes: ['collection.paid'] }, 'ep-6');
      const kept = await port.createEndpoint({ institutionId: 'org_1', url: `${opts.goodUrl}?kept=1`, eventTypes: ['collection.paid'] }, 'ep-7');
      const before = await port.send(event, 'send-6');
      await opts.settle(port);
      await port.rotateSecret(gone.endpointId, 'rot-before');
      await port.deleteEndpoint(gone.endpointId, 'del-1');
      await port.deleteEndpoint(gone.endpointId, 'del-1');
      await expect(port.createEndpoint({ institutionId: 'org_1', url: opts.goodUrl, eventTypes: ['collection.paid'] }, 'ep-6')).rejects.toMatchObject({ code: 'UNKNOWN_ENDPOINT' });
      const after = await port.send(event, 'send-7');
      await opts.settle(port);
      expect((await port.listAttempts(after.messageId)).map((a) => a.endpointId)).toEqual([kept.endpointId]);
      await expect(port.replay(before.messageId, gone.endpointId, 'replay-6')).rejects.toMatchObject({ code: 'UNKNOWN_ENDPOINT' });
      await expect(port.rotateSecret(gone.endpointId, 'rot-6')).rejects.toMatchObject({ code: 'UNKNOWN_ENDPOINT' });
      await expect(port.rotateSecret(gone.endpointId, 'rot-before')).rejects.toMatchObject({ code: 'UNKNOWN_ENDPOINT' });
      await port.createEndpoint({ institutionId: 'org_1', url: `${opts.goodUrl}?new=1`, eventTypes: ['collection.paid'] }, 'ep-8');
      const last = await port.send(event, 'send-8');
      await opts.settle(port);
      expect((await port.listAttempts(last.messageId)).map((a) => a.endpointId)).not.toContain(gone.endpointId);
    });

    it('rejects non-https endpoints and unknown ids', async () => {
      const port = make();
      await expect(port.createEndpoint({ institutionId: 'org_1', url: 'http://insecure.example', eventTypes: [] }, 'ep-5')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      await expect(port.listAttempts('nope')).rejects.toBeInstanceOf(EventsError);
    });
  });
}
