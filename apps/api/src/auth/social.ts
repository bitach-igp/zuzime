// Sign in with Apple and Google (T-0691, REQ-AUTH-004): offered together or not at all, behind `auth.social.enabled`.
// Passkeys stay the primary sign-in. This route only signs in a member who is already linked to the identity: the app
// sends the identity token it got from Apple or Google, the FederatedIdPPort verifies it (signature, issuer, audience,
// expiry, nonce; no JWT check lives here) and the verified subject is looked up in ops.external_ref
// (entity_type 'member', provider 'apple' | 'google'). An identity nobody is linked to answers NOT_FOUND and creates no
// member. Linking from settings is a later card; until then the link rows are written by support or a test.
// The member gets the same token pair as a passkey sign-in, and a new device raises the same new_device_sign_in event.
import { createHash } from 'node:crypto';
import { DomainError } from '@zuz/domain';
import { FederatedIdPError, type FederatedIdPPort, type FederatedProvider } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { ok, route, type Handler } from '../http.ts';
import { openCase } from '../ops/cases.ts';
import type { AuthEventSink } from './auth-events.ts';
import { recordSignIn } from './passkeys.ts';
import type { IdentityRepository } from './repository.ts';
import type { SocialLinks } from './social-links.ts';
import type { TokenPair, TokenService } from './tokens.ts';

export const SOCIAL_FLAG = 'auth.social.enabled';
/** The only providers, in the order they are offered. Never one without the other. */
export const SOCIAL_PROVIDERS: readonly FederatedProvider[] = ['apple', 'google'];

export interface SocialSignInDeps {
  db: Database;
  flags: FeatureFlags;
  /** Resolved per call so a binding that fails to build only fails this feature. */
  port: () => FederatedIdPPort;
  identity: IdentityRepository;
  tokens: TokenService;
  clock: { now(): Date };
  /** The same durable sink the passkey service emits to (T-1127), so a new device notifies the same way. */
  events: AuthEventSink;
}

export class SocialSignIn {
  private readonly d: SocialSignInDeps;
  constructor(deps: SocialSignInDeps) {
    this.d = deps;
  }

  /** Both providers, or none while the flag is off. */
  async providers(): Promise<{ providers: FederatedProvider[] }> {
    return { providers: (await this.d.flags.isOn(SOCIAL_FLAG)) ? [...SOCIAL_PROVIDERS] : [] };
  }

  async signIn(input: { provider: unknown; idToken: unknown; nonce: unknown; deviceId: unknown }): Promise<{ tokens: TokenPair }> {
    if (!(await this.d.flags.isOn(SOCIAL_FLAG))) throw new DomainError('FEATURE_OFF', 'Sign in with Apple and Google is not available');
    const provider = SOCIAL_PROVIDERS.find((p) => p === input.provider);
    if (!provider) throw new DomainError('VALIDATION_FAILED', 'provider must be apple or google');
    if (typeof input.idToken !== 'string' || input.idToken.length < 1 || input.idToken.length > 8192) throw new DomainError('VALIDATION_FAILED', 'idToken is required');
    if (typeof input.nonce !== 'string' || input.nonce.length < 1 || input.nonce.length > 256) throw new DomainError('VALIDATION_FAILED', 'nonce is required: 1 to 256 characters');
    if (typeof input.deviceId !== 'string' || input.deviceId.length < 1 || input.deviceId.length > 128) throw new DomainError('VALIDATION_FAILED', 'deviceId is required: 1 to 128 characters');

    let subject: string;
    try {
      subject = (await this.d.port().verifyIdentityToken(provider, { idToken: input.idToken, nonce: input.nonce })).subject;
    } catch (e) {
      if (!(e instanceof FederatedIdPError)) throw e;
      if (e.code === 'PROVIDER_UNAVAILABLE') throw new DomainError('PROVIDER_UNAVAILABLE', 'Sign-in with this provider is unavailable; use your passkey');
      if (e.code === 'UNSUPPORTED_PROVIDER') throw new DomainError('VALIDATION_FAILED', 'provider must be apple or google');
      // A bad signature, expired token, wrong audience or wrong nonce all read the same to the caller.
      throw new DomainError('UNAUTHENTICATED', 'Identity token rejected');
    }

    const link = (await this.d.db.query<{ entity_id: string }>(`select entity_id from ops.external_ref where entity_type = 'member' and provider = $1 and external_id = $2`, [provider, subject])).rows[0];
    if (!link) throw new DomainError('NOT_FOUND', 'No member is linked to this identity; sign in with a passkey');
    const user = await this.d.identity.findUser(link.entity_id);
    if (!user || user.status === 'closed') throw new DomainError('UNAUTHENTICATED', 'Account unavailable');

    const at = this.d.clock.now().toISOString();
    const deviceId = input.deviceId;
    await recordSignIn(this.d.identity, this.d.events, user.partyId, deviceId, at);
    return { tokens: await this.d.tokens.issue({ partyId: user.partyId, deviceId }) };
  }
}

export function socialHandlers(social: SocialSignIn): Record<string, Handler> {
  const signInWithSocial: Handler<{ provider?: unknown; idToken?: unknown; nonce?: unknown; deviceId?: unknown }> = async (req) =>
    ok(await social.signIn({ provider: req.body?.provider, idToken: req.body?.idToken, nonce: req.body?.nonce, deviceId: req.body?.deviceId }));
  return {
    listSocialProviders: route(async () => ok(await social.providers())),
    signInWithSocial: route(signInWithSocial as Handler),
  };
}

export const appleRevokeKey = (partyId: string): string => `closure:${partyId}:apple-revoke`;
export const appleRevokeCaseKey = (partyId: string): string => `apple-revoke:${partyId}`;

/** A link ended while the account stays (recovery, T-1917) has its own keys: the sealed token is new at every link. */
const linkHash = (sealed: Uint8Array): string => createHash('sha256').update(sealed).digest('hex');
export const linkRevokeKey = (sealed: Uint8Array): string => `link:${linkHash(sealed)}:apple-revoke`;
export const linkRevokeCaseKey = (sealed: Uint8Array): string => `apple-revoke:link:${linkHash(sealed)}`;

export interface SocialTokenRevokerDeps {
  db: Database;
  links: SocialLinks;
  /** Resolved per call so a binding that fails to build only fails this feature. */
  port: () => FederatedIdPPort;
}

/**
 * Revokes a member's Apple refresh token. The token never reaches a log, a case payload or an error: a case carries a failure code only.
 *
 * Account closure (T-0692, REQ-AUTH-005): called by ClosureService after the account is closed, never before. It reads the token (T-0694),
 * revokes it under `closure:{partyId}:apple-revoke`, then ends both links, with or without a stored token, and the unfinished link flows
 * (T-1917). A failed revoke does not block the closure: it opens one ops.case (dedupe `apple-revoke:{partyId}`) and the links are ended
 * anyway, so no usable token outlives the account. A crash in between is mended by the next call: the same key makes the revoke a replay.
 *
 * A link already ended (recovery, T-1917): the caller hands over the sealed token it read before it ended the link. The case is opened
 * first and resolved only by a revoke that succeeded; key and case are per link.
 */
export class SocialTokenRevoker {
  private readonly d: SocialTokenRevokerDeps;
  constructor(deps: SocialTokenRevokerDeps) {
    this.d = deps;
  }

  async revokeForClosure(partyId: string, now: Date): Promise<void> {
    let failure: string | undefined;
    try {
      const token = await this.d.links.takeForRevoke(partyId, 'apple');
      if (token !== undefined) await this.d.port().revoke('apple', token, appleRevokeKey(partyId));
    } catch (e) {
      failure = e instanceof FederatedIdPError ? e.code : 'REVOKE_FAILED';
    }
    // The case first: if recording it fails the links stay and a retry tries again; once it is there they go.
    if (failure !== undefined) {
      await openCase(this.d.db, { kind: 'apple_revoke_failed', dedupeKey: appleRevokeCaseKey(partyId), severity: 'high', payload: { partyId, provider: 'apple', failure }, now });
    }
    await this.d.links.dropFlows(partyId);
    for (const provider of SOCIAL_PROVIDERS) await this.d.links.unlink(partyId, provider);
  }

  /** The case of a link's revoke, on `db` (the transaction that ends the link, so it exists exactly when the link is gone). */
  async openEndedCase(db: SqlClient, partyId: string, sealed: Uint8Array, now: Date): Promise<void> {
    await openCase(db, { kind: 'apple_revoke_failed', dedupeKey: linkRevokeCaseKey(sealed), severity: 'high', payload: { partyId, provider: 'apple', failure: 'REVOKE_PENDING' }, now });
  }

  /** The revoke of a link already ended. Call it after the commit, holding no lock. It does not throw: the case stays open instead. */
  async revokeEnded(partyId: string, sealed: Uint8Array, now: Date): Promise<void> {
    try {
      await this.openEndedCase(this.d.db, partyId, sealed, now);
      await this.d.port().revoke('apple', this.d.links.openStored(sealed), linkRevokeKey(sealed));
      await this.d.db.query(`update ops.case set status = 'resolved', resolved_at = $2, resolution = 'token revoked' where dedupe_key = $1 and status in ('open', 'investigating')`, [linkRevokeCaseKey(sealed), now]);
    } catch {
      // Nothing is logged: an error may carry the token. The open case is the record.
    }
  }
}
