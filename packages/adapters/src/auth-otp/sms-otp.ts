// The SMS one-time-code leg of the auth port (T-1692, REQ-AUTH-001): `startOtp` and `verifyOtp` over the notify port's `sms` channel
// (End User Messaging, `eum-sms`). It composes with a passkey leg in `CompositeAuthPort`.
//
// A code is six digits drawn with `crypto.randomInt`. Only a keyed hash of it, under its challenge id, is stored (`hash`, the API passes
// the PII index key's HMAC), with an expiry of five minutes and five attempts; the code goes out once, in a fixed template whose only
// variable is the code. `verifyOtp` spends an attempt before it looks at the code (the store makes that atomic across instances),
// compares the two 32-byte hashes in constant time, and closes the challenge on the right code, on the last wrong one, on expiry and when
// the SMS could not be sent, so a challenge is never usable after any of them. Nothing is logged here, and no error message carries the
// phone number, the code or a vendor's text (a vendor message can carry the number). The per-phone and per-address start limits are the
// API's (`OtpService`, the auth handlers); this leg only owns the code.
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { AUTH_OTP_TEMPLATE, AuthError, type Clock, type NotifyPort, type OtpChallengeStore, type OtpStart, type OtpVerify } from '@zuz/ports';

export const OTP_TTL_MS = 5 * 60_000;
export const OTP_ATTEMPTS = 5;
const E164 = /^\+[1-9]\d{6,14}$/;

export interface SmsOtpLegOptions {
  sms: NotifyPort;
  store: OtpChallengeStore;
  clock: Clock;
  /** A keyed one-way hash of a code under its challenge id: 32 bytes. Never a plain digest: six digits fall to a table in seconds. */
  hash(otpId: string, code: string): Uint8Array;
}

export class SmsOtpLeg {
  private readonly o: SmsOtpLegOptions;
  constructor(options: SmsOtpLegOptions) {
    this.o = options;
  }

  async startOtp(phoneE164: string, locale: 'en' | 'he' = 'en'): Promise<OtpStart> {
    if (!E164.test(phoneE164)) throw new AuthError('OTP_UNKNOWN', 'Phone must be E.164');
    const now = this.o.clock.now();
    const otpId = `otp_${randomBytes(18).toString('base64url')}`;
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const expiresAt = new Date(now.getTime() + OTP_TTL_MS);
    await this.o.store.create({ otpId, phone: phoneE164, codeHash: this.o.hash(otpId, code), expiresAt, attemptsLeft: OTP_ATTEMPTS, createdAt: now });
    try {
      const d = await this.o.sms.send({ channel: 'sms', to: phoneE164, template: AUTH_OTP_TEMPLATE, locale, data: { code }, category: 'security' }, `auth-otp:${otpId}`);
      if (d.status === 'failed') throw new Error('delivery failed');
    } catch {
      // Whatever the outcome was (even a send whose answer was lost), no code of this challenge may be used: the member asks again.
      await this.o.store.close(otpId).catch(() => undefined);
      throw new AuthError('PROVIDER_UNAVAILABLE', 'The code could not be sent');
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
