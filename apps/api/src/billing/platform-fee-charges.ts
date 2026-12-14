// T-1527 (ADR-019 decision 5, owner decisions F8 and O2): the charge gate. `charge` is the ONLY caller of `collectPlatformCharge` (pinned by
// platform-charge-callers.test.ts). It is a workflow step: the caller (T-1145's workflow) supplies the workflow key; never call it from an HTTP handler.
//
// New charge, in order, with no vendor call and no row before the last step:
//   1 flag `billing.monthlyFee` off -> FEATURE_OFF;  2 fee 0 -> skipped (O2; read before the authorization, nothing is charged so nothing needs authorizing);
//   3 no live authorization -> CONSENT_REQUIRED;  3b a member enrolment that is not verified or active -> NOT_FOUND (see below);
//   4 no PlatformChargePort binding -> FEATURE_OFF;  5 no account ref -> NOT_FOUND;
//   6 one transaction: the attempt row and its source account link, committed before the call (a link that does not insert rolls everything back);
//   7 the one call, under platformChargeKey(workflowKey);  8 link the vendor's charge ref, return the outcome.
// A key already attempted is a status replay (T-1530, `replay` below): no flag or authorization gate, only inside REPLAY_WINDOW_MS, only to the source
// account recorded on the attempt; what cannot be replayed safely is a final `unconfirmed` outcome (marker plus one staff case), never a retryable error.
//
// Enrolment status: a live grant is not enough. A removed or declined member cannot reach the member revoke route, so the enrolment check is their
// protection. NOT_FOUND (the answer `grant` and `forMember` give for an enrolment that is not verified or active) is used rather than CONSENT_REQUIRED,
// which would invite the workflow to ask for a consent the member can no longer give, or FORBIDDEN, which means a caller lacking rights.
//
// A revocation stops every new charge whose step 3 runs after it commits; a call already past step 3 may still reach the vendor (T-1524 "Race with a
// charge"), and its answer is read through T-1530. Nothing logs; errors carry no account ref, party or IP. Money is bigint minor units.
import { DomainError, money, toWire, uuidv7, type Money } from '@zuz/domain';
import { isPlatformChargePort, platformChargeKey, PlatformChargeError, type PlatformChargeRejection } from '@zuz/ports';
import type { Database } from '../db.ts';
import { openCase } from '../ops/cases.ts';
import { linkRef, refOf } from '../ops/external-ref.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import type { FeatureFlags } from './capabilities.ts';
import { FEE_FLAG, requireLiveFeeAuthorization, type FeeAccountHolder, type FeeAuthorizationService } from './fee-authorization.ts';

export type FeeChargeUnconfirmedReason = 'window_expired' | 'charge_ref_mismatch' | 'gates_failed' | 'amount_mismatch';
const UNCONFIRMED_REASONS: readonly string[] = ['window_expired', 'charge_ref_mismatch', 'gates_failed', 'amount_mismatch'];

export type FeeChargeOutcome =
  | { status: 'unconfirmed'; reason: FeeChargeUnconfirmedReason }
  | { status: 'skipped'; reason: 'zero_fee' }
  | { status: 'pending' | 'sent'; authorizationId: string; chargeRef: string; amount: Money; replayed: boolean }
  | { status: 'rejected'; authorizationId: string; chargeRef: string; amount: Money; reason: PlatformChargeRejection; replayed: boolean };

export const SOURCE_ENTITY = 'platform_fee_charge_source';
export const CHARGE_ENTITY = 'platform_fee_charge';
export const FINAL_MARKER = 'platform_fee_charge_final';
export const UNCONFIRMED_CASE = 'platform_fee_charge_unconfirmed';

/**
 * How long after an attempt a key may be re-sent. Crowded keeps an idempotency key for about 48 hours (docs/vendors/crowded/README.md, question 14:
 * longer retention is open), and past it a request under the old key can be a NEW charge, so an ungated re-send would be an ungated debit. 24 hours is half
 * the documented retention: a margin for an undocumented shorter retention, clock skew between our worker and Crowded, and a worker outage of up to a day
 * before the window can be missed. No document gives a better number; Crowded question 14 can lengthen it.
 */
export const REPLAY_WINDOW_MS = 24 * 60 * 60 * 1000;

interface AttemptRow {
  id: string;
  authorization_id: string;
  amount_minor: string | bigint;
  currency: string;
  description: string;
  attempted_at: Date | string;
  holder_kind: 'member_enrolment' | 'institution';
  enrolment_id: string | null;
  institution_id: string;
}

export interface PlatformFeeChargesDeps {
  db: Database;
  flags: FeatureFlags;
  authorizations: Pick<FeeAuthorizationService, 'live' | 'agreementInForce'>;
  port: unknown;
  provider: string;
  accountRefOf: (holder: FeeAccountHolder) => Promise<string | undefined>;
  clock: () => Date;
}

/** The port's closed error union to the domain's (T-1526 table). Anything else (an adapter's TypeError, a fetch failure) can carry vendor text: it fails closed, built fresh. */
function mapPortError(e: unknown): DomainError {
  if (!(e instanceof PlatformChargeError)) return new DomainError('PROVIDER_UNAVAILABLE', 'The payment provider is unavailable');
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
    const existing = await this.attemptOf(i.idempotencyKey);
    if (existing) return this.replay(i, existing, now);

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
      // a unique violation on the key is a concurrent first call that inserted first: this one answers as "a row exists" (the status replay decides)
      if ((e as { code?: string } | undefined)?.code === '23505') {
        const winner = await this.attemptOf(i.idempotencyKey);
        if (!winner) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This charge was already attempted');
        return this.replay(i, winner, now);
      }
      throw e;
    }

    let answer;
    try {
      answer = await port.collectPlatformCharge({ sourceAccountRef, amount: auth.fee, description: i.description, idempotencyKey: platformChargeKey(i.idempotencyKey) });
    } catch (e) {
      throw mapPortError(e);
    }
    // link first, so a mismatched charge is never left unlinked; false is also "this very link is already there" (a concurrent status replay)
    if (!(await linkRef(this.d.db, { entityType: CHARGE_ENTITY, entityId: attemptId, provider: this.d.provider, externalId: answer.chargeRef }))) {
      if ((await refOf(this.d.db, CHARGE_ENTITY, attemptId, this.d.provider)) !== answer.chargeRef) return this.finalise({ id: attemptId, authorization_id: auth.id }, 'charge_ref_mismatch', now);
    }
    if (answer.amount.minor !== auth.fee.minor || answer.amount.currency !== auth.fee.currency) return this.finalise({ id: attemptId, authorization_id: auth.id }, 'amount_mismatch', now, answer.amount);
    return answer.status === 'rejected'
      ? { status: 'rejected', authorizationId: auth.id, chargeRef: answer.chargeRef, amount: answer.amount, reason: answer.reason, replayed: false }
      : { status: answer.status, authorizationId: auth.id, chargeRef: answer.chargeRef, amount: answer.amount, replayed: false };
  }

  private async attemptOf(idempotencyKey: string): Promise<AttemptRow | undefined> {
    const r = await this.d.db.query<AttemptRow>(
      `select c.id, c.authorization_id, c.amount_minor, c.currency, c.description, c.attempted_at, a.holder_kind, a.enrolment_id, a.institution_id
         from billing.platform_fee_charge c join billing.fee_authorization a on a.id = c.authorization_id where c.idempotency_key = $1`,
      [idempotencyKey],
    );
    return r.rows[0];
  }

  /** A final outcome: the marker (first writer wins) and one case, together; every later call reads the marker and answers the same without a call. */
  private async finalise(row: Pick<AttemptRow, 'id' | 'authorization_id'>, reason: FeeChargeUnconfirmedReason, now: Date, answered?: Money): Promise<FeeChargeOutcome> {
    await this.d.db.transaction(async (tx) => {
      await putMarker(tx, { kind: FINAL_MARKER, subjectId: row.id, value: reason });
      await openCase(tx, {
        kind: UNCONFIRMED_CASE,
        dedupeKey: `platform-fee-charge:${row.id}`,
        severity: 'high',
        payload: { attemptId: row.id, authorizationId: row.authorization_id, reason, ...(answered ? { answeredAmount: toWire(answered) } : {}) },
        now,
      });
    });
    return { status: 'unconfirmed', reason: asReason(await getMarker(this.d.db, FINAL_MARKER, row.id), reason) };
  }

  /** The "a row exists" branch (T-1530). In order, every step before any call; see the card's Shape section. */
  private async replay(i: { holder: FeeAccountHolder; idempotencyKey: string; description: string }, row: AttemptRow, now: Date): Promise<FeeChargeOutcome> {
    // 1 a key is bound to its first charge
    const sameHolder = i.holder.kind === row.holder_kind && (i.holder.kind === 'member_enrolment' ? i.holder.enrolmentId === row.enrolment_id : i.holder.institutionId === row.institution_id);
    if (!sameHolder || i.description !== row.description) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This charge was already attempted');
    // 2 already final
    const final = await getMarker(this.d.db, FINAL_MARKER, row.id);
    if (final !== undefined) return { status: 'unconfirmed', reason: asReason(final, 'gates_failed') };
    // 3 the vendor forgets keys: past the window a re-send could be a new charge
    if (now.getTime() - new Date(row.attempted_at).getTime() >= REPLAY_WINDOW_MS) return this.finalise(row, 'window_expired', now);
    // 4 nothing could be read: not final, the workflow retries later (still bounded by step 3)
    const port = this.d.port;
    if (!isPlatformChargePort(port)) throw new DomainError('FEATURE_OFF', 'No platform charge binding');
    // 5 only the source recorded on the attempt, never accountRefOf
    const prefix = `src:${row.id}:`;
    const stored = await refOf(this.d.db, SOURCE_ENTITY, row.id, this.d.provider);
    if (stored === undefined || !stored.startsWith(prefix) || stored.length === prefix.length) return this.finalise(row, 'gates_failed', now);
    const sourceAccountRef = stored.slice(prefix.length);
    const amount = money(BigInt(row.amount_minor), row.currency as Money['currency']);
    const linked = await refOf(this.d.db, CHARGE_ENTITY, row.id, this.d.provider);
    // 7 not answered: this call could be the FIRST write, so the gates of a new charge must still pass for THAT authorization
    if (linked === undefined) {
      const live = (await this.d.flags.isOn(FEE_FLAG)) ? await this.d.authorizations.live(i.holder, now) : undefined;
      if (!live || live.id !== row.authorization_id) return this.finalise(row, 'gates_failed', now);
      // the same enrolment protection as a new charge (a removed or declined member cannot revoke): an unanswered attempt is not first-written for them
      if (i.holder.kind === 'member_enrolment') {
        const m = await this.d.db.query<{ status: string }>(`select status from org.member where id = $1`, [i.holder.enrolmentId]);
        if (!m.rows[0] || !['verified', 'active'].includes(m.rows[0].status)) return this.finalise(row, 'gates_failed', now);
      }
    }
    // 6 / 7 the call: inside the window the vendor holds a charge under this key, so for an answered attempt it is a read
    let answer;
    try {
      answer = await port.collectPlatformCharge({ sourceAccountRef, amount, description: row.description, idempotencyKey: platformChargeKey(i.idempotencyKey) });
    } catch (e) {
      throw mapPortError(e);
    }
    if (linked !== undefined) {
      if (answer.chargeRef !== linked) return this.finalise(row, 'charge_ref_mismatch', now);
    } else if (!(await linkRef(this.d.db, { entityType: CHARGE_ENTITY, entityId: row.id, provider: this.d.provider, externalId: answer.chargeRef }))) {
      // false is also "this very link is already there" (a concurrent replay of the same answer); anything else is a different charge
      if ((await refOf(this.d.db, CHARGE_ENTITY, row.id, this.d.provider)) !== answer.chargeRef) return this.finalise(row, 'charge_ref_mismatch', now);
    }
    if (answer.amount.minor !== amount.minor || answer.amount.currency !== amount.currency) return this.finalise(row, 'amount_mismatch', now, answer.amount);
    return answer.status === 'rejected'
      ? { status: 'rejected', authorizationId: row.authorization_id, chargeRef: answer.chargeRef, amount: answer.amount, reason: answer.reason, replayed: true }
      : { status: answer.status, authorizationId: row.authorization_id, chargeRef: answer.chargeRef, amount: answer.amount, replayed: true };
  }
}

function asReason(v: string | undefined, fallback: FeeChargeUnconfirmedReason): FeeChargeUnconfirmedReason {
  return v !== undefined && UNCONFIRMED_REASONS.includes(v) ? (v as FeeChargeUnconfirmedReason) : fallback;
}
