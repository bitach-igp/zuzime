// Identity repository on Postgres (T-0119, REQ-AUTH-001, REQ-AUTH-007) over identity.* (migration
// identity/0003). It satisfies the same contract as InMemoryIdentityRepository; repository.contract.ts
// runs one suite against both. PII is sealed with the T-0024 cipher before it reaches SQL: the phone
// (found and kept unique through its blind index), a passkey's device name and a device's push token.
// Tokens arrive here already hashed (refresh) or are hashed on the way in (OTP session), so no table
// holds a usable credential. Each write that the in-memory version does as read-then-write is one
// statement here, so two API instances cannot interleave inside it.
import { sha256Url } from '../crypto/hash.ts';
import { PiiSealError, type PiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import { entityOf, linkRef, refOf } from '../ops/external-ref.ts';
import { endSessionLocked, judgePasskeyRemoval, nextRevocationTry, passkeyStored, revocationKey, SOCIAL_CODE_TTL_MS, SOCIAL_FLOW_KEEP_MS, SOCIAL_MAX_WRONG_VERIFIERS, SOCIAL_STATE_TTL_MS } from './repository.ts';
import type { Ceremony, CeremonyKind, Device, DueRevocation, PendingRevocation, FederatedLinkInput, FederatedLinkProvider, FederatedLinkResult, FlowToken, IdentityRepository, OtpRecord, OtpSession, PasskeyRemoval, Restriction, SessionFamily, SocialCodeClaim, SocialCodeInput, SocialCodeTaken, SocialFlow, SocialFlowInput, SocialFlowMode, StepUpRecord, StoredPasskey, UserAccount, UserStatus } from './repository.ts';

/** Column names double as the cipher's context, so a sealed value only opens where it was written. */
const COL = {
  userPhone: 'identity.user_account.phone',
  otpStartPhone: 'identity.otp_start.phone',
  otpSessionPhone: 'identity.otp_session.phone',
  passkeyDeviceName: 'identity.passkey.device_name',
  devicePushToken: 'identity.device.push_token',
} as const;

const iso = (d: Date | string): string => (d instanceof Date ? d : new Date(d)).toISOString();

interface UserRow { party_id: string; phone_sealed: Uint8Array; status: UserStatus; roles: string[]; created_at: Date }
interface PasskeyRow { credential_id: string; party_id: string; public_key: string; counter: string; device_id: string; device_name_sealed: Uint8Array; created_at: Date; last_used_at: Date | null }
interface DeviceRow { party_id: string; device_id: string; first_seen_at: Date; last_seen_at: Date; push_token_sealed: Uint8Array | null }
interface SessionRow { session_id: string; party_id: string; device_id: string; roles: string[]; current_refresh_hash: string; rotated: string[]; created_at: Date; refresh_expires_at: Date; revoked_at: Date | null; revoked_reason: string | null }

const SESSION_COLUMNS = `s.session_id, s.party_id, s.device_id, s.roles, s.current_refresh_hash, s.created_at, s.refresh_expires_at, s.revoked_at, s.revoked_reason,
  array(select r.refresh_hash from identity.session_rotated_hash r where r.session_id = s.session_id order by r.rotated_at, r.refresh_hash) as rotated`;

export class PostgresIdentityRepository implements IdentityRepository {
  private readonly db: Database;
  private readonly pii: PiiCipher;
  constructor(db: Database, pii: PiiCipher) {
    this.db = db;
    this.pii = pii;
  }

  // ---- members ----

  async findUserByPhone(phone: string): Promise<UserAccount | undefined> {
    const r = await this.db.query<UserRow>(`select party_id, phone_sealed, status, roles, created_at from identity.user_account where phone_index = $1`, [this.pii.index(phone, COL.userPhone)]);
    return r.rows[0] && this.user(r.rows[0]);
  }

  async lockUserByPhone(phone: string): Promise<UserAccount | undefined> {
    // `for update`, the lock closure and erasure take on this row first.
    const r = await this.db.query<UserRow>(`select party_id, phone_sealed, status, roles, created_at from identity.user_account where phone_index = $1 for update`, [this.pii.index(phone, COL.userPhone)]);
    return r.rows[0] && this.user(r.rows[0]);
  }

  async findUser(partyId: string): Promise<UserAccount | undefined> {
    const r = await this.db.query<UserRow>(`select party_id, phone_sealed, status, roles, created_at from identity.user_account where party_id = $1`, [partyId]);
    return r.rows[0] && this.user(r.rows[0]);
  }

  async shareUser(partyId: string): Promise<UserAccount | undefined> {
    const r = await this.db.query<UserRow>(`select party_id, phone_sealed, status, roles, created_at from identity.user_account where party_id = $1 for share`, [partyId]);
    return r.rows[0] && this.user(r.rows[0]);
  }

  async findUsers(partyIds: readonly string[]): Promise<Map<string, UserAccount>> {
    const ids = [...new Set(partyIds)];
    if (ids.length === 0) return new Map();
    const r = await this.db.query<UserRow>(`select party_id, phone_sealed, status, roles, created_at from identity.user_account where party_id = any($1::uuid[])`, [ids]);
    const byId = new Map(r.rows.map((row) => [row.party_id, row]));
    const found = new Map<string, UserAccount>();
    for (const id of ids) {
      const row = byId.get(id);
      if (row) found.set(id, this.user(row));
    }
    return found;
  }

  async createUser(user: UserAccount): Promise<UserAccount> {
    await this.db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, roles, created_at) values ($1, $2, $3, $4, $5, $6)`, [
      user.partyId,
      this.pii.index(user.phone, COL.userPhone),
      this.pii.seal(user.phone, COL.userPhone),
      user.status,
      [...user.roles],
      user.createdAt,
    ]);
    return user;
  }

  async setUserStatus(partyId: string, status: UserStatus): Promise<void> {
    await this.db.query(`update identity.user_account set status = $2 where party_id = $1`, [partyId, status]);
  }

  async setUserRoles(partyId: string, roles: readonly string[]): Promise<void> {
    await this.db.query(`update identity.user_account set roles = $2 where party_id = $1`, [partyId, [...roles]]);
  }

  // ---- OTP ----

  async recordOtpStart(record: OtpRecord): Promise<string> {
    // The provider's otp id is not kept: counting starts per phone is all this table is for. The row id comes back so a refused start can take its own row back.
    const r = await this.db.query<{ id: string | number | bigint }>(`insert into identity.otp_start (phone_index, started_at) values ($1, $2) returning id`, [this.pii.index(record.phone, COL.otpStartPhone), record.startedAt]);
    return String(r.rows[0]!.id);
  }

  async removeOtpStart(startId: string): Promise<void> {
    if (!/^\d{1,18}$/.test(startId)) return;
    await this.db.query(`delete from identity.otp_start where id = $1`, [startId]);
  }

  async countOtpStarts(phone: string, since: string): Promise<number> {
    const r = await this.db.query<{ n: number }>(`select count(*)::int as n from identity.otp_start where phone_index = $1 and started_at >= $2`, [this.pii.index(phone, COL.otpStartPhone), since]);
    return r.rows[0]?.n ?? 0;
  }

  async saveOtpSession(session: OtpSession): Promise<void> {
    await this.db.query(
      `insert into identity.otp_session (token_hash, phone_sealed, purpose, expires_at, consumed_at) values ($1, $2, $3, $4, $5)
       on conflict (token_hash) do update set phone_sealed = excluded.phone_sealed, purpose = excluded.purpose, expires_at = excluded.expires_at, consumed_at = excluded.consumed_at`,
      [sha256Url(session.token), this.pii.seal(session.phone, COL.otpSessionPhone), session.purpose, session.expiresAt, session.consumedAt ?? null],
    );
  }

  async findOtpSession(token: string): Promise<OtpSession | undefined> {
    const r = await this.db.query<{ phone_sealed: Uint8Array; purpose: OtpSession['purpose']; expires_at: Date }>(
      `select phone_sealed, purpose, expires_at from identity.otp_session where token_hash = $1 and consumed_at is null`,
      [sha256Url(token)],
    );
    const row = r.rows[0];
    return row && { token, phone: this.pii.open(row.phone_sealed, COL.otpSessionPhone), purpose: row.purpose, expiresAt: iso(row.expires_at) };
  }

  async takeOtpSession(token: string): Promise<OtpSession | undefined> {
    // One statement: of two concurrent takes, exactly one gets the session.
    const r = await this.db.query<{ phone_sealed: Uint8Array; purpose: OtpSession['purpose']; expires_at: Date }>(
      `update identity.otp_session set consumed_at = now() where token_hash = $1 and consumed_at is null returning phone_sealed, purpose, expires_at`,
      [sha256Url(token)],
    );
    const row = r.rows[0];
    return row && { token, phone: this.pii.open(row.phone_sealed, COL.otpSessionPhone), purpose: row.purpose, expiresAt: iso(row.expires_at) };
  }

  // ---- passkeys ----

  async addPasskey(p: StoredPasskey): Promise<void> {
    const r = await this.db.query(
      `insert into identity.passkey (credential_id, party_id, public_key, counter, device_id, device_name_sealed, created_at, last_used_at) values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (credential_id) do nothing returning credential_id`,
      [p.credentialId, p.partyId, p.publicKey, p.counter, p.deviceId, this.pii.seal(p.deviceName, COL.passkeyDeviceName), p.createdAt, p.lastUsedAt ?? null],
    );
    if (r.rows.length === 0) throw passkeyStored();
  }

  async listPasskeys(partyId: string): Promise<readonly StoredPasskey[]> {
    const r = await this.db.query<PasskeyRow>(`select * from identity.passkey where party_id = $1 order by created_at, credential_id`, [partyId]);
    return r.rows.map((row) => this.passkey(row));
  }

  async findPasskey(credentialId: string): Promise<StoredPasskey | undefined> {
    const r = await this.db.query<PasskeyRow>(`select * from identity.passkey where credential_id = $1`, [credentialId]);
    return r.rows[0] && this.passkey(r.rows[0]);
  }

  async updatePasskeyCounter(credentialId: string, counter: number, usedAt: string): Promise<boolean> {
    // One statement decides the race: only an assertion that raises the counter (or a synced 0 -> 0) writes.
    const r = await this.db.query(`update identity.passkey set counter = $2, last_used_at = $3 where credential_id = $1 and (counter < $2 or (counter = 0 and $2 = 0))`, [credentialId, counter, usedAt]);
    return r.rowCount === 1;
  }

  async removePasskeys(partyId: string): Promise<void> {
    await this.db.query(`delete from identity.passkey where party_id = $1`, [partyId]);
  }

  async removePasskey(partyId: string, hint: string): Promise<PasskeyRemoval> {
    return this.db.transaction(async (tx) => {
      await tx.query(`select 1 from identity.user_account where party_id = $1 for update`, [partyId]);
      const own = await tx.query<PasskeyRow>(`select * from identity.passkey where party_id = $1 order by created_at, credential_id for update`, [partyId]);
      const removal = judgePasskeyRemoval(own.rows.map((row) => this.passkey(row)), hint);
      if (removal.outcome === 'removed') await tx.query(`delete from identity.passkey where credential_id = $1 and party_id = $2`, [removal.passkey.credentialId, partyId]);
      return removal;
    });
  }

  // ---- devices ----

  async upsertDevice(d: Device): Promise<{ isNew: boolean }> {
    // `xmax = 0` holds only for a row this statement inserted, so isNew is decided atomically.
    const r = await this.db.query<{ inserted: boolean }>(
      `insert into identity.device (party_id, device_id, first_seen_at, last_seen_at, push_token_sealed) values ($1, $2, $3, $4, $5)
       on conflict (party_id, device_id) do update set last_seen_at = excluded.last_seen_at, push_token_sealed = coalesce(excluded.push_token_sealed, identity.device.push_token_sealed)
       returning (xmax = 0) as inserted`,
      [d.partyId, d.deviceId, d.firstSeenAt, d.lastSeenAt, d.pushToken ? this.pii.seal(d.pushToken, COL.devicePushToken) : null],
    );
    return { isNew: r.rows[0]?.inserted === true };
  }

  async listDevices(partyId: string): Promise<readonly Device[]> {
    const r = await this.db.query<DeviceRow>(`select * from identity.device where party_id = $1 order by first_seen_at, device_id`, [partyId]);
    return r.rows.map((row) => ({
      partyId: row.party_id,
      deviceId: row.device_id,
      firstSeenAt: iso(row.first_seen_at),
      lastSeenAt: iso(row.last_seen_at),
      ...this.pushTokenOf(row.push_token_sealed),
    }));
  }

  /** A stored value that cannot be opened is no token (T-2242): the caller goes on, and the one line written names nothing. */
  private pushTokenOf(sealed: Uint8Array | null): { pushToken?: string } {
    if (!sealed) return {};
    try {
      return { pushToken: this.pii.open(sealed, COL.devicePushToken) };
    } catch (e) {
      if (!(e instanceof PiiSealError)) throw e;
      console.warn(JSON.stringify({ level: 'warn', event: 'push_token_unreadable' }));
      return {};
    }
  }

  async setPushToken(partyId: string, deviceId: string, token: string | null): Promise<boolean> {
    // One transaction (a savepoint when nested): the caller's row is written first, then every other party's row on the same install id.
    // Sealed values carry a random IV, so equal tokens cannot be matched in SQL; the device id is the key.
    return this.db.transaction(async (tx) => {
      // Before any write, every row of the install id is locked in party order (T-2151): two members registering on it at once take turns.
      await tx.query(`select party_id from identity.device where device_id = $1 order by party_id for update`, [deviceId]);
      const r = await tx.query(`update identity.device set push_token_sealed = $3 where party_id = $1 and device_id = $2`, [partyId, deviceId, token === null ? null : this.pii.seal(token, COL.devicePushToken)]);
      if (r.rowCount === 0) return false;
      await tx.query(`update identity.device set push_token_sealed = null where device_id = $1 and party_id <> $2 and push_token_sealed is not null`, [deviceId, partyId]);
      return true;
    });
  }

  async clearPushTokenIf(partyId: string, deviceId: string, token: string): Promise<boolean> {
    // Sealed values carry a random IV, so the comparison is made on the opened value: the row is locked, read, compared and cleared in one transaction,
    // and a registration racing it either lands first (the tokens differ: no clear) or waits for the lock and then overwrites the cleared row.
    return this.db.transaction(async (tx) => {
      const r = await tx.query<Pick<DeviceRow, 'push_token_sealed'>>(`select push_token_sealed from identity.device where party_id = $1 and device_id = $2 for update`, [partyId, deviceId]);
      const sealed = r.rows[0]?.push_token_sealed;
      if (!sealed || this.pushTokenOf(sealed).pushToken !== token) return false;
      await tx.query(`update identity.device set push_token_sealed = null where party_id = $1 and device_id = $2`, [partyId, deviceId]);
      return true;
    });
  }

  async takePushToken(partyId: string, deviceId: string): Promise<string | undefined> {
    // One transaction: the row is locked and read, then cleared, so the answer is the value that was cleared. A row with no token is not locked.
    return this.db.transaction(async (tx) => {
      const r = await tx.query<Pick<DeviceRow, 'push_token_sealed'>>(`select push_token_sealed from identity.device where party_id = $1 and device_id = $2 and push_token_sealed is not null for update`, [partyId, deviceId]);
      const sealed = r.rows[0]?.push_token_sealed;
      if (!sealed) return undefined;
      await tx.query(`update identity.device set push_token_sealed = null where party_id = $1 and device_id = $2`, [partyId, deviceId]);
      return this.pushTokenOf(sealed).pushToken;
    });
  }

  // ---- sessions (REQ-AUTH-007) ----

  async dropPushToken(partyId: string, deviceId: string): Promise<void> {
    await this.db.query(`update identity.device set push_token_sealed = null where party_id = $1 and device_id = $2 and push_token_sealed is not null`, [partyId, deviceId]);
  }

  async createSession(s: SessionFamily): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.query(
        `insert into identity.session (session_id, party_id, device_id, roles, current_refresh_hash, created_at, refresh_expires_at, revoked_at, revoked_reason) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [s.sessionId, s.partyId, s.deviceId, [...s.roles], s.currentRefreshHash, s.createdAt, s.refreshExpiresAt, s.revokedAt ?? null, s.revokedReason ?? null],
      );
      for (const h of s.rotatedHashes) await tx.query(`insert into identity.session_rotated_hash (refresh_hash, session_id) values ($1, $2)`, [h, s.sessionId]);
    });
  }

  async findSession(sessionId: string): Promise<SessionFamily | undefined> {
    const r = await this.db.query<SessionRow>(`select ${SESSION_COLUMNS} from identity.session s where s.session_id = $1`, [sessionId]);
    return r.rows[0] && session(r.rows[0]);
  }

  async findSessionByRefreshHash(hash: string): Promise<{ session: SessionFamily; isCurrent: boolean } | undefined> {
    const r = await this.db.query<SessionRow & { is_current: boolean }>(
      `select ${SESSION_COLUMNS}, s.current_refresh_hash = $1 as is_current from identity.session s
        where s.current_refresh_hash = $1 or s.session_id = (select session_id from identity.session_rotated_hash where refresh_hash = $1)`,
      [hash],
    );
    const row = r.rows[0];
    return row && { session: session(row), isCurrent: row.is_current };
  }

  async rotateSession(sessionId: string, newHash: string, previousHash: string): Promise<boolean> {
    // One statement: the old hash moves to the rotated table as the new one becomes current. The update's own predicate decides, so a
    // concurrent rotation or revocation that commits first leaves no row to change.
    const r = await this.db.query(
      `with s as (update identity.session set current_refresh_hash = $2 where session_id = $1 and current_refresh_hash = $3 and revoked_at is null returning session_id),
       h as (insert into identity.session_rotated_hash (refresh_hash, session_id) select $3, session_id from s on conflict (refresh_hash) do nothing)
       select session_id from s`,
      [sessionId, newHash, previousHash],
    );
    return r.rows.length === 1;
  }

  async revokeSession(sessionId: string, reason: string, at: string): Promise<void> {
    await this.db.query(`update identity.session set revoked_at = $3, revoked_reason = $2 where session_id = $1 and revoked_at is null`, [sessionId, reason, at]);
  }

  async endSession(sessionId: string, reason: string, at: string): Promise<void> {
    await this.withTransaction(async (repo, sql) => {
      // The account row first, by party id: an erased account has no phone to lock it by.
      await sql!.query(`select 1 from identity.user_account where party_id = (select party_id from identity.session where session_id = $1) for update`, [sessionId]);
      await endSessionLocked(repo, sessionId, reason, at);
    });
  }

  async listSessions(partyId: string): Promise<readonly SessionFamily[]> {
    const r = await this.db.query<SessionRow>(`select ${SESSION_COLUMNS} from identity.session s where s.party_id = $1 order by s.created_at, s.session_id`, [partyId]);
    return r.rows.map(session);
  }

  // ---- restrictions (REQ-AUTH-003) ----

  async setRestriction(partyId: string, until: string, reason: Restriction['reason']): Promise<void> {
    await this.db.query(
      `insert into identity.restriction (party_id, until, reason) values ($1, $2, $3)
       on conflict (party_id) do update set until = excluded.until, reason = excluded.reason, created_at = now()`,
      [partyId, until, reason],
    );
  }

  async getRestriction(partyId: string): Promise<Restriction | undefined> {
    const r = await this.db.query<{ party_id: string; until: Date; reason: Restriction['reason']; created_at: Date }>(`select * from identity.restriction where party_id = $1`, [partyId]);
    const row = r.rows[0];
    return row && { partyId: row.party_id, until: iso(row.until), reason: row.reason, createdAt: iso(row.created_at) };
  }

  // ---- passkey ceremonies and step-up tokens (T-0682) ----

  async saveCeremony(c: Ceremony, staleBefore: string): Promise<void> {
    await this.db.query(`delete from identity.passkey_ceremony where issued_at < $1`, [staleBefore]);
    await this.db.query(
      `insert into identity.passkey_ceremony (ceremony_id, kind, session_id, party_id, options, issued_at) values ($1, $2, $3, $4, $5::jsonb, $6)
       on conflict (kind, session_id) do update set ceremony_id = excluded.ceremony_id, party_id = excluded.party_id, options = excluded.options, issued_at = excluded.issued_at, consumed_at = null`,
      [c.ceremonyId, c.kind, c.key, c.partyId, JSON.stringify(c.options), c.issuedAt],
    );
  }

  async hitAuthRate(addressIndex: Uint8Array, windowStart: string, staleBefore: string, via?: SqlClient): Promise<number> {
    // One statement: concurrent hits, on any instance, each get a distinct count.
    const r = await (via ?? this.db).query<{ hits: number }>(
      `insert into identity.auth_rate_bucket (address_index, window_start, hits) values ($1, $2, 1)
       on conflict (address_index, window_start) do update set hits = identity.auth_rate_bucket.hits + 1 returning hits`,
      [Buffer.from(addressIndex), windowStart],
    );
    const hits = Number(r.rows[0]!.hits);
    // The call that opens a minute sweeps the expired rows: once per address per minute, so the work stays bounded under attack.
    // With `via` (T-1412) there is no sweep: it would hold row locks on other keys' stale buckets until the caller's transaction ends.
    if (hits === 1 && via === undefined) await this.db.query(`delete from identity.auth_rate_bucket where window_start < $1`, [staleBefore]);
    return hits;
  }

  async takeCeremony(kind: CeremonyKind, key: string, at: string): Promise<Ceremony | undefined> {
    // One statement: of two instances taking the same ceremony, exactly one gets the row back.
    const r = await this.db.query<{ ceremony_id: string; party_id: string; options: unknown; issued_at: Date }>(
      `update identity.passkey_ceremony set consumed_at = $3 where kind = $1 and session_id = $2 and consumed_at is null returning ceremony_id, party_id, options, issued_at`,
      [kind, key, at],
    );
    const row = r.rows[0];
    return row && { ceremonyId: row.ceremony_id, kind, key, partyId: row.party_id, options: row.options, issuedAt: iso(row.issued_at) };
  }

  async putStepUp(r: StepUpRecord, now: string, via: SqlClient = this.db): Promise<void> {
    await via.query(
      `insert into identity.step_up_token (session_id, token_hash, expires_at) values ($1, $2, $3)
       on conflict (session_id) do update set token_hash = excluded.token_hash, expires_at = excluded.expires_at`,
      [r.sessionId, r.tokenHash, r.expiresAt],
    );
    // The sweep comes last and passes over a row another transaction holds, so inside a transaction (T-2009) no step-up waits once it holds others' rows.
    await via.query(`delete from identity.step_up_token where session_id in (select session_id from identity.step_up_token where expires_at < $1 for update skip locked)`, [now]);
  }

  async findStepUp(sessionId: string): Promise<StepUpRecord | undefined> {
    const r = await this.db.query<{ session_id: string; token_hash: string; expires_at: Date }>(`select session_id, token_hash, expires_at from identity.step_up_token where session_id = $1`, [sessionId]);
    const row = r.rows[0];
    return row && { sessionId: row.session_id, tokenHash: row.token_hash, expiresAt: iso(row.expires_at) };
  }

  async deleteStepUp(sessionId: string): Promise<void> {
    await this.db.query(`delete from identity.step_up_token where session_id = $1`, [sessionId]);
  }

  async deleteOtherStepUps(partyId: string, sessionId: string, now: string): Promise<void> {
    // The key is text (staff sessions share the table), a member's session id a uuid.
    await this.db.query(`delete from identity.step_up_token t using identity.session s where s.party_id = $1 and t.session_id = s.session_id::text and t.session_id <> $2 and t.expires_at >= $3`, [partyId, sessionId, now]);
  }

  // ---- Apple and Google links (T-0694) ----

  async linkFederated(l: FederatedLinkInput): Promise<FederatedLinkResult> {
    // The link row and the token row are one transaction, so a failed token insert leaves no link behind.
    return this.db.transaction(async (tx) => {
      // No conflict target: both ops.external_ref keys (one subject per provider, one link per member and provider) skip the insert.
      const inserted = await linkRef(tx, { entityType: 'member', entityId: l.partyId, provider: l.provider, externalId: l.subject });
      if (!inserted) {
        const mine = await tx.query(`select 1 from ops.external_ref where entity_type = 'member' and entity_id = $1 and provider = $2`, [l.partyId, l.provider]);
        return mine.rowCount > 0 ? 'member_already_linked' : 'subject_taken';
      }
      if (l.refreshTokenSealed) {
        await tx.query(`insert into identity.federated_token (party_id, provider, refresh_token_sealed, created_at) values ($1, $2, $3, $4)`, [l.partyId, l.provider, Buffer.from(l.refreshTokenSealed), l.createdAt]);
      }
      return 'linked';
    });
  }

  async findFederatedSubject(partyId: string, provider: FederatedLinkProvider): Promise<string | undefined> {
    return refOf(this.db, 'member', partyId, provider);
  }

  async findFederatedToken(partyId: string, provider: FederatedLinkProvider): Promise<Uint8Array | undefined> {
    const r = await this.db.query<{ refresh_token_sealed: Uint8Array }>(`select refresh_token_sealed from identity.federated_token where party_id = $1 and provider = $2`, [partyId, provider]);
    return r.rows[0]?.refresh_token_sealed;
  }

  async deleteFederatedToken(partyId: string, provider: FederatedLinkProvider): Promise<boolean> {
    return (await this.db.query(`delete from identity.federated_token where party_id = $1 and provider = $2`, [partyId, provider])).rowCount > 0;
  }

  // ---- Apple and Google flows and the end of a link (T-1914) ----

  async saveSocialFlow(flow: SocialFlowInput, now: string): Promise<string> {
    const at = Date.parse(now);
    const expiresAt = new Date(at + SOCIAL_STATE_TTL_MS).toISOString();
    await this.db.query(`delete from identity.social_flow where expires_at < $1 and refresh_token_sealed is null`, [new Date(at - SOCIAL_FLOW_KEEP_MS).toISOString()]);
    await this.db.query(
      `insert into identity.social_flow (id, state_hash, mode, provider, device_id, challenge, nonce, party_id, session_id, expires_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [flow.flowId, sha256Url(flow.state), flow.mode, flow.provider, flow.deviceId, flow.challenge, flow.nonce, flow.partyId ?? null, flow.sessionId ?? null, expiresAt],
    );
    return expiresAt;
  }

  async takeSocialState(state: string, now: string): Promise<SocialFlow | undefined> {
    // One statement: of two callbacks with one state, exactly one gets the flow.
    const r = await this.db.query<{ id: string; mode: SocialFlowMode; provider: FederatedLinkProvider; device_id: string; challenge: string; nonce: string; party_id: string | null; session_id: string | null; expires_at: Date }>(
      `update identity.social_flow set state_taken_at = $2 where state_hash = $1 and state_taken_at is null and expires_at > $2
       returning id, mode, provider, device_id, challenge, nonce, party_id, session_id, expires_at`,
      [sha256Url(state), now],
    );
    const row = r.rows[0];
    return (
      row && {
        flowId: row.id,
        mode: row.mode,
        provider: row.provider,
        deviceId: row.device_id,
        challenge: row.challenge,
        nonce: row.nonce,
        ...(row.party_id ? { partyId: row.party_id } : {}),
        ...(row.session_id ? { sessionId: row.session_id } : {}),
        expiresAt: iso(row.expires_at),
      }
    );
  }

  async saveSocialCode(flowId: string, code: SocialCodeInput, now: string): Promise<boolean> {
    const r = await this.db.query(
      `update identity.social_flow set code_hash = $2, code_expires_at = $3, subject = $4,
         refresh_token_sealed = case when mode = 'link' and provider = 'apple' then $5::bytea end
       where id = $1 and state_taken_at is not null and code_hash is null`,
      [flowId, sha256Url(code.code), new Date(Date.parse(now) + SOCIAL_CODE_TTL_MS).toISOString(), code.subject, code.refreshTokenSealed ? Buffer.from(code.refreshTokenSealed) : null],
    );
    return r.rowCount === 1;
  }

  async takeSocialCode(claim: SocialCodeClaim, now: string): Promise<SocialCodeTaken | undefined> {
    const params = [sha256Url(claim.code), now, claim.deviceId, claim.mode, claim.partyId ?? null, claim.sessionId ?? null, sha256Url(claim.verifier), SOCIAL_MAX_WRONG_VERIFIERS];
    const live = `code_hash = $1 and code_expires_at > $2 and device_id = $3 and mode = $4 and party_id is not distinct from $5 and session_id is not distinct from $6 and wrong_verifiers < $8`;
    // One statement takes and removes the row: of two exchanges of one code, exactly one gets it.
    const r = await this.db.query<{ id: string; provider: FederatedLinkProvider; subject: string; refresh_token_sealed: Uint8Array | null }>(
      `delete from identity.social_flow where ${live} and challenge = $7 returning id, provider, subject, refresh_token_sealed`,
      params,
    );
    const row = r.rows[0];
    if (row) return { flowId: row.id, provider: row.provider, subject: row.subject, ...(row.refresh_token_sealed ? { refreshTokenSealed: row.refresh_token_sealed } : {}) };
    // One statement counts: tries that arrive together queue on the row and each reads the count the one before left.
    await this.db.query(`update identity.social_flow set wrong_verifiers = wrong_verifiers + 1 where ${live} and challenge <> $7`, params);
    return undefined;
  }

  async dropSocialFlow(flowId: string): Promise<void> {
    await this.db.query(`delete from identity.social_flow where id = $1`, [flowId]);
  }

  async dropSocialFlows(partyId: string): Promise<readonly FlowToken[]> {
    const r = await this.db.query<FlowTokenRow>(`delete from identity.social_flow where party_id = $1 returning party_id, refresh_token_sealed`, [partyId]);
    return r.rows.flatMap(flowToken);
  }

  async takeStaleFlowTokens(now: string, limit: number): Promise<readonly FlowToken[]> {
    // `skip locked`: a flow another caller is taking or completing is left to that caller.
    const r = await this.db.query<FlowTokenRow>(
      `with stale as materialized (select id from identity.social_flow where refresh_token_sealed is not null and code_expires_at <= $1 order by code_expires_at limit $2 for update skip locked)
       delete from identity.social_flow f using stale where f.id = stale.id returning f.party_id, f.refresh_token_sealed`,
      [now, limit],
    );
    return r.rows.flatMap(flowToken);
  }

  // ---- revocations that wait for a new try (T-2169) ----

  async keepRevocation({ partyId, refreshTokenSealed, origin }: PendingRevocation, now: string): Promise<void> {
    await this.db.query(
      `insert into identity.social_revocation (link_hash, party_id, origin, refresh_token_sealed, next_try_at) values ($1, $2, $3, $4, $5) on conflict (link_hash) do nothing`,
      [revocationKey(refreshTokenSealed), partyId, origin, Buffer.from(refreshTokenSealed), nextRevocationTry(now, 0)],
    );
  }

  async takeDueRevocations(now: string, limit: number): Promise<readonly DueRevocation[]> {
    // `skip locked`: of two workers, each row goes to one.
    const r = await this.db.query<{ party_id: string; origin: DueRevocation['origin']; refresh_token_sealed: Uint8Array; tries: number }>(
      `with due as materialized (select link_hash from identity.social_revocation where next_try_at <= $1 order by next_try_at limit $2 for update skip locked)
       update identity.social_revocation r set tries = r.tries + 1, next_try_at = case when r.tries = 0 then $3::timestamptz else $4::timestamptz end
       from due where r.link_hash = due.link_hash returning r.party_id, r.origin, r.refresh_token_sealed, r.tries`,
      [now, limit, nextRevocationTry(now, 1), nextRevocationTry(now, 2)],
    );
    return r.rows.map((row) => ({ partyId: row.party_id, origin: row.origin, refreshTokenSealed: row.refresh_token_sealed, tries: Number(row.tries) }));
  }

  async dropRevocation(refreshTokenSealed: Uint8Array): Promise<boolean> {
    return (await this.db.query(`delete from identity.social_revocation where link_hash = $1`, [revocationKey(refreshTokenSealed)])).rowCount > 0;
  }

  async findSocialLink(provider: FederatedLinkProvider, subject: string): Promise<string | undefined> {
    return entityOf(this.db, 'member', provider, subject);
  }

  async listSocialLinks(partyId: string): Promise<readonly FederatedLinkProvider[]> {
    const r = await this.db.query<{ provider: FederatedLinkProvider }>(`select provider from ops.external_ref where entity_type = 'member' and entity_id = $1 and provider in ('apple', 'google') order by provider`, [partyId]);
    return r.rows.map((row) => row.provider);
  }

  async endSocialLink(partyId: string, provider: FederatedLinkProvider, expectedToken?: Uint8Array | null): Promise<boolean> {
    const r = await this.db.query<{ ended: boolean }>(`select identity.end_social_link($1, $2, $3, $4) as ended`, [partyId, provider, expectedToken ? Buffer.from(expectedToken) : null, expectedToken !== undefined]);
    return r.rows[0]?.ended === true;
  }

  // ---- one transaction (T-1238) ----

  async withTransaction<T>(fn: (repo: IdentityRepository, sql: SqlClient | undefined) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      // Derived from `this`, not a fresh instance, so a caller's overrides stay in place; only the client changes. A method that opens a
      // transaction of its own (createSession, linkFederated) runs in a savepoint of this one instead.
      const bound = Object.create(this) as this;
      Object.defineProperty(bound, 'db', { value: nested(tx) });
      return fn(bound, tx);
    });
  }

  // ---- rows to the contract's shapes ----

  private user(row: UserRow): UserAccount {
    return { partyId: row.party_id, phone: this.pii.open(row.phone_sealed, COL.userPhone), status: row.status, roles: row.roles, createdAt: iso(row.created_at) };
  }

  private passkey(row: PasskeyRow): StoredPasskey {
    return {
      credentialId: row.credential_id,
      partyId: row.party_id,
      publicKey: row.public_key,
      counter: Number(row.counter),
      deviceId: row.device_id,
      deviceName: this.pii.open(row.device_name_sealed, COL.passkeyDeviceName),
      createdAt: iso(row.created_at),
      ...(row.last_used_at ? { lastUsedAt: iso(row.last_used_at) } : {}),
    };
  }
}

/** A `Database` on an open transaction: its `transaction` is a savepoint, so an inner failure undoes only its own writes and is re-thrown. */
function nested(tx: SqlClient): Database {
  return {
    query: (text, params) => tx.query(text, params),
    async transaction<T>(fn: (inner: SqlClient) => Promise<T>): Promise<T> {
      await tx.query('savepoint identity_nested');
      try {
        const out = await fn(tx);
        await tx.query('release savepoint identity_nested');
        return out;
      } catch (e) {
        await tx.query('rollback to savepoint identity_nested');
        throw e;
      }
    },
  };
}

interface FlowTokenRow { party_id: string; refresh_token_sealed: Uint8Array | null }
const flowToken = (row: FlowTokenRow): FlowToken[] => (row.refresh_token_sealed ? [{ partyId: row.party_id, refreshTokenSealed: row.refresh_token_sealed }] : []);

function session(row: SessionRow): SessionFamily {
  return {
    sessionId: row.session_id,
    partyId: row.party_id,
    deviceId: row.device_id,
    roles: row.roles,
    currentRefreshHash: row.current_refresh_hash,
    rotatedHashes: row.rotated,
    createdAt: iso(row.created_at),
    refreshExpiresAt: iso(row.refresh_expires_at),
    ...(row.revoked_at ? { revokedAt: iso(row.revoked_at) } : {}),
    ...(row.revoked_reason ? { revokedReason: row.revoked_reason } : {}),
  };
}
