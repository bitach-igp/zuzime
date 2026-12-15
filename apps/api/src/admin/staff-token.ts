// Staff identity for /admin/* (T-0906, ADR-013; T-1494, ADR-020 sections 1, 3, 5). The admin console's server side signs a 5-minute
// ES256 JWT with its own key: iss zuz-admin, aud zuz-api:admin, sub = the staff account id, sid = the live staff session. The API
// verifies it against the console's public JWKS and then trusts it only with that session: live, of that account, and the account
// active. Roles come from `identity.staff_role` on every request, never from the token. A member or agent token never reaches an
// admin route (nor a staff token elsewhere).
import { createLocalJWKSet, decodeJwt, jwtVerify, type JWK } from 'jose';
import { DomainError, isUuidShape } from '@zuz/domain';
import type { Clock } from '@zuz/ports';
import type { HttpRequest, Principal } from '../http.ts';
import { STAFF_SESSION_IDLE_MS, TOUCH_AFTER_MS } from './staff-auth.ts';
import type { StaffRepository } from './staff-repository.ts';
import { staffStepUpKey } from './staff-step-up.ts';

export const STAFF_AUDIENCE = 'zuz-api:admin';
export const STAFF_ISSUER = 'zuz-admin';
export const STAFF_TOKEN_TTL_MS = 5 * 60_000;

export interface StaffVerifierOptions {
  jwks: readonly JWK[];
  clock: Clock;
  /** The session, account and live roles the token's `sid` and `sub` are checked against on every request. */
  repo: Pick<StaffRepository, 'findSessionById' | 'touchSession' | 'liveRoles'>;
}

/** True when the bearer claims the staff audience; decides which verifier runs, proves nothing. */
export function looksLikeStaffToken(token: string): boolean {
  try {
    const aud = decodeJwt(token).aud;
    return aud === STAFF_AUDIENCE || (Array.isArray(aud) && aud.includes(STAFF_AUDIENCE));
  } catch {
    return false;
  }
}

export class StaffTokenVerifier {
  private readonly keys: ReturnType<typeof createLocalJWKSet>;

  private readonly opts: StaffVerifierOptions;
  constructor(opts: StaffVerifierOptions) {
    this.opts = opts;
    if (opts.jwks.length === 0) throw new Error('Staff JWKS is empty');
    this.keys = createLocalJWKSet({ keys: [...opts.jwks] });
  }

  /** One refusal body for every reason: a bad signature, a dead or foreign session, a suspended account. None of them is an oracle. */
  async verify(token: string): Promise<Principal> {
    let payload;
    try {
      ({ payload } = await jwtVerify(token, this.keys, { issuer: STAFF_ISSUER, audience: STAFF_AUDIENCE, algorithms: ['ES256'], currentDate: this.opts.clock.now(), clockTolerance: 0, maxTokenAge: `${STAFF_TOKEN_TTL_MS / 1000}s` }));
    } catch {
      throw refused();
    }
    const sub = payload.sub;
    const sid = payload['sid'];
    if (typeof sub !== 'string' || !isUuidShape(sub) || typeof sid !== 'string' || !isUuidShape(sid)) throw refused();
    const now = this.opts.clock.now();
    const s = await this.opts.repo.findSessionById(sid);
    if (!s || s.staffId !== sub || s.revokedAt || s.status !== 'active' || now >= s.expiresAt || now.getTime() - s.lastSeenAt.getTime() >= STAFF_SESSION_IDLE_MS) throw refused();
    if (now.getTime() - s.lastSeenAt.getTime() > TOUCH_AFTER_MS) await this.opts.repo.touchSession(s.sessionId, now);
    // The token's `roles` claim is not read: what the account holds now is what it may do now.
    const roles = await this.opts.repo.liveRoles(sub);
    return { kind: 'staff', partyId: sub, subject: sub, roles, sessionId: staffStepUpKey(sid), sid, deviceId: 'admin-console' };
  }
}

const refused = (): DomainError => new DomainError('UNAUTHENTICATED', 'Invalid or expired staff token');

/** Middleware step: a staff bearer becomes a staff principal; anything else passes through untouched. */
export function staffBearerMiddleware(verifier: StaffTokenVerifier | undefined) {
  return async (req: HttpRequest): Promise<HttpRequest> => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers['authorization'] ?? '');
    if (!m || !looksLikeStaffToken(m[1]!)) return req;
    if (!verifier) throw new DomainError('UNAUTHENTICATED', 'Staff access is not configured on this API');
    return { ...req, principal: await verifier.verify(m[1]!) };
  };
}

/** The staff principal, or FORBIDDEN for members and agents, UNAUTHENTICATED without a token. */
export function requireStaff(req: HttpRequest, ...roles: string[]): Principal {
  const p = req.principal;
  if (!p) throw new DomainError('UNAUTHENTICATED', 'Staff sign-in required');
  if (p.kind !== 'staff') throw new DomainError('FORBIDDEN', 'Admin operations need a staff session');
  if (roles.length && !roles.some((r) => p.roles.includes(r))) throw new DomainError('FORBIDDEN', `Needs one of: ${roles.join(', ')}`);
  return p;
}

const ACTOR_ROLES = ['admin', 'finance', 'compliance', 'ops', 'support'] as const;

/** The actor shape the approval, flag and audit services take: the staff id and the principal's first role, in the order admin, finance, compliance, ops, support. */
export function staffActor(p: Principal): { partyId: string; role: string } {
  const role = ACTOR_ROLES.find((r) => p.roles.includes(r));
  if (!role) throw new DomainError('FORBIDDEN', 'Needs a staff role');
  return { partyId: p.partyId, role };
}
