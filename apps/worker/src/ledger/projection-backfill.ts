// The projection backfill sweep hosted in the worker (T-1440, REQ-LED-003, REQ-WAL-002; owner decision R4: the LISTING is the record, ACH debits and returns fire no
// event). Every 10 minutes per market: (1) discover the per-diem accounts (`ops.external_ref` `perdiem_account`) and the institutions' homes that have no projection
// account yet (discovery writes no entry), (2) list each projection account of this market, oldest `listed_through` first, at most 200 a run. An account with no
// cursor, or a cursor older than 31 days, is catching up: successive 31-day windows from its cursor (or from PROJECTION_HISTORY_FROM), at most 12 a run, so the cursor
// walks the bank's whole history; otherwise one window `[listed_through - 15 min, now)`. The bodies are ProjectionService.ingestWindow and ensureAccount (apps/api);
// this module decides WHEN and with WHICH ports. As in per-diem-notices-job.ts, ports are resolved when the run starts, never at boot: with either flag off nothing is
// resolved and no vendor is called; no `member-account` binding answers zeros and never throws. No overlap: the Scheduler times the next run from the END of the last,
// the advisory lock skips a run another worker holds, and this class answers `skipped` to a call that arrives while one is going. The answer holds counts and error
// classes only, never an id, a ref or an amount.
// Discovery is limited to the institutions (`org.institution.market`) of the markets this worker covers (T-2298; its own market when it is told no other): both
// markets share one database, so an unfiltered discovery would stamp another worker's accounts with this market, permanently. An account carries the market of the
// worker that discovered it, and that worker lists it; the ports that read it are those of its institution's own market.
// A home is listed under the per-diem provider: `perDiemHome` only answers a home whose banking link has that provider.
import { DomainError } from '@zuz/domain';
import type { FeatureFlags } from '@zuz/api/billing/capabilities';
import type { Database } from '@zuz/api/db';
import { ensureAccount, perDiemSource, PROJECTION_ACCOUNT_REF, PROJECTION_ACCOUNT_PREFIX, PROJECTION_FLAG, ProjectionService, type ProjectionSource } from '@zuz/api/ledger/projection';
import { ensureHomeAccount, homeSource } from '@zuz/api/ledger/projection-home';
import { PER_DIEM_FLAG, PERDIEM_ACCOUNT_REF } from '@zuz/api/wallet/member-accounts';
import type { InstitutionBankingPort, Market, MemberAccountPort } from '@zuz/ports';

export const PROJECTION_BACKFILL_CYCLE_MS = 10 * 60_000;
/** Before any Crowded account Zuz can see (the first sandbox account is from November 2026); T-1442 imports it. An earlier account shows up as a steady break there. */
export const PROJECTION_HISTORY_FROM = new Date('2026-01-01T00:00:00Z');
const WINDOW_MS = 31 * 86_400_000;
const OVERLAP_MS = 15 * 60_000;
const MAX_ACCOUNTS = 200;
const MAX_WINDOWS = 12;
const PAGE = 200;

export interface ProjectionBackfillJobDeps {
  db: Database;
  flags: FeatureFlags;
  /** The worker's own market: the one its projection accounts carry. */
  market: Market;
  /** The markets whose institutions are discovered; `market` alone when left out. The functions below are asked for each. */
  markets?: readonly Market[];
  /** Called when a run starts, only with both flags on: the market's per-diem binding, or `undefined` when none is bound. */
  port: (market: Market) => MemberAccountPort | undefined;
  /** The `ops.external_ref` provider name of that binding. */
  provider: (market: Market) => string;
  /** Called after the port is found: the market's `institution-banking` binding, or `undefined` (homes are then neither discovered nor listed). */
  banking: (market: Market) => InstitutionBankingPort | undefined;
  /** `perDiemHome` (`h:<chapter>`) of an institution of that market, or `undefined` when it has none. */
  homeOf: (institutionId: string, market: Market) => Promise<string | undefined>;
  clock?: () => Date;
}

export interface ProjectionBackfillAnswer {
  accounts: number;
  posted: number;
  unavailable: number;
  errors: number;
  errorClasses: string[];
}

/** One market's ports, as this run reads them. */
interface Bound {
  market: Market;
  provider: string;
  homes: boolean;
  service: ProjectionService;
}

export type ProjectionBackfillRun = ProjectionBackfillAnswer | { skipped: 'flag_off' | 'running' };

const classOf = (e: unknown): string => (e instanceof DomainError ? e.code : e instanceof Error ? e.constructor.name : 'unknown');

export class ProjectionBackfillJob {
  private readonly d: ProjectionBackfillJobDeps;
  private running = false;
  constructor(deps: ProjectionBackfillJobDeps) {
    this.d = deps;
  }

  async run(): Promise<ProjectionBackfillRun> {
    if (this.running) return { skipped: 'running' };
    this.running = true;
    try {
      // Flags first: with either off nothing is resolved, so nothing that could call a vendor is built.
      if (!(await this.d.flags.isOn(PROJECTION_FLAG)) || !(await this.d.flags.isOn(PER_DIEM_FLAG))) return { skipped: 'flag_off' };
      const out: ProjectionBackfillAnswer = { accounts: 0, posted: 0, unavailable: 0, errors: 0, errorClasses: [] };
      const bound = (this.d.markets ?? [this.d.market]).flatMap((market) => this.bind(market));
      if (bound.length === 0) return out;
      const now = (this.d.clock ?? (() => new Date()))();
      const classes = new Set<string>();
      const count = (e: unknown) => {
        if (e instanceof DomainError && e.code === 'PROVIDER_UNAVAILABLE') out.unavailable += 1;
        else {
          out.errors += 1;
          classes.add(classOf(e));
        }
      };
      for (const b of bound) await this.discover(b, now, count);
      const rows = (
        await this.d.db.query<{ id: string; listed_through: Date | string | null; via: Market }>(
          // `via`: the institution's own market when this run covers it, else the account's.
          `select a.id, c.listed_through, b.market as via from ledger.projection_account a
           left join org.member m on a.kind = 'per_diem' and m.id = a.subject_id
           left join org.institution i on i.id = case a.kind when 'home' then a.subject_id else m.institution_id end
           join unnest($2::text[], $5::text[], $6::boolean[]) b(market, provider, homes) on b.market = case when i.market = any($2::text[]) then i.market else a.market end
           join ops.external_ref r on r.entity_type = $1 and r.entity_id = a.id and r.provider = b.provider and r.external_id like $3
           left join ops.projection_cursor c on c.account_id = a.id
           where a.market = $4 and a.currency = 'USD' and (a.kind = 'per_diem' or (a.kind = 'home' and b.homes))
           order by coalesce(c.listed_through, 'epoch'::timestamptz), a.id limit ${MAX_ACCOUNTS}`,
          [PROJECTION_ACCOUNT_REF, bound.map((b) => b.market), `${PROJECTION_ACCOUNT_PREFIX}%`, this.d.market, bound.map((b) => b.provider), bound.map((b) => b.homes)],
        )
      ).rows;
      for (const a of rows) {
        out.accounts += 1;
        try {
          out.posted += await this.list(bound.find((b) => b.market === a.via)!.service, a.id, a.listed_through === null ? undefined : new Date(a.listed_through), now);
        } catch (e) {
          count(e);
        }
      }
      out.errorClasses = [...classes].sort();
      return out;
    } finally {
      this.running = false;
    }
  }

  /** The market's bindings as they are now; nothing when it has no per-diem binding. */
  private bind(market: Market): Bound[] {
    const port = this.d.port(market);
    if (!port) return [];
    const provider = this.d.provider(market);
    const banking = this.d.banking(market);
    const sources: Partial<Record<'per_diem' | 'home', ProjectionSource>> = { per_diem: perDiemSource(port, provider), ...(banking ? { home: homeSource(banking, provider) } : {}) };
    return [{ market, provider, homes: banking !== undefined, service: new ProjectionService({ db: this.d.db, flags: this.d.flags, sources }) }];
  }

  /** Posted rows. A cursor within 31 days is one overlapping window; none, or an older one, walks 31-day windows (at most 12) toward `now`. */
  private async list(service: ProjectionService, accountId: string, cursor: Date | undefined, now: Date): Promise<number> {
    let posted = 0;
    if (cursor !== undefined && cursor.getTime() >= now.getTime() - WINDOW_MS) {
      return (await service.ingestWindow({ accountId, from: new Date(cursor.getTime() - OVERLAP_MS), to: now, now })).posted;
    }
    let from = cursor ?? PROJECTION_HISTORY_FROM;
    for (let w = 0; w < MAX_WINDOWS && from.getTime() < now.getTime(); w++) {
      const to = new Date(Math.min(from.getTime() + WINDOW_MS, now.getTime()));
      const r = await service.ingestWindow({ accountId, from, to, now });
      posted += r.posted;
      if (!r.cursorAdvanced) break;
      from = to;
    }
    return posted;
  }

  /** Per-diem accounts and homes of one market's institutions, under its provider, with no projection account: made, nothing posted. One failure is counted and the rest go on. */
  private async discover({ market: from, provider, homes }: Bound, now: Date, count: (e: unknown) => void): Promise<void> {
    const { db, market } = this.d;
    for (let after = '00000000-0000-0000-0000-000000000000'; ; ) {
      const page = (
        await db.query<{ entity_id: string; external_id: string }>(
          `select r.entity_id, r.external_id from ops.external_ref r
           join org.member m on m.id = r.entity_id join org.institution i on i.id = m.institution_id
           where r.entity_type = $1 and r.provider = $2 and r.entity_id > $3 and i.market = $4
             and not exists (select 1 from ledger.projection_account a where a.kind = 'per_diem' and a.subject_id = r.entity_id and a.currency = 'USD')
           order by r.entity_id limit ${PAGE}`,
          [PERDIEM_ACCOUNT_REF, provider, after, from],
        )
      ).rows;
      for (const r of page) await ensureAccount(db, { kind: 'per_diem', subjectId: r.entity_id, accountRef: r.external_id, provider, currency: 'USD', market, now }).catch(count);
      if (page.length < PAGE) break;
      after = page[page.length - 1]!.entity_id;
    }
    if (!homes) return;
    const institutions = (
      await db.query<{ institution_id: string }>(
        `select distinct m.institution_id from ops.external_ref r join org.member m on m.id = r.entity_id join org.institution i on i.id = m.institution_id
         where r.entity_type = $1 and r.provider = $2 and i.market = $3
           and not exists (select 1 from ledger.projection_account a where a.kind = 'home' and a.subject_id = m.institution_id and a.currency = 'USD')`,
        [PERDIEM_ACCOUNT_REF, provider, from],
      )
    ).rows;
    for (const i of institutions) {
      try {
        const home = await this.d.homeOf(i.institution_id, from);
        if (home === undefined || !home.startsWith('h:')) continue;
        await ensureHomeAccount(db, { institutionId: i.institution_id, entityRef: home.slice(2), provider, market, now });
      } catch (e) {
        count(e);
      }
    }
  }
}
