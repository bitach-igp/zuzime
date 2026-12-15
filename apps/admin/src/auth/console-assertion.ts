// The console assertion (T-1490, ADR-020 section 3): a 60 s ES256 JWT the console signs with its existing staff key (`ADMIN_API_SIGNING_KEY`
// and kid) and sends as the bearer on the public `/admin/auth/*` calls. It proves the call came from the console, not who the caller is:
// no subject, and an audience a staff token is refused under, so it can never reach an /admin/* data operation. Used for nothing else.
import { importJWK, SignJWT, type CryptoKey, type JWK } from 'jose';
import { STAFF_ISSUER } from './staff-token.ts';

export const CONSOLE_AUDIENCE = 'zuz-api:admin-auth';
export const CONSOLE_ASSERTION_TTL_SECONDS = 60;

export interface ConsoleSigner {
  readonly key: CryptoKey;
  readonly kid: string;
}

export async function consoleSigner(privateJwk: JWK, kid: string): Promise<ConsoleSigner> {
  return { key: (await importJWK(privateJwk, 'ES256')) as CryptoKey, kid };
}

export async function consoleAssertion(signer: ConsoleSigner, now: Date = new Date()): Promise<string> {
  const iat = Math.floor(now.getTime() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid: signer.kid, typ: 'JWT' })
    .setIssuer(STAFF_ISSUER)
    .setAudience(CONSOLE_AUDIENCE)
    .setIssuedAt(iat)
    .setExpirationTime(iat + CONSOLE_ASSERTION_TTL_SECONDS)
    .sign(signer.key);
}
