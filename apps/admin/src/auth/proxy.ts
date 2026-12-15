// The request-level gate (T-0116, REQ-AUTH-009), pure over a small request shape so it is tested
// without Next. `proxy.ts` at the app root adapts NextRequest to this and NextResponse from it.
import { browserIpFrom } from './client-ip.ts';
import { decideAdminAccess, STAFF_EXEMPT_PATHS, type SignInReason } from './guard.ts';
import type { StaffResolver } from './staff-session.ts';

export interface ProxyRequest {
  readonly path: string;
  readonly search?: string;
  readonly headers: { get(name: string): string | null };
  /** The `__Host-zuz_admin_staff` cookie's value (plain `zuz_admin_staff` on a local console): the staff session secret (T-1490). */
  readonly staffCookie?: string | undefined;
}

export interface ProxyEnv {
  /** Resolves a staff session secret through the API; undefined where the console has no API (memory data). */
  readonly staff?: StaffResolver | undefined;
}

export type ProxyResult =
  | { readonly kind: 'redirect'; readonly location: string; readonly reason: SignInReason; readonly clearStaffCookie?: true }
  | { readonly kind: 'next'; readonly subject: string | undefined; readonly roles: readonly string[]; readonly sessionId?: string };

export const SIGN_IN_PATH = '/auth/sign-in';
/** Header the proxy sets for pages; never trusted from the client (the proxy strips it first). */
export const ADMIN_SUBJECT_HEADER = 'x-zuz-admin-subject';
export const ADMIN_ROLES_HEADER = 'x-zuz-admin-roles';
export const ADMIN_SESSION_HEADER = 'x-zuz-admin-session';

export async function adminProxy(req: ProxyRequest, env: ProxyEnv): Promise<ProxyResult> {
  const { staff } = env;
  const clientIp = browserIpFrom(req.headers);
  const decision = await decideAdminAccess({
    path: req.path,
    staffSecret: req.staffCookie,
    ...(staff ? { resolveStaff: (secret: string) => staff(secret, clientIp) } : {}),
  });
  switch (decision.kind) {
    case 'redirect_sign_in': {
      const returnTo = `${req.path}${req.search ?? ''}`;
      const q = new URLSearchParams({ reason: decision.reason, return_to: returnTo });
      return { kind: 'redirect', location: `${SIGN_IN_PATH}?${q.toString()}`, reason: decision.reason, ...(decision.clearStaffCookie ? { clearStaffCookie: true as const } : {}) };
    }
    case 'allow':
      if (decision.staff) return { kind: 'next', subject: decision.staff.staffId, roles: decision.staff.roles, sessionId: decision.staff.sessionId };
      return { kind: 'next', subject: undefined, roles: [] };
  }
}

/** Paths the proxy leaves alone entirely (static assets, health). Everything else is gated, sign-in included. */
export const PROXY_MATCHER = ['/((?!_next/static|_next/image|favicon.ico|healthz).*)'];

export { STAFF_EXEMPT_PATHS };
