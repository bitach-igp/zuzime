// What the Apple and Google features share (REQ-AUTH-004, REQ-AUTH-005): the flag, the two providers, and the revoke of a member's Apple
// token at a closure, a recovery or the end of a link. The sign-in itself is social-flow.ts (T-1916); the links are social-links.ts.
import { createHash } from 'node:crypto';
import { FederatedIdPError, type FederatedIdPPort, type FederatedProvider } from '@zuz/ports';
import type { Database, SqlClient } from '../db.ts';
import { openCase } from '../ops/cases.ts';
import type { SocialLinks } from './social-links.ts';

export const SOCIAL_FLAG = 'auth.social.enabled';
/** The only providers, in the order they are offered. Never one without the other. */
export const SOCIAL_PROVIDERS: readonly FederatedProvider[] = ['apple', 'google'];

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
