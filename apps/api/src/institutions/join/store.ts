// Join requests (T-2074, REQ-INS-031): the only writer of `org.join_request`. No route and no flag is read here.
// - A link token and a page session come in as text and are stored as their SHA-256 only. The phone, names, email, date of birth and
//   category are sealed under their own column's name; the category is checked against the closed list first, as the database cannot. Nothing here logs, and no error carries a value.
// - Every move is one conditional update on the caller's transaction and answers whether it won, so of two callers one does. The database
//   refuses any other move (`join_request_guard`) and an ended row with personal data left in it.
// - A page operation finds its request by the token's hash, so a replaced link matches nothing. A staff operation names the institution too.
// - `invited` (T-2301) is an ended status too; the invite itself is `linkInvite`'s, in `../invites.ts`.
// - Locks: the request row, then its `org.member` row.
import { createHash } from 'node:crypto';
import { DomainError, uuidv7 } from '@zuz/domain';
import type { PiiCipher } from '../../crypto/pii.ts';
import type { Database, SqlClient } from '../../db.ts';
import { RECIPIENT_CATEGORIES } from '../../identity/recipient-profile.ts';

export const LINK_DAYS = 7;
export const DECISION_DAYS = 30;
export const SESSION_MINUTES = 30;
export const MAX_CODE_STARTS = 5;
/** What replaces the name staff typed when the person did not join. */
export const NOT_JOINED_NAME = 'Not joined';

/** The PII cipher's context of each sealed column. */
export const JOIN_PII = {
  phone: 'org.join_request.phone',
  firstName: 'org.join_request.first_name',
  lastName: 'org.join_request.last_name',
  email: 'org.join_request.email',
  dateOfBirth: 'org.join_request.date_of_birth',
  category: 'org.join_request.category',
} as const;

export type JoinStatus = 'open' | 'submitted' | 'approved' | 'refused' | 'expired' | 'invited';
export interface JoinRequest {
  id: string;
  institutionId: string;
  memberId: string;
  status: JoinStatus;
  linkExpiresAt: Date;
}
export interface JoinDetails {
  firstName: string;
  lastName: string;
  email: string;
  dateOfBirth: string;
  category: string;
  noticeVersion: string;
}

interface Row {
  id: string;
  institution_id: string;
  member_id: string;
  status: JoinStatus;
  link_expires_at: string | Date;
}
interface DetailsRow {
  phone: Uint8Array;
  first_name: Uint8Array;
  last_name: Uint8Array;
  email: Uint8Array;
  date_of_birth: Uint8Array;
  category: Uint8Array;
  notice_version: string;
}

const COLUMNS = 'id, institution_id, member_id, status, link_expires_at';
const CLEARED = 'phone = null, first_name = null, last_name = null, email = null, date_of_birth = null, category = null, notice_version = null, session_hash = null, session_expires_at = null';
/** For the requests a CTE named `ended` has ended. A member row that has an account is left alone. */
const MEMBER_NOT_JOINED = `update org.member m set status = 'removed', member_name = '${NOT_JOINED_NAME}', updated_at = $1 from ended where m.id = ended.member_id and m.member_party_id is null`;
const DAY_MS = 86_400_000;
const plus = (at: Date, ms: number): Date => new Date(at.getTime() + ms);
const linkEnd = (now: Date): Date => plus(now, LINK_DAYS * DAY_MS);
/** A request submitted at or before this is out of time for a decision. */
const decisionCutoff = (now: Date): Date => plus(now, -DECISION_DAYS * DAY_MS);
const sha256 = (secret: string): Buffer => createHash('sha256').update(secret, 'utf8').digest();
const view = (r: Row): JoinRequest => ({ id: r.id, institutionId: r.institution_id, memberId: r.member_id, status: r.status, linkExpiresAt: new Date(r.link_expires_at) });

export class JoinRequestStore {
  private readonly db: Database;
  private readonly pii: PiiCipher;
  constructor(db: Database, pii: PiiCipher) {
    this.db = db;
    this.pii = pii;
  }

  /** Adds the `invited` member and its `open` request in one statement; a repeat of the key answers the first request and adds neither. */
  async create(tx: SqlClient, input: { institutionId: string; memberName: string; createdBy: string; idempotencyKey: string; token: string }, now: Date): Promise<{ request: JoinRequest; created: boolean }> {
    const made = await tx.query<Row>(
      `with request as (
         insert into org.join_request (id, institution_id, member_id, created_by, idempotency_key, token_hash, link_expires_at, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (institution_id, idempotency_key) do nothing returning ${COLUMNS}
       ), member as (
         insert into org.member (id, institution_id, member_name, status, created_at, updated_at)
         select member_id, institution_id, $9, 'invited', $8, $8 from request
       ) select ${COLUMNS} from request`,
      [uuidv7(now), input.institutionId, uuidv7(now), input.createdBy, input.idempotencyKey, sha256(input.token), linkEnd(now), now, input.memberName],
    );
    if (made.rows[0]) return { request: view(made.rows[0]), created: true };
    const first = await tx.query<Row>(`select ${COLUMNS} from org.join_request where institution_id = $1 and idempotency_key = $2`, [input.institutionId, input.idempotencyKey]);
    if (!first.rows[0]) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The join request could not be created; try again');
    return { request: view(first.rows[0]), created: false };
  }

  /** The request of this institution, locked to the end of the caller's transaction. */
  async lock(tx: SqlClient, institutionId: string, id: string): Promise<JoinRequest | undefined> {
    const r = await tx.query<Row>(`select ${COLUMNS} from org.join_request where id = $1 and institution_id = $2 for update`, [id, institutionId]);
    return r.rows[0] && view(r.rows[0]);
  }

  /** The `open` request of a link within its days, and whether `session` is its live page session. Undefined for every dead link alike. */
  async live(tx: SqlClient, token: string, now: Date, session?: string): Promise<(JoinRequest & { sessionLive: boolean }) | undefined> {
    const r = await tx.query<Row & { session_live: boolean }>(
      `select ${COLUMNS}, coalesce(session_hash = $3 and session_expires_at > $2, false) as session_live from org.join_request where token_hash = $1 and status = 'open' and link_expires_at > $2`,
      [sha256(token), now, session === undefined ? null : sha256(session)],
    );
    return r.rows[0] && { ...view(r.rows[0]), sessionLive: r.rows[0].session_live };
  }

  /** The opened details of a `submitted` request; undefined once it has ended. */
  async details(tx: SqlClient, institutionId: string, id: string): Promise<(JoinDetails & { phone: string }) | undefined> {
    const r = await tx.query<DetailsRow>(`select phone, first_name, last_name, email, date_of_birth, category, notice_version from org.join_request where id = $1 and institution_id = $2 and status = 'submitted'`, [id, institutionId]);
    const d = r.rows[0];
    return d && {
      phone: this.pii.open(d.phone, JOIN_PII.phone),
      firstName: this.pii.open(d.first_name, JOIN_PII.firstName),
      lastName: this.pii.open(d.last_name, JOIN_PII.lastName),
      email: this.pii.open(d.email, JOIN_PII.email),
      dateOfBirth: this.pii.open(d.date_of_birth, JOIN_PII.dateOfBirth),
      category: this.pii.open(d.category, JOIN_PII.category),
      noticeVersion: d.notice_version,
    };
  }

  /** A new link for an `open` request: the earlier link, its page session and its phone go, and the days and the code count start again. */
  renew(tx: SqlClient, institutionId: string, id: string, token: string, now: Date): Promise<boolean> {
    return this.won(tx, `update org.join_request set token_hash = $3, link_expires_at = $4, code_starts = 0, phone = null, session_hash = null, session_expires_at = null where id = $1 and institution_id = $2 and status = 'open'`, [id, institutionId, sha256(token), linkEnd(now)]);
  }

  /** Takes one of the link's code starts; false when they are used up or the link is dead. */
  takeCodeStart(tx: SqlClient, token: string, now: Date): Promise<boolean> {
    return this.won(tx, `update org.join_request set code_starts = code_starts + 1 where token_hash = $1 and status = 'open' and link_expires_at > $2 and code_starts < $3`, [sha256(token), now, MAX_CODE_STARTS]);
  }

  /** Stores the confirmed phone with a new page session; both replace the earlier ones. */
  confirmPhone(tx: SqlClient, token: string, confirmed: { phone: string; session: string }, now: Date): Promise<boolean> {
    return this.won(tx, `update org.join_request set phone = $3, session_hash = $4, session_expires_at = $5 where token_hash = $1 and status = 'open' and link_expires_at > $2`, [sha256(token), now, this.pii.seal(confirmed.phone, JOIN_PII.phone), sha256(confirmed.session), plus(now, SESSION_MINUTES * 60_000)]);
  }

  /** Ends the live page session now. The phone stays until the next `expireDue`, or a new confirmation. */
  endSession(tx: SqlClient, token: string, session: string, now: Date): Promise<boolean> {
    return this.won(tx, `update org.join_request set session_expires_at = $2 where token_hash = $1 and status = 'open' and session_hash = $3 and session_expires_at > $2`, [sha256(token), now, sha256(session)]);
  }

  /** `open` to `submitted`, for the holder of the live link and its live page session. Both are used up by it. */
  async submit(tx: SqlClient, token: string, session: string, d: JoinDetails, now: Date): Promise<boolean> {
    if (!(RECIPIENT_CATEGORIES as readonly string[]).includes(d.category)) throw new DomainError('VALIDATION_FAILED', 'category is not one of the listed ones', { field: 'category' });
    return this.won(
      tx,
      `update org.join_request set status = 'submitted', submitted_at = $2, session_hash = null, session_expires_at = null, first_name = $4, last_name = $5, email = $6, date_of_birth = $7, category = $8, notice_version = $9
        where token_hash = $1 and status = 'open' and link_expires_at > $2 and session_hash = $3 and session_expires_at > $2`,
      [sha256(token), now, sha256(session), this.pii.seal(d.firstName, JOIN_PII.firstName), this.pii.seal(d.lastName, JOIN_PII.lastName), this.pii.seal(d.email, JOIN_PII.email), this.pii.seal(d.dateOfBirth, JOIN_PII.dateOfBirth), this.pii.seal(d.category, JOIN_PII.category), d.noticeVersion],
    );
  }

  /** `submitted` to `approved`, within its 30 days. The member row is the caller's to change. */
  approve(tx: SqlClient, institutionId: string, id: string, decidedBy: string, now: Date): Promise<boolean> {
    return this.won(tx, `update org.join_request set status = 'approved', decided_at = $3, decided_by = $4, ${CLEARED} where id = $1 and institution_id = $2 and status = 'submitted' and submitted_at > $5`, [id, institutionId, now, decidedBy, decisionCutoff(now)]);
  }

  /** `submitted` to `invited`, within the same 30 days: the person takes the place with the account they have. The member row stays as it is. */
  invite(tx: SqlClient, institutionId: string, id: string, decidedBy: string, now: Date): Promise<boolean> {
    return this.won(tx, `update org.join_request set status = 'invited', decided_at = $3, decided_by = $4, ${CLEARED} where id = $1 and institution_id = $2 and status = 'submitted' and submitted_at > $5`, [id, institutionId, now, decidedBy, decisionCutoff(now)]);
  }

  /** `open` or `submitted` to `refused`; its member row becomes `removed`, with the fixed name. */
  async refuse(tx: SqlClient, institutionId: string, id: string, decidedBy: string, now: Date): Promise<boolean> {
    const r = await tx.query<{ n: number }>(
      `with ended as (
         update org.join_request set status = 'refused', decided_at = $1, decided_by = $4, ${CLEARED}
          where id = $2 and institution_id = $3 and status in ('open', 'submitted') returning member_id
       ), member as (${MEMBER_NOT_JOINED}) select count(*)::int as n from ended`,
      [now, id, institutionId, decidedBy],
    );
    return r.rows[0]!.n === 1;
  }

  /**
   * Ends what is out of time, then clears the phone of the `open` requests whose page session has ended. It takes at most `limit` rows of
   * both kinds together and answers how many requests it ended. A row another caller holds is skipped, and is looked at again next time.
   */
  expireDue(now: Date, limit: number): Promise<number> {
    return this.db.transaction(async (tx) => {
      const r = await tx.query<{ n: number }>(
        `with due as (
           select id from org.join_request where (status = 'open' and link_expires_at <= $1) or (status = 'submitted' and submitted_at <= $2)
            order by id limit $3 for update skip locked
         ), ended as (
           update org.join_request r set status = 'expired', decided_at = $1, ${CLEARED} from due where r.id = due.id returning r.member_id
         ), member as (${MEMBER_NOT_JOINED}) select count(*)::int as n from ended`,
        [now, decisionCutoff(now), limit],
      );
      const ended = r.rows[0]!.n;
      await tx.query(
        `with due as (
           select id from org.join_request where status = 'open' and session_expires_at <= $1 order by id limit $2 for update skip locked
         ) update org.join_request r set phone = null, session_hash = null, session_expires_at = null from due where r.id = due.id`,
        [now, limit - ended],
      );
      return ended;
    });
  }

  private async won(tx: SqlClient, sql: string, params: readonly unknown[]): Promise<boolean> {
    return (await tx.query(sql, params)).rowCount === 1;
  }
}
