// An institution's staff (T-1801, T-1817, REQ-ADM-004, REQ-AUTH-008): what the staff page and its route decide, apart from rendering. The API holds every
// rule; the role and asker checks here only choose which forms to show. Lengths are counted as the API counts them: trimmed, in UTF-16 units.
// T-2155: a ticked box sends `leavesNoAdmin`, without which the API keeps the institution's only active admin.
import { isUuidShape } from '@zuz/domain';
import type { AddStaffInput, AdminActor, AdminDataError, InstitutionStaffRole, InstitutionStaffRow, StaffGrantRow } from '../data/types.ts';

export const STAFF_ROLES: readonly InstitutionStaffRole[] = ['staff', 'finance', 'admin'];

export const canManageStaff = (actor: AdminActor): boolean => actor.roles.includes('admin');

/** Ending an institution sign-in link is for an admin, on a row that says it has one (T-1817). */
export const canEndSsoLink = (m: InstitutionStaffRow, actor: AdminActor): boolean => canManageStaff(actor) && m.ssoLinked === true;

const sameId = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Approve is for an admin who did not ask, on a grant still open; for the one who asked only where one person may (`own`, `ui/own-approval.ts`). */
export const canApprove = (g: StaffGrantRow, actor: AdminActor, now: Date, own = false): boolean =>
  canManageStaff(actor) && (own || !sameId(g.requestedBy, actor.subject)) && g.status === 'awaiting_second_approval' && Date.parse(g.expiresAt) > now.getTime();

/** Who asked: you, the institution's own admin on its staff list, or an id this list does not have. */
export function askedBy(g: StaffGrantRow, staff: readonly InstitutionStaffRow[], actor: AdminActor): string {
  if (sameId(g.requestedBy, actor.subject)) return 'you';
  const own = staff.find((s) => sameId(s.partyId, g.requestedBy));
  return own ? `the institution’s admin ${own.phoneMasked ?? own.partyId}` : `${g.requestedBy}, who is not on this staff list`;
}

export const isOnlyActiveAdmin = (m: InstitutionStaffRow, staff: readonly InstitutionStaffRow[]): boolean =>
  m.active && m.role === 'admin' && !staff.some((s) => s.active && s.role === 'admin' && s.partyId !== m.partyId);

export type StaffProblem = 'party' | 'role' | 'reason' | 'key';
export interface AddStaffTyped {
  partyId?: string | undefined;
  role?: string | undefined;
  reason?: string | undefined;
  key?: string | undefined;
  /** The box "Leave this institution with no admin": `yes` when ticked. */
  leavesNoAdmin?: string | undefined;
}

const ticked = (v: string | undefined): { leavesNoAdmin?: true } => (v === 'yes' ? { leavesNoAdmin: true } : {});

const partyOf = (v: string | undefined): string | undefined => {
  const id = (v ?? '').trim().toLowerCase();
  return isUuidShape(id) ? id : undefined;
};
const reasonOf = (v: string | undefined): string | undefined => {
  const r = (v ?? '').trim();
  return r && r.length <= 500 ? r : undefined;
};

export function parseAddStaff(f: AddStaffTyped): { ok: true; input: AddStaffInput; key: string } | { ok: false; problems: StaffProblem[] } {
  const partyId = partyOf(f.partyId);
  const role = STAFF_ROLES.find((r) => r === f.role);
  const reason = reasonOf(f.reason);
  const problems: StaffProblem[] = [];
  if (!partyId) problems.push('party');
  if (!role) problems.push('role');
  if (!reason) problems.push('reason');
  if (!f.key) problems.push('key');
  return partyId && role && reason && f.key ? { ok: true, input: { partyId, role, reason, ...ticked(f.leavesNoAdmin) }, key: f.key } : { ok: false, problems };
}

export function parseRemoveStaff(f: { partyId?: string | undefined; reason?: string | undefined; leavesNoAdmin?: string | undefined }): { ok: true; partyId: string; reason: string; leavesNoAdmin?: true } | { ok: false; problems: StaffProblem[] } {
  const partyId = partyOf(f.partyId);
  const reason = reasonOf(f.reason);
  if (partyId && reason) return { ok: true, partyId, reason, ...ticked(f.leavesNoAdmin) };
  return { ok: false, problems: [...(partyId ? [] : ['party' as const]), ...(reason ? [] : ['reason' as const])] };
}

const PROBLEM_WORDS: Record<StaffProblem, string> = {
  party: 'Find the person by phone or name, or enter their party id as Customer 360 shows it.',
  role: 'Choose the role: staff, finance or admin.',
  reason: 'Say why, up to 500 characters: the audit log keeps it.',
  key: 'The form was incomplete. Open it again.',
};
export const staffProblemWords = (p: StaffProblem): string => PROBLEM_WORDS[p];
export const staffProblem = (v: string): StaffProblem | undefined => (Object.hasOwn(PROBLEM_WORDS, v) ? (v as StaffProblem) : undefined);

const DONE_WORDS: Record<string, string> = {
  added: 'Added. The role applies now; it reaches their sign-in at the next one.',
  grant_opened: 'Asked. A different admin must approve it before the role applies.',
  grant_already_approved: 'This request was already approved. Look at the staff list for the role they hold now.',
  removed: 'They are not active staff of this institution: their actions for it are refused from now. The role leaves their sign-in at the next one.',
  approved: 'Approved. The role applies now; it reaches their sign-in at the next one.',
  approval_recorded: 'Your approval is recorded. The grant still needs another admin.',
};
/** The two answers to ending a sign-in link (T-1817); each is followed by the count of sessions the press ended. */
const SSO_DONE_WORDS: Record<string, string> = {
  sso_unlinked: 'The institution sign-in link has ended.',
  sso_already_ended: 'The link had already ended; sessions were ended again.',
};
/** `sessions` travels in the address, so only a plain number is printed. */
export function staffDoneWords(code: string | undefined, sessions?: string): string | undefined {
  if (!code) return undefined;
  if (Object.hasOwn(SSO_DONE_WORDS, code)) return /^\d{1,9}$/.test(sessions ?? '') ? `${SSO_DONE_WORDS[code]} Sessions ended: ${sessions}.` : SSO_DONE_WORDS[code];
  return Object.hasOwn(DONE_WORDS, code) ? DONE_WORDS[code] : undefined;
}

export const UNLINK_UNKNOWN_WORDS =
  'No clear answer came back, so the link may or may not have ended and their sessions may still be open. Press End the link again: it is safe to repeat.';

export const ADD_UNKNOWN_WORDS =
  'No clear answer came back, so this person may or may not have been added or the approval asked for. Press Add staff again without changing anything: the same press cannot ask twice. Or look at the staff list and the open grants first.';

const ERROR_WORDS: Record<string, string> = {
  REMOVE_UNKNOWN: 'No clear answer came back, so they may or may not have been removed. Look at the staff list below: if they still show as active, press Remove again.',
  APPROVE_UNKNOWN: 'No clear answer came back, so the grant may or may not have been approved. Look at the staff list and the open grants below. If the grant is still open, press Approve again. If it is gone and they do not hold the role, add them again.',
  SAME_APPROVER: 'You already decided on this grant, so a different admin approves it.',
  GRANT_DECIDED: 'That grant was already decided. Look at the staff list for the role they hold now.',
  GRANT_EXPIRED: 'That grant expired before it was approved. Add the person again to ask anew.',
  GRANT_CLOSED: 'That earlier request is closed without the role being given. Open the page again and add the person anew.',
  ELSEWHERE: 'That member is active staff of another institution. They must be removed there first.',
  ACCOUNT: 'That member’s account is not active, so they cannot be given a role.',
  FORBIDDEN: 'Only admins add, remove and approve institution staff. This press changed nothing.',
  NOT_FOUND: 'The API knows no such member, staff entry or grant here. This press changed nothing.',
  INVALID: 'The API refused the entry: check the party id, the role and the reason.',
  RATE: 'Too many tries. Wait a little, then try again.',
  LAST_ADMIN:
    'This is the institution’s only active admin, so nothing changed. To go ahead, tick “Leave this institution with no admin” and press again (open the page again if there is no box). A grant already waiting cannot be approved this way: add the role again with the box ticked.',
  CONFLICT: 'The API refused the change. Look at the staff list and the open grants before trying again.',
  UNAVAILABLE: 'The API is unavailable. Try again.',
  STEP_UP_REQUIRED: 'Confirm with your passkey, then press the button again.',
};
export const staffErrorWords = (code: string | undefined): string | undefined =>
  code === undefined ? undefined : Object.hasOwn(ERROR_WORDS, code) ? ERROR_WORDS[code] : 'Something went wrong. Look at the staff list before trying again.';

/** The closed code an API refusal travels as. */
export function staffRefusal(code: AdminDataError['code'], field: string | undefined): string {
  if (code !== 'CONFLICT') return code;
  const reasons: Record<string, string> = { last_admin: 'LAST_ADMIN', rate: 'RATE', decided: 'GRANT_DECIDED', expired: 'GRANT_EXPIRED', elsewhere: 'ELSEWHERE', account: 'ACCOUNT' };
  return (field && Object.hasOwn(reasons, field) ? reasons[field] : undefined) ?? 'CONFLICT';
}
export const STAFF_REFUSAL_STATUS: Record<AdminDataError['code'], number> = { NOT_FOUND: 404, CONFLICT: 409, FORBIDDEN: 403, GATES_INCOMPLETE: 422, SAME_APPROVER: 422, UNAVAILABLE: 503, INVALID: 422 };

const HTML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => HTML_ENTITIES[c]!);

/** What the box beside a removal says (T-2155): what the removal ends, and what it leaves. */
export const LEAVE_NO_ADMIN_REMOVE_WORDS =
  'Leave this institution with no admin. Removing ends their access here, the institution sign-in no longer lets them in, and their open grants here end. Their sessions are not ended.';
export const LEAVE_NO_ADMIN_ROLE_WORDS = 'Leave this institution with no admin: change the only admin’s role anyway.';

/**
 * The add form given back to a plain post that did not add: the same attempt key and what was typed, in the answer's body and never
 * in an address. `back` is the staff page's path.
 */
export function addStaffRetryPage(back: string, typed: AddStaffTyped, words: string, askNoAdmin = false): string {
  const v = (s: string | undefined) => escapeHtml(s ?? '');
  const options = STAFF_ROLES.map((r) => `<option value="${r}"${typed.role === r ? ' selected' : ''}>${r}</option>`).join('');
  const checked = typed.leavesNoAdmin === 'yes' ? ' checked' : '';
  const box = askNoAdmin || checked ? `<p><label><input type="checkbox" name="leavesNoAdmin" value="yes"${checked}> ${escapeHtml(LEAVE_NO_ADMIN_ROLE_WORDS)}</label></p>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Add staff</title></head><body><main><h1>Add staff</h1><p role="alert">${escapeHtml(words)}</p><form method="post" action="${v(back)}/actions"><input type="hidden" name="action" value="add"><input type="hidden" name="key" value="${v(typed.key)}"><p><label>Party id<br><input name="partyId" maxlength="36" required value="${v(typed.partyId)}"></label></p><p><label>Role<br><select name="role">${options}</select></label></p><p><label>Reason<br><input name="reason" dir="auto" maxlength="500" required value="${v(typed.reason)}"></label></p>${box}<p><button type="submit">Add staff</button></p></form><p><a href="${v(back)}">Back to staff</a></p></main></body></html>`;
}

/**
 * The press to end a sign-in link given back after no clear answer (T-1817): the list may already show no link while sessions are still
 * open, so the same press must stay reachable. In the answer's body, never in an address. `back` is the staff page's path.
 */
export function endLinkRetryPage(back: string, partyId: string, reason: string, words: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>End the link</title></head><body><main><h1>End the link</h1><p role="alert">${escapeHtml(words)}</p><form method="post" action="${escapeHtml(back)}/actions"><input type="hidden" name="action" value="unlink"><input type="hidden" name="partyId" value="${escapeHtml(partyId)}"><p><label>Reason<br><input name="reason" dir="auto" maxlength="500" required value="${escapeHtml(reason)}"></label></p><p><button type="submit">End the link</button></p></form><p><a href="${escapeHtml(back)}">Back to staff</a></p></main></body></html>`;
}
