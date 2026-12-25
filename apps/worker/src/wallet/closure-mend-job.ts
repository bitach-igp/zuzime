// Closure mend (T-1350, REQ-WAL-005, REQ-ADM-001, REQ-AUTH-005): every 15 minutes the club sweep finishes each closure whose sessions, staff membership,
// audit row, assistants' grants, Apple revoke or erasure has no marker yet, after a one-off, paged backfill of the closures made before T-1346 (`mendClosures`). It moves no money. The job
// keeps the cursor of the walk in this instance, so a member whose step keeps failing is retried once per lap and never holds back the others; a
// restart simply starts a new lap, which is harmless because every step is idempotent and marker-gated. The result carries counts only, never a
// party id; the scheduler emits the usual T-0053 series (`job.age_s`, `job.failure`).
import { mendClosures, type MendCursor, type MendDeps, type MendReport } from '@zuz/api/wallet/closure-mend';

export const CLOSURE_MEND_CYCLE_MS = 15 * 60_000;
export const CLOSURE_MEND_LIMIT = 50;

export interface ClosureMendReport extends MendReport {
  ranAt: string;
}

export class ClosureMendJob {
  private readonly deps: MendDeps;
  private readonly clock: () => Date;
  private readonly limit: number;
  private readonly cursor: MendCursor = { after: undefined };
  constructor(deps: MendDeps, clock: () => Date = () => new Date(), limit = CLOSURE_MEND_LIMIT) {
    this.deps = deps;
    this.clock = clock;
    this.limit = limit;
  }

  async run(): Promise<ClosureMendReport> {
    const now = this.clock();
    return { ranAt: now.toISOString(), ...(await mendClosures(this.deps, now, this.limit, this.cursor)) };
  }
}
