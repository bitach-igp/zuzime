// The access decision behind the proxy (T-0116, REQ-AUTH-009). Pure: the proxy maps the result
// to a redirect to sign-in or a pass-through with the admin identity attached.
import type { AdminSession, SessionFailure, SessionVerdict } from './session.ts';
import type { StaffSession } from './staff-session.ts';

/** Paths that need no session yet: the passkey flow (T-1490). */
export const STAFF_EXEMPT_PATHS: readonly string[] = ['/auth/sign-in', '/auth/enrol', '/auth/sign-out'];
/** The OIDC flow's own paths: exempt only while an identity provider is configured, until T-1492 deletes it. */
export const SSO_EXEMPT_PATHS: readonly string[] = ['/auth/start', '/auth/callback'];

/** `sign_in_unavailable`: no identity provider is configured, so every sign-in is closed (T-1507, ADR-020). */
export type SignInReason = 'no_session' | 'sign_in_unavailable' | SessionFailure;

/** What the gate's `verify` answers: a session verdict, or the closed-sign-in refusal. */
export type GateVerdict = SessionVerdict | { readonly ok: false; readonly reason: 'sign_in_unavailable' };

export type AccessDecision =
  /** `clearStaffCookie` only when a staff cookie was sent and no longer resolves. */
  | { readonly kind: 'redirect_sign_in'; readonly reason: SignInReason; readonly clearStaffCookie?: true }
  | { readonly kind: 'allow'; readonly session: AdminSession | undefined; readonly staff?: StaffSession };

export interface AccessInput {
  readonly path: string;
  readonly sessionToken: string | undefined;
  /** True when neither the passkey session nor an identity provider is available: every gated path redirects with `sign_in_unavailable`, cookie or not. */
  readonly signInClosed?: boolean;
  /** True while an identity provider is configured: only then are `/auth/start` and `/auth/callback` exempt and the OIDC cookie read. */
  readonly oidcConfigured?: boolean;
  readonly staffSecret?: string | undefined;
  /** Resolves a staff session secret; throws on anything but a clear answer (an error page, never a pass or a silent sign-out). */
  readonly resolveStaff?: ((secret: string) => Promise<StaffSession | 'signed_out'>) | undefined;
  readonly verify: (token: string) => Promise<GateVerdict>;
}

/** The 404 body of /auth/start and /auth/callback while no identity provider is configured (T-1507). */
export const SIGN_IN_UNAVAILABLE_PROBLEM = { type: 'https://zuzime.com/problems/not-found', title: 'Not Found', status: 404, code: 'NOT_FOUND', detail: 'Staff sign-in is not available yet.' } as const;

export async function decideAdminAccess(input: AccessInput): Promise<AccessDecision> {
  const oidc = input.oidcConfigured ?? !input.signInClosed;
  // 1. The sign-in flow itself needs no session. There is no IP gate (T-1499, owner answer 8).
  if (STAFF_EXEMPT_PATHS.includes(input.path) || (oidc && SSO_EXEMPT_PATHS.includes(input.path))) return { kind: 'allow', session: undefined };
  // 2. The passkey session: the cookie's secret resolved by the API on every request.
  let stale = false;
  if (input.staffSecret && input.resolveStaff) {
    const staff = await input.resolveStaff(input.staffSecret);
    if (staff !== 'signed_out') return { kind: 'allow', session: undefined, staff };
    stale = true;
  }
  const redirect = (reason: SignInReason): AccessDecision => ({ kind: 'redirect_sign_in', reason, ...(stale ? { clearStaffCookie: true as const } : {}) });
  // 3. The OIDC session, only while an identity provider is configured.
  if (input.signInClosed) return redirect('sign_in_unavailable');
  if (oidc && input.sessionToken) {
    const verdict = await input.verify(input.sessionToken);
    return verdict.ok ? { kind: 'allow', session: verdict.session } : redirect(verdict.reason);
  }
  return redirect(stale ? 'expired' : 'no_session');
}

/** Copy for the sign-in page. The hardware-key reason is explicit so admins know what to fix. */
export const SIGN_IN_REASON_TEXT: Readonly<Record<SignInReason, string>> = {
  no_session: 'Sign in with your passkey to continue.',
  expired: 'Your session has expired. Sign in again.',
  invalid: 'Your session could not be verified. Sign in again.',
  sign_in_unavailable: 'Staff sign-in is not available yet.',
  hardware_key_required: 'Hardware key required: sign in with a phishing-resistant method (security key or passkey).',
};

/** The one failure line of sign-in and step-up: never says why (unknown account, bad assertion, expired ceremony and a 5xx all read the same). */
export const SIGN_IN_FAILED_COPY = 'Sign-in failed. Use your Zuz staff passkey on this device or your security key.';
/** The one line for every enrolment code problem (wrong, used, expired, malformed, rate limited, API down). */
export const ENROL_INVALID_COPY = 'This code is not valid. Ask an admin for a new one.';
/** The founding window is closed: Zuz already has its two admins. */
export const ENROL_FOUNDING_COPY = 'Zuz already has its admins; ask one of them to invite you.';
/** The passkey prompt was cancelled or failed during enrolment: not a code problem, so it does not say so. */
export const ENROL_CANCELLED_COPY = 'Passkey setup did not finish. Try again.';
