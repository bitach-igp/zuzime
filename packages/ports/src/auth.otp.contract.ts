// OtpChallengeStore contract (T-1692, REQ-AUTH-001): what any store behind the SMS one-time-code leg must do. Run on the in-memory
// store here and on the Postgres one in `apps/api`.
import { describe, expect, it } from 'vitest';
import type { OtpChallengeStore } from './auth.otp.ts';

const T0 = new Date('2026-12-19T10:00:00.000Z');
const challenge = (otpId: string, attemptsLeft = 5) => ({ otpId, phone: '+972501234567', codeHash: new Uint8Array(32).fill(7), expiresAt: new Date(T0.getTime() + 300_000), attemptsLeft, createdAt: T0 });

export function otpChallengeStoreContract(name: string, make: () => Promise<OtpChallengeStore> | OtpChallengeStore): void {
  describe(`OtpChallengeStore contract: ${name}`, () => {
    it('spends one attempt per read and hands back the phone, the hash and the expiry', async () => {
      const store = await make();
      await store.create(challenge('otp_a'));
      const first = await store.attempt('otp_a');
      expect(first).toMatchObject({ phone: '+972501234567', attemptsLeft: 4, expiresAt: new Date(T0.getTime() + 300_000) });
      expect(Buffer.from(first!.codeHash).equals(Buffer.alloc(32, 7))).toBe(true);
      expect((await store.attempt('otp_a'))?.attemptsLeft).toBe(3);
    });

    it('knows nothing of an unknown id and gives no attempt past the cap', async () => {
      const store = await make();
      expect(await store.attempt('otp_missing')).toBeUndefined();
      await store.create(challenge('otp_b', 2));
      expect((await store.attempt('otp_b'))?.attemptsLeft).toBe(1);
      expect((await store.attempt('otp_b'))?.attemptsLeft).toBe(0);
      expect(await store.attempt('otp_b')).toBeUndefined();
    });

    it('concurrent reads never spend more attempts than were left', async () => {
      const store = await make();
      await store.create(challenge('otp_c'));
      const got = await Promise.all(Array.from({ length: 9 }, () => store.attempt('otp_c')));
      expect(got.filter((g) => g !== undefined)).toHaveLength(5);
    });

    it('closes once: one caller wins, a closed challenge gives no attempt', async () => {
      const store = await make();
      await store.create(challenge('otp_d'));
      const closed = await Promise.all([store.close('otp_d'), store.close('otp_d')]);
      expect(closed.filter(Boolean)).toHaveLength(1);
      expect(await store.attempt('otp_d')).toBeUndefined();
      expect(await store.close('otp_missing')).toBe(false);
    });
  });
}
