// Adding one beneficiary (T-2081, REQ-INS-031), behind phase1.joinPage: finance and admins send a name and get a single-use link to copy.
// The API gives the link in one answer only, and the page that shows it holds it in its own state. A press that got no answer may have added
// the person, so it keeps its Idempotency-Key; the answer to its repeat has no link.
import type { MyInstitution, Result } from './api.ts';
import { canSend } from './funder-link.ts';
import { intlLocale, t, type CopyKey, type Locale } from './i18n.ts';
import { press, type Kept } from './keyed.ts';

export const FLAG = 'phase1.joinPage';
export const NAME_MAX = 80;
const READ_TIMEOUT_MS = 5_000;

/** Finance and admins, while the capabilities say the flag is on; an answer that cannot be read offers nothing. */
export async function offered(role: MyInstitution['role'], capabilities: (signal: AbortSignal) => Promise<{ features: Readonly<Record<string, boolean>> }>): Promise<boolean> {
  if (!canSend(role)) return false;
  try {
    return (await capabilities(AbortSignal.timeout(READ_TIMEOUT_MS))).features[FLAG] === true;
  } catch {
    return false;
  }
}

/** What the server action hands back: `url` is absent from a replay. */
export interface Added {
  url?: string;
  expiresAt: string;
}
export type Line = { kind: 'added'; name: string } | { kind: 'invalid' | 'limited' | 'signed_out' | 'gone' | 'unknown' | 'retry' };
export type Answer = { kind: 'link'; name: string; url: string; expiresAt: string } | Line;

function answerOfCode(code: string): Line {
  switch (code) {
    case 'VALIDATION_FAILED':
      return { kind: 'invalid' };
    case 'RATE_LIMITED':
    case '429':
      return { kind: 'limited' };
    case 'UNAUTHENTICATED':
      return { kind: 'signed_out' };
    case 'FORBIDDEN':
    case 'NOT_FOUND':
    case 'FEATURE_OFF':
    case '403':
    case '404':
      return { kind: 'gone' };
    default:
      return { kind: 'retry' };
  }
}

/** One press of the form; the key stays with the name, trimmed as the API trims it, until the API's answer settles it. */
export async function submitName(kept: Kept, typed: string, newKey: () => string, call: (name: string, key: string) => Promise<Result<Added>>): Promise<Answer> {
  const name = typed.trim();
  if (name === '' || [...name].length > NAME_MAX) return { kind: 'invalid' };
  const r = await press(kept, name, newKey, (key) => call(name, key));
  if (r.kind === 'unknown') return { kind: 'unknown' };
  if (r.kind === 'refused') return answerOfCode(r.code);
  return r.value.url ? { kind: 'link', name, url: r.value.url, expiresAt: r.value.expiresAt } : { kind: 'added', name };
}

const KEYS: Record<Line['kind'], CopyKey> = {
  added: 'join.added',
  invalid: 'join.invalid',
  limited: 'join.limited',
  signed_out: 'error.signedOut',
  gone: 'join.gone',
  unknown: 'join.unknown',
  retry: 'join.retry',
};

/** The one line an answer with no link reads as. */
export const lineOf = (a: Line, locale: Locale): { text: string; error: boolean } => ({ text: t(KEYS[a.kind], locale, a.kind === 'added' ? { name: a.name } : {}), error: a.kind !== 'added' });

/** When the link ends, in Israel time. */
export const endOf = (expiresAt: string, locale: Locale): string => new Date(expiresAt).toLocaleString(intlLocale(locale), { timeZone: 'Asia/Jerusalem', dateStyle: 'medium', timeStyle: 'short' });
