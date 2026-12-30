// Institution onboarding (T-0924, REQ-ADM-004): Zuz admins create institutions and make signed-up
// members their staff. The staff role applies at once; finance and admin move money or people, so they
// open a staff_grant approval that a second, different admin must approve before the role lands. Every
// change is audited against the member's party id, so Customer 360 shows it. Removal deactivates the
// org.staff row, which every institution handler checks per request, so institution actions stop at
// once; the org_* role leaves the member's token at their next sign-in.
// T-1932: a removal ends the person's open staff grants of that institution in the same transaction as
// the row. A grant change, an approval, a proposal and a removal of one person each take that person's
// lock before any row, then the approval rows, then the staff row (then the audit chain); the token role
// lives outside SQL and follows the row after the commit.
// T-2120, T-2250: an account closure, a directory removal, and a team change that removes or demotes an
// admin, take the institution's admin lock before the person's, and count the other admins behind it.
// T-2121: a grant, its approval and an accepted invite read the account's status again under the person's
// lock and are refused for a closed account.
// T-2155: a removal or a lower role that leaves the institution with no active admin is made only when the
// request says `leavesNoAdmin`; a grant keeps the proposer's word for its approval. The count is read behind
// the institution's admin lock, then the person's, in the transaction that writes.
import { createHash } from 'node:crypto';
import { DomainError, isUuidShape, uuidv7, uuidv7Time } from '@zuz/domain';
import { ownApprovalNote } from '../approvals/own-approval.ts';
import type { ApprovalRequest, ApprovalService, Approver } from '../approvals/service.ts';
import type { AuditService } from '../audit/service.ts';
import { inGoodStanding } from '../auth/recovery.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import type { TokenService } from '../auth/tokens.ts';
import { isPgError, PG, type Database, type SqlClient } from '../db.ts';
import type { StaffIdpLinks } from '../institutions/staff-idp-link.ts';
import { created, ok, requireIdempotencyKey, route, type Handler } from '../http.ts';
import { maskPhone } from './customers.ts';
import { approvalBody } from './handlers.ts';
import { requireStaff, staffActor } from './staff-token.ts';
import { iso } from '../dates.ts';

export const STAFF_ROLES = ['staff', 'finance', 'admin'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];
export type InstitutionMarket = 'US' | 'IL';

/** The token role each institution role carries; institution handlers check these. */
export const ORG_ROLE: Record<StaffRole, string> = { staff: 'org_staff', finance: 'org_finance', admin: 'org_admin' };

export interface AdminInstitution {
  id: string;
  name: string;
  market: InstitutionMarket;
  createdAt: string;
  activeStaff: number;
}

export interface InstitutionStaffMember {
  partyId: string;
  institutionId: string;
  role: StaffRole;
  active: boolean;
  createdAt: string;
  phoneMasked?: string;
  /** Whether the person has a live IdP link at this institution; set in the staff list only (T-1816). */
  ssoLinked?: boolean;
}

export interface StaffAssignment {
  staff?: InstitutionStaffMember;
  grant?: ApprovalRequest;
}

interface GrantPayload {
  institutionId: string;
  partyId: string;
  role: StaffRole;
  reason: string;
  /** The proposer asked for the role also if it leaves the institution with no active admin. */
  leavesNoAdmin?: boolean;
}

interface StaffRow {
  party_id: string;
  institution_id: string;
  role: StaffRole;
  active: boolean;
  created_at: string | Date;
}

const MAX_NAME = 120;
const MAX_REASON = 500;

/** The audit service wants a Database; inside a transaction the client is the transaction. */
export const inTx = (tx: SqlClient): Database => ({ query: tx.query, transaction: async (fn) => fn(tx) });
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** One lock per person (or per assignment key), held to the end of the transaction. It is taken before any row. */
export async function lockStaffPerson(tx: SqlClient, id: string): Promise<void> {
  await tx.query(`select pg_advisory_xact_lock(hashtextextended('institution-staff:' || $1::text, 0))`, [id.toLowerCase()]);
}

/** One lock per institution for who its admins are (T-2120), held to the end of the transaction. It is taken before the person's lock. */
export const lockInstitutionAdmins = (tx: SqlClient, institutionId: string): Promise<void> => lockStaffPerson(tx, `admins:${institutionId}`);

/**
 * 409 for a closed account (T-2121). Read behind the person's lock, or behind the account row held shared: a closure takes both before it
 * closes, and ends the staff row after.
 */
export async function refuseClosedAccount(db: Pick<SqlClient, 'query'>, partyId: string): Promise<void> {
  const r = await db.query<{ status: string }>('select status::text as status from identity.user_account where party_id = $1', [partyId]);
  if (r.rows[0]?.status === 'closed') throw new DomainError('IDEMPOTENCY_CONFLICT', "The member's account is closed");
}

/** The institution's active admins besides `partyId`. An active admin is an active `org.staff` row with role `admin` whose account is not `closed`. */
export async function otherActiveAdmins(db: Pick<SqlClient, 'query'>, institutionId: string, partyId: string): Promise<number> {
  const r = await db.query<{ n: number }>(
    `select count(*)::int as n from org.staff s where s.institution_id = $1 and s.active and s.role = 'admin' and s.party_id <> $2
        and not exists (select 1 from identity.user_account u where u.party_id = s.party_id and u.status = 'closed')`,
    [institutionId, partyId],
  );
  return r.rows[0]!.n;
}

/**
 * Whether taking this person out of the admin role leaves the institution with no active admin; `false` for someone who is not its admin.
 * When it does and the request did not say so, 409 `last_admin`. Read in the change's transaction, behind the institution's admin lock and
 * the person's lock.
 */
async function takesLastAdmin(tx: SqlClient, institutionId: string, partyId: string, said: boolean): Promise<boolean> {
  const seat = await tx.query(`select 1 from org.staff where party_id = $1 and institution_id = $2 and active and role = 'admin'`, [partyId, institutionId]);
  if (!seat.rowCount || (await otherActiveAdmins(tx, institutionId, partyId))) return false;
  if (!said) throw new DomainError('IDEMPOTENCY_CONFLICT', "This is the institution's only active admin", { reason: 'last_admin' });
  return true;
}

/**
 * A removal's SQL half, also of a person already removed: the person's open grants of this institution end, and an active row goes inactive.
 * `row` is the row this call deactivated, `ended` the grants it ended. Someone with no row at this institution is left as they are.
 */
export async function removeStaffRow(tx: SqlClient, approvals: ApprovalService, institutionId: string, partyId: string, now: Date): Promise<{ row?: StaffRow; ended: string[] }> {
  await lockStaffPerson(tx, partyId);
  if (!(await tx.query('select 1 from org.staff where party_id = $1 and institution_id = $2', [partyId, institutionId])).rowCount) return { ended: [] };
  const open = await tx.query<{ id: string }>(
    `select id from ops.approval_request where kind = 'staff_grant' and status in ('pending','awaiting_second_approval')
      and lower(payload->>'institutionId') = lower($1) and lower(payload->>'partyId') = lower($2) order by id for update`,
    [institutionId, partyId],
  );
  for (const g of open.rows) await approvals.expire(g.id, now, tx);
  const r = await tx.query<StaffRow>('update org.staff set active = false where party_id = $1 and institution_id = $2 and active returning party_id, institution_id, role, active, created_at', [partyId, institutionId]);
  return { ...(r.rows[0] ? { row: r.rows[0] } : {}), ended: open.rows.map((g) => g.id) };
}

/** How far before a grant's own time its audit lines are looked for: more than the clocks of two writers differ. */
const CLOCK_SLACK_MS = 3_600_000;

/**
 * The approval's check (`decide`'s `check`): 409 when the grant's person was removed from its institution after it was proposed. The order is
 * the audit chain's `seq`: a removal line after the grant's own propose line. The unique index on `id` (a time-ordered uuid) bounds the read.
 */
export async function refuseRemovedSince(grant: ApprovalRequest, tx: SqlClient): Promise<void> {
  const p = grant.payload as unknown as GrantPayload;
  const ms = Math.max(0, uuidv7Time(grant.id) - CLOCK_SLACK_MS).toString(16).padStart(12, '0');
  const floor = `${ms.slice(0, 8)}-${ms.slice(8)}-0000-0000-000000000000`;
  const r = await tx.query(
    `select 1 from audit.entry where id >= $1 and subject = $2 and action in ('institution.staff.remove', 'institution.staff.deprovision') and lower(payload->>'institutionId') = lower($3)
      and seq > (select seq from audit.entry where id >= $1 and action = 'institution.staff.propose' and payload->>'grantId' = $4 order by seq limit 1) limit 1`,
    [floor, p.partyId, p.institutionId, grant.id],
  );
  if (r.rowCount) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This member was removed after the role was proposed');
}

/** Sets the account's `org_*` role to `role` (none when undefined); writes only when it differs. */
export async function writeOrgRole(identity: Pick<IdentityRepository, 'findUser' | 'setUserRoles'>, partyId: string, role: StaffRole | undefined): Promise<void> {
  const user = await identity.findUser(partyId);
  if (!user) return;
  const held = user.roles.filter((r) => r.startsWith('org_'));
  const want = role ? [ORG_ROLE[role]] : [];
  if (held.join() === want.join()) return;
  await identity.setUserRoles(partyId, [...user.roles.filter((r) => !r.startsWith('org_')), ...want]);
}

/** How many times one follow writes the role before it gives up on a row that keeps changing. */
const MAX_ROLE_WRITES = 3;

/**
 * The token role follows the active staff row, after the commit that changed it. The row is read again after each write, until the row the
 * write followed is unchanged. True when the person is still active staff. A row still changing after `MAX_ROLE_WRITES` writes leaves no
 * institution role (the next SSO sign-in heals it) and answers 409: the same request sent again completes it.
 */
export async function followStaffRole(db: SqlClient, identity: Pick<IdentityRepository, 'findUser' | 'setUserRoles'>, partyId: string): Promise<boolean> {
  const held = async () => (await db.query<{ role: StaffRole }>('select role from org.staff where party_id = $1 and active', [partyId])).rows[0]?.role;
  let role = await held();
  for (let write = 0; write < MAX_ROLE_WRITES; write += 1) {
    await writeOrgRole(identity, partyId, role);
    const after = await held();
    if (after === role) return after !== undefined;
    role = after;
  }
  await writeOrgRole(identity, partyId, undefined);
  throw new DomainError('IDEMPOTENCY_CONFLICT', "This member's role is changing; send the request again");
}

/** Whether this person gave the second approval of an approved grant: their request sent again completes it. */
export async function approvedBy(db: SqlClient, grant: ApprovalRequest, partyId: string): Promise<boolean> {
  if (grant.status !== 'approved' || grant.requestedBy === partyId) return false;
  return (await db.query(`select 1 from ops.approval_decision where request_id = $1 and decided_by = $2 and decision = 'approve'`, [grant.id, partyId])).rowCount > 0;
}
const toStaff = (r: StaffRow): InstitutionStaffMember => ({ partyId: r.party_id, institutionId: r.institution_id, role: r.role, active: r.active, createdAt: iso(r.created_at) });

function requireReason(reason: unknown): string {
  const r = typeof reason === 'string' ? reason.trim() : '';
  if (!r || r.length > MAX_REASON) throw new DomainError('VALIDATION_FAILED', `A reason of 1 to ${MAX_REASON} characters is required`);
  return r;
}

export class InstitutionAdmin {
  private readonly db: Database;
  private readonly identity: IdentityRepository;
  private readonly approvals: ApprovalService;
  private readonly audit: AuditService;
  constructor(db: Database, identity: IdentityRepository, approvals: ApprovalService, audit: AuditService) {
    this.db = db;
    this.identity = identity;
    this.approvals = approvals;
    this.audit = audit;
  }

  /** Creates the institution once per key; a retry with the same key and body answers the same institution. */
  async create(input: { idempotencyKey: string; name: unknown; market: unknown; reason: unknown }, actor: Approver, now: Date): Promise<AdminInstitution> {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > MAX_NAME) throw new DomainError('VALIDATION_FAILED', `name must be 1 to ${MAX_NAME} characters`);
    if (input.market !== 'US' && input.market !== 'IL') throw new DomainError('VALIDATION_FAILED', 'market must be US or IL');
    const market = input.market;
    const reason = requireReason(input.reason);
    const replay = async (): Promise<AdminInstitution | undefined> => {
      const r = await this.db.query<{ institution_id: string }>('select institution_id from org.institution_onboarding where idempotency_key = $1', [input.idempotencyKey]);
      const id = r.rows[0]?.institution_id;
      if (!id) return undefined;
      const i = (await this.get(id))!;
      if (i.name !== name || i.market !== market) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This key created a different institution');
      return i;
    };
    const seen = await replay();
    if (seen) return seen;
    const id = uuidv7(now);
    try {
      await this.db.transaction(async (tx) => {
        await tx.query('insert into org.institution (id, name, market, created_at) values ($1, $2, $3, $4)', [id, name, market, now]);
        await tx.query('insert into org.institution_onboarding (idempotency_key, institution_id, created_by, created_at) values ($1, $2, $3, $4)', [input.idempotencyKey, id, actor.partyId, now]);
        await this.audit.record({ actorId: actor.partyId, actorRole: actor.role, action: 'institution.create', subject: id, reason, after: { name, market } }, now, inTx(tx));
      });
    } catch (e) {
      // A concurrent create with the same key won; answer what it made.
      if (isPgError(e, PG.UNIQUE_VIOLATION)) {
        const won = await replay();
        if (won) return won;
      }
      throw e;
    }
    return (await this.get(id))!;
  }

  async list(): Promise<AdminInstitution[]> {
    const r = await this.db.query<{ id: string; name: string; market: InstitutionMarket; created_at: string | Date; active_staff: number }>(
      `select i.id, i.name, i.market, i.created_at, (select count(*)::int from org.staff s where s.institution_id = i.id and s.active) as active_staff
         from org.institution i order by i.created_at, i.name limit 500`,
    );
    return r.rows.map((x) => ({ id: x.id, name: x.name, market: x.market, createdAt: iso(x.created_at), activeStaff: x.active_staff }));
  }

  async get(id: string): Promise<AdminInstitution | undefined> {
    if (!isUuidShape(id)) return undefined;
    const r = await this.db.query<{ id: string; name: string; market: InstitutionMarket; created_at: string | Date; active_staff: number }>(
      `select i.id, i.name, i.market, i.created_at, (select count(*)::int from org.staff s where s.institution_id = i.id and s.active) as active_staff
         from org.institution i where i.id = $1`,
      [id],
    );
    const x = r.rows[0];
    return x ? { id: x.id, name: x.name, market: x.market, createdAt: iso(x.created_at), activeStaff: x.active_staff } : undefined;
  }

  /** The institution's staff, active first, and the finance/admin grants still waiting for a second admin. */
  async staff(institutionId: string, now: Date): Promise<{ items: InstitutionStaffMember[]; pendingGrants: ApprovalRequest[] }> {
    await this.requireInstitution(institutionId);
    const rows = await this.db.query<StaffRow & { sso_linked: boolean }>(
      `select party_id, institution_id, role, active, created_at,
              exists (select 1 from org.staff_idp_link l where l.party_id = s.party_id and l.institution_id = s.institution_id and l.unlinked_at is null) as sso_linked
         from org.staff s where institution_id = $1 order by active desc, created_at, party_id`,
      [institutionId],
    );
    const users = await this.identity.findUsers(rows.rows.map((r) => r.party_id));
    const items = rows.rows.map((r) => {
      const user = users.get(r.party_id);
      return { ...toStaff(r), ssoLinked: r.sso_linked, ...(user ? { phoneMasked: maskPhone(user.phone) } : {}) };
    });
    const open = await this.db.query<{ id: string }>(
      `select id from ops.approval_request where kind = 'staff_grant' and status = 'awaiting_second_approval' and expires_at > $2 and payload->>'institutionId' = $1 order by created_at`,
      [institutionId, now],
    );
    const pendingGrants = (await Promise.all(open.rows.map((g) => this.approvals.get(g.id)))).filter((g): g is ApprovalRequest => !!g);
    return { items, pendingGrants };
  }

  /**
   * Makes a signed-up member the institution's staff. `staff` applies now; `finance` and `admin` open a
   * staff_grant with the proposer as its first approver. The key scopes the grant, so a retry answers
   * the same grant and a later re-grant (after a removal) opens a new one. The audit line keeps the
   * key's hash: a key is one (institution, person, role), and a `staff` repeat changes nothing.
   */
  async assign(input: { idempotencyKey: string; institutionId: string; partyId: unknown; role: unknown; reason: unknown; leavesNoAdmin?: unknown }, actor: Approver, now: Date): Promise<StaffAssignment> {
    const reason = requireReason(input.reason);
    if (typeof input.role !== 'string' || !(STAFF_ROLES as readonly string[]).includes(input.role)) throw new DomainError('VALIDATION_FAILED', 'role must be staff, finance or admin');
    if (typeof input.partyId !== 'string' || !isUuidShape(input.partyId)) throw new DomainError('VALIDATION_FAILED', 'partyId must be a uuid');
    const role = input.role as StaffRole;
    const partyId = input.partyId.toLowerCase();
    const institutionId = input.institutionId.toLowerCase();
    await this.requireInstitution(institutionId);
    const assignKeyHash = sha256(input.idempotencyKey);
    if (!(role === 'staff' && (await this.assigned(this.db, assignKeyHash)))) await this.requireAssignable(institutionId, partyId, now);

    const done = await this.db.transaction(async (tx): Promise<{ row?: StaffRow; repeat?: boolean; grant?: ApprovalRequest }> => {
      await lockStaffPerson(tx, `key:${assignKeyHash}`);
      if (role !== 'admin') await lockInstitutionAdmins(tx, institutionId);
      await lockStaffPerson(tx, partyId);
      const seen = await this.assigned(tx, assignKeyHash);
      if (seen && (seen.subject !== partyId || seen.payload.institutionId !== institutionId || seen.payload.role !== role)) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key made a different assignment');
      // A repeat of a staff key writes nothing, and answers what the first request did.
      if (!(role === 'staff' && seen)) await refuseClosedAccount(tx, partyId);
      // Asked of a new request only: a repeat under a key that already wrote changes nothing here.
      const said = input.leavesNoAdmin === true;
      const none = !seen && role !== 'admin' && (await takesLastAdmin(tx, institutionId, partyId, said));
      if (role === 'staff') {
        // A person has one row, whichever institution it is at now. A repeat answers what the first request did at its own institution, whatever
        // happened to the person since; only `created_at`, which no change rewrites, is taken from the row.
        const found = await tx.query<StaffRow>('select party_id, institution_id, role, active, created_at from org.staff where party_id = $1', [partyId]);
        const row = found.rows[0];
        if (seen) return { row: { ...row!, institution_id: institutionId, role, active: true }, repeat: true };
        if (row?.active && row.institution_id === institutionId && row.role === role) {
          await this.audit.record({ actorId: actor.partyId, actorRole: actor.role, action: 'institution.staff.confirm', subject: partyId, reason, payload: { institutionId, role, assignKeyHash } }, now, inTx(tx));
          return { row };
        }
        return { row: await this.apply(tx, { institutionId, partyId, role, reason }, actor, now, { assignKeyHash, ...(none ? { leavesNoAdmin: true } : {}) }) };
      }
      const payload: GrantPayload = { institutionId, partyId, role, reason, ...(said && role !== 'admin' ? { leavesNoAdmin: true } : {}) };
      let grant = await this.approvals.request({ kind: 'staff_grant', subject: `staff:${institutionId}:${partyId}:${role}:${input.idempotencyKey}`, scope: 'platform', requestedBy: actor, payload: { ...payload } }, now, { tx });
      if (grant.approvals === 0) {
        grant = await this.approvals.decide(grant.id, actor, 'approve', now, { expectedKind: 'staff_grant', reason: 'proposed', tx });
        await this.audit.record({ actorId: actor.partyId, actorRole: actor.role, action: 'institution.staff.propose', subject: partyId, reason, payload: { institutionId, role, grantId: grant.id, assignKeyHash } }, now, inTx(tx));
      }
      return { grant };
    });
    if (!done.row) return { grant: done.grant! };
    if (!(await followStaffRole(this.db, this.identity, partyId)) && !done.repeat) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This member was removed');
    return { staff: await this.view(done.row) };
  }

  /** The second admin's approval: refused for the proposer (one decision per person), applied once approved. */
  async approve(grantId: string, actor: Approver, now: Date): Promise<StaffAssignment> {
    const pre = isUuidShape(grantId) ? await this.approvals.get(grantId) : undefined;
    if (!pre || pre.kind !== 'staff_grant') throw new DomainError('NOT_FOUND', 'Staff grant not found');
    const p = pre.payload as unknown as GrantPayload;
    if ((await approvedBy(this.db, pre, actor.partyId)) || (pre.status === 'approved' && this.approvals.mayApproveOwn(pre, actor))) {
      const same = await this.db.query<StaffRow>('select party_id, institution_id, role, active, created_at from org.staff where party_id = $1 and institution_id = $2 and active and role = $3', [p.partyId, p.institutionId, p.role]);
      if (same.rows[0]) {
        await followStaffRole(this.db, this.identity, p.partyId);
        return { grant: pre, staff: await this.view(same.rows[0]) };
      }
    }
    // The member may have joined another institution since the proposal; refuse before deciding.
    if (pre.status === 'awaiting_second_approval') await this.requireAssignable(p.institutionId, p.partyId, now);
    const done = await this.db.transaction(async (tx) => {
      if (p.role !== 'admin') await lockInstitutionAdmins(tx, p.institutionId);
      await lockStaffPerson(tx, p.partyId);
      await refuseClosedAccount(tx, p.partyId);
      const grant = await this.approvals.decide(grantId, actor, 'approve', now, { expectedKind: 'staff_grant', tx, check: refuseRemovedSince });
      if (grant.status !== 'approved') return { grant };
      // A refusal here rolls the decision back with it.
      const none = p.role !== 'admin' && (await takesLastAdmin(tx, p.institutionId, p.partyId, p.leavesNoAdmin === true));
      return { grant, row: await this.apply(tx, p, actor, now, { grantId, proposedBy: pre.requestedBy, approvedBy: actor.partyId, ...ownApprovalNote(pre.requestedBy, actor), ...(none ? { leavesNoAdmin: true } : {}) }) };
    });
    if (!done.row) return { grant: done.grant };
    if (!(await followStaffRole(this.db, this.identity, p.partyId))) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This member was removed');
    return { grant: done.grant, staff: await this.view(done.row) };
  }

  /** Ends the open grants, deactivates the member's staff row and strips their org role. Removing someone already removed answers the row, after ending any grant still open. */
  async remove(input: { institutionId: string; partyId: string; reason: unknown; leavesNoAdmin?: unknown }, actor: Approver, now: Date): Promise<InstitutionStaffMember> {
    const reason = requireReason(input.reason);
    await this.requireInstitution(input.institutionId);
    const institutionId = input.institutionId.toLowerCase();
    const partyId = input.partyId.toLowerCase();
    const removed = await this.db.transaction(async (tx) => {
      await lockInstitutionAdmins(tx, institutionId);
      await lockStaffPerson(tx, partyId);
      const none = await takesLastAdmin(tx, institutionId, partyId, input.leavesNoAdmin === true);
      const { row, ended } = await removeStaffRow(tx, this.approvals, institutionId, partyId, now);
      if (!row && ended.length) await this.audit.record({ actorId: actor.partyId, actorRole: actor.role, action: 'institution.staff.grants_ended', subject: partyId, reason, payload: { institutionId, grantIds: ended } }, now, inTx(tx));
      if (row) await this.audit.record({ actorId: actor.partyId, actorRole: actor.role, action: 'institution.staff.remove', subject: partyId, reason, before: { institutionId, role: row.role, active: true }, after: { institutionId, role: row.role, active: false }, payload: { institutionId, role: row.role, ...(none ? { leavesNoAdmin: true } : {}) } }, now, inTx(tx));
      return row;
    });
    const row = removed ?? (await this.db.query<StaffRow>('select party_id, institution_id, role, active, created_at from org.staff where party_id = $1 and institution_id = $2', [partyId, institutionId])).rows[0];
    if (!row) throw new DomainError('NOT_FOUND', 'Not staff of this institution');
    await followStaffRole(this.db, this.identity, partyId);
    return toStaff(row);
  }

  /**
   * Writes the staff row and its audit line. The upsert moves nobody between institutions: an active row
   * at another institution matches no update, which answers IDEMPOTENCY_CONFLICT.
   */
  private async apply(tx: SqlClient, g: GrantPayload, actor: Approver, now: Date, extra: Record<string, string | boolean>): Promise<StaffRow> {
    const r = await tx.query<StaffRow>(
      `insert into org.staff (party_id, institution_id, role, active, created_at) values ($1, $2, $3, true, $4)
       on conflict (party_id) do update set institution_id = excluded.institution_id, role = excluded.role, active = true
         where org.staff.institution_id = excluded.institution_id or not org.staff.active
       returning party_id, institution_id, role, active, created_at`,
      [g.partyId, g.institutionId, g.role, now],
    );
    if (!r.rows[0]) throw new DomainError('IDEMPOTENCY_CONFLICT', 'Already staff of another institution');
    await this.audit.record({ actorId: actor.partyId, actorRole: actor.role, action: 'institution.staff.grant', subject: g.partyId, reason: g.reason, after: { institutionId: g.institutionId, role: g.role, active: true }, payload: { institutionId: g.institutionId, role: g.role, ...extra } }, now, inTx(tx));
    return r.rows[0];
  }

  /** What the first request under this key recorded. */
  private async assigned(db: SqlClient, assignKeyHash: string): Promise<{ subject: string; payload: { institutionId?: string; role?: string } } | undefined> {
    return (await db.query<{ subject: string; payload: { institutionId?: string; role?: string } }>(`select subject, payload from audit.entry where payload->>'assignKeyHash' = $1 order by seq limit 1`, [assignKeyHash])).rows[0];
  }

  private async view(row: StaffRow): Promise<InstitutionStaffMember> {
    const user = await this.identity.findUser(row.party_id);
    return { ...toStaff(row), ...(user ? { phoneMasked: maskPhone(user.phone) } : {}) };
  }

  private async requireInstitution(id: string): Promise<void> {
    if (!(await this.get(id))) throw new DomainError('NOT_FOUND', 'Institution not found');
  }

  /** A signed-up member in good standing who is not active staff of another institution. */
  private async requireAssignable(institutionId: string, partyId: string, now: Date): Promise<void> {
    const user = await this.identity.findUser(partyId);
    if (!user) throw new DomainError('NOT_FOUND', 'No member with that party id');
    if (!(await inGoodStanding(this.identity, user, now))) throw new DomainError('IDEMPOTENCY_CONFLICT', `The member's account is ${user.status}`);
    const r = await this.db.query<{ institution_id: string }>('select institution_id from org.staff where party_id = $1 and active', [partyId]);
    const at = r.rows[0]?.institution_id;
    if (at && at !== institutionId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'Already staff of another institution');
  }
}

export interface StaffSsoUnlinkDeps {
  links: Pick<StaffIdpLinks, 'unlinkParty' | 'lockParty' | 'endLive'>;
  identity: Pick<IdentityRepository, 'withTransaction'>;
  tokens: Pick<TokenService, 'revokeAll'>;
  audit: Pick<AuditService, 'record'>;
}

/**
 * Ends a staff member's IdP link at an institution, then every session they have (T-1816). The staff row and the role stay, and so does the
 * passkey sign-in. The two steps commit apart, and a repeat runs the second again, so a call that failed between them is finished by
 * calling again. `unlinked` is whether this call ended a link. A link's end has its own audit row; a repeat that ends sessions and no link
 * writes `institution.staff.sessions_ended` with its own actor and reason, in the revocation's transaction.
 *
 * The second step takes the party's link key, then the account row (T-2110), the order of a link completion: a completion under way is
 * waited for, and a link written since the first step ends with the sessions.
 *
 * The revocation locks the account row `for update`, as sign-out, recovery and closure do. A sign-in through the link shares that row and
 * then reads the link (`StaffSso.exchange`), so its session either commits before the sessions are listed here, and is ended with them, or
 * the sign-in reads the ended link and is refused.
 */
export async function unlinkStaffSso(d: StaffSsoUnlinkDeps, input: { institutionId: string; partyId: string; reason: unknown }, actor: Approver, now: Date): Promise<{ unlinked: boolean; sessionsRevoked: number }> {
  const reason = requireReason(input.reason);
  const unlinked = await d.links.unlinkParty(input.institutionId, input.partyId, { actorId: actor.partyId, actorRole: actor.role }, now, reason);
  const partyId = input.partyId.toLowerCase();
  let endedSince = false;
  const sessionsRevoked = await d.identity.withTransaction(async (tx, sql) => {
    if (sql) await d.links.lockParty(sql, partyId);
    const user = await tx.findUser(partyId);
    if (user) await tx.lockUserByPhone(user.phone);
    const recordEnd = sql ? await d.links.endLive(input.institutionId, partyId, { actorId: actor.partyId, actorRole: actor.role }, now, reason, sql) : undefined;
    endedSince = recordEnd !== undefined;
    const ended = await d.tokens.revokeAll(partyId, 'idp_unlink', tx);
    // The audit chain last. In memory there is no client to join: the row is then written on its own, and a failure still undoes the revocation.
    if (recordEnd) await recordEnd();
    else if (!unlinked && ended > 0) await d.audit.record({ actorId: actor.partyId, actorRole: actor.role, action: 'institution.staff.sessions_ended', subject: partyId, reason, payload: { institutionId: input.institutionId.toLowerCase(), sessions: ended } }, now, sql && inTx(sql));
    return ended;
  });
  return { unlinked: unlinked || endedSince, sessionsRevoked };
}

const assignmentBody = (a: StaffAssignment) => ({ ...(a.staff ? { staff: a.staff } : {}), ...(a.grant ? { grant: approvalBody(a.grant) } : {}) });

/** /admin/institutions* and /admin/staff-grants/{id}/approve: staff token only; the service audits. */
export function institutionAdminHandlers(admin: InstitutionAdmin, sso: StaffSsoUnlinkDeps): Record<string, Handler> {
  return {
    listAdminInstitutions: route(async (req) => {
      requireStaff(req);
      return ok({ items: await admin.list() });
    }),

    createAdminInstitution: route(async (req) => {
      const p = requireStaff(req, 'admin');
      const b = (req.body ?? {}) as { name?: unknown; market?: unknown; reason?: unknown };
      return created(await admin.create({ idempotencyKey: requireIdempotencyKey(req), name: b.name, market: b.market, reason: b.reason }, staffActor(p), req.now));
    }),

    listAdminInstitutionStaff: route(async (req) => {
      requireStaff(req);
      const r = await admin.staff(req.params['id'] ?? '', req.now);
      return ok({ items: r.items, pendingGrants: r.pendingGrants.map(approvalBody) });
    }),

    assignAdminInstitutionStaff: route(async (req) => {
      const p = requireStaff(req, 'admin');
      const b = (req.body ?? {}) as { partyId?: unknown; role?: unknown; reason?: unknown; leavesNoAdmin?: unknown };
      return created(assignmentBody(await admin.assign({ idempotencyKey: requireIdempotencyKey(req), institutionId: req.params['id'] ?? '', partyId: b.partyId, role: b.role, reason: b.reason, leavesNoAdmin: b.leavesNoAdmin }, staffActor(p), req.now)));
    }),

    removeAdminInstitutionStaff: route(async (req) => {
      const p = requireStaff(req, 'admin');
      const b = (req.body ?? {}) as { reason?: unknown; leavesNoAdmin?: unknown };
      return ok(await admin.remove({ institutionId: req.params['id'] ?? '', partyId: req.params['partyId'] ?? '', reason: b.reason, leavesNoAdmin: b.leavesNoAdmin }, staffActor(p), req.now));
    }),

    // Not behind `auth.orgSso`: it only takes access away.
    unlinkAdminInstitutionStaffSso: route(async (req) => {
      const p = requireStaff(req, 'admin');
      const b = (req.body ?? {}) as { reason?: unknown };
      return ok(await unlinkStaffSso(sso, { institutionId: req.params['id'] ?? '', partyId: req.params['partyId'] ?? '', reason: b.reason }, staffActor(p), req.now));
    }),

    approveAdminStaffGrant: route(async (req) => {
      const p = requireStaff(req, 'admin');
      return ok(assignmentBody(await admin.approve(req.params['id'] ?? '', staffActor(p), req.now)));
    }),
  };
}
