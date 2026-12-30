// Release gates (Tab 3 §11, T-0902): the switch-on checklist of a flag, read by the API and the console from here (T-2294). Money flags
// carry two extra requirements: the external pentest closed and bank-approved disclosures.

/** Flags that move money. The console restates the pattern in apps/admin/src/providers/money-flags.ts; a test compares the two. */
export const MONEY_FLAG = /^(wallet\.|card\.|p2p\.|fx\.|payouts\.|funding\.|institutions\.money|institutions\.perDiemFunding$|mcp\.money|billing\.monthlyFee$)/;
export const isMoneyFlag = (key: string): boolean => MONEY_FLAG.test(key);

export interface ReleaseGate {
  id: string;
  label: string;
  /** How the gate is proven; the screen shows this next to the checkbox. */
  evidence: string;
}

const COMMON: readonly ReleaseGate[] = [
  { id: 'tests', label: 'All REQs behind the flag have passing primary tests', evidence: 'trace-check green on main' },
  { id: 'contract7', label: 'Contract suite green against the live/sandbox adapter for 7 consecutive nights', evidence: 'nightly contract job' },
  { id: 'security', label: 'Security: Semgrep and ZAP clean', evidence: 'CI security job' },
  { id: 'disclosures', label: 'Disclosures for the feature are approved', evidence: 'CMS entry approved' },
  { id: 'runbook', label: 'Runbook exists, is linked from its alerts, and an on-call dry run is done', evidence: 'docs/runbooks + dry-run note' },
  { id: 'analytics', label: 'Analytics events verified in staging', evidence: 'staging event check' },
  { id: 'staff7', label: 'Internal cohort (staff) live for 7 days with no Sev-2 or worse', evidence: 'incident log' },
  { id: 'pilot14', label: 'Pilot institution live for 14 days; support tickets reviewed', evidence: 'pilot review note' },
];

const MONEY_EXTRA: readonly ReleaseGate[] = [
  { id: 'pentest', label: 'External pentest findings closed', evidence: 'pentest report sign-off' },
  { id: 'bankDisclosures', label: 'Disclosures bank-approved (anything that mentions money)', evidence: 'bank approval on the CMS entry' },
];

/** Gates that apply to a flag. The last gate (two admins approve) is enforced by the approval flow, not a tick. */
export function gatesFor(flagKey: string): readonly ReleaseGate[] {
  return isMoneyFlag(flagKey) ? [...COMMON, ...MONEY_EXTRA] : COMMON;
}

export const GATE_OUTCOMES = ['met', 'not_applicable', 'withdrawn'] as const;
export type GateOutcome = (typeof GATE_OUTCOMES)[number];

/** Gates that may not apply to a flag: `staff7` and `pilot14` count days of use with the flag on. */
const MAY_NOT_APPLY: ReadonlySet<string> = new Set(['staff7', 'pilot14', 'analytics']);
/** Whether this outcome signs the gate off: `met` for every gate, `not_applicable` for those that may not apply, `withdrawn` for none. */
export const gateSigned = (gateId: string, outcome: GateOutcome): boolean => outcome === 'met' || (outcome === 'not_applicable' && MAY_NOT_APPLY.has(gateId));
