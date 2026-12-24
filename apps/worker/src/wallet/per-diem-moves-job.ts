// The per-diem move resume hosted in the worker (T-1323, REQ-PAY-012): every 5 minutes, one run calls `resumePerDiemMoves` (T-1324), which drives
// the moves T-1321 selects to an end under their own leg keys. The body is the api's; this module decides WHEN and with WHICH port. The port and
// its provider name are resolved when the run starts, never at boot (the pattern of AllowancePendingJob, T-1294).
//
// KEYED ON THE BINDING, NOT ON A FLAG, deliberately unlike T-1294: a move whose first leg left must be finished even after `p2p.enabled` or
// `wallet.perDiem` is turned off (T-1163 RESUME FIRST), or the sender's money stays in the institution's home account. The flags still gate
// STARTING a move. A market with no `member-account` binding drives no move and calls no bank; the send sweep below still runs.
//
// THE SEND SWEEP (T-1926, `sweepPerDiemSends`) runs after the resume in the same run, also when the resume returned a `fault` or threw. It runs
// with no binding too: a send that is too late is ended and its usage given back, and an end the legs show is recorded.
//
// THE SENDERS' NOTICES (T-1901, `tellSenders`) run after the sweep in the same run, so an end this run records is told by it. Flags and binding
// do not gate them: they report money that already came back or never left.
//
// The cursors (`next`) are kept in the instance and passed as `after` on the next run; a restart starts from the oldest. The first error, a `fault`
// or a throw, is raised only after all passes ran and their cursors are stored, so a row that always throws never pins a page; a throw of a
// selection leaves that cursor as it was.
//
// No overlap: the Scheduler times the next run from the END of the last, the advisory lock skips a run while another worker task holds the job's
// lock, and this class answers `skipped` to a call that arrives while a run is going. Counts only in the result and the logs: no key, ref, amount,
// enrolment or name; the one exception is the send id in the line of a dropped notice (T-1901).
import type { FeatureFlags } from '@zuz/api/billing/capabilities';
import type { Database } from '@zuz/api/db';
import type { MoveCursor } from '@zuz/api/wallet/per-diem-move-select';
import { MOVE_RESUME_LIMIT } from '@zuz/api/wallet/per-diem-move-select';
import { resumePerDiemMoves, type MoveResumeResult } from '@zuz/api/wallet/per-diem-move-resume';
import type { PerDiemMoveDeps } from '@zuz/api/wallet/per-diem-move';
import { tellSenders, type SendNoticeDeps, type SendNoticeResult } from '@zuz/api/wallet/per-diem-send-notices';
import type { SendCursor } from '@zuz/api/wallet/per-diem-send-store';
import { sweepPerDiemSends, type PerDiemSendSweepDeps, type SendSweepCursors, type SendSweepResult } from '@zuz/api/wallet/per-diem-send-sweep';
import type { MemberAccountPort } from '@zuz/ports';

export const PER_DIEM_MOVES_CYCLE_MS = 5 * 60_000;

export interface PerDiemMovesJobDeps {
  db: Database;
  flags: FeatureFlags;
  /** Called when a run starts: the market's per-diem binding, or `undefined` when none is bound. Not gated on a flag. */
  port: () => MemberAccountPort | undefined;
  /** The `ops.external_ref` provider name of that binding. */
  provider: () => string;
  transfers: PerDiemMoveDeps['transfers'];
  homeOf: PerDiemMoveDeps['homeOf'];
  limits: PerDiemSendSweepDeps['limits'];
  /** The api's `PerDiemSendService`: only `mayStart` is used. */
  sends: PerDiemSendSweepDeps['sends'];
  noticeGate: SendNoticeDeps['noticeGate'];
  identity: SendNoticeDeps['identity'];
  limit?: number;
  clock?: () => Date;
}

export type PerDiemSendCounts = Omit<SendSweepResult, 'next' | 'fault'>;
export type PerDiemSendNoticeCounts = Omit<SendNoticeResult, 'next' | 'fault'>;
export type PerDiemMovesCounts = Omit<MoveResumeResult, 'next' | 'fault'> & { sends: PerDiemSendCounts; notices: PerDiemSendNoticeCounts };
export type PerDiemMovesRun = PerDiemMovesCounts | { skipped: 'running' };

const noMoves = (): Omit<PerDiemMovesCounts, 'sends' | 'notices'> => ({ held: 0, settled: 0, failed: 0, pending: 0, stuck: 0, blocked: 0, pastHorizon: 0, errors: 0 });

export class PerDiemMovesJob {
  private readonly d: PerDiemMovesJobDeps;
  private running = false;
  private cursor: MoveCursor | undefined;
  private sendCursors: SendSweepCursors = {};
  private noticeCursor: SendCursor | undefined;
  constructor(deps: PerDiemMovesJobDeps) {
    this.d = deps;
  }

  async run(): Promise<PerDiemMovesRun> {
    if (this.running) return { skipped: 'running' };
    this.running = true;
    try {
      const port = this.d.port();
      const now = (this.d.clock ?? (() => new Date()))();
      const deps: PerDiemMoveDeps = { db: this.d.db, flags: this.d.flags, transfers: this.d.transfers, port, provider: port ? this.d.provider() : '', homeOf: this.d.homeOf };
      let moves = noMoves();
      let first: { error: unknown } | undefined;
      if (port) {
        try {
          // A throw of the selection query itself lands in the catch before the cursor is touched.
          const { next, fault, ...counts } = await resumePerDiemMoves(deps, now, { limit: this.d.limit ?? MOVE_RESUME_LIMIT, ...(this.cursor ? { after: this.cursor } : {}) });
          this.cursor = next;
          moves = counts;
          if (fault !== undefined) first = { error: fault };
        } catch (error) {
          first = { error };
        }
      }
      // The sweep never throws for a row or a read: what went wrong is its `fault`.
      const { next, fault, ...sends } = await sweepPerDiemSends({ ...deps, limits: this.d.limits, sends: this.d.sends }, now, { ...(this.d.limit !== undefined ? { limit: this.d.limit } : {}), after: this.sendCursors });
      this.sendCursors = next;
      const told = await tellSenders({ db: this.d.db, noticeGate: this.d.noticeGate, identity: this.d.identity, market: this.d.transfers.market }, now, { ...(this.d.limit !== undefined ? { limit: this.d.limit } : {}), after: this.noticeCursor });
      const { next: noticeNext, fault: noticeFault, ...notices } = told;
      this.noticeCursor = noticeNext;
      if (first) throw first.error;
      if (fault !== undefined) throw fault;
      if (noticeFault !== undefined) throw noticeFault;
      return { ...moves, sends, notices };
    } finally {
      this.running = false;
    }
  }
}
