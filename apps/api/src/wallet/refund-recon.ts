// Nightly Crowded refund reconciliation (T-1484, REQ-LED-004, REQ-WAL-005). Each `kind 'refund'` transfer that is submitted, or settled or failed within the window
// and linked to a Crowded refund, is read once through `getRefund`, paced and bounded as `HostedLoadRecon` does; then its transfer and settle journal are read again
// and compared. Our code writes only `ops.case` rows: no journal, no state change, no vendor write (breaks are never auto-corrected).
//
// Stop rules as the hosted recon's: `ranOn` is set before the first vendor call, so a run that fails later is not retried into a second read the same day;
// after the window query nothing throws (every later failure is counted); an outage and an error streak stop the run; a window over the cap reads the first
// `maxReads` and opens one capped case; a failed case write sets `caseWriteFailed` and the run goes on.
// T-1521 adds `refund_stuck` (vendor still pending after 10 days), `refund_unlinked` (submitted, no vendor ref past the grace) and one `run_errors` case for
// refunds attempted and not compared. `report.errors` holds codes, never a vendor or driver message.
// A refund that is to be paid by hand (T-2132) and has no Crowded reference is finance's: it is not listed and gets no case here. One that has a
// reference is read and compared as any other. One that finance ended (T-2133) is never compared with its journals: the provider should have
// nothing to pay, so any answer but `failed` is a break.
import type { Database } from '../db.ts';
import type { FundingPort, Market, Refund } from '@zuz/ports';
import { FundingError } from '@zuz/ports';
import { money, toWire, type Currency } from '@zuz/domain';
import { openCase } from '../ops/cases.ts';
import { settleKey } from '../transfers/journal-keys.ts';
import type { Transfer, TransferService } from '../transfers/service.ts';
import { CROWDED_PROVIDER } from '../webhooks/crowded.ts';
import { BY_HAND_MARKER, endedByHand, paidByHand, PROVIDER_AFTER_HAND, refundCaseKey } from './load-refunds.ts';
import { RECON_ATTEMPTS, RECON_BOOK_GRACE_MS, RECON_ERROR_STOP, RECON_MAX_READS, RECON_OUTAGE_AFTER, RECON_READ_GAP_MS, RECON_RUN_BUDGET_MS, RECON_STOP_AT, RECON_WINDOW_MS } from './load-recon.ts';

/** Longer than ACH return processing (a refund to a bank account is an ACH credit), as T-1473's `vendor_stuck`; its own constant so load timing never moves it. */
export const REFUND_STUCK_AFTER_MS = 10 * 86_400_000;

export interface RefundReconReport {
  day: string;
  skipped?: 'not_crowded' | 'already_ran';
  inWindow: number;
  read: number;
  notRead: number;
  unavailable: number;
  outage: boolean;
  stopped: boolean;
  capped: boolean;
  /** The run stopped reading at the wall-clock deadline (`RECON_STOP_AT`, or `RECON_RUN_BUDGET_MS` for a late start). */
  deadline: boolean;
  caseWriteFailed: boolean;
  breaks: Record<string, number>;
  vendorReads: number;
  /** Refunds attempted and not compared: a code each (never a message), the transfer's id. */
  errors: { transferId: string; error: string }[];
}

export interface RefundReconDeps {
  db: Database;
  transfers: TransferService;
  port: () => FundingPort;
  /** The markets whose `funding` is bound to `crowded` now, read on each run. */
  crowdedMarkets: () => readonly Market[];
  market: Market;
  /** Required: the run's deadline reads it, and a default of the real date would break any test or replay on a fixed day. */
  clock: () => Date;
  sleep?: (ms: number) => Promise<void>;
  limits?: { maxReads?: number };
}

interface Row {
  id: string;
  refund_id: string | null;
  updated_at: Date;
  amount_minor: string;
  currency: Currency;
}

type Answer = { kind: 'refund'; vendor: Refund } | { kind: 'unknown' } | { kind: 'unavailable' } | { kind: 'error'; code: string };
type Open = (reason: string, transferId: string, payload: Record<string, unknown>, severity?: 'high' | 'medium') => Promise<void>;

const israelDay = (now: Date): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
const israelClock = (now: Date): string => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
/** A thrown value's code when it is an upper-case code, else 'ERROR': never its message. */
const codeOf = (e: unknown): string => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code) ? code : 'ERROR';
};
const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class RefundRecon {
  private readonly d: RefundReconDeps;
  private readonly sleep: (ms: number) => Promise<void>;
  private ranOn: string | undefined;

  constructor(d: RefundReconDeps) {
    this.d = d;
    this.sleep = d.sleep ?? sleepMs;
  }

  async run(now: Date): Promise<RefundReconReport> {
    const day = israelDay(now);
    const { market, db } = this.d;
    const report: RefundReconReport = { day, inWindow: 0, read: 0, notRead: 0, unavailable: 0, outage: false, stopped: false, capped: false, deadline: false, caseWriteFailed: false, breaks: {}, vendorReads: 0, errors: [] };
    if (!this.d.crowdedMarkets().includes(market)) return { ...report, skipped: 'not_crowded' };
    if (this.ranOn === day) return { ...report, skipped: 'already_ran' };

    const maxReads = this.d.limits?.maxReads ?? RECON_MAX_READS;
    const rows = (
      await db.query<Row>(
        `select t.id, x.external_id as refund_id, t.updated_at, t.amount_minor::text as amount_minor, t.currency::text as currency
           from ops.transfer t left join ops.external_ref x on x.entity_type = 'refund' and x.entity_id = t.id and x.provider = $1
          where t.kind = 'refund' and t.market = $2
            and (t.state = 'submitted' or (x.external_id is not null and t.state in ('settled', 'failed') and t.updated_at >= $3))
            and (x.external_id is not null or not exists (select 1 from ops.workflow_marker m where m.kind = $5 and m.subject_id = t.id))
          order by (t.state = 'submitted') desc, t.updated_at desc, t.id
          limit $4`,
        [CROWDED_PROVIDER, market, new Date(now.getTime() - RECON_WINDOW_MS), maxReads + 1, BY_HAND_MARKER],
      )
    ).rows;
    report.inWindow = rows.length;
    report.capped = rows.length > maxReads;
    const toRead = rows.slice(0, maxReads);
    const port = this.d.port();
    this.ranOn = day;

    const open: Open = async (reason, transferId, payload, severity = 'high') => {
      try {
        // Marked since the run listed it with no reference: finance has its case.
        if (reason === 'refund_unlinked' && (await paidByHand(db, transferId))) return;
        const opened = await openCase(db, { kind: 'recon_break', dedupeKey: refundCaseKey(market, transferId, reason), severity, payload: { reason, transferId, provider: CROWDED_PROVIDER, day, ...payload }, now });
        if (opened) report.breaks[reason] = (report.breaks[reason] ?? 0) + 1;
      } catch {
        report.caseWriteFailed = true;
      }
    };
    const openRun = async (reason: string, dedupeKey: string, payload: Record<string, unknown>): Promise<void> => {
      try {
        if (await openCase(db, { kind: 'recon_break', dedupeKey, severity: 'medium', payload: { provider: CROWDED_PROVIDER, reason, market, day, ...payload }, now })) report.breaks[reason] = (report.breaks[reason] ?? 0) + 1;
      } catch {
        report.caseWriteFailed = true;
      }
    };

    // The run's start is `now` (the value that sets `day`); a clock behind it never stops the run.
    const clock = this.d.clock;
    const startedBefore = israelClock(now) < RECON_STOP_AT;
    const pastDeadline = (): boolean => {
      const at = clock();
      if (at.getTime() < now.getTime()) return false;
      if (israelDay(at) !== day) return true;
      return startedBefore ? israelClock(at) >= RECON_STOP_AT : at.getTime() - now.getTime() >= RECON_RUN_BUDGET_MS;
    };
    let cause: 'cap' | 'outage' | 'error_stop' | 'deadline' = 'cap';
    let unavailableStreak = 0;
    let silentStreak = 0;
    let index = 0;
    for (; index < toRead.length; index++) {
      if (pastDeadline()) {
        report.deadline = true;
        cause = 'deadline';
        break;
      }
      const row = toRead[index]!;
      if (row.refund_id === null) {
        // Submitted, linked to nothing (the vendor call's answer was lost): in scope and counted, never read. Inside the grace the vendor call may still be in flight.
        if (now.getTime() - row.updated_at.getTime() >= RECON_BOOK_GRACE_MS) await open('refund_unlinked', row.id, { amount: toWire(money(BigInt(row.amount_minor), row.currency)) });
        continue;
      }
      const answer = await this.ask(port, row.refund_id, report);
      if (answer.kind === 'unavailable') {
        report.unavailable += 1;
        report.errors.push({ transferId: row.id, error: 'PROVIDER_UNAVAILABLE' });
        unavailableStreak += 1;
        silentStreak += 1;
      } else if (answer.kind === 'error') {
        report.errors.push({ transferId: row.id, error: answer.code });
        unavailableStreak = 0;
        silentStreak += 1;
      } else {
        unavailableStreak = 0;
        try {
          report.read += 1;
          await this.compare(row.id, row.refund_id, answer, now, open);
          silentStreak = 0;
        } catch (e) {
          report.errors.push({ transferId: row.id, error: codeOf(e) });
          // A failed re-read of our side (a database down) is no answer: it counts toward the error stop.
          silentStreak += 1;
        }
      }
      if (unavailableStreak >= RECON_OUTAGE_AFTER) {
        report.outage = true;
        cause = 'outage';
        await openRun('provider_outage', `refund-recon:outage:${market}:${day}`, { unavailable: unavailableStreak });
        index += 1;
        break;
      }
      if (silentStreak >= RECON_ERROR_STOP) {
        report.stopped = true;
        cause = 'error_stop';
        index += 1;
        break;
      }
    }
    report.notRead = rows.length - index;
    if (report.notRead > 0) await openRun('recon_capped', `refund-recon:capped:${market}:${day}`, { limit: maxReads, notRead: report.notRead, cause });
    // An outage's own streak is already covered by the outage case.
    const errorCount = report.errors.length - (report.outage ? unavailableStreak : 0);
    if (errorCount > 0) await openRun('run_errors', `refund-recon:errors:${market}:${day}`, { count: errorCount, stopped: report.stopped });
    return report;
  }

  /** One refund's vendor read, with the pause before every call and the retries on an unavailable vendor. Never throws. */
  private async ask(port: FundingPort, refundId: string, report: RefundReconReport): Promise<Answer> {
    for (let attempt = 1; ; attempt++) {
      if (attempt > 1) await this.sleep(1000 * 2 ** (attempt - 2));
      else if (report.vendorReads > 0) await this.sleep(RECON_READ_GAP_MS);
      report.vendorReads += 1;
      try {
        return { kind: 'refund', vendor: await port.getRefund(refundId) };
      } catch (e) {
        if (e instanceof FundingError && e.code === 'UNKNOWN_REFUND') return { kind: 'unknown' };
        if ((e as { code?: unknown } | null)?.code === 'PROVIDER_UNAVAILABLE') {
          if (attempt >= RECON_ATTEMPTS) return { kind: 'unavailable' };
          continue;
        }
        return { kind: 'error', code: codeOf(e) };
      }
    }
  }

  /** Our side read afresh (the transfer, its settle journal and that journal's postings), then compared with the vendor's answer. */
  private async compare(transferId: string, refundId: string, answer: Answer, now: Date, open: Open): Promise<void> {
    const t: Transfer | undefined = await this.d.transfers.get(transferId);
    if (!t) return;
    const base = { refundId, amount: toWire(t.amount) };
    if (answer.kind === 'unknown') return open('refund_unknown_at_vendor', t.id, base);
    if (answer.kind !== 'refund') return;
    const v = answer.vendor;
    // T-2133: its settle journal, if it has one, is finance's payment at the bank and books nothing of the provider's.
    if (await endedByHand(this.d.db, t.id)) return v.status === 'failed' ? undefined : open(PROVIDER_AFTER_HAND, t.id, { ...base, vendorStatus: v.status });
    const journal = await this.d.db.query<{ amount_minor: string; currency: string }>(
      `select p.amount_minor::text, p.currency::text from ledger.journal j join ledger.posting p on p.journal_id = j.id where j.idempotency_key = $1`,
      [settleKey(t.idempotencyKey)],
    );
    const booked = journal.rows.length > 0;
    if (v.status === 'failed') return booked || t.state === 'settled' ? open('refund_failed_after_booking', t.id, { ...base, vendorStatus: v.status, ...(v.failureCode ? { vendorFailureCode: v.failureCode } : {}) }) : undefined;
    if (v.status === 'pending') {
      // Pending past ten days in any state of ours; on a transfer we gave up on, a retry or manual refund risks paying twice.
      if (now.getTime() - Date.parse(t.createdAt) < REFUND_STUCK_AFTER_MS) return;
      return open('refund_stuck', t.id, { ...base, vendorStatus: 'pending', createdAt: t.createdAt }, t.state === 'failed' ? 'high' : 'medium');
    }
    if (v.status !== 'succeeded') return;
    // The vendor refunds in the instrument's currency: for a converted refund that is the conversion's leg.
    const expected = t.conversion?.received ?? t.amount;
    const legOk = !booked || journal.rows.some((r) => r.currency === expected.currency && BigInt(r.amount_minor) === -expected.minor);
    if (v.amount.minor !== expected.minor || v.amount.currency !== expected.currency || !legOk) {
      return open('refund_amount_mismatch', t.id, { refundId, expected: toWire(expected), vendor: toWire(v.amount), booked });
    }
    if (!booked && now.getTime() - Date.parse(t.updatedAt) >= RECON_BOOK_GRACE_MS) return open('refund_unbooked', t.id, { ...base, vendorStatus: v.status });
  }
}
