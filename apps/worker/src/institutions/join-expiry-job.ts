// Join request expiry (T-2092, REQ-INS-031). Every cycle this ends the join requests that are out of time, which clears their personal data
// (`JoinRequestStore.expireDue`, T-2074; the rules are there). It reads no flag: with `phase1.joinPage` off the sweep still runs, so
// turning the page off never keeps data longer. A run takes at most MAX_BATCHES batches and what is left waits for the next one. A failure
// is not caught, so the scheduler logs the run as failed. The result is a time and a count, never a name, a phone or an id.
import type { JoinRequestStore } from '@zuz/api/institutions/join/store';

export const JOIN_EXPIRY_CYCLE_MS = 15 * 60_000;
export const JOIN_EXPIRY_BATCH = 500;
/** Batches in one run, so a backlog is worked off over several cycles and never holds the job lock for long. */
export const JOIN_EXPIRY_MAX_BATCHES = 10;

export interface JoinExpiryReport {
  ranAt: string;
  expired: number;
}

export class JoinExpiryJob {
  private readonly requests: Pick<JoinRequestStore, 'expireDue'>;
  private readonly clock: () => Date;
  private readonly batch: number;
  private readonly maxBatches: number;
  constructor(requests: Pick<JoinRequestStore, 'expireDue'>, clock: () => Date = () => new Date(), batch = JOIN_EXPIRY_BATCH, maxBatches = JOIN_EXPIRY_MAX_BATCHES) {
    this.requests = requests;
    this.clock = clock;
    this.batch = batch;
    this.maxBatches = maxBatches;
  }

  async run(): Promise<JoinExpiryReport> {
    const now = this.clock();
    let expired = 0;
    for (let i = 0; i < this.maxBatches; i += 1) {
      const n = await this.requests.expireDue(now, this.batch);
      expired += n;
      if (n < this.batch) break;
    }
    return { ranAt: now.toISOString(), expired };
  }
}
