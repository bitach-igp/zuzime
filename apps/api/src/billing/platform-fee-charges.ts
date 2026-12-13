// T-1527 (ADR-019 decision 5, owner decisions F8 and O2): the charge gate. `charge` is the ONLY caller of `collectPlatformCharge` (pinned by
// platform-charge-callers.test.ts). It is a workflow step: the caller (T-1145's workflow) supplies the workflow key; never call it from an HTTP handler.
//
// New charge, in order, with no vendor call and no row before the last step:
//   1 flag `billing.monthlyFee` off -> FEATURE_OFF;  2 fee 0 -> skipped (O2; read before the authorization, nothing is charged so nothing needs authorizing);
//   3 no live authorization -> CONSENT_REQUIRED;  3b a member enrolment that is not verified or active -> NOT_FOUND (see below);
//   4 no PlatformChargePort binding -> FEATURE_OFF;  5 no account ref -> NOT_FOUND;
//   6 one transaction: the attempt row and its source account link, committed before the call (a link that does not insert rolls everything back);
//   7 the one call, under platformChargeKey(workflowKey);  8 link the vendor's charge ref, return the outcome.
// A key already attempted answers IDEMPOTENCY_CONFLICT with no call until the status replay (T-1530) replaces that branch.
//
// Enrolment status: a live grant is not enough. A removed or declined member cannot reach the member revoke route, so the enrolment check is their
// protection. NOT_FOUND (the answer `grant` and `forMember` give for an enrolment that is not verified or active) is used rather than CONSENT_REQUIRED,
// which would invite the workflow to ask for a consent the member can no longer give, or FORBIDDEN, which means a caller lacking rights.
//
// A revocation stops every new charge whose step 3 runs after it commits; a call already past step 3 may still reach the vendor (T-1524 "Race with a
// charge"), and its answer is read through T-1530. Nothing logs; errors carry no account ref, party or IP. Money is bigint minor units.
import { DomainError, uuidv7, type Money } from '@zuz/domain';
import { isPlatformChargePort, platformChargeKey, PlatformChargeError, type PlatformChargeRejection } from '@zuz/ports';
import type { Database } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import type { FeatureFlags } from './capabilities.ts';
import { FEE_FLAG, requireLiveFeeAuthorization, type FeeAccountHolder, type FeeAuthorizationService } from './fee-authorization.ts';

export type FeeChargeOutcome =
  | { status: 'skipped'; reason: 'zero_fee' }
  | { status: 'pending' | 'sent'; authorizationId: string; chargeRef: string; amount: Money; replayed: boolean }
  | { status: 'rejected'; authorizationId: string; chargeRef: string; amount: Money; reason: PlatformChargeRejection; replayed: boolean };

export const SOURCE_ENTITY = 'platform_fee_charge_source';
export const CHARGE_ENTITY = 'platform_fee_charge';

export interface PlatformFeeChargesDeps {
  db: Database;
  flags: FeatureFlags;
  authorizations: Pick<FeeAuthorizationService, 'live' | 'agreementInForce'>;
  port: unknown;
  provider: string;
  accountRefOf: (holder: FeeAccountHolder) => Promise<string | undefined>;
  clock: () => Date;
}

/** The port's closed error union to the domain's (T-1526 table). */
function mapPortError(e: unknown): unknown {
  if (!(e instanceof PlatformChargeError)) return e;
  switch (e.code) {
    case 'PROVIDER_UNAVAILABLE':
      return new DomainError('PROVIDER_UNAVAILABLE', 'The payment provider is unavailable');
    case 'UNKNOWN_ACCOUNT':
      return new DomainError('NOT_FOUND', 'No account to charge');
    case 'IDEMPOTENCY_CONFLICT':
      return new DomainError('IDEMPOTENCY_CONFLICT', 'This charge was already attempted');
    default:
      return new DomainError('VALIDATION_FAILED', 'The charge was refused');
  }
}

export class PlatformFeeCharges {
  private readonly d: PlatformFeeChargesDeps;
  constructor(d: PlatformFeeChargesDeps) {
    this.d = d;
  }

  /** A workflow step: `idempotencyKey` is the calling workflow's key. Never called from an HTTP handler. */
  async charge(i: { holder: FeeAccountHolder; idempotencyKey: string; description: string }, now: Date): Promise<FeeChargeOutcome> {
    const existing = await this.d.db.query(`select 1 from billing.platform_fee_charge where idempotency_key = $1`, [i.idempotencyKey]);
    if (existing.rows[0]) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This charge was already attempted');

    if (!(await this.d.flags.isOn(FEE_FLAG))) throw new DomainError('FEATURE_OFF', 'The monthly fee is not enabled');
    const agreement = await this.d.authorizations.agreementInForce(now);
    if (agreement.fee.minor === 0n) return { status: 'skipped', reason: 'zero_fee' };

    const auth = await requireLiveFeeAuthorization(this.d.authorizations, i.holder, now);
    if (i.holder.kind === 'member_enrolment') {
      const m = await this.d.db.query<{ status: string }>(`select status from org.member where id = $1`, [i.holder.enrolmentId]);
      if (!m.rows[0] || !['verified', 'active'].includes(m.rows[0].status)) throw new DomainError('NOT_FOUND', 'No account to charge');
    }
    const port = this.d.port;
    if (!isPlatformChargePort(port)) throw new DomainError('FEATURE_OFF', 'No platform charge binding');
    const sourceAccountRef = await this.d.accountRefOf(i.holder);
    if (sourceAccountRef === undefined) throw new DomainError('NOT_FOUND', 'No account to charge');

    const attemptId = uuidv7(now);
    try {
      await this.d.db.transaction(async (tx) => {
        await tx.query(
          `insert into billing.platform_fee_charge (id, idempotency_key, authorization_id, amount_minor, currency, description, attempted_at) values ($1, $2, $3, $4, $5, $6, $7)`,
          [attemptId, i.idempotencyKey, auth.id, auth.fee.minor, auth.fee.currency, i.description, now],
        );
        const linked = await linkRef(tx, { entityType: SOURCE_ENTITY, entityId: attemptId, provider: this.d.provider, externalId: `src:${attemptId}:${sourceAccountRef}` });
        // linkRef leaves a conflicting link alone and says so only through its result: without the source link the attempt must not exist.
        if (!linked) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The charge source could not be recorded');
      });
    } catch (e) {
      // a unique violation on the key is a concurrent first call: it answers as "a row exists"
      if ((e as { code?: string } | undefined)?.code === '23505') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This charge was already attempted');
      throw e;
    }

    let answer;
    try {
      answer = await port.collectPlatformCharge({ sourceAccountRef, amount: auth.fee, description: i.description, idempotencyKey: platformChargeKey(i.idempotencyKey) });
    } catch (e) {
      throw mapPortError(e);
    }
    await linkRef(this.d.db, { entityType: CHARGE_ENTITY, entityId: attemptId, provider: this.d.provider, externalId: answer.chargeRef });
    return answer.status === 'rejected'
      ? { status: 'rejected', authorizationId: auth.id, chargeRef: answer.chargeRef, amount: answer.amount, reason: answer.reason, replayed: false }
      : { status: answer.status, authorizationId: auth.id, chargeRef: answer.chargeRef, amount: answer.amount, replayed: false };
  }
}
