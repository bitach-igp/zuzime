// SSO marker purge (T-1125, REQ-AUTH-008): the staff SSO start, callback and exchange (T-0792) write one ops.workflow_marker row per step and the
// table is insert-only, so the public start grew it without bound. Every cycle this sweep deletes the SSO kinds written more than 70 minutes
// ago (the 10-minute sign-in state plus an hour of margin; `purgeSsoMarkers`), oldest first, in bounded batches. The table's own delete
// trigger (ledger/0039) refuses a younger SSO row and every other kind, so a bug here cannot touch a credit, payee or purpose marker, and
// a used marker always outlives its code: a purged state or code is unknown, never redeemable again. Idempotent; a repeat finds nothing
// left. Not gated by `auth.orgSso`: rows written while it was on are still purged after it is turned off. The scheduler emits the usual
// T-0053 series (`job.age_s`, `job.failure`); the count of rows removed is the run's result.
// The same run then removes the markers of help messages (T-2131, REQ-MKT-001) more than 12 months old (`purgeHelpMarkers`, ledger/0069), in
// batches bounded the same way and counted apart as `helpPurged`. Not gated by `concierge.partner`.
import type { Database } from '@zuz/api/db';
import { purgeHelpMarkers, purgeSsoMarkers } from '@zuz/api/ops/workflow-marker';

export const SSO_PURGE_CYCLE_MS = 15 * 60_000;
export const SSO_PURGE_BATCH = 1000;
/** Batches per run, so a backlog is worked off over several cycles and never holds the job lock for long. */
export const SSO_PURGE_MAX_BATCHES = 10;

export interface SsoMarkerPurgeReport {
  ranAt: string;
  purged: number;
  helpPurged: number;
}

export class SsoMarkerPurgeJob {
  private readonly db: Database;
  private readonly clock: () => Date;
  private readonly batch: number;
  private readonly maxBatches: number;
  constructor(db: Database, clock: () => Date = () => new Date(), batch = SSO_PURGE_BATCH, maxBatches = SSO_PURGE_MAX_BATCHES) {
    this.db = db;
    this.clock = clock;
    this.batch = batch;
    this.maxBatches = maxBatches;
  }

  async run(): Promise<SsoMarkerPurgeReport> {
    const now = this.clock();
    const purged = await this.drain(purgeSsoMarkers, now);
    const helpPurged = await this.drain(purgeHelpMarkers, now);
    return { ranAt: now.toISOString(), purged, helpPurged };
  }

  private async drain(purge: typeof purgeSsoMarkers, now: Date): Promise<number> {
    let total = 0;
    for (let i = 0; i < this.maxBatches; i += 1) {
      const n = await purge(this.db, now, this.batch);
      total += n;
      if (n < this.batch) break;
    }
    return total;
  }
}
