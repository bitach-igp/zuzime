// Staff management on the wire (T-1488, ADR-020 sections 1 and 5, REQ-AUTH-011, REQ-AUTH-012): the handlers parse and shape; `TeamService` (T-1487)
// decides, under its own locks. Three things live here and not there: the live-admin gate for the list (the service has none for a read), the
// grantable roles until T-1494, and the replay of an approve, which never carries the invite code (the code is not stored anywhere in clear).
// One refusal body per oracle: the bodies below are `TeamService`'s own, and a caller without a live admin grant gets `Not permitted` whatever the id.
import { DomainError, isUuidShape } from '@zuz/domain';
import { created, ok, requireIdempotencyKey, route, type Handler, type HttpRequest, type HttpResponse } from '../http.ts';
import type { StaffRepository } from './staff-repository.ts';
import { requireStaff } from './staff-token.ts';
import type { StaffActor, StaffChange, TeamService } from './team.ts';

/** The roles a team route may grant: the five, now that a role means only itself (T-1494; the verifier reads live grants and implies nothing). */
export const GRANTABLE_ROLES: readonly string[] = ['admin', 'compliance', 'finance', 'ops', 'support'];
/** A uuid that names no request: a malformed request id is sent to the service as this, so it answers exactly as it does for an unknown one (and a non-admin gets `Not permitted` first). */
const NO_REQUEST = '00000000-0000-0000-0000-000000000000';

const refused = (): DomainError => new DomainError('FORBIDDEN', 'Not permitted'); // TeamService's refusal, word for word
const invalid = (message: string): DomainError => new DomainError('VALIDATION_FAILED', message);
const notGrantable = (): DomainError => invalid(`roles must be one or more of ${GRANTABLE_ROLES.join(', ')}`); // TeamService's own wording

type ChangeKind = StaffChange['kind'];
interface ChangeFields {
  staffId: string;
  change: ChangeKind;
  roles?: readonly string[] | undefined;
  proposedBy: string;
}
const changeBody = (id: string, c: ChangeFields, status: string, expiresAt: string) => ({ id, staffId: c.staffId, change: c.change, ...(c.roles ? { roles: c.roles } : {}), status, proposedBy: c.proposedBy, expiresAt });

/** The body as an object whose keys are all in `allowed` (`additionalProperties: false`); anything else is 422. An absent body is `{}`. */
function bodyOf(req: HttpRequest, allowed: readonly string[]): Record<string, unknown> {
  const b = req.body === undefined ? {} : req.body;
  if (b === null || typeof b !== 'object' || Array.isArray(b)) throw invalid('Body must be a JSON object');
  for (const k of Object.keys(b)) if (!allowed.includes(k)) throw invalid('Unknown field in body');
  return b as Record<string, unknown>;
}
const text = (v: unknown, name: string): string => {
  if (typeof v !== 'string') throw invalid(`${name} is required`);
  return v;
};
const reasonOf = (req: HttpRequest): string => {
  const r = text(bodyOf(req, ['reason'])['reason'], 'reason');
  if (!r.trim() || r.length > 500) throw invalid('reason must be 1 to 500 characters');
  return r;
};
function rolesOf(v: unknown): string[] {
  if (!Array.isArray(v) || v.length > 5 || v.some((r) => typeof r !== 'string' || r.length > 32)) throw invalid('roles must be a list of role names');
  return [...new Set(v as string[])].sort();
}

export interface TeamHandlerDeps {
  team: TeamService;
  repo: StaffRepository;
}

export function staffTeamHandlers(d: TeamHandlerDeps): Record<string, Handler> {
  /** A staff principal holding a live `admin` grant on an active account, read now; one refusal for everything else. */
  const admin = async (req: HttpRequest): Promise<StaffActor> => {
    const p = requireStaff(req);
    const subject = p.subject;
    if (subject === undefined || !isUuidShape(subject) || !(await d.repo.isActiveAdmin(subject))) throw refused();
    return { subject, partyId: p.partyId };
  };
  /** The gate, the idempotency key and the staff id of the path, in that order. */
  const write = async (req: HttpRequest): Promise<{ actor: StaffActor; id: string }> => {
    const actor = await admin(req);
    requireIdempotencyKey(req);
    return { actor, id: req.params['id'] ?? '' };
  };
  const proposed = (actor: StaffActor, p: { requestId: string; staffId: string; change: ChangeKind; status: string; expiresAt: string }, roles?: readonly string[]): HttpResponse =>
    created({ change: changeBody(p.requestId, { staffId: p.staffId, change: p.change, roles, proposedBy: actor.subject }, p.status, p.expiresAt) });
  /** The change as an approval row records it (payload ids and roles only). */
  const decided = (request: { id: string; status: string; expiresAt: string; payload: Record<string, unknown> }) => {
    const p = request.payload as unknown as ChangeFields;
    return changeBody(request.id, p, request.status, request.expiresAt);
  };
  /** True when this actor is the approver whose decision settled the request: not the proposer, whose own intent is recorded with the reason `requested`. */
  const approvedBy = async (requestId: string, actor: StaffActor): Promise<ReturnType<typeof decided> | undefined> => {
    const r = await d.repo.db.query<{ id: string; status: string; expires_at: string | Date; payload: Record<string, unknown> }>(
      `select r.id, r.status, r.expires_at, r.payload from ops.approval_request r join ops.approval_decision x on x.request_id = r.id
        where r.id = $1 and r.kind = 'zuz_staff_change' and r.status = 'approved' and x.decided_by = $2 and x.decision = 'approve' and x.reason is distinct from 'requested'`,
      [requestId, actor.partyId],
    );
    const row = r.rows[0];
    return row && decided({ id: row.id, status: row.status, expiresAt: new Date(row.expires_at).toISOString(), payload: row.payload });
  };

  const listAdminTeam: Handler = async (req) => {
    await admin(req);
    const { members, changes } = await d.team.list();
    return ok({
      items: members.map((m) => ({ id: m.staffId, displayName: m.displayName, emailMasked: m.email, status: m.status, roles: m.roles, passkeys: m.passkeys, ...(m.lastSignInAt ? { lastSignInAt: m.lastSignInAt } : {}) })),
      changes: changes.map((c) => changeBody(c.requestId, c, c.status, c.expiresAt)),
    });
  };

  const proposeAdminStaffInvite: Handler = async (req) => {
    const { actor } = await write(req);
    const b = bodyOf(req, ['displayName', 'email', 'roles']);
    const roles = rolesOf(b['roles']);
    if (!roles.every((r) => GRANTABLE_ROLES.includes(r))) throw notGrantable();
    const out = await d.team.propose(actor, { kind: 'invite', displayName: text(b['displayName'], 'displayName'), email: text(b['email'], 'email'), roles });
    return proposed(actor, out, roles);
  };

  const proposeAdminStaffRoles: Handler = async (req) => {
    const { actor, id } = await write(req);
    const roles = rolesOf(bodyOf(req, ['roles'])['roles']);
    // Removing roles is allowed: a role outside the grantable set passes only when the member already holds it.
    if (!roles.every((r) => GRANTABLE_ROLES.includes(r))) {
      const current = isUuidShape(id) ? await d.repo.liveRoles(id) : [];
      if (!roles.every((r) => current.includes(r))) throw notGrantable();
    }
    return proposed(actor, await d.team.propose(actor, { kind: 'roles', staffId: id, roles }), roles);
  };

  const proposeWithoutBody = (kind: 'remove' | 'reenrol' | 'reinstate'): Handler => async (req) => {
    const { actor, id } = await write(req);
    bodyOf(req, []);
    return proposed(actor, await d.team.propose(actor, { kind, staffId: id }));
  };

  const suspendAdminStaff: Handler = async (req) => {
    const { actor, id } = await write(req);
    await d.team.suspend(actor, id, reasonOf(req));
    const member = (await d.team.list()).members.find((m) => m.staffId === id);
    if (!member) throw new DomainError('NOT_FOUND', 'Staff member not found');
    return ok({ id: member.staffId, displayName: member.displayName, emailMasked: member.email, status: member.status, roles: member.roles, passkeys: member.passkeys, ...(member.lastSignInAt ? { lastSignInAt: member.lastSignInAt } : {}) });
  };

  /** The answer carries the invite code (if the change issued one) and is never cached; a replay by the same approver answers without it. */
  const approveAdminTeamChange: Handler = async (req) => {
    const { actor, id } = await write(req);
    bodyOf(req, []);
    const requestId = isUuidShape(id) ? id : NO_REQUEST;
    const noStore = { 'Cache-Control': 'no-store' };
    try {
      const a = await d.team.approve(requestId, actor);
      return { status: 200, headers: noStore, body: { change: decided(a.request), ...(a.code ? { inviteCode: a.code } : {}) } };
    } catch (e) {
      if (!(e instanceof DomainError) || e.code !== 'IDEMPOTENCY_CONFLICT') throw e;
      const change = await approvedBy(requestId, actor);
      if (!change) throw e;
      return { status: 200, headers: noStore, body: { change, ...(change.change === 'invite' || change.change === 'reenrol' ? { inviteCodeShown: true } : {}) } };
    }
  };

  const rejectAdminTeamChange: Handler = async (req) => {
    const { actor, id } = await write(req);
    reasonOf(req); // required by the contract; TeamService.reject has no field to keep it in
    return ok({ change: decided(await d.team.reject(isUuidShape(id) ? id : NO_REQUEST, actor)) });
  };

  return {
    listAdminTeam: route(listAdminTeam),
    proposeAdminStaffInvite: route(proposeAdminStaffInvite),
    proposeAdminStaffRoles: route(proposeAdminStaffRoles),
    proposeAdminStaffRemoval: route(proposeWithoutBody('remove')),
    proposeAdminStaffReenrolment: route(proposeWithoutBody('reenrol')),
    proposeAdminStaffReinstatement: route(proposeWithoutBody('reinstate')),
    suspendAdminStaff: route(suspendAdminStaff),
    approveAdminTeamChange: route(approveAdminTeamChange),
    rejectAdminTeamChange: route(rejectAdminTeamChange),
  };
}
