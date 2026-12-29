// StripeBillingAdapter passes billingContract against the in-memory fake Stripe; the same file runs
// against the Stripe sandbox nightly when STRIPE_SANDBOX_SECRET_KEY is present (T-0301).
import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import { fixedClock, type AdvanceableClock } from '@zuz/ports';
import { billingContract } from '@zuz/ports/contracts';
import { StripeBillingAdapter } from './billing.ts';
import { FakeStripe } from './fake-stripe.ts';

const secretKey = 'sk_test_fake_key';
const webhookSecret = 'whsec_fake_signing_secret';

function harness(clock: AdvanceableClock = fixedClock() as AdvanceableClock) {
  const fake = new FakeStripe({ secretKey, webhookSecret, clock });
  const port = new StripeBillingAdapter({ secretKey, webhookSecret, planProducts: { club: 'prod_club' }, fetch: fake.fetch, clock });
  return { fake, port };
}

const fakes = new WeakMap<object, FakeStripe>();
const make = () => {
  const h = harness();
  fakes.set(h.port, h.fake);
  return h.port;
};

billingContract('stripe', make, {
  failedInvoiceWebhook: async (port, subscriptionId) => fakes.get(port)!.failInvoice(subscriptionId),
  declinedEmail: 'nope@declined.example',
  outageEmail: 'x@outage.example',
});

describe('StripeBillingAdapter specifics', () => {
  const price = money(4900n, 'USD');
  const startedAt = '2026-09-01T09:00:00.000Z';

  it('sends Stripe an Idempotency-Key and a 10-month cancel_at, and locks the plan price inline', async () => {
    const clock = fixedClock('2026-09-01T09:00:00Z') as AdvanceableClock;
    const { fake, port } = harness(clock);
    const c = await port.createCustomer({ partyId: 'p1', email: 'f@example.com' }, 'cust-key');
    const s = await port.createSubscription({ customerId: c.customerId, planCode: 'club', price, termMonths: 10, startedAt }, 'sub-key');
    const call = fake.calls.find((x) => x.path === '/v1/subscriptions' && x.method === 'POST')!;
    expect(call.idempotencyKey).toBe('sub-key');
    expect(call.form['cancel_at']).toBe(String(Math.floor(Date.UTC(2027, 6, 1, 9) / 1000)));
    expect(call.form['payment_behavior']).toBe('error_if_incomplete');
    const item = (call.form['items'] as Record<string, Record<string, string>>[])[0]!;
    expect(item['price_data']).toMatchObject({ currency: 'usd', unit_amount: '4900', product: 'prod_club' });
    expect(s.termMonths).toBe(10);
    expect(s.cancelAt).toBeUndefined(); // the term end is not a member cancellation
  });

  it('the term ends from the recorded start: a later call with the key, from another process, sends the same parameters and gets the same subscription', async () => {
    const clock = fixedClock(startedAt) as AdvanceableClock;
    const { fake, port } = harness(clock);
    const c = await port.createCustomer({ partyId: 'p1', email: 'f@example.com' }, 'k1');
    const input = { customerId: c.customerId, planCode: 'club', price, termMonths: 10, startedAt };
    const first = await port.createSubscription(input, 'sub-again');
    clock.advance(22 * 3_600_000);
    const other = new StripeBillingAdapter({ secretKey, webhookSecret, planProducts: { club: 'prod_club' }, fetch: fake.fetch, clock });
    expect((await other.createSubscription(input, 'sub-again')).subscriptionId).toBe(first.subscriptionId);
    const [one, two] = fake.calls.filter((x) => x.path === '/v1/subscriptions');
    expect(two!.form).toEqual(one!.form);
    expect(one!.form['cancel_at']).toBe(String(Math.floor(Date.UTC(2027, 6, 1, 9) / 1000)));
  });

  it.each([
    ['invalid input (400)', 400, 'invalid_request_error', 'parameter_invalid', 'INVALID_REQUEST'],
    ['a payment the vendor would not start (402)', 402, 'invalid_request_error', 'request_failed', 'INVALID_REQUEST'],
    ['the key used with other parameters', 400, 'idempotency_error', undefined, 'INVALID_STATE'],
    ['a declined card', 402, 'card_error', 'card_declined', 'CARD_DECLINED'],
    ['an unknown customer', 404, 'invalid_request_error', 'resource_missing', 'UNKNOWN_CUSTOMER'],
    ['the key still in use', 409, 'invalid_request_error', 'idempotency_key_in_use', 'PROVIDER_UNAVAILABLE'],
    ['the key still in use, said as an idempotency error', 409, 'idempotency_error', undefined, 'PROVIDER_UNAVAILABLE'],
    ['a conflict with another request', 409, 'invalid_request_error', 'lock_conflict', 'PROVIDER_UNAVAILABLE'],
    ['a refused API key', 401, 'invalid_request_error', 'api_key_invalid', 'PROVIDER_UNAVAILABLE'],
    ['a permission refusal', 403, 'invalid_request_error', undefined, 'PROVIDER_UNAVAILABLE'],
    ['too many requests', 429, 'invalid_request_error', 'rate_limit', 'PROVIDER_UNAVAILABLE'],
    ['a server error', 500, 'api_error', undefined, 'PROVIDER_UNAVAILABLE'],
  ])('starting a subscription, %s', async (_name, status, type, code, expected) => {
    const fetch = (async () => new Response(JSON.stringify({ error: { type, ...(code ? { code } : {}), message: 'no' } }), { status })) as typeof globalThis.fetch;
    const port = new StripeBillingAdapter({ secretKey, webhookSecret, planProducts: { club: 'prod_club' }, fetch });
    await expect(port.createSubscription({ customerId: 'cus_1', planCode: 'club', price, termMonths: 10, startedAt }, 'k')).rejects.toMatchObject({ name: 'BillingError', code: expected });
  });

  // T-2259: UNKNOWN_CUSTOMER says the provider holds nothing of this customer, so the list gives it only when Stripe says so.
  describe('listing a customer\'s subscriptions: what says the customer is unknown (T-2259)', () => {
    const refusal = (status: number, code?: string, param?: string) =>
      new Response(JSON.stringify({ error: { type: 'invalid_request_error', ...(code ? { code } : {}), ...(param ? { param } : {}), message: 'no' } }), { status });
    /** Answers `pages` in turn. */
    const listing = (...pages: Response[]) =>
      new StripeBillingAdapter({ secretKey, webhookSecret, planProducts: { club: 'prod_club' }, fetch: (async () => pages.shift()!) as typeof globalThis.fetch }).subscriptionsByKey('cus_1', 'k');
    const more = () => new Response(JSON.stringify({ object: 'list', has_more: true, data: [{ id: 'sub_1', metadata: { requestKey: 'other' } }] }), { status: 200 });

    it.each([
      ['404', 404, 'customer'],
      ['400', 400, 'customer'],
      ['no param named', 404, undefined],
    ])('resource_missing on the first page (%s) is UNKNOWN_CUSTOMER', async (_name, status, param) => {
      await expect(listing(refusal(status, 'resource_missing', param))).rejects.toMatchObject({ name: 'BillingError', code: 'UNKNOWN_CUSTOMER' });
    });

    it.each([
      ['a 404 without the code', [refusal(404)]],
      ['a 404 with another code', [refusal(404, 'url_invalid', 'customer')]],
      ['another object missing', [refusal(404, 'resource_missing', 'starting_after')]],
      ['the cursor missing on a later page', [more(), refusal(404, 'resource_missing', 'starting_after')]],
      ['the customer named missing on a later page', [more(), refusal(404, 'resource_missing', 'customer')]],
      ['a missing resource with no param on a later page', [more(), refusal(404, 'resource_missing')]],
    ])('%s is another BillingError', async (_name, pages) => {
      await expect(listing(...pages)).rejects.toMatchObject({ name: 'BillingError', code: 'INVALID_STATE' });
    });
  });

  describe.each([
    ['401', 401, 'invalid_request_error', 'api_key_invalid'],
    ['403', 403, 'invalid_request_error', undefined],
    ['409', 409, 'invalid_request_error', 'idempotency_key_in_use'],
  ] as const)('an answer of %s decides nothing: PROVIDER_UNAVAILABLE, and the same key then gets through (T-2161)', (_name, status, type, code) => {
    async function subscribed() {
      const { fake, port } = harness();
      const c = await port.createCustomer({ partyId: 'p1', email: 'f@example.com' }, 'k1');
      const input = { customerId: c.customerId, planCode: 'club', price, termMonths: 10, startedAt };
      return { fake, port, input, id: async () => (await port.createSubscription(input, 'k2')).subscriptionId };
    }
    const undecided = { name: 'BillingError', code: 'PROVIDER_UNAVAILABLE' };

    it('create', async () => {
      const { fake, port, input } = await subscribed();
      fake.answerNext('POST', status, type, code);
      await expect(port.createSubscription(input, 'k2')).rejects.toMatchObject(undecided);
      expect((await port.createSubscription(input, 'k2')).status).toBe('active');
    });

    it.each(['GET', 'POST'] as const)('pause, answered so to its %s', async (method) => {
      const { fake, port, id } = await subscribed();
      const sub = await id();
      fake.answerNext(method, status, type, code);
      await expect(port.pause(sub, 'k3')).rejects.toMatchObject(undecided);
      expect((await port.pause(sub, 'k3')).status).toBe('paused');
    });

    it.each(['GET', 'POST'] as const)('resume, answered so to its %s', async (method) => {
      const { fake, port, id } = await subscribed();
      const sub = await id();
      await port.pause(sub, 'k3');
      fake.answerNext(method, status, type, code);
      await expect(port.resume(sub, 'k4')).rejects.toMatchObject(undecided);
      expect((await port.resume(sub, 'k4')).status).toBe('active');
    });

    it.each([
      ['GET', 'now'],
      ['DELETE', 'now'],
      ['GET', 'period_end'],
      ['POST', 'period_end'],
    ] as const)('cancel, answered so to its %s (%s)', async (method, at) => {
      const { fake, port, id } = await subscribed();
      const sub = await id();
      fake.answerNext(method, status, type, code);
      await expect(port.cancel(sub, at, 'k5')).rejects.toMatchObject(undecided);
      expect((await port.cancel(sub, at, 'k5')).cancelAt).toBeTruthy();
    });
  });

  it('a term, price or start that cannot be sent is INVALID_REQUEST and never reaches Stripe', async () => {
    const { fake, port } = harness();
    const good = { customerId: 'cus_1', planCode: 'club', price, termMonths: 10, startedAt };
    for (const bad of [{ price: money(0n, 'USD') }, { termMonths: 0 }, { startedAt: 'not a time' }]) await expect(port.createSubscription({ ...good, ...bad }, 'k')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(fake.calls).toHaveLength(0);
  });

  it('unknown plan codes never reach Stripe', async () => {
    const { fake, port } = harness();
    const c = await port.createCustomer({ partyId: 'p1', email: 'f@example.com' }, 'k1');
    await expect(port.createSubscription({ customerId: c.customerId, planCode: 'gold', price, termMonths: 10, startedAt }, 'k2')).rejects.toMatchObject({ code: 'UNKNOWN_PLAN' });
    expect(fake.calls.filter((x) => x.path === '/v1/subscriptions')).toHaveLength(0);
  });

  it('maps wallet flags onto the SetupIntent the Payment Element will read', async () => {
    const { fake, port } = harness();
    const c = await port.createCustomer({ partyId: 'p1', email: 'f@example.com' }, 'k1');
    const sheet = await port.createSetupSheet(c.customerId, { applePay: true, googlePay: false });
    expect(sheet.wallets).toEqual({ applePay: true, googlePay: false });
    const call = fake.calls.find((x) => x.path === '/v1/setup_intents')!;
    expect(call.form['metadata']).toEqual({ applePay: 'auto', googlePay: 'never' });
    expect(call.form['customer']).toBe(c.customerId);
    await expect(port.createSetupSheet('cus_nope', { applePay: true, googlePay: true })).rejects.toMatchObject({ code: 'UNKNOWN_CUSTOMER' });
  });

  it('cancel now goes through DELETE and reports cancelled; a second cancel is INVALID_STATE', async () => {
    const { fake, port } = harness();
    const c = await port.createCustomer({ partyId: 'p1', email: 'f@example.com' }, 'k1');
    const s = await port.createSubscription({ customerId: c.customerId, planCode: 'club', price, termMonths: 10, startedAt }, 'k2');
    const cancelled = await port.cancel(s.subscriptionId, 'now', 'k3');
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancelAt).toBeTruthy();
    expect(fake.calls.some((x) => x.method === 'DELETE' && x.path === `/v1/subscriptions/${s.subscriptionId}`)).toBe(true);
    await expect(port.cancel(s.subscriptionId, 'now', 'k4')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(port.pause(s.subscriptionId, 'k5')).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('pause uses pause_collection and resume clears it', async () => {
    const { fake, port } = harness();
    const c = await port.createCustomer({ partyId: 'p1', email: 'f@example.com' }, 'k1');
    const s = await port.createSubscription({ customerId: c.customerId, planCode: 'club', price, termMonths: 10, startedAt }, 'k2');
    await port.pause(s.subscriptionId, 'k3');
    await expect(port.pause(s.subscriptionId, 'k3b')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await port.resume(s.subscriptionId, 'k4');
    const updates = fake.calls.filter((x) => x.method === 'POST' && x.path === `/v1/subscriptions/${s.subscriptionId}`);
    expect(updates[0]!.form['pause_collection']).toEqual({ behavior: 'void' });
    expect(updates[1]!.form['pause_collection']).toBe('');
  });

  it('a subscription ended while its collection was paused reads as cancelled (T-2160)', async () => {
    const { port } = harness();
    const c = await port.createCustomer({ partyId: 'p1', email: 'f@example.com' }, 'k1');
    const s = await port.createSubscription({ customerId: c.customerId, planCode: 'club', price, termMonths: 10, startedAt }, 'k2');
    await port.pause(s.subscriptionId, 'k3');
    expect((await port.cancel(s.subscriptionId, 'now', 'k4')).status).toBe('cancelled');
    expect((await port.get(s.subscriptionId)).status).toBe('cancelled');
  });

  it('a paid-invoice webhook carries the amount as Money and subscription events map the subscription', async () => {
    const { fake, port } = harness();
    const c = await port.createCustomer({ partyId: 'p1', email: 'f@example.com' }, 'k1');
    const s = await port.createSubscription({ customerId: c.customerId, planCode: 'club', price, termMonths: 10, startedAt }, 'k2');
    const paid = await port.parseWebhook(...tuple(fake.payInvoice(s.subscriptionId)));
    expect(paid).toMatchObject({ type: 'invoice.paid', subscriptionId: s.subscriptionId, amount: price });
    const updated = await port.parseWebhook(...tuple(fake.subscriptionUpdated(s.subscriptionId)));
    expect(updated.type).toBe('subscription.updated');
    if (updated.type === 'subscription.updated') expect(updated.subscription.subscriptionId).toBe(s.subscriptionId);
  });

  it('reads the invoice id and the provider\'s time of an event, and leaves out what the event does not state (T-2160)', async () => {
    const { fake, port } = harness();
    const parse = async (body: Record<string, unknown>) => {
      const raw = JSON.stringify({ object: 'event', ...body });
      return port.parseWebhook(fake.sign(raw), raw);
    };
    /* Stripe's own wire JSON: amount_paid is a plain integer there. */
    const invoice = { ...(JSON.parse('{"amount_paid":4900}') as Record<string, unknown>), id: 'in_1', object: 'invoice', subscription: 'sub_1', currency: 'usd', attempt_count: 1 };
    const created = Date.UTC(2026, 8, 3, 7) / 1000;
    for (const type of ['invoice.paid', 'invoice.payment_failed']) {
      expect(await parse({ id: `evt_${type}`, type, created, data: { object: invoice } })).toMatchObject({ invoiceId: 'in_1', occurredAt: '2026-09-03T07:00:00.000Z' });
    }
    const bare = await parse({ id: 'evt_bare', type: 'invoice.payment_failed', data: { object: { subscription: 'sub_1' } } });
    expect(bare).toEqual({ eventId: 'evt_bare', type: 'invoice.payment_failed', subscriptionId: 'sub_1', attempt: 1 });
  });

  it('stale webhooks (older than 5 minutes) and unhandled event types are refused', async () => {
    const { fake, port } = harness();
    const c = await port.createCustomer({ partyId: 'p1', email: 'f@example.com' }, 'k1');
    const s = await port.createSubscription({ customerId: c.customerId, planCode: 'club', price, termMonths: 10, startedAt }, 'k2');
    const hook = fake.payInvoice(s.subscriptionId);
    await expect(port.parseWebhook(fake.sign(hook.rawBody, 301), hook.rawBody)).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
    const odd = JSON.stringify({ id: 'evt_odd', type: 'charge.refunded', data: { object: { id: 'ch_1' } } });
    await expect(port.parseWebhook(fake.sign(odd), odd)).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('a wrong API key and a transport failure surface as PROVIDER_UNAVAILABLE / typed errors, never as success', async () => {
    const fake = new FakeStripe({ secretKey, webhookSecret });
    const wrongKey = new StripeBillingAdapter({ secretKey: 'sk_test_other', webhookSecret, planProducts: { club: 'prod_club' }, fetch: fake.fetch });
    await expect(wrongKey.createCustomer({ partyId: 'p', email: 'f@example.com' }, 'k')).rejects.toMatchObject({ name: 'BillingError', code: 'PROVIDER_UNAVAILABLE' });
    const down = new StripeBillingAdapter({ secretKey, webhookSecret, planProducts: { club: 'prod_club' }, fetch: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch });
    await expect(down.get('sub_x')).rejects.toMatchObject({ name: 'BillingError', code: 'PROVIDER_UNAVAILABLE' });
    fake.outageRequests = 1;
    const flaky = new StripeBillingAdapter({ secretKey, webhookSecret, planProducts: { club: 'prod_club' }, fetch: fake.fetch });
    await expect(flaky.get('sub_x')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(fake.calls).toHaveLength(0); // the outage reply was served before routing: no retry happened
  });
});

const tuple = (h: { headers: Record<string, string>; rawBody: string }): [Record<string, string>, string] => [h.headers, h.rawBody];
