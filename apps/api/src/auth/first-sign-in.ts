// The first sign-in of a person whose account an institution's approval made (T-2302, REQ-AUTH-003, REQ-INS-031). Such an account has no
// passkey, so its first one is made through the recovery operation. The one-time code proves the phone, and the date of birth the person
// gave with their join request proves them a second time: then `RecoveryService` makes the passkey with no hold.
// - It is a first sign-in only while the account is active, was made by an approval (same party, same instant), has a date on file, and has
//   never had a passkey, a session or an Apple or Google link. Sessions are never deleted, so an ended one counts. Anything else is a recovery.
// - The dates that do not match are counted on the account, not on the code: a write-once marker each, under the user row lock, so two at
//   once cannot share a try. After `FIRST_SIGN_IN_TRIES` of them the account is recovered with the hold, whatever date comes.
// - Only a caller that holds a valid code for the phone reaches this. A date is never answered, logged, audited or put in a marker.
import { timingSafeEqual } from 'node:crypto';
import { DomainError } from '@zuz/domain';
import type { AuditService } from '../audit/service.ts';
import type { PiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import type { IdentityRepository, UserAccount } from './repository.ts';

export const FIRST_SIGN_IN_TRIES = 3;
const TRY_MARKER = 'first_sign_in_try';
/** The sealed column's own name, the cipher's context (`me/funding-details.ts`). */
const DATE_COLUMN = 'identity.member_funding_details.date_of_birth';
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * What the caller is told. `required`: send the date. `no_match`: it is not the one on file, send another. `matched`: the passkey is made
 * with no hold when the date comes with it again. `spent`: no tries are left and the recovery goes on, with its hold.
 */
export interface FirstSignInAnswer {
  dateOfBirth: 'required' | 'no_match' | 'matched' | 'spent';
  triesLeft: number;
}

/** The date as the caller sent it, or undefined when they sent none. The refusal does not carry it. */
export function firstSignInDate(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !DATE.test(v)) throw new DomainError('VALIDATION_FAILED', 'dateOfBirth must be a date (YYYY-MM-DD)', { field: 'dateOfBirth' });
  return v;
}

const sameDate = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

export class FirstSignIn {
  private readonly identity: Pick<IdentityRepository, 'withTransaction'>;
  private readonly pii: Pick<PiiCipher, 'open'>;
  private readonly audit: Pick<AuditService, 'record'>;
  constructor(d: { identity: Pick<IdentityRepository, 'withTransaction'>; pii: Pick<PiiCipher, 'open'>; audit: Pick<AuditService, 'record'> }) {
    this.identity = d.identity;
    this.pii = d.pii;
    this.audit = d.audit;
  }

  /** Looks at the date and counts one that does not match. Undefined when this is no first sign-in. A transaction of its own, so a count stays. */
  async check(phone: string, date: string | undefined): Promise<FirstSignInAnswer | undefined> {
    return this.identity.withTransaction(async (tx, sql) => {
      const account = await tx.lockUserByPhone(phone);
      const answer = sql && account && (await this.judge(sql, account, date));
      if (!sql || !account || answer?.dateOfBirth !== 'no_match') return answer;
      const triesLeft = answer.triesLeft - 1;
      await putMarker(sql, { kind: TRY_MARKER, subjectId: account.partyId, seq: FIRST_SIGN_IN_TRIES - triesLeft, value: 'no_match' });
      return { dateOfBirth: triesLeft > 0 ? 'no_match' : 'spent', triesLeft };
    });
  }

  /** Whether the first sign-in still stands with this date. The caller holds the account's row; nothing is counted. */
  async stands(sql: SqlClient, account: UserAccount, date: string): Promise<boolean> {
    return (await this.judge(sql, account, date))?.dateOfBirth === 'matched';
  }

  /** The one audit entry, on the caller's transaction, last. */
  async record(sql: SqlClient, partyId: string, now: Date): Promise<void> {
    const onTx: Database = { query: sql.query, transaction: async (fn) => fn(sql) };
    await this.audit.record({ actorId: partyId, actorRole: 'member', action: 'account.first_sign_in', subject: partyId, reason: 'first sign-in with a one-time code and the date of birth on file' }, now, onTx);
  }

  private async judge(sql: SqlClient, { partyId, status }: UserAccount, date: string | undefined): Promise<FirstSignInAnswer | undefined> {
    if (status !== 'active') return undefined;
    const r = await sql.query<{ date_of_birth: Uint8Array; tries: number }>(
      `select d.date_of_birth, (select count(*)::int from ops.workflow_marker t where t.kind = $2 and t.subject_id = u.party_id) as tries
         from identity.user_account u join identity.member_funding_details d on d.party_id = u.party_id
        where u.party_id = $1 and d.date_of_birth is not null
          and exists (select 1 from org.member m join org.join_request j on j.member_id = m.id where m.member_party_id = u.party_id and j.status = 'approved' and j.decided_at = u.created_at)
          and not exists (select 1 from identity.passkey k where k.party_id = u.party_id)
          and not exists (select 1 from identity.session s where s.party_id = u.party_id)
          and not exists (select 1 from ops.external_ref e where e.entity_type = 'member' and e.entity_id = u.party_id and e.provider in ('apple', 'google'))`,
      [partyId, TRY_MARKER],
    );
    const row = r.rows[0];
    if (!row) return undefined;
    const triesLeft = Math.max(0, FIRST_SIGN_IN_TRIES - row.tries);
    if (triesLeft === 0) return { dateOfBirth: 'spent', triesLeft };
    if (date === undefined) return { dateOfBirth: 'required', triesLeft };
    return { dateOfBirth: sameDate(date, this.pii.open(row.date_of_birth, DATE_COLUMN)) ? 'matched' : 'no_match', triesLeft };
  }
}
