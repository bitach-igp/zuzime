// The console's two compliance entry forms (T-1805, REQ-CMP-002): log a complaint, and record a phone opt-out. What the
// pages and their routes decide, apart from rendering. The API holds every rule; the role checks here only choose what to show.
// A refusal travels as a closed code, never with what was typed.
import { isUuidShape } from '@zuz/domain';
import { SIGN_IN_REASON_TEXT } from '../auth/guard.ts';
import type { AdminActor, ComplaintChannel, NewComplaintInput } from '../data/types.ts';

export const CHANNELS: readonly ComplaintChannel[] = ['app', 'email', 'phone', 'bank', 'regulator'];
export const CATEGORY_MAX = 80;
/** Half what the API takes: a Hebrew letter is six urlencoded bytes, and the public WAF refuses a body over 8 192 (T-1620). */
export const SUMMARY_FORM_MAX = 1000;

const COMPLAINT_ROLES = ['support', 'ops', 'finance', 'compliance', 'admin'];
export const canLogComplaint = (actor: AdminActor): boolean => COMPLAINT_ROLES.some((r) => actor.roles.includes(r));
export const canRecordOptOut = (actor: AdminActor): boolean => actor.roles.includes('compliance');

export interface ComplaintTyped {
  partyId?: string | undefined;
  channel?: string | undefined;
  category?: string | undefined;
  summary?: string | undefined;
  escalatedToBank?: string | undefined;
  /** A `datetime-local` value, which carries no time zone: the form asks for UTC, as the console shows every time. */
  receivedAt?: string | undefined;
}
export type ComplaintProblem = 'party' | 'channel' | 'category' | 'summary' | 'received' | 'received_future' | 'received_old';

/** A complaint cannot be edited, so a mistyped year is stopped here. */
const RECEIVED_MAX_YEARS = 10;

/** The instant a `datetime-local` value names in UTC; undefined for anything else, a day the calendar does not have included. */
function utcInstant(v: string): Date | undefined {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2}(\.\d{1,3})?)?$/.exec(v);
  if (!m) return undefined;
  const at = new Date(`${v}Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(m[1]!) ? at : undefined;
}

export function parseComplaintForm(f: ComplaintTyped, now: Date): { ok: true; input: NewComplaintInput } | { ok: false; problems: ComplaintProblem[] } {
  const partyId = (f.partyId ?? '').trim().toLowerCase();
  const channel = CHANNELS.find((c) => c === f.channel);
  const category = (f.category ?? '').trim();
  // The browser counts a line break as one character and posts two.
  const summary = (f.summary ?? '').replace(/\r\n/g, '\n').trim();
  const received = utcInstant(f.receivedAt ?? '');
  const problems: ComplaintProblem[] = [];
  if (!isUuidShape(partyId)) problems.push('party');
  if (!channel) problems.push('channel');
  if (!category || category.length > CATEGORY_MAX) problems.push('category');
  if (!summary || summary.length > SUMMARY_FORM_MAX) problems.push('summary');
  if (!received) problems.push('received');
  else if (received.getTime() > now.getTime()) problems.push('received_future');
  else if (received.getTime() < new Date(now).setUTCFullYear(now.getUTCFullYear() - RECEIVED_MAX_YEARS)) problems.push('received_old');
  if (problems.length || !channel || !received) return { ok: false, problems };
  return { ok: true, input: { partyId, channel, category, summary, escalatedToBank: f.escalatedToBank === 'yes', openedAt: received.toISOString() } };
}

/** A number as the API reads it: spaces, dashes and brackets stripped, then international form. */
export function parseOptOutForm(v: string | undefined): { ok: true; phone: string } | { ok: false } {
  const phone = (v ?? '').replace(/[\s()-]/g, '');
  return /^\+[1-9]\d{7,14}$/.test(phone) ? { ok: true, phone } : { ok: false };
}

const word = (words: Record<string, string>, code: string | undefined): string | undefined => (code && Object.hasOwn(words, code) ? words[code] : undefined);

const PROBLEM_WORDS: Record<ComplaintProblem, string> = {
  party: 'Enter the member’s party id, as Customer 360 shows it.',
  channel: 'Choose how the complaint reached us.',
  category: `Enter a category of 1 to ${CATEGORY_MAX} characters.`,
  summary: `Enter a summary of 1 to ${SUMMARY_FORM_MAX} characters.`,
  received: 'Enter the date and time the complaint was received.',
  received_future: 'The received time cannot be later than now. It is read as UTC.',
  received_old: `The received time is more than ${RECEIVED_MAX_YEARS} years ago. Check the year.`,
};
export const complaintProblemWords = (code: string): string | undefined => word(PROBLEM_WORDS, code);
export const PHONE_PROBLEM_WORDS = 'Enter one phone number in international form, like +972501234567.';

export const LIST_UNREAD_WORDS = 'The list of complaints could not be read. Reload the page before sending anything again.';
export const FORM_HIDDEN_WORDS = 'The form is hidden until the list can be read, so that the same complaint is not logged twice.';

const COMPLAINT_DONE: Record<string, string> = { logged: 'The complaint is logged.' };
export const complaintDoneWords = (code: string | undefined): string | undefined => word(COMPLAINT_DONE, code);
const COMPLAINT_ERRORS: Record<string, string> = {
  OUTCOME_UNKNOWN: 'No clear answer came back, so the complaint may or may not have been saved. Look at the list below before sending it again: a second send logs a second complaint.',
  RATE_LIMITED: 'Too many tries. Wait a little, then look at the list below before sending again.',
  FORBIDDEN: 'Your role cannot log complaints.',
  SESSION_ENDED: SIGN_IN_REASON_TEXT.expired,
  INVALID: 'The API refused the entry: check the party id, the category, the summary and the received time.',
};
export const complaintErrorWords = (code: string | undefined): string | undefined =>
  code === undefined ? undefined : (word(COMPLAINT_ERRORS, code) ?? 'Something went wrong. Look at the list below before sending again.');

const OPT_OUT_DONE: Record<string, string> = { recorded: 'Recorded.', known: 'Already on the list.' };
export const optOutDoneWords = (code: string | undefined): string | undefined => word(OPT_OUT_DONE, code);
const OPT_OUT_ERRORS: Record<string, string> = {
  OUTCOME_UNKNOWN: 'No clear answer came back, so the number may or may not be on the list. Send it again: a number already on the list is not added twice.',
  RATE_LIMITED: 'Too many tries. Wait a little, then send it again.',
  FORBIDDEN: 'Only Zuz compliance records phone opt-outs.',
  SESSION_ENDED: SIGN_IN_REASON_TEXT.expired,
  UNAVAILABLE: 'Recording phone opt-outs is not available now.',
  INVALID: 'The API refused the number. Enter it in international form.',
};
export const optOutErrorWords = (code: string | undefined): string | undefined => (code === undefined ? undefined : (word(OPT_OUT_ERRORS, code) ?? 'Something went wrong. Send the number again.'));
