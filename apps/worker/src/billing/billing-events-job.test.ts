// T-0795: the worker's billing-events job feeds stored Stripe deliveries (T-0794, through the real route and the real Stripe adapter's
// signature check) to DunningService. The vendor side of the membership is the BillingSimulator; the stored events are signed for its
// subscription ids. `dunning.test.ts` stays the baseline for the service itself.
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Secret, uuidv7, money } from '@zuz/domain';
import { BillingError, BillingSimulator, fixedClock, NotifySimulator, type AdvanceableClock } from '@zuz/ports';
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

  it('(3) the third failure pauses the vendor subscription with key dunning-pause:{id}:3 and the membership, once', async () => {
    const { m, sub } = await membership();
    const pause = vi.spyOn(billing, 'pause');
    for (const n of [1, 2, 3]) {
      await deliver(failedBody(`evt_f3_${n}`, sub, n));
      await job.run();
    }
    await job.run();
    expect(pause).toHaveBeenCalledTimes(1);
    expect(pause).toHaveBeenCalledWith(sub, `dunning-pause:${m.id}:3`);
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
    expect(pause).toHaveBeenLastCalledWith(sub, `dunning-pause:${m.id}:3`);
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
