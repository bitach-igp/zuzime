// FederatedIdPPort contract (TST-AUTH-004/005 at the port layer).
import { describe, expect, it } from 'vitest';
import { FederatedIdPError, type FederatedIdPPort, type FederatedProvider } from './federated-idp.ts';

export interface FederatedIdPContractOptions {
  /** Codes the sandbox accepts: a plain one and one for an Apple private-relay account. */
  goodCode: string;
  relayCode: string;
  badCode: string;
  outageCode?: string;
  /** Identity tokens for verifyIdentityToken (T-0691): a good one carrying nonce `n1` per provider, and tokens that must be rejected (wrong audience, expired, bad signature, garbage). */
  identity?: {
    good: (provider: FederatedProvider) => Promise<string> | string;
    rejected: () => Promise<string[]> | string[];
    /** Good in everything but the issuer. */
    wrongIssuer: (provider: FederatedProvider) => Promise<string> | string;
    /** For a port that reads claims: tokens good in everything but a missing or empty `sub`, or a missing `exp`. */
    incomplete?: (provider: FederatedProvider) => Promise<string[]>;
    /** For a port with a clock: a token that expired `seconds` ago by that clock. */
    expiredFor?: (provider: FederatedProvider, seconds: number) => Promise<string>;
  };
}

export function federatedIdPContract(name: string, make: () => FederatedIdPPort, opts: FederatedIdPContractOptions): void {
  describe(`FederatedIdPPort contract: ${name}`, () => {
    const redirectUri = 'https://app.zuz.example/auth/callback';

    it('builds authorization URLs for both providers with state and nonce', async () => {
      const port = make();
      for (const provider of ['apple', 'google'] as const) {
        const a = await port.authorizationUrl(provider, { state: 's1', nonce: 'n1', redirectUri });
        expect(a.url).toMatch(/^https:\/\//);
        expect(a.url).toContain('state=s1');
        expect(a.url).toContain('nonce=n1');
      }
    });

    it('exchanges a code for a verified identity with a stable subject', async () => {
      const port = make();
      const id = await port.exchangeCode('google', { code: opts.goodCode, nonce: 'n1', redirectUri });
      expect(id.subject).toBeTruthy();
      const again = await port.exchangeCode('google', { code: opts.goodCode, nonce: 'n1', redirectUri });
      expect(again.subject).toBe(id.subject);
    });

    it('accepts an Apple private-relay account like any other (REQ-AUTH-004)', async () => {
      const id = await make().exchangeCode('apple', { code: opts.relayCode, nonce: 'n1', redirectUri });
      expect(id.provider).toBe('apple');
      expect(id.subject).toBeTruthy();
    });

    it('rejects an unknown code with a typed error', async () => {
      await expect(make().exchangeCode('apple', { code: opts.badCode, nonce: 'n1', redirectUri })).rejects.toBeInstanceOf(FederatedIdPError);
    });

    it('revokes idempotently and returns an audit reference (REQ-AUTH-005)', async () => {
      const port = make();
      const id = await port.exchangeCode('apple', { code: opts.goodCode, nonce: 'n1', redirectUri });
      const a = await port.revoke('apple', id.refreshToken!, 'rev-1');
      const b = await port.revoke('apple', id.refreshToken!, 'rev-1');
      expect(a.revoked).toBe(true);
      expect(b.auditRef).toBe(a.auditRef);
    });

    describe('an identity is a subject and nothing else (T-1915, TST-AUTH-004)', () => {
      // The fake providers put an address and a name in every id token; none of it may come back.
      const assertBare = (id: object) => {
        expect(Object.keys(id).filter((k) => !['provider', 'subject', 'refreshToken'].includes(k))).toEqual([]);
        expect(JSON.stringify(id)).not.toMatch(/@|Example/);
      };

      it('returns no address and no name from a code exchange', async () => {
        const port = make();
        assertBare(await port.exchangeCode('google', { code: opts.goodCode, nonce: 'n1', redirectUri }));
        assertBare(await port.exchangeCode('apple', { code: opts.goodCode, nonce: 'n1', redirectUri }));
        assertBare(await port.exchangeCode('apple', { code: opts.relayCode, nonce: 'n1', redirectUri }));
      });

      if (opts.identity) {
        const identity = opts.identity;
        it('returns no address and no name from an identity token', async () => {
          for (const provider of ['apple', 'google'] as const) {
            assertBare(await make().verifyIdentityToken(provider, { idToken: await identity.good(provider), nonce: 'n1' }));
          }
        });
      }

      it('asks neither provider for an address or a name', async () => {
        for (const provider of ['apple', 'google'] as const) {
          const q = new URL((await make().authorizationUrl(provider, { state: 's1', nonce: 'n1', redirectUri })).url).searchParams;
          const scopes = (q.get('scope') ?? '').split(' ');
          for (const asked of ['email', 'name', 'profile']) expect(scopes).not.toContain(asked);
          expect(q.has('claims')).toBe(false);
          expect(q.has('login_hint')).toBe(false);
        }
      });
    });

    if (opts.identity) {
      const identity = opts.identity;
      it('verifies an identity token for both providers: stable subject, nonce checked (T-0691)', async () => {
        const port = make();
        for (const provider of ['apple', 'google'] as const) {
          const idToken = await identity.good(provider);
          const id = await port.verifyIdentityToken(provider, { idToken, nonce: 'n1' });
          expect(id.provider).toBe(provider);
          expect(id.subject).toBeTruthy();
          expect(id.refreshToken).toBeUndefined();
          expect((await port.verifyIdentityToken(provider, { idToken, nonce: 'n1' })).subject).toBe(id.subject);
          await expect(port.verifyIdentityToken(provider, { idToken, nonce: 'other' })).rejects.toMatchObject({ code: 'NONCE_MISMATCH' });
        }
      });

      it('rejects a token for the wrong audience, an expired one, a bad signature and garbage (T-0691)', async () => {
        const port = make();
        const rejected = await identity.rejected();
        expect(rejected.length).toBeGreaterThanOrEqual(3);
        for (const idToken of rejected) {
          for (const provider of ['apple', 'google'] as const) {
            await expect(port.verifyIdentityToken(provider, { idToken, nonce: 'n1' })).rejects.toMatchObject({ code: 'INVALID_CODE' });
          }
        }
      });
    }

    if (opts.identity) {
      const identity = opts.identity;
      const verify = (provider: FederatedProvider, idToken: string) => make().verifyIdentityToken(provider, { idToken, nonce: 'n1' });

      it('rejects a token from another issuer (T-1915)', async () => {
        for (const provider of ['apple', 'google'] as const) {
          await expect(verify(provider, await identity.wrongIssuer(provider))).rejects.toMatchObject({ code: 'INVALID_CODE' });
        }
      });

      const { incomplete, expiredFor } = identity;
      if (incomplete) {
        it('rejects a token with no subject, an empty one or no expiry (T-1915)', async () => {
          for (const provider of ['apple', 'google'] as const) {
            const tokens = await incomplete(provider);
            expect(tokens.length).toBe(3);
            for (const idToken of tokens) await expect(verify(provider, idToken)).rejects.toMatchObject({ code: 'INVALID_CODE' });
          }
        });
      }

      if (expiredFor) {
        it('allows 60 seconds of clock skew on the expiry and no more (T-1915)', async () => {
          for (const provider of ['apple', 'google'] as const) {
            expect((await verify(provider, await expiredFor(provider, 59))).subject).toBeTruthy();
            await expect(verify(provider, await expiredFor(provider, 61))).rejects.toMatchObject({ code: 'INVALID_CODE' });
          }
        });
      }
    }

    if (opts.outageCode) {
      it('surfaces outages as PROVIDER_UNAVAILABLE', async () => {
        await expect(make().exchangeCode('google', { code: opts.outageCode!, nonce: 'n', redirectUri })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      });
    }
  });
}
