// T-1350 (REQ-WAL-005, REQ-ADM-001, REQ-AUTH-005): finishes every closure. T-1346 records each step a closure owes after its commit in a write-once
// `ops.workflow_marker` (`account_closed` with the commit, then `_sessions`, `_staff`, `_audited`, `_grants`, `_revoked`, `_erased` as each step returns). A step that did not return
// leaves no marker; this sweep finds those members and runs the missing steps through T-1346's own `*Once` helpers, so a step that has its marker is
// never repeated and the `account.closed` row is written once however often the sweep and the request path race.
//
//  - Backfill (first, until the write-once `account_closed_backfill` marker exists): closures made before T-1346 have no markers at all. One page per
//    run is marked in ONE transaction, `account_closed_audited` first (for the members that already have an `account.closed` row), then `account_closed`
//    for every member of the page, then the backfill marker when the page is short. A crash cannot leave a member with `account_closed` alone, which
//    would make the sweep write a second audit row. Nothing is written for the grants, the revoke or the erasure: all are idempotent, so the sweep just runs
//    them and marks them. The sessions and the staff steps (T-2121) are owed by every closure, whatever its date.
//    A closure made by an instance still on pre-T-1346 code AFTER the backfill marker exists is not marked: deploy T-1346 first.
//  - Sweep (every run): members with `account_closed` and a step missing, whose marker VALUE (the injected clock of the closure, or of the backfill)
//    is more than 5 minutes old, in `subject_id` order after the caller's cursor. The value is read, never `created_at` (the database clock, which
//    a test's fake clock does not move). Only `account_closed` rows are cast, and only a value shaped as a time (CASE inside a CTE), so no other kind
//    is ever cast whatever order the planner picks; a value that is not a time is never taken and counts as an error in the report.
//  - Cursor: each run starts after the last `subject_id` the previous run handled and wraps when a run returns fewer than `limit`, so members whose
//    step keeps failing are retried once per lap and never hold back the others.
//  - The erasure flag is decided per party, so SQL cannot filter by it. The selection names the erase marker only when the flag is on for anyone
//    (`isOn(ERASURE_FLAG)` with no party); `eraseOnce` then asks per party and skips a party whose flag is off, with no error. A member owed only the
//    erasure with the flag off for them is re-selected once per lap: the cost, bounded by the number of such members.
//  - The selection reads the marker table's primary key (`kind` prefix). It grows with the number of closures, which is accepted at this scale.
// Turning `phase1.accountErasure` on later erases every closed member the sweep reaches, earlier closures included.
import type { SocialTokenRevoker } from '../auth/social.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { ERASURE_FLAG, type ErasureService } from '../identity/erasure.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import { CLOSED_AUDIT_MARKER, CLOSED_ERASE_MARKER, CLOSED_GRANTS_MARKER, CLOSED_MARKER, CLOSED_REVOKE_MARKER, CLOSED_SESSIONS_MARKER, CLOSED_STAFF_MARKER, endGrantsOnce, endSessionsOnce, endStaffOnce, eraseOnce, recordClosedOnce, revokeOnce, type AccessEndDeps } from './closure-audit.ts';

/** The write-once marker (subject: the nil uuid) that says the one-off backfill is complete. */
export const CLOSED_BACKFILL_MARKER = 'account_closed_backfill';
export const BACKFILL_SUBJECT = '00000000-0000-0000-0000-000000000000';
/** A closure younger than this is left to its own request, which is still running its steps. */
export const MEND_MIN_AGE_MS = 5 * 60_000;

export interface MendDeps extends AccessEndDeps {
  revoker: Pick<SocialTokenRevoker, 'revokeForClosure'>;
  erasure?: ErasureService | undefined;
  flags?: FeatureFlags | undefined;
}

/** The job's cursor: the last `subject_id` handled; `undefined` starts a lap. Updated by `mendClosures`. */
export interface MendCursor {
  after: string | undefined;
}

export interface MendReport {
  marked: number;
  sessionsEnded: number;
  staffEnded: number;
  audited: number;
  grantsEnded: number;
  revoked: number;
  erased: number;
  errors: number;
}

const TIME_SHAPE = '^\\d{4}-\\d{2}-\\d{2}T';

async function backfillPage(deps: MendDeps, now: Date, limit: number): Promise<number> {
  const page = await deps.db.query<{ party_id: string }>(
    `select party_id from identity.user_account u where u.status = 'closed' and not exists (select 1 from ops.workflow_marker m where m.kind = $2 and m.subject_id = u.party_id) order by party_id limit $1`,
    [limit, CLOSED_MARKER],
  );
  const ids = page.rows.map((r) => r.party_id);
  const at = now.toISOString();
  await deps.db.transaction(async (tx) => {
    if (ids.length > 0) {
      const had = new Set((await tx.query<{ subject: string }>(`select subject from audit.entry where action = 'account.closed' and subject = any($1::text[])`, [ids])).rows.map((r) => r.subject));
      for (const id of ids) if (had.has(id)) await putMarker(tx, { kind: CLOSED_AUDIT_MARKER, subjectId: id, value: at });
      for (const id of ids) await putMarker(tx, { kind: CLOSED_MARKER, subjectId: id, value: at });
    }
    if (ids.length < limit) await putMarker(tx, { kind: CLOSED_BACKFILL_MARKER, subjectId: BACKFILL_SUBJECT, value: at });
  });
  return ids.length;
}

export async function mendClosures(deps: MendDeps, now: Date, limit: number, cursor: MendCursor = { after: undefined }): Promise<MendReport> {
  const report: MendReport = { marked: 0, sessionsEnded: 0, staffEnded: 0, audited: 0, grantsEnded: 0, revoked: 0, erased: 0, errors: 0 };
  if ((await getMarker(deps.db, CLOSED_BACKFILL_MARKER, BACKFILL_SUBJECT)) === undefined) report.marked = await backfillPage(deps, now, limit);

  const eraseOwed = Boolean(deps.erasure && deps.flags && (await deps.flags.isOn(ERASURE_FLAG)));
  const rows = (
    await deps.db.query<{ subject_id: string; timed: boolean }>(
      `with closed as (select subject_id, value from ops.workflow_marker where kind = $1 and seq = 0 and subject_id > $2::uuid),
            aged as (select subject_id, value ~ $3 as timed, case when value ~ $3 then value::timestamptz end as at from closed)
       select a.subject_id, a.timed from aged a
        where (not a.timed or a.at < $4::timestamptz - make_interval(secs => $5::int))
          and (not exists (select 1 from ops.workflow_marker m where m.kind = $6 and m.subject_id = a.subject_id)
            or not exists (select 1 from ops.workflow_marker m where m.kind = $7 and m.subject_id = a.subject_id)
            or ($8::boolean and not exists (select 1 from ops.workflow_marker m where m.kind = $9 and m.subject_id = a.subject_id))
            or not exists (select 1 from ops.workflow_marker m where m.kind = $11 and m.subject_id = a.subject_id)
            or not exists (select 1 from ops.workflow_marker m where m.kind = $12 and m.subject_id = a.subject_id)
            or not exists (select 1 from ops.workflow_marker m where m.kind = $13 and m.subject_id = a.subject_id))
        order by a.subject_id limit $10`,
      [CLOSED_MARKER, cursor.after ?? BACKFILL_SUBJECT, TIME_SHAPE, now.toISOString(), MEND_MIN_AGE_MS / 1000, CLOSED_AUDIT_MARKER, CLOSED_REVOKE_MARKER, eraseOwed, CLOSED_ERASE_MARKER, limit, CLOSED_GRANTS_MARKER, CLOSED_SESSIONS_MARKER, CLOSED_STAFF_MARKER],
    )
  ).rows;

  for (const row of rows) {
    const partyId = row.subject_id;
    if (!row.timed) {
      report.errors += 1;
      continue;
    }
    try {
      if ((await getMarker(deps.db, CLOSED_SESSIONS_MARKER, partyId)) === undefined) {
        await endSessionsOnce(deps, partyId, now);
        report.sessionsEnded += 1;
      }
      if ((await getMarker(deps.db, CLOSED_STAFF_MARKER, partyId)) === undefined) {
        await endStaffOnce(deps, partyId, now);
        report.staffEnded += 1;
      }
      if ((await getMarker(deps.db, CLOSED_AUDIT_MARKER, partyId)) === undefined) {
        const refunds = (await deps.db.query<{ id: string }>(`select id from ops.transfer where kind = 'refund' and idempotency_key like $1 and state = 'settled' order by created_at, id`, [`closure:${partyId}:%`])).rows.map((r) => r.id);
        if (await recordClosedOnce(deps.db, deps.audit, { partyId, refunds, recovered: true }, now)) report.audited += 1;
      }
      if ((await getMarker(deps.db, CLOSED_GRANTS_MARKER, partyId)) === undefined) {
        await endGrantsOnce(deps.db, partyId, now);
        report.grantsEnded += 1;
      }
      if ((await getMarker(deps.db, CLOSED_REVOKE_MARKER, partyId)) === undefined) {
        await revokeOnce(deps.revoker as SocialTokenRevoker, deps.db, partyId, now);
        report.revoked += 1;
      }
      if ((await getMarker(deps.db, CLOSED_ERASE_MARKER, partyId)) === undefined) {
        await eraseOnce(deps.erasure, deps.flags, deps.db, partyId, now);
        if ((await getMarker(deps.db, CLOSED_ERASE_MARKER, partyId)) !== undefined) report.erased += 1;
      }
    } catch {
      report.errors += 1;
    }
  }
  // A full page may have more behind it: continue after its last member. A short page ends the lap.
  cursor.after = rows.length >= limit ? rows[rows.length - 1]?.subject_id : undefined;
  return report;
}
