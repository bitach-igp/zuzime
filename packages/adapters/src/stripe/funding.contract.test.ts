// StripeFundingAdapter passes fundingContract against the fake Stripe (T-0301, REQ-WAL-002/003).
import { describe, expect, it } from 'vitest';
import { money, type Money } from '@zuz/domain';
import { fixedClock, type AdvanceableClock } from '@zuz/ports';
import { fundingContract, fundingStatementContract } from '@zuz/ports/contracts';
import { FakeStripe } from './fake-stripe.ts';
import { StripeFundingAdapter } from './funding.ts';

const secretKey = 'sk_test_fake_key';
const webhookSecret = 'whsec_fake_signing_secret';

function harness(clock: AdvanceableClock = fixedClock() as AdvanceableClock) {
  const fake = new FakeStripe({ secretKey, webhookSecret, clock });
  const port = new StripeFundingAdapter({ secretKey, webhookSecret, fetch: fake.fetch, clock });
  return { fake, port };
}

const fakes = new WeakMap<object, FakeStripe>();

/**
 * A fetch wrapper per port (T-1411), armed by the tests: lose the answer of the next POST /v1/refunds (the fake still makes the
 * refund), answer 503 for the PaymentIntent read or the refund listing, or force the listing's page size.
 */
interface Wrap {
  loseNextRefundAnswer: boolean;
  failPaymentIntentRead: boolean;
  failRefundListing: boolean;
  forceListLimit: number | undefined;
  /** T-1417: lose the answer of the next POST /v1/payment_intents, answer 503 to the PaymentIntent listing, force its page size. */
  loseNextPaymentIntentAnswer: boolean;
  failPaymentIntentListing: boolean;
  forcePiListLimit: number | undefined;
}
const wraps = new WeakMap<object, Wrap>();
const clockOfFake = new WeakMap<FakeStripe, AdvanceableClock>();
const down = () => Promise.resolve(new Response(JSON.stringify({ error: { type: 'api_error', message: 'down' } }), { status: 503, headers: { 'content-type': 'application/json' } }));

function wrappedPort(fake: FakeStripe, clock: AdvanceableClock): StripeFundingAdapter {
  const wrap: Wrap = { loseNextRefundAnswer: false, failPaymentIntentRead: false, failRefundListing: false, forceListLimit: undefined, loseNextPaymentIntentAnswer: false, failPaymentIntentListing: false, forcePiListLimit: undefined };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && /^\/v1\/payment_intents\/[^/]+$/.test(url.pathname) && wrap.failPaymentIntentRead) return down();
    if (method === 'GET' && url.pathname === '/v1/refunds') {
      if (wrap.failRefundListing) return down();
      if (wrap.forceListLimit !== undefined) {
        url.searchParams.set('limit', String(wrap.forceListLimit));
        return fake.fetch(url.href, init);
      }
    }
    if (method === 'GET' && url.pathname === '/v1/payment_intents') {
      if (wrap.failPaymentIntentListing) return down();
      if (wrap.forcePiListLimit !== undefined) {
        url.searchParams.set('limit', String(wrap.forcePiListLimit));
        return fake.fetch(url.href, init);
      }
    }
    if (method === 'POST' && url.pathname === '/v1/payment_intents' && wrap.loseNextPaymentIntentAnswer) {
      wrap.loseNextPaymentIntentAnswer = false;
      await fake.fetch(input, init);
      return down();
    }
    if (method === 'POST' && url.pathname === '/v1/refunds' && wrap.loseNextRefundAnswer) {
      wrap.loseNextRefundAnswer = false;
      await fake.fetch(input, init);
      return down();
    }
    return fake.fetch(input, init);
  }) as typeof fetch;
  const port = new StripeFundingAdapter({ secretKey, webhookSecret, fetch: fetchImpl, clock });
  wraps.set(port, wrap);
  clockOfFake.set(fake, clock);
  fakes.set(port, fake);
  return port;
}

const make = () => {
  const clock = fixedClock() as AdvanceableClock;
  return wrappedPort(new FakeStripe({ secretKey, webhookSecret, clock }), clock);
};
const refundPosts = (fake: FakeStripe) => fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/refunds').length;
let loadSeq = 0;
/** T-1411: a failed load is a cancelled 3DS intent; a returned one is a bank debit that settled and was then sent back. */
const returnedLoad = async (port: StripeFundingAdapter, amount: Money, pm = 'pm_us_bank_ok'): Promise<string> => {
  const l = await port.createLoad({ customerId: 'c', method: 'ach', amount, paymentMethodId: pm }, `S-ach-${++loadSeq}`);
  fakes.get(port)!.settlePaymentIntent(l.loadId, 'succeeded');
  return l.loadId;
};

fundingContract('stripe', make, {
  goodPaymentMethod: 'pm_card_ok',
  declinedPaymentMethod: 'pm_card_declined',
  outagePaymentMethod: 'pm_outage',
  achPaymentMethod: 'pm_us_bank_ok',
  succeededWebhook: async (port, loadId) => fakes.get(port)!.settlePaymentIntent(loadId),
  norefundPaymentMethod: 'pm_card_norefund',
  unrefundable: {
    loadIn: async (port, state, amt) => {
      const fake = fakes.get(port)!;
      if (state === 'failed') {
        const l = await port.createLoad({ customerId: 'c', method: 'card', amount: amt, paymentMethodId: 'pm_card_3ds' }, `S-3ds-${++loadSeq}`);
        fake.settlePaymentIntent(l.loadId, 'failed');
        return l.loadId;
      }
      const id = await returnedLoad(port as StripeFundingAdapter, amt);
      fake.settlePaymentIntent(id, 'returned');
      return id;
    },
    refundRequests: (port) => refundPosts(fakes.get(port)!),
  },
  lostRefund: {
    loadIn: (port, amt) => returnedLoad(port as StripeFundingAdapter, amt),
    loseNextRefundAnswer: (port) => {
      wraps.get(port)!.loseNextRefundAnswer = true;
    },
    failAtVendor: async (port, loadId) => {
      fakes.get(port)!.settlePaymentIntent(loadId, 'returned');
    },
    // A new instance over the same fake and clock, with no wrapper armed: what a restart or another worker has.
    reopen: (port) => wrappedPort(fakes.get(port)!, clockOfFake.get(fakes.get(port)!)!),
    // Stripe prunes an Idempotency-Key once it is 24 hours old (T-1416).
    outlastReplay: (port) => clockOfFake.get(fakes.get(port)!)!.advance(86_400_000 + 1_000),
  },
  findLoad: {
    loseNextLoadAnswer: (port) => {
      wraps.get(port)!.loseNextPaymentIntentAnswer = true;
    },
    failNextFind: (port) => {
      fakes.get(port)!.outageRequests = 1;
    },
  },
});

/** Stripe serialises amounts as JSON integers; built from bigint so no number literal is money. */
const wire = (minor: bigint): number => Number(minor);

/** Fails every balance_transactions request from the n-th on with a 503, like Stripe going down mid-listing. */
const listingFailFrom = new WeakMap<object, { after: number }>();
function listingHarness() {
  const clock = fixedClock() as AdvanceableClock;
  const fake = new FakeStripe({ secretKey, webhookSecret, clock });
  const plan = { after: Number.POSITIVE_INFINITY };
  let seen = 0;
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes('/v1/balance_transactions') && seen++ >= plan.after) return Promise.resolve(new Response(JSON.stringify({ error: { type: 'api_error', message: 'down' } }), { status: 503, headers: { 'content-type': 'application/json' } }));
    return fake.fetch(input, init);
  }) as typeof fetch;
  const port = new StripeFundingAdapter({ secretKey, webhookSecret, fetch: fetchImpl, clock });
  listingFailFrom.set(port, plan);
  fakes.set(port, fake);
  return { port, clock, fake };
}

const clocks = new WeakMap<object, AdvanceableClock>();
fundingStatementContract('stripe', () => {
  const h = listingHarness();
  clocks.set(h.port, h.clock);
  return h.port;
}, {
  goodPaymentMethod: 'pm_card_ok',
  achPaymentMethod: 'pm_us_bank_ok',
  slowRefundPaymentMethod: 'pm_card_slowrefund',
  clockOf: (port) => clocks.get(port)!,
  failListingFrom: (port, after) => {
    listingFailFrom.get(port)!.after = after;
  },
});

describe('StripeFundingAdapter statement listing', () => {
  it('reads balance_transactions with the created window and expands the source; an ACH debit lands when it clears', async () => {
    const { fake, port, clock } = listingHarness();
    const t0 = clock.now();
    const l = await port.createLoad({ customerId: 'c', method: 'ach', amount: money(5_000n, 'USD'), paymentMethodId: 'pm_us_bank_ok' }, 'k');
    const window = { from: t0.toISOString(), to: new Date(t0.getTime() + 2 * 86_400_000).toISOString() };
    expect((await port.listSettled(window)).entries).toEqual([]);
    clock.advance(86_400_000);
    const hook = fake.settlePaymentIntent(l.loadId);
    await port.parseWebhook(hook.headers, hook.rawBody);
    const page = await port.listSettled(window);
    expect(page.entries).toEqual([{ kind: 'charge', id: l.loadId, loadId: l.loadId, amount: money(5_000n, 'USD'), settledAt: new Date(t0.getTime() + 86_400_000).toISOString() }]);
    const call = fake.calls.filter((x) => x.path === '/v1/balance_transactions').at(-1)!;
    expect(call.form['created']).toEqual({ gte: String(Math.floor(t0.getTime() / 1000)), lt: String(Math.floor((t0.getTime() + 2 * 86_400_000) / 1000)) });
    expect(call.form['expand']).toEqual(['data.source']);
  });

  it('a settled charge with no PaymentIntent fails secure rather than being dropped from the statement', async () => {
    const odd = JSON.stringify({ object: 'list', has_more: false, data: [{ id: 'txn_1', type: 'charge', amount: wire(100n), currency: 'usd', created: 1_000, source: { id: 'ch_1', object: 'charge', payment_intent: null } }] });
    const port = new StripeFundingAdapter({ secretKey, webhookSecret, fetch: (async () => new Response(odd, { status: 200 })) as typeof fetch });
    await expect(port.listSettled({ from: '1970-01-01T00:00:00Z', to: '1970-01-02T00:00:00Z' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('skips balance transactions that are not charges or refunds (payouts, fees)', async () => {
    const body = JSON.stringify({ object: 'list', has_more: false, data: [{ id: 'txn_p', type: 'payout', amount: wire(-900n), currency: 'usd', created: 1_000, source: 'po_1' }] });
    const port = new StripeFundingAdapter({ secretKey, webhookSecret, fetch: (async () => new Response(body, { status: 200 })) as typeof fetch });
    expect((await port.listSettled({ from: '1970-01-01T00:00:00Z', to: '1970-01-02T00:00:00Z' })).entries).toEqual([]);
  });
});

describe('StripeFundingAdapter specifics', () => {
  const amount = money(10_000n, 'USD');
  /** Stripe serialises amounts as JSON integers; tests build them from bigint so no number literal is money. */
  const stripeInt = (minor: bigint): number => Number(minor);

  it('RTP is refused with UNSUPPORTED_METHOD before any vendor call', async () => {
    const { fake, port } = harness();
    await expect(port.createLoad({ customerId: 'c', method: 'rtp', amount, paymentMethodId: 'pm_card_ok' }, 'k')).rejects.toMatchObject({ code: 'UNSUPPORTED_METHOD' });
    expect(fake.calls).toHaveLength(0);
  });

  it('ACH goes through us_bank_account and is spendable after 3 business days (Mon -> Thu)', async () => {
    const monday = fixedClock('2026-11-02T10:00:00Z') as AdvanceableClock;
    const { fake, port } = harness(monday);
    const l = await port.createLoad({ customerId: 'c', method: 'ach', amount, paymentMethodId: 'pm_us_bank_ok' }, 'k');
    expect(l.status).toBe('on_hold');
    expect(l.holdUntil!.slice(0, 10)).toBe('2026-11-05');
    const call = fake.calls.find((x) => x.method === 'POST' && x.path === '/v1/payment_intents')!;
    expect(call.form['payment_method_types']).toEqual(['us_bank_account']);
    expect(call.form['amount']).toBe('10000');
    expect(call.form['currency']).toBe('usd');
    expect(call.idempotencyKey).toBe('k');
    expect((await port.getLoad(l.loadId)).holdUntil).toBe(l.holdUntil);
  });

  it('wallet loads are card PaymentIntents tagged with the wallet method', async () => {
    const { fake, port } = harness();
    const l = await port.createLoad({ customerId: 'c', method: 'apple_pay', amount, paymentMethodId: 'pm_card_ok' }, 'k');
    expect(l.method).toBe('apple_pay');
    expect(l.status).toBe('succeeded');
    const call = fake.calls.find((x) => x.method === 'POST' && x.path === '/v1/payment_intents')!;
    expect(call.form['payment_method_types']).toEqual(['card']);
    expect((call.form['metadata'] as Record<string, string>)['method']).toBe('apple_pay');
    expect((await port.getLoad(l.loadId)).method).toBe('apple_pay');
  });

  it('a 3DS challenge comes back as requires_action with the client secret', async () => {
    const { port } = harness();
    const l = await port.createLoad({ customerId: 'c', method: 'card', amount, paymentMethodId: 'pm_card_3ds' }, 'k');
    expect(l.status).toBe('requires_action');
    expect(l.clientSecret).toMatch(/_secret_/);
  });

  it('a failed PaymentIntent webhook maps to failed with the decline code', async () => {
    const { fake, port } = harness();
    const l = await port.createLoad({ customerId: 'c', method: 'card', amount, paymentMethodId: 'pm_card_3ds' }, 'k');
    const hook = fake.settlePaymentIntent(l.loadId, 'failed');
    const e = await port.parseWebhook(hook.headers, hook.rawBody);
    expect(e.load.status).toBe('failed');
    expect(e.load.failureCode).toBe('generic_decline');
  });

  it('a returned ACH debit (requires_payment_method with a payment error) is failed, not left waiting for the member', async () => {
    const { fake, port } = harness();
    const l = await port.createLoad({ customerId: 'c', method: 'ach', amount, paymentMethodId: 'pm_us_bank_ok' }, 'k');
    expect(l.status).toBe('on_hold');
    const hook = fake.settlePaymentIntent(l.loadId, 'returned');
    const e = await port.parseWebhook(hook.headers, hook.rawBody);
    expect(e.load.status).toBe('failed');
    expect(e.load.failureCode).toBe('insufficient_funds');
    expect((await port.getLoad(l.loadId)).status).toBe('failed');
  });

  it('a card intent back at requires_payment_method after a declined attempt can be retried, so it is not failed', async () => {
    const { fake, port } = harness();
    const l = await port.createLoad({ customerId: 'c', method: 'card', amount, paymentMethodId: 'pm_card_3ds' }, 'k');
    const hook = fake.settlePaymentIntent(l.loadId, 'returned');
    const e = await port.parseWebhook(hook.headers, hook.rawBody);
    expect(e.load.status).toBe('requires_action');
  });

  it('a fresh requires_payment_method intent with no payment error still waits for the member', async () => {
    const { fake, port } = harness();
    const l = await port.createLoad({ customerId: 'c', method: 'card', amount, paymentMethodId: 'pm_card_3ds' }, 'k');
    const hook = fake.settlePaymentIntent(l.loadId, 'reset');
    const e = await port.parseWebhook(hook.headers, hook.rawBody);
    expect(e.load.status).toBe('requires_action');
    expect(e.load.failureCode).toBeUndefined();
  });

  it('refuses a webhook whose amount differs from the load it created', async () => {
    const { fake, port } = harness();
    const l = await port.createLoad({ customerId: 'c', method: 'card', amount, paymentMethodId: 'pm_card_ok' }, 'k');
    const tampered = JSON.stringify({ id: 'evt_t', type: 'payment_intent.succeeded', data: { object: { id: l.loadId, amount: stripeInt(999n), currency: 'usd', status: 'succeeded', metadata: { method: 'card' } } } });
    await expect(port.parseWebhook(fake.sign(tampered), tampered)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('refunds post to /v1/refunds against the PaymentIntent with the key; a pending refund is read back by id', async () => {
    const { fake, port } = harness();
    const l = await port.createLoad({ customerId: 'c', method: 'card', amount, paymentMethodId: 'pm_card_slowrefund' }, 'k');
    const r = await port.refund({ loadId: l.loadId, amount: money(2_500n, 'USD') }, 'rk');
    expect(r).toMatchObject({ loadId: l.loadId, amount: money(2_500n, 'USD'), status: 'pending' });
    const call = fake.calls.find((x) => x.method === 'POST' && x.path === '/v1/refunds')!;
    expect(call.form['payment_intent']).toBe(l.loadId);
    expect(call.form['amount']).toBe('2500');
    expect(call.idempotencyKey).toBe('rk');
    fake.settleRefund(r.refundId);
    expect((await port.getRefund(r.refundId)).status).toBe('succeeded');
    await expect(port.getRefund('re_nope')).rejects.toMatchObject({ code: 'UNKNOWN_REFUND' });
  });

  it('unknown payment methods and unknown statuses fail secure', async () => {
    const { fake, port } = harness();
    await expect(port.createLoad({ customerId: 'c', method: 'card', amount, paymentMethodId: 'pm_mystery' }, 'k')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const odd = JSON.stringify({ id: 'evt_o', type: 'payment_intent.succeeded', data: { object: { id: 'pi_x', amount: stripeInt(100n), currency: 'usd', status: 'teleported', metadata: { method: 'card' } } } });
    await expect(port.parseWebhook(fake.sign(odd), odd)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });
});

describe('StripeFundingAdapter refund of a failed load (T-1411, TST-WAL-005)', () => {
  const amount = money(10_000n, 'USD');
  const setup = () => {
    const clock = fixedClock() as AdvanceableClock;
    const fake = new FakeStripe({ secretKey, webhookSecret, clock });
    const port = wrappedPort(fake, clock);
    return { fake, port, wrap: wraps.get(port)!, clock };
  };

  it('a refund of a succeeded load reads the PaymentIntent once and lists once before the post (C3, T-1416)', async () => {
    const { fake, port } = setup();
    const l = await port.createLoad({ customerId: 'c', method: 'card', amount, paymentMethodId: 'pm_card_ok' }, 'k-ok-0001');
    const before = fake.calls.length;
    await port.refund({ loadId: l.loadId, amount }, 'rk-ok-0001');
    expect(fake.calls.slice(before).map((c) => `${c.method} ${c.path}`)).toEqual([`GET /v1/payment_intents/${l.loadId}`, 'GET /v1/refunds', 'POST /v1/refunds']);
  });

  it('an outage on the PaymentIntent read is PROVIDER_UNAVAILABLE and no refund is posted (C2)', async () => {
    const { fake, port, wrap } = setup();
    const l = await port.createLoad({ customerId: 'c', method: 'card', amount, paymentMethodId: 'pm_card_ok' }, 'k-out-0001');
    wrap.failPaymentIntentRead = true;
    await expect(port.refund({ loadId: l.loadId, amount }, 'rk-out-0001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(refundPosts(fake)).toBe(0);
  });

  it('an outage on the refund listing of a returned load is PROVIDER_UNAVAILABLE, not a refusal, and no refund is posted (C2)', async () => {
    const { fake, port, wrap } = setup();
    const id = await returnedLoad(port, amount);
    fake.settlePaymentIntent(id, 'returned');
    wrap.failRefundListing = true;
    await expect(port.refund({ loadId: id, amount }, 'rk-list-0001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(refundPosts(fake)).toBe(0);
  });

  it('the listing pages: the refund under the key is found on a later page, and the other keys are refused (C2)', async () => {
    const { fake, port, clock } = setup();
    const id = await returnedLoad(port, amount);
    const mine = await port.refund({ loadId: id, amount: money(1_000n, 'USD') }, 'rk-page-mine');
    await port.refund({ loadId: id, amount: money(2_000n, 'USD') }, 'rk-page-other1');
    await port.refund({ loadId: id, amount: money(3_000n, 'USD') }, 'rk-page-other2');
    fake.settlePaymentIntent(id, 'returned');
    const posts = refundPosts(fake);
    const fresh = wrappedPort(fake, clock);
    wraps.get(fresh)!.forceListLimit = 1;
    const listings = () => fake.calls.filter((c) => c.method === 'GET' && c.path === '/v1/refunds').length;
    const listed = listings();
    expect(await fresh.refund({ loadId: id, amount: money(1_000n, 'USD') }, 'rk-page-mine')).toEqual(mine);
    expect(listings() - listed).toBe(3);
    await expect(fresh.refund({ loadId: id, amount: money(1_000n, 'USD') }, 'rk-page-none')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(refundPosts(fake)).toBe(posts);
  });
});

describe('StripeFundingAdapter refund lookup on every call (T-1416, TST-WAL-005)', () => {
  const amount = money(10_000n, 'USD');
  const day = 86_400_000;
  const setup = () => {
    const clock = fixedClock() as AdvanceableClock;
    const fake = new FakeStripe({ secretKey, webhookSecret, clock });
    const port = wrappedPort(fake, clock);
    return { fake, port, wrap: wraps.get(port)!, clock };
  };
  const refundsAtFake = async (fake: FakeStripe, loadId: string): Promise<number> => {
    const res = await fake.fetch(`https://api.stripe.com/v1/refunds?payment_intent=${loadId}&limit=100`, { headers: { authorization: `Bearer ${secretKey}` } });
    return ((await res.json()) as { data: unknown[] }).data.length;
  };

  it('the fake replays an Idempotency-Key for 24 hours and forgets it after (C6)', async () => {
    const { fake, port, clock } = setup();
    const l = await port.createLoad({ customerId: 'c', method: 'card', amount, paymentMethodId: 'pm_card_ok' }, 'k-c6-0001');
    const post = () => fake.fetch('https://api.stripe.com/v1/refunds', { method: 'POST', headers: { authorization: `Bearer ${secretKey}`, 'content-type': 'application/x-www-form-urlencoded', 'idempotency-key': 'rk-c6-0001' }, body: `payment_intent=${l.loadId}&amount=100` });
    const first = (await (await post()).json()) as { id: string };
    expect(((await (await post()).json()) as { id: string }).id).toBe(first.id);
    expect(await refundsAtFake(fake, l.loadId)).toBe(1);
    clock.advance(day);
    expect(((await (await post()).json()) as { id: string }).id).toBe(first.id);
    expect(await refundsAtFake(fake, l.loadId)).toBe(1);
    clock.advance(1_000);
    expect(((await (await post()).json()) as { id: string }).id).not.toBe(first.id);
    expect(await refundsAtFake(fake, l.loadId)).toBe(2);
  });

  it('an outage on the refund listing of a succeeded load is PROVIDER_UNAVAILABLE and no refund is posted (C7)', async () => {
    const { fake, port, wrap } = setup();
    const l = await port.createLoad({ customerId: 'c', method: 'card', amount, paymentMethodId: 'pm_card_ok' }, 'k-c7-0001');
    wrap.failRefundListing = true;
    await expect(port.refund({ loadId: l.loadId, amount }, 'rk-c7-0001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(refundPosts(fake)).toBe(0);
  });

  it('a refund made over 24 hours ago is returned to a fresh adapter with no post, found on the second page among other keys (C8)', async () => {
    const { fake, port, clock } = setup();
    const l = await port.createLoad({ customerId: 'c', method: 'card', amount, paymentMethodId: 'pm_card_ok' }, 'k-c8-0001');
    const mine = await port.refund({ loadId: l.loadId, amount: money(2_000n, 'USD') }, 'rk-c8-mine1');
    await port.refund({ loadId: l.loadId, amount: money(1_000n, 'USD') }, 'rk-c8-other1');
    clock.advance(2 * day);
    const posts = refundPosts(fake);
    const fresh = wrappedPort(fake, clock);
    wraps.get(fresh)!.forceListLimit = 1;
    expect(await fresh.refund({ loadId: l.loadId, amount: money(2_000n, 'USD') }, 'rk-c8-mine1')).toEqual(mine);
    expect(refundPosts(fake)).toBe(posts);
  });
});

// T-2011 (REQ-WAL-005): a caller that is refused ends the refund and gives the money back, so a refusal is only what Stripe says of the refund itself.
describe('StripeFundingAdapter: only a definite answer refuses a refund (T-2011, TST-WAL-005)', () => {
  const amount = money(10_000n, 'USD');
  const READ = /^GET \/v1\/payment_intents\/[^/]+$/;
  const LISTING = /^GET \/v1\/refunds$/;
  const POST = /^POST \/v1\/refunds$/;
  /** `answer` is asked first, for each request; what it leaves undefined goes to the fake. */
  const setup = async () => {
    const fake = new FakeStripe({ secretKey, webhookSecret });
    const on: { answer: (request: string, real: () => Promise<Response>) => Promise<Response> | undefined } = { answer: () => undefined };
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const real = () => fake.fetch(input, init);
      return (await on.answer(`${(init?.method ?? 'GET').toUpperCase()} ${new URL(String(input)).pathname}`, real)) ?? real();
    }) as typeof fetch;
    const port = new StripeFundingAdapter({ secretKey, webhookSecret, fetch: fetchImpl });
    const { loadId } = await port.createLoad({ customerId: 'c', method: 'card', amount, paymentMethodId: 'pm_card_ok' }, 'k-t2011-0001');
    return { fake, port, on, loadId };
  };
  const says = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const error = (status: number, type: string, code?: string) => says(status, { error: { type, message: 'no', ...(code ? { code } : {}) } });
  const once = (at: RegExp, reply: () => Response) => {
    let done = false;
    return (request: string) => (!done && at.test(request) ? ((done = true), Promise.resolve(reply())) : undefined);
  };
  const madeAt = async (fake: FakeStripe, loadId: string): Promise<number> =>
    ((await (await fake.fetch(`https://api.stripe.com/v1/refunds?payment_intent=${loadId}&limit=100`, { headers: { authorization: `Bearer ${secretKey}` } })).json()) as { data: unknown[] }).data.length;

  it('two refunds at once under one key: the one told that the key is in use is PROVIDER_UNAVAILABLE while the other succeeds, and asked again it is the same refund', async () => {
    const { fake, port, on, loadId } = await setup();
    let reached!: () => void;
    let release!: () => void;
    const atStripe = new Promise<void>((r) => (reached = r));
    const held = new Promise<void>((r) => (release = r));
    let posts = 0;
    on.answer = (request, real) => {
      if (!POST.test(request)) return undefined;
      posts += 1;
      if (posts > 1) return Promise.resolve(error(409, 'idempotency_error', 'idempotency_key_in_use'));
      reached();
      return held.then(real);
    };
    const first = port.refund({ loadId, amount }, 'rk-t2011-both');
    await atStripe;
    await expect(port.refund({ loadId, amount }, 'rk-t2011-both')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    release();
    const made = await first;
    expect(made.status).toBe('succeeded');
    const fresh = new StripeFundingAdapter({ secretKey, webhookSecret, fetch: fake.fetch });
    expect(await fresh.refund({ loadId, amount }, 'rk-t2011-both')).toEqual(made);
    expect([posts, await madeAt(fake, loadId)]).toEqual([2, 1]);
  });

  const DOUBT: [string, RegExp, () => Response][] = [
    ['401 on the read of the load', READ, () => error(401, 'invalid_request_error', 'api_key_expired')],
    ['403 on the read of the load', READ, () => error(403, 'invalid_request_error')],
    ['400 on the read of the load', READ, () => error(400, 'invalid_request_error')],
    ['404 on the read of the load that names no missing object', READ, () => error(404, 'invalid_request_error')],
    ['401 on the refund listing', LISTING, () => error(401, 'invalid_request_error', 'api_key_expired')],
    ['403 on the refund listing', LISTING, () => error(403, 'invalid_request_error')],
    ['400 on the refund listing', LISTING, () => error(400, 'invalid_request_error')],
    ['404 on the refund listing', LISTING, () => error(404, 'invalid_request_error', 'resource_missing')],
    ['401 on the refund', POST, () => error(401, 'invalid_request_error', 'api_key_expired')],
    ['403 on the refund', POST, () => error(403, 'invalid_request_error')],
    ['409 on the refund', POST, () => error(409, 'invalid_request_error', 'idempotency_key_in_use')],
    ['key used with other parameters, on the refund', POST, () => error(400, 'idempotency_error')],
    ['404 on the refund that names no missing object', POST, () => error(404, 'invalid_request_error')],
    ['400 with no error of Stripe in it, on the refund', POST, () => says(400, { message: 'Bad Request' })],
    ['400 that is not JSON, on the refund', POST, () => new Response('<html></html>', { status: 400 })],
    ['a refund that cannot be read', POST, () => says(200, { object: 'refund' })],
  ];
  it.each(DOUBT)('%s is PROVIDER_UNAVAILABLE, and the same key then makes one refund', async (_name, at, reply) => {
    const { fake, port, on, loadId } = await setup();
    on.answer = once(at, reply);
    await expect(port.refund({ loadId, amount }, 'rk-t2011-doubt')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await port.refund({ loadId, amount }, 'rk-t2011-doubt')).status).toBe('succeeded');
    expect(await madeAt(fake, loadId)).toBe(1);
  });

  it('what Stripe says of the refund itself is a refusal: more than remains, an object it does not have, a declined request', async () => {
    for (const [reply, code] of [
      [() => error(400, 'invalid_request_error', 'charge_already_refunded'), 'VALIDATION_FAILED'],
      [() => error(404, 'invalid_request_error', 'resource_missing'), 'UNKNOWN_LOAD'],
      [() => error(402, 'card_error', 'card_declined'), 'DECLINED'],
    ] as const) {
      const { fake, port, on, loadId } = await setup();
      on.answer = once(POST, reply);
      await expect(port.refund({ loadId, amount }, 'rk-t2011-no')).rejects.toMatchObject({ code });
      expect(await madeAt(fake, loadId)).toBe(0);
    }
  });

  it.each([401, 403, 409])('a %i says nothing of what was asked, whatever was asked: a load, its read, a refund read and the statement are PROVIDER_UNAVAILABLE', async (status) => {
    const { port, on, loadId } = await setup();
    const r = await port.refund({ loadId, amount: money(100n, 'USD') }, 'rk-t2011-read');
    on.answer = () => Promise.resolve(error(status, 'invalid_request_error'));
    const asked = [
      () => port.createLoad({ customerId: 'c', method: 'card', amount, paymentMethodId: 'pm_card_ok' }, 'k-t2011-0002'),
      () => port.getLoad(loadId),
      () => port.getRefund(r.refundId),
      () => port.listSettled({ from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' }),
    ];
    for (const ask of asked) await expect(ask()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });
});

describe('StripeFundingAdapter load create looks up its key before posting (T-1417, TST-WAL-002, TST-WAL-003)', () => {
  const amount = money(10_000n, 'USD');
  const day = 86_400_000;
  const setup = () => {
    const clock = fixedClock() as AdvanceableClock;
    const fake = new FakeStripe({ secretKey, webhookSecret, clock });
    const port = wrappedPort(fake, clock);
    return { fake, port, wrap: wraps.get(port)!, clock };
  };
  const card = (customerId = 'c', paymentMethodId = 'pm_card_ok', minor = 10_000n) => ({ customerId, method: 'card' as const, amount: money(minor, 'USD'), paymentMethodId });
  const posts = (fake: FakeStripe) => fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/payment_intents').length;
  const listings = (fake: FakeStripe) => fake.calls.filter((c) => c.method === 'GET' && c.path === '/v1/payment_intents').length;
  const auth = { authorization: `Bearer ${secretKey}` };
  const list = async (fake: FakeStripe, query: string) => (await (await fake.fetch(`https://api.stripe.com/v1/payment_intents?${query}`, { headers: auth })).json()) as { data: { id: string; created: number; customer: string }[]; has_more: boolean };

  it('L2: the fake lists a customer\'s PaymentIntents newest first with created, and pages by starting_after', async () => {
    const { fake, port, clock } = setup();
    const a = await port.createLoad(card('c'), 'k-l2-aaaa');
    clock.advance(1_000);
    const b = await port.createLoad(card('c'), 'k-l2-bbbb');
    await port.createLoad(card('other'), 'k-l2-other');
    clock.advance(1_000);
    const d = await port.createLoad(card('c'), 'k-l2-dddd');
    const all = await list(fake, 'customer=c');
    expect(all.data.map((x) => x.id)).toEqual([d.loadId, b.loadId, a.loadId]);
    expect(all.has_more).toBe(false);
    expect(all.data.every((x) => x.customer === 'c' && typeof x.created === 'number')).toBe(true);
    expect(all.data[0]!.created).toBeGreaterThan(all.data[2]!.created);
    const seen: string[] = [];
    let after = '';
    for (let i = 0; i < 5; i++) {
      const page = await list(fake, `customer=c&limit=1${after ? `&starting_after=${after}` : ''}`);
      seen.push(...page.data.map((x) => x.id));
      if (!page.has_more) break;
      after = page.data.at(-1)!.id;
    }
    expect(seen).toEqual([d.loadId, b.loadId, a.loadId]);
  });

  it('L3: a PaymentIntent made under the key whose answer was lost is found on page 3 of the listing, and nothing is posted', async () => {
    const { fake, port, wrap, clock } = setup();
    wrap.loseNextPaymentIntentAnswer = true;
    await expect(port.createLoad(card(), 'k-l3-lost')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const made = (await list(fake, 'customer=c')).data[0]!.id;
    clock.advance(1_000);
    await port.createLoad(card(), 'k-l3-other1');
    clock.advance(1_000);
    await port.createLoad(card(), 'k-l3-other2');
    clock.advance(day + 1_000);
    const fresh = wrappedPort(fake, clock);
    wraps.get(fresh)!.forcePiListLimit = 1;
    const before = listings(fake);
    expect((await fresh.createLoad(card(), 'k-l3-lost')).loadId).toBe(made);
    expect(posts(fake)).toBe(3);
    expect(listings(fake) - before).toBeGreaterThanOrEqual(3);
  });

  it('L3b: two PaymentIntents under one key: the first made is returned, not the later one', async () => {
    const { fake, port, clock } = setup();
    const p1 = await port.createLoad(card(), 'k-l3b-key1');
    clock.advance(1_000);
    const body = 'amount=10000&currency=usd&customer=c&payment_method=pm_card_ok&payment_method_types[0]=card&confirm=true&off_session=true&metadata[method]=card&metadata[loadKey]=k-l3b-key1';
    const dup = await fake.fetch('https://api.stripe.com/v1/payment_intents', { method: 'POST', headers: { ...auth, 'content-type': 'application/x-www-form-urlencoded', 'idempotency-key': 'k-l3b-other' }, body });
    const p2 = ((await dup.json()) as { id: string }).id;
    expect(p2).not.toBe(p1.loadId);
    clock.advance(1_000);
    await port.createLoad(card(), 'k-l3b-key2');
    clock.advance(day + 1_000);
    const fresh = wrappedPort(fake, clock);
    wraps.get(fresh)!.forcePiListLimit = 1;
    const n = posts(fake);
    expect((await fresh.createLoad(card(), 'k-l3b-key1')).loadId).toBe(p1.loadId);
    expect(posts(fake)).toBe(n);
  });

  it('L4: a key reused with another amount or method family is VALIDATION_FAILED with no post; another card of the same family returns the load', async () => {
    const { fake, port, clock } = setup();
    const a = await port.createLoad(card(), 'k-l4-key01');
    clock.advance(day + 1_000);
    const fresh = wrappedPort(fake, clock);
    const n = posts(fake);
    await expect(fresh.createLoad(card('c', 'pm_card_ok', 12_000n), 'k-l4-key01')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(fresh.createLoad({ customerId: 'c', method: 'ach', amount, paymentMethodId: 'pm_us_bank_ok' }, 'k-l4-key01')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(posts(fake)).toBe(n);
    expect((await fresh.createLoad(card('c', 'pm_card_other'), 'k-l4-key01')).loadId).toBe(a.loadId);
    expect(posts(fake)).toBe(n);
  });

  it('L5a: a 3DS load the member\'s authentication then failed is answered requires_action with its client secret, not DECLINED, and nothing is posted', async () => {
    const { fake, port, clock } = setup();
    const a = await port.createLoad(card('c', 'pm_card_3ds'), 'k-l5a-key1');
    expect(a.status).toBe('requires_action');
    fake.settlePaymentIntent(a.loadId, 'returned');
    clock.advance(day + 1_000);
    const fresh = wrappedPort(fake, clock);
    const n = posts(fake);
    const b = await fresh.createLoad(card('c', 'pm_card_3ds'), 'k-l5a-key1');
    expect(b).toMatchObject({ loadId: a.loadId, status: 'requires_action' });
    expect(b.clientSecret).toMatch(/_secret_/);
    expect(posts(fake)).toBe(n);
  });

  it('L6 (T-2024): findLoad reads every page, posts nothing and returns the first made; a card back at requires_payment_method reads as getLoad does', async () => {
    const { fake, port, wrap, clock } = setup();
    wrap.loseNextPaymentIntentAnswer = true;
    await expect(port.createLoad(card('c', 'pm_card_3ds'), 'k-l6-lost')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const made = (await list(fake, 'customer=c')).data[0]!.id;
    clock.advance(1_000);
    await port.createLoad(card(), 'k-l6-other1');
    await port.createLoad(card('d'), 'k-l6-other2');
    fake.settlePaymentIntent(made, 'returned');
    clock.advance(day + 1_000);
    const fresh = wrappedPort(fake, clock);
    wraps.get(fresh)!.forcePiListLimit = 1;
    const [n, before] = [posts(fake), listings(fake)];
    const found = await fresh.findLoad('c', 'k-l6-lost');
    expect(found).toEqual(await fresh.getLoad(made));
    expect(found).toMatchObject({ loadId: made, status: 'requires_action' });
    expect(listings(fake) - before).toBe(2);
    expect(await fresh.findLoad('d', 'k-l6-lost')).toBeUndefined();
    expect(posts(fake)).toBe(n);
  });

  it('L7 (T-2024): findLoad gives an ACH load its hold date; an outage on a later page, and a list that cannot be read, are PROVIDER_UNAVAILABLE', async () => {
    const { fake, port, clock } = setup();
    const a = await port.createLoad({ customerId: 'c', method: 'ach', amount, paymentMethodId: 'pm_us_bank_ok' }, 'k-l7-ach1');
    expect(await wrappedPort(fake, clock).findLoad('c', 'k-l7-ach1')).toMatchObject({ loadId: a.loadId, status: 'on_hold', holdUntil: a.holdUntil });
    let page = 0;
    const answers = [
      { object: 'list', has_more: true, data: [{ id: 'pi_x', metadata: {} }] },
      { error: { type: 'api_error', message: 'down' } },
    ];
    const broken = (bodies: unknown[]) => new StripeFundingAdapter({ secretKey, webhookSecret, clock, fetch: (async () => { const b = bodies[page++]!; return new Response(JSON.stringify(b), { status: 'error' in (b as object) ? 503 : 200 }); }) as typeof fetch });
    await expect(broken(answers).findLoad('c', 'k-l7-none')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(page).toBe(2);
    page = 0;
    await expect(broken([{ object: 'list' }]).findLoad('c', 'k-l7-none')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    page = 0;
    const others = { id: 'pi_y', customer: 'd', amount: wire(10_000n), currency: 'usd', status: 'succeeded', metadata: { method: 'card', loadKey: 'k-l7-none' } };
    await expect(broken([{ object: 'list', has_more: false, data: [others] }]).findLoad('c', 'k-l7-none')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('L5b: an outage on the listing is PROVIDER_UNAVAILABLE and nothing is posted', async () => {
    const { fake, port, wrap } = setup();
    wrap.failPaymentIntentListing = true;
    await expect(port.createLoad(card(), 'k-l5b-key1')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(posts(fake)).toBe(0);
  });
});
