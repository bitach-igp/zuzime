// Staff enrolment with an invite and staff sessions (T-1508, ADR-020 sections 1, 3, 5, 6): founding, invite and re-enrolment codes,
// the two-admin window, and 8 h absolute / 30 min idle revocable sessions. No HTTP, rate limit, sign-in or step-up here (T-1509, T-1485).
import { randomBytes } from 'node:crypto';
import { DomainError } from '@zuz/domain';
import type { Clock, PasskeyRegistrationOptions, PasskeyRegistrationResponse } from '@zuz/ports';
import type { AuditService } from '../audit/service.ts';
import { sha256Url } from '../crypto/hash.ts';
import type { StaffAuthPort } from '../registry.ts';
import { inviteHash, inviteNotValid } from './staff-invites.ts';
import type { StaffRepository } from './staff-repository.ts';

const MIN_MS = 60_000;
export const STAFF_SESSION_ABSOLUTE_MS = 8 * 60 * MIN_MS;
export const STAFF_SESSION_IDLE_MS = 30 * MIN_MS;
const TOUCH_AFTER_MS = 60_000;
const CEREMONY_TTL_MS = 60_000;
/** The simulator behind the staff port is a full AuthPort; this service reaches only the passkey registration leg, never OTP. */
export type StaffRegistrationLeg = Pick<StaffAuthPort, 'registrationOptions' | 'verifyRegistration'>;

export interface StaffSession {
  sessionId: string;
  staffId: string;
  displayName: string;
  roles: string[];
  expiresAt: string;
}
export interface EnrolResult {
  options?: PasskeyRegistrationOptions;
  sessionSecret?: string;
  session?: StaffSession;
}

const sessionInvalid = (): DomainError => new DomainError('UNAUTHENTICATED', 'Staff session not valid');

export class StaffAuthService {
  private readonly repo: StaffRepository;
  private readonly port: StaffRegistrationLeg;
  private readonly audit: AuditService;
  private readonly clock: Clock;
  constructor(deps: { repo: StaffRepository; port: StaffRegistrationLeg; audit: AuditService; clock: Clock }) {
    this.repo = deps.repo;
    this.port = deps.port;
    this.audit = deps.audit;
    this.clock = deps.clock;
  }

  async enrol(input: { code: string; response?: PasskeyRegistrationResponse }): Promise<EnrolResult> {
    const now = this.clock.now();
    const hash = inviteHash(input.code); // a malformed code is the same refusal as a dead one
    if (!input.response) {
      const invite = await this.repo.findLiveInvite(hash, now);
      if (!invite) throw inviteNotValid();
      const options = await this.port.registrationOptions({ id: invite.staffId, name: invite.displayName });
      await this.repo.saveCeremony({ key: hash, staffId: invite.staffId, options, now, staleBefore: new Date(now.getTime() - CEREMONY_TTL_MS) });
      return { options };
    }
    const pending = await this.repo.takeCeremony(hash, now);
    if (!pending || now.getTime() - pending.issuedAt.getTime() > CEREMONY_TTL_MS) throw inviteNotValid();
    let cred;
    try {
      cred = await this.port.verifyRegistration(pending.options as PasskeyRegistrationOptions, input.response);
    } catch {
      throw new DomainError('UNAUTHENTICATED', 'Passkey registration could not be verified');
    }
    const done = await this.repo.transaction(async (tx) => {
      // Every enrolment queues on one lock before any invite row is locked, so two of them cannot deadlock on the revocation below,
      // and "this enrolment makes the second admin active" is decided on a count nobody else is changing.
      await tx.lockFounding();
      const adminsBefore = await tx.activeAdminCount();
      const invite = await tx.findLiveInvite(hash, now, true);
      if (!invite || invite.staffId !== pending.staffId) throw inviteNotValid();
      if (invite.kind === 'founding' && adminsBefore >= 2) {
        await this.audit.record({ actorId: invite.staffId, actorRole: 'zuz_staff', action: 'zuz_staff.founding_refused', subject: invite.staffId, reason: 'Founding invite refused: two admins are already active' }, now, tx.db);
        return undefined;
      }
      if (invite.kind === 'reenrolment') {
        await tx.retirePasskeys(invite.staffId, now);
        await tx.revokeSessions(invite.staffId, 'reenrolment', now);
      }
      await tx.addPasskey({ credentialId: cred.credentialId, staffId: invite.staffId, publicKey: cred.publicKey, counter: cred.counter, now });
      // Only from the state the kind needs: a suspension or removal after the invite was issued is not undone by it (the throw rolls back).
      if (!(await tx.claimAccount(invite.staffId, invite.kind === 'reenrolment' ? 'active' : 'invited', now))) throw inviteNotValid();
      await tx.consumeInvite(invite.id, now);
      const entry = { actorId: invite.staffId, actorRole: 'zuz_staff', subject: invite.staffId };
      const issued = await this.createSessionOn(tx, invite.staffId, now);
      await this.audit.record({ ...entry, action: 'zuz_staff.enrolled', reason: `Enrolled a passkey with a ${invite.kind} invite`, payload: { kind: invite.kind } }, now, tx.db);
      if (adminsBefore < 2 && (await tx.activeAdminCount()) >= 2) {
        const revoked = await tx.revokeFoundingInvites(now);
        await this.audit.record({ ...entry, action: 'zuz_staff.founding_closed', reason: 'The second admin is active; the other founding codes are revoked', payload: { revoked } }, now, tx.db);
      }
      return issued;
    });
    if (!done) throw new DomainError('FORBIDDEN', 'The founding window is closed');
    return { sessionSecret: done.sessionSecret, session: done.session };
  }

  createSession(staffId: string, now: Date): Promise<{ sessionSecret: string; session: StaffSession }> {
    return this.createSessionOn(this.repo, staffId, now);
  }

  private async createSessionOn(repo: StaffRepository, staffId: string, now: Date) {
    const sessionSecret = `zss_${randomBytes(32).toString('base64url')}`;
    const expiresAt = new Date(now.getTime() + STAFF_SESSION_ABSOLUTE_MS);
    const sessionId = await repo.insertSession({ staffId, secretHash: sha256Url(sessionSecret), now, expiresAt });
    const account = await repo.findSession(sha256Url(sessionSecret));
    return { sessionSecret, session: { sessionId, staffId, displayName: account!.displayName, roles: await repo.liveRoles(staffId), expiresAt: expiresAt.toISOString() } };
  }

  /** The live session behind a secret, or one `UNAUTHENTICATED`; moves `last_seen_at` when it is more than 60 s old. */
  async resolveSession(secret: string, now: Date): Promise<StaffSession> {
    const s = await this.repo.findSession(sha256Url(secret));
    if (!s || s.revokedAt || s.status !== 'active' || now >= s.expiresAt || now.getTime() - s.lastSeenAt.getTime() >= STAFF_SESSION_IDLE_MS) throw sessionInvalid();
    if (now.getTime() - s.lastSeenAt.getTime() > TOUCH_AFTER_MS) await this.repo.touchSession(s.sessionId, now);
    return { sessionId: s.sessionId, staffId: s.staffId, displayName: s.displayName, roles: await this.repo.liveRoles(s.staffId), expiresAt: s.expiresAt.toISOString() };
  }

  async revokeSessions(staffId: string, reason: 'suspended' | 'removed' | 'reenrolment', now: Date, actorId: string = staffId): Promise<number> {
    return this.repo.transaction(async (tx) => {
      const count = await tx.revokeSessions(staffId, reason, now);
      await this.audit.record({ actorId, actorRole: 'zuz_staff', action: 'zuz_staff.session_revoked', subject: staffId, reason: `Sessions revoked: ${reason}`, payload: { reason, count } }, now, tx.db);
      return count;
    });
  }

  async signOut(sessionId: string): Promise<void> {
    const now = this.clock.now();
    await this.repo.transaction(async (tx) => {
      const staffId = await tx.signOut(sessionId, now);
      if (staffId) await this.audit.record({ actorId: staffId, actorRole: 'zuz_staff', action: 'zuz_staff.signed_out', subject: staffId, reason: 'Signed out' }, now, tx.db);
    });
  }
}
