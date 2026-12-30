// The per-diem card sweep hosted in the worker (T-2319, REQ-WAL-002, REQ-CRD-004): every 5 minutes, one run of `linkPerDiemCards` (apps/api), which
// looks for the digital card of an open per-diem that had none listed at the open and stores its ref. The body decides which enrolments and how
// often each; this module decides WHEN. The bindings are read when the run starts, and only with `wallet.perDiem` on: with it off nothing is read.
//
// No overlap: the Scheduler times the next run from the END of the last, the market's advisory lock skips a run another worker task holds, and this
// class answers `skipped` to a call that arrives while a run is going. Where two still meet, a look is written before the bank is asked, so one of them asks.
import { linkPerDiemCards, type PerDiemCardLinkDeps, type PerDiemCardLinkResult } from '@zuz/api/wallet/per-diem-card-link';

export const PER_DIEM_CARD_LINK_CYCLE_MS = 5 * 60_000;

export type PerDiemCardLinkRun = PerDiemCardLinkResult | { skipped: 'running' };

export class PerDiemCardLinkJob {
  private readonly d: PerDiemCardLinkDeps & { clock: () => Date };
  private running = false;
  constructor(deps: PerDiemCardLinkDeps & { clock: () => Date }) {
    this.d = deps;
  }

  async run(): Promise<PerDiemCardLinkRun> {
    if (this.running) return { skipped: 'running' };
    this.running = true;
    try {
      return await linkPerDiemCards(this.d, this.d.clock());
    } finally {
      this.running = false;
    }
  }
}
