// The card-authorization sweep hosted in the worker (T-1459, REQ-CRD-005, REQ-LED-003): every 6 hours, each per-diem card has its last 31 days
// re-listed in 7-day slices, so a capture, a cancel or an amount change made days after the authorization is recorded (a webhook hint lists only the last 15
// minutes by CREATION time, T-1446). The body is `ProjectionCardService.sweepCard` (apps/api); this module decides WHEN and with WHICH port. As in
// per-diem-notices-job.ts, the port and its provider name are resolved when the run starts, never at boot: with `ledger.projection` or
// `ledger.projection.cardAuthorizations` off nothing is resolved and no vendor is called, and a worker with no `member-card` binding answers zeros and never throws.
// Scope (T-1463): the job is registered with `scope: 'club'` (jobs.ts), because a run sweeps every projection account (T-1459 dropped the market filter); the club lock (advisory lock, lock.ts) means
// never two runs at once across the club. Each worker still has its own 6-hour timer, so runs that do not overlap may each read the vendor (follow-ups in specs/tasks/T-1463.md).
//
// Bounded: 31 days (AUTHORIZATION_SWEEP_MS) in at most 6 slices a card, one pass over every projection account a run, no retry inside a run. A VALIDATION_FAILED slice is a
// case (apps/api), never a loop. No overlap: the Scheduler times the next run from the END of the last, the advisory lock skips a run another worker holds, and this class
// answers `skipped` to a call that arrives while one is going. The answer holds counts and error classes only, never an id, a ref or an amount.
import { DomainError } from '@zuz/domain';
import type { FeatureFlags } from '@zuz/api/billing/capabilities';
import { PERDIEM_CARD_REF } from '@zuz/api/cards/per-diem-card';
import type { Database } from '@zuz/api/db';
import { PROJECTION_FLAG } from '@zuz/api/ledger/projection';
import { PROJECTION_CARD_FLAG, ProjectionCardService, type SweepRunCard } from '@zuz/api/ledger/projection-cards';
import { refOf } from '@zuz/api/ops/external-ref';

export const PROJECTION_CARD_SWEEP_CYCLE_MS = 6 * 60 * 60_000;
/** Accounts read from the database at a time (keyset by id); not a cap: a run covers every account. */
const PAGE = 200;

export interface ProjectionCardSweepJobDeps {
  db: Database;
  flags: FeatureFlags;
  /** Called when a run starts, only with both flags on: the `member-card` binding of the worker that runs it (club scope, T-1463), or `undefined` when none is bound. */
  port: () => unknown;
  /** The `ops.external_ref` provider name of that binding; called with the port. */
  provider: () => string;
  clock?: () => Date;
}

export interface ProjectionCardSweepAnswer {
  /** Per-diem cards swept (projection accounts with a stored card ref). */
  accounts: number;
  posted: number;
  /** Cards with at least one slice the provider failed (a 503 or a malformed row): counted, the other slices were read, the next run tries again. */
  unavailable: number;
  /** Slices refused as invalid: one case each in the ops queue. */
  rejected: number;
  /** Cards that failed any other way. */
  errors: number;
  errorClasses: string[];
}

export type ProjectionCardSweepRun = ProjectionCardSweepAnswer | { skipped: 'flag_off' | 'running' };

const zeros = (): ProjectionCardSweepAnswer => ({ accounts: 0, posted: 0, unavailable: 0, rejected: 0, errors: 0, errorClasses: [] });

export class ProjectionCardSweepJob {
  private readonly d: ProjectionCardSweepJobDeps;
  private running = false;
  constructor(deps: ProjectionCardSweepJobDeps) {
    this.d = deps;
  }

  async run(): Promise<ProjectionCardSweepRun> {
    if (this.running) return { skipped: 'running' };
    this.running = true;
    try {
      // Flags first: with either off nothing is resolved, so nothing that could call a vendor is built.
      if (!(await this.d.flags.isOn(PROJECTION_FLAG)) || !(await this.d.flags.isOn(PROJECTION_CARD_FLAG))) return { skipped: 'flag_off' };
      const port = this.d.port();
      if (port === undefined) return zeros();
      const provider = this.d.provider();
      const now = (this.d.clock ?? (() => new Date()))();
      const service = new ProjectionCardService({ db: this.d.db, flags: this.d.flags, port, provider, clock: () => (this.d.clock ?? (() => new Date()))() });
      const out = zeros();
      // The whole run's slice results are held here and written once at its end (recordSweepRun): a run that is an outage writes none.
      const finished: SweepRunCard[] = [];
      const classes = new Set<string>();
      for (let after = '00000000-0000-0000-0000-000000000000'; ; ) {
        const page = (await this.d.db.query<{ id: string; subject_id: string }>(`select id, subject_id from ledger.projection_account where kind = 'per_diem' and currency = 'USD' and id > $1 order by id limit ${PAGE}`, [after])).rows;
        for (const a of page) {
          const cardRef = await refOf(this.d.db, PERDIEM_CARD_REF, a.subject_id, provider);
          if (cardRef === undefined) continue;
          out.accounts += 1;
          try {
            const r = await service.sweepCard({ accountId: a.id, cardRef, now });
            out.posted += r.posted;
            out.rejected += r.rejected;
            if (r.unavailable > 0) out.unavailable += 1;
            finished.push({ accountId: a.id, failedGridStarts: r.failedGridStarts });
          } catch (e) {
            if (e instanceof DomainError && e.code === 'PROVIDER_UNAVAILABLE') out.unavailable += 1;
            else {
              out.errors += 1;
              classes.add(e instanceof DomainError ? e.code : e instanceof Error ? e.constructor.name : 'unknown');
            }
          }
        }
        if (page.length < PAGE) break;
        after = page[page.length - 1]!.id;
      }
      try {
        await service.recordSweepRun(finished, now);
      } catch (e) {
        out.errors += 1;
        classes.add(e instanceof DomainError ? e.code : e instanceof Error ? e.constructor.name : 'unknown');
      }
      out.errorClasses = [...classes].sort();
      return out;
    } finally {
      this.running = false;
    }
  }
}
