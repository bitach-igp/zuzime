// Nightly reconciliation of the linked US accounts (T-0654, REQ-INS-026), behind institutions.usBankingRecon or institutions.usBanking (T-1520, owner decision F7). At 03:00 Israel time, for each
// institution of the markets the worker covers (T-2298) whose own US account the bank approved, yesterday's (Israel day) payments and transactions are read through the port and
// compared with what Zuz recorded:
// - a provider payment with no row: if it is one of our payment pages, the row is created through the same insert as T-0652 and a case notes it;
//   if we made no page for it, a case says so;
// - a recorded payment of the last 30 days that the provider now lists as declined or refunded, or as paid again after that: T-0652 records it and opens the fee's case (T-2018);
// - a row with no provider payment (a payment recorded yesterday that the provider does not list);
// - an amount mismatch between the provider's payment and our row;
// - an outbound debit that no US funding request, per-diem allowance or per-diem top-up accounts for (T-2320, T-2380, below).
// Each break is one `recon_break` case keyed by the provider's reference and the reason, so a rerun opens none. An institution the provider
// does not answer for is retried with back-off, then gets ONE case for the day, not one per row; the rest of the institutions still run.
// Breaks are never corrected here. The run is late if it finishes after 06:00 Israel time, and a case says so (RUN-03).
// Pooled platform accounts have no account of their own to read. A debit is known when it carries one of our provider payment references. The
// institution's ZUZ- reference is public, so on its own it proves nothing: it explains a debit only for a request that went out, of exactly
// that amount, and each request explains one debit (provisional until Crowded answers how a transaction names an ACH). Everything else the
// bank reports going out is reported, as the card asks.
// The feed lists every account of the institution (T-2320). A debit on one of its stored per-diem accounts is the member's own spending: no break, and it uses up
// nothing. A debit on the home account is also explained by one per-diem transfer, an allowance (`creditPerDiem`) or a load's top-up (`topUpPerDiem`), of the same amount
// whose payment ref or whole memo the row carries. The pair is kept in ops.workflow_marker, first writer wins, so one transfer explains one debit on every night. A debit
// that names no account, or one we do not know, takes no transfer and its case says which. The bank's text is only compared. A day lost to an outage is reconciled on the
// next run that can read the account.
import { US_BANKING_FLAG } from '@zuz/api/institutions/us-banking';
import type { UsCollections } from '@zuz/api/institutions/us-collections';
import type { Database } from '@zuz/api/db';
import { openCase } from '@zuz/api/ops/cases';
import { hostedReconCovers } from '@zuz/api/wallet/load-recon';
import { getMarker, putMarker } from '@zuz/api/ops/workflow-marker';
import { PERDIEM_ACCOUNT_REF } from '@zuz/api/wallet/member-accounts';
import { legMemo, PAYMENT_REF } from '@zuz/api/wallet/per-diem-leg';
import type { FeatureFlags } from '@zuz/api/billing/capabilities';
import { toWire } from '@zuz/domain';
import { InstitutionBankingError, type BankTransaction, type CollectedPayment, type InstitutionBankingPort, type Market } from '@zuz/ports';
import { israelClock } from '../scheduler.ts';
import { deadlineFor } from './recon.ts';

export const US_BANKING_RECON_FLAG = 'institutions.usBankingRecon';
const INTENT_REF = 'fee_item_us_intent';
const FUNDING_REF = 'institution_us_funding';
/** ops.workflow_marker: the subject is the allowance or top-up transfer, the value and the claim are the ref of the one bank transaction it explains (T-2320, T-2380). */
const ALLOWANCE_PAIR = 'us_recon_allowance';
const READ_BACK_MS = 30 * 86_400_000;
/** Tries (with 1s, 2s back-off between them) before an institution's outage becomes its case. */
const ATTEMPTS = 3;

export interface UsBankingReconReport {
  day: string;
  skipped?: 'flag_off';
  institutions: number;
  clean: number;
  breaks: number;
  outages: number;
  withinDeadline: boolean;
}

interface Account {
  institution_id: string;
  entity_ref: string;
  provider: string;
  market: Market;
}

/** A per-diem allowance or top-up that went out (T-2320, T-2380). `pair` is the transaction it already explains. */
interface PerDiemTransfer {
  id: string;
  amount: bigint;
  memo: string;
  paymentRef: string | undefined;
  pair: string | undefined;
}

/** Whether the bank's text holds the whole of `ref`: beside it stands no character that a key can have, so a ref inside a longer one is no match. */
function holds(text: string, ref: string): boolean {
  const inKey = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9._:-]/.test(c);
  for (let i = text.indexOf(ref); i >= 0; i = text.indexOf(ref, i + 1)) if (!inKey(text[i - 1]) && !inKey(text[i + ref.length])) return true;
  return false;
}

/** The instant an Israel calendar day starts (UTC+2 or UTC+3). */
export function israelDayStart(day: string): Date {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  for (const offsetHours of [3, 2]) {
    const start = new Date(Date.UTC(y, m - 1, d) - offsetHours * 3_600_000);
    if (israelClock(start).day === day && israelClock(new Date(start.getTime() - 1)).day !== day) return start;
  }
  throw new Error(`No start for the Israel day ${day}`);
}

const shiftDay = (day: string, days: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const nextDay = (day: string): string => shiftDay(day, 1);
/** The Israel day before the one `now` is in: by the calendar, since a day is 23 or 25 hours long twice a year. */
export const previousIsraelDay = (now: Date): string => shiftDay(israelClock(now).day, -1);
const CATCH_UP_DAYS = 7;
const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class UsBankingRecon {
  private readonly db: Database;
  private readonly flags: FeatureFlags;
  private readonly collections: UsCollections;
  private readonly port: (market: Market) => InstitutionBankingPort;
  private readonly market: Market;
  private readonly markets: readonly Market[];
  private readonly crowdedFundingMarkets: () => readonly Market[];
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly clock: () => Date;
  /** `port` is asked with the institution's own market; `market` is the worker's, `markets` those whose institutions it covers. */
  constructor(db: Database, flags: FeatureFlags, collections: UsCollections, port: (market: Market) => InstitutionBankingPort, market: Market, markets: readonly Market[], crowdedFundingMarkets: () => readonly Market[], clock: () => Date = () => new Date(), sleep: (ms: number) => Promise<void> = sleepMs) {
    this.db = db;
    this.flags = flags;
    this.collections = collections;
    this.port = port;
    this.market = market;
    this.markets = markets;
    this.crowdedFundingMarkets = crowdedFundingMarkets;
    this.clock = clock;
    this.sleep = sleep;
  }

  async run(now: Date): Promise<UsBankingReconReport> {
    const today = israelClock(now).day;
    const day = previousIsraelDay(now);
    const report: UsBankingReconReport = { day, institutions: 0, clean: 0, breaks: 0, outages: 0, withinDeadline: true };
    if (!(await this.flags.isOn(US_BANKING_RECON_FLAG)) && !(await this.flags.isOn(US_BANKING_FLAG))) return { ...report, skipped: 'flag_off' };
    const accounts = await this.accounts();
    report.institutions = accounts.length;
    // The markets whose funding is bound to crowded, read once per run (T-1476): the hosted recon reads nothing for any other.
    const crowded = this.crowdedFundingMarkets();
    let bug: unknown;
    for (const a of accounts) {
      try {
        // Days an earlier outage left unread come first, so a payment the hint missed on one of them is still recorded.
        const missed = (await this.db.query<{ day: string }>(
          `select distinct payload->>'day' as day from ops.case where kind = 'recon_break' and payload->>'reason' in ('provider_outage', 'account_unreadable') and payload->>'institutionId' = $1 and payload->>'recoveredAt' is null and payload->>'day' >= $2 and payload->>'day' < $3 order by 1`,
          [a.institution_id, shiftDay(day, -CATCH_UP_DAYS), day],
        )).rows.map((r) => r.day);
        for (const d of missed) {
          await this.withBackoff(() => this.reconcileDay(a, d, now, crowded));
          await this.db.query(`update ops.case set payload = payload || jsonb_build_object('recoveredAt', $3::text) where kind = 'recon_break' and payload->>'institutionId' = $1 and payload->>'day' = $2 and payload->>'reason' in ('provider_outage', 'account_unreadable')`, [a.institution_id, d, now.toISOString()]);
        }
        const found = await this.withBackoff(() => this.reconcileDay(a, day, now, crowded));
        report.breaks += found;
        if (found === 0) report.clean += 1;
      } catch (e) {
        if (!(e instanceof InstitutionBankingError)) {
          bug ??= e; // a defect: the other institutions still run, then the run fails and is retried
          continue;
        }
        report.outages += 1;
        // Only an unavailable provider is an outage; an account the bank will not answer for (closed, suspended) is its own reason.
        const reason = e.code === 'PROVIDER_UNAVAILABLE' ? 'provider_outage' : 'account_unreadable';
        await this.openCase(a, a.institution_id, reason, { day, code: e.code }, `us-recon:${reason}:${a.institution_id}:${day}`, now);
      }
    }
    if (bug) throw bug;
    report.withinDeadline = this.clock().getTime() <= deadlineFor(today).getTime();
    if (!report.withinDeadline) await this.openCase(undefined, 'platform', 'deadline_missed', { day }, `us-recon:deadline:${this.market}:${today}`, now);
    return report;
  }

  /** The institutions whose own US account the bank approved, in the markets the worker covers. A pooled account has none of its own. */
  private async accounts(): Promise<Account[]> {
    const r = await this.db.query<Account>(
      `select e.institution_id, x.external_id as entity_ref, x.provider, i.market
         from (select distinct on (institution_id) institution_id, status, shares_platform_account from org.institution_us_banking_event order by institution_id, seq desc) e
         join org.institution i on i.id = e.institution_id and i.market = any($1::text[])
         join ops.external_ref x on x.entity_type = 'institution_us_banking' and x.entity_id = e.institution_id
        where e.status = 'approved' and not e.shares_platform_account order by e.institution_id`,
      [this.markets],
    );
    return r.rows;
  }

  private async withBackoff<T>(body: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await body();
      } catch (e) {
        if (!(e instanceof InstitutionBankingError) || e.code !== 'PROVIDER_UNAVAILABLE' || attempt >= ATTEMPTS) throw e;
        await this.sleep(1000 * 2 ** (attempt - 1));
      }
    }
  }

  /** One institution's day. Answers how many breaks it found. Idempotent: a rerun finds the same breaks and their cases already exist. */
  private async reconcileDay(a: Account, day: string, now: Date, crowded: readonly Market[]): Promise<number> {
    const from = israelDayStart(day);
    const to = israelDayStart(nextDay(day));
    const port = this.port(a.market);
    let found = 0;
    const open = async (ref: string, reason: string, extra: Record<string, unknown> = {}): Promise<void> => {
      if (await this.openCase(a, ref, reason, { day, ...extra }, `us-recon:${a.provider}:${a.institution_id}:${ref}:${reason}`, now)) found += 1;
    };

    // Payments: what the provider lists since a month back, so a row recorded yesterday for an older payment is still found.
    const listed = new Map<string, CollectedPayment>();
    for await (const p of port.collectPayments({ entityRef: a.entity_ref, since: new Date(from.getTime() - READ_BACK_MS) })) listed.set(p.paymentRef, p);
    // Money of a recorded payment that went back, whatever day it was paid, and before the day's payments: after it, the next payment of the fee counts (T-2018).
    // One recorded as gone and listed as paid again is handed over too, and gets its one case.
    const recorded = await this.refsWith('payment', [...listed.keys()]);
    const back = await this.refsWith('refund', [...recorded]);
    for (const p of listed.values()) if (recorded.has(p.paymentRef) && back.has(p.paymentRef) === (p.status === 'paid')) await this.collections.applyPayment(p, a.provider, now);
    for (const p of listed.values()) {
      if (p.paidAt < from || p.paidAt >= to || p.status === 'declined') continue;
      // A hosted load's payment (`<chapter>:<collection>:<intent>`) is the hosted-load recon's, only while it reads that load (T-1472): else the break stands.
      const parts = /^([A-Za-z0-9_-]+):([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/.exec(p.intentRef);
      if (parts && (await hostedReconCovers(this.db, a.provider, `crowded:${parts[1]}:${parts[3]}`, now, crowded))) continue;
      const page = (await this.db.query(`select 1 from ops.external_ref where entity_type = $1 and provider = $2 and external_id = $3`, [INTENT_REF, a.provider, p.intentRef])).rows.length > 0;
      if (!page) {
        await open(p.paymentRef, 'payment_without_page', { amount: toWire(p.amount) });
        continue;
      }
      const row = (await this.db.query<{ amount_minor: string }>(`select amount_minor::text from org.fee_external_payment where provider_payment_ref = $1 and kind = 'payment'`, [p.paymentRef])).rows[0];
      if (!row) {
        // The hint missed it: record it as the hint would have, and say so.
        const applied = await this.collections.applyPayment(p, a.provider, now);
        if (applied.marked > 0) await open(p.paymentRef, 'payment_row_created', { amount: toWire(p.amount) });
      }
    }
    // Rows recorded this day for this institution's fees, whatever day they were paid: the provider must list each, not decline it, at the amount we hold.
    const rows = await this.db.query<{ provider_payment_ref: string; amount_minor: string }>(
      `select p.provider_payment_ref, p.amount_minor::text from org.fee_external_payment p join org.fee_item f on f.id = p.fee_item_id where f.institution_id = $1 and p.kind = 'payment' and p.at >= $2 and p.at < $3 order by p.seq`,
      [a.institution_id, from, to],
    );
    const returned = await this.refsWith('refund', rows.rows.map((r) => r.provider_payment_ref));
    for (const r of rows.rows) {
      const p = listed.get(r.provider_payment_ref);
      if (!p) await open(r.provider_payment_ref, 'row_without_payment');
      else if (p.status === 'declined') {
        if (!returned.has(r.provider_payment_ref)) await open(r.provider_payment_ref, 'row_for_declined_payment');
      }
      else if (p.amount.minor !== BigInt(r.amount_minor)) await open(r.provider_payment_ref, 'amount_mismatch', { provider: toWire(p.amount), recorded: { minor: r.amount_minor, currency: 'USD' } });
    }
    // Payments of the day whose row differs in amount are caught above only if the row was recorded today; compare the others too.
    for (const p of listed.values()) {
      if (p.paidAt < from || p.paidAt >= to || p.status === 'declined') continue;
      const row = (await this.db.query<{ amount_minor: string }>(`select amount_minor::text from org.fee_external_payment where provider_payment_ref = $1 and kind = 'payment'`, [p.paymentRef])).rows[0];
      if (row && BigInt(row.amount_minor) !== p.amount.minor) await open(p.paymentRef, 'amount_mismatch', { provider: toWire(p.amount), recorded: { minor: row.amount_minor, currency: 'USD' } });
    }

    // Outbound: every debit the bank reports must be a member's own spending, one of our funding requests or one of our per-diem allowances or top-ups.
    const known = await this.knownOutbound(a);
    const perDiem = await this.perDiemAccounts(a);
    const home: BankTransaction[] = [];
    for await (const t of port.transactions({ entityRef: a.entity_ref, from, to })) {
      if (t.kind !== 'debit' || t.postedAt < from || t.postedAt >= to) continue;
      if (t.account && !t.account.home && perDiem.has(t.account.ref)) continue;
      if (known.paymentRefs.has(t.transactionRef) || [...known.paymentRefs].some((k) => k.length >= 6 && t.description.includes(k))) continue;
      // The ZUZ- reference is public: it explains a debit only for a request that went out, of exactly this amount, and one request explains one debit.
      const req = known.requests.find((r) => !r.used && r.amount === t.amount.minor && t.description.includes(r.reference));
      if (req) {
        req.used = true;
        continue;
      }
      if (t.account?.home) home.push(t);
      else await open(t.transactionRef, 'outbound_without_request', { amount: toWire(t.amount), account: t.account ? 'not_known' : 'not_named' });
    }
    for (const t of await this.withoutTransfer(a, home)) await open(t.transactionRef, 'outbound_without_request', { amount: toWire(t.amount) });
    return found;
  }

  /** The per-diem accounts stored for the institution's enrolments, under the provider of its link. */
  private async perDiemAccounts(a: Account): Promise<Set<string>> {
    const r = await this.db.query<{ ref: string }>(
      `select x.external_id as ref from ops.external_ref x join org.member m on m.id = x.entity_id where x.entity_type = $1 and x.provider = $2 and m.institution_id = $3`,
      [PERDIEM_ACCOUNT_REF, a.provider, a.institution_id],
    );
    return new Set(r.rows.map((x) => x.ref));
  }

  /** The debits of the home account that no per-diem transfer explains. One transfer takes one debit, now and on every later night. */
  private async withoutTransfer(a: Account, debits: BankTransaction[]): Promise<BankTransaction[]> {
    if (debits.length === 0) return [];
    const sent = await this.perDiemTransfers(a);
    const left: BankTransaction[] = [];
    // The debit that the fewest transfers fit chooses first, so one that fits two never takes the only transfer of another.
    const fits = debits.map((t) => {
      // The payment ref where the row carries one, and otherwise the memo.
      const byRef = sent.filter((x) => x.paymentRef !== undefined && (t.transactionRef === x.paymentRef || holds(t.description, x.paymentRef)));
      const named = byRef.length > 0 ? byRef : sent.filter((x) => holds(t.description, x.memo));
      return { t, by: named.filter((x) => t.amount.currency === 'USD' && x.amount === t.amount.minor) };
    });
    for (const { t, by } of fits.sort((p, q) => p.by.length - q.by.length)) {
      let explained = by.some((x) => x.pair === t.transactionRef);
      for (const x of by) {
        if (explained) break;
        if (x.pair !== undefined) continue;
        // A lost race: another run holds this transfer or this debit. The pair that was kept says whether it is this one.
        const kept = await putMarker(this.db, { kind: ALLOWANCE_PAIR, subjectId: x.id, value: t.transactionRef, claim: t.transactionRef });
        x.pair = kept ? t.transactionRef : await getMarker(this.db, ALLOWANCE_PAIR, x.id);
        explained = x.pair === t.transactionRef;
      }
      if (!explained) left.push(t);
    }
    return left;
  }

  /** The institution's own per-diem allowances and top-ups that are with the bank or done, in the order they were made. */
  private async perDiemTransfers(a: Account): Promise<PerDiemTransfer[]> {
    const r = await this.db.query<{ id: string; key: string; amount_minor: string; payment_ref: string | null; pair: string | null }>(
      `select t.id, t.idempotency_key as key, t.amount_minor::text, p.external_id as payment_ref, w.value as pair
         from ops.transfer t
         join org.member m on m.id::text = split_part(t.note, ':', 2) and m.institution_id = $1
         left join ops.external_ref p on p.entity_type = $2 and p.entity_id = t.id and p.provider = $3
         left join ops.workflow_marker w on w.kind = $4 and w.subject_id = t.id and w.seq = 0
        where ((t.kind = 'allowance' and t.note like 'pda1:%') or (t.kind = 'topup' and t.note like 'pdt1:%')) and t.state in ('submitted', 'settled') and t.currency = 'USD' order by t.created_at, t.id`,
      [a.institution_id, PAYMENT_REF, a.provider, ALLOWANCE_PAIR],
    );
    return r.rows.map((x) => ({ id: x.id, amount: BigInt(x.amount_minor), memo: legMemo(x.key), paymentRef: x.payment_ref ?? undefined, pair: x.pair ?? undefined }));
  }

  /** Which of these provider payment refs have a recorded row of this kind. */
  private async refsWith(kind: 'payment' | 'refund', refs: string[]): Promise<Set<string>> {
    const r = await this.db.query<{ ref: string }>('select provider_payment_ref as ref from org.fee_external_payment where kind = $1 and provider_payment_ref = any($2::text[])', [kind, refs]);
    return new Set(r.rows.map((x) => x.ref));
  }

  /** What our funding requests for this institution go out as: the provider's payment refs, and the requests that were sent with their ZUZ- reference and amount. */
  private async knownOutbound(a: Account): Promise<{ paymentRefs: Set<string>; requests: { reference: string; amount: bigint; used: boolean }[] }> {
    const refs = await this.db.query<{ ref: string }>(
      `select x.external_id as ref from ops.external_ref x join org.us_funding_request r on r.id = x.entity_id where x.entity_type = $1 and r.institution_id = $2`,
      [FUNDING_REF, a.institution_id],
    );
    const sent = await this.db.query<{ reference: string; amount_minor: string }>(
      `select r.reference, r.amount_minor::text from org.us_funding_request r where r.institution_id = $1 and exists (select 1 from org.us_funding_event e where e.request_id = r.id and e.kind in ('sending', 'sent', 'book_transferred')) order by r.created_at`,
      [a.institution_id],
    );
    return { paymentRefs: new Set(refs.rows.map((r) => r.ref)), requests: sent.rows.map((r) => ({ reference: r.reference, amount: BigInt(r.amount_minor), used: false })) };
  }

  private async openCase(a: Account | undefined, ref: string, reason: string, extra: Record<string, unknown>, dedupeKey: string, now: Date): Promise<boolean> {
    return openCase(this.db, { kind: 'recon_break', dedupeKey, severity: 'medium', payload: { provider: a?.provider ?? 'crowded', externalId: ref, reason, ...(a ? { institutionId: a.institution_id } : {}), ...extra }, now });
  }
}
