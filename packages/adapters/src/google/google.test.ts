// TST-AUTH-004 at the adapter layer: Google sign-in over a fake IdP.
import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { fixedClock, type AdvanceableClock } from '@zuz/ports';
import { federatedIdPContract } from '@zuz/ports/contracts';
import { fakedProviders, GOOGLE_TEST_CLIENT } from '../federated-idp.fake.ts';
import { GoogleFederatedIdPAdapter } from './google.ts';

const redirectUri = 'https://app.zuz.example/auth/callback';
let clock: AdvanceableClock;
let env: Awaited<ReturnType<typeof fakedProviders>>;

beforeAll(async () => {
  clock = fixedClock() as AdvanceableClock;
  env = await fakedProviders(clock);
});

const fakeOf = (provider: 'apple' | 'google') => (provider === 'apple' ? env.appleFake : env.googleFake);

federatedIdPContract('google', () => env.router, {
  goodCode: 'ok:noa',
  relayCode: 'ok:noa:relay',
  badCode: 'nope',
  outageCode: 'outage',
  identity: {
    // The router sends each provider's token to its own adapter, so a token is minted by that provider's fake IdP.
    good: (provider) => fakeOf(provider).mintIdToken('noa'),
    rejected: async () => {
      const out: string[] = [];
      for (const fake of [env.appleFake, env.googleFake]) {
        const good = await fake.mintIdToken('noa');
        out.push(await fake.mintIdToken('noa', { audience: 'someone.else.example' }), await fake.mintIdToken('noa', { ttlMs: -3_600_000 }), `${good.slice(0, -4)}AAAA`);
      }
      return [...out, 'garbage'];
    },
    wrongIssuer: (provider) => fakeOf(provider).mintIdToken('noa', { issuer: 'https://issuer.example' }),
    incomplete: async (provider) => Promise.all([{ sub: null }, { sub: '' }, { exp: false as const }].map((o) => fakeOf(provider).mintIdToken('noa', o))),
    expiredFor: (provider, seconds) => fakeOf(provider).mintIdToken('noa', { ttlMs: -seconds * 1000 }),
  },
});

describe('GoogleFederatedIdPAdapter', () => {
  it('serves only Google (UNSUPPORTED_PROVIDER for Apple)', async () => {
    await expect(env.google.authorizationUrl('apple', { state: 's', nonce: 'n', redirectUri })).rejects.toMatchObject({ code: 'UNSUPPORTED_PROVIDER' });
    await expect(env.google.exchangeCode('apple', { code: 'ok:noa', nonce: 'n1', redirectUri })).rejects.toMatchObject({ code: 'UNSUPPORTED_PROVIDER' });
    await expect(env.google.revoke('apple', 'rt', 'k')).rejects.toMatchObject({ code: 'UNSUPPORTED_PROVIDER' });
  });

  it('builds the Google authorize URL asking for the identity only (T-1915)', async () => {
    const a = await env.google.authorizationUrl('google', { state: 's1', nonce: 'n1', redirectUri });
    const u = new URL(a.url);
    expect(u.origin + u.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(u.searchParams.get('scope')).toBe('openid');
    expect(u.searchParams.get('prompt')).toBe('select_account');
    expect(u.searchParams.has('access_type')).toBe(false);
    expect(u.searchParams.get('redirect_uri')).toBe(redirectUri);
  });

  const challengeOf = async (port: GoogleFederatedIdPAdapter, nonce: string) =>
    new URL((await port.authorizationUrl('google', { state: 's', nonce, redirectUri })).url).searchParams;

  it('puts an S256 challenge in the URL and its verifier in the exchange, per flow (T-1915)', async () => {
    const { google, googleFake } = await fakedProviders(clock);
    const q = await challengeOf(google, 'flow-a');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await challengeOf(google, 'flow-b')).get('code_challenge')).not.toBe(q.get('code_challenge'));
    googleFake.codeChallenge = q.get('code_challenge')!;
    await google.exchangeCode('google', { code: 'ok:noa:nonce=flow-a', nonce: 'flow-a', redirectUri });
    const verifier = googleFake.tokenRequests.at(-1)!['code_verifier']!;
    expect(verifier).toMatch(/^[A-Za-z0-9._~-]{43,128}$/);
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(q.get('code_challenge'));
    expect(q.toString()).not.toContain(verifier);
  });

  it('gets a code declined when it is exchanged with another flow\'s verifier (T-1915)', async () => {
    const { google, googleFake } = await fakedProviders(clock);
    const challenge = (await challengeOf(google, 'flow-a')).get('code_challenge');
    expect(challenge).toBeTruthy();
    googleFake.codeChallenge = challenge!;
    await expect(google.exchangeCode('google', { code: 'ok:noa:nonce=flow-b', nonce: 'flow-b', redirectUri })).rejects.toMatchObject({ code: 'INVALID_CODE' });
  });

  it('derives the verifier under the client secret, so the public nonce does not give it away (T-1915)', async () => {
    const { google } = await fakedProviders(clock);
    const other = new GoogleFederatedIdPAdapter({ ...GOOGLE_TEST_CLIENT, clientSecret: 'another-secret', clock });
    expect((await challengeOf(other, 'flow-a')).get('code_challenge')).not.toBe((await challengeOf(google, 'flow-a')).get('code_challenge'));
  });

  it('exchanges with the static client secret', async () => {
    const id = await env.google.exchangeCode('google', { code: 'ok:dani', nonce: 'n1', redirectUri });
    expect(id).toEqual({ provider: 'google', subject: 'google-sub-dani', refreshToken: 'rt_dani' });
    expect(env.googleFake.tokenRequests.at(-1)).toMatchObject({ client_secret: GOOGLE_TEST_CLIENT.clientSecret, redirect_uri: redirectUri });
  });

  it('rejects a nonce mismatch', async () => {
    await expect(env.google.exchangeCode('google', { code: 'ok:noa:nonce=other', nonce: 'n1', redirectUri })).rejects.toMatchObject({ code: 'NONCE_MISMATCH' });
  });

  it('rejects an expired id_token as INVALID_CODE', async () => {
    const { google, googleFake } = await fakedProviders(clock);
    googleFake.idTokenTtlMs = -120_000;
    await expect(google.exchangeCode('google', { code: 'ok:noa', nonce: 'n1', redirectUri })).rejects.toMatchObject({ code: 'INVALID_CODE' });
  });

  it('refetches the JWKS once when Google rotates its signing key', async () => {
    const { google, googleFake } = await fakedProviders(clock);
    await google.exchangeCode('google', { code: 'ok:noa', nonce: 'n1', redirectUri });
    expect(googleFake.jwksFetches).toBe(1);
    await googleFake.rotate();
    await google.exchangeCode('google', { code: 'ok:noa', nonce: 'n1', redirectUri });
    expect(googleFake.jwksFetches).toBe(2);
  });

  it('refreshes a stale JWKS cache after jwksMaxAgeMs', async () => {
    const { google, googleFake } = await fakedProviders(clock);
    await google.exchangeCode('google', { code: 'ok:noa', nonce: 'n1', redirectUri });
    clock.advance(2 * 3_600_000);
    await google.exchangeCode('google', { code: 'ok:noa', nonce: 'n1', redirectUri });
    expect(googleFake.jwksFetches).toBe(2);
  });

  it('revokes via oauth2.googleapis.com/revoke, treating an already-revoked token as revoked', async () => {
    const { google, googleFake } = await fakedProviders(clock);
    const a = await google.revoke('google', 'rt_noa', 'del-1');
    expect(googleFake.revokeRequests[0]).toEqual({ token: 'rt_noa' });
    const gone = new GoogleFederatedIdPAdapter({
      ...GOOGLE_TEST_CLIENT,
      clock,
      fetch: async () => new Response(JSON.stringify({ error: 'invalid_token' }), { status: 400 }),
    });
    const b = await gone.revoke('google', 'rt_noa', 'del-2');
    expect(b.revoked).toBe(true);
    expect(b.auditRef).not.toBe(a.auditRef);
  });

  it('does not claim a revocation it cannot confirm', async () => {
    const flaky = new GoogleFederatedIdPAdapter({ ...GOOGLE_TEST_CLIENT, clock, fetch: async () => new Response('nope', { status: 403 }) });
    await expect(flaky.revoke('google', 'rt', 'k')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('declines a token endpoint response without an id_token (fail secure)', async () => {
    const odd = new GoogleFederatedIdPAdapter({ ...GOOGLE_TEST_CLIENT, clock, fetch: async () => new Response(JSON.stringify({ access_token: 'x' }), { status: 200 }) });
    await expect(odd.exchangeCode('google', { code: 'ok:noa', nonce: 'n1', redirectUri })).rejects.toMatchObject({ code: 'INVALID_CODE' });
  });

  it('crashes on boot without credentials', () => {
    expect(() => new GoogleFederatedIdPAdapter({ clientId: 'c', clientSecret: '' })).toThrow(/clientSecret/);
  });
});
