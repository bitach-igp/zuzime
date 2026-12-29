// JIT authorisation (T-0403, REQ-CRD-003, SEQ-01): the processor asks, we answer inside its budget.
// Order of checks, cheapest refusal first: the card and its status, the controls (channel, MCC,
// country, agent mode), the daily and monthly limits, the purse balance, the plan's card entitlement,
// a velocity rule; then one hold journal wallet → pending keyed by the authorisation id. Anything that
// throws or runs past the budget declines TIMEOUT: a decline is cheap to reverse, an approval is not. A declined authorisation leaves no
// hold (T-2264): the plan's allowance is counted, an agent approval claimed again and the budget looked at as the last step of the hold's
// posting transaction.
// Signature verification and the wire shapes belong to the port; PAN never appears here.
// Which purse pays (T-0409, ADR-007, ADR-014 decision 10): the shekel purse first for a merchant in Israel,
// the authorisation's own currency elsewhere; when that purse is short, the other one pays, converted at the
// club rate with the plan markup. One purse pays the whole amount. The hold always lands in the pending purse
// of the authorisation's currency, which is what the processor settles; the rate is looked up only when a
// conversion is the way to approve, so the common path costs nothing extra.
import { applyBps, DomainError, guarded, money, stdoutMetrics, toWire, type Currency, type Metrics, type Money, type Posting } from '@zuz/domain';
import { applyRate, CardIssuingError, type CardIssuingPort, type JitAuthorizationRequest, type JitDecision } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { EntitlementService } from '../billing/entitlements.ts';
import type { MembershipService } from '../billing/memberships.ts';
import type { PlanService } from '../billing/plans.ts';
import type { Database, SqlClient } from '../db.ts';
import type { AppliedRate, RateService } from '../fx/rates.ts';
import { rateString } from '../fx/service.ts';
import type { AccountService } from '../ledger/accounts.ts';
import type { IntentService } from '../intents/service.ts';
import type { PostgresLedger } from '../ledger/post.ts';
import { controlsFromWire, replacedCardId, type WireControls } from './service.ts';

/** Entitlement key a plan may carry to cap card spend per month, in minor units. */
export const CARD_SPEND_ENTITLEMENT = 'card.monthlySpendMinor';
/** Risk rule v1: more than this many approvals on one card within a minute is a velocity decline. */
export const VELOCITY_LIMIT_PER_MINUTE = 10;
/** Kill switch for every agentic authorisation, whatever the funder's per-card mode (REQ-CRD-008). */
export const AGENTIC_FLAG = 'card.agentic';
/** Our own budget, under the processor's. Past it we decline rather than let the processor time out on us. */
export const DECISION_BUDGET_MS = 250;
export const holdKey = (authId: string): string => `jit:${authId}`;
/**
 * A late claim of the hold journal `hold` (SQL alias from the caller's own query) is in force: the journal under `{hold key}:late`, not
 * reversed, or reversed and put back. A clearing under `{hold key}:end` is no late claim.
 */
export const lateClaimed = (hold: string): string => `exists (select 1 from ledger.journal l where l.idempotency_key = ${hold}.idempotency_key || ':late'
  and (with recursive line(id, n) as (select l.id, 0 union all select x.id, line.n + 1 from line join ledger.journal x on x.reverses_id = line.id) select max(n) % 2 = 0 from line))`;
/**
 * The hold counts in the card's daily, monthly and per-minute limits and in spending: no correction reversed it, or a late claim of it is in
 * force (T-2170). An anti-join on `reverses_id`, which is unique and so indexed; the claim is looked up, by its key, only for a corrected
 * hold. Keep it an anti-join: as a subquery for every hold it raises the planner's estimate with the size of the journal.
 */
export const holdCounts = (hold: string): string => `not exists (select 1 from ledger.journal r where r.reverses_id = ${hold}.id and not ${lateClaimed(hold)})`;

export interface JitDeps {
  db: Database;
  port: CardIssuingPort;
  ledger: PostgresLedger;
  /** Read-only lookups only: this path never creates an account (T-0413). */
  accounts: Pick<AccountService, 'findMemberAccount' | 'findSystemAccount'>;
  memberships: MembershipService;
  entitlements: EntitlementService;
  plans: PlanService;
  flags: FeatureFlags;
  intents: IntentService;
  /** Club rates and plan markups for a purchase the other purse pays; without them only the same-currency purse is tried. */
  fx?: { rates: Pick<RateService, 'rateFor'>; markups: { markupFor(partyId: string): Promise<bigint> } };
  budgetMs?: number;
  /** Where the decision's duration and error go (T-0053); stdout by default. Nothing it does can change a decision. */
  metrics?: Metrics;
}

/** The purse that pays, and the conversion when it is not the authorisation's currency. */
interface Funding {
  currency: Currency;
  wallet: string;
  conversion?: { rate: AppliedRate; gross: bigint; markup: bigint; markupBps: bigint };
}

export interface JitOutcome {
  decision: JitDecision;
  /** Set when a hold was posted (or found, on a replay). */
  journalId?: string;
  elapsedMs: number;
}

interface CardRow {
  id: string;
  party_id: string;
  status: 'inactive' | 'active' | 'frozen' | 'closed';
  currency: Currency;
  controls: WireControls;
}

/** Shared by the budget and the hold's posting, whichever comes first: once `expired` no hold is posted, once `posting` the budget no longer answers. */
interface Turn {
  expired: boolean;
  posting: boolean;
}

const decline = (reason: Extract<JitDecision, { approve: false }>['reason']): JitDecision => ({ approve: false, reason });

export class JitService {
  private readonly budgetMs: number;
  private readonly d: JitDeps;
  private readonly metrics: Metrics;
  constructor(d: JitDeps) {
    this.d = d;
    this.metrics = guarded(d.metrics ?? stdoutMetrics);
    this.budgetMs = d.budgetMs ?? DECISION_BUDGET_MS;
  }

  /** The HTTP body: verify and parse through the port, decide, encode in the processor's format. */
  async handle(headers: Record<string, string>, rawBody: string, now: Date): Promise<{ status: number; body: unknown; outcome?: JitOutcome }> {
    let req: JitAuthorizationRequest;
    try {
      req = await this.d.port.parseAuthorization(headers, rawBody);
    } catch (e) {
      if (e instanceof CardIssuingError && e.code === 'BAD_SIGNATURE') throw new DomainError('UNAUTHENTICATED', 'Authorisation request signature could not be verified');
      // A request the port cannot read is a port error (a forged signature is not: it says nothing about the provider).
      this.metrics.providerError('card-issuing');
      throw new DomainError('VALIDATION_FAILED', 'Authorisation request could not be parsed');
    }
    const outcome = await this.decide(req, now);
    return { ...this.d.port.encodeDecision(outcome.decision), outcome };
  }

  /** Fail closed: a throw or a budget overrun is a TIMEOUT decline, never an approval and never a 500. */
  async decide(req: JitAuthorizationRequest, now: Date): Promise<JitOutcome> {
    const started = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failed = false;
    const turn: Turn = { expired: false, posting: false };
    const budget = new Promise<JitOutcome>((resolve) => {
      timer = setTimeout(() => {
        // The hold has passed its last step and only commits: the answer is what the commit does.
        if (turn.posting) return;
        turn.expired = true;
        failed = true;
        resolve({ decision: decline('TIMEOUT'), elapsedMs: performance.now() - started });
      }, this.budgetMs);
    });
    let outcome: JitOutcome;
    try {
      outcome = await Promise.race([this.evaluate(req, now, started, turn), budget]);
    } catch {
      failed = true;
      outcome = { decision: decline('TIMEOUT'), elapsedMs: performance.now() - started };
    } finally {
      if (timer) clearTimeout(timer);
    }
    // One line per decision with its duration and whether it failed closed (error rate = average of jit.error). The emitter is guarded: it cannot throw or alter `outcome`.
    this.metrics.jitDecision(outcome.elapsedMs, failed);
    return outcome;
  }

  private async evaluate(req: JitAuthorizationRequest, now: Date, started: number, turn: Turn): Promise<JitOutcome> {
    const done = (decision: JitDecision, journalId?: string): JitOutcome => ({ decision, ...(journalId ? { journalId } : {}), elapsedMs: performance.now() - started });
    if (req.amount.minor <= 0n) return done(decline('LIMIT_EXCEEDED'));

    // One round trip: the prior answer for a replayed authorisation id, the card, and both purses with
    // the wallet balance. A replay answers what the first one did, without a second hold.
    const lookup = await this.d.db.query<LookupRow>(
      `select (select id from ledger.journal where idempotency_key = $1) as prior_journal,
              c.id, c.party_id, c.type, c.status, c.currency, c.controls, c.workflow_id,
              w.id as wallet_id, wb.balance_minor::text as wallet_balance, p.id as pending_id, t.status as token_status,
              o.id as other_wallet_id, ob.balance_minor::text as other_balance
         from (select 1) as one
         left join cards.card c on c.processor_card_id = $2
         left join ledger.account w on w.owner_party_id = c.party_id and w.currency = $3 and w.type = 'wallet'
         left join ops.account_balance wb on wb.account_id = w.id
         left join ledger.account p on p.owner_party_id = c.party_id and p.currency = $3 and p.type = 'pending'
         left join cards.card_token t on t.card_id = c.id and t.token_id = $4
         left join ledger.account o on o.owner_party_id = c.party_id and o.currency = $5 and o.type = 'wallet'
         left join ops.account_balance ob on ob.account_id = o.id`,
      [holdKey(req.authId), req.cardId, req.amount.currency, req.tokenId ?? '', otherCurrency(req.amount.currency)],
    );
    const row = lookup.rows[0]!;
    if (row.prior_journal) return done({ approve: true, holdAmount: req.amount }, row.prior_journal);
    if (!row.id || !row.party_id || !row.status || !row.controls || !row.currency || row.status === 'closed') return done(decline('UNKNOWN_CARD'));
    const card: CardRow = { id: row.id, party_id: row.party_id, status: row.status, currency: row.currency, controls: row.controls };
    if (card.status !== 'active') return done(decline('CARD_FROZEN'));
    // A wallet token we know to be suspended or deleted pays nothing, whatever the card's own status (REQ-CRD-004).
    if (row.token_status && row.token_status !== 'active') return done(decline('CARD_FROZEN'));

    const controls = controlsFromWire(card.controls);
    if ((req.channel === 'atm' && !controls.atm) || (req.channel === 'online' && !controls.online)) return done(decline('CHANNEL_BLOCKED'));
    if (controls.blockedMccs.includes(req.merchant.mcc)) return done(decline('MCC_BLOCKED'));
    if (controls.allowedCountries && !controls.allowedCountries.includes(req.merchant.country)) return done(decline('COUNTRY_BLOCKED'));
    // Agentic purchases (REQ-CRD-008): the flag is the kill switch; then the funder's per-card mode.
    // off declines; under_amount approves below the threshold in the card's currency; anything else
    // needs an approval the member gave in-app, which one authorisation then spends.
    let approvalToSpend: string | undefined;
    if (req.agentic) {
      if (!(await this.d.flags.isOn(AGENTIC_FLAG, { partyId: card.party_id }))) return done(decline('AGENT_NOT_ALLOWED'));
      const mode = controls.agentPurchases;
      if (mode === 'off') return done(decline('AGENT_NOT_ALLOWED'));
      const underThreshold = typeof mode === 'object' && req.amount.currency === card.currency && req.amount.minor <= mode.underMinor;
      if (!underThreshold) {
        // A token without an id is the card itself, not a key every such card shares.
        const tokenId = req.tokenId ?? `card:${card.id}`;
        const approved = await this.d.intents.approvedAgentPurchase(card.party_id, { tokenId, cardId: card.id, authId: req.authId, mcc: req.merchant.mcc, merchantName: req.merchant.name, country: req.merchant.country, amount: req.amount }, now);
        if (!approved) {
          await this.d.intents.openAgentPurchase({ partyId: card.party_id, cardId: card.id, tokenId, authId: req.authId, amount: req.amount, mcc: req.merchant.mcc, country: req.merchant.country, merchantName: req.merchant.name }, now);
          return done(decline('AGENT_NOT_ALLOWED'));
        }
        approvalToSpend = approved.id;
      }
    }

    const currency = req.amount.currency;
    if (!row.wallet_id && !row.other_wallet_id) return done(decline('INSUFFICIENT_FUNDS')); // no purse, nothing to spend
    // The pending purse is provisioned when the card is issued (T-0413). The path only reads accounts, so a card without one throws here and
    // the decision is a TIMEOUT decline.
    const pending = row.pending_id ?? (await this.d.accounts.findMemberAccount(card.party_id, 'pending', currency));

    // One read for both windows, daily first (T-0774); either answers LIMIT_EXCEEDED. No hold is read when no limit applies.
    // The limits come from the card before when this one replaced it, and so do the holds counted under them (T-1777, T-2241).
    const replaced = row.type === 'physical' ? await closedPhysicalCards(this.d.db, card.party_id, now) : await replacedCards(this.d.db, row.workflow_id ?? '', now);
    if (await firstSpendLimitHit(this.d.db, { cardId: card.id, replaced, pendingAccount: pending, now, amount: req.amount, ...(controls.dailyLimit ? { dailyLimit: controls.dailyLimit } : {}), ...(controls.monthlyLimit ? { monthlyLimit: controls.monthlyLimit } : {}) })) return done(decline('LIMIT_EXCEEDED'));

    const funding = await this.funding(card.party_id, req, row, now);
    if (!funding) return done(decline('INSUFFICIENT_FUNDS'));

    // Velocity and the plan's card cap in parallel: independent reads, one wait.
    const [recent, membership] = await Promise.all([
      this.d.db.query<{ n: number }>(`select count(*)::int as n from ledger.journal j where j.kind = 'auth_hold' and j.metadata->>'cardId' = any($1::text[]) and j.effective_at > $2 and ${holdCounts('j')}`, [[card.id, ...replaced], new Date(now.getTime() - 60_000)]),
      this.d.memberships.forMember(card.party_id),
    ]);
    if ((recent.rows[0]?.n ?? 0) >= VELOCITY_LIMIT_PER_MINUTE) return done(decline('LIMIT_EXCEEDED'));
    // The plan's card cap governs an active membership; a paused, past-due or cancelled one leaves the
    // member's own money to the balance check alone.
    const active = membership?.status === 'active' ? membership : undefined;
    const plan = active ? await this.d.plans.get(active.planCode, active.planVersion) : undefined;
    const capped = Boolean(plan?.entitlements[CARD_SPEND_ENTITLEMENT]);
    if (active && capped) {
      const e = await this.d.entitlements.can(active, CARD_SPEND_ENTITLEMENT, req.amount.minor, now);
      if (!e.allowed) return done(decline('LIMIT_EXCEEDED'));
    }

    // The funding wallet is locked and checked again inside the posting transaction (T-0544): the balance read above is the early answer,
    // this one holds when two authorisations for one wallet race (REQ-CRD-003). Held only for the check and the writes.
    // The approval is spent before the hold is posted, in one conditional update: of two racing authorisations only one gets it (F45).
    if (approvalToSpend && !(await this.d.intents.consumeAgentPurchase(approvalToSpend, req.authId))) return done(decline('AGENT_NOT_ALLOWED'));
    let journal;
    try {
      journal = await this.d.ledger.postNoOverdraft({
        idempotencyKey: holdKey(req.authId),
        kind: 'auth_hold',
        effectiveAt: now,
        postings: await this.holdLegs(funding, req.amount, pending),
        metadata: {
          cardId: card.id,
          authId: req.authId,
          mcc: req.merchant.mcc,
          country: req.merchant.country,
          channel: req.channel,
          ...(req.tokenId ? { tokenId: req.tokenId } : {}),
          ...(req.agentic ? { agentic: true } : {}),
          ...(funding.conversion
            ? {
                fx_rate_version: funding.conversion.rate.version,
                fx_rate_id: funding.conversion.rate.rateId,
                fx_markup_bps: Number(funding.conversion.markupBps),
                rate: rateString(funding.conversion.rate.rateScaled),
                paidFrom: toWire(money(funding.conversion.gross + funding.conversion.markup, funding.currency)),
                markup: toWire(money(funding.conversion.markup, funding.currency)),
              }
            : {}),
        },
      }, undefined, async (tx) => {
        // The allowance counter's row is locked after the balance rows, the order of every other writer of it (release, late claim, correction).
        // A refusal is thrown on, so the journal, the balances and the consumption row roll back together.
        if (active && capped) await this.d.entitlements.consume(active, CARD_SPEND_ENTITLEMENT, req.amount.minor, holdKey(req.authId), now, tx);
        // Claimed again, on this transaction: another attempt of this authorisation may have given the approval back since it was spent above.
        // The intent's row stays locked until the commit, so a release waits and then sees the hold.
        if (approvalToSpend && !(await this.d.intents.consumeAgentPurchase(approvalToSpend, req.authId, tx))) throw new DomainError('AGENT_NOT_ALLOWED', 'The approval is no longer free');
        // Last, with only the commit left: a decision already answered TIMEOUT posts no hold.
        if (turn.expired) throw new Error('The decision budget ran out before the hold was posted');
        turn.posting = true;
      });
    } catch (e) {
      // Past the last step a failure does not say whether the commit took: the hold's key does. A read that fails too is thrown on, so the
      // answer is TIMEOUT and the approval stays claimed.
      if (turn.posting) {
        const posted = await this.d.db.query<{ id: string }>('select id::text as id from ledger.journal where idempotency_key = $1', [holdKey(req.authId)]);
        if (posted.rows[0]) return done({ approve: true, holdAmount: req.amount }, posted.rows[0].id);
      }
      // The hold did not happen: the approval goes back, so the member's yes is not burned by a refusal.
      // Best effort: a failure to give it back must not hide why the hold failed (the same authorisation finds its approval again on a retry).
      if (approvalToSpend) await this.d.intents.releaseAgentPurchase(approvalToSpend, req.authId).catch(() => undefined);
      if (e instanceof DomainError && (e.code === 'INSUFFICIENT_FUNDS' || e.code === 'LIMIT_EXCEEDED' || e.code === 'AGENT_NOT_ALLOWED')) return done(decline(e.code));
      throw e;
    }
    return done({ approve: true, holdAmount: req.amount }, journal.id);
  }

  /**
   * The purse that pays the whole amount: the shekel purse first for a merchant in Israel, the authorisation's
   * currency elsewhere, then the other. A purse in another currency pays the amount converted at the club rate
   * plus the plan markup; without a valid rate (or without the FX deps) that purse is skipped, never guessed.
   */
  private async funding(partyId: string, req: JitAuthorizationRequest, row: LookupRow, now: Date): Promise<Funding | undefined> {
    const auth = req.amount.currency;
    const other = otherCurrency(auth);
    // Credit-normal purses: the ledger balance is negative what the member owns.
    const purses: Record<Currency, { id: string | null; available: bigint }> = {
      [auth]: { id: row.wallet_id, available: -BigInt(row.wallet_balance ?? '0') },
      [other]: { id: row.other_wallet_id, available: -BigInt(row.other_balance ?? '0') },
    } as Record<Currency, { id: string | null; available: bigint }>;
    const order: Currency[] = req.merchant.country === 'IL' && auth !== 'ILS' ? ['ILS', auth] : [auth, other];
    for (const c of order) {
      const p = purses[c];
      if (!p.id) continue;
      if (c === auth) {
        if (p.available >= req.amount.minor) return { currency: c, wallet: p.id };
        continue;
      }
      if (!this.d.fx) continue;
      let rate: AppliedRate;
      try {
        rate = await this.d.fx.rates.rateFor(auth, c, now);
      } catch {
        continue; // no valid club rate: this purse cannot pay
      }
      const markupBps = await this.d.fx.markups.markupFor(partyId);
      const gross = applyRate(req.amount.minor, rate.rateScaled);
      const markup = applyBps(money(gross, c), markupBps).minor;
      if (gross > 0n && p.available >= gross + markup) return { currency: c, wallet: p.id, conversion: { rate, gross, markup, markupBps } };
    }
    return undefined;
  }

  /**
   * Wallet → pending in the authorisation's currency. Converted: the paying purse gives the gross plus the
   * markup; fx_position takes the gross and fee income the markup in that currency, and fx_position pays the
   * authorisation amount into pending in the authorisation's currency. Balanced per currency.
   */
  private async holdLegs(f: Funding, amount: Money, pending: string): Promise<Posting[]> {
    const { minor, currency } = amount;
    if (!f.conversion) {
      return [
        { accountId: f.wallet, currency, amountMinor: minor },
        { accountId: pending, currency, amountMinor: -minor },
      ];
    }
    const { gross, markup } = f.conversion;
    return [
      { accountId: f.wallet, currency: f.currency, amountMinor: gross + markup },
      { accountId: await this.d.accounts.findSystemAccount('fx_position', f.currency), currency: f.currency, amountMinor: -gross },
      ...(markup > 0n ? [{ accountId: await this.d.accounts.findSystemAccount('fee_income', f.currency), currency: f.currency, amountMinor: -markup }] : []),
      { accountId: await this.d.accounts.findSystemAccount('fx_position', currency), currency, amountMinor: minor },
      { accountId: pending, currency, amountMinor: -minor },
    ];
  }
}

/** Covers the last minute before a month begins, and an approval given while the issuer was still closing the card. */
const CLOSE_MARGIN_MS = 86_400_000;
/** A card closed before this holds nothing that a limit or the per-minute rule still counts. */
const closedSince = (now: Date): Date => new Date(startOfUtcMonth(now).getTime() - CLOSE_MARGIN_MS);

/**
 * The cards that the card of this workflow replaced, back to those closed a day before the start of the UTC month: an older one holds
 * nothing that a limit or the per-minute rule still counts. Each is named by the next one's workflow id; a card that replaced none costs no
 * query. `updated_at` of a closed card is when it was closed, or when a second close at the same time ended.
 */
export async function replacedCards(db: SqlClient, workflowId: string, now: Date): Promise<string[]> {
  const first = replacedCardId(workflowId);
  if (!first) return [];
  const r = await db.query<{ id: string }>(
    `with recursive replaced(id, workflow_id) as (
       select c.id, c.workflow_id from cards.card c where c.id = $1::uuid and c.updated_at >= $2
       union
       select c.id, c.workflow_id from replaced r join cards.card c on c.id = case when r.workflow_id like 'card-replace:%' then split_part(r.workflow_id, ':', 2)::uuid end and c.updated_at >= $2
     )
     select id::text as id from replaced`,
    [first, closedSince(now)],
  );
  return r.rows.map((x) => x.id);
}

/**
 * The member's closed physical cards, back to the same bound. One physical card is open at a time, so these are the cards the open one
 * replaced (T-2241). A physical card's workflow id does not name the one before it.
 */
export async function closedPhysicalCards(db: SqlClient, partyId: string, now: Date): Promise<string[]> {
  const r = await db.query<{ id: string }>(`select id::text as id from cards.card where party_id = $1 and type = 'physical' and status = 'closed' and updated_at >= $2`, [partyId, closedSince(now)]);
  return r.rows.map((x) => x.id);
}

export type SpendLimitHit = 'daily' | 'monthly';

/**
 * The first spend limit the authorisation would break, the daily one before the monthly one, or undefined.
 * A limit applies only in the authorisation's currency. One read-only statement sums what this card, and the cards it
 * replaced (`replacedCards`, `closedPhysicalCards`), held on the pending purse, in the holds that count (`holdCounts`): from the start of the UTC month, and
 * (`filter`) from the start of the UTC day, which is never before it. No limit applying means no query. The caller maps either hit to LIMIT_EXCEEDED.
 */
export async function firstSpendLimitHit(
  db: SqlClient,
  i: { cardId: string; replaced?: readonly string[]; pendingAccount: string; now: Date; amount: Money; dailyLimit?: Money; monthlyLimit?: Money },
): Promise<SpendLimitHit | undefined> {
  const daily = i.dailyLimit && i.dailyLimit.currency === i.amount.currency ? i.dailyLimit : undefined;
  const monthly = i.monthlyLimit && i.monthlyLimit.currency === i.amount.currency ? i.monthlyLimit : undefined;
  if (!daily && !monthly) return undefined;
  const r = await db.query<{ day_held: string; month_held: string }>(
    `select coalesce(sum(-p.amount_minor), 0)::text as month_held,
            coalesce(sum(-p.amount_minor) filter (where j.effective_at >= $4), 0)::text as day_held
       from ledger.journal j join ledger.posting p on p.journal_id = j.id
      where j.kind = 'auth_hold' and j.metadata->>'cardId' = any($1::text[]) and p.account_id = $2 and j.effective_at >= $3 and ${holdCounts('j')}`,
    [[i.cardId, ...(i.replaced ?? [])], i.pendingAccount, startOfUtcMonth(i.now), startOfUtcDay(i.now)],
  );
  if (daily && BigInt(r.rows[0]?.day_held ?? '0') + i.amount.minor > daily.minor) return 'daily';
  if (monthly && BigInt(r.rows[0]?.month_held ?? '0') + i.amount.minor > monthly.minor) return 'monthly';
  return undefined;
}

interface LookupRow {
  prior_journal: string | null;
  id: string | null;
  party_id: string | null;
  type: 'virtual' | 'physical' | null;
  status: CardRow['status'] | null;
  currency: Currency | null;
  controls: WireControls | null;
  workflow_id: string | null;
  wallet_id: string | null;
  wallet_balance: string | null;
  pending_id: string | null;
  token_status: 'active' | 'suspended' | 'deleted' | null;
  other_wallet_id: string | null;
  other_balance: string | null;
}

const otherCurrency = (c: Currency): Currency => (c === 'USD' ? 'ILS' : 'USD');

const startOfUtcDay = (d: Date): Date => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const startOfUtcMonth = (d: Date): Date => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));

