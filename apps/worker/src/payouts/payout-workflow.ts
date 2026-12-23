// PayoutWorkflow host (T-0510, REQ-PO-001/002, SEQ-09): one run per Idempotency-Key, which is the workflow
// id, the transfer's key, the journal's key and the vendor pull's key. The deterministic body is
// `runPayout` (apps/api/src/payouts/service.ts); this side runs it under the scheduler (ADR-002) and adds the
// sweep that resumes payouts whose 24 h cooling-off ended, whose second approval landed or whose run
// stopped (T-2005), so a payout never waits on a lost timer, and tells the payer of a held or a failed
// payout when the run that held or failed it stopped before it did (T-2007, T-2005). Settlement and
// failure arrive by webhook and are applied by the API; a payout the bank has is also read until it
// ends (T-2020, `followPayouts`), after what stopped and before the notices.
import { followPayouts, OUTAGES_IN_A_ROW } from '@zuz/api/payouts/follow';
import { railSaid, runPayout, type PayoutInput, type PayoutRun, type PayoutService, type RailSaid } from '@zuz/api/payouts/service';
import type { Transfer } from '@zuz/api/transfers/service';

export const SWEEP_CYCLE_MS = 60_000;
export { OUTAGES_IN_A_ROW };

export interface SweepReport {
  ranAt: string;
  attempted: number;
  submitted: number;
  stillWaiting: number;
  /** Payouts the bank was asked about, those that reading ended, and those it newly put in front of a person (T-2020). */
  read: number;
  ended: number;
  cases: number;
  /** Held and failed payouts whose notice this sweep took: the payer's preferences decide whether a push goes. */
  notices: number;
  errors: { transferId: string; error: string }[];
}

export class PayoutWorkflow {
  private readonly payouts: PayoutService;
  private readonly clock: () => Date;
  constructor(
    payouts: PayoutService,
    clock: () => Date = () => new Date(),
  ) {
    this.payouts = payouts;
    this.clock = clock;
  }

  /** Starts, or resumes, the run whose id is `workflowId`. */
  run(input: PayoutInput, workflowId: string): Promise<PayoutRun> {
    return runPayout(this.payouts, input, workflowId, this.clock());
  }

  /**
   * Resumes every payout whose wait is over or whose run stopped, least recently tried first, reads those the bank has, then tells the payers no run has
   * told; a repeat changes nothing.
   */
  async sweep(limit = 100): Promise<SweepReport> {
    const now = this.clock();
    const report: SweepReport = { ranAt: now.toISOString(), attempted: 0, submitted: 0, stillWaiting: 0, read: 0, ended: 0, cases: 0, notices: 0, errors: [] };
    const failed = (t: { id: string }, e: unknown): void => void report.errors.push({ transferId: t.id, error: (e as Error).message.slice(0, 200) });
    let outages = 0;
    // Only what the rail said counts: an ending, a wait, a payout left to another run or an error of ours changes nothing.
    const count = (rail: RailSaid | undefined): void => {
      if (rail) outages = rail === 'unavailable' ? outages + 1 : 0;
    };
    for (const t of await this.payouts.resumable(now, limit)) {
      report.attempted += 1;
      // After that many outages only what needs no rail is done; the rest are not marked as tried, so the next sweep takes them first.
      try {
        const r = await this.payouts.resume(t, now, outages < OUTAGES_IN_A_ROW);
        if (r.waiting) report.stillWaiting += 1;
        else report.submitted += 1;
        count(r.rail);
      } catch (e) {
        failed(t, e);
        count(railSaid(e));
      }
    }
    const reads = await followPayouts(this.payouts, now, outages);
    Object.assign(report, { read: reads.read, ended: reads.ended, cases: reads.cases });
    report.errors.push(...reads.errors);
    const notices = [
      { list: await this.payouts.toBeTold(limit), tell: (t: Transfer) => this.payouts.tellHeld(t, now) },
      { list: await this.payouts.failedToBeTold(now, limit), tell: (t: Transfer) => this.payouts.tellFailed(t, now) },
    ];
    for (const { list, tell } of notices) {
      for (const t of list) {
        try {
          if (await tell(t)) report.notices += 1;
        } catch (e) {
          failed(t, e);
        }
      }
    }
    return report;
  }
}
