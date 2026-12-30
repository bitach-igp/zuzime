// FakeCrowded (T-0648): an in-memory Crowded REST API for the adapter's contract suite and tests. Its `fetch` runs the
// client in-process: bearer auth, the `data` envelope, `pagination[limit|offset]` with `meta.pagination.total`, the
// documented status vocabularies and errors, and the quirks the adapter must survive: an unmasked `accountNumber`,
// creates with no idempotency key, a 201 whose status is Rejected, a payment intent that is an upsert. Control methods
// stand in for what happens outside the API (the bank decides, a funder pays, a transfer moves on).
// Fixtures: an organization named `OUTAGE…` answers 503; a counterpartyId starting `ach_rejected_201` answers 201 Rejected;
// `inFlightAchCalls = n` makes the next n ACH creates answer 409 DUPLICATE_REQUEST (in flight).
// Sub-accounts answer the live sandbox's shape (2026-11-10, T-0696): a repeat of the same idempotencyKey answers 500, never
// the first sub-account; `subAccountQuota = n` makes a create past n sub-accounts answer 429, checked before the key; the
// chapter list finds sub-accounts by `search` and never says whose they are, `GET /chapters/{id}` carries the parent as
// `masterChapterId` (checked against the live sandbox 2026-11-11), and only the create response has `parentChapterId`.
// Member sub-accounts (T-0754): the create takes exactly one of `owner` and `email`; the fixture emails `ownerfail@example.test` (owner Failed, the
// sub-account still made), `frozen@example.test` (deposit account Frozen) and `outage@example.test` (503, nothing made) apply on the create;
// `setSubAccountStatus` and `holdSubAccount` move a sub-account's deposit account; deposit accounts carry a status and a hold.
// Member contacts and wallet accounts (T-0699): contact ids and wallet account ids are NUMBERS from two separate counters, so the
// contact 1 and the account 1 exist side by side (an adapter that confuses the two id spaces is caught). A contact create has no
// idempotency key; a duplicate mobile in the chapter is a Failed entry with no id; the fixture emails `rejected@example.test`
// (an entry created Failed, with an id), `frozen@example.test` (a Frozen account) and `outage@example.test` (the whole request
// answers 503) stand in for the bank's decisions. An account create is a bulk call with a body `idempotencyKey`, and a contact
// that already has the product answers `accountCreated: false`. Wallet accounts show an unmasked account number, as the real list does.
// Book payments (T-0719, the live sandbox probe of 2026-11-11): `POST /chapters/{id}/payments` with `type: book` is bulk, continue-on-error,
// always 201, one item per payment: `status: success | failed`, `paymentId`, `paymentStatus: Sent | Pending | Rejected`, `errorCode`.
// The key is a UUID v4 scoped to the chapter; a reused key answers the FIRST payment whatever the new body says (`duplicateKeys = 'error'`
// answers `DUPLICATE_PAYMENT` instead, as the docs list). A refusal before persistence (NOT_FOUND, VALIDATION_ERROR, ACCOUNT_UNAVAILABLE)
// is a failed item with no id and is never listed; an overdraw is PERSISTED: `Rejected` / `InsufficientFunds`, listed as `failed`. Items run
// in order, so a later leg can spend what an earlier one created. The list (`GET .../payments`) is newest first and carries no total.
// The chapter and account transaction feeds carry two rows per booked payment (`counterparty.accountId`). Fixtures, one-shot by wire key:
// `refuseBook(key, code)`, `bookStatus(key, 'Rejected' | 'Pending')`, `loseBookAnswer(key)` (booked, the item says nothing usable);
// `loseNextResponse()` books the next book request then drops the answer (a transport error); `rateLimited = true` answers every request
// 429 before anything is processed; amounts past 2^53 - 1 travel as exact strings (JSON numbers cannot hold them).
// An originated ACH (T-1631; the sandbox's webhook probe in docs/vendors/crowded/README.md): `POST .../payments` type `achCounterparty` debits the
// checking account by the amount PLUS a fee and lists TWO rows on the chapter feed, each a Debit with no `transactionId` and no `counterparty`: the ACH
// debit (`achTransaction`, title `ACH {paymentId}`) and a separate fee row (`feeTransaction`, title `originatedACH fee`). The answer's `totalDebit` is
// the sum, and a send is refused when the balance cannot cover it. The fee is a fixed SYNTHETIC test value (`FAKE_ACH_FEE`, also what the quote route
// answers); no vendor price is copied here. A feed row's `type` is stored on the row (`bookTransaction`, `achTransaction`, `feeTransaction`); the
// per-account feed (`GET .../accounts/{id}/transactions`) lists every row as `bookTransaction` EXCEPT these two (T-1632), which it lists with their own types
// (`achTransaction`, `feeTransaction`): the originating code marks them (`accountFeedType`), nothing is inferred from the stored type. The sandbox's shape for
// that feed is unobserved. A cancel of a pending ACH returns the AMOUNT only: the probe does not say
// whether the sandbox returns the fee, so the fake does not, and no row for the fee is reversed.
// Held collection funds and release-funds (T-0741, fake-only: the sandbox answers 403, README question 29): `fundHolding` (default false, as
// the sandbox) gates `POST .../payments/release-funds`. The held pool is the net of the chapter's Succeeded hosted-collection payments less
// what was released. A release is a POOLED amount: the fake marks the OLDEST Succeeded payments the released total covers as `isReleased`
// (with `releasedAt`) on `GET /collect-payments`. This is the fake's model of a rule Crowded has not confirmed ("all held funds are
// consolidated"), not a verified one. A release over the pool answers 201 `Rejected` / `InsufficientFunds`; the key is a UUID v4 and a
// repeat of the same body replays the first answer. `loseNextResponse()` also drops the answer of the next release (it is processed).
// `replaysReleaseKeys = false` takes every release request as a new one, a reused key included (T-2111).
// `autoSettlePendingBook = true` settles a Pending book payment at the start of the second request after it (it then moves its money).
// Per-diem accounts (T-1167, for the per-diem adapter T-1161; the vendor facts are OWNER-REPORTED and UNCONFIRMED in writing): the bulk account create
// takes `product: 'perdiem'` beside `wallet`, and a contact may hold one of each. A per-diem account is stored beside the wallets (the same id
// counter, so every account id is unique in the fake and an id of one chapter is unknown in another), shows `product: 'perdiem'` and an unmasked
// number, and carries a balance, a hold and a status. A book payment moves money between a chapter's checking account and a per-diem account of
// the SAME chapter, in both directions; any other pairing (per-diem to wallet, to another chapter's account, checking to checking) is a failed
// VALIDATION_ERROR item. A per-diem side that is Frozen or Closed fails ACCOUNT_FROZEN or ACCOUNT_CLOSED (a wallet side still fails ACCOUNT_UNAVAILABLE).
// The fixture emails apply to a contact: `ownerfail@example.test` creates it Failed (with an id), `frozen@example.test` makes its accounts Frozen,
// `outage@example.test` answers 503. The two transaction rows of one booked payment share one `id` (the payment's id) and carry our text in `summary`, their
// `title` being the bank's own label: the shape OBSERVED on the sandbox 2026-12-17 (T-1672, see `listRow`; `assertBookMoveShape` reads the chapter feed). A
// list row has no `transactionId` key, except that an ACCOUNT's feed still adds one to a book row for the per-diem reader (see `listRow`); the webhook
// payloads are another shape and the fake does not send them.
// Cards (T-1169, for the card adapter; the five routes are CONFIRMED in the docs, what a repeat does is not): `GET .../cards` (the filter
// `filter[depositProduct][]`, a comma list or one value; the default shows checking and wallet cards only, as the docs say), `GET .../cards/{id}` (404 for
// a card of another chapter) and `POST .../cards/{id}/freeze|unfreeze|close|report-lost|report-stolen` with no body and no key. The lifecycle is the docs':
// freeze only from Active, unfreeze only from Frozen, the three ends only from Active or Frozen; any other POST is a 409 `INVALID_CARD_STATE` (the
// docs do not say what a repeat answers, so the fake refuses it and an adapter must not rely on it). Answers carry the card's `last4Digits`, `expirationDate`
// and `contactName` on purpose (an adapter must never pass them on). Controls: `addCard`, `setCardStatus` (any status, `Inactive` and `SuspectedFraud` too),
// `cardApplied`, and one-shot fixtures per card: `cardOutage` (the next action POST answers 503, nothing applied), `loseCardAnswer` (the next action POST is applied
// and its answer dropped), `cardRaceBefore` (another actor sets a status just before the next action POST is judged).
// A card with an account (T-2279; the sandbox probe of 2026-12-06, docs/vendors/crowded/README.md): `withDigitalCard: true` on the bulk account create
// issues one Active digital card on a NEW account, `cardCreated: true`, listed under the product filter with its `accountId` and `contactId`. An account that
// is already there answers `accountCreated: false` and gets no card: the docs make digital cards only with new accounts.
// Card authorizations (T-1445; api-inventory lines 167, 168 and 276 to 278): `GET .../cards/{id}/authorizations` (`filter[createdAt][min|max]`, both
// INCLUSIVE here so an adapter has to cut the window itself; `sort[direction]` asc or desc, default desc; pagination) answers `id`, `accountId`, `cardId`,
// `amount`, `status`, `declineReason` (declined), `recurring`, `createdAt` and a `merchant` {name, mcc, location} on purpose (an adapter must never pass
// it on), and the sandbox routes `POST /sandbox/card-authorizations` (a new one, `Authorized` or `Declined`), `.../{id}/increase` (UNCONFIRMED: the fake
// ADDS `amount` to the held amount) and `.../{id}/cancel`, the last two only from `Authorized` (else 409). Controls: `addAuthorization` (any status text,
// `at`), `setAuthorizationStatus` (there is no sandbox route to complete one).
// UNCONFIRMED guesses of this fake, none seen on the live sandbox: (1) `filter[createdAt][min|max]` inclusive on both ends; (2) the default order of the list
// (newest first here) and (3) whether `sort[direction]` is honoured at all; (4) `increase` ADDS `amount` (the docs say only "post-increase amount"). The adapter
// relies on none of them: it cuts `[from, to)`, sorts and dedupes itself.
import { createHash } from 'node:crypto';

type Json = Record<string, unknown>;
interface Chapter { id: string; name: string; organizationId: string; parent?: string; ownerStatus?: 'Active' | 'Invited' | 'Failed'; application?: 'FormInProgress' | 'Approved' | 'Denied' | 'AwaitingDocuments' }
interface Account { id: string; chapterId: string; accountNumber: string; balance: bigint; status: 'Open' | 'Frozen' | 'Closed'; hold: bigint }
interface Contact { id: number; chapterId: string; firstName: string; lastName: string; mobile: string; email: string; dateOfBirth: string | null; status: 'Active' | 'Failed' | 'Archived'; createdAt: Date }
interface Wallet { id: number; chapterId: string; contactId: number; product: 'wallet' | 'perdiem'; status: 'Open' | 'Frozen' | 'Closed'; accountNumber: string; balance: bigint; hold: bigint; createdAt: Date }
/** A payment on a hosted-collection intent (T-0700). `amount` is gross: the net plus the fee when the payer covered it. */
type CardStatus = 'Active' | 'Inactive' | 'Frozen' | 'ClosedByCustomer' | 'Stolen' | 'Lost' | 'SuspectedFraud';
interface Card { id: string; chapterId: string; contactId: string; product: 'wallet' | 'perdiem' | 'checking'; status: CardStatus; type: 'digital' | 'physical'; applied: number }
interface CardAuthorization { id: string; chapterId: string; cardId: string; amount: bigint; status: string; mcc: string; recurring: boolean; at: Date }
interface CardFixture { outage?: boolean; lose?: boolean; race?: CardStatus }
/** The docs' lifecycle: each action's allowed sources and its result. */
const CARD_RULES: Record<string, { from: CardStatus[]; to: CardStatus }> = {
  freeze: { from: ['Active'], to: 'Frozen' },
  unfreeze: { from: ['Frozen'], to: 'Active' },
  close: { from: ['Active', 'Frozen'], to: 'ClosedByCustomer' },
  'report-lost': { from: ['Active', 'Frozen'], to: 'Lost' },
  'report-stolen': { from: ['Active', 'Frozen'], to: 'Stolen' },
};

interface IntentPayment { id: string; method: 'Card' | 'Ach'; status: 'Pending' | 'Processing' | 'Succeeded' | 'Failed' | 'Returned' | 'Refunded' | 'Cancelled'; amount: bigint; fee: bigint; feeCovered: boolean; createdAt: Date; updatedAt: Date }
/** A book payment (T-0719). `source` and `dest` are account ids as strings: the chapter checking account's id or a wallet's number. */
interface BookPayment { id: string; chapterId: string; key: string; source: string; dest: string; amount: bigint; description: string; status: 'sent' | 'failed' | 'pending'; reasonCode?: string; createdAt: Date; settleAfter?: number }
/** A release of held collection funds (T-0741). */
interface Release { chapterId: string; amount: bigint; key: string; at: Date }
interface BookFixture { refuse?: string; status?: 'Rejected' | 'Pending'; lose?: boolean; settleIn?: number }
interface Intent { id: string; chapterId: string; collectionId: string; email: string; firstName?: string; lastName?: string; contactId?: number; amount: bigint; paid?: { id: string; at: Date }; payments: IntentPayment[]; successUrl?: string; failureUrl?: string; payerIp?: string }
/** The fee of an originated ACH, in minor units: a SYNTHETIC test value, not any vendor's price (T-1631). The quote route answers the same number. */
export const FAKE_ACH_FEE = 25n;
/** The summary the fee row carries: it names the fee's kind (as the sandbox's `finance.transaction.created` does), never an amount. */
const ACH_FEE_TITLE = 'originatedACH fee';
/** The `type` a listed row carries on the chapter feed: it comes from the row, never inferred from its counterparty. */
type RowType = 'bookTransaction' | 'achTransaction' | 'feeTransaction' | 'purchaseTransaction';
/** One stored ledger row (what both transaction feeds list). */
type LedgerRow = { id: string; chapterId: string; accountId: string; type: RowType; accountFeedType?: RowType; direction: 'Credit' | 'Debit'; amount: bigint; title: string; at: Date; collectPaymentId?: string; counterpartyId?: string; paymentId?: string; cardId?: string; unnamed?: true };
/** The `title` of a booked move's two rows: the bank's own label, equal in both rows and not our text (T-1672). A made-up word; the sandbox's value is not recorded. */
const BOOK_ROW_TITLE = 'Book payment';
/**
 * One row as the transaction feeds LIST it (the chapter feed and an account's feed), in the shape OBSERVED on the sandbox 2026-12-17 (T-1672): the keys
 * `id, accountId, type, direction, amount, title, summary, createdAt, transactionTags`, plus `counterparty` on a book row. The two rows of one booked payment
 * share their `id` (here the payment's id) and carry our text (the description) in `summary`, while their `title` is the bank's own label and equal in
 * both. There is NO `transactionId` key on a list row (a webhook payload is another shape). Any other row keeps its text in both `title` and `summary`: that is assumed, not observed on the sandbox (only book-move rows were printed).
 * `collectPaymentId` stays on a wallet row a collection payment credited (a key the 2026-12-17 probe did not exercise).
 * ONE KNOWN DEVIATION, kept on purpose: an ACCOUNT's feed still adds `transactionId` (the payment's id) to a book row, because the per-diem adapter's `paymentRef`
 * reads it (per-diem-accounts.ts, UNCONFIRMED in ADR-019) and the sandbox does not list it. T-1672 leaves that reader to its own card (the follow-up in its
 * Out of scope); the chapter feed has no such key.
 */
function listRow(t: LedgerRow, type: RowType, opts: { accountFeed?: boolean } = {}): Record<string, unknown> {
  return {
    id: t.paymentId ?? t.id,
    ...(t.unnamed ? {} : { accountId: t.accountId }),
    type,
    direction: t.direction,
    amount: wire(t.amount),
    title: t.paymentId ? BOOK_ROW_TITLE : t.title,
    summary: t.title,
    createdAt: t.at.toISOString(),
    transactionTags: [],
    ...(t.collectPaymentId ? { collectPaymentId: t.collectPaymentId } : {}),
    ...(t.cardId ? { cardId: t.cardId } : {}),
    ...(opts.accountFeed && t.paymentId ? { transactionId: t.paymentId } : {}),
    ...(t.counterpartyId ? { counterparty: { accountId: t.counterpartyId } } : {}),
  };
}
interface Payment { id: string; chapterId: string; method: 'ach'; status: 'pending' | 'processing' | 'sent' | 'returned' | 'canceled' | 'failed'; amount: bigint; counterpartyId: string; addenda: string; key: string; body: string }

export interface FakeCrowdedOptions {
  token: string;
  /** The provider's page size cap, so lists cross page boundaries in tests. */
  pageSize?: number;
  now?: () => Date;
}

/** Crowded's JSON carries cents as numbers; the fake keeps bigint and converts only here. */
const SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const wire = (m: bigint): number | string => (m > SAFE || m < -SAFE ? m.toString() : Number(m));
const cents = (v: unknown): bigint => BigInt(Number(v));
const ok = (data: unknown, status = 200, meta?: Json): Response => new Response(JSON.stringify({ data, ...(meta ? { meta } : {}) }), { status, headers: { 'content-type': 'application/json' } });
/** The live API's rule (sandbox, 2026-11-11, T-0734): a body `idempotencyKey` is a strict UUID v4; a version-5 key is a 400. */
const V4_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isV4Key = (key: unknown): key is string => typeof key === 'string' && V4_KEY.test(key);
const V4_MESSAGE = 'Idempotency key must be a valid UUID v4';
const err = (status: number, message: string, code?: string, type?: string): Response => new Response(JSON.stringify({ type: type ?? (status === 400 ? 'ResourceInputError' : 'Error'), statusCode: status, message, ...(code ? { code } : {}), requestId: 'req_fake' }), { status, headers: { 'content-type': 'application/json' } });

export class FakeCrowded {
  readonly fetch: typeof globalThis.fetch;
  /** Every request the client made: method, path, query and body (for assertions). The token is never recorded. */
  readonly calls: { method: string; path: string; query: Record<string, string>; body: unknown }[] = [];
  /** The next N requests answer 503. */
  outageRequests = 0;
  /** Every request answers 429 before anything is processed (the gateway refuses: nothing was booked). */
  rateLimited = false;
  /** What a reused book-payment key answers: the FIRST payment (as observed), or a failed `DUPLICATE_PAYMENT` item (as documented). */
  duplicateKeys: 'replay' | 'error' = 'replay';
  readonly secret = 'sha256=fake';

  private readonly token: string;
  private readonly pageSize: number;
  private readonly now: () => Date;
  private n = 0;
  private readonly orgs: { id: string; name: string }[] = [];
  private readonly chapters: Chapter[] = [];
  private readonly accounts: Account[] = [];
  private readonly collections: { id: string; chapterId: string; title: string; requestedAmount: bigint }[] = [];
  private readonly intents: Intent[] = [];
  private readonly payments: Payment[] = [];
  private readonly bookPayments: BookPayment[] = [];
  private readonly bookFixtures = new Map<string, BookFixture>();
  private readonly releases: Release[] = [];
  private releaseFixture: string | undefined;
  private dropNextResponse = false;
  private armDrop = false;
  private dropStatus: number | undefined;
  private readonly ledger: LedgerRow[] = [];
  private readonly contacts: Contact[] = [];
  private readonly wallets: Wallet[] = [];
  private contactSeq = 0;
  private walletSeq = 0;
  private readonly cards: Card[] = [];
  /** The account a card is on (T-2279). */
  private readonly cardAccounts = new Map<string, number>();
  private readonly cardFixtures = new Map<string, CardFixture>();
  private readonly cardAuths: CardAuthorization[] = [];
  private authSeq = 0;
  private cardSeq = 0;
  private readonly keys = new Map<string, { body: string; response: Response }>();
  private readonly funded = new Map<string, Json>();
  private readonly subKeys = new Set<string>();
  /** A fee on collected payments, and whether the payer covered it (so the fee item is `amount - fee`). */
  collectFee: { fee: bigint; covered: boolean } = { fee: 0n, covered: false };
  /**
   * The next N ACH creates answer 409 DUPLICATE_REQUEST, as when another request with the same key is in flight (T-0695).
   * The first of them is that other request: it makes the payment (once per key), and the call after the N answers the
   * original payment, as Crowded documents.
   */
  inFlightAchCalls = 0;
  /** The next N intent creates answer 503 before anything is made (a collection made just before stays). */
  failIntents = 0;
  /** The host the hosted payment pages are on; a test sets another scheme to see a bad page refused. */
  paymentUrlBase = 'https://pay.fake.invalid';
  /** The query of a payment page on its collection's path (`/collection/<collection>?<query>`, T-2083); unset: the page is `/<intent>`. */
  collectionPage: ((intentId: string) => string) | undefined = undefined;
  /** Quotes carry no fee (a malformed quote). */
  quoteWithoutFee = false;
  /** Sub-accounts the tenant may hold; a create past it answers 429 SubscriptionQuotaExceededError (before the key is looked at). */
  subAccountQuota: number | undefined = undefined;
  /** The order `GET .../payments` lists book payments in: the vendor's newest first, oldest first, or alternating ends. */
  bookListOrder: 'newest' | 'oldest' | 'interleaved' = 'newest';
  /** A vendor that ignores `pagination[offset]` on the book list: every page is the first one. */
  ignoreOffset = false;
  /** The next wallet account creates answer a per-item `error: true` with this code (a 200, as the bulk call does). */
  accountProvisionError: 'PROVISION_FAILED' | 'CONTACT_NOT_FOUND' | undefined = undefined;
  /** Fund holding is enabled for the partner (T-0741). Off, as in the sandbox: `release-funds` answers 403 and hosted collections release on their own. */
  fundHolding = false;
  /** Every request to `release-funds`, a refused or replayed one too (the 403 counts: the adapter must not send one when holding is off). */
  releaseRequests = 0;
  /** False: `release-funds` does not replay a reused key, each request releases on its own (T-2111). */
  replaysReleaseKeys = true;
  /** A Pending book payment settles at the start of the second request after the one that made it. */
  autoSettlePendingBook = false;

  constructor(opts: FakeCrowdedOptions) {
    this.token = opts.token;
    this.pageSize = opts.pageSize ?? 100;
    this.now = opts.now ?? (() => new Date('2026-11-03T09:00:00Z'));
    this.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = init?.method ?? 'GET';
      const query: Record<string, string> = {};
      url.searchParams.forEach((v, k) => (query[k] = v));
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      const path = url.pathname.replace(/^.*\/api\/v1/, '');
      this.calls.push({ method, path, query, body });
      const auth = new Headers(init?.headers).get('authorization');
      if (auth !== `Bearer ${this.token}`) return err(401, 'Unauthorized');
      if (this.rateLimited) return err(429, 'Too many requests');
      if (this.outageRequests > 0) {
        this.outageRequests--;
        return err(503, 'Unavailable');
      }
      if (this.autoSettlePendingBook) this.settlePending();
      const res = this.route(method, path, query, (body as Json | undefined)?.['data']);
      if (this.dropNextResponse) {
        // The request was processed and the answer never arrived (a timeout, a reset connection).
        this.dropNextResponse = false;
        const status = this.dropStatus;
        this.dropStatus = undefined;
        // `loseNextResponse(503)`: the request landed and the gateway answered with an error instead of the result.
        if (status !== undefined) return err(status, 'Unavailable');
        throw new TypeError('fetch failed');
      }
      return res;
    };
  }

  private id(prefix: string): string {
    return `${prefix}${String(++this.n).padStart(6, '0')}`;
  }

  // ---- control hooks (what happens outside the API) -------------------------------------------------------------

  /** The bank approves the chapter's application and opens its deposit account. */
  decide(chapterId: string, outcome: 'Approved' | 'Denied' | 'AwaitingDocuments' = 'Approved'): void {
    const c = this.chapter(chapterId);
    c.application = outcome;
    if (outcome === 'Approved') this.openAccount(chapterId);
  }
  fund(chapterId: string, minor: bigint): void {
    this.credit(this.accountOf(chapterId), minor, 'Wire in');
  }
  post(chapterId: string, count: number): void {
    for (let i = 0; i < count; i++) this.credit(this.accountOf(chapterId), 100n + BigInt(i), `Deposit ${i}`);
  }
  /** A funder pays an intent; answers the signed webhook batch for it. `intentRef` is `<chapter>:<collection>:<intent>`. */
  pay(intentRef: string): { headers: Record<string, string>; rawBody: string } {
    const [chapterId, , intentId] = intentRef.split(':');
    const i = this.intents.find((x) => x.chapterId === chapterId && x.id === intentId);
    if (!i) throw new Error('unknown intent');
    i.paid = { id: this.id('cp'), at: this.now() };
    this.credit(this.accountOf(i.chapterId), i.amount, `Collected ${i.paid.id}`);
    return this.webhook([{ eventType: 'collect.payment.succeeded', data: { id: i.paid.id }, chapterId: i.chapterId }]);
  }

  // ---- hosted collection payments (T-0700): the payment lifecycle is fake-only, the sandbox cannot drive it ----------------

  /** The payer pays an intent on the hosted page: a card succeeds at once, a bank transfer starts Pending. Returns the payment id. `amount` overrides the gross (a net that does not fit). */
  payIntent(intentRef: string, method: 'card' | 'ach', over: { amount?: bigint } = {}): string {
    const i = this.intentOf(intentRef);
    const at = this.now();
    const fee = this.collectFee.fee;
    const p: IntentPayment = { id: this.id('cp'), method: method === 'card' ? 'Card' : 'Ach', status: method === 'card' ? 'Succeeded' : 'Pending', amount: over.amount ?? i.amount + (this.collectFee.covered ? fee : 0n), fee, feeCovered: this.collectFee.covered, createdAt: at, updatedAt: at };
    i.payments.push(p);
    return p.id;
  }
  /** A bank transfer moves to Processing. */
  process(paymentId: string): void {
    this.move(paymentId, ['Pending'], 'Processing');
  }
  /** A bank transfer settles: Succeeded, stamped now. */
  settle(paymentId: string): void {
    this.move(paymentId, ['Pending', 'Processing'], 'Succeeded');
  }
  fail(paymentId: string): void {
    this.move(paymentId, ['Pending', 'Processing'], 'Failed');
  }
  /** The bank returns a settled transfer, after it showed Succeeded. */
  returnPayment(paymentId: string): void {
    this.move(paymentId, ['Succeeded'], 'Returned');
  }
  cancel(paymentId: string): void {
    this.move(paymentId, ['Pending', 'Processing'], 'Cancelled');
  }
  /** A card payment is refunded. */
  refundCard(paymentId: string): void {
    const p = this.paymentOf(paymentId);
    if (p.method !== 'Card') throw new Error('only a card can be refunded');
    this.move(paymentId, ['Succeeded'], 'Refunded');
  }
  private paymentOf(id: string): IntentPayment {
    const p = this.intents.flatMap((i) => i.payments).find((x) => x.id === id);
    if (!p) throw new Error('unknown payment');
    return p;
  }
  private move(id: string, from: IntentPayment['status'][], to: IntentPayment['status']): void {
    const p = this.paymentOf(id);
    if (!from.includes(p.status)) throw new Error(`a ${p.status} payment cannot become ${to}`);
    p.status = to;
    p.updatedAt = this.now();
  }
  private intentOf(intentRef: string): Intent {
    const [chapterId, , intentId] = intentRef.split(':');
    const i = this.intents.find((x) => x.chapterId === chapterId && x.id === intentId);
    if (!i) throw new Error('unknown intent');
    return i;
  }
  /** What the intent was created with: the contact, the payer's address and the redirect urls as sent (for assertions). */
  intentRequest(intentId: string): { contactId: number | undefined; payerIp: string | undefined; successUrl: string | undefined; failureUrl: string | undefined } {
    const i = this.intents.find((x) => x.id === intentId);
    if (!i) throw new Error('unknown intent');
    return { contactId: i.contactId, payerIp: i.payerIp, successUrl: i.successUrl, failureUrl: i.failureUrl };
  }
  private intentJson(i: Intent): Json {
    const live = i.payments;
    const status = live.some((p) => p.status === 'Succeeded') || i.paid ? 'Paid' : live.some((p) => p.status === 'Pending' || p.status === 'Processing') ? 'Pending' : live.at(-1)?.status === 'Returned' ? 'Returned' : live.at(-1)?.status === 'Cancelled' ? 'Cancelled' : live.length === 0 ? 'Pending' : 'Not Paid';
    return {
      id: i.id,
      requestedAmount: wire(i.amount),
      status,
      ...(i.firstName === undefined ? {} : { firstName: i.firstName }),
      ...(i.lastName === undefined ? {} : { lastName: i.lastName }),
      email: i.email,
      paymentUrl: this.collectionPage ? `${this.paymentUrlBase}/collection/${i.collectionId}?${this.collectionPage(i.id)}` : `${this.paymentUrlBase}/${i.id}`,
      ...(i.contactId === undefined ? {} : { contactId: i.contactId }),
      ...(i.successUrl ? { successUrl: i.successUrl } : {}),
      ...(i.failureUrl ? { failureUrl: i.failureUrl } : {}),
      payments: live.map((p) => ({ id: p.id, uid: p.id, method: p.method, amount: wire(p.amount), fee: wire(p.fee), feeCovered: p.feeCovered, status: p.status, incompleteReason: null, createdAt: p.createdAt.toISOString(), updatedAt: p.updatedAt.toISOString() })),
    };
  }

  /** pending -> processing -> sent. */
  advanceAch(paymentRef: string): void {
    const p = this.payments.find((x) => `${x.chapterId}:${x.id}` === paymentRef);
    if (!p) throw new Error('unknown payment');
    p.status = p.status === 'pending' ? 'processing' : 'sent';
  }
  webhook(events: { eventType: string; data?: Json; chapterId?: string }[], signature = this.secret): { headers: Record<string, string>; rawBody: string } {
    const batch = { batchId: this.id('b'), count: events.length, events: events.map((e) => ({ eventId: this.id('ev'), eventType: e.eventType, version: '1.0', timestamp: this.now().toISOString(), context: { partnerId: 'p1', ...(e.chapterId ? { chapterId: e.chapterId } : {}) }, data: e.data ?? {} })) };
    return { headers: { 'x-webhook-signature': signature }, rawBody: JSON.stringify(batch) };
  }
  /** The full account number, for tests that check it never leaves the adapter. */
  accountNumber(chapterId: string): string {
    return this.accountOf(chapterId).accountNumber;
  }
  count(kind: 'organizations' | 'chapters' | 'collections' | 'payments' | 'contacts' | 'accounts' | 'perdiem' | 'intents'): number {
    if (kind === 'accounts') return this.wallets.filter((w) => w.product === 'wallet').length; // wallet accounts; a chapter's checking account is not counted
    if (kind === 'perdiem') return this.wallets.filter((w) => w.product === 'perdiem').length;
    if (kind === 'intents') return this.intents.length;
    return this[kind === 'organizations' ? 'orgs' : kind].length;
  }

  // ---- cards (T-1169) ---------------------------------------------------------------------------------------------

  /** A card in a chapter (default a digital per-diem card, Active). Card ids are numeric strings, unique across chapters. */
  addCard(chapterId: string, over: { product?: Card['product']; status?: CardStatus; type?: Card['type'] } = {}): string {
    this.chapter(chapterId);
    const seq = ++this.cardSeq;
    const card: Card = { id: String(900_000 + seq), chapterId, contactId: `0190a0a0-0000-7000-8000-${String(seq).padStart(12, '0')}`, product: over.product ?? 'perdiem', status: over.status ?? 'Active', type: over.type ?? 'digital', applied: 0 };
    this.cards.push(card);
    return card.id;
  }
  /** Puts a card on an account (T-2279). */
  putCardOn(cardId: string, accountId: number): void {
    this.cardAccounts.set(cardId, accountId);
  }
  /** The bank's side: any status, with no action behind it. */
  setCardStatus(cardId: string, status: CardStatus): void {
    this.cardOf(cardId).status = status;
  }
  cardStatusOf(cardId: string): CardStatus {
    return this.cardOf(cardId).status;
  }
  /** The contact that holds the card: each card made by `addCard` has its own. */
  cardContactOf(cardId: string): string {
    return this.cardOf(cardId).contactId;
  }
  /** How many action POSTs changed this card. */
  cardApplied(cardId: string): number {
    return this.cardOf(cardId).applied;
  }
  /** The next action POST on the card answers 503 and applies nothing. */
  cardOutage(cardId: string): void {
    this.cardFixture(cardId).outage = true;
  }
  /** The next action POST on the card is applied and its answer never arrives (a transport error). */
  loseCardAnswer(cardId: string): void {
    this.cardFixture(cardId).lose = true;
  }
  /** Another actor sets this status just before the next action POST on the card is judged. */
  cardRaceBefore(cardId: string, status: CardStatus): void {
    this.cardFixture(cardId).race = status;
  }
  /** An authorization on a card, in any status text (`Completed`, or a word the adapter does not know). `at` defaults to the fake's clock. */
  addAuthorization(cardId: string, over: { amount: bigint; mcc?: string; status?: string; recurring?: boolean; at?: Date }): string {
    const card = this.cardOf(cardId);
    const a: CardAuthorization = { id: String(700_000 + ++this.authSeq), chapterId: card.chapterId, cardId, amount: over.amount, status: over.status ?? 'Authorized', mcc: over.mcc ?? '5411', recurring: over.recurring ?? false, at: over.at ?? this.now() };
    this.cardAuths.push(a);
    return a.id;
  }
  setAuthorizationStatus(id: string, status: string): void {
    this.authOf(id).status = status;
  }
  increaseAuthorization(id: string, by: bigint): void {
    this.authOf(id).amount += by;
  }
  private authOf(id: string): CardAuthorization {
    const a = this.cardAuths.find((x) => x.id === id);
    if (!a) throw new Error('no such authorization');
    return a;
  }
  private authJson(a: CardAuthorization): Json {
    return { id: a.id, accountId: '1', cardId: a.cardId, amount: wire(a.amount), status: a.status, ...(a.status === 'Declined' ? { declineReason: 'Insufficient funds for Merchant Example' } : {}), recurring: a.recurring, createdAt: a.at.toISOString(), merchant: { name: 'Merchant Example', mcc: a.mcc, location: 'Example City' } };
  }
  /** The sandbox routes: they are not chapter-scoped, the card names its chapter. */
  private sandboxAuthRoute(method: string, path: string, d: Json): Response | undefined {
    let m: RegExpMatchArray | null;
    if (method === 'POST' && path === '/sandbox/card-authorizations') {
      const card = this.cards.find((c) => c.id === String(d['cardId']));
      if (!card) return err(404, 'Card not found', undefined, 'NotExistError');
      const status = d['status'] ?? 'Authorized';
      if (typeof d['amount'] !== 'number' || d['amount'] < 0 || (status !== 'Authorized' && status !== 'Declined')) return err(400, 'Invalid authorization', 'VALIDATION_ERROR');
      const id = this.addAuthorization(card.id, { amount: cents(d['amount']), mcc: String(d['merchantType'] ?? '5411'), status, recurring: d['recurring'] === true });
      return ok(this.authJson(this.authOf(id)), 201);
    }
    if (method !== 'POST' || !(m = path.match(/^\/sandbox\/card-authorizations\/([^/]+)\/(increase|cancel)$/))) return undefined;
    const a = this.cardAuths.find((x) => x.id === m![1]);
    if (!a) return err(404, 'Authorization not found', undefined, 'NotExistError');
    if (a.status !== 'Authorized') return err(409, 'The authorization cannot change', 'INVALID_AUTHORIZATION_STATE');
    if (m[2] === 'cancel') a.status = 'Canceled';
    else if (typeof d['amount'] === 'number' && d['amount'] > 0 && typeof d['recurring'] === 'boolean') a.amount += cents(d['amount']);
    else return err(400, 'Invalid increase', 'VALIDATION_ERROR');
    return ok(this.authJson(a));
  }
  private cardOf(cardId: string): Card {
    const c = this.cards.find((x) => x.id === cardId);
    if (!c) throw new Error('no such card');
    return c;
  }
  private cardFixture(cardId: string): CardFixture {
    this.cardOf(cardId);
    let f = this.cardFixtures.get(cardId);
    if (!f) this.cardFixtures.set(cardId, (f = {}));
    return f;
  }
  private cardJson(c: Card): Json {
    return { cardId: c.id, contactId: c.contactId, contactName: 'Card Holder Example', last4Digits: '4242', accountId: '1', depositProduct: c.product, expirationDate: '2029-08', balance: wire(0n), available: wire(0n), status: c.status, type: c.type, pinStatus: null };
  }
  /** The card's row: one held by an account shows that account and its contact. */
  private cardRow(c: Card): Json {
    const w = this.wallets.find((x) => x.id === this.cardAccounts.get(c.id));
    return { ...this.cardJson(c), ...(w ? { accountId: String(w.id), contactId: String(w.contactId) } : {}) };
  }
  private cardRoute(ch: Chapter, method: string, rest: string, q: Record<string, string>): Response | undefined {
    let m: RegExpMatchArray | null;
    if (method === 'GET' && rest === 'cards') {
      const products = (q['filter[depositProduct][]'] ?? 'checking,wallet').split(',');
      return this.page(this.cards.filter((c) => c.chapterId === ch.id && products.includes(c.product)).map((c) => this.cardRow(c)), q);
    }
    if (!(m = rest.match(/^cards\/([^/]+)(?:\/([a-z-]+))?$/))) return undefined;
    const card = this.cards.find((c) => c.chapterId === ch.id && c.id === m![1]);
    if (method === 'GET' && m[2] === undefined) return card ? ok(this.cardRow(card)) : err(404, 'Card not found', undefined, 'NotExistError');
    if (method === 'GET' && m[2] === 'authorizations') {
      if (!card) return err(404, 'Card not found', undefined, 'NotExistError');
      // UNCONFIRMED: inclusive bounds, default order and `sort[direction]` (see the header).
      const min = q['filter[createdAt][min]'] ? new Date(q['filter[createdAt][min]']) : undefined;
      const max = q['filter[createdAt][max]'] ? new Date(q['filter[createdAt][max]']) : undefined;
      const rows = this.cardAuths.filter((a) => a.cardId === card.id && (!min || a.at >= min) && (!max || a.at <= max)).sort((x, y) => x.at.getTime() - y.at.getTime());
      if (q['sort[direction]'] !== 'asc') rows.reverse();
      return this.page(rows.map((a) => this.authJson(a)), q);
    }
    const rule = m[2] === undefined ? undefined : CARD_RULES[m[2]];
    if (method !== 'POST' || !rule) return undefined;
    if (!card) return err(404, 'Card not found', undefined, 'NotExistError');
    const fx = this.cardFixtures.get(card.id);
    if (fx?.outage) {
      fx.outage = false;
      return err(503, 'Unavailable');
    }
    if (fx?.race) {
      card.status = fx.race;
      delete fx.race;
    }
    if (!rule.from.includes(card.status)) return err(409, 'The card is not in a state that allows this', 'INVALID_CARD_STATE');
    card.status = rule.to;
    card.applied++;
    if (fx?.lose) {
      fx.lose = false;
      this.dropNextResponse = true;
    }
    return ok(this.cardRow(card));
  }

  // ---- member contacts and wallet accounts (T-0699) -------------------------------------------------------------

  /** An approved chapter with its checking account, for a test that needs a platform chapter at once. */
  seedChapter(name = 'Platform'): string {
    const org = { id: this.id('org'), name };
    this.orgs.push(org);
    const ch: Chapter = { id: this.id('ch'), name, organizationId: org.id };
    this.chapters.push(ch);
    this.decide(ch.id);
    return ch.id;
  }
  /** The chapter's checking balance is set to `minor` (a credit or debit row for the difference). */
  setChecking(chapterId: string, minor: bigint): void {
    const a = this.accountOf(chapterId);
    if (minor >= a.balance) this.credit(a, minor - a.balance, 'Set balance');
    else this.debit(a, a.balance - minor, 'Set balance');
  }
  /** The bank decides the contact failed (the contact keeps its mobile). */
  failContact(mobile: string): void {
    this.contactByMobile(mobile).status = 'Failed';
  }
  contactId(mobile: string): number {
    return this.contactByMobile(mobile).id;
  }
  walletId(contactId: number, product: 'wallet' | 'perdiem' = 'wallet'): number {
    const w = this.wallets.find((x) => x.contactId === contactId && x.product === product);
    if (!w) throw new Error(`no ${product} account`);
    return w.id;
  }
  /** A chapter's checking balance (the home side of a per-diem move, read by a test). */
  checkingBalance(chapterId: string): bigint {
    return this.accountOf(chapterId).balance;
  }
  /** An account's transaction rows, oldest first: the test's view of what `GET .../accounts/{id}/transactions` lists. `paymentId` is on both rows of a booked payment. */
  accountRows(accountId: string | number): { direction: 'Credit' | 'Debit'; amount: bigint; title: string; at: Date; paymentId?: string }[] {
    return this.ledger.filter((t) => t.accountId === String(accountId)).map((t) => ({ direction: t.direction, amount: t.amount, title: t.title, at: t.at, ...(t.paymentId ? { paymentId: t.paymentId } : {}) }));
  }
  freezeAccount(id: number): void {
    this.wallet(id).status = 'Frozen';
  }
  setAccountStatus(id: number, status: 'Open' | 'Frozen' | 'Closed'): void {
    this.wallet(id).status = status;
  }
  /** Sets the wallet balance (a credit or debit row for the difference). */
  setBalance(id: number, minor: bigint): void {
    const w = this.wallet(id);
    if (minor >= w.balance) this.postWallet(w, 'Credit', minor - w.balance, 'Set balance');
    else this.postWallet(w, 'Debit', w.balance - minor, 'Set balance');
  }
  /** A credit row, as from a released collection when `collectPaymentId` is given. */
  creditWallet(id: number, minor: bigint, extra: { title?: string; collectPaymentId?: string } = {}): void {
    this.postWallet(this.wallet(id), 'Credit', minor, extra.title ?? 'Credit', extra.collectPaymentId);
  }
  debitWallet(id: number, minor: bigint, title = 'Debit'): void {
    this.postWallet(this.wallet(id), 'Debit', minor, title);
  }
  /** A card purchase on an account: the row the docs give it, `accountId` and `cardId` both on it (T-2320; its keys are documented, not observed on the sandbox). */
  purchase(id: number, minor: bigint, merchant = 'Merchant Example'): void {
    const w = this.wallet(id);
    w.balance -= minor;
    this.ledger.push({ id: this.id('tx'), chapterId: w.chapterId, accountId: String(w.id), type: 'purchaseTransaction', accountFeedType: 'purchaseTransaction', direction: 'Debit', amount: minor, title: merchant, at: this.now(), cardId: this.id('card') });
  }
  /** A debit of the checking account whose list row has no `accountId`: made up, for a reader that must not guess the account (T-2320). */
  debitUnnamed(chapterId: string, minor: bigint, title = 'Unattributed'): void {
    const a = this.accountOf(chapterId);
    a.balance -= minor;
    this.ledger.push({ id: this.id('tx'), chapterId, accountId: a.id, type: 'achTransaction', direction: 'Debit', amount: minor, title, at: this.now(), unnamed: true });
  }
  holdWallet(id: number, minor: bigint): void {
    this.wallet(id).hold = minor;
  }
  /** The full account number of a wallet, for tests that check it never leaves the adapter. */
  walletNumber(id: number): string {
    return this.wallet(id).accountNumber;
  }

  // ---- book payments (T-0719) ---------------------------------------------------------------------------------

  /** The wire key (a UUID v4) is answered with a failed item with this error code once sent. Nothing is persisted (a `Rejected` payment is `bookStatus`). */
  refuseBook(wireKey: string, code: string): void {
    this.bookFixtures.set(wireKey, { ...this.bookFixtures.get(wireKey), refuse: code });
  }
  /** The wire key's payment is answered `Rejected` (persisted, nothing moves) or `Pending` (persisted, nothing moves yet). A Pending one settles at the start of the request `settleIn` requests after the create (default 1; 0 is the very next one), when `autoSettlePendingBook` is on. */
  bookStatus(wireKey: string, status: 'Rejected' | 'Pending', opts: { settleIn?: number } = {}): void {
    this.bookFixtures.set(wireKey, { ...this.bookFixtures.get(wireKey), status, ...(opts.settleIn !== undefined ? { settleIn: opts.settleIn } : {}) });
  }
  /** The wire key's payment is booked and its item answers with neither a payment id nor a payment status. */
  loseBookAnswer(wireKey: string): void {
    this.bookFixtures.set(wireKey, { ...this.bookFixtures.get(wireKey), lose: true });
  }
  /** The next book or release request is processed and its answer is dropped (a transport error for the caller), or, with a `status`, replaced by that error (T-1161: a 5xx where the payment landed). */
  loseNextResponse(status?: number): void {
    this.armDrop = true;
    this.dropStatus = status;
  }
  /** The next release of held funds is answered `Rejected` with this reasonCode (persisted for its key, nothing moves). */
  rejectNextRelease(reasonCode: string): void {
    this.releaseFixture = reasonCode;
  }
  /** Held collection funds not yet released: the net of Succeeded hosted payments less the releases (T-0741). */
  heldPool(chapterId: string): bigint {
    return this.succeededNet(chapterId) - this.releasedTotal(chapterId);
  }
  /** What the chapter has released so far, and how many releases moved money. */
  releasedTotal(chapterId: string): bigint {
    return this.releases.filter((r) => r.chapterId === chapterId).reduce((n, r) => n + r.amount, 0n);
  }
  releaseCount(chapterId: string): number {
    return this.releases.filter((r) => r.chapterId === chapterId).length;
  }
  /** A Pending book payment settles now: it moves its money, or fails when the source cannot pay. */
  settleBook(paymentId: string): void {
    const p = this.bookPayments.find((x) => x.id === paymentId);
    if (!p || p.status !== 'pending') throw new Error('no pending book payment');
    const ch = this.chapter(p.chapterId);
    const src = this.bookAccount(ch, p.source);
    const dst = this.bookAccount(ch, p.dest);
    if (src === 'none' || src === 'other' || dst === 'none' || dst === 'other' || src.balance - src.hold < p.amount) {
      p.status = 'failed';
      p.reasonCode = 'InsufficientFunds';
      return;
    }
    src.move(-p.amount);
    dst.move(p.amount);
    p.status = 'sent';
    const at = this.now();
    this.ledger.push({ id: this.id('tx'), chapterId: ch.id, accountId: p.source, type: 'bookTransaction', direction: 'Debit', amount: p.amount, title: p.description, at, counterpartyId: p.dest, paymentId: p.id });
    this.ledger.push({ id: this.id('tx'), chapterId: ch.id, accountId: p.dest, type: 'bookTransaction', direction: 'Credit', amount: p.amount, title: p.description, at, counterpartyId: p.source, paymentId: p.id });
  }
  private settlePending(): void {
    for (const p of this.bookPayments) if (p.status === 'pending' && p.settleAfter !== undefined && p.settleAfter < this.calls.length) this.settleBook(p.id);
  }
  /** The chapter's Succeeded hosted payments, oldest first, each with the net it adds to the held pool. */
  private succeededPayments(chapterId: string): { p: IntentPayment; net: bigint }[] {
    return this.intents
      .filter((i) => i.chapterId === chapterId)
      .flatMap((i) => i.payments)
      .filter((p) => p.status === 'Succeeded')
      .map((p) => ({ p, net: p.feeCovered ? p.amount - p.fee : p.amount }))
      .sort((a, b) => a.p.createdAt.getTime() - b.p.createdAt.getTime());
  }
  private succeededNet(chapterId: string): bigint {
    return this.succeededPayments(chapterId).reduce((n, x) => n + x.net, 0n);
  }
  /** Which payments the pooled releases cover, oldest first: the FAKE's model of an unverified rule (see the header). */
  private releasedAt(chapterId: string): Map<string, Date> {
    const out = new Map<string, Date>();
    const rels = this.releases.filter((r) => r.chapterId === chapterId);
    let cum = 0n;
    for (const { p, net } of this.succeededPayments(chapterId)) {
      cum += net;
      let paid = 0n;
      for (const r of rels) {
        paid += r.amount;
        if (paid >= cum) {
          out.set(p.id, r.at);
          break;
        }
      }
    }
    return out;
  }
  /** The book payments of a chapter, oldest first, as `{ id, status }`. */
  bookPaymentIds(chapterId: string): { id: string; status: 'sent' | 'failed' | 'pending' }[] {
    return this.bookPayments.filter((p) => p.chapterId === chapterId).map((p) => ({ id: p.id, status: p.status }));
  }
  /** The book payments of a chapter, oldest first, with their memo and amount (what a credit test counts). */
  bookRows(chapterId: string): { id: string; status: 'sent' | 'failed' | 'pending'; description: string; amount: bigint; dest: string }[] {
    return this.bookPayments.filter((p) => p.chapterId === chapterId).map((p) => ({ id: p.id, status: p.status, description: p.description, amount: p.amount, dest: p.dest }));
  }
  /** The chapter's checking account id (what a book payment names). */
  checkingId(chapterId: string): string {
    return this.accountOf(chapterId).id;
  }
  private contactByMobile(mobile: string): Contact {
    const c = this.contacts.find((x) => x.mobile === mobile);
    if (!c) throw new Error('no such contact');
    return c;
  }
  private wallet(id: number): Wallet {
    const w = this.wallets.find((x) => x.id === id);
    if (!w) throw new Error(`no wallet ${id}`);
    return w;
  }
  private postWallet(w: Wallet, direction: 'Credit' | 'Debit', minor: bigint, title: string, collectPaymentId?: string): void {
    w.balance += direction === 'Credit' ? minor : -minor;
    this.ledger.push({ id: this.id('tx'), chapterId: w.chapterId, accountId: String(w.id), type: 'achTransaction', direction, amount: minor, title, at: this.now(), ...(collectPaymentId ? { collectPaymentId } : {}) });
  }
  /** The bank freezes or closes a sub-account's deposit account (T-0754). */
  setSubAccountStatus(chapterId: string, status: 'Open' | 'Frozen' | 'Closed'): void {
    this.accountOf(chapterId).status = status;
  }
  /** A hold on a sub-account's deposit account (not above its balance). */
  holdSubAccount(chapterId: string, minor: bigint): void {
    this.accountOf(chapterId).hold = minor;
  }
  /** Sub-accounts (chapters with a parent) created so far. */
  subAccountCount(): number {
    return this.chapters.filter((c) => c.parent).length;
  }

  /** The names (titles for collections) of what has been created, oldest first: what a lookup by name can see. */
  names(kind: 'organizations' | 'chapters' | 'collections'): string[] {
    if (kind === 'organizations') return this.orgs.map((o) => o.name);
    if (kind === 'chapters') return this.chapters.map((c) => c.name);
    return this.collections.map((c) => c.title);
  }

  // ---- state helpers --------------------------------------------------------------------------------------------

  private chapter(id: string): Chapter {
    const c = this.chapters.find((x) => x.id === id);
    if (!c) throw new Error(`no chapter ${id}`);
    return c;
  }
  private openAccount(chapterId: string): Account {
    const have = this.accounts.find((a) => a.chapterId === chapterId);
    if (have) return have;
    const a = { id: this.id('acct'), chapterId, accountNumber: `0001${String(this.n).padStart(8, '0')}`, balance: 0n, status: 'Open' as const, hold: 0n };
    this.accounts.push(a);
    return a;
  }
  private accountOf(chapterId: string): Account {
    const a = this.accounts.find((x) => x.chapterId === chapterId);
    if (!a) throw new Error('no account yet');
    return a;
  }
  private credit(a: Account, minor: bigint, title: string): void {
    a.balance += minor;
    this.ledger.push({ id: this.id('tx'), chapterId: a.chapterId, accountId: a.id, type: 'achTransaction', direction: 'Credit', amount: minor, title, at: this.now() });
  }
  /** A debit row with no counterparty and no transaction id: an ACH debit (`achTransaction`, the default) or its fee (`feeTransaction`). `accountFeedType` is set only by the rows an originated ACH writes (T-1632): the per-account feed answers it. */
  private debit(a: Account, minor: bigint, title: string, type: Exclude<RowType, 'bookTransaction'> = 'achTransaction', accountFeedType?: RowType): void {
    a.balance -= minor;
    this.ledger.push({ id: this.id('tx'), chapterId: a.chapterId, accountId: a.id, type, ...(accountFeedType ? { accountFeedType } : {}), direction: 'Debit', amount: minor, title, at: this.now() });
  }

  private page(items: unknown[], q: Record<string, string>): Response {
    const limit = Math.min(Number(q['pagination[limit]'] ?? 10), this.pageSize);
    const offset = Number(q['pagination[offset]'] ?? 0);
    return ok(items.slice(offset, offset + limit), 200, { pagination: { total: items.length, limit, offset, sort: 'createdAt', order: 'DESC' } });
  }

  /** A create with a body `idempotencyKey`: the same body answers the same response, another body is 409. */
  private keyed(key: unknown, body: unknown, make: () => Response): Response {
    if (!isV4Key(key)) return err(400, V4_MESSAGE, undefined, 'ValidationError');
    const text = JSON.stringify(body);
    const prior = this.keys.get(key);
    if (prior) return prior.body === text ? prior.response.clone() : err(409, 'Idempotency key reused', 'DUPLICATE_REQUEST');
    const response = make();
    if (response.ok) this.keys.set(key, { body: text, response: response.clone() });
    return response;
  }

  // ---- routes ---------------------------------------------------------------------------------------------------

  private route(method: string, path: string, q: Record<string, string>, data: unknown): Response {
    const d = (data ?? {}) as Json;
    let m: RegExpMatchArray | null;

    const sandbox = this.sandboxAuthRoute(method, path, d);
    if (sandbox) return sandbox;
    if (method === 'POST' && path === '/organizations') {
      if (String(d['name']).startsWith('OUTAGE')) return err(503, 'Unavailable');
      const o = { id: this.id('org'), name: String(d['name']) };
      this.orgs.push(o);
      return ok({ ...o, createdAt: this.now().toISOString() }, 201);
    }
    if (method === 'GET' && path === '/organizations') return this.page(this.orgs.filter((o) => !q['search'] || o.name.includes(q['search'])), q);

    if (method === 'POST' && path === '/chapters') {
      if (!this.orgs.some((o) => o.id === d['organizationId']) || typeof d['businessVertical'] !== 'string') return err(400, 'Invalid chapter', 'VALIDATION_ERROR');
      const c: Chapter = { id: this.id('ch'), name: String(d['name']), organizationId: String(d['organizationId']) };
      this.chapters.push(c);
      return ok({ ...c, status: 'Active', ein: null }, 201);
    }
    if (method === 'GET' && path === '/chapters') {
      const rows = this.chapters.filter((c) => (!q['search'] || c.name.includes(q['search'])) && (!q['filter[organizationId]'] || c.organizationId === q['filter[organizationId]']));
      return this.page(rows.map(({ parent: _parent, ownerStatus: _owner, ...c }) => c), q);
    }
    if (method === 'GET' && (m = path.match(/^\/chapters\/([^/]+)$/))) {
      const c = this.chapters.find((x) => x.id === m![1]);
      if (!c) return err(404, 'Chapter not found', undefined, 'NotExistError');
      const { parent, ownerStatus, ...rest } = c;
      return ok({ ...rest, status: 'Active', isMasterSubAccount: false, isMasterSubEntity: false, ...(parent ? { masterChapterId: parent } : {}), ...(ownerStatus ? { ownerStatus } : {}) });
    }

    if ((m = path.match(/^\/chapters\/([^/]+)\/(.*)$/))) {
      const chapter = this.chapters.find((c) => c.id === m![1]);
      if (!chapter) return err(404, 'Chapter not found');
      return this.chapterRoute(method, chapter, m[2]!, q, d, data);
    }
    if (method === 'GET' && path === '/collect-payments') {
      const min = q['filter[createdAt][min]'] ? new Date(q['filter[createdAt][min]']) : undefined;
      const max = q['filter[createdAt][max]'] ? new Date(q['filter[createdAt][max]']) : undefined;
      const chapterId = q['filter[chapterId]'];
      const inWindow = (at: Date): boolean => (!min || at >= min) && (!max || at <= max);
      // A payment made with `pay()` is credited to the chapter at once: released on its own.
      const paid = this.intents
        .filter((i) => i.paid && i.chapterId === chapterId && inWindow(i.paid.at))
        .map((i) => ({ id: i.paid!.id, method: 'Card', status: 'Succeeded', amount: wire(i.amount), fee: wire(this.collectFee.fee), feeCovered: this.collectFee.covered, isReleased: true, releasedAt: i.paid!.at.toISOString(), createdAt: i.paid!.at.toISOString(), updatedAt: i.paid!.at.toISOString(), collectRequest: { id: i.collectionId }, intent: { id: i.id } }));
      const released = chapterId ? this.releasedAt(chapterId) : new Map<string, Date>();
      const hosted = this.intents
        .filter((i) => i.chapterId === chapterId)
        .flatMap((i) => i.payments.filter((p) => inWindow(p.createdAt)).map((p) => ({ id: p.id, method: p.method, status: p.status, amount: wire(p.amount), fee: wire(p.fee), feeCovered: p.feeCovered, isReleased: released.has(p.id), ...(released.has(p.id) ? { releasedAt: released.get(p.id)!.toISOString() } : {}), createdAt: p.createdAt.toISOString(), updatedAt: p.updatedAt.toISOString(), collectRequest: { id: i.collectionId }, intent: { id: i.id } })));
      return this.page([...paid, ...hosted], q);
    }
    return err(404, 'No such route');
  }

  private chapterRoute(method: string, ch: Chapter, rest: string, q: Record<string, string>, d: Json, data: unknown): Response {
    let m: RegExpMatchArray | null;
    if (method === 'POST' && rest === 'applications/form') {
      if (!/^[0-9a-f.:]{3,45}$/i.test(String(d['contactIp']))) return err(400, 'contactIp required', 'VALIDATION_ERROR');
      ch.application ??= 'FormInProgress';
      return ok({ status: 'EnterBusinessInformation', url: `https://apply.fake.invalid/${ch.id}` }, 201);
    }
    if (method === 'GET' && rest === 'applications') return ch.application ? ok({ status: ch.application === 'FormInProgress' ? 'FormInProgress' : ch.application }) : err(400, 'No application', 'VALIDATION_ERROR');
    if (method === 'GET' && rest === 'accounts') {
      const a = ch.application === 'Approved' || ch.parent ? this.accounts.filter((x) => x.chapterId === ch.id) : [];
      const checking = a.map((x) => ({ id: x.id, name: 'Checking', status: x.status, accountNumber: x.accountNumber, routingNumber: '084106768', currency: 'USD', balance: wire(x.balance), hold: wire(x.hold), available: wire(x.balance - x.hold), product: 'checking' }));
      return this.page([...checking, ...this.wallets.filter((w) => w.chapterId === ch.id).map((w) => this.walletJson(w))], q);
    }
    if (method === 'POST' && rest === 'contacts') return this.createContacts(ch, data);
    if (method === 'GET' && rest === 'contacts') {
      const s = (q['search'] ?? '').toLowerCase();
      const rows = this.contacts.filter((c) => c.chapterId === ch.id && (!s || [c.firstName, c.lastName, c.email, c.mobile].some((f) => f.toLowerCase().includes(s))));
      return this.page(rows.map((c) => this.contactJson(c)), q);
    }
    if ((m = rest.match(/^contacts\/([^/]+)\/embedded-token$/)) && method === 'POST') {
      // T-2280 (inventory 4.13): the contact must belong to the chapter; a new token each time. The lifetime is the fake's own: the docs give none.
      if (!this.contacts.some((x) => x.chapterId === ch.id && String(x.id) === m![1]) && !this.cards.some((x) => x.chapterId === ch.id && x.contactId === m![1])) return err(404, 'Contact not found', undefined, 'NotExistError');
      return ok({ accessToken: `fake.${this.id('embed')}.token`, tokenId: this.id('tid'), expiresIn: 300 });
    }
    if ((m = rest.match(/^contacts\/([^/]+)$/)) && method === 'GET') {
      const c = this.contacts.find((x) => x.chapterId === ch.id && String(x.id) === m![1]);
      return c ? ok(this.contactJson(c)) : err(404, 'Contact not found', undefined, 'NotExistError');
    }
    if (method === 'POST' && rest === 'accounts') return this.createAccounts(ch, d);
    if ((m = rest.match(/^accounts\/([^/]+)$/)) && method === 'GET') {
      const w = this.wallets.find((x) => x.chapterId === ch.id && String(x.id) === m![1]);
      if (w) return ok(this.walletJson(w));
      const c = this.accounts.find((x) => x.chapterId === ch.id && x.id === m![1]);
      return c ? ok({ id: c.id, name: 'Checking', status: c.status, accountNumber: c.accountNumber, routingNumber: '084106768', currency: 'USD', balance: wire(c.balance), hold: wire(c.hold), available: wire(c.balance - c.hold), product: 'checking' }) : err(404, 'Account not found', undefined, 'NotExistError');
    }
    if ((m = rest.match(/^accounts\/([^/]+)\/transactions$/)) && method === 'GET') {
      const accountId = m[1]!;
      if (!this.wallets.some((x) => x.chapterId === ch.id && String(x.id) === accountId) && !this.accounts.some((x) => x.chapterId === ch.id && x.id === accountId)) return err(404, 'Account not found', undefined, 'NotExistError');
      const min = q['filter[createdAt][min]'] ? new Date(q['filter[createdAt][min]']) : undefined;
      const max = q['filter[createdAt][max]'] ? new Date(q['filter[createdAt][max]']) : undefined;
      const rows = this.ledger
        .filter((t) => t.chapterId === ch.id && t.accountId === accountId && (!min || t.at >= min) && (!max || t.at <= max))
        .map((t) => listRow(t, t.accountFeedType ?? 'bookTransaction', { accountFeed: true }));
      return this.page(rows, q);
    }
    if (method === 'POST' && rest === 'subaccounts') {
      if (ch.application !== 'Approved') return err(400, 'Parent has no account', 'VALIDATION_ERROR');
      // Exactly one of `owner` and `email` (T-0754). The fixture emails stand in for the bank (member sub-accounts): `outage@example.test`
      // answers 503 and makes nothing, `ownerfail@example.test` makes the sub-account with the owner Failed, `frozen@example.test` makes it
      // with its deposit account Frozen. The owner's status is the fake's own shape (`ownerStatus`), not a verified vendor field.
      const owner = typeof d['owner'] === 'object' && d['owner'] !== null && !Array.isArray(d['owner']) ? (d['owner'] as Json) : undefined;
      if (!d['email'] === !owner) return err(400, 'exactly one of owner or email is required', 'VALIDATION_ERROR');
      if (owner && !['firstName', 'lastName', 'email', 'mobile'].every((k) => typeof owner[k] === 'string' && owner[k] !== '')) return err(400, 'owner needs a name, an email and a mobile', 'VALIDATION_ERROR');
      const contactEmail = String(owner ? owner['email'] : d['email']).toLowerCase();
      if (contactEmail === 'outage@example.test') return err(503, 'Unavailable');
      // The live shape (2026-11-10): the quota is checked before the key; a key seen before answers 500, whatever the body.
      if (this.subAccountQuota !== undefined && this.subAccountCount() >= this.subAccountQuota) return err(429, 'Limit has already been reached', undefined, 'SubscriptionQuotaExceededError');
      const key = String(d['idempotencyKey']);
      if (!isV4Key(key)) return err(400, V4_MESSAGE, undefined, 'ValidationError');
      if (this.subKeys.has(key)) return err(500, 'Internal server error', undefined, 'InternalServerErrorException');
      this.subKeys.add(key);
      const sub: Chapter = { id: this.id('ch'), name: String(d['name']), organizationId: ch.organizationId, parent: ch.id, ownerStatus: !owner ? 'Invited' : contactEmail === 'ownerfail@example.test' ? 'Failed' : 'Active' };
      this.chapters.push(sub);
      if (contactEmail === 'frozen@example.test') this.openAccount(sub.id).status = 'Frozen';
      else this.openAccount(sub.id);
      return ok({ id: sub.id, name: sub.name, parentChapterId: ch.id, status: 'Active', ownerStatus: sub.ownerStatus, createdAt: this.now().toISOString() }, 201);
    }
    if (method === 'POST' && rest === 'subaccounts/fund') {
      const items = Array.isArray(data) ? (data as Json[]) : [];
      const results = items.map((it) => {
        if (!isV4Key(it['idempotencyKey'])) return { id: it['id'], status: 'failed', error: V4_MESSAGE };
        const seen = this.funded.get(String(it['idempotencyKey']));
        if (seen) return seen;
        const sub = this.chapters.find((c) => c.id === it['id'] && c.parent === ch.id);
        const from = this.accounts.find((a) => a.chapterId === ch.id);
        const moved = cents(it['amount']);
        if (!sub || !from || !(moved > 0n)) return { id: it['id'], status: 'failed', error: 'Invalid subaccount or amount' };
        if (from.balance < moved) return { id: it['id'], status: 'failed', error: 'Insufficient funds' };
        this.debit(from, moved, `Fund ${sub.id}`);
        this.credit(this.accountOf(sub.id), moved, `Funded by ${ch.id}`);
        const done = { id: sub.id, status: 'success' };
        this.funded.set(String(it['idempotencyKey']), done);
        return done;
      });
      return ok(results);
    }
    if (method === 'POST' && rest === 'collections') {
      const requested = cents(d['requestedAmount']);
      if (!String(d['title'] ?? '') || String(d['title']).length > 50 || !(requested >= 100n)) return err(400, 'Invalid collection', 'VALIDATION_ERROR');
      const c = { id: this.id('col'), chapterId: ch.id, title: String(d['title']), requestedAmount: requested };
      this.collections.push(c);
      return ok({ ...c, requestedAmount: wire(c.requestedAmount), createdAt: this.now().toISOString() }, 201);
    }
    if (method === 'GET' && rest === 'collections') return this.page(this.collections.filter((c) => c.chapterId === ch.id && (!q['search'] || c.title.includes(q['search']))).map((c) => ({ ...c, requestedAmount: wire(c.requestedAmount) })), q);
    if ((m = rest.match(/^collections\/([^/]+)$/)) && method === 'GET') {
      const c = this.collections.find((x) => x.chapterId === ch.id && x.id === m![1]);
      return c ? ok({ ...c, requestedAmount: wire(c.requestedAmount) }) : err(404, 'Collection not found');
    }
    if ((m = rest.match(/^collections\/([^/]+)\/intents$/)) && method === 'POST') {
      const col = this.collections.find((x) => x.chapterId === ch.id && x.id === m![1]);
      if (!col) return err(404, 'Collection not found');
      if (d['userConsented'] !== true || !d['payerIp']) return err(400, 'Consent and payer IP are required', 'VALIDATION_ERROR');
      if (this.failIntents > 0) {
        this.failIntents--;
        return err(503, 'Unavailable');
      }
      const contact = d['contactId'] === undefined ? undefined : this.contacts.find((c) => c.chapterId === ch.id && String(c.id) === String(d['contactId']));
      if (d['contactId'] !== undefined && !contact) return err(404, 'Contact not found');
      const email = contact ? contact.email : String(d['email']);
      let i = this.intents.find((x) => x.collectionId === col.id && x.email === email);
      const created = !i;
      i ??= (() => {
        const n: Intent = { id: this.id('int'), chapterId: ch.id, collectionId: col.id, email, ...(contact ? { contactId: contact.id, firstName: contact.firstName, lastName: contact.lastName } : { firstName: String(d['firstName']), lastName: String(d['lastName']) }), amount: cents(d['requestedAmount']), payments: [], payerIp: String(d['payerIp']), ...(typeof d['successUrl'] === 'string' ? { successUrl: d['successUrl'] } : {}), ...(typeof d['failureUrl'] === 'string' ? { failureUrl: d['failureUrl'] } : {}) };
        this.intents.push(n);
        return n;
      })();
      return ok(this.intentJson(i), created ? 201 : 200);
    }
    if ((m = rest.match(/^collections\/([^/]+)\/intents$/)) && method === 'GET') {
      if (!this.collections.some((x) => x.chapterId === ch.id && x.id === m![1])) return err(404, 'Collection not found');
      return this.page(this.intents.filter((x) => x.chapterId === ch.id && x.collectionId === m![1]).map((x) => this.intentJson(x)), q);
    }
    if ((m = rest.match(/^collections\/([^/]+)\/intents\/([^/]+)$/)) && method === 'GET') {
      const i = this.intents.find((x) => x.chapterId === ch.id && x.collectionId === m![1] && x.id === m![2]);
      return i ? ok(this.intentJson(i)) : err(404, 'Intent not found');
    }
    if (method === 'POST' && rest === 'payments/release-funds') return this.releaseRoute(ch, d);
    if (method === 'POST' && rest === 'payments/quotes/ach') return ok({ type: 'ach', amount: d['amount'], ...(this.quoteWithoutFee ? {} : { fee: { feeType: 'flat', amount: wire(FAKE_ACH_FEE) } }), totalDebit: wire(cents(d['amount']) + FAKE_ACH_FEE), quotedAt: this.now().toISOString() });
    if (method === 'POST' && rest === 'payments' && d['type'] === 'book') return this.bookRoute(ch, d);
    if (method === 'POST' && rest === 'payments') return this.originate(ch, d);
    if (method === 'GET' && rest === 'payments') return this.bookList(ch, q);
    if ((m = rest.match(/^payments\/([^/]+)$/)) && method === 'GET' && this.bookPayments.some((x) => x.chapterId === ch.id && x.id === m![1])) {
      return ok(this.bookJson(this.bookPayments.find((x) => x.chapterId === ch.id && x.id === m![1])!));
    }
    if ((m = rest.match(/^payments\/([^/]+)(\/cancel)?$/))) {
      const p = this.payments.find((x) => x.chapterId === ch.id && x.id === m![1]);
      if (!p) return err(404, 'Payment not found');
      if (m[2]) {
        if (method !== 'POST') return err(404, 'No such route');
        if (p.status !== 'pending') return err(400, 'Only a pending ACH can be cancelled', 'CANNOT_CANCEL');
        p.status = 'canceled';
        this.credit(this.accountOf(ch.id), p.amount, `ACH ${p.id} cancelled`);
      }
      return ok({ id: p.id, method: p.method, status: p.status, amount: wire(p.amount), addenda: p.addenda, counterpartyId: p.counterpartyId });
    }
    if (method === 'GET' && rest === 'transactions') {
      const min = q['filter[createdAt][min]'] ? new Date(q['filter[createdAt][min]']) : undefined;
      const max = q['filter[createdAt][max]'] ? new Date(q['filter[createdAt][max]']) : undefined;
      const rows = this.ledger.filter((t) => t.chapterId === ch.id && (!min || t.at >= min) && (!max || t.at <= max)).map((t) => listRow(t, t.type));
      return this.page(rows, q);
    }
    const card = this.cardRoute(ch, method, rest, q);
    if (card) return card;
    return err(404, 'No such route');
  }

  private contactJson(c: Contact): Json {
    return { id: c.id, chapterId: c.chapterId, firstName: c.firstName, lastName: c.lastName, mobile: c.mobile, email: c.email, dateOfBirth: c.dateOfBirth, status: c.status, ...(c.status === 'Failed' ? { error: { message: 'Contact could not be verified', detail: {} } } : { error: null }), createdAt: c.createdAt.toISOString(), updatedAt: c.createdAt.toISOString(), archivedAt: null };
  }
  private walletJson(w: Wallet): Json {
    return { id: w.id, name: w.product === 'perdiem' ? 'Per diem' : 'Wallet', status: w.status, accountNumber: w.accountNumber, routingNumber: '084106768', currency: 'USD', balance: wire(w.balance), hold: wire(w.hold), available: wire(w.balance - w.hold), contactId: w.contactId, product: w.product, createdAt: w.createdAt.toISOString() };
  }

  /** Bulk contact create: each item stands alone. A duplicate mobile or a malformed item is a Failed entry with no id. */
  private createContacts(ch: Chapter, data: unknown): Response {
    const items = Array.isArray(data) ? (data as Json[]) : [];
    if (items.length === 0 || items.length > 100) return err(400, 'Between 1 and 100 contacts', 'VALIDATION_ERROR');
    if (items.some((it) => String(it['email']).toLowerCase() === 'outage@example.test')) return err(503, 'Unavailable');
    const out = items.map((it): Json => {
      const mobile = String(it['mobile']);
      const bad = (message: string): Json => ({ firstName: it['firstName'], lastName: it['lastName'], mobile, email: it['email'], chapterId: ch.id, status: 'Failed', error: { message, detail: {} } });
      if (!/^\+[1-9]\d{7,14}$/.test(mobile) || !String(it['firstName'] ?? '') || !String(it['lastName'] ?? '') || !String(it['email'] ?? '')) return bad('Invalid contact');
      if (this.contacts.some((c) => c.chapterId === ch.id && c.mobile === mobile)) return bad('Duplicate mobile');
      const failed = ['rejected@example.test', 'ownerfail@example.test'].includes(String(it['email']).toLowerCase());
      const c: Contact = { id: ++this.contactSeq, chapterId: ch.id, firstName: String(it['firstName']), lastName: String(it['lastName']), mobile, email: String(it['email']), dateOfBirth: typeof it['dateOfBirth'] === 'string' ? it['dateOfBirth'] : null, status: failed ? 'Failed' : 'Active', createdAt: this.now() };
      this.contacts.push(c);
      return this.contactJson(c);
    });
    return ok(out, 201);
  }

  /** Bulk account create (`wallet` or `perdiem`, one of each per contact): idempotent on the body `idempotencyKey`, and on a contact that already has the product. */
  private createAccounts(ch: Chapter, d: Json): Response {
    const items = Array.isArray(d['items']) ? (d['items'] as Json[]) : [];
    if (items.length === 0 || items.length > 10) return err(400, 'Between 1 and 10 items', 'VALIDATION_ERROR');
    if (!isV4Key(d['idempotencyKey'])) return err(400, V4_MESSAGE, undefined, 'ValidationError');
    const results = (): Json[] =>
      items.map((it): Json => {
        const contactId = it['contactId'];
        const fail = (errorCode: string): Json => ({ contactId, product: it['product'], error: true, errorCode, message: errorCode, accountCreated: false, cardCreated: false });
        if (this.accountProvisionError) return fail(this.accountProvisionError);
        const c = this.contacts.find((x) => x.chapterId === ch.id && String(x.id) === String(contactId));
        if (!c) return fail('CONTACT_NOT_FOUND');
        const product = it['product'];
        if ((product !== 'wallet' && product !== 'perdiem') || c.status !== 'Active') return fail('PROVISION_FAILED');
        const have = this.wallets.find((w) => w.contactId === c.id && w.product === product);
        if (have) return { contactId, accountId: have.id, product, error: false, message: 'Account already exists', accountCreated: false, cardCreated: false };
        const w: Wallet = { id: ++this.walletSeq, chapterId: ch.id, contactId: c.id, product, status: c.email.toLowerCase() === 'frozen@example.test' ? 'Frozen' : 'Open', accountNumber: `9000${String(this.n++).padStart(8, '0')}`, balance: 0n, hold: 0n, createdAt: this.now() };
        this.wallets.push(w);
        const cardCreated = it['withDigitalCard'] === true;
        if (cardCreated) this.putCardOn(this.addCard(ch.id, { product }), w.id);
        return { contactId, accountId: w.id, product, error: false, message: 'Account created successfully', accountCreated: true, cardCreated };
      });
    // A failure injected by a test is never remembered under the key, so a retry can succeed.
    if (this.accountProvisionError) {
      const r = results();
      return ok({ totalProcessed: r.length, successCount: 0, failedCount: r.length, results: r });
    }
    return this.keyed(d['idempotencyKey'], d, () => {
      const r = results();
      const failedCount = r.filter((x) => x['error'] === true).length;
      return ok({ totalProcessed: r.length, successCount: r.length - failedCount, failedCount, results: r });
    });
  }


  // ---- release-funds (T-0741) -----------------------------------------------------------------------------------

  private releaseRoute(ch: Chapter, d: Json): Response {
    this.releaseRequests++;
    if (!this.fundHolding) return err(403, 'Held collection payments are not enabled', undefined, 'ForbiddenError');
    if (!Number.isInteger(d['amount']) || (d['amount'] as number) <= 0) return err(400, 'amount must be a positive integer', 'VALIDATION_ERROR');
    if (this.armDrop) {
      this.armDrop = false;
      this.dropNextResponse = true;
    }
    const release = (): Response => {
      const amount = cents(d['amount']);
      const checking = this.accountOf(ch.id);
      const rejected = (reasonCode: string): Response => ok({ chapterId: ch.id, sourceAccountId: 'held', destinationAccountId: checking.id, amount: wire(amount), transactionId: this.id('rel'), status: 'Rejected', reason: reasonCode, reasonCode }, 201);
      if (this.releaseFixture) {
        const code = this.releaseFixture;
        this.releaseFixture = undefined;
        return rejected(code);
      }
      if (amount > this.heldPool(ch.id)) return rejected('InsufficientFunds');
      this.releases.push({ chapterId: ch.id, amount, key: String(d['idempotencyKey']), at: this.now() });
      this.credit(checking, amount, 'Release of held funds');
      return ok({ chapterId: ch.id, sourceAccountId: 'held', destinationAccountId: checking.id, amount: wire(amount), transactionId: this.id('rel'), status: 'Sent' }, 201);
    };
    return this.replaysReleaseKeys ? this.keyed(d['idempotencyKey'], d, release) : release();
  }

  // ---- book payments: the route (T-0719) ----------------------------------------------------------------------

  private bookJson(p: BookPayment): Json {
    return { id: p.id, method: 'book', status: p.status, amount: wire(p.amount), description: p.description, accounts: { sourceAccountId: p.source, destinationAccountId: p.dest }, ...(p.reasonCode ? { reasonCode: p.reasonCode } : {}), fee: null, createdAt: p.createdAt.toISOString() };
  }

  /** `GET .../payments`: newest first, `filter[method]`, offset paging, no total (`meta.count` only). */
  private bookList(ch: Chapter, q: Record<string, string>): Response {
    const limit = Math.min(Number(q['pagination[limit]'] ?? 10), this.pageSize);
    const offset = this.ignoreOffset ? 0 : Number(q['pagination[offset]'] ?? 0);
    const method = q['filter[method]'];
    const rows = method && method !== 'book' ? [] : this.bookPayments.filter((p) => p.chapterId === ch.id && (!q['filter[status]'] || p.status === q['filter[status]']));
    const newest = [...rows].reverse();
    const ordered = this.bookListOrder === 'oldest' ? [...rows] : this.bookListOrder === 'interleaved' ? newest.map((_, i) => (i % 2 === 0 ? newest[newest.length - 1 - Math.floor(i / 2)]! : newest[Math.floor(i / 2)]!)) : newest;
    const page = ordered.slice(offset, offset + limit);
    return ok({ payments: page.map((p) => this.bookJson(p)) }, 200, { limit, offset, count: page.length });
  }

  /** The account an id names in this chapter: the checking account, a wallet or a per-diem account. `other` when it exists in another chapter, `none` when nowhere. */
  private bookAccount(ch: Chapter, id: string): { kind: 'checking' | 'wallet' | 'perdiem'; balance: bigint; hold: bigint; status: string; move: (delta: bigint) => void } | 'other' | 'none' {
    const chk = this.accounts.find((a) => a.id === id);
    if (chk) return chk.chapterId !== ch.id ? 'other' : { kind: 'checking', balance: chk.balance, hold: 0n, status: 'Open', move: (delta) => void (chk.balance += delta) };
    const w = this.wallets.find((x) => String(x.id) === id);
    if (!w) return 'none';
    return w.chapterId !== ch.id ? 'other' : { kind: w.product, balance: w.balance, hold: w.hold, status: w.status, move: (delta) => void (w.balance += delta) };
  }

  private bookRoute(ch: Chapter, d: Json): Response {
    const items = Array.isArray(d['payments']) ? (d['payments'] as Json[]) : [];
    if (items.length < 1 || items.length > 10) return err(400, 'Between 1 and 10 payments', 'VALIDATION_ERROR');
    if (items.some((it) => !isV4Key(it['idempotencyKey']))) return err(400, V4_MESSAGE, undefined, 'ValidationError');
    if (this.armDrop) {
      this.armDrop = false;
      this.dropNextResponse = true;
    }
    const results = items.map((it, index): Json => this.bookOne(ch, it, index));
    const failedCount = results.filter((r) => r['status'] === 'failed').length;
    return ok({ chapterId: ch.id, totalProcessed: results.length, successCount: results.length - failedCount, failedCount, results }, 201);
  }

  private bookOne(ch: Chapter, it: Json, index: number): Json {
    const key = String(it['idempotencyKey']);
    const fail = (errorCode: string): Json => ({ index, status: 'failed', error: errorCode.replaceAll('_', ' ').toLowerCase(), errorCode });
    const done = (p: BookPayment, lose: boolean): Json => (lose ? { index, status: 'success' } : { index, status: 'success', paymentId: p.id, paymentStatus: p.status === 'sent' ? 'Sent' : p.status === 'pending' ? 'Pending' : 'Rejected', ...(p.reasonCode ? { reasonCode: p.reasonCode } : {}) });
    // The key is scoped to the chapter: the same key in another chapter is another payment.
    const prior = this.bookPayments.find((p) => p.chapterId === ch.id && p.key === key);
    if (prior) return this.duplicateKeys === 'error' ? fail('DUPLICATE_PAYMENT') : done(prior, false);
    const fx = this.bookFixtures.get(key);
    if (fx) this.bookFixtures.delete(key);

    const amount = it['amount'];
    const description = it['description'];
    const src = this.bookAccount(ch, String(it['sourceAccountId']));
    const dst = this.bookAccount(ch, String(it['destinationAccountId']));
    if (src === 'none' || dst === 'none') return fail('NOT_FOUND');
    if (src === 'other' || dst === 'other') return fail('VALIDATION_ERROR');
    if (!Number.isInteger(amount) || (amount as number) <= 0 || typeof description !== 'string' || description === '' || description.length > 80) return fail('VALIDATION_ERROR');
    if ((src.kind === 'checking') === (dst.kind === 'checking')) return fail('VALIDATION_ERROR');
    if (src.status !== 'Open' || dst.status !== 'Open') {
      // A per-diem side says which (T-1167); a wallet side keeps the one code the live probe saw.
      const sides = [src, dst].filter((x) => x.kind === 'perdiem');
      if (sides.some((x) => x.status === 'Closed')) return fail('ACCOUNT_CLOSED');
      if (sides.some((x) => x.status === 'Frozen')) return fail('ACCOUNT_FROZEN');
      return fail('ACCOUNT_UNAVAILABLE');
    }
    if (fx?.refuse) return fail(fx.refuse);

    const minor = cents(amount);
    const persist = (status: BookPayment['status'], reasonCode?: string): BookPayment => {
      const p: BookPayment = { id: this.id('bp'), chapterId: ch.id, key, source: String(it['sourceAccountId']), dest: String(it['destinationAccountId']), amount: minor, description, status, ...(reasonCode ? { reasonCode } : {}), createdAt: this.now() };
      this.bookPayments.push(p);
      return p;
    };
    if (fx?.status === 'Pending') {
      const pending = persist('pending');
      pending.settleAfter = this.calls.length + (fx.settleIn ?? 1); // by default the read of the payment that follows the create still sees it Pending
      return done(pending, false);
    }
    if (fx?.status === 'Rejected' || src.balance - src.hold < minor) return done(persist('failed', 'InsufficientFunds'), false);

    src.move(-minor);
    dst.move(minor);
    const p = persist('sent');
    const at = this.now();
    this.ledger.push({ id: this.id('tx'), chapterId: ch.id, accountId: p.source, type: 'bookTransaction', direction: 'Debit', amount: minor, title: description, at, counterpartyId: p.dest, paymentId: p.id });
    this.ledger.push({ id: this.id('tx'), chapterId: ch.id, accountId: p.dest, type: 'bookTransaction', direction: 'Credit', amount: minor, title: description, at, counterpartyId: p.source, paymentId: p.id });
    return done(p, fx?.lose === true);
  }

  private originate(ch: Chapter, d: Json): Response {
    const acct = this.accounts.find((a) => a.chapterId === ch.id);
    const items = Array.isArray(d['payments']) ? (d['payments'] as Json[]) : [];
    if (d['type'] !== 'achCounterparty' || items.length !== 1 || !acct) return err(400, 'Unsupported payment request', 'VALIDATION_ERROR');
    const it = items[0]!;
    if (!isV4Key(it['idempotencyKey'])) return err(400, V4_MESSAGE, undefined, 'ValidationError');
    if (String(it['counterpartyId']).startsWith('ach_rejected_201')) return ok({ id: this.id('pay'), method: 'ach', status: 'Rejected', error: 'Account closed' }, 201);
    if (this.inFlightAchCalls > 0) {
      this.inFlightAchCalls--;
      this.originateKeyed(acct, ch, it);
      // The live sandbox's shape (observed 2026-11-10): a ConflictException whose message starts with the marker, no `code`.
      return err(409, 'DUPLICATE_REQUEST: A payment with this idempotency key is already being processed', undefined, 'ConflictException');
    }
    return this.originateKeyed(acct, ch, it);
  }

  private originateKeyed(acct: Account, ch: Chapter, it: Json): Response {
    return this.keyed(it['idempotencyKey'], it, () => {
      const sent = cents(it['amount']);
      if (!(sent >= 100n) || String(it['addenda'] ?? '').length > 80) return err(400, 'Invalid amount or addenda', 'VALIDATION_ERROR');
      if (acct.balance < sent + FAKE_ACH_FEE) return err(400, 'Insufficient funds', 'PAYMENT_FAILED');
      const p: Payment = { id: this.id('pay'), chapterId: ch.id, method: 'ach', status: 'pending', amount: sent, counterpartyId: String(it['counterpartyId']), addenda: String(it['addenda'] ?? ''), key: String(it['idempotencyKey']), body: createHash('sha1').update(JSON.stringify(it)).digest('hex') };
      this.payments.push(p);
      this.debit(acct, sent, `ACH ${p.id}`, 'achTransaction', 'achTransaction');
      this.debit(acct, FAKE_ACH_FEE, ACH_FEE_TITLE, 'feeTransaction', 'feeTransaction');
      return ok({ id: p.id, method: 'ach', status: p.status, amount: wire(sent), addenda: p.addenda, counterpartyId: p.counterpartyId, totalDebit: wire(sent + FAKE_ACH_FEE), createdAt: this.now().toISOString() }, 201);
    });
  }
}
