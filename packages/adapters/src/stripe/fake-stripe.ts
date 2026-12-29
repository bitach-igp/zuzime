// In-memory fake of the handful of Stripe endpoints the adapters call. It speaks Stripe's wire shape
// (form-encoded requests, JSON objects with `object`, `error` envelopes, Idempotency-Key replay for 24 hours like Stripe,
// Stripe-Signature webhooks) so the contract suites exercise the real request/response mapping.
// Deterministic fixtures (test only; never ship):
//   customer email ending "@declined.example" -> 402 card_error on subscription create
//   customer email ending "@outage.example"   -> 503 api_error on customer create
//   payment_method "pm_card_declined"         -> 402 card_error (generic_decline)
//   payment_method "pm_outage"                -> 503 api_error
//   payment_method "pm_card_3ds"              -> PaymentIntent requires_action
//   payment_method "pm_us_bank_ok"            -> PaymentIntent processing (ACH)
//   any other "pm_card_*" / "pm_us_bank_*"    -> succeeded / processing; unknown pm -> 400 resource_missing
//   GET /v1/balance_transactions             -> settled charges and refunds (created filter, starting_after, has_more)
//   GET /v1/subscriptions?customer=...        -> a customer's subscriptions, newest first; cancelled ones only with status=all (limit, starting_after, has_more)
//   GET /v1/payment_intents?customer=...      -> a customer's PaymentIntents, newest first (limit, starting_after, has_more; created on each)
//   GET /v1/refunds?payment_intent=...        -> a PaymentIntent's refunds, newest first (limit, starting_after, has_more)
// Control hooks: failInvoice(), payInvoice(), settlePaymentIntent() return signed webhooks; answerNext() answers one request with an error.
import type { Clock } from '@zuz/ports';
import { signStripePayload } from './signature.ts';

export interface FakeStripeOptions {
  secretKey: string;
  webhookSecret: string;
  clock?: Clock;
}

type Json = Record<string, unknown>;
type Form = { [k: string]: string | Form | Form[] };
type Reply = { status: number; body: Json };

interface Sub {
  id: string;
  customer: string;
  status: 'active' | 'past_due' | 'canceled' | 'incomplete_expired';
  unit_amount: bigint;
  currency: string;
  product: string;
  created: bigint;
  current_period_end: bigint;
  cancel_at: bigint | undefined;
  cancel_at_period_end: boolean;
  canceled_at: bigint | undefined;
  paused: boolean;
  metadata: Record<string, string>;
}

interface Rf {
  id: string;
  payment_intent: string;
  amount: bigint;
  currency: string;
  status: 'succeeded' | 'pending' | 'failed';
  failure_reason?: string;
  metadata: Record<string, string>;
  /** Stamped when the refund is made, not when it is read. */
  created: bigint;
}

/** A balance transaction: Stripe's settlement record. `source` is a charge (`ch_`) or a refund (`re_`). */
interface Bt {
  id: string;
  type: 'charge' | 'refund';
  source: { id: string; object: 'charge' | 'refund'; payment_intent: string };
  amount: bigint;
  currency: string;
  created: bigint;
}

interface Pi {
  id: string;
  amount: bigint;
  currency: string;
  customer: string | undefined;
  payment_method: string;
  payment_method_types: string[];
  status: 'succeeded' | 'processing' | 'requires_action' | 'canceled' | 'requires_payment_method';
  /** What Stripe reports as `last_payment_error`: set when a payment attempt failed, a decline or an ACH return. */
  last_error?: { code: string; decline_code: string };
  metadata: Record<string, string>;
  client_secret: string;
  /** Stamped when the PaymentIntent is made, in clock seconds. */
  created: bigint;
}

export class FakeStripe {
  readonly fetch: typeof fetch;
  readonly webhookSecret: string;
  /** Every request seen, without bodies or auth, so tests can assert call shapes. */
  readonly calls: { method: string; path: string; idempotencyKey: string | undefined; form: Form }[] = [];
  private readonly customers = new Map<string, { id: string; email: string; metadata: Record<string, string> }>();
  private readonly subs = new Map<string, Sub>();
  private readonly pis = new Map<string, Pi>();
  private readonly refunds = new Map<string, Rf>();
  private readonly balanceTransactions: Bt[] = [];
  private readonly idem = new Map<string, { fingerprint: string; reply: Reply; at: bigint }>();
  private readonly clock: Clock;
  private readonly secretKey: string;
  private seq = 0;
  private readonly answers: { method: string; reply: Reply }[] = [];
  /** Per-call failure injection: the next N requests get a 503. */
  outageRequests = 0;

  constructor(opts: FakeStripeOptions) {
    this.secretKey = opts.secretKey;
    this.webhookSecret = opts.webhookSecret;
    this.clock = opts.clock ?? { now: () => new Date() };
    this.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? init.body : '';
      const reply = this.handle(method, url, headers, body);
      return new Response(JSON.stringify(reply.body, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)), {
        status: reply.status,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
  }

  // ---- control hooks (what the Stripe dashboard / clock would do) ----

  failInvoice(subscriptionId: string, attempt = 1): { headers: Record<string, string>; rawBody: string } {
    const s = this.mustSub(subscriptionId);
    s.status = 'past_due';
    return this.event('invoice.payment_failed', this.invoiceFor(s, 'open', attempt));
  }

  payInvoice(subscriptionId: string): { headers: Record<string, string>; rawBody: string } {
    const s = this.mustSub(subscriptionId);
    if (s.status === 'past_due') s.status = 'active';
    return this.event('invoice.paid', this.invoiceFor(s, 'paid', 1));
  }

  /** An `incomplete` subscription nobody paid within 23 hours, as Stripe leaves it. */
  expireSubscription(subscriptionId: string): void {
    this.mustSub(subscriptionId).status = 'incomplete_expired';
  }

  subscriptionUpdated(subscriptionId: string): { headers: Record<string, string>; rawBody: string } {
    return this.event('customer.subscription.updated', this.subJson(this.mustSub(subscriptionId)));
  }

  /**
   * Moves a PaymentIntent the way Stripe does. `failed`: the intent is canceled. `returned`: a bank debit that was
   * `processing` comes back (R01 and the like), so Stripe returns it to `requires_payment_method` with a
   * `last_payment_error`, it is not canceled. `reset`: back to `requires_payment_method` with no error (a fresh
   * attempt is possible), which is not a failure.
   */
  settlePaymentIntent(id: string, outcome: 'succeeded' | 'failed' | 'returned' | 'reset' = 'succeeded'): { headers: Record<string, string>; rawBody: string } {
    const pi = this.pis.get(id);
    if (!pi) throw new Error(`fake stripe: no payment intent ${id}`);
    switch (outcome) {
      case 'succeeded':
        if (pi.status !== 'succeeded') this.settleBt(pi);
        pi.status = 'succeeded';
        delete pi.last_error;
        return this.event('payment_intent.succeeded', this.piJson(pi));
      case 'failed':
        pi.status = 'canceled';
        pi.last_error = { code: 'payment_intent_payment_attempt_failed', decline_code: 'generic_decline' };
        return this.event('payment_intent.payment_failed', this.piJson(pi));
      case 'returned':
        pi.status = 'requires_payment_method';
        pi.last_error = { code: 'payment_intent_payment_attempt_failed', decline_code: 'insufficient_funds' };
        return this.event('payment_intent.payment_failed', this.piJson(pi));
      case 'reset':
        pi.status = 'requires_payment_method';
        delete pi.last_error;
        return this.event('payment_intent.requires_action', this.piJson(pi));
    }
  }

  /** Control hook: the next request with this method is answered with this error. Nothing is made, and nothing is kept under its key. */
  answerNext(method: 'GET' | 'POST' | 'DELETE', status: number, type: string, code?: string): void {
    this.answers.push({ method, reply: err(status, type, 'answered by the test', code) });
  }

  /** Signs an arbitrary event body; `ageSeconds` back-dates the timestamp to test the tolerance window. */
  sign(rawBody: string, ageSeconds = 0): Record<string, string> {
    const t = Math.floor(this.clock.now().getTime() / 1000) - ageSeconds;
    return { 'stripe-signature': signStripePayload(this.webhookSecret, rawBody, t) };
  }

  // ---- request routing ----

  private handle(method: string, url: URL, headers: Headers, body: string): Reply {
    if (headers.get('authorization') !== `Bearer ${this.secretKey}`) return err(401, 'invalid_request_error', 'Invalid API Key provided', 'api_key_invalid');
    if (this.outageRequests > 0) {
      this.outageRequests -= 1;
      return err(503, 'api_error', 'Service unavailable');
    }
    const form = method === 'GET' ? decodeForm(url.searchParams.toString()) : decodeForm(body);
    const idempotencyKey = headers.get('idempotency-key') ?? undefined;
    this.calls.push({ method, path: url.pathname, idempotencyKey, form });
    const queued = this.answers.findIndex((a) => a.method === method);
    if (queued >= 0) return this.answers.splice(queued, 1)[0]!.reply;
    const fingerprint = `${method} ${url.pathname} ${body}`;
    if (idempotencyKey) {
      let prior = this.idem.get(idempotencyKey);
      // Stripe prunes a key once it is older than 24 hours: the same request then is a new request.
      if (prior && this.now() - prior.at > IDEMPOTENCY_WINDOW_SECONDS) {
        this.idem.delete(idempotencyKey);
        prior = undefined;
      }
      if (prior) {
        if (prior.fingerprint !== fingerprint) return err(400, 'idempotency_error', 'Keys for idempotent requests can only be used with the same parameters');
        return prior.reply;
      }
    }
    const reply = this.route(method, url.pathname, form);
    if (idempotencyKey) this.idem.set(idempotencyKey, { fingerprint, reply, at: this.now() });
    return reply;
  }

  private route(method: string, path: string, form: Form): Reply {
    const seg = path.split('/').filter(Boolean); // ['v1', 'subscriptions', 'sub_1']
    if (seg[0] !== 'v1') return err(404, 'invalid_request_error', `Unrecognized request URL (${method}: ${path})`);
    const [, resource, id] = seg;
    if (resource === 'customers' && method === 'POST' && !id) return this.createCustomer(form);
    if (resource === 'setup_intents' && method === 'POST' && !id) return this.createSetupIntent(form);
    if (resource === 'subscriptions' && method === 'POST' && !id) return this.createSubscription(form);
    if (resource === 'subscriptions' && method === 'GET' && !id) return this.listSubscriptions(form);
    if (resource === 'subscriptions' && id && method === 'GET') return this.withSub(id, (s) => ok(this.subJson(s)));
    if (resource === 'subscriptions' && id && method === 'POST') return this.withSub(id, (s) => this.updateSubscription(s, form));
    if (resource === 'subscriptions' && id && method === 'DELETE') return this.withSub(id, (s) => this.cancelNow(s));
    if (resource === 'payment_intents' && method === 'POST' && !id) return this.createPaymentIntent(form);
    if (resource === 'payment_intents' && method === 'GET' && !id) return this.listPaymentIntents(form);
    if (resource === 'payment_intents' && id && method === 'GET') {
      const pi = this.pis.get(id);
      return pi ? ok(this.piJson(pi)) : missing('payment_intent', id);
    }
    if (resource === 'refunds' && method === 'POST' && !id) return this.createRefund(form);
    if (resource === 'refunds' && method === 'GET' && !id) return this.listRefunds(form);
    if (resource === 'refunds' && id && method === 'GET') {
      const r = this.refunds.get(id);
      return r ? ok(this.refundJson(r)) : missing('refund', id);
    }
    if (resource === 'balance_transactions' && method === 'GET' && !id) return this.listBalanceTransactions(form);
    return err(404, 'invalid_request_error', `Unrecognized request URL (${method}: ${path})`);
  }

  private settleBt(pi: Pi): void {
    this.balanceTransactions.push({ id: this.id('txn'), type: 'charge', source: { id: this.id('ch'), object: 'charge', payment_intent: pi.id }, amount: pi.amount, currency: pi.currency, created: this.now() });
  }

  private refundBt(r: Rf): void {
    this.balanceTransactions.push({ id: this.id('txn'), type: 'refund', source: { id: r.id, object: 'refund', payment_intent: r.payment_intent }, amount: -r.amount, currency: r.currency, created: this.now() });
  }

  /** Newest first, like Stripe; `created[gte]`/`created[lt]`, `limit` (1-100, default 10), `starting_after`. */
  private listBalanceTransactions(form: Form): Reply {
    const created = typeof form['created'] === 'object' && !Array.isArray(form['created']) ? form['created'] : {};
    const gte = s(created['gte']);
    const lt = s(created['lt']);
    const limit = s(form['limit']) === undefined ? 10 : Number(s(form['limit']));
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return err(400, 'invalid_request_error', 'Invalid limit', 'parameter_invalid_integer', 'limit');
    const matching = this.balanceTransactions.filter((b) => (gte === undefined || b.created >= BigInt(gte)) && (lt === undefined || b.created < BigInt(lt))).reverse();
    const after = s(form['starting_after']);
    let start = 0;
    if (after !== undefined) {
      const i = matching.findIndex((b) => b.id === after);
      if (i < 0) return missing('balance_transaction', after, 'starting_after');
      start = i + 1;
    }
    const page = matching.slice(start, start + limit);
    return ok({ object: 'list', has_more: start + limit < matching.length, data: page.map((b) => ({ id: b.id, object: 'balance_transaction', type: b.type, amount: b.amount, currency: b.currency, created: b.created, source: b.source })) });
  }

  /** Newest first (the map holds them in the order made, so ties come back last made first); `customer`, `limit` (1-100, default 10), `starting_after`. */
  private listPaymentIntents(form: Form): Reply {
    const limit = s(form['limit']) === undefined ? 10 : Number(s(form['limit']));
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return err(400, 'invalid_request_error', 'Invalid limit', 'parameter_invalid_integer', 'limit');
    const customer = s(form['customer']);
    const matching = [...this.pis.values()].filter((p) => customer === undefined || p.customer === customer).reverse();
    const after = s(form['starting_after']);
    let start = 0;
    if (after !== undefined) {
      const i = matching.findIndex((p) => p.id === after);
      if (i < 0) return missing('payment_intent', after, 'starting_after');
      start = i + 1;
    }
    return ok({ object: 'list', has_more: start + limit < matching.length, data: matching.slice(start, start + limit).map((p) => this.piJson(p)) });
  }

  private createCustomer(form: Form): Reply {
    const email = s(form['email']);
    if (!email) return err(400, 'invalid_request_error', 'Missing required param: email', 'parameter_missing', 'email');
    if (email.endsWith('@outage.example')) return err(503, 'api_error', 'Service unavailable');
    const c = { id: this.id('cus'), email, metadata: stringMap(form['metadata']) };
    this.customers.set(c.id, c);
    return ok({ id: c.id, object: 'customer', email: c.email, metadata: c.metadata, created: this.now() });
  }

  private createSetupIntent(form: Form): Reply {
    const customer = s(form['customer']);
    if (customer && !this.customers.has(customer)) return missing('customer', customer, 'customer');
    const id = this.id('seti');
    return ok({
      id,
      object: 'setup_intent',
      customer: customer ?? null,
      status: 'requires_payment_method',
      usage: s(form['usage']) ?? 'off_session',
      payment_method_types: Array.isArray(form['payment_method_types']) ? form['payment_method_types'] : ['card'],
      client_secret: `${id}_secret_${this.id('x')}`,
      metadata: stringMap(form['metadata']),
      created: this.now(),
    });
  }

  private createSubscription(form: Form): Reply {
    const customer = s(form['customer']);
    if (!customer) return err(400, 'invalid_request_error', 'Missing required param: customer', 'parameter_missing', 'customer');
    const c = this.customers.get(customer);
    if (!c) return missing('customer', customer, 'customer');
    const items = Array.isArray(form['items']) ? form['items'] : [];
    const first = items[0];
    const priceData = first && typeof first === 'object' && !Array.isArray(first) && typeof first['price_data'] === 'object' && !Array.isArray(first['price_data']) ? (first['price_data'] as Form) : undefined;
    const unitAmount = priceData ? s(priceData['unit_amount']) : undefined;
    const currency = priceData ? s(priceData['currency']) : undefined;
    const product = priceData ? s(priceData['product']) : undefined;
    if (!unitAmount || !/^\d+$/.test(unitAmount) || !currency || !product) return err(400, 'invalid_request_error', 'Invalid items[0][price_data]', 'parameter_invalid_empty', 'items[0][price_data]');
    if (c.email.endsWith('@declined.example')) return err(402, 'card_error', 'Your card was declined.', 'card_declined', undefined, 'generic_decline');
    const now = this.now();
    const cancelAt = s(form['cancel_at']);
    const sub: Sub = {
      id: this.id('sub'),
      customer,
      status: 'active',
      unit_amount: BigInt(unitAmount),
      currency,
      product,
      created: now,
      current_period_end: now + 30n * 86_400n,
      cancel_at: cancelAt && /^\d+$/.test(cancelAt) ? BigInt(cancelAt) : undefined,
      cancel_at_period_end: false,
      canceled_at: undefined,
      paused: false,
      metadata: stringMap(form['metadata']),
    };
    this.subs.set(sub.id, sub);
    return ok(this.subJson(sub));
  }

  /** Newest first, like Stripe; `customer`, `status` (`all` includes the cancelled ones), `limit` (1-100, default 10), `starting_after`. */
  private listSubscriptions(form: Form): Reply {
    const limit = s(form['limit']) === undefined ? 10 : Number(s(form['limit']));
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return err(400, 'invalid_request_error', 'Invalid limit', 'parameter_invalid_integer', 'limit');
    const customer = s(form['customer']);
    if (customer !== undefined && !this.customers.has(customer)) return missing('customer', customer, 'customer');
    const all = s(form['status']) === 'all';
    const matching = [...this.subs.values()].filter((x) => (customer === undefined || x.customer === customer) && (all || x.status !== 'canceled')).reverse();
    const after = s(form['starting_after']);
    let start = 0;
    if (after !== undefined) {
      const i = matching.findIndex((x) => x.id === after);
      if (i < 0) return missing('subscription', after, 'starting_after');
      start = i + 1;
    }
    return ok({ object: 'list', has_more: start + limit < matching.length, data: matching.slice(start, start + limit).map((x) => this.subJson(x)) });
  }

  private updateSubscription(sub: Sub, form: Form): Reply {
    if (sub.status === 'canceled') return err(400, 'invalid_request_error', 'A canceled subscription can only update its cancellation_details.', 'resource_missing');
    if ('pause_collection' in form) {
      const pc = form['pause_collection'];
      if (pc === '') sub.paused = false;
      else if (typeof pc === 'object' && !Array.isArray(pc) && s(pc['behavior'])) sub.paused = true;
      else return err(400, 'invalid_request_error', 'Invalid pause_collection', 'parameter_invalid_empty', 'pause_collection');
    }
    if ('cancel_at_period_end' in form) {
      const v = s(form['cancel_at_period_end']);
      sub.cancel_at_period_end = v === 'true';
      if (sub.cancel_at_period_end) sub.cancel_at = sub.current_period_end;
    }
    return ok(this.subJson(sub));
  }

  private cancelNow(sub: Sub): Reply {
    if (sub.status === 'canceled') return missing('subscription', sub.id);
    sub.status = 'canceled';
    sub.canceled_at = this.now();
    return ok(this.subJson(sub));
  }

  private createPaymentIntent(form: Form): Reply {
    const amount = s(form['amount']);
    const currency = s(form['currency']);
    const pm = s(form['payment_method']);
    if (!amount || !/^\d+$/.test(amount) || BigInt(amount) <= 0n) return err(400, 'invalid_request_error', 'Invalid positive integer', 'parameter_invalid_integer', 'amount');
    if (!currency) return err(400, 'invalid_request_error', 'Missing required param: currency', 'parameter_missing', 'currency');
    if (!pm) return err(400, 'invalid_request_error', 'Missing required param: payment_method', 'parameter_missing', 'payment_method');
    if (pm === 'pm_outage') return err(503, 'api_error', 'Service unavailable');
    if (pm === 'pm_card_declined') return err(402, 'card_error', 'Your card was declined.', 'card_declined', 'payment_method', 'generic_decline');
    const types = Array.isArray(form['payment_method_types']) ? form['payment_method_types'].map((t) => s(t) ?? '') : ['card'];
    let status: Pi['status'];
    if (pm.startsWith('pm_us_bank_')) {
      if (!types.includes('us_bank_account')) return err(400, 'invalid_request_error', 'The payment method type is not in payment_method_types', 'payment_method_type_mismatch', 'payment_method');
      status = 'processing';
    } else if (pm.startsWith('pm_card_')) {
      if (!types.includes('card')) return err(400, 'invalid_request_error', 'The payment method type is not in payment_method_types', 'payment_method_type_mismatch', 'payment_method');
      status = pm === 'pm_card_3ds' ? 'requires_action' : s(form['confirm']) === 'true' ? 'succeeded' : 'requires_action';
    } else return missing('payment_method', pm, 'payment_method');
    const id = this.id('pi');
    const pi: Pi = {
      id,
      amount: BigInt(amount),
      currency,
      customer: s(form['customer']),
      payment_method: pm,
      payment_method_types: types,
      status,
      metadata: stringMap(form['metadata']),
      client_secret: `${id}_secret_${this.id('x')}`,
      created: this.now(),
    };
    this.pis.set(id, pi);
    if (pi.status === 'succeeded') this.settleBt(pi);
    return ok(this.piJson(pi));
  }

  private createRefund(form: Form): Reply {
    const piId = s(form['payment_intent']);
    if (!piId) return err(400, 'invalid_request_error', 'Missing required param: payment_intent', 'parameter_missing', 'payment_intent');
    const pi = this.pis.get(piId);
    if (!pi) return missing('payment_intent', piId, 'payment_intent');
    if (pi.status !== 'succeeded') return err(400, 'invalid_request_error', 'This PaymentIntent could not be refunded because it has a status of ' + pi.status, 'payment_intent_unexpected_state', 'payment_intent');
    const amountStr = s(form['amount']);
    const amount = amountStr === undefined ? pi.amount : /^\d+$/.test(amountStr) ? BigInt(amountStr) : -1n;
    if (amount <= 0n) return err(400, 'invalid_request_error', 'Invalid positive integer', 'parameter_invalid_integer', 'amount');
    let taken = 0n;
    for (const r of this.refunds.values()) if (r.payment_intent === piId && r.status !== 'failed') taken += r.amount;
    if (amount > pi.amount - taken) return err(400, 'invalid_request_error', 'Refund amount (' + amount + ') is greater than unrefunded amount on charge (' + (pi.amount - taken) + ')', 'amount_too_large', 'amount');
    const refused = pi.payment_method === 'pm_card_norefund';
    const r: Rf = { id: this.id('re'), payment_intent: piId, amount, currency: pi.currency, status: refused ? 'failed' : pi.payment_method === 'pm_card_slowrefund' ? 'pending' : 'succeeded', ...(refused ? { failure_reason: 'expired_or_canceled_card' } : {}), metadata: stringMap(form['metadata']), created: this.now() };
    this.refunds.set(r.id, r);
    if (r.status === 'succeeded') this.refundBt(r);
    return ok(this.refundJson(r));
  }

  /** Newest first, like Stripe; `payment_intent`, `limit` (1-100, default 10), `starting_after`. */
  private listRefunds(form: Form): Reply {
    const limit = s(form['limit']) === undefined ? 10 : Number(s(form['limit']));
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return err(400, 'invalid_request_error', 'Invalid limit', 'parameter_invalid_integer', 'limit');
    const piId = s(form['payment_intent']);
    const matching = [...this.refunds.values()].filter((r) => piId === undefined || r.payment_intent === piId).reverse();
    const after = s(form['starting_after']);
    let start = 0;
    if (after !== undefined) {
      const i = matching.findIndex((r) => r.id === after);
      if (i < 0) return missing('refund', after, 'starting_after');
      start = i + 1;
    }
    return ok({ object: 'list', has_more: start + limit < matching.length, data: matching.slice(start, start + limit).map((r) => this.refundJson(r)) });
  }

  /** Control hook: finishes a pending refund. */
  settleRefund(refundId: string, outcome: 'succeeded' | 'failed' = 'succeeded'): void {
    const r = this.refunds.get(refundId);
    if (!r) throw new Error(`fake stripe: no refund ${refundId}`);
    if (outcome === 'succeeded' && r.status !== 'succeeded') this.refundBt(r);
    r.status = outcome;
    if (outcome === 'failed') r.failure_reason = 'expired_or_canceled_card';
  }

  // ---- serialisation ----

  private refundJson(r: Rf): Json {
    return { id: r.id, object: 'refund', payment_intent: r.payment_intent, amount: r.amount, currency: r.currency, status: r.status, failure_reason: r.failure_reason ?? null, metadata: r.metadata, created: r.created };
  }

  private subJson(sub: Sub): Json {
    return {
      id: sub.id,
      object: 'subscription',
      customer: sub.customer,
      status: sub.status,
      items: {
        object: 'list',
        data: [{ id: `si_${sub.id.slice(4)}`, object: 'subscription_item', price: { id: `price_${sub.id.slice(4)}`, object: 'price', currency: sub.currency, unit_amount: sub.unit_amount, product: sub.product, recurring: { interval: 'month', interval_count: 1 } }, current_period_end: sub.current_period_end }],
      },
      start_date: sub.created,
      created: sub.created,
      current_period_start: sub.created,
      current_period_end: sub.current_period_end,
      cancel_at: sub.cancel_at ?? null,
      cancel_at_period_end: sub.cancel_at_period_end,
      canceled_at: sub.canceled_at ?? null,
      pause_collection: sub.paused ? { behavior: 'void', resumes_at: null } : null,
      metadata: sub.metadata,
      livemode: false,
    };
  }

  private invoiceFor(sub: Sub, status: 'open' | 'paid', attempt: number): Json {
    return {
      id: this.id('in'),
      object: 'invoice',
      customer: sub.customer,
      subscription: sub.id,
      parent: { type: 'subscription_details', subscription_details: { subscription: sub.id } },
      status,
      currency: sub.currency,
      amount_due: sub.unit_amount,
      amount_paid: status === 'paid' ? sub.unit_amount : 0n,
      attempt_count: attempt,
      livemode: false,
    };
  }

  private piJson(pi: Pi): Json {
    return {
      id: pi.id,
      object: 'payment_intent',
      amount: pi.amount,
      currency: pi.currency,
      customer: pi.customer ?? null,
      payment_method: pi.payment_method,
      payment_method_types: pi.payment_method_types,
      status: pi.status,
      client_secret: pi.client_secret,
      created: pi.created,
      metadata: pi.metadata,
      last_payment_error: pi.last_error ?? null,
      livemode: false,
    };
  }

  private event(type: string, object: Json): { headers: Record<string, string>; rawBody: string } {
    const rawBody = JSON.stringify({ id: this.id('evt'), object: 'event', api_version: '2025-03-31.basil', type, created: this.now(), livemode: false, data: { object } }, (_k, v) => (typeof v === 'bigint' ? Number(v) : v));
    return { headers: this.sign(rawBody), rawBody };
  }

  private withSub(id: string, fn: (s: Sub) => Reply): Reply {
    const sub = this.subs.get(id);
    return sub ? fn(sub) : missing('subscription', id);
  }
  private mustSub(id: string): Sub {
    const sub = this.subs.get(id);
    if (!sub) throw new Error(`fake stripe: no subscription ${id}`);
    return sub;
  }
  private id(prefix: string): string {
    return `${prefix}_fake${String(++this.seq).padStart(6, '0')}`;
  }
  private now(): bigint {
    return BigInt(Math.floor(this.clock.now().getTime() / 1000));
  }
}

const IDEMPOTENCY_WINDOW_SECONDS = 86_400n;
const ok = (body: Json): Reply => ({ status: 200, body });
const err = (status: number, type: string, message: string, code?: string, param?: string, declineCode?: string): Reply => ({
  status,
  body: { error: { type, message, ...(code ? { code } : {}), ...(param ? { param } : {}), ...(declineCode ? { decline_code: declineCode } : {}) } },
});
const missing = (kind: string, id: string, param?: string): Reply => err(404, 'invalid_request_error', `No such ${kind}: '${id}'`, 'resource_missing', param ?? 'id');
const s = (v: string | Form | Form[] | undefined): string | undefined => (typeof v === 'string' ? v : undefined);
const stringMap = (v: string | Form | Form[] | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  if (v && typeof v === 'object' && !Array.isArray(v)) for (const [k, x] of Object.entries(v)) if (typeof x === 'string') out[k] = x;
  return out;
};

/** Decodes Stripe's bracket form encoding (`a[b][0][c]=1`) into nested objects and arrays. */
export function decodeForm(encoded: string): Form {
  const root: Form = {};
  for (const [key, value] of new URLSearchParams(encoded)) {
    const path = key.replace(/\]/g, '').split('[');
    let node: Form = root;
    for (let i = 0; i < path.length - 1; i++) {
      const seg = path[i]!;
      const existing = node[seg];
      if (typeof existing !== 'object') node[seg] = {};
      node = node[seg] as Form;
    }
    node[path[path.length - 1]!] = value;
  }
  return arrayify(root) as Form;
}

/** Objects whose keys are all consecutive integers become arrays (Stripe's `items[0]` style). */
function arrayify(v: string | Form | Form[]): string | Form | Form[] {
  if (typeof v !== 'object' || Array.isArray(v)) return v;
  const keys = Object.keys(v);
  const out: Form = {};
  for (const k of keys) out[k] = arrayify(v[k]!) as string | Form;
  if (keys.length > 0 && keys.every((k, i) => k === String(i))) return keys.map((k) => out[k]) as Form[];
  return out;
}
