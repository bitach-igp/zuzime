// P2P send (T-0505, REQ-PAY-001/002/005): a verified member sends money to another verified member as a
// book transfer. The transfer's key is the member's Idempotency-Key and the SendWorkflow's id, so two
// POSTs with one key are one transfer (REQ-PAY-005). The workflow posts one balanced journal, the
// sender's wallet to the recipient's wallet, keyed `{key}:settle`, settles the transfer and tells the
// recipient within seconds, or by a text after their quiet hours (T-1853). The plan's usage is consumed with the journal that moves (or reserves) the money
// (T-1431): an over-plan send fails before anything moves, and a settled send is never answered with an error. A first send over ₪500 to a new counterparty
// (REQ-PAY-003, T-0506) instead reserves the money and waits two hours in pending_hold, cancellable; the
// worker resumes the same run when the time passes. Requests or splits (REQ-PAY-004) are a later card.
//
// Currency (T-0515, REQ-PAY-006, ADR-007): the amount's currency names the purse paid from; the recipient's
// receiving currency (T-0514) names the purse credited. When the two differ the send is priced once, at
// `begin`, from the club rate in force, with the recipient's plan markup on top (they chose to receive
// converted, so their plan prices it), and the transfer carries the received leg and the rate version:
// the post, the sweep and the hold's release move that amount and never re-price. No valid rate refuses
// the send with PROVIDER_UNAVAILABLE before anything is created. Limits and the hold rule judge the sent
// amount; the journal is one, balanced per currency, through `fx_position`.
//
// `runSend` is the deterministic body over `SendActivities`, so the scheduler (ADR-002) runs it and tests drive it without a vendor;
// `P2pSendService` is both the activities and the HTTP-facing entry. The note is member text: stored,
// rendered, never interpreted.
import { applyBps, DomainError, type Currency, fromWire, isUuidShape, money, sub, toWire, type Money, type Posting } from '@zuz/domain';
import { applyRate } from '@zuz/ports';
import type { IdentityRepository } from '../auth/repository.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { PiiCipher } from '../crypto/pii.ts';
import { CONNECTION_MAX, freeText, RECIPIENT_CATEGORIES, type RecipientCategory } from '../identity/recipient-profile.ts';
import { QUALIFICATION_BASES, type QualificationBasis } from './qualification-basis.ts';
import type { Database, SqlClient } from '../db.ts';
import type { RateService } from '../fx/rates.ts';
import { rateString } from '../fx/service.ts';
import type { KycService } from '../kyc/service.ts';
import type { AccountService } from '../ledger/accounts.ts';
import type { PostgresLedger } from '../ledger/post.ts';
import type { PreferenceService } from '../me/preferences.ts';
import type { Transfer, TransferConversion, TransferService } from '../transfers/service.ts';
import { TERMINAL_STATES, type TransferState } from '../transfers/state-machine.ts';
import { settleKey } from '../transfers/journal-keys.ts';
import { claimSendKey } from '../wallet/per-diem-send-store.ts';
import { RELEASE_JOURNAL_KIND, releaseKey, type P2pHoldService } from './holds.ts';
import type { P2pLimitService } from './limits.ts';
import { claimRequest, RequestClosedError } from './requests.ts';
import type { NoticeGate } from '../notify/gate.ts';
import { noticeKey, noticeNotSent } from '../notify/tell.ts';

export const P2P_JOURNAL_KIND = 'p2p';
export const RECEIVED_TEMPLATE = 'money.p2p_received';
export const NOTE_MAX = 140;

/** `phase1.recipientContext` (T-1105): off in prod; not a money flag, it changes no amount, fee, limit or hold. */
export const RECIPIENT_CONTEXT_FLAG = 'phase1.recipientContext';
export const CONTEXT_COL = 'ops.transfer_recipient_context.israel_connection';
const CONTEXT_KEYS = new Set(['category', 'israelConnection']);

/** `phase1.sendWizard` (T-1183): with `phase1.recipientContext` also on, POST /transfers requires the whole context. Not a money flag. */
export const SEND_WIZARD_FLAG = 'phase1.sendWizard';
export const NAME_COL = 'ops.transfer_send_wizard.recipient_name';
export const RECIPIENT_NAME_MAX = 80;
/** The wizard's fields in the order a missing one is named. */
const WIZARD_ORDER = ['recipientName', 'category', 'israelConnection', 'qualificationBasis', 'organizationId'] as const;
type WizardField = (typeof WIZARD_ORDER)[number];
const WIZARD_KEYS = new Set<string>(WIZARD_ORDER);
/** The three keys the wizard adds; with the wizard not in effect they are accepted and ignored, as T-1105 treats a context while its flag is off. */
const WIZARD_ONLY_KEYS = new Set<string>(['recipientName', 'qualificationBasis', 'organizationId']);

/** An organization a send may name (T-1183): the names are ours (configuration), not untrusted text. */
export interface SendWizardOrganization {
  id: string;
  name: string;
}

/**
 * What the sender says beyond T-1105's context (T-1183): the recipient's name (sealed at rest, never logged), and the basis and the
 * organization, which are the sender's claims and are never read by anything that decides money.
 */
export interface WizardContext {
  recipientName: string;
  qualificationBasis: QualificationBasis;
  organizationId: string;
}

/**
 * Who the sender says the recipient is (T-1105): a category from the closed set (T-1101's) and an optional one-line statement of
 * their tie to Israel, on the same rules as the member's own profile: plain text, at most 280 code points after NFC and trim, no
 * control, bidi or zero-width character. The sender's own words about another person: untrusted, sealed at rest, never logged,
 * never echoed in an error, never read by anything that decides money. The recipient's own profile is private and is never read.
 */
export interface RecipientContext {
  category: RecipientCategory;
  israelConnection?: string;
}

/** Per currency, the amount (minor units) from which the context is required while the flag is on; a currency with none is optional. */
export type RecipientContextThresholds = Readonly<Partial<Record<Currency, bigint>>>;

/**
 * A ledger send carries BOTH parties; a per-diem move leg (T-1163) is a `p2p` transfer with one. Decided by the parties, never by the note
 * (a ledger send's note is member text). Every ledger path checks it before it holds, posts or looks up an account (T-1320).
 */
export const isLedgerSend = (t: Transfer): boolean => t.kind === 'p2p' && t.fromPartyId !== undefined && t.toPartyId !== undefined;

/**
 * What a send under a key is answered with (T-1906): a ledger send of this member's own, checked before anything is stored beside it or
 * driven. A per-diem move leg (one party) is never driven through the ledger (T-1320).
 */
function ownSend(t: Transfer, input: SendInput): void {
  if (!isLedgerSend(t) || t.fromPartyId !== input.fromPartyId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another operation');
}

export interface SendInput {
  fromPartyId: string;
  toPartyId: string;
  amount: Money;
  note?: string;
  /** Validated and only present while the flag is on; stored beside the transfer by `begin`. */
  recipientContext?: RecipientContext;
  /** T-1183: validated and only present while the wizard is in effect; stored beside the transfer by `begin`. */
  wizardContext?: WizardContext;
}

export interface SendActivities {
  begin(input: SendInput, workflowId: string, now: Date): Promise<Transfer>;
  submit(transfer: Transfer, now: Date): Promise<Transfer>;
  /** The book transfer: one journal, wallet → wallet (through fx_position when converting), keyed by the workflow id. */
  post(transfer: Transfer, workflowId: string, now: Date): Promise<{ journalId: string }>;
  settle(transfer: Transfer, journalId: string, now: Date): Promise<Transfer>;
  /** The recipient's notice, idempotent by the workflow id. True when the gate took it, sent or queued for the end of quiet hours. */
  notify(transfer: Transfer, workflowId: string, now: Date): Promise<boolean>;
  /** REQ-PAY-003: a first send over the threshold to a new counterparty waits. */
  shouldHold(transfer: Transfer): Promise<boolean>;
  /** Reserves the money (wallet → pending) and parks the transfer for two hours. */
  hold(transfer: Transfer, workflowId: string, now: Date): Promise<Transfer>;
  /** The hold's time passed: pending → the recipient's wallet, and the transfer settles. */
  release(transfer: Transfer, workflowId: string, now: Date): Promise<Transfer>;
}

export interface SendRun {
  workflowId: string;
  transfer: Transfer;
  replayed: boolean;
  /** True when this run told the recipient, by a text sent or queued (a replay does not). */
  notified: boolean;
  /** True when this run parked the send in a new-pair hold. */
  held: boolean;
}

/**
 * The workflow body: created → submitted → settled, or → pending_hold and, once the time passes, →
 * settled by way of the release (pending_hold → pending → settled); each step safe to repeat. A run on a hold that has not
 * expired returns it; a run on a pending one finishes the release.
 *
 * Two runs under one key (T-1993): a refused step reads the transfer again and goes on from the state it finds, so both runs answer the
 * one transfer. The refusals themselves, and what may post or end a transfer, stay where they are: under the locks of each step.
 */
export async function runSend(a: SendActivities, input: SendInput, workflowId: string, now: Date): Promise<SendRun> {
  let t = await a.begin(input, workflowId, now);
  let replayed = t.state !== 'created';
  const tried: TransferState[] = [];
  for (;;) {
    if (TERMINAL_STATES.has(t.state)) return { workflowId, transfer: t, replayed: true, notified: false, held: false };
    // A hold that has not expired is returned as it is.
    if (t.state === 'pending_hold' && (!t.holdReleasesAt || Date.parse(t.holdReleasesAt) > now.getTime())) return { workflowId, transfer: t, replayed, notified: false, held: false };
    let done: { transfer: Transfer; held: boolean };
    try {
      done = await advance(a, t, workflowId, now);
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      tried.push(t.state);
      const found = await a.begin(input, workflowId, now);
      if (!goesOn(e, t.state, found, tried)) throw e;
      t = found;
      replayed = true;
      continue;
    }
    // Held, or a hold whose return to the sender was recorded: the recipient has nothing to be told.
    if (done.transfer.state !== 'settled') return { workflowId, transfer: done.transfer, replayed, notified: false, held: done.held };
    // The money has moved: nothing from here on may turn the answer into an error. This body does not ask again for a notice that failed (T-1431, O2).
    // Only the run that settled the transfer gets here, so the gate is asked once; it retries a text it queued under the same key.
    const notified = await a.notify(done.transfer, workflowId, now).catch(() => noticeNotSent(RECEIVED_TEMPLATE));
    return { workflowId, transfer: done.transfer, replayed, notified, held: false };
  }
}

/** From a state that is not an end to the hold, to settled, or to cancelled when the hold's money is back with the sender. */
async function advance(a: SendActivities, t: Transfer, workflowId: string, now: Date): Promise<{ transfer: Transfer; held: boolean }> {
  // `pending` is a release that began (the hold left, its journal is posted) and did not finish: it is finished, never posted again.
  if (t.state === 'pending_hold' || t.state === 'pending') return { transfer: await a.release(t, workflowId, now), held: false };
  const submitted = t.state === 'created' ? await a.submit(t, now) : t;
  if (await a.shouldHold(submitted)) return { transfer: await a.hold(submitted, workflowId, now), held: true };
  const { journalId } = await a.post(submitted, workflowId, now);
  return { transfer: await a.settle(submitted, journalId, now), held: false };
}

/**
 * Whether a run refused with `e` while the transfer was `from` goes on from the transfer as it now is. A refusal that is also why the
 * transfer failed stays the answer, and so does that of a release whose hold ended without being paid. Otherwise each state is worked on
 * once, so this ends; `submitted` twice, because the other run may have posted its journal and not have moved the transfer yet.
 */
function goesOn(e: DomainError, from: TransferState, found: Transfer, tried: readonly TransferState[]): boolean {
  if (endedBy(e, found)) return false;
  if ((from === 'pending_hold' || from === 'pending') && TERMINAL_STATES.has(found.state) && found.state !== 'settled') return false;
  return tried.filter((s) => s === found.state).length < (found.state === 'submitted' ? 2 : 1);
}

/** The transfer failed for the reason `e` gives (the codes of `endRefused`). */
const endedBy = (e: DomainError, t: Transfer): boolean => t.state === 'failed' && t.failureCode === (e instanceof RequestClosedError ? 'REQUEST_CLOSED' : e.code);

export { settleKey };

/** The idempotency key of a send's plan usage, in the journal's transaction (and the consumption row a cancel gives back). */
export const usageKey = (workflowId: string): string => `${workflowId}:usage`;

interface Deps {
  db: Database;
  ledger: PostgresLedger;
  accounts: AccountService;
  transfers: TransferService;
  limits: P2pLimitService;
  holds: P2pHoldService;
  kyc: KycService;
  identity: IdentityRepository;
  noticeGate: Pick<NoticeGate, 'send'>;
  preferences: Pick<PreferenceService, 'receiveCurrencyOf'>;
  rates: Pick<RateService, 'rateFor'>;
  /** The recipient's plan markup in basis points (FxService.markupFor). */
  markups: { markupFor(partyId: string): Promise<bigint> };
  /** T-1105: the flag, the cipher for the statement, and the per-currency amount from which the context is required (none: never). */
  /** createApp passes both; a bare service built without them (a unit test) has the context off. */
  flags?: FeatureFlags;
  pii?: PiiCipher;
  contextThresholds?: RecipientContextThresholds;
  /** T-1183: the organizations a wizard send may name (the list is read at each send; empty: none is valid). */
  wizardOrganizations?: readonly SendWizardOrganization[];
}

/** What POST /transfers asks beyond the body: the API route enforces the threshold; an agent intent or a paid request carries no context and is not asked for one. */
export interface SendOptions {
  requireContext?: boolean;
  /** T-1183: POST /transfers only. The wizard rule is in effect when this is set and `phase1.sendWizard` and `phase1.recipientContext` are both on. */
  wizard?: boolean;
}

export class P2pSendService implements SendActivities {
  private readonly d: Deps;
  constructor(d: Deps) {
    this.d = d;
  }

  /** POST /transfers: eligibility, limits and balance, then the workflow. */
  async send(fromPartyId: string, body: unknown, key: string, now: Date, opts: SendOptions = {}): Promise<TransferView> {
    const parsedBody = parse(fromPartyId, body);
    const existing = await this.d.transfers.byKey(key);
    if (existing && (!isLedgerSend(existing) || existing.fromPartyId !== fromPartyId)) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another operation');
    // Flag off: a supplied context is ignored without a word (not validated, not stored, not echoed), so a send never meets it. A replay of a
    // transfer past `created` is answered as it was made: its context is not read again, so a body that would be refused today (the flag
    // toggled, a rule tightened) still returns the original transfer.
    const contextOn = await this.contextOn(fromPartyId);
    const wizardOn = contextOn && opts.wizard === true && (await this.d.flags!.isOn(SEND_WIZARD_FLAG, { partyId: fromPartyId }));
    const stillCreated = !existing || existing.state === 'created';
    // The one case no retry can fix: a stored T-1105 row without the Israel connection (insert-only, first-wins) can never hold all five, so
    // the same key can never finish. 409 (not 422) so the app starts a new send under a new key instead of looping back to step 3 (T-1186).
    const stored = existing && existing.state === 'created' && wizardOn ? await this.storedOf(existing.id) : undefined;
    if (existing && stored?.context && !stored.context.hasConnection) {
      // T-1283: end the key BEFORE telling the app to start a new one. A wizard-off request on this key may still be in flight (or come later)
      // and would settle it, so the sender would pay twice. `created -> failed` is applied under the transfer's row lock; nothing is held
      // before submit, so there is nothing to release. If the lock finds the transfer already past `created` the state machine refuses: then
      // no reason is minted and the key is answered as any replay of a transfer past `created`.
      try {
        // The guard runs under the row lock: `existing` was read without one, and the state machine alone would also fail a submitted,
        // held or pending transfer that another request has moved since.
        await this.d.transfers.apply(existing.id, 'fail', now, {
          failureCode: 'RESTART_REQUIRED',
          reason: 'cannot be completed under this key',
          guard: async (_tx, cur) => {
            if (cur.state !== 'created') throw new DomainError('IDEMPOTENCY_CONFLICT', 'The transfer is no longer created');
          },
        });
      } catch (e) {
        if (!(e instanceof DomainError && e.code === 'IDEMPOTENCY_CONFLICT')) throw e;
        const run = await runSend(this, parsedBody, key, now);
        return this.withContext(view(run.transfer), run.transfer, fromPartyId);
      }
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'This send cannot be completed under this Idempotency-Key; start a new send', { reason: 'start_new_send' });
    }
    const reads = contextOn && stillCreated;
    const parsed = reads ? parseContext(body, wizardOn ? { organizations: this.d.wizardOrganizations ?? [], strict: !existing } : undefined) : undefined;
    if (stored && wizardOn) {
      // A transfer still `created` is never submitted until the stored rows plus this retry hold all five; what a row holds wins (first-wins).
      const have = {
        recipientName: stored.wizard || parsed?.recipientName !== undefined,
        category: stored.context !== undefined || parsed?.category !== undefined,
        israelConnection: stored.context !== undefined || parsed?.israelConnection !== undefined,
        qualificationBasis: stored.wizard || parsed?.qualificationBasis !== undefined,
        organizationId: stored.wizard || parsed?.organizationId !== undefined,
      };
      const missing = WIZARD_ORDER.find((f) => !have[f]);
      if (missing) throw missingField(missing);
    }
    const recipientContext: RecipientContext | undefined = parsed?.category ? { category: parsed.category, ...(parsed.israelConnection !== undefined ? { israelConnection: parsed.israelConnection } : {}) } : undefined;
    const wizardContext: WizardContext | undefined =
      wizardOn && parsed?.recipientName !== undefined && parsed.qualificationBasis !== undefined && parsed.organizationId !== undefined
        ? { recipientName: parsed.recipientName, qualificationBasis: parsed.qualificationBasis, organizationId: parsed.organizationId }
        : undefined;
    const input: SendInput = { ...parsedBody, ...(recipientContext ? { recipientContext } : {}), ...(wizardContext ? { wizardContext } : {}) };
    if (existing) {
      // Still `created`: the request that made it may have died before storing the context. When one is required it must not settle without
      // it, so a bare retry is refused here, before the workflow runs; a retry that carries it (or finds the row) goes on. (The wizard, above, asked for more.)
      if (existing.state === 'created' && !wizardOn && contextOn && opts.requireContext && !recipientContext && this.contextRequired(existing.amount) && !(await this.hasContext(existing.id))) {
        throw new DomainError('VALIDATION_FAILED', 'recipientContext is required for an amount this size', { field: 'recipientContext' });
      }
      const run = await runSend(this, input, key, now);
      return this.withContext(view(run.transfer), run.transfer, fromPartyId);
    }
    // A send that does not exist yet is judged now; a replay of one that does was judged when it was made.
    if (contextOn && !wizardOn && opts.requireContext && !recipientContext && this.contextRequired(input.amount)) throw new DomainError('VALIDATION_FAILED', 'recipientContext is required for an amount this size', { field: 'recipientContext' });
    try {
      await this.eligible(input);
      await this.d.limits.check(fromPartyId, input.amount, now);
      const purse = (await this.d.accounts.purses(fromPartyId)).find((p) => p.currency === input.amount.currency)!;
      if (purse.available.minor < input.amount.minor) throw new DomainError('INSUFFICIENT_FUNDS', 'Not enough in the purse for this transfer', { available: purse.available.minor.toString(), currency: purse.currency });
    } catch (e) {
      // Another run under this key may have made the transfer since the read above, and its own money is what a check met (T-1993): it was
      // judged when it was made, so this call is its replay. The transfer exists now, so the replay does not come back here.
      const made = e instanceof DomainError ? await this.d.transfers.byKey(key) : undefined;
      if (!made || made.fromPartyId !== fromPartyId || endedBy(e as DomainError, made)) throw e;
      return this.send(fromPartyId, body, key, now, opts);
    }
    const run = await runSend(this, input, key, now);
    return this.withContext(view(run.transfer), run.transfer, fromPartyId);
  }

  private async contextOn(partyId: string): Promise<boolean> {
    return this.d.flags && this.d.pii ? this.d.flags.isOn(RECIPIENT_CONTEXT_FLAG, { partyId }) : false;
  }

  private contextRequired(amount: Money): boolean {
    const threshold = this.d.contextThresholds?.[amount.currency];
    return threshold !== undefined && amount.minor >= threshold;
  }

  /**
   * The context stored for a transfer, for its sender alone: the send's own answer carries it, no other view of a transfer does (the
   * cancel answer, the recipient's notification, the journal). Read back from the table, so a replay answers the FIRST context.
   */
  private async withContext(v: TransferView, t: Transfer, senderPartyId: string): Promise<TransferView> {
    if (t.fromPartyId !== senderPartyId) return v;
    // The payment is done by now: a context that cannot be read back (a cipher failure) must not turn a settled send, or every replay of it,
    // into an error. The answer goes without it; nothing about the value or the failure is logged.
    const c = await this.contextOf(t.id).catch(() => undefined);
    return c ? { ...v, recipientContext: c } : v;
  }

  private async hasContext(transferId: string): Promise<boolean> {
    return (await this.d.db.query('select 1 from ops.transfer_recipient_context where transfer_id = $1', [transferId])).rows.length > 0;
  }

  async contextOf(transferId: string): Promise<(RecipientContext & Partial<WizardContext>) | undefined> {
    const r = await this.d.db.query<{ category: RecipientCategory; israel_connection: Uint8Array | null; recipient_name: Uint8Array | null; qualification_basis: QualificationBasis | null; organization_id: string | null }>(
      `select c.category, c.israel_connection, w.recipient_name, w.qualification_basis, w.organization_id
         from ops.transfer_recipient_context c left join ops.transfer_send_wizard w on w.transfer_id = c.transfer_id where c.transfer_id = $1`,
      [transferId],
    );
    const row = r.rows[0];
    if (!row) return undefined;
    return {
      category: row.category,
      ...(row.israel_connection ? { israelConnection: this.d.pii!.open(row.israel_connection, CONTEXT_COL) } : {}),
      ...(row.recipient_name ? { recipientName: this.d.pii!.open(row.recipient_name, NAME_COL) } : {}),
      ...(row.qualification_basis ? { qualificationBasis: row.qualification_basis } : {}),
      ...(row.organization_id ? { organizationId: row.organization_id } : {}),
    };
  }

  /** What the two tables hold for a transfer, as presence only (nothing is opened): the T-1105 row, whether it has the connection, and the wizard row. */
  private async storedOf(transferId: string): Promise<{ context?: { hasConnection: boolean }; wizard: boolean }> {
    const c = await this.d.db.query<{ has_connection: boolean }>('select israel_connection is not null as has_connection from ops.transfer_recipient_context where transfer_id = $1', [transferId]);
    const w = await this.d.db.query('select 1 from ops.transfer_send_wizard where transfer_id = $1', [transferId]);
    return { ...(c.rows[0] ? { context: { hasConnection: c.rows[0].has_connection } } : {}), wizard: w.rows.length > 0 };
  }

  /**
   * Stores the wizard's three fields beside the transfer, as `storeContext` stores T-1105's: `on conflict do nothing`, so the FIRST row stands.
   * The name is sealed under its column's name; nothing here logs it.
   */
  async storeWizard(transferId: string, w: WizardContext, now: Date): Promise<void> {
    const sealed = this.d.pii!.seal(w.recipientName, NAME_COL);
    await this.d.db.query('insert into ops.transfer_send_wizard (transfer_id, recipient_name, qualification_basis, organization_id, created_at) values ($1, $2, $3, $4, $5) on conflict (transfer_id) do nothing', [transferId, sealed, w.qualificationBasis, w.organizationId, now]);
  }

  /**
   * Stores the context beside the transfer. One row per transfer (the table's primary key): `on conflict do nothing` makes a replay, a
   * concurrent twin or a different context under the same key add nothing, so the FIRST one stands. Run by `begin` right after the
   * transfer exists and before it is submitted: if this fails the transfer waits in `created` with nothing moved, the request fails, and
   * the same key finishes it (see `begin`).
   */
  async storeContext(transferId: string, c: RecipientContext, now: Date): Promise<void> {
    const sealed = c.israelConnection === undefined ? null : this.d.pii!.seal(c.israelConnection, CONTEXT_COL);
    await this.d.db.query('insert into ops.transfer_recipient_context (transfer_id, category, israel_connection, created_at) values ($1, $2, $3, $4) on conflict (transfer_id) do nothing', [transferId, c.category, sealed, now]);
  }

  /**
   * POST /transfers/preview (T-0518): what a send of this amount to this member would land as, priced by
   * the very function the send prices with, so the confirm sheet and the journal cannot disagree. The
   * same eligibility as a send (so a stranger's preference cannot be probed); nothing is created, and
   * neither the limits nor the balance are judged: the send itself does that.
   */
  async preview(fromPartyId: string, body: unknown, now: Date): Promise<TransferPreview> {
    const input = parse(fromPartyId, body);
    await this.eligible(input);
    const c = await this.price(input, now);
    return {
      amount: toWire(input.amount),
      received: toWire(c?.received ?? input.amount),
      ...(c ? { rate: rateString(c.rateScaled), rateVersion: c.rateVersion } : {}),
    };
  }

  /** Both sides verified members (REQ-PAY-001): an active account with identity approved. */
  async eligible(input: SendInput): Promise<void> {
    if (input.fromPartyId === input.toPartyId) throw new DomainError('VALIDATION_FAILED', 'You cannot send money to yourself');
    const sender = await this.d.identity.findUser(input.fromPartyId);
    if (!sender || sender.status === 'closed') throw new DomainError('UNAUTHENTICATED', 'Account unavailable');
    await this.d.kyc.requireApproved(input.fromPartyId, 'T1');
    const recipient = await this.d.identity.findUser(input.toPartyId);
    if (!recipient || recipient.status === 'closed' || recipient.status === 'pending') throw new DomainError('NOT_FOUND', 'Recipient is not a member');
    if (!(await this.d.kyc.isApproved(input.toPartyId, 'T1'))) throw new DomainError('FORBIDDEN', 'Recipient has not completed identity verification');
  }

  /** POST /transfers/{id}/cancel: only a held send, only by its sender (REQ-PAY-003). */
  async cancel(partyId: string, transferId: string, now: Date): Promise<TransferView> {
    const t = await this.d.holds.cancel(transferId, partyId, now);
    // Also on a repeated cancel: a cancel that died before the give-back is completed by its retry (idempotent per return key).
    if (t.state === 'cancelled') await this.d.limits.giveBack(usageKey(t.idempotencyKey));
    return view(t);
  }

  // ---- activities ----

  async begin(input: SendInput, workflowId: string, now: Date): Promise<Transfer> {
    const existing = await this.d.transfers.byKey(workflowId);
    if (existing) {
      ownSend(existing, input);
      // Still `created`: the request that made it did not get past the store below. Nothing has moved, so this replay finishes that
      // step; a transfer past `created` takes no context from a replay, so a later request can neither add one nor change it.
      if (existing.state === 'created' && input.recipientContext) await this.storeContext(existing.id, input.recipientContext, now);
      if (existing.state === 'created' && input.wizardContext) await this.storeWizard(existing.id, input.wizardContext, now);
      return existing; // a replay keeps the price it was created at
    }
    let conversion: TransferConversion | undefined;
    try {
      conversion = await this.price(input, now);
    } catch (e) {
      // Made and priced by another run since the read above (T-1993): that price stands.
      if (await this.d.transfers.byKey(workflowId)) return this.begin(input, workflowId, now);
      throw e;
    }
    // One key, one rail (T-1731): a key that names a per-diem send, or that was closed, is refused in the transaction of the insert.
    const t = await this.d.transfers.create(
      { idempotencyKey: workflowId, kind: 'p2p', fromPartyId: input.fromPartyId, toPartyId: input.toPartyId, amount: input.amount, ...(input.note ? { note: input.note } : {}), ...(conversion ? { conversion } : {}) },
      now,
      (tx) => claimSendKey(tx, input.fromPartyId, workflowId, 'ledger'),
    );
    ownSend(t, input); // judged before anything is stored beside it (T-1906)
    // Right after the transfer and before it is submitted. A separate statement, not the transfer's transaction (TransferService is the
    // one writer of ops.transfer): were it to fail here, the transfer is `created`, no journal exists and no money has moved, the request
    // answers an error, and a retry under the key (above) stores it and goes on. A payment is never lost, never doubled and never
    // submitted without the context its sender gave. Two requests racing on one key store one row (`on conflict do nothing`).
    if (input.recipientContext) await this.storeContext(t.id, input.recipientContext, now);
    if (input.wizardContext) await this.storeWizard(t.id, input.wizardContext, now);
    return t;
  }

  /**
   * The received leg when the recipient's receiving currency differs from the sent one: the gross at the
   * club rate, less the recipient's plan markup. PROVIDER_UNAVAILABLE when no valid rate stands (REQ-FX-004).
   */
  async price(input: SendInput, now: Date): Promise<TransferConversion | undefined> {
    const to = await this.d.preferences.receiveCurrencyOf(input.toPartyId, input.amount.currency);
    if (to === input.amount.currency) return undefined;
    const rate = await this.d.rates.rateFor(input.amount.currency, to, now);
    const markupBps = await this.d.markups.markupFor(input.toPartyId);
    const gross = money(applyRate(input.amount.minor, rate.rateScaled), to);
    const received = sub(gross, applyBps(gross, markupBps));
    if (received.minor <= 0n) throw new DomainError('VALIDATION_FAILED', 'The amount is too small to convert', { received: received.minor.toString(), currency: to });
    return { received, rateId: rate.rateId, rateVersion: rate.version, rateScaled: rate.rateScaled, markupBps };
  }

  transferById(id: string): Promise<Transfer | undefined> {
    return this.d.transfers.get(id);
  }

  transferByKey(key: string): Promise<Transfer | undefined> {
    return this.d.transfers.byKey(key);
  }

  /**
   * The guard of the post and of the hold, under the sender's wallet lock: a send has one first journal (never both a hold
   * and a settle), a paid request is claimed with it (T-1885), nothing is posted or held for a send that has ended, and the
   * limits are counted again. The transfer row is read under a share lock, so a refusal ending it waits for this commit.
   */
  private async guard(tx: SqlClient, transfer: Transfer, workflowId: string, step: 'hold' | 'settle', plan: Awaited<ReturnType<P2pLimitService['planFor']>>, now: Date): Promise<void> {
    const taken = await this.d.holds.journalled(workflowId, tx);
    if (taken && taken !== step) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This send already has a journal; send it again to continue');
    await claimRequest(tx, transfer, workflowId, now);
    const row = await tx.query<{ state: string }>('select state from ops.transfer where id = $1 for share', [transfer.id]);
    if (row.rows[0]?.state !== 'submitted') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This send has already ended');
    await this.d.limits.recheck(tx, transfer, plan, usageKey(workflowId), now);
  }

  submit(transfer: Transfer, now: Date): Promise<Transfer> {
    return this.d.transfers.apply(transfer.id, 'submit', now);
  }

  async post(transfer: Transfer, workflowId: string, now: Date): Promise<{ journalId: string }> {
    const from = await this.d.accounts.memberAccount(transfer.fromPartyId!, 'wallet', transfer.amount.currency);
    const plan = await this.d.limits.planFor(transfer.fromPartyId!);
    try {
      // The sender's wallet is locked and checked again inside the posting transaction (T-0544): the pre-checks in send() are an
      // early answer, this is the one that holds when two requests race. The monthly risk limit is counted again under the same lock.
      const journal = await this.d.ledger.postNoOverdraft(
        {
          idempotencyKey: settleKey(workflowId),
          kind: P2P_JOURNAL_KIND,
          transferId: transfer.id,
          effectiveAt: now,
          postings: await this.legs(transfer, from),
          metadata: { workflowId, fromPartyId: transfer.fromPartyId, toPartyId: transfer.toPartyId, ...conversionMetadata(transfer) },
        },
        (tx) => this.guard(tx, transfer, workflowId, 'settle', plan, now),
      );
      return { journalId: journal.id };
    } catch (e) {
      // Refused under the lock (another request got there first): the send ends here, nothing moved, the client is told why.
      await this.d.holds.endRefused(transfer, workflowId, e, now);
      throw e;
    }
  }

  /**
   * The postings from a source account in the sent currency to the recipient's wallet. Same currency: two
   * legs. Converting: the source pays fx_position in the sent currency; fx_position pays out the gross in the
   * received currency, the recipient's wallet takes the received amount and fee income the markup. Balanced
   * per currency; the gap between the club rate and the vendor's lands on fx_position, which reconciliation
   * watches (ADR-007).
   */
  private async legs(transfer: Transfer, source: string): Promise<Posting[]> {
    const { currency } = transfer.amount;
    const c = transfer.conversion;
    if (!c) {
      const to = await this.d.accounts.memberAccount(transfer.toPartyId!, 'wallet', currency);
      return [
        { accountId: source, currency, amountMinor: transfer.amount.minor },
        { accountId: to, currency, amountMinor: -transfer.amount.minor },
      ];
    }
    const to = await this.d.accounts.memberAccount(transfer.toPartyId!, 'wallet', c.received.currency);
    const positionFrom = await this.d.accounts.systemAccount('fx_position', currency);
    const positionTo = await this.d.accounts.systemAccount('fx_position', c.received.currency);
    const feeIncome = await this.d.accounts.systemAccount('fee_income', c.received.currency);
    const markup = markupOf(transfer, c);
    return [
      { accountId: source, currency, amountMinor: transfer.amount.minor },
      { accountId: positionFrom, currency, amountMinor: -transfer.amount.minor },
      { accountId: positionTo, currency: c.received.currency, amountMinor: c.received.minor + markup },
      { accountId: to, currency: c.received.currency, amountMinor: -c.received.minor },
      ...(markup > 0n ? [{ accountId: feeIncome, currency: c.received.currency, amountMinor: -markup }] : []),
    ];
  }

  settle(transfer: Transfer, journalId: string, now: Date): Promise<Transfer> {
    return this.d.transfers.apply(transfer.id, 'settle', now, { journalId });
  }

  /** A send that already has a journal continues from it; only one without is judged. */
  async shouldHold(transfer: Transfer): Promise<boolean> {
    const taken = await this.d.holds.journalled(transfer.idempotencyKey);
    if (taken) return taken === 'hold';
    return this.d.holds.shouldHold(transfer.fromPartyId!, transfer.toPartyId!, transfer.amount);
  }

  async hold(transfer: Transfer, workflowId: string, now: Date): Promise<Transfer> {
    const plan = await this.d.limits.planFor(transfer.fromPartyId!);
    return this.d.holds.hold(transfer, workflowId, now, (tx) => this.guard(tx, transfer, workflowId, 'hold', plan, now));
  }

  /** A converted hold releases here, at the price fixed when it began; a same-currency one through the hold service. */
  async release(transfer: Transfer, workflowId: string, now: Date): Promise<Transfer> {
    // The sender's cancel returned the money and stopped before its state (T-1994): it is recorded as `cancel` does, and nothing is paid.
    // The row is read again: a cancel that has ended the send refuses this release, below.
    if ((await this.d.holds.holdReversed(workflowId)) && (await this.d.transfers.get(transfer.id))?.state === 'pending_hold') {
      await this.d.limits.giveBack(usageKey(workflowId));
      return this.d.holds.cancel(transfer.id, transfer.fromPartyId!, now);
    }
    if (!transfer.conversion) return this.d.holds.release(transfer, workflowId, now);
    if (transfer.state !== 'pending_hold' && transfer.state !== 'pending') throw new DomainError('IDEMPOTENCY_CONFLICT', `Cannot release a transfer that is ${transfer.state}`);
    if (transfer.state === 'pending_hold' && (!transfer.holdReleasesAt || Date.parse(transfer.holdReleasesAt) > now.getTime())) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The hold has not expired yet');
    if (await this.d.holds.holdReversed(workflowId)) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The hold was already returned to the sender');
    const pending = await this.d.accounts.memberAccount(transfer.fromPartyId!, 'pending', transfer.amount.currency);
    const journal = await this.d.ledger.post({
      idempotencyKey: releaseKey(workflowId),
      kind: RELEASE_JOURNAL_KIND,
      transferId: transfer.id,
      effectiveAt: now,
      postings: await this.legs(transfer, pending),
      metadata: { workflowId, heldUntil: transfer.holdReleasesAt, ...conversionMetadata(transfer) },
    }, this.d.holds.endsOnce(transfer, 'release'));
    // A pending row already left its hold (a release that died before it settled): the journal above is the one already posted, and only the settle is left.
    const released = transfer.state === 'pending' ? transfer : await this.d.transfers.apply(transfer.id, 'release_hold', now, { reason: 'hold expired' });
    return this.d.transfers.apply(released.id, 'settle', now, { journalId: journal.id });
  }

  /** P2P sends left submitted, or pending (a release that did not finish), longer than `olderThanMs`: the worker's sweep finishes them with the same keys. */
  // The party filter in the query is `isLedgerSend` in SQL: a per-diem move leg is never swept by the ledger path.
  async stale(now: Date, olderThanMs: number, limit = 100): Promise<Transfer[]> {
    const r = await this.d.db.query<{ id: string }>(`select id from ops.transfer where kind = 'p2p' and from_party_id is not null and to_party_id is not null and state in ('submitted', 'pending') and updated_at <= $1 order by updated_at limit $2`, [new Date(now.getTime() - olderThanMs), limit]);
    const out: Transfer[] = [];
    for (const row of r.rows) {
      const t = await this.d.transfers.get(row.id);
      if (t) out.push(t);
    }
    return out;
  }

  async notify(transfer: Transfer, workflowId: string, now: Date): Promise<boolean> {
    const recipient = await this.d.identity.findUser(transfer.toPartyId!);
    if (!recipient || recipient.status === 'closed') return false;
    // The amount received and the transfer id only: the sender's name and the note are not for an SMS.
    const received = transfer.conversion?.received ?? transfer.amount;
    const told = await this.d.noticeGate.send(
      recipient.partyId,
      { channel: 'sms', template: RECEIVED_TEMPLATE, data: { transferId: transfer.id }, amount: received, category: 'money' },
      noticeKey(transfer, workflowId, 'notify'),
      now,
    );
    return told.action === 'sent' || told.action === 'queued';
  }
}

export function parse(fromPartyId: string, body: unknown): SendInput {
  const b = (body ?? {}) as { toPartyId?: unknown; amount?: unknown; note?: unknown };
  if (typeof b.toPartyId !== 'string' || !isUuidShape(b.toPartyId)) throw new DomainError('VALIDATION_FAILED', 'toPartyId must be a member id');
  let amount: Money;
  try {
    amount = fromWire(b.amount as { minor: string; currency: string });
  } catch {
    throw new DomainError('VALIDATION_FAILED', 'amount must be { minor, currency } in USD or ILS');
  }
  if (amount.minor <= 0n) throw new DomainError('VALIDATION_FAILED', 'Amount must be positive');
  if (b.note !== undefined && (typeof b.note !== 'string' || b.note.length > NOTE_MAX)) throw new DomainError('VALIDATION_FAILED', `note must be text of at most ${NOTE_MAX} characters`);
  return { fromPartyId, toPartyId: b.toPartyId, amount, ...(typeof b.note === 'string' && b.note ? { note: b.note } : {}) };
}

/** What a send body's `recipientContext` carried, after validation; every field is present only when the sender gave it. */
export interface ParsedContext {
  recipientName?: string;
  category?: RecipientCategory;
  israelConnection?: string;
  qualificationBasis?: QualificationBasis;
  organizationId?: string;
}

const refuse = (field: string, message: string): DomainError => new DomainError('VALIDATION_FAILED', message, { field });
const missingField = (f: WizardField): DomainError => refuse(`recipientContext.${f}`, `${f} is required`);

/**
 * The `recipientContext` of a send body, or undefined when it carries none. Refusals name the field and never the text.
 * Without `wizard` this is T-1105's rule: `category` and `israelConnection` only (the wizard's three keys are accepted and ignored, because a
 * member's app may hold a stale capabilities answer). With `wizard` (T-1183) every field is read in the order WIZARD_ORDER and checked; a field
 * missing is refused as `recipientContext.<field>` when `strict`, and left out (for the caller to merge with what is stored) when not.
 */
export function parseContext(body: unknown, wizard?: { organizations: readonly SendWizardOrganization[]; strict: boolean }): ParsedContext | undefined {
  const raw = (body as { recipientContext?: unknown } | null)?.recipientContext;
  if (raw === undefined || raw === null) {
    if (wizard?.strict) throw missingField('recipientName');
    return undefined;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) throw refuse('recipientContext', wizard ? 'recipientContext must be an object' : 'recipientContext must be an object with a category');
  const c = raw as Record<string, unknown>;
  const known = wizard ? WIZARD_KEYS : CONTEXT_KEYS;
  for (const k of Object.keys(c)) if (!known.has(k) && !WIZARD_ONLY_KEYS.has(k)) throw refuse('recipientContext.<unknown>', wizard ? 'unknown field' : 'unknown field; send category and israelConnection');
  const out: ParsedContext = {};
  const strict = wizard?.strict === true;
  for (const f of WIZARD_ORDER) {
    if (!wizard && WIZARD_ONLY_KEYS.has(f)) continue;
    const field = `recipientContext.${f}`;
    const v = c[f];
    switch (f) {
      case 'recipientName': {
        const name = freeText(v === undefined ? null : v, field, RECIPIENT_NAME_MAX);
        if (name !== null) out.recipientName = name;
        break;
      }
      case 'category':
        if (v === undefined && wizard && !strict) break;
        if (typeof v !== 'string' || !(RECIPIENT_CATEGORIES as readonly string[]).includes(v)) throw refuse(field, `category must be one of ${RECIPIENT_CATEGORIES.join(', ')}`);
        out.category = v as RecipientCategory;
        break;
      case 'israelConnection': {
        const t = freeText(v === undefined ? null : v, field, CONNECTION_MAX);
        if (t !== null) out.israelConnection = t;
        break;
      }
      case 'qualificationBasis':
        if (v === undefined) break;
        if (typeof v !== 'string' || !(QUALIFICATION_BASES as readonly string[]).includes(v)) throw refuse(field, `qualificationBasis must be one of ${QUALIFICATION_BASES.join(', ')}`);
        out.qualificationBasis = v as QualificationBasis;
        break;
      case 'organizationId':
        if (v === undefined) break;
        if (typeof v !== 'string' || !wizard!.organizations.some((o) => o.id === v)) throw refuse(field, 'organizationId must be one of the listed organizations');
        out.organizationId = v;
        break;
    }
    if (strict && out[f] === undefined) throw missingField(f);
  }
  return out;
}

/** The markup kept by fee income: the gross at the rate applied, less what the recipient received. */
function markupOf(t: Transfer, c: TransferConversion): bigint {
  return applyRate(t.amount.minor, c.rateScaled) - c.received.minor;
}

function conversionMetadata(t: Transfer): Record<string, unknown> {
  const c = t.conversion;
  if (!c) return {};
  const markup = markupOf(t, c);
  return {
    fx_rate_version: c.rateVersion,
    fx_rate_id: c.rateId,
    fx_markup_bps: Number(c.markupBps),
    rateScaled: c.rateScaled.toString(),
    rate: rateString(c.rateScaled),
    sent: toWire(t.amount),
    received: toWire(c.received),
    markup: toWire(money(markup, c.received.currency)),
  };
}

/** The OpenAPI `TransferPreview`. */
export interface TransferPreview {
  amount: ReturnType<typeof toWire>;
  received: ReturnType<typeof toWire>;
  /** The club rate the send converts at, before the recipient's plan fee; absent when nothing converts. */
  rate?: string;
  rateVersion?: number;
}

/** The OpenAPI `Transfer`. */
export interface TransferView {
  id: string;
  state: Transfer['state'];
  amount: ReturnType<typeof toWire>;
  holdReleasesAt?: string;
  /** The recipient's leg when the send converted (REQ-PAY-006). */
  received?: ReturnType<typeof toWire>;
  rateVersion?: number;
  /** T-1283: why a failed send failed; present only with state `failed`. */
  failureCode?: string;
  /** T-1105: what the sender said about the recipient. Only the send's own answer to its sender carries it. */
  recipientContext?: RecipientContext & Partial<WizardContext>;
}

function view(t: Transfer): TransferView {
  return {
    id: t.id,
    state: t.state,
    amount: toWire(t.amount),
    ...(t.state === 'pending_hold' && t.holdReleasesAt ? { holdReleasesAt: t.holdReleasesAt } : {}),
    ...(t.conversion ? { received: toWire(t.conversion.received), rateVersion: t.conversion.rateVersion } : {}),
    ...(t.state === 'failed' && t.failureCode ? { failureCode: t.failureCode } : {}),
  };
}
