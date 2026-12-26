// T-0795: the worker's billing-events job feeds stored Stripe deliveries (T-0794, through the real route and the real Stripe adapter's
// signature check) to DunningService. The vendor side of the membership is the BillingSimulator; the stored events are signed for its
// subscription ids. `dunning.test.ts` stays the baseline for the service itself.
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Secret, uuidv7, money } from '@zuz/domain';
import { BillingError, BillingSimulator, fixedClock, IdempotencyStore, NotifySimulator, type AdvanceableClock } from '@zuz/ports';
import { createApp, type App } from '@zuz/api/app';
import { generateSigningKey } from '@zuz/api/auth/tokens';
import type { FeatureFlags } from '@zuz/api/billing/capabilities';
import { MembershipService } from '@zuz/api/billing/memberships';
import { PlanService } from '@zuz/api/billing/plans';
import { InMemoryIdentityRepository } from '@zuz/api/auth/repository';
import { NoticeGate } from '@zuz/api/notify/gate';
import { createRegistry } from '@zuz/api/registry';
import { dispatch } from '@zuz/api/server';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import type { InboundEventStore } from '@zuz/api/webhooks/store';
import { DunningService } from './dunning.ts';
import { BillingEventsJob, fromStoredBillingEvent, NOT_FOUND_GRACE_MS } from './billing-events-job.ts';

const NOW = new Date('2026-12-08T10:00:00Z');
const SECRET = 'whsec_t0795_test';
const flagState = { on: true };
const flags: FeatureFlags = { isOn: (k) => k === 'billing.stripe' && flagState.on, keys: () => ['billing.stripe'] };

let db: TestDatabase;
let app: App;
let store: InboundEventStore;
let memberships: MembershipService;
let billing: BillingSimulator;
let notify: NotifySimulator;
let dunning: DunningService;
let job: BillingEventsJob;
/** The same job run after the grace for an unknown subscription has passed (events are received at NOW). */
let lateJob: BillingEventsJob;
const LATER = new Date(NOW.getTime() + NOT_FOUND_GRACE_MS + 1);

/** A Stripe-Signature header exactly as Stripe builds it (the worker does not depend on the adapters package). */
const signStripePayload = (secret: string, rawBody: string, at: number) => `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${rawBody}`, 'utf8').digest('hex')}`;
const seconds = () => Math.floor(NOW.getTime() / 1000);
const stripeEvent = (id: string, type: string, object: Record<string, unknown>) => JSON.stringify({ id, object: 'event', type, data: { object } });
const failedBody = (id: string, sub: string, attempt: number) => stripeEvent(id, 'invoice.payment_failed', { id: `in_${id}`, object: 'invoice', subscription: sub, attempt_count: attempt });
/* Stripe's own wire JSON: amount_paid is a plain integer there. */
const paidBody = (id: string, sub: string) => stripeEvent(id, 'invoice.paid', { ...(JSON.parse('{"amount_paid":4900}') as Record<string, unknown>), id: `in_${id}`, object: 'invoice', subscription: sub, currency: 'usd' });
/** Delivers through POST /hooks/stripe, signed as Stripe would. */
const deliver = (rawBody: string, at = seconds(), secret = SECRET) => dispatch(app, { method: 'POST', url: '/v1/hooks/stripe', headers: { 'stripe-signature': signStripePayload(secret, rawBody, at) }, rawBody, now: NOW });
const row = async (eventId: string) => (await db.query<{ processed_at: Date | null; error: string | null }>("select processed_at, error from ops.inbound_event where provider = 'stripe' and event_id = $1", [eventId])).rows[0];
const pendingIds = async () => (await store.pending(100, 'stripe')).map((e) => e.eventId);

async function membership() {
  const m = await memberships.create({ idempotencyKey: `m-${uuidv7()}`, memberPartyId: uuidv7(), funderPartyId: uuidv7(), funderEmail: 'funder@example.com', planCode: 'club' }, NOW);
  const sub = (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'membership' and entity_id = $1`, [m.id])).rows[0]!.external_id;
  await identity.upsertDevice({ partyId: m.funderPartyId, deviceId: 'd1', firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), pushToken: `ExponentPushToken[${m.funderPartyId}]` });
  return { m, sub };
}
const identity = new InMemoryIdentityRepository();
const gate = (listDevices = identity.listDevices.bind(identity)) => new NoticeGate({ db, identity: { findUser: identity.findUser.bind(identity), listDevices }, port: notify, optOuts: { isOptedOut: async () => false }, clock: () => NOW });
const noticesFor = (id: string) => notify.sent.filter((n) => n.data['membershipId'] === id);

beforeAll(async () => {
  db = await createTestDatabase();
  const clock = fixedClock(NOW.toISOString()) as AdvanceableClock;
  const { registry } = createRegistry('sandbox', clock, { funding: { provider: 'stripe', secretKey: new Secret('sk_test_t0795'), webhookSecrets: [new Secret(SECRET)], planProducts: {} } });
  app = createApp({ db, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags });
  store = app.services.inbound;
  const plans = new PlanService(db);
  billing = new BillingSimulator();
  notify = new NotifySimulator();
  memberships = new MembershipService(db, plans, billing);
  dunning = new DunningService(db, memberships, billing, gate());
  job = new BillingEventsJob(store, dunning, async () => flagState.on, () => NOW);
  lateJob = new BillingEventsJob(store, dunning, async () => true, () => LATER);
  await plans.ensurePlan('club', 'Club');
  await plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
}, 120_000);
afterAll(async () => db.close());

describe('BillingEventsJob (T-0795)', () => {
  it('(1) a stored invoice.payment_failed moves the membership to past_due: attempt 1, retry hint 3 days, one notice, event processed', async () => {
    const { m, sub } = await membership();
    expect((await deliver(failedBody('evt_f1', sub, 1))).status).toBe(200);
    expect(await pendingIds()).toContain('evt_f1');
    const r = await job.run();
    expect(r).toMatchObject({ active: true, applied: 1, skipped: 0, failed: [] });
    const after = (await memberships.get(m.id))!;
    expect(after).toMatchObject({ status: 'past_due', dunningAttempts: 1 });
    expect(noticesFor(m.id)).toHaveLength(1);
    expect(noticesFor(m.id)[0]).toMatchObject({ template: 'billing.payment_failed', data: expect.objectContaining({ attempt: '1', retryDays: '3' }) });
    expect((await row('evt_f1'))!.processed_at).not.toBeNull();
    expect(await pendingIds()).not.toContain('evt_f1');
  });

  it('(2) the same event delivered twice, and a second job cycle, change nothing more', async () => {
    const { m, sub } = await membership();
    const body = failedBody('evt_f2', sub, 1);
    await deliver(body);
    await job.run();
    const dup = await deliver(body);
    expect(dup.body).toMatchObject({ duplicate: true });
    const second = await job.run();
    expect(second).toMatchObject({ attempted: 0, applied: 0 });
    expect((await memberships.get(m.id))).toMatchObject({ status: 'past_due', dunningAttempts: 1 });
    expect(noticesFor(m.id)).toHaveLength(1);
    // Even forced back through the service (a replay of the stored event) it is one attempt: the service dedupes by event id.
    const stored = (await store.get('stripe', 'evt_f2'))!.payload as { event: Parameters<typeof fromStoredBillingEvent>[0] };
    await dunning.onBillingEvent(fromStoredBillingEvent(stored.event), NOW);
    expect((await memberships.get(m.id))!.dunningAttempts).toBe(1);
    expect(noticesFor(m.id)).toHaveLength(1);
  });

  it('(3) the third failure pauses the vendor subscription with key dunning-pause:{id}:{eventId} and the membership, once', async () => {
    const { m, sub } = await membership();
    const pause = vi.spyOn(billing, 'pause');
    for (const n of [1, 2, 3]) {
      await deliver(failedBody(`evt_f3_${n}`, sub, n));
      await job.run();
    }
    await job.run();
    expect(pause).toHaveBeenCalledTimes(1);
    expect(pause).toHaveBeenCalledWith(sub, `dunning-pause:${m.id}:evt_f3_3`);
    pause.mockRestore();
    expect(await memberships.get(m.id)).toMatchObject({ status: 'paused', dunningAttempts: 3 });
    expect((await billing.get(sub)).status).toBe('paused');
  });

  it('(4) invoice.paid resumes a paused membership and resets the count; the tenth paid invoice schedules the term end', async () => {
    const { m, sub } = await membership();
    for (const n of [1, 2, 3]) await deliver(failedBody(`evt_f4_${n}`, sub, n));
    await job.run();
    expect((await memberships.get(m.id))!.status).toBe('paused');
    await deliver(paidBody('evt_p4_1', sub));
    await job.run();
    expect(await memberships.get(m.id)).toMatchObject({ status: 'active', dunningAttempts: 0 });
    expect((await billing.get(sub)).status).toBe('active');
    expect((await billing.get(sub)).cancelAt).toBeUndefined();
    for (let i = 2; i <= 10; i++) await deliver(paidBody(`evt_p4_${i}`, sub));
    await job.run();
    expect((await billing.get(sub)).cancelAt).toBeTruthy();
    expect(noticesFor(m.id).at(-1)).toMatchObject({ template: 'billing.term_complete' });
  });

  it('(5) a forged or stale event is never stored, so the job never sees it', async () => {
    const { sub } = await membership();
    expect((await deliver(failedBody('evt_forged5', sub, 1), seconds(), 'whsec_wrong')).status).toBe(401);
    expect((await deliver(failedBody('evt_stale5', sub, 1), seconds() - 301)).status).toBe(401);
    expect(await pendingIds()).toEqual([]);
    expect(await job.run()).toMatchObject({ attempted: 0 });
    expect(await row('evt_forged5')).toBeUndefined();
    expect(await row('evt_stale5')).toBeUndefined();
  });

  it('(6) a failing event stays pending with its error recorded, and the lag gauge shows it', async () => {
    const { m, sub } = await membership();
    await deliver(failedBody('evt_f6', sub, 1));
    const boom = vi.spyOn(memberships, 'setStatus').mockRejectedValueOnce(new Error('database unavailable'));
    const r = await job.run();
    boom.mockRestore();
    expect(r.failed).toEqual([{ eventId: 'evt_f6', error: 'database unavailable' }]);
    expect(r.lagMs).toBe(0);
    expect(await pendingIds()).toEqual(['evt_f6']);
    expect(await row('evt_f6')).toMatchObject({ processed_at: null, error: 'database unavailable' });
    const later = new Date(NOW.getTime() + 6 * 60_000);
    expect(await store.reportLag(later)).toBe(6 * 60_000);
    // The service wrote no marker, so the next cycle applies it: exactly one attempt, one notice.
    await job.run();
    expect(await pendingIds()).toEqual([]);
    expect((await memberships.get(m.id))!.dunningAttempts).toBe(1);
    expect(noticesFor(m.id)).toHaveLength(1);
  });

  it('(7) the dunning markers never appear in the lag gauge', async () => {
    const { sub } = await membership();
    await deliver(failedBody('evt_f7', sub, 1));
    await job.run();
    expect((await db.query(`select 1 from ops.inbound_event where event_id = 'dunning:evt_f7'`)).rowCount).toBe(1);
    expect(await pendingIds()).toEqual([]);
    expect(await store.lagMs(new Date(NOW.getTime() + 3_600_000))).toBe(0);
  });

  it('(9) with billing.stripe off (or a simulator binding) the job does nothing and the event stays pending', async () => {
    const { m, sub } = await membership();
    await deliver(failedBody('evt_f9', sub, 1));
    flagState.on = false;
    try {
      expect(await job.run()).toMatchObject({ active: false, attempted: 0, applied: 0 });
    } finally {
      flagState.on = true;
    }
    expect(await pendingIds()).toEqual(['evt_f9']);
    expect((await memberships.get(m.id))!.status).toBe('active');
    const off = new BillingEventsJob(store, dunning, async () => false, () => NOW);
    expect((await off.run()).active).toBe(false);
    expect(await pendingIds()).toEqual(['evt_f9']);
    await job.run();
  });

  it('an unknown subscription stays pending with the error recorded within the grace, then is processed with the error kept', async () => {
    await deliver(failedBody('evt_unknown', 'sub_nobody', 1));
    const within = await job.run();
    expect(within).toMatchObject({ applied: 0, skipped: 0, failed: [{ eventId: 'evt_unknown' }] });
    expect(await row('evt_unknown')).toMatchObject({ processed_at: null, error: expect.stringMatching(/No membership/) });
    // The boundary: exactly the grace is still within it; one millisecond more is past it.
    const atBoundary = new BillingEventsJob(store, dunning, async () => true, () => new Date(NOW.getTime() + NOT_FOUND_GRACE_MS));
    expect(await atBoundary.run()).toMatchObject({ skipped: 0 });
    expect((await row('evt_unknown'))!.processed_at).toBeNull();
    expect(await lateJob.run()).toMatchObject({ applied: 0, skipped: 1, failed: [] });
    const stored = await row('evt_unknown');
    expect(stored!.processed_at).not.toBeNull();
    expect(stored!.error).toMatch(/No membership/);
    expect(await pendingIds()).toEqual([]);
    expect(await lateJob.run()).toMatchObject({ attempted: 0 });
  });

  it('an event for a subscription not linked yet waits at least 24 hours, longer than a request can take to be finished (T-2025)', async () => {
    await deliver(failedBody('evt_day', 'sub_later', 1));
    const day = new BillingEventsJob(store, dunning, async () => true, () => new Date(NOW.getTime() + 24 * 3_600_000));
    expect(await day.run()).toMatchObject({ skipped: 0, failed: [{ eventId: 'evt_day' }] });
    expect(await pendingIds()).toContain('evt_day');
    await lateJob.run();
    expect(await pendingIds()).toEqual([]);
  });

  it('an event that arrives before the membership row is applied once the row exists (the create gap)', async () => {
    const sub = `sub_gap_${uuidv7()}`;
    await deliver(paidBody('evt_gap', sub));
    expect(await job.run()).toMatchObject({ applied: 0, failed: [{ eventId: 'evt_gap' }] });
    expect(await pendingIds()).toContain('evt_gap');
    const { m } = await membership();
    await db.query(`update ops.external_ref set external_id = $1 where entity_type = 'membership' and entity_id = $2`, [sub, m.id]);
    expect(await job.run()).toMatchObject({ applied: 1, failed: [] });
    expect((await row('evt_gap'))!.processed_at).not.toBeNull();
  });

  it('hands DunningService the invoice amount as a bigint', async () => {
    const { sub } = await membership();
    await deliver(paidBody('evt_bigint', sub));
    const seen: unknown[] = [];
    const spy = new BillingEventsJob(store, { onBillingEvent: (e, n) => (seen.push(e), dunning.onBillingEvent(e, n)) }, async () => true, () => NOW);
    await spy.run();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: 'invoice.paid', amount: { minor: 4900n, currency: 'USD' } });
    expect(typeof (seen[0] as { amount: { minor: unknown } }).amount.minor).toBe('bigint');
  });

  it('a verified event type the adapter does not handle is stored unmapped and skipped without touching a membership', async () => {
    const body = stripeEvent('evt_unmapped', 'customer.created', { id: 'cus_1', object: 'customer' });
    expect((await deliver(body)).status).toBe(200);
    expect(await job.run()).toMatchObject({ applied: 0, skipped: 1, failed: [] });
    expect((await row('evt_unmapped'))!.processed_at).not.toBeNull();
  });

  it('any other error leaves the event pending, never processed', async () => {
    const { m, sub } = await membership();
    await deliver(failedBody('evt_other', sub, 1));
    const flaky = new DunningService(db, memberships, billing, gate(async () => {
      throw new Error('contact lookup down');
    }));
    const r = await new BillingEventsJob(store, flaky, async () => true, () => NOW).run();
    expect(r.failed).toEqual([{ eventId: 'evt_other', error: 'contact lookup down' }]);
    expect(await row('evt_other')).toMatchObject({ processed_at: null, error: 'contact lookup down' });
    expect(noticesFor(m.id)).toHaveLength(0);
    await job.run();
    expect((await row('evt_other'))!.processed_at).not.toBeNull();
    // The retry applied the event once: one attempt, exactly one notice.
    expect((await memberships.get(m.id))).toMatchObject({ status: 'past_due', dunningAttempts: 1 });
    expect(noticesFor(m.id)).toHaveLength(1);
  });

  it('replay-revert: a webhook-replay (router) pass after the job applied an event leaves it processed, even a racing one', async () => {
    const { sub } = await membership();
    await deliver(failedBody('evt_replay', sub, 1));
    await job.run();
    const applied = (await row('evt_replay'))!.processed_at;
    expect(applied).not.toBeNull();
    // The scheduled replay only reads pending rows, so it never touches it...
    await app.services.webhooks.replay({ now: NOW });
    expect(await row('evt_replay')).toMatchObject({ error: null });
    expect((await row('evt_replay'))!.processed_at).not.toBeNull();
    // ...and a replay that read the row as pending before the job applied it, then errored, cannot un-apply it either.
    await store.markProcessed('stripe', 'evt_replay', NOW, 'FEATURE_OFF: stale replay');
    expect((await row('evt_replay'))!.processed_at).not.toBeNull();
    // A job-skipped event (NOT_FOUND) keeps its recorded error and stays processed under the same replay.
    await deliver(failedBody('evt_replay_unknown', 'sub_ghost', 1));
    await lateJob.run();
    await store.markProcessed('stripe', 'evt_replay_unknown', NOW, 'FEATURE_OFF: stale replay');
    expect(await row('evt_replay_unknown')).toMatchObject({ error: expect.stringMatching(/No membership/) });
    expect((await row('evt_replay_unknown'))!.processed_at).not.toBeNull();
  });

  it('webhook-replay on a pending stripe event keeps it pending and repeats the job\'s recorded reason, not the placeholder', async () => {
    const { sub } = await membership();
    await deliver(failedBody('evt_pending_replay', sub, 1));
    const boom = vi.spyOn(memberships, 'setStatus').mockRejectedValueOnce(new Error('database unavailable'));
    await job.run();
    boom.mockRestore();
    await app.services.webhooks.replay({ now: NOW });
    expect(await row('evt_pending_replay')).toMatchObject({ processed_at: null, error: 'database unavailable' });
    await job.run();
  });

  it('a vendor failure on the third failure (PROVIDER_UNAVAILABLE) leaves the row pending; the next cycle pauses exactly once', async () => {
    const { m, sub } = await membership();
    for (const n of [1, 2]) await deliver(failedBody(`evt_pu_${n}`, sub, n));
    await job.run();
    expect(await memberships.get(m.id)).toMatchObject({ status: 'past_due', dunningAttempts: 2 });
    await deliver(failedBody('evt_pu_3', sub, 3));
    const pause = vi.spyOn(billing, 'pause').mockRejectedValueOnce(new BillingError('PROVIDER_UNAVAILABLE', 'vendor down'));
    const r = await job.run();
    expect(r.failed).toHaveLength(1);
    expect(await pendingIds()).toEqual(['evt_pu_3']);
    expect(await memberships.get(m.id)).toMatchObject({ status: 'past_due', dunningAttempts: 2 });
    expect((await db.query(`select 1 from ops.inbound_event where event_id = 'dunning:evt_pu_3'`)).rowCount).toBe(0);
    await job.run();
    expect(await pendingIds()).toEqual([]);
    expect(pause).toHaveBeenCalledTimes(2);
    expect(pause).toHaveBeenLastCalledWith(sub, `dunning-pause:${m.id}:evt_pu_3`);
    pause.mockRestore();
    expect(await memberships.get(m.id)).toMatchObject({ status: 'paused', dunningAttempts: 3 });
    expect((await billing.get(sub)).status).toBe('paused');
    expect(noticesFor(m.id).filter((n) => n.template === 'billing.paused')).toHaveLength(1);
  });

  it('a success mark never erases a skip note', async () => {
    await deliver(failedBody('evt_note', 'sub_ghost2', 1));
    await lateJob.run();
    await store.markProcessed('stripe', 'evt_note', NOW);
    expect(await row('evt_note')).toMatchObject({ error: expect.stringMatching(/No membership/) });
    expect((await row('evt_note'))!.processed_at).not.toBeNull();
  });
});

describe('T-2160: the billing events of one membership are applied in the order they came (REQ-BIL-002, REQ-BIL-003)', () => {
  /** A delivery with the provider's time (`after` seconds from NOW) and the invoice's id. */
  const at = (id: string, type: string, after: number, object: Record<string, unknown>) => JSON.stringify({ id, object: 'event', type, created: seconds() + after, data: { object } });
  const failedAt = (id: string, sub: string, invoice: string, after: number) => at(id, 'invoice.payment_failed', after, { id: invoice, object: 'invoice', subscription: sub, attempt_count: 1 });
  const paidAt = (id: string, sub: string, invoice: string, after: number) => at(id, 'invoice.paid', after, { ...(JSON.parse('{"amount_paid":4900}') as Record<string, unknown>), id: invoice, object: 'invoice', subscription: sub, currency: 'usd' });
  /** Stores `count` failed payments of subscriptions no membership is linked to, received at `receivedAt`. */
  async function unknownEvents(count: number, receivedAt: Date) {
    for (let i = 0; i < count; i += 1) {
      const eventId = `evt_nobody_${String(i).padStart(4, '0')}`;
      await store.record({ provider: 'stripe', eventId, signatureOk: true, payload: { event: { eventId, type: 'invoice.payment_failed', subscriptionId: `sub_nobody_${i}`, attempt: 1 } }, receivedAt });
    }
  }
  const dropUnknown = () => db.query(`delete from ops.inbound_event where event_id like 'evt_nobody_%'`);
  const running = async (sub: string, id: string) => {
    expect(await memberships.get(id)).toMatchObject({ status: 'active', dunningAttempts: 0 });
    expect((await billing.get(sub)).status).toBe('active');
  };

  it('a failed payment that errors once, then a paid one: the paid one waits, and the membership ends active with collection running', async () => {
    const { m, sub } = await membership();
    await deliver(failedAt('evt_o1_failed', sub, 'in_o1', 0));
    await deliver(paidAt('evt_o1_paid', sub, 'in_o1', 10));
    const boom = vi.spyOn(memberships, 'setStatus').mockRejectedValueOnce(new Error('database unavailable'));
    const first = await job.run();
    boom.mockRestore();
    expect(first).toMatchObject({ attempted: 1, applied: 0, failed: [{ eventId: 'evt_o1_failed' }] });
    expect(await pendingIds()).toEqual(['evt_o1_failed', 'evt_o1_paid']);
    expect(await job.run()).toMatchObject({ applied: 2, failed: [] });
    await running(sub, m.id);
  });

  it('the same two events in the other order of arrival are applied by the provider\'s time: active, collection running', async () => {
    const { m, sub } = await membership();
    await deliver(paidAt('evt_o2_a_paid', sub, 'in_o2', 10));
    await deliver(failedAt('evt_o2_b_failed', sub, 'in_o2', 0));
    const seen: string[] = [];
    const spy = new BillingEventsJob(store, { onBillingEvent: (e, n) => (seen.push(e.type), dunning.onBillingEvent(e, n)) }, async () => true, () => NOW);
    expect(await spy.run()).toMatchObject({ applied: 2, failed: [] });
    expect(seen).toEqual(['invoice.payment_failed', 'invoice.paid']);
    await running(sub, m.id);
  });

  it('a failed payment that arrives after its invoice\'s payment was applied is recorded and changes nothing: no notice, no pause', async () => {
    const { m, sub } = await membership();
    await deliver(failedAt('evt_o3_1', sub, 'in_o3_old', 0));
    await deliver(failedAt('evt_o3_2', sub, 'in_o3_old', 1));
    await job.run();
    await deliver(paidAt('evt_o3_paid', sub, 'in_o3_old', 20));
    await job.run();
    const told = noticesFor(m.id).length;
    const pause = vi.spyOn(billing, 'pause');
    // Two more failures of the next invoice, then the late one of the paid invoice, which would have been the third.
    await deliver(failedAt('evt_o3_next_1', sub, 'in_o3_new', 30));
    await deliver(failedAt('evt_o3_next_2', sub, 'in_o3_new', 31));
    await job.run();
    await deliver(failedAt('evt_o3_late', sub, 'in_o3_old', 2));
    expect(await job.run()).toMatchObject({ applied: 1, failed: [] });
    expect((await row('evt_o3_late'))!.processed_at).not.toBeNull();
    expect(pause).not.toHaveBeenCalled();
    pause.mockRestore();
    expect(await memberships.get(m.id)).toMatchObject({ status: 'past_due', dunningAttempts: 2 });
    expect(noticesFor(m.id)).toHaveLength(told + 2);
  });

  it('a further failure of a paused membership is recorded and changes nothing, so the payment after it is applied', async () => {
    const { m, sub } = await membership();
    for (const n of [1, 2, 3]) await deliver(failedAt(`evt_o8_${n}`, sub, 'in_o8', n));
    await job.run();
    expect((await billing.get(sub)).status).toBe('paused');
    const told = noticesFor(m.id).length;
    await deliver(failedAt('evt_o8_4', sub, 'in_o8', 4));
    expect(await job.run()).toMatchObject({ applied: 1, failed: [] });
    expect(await memberships.get(m.id)).toMatchObject({ status: 'paused', dunningAttempts: 3 });
    expect(noticesFor(m.id)).toHaveLength(told);
    await deliver(paidAt('evt_o8_paid', sub, 'in_o8', 5));
    expect(await job.run()).toMatchObject({ applied: 1, failed: [] });
    await running(sub, m.id);
  });

  /** A stop of the worker: the billing port's keys and their answers are gone; what the provider holds stays. */
  const restart = () => Reflect.set(billing, 'idem', new IdempotencyStore());
  const ended = (id: string, sub: string, after: number) =>
    store.record({ provider: 'stripe', eventId: id, signatureOk: true, payload: { event: { eventId: id, type: 'subscription.updated', subscription: { subscriptionId: sub, customerId: 'cus', planCode: 'club', status: 'cancelled', price: { minor: '4900', currency: 'USD' }, termMonths: 10, currentPeriodEnd: NOW.toISOString() }, occurredAt: new Date(NOW.getTime() + after * 1000).toISOString() } }, receivedAt: NOW });

  it('a pause the provider took before a stop is done when its event is applied again, and the payment after it is applied', async () => {
    const { m, sub } = await membership();
    for (const n of [1, 2]) await deliver(failedAt(`evt_r1_${n}`, sub, 'in_r1', n));
    await job.run();
    await deliver(failedAt('evt_r1_3', sub, 'in_r1', 3));
    const boom = vi.spyOn(memberships, 'setStatus').mockRejectedValueOnce(new Error('database unavailable'));
    expect((await job.run()).failed).toHaveLength(1);
    boom.mockRestore();
    expect((await billing.get(sub)).status).toBe('paused');
    restart();
    await deliver(paidAt('evt_r1_paid', sub, 'in_r1', 10));
    expect(await job.run()).toMatchObject({ applied: 2, failed: [] });
    await running(sub, m.id);
  });

  it('a resume the provider took before a stop is done when its payment is applied again', async () => {
    const { m, sub } = await membership();
    for (const n of [1, 2, 3]) await deliver(failedAt(`evt_r2_${n}`, sub, 'in_r2', n));
    await job.run();
    await deliver(paidAt('evt_r2_paid', sub, 'in_r2', 10));
    const boom = vi.spyOn(memberships, 'setStatus').mockRejectedValueOnce(new Error('database unavailable'));
    expect((await job.run()).failed).toHaveLength(1);
    boom.mockRestore();
    expect((await billing.get(sub)).status).toBe('active');
    restart();
    expect(await job.run()).toMatchObject({ applied: 1, failed: [] });
    await running(sub, m.id);
  });

  it('a third failure of a subscription ended at the provider is done, so the cancellation behind it cancels the membership, and a later failure changes nothing', async () => {
    const { m, sub } = await membership();
    for (const n of [1, 2]) await deliver(failedAt(`evt_r3_${n}`, sub, 'in_r3', n));
    await job.run();
    await billing.cancel(sub, 'now', 'ended-at-the-provider');
    await deliver(failedAt('evt_r3_3', sub, 'in_r3', 3));
    await ended('evt_r3_ended', sub, 4);
    expect(await job.run()).toMatchObject({ applied: 2, failed: [] });
    expect((await memberships.get(m.id))!.status).toBe('cancelled');
    expect(noticesFor(m.id).filter((n) => n.template === 'billing.paused')).toHaveLength(0);
    const told = noticesFor(m.id).length;
    await deliver(failedAt('evt_r3_late', sub, 'in_r3_next', 5));
    expect(await job.run()).toMatchObject({ applied: 1, failed: [] });
    expect((await memberships.get(m.id))!.status).toBe('cancelled');
    expect(noticesFor(m.id)).toHaveLength(told);
  });

  const counted = async (membershipId: string) =>
    (await db.query<{ n: number }>(`select count(*)::int as n from billing.entitlement_consumption where membership_id = $1 and key = 'invoice.paid'`, [membershipId])).rows[0]!.n;

  it('TST-BIL-002 the payment of an older invoice that arrives after a newer failure was applied is counted, and the membership stays past due', async () => {
    const { m, sub } = await membership();
    await deliver(failedAt('evt_q1_a', sub, 'in_q1_a', 0));
    await deliver(failedAt('evt_q1_b', sub, 'in_q1_b', 10));
    await job.run();
    const told = noticesFor(m.id).length;
    await deliver(paidAt('evt_q1_a_paid', sub, 'in_q1_a', 20));
    expect(await job.run()).toMatchObject({ applied: 1, failed: [] });
    expect(await memberships.get(m.id)).toMatchObject({ status: 'past_due', dunningAttempts: 2 });
    expect(await counted(m.id)).toBe(1);
    expect(noticesFor(m.id)).toHaveLength(told);
    await deliver(paidAt('evt_q1_b_paid', sub, 'in_q1_b', 30));
    expect(await job.run()).toMatchObject({ applied: 1, failed: [] });
    await running(sub, m.id);
  });

  it('TST-BIL-003 a stop between the count and the commit, then the event again and a second event of its invoice: one count', async () => {
    const { m, sub } = await membership();
    await deliver(failedAt('evt_q2_failed', sub, 'in_q2', 0));
    await job.run();
    await deliver(paidAt('evt_q2_paid', sub, 'in_q2', 10));
    const boom = vi.spyOn(memberships, 'setStatus').mockRejectedValueOnce(new Error('database unavailable'));
    expect((await job.run()).failed).toHaveLength(1);
    boom.mockRestore();
    expect(await counted(m.id)).toBe(1);
    restart();
    // The invoice's other event carries the earlier time, so it is applied first.
    await deliver(at('evt_q2_succeeded', 'invoice.payment_succeeded', 9, { ...(JSON.parse('{"amount_paid":4900}') as Record<string, unknown>), id: 'in_q2', object: 'invoice', subscription: sub, currency: 'usd' }));
    expect(await job.run()).toMatchObject({ applied: 2, failed: [] });
    expect(await counted(m.id)).toBe(1);
    await running(sub, m.id);
  });

  it('a second run of failures in one process pauses collection again, and the payment after it resumes', async () => {
    const { m, sub } = await membership();
    for (const episode of [1, 2]) {
      for (const n of [1, 2, 3]) await deliver(failedAt(`evt_r4_${episode}_${n}`, sub, `in_r4_${episode}`, episode * 100 + n));
      expect(await job.run()).toMatchObject({ applied: 3, failed: [] });
      expect((await billing.get(sub)).status).toBe('paused');
      await deliver(paidAt(`evt_r4_${episode}_paid`, sub, `in_r4_${episode}`, episode * 100 + 10));
      expect(await job.run()).toMatchObject({ applied: 1, failed: [] });
      await running(sub, m.id);
    }
  });

  it('subscriptions with many events waiting behind a failing one leave places for the others', async () => {
    const healthy = await membership();
    const stuck = Array.from({ length: 8 }, (_, i) => `sub_stuck_${i}`);
    for (const [s, sub] of stuck.entries()) {
      await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('membership', $1, 'stripe', $2)`, [uuidv7(), sub]);
      for (let i = 0; i < 20; i += 1) {
        const eventId = `evt_stuck_${s}_${String(i).padStart(2, '0')}`;
        await store.record({ provider: 'stripe', eventId, signatureOk: true, payload: { event: { eventId, type: 'invoice.payment_failed', subscriptionId: sub, attempt: 1 } }, receivedAt: new Date(NOW.getTime() - 3_600_000 + i * 1000) });
      }
    }
    await unknownEvents(60, new Date(NOW.getTime() - 3_600_000));
    await deliver(failedAt('evt_r5_healthy', healthy.sub, 'in_r5', 0));
    const failing = new BillingEventsJob(store, { onBillingEvent: (e, n) => (e.eventId.startsWith('evt_stuck_') ? Promise.reject(new Error('still failing')) : dunning.onBillingEvent(e, n)) }, async () => true, () => NOW);
    const r = await failing.run();
    await db.query(`delete from ops.inbound_event where event_id like 'evt_stuck_%'`);
    await db.query(`delete from ops.external_ref where external_id like 'sub_stuck_%'`);
    await dropUnknown();
    expect(r.applied).toBe(1);
    expect((await memberships.get(healthy.m.id))!.status).toBe('past_due');
  }, 60_000);

  it('two subscriptions do not wait for each other', async () => {
    const a = await membership();
    const b = await membership();
    await deliver(failedAt('evt_o4_a', a.sub, 'in_o4_a', 0));
    await deliver(failedAt('evt_o4_b', b.sub, 'in_o4_b', 5));
    const boom = vi.spyOn(memberships, 'setStatus').mockRejectedValueOnce(new Error('database unavailable'));
    const r = await job.run();
    boom.mockRestore();
    expect(r).toMatchObject({ applied: 1, failed: [{ eventId: 'evt_o4_a' }] });
    expect((await memberships.get(b.m.id))!.status).toBe('past_due');
    await job.run();
    expect(await pendingIds()).toEqual([]);
  });

  it('an event that keeps failing holds only its own subscription, however many wait behind it', async () => {
    const stuck = await membership();
    const other = await membership();
    for (let i = 0; i < 250; i += 1) {
      const eventId = `evt_o5_${String(i).padStart(4, '0')}`;
      await store.record({ provider: 'stripe', eventId, signatureOk: true, payload: { event: { eventId, type: 'invoice.payment_failed', subscriptionId: stuck.sub, attempt: 1, occurredAt: new Date(NOW.getTime() + i * 1000).toISOString() } }, receivedAt: NOW });
    }
    await deliver(failedAt('evt_o5_other', other.sub, 'in_o5', 3600));
    const tried: string[] = [];
    const failing = new BillingEventsJob(store, { onBillingEvent: (e, n) => (tried.push(e.eventId), e.eventId === 'evt_o5_0000' ? Promise.reject(new Error('still failing')) : dunning.onBillingEvent(e, n)) }, async () => true, () => NOW);
    expect(await failing.run()).toMatchObject({ applied: 1, failed: [{ eventId: 'evt_o5_0000' }] });
    expect(tried).toEqual(['evt_o5_0000', 'evt_o5_other']);
    await db.query(`delete from ops.inbound_event where event_id like 'evt_o5_0%'`);
  });

  it('300 events of unknown subscriptions take a quarter of a run\'s places, and one of a known subscription is applied in the first run', async () => {
    const { m, sub } = await membership();
    await unknownEvents(300, new Date(NOW.getTime() - 3_600_000));
    await deliver(failedAt('evt_o6_known', sub, 'in_o6', 0));
    const r = await job.run();
    expect(r).toMatchObject({ attempted: 51, applied: 1, skipped: 0, unknown: 300 });
    expect(r.failed).toHaveLength(50);
    expect((await memberships.get(m.id))!.status).toBe('past_due');
    await dropUnknown();
  }, 60_000);

  it('one unknown subscription with many events leaves the unknown places to the others', async () => {
    const record = (eventId: string, subscriptionId: string, agoMs: number) =>
      store.record({ provider: 'stripe', eventId, signatureOk: true, payload: { event: { eventId, type: 'invoice.payment_failed', subscriptionId, attempt: 1 } }, receivedAt: new Date(NOW.getTime() - agoMs) });
    for (let i = 0; i < 60; i += 1) await record(`evt_nobody_many_${String(i).padStart(2, '0')}`, 'sub_nobody_many', 3_600_000);
    await record('evt_nobody_other', 'sub_nobody_other', 1_800_000);
    const r = await job.run();
    await dropUnknown();
    expect(r.failed.map((f) => f.eventId)).toEqual(['evt_nobody_many_00', 'evt_nobody_other']);
  });

  it('the lag counts events of unknown subscriptions only after their 24 hours', async () => {
    const { sub } = await membership();
    const receivedAt = new Date(NOW.getTime() - 3_600_000);
    await unknownEvents(300, receivedAt);
    expect((await job.run()).lagMs).toBe(0);
    expect(await store.lagMs(NOW)).toBe(0);
    // A known subscription's event that is still pending counts from the moment it came.
    await deliver(failedAt('evt_o7_known', sub, 'in_o7', 0));
    const down = new BillingEventsJob(store, { onBillingEvent: () => Promise.reject(new Error('down')) }, async () => true, () => new Date(NOW.getTime() + 60_000));
    expect((await down.run()).lagMs).toBe(60_000);
    await job.run();
    // Past their 24 hours they count, from the moment they came: this run gives up 50 and the rest are the lag.
    const after = await lateJob.run();
    expect(after).toMatchObject({ skipped: 50, unknown: 250, lagMs: LATER.getTime() - receivedAt.getTime() });
    await dropUnknown();
  }, 60_000);
});
