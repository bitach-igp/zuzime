// The Postgres store of the SMS one-time-code leg (T-1692, REQ-AUTH-001) over identity.otp_challenge (migration identity/0019). Each step is
// one statement, so two API instances cannot spend an attempt twice or close a challenge twice. The phone is sealed with the T-0024 cipher
// (its column name is the context); only a keyed hash of the code is stored, never the code.
import type { OtpChallenge, OtpChallengeStore } from '@zuz/ports';
import type { PiiCipher } from '../crypto/pii.ts';
import type { SqlClient } from '../db.ts';

const PHONE_CONTEXT = 'identity.otp_challenge.phone';
const PHONE_INDEX_CONTEXT = 'identity.otp_challenge.phone_index';
/** A challenge is swept a day after it was created: past every window a count looks back over. */
const SWEEP_AFTER_MS = 86_400_000;

export class PostgresOtpChallengeStore implements OtpChallengeStore {
  private readonly db: SqlClient;
  private readonly pii: PiiCipher;
  constructor(db: SqlClient, pii: PiiCipher) {
    this.db = db;
    this.pii = pii;
  }

  async create(c: OtpChallenge): Promise<void> {
    await this.db.query(`delete from identity.otp_challenge where created_at < $1`, [new Date(c.createdAt.getTime() - SWEEP_AFTER_MS).toISOString()]);
    await this.db.query(
      `insert into identity.otp_challenge (otp_id, phone_sealed, phone_index, code_hash, expires_at, attempts_left, created_at) values ($1, $2, $3, $4, $5, $6, $7)`,
      [c.otpId, this.pii.seal(c.phone, PHONE_CONTEXT), this.pii.index(c.phone, PHONE_INDEX_CONTEXT), Buffer.from(c.codeHash), c.expiresAt.toISOString(), c.attemptsLeft, c.createdAt.toISOString()],
    );
  }

  async attempt(otpId: string) {
    const r = await this.db.query<{ phone_sealed: Uint8Array; code_hash: Uint8Array; expires_at: Date; attempts_left: number }>(
      `update identity.otp_challenge set attempts_left = attempts_left - 1 where otp_id = $1 and closed_at is null and attempts_left > 0
       returning phone_sealed, code_hash, expires_at, attempts_left`,
      [otpId],
    );
    const row = r.rows[0];
    return row && { phone: this.pii.open(row.phone_sealed, PHONE_CONTEXT), codeHash: new Uint8Array(row.code_hash), expiresAt: new Date(row.expires_at), attemptsLeft: Number(row.attempts_left) };
  }

  async close(otpId: string): Promise<boolean> {
    const r = await this.db.query(`update identity.otp_challenge set closed_at = now() where otp_id = $1 and closed_at is null`, [otpId]);
    return (r.rowCount ?? 0) > 0;
  }

  async countSince(since: Date, phone?: string): Promise<number> {
    const r =
      phone === undefined
        ? await this.db.query<{ n: number }>(`select count(*)::int as n from identity.otp_challenge where created_at >= $1`, [since.toISOString()])
        : await this.db.query<{ n: number }>(`select count(*)::int as n from identity.otp_challenge where created_at >= $1 and phone_index = $2`, [since.toISOString(), this.pii.index(phone, PHONE_INDEX_CONTEXT)]);
    return r.rows[0]?.n ?? 0;
  }

  async remove(otpId: string): Promise<void> {
    await this.db.query(`delete from identity.otp_challenge where otp_id = $1`, [otpId]);
  }
}
