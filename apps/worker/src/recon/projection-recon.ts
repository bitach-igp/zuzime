// Projection reconciliation per account (T-1442, REQ-LED-004; ADR-019 decision 3: M6 is "projection equals bank", a missed-event check). For each projection account of
// THIS market (`projection_account.market`: the IL and US workers share one database and must never handle each other's accounts) the bank's posted balance is read now and
// compared with the sum of every row the bank has listed for the account, credits less debits, with no baseline and no Zuz timestamp in the formula (both sides are the
// bank's; T-1440 lists from PROJECTION_HISTORY_FROM, so this module needs no import of it). A row listed late gives at most one transient difference. A difference opens ONE `projection_break` case keyed by
// account and delta, so a steady gap keeps one open case; nothing is ever corrected here. `available` is recorded in the snapshot and never compared (holds are the bank's).
// Not caught up (no cursor, or older than 31 days: T-1440's history listing is unfinished) is counted, no case. A cursor older than 24 hours is one `projection_stale` case
// a day and no comparison. A bank that does not answer is `unread`: unknown is not a break. Flags first: with either off no port is resolved. Case payloads are fixed key
// sets of ids and decimal strings (T-1444 reads them): no vendor ref, memo or name. Ports are resolved when a run starts, never at boot. The schedule is T-1443.
import { DomainError, uuidv7 } from '@zuz/domain';
import type { FeatureFlags } from '@zuz/api/billing/capabilities';
import type { Database } from '@zuz/api/db';
import { perDiemSource, PROJECTION_ACCOUNT_PREFIX, PROJECTION_ACCOUNT_REF, PROJECTION_BREAK_CASE, PROJECTION_FLAG, PROJECTION_STALE_CASE, ProjectionService, type ProjectionKind, type ProjectionSource } from '@zuz/api/ledger/projection';
import { homeSource } from '@zuz/api/ledger/projection-home';
import { openCase } from '@zuz/api/ops/cases';
import { PER_DIEM_FLAG } from '@zuz/api/wallet/member-accounts';
import { MemberAccountError, type InstitutionBankingPort, type MemberAccountPort } from '@zuz/ports';
import { israelClock } from '../scheduler.ts';
import { businessDayWindow } from './statement-source.ts';

const DAY_MS = 86_400_000;
const CATCH_UP_MS = 31 * DAY_MS;
const STALE_MS = DAY_MS;
const OVERLAP_MS = 15 * 60_000;

export interface ProjectionReconDeps {
  db: Database;
  flags: FeatureFlags;
  market: 'IL' | 'US';
  /** Called when a run starts, only with both flags on: the market's per-diem binding, or `undefined` when none is bound. */
  port: () => MemberAccountPort | undefined;
  /** The `ops.external_ref` provider name of that binding (a home is read under it too, as in T-1440). */
  provider: () => string;
  /** The market's `institution-banking` binding, or `undefined` (home accounts are then not read). */
  banking: () => InstitutionBankingPort | undefined;
}

export interface ProjectionReconAnswer {
  /** Accounts compared: `ok + breaks`. */
  checked: number;
  ok: number;
  breaks: number;
  stale: number;
  catchingUp: number;
  unread: number;
  /** Rows the re-list posted before the compare (a late or missed event; the listing had them, so no case). */
  repaired: number;
  /** Accounts whose work failed for a reason other than an outage; the run went on (as in T-1440). */
  errors: number;
  /** Sorted error codes or class names only: no id, ref or amount. */
  errorClasses: string[];
}

export type ProjectionReconRun = ProjectionReconAnswer | { skipped: 'flag_off' };

const classOf = (e: unknown): string => {
  if (!(e instanceof Error)) return 'unknown';
  const code = (e as Error & { code?: unknown }).code;
  return typeof code === 'string' ? code : e.constructor.name;
};
const unavailable = (e: unknown): boolean => (e instanceof DomainError || e instanceof MemberAccountError) && e.code === 'PROVIDER_UNAVAILABLE';

export class ProjectionRecon {
  private readonly d: ProjectionReconDeps;
  constructor(deps: ProjectionReconDeps) {
    this.d = deps;
  }

  async run(now: Date): Promise<ProjectionReconRun> {
    const { db, flags } = this.d;
    if (!(await flags.isOn(PROJECTION_FLAG)) || !(await flags.isOn(PER_DIEM_FLAG))) return { skipped: 'flag_off' };
    const out: ProjectionReconAnswer = { checked: 0, ok: 0, breaks: 0, stale: 0, catchingUp: 0, unread: 0, repaired: 0, errors: 0, errorClasses: [] };
    const port = this.d.port();
    if (!port) return out;
    const provider = this.d.provider();
    const banking = this.d.banking();
    const sources: Partial<Record<ProjectionKind, ProjectionSource>> = { per_diem: perDiemSource(port, provider), ...(banking ? { home: homeSource(banking, provider) } : {}) };
    // This market's accounts only, whatever the other worker has made in the shared database.
    const accounts = (
      await db.query<{ id: string; kind: ProjectionKind; ref: string; listed_through: Date | string | null }>(
        `select a.id, a.kind, substr(r.external_id, $1) as ref, c.listed_through from ledger.projection_account a
         join ops.external_ref r on r.entity_type = $2 and r.entity_id = a.id and r.provider = $3 and r.external_id like $4
         left join ops.projection_cursor c on c.account_id = a.id
         where a.market = $5 and a.currency = 'USD' and a.kind = any($6::text[])
         order by a.opened_at, a.id`,
        [PROJECTION_ACCOUNT_PREFIX.length + 1, PROJECTION_ACCOUNT_REF, provider, `${PROJECTION_ACCOUNT_PREFIX}%`, this.d.market, Object.keys(sources)],
      )
    ).rows;
    const service = new ProjectionService({ db, flags, sources });
    const classes = new Set<string>();
    for (const a of accounts) {
      // One account's failure is counted and the rest go on: it must not silence every later account every night.
      try {
        await this.one(a, sources, service, now, out);
      } catch (e) {
        out.errors += 1;
        classes.add(classOf(e));
      }
    }
    out.errorClasses = [...classes].sort();
    return out;
  }

  private async one(a: { id: string; kind: ProjectionKind; ref: string; listed_through: Date | string | null }, sources: Partial<Record<ProjectionKind, ProjectionSource>>, service: ProjectionService, now: Date, out: ProjectionReconAnswer): Promise<void> {
    const through = a.listed_through === null ? undefined : new Date(a.listed_through);
    if (through === undefined || through.getTime() < now.getTime() - CATCH_UP_MS) {
      out.catchingUp += 1;
    } else if (through.getTime() < now.getTime() - STALE_MS) {
      await openCase(this.d.db, {
        kind: PROJECTION_STALE_CASE,
        dedupeKey: `projection-stale:${a.id}:${israelClock(now).day}`,
        severity: 'medium',
        payload: { accountId: a.id, listedThrough: through.toISOString() },
        now,
      });
      out.stale += 1;
    } else {
      await this.compare(sources[a.kind]!, service, a.id, a.kind, a.ref, through, now, out);
    }
  }

  /** Repairs first (re-lists the Israel business day before the compare), then compares; a difference gets one confirming pass before it is a break. */
  private async compare(source: ProjectionSource, service: ProjectionService, accountId: string, kind: ProjectionKind, ref: string, through: Date, now: Date, out: ProjectionReconAnswer): Promise<void> {
    const prevDay = israelClock(new Date(now.getTime() - DAY_MS)).day;
    const from = new Date(Math.min(businessDayWindow(prevDay).from.getTime(), through.getTime() - OVERLAP_MS));
    let repaired = 0;
    try {
      // Rows posted here were in the bank's listing: a late or missing event, repaired, not reported. A half-read day is not compared.
      repaired += (await service.ingestWindow({ accountId, from, to: now, now })).posted;
      let r = await this.read(source, accountId, ref, now);
      if (r.bank !== r.projected) {
        // One confirming pass: a row listed seconds late (the lag of 2026-12-06) is absorbed before a case is opened.
        const cursor = await this.d.db.query<{ t: Date | string }>('select listed_through as t from ops.projection_cursor where account_id = $1', [accountId]);
        const last = cursor.rows[0] === undefined ? through : new Date(Math.min(through.getTime(), new Date(cursor.rows[0].t).getTime()));
        repaired += (await service.ingestWindow({ accountId, from: new Date(last.getTime() - OVERLAP_MS), to: now, now })).posted;
        r = await this.read(source, accountId, ref, now);
      }
      if (r.bank === r.projected) {
        out.ok += 1;
        out.checked += 1;
        return;
      }
      const delta = r.bank - r.projected;
      await openCase(this.d.db, {
        kind: PROJECTION_BREAK_CASE,
        dedupeKey: `projection-break:${accountId}:${delta.toString()}`,
        severity: 'high',
        payload: { accountId, kind, bankMinor: r.bank.toString(), projectedMinor: r.projected.toString(), deltaMinor: delta.toString() },
        now,
      });
      // Counted once the case is written: an account whose write throws is an error, not also a break.
      out.breaks += 1;
      out.checked += 1;
    } catch (e) {
      if (!unavailable(e)) throw e;
      out.unread += 1;
    } finally {
      // Once, whatever happened after: those rows really were posted.
      out.repaired += repaired;
    }
  }

  /** The bank's balance read now against the sum of every listed row; the read is recorded (a record only: no later compare reads a snapshot). */
  private async read(source: ProjectionSource, accountId: string, ref: string, now: Date): Promise<{ bank: bigint; projected: bigint }> {
    const { db } = this.d;
    const figures = await source.figures(ref);
    if (figures.balance.currency !== 'USD' || (figures.available !== undefined && figures.available.currency !== 'USD')) throw new DomainError('VALIDATION_FAILED', 'Only USD figures are projected');
    await db.query(`insert into ledger.projection_balance (id, account_id, balance_minor, available_minor, currency, read_at) values ($1, $2, $3, $4, 'USD', $5)`, [uuidv7(now), accountId, figures.balance.minor, figures.available?.minor ?? null, now]);
    const sum = await db.query<{ s: string }>(`select coalesce(sum(case direction when 'credit' then amount_minor else -amount_minor end), 0)::text as s from ledger.projection_entry where account_id = $1`, [accountId]);
    return { bank: figures.balance.minor, projected: BigInt(sum.rows[0]!.s) };
  }
}
