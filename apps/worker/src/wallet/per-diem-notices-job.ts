// The per-diem notice sweep hosted in the worker (T-1224, REQ-NOT-001): every 5 minutes, one money SMS per posted row of a student's
// per-diem account, read from the bank's listing. The body is `PerDiemNotices.sweep(now)` (T-1223); this module only decides WHEN and
// with WHICH port. The port and its provider name are resolved when the run starts, never at boot (the pattern of UsBankingRecon and
// DepositReconcileJob): a market with no `member-account` binding does nothing and never throws, and with `wallet.perDiem` off nothing
// is resolved and no vendor is called. T-1613: the notice goes by push to the member's most recently seen device with a token, by SMS when none or when the
// push fails; the job only passes the sweep the identity store's `listDevices` and `clearPushTokenIf` (T-1646) beside `findUser`.
// T-1647 part A: the `notify` it passes also carries `getDelivery`, so the sweep can read the receipt of a push the channel accepted as `queued`.
// T-1647 part B: a receipt read as failed is an SMS owed, sent through the same `notify.send` (the gate, never `flush`); the identity store's `listDevices` and `clearPushTokenIf` clear the token it names.
//
// One worker at a time for a market, while the lock's session lives (lock.ts). (1) The job has `market` scope (jobs.ts), so its advisory lock (lock.ts, `advisoryLock`) is the market's: a
// worker task that finds it held skips the run; the run gives it back when it ends. (2) The Scheduler times the next run from the END of the last
// (scheduler.ts, `runOnce`), so one worker does not overlap a job with itself. (3) This class answers `skipped` to a call that arrives while a run
// is still going (a manual `run()`, a test), which the Scheduler does not make.
// What was told is kept in markers (ops/workflow-marker.ts): the sweep sends under the row's notify key, writes the row's marker after the
// channel's answer, and sends no new notice for a marked row. A send that throws, and an SMS held for quiet hours, leave the row unmarked for a
// later run (`PerDiemNotices`, whose header has the detail).
// With `notify.projectionNotices` on (T-1447) the sweep reads the projection's rows and makes no vendor call, so the job asks for no port: the
// `member-account` binding is not resolved. It still needs `notify`, and the provider name (the projection's accounts are keyed under it).
// NEVER call NotifyService.flush() from here: its deferred list holds duplicates and phone numbers, counts each copy as sent, and a
// flush racing a sweep can send twice (T-1223 review notes). A row whose SMS waits for quiet hours stays unmarked and a later sweep sends it (a push never waits, T-1910).
import type { IdentityRepository } from '@zuz/api/auth/repository';
import type { FeatureFlags } from '@zuz/api/billing/capabilities';
import type { Database } from '@zuz/api/db';
import { PER_DIEM_FLAG } from '@zuz/api/wallet/member-accounts';
import { PerDiemNotices, PROJECTION_NOTICES_FLAG, type PerDiemNotify, type PerDiemNoticeSweep } from '@zuz/api/wallet/per-diem-notices';
import type { MemberAccountPort } from '@zuz/ports';

export const PER_DIEM_NOTICES_CYCLE_MS = 5 * 60_000;

export interface PerDiemNoticesJobDeps {
  db: Database;
  flags: FeatureFlags;
  /** Called when a run starts, only with `wallet.perDiem` on and `notify.projectionNotices` off: the market's per-diem binding, or `undefined` when none is bound. */
  port: () => MemberAccountPort | undefined;
  /** The `ops.external_ref` provider name of that binding; called with the port. */
  provider: () => string;
  /** `findUser` for the phone, `listDevices` for the push token (T-1613: told by push first, by SMS when none or when the push fails) and `clearPushTokenIf` for a token the push channel refused (T-1646). */
  identity: Pick<IdentityRepository, 'findUser' | 'listDevices' | 'clearPushTokenIf'>;
  /**
   * Called once per run, after the flag and the port: a FRESH service each time, so its in-memory deferred list (SMS held for quiet hours, with
   * phone numbers, never drained) is dropped after the sweep. `undefined` when `notify` is unbound: the run does nothing. `send` through
   * the gate, and `getDelivery` of the notify port behind it for a push receipt (T-1647): this job never flushes.
   */
  notify: () => PerDiemNotify | undefined;
  clock?: () => Date;
}

export type PerDiemNoticesRun = PerDiemNoticeSweep | { skipped: 'running' };

const nothing = (): PerDiemNoticeSweep => ({ scanned: 0, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });

export class PerDiemNoticesJob {
  private readonly d: PerDiemNoticesJobDeps;
  private running = false;
  constructor(deps: PerDiemNoticesJobDeps) {
    this.d = deps;
  }

  async run(): Promise<PerDiemNoticesRun> {
    if (this.running) return { skipped: 'running' };
    this.running = true;
    try {
      // Flag first: with it off nothing is resolved, so nothing that could call a vendor is built.
      if (!(await this.d.flags.isOn(PER_DIEM_FLAG))) return nothing();
      // The projection source needs no port (T-1447); with it off the port is resolved as before.
      const projection = await this.d.flags.isOn(PROJECTION_NOTICES_FLAG);
      const port = projection ? undefined : this.d.port();
      if (!projection && !port) return nothing();
      const notify = this.d.notify();
      if (!notify) return nothing();
      const sweeper = new PerDiemNotices({ db: this.d.db, flags: this.d.flags, port, provider: this.d.provider(), identity: this.d.identity, notify });
      return await sweeper.sweep((this.d.clock ?? (() => new Date()))());
    } finally {
      this.running = false;
    }
  }
}
