// TST-AUTH-009 (a, T-1490): the console assertion verifies against the console's public JWK, for the admin-auth audience, 60 s.
import { describe, expect, it } from 'vitest';
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import { CONSOLE_AUDIENCE, consoleAssertion, consoleSigner } from './console-assertion.ts';
import { STAFF_AUDIENCE } from './staff-token.ts';

describe('console assertion (TST-AUTH-009 a)', () => {
  it('verifies against the console public JWK with aud zuz-api:admin-auth, no subject, and expires 60 s after iat', async () => {
    const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
    const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' }] });
    const now = new Date('2026-12-15T09:00:00Z');
    const token = await consoleAssertion(await consoleSigner(await exportJWK(privateKey), 'admin-1'), now);
    const { payload, protectedHeader } = await jwtVerify(token, jwks, { issuer: 'zuz-admin', audience: 'zuz-api:admin-auth', algorithms: ['ES256'], currentDate: now });
    expect(CONSOLE_AUDIENCE).toBe('zuz-api:admin-auth');
    expect(protectedHeader.kid).toBe('admin-1');
    expect(payload.aud).toBe('zuz-api:admin-auth');
    expect(payload.sub).toBeUndefined();
    expect(payload.iat).toBe(Math.floor(now.getTime() / 1000));
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(60);
    // Never a staff token: that audience refuses it.
    await expect(jwtVerify(token, jwks, { issuer: 'zuz-admin', audience: STAFF_AUDIENCE, algorithms: ['ES256'], currentDate: now })).rejects.toThrow();
    // And it is dead after its minute.
    await expect(jwtVerify(token, jwks, { audience: CONSOLE_AUDIENCE, currentDate: new Date(now.getTime() + 61_000) })).rejects.toThrow();
  });
});
