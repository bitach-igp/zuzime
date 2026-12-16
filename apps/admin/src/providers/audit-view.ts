// T-1637 (REQ-ADM-001, ADR-020 section 7): what the providers page shows of the flag audit history, apart from rendering. The API's role check is the
// gate (T-1623): a refused viewer's log is empty and flagged (`auditRestricted`), and only then does the page say who can read it. Reasons and actions are
// staff or system text: they travel as plain strings and the page renders them as text.
import { auditRestricted } from '../data/http.ts';
import { jerusalem, isStaffId } from '../team/audit-view.ts';
import { AdminDataError, type AdminActor, type AdminData } from '../data/types.ts';

export const FLAG_AUDIT_LIMIT = 50;
export const FLAG_AUDIT_RESTRICTED_COPY = 'Flag audit history is shown to admin and compliance staff.';
export const FLAG_AUDIT_EMPTY_COPY = 'No flag changes recorded.';
export const FLAG_AUDIT_UNAVAILABLE_COPY = 'The flag audit history is not available right now.';

/** The roles the API lets read the audit chain (T-1623); the link to a staff audit view follows the same set. */
const AUDIT_ROLES: readonly string[] = ['admin', 'compliance'];

type LogEntry = Awaited<ReturnType<AdminData['auditLog']>>[number];

export interface FlagAuditRow {
  at: string;
  action: string;
  flag: string;
  reason: string;
  actor: string;
  /** Set only when the actor is a staff id and the viewer may read the staff audit view. */
  actorHref?: string | undefined;
}
export interface FlagAuditView {
  restricted: boolean;
  rows: FlagAuditRow[];
}
export type FlagAuditLoad = ({ kind: 'ok' } & FlagAuditView) | { kind: 'unavailable' };

export function flagAuditRows(log: readonly LogEntry[], viewer: AdminActor): FlagAuditView {
  if (auditRestricted(log)) return { restricted: true, rows: [] };
  const mayLink = viewer.roles.some((r) => AUDIT_ROLES.includes(r));
  const rows = [...log]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, FLAG_AUDIT_LIMIT)
    .map((e): FlagAuditRow => ({
      at: jerusalem(e.at),
      action: e.action,
      flag: e.subject,
      reason: e.detail ?? '',
      actor: e.actor,
      ...(mayLink && isStaffId(e.actor) ? { actorHref: `/team/${e.actor}/audit` } : {}),
    }));
  return { restricted: false, rows };
}

/** A failure other than the API's role refusal (which `auditLog()` already turns into a flagged empty list) is the page's "not available" state, not a failed page. */
export async function loadFlagAudit(data: Pick<AdminData, 'auditLog'>, viewer: AdminActor): Promise<FlagAuditLoad> {
  try {
    return { kind: 'ok', ...flagAuditRows(await data.auditLog(), viewer) };
  } catch (e) {
    if (e instanceof AdminDataError) return { kind: 'unavailable' };
    throw e;
  }
}
