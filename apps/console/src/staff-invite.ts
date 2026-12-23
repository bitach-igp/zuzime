// A staff invite in the console (T-1802, REQ-INS-020): the link's token shape, the one path an invite leads to, the page that
// carries the first click on to it, and what each answer of the API means: the view that names what is accepted (T-1896), then
// the accept. The token is in none of these answers.
import type { Schemas } from '@zuz/sdk';
import { statusOf } from './api.ts';
import { dirOf, t, type CopyKey, type Locale } from './i18n.ts';
import { ROLES } from './team.ts';

export const STAFF_INVITE_PATH = '/staff-invite';
/** An accept that has no answer by now reads as unknown. */
export const ACCEPT_TIMEOUT_MS = 10_000;
/** A view that has no answer by now reads as unavailable. */
export const VIEW_TIMEOUT_MS = 5_000;

/** The API's token: base64url, 1 to 128 characters. */
export const isInviteToken = (v: string | undefined): v is string => !!v && /^[A-Za-z0-9_-]{1,128}$/.test(v);

/** A fixed page of our own that moves on to the invite page; it holds no value from the request. */
export const continuePage = (locale: Locale): string =>
  `<!doctype html><html lang="${locale}" dir="${dirOf(locale)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
  `<meta http-equiv="refresh" content="0;url=${STAFF_INVITE_PATH}"><title>${t('app.title', locale)}</title></head>` +
  `<body><p><a href="${STAFF_INVITE_PATH}">${t('invite.continue', locale)}</a></p></body></html>`;

/** Where a joined person's role stands: given with the join, waiting for the second approver, confirmed, or one to ask about. */
export type JoinedRole = 'plain' | 'waiting' | 'confirmed' | 'ask';

export type Outcome =
  | { kind: 'joined'; role: JoinedRole }
  | { kind: Refusal | 'not_now' | 'unknown' | 'signed_out' | 'none' | 'changed' };

type Settled = 'expired' | 'used' | 'elsewhere' | 'refused';
type Refusal = 'gone' | Settled;

/**
 * What the page knows of the kept invite before a press. `shown` names the invite these words belong to: it goes back with the press, or
 * with the end of an invite that is refused. A view that was not found settles nothing: only an accept that is told so ends the invite.
 */
export type View =
  | (Schemas['StaffInvitePreview'] & { kind: 'open'; shown: string })
  | { kind: Settled; shown: string }
  | { kind: 'not_found' | 'unavailable' | 'signed_out' | 'none' };

/** The answers that settle this invite for this person: its cookie goes. */
export const endsInvite = (o: Outcome): boolean => ['joined', 'gone', 'expired', 'used', 'elsewhere', 'refused'].includes(o.kind);

/** The API names all three conflicts with one code; the `reason` beside it tells them apart. */
function conflictOf(reason: unknown): Settled {
  if (reason === 'expired') return 'expired';
  if (reason === 'accepted') return 'used';
  return reason === 'other_institution' ? 'elsewhere' : 'refused';
}

/** What a failed call says of the invite: the same for the view and for the accept. */
function failureOf(e: unknown): Refusal | 'unknown' | 'signed_out' | 'not_now' {
  const status = statusOf(e);
  if (status === undefined || status >= 500) return 'unknown';
  if (status === 401) return 'signed_out';
  if (status === 404) return 'gone';
  if (status === 409) return conflictOf((e as { problem?: { reason?: unknown } }).problem?.reason);
  return status === 400 || status === 422 ? 'refused' : 'not_now';
}

/** A role is confirmed only while the person holds the one granted; a grant is waiting only while its status says so and its expiry is ahead. */
function roleOf({ staff, grant }: Schemas['StaffChange'], now: Date): JoinedRole {
  if (!grant) return 'plain';
  if (grant.status === 'approved') return staff?.role === grant.payload['role'] ? 'confirmed' : 'ask';
  const open = grant.status === 'pending' || grant.status === 'awaiting_second_approval';
  return open && Date.parse(grant.expiresAt) > now.getTime() ? 'waiting' : 'ask';
}

/** One accept call, read. Every failure becomes an outcome here and stays here: none is thrown or logged. */
export async function acceptInvite(call: () => Promise<Schemas['StaffChange']>, now: Date = new Date()): Promise<Outcome> {
  try {
    const r = await call();
    return { kind: 'joined', role: roleOf(r, now) };
  } catch (e) {
    return { kind: failureOf(e) };
  }
}

/** One view call, read. It is open only when the answer names the institution, a role this console has words for, and the end. */
export async function readInvite(call: () => Promise<Schemas['StaffInvitePreview']>, shown: string): Promise<View> {
  try {
    const { institutionName, role, expiresAt } = await call();
    if (typeof institutionName !== 'string' || !institutionName.trim() || !ROLES.includes(role) || Number.isNaN(Date.parse(expiresAt))) return { kind: 'unavailable' };
    return { kind: 'open', institutionName, role, expiresAt, shown };
  } catch (e) {
    const kind = failureOf(e);
    if (kind === 'unknown' || kind === 'not_now') return { kind: 'unavailable' };
    if (kind === 'signed_out') return { kind };
    return kind === 'gone' ? { kind: 'not_found' } : { kind, shown };
  }
}

/**
 * The page's question on opening. An action that never answers is unavailable. A refusal then ends the invite it is about, in a call of
 * its own: the cookie is read again there, so an invite opened while the answer was on its way stays kept.
 */
export async function openInvite(ask: () => Promise<View>, end: (shown: string) => Promise<void>): Promise<View> {
  const view = await ask().catch((): View => ({ kind: 'unavailable' }));
  if (view.kind !== 'open' && 'shown' in view) await end(view.shown).catch(() => undefined);
  return view;
}

/** One press: with nothing left to confirm the person goes on to sign-in; anything else is shown. An action that never answers is unknown. */
export async function pressAccept(action: () => Promise<Outcome>): Promise<{ go: '/sign-in' } | { show: Outcome }> {
  const o = await action().catch((): Outcome => ({ kind: 'unknown' }));
  return o.kind === 'joined' && o.role === 'plain' ? { go: '/sign-in' } : { show: o };
}

/** The button stands once the invite is shown, and while it can still be accepted. */
export const canAccept = (view: View | undefined, o: Outcome | undefined): view is View & { kind: 'open' } => view?.kind === 'open' && (!o || o.kind === 'unknown' || o.kind === 'not_now');

/** The answers after which the page can ask for the kept invite again. */
export const canLookAgain = (o: Outcome | View): boolean => o.kind === 'unavailable' || o.kind === 'not_found' || o.kind === 'changed';

const JOINED_KEY: Record<JoinedRole, CopyKey> = { plain: 'invite.joined', waiting: 'invite.joined.pending', confirmed: 'invite.joined.confirmed', ask: 'invite.joined.ask' };

export function messageKeyOf(o: Outcome | Exclude<View, { kind: 'open' }>): CopyKey {
  if (o.kind === 'joined') return JOINED_KEY[o.role];
  return o.kind === 'not_found' ? 'invite.gone' : `invite.${o.kind}`;
}
