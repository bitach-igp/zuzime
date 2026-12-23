// The payer of a hosted load (T-1450, REQ-WAL-002, ADR-019): the per-diem owner's contact at the vendor, chosen from the payer's own
// enrolments, or the one the payer names (T-1780): any id that is not a usable enrolment of the payer gets one answer, whatever the reason. Reads only, no vendor call; never logged, and no ref goes into an error. `admit` runs once, for a load that has not begun, and
// names the enrolment; `ownerRef` is the stored, insert-only owner ref of that enrolment, with no check of its own (it was there when `admit`
// passed, and a load that has begun must never be refused by a later enrolment or KYB change).
import { DomainError } from '@zuz/domain';
import type { SqlClient } from '../db.ts';
import { refOf } from '../ops/external-ref.ts';
import { PERDIEM_ACCOUNT_REF, PERDIEM_OWNER_REF } from './member-accounts.ts';

export interface HostedPayer {
  /** The enrolment id the load pays through (the one named, when the payer names one), or a refusal before anything is made. */
  admit(payerPartyId: string, enrolmentId?: string): Promise<string>;
  /** The enrolment's stored `perdiem_owner` ref (the vendor's `customerId`), if any. */
  ownerRef(enrolmentId: string): Promise<string | undefined>;
}

export interface PerDiemPayerDeps {
  db: Pick<SqlClient, 'query'>;
  /** The provider of the `member-account` binding: the key space of the stored refs. */
  provider: string;
  /** `perDiemHome`: the institution's home chapter, or `undefined` when it has none (not approved, KYB not open, another provider). */
  homeOf: (institutionId: string) => Promise<string | undefined>;
}

export function perDiemPayer(d: PerDiemPayerDeps): HostedPayer {
  return {
    async admit(payerPartyId, enrolmentId) {
      const r = await d.db.query<{ id: string; institution_id: string }>(
        `select m.id, m.institution_id from org.member m
          where m.member_party_id = $1 and m.status::text in ('verified', 'active')
            and exists (select 1 from ops.external_ref x where x.entity_type = $3 and x.entity_id = m.id and x.provider = $2)
            and exists (select 1 from ops.external_ref x where x.entity_type = $4 and x.entity_id = m.id and x.provider = $2)
            and ($5::uuid is null or m.id = $5::uuid)
          order by m.id limit 2`,
        [payerPartyId, d.provider, PERDIEM_OWNER_REF, PERDIEM_ACCOUNT_REF, enrolmentId ?? null],
      );
      const [only, other] = r.rows;
      if (!only && enrolmentId !== undefined) throw new DomainError('VALIDATION_FAILED', 'Choose one of your own institutions', { field: 'enrolmentId' });
      if (!only) throw new DomainError('FEATURE_OFF', 'Your per-diem account is not set up');
      if (other) throw new DomainError('VALIDATION_FAILED', 'Choose the institution to pay into', { enrolmentRequired: true });
      if (!(await d.homeOf(only.institution_id))) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not available for this institution');
      return only.id;
    },
    ownerRef: (enrolmentId) => refOf(d.db as SqlClient, PERDIEM_OWNER_REF, enrolmentId, d.provider),
  };
}
