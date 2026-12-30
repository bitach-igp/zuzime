// Risk tier changes (T-1911, REQ-ADM-007): a member's tier (ops.risk_tier, which decides the monthly send limit) goes up or
// down only when one compliance person proposes it with a reason and a different one approves (approval kind
// `risk_tier_change`, neither of them the member). One proposal is open per member, and it lives 7 days.
//
// A raise is refused, at the proposal and again at the approval, while any code of `RaiseBlock` holds; a closed account
// stops a lowering too. Each step is ONE transaction with its audit row, so a failure leaves no part of it.
//
// LOCK ORDER (left to right, held to the commit): the member's identity.user_account row `for update` (as a closure and a
// recovery take it) -> the proposal's ops.approval_request row -> member-send-limit:{party} (approval only; both send rails
// take it, so a send is judged before the change or after it) -> the audit chain.
import { DomainError, isUuidShape, money, uuidv7, type Money } from '@zuz/domain';
import { ownApprovalNote } from '../approvals/own-approval.ts';
import type { ApprovalRequest, ApprovalService, ApprovalStatus, Approver } from '../approvals/service.ts';
import type { AuditService } from '../audit/service.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { lockMemberLimit, type P2pLimitService, type RiskTier } from './limits.ts';

export const RISK_TIER_FLAG = 'compliance.riskTierChange';
const KIND = 'risk_tier_change';
const TIERS: readonly RiskTier[] = ['new', 'standard', 'trusted'];
/** The cases that stop a raise until compliance clears them. */
const ALERT_KINDS = ['sanctions_hit', 'structuring', 'velocity', 'kyc_manual_review'] as const;
/** The approved identity checks that carry a raise to each tier. */
const KYC_FOR: Readonly<Record<Exclude<RiskTier, 'new'>, readonly string[]>> = { standard: ['T1', 'T2'], trusted: ['T2'] };
const TTL_MS = 7 * 86_400_000;
const MAX_REASON = 500;

export type RaiseBlock = 'account_closed' | 'recovery_hold' | 'open_alert' | 'kyc_level';

export interface RiskTierProposal {
  id: string;
  partyId: string;
  from: RiskTier;
  to: RiskTier;
  reason: string;
  proposedBy: string;
  status: ApprovalStatus;
  expiresAt: string;
}

export interface RiskTierView {
  tier: RiskTier;
  setBy?: string;
  reason?: string;
  setAt?: string;
  /** The monthly send limit of each tier. */
  limits: Record<RiskTier, { ILS: Money; USD: Money }>;
  /** What stops a raise to the next tier now; empty for `trusted`. */
  raiseBlockedBy: RaiseBlock[];
  open?: RiskTierProposal;
}

interface Payload {
  partyId: string;
  from: RiskTier;
  to: RiskTier;
  reason: string;
}

const payloadOf = (r: ApprovalRequest): Payload => r.payload as unknown as Payload;
const proposal = (r: ApprovalRequest): RiskTierProposal => {
  const p = payloadOf(r);
  return { id: r.id, partyId: p.partyId, from: p.from, to: p.to, reason: p.reason, proposedBy: r.requestedBy, status: r.status, expiresAt: r.expiresAt };
};
const reasonOf = (v: unknown): string => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s || s.length > MAX_REASON) throw new DomainError('VALIDATION_FAILED', `reason must be 1 to ${MAX_REASON} characters`);
  return s;
};
/** The audit service wants a Database; inside a transaction the client is the transaction. */
const inTx = (tx: SqlClient): Database => ({ query: tx.query, transaction: async (fn) => fn(tx) });
/** True for an active staff account that holds the compliance role now. */
const isLiveCompliance = async (tx: SqlClient, staffId: string): Promise<boolean> => {
  const r = await tx.query(
    `select 1 from identity.staff_account a where a.id = $1 and a.status = 'active'
        and exists (select 1 from identity.staff_role r where r.staff_id = a.id and r.role = 'compliance' and r.revoked_at is null)`,
    [staffId],
  );
  return r.rows.length > 0;
};
const noMember = (): DomainError => new DomainError('NOT_FOUND', 'Member not found');

export class RiskTierChange {
  private readonly d: { db: Database; approvals: ApprovalService; audit: AuditService; limits: P2pLimitService; flags: FeatureFlags };
  constructor(d: { db: Database; approvals: ApprovalService; audit: AuditService; limits: P2pLimitService; flags: FeatureFlags }) {
    this.d = d;
  }

  async view(partyId: string, now: Date): Promise<RiskTierView> {
    await this.requireOn();
    const id = this.memberId(partyId);
    const user = await this.d.db.query<{ status: string }>('select status::text as status from identity.user_account where party_id = $1', [id]);
    if (!user.rows[0]) throw noMember();
    const row = (await this.d.db.query<{ tier: RiskTier; set_by: string; reason: string; updated_at: string | Date }>('select tier, set_by, reason, updated_at from ops.risk_tier where party_id = $1', [id])).rows[0];
    const tier = await this.d.limits.tierOf(id);
    const rows = await this.d.db.query<{ tier: RiskTier; currency: 'ILS' | 'USD'; minor: string }>('select tier, currency::text as currency, p2p_monthly_minor::text as minor from ops.risk_limit');
    const limitOf = (t: RiskTier, c: 'ILS' | 'USD'): Money => money(BigInt(rows.rows.find((r) => r.tier === t && r.currency === c)?.minor ?? '0'), c);
    const next = TIERS[TIERS.indexOf(tier) + 1];
    const open = (await this.openProposals(this.d.db, now, id))[0];
    return {
      tier,
      ...(row ? { setBy: row.set_by, reason: row.reason, setAt: new Date(row.updated_at).toISOString() } : {}),
      limits: Object.fromEntries(TIERS.map((t) => [t, { ILS: limitOf(t, 'ILS'), USD: limitOf(t, 'USD') }])) as RiskTierView['limits'],
      raiseBlockedBy: next ? await this.raiseBlocks(this.d.db, id, user.rows[0].status, next, now) : [],
      ...(open ? { open } : {}),
    };
  }

  /** The open proposals, oldest first. */
  async list(now: Date): Promise<RiskTierProposal[]> {
    await this.requireOn();
    return this.openProposals(this.d.db, now);
  }

  /** One compliance person proposes; nothing changes until another approves. With a key, a retry answers the proposal it made. */
  async propose(partyId: string, to: unknown, reason: unknown, by: Approver, now: Date, idempotencyKey?: string): Promise<RiskTierProposal> {
    await this.requireOn();
    const why = reasonOf(reason);
    const tier = TIERS.find((t) => t === to);
    if (!tier) throw new DomainError('VALIDATION_FAILED', `tier must be one of ${TIERS.join(', ')}`);
    const id = this.memberId(partyId);
    return this.d.db.transaction(async (tx) => {
      const status = await this.lockAccount(tx, id);
      const subject = `risk-tier:${id}:${idempotencyKey ?? uuidv7(now)}`;
      const made = await this.d.approvals.find(KIND, subject, tx);
      if (made) {
        const p = proposal(made);
        if (p.to !== tier || p.reason !== why || p.proposedBy !== by.partyId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key proposed a different change');
        // A late decision is refused and its `expired` rolls back with this service's transaction, so the row stays open:
        // a read judges it by its time.
        const open = p.status === 'pending' || p.status === 'awaiting_second_approval';
        return open && Date.parse(p.expiresAt) <= now.getTime() ? { ...p, status: 'expired' } : p;
      }
      const from = await this.d.limits.tierOf(id, tx);
      if (from === tier) throw new DomainError('VALIDATION_FAILED', `The member is already ${tier}`);
      await this.requireAllowed(tx, id, status, from, tier, now);
      if ((await this.openProposals(tx, now, id)).length > 0) throw new DomainError('IDEMPOTENCY_CONFLICT', 'A change of this member\'s risk level is already open');
      const payload: Payload = { partyId: id, from, to: tier, reason: why };
      const req = await this.d.approvals.request({ kind: KIND, subject, scope: 'platform', requestedBy: by, payload: { ...payload }, ttlMs: TTL_MS }, now, { tx });
      const open = await this.d.approvals.decide(req.id, by, 'approve', now, { expectedKind: KIND, reason: 'proposed', tx });
      await this.d.audit.record({ actorId: by.partyId, actorRole: by.role, action: 'risk_tier.proposed', subject: id, reason: why, payload: { from, to: tier, requestId: open.id } }, now, inTx(tx));
      return proposal(open);
    });
  }

  /** The second person's approval moves the tier. Everything a raise needs is read again here, under the locks. */
  async approve(requestId: string, by: Approver, now: Date): Promise<RiskTierProposal> {
    await this.requireOn();
    const { partyId } = payloadOf(await this.proposalRequest(requestId));
    return this.d.db.transaction(async (tx) => {
      const status = await this.lockAccount(tx, partyId);
      const req = await this.d.approvals.decide(requestId, by, 'approve', now, {
        expectedKind: KIND,
        tx,
        // Runs with the proposal's row locked and after the role rules, before the decision is written.
        check: async (row, t) => {
          const p = payloadOf(row);
          // Read without a lock: a suspension takes the person's open requests before the staff row, so it and this approval take
          // turns on the proposal's row; a role change not yet committed counts as after it.
          if (!(await isLiveCompliance(t, row.requestedBy))) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The person who proposed this no longer works in compliance: reject it and propose it again');
          await lockMemberLimit(t, partyId);
          if ((await this.d.limits.tierOf(partyId, t)) !== p.from) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The member\'s risk level changed since this was proposed');
          await this.requireAllowed(t, partyId, status, p.from, p.to, now);
        },
      });
      if (req.status !== 'approved') return proposal(req);
      const p = payloadOf(req);
      await this.d.limits.setTier(partyId, p.to, by.partyId, p.reason, now, tx);
      await this.d.audit.record({ actorId: by.partyId, actorRole: by.role, action: 'risk_tier.approved', subject: partyId, reason: p.reason, before: { tier: p.from }, after: { tier: p.to }, payload: { from: p.from, to: p.to, requestId: req.id, proposedBy: req.requestedBy, ...ownApprovalNote(req.requestedBy, by) } }, now, inTx(tx));
      return proposal(req);
    });
  }

  /** The second person turns a proposal down; the tier stays. */
  async reject(requestId: string, reason: unknown, by: Approver, now: Date): Promise<RiskTierProposal> {
    await this.requireOn();
    const why = reasonOf(reason);
    const { partyId } = payloadOf(await this.proposalRequest(requestId));
    return this.d.db.transaction(async (tx) => {
      await this.lockAccount(tx, partyId);
      const req = await this.d.approvals.decide(requestId, by, 'reject', now, { expectedKind: KIND, reason: why, tx });
      const p = payloadOf(req);
      await this.d.audit.record({ actorId: by.partyId, actorRole: by.role, action: 'risk_tier.rejected', subject: partyId, reason: why, payload: { from: p.from, to: p.to, requestId: req.id, proposedBy: req.requestedBy } }, now, inTx(tx));
      return proposal(req);
    });
  }

  /** FEATURE_OFF while the flag is off; a caller with input of its own asks before it reads that input. */
  async requireOn(): Promise<void> {
    if (!(await this.d.flags.isOn(RISK_TIER_FLAG))) throw new DomainError('FEATURE_OFF', 'Risk level changes are not enabled');
  }

  private memberId(partyId: string): string {
    if (!isUuidShape(partyId)) throw noMember();
    return partyId.toLowerCase();
  }

  private async lockAccount(tx: SqlClient, partyId: string): Promise<string> {
    const r = await tx.query<{ status: string }>('select status::text as status from identity.user_account where party_id = $1 for update', [partyId]);
    if (!r.rows[0]) throw noMember();
    return r.rows[0].status;
  }

  private async proposalRequest(requestId: string): Promise<ApprovalRequest> {
    const r = isUuidShape(requestId) ? await this.d.approvals.get(requestId) : undefined;
    if (!r || r.kind !== KIND) throw new DomainError('NOT_FOUND', 'Risk level proposal not found');
    return r;
  }

  private async openProposals(client: SqlClient, now: Date, partyId?: string): Promise<RiskTierProposal[]> {
    const r = await client.query<{ id: string }>(
      `select id from ops.approval_request where kind = 'risk_tier_change' and status in ('pending', 'awaiting_second_approval') and expires_at > $1
          and ($2::text is null or payload->>'partyId' = $2) order by created_at, id`,
      [now, partyId ?? null],
    );
    const out: RiskTierProposal[] = [];
    for (const { id } of r.rows) out.push(proposal((await this.d.approvals.get(id, client))!));
    return out;
  }

  private async requireAllowed(tx: SqlClient, partyId: string, status: string, from: RiskTier, to: RiskTier, now: Date): Promise<void> {
    const raise = TIERS.indexOf(to) > TIERS.indexOf(from);
    const blockedBy: RaiseBlock[] = raise ? await this.raiseBlocks(tx, partyId, status, to as Exclude<RiskTier, 'new'>, now) : status === 'closed' ? ['account_closed'] : [];
    if (blockedBy.length > 0) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The member\'s risk level cannot be changed now', { blockedBy });
  }

  private async raiseBlocks(client: SqlClient, partyId: string, status: string, to: RiskTier, now: Date): Promise<RaiseBlock[]> {
    const out: RaiseBlock[] = [];
    if (status === 'closed') out.push('account_closed');
    const hold = await client.query('select 1 from identity.restriction where party_id = $1 and until > $2', [partyId, now]);
    if (hold.rows.length > 0) out.push('recovery_hold');
    // A case reads as cleared as the alerts queue reads it: by its disposition, else by a case closed elsewhere.
    const alert = await client.query(
      `select 1 from ops.case where kind = any($2::text[]) and lower(payload->>'partyId') = $1
          and coalesce(disposition, case when status in ('resolved', 'dismissed') then 'cleared' else 'open' end) <> 'cleared' limit 1`,
      [partyId, [...ALERT_KINDS]],
    );
    if (alert.rows.length > 0) out.push('open_alert');
    if (to !== 'new') {
      const checked = await client.query(`select 1 from identity.kyc_session where party_id = $1 and status = 'approved' and tier = any($2::text[]) limit 1`, [partyId, [...KYC_FOR[to]]]);
      if (checked.rows.length === 0) out.push('kyc_level');
    }
    return out;
  }
}
