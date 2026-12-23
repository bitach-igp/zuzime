// Step-up (T-0115, REQ-AUTH-006): a fresh passkey assertion mints a 5-minute step-up token bound to
// the session. Every money handler calls requireStepUp(); the <StepUp/> component (packages/ui)
// drives the ceremony when the API answers STEP_UP_REQUIRED.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { sha256Url } from '../crypto/hash.ts';
import { DomainError, uuidv7 } from '@zuz/domain';
import { passkeyCredentialId, type AuthPort, type Clock, type PasskeyAuthenticationOptions, type PasskeyAuthenticationResponse } from '@zuz/ports';
import type { HttpRequest, Principal } from '../http.ts';
import { requirePasskey } from './passkeys.ts';
import type { IdentityRepository } from './repository.ts';

export const STEP_UP_TTL_MS = 5 * 60_000;
const CEREMONY_TTL_MS = 60_000;

export class StepUpService {
  private readonly port: AuthPort;
  private readonly repo: IdentityRepository;
  private readonly clock: Clock;
  constructor(
    port: AuthPort,
    repo: IdentityRepository,
    clock: Clock,
  ) {
    this.port = port;
    this.repo = repo;
    this.clock = clock;
  }

  async start(principal: Principal): Promise<{ options: PasskeyAuthenticationOptions }> {
    const creds = await this.repo.listPasskeys(principal.partyId);
    const options = await this.port.authenticationOptions(creds.map((c) => ({ credentialId: c.credentialId, publicKey: c.publicKey, counter: c.counter, userId: c.partyId, createdAt: c.createdAt })));
    const now = this.clock.now();
    await this.repo.saveCeremony({ ceremonyId: uuidv7(), kind: 'step_up', key: principal.sessionId, partyId: principal.partyId, options, issuedAt: now.toISOString() }, new Date(now.getTime() - CEREMONY_TTL_MS).toISOString());
    return { options };
  }

  /**
   * The assertion is verified first; then the counter and the token are ONE transaction (T-2009), the account row shared first, so a removal of
   * the passkey, a sign-out, a recovery or a closure commits either before the reads here, and refuses the step-up, or after both writes.
   */
  async complete(principal: Principal, response: PasskeyAuthenticationResponse): Promise<{ stepUpToken: string; expiresAt: string }> {
    const now = this.clock.now();
    const pending = await this.repo.takeCeremony('step_up', principal.sessionId, now.toISOString());
    if (!pending || now.getTime() - Date.parse(pending.issuedAt) > CEREMONY_TTL_MS) throw new DomainError('UNAUTHENTICATED', 'Step-up ceremony missing or expired');
    const credentialId = passkeyCredentialId(response);
    const stored = credentialId === undefined ? undefined : await this.repo.findPasskey(credentialId);
    if (!stored || stored.partyId !== principal.partyId) throw new DomainError('UNAUTHENTICATED', 'Passkey does not belong to this account');
    let result;
    try {
      result = await this.port.verifyAuthentication(pending.options as PasskeyAuthenticationOptions, response, { credentialId: stored.credentialId, publicKey: stored.publicKey, counter: stored.counter, userId: stored.partyId, createdAt: stored.createdAt });
    } catch {
      throw new DomainError('UNAUTHENTICATED', 'Step-up assertion rejected');
    }
    if (!result.verified) throw new DomainError('UNAUTHENTICATED', 'Step-up assertion rejected');
    const { newCounter } = result;
    const { partyId, sessionId } = principal;
    const expiresAt = now.getTime() + STEP_UP_TTL_MS;
    const token = `su_${randomBytes(24).toString('base64url')}`;
    await this.repo.withTransaction(async (tx) => {
      await requireStanding(tx, principal);
      await requirePasskey(tx, stored.credentialId, partyId);
      if (!(await tx.updatePasskeyCounter(stored.credentialId, newCounter, now.toISOString()))) throw new DomainError('UNAUTHENTICATED', 'Step-up assertion rejected');
      await tx.putStepUp({ sessionId, tokenHash: sha256Url(token), expiresAt: new Date(expiresAt).toISOString() }, now.toISOString());
    });
    return { stepUpToken: token, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** True when the token belongs to this session and is younger than 5 minutes at `now`. */
  async isFresh(principal: Principal, token: string | undefined, now: Date): Promise<boolean> {
    if (!token) return false;
    const entry = await this.repo.findStepUp(principal.sessionId);
    if (!entry) return false;
    if (Date.parse(entry.expiresAt) < now.getTime()) {
      await this.repo.deleteStepUp(principal.sessionId);
      return false;
    }
    const a = Buffer.from(entry.tokenHash);
    const b = Buffer.from(sha256Url(token));
    return a.length === b.length && timingSafeEqual(a, b);
  }
}

/** Shares the account row for the rest of the transaction, and refuses an account that is closed and a session that has ended (T-2009). */
export async function requireStanding(tx: IdentityRepository, p: Pick<Principal, 'partyId' | 'sessionId'>): Promise<void> {
  const user = await tx.shareUser(p.partyId);
  const session = await tx.findSession(p.sessionId);
  if (!user || user.status === 'closed' || !session || session.revokedAt) throw new DomainError('UNAUTHENTICATED', 'Session ended');
}

/** Guard for money handlers. Reads X-Step-Up; throws STEP_UP_REQUIRED (401) so the client runs the ceremony. */
export async function requireStepUp(stepUp: StepUpService, req: HttpRequest): Promise<void> {
  if (!req.principal) throw new DomainError('UNAUTHENTICATED', 'Sign in required');
  if (!(await stepUp.isFresh(req.principal, req.headers['x-step-up'], req.now))) {
    throw new DomainError('STEP_UP_REQUIRED', 'Confirm with your passkey to continue', { stepUpPath: '/auth/step-up' });
  }
}
