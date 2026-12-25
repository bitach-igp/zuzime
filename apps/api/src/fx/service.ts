// FX (T-0509, REQ-FX-001/002; T-0513, REQ-FX-003/004): a USD/ILS quote locks for 30 seconds with the
// rate, the markup and the total. The rate is the club's published one (ADR-007): the member leg is priced
// from RateService, never from the vendor's live rate, and the quote and the journal carry the rate
// version; without a valid rate the quote is refused with PROVIDER_UNAVAILABLE. The markup comes from the
// member's active plan (the default when they have none) and rides the journal in basis points. The vendor
// (FxPort) is the hedge (T-1196: the first-attempted provider is recorded before the vendor convert, ops.fx_hedge_attempt, and every
// retry stays on it; one pinned re-quote after a definite QUOTE_EXPIRED): convert() executes the vendor leg and records the
// vendor fill on the journal, so reconciliation can watch fx_position against it. Quotes are rows in
// ops.fx_quote (T-0522, ADR-014 decision 8): any API instance converts a quote another issued, and a quote
// is spent once, claimed by the conversion's Idempotency-Key, so only a retry under that key may use it
// again. Every conversion is a transfer of kind 'fx' keyed by the Idempotency-Key.
// A failed vendor leg closes the conversion (T-0520, SEQ-08, ADR-014 decision 7): a reject fails it and voids
// the quote with no journal; an outage keeps it submitted for a retry with the same key. T-1233 replaces T-0520's
// "a retry after the quote is gone fails it, and nothing stays submitted for ever": once the vendor was asked to fill
// a conversion (an ops.fx_hedge_attempt row exists) the member quote's 30 s never voids it; only a definite vendor
// answer on its highest attempt closes it (a fill settles it, a refusal fails it), and voidStale leaves it alone
// (T-1235: the sweep replays it, a bounded cursor, and returns the reserve of a failed one stranded within 24 h). A conversion no vendor was asked about is still voided once its quote is gone, by a retry or
// by voidStale. Close, attempt record, reserve return and settle journal all decide under the ops.transfer row lock
// (T-1232's guards), so no key ever has both a settle journal and a returned reserve.
// The reserve takes only what the purse holds (T-2012): the balance is read under the wallet's lock, in the posting transaction. Short of it,
// nothing is posted, the vendor is not asked and the conversion fails with INSUFFICIENT_FUNDS. Lock order of the reserve: the wallet's advisory
// `wallet:{id}` lock, the ops.transfer row, the balance rows in account-id order. The settle, the return and a correction take the row and then
// the balance rows; the close takes the row alone. Nothing here waits for a wallet's lock while it holds a row.
import { add, applyBps, DomainError, fromWire, isUuidShape, money, sub, toWire, uuidv7, type Currency, type Money } from '@zuz/domain';
import { applyRate, FxError, RATE_SCALE, type FxConversion, type FxPort, type FxQuote } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import type { CeremonyRateLimiter } from '../auth/rate-limit.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { MembershipService } from '../billing/memberships.ts';
import { DEFAULT_FX_MARKUP_BPS, type PlanService } from '../billing/plans.ts';
import type { Database, SqlClient } from '../db.ts';
import { openCase, type NewCase } from '../ops/cases.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import type { AccountService } from '../ledger/accounts.ts';
import type { PostgresLedger } from '../ledger/post.ts';
import type { Transfer, TransferService } from '../transfers/service.ts';
import { settleKey } from '../transfers/journal-keys.ts';
import { assertMayLoad, CANNOT_LOAD } from '../wallet/load-permission.ts';
import { MAX_MINOR, tooLarge } from '../wallet/load-pricing.ts';
import { anyClosed } from '../wallet/member-closed.ts';
import { closedKeySubject } from '../wallet/per-diem-send-store.ts';
import type { RateService } from './rates.ts';

export const FX_FLAG = 'fx.enabled';
export const FX_JOURNAL_KIND = 'fx';
export const QUOTE_TTL_MS = 30_000;
/** New quotes a minute for each caller (T-2060), and the bucket they are counted in. */
export const QUOTES_PER_MINUTE = 30;
const QUOTE_BUCKET = 'fx.quote_rate_bucket';
/** Why a hedged conversion is unresolved: the vendor gave no definite answer; nothing to price a settlement from; or the replay itself threw (a fill may exist). */
const SUMMARY: Record<UnclearReason, (transferId: string, provider: string) => string> = {
  vendor_unanswered: (id, provider) => `Conversion ${id} asked of ${provider} and unanswered; the reserve is held until a definite vendor answer`,
  unpriceable: (id, provider) => `Conversion ${id} asked of ${provider} has no member quote or party to price a settlement from; the sweep cannot replay it`,
  replay_failed: (id, provider) => `Conversion ${id} asked of ${provider}: the sweep's replay failed, so a fill may exist; the reserve is held`,
  reserve_returned: (id, provider) => `Conversion ${id} asked of ${provider} has its reserve returned by a correction; a fill may exist, and nothing is settled`,
  settlement_reversed: (id, provider) => `Conversion ${id} asked of ${provider} has its settlement reversed and its amount still set aside; nothing is settled or failed until finance corrects the reserve`,
  filled_after_end: (id, provider) => `Conversion ${id} ended as not converted and ${provider} filled it: nothing is booked for the fill; settle the position with ${provider}`,
};
export type UnclearReason = 'vendor_unanswered' | 'unpriceable' | 'replay_failed' | 'reserve_returned' | 'settlement_reversed' | 'filled_after_end';
const unclearKey = (transferId: string): string => `fx_conversion_unclear:${transferId}`;
export const returnedCaseKey = (transferId: string): string => `${unclearKey(transferId)}:reserve_returned`;
const reversedCaseKey = (transferId: string): string => `${unclearKey(transferId)}:settlement_reversed`;
/** The actor of what the sweep writes to the audit log. */
const SYSTEM_ACTOR = { actorId: '00000000-0000-7000-8000-000000000000', actorRole: 'system' };
/** A submitted conversion this long after it was submitted has outlived its quote by a wide margin: void it. */
export const STALE_CONVERSION_MS = QUOTE_TTL_MS + 5 * 60_000;
/** Most hedged conversions one sweep run replays, so no run makes more vendor calls than this (T-1235). */
export const HEDGED_REPLAYS_PER_RUN = 20;
/** Finished conversions GET /fx/conversions returns; unfinished ones are all returned (T-1966). */
export const FINISHED_LISTED = 20;
/** A failed conversion whose reserve is still out is repaired by the sweep for this long; after it, reconciliation owns it (T-1235). */
export const REPAIR_WINDOW_MS = 24 * 3_600_000;
/**
 * A hedged conversion still submitted this long after the vendor was first asked opens an ops case (T-1206). ASSUMED, conservative: owner
 * confirmation pending. The case moves no money; the reserve stays held until a definite vendor answer.
 */
export const FX_UNCLEAR_CASE_AFTER_MS = 3_600_000;

/** The OpenAPI `FxQuote`. */
export interface FxQuoteView {
  quoteId: string;
  from: ReturnType<typeof toWire>;
  total: ReturnType<typeof toWire>;
  markup: ReturnType<typeof toWire>;
  markupBps: number;
  /** Decimal string for display only; money never flows through it. */
  rate: string;
  /** The club rate version the quote was priced from (REQ-FX-003). */
  rateVersion: number;
  /** When the server priced it (T-0533): a client times the lock as expiresAt − quotedAt, never against its own clock. */
  quotedAt: string;
  expiresAt: string;
  /** A load quote only (T-2061): the member it was priced for. */
  memberPartyId?: string;
}

/** One conversion of the caller's list (T-1966). */
export interface FxConversionListItem {
  id: string;
  createdAt: string;
  from: ReturnType<typeof toWire>;
  state: 'processing' | 'converted' | 'not_converted';
  setAside: boolean;
  total?: ReturnType<typeof toWire>;
}

/** What a close answers (T-1965): `closed` when nothing was or ever will be converted under the key. */
export type FxCloseAnswer = { closed: true } | { closed: false; conversion?: FxConversionView };

/** The OpenAPI `FxConversion`. */
export interface FxConversionView {
  conversionId: string;
  quoteId: string;
  from: ReturnType<typeof toWire>;
  total: ReturnType<typeof toWire>;
  status: 'settled' | 'failed';
}

interface HeldQuote {
  partyId: string;
  quote: FxQuote;
  rateId: string;
  rateVersion: number;
  quotedAt: string;
  /** A load quote (T-2059): the member whose purse the load credits. No conversion takes it. */
  loadMemberPartyId?: string;
  /** The Idempotency-Key of the conversion or load that claimed it, if one has. */
  spentKey?: string;
}

interface HedgeAttempt {
  id: string;
  attempt: 1 | 2;
  /** The config name of the provider that issued the vendor quote. */
  provider: string;
  /** The router's `<provider>:<id>` (or the bare vendor id on a single port): what `convert` takes. */
  vendorQuoteId: string;
}

interface QuoteRow {
  id: string;
  party_id: string;
  from_minor: string;
  from_currency: Currency;
  to_currency: Currency;
  rate_scaled: string;
  markup_bps: string;
  total_minor: string;
  markup_minor: string;
  rate_id: string;
  rate_version: number;
  expires_at: string | Date;
  created_at: string | Date;
  spent_key: string | null;
  load_member_party_id: string | null;
}

interface Deps {
  db: Database;
  port: FxPort;
  rates: RateService;
  ledger: PostgresLedger;
  accounts: AccountService;
  transfers: TransferService;
  memberships: MembershipService;
  plans: PlanService;
  flags: FeatureFlags;
  /** Counts new quotes by caller (T-2060); absent, they are not counted. */
  rate?: Pick<CeremonyRateLimiter, 'checkKey'>;
}

/** 3_710_000n → "3.710000". */
export function rateString(rateScaled: bigint): string {
  const whole = rateScaled / RATE_SCALE;
  const frac = (rateScaled % RATE_SCALE).toString().padStart(6, '0');
  return `${whole}.${frac}`;
}

export { settleKey };
/** Attempt 2 of the hedge leg converts under this key (attempt 1 under the conversion's own key). */
export const hedgeKey = (workflowId: string): string => `${workflowId}:hedge:2`;
/** The amount moves wallet → pending under this key before the vendor is called (T-0546, F51); `unreserveKey` reverses it, once. */
export const reserveKey = (workflowId: string): string => `${workflowId}:reserve`;
export const unreserveKey = (workflowId: string): string => `${workflowId}:unreserve`;

/** A guarded close refused under the transfer lock: the settle journal exists (in force or reversed), a higher attempt than the refused one was recorded (T-1233), or a shortage finds the reserve posted (T-2012). */
class CloseRefused extends Error {
  readonly why: 'settled' | 'attempt' | 'reserved' | 'reversed';
  constructor(why: 'settled' | 'attempt' | 'reserved' | 'reversed') {
    super(`close refused: ${why}`);
    this.why = why;
  }
}

/** A transfer is no longer in the state a guarded step needs (T-1965). */
class MovedOn extends Error {}
/** Thrown under the transfer's row lock when the conversion has no reserve in force (T-1968): nothing is asked or settled. */
class NoReserve extends Error {}

/** `unreserve`'s guard refusing: the conversion is not one whose reserve is returned (any more). */
class ReturnRefused extends DomainError {
  constructor(transferId: string, message: string) {
    super('IDEMPOTENCY_CONFLICT', message, { transferId });
  }
}

/** Every step of a sweep ran, and some of its rows failed (T-1966): the run rejects, so that its job is a failed one. */
class SweepRowsFailed extends Error {
  constructor(rows: number) {
    super(`${rows} conversion(s) could not be swept`);
    this.name = 'SweepRowsFailed';
  }
}

/**
 * T-1970: the settlement of a conversion still `submitted` was reversed. It is neither settled with that journal, nor asked of the vendor
 * again, nor failed: finance corrects the reserve, and then ends it from the case of the returned reserve.
 */
class SettlementReversed extends DomainError {
  constructor(transferId: string) {
    super('IDEMPOTENCY_CONFLICT', 'This conversion is on hold after a correction; finance is looking at it', { transferId });
  }
}

/** Another request already brought the transfer to a terminal state while this one was inside the hedge leg (T-1233). */
class Resolved extends Error {
  readonly transfer: Transfer;
  constructor(transfer: Transfer) {
    super(`conversion already ${transfer.state}`);
    this.transfer = transfer;
  }
}

/** A close was refused because a newer attempt exists: replay the highest attempt instead. */
const REPLAY = Symbol('replay-highest-attempt');

const notClosable = (transferId: string, what: string): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', what, { transferId });

export class FxService {
  private readonly d: Deps;
  /** The last hedged transfer id the sweep replayed; this instance's own, restarting from the start with the process (T-1235). */
  private hedgedCursor: string | undefined;
  constructor(d: Deps) {
    this.d = d;
  }

  /**
   * POST /fx/quotes: the member's plan sets the markup; the purse must cover the amount now. A quote for a load (`memberPartyId`, T-2059)
   * takes the markup of the member to be loaded, under the load's permission check, and no purse is read. Idempotent by key.
   * An amount of which nothing would be received after rounding is VALIDATION_FAILED on `amount`, and no quote is stored.
   */
  async quote(partyId: string, body: unknown, key: string, now: Date): Promise<FxQuoteView> {
    if (!(await this.d.flags.isOn(FX_FLAG))) throw new DomainError('FEATURE_OFF', 'Currency conversion is not enabled');
    const loadFor = await this.loadMemberOf(partyId, body);
    const prior = await this.quoteByKey(partyId, key);
    if (prior) return view(sameUse(prior, loadFor));
    const { from, to } = parse(body);
    await this.d.rate?.checkKey(partyId, QUOTE_BUCKET, now, 'Too many quotes in a minute; try again shortly', undefined, QUOTES_PER_MINUTE);
    if (loadFor === undefined) {
      const purse = (await this.d.accounts.purses(partyId)).find((p) => p.currency === from.currency)!;
      if (purse.available.minor < from.minor) throw notEnough({ available: purse.available.minor.toString(), currency: from.currency });
    }
    const markupBps = await this.markupFor(loadFor ?? partyId);
    // The club rate, or PROVIDER_UNAVAILABLE when none is valid now (REQ-FX-004): nothing is guessed.
    const rate = await this.d.rates.rateFor(from.currency, to, now);
    const gross = money(applyRate(from.minor, rate.rateScaled), to);
    if (gross.minor > MAX_MINOR) throw tooLarge();
    const markup = applyBps(gross, markupBps);
    const total = sub(gross, markup);
    // Every leg of a conversion carries money: a gross of zero, or a fee as large as the gross, leaves nothing to receive.
    if (total.minor <= 0n) throw new DomainError('VALIDATION_FAILED', 'The amount is too small to convert', { field: 'amount' });
    const quote: FxQuote = { quoteId: `cq_${uuidv7(now)}`, from, to, rateScaled: rate.rateScaled, markupBps, total, markup, expiresAt: new Date(now.getTime() + QUOTE_TTL_MS).toISOString() };
    await this.d.db.query(
      `insert into ops.fx_quote (id, party_id, idempotency_key, from_minor, from_currency, to_currency, rate_scaled, markup_bps, total_minor, markup_minor, rate_id, rate_version, market, expires_at, created_at, load_member_party_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) on conflict (party_id, idempotency_key) do nothing`,
      [quote.quoteId, partyId, key, from.minor.toString(), from.currency, to, rate.rateScaled.toString(), markupBps.toString(), quote.total.minor.toString(), markup.minor.toString(), rate.rateId, rate.version, this.d.transfers.market, quote.expiresAt, now, loadFor ?? null],
    );
    // The same key raced on another instance: its quote is the one.
    return view(sameUse((await this.quoteByKey(partyId, key))!, loadFor));
  }

  /** The member a load quote names, admitted as the load admits them; absent for a conversion's quote. */
  private async loadMemberOf(partyId: string, body: unknown): Promise<string | undefined> {
    const id = (body as { memberPartyId?: unknown } | null | undefined)?.memberPartyId;
    if (id === undefined) return undefined;
    if (typeof id !== 'string' || !isUuidShape(id)) throw new DomainError('VALIDATION_FAILED', 'memberPartyId must be a uuid', { field: 'memberPartyId' });
    const member = id.toLowerCase();
    await assertMayLoad(this.d.memberships, partyId, member);
    if (await anyClosed(this.d.db, [member, partyId])) throw new DomainError('FORBIDDEN', CANNOT_LOAD);
    return member;
  }

  /** POST /fx/conversions: convert at a live quote, once per key; QUOTE_EXPIRED after 30 s. */
  async convert(partyId: string, body: unknown, key: string, now: Date): Promise<FxConversionView> {
    if (!(await this.d.flags.isOn(FX_FLAG))) throw new DomainError('FEATURE_OFF', 'Currency conversion is not enabled');
    const b = (body ?? {}) as { quoteId?: unknown };
    if (typeof b.quoteId !== 'string' || !b.quoteId) throw new DomainError('VALIDATION_FAILED', 'quoteId is required');
    const existing = await this.d.transfers.byKey(key);
    // T-1965: a key its member closed converts nothing, whatever the quote. A transfer under the key is read first, so a replay is not refused.
    if (!existing && (await isKeyClosed(this.d.db, partyId, key))) throw startNewConversion();
    if (existing) {
      if (existing.kind !== 'fx' || existing.fromPartyId !== partyId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another operation');
      if (existing.state === 'settled') return this.settledView(existing);
      if (existing.state === 'failed') throw await this.failedReplay(existing);
      // The settle journal posted and the process died before the transfer settled: finish it with that journal. Nothing is reserved,
      // asked of the vendor, returned or failed again, whatever the state of the quote by now.
      if (existing.state === 'submitted') {
        const posted = await settlementOf(this.d.db, key);
        if (posted?.standing) return this.settledView(await this.settle(existing.id, posted.id, now));
      }
    }
    // Under a key already in flight the only quote that may be presented is the one the key spent (T-1234); a submitted conversion that no
    // quote carries (its claim is gone) takes none, so nothing is claimed against its reserve. Any other answers 409 before
    // anything is claimed, voided, reserved, asked of the vendor or posted.
    if (existing) {
      const spent = await this.spentQuoteId(partyId, key);
      if ((spent === undefined && existing.state === 'submitted') || (spent !== undefined && spent !== b.quoteId)) throw otherQuote(b.quoteId);
    }
    const held = await this.quoteById(b.quoteId);
    if (!held || held.partyId !== partyId || held.loadMemberPartyId !== undefined || (held.spentKey !== undefined && held.spentKey !== key)) {
      // Unknown, another member's, a load quote (T-2059), or spent by another conversion. (Under an in-flight key this is answered above, never closed.)
      throw new DomainError('QUOTE_EXPIRED', 'This quote is no longer available; get a fresh one', { quoteId: b.quoteId });
    }
    // Past its 30 s the member's quote voids only a conversion the vendor was never asked about (no attempt row, so no convert was
    // ever sent). With an attempt row the vendor may have filled: replay it and let a definite vendor answer close it (T-1233).
    let memberQuoteLive = true;
    if (now.getTime() > Date.parse(held.quote.expiresAt)) {
      memberQuoteLive = false;
      let replay = false;
      if (existing?.state === 'submitted') {
        if ((await this.attempts(existing.id)).length > 0) replay = true;
        else {
          const closed = await this.close(existing, 'QUOTE_EXPIRED', 'quote expired before the vendor confirmed', now, 0);
          if (closed?.state === 'settled') return this.settledView(closed);
          if (!closed) replay = true; // an attempt was recorded while this request closed: the vendor was asked after all
        }
      }
      if (!replay) throw new DomainError('QUOTE_EXPIRED', 'This quote expired after 30 seconds; get a fresh one', { quoteId: b.quoteId, expiredAt: held.quote.expiresAt });
    }
    const q = held.quote;
    // An early answer that leaves nothing behind, for a key with no conversion yet. For one that has it the reserve decides, under the wallet's lock (T-2012).
    if (!existing) {
      const purse = (await this.d.accounts.purses(partyId)).find((p) => p.currency === q.from.currency)!;
      if (purse.available.minor < q.from.minor) {
        // The same key, asked twice at once, may have reserved the amount since: then this is a replay of that conversion.
        if (await this.d.transfers.byKey(key)) return this.convert(partyId, body, key, now);
        throw notEnough({ available: purse.available.minor.toString(), currency: q.from.currency });
      }
    }
    // Spend the quote under this key before anything moves; one quote per key, and keys are global (T-1234).
    await this.claim(partyId, q.quoteId, key, now);

    // T-1965: the claim is its own transaction, so the insert looks for a close again, under the same lock and in its own.
    const notClosed = async (tx: SqlClient): Promise<void> => {
      await lockFxKey(tx, key);
      if (await isKeyClosed(tx, partyId, key)) throw startNewConversion();
    };
    let t: Transfer = existing ?? (await this.d.transfers.create({ idempotencyKey: key, kind: 'fx', fromPartyId: partyId, toPartyId: partyId, amount: q.from }, now, notClosed));
    if (t.kind !== 'fx' || t.fromPartyId !== partyId) {
      // The claim can commit before its transfer exists: `create` handed back another member's conversion, or another operation, under
      // this key. Release the quote (it stays usable under another key) and carry on with nothing.
      await this.d.db.query(`update ops.fx_quote set spent_key = null, spent_at = null where id = $1 and spent_key = $2`, [q.quoteId, key]);
      throw otherQuote(q.quoteId);
    }
    if (t.state === 'created') {
      try {
        t = await this.d.transfers.apply(t.id, 'submit', now);
      } catch (e) {
        // Another retry of this key got there first. Carry on only if it is still submitted; a settled or failed conversion answers as its replay does.
        const cur = await this.d.transfers.get(t.id);
        if (cur?.state === 'settled') return this.settledView(cur);
        if (cur?.state === 'failed') throw await this.failedReplay(cur);
        if (cur?.state !== 'submitted') throw e;
        t = cur;
      }
    }
    // Ended by another request before this one got here (the sweep, or a close): answer as a replay does, with nothing reserved or asked.
    if (t.state === 'settled') return this.settledView(t);
    if (t.state === 'failed') throw await this.failedReplay(t);
    // The amount leaves `available` before the vendor is asked (wallet → pending): a card authorisation or another conversion during
    // the call cannot spend it. The journal below posts from pending; a void returns it once. Idempotent by key.
    // The vendor leg is the hedge (T-1196): the provider of the first vendor quote is recorded before the only call that can fill,
    // and every retry stays on it. A reject closes the conversion; an outage or anything unclassified leaves it submitted.
    let leg: Awaited<ReturnType<FxService['hedge']>>;
    try {
      await this.reserve(partyId, q.from, t, key, now);
      leg = await this.hedge(t, q, key, memberQuoteLive, now);
    } catch (e) {
      // Another request brought the transfer to its end while this one was in the vendor leg: answer as a replay does.
      if (e instanceof Resolved) {
        if (e.transfer.state === 'settled') return this.settledView(e.transfer);
        throw await this.failedReplay(e.transfer);
      }
      throw e;
    }
    const conversion = leg.conversion;
    let journal: Awaited<ReturnType<FxService['post']>>;
    try {
      journal = await this.post(partyId, q, held, conversion.conversionId, conversion.rateScaled, conversion.total, t.id, key, now, leg);
    } catch (e) {
      // The settle guard refuses a transfer that is not submitted: another request settled it between our journal check and our lock.
      const cur = await this.d.transfers.get(t.id);
      if (cur?.state === 'settled') return this.settledView(cur);
      // Ended as not converted while this request was at the vendor (T-1970).
      if (cur?.state === 'failed') throw await this.failedReplay(cur);
      // The vendor filled and the reserve is gone: the fill is kept, so this is a case for finance.
      if (e instanceof NoReserve) {
        // It may have ended since it was read above (T-1970): the member is answered as a replay is.
        try {
          await this.withoutReserve(t, now);
        } catch (refused) {
          if (!(refused instanceof Resolved)) throw refused;
          if (refused.transfer.state === 'settled') return this.settledView(refused.transfer);
          throw await this.failedReplay(refused.transfer);
        }
      }
      throw e;
    }
    try {
      await this.settle(t.id, journal.id, now);
    } catch (e) {
      // Ended as not converted by another request: answered as a replay is.
      const cur = await this.d.transfers.get(t.id);
      if (cur?.state === 'failed') throw await this.failedReplay(cur);
      // The key's journal was there already and a correction has it out of force: finance's.
      if (e instanceof SettlementReversed) await this.flagUnclear(t.id, 'settlement_reversed', now);
      throw e;
    }
    return { conversionId: conversion.conversionId, quoteId: q.quoteId, from: toWire(q.from), total: toWire(q.total), status: 'settled' };
  }

  /**
   * The hedge leg (T-1196, REQ-FX-006/007). With no attempt row the vendor quote is asked unpinned (the router may fall back: a
   * vendor quote fills nothing) and attempt 1 is recorded before it is converted under the conversion's key. With attempt rows
   * the highest one is replayed on its own provider and key, never re-quoted unpinned. Only a definite QUOTE_EXPIRED on attempt 1
   * asks ONE fresh quote pinned to that provider (attempt 2, key `{key}:hedge:2`), and only while the member's quote is live
   * (T-1233: no new vendor exposure past its lock); otherwise it closes the conversion. A close refused because a higher attempt
   * was recorded meanwhile starts over from the highest attempt.
   */
  private async hedge(t: Transfer, q: FxQuote, key: string, memberQuoteLive: boolean, now: Date): Promise<{ conversion: FxConversion; provider: string; attempt: number }> {
    for (;;) {
      if (!(await reserveInForce(this.d.db, key))) await this.withoutReserve(t, now);
      if ((await settlementOf(this.d.db, key))?.standing === false) await this.onReversedSettlement(t.id, now);
      let attempt = (await this.attempts(t.id)).at(-1);
      if (!attempt) {
        let vq: FxQuote;
        try {
          vq = await this.d.port.quote({ from: q.from, to: q.total.currency, markupBps: 0n });
        } catch (e) {
          const out = await this.afterVendorError(t, e, 'quote', 0, now);
          if (out === REPLAY) continue;
          throw out;
        }
        attempt = await this.record(t, 1, vq, now).catch((e: unknown) => this.withoutReserveOn(e, t, now));
      }
      for (;;) {
        let conversion: FxConversion | undefined;
        try {
          conversion = await this.d.port.convert(attempt.vendorQuoteId, attempt.attempt === 1 ? key : hedgeKey(key));
        } catch (e) {
          if (attempt.attempt !== 1 || !(e instanceof FxError) || e.code !== 'QUOTE_EXPIRED' || !memberQuoteLive) {
            const out = await this.afterVendorError(t, e, 'convert', attempt.attempt === 1 ? 1 : 2, now);
            if (out === REPLAY) break;
            throw out;
          }
        }
        if (conversion) {
          await this.keepFill(t, attempt, conversion, now);
          return { conversion, provider: attempt.provider, attempt: attempt.attempt };
        }
        // A definite QUOTE_EXPIRED on attempt 1: nothing filled or is filling under this key. One fresh quote, pinned to the same provider.
        let vq: FxQuote;
        try {
          vq = await this.d.port.quote({ from: q.from, to: q.total.currency, markupBps: 0n, provider: attempt.provider });
        } catch (e) {
          const out = await this.afterVendorError(t, e, 'quote', 1, now);
          if (out === REPLAY) break;
          throw out;
        }
        attempt = await this.record(t, 2, vq, now).catch((e: unknown) => this.withoutReserveOn(e, t, now));
      }
    }
  }

  /**
   * A submitted conversion with no reserve in force (T-1968): the vendor is asked nothing and nothing is settled. Never asked before, it is
   * failed and answered as a failure; asked before, a fill may exist, so it is left for finance with a case. Always throws.
   */
  private async withoutReserve(t: Transfer, now: Date): Promise<never> {
    // `close` refuses one with a vendor attempt on record, under the row lock.
    const closed = await this.close(t, 'QUOTE_EXPIRED', 'its reserve was returned before the vendor was asked', now, 0);
    if (closed) throw new Resolved(closed);
    await this.flagUnclear(t.id, 'reserve_returned', now);
    throw notClosable(t.id, 'The amount set aside for this conversion was returned; finance is looking at it');
  }

  private withoutReserveOn(e: unknown, t: Transfer, now: Date): Promise<never> {
    if (e instanceof NoReserve) return this.withoutReserve(t, now);
    throw e;
  }

  /**
   * Closes the conversion on a definite refusal; an outage, an unknown quote or anything unclassified leaves it submitted for a retry on the same attempt.
   * `refusedAttempt` is the attempt whose refusal justifies the close (0 for the unpinned first quote): a higher attempt recorded meanwhile refuses
   * the close and the caller replays the highest one.
   */
  private async afterVendorError(t: Transfer, e: unknown, stage: 'quote' | 'convert', refusedAttempt: 0 | 1 | 2, now: Date): Promise<Error | typeof REPLAY> {
    if (e instanceof FxError && e.code !== 'PROVIDER_UNAVAILABLE' && !(stage === 'convert' && e.code === 'UNKNOWN_QUOTE')) {
      const closed = await this.close(t, e.code, `vendor rejected: ${e.message}`.slice(0, 200), now, refusedAttempt);
      if (!closed) return REPLAY;
      // Settled, or failed by another request for another reason: the member is answered as a replay is (T-1970).
      if (closed.state === 'settled' || closed.failureCode !== e.code) return new Resolved(closed);
      return mapFxError(e);
    }
    // A fill may exist or be in flight: the amount stays reserved and the same attempt is replayed, never re-quoted (an unknown quote is not a refusal).
    if (e instanceof FxError) return new DomainError('PROVIDER_UNAVAILABLE', 'Currency conversion is temporarily unavailable; try again with the same key');
    return e as Error;
  }

  private async attempts(transferId: string): Promise<HedgeAttempt[]> {
    const r = await this.d.db.query<{ id: string; attempt: number; provider: string; vendor_quote_id: string | null }>(
      `select a.id, a.attempt, a.provider, r.external_id as vendor_quote_id
         from ops.fx_hedge_attempt a left join ops.external_ref r on r.entity_type = 'fx_hedge_attempt' and r.entity_id = a.id and r.provider = a.provider
        where a.transfer_id = $1 order by a.attempt`,
      [transferId],
    );
    return r.rows.map((x) => {
      if (!x.vendor_quote_id) throw new DomainError('PROVIDER_UNAVAILABLE', 'A hedge attempt has no vendor quote on record', { transferId });
      return { id: x.id, attempt: x.attempt as 1 | 2, provider: x.provider, vendorQuoteId: x.vendor_quote_id };
    });
  }

  /**
   * Records attempt `n` and its vendor quote id in one transaction under the transfer's row lock, then reads it back: another instance's row
   * wins and this vendor quote is dropped unconverted. Nothing is inserted unless the transfer is still `submitted` (T-1233): a refused record
   * calls no vendor and answers as the state it saw under the lock says (`Resolved`): a settled transfer owns the reserve its journal spent and
   * returns nothing; a failed one returns the reserve (guarded).
   */
  private async record(t: Transfer, n: 1 | 2, vq: FxQuote, now: Date): Promise<HedgeAttempt> {
    const provider = vq.provider ?? this.d.port.provider ?? 'unknown';
    const seen = await this.d.db.transaction(async (tx) => {
      const cur = (await tx.query<{ state: string }>('select state from ops.transfer where id = $1 for update', [t.id])).rows[0]?.state;
      if (cur !== 'submitted') return cur;
      if (!(await reserveInForce(tx, t.idempotencyKey))) throw new NoReserve();
      const id = uuidv7(now);
      const ins = await tx.query<{ id: string }>(`insert into ops.fx_hedge_attempt (id, transfer_id, attempt, provider, created_at) values ($1, $2, $3, $4, $5) on conflict (transfer_id, attempt) do nothing returning id`, [id, t.id, n, provider, now]);
      if (ins.rows[0]) await tx.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('fx_hedge_attempt', $1, $2, $3)`, [id, provider, vq.quoteId]);
      return cur;
    });
    if (seen !== 'submitted') {
      const cur = await this.d.transfers.get(t.id);
      if (cur?.state === 'settled') throw new Resolved(cur);
      if (cur?.state === 'failed') {
        await this.unreserve(cur);
        throw new Resolved(cur);
      }
      throw notClosable(t.id, `Cannot record a vendor attempt for a conversion that is ${seen ?? 'missing'}`);
    }
    return (await this.attempts(t.id)).find((a) => a.attempt === n)!;
  }

  /**
   * GET /fx/conversions (T-1966): every unfinished conversion of the member, then the newest FINISHED_LISTED finished ones, newest first in
   * each. One statement, so a state and its journals are read together. `setAside` is what the ledger says: the reserve posted, and neither
   * reversed (under any key, as a ledger correction does) nor paid out by a settlement in force (T-1970). The amount to receive is the one of the quote the key spent (as `spentQuoteId`), absent without one.
   */
  async list(partyId: string): Promise<{ items: FxConversionListItem[] }> {
    const r = await this.d.db.query<{ id: string; state: string; amount_minor: string; currency: Currency; created_at: string | Date; set_aside: boolean; total_minor: string | null; to_currency: Currency | null }>(
      `with mine as (
         (select id, idempotency_key, state, amount_minor, currency, created_at, true as unfinished from ops.transfer
           where from_party_id = $1 and kind = 'fx' and state not in ('settled', 'failed', 'cancelled', 'reversed'))
         union all
         (select id, idempotency_key, state, amount_minor, currency, created_at, false from ops.transfer
           where from_party_id = $1 and kind = 'fx' and state in ('settled', 'failed', 'cancelled', 'reversed') order by created_at desc, id desc limit $2)
       )
       select m.id, m.state, m.amount_minor::text, m.currency, m.created_at, q.total_minor::text, q.to_currency,
              exists (select 1 from ledger.journal j where j.idempotency_key = m.idempotency_key || ':reserve'
                        and not exists (select 1 from ledger.journal r where r.reverses_id = j.id))
              and not exists (with recursive line(id, n) as (
                                select j.id, 0 from ledger.journal j where j.idempotency_key = m.idempotency_key || ':settle'
                                union all select r.id, l.n + 1 from line l join ledger.journal r on r.reverses_id = l.id)
                              select 1 from line having max(n) % 2 = 0) as set_aside
         from mine m
         left join lateral (select total_minor, to_currency from ops.fx_quote where party_id = $1 and spent_key = m.idempotency_key order by spent_at, id limit 1) q on true
        order by m.unfinished desc, m.created_at desc, m.id desc`,
      [partyId, FINISHED_LISTED],
    );
    return {
      items: r.rows.map((x) => ({
        id: x.id,
        createdAt: new Date(x.created_at).toISOString(),
        from: toWire(money(BigInt(x.amount_minor), x.currency)),
        state: x.state === 'settled' ? 'converted' : x.state === 'failed' || x.state === 'cancelled' || x.state === 'reversed' ? 'not_converted' : 'processing',
        setAside: x.set_aside,
        ...(x.total_minor !== null && x.to_currency !== null ? { total: toWire(money(BigInt(x.total_minor), x.to_currency)) } : {}),
      })),
    };
  }

  /**
   * The sweep (T-0520, amended by T-1233): fails every conversion still submitted STALE_CONVERSION_MS after it was submitted that the vendor
   * was never asked to fill (no ops.fx_hedge_attempt row: no convert was ever sent). A hedged conversion is left alone, so no number of
   * unanswered hedged ones holds back a void (T-1235 then replays them, below); the one exception is a hedged conversion whose settle journal already posted
   * (a crash before the transfer settled), which the sweep finishes as before. The void step makes no vendor call; T-1235's replay step below calls the vendor at most `hedgedPerRun` times a run (per instance). A close is refused when an attempt was recorded
   * after the select. A conversion whose settle journal already posted is settled instead. Idempotent: a failed conversion is not submitted any more.
   * T-1966: it also fails a conversion still `created` as long after it was made (at most `limit` a run): the vendor was never asked and
   * nothing is reserved. One that moved on meanwhile is skipped. A row of these two steps that fails is logged and the run goes on to its end,
   * then rejects, so that the job counts as failed.
   */
  async voidStale(now: Date, olderThanMs = STALE_CONVERSION_MS, limit = 100, hedgedPerRun = HEDGED_REPLAYS_PER_RUN): Promise<Transfer[]> {
    const cutoff = new Date(now.getTime() - olderThanMs);
    const r = await this.d.db.query<{ id: string }>(
      `select t.id from ops.transfer t where t.kind = 'fx' and t.state = 'submitted' and t.updated_at <= $1 and (not exists (select 1 from ops.fx_hedge_attempt a where a.transfer_id = t.id) or exists (select 1 from ledger.journal j where j.idempotency_key = t.idempotency_key || ':settle')) order by t.updated_at limit $2`,
      [cutoff, limit],
    );
    const out: Transfer[] = [];
    let failedRows = 0;
    const rowFailed = (transferId: string, e: unknown): void => {
      failedRows += 1;
      warnSweepRow(transferId, e);
    };
    for (const row of r.rows) {
      try {
        const t = await this.d.transfers.get(row.id);
        if (t?.state !== 'submitted') continue;
        const closed = await this.close(t, 'QUOTE_EXPIRED', 'stale conversion: its quote expired', now, 0);
        if (closed) out.push(closed);
      } catch (e) {
        rowFailed(row.id, e);
      }
    }
    const unsubmitted = await this.d.db.query<{ id: string }>(
      `select t.id from ops.transfer t where t.kind = 'fx' and t.state = 'created' and t.updated_at <= $1 order by t.updated_at limit $2`,
      [cutoff, limit],
    );
    for (const row of unsubmitted.rows) {
      try {
        out.push(await this.failCreated(row.id, 'stale conversion: never submitted', now));
      } catch (e) {
        // One that moved on is left to whoever moved it; anything else is logged, and the next run looks again.
        if (!(e instanceof MovedOn)) rowFailed(row.id, e);
      }
    }
    // Hedged replay (T-1235): a bounded page after the cursor, so every hedged row is replayed within ceil(n / hedgedPerRun) runs whatever
    // its vendor answers, and a run makes at most `hedgedPerRun` vendor calls. The cursor is this instance's: a restart costs one lap of fairness.
    const page = await this.d.db.query<{ id: string }>(
      `select t.id from ops.transfer t where t.kind = 'fx' and t.state = 'submitted' and t.updated_at <= $1 and exists (select 1 from ops.fx_hedge_attempt a where a.transfer_id = t.id) and ($2::uuid is null or t.id > $2::uuid) order by t.id limit $3`,
      [cutoff, this.hedgedCursor ?? null, hedgedPerRun],
    );
    for (const row of page.rows) {
      this.hedgedCursor = row.id;
      try {
        const t = await this.d.transfers.get(row.id);
        if (t?.state !== 'submitted') continue;
        const r = await this.resolve(t, now);
        if (r.done) out.push(r.done);
        else await this.flagUnclear(row.id, r.reason, now);
      } catch {
        // One conversion's failure (a vendor or database error) never stops the others; it is replayed again on its next lap.
        await this.flagUnclear(row.id, 'replay_failed', now);
      }
    }
    if (page.rows.length < hedgedPerRun) this.hedgedCursor = undefined;
    // Repair (T-1235): a failed conversion whose reserve was never returned (a crash between `fail` and `unreserve`) within the last 24 h.
    const stranded = await this.d.db.query<{ id: string }>(
      `select t.id from ops.transfer t where t.kind = 'fx' and t.state = 'failed' and t.updated_at > $1
          and exists (select 1 from ledger.journal j where j.idempotency_key = t.idempotency_key || ':reserve'
                        and not exists (select 1 from ledger.journal r where r.reverses_id = j.id))
          and not exists (select 1 from ledger.journal j where j.idempotency_key = t.idempotency_key || ':settle')
        order by t.updated_at limit $2`,
      [new Date(now.getTime() - REPAIR_WINDOW_MS), limit],
    );
    for (const row of stranded.rows) {
      try {
        const t = await this.d.transfers.get(row.id);
        if (t?.state === 'failed') await this.unreserve(t); // guarded: refused unless failed with no settle journal
      } catch (e) {
        // Refused because it moved on: nothing to repair. Anything else is a failed row (T-1968), and the next run looks again.
        if (!(e instanceof ReturnRefused)) rowFailed(row.id, e);
      }
    }
    if (failedRows > 0) throw new SweepRowsFailed(failedRows);
    return out;
  }

  /**
   * Replays the highest attempt of a hedged conversion on its own provider and key (T-1235): a fill settles it, a definite refusal of that attempt
   * closes it (guarded, reserve returned), an outage or anything unclassified leaves it. Returns the transfer when it reached an end.
   */
  private async resolve(t: Transfer, now: Date): Promise<{ done: Transfer; reason?: undefined } | { done?: undefined; reason: UnclearReason }> {
    const key = t.idempotencyKey;
    const posted = await settlementOf(this.d.db, key);
    if (posted?.standing) return { done: await this.settle(t.id, posted.id, now) };
    if (posted) return { reason: (await reserveInForce(this.d.db, key)) ? 'settlement_reversed' : 'reserve_returned' };
    const attempt = (await this.attempts(t.id)).at(-1);
    if (!attempt) return { reason: 'vendor_unanswered' };
    if (!(await reserveInForce(this.d.db, key))) return { reason: 'reserve_returned' };
    if (!t.fromPartyId) return { reason: 'unpriceable' };
    const spent = await this.spentQuoteId(t.fromPartyId, key);
    const held = spent ? await this.quoteById(spent) : undefined;
    if (!held) return { reason: 'unpriceable' }; // no member quote carries it: nothing to price a settlement from
    let conversion: FxConversion;
    try {
      conversion = await this.d.port.convert(attempt.vendorQuoteId, attempt.attempt === 1 ? key : hedgeKey(key));
    } catch (e) {
      if (e instanceof FxError && e.code !== 'PROVIDER_UNAVAILABLE' && e.code !== 'UNKNOWN_QUOTE') {
        const closed = await this.close(t, e.code, `vendor rejected: ${e.message}`.slice(0, 200), now, attempt.attempt);
        return closed ? { done: closed } : { reason: 'vendor_unanswered' };
      }
      return { reason: 'vendor_unanswered' };
    }
    await this.keepFill(t, attempt, conversion, now);
    try {
      const journal = await this.post(t.fromPartyId, held.quote, held, conversion.conversionId, conversion.rateScaled, conversion.total, t.id, key, now, attempt);
      return { done: await this.settle(t.id, journal.id, now) };
    } catch (e) {
      const cur = await this.d.transfers.get(t.id);
      if (cur?.state === 'settled') return { done: cur }; // another request settled it first
      if (cur?.state === 'failed') return { done: cur };
      if (e instanceof NoReserve) return { reason: 'reserve_returned' };
      if (e instanceof SettlementReversed) return { reason: 'settlement_reversed' };
      throw e;
    }
  }

  /**
   * T-1970: the vendor's fill, kept as soon as it is learnt, whether or not a journal ever books it: the figures in ops.fx_hedge_fill, the
   * vendor's reference in ops.external_ref. Under the transfer's row lock, which an end by finance takes too, so an end either sees the fill
   * or has committed, and then the fill opens its case here. An open case of the conversion gets the figures with it.
   */
  private async keepFill(t: Transfer, attempt: { id?: string; attempt: number; provider: string }, fill: FxConversion, now: Date): Promise<void> {
    await this.d.db.transaction(async (tx) => {
      await lockFill(tx, t.id);
      const state = (await tx.query<{ state: string }>('select state from ops.transfer where id = $1 for update', [t.id])).rows[0]?.state;
      const kept = await tx.query<{ attempt_id: string }>(
        `insert into ops.fx_hedge_fill (attempt_id, rate_scaled, total_minor, currency, learnt_at)
         select a.id, $3, $4, $5, $6 from ops.fx_hedge_attempt a where a.transfer_id = $1 and a.attempt = $2
         on conflict (attempt_id) do nothing returning attempt_id`,
        [t.id, attempt.attempt, fill.rateScaled.toString(), fill.total.minor.toString(), fill.total.currency, now],
      );
      const attemptId = kept.rows[0]?.attempt_id;
      if (!attemptId) return;
      // A reference already filed (a vendor that reuses its quote's id) stands: keeping the fill never fails a conversion.
      await tx.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('fx_hedge_fill', $1, $2, $3) on conflict do nothing`, [attemptId, attempt.provider, fill.conversionId]);
      await tx.query(
        `update ops.case set payload = payload || $2::jsonb || case when payload->>'reason' = 'reserve_returned' then jsonb_build_object('summary', $3::text) else '{}'::jsonb end
          where kind = 'fx_conversion_unclear' and payload->>'transferId' = $1 and status in ('open', 'investigating')`,
        [t.id, JSON.stringify({ vendorFill: await knownFill(tx, t.id) }), FILLED_AND_RETURNED(t.id, attempt.provider)],
      );
      if (state === 'failed') await openFillCase(tx, t, now);
    });
  }

  /**
   * T-1206: a hedged conversion the sweep could not bring to an end, whose vendor was first asked FX_UNCLEAR_CASE_AFTER_MS ago, opens ONE
   * `fx_conversion_unclear` case (deduped by transfer, so every later lap is a no-op). A returned reserve decides the reason and has a case
   * of its own, which dismisses an earlier one still open (T-1968). Moves no money: no fail, unreserve or settle. Never
   * throws, so a case failure cannot stop the sweep; the next lap tries again.
   */
  private async flagUnclear(transferId: string, reason: UnclearReason, now: Date): Promise<void> {
    try {
      const t = await this.d.transfers.get(transferId);
      if (t?.state !== 'submitted') return;
      const rows = await this.d.db.query<{ id: string; attempt: number; provider: string; created_at: string | Date }>(
        `select a.id, a.attempt, a.provider, a.created_at
           from ops.fx_hedge_attempt a
          where a.transfer_id = $1 order by a.attempt`,
        [transferId],
      );
      const first = rows.rows[0];
      const last = rows.rows.at(-1);
      if (!first || !last) return;
      // Whatever stopped the caller, a returned reserve is what finance has to know.
      const reserve = await reserveOf(this.d.db, t.idempotencyKey);
      if (reserve?.returned) reason = 'reserve_returned';
      else if ((await settlementOf(this.d.db, t.idempotencyKey))?.standing === false) reason = 'settlement_reversed';
      // Neither a returned reserve nor a reversed settlement mends itself, so their cases do not wait.
      const corrected = reason === 'reserve_returned' || reason === 'settlement_reversed';
      if (!corrected && now.getTime() - new Date(first.created_at).getTime() < FX_UNCLEAR_CASE_AFTER_MS) return;
      const spent = t.fromPartyId ? await this.spentQuoteId(t.fromPartyId, t.idempotencyKey) : undefined;
      const held = spent ? await this.quoteById(spent) : undefined;
      const earlier = unclearKey(transferId);
      const dedupeKey = reason === 'reserve_returned' ? returnedCaseKey(transferId) : reason === 'settlement_reversed' ? reversedCaseKey(transferId) : earlier;
      // The cases this one replaces.
      const replaced = reason === 'reserve_returned' ? [reversedCaseKey(transferId), earlier] : [earlier];
      const opened: NewCase = {
        kind: 'fx_conversion_unclear',
        dedupeKey,
        severity: 'high',
        now,
        payload: {
          transferId,
          ...(t.fromPartyId ? { partyId: t.fromPartyId } : {}),
          from: toWire(t.amount),
          ...(held ? { total: toWire(held.quote.total) } : {}),
          reason,
          attempts: rows.rows.length,
          provider: last.provider,
          // The highest attempt's ops.fx_hedge_attempt id, which is the entity_id of its vendor quote's ops.external_ref row; the vendor id never leaves it.
          hedgeAttemptId: last.id,
          summary: SUMMARY[reason](transferId, last.provider),
          // What finance corrects.
          ...(reason === 'settlement_reversed' && reserve ? { reserveJournalId: reserve.id } : {}),
        },
      };
      if (!corrected) {
        await openCase(this.d.db, opened);
        return;
      }
      // The earlier case says something else about the same money: it is dismissed with the opening of this one, so one is left to work.
      // T-1970: whoever was working the earlier case keeps the new one, and the audit log names it.
      const note = supersededBy(reason);
      await this.d.db.transaction(async (tx) => {
        // T-1970: taken by `keepFill` too, so a fill is either read here or finds this case.
        await lockFill(tx, transferId);
        const fill = await knownFill(tx, transferId);
        if (fill) Object.assign(opened.payload, { vendorFill: fill, ...(reason === 'reserve_returned' ? { summary: FILLED_AND_RETURNED(transferId, last.provider) } : {}) });
        const fresh = await openCase(tx, opened);
        // T-1970: a case closed by hand while the conversion is still open is opened again.
        if (!fresh) await reopenCase(tx, transferId, dedupeKey, SYSTEM_ACTOR, now);
        const old = (
          await tx.query<{ id: string; assigned_to: string | null; assigned_at: string | Date | null }>(
            `update ops.case set status = 'dismissed', decided_by = 'system', decided_at = $2, decision_note = $3, resolved_at = $2, resolution = $3
              where dedupe_key = any($1::text[]) and status in ('open', 'investigating') returning id, assigned_to, assigned_at`,
            [replaced, now, note],
          )
        ).rows;
        if (!old.length) return;
        const next = (await tx.query<{ id: string }>('select id from ops.case where dedupe_key = $1', [dedupeKey])).rows[0]!.id;
        const worked = old.find((c) => c.assigned_to);
        if (fresh && worked) await tx.query(`update ops.case set assigned_to = $2, assigned_at = $3, status = 'investigating' where id = $1`, [next, worked.assigned_to, worked.assigned_at]);
        const inTx: Database = { query: tx.query, transaction: async (fn) => fn(tx) };
        for (const c of old) await new AuditService(inTx).record({ ...SYSTEM_ACTOR, action: 'case.supersede', subject: c.id, reason: note, payload: { kind: opened.kind, supersededBy: next, transferId } }, now);
      });
    } catch {
      // The case is retried on the next lap.
    }
  }

  /**
   * Settles with `journalId` only while it is in force, read under the transfer's row lock (T-1970). One that another request settled first is
   * answered as it is (T-2054).
   */
  private async settle(transferId: string, journalId: string, now: Date): Promise<Transfer> {
    try {
      return await this.d.transfers.apply(transferId, 'settle', now, {
        journalId,
        guard: async (tx, cur) => {
          if (cur.state === 'submitted' && !(await inForce(tx, journalId))) throw new SettlementReversed(transferId);
        },
      });
    } catch (e) {
      const cur = await this.d.transfers.get(transferId);
      if (cur?.state !== 'settled') throw e;
      return cur;
    }
  }

  /** A settlement reversed before the transfer settled: a case for finance, and the request is refused. Always throws. */
  private async onReversedSettlement(transferId: string, now: Date): Promise<never> {
    await this.flagUnclear(transferId, 'settlement_reversed', now);
    throw new SettlementReversed(transferId);
  }

  /**
   * The one way a conversion is failed (T-1233): `fail` FIRST, under the transfer's row lock, and the reserve is returned only after it committed.
   * The guard refuses when the settle journal exists (the caller settles with it) or when an attempt higher than `refusedAttempt` was recorded
   * (resolves to undefined: the caller replays the highest attempt). A transfer already settled or failed by another request is answered as it is
   * (a failed one has its reserve returned, guarded and idempotent). A shortage (T-2012) closes only a conversion with no reserve journal: with one
   * the guard refuses, undefined too, and the caller goes on from that reserve.
   */
  private async close(t: Transfer, code: string, reason: string, now: Date, refusedAttempt: 0 | 1 | 2): Promise<Transfer | undefined> {
    const key = t.idempotencyKey;
    // A conversion whose settle journal already posted has paid out: it is settled, never failed with its reserve returned.
    const posted = await standingSettlement(this.d.db, key);
    if (posted) return this.settle(t.id, posted, now);
    let failed: Transfer;
    try {
      failed = await this.d.transfers.apply(t.id, 'fail', now, {
        failureCode: code,
        reason,
        guard: async (tx, cur) => {
          if (cur.state !== 'submitted') return; // the state machine answers
          // A settlement journal, reversed or not, is a fill: never failed here, where its reserve could not be returned after it.
          const settlement = await settlementOf(tx, key);
          if (settlement) throw new CloseRefused(settlement.standing ? 'settled' : 'reversed');
          if ((await tx.query('select 1 from ops.fx_hedge_attempt where transfer_id = $1 and attempt > $2', [t.id, refusedAttempt])).rowCount > 0) throw new CloseRefused('attempt');
          if (code === 'INSUFFICIENT_FUNDS' && (await reserveOf(tx, key))) throw new CloseRefused('reserved');
          // T-1970: a kept fill that no journal books gets its case in the same transaction as the failure. `keepFill` takes this row lock
          // too, so a fill is either read here or finds the transfer failed.
          if (await knownFill(tx, t.id)) await openFillCase(tx, t, now);
        },
      });
    } catch (e) {
      if (e instanceof CloseRefused) {
        if (e.why !== 'settled') return undefined;
        // Reversed since the guard read it (T-1970): the caller goes on and finds it reversed.
        const again = await standingSettlement(this.d.db, key);
        return again ? this.settle(t.id, again, now) : undefined;
      }
      const cur = await this.d.transfers.get(t.id);
      if (cur?.state === 'settled') return cur;
      if (cur?.state !== 'failed') throw e;
      failed = cur; // another request failed it first
    }
    await this.unreserve(failed);
    return failed;
  }

  /** A replay of a failed conversion returns its reserve (guarded, idempotent: a crash between `fail` and the return is repaired here) before it answers. */
  private async failedReplay(t: Transfer): Promise<Error> {
    await this.unreserve(t);
    return failedConversion(t);
  }

  /**
   * Whether closing this key now would write a new marker: the member has nothing under it and has not closed it. It takes no lock, so it
   * is only good for the rate limit; `closeKey` decides again under the lock.
   */
  async wouldMarkClosed(partyId: string, key: string): Promise<boolean> {
    const own = await this.d.db.query('select 1 from ops.transfer where idempotency_key = $1 and from_party_id = $2', [key, partyId]);
    return own.rows.length === 0 && !(await isKeyClosed(this.d.db, partyId, key));
  }

  /**
   * POST /fx/conversions/close (T-1965): what the member's key did. With nothing of the member's under it, a write-once marker is written
   * under the key's lock, and no conversion is ever made under it from then on (`claim` and the insert in `convert` read it under the same
   * lock). The locked transaction only reads and writes that; a `created` conversion, which the vendor was never asked about, is failed after
   * it, and a `submitted` one is left to its retry and the sweep.
   */
  async closeKey(partyId: string, key: string, now: Date): Promise<FxCloseAnswer> {
    const own = await this.d.db.transaction(async (tx) => {
      await lockFxKey(tx, key);
      const found = (await tx.query<{ id: string; kind: string }>('select id, kind from ops.transfer where idempotency_key = $1 and from_party_id = $2', [key, partyId])).rows[0];
      if (!found) await putMarker(tx, { kind: FX_CLOSED_KEY_KIND, subjectId: closedKeySubject(partyId, key), value: 'closed' });
      return found;
    });
    if (!own) return { closed: true };
    if (own.kind !== 'fx') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another operation', { reason: 'other_operation' });
    let t = (await this.d.transfers.get(own.id))!;
    if (t.state === 'created') t = await this.failUnasked(t, now);
    if (t.state === 'failed') {
      await this.unreserve(t);
      return { closed: true };
    }
    if (t.state === 'created' || t.state === 'submitted') return { closed: false };
    return { closed: false, conversion: await this.settledView(t) };
  }

  /** Fails a conversion that is still `created` under its row lock; one that moved on meanwhile is handed back as it is. */
  private async failUnasked(t: Transfer, now: Date): Promise<Transfer> {
    try {
      return await this.failCreated(t.id, 'closed by the member before the vendor was asked', now);
    } catch (e) {
      if (!(e instanceof MovedOn)) throw e;
      return (await this.d.transfers.get(t.id))!;
    }
  }

  /** `fail` with QUOTE_EXPIRED, refused with `MovedOn` unless the row, read under its lock, is still `created`. Nothing is reserved yet. */
  private failCreated(id: string, reason: string, now: Date): Promise<Transfer> {
    return this.d.transfers.apply(id, 'fail', now, {
      failureCode: 'QUOTE_EXPIRED',
      reason,
      guard: async (_tx, cur) => {
        if (cur.state !== 'created') throw new MovedOn();
      },
    });
  }

  /** The quote this member's conversion under `key` spent, if any (the earliest when a defect ever left more than one). */
  private async spentQuoteId(partyId: string, key: string): Promise<string | undefined> {
    return (await this.d.db.query<{ id: string }>(`select id from ops.fx_quote where party_id = $1 and spent_key = $2 order by spent_at, id limit 1`, [partyId, key])).rows[0]?.id;
  }

  /**
   * Spends the quote under the key, once per key across members: the lock is on the key alone (`ops.transfer.idempotency_key` is global),
   * held only for this transaction. Refuses with 409 when the key already names a transfer that is not this member's conversion, or
   * another quote of this member already carries it; a quote spent by another conversion is QUOTE_EXPIRED as before.
   */
  private async claim(partyId: string, quoteId: string, key: string, now: Date): Promise<void> {
    await this.d.db.transaction(async (tx) => {
      await lockFxKey(tx, key);
      const owner = (await tx.query<{ kind: string; from_party_id: string | null }>(`select kind, from_party_id from ops.transfer where idempotency_key = $1`, [key])).rows[0];
      if (owner && (owner.kind !== 'fx' || owner.from_party_id !== partyId)) throw otherQuote(quoteId);
      if (!owner && (await isKeyClosed(tx, partyId, key))) throw startNewConversion();
      const rival = await tx.query(`select 1 from ops.fx_quote where party_id = $1 and spent_key = $2 and id <> $3 limit 1`, [partyId, key, quoteId]);
      if (rival.rowCount > 0) throw otherQuote(quoteId);
      const claimed = await tx.query(`update ops.fx_quote set spent_key = $2, spent_at = coalesce(spent_at, $3) where id = $1 and (spent_key is null or spent_key = $2)`, [quoteId, key, now]);
      if (claimed.rowCount === 0) throw new DomainError('QUOTE_EXPIRED', 'This quote is no longer available; get a fresh one', { quoteId });
    });
  }

  private async journalIdOf(key: string): Promise<string | undefined> {
    return (await this.d.db.query<{ id: string }>(`select id from ledger.journal where idempotency_key = $1`, [key])).rows[0]?.id;
  }

  /**
   * The amount from the wallet to `pending`, once, and only while the wallet holds it under its lock (T-2012). Short of it, the conversion ends
   * `failed`; one that another request with the key took further is not failed: this returns when it is reserved, and `Resolved` answers its end.
   */
  private async reserve(partyId: string, from: Money, t: Transfer, key: string, now: Date): Promise<void> {
    if (await this.journalIdOf(reserveKey(key))) return;
    const wallet = await this.d.accounts.memberAccount(partyId, 'wallet', from.currency);
    const pending = await this.d.accounts.memberAccount(partyId, 'pending', from.currency);
    // T-1965: only while the transfer is `submitted`, read under its row lock in the posting's own transaction: a close or the sweep that
    // failed it first leaves nothing to take, and one that comes after sees the reserve and returns it.
    const stillSubmitted = async (tx: SqlClient): Promise<void> => {
      const state = (await tx.query<{ state: string }>('select state from ops.transfer where id = $1 for update', [t.id])).rows[0]?.state;
      if (state !== 'submitted') throw new MovedOn();
    };
    try {
      await this.d.ledger.postNoOverdraft(
        {
          idempotencyKey: reserveKey(key),
          kind: FX_JOURNAL_KIND,
          transferId: t.id,
          effectiveAt: now,
          postings: [
            { accountId: wallet, currency: from.currency, amountMinor: from.minor },
            { accountId: pending, currency: from.currency, amountMinor: -from.minor },
          ],
          metadata: { workflowId: key, reason: 'conversion at the vendor (T-0546)' },
        },
        stillSubmitted,
      );
    } catch (e) {
      if (e instanceof DomainError && e.code === 'INSUFFICIENT_FUNDS') {
        const ended = await this.close(t, 'INSUFFICIENT_FUNDS', 'the purse no longer held the amount', now, 0);
        if (!ended) return;
        if (ended.failureCode === 'INSUFFICIENT_FUNDS') throw notEnough(e.extra);
        throw new Resolved(ended);
      }
      if (!(e instanceof MovedOn)) throw e;
      const cur = await this.d.transfers.get(t.id);
      if (cur?.state === 'settled') throw new Resolved(cur);
      if (cur?.state === 'failed') {
        await this.unreserve(cur);
        throw new Resolved(cur);
      }
      throw notClosable(t.id, `Cannot reserve for a conversion that is ${cur?.state ?? 'missing'}`);
    }
  }

  /**
   * Returns the reserve to the wallet, once (the reversal key is idempotent). Nothing to do when nothing was reserved, or when a journal
   * already reverses the reserve, under any key (T-1968): it is returned. The only way a conversion returns a reserve, and always guarded
   * (T-1233): under the transfer's row lock the transfer must be `failed` and have no `{key}:settle` journal, else IDEMPOTENCY_CONFLICT and
   * nothing posts, so a key never has both a settle and an unreserve journal.
   */
  private async unreserve(t: Transfer): Promise<void> {
    const key = t.idempotencyKey;
    const reserve = await reserveOf(this.d.db, key);
    if (!reserve || reserve.returned) return;
    try {
      await this.d.ledger.reverse(reserve.id, unreserveKey(key), {
        guard: async (tx) => {
          const cur = (await tx.query<{ state: string }>('select state from ops.transfer where id = $1 for update', [t.id])).rows[0]?.state;
          if (cur !== 'failed') throw new ReturnRefused(t.id, `Cannot return the reserve of a conversion that is ${cur ?? 'missing'}`);
          if ((await tx.query('select 1 from ledger.journal where idempotency_key = $1', [settleKey(key)])).rowCount > 0) throw new ReturnRefused(t.id, 'Cannot return the reserve of a conversion that has its settle journal');
        },
      });
    } catch (e) {
      // A correction reversed it while this waited for the row: it is returned.
      if (!(await reserveOf(this.d.db, key))?.returned) throw e;
    }
  }

  /** The member's plan's markup, or the default without an active plan. */
  async markupFor(partyId: string): Promise<bigint> {
    const m = await this.d.memberships.forMember(partyId);
    if (!m || m.status !== 'active') return DEFAULT_FX_MARKUP_BPS;
    const plan = await this.d.plans.get(m.planCode, m.planVersion);
    return plan?.fxMarkupBps ?? DEFAULT_FX_MARKUP_BPS;
  }

  /**
   * One journal, balanced per currency: the member's `from` purse pays into the FX position; the FX position
   * pays out the gross in `to` at the club rate, the member's `to` purse receives the total and fee income
   * the markup, when above zero. The vendor fill (its rate and amount) rides the metadata: the gap between it and the club
   * gross is fx_position's gain or loss, which reconciliation watches against the vendor's statement.
   */
  private async post(partyId: string, q: FxQuote, held: HeldQuote, conversionId: string, vendorRateScaled: bigint, vendorTotal: Money, transferId: string, key: string, now: Date, leg: { provider: string; attempt: number }) {
    const { from, total, markup, markupBps, rateScaled, quoteId } = q;
    // The from side pays out of the reserve (pending), which convert() posted before the vendor was called.
    const walletFrom = await this.d.accounts.memberAccount(partyId, 'pending', from.currency);
    const walletTo = await this.d.accounts.memberAccount(partyId, 'wallet', total.currency);
    const positionFrom = await this.d.accounts.systemAccount('fx_position', from.currency);
    const positionTo = await this.d.accounts.systemAccount('fx_position', total.currency);
    const gross = add(total, markup);
    return this.d.ledger.post(
      {
        idempotencyKey: settleKey(key),
        kind: FX_JOURNAL_KIND,
        transferId,
        effectiveAt: now,
        postings: [
          { accountId: walletFrom, currency: from.currency, amountMinor: from.minor },
          { accountId: positionFrom, currency: from.currency, amountMinor: -from.minor },
          { accountId: positionTo, currency: total.currency, amountMinor: gross.minor },
          { accountId: walletTo, currency: total.currency, amountMinor: -total.minor },
          ...(markup.minor > 0n ? [{ accountId: await this.d.accounts.systemAccount('fee_income', total.currency), currency: total.currency, amountMinor: -markup.minor }] : []),
        ],
        metadata: {
          fx_markup_bps: Number(markupBps),
          fx_rate_version: held.rateVersion,
          fx_rate_id: held.rateId,
          rateScaled: rateScaled.toString(),
          rate: rateString(rateScaled),
          quoteId,
          conversionId,
          fx_provider: leg.provider,
          fx_hedge_attempt: leg.attempt,
          from: toWire(from),
          total: toWire(total),
          markup: toWire(markup),
          vendor: { rateScaled: vendorRateScaled.toString(), rate: rateString(vendorRateScaled), total: toWire(vendorTotal) },
        },
      },
      // The settle journal posts only while the transfer is `submitted`, decided under its row lock (T-1233; not postNoOverdraft, whose
      // club-wide advisory lock on fx_position would serialise every settlement).
      async (tx) => {
        const cur = (await tx.query<{ state: string }>('select state from ops.transfer where id = $1 for update', [transferId])).rows[0]?.state;
        if (cur !== 'submitted') throw notClosable(transferId, `Cannot settle a conversion that is ${cur ?? 'missing'}`);
        // T-1968: decided here, under the row lock a correction of the reserve takes too.
        if (!(await reserveInForce(tx, key))) throw new NoReserve();
      },
    );
  }

  /** A replay of a settled conversion, on any instance, answers from its journal. */
  private async settledView(t: Transfer): Promise<FxConversionView> {
    const r = await this.d.db.query<{ metadata: { conversionId: string; quoteId: string; from: ReturnType<typeof toWire>; total: ReturnType<typeof toWire> } }>('select metadata from ledger.journal where idempotency_key = $1', [settleKey(t.idempotencyKey)]);
    const m = r.rows[0]?.metadata;
    if (!m) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This conversion settled without its journal', { transferId: t.id });
    return { conversionId: m.conversionId, quoteId: m.quoteId, from: m.from, total: m.total, status: 'settled' };
  }

  private async quoteById(quoteId: string): Promise<HeldQuote | undefined> {
    return toHeld((await this.d.db.query<QuoteRow>('select * from ops.fx_quote where id = $1', [quoteId])).rows[0]);
  }

  private async quoteByKey(partyId: string, key: string): Promise<HeldQuote | undefined> {
    return toHeld((await this.d.db.query<QuoteRow>('select * from ops.fx_quote where party_id = $1 and idempotency_key = $2', [partyId, key])).rows[0]);
  }
}

function toHeld(r: QuoteRow | undefined): HeldQuote | undefined {
  if (!r) return undefined;
  const quote: FxQuote = {
    quoteId: r.id,
    from: money(BigInt(r.from_minor), r.from_currency),
    to: r.to_currency,
    rateScaled: BigInt(r.rate_scaled),
    markupBps: BigInt(r.markup_bps),
    total: money(BigInt(r.total_minor), r.to_currency),
    markup: money(BigInt(r.markup_minor), r.to_currency),
    expiresAt: new Date(r.expires_at).toISOString(),
  };
  return { partyId: r.party_id, quote, rateId: r.rate_id, rateVersion: r.rate_version, quotedAt: new Date(r.created_at).toISOString(), ...(r.load_member_party_id ? { loadMemberPartyId: r.load_member_party_id } : {}), ...(r.spent_key ? { spentKey: r.spent_key } : {}) };
}

function parse(body: unknown): { from: Money; to: Currency } {
  const b = (body ?? {}) as { from?: unknown; to?: unknown };
  let from: Money;
  try {
    from = fromWire(b.from as { minor: string; currency: string });
  } catch {
    throw new DomainError('VALIDATION_FAILED', 'from must be { minor, currency } in USD or ILS');
  }
  if (from.minor <= 0n) throw new DomainError('VALIDATION_FAILED', 'Amount must be positive');
  if (from.minor > MAX_MINOR) throw tooLarge();
  if (b.to !== 'USD' && b.to !== 'ILS') throw new DomainError('VALIDATION_FAILED', 'to must be USD or ILS');
  if (b.to === from.currency) throw new DomainError('VALIDATION_FAILED', 'Pick a different currency to convert to');
  return { from, to: b.to };
}

/** One quote key names one use: a conversion, or a load of one member. */
function sameUse(h: HeldQuote, loadFor: string | undefined): HeldQuote {
  if (h.loadMemberPartyId !== loadFor) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another quote');
  return h;
}

function view(h: HeldQuote): FxQuoteView {
  const q = h.quote;
  return { quoteId: q.quoteId, from: toWire(q.from), total: toWire(q.total), markup: toWire(q.markup), markupBps: Number(q.markupBps), rate: rateString(q.rateScaled), rateVersion: h.rateVersion, quotedAt: h.quotedAt, expiresAt: q.expiresAt, ...(h.loadMemberPartyId ? { memberPartyId: h.loadMemberPartyId } : {}) };
}

/** `ops.workflow_marker` kind of a conversion key closed for good (T-1965): the subject is the per-diem close's, of member and key. Never deleted. */
export const FX_CLOSED_KEY_KIND = 'fx_conversion_key_closed';

/** By key alone: `ops.transfer.idempotency_key` is one across all members. Held until the transaction ends. */
const lockFxKey = async (tx: SqlClient, key: string): Promise<void> => {
  await tx.query(`select pg_advisory_xact_lock(hashtextextended('fx-claim:' || $1::text, 0))`, [key]);
};

const isKeyClosed = async (db: SqlClient, partyId: string, key: string): Promise<boolean> => (await getMarker(db, FX_CLOSED_KEY_KIND, closedKeySubject(partyId, key))) !== undefined;

const startNewConversion = (): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was closed; start a new conversion', { reason: 'start_new_conversion' });

/** One row of the sweep failed and the run goes on (T-1966): the error's name and code only, never its message. */
const warnSweepRow = (transferId: string, e: unknown): void => console.warn(JSON.stringify({ level: 'warn', event: 'fx_sweep_row_failed', transferId, error: e instanceof Error ? e.name : 'unknown', ...(e instanceof DomainError ? { code: e.code } : {}) }));

/** The conversion's reserve journal; `returned` once any journal reverses it (T-1968). The rule for ledger corrections reads it too. */
export const reserveOf = async (db: Pick<SqlClient, 'query'>, key: string): Promise<{ id: string; returned: boolean } | undefined> =>
  (await db.query<{ id: string; returned: boolean }>('select j.id, exists (select 1 from ledger.journal r where r.reverses_id = j.id) as returned from ledger.journal j where j.idempotency_key = $1', [reserveKey(key)])).rows[0];

/**
 * A journal is in force while no journal in force reverses it. `reverses_id` is unique, so the corrections of a journal form one
 * line, and the journal is in force when that line is of even length.
 */
export async function inForce(db: Pick<SqlClient, 'query'>, journalId: string): Promise<boolean> {
  const r = await db.query<{ in_force: boolean }>(
    `with recursive line(id, n) as (select $1::uuid, 0 union all select j.id, l.n + 1 from line l join ledger.journal j on j.reverses_id = l.id)
     select max(n) % 2 = 0 as in_force from line`,
    [journalId],
  );
  return r.rows[0]!.in_force;
}

/** The conversion's settlement journal, and whether it is in force or a correction has it out (T-1970): only one in force settles the transfer. */
export const settlementOf = async (db: Pick<SqlClient, 'query'>, key: string): Promise<{ id: string; standing: boolean } | undefined> => {
  const id = (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [settleKey(key)])).rows[0]?.id;
  return id ? { id, standing: await inForce(db, id) } : undefined;
};

const standingSettlement = async (db: Pick<SqlClient, 'query'>, key: string): Promise<string | undefined> => {
  const s = await settlementOf(db, key);
  return s?.standing ? s.id : undefined;
};

/** The vendor's fill of the highest attempt that has one, as finance is shown it (T-1970); the vendor's reference stays in ops.external_ref. */
export async function knownFill(db: Pick<SqlClient, 'query'>, transferId: string): Promise<{ total: ReturnType<typeof toWire>; rate: string } | undefined> {
  const r = (
    await db.query<{ rate_scaled: string; total_minor: string; currency: Currency }>(
      `select f.rate_scaled, f.total_minor, f.currency from ops.fx_hedge_fill f join ops.fx_hedge_attempt a on a.id = f.attempt_id where a.transfer_id = $1 order by a.attempt desc limit 1`,
      [transferId],
    )
  ).rows[0];
  return r ? { total: toWire(money(BigInt(r.total_minor), r.currency)), rate: rateString(BigInt(r.rate_scaled)) } : undefined;
}

/** Orders keeping a fill against opening the case that reports it (T-1970). Held until the transaction ends. */
const lockFill = async (tx: SqlClient, transferId: string): Promise<void> => {
  await tx.query(`select pg_advisory_xact_lock(hashtextextended('fx-fill:' || $1::text, 0))`, [transferId]);
};

const FILLED_AND_RETURNED = (id: string, provider: string): string => `Conversion ${id} asked of ${provider} has its reserve returned by a correction; ${provider} filled it, and nothing is settled`;

/**
 * T-1970: opens again a case (of a returned reserve or a reversed settlement) of a conversion still `submitted` that was closed by hand;
 * what was decided is kept in the payload. True when it did. In the caller's transaction; the transfer's row first, then the case's.
 */
export async function reopenCase(tx: SqlClient, transferId: string, dedupeKey: string, actor: { actorId: string; actorRole: string }, now: Date): Promise<boolean> {
  if ((await tx.query(`select 1 from ops.case where dedupe_key = $1 and status in ('resolved', 'dismissed')`, [dedupeKey])).rows.length === 0) return false;
  if ((await tx.query<{ state: string }>('select state from ops.transfer where id = $1 for update', [transferId])).rows[0]?.state !== 'submitted') return false;
  const fill = await knownFill(tx, transferId);
  const r = await tx.query<{ id: string }>(
    `update ops.case set status = case when assigned_to is null then 'open' else 'investigating' end,
            payload = payload || $2::jsonb || jsonb_build_object('reopened', jsonb_build_object('at', $3::text, 'was', status, 'resolution', resolution)),
            resolved_at = null, resolved_by = null, resolution = null, disposition = null, decided_by = null, decided_at = null, decision_note = null
      where dedupe_key = $1 and status in ('resolved', 'dismissed') returning id`,
    [dedupeKey, JSON.stringify(fill ? { vendorFill: fill } : {}), now.toISOString()],
  );
  if (!r.rows[0]) return false;
  const inTx: Database = { query: tx.query, transaction: async (fn) => fn(tx) };
  await new AuditService(inTx).record({ ...actor, action: 'case.reopen', subject: r.rows[0].id, reason: 'The conversion has not ended', payload: { kind: 'fx_conversion_unclear', transferId } }, now);
  return true;
}

const reserveInForce = async (db: Pick<SqlClient, 'query'>, key: string): Promise<boolean> => (await reserveOf(db, key))?.returned === false;

const supersededBy = (reason: UnclearReason): string => `Superseded by the ${reason} case of this conversion`;

/**
 * T-1970: the one case for a fill that no journal books, of a conversion that ended as not converted: finance says so from the vendor's
 * statement, or the vendor answers late. One per conversion.
 */
export async function openFillCase(db: SqlClient, t: Transfer, now: Date): Promise<void> {
  const last = (await db.query<{ id: string; provider: string }>('select id, provider from ops.fx_hedge_attempt where transfer_id = $1 order by attempt desc limit 1', [t.id])).rows[0];
  if (!last) return;
  const fill = await knownFill(db, t.id);
  await openCase(db, {
    kind: 'fx_conversion_unclear',
    dedupeKey: `${unclearKey(t.id)}:filled_after_end`,
    severity: 'high',
    now,
    payload: { transferId: t.id, ...(t.fromPartyId ? { partyId: t.fromPartyId } : {}), from: toWire(t.amount), reason: 'filled_after_end', provider: last.provider, hedgeAttemptId: last.id, summary: SUMMARY.filled_after_end(t.id, last.provider), ...(fill ? { vendorFill: fill } : {}) },
  });
}

/** The key already names a conversion of another quote, or another operation (T-1234). */
function otherQuote(quoteId: string): DomainError {
  return new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names a conversion of another quote', { quoteId });
}

/** The one answer of a purse that does not hold the amount. */
const notEnough = (extra: Record<string, unknown> | undefined): DomainError => new DomainError('INSUFFICIENT_FUNDS', 'Not enough in the purse to convert', extra);

/** A replay of a conversion that already failed answers as the first attempt did. */
function failedConversion(t: Transfer): DomainError {
  if (t.failureCode === 'INSUFFICIENT_FUNDS') return notEnough({ transferId: t.id });
  if (t.failureCode === 'QUOTE_EXPIRED' || t.failureCode === 'UNKNOWN_QUOTE') return new DomainError('QUOTE_EXPIRED', 'This conversion did not go through; get a fresh quote', { transferId: t.id });
  return new DomainError('VALIDATION_FAILED', 'This conversion did not go through', { transferId: t.id, failureCode: t.failureCode });
}

function mapFxError(e: unknown): Error {
  if (e instanceof FxError) {
    if (e.code === 'PROVIDER_UNAVAILABLE') return new DomainError('PROVIDER_UNAVAILABLE', 'Currency conversion is temporarily unavailable; try again with the same key');
    if (e.code === 'QUOTE_EXPIRED' || e.code === 'UNKNOWN_QUOTE') return new DomainError('QUOTE_EXPIRED', 'This quote is no longer available; get a fresh one');
    if (e.code === 'UNSUPPORTED_PAIR' || e.code === 'VALIDATION_FAILED') return new DomainError('VALIDATION_FAILED', e.message);
  }
  return e as Error;
}
