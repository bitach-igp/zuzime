// The SQL over identity.staff_* (T-1508, ADR-020). The e-mail is sealed and blind-indexed, never read back except for one account by id;
// session secrets and invite codes arrive here already hashed. A transaction hands the same class a client bound to it.
import { uuidv7 } from '@zuz/domain';
import type { PasskeyCredential } from '@zuz/ports';
import type { PiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';

export type StaffInviteKind = 'founding' | 'invite' | 'reenrolment';
export interface LiveInvite {
  id: string;
  staffId: string;
  kind: StaffInviteKind;
  displayName: string;
}
export interface StaffSessionRow {
  sessionId: string;
  staffId: string;
  displayName: string;
  expiresAt: Date;
  lastSeenAt: Date;
  revokedAt: Date | null;
  status: string;
}

export type StaffCeremonyKind = 'staff_registration' | 'staff_authentication' | 'staff_step_up';
export interface StaffPasskeyRow extends PasskeyCredential {
  staffId: string;
  revoked: boolean;
  displayName: string;
  status: string;
}

/** A founding invite the worker has not yet alerted (T-1503): ids and the display name only, never the code hash or the address. */
export interface UnannouncedFoundingInvite {
  id: string;
  displayName: string;
  issuedAt: Date;
  expiresAt: Date;
}

/**
 * The oldest founding invites with `announced_at` null, at most `limit`, locked `for update of i skip locked`: two workers sweeping at once
 * never hold the same row, and the lock lasts until the caller's transaction ends, so the mail and `markFoundingAnnounced` are one claim.
 * Whatever the invite's state (live, consumed, revoked, expired), the issuance happened and is still alerted.
 */
export async function claimUnannouncedFoundingInvites(tx: SqlClient, limit = 50): Promise<UnannouncedFoundingInvite[]> {
  const r = await tx.query<{ id: string; display_name: string; issued_at: Date | string; expires_at: Date | string }>(
    `select i.id, a.display_name, i.issued_at, i.expires_at from identity.staff_invite i join identity.staff_account a on a.id = i.staff_id
      where i.kind = 'founding' and i.announced_at is null order by i.issued_at, i.id limit $1 for update of i skip locked`,
    [limit],
  );
  return r.rows.map((x) => ({ id: x.id, displayName: x.display_name, issuedAt: new Date(x.issued_at), expiresAt: new Date(x.expires_at) }));
}

/** Sets `announced_at` once; false when it was already set (another run got there first). */
export async function markFoundingAnnounced(tx: SqlClient, inviteId: string, now: Date): Promise<boolean> {
  const r = await tx.query(`update identity.staff_invite set announced_at = $2 where id = $1 and kind = 'founding' and announced_at is null returning id`, [inviteId, now]);
  return r.rowCount > 0;
}

const EMAIL_SEALED = 'identity.staff_account.email_sealed';
const EMAIL_INDEX = 'identity.staff_account.email_index';
/** A caller's transaction as a Database, so an audit write joins it. */
const inTx = (tx: SqlClient): Database => ({ query: tx.query.bind(tx), transaction: async (fn) => fn(tx) });

export class StaffRepository {
  readonly db: Database;
  private readonly pii: PiiCipher;
  constructor(db: Database, pii: PiiCipher) {
    this.db = db;
    this.pii = pii;
  }

  /** Runs `fn` in one transaction; its repository and `db` (for the audit write) are bound to it. */
  transaction<T>(fn: (tx: StaffRepository) => Promise<T>): Promise<T> {
    return this.db.transaction((tx) => fn(new StaffRepository(inTx(tx), this.pii)));
  }

  async createAccount(i: { displayName: string; email: string; status: string; createdVia: 'founding' | 'invite'; now: Date }): Promise<string> {
    const email = i.email.trim().toLowerCase();
    const id = uuidv7(i.now);
    await this.db.query(
      `insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at) values ($1, $2, $3, $4, $5, $6, $7, $7)`,
      [id, i.displayName, this.pii.seal(email, EMAIL_SEALED), this.pii.index(email, EMAIL_INDEX), i.status, i.createdVia, i.now],
    );
    return id;
  }

  /** The non-removed account for an address, by blind index (the bootstrap's founding window, T-1486). */
  async findAccountByEmail(email: string): Promise<{ id: string; status: string; createdVia: string } | undefined> {
    const r = await this.db.query<{ id: string; status: string; created_via: string }>(`select id, status, created_via from identity.staff_account where email_index = $1 and status <> 'removed'`, [this.pii.index(email.trim().toLowerCase(), EMAIL_INDEX)]);
    const x = r.rows[0];
    return x && { id: x.id, status: x.status, createdVia: x.created_via };
  }

  /** A live role grant; a founding admin's has no approval (the table's check ties that to the invite kind elsewhere). */
  async grantRole(i: { staffId: string; role: string; now: Date; approvalId?: string }): Promise<void> {
    await this.db.query(`insert into identity.staff_role (id, staff_id, role, granted_at, approval_id) values ($1, $2, $3, $4, $5)`, [uuidv7(i.now), i.staffId, i.role, i.now, i.approvalId ?? null]);
  }

  /** Revokes the account's own unconsumed founding invites, so a re-issued code replaces the lost one. */
  async revokeFoundingInvitesOf(staffId: string, now: Date): Promise<number> {
    const r = await this.db.query(`update identity.staff_invite set revoked_at = $2 where staff_id = $1 and kind = 'founding' and consumed_at is null and revoked_at is null returning id`, [staffId, now]);
    return r.rowCount;
  }

  /** True when the account has a live non-founding invite or an open `zuz_staff_change` approval (subject `zuz_staff:<staffId>:<changeId>`). */
  async hasPendingInviteOrChange(staffId: string, now: Date): Promise<boolean> {
    const r = await this.db.query(
      `select 1 from identity.staff_invite where staff_id = $1 and kind <> 'founding' and consumed_at is null and revoked_at is null and expires_at > $2
       union all select 1 from ops.approval_request where kind = 'zuz_staff_change' and status in ('pending','awaiting_second_approval') and subject like $3`,
      [staffId, now, `zuz_staff:${staffId}:%`],
    );
    return r.rowCount > 0;
  }

  /** The one place an e-mail is opened: the caller asked for this account by id. */
  async emailOf(staffId: string): Promise<string | undefined> {
    const r = await this.db.query<{ email_sealed: Uint8Array }>(`select email_sealed from identity.staff_account where id = $1`, [staffId]);
    return r.rows[0] && this.pii.open(r.rows[0].email_sealed, EMAIL_SEALED);
  }

  async createInvite(i: { staffId: string; kind: StaffInviteKind; codeHash: string; issuedAt: Date; expiresAt: Date; approvalId?: string }): Promise<string> {
    const id = uuidv7(i.issuedAt);
    const approval = i.kind === 'founding' ? null : (i.approvalId ?? null);
    await this.db.query(`insert into identity.staff_invite (id, staff_id, kind, code_hash, approval_id, issued_at, expires_at) values ($1, $2, $3, $4, $5, $6, $7)`, [id, i.staffId, i.kind, i.codeHash, approval, i.issuedAt, i.expiresAt]);
    return id;
  }

  /** An invite not consumed, not revoked and not expired, for an account in the state its kind needs; `lock` takes the invite row `for update`. */
  async findLiveInvite(codeHash: string, now: Date, lock = false): Promise<LiveInvite | undefined> {
    const r = await this.db.query<{ id: string; staff_id: string; kind: StaffInviteKind; display_name: string }>(
      `select i.id, i.staff_id, i.kind, a.display_name from identity.staff_invite i join identity.staff_account a on a.id = i.staff_id
       where i.code_hash = $1 and i.consumed_at is null and i.revoked_at is null and i.expires_at > $2
         and a.status = case i.kind when 'reenrolment' then 'active' else 'invited' end ${lock ? 'for update of i' : ''}`,
      [codeHash, now],
    );
    const row = r.rows[0];
    return row && { id: row.id, staffId: row.staff_id, kind: row.kind, displayName: row.display_name };
  }

  /** `staffId` is '' for a discoverable sign-in, where nobody is known yet. */
  async saveCeremony(i: { kind: StaffCeremonyKind; key: string; staffId: string; options: unknown; now: Date; staleBefore: Date }): Promise<void> {
    await this.db.query(`delete from identity.passkey_ceremony where kind = $2 and issued_at < $1`, [i.staleBefore, i.kind]);
    await this.db.query(
      `insert into identity.passkey_ceremony (ceremony_id, kind, session_id, party_id, options, issued_at) values ($1, $6, $2, $3, $4::jsonb, $5)
       on conflict (kind, session_id) do update set ceremony_id = excluded.ceremony_id, party_id = excluded.party_id, options = excluded.options, issued_at = excluded.issued_at, consumed_at = null`,
      [uuidv7(i.now), i.key, i.staffId, JSON.stringify(i.options), i.now, i.kind],
    );
  }

  /** One statement: of two callers taking the same ceremony, exactly one gets the row. */
  async takeCeremony(kind: StaffCeremonyKind, key: string, now: Date): Promise<{ options: unknown; staffId: string; issuedAt: Date } | undefined> {
    const r = await this.db.query<{ options: unknown; party_id: string; issued_at: Date }>(
      `update identity.passkey_ceremony set consumed_at = $2 where kind = $3 and session_id = $1 and consumed_at is null returning options, party_id, issued_at`,
      [key, now, kind],
    );
    const row = r.rows[0];
    return row && { options: row.options, staffId: row.party_id, issuedAt: row.issued_at };
  }

  /** Serialises every enrolment (the two-admin window is decided on one count): held to the end of the transaction. */
  async lockFounding(): Promise<void> {
    await this.db.query(`select pg_advisory_xact_lock(0x5a555a, 1508)`);
  }

  async activeAdminCount(): Promise<number> {
    const r = await this.db.query<{ n: string }>(
      `select count(*) as n from identity.staff_account a where a.status = 'active' and exists (select 1 from identity.staff_role r where r.staff_id = a.id and r.role = 'admin' and r.revoked_at is null)`,
    );
    return Number(r.rows[0]!.n);
  }

  async addPasskey(i: { credentialId: string; staffId: string; publicKey: string; counter: number; now: Date }): Promise<void> {
    await this.db.query(`insert into identity.staff_passkey (credential_id, staff_id, public_key, counter, created_at) values ($1, $2, $3, $4, $5)`, [i.credentialId, i.staffId, Buffer.from(i.publicKey, 'base64url'), i.counter, i.now]);
  }

  async retirePasskeys(staffId: string, now: Date, reason: 'reenrolment' | 'removed' = 'reenrolment'): Promise<void> {
    await this.db.query(`update identity.staff_passkey set revoked_at = $2, revoked_reason = $3 where staff_id = $1 and revoked_at is null`, [staffId, now, reason]);
  }

  /** Makes the account active, only from the state the invite's kind needs (the update row-locks it, so a concurrent suspension waits); false when it is in another state. */
  async claimAccount(staffId: string, expected: 'invited' | 'active', now: Date): Promise<boolean> {
    const r = await this.db.query(
      `update identity.staff_account set status = 'active', status_changed_at = case when status = 'active' then status_changed_at else $2 end where id = $1 and status = $3 returning id`,
      [staffId, now, expected],
    );
    return r.rowCount > 0;
  }

  async consumeInvite(id: string, now: Date): Promise<void> {
    await this.db.query(`update identity.staff_invite set consumed_at = $2 where id = $1`, [id, now]);
  }

  /** Revokes every unconsumed, unrevoked founding invite; returns how many. */
  async revokeFoundingInvites(now: Date): Promise<number> {
    const r = await this.db.query(`update identity.staff_invite set revoked_at = $1 where kind = 'founding' and consumed_at is null and revoked_at is null returning id`, [now]);
    return r.rowCount;
  }

  async liveRoles(staffId: string): Promise<string[]> {
    const r = await this.db.query<{ role: string }>(`select role from identity.staff_role where staff_id = $1 and revoked_at is null order by role`, [staffId]);
    return r.rows.map((x) => x.role);
  }

  async insertSession(i: { staffId: string; secretHash: string; now: Date; expiresAt: Date }): Promise<string> {
    const id = uuidv7(i.now);
    await this.db.query(`insert into identity.staff_session (id, staff_id, secret_hash, created_at, last_seen_at, expires_at) values ($1, $2, $3, $4, $4, $5)`, [id, i.staffId, i.secretHash, i.now, i.expiresAt]);
    return id;
  }

  async findSession(secretHash: string): Promise<StaffSessionRow | undefined> {
    return this.sessionWhere('s.secret_hash', secretHash);
  }

  /** The session and its account in one query, by the session id a staff token carries (T-1494). */
  async findSessionById(sessionId: string): Promise<StaffSessionRow | undefined> {
    return this.sessionWhere('s.id', sessionId);
  }

  private async sessionWhere(column: 's.secret_hash' | 's.id', value: string): Promise<StaffSessionRow | undefined> {
    const r = await this.db.query<{ id: string; staff_id: string; display_name: string; expires_at: Date; last_seen_at: Date; revoked_at: Date | null; status: string }>(
      `select s.id, s.staff_id, a.display_name, s.expires_at, s.last_seen_at, s.revoked_at, a.status from identity.staff_session s join identity.staff_account a on a.id = s.staff_id where ${column} = $1`,
      [value],
    );
    const x = r.rows[0];
    return x && { sessionId: x.id, staffId: x.staff_id, displayName: x.display_name, expiresAt: x.expires_at, lastSeenAt: x.last_seen_at, revokedAt: x.revoked_at, status: x.status };
  }

  /** True when the session exists for this account, is not revoked, expired or idle; `for share` so a concurrent sign-out waits for the caller's transaction. */
  async sessionLiveFor(sessionId: string, staffId: string, now: Date, idleMs: number): Promise<boolean> {
    const r = await this.db.query(
      `select 1 from identity.staff_session where id = $1 and staff_id = $2 and revoked_at is null and expires_at > $3 and last_seen_at > $4 for share`,
      [sessionId, staffId, now, new Date(now.getTime() - idleMs)],
    );
    return r.rowCount > 0;
  }

  async touchSession(id: string, now: Date): Promise<void> {
    await this.db.query(`update identity.staff_session set last_seen_at = $2 where id = $1`, [id, now]);
  }

  /** Revokes every live session of the account; returns how many. */
  async revokeSessions(staffId: string, reason: 'sign_out' | 'suspended' | 'removed' | 'reenrolment', now: Date): Promise<number> {
    const r = await this.db.query(`update identity.staff_session set revoked_at = $3, revoked_reason = $2 where staff_id = $1 and revoked_at is null returning id`, [staffId, reason, now]);
    return r.rowCount;
  }

  /** Signs one session out; the account it belonged to, or undefined when it was not live. */
  async signOut(sessionId: string, now: Date): Promise<string | undefined> {
    const r = await this.db.query<{ staff_id: string }>(`update identity.staff_session set revoked_at = $2, revoked_reason = 'sign_out' where id = $1 and revoked_at is null returning staff_id`, [sessionId, now]);
    return r.rows[0]?.staff_id;
  }

  private passkeyRow(x: { credential_id: string; staff_id: string; public_key: Uint8Array; counter: string | number; created_at: Date; revoked_at: Date | null; display_name: string; status: string }): StaffPasskeyRow {
    return { credentialId: x.credential_id, staffId: x.staff_id, publicKey: Buffer.from(x.public_key).toString('base64url'), counter: Number(x.counter), userId: x.staff_id, createdAt: x.created_at.toISOString(), revoked: x.revoked_at !== null, displayName: x.display_name, status: x.status };
  }

  async findPasskey(credentialId: string): Promise<StaffPasskeyRow | undefined> {
    const r = await this.db.query<Parameters<StaffRepository['passkeyRow']>[0]>(
      `select p.credential_id, p.staff_id, p.public_key, p.counter, p.created_at, p.revoked_at, a.display_name, a.status from identity.staff_passkey p join identity.staff_account a on a.id = p.staff_id where p.credential_id = $1`,
      [credentialId],
    );
    return r.rows[0] && this.passkeyRow(r.rows[0]);
  }

  /** The live passkeys of an active account (none for any other state). */
  async listLivePasskeys(staffId: string): Promise<StaffPasskeyRow[]> {
    const r = await this.db.query<Parameters<StaffRepository['passkeyRow']>[0]>(
      `select p.credential_id, p.staff_id, p.public_key, p.counter, p.created_at, p.revoked_at, a.display_name, a.status from identity.staff_passkey p join identity.staff_account a on a.id = p.staff_id
       where p.staff_id = $1 and p.revoked_at is null and a.status = 'active' order by p.created_at, p.credential_id`,
      [staffId],
    );
    return r.rows.map((x) => this.passkeyRow(x));
  }

  /** Takes the account row `for update` (the lock order's third step) and answers its status. */
  async lockAccount(staffId: string): Promise<string | undefined> {
    const r = await this.db.query<{ status: string }>(`select status from identity.staff_account where id = $1 for update`, [staffId]);
    return r.rows[0]?.status;
  }

  /** One statement decides the race: only an assertion that raises the counter (or a synced 0 to 0) on a live passkey writes. */
  async bumpPasskeyCounter(credentialId: string, counter: number, now: Date): Promise<boolean> {
    const r = await this.db.query(`update identity.staff_passkey set counter = $2, last_used_at = $3 where credential_id = $1 and revoked_at is null and (counter < $2 or (counter = 0 and $2 = 0)) returning credential_id`, [credentialId, counter, now]);
    return r.rowCount === 1;
  }

  /** Adds one failed assertion and answers the running count. */
  async recordFailure(staffId: string): Promise<number> {
    const r = await this.db.query<{ n: number }>(`update identity.staff_account set failed_assertions = failed_assertions + 1 where id = $1 returning failed_assertions as n`, [staffId]);
    return Number(r.rows[0]!.n);
  }

  async resetFailures(staffId: string): Promise<void> {
    await this.db.query(`update identity.staff_account set failed_assertions = 0 where id = $1 and failed_assertions <> 0`, [staffId]);
  }
  // ---- Team management (T-1487): the SQL under TeamService. Lock order: the floor lock, request rows, invite rows, account rows, then roles, passkeys, sessions. ----

  /** Takes the named account rows `for update` in ascending id order (so two callers locking the same pair cannot deadlock) and answers each one's status. */
  async lockAccounts(ids: readonly string[]): Promise<Map<string, string>> {
    const r = await this.db.query<{ id: string; status: string }>(`select id, status from identity.staff_account where id = any($1::uuid[]) order by id for update`, [[...new Set(ids)]]);
    return new Map(r.rows.map((x) => [x.id, x.status]));
  }

  /** True for an active account holding a live `admin` grant: the one test of "may act as an admin". */
  async isActiveAdmin(staffId: string): Promise<boolean> {
    const r = await this.db.query(`select 1 from identity.staff_account a where a.id = $1 and a.status = 'active' and exists (select 1 from identity.staff_role r where r.staff_id = a.id and r.role = 'admin' and r.revoked_at is null)`, [staffId]);
    return r.rowCount > 0;
  }

  /** True when a `zuz_staff_change` for this member is open and not past its time. */
  async hasOpenChange(staffId: string, now: Date): Promise<boolean> {
    const r = await this.db.query(`select 1 from ops.approval_request where kind = 'zuz_staff_change' and status in ('pending','awaiting_second_approval') and expires_at > $2 and payload->>'staffId' = $1`, [staffId, now]);
    return r.rowCount > 0;
  }

  async revokeRoles(staffId: string, roles: readonly string[], by: string, now: Date): Promise<void> {
    await this.db.query(`update identity.staff_role set revoked_at = $3, revoked_by = $4 where staff_id = $1 and role = any($2::text[]) and revoked_at is null`, [staffId, [...roles], now, by]);
  }

  /** Revokes every unconsumed invite of the account, whatever its kind. */
  async revokeInvitesOf(staffId: string, now: Date): Promise<void> {
    await this.db.query(`update identity.staff_invite set revoked_at = $2 where staff_id = $1 and consumed_at is null and revoked_at is null`, [staffId, now]);
  }

  /** Deletes the step-up tokens of every session of the account (their key is `staff:<session id>`). */
  async revokeStepUps(staffId: string): Promise<void> {
    await this.db.query(`delete from identity.step_up_token where session_id in (select 'staff:' || id::text from identity.staff_session where staff_id = $1)`, [staffId]);
  }

  /** Sets the status of an account the caller holds locked, only from `from`. */
  async setStatus(staffId: string, from: string, to: 'active' | 'suspended' | 'removed', now: Date): Promise<boolean> {
    const r = await this.db.query(`update identity.staff_account set status = $3, status_changed_at = $4 where id = $1 and status = $2 returning id`, [staffId, from, to, now]);
    return r.rowCount > 0;
  }

  /**
   * T-1625: `invited` accounts of an `invite` proposal that ended without ever being approved, though no `settleCancelled` ran for them (a request
   * expired by SQL: ledger/0057 and 0058). Never enrolled by construction: no `identity.staff_invite` row exists, so no code was ever issued. An
   * approved invite (its code may merely have expired: RUN-14 case A), an open one and a founding account are never listed. Answers the
   * account and its latest invite request, in account id order.
   */
  async orphanedInvites(): Promise<{ staffId: string; requestId: string }[]> {
    const r = await this.db.query<{ staff_id: string; request_id: string }>(
      `select a.id as staff_id,
              (select q.id from ops.approval_request q where q.kind = 'zuz_staff_change' and q.payload->>'change' = 'invite' and q.payload->>'staffId' = a.id::text order by q.created_at desc, q.id desc limit 1) as request_id
         from identity.staff_account a
        where a.status = 'invited' and a.created_via = 'invite'
          and exists (select 1 from ops.approval_request q where q.kind = 'zuz_staff_change' and q.payload->>'change' = 'invite' and q.payload->>'staffId' = a.id::text)
          and not exists (select 1 from ops.approval_request q where q.kind = 'zuz_staff_change' and q.payload->>'change' = 'invite' and q.payload->>'staffId' = a.id::text and q.status in ('pending','awaiting_second_approval','approved'))
          and not exists (select 1 from identity.staff_invite i where i.staff_id = a.id)
        order by a.id`,
    );
    return r.rows.map((x) => ({ staffId: x.staff_id, requestId: x.request_id }));
  }

  /**
   * Expires open `zuz_staff_change` requests past their time (`due`), or every open request a person proposed (`by`: their staff id and their
   * approval party id), locking the rows in id order first. Answers what was expired.
   */
  async expireChanges(now: Date, which: { due: true } | { by: { staffId: string; partyId: string } }): Promise<{ id: string; kind: string; payload: Record<string, unknown> }[]> {
    const [filter, params] = 'due' in which ? [`kind = 'zuz_staff_change' and expires_at <= $1`, [] as string[]] : [`(kind = 'zuz_staff_change' and payload->>'proposedBy' = $2) or (scope = 'platform' and requested_by = $3)`, [which.by.staffId, which.by.partyId]];
    const r = await this.db.query<{ id: string; kind: string; payload: Record<string, unknown> }>(
      `update ops.approval_request set status = 'expired', decided_at = $1 where status in ('pending','awaiting_second_approval') and id in (select id from ops.approval_request where status in ('pending','awaiting_second_approval') and (${filter}) order by id for update) returning id, kind, payload`,
      [now, ...params],
    );
    return r.rows;
  }

  async listAccounts(): Promise<{ staffId: string; displayName: string; status: string; roles: string[]; passkeys: number; lastSignInAt: Date | null }[]> {
    const r = await this.db.query<{ id: string; display_name: string; status: string; roles: string[]; passkeys: number; last_sign_in: Date | null }>(
      `select a.id, a.display_name, a.status,
              coalesce((select array_agg(r.role order by r.role) from identity.staff_role r where r.staff_id = a.id and r.revoked_at is null), '{}') as roles,
              (select count(*)::int from identity.staff_passkey p where p.staff_id = a.id and p.revoked_at is null) as passkeys,
              (select max(p.last_used_at) from identity.staff_passkey p where p.staff_id = a.id) as last_sign_in
         from identity.staff_account a where a.status <> 'removed' order by a.created_at, a.id`,
    );
    return r.rows.map((x) => ({ staffId: x.id, displayName: x.display_name, status: x.status, roles: x.roles, passkeys: x.passkeys, lastSignInAt: x.last_sign_in }));
  }

  async listOpenChanges(now: Date): Promise<{ requestId: string; status: string; payload: Record<string, unknown>; approvals: number; expiresAt: Date }[]> {
    const r = await this.db.query<{ id: string; status: string; payload: Record<string, unknown>; approvals: number; expires_at: Date }>(
      `select r.id, r.status, r.payload, r.expires_at, (select count(*)::int from ops.approval_decision d where d.request_id = r.id and d.decision = 'approve') as approvals
         from ops.approval_request r where r.kind = 'zuz_staff_change' and r.status in ('pending','awaiting_second_approval') and r.expires_at > $1 order by r.created_at, r.id`,
      [now],
    );
    return r.rows.map((x) => ({ requestId: x.id, status: x.status, payload: x.payload, approvals: x.approvals, expiresAt: new Date(x.expires_at) }));
  }
}
