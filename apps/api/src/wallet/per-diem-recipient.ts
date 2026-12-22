// Who a per-diem can pay (T-1732, REQ-PAY-001): the two rules the recipient lookup and the send (T-1734) both call, so the lookup can never
// be wider or narrower than the send. Zuz's own records only: no bank call, no write, nothing logged.
//
// EVERY reason a party cannot be paid is the ONE `noRecipient()` answer, the words `RecipientLookup` answers for a number that is no member.
// It never says which, and names no institution, enrolment or status. A new reason must throw it too.
import { DomainError, isUuidShape } from '@zuz/domain';
import type { IdentityRepository } from '../auth/repository.ts';
import type { Database } from '../db.ts';
import type { KycService } from '../kyc/service.ts';
import { PERDIEM_ACCOUNT_REF, perDiemAccountOf } from './member-accounts.ts';

export interface PerDiemRecipientDeps {
  db: Database;
  /** The ops.external_ref provider name of the per-diem binding. */
  provider: string;
  /** `perDiemHome({ banking, kyb, provider })` (T-1220): `h:<chapterId>` or `undefined`. */
  homeOf: (institutionId: string) => Promise<string | undefined>;
  identity: Pick<IdentityRepository, 'findUser'>;
  kyc: Pick<KycService, 'isApproved'>;
}

export interface PerDiemEnrolment {
  enrolmentId: string;
  partyId: string;
  /** The stored per-diem account ref: a vendor id, never an answer to a client. */
  accountRef: string;
}

export interface SenderEnrolment extends PerDiemEnrolment {
  institutionId: string;
}

const noEnrolment = () => new DomainError('NOT_FOUND', 'Enrolment not found');
const noRecipient = () => new DomainError('NOT_FOUND', 'No member to pay there');

export class PerDiemRecipients {
  private readonly d: PerDiemRecipientDeps;
  constructor(deps: PerDiemRecipientDeps) {
    this.d = deps;
  }

  /** The caller's own enrolment, `verified` or `active`, holding a per-diem account for the bound provider; else 404. */
  async senderEnrolment(partyId: string, enrolmentId: string): Promise<SenderEnrolment> {
    if (!isUuidShape(enrolmentId)) throw noEnrolment();
    const m = (
      await this.d.db.query<{ id: string; institution_id: string }>(`select id, institution_id from org.member where id = $1 and member_party_id = $2 and status in ('verified', 'active')`, [enrolmentId, partyId])
    ).rows[0];
    if (!m) throw noEnrolment();
    const accountRef = await perDiemAccountOf(this.d.db, m.id, this.d.provider);
    if (!accountRef) throw noEnrolment();
    return { enrolmentId: m.id, partyId, institutionId: m.institution_id, accountRef };
  }

  /**
   * The enrolment `sender` can pay that party through: in the sender's institution, `verified` or `active`, with a stored per-diem account; the
   * oldest when there are several. The party's account is neither closed nor pending and has T1. The sender is refused by name.
   */
  async recipientEnrolment(sender: SenderEnrolment, toPartyId: string): Promise<PerDiemEnrolment> {
    // One spelling of an id: the database matches a uuid in any case, so a string compare must too.
    const to = toPartyId.toLowerCase();
    if (to === sender.partyId.toLowerCase()) throw new DomainError('VALIDATION_FAILED', 'You cannot send money to yourself');
    if (!isUuidShape(to)) throw noRecipient();
    const user = await this.d.identity.findUser(to);
    if (!user || user.status === 'closed' || user.status === 'pending') throw noRecipient();
    if (!(await this.d.kyc.isApproved(to, 'T1'))) throw noRecipient();
    // Both are students of one institution, so its home is the home of both; without one nobody is paid.
    if (!(await this.d.homeOf(sender.institutionId))) throw noRecipient();
    const m = (
      await this.d.db.query<{ id: string }>(
        `select m.id from org.member m
          where m.member_party_id = $1 and m.institution_id = $2 and m.status in ('verified', 'active')
            and exists (select 1 from ops.external_ref r where r.entity_type = $3 and r.entity_id = m.id and r.provider = $4)
          order by m.created_at, m.id limit 1`,
        [to, sender.institutionId, PERDIEM_ACCOUNT_REF, this.d.provider],
      )
    ).rows[0];
    const accountRef = m && (await perDiemAccountOf(this.d.db, m.id, this.d.provider));
    if (!m || !accountRef) throw noRecipient();
    return { enrolmentId: m.id, partyId: to, accountRef };
  }
}
