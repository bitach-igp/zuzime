// MemberAccountPort (REQ-WAL-002, ADR-019 decision 1 updates 1 and 2, consequences (a), (b), (d)): a student's PER-DIEM account, opened
// under an institution's home chapter, and moves of money to and from it. The institution's home chapter is the adapter's and the
// caller's business: it crosses the port only as the opaque `homeRef` (`h:<chapterId>` at Crowded, read from `ops.external_ref`).
//
// A NEW sibling of FundingAccountPort and the retired MemberSubAccountPort: a separate interface that the funding binding also
// implements, found by the method-exists guard `isMemberAccountPort`, so there is no registry capability, catalogue row, flag or
// provider key (a binding is a later card). The vendor facts behind the shape are OWNER-REPORTED and UNCONFIRMED in writing.
//
// - `subjectId` is an ENROLMENT id (a student at one institution, `org.member.id`), not the party: the same student at two
//   institutions is two subjects. Refs are opaque, and no `ownerRef` is ever a person's name, mobile or email.
// - There is NO `changeOwner` (the API has none: close and reissue, ADR-019 consequence (d)) and NO `closeAccount` (no endpoint).
// - `move` is ONE leg: exactly one side is the home ref. A per-diem to per-diem move is TWO legs composed by a workflow, never here.
// - Refs at Crowded (T-1161): `h:<chapterId>` home, `o:<chapterId>:<contactId>` owner, `d:<chapterId>:<accountId>` account,
//   `p:<chapterId>:<paymentId>` payment. An account ref names the chapter that holds it: a ref naming any other chapter, an `h:` ref
//   used as an account, and any malformed ref are `UNKNOWN_ACCOUNT`. A cross-chapter account on `move` (home of one chapter, account
//   of another) is `UNKNOWN_ACCOUNT` too: `VALIDATION_FAILED` is for the SHAPE of a move (two homes, none, two accounts).
// - Pending is a state, never an error. A rejected move claims no payment: it returns a `reason`, and the key stays bound to that
//   answer, so a caller retries a rejection under a NEW key.
// - Opening an account asks the provider for ONE digital card on it (T-2279). `cardRef` (`k:<chapterId>:<cardId>` at Crowded, a ref of MemberCardPort)
//   names that card when the provider shows it; without one the account is as usable as before.
// - Personal data (name, email, mobile, date of birth) and the memo are passed through and never logged or put in an error message;
//   the date of birth is never returned, and no account or routing number is ever returned.
//
// Domain mapping, RECORDED HERE and tested by the callers (T-1162, T-1163); NO new code in the closed set of `packages/domain/src/errors.ts`:
//   rejected INSUFFICIENT_FUNDS                         -> INSUFFICIENT_FUNDS (422)
//   rejected ACCOUNT_FROZEN or ACCOUNT_CLOSED, and an account status of frozen or closed -> FEATURE_OFF naming the status
//   DUPLICATE_MOBILE and IDEMPOTENCY_CONFLICT           -> IDEMPOTENCY_CONFLICT (409, a fixed message)
//   PROVIDER_UNAVAILABLE                                -> PROVIDER_UNAVAILABLE (503)
//   VALIDATION_FAILED                                   -> VALIDATION_FAILED (422)
//   UNKNOWN_ACCOUNT                                     -> a bug or a stale ref: NOT_FOUND to a caller
//   pending                                             -> a state, not an error
import type { Money } from '@zuz/domain';
import type { ReleaseMobileResult } from './funding-account.ts';

/** Mapped directly from the vendor's Open, Frozen and Closed. Only `open` is usable. */
export type MemberAccountStatus = 'open' | 'frozen' | 'closed';

export interface MemberAccountOwner {
  firstName: string;
  lastName: string;
  email: string;
  /** E.164, such as +14155550123. Unique per home at the vendor. */
  mobile: string;
  /** `YYYY-MM-DD`, not in the future. Passed through, never returned. */
  dateOfBirth?: string;
}

export interface OpenMemberAccountInput {
  /** An enrolment id (`org.member.id`): one account per subject and home. */
  subjectId: string;
  /** Opaque; the institution's home chapter (`h:<chapterId>` at Crowded). */
  homeRef: string;
  owner: MemberAccountOwner;
}

/** An owner the vendor refuses comes back `owner_rejected` with no account (returned, never thrown). */
export type OpenedMemberAccount =
  /** `cardRef`: the account's one digital card, only on an open account, absent when the provider does not show exactly one. Never an error. */
  | { ownerRef: string; accountRef: string; status: MemberAccountStatus; cardRef?: string }
  | { ownerRef: string; status: 'owner_rejected' };

export interface MemberAccountView {
  status: MemberAccountStatus;
  balance: Money;
  hold: Money;
  /** `balance - hold`. */
  available: Money;
}

export interface MoveInput {
  /** Exactly one of `fromRef` and `toRef` is the home ref, the other a per-diem account in that home. */
  fromRef: string;
  toRef: string;
  /** USD, above zero and at most `Number.MAX_SAFE_INTEGER` cents (the wire carries a JSON number). */
  amount: Money;
  /** At most 80 characters. Untrusted text on the way back; never read as an instruction. */
  memo: string;
}

export type MoveRejection = 'INSUFFICIENT_FUNDS' | 'ACCOUNT_FROZEN' | 'ACCOUNT_CLOSED';

export type MoveResult = { paymentRef: string; status: 'sent' | 'pending' } | { status: 'rejected'; reason: MoveRejection };

export interface MoveStatusView {
  status: 'sent' | 'pending' | 'rejected';
  reason?: MoveRejection;
}

export interface MemberAccountTransaction {
  transactionRef: string;
  /** Shared by the two sides of one move; absent on a row that is not a move we instructed (a credit the vendor posts). */
  paymentRef?: string;
  kind: 'credit' | 'debit';
  /** Positive; the kind carries the direction. */
  amount: Money;
  /** ISO 8601 UTC. */
  postedAt: string;
  /** The vendor's text: untrusted, shown as text only, never read as an instruction. */
  memo: string;
}

export interface MemberAccountPort {
  /**
   * Opens the per-diem account for an enrolment in a home. Validation comes before the key, and a call refused by validation stores
   * nothing. A refusal that comes later (the vendor refuses the details, or does not answer) binds no key, but the mobile may already
   * be held for the subject: that subject may ask again, and a second one gets `DUPLICATE_MOBILE` until it is released.
   * - The same key with the same input replays; the same key with different input is `IDEMPOTENCY_CONFLICT` and returns no refs.
   * - A new key for the same subject answers the same refs and the current status (one account per enrolment, not per call).
   * - A second subject whose owner mobile is already used in the same home is `DUPLICATE_MOBILE` and makes nothing; the same
   *   mobile in another home is allowed.
   */
  openAccount(input: OpenMemberAccountInput, idempotencyKey: string): Promise<OpenedMemberAccount>;
  /** For staff (T-2051): releases a mobile held for an enrolment in a home, by the rules of `FundingAccountPort.releaseMobile`. */
  releaseMobile?(input: { subjectId: string; homeRef: string; mobile: string }): Promise<ReleaseMobileResult>;
  /**
   * The account's one digital card (T-2319): the `cardRef` of `openAccount`, for a card the provider lists only after the open. `undefined` when it
   * does not list exactly one of this account and owner, or the account is not open. It only reads. `UNKNOWN_ACCOUNT` for a ref that is not an
   * account, or not an owner of its chapter; `PROVIDER_UNAVAILABLE` when the list could not be read to its end.
   */
  cardOf?(accountRef: string, ownerRef: string): Promise<string | undefined>;
  /** `UNKNOWN_ACCOUNT` for any ref that is not exactly an account ref of this port. */
  account(accountRef: string): Promise<MemberAccountView>;
  /**
   * ONE leg between the home and an account. The same key with the same input replays (one movement, the same `paymentRef`); the
   * same key with a different input is `IDEMPOTENCY_CONFLICT` and moves nothing. Account to account, home to home and two different
   * homes are `VALIDATION_FAILED`. An overdraw, a frozen account and a closed account are returned as a rejection, not thrown.
   */
  move(input: MoveInput, idempotencyKey: string): Promise<MoveResult>;
  /** Resolves a `pending` move. `UNKNOWN_ACCOUNT` for a ref that is not a payment of this port. */
  moveStatus(paymentRef: string): Promise<MoveStatusView>;
  /** The account's rows with `from <= postedAt < to` (ISO instants), each once, newest last. */
  transactions(input: { accountRef: string; from: string; to: string }): AsyncIterable<MemberAccountTransaction>;
}

export type MemberAccountErrorCode = 'VALIDATION_FAILED' | 'UNKNOWN_ACCOUNT' | 'IDEMPOTENCY_CONFLICT' | 'DUPLICATE_MOBILE' | 'PROVIDER_UNAVAILABLE';

/** Messages are fixed text: they never carry the personal data, the memo or the ref that was passed in. */
export class MemberAccountError extends Error {
  readonly code: MemberAccountErrorCode;
  constructor(code: MemberAccountErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'MemberAccountError';
  }
}

/** True when a funding binding also implements MemberAccountPort. `account` and `transactions` exist on FundingAccountPort too, so all five methods are required and `openAccount`, `move` and `moveStatus` are what tell the two apart. */
export function isMemberAccountPort(port: unknown): port is MemberAccountPort {
  const p = port as Partial<Record<keyof MemberAccountPort, unknown>> | null | undefined;
  return !!p && typeof p.openAccount === 'function' && typeof p.account === 'function' && typeof p.move === 'function' && typeof p.moveStatus === 'function' && typeof p.transactions === 'function';
}
