// Staff IdP link (T-0789, REQ-AUTH-008): maps an institution's IdP subject (`OrgIdentity.subject`, `ScimEvent.subject`) to a
// staff party, so a directory event can find who to deprovision. Dark: no route and no flag read here; the callers are T-0790
// (find) and T-0792 (link).
// - The IdP's subject is the key, never an email address: an address an attacker controls IdP-side must not reach a staff row.
// - Only ACTIVE staff of that institution can be linked. A subject has one live party; a party has one live link, so it cannot
//   sit in two institutions. A repeat of the same link is a no-op.
// - Insert-only: unlink sets `unlinked_at`; a later link is a new row. The grants allow nothing else.
// - Every link and unlink writes an audit row. The subject is not copied into it, only the party and institution.
import { createHash } from 'node:crypto';
import { DomainError, isUuidShape, uuidv7 } from '@zuz/domain';
import { inTx } from '../admin/institutions.ts';
import type { AuditService } from '../audit/service.ts';
import type { Database, SqlClient } from '../db.ts';
import { iso } from '../dates.ts';

export interface StaffIdpLink {
  id: string;
  institutionId: string;
  subject: string;
  partyId: string;
  linkedAt: string;
}

export interface LinkActor {
  actorId: string;
  actorRole: string;
}

interface LinkRow {
  id: string;
  institution_id: string;
  idp_subject: string;
  party_id: string;
  linked_at: string | Date;
}

const COLUMNS = 'id, institution_id, idp_subject, party_id, linked_at';
const view = (r: LinkRow): StaffIdpLink => ({ id: r.id, institutionId: r.institution_id, subject: r.idp_subject, partyId: r.party_id, linkedAt: iso(r.linked_at) });
// eslint-disable-next-line no-control-regex
const BAD_SUBJECT = /[\u0000-\u001F\u007F]/;

/** `String.prototype.isWellFormed` (Node 20+) without the es2024 lib: true when no UTF-16 surrogate is unpaired. */
export const isWellFormed = (text: string): boolean => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);

/** The shape rule alone, so a caller can refuse before it writes anything (T-1122): 1 to 255 characters, not blank, no control characters, no lone surrogate (T-1129: Postgres would fold it to U+FFFD and two subjects would collide). */
export const isValidSubject = (subject: unknown): subject is string => typeof subject === 'string' && !!subject.trim() && subject.length <= 255 && !BAD_SUBJECT.test(subject) && isWellFormed(subject);

/** The subject comes from an IdP: untrusted text, kept exactly as given and only checked for shape. */
export const checkedSubject = (subject: string): string => {
  if (!isValidSubject(subject)) throw new DomainError('VALIDATION_FAILED', 'The IdP subject must be 1 to 255 characters, without control characters');
  return subject;
};

/** A transaction-level advisory key in the one-bigint keyspace (apart from the audit chain's two-int4 key): the first 64 bits of a SHA-256. */
export const linkLockKey = (kind: 'subject' | 'party', ...parts: string[]): string =>
  BigInt.asIntN(64, BigInt(`0x${createHash('sha256').update(`staff-sso-link:${kind}:${parts.join('\n')}`).digest('hex').slice(0, 16)}`)).toString();

const notLinkedHere = (): DomainError => new DomainError('NOT_FOUND', 'No IdP link of this person at this institution');

export interface StaffIdpLinksDeps {
  db: Database;
  audit: AuditService;
}

export class StaffIdpLinks {
  private readonly d: StaffIdpLinksDeps;
  constructor(deps: StaffIdpLinksDeps) {
    this.d = deps;
  }

  /** Links `subject` to an active staff member of the institution, once; the same link again returns the existing one. `tx` runs it, audit row included, in the caller's transaction. */
  async link(institutionId: string, subject: string, partyId: string, actor: LinkActor, now: Date, tx?: Database): Promise<StaffIdpLink> {
    checkedSubject(subject);
    const db = tx ?? this.d.db;
    const staff = await db.query('select 1 from org.staff where party_id = $1 and institution_id = $2 and active', [partyId, institutionId]);
    if (!staff.rowCount) throw new DomainError('NOT_FOUND', 'Not active staff of this institution');
    const id = uuidv7(now);
    const inserted = await db.query<LinkRow>(`insert into org.staff_idp_link (id, institution_id, idp_subject, party_id, linked_at) values ($1, $2, $3, $4, $5) on conflict do nothing returning ${COLUMNS}`, [id, institutionId, subject, partyId, now]);
    if (inserted.rows[0]) {
      await this.d.audit.record({ actorId: actor.actorId, actorRole: actor.actorRole, action: 'institution.staff.idp_link', subject: partyId, reason: 'Linked a staff member to an IdP identity', payload: { institutionId, linkId: id } }, now, tx);
      return view(inserted.rows[0]);
    }
    // A live row already holds the subject or the party: the same pair is a repeat, anything else a conflict.
    const same = await db.query<LinkRow>(`select ${COLUMNS} from org.staff_idp_link where institution_id = $1 and idp_subject = $2 and party_id = $3 and unlinked_at is null`, [institutionId, subject, partyId]);
    if (same.rows[0]) return view(same.rows[0]);
    throw new DomainError('IDEMPOTENCY_CONFLICT', 'This IdP subject or staff member is already linked');
  }

  /** The party a live link points to, or undefined. A subject that fails the shape rule never matches: the driver would fold a lone surrogate to U+FFFD and hit another person's link (T-1129). */
  async find(institutionId: string, subject: string): Promise<string | undefined> {
    if (!isValidSubject(subject)) return undefined;
    const r = await this.d.db.query<{ party_id: string }>('select party_id from org.staff_idp_link where institution_id = $1 and idp_subject = $2 and unlinked_at is null', [institutionId, subject]);
    return r.rows[0]?.party_id;
  }

  /** Ends the live link; false when there was none. The row stays. */
  async unlink(institutionId: string, subject: string, actor: LinkActor, now: Date): Promise<boolean> {
    if (!isValidSubject(subject)) return false;
    const r = await this.d.db.query<{ id: string; party_id: string }>('update org.staff_idp_link set unlinked_at = $3 where institution_id = $1 and idp_subject = $2 and unlinked_at is null returning id, party_id', [institutionId, subject, now]);
    const row = r.rows[0];
    if (!row) return false;
    await this.d.audit.record({ actorId: actor.actorId, actorRole: actor.actorRole, action: 'institution.staff.idp_unlink', subject: row.party_id, reason: 'Unlinked a staff member from an IdP identity', payload: { institutionId, linkId: row.id } }, now);
    return true;
  }

  /** Holds the party's link key to the end of `tx`. A link completion takes it before the account row, and so does every other holder of both. */
  async lockParty(tx: SqlClient, partyId: string): Promise<void> {
    await tx.query('select pg_advisory_xact_lock($1::bigint)', [linkLockKey('party', partyId.toLowerCase())]);
  }

  /**
   * Ends the party's live link in this institution inside `tx`, whose caller holds the party's link key, and answers what writes the end's audit
   * row, for the caller to run last; undefined when no link was live. The link ends no earlier than it began.
   */
  async endLive(institutionId: string, partyId: string, actor: LinkActor, now: Date, reason: string, tx: SqlClient): Promise<(() => Promise<unknown>) | undefined> {
    const [inst, party] = [institutionId.toLowerCase(), partyId.toLowerCase()];
    const ended = (await tx.query<{ id: string }>('update org.staff_idp_link set unlinked_at = greatest(linked_at, $3) where institution_id = $1 and party_id = $2 and unlinked_at is null returning id', [inst, party, now])).rows[0];
    return ended && (() => this.d.audit.record({ actorId: actor.actorId, actorRole: actor.actorRole, action: 'institution.staff.idp_unlink', subject: party, reason, payload: { institutionId: inst, linkId: ended.id } }, now, inTx(tx)));
  }

  /**
   * Ends the party's live link, at whichever institution, inside `tx` (T-2121, a closed account): takes the party's link key first, then
   * answers as `endLive` does.
   */
  async endParty(partyId: string, actor: LinkActor, now: Date, reason: string, tx: SqlClient): Promise<(() => Promise<unknown>) | undefined> {
    await this.lockParty(tx, partyId);
    const live = (await tx.query<{ institution_id: string }>('select institution_id from org.staff_idp_link where party_id = $1 and unlinked_at is null', [partyId.toLowerCase()])).rows[0];
    return live && this.endLive(live.institution_id, partyId, actor, now, reason, tx);
  }

  /**
   * Ends the party's live link in this institution, whatever its subject, with its audit row in one transaction (T-1816). False when the link
   * was ended before, and then nothing is written; NOT_FOUND when the party never had one here. The link ends no earlier than it began.
   * The party's link key comes first (T-2110): a link completion holds it, so this waits for one under way and then ends the link it wrote.
   */
  async unlinkParty(institutionId: string, partyId: string, actor: LinkActor, now: Date, reason: string): Promise<boolean> {
    if (!isUuidShape(institutionId) || !isUuidShape(partyId)) throw notLinkedHere();
    const [inst, party] = [institutionId.toLowerCase(), partyId.toLowerCase()];
    return this.d.db.transaction(async (tx) => {
      await this.lockParty(tx, party);
      const record = await this.endLive(inst, party, actor, now, reason, tx);
      if (record) {
        await record();
        return true;
      }
      if (!(await tx.query('select 1 from org.staff_idp_link where institution_id = $1 and party_id = $2 limit 1', [inst, party])).rowCount) throw notLinkedHere();
      return false;
    });
  }
}
