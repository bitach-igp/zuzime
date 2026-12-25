// A signed-in member links and unlinks Apple or Google (T-1918, REQ-AUTH-013, REQ-AUTH-006). Linking takes a fresh step-up at its start and
// ends where it began: the browser part is social-flow.ts, and the link is written by the completion, which only the member, session and
// device that started it can make, and by nothing else. The code is taken first and stays spent; then one transaction, in the lock order
// of docs/ops/lock-order.md (the account row, the session, the links), judges everything again on its own reads and writes the link with its
// event.
// The provider is asked with no transaction open: the Apple token of a refused completion is revoked after the rollback, that of a removal
// before its transaction, which then ends exactly the link that held it.
import { DomainError, uuidv7 } from '@zuz/domain';
import type { FederatedProvider } from '@zuz/ports';
import type { SqlClient } from '../db.ts';
import { noContent, ok, requirePrincipal, route, type Handler, type Principal } from '../http.ts';
import { AuthEventOutbox, type AuthEventSink } from './auth-events.ts';
import type { CeremonyRateLimiter } from './rate-limit.ts';
import { assertNotRestricted } from './recovery.ts';
import type { IdentityRepository } from './repository.ts';
import { bodyOf, challengeOf, codeOf, providerOf, verifierOf, type SocialFlows } from './social-flow.ts';
import { linkConflict, type SocialLinks } from './social-links.ts';
import { SOCIAL_PROVIDERS, type SocialTokenRevoker } from './social.ts';
import { requireStepUp, type StepUpService } from './step-up.ts';

const UNLINK_BUCKET = 'identity.auth_rate_bucket.social_unlink';
/** Removals a member may ask for in a minute; each asks the provider for one revoke, or up to `UNLINK_TRIES`. */
const UNLINKS_PER_MINUTE = 5;
/** How often one removal starts over because the link it read was replaced. */
const UNLINK_TRIES = 3;
/** Link flows of any member, left with a token by an expired code, that one start clears. */
const STALE_FLOWS_PER_START = 5;

const refused = (): DomainError => new DomainError('UNAUTHENTICATED', 'Linking refused');

export interface SignInMethods {
  canLink: boolean;
  methods: { provider: FederatedProvider; linked: boolean }[];
}

export interface MemberSocialLinksDeps {
  social: SocialFlows;
  links: SocialLinks;
  identity: IdentityRepository;
  revoker: Pick<SocialTokenRevoker, 'revokeLinked' | 'revokeFlow' | 'revokeFlows'>;
  /** Where an event goes when there is no SQL transaction to join (in memory). */
  events: AuthEventSink;
}

export class MemberSocialLinks {
  private readonly d: MemberSocialLinksDeps;
  constructor(deps: MemberSocialLinksDeps) {
    this.d = deps;
  }

  /** Also answers a member who still has a link while the feature is off; FEATURE_OFF to one who has none. */
  async methods(partyId: string): Promise<SignInMethods> {
    const linked = await this.d.links.list(partyId);
    const canLink = (await this.d.social.providers()).providers.length > 0;
    if (!canLink && linked.length === 0) await this.d.social.requireOn();
    return { canLink, methods: SOCIAL_PROVIDERS.map((provider) => ({ provider, linked: linked.includes(provider) })) };
  }

  /** The caller has checked the step-up. What is refused here spares a trip to the provider; the completion decides. */
  async start(p: Principal, input: { provider: FederatedProvider; challenge: string }, now: Date): Promise<{ url: string; expiresAt: string }> {
    const user = await this.d.identity.findUser(p.partyId);
    if (!user || user.status === 'closed') throw refused();
    await this.assertNoHold(this.d.identity, p.partyId, now);
    if ((await this.d.links.list(p.partyId)).includes(input.provider)) throw linkConflict();
    await this.d.revoker.revokeFlows((tx) => tx.takeStaleFlowTokens(now.toISOString(), STALE_FLOWS_PER_START), now);
    return this.d.social.start({ ...input, deviceId: p.deviceId }, { partyId: p.partyId, sessionId: p.sessionId });
  }

  async complete(p: Principal, input: { code: string; verifier: string }, now: Date): Promise<SignInMethods> {
    const { partyId, sessionId, deviceId } = p;
    const taken = await this.d.identity.takeSocialCode({ ...input, mode: 'link', partyId, sessionId, deviceId }, now.toISOString());
    if (!taken) throw refused();
    const { flowId, provider, subject, refreshTokenSealed } = taken;
    try {
      await this.d.identity.withTransaction(async (tx, sql) => {
        await this.lockStanding(tx, sql, p, 'share');
        await this.assertNoHold(tx, partyId, now);
        await this.d.links.link(partyId, provider, { subject, ...(refreshTokenSealed ? { refreshToken: this.d.links.openFlowToken(refreshTokenSealed) } : {}) }, tx);
        await this.eventsOn(sql).emit({ type: 'sign_in_method_added', partyId, deviceId, at: now.toISOString(), provider, changeId: flowId });
      });
    } catch (e) {
      if (refreshTokenSealed) await this.d.revoker.revokeFlow({ partyId, refreshTokenSealed }, now);
      throw e;
    }
    return this.methods(partyId);
  }

  /** The caller has checked the step-up. A link that is not there is a success that writes nothing. */
  async unlink(p: Principal, provider: FederatedProvider, now: Date): Promise<void> {
    const { partyId, deviceId } = p;
    for (let i = 0; i < UNLINK_TRIES; i += 1) {
      const sealed = await this.d.identity.findFederatedToken(partyId, provider);
      if (sealed) await this.d.revoker.revokeLinked(partyId, sealed, now);
      const replaced = await this.d.identity.withTransaction(async (tx, sql) => {
        await this.lockStanding(tx, sql, p, 'update');
        if (!(await tx.endSocialLink(partyId, provider, sealed ?? null))) return (await tx.findFederatedSubject(partyId, provider)) !== undefined;
        await this.eventsOn(sql).emit({ type: 'sign_in_method_removed', partyId, deviceId, at: now.toISOString(), provider, changeId: uuidv7(now) });
        return false;
      });
      if (!replaced) return;
    }
    throw new DomainError('IDEMPOTENCY_CONFLICT', 'This sign-in method is being changed; try again');
  }

  /** Locks the account row (`update`: no other link, removal, recovery or closure runs beside this one), then the session row, and refuses a closed account and a session that ended. */
  private async lockStanding(tx: IdentityRepository, sql: SqlClient | undefined, p: Principal, mode: 'share' | 'update'): Promise<void> {
    if (mode === 'update') await sql?.query('select 1 from identity.user_account where party_id = $1 for update', [p.partyId]);
    const user = mode === 'update' ? await tx.findUser(p.partyId) : await tx.shareUser(p.partyId);
    await sql?.query('select 1 from identity.session where session_id = $1 for share', [p.sessionId]);
    const session = await tx.findSession(p.sessionId);
    if (!user || user.status === 'closed' || !session || session.revokedAt) throw refused();
  }

  private async assertNoHold(repo: IdentityRepository, partyId: string, now: Date): Promise<void> {
    const hold = await repo.getRestriction(partyId);
    assertNotRestricted(hold ? { restrictedUntil: hold.until } : {}, 'sign_in_method', now);
  }

  private eventsOn(sql: SqlClient | undefined): AuthEventSink {
    return sql ? new AuthEventOutbox(sql) : this.d.events;
  }
}

export function socialLinkHandlers(links: MemberSocialLinks, social: SocialFlows, stepUp: StepUpService, rate: CeremonyRateLimiter): Record<string, Handler> {
  return {
    listMySignInMethods: route(async (req) => ok(await links.methods(requirePrincipal(req).partyId))),
    startMySocialLink: route(async (req) => {
      const p = requirePrincipal(req);
      await social.requireOn();
      await rate.check(req);
      await requireStepUp(stepUp, req);
      const b = bodyOf(req);
      return ok(await links.start(p, { provider: providerOf(b['provider']), challenge: challengeOf(b['challenge']) }, req.now));
    }),
    completeMySocialLink: route(async (req) => {
      const p = requirePrincipal(req);
      await social.requireOn();
      await rate.check(req);
      const b = bodyOf(req);
      return ok(await links.complete(p, { code: codeOf(b['code']), verifier: verifierOf(b['verifier']) }, req.now));
    }),
    unlinkMySocialLink: route(async (req) => {
      const p = requirePrincipal(req);
      await links.methods(p.partyId); // FEATURE_OFF to a member with no link while the feature is off
      await requireStepUp(stepUp, req);
      const provider = providerOf(req.params['provider']);
      await rate.checkKey(p.partyId, UNLINK_BUCKET, req.now, 'Too many changes to your sign-in methods; try again in a minute', undefined, UNLINKS_PER_MINUTE);
      await links.unlink(p, provider, req.now);
      return noContent();
    }),
  };
}
