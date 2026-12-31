// An institution's KYB review in the console (T-0926, REQ-INS-010, REQ-INS-011, ADR-017): what the screens decide,
// apart from rendering. Every reason the API would refuse an approval for is put in words, naming the person
// it is about, before anything is sent; compliance disposes of hits and decides, and a high-risk approval is
// approved by a second compliance member, never its proposer; support reads the page and has no buttons.
import { isUuidShape } from '@zuz/domain';
import type { AdminActor, InstitutionStaffRow, KybCheckInput, KybCheckView, KybDecisionInput, KybIdentityCheckInput, KybPersonInput, KybRole, KybRunInput, KybStatus, KybView, Risk } from '../data/types.ts';

export type Capability = 'deposits' | 'allowances' | 'credit' | 'payouts';
export const CAPABILITIES: readonly Capability[] = ['deposits', 'allowances', 'credit', 'payouts'];

/** ADR-017's table, as the API's gate holds it (apps/api/src/institutions/kyb-gate.ts). */
export const OPEN: Readonly<Record<KybStatus, readonly Capability[]>> = {
  needs_more_info: [],
  approved_with_limits: ['deposits', 'allowances', 'payouts'],
  approved: ['deposits', 'allowances', 'credit', 'payouts'],
  rejected: [],
};
/** What an open sanctions match suspends on top of the status (T-0624). */
const SUSPENDED_BY_MATCH: readonly Capability[] = ['credit', 'payouts'];

export const STATUS_WORDS: Record<KybStatus, string> = {
  needs_more_info: 'Needs more information',
  approved_with_limits: 'Approved with limits',
  approved: 'Approved',
  rejected: 'Rejected',
};

/** Every sanctions hit in the record not yet disposed of, or a true match: the latest checks and any older hit that still counts. */
export const openSanctionsMatches = (k: Pick<KybView, 'checks'>): KybCheckView[] =>
  k.checks.filter((c) => c.kind === 'sanctions' && c.result === 'hit' && (!c.disposition || c.disposition.outcome === 'true_match'));

/** Each capability, open or not, and why: the status, or an open sanctions match. */
export function capabilities(k: Pick<KybView, 'decision' | 'checks'>): { capability: Capability; open: boolean; why?: string }[] {
  const matched = openSanctionsMatches(k).length > 0;
  return CAPABILITIES.map((capability) => {
    if (!OPEN[k.decision.status].includes(capability)) return { capability, open: false, why: `closed while ${STATUS_WORDS[k.decision.status].toLowerCase()}` };
    if (matched && SUSPENDED_BY_MATCH.includes(capability)) return { capability, open: false, why: 'suspended by an open sanctions match' };
    return { capability, open: true };
  });
}

const KIND_WORDS: Record<KybCheckView['kind'], string> = {
  registry: 'register standing',
  identifier: 'registry number and name',
  exempt_status: 'exempt status',
  sanctions: 'sanctions screening',
  pep: 'PEP screening',
};
export const kindWords = (k: KybCheckView['kind']): string => KIND_WORDS[k];

/** Who a check or a code is about: the institution, or the person by name. */
export function subjectOf(k: Pick<KybView, 'people'>, personId: string | undefined): string {
  if (!personId || personId === 'institution') return 'the institution';
  const person = k.people.find((p) => p.id === personId);
  if (!person) return 'a person no longer in the record';
  return person.replaced ? `${person.fullName} (replaced entry)` : person.fullName;
}

/** One blocking code from the API in words, naming whom it is about. An unknown code is shown as it came. */
export function blockingWords(k: Pick<KybView, 'people' | 'checks'>, code: string): string {
  const [what, ref] = code.split(':', 2) as [string, string | undefined];
  const checkSubject = () => subjectOf(k, k.checks.find((c) => c.id === ref)?.personId);
  switch (what) {
    case 'registry_not_clear':
      return 'The register does not show the institution active and in good standing.';
    case 'identifier_not_clear':
      return 'The registry number was not found, or the register holds another name.';
    case 'exempt_status_not_shown':
      return 'Exempt status is not shown (ניהול תקין in Israel, the IRS listing in the US), and no exception is recorded.';
    case 'sanctions_not_screened':
      return `${capital(subjectOf(k, ref))} has not been screened against the sanctions lists.`;
    case 'pep_not_screened':
      return `${capital(subjectOf(k, ref))} has not been screened for politically exposed persons.`;
    case 'sanctions_hit_undisposed':
      return `A potential sanctions match on ${checkSubject()} waits for compliance to dispose of it.`;
    case 'pep_hit_undisposed':
      return `A potential PEP match on ${checkSubject()} waits for compliance to dispose of it.`;
    case 'sanctions_true_match':
      return `${capital(checkSubject())} is a true sanctions match: the institution cannot be approved.`;
    case 'no_control_person':
      return 'Name at least one control person.';
    case 'control_person_not_t2':
      return k.people.find((p) => p.id === ref)?.linked
        ? `${capital(subjectOf(k, ref))} is a control person linked to a Zuz account whose T2 identity check is not approved. Record the bank’s identity check of them, or have the T2 of the linked account approved.`
        : `${capital(subjectOf(k, ref))} is a control person not linked to a Zuz account. Record the bank’s identity check of them, or add them again with the same name and roles and a linked account whose T2 is approved.`;
    case 'pep_requires_high_risk':
      return 'A politically exposed person is a true match, so an approval must be rated high risk.';
    default:
      return code;
  }
}
const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

export const isCompliance = (actor: AdminActor): boolean => actor.roles.includes('compliance');

/** A hit is disposed of once, by compliance. */
export const canDispose = (c: KybCheckView, actor: AdminActor): boolean => isCompliance(actor) && c.result === 'hit' && (c.kind === 'sanctions' || c.kind === 'pep') && !c.disposition;

/** The second reviewer of a high-risk approval is compliance, and its proposer only where one person may (`own`, `ui/own-approval.ts`). */
export const canApprove = (k: Pick<KybView, 'pendingApproval'>, actor: AdminActor, own = false): boolean => isCompliance(actor) && !!k.pendingApproval && (own || !k.pendingApproval.proposedByMe);

/** The most the reasons field takes: a Hebrew letter is six urlencoded bytes, and the public WAF refuses a body over 8 192 (T-1620). */
export const REASONS_MAX = 1000;

export type DecisionProblem = 'status' | 'risk' | 'reasons';

/** The decide form, checked before the call: an approval names its risk; the other outcomes say why. */
export function parseDecisionForm(f: { status?: string | undefined; risk?: string | undefined; reasons?: string | undefined; key?: string | undefined }): { ok: true; input: KybDecisionInput } | { ok: false; problems: DecisionProblem[] } {
  const problems: DecisionProblem[] = [];
  const status = (Object.keys(STATUS_WORDS) as KybStatus[]).find((s) => s === f.status);
  if (!status) problems.push('status');
  const risk = (['low', 'medium', 'high'] as const).find((r) => r === f.risk);
  const approval = status === 'approved' || status === 'approved_with_limits';
  if (approval && !risk) problems.push('risk');
  // The browser counts a line break as one character and posts it as two (CRLF); the server counts the posted text without the carriage returns.
  const raw = (f.reasons ?? '').replace(/\r\n/g, '\n');
  if (raw.length > REASONS_MAX) problems.push('reasons');
  const reasons = raw.split('\n').map((r) => r.trim().slice(0, 500)).filter(Boolean);
  if (!approval && status && !reasons.length) problems.push('reasons');
  if (problems.length || !status || !f.key) return { ok: false, problems: problems.length ? problems : ['status'] };
  return { ok: true, input: { status, ...(approval && risk ? { risk: risk as Risk } : {}), reasons, key: f.key } };
}

const PROBLEM_WORDS: Record<DecisionProblem, string> = {
  status: 'Choose an outcome.',
  risk: 'An approval names its risk rating: low, medium or high.',
  reasons: 'Needs more information and Rejected say why: one reason per line, at most 1 000 characters in all.',
};
export const decisionProblemWords = (p: DecisionProblem): string => PROBLEM_WORDS[p];
export const decisionProblem = (v: string): DecisionProblem | undefined => (v in PROBLEM_WORDS ? (v as DecisionProblem) : undefined);

/** Compliance adds a person to the record (T-1796). */
export const canAddPerson = (actor: AdminActor): boolean => isCompliance(actor);

export const ROLE_WORDS: Record<KybRole, string> = { board: 'Board member', control: 'Control person', signatory: 'Signatory' };

/** The institution's active staff as the account field offers them (T-2310): the API's masked phone and the role. */
export const accountChoices = (staff: readonly InstitutionStaffRow[]): { partyId: string; words: string }[] =>
  staff.filter((s) => s.active).map((s) => ({ partyId: s.partyId, words: s.phoneMasked ? `${s.phoneMasked} · ${s.role}` : s.role }));

export type PersonProblem = 'name' | 'name_long' | 'roles' | 'role_unknown' | 'role_repeated' | 'account';

/** The add-a-person form, checked before the call. */
export function parsePersonForm(f: { fullName?: string | undefined; roles: readonly string[]; partyId?: string | undefined }): { ok: true; input: KybPersonInput } | { ok: false; problems: PersonProblem[] } {
  const problems: PersonProblem[] = [];
  const fullName = (f.fullName ?? '').trim();
  if (!fullName) problems.push('name');
  else if (fullName.length > 200) problems.push('name_long');
  const roles = f.roles.filter((r): r is KybRole => Object.hasOwn(ROLE_WORDS, r));
  if (!f.roles.length) problems.push('roles');
  if (roles.length !== f.roles.length) problems.push('role_unknown');
  if (new Set(f.roles).size !== f.roles.length) problems.push('role_repeated');
  const partyId = (f.partyId ?? '').trim().toLowerCase();
  if (partyId && !isUuidShape(partyId)) problems.push('account');
  return problems.length ? { ok: false, problems } : { ok: true, input: { fullName, roles, ...(partyId ? { partyId } : {}) } };
}

const PERSON_PROBLEM_WORDS: Record<PersonProblem, string> = {
  name: 'Give the full name.',
  name_long: 'The full name is at most 200 characters.',
  roles: 'Choose at least one role.',
  role_unknown: 'A role is board member, control person or signatory.',
  role_repeated: 'Choose each role once.',
  account: 'Their Zuz account is a staff member from the list, or the party id from their customer page.',
};
export const personProblemWords = (p: PersonProblem): string => PERSON_PROBLEM_WORDS[p];
export const personProblem = (v: string): PersonProblem | undefined => (Object.hasOwn(PERSON_PROBLEM_WORDS, v) ? (v as PersonProblem) : undefined);

/** The control persons the bank-check form offers (T-2346): the entry was not replaced, and neither an approved T2 nor a check that counts stands for it. */
export const bankCheckChoices = (k: Pick<KybView, 'people'>): KybView['people'] =>
  k.people.filter((p) => p.roles.includes('control') && !p.replaced && p.kycTier !== 'T2' && !p.identityCheck?.counts);

/** A person's latest bank check in words: the date, the reference and the note, and whether it counts for the next approval. */
export function bankCheckWords(p: KybView['people'][number]): string | undefined {
  const c = p.identityCheck;
  if (!c) return undefined;
  const standing = !c.counts ? 'ended by a decision: the next approval needs a new one' : p.replaced ? 'does not count for the entry that replaced this one' : 'counts for the next approval';
  return [`Bank’s identity check, ${c.recordedAt.slice(0, 10)}`, ...(c.reference ? [`reference ${c.reference}`] : []), c.note, standing].join(' · ');
}

export type BankCheckProblem = 'person' | 'reference_long' | 'note' | 'note_long';

/**
 * The bank-check form, checked before the call. Whom it may be recorded for is the API's to say: the same entry sent
 * again after an unclear answer may name a person who already has the check, and is answered under its key.
 */
export function parseBankCheckForm(f: { personId?: string | undefined; reference?: string | undefined; note?: string | undefined }): { ok: true; input: KybIdentityCheckInput } | { ok: false; problems: BankCheckProblem[] } {
  const problems: BankCheckProblem[] = [];
  const personId = (f.personId ?? '').trim();
  const reference = (f.reference ?? '').trim();
  const note = (f.note ?? '').trim();
  if (!personId) problems.push('person');
  if (reference.length > 200) problems.push('reference_long');
  if (!note) problems.push('note');
  else if (note.length > 500) problems.push('note_long');
  return problems.length ? { ok: false, problems } : { ok: true, input: { personId, ...(reference ? { reference } : {}), note } };
}

const BANK_CHECK_PROBLEM_WORDS: Record<BankCheckProblem, string> = {
  person: 'Choose the control person the bank checked.',
  reference_long: 'The bank’s reference is at most 200 characters.',
  note: 'Say where the evidence is kept.',
  note_long: 'The note is at most 500 characters.',
};
export const bankCheckProblemWords = (p: BankCheckProblem): string => BANK_CHECK_PROBLEM_WORDS[p];
export const bankCheckProblem = (v: string): BankCheckProblem | undefined => (Object.hasOwn(BANK_CHECK_PROBLEM_WORDS, v) ? (v as BankCheckProblem) : undefined);

/** Compliance records a check by hand and starts the provider checks (T-1797). */
export const canRecordCheck = (actor: AdminActor): boolean => isCompliance(actor);

export const CHECK_KINDS = Object.keys(KIND_WORDS) as KybCheckView['kind'][];
export const RESULT_WORDS: Record<KybCheckView['result'], string> = { clear: 'Clear', hit: 'Hit', missing: 'Missing', excepted: 'Excepted' };

/**
 * The subjects' latest sanctions and PEP checks that are a hit: no new result is offered for them. The record
 * lists the latest check of a kind and subject before any older hit that still counts.
 */
export const hitsInTheWay = (k: Pick<KybView, 'checks'>): KybCheckView[] =>
  k.checks.filter((c, i) => (c.kind === 'sanctions' || c.kind === 'pep') && c.result === 'hit' && k.checks.findIndex((x) => x.kind === c.kind && x.personId === c.personId) === i);

/** Shorter than REASONS_MAX: this form also carries a 500-character evidence reference under the same body limit (T-1620). */
export const CHECK_REASON_MAX = 750;

export type CheckProblem = 'kind' | 'about' | 'result' | 'hit' | 'evidence' | 'evidence_long' | 'reason' | 'reason_long';

/** The record-a-check form, checked before the call. `about` is `institution` or a listed person's id. */
export function parseCheckForm(
  f: { kind?: string | undefined; about?: string | undefined; result?: string | undefined; evidenceRef?: string | undefined; reason?: string | undefined },
  k: Pick<KybView, 'people' | 'checks'>,
): { ok: true; input: KybCheckInput } | { ok: false; problems: CheckProblem[] } {
  const problems: CheckProblem[] = [];
  const kind = CHECK_KINDS.find((x) => x === f.kind);
  if (!kind) problems.push('kind');
  const personId = k.people.find((p) => p.id === f.about)?.id;
  if (!personId && f.about !== 'institution') problems.push('about');
  const result = (Object.keys(RESULT_WORDS) as KybCheckView['result'][]).find((r) => r === f.result);
  if (!result) problems.push('result');
  if (!problems.length && hitsInTheWay(k).some((c) => c.kind === kind && c.personId === personId)) problems.push('hit');
  const evidenceRef = (f.evidenceRef ?? '').trim();
  if (!evidenceRef) problems.push('evidence');
  else if (evidenceRef.length > 500) problems.push('evidence_long');
  // A line break is posted as two characters and counted as one, as in the decide form.
  const reason = (f.reason ?? '').replace(/\r\n/g, '\n').trim();
  if (result === 'excepted' && !reason) problems.push('reason');
  else if (reason.length > CHECK_REASON_MAX) problems.push('reason_long');
  if (problems.length || !kind || !result) return { ok: false, problems };
  return { ok: true, input: { kind, ...(personId ? { personId } : {}), result, evidenceRef, ...(reason ? { reason } : {}) } };
}

const CHECK_PROBLEM_WORDS: Record<CheckProblem, string> = {
  kind: 'Choose the check and who it is about.',
  about: 'A check is about the institution or a person on the record.',
  result: 'Choose a result.',
  hit: 'The latest check there is a hit: see its disposition instead.',
  evidence: 'Say where the evidence is kept.',
  evidence_long: 'The evidence reference is at most 500 characters.',
  reason: 'An exception needs a reason.',
  reason_long: 'The reason is at most 750 characters.',
};
export const checkProblemWords = (p: CheckProblem): string => CHECK_PROBLEM_WORDS[p];
export const checkProblem = (v: string): CheckProblem | undefined => (Object.hasOwn(CHECK_PROBLEM_WORDS, v) ? (v as CheckProblem) : undefined);

export type RunProblem = 'identifier' | 'identifier_long' | 'name' | 'name_long';

/** The run-the-provider-checks form, checked before the call. */
export function parseRunForm(f: { identifier?: string | undefined; legalName?: string | undefined }): { ok: true; input: KybRunInput } | { ok: false; problems: RunProblem[] } {
  const problems: RunProblem[] = [];
  const identifier = (f.identifier ?? '').trim();
  const legalName = (f.legalName ?? '').trim();
  if (!identifier) problems.push('identifier');
  else if (identifier.length > 20) problems.push('identifier_long');
  if (!legalName) problems.push('name');
  else if (legalName.length > 200) problems.push('name_long');
  return problems.length ? { ok: false, problems } : { ok: true, input: { identifier, legalName } };
}

const RUN_PROBLEM_WORDS: Record<RunProblem, string> = {
  identifier: 'Give the registry number.',
  identifier_long: 'The registry number is at most 20 characters.',
  name: 'Give the registered name.',
  name_long: 'The registered name is at most 200 characters.',
};
export const runProblemWords = (p: RunProblem): string => RUN_PROBLEM_WORDS[p];
export const runProblem = (v: string): RunProblem | undefined => (Object.hasOwn(RUN_PROBLEM_WORDS, v) ? (v as RunProblem) : undefined);

const KYB_UNKNOWN_WORDS = 'No clear answer came back, so we do not know whether it was recorded. Reload the page and look at the record below before trying again.';

const HTML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => HTML_ENTITIES[c]!);

/** The answer to a plain post whose outcome is not known: the same entries, the attempt key among them, in the body and never in an address. */
export function kybRetryPage(action: string, back: string, entries: readonly (readonly [string, string])[], words: string): string {
  const hidden = entries.map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>KYB</title></head><body><main><h1>KYB</h1><p role="alert">${escapeHtml(words)}</p><p><a href="${escapeHtml(back)}">Open the KYB page</a></p><form method="post" action="${escapeHtml(action)}">${hidden}<p><button type="submit">Send the same entry again</button></p></form></main></body></html>`;
}

/** An API refusal on the KYB page, carried back on the redirect, in words. */
export function kybErrorWords(code: string | undefined): string | undefined {
  switch (code) {
    case undefined:
      return undefined;
    case 'INVALID':
      return 'The record does not support that decision yet: see what is missing above. Nothing was decided.';
    case 'CONFLICT':
      return 'That hit is already disposed of, or the decision was already made. The page shows where it stands.';
    case 'PERSON_CONFLICT':
      return 'This person was already added with other details; reload the page.';
    case 'OUTCOME_UNKNOWN':
      return KYB_UNKNOWN_WORDS;
    case 'RATE_LIMITED':
      return 'Too many requests. Wait a little and try again. Nothing was recorded.';
    case 'UNAVAILABLE':
      return 'KYB is not available now. Nothing was recorded.';
    case 'CHECK_NOT_SENT':
      return 'The record could not be read, so the check was not sent. Nothing was recorded; try again.';
    case 'CHECK_INVALID':
      return 'The check was not recorded: check the fields.';
    case 'BANK_CHECK_CONFLICT':
      return 'This form already recorded a check with other details; reload the page.';
    case 'BANK_CHECK_PERSON':
      return 'The check was not recorded: choose a control person whose entry was not replaced.';
    case 'BANK_CHECK_INVALID':
      return 'The check was not recorded: check the reference and the note.';
    case 'RUN_OFF':
      return 'The provider checks are off. Record checks by hand.';
    case 'RUN_UNAVAILABLE':
      return 'The KYB provider is unavailable. Nothing was recorded; try again.';
    case 'RUN_INVALID':
      return 'The checks were not run: check the registry number and the registered name. Nothing was recorded.';
    case 'RUN_FAILED':
      return 'The checks did not finish. The record below shows what is recorded.';
    case 'PERSON_INVALID':
      return 'The person was not added: check the name and the roles.';
    case 'PERSON_ACCOUNT':
      return 'The person was not added: no open Zuz account has that id.';
    case 'SAME_APPROVER':
      return 'You proposed this high-risk approval, so a different compliance member approves it.';
    case 'FORBIDDEN':
      return 'Only Zuz compliance disposes of hits and decides KYB.';
    case 'NOT_FOUND':
      return 'That institution, check or approval no longer exists.';
    default:
      return 'Something went wrong. Nothing was recorded; try again.';
  }
}
