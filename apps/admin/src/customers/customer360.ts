// Customer 360 view (T-0901, A01): one page that answers "what is going on with this person" with
// nothing an ops admin should not see. Phone and email are masked; there is no PAN anywhere.
import { format, type Money } from '@zuz/domain';
import type { AdminActor, CustomerRecord } from '../data/types.ts';

export const REASON_MAX = 500;
export const REVOKE_WARNING = 'The assistant loses access at its next call. The member can connect it again.';
const REVOKED_SHOWN = 10;

/** One assistant grant as the card words it. The client's name is its own words. */
export interface GrantView {
  id: string;
  clientName: string;
  can: string[];
  connected: string;
  lastUsed: string;
  /** The day it ended; absent while it is active. */
  revoked?: string | undefined;
  /** Whether the Revoke form is offered. A convenience: the API's role check is the gate. */
  revocable: boolean;
}

export interface Customer360 {
  partyId: string;
  displayName: string;
  phoneMasked: string;
  emailMasked: string | undefined;
  locale: 'en' | 'he';
  mode: CustomerRecord['mode'];
  memberSince: string;
  flags: string[];
  riskTier?: CustomerRecord['riskTier'];
  kyc: CustomerRecord['kyc'];
  memberships: CustomerRecord['memberships'];
  /** Available is spendable now (the member's Home shows the same); total adds what is held. */
  balances: { id: string; currency: 'USD' | 'ILS'; available: string; holds: string; total: string }[];
  cards: CustomerRecord['cards'];
  openCases: CustomerRecord['cases'];
  consents: CustomerRecord['consents'];
  activeGrants: GrantView[];
  /** The most recently revoked, newest first. */
  revokedGrants: GrantView[];
  feeAuthorizations: { id: string; holder: string; signedAs: string; version: number; fee: string; granted: string; status: string }[];
  audit: CustomerRecord['audit'];
}

/**
 * +972501234567 → •••• 4567. Only the last four digits survive; country codes narrow a person down
 * too. A phone the API already masked (T-0907) passes through unchanged.
 */
export function maskPhone(e164: string): string {
  if (/^•••• \d{4}$/.test(e164)) return e164;
  const m = /^\+\d{3,}(\d{4})$/.exec(e164);
  return m ? `•••• ${m[1]}` : '••••';
}

/** noa@example.com → n••@example.com */
export function maskEmail(email: string | undefined): string | undefined {
  if (!email) return undefined;
  const [local, domain] = email.split('@');
  if (!local || !domain) return '•••';
  return `${local[0]}••@${domain}`;
}

const fmt = (m: Money) => format(m, 'en-US');

const SIGNER_LABEL = { member: 'Member', institution_signatory: 'Institution signatory' } as const;
const REVOCATION_LABEL = { member: 'member', superseded: 'superseded', account_closed: 'account closed', staff: 'staff' } as const;

/** The IP and device of a grant are evidence kept in the record; the model never carries them (T-1529). */
function feeAuthorization(a: CustomerRecord['feeAuthorizations'][number]): Customer360['feeAuthorizations'][number] {
  const where = a.institutionName ?? 'an unnamed institution';
  return {
    id: a.id,
    holder: a.holderKind === 'institution' ? `Institution ${where}` : `Member at ${where}`,
    signedAs: SIGNER_LABEL[a.signerRole],
    version: a.agreementVersion,
    fee: fmt(a.fee),
    granted: a.grantedAt.slice(0, 10),
    status: a.revokedAt ? `Revoked ${a.revokedAt.slice(0, 10)}${a.revocationReason ? ` (${REVOCATION_LABEL[a.revocationReason]})` : ''}` : 'Live',
  };
}

const SCOPE_WORDS: Record<string, string> = {
  'balances:read': 'See balances',
  'transactions:read': 'See transactions',
  'card:status:read': 'See whether the card is frozen',
  'esim:read': 'See eSIM usage',
  'card:freeze': 'Freeze the card',
  'limits:propose': 'Propose limit changes for the member to approve',
  'p2p:propose': 'Propose payments for the member to approve',
  'load:propose': 'Propose loads for the member to approve',
};
export const scopePhrase = (scope: string): string => (Object.hasOwn(SCOPE_WORDS, scope) ? SCOPE_WORDS[scope]! : scope);

export const canRevokeGrants = (actor: AdminActor): boolean => actor.roles.includes('compliance') || actor.roles.includes('admin');

function grantView(g: CustomerRecord['grants'][number], mayRevoke: boolean): GrantView {
  return {
    id: g.id,
    clientName: g.clientName,
    can: g.scopes.map(scopePhrase),
    connected: `Connected ${g.createdAt.slice(0, 10)}`,
    lastUsed: g.lastUsedAt ? `Last used ${g.lastUsedAt.slice(0, 16).replace('T', ' ')} UTC` : 'Never used',
    ...(g.revokedAt ? { revoked: `Revoked ${g.revokedAt.slice(0, 10)}` } : {}),
    revocable: mayRevoke && !g.revokedAt,
  };
}

const DONE_WORDS: Record<string, string> = {
  revoked: 'Revoked. The assistant loses access at its next call.',
};
const ERROR_WORDS: Record<string, string> = {
  OUTCOME_UNKNOWN: 'There was no clear answer, so the grant may or may not have been revoked. Check it in the list before you try again.',
  SESSION_ENDED: 'Your session has ended. Sign in again, then try again. Nothing was changed.',
  NOT_FOUND: 'This grant was already revoked or is not this customer\'s.',
  FORBIDDEN: 'Only compliance and admin staff revoke an assistant grant. Nothing was changed.',
  CONFLICT: 'The API refused this change. Nothing was changed.',
  INVALID: 'The API refused the request as written. Nothing was changed.',
  UNAVAILABLE: 'Assistant grants cannot be revoked right now. Nothing was changed.',
  RATE_LIMITED: 'Too many tries. Wait a little, then try again. Nothing was changed.',
  STEP_UP_REQUIRED: 'Confirm with your passkey, then send the form again. Nothing was changed.',
};
const PROBLEM_WORDS: Record<string, string> = {
  confirm: 'Tick the box to confirm. Nothing was sent.',
  reason: `Give a reason of up to ${REASON_MAX} characters. Nothing was sent.`,
  form: 'The form was incomplete. Nothing was sent. Reload the page and try again.',
};
const wordsIn = (words: Record<string, string>) => (code: string | undefined): string | undefined => (code !== undefined && Object.hasOwn(words, code) ? words[code] : undefined);
export const grantDoneWords = wordsIn(DONE_WORDS);
export const grantErrorWords = wordsIn(ERROR_WORDS);
export const grantProblemWords = wordsIn(PROBLEM_WORDS);

export function customer360(c: CustomerRecord, now: Date, actor?: AdminActor): Customer360 {
  const mayRevoke = actor ? canRevokeGrants(actor) : false;
  const revoked = c.grants.filter((g) => g.revokedAt).sort((a, b) => b.revokedAt!.localeCompare(a.revokedAt!));
  const flags: string[] = [];
  if (c.restrictedUntil && Date.parse(c.restrictedUntil) > now.getTime()) flags.push('recovery_hold');
  if (c.kyc.status !== 'verified') flags.push(`kyc_${c.kyc.status}`);
  if (c.cards.some((k) => k.status === 'frozen')) flags.push('card_frozen');
  if (c.cases.some((k) => k.status === 'open' || k.status === 'investigating')) flags.push('open_case');
  if (c.memberships.some((m) => m.status === 'past_due')) flags.push('past_due');
  return {
    partyId: c.partyId,
    displayName: c.displayName,
    phoneMasked: maskPhone(c.phone),
    emailMasked: maskEmail(c.email),
    locale: c.locale,
    mode: c.mode,
    memberSince: c.createdAt.slice(0, 10),
    flags,
    ...(c.riskTier ? { riskTier: c.riskTier } : {}),
    kyc: c.kyc,
    memberships: c.memberships,
    balances: c.accounts.map((a) => ({ id: a.id, currency: a.currency, available: fmt(a.available), holds: fmt(a.holds), total: fmt({ minor: a.available.minor + a.holds.minor, currency: a.currency }) })),
    cards: c.cards,
    openCases: c.cases.filter((k) => k.status === 'open' || k.status === 'investigating'),
    consents: c.consents,
    activeGrants: c.grants.filter((g) => !g.revokedAt).map((g) => grantView(g, mayRevoke)),
    revokedGrants: revoked.slice(0, REVOKED_SHOWN).map((g) => grantView(g, mayRevoke)),
    feeAuthorizations: c.feeAuthorizations.map(feeAuthorization),
    audit: [...c.audit].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 50),
  };
}
