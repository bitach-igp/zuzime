// A08 Legal documents (T-1622, REQ-ADM-001, REQ-AUTH-006): what the legal screen checks and shows, apart from rendering. `parseLegalForm` holds the
// API's own limits (counted in code points, as the API counts) so a refusal names its field before anything travels; the API stays the gate and
// its refusals come back on the redirect as a code, put in words below. Every text is plain text from staff or counsel: shown as text, never as markup.
import { AdminDataError, LEGAL_DOC_KEYS, type AdminActor, type LegalDocKey, type LegalInForce, type LegalOverview, type LegalProposalInput, type LegalProposalRow, type LegalText } from '../data/types.ts';
import { OWN_APPROVAL_WORDS } from '../ui/own-approval.ts';

export const LEGAL_LIMITS = { title: 200, body: 200_000, summary: 2_000 } as const;
export const FORBIDDEN_COPY = 'Only Zuz admins manage the legal documents';
export const UNAVAILABLE_COPY = 'The legal documents are not available right now. Try again shortly.';
export const ZONE = 'Asia/Jerusalem';

export const DOC_LABELS: Record<LegalDocKey, string> = { terms: 'Terms of service', privacy: 'Privacy notice', cardholder: 'Cardholder agreement', esim: 'eSIM terms', insurance: 'Insurance terms', p2p: 'Payments between members', funder: 'Funder agreement' };
export const STATUS_WORDS: Record<LegalProposalRow['status'], string> = { pending: 'Waiting for a second admin', awaiting_second_approval: 'Waiting for a second admin', approved: 'Approved', rejected: 'Rejected', expired: 'Expired' };

/** Every field the form posts, as the raw strings the browser sent (a body is never trimmed or cut: the API counts what it is given). */
export interface LegalFormFields {
  docKey?: string | undefined;
  titleEn?: string | undefined;
  titleHe?: string | undefined;
  bodyEn?: string | undefined;
  bodyHe?: string | undefined;
  material?: string | undefined;
  summaryEn?: string | undefined;
  summaryHe?: string | undefined;
  /** `YYYY-MM-DD` and `HH:MM`, both read as Asia/Jerusalem time. */
  effectiveDate?: string | undefined;
  effectiveTime?: string | undefined;
}
export type LegalProblem = 'docKey' | 'titleEn' | 'titleHe' | 'bodyEn' | 'bodyHe' | 'summaryEn' | 'summaryHe' | 'effectiveAt';
export type LegalParse = { ok: true; input: LegalProposalInput } | { ok: false; problems: LegalProblem[] };

const PROBLEM_WORDS: Record<LegalProblem, string> = {
  docKey: 'Document: choose one of the listed documents.',
  titleEn: `Title (English): required, plain text, at most ${LEGAL_LIMITS.title} characters.`,
  titleHe: `Title (Hebrew): required, plain text, at most ${LEGAL_LIMITS.title} characters.`,
  bodyEn: `Text (English): required, plain text, at most ${LEGAL_LIMITS.body} characters.`,
  bodyHe: `Text (Hebrew): required, plain text, at most ${LEGAL_LIMITS.body} characters.`,
  summaryEn: `Change summary (English): give both languages or neither, at most ${LEGAL_LIMITS.summary} characters.`,
  summaryHe: `Change summary (Hebrew): give both languages or neither, at most ${LEGAL_LIMITS.summary} characters.`,
  effectiveAt: 'Effective date and time: choose a valid moment that is not in the past (Israel time); a time skipped by the clock change is not a moment.',
};
export const problemWords = (p: string | undefined): string | undefined => (p && p in PROBLEM_WORDS ? PROBLEM_WORDS[p as LegalProblem] : undefined);

const ERROR_WORDS: Record<string, string> = {
  FORBIDDEN: FORBIDDEN_COPY,
  NOT_FOUND: 'That proposal no longer exists.',
  CONFLICT: 'The API refused it. You cannot approve your own proposal; a proposal that expired, whose effective date has passed, or that falls before a version already scheduled cannot be approved. Propose again with a later date.',
  INVALID: 'The API refused a field of the proposal, for example an effective date before a version already scheduled. Check the form and try again.',
  UNAVAILABLE: UNAVAILABLE_COPY,
  INVALID_FORM: 'The form was incomplete.',
  STEP_UP_REQUIRED: 'Confirm with your passkey, then submit again.',
};
export const errorWords = (code: string | undefined): string | undefined => (code ? ERROR_WORDS[code] : undefined);
export const DONE_WORDS: Record<string, string> = { proposed: 'Proposed. A second admin approves it and it publishes.', approved: 'Approved and published.' };
export const doneWords = (code: string | undefined): string | undefined => (code ? DONE_WORDS[code] : undefined);

/** What the page says when the API refused one named field of the proposal (T-1634); the keys are the API's own field names. */
export const FIELD_WORDS: Record<string, string> = {
  docKey: 'The API refused the document: choose one of the listed documents.',
  material: 'The API refused the material-change choice. Check it and try again.',
  effectiveAt: 'The API refused the effective date: it must be a valid moment that is not in the past, and not before a version already scheduled.',
  title: 'The API refused the title: it is required, plain text and within the length limit.',
  body: 'The API refused the text: it is required, plain text and within the length limit.',
  changeSummary: 'The API refused the change summary: give both languages or neither, within the length limit.',
};
export const fieldWords = (f: string | undefined): string | undefined => (f !== undefined && Object.hasOwn(FIELD_WORDS, f) ? FIELD_WORDS[f] : undefined);

/** The redirect query of an API refusal: the code, and for an INVALID the refused field when it is a known one. */
export const refusalQuery = (e: AdminDataError): string => `error=${errorCodeOf(e)}${errorCodeOf(e) === 'INVALID' && fieldWords(e.field) ? `&field=${e.field}` : ''}`;

/** The redirect code of an API refusal. */
export const errorCodeOf = (e: AdminDataError): string => (e.code === 'FORBIDDEN' || e.code === 'NOT_FOUND' || e.code === 'INVALID' || e.code === 'UNAVAILABLE' ? e.code : 'CONFLICT');

/** A browser's form post sends a line break as CRLF though `maxLength` counted it once: every CR LF (and a lone CR) becomes LF before counting. */
const lf = (s: string | undefined): string | undefined => s?.replace(/\r\n?/g, '\n');
const cp = (s: string): number => [...s].length;
/** A control character other than the listed whitespace, DEL, or a bidirectional override or isolate: the API's own rule. */
function hasForbidden(s: string, allowWhitespace: boolean): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x0a || c === 0x0d || c === 0x09) {
      if (!allowWhitespace) return true;
    } else if (c <= 0x1f || c === 0x7f || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) return true;
  }
  return false;
}
const text = (s: string | undefined, max: number, allowWhitespace: boolean): boolean => s !== undefined && s.trim() !== '' && cp(s) <= max && !hasForbidden(s, allowWhitespace);

/** Offset of `ZONE` from UTC at an instant, in minutes. */
function zoneOffsetMinutes(at: number): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(at));
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return Math.round((Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second')) - Math.floor(at / 1000) * 1000) / 60_000);
}

/** A wall-clock date and time in Asia/Jerusalem as an instant, or undefined when it is not a real date or time. */
export function jerusalemInstant(date: string | undefined, time: string | undefined): Date | undefined {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date ?? '');
  const t = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time ?? '');
  if (!d || !t) return undefined;
  const [y, mo, day, h, mi] = [Number(d[1]), Number(d[2]), Number(d[3]), Number(t[1]), Number(t[2])];
  if (mo < 1 || mo > 12 || day < 1 || day > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return undefined;
  const wall = Date.UTC(y, mo - 1, day, h, mi);
  // The offsets a day either side are the two a clock change can choose between; a candidate counts only when the instant formats back to the same wall time.
  // The skipped spring hour has none (refused); the repeated autumn hour has two, and the earlier instant (summer time) is taken.
  const DAY = 86_400_000;
  const offsets = new Set([zoneOffsetMinutes(wall - DAY), zoneOffsetMinutes(wall + DAY)]);
  const real = [...offsets].map((o) => wall - o * 60_000).filter((at) => zoneOffsetMinutes(at) * 60_000 === wall - at);
  return real.length > 0 ? new Date(Math.min(...real)) : undefined;
}

/** The form's fields against the API's limits; every failing field is named. A past or impossible effective instant is refused. */
export function parseLegalForm(raw: LegalFormFields, now: Date): LegalParse {
  const f: LegalFormFields = { ...raw, bodyEn: lf(raw.bodyEn), bodyHe: lf(raw.bodyHe), summaryEn: lf(raw.summaryEn), summaryHe: lf(raw.summaryHe) };
  const problems: LegalProblem[] = [];
  const docKey = LEGAL_DOC_KEYS.find((k) => k === f.docKey);
  if (!docKey) problems.push('docKey');
  if (!text(f.titleEn, LEGAL_LIMITS.title, false)) problems.push('titleEn');
  if (!text(f.titleHe, LEGAL_LIMITS.title, false)) problems.push('titleHe');
  if (!text(f.bodyEn, LEGAL_LIMITS.body, true)) problems.push('bodyEn');
  if (!text(f.bodyHe, LEGAL_LIMITS.body, true)) problems.push('bodyHe');
  // A change summary is optional, but when it is given the API wants both languages.
  const summaryGiven = (f.summaryEn ?? '').trim() !== '' || (f.summaryHe ?? '').trim() !== '';
  if (summaryGiven) {
    if (!text(f.summaryEn, LEGAL_LIMITS.summary, true)) problems.push('summaryEn');
    if (!text(f.summaryHe, LEGAL_LIMITS.summary, true)) problems.push('summaryHe');
  }
  const at = jerusalemInstant(f.effectiveDate, f.effectiveTime);
  if (!at || at.getTime() < now.getTime()) problems.push('effectiveAt');
  if (problems.length > 0 || !docKey || !at) return { ok: false, problems };
  const changeSummary: LegalText | undefined = summaryGiven ? { en: f.summaryEn!, he: f.summaryHe! } : undefined;
  return { ok: true, input: { docKey, title: { en: f.titleEn!, he: f.titleHe! }, body: { en: f.bodyEn!, he: f.bodyHe! }, ...(changeSummary ? { changeSummary } : {}), material: f.material === 'yes', effectiveAt: at.toISOString() } };
}

export interface ProposalView extends LegalProposalRow {
  /** "Approve and publish" is offered: the proposal is open, and the viewer did not propose it or may approve their own here. */
  canApprove: boolean;
  /** Why not, or that they may, for the proposer's own. */
  why?: string | undefined;
}
export interface DocumentView {
  docKey: LegalDocKey;
  label: string;
  inForce?: LegalInForce | undefined;
  proposals: ProposalView[];
}
export type LegalLoad = { kind: 'forbidden'; copy: string } | { kind: 'unavailable'; copy: string } | { kind: 'ok'; documents: DocumentView[] };

const isOpen = (p: LegalProposalRow) => p.status === 'pending' || p.status === 'awaiting_second_approval';

/** Hiding the button is a convenience; the API decides on the proposer's own approval whatever the page shows. `own`: one person may (`ui/own-approval.ts`). */
export function legalView(overview: LegalOverview, viewer: AdminActor, own = false): DocumentView[] {
  const admin = viewer.roles.includes('admin');
  return LEGAL_DOC_KEYS.map((docKey) => {
    const inForce = overview.inForce.filter((v) => v.docKey === docKey).sort((a, b) => b.version - a.version)[0];
    const proposals = overview.proposals
      .filter((p) => p.docKey === docKey && isOpen(p))
      .map((p): ProposalView => {
        const mine = p.requestedBy === viewer.subject;
        return { ...p, canApprove: admin && (own || !mine), ...(mine ? { why: admin && own ? OWN_APPROVAL_WORDS : 'Yours: a different admin approves it.' } : {}) };
      });
    return { docKey, label: DOC_LABELS[docKey], ...(inForce ? { inForce } : {}), proposals };
  });
}

/** The page's one read: the API's 403 is the gate, shown in words, never as an empty page. */
export async function loadLegal(data: { listLegalProposals(by: AdminActor): Promise<LegalOverview> }, viewer: AdminActor, own = false): Promise<LegalLoad> {
  try {
    return { kind: 'ok', documents: legalView(await data.listLegalProposals(viewer), viewer, own) };
  } catch (e) {
    if (e instanceof AdminDataError && e.code === 'FORBIDDEN') return { kind: 'forbidden', copy: FORBIDDEN_COPY };
    if (e instanceof AdminDataError && e.code === 'UNAVAILABLE') return { kind: 'unavailable', copy: UNAVAILABLE_COPY };
    throw e;
  }
}
