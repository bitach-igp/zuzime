// The allowance clean-up hosted in the worker. The ledger rail's two passes (T-2176: `sweepOrphanLedgerLegs`, then `closeStoppedLedgerRuns`) run every
// time, whatever the flag and the binding say: they end and record what a stopped attempt left and start no payment.
//
// The per-diem clean-up (T-1294, REQ-INS-029): every 5 minutes, one run calls `sweepOrphanLegs` (T-1296: a bank
// leg with no payment row gets its row and one case) and then `resumePendingAllowances` (T-1289: pending payments are driven to their end and the
// ended runs closed), so an orphan leg's new `pending` row is resolved in the same run. The bodies are the api's; this module only decides WHEN
// and with WHICH port. The port and its provider name are resolved when the run starts, never at boot (the pattern of PerDiemNoticesJob, T-1224):
// with `wallet.perDiem` off nothing is resolved and no vendor is called, and a market with no `member-account` binding does nothing and never throws.
//
// No overlap: (1) the Scheduler times the next run from the END of the last, (2) the advisory lock skips a run while another worker task holds the
// job's lock, (3) this class answers `skipped` to a call that arrives while a run is going. Both bodies are idempotent under their own locks anyway.
//
// A pass that throws does not stop the other: both always run, and the first error is rethrown once both are done (the Scheduler logs its class
// and code only, never a key or a ref). Counts only in the result; nothing here puts a key, a ref, an amount or a name in a log line.
import { sweepOrphanLedgerLegs, sweepOrphanLegs } from '@zuz/api/institutions/allowance/orphan-legs';
import { closeStoppedLedgerRuns, resumePendingAllowances, type ResumeDeps } from '@zuz/api/institutions/allowance/resume';
import type { FeatureFlags } from '@zuz/api/billing/capabilities';
import type { Database } from '@zuz/api/db';
import { PER_DIEM_FLAG } from '@zuz/api/wallet/member-accounts';
import type { MemberAccountPort } from '@zuz/ports';

export const ALLOWANCE_PENDING_CYCLE_MS = 5 * 60_000;
/** Rows each pass reads per run (ASSUMED): a backlog is worked off over a few runs, oldest first. */
export const ALLOWANCE_PENDING_LIMIT = 50;

export interface AllowancePendingJobDeps {
  db: Database;
  flags: FeatureFlags;
  /** Called when a run starts, only with `wallet.perDiem` on: the market's per-diem binding, or `undefined` when none is bound. */
  port: () => MemberAccountPort | undefined;
  /** The `ops.external_ref` provider name of that binding; called with the port. */
  provider: () => string;
  transfers: ResumeDeps['transfers'];
  homeOf: ResumeDeps['homeOf'];
  payments: ResumeDeps['payments'];
  limit?: number;
  clock?: () => Date;
}

export interface AllowancePendingCounts {
  /** The two orphan sweeps: legs that got a row and a case, and per-diem legs no row could be written for. */
  recorded: number;
  blocked: number;
  /** The two resume passes: payments now paid, failed with a reason, ended unsent, still pending; runs closed. */
  paid: number;
  failed: number;
  notSent: number;
  pending: number;
  closed: number;
}

export type AllowancePendingRun = AllowancePendingCounts | { skipped: 'running' };

const nothing = (): AllowancePendingCounts => ({ recorded: 0, blocked: 0, paid: 0, failed: 0, notSent: 0, pending: 0, closed: 0 });

export class AllowancePendingJob {
  private readonly d: AllowancePendingJobDeps;
  private running = false;
  constructor(deps: AllowancePendingJobDeps) {
    this.d = deps;
  }

  async run(): Promise<AllowancePendingRun> {
    if (this.running) return { skipped: 'running' };
    this.running = true;
    try {
      const now = (this.d.clock ?? (() => new Date()))();
      const limit = this.d.limit ?? ALLOWANCE_PENDING_LIMIT;
      const out = nothing();
      let fault: { error: unknown } | undefined;
      // A throw in one pass never skips the others; the first one is rethrown once all are done.
      const pass = async (work: () => Promise<void>): Promise<void> => {
        try {
          await work();
        } catch (error) {
          fault ??= { error };
        }
      };
      await pass(async () => {
        out.recorded += (await sweepOrphanLedgerLegs({ db: this.d.db }, now, limit)).recorded;
      });
      await pass(async () => {
        const r = await closeStoppedLedgerRuns({ db: this.d.db }, now, limit);
        out.paid += r.paid;
        out.notSent += r.notSent;
        out.closed += r.closed.length;
      });
      await pass(async () => {
        // Flag first: with it off nothing is resolved, so nothing that could call a vendor is built.
        if (!(await this.d.flags.isOn(PER_DIEM_FLAG))) return;
        const port = this.d.port();
        if (!port) return;
        const provider = this.d.provider();
        // The sweep first, so a leg it gives a `pending` row is resolved by the resume below in the same run.
        await pass(async () => {
          const s = await sweepOrphanLegs({ db: this.d.db }, now, limit);
          out.recorded += s.recorded;
          out.blocked = s.blocked;
        });
        await pass(async () => {
          const r = await resumePendingAllowances({ db: this.d.db, flags: this.d.flags, transfers: this.d.transfers, port, provider, homeOf: this.d.homeOf, payments: this.d.payments }, now, limit);
          out.paid += r.paid;
          out.failed = r.failed;
          out.notSent += r.notSent;
          out.pending = r.pending;
          out.closed += r.closed.length;
        });
      });
      if (fault) throw fault.error;
      return out;
    } finally {
      this.running = false;
    }
  }
}
