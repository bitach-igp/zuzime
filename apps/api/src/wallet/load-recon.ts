// Nightly hosted-load reconciliation, the run (T-1470, REQ-LED-004, REQ-WAL-003, REQ-WAL-002). Each Crowded hosted load in the window is read once
// through the funding port, paced and bounded; then its transfer and journals are read again and handed to `compare`. This card is the run: `compare`
// opens nothing yet (T-1472 and T-1473 add the classes). Our code writes only `ops.case` rows: no journal, no state change, no vendor write.
//
// A run that has read never throws and never reads twice in one Israel day in one process (the shared `daily()` retries a thrown run, or a failed
// `record`, every minute, and a re-read of up to 1,500 loads a minute would starve the webhooks and the load sweep). Only the window query throws.
import type { Database } from '../db.ts';
import type { FundingPort, Load as VendorLoad, Market } from '@zuz/ports';
import { FundingError } from '@zuz/ports';
import { openCase } from '../ops/cases.ts';
import { closedKey } from './load-closed.ts';
import { livePaymentIds } from './load-cases.ts';
import { holdKey, settleKey } from '../transfers/journal-keys.ts';
import type { Transfer, TransferService } from '../transfers/service.ts';
import type { LoadService } from './loads.ts';
import { CROWDED_PROVIDER } from '../webhooks/crowded.ts';

export const RECON_WINDOW_MS = 30 * 86_400_000;
export const RECON_MAX_READS = 1500;
/** The gap between vendor calls: at most 120 a minute per market, under a quarter of the key's 1,000. */
export const RECON_READ_GAP_MS = 500;
export const RECON_ATTEMPTS = 3;
/** Consecutive loads unavailable that stop the run with a `provider_outage` case. */
export const RECON_OUTAGE_AFTER = 5;
/** Consecutive loads that gave no answer of any kind that stop the run. */
export const RECON_ERROR_STOP = 10;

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
  caseWriteFailed: boolean;
  clean: number;
  breaks: Record<string, number>;
  errors: { transferId: string; error: string }[];
}

/** What `compare` is handed: the vendor's answer, and our side read after it. */
export interface ReconSnapshot {
  transfer: Transfer;
  journals: ReadonlySet<string>;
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
  clock?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  limits?: { maxReads?: number };
}

type Answer = { kind: 'load'; vendor: VendorLoad } | { kind: 'unknown' } | { kind: 'unreadable' } | { kind: 'unavailable' } | { kind: 'error'; error: string };

interface Row {
  id: string;
  load_id: string;
}

const israelDay = (now: Date): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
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
    const report: HostedLoadReconReport = { day, inWindow: 0, read: 0, notRead: 0, unreadable: 0, unavailable: 0, outage: false, stopped: false, caseWriteFailed: false, clean: 0, breaks: {}, errors: [] };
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
    const capped = rows.length > maxReads;
    const toRead = rows.slice(0, maxReads);
    const port = this.d.port();
    this.ranOn = day;

    const open = async (reason: string, dedupeKey: string, payload: Record<string, unknown>): Promise<void> => {
      try {
        if (await openCase(this.d.db, { kind: 'recon_break', dedupeKey, severity: 'medium', payload: { provider, reason, ...payload }, now })) report.breaks[reason] = (report.breaks[reason] ?? 0) + 1;
      } catch {
        report.caseWriteFailed = true;
      }
    };

    const pace = { called: false };
    let unavailableStreak = 0;
    let silentStreak = 0;
    let index = 0;
    for (; index < toRead.length; index++) {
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
        await open('provider_outage', `hosted-load-recon:outage:${market}:${day}`, { market, day, unavailable: unavailableStreak });
        index += 1;
        break;
      }
      if (silentStreak >= RECON_ERROR_STOP) {
        report.stopped = true;
        index += 1;
        break;
      }
    }
    report.notRead = rows.length - index;
    if (capped) await open('recon_capped', `hosted-load-recon:capped:${market}:${day}`, { market, day, limit: maxReads });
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
  private async settle(row: Row, answer: Answer, now: Date, report: HostedLoadReconReport, open: (reason: string, key: string, payload: Record<string, unknown>) => Promise<void>): Promise<void> {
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
    const keys = [settleKey(key), holdKey(key), `${holdKey(key)}:reversal`, closedKey(key), `${closedKey(key)}:reversal`];
    const found = await this.d.db.query<{ idempotency_key: string }>(`select idempotency_key from ledger.journal where idempotency_key = any($1::text[])`, [keys]);
    const snapshot: ReconSnapshot = { transfer, journals: new Set(found.rows.map((r) => r.idempotency_key)), loadId: row.load_id, now, read: answer.kind === 'load' ? { kind: 'load', vendor: answer.vendor } : { kind: 'unknown' } };
    if ((await this.compare(snapshot)) === 0) report.clean += 1;
  }

  /** The comparison classes land in T-1472 and T-1473. Here it opens nothing and answers how many breaks it opened. */
  private async compare(_snapshot: ReconSnapshot): Promise<number> {
    return 0;
  }
}
