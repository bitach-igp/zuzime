// The access decision behind the proxy (T-0116, REQ-AUTH-009). Pure: the proxy maps the result
// to a 403 problem, a redirect to sign-in or a pass-through with the admin identity attached.
import { isVpnIp, type Cidr } from './vpn.ts';
import type { AdminSession, SessionFailure, SessionVerdict } from './session.ts';

/** Paths that need the VPN but not a session yet (the sign-in flow itself). */
export const SSO_EXEMPT_PATHS: readonly string[] = ['/auth/sign-in', '/auth/start', '/auth/callback'];

/** `sign_in_unavailable`: no identity provider is configured, so every sign-in is closed (T-1507, ADR-020). */
export type SignInReason = 'no_session' | 'sign_in_unavailable' | SessionFailure;

/** What the gate's `verify` answers: a session verdict, or the closed-sign-in refusal. */
export type GateVerdict = SessionVerdict | { readonly ok: false; readonly reason: 'sign_in_unavailable' };

export type AccessDecision =
  | { readonly kind: 'forbidden_ip' }
  | { readonly kind: 'redirect_sign_in'; readonly reason: SignInReason }
  | { readonly kind: 'allow'; readonly session: AdminSession | undefined };

export interface AccessInput {
  readonly path: string;
  readonly clientIp: string | undefined;
  readonly sessionToken: string | undefined;
  readonly cidrs: readonly Cidr[];
  /** True when no identity provider is configured: every gated path redirects with `sign_in_unavailable`, cookie or not. */
  readonly signInClosed?: boolean;
  readonly verify: (token: string) => Promise<GateVerdict>;
}

/** The 404 body of /auth/start and /auth/callback while no identity provider is configured (T-1507). */
export const SIGN_IN_UNAVAILABLE_PROBLEM = { type: 'https://zuzime.com/problems/not-found', title: 'Not Found', status: 404, code: 'NOT_FOUND', detail: 'Staff sign-in is not available yet.' } as const;

export async function decideAdminAccess(input: AccessInput): Promise<AccessDecision> {
  // 1. VPN first: nothing, not even the sign-in page, is reachable from outside (fail secure).
  if (!isVpnIp(input.clientIp, input.cidrs)) return { kind: 'forbidden_ip' };
  if (SSO_EXEMPT_PATHS.includes(input.path)) return { kind: 'allow', session: undefined };
  // 2. SSO with a phishing-resistant authenticator.
  if (input.signInClosed) return { kind: 'redirect_sign_in', reason: 'sign_in_unavailable' };
  if (!input.sessionToken) return { kind: 'redirect_sign_in', reason: 'no_session' };
  const verdict = await input.verify(input.sessionToken);
  if (!verdict.ok) return { kind: 'redirect_sign_in', reason: verdict.reason };
  return { kind: 'allow', session: verdict.session };
}

/** Copy for the sign-in page. The hardware-key reason is explicit so admins know what to fix. */
export const SIGN_IN_REASON_TEXT: Readonly<Record<SignInReason, string>> = {
  no_session: 'Sign in with your Identity Center account to continue.',
  expired: 'Your session has expired. Sign in again.',
  invalid: 'Your session could not be verified. Sign in again.',
  sign_in_unavailable: 'Staff sign-in is not available yet.',
  hardware_key_required: 'Hardware key required: sign in with a phishing-resistant method (security key or passkey).',
};
