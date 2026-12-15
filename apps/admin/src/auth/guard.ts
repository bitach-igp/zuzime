// The access decision behind the proxy (T-0116, REQ-AUTH-009, T-1492). Pure: the proxy maps the result
// to a redirect to sign-in or a pass-through with the staff identity attached. The passkey session (T-1490) is the only way in.
import type { StaffSession } from './staff-session.ts';

/** Paths that need no session yet: the passkey flow (T-1490). */
export const STAFF_EXEMPT_PATHS: readonly string[] = ['/auth/sign-in', '/auth/enrol', '/auth/sign-out'];

/** Why the admin is sent to sign-in: no session cookie, or one the API no longer resolves. */
export type SignInReason = 'no_session' | 'expired';

export type AccessDecision =
  /** `clearStaffCookie` only when a staff cookie was sent and no longer resolves. */
  | { readonly kind: 'redirect_sign_in'; readonly reason: SignInReason; readonly clearStaffCookie?: true }
  | { readonly kind: 'allow'; readonly staff?: StaffSession };

export interface AccessInput {
  readonly path: string;
  readonly staffSecret?: string | undefined;
  /** Resolves a staff session secret; throws on anything but a clear answer (an error page, never a pass or a silent sign-out). Absent where the console has no API (memory data). */
  readonly resolveStaff?: ((secret: string) => Promise<StaffSession | 'signed_out'>) | undefined;
}

export async function decideAdminAccess(input: AccessInput): Promise<AccessDecision> {
  // 1. The sign-in flow itself needs no session. There is no IP gate (T-1499, owner answer 8).
  if (STAFF_EXEMPT_PATHS.includes(input.path)) return { kind: 'allow' };
  // 2. The passkey session: the cookie's secret resolved by the API on every request.
  if (input.staffSecret && input.resolveStaff) {
    const staff = await input.resolveStaff(input.staffSecret);
    if (staff !== 'signed_out') return { kind: 'allow', staff };
    return { kind: 'redirect_sign_in', reason: 'expired', clearStaffCookie: true };
  }
  return { kind: 'redirect_sign_in', reason: 'no_session' };
}

/** Copy for the sign-in page, by the reason the gate gave. */
export const SIGN_IN_REASON_TEXT: Readonly<Record<SignInReason, string>> = {
  no_session: 'Sign in with your passkey to continue.',
  expired: 'Your session has expired. Sign in again.',
};

/** The one failure line of sign-in and step-up: never says why (unknown account, bad assertion, expired ceremony and a 5xx all read the same). */
export const SIGN_IN_FAILED_COPY = 'Sign-in failed. Use your Zuz staff passkey on this device or your security key.';
/** The one line for every enrolment code problem (wrong, used, expired, malformed, rate limited, API down). */
export const ENROL_INVALID_COPY = 'This code is not valid. Ask an admin for a new one.';
/** The founding window is closed: Zuz already has its two admins. */
export const ENROL_FOUNDING_COPY = 'Zuz already has its admins; ask one of them to invite you.';
/** The passkey prompt was cancelled or failed during enrolment: not a code problem, so it does not say so. */
export const ENROL_CANCELLED_COPY = 'Passkey setup did not finish. Try again.';
