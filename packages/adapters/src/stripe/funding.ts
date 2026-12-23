// StripeFundingAdapter: FundingPort on Stripe PaymentIntents (T-0301, REQ-WAL-002/003). Card,
// Apple Pay and Google Pay are `card` payment methods (the wallet shows up as card.wallet.type);
// ACH is `us_bank_account` and lands `on_hold` for 3 business days; RTP is not offered by Stripe
// and is refused with UNSUPPORTED_METHOD. Idempotency: Stripe's Idempotency-Key plus a local
// IdempotencyStore. Webhooks: Stripe-Signature verified, deduped by event id, amount cross-checked
// against the load this adapter created when it knows it. Refunds (REQ-WAL-005) are Stripe Refunds
// against the PaymentIntent; a refund Stripe refuses comes back `failed` with its failure_reason.
// `refund` reads the PaymentIntent, then on every call lists its refunds and returns the one whose metadata.refundKey is the
// key (a refund made whose answer was lost), with no POST (T-1411, T-1416). That lookup, not Stripe's 24-hour Idempotency-Key
// replay, is what makes a same-key retry safe at any age. Not found on a load that reads `failed` (cancelled, or an ACH debit
// returned) is VALIDATION_FAILED with no POST; otherwise the POST. Stripe has no filter on metadata, so ours.
// A caller that is refused ends the refund for good, so `refund` refuses only on a definite answer (T-2011): the load read says Stripe has no such
// PaymentIntent or a failed one, or the POST itself is refused by an `invalid_request_error` or a `card_error`. Everything else, on any of the three
// requests, is PROVIDER_UNAVAILABLE: a key in use or used with other parameters (a refund may exist under it), a 404 that names no missing object,
// a listing that did not answer, an error with no error of Stripe in it. The same key is asked again and finds what was made.
// `createLoad` does the same before its POST (T-1417): it lists the customer's PaymentIntents and returns the first made whose
// metadata.loadKey is the key, so a retry after Stripe's 24-hour window does not charge the payer twice.
//   - A found PaymentIntent is mapped as getLoad maps it, with no decline exception: a card one back in requires_payment_method
//     with a last_payment_error is requires_action, as a 3DS load whose authentication failed was first answered; DECLINED there
//     would fail a transfer the payment sheet can still pay. A lost 402 decline is answered requires_action after the window: accepted.
//   - A different customer, amount, currency or metadata.method (compared exactly) is VALIDATION_FAILED (Stripe's own replay says idempotency_error).
//     paymentMethodId is deliberately not compared: a card PaymentIntent's payment_method changes when the member confirms it with
//     another card, and refusing a genuine retry would leave the transfer submitted for good. The booked amount is compared.
//   - A list by customer, not /v1/payment_intents/search: search is eventually consistent with a lower rate limit; a list is strongly
//     consistent. The cost is one more read per load, plus one page per 100 earlier PaymentIntents of that customer.
// `findLoad` (T-2024) is that same lookup on its own, with no POST after it: undefined only when every page was read and none carries the key.
import { money, type Currency, type Money } from '@zuz/domain';
import { addBusinessDays, type Clock, FundingError, type FundingMethod, type FundingPort, type FundingStatementPort, IdempotencyStore, type Load, type LoadStatus, type Refund, type RefundStatus, type SettledEntry, type SettledPage } from '@zuz/ports';
import { isRecord, str } from '../json.ts';
import { int, isoToUnix, StripeApiError, StripeClient, StripeTransportError, unixToIso } from './client.ts';
import { DEFAULT_TOLERANCE_SECONDS, headerValue, STRIPE_SIGNATURE_HEADER, verifyStripeSignature } from './signature.ts';

export interface StripeFundingOptions {
  /** Restricted or secret API key. Never logged. */
  secretKey: string;
  /** Signing secret of the funding webhook endpoint. Never logged. */
  webhookSecret: string;
  baseUrl?: string;
  apiVersion?: string;
  fetch?: typeof fetch;
  clock?: Clock;
  achHoldBusinessDays?: number;
  webhookToleranceSeconds?: number;
}

const ACH_HOLD_BUSINESS_DAYS = 3;
const SUPPORTED_CURRENCIES: ReadonlySet<string> = new Set(['usd', 'ils']);
/**
 * Statuses that say nothing of the object or the request, for any method (T-2011): 401 and 403 are about our key, and 409 is a request with the same
 * Idempotency-Key that is still being answered. None says whether what was asked was made, so none is a refusal.
 */
const NO_ANSWER: ReadonlySet<number> = new Set([401, 403, 409]);
/** Stripe says it has no such object. A 404 without this code is about the address, not the object. */
const noSuchObject = (e: StripeApiError): boolean => e.code === 'resource_missing';
/** Stripe read the refund request and will not make the refund. */
const refusesRefund = (e: StripeApiError): boolean => (e.type === 'invalid_request_error' || e.type === 'card_error') && (e.status !== 404 || noSuchObject(e));
const METHODS: ReadonlySet<string> = new Set(['card', 'apple_pay', 'google_pay', 'ach', 'rtp']);

export class StripeFundingAdapter implements FundingPort, FundingStatementPort {
  private readonly client: StripeClient;
  private readonly clock: Clock;
  private readonly idem = new IdempotencyStore<Load>();
  private readonly refundIdem = new IdempotencyStore<Refund>();
  private readonly events = new Map<string, { eventId: string; load: Load }>();
  /** Loads created by this instance, for the webhook amount cross-check. Holds no PII. */
  private readonly known = new Map<string, { amount: Money; method: FundingMethod; holdUntil?: string }>();
  private readonly webhookSecret: string;
  private readonly tolerance: number;
  private readonly achHoldDays: number;

  constructor(opts: StripeFundingOptions) {
    if (!opts.secretKey || !opts.webhookSecret) throw new Error('StripeFundingAdapter: secretKey and webhookSecret are required');
    this.client = new StripeClient({ secretKey: opts.secretKey, ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}), ...(opts.apiVersion ? { apiVersion: opts.apiVersion } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}) });
    this.webhookSecret = opts.webhookSecret;
    this.clock = opts.clock ?? { now: () => new Date() };
    this.tolerance = opts.webhookToleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
    this.achHoldDays = opts.achHoldBusinessDays ?? ACH_HOLD_BUSINESS_DAYS;
  }

  async createLoad(input: { customerId: string; method: FundingMethod; amount: Money; paymentMethodId?: string }, idempotencyKey: string): Promise<Load> {
    if (input.amount.minor <= 0n) throw new FundingError('VALIDATION_FAILED', 'Amount must be positive');
    if (input.method === 'rtp') throw new FundingError('UNSUPPORTED_METHOD', 'RTP is not available through Stripe');
    if (!METHODS.has(input.method)) throw new FundingError('UNSUPPORTED_METHOD', String(input.method));
    if (!input.paymentMethodId) throw new FundingError('VALIDATION_FAILED', 'paymentMethodId is required');
    return this.idem.run(idempotencyKey, async () => {
      const made = await this.loadMadeUnder(input, idempotencyKey);
      if (made) return made;
      const holdUntil = input.method === 'ach' ? addBusinessDays(this.clock.now(), this.achHoldDays).toISOString() : undefined;
      const pi = await this.call(() =>
        this.client.post(
          '/v1/payment_intents',
          {
            amount: input.amount.minor,
            currency: input.amount.currency.toLowerCase(),
            customer: input.customerId,
            payment_method: input.paymentMethodId,
            payment_method_types: [input.method === 'ach' ? 'us_bank_account' : 'card'],
            confirm: true,
            off_session: true,
            metadata: { method: input.method, loadKey: idempotencyKey, ...(holdUntil ? { holdUntil } : {}) },
          },
          idempotencyKey,
        ),
      );
      const load = mapPaymentIntent(pi, { method: input.method, ...(holdUntil ? { holdUntil } : {}) });
      this.known.set(load.loadId, { amount: load.amount, method: load.method, ...(holdUntil ? { holdUntil } : {}) });
      return load;
    });
  }

  /** The load already made under the key, for `createLoad`; refused when it is another load. */
  private async loadMadeUnder(input: { customerId: string; method: FundingMethod; amount: Money }, key: string): Promise<Load | undefined> {
    const pi = await this.intentMadeUnder(input.customerId, key);
    if (!pi) return undefined;
    const metadata = isRecord(pi['metadata']) ? pi['metadata'] : {};
    const holdUntil = str(metadata['holdUntil']);
    const load = mapPaymentIntent(pi, { method: input.method, ...(holdUntil ? { holdUntil } : {}) });
    if (str(pi['customer']) !== input.customerId || load.amount.minor !== input.amount.minor || load.amount.currency !== input.amount.currency || str(metadata['method']) !== input.method) {
      throw new FundingError('VALIDATION_FAILED', 'The key was used for another load');
    }
    this.known.set(load.loadId, { amount: load.amount, method: load.method, ...(holdUntil ? { holdUntil } : {}) });
    return load;
  }

  async findLoad(customerId: string, idempotencyKey: string): Promise<Load | undefined> {
    const pi = await this.intentMadeUnder(customerId, idempotencyKey);
    if (!pi) return undefined;
    if (str(pi['customer']) !== customerId) throw unexpected('a listed payment intent of another customer');
    return mapPaymentIntent(pi);
  }

  /** The first PaymentIntent (lowest `created`, then id) of the customer whose metadata.loadKey is `key`, over every page of the listing. */
  private async intentMadeUnder(customerId: string, key: string): Promise<Record<string, unknown> | undefined> {
    const found: Record<string, unknown>[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await this.call(() => this.client.get('/v1/payment_intents', { customer: customerId, limit: 100n, ...(after ? { starting_after: after } : {}) }));
      if (!Array.isArray(page['data']) || typeof page['has_more'] !== 'boolean') throw unexpected('payment intent list shape');
      let last: string | undefined;
      for (const row of page['data'] as unknown[]) {
        if (!isRecord(row)) throw unexpected('payment intent row');
        last = str(row['id']);
        if (isRecord(row['metadata']) && row['metadata']['loadKey'] === key) found.push(row);
      }
      if (!page['has_more']) break;
      if (!last) throw unexpected('has_more without rows');
      after = last;
    }
    const created = (r: Record<string, unknown>): bigint => int(r['created']) ?? 0n;
    found.sort((a, b) => (created(a) < created(b) ? -1 : created(a) > created(b) ? 1 : (str(a['id']) ?? '') < (str(b['id']) ?? '') ? -1 : 1));
    return found[0];
  }

  getLoad(loadId: string): Promise<Load> {
    return this.readLoad(loadId);
  }

  private async readLoad(loadId: string, definite?: (e: StripeApiError) => boolean): Promise<Load> {
    const pi = await this.call(() => this.client.get(`/v1/payment_intents/${encodeURIComponent(loadId)}`), { missing: () => new FundingError('UNKNOWN_LOAD', loadId), ...(definite ? { definite } : {}) });
    return mapPaymentIntent(pi, this.known.get(loadId));
  }

  async refund(input: { loadId: string; amount: Money }, idempotencyKey: string): Promise<Refund> {
    if (input.amount.minor <= 0n) throw new FundingError('VALIDATION_FAILED', 'Refund amount must be positive');
    return this.refundIdem.run(idempotencyKey, async () => {
      const load = await this.readLoad(input.loadId, noSuchObject);
      const made = await this.refundMadeUnder(input.loadId, idempotencyKey);
      if (made) return made;
      if (load.status === 'failed') throw new FundingError('VALIDATION_FAILED', 'A failed or returned load is never refunded');
      const r = await this.call(() => this.client.post('/v1/refunds', { payment_intent: input.loadId, amount: input.amount.minor, metadata: { refundKey: idempotencyKey } }, idempotencyKey), {
        missing: () => new FundingError('UNKNOWN_LOAD', input.loadId),
        definite: refusesRefund,
      });
      return mapRefund(r, input.loadId);
    });
  }

  /** The first refund (lowest `created`, then id) of the PaymentIntent whose metadata.refundKey is `key`, over every page of the listing. */
  private async refundMadeUnder(loadId: string, key: string): Promise<Refund | undefined> {
    const found: Record<string, unknown>[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await this.call(() => this.client.get('/v1/refunds', { payment_intent: loadId, limit: 100n, ...(after ? { starting_after: after } : {}) }), { definite: () => false });
      if (!Array.isArray(page['data']) || typeof page['has_more'] !== 'boolean') throw unexpected('refund list shape');
      let last: string | undefined;
      for (const row of page['data'] as unknown[]) {
        if (!isRecord(row)) throw unexpected('refund row');
        last = str(row['id']);
        if (isRecord(row['metadata']) && row['metadata']['refundKey'] === key) found.push(row);
      }
      if (!page['has_more']) break;
      if (!last) throw unexpected('has_more without rows');
      after = last;
    }
    const created = (r: Record<string, unknown>): bigint => int(r['created']) ?? 0n;
    found.sort((a, b) => (created(a) < created(b) ? -1 : created(a) > created(b) ? 1 : (str(a['id']) ?? '') < (str(b['id']) ?? '') ? -1 : 1));
    return found[0] ? mapRefund(found[0], loadId) : undefined;
  }

  async getRefund(refundId: string): Promise<Refund> {
    const r = await this.call(() => this.client.get(`/v1/refunds/${encodeURIComponent(refundId)}`), { missing: () => new FundingError('UNKNOWN_REFUND', refundId) });
    return mapRefund(r);
  }

  async parseWebhook(headers: Record<string, string>, rawBody: string): Promise<{ eventId: string; load: Load }> {
    const failure = verifyStripeSignature({
      header: headerValue(headers, STRIPE_SIGNATURE_HEADER),
      rawBody,
      secret: this.webhookSecret,
      nowSeconds: Math.floor(this.clock.now().getTime() / 1000),
      toleranceSeconds: this.tolerance,
    });
    if (failure) throw new FundingError('BAD_SIGNATURE', `Webhook signature invalid (${failure})`);
    let event: unknown;
    try {
      event = JSON.parse(rawBody);
    } catch {
      throw new FundingError('BAD_SIGNATURE', 'Webhook body is not JSON');
    }
    if (!isRecord(event) || !isRecord(event['data']) || !isRecord(event['data']['object'])) throw unexpected('webhook event shape');
    const eventId = str(event['id']);
    const type = str(event['type']);
    if (!eventId || !type) throw unexpected('webhook event without id/type');
    const prior = this.events.get(eventId);
    if (prior) return prior;
    if (!type.startsWith('payment_intent.')) throw new FundingError('VALIDATION_FAILED', `Unhandled Stripe event type ${type}`);
    const object = event['data']['object'];
    const knownId = str(object['id']);
    const known = knownId ? this.known.get(knownId) : undefined;
    const load = mapPaymentIntent(object, known);
    if (known && (known.amount.minor !== load.amount.minor || known.amount.currency !== load.amount.currency)) throw new FundingError('VALIDATION_FAILED', 'Webhook amount differs from the load');
    const out = { eventId, load };
    this.events.set(eventId, out);
    return out;
  }

  /**
   * Settled charges and refunds from Stripe's balance transactions (the settlement record, so an ACH debit lands on the
   * day it cleared, not the day it was created). Each row is a charge or a refund whose source carries our PaymentIntent
   * id; any other balance transaction type (fees, payouts, adjustments) is not ours and is skipped. A row that is a charge
   * or refund without a PaymentIntent, or in an unsupported currency, fails secure: PROVIDER_UNAVAILABLE.
   */
  async listSettled(input: { from: string; to: string; cursor?: string; limit?: number }): Promise<SettledPage> {
    const from = new Date(input.from);
    const to = new Date(input.to);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) throw new FundingError('VALIDATION_FAILED', 'from and to must be ISO instants with from before to');
    const limit = input.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new FundingError('VALIDATION_FAILED', 'limit must be 1 to 100');
    const page = await this.call(() =>
      this.client.get('/v1/balance_transactions', {
        created: { gte: isoToUnix(from), lt: isoToUnix(to) },
        limit: BigInt(limit),
        expand: ['data.source'],
        ...(input.cursor ? { starting_after: input.cursor } : {}),
      }),
    );
    if (!Array.isArray(page['data']) || typeof page['has_more'] !== 'boolean') throw unexpected('balance transaction list shape');
    const entries: SettledEntry[] = [];
    let last: string | undefined;
    for (const row of page['data'] as unknown[]) {
      if (!isRecord(row)) throw unexpected('balance transaction row');
      last = str(row['id']);
      const type = str(row['type']);
      const kind = type === 'charge' || type === 'payment' ? 'charge' : type === 'refund' || type === 'payment_refund' ? 'refund' : undefined;
      if (!kind) continue;
      const source = isRecord(row['source']) ? row['source'] : undefined;
      const loadId = source ? str(source['payment_intent']) : undefined;
      const gross = int(row['amount']);
      const currency = toCurrency(row['currency']);
      const created = int(row['created']);
      const sourceId = source ? str(source['id']) : undefined;
      if (!last || !sourceId || !loadId || gross === undefined || !currency || created === undefined) throw unexpected('settled row without source/payment_intent/amount/currency/created');
      entries.push({ kind, id: kind === 'charge' ? loadId : sourceId, loadId, amount: money(gross < 0n ? -gross : gross, currency), settledAt: unixToIso(created) });
    }
    if (page['has_more'] === true && !last) throw unexpected('has_more without rows');
    return { entries, ...(page['has_more'] === true && last ? { nextCursor: last } : {}) };
  }

  /** Runs one vendor call and maps vendor failures to FundingError. Never retries. With `definite`, an error it does not hold for is PROVIDER_UNAVAILABLE. */
  private async call(fn: () => Promise<Record<string, unknown>>, map: { missing?: () => FundingError; definite?: (e: StripeApiError) => boolean } = {}): Promise<Record<string, unknown>> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof FundingError) throw e;
      if (e instanceof StripeTransportError) throw new FundingError('PROVIDER_UNAVAILABLE', e.message);
      if (e instanceof StripeApiError) {
        if (e.isOutage || NO_ANSWER.has(e.status) || (map.definite && !map.definite(e))) throw new FundingError('PROVIDER_UNAVAILABLE', `Stripe ${e.status} ${e.type}`);
        if (e.isMissing && map.missing) throw map.missing();
        if (e.type === 'card_error') throw new FundingError('DECLINED', e.declineCode ?? e.code ?? 'declined');
        throw new FundingError('VALIDATION_FAILED', `Stripe refused the request (${e.code ?? e.type})`);
      }
      throw new FundingError('PROVIDER_UNAVAILABLE', 'Unexpected failure talking to Stripe');
    }
  }
}

const unexpected = (what: string): FundingError => new FundingError('PROVIDER_UNAVAILABLE', `Unexpected Stripe response: ${what}`);

function toCurrency(v: unknown): Currency | undefined {
  const c = str(v)?.toLowerCase();
  return c && SUPPORTED_CURRENCIES.has(c) ? (c.toUpperCase() as Currency) : undefined;
}

function methodOf(pi: Record<string, unknown>, hint: FundingMethod | undefined): FundingMethod {
  const metadata = isRecord(pi['metadata']) ? pi['metadata'] : {};
  const m = str(metadata['method']) ?? hint;
  if (m && METHODS.has(m)) return m as FundingMethod;
  // No metadata (a PaymentIntent not created by us): infer from payment_method_types.
  const types = Array.isArray(pi['payment_method_types']) ? (pi['payment_method_types'] as unknown[]) : [];
  if (types.includes('us_bank_account')) return 'ach';
  if (types.includes('card')) return 'card';
  throw unexpected('payment intent without a recognisable method');
}

/** Maps a Stripe Refund to the port's Refund. Unknown statuses fail secure. */
export function mapRefund(r: Record<string, unknown>, loadHint?: string): Refund {
  const refundId = str(r['id']);
  const amount = int(r['amount']);
  const currency = toCurrency(r['currency']);
  const loadId = str(r['payment_intent']) ?? loadHint;
  if (!refundId || amount === undefined || !currency || !loadId) throw unexpected('refund without id/amount/currency/payment_intent');
  const vendorStatus = str(r['status']);
  let status: RefundStatus;
  switch (vendorStatus) {
    case 'succeeded':
      status = 'succeeded';
      break;
    case 'pending':
    case 'requires_action':
      status = 'pending';
      break;
    case 'failed':
    case 'canceled':
      status = 'failed';
      break;
    default:
      throw unexpected(`refund status ${String(vendorStatus)}`);
  }
  const failureCode = status === 'failed' ? (str(r['failure_reason']) ?? 'refund_failed') : undefined;
  return { refundId, loadId, amount: money(amount, currency), status, ...(failureCode ? { failureCode } : {}) };
}

/** Maps a Stripe PaymentIntent to the port's Load. Unknown statuses fail secure. */
export function mapPaymentIntent(pi: Record<string, unknown>, known?: { method: FundingMethod; holdUntil?: string }): Load {
  const loadId = str(pi['id']);
  const amount = int(pi['amount']);
  const currency = toCurrency(pi['currency']);
  if (!loadId || amount === undefined || !currency) throw unexpected('payment intent without id/amount/currency');
  const method = methodOf(pi, known?.method);
  const metadata = isRecord(pi['metadata']) ? pi['metadata'] : {};
  const holdUntil = method === 'ach' ? (str(metadata['holdUntil']) ?? known?.holdUntil) : undefined;
  const vendorStatus = str(pi['status']);
  const lastError = isRecord(pi['last_payment_error']) ? pi['last_payment_error'] : undefined;
  let status: LoadStatus;
  switch (vendorStatus) {
    case 'succeeded':
      status = 'succeeded';
      break;
    case 'processing':
      status = method === 'ach' ? 'on_hold' : 'processing';
      break;
    case 'requires_payment_method':
      // Stripe returns a debit the bank sent back (an ACH return) to requires_payment_method and records why in
      // last_payment_error; that is a failed load, not one waiting for the member. A card intent is back here after
      // a declined attempt too, but the client may confirm the same intent again, so it stays requires_action.
      status = lastError && method === 'ach' ? 'failed' : 'requires_action';
      break;
    case 'requires_action':
    case 'requires_confirmation':
    case 'requires_capture':
      status = 'requires_action';
      break;
    case 'canceled':
      status = 'failed';
      break;
    default:
      throw unexpected(`payment intent status ${String(vendorStatus)}`);
  }
  const failureCode = lastError ? (str(lastError['decline_code']) ?? str(lastError['code'])) : undefined;
  const clientSecret = status === 'requires_action' ? str(pi['client_secret']) : undefined;
  return {
    loadId,
    method,
    amount: money(amount, currency),
    status,
    ...(holdUntil && status !== 'failed' ? { holdUntil } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    ...(failureCode ? { failureCode } : {}),
  };
}
