// Release gates (Tab 3 §11, T-0902): the Providers & Flags screen tracks these; all must be ticked
// before a flag goes to 100%, and two admins must approve the flip. Money flags carry two extra
// requirements: the external pentest closed and bank-approved disclosures.
// The list itself is in @zuz/domain, where the API reads it too (T-2294).
import { gatesFor } from '@zuz/domain';

export { gatesFor, type ReleaseGate } from '@zuz/domain';

export const APPROVALS_REQUIRED = 2;

/** The console environments (`ADMIN_ENVIRONMENT`) where the checklist is information only (T-2273). */
const INFORMATIONAL_IN: ReadonlySet<string | undefined> = new Set(['local', 'preview', 'staging']);
/** Whether the checklist holds a flip to on: everywhere but the environments named above, so a value not known here holds as production does. */
export const checklistEnforced = (environment: string | undefined): boolean => !INFORMATIONAL_IN.has(environment);
export const CHECKLIST_INFO_COPY = 'The checklist is information only in this environment: it is not enforced and not saved here.';

export interface FlipEvaluation {
  gatesComplete: boolean;
  missing: string[];
  approvals: number;
  approvalsRequired: number;
  ready: boolean;
}

/** Turning a flag ON needs every gate ticked (where the checklist is `enforced`) and two distinct approvers. Turning OFF never waits on gates. */
export function evaluateFlip(flagKey: string, ticked: readonly string[], approvers: readonly string[], to = true, enforced = true): FlipEvaluation {
  const distinct = new Set(approvers).size;
  if (!to || !enforced) return { gatesComplete: true, missing: [], approvals: distinct, approvalsRequired: APPROVALS_REQUIRED, ready: distinct >= APPROVALS_REQUIRED };
  const missing = gatesFor(flagKey).filter((g) => !ticked.includes(g.id)).map((g) => g.id);
  return { gatesComplete: missing.length === 0, missing, approvals: distinct, approvalsRequired: APPROVALS_REQUIRED, ready: missing.length === 0 && distinct >= APPROVALS_REQUIRED };
}
