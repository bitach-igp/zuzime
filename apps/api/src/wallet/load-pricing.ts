// Pricing, journal legs and request parsing of a load (T-0501, T-0517, ADR-007), split from loads.ts (T-0767): the one conversion a load into
// another purse is priced at when it begins, the postings of its settle and hold journals, where a load lands, and the POST /loads body
// checks. Moved from LoadService with the SQL, the ordering, the account lookups and the error text unchanged; each function takes the
// narrow slice of `Deps` it reads and returns a plain value.
import { applyBps, DomainError, fromWire, isUuidShape, money, sub, type Currency, type Money, type Posting } from '@zuz/domain';
import { applyRate, type FundingAccountPort, type FundingMethod } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { MembershipService } from '../billing/memberships.ts';
import type { RateService } from '../fx/rates.ts';
import type { Database, SqlClient } from '../db.ts';
import type { AccountService } from '../ledger/accounts.ts';
import type { Transfer, TransferConversion } from '../transfers/service.ts';
import type { FundingDetails } from './load-accounts.ts';
import { assertMayLoad } from './load-permission.ts';
import type { HostedPayer } from './load-payer.ts';
import { markupOf } from './load-model.ts';
import { ACH_FLAG, LOAD_METHODS, PURSE_CURRENCIES, type LoadInput } from './load-workflow.ts';

/** The part of `LoadService`'s dependencies the pricing step reads. */
export interface PricingDeps {
  db: Database;
  rates?: Pick<RateService, 'rateFor'> | undefined;
  markups?: { markupFor(partyId: string): Promise<bigint> } | undefined;
}

/** The part of `LoadService`'s dependencies the journal legs read. */
export interface LegsDeps {
  accounts: AccountService;
}

/** The part of `LoadService`'s dependencies the request parsing reads. */
export interface ParseDeps {
  flags: FeatureFlags;
  memberships: MembershipService;
  fundingAccounts?: FundingAccountPort | undefined;
  details?: { read(partyId: string): Promise<FundingDetails | undefined> } | undefined;
  hostedPayer?: HostedPayer | undefined;
}

/** The largest amount a `bigint` column holds (T-2060). */
export const MAX_MINOR = 9_223_372_036_854_775_807n;
export const tooLarge = (): DomainError => new DomainError('VALIDATION_FAILED', 'The amount is too large');

/**
 * The conversion a load into another purse settles at: the club rate, less the purse owner's plan markup,
 * like every conversion (ADR-007, ADR-014 decision 2). At the mid rate a load through the other purse would
 * be a free conversion that undercuts the convert screen.
 */
export async function price(d: PricingDeps, input: LoadInput, now: Date, workflowId: string): Promise<TransferConversion | undefined> {
  const purse = input.purse ?? input.amount.currency;
  if (input.quoteId !== undefined) return quotedPrice(d.db, input, purse, workflowId, now);
  if (purse === input.amount.currency) return undefined;
  if (!d.rates || !d.markups) throw new DomainError('PROVIDER_UNAVAILABLE', 'Loads into another currency are not available right now');
  const rate = await d.rates.rateFor(input.amount.currency, purse, now);
  const markupBps = await d.markups.markupFor(input.memberPartyId);
  const gross = money(applyRate(input.amount.minor, rate.rateScaled), purse);
  if (gross.minor > MAX_MINOR) throw tooLarge();
  const received = sub(gross, applyBps(gross, markupBps));
  if (received.minor <= 0n) throw new DomainError('VALIDATION_FAILED', 'The amount is too small to convert');
  return { received, rateId: rate.rateId, rateVersion: rate.version, rateScaled: rate.rateScaled, markupBps };
}

/** `quoteSpent` (T-2061) tells the client that nothing exists or will be made under this request's key from this quote. Absent, not known. */
const unusableQuote = (quoteId: string, spent: boolean): DomainError => new DomainError('QUOTE_EXPIRED', 'This quote is no longer available; get a fresh one', { quoteId, ...(spent ? { quoteSpent: true } : {}) });

/** `spent_key` of a quote refused to a load: shorter than any Idempotency-Key, so it names none. */
const REFUSED = 'refused';

/**
 * The price of the load quote the payer accepted (T-2059): theirs, for this member, amount and purse, live, and not charged by another load.
 * `claimQuote` spends it with the transfer's insert. A refusal spends it too (T-2060): another request under this key, which looked while the
 * quote still stood, must not charge it after the payer was told it is gone.
 */
async function quotedPrice(db: Database, input: LoadInput, purse: Currency, workflowId: string, now: Date): Promise<TransferConversion> {
  const quoteId = input.quoteId!;
  const q = (await db.query<{ total_minor: string; to_currency: Currency; rate_id: string; rate_version: number; rate_scaled: string; markup_bps: string }>(
    `select total_minor::text, to_currency, rate_id, rate_version, rate_scaled::text, markup_bps::text from ops.fx_quote
      where id = $1 and party_id = $2 and load_member_party_id = $3 and from_minor = $4 and from_currency = $5 and to_currency = $6
        and expires_at >= $7 and (spent_key is null or spent_key = $8)`,
    [quoteId, input.payerPartyId, input.memberPartyId, input.amount.minor.toString(), input.amount.currency, purse, now, workflowId],
  )).rows[0];
  if (!q) {
    // The payer's own load quote only, never a conversion's (T-2062). It waits for a claim in progress, and then leaves that claim standing.
    const voided = (await db.query('update ops.fx_quote set spent_key = $3, spent_at = $4 where id = $1 and party_id = $2 and load_member_party_id is not null and spent_key is null', [quoteId, input.payerPartyId, REFUSED, now])).rowCount > 0;
    // Or spent before, but not under this key: a claim under it may still make something (T-2061).
    const spent = voided || (await db.query('select 1 from ops.fx_quote where id = $1 and party_id = $2 and spent_key <> $3', [quoteId, input.payerPartyId, workflowId])).rowCount > 0;
    throw unusableQuote(quoteId, spent);
  }
  return { received: money(BigInt(q.total_minor), q.to_currency), rateId: q.rate_id, rateVersion: q.rate_version, rateScaled: BigInt(q.rate_scaled), markupBps: BigInt(q.markup_bps) };
}

/** Spends the quote under the load's key, in the transaction that inserts its transfer: of two loads at once, one gets it and the other makes nothing. */
export const claimQuote = (quoteId: string, workflowId: string, now: Date) => async (tx: SqlClient): Promise<void> => {
  const r = await tx.query(`update ops.fx_quote set spent_key = $2, spent_at = coalesce(spent_at, $3) where id = $1 and (spent_key is null or spent_key = $2)`, [quoteId, workflowId, now]);
  if (r.rowCount === 0) throw unusableQuote(quoteId, true);
};

/** Whether this load's key is the one that spent the quote: a replay that names another quote names another load. */
export async function quoteSpentBy(db: Database, quoteId: string, workflowId: string): Promise<boolean> {
  return (await db.query('select 1 from ops.fx_quote where id = $1 and spent_key = $2', [quoteId, workflowId])).rowCount > 0;
}

/** Whether this load's key spent a load quote of the payer's: a repeat that names none names another load (T-2060). */
export async function loadedByQuote(db: Database, payerPartyId: string, workflowId: string): Promise<boolean> {
  return (await db.query('select 1 from ops.fx_quote where party_id = $1 and spent_key = $2 and load_member_party_id is not null', [payerPartyId, workflowId])).rowCount > 0;
}

/**
 * partner_settlement in the instrument currency to the member's wallet or pending purse. Same currency:
 * two legs. Converting: fx_position takes the instrument amount and pays out the gross in the purse
 * currency; the purse takes the credited amount and fee income the markup, when above zero. Balanced per
 * currency; the gap to the vendor's real rate is fx_position's to carry.
 */
export async function legs(d: LegsDeps, transfer: Transfer, into: 'wallet' | 'pending'): Promise<Posting[]> {
  const { minor, currency } = transfer.amount;
  const partner = await d.accounts.systemAccount('partner_settlement', currency);
  const c = transfer.conversion;
  if (!c) {
    const dest = await destination(d, transfer, into, currency);
    return [
      { accountId: partner, currency, amountMinor: minor },
      { accountId: dest, currency, amountMinor: -minor },
    ];
  }
  const to = c.received.currency;
  const dest = await destination(d, transfer, into, to);
  const markup = markupOf(transfer, c);
  return [
    { accountId: partner, currency, amountMinor: minor },
    { accountId: await d.accounts.systemAccount('fx_position', currency), currency, amountMinor: -minor },
    { accountId: await d.accounts.systemAccount('fx_position', to), currency: to, amountMinor: c.received.minor + markup },
    { accountId: dest, currency: to, amountMinor: -c.received.minor },
    ...(markup > 0n ? [{ accountId: await d.accounts.systemAccount('fee_income', to), currency: to, amountMinor: -markup }] : []),
  ];
}

/** Where a load lands: the member's wallet or pending purse, or for an institution's pull its own account or its hold. */
export function destination(d: LegsDeps, transfer: Transfer, into: 'wallet' | 'pending', currency: Currency): Promise<string> {
  const owner = transfer.toPartyId!;
  if (transfer.kind !== 'deposit') return d.accounts.memberAccount(owner, into, currency);
  return into === 'wallet' ? d.accounts.institutionAccount(owner, currency) : d.accounts.institutionHoldAccount(owner, currency);
}

export async function parse(d: ParseDeps, payerPartyId: string, body: unknown): Promise<LoadInput> {
  const b = (body ?? {}) as { memberPartyId?: unknown; amount?: unknown; method?: unknown; paymentMethodId?: unknown; purseCurrency?: unknown; consent?: unknown; enrolmentId?: unknown; quoteId?: unknown };
  if (typeof b.memberPartyId !== 'string' || !isUuidShape(b.memberPartyId)) throw new DomainError('VALIDATION_FAILED', 'memberPartyId must be a uuid', { field: 'memberPartyId' });
  // In lower case, as the database writes an id: it is compared as text from here on (T-2385).
  const memberPartyId = b.memberPartyId.toLowerCase();
  if (b.method === 'ach' && !(await d.flags.isOn(ACH_FLAG))) throw new DomainError('FEATURE_OFF', 'Bank loads are not enabled');
  // `hosted` is accepted only here, behind funding.ach (B2) and the account gate; consent is T-1430; the payer's IP is read from the connection by the route.
  if (b.method === 'hosted') {
    if (memberPartyId !== payerPartyId) throw new DomainError('FORBIDDEN', 'You can load your own purse with a hosted payment');
    if (!(await d.flags.isOn(ACH_FLAG))) throw new DomainError('FEATURE_OFF', 'Payment-page loads are not enabled');
    if (!d.hostedPayer && (!d.fundingAccounts || !d.details)) throw new DomainError('FEATURE_OFF', 'Hosted loads are not enabled');
    if (b.consent !== true) throw new DomainError('VALIDATION_FAILED', 'Confirm that you agree to pay on the payment page', { field: 'consent' });
  } else if (b.method === 'rtp') throw new DomainError('FEATURE_OFF', 'Instant bank loads are not enabled');
  if (typeof b.method !== 'string' || (b.method !== 'ach' && b.method !== 'hosted' && !LOAD_METHODS.includes(b.method as FundingMethod))) throw new DomainError('VALIDATION_FAILED', `method must be one of ${[...LOAD_METHODS, 'ach', 'hosted'].join(', ')}`);
  // The enrolment the payer names (T-1780): only where a load goes through one, and an id by shape; whose it is, is `admit`'s to judge.
  if (b.enrolmentId !== undefined) {
    if (b.method !== 'hosted' || !d.hostedPayer) throw new DomainError('VALIDATION_FAILED', 'enrolmentId goes only with a payment-page load through an institution', { field: 'enrolmentId' });
    if (typeof b.enrolmentId !== 'string' || !isUuidShape(b.enrolmentId)) throw new DomainError('VALIDATION_FAILED', 'enrolmentId must be a uuid', { field: 'enrolmentId' });
  }
  let amount: Money;
  try {
    amount = fromWire(b.amount as { minor: string; currency: string });
  } catch {
    throw new DomainError('VALIDATION_FAILED', 'amount must be { minor, currency } in USD or ILS');
  }
  if (amount.minor <= 0n) throw new DomainError('VALIDATION_FAILED', 'Amount must be positive');
  if (amount.minor > MAX_MINOR) throw tooLarge();
  if (b.paymentMethodId !== undefined && typeof b.paymentMethodId !== 'string') throw new DomainError('VALIDATION_FAILED', 'paymentMethodId must be a string');
  if (b.purseCurrency !== undefined && !PURSE_CURRENCIES.includes(b.purseCurrency as Currency)) throw new DomainError('VALIDATION_FAILED', `purseCurrency must be one of ${PURSE_CURRENCIES.join(', ')}`);
  if (b.quoteId !== undefined && (typeof b.quoteId !== 'string' || !b.quoteId)) throw new DomainError('VALIDATION_FAILED', 'quoteId must be a string', { field: 'quoteId' });
  await assertMayLoad(d.memberships, payerPartyId, memberPartyId);
  return {
    payerPartyId,
    memberPartyId,
    method: b.method as FundingMethod,
    amount,
    ...(typeof b.paymentMethodId === 'string' ? { paymentMethodId: b.paymentMethodId } : {}),
    ...(b.purseCurrency !== undefined ? { purse: b.purseCurrency as Currency } : {}),
    ...(typeof b.quoteId === 'string' ? { quoteId: b.quoteId } : {}),
    // In lower case, as the database writes an id: the pin is compared as text.
    ...(typeof b.enrolmentId === 'string' ? { enrolmentId: b.enrolmentId.toLowerCase() } : {}),
  };
}
