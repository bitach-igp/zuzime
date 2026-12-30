import { gatesFor } from '@zuz/domain';

// The flag page's `error` words (T-1642). The query value is only ever a lookup key into this table: text that is not a known code is dropped, never printed.
const WORDS: Readonly<Record<string, string>> = Object.freeze({
  GATES_INCOMPLETE: 'The switch-on checklist is not complete, so the flag cannot be turned on yet.',
  SAME_APPROVER: 'A different admin must give the second approval.',
  CONFLICT: 'The flag changed while you were working. Reload the page and try again.',
  FORBIDDEN: 'Your role may not do this.',
  NOT_FOUND: 'That flag or request no longer exists.',
  UNAVAILABLE: 'The service is not available right now. Try again in a moment.',
  INVALID: 'That request was not valid. Nothing was changed.',
});

/** Plain-English line for a known code; `undefined` for STEP_UP_REQUIRED (the shell's prompt says its own line), an unknown code or free text. */
export function flagErrorWords(code: string | undefined): string | undefined {
  return code !== undefined && Object.hasOwn(WORDS, code) ? WORDS[code] : undefined;
}

/** What a gate asks, in plain words, and what its note says (T-2296). The gates and their labels are in `@zuz/domain`. */
export interface GateWords {
  means: string;
  record: string;
}
const GATE_WORDS: Readonly<Record<string, GateWords>> = Object.freeze({
  tests: { means: 'Everything this feature promises has an automatic test, and those tests pass.', record: 'A link to the passing test run on the main branch, and its date.' },
  contract7: { means: 'The automatic checks against the outside provider passed seven nights in a row.', record: 'The first and last night, and a link to the last nightly run.' },
  security: { means: 'The two automatic security scans, Semgrep (the code) and ZAP (the running site), came back clean.', record: 'A link to the run of the two scans, and its date.' },
  disclosures: { means: 'The legal and fee texts that customers see for this feature are approved.', record: 'The name and version of each text, and the day it was approved.' },
  runbook: { means: 'There are written steps for when this feature breaks, its alerts point to them, and the person on call has practised them once.', record: 'The name of the runbook, the day of the practice, and who did it.' },
  analytics: { means: 'The usage events this feature sends were seen to arrive in staging.', record: 'Which events were checked and on what day. If the feature sends none, choose "Does not apply" and say so.' },
  staff7: { means: 'Our own staff used the feature for 7 days with no serious incident (Sev-2 or worse).', record: 'The first and last day, and where the incident log is. If it does not apply, say why.' },
  pilot14: { means: 'One pilot institution used the feature for 14 days, and its support questions were read.', record: 'The first and last day, and where the review of the pilot is. If it does not apply, say why.' },
  pentest: { means: 'An outside security firm tested the system, and every point in its report is closed.', record: 'The date of the report and where its sign-off is kept. Leave the details in the report.' },
  bankDisclosures: { means: 'The bank approved every customer text that mentions money.', record: 'The day of the approval, the version of the texts, and where the approval is kept.' },
});
export const gateWords = (gateId: string): GateWords | undefined => (Object.hasOwn(GATE_WORDS, gateId) ? GATE_WORDS[gateId] : undefined);

export const GATE_KEY_USED_COPY = 'This form was already saved with other words. Reload the page to see the sign-off.';

/** The gates a flip to on still waits for, by their labels and in the order of the checklist. An id that is not a gate of the flag is dropped, never printed. */
export function missingGateWords(flagKey: string, missing: readonly string[]): string {
  const labels = gatesFor(flagKey).filter((g) => missing.includes(g.id)).map((g) => g.label);
  return labels.length ? `Not signed off yet: ${labels.join('; ')}` : WORDS['GATES_INCOMPLETE']!;
}
