// T-1524 (ADR-019 decision 5, owner decision F8): the fee authorization service. A member (or, later, an institution) consents to Zuz deducting a
// monthly platform fee from an account; the consent is an insert-only row (T-1523), and a revocation is its own row. "Live" is a read, not a column:
// the latest grant for the holder, with no revocation, on the agreement version in force, and not a placeholder in production.
//
// Race with a charge: a revocation takes effect for every check that starts after it commits. The charge step (T-1527) reads `live` right before the
// port call; a charge whose check ran before the revocation committed may still be sent. T-1527 pins the after-commit half.
// Every write takes the holder's advisory lock as the transaction's first statement, before any read. Nothing here logs, and errors carry no IP,
// device id or party id. Money is bigint minor units. No vendor is called.
import { DomainError, money, uuidv7, type Money } from '@zuz/domain';
import type { Database, SqlClient } from '../db.ts';
import type { FeatureFlags } from './capabilities.ts';

export const FEE_FLAG = 'billing.monthlyFee';

export interface Localised {
  en: string;
  he: string;
}
export interface FeeAgreement {
  version: number;
  title: Localised;
  body: Localised;
  fee: Money;
  hash: string;
  placeholder: boolean;
  effectiveAt: string;
}
export type FeeAccountHolder = { kind: 'member_enrolment'; enrolmentId: string } | { kind: 'institution'; institutionId: string };
export interface FeeAuthorization {
  id: string;
  holder: FeeAccountHolder;
  institutionId: string;
  signerPartyId: string;
  signerRole: 'member' | 'institution_signatory';
  agreementVersion: number;
  agreementHash: string;
  fee: Money;
  grantedAt: string;
  revokedAt?: string;
  revocationReason?: 'member' | 'superseded' | 'account_closed' | 'staff';
}

interface AgreementRow {
  version: number;
  title_en: string;
  title_he: string;
  body_en: string;
  body_he: string;
  monthly_fee_minor: string | bigint;
  currency: 'USD' | 'ILS';
  hash: string;
  placeholder: boolean;
  effective_at: string | Date;
}
interface AuthRow {
  id: string;
  holder_kind: 'member_enrolment' | 'institution';
  institution_id: string;
  enrolment_id: string | null;
  signer_party_id: string;
  signer_role: 'member' | 'institution_signatory';
  agreement_version: number;
  agreement_hash: string;
  monthly_fee_minor: string | bigint;
  currency: 'USD' | 'ILS';
  granted_at: string | Date;
  revoked_at: string | Date | null;
  revocation_reason: FeeAuthorization['revocationReason'] | null;
}

const AUTH_SELECT = `select a.id, a.holder_kind, a.institution_id, a.enrolment_id, a.signer_party_id, a.signer_role, a.agreement_version, a.agreement_hash,
  a.monthly_fee_minor, a.currency, a.granted_at, r.revoked_at, r.reason as revocation_reason
  from billing.fee_authorization a left join billing.fee_authorization_revocation r on r.authorization_id = a.id`;

const iso = (d: string | Date): string => new Date(d).toISOString();

function toAgreement(r: AgreementRow): FeeAgreement {
  return {
    version: r.version,
    title: { en: r.title_en, he: r.title_he },
    body: { en: r.body_en, he: r.body_he },
    fee: money(BigInt(r.monthly_fee_minor), r.currency),
    hash: r.hash,
    placeholder: r.placeholder,
    effectiveAt: iso(r.effective_at),
  };
}

function toAuthorization(r: AuthRow): FeeAuthorization {
  const holder: FeeAccountHolder = r.holder_kind === 'member_enrolment' ? { kind: 'member_enrolment', enrolmentId: r.enrolment_id! } : { kind: 'institution', institutionId: r.institution_id };
  return {
    id: r.id,
    holder,
    institutionId: r.institution_id,
    signerPartyId: r.signer_party_id,
    signerRole: r.signer_role,
    agreementVersion: r.agreement_version,
    agreementHash: r.agreement_hash,
    fee: money(BigInt(r.monthly_fee_minor), r.currency),
    grantedAt: iso(r.granted_at),
    ...(r.revoked_at ? { revokedAt: iso(r.revoked_at) } : {}),
    ...(r.revocation_reason ? { revocationReason: r.revocation_reason } : {}),
  };
}

/** One-bigint advisory keyspace, as legal/service.ts `lockDocument`. `fee-auth:i:<institutionId>` is reserved for the institution holder (not built). */
async function lockHolder(tx: SqlClient, enrolmentId: string): Promise<void> {
  await tx.query(`select pg_advisory_xact_lock(hashtextextended('fee-auth:m:' || $1::text, 0))`, [enrolmentId]);
}

export class FeeAuthorizationService {
  private readonly d: { db: Database; flags: FeatureFlags; appEnv: string; clock: () => Date };
  constructor(d: { db: Database; flags: FeatureFlags; appEnv: string; clock: () => Date }) {
    this.d = d;
  }

  /** The agreement with the highest version whose effective_at is not after `now`. */
  async agreementInForce(now: Date, db: SqlClient = this.d.db): Promise<FeeAgreement> {
    const r = await db.query<AgreementRow>(`select * from billing.fee_agreement_version where effective_at <= $1 order by version desc limit 1`, [now]);
    if (!r.rows[0]) throw new DomainError('NOT_FOUND', 'No fee agreement in force');
    return toAgreement(r.rows[0]);
  }

  /**
   * The holder's latest grant that has no revocation (a revoked grant never shadows a re-consent made in the same instant), when it is on the version in force, and (in prod) that version is not a placeholder.
   * Anything else is undefined. A newer agreement version therefore needs a new signature.
   */
  async live(holder: FeeAccountHolder, now: Date, db: SqlClient = this.d.db): Promise<FeeAuthorization | undefined> {
    const where = holder.kind === 'member_enrolment' ? `a.holder_kind = 'member_enrolment' and a.enrolment_id = $1` : `a.holder_kind = 'institution' and a.institution_id = $1`;
    const id = holder.kind === 'member_enrolment' ? holder.enrolmentId : holder.institutionId;
    const r = await db.query<AuthRow>(`${AUTH_SELECT} where ${where} and r.id is null order by a.granted_at desc, a.id desc limit 1`, [id]);
    const row = r.rows[0];
    if (!row) return undefined;
    const inForce = await this.agreementInForce(now, db).catch((e: unknown) => {
      if (e instanceof DomainError && e.code === 'NOT_FOUND') return undefined;
      throw e;
    });
    if (!inForce || inForce.version !== row.agreement_version) return undefined;
    if (this.d.appEnv === 'prod' && inForce.placeholder) return undefined;
    return toAuthorization(row);
  }

  /** The own-enrolment check of `forMember` and the live authorization, with no agreement lookup that can throw: for the read that must work while the flag is off. */
  async liveForMember(enrolmentId: string, partyId: string, now: Date): Promise<FeeAuthorization | undefined> {
    await this.enrolment(enrolmentId, partyId, ['verified', 'active']);
    return this.live({ kind: 'member_enrolment', enrolmentId }, now);
  }

  async forMember(enrolmentId: string, partyId: string, now: Date): Promise<{ agreement: FeeAgreement; live?: FeeAuthorization }> {
    await this.enrolment(enrolmentId, partyId, ['verified', 'active']);
    const agreement = await this.agreementInForce(now);
    const live = await this.live({ kind: 'member_enrolment', enrolmentId }, now);
    return { agreement, ...(live ? { live } : {}) };
  }

  async grant(
    i: { enrolmentId: string; partyId: string; agreementVersion: number; agreementHash: string; ip: string | undefined; deviceId: string; locale: 'en' | 'he'; idempotencyKey: string },
    now: Date,
  ): Promise<{ authorization: FeeAuthorization; replayed: boolean }> {
    if (!(await this.d.flags.isOn(FEE_FLAG, { partyId: i.partyId }))) throw new DomainError('FEATURE_OFF', 'Fee authorization is not available');
    const enrolment = await this.enrolment(i.enrolmentId, i.partyId, ['verified', 'active']);
    if (i.ip === undefined) throw new DomainError('VALIDATION_FAILED', "A fee authorization needs the caller's address");
    const ip = i.ip;
    const holder: FeeAccountHolder = { kind: 'member_enrolment', enrolmentId: i.enrolmentId };
    return this.d.db.transaction(async (tx) => {
      await lockHolder(tx, i.enrolmentId);
      const prior = await tx.query<AuthRow>(`${AUTH_SELECT} where a.signer_party_id = $1 and a.idempotency_key = $2`, [i.partyId, i.idempotencyKey]);
      if (prior.rows[0]) {
        const p = prior.rows[0];
        if (p.enrolment_id !== i.enrolmentId || p.agreement_version !== i.agreementVersion || p.agreement_hash !== i.agreementHash) {
          throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for a different request');
        }
        return { authorization: toAuthorization(p), replayed: true };
      }
      const inForce = await this.agreementInForce(now, tx);
      if (i.agreementVersion !== inForce.version || i.agreementHash !== inForce.hash) {
        throw new DomainError('VALIDATION_FAILED', 'The fee agreement has changed', { agreementVersion: inForce.version });
      }
      if (inForce.placeholder && this.d.appEnv === 'prod') throw new DomainError('FEATURE_OFF', 'The fee agreement is not available');
      const live = await this.live(holder, now, tx);
      if (live) return { authorization: live, replayed: true };
      const older = await tx.query<{ id: string }>(
        `select a.id from billing.fee_authorization a where a.holder_kind = 'member_enrolment' and a.enrolment_id = $1 and a.agreement_version <> $2
           and not exists (select 1 from billing.fee_authorization_revocation r where r.authorization_id = a.id)`,
        [i.enrolmentId, inForce.version],
      );
      for (const o of older.rows) {
        await tx.query(
          `insert into billing.fee_authorization_revocation (id, authorization_id, revoked_by_party_id, reason, ip, idempotency_key, revoked_at) values ($1, $2, $3, 'superseded', $4, null, $5)`,
          [uuidv7(now), o.id, i.partyId, ip, now],
        );
      }
      const id = uuidv7(now);
      await tx.query(
        `insert into billing.fee_authorization (id, holder_kind, institution_id, enrolment_id, signer_party_id, signer_role, agreement_version, agreement_hash, monthly_fee_minor, currency, ip, device_id, locale, idempotency_key, granted_at)
         values ($1, 'member_enrolment', $2, $3, $4, 'member', $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [id, enrolment.institutionId, i.enrolmentId, i.partyId, inForce.version, inForce.hash, inForce.fee.minor, inForce.fee.currency, ip, i.deviceId, i.locale, i.idempotencyKey, now],
      );
      const row = (await tx.query<AuthRow>(`${AUTH_SELECT} where a.id = $1`, [id])).rows[0]!;
      return { authorization: toAuthorization(row), replayed: false };
    });
  }

  /** Works whatever the flag says: a member can always withdraw consent. */
  async revoke(
    i: { enrolmentId: string; partyId: string; ip: string | undefined; reason: 'member' | 'account_closed' | 'staff'; idempotencyKey?: string },
    now: Date,
  ): Promise<{ authorization: FeeAuthorization; replayed: boolean }> {
    if (i.reason === 'member') await this.enrolment(i.enrolmentId, i.partyId, ['verified', 'active']);
    else await this.enrolment(i.enrolmentId, undefined, undefined);
    return this.d.db.transaction(async (tx) => {
      await lockHolder(tx, i.enrolmentId);
      if (i.idempotencyKey !== undefined) {
        const prior = await tx.query<{ authorization_id: string }>(`select authorization_id from billing.fee_authorization_revocation where revoked_by_party_id = $1 and idempotency_key = $2`, [i.partyId, i.idempotencyKey]);
        if (prior.rows[0]) {
          const a = (await tx.query<AuthRow>(`${AUTH_SELECT} where a.id = $1`, [prior.rows[0].authorization_id])).rows[0]!;
          if (a.enrolment_id !== i.enrolmentId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for a different request');
          return { authorization: toAuthorization(a), replayed: true };
        }
      }
      const open = await tx.query<AuthRow>(
        `${AUTH_SELECT} where a.holder_kind = 'member_enrolment' and a.enrolment_id = $1 and r.id is null order by a.granted_at desc, a.id desc limit 1`,
        [i.enrolmentId],
      );
      const target = open.rows[0];
      if (!target) throw new DomainError('NOT_FOUND', 'No fee authorization to revoke');
      await tx.query(
        `insert into billing.fee_authorization_revocation (id, authorization_id, revoked_by_party_id, reason, ip, idempotency_key, revoked_at) values ($1, $2, $3, $4, $5, $6, $7)`,
        [uuidv7(now), target.id, i.partyId, i.reason, i.ip ?? null, i.idempotencyKey ?? null, now],
      );
      const row = (await tx.query<AuthRow>(`${AUTH_SELECT} where a.id = $1`, [target.id])).rows[0]!;
      return { authorization: toAuthorization(row), replayed: false };
    });
  }

  /** The enrolment, or NOT_FOUND "Enrolment not found" (the same answer for another member's enrolment). */
  private async enrolment(enrolmentId: string, partyId: string | undefined, statuses: readonly string[] | undefined): Promise<{ institutionId: string }> {
    const r = await this.d.db.query<{ institution_id: string; member_party_id: string | null; status: string }>(`select institution_id, member_party_id, status from org.member where id = $1`, [enrolmentId]);
    const m = r.rows[0];
    if (!m || (partyId !== undefined && m.member_party_id !== partyId) || (statuses !== undefined && !statuses.includes(m.status))) throw new DomainError('NOT_FOUND', 'Enrolment not found');
    return { institutionId: m.institution_id };
  }
}

/** The live authorization, or CONSENT_REQUIRED. Reads no flag (the caller checks it first) and never names the signer. */
export async function requireLiveFeeAuthorization(svc: Pick<FeeAuthorizationService, 'live'>, holder: FeeAccountHolder, now: Date, db?: SqlClient): Promise<FeeAuthorization> {
  const live = await svc.live(holder, now, db);
  if (!live) throw new DomainError('CONSENT_REQUIRED', 'No live fee authorization for this account', { consent: 'fee_authorization' });
  return live;
}
