// T-1346 (REQ-WAL-005, REQ-WAL-012, REQ-ADM-001): each step a closure owes after its commit is recorded once, in `ops.workflow_marker`
// (write-once, first writer wins), so a step that did not finish can be found and retried (T-1350's sweep) and one that did is never repeated.
//  - `account_closed`: written in the closure's locked transaction, with `status = 'closed'`: the durable record that the four steps below are owed.
//  - `account_closed_audited`: written with the `account.closed` audit row in ONE transaction (the pattern `ErasureService.eraseClosed` uses), so
//    the row exists exactly once however often this runs.
//  - `account_closed_grants`, `account_closed_revoked`, `account_closed_erased`: written when ending the assistants' grants (T-1865), the Apple
//    revoke and the erasure return.
// Values are ISO timestamps, never PII.
import type { SocialTokenRevoker } from '../auth/social.ts';
import type { AuditService } from '../audit/service.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { ERASURE_FLAG, type ErasureService } from '../identity/erasure.ts';
import { endGrantsFor } from '../oauth/grants.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';

export const CLOSED_MARKER = 'account_closed';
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
