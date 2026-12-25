// T-1346 (REQ-WAL-005, REQ-WAL-012, REQ-ADM-001): each step a closure owes after its commit is recorded once, in `ops.workflow_marker`
// (write-once, first writer wins), so a step that did not finish can be found and retried (T-1350's sweep) and one that did is never repeated.
//  - `account_closed`: written in the closure's locked transaction, with `status = 'closed'`: the durable record that the steps below are owed.
//  - `account_closed_sessions`, `account_closed_staff` (T-2121): written when every session of the member has ended, and when the staff membership
//    has ended and the token role has followed it.
//  - `account_closed_audited`: written with the `account.closed` audit row in ONE transaction (the pattern `ErasureService.eraseClosed` uses), so
//    the row exists exactly once however often this runs.
//  - `account_closed_grants`, `account_closed_revoked`, `account_closed_erased`: written when ending the assistants' grants (T-1865), the Apple
//    revoke and the erasure return.
// Values are ISO timestamps, never PII.
import { followStaffRole, inTx as inStaffTx, lockStaffPerson, removeStaffRow } from '../admin/institutions.ts';
import type { ApprovalService } from '../approvals/service.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import type { SocialTokenRevoker } from '../auth/social.ts';
import type { TokenService } from '../auth/tokens.ts';
import type { AuditService } from '../audit/service.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { ERASURE_FLAG, type ErasureService } from '../identity/erasure.ts';
import { StaffIdpLinks } from '../institutions/staff-idp-link.ts';
import { endGrantsFor } from '../oauth/grants.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';

export const CLOSED_MARKER = 'account_closed';
export const CLOSED_SESSIONS_MARKER = 'account_closed_sessions';
export const CLOSED_STAFF_MARKER = 'account_closed_staff';
export const CLOSED_AUDIT_MARKER = 'account_closed_audited';
export const CLOSED_GRANTS_MARKER = 'account_closed_grants';
export const CLOSED_REVOKE_MARKER = 'account_closed_revoked';
export const CLOSED_ERASE_MARKER = 'account_closed_erased';

const inTx = (tx: SqlClient): Database => ({ query: tx.query.bind(tx), transaction: async (fn) => fn(tx) });

/**
 * Writes the `account.closed` audit row once per member. ONE transaction: the `account_closed_audited` marker first (its primary-key insert
 * waits for a concurrent writer and then conflicts), then the audit entry, which takes the chain lock. Both stand or neither does. Lock order:
 * the marker row, then the audit chain lock; no path takes the chain lock and then this marker. False: already audited, nothing written.
 * `byWorker` (T-2014): the worker took the closing step of the member's Close; the actor stays the member, who asked for it.
 */
export async function recordClosedOnce(db: Database, audit: AuditService, a: { partyId: string; refunds: readonly string[]; recovered: boolean; byWorker?: boolean }, now: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (!(await putMarker(tx, { kind: CLOSED_AUDIT_MARKER, subjectId: a.partyId, value: now.toISOString() }))) return false;
    await audit.record({ actorId: a.partyId, actorRole: 'member', action: 'account.closed', subject: a.partyId, reason: a.byWorker ? 'the worker finished the closing that the member asked for (REQ-WAL-005)' : 'member closed the account (REQ-WAL-005)', payload: { refunds: [...a.refunds], ...(a.recovered ? { recovered: true } : {}) } }, now, inTx(tx));
    return true;
  });
}

/** What the sessions step and the staff step use. */
export interface AccessEndDeps {
  db: Database;
  identity: Pick<IdentityRepository, 'withTransaction' | 'findUser' | 'setUserRoles'>;
  tokens: Pick<TokenService, 'revokeAll'>;
  approvals: ApprovalService;
  audit: AuditService;
}

/**
 * Ends every session of the closed member, once (T-2121), under the lock of the user row, which a session issue and a refresh share: a token
 * issued before stops at its next use.
 */
export async function endSessionsOnce(d: AccessEndDeps, partyId: string, now: Date): Promise<void> {
  if ((await getMarker(d.db, CLOSED_SESSIONS_MARKER, partyId)) !== undefined) return;
  await d.identity.withTransaction(async (repo, sql) => {
    // By party id: an erased account has no phone to lock it by. In memory there is no client.
    await sql?.query('select 1 from identity.user_account where party_id = $1 for update', [partyId]);
    await d.tokens.revokeAll(partyId, 'account_closed', repo);
  });
  await putMarker(d.db, { kind: CLOSED_SESSIONS_MARKER, subjectId: partyId, value: now.toISOString() });
}

/**
 * Ends the closed member's staff membership, once (T-2121): the active staff row with the open grants for the person, the link to the
 * institution's sign-in and the audit lines, in ONE transaction under the person's staff lock; then the token role follows. A member with no
 * staff row takes the step and writes no entry. The link's key and row come before the person's lock, as a directory removal takes them.
 */
export async function endStaffOnce(d: AccessEndDeps, partyId: string, now: Date): Promise<void> {
  if ((await getMarker(d.db, CLOSED_STAFF_MARKER, partyId)) !== undefined) return;
  const by = { actorId: partyId, actorRole: 'member' };
  const reason = 'account closed';
  await d.db.transaction(async (tx) => {
    const unlinked = await new StaffIdpLinks(d).endParty(partyId, by, now, reason, tx);
    await lockStaffPerson(tx, partyId);
    const at = (await tx.query<{ institution_id: string }>('select institution_id from org.staff where party_id = $1', [partyId])).rows[0]?.institution_id;
    const removed = at ? await removeStaffRow(tx, d.approvals, at, partyId, now) : undefined;
    // The audit chain last.
    await unlinked?.();
    const entry = { ...by, subject: partyId, reason };
    if (removed?.row) {
      const was = { institutionId: at!, role: removed.row.role };
      await d.audit.record({ ...entry, action: 'institution.staff.remove', before: { ...was, active: true }, after: { ...was, active: false }, payload: was }, now, inStaffTx(tx));
    } else if (removed?.ended.length) await d.audit.record({ ...entry, action: 'institution.staff.grants_ended', payload: { institutionId: at!, grantIds: removed.ended } }, now, inStaffTx(tx));
  });
  await followStaffRole(d.db, d.identity, partyId);
  await putMarker(d.db, { kind: CLOSED_STAFF_MARKER, subjectId: partyId, value: now.toISOString() });
}

/** Ends the member's assistant grants, once (T-1865): skipped when its marker exists; the marker is written only when the statement returns. */
export async function endGrantsOnce(db: Database, partyId: string, now: Date): Promise<void> {
  if ((await getMarker(db, CLOSED_GRANTS_MARKER, partyId)) !== undefined) return;
  await endGrantsFor(db, partyId, now);
  await putMarker(db, { kind: CLOSED_GRANTS_MARKER, subjectId: partyId, value: now.toISOString() });
}

/** The Apple revoke, once: skipped when its marker exists; the marker is written only when the revoke returns. */
export async function revokeOnce(revoker: SocialTokenRevoker, db: Database, partyId: string, now: Date): Promise<void> {
  if ((await getMarker(db, CLOSED_REVOKE_MARKER, partyId)) !== undefined) return;
  await revoker.revokeForClosure(partyId, now);
  await putMarker(db, { kind: CLOSED_REVOKE_MARKER, subjectId: partyId, value: now.toISOString() });
}

/**
 * The erasure, once: skipped when its marker exists or the flag is off for the party (then no marker is written and the step stays owed until
 * the flag is on). `eraseClosed` returning false means `erased_at` was already set, which also ends the step.
 */
export async function eraseOnce(erasure: ErasureService | undefined, flags: FeatureFlags | undefined, db: Database, partyId: string, now: Date): Promise<void> {
  if (!erasure || !flags || !(await flags.isOn(ERASURE_FLAG, { partyId }))) return;
  if ((await getMarker(db, CLOSED_ERASE_MARKER, partyId)) !== undefined) return;
  await erasure.eraseClosed(partyId, now);
  await putMarker(db, { kind: CLOSED_ERASE_MARKER, subjectId: partyId, value: now.toISOString() });
}
