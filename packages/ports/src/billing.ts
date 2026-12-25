// BillingPort (E03): memberships billed by Stripe Billing. Plans and entitlements are ours; the
// vendor holds customers, payment methods and subscriptions. Money is Money (bigint minor units).
import type { Money } from '@zuz/domain';

export type SubscriptionStatus = 'incomplete' | 'active' | 'past_due' | 'paused' | 'cancelled';

export interface BillingCustomer {
  customerId: string;
  email: string;
}

export interface Subscription {
  subscriptionId: string;
  customerId: string;
  planCode: string;
  status: SubscriptionStatus;
  /** Monthly price actually charged (plan price at creation, locked for the term). */
  price: Money;
  /** Term length in months (10 for the academic year). */
  termMonths: number;
  currentPeriodEnd: string;
  cancelAt?: string;
}

export type WalletButtons = { applePay: boolean; googlePay: boolean };

export interface PaymentSheet {
  /** Client secret for the Payment Element / SetupIntent. Never logged. */
  clientSecret: string;
  wallets: WalletButtons;
}

export interface BillingPort {
  createCustomer(input: { partyId: string; email: string }, idempotencyKey: string): Promise<BillingCustomer>;
  /** Prepares the Payment Element for saving a card; wallet buttons follow billing.applePay / googlePay. */
  createSetupSheet(customerId: string, wallets: WalletButtons): Promise<PaymentSheet>;
  /**
   * `startedAt` (ISO 8601) is when the request was recorded; the term ends `termMonths` after it. Every call under one key MUST send
   * the vendor the same parameters, whenever and from whichever process it is made. CARD_DECLINED, UNKNOWN_CUSTOMER, UNKNOWN_PLAN
   * and INVALID_REQUEST say that this call made nothing; any other failure does not say. UNKNOWN_PLAN may be answered without
   * asking the vendor, so it says nothing about an earlier call under the key.
   */
  createSubscription(input: { customerId: string; planCode: string; price: Money; termMonths: number; startedAt: string }, idempotencyKey: string): Promise<Subscription>;
  pause(subscriptionId: string, idempotencyKey: string): Promise<Subscription>;
  resume(subscriptionId: string, idempotencyKey: string): Promise<Subscription>;
  cancel(subscriptionId: string, at: 'now' | 'period_end', idempotencyKey: string): Promise<Subscription>;
  get(subscriptionId: string): Promise<Subscription>;
  /** Verifies the vendor signature and maps the event. Duplicate event ids return the same event. */
  parseWebhook(headers: Record<string, string>, rawBody: string): Promise<BillingEvent>;
}

/** `occurredAt` (ISO 8601) is when the provider made the event, `invoiceId` the invoice it is about; each is absent where the vendor does not say. */
export type BillingEvent =
  | { eventId: string; type: 'invoice.paid'; subscriptionId: string; amount: Money; invoiceId?: string; occurredAt?: string }
  | { eventId: string; type: 'invoice.payment_failed'; subscriptionId: string; attempt: number; invoiceId?: string; occurredAt?: string }
  | { eventId: string; type: 'subscription.updated'; subscription: Subscription; occurredAt?: string };

export type BillingErrorCode = 'UNKNOWN_CUSTOMER' | 'UNKNOWN_SUBSCRIPTION' | 'UNKNOWN_PLAN' | 'CARD_DECLINED' | 'INVALID_REQUEST' | 'BAD_SIGNATURE' | 'INVALID_STATE' | 'PROVIDER_UNAVAILABLE';

export class BillingError extends Error {
  readonly code: BillingErrorCode;
  constructor(
    code: BillingErrorCode,
    message: string,
  ) {
    super(message);
    this.code = code;
    this.name = 'BillingError';
  }
}
