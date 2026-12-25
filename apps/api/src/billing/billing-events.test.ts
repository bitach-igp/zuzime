// T-0794: POST /hooks/stripe verifies a Stripe billing webhook with the adapter's own 5-minute replay window and stores it, applying
// nothing in the API (the worker job of T-0795 applies). Bound only when billing is a real (not `sim`) binding, and answering 404 while
// `billing.stripe` is off. The Stripe adapter here is the real one, bound through the registry's Stripe override; no network is used:
// parseWebhook only checks the signature and maps the event.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret } from '@zuz/domain';
import { fixedClock, type AdvanceableClock } from '@zuz/ports';
import { signStripePayload } from '@zuz/adapters/stripe';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import type { FeatureFlags } from './capabilities.ts';
import { createRegistry } from '../registry.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';

const NOW = new Date('2026-12-07T10:00:00Z');
const SECRET = 'whsec_t0794_test';
const flagState = { on: true };
const flags: FeatureFlags = { isOn: (k) => k === 'billing.stripe' && flagState.on, keys: () => ['billing.stripe'] };

let db: TestDatabase;
let app: App;
let simApp: App;

const nowSeconds = () => Math.floor(NOW.getTime() / 1000);
const stripeEvent = (id: string, type: string, object: Record<string, unknown>) => JSON.stringify({ id, object: 'event', type, data: { object } });
const failed = (id: string) => stripeEvent(id, 'invoice.payment_failed', { id: `in_${id}`, object: 'invoice', subscription: 'sub_1', attempt_count: 2 });
const hook = (rawBody: string, headers: Record<string, string>, theApp: App = app) => dispatch(theApp, { method: 'POST', url: '/v1/hooks/stripe', headers, rawBody, now: NOW });
const signed = (rawBody: string, at: number = nowSeconds(), secret: string = SECRET) => ({ 'stripe-signature': signStripePayload(secret, rawBody, at) });
const rows = async (eventId: string) =>
  (await db.query<{ processed_at: Date | null; payload: unknown }>("select processed_at, payload from ops.inbound_event where provider = 'stripe' and event_id = $1", [eventId])).rows;
const rejected = async (eventId: string) => (await db.query<{ payload: unknown }>("select payload from ops.inbound_rejected where provider = 'stripe' and event_id = $1", [eventId])).rows;

beforeAll(async () => {
  db = await createTestDatabase();
  const clock = fixedClock(NOW.toISOString()) as AdvanceableClock;
  const { registry } = createRegistry('sandbox', clock, { funding: { provider: 'stripe', secretKey: new Secret('sk_test_t0794'), webhookSecrets: [new Secret(SECRET)], planProducts: {} } });
  const base = { db, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags };
  app = createApp({ ...base, registry });
  simApp = createApp({ ...base, registry: new SimulatorHost().registry });
}, 120_000);
afterAll(async () => db.close());

describe('POST /hooks/stripe (T-0794)', () => {
  it('stores a correctly signed invoice.payment_failed once, unprocessed, holding the parsed event only', async () => {
    flagState.on = true;
    const raw = failed('evt_ok_1');
    const res = await hook(raw, signed(raw));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ eventId: 'evt_ok_1', duplicate: false });
    const stored = await rows('evt_ok_1');
    expect(stored).toHaveLength(1);
    expect(stored[0]!.processed_at).toBeNull();
    expect(stored[0]!.payload).toEqual({ event: { eventId: 'evt_ok_1', type: 'invoice.payment_failed', subscriptionId: 'sub_1', attempt: 2, invoiceId: 'in_evt_ok_1' } });
    // The worker's backlog sees it until T-0795 applies it.
    expect((await app.services.inbound.pending(100, 'stripe')).map((e) => e.eventId)).toContain('evt_ok_1');
  });

  it('keeps an invoice.paid amount as wire money (bigint-safe)', async () => {
    const raw = stripeEvent('evt_paid_1', 'invoice.paid', /* Stripe's own wire JSON */ JSON.parse('{"id":"in_paid","object":"invoice","subscription":"sub_1","amount_paid":1999,"currency":"usd"}') as Record<string, unknown>);
    expect((await hook(raw, signed(raw))).status).toBe(200);
    expect((await rows('evt_paid_1'))[0]!.payload).toEqual({ event: { eventId: 'evt_paid_1', type: 'invoice.paid', subscriptionId: 'sub_1', amount: { minor: '1999', currency: 'USD' }, invoiceId: 'in_paid' } });
  });

  it('answers 401 to a forged signature and to a timestamp older than 5 minutes, and stores no event', async () => {
    const forged = failed('evt_forged');
    expect((await hook(forged, signed(forged, nowSeconds(), 'whsec_wrong'))).status).toBe(401);
    expect(await rows('evt_forged')).toHaveLength(0);
    const stale = failed('evt_stale');
    expect((await hook(stale, signed(stale, nowSeconds() - 301))).status).toBe(401);
    expect(await rows('evt_stale')).toHaveLength(0);
    // The forensic copy of a refused delivery does not keep its body either.
    expect((await rejected('evt_forged')).map((r) => r.payload)).toEqual([{}]);
    expect((await rejected('evt_stale')).map((r) => r.payload)).toEqual([{}]);
  });

  it('answers 401 to a delivery with no stripe-signature header, keeping only the empty forensic row', async () => {
    const raw = failed('evt_unsigned');
    expect((await hook(raw, {})).status).toBe(401);
    expect(await rows('evt_unsigned')).toHaveLength(0);
    expect((await rejected('evt_unsigned')).map((r) => r.payload)).toEqual([{}]);
  });

  it('answers duplicate: true to the same event id twice and keeps one row', async () => {
    const raw = failed('evt_dup');
    expect((await hook(raw, signed(raw))).body).toMatchObject({ duplicate: false });
    const again = await hook(raw, signed(raw));
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ eventId: 'evt_dup', duplicate: true });
    expect(await rows('evt_dup')).toHaveLength(1);
  });

  it('answers 404 and stores nothing with billing.stripe off, or with billing on its simulator', async () => {
    flagState.on = false;
    const raw = failed('evt_off');
    expect((await hook(raw, signed(raw))).status).toBe(404);
    flagState.on = true;
    const sim = failed('evt_sim');
    expect((await hook(sim, signed(sim), simApp)).status).toBe(404);
    for (const id of ['evt_off', 'evt_sim']) {
      expect(await rows(id)).toHaveLength(0);
      expect(await rejected(id)).toHaveLength(0);
    }
  });

  it('stores an event type the port does not map and leaves it for the job to skip, never an exception', async () => {
    const raw = stripeEvent('evt_unmapped', 'charge.refunded', { id: 'ch_1', object: 'charge' });
    const res = await hook(raw, signed(raw));
    expect(res.status).toBe(200);
    const stored = await rows('evt_unmapped');
    expect(stored).toHaveLength(1);
    expect(stored[0]!.processed_at).toBeNull();
    expect(stored[0]!.payload).toEqual({ unmapped: { code: 'INVALID_STATE', type: 'charge.refunded' } });
  });

  it('answers 5xx to a signed invoice.paid the adapter cannot read (no subscription) and stores nothing, so Stripe retries', async () => {
    const raw = stripeEvent('evt_nosub', 'invoice.paid', /* Stripe's own wire JSON */ JSON.parse('{"id":"in_nosub","object":"invoice","amount_paid":1999,"currency":"usd"}') as Record<string, unknown>);
    const res = await hook(raw, signed(raw));
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(await rows('evt_nosub')).toHaveLength(0);
    expect(await rejected('evt_nosub')).toHaveLength(0);
  });
});

describe('the order of a subscription\'s events (T-2160)', () => {
  it('the stored event keeps the invoice\'s id and the provider\'s time', async () => {
    const raw = JSON.stringify({ id: 'evt_timed', object: 'event', type: 'invoice.payment_failed', created: nowSeconds() - 90, data: { object: { id: 'in_timed', object: 'invoice', subscription: 'sub_timed', attempt_count: 1 } } });
    expect((await hook(raw, signed(raw))).status).toBe(200);
    expect((await rows('evt_timed'))[0]!.payload).toEqual({ event: { eventId: 'evt_timed', type: 'invoice.payment_failed', subscriptionId: 'sub_timed', attempt: 1, invoiceId: 'in_timed', occurredAt: new Date(NOW.getTime() - 90_000).toISOString() } });
  });

  it('events are taken by the provider\'s time, then by arrival; an older stored row without that time is ordered by its arrival', async () => {
    const record = (eventId: string, received: number, occurred?: number) =>
      app.services.inbound.record({ provider: 'stripe', eventId, signatureOk: true, payload: { event: { eventId, type: 'invoice.payment_failed', subscriptionId: 'sub_order', attempt: 1, ...(occurred === undefined ? {} : { occurredAt: new Date(NOW.getTime() + occurred * 1000).toISOString() }) } }, receivedAt: new Date(NOW.getTime() + received * 1000) });
    await record('evt_ord_a', 10, 40);
    await record('evt_ord_b', 20);
    await record('evt_ord_c', 30, 5);
    await record('evt_ord_d', 50, 5);
    const taken = (await app.services.inbound.pendingBilling(200)).filter((e) => e.subscriptionId === 'sub_order');
    expect(taken.map((e) => e.eventId)).toEqual(['evt_ord_c', 'evt_ord_d', 'evt_ord_b', 'evt_ord_a']);
  });
});
