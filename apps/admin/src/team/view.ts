// A14 Team (T-1496, REQ-AUTH-011, REQ-AUTH-012, REQ-ADM-001, ADR-020 section 5): what the team screen decides, apart from rendering. The API holds every rule
// (two people, the two-admin floor, the states a change fits); this view model only hides or disables what the API would refuse, with the reason, so a
// person is not offered a button that cannot work. Hiding is a convenience, never the gate. Names and addresses are staff-entered text: shown as text.
import { AdminDataError, type AdminActor, type AdminData, type StaffChangeKind, type StaffChangeRow, type StaffMemberRow, type StaffProposal, type StaffRole, type StaffTeam } from '../data/types.ts';
import type { InviteCodeShown } from '../ui/one-shot.ts';

/** The roles a team change may grant. Mirrors `GRANTABLE_ROLES` in apps/api/src/admin/team-handlers.ts: all five since T-1494 (only `admin` before it). */
export const GRANTABLE_ROLES: readonly StaffRole[] = ['admin', 'compliance', 'finance', 'ops', 'support'];
/** Fewer active admins than this is refused by the API (ADR-020 section 5). */
export const ADMIN_FLOOR = 2;
export const FORBIDDEN_COPY = 'Only Zuz admins manage the team';
export const INVITE_HOURS = 72;
export const REENROL_HOURS = 24;
export const CODE_ALREADY_SHOWN_COPY = 'The code was already shown once. Propose a re-enrolment to issue a new one.';
export const codeCopy = (hours: number): string => `Give this code to the person in person. It works once, for ${hours} hours.`;
export const REASON_MAX = 500;

export const CHANGE_WORDS: Record<StaffChangeKind, string> = { invite: 'Invite', roles: 'Change roles', remove: 'Remove', reenrol: 'Re-enrol passkeys', reinstate: 'Reinstate' };
export const STATUS_WORDS: Record<StaffMemberRow['status'], string> = { invited: 'Invited, not enrolled', active: 'Active', suspended: 'Suspended' };

const REASONS = {
  open: 'A change for this person is already open.',
  notActive: 'Only an active account can be changed this way.',
  notSuspended: 'Only a suspended account is reinstated.',
  floor: `At least ${ADMIN_FLOOR} active admins must remain.`,
} as const;

export interface Gate {
  allowed: boolean;
  /** Why it is disabled, in words. */
  reason?: string | undefined;
}
const yes: Gate = { allowed: true };
const no = (reason: string): Gate => ({ allowed: false, reason });

export interface ChangeView {
  id: string;
  who: string;
  label: string;
  roles: readonly StaffRole[];
  proposedBy: string;
  expiresAt: string;
  /** Approve and Reject are offered. */
  canDecide: boolean;
  /** Why they are not, when the viewer is an admin. */
  why?: string | undefined;
}
export interface MemberView extends StaffMemberRow {
  isMe: boolean;
  /** The open change about this person, if any. */
  openChange?: ChangeView | undefined;
  roleChange: Gate;
  /** The `admin` box in the role form is locked on: unticking it would leave fewer than two active admins. */
  adminLocked: boolean;
  remove: Gate;
  reenrol: Gate;
  reinstate: Gate;
  /** Single-person and immediate; exempt from the floor. */
  suspend: Gate;
}
export interface TeamView {
  members: MemberView[];
  changes: ChangeView[];
  activeAdmins: number;
  /** The viewer holds the `admin` role: the propose and suspend controls are shown. */
  canPropose: boolean;
  inviteRoles: readonly StaffRole[];
}
export type TeamLoad = { kind: 'forbidden'; copy: string } | { kind: 'ok'; view: TeamView };

const isOpen = (c: StaffChangeRow) => c.status === 'pending' || c.status === 'awaiting_second_approval';

export function teamView(team: StaffTeam, viewer: AdminActor): TeamView {
  const isAdmin = viewer.roles.includes('admin');
  const nameOf = (id: string) => team.members.find((m) => m.id === id)?.displayName ?? 'a former team member';
  const open = team.changes.filter(isOpen);
  const activeAdmins = team.members.filter((m) => m.status === 'active' && m.roles.includes('admin')).length;
  const changeView = (c: StaffChangeRow): ChangeView => {
    const mine = c.proposedBy === viewer.subject;
    const about = c.staffId === viewer.subject;
    return {
      id: c.id,
      who: nameOf(c.staffId),
      label: c.change === 'roles' && c.roles ? `${CHANGE_WORDS.roles} to ${c.roles.join(', ')}` : c.change === 'invite' && c.roles ? `${CHANGE_WORDS.invite} as ${c.roles.join(', ')}` : CHANGE_WORDS[c.change],
      roles: c.roles ?? [],
      proposedBy: nameOf(c.proposedBy),
      expiresAt: c.expiresAt,
      canDecide: isAdmin && !mine && !about,
      ...(isAdmin && mine ? { why: 'Yours: a different admin decides it.' } : isAdmin && about ? { why: 'About you: a different admin decides it.' } : {}),
    };
  };
  const changes = open.map(changeView);
  const members = team.members.map((m): MemberView => {
    const openChange = changes.find((c, i) => open[i]!.staffId === m.id);
    const activeAdmin = m.status === 'active' && m.roles.includes('admin');
    const floorHit = activeAdmin && activeAdmins - 1 < ADMIN_FLOOR;
    const gate = (fits: boolean, misfit: string): Gate => (!isAdmin ? no(FORBIDDEN_COPY) : openChange ? no(REASONS.open) : !fits ? no(misfit) : yes);
    const remove = gate(true, '');
    return {
      ...m,
      isMe: m.id === viewer.subject,
      ...(openChange ? { openChange } : {}),
      roleChange: gate(m.status === 'active', REASONS.notActive),
      adminLocked: floorHit,
      remove: remove.allowed && floorHit ? no(REASONS.floor) : remove,
      reenrol: gate(m.status === 'active', REASONS.notActive),
      reinstate: gate(m.status === 'suspended', REASONS.notSuspended),
      suspend: !isAdmin ? no(FORBIDDEN_COPY) : m.status === 'active' ? yes : no(REASONS.notActive),
    };
  });
  return { members, changes, activeAdmins, canPropose: isAdmin, inviteRoles: GRANTABLE_ROLES };
}

/** The page's one read: the API's 403 is the gate, and it is shown in words, never as an empty list. */
export async function loadTeam(data: Pick<AdminData, 'listTeam'>, viewer: AdminActor): Promise<TeamLoad> {
  try {
    return { kind: 'ok', view: teamView(await data.listTeam(viewer), viewer) };
  } catch (e) {
    if (e instanceof AdminDataError && e.code === 'FORBIDDEN') return { kind: 'forbidden', copy: FORBIDDEN_COPY };
    throw e;
  }
}

/** What an approve answers the page, when it issued a code: the code and how long it works. */
export const inviteCodeShown = (change: 'invite' | 'reenrol', code: string): InviteCodeShown => ({ kind: 'invite-code', code, change, hours: change === 'reenrol' ? REENROL_HOURS : INVITE_HOURS });

export type ProposalProblem = 'name' | 'email' | 'roles' | 'person' | 'kind';
const PROBLEM_WORDS: Record<ProposalProblem, string> = {
  name: 'Enter the name, up to 120 characters.',
  email: 'Enter a work e-mail address.',
  roles: 'Choose at least one role.',
  person: 'Choose a person from the list.',
  kind: 'Choose what to propose.',
};
export const problemWords = (p: string | undefined): string | undefined => (p && p in PROBLEM_WORDS ? PROBLEM_WORDS[p as ProposalProblem] : undefined);

export interface ProposalForm {
  kind: string | undefined;
  staffId: string | undefined;
  displayName: string | undefined;
  email: string | undefined;
  roles: readonly string[];
}
/** The form as a proposal, checked as far as the API's own checks go; the API decides the rest. Roles are the grantable ones only, in order, once each. */
export function parseProposal(f: ProposalForm): { ok: true; input: StaffProposal } | { ok: false; problems: ProposalProblem[] } {
  const roles = GRANTABLE_ROLES.filter((r) => f.roles.includes(r));
  const rolesBad = roles.length === 0 || f.roles.some((r) => !(GRANTABLE_ROLES as readonly string[]).includes(r));
  switch (f.kind) {
    case 'invite': {
      const problems: ProposalProblem[] = [];
      if (!f.displayName || f.displayName.length > 120) problems.push('name');
      if (!f.email || f.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email)) problems.push('email');
      if (rolesBad) problems.push('roles');
      return problems.length ? { ok: false, problems } : { ok: true, input: { kind: 'invite', displayName: f.displayName!, email: f.email!, roles } };
    }
    case 'roles':
      if (!f.staffId) return { ok: false, problems: ['person'] };
      return rolesBad ? { ok: false, problems: ['roles'] } : { ok: true, input: { kind: 'roles', staffId: f.staffId, roles } };
    case 'remove':
    case 'reenrol':
    case 'reinstate':
      return f.staffId ? { ok: true, input: { kind: f.kind, staffId: f.staffId } } : { ok: false, problems: ['person'] };
    default:
      return { ok: false, problems: ['kind'] };
  }
}

/** The redirect's error code for a refusal: the API's floor refusal is its own word, so the page can say why. */
/**
 * The API refuses a proposer or subject who approves or rejects with the same FORBIDDEN 'Not permitted' it gives a non-admin (one refusal body per oracle).
 * Told apart by the viewer: an admin who is deciding a change was refused for being the proposer or the person concerned.
 */
export const errorCodeOf = (e: AdminDataError, ctx: { deciding?: boolean; admin?: boolean } = {}): string =>
  e.code !== 'FORBIDDEN' ? e.code : /two active admins/i.test(e.message) ? 'FLOOR' : ctx.deciding && ctx.admin ? 'NOT_DECIDER' : e.code;

const ERROR_WORDS: Record<string, string> = {
  FORBIDDEN: 'The API refused this: only Zuz admins manage the team.',
  FLOOR: `At least ${ADMIN_FLOOR} active admins must remain, so nothing was changed.`,
  NOT_FOUND: 'That person or change is no longer there. Reload the list.',
  CONFLICT: 'This change cannot be made now: the person may already have an open change, or is not in the right state. Reload the list.',
  NOT_DECIDER: 'A different admin, not the proposer or the person concerned, decides this change.',
  INVALID: 'Check the form and try again.',
  CONFIRM: 'Tick the box to confirm the suspension.',
  UNAVAILABLE: 'The team service is not available right now.',
};
export const errorWords = (code: string | undefined): string | undefined => (code ? ERROR_WORDS[code] : undefined);

const DONE_WORDS: Record<string, string> = {
  proposed: 'Proposed. A second admin, who is not the proposer or the person concerned, approves it before it takes effect.',
  approve: 'Approved. It has taken effect.',
  reject: 'Rejected. Nothing was changed.',
  suspend: 'Suspended now. Their sessions and step-ups have ended.',
  'code-shown': CODE_ALREADY_SHOWN_COPY,
};
export const doneWords = (code: string | undefined): string | undefined => (code ? DONE_WORDS[code] : undefined);

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/**
 * The answer to a plain (not fetch-driven) approve post that issued a code, for the moment before the page's script has loaded: the code is
 * in this response and nowhere else. Unstyled on purpose; a reload or the back link shows no code.
 */
export const inviteCodePage = (shown: InviteCodeShown): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Invite code</title></head><body><main><h1>Invite code</h1><p>${escapeHtml(codeCopy(shown.hours))}</p><p><code data-testid="invite-code">${escapeHtml(shown.code)}</code></p><p>It is not shown again.</p><p><a href="/team">Back to the team</a></p></main></body></html>`;
