// OTP start/verify (T-0110, REQ-AUTH-001; recovery entry for REQ-AUTH-003). The code itself lives
// only inside the AuthPort provider; this service never sees or logs it. A verified OTP becomes a
// short-lived otp-session token bound to the phone and the purpose it was verified for.
import { randomBytes } from 'node:crypto';
import { DomainError } from '@zuz/domain';
import { AuthError, type AuthPort, type Clock } from '@zuz/ports';
import type { IdentityRepository, OtpSession } from './repository.ts';

const E164 = /^\+[1-9]\d{6,14}$/;
const OTP_SESSION_TTL_MS = 10 * 60_000;
const STARTS_PER_WINDOW = 3;
const START_WINDOW_MS = 10 * 60_000;
/** The one answer for the phone's own limit and the leg's daily cap: it never says which rule fired. */
const REFUSED_DETAIL = 'Too many codes requested; try again in a few minutes';

/** The leg's answers that mean "no code was issued and none was tried": the start is not counted. A failed send (PROVIDER_UNAVAILABLE) is not one of them. */
const REFUSALS: ReadonlySet<string> = new Set(['OTP_REFUSED', 'OTP_DESTINATION_INVALID', 'OTP_DESTINATION_UNSUPPORTED', 'OTP_SATURATED']);

export type OtpPurpose = 'register' | 'recovery';

export class OtpService {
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

  async start(input: { phone: string; locale: 'en' | 'he' }): Promise<{ otpId: string; expiresAt: string; attemptsAllowed: number }> {
    if (!E164.test(input.phone)) throw new DomainError('VALIDATION_FAILED', 'Phone must be E.164');
    const now = this.clock.now();
    const since = new Date(now.getTime() - START_WINDOW_MS).toISOString();
    // Reserved before anything is sent (T-1692): record the start, then count with it included, so parallel starts cannot all pass a count taken
    // before any was recorded. A start that was sent, or whose send failed, stays counted. A start that is refused (here, or by the leg: an
    // unsupported or malformed destination, a daily cap, the hourly ceiling) takes its own row back (T-1700), so the refusals of a member who
    // keeps tapping "resend" never push the end of their own throttle further away. If the row cannot be taken back it stays counted.
    const startId = await this.repo.recordOtpStart({ otpId: 'reserved', phone: input.phone, startedAt: now.toISOString() });
    const release = async (): Promise<void> => {
      await this.repo.removeOtpStart(startId).catch(() => undefined);
    };
    if ((await this.repo.countOtpStarts(input.phone, since)) > STARTS_PER_WINDOW) {
      await release();
      throw new DomainError('RATE_LIMITED', REFUSED_DETAIL);
    }
    let started;
    try {
      started = await this.port.startOtp(input.phone, input.locale);
    } catch (e) {
      if (e instanceof AuthError && REFUSALS.has(e.code)) await release();
      throw mapAuthError(e);
    }
    return started;
  }

  async verify(input: { otpId: string; code: string; purpose: OtpPurpose }): Promise<{ verified: boolean; attemptsLeft: number; otpSessionToken?: string }> {
    if (!/^\d{6}$/.test(input.code)) throw new DomainError('VALIDATION_FAILED', 'Code is six digits');
    let result;
    try {
      result = await this.port.verifyOtp(input.otpId, input.code);
    } catch (e) {
      throw mapAuthError(e);
    }
    if (!result.verified) return { verified: false, attemptsLeft: result.attemptsLeft };
    const phone = await this.phoneFor(result.otpSessionToken ?? '', input.otpId);
    const token = `otps_${randomBytes(24).toString('base64url')}`;
    await this.repo.saveOtpSession({ token, phone, purpose: input.purpose, expiresAt: new Date(this.clock.now().getTime() + OTP_SESSION_TTL_MS).toISOString() });
    return { verified: true, attemptsLeft: result.attemptsLeft, otpSessionToken: token };
  }

  /**
   * Single use. Throws UNAUTHENTICATED when unknown, used, expired or for another purpose. `on` is the repository to take it through:
   * a transaction's (T-1238, sign-up), so a sign-up that fails before its commit leaves the session unspent; this service's own by default.
   */
  async consumeSession(token: string, purpose: OtpPurpose, on: Pick<IdentityRepository, 'takeOtpSession'> = this.repo): Promise<{ phone: string }> {
    return this.usable(await on.takeOtpSession(token), purpose);
  }

  /** The same checks without taking the session (T-1884, recovery's first step and the check before verification). */
  async readSession(token: string, purpose: OtpPurpose): Promise<{ phone: string }> {
    return this.usable(await this.repo.findOtpSession(token), purpose);
  }

  private usable(s: OtpSession | undefined, purpose: OtpPurpose): { phone: string } {
    if (!s || s.purpose !== purpose || Date.parse(s.expiresAt) <= this.clock.now().getTime()) {
      throw new DomainError('UNAUTHENTICATED', 'Phone verification missing, used or expired');
    }
    return { phone: s.phone };
  }

  /** The provider proves which phone was verified; the simulator encodes it in its token, Twilio Verify returns it. */
  private async phoneFor(providerToken: string, otpId: string): Promise<string> {
    const m = /(\+[1-9]\d{6,14})$/.exec(providerToken);
    if (m) return m[1]!;
    throw new DomainError('UNAUTHENTICATED', `Provider did not confirm the phone for ${otpId}`);
  }
}

function mapAuthError(e: unknown): Error {
  if (e instanceof AuthError) {
    switch (e.code) {
      case 'PROVIDER_UNAVAILABLE':
      case 'OTP_SATURATED':
        return new DomainError('PROVIDER_UNAVAILABLE', 'SMS provider unavailable');
      case 'OTP_DESTINATION_INVALID':
        return new DomainError('VALIDATION_FAILED', 'Phone must be E.164');
      case 'OTP_DESTINATION_UNSUPPORTED':
        // Its own answer, so the member can try another number; one fixed text that names no country, prefix or list (T-1700).
        return new DomainError('VALIDATION_FAILED', 'Phone number not supported', { field: 'phone', reason: 'phone_unsupported' });
      case 'OTP_REFUSED':
        return new DomainError('RATE_LIMITED', REFUSED_DETAIL);
      case 'OTP_ATTEMPTS_EXHAUSTED':
        return new DomainError('RATE_LIMITED', 'Too many wrong codes; request a new one');
      case 'OTP_EXPIRED':
      case 'OTP_UNKNOWN':
        return new DomainError('UNAUTHENTICATED', 'Code expired or unknown; request a new one');
      default:
        return new DomainError('UNAUTHENTICATED', 'Verification failed');
    }
  }
  return e as Error;
}
