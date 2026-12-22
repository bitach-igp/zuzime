// A staff invite in the console (T-1802, REQ-INS-020): the link's token shape, the one path an invite leads to, the page that
// carries the first click on to it, and what each answer of the accept call means. The token is in none of these answers.
import type { Schemas } from '@zuz/sdk';
import { statusOf } from './api.ts';
import { dirOf, t, type CopyKey, type Locale } from './i18n.ts';

export const STAFF_INVITE_PATH = '/staff-invite';
/** An accept that has no answer by now reads as unknown. */
export const ACCEPT_TIMEOUT_MS = 10_000;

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
  | { kind: 'gone' | 'expired' | 'used' | 'elsewhere' | 'refused' | 'not_now' | 'unknown' | 'signed_out' | 'none' };

/** The answers that settle this invite for this person: its cookie goes. */
export const endsInvite = (o: Outcome): boolean => ['joined', 'gone', 'expired', 'used', 'elsewhere', 'refused'].includes(o.kind);

/** The API names all three conflicts with one code; its words tell them apart (institutions/team.ts, pinned by a test). */
function conflictOf(detail: unknown): 'expired' | 'used' | 'elsewhere' | 'refused' {
  if (detail === 'This invite has expired; ask for a new one') return 'expired';
  if (detail === 'This invite was already accepted') return 'used';
  return detail === 'Already staff of another institution' ? 'elsewhere' : 'refused';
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
    const status = statusOf(e);
    if (status === undefined || status >= 500) return { kind: 'unknown' };
    if (status === 401) return { kind: 'signed_out' };
    if (status === 404) return { kind: 'gone' };
    if (status === 409) return { kind: conflictOf((e as { problem?: { detail?: unknown } }).problem?.detail) };
    return { kind: status === 400 || status === 422 ? 'refused' : 'not_now' };
  }
}

/** One press: with nothing left to confirm the person goes on to sign-in; anything else is shown. An action that never answers is unknown. */
export async function pressAccept(action: () => Promise<Outcome>): Promise<{ go: '/sign-in' } | { show: Outcome }> {
  const o = await action().catch((): Outcome => ({ kind: 'unknown' }));
  return o.kind === 'joined' && o.role === 'plain' ? { go: '/sign-in' } : { show: o };
}

/** The button stands while this invite can still be accepted. */
export const canAccept = (o: Outcome | undefined, waiting: boolean): boolean => (o ? o.kind === 'unknown' || o.kind === 'not_now' : waiting);

const JOINED_KEY: Record<JoinedRole, CopyKey> = { plain: 'invite.joined', waiting: 'invite.joined.pending', confirmed: 'invite.joined.confirmed', ask: 'invite.joined.ask' };

export function messageKeyOf(o: Outcome): CopyKey {
  if (o.kind === 'joined') return JOINED_KEY[o.role];
  return `invite.${o.kind}`;
}
