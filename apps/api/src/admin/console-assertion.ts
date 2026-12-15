// The console assertion (T-1485, ADR-020 section 3): a 60 s ES256 JWT the admin console signs with its existing staff key and sends as the
// bearer on the public staff-auth routes (enrol, sign-in, session). It proves the call came from the console, not who the caller is: it
// yields NO principal, and its audience differs from a staff token's, so it can never reach an /admin/* data operation.
import { createLocalJWKSet, decodeJwt, jwtVerify, type JWK } from 'jose';
import { DomainError } from '@zuz/domain';
import type { Clock } from '@zuz/ports';
import { STAFF_ISSUER } from './staff-token.ts';

export const CONSOLE_AUDIENCE = 'zuz-api:admin-auth';
export const CONSOLE_ASSERTION_MAX_SECONDS = 60;

/** True when the bearer claims the console-assertion audience; decides routing, proves nothing. */
export function looksLikeConsoleAssertion(token: string): boolean {
  try {
    const aud = decodeJwt(token).aud;
    return aud === CONSOLE_AUDIENCE;
  } catch {
    return false;
  }
}

/** Resolves for a valid assertion; every failure is the one `CONSOLE_ASSERTION_INVALID` body, whatever was wrong with it. */
export async function verifyConsoleAssertion(token: string, jwks: readonly JWK[], clock: Clock): Promise<void> {
  const refused = (): DomainError => new DomainError('CONSOLE_ASSERTION_INVALID', 'Console assertion not valid');
  if (jwks.length === 0) throw refused();
  let payload;
  try {
    ({ payload } = await jwtVerify(token, createLocalJWKSet({ keys: [...jwks] }), { issuer: STAFF_ISSUER, audience: CONSOLE_AUDIENCE, algorithms: ['ES256'], currentDate: clock.now(), clockTolerance: 0, maxTokenAge: `${CONSOLE_ASSERTION_MAX_SECONDS}s`, requiredClaims: ['iat', 'exp'] }));
  } catch {
    throw refused();
  }
  if (payload.aud !== CONSOLE_AUDIENCE) throw refused(); // one audience, a string: an array that merely contains it is refused
  // `maxTokenAge` bounds the age, not the lifetime: a token issued now that expires in an hour is refused here.
  if (payload.exp! - payload.iat! > CONSOLE_ASSERTION_MAX_SECONDS) throw refused();
}
