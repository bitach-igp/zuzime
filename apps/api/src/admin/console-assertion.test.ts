// T-1485 console assertion: TST-AUTH-009 (a), (d). A 60 s ES256 token for the public staff-auth routes; it yields no principal.
import { describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { fixedClock } from '@zuz/ports';
import { CONSOLE_AUDIENCE, looksLikeConsoleAssertion, verifyConsoleAssertion } from './console-assertion.ts';
import { looksLikeStaffToken, STAFF_AUDIENCE, STAFF_ISSUER } from './staff-token.ts';

const NOW = new Date('2026-12-14T09:00:00Z');
const at = (d: Date) => Math.floor(d.getTime() / 1000);
const clock = fixedClock(NOW.toISOString());

async function keys() {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  const sign = (o: { iss?: string; aud?: string | string[]; iat?: Date; exp?: Date; key?: CryptoKey; alg?: 'ES256' | 'ES384' } = {}) =>
    new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: 'admin-1' })
      .setIssuer(o.iss ?? STAFF_ISSUER)
      .setAudience(o.aud ?? CONSOLE_AUDIENCE)
      .setIssuedAt(at(o.iat ?? NOW))
      .setExpirationTime(at(o.exp ?? new Date(NOW.getTime() + 60_000)))
      .sign(o.key ?? privateKey);
  return { jwk, sign };
}

describe('verifyConsoleAssertion', () => {
  it('accepts a fresh 60 s assertion and yields nothing', async () => {
    const { jwk, sign } = await keys();
    await expect(verifyConsoleAssertion(await sign(), [jwk], clock)).resolves.toBeUndefined();
  });

  it('refuses the staff audience, another issuer or key, a lifetime over 60 s, an expired or not-yet-valid one, and garbage with one body', async () => {
    const { jwk, sign } = await keys();
    const other = await keys();
    const bad = [
      await sign({ aud: STAFF_AUDIENCE }),
      await sign({ iss: 'https://evil.example' }),
      await sign({ key: (await generateKeyPair('ES256')).privateKey }),
      await sign({ exp: new Date(NOW.getTime() + 61_000) }),
      await sign({ iat: new Date(NOW.getTime() - 61_000), exp: new Date(NOW.getTime() - 1_000) }),
      await sign({ iat: new Date(NOW.getTime() + 5_000), exp: new Date(NOW.getTime() + 20_000) }),
      await other.sign(),
      await sign({ aud: [CONSOLE_AUDIENCE, 'other'] }),
      'not.a.jwt',
      '',
    ];
    const bodies = new Set<string>();
    for (const t of bad) {
      const e = await verifyConsoleAssertion(t, [jwk], clock).catch((x: unknown) => x);
      expect(e).toMatchObject({ code: 'CONSOLE_ASSERTION_INVALID' });
      bodies.add((e as Error).message);
    }
    expect(bodies.size).toBe(1);
  });

  it('refuses an assertion at exactly its 60 s expiry (no clock tolerance)', async () => {
    const { jwk, sign } = await keys();
    const t = await sign();
    await expect(verifyConsoleAssertion(t, [jwk], fixedClock(new Date(NOW.getTime() + 59_000).toISOString()))).resolves.toBeUndefined();
    await expect(verifyConsoleAssertion(t, [jwk], fixedClock(new Date(NOW.getTime() + 60_000).toISOString()))).rejects.toMatchObject({ code: 'CONSOLE_ASSERTION_INVALID' });
  });

  it('is told apart from a staff token by audience, so it can never be a staff principal', async () => {
    const { sign } = await keys();
    const a = await sign();
    expect(looksLikeConsoleAssertion(a)).toBe(true);
    expect(looksLikeStaffToken(a)).toBe(false);
    expect(looksLikeConsoleAssertion(await sign({ aud: STAFF_AUDIENCE }))).toBe(false);
    expect(looksLikeConsoleAssertion(await sign({ aud: [CONSOLE_AUDIENCE] }))).toBe(false);
    expect(looksLikeConsoleAssertion('garbage')).toBe(false);
  });
});
