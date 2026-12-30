// InstitutionBankingPort (T-0647, REQ-INS-022..026): an institution's own US nonprofit account ("American Friends
// of …") held at a provider, behind `institutions.usBanking`. The provider holds the institution's money, never a
// member's balance. The port links the entity through the provider's hosted application, bills US funders on the
// provider's payment page, sends an ACH credit to Zuz's US collection account, reads the account's transactions,
// and verifies the provider's webhooks. Which provider sits behind it is Crowded first (docs/vendors/crowded);
// until its adapter exists the simulator stands in (ports before vendors).
//
// Everything is USD in bigint minor units. A provider's own ids come back as `*Ref` strings for ops.external_ref,
// never a column of their own. The account number is never returned: only its last four digits. Names, emails,
// mobiles, descriptions and event bodies are untrusted text, shown as text and never interpreted.
import type { Money } from '@zuz/domain';

/** Who holds the account: the institution's own US entity, or the platform's company with the institution under it. */
export type Holder = 'platform' | 'institution';
export type ApplicationStatus = 'pending' | 'approved' | 'rejected' | 'needs_info';
export type CollectedPaymentStatus = 'paid' | 'declined' | 'refunded';
export type AchStatus = 'pending' | 'sent' | 'settled' | 'returned' | 'rejected' | 'cancelled';

export interface Funder {
  name: string;
  email: string;
  mobile: string;
}

/** What a provider holds for one funder of a collection (`findPaymentPage`). */
export interface FoundPaymentPage {
  /** This funder's page. */
  page?: { intentRef: string; paymentUrl: string };
  /** Without a page: the collection's pages that are neither `taken` nor this funder's. */
  strays: string[];
  /** The provider's list could not be read as a whole: what is not in `strays` may still exist. Without it and without strays, the provider holds none. */
  incomplete?: true;
}

export interface CollectedPayment {
  paymentRef: string;
  intentRef: string;
  collectionRef: string;
  amount: Money;
  status: CollectedPaymentStatus;
  paidAt: Date;
}

export interface BankTransaction {
  transactionRef: string;
  kind: 'credit' | 'debit';
  /** Always positive; `kind` carries the direction. */
  amount: Money;
  postedAt: Date;
  /** The provider's free text. Untrusted. */
  description: string;
  /**
   * The account the row belongs to, as the provider's row names it, never worked out from its text, type or amount (T-2320): the ref in the form a per-diem
   * account's ref is stored in, and whether it is the entity's home account. Left out when the row names none.
   */
  account?: { ref: string; home: boolean };
}

/** One webhook event. Hints only: the caller re-reads the object through the port and acts on its current state. */
export interface InboundEvent {
  eventId: string;
  type: string;
  /** The provider's id of the object the event is about, where it names one. */
  objectRef?: string;
  occurredAt: string;
}

export type WebhookResult = { events: InboundEvent[] } | { rejected: 'BAD_SIGNATURE' | 'MALFORMED' };

export interface InstitutionBankingPort {
  /**
   * Creates the provider entity, once per key: the institution's own (`holder: 'institution'`) or the platform's
   * company (`holder: 'platform'`, for which `institutionId` names the first institution it is made for). A reused
   * key with another body is IDEMPOTENCY_CONFLICT.
   */
  createEntity(input: { holder: Holder; institutionId: string; legalName: string; ein: string; idempotencyKey: string }): Promise<{ entityRef: string }>;
  /**
   * The platform entity's unit for one institution, once per key. `hasOwnAccountNumber` is false when the provider
   * keeps one pooled account: then the institution's share is tracked in our ledger and the unit has no account of
   * its own to read, send from or reconcile. Only a platform entity that is approved can have units.
   */
  createSubAccount(input: { entityRef: string; institutionId: string; idempotencyKey: string }): Promise<{ subAccountRef: string; hasOwnAccountNumber: boolean }>;
  /** Opens the provider's hosted application (the bank's own KYB of the US entity) for the applicant at this IP. */
  startApplication(input: { entityRef: string; applicantIp: string }): Promise<{ formUrl: string }>;
  applicationStatus(entityRef: string): Promise<ApplicationStatus>;
  /** The account of an approved entity or of a sub-account with its own number. Last four digits only. */
  account(entityRef: string): Promise<{ accountRef: string; balance: Money; last4: string }>;
  /** A fee billed to funders. Needs an approved entity. */
  createCollection(input: { entityRef: string; title: string; amount: Money; idempotencyKey: string }): Promise<{ collectionRef: string }>;
  /** A payment page for one funder of a collection, once per key. */
  createPaymentPage(input: { collectionRef: string; funder: Funder; idempotencyKey: string }): Promise<{ intentRef: string; paymentUrl: string }>;
  /**
   * Reads, never makes and never binds (T-2002): the page a `createPaymentPage` with this key made, also when its answer was lost. A remembered key answers
   * its page (another body is IDEMPOTENCY_CONFLICT); else the collection's pages are listed, and one outside `taken` with this funder's name and email is
   * the answer. With `own`, the page already linked to what the key stands for, only that page is. A malformed or short list is `incomplete`.
   */
  findPaymentPage(input: { collectionRef: string; funder: Funder; idempotencyKey: string; taken: readonly string[]; own?: string }): Promise<FoundPaymentPage>;
  /** Payments collected since a time, across pages, each exactly once. */
  collectPayments(input: { entityRef: string; since: Date }): AsyncIterable<CollectedPayment>;
  /** What an ACH credit of this amount would cost and, where the provider says, when it would arrive (YYYY-MM-DD). */
  quoteAch(input: { entityRef: string; amount: Money }): Promise<{ fee: Money; arrivesOn?: string }>;
  /** Sends an ACH credit to a counterparty. `addenda` is at most 80 printable ASCII characters and carries our ZUZ- reference. */
  sendAch(input: { entityRef: string; counterpartyRef: string; amount: Money; addenda: string; idempotencyKey: string }): Promise<{ paymentRef: string; status: AchStatus }>;
  achStatus(paymentRef: string): Promise<AchStatus>;
  /** Cancels a payment that has not been sent. NOT_CANCELLABLE once it has. */
  cancelAch(paymentRef: string): Promise<AchStatus>;
  /** Moves money between two of the platform's own accounts (the entity and its sub-accounts), once per key. `memo` is as `addenda`. */
  bookTransfer(input: { fromRef: string; toRef: string; amount: Money; memo: string; idempotencyKey: string }): Promise<{ transferRef: string }>;
  /** The account's transactions between two times, across pages, each exactly once. */
  transactions(input: { entityRef: string; from: Date; to: Date }): AsyncIterable<BankTransaction>;
  /**
   * Verifies the signature over the raw body and splits the batch. A bad signature or body is a rejection, not an
   * exception. A duplicate event id inside a batch is passed through: ops.inbound_event dedupes by (provider, eventId).
   */
  parseWebhook(headers: Record<string, string>, rawBody: string): Promise<WebhookResult>;
}

export type InstitutionBankingErrorCode =
  | 'VALIDATION_FAILED'
  | 'PROVIDER_UNAVAILABLE'
  | 'NOT_FOUND'
  | 'NOT_APPROVED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'NOT_CANCELLABLE'
  | 'REJECTED'
  /** A call that moves money got an answer we cannot read, or one that says the provider may already hold it: do not resend blindly; read the payment back. */
  | 'OUTCOME_UNKNOWN';

export class InstitutionBankingError extends Error {
  readonly code: InstitutionBankingErrorCode;
  constructor(
    code: InstitutionBankingErrorCode,
    message: string,
  ) {
    super(message);
    this.code = code;
    this.name = 'InstitutionBankingError';
  }
}

/** The longest ACH addenda: 80 printable ASCII characters. */
export const ADDENDA_MAX = 80;
export const isAddenda = (s: string): boolean => s.length <= ADDENDA_MAX && /^[\x20-\x7E]*$/.test(s);

/** The port speaks USD only; anything else is refused before the provider is called. */
export function requireUsd(amount: Money, what = 'amount'): void {
  if (amount.currency !== 'USD') throw new InstitutionBankingError('VALIDATION_FAILED', `${what} must be USD`);
  if (amount.minor <= 0n) throw new InstitutionBankingError('VALIDATION_FAILED', `${what} must be positive`);
}
