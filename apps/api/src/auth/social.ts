// What the Apple and Google features share (REQ-AUTH-004, REQ-AUTH-005): the flag, the two providers, the bound on a provider call, and the
// revoke of a member's Apple token at a closure, a recovery, the end of a link or a link that is not made. The sign-in itself is
// social-flow.ts (T-1916); linking is social-link-handlers.ts (T-1918); the links are social-links.ts.
import { createHash } from 'node:crypto';
import { FederatedIdPError, type FederatedIdPPort, type FederatedProvider } from '@zuz/ports';
import type { Database, SqlClient } from '../db.ts';
import { openCase } from '../ops/cases.ts';
import { REVOCATION_WAITS_MS, type FlowToken, type IdentityRepository, type PendingRevocation } from './repository.ts';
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

/** What a try that did not succeed came to. `final`: the provider refused, or the token does not open, so no new try is made. */
interface Failure {
  code: string;
  final: boolean;
}
/** `waiting`: kept for a try of the worker. `error`: the outcome could not be recorded. */
type Outcome = 'revoked' | 'case' | 'waiting' | 'error';

/** The tries of one call: the first, and two more while no answer comes (T-2169). */
export const REVOKE_TRIES_IN_CALL = 3;
/** How long after its code expired the worker takes a flow that still holds a token. */
export const SOCIAL_FLOW_TAKE_AFTER_MS = 10 * 60_000;
/** The most flows, and the most kept tokens, one run takes. */
const SOCIAL_REVOKE_BATCH = 20;

export interface RevokeSweepReport {
  flows: number;
  retried: number;
  revoked: number;
  cases: number;
  waiting: number;
  errors: number;
}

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
 * Trying again (T-2169): a call that gets no answer asks twice more, then keeps the sealed token (identity.social_revocation) for the
 * worker, which tries after 10 minutes, 1 hour and 6 hours. The token is kept until the first success, a definite refusal or the last try.
 * The ops case of a link is opened by a definite refusal or by the last try, once, with the time of that try; a success resolves it.
 *
 * Account closure (T-0692, REQ-AUTH-005): called by ClosureService after the account is closed, never before. It reads the token (T-0694),
 * revokes it under `closure:{partyId}:apple-revoke`, then ends both links, with or without a stored token, and the unfinished link flows
 * (T-1917). A failed revoke does not block the closure: the token is kept or the case opened (dedupe `apple-revoke:{partyId}`) and the
 * links are ended anyway, so no usable link outlives the account. A crash in between is mended by the next call: the same key makes the
 * revoke a replay.
 *
 * A link already ended (recovery, T-1917): the caller keeps the token (`keepForRetry`) in the transaction that ends the link and calls
 * `revokeEnded` or `revokeFlow` after the commit; key and case are per link.
 *
 * A link its member removes (T-1918): `revokeLinked`, while the link still stands. A link flow that ends without a link: `revokeFlow`, or
 * `revokeFlows` for flows that are still stored.
 *
 * No method here is called with a transaction open, but `keepForRetry`.
 */
export class SocialTokenRevoker {
  private readonly d: SocialTokenRevokerDeps;
  constructor(deps: SocialTokenRevokerDeps) {
    this.d = deps;
  }

  async revokeForClosure(partyId: string, now: Date): Promise<void> {
    const sealed = await this.d.links.storedToken(partyId, 'apple');
    // Recorded before the links end: if recording fails they stay and a retry tries again.
    if (sealed) await this.revokeStanding({ partyId, refreshTokenSealed: sealed, origin: 'closure' }, now);
    await this.revokeFlows((tx) => tx.dropSocialFlows(partyId), now);
    for (const provider of SOCIAL_PROVIDERS) await this.d.links.unlink(partyId, provider);
  }

  /** The case of a revoke that no try will follow. */
  async openEndedCase(db: SqlClient, partyId: string, sealed: Uint8Array, now: Date, failure: string, dedupeKey: string = linkRevokeCaseKey(sealed)): Promise<void> {
    await openCase(db, { kind: APPLE_REVOKE_CASE, dedupeKey, severity: 'high', payload: { partyId, provider: 'apple', failure, lastTriedAt: now.toISOString() }, now });
  }

  /** Keeps the token of a link being ended, on `tx` (the transaction that ends it, so it is kept exactly when the link is gone). */
  async keepForRetry(tx: IdentityRepository, item: PendingRevocation, now: Date): Promise<void> {
    await this.d.links.keepRevocation(item, now, tx);
  }

  /** The revoke of a link already ended. Call it after the commit, holding no lock. It does not throw: the token stays kept instead. */
  async revokeEnded(partyId: string, sealed: Uint8Array, now: Date): Promise<void> {
    await this.revokeKept({ partyId, refreshTokenSealed: sealed, origin: 'link' }, now);
  }

  /**
   * The revoke of a link that still stands, before it ends. An outcome that cannot be recorded throws, so that the link and its token stay
   * for another try. A success resolves the case of an earlier try.
   */
  async revokeLinked(partyId: string, sealed: Uint8Array, now: Date): Promise<void> {
    await this.revokeStanding({ partyId, refreshTokenSealed: sealed, origin: 'link' }, now);
  }

  /** The revoke of a token that no flow row holds any more and that became no link. It does not throw. */
  async revokeFlow({ partyId, refreshTokenSealed }: FlowToken, now: Date): Promise<Outcome> {
    return this.revokeKept({ partyId, refreshTokenSealed, origin: 'flow' }, now);
  }

  /** Removes the flows `take` names, keeping each token in the same transaction, and revokes the tokens after the commit. */
  async revokeFlows(take: (tx: IdentityRepository) => Promise<readonly FlowToken[]>, now: Date): Promise<readonly Outcome[]> {
    const tokens = await this.d.links.takeFlows(take, (tx, t) => this.keepForRetry(tx, { ...t, origin: 'flow' }, now));
    return Promise.all(tokens.map((t) => this.revokeFlow(t, now)));
  }

  /**
   * The sweep in the worker's `closure-mend` job (T-2169), whether the flag is on or not: one try for each kept token that is due, and the flows left with a token
   * `SOCIAL_FLOW_TAKE_AFTER_MS` after they expired. The report holds counts only.
   */
  async sweep(now: Date): Promise<RevokeSweepReport> {
    const due = await this.d.links.takeDueRevocations(now, SOCIAL_REVOKE_BATCH);
    const retried = await Promise.all(
      due.map(async (item) => this.settle(item, await this.ask(item, 1), now, item.tries >= REVOCATION_WAITS_MS.length).catch((): Outcome => 'error')),
    );
    const expiredBy = new Date(now.getTime() - SOCIAL_FLOW_TAKE_AFTER_MS).toISOString();
    const flows = await this.revokeFlows((tx) => tx.takeStaleFlowTokens(expiredBy, SOCIAL_REVOKE_BATCH), now);
    const count = (outcome: Outcome) => [...retried, ...flows].filter((o) => o === outcome).length;
    return { flows: flows.length, retried: due.length, revoked: count('revoked'), cases: count('case'), waiting: count('waiting'), errors: count('error') };
  }

  /** The call for a token a link row still holds: it is kept once no answer came. */
  private async revokeStanding(item: PendingRevocation, now: Date): Promise<void> {
    const outcome = await this.settle(item, await this.ask(item, REVOKE_TRIES_IN_CALL), now, false);
    if (outcome === 'waiting') await this.d.links.keepRevocation(item, now);
  }

  /** The call for a token no other row holds: kept first, so that a stop during the call leaves it to the worker. */
  private async revokeKept(item: PendingRevocation, now: Date): Promise<Outcome> {
    // Without the record it is asked all the same.
    await this.d.links.keepRevocation(item, now).catch(() => undefined);
    try {
      const outcome = await this.settle(item, await this.ask(item, REVOKE_TRIES_IN_CALL), now, false);
      if (outcome === 'waiting') await this.d.links.keepRevocation(item, now);
      return outcome;
    } catch {
      // Nothing is logged: an error may carry the token. The kept row is the record.
      return 'error';
    }
  }

  /** Asks at most `tries` times, again only while no answer comes; undefined once the provider confirmed. */
  private async ask(item: PendingRevocation, tries: number): Promise<Failure | undefined> {
    const sealed = item.refreshTokenSealed;
    let token: string;
    try {
      token = item.origin === 'flow' ? this.d.links.openFlowToken(sealed) : this.d.links.openStored(sealed);
    } catch (e) {
      return { code: failureOf(e), final: true };
    }
    const key = item.origin === 'closure' ? appleRevokeKey(item.partyId) : linkRevokeKey(sealed);
    let failure: Failure | undefined;
    for (let i = 0; i < tries && !failure?.final; i += 1) {
      try {
        await inTime(() => this.d.port().revoke('apple', token, key), this.d.providerWaitMs);
        return undefined;
      } catch (e) {
        failure = { code: failureOf(e), final: e instanceof FederatedIdPError && e.code !== 'PROVIDER_UNAVAILABLE' };
      }
    }
    return failure;
  }

  /** Records an outcome. `last`: no try follows this one. A `waiting` one writes nothing here. */
  private async settle(item: PendingRevocation, failure: Failure | undefined, now: Date, last: boolean): Promise<Outcome> {
    const { partyId, refreshTokenSealed: sealed } = item;
    const caseKey = item.origin === 'closure' ? appleRevokeCaseKey(partyId) : linkRevokeCaseKey(sealed);
    if (failure && !failure.final && !last) return 'waiting';
    // The case before the token goes: if it cannot be written, the token stays for another try.
    if (failure) await this.openEndedCase(this.d.db, partyId, sealed, now, failure.code, caseKey);
    else await this.resolveCase(caseKey, now);
    await this.d.links.dropRevocation(sealed);
    return failure ? 'case' : 'revoked';
  }

  private async resolveCase(dedupeKey: string, now: Date): Promise<void> {
    await this.d.db.query(`update ops.case set status = 'resolved', resolved_at = $2, resolution = 'token revoked' where dedupe_key = $1 and status in ('open', 'investigating')`, [dedupeKey, now]);
  }
}
