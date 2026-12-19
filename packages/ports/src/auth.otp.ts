// The store behind the SMS one-time-code leg of the auth port (T-1692, REQ-AUTH-001). A challenge holds a keyed hash of its code, never the
// code, with its expiry and the attempts it has left. The leg decides; the store only makes each step atomic, so two API instances (or two
// requests) can never spend an attempt twice or close a challenge twice. The Postgres store is in `apps/api`.

/** The notify template the leg sends: one body per locale, the code as `{{code}}`. Nothing else is in the message. */
export const AUTH_OTP_TEMPLATE = 'auth.otp';

export interface OtpChallenge {
  otpId: string;
  /** E.164. Sealed at rest by the Postgres store. */
  phone: string;
  /** A keyed one-way hash of the code (32 bytes). */
  codeHash: Uint8Array;
  expiresAt: Date;
  attemptsLeft: number;
  createdAt: Date;
}

export interface OtpChallengeStore {
  create(challenge: OtpChallenge): Promise<void>;
  /** Spends one attempt of an open challenge and returns it with the attempts left after this one; undefined when unknown, closed or out of attempts. */
  attempt(otpId: string): Promise<Pick<OtpChallenge, 'phone' | 'codeHash' | 'expiresAt' | 'attemptsLeft'> | undefined>;
  /** Closes the challenge for good (verified, exhausted, expired or its SMS failed): true for the one caller that closed it. */
  close(otpId: string): Promise<boolean>;
  /** How many challenges were created at or after `since` (closed ones too: a failed send counts), all of them or one phone's. */
  countSince(since: Date, phone?: string): Promise<number>;
  /** Drops a challenge that was refused by a cap, so a refusal does not use up the window it was refused in. */
  remove(otpId: string): Promise<void>;
}

export class InMemoryOtpChallengeStore implements OtpChallengeStore {
  private readonly rows = new Map<string, OtpChallenge & { closed: boolean }>();

  async create(c: OtpChallenge): Promise<void> {
    this.rows.set(c.otpId, { ...c, closed: false });
  }

  async attempt(otpId: string) {
    const r = this.rows.get(otpId);
    if (!r || r.closed || r.attemptsLeft <= 0) return undefined;
    r.attemptsLeft -= 1;
    return { phone: r.phone, codeHash: r.codeHash, expiresAt: r.expiresAt, attemptsLeft: r.attemptsLeft };
  }

  async close(otpId: string): Promise<boolean> {
    const r = this.rows.get(otpId);
    if (!r || r.closed) return false;
    r.closed = true;
    return true;
  }

  /** Test hook: whether a challenge can still be read. */
  isOpen(otpId: string): boolean {
    const r = this.rows.get(otpId);
    return r !== undefined && !r.closed && r.attemptsLeft > 0;
  }

  async countSince(since: Date, phone?: string): Promise<number> {
    return [...this.rows.values()].filter((r) => r.createdAt >= since && (phone === undefined || r.phone === phone)).length;
  }

  async remove(otpId: string): Promise<void> {
    this.rows.delete(otpId);
  }

  /** Test hooks: every challenge id, and how many can still be read. */
  ids(): string[] {
    return [...this.rows.keys()];
  }

  openCount(): number {
    return [...this.rows.keys()].filter((id) => this.isOpen(id)).length;
  }

  /** Test hook: the hash a challenge holds. */
  hashOf(otpId: string): Uint8Array | undefined {
    return this.rows.get(otpId)?.codeHash;
  }
}
