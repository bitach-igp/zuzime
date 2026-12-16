// Staff auth on the wire (T-1485, ADR-020 section 3): enrol, sign-in, the session read and sign-out, and staff step-up. The first four are
// public routes that take the console assertion and nothing else. The client address reaches T-1509's limiters only after the assertion
// verified (or, for step-up, a staff token did): a refused call counts no address, so a forged X-Forwarded-For spends nothing.
import type { JWK } from 'jose';
import { DomainError } from '@zuz/domain';
import type { Clock, PasskeyAuthenticationResponse, PasskeyRegistrationResponse } from '@zuz/ports';
import { noContent, ok, route, type Handler, type HttpRequest } from '../http.ts';
import { verifyConsoleAssertion } from './console-assertion.ts';
import type { StaffAuthService } from './staff-auth.ts';
import type { StaffStepUpService } from './staff-step-up.ts';
import { requireStaff } from './staff-token.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = (message: string): DomainError => new DomainError('VALIDATION_FAILED', message);

/** The body as an object whose keys are all in `allowed` (`additionalProperties: false`); anything else is 422. */
function bodyOf(req: HttpRequest, allowed: readonly string[]): Record<string, unknown> {
  const b = req.body;
  if (b === null || typeof b !== 'object' || Array.isArray(b)) throw invalid('Body must be a JSON object');
  for (const k of Object.keys(b)) if (!allowed.includes(k)) throw invalid('Unknown field in body');
  return b as Record<string, unknown>;
}
const objectOrUndefined = (v: unknown): Record<string, unknown> | undefined => {
  if (v === undefined) return undefined;
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw invalid('response must be an object');
  return v as Record<string, unknown>;
};

export interface StaffAuthHandlerDeps {
  auth: StaffAuthService;
  stepUp: StaffStepUpService;
  /** The console's public keys (`STAFF_JWKS`): the assertion is verified against the same key as a staff token. */
  jwks: readonly JWK[];
  clock: Clock;
}

export function staffAuthHandlers(d: StaffAuthHandlerDeps): Record<string, Handler> {
  /** The one gate of the public routes: a valid console assertion, or 401 `CONSOLE_ASSERTION_INVALID` (one body, whatever was wrong). Nothing else about the caller is learned from it. */
  const assertConsole = async (req: HttpRequest): Promise<void> => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers['authorization'] ?? '');
    if (!m) throw new DomainError('CONSOLE_ASSERTION_INVALID', 'Console assertion not valid');
    await verifyConsoleAssertion(m[1]!, d.jwks, d.clock);
  };
  const sessionSecret = (req: HttpRequest): string => {
    const s = req.headers['x-staff-session'];
    if (!s || s.length > 256) throw new DomainError('UNAUTHENTICATED', 'Staff session not valid');
    return s;
  };

  const enrolStaff: Handler = async (req) => {
    await assertConsole(req);
    const b = bodyOf(req, ['code', 'response']);
    if (typeof b['code'] !== 'string' || b['code'].length < 1 || b['code'].length > 128) throw invalid('code is required: 1 to 128 characters');
    const response = objectOrUndefined(b['response']) as PasskeyRegistrationResponse | undefined;
    return ok(await d.auth.enrol({ code: b['code'], ...(response ? { response } : {}), req }));
  };

  const signInStaff: Handler = async (req) => {
    await assertConsole(req);
    const b = bodyOf(req, ['attemptId', 'response']);
    if (typeof b['attemptId'] !== 'string' || b['attemptId'].length < 8 || b['attemptId'].length > 128) throw invalid('attemptId must be 8 to 128 characters');
    const response = objectOrUndefined(b['response']) as PasskeyAuthenticationResponse | undefined;
    return ok(await d.auth.signIn({ attemptId: b['attemptId'], ...(response ? { response } : {}), req }));
  };

  const getStaffSession: Handler = async (req) => {
    await assertConsole(req);
    return ok(await d.auth.resolveSession(sessionSecret(req), d.clock.now()));
  };

  /** Idempotent: a secret that no longer names a live session is already signed out. */
  const signOutStaff: Handler = async (req) => {
    await assertConsole(req);
    const secret = sessionSecret(req);
    let sessionId: string;
    try {
      sessionId = (await d.auth.resolveSession(secret, d.clock.now())).sessionId;
    } catch (e) {
      if (e instanceof DomainError && e.code === 'UNAUTHENTICATED') return noContent();
      throw e;
    }
    await d.auth.signOut(sessionId);
    return noContent();
  };

  /** A staff token carrying `sid`: its principal's `sessionId` is then the pinned step-up key. Without `sid` it is the old `staff:<sub>`, which is refused. */
  const stepUpStaff: Handler = async (req) => {
    const p = requireStaff(req);
    const sub = p.subject;
    if (sub === undefined || !UUID.test(sub) || p.sid === undefined) throw new DomainError('UNAUTHENTICATED', 'Step-up needs a staff session');
    const b = bodyOf(req.body === undefined ? { ...req, body: {} } : req, ['response']);
    const response = objectOrUndefined(b['response']) as PasskeyAuthenticationResponse | undefined;
    const ctx = { staffId: sub, key: p.sessionId };
    return ok(response ? await d.stepUp.complete(ctx, response, req) : await d.stepUp.start(ctx, req));
  };

  return { enrolStaff: route(enrolStaff), signInStaff: route(signInStaff), getStaffSession: route(getStaffSession), signOutStaff: route(signOutStaff), stepUpStaff: route(stepUpStaff) };
}
