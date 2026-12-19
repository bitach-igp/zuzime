// T-1692 (REQ-AUTH-001): the Postgres store behind the SMS one-time-code leg, against the shared store contract on a real schema, and what only
// Postgres has to prove: the phone is sealed, only a hash of the code is kept, and old challenges are swept.
import { randomBytes } from 'node:crypto';
import { Secret } from '@zuz/domain';
import { otpChallengeStoreContract } from '@zuz/ports/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPiiCipher } from '../crypto/pii.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresOtpChallengeStore } from './otp-challenge-store.ts';

let db: TestDatabase;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.close();
});

otpChallengeStoreContract('Postgres', () => new PostgresOtpChallengeStore(db, pii));

describe('PostgresOtpChallengeStore at rest (T-1692)', () => {
  const T0 = new Date('2026-12-19T10:00:00.000Z');
  const row = (otpId: string, at = T0) => ({ otpId, phone: '+972541112233', codeHash: new Uint8Array(32).fill(9), expiresAt: new Date(at.getTime() + 300_000), attemptsLeft: 5, createdAt: at });

  it('keeps no phone in clear and a hash of exactly 32 bytes', async () => {
    const store = new PostgresOtpChallengeStore(db, pii);
    await store.create(row('otp_rest'));
    const dump = JSON.stringify((await db.query(`select * from identity.otp_challenge where otp_id = 'otp_rest'`)).rows, (_k, v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v));
    expect(dump).not.toContain('972541112233');
    expect((await db.query<{ n: number }>(`select octet_length(code_hash) as n from identity.otp_challenge where otp_id = 'otp_rest'`)).rows[0]!.n).toBe(32);
    expect((await db.query<{ n: number }>(`select octet_length(phone_index) as n from identity.otp_challenge where otp_id = 'otp_rest'`)).rows[0]!.n).toBe(32);
    expect((await store.attempt('otp_rest'))?.phone).toBe('+972541112233');
  });

  it('refuses a hash that is not 32 bytes', async () => {
    const store = new PostgresOtpChallengeStore(db, pii);
    await expect(store.create({ ...row('otp_short'), codeHash: new Uint8Array(6) })).rejects.toThrow();
  });

  it('the service role may update the attempts and the closing time and nothing else, and may not truncate', async () => {
    const store = new PostgresOtpChallengeStore(db, pii);
    await store.create(row('otp_grant'));
    await db.asRole('club_app', async (c) => {
      await c.query(`update identity.otp_challenge set attempts_left = 1, closed_at = now() where otp_id = 'otp_grant'`);
      for (const sql of [`update identity.otp_challenge set code_hash = decode(repeat('00', 32), 'hex') where otp_id = 'otp_grant'`, `update identity.otp_challenge set expires_at = now() where otp_id = 'otp_grant'`, `update identity.otp_challenge set phone_index = phone_index where otp_id = 'otp_grant'`, `truncate identity.otp_challenge`]) {
        await expect(c.query(sql), sql).rejects.toThrow(/permission denied/);
      }
    });
  });

  it('a new challenge sweeps the ones created more than a day before it', async () => {
    const store = new PostgresOtpChallengeStore(db, pii);
    await store.create(row('otp_old', new Date(T0.getTime() - 3 * 86_400_000)));
    await store.create(row('otp_recent', new Date(T0.getTime() - 3_600_000)));
    await store.create(row('otp_now'));
    const ids = (await db.query<{ otp_id: string }>(`select otp_id from identity.otp_challenge`)).rows.map((r) => r.otp_id);
    expect(ids).not.toContain('otp_old');
    expect(ids).toEqual(expect.arrayContaining(['otp_recent', 'otp_now']));
  });
});
