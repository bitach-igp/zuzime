// LoadWorkflow host (T-0501, REQ-WAL-002, SEQ-02): one run per Idempotency-Key, which is the workflow
// id, the transfer's key and the key of the vendor pull, so however often it runs there is one pull
// and one settlement journal. The deterministic body is `runLoad` (apps/api/src/wallet/loads.ts); this
// side runs it under the scheduler (ADR-002) and adds what only the worker does: the sweep that asks the
// vendor about loads whose webhook never came, so a member's money is never stuck on a lost event. A load whose request got no answer has no
// vendor id: it is looked up by its key (`findUnlinked`, T-2024). The sweep never makes a load.
import { applyClosedRefund, markRefundRead, openUnconfirmedRefundCase, pendingClosedRefunds } from '@zuz/api/wallet/load-closed';
import { refOf } from '@zuz/api/ops/external-ref';
import { applyVendorState, runLoad, type LoadInput, type LoadRun, type LoadService } from '@zuz/api/wallet/loads';
import type { Transfer } from '@zuz/api/transfers/service';
import { FundingError, type FundingPort, type Load } from '@zuz/ports';

export const SWEEP_CYCLE_MS = 60_000;
/** A load the vendor has not confirmed within this long is asked about directly. */
export const STALE_AFTER_MS = 10 * 60_000;
/** How many closed-load refunds one sweep reads (T-1352), least-recently-read first (T-1395). */
export const CLOSED_REFUND_LIMIT = 50;

export interface SweepReport {
  ranAt: string;
  attempted: number;
  settled: number;
  failed: number;
  held: number;
  /** Still with the vendor after the run (processing or awaiting the member). */
  open: number;
  /** Hosted loads failed `PAGE_EXPIRED` by this sweep (T-1460): not also counted in `failed` or `open`. */
  expired: number;
  /** Loads failed as unpaid, re-read for a late payment (T-1460, T-2024): never counted in `failed`, `open` or `settled`. */
  watched: number;
  /** How many times the sweep asked the vendor about a load, counting a failed read and the read inside `release` (T-0681). */
  vendorReads: number;
  /** The closed members' refunds read this sweep (T-1352): every `getRefund` made, a failed read included; and how many of them ended settled or failed. */
  refunds: { read: number; settled: number; failed: number };
  errors: { transferId: string; error: string }[];
}

export class LoadWorkflow {
  private readonly loads: LoadService;
  private readonly port: FundingPort;
  private readonly clock: () => Date;
  constructor(
    loads: LoadService,
    port: FundingPort,
    clock: () => Date = () => new Date(),
  ) {
    this.loads = loads;
    this.port = port;
    this.clock = clock;
  }

  /** Starts, or resumes, the run whose id is `workflowId`. */
  run(input: LoadInput, workflowId: string): Promise<LoadRun> {
    return runLoad(this.loads, input, workflowId, this.clock());
  }

  /** Loads left submitted past STALE_AFTER_MS: the vendor's view of each is applied; a repeat is a no-op. */
  async sweep(olderThanMs = STALE_AFTER_MS, limit = 100, refundLimit = CLOSED_REFUND_LIMIT): Promise<SweepReport> {
    const now = this.clock();
    const report: SweepReport = { ranAt: now.toISOString(), attempted: 0, settled: 0, failed: 0, held: 0, open: 0, expired: 0, watched: 0, vendorReads: 0, refunds: { read: 0, settled: 0, failed: 0 }, errors: [] };
    // Reads made by this sweep's own call plus the release step's (a `pending` load resumed here is read again inside `release`).
    const releaseReadsBefore = this.loads.vendorReads;
    for (const t of await this.loads.stale(now, olderThanMs, limit)) {
      report.attempted += 1;
      try {
        const { after, expired } = await this.resume(t, now, () => void (report.vendorReads += 1));
        if (t.state === 'failed') report.watched += 1;
        else if (expired) report.expired += 1;
        else if (after.state === 'settled') report.settled += 1;
        else if (after.state === 'failed') report.failed += 1;
        else if (after.state === 'pending_hold') report.held += 1;
        else report.open += 1;
      } catch (e) {
        report.errors.push({ transferId: t.id, error: (e as Error).message.slice(0, 200) });
      }
    }
    report.vendorReads += this.loads.vendorReads - releaseReadsBefore;
    await this.followClosedRefunds(now, olderThanMs, refundLimit, report);
    return report;
  }

  /**
   * The refunds of closed members' loads that the vendor has not yet confirmed (T-1352): each is read through `getRefund` and settled or failed by
   * `applyClosedRefund` (which locks the refund transfer and replays by key, so a concurrent rerun or a repeat of this sweep cannot settle twice).
   * One error is recorded and the next refund is still read. A failed read fails nothing; once 24 hours have passed since the refund transfer was made
   * and it is still `submitted`, a person is told (`REFUND_UNCONFIRMED`).
   */
  private async followClosedRefunds(now: Date, olderThanMs: number, limit: number, report: SweepReport): Promise<void> {
    // The same dependencies the load service posts with: one set of ledger, accounts and transfers, never a second wiring that could drift.
    const deps = this.loads.closedRefundDeps;
    const { db, transfers, provider } = deps;
    for (const t of await pendingClosedRefunds(db, transfers, now, olderThanMs, limit, provider)) {
      try {
        const refundId = await refOf(db, 'refund', t.id, provider);
        if (!refundId) continue;
        report.refunds.read += 1;
        let after = t;
        try {
          // Marked before the read: a read that throws still moves this refund to the back of the queue.
          await markRefundRead(db, t.id, now);
          after = await applyClosedRefund(deps, t, await this.port.getRefund(refundId), now);
        } catch (e) {
          report.errors.push({ transferId: t.id, error: (e as Error).message.slice(0, 200) });
          if (!(e instanceof FundingError)) continue;
        }
        if (after.state === 'settled') report.refunds.settled += 1;
        else if (after.state === 'failed') report.refunds.failed += 1;
        else await openUnconfirmedRefundCase(deps, after, now);
      } catch (e) {
        report.errors.push({ transferId: t.id, error: (e as Error).message.slice(0, 200) });
      }
    }
  }

  private async resume(t: Transfer, now: Date, asked: () => void): Promise<{ after: Transfer; expired: boolean }> {
    // Marked before the take (T-1461): a read that throws, or a load with no link, still goes to the back of the queue, so stuck
    // loads rotate instead of filling the limit every cycle. A held load keeps T-0558's rule: marked after a read that did not answer `failed`.
    if (t.state !== 'pending_hold') await this.loads.recordAsked(t.id, now);
    const loadId = await this.loads.vendorLoadOf(t.id);
    if (!loadId) {
      // The pull never returned: the vendor is asked by the load's key, and what it has goes on as any load read here (T-2024).
      const { after, load } = await this.loads.findUnlinked(t, now, asked);
      return load ? this.follow(t, load, now) : { after, expired: false };
    }
    asked();
    let load;
    try {
      load = await this.port.getLoad(loadId);
    } catch (e) {
      // A held load the vendor does not know is a case for people, with its marker, as in `release` (T-0558); any other load keeps throwing.
      if (t.state === 'pending_hold' && e instanceof FundingError && e.code === 'UNKNOWN_LOAD') {
        await this.loads.holdUnknown(t, loadId, now);
        return { after: t, expired: false };
      }
      // A held load whose read keeps throwing is marked too (T-1460, from the T-1461 review): it goes behind the others instead of first every cycle.
      if (t.state === 'pending_hold') await this.loads.recordAsked(t.id, now);
      throw e;
    }
    // A held load is asked about once per HELD_RECHECK_MS (T-0558): note this read so the next sweeps leave it alone.
    // Not a `failed` answer: if failing the load then throws, it must be asked again next cycle.
    if (t.state === 'pending_hold' && load.status !== 'failed') await this.loads.recordAsked(t.id, now);
    return this.follow(t, load, now);
  }

  /** What a fresh read of the vendor's load means for the transfer. */
  private async follow(t: Transfer, load: Load, now: Date): Promise<{ after: Transfer; expired: boolean }> {
    // A load failed as unpaid is only watched for a late payment: the case is opened and nothing is applied (applying could settle a failed load).
    if (t.state === 'failed') {
      await this.loads.followExpired(t, load, now);
      return { after: t, expired: false };
    }
    // A second payment on one page (T-1467): a case for people, nothing posted, before anything else is decided.
    await this.loads.notePayments(t, load, now);
    // Expiry (T-1460): only on this fresh read, on our clock, after the grace; `undefined` when the load is not expired.
    const lapsed = await this.loads.expireLapsed(t, load, now);
    if (lapsed) return { after: lapsed, expired: true };
    await this.loads.noteWaitingReload(t, load, now);
    return { after: (await applyVendorState(this.loads, t, load, t.idempotencyKey, now)).transfer, expired: false };
  }
}
