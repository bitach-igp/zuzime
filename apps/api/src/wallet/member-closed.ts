// T-1336 (REQ-WAL-012): "is this member closed" for the per-diem starts, in its own module because `closure.ts` imports the per-diem modules and
// they must not import it back. `noneClosed` is the locked read (`for share` on the user rows, held until the caller's transaction ends) that
// orders a bank call against T-1335's closure, which takes `for update` on the same row; `anyClosed` is the same read with no lock, an early exit only.
import type { SqlClient } from '../db.ts';
import type { DisplayNameService } from '../me/display-name.ts';

/** The refusal's one spelling: the transfer's `failureCode`, the leg's and the credit's `reason`, on the first call and on every replay. */
export const MEMBER_CLOSED = 'MEMBER_CLOSED';

/** True when no row of `partyIds` is `closed`. Rows are locked `for share`, in party order, until `tx` ends. A party with no user row is not closed. */
export async function noneClosed(tx: SqlClient, partyIds: string[]): Promise<boolean> {
  const r = await tx.query<{ status: string }>(`select status::text as status from identity.user_account where party_id = any($1::uuid[]) order by party_id for share`, [partyIds]);
  return r.rows.every((x) => x.status !== 'closed');
}

/** The plain, lock-free read: true when any of `partyIds` is `closed`. */
export async function anyClosed(db: Pick<SqlClient, 'query'>, partyIds: string[]): Promise<boolean> {
  const r = await db.query<{ status: string }>(`select status::text as status from identity.user_account where party_id = any($1::uuid[])`, [partyIds]);
  return r.rows.some((x) => x.status === 'closed');
}

/**
 * T-1737, T-2058: the set names of these people, as another member may read them: one read of the account statuses, then one of the names. A
 * closed account is not named; a party with no user row is not closed. If either read fails nobody is named, and nothing is thrown.
 */
export async function namesUnlessClosed(db: Pick<SqlClient, 'query'>, displayNames: Pick<DisplayNameService, 'getMany'>, partyIds: readonly string[]): ReturnType<DisplayNameService['getMany']> {
  const none: Awaited<ReturnType<DisplayNameService['getMany']>> = new Map();
  if (partyIds.length === 0) return none;
  try {
    const r = await db.query<{ party_id: string }>(`select party_id::text as party_id from identity.user_account where party_id = any($1::uuid[]) and status::text = 'closed'`, [partyIds]);
    const closed = new Set(r.rows.map((x) => x.party_id));
    return await displayNames.getMany(partyIds.filter((id) => !closed.has(id)));
  } catch {
    return none;
  }
}
