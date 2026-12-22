// The load notices hosted in the worker (T-1783, REQ-WAL-003, REQ-NOT-001): the step the `load-sweep` job runs after its money sweep. The body is
// `LoadNotices.sweep` (T-1782); this module decides with WHICH notify service and for HOW LONG. Nothing about a notice changes the money sweep's result:
// `run` never throws, and it answers within NOTICE_BUDGET_MS + NOTICE_GRACE_MS, which stays under the worker's DRAIN_MS. With `wallet.enabled` off or no `notify` binding nothing is built.
// The service is a new one each run, so its deferred list (SMS held for quiet hours, phone included) is dropped with it; `flush` is never called.
//
// Limits: no load starts after NOTICE_BUDGET_MS. A sweep still not answered NOTICE_GRACE_MS later is left behind: one `notify` provider error is counted
// and this process starts no other sweep until that one has ended. A send that throws PROVIDER_UNAVAILABLE is counted by the registry's port meter, so the
// step counts a sweep that itself threw and one left behind (whose send may be counted again by the meter if it throws later). Any other row that threw is
// in the answer's `failed`. Answers and counts carry no phone, token, party id or message.
//
// No two at once: the step runs under the job's lock. That lock is given back when the job answers, so after a sweep is left behind another worker process
// may sweep while its last send is still out. That load has no marker yet, so what can then repeat is at most that ONE notice: the left-behind sweep's time
// budget is already spent, so when its send ends it starts no further load.
import type { IdentityRepository } from '@zuz/api/auth/repository';
import type { FeatureFlags } from '@zuz/api/billing/capabilities';
import type { Database } from '@zuz/api/db';
import { WALLET_FLAG } from '@zuz/api/wallet/flag';
import { LoadNotices, type LoadNoticeSweep } from '@zuz/api/wallet/load-notices';
import type { Metrics } from '@zuz/domain';
import type { NotifyService } from '@zuz/ports';

/** No load is started after this much of the step. */
export const NOTICE_BUDGET_MS = 10_000;
/** How much longer a started send has before the step answers without it. */
export const NOTICE_GRACE_MS = 5_000;

/** Elapsed milliseconds, and a one-shot timer that returns its cancel. */
export interface NoticeTime {
  elapsed(): number;
  timer(ms: number, fire: () => void): () => void;
}

/** A timer that never keeps the process alive. */
export function unrefTimer(ms: number, fire: () => void): () => void {
  const handle = setTimeout(fire, ms);
  handle.unref();
  return () => clearTimeout(handle);
}

const processTime: NoticeTime = { elapsed: () => performance.now(), timer: unrefTimer };

export interface LoadNoticesStepDeps {
  db: Database;
  flags: Pick<FeatureFlags, 'isOn'>;
  market: string;
  identity: Pick<IdentityRepository, 'findUser' | 'listDevices' | 'clearPushTokenIf'>;
  /** Called once per run, after the flag: a FRESH service, or `undefined` when `notify` is unbound. */
  notify: () => Pick<NotifyService, 'send'> | undefined;
  metrics: Pick<Metrics, 'providerError'>;
  time?: NoticeTime;
}

export type LoadNoticesRun = LoadNoticeSweep | { skipped: 'running' } | { unanswered: true } | { error: true };

const nothing = (): LoadNoticeSweep => ({ scanned: 0, sent: 0, deferred: 0, suppressed: 0, failed: 0 });

export class LoadNoticesStep {
  private readonly d: LoadNoticesStepDeps;
  private running = false;
  constructor(deps: LoadNoticesStepDeps) {
    this.d = deps;
  }

  async run(now: Date): Promise<LoadNoticesRun> {
    if (this.running) return { skipped: 'running' };
    this.running = true;
    const time = this.d.time ?? processTime;
    const deadline = time.elapsed() + NOTICE_BUDGET_MS;
    let left = false;
    let cancel: () => void = () => undefined;
    const limit = new Promise<LoadNoticesRun>((resolve) => {
      cancel = time.timer(NOTICE_BUDGET_MS + NOTICE_GRACE_MS, () => {
        left = true;
        this.d.metrics.providerError('notify');
        resolve({ unanswered: true });
      });
    });
    // Never rejects, so a sweep left behind cannot end as an unhandled rejection.
    const work = this.sweep(now, () => time.elapsed() < deadline)
      .catch((): LoadNoticesRun => {
        // The error is not kept: it may carry a phone or a token. A sweep left behind was counted already.
        if (!left) this.d.metrics.providerError('notify');
        return { error: true };
      })
      .finally(() => {
        this.running = false;
        cancel();
      });
    return Promise.race([work, limit]);
  }

  private async sweep(now: Date, mayStart: () => boolean): Promise<LoadNoticesRun> {
    // Flag first: with it off nothing is resolved.
    if (!(await this.d.flags.isOn(WALLET_FLAG))) return nothing();
    const notify = this.d.notify();
    if (!notify) return nothing();
    const { db, flags, market, identity } = this.d;
    return new LoadNotices({ db, flags, market, identity, notify }).sweep(now, { mayStart });
  }
}
