// Staff enrolment with an invite and staff sessions (T-1508, ADR-020 sections 1, 3, 5, 6): founding, invite and re-enrolment codes,
// the two-admin window, and 8 h absolute / 30 min idle revocable sessions (T-1508); passkey sign-in with a discoverable credential, the
// repeated-failure alert and the per-address ceremony and invite-code limits (T-1509). No HTTP here (T-1485); step-up is staff-step-up.ts.
import { randomBytes } from 'node:crypto';
import { DomainError, guarded, type Metrics } from '@zuz/domain';
import { passkeyCredentialId, type Clock, type NotifyPort, type PasskeyAuthenticationOptions, type PasskeyAuthenticationResponse, type PasskeyRegistrationOptions, type PasskeyRegistrationResponse } from '@zuz/ports';
import type { AuditService } from '../audit/service.ts';
import type { CeremonyRateLimiter } from '../auth/rate-limit.ts';
import { clientIp } from '../client-ip.ts';
import { sha256Url } from '../crypto/hash.ts';
import type { HttpRequest } from '../http.ts';
import type { StaffAuthPort } from '../registry.ts';
import { inviteHash, inviteNotValid } from './staff-invites.ts';
import type { LiveInvite, StaffRepository } from './staff-repository.ts';

const MIN_MS = 60_000;
export const STAFF_SESSION_ABSOLUTE_MS = 8 * 60 * MIN_MS;
export const STAFF_SESSION_IDLE_MS = 30 * MIN_MS;
/** `last_seen_at` moves only when it is more than this old (T-1508), so a busy console does not write on every request. */
export const TOUCH_AFTER_MS = 60_000;
const CEREMONY_TTL_MS = 60_000;
export const INVITE_FAILURES_PER_MINUTE = 5;
export const SIGN_IN_ALERT_AFTER = 5;
const INVITE_LIMIT_DETAIL = 'Too many invite code attempts; try again in a minute';
const INVITE_BUCKET = 'identity.auth_rate_bucket.staff_invite';
const ATTEMPT_ID = /^.{8,128}$/s;
/** The simulator behind the staff port is a full AuthPort; this service reaches only its passkey legs (registration, authentication), never OTP. */
export type StaffPasskeyLeg = Pick<StaffAuthPort, 'registrationOptions' | 'verifyRegistration' | 'authenticationOptions' | 'verifyAuthentication'>;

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

export interface SignInResult {
  options?: PasskeyAuthenticationOptions;
  sessionSecret?: string;
  session?: StaffSession;
}
/** One body for every sign-in refusal that could be an oracle: unknown, revoked, suspended, replayed, expired. */
const signInFailed = (): DomainError => new DomainError('UNAUTHENTICATED', 'Sign-in failed');
class LiveCode extends Error {
  readonly invite: LiveInvite;
  constructor(invite: LiveInvite) {
    super('live code');
    this.invite = invite;
  }
}
const sessionInvalid = (): DomainError => new DomainError('UNAUTHENTICATED', 'Staff session not valid');

export class StaffAuthService {
  private readonly repo: StaffRepository;
  private readonly port: StaffPasskeyLeg;
  private readonly audit: AuditService;
  private readonly clock: Clock;
  private readonly limiter: CeremonyRateLimiter;
  private readonly notify: NotifyPort | undefined;
  private readonly alertTo: string | undefined;
  private readonly metrics: Metrics | undefined;
  /** `limiter` is required: the staff-bucket limiter (its own `bucketContext`), so a missed wiring cannot switch the limits off. `notify` and `alertTo` send the repeated-failure alert, and with either unset the audit row stands alone (T-1118). `metrics` puts `zuz_staff.sign_in_failures` at the fifth failure, mail or not (T-1627; best effort). */
  constructor(deps: { repo: StaffRepository; port: StaffPasskeyLeg; audit: AuditService; clock: Clock; limiter: CeremonyRateLimiter; notify?: NotifyPort; alertTo?: string | undefined; metrics?: Metrics }) {
    this.limiter = deps.limiter;
    this.notify = deps.notify;
    this.alertTo = deps.alertTo;
    this.metrics = deps.metrics ? guarded(deps.metrics) : undefined;
    this.repo = deps.repo;
    this.port = deps.port;
    this.audit = deps.audit;
    this.clock = deps.clock;
  }

  /** `req` carries the address the console forwarded; without one nothing is counted (T-1231). */
  async enrol(input: { code: string; response?: PasskeyRegistrationResponse; req?: HttpRequest }): Promise<EnrolResult> {
    const now = this.clock.now();
    if (input.req) await this.limiter.check(input.req);
    if (!input.response) {
      const invite = await this.checkCode(input.code, input.req, now);
      const options = await this.port.registrationOptions({ id: invite.staffId, name: invite.displayName });
      await this.repo.saveCeremony({ kind: 'staff_registration', key: inviteHash(input.code), staffId: invite.staffId, options, now, staleBefore: new Date(now.getTime() - CEREMONY_TTL_MS) });
      return { options };
    }
    // Every verify call with an address spends one of its 5 a minute, and is refused with 429 when over, before any ceremony is looked up: a
    // correct code is no different from a wrong one once the budget is gone, so 429 reveals nothing. A real enrolment spends 1 here.
    const address = input.req ? clientIp(input.req) : undefined;
    if (address !== undefined) await this.repo.transaction((tx) => this.limiter.checkKey(address, INVITE_BUCKET, now, INVITE_LIMIT_DETAIL, tx.db, INVITE_FAILURES_PER_MINUTE));
    const hash = inviteHash(input.code); // a malformed code is the same refusal as a dead one
    const pending = await this.repo.takeCeremony('staff_registration', hash, now);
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
      // Only from the state the kind needs: a suspension or removal after the invite was issued is not undone by it (the throw rolls back).
      if (!(await tx.claimAccount(invite.staffId, invite.kind === 'reenrolment' ? 'active' : 'invited', now))) throw inviteNotValid();
      if (invite.kind === 'reenrolment') {
        await tx.retirePasskeys(invite.staffId, now);
        await tx.revokeSessions(invite.staffId, 'reenrolment', now);
      }
      await tx.addPasskey({ credentialId: cred.credentialId, staffId: invite.staffId, publicKey: cred.publicKey, counter: cred.counter, now });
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

  /**
   * The live invite for a code, or one `inviteNotValid`. With an address the check runs in a transaction that first counts a hit against
   * 5 a minute for that address: a dead or malformed code commits the hit, a live one rolls it back, so only failures spend the budget and
   * the sixth call is 429 even with a valid code.
   */
  private async checkCode(code: string, req: HttpRequest | undefined, now: Date): Promise<LiveInvite> {
    const address = req ? clientIp(req) : undefined;
    const live = (tx: StaffRepository): Promise<LiveInvite | undefined> => {
      try {
        return tx.findLiveInvite(inviteHash(code), now);
      } catch {
        return Promise.resolve(undefined); // malformed: the same refusal, and it counts
      }
    };
    if (address === undefined) {
      const invite = await live(this.repo);
      if (!invite) throw inviteNotValid();
      return invite;
    }
    try {
      await this.repo.transaction(async (tx) => {
        await this.limiter.checkKey(address, INVITE_BUCKET, now, INVITE_LIMIT_DETAIL, tx.db, INVITE_FAILURES_PER_MINUTE);
        const invite = await live(tx);
        if (invite) throw new LiveCode(invite); // rolls the hit back
      });
    } catch (e) {
      if (e instanceof LiveCode) return e.invite;
      throw e;
    }
    throw inviteNotValid();
  }

  /** Discoverable-credential sign-in: no `response` answers options (empty allow-list); a `response` answers a session. */
  async signIn(input: { attemptId: string; response?: PasskeyAuthenticationResponse; req?: HttpRequest }): Promise<SignInResult> {
    if (input.req) await this.limiter.check(input.req);
    if (!ATTEMPT_ID.test(input.attemptId)) throw new DomainError('VALIDATION_FAILED', 'attemptId must be 8 to 128 characters');
    const now = this.clock.now();
    if (!input.response) {
      const options = await this.port.authenticationOptions([]);
      await this.repo.saveCeremony({ kind: 'staff_authentication', key: input.attemptId, staffId: '', options, now, staleBefore: new Date(now.getTime() - CEREMONY_TTL_MS) });
      return { options };
    }
    const pending = await this.repo.takeCeremony('staff_authentication', input.attemptId, now);
    if (!pending || now.getTime() - pending.issuedAt.getTime() > CEREMONY_TTL_MS) throw signInFailed();
    const credentialId = passkeyCredentialId(input.response);
    const stored = credentialId === undefined ? undefined : await this.repo.findPasskey(credentialId);
    if (!stored || stored.revoked || stored.status !== 'active') throw signInFailed();
    let result;
    try {
      result = await this.port.verifyAuthentication(pending.options as PasskeyAuthenticationOptions, input.response, stored);
    } catch {
      result = undefined;
    }
    if (!result?.verified) return this.refuse(stored.staffId, stored.displayName, now);
    const newCounter = result.newCounter;
    // Lock order: the account row first, then the passkey row, then the session. Status and the counter are decided under that lock.
    const done = await this.repo.transaction(async (tx) => {
      if ((await tx.lockAccount(stored.staffId)) !== 'active') return 'refused' as const;
      if (!(await tx.bumpPasskeyCounter(stored.credentialId, newCounter, now))) return 'replay' as const;
      await tx.resetFailures(stored.staffId);
      const issued = await this.createSessionOn(tx, stored.staffId, now);
      await this.audit.record({ actorId: stored.staffId, actorRole: 'zuz_staff', action: 'zuz_staff.signed_in', subject: stored.staffId, reason: 'Signed in with a passkey' }, now, tx.db);
      return issued;
    });
    if (done === 'refused') throw signInFailed();
    if (done === 'replay') return this.refuse(stored.staffId, stored.displayName, now);
    return { sessionSecret: done.sessionSecret, session: done.session };
  }

  /** A verification failure for a known account: count it, alert on the fifth in a row (no lockout), and answer the one refusal. */
  private async refuse(staffId: string, displayName: string, now: Date): Promise<never> {
    const entry = await this.repo.transaction(async (tx) => {
      if ((await tx.lockAccount(staffId)) !== 'active') return undefined;
      if ((await tx.recordFailure(staffId)) !== SIGN_IN_ALERT_AFTER) return undefined;
      return this.audit.record({ actorId: staffId, actorRole: 'zuz_staff', action: 'zuz_staff.sign_in_failures', subject: staffId, reason: 'Five failed assertions in a row', payload: { failures: SIGN_IN_ALERT_AFTER } }, now, tx.db);
    });
    // The page (T-1627): one count, no dimension, exactly where the audit row was written, before and apart from the mail. It never changes the refusal.
    if (entry) this.metrics?.put({ 'zuz_staff.sign_in_failures': 1 });
    if (entry && this.notify && this.alertTo) {
      // The staff id and display name only, never an address. A mail outage must not change the refusal; the audit row has already stood.
      await this.notify.send({ channel: 'email', to: this.alertTo, template: 'zuz_staff.sign_in_failures', locale: 'en', data: { staffId, displayName }, category: 'service' }, `zuz_staff.sign_in_failures:${entry.id}`).catch(() => console.warn(JSON.stringify({ level: 'warn', event: 'zuz_staff.sign_in_failures.alert_not_sent' })));
    }
    throw signInFailed();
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
