// Loads (T-0501, REQ-WAL-002; T-0502, REQ-WAL-003): a member tops up a purse by card, Apple Pay or
// Google Pay, or by ACH when funding.ach is on, through the FundingPort. Every load is a transfer of
// kind 'load' driven by the LoadWorkflow (SEQ-02), whose id is the member's Idempotency-Key; the vendor
// pull carries that same key, so a rerun after any failure finds the pull it already made: a rerun of a linked load reads it (`getLoad`) instead of pulling again, and a key reused for another load is refused (T-1421). Money lands
// only when the vendor confirms: the workflow posts one journal, partner_settlement → wallet, keyed
// `{workflowId}:settle`, so a webhook arriving after a synchronous success, or twice, changes nothing
// (REQ-LED-003). An ACH load the bank holds posts partner_settlement → pending under `{workflowId}:hold`
// (the member sees it "on hold until" the release date) and the worker's release job moves it to the
// wallet on that date under `{workflowId}:release`; an ACH return before then reverses the hold.
//
// A load credits the purse the member chooses (T-0517, REQ-WAL-006, ADR-007). When the instrument settles in
// the other currency, the load is priced once when it begins, at the club rate less the purse owner's plan
// markup like every conversion (ADR-014 decision 2, T-0519), and the
// price rides on the transfer: settle, hold and release book partner_settlement in the instrument currency,
// fx_position in both, and the purse in its own currency, so no replay or late webhook ever re-prices it.
// With no valid club rate the load is refused before the vendor is asked for anything.
//
// A US institution's ACH pull (T-0617, REQ-INS-009) is the same workflow with the institution as payer and
// payee: a transfer of kind 'deposit', held in the institution's own `pending` account and released into its
// `institution_master`, so the release job, the webhook and a return during the hold all apply unchanged. Its
// settlement and release journals are kind 'deposit' and carry the institution, as the monthly export reads them.
//
// The journals of one load take turns (T-1996): each of settle, hold and release, the reversal of each, and every state they lead to is written
// under the lock of the load's `ops.transfer` row, after reading there the row's state and the journals already posted (`LoadJournals`). So a
// submitted load carries a settle or a hold, never both; a failure reverses whatever stands before it is recorded; and a load with a reversed
// journal can only fail. A run that stops in between leaves a journal the next call finishes or a reversal the next failure completes. While such a load is
// read as paid, nothing is posted or settled on it and finance has one case (`toldReversed`, T-2159).
//
// A load whose request got no answer (T-2024) stays `submitted` with no vendor reference. Every request to the vendor is noted first, under the lock of
// the load's row (`noteSend`), and the sweep looks the load up by its key (`findUnlinked`): found, it is linked and goes on; not there, and the last
// request long enough ago, it fails under the same lock. So a request and that decision never cross, and an ended load is never sent.
//
// A hosted load on the per-diem rail (T-2087, REQ-WAL-016) posts none of these journals: `settle`, `hold`, `release` and `fail` hand it to
// per-diem-load.ts as their first step. `begin` chooses the rail once, with the `load_rail` marker.
//
// `runLoad` is the deterministic workflow body, pure over `LoadActivities`, so the scheduler (ADR-002) runs
// it and tests drive it without a vendor; `LoadService` is both the activities and the HTTP-facing entry. The vendor's
// client secret leaves in the response and is never stored or logged. A hosted load (T-1430) carries the payer's consent from the body and
// their IP from the connection, and answers with the vendor's payment page.
import { DomainError, fromWire, isUuidShape, toWire, type Currency, type Posting } from '@zuz/domain';
import { FundingError, isHttpsUrl, isPublicIp, type FundingAccountPort, type FundingCreditPort, type FundingPort, type Load as VendorLoad, type LoadAction } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { MembershipService } from '../billing/memberships.ts';
import type { Database, SqlClient } from '../db.ts';
import type { RateService } from '../fx/rates.ts';
import type { AccountService } from '../ledger/accounts.ts';
import type { PostedJournal, PostgresLedger } from '../ledger/post.ts';
import { openCase } from '../ops/cases.ts';
import { entityOf, linkRef, refOf } from '../ops/external-ref.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import type { Transfer, TransferConversion, TransferService } from '../transfers/service.ts';
import { holdKey, releaseKey, settleKey } from '../transfers/journal-keys.ts';
import type { InboundEvent } from '../webhooks/store.ts';
import type { WebhookVerifier } from '../webhooks/verify.ts';
import { anyClosed, MEMBER_CLOSED } from './member-closed.ts';
import { ClosedRaceLost, closedCaseKey, closedGuard, closedKey, closedRefundKey, countedRefund, failGuard, isClosedLoad, MemberClosedError, openClosedLateReturnCase, openClosedReturnedCase, refuseClosed, returnGuard, type ClosedVendor } from './load-closed.ts';
import type { HostedPayer } from './load-payer.ts';
import type { Payable, PaymentReturn, PayPageLinks } from './pay-page.ts';
import { contactRef, ensureFundingAccount, fundingAccountKey, type FundingDetails } from './load-accounts.ts';
import { ENDED_UNPAID, livePaymentIds, NO_CHARGE_FOUND, openLateCase, openPaidAfterFailureCase, openPaidTwiceCase, openReturnedCase, openUnknownLoadCase, PAGE_EXPIRED, unknownLoadOpen } from './load-cases.ts';
import { creditAttemptState, creditKey, creditMayHaveMoved, creditStep, recordCreditBegan, recordCreditOutcome, type CreditOutcome } from './load-credit.ts';
import { credited, conversionMetadata, eventIdOf, institutionMetadata, journalKind, loadState, mapFundingError } from './load-model.ts';
import { CANNOT_LOAD } from './load-permission.ts';
import { claimQuote, destination, legs, loadedByQuote, parse, price, quoteSpentBy } from './load-pricing.ts';
import { PerDiemLoads, RAIL_RECHECK_MS, type PerDiemRailBinding } from './per-diem-load.ts';
import { perDiemRailSql } from './per-diem-topup.ts';
import {
  ACH_FLAG, applyVendorState, FUNDING_PROVIDER, HELD_RECHECK_MS, HOLD_JOURNAL_KIND, INSTITUTION_DEPOSIT_JOURNAL_KIND, LOAD_JOURNAL_KIND, LOAD_METHODS, LoadMoved, PURSE_CURRENCIES, RELEASE_JOURNAL_KIND, runLoad, WALLET_FLAG,
  type LoadActivities, type LoadInput, type LoadRun, type LoadState, type LoadView,
} from './load-workflow.ts';

// The public surface of this file is unchanged (T-0764): what moved to load-workflow.ts and load-model.ts is re-exported by name, so every
// importer, the worker through `@zuz/api/wallet/loads` included, keeps importing from here.
export { ACH_FLAG, applyVendorState, FUNDING_PROVIDER, HELD_RECHECK_MS, HOLD_JOURNAL_KIND, INSTITUTION_DEPOSIT_JOURNAL_KIND, LOAD_JOURNAL_KIND, LOAD_METHODS, PURSE_CURRENCIES, RELEASE_JOURNAL_KIND, runLoad, WALLET_FLAG };
export type { LoadActivities, LoadInput, LoadRun, LoadState, LoadView };
export { loadState };
export { holdKey, releaseKey, settleKey };
// The credit phase moved to load-credit.ts (T-0766); its public names are re-exported so every importer keeps importing from here.
export { creditAttemptState, creditKey, recordCreditBegan, recordCreditOutcome };
export type { CreditOutcome };
// The funding-account step and the pricing, legs and parsing moved to load-accounts.ts and load-pricing.ts (T-0767); the public names stay exported from here.
export { fundingAccountKey };
export type { FundingDetails };

/** A lapsed hosted page is expired only this long after its stamped `expiresAt`, on the worker's clock: the payer may be mid-checkout, and Crowded cannot close the page (T-1460). */
export const EXPIRY_GRACE_MS = 30 * 60_000;
/** How long after its expiry the sweep keeps re-reading an expired load, for a payment that came late (T-1460). */
export const LATE_PAYMENT_WATCH_MS = 7 * 24 * 3_600_000;
export { NO_CHARGE_FOUND };
/** "The vendor has no such load" ends a load only when the vendor was last asked for it at least this long before the look (T-2024): a request still on its way may charge. */
export const SEND_SETTLED_MS = 30 * 60_000;
/** A load still `submitted` this long after it was made, that nobody can look up or that auto-reload waits for, is a case for finance (T-2024). */
export const UNANSWERED_CASE_AFTER_MS = 24 * 3_600_000;
/** A member's read asks the vendor about one load at most this often (T-2158); between asks the stored state is answered. */
const MEMBER_READ_RECHECK_MS = 10_000;
/** Where a load stands after a look at it, and what the vendor still waits for. */
type Standing = Omit<LoadRun, 'workflowId' | 'replayed'>;
/** The vendor statuses that mean a payer paid, or is paying, a page we expired. */
const PAID_STATUSES = new Set<string>(['succeeded', 'on_hold', 'processing']);
/** The vendor statuses that mean it has the payer's money: collected, or held for the bank. */
const COLLECTED_STATUSES = new Set<string>(['succeeded', 'on_hold']);
/** What a look at the vendor said of a load, as far as the caller has it. */
interface VendorSays {
  status: string;
  loadId?: string;
  ids?: readonly string[];
}

/** Still `submitted`, `UNANSWERED_CASE_AFTER_MS` after it was made. */
const aged = (t: Transfer, now: Date): boolean => t.state === 'submitted' && now.getTime() - Date.parse(t.createdAt) >= UNANSWERED_CASE_AFTER_MS;

/** Thrown inside `failUnpaid`'s guard when a settle, hold or `:closed` journal exists, the row moved or the caller's own check fails: the load is not failed (T-1460). */
class ExpiryRaceLost extends Error {}
/** Thrown by the settle and hold journals' load-row guard when the sweep failed the load as unpaid first (T-1460, T-2024). */
class LoadExpired extends Error {}

/** Thrown by the settle and hold journals' guard when the other of the two is posted: that one is finished instead (T-1996). */
class OtherJournalPosted extends Error {}
/** Thrown by a reversal's guard when the load has already ended: there is nothing to fail (T-1996). */
class LoadEnded extends Error {}

type LoadStep = 'settle' | 'hold' | 'release';
/** One posted journal of a load. `reversed` is read from `reverses_id`, so a reversal under any key counts. */
interface LoadJournal {
  id: string;
  reversed: boolean;
  holdUntil: string | null;
}
type LoadJournals = Partial<Record<LoadStep, LoadJournal>>;
const STEPS: readonly LoadStep[] = ['settle', 'hold', 'release'];
const keyOf: Readonly<Record<LoadStep, (workflowId: string) => string>> = { settle: settleKey, hold: holdKey, release: releaseKey };
const loadJournals = async (db: Pick<SqlClient, 'query'>, load: Transfer): Promise<LoadJournals> => {
  const keys = STEPS.map((s) => keyOf[s](load.idempotencyKey));
  const rows = (await db.query<{ key: string; id: string; reversed: boolean; hold_until: string | null }>(
    `select j.idempotency_key as key, j.id, j.metadata->>'holdUntil' as hold_until, exists (select 1 from ledger.journal r where r.reverses_id = j.id) as reversed
       from ledger.journal j where j.idempotency_key = any($1::text[])`, [keys])).rows;
  return Object.fromEntries(rows.map((r) => [STEPS[keys.indexOf(r.key)]!, { id: r.id, reversed: r.reversed, holdUntil: r.hold_until }]));
};
const standing = (j: LoadJournal | undefined): j is LoadJournal => j !== undefined && !j.reversed;
/** A reversed journal means a failure began: the load only fails from here, and nothing is posted or settled on it. */
const refuseReversed = (posted: LoadJournals): void => {
  for (const s of STEPS) if (posted[s]?.reversed) throw new DomainError('IDEMPOTENCY_CONFLICT', `The ${s} was already reversed`);
};
const LIVE: ReadonlySet<string> = new Set(['submitted', 'pending_hold', 'pending']);
/** The load's own row, `for update`: the same lock statement as `lockLoad` (load-closed.ts), before the balance rows. What is read after it is what the others committed. */
const lockedLoad = async (tx: SqlClient, load: Transfer): Promise<{ state: string; failure_code: string | null } | undefined> =>
  (await tx.query<{ state: string; failure_code: string | null }>('select state, failure_code from ops.transfer where id = $1 for update', [load.id])).rows[0];

/**
 * The guard of the `load` and `load_hold` journals on the load's own row (T-1460), taken after the member's user row (`closedGuard`). The row must be
 * `submitted`, nothing of it reversed and the other of the two journals not posted (T-1996). Its own journal standing is no refusal: that one answers
 * by its key, before this guard or at the insert.
 */
const submittedGuard = (load: Transfer, step: 'settle' | 'hold') => async (tx: SqlClient): Promise<void> => {
  const row = await lockedLoad(tx, load);
  if (row?.state === 'failed' && ENDED_UNPAID.has(row.failure_code)) throw new LoadExpired();
  if (row?.state !== 'submitted') throw new DomainError('IDEMPOTENCY_CONFLICT', `Cannot ${step} a load that is ${row?.state ?? 'missing'}`);
  const posted = await loadJournals(tx, load);
  refuseReversed(posted);
  if (posted[step === 'settle' ? 'hold' : 'settle']) throw new OtherJournalPosted();
};
/** The guard of the `load_release` journal (T-1996), after `closedGuard` like the other two: the load is still held and its hold is not reversed. */
const heldGuard = (load: Transfer) => async (tx: SqlClient): Promise<void> => {
  const state = (await lockedLoad(tx, load))?.state;
  if (state !== 'pending_hold' && state !== 'pending') throw new DomainError('IDEMPOTENCY_CONFLICT', `Cannot release a load that is ${state ?? 'missing'}`);
  refuseReversed(await loadJournals(tx, load));
};
/**
 * The turn of a vendor credit (T-1996): the load's own guard of the journal it is for, so nothing is credited for a load whose state or journals refuse
 * that journal, and nothing for a load a closed member's refusal already booked to suspense (that refusal may refund it). A closure is not read here.
 */
const creditTurn = (load: Transfer, journalGuard: (tx: SqlClient) => Promise<void>) => async (tx: SqlClient): Promise<void> => {
  await journalGuard(tx);
  if ((await tx.query('select 1 from ledger.journal where idempotency_key = $1', [closedKey(load.idempotencyKey)])).rows[0]) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The load was refused for a closed member');
};
/** The guard of the reversals a failure posts (T-1996): only a load that has not ended is failed, so a settled one keeps its journals. */
const liveLoadGuard = (load: Transfer) => async (tx: SqlClient): Promise<void> => {
  if (!LIVE.has((await lockedLoad(tx, load))?.state ?? 'missing')) throw new LoadEnded();
};
/** The guard of the held, pending and settled states (`apply` holds the row): none is recorded over a reversed journal (T-1996). */
const unreversedGuard = async (tx: SqlClient, current: Transfer): Promise<void> => refuseReversed(await loadJournals(tx, current));
/** The guard of the failed state (`apply` holds the row): a journal that still stands sends the failure back to decide again (T-1996). */
const nothingStandsGuard = async (tx: SqlClient, current: Transfer): Promise<void> => {
  if (LIVE.has(current.state) && Object.values(await loadJournals(tx, current)).some(standing)) throw new ClosedRaceLost('stale');
};
const both = (a: ((tx: SqlClient) => Promise<void>) | undefined, b: (tx: SqlClient) => Promise<void>) => async (tx: SqlClient): Promise<void> => {
  if (a) await a(tx);
  await b(tx);
};

const FAMILY_MARKER = 'load_method_family';
/** The enrolment a hosted load was admitted through, pinned to its transfer (T-1450). Write-once; holds our enrolment uuid, never a vendor id. */
const ENROLMENT_MARKER = 'load_hosted_enrolment';
/** One row for each request to the vendor for a load (T-2024), written before it: the value is the provider asked, `created_at` the database's clock then. */
const SENT_MARKER = 'load_sent';
const KEY_REUSED = () => new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another load');
/** card, Apple Pay and Google Pay are one family, ACH and RTP another, and hosted (the payer picks on the vendor's page) its own. */
const methodFamily = (m: LoadInput['method']): 'card' | 'bank' | 'hosted' => {
  switch (m) {
    case 'card':
    case 'apple_pay':
    case 'google_pay':
      return 'card';
    case 'ach':
    case 'rtp':
      return 'bank';
    case 'hosted':
      return 'hosted';
    default: {
      const never: never = m;
      throw new Error(`unknown load method ${String(never)}`);
    }
  }
};

interface Deps {
  db: Database;
  port: FundingPort;
  ledger: PostgresLedger;
  accounts: AccountService;
  transfers: TransferService;
  memberships: MembershipService;
  flags: FeatureFlags;
  /** Registry provider name, the key space of ops.external_ref. */
  provider: string;
  /** The club rates a cross-currency load converts at; without them only same-currency loads go. */
  rates?: Pick<RateService, 'rateFor'>;
  /** The purse owner's plan markup in basis points (FxService.markupFor); conversions need it beside the rates. */
  markups?: { markupFor(partyId: string): Promise<bigint> };
  /** The funding binding's account capability (T-0740). With `details`, a hosted load makes the payer's contact and wallet account first; without either, the hosted method answers FEATURE_OFF. (Named apart from `accounts`, the ledger's.) */
  fundingAccounts?: FundingAccountPort;
  /** The member's own funding details (T-0738's reader); `undefined` when none were given. Personal data: never logged, thrown or stored by this class. */
  details?: { read(partyId: string): Promise<FundingDetails | undefined> };
  /** The funding binding's credit capability (T-0705, found by `isFundingCreditPort`). Without it a load posts the journals it always posted. */
  credit?: FundingCreditPort;
  /** The per-diem payer source (T-1450). With it a hosted load is admitted through the payer's enrolment and `fundingAccounts`/`details` are not used. */
  hostedPayer?: HostedPayer;
  /** The per-diem binding a load on the per-diem rail is topped up through (T-2087). Without it no load is put on that rail. */
  perDiemRail?: PerDiemRailBinding;
  /** The funding binding takes hosted loads only (Crowded): any other method is refused in `begin`, before a transfer exists (T-1450). */
  hostedOnly?: boolean;
  /** Our own payment page (T-2083). With it, a page that can be framed is answered as an address of ours; without it, or for any other page, the vendor's is. */
  payPage?: Pick<PayPageLinks, 'urlFor'>;
  /** Our two pages a hosted payment ends on (T-2096), from configuration and never from a request. Without them the vendor is given no return address. */
  paymentReturn?: PaymentReturn;
}

export class LoadService implements LoadActivities {
  private readonly d: Deps;
  private reads = 0;
  private credits = 0;
  private refusals = 0;
  private readonly perDiem: PerDiemLoads;
  constructor(d: Deps) {
    this.d = d;
    this.perDiem = new PerDiemLoads(d, d.perDiemRail, this);
  }

  /** What the closed-load refund poll (T-1352) posts and reads with: the same ledger, accounts, transfers and funding provider this service uses. */
  get closedRefundDeps(): { db: Database; ledger: PostgresLedger; accounts: AccountService; transfers: TransferService; provider: string } {
    const { db, ledger, accounts, transfers, provider } = this.d;
    return { db, ledger, accounts, transfers, provider };
  }

  /** How many vendor credits answered `credited` in this process, and how many were refused (a new refusal, not a load a case already holds); a sweep reports the difference (T-0705). */
  get creditedCount(): number {
    return this.credits;
  }

  get refusedCount(): number {
    return this.refusals;
  }

  /** How many times this process has asked the vendor about a held load (the release step); a sweep reports the difference over its run (T-0681). */
  get vendorReads(): number {
    return this.reads;
  }

  /** POST /loads: the gate, the eligibility, then the workflow, synchronously, so the payment sheet's secret can go back. */
  async request(payerPartyId: string, body: unknown, key: string, now: Date, from?: { payerIp?: string }): Promise<LoadView> {
    if (!(await this.d.flags.isOn(WALLET_FLAG))) throw new DomainError('FEATURE_OFF', 'The wallet is not enabled');
    let input = await this.parse(payerPartyId, body);
    if (input.method === 'hosted') {
      // The payer's address is the connection's, and the one both vendors accept (`isPublicIp`): refused here, before anything is made or asked.
      if (from?.payerIp === undefined || !isPublicIp(from.payerIp)) throw new DomainError('VALIDATION_FAILED', 'Your network address could not be read; try again');
      const back = this.d.paymentReturn;
      input = { ...input, hosted: { payerIp: from.payerIp, userConsented: true, ...(back ? { successUrl: back.done, failureUrl: back.notCompleted } : {}) } };
    }
    // A closed member or payer (T-1349): the unfunded-member answer, before the account gate so a hosted load makes no vendor call either.
    if (await this.closedParty(input)) throw new DomainError('FORBIDDEN', CANNOT_LOAD);
    // The account gate runs before the transfer begins: a refused member leaves nothing behind.
    if (input.method === 'hosted') {
      const payer = this.d.hostedPayer;
      if (!payer) await this.ensureFundingAccount(input.payerPartyId, now);
      else {
        // A load that has begun carries its pinned enrolment and is never re-admitted: a later enrolment or KYB change cannot refuse it (T-1450).
        const begun = await this.d.transfers.byKey(key);
        if (!begun || (await getMarker(this.d.db, ENROLMENT_MARKER, begun.id)) === undefined) input = { ...input, hostedEnrolment: await payer.admit(input.payerPartyId, input.enrolmentId) };
      }
    }
    const run = await runLoad(this, input, key, now);
    return this.onOurPage(this.view(run), run.action, now);
  }

  /** The view with our own page's address in place of the vendor's, where the vendor's page can be framed (T-2083). */
  private async onOurPage(view: LoadView, action: LoadAction | undefined, now: Date): Promise<LoadView> {
    if (!view.action || !action?.embedUrl || !this.d.payPage || !(await this.d.flags.isOn(ACH_FLAG))) return view;
    const url = this.d.payPage.urlFor(view.id, view.action.expiresAt, now);
    return url ? { ...view, action: { ...view.action, url } } : view;
  }

  /** The payer of the load a page token names, from our own record (T-2383); undefined where the id names no load. */
  async payerOf(id: string): Promise<string | undefined> {
    const t = await this.d.transfers.get(id);
    return t?.kind === 'load' ? t.fromPartyId : undefined;
  }

  /**
   * What our payment page frames for a load (T-2083): the vendor's page as it answers now, or undefined when there is nothing left to pay. The id comes
   * from a token this API signed. It only reads: a payment seen here is settled by the webhook, the sweep or the member's own read.
   */
  async payable(id: string, now: Date): Promise<Payable | undefined> {
    const t = await this.d.transfers.get(id);
    const loadId = t?.kind === 'load' && t.state === 'submitted' ? await this.vendorLoadOf(t.id) : undefined;
    if (!t || !loadId) return undefined;
    const { status, action, amount } = await this.readLoad(t, loadId);
    if (status !== 'requires_action' || !action?.embedUrl || (action.expiresAt && now.getTime() >= Date.parse(action.expiresAt))) return undefined;
    return { embedUrl: action.embedUrl, amount };
  }

  // ---- the member's read (T-2158) ----

  /**
   * GET /loads/{id}: the `Load` of a load the caller made; anything else is NOT_FOUND. It never carries the card sheet's client secret, and carries
   * the payment page only while the payer can still finish on it. No flag: a load made before `wallet.enabled` went off is still followed.
   */
  async read(partyId: string, id: string, now: Date): Promise<LoadView> {
    const t = isUuidShape(id) ? await this.d.transfers.get(id) : undefined;
    if (t?.kind !== 'load' || t.fromPartyId !== partyId) throw new DomainError('NOT_FOUND', 'No such load');
    const { transfer, awaiting, action } = await this.lookAgain(t, now);
    const open = action && isHttpsUrl(action.url) && !(action.expiresAt && now.getTime() >= Date.parse(action.expiresAt)) ? action : undefined;
    return this.onOurPage(this.view({ workflowId: t.idempotencyKey, transfer, ...(awaiting ? { awaiting } : {}), ...(open ? { action: open } : {}) }), open, now);
  }

  /**
   * A `submitted` load with a vendor load (it waits for the payer or the vendor) is read there and moved as the sweep moves it; any other answers
   * as stored. The claim on `ops.load_check` is one statement, so reads at the same time ask once, and an ask by the sweep counts too. A vendor
   * that does not answer, or an answer that is refused, leaves the stored state.
   */
  private async lookAgain(t: Transfer, now: Date): Promise<Standing> {
    const loadId = t.state === 'submitted' ? await this.vendorLoadOf(t.id) : undefined;
    if (!loadId) return { transfer: t };
    const claim = await this.d.db.query(
      `insert into ops.load_check (transfer_id, last_asked_at) values ($1, $2) on conflict (transfer_id) do update set last_asked_at = excluded.last_asked_at where ops.load_check.last_asked_at <= $3`,
      [t.id, now, new Date(now.getTime() - MEMBER_READ_RECHECK_MS)]);
    if (claim.rowCount === 0) return { transfer: t };
    try {
      return (await this.readAndApply(loadId, now)) ?? { transfer: t };
    } catch (e) {
      if (!(e instanceof FundingError || e instanceof DomainError)) throw e;
      return { transfer: (await this.d.transfers.get(t.id)) ?? t };
    }
  }

  // ---- activities ----

  /** A replay finds its transfer and keeps its price; a first run prices the conversion before anything exists. */
  async begin(input: LoadInput, workflowId: string, now: Date): Promise<Transfer> {
    const found = await this.d.transfers.byKey(workflowId);
    // A hosted-only binding refuses every other method before a transfer exists, whoever asks (request, auto-reload, the institution ACH pull); a replay of one begun earlier is not refused.
    if (!found && this.d.hostedOnly && input.method !== 'hosted') throw new DomainError('VALIDATION_FAILED', 'This funding method is not supported');
    // No new load for a closed member or payer, whoever creates it (auto-reload included); a replay of an existing load is settlement's to refuse (T-1351).
    if (!found && (await this.closedParty(input))) throw new DomainError('FORBIDDEN', CANNOT_LOAD);
    const onPerDiem = await this.perDiem.wanted(input);
    if (!found && onPerDiem) this.perDiem.assertTakes(input);
    const kind = input.kind ?? 'load';
    const t = found ?? (await this.create(input, kind, workflowId, now));
    // The order is fixed (T-1421), on the transfer held, found or created (a lost create race hands back the winner's): the kind, then the
    // payer, member and amount, and only then the method family, so a refused request never writes the family marker.
    if (t.kind !== kind) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another operation');
    if (t.fromPartyId !== input.payerPartyId || t.toPartyId !== input.memberPartyId || t.amount.minor !== input.amount.minor || t.amount.currency !== input.amount.currency) throw KEY_REUSED();
    if (input.quoteId !== undefined ? !(await quoteSpentBy(this.d.db, input.quoteId, workflowId)) : await loadedByQuote(this.d.db, input.payerPartyId, workflowId)) throw KEY_REUSED();
    // First writer wins; a transfer with no marker (made before T-1421, or whose run stopped after the create) takes the next request's family.
    const family = methodFamily(input.method);
    if (!(await putMarker(this.d.db, { kind: FAMILY_MARKER, subjectId: t.id, value: family })) && (await getMarker(this.d.db, FAMILY_MARKER, t.id)) !== family) throw KEY_REUSED();
    // The rail before the enrolment (T-2087): a run that stops between the two is admitted again and finds the rail it chose.
    if (onPerDiem) await this.perDiem.choose(t);
    // Last, after every check above, so a refused request pins nothing; first writer wins and a later value is ignored. Before `submit`: no pull without the pin.
    if (input.hostedEnrolment) await putMarker(this.d.db, { kind: ENROLMENT_MARKER, subjectId: t.id, value: input.hostedEnrolment });
    // A request that names an enrolment goes on only with the one pinned (T-1780), read back after the write: of two requests at once, the one whose pin lost stops here.
    if (input.enrolmentId !== undefined && (await getMarker(this.d.db, ENROLMENT_MARKER, t.id)) !== input.enrolmentId) throw KEY_REUSED();
    return t;
  }

  /**
   * Prices and inserts a new load. A refused quote is answered only while the key names no transfer (T-2060): another request of this key may
   * have made one since `begin` looked, and then this one is its replay.
   */
  private async create(input: LoadInput, kind: 'load' | 'deposit', workflowId: string, now: Date): Promise<Transfer> {
    try {
      const conversion = await this.price(input, now, workflowId);
      return await this.d.transfers.create({ idempotencyKey: workflowId, kind, fromPartyId: input.payerPartyId, toPartyId: input.memberPartyId, amount: input.amount, ...(conversion ? { conversion } : {}) }, now, input.quoteId === undefined ? undefined : claimQuote(input.quoteId, workflowId, now));
    } catch (e) {
      const made = e instanceof DomainError && e.code === 'QUOTE_EXPIRED' ? await this.d.transfers.byKey(workflowId) : undefined;
      if (!made) throw e;
      return made;
    }
  }

  linkedLoad(transfer: Transfer): Promise<string | undefined> {
    return this.vendorLoadOf(transfer.id);
  }

  /** A replay's read of the load it is linked to: the vendor's answer must be the transfer's own amount; an unknown load is a 409, with no pull and no case. */
  async readLoad(transfer: Transfer, loadId: string): Promise<VendorLoad> {
    let load: VendorLoad;
    try {
      load = await this.d.port.getLoad(loadId);
    } catch (e) {
      if (e instanceof FundingError && e.code === 'UNKNOWN_LOAD') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This load could not be found at the funding provider');
      throw mapFundingError(e);
    }
    if (load.amount.minor !== transfer.amount.minor || load.amount.currency !== transfer.amount.currency) throw new DomainError('VALIDATION_FAILED', 'The vendor load differs from the transfer');
    return load;
  }

  /** True when the member or payer of a plain load is closed; an institution deposit's payee is not a member and is not checked. */
  private async closedParty(input: LoadInput): Promise<boolean> {
    if ((input.kind ?? 'load') === 'deposit') return false;
    return anyClosed(this.d.db, [input.memberPartyId, input.payerPartyId]);
  }

  submit(transfer: Transfer, now: Date): Promise<Transfer> {
    // The first request is noted with the state, so every `submitted` load says which provider it is for.
    return this.d.transfers.apply(transfer.id, 'submit', now, { guard: (tx, t) => this.recordSend(tx, t) });
  }

  /** Notes a request to the vendor, in a transaction that holds the load's row. Refused when another provider was asked before, or has the load: it may have charged. */
  private async recordSend(tx: SqlClient, t: Transfer): Promise<void> {
    const r = await tx.query(
      `insert into ops.workflow_marker (kind, subject_id, seq, value, created_at)
         select $1::text, $2::uuid, coalesce(max(seq) + 1, 0), $3::text, clock_timestamp() from ops.workflow_marker where kind = $1::text and subject_id = $2::uuid
         having coalesce(bool_and(value = $3::text), true) and not exists (select 1 from ops.external_ref where entity_type = 'transfer' and entity_id = $2::uuid and provider <> $3::text)`,
      [SENT_MARKER, t.id, this.d.provider]);
    if (r.rowCount === 0) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This load is with another funding provider');
  }

  /** Right before the vendor is asked for a load: the request is noted and committed, and a load that is no longer `submitted` is not asked for (`LoadMoved`). */
  private async noteSend(workflowId: string): Promise<void> {
    const t = await this.d.transfers.byKey(workflowId);
    if (!t) throw new Error('A load is asked for only after its transfer exists');
    await this.d.db.transaction(async (tx) => {
      await lockedLoad(tx, t);
      const current = (await this.d.transfers.get(t.id, tx))!;
      if (current.state !== 'submitted') throw new LoadMoved(current);
      await this.recordSend(tx, current);
    });
  }

  async pull(input: LoadInput, workflowId: string): Promise<VendorLoad> {
    // A hosted load is paid by the payer's contact at the vendor (`c:<id>`), not by our party id; every other method keeps the party id.
    const customerId = input.method === 'hosted' ? await this.hostedCustomer(input.payerPartyId, workflowId) : input.payerPartyId;
    await this.noteSend(workflowId);
    try {
      return await this.d.port.createLoad({ customerId, method: input.method, amount: input.amount, ...(input.paymentMethodId ? { paymentMethodId: input.paymentMethodId } : {}), ...(input.method === 'hosted' && input.hosted ? { hosted: input.hosted } : {}) }, workflowId);
    } catch (e) {
      if (e instanceof FundingError && e.code === 'DECLINED') throw e;
      throw mapFundingError(e);
    }
  }

  /** The payer's id at the vendor: the pinned enrolment's owner ref with a per-diem payer source (no status, count or KYB check), else the payer's contact. */
  private async hostedCustomer(payerPartyId: string, workflowId: string): Promise<string> {
    const payer = this.d.hostedPayer;
    if (!payer) return this.contactRef(payerPartyId);
    const t = await this.d.transfers.byKey(workflowId);
    const enrolment = t ? await getMarker(this.d.db, ENROLMENT_MARKER, t.id) : undefined;
    const owner = enrolment ? await payer.ownerRef(enrolment) : undefined;
    if (!owner) throw new Error('A hosted load has no pinned payer');
    return owner;
  }

  private async contactRef(partyId: string): Promise<string> {
    return contactRef(this.d, partyId);
  }

  /**
   * The payer's contact and wallet account at the vendor, made once (T-0740, ADR-018 A1/A2). The refs in ops.external_ref are read first, so
   * the second hosted load asks nobody; otherwise the details are read, `ensureAccount` runs under `funding-account:{partyId}`, and both
   * refs are written. The vendor is the KYC authority: a rejected, archived, frozen or closed answer refuses the load, naming the status only.
   */
  private async ensureFundingAccount(partyId: string, now: Date): Promise<void> {
    await ensureFundingAccount(this.d, partyId, now);
  }

  async link(transfer: Transfer, load: VendorLoad): Promise<void> {
    await linkRef(this.d.db, { entityType: 'transfer', entityId: transfer.id, provider: this.d.provider, externalId: load.loadId });
  }

  async settle(transfer: Transfer, load: VendorLoad, workflowId: string, now: Date): Promise<Transfer> {
    if (await this.perDiem.owns(transfer)) return this.perDiem.settle(transfer, load, now);
    // A held load, or a release that began and did not finish, settles through the release: its own journal, never a second credit.
    if (transfer.state === 'pending_hold' || transfer.state === 'pending') return this.release(transfer, now);
    // A closed member is refused before the vendor credits anything (T-1351); the journal's guard below catches a closure that commits after this read.
    // Read before the journals: one posted for this load was posted before the closure, and is finished, not refused (T-1996).
    const closed = await this.closedMember(transfer);
    const says: VendorSays = { status: load.status, loadId: load.loadId, ids: livePaymentIds(load) };
    const done = await this.finishPosted(transfer, now, closed, says);
    if (done) return done;
    if (closed) return this.refuseClosed(transfer, load, now);
    const guard = submittedGuard(transfer, 'settle');
    let journal: PostedJournal;
    try {
      // The vendor moves the money into the member's wallet account first; the journal follows only once it says `credited` (T-0705).
      if (!(await this.creditStep(transfer, load, now, creditTurn(transfer, guard)))) return transfer;
      journal = await this.d.ledger.post({
        idempotencyKey: settleKey(workflowId),
        kind: journalKind(transfer, LOAD_JOURNAL_KIND),
        transferId: transfer.id,
        effectiveAt: now,
        postings: await this.legs(transfer, 'wallet'),
        metadata: { workflowId, method: load.method, provider: this.d.provider, loadId: load.loadId, ...conversionMetadata(transfer), ...institutionMetadata(transfer) },
      }, both(closedGuard(transfer), guard));
    } catch (e) {
      if (e instanceof MemberClosedError) return (await this.finishPosted(transfer, now, true, says)) ?? this.refuseClosed(transfer, load, now);
      if (e instanceof OtherJournalPosted) return (await this.finishPosted(transfer, now, false, says)) ?? transfer;
      if (e instanceof LoadExpired) return this.lateAfterExpiry(transfer, { loadId: load.loadId, status: load.status, ids: livePaymentIds(load) }, now);
      throw e;
    }
    return this.d.transfers.apply(transfer.id, 'settle', now, { journalId: journal.id, guard: unreversedGuard });
  }

  /**
   * A `submitted` load whose settle or hold journal is posted (a run that stopped before the state) is finished with that journal, whatever the vendor
   * reads now: no second journal and no second vendor credit (T-1996). Undefined when neither stands. A reversed one answers the load as it is when the
   * vendor reads it as paid (`toldReversed`, T-2159) and is refused otherwise, unless the member is closed, whose refusal has its own rules (T-1351).
   */
  private async finishPosted(transfer: Transfer, now: Date, closed: boolean, says: VendorSays, holdUntil?: string): Promise<Transfer | undefined> {
    const posted = await loadJournals(this.d.db, transfer);
    if (standing(posted.settle)) return this.d.transfers.apply(transfer.id, 'settle', now, { journalId: posted.settle.id, guard: unreversedGuard });
    if (standing(posted.hold)) return this.recordHeld(transfer, posted.hold.id, holdUntil ?? posted.hold.holdUntil!, now);
    if (closed) return undefined;
    if (await this.toldReversed(transfer, says, now)) return transfer;
    refuseReversed(posted);
    return undefined;
  }

  private recordHeld(transfer: Transfer, journalId: string, holdUntil: string, now: Date): Promise<Transfer> {
    return this.d.transfers.apply(transfer.id, 'hold', now, { journalId, holdReleasesAt: new Date(holdUntil), reason: 'bank hold', guard: unreversedGuard });
  }

  async hold(transfer: Transfer, holdUntil: string, now: Date): Promise<Transfer> {
    if (await this.perDiem.owns(transfer)) return this.perDiem.hold(transfer, holdUntil, now);
    const workflowId = transfer.idempotencyKey;
    // The vendor holds the money (it is `on_hold` at the vendor): a closed member's hold is booked to suspense, not their pending purse (T-1351).
    const closed = await this.closedMember(transfer);
    const says: VendorSays = { status: 'on_hold' };
    const done = await this.finishPosted(transfer, now, closed, says, holdUntil);
    if (done) return done;
    if (closed) return this.refuseClosed(transfer, { status: 'on_hold' }, now);
    let journal: PostedJournal;
    try {
      journal = await this.d.ledger.post({
        idempotencyKey: holdKey(workflowId),
        kind: HOLD_JOURNAL_KIND,
        transferId: transfer.id,
        effectiveAt: now,
        postings: await this.legs(transfer, 'pending'),
        metadata: { workflowId, provider: this.d.provider, holdUntil, ...conversionMetadata(transfer), ...institutionMetadata(transfer) },
      }, both(closedGuard(transfer), submittedGuard(transfer, 'hold')));
    } catch (e) {
      if (e instanceof MemberClosedError) return (await this.finishPosted(transfer, now, true, says, holdUntil)) ?? this.refuseClosed(transfer, { status: 'on_hold' }, now);
      if (e instanceof OtherJournalPosted) return (await this.finishPosted(transfer, now, false, says, holdUntil)) ?? transfer;
      if (e instanceof LoadExpired) return this.lateAfterExpiry(transfer, { loadId: await this.vendorLoadOf(transfer.id), status: 'on_hold' }, now);
      throw e;
    }
    return this.recordHeld(transfer, journal.id, holdUntil, now);
  }

  async release(transfer: Transfer, now: Date): Promise<Transfer> {
    if (await this.perDiem.owns(transfer)) return this.perDiem.release(transfer, now);
    // A `pending` load is a release that began (the hold left, its journal is posted) and did not finish: it is finished here.
    if (transfer.state !== 'pending_hold' && transfer.state !== 'pending') throw new DomainError('IDEMPOTENCY_CONFLICT', `Cannot release a load that is ${transfer.state}`);
    const workflowId = transfer.idempotencyKey;
    // A refusal for a closed member that stopped inside its closing failure is finished from our own records, with the vendor up or down (T-2159).
    if (await this.refusalStopped(transfer)) return this.fail(transfer, MEMBER_CLOSED, now);
    // Ask the vendor before the money leaves pending: a debit the bank returned during the hold is failed (the hold
    // is reversed once), never released. The vendor cannot be asked: the error leaves the hold in place and the next
    // cycle tries again. Releasing blind would credit money that was never collected.
    // (A load with no vendor link, a statement deposit, is never held, so it never gets here without one.)
    const loadId = await this.vendorLoadOf(transfer.id);
    let vendor: VendorLoad | undefined;
    if (loadId) {
      // A load the vendor does not know is a case for people, opened once; it is not asked about again until they act (T-0547).
      if (await this.unknownLoadOpen(transfer.id)) return transfer;
      this.reads += 1;
      try {
        vendor = await this.d.port.getLoad(loadId);
      } catch (e) {
        if (e instanceof FundingError && e.code === 'UNKNOWN_LOAD') {
          await this.holdUnknown(transfer, loadId, now);
          return transfer;
        }
        throw e;
      }
      // Not for a `failed` answer: if failing the load then throws, the load must not be hidden for the interval (T-0558).
      if (transfer.state === 'pending_hold' && vendor.status !== 'failed') await this.recordAsked(transfer.id, now);
      if (vendor.status === 'failed') return this.fail(transfer, vendor.failureCode ?? 'VENDOR_FAILED', now);
    }
    // Read the row again and refuse if a journal was reversed, before any vendor credit: a return that failed the load since the caller's read must
    // not have a release posted behind it. The journal's guard and the states below look again under the row's lock (T-1996).
    const fresh = await this.d.transfers.get(transfer.id);
    if (fresh?.state !== 'pending_hold' && fresh?.state !== 'pending') throw new DomainError('IDEMPOTENCY_CONFLICT', 'The load is no longer held');
    // The closure is read before the journals, as in `settle`: a release posted before it is finished, not refused. A reversed hold refuses the release
    // of a closed member's load too, as it did under T-1351: that load is left to its failure.
    const closed = fresh.state === 'pending_hold' && (await this.closedMember(transfer));
    const posted = await loadJournals(this.d.db, transfer);
    // A held load, or a release that began, with a reversed journal and the money at the vendor is left as it is and finance is told (T-2159,
    // T-2232): nothing is posted or credited. A held load of a closed member is refused below and left to its failure.
    if (!closed && vendor && (await this.toldReversed(fresh, { status: vendor.status, loadId: vendor.loadId, ids: livePaymentIds(vendor) }, now))) return fresh;
    refuseReversed(posted);
    if (standing(posted.release)) return this.finishRelease(fresh, posted.release.id, now);
    // The hold already converted: the release moves the credited amount within the purse currency.
    // The credit comes before the journal; a release whose journal is posted was credited then and is only finished, above.
    // A closed member is refused before the vendor credits anything (T-1351).
    const closedVendor: ClosedVendor = { ...(loadId ? { loadId } : {}), status: vendor?.status ?? 'succeeded' };
    if (closed) return this.refuseClosed(transfer, closedVendor, now);
    if (fresh.state === 'pending_hold' && !(await this.creditStep(transfer, vendor, now, creditTurn(transfer, heldGuard(transfer))))) return transfer;
    const { minor, currency } = credited(transfer);
    const pending = await this.destination(transfer, 'pending', currency);
    const wallet = await this.destination(transfer, 'wallet', currency);
    let journal: PostedJournal;
    try {
      journal = await this.d.ledger.post({
        idempotencyKey: releaseKey(workflowId),
        kind: journalKind(transfer, RELEASE_JOURNAL_KIND),
        transferId: transfer.id,
        effectiveAt: now,
        postings: [
          { accountId: pending, currency, amountMinor: minor },
          { accountId: wallet, currency, amountMinor: -minor },
        ],
        metadata: { workflowId, provider: this.d.provider, heldUntil: transfer.holdReleasesAt, ...institutionMetadata(transfer) },
      }, both(closedGuard(transfer), heldGuard(transfer)));
    } catch (e) {
      if (!(e instanceof MemberClosedError)) throw e;
      // Another run's release may have posted just before the closure: that one is finished.
      const other = (await loadJournals(this.d.db, transfer)).release;
      return standing(other) ? this.finishRelease(fresh, other.id, now) : this.refuseClosed(transfer, closedVendor, now);
    }
    return this.finishRelease(fresh, journal.id, now);
  }

  /** The two states after the release journal, each refused once a failure has reversed a journal (that failure ends the load). */
  private async finishRelease(held: Transfer, journalId: string, now: Date): Promise<Transfer> {
    const released = held.state === 'pending' ? held : await this.d.transfers.apply(held.id, 'release_hold', now, { reason: 'hold days passed', guard: unreversedGuard });
    return this.d.transfers.apply(released.id, 'settle', now, { journalId, guard: unreversedGuard });
  }

  /**
   * Fails the load. It first reverses what stands for it (the settle, hold and release journals, each found by its key), then records `failed`.
   * It decides on the row and the journals as they are now, not on the caller's read, which may be older. Both steps look under the lock of the
   * load's row (T-1996): a load that ended meanwhile keeps its journals and the error stands, and a journal posted after the first look sends the
   * failure back to reverse it. A failure that stops in between leaves its reversals, and the next one finishes the same work.
   */
  async fail(transfer: Transfer, code: string, now: Date): Promise<Transfer> {
    if (await this.perDiem.owns(transfer)) return this.perDiem.fail(transfer, code, now);
    const workflowId = transfer.idempotencyKey;
    const current = (await this.d.transfers.get(transfer.id)) ?? transfer;
    const held = current.state === 'pending_hold' || current.state === 'pending';
    // A load still `submitted` may have a settle or hold journal posted a moment before its row moved (T-0547): the journal decides, not the state.
    const live = held || current.state === 'submitted';
    // A vendor return reverses the suspense journal of a load refused while the vendor held it; the refusal's own failure (MEMBER_CLOSED) never does:
    // its amount stays in `suspense` until the refund's release journal (or people) move it (T-1351).
    // Once branch 3 has started a refund (a transfer keyed `closedRefundKey`), the release journal or finance owns that money, so a vendor return
    // keeps the suspense booking too and opens a case instead; only branch 2 (no refund transfer) is reversed. Returns whether a refund was seen.
    const decide = async (): Promise<boolean> => {
      // A refund found `created` was never sent: it is cancelled here, counts as none, and the return reverses `:closed` itself (T-1396).
      let refund = code === MEMBER_CLOSED ? undefined : await countedRefund(this.d.transfers, transfer, now);
      // A return that reverses the suspense booking does so first (T-2232): stopped after any reversal, it is not read as a stopped refusal (`refusalStopped`).
      const keys = [...(code === MEMBER_CLOSED || refund ? [] : [closedKey(workflowId)]), ...STEPS.map((s) => keyOf[s](workflowId))];
      if (refund) await openClosedReturnedCase(this.d.db, current, refund, code, now);
      for (const key of keys) {
        const posted = await this.d.db.query<{ id: string }>(`select id from ledger.journal j where idempotency_key = $1 and not exists (select 1 from ledger.journal r where r.reverses_id = j.id)`, [key]);
        if (!posted.rows[0]) continue;
        try {
          // The `:closed` reversal takes the load row `for update` and sees whether a refund started meanwhile (T-1351): the two take turns.
          await this.d.ledger.reverse(posted.rows[0].id, `${key}:reversal`, { guard: key === closedKey(workflowId) ? both(returnGuard(current), liveLoadGuard(current)) : liveLoadGuard(current) });
        } catch (e) {
          // The load ended meanwhile: nothing is reversed, and the state below refuses the failure.
          if (e instanceof LoadEnded) {
            ended = true;
            break;
          }
          if (!(e instanceof ClosedRaceLost)) throw e;
          refund = await countedRefund(this.d.transfers, transfer, now);
          if (refund) await openClosedReturnedCase(this.d.db, current, refund, code, now);
        }
      }
      return refund !== undefined;
    };
    let ended = false;
    let sawRefund = live ? await decide() : false;
    // A return after the vendor may have credited the wallet and before our journal posted leaves the money at the vendor (T-0742): decided
    // from our own records only, never by asking the vendor (a credit call here could move money on a stale read). The case is opened after the
    // hold is reversed above, so no database trouble with it delays the reversal. A failure of its insert leaves the transfer unfailed: the next
    // sweep retries the whole step, idempotently (reversals are keyed `{key}:reversal`). It is visible only as sweep lag or errors.
    let told = !live || !this.d.credit;
    const tellMoved = async (): Promise<void> => {
      const moved = told ? undefined : await this.creditMayHaveMoved(current);
      if (!moved) return;
      // The stage is what the row reads under its lock: a settle may have been recorded since this failure began (T-2159).
      await this.d.db.transaction(async (tx) => {
        const settled = (await lockedLoad(tx, current))?.state === 'settled';
        await openReturnedCase(tx, current, moved, code, settled ? 'after_release' : 'before_journal', now);
      });
      told = true;
    };
    await tellMoved();
    // The reads above ran without the load lock: under it, `failGuard` checks they still hold (no refund missed, no `:closed` skipped),
    // `nothingStandsGuard` that no settle, hold or release is left standing, and the last line that no credit began untold (T-1996), else decide again.
    const guard = async (tx: SqlClient, row: Transfer): Promise<void> => {
      if (ended) return;
      if (live && code !== MEMBER_CLOSED) await failGuard(current, sawRefund)(tx);
      await nothingStandsGuard(tx, row);
      if (!told && LIVE.has(row.state) && (await this.creditMayHaveMoved(current, tx))) throw new ClosedRaceLost('stale');
    };
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.d.transfers.apply(transfer.id, 'fail', now, { failureCode: code, reason: held ? 'returned during hold' : 'vendor', guard });
      } catch (e) {
        if (e instanceof ClosedRaceLost && attempt < 3) {
          sawRefund = await decide();
          await tellMoved();
          continue;
        }
        throw e;
      }
    }
  }

  // ---- webhooks ----

  /** Verifies through the port. A bad signature is refused; an unknown load is acknowledged and ignored. */
  webhookVerifier(): WebhookVerifier {
    return {
      verify: async (headers, rawBody) => {
        const { eventId, body } = eventIdOf(rawBody);
        try {
          const { eventId: id, load } = await this.d.port.parseWebhook(headers, rawBody);
          const { clientSecret: _secret, action: _action, ...rest } = load;
          return { ok: true, eventId: id, payload: { eventId: id, load: { ...rest, amount: toWire(load.amount) } } };
        } catch (e) {
          if (e instanceof FundingError && e.code === 'BAD_SIGNATURE') return { ok: false, eventId, payload: body, reason: 'bad signature' };
          if (e instanceof FundingError && e.code === 'UNKNOWN_LOAD') return { ok: true, eventId, payload: { eventId, ignored: 'unknown load' } };
          if (e instanceof FundingError) return { ok: true, eventId, payload: { eventId, error: e.code } };
          throw e;
        }
      },
    };
  }

  /** Settles, holds or fails the transfer the vendor load belongs to; a repeat is a no-op. */
  async applyWebhook(event: InboundEvent, now: Date): Promise<Transfer | undefined> {
    const p = event.payload as { load?: Omit<VendorLoad, 'amount'> & { amount: { minor: string; currency: string } }; error?: string } | undefined;
    if (p?.error) throw new DomainError('VALIDATION_FAILED', `Funding webhook rejected by the port: ${p.error}`);
    if (!p?.load) return undefined;
    const load: VendorLoad = { ...p.load, amount: fromWire(p.load.amount) };
    const transfer = await this.byVendorLoad(load.loadId);
    if (!transfer) return undefined;
    // A load on the per-diem rail moves on what the provider says now, not on what a repeated or late event says (T-2087).
    if (await this.perDiem.owns(transfer)) return this.applyVendorLoad(load.loadId, now);
    return (await this.applyToTransfer(transfer, load, now)).transfer;
  }

  /**
   * A vendor that reports in batches (Crowded, T-0703): re-reads the load by its id through the port, finds the transfer it belongs to
   * and moves it to where the vendor says the load stands now. The event that led here decides nothing, so a repeat, or two events in
   * either order, change nothing more. A load no transfer owns, or one the vendor does not know, is ignored. A load the vendor now
   * says failed after it was credited opens one case for people and moves nothing: no journal, no state change, no debit of the wallet
   * (a return after release is a platform loss and who bears it is the owner's to decide, T-0742).
   */
  async applyVendorLoad(loadId: string, now: Date): Promise<Transfer | undefined> {
    return (await this.readAndApply(loadId, now))?.transfer;
  }

  /** `applyVendorLoad`, keeping what the vendor still waits for and its payment page (in the response only, never stored). */
  private async readAndApply(loadId: string, now: Date): Promise<Standing | undefined> {
    let vendor: VendorLoad;
    try {
      vendor = await this.d.port.getLoad(loadId);
    } catch (e) {
      if (e instanceof FundingError && e.code === 'UNKNOWN_LOAD') return undefined;
      throw e;
    }
    // The load may be named by one of its payments; the transfer is linked under the id the load was made under.
    const linked = (vendor as { metadata?: { intentLoadId?: unknown } }).metadata?.intentLoadId;
    const transfer = (await this.byVendorLoad(vendor.loadId)) ?? (typeof linked === 'string' ? await this.byVendorLoad(linked) : undefined);
    if (!transfer) return undefined;
    const linkedId = (await this.vendorLoadOf(transfer.id)) ?? vendor.loadId;
    if (transfer.state === 'settled' && vendor.status === 'failed') {
      await this.openReturnedCase(transfer, linkedId, vendor.failureCode ?? 'VENDOR_FAILED', 'after_release', now);
      return { transfer };
    }
    return this.applyToTransfer(transfer, { ...vendor, loadId: linkedId }, now);
  }

  private async applyToTransfer(transfer: Transfer, load: VendorLoad, now: Date): Promise<Standing> {
    if (load.amount.minor !== transfer.amount.minor || load.amount.currency !== transfer.amount.currency) throw new DomainError('VALIDATION_FAILED', 'Webhook amount differs from the transfer');
    // A vendor return reported after the MEMBER_CLOSED refusal (T-1399): a case for people, nothing posted, no state change.
    if (transfer.state === 'failed' && transfer.failureCode === MEMBER_CLOSED && load.status === 'failed') {
      await openClosedLateReturnCase(this.d.db, transfer, await this.d.transfers.byKey(closedRefundKey(transfer.id)), load.failureCode ?? 'VENDOR_FAILED', now);
      return { transfer };
    }
    // A payment after the sweep failed the load as unpaid (T-1460, T-2024): one case for people, nothing posted.
    if (transfer.state === 'failed' && ENDED_UNPAID.has(transfer.failureCode)) {
      await this.followExpired(transfer, load, now);
      return { transfer };
    }
    if (transfer.state === 'failed' || transfer.state === 'cancelled' || transfer.state === 'reversed') return { transfer };
    await this.notePayments(transfer, load, now);
    return applyVendorState(this, transfer, load, transfer.idempotencyKey, now);
  }

  /**
   * A second (or Nth) payment on one page (T-1467): a submitted, held, pending or settled load whose read lists two or more live payment ids opens one
   * `load_paid_twice` case. Posts nothing and changes no state: the settle journal stays one per load, and the surplus is for people.
   * Every fresh read comes through here, so a live load with a reversed journal is told from the first one (`toldReversed`, T-2159).
   */
  async notePayments(t: Transfer, vendor: VendorLoad, now: Date): Promise<void> {
    if (t.state !== 'submitted' && t.state !== 'pending_hold' && t.state !== 'pending' && t.state !== 'settled') return;
    const ids = livePaymentIds(vendor);
    await this.toldReversed(t, { status: vendor.status, loadId: vendor.loadId, ids }, now);
    if (ids.length < 2) return;
    await openPaidTwiceCase(this.d.db, t, vendor.loadId, ids, now);
  }

  // ---- a reversed journal (T-2159) ----

  /**
   * A load that has not failed, has a reversed journal and that the vendor reads as paid: nothing is posted or settled on it, and finance has one
   * `load_paid_after_failure` case, `journal_reversed`. True when that is so. The next failure still ends the load. A load booked to suspense for a
   * closed member gets no second case while its `load_member_closed` case is undecided, or once its refusal sent the refund or left the credit
   * (`refusalStopped`: the release finishes it). Decided otherwise, finance is told here.
   */
  private async toldReversed(t: Transfer, says: VendorSays, now: Date): Promise<boolean> {
    if (!LIVE.has(t.state) || !COLLECTED_STATUSES.has(says.status)) return false;
    if (!Object.values(await loadJournals(this.d.db, t)).some((j) => j.reversed)) return false;
    const undecided = await this.d.db.query(
      `select 1 from ledger.journal c join ops.case k on k.dedupe_key = $2 and k.status in ('open', 'investigating') where c.idempotency_key = $1 and not exists (select 1 from ledger.journal r where r.reverses_id = c.id)`,
      [closedKey(t.idempotencyKey), closedCaseKey(t.id)]);
    if (undecided.rows.length === 0 && !(await this.refusalStopped(t))) await openPaidAfterFailureCase(this.d.db, t, says.loadId ?? (await this.vendorLoadOf(t.id)), says.status, says.ids ?? [], now, 'journal_reversed');
    return true;
  }

  /**
   * A closed member's refusal that stopped after its closing failure reversed the hold: the suspense booking stands, and the money is left with the
   * credit (the `after_credit` case) or its refund was sent. With no refund sent, a vendor return reverses the booking before the hold and is not this.
   */
  private async refusalStopped(load: Transfer): Promise<boolean> {
    const r = await this.d.db.query(
      `select 1 from ledger.journal h join ledger.journal hr on hr.reverses_id = h.id
        where h.idempotency_key = $1
          and exists (select 1 from ledger.journal c where c.idempotency_key = $2 and not exists (select 1 from ledger.journal cr where cr.reverses_id = c.id))
          and (exists (select 1 from ops.case where dedupe_key = $3 and payload->>'stage' = 'after_credit')
            or exists (select 1 from ops.transfer f where f.idempotency_key = $4 and f.state not in ('created', 'cancelled')))`,
      [holdKey(load.idempotencyKey), closedKey(load.idempotencyKey), closedCaseKey(load.id), closedRefundKey(load.id)]);
    return r.rows.length > 0;
  }

  // ---- expiry (T-1460) ----

  /**
   * Fails a `submitted` hosted load `PAGE_EXPIRED`, only on the fresh read the caller just made: the vendor shows no payment (`requires_action` with a
   * payment page and an `expiresAt`), and `now` (our clock) is `EXPIRY_GRACE_MS` past that instant. Never with a credit port. The move runs under the
   * row lock and is refused when a settle, hold or `:closed` journal exists; nothing is posted and no vendor is called. Returns the failed transfer,
   * or `undefined` when it does nothing. Any error other than losing that race propagates.
   */
  async expireLapsed(t: Transfer, vendor: VendorLoad, now: Date): Promise<Transfer | undefined> {
    const page = vendor.action;
    if (t.state !== 'submitted' || this.d.credit !== undefined || vendor.status !== 'requires_action' || page?.type !== 'payment_page' || !page.expiresAt) return undefined;
    const expiresAt = Date.parse(page.expiresAt);
    if (Number.isNaN(expiresAt) || now.getTime() < expiresAt + EXPIRY_GRACE_MS) return undefined;
    return this.failUnpaid(t, PAGE_EXPIRED, 'payment page expired', now);
  }

  /** Fails a `submitted` load with no journal, under its row lock; `undefined` when it moved, has one, or `still` (the caller's own check there) says no. */
  private async failUnpaid(t: Transfer, failureCode: string, reason: string, now: Date, still?: (tx: SqlClient) => Promise<boolean>): Promise<Transfer | undefined> {
    const keys = [settleKey(t.idempotencyKey), holdKey(t.idempotencyKey), closedKey(t.idempotencyKey)];
    try {
      return await this.d.transfers.apply(t.id, 'fail', now, {
        failureCode,
        reason,
        guard: async (tx, current) => {
          if (current.state !== 'submitted') throw new ExpiryRaceLost();
          if ((await tx.query('select 1 from ledger.journal where idempotency_key = any($1::text[])', [keys])).rows[0]) throw new ExpiryRaceLost();
          if (still && !(await still(tx))) throw new ExpiryRaceLost();
        },
      });
    } catch (e) {
      if (e instanceof ExpiryRaceLost) return undefined;
      throw e;
    }
  }

  /** The sweep's watch of a load failed as unpaid (and the event path): a read that shows a payment opens the case. Never moves the transfer. */
  async followExpired(t: Transfer, vendor: VendorLoad, now: Date): Promise<void> {
    if (t.state !== 'failed' || !ENDED_UNPAID.has(t.failureCode) || !PAID_STATUSES.has(vendor.status)) return;
    await openLateCase(this.d.db, t, vendor.loadId, vendor.status, livePaymentIds(vendor), now);
  }

  /** A settle or hold found the load failed as unpaid: the case, no journal, and the transfer as it now is. */
  private async lateAfterExpiry(transfer: Transfer, vendor: { loadId?: string | undefined; status: string; ids?: readonly string[] }, now: Date): Promise<Transfer> {
    const current = (await this.d.transfers.get(transfer.id)) ?? transfer;
    await openLateCase(this.d.db, current, vendor.loadId, vendor.status, vendor.ids ?? [], now);
    return current;
  }

  // ---- a request with no answer (T-2024) ----

  /**
   * A load with no vendor reference, looked up by its key; the vendor is never asked to make one. `load` is what the vendor has, linked now, for the
   * caller to go on with. With none, a `submitted` load fails `NO_CHARGE_FOUND` when the last request for it was `SEND_SETTLED_MS` before this look, on
   * the database's clock for both. That is decided under the row lock `noteSend` takes: a request noted since, or a link, leaves the load as it is.
   * A load nobody can look up (the provider has no `findLoad`, the read keeps failing, our records name another provider or none) stays as it is, and
   * after `UNANSWERED_CASE_AFTER_MS` one case opens for finance. `asked` is called when the vendor is.
   */
  async findUnlinked(t: Transfer, now: Date, asked: () => void = () => undefined): Promise<{ after: Transfer; load?: VendorLoad }> {
    if (t.state !== 'submitted' && t.state !== 'failed') return { after: t };
    const { port, provider } = this.d;
    // The clock is read before the vendor is: what it answers is true of this moment at the earliest.
    const look = (await this.d.db.query<{ at: Date | string; sent: number; elsewhere: boolean }>(
      `select clock_timestamp() as at, count(*) filter (where sent)::int as sent, coalesce(bool_or(provider <> $3), false) as elsewhere
         from (select value as provider, true as sent from ops.workflow_marker where kind = $1 and subject_id = $2
               union all select provider, false from ops.external_ref where entity_type = 'transfer' and entity_id = $2) x`, [SENT_MARKER, t.id, provider])).rows[0]!;
    if (!port.findLoad || look.elsewhere) return this.unanswered(t, now);
    let load: VendorLoad | undefined;
    try {
      const customerId = (await getMarker(this.d.db, FAMILY_MARKER, t.id)) === 'hosted' ? await this.hostedCustomer(t.fromPartyId!, t.idempotencyKey) : t.fromPartyId!;
      asked();
      load = await port.findLoad(customerId, t.idempotencyKey);
      if (load && (load.amount.minor !== t.amount.minor || load.amount.currency !== t.amount.currency)) throw new DomainError('VALIDATION_FAILED', 'The vendor load differs from the transfer');
    } catch (e) {
      await this.unanswered(t, now);
      throw e;
    }
    if (load) {
      await this.link(t, load);
      if ((await this.byVendorLoad(load.loadId))?.id !== t.id) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The vendor load is linked to another transfer');
      return { after: t, load };
    }
    if (t.state === 'failed') return { after: t };
    if (look.sent === 0) return this.unanswered(t, now);
    const failed = await this.failUnpaid(t, NO_CHARGE_FOUND, 'the provider has no such load', now, async (tx) =>
      Boolean((await tx.query(
        `select 1 from ops.workflow_marker where kind = $1 and subject_id = $2 having bool_and(value = $3) and max(created_at) <= $4::timestamptz - make_interval(secs => $5)
           and not exists (select 1 from ops.external_ref where entity_type = 'transfer' and entity_id = $2)`,
        [SENT_MARKER, t.id, provider, look.at, SEND_SETTLED_MS / 1000])).rows[0]));
    return { after: failed ?? t };
  }

  /** The case of a load that cannot be looked up. */
  private async unanswered(t: Transfer, now: Date): Promise<{ after: Transfer }> {
    await this.openAgedCase(t, 'load_unanswered', `load-unanswered:${t.id}`, now);
    return { after: t };
  }

  /**
   * An auto-reload load the vendor's fresh read leaves waiting for the payer (a declined or unconfirmed payment). Nobody is there to confirm it, and the
   * rule makes no other load until it ends, so a day on finance gets one case. The port has no cancel, so the load is not failed here.
   */
  async noteWaitingReload(t: Transfer, vendor: VendorLoad, now: Date): Promise<void> {
    if (vendor.status !== 'requires_action' || !aged(t, now)) return;
    // The key `attemptKey` (auto-reload.ts) gives, of a rule of this member: a member names the keys of their own loads.
    const rule = await this.d.db.query(`select 1 from ops.auto_reload where party_id = $1 and starts_with($2, 'auto-reload:' || id || ':')`, [t.toPartyId, t.idempotencyKey]);
    if (rule.rows[0]) await this.openAgedCase(t, 'auto_reload_waiting', `auto-reload-waiting:${t.id}`, now, { loadId: vendor.loadId });
  }

  /** The one case per key of a load `aged` holds for. It moves nothing, and a decided one stays decided. */
  private async openAgedCase(t: Transfer, reason: string, dedupeKey: string, now: Date, more: Record<string, unknown> = {}): Promise<void> {
    if (!aged(t, now)) return;
    await openCase(this.d.db, {
      kind: 'recon_break', dedupeKey, severity: 'high', now,
      payload: { provider: this.d.provider, reason, transferId: t.id, idempotencyKey: t.idempotencyKey, state: t.state, amount: toWire(t.amount), payerPartyId: t.fromPartyId, memberPartyId: t.toPartyId, createdAt: t.createdAt, ...more },
    });
  }

  // ---- lookups ----

  /** One `getLoad` of the per-diem rail's release, counted in `vendorReads`. */
  readVendor(loadId: string): Promise<VendorLoad> {
    this.reads += 1;
    return this.d.port.getLoad(loadId);
  }

  async byVendorLoad(loadId: string): Promise<Transfer | undefined> {
    const id = await entityOf(this.d.db, 'transfer', this.d.provider, loadId);
    return id !== undefined ? this.d.transfers.get(id) : undefined;
  }

  async vendorLoadOf(transferId: string): Promise<string | undefined> {
    return refOf(this.d.db, 'transfer', transferId, this.d.provider);
  }

  /** Notes that the vendor was just asked about a held load (upsert, never moving the time backwards), so `stale()` leaves it alone until HELD_RECHECK_MS passes (T-0558). */
  async recordAsked(transferId: string, now: Date): Promise<void> {
    await this.d.db.query(`insert into ops.load_check (transfer_id, last_asked_at) values ($1, $2) on conflict (transfer_id) do update set last_asked_at = excluded.last_asked_at where ops.load_check.last_asked_at < excluded.last_asked_at`, [transferId, now]);
  }

  /** The vendor does not know a held load: notes that it was asked (an answer too) and opens the one case for people (T-0547, T-0558). */
  async holdUnknown(transfer: Transfer, loadId: string, now: Date): Promise<void> {
    await this.recordAsked(transfer.id, now);
    await this.openUnknownLoadCase(transfer, loadId, now);
  }

  /** True while a case people have not decided exists for a held load the vendor does not know; a resolved or dismissed one lets it be asked again. */
  async unknownLoadOpen(transferId: string): Promise<boolean> {
    return unknownLoadOpen(this.d.db, transferId);
  }

  /**
   * The vendor credit before the journal (T-0705): the step itself is `creditStep` in load-credit.ts (T-0766); this adds what it says
   * happened to the `credits` and `refusals` counters the sweep report reads. True when the journal may post.
   */
  private async creditStep(transfer: Transfer, vendor: VendorLoad | undefined, now: Date, turn: (tx: SqlClient) => Promise<void>): Promise<boolean> {
    const r = await creditStep(this.d, transfer, vendor, now, turn);
    if (r.credited) this.credits += 1;
    if (r.refused) this.refusals += 1;
    return r.proceed;
  }

  /** The plain read before a vendor credit: the load's member has closed (T-1351). */
  private async closedMember(transfer: Transfer): Promise<boolean> {
    return isClosedLoad(this.d.db, transfer);
  }

  /** The load is refused for a closed member: suspense journal, then one of the three branches in `refuseClosed` (load-closed.ts). */
  private refuseClosed(transfer: Transfer, vendor: ClosedVendor, now: Date): Promise<Transfer> {
    const { db, port, ledger, accounts, transfers, provider } = this.d;
    return refuseClosed({ db, port, ledger, accounts, transfers, provider }, {
      creditMayHaveMoved: (t) => this.creditMayHaveMoved(t),
      fail: (t, code, at) => this.fail(t, code, at),
      recordAsked: (id, at) => this.recordAsked(id, at),
      vendorLoadOf: (id) => this.vendorLoadOf(id),
    }, transfer, vendor, now);
  }

  /** `creditMayHaveMoved` of load-credit.ts, which says when an attempt moved nothing: undefined also for a transfer that is no load, or that no vendor load is linked to. */
  private async creditMayHaveMoved(transfer: Transfer, db: SqlClient = this.d.db): Promise<string | undefined> {
    if (transfer.kind !== 'load') return undefined;
    const vendorId = await refOf(db, 'transfer', transfer.id, this.d.provider);
    if (!vendorId) return undefined;
    return creditMayHaveMoved({ db, provider: this.d.provider }, transfer, vendorId);
  }

  private async openReturnedCase(transfer: Transfer, loadId: string, failureCode: string, stage: 'after_release' | 'before_journal', now: Date): Promise<void> {
    await openReturnedCase(this.d.db, transfer, loadId, failureCode, stage, now);
  }

  private async openUnknownLoadCase(transfer: Transfer, loadId: string, now: Date): Promise<void> {
    await openUnknownLoadCase(this.d.db, transfer, loadId, now);
  }

  /**
   * Loads the vendor has not finished, idle longer than `olderThanMs`: submitted, pending, or held for the bank's hold days (a return can
   * come during it). The worker asks the vendor about them. A held load is returned only when it was never asked, was last asked
   * HELD_RECHECK_MS ago or more, or its hold is due; `submitted` and `pending` loads are always returned, least recently asked first (never asked
   * first, T-1461; the worker marks each before it reads, so stuck ones rotate), except a `submitted` load refused for a closed
   * member while the vendor holds its money (its suspense journal `{workflowId}:closed` exists, T-1351): that one waits HELD_RECHECK_MS too, on our own records and not on its case.
   * A `pending` load on the per-diem rail may wait days for its top-up, so it is returned at most once per RAIL_RECHECK_MS (T-2087).
   * A load the sweep failed as unpaid (`PAGE_EXPIRED`, `NO_CHARGE_FOUND`) is returned too, for LATE_PAYMENT_WATCH_MS after it failed and once per HELD_RECHECK_MS (T-1460).
   */
  async stale(now: Date, olderThanMs: number, limit = 100): Promise<Transfer[]> {
    // This market's loads only: another market's worker asks its own provider about its own (T-0028). An
    // institution's ACH pull is one too (T-0617), linked or not: `begin` marks its method. A deposit recorded off a statement (T-0614) never met the vendor.
    const r = await this.d.db.query<{ id: string }>(`select t.id from ops.transfer t
        left join ops.load_check lc on lc.transfer_id = t.id
        where (t.kind = 'load' or (t.kind = 'deposit' and (exists (select 1 from ops.external_ref r where r.entity_type = 'transfer' and r.entity_id = t.id and r.provider = $4)
              or exists (select 1 from ops.workflow_marker m where m.kind = '${FAMILY_MARKER}' and m.subject_id = t.id))))
          and (t.state in ('submitted', 'pending_hold', 'pending')
            or (t.state = 'failed' and t.failure_code in ('${PAGE_EXPIRED}', '${NO_CHARGE_FOUND}') and t.updated_at > $7
              and not exists (select 1 from ops.load_check c where c.transfer_id = t.id and c.last_asked_at > $6)))
          and t.updated_at <= $1 and t.market = $3
          and (t.state <> 'pending_hold' or t.hold_releases_at is null or t.hold_releases_at <= $5
            or not exists (select 1 from ops.load_check c where c.transfer_id = t.id and c.last_asked_at > $6))
          and (t.state <> 'submitted'
            or not exists (select 1 from ledger.journal z where z.idempotency_key = t.idempotency_key || ':closed')
            or not exists (select 1 from ops.load_check c where c.transfer_id = t.id and c.last_asked_at > $6))
          and (t.state <> 'pending' or not ${perDiemRailSql('t.id')}
            or not exists (select 1 from ops.load_check c where c.transfer_id = t.id and c.last_asked_at > $8))
        order by lc.last_asked_at asc nulls first, t.updated_at, t.id limit $2`,
      [new Date(now.getTime() - olderThanMs), limit, this.d.transfers.market, this.d.provider, now, new Date(now.getTime() - HELD_RECHECK_MS), new Date(now.getTime() - LATE_PAYMENT_WATCH_MS), new Date(now.getTime() - RAIL_RECHECK_MS)]);
    return this.d.transfers.getMany(r.rows.map((row) => row.id));
  }

  view(run: Omit<LoadRun, 'replayed'>): LoadView {
    const t = run.transfer;
    const state = loadState(t, run.awaiting);
    // The payment page, only while the payer must finish on it, and only an https url; any other is the vendor's fault (the next replay asks again).
    const action = state === 'requires_action' ? run.action : undefined;
    if (action && !isHttpsUrl(action.url)) throw new DomainError('PROVIDER_UNAVAILABLE', 'The funding provider sent an unusable payment page');
    return {
      id: t.id,
      state,
      amount: toWire(t.amount),
      ...(t.state === 'pending_hold' && t.holdReleasesAt ? { holdUntil: t.holdReleasesAt.slice(0, 10) } : {}),
      ...(run.clientSecret ? { clientSecret: run.clientSecret } : {}),
      ...(action ? { action: { type: action.type, url: action.url, ...(action.expiresAt ? { expiresAt: action.expiresAt } : {}) } } : {}),
      ...(t.conversion ? { credited: toWire(t.conversion.received), rateVersion: t.conversion.rateVersion } : {}),
    };
  }

  /**
   * The conversion a load into another purse settles at: the club rate, less the purse owner's plan markup,
   * like every conversion (ADR-007, ADR-014 decision 2). At the mid rate a load through the other purse would
   * be a free conversion that undercuts the convert screen.
   */
  private async price(input: LoadInput, now: Date, workflowId: string): Promise<TransferConversion | undefined> {
    return price(this.d, input, now, workflowId);
  }

  /**
   * partner_settlement in the instrument currency to the member's wallet or pending purse. Same currency:
   * two legs. Converting: fx_position takes the instrument amount and pays out the gross in the purse
   * currency; the purse takes the credited amount and fee income the markup, when above zero. Balanced per
   * currency; the gap to the vendor's real rate is fx_position's to carry.
   */
  private async legs(transfer: Transfer, into: 'wallet' | 'pending'): Promise<Posting[]> {
    return legs(this.d, transfer, into);
  }

  /** Where a load lands: the member's wallet or pending purse, or for an institution's pull its own account or its hold. */
  private destination(transfer: Transfer, into: 'wallet' | 'pending', currency: Currency): Promise<string> {
    return destination(this.d, transfer, into, currency);
  }

  private async parse(payerPartyId: string, body: unknown): Promise<LoadInput> {
    return parse(this.d, payerPartyId, body);
  }
}
