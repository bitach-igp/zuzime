// The request-level gate (T-0116, REQ-AUTH-009), pure over a small request shape so it is tested
// without Next. `proxy.ts` at the app root adapts NextRequest to this and NextResponse from it.
import { decideAdminAccess, SSO_EXEMPT_PATHS, type GateVerdict, type SignInReason } from './guard.ts';
import { verifySession, type SessionVerifier } from './session.ts';

export interface ProxyRequest {
  readonly path: string;
  readonly search?: string;
  readonly headers: { get(name: string): string | null };
  readonly sessionCookie: string | undefined;
}

export interface ProxyEnv {
  /** Undefined when no identity provider is configured (T-1507): every sign-in is closed. */
  readonly verifier: SessionVerifier | undefined;
  readonly now?: Date;
}

export type ProxyResult =
  | { readonly kind: 'redirect'; readonly location: string; readonly reason: SignInReason }
  | { readonly kind: 'next'; readonly subject: string | undefined; readonly roles: readonly string[] };

export const SIGN_IN_PATH = '/auth/sign-in';
/** Header the proxy sets for pages; never trusted from the client (the proxy strips it first). */
export const ADMIN_SUBJECT_HEADER = 'x-zuz-admin-subject';
export const ADMIN_ROLES_HEADER = 'x-zuz-admin-roles';

export async function adminProxy(req: ProxyRequest, env: ProxyEnv): Promise<ProxyResult> {
  const { verifier } = env;
  const verify = (token: string): Promise<GateVerdict> =>
    verifier ? verifySession(token, env.now ? { ...verifier, now: env.now } : verifier) : Promise.resolve({ ok: false, reason: 'sign_in_unavailable' });
  const decision = await decideAdminAccess({ signInClosed: verifier === undefined, path: req.path, sessionToken: req.sessionCookie, verify });
  switch (decision.kind) {
    case 'redirect_sign_in': {
      const returnTo = `${req.path}${req.search ?? ''}`;
      const q = new URLSearchParams({ reason: decision.reason, return_to: returnTo });
      return { kind: 'redirect', location: `${SIGN_IN_PATH}?${q.toString()}`, reason: decision.reason };
    }
    case 'allow':
      return { kind: 'next', subject: decision.session?.subject, roles: decision.session?.roles ?? [] };
  }
}

/** Paths the proxy leaves alone entirely (static assets, health). Everything else is gated, sign-in included. */
export const PROXY_MATCHER = ['/((?!_next/static|_next/image|favicon.ico|healthz).*)'];

export { SSO_EXEMPT_PATHS };
