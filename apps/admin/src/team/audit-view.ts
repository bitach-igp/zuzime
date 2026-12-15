// T-1626 (REQ-ADM-001, REQ-AUTH-011, ADR-020 section 7): what the staff audit screen shows, apart from rendering. The API's role check is the gate (T-1623):
// a 403 is the page's own words. Reasons, payloads and names are staff or system text: they travel as plain strings and the page renders them as text.
import { AdminDataError, type AdminActor, type AdminData, type AuditVerdict, type StaffAuditRow, type StaffMemberRow } from '../data/types.ts';

export const AUDIT_FORBIDDEN_COPY = 'Only admin and compliance staff can read the audit log';

/** Every action the API writes for a staff subject (apps/api/src/admin/*.ts, bootstrap.ts), in plain English. A test reads the source, so a new action needs a row. */
export const STAFF_ACTION_LABELS: Record<string, string> = {
  'zuz_staff.change_proposed': 'Change proposed',
  'zuz_staff.change_approved': 'Change approved',
  'zuz_staff.change_rejected': 'Change rejected',
  'zuz_staff.invited': 'Invited',
  'zuz_staff.reenrolment_issued': 'Re-enrolment code issued',
  'zuz_staff.removed': 'Removed',
  'zuz_staff.suspended': 'Suspended',
  'zuz_staff.reinstated': 'Reinstated',
  'zuz_staff.roles_changed': 'Roles changed',
  'zuz_staff.enrolled': 'Enrolled',
  'zuz_staff.signed_in': 'Signed in',
  'zuz_staff.signed_out': 'Signed out',
  'zuz_staff.sign_in_failures': 'Repeated failed sign-ins',
  'zuz_staff.step_up': 'Step-up confirmed',
  'zuz_staff.session_revoked': 'Session ended',
  'zuz_staff.passkey_added': 'Passkey added',
  'zuz_staff.passkey_revoked': 'Passkey revoked',
  'zuz_staff.founding_issued': 'Founding code issued',
  'zuz_staff.founding_closed': 'Founding window closed',
  'zuz_staff.founding_refused': 'Founding code refused',
};
export const actionLabel = (action: string): string => STAFF_ACTION_LABELS[action] ?? action;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isStaffId = (s: string): boolean => UUID.test(s);

const JERUSALEM = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** `2026-12-15 00:30`, the time in Asia/Jerusalem. */
export const jerusalem = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = Object.fromEntries(JERUSALEM.formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};

export interface AuditRowView {
  seq: number;
  at: string;
  label: string;
  action: string;
  actor: string;
  reason: string;
  /** The payload as plain text (JSON), empty when there is none. */
  payload: string;
}
export interface StaffAuditView {
  name: string;
  status?: StaffMemberRow['status'] | undefined;
  rows: AuditRowView[];
  verdict: AuditVerdict;
}
export type StaffAuditLoad = { kind: 'notfound' } | { kind: 'forbidden'; copy: string } | { kind: 'ok'; view: StaffAuditView };

const FORMER = 'A former team member';

export async function loadStaffAudit(data: Pick<AdminData, 'listTeam' | 'staffAudit' | 'verifyAudit'>, staffId: string, viewer: AdminActor): Promise<StaffAuditLoad> {
  if (!isStaffId(staffId)) return { kind: 'notfound' };
  try {
    // The team list is admin-only; compliance may read the audit, so a 403 from it alone is not the page's 403: names and status are left out (ids shown).
    const teamOf = data.listTeam(viewer).catch((e: unknown) => {
      if (e instanceof AdminDataError && e.code === 'FORBIDDEN') return undefined;
      throw e;
    });
    const [team, entries, verdict] = await Promise.all([teamOf, data.staffAudit(staffId, viewer), data.verifyAudit(viewer)]);
    const who = team?.members.find((m) => m.id === staffId);
    if (!who && entries.length === 0) return { kind: 'notfound' };
    const nameOf = (id: string) => team?.members.find((m) => m.id === id)?.displayName ?? id;
    const rows = [...entries].sort((a: StaffAuditRow, b: StaffAuditRow) => b.seq - a.seq).map((e): AuditRowView => ({
      seq: e.seq,
      at: jerusalem(e.at),
      label: actionLabel(e.action),
      action: e.action,
      actor: nameOf(e.actorId),
      reason: e.reason,
      payload: Object.keys(e.payload).length ? JSON.stringify(e.payload) : '',
    }));
    return { kind: 'ok', view: { name: who?.displayName ?? (team ? FORMER : staffId), status: who?.status, rows, verdict } };
  } catch (e) {
    if (e instanceof AdminDataError && e.code === 'FORBIDDEN') return { kind: 'forbidden', copy: AUDIT_FORBIDDEN_COPY };
    throw e;
  }
}
