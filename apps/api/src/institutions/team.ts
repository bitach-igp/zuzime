// Team and roles (T-0643, REQ-INS-020): an institution's admins invite staff and change or remove their roles.
// - An invite goes by email or SMS; the address and the link's token are kept only as hashes. The invitee accepts
//   signed in, and becomes staff at once.
// - `finance` and `admin` move money or people, so they land only through a staff_grant on the shared approvals: the
//   proposing admin is its first approver, and a second, different admin of the same institution approves it with a
//   step-up. With a single admin, the grant waits in the admin console's queue, where a Zuz admin approves it
//   (REQ-ADM-004, T-0924); that queue already lists grants by institution.
// - Removing someone deactivates their staff row, which every institution handler checks per request, so their next
//   call is refused; their org role leaves their token at the next sign-in. The last active admin cannot be removed
//   or demoted, and an admin whose account is closed is not active (T-2120): the count is read in the change's
//   transaction, behind the institution's admin lock. Every change is audited. Only admins act; other staff read the list.
// - A removal also ends the person's open grants here (T-1932). The staff row, a grant's decision and the audit line
//   are one transaction, under the person's lock; the token role follows after the commit, and the same request sent
//   again completes it.
// - A grant, its approval and an accepted invite are refused for a closed account (T-2121), read under the person's
//   lock. An acceptance in a caller's transaction reads it behind the account row the caller holds shared.
// - Lock order of a grant's approval: the institution's admin lock (T-2120; an approval from the admin console takes it
//   too, for a role other than admin), the person's lock, the grant's row, then the `org.staff` rows of its approvers and
//   of the person, in ascending id (`approvals/standing.ts`), so two approvals that touch each other's people take turns;
//   the audit chain's lock last.
import { createHash, randomBytes } from 'node:crypto';
import { DomainError, isUuidShape, uuidv7 } from '@zuz/domain';
import type { NotifyPort } from '@zuz/ports';
import type { ApprovalRequest, ApprovalService, Approver } from '../approvals/service.ts';
import type { AuditService } from '../audit/service.ts';
import { assertNotRestricted } from '../auth/recovery.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import { requireStepUp, type StepUpService } from '../auth/step-up.ts';
import type { Database, SqlClient } from '../db.ts';
import { created, ok, requireIdempotencyKey, requirePrincipal, route, type Handler, type HttpRequest } from '../http.ts';
import { institutionStaff, type StaffOf } from './staff-role.ts';
import { approvedBy, followStaffRole, inTx, lockInstitutionAdmins, lockStaffPerson, otherActiveAdmins, refuseClosedAccount, refuseRemovedSince, removeStaffRow, STAFF_ROLES, writeOrgRole, type StaffRole } from '../admin/institutions.ts';
import { approvalBody } from '../admin/handlers.ts';
import { iso } from '../dates.ts';
import { contactLanguage } from '../notify/language.ts';
import type { WebLinks } from '../web-links.ts';

const INVITE_TTL_MS = 7 * 86_400_000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+[1-9]\d{7,14}$/;
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

export interface TeamMember {
  partyId: string;
  role: StaffRole;
  active: boolean;
  since: string;
}

export interface StaffInvite {
  id: string;
  role: StaffRole;
  channel: 'email' | 'sms';
  sentAt: string;
  expiresAt: string;
  acceptedAt?: string;
}

/** What a person holding an invite's link sees before accepting (T-1896): no address, no id of a person, no inviter. */
export interface StaffInvitePreview {
  institutionName: string;
  role: StaffRole;
  expiresAt: string;
}

export interface Team {
  staff: TeamMember[];
  invites: StaffInvite[];
  /** Finance and admin roles waiting for a second approver. */
  pendingGrants: ApprovalRequest[];
}

interface GrantPayload {
  institutionId: string;
  partyId: string;
  role: StaffRole;
  reason: string;
}

export interface TeamDeps {
  db: Database;
  identity: Pick<IdentityRepository, 'findUser' | 'setUserRoles'>;
  approvals: ApprovalService;
  audit: AuditService;
  notify: NotifyPort;
  webLinks: Pick<WebLinks, 'requireConsole' | 'staffInvite'>;
}

const notStaff = (): DomainError => new DomainError('NOT_FOUND', 'Not active staff of this institution');
const removedMember = (): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', 'This member was removed');

/** Why an invite is refused: the `reason` of the 409, beside its words. */
const INVITE_REFUSALS = {
  expired: 'This invite has expired; ask for a new one',
  accepted: 'This invite was already accepted',
  other_institution: 'Already staff of another institution',
} as const;
const refusedInvite = (reason: keyof typeof INVITE_REFUSALS): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', INVITE_REFUSALS[reason], { reason });

interface OpenInvite {
  id: string;
  institution_id: string;
  role: StaffRole;
  invited_by: string;
  expires_at: string | Date;
  /** Who accepted it: the person asking, or nobody yet. */
  party_id: string | null;
}

const asRole = (v: unknown): StaffRole => {
  if (typeof v !== 'string' || !(STAFF_ROLES as readonly string[]).includes(v)) throw new DomainError('VALIDATION_FAILED', 'role must be staff, finance or admin');
  return v as StaffRole;
};

export class InstitutionTeam {
  private readonly d: TeamDeps;
  constructor(deps: TeamDeps) {
    this.d = deps;
  }

  async read(institutionId: string, now: Date): Promise<Team> {
    const [staff, invites, grants] = await Promise.all([
      this.d.db.query<{ party_id: string; role: StaffRole; active: boolean; created_at: string | Date }>('select party_id, role, active, created_at from org.staff where institution_id = $1 order by active desc, created_at, party_id', [institutionId]),
      this.d.db.query<{ id: string; role: StaffRole; channel: 'email' | 'sms'; sent_at: string | Date; expires_at: string | Date; accepted_at: string | Date | null }>(
        `select i.id, i.role, i.channel, i.sent_at, i.expires_at, a.accepted_at from org.staff_invite i left join org.staff_invite_acceptance a on a.invite_id = i.id
          where i.institution_id = $1 and (a.invite_id is null and i.expires_at > $2) order by i.sent_at desc`,
        [institutionId, now],
      ),
      this.d.db.query<{ id: string }>(`select id from ops.approval_request where kind = 'staff_grant' and status = 'awaiting_second_approval' and expires_at > $2 and payload->>'institutionId' = $1 order by created_at`, [institutionId, now]),
    ]);
    return {
      staff: staff.rows.map((s) => ({ partyId: s.party_id, role: s.role, active: s.active, since: iso(s.created_at) })),
      invites: invites.rows.map((i) => ({ id: i.id, role: i.role, channel: i.channel, sentAt: iso(i.sent_at), expiresAt: iso(i.expires_at), ...(i.accepted_at ? { acceptedAt: iso(i.accepted_at) } : {}) })),
      pendingGrants: (await Promise.all(grants.rows.map((g) => this.d.approvals.get(g.id)))).filter((g): g is ApprovalRequest => !!g),
    };
  }

  /** Sends an invite once per key; the address is hashed, the token travels only in the message. With no console origin nothing is written (T-1803). */
  async invite(institutionId: string, admin: string, body: unknown, key: string, now: Date): Promise<StaffInvite> {
    const b = (body ?? {}) as Record<string, unknown>;
    const role = asRole(b['role']);
    const email = typeof b['email'] === 'string' ? b['email'].trim().toLowerCase() : '';
    const phone = typeof b['phone'] === 'string' ? b['phone'].trim() : '';
    if (!!email === !!phone) throw new DomainError('VALIDATION_FAILED', 'Give an email or a phone number, not both');
    if (email && !EMAIL.test(email)) throw new DomainError('VALIDATION_FAILED', 'email is not an email address');
    if (phone && !PHONE.test(phone)) throw new DomainError('VALIDATION_FAILED', 'phone must be in international form, +972…');
    const seen = await this.d.db.query<{ id: string; institution_id: string; role: StaffRole }>('select id, institution_id, role from org.staff_invite where idempotency_key = $1', [key]);
    if (seen.rows[0]) {
      if (seen.rows[0].institution_id !== institutionId || seen.rows[0].role !== role) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key sent a different invite');
      return this.inviteView(seen.rows[0].id);
    }
    this.d.webLinks.requireConsole();
    const token = randomBytes(24).toString('base64url');
    const id = uuidv7(now);
    const channel = email ? 'email' : 'sms';
    const to = email || phone;
    await this.d.db.query(
      'insert into org.staff_invite (id, institution_id, idempotency_key, role, channel, recipient_hash, token_hash, invited_by, sent_at, expires_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
      [id, institutionId, key, role, channel, sha256(email || phone), sha256(token), admin, now, new Date(now.getTime() + INVITE_TTL_MS)],
    );
    const name = (await this.d.db.query<{ name: string }>('select name from org.institution where id = $1', [institutionId])).rows[0]?.name ?? '';
    await this.d.notify.send({ channel, to, template: 'institution.staff_invite', locale: contactLanguage(to), data: { institutionName: name, role, inviteUrl: this.d.webLinks.staffInvite(token) }, category: 'service' }, `staff-invite:${id}`);
    await this.d.audit.record({ actorId: admin, actorRole: 'org_admin', action: 'institution.staff.invite', subject: id, reason: `Invited as ${role}`, payload: { institutionId, role, channel } }, now);
    return this.inviteView(id);
  }

  /** What accepting this token would join: the same answers as `accept`, and it writes nothing (T-1896). */
  async preview(token: string, partyId: string, now: Date): Promise<StaffInvitePreview> {
    const { invite } = await this.openInvite('i.token_hash = $1', sha256(token), partyId, now, this.d.db);
    const name = (await this.d.db.query<{ name: string }>('select name from org.institution where id = $1', [invite.institution_id])).rows[0]!.name;
    return { institutionName: name, role: invite.role, expiresAt: iso(invite.expires_at) };
  }

  /** The invitee, signed in, joins as staff; a finance or admin invite also opens the grant its inviter proposed. */
  async accept(token: string, partyId: string, now: Date): Promise<{ staff: TeamMember; grant?: ApprovalRequest }> {
    return this.acceptWhere('i.token_hash = $1', sha256(token), partyId, now);
  }

  /**
   * The same acceptance by invite id: the SSO link flow (T-0792) keeps the id, never the token, between its start and its callback.
   * With `tx` (T-1122) every row, audit row included, is written inside the caller's transaction, so a failure there leaves none of it.
   * The two steps that live outside SQL (the token role in the identity repository, the grant proposal on the shared approvals) cannot
   * join it: they come back as `settle`, which the caller runs after the commit. Before the commit nothing is written. After it, a failed
   * `settle` leaves the staff row and acceptance in place with no role, and the invite can no longer be taken by anyone else: only a heal
   * finishes the role. Both heals are idempotent: a repeated accept by the same party runs the settle steps again (the role from the staff
   * row, then the grant), and the SSO exchange reconciles the role from the staff row (`healRole`).
   */
  async acceptById(inviteId: string, partyId: string, now: Date, tx?: Database): Promise<{ staff: TeamMember; grant?: ApprovalRequest; settle?: () => Promise<ApprovalRequest | undefined> }> {
    return this.acceptWhere('i.id = $1', inviteId, partyId, now, tx);
  }

  /** The invite this person may accept, or have accepted, and whether they are active staff of its institution. Reads only: `preview` and `accept` answer with these same checks. */
  private async openInvite(where: 'i.token_hash = $1' | 'i.id = $1', key: string, partyId: string, now: Date, db: Database): Promise<{ invite: OpenInvite; staffHere: boolean }> {
    const r = await db.query<OpenInvite>(
      `select i.id, i.institution_id, i.role, i.invited_by, i.expires_at, a.party_id from org.staff_invite i left join org.staff_invite_acceptance a on a.invite_id = i.id where ${where}`,
      [key],
    );
    const inv = r.rows[0];
    if (!inv) throw new DomainError('NOT_FOUND', 'Invite not found');
    if (inv.party_id && inv.party_id !== partyId) throw refusedInvite('accepted');
    if (!inv.party_id && new Date(inv.expires_at).getTime() <= now.getTime()) throw refusedInvite('expired');
    const at = (await db.query<{ institution_id: string }>('select institution_id from org.staff where party_id = $1 and active', [partyId])).rows[0];
    if (at && at.institution_id !== inv.institution_id) throw refusedInvite('other_institution');
    // A replay by the party this invite was accepted by heals a member; it never revives one who was removed since (their row is inactive).
    if (inv.party_id) {
      const removed = await db.query('select 1 from org.staff where party_id = $1 and institution_id = $2 and not active', [partyId, inv.institution_id]);
      if (removed.rowCount) throw refusedInvite('accepted');
    }
    return { invite: inv, staffHere: !!at };
  }

  private async acceptWhere(where: 'i.token_hash = $1' | 'i.id = $1', key: string, partyId: string, now: Date, tx?: Database): Promise<{ staff: TeamMember; grant?: ApprovalRequest; settle?: () => Promise<ApprovalRequest | undefined> }> {
    /** The acceptance itself; `current` is the row of someone already staff here. */
    const claim = async (db: Database) => {
      await refuseClosedAccount(db, partyId);
      const { invite: inv, staffHere } = await this.openInvite(where, key, partyId, now, db);
      if (!inv.party_id) {
        const claimed = await db.query('insert into org.staff_invite_acceptance (invite_id, party_id, accepted_at) values ($1, $2, $3) on conflict do nothing', [inv.id, partyId, now]);
        // A concurrent acceptance committed between the read and the insert: it wins, and only its own party may carry on.
        if (!claimed.rowCount) {
          const won = await db.query<{ party_id: string }>('select party_id from org.staff_invite_acceptance where invite_id = $1', [inv.id]);
          if (won.rows[0]?.party_id !== partyId) throw refusedInvite('accepted');
        }
      }
      return { inv, current: staffHere ? await this.member(inv.institution_id, partyId, db) : undefined };
    };
    const grant = (inv: OpenInvite) => this.propose(inv.institution_id, partyId, inv.role, { partyId: inv.invited_by, role: 'org_admin' }, `invite:${inv.id}`, 'Invited with this role', now);
    const joining = { partyId, role: 'org_staff' };
    const joined = 'Accepted a staff invite';
    if (tx) {
      // The caller holds the account row shared, which a closure takes for update. The person's lock is not taken here: a closure takes it
      // before that row.
      const { inv, current } = await claim(tx);
      const staff = current ?? (await this.apply(inv.institution_id, partyId, 'staff', joining, joined, now, undefined, tx));
      return {
        staff,
        settle: async () => {
          await this.healOrRefuse(partyId);
          return inv.role === 'staff' ? undefined : grant(inv);
        },
      };
    }
    const { inv, current } = await this.d.db.transaction(async (sql) => {
      await lockStaffPerson(sql, partyId);
      const claimed = await claim(inTx(sql));
      if (!claimed.current) await this.seat(claimed.inv.institution_id, partyId, 'staff', now, inTx(sql));
      return claimed;
    });
    // The token role is written outside SQL, after the commit, and the row is looked at again (T-1199): a removal that landed since is
    // honoured, and no grant audit line is written.
    await this.healOrRefuse(partyId, current ? undefined : removedMember);
    if (!current) await this.recordGrant(inv.institution_id, partyId, 'staff', joining, joined, now);
    const staff = current ?? (await this.member(inv.institution_id, partyId))!;
    if (inv.role === 'staff') return { staff };
    return { staff, grant: await grant(inv) };
  }

  /** An admin's change: a role, or removal. Staff applies at once; finance and admin open a grant. */
  async change(institutionId: string, admin: string, partyId: string, body: unknown, key: string, now: Date): Promise<{ staff: TeamMember; grant?: ApprovalRequest }> {
    const b = (body ?? {}) as Record<string, unknown>;
    const target = isUuidShape(partyId) ? await this.member(institutionId, partyId.toLowerCase()) : undefined;
    if (!target) throw notStaff();
    if (b['active'] === false) {
      // A repeat finds the row already inactive: it ends any grant still open (audited only then) and completes the token role.
      await this.d.db.transaction(async (tx) => {
        await lockInstitutionAdmins(tx, institutionId);
        await lockStaffPerson(tx, target.partyId);
        await this.requireAnotherAdmin(institutionId, target.partyId, inTx(tx));
        const { row, ended } = await removeStaffRow(tx, this.d.approvals, institutionId, target.partyId, now);
        const by = { actorId: admin, actorRole: 'org_admin', subject: target.partyId, reason: 'Removed by an institution admin' };
        if (row) await this.d.audit.record({ ...by, action: 'institution.staff.remove', before: { institutionId, role: row.role, active: true }, after: { institutionId, role: row.role, active: false }, payload: { institutionId } }, now, inTx(tx));
        else if (ended.length) await this.d.audit.record({ ...by, action: 'institution.staff.grants_ended', payload: { institutionId, grantIds: ended } }, now, inTx(tx));
      });
      await followStaffRole(this.d.db, this.d.identity, target.partyId);
      // Staff of another institution by now: there is nothing of theirs to show here.
      const removed = await this.member(institutionId, target.partyId);
      if (!removed) throw notStaff();
      return { staff: removed };
    }
    if (!target.active) throw notStaff();
    const role = asRole(b['role']);
    if (role === target.role) {
      await followStaffRole(this.d.db, this.d.identity, target.partyId);
      return { staff: target };
    }
    if (role === 'staff') {
      const staff = await this.d.db.transaction(async (tx) => {
        await lockInstitutionAdmins(tx, institutionId);
        await lockStaffPerson(tx, target.partyId);
        const current = await this.member(institutionId, target.partyId, inTx(tx));
        if (!current?.active) throw removedMember();
        if (current.role === role) return current;
        await this.requireAnotherAdmin(institutionId, target.partyId, inTx(tx));
        return this.apply(institutionId, target.partyId, role, { partyId: admin, role: 'org_admin' }, `Role changed from ${current.role}`, now, undefined, inTx(tx));
      });
      if (!(await followStaffRole(this.d.db, this.d.identity, target.partyId))) throw removedMember();
      return { staff };
    }
    if (target.partyId === admin) throw new DomainError('FORBIDDEN', 'You cannot raise your own role');
    return { staff: target, grant: await this.propose(institutionId, target.partyId, role, { partyId: admin, role: 'org_admin' }, key, `Raised to ${role}`, now) };
  }

  /**
   * The removal body `change` and the IdP deprovision (T-0790) share: ends this person's open grants of THIS institution, sets their staff
   * row there inactive, and says whether it was active there. A party active at another institution is never touched. `tx` lets a caller
   * put it in its own transaction.
   */
  async deactivate(institutionId: string, partyId: string, now: Date = new Date(), tx?: SqlClient): Promise<boolean> {
    const run = async (t: SqlClient) => !!(await removeStaffRow(t, this.d.approvals, institutionId, partyId, now)).row;
    return tx ? run(tx) : this.d.db.transaction(run);
  }

  /** The other half of the removal: the `org_*` role leaves the user, so it is not in their next token. Idempotent. */
  async clearOrgRole(partyId: string): Promise<void> {
    await writeOrgRole(this.d.identity, partyId, undefined);
  }

  /**
   * The second admin's approval; the proposer cannot approve their own grant. Applies the role once approved. A grant ended by a removal
   * answers 409 `IDEMPOTENCY_CONFLICT` and writes nothing. The approver's request sent again completes the token role.
   */
  async approve(institutionId: string, admin: string, grantId: string, now: Date): Promise<{ grant: ApprovalRequest; staff?: TeamMember }> {
    const pre = isUuidShape(grantId) ? await this.d.approvals.get(grantId) : undefined;
    const p = pre?.payload as unknown as GrantPayload | undefined;
    if (!pre || pre.kind !== 'staff_grant' || p?.institutionId !== institutionId) throw new DomainError('NOT_FOUND', 'Grant not found');
    if (p.partyId === admin) throw new DomainError('FORBIDDEN', 'You cannot approve your own role');
    if (await approvedBy(this.d.db, pre, admin)) {
      const staff = await this.member(institutionId, p.partyId);
      if (staff?.active && staff.role === p.role) {
        await followStaffRole(this.d.db, this.d.identity, p.partyId);
        return { grant: pre, staff };
      }
    }
    const done = await this.d.db.transaction(async (tx) => {
      await lockInstitutionAdmins(tx, institutionId);
      await lockStaffPerson(tx, p.partyId);
      await refuseClosedAccount(tx, p.partyId);
      const grant = await this.d.approvals.decide(grantId, { partyId: admin, role: 'org_admin' }, 'approve', now, { expectedKind: 'staff_grant', tx, check: refuseRemovedSince });
      if (grant.status !== 'approved') return { grant };
      // A grant to another role takes an admin's seat: refused for the last one, and the decision rolls back with it.
      if (p.role !== 'admin') await this.requireAnotherAdmin(institutionId, p.partyId, inTx(tx));
      return { grant, staff: await this.apply(institutionId, p.partyId, p.role, { partyId: admin, role: 'org_admin' }, p.reason, now, grantId, inTx(tx)) };
    });
    if (done.staff && !(await followStaffRole(this.d.db, this.d.identity, p.partyId))) throw removedMember();
    return done;
  }

  /** Proposed only for an open account that is active staff here once the person's lock is held: a removal ends it, or comes first and refuses it. */
  private async propose(institutionId: string, partyId: string, role: StaffRole, by: Approver, key: string, reason: string, now: Date): Promise<ApprovalRequest> {
    const payload: GrantPayload = { institutionId, partyId, role, reason };
    return this.d.db.transaction(async (tx) => {
      await lockStaffPerson(tx, partyId);
      await refuseClosedAccount(tx, partyId);
      if (!(await this.member(institutionId, partyId, inTx(tx)))?.active) throw removedMember();
      let grant = await this.d.approvals.request({ kind: 'staff_grant', subject: `staff:${institutionId}:${partyId}:${role}:${key}`, scope: `institution:${institutionId}`, requestedBy: by, payload: { ...payload } }, now, { tx });
      if (grant.approvals === 0) {
        grant = await this.d.approvals.decide(grant.id, by, 'approve', now, { expectedKind: 'staff_grant', reason: 'proposed', tx });
        await this.d.audit.record({ actorId: by.partyId, actorRole: by.role, action: 'institution.staff.propose', subject: partyId, reason, payload: { institutionId, role, grantId: grant.id } }, now, inTx(tx));
      }
      return grant;
    });
  }

  /** Writes the staff row and its audit line in `tx`; the caller settles the token role after the commit. */
  private async apply(institutionId: string, partyId: string, role: StaffRole, actor: Approver, reason: string, now: Date, grantId: string | undefined, tx: Database): Promise<TeamMember> {
    await this.seat(institutionId, partyId, role, now, tx);
    await this.recordGrant(institutionId, partyId, role, actor, reason, now, grantId, tx);
    return (await this.member(institutionId, partyId, tx))!;
  }

  /** The staff row; nobody moves between institutions. */
  private async seat(institutionId: string, partyId: string, role: StaffRole, now: Date, tx: Database): Promise<void> {
    const r = await tx.query(
      `insert into org.staff (party_id, institution_id, role, active, created_at) values ($1, $2, $3, true, $4)
       on conflict (party_id) do update set institution_id = excluded.institution_id, role = excluded.role, active = true
         where org.staff.institution_id = excluded.institution_id or not org.staff.active
       returning party_id`,
      [partyId, institutionId, role, now],
    );
    if (!r.rowCount) throw refusedInvite('other_institution');
  }

  private async recordGrant(institutionId: string, partyId: string, role: StaffRole, actor: Approver, reason: string, now: Date, grantId?: string, tx?: Database): Promise<void> {
    await this.d.audit.record({ actorId: actor.partyId, actorRole: actor.role, action: 'institution.staff.grant', subject: partyId, reason, after: { institutionId, role, active: true }, payload: { institutionId, role, ...(grantId ? { grantId } : {}) } }, now, tx);
  }

  /** The last active admin stays: someone must be able to approve and manage the team. Read in the change's transaction, behind `lockInstitutionAdmins`. */
  private async requireAnotherAdmin(institutionId: string, partyId: string, tx: Database): Promise<void> {
    const current = await this.member(institutionId, partyId, tx);
    if (!current?.active || current.role !== 'admin') return;
    if (!(await otherActiveAdmins(tx, institutionId, partyId))) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The institution needs at least one admin');
  }

  /**
   * Reconciles the token role from the active staff row (T-1128), and says whether the member is still active afterwards (false: nothing was granted): the SSO exchange calls it so a member whose post-commit `settle` failed
   * is whole at the next sign-in. Writes only when the stored role differs, and never for a party with no active staff row.
   */
  async healRole(partyId: string): Promise<boolean> {
    if (!(await this.d.db.query('select 1 from org.staff where party_id = $1 and active', [partyId])).rowCount) return false;
    // A removal can land between the read and the write: `followStaffRole` reads the row again and takes the role back out.
    return followStaffRole(this.d.db, this.d.identity, partyId);
  }

  /** The heal of the accept and of `apply`: a removal that landed since the reads above is honoured (the role is taken back out) and the write is refused. */
  private async healOrRefuse(partyId: string, refusal = () => refusedInvite('accepted')): Promise<void> {
    if (!(await this.healRole(partyId))) throw refusal();
  }

  private async member(institutionId: string, partyId: string, tx?: Database): Promise<TeamMember | undefined> {
    const r = await (tx ?? this.d.db).query<{ party_id: string; role: StaffRole; active: boolean; created_at: string | Date }>('select party_id, role, active, created_at from org.staff where party_id = $1 and institution_id = $2', [partyId, institutionId]);
    const s = r.rows[0];
    return s ? { partyId: s.party_id, role: s.role, active: s.active, since: iso(s.created_at) } : undefined;
  }

  private async inviteView(id: string): Promise<StaffInvite> {
    const r = await this.d.db.query<{ id: string; role: StaffRole; channel: 'email' | 'sms'; sent_at: string | Date; expires_at: string | Date; accepted_at: string | Date | null }>(
      'select i.id, i.role, i.channel, i.sent_at, i.expires_at, a.accepted_at from org.staff_invite i left join org.staff_invite_acceptance a on a.invite_id = i.id where i.id = $1',
      [id],
    );
    const i = r.rows[0]!;
    return { id: i.id, role: i.role, channel: i.channel, sentAt: iso(i.sent_at), expiresAt: iso(i.expires_at), ...(i.accepted_at ? { acceptedAt: iso(i.accepted_at) } : {}) };
  }
}

export function teamHandlers(team: InstitutionTeam, stepUp: StepUpService, staffOf: StaffOf): Record<string, Handler> {
  /** Active staff of this institution; `admin` only when asked. Another institution reads as not found. */
  const own = async (req: HttpRequest, admin: boolean) => {
    const { principal: p, staff } = await institutionStaff(req, staffOf);
    const institutionId = req.params['id'] ?? '';
    if (!staff || staff.institutionId !== institutionId) throw new DomainError('NOT_FOUND', 'Institution not found');
    if (admin && staff.role !== 'admin') throw new DomainError('FORBIDDEN', 'Only institution admins manage the team');
    return { institutionId, partyId: p.partyId };
  };
  const grantBody = (g: ApprovalRequest | undefined) => (g ? { grant: approvalBody(g) } : {});
  return {
    getInstitutionTeam: route(async (req) => {
      const { institutionId } = await own(req, false);
      const t = await team.read(institutionId, req.now);
      return ok({ ...t, pendingGrants: t.pendingGrants.map(approvalBody) });
    }),
    createStaffInvite: route(async (req) => {
      const { institutionId, partyId } = await own(req, true);
      assertNotRestricted(requirePrincipal(req), 'new_payee', req.now);
      return created(await team.invite(institutionId, partyId, req.body, requireIdempotencyKey(req), req.now));
    }),
    getStaffInvite: route(async (req) => ok(await team.preview(req.params['token'] ?? '', requirePrincipal(req).partyId, req.now))),
    acceptStaffInvite: route(async (req) => {
      const p = requirePrincipal(req);
      const r = await team.accept(req.params['token'] ?? '', p.partyId, req.now);
      return ok({ staff: r.staff, ...grantBody(r.grant) });
    }),
    updateInstitutionStaff: route(async (req) => {
      const { institutionId, partyId } = await own(req, true);
      // Raising a member to finance or admin waits for the end of a recovery hold; removing one or moving one to staff does not.
      const b = (req.body ?? {}) as Record<string, unknown>;
      if (b['active'] !== false && (b['role'] === 'finance' || b['role'] === 'admin')) assertNotRestricted(requirePrincipal(req), 'new_payee', req.now);
      const r = await team.change(institutionId, partyId, req.params['partyId'] ?? '', req.body, requireIdempotencyKey(req), req.now);
      return ok({ staff: r.staff, ...grantBody(r.grant) });
    }),
    approveStaffGrant: route(async (req) => {
      const { institutionId, partyId } = await own(req, true);
      await requireStepUp(stepUp, req);
      assertNotRestricted(requirePrincipal(req), 'new_payee', req.now);
      const r = await team.approve(institutionId, partyId, req.params['grantId'] ?? '', req.now);
      return ok({ grant: approvalBody(r.grant), ...(r.staff ? { staff: r.staff } : {}) });
    }),
  };
}
