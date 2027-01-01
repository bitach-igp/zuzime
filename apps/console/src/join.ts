// Adding one beneficiary (T-2081, REQ-INS-031), behind phase1.joinPage: finance and admins send a name and get a single-use link to copy.
// The API gives the link in one answer only, and the page that shows it holds it in its own state. A press that got no answer may have added
// the person, so it keeps its Idempotency-Key; the answer to its repeat has no link.
// T-2082: the requests, and what staff do with one. An approval and the open of the per-diem account are two calls with a key and an answer
// each: once the approval is known to be made it is not sent again. A call with no answer is not confirmed until the API says what happened.
// T-2301: a person whose phone has an account joins with it, by an invite that staff send. The request ends as `invited`; its link can be replaced
// while nobody has taken the place.
import type { ApiError, Schemas } from '@zuz/sdk';
import { codeOf, type MyInstitution, type Result } from './api.ts';
import { canSend } from './funder-link.ts';
import { intlLocale, t, type CopyKey, type Locale } from './i18n.ts';
import { leavesOpen, press, UNCONFIRMED, type Kept } from './keyed.ts';
import { lineOf as perDiemLine, settled, type PerDiemAnswer } from './per-diem.ts';
import { keyFor } from './webhooks.ts';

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

export type JoinRequest = Schemas['JoinRequest'];
export type Reason = 'not_known' | 'wrong_details' | 'duplicate';
export const REASONS: readonly Reason[] = ['not_known', 'wrong_details', 'duplicate'];

/** One request as the page shows it. `time` is when a waiting one was sent, and when the link of an open or an invited one ends. */
export interface Row {
  id: string;
  memberId: string;
  name: string;
  waiting: boolean;
  invited?: true;
  createdAt: string;
  time: string;
  given?: { name: string; phoneLast4: string; category: Schemas['RecipientCategory'] };
}

/** The waiting ones first, each group newest first. */
export const inOrder = (rows: readonly Row[]): Row[] => [...rows].sort((a, b) => Number(b.waiting) - Number(a.waiting) || b.createdAt.localeCompare(a.createdAt));

/** Read in the order open, submitted, invited: a request that moved between two reads is in both, and the later one counts. A submitted one with nothing given has ended meanwhile. */
export function rowsOf(open: readonly JoinRequest[], submitted: readonly JoinRequest[], locale: Locale, invited: readonly JoinRequest[] = []): Row[] {
  const asked = new Set(invited.map((r) => r.id));
  const waiting = new Set(submitted.map((r) => r.id));
  return inOrder([
    ...submitted.flatMap(({ given, ...r }): Row[] =>
      given && !asked.has(r.id) ? [{ id: r.id, memberId: r.memberId, name: r.name, waiting: true, createdAt: r.createdAt, time: endOf(r.submittedAt ?? r.createdAt, locale), given: { name: `${given.firstName} ${given.lastName}`, phoneLast4: given.phoneLast4, category: given.category } }] : [],
    ),
    ...invited.map((r): Row => ({ id: r.id, memberId: r.memberId, name: r.name, waiting: false, invited: true, createdAt: r.createdAt, time: endOf(r.expiresAt, locale) })),
    ...open.filter((r) => !waiting.has(r.id) && !asked.has(r.id)).map((r): Row => ({ id: r.id, memberId: r.memberId, name: r.name, waiting: false, createdAt: r.createdAt, time: endOf(r.expiresAt, locale) })),
  ]);
}

/** The code a server action hands back for an API refusal. A conflict that carries the API's code is its answer; a bare one leaves it open. */
export function codeOfDecision(e: ApiError): string {
  if (e.status === 409 && e.code === 'IDEMPOTENCY_CONFLICT') return e.problem['reason'] === 'account_exists' ? 'account_exists' : 'IDEMPOTENCY_CONFLICT';
  return leavesOpen(e.status) ? UNCONFIRMED : (codeOf(e) ?? UNCONFIRMED);
}

export type Why = 'account_exists' | 'ended' | 'limited' | 'signed_out' | 'gone' | 'unknown' | 'retry';
function whyOf(code: string): Why {
  if (code === UNCONFIRMED) return 'unknown';
  if (code === 'account_exists') return 'account_exists';
  if (code === 'IDEMPOTENCY_CONFLICT') return 'ended';
  const { kind } = answerOfCode(code);
  return kind === 'limited' || kind === 'signed_out' || kind === 'gone' ? kind : 'retry';
}

/** One press of a decision. The API's answer about the request itself settles a press that was not confirmed; any other refusal does not. */
export async function decide<T>(kept: Kept, what: string, newKey: () => string, call: (key: string) => Promise<Result<T>>): Promise<{ kind: 'done'; value: T } | { kind: 'no'; why: Why }> {
  const key = keyFor(kept, what, newKey);
  const r = await call(key).catch((): Result<T> => ({ ok: false, code: UNCONFIRMED }));
  if (r.ok) {
    kept.delete(what);
    return { kind: 'done', value: r.value };
  }
  const why = whyOf(r.code);
  if (why === 'unknown') kept.set(what, { key, unclear: true });
  if (kept.get(what)?.unclear && why !== 'account_exists' && why !== 'ended') return { kind: 'no', why: 'unknown' };
  kept.delete(what);
  return { kind: 'no', why };
}

/** `off`: wallet.perDiem was off, so the open was not asked for. */
export type Opening = PerDiemAnswer['kind'] | 'off';
export type Approval = { approval: Why | 'cancelled' } | { approval: 'approved'; opening: Opening };
export interface ApproveDeps {
  newKey: () => string;
  stepUp: () => Promise<'passed' | 'cancelled' | 'signed_out'>;
  approve: (requestId: string, key: string) => Promise<Result<true>>;
  open: (memberId: string, key: string) => Promise<Result<PerDiemAnswer>>;
}

/** An open to press again for; every other answer is left to the card on the member's page. */
export const opensAgain = (o: Opening): boolean => o !== 'off' && !settled({ kind: o });

/** One press: the passkey, the approval unless it is made, then the open under a key of its own. */
export async function pressApprove(d: ApproveDeps, kept: Kept, r: { id: string; memberId: string }, last: Approval | undefined, perDiem: boolean): Promise<Approval> {
  const before = last?.approval === 'approved' ? last.opening : undefined;
  const passed = await d.stepUp();
  if (passed !== 'passed') {
    if (last?.approval === 'unknown' || before === 'unknown') return last!;
    return before ? { approval: 'approved', opening: passed === 'signed_out' ? 'signed_out' : 'retry' } : { approval: passed };
  }
  if (!before) {
    const a = await decide(kept, 'approve', d.newKey, (key) => d.approve(r.id, key));
    if (a.kind === 'no') return { approval: a.why === 'limited' ? 'retry' : a.why };
    if (!perDiem) return { approval: 'approved', opening: 'off' };
  }
  const key = keyFor(kept, 'open', d.newKey);
  const o = await d.open(r.memberId, key).then(
    (a): PerDiemAnswer['kind'] => (a.ok ? a.value.kind : a.code === 'UNAUTHENTICATED' ? 'signed_out' : a.code === 'FORBIDDEN' ? 'gone' : 'retry'),
    (): PerDiemAnswer['kind'] => 'unknown',
  );
  // As on the card, and `hidden` too: it does not say what became of the first one.
  if (before === 'unknown' && (opensAgain(o) || o === 'hidden')) return { approval: 'approved', opening: 'unknown' };
  return { approval: 'approved', opening: o };
}

export interface InviteDeps {
  newKey: () => string;
  stepUp: ApproveDeps['stepUp'];
  invite: (requestId: string, key: string) => Promise<Result<Added>>;
}
export type Invited = Added | Why | 'cancelled';

/** One press for an invite's link: the passkey, then the call. An invite that was not confirmed stays so until the API says what became of it. */
export async function pressInvite(d: InviteDeps, kept: Kept, requestId: string, last: Invited | undefined): Promise<Invited> {
  const passed = await d.stepUp();
  if (passed !== 'passed') return last === 'unknown' ? last : passed;
  const a = await decide(kept, 'invite', d.newKey, (key) => d.invite(requestId, key));
  return a.kind === 'done' ? a.value : a.why;
}

/** The open's answer in the words of the per-diem card. The card has none for `hidden`, which does not say whether there is an account. */
export const openingLine = (o: Opening, locale: Locale): { text: string; error: boolean } =>
  o === 'off' ? { text: t('join.approved.notOpened', locale), error: false } : (perDiemLine({ kind: o }, locale) ?? { text: t('join.approved.seeMember', locale), error: true });

export type Act = 'approve' | 'refuse' | 'renew' | 'invite';
const WHY: Record<Exclude<Why, 'unknown'> | 'cancelled', CopyKey> = {
  account_exists: 'join.approve.accountExists',
  ended: 'join.decide.ended',
  limited: 'join.renew.limited',
  signed_out: 'error.signedOut',
  gone: 'join.gone',
  retry: 'join.decide.retry',
  cancelled: 'team.cancelled',
};
/** The one line an act that was not carried out reads as. */
export const wordsOf = (act: Act, why: Why | 'cancelled', locale: Locale): string => t(why === 'unknown' ? `join.${act}.unknown` : why === 'limited' && act === 'invite' ? 'join.invite.limited' : WHY[why], locale);
