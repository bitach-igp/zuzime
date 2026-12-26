// Token service (T-0112, REQ-AUTH-007): ES256 access JWTs that live 10 minutes, opaque refresh
// tokens that rotate on every use and live 30 days, each bound to a device-session family. A
// refresh token that was already rotated, or presented from another device, revokes the family.
import { randomBytes, randomUUID } from 'node:crypto';
import { sha256Url } from '../crypto/hash.ts';
import { DomainError } from '@zuz/domain';
import { fixedClock, type Clock } from '@zuz/ports';
import { SignJWT, exportJWK, generateKeyPair, importJWK, jwtVerify, type CryptoKey, type JWK } from 'jose';
import type { SqlClient } from '../db.ts';
import type { Principal } from '../http.ts';
import type { IdentityRepository, Restriction, SessionFamily } from './repository.ts';

export const ACCESS_TTL_MS = 10 * 60_000;
export const REFRESH_TTL_MS = 30 * 24 * 3_600_000;

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: string;
  restrictedUntil?: string;
}

export interface SigningKey {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  kid: string;
}

/** For tests and local dev. Production loads the private key from Secrets Manager (T-0004 config). */
export async function generateSigningKey(): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
  return { privateKey, publicKey, kid: randomUUID() };
}

export async function importSigningKey(privateJwk: JWK, kid: string): Promise<SigningKey> {
  const privateKey = (await importJWK(privateJwk, 'ES256')) as CryptoKey;
  const { d: _d, ...pub } = privateJwk;
  const publicKey = (await importJWK(pub, 'ES256')) as CryptoKey;
  return { privateKey, publicKey, kid };
}

export interface TokenServiceOptions {
  issuer: string;
  audience: string;
  clock?: Clock;
}

export class TokenService {
  private readonly clock: Clock;
  private readonly repo: IdentityRepository;
  private readonly key: SigningKey;
  private readonly opts: TokenServiceOptions;
  constructor(
    repo: IdentityRepository,
    key: SigningKey,
    opts: TokenServiceOptions,
  ) {
    this.repo = repo;
    this.key = key;
    this.opts = opts;
    this.clock = opts.clock ?? fixedClock(new Date().toISOString());
  }

  /** Public JWKS for the API's verifiers (and for the MCP resource server, which has its own audience). */
  async jwks(): Promise<{ keys: JWK[] }> {
    const jwk = await exportJWK(this.key.publicKey);
    return { keys: [{ ...jwk, kid: this.key.kid, use: 'sig', alg: 'ES256' }] };
  }

  /**
   * Writes the session in one transaction (T-1889): the account row shared first, so a recovery or a closure commits either before it or
   * after the session; then `confirm`, the caller's own check on the same transaction (it throws to refuse; `sql` is the transaction's
   * client, none in memory); then the hold read and the session written. The token is signed after the commit, with the hold that was read.
   * The session's roles are the ones on the row read here. `roles` can only narrow them: a role the account no longer holds is left out.
   */
  async issue(input: { partyId: string; deviceId: string; roles?: readonly string[] }, confirm?: (tx: IdentityRepository, sql: SqlClient | undefined) => Promise<void>): Promise<TokenPair> {
    const now = this.clock.now();
    const refresh = newRefreshToken();
    const { session, restriction } = await this.repo.withTransaction(async (tx, sql) => {
      const user = await tx.shareUser(input.partyId);
      if (!user || user.status === 'closed') throw new DomainError('UNAUTHENTICATED', 'Account unavailable');
      await confirm?.(tx, sql);
      const restriction = await tx.getRestriction(input.partyId);
      const session: SessionFamily = {
        sessionId: randomUUID(),
        partyId: input.partyId,
        deviceId: input.deviceId,
        roles: input.roles ? input.roles.filter((r) => user.roles.includes(r)) : user.roles,
        currentRefreshHash: sha256Url(refresh),
        rotatedHashes: [],
        createdAt: now.toISOString(),
        refreshExpiresAt: new Date(now.getTime() + REFRESH_TTL_MS).toISOString(),
      };
      await tx.createSession(session);
      return { session, restriction };
    });
    return this.pair(session, refresh, restriction);
  }

  async refresh(refreshToken: string, deviceId: string): Promise<TokenPair> {
    const now = this.clock.now();
    const found = await this.repo.findSessionByRefreshHash(sha256Url(refreshToken));
    if (!found) throw new DomainError('UNAUTHENTICATED', 'Unknown refresh token');
    const { session, isCurrent } = found;
    if (session.revokedAt) throw new DomainError('UNAUTHENTICATED', 'Session revoked');
    if (!isCurrent) {
      await this.repo.endSession(session.sessionId, 'refresh_token_reuse', now.toISOString());
      throw new DomainError('UNAUTHENTICATED', 'Refresh token reuse detected; device signed out');
    }
    if (session.deviceId !== deviceId) {
      await this.repo.endSession(session.sessionId, 'device_mismatch', now.toISOString());
      throw new DomainError('UNAUTHENTICATED', 'Refresh token presented from another device; device signed out');
    }
    if (Date.parse(session.refreshExpiresAt) <= now.getTime()) {
      await this.repo.endSession(session.sessionId, 'expired', now.toISOString());
      throw new DomainError('UNAUTHENTICATED', 'Refresh token expired');
    }
    const next = newRefreshToken();
    // One transaction, the account row shared first (T-1889).
    const out = await this.repo.withTransaction(async (tx) => {
      const user = await tx.shareUser(session.partyId);
      if (!user || user.status === 'closed') return 'closed';
      if (!(await tx.rotateSession(session.sessionId, sha256Url(next), session.currentRefreshHash))) return undefined;
      return { restriction: await tx.getRestriction(session.partyId) };
    });
    // After that transaction: the end of a session takes the account row `for update`, which two holders of a share could not both get.
    if (out === 'closed') await this.repo.endSession(session.sessionId, 'account_closed', now.toISOString());
    if (!out || out === 'closed') throw new DomainError('UNAUTHENTICATED', 'Session ended');
    return this.pair({ ...session, currentRefreshHash: sha256Url(next) }, next, out.restriction);
  }

  async verifyAccess(token: string): Promise<Principal> {
    let payload;
    try {
      ({ payload } = await jwtVerify(token, this.key.publicKey, {
        issuer: this.opts.issuer,
        audience: this.opts.audience,
        algorithms: ['ES256'],
        currentDate: this.clock.now(),
        clockTolerance: 0,
      }));
    } catch {
      throw new DomainError('UNAUTHENTICATED', 'Invalid or expired access token');
    }
    const sessionId = String(payload['sid'] ?? '');
    const session = await this.repo.findSession(sessionId);
    if (!session || session.revokedAt) throw new DomainError('UNAUTHENTICATED', 'Session ended');
    const roles = Array.isArray(payload['roles']) ? (payload['roles'] as string[]) : [];
    const restrictedUntil = typeof payload['restricted_until'] === 'string' ? payload['restricted_until'] : undefined;
    return { partyId: String(payload.sub), roles, sessionId, deviceId: String(payload['did']), ...(restrictedUntil ? { restrictedUntil } : {}) };
  }

  /**
   * Signs the calling device out (T-1742): every live session of the member on the device the token's family belongs to ends, and the push
   * token of the member's own row for that device is cleared, in one transaction. A token rotated out of a live family counts like its
   * current one. An unknown token and a family that has ended (revoked, or past its 30 days) end nothing else, so a session begun on the
   * device since then stays. It answers nothing in every case: the caller learns nothing about the token.
   *
   * The account row is locked first, `for update`, as recovery and closure lock it: `issue` and `refresh` share it, so each commits either
   * before the family is read again here, and is ended with it, or after the sign-out, and then a refresh finds its session ended.
   */
  async signOut(refreshToken: string): Promise<void> {
    const found = await this.repo.findSessionByRefreshHash(sha256Url(refreshToken));
    if (!found || found.session.revokedAt) return;
    const { sessionId, partyId, deviceId } = found.session;
    await this.repo.withTransaction(async (tx) => {
      const user = await tx.findUser(partyId);
      if (user) await tx.lockUserByPhone(user.phone);
      const family = await tx.findSession(sessionId);
      if (!family || family.revokedAt) return;
      const now = this.clock.now();
      if (Date.parse(family.refreshExpiresAt) <= now.getTime()) {
        await tx.endSession(sessionId, 'expired', now.toISOString());
        return;
      }
      await this.revokeDevice(partyId, deviceId, 'signed_out', tx);
      await tx.dropPushToken(partyId, deviceId);
    });
  }

  /** Ends every session of one device. `on` is the repository to revoke through, as in `revokeAll`. */
  async revokeDevice(partyId: string, deviceId: string, reason = 'revoked', on: IdentityRepository = this.repo): Promise<number> {
    const at = this.clock.now().toISOString();
    let n = 0;
    for (const s of await on.listSessions(partyId)) {
      if (s.deviceId === deviceId && !s.revokedAt) {
        await on.revokeSession(s.sessionId, reason, at);
        n += 1;
      }
    }
    return n;
  }

  /**
   * Ends every session of the member, each with its device's push token (T-2151), whatever the reason. `on` is the repository to revoke
   * through: a transaction's, so the revocations commit with it; this service's own by default.
   */
  async revokeAll(partyId: string, reason: string, on: IdentityRepository = this.repo): Promise<number> {
    const at = this.clock.now().toISOString();
    return this.endLive(partyId, on, (sessionId) => on.endSession(sessionId, reason, at));
  }

  /** The sessions alone, for a recovery: it clears the push tokens itself and tells the devices whose token it cleared (T-2008). */
  async revokeSessionsOnly(partyId: string, reason: string, on: IdentityRepository = this.repo): Promise<number> {
    const at = this.clock.now().toISOString();
    return this.endLive(partyId, on, (sessionId) => on.revokeSession(sessionId, reason, at));
  }

  private async endLive(partyId: string, on: IdentityRepository, end: (sessionId: string) => Promise<void>): Promise<number> {
    let n = 0;
    for (const s of await on.listSessions(partyId)) {
      if (!s.revokedAt) {
        await end(s.sessionId);
        n += 1;
      }
    }
    return n;
  }

  private async pair(session: SessionFamily, refreshToken: string, restriction: Restriction | undefined): Promise<TokenPair> {
    const now = this.clock.now();
    const exp = new Date(now.getTime() + ACCESS_TTL_MS);
    const restrictedUntil = restriction && Date.parse(restriction.until) > now.getTime() ? restriction.until : undefined;
    const jwt = new SignJWT({ sid: session.sessionId, did: session.deviceId, roles: [...session.roles], ...(restrictedUntil ? { restricted_until: restrictedUntil } : {}) })
      .setProtectedHeader({ alg: 'ES256', kid: this.key.kid, typ: 'at+jwt' })
      .setSubject(session.partyId)
      .setIssuer(this.opts.issuer)
      .setAudience(this.opts.audience)
      .setIssuedAt(Math.floor(now.getTime() / 1000))
      .setExpirationTime(Math.floor(exp.getTime() / 1000))
      .setJti(randomUUID());
    return { accessToken: await jwt.sign(this.key.privateKey), refreshToken, accessExpiresAt: exp.toISOString(), ...(restrictedUntil ? { restrictedUntil } : {}) };
  }
}

const newRefreshToken = (): string => `rt_${randomBytes(32).toString('base64url')}`;
