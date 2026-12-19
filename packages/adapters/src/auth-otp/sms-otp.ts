// The SMS one-time-code leg of the auth port (T-1692, REQ-AUTH-001): `startOtp` and `verifyOtp` over the notify port's `sms` channel
// (End User Messaging, `eum-sms`). It composes with a passkey leg in `CompositeAuthPort`.
//
// A code is six digits drawn with `crypto.randomInt`. Only a keyed hash of it, under its challenge id, is stored (`hash`, the API passes
// the PII index key's HMAC), with an expiry of five minutes and five attempts; the code goes out once, in a fixed template whose only
// variable is the code. `verifyOtp` spends an attempt before it looks at the code (the store makes that atomic across instances),
// compares the two 32-byte hashes in constant time, and closes the challenge on the right code, on the last wrong one, on expiry and when
// the SMS could not be sent, so a challenge is never usable after any of them. Nothing is logged here, and no error message carries the
// phone number, the code or a vendor's text (a vendor message can carry the number).
//
// Cost guards, checked before anything is sent (an SMS to a premium or far-away number is paid fraud): the destination must be E.164 and
// start with one of `allowedPrefixes`; one phone gets at most `phoneDailyCap` codes in 24 hours; the leg as a whole at most `hourlyCeiling`
// in an hour. A malformed destination answers `OTP_DESTINATION_INVALID` and a well-formed one outside the list `OTP_DESTINATION_UNSUPPORTED`
// (T-1700; each one fixed text that names no prefix and no list); a phone over its daily cap answers `OTP_REFUSED` (the API shows it as a
// rate limit, never saying which rule fired); the ceiling answers `OTP_SATURATED` and calls `onCeilingRefused` once, so saturation is seen. The cap is reserved first: the challenge is inserted, THEN the rows are counted (own row included)
// and a start over a cap removes its row and sends nothing, so parallel starts can never admit more than the cap (they may all be
// refused at the boundary). A send that fails keeps its row, so failed sends count. The per-phone 10-minute and per-address limits are
// the API's (`OtpService`, the auth handlers).
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { AUTH_OTP_TEMPLATE, AuthError, type Clock, type NotifyPort, type OtpChallengeStore, type OtpStart, type OtpVerify } from '@zuz/ports';

export const OTP_TTL_MS = 5 * 60_000;
export const OTP_ATTEMPTS = 5;
const E164 = /^\+[1-9]\d{6,14}$/;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const REFUSED = 'The code could not be issued';
const NOT_SENT = 'The code could not be sent';

export interface SmsOtpLegOptions {
  sms: NotifyPort;
  store: OtpChallengeStore;
  clock: Clock;
  /** A keyed one-way hash of a code under its challenge id: 32 bytes. Never a plain digest: six digits fall to a table in seconds. */
  hash(otpId: string, code: string): Uint8Array;
  /** Country calling codes with their plus (`+972`): a destination must start with one. No default. */
  allowedPrefixes: readonly string[];
  /** Codes one phone may be issued in 24 hours, failed sends included. */
  phoneDailyCap: number;
  /** Codes the leg may issue in an hour, for everyone. */
  hourlyCeiling: number;
  /** Called once for every start the hourly ceiling refuses (a counter in the API). It carries nothing, and whatever it does or throws cannot change the answer. */
  onCeilingRefused?: () => void;
}

export class SmsOtpLeg {
  private readonly o: SmsOtpLegOptions;
  constructor(options: SmsOtpLegOptions) {
    this.o = options;
  }

  async startOtp(phoneE164: string, locale: 'en' | 'he' = 'en'): Promise<OtpStart> {
    // A malformed number and a number of a country the leg does not serve are different answers (T-1700); neither text names a prefix or the list.
    if (!E164.test(phoneE164)) throw new AuthError('OTP_DESTINATION_INVALID', 'The phone number is not valid');
    if (!this.o.allowedPrefixes.some((p) => phoneE164.startsWith(p))) throw new AuthError('OTP_DESTINATION_UNSUPPORTED', 'The phone number is not supported');
    const now = this.o.clock.now();
    const otpId = `otp_${randomBytes(18).toString('base64url')}`;
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const expiresAt = new Date(now.getTime() + OTP_TTL_MS);
    await this.o.store.create({ otpId, phone: phoneE164, codeHash: this.o.hash(otpId, code), expiresAt, attemptsLeft: OTP_ATTEMPTS, createdAt: now });
    const refuse = async (error: AuthError): Promise<never> => {
      await this.o.store.remove(otpId).catch(() => undefined);
      throw error;
    };
    if ((await this.o.store.countSince(new Date(now.getTime() - DAY_MS), phoneE164)) > this.o.phoneDailyCap) await refuse(new AuthError('OTP_REFUSED', REFUSED));
    if ((await this.o.store.countSince(new Date(now.getTime() - HOUR_MS))) > this.o.hourlyCeiling) {
      try {
        this.o.onCeilingRefused?.();
      } catch {
        // A signal that cannot be raised never changes the answer.
      }
      await refuse(new AuthError('OTP_SATURATED', NOT_SENT));
    }
    try {
      const d = await this.o.sms.send({ channel: 'sms', to: phoneE164, template: AUTH_OTP_TEMPLATE, locale, data: { code }, category: 'security' }, `auth-otp:${otpId}`);
      if (d.status === 'failed') throw new Error('delivery failed');
    } catch {
      // Whatever the outcome was (even a send whose answer was lost), no code of this challenge may be used: the member asks again.
      await this.o.store.close(otpId).catch(() => undefined);
      throw new AuthError('PROVIDER_UNAVAILABLE', NOT_SENT);
    }
    return { otpId, expiresAt: expiresAt.toISOString(), attemptsAllowed: OTP_ATTEMPTS };
  }

  async verifyOtp(otpId: string, code: string): Promise<OtpVerify> {
    const c = await this.o.store.attempt(otpId);
    if (!c) throw new AuthError('OTP_UNKNOWN', 'Unknown or closed code');
    if (this.o.clock.now() > c.expiresAt) {
      await this.o.store.close(otpId);
      throw new AuthError('OTP_EXPIRED', 'Code expired');
    }
    const given = Buffer.from(this.o.hash(otpId, code));
    const stored = Buffer.from(c.codeHash);
    if (given.length !== stored.length || !timingSafeEqual(given, stored)) {
      if (c.attemptsLeft > 0) return { verified: false, attemptsLeft: c.attemptsLeft };
      await this.o.store.close(otpId);
      throw new AuthError('OTP_ATTEMPTS_EXHAUSTED', 'No attempts left');
    }
    // Single use: of two requests with the right code, the store lets exactly one close the challenge.
    if (!(await this.o.store.close(otpId))) throw new AuthError('OTP_UNKNOWN', 'Unknown or closed code');
    return { verified: true, attemptsLeft: c.attemptsLeft, otpSessionToken: `otps_${otpId}_${c.phone}` };
  }
}
