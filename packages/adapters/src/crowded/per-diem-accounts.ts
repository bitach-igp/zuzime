// CrowdedPerDiemAccounts (T-1161, REQ-INS-022, ADR-019 consequence (a)): MemberAccountPort over Crowded's REST API. A student is a contact plus a
// `perdiem` account in an institution's HOME chapter; a move is ONE book payment between that chapter's checking account and the per-diem.
// DORMANT: no registry binding, no config key, no flag (a later card, after Crowded confirms the per-diem API in writing). The vendor facts below
// are OWNER-REPORTED and UNCONFIRMED (ADR-019, T-1115): the `perdiem` product on `POST /chapters/{id}/accounts`, a book payment naming a per-diem
// in an institution's chapter, the codes `ACCOUNT_FROZEN` and `ACCOUNT_CLOSED`, and `transactionId` on an account's rows being the payment's id.
// The sandbox block is `describe.skip` until then; today this runs against `FakeCrowded` only.
//
// How the port's promises are kept on an API that gives less:
// - Refs are self-describing, as the port says: `h:<chapter>` home, `o:<chapter>:<contact>` owner, `d:<chapter>:<account>` per-diem account,
//   `p:<chapter>:<payment>` payment. Contact and account ids are numbers from separate id spaces, so a ref carries its kind and the chapter, and
//   each parser is strict (`[A-Za-z0-9_-]{1,64}` per part, so a ref is a safe path segment). A ref of another kind, malformed, or of another
//   chapter than the home it is used with is `UNKNOWN_ACCOUNT` with NO request. `VALIDATION_FAILED` is for the SHAPE of a leg only (two homes, two
//   accounts, an amount, memo or key out of range). Order on `move`: key, amount, memo, shape, refs, and only then anything that is stored.
// - There is no `changeOwner` and no `closeAccount` (the API has neither). No account or routing number is ever read into a result: the
//   Crowded list shows them unmasked, and nothing here takes more than a status, a balance and a hold.
// - A contact create takes no key, so identity at Crowded is the MOBILE: the contact is found by exact mobile before a create (an answer that
//   was lost is adopted), and our own records say which ENROLMENT a mobile belongs to: a second enrolment asking for it in the same home is
//   `DUPLICATE_MOBILE` with no request. The mobile's entry is claimed by insert-if-absent before the first request and then read back
//   (T-2044), so of two enrolments asking at once one holds it, and it stays with that enrolment whatever the vendor answers. A bound
//   enrolment claims its mobile too, where no claim is held (T-2050). Staff may release a claim the vendor holds no contact for, and a contact has one owner (T-2051). The account create takes a body `idempotencyKey` (a UUID v4 of the contact id) and `accountCreated: false`
//   is success. One account per (home, enrolment): a new key for a known enrolment answers its refs and the vendor's CURRENT status.
// - The account create asks for a digital card with the account (T-2279; seen on the sandbox 2026-12-06 for a new account). The create's answer does not
//   name the card, so it is found on the card list (`filter[depositProduct][]=perdiem`, a per-diem card is hidden without it) by its `accountId`,
//   its type and, where the row carries one, its `contactId`: exactly one digital card on the account is `cardRef`. None, two, an unreadable list or
//   one cut short (`CARD_BOUND`) is no `cardRef` and no error: the account is open. A frozen or closed account's cards are not read. `cardOf` (T-2319)
//   makes the same match later, for a card listed after the open; there a list that cannot be read to its end is PROVIDER_UNAVAILABLE.
// - Keys are bound to a keyed hash. The KeyLedger holds HMAC-SHA256 values under a secret `hmacKey` (32+ characters, per instance, no default)
//   and vendor ids only: no name, mobile, email, date of birth, memo, amount or ref is stored in clear. Not in an error or a log line either.
// - A move is ONE book item. Its wire key is `bookWireKey('perdiem:move:', key)`, derived, so a resend sends the same one and the vendor
//   answers the FIRST payment. The key's claim entry (the MAC of the input, when it started) is written BEFORE the post, so a call that dies
//   finds its own work; a payment id and a final answer learnt later have entries of their own (below). Account existence and product are
//   read first (a wallet is never moved here).
//   The outcome is in the item, never in the HTTP status: `Sent` is sent, `Pending` is pending, `Rejected` and a failed item are mapped by their
//   code (`InsufficientFunds`, `ACCOUNT_FROZEN`, `ACCOUNT_CLOSED`); an unknown code is PROVIDER_UNAVAILABLE, never guessed. A rejection is
//   final for its key (the caller retries under a NEW key); `pending` is a state.
// - A ledger entry is written once and never changed: a store may keep the first write of a key only (T-2040). Each thing learnt later has
//   an entry of its own: `perdiem:sent:<key>` and `perdiem:rejected:<key>` (the final answer), `perdiem:payment:<key>` (the id the vendor
//   answered to the post), `perdiem:found:<key>` (an id matched by read-back) and `perdiem:account:<enrolment>` (the account id). `sent` is
//   read before any rejection, and the vendor's own id before a matched one. A value held inside the claim or enrolment entry is read too.
// - A refusal is final only when no earlier request under the key can still land (T-1909). Each request is counted before it is sent, under
//   `perdiem:send:<key>:<n>` (insert-if-absent), and marked `perdiem:answered:<key>:<n>` once it is known to book nothing. A refusal of the
//   first request is final at once. After an earlier one, it is final only when each earlier request is answered or is at least
//   `LATE_REQUEST_MS` old AND a read-back finds no payment; a payment found is the answer; anything else is PROVIDER_UNAVAILABLE, and the
//   caller asks again. The final refusal takes the next number, in one step: nothing more is sent under the key, and the answer is
//   kept in an entry of its own. A rejected PAYMENT the vendor holds for the key needs none of this: a repeat of the wire key
//   answers that payment.
// - A vendor answer that the key was already used (`DUPLICATE_PAYMENT`, `DUPLICATE_REQUEST`, a 409) is kept under `perdiem:used:<key>`.
//   Such a key is rejected only by a payment of this move that is itself failed, canceled, returned or rejected; else PROVIDER_UNAVAILABLE.
// - A counted request is sent within `SEND_WITHIN_MS`, far inside `LATE_REQUEST_MS`, and only while the key is open; otherwise nothing is
//   sent and it is marked answered.
// - Nothing is posted under a key once its FIRST request (counted, or the start of a record with no count) is `RESEND_LIMIT_MS` old: the
//   vendor's memory of a wire key is finite. The list is still read, and with nothing found the answer is PROVIDER_UNAVAILABLE.
// - A record with no request count waits for its own age AND for the age of the first counted request.
// - An outcome we cannot tell (a transport error, a 5xx, a shape we do not know, `DUPLICATE_PAYMENT`, an item with no payment id) is READ BACK:
//   the chapter's book payments are listed and one is matched by description, both accounts, the amount and a creation time no earlier than
//   the key's start (less a clock-skew margin). Exactly one hit answers `pending` with its `paymentRef` (never `sent`: we cannot prove it is ours
//   beyond the match; the next call on the key reads that payment by id), and NO second post. No hit, two hits, or a list cut short is
//   PROVIDER_UNAVAILABLE; a later call on the same key reads back first and only then re-sends the SAME wire key. Nothing is retried inside a call.
// - A 429, 401 or 403 never left, so they are PROVIDER_UNAVAILABLE; a 4xx refusal of the whole request, a 5xx, a transport error, an unreadable
//   body and a status we do not know are PROVIDER_UNAVAILABLE too, with FIXED text: Crowded's own message can echo what we sent.
// - Calls with one key (and the same key's open) run one at a time in this process; the ledger has no compare-and-swap beyond insert-if-absent.
//   Two different keys for one enrolment at once converge at the vendor (find by mobile, a keyed account create), not in our ledger.
// - USD only, amounts are safe-integer cents on the wire (a larger amount is refused before any request). USD `Money` in and out.
import type { Money } from '@zuz/domain';
import {
  MemberAccountError,
  type MemberAccountErrorCode,
  type MemberAccountPort,
  type MemberAccountTransaction,
  type MemberAccountView,
  type MoveInput,
  type MoveRejection,
  type MoveResult,
  type MoveStatusView,
  type OpenMemberAccountInput,
  type OpenedMemberAccount,
  type ReleaseMobileResult,
} from '@zuz/ports';
import { bookWireKey, checkingAccountId, getBookPayment, listBookPayments, postBookPayments, type BookAnswer, type BookRow } from './book.ts';
import { CrowdedApiError, type CrowdedClient, type ListBound } from './client.ts';
import { callCrowded, chapterPath, createAccount, findOrCreateContact, readAccount, type AccountScope, type ContactErrors, type ContactFailureCode } from './contact-accounts.ts';
import { guardLedger, InMemoryKeyLedger, type KeyLedger } from './institution-banking.ts';
import { claimMobile, contactIsFor, mobileState, ownContact, releaseTurn, vendorHoldsMobile } from './mobile-hold.ts';
import { E164, EMAIL, fromCents, isRecord, low, macOf, parseHomeRef, parsePerDiemRef, perDiemRef, rowText, text, validDate } from './map.ts';

export interface CrowdedPerDiemAccountsOptions {
  client: CrowdedClient;
  /** A secret of at least 32 characters (from configuration; there is no default) keying every hash this adapter stores. */
  hmacKey: string;
  /** Remembers key, enrolment and mobile bindings. In memory by default; production wires one that persists (as for the other Crowded adapters). */
  ledger?: KeyLedger;
  /** For the date-of-birth range check, the read-back window and the age of an earlier request. */
  now?: () => Date;
}

/** An enrolment's vendor ids in its home chapter. `accountId` is only read here: it is written to an entry of its own (T-2040). */
interface Binding {
  contactId: string;
  accountId?: string;
}

type Final = { status: 'sent'; paymentId: string } | { status: 'rejected'; reason: MoveRejection };

/** The claim entry of a move key, written once. `paymentId` and `final` are only read: each is written to an entry of its own (T-2040). */
interface MoveState {
  /** ISO instant the first call started: the lower bound of a read-back. */
  at: string;
  /** Every request under this key has a send entry (T-1909). A record without it may stand for a request nobody counted. */
  counted?: true;
  /** The vendor's payment id, where the claim entry holds one. */
  paymentId?: string;
  final?: Final;
}

/** One request under a move key, or (with `final`) the refusal that closed the key. */
interface Send {
  at: string;
  final?: Final;
}

/** The request being made: its move key, that key's input hash, its number under the key and when it was counted. */
interface SendSlot {
  key: string;
  body: string;
  n: number;
  at: string;
}

type Side = { home: string } | { chapter: string; account: string };

/** A validated open request: nothing in it has been sent anywhere. */
interface OpenSpec {
  subjectId: string;
  chapter: string;
  firstName: string;
  lastName: string;
  email: string;
  mobile: string;
  dateOfBirth?: string;
}

/** A validated move: one home, one per-diem account of that home's chapter, and the leg's direction. */
interface MoveSpec {
  chapter: string;
  accountId: string;
  /** True when money goes home to account. */
  toAccount: boolean;
  minor: bigint;
  memo: string;
  fromRef: string;
  toRef: string;
}

/** What a move needs once the chapter's checking account is known. */
interface MoveCtx {
  /** The move key and its input hash: the name and the body of the entries written for it. */
  key: string;
  body: string;
  chapter: string;
  checking: string;
  account: string;
  toAccount: boolean;
  minor: bigint;
  memo: string;
}

const MAX = { subjectId: 128, name: 100, email: 254, memo: 80, keyMin: 8, keyMax: 128 };
const SAFE = BigInt(Number.MAX_SAFE_INTEGER);
/** Pages of the book list one read-back walks at most. A walk past it is cut, never "not found". */
const READBACK_MAX_PAGES = 20;
/** A payment may be stamped a little before our clock says the key started. */
const SKEW_MS = 120_000;
/**
 * The age past which an unanswered request is taken to have landed or died: well over the client's request timeout (15 s) plus a whole
 * read-back walk (`READBACK_MAX_PAGES` requests of that timeout each).
 */
export const LATE_REQUEST_MS = 600_000;
/** How long after it was counted a request may still be sent. It must stay far under `LATE_REQUEST_MS`, which is measured from the count. */
export const SEND_WITHIN_MS = 60_000;
/** The age of a key's first request past which nothing is posted under it again. */
export const RESEND_LIMIT_MS = 86_400_000;
/** The codes by which the vendor says it has seen the key. */
const KEY_USED = new Set(['duplicatepayment', 'duplicaterequest']);
/** How far one read of a chapter's per-diem cards goes: it runs inside the open, whose caller waits. */
const CARD_BOUND: ListBound = { maxPages: 20, maxMs: 15_000 };
/** Rows of one `transactions` window read at most; a longer window fails whole rather than hand back a part. */
const MAX_ROWS = 10_000;
const UNAVAILABLE = 'The funding provider is not available';

const fail = (code: MemberAccountErrorCode, message: string): never => {
  throw new MemberAccountError(code, message);
};

const ERRORS: ContactErrors = {
  isOwn: (e) => e instanceof MemberAccountError,
  make: (code, message) => new MemberAccountError(code, message),
};

const words = (code: string | undefined): string => (code ?? '').toLowerCase().replace(/[^a-z]/g, '');

/** The vendor's reason code as one lower-case word run: `InsufficientFunds`, `INSUFFICIENT_FUNDS` and `insufficient-funds` are one code. */
const reasonOf = (code: string | undefined): MoveRejection | undefined => {
  const c = words(code);
  return c === 'insufficientfunds' ? 'INSUFFICIENT_FUNDS' : c === 'accountfrozen' ? 'ACCOUNT_FROZEN' : c === 'accountclosed' ? 'ACCOUNT_CLOSED' : undefined;
};

const sendKey = (key: string, n: number): string => `perdiem:send:${key}:${n}`;
const answeredKey = (key: string, n: number): string => `perdiem:answered:${key}:${n}`;

const usedKey = (key: string): string => `perdiem:used:${key}`;
const finalKey = (status: Final['status'], key: string): string => `perdiem:${status}:${key}`;
/** The key's payment id: as the vendor answered the post (`payment`), or as matched on the list (`found`). */
const paymentKey = (from: 'payment' | 'found', key: string): string => `perdiem:${from}:${key}`;

const FAILED_ROW = new Set(['failed', 'canceled', 'cancelled', 'returned', 'rejected']);

export class CrowdedPerDiemAccounts implements MemberAccountPort {
  private readonly c: CrowdedClient;
  private readonly key: string;
  private readonly ledger: KeyLedger;
  private readonly now: () => Date;
  private readonly checkingIds = new Map<string, string>();
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(opts: CrowdedPerDiemAccountsOptions) {
    if (typeof opts.hmacKey !== 'string' || opts.hmacKey.length < 32) throw new Error('CrowdedPerDiemAccounts needs an hmacKey of at least 32 characters');
    this.c = opts.client;
    this.key = opts.hmacKey;
    this.ledger = guardLedger(opts.ledger ?? new InMemoryKeyLedger(), () => fail('PROVIDER_UNAVAILABLE', UNAVAILABLE));
    this.now = opts.now ?? (() => new Date());
  }

  // ---- plumbing -----------------------------------------------------------------------------------------------

  private mac(scope: string, ...parts: string[]): string {
    return macOf(this.key, scope, parts);
  }

  /** The shared failure mapper with this adapter's error class (see `callCrowded`). */
  private call<T>(fn: () => Promise<T>, opts: { missing?: ContactFailureCode; refusal?: boolean } = {}): Promise<T> {
    return callCrowded(ERRORS, fn, opts);
  }

  private scope(chapterId: string): AccountScope {
    return { client: this.c, chapterId, errors: ERRORS, product: 'perdiem' };
  }

  /** One at a time per name within this process. */
  private async locked<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(name) ?? Promise.resolve();
    const next = prev.then(fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(name, tail);
    try {
      return await next;
    } finally {
      if (this.locks.get(name) === tail) this.locks.delete(name);
    }
  }

  private requireKey(key: unknown): asserts key is string {
    if (typeof key !== 'string' || key.length < MAX.keyMin || key.length > MAX.keyMax) fail('VALIDATION_FAILED', 'The idempotency key must be 8 to 128 characters');
  }

  // ---- openAccount --------------------------------------------------------------------------------------------

  async openAccount(input: OpenMemberAccountInput, idempotencyKey: string): Promise<OpenedMemberAccount> {
    const v = this.validateOpen(input, idempotencyKey);
    return this.locked(`open:${idempotencyKey}`, () => this.open(v, idempotencyKey));
  }

  private validateOpen(input: OpenMemberAccountInput, key: string): OpenSpec {
    const i = (isRecord(input) ? input : {}) as Partial<Record<keyof OpenMemberAccountInput, unknown>>;
    const o: Record<string, unknown> = isRecord(i.owner) ? i.owner : {};
    this.requireKey(key);
    if (!text(i.subjectId) || i.subjectId.length > MAX.subjectId) return fail('VALIDATION_FAILED', 'subjectId is required and must not be too long');
    const chapter = parseHomeRef(i.homeRef);
    if (chapter === undefined) return fail('VALIDATION_FAILED', 'homeRef is not valid');
    if (!text(o['firstName']) || !text(o['lastName'])) return fail('VALIDATION_FAILED', 'A first and last name are required');
    if (o['firstName'].length > MAX.name || o['lastName'].length > MAX.name) return fail('VALIDATION_FAILED', 'A name is too long');
    if (typeof o['email'] !== 'string' || o['email'].length > MAX.email || !EMAIL.test(o['email'])) return fail('VALIDATION_FAILED', 'email is not valid');
    if (typeof o['mobile'] !== 'string' || !E164.test(o['mobile'])) return fail('VALIDATION_FAILED', 'mobile must be E.164');
    const dob = o['dateOfBirth'];
    if (dob !== undefined && (typeof dob !== 'string' || !validDate(dob, this.now()))) return fail('VALIDATION_FAILED', 'dateOfBirth must be a past YYYY-MM-DD date');
    return {
      subjectId: i.subjectId,
      chapter,
      firstName: o['firstName'].trim(),
      lastName: o['lastName'].trim(),
      email: o['email'].toLowerCase(),
      mobile: o['mobile'],
      ...(typeof dob === 'string' ? { dateOfBirth: dob } : {}),
    };
  }

  private async open(v: OpenSpec, key: string): Promise<OpenedMemberAccount> {
    const dataMac = this.mac('data', v.firstName, v.lastName, v.email, v.mobile, v.dateOfBirth ?? '');
    const inputMac = this.mac('open', v.subjectId, v.chapter, dataMac);
    const keyK = `perdiem:key:${key}`;
    const subjectMac = this.mac('subject', v.chapter, v.subjectId);
    const subjectK = `perdiem:subject:${subjectMac}`;
    const mobileK = this.mobileKey(v.chapter, v.mobile);

    const bound = await this.ledger.get(keyK);
    if (bound && bound.body !== inputMac) return fail('IDEMPOTENCY_CONFLICT', 'The idempotency key was used with different input');
    const subject = await this.ledger.get(subjectK);
    let binding = subject?.result as Binding | undefined;
    // With the details it was bound with, the call's mobile is the bound one: an enrolment recorded with no claim gets one now (T-2050).
    if (binding && subject?.body === dataMac) await claimMobile(this.ledger, mobileK, subjectMac);
    if (!binding) {
      // The mobile is claimed BEFORE any request, and read back: the first enrolment to write it keeps it (T-2044), until staff release it.
      if ((await claimMobile(this.ledger, mobileK, subjectMac)) !== subjectMac) return fail('DUPLICATE_MOBILE', 'The mobile number belongs to another contact');
      const scope = this.scope(v.chapter);
      const { id: contactId, created } = await this.call(async () => {
        const c = await findOrCreateContact(scope, v);
        return { id: safe(c.id), created: c.created };
      }, { refusal: true });
      // Read after the contact is in hand (T-2051): once a mobile was released, the contact found with it may be another caller's. One this call created is the caller's (T-2068).
      if (!created && (await mobileState(this.ledger, mobileK)).released && !(await this.call(() => contactIsFor(scope, contactId, v)))) return fail('DUPLICATE_MOBILE', 'The mobile number belongs to another contact');
      if (!(await ownContact(this.ledger, this.contactKey(v.chapter, contactId), subjectMac))) return fail('DUPLICATE_MOBILE', 'The mobile number belongs to another contact');
      binding = { contactId };
      await this.ledger.put(subjectK, { body: dataMac, result: binding });
    }
    const result = await this.resolve(v.chapter, binding, subjectMac);
    if (!bound) await this.ledger.put(keyK, { body: inputMac, result: null });
    return result;
  }

  private mobileKey(chapter: string, mobile: string): string {
    return `perdiem:mobile:${this.mac('mobile', chapter, mobile)}`;
  }

  private contactKey(chapter: string, contactId: string): string {
    return `perdiem:contact:${chapter}:${contactId}`;
  }

  // ---- releaseMobile ------------------------------------------------------------------------------------------

  async releaseMobile(input: { subjectId: string; homeRef: string; mobile: string }): Promise<ReleaseMobileResult> {
    const { subjectId, homeRef, mobile } = input;
    const chapter = parseHomeRef(homeRef);
    if (!text(subjectId) || chapter === undefined || typeof mobile !== 'string' || !E164.test(mobile)) return fail('VALIDATION_FAILED', 'subjectId, homeRef and an E.164 mobile are required');
    const subjectMac = this.mac('subject', chapter, subjectId);
    const mobileK = this.mobileKey(chapter, mobile);
    const state = await mobileState(this.ledger, mobileK);
    if (state.holder !== subjectMac) return { released: false };
    const binding = (await this.ledger.get(`perdiem:subject:${subjectMac}`))?.result as Binding | undefined;
    if (await this.call(() => vendorHoldsMobile(this.scope(chapter), binding?.contactId, mobile))) return fail('DUPLICATE_MOBILE', 'The funding provider holds a contact with this mobile');
    return { released: await releaseTurn(this.ledger, mobileK, state.turn, subjectMac) };
  }

  /** The contact's and account's current state, creating the account when there is none yet. */
  private async resolve(chapter: string, binding: Binding, subjectMac: string): Promise<OpenedMemberAccount> {
    const accountK = `perdiem:account:${subjectMac}`;
    const ownerRef = perDiemRef('o', chapter, binding.contactId);
    const scope = this.scope(chapter);
    try {
      const contact = await this.call(() => this.c.get(chapterPath(chapter, `contacts/${binding.contactId}`)));
      if (!isRecord(contact.data)) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
      // The contact's own mobile is claimed too: a later call may carry other details, so it is the one known to be bound (T-2050).
      const held = contact.data['mobile'];
      if (typeof held === 'string' && E164.test(held)) await claimMobile(this.ledger, this.mobileKey(chapter, held), subjectMac);
      await ownContact(this.ledger, this.contactKey(chapter, binding.contactId), subjectMac);
      const status = low(contact.data['status']);
      if (status === 'failed') return { ownerRef, status: 'owner_rejected' };
      // An archived contact, or a status we do not know, takes no account: it is the vendor's trouble, not a state of ours.
      if (status !== 'active') return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
      let accountId = binding.accountId ?? ((await this.ledger.get(accountK))?.result as string | undefined);
      if (!accountId) {
        accountId = await this.call(async () => safe(await createAccount(scope, binding.contactId, { withDigitalCard: true })));
        // The vendor's create is keyed by the contact, so a concurrent call has the same id to write.
        await this.claim(accountK, { body: '', result: accountId });
      }
      const id = accountId;
      const view = await this.call(() => readAccount(scope, id));
      const cardId = view.status === 'open' ? await this.cardOn(chapter, id, binding.contactId).catch(() => undefined) : undefined;
      return { ownerRef, accountRef: perDiemRef('d', chapter, accountId), status: view.status, ...(cardId ? { cardRef: perDiemRef('k', chapter, cardId) } : {}) };
    } catch (e) {
      // An account we just made reading as another product is not an unknown ref of a caller's: it is the vendor.
      if (e instanceof MemberAccountError && e.code === 'UNKNOWN_ACCOUNT') return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
      throw e;
    }
  }

  /** The card of an account already open (T-2319): the same match as the open's, but a list that cannot be read to its end is an error. */
  async cardOf(accountRef: string, ownerRef: string): Promise<string | undefined> {
    const account = parsePerDiemRef('d', accountRef);
    const owner = parsePerDiemRef('o', ownerRef);
    if (!account || !owner || owner.chapterId !== account.chapterId) return fail('UNKNOWN_ACCOUNT', 'Unknown account');
    if ((await this.account(accountRef)).status !== 'open') return undefined;
    const cardId = await this.call(() => this.cardOn(account.chapterId, account.id, owner.id));
    return cardId ? perDiemRef('k', account.chapterId, cardId) : undefined;
  }

  /** The id of the ONE digital card on the account (see the header). Throws when the list fails or is cut short; the open answers without a card then. */
  private async cardOn(chapter: string, accountId: string, contactId: string): Promise<string | undefined> {
    // By id: a list that shifts between two pages can show one card twice.
    const ids = new Set<string | undefined>();
    for await (const c of this.c.list(chapterPath(chapter, 'cards'), { 'filter[depositProduct][]': 'perdiem' }, 100, CARD_BOUND)) {
      if (!isRecord(c) || low(c['depositProduct']) !== 'perdiem' || low(c['type']) !== 'digital' || idOf(c['accountId']) !== accountId) continue;
      if (c['contactId'] !== undefined && c['contactId'] !== null && idOf(c['contactId']) !== contactId) continue;
      ids.add(idOf(c['cardId']));
    }
    return ids.size === 1 ? [...ids][0] : undefined;
  }

  // ---- account ------------------------------------------------------------------------------------------------

  async account(accountRef: string): Promise<MemberAccountView> {
    const r = parsePerDiemRef('d', accountRef);
    if (!r) return fail('UNKNOWN_ACCOUNT', 'Unknown account');
    return this.call(() => readAccount(this.scope(r.chapterId), r.id), { missing: 'UNKNOWN_ACCOUNT' });
  }

  // ---- move ---------------------------------------------------------------------------------------------------

  async move(input: MoveInput, idempotencyKey: string): Promise<MoveResult> {
    const v = this.validateMove(input, idempotencyKey);
    return this.locked(`move:${idempotencyKey}`, () => this.moveOnce(v, idempotencyKey));
  }

  /** Everything that needs no request: key, amount, memo, shape, refs, in that order. Nothing here claims a key. */
  private validateMove(input: MoveInput, key: string): MoveSpec {
    const i = (isRecord(input) ? input : {}) as Partial<Record<keyof MoveInput, unknown>>;
    this.requireKey(key);
    const amount = i.amount as Partial<Money> | null | undefined;
    if (typeof amount !== 'object' || amount === null || typeof amount.minor !== 'bigint' || amount.currency !== 'USD') return fail('VALIDATION_FAILED', 'amount must be USD Money');
    if (amount.minor <= 0n || amount.minor > SAFE) return fail('VALIDATION_FAILED', 'amount must be above zero and within the safe cent range');
    if (typeof i.memo !== 'string' || i.memo === '' || i.memo.length > MAX.memo) return fail('VALIDATION_FAILED', 'memo must be text of 1 to 80 characters');
    const from = this.side(i.fromRef);
    const to = this.side(i.toRef);
    const homes = [from, to].filter((s): s is { home: string } => s !== undefined && 'home' in s);
    const accounts = [from, to].filter((s): s is { chapter: string; account: string } => s !== undefined && 'account' in s);
    if (homes.length === 2 || accounts.length === 2) return fail('VALIDATION_FAILED', 'A move has exactly one home side');
    // One home and a malformed ref, or no home at all, or an account of another chapter than the home: the account is unknown to this home.
    const home = homes[0];
    const acct = accounts[0];
    if (!home || !acct || acct.chapter !== home.home) return fail('UNKNOWN_ACCOUNT', 'Unknown account');
    return { chapter: home.home, accountId: acct.account, toAccount: from !== undefined && 'home' in from, minor: amount.minor, memo: i.memo, fromRef: i.fromRef as string, toRef: i.toRef as string };
  }

  private side(ref: unknown): Side | undefined {
    const home = parseHomeRef(ref);
    if (home !== undefined) return { home };
    const a = parsePerDiemRef('d', ref);
    return a ? { chapter: a.chapterId, account: a.id } : undefined;
  }

  private async moveOnce(v: MoveSpec, key: string): Promise<MoveResult> {
    const inputMac = this.mac('move', v.fromRef, v.toRef, v.minor.toString(), v.memo);
    const stateK = `perdiem:move:${key}`;
    const stored = await this.ledger.get(stateK);
    if (stored && stored.body !== inputMac) return fail('IDEMPOTENCY_CONFLICT', 'The idempotency key was used with different input');
    let state = stored?.result as MoveState | undefined;
    if (state) {
      const done = await this.settled(key, state);
      if (done) return this.answer(v.chapter, done);
    }

    // The account is read BEFORE the key is claimed: an unknown one, or one that is not a per-diem (a wallet), moves nothing and binds nothing.
    if (!state) await this.call(() => readAccount(this.scope(v.chapter), v.accountId), { missing: 'UNKNOWN_ACCOUNT' });
    const checking = await this.checking(v.chapter);
    // False once another call turns out to have claimed the key since it was looked at.
    let mine = true;
    if (!state) {
      // The first writer's record stands: its start time bounds every later read-back.
      mine = await this.claim(stateK, { body: inputMac, result: { at: this.now().toISOString(), counted: true } satisfies MoveState });
      const written = await this.ledger.get(stateK);
      if (written?.body !== inputMac) return fail('IDEMPOTENCY_CONFLICT', 'The idempotency key was used with different input');
      state = written.result as MoveState;
      // Another call claimed the key since it was looked at, and may have finished it.
      const done = mine ? undefined : await this.settled(key, state);
      if (done) return this.answer(v.chapter, done);
    }
    const s = state;
    const ctx = { key, body: inputMac, chapter: v.chapter, checking, account: v.accountId, toAccount: v.toAccount, minor: v.minor, memo: v.memo };

    // A key that got further than the start: read its payment by id, or read back an unknown outcome before anything is sent again.
    const paymentId = (await this.paymentOn('payment', key)) ?? s.paymentId ?? (await this.paymentOn('found', key));
    if (paymentId) return this.conclude(ctx, await this.readPayment(v.chapter, paymentId));
    if (stored || !mine) {
      const hit = await this.readBack(ctx, s.at);
      if (hit) return this.found(ctx, hit);
    }
    return this.post(ctx, s);
  }

  // ---- what was learnt after a key was claimed ----------------------------------------------------------------

  /** The final answer written for a key, `sent` before any rejection. */
  private async recorded(key: string): Promise<Final | undefined> {
    const read = async (status: Final['status']) => (await this.ledger.get(finalKey(status, key)))?.result as Final | undefined;
    return (await read('sent')) ?? (await read('rejected'));
  }

  /** The key's final answer, if it has one: written for it, held in its claim entry, or the refusal that closed it. */
  private async settled(key: string, s: MoveState): Promise<Final | undefined> {
    return (await this.recorded(key)) ?? s.final ?? (await this.sends(key)).final;
  }

  private async paymentOn(from: 'payment' | 'found', key: string): Promise<string | undefined> {
    return ((await this.ledger.get(paymentKey(from, key)))?.result as { paymentId: string } | undefined)?.paymentId;
  }

  /** Remembers the key's payment id, once for each way of learning it. */
  private async notePayment(ctx: MoveCtx, from: 'payment' | 'found', paymentId: string): Promise<void> {
    await this.claim(paymentKey(from, ctx.key), { body: ctx.body, result: { paymentId } });
  }

  // ---- the requests made under a key --------------------------------------------------------------------------

  /** Insert if absent; a ledger without the atomic form reads, then writes. */
  private async claim(k: string, entry: { body: string; result: unknown }): Promise<boolean> {
    if (this.ledger.putIfAbsent) return this.ledger.putIfAbsent(k, entry);
    if (await this.ledger.get(k)) return false;
    await this.ledger.put(k, entry);
    return true;
  }

  /** How many send entries the key has (they are numbered without a gap), and the refusal that closed it, if one has. */
  private async sends(key: string): Promise<{ count: number; final?: Final }> {
    const taken = async (n: number): Promise<boolean> => (await this.ledger.get(sendKey(key, n))) !== undefined;
    if (!(await taken(0))) return { count: 0 };
    // A key asked again and again has many: find the first free number by doubling, then halving.
    let low = 0;
    let high = 1;
    while (await taken(high)) {
      low = high;
      high *= 2;
    }
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if (await taken(mid)) low = mid;
      else high = mid;
    }
    const last = (await this.ledger.get(sendKey(key, low)))?.result as Send;
    return { count: high, ...(last.final ? { final: last.final } : {}) };
  }

  /** Counts a request before it is sent. A closed key takes no more: its refusal is answered instead. */
  private async countSend(key: string, body: string): Promise<SendSlot | { final: Final }> {
    for (;;) {
      const { count, final } = await this.sends(key);
      if (final) return { final };
      const at = this.now().toISOString();
      if (await this.claim(sendKey(key, count), { body, result: { at } satisfies Send })) return { key, body, n: count, at };
    }
  }

  /** The request is known to book nothing: it is not waited for. */
  private answered(slot: SendSlot): Promise<void> {
    return this.ledger.put(answeredKey(slot.key, slot.n), { body: slot.body, result: null });
  }

  /** The vendor has seen this key: kept for good, before the request that learnt it counts as answered. */
  private keyUsed(slot: SendSlot): Promise<void> {
    return this.ledger.put(usedKey(slot.key), { body: slot.body, result: null });
  }

  /** When the key was first asked of the vendor, if it has been: a record with no count stands for a request of its own age. */
  private async firstRequestAt(key: string, s: MoveState): Promise<string | undefined> {
    if (!s.counted) return s.at;
    return ((await this.ledger.get(sendKey(key, 0)))?.result as Send | undefined)?.at;
  }

  /** True unless `at` is a time less than `RESEND_LIMIT_MS` ago (an unreadable time is not). */
  private pastResend(at: string): boolean {
    return !(this.now().getTime() - Date.parse(at) < RESEND_LIMIT_MS);
  }

  /** True unless `at` is a time at least `LATE_REQUEST_MS` ago (an unreadable time is not). */
  private recent(at: string): boolean {
    return !(this.now().getTime() - Date.parse(at) >= LATE_REQUEST_MS);
  }

  /** Whether a request sent before this one may still land. */
  private async earlierMayLand(slot: SendSlot, s: MoveState): Promise<boolean> {
    // Requests with no count are older than the first counted one, so both ages are waited for.
    if (!s.counted) {
      const first = (await this.ledger.get(sendKey(slot.key, 0)))?.result as Send;
      if (this.recent(s.at) || this.recent(first.at)) return true;
    }
    for (let n = slot.n - 1; n >= 0; n--) {
      const earlier = (await this.ledger.get(sendKey(slot.key, n)))?.result as Send;
      // Entries are made in time order: nothing before an old one is recent.
      if (!this.recent(earlier.at)) return false;
      if (!(await this.ledger.get(answeredKey(slot.key, n)))) return true;
    }
    return false;
  }

  /** The vendor refused this request and holds no payment for it: the answer for the key only if nothing earlier can still pay. */
  private async refused(ctx: MoveCtx, slot: SendSlot, reason: MoveRejection, s: MoveState): Promise<MoveResult> {
    const first = slot.n === 0 && s.counted === true;
    // Asked before the list is read, so a request that stops counting in between is still seen by the read; and before the used mark,
    // which is written before its request counts as answered.
    const open = first ? false : await this.earlierMayLand(slot, s);
    // A first request has no earlier one to have marked the key, and a later one stops the closing step below.
    if (!first) {
      const used = (await this.ledger.get(usedKey(slot.key))) !== undefined;
      const hit = await this.readBack(ctx, s.at);
      if (hit) return this.found(ctx, hit);
      if (open || used) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
    }
    const final: Final = { status: 'rejected', reason };
    // Taking the next number closes the key; if it is taken, a later request is on its way.
    if (!(await this.claim(sendKey(slot.key, slot.n + 1), { body: slot.body, result: { at: this.now().toISOString(), final } satisfies Send }))) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
    return this.finish(ctx, final);
  }

  /** The chapter's open checking account, found once per chapter (a chapter with none is PROVIDER_UNAVAILABLE). */
  private async checking(chapter: string): Promise<string> {
    const have = this.checkingIds.get(chapter);
    if (have) return have;
    const found = await this.call(() => checkingAccountId(this.c, chapter), { missing: 'UNKNOWN_ACCOUNT' });
    const id = found === undefined ? undefined : safe(found);
    if (!id) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
    this.checkingIds.set(chapter, id);
    return id;
  }

  /** The one write, and what its answer is. Where it fails decides whether the outcome is known. */
  private async post(ctx: MoveCtx, s: MoveState): Promise<MoveResult> {
    const { key, body } = ctx;
    // An old key is only read (the read-back before this found nothing): it is left for the caller's stuck handling.
    const first = await this.firstRequestAt(key, s);
    if (first !== undefined && this.pastResend(first)) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
    const slot = await this.countSend(key, body);
    if ('final' in slot) return this.answer(ctx.chapter, (await this.recorded(key)) ?? slot.final);
    // Looked at again just before sending. On either refusal below nothing has been sent, so the request is certainly answered.
    const closed = (await this.sends(key)).final;
    if (closed) {
      await this.answered(slot);
      return this.answer(ctx.chapter, (await this.recorded(key)) ?? closed);
    }
    // Last, with nothing awaited between this and the send.
    if (!(this.now().getTime() - Date.parse(slot.at) < SEND_WITHIN_MS) || this.pastResend(first ?? slot.at)) {
      await this.answered(slot);
      return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
    }
    let answer: BookAnswer | undefined;
    try {
      answer = (await postBookPayments(this.c, ctx.chapter, [this.item(ctx, key)])).get(0);
    } catch (e) {
      // Looked at first, whatever the status: the vendor may say the key was used in any refusal.
      const used = e instanceof CrowdedApiError && (e.status === 409 || KEY_USED.has(words(e.code)));
      if (used) await this.keyUsed(slot);
      // A request that provably never left, or that the vendor refused whole before processing: nothing was booked by it.
      if (e instanceof CrowdedApiError && (e.status === 429 || e.isAuth || e.status === 400 || e.status === 422 || e.isMissing)) {
        await this.answered(slot);
        if (!used) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
      }
      // Anything else after the write may have landed (a timeout, a 5xx, a reset connection, a body we cannot read): read it back.
      return this.unknown(ctx, s);
    }
    if (!answer) return this.unknown(ctx, s);
    if (answer.status === 'failed') {
      const used = KEY_USED.has(words(answer.errorCode)) || KEY_USED.has(words(answer.reasonCode));
      if (used) await this.keyUsed(slot);
      await this.answered(slot);
      if (used) return this.unknown(ctx, s);
      const reason = reasonOf(answer.errorCode ?? answer.reasonCode);
      if (reason) return this.refused(ctx, slot, reason, s);
      // The vendor does not know the account (it was read a moment ago) or says something we do not map: never guessed.
      return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
    }
    if (answer.status !== 'success' || !answer.paymentId) return this.unknown(ctx, s);
    const paymentId = safe(answer.paymentId);
    const status = low(answer.paymentStatus);
    if (status === 'sent') return this.finish(ctx, { status: 'sent', paymentId });
    await this.notePayment(ctx, 'payment', paymentId);
    if (status === 'rejected') {
      const reason = reasonOf(answer.reasonCode ?? answer.errorCode);
      return reason ? this.finish(ctx, { status: 'rejected', reason }) : fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
    }
    return { paymentRef: perDiemRef('p', ctx.chapter, paymentId), status: 'pending' };
  }

  private item(ctx: MoveCtx, key: string) {
    return {
      sourceAccountId: ctx.toAccount ? ctx.checking : ctx.account,
      destinationAccountId: ctx.toAccount ? ctx.account : ctx.checking,
      amount: Number(ctx.minor),
      description: ctx.memo,
      idempotencyKey: bookWireKey('perdiem:move:', key),
    };
  }

  /** The outcome of a post is not known: read the payment back by its description. One hit is `pending`; anything else is unavailable. */
  private async unknown(ctx: MoveCtx, s: MoveState): Promise<MoveResult> {
    const hit = await this.readBack(ctx, s.at);
    return hit ? this.found(ctx, hit) : fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
  }

  /** A payment found by read-back is ours by match only: remember its id (the next call on the key reads it by id) and answer `pending`, or its rejection. */
  private async found(ctx: MoveCtx, row: BookRow): Promise<MoveResult> {
    await this.notePayment(ctx, 'found', row.id);
    if (FAILED_ROW.has(row.status)) return this.conclude(ctx, row);
    return { paymentRef: perDiemRef('p', ctx.chapter, row.id), status: 'pending' };
  }

  /** What a payment's row says, as an answer to the key: final when sent or rejected for a reason we know, else pending. */
  private async conclude(ctx: MoveCtx, row: BookRow): Promise<MoveResult> {
    if (row.status === 'sent') return this.finish(ctx, { status: 'sent', paymentId: row.id });
    if (FAILED_ROW.has(row.status)) {
      const reason = reasonOf(row.reasonCode);
      return reason ? this.finish(ctx, { status: 'rejected', reason }) : fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
    }
    return { paymentRef: perDiemRef('p', ctx.chapter, row.id), status: 'pending' };
  }

  /** Writes the final answer and answers what is on record for the key. */
  private async finish(ctx: MoveCtx, final: Final): Promise<MoveResult> {
    await this.claim(finalKey(final.status, ctx.key), { body: ctx.body, result: final });
    return this.answer(ctx.chapter, (await this.recorded(ctx.key)) ?? final);
  }

  private answer(chapter: string, f: Final): MoveResult {
    return f.status === 'sent' ? { paymentRef: perDiemRef('p', chapter, f.paymentId), status: 'sent' } : { status: 'rejected', reason: f.reason };
  }

  private async readPayment(chapter: string, paymentId: string): Promise<BookRow> {
    const row = await this.call(() => getBookPayment(this.c, chapter, paymentId));
    return row ?? fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
  }

  /**
   * The payment of this move among the chapter's book payments: the description as sent, this source and destination, this amount, created no
   * earlier than the key's start less the skew. Undefined when none (and the list was read whole). Two hits, or a list cut short with no hit, are
   * PROVIDER_UNAVAILABLE: a miss that proves nothing must not become a second post.
   */
  private async readBack(ctx: MoveCtx, since: string): Promise<BookRow | undefined> {
    const source = ctx.toAccount ? ctx.checking : ctx.account;
    const destination = ctx.toAccount ? ctx.account : ctx.checking;
    const lower = Date.parse(since) - SKEW_MS;
    return this.call(async () => {
      const hits: BookRow[] = [];
      const state = { truncated: false };
      for await (const row of listBookPayments(this.c, ctx.chapter, { maxPages: READBACK_MAX_PAGES, state })) {
        // The order is the vendor's, not ours to rely on: an old row is skipped, never the end of the walk.
        if (row.description !== ctx.memo || row.sourceAccountId !== source || row.destinationAccountId !== destination) continue;
        if (fromCents(row.amount).minor !== ctx.minor) continue;
        const at = typeof row.createdAt === 'string' ? Date.parse(row.createdAt) : Number.NaN;
        if (Number.isNaN(at) || at < lower) continue;
        hits.push({ ...row, id: safe(row.id) });
      }
      if (hits.length > 1 || (state.truncated && hits.length === 0)) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
      return hits[0];
    });
  }

  // ---- moveStatus ---------------------------------------------------------------------------------------------

  async moveStatus(paymentRef: string): Promise<MoveStatusView> {
    const r = parsePerDiemRef('p', paymentRef);
    if (!r) return fail('UNKNOWN_ACCOUNT', 'Unknown payment');
    const row = await this.call(() => getBookPayment(this.c, r.chapterId, r.id), { missing: 'UNKNOWN_ACCOUNT' });
    if (!row) return fail('UNKNOWN_ACCOUNT', 'Unknown payment');
    // A payment of this port has the chapter's checking account on one side and a per-diem on the other (not a wallet credit, not a transfer).
    const checking = await this.checking(r.chapterId);
    const other = row.sourceAccountId === checking ? row.destinationAccountId : row.destinationAccountId === checking ? row.sourceAccountId : undefined;
    if (other === undefined || other === checking || !/^[A-Za-z0-9_-]{1,64}$/.test(other)) return fail('UNKNOWN_ACCOUNT', 'Unknown payment');
    await this.call(() => readAccount(this.scope(r.chapterId), other), { missing: 'UNKNOWN_ACCOUNT' });
    if (row.status === 'sent') return { status: 'sent' };
    if (FAILED_ROW.has(row.status)) {
      const reason = reasonOf(row.reasonCode);
      return { status: 'rejected', ...(reason ? { reason } : {}) };
    }
    return { status: 'pending' };
  }

  // ---- transactions -------------------------------------------------------------------------------------------

  async *transactions(input: { accountRef: string; from: string; to: string }): AsyncGenerator<MemberAccountTransaction> {
    const r = parsePerDiemRef('d', input?.accountRef);
    if (!r) return fail('UNKNOWN_ACCOUNT', 'Unknown account');
    const from = typeof input.from === 'string' ? Date.parse(input.from) : Number.NaN;
    const to = typeof input.to === 'string' ? Date.parse(input.to) : Number.NaN;
    if (Number.isNaN(from) || Number.isNaN(to)) return fail('VALIDATION_FAILED', 'from and to must be ISO instants');
    await this.call(() => readAccount(this.scope(r.chapterId), r.id), { missing: 'UNKNOWN_ACCOUNT' });
    // Buffered whole: an outage on a later page throws before anything is yielded (no partial list).
    const rows = await this.call(async () => {
      const out: { at: number; row: MemberAccountTransaction }[] = [];
      const seen = new Set<string>();
      const feed = this.c.list(chapterPath(r.chapterId, `accounts/${r.id}/transactions`), { 'filter[createdAt][min]': new Date(from).toISOString(), 'filter[createdAt][max]': new Date(to).toISOString() });
      for await (const raw of feed) {
        const t = this.toTransaction(r.chapterId, raw);
        const at = Date.parse(t.postedAt);
        // The vendor's max is inclusive and our `to` is not; its min we repeat, as a guard.
        if (at < from || at >= to || seen.has(t.transactionRef)) continue;
        if (out.length >= MAX_ROWS) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
        seen.add(t.transactionRef);
        out.push({ at, row: t });
      }
      // Newest last. The sort is stable, so rows of one instant keep the vendor's order.
      return out.sort((a, b) => a.at - b.at).map((x) => x.row);
    });
    yield* rows;
  }

  private toTransaction(chapter: string, row: unknown): MemberAccountTransaction {
    if (!isRecord(row)) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
    const id = idOf(row['id']);
    const direction = low(row['direction']);
    const created = typeof row['createdAt'] === 'string' ? new Date(row['createdAt']) : undefined;
    if (id === undefined || (direction !== 'credit' && direction !== 'debit') || !created || Number.isNaN(created.getTime())) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
    const amount = fromCents(row['amount']);
    if (amount.minor <= 0n) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
    // The two events of one book payment (one per account) share a `transactionId`: the payment's id (UNCONFIRMED, ADR-019).
    const payment = idOf(row['transactionId']);
    return {
      transactionRef: `t:${chapter}:${id}`,
      ...(payment !== undefined ? { paymentRef: perDiemRef('p', chapter, payment) } : {}),
      kind: direction,
      amount,
      postedAt: created.toISOString(),
      // The vendor's text: untrusted, passed through as data only.
      memo: rowText(row),
    };
  }
}

/** A vendor id as a string that is a safe path segment, or undefined (a string or a number; anything else is not an id). */
/**
 * A vendor id on its way into a ref, a path or the ledger: it must be a safe path segment (`[A-Za-z0-9_-]{1,64}`, as every ref part is), or the
 * answer is refused as unknown. Ids come from the vendor, so a `..` or a `/` in one never reaches a URL.
 */
function safe(id: string): string {
  return idOf(id) ?? fail('UNKNOWN_ACCOUNT', 'Unknown account');
}

function idOf(v: unknown): string | undefined {
  const s = typeof v === 'string' ? v : typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : undefined;
  return s !== undefined && /^[A-Za-z0-9_-]{1,64}$/.test(s) ? s : undefined;
}
