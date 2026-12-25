// TST-LED-003: a replayed webhook, processed twice, yields exactly one journal. Plus THR-02:
// forged signatures never credit a wallet, timestamps outside tolerance are refused, and the
// replay tool re-drives events whose processing failed. TST-LED-005 (T-0207): a forged delivery claims nothing,
// so the provider's genuine delivery of the same event id is still verified and processed once.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMetrics, uuidv7 } from '@zuz/domain';
import { BankError, type BankPort } from '@zuz/ports';
import { bankCreditVerifier } from '../institutions/deposits.ts';
import { isPgError } from '../db.ts';
import { makeRequest } from '../test-http.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { WebhookRouter } from './handler.ts';
import { InboundEventStore, UNKNOWN_SUBSCRIPTION_WAIT_MS } from './store.ts';
import { simulatorVerifier, type WebhookVerifier } from './verify.ts';

let db: TestDatabase;
let ledger: PostgresLedger;
let accounts: AccountService;
let store: InboundEventStore;
let router: WebhookRouter;
let partner: string;
let wallet: string;
let processed = 0;
let failNext = false;
const now = new Date('2026-11-01T10:00:00Z');
const STRIPE_SECRET = 'whsec_test_stripe';
const SVIX_SECRET = 'secret-bytes';

// A tiny verifier of the test's own (the router's cases need a signature scheme with a header, a secret and a replay window; no
// production receiver uses this, they verify through their ports, T-0781): `<header>: <hex hmac of "<ts>.<body>">` and `x-ts`.
const testVerifier = (secret: string, header: string): WebhookVerifier => ({
  verify(headers, rawBody, at) {
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return { ok: false, eventId: '', payload: undefined, reason: 'malformed json' };
    }
    const eventId = (payload as { id?: string })?.id ?? headers['x-id'] ?? '';
    if (!eventId) return { ok: false, eventId, payload, reason: 'missing event id' };
    const given = headers[header];
    if (!given) return { ok: false, eventId, payload, reason: 'missing signature' };
    const ts = Number(headers['x-ts'] ?? NaN);
    if (!Number.isFinite(ts) || Math.abs(at.getTime() / 1000 - ts) > 300) return { ok: false, eventId, payload, reason: 'timestamp outside tolerance' };
    const expected = createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest();
    const got = Buffer.from(given, 'hex');
    return got.length === expected.length && timingSafeEqual(got, expected) ? { ok: true, eventId, payload } : { ok: false, eventId, payload, reason: 'bad signature' };
  },
});
const signed = (secret: string, ts: number, raw: string) => createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');

beforeAll(async () => {
  db = await createTestDatabase();
  ledger = new PostgresLedger(db);
  accounts = new AccountService(db, ledger);
  store = new InboundEventStore(db);
  router = new WebhookRouter(store);
  partner = await accounts.systemAccount('partner_settlement', 'USD');
  const party = uuidv7();
  await accounts.provisionMember(party);
  wallet = await accounts.memberAccount(party, 'wallet', 'USD');
  const credit = async (e: { provider: string; eventId: string; payload: unknown }) => {
    if (failNext) {
      failNext = false;
      throw new Error('ledger temporarily unavailable');
    }
    processed += 1;
    const minor = BigInt((e.payload as { amountMinor: string }).amountMinor);
    await ledger.post({ idempotencyKey: `${e.provider}:${e.eventId}`, kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: minor }, { accountId: wallet, currency: 'USD', amountMinor: -minor }] });
  };
  router.bind('simulator', { verifier: simulatorVerifier, process: credit });
  router.bind('stripe', { verifier: testVerifier(STRIPE_SECRET, 'x-sig'), process: credit });
  router.bind('institution-svix', { verifier: testVerifier(SVIX_SECRET, 'x-sig'), process: async () => undefined });
}, 60_000);
afterAll(async () => db.close());

const post = (provider: string, headers: Record<string, string>, body: unknown, at = now) =>
  router.handler()(makeRequest({ method: 'POST', path: `/hooks/${provider}`, params: { provider }, headers, rawBody: typeof body === 'string' ? body : JSON.stringify(body), body, now: at }));

describe('providerWebhook', () => {
  it('stores, processes and answers 200; a replay is deduped and leaves exactly one journal (TST-LED-003)', async () => {
    const body = { eventId: 'evt-1', amountMinor: '10000' };
    const first = await post('simulator', { 'x-sim-signature': 'sim' }, body);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ eventId: 'evt-1', duplicate: false });
    const second = await post('simulator', { 'x-sim-signature': 'sim' }, body);
    expect(second.body).toEqual({ eventId: 'evt-1', duplicate: true });
    expect((await db.query('select 1 from ledger.journal where idempotency_key = $1', ['simulator:evt-1'])).rowCount).toBe(1);
    expect(await ledger.balance(wallet, 'USD')).toBe(-10_000n);
  });

  it('a forged signature is kept for forensics, answered 401, and never processed (THR-02)', async () => {
    const before = processed;
    const res = await post('simulator', { 'x-sim-signature': 'forged' }, { eventId: 'evt-forged', amountMinor: '99999999' });
    expect(res.status).toBe(401);
    expect(processed).toBe(before);
    // Set aside, not stored as an event: it holds no claim on the provider's id.
    expect(await store.get('simulator', 'evt-forged')).toBeUndefined();
    const kept = await db.query<{ payload: { amountMinor: string } }>(`select payload from ops.inbound_rejected where provider = 'simulator' and event_id = 'evt-forged'`);
    expect(kept.rows.map((r) => r.payload.amountMinor)).toEqual(['99999999']);
    expect(await ledger.balance(wallet, 'USD')).toBe(-10_000n);
  });

  it('a forged delivery first, even twice, never blocks the genuine one: verified, processed once, then a duplicate (TST-LED-005)', async () => {
    const before = processed;
    const balance = await ledger.balance(wallet, 'USD');
    for (let i = 0; i < 2; i += 1) expect((await post('simulator', { 'x-sim-signature': 'forged' }, { eventId: 'evt-raced', amountMinor: '99999999' })).status).toBe(401);
    const genuine = await post('simulator', { 'x-sim-signature': 'sim' }, { eventId: 'evt-raced', amountMinor: '2500' });
    expect([genuine.status, genuine.body]).toEqual([200, { eventId: 'evt-raced', duplicate: false }]);
    expect(processed).toBe(before + 1);
    expect(await ledger.balance(wallet, 'USD')).toBe(balance - 2_500n);
    expect((await post('simulator', { 'x-sim-signature': 'sim' }, { eventId: 'evt-raced', amountMinor: '2500' })).body).toEqual({ eventId: 'evt-raced', duplicate: true });
    expect(processed).toBe(before + 1);
    expect((await db.query(`select 1 from ops.inbound_rejected where event_id = 'evt-raced'`)).rowCount).toBe(2);
  });

  it('a signed delivery verifies with the secret and fails with a wrong one', async () => {
    const raw = JSON.stringify({ id: 'evt_stripe_1', amountMinor: '500' });
    const t = Math.floor(now.getTime() / 1000);
    const ok = await post('stripe', { 'x-ts': String(t), 'x-sig': signed(STRIPE_SECRET, t, raw) }, raw);
    expect(ok.status).toBe(200);
    const wrong = JSON.stringify({ id: 'evt_stripe_2', amountMinor: '500' });
    expect((await post('stripe', { 'x-ts': String(t), 'x-sig': signed('another-secret', t, wrong) }, wrong)).status).toBe(401);
    expect((await post('stripe', { 'x-ts': String(t), 'x-sig': '0'.repeat(64) }, wrong)).status).toBe(401);
  });

  it('a verifier that refuses a stale timestamp makes the router answer 401 and store nothing', async () => {
    const raw = JSON.stringify({ id: 'msg_1', type: 'collection.paid' });
    const ts = Math.floor(now.getTime() / 1000);
    const headers = { 'x-ts': String(ts), 'x-sig': signed(SVIX_SECRET, ts, raw) };
    expect((await post('institution-svix', headers, raw)).status).toBe(200);
    const staleRaw = JSON.stringify({ id: 'msg_2', type: 'collection.paid' });
    const stale = await post('institution-svix', { 'x-ts': String(ts), 'x-sig': signed(SVIX_SECRET, ts, staleRaw) }, staleRaw, new Date(now.getTime() + 6 * 60_000));
    expect(stale.status).toBe(401);
    expect(await store.get('institution-svix', 'msg_2')).toBeUndefined();
  });

  it('unknown providers are 404 and a body without an event id is 422', async () => {
    expect((await post('nope', {}, { eventId: 'x' })).status).toBe(404);
    expect((await post('simulator', { 'x-sim-signature': 'sim' }, { amountMinor: '1' })).status).toBe(422);
  });

  it('a processing failure is recorded and the replay tool drives it to completion, still one journal', async () => {
    failNext = true;
    const res = await post('simulator', { 'x-sim-signature': 'sim' }, { eventId: 'evt-retry', amountMinor: '700' });
    expect(res.status).toBe(200);
    const stored = await store.get('simulator', 'evt-retry');
    expect(stored?.processedAt).toBeUndefined();
    expect(stored?.error).toContain('temporarily');
    expect((await store.pending()).map((e) => e.eventId)).toContain('evt-retry');
    expect(await store.lagMs(new Date(now.getTime() + 60_000))).toBe(60_000);
    const replay = await router.replay({ now: new Date(now.getTime() + 60_000) });
    expect(replay).toEqual({ attempted: 1, succeeded: 1 });
    expect((await store.get('simulator', 'evt-retry'))?.processedAt).toBeTruthy();
    expect((await db.query('select 1 from ledger.journal where idempotency_key = $1', ['simulator:evt-retry'])).rowCount).toBe(1);
    expect(await store.lagMs(now)).toBe(0);
  });

  it('stores each webhook with the market of the API that received it; none is stored without one (T-0027)', async () => {
    await new InboundEventStore(db, 'US').record({ provider: 'simulator', eventId: 'evt-us-market', signatureOk: true, payload: {}, receivedAt: now });
    await store.record({ provider: 'simulator', eventId: 'evt-il-market', signatureOk: true, payload: {}, receivedAt: now });
    const r = await db.query<{ event_id: string; market: string }>(`select event_id, market from ops.inbound_event where event_id in ('evt-us-market', 'evt-il-market') order by event_id`);
    expect(r.rows).toEqual([
      { event_id: 'evt-il-market', market: 'IL' },
      { event_id: 'evt-us-market', market: 'US' },
    ]);
    const err = await db.query(`insert into ops.inbound_event (provider, event_id, signature_ok, payload) values ('simulator', 'evt-no-market', true, '{}')`).catch((e: unknown) => e);
    expect(isPgError(err, '23514')).toBe(true);
  });

  it('pending events and the backlog are this market\'s only: each market\'s worker replays its own (T-0028)', async () => {
    const us = new InboundEventStore(db, 'US');
    await us.record({ provider: 'simulator', eventId: 'evt-us-backlog', signatureOk: true, payload: {}, receivedAt: new Date(now.getTime() - 120_000) });
    expect((await store.pending(1000)).map((e) => e.eventId)).not.toContain('evt-us-backlog');
    expect((await us.pending(1000)).map((e) => e.eventId)).toEqual(expect.arrayContaining(['evt-us-backlog', 'evt-us-market']));
    expect(await us.lagMs(now)).toBe(120_000);
    expect(await store.lagMs(now)).toBe(0);
  });

});

describe('webhook.rejected (T-0689)', () => {
  const rejected = async (provider: string, headers: Record<string, string>, body: unknown) => {
    const lines: string[] = [];
    const metered = new WebhookRouter(new InboundEventStore(db, 'IL', createMetrics({ write: (l) => lines.push(l) })));
    metered.bind('simulator', { verifier: simulatorVerifier, process: async () => undefined });
    metered.bind('stripe', { verifier: testVerifier(STRIPE_SECRET, 'x-sig'), process: async () => undefined });
    metered.bind('institution-svix', { verifier: testVerifier(SVIX_SECRET, 'x-sig'), process: async () => undefined });
    const res = await metered.handler()(makeRequest({ method: 'POST', path: `/hooks/${provider}`, params: { provider }, headers, rawBody: JSON.stringify(body), body, now }));
    return { res, lines: lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
  };

  it('a bad signature counts once with the provider and a closed reason, and nothing of the payload', async () => {
    const { res, lines } = await rejected('simulator', { 'x-sim-signature': 'forged' }, { eventId: 'evt-secret-id-1', amountMinor: '5' });
    expect(res.status).toBe(401);
    expect(lines).toEqual([expect.objectContaining({ provider: 'simulator', reason: 'bad_signature', 'webhook.rejected': 1 })]);
    expect(JSON.stringify(lines)).not.toMatch(/evt-secret-id-1|5"/);
  });

  it('a missing signature and a stale timestamp are told apart from a bad one', async () => {
    const missing = await rejected('stripe', {}, { id: 'evt_m', amountMinor: '5' });
    expect(missing.lines).toEqual([expect.objectContaining({ provider: 'stripe', reason: 'missing_signature' })]);
    const stale = await rejected('institution-svix', { 'x-id': 'msg_1', 'x-ts': '1', 'x-sig': 'AAAA' }, { a: 1 });
    expect(stale.lines).toEqual([expect.objectContaining({ provider: 'institution-svix', reason: 'stale' })]);
  });

  it('a forged delivery with no event id still counts once and the refusal is unchanged', async () => {
    const lines: string[] = [];
    const metered = new WebhookRouter(new InboundEventStore(db, 'IL', createMetrics({ write: (l) => lines.push(l) })));
    const forged = { parseWebhook: async () => { throw new BankError('BAD_SIGNATURE', 'forged'); } } as unknown as BankPort;
    metered.bind('bank', { verifier: bankCreditVerifier(forged), process: async () => undefined });
    metered.bind('institution-svix', { verifier: testVerifier(SVIX_SECRET, 'x-sig'), process: async () => undefined });
    const post2 = (provider: string, rawBody: string) => metered.handler()(makeRequest({ method: 'POST', path: `/hooks/${provider}`, params: { provider }, headers: {}, rawBody, body: rawBody, now }));
    const bank = await post2('bank', '{"amount":"1"}');
    expect(bank.status).toBe(422);
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>)).toEqual([expect.objectContaining({ provider: 'bank', reason: 'bad_signature', 'webhook.rejected': 1 })]);
    lines.length = 0;
    const svix = await post2('institution-svix', '{ not json');
    expect(svix.status).toBe(422);
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>)).toEqual([expect.objectContaining({ provider: 'institution-svix', reason: 'other', 'webhook.rejected': 1 })]);
  });

  it('an accepted webhook counts nothing', async () => {
    const { res, lines } = await rejected('simulator', { 'x-sim-signature': 'sim' }, { eventId: 'evt-ok-metric', amountMinor: '5' });
    expect(res.status).toBe(200);
    expect(lines).toEqual([]);
  });
});

describe('events of a subscription no membership is linked to (T-2160)', () => {
  it('are counted apart, and reach the lag only after their 24 hours', async () => {
    const il = new InboundEventStore(db, 'IL');
    const receivedAt = new Date(now.getTime() - 3_600_000);
    const later = new Date(receivedAt.getTime() + UNKNOWN_SUBSCRIPTION_WAIT_MS);
    const record = (eventId: string, event: Record<string, unknown>) => il.record({ provider: 'stripe', eventId, signatureOk: true, payload: { event }, receivedAt });
    const before = await il.lagMs(now);
    await record('evt-nobody-invoice', { type: 'invoice.paid', subscriptionId: 'sub_nobody_a' });
    await record('evt-nobody-updated', { type: 'subscription.updated', subscription: { subscriptionId: 'sub_nobody_b' } });
    expect(await il.waitingForMembership()).toBe(2);
    expect(await il.lagMs(now, 'stripe')).toBe(before);
    expect(await il.lagMs(later, 'stripe')).toBe(0);
    expect(await il.lagMs(new Date(later.getTime() + 1), 'stripe')).toBe(UNKNOWN_SUBSCRIPTION_WAIT_MS + 1);
    // Once a membership is linked to the subscription, its event counts like any other.
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('membership', $1, 'stripe', 'sub_nobody_b')`, [uuidv7()]);
    expect(await il.waitingForMembership()).toBe(1);
    expect(await il.lagMs(now, 'stripe')).toBe(3_600_000);
  });
});
