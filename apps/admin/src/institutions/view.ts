// The console's institutions area (T-0615, REQ-INS-007, REQ-ADM-004): what the screens decide, apart from
// rendering. Finance types an amount in major units and it leaves as minor units (bigint); Masav carries
// shekels and ACH dollars; the recorder of a deposit is never offered Approve or Reject; support sees the
// area but records nothing; an API refusal reaches the screen as words, not as a problem body.
import { format, money, parseMajor, type Currency, type Money } from '@zuz/domain';
import type { AdminActor, AdminDataError, DepositInput, DepositRail, Deposit, InstitutionDetail, KybView, NewInstitutionInput } from '../data/types.ts';
import { STATUS_WORDS } from './kyb.ts';

export const RAILS: readonly { rail: DepositRail; label: string; currencies: readonly Currency[] }[] = [
  { rail: 'masav', label: 'Masav', currencies: ['ILS'] },
  { rail: 'wire', label: 'Wire', currencies: ['ILS', 'USD'] },
  { rail: 'ach', label: 'ACH', currencies: ['USD'] },
];

export type FormProblem = 'amount' | 'currency' | 'rail' | 'reference' | 'date';

/** The record form, checked before any call: everything the API would refuse for shape is refused here first. */
export function parseDepositForm(f: { amount?: string | undefined; currency?: string | undefined; rail?: string | undefined; bankReference?: string | undefined; valueDate?: string | undefined; note?: string | undefined; key?: string | undefined }, now: Date): { ok: true; input: DepositInput } | { ok: false; problems: FormProblem[] } {
  const problems: FormProblem[] = [];
  const rail = RAILS.find((r) => r.rail === f.rail);
  if (!rail) problems.push('rail');
  const currency = f.currency === 'ILS' || f.currency === 'USD' ? f.currency : undefined;
  if (!currency || (rail && !rail.currencies.includes(currency))) problems.push('currency');
  const minor = parseMajor(f.amount ?? '', currency ?? 'ILS');
  if (!minor) problems.push('amount');
  const bankReference = (f.bankReference ?? '').replace(/\s+/g, '').toUpperCase();
  if (!bankReference || bankReference.length > 64) problems.push('reference');
  const valueDate = f.valueDate ?? '';
  const real = /^\d{4}-\d{2}-\d{2}$/.test(valueDate) && new Date(`${valueDate}T00:00:00Z`).toISOString().slice(0, 10) === valueDate;
  if (!real || valueDate > now.toISOString().slice(0, 10)) problems.push('date');
  if (problems.length || !rail || !currency || !minor || !f.key) return { ok: false, problems: problems.length ? problems : ['amount'] };
  return { ok: true, input: { amount: money(minor, currency), rail: rail.rail, bankReference, valueDate, ...(f.note ? { note: f.note.slice(0, 500) } : {}), key: f.key } };
}

export const isFinance = (actor: AdminActor): boolean => actor.roles.includes('finance');

/** Approve and Reject are for a different finance member, on a deposit still pending. */
export const canDecide = (d: Deposit, actor: AdminActor): boolean => d.status === 'pending' && !d.recordedByMe && isFinance(actor);
/** Approve alone, on one's own open proposal, where one person may (`ui/own-approval.ts`). */
export const canApproveOwn = (d: Deposit, actor: AdminActor, own: boolean): boolean => own && d.status === 'pending' && d.recordedByMe && isFinance(actor);

const PROBLEM_WORDS: Record<FormProblem, string> = {
  amount: 'Enter the amount from the statement, above zero, like 20,000.00.',
  currency: 'Masav carries shekels and ACH dollars; a wire can carry either.',
  rail: 'Choose how the money arrived: Masav, wire or ACH.',
  reference: 'Enter the bank reference from the statement line, up to 64 characters.',
  date: 'Enter the value date from the statement; it cannot be in the future.',
};
export const problemWords = (p: FormProblem): string => PROBLEM_WORDS[p];

/** An API refusal, carried back on the redirect, in words. */
export function errorWords(code: string | undefined): string | undefined {
  switch (code) {
    case undefined:
      return undefined;
    case 'CONFLICT':
      return 'That bank reference is already recorded on this rail, or the deposit was already decided. Check the list below before recording it again.';
    case 'SAME_APPROVER':
      return 'You recorded this deposit, so a different finance member approves or rejects it.';
    case 'FORBIDDEN':
      return 'Only Zuz finance can record, approve or reject deposits.';
    case 'NOT_FOUND':
      return 'That institution or deposit no longer exists.';
    case 'INVALID':
      return 'The API refused the entry: check the amount, the currency for the rail, the reference and the date.';
    case 'UNAVAILABLE':
      return 'Deposits are not switched on, or the API is unavailable. Nothing was recorded.';
    default:
      return 'Something went wrong. Nothing was recorded; try again.';
  }
}

export const money$ = (m: Money): string => format(m);
export const formProblem = (v: string | undefined): FormProblem | undefined => (v && v in PROBLEM_WORDS ? (v as FormProblem) : undefined);

// A new institution (T-1800, REQ-ADM-004). Lengths are counted as the API counts them: trimmed, in UTF-16 units.
export const canCreateInstitution = (actor: AdminActor): boolean => actor.roles.includes('admin');

// The country asked for (T-2312) is sent as `market`, and fixes the currency.
export const COUNTRY_LABEL = 'Country it is registered in';
export const COUNTRY_PLACEHOLDER = 'Choose a country';
export const COUNTRIES = [
  { market: 'US', words: 'United States (payments in dollars)' },
  { market: 'IL', words: 'Israel (payments in shekels)' },
] as const;
export const COUNTRY_FIXED_WORDS = 'This choice cannot be changed later. A US non-profit that will fund beneficiaries’ cards is registered as United States.';

export type NewInstitutionProblem = 'name' | 'market' | 'reason' | 'key';
/** The form's fields as typed. */
export interface NewInstitutionTyped {
  name?: string | undefined;
  market?: string | undefined;
  reason?: string | undefined;
  key?: string | undefined;
}

export function parseNewInstitution(f: NewInstitutionTyped): { ok: true; input: NewInstitutionInput; key: string } | { ok: false; problems: NewInstitutionProblem[] } {
  const name = (f.name ?? '').trim();
  const reason = (f.reason ?? '').trim();
  const market = f.market === 'US' || f.market === 'IL' ? f.market : undefined;
  const problems: NewInstitutionProblem[] = [];
  if (!name || name.length > 120) problems.push('name');
  if (!market) problems.push('market');
  if (!reason || reason.length > 500) problems.push('reason');
  if (!f.key) problems.push('key');
  return problems.length || !market || !f.key ? { ok: false, problems } : { ok: true, input: { name, market, reason }, key: f.key };
}

const NEW_PROBLEM_WORDS: Record<NewInstitutionProblem, string> = {
  name: 'Enter the institution’s name, up to 120 characters.',
  market: 'Choose the country it is registered in: United States or Israel.',
  reason: 'Say why, up to 500 characters: the audit log keeps it.',
  key: 'The form was incomplete. Open it again.',
};
export const newInstitutionProblemWords = (p: NewInstitutionProblem): string => NEW_PROBLEM_WORDS[p];

export const NEW_CONFLICT_WORDS = 'An earlier press of this form already created an institution with other details, so this press created nothing. Look at the list of institutions before creating another.';

/** What the form says above itself when a create did not go through; `rate` is a CONFLICT the binding marks as too many tries. */
export function createRefusal(code: AdminDataError['code'], field: string | undefined): { status: number; words: string } {
  if (field === 'rate') return { status: 429, words: 'Too many tries. Wait a little, then press Create institution again without changing anything.' };
  if (code === 'FORBIDDEN') return { status: 403, words: 'Only admins create institutions. This press created nothing.' };
  if (code === 'INVALID') return { status: 422, words: 'The API refused the name, country or reason. This press created nothing.' };
  return { status: 503, words: 'The API is unavailable. Press Create institution again without changing anything.' };
}
export const CREATE_UNKNOWN_WORDS = 'No clear answer came back, so the institution may or may not have been created. Press Create institution again without changing anything: the same press cannot make a second one.';

const HTML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => HTML_ENTITIES[c]!);

/**
 * The form given back to a plain (not fetch-driven) post that did not create: the same attempt key and what was typed, in the answer's
 * body and never in an address. With the page's script the form stays on screen and only the words are answered.
 * `countryWords` stand beside the country field; `words` stand above the form.
 */
export function newInstitutionRetryPage(typed: NewInstitutionTyped, words: string, countryWords?: string): string {
  const v = (s: string | undefined) => escapeHtml(s ?? '');
  const none = COUNTRIES.some((c) => c.market === typed.market) ? '' : ' selected';
  const options = `<option value="" disabled${none}>${COUNTRY_PLACEHOLDER}</option>${COUNTRIES.map((c) => `<option value="${c.market}"${typed.market === c.market ? ' selected' : ''}>${c.words}</option>`).join('')}`;
  const invalid = countryWords ? ' aria-invalid="true" aria-describedby="market-error"' : '';
  const beside = countryWords ? `<br><span id="market-error" role="alert">${escapeHtml(countryWords)}</span>` : '';
  const above = words ? `<p role="alert">${escapeHtml(words)}</p>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>New institution</title></head><body><main><h1>New institution</h1>${above}<form method="post" action="/institutions/new/actions"><input type="hidden" name="key" value="${v(typed.key)}"><p><label>Name<br><input name="name" dir="auto" maxlength="120" required value="${v(typed.name)}"></label></p><p><label>${COUNTRY_LABEL}<br><select name="market" required${invalid}>${options}</select>${beside}</label></p><p>${COUNTRY_FIXED_WORDS}</p><p><label>Reason<br><input name="reason" dir="auto" maxlength="500" required value="${v(typed.reason)}"></label></p><p><button type="submit">Create institution</button></p></form><p><a href="/institutions">Back to institutions</a></p></main></body></html>`;
}

/** One line of an institution's "Setup" card (T-2312): `done` is absent where staff are not told, `page` where no console page does it. */
export interface SetupLine {
  label: string;
  words: string;
  done?: boolean;
  page?: 'staff' | 'kyb';
}

export function setupLines(inst: Pick<InstitutionDetail, 'staff' | 'pendingGrants'>, kyb: Pick<KybView, 'decision'> | undefined): SetupLine[] {
  const named = (role: 'admin' | 'finance', label: string): SetupLine => {
    const who = inst.staff.filter((s) => s.active && s.role === role).map((s) => s.phoneMasked ?? s.partyId);
    const missing = inst.pendingGrants.some((g) => g.role === role) ? 'Waiting for a second admin' : 'Not named yet';
    return { label, words: who.join(', ') || missing, done: who.length > 0, page: 'staff' };
  };
  const decision = kyb?.decision;
  return [
    named('admin', 'Admin'),
    named('finance', 'Finance'),
    { label: 'KYB', words: decision?.decidedAt ? STATUS_WORDS[decision.status] : 'Not decided yet', done: decision?.status === 'approved' || decision?.status === 'approved_with_limits', page: 'kyb' },
    // The API gives staff no US account state.
    { label: 'US account', words: 'Asked in their console' },
  ];
}
