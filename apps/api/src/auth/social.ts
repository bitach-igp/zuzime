// What the Apple and Google features share (REQ-AUTH-004, REQ-AUTH-005): the flag, the two providers, the bound on a provider call, and the
// revoke of a member's Apple token at a closure, a recovery, the end of a link or a link that is not made. The sign-in itself is
// social-flow.ts (T-1916); linking is social-link-handlers.ts (T-1918); the links are social-links.ts.
import { createHash } from 'node:crypto';
import { FederatedIdPError, type FederatedIdPPort, type FederatedProvider } from '@zuz/ports';
import type { Database, SqlClient } from '../db.ts';
import { openCase } from '../ops/cases.ts';
import type { FlowToken, IdentityRepository } from './repository.ts';
import type { SocialLinks } from './social-links.ts';

export const SOCIAL_FLAG = 'auth.social.enabled';
/** The only providers, in the order they are offered. Never one without the other. */
export const SOCIAL_PROVIDERS: readonly FederatedProvider[] = ['apple', 'google'];

/** How long a provider call may take before it counts as an outage. */
export const PROVIDER_WAIT_MS = 10_000;

/** `call`, or an outage after `waitMs`. The call itself is not cancelled: its late answer goes to `late`, or is dropped. */
export async function inTime<T>(call: () => Promise<T>, waitMs: number = PROVIDER_WAIT_MS, late?: (answer: T) => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let over = false;
  const outage = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      over = true;
      reject(new FederatedIdPError('PROVIDER_UNAVAILABLE', 'The provider did not answer in time'));
    }, waitMs);
  });
  try {
    const answer = call();
    if (late) answer.then((a) => (over ? late(a) : undefined)).catch(() => undefined);
    return await Promise.race([answer, outage]);
  } finally {
    clearTimeout(timer);
  }
}

/** The ops case of a sign-in link Apple did not confirm as ended. */
export const APPLE_REVOKE_CASE = 'apple_revoke_failed';
export const appleRevokeKey = (partyId: string): string => `closure:${partyId}:apple-revoke`;
export const appleRevokeCaseKey = (partyId: string): string => `apple-revoke:${partyId}`;

/** A link ended while the account stays (recovery, T-1917; a removal and a link not made, T-1918) has its own keys: the sealed token is new at every link. */
const linkHash = (sealed: Uint8Array): string => createHash('sha256').update(sealed).digest('hex');
export const linkRevokeKey = (sealed: Uint8Array): string => `link:${linkHash(sealed)}:apple-revoke`;
export const linkRevokeCaseKey = (sealed: Uint8Array): string => `apple-revoke:link:${linkHash(sealed)}`;

/** The code only: a message may carry the token. */
const failureOf = (e: unknown): string => (e instanceof FederatedIdPError ? e.code : 'REVOKE_FAILED');

export interface SocialTokenRevokerDeps {
  db: Database;
  links: SocialLinks;
  /** Resolved per call so a binding that fails to build only fails this feature. */
  port: () => FederatedIdPPort;
  /** Default `PROVIDER_WAIT_MS`. */
  providerWaitMs?: number;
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
 *
 * A link its member removes (T-1918): `revokeLinked`, while the link still stands. A link flow that ends without a link: `revokeFlow`, or
 * `revokeFlows` for flows that are still stored.
 *
 * No method here is called with a transaction open, but `openEndedCase`.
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
      if (token !== undefined) await this.ask(token, appleRevokeKey(partyId));
    } catch (e) {
      failure = failureOf(e);
    }
    // The case first: if recording it fails the links stay and a retry tries again; once it is there they go.
    if (failure !== undefined) {
      await openCase(this.d.db, { kind: APPLE_REVOKE_CASE, dedupeKey: appleRevokeCaseKey(partyId), severity: 'high', payload: { partyId, provider: 'apple', failure }, now });
    }
    await this.revokeFlows((tx) => tx.dropSocialFlows(partyId), now);
    for (const provider of SOCIAL_PROVIDERS) await this.d.links.unlink(partyId, provider);
  }

  /** The case of a link's revoke, on `db` (the transaction that ends the link, so it exists exactly when the link is gone). */
  async openEndedCase(db: SqlClient, partyId: string, sealed: Uint8Array, now: Date, failure = 'REVOKE_PENDING'): Promise<void> {
    await openCase(db, { kind: APPLE_REVOKE_CASE, dedupeKey: linkRevokeCaseKey(sealed), severity: 'high', payload: { partyId, provider: 'apple', failure }, now });
  }

  /** The revoke of a link already ended. Call it after the commit, holding no lock. It does not throw: the case stays open instead. */
  async revokeEnded(partyId: string, sealed: Uint8Array, now: Date): Promise<void> {
    try {
      await this.openEndedCase(this.d.db, partyId, sealed, now);
      await this.ask(this.d.links.openStored(sealed), linkRevokeKey(sealed));
      await this.resolveCase(sealed, now);
    } catch {
      // Nothing is logged: an error may carry the token. The open case is the record.
    }
  }

  /**
   * The revoke of a link that still stands, before it ends. A failed one leaves its case, and a case that cannot be written throws, so that
   * the link and its token stay for another try. A success resolves the case of an earlier try.
   */
  async revokeLinked(partyId: string, sealed: Uint8Array, now: Date): Promise<void> {
    try {
      await this.ask(this.d.links.openStored(sealed), linkRevokeKey(sealed));
    } catch (e) {
      return this.openEndedCase(this.d.db, partyId, sealed, now, failureOf(e));
    }
    await this.resolveCase(sealed, now);
  }

  /** The revoke of a token that no row holds any more and that became no link. The case first; without one it is tried all the same. It does not throw. */
  async revokeFlow({ partyId, refreshTokenSealed: sealed }: FlowToken, now: Date): Promise<void> {
    await this.openEndedCase(this.d.db, partyId, sealed, now).catch(() => undefined);
    try {
      await this.ask(this.d.links.openFlowToken(sealed), linkRevokeKey(sealed));
      await this.resolveCase(sealed, now);
    } catch {
      // As in `revokeEnded`.
    }
  }

  /** Removes the flows `take` names, each token's case in the same transaction, and revokes the tokens after the commit. */
  async revokeFlows(take: (tx: IdentityRepository) => Promise<readonly FlowToken[]>, now: Date): Promise<void> {
    const tokens = await this.d.links.takeFlows(take, (sql, t) => this.openEndedCase(sql, t.partyId, t.refreshTokenSealed, now));
    await Promise.all(tokens.map((t) => this.revokeFlow(t, now)));
  }

  private async ask(token: string, key: string): Promise<void> {
    await inTime(() => this.d.port().revoke('apple', token, key), this.d.providerWaitMs);
  }

  private async resolveCase(sealed: Uint8Array, now: Date): Promise<void> {
    await this.d.db.query(`update ops.case set status = 'resolved', resolved_at = $2, resolution = 'token revoked' where dedupe_key = $1 and status in ('open', 'investigating')`, [linkRevokeCaseKey(sealed), now]);
  }
}
