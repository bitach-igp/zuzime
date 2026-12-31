// Nightly hosted-load reconciliation, the run (T-1470, REQ-LED-004, REQ-WAL-003, REQ-WAL-002). Each Crowded hosted load in the window is read once
// through the funding port, paced and bounded; then its transfer and journals are read again and handed to `compare` (T-1472: the money classes;
// T-1473 adds the rest; T-2090: a load on the per-diem rail is checked against its top-up instead of journals). Our code writes only `ops.case` rows: no journal, no state change, no vendor write.
//
// A run that has read never throws and never reads twice in one Israel day in one process (the shared `daily()` retries a thrown run, or a failed
// `record`, every minute, and a re-read of up to 4,500 loads a minute would starve the webhooks and the load sweep). Only the window query throws.
// A run stops reading at 05:45 IL, and any run that leaves a load unread opens the market's recon_capped case (T-1477).
//
// Known gaps (T-1477 Rule 6): (1) a worker that dies mid-run writes no case and no record; if no worker of the market runs again that night, the cover
// holds the next morning while that night's loads were unread, and they are read the following night, a day late, not lost. (2) An error stop caused by
// the database going down can also fail the capped-case write (`open` only sets `caseWriteFailed`), so the cover can stay on while loads went unread
// that night. (3) On the first capped night the 03:00 US banking recon has already skipped that day's payments on loads this run then leaves unread.
import type { Database } from '../db.ts';
import type { FundingPort, Load as VendorLoad, Market } from '@zuz/ports';
import { FundingError } from '@zuz/ports';
import { toWire, type Money } from '@zuz/domain';
import { openCase } from '../ops/cases.ts';
import { closedKey } from './load-closed.ts';
import { MEMBER_CLOSED } from './member-closed.ts';
import { approvedTopUpEnd, livePaymentIds, openPaidAfterFailureCase, PAGE_EXPIRED, paidAfterExpiryKey, paidAfterFailureKey, paidTwiceKey, returnedCaseKey } from './load-cases.ts';
import { holdKey, releaseKey, settleKey } from '../transfers/journal-keys.ts';
import type { Transfer, TransferService } from '../transfers/service.ts';
import type { TransferState } from '../transfers/state-machine.ts';
import type { LoadService } from './loads.ts';
import { isPerDiemRail, MAX_ATTEMPTS, SEND_MARKER, topUpCaseKey, topUpKey } from './per-diem-topup.ts';
import { CROWDED_PROVIDER } from '../webhooks/crowded.ts';

/** A load is read while not terminal or changed within this: 120 days, for card chargebacks (about 120 days) and ACH returns (about 60), owner decision F3 (T-1477). */
export const RECON_WINDOW_MS = 120 * 86_400_000;
/** Loads read a run per market: 4,500 at 500 ms and about 0.2 s a call is about 53 minutes, 04:30 to about 05:23, before the 05:30 partner recon and REQ-LED-004's 06:00 (owner: "Use 4500 and build", 2026-12-13; T-1477). */
export const RECON_MAX_READS = 4500;
/** Israel time after which a run that started before it reads no more loads: breaks are cased before REQ-LED-004's 06:00 (T-1477). */
export const RECON_STOP_AT = '05:45';
/** A run that started after `RECON_STOP_AT` stops reading after this (T-1477). */
export const RECON_RUN_BUDGET_MS = 75 * 60_000;
/** The gap between vendor calls: at most 120 a minute per market, under a quarter of the key's 1,000. */
export const RECON_READ_GAP_MS = 500;
export const RECON_ATTEMPTS = 3;
/** Consecutive loads unavailable that stop the run with a `provider_outage` case. */
export const RECON_OUTAGE_AFTER = 5;
/** Consecutive loads that gave no answer of any kind that stop the run. */
export const RECON_ERROR_STOP = 10;
/** A `submitted` load Crowded shows paid and we have booked nothing for, this long after its last change, is stuck, not slow. */
export const RECON_BOOK_GRACE_MS = 3_600_000;
/** A `submitted` load Crowded still reads `processing` this long after it was made is stuck: longer than ACH processing plus `CROWDED_ACH_HOLD_DAYS` (T-1473). */
export const RECON_STUCK_AFTER_MS = 10 * 86_400_000;
/** A rail load the vendor reads paid with no settled top-up more than this after its hold date is `topup_missing` (T-2090). */
export const RECON_TOPUP_GRACE_MS = 86_400_000;

export interface HostedLoadReconReport {
  day: string;
  skipped?: 'not_crowded' | 'already_ran';
  inWindow: number;
  read: number;
  notRead: number;
  unreadable: number;
  unavailable: number;
  outage: boolean;
  stopped: boolean;
  /** The run stopped reading at the wall-clock deadline (`RECON_STOP_AT`, or `RECON_RUN_BUDGET_MS` for a late start). */
  deadline: boolean;
  caseWriteFailed: boolean;
  clean: number;
  /** Loads with an open or investigating `load_paid_twice` or `load_paid_after_expiry` case after this night's call to T-1467's openers. */
  paymentCases: number;
  breaks: Record<string, number>;
  errors: { transferId: string; error: string }[];
}

/** What `compare` is handed: the vendor's answer, and our side read after it. `journals` are the keys that stand, `reversed` those a journal reverses. */
export interface ReconSnapshot {
  transfer: Transfer;
  journals: ReadonlySet<string>;
  reversed: ReadonlySet<string>;
  loadId: string;
  now: Date;
  read: { kind: 'load'; vendor: VendorLoad } | { kind: 'unknown' };
}

export interface HostedLoadReconDeps {
  db: Database;
  loads: LoadService;
  transfers: TransferService;
  port: () => FundingPort;
  provider: string;
  market: Market;
  /** Required: the run's deadline reads it, and a default of the real date would break any test or replay on a fixed day. */
  clock: () => Date;
  sleep?: (ms: number) => Promise<void>;
  limits?: { maxReads?: number };
}

type Answer = { kind: 'load'; vendor: VendorLoad } | { kind: 'unknown' } | { kind: 'unreadable' } | { kind: 'unavailable' } | { kind: 'error'; error: string };

/** Opens one `recon_break` case once (never reopens); answers whether this call opened it. */
type Open = (reason: string, dedupeKey: string, payload: Record<string, unknown>, severity?: 'medium' | 'high') => Promise<boolean>;

interface Row {
  id: string;
  load_id: string;
}

/** One top-up attempt of a rail load, as our tables have it. No `transfer`: its marker is stored and its payment not begun, so it may still land. */
interface TopUpAttempt {
  n: number;
  transfer?: { id: string; state: TransferState; amount: Money };
}

const israelDay = (now: Date): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
const israelClock = (now: Date): string => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const NOT_TERMINAL = `('submitted', 'pending_hold', 'pending')`;

export class HostedLoadRecon {
  private readonly d: HostedLoadReconDeps;
  private readonly sleep: (ms: number) => Promise<void>;
  /** The Israel day of the last run that reached its first vendor call (Rule 5). */
  private ranOn: string | undefined;

  constructor(d: HostedLoadReconDeps) {
    this.d = d;
    this.sleep = d.sleep ?? sleepMs;
  }

  async run(now: Date, opts: { force?: boolean } = {}): Promise<HostedLoadReconReport> {
    const day = israelDay(now);
    const report: HostedLoadReconReport = { day, inWindow: 0, read: 0, notRead: 0, unreadable: 0, unavailable: 0, outage: false, stopped: false, deadline: false, caseWriteFailed: false, clean: 0, paymentCases: 0, breaks: {}, errors: [] };
    if (this.d.provider !== CROWDED_PROVIDER) return { ...report, skipped: 'not_crowded' };
    if (!opts.force && this.ranOn === day) return { ...report, skipped: 'already_ran' };

    const { market, provider } = this.d;
    const maxReads = this.d.limits?.maxReads ?? RECON_MAX_READS;
    const rows = (
      await this.d.db.query<Row>(
        `select t.id, x.external_id as load_id
           from ops.transfer t join ops.external_ref x on x.entity_type = 'transfer' and x.entity_id = t.id and x.provider = $1
          where t.kind = 'load' and t.market = $2
            and (t.state in ${NOT_TERMINAL} or t.updated_at >= $3)
            and (t.state <> 'failed' or t.failure_code is distinct from 'MEMBER_CLOSED')
          order by (t.state in ${NOT_TERMINAL}) desc, t.updated_at desc, t.id
          limit $4`,
        [provider, market, new Date(now.getTime() - RECON_WINDOW_MS), maxReads + 1],
      )
    ).rows;
    report.inWindow = rows.length;
    const toRead = rows.slice(0, maxReads);
    const port = this.d.port();
    this.ranOn = day;

    const open: Open = async (reason, dedupeKey, payload, severity = 'medium') => {
      try {
        if (await openCase(this.d.db, { kind: 'recon_break', dedupeKey, severity, payload: { provider, reason, ...payload }, now })) {
          report.breaks[reason] = (report.breaks[reason] ?? 0) + 1;
          return true;
        }
      } catch {
        report.caseWriteFailed = true;
      }
      return false;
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
    const pace = { called: false };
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
      const answer = await this.ask(port, row.load_id, pace);
      if (answer.kind === 'unavailable') {
        report.unavailable += 1;
        unavailableStreak += 1;
        silentStreak += 1;
      } else if (answer.kind === 'error') {
        report.errors.push({ transferId: row.id, error: answer.error });
        unavailableStreak = 0;
        silentStreak += 1;
      } else {
        unavailableStreak = 0;
        try {
          await this.settle(row, answer, now, report, open);
          silentStreak = 0;
        } catch (e) {
          // A failed re-read of our side (a database down) is no answer: it counts toward the error stop.
          report.errors.push({ transferId: row.id, error: String(e instanceof Error ? e.message : e).slice(0, 200) });
          silentStreak += 1;
        }
      }
      if (unavailableStreak >= RECON_OUTAGE_AFTER) {
        report.outage = true;
        cause = 'outage';
        await open('provider_outage', `hosted-load-recon:outage:${market}:${day}`, { market, day, unavailable: unavailableStreak });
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
    // Any run that leaves a load unread (the cap, either stop, the deadline) drops the cover for the market (`hostedReconCovers`).
    if (report.notRead > 0) await open('recon_capped', `hosted-load-recon:capped:${market}:${day}`, { market, day, limit: maxReads, notRead: report.notRead, cause });
    if (report.errors.length > 0) await open('run_errors', `hosted-load-recon:errors:${market}:${day}`, { market, day, count: report.errors.length, stopped: report.stopped });
    return report;
  }

  /** One load's vendor read, with the pause before every call and Rule 4's retries. Never throws. */
  private async ask(port: FundingPort, loadId: string, pace: { called: boolean }): Promise<Answer> {
    for (let attempt = 1; ; attempt++) {
      if (attempt > 1) await this.sleep(1000 * 2 ** (attempt - 2));
      else if (pace.called) await this.sleep(RECON_READ_GAP_MS);
      pace.called = true;
      try {
        const vendor = await port.getLoad(loadId);
        // A read we hold but cannot parse is unreadable too: asking again never helps.
        try {
          livePaymentIds(vendor);
        } catch {
          return { kind: 'unreadable' };
        }
        return { kind: 'load', vendor };
      } catch (e) {
        if (e instanceof FundingError && e.code === 'UNKNOWN_LOAD') return { kind: 'unknown' };
        const code = (e as { code?: unknown } | null)?.code;
        if (code === 'PROVIDER_UNAVAILABLE') {
          if (e instanceof FundingError && e.unreadable) return { kind: 'unreadable' };
          if (attempt >= RECON_ATTEMPTS) return { kind: 'unavailable' };
          continue;
        }
        return { kind: 'error', error: String(e instanceof Error ? e.message : e).slice(0, 200) };
      }
    }
  }

  /** After the vendor answered: the unreadable case, or our side read afresh and handed to `compare`. */
  private async settle(row: Row, answer: Answer, now: Date, report: HostedLoadReconReport, open: Open): Promise<void> {
    const transfer = await this.d.transfers.get(row.id);
    if (answer.kind === 'unreadable') {
      report.unreadable += 1;
      await open('unreadable', `hosted-load-recon:unreadable:${row.id}`, { externalId: row.load_id, transferId: row.id, ...(transfer ? { state: transfer.state } : {}) });
      return;
    }
    if (answer.kind !== 'load' && answer.kind !== 'unknown') return;
    report.read += 1;
    if (!transfer) return;
    const key = transfer.idempotencyKey;
    // A reversal is read from `reverses_id`, so one posted under any key counts, a staff correction included.
    const found = await this.d.db.query<{ idempotency_key: string; reversed: boolean }>(
      `select j.idempotency_key, exists (select 1 from ledger.journal r where r.reverses_id = j.id) as reversed from ledger.journal j where j.idempotency_key = any($1::text[])`,
      [[settleKey(key), holdKey(key), closedKey(key)]]);
    const keysThat = (reversed: boolean): Set<string> => new Set(found.rows.filter((r) => r.reversed === reversed).map((r) => r.idempotency_key));
    const snapshot: ReconSnapshot = { transfer, journals: keysThat(false), reversed: keysThat(true), loadId: row.load_id, now, read: answer.kind === 'load' ? { kind: 'load', vendor: answer.vendor } : { kind: 'unknown' } };
    if ((await this.compare(snapshot, open, report)) === 0) report.clean += 1;
  }

  /**
   * The classes: (f) `amount_mismatch` first (it skips the rest), then (a) and (b) through T-1467's openers, (h) `load_paid_after_failure` the same way,
   * then (c) `paid_not_booked`, (d) `booked_not_paid`, (g) `vendor_stuck`, or (e) `unknown_at_vendor`.
   * A load on the per-diem rail (T-2090) has no journal: (c) and (d) give way to the classes of `compareRail`, and the rest is as for any load.
   * Answers how many breaks opened and payment cases stand for this load: 0 means clean. An amount mismatch always answers 1, even on a rerun where its case already stands. It posts nothing, changes no state and calls no vendor.
   */
  private async compare(s: ReconSnapshot, open: Open, report: HostedLoadReconReport): Promise<number> {
    const { transfer: t, journals, reversed, loadId, now } = s;
    const base = { externalId: loadId, transferId: t.id, amount: toWire(t.amount), state: t.state };
    const raise = async (reason: string, extra: Record<string, unknown>, severity: 'medium' | 'high' = 'high'): Promise<number> => ((await open(reason, `hosted-load-recon:${reason}:${t.id}`, { ...base, ...extra }, severity)) ? 1 : 0);
    if (s.read.kind === 'unknown') return raise('unknown_at_vendor', {});
    const vendor = s.read.vendor;
    if (vendor.amount.minor !== t.amount.minor || vendor.amount.currency !== t.amount.currency) {
      // `provider` and `recorded` (no `amount`) are the shape metrics-recon counts once; the other classes are skipped.
      await open('amount_mismatch', `hosted-load-recon:amount_mismatch:${t.id}`, { provider: toWire(vendor.amount), recorded: toWire(t.amount), externalId: loadId, transferId: t.id, state: t.state, vendorStatus: vendor.status }, 'high');
      return 1;
    }
    const payIds = livePaymentIds(vendor);
    if ((t.state === 'failed' && t.failureCode !== PAGE_EXPIRED && t.failureCode !== MEMBER_CLOSED) || t.state === 'cancelled' || t.state === 'reversed') {
      if (payIds.length > 0) await openPaidAfterFailureCase(this.d.db, t, loadId, vendor.status, payIds, now);
    }
    await this.d.loads.notePayments(t, vendor, now);
    await this.d.loads.followExpired(t, vendor, now);
    const payment = await this.d.db.query(`select 1 from ops.case where dedupe_key = any($1::text[]) and status in ('open', 'investigating') limit 1`, [[paidTwiceKey(t.id), paidAfterExpiryKey(t.id), paidAfterFailureKey(t.id)]]);
    const cased = payment.rows.length > 0 ? 1 : 0;
    report.paymentCases += cased;

    const rail = await isPerDiemRail(this.d.db, t.id);
    const key = t.idempotencyKey;
    const standing = vendor.status === 'succeeded' || vendor.status === 'on_hold';
    const booked = journals.has(settleKey(key)) || journals.has(holdKey(key)) || journals.has(closedKey(key));
    // A settled load whose settle a correction reversed is not booked either (T-2159).
    const unbooked = t.state === 'submitted' || (t.state === 'settled' && reversed.has(settleKey(key)));
    const details = { vendorStatus: vendor.status, ...(vendor.failureCode ? { vendorFailureCode: vendor.failureCode } : {}), paymentIds: livePaymentIds(vendor) };
    const railBreaks = rail ? await this.compareRail(t, vendor, standing, now, (reason, extra) => raise(reason, { ...details, ...extra })) : 0;
    if (!rail && standing && unbooked && !booked && now.getTime() - Date.parse(t.updatedAt) >= RECON_BOOK_GRACE_MS) return cased + (await raise('paid_not_booked', details));
    if (!rail && t.state === 'settled' && journals.has(settleKey(key)) && !standing) {
      if (!(await this.returnTold(t.id))) return cased + (await raise('booked_not_paid', details));
    }
    if (t.state === 'submitted' && vendor.status === 'processing' && now.getTime() - Date.parse(t.createdAt) >= RECON_STUCK_AFTER_MS) return cased + railBreaks + (await raise('vendor_stuck', details, 'medium'));
    return cased + railBreaks;
  }

  /** Whether the return of this load has its case, decided or not. */
  private async returnTold(transferId: string): Promise<boolean> {
    return (await this.d.db.query(`select 1 from ops.case where kind = 'load_returned_after_release' and dedupe_key = $1`, [returnedCaseKey(transferId)])).rows.length > 0;
  }

  /**
   * The classes of a load on the per-diem rail (T-2090, REQ-WAL-016), each its own break: `topup_missing`, `topup_without_payment`, `topup_twice`,
   * `topup_amount` and `rail_journal`. Our tables and the vendor read `compare` was handed, nothing else: neither the vendor nor the bank is asked.
   */
  private async compareRail(t: Transfer, vendor: VendorLoad, paid: boolean, now: Date, raise: (reason: string, extra: Record<string, unknown>) => Promise<number>): Promise<number> {
    const { db } = this.d;
    const attempts = await this.topUps(t.id);
    const settled = attempts.flatMap((a) => (a.transfer?.state === 'settled' ? [a.transfer] : []));
    const topupTransferIds = settled.map((x) => x.id);
    let breaks = 0;

    if (paid && settled.length === 0) {
      // The later of the date we store while the load is held and the one the vendor gives. A release clears ours and stamps `updatedAt`, so a load past its
      // hold counts from there, and so does one that never recorded a date.
      const dates = [t.holdReleasesAt, vendor.holdUntil].map((d) => Date.parse(d ?? '')).filter((ms) => !Number.isNaN(ms));
      const due = dates.length > 0 ? Math.max(...dates) : Date.parse(t.updatedAt);
      if (now.getTime() - due > RECON_TOPUP_GRACE_MS) {
        // People have it already: the stuck case is undecided, or the payment came on a load that had ended, which has a case of its own whatever was decided.
        const told = await db.query(`select 1 from ops.case where (dedupe_key = $1 and status in ('open', 'investigating')) or dedupe_key = any($2::text[]) limit 1`, [topUpCaseKey(t.id), [paidAfterExpiryKey(t.id), paidAfterFailureKey(t.id)]]);
        // Finance recorded the money as paid to the per-diem by hand (T-2394): no top-up is owed.
        if (told.rows.length === 0 && !(await approvedTopUpEnd(db, t.id, 'paid_by_hand'))) breaks += await raise('topup_missing', { attempts: attempts.map((a) => a.n) });
      }
    }
    if (!paid && settled.length > 0 && !(await this.returnTold(t.id))) breaks += await raise('topup_without_payment', { topupTransferIds });

    // The rule of `mayHaveToppedUp`: only an attempt whose transfer is `failed` can no longer be paid.
    const live = attempts.filter((a) => a.transfer?.state !== 'failed');
    if (live.length > 1) breaks += await raise('topup_twice', { attempts: live.map((a) => a.n), topupTransferIds });

    const { feeMinor, feeCovered } = vendor.metadata ?? {};
    const fee = feeCovered !== 'true' && feeMinor !== undefined && /^\d+$/.test(feeMinor) ? BigInt(feeMinor) : 0n;
    const expected: Money = { minor: t.amount.minor - fee, currency: t.amount.currency };
    // The fee is the one of the payment that stands. On a load no longer paid it may be another payment's or none, so there only an amount above the load is wrong.
    const wrong = settled.find(({ amount: a }) => a.currency !== expected.currency || (paid ? a.minor !== expected.minor : a.minor > t.amount.minor));
    if (wrong) breaks += await raise('topup_amount', { topupTransferIds: [wrong.id], topupAmount: toWire(wrong.amount), expected: toWire(paid ? expected : t.amount), feeReported: feeMinor !== undefined });

    // By the transfer it names or by its key, reversed or not: the rail posts none.
    const ids = [t.id, ...attempts.flatMap((a) => (a.transfer ? [a.transfer.id] : []))];
    const keys = [t.idempotencyKey, ...attempts.map((a) => topUpKey(t.id, a.n))].flatMap((k) => [settleKey(k), holdKey(k), releaseKey(k), closedKey(k)]);
    const journals = await db.query<{ id: string }>('select id from ledger.journal where transfer_id = any($1::uuid[]) or idempotency_key = any($2::text[]) order by id', [ids, keys]);
    if (journals.rows.length > 0) breaks += await raise('rail_journal', { journalIds: journals.rows.map((j) => j.id) });
    return breaks;
  }

  /** Every attempt of a load, by its marker or by its key: a payment with no marker is found too, up to `MAX_ATTEMPTS` numbers past the last marker. */
  private async topUps(loadId: string): Promise<TopUpAttempt[]> {
    const { db } = this.d;
    const marked = new Set((await db.query<{ seq: number }>('select seq from ops.workflow_marker where kind = $1 and subject_id = $2', [SEND_MARKER, loadId])).rows.map((m) => m.seq));
    const numbers = Array.from({ length: Math.max(0, ...marked) + MAX_ATTEMPTS }, (_, i) => i + 1);
    const rows = (await db.query<{ id: string; key: string; state: TransferState; minor: string; currency: Money['currency'] }>(
      `select id, idempotency_key as key, state, amount_minor::text as minor, currency from ops.transfer where kind = 'topup' and idempotency_key = any($1::text[])`,
      [numbers.map((n) => topUpKey(loadId, n))])).rows;
    const byKey = new Map(rows.map((x) => [x.key, { id: x.id, state: x.state, amount: { minor: BigInt(x.minor), currency: x.currency } }]));
    return numbers.flatMap((n) => {
      const transfer = byKey.get(topUpKey(loadId, n));
      return transfer || marked.has(n) ? [{ n, ...(transfer ? { transfer } : {}) }] : [];
    });
  }
}

const shiftDay = (day: string, days: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * Whether tonight's hosted-load recon reads the load linked to a payment's intent (T-1472 Rule 6), so the US banking recon need not raise
 * `payment_without_page` for it. One query. True only when the intent is linked, under `provider`, to a load transfer that is not failed
 * `MEMBER_CLOSED`, is not terminal or changed within the window (less a day's margin), and whose market has no `recon_capped` case for the Israel day
 * of `now` or the day before, and whose market's `funding` is bound to `crowded` now (`crowdedMarkets`), since otherwise the hosted recon reads nothing
 * (T-1476). Anything else keeps the payment's break.
 */
export async function hostedReconCovers(db: Database, provider: string, externalId: string, now: Date, crowdedMarkets: readonly Market[]): Promise<boolean> {
  if (crowdedMarkets.length === 0) return false;
  const today = israelDay(now);
  const days = [today, shiftDay(today, -1)];
  const r = await db.query(
    `select 1 from ops.external_ref x join ops.transfer t on t.id = x.entity_id
      where x.entity_type = 'transfer' and x.provider = $1 and x.provider = '${CROWDED_PROVIDER}' and x.external_id = $2 and t.kind = 'load' and t.market = any($6::text[])
        and (t.state <> 'failed' or t.failure_code is distinct from 'MEMBER_CLOSED')
        and (t.state in ${NOT_TERMINAL} or t.updated_at >= $3)
        and not exists (select 1 from ops.case c where c.dedupe_key in ('hosted-load-recon:capped:' || t.market || ':' || $4::text, 'hosted-load-recon:capped:' || t.market || ':' || $5::text))
      limit 1`,
    [provider, externalId, new Date(now.getTime() - RECON_WINDOW_MS + 86_400_000), days[0], days[1], [...crowdedMarkets]],
  );
  return r.rows.length > 0;
}
