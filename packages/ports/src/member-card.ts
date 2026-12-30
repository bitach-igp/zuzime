// MemberCardPort (REQ-CRD-003, ADR-019 decision 4 and consequence (c)): the actions Crowded gives on a member's PER-DIEM debit card:
// freeze, unfreeze, close, report lost and report stolen, and a read of the card's status. Freeze is the ONLY spend control the bank
// offers (no per-card limit, merchant block, PIN or activation endpoint), so it must be reliable and replay-safe. ISSUING a card is not
// here: it waits on T-1147 (digital at account open, KYC for a non-US cardholder, Apple Pay and Google Pay in Israel).
//
// A SEPARATE sibling of MemberAccountPort (T-1159 holds no card action), found by the method-exists guard `isMemberCardPort`: no
// registry capability, catalogue row, flag or provider key (a binding is a later card). It matches none of the guards ADR-019 retired
// (`isFundingAccountPort`, `isMemberSubAccountPort`, `isMirrorPort`), and its method names are its own.
//
// - A card ref is opaque to callers. At Crowded (T-1169) it is `k:<chapterId>:<cardId>`, every part `[A-Za-z0-9_-]{1,64}`: a malformed
//   ref, a ref naming a chapter that does not hold the card and a card that is not a per-diem card are all `UNKNOWN_CARD`, and a
//   malformed ref never reaches the vendor.
// - The answer is `{ status }` and nothing else. No card number, expiry, CVC or last four digits is read, returned, stored or logged
//   (the vendor shows the details in its own iframe, T-1147). Errors carry FIXED text: never the ref, a key or anything the vendor said.
// - Irreversible means irreversible. `close`, `reportLost` and `reportStolen` end the card. The same action again answers the current
//   state (no error, no second vendor call); ANY other action on a card that has ended is `ILLEGAL_TRANSITION` and changes nothing, so
//   an irreversible action is never sent twice with a different intent (a lost card is never "closed", a closed one never "stolen").
//   The table is `cardTransition` below; the contract suite states it again independently.
// - Keys: `(cardRef, key)`. The same key and input replays the answer the key gave, with no vendor call; the same key with different
//   input (another action or another card) is `IDEMPOTENCY_CONFLICT` and sends nothing; two concurrent calls with one key make one
//   vendor call. A refusal (`UNKNOWN_CARD`, `ILLEGAL_TRANSITION`, `PROVIDER_UNAVAILABLE`, `VALIDATION_FAILED`) binds no key. A replay
//   answers what the key answered, not the live state: a caller that wants the live state calls `cardStatus`. Order of checks: the
//   key's length (`VALIDATION_FAILED`), then the ref (`UNKNOWN_CARD`), then the key's binding, then the card.
// - Nothing is retried here (retries belong to the workflow). After an outcome we cannot tell (a transport error, a 5xx, a 429) the
//   call is `PROVIDER_UNAVAILABLE`; calling again with the SAME key reads the card first, so a vendor action that did land is answered,
//   never sent a second time.
//
// Domain mapping, RECORDED HERE (`MEMBER_CARD_DOMAIN_CODE`) and used by the callers; NO new code in the closed set of
// `packages/domain/src/errors.ts` (ADR-019: the port's refusals reuse the existing set):
//   UNKNOWN_CARD           -> NOT_FOUND (404)
//   ILLEGAL_TRANSITION     -> IDEMPOTENCY_CONFLICT (409, a fixed message: a state conflict)
//   IDEMPOTENCY_CONFLICT   -> IDEMPOTENCY_CONFLICT (409, a fixed message)
//   VALIDATION_FAILED      -> VALIDATION_FAILED (422)
//   PROVIDER_UNAVAILABLE   -> PROVIDER_UNAVAILABLE (503)
//
// `authorizations` (T-1445, REQ-CRD-005, ADR-019 consequence (c) option (ii)) is a READ of a card's authorizations in a time window: status,
// amount, MCC, recurring and times, and NOTHING else. The merchant's name and location are untrusted text and more data than is needed, and the
// decline reason is not needed either, so none of them is returned (nor read by an adapter). `from <= createdAt < to`, oldest first, each once
// (a list that cannot promise that fails whole, never half). A malformed, foreign or non-per-diem card ref is `UNKNOWN_CARD` and a window that is
// not two ISO-8601 instants with `from <= to` is `VALIDATION_FAILED`, both before any vendor call, and both when the list is first read (it is an
// async iterable). An amount of zero is allowed (a $0 card-verification authorization exists). Nothing calls it until T-1446 (dormant).
//
// `detailsToken` (T-2280, REQ-CRD-002) is a SEPARATE port, `MemberCardDetailsPort`, held by the same object and found by its own guard, so a card
// binding without it still freezes and reads. It answers a short-lived token for the bank partner's own card component and the instant it expires.
// The token is a secret: a caller hands it to the card's owner and never stores or logs it. No card data comes with it.
import type { ErrorCode, Money } from '@zuz/domain';

/** Crowded's Active, Frozen, ClosedByCustomer, Lost and Stolen. Only `active` can spend; `closed`, `lost` and `stolen` are final. */
export type MemberCardStatus = 'active' | 'frozen' | 'closed' | 'lost' | 'stolen';

export type MemberCardAction = 'freeze' | 'unfreeze' | 'close' | 'lost' | 'stolen';

/** Every answer: the card's status and nothing else. */
export interface MemberCardResult {
  status: MemberCardStatus;
}

/** Crowded's Authorized, Completed, Canceled and Declined. An authorization that is not one of these fails the read. */
export type MemberCardAuthorizationStatus = 'authorized' | 'completed' | 'canceled' | 'declined';

/** One authorization on a card. No merchant name, location or decline reason: see the header. `amount` is the held amount now, in USD. */
export interface MemberCardAuthorization {
  /** Opaque to callers; unique across cards. */
  authorizationRef: string;
  status: MemberCardAuthorizationStatus;
  amount: Money;
  /** The merchant category code, 4 digits, when the vendor gave one. */
  mcc?: string;
  recurring: boolean;
  /** ISO-8601 UTC instant the authorization was made (it does not move when the amount changes). */
  createdAt: string;
}

export interface MemberCardAuthorizationWindow {
  cardRef: string;
  /** ISO-8601 instant, inclusive. */
  from: string;
  /** ISO-8601 instant, exclusive. */
  to: string;
}

export interface MemberCardPort {
  /** Active to frozen. A frozen card answers `frozen`. A closed, lost or stolen card is `ILLEGAL_TRANSITION`. */
  freezeCard(cardRef: string, idempotencyKey: string): Promise<MemberCardResult>;
  /** Frozen to active. An active card answers `active`. A closed, lost or stolen card is `ILLEGAL_TRANSITION`. */
  unfreezeCard(cardRef: string, idempotencyKey: string): Promise<MemberCardResult>;
  /** Active or frozen to closed, for good. A closed card answers `closed`. A lost or stolen card is `ILLEGAL_TRANSITION`. */
  closeCard(cardRef: string, idempotencyKey: string): Promise<MemberCardResult>;
  /** Active or frozen to lost, for good. A lost card answers `lost`. A closed or stolen card is `ILLEGAL_TRANSITION`. */
  reportLost(cardRef: string, idempotencyKey: string): Promise<MemberCardResult>;
  /** Active or frozen to stolen, for good. A stolen card answers `stolen`. A closed or lost card is `ILLEGAL_TRANSITION`. */
  reportStolen(cardRef: string, idempotencyKey: string): Promise<MemberCardResult>;
  /** The card's live status. `UNKNOWN_CARD` for a ref that is not a card of this port. Takes no key. */
  cardStatus(cardRef: string): Promise<MemberCardResult>;
  /** The card's authorizations with `from <= createdAt < to`, oldest first, each once. Takes no key. Errors surface when the iterable is read. */
  authorizations(input: MemberCardAuthorizationWindow): AsyncIterable<MemberCardAuthorization>;
}

/** A short-lived token for the vendor's card component, and when it expires (ISO-8601 UTC). Never stored, never logged. */
export interface MemberCardDetailsToken {
  token: string;
  expiresAt: string;
}

export interface MemberCardDetailsPort {
  /**
   * A new token for an active or a frozen card; it ends the one given before. The token is the holder's, so `ownerRef` (the owner ref `MemberAccountPort`
   * answered when the account was opened) must name the contact that holds the card: any other card or owner is `UNKNOWN_CARD`. A closed, lost or stolen
   * card is `ILLEGAL_TRANSITION`. Takes no key: each call is a new token.
   */
  detailsToken(cardRef: string, ownerRef: string): Promise<MemberCardDetailsToken>;
}

export type MemberCardErrorCode = 'VALIDATION_FAILED' | 'UNKNOWN_CARD' | 'ILLEGAL_TRANSITION' | 'IDEMPOTENCY_CONFLICT' | 'PROVIDER_UNAVAILABLE';

/** Messages are fixed text: they never carry the ref that was passed in, a key, or the vendor's own words. */
export class MemberCardError extends Error {
  readonly code: MemberCardErrorCode;
  constructor(code: MemberCardErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'MemberCardError';
  }
}

/** The recorded domain mapping: a closed-set code each, none new. */
export const MEMBER_CARD_DOMAIN_CODE: Readonly<Record<MemberCardErrorCode, ErrorCode>> = Object.freeze({
  UNKNOWN_CARD: 'NOT_FOUND',
  ILLEGAL_TRANSITION: 'IDEMPOTENCY_CONFLICT',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  PROVIDER_UNAVAILABLE: 'PROVIDER_UNAVAILABLE',
});

const ENDS: Readonly<Record<'close' | 'lost' | 'stolen', MemberCardStatus>> = { close: 'closed', lost: 'lost', stolen: 'stolen' };

/**
 * The status an action leaves a card in, or `undefined` when the action is illegal on it (`ILLEGAL_TRANSITION`). One table for the
 * simulator and every adapter, so they cannot disagree:
 * - freeze: active or frozen -> frozen. unfreeze: frozen or active -> active.
 * - close, lost, stolen: active or frozen -> its own end; the SAME end again is a no-op; any other end is illegal.
 * - on a closed, lost or stolen card, freeze and unfreeze are illegal.
 */
export function cardTransition(current: MemberCardStatus, action: MemberCardAction): MemberCardStatus | undefined {
  const ended = current === 'closed' || current === 'lost' || current === 'stolen';
  if (action === 'freeze') return ended ? undefined : 'frozen';
  if (action === 'unfreeze') return ended ? undefined : 'active';
  const end = ENDS[action];
  return ended && current !== end ? undefined : end;
}

/** True for the strict ISO-8601 instant the window takes (`2026-12-01T00:00:00Z`, optional milliseconds, a `Z` or an offset) and a real date. */
export function isIsoInstant(v: unknown): v is string {
  return typeof v === 'string' && INSTANT.test(v) && !Number.isNaN(new Date(v).getTime());
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

/**
 * The window of an `authorizations` read as two dates, or `VALIDATION_FAILED` with fixed text. One parser for the simulator and every adapter.
 * `from === to` is a valid, empty window; `from > to` is refused.
 */
export function authorizationWindow(from: unknown, to: unknown): { from: Date; to: Date } {
  const bad = (): never => {
    throw new MemberCardError('VALIDATION_FAILED', 'The window must be two ISO-8601 instants, from not after to');
  };
  if (!isIsoInstant(from) || !isIsoInstant(to)) return bad();
  const a = new Date(from);
  const b = new Date(to);
  return a.getTime() > b.getTime() ? bad() : { from: a, to: b };
}

/** True when a binding has the six methods of T-1165 (`freezeCard` and `reportLost` tell it apart). It does NOT check `authorizations` (T-1445): a caller of that read (T-1446) checks `typeof port.authorizations === 'function'` itself. */
export function isMemberCardPort(port: unknown): port is MemberCardPort {
  const p = port as Partial<Record<keyof MemberCardPort, unknown>> | null | undefined;
  return (
    !!p &&
    typeof p.freezeCard === 'function' &&
    typeof p.unfreezeCard === 'function' &&
    typeof p.closeCard === 'function' &&
    typeof p.reportLost === 'function' &&
    typeof p.reportStolen === 'function' &&
    typeof p.cardStatus === 'function'
  );
}

/** True when a card binding can also give a details token (T-2280). */
export function isMemberCardDetailsPort(port: unknown): port is MemberCardDetailsPort {
  return typeof (port as Partial<Record<keyof MemberCardDetailsPort, unknown>> | null | undefined)?.detailsToken === 'function';
}
