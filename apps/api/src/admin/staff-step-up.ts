// Staff step-up (T-1509, ADR-020 sections 3 and 4; REQ-AUTH-006): the StepUpService pattern bound to the staff session. A fresh passkey
// assertion mints a 5-minute token stored under `staff:<session id>` in identity.step_up_token, so a token of one session is no good
// for another session of the same account. The key is built by `staffStepUpKey` and by nothing else.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { DomainError } from '@zuz/domain';
import { passkeyCredentialId, type Clock, type PasskeyAuthenticationOptions, type PasskeyAuthenticationResponse } from '@zuz/ports';
import type { AuditService } from '../audit/service.ts';
import type { CeremonyRateLimiter } from '../auth/rate-limit.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import { STEP_UP_TTL_MS } from '../auth/step-up.ts';
import { sha256Url } from '../crypto/hash.ts';
import type { HttpRequest } from '../http.ts';
import { STAFF_SESSION_IDLE_MS, type StaffPasskeyLeg } from './staff-auth.ts';
import type { StaffRepository } from './staff-repository.ts';

const CEREMONY_TTL_MS = 60_000;
const KEY = /^staff:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The pinned step-up key of a staff session (ADR-020 section 3): from T-1485 a staff principal's `sessionId` is exactly this. */
export const staffStepUpKey = (staffSessionId: string): string => `staff:${staffSessionId}`;

export interface StaffStepUpContext {
  staffId: string;
  /** `staffStepUpKey(session id)`; anything else is refused. */
  key: string;
}

const denied = (): DomainError => new DomainError('UNAUTHENTICATED', 'Step-up failed');
const assertKey = (key: string): void => {
  if (!KEY.test(key)) throw new DomainError('UNAUTHENTICATED', 'Step-up key not valid');
};

export class StaffStepUpService {
  private readonly repo: StaffRepository;
  private readonly identity: Pick<IdentityRepository, 'putStepUp' | 'findStepUp' | 'deleteStepUp'>;
  private readonly port: StaffPasskeyLeg;
  private readonly audit: AuditService;
  private readonly clock: Clock;
  private readonly limiter: CeremonyRateLimiter;
  constructor(deps: { repo: StaffRepository; identity: Pick<IdentityRepository, 'putStepUp' | 'findStepUp' | 'deleteStepUp'>; port: StaffPasskeyLeg; audit: AuditService; clock: Clock; limiter: CeremonyRateLimiter }) {
    this.repo = deps.repo;
    this.identity = deps.identity;
    this.port = deps.port;
    this.audit = deps.audit;
    this.clock = deps.clock;
    this.limiter = deps.limiter;
  }

  async start(ctx: StaffStepUpContext, req?: HttpRequest): Promise<{ options: PasskeyAuthenticationOptions }> {
    assertKey(ctx.key);
    if (req) await this.limiter.check(req);
    const creds = await this.repo.listLivePasskeys(ctx.staffId); // none unless the account is active
    if (creds.length === 0) throw denied();
    const options = await this.port.authenticationOptions(creds);
    const now = this.clock.now();
    await this.repo.saveCeremony({ kind: 'staff_step_up', key: ctx.key, staffId: ctx.staffId, options, now, staleBefore: new Date(now.getTime() - CEREMONY_TTL_MS) });
    return { options };
  }

  async complete(ctx: StaffStepUpContext, response: PasskeyAuthenticationResponse, req?: HttpRequest): Promise<{ stepUpToken: string; expiresAt: string }> {
    assertKey(ctx.key);
    if (req) await this.limiter.check(req);
    const now = this.clock.now();
    const pending = await this.repo.takeCeremony('staff_step_up', ctx.key, now);
    if (!pending || pending.staffId !== ctx.staffId || now.getTime() - pending.issuedAt.getTime() > CEREMONY_TTL_MS) throw denied();
    const credentialId = passkeyCredentialId(response);
    const stored = credentialId === undefined ? undefined : await this.repo.findPasskey(credentialId);
    if (!stored || stored.staffId !== ctx.staffId || stored.revoked || stored.status !== 'active') throw denied(); // another member's passkey reads the same
    let result;
    try {
      result = await this.port.verifyAuthentication(pending.options as PasskeyAuthenticationOptions, response, stored);
    } catch {
      throw denied();
    }
    if (!result.verified) throw denied();
    const newCounter = result.newCounter;
    const expiresAt = new Date(now.getTime() + STEP_UP_TTL_MS).toISOString();
    const token = `su_${randomBytes(24).toString('base64url')}`;
    // Lock order as sign-in: the account row, then the passkey row.
    const ok = await this.repo.transaction(async (tx) => {
      // The key names a staff session of this account that is still not revoked (read after the account lock, as sessions come after accounts).
      if ((await tx.lockAccount(ctx.staffId)) !== 'active' || !(await tx.sessionLiveFor(ctx.key.slice('staff:'.length), ctx.staffId, now, STAFF_SESSION_IDLE_MS)) || !(await tx.bumpPasskeyCounter(stored.credentialId, newCounter, now))) return false;
      await this.audit.record({ actorId: ctx.staffId, actorRole: 'zuz_staff', action: 'zuz_staff.step_up', subject: ctx.staffId, reason: 'Step-up with a passkey' }, now, tx.db);
      // The token is part of this transaction (T-2189), its last write: an end of the session waits for it, and if it fails nothing is kept.
      await this.identity.putStepUp({ sessionId: ctx.key, tokenHash: sha256Url(token), expiresAt }, now.toISOString(), tx.db);
      return true;
    });
    if (!ok) throw denied();
    return { stepUpToken: token, expiresAt };
  }

  /** True when the token belongs to this staff session and is at most 5 minutes old at `now`. */
  async isFresh(ctx: StaffStepUpContext, token: string | undefined, now: Date): Promise<boolean> {
    assertKey(ctx.key);
    if (!token) return false;
    const entry = await this.identity.findStepUp(ctx.key);
    if (!entry) return false;
    if (Date.parse(entry.expiresAt) < now.getTime()) {
      await this.identity.deleteStepUp(ctx.key);
      return false;
    }
    const a = Buffer.from(entry.tokenHash);
    const b = Buffer.from(sha256Url(token));
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
