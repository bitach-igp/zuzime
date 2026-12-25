// Zuz staff management (T-1487, ADR-020 section 5, REQ-AUTH-011, REQ-AUTH-012): an invite, a role change, a removal, a re-enrolment or a
// reinstatement is proposed by one admin and takes effect only when a second admin, who is neither the proposer nor the subject, approves
// inside the locked decision (`ApprovalService.decide`'s `check`, T-1502). Suspension is the one single-person brake. No HTTP here (T-1488).
//
// Lock order, every path: request rows first (`decide` locks the request, `suspend` and the sweep lock theirs), then the floor advisory lock
// (approve and propose), then invite rows, then account rows (ascending id), then roles, passkeys and sessions, and the audit chain's lock
// last (`AuditService.record`). An approval holds its approvers' rows (`approvals/standing.ts`, which takes the floor lock ahead of them)
// while it locks the subject's, so approve and propose both take the floor lock before any account row and take turns. Propose takes no
// request row: the floor lock is its first. That lock is its own key (it never waits on the founding lock, which enrolments take first), so
// no cycle can form with T-1508's order: founding lock, invite row, account row.
// One refusal body per oracle: a non-admin gets `REFUSED` whatever the request or the subject is; an unknown, removed or malformed staff id
// is one `UNKNOWN`; an open change, a live address and a state that does not fit are one `CONFLICT`.
import { DomainError, isUuidShape, uuidv7 } from '@zuz/domain';
import type { Clock, NotifyPort } from '@zuz/ports';
import type { ApprovalRequest, ApprovalService } from '../approvals/service.ts';
import type { AuditService } from '../audit/service.ts';
import { isPgError, PG } from '../db.ts';
import { SYSTEM_OWNER } from '../ledger/accounts.ts';
import { INVITE_TTL_MS, REENROLMENT_INVITE_TTL_MS, inviteHash, newInviteCode } from './staff-invites.ts';
import type { StaffRepository } from './staff-repository.ts';

/** One lock for the two-admin floor, taken inside the decision's transaction before the admins are counted. */
export const STAFF_FLOOR_LOCK = 'select pg_advisory_xact_lock(0x5a555a, 1487)';
export const STAFF_ROLES = ['admin', 'compliance', 'finance', 'ops', 'support'] as const;
const KIND = 'zuz_staff_change' as const;
const FLOOR_ADMINS = 2;

const refused = (): DomainError => new DomainError('FORBIDDEN', 'Not permitted');
const conflict = (): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', 'This change cannot be made now');
const unknown = (): DomainError => new DomainError('NOT_FOUND', 'Staff member not found');
const belowFloor = (): DomainError => new DomainError('FORBIDDEN', 'At least two active admins must remain');
const invalid = (message: string): DomainError => new DomainError('VALIDATION_FAILED', message);

/** The caller as a staff principal: `subject` is the staff id (stable across T-1494), `partyId` is what approval rows record (a hash until T-1494). */
export interface StaffActor {
  subject: string;
  partyId: string;
}
export type StaffChange = { kind: 'invite'; displayName: string; email: string; roles: readonly string[] } | { kind: 'roles'; staffId: string; roles: readonly string[] } | { kind: 'remove' | 'reenrol' | 'reinstate'; staffId: string };
interface Payload {
  staffId: string;
  change: StaffChange['kind'];
  roles?: string[];
  proposedBy: string;
}
export interface Proposed {
  requestId: string;
  staffId: string;
  change: StaffChange['kind'];
  status: ApprovalRequest['status'];
  expiresAt: string;
}
export interface Approved {
  request: ApprovalRequest;
  staffId: string;
  change: StaffChange['kind'];
  /** An invite or re-enrolment code, shown once: only its hash is stored. */
  code?: string;
  codeExpiresAt?: string;
}

/** The states a change can be proposed in and applied to. */
const FITS: Record<StaffChange['kind'], readonly string[]> = { invite: ['invited'], roles: ['active'], remove: ['invited', 'active', 'suspended'], reenrol: ['active'], reinstate: ['suspended'] };
const maskEmail = (e: string): string => `${e[0] ?? ''}***${e.slice(e.indexOf('@'))}`;
const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

function validRoles(roles: readonly string[]): string[] {
  const set = [...new Set(roles)].sort();
  if (set.length === 0 || set.some((r) => !(STAFF_ROLES as readonly string[]).includes(r))) throw invalid(`roles must be one or more of ${STAFF_ROLES.join(', ')}`);
  return set;
}

export class TeamService {
  private readonly repo: StaffRepository;
  private readonly approvals: ApprovalService;
  private readonly audit: AuditService;
  private readonly clock: Clock;
  private readonly notify: NotifyPort | undefined;
  private readonly alertTo: string | undefined;
  /** With `notify` or `alertTo` unset the suspension audit row stands alone (as T-1509's failure alert). */
  constructor(deps: { repo: StaffRepository; approvals: ApprovalService; audit: AuditService; clock: Clock; notify?: NotifyPort; alertTo?: string | undefined }) {
    this.repo = deps.repo;
    this.approvals = deps.approvals;
    this.audit = deps.audit;
    this.clock = deps.clock;
    this.notify = deps.notify;
    this.alertTo = deps.alertTo;
  }

  /** The actor holds a live admin grant on an active account, read from the database; one refusal for everything else. */
  private async requireAdmin(repo: StaffRepository, actor: StaffActor): Promise<void> {
    if (!isUuidShape(actor.subject) || !(await repo.isActiveAdmin(actor.subject))) throw refused();
  }

  /** Refuses a change that would leave fewer than two active admins; a subject who is not an active admin does not count against the floor. */
  private async assertFloor(tx: StaffRepository, change: StaffChange['kind'], staffId: string, roles: readonly string[] | undefined): Promise<void> {
    const drops = change === 'remove' || (change === 'roles' && !roles?.includes('admin'));
    if (drops && (await tx.isActiveAdmin(staffId)) && (await tx.activeAdminCount()) - 1 < FLOOR_ADMINS) throw belowFloor();
  }

  async propose(actor: StaffActor, change: StaffChange): Promise<Proposed> {
    await this.expireDue();
    await this.requireAdmin(this.repo, actor);
    const now = this.clock.now();
    const roles = change.kind === 'invite' || change.kind === 'roles' ? validRoles(change.roles) : undefined;
    if (change.kind === 'invite') {
      if (!change.displayName.trim() || change.displayName.length > 120) throw invalid('displayName must be 1 to 120 characters');
      if (change.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(change.email)) throw invalid('email is not a valid address');
    } else if (!isUuidShape(change.staffId)) throw unknown();
    try {
      return await this.repo.transaction(async (tx) => {
        await tx.db.query(STAFF_FLOOR_LOCK); // ahead of the account rows (the lock order above)
        const changeId = uuidv7(now);
        let staffId: string;
        if (change.kind === 'invite') {
          await tx.lockAccounts([actor.subject]);
          await this.requireAdmin(tx, actor);
          staffId = await tx.createAccount({ displayName: change.displayName.trim(), email: change.email, status: 'invited', createdVia: 'invite', now }); // a live address is a unique violation, mapped below
        } else {
          staffId = change.staffId;
          const locked = await tx.lockAccounts([actor.subject, staffId]); // the actor's row too: a suspension of the proposer waits for this proposal's commit, but has already expired its requests, so approve re-checks the proposer
          await this.requireAdmin(tx, actor);
          const state = locked.get(staffId);
          if (state === undefined || state === 'removed') throw unknown();
          if (!FITS[change.kind].includes(state) || (await tx.hasOpenChange(staffId, now))) throw conflict();
          if (change.kind === 'roles' && sameSet(roles!, await tx.liveRoles(staffId))) throw conflict();
          await this.assertFloor(tx, change.kind, staffId, roles);
        }
        const payload: Payload = { staffId, change: change.kind, ...(roles ? { roles } : {}), proposedBy: actor.subject };
        const request = await this.approvals.request({ kind: KIND, subject: `zuz_staff:${staffId}:${changeId}`, scope: 'platform', requestedBy: { partyId: actor.partyId, role: 'admin' }, payload: { ...payload } }, now, { tx: tx.db });
        await this.audit.record({ actorId: actor.subject, actorRole: 'zuz_staff', action: 'zuz_staff.change_proposed', subject: staffId, reason: `Proposed a staff ${change.kind} change`, payload: { change: change.kind, changeId, requestId: request.id, ...(roles ? { roles } : {}) } }, now, tx.db);
        return { requestId: request.id, staffId, change: change.kind, status: request.status, expiresAt: request.expiresAt };
      });
    } catch (e) {
      if (isPgError(e, PG.UNIQUE_VIOLATION)) throw conflict();
      throw e;
    }
  }

  /** The second admin's approval: the guards, the floor and the change itself run in the locked decision, so nothing moves between check and decision. */
  async approve(requestId: string, actor: StaffActor): Promise<Approved> {
    await this.expireDue();
    const now = this.clock.now();
    return this.repo.transaction(async (tx) => {
      await this.requireAdmin(tx, actor); // before the request is looked at: a non-admin learns nothing about it
      let applied: { code?: string; codeExpiresAt?: string } = {};
      let payload!: Payload;
      const request = await this.approvals.decide(requestId, { partyId: actor.partyId, role: 'admin' }, 'approve', now, {
        expectedKind: KIND,
        tx: tx.db,
        check: async (row) => {
          payload = row.payload as unknown as Payload;
          if (actor.subject === payload.proposedBy || actor.subject === payload.staffId) throw refused(); // by staff id, never by partyId
          await tx.db.query(STAFF_FLOOR_LOCK);
          await this.requireAdmin(tx, actor); // read again under the lock
          // A proposal can outlive its proposer's suspension (an in-flight propose commits after the suspension's expiry pass), and a proposer can be demoted or removed: only a live admin's proposal may be approved. `conflict`: the state does not fit.
          if (!(await tx.isActiveAdmin(payload.proposedBy))) throw conflict();
          if (row.approvals + 1 >= row.required) applied = await this.apply(tx, row, payload, actor, now);
        },
      });
      await this.audit.record({ actorId: actor.subject, actorRole: 'zuz_staff', action: 'zuz_staff.change_approved', subject: payload.staffId, reason: `Approved a staff ${payload.change} change`, payload: { change: payload.change, requestId } }, now, tx.db);
      return { request, staffId: payload.staffId, change: payload.change, ...applied };
    });
  }

  /** Any admin but the subject and the proposer (whose own approval is already on the request) may turn a change down; the proposer's mistake is another admin's to reject or the clock's. */
  async reject(requestId: string, actor: StaffActor): Promise<ApprovalRequest> {
    await this.expireDue();
    const now = this.clock.now();
    return this.repo.transaction(async (tx) => {
      await this.requireAdmin(tx, actor);
      let payload!: Payload;
      const request = await this.approvals.decide(requestId, { partyId: actor.partyId, role: 'admin' }, 'reject', now, {
        expectedKind: KIND,
        tx: tx.db,
        check: async (row) => {
          payload = row.payload as unknown as Payload;
          if (actor.subject === payload.proposedBy || actor.subject === payload.staffId) throw refused();
          await this.requireAdmin(tx, actor);
          if (payload.change === 'invite') await tx.setStatus(payload.staffId, 'invited', 'removed', now);
        },
      });
      await this.audit.record({ actorId: actor.subject, actorRole: 'zuz_staff', action: 'zuz_staff.change_rejected', subject: payload.staffId, reason: `Rejected a staff ${payload.change} change`, payload: { change: payload.change, requestId } }, now, tx.db);
      return request;
    });
  }

  /** Expires every open change past its time; a never-enrolled invited account of an expired invite is removed. Also the worker's sweep. */
  async expireDue(): Promise<number> {
    const now = this.clock.now();
    return this.repo.transaction(async (tx) => {
      const expired = await tx.expireChanges(now, { due: true });
      for (const e of expired) await this.settleCancelled(tx, e.id, e.payload as unknown as Payload, 'expired', SYSTEM_OWNER, 'system', now);
      // T-1625: an invite request expired outside this service (SQL: ledger/0057, 0058) left its never-enrolled account `invited`, holding the address.
      // The account row is locked, then re-checked by setStatus, so two concurrent calls remove it and audit it once.
      const orphans = await tx.orphanedInvites();
      if (orphans.length > 0) await tx.lockAccounts(orphans.map((o) => o.staffId)); // T-1649: an empty sweep takes no lock
      let removed = 0;
      for (const o of orphans) {
        if (!(await tx.setStatus(o.staffId, 'invited', 'removed', now))) continue;
        removed++;
        await this.audit.record({ actorId: SYSTEM_OWNER, actorRole: 'system', action: 'zuz_staff.change_rejected', subject: o.staffId, reason: 'A staff invite change ended: expired', payload: { change: 'invite', requestId: o.requestId, cause: 'expired' } }, now, tx.db);
      }
      return expired.length + removed;
    });
  }

  /** A cancelled (expired) change: an unused invited account goes `removed`, and the cancellation is audited once. */
  private async settleCancelled(tx: StaffRepository, requestId: string, p: Payload, cause: string, actorId: string, actorRole: string, now: Date): Promise<void> {
    if (p.change === 'invite') await tx.setStatus(p.staffId, 'invited', 'removed', now);
    await this.audit.record({ actorId, actorRole, action: 'zuz_staff.change_rejected', subject: p.staffId, reason: `A staff ${p.change} change ended: ${cause}`, payload: { change: p.change, requestId, cause } }, now, tx.db);
  }

  /** Applies an approved change on the decision's transaction. The subject's account is locked after its invites, as T-1508's enrolment does. */
  private async apply(tx: StaffRepository, row: ApprovalRequest, p: Payload, actor: StaffActor, now: Date): Promise<{ code?: string; codeExpiresAt?: string }> {
    const id = p.staffId;
    const entry = (action: string, reason: string, extra: Record<string, unknown> = {}) => this.audit.record({ actorId: actor.subject, actorRole: 'zuz_staff', action, subject: id, reason, payload: { requestId: row.id, ...extra } }, now, tx.db);
    if (p.change === 'remove' || p.change === 'reenrol') await tx.revokeInvitesOf(id, now);
    const state = (await tx.lockAccounts([id])).get(id);
    if (state === undefined || !FITS[p.change].includes(state)) throw conflict();
    await this.assertFloor(tx, p.change, id, p.roles);
    const issue = async (kind: 'invite' | 'reenrolment', ttl: number): Promise<{ code: string; codeExpiresAt: string }> => {
      const code = newInviteCode();
      const expiresAt = new Date(now.getTime() + ttl);
      await tx.createInvite({ staffId: id, kind, approvalId: row.id, codeHash: inviteHash(code), issuedAt: now, expiresAt });
      return { code, codeExpiresAt: expiresAt.toISOString() };
    };
    const current = await tx.liveRoles(id);
    switch (p.change) {
      case 'invite': {
        for (const role of p.roles ?? []) await tx.grantRole({ staffId: id, role, now, approvalId: row.id });
        await entry('zuz_staff.invited', 'Invite code issued', { roles: p.roles });
        return issue('invite', INVITE_TTL_MS);
      }
      case 'roles': {
        const to = p.roles ?? [];
        await tx.revokeRoles(id, current.filter((r) => !to.includes(r)), actor.subject, now);
        for (const role of to.filter((r) => !current.includes(r))) await tx.grantRole({ staffId: id, role, now, approvalId: row.id });
        await entry('zuz_staff.roles_changed', 'Roles changed', { from: current, to });
        return {};
      }
      case 'remove': {
        await tx.revokeRoles(id, current, actor.subject, now);
        await tx.retirePasskeys(id, now, 'removed');
        await tx.revokeSessions(id, 'removed', now);
        await tx.revokeStepUps(id);
        await tx.setStatus(id, state, 'removed', now);
        await entry('zuz_staff.removed', 'Staff member removed');
        return {};
      }
      case 'reenrol': {
        await tx.retirePasskeys(id, now);
        await tx.revokeSessions(id, 'reenrolment', now);
        await tx.revokeStepUps(id);
        await entry('zuz_staff.reenrolment_issued', 'Passkeys revoked and a re-enrolment code issued');
        return issue('reenrolment', REENROLMENT_INVITE_TTL_MS);
      }
      case 'reinstate': {
        await tx.setStatus(id, 'suspended', 'active', now);
        await entry('zuz_staff.reinstated', 'Staff member reinstated');
        return {};
      }
    }
  }

  /**
   * Suspension: one admin, at once, their own account included, exempt from the floor. Every session and step-up token goes, and every open
   * request the person proposed is expired (their unused invited accounts removed). Request rows are locked before the account row.
   */
  async suspend(actor: StaffActor, staffId: string, reason: string): Promise<void> {
    await this.requireAdmin(this.repo, actor);
    if (!reason.trim() || reason.length > 500) throw invalid('reason must be 1 to 500 characters');
    if (!isUuidShape(staffId)) throw unknown();
    const now = this.clock.now();
    const entry = await this.repo.transaction(async (tx) => {
      const expired = await tx.expireChanges(now, { by: { staffId, partyId: staffId } });
      for (const e of expired) if (e.kind === KIND && (e.payload as unknown as Payload).change === 'invite') await tx.setStatus((e.payload as unknown as Payload).staffId, 'invited', 'removed', now);
      const state = (await tx.lockAccounts([staffId])).get(staffId);
      await this.requireAdmin(tx, actor);
      if (state === undefined || state === 'removed') throw unknown();
      if (!(await tx.setStatus(staffId, 'active', 'suspended', now))) throw conflict();
      await tx.revokeSessions(staffId, 'suspended', now);
      await tx.revokeStepUps(staffId);
      return this.audit.record({ actorId: actor.subject, actorRole: 'zuz_staff', action: 'zuz_staff.suspended', subject: staffId, reason, payload: { expired: expired.length } }, now, tx.db);
    });
    if (this.notify && this.alertTo) {
      // Ids only, never an address; a mail outage must not undo a suspension that has already stood.
      await this.notify.send({ channel: 'email', to: this.alertTo, template: 'zuz_staff.suspended', locale: 'en', data: { staffId, actorId: actor.subject }, category: 'security' }, `zuz_staff.suspended:${entry.id}`).catch(() => console.warn(JSON.stringify({ level: 'warn', event: 'zuz_staff.suspended.alert_not_sent' })));
    }
  }

  /** Every non-removed account (address masked) and the open changes. */
  async list(): Promise<{
    members: { staffId: string; displayName: string; email: string; status: string; roles: string[]; passkeys: number; lastSignInAt: string | null }[];
    changes: { requestId: string; staffId: string; change: StaffChange['kind']; roles?: string[]; proposedBy: string; status: string; approvals: number; expiresAt: string }[];
  }> {
    // T-1625: the /team load frees the address of an invite that expired outside this service. T-1638: the read does not need the sweep (listOpenChanges leaves out an expired request), so a sweep error is logged and the read goes on.
    try {
      await this.expireDue();
    } catch (e) {
      console.warn(JSON.stringify({ level: 'warn', event: 'team.expire_due_failed', error: e instanceof Error ? e.name : 'unknown' }));
    }
    const now = this.clock.now();
    const members = await Promise.all((await this.repo.listAccounts()).map(async ({ lastSignInAt, ...m }) => ({ ...m, email: maskEmail((await this.repo.emailOf(m.staffId)) ?? ''), lastSignInAt: lastSignInAt ? lastSignInAt.toISOString() : null })));
    const changes = (await this.repo.listOpenChanges(now)).map((c) => {
      const p = c.payload as unknown as Payload;
      return { requestId: c.requestId, staffId: p.staffId, change: p.change, ...(p.roles ? { roles: p.roles } : {}), proposedBy: p.proposedBy, status: c.status, approvals: c.approvals, expiresAt: c.expiresAt.toISOString() };
    });
    return { members, changes };
  }
}
