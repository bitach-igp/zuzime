// ProjectionCardService (T-1446, T-1459, REQ-CRD-005, REQ-LED-003; ADR-019 decision 2 part 2): a card's authorizations as insert-only status rows of the
// projection (migrations 0051, 0052), read through MemberCardPort.authorizations (T-1445), behind `ledger.projection` AND `ledger.projection.cardAuthorizations`.
//
// - An authorization is NEVER an entry, a journal or a balance: this file writes only ledger.projection_authorization and its ops.external_ref key. The bank's
//   `available` already reflects holds, and the reconciliation compare uses posted rows only.
// - One row per CHANGE (T-1459). An authorization has an id of ours, `authorization_id`, shared by all its rows; the bank's id is only in ops.external_ref
//   (entity_type `projection_authorization_group`, external_id `<cardRef>|<authorizationRef>`). Each row has the next `seq` (1, 2, 3...): a read whose status and
//   amount equal the newest row's is no row, a different one is `seq + 1`, so an amount that goes 100, 150, 100 is three rows in order. Crowded gives no change id
//   or update time (api-inventory: id, accountId, cardId, amount, status, declineReason, recurring, createdAt, merchant), so the counter is ours. The unique
//   (authorization_id, seq) makes two readers of one change one row; a read that began before the newest row was observed (it began before the newest row's `observed_at`) adds nothing,
//   so a slow reader never puts an older state back on top. Each observation is its own transaction.
// - The merchant's name and location and the decline reason are not returned by the port and so cannot be stored. Nothing here logs.
// - `isMemberCardPort` does not include `authorizations` (T-1445), so this file checks `typeof port.authorizations === 'function'` itself.
// Open owner questions (card timing, card features) decide WHEN the flag turns on and what a later read shows, not what is stored here.
import { DomainError, uuidv7 } from '@zuz/domain';
import { isMemberCardPort, MEMBER_CARD_DOMAIN_CODE, MemberCardError, type MemberCardAuthorization, type MemberCardPort } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { PERDIEM_CARD_REF } from '../cards/per-diem-card.ts';
import { openCase } from '../ops/cases.ts';
import { entityOf, linkRef, refOf } from '../ops/external-ref.ts';
import { PROJECTION_FLAG } from './projection.ts';

/** Opened when a listing (a hint's or the sweep's) is refused as invalid (a bad currency, a row outside the window): ids and instants only. */
export const PROJECTION_AUTHORIZATION_REJECTED_CASE = 'projection_authorization_rejected';
/**
 * Opened (T-1464) when one slice of one card has failed this many sweep runs in a row (one day at the 6-hour cycle): ids and instants only (accountId, gridStart, runs).
 * K = 4, the 10-slice outage minimum and the one-half fraction are proposals; the owner may change them in review.
 */
export const PROJECTION_AUTHORIZATION_UNAVAILABLE_CASE = 'projection_authorization_unavailable';
export const SLICE_STREAK_CASE_AT = 4;
/** A run that read at least this many slices, across all its cards, and in which at least `SWEEP_OUTAGE_FRACTION` failed, is an outage (the provider alarm covers it): it records nothing. */
export const SWEEP_OUTAGE_MIN_SLICES = 10;
export const SWEEP_OUTAGE_FRACTION = 0.5;
export const PROJECTION_CARD_FLAG = 'ledger.projection.cardAuthorizations';
/** The `ops.external_ref` entity of an authorization: `entity_id` is our `authorization_id`, `external_id` is `<cardRef>|<authorizationRef>`. */
export const PROJECTION_AUTHORIZATION_GROUP_REF = 'projection_authorization_group';
/** A hint re-lists this far back: the bank shows an authorization a few seconds after it is made (the same overlap as T-1439). */
export const AUTHORIZATION_HINT_MS = 15 * 60_000;
/**
 * The sweep (T-1459) re-lists a card's last N = 31 days, the one age bound the projection already uses (T-1439's and T-1446's hints skip anything older:
 * `PROJECTION_CATCH_UP_MS`, pinned equal in the tests). The port lists by CREATION time only, so only a sweep sees a capture, cancel or increase made
 * days after the authorization. An authorization still `authorized` after 31 days is not followed again: neither the port nor the inventory gives a
 * longer rule, card networks normally release or settle a hold well inside a month (UNCONFIRMED for Crowded's cards), and a wider window is a wider
 * request to a vendor that may refuse it. Longer is a card of its own, decided with the owner's answer on card timing.
 */
export const AUTHORIZATION_SWEEP_MS = 31 * 24 * 60 * 60_000;
/** The sweep asks the port for slices of at most this long, on a fixed grid, so no request is wide and a slice's case key is stable between runs. */
export const AUTHORIZATION_SWEEP_SLICE_MS = 7 * 24 * 60 * 60_000;

export interface ProjectionCardServiceDeps {
  db: Database;
  flags: FeatureFlags;
  /** The card binding as the registry gave it, or none. Checked on every call: it must pass `isMemberCardPort` AND have `authorizations`. */
  port: unknown;
  /** The ops.external_ref provider of the card binding (the provider of `perdiem_card`). */
  provider: string;
  /**
   * The wall clock, read just BEFORE each port read starts: that instant is the row's `observed_at` and the stale-read guard's reference (a read that
   * began before the newest row was observed adds nothing). Absent: the call's `now`, which is only as good as the caller's.
   */
  clock?: () => Date;
}

export interface IngestCardInput {
  accountId: string;
  cardRef: string;
  from: Date;
  to: Date;
  now: Date;
}

export interface IngestCardResult {
  /** Rows posted by this call (one per change). */
  posted: number;
  /** Authorizations the listing held (changed or not). */
  seen: number;
}

export interface SweepCardInput {
  accountId: string;
  cardRef: string;
  now: Date;
}

export interface SweepCardResult extends IngestCardResult {
  /** Slices the listing refused as invalid: one case each (ids and instants only), the other slices were still read. */
  rejected: number;
  /** Slices the provider failed (a 503, or a malformed row, which the adapter reports as the same): counted, the other slices were still read, the next sweep tries again. */
  unavailable: number;
  /** Slices this sweep read or tried to read (T-1464). */
  slices: number;
  /** The `gridStart` of each slice counted in `unavailable` (T-1464), oldest first: the sweep job records them when its run ends. */
  failedGridStarts: Date[];
}

/** One card's part of a sweep run, as `recordSweepRun` takes it. */
export interface SweepRunCard {
  accountId: string;
  failedGridStarts: Date[];
}

/** The slices a sweep at `now` reads: `[now - 31 days, now)` cut on a fixed 7-day grid, oldest first. `gridStart` is the slice's stable name. */
export function sweepSlices(now: Date): { from: Date; to: Date; gridStart: Date }[] {
  const lo = now.getTime() - AUTHORIZATION_SWEEP_MS;
  const out: { from: Date; to: Date; gridStart: Date }[] = [];
  for (let g = Math.floor(lo / AUTHORIZATION_SWEEP_SLICE_MS) * AUTHORIZATION_SWEEP_SLICE_MS; g < now.getTime(); g += AUTHORIZATION_SWEEP_SLICE_MS) {
    out.push({ from: new Date(Math.max(g, lo)), to: new Date(Math.min(g + AUTHORIZATION_SWEEP_SLICE_MS, now.getTime())), gridStart: new Date(g) });
  }
  return out;
}

const FAILED = 'The card authorizations could not be read';
const MCC = /^[0-9]{4}$/;

export class ProjectionCardService {
  private readonly d: ProjectionCardServiceDeps;
  constructor(deps: ProjectionCardServiceDeps) {
    this.d = deps;
  }

  /** Posts the authorizations of one card with `from <= createdAt < to`. Rows posted stay if the read fails part-way. */
  async ingestCardWindow(i: IngestCardInput): Promise<IngestCardResult> {
    if (!(await this.d.flags.isOn(PROJECTION_FLAG)) || !(await this.d.flags.isOn(PROJECTION_CARD_FLAG))) throw new DomainError('FEATURE_OFF', 'Card authorizations are not enabled');
    const port = this.d.port;
    if (!isMemberCardPort(port) || typeof (port as Partial<MemberCardPort>).authorizations !== 'function') throw new DomainError('FEATURE_OFF', 'Card authorizations are not available');
    const account = (await this.d.db.query<{ subject_id: string; currency: string }>(`select subject_id, currency::text as currency from ledger.projection_account where id = $1 and kind = 'per_diem'`, [i.accountId])).rows[0];
    if (!account || (await refOf(this.d.db, PERDIEM_CARD_REF, account.subject_id, this.d.provider)) !== i.cardRef) throw new DomainError('NOT_FOUND', 'The card is not known');
    if (account.currency !== 'USD') throw new DomainError('VALIDATION_FAILED', 'Only USD accounts are projected');
    if (!(i.from.getTime() < i.to.getTime()) || i.to.getTime() > i.now.getTime()) throw new DomainError('VALIDATION_FAILED', 'The window is empty or ends in the future');

    const out: IngestCardResult = { posted: 0, seen: 0 };
    // The instant this read begins, taken before the port is asked: a state the bank shows is at least as new as this, never older.
    const readAt = this.d.clock ? this.d.clock() : i.now;
    try {
      for await (const a of port.authorizations({ cardRef: i.cardRef, from: i.from.toISOString(), to: i.to.toISOString() })) {
        const created = new Date(a.createdAt);
        if (a.amount.currency !== 'USD' || typeof a.amount.minor !== 'bigint' || a.amount.minor < 0n) throw new DomainError('VALIDATION_FAILED', 'An authorization amount must be USD and not negative');
        if (a.authorizationRef === '' || a.authorizationRef.includes('|') || Number.isNaN(created.getTime())) throw new DomainError('VALIDATION_FAILED', 'An authorization has a shape the projection cannot key');
        // A row outside [from, to) means the port broke its contract: refused, not posted.
        if (created.getTime() < i.from.getTime() || created.getTime() >= i.to.getTime()) throw new DomainError('VALIDATION_FAILED', 'A listed authorization is outside the window');
        const posted = await this.observe(i, a, created, readAt);
        out.seen += 1;
        if (posted) out.posted += 1;
      }
    } catch (e) {
      if (e instanceof MemberCardError) throw new DomainError(MEMBER_CARD_DOMAIN_CODE[e.code], FAILED);
      throw e;
    }
    return out;
  }

  /**
   * One authorization as the bank shows it now: a row if its status or amount differs from the newest row's, none if it equals it (or if the newest row was
   * observed after this read began, `readAt`). In one transaction: the group (the bank's id to our id, `on conflict do nothing`), the newest row, then `seq + 1` with
   * `on conflict (authorization_id, seq) do nothing`, so a racing reader that lost writes nothing and the next listing sees the change.
   */
  private async observe(i: IngestCardInput, a: MemberCardAuthorization, created: Date, readAt: Date): Promise<boolean> {
    return this.d.db.transaction(async (tx) => {
      const external = `${i.cardRef}|${a.authorizationRef}`;
      let group = await entityOf(tx, PROJECTION_AUTHORIZATION_GROUP_REF, this.d.provider, external);
      if (group === undefined) {
        const fresh = uuidv7(i.now);
        group = (await linkRef(tx, { entityType: PROJECTION_AUTHORIZATION_GROUP_REF, entityId: fresh, provider: this.d.provider, externalId: external })) ? fresh : await entityOf(tx, PROJECTION_AUTHORIZATION_GROUP_REF, this.d.provider, external);
        if (group === undefined) return false;
      }
      const newest = (await tx.query<{ seq: number; status: string; amount_minor: string | bigint; observed_at: Date | string }>(`select seq, status, amount_minor, observed_at from ledger.projection_authorization where authorization_id = $1 order by seq desc limit 1`, [group])).rows[0];
      if (newest && ((newest.status === a.status && BigInt(newest.amount_minor) === a.amount.minor) || new Date(newest.observed_at).getTime() > readAt.getTime())) return false;
      const r = await tx.query(
        `insert into ledger.projection_authorization (id, account_id, status, amount_minor, currency, mcc, observed_at, bank_created_at, authorization_id, seq) values ($1, $2, $3, $4, 'USD', $5, $6, $7, $8, $9)
         on conflict (authorization_id, seq) do nothing`,
        [uuidv7(i.now), i.accountId, a.status, a.amount.minor, a.mcc !== undefined && MCC.test(a.mcc) ? a.mcc : null, readAt, created, group, (newest?.seq ?? 0) + 1],
      );
      return r.rowCount > 0;
    });
  }

  /**
   * The sweep (T-1459): the card's last 31 days in 7-day slices, oldest first, each through `ingestCardWindow`. A slice refused as invalid (VALIDATION_FAILED) is
   * bounded like the hint's: one `projection_authorization_rejected` case per account and slice (ids and instants only; the slice is named by its grid start, so
   * a bad slice is one case however many runs meet it), and the other slices are still read. A slice the provider fails (PROVIDER_UNAVAILABLE) is counted and the loop goes on. Any other throw (FEATURE_OFF, NOT_FOUND) is
   * the caller's; rows posted by earlier slices stay. It writes no failure record itself: the failed slices come back in `failedGridStarts` and the job hands a whole run to `recordSweepRun`.
   */
  async sweepCard(i: SweepCardInput): Promise<SweepCardResult> {
    const out: SweepCardResult = { posted: 0, seen: 0, rejected: 0, unavailable: 0, slices: 0, failedGridStarts: [] };
    for (const slice of sweepSlices(i.now)) {
      out.slices += 1;
      try {
        const r = await this.ingestCardWindow({ accountId: i.accountId, cardRef: i.cardRef, from: slice.from, to: slice.to, now: i.now });
        out.posted += r.posted;
        out.seen += r.seen;
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        // The real adapter reports a malformed row as PROVIDER_UNAVAILABLE for the whole slice: one bad row must not silence the card's other slices for 31 days.
        if (e.code === 'PROVIDER_UNAVAILABLE') {
          out.unavailable += 1;
          out.failedGridStarts.push(slice.gridStart);
          continue;
        }
        if (e.code !== 'VALIDATION_FAILED') throw e;
        out.rejected += 1;
        await openCase(this.d.db, {
          kind: PROJECTION_AUTHORIZATION_REJECTED_CASE,
          dedupeKey: `projection-authorization-sweep:${i.accountId}:${slice.gridStart.toISOString()}`,
          severity: 'medium',
          payload: { accountId: i.accountId, from: slice.from.toISOString(), to: slice.to.toISOString() },
          now: i.now,
        });
      }
    }
    return out;
  }

  /**
   * The end of a sweep run (T-1464): `cards` are the cards that finished (one that threw is not here) and `now` is the run's `now`. Nothing is written while a run is going, so a
   * run that is an outage (see SWEEP_OUTAGE_*, counted over every card of the run) writes NOTHING: it neither counts toward a streak nor ends one, and the provider alarm covers it.
   * Otherwise, in one transaction: a failure row for each failed slice, a success row for each slice read this run whose latest row is a failure (that ends its streak: growth is bounded by
   * failures), and, for a slice whose streak is now at least K, `projection_authorization_unavailable` (the key holds the streak's first failed run, so a resolved case does not reopen while
   * the streak goes on, and a new streak opens a new case). The streak's history comes from ONE query for the whole run. Returns whether the run was an outage.
   */
  async recordSweepRun(cards: readonly SweepRunCard[], now: Date): Promise<{ outage: boolean }> {
    const grid = sweepSlices(now);
    const read = cards.length * grid.length;
    const failed = cards.reduce((n, c) => n + c.failedGridStarts.length, 0);
    if (read >= SWEEP_OUTAGE_MIN_SLICES && failed >= read * SWEEP_OUTAGE_FRACTION) return { outage: true };
    if (cards.length === 0 || grid.length === 0) return { outage: false };
    const history = (
      await this.d.db.query<{ account_id: string; grid_start: Date | string; run_at: Date | string; ok: boolean }>(
        `select account_id, grid_start, run_at, ok from ops.projection_slice_failure where account_id = any($1::uuid[]) and grid_start >= $2 order by account_id, grid_start, run_at, id`,
        [cards.map((c) => c.accountId), grid[0]!.gridStart],
      )
    ).rows;
    const byKey = new Map<string, { runAt: Date; ok: boolean }[]>();
    for (const h of history) {
      const k = `${h.account_id}|${new Date(h.grid_start).getTime()}`;
      byKey.set(k, [...(byKey.get(k) ?? []), { runAt: new Date(h.run_at), ok: h.ok }]);
    }
    await this.d.db.transaction(async (tx) => {
      const insert = (accountId: string, gridStart: Date, ok: boolean) =>
        tx.query(`insert into ops.projection_slice_failure (id, account_id, grid_start, run_at, ok) values ($1, $2, $3, $4, $5)`, [uuidv7(now), accountId, gridStart, now, ok]);
      for (const c of cards) {
        const failedAt = new Set(c.failedGridStarts.map((g) => g.getTime()));
        for (const slice of grid) {
          const rows = byKey.get(`${c.accountId}|${slice.gridStart.getTime()}`) ?? [];
          if (!failedAt.has(slice.gridStart.getTime())) {
            if (rows.length > 0 && !rows[rows.length - 1]!.ok) await insert(c.accountId, slice.gridStart, true);
            continue;
          }
          // The streak: the failures since the latest success, and this run's.
          const lastOk = rows.map((r) => r.ok).lastIndexOf(true);
          const streak = rows.slice(lastOk + 1);
          await insert(c.accountId, slice.gridStart, false);
          if (streak.length + 1 >= SLICE_STREAK_CASE_AT) {
            await openCase(tx, {
              kind: PROJECTION_AUTHORIZATION_UNAVAILABLE_CASE,
              dedupeKey: `projection-authorization-unavailable:${c.accountId}:${slice.gridStart.toISOString()}:${(streak[0]?.runAt ?? now).toISOString()}`,
              severity: 'medium',
              payload: { accountId: c.accountId, gridStart: slice.gridStart.toISOString(), runs: streak.length + 1 },
              now,
            });
          }
        }
      }
    });
    return { outage: false };
  }
}

/**
 * The `authorization` handler of the Crowded webhook: the per-diem account that holds this card ref (`perdiem_card` under the card provider,
 * then the projection account of that enrolment), and `[receivedAt - 15 minutes, now)` re-listed. The window starts at the event's own arrival, not at
 * the processing time, so a hint that failed (a 503) and is replayed an hour later still lists the authorization it was about. No stored card ref or no
 * projection account: nothing. A provider or database throw is the caller's: the row stays unprocessed for the replay job. A VALIDATION_FAILED is
 * the listing's own fault and would fail the same way on every replay, so it is bounded: one case per account and window (ids and instants only)
 * and the event is done.
 */
export function authorizationHint(db: Database, service: ProjectionCardService, provider: string): (cardRef: string, now: Date, receivedAt: Date) => Promise<void> {
  return async (cardRef, now, receivedAt) => {
    const enrolment = await entityOf(db, PERDIEM_CARD_REF, provider, cardRef);
    if (enrolment === undefined) return;
    const account = (await db.query<{ id: string }>(`select id from ledger.projection_account where kind = 'per_diem' and subject_id = $1 and currency = 'USD'`, [enrolment])).rows[0];
    if (!account) return;
    const from = new Date(receivedAt.getTime() - AUTHORIZATION_HINT_MS);
    if (from.getTime() >= now.getTime()) return;
    try {
      await service.ingestCardWindow({ accountId: account.id, cardRef, from, to: now, now });
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      // A flag turned off between the check and the call: dropped like any other hint while the projection is off.
      if (e.code === 'FEATURE_OFF') return;
      if (e.code !== 'VALIDATION_FAILED') throw e;
      await openCase(db, {
        kind: PROJECTION_AUTHORIZATION_REJECTED_CASE,
        dedupeKey: `projection-authorization:${account.id}:${from.toISOString()}`,
        severity: 'medium',
        payload: { accountId: account.id, from: from.toISOString(), to: now.toISOString() },
        now,
      });
    }
  };
}
