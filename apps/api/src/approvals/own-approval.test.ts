// T-2322 (TST-ADM-002, TST-AUTH-011, TST-INS-004): where one Zuz person may approve their own proposal. Every kind in every deployment, on the
// approval service; each kind's own screen-level path is in the test file of its service.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { ApprovalService, type ApprovalKind, type ApprovalRequest, type Approver } from './service.ts';
import { mayApproveOwn } from './own-approval.ts';
import { roleStanding } from './standing.ts';

const NOW = new Date('2026-12-30T09:00:00Z');
const LATER = new Date('2026-12-30T09:05:00Z');
const ALONE_IN = ['local', 'preview', 'test', 'staging'];
const TWO_IN = ['prod', 'production', 'development', 'Staging', '', undefined];
/** The kinds Zuz staff decide, and the role each takes. */
const STAFF_KINDS: [ApprovalKind, string][] = [
  ['flag_flip', 'admin'], ['provider_binding', 'admin'], ['staff_grant', 'admin'], ['credit_limit', 'admin'], ['legal_publish', 'admin'],
  ['kyb_decision', 'compliance'], ['risk_tier_change', 'compliance'],
  ['ledger_correction', 'finance'], ['fx_rate', 'finance'], ['fx_conversion_end', 'finance'], ['institution_deposit', 'finance'], ['price_rule', 'finance'],
  ['plan_version', 'finance'], ['addon_resolution', 'finance'], ['closure_refund', 'finance'], ['payout_end', 'finance'], ['topup_end', 'finance'],
];
/** The two kinds whose proposal is not itself an approval: two other people approve them in production. */
const NO_FIRST = ['ledger_correction', 'fx_conversion_end'];

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => db.close());

const service = (appEnv: string | undefined) => new ApprovalService(db, undefined, appEnv);
/** A request as its own service leaves it: with the proposer's approval recorded, for the kinds that count it. */
async function proposed(approvals: ApprovalService, kind: ApprovalKind, by: Approver, over: { scope?: string; amount?: ReturnType<typeof money> } = {}): Promise<ApprovalRequest> {
  const r = await approvals.request({ kind, subject: `t2322:${uuidv7()}`, scope: over.scope ?? 'platform', requestedBy: by, payload: {}, ...(over.amount ? { amount: over.amount } : {}) }, NOW);
  return r.approvals > 0 || NO_FIRST.includes(kind) ? r : approvals.decide(r.id, by, 'approve', NOW, { expectedKind: kind, reason: 'proposed' });
}
const decisions = async (id: string) => (await db.query<{ decided_by: string }>('select decided_by from ops.approval_decision where request_id = $1', [id])).rows.map((r) => r.decided_by);
const who = (role: string): Approver => ({ partyId: uuidv7(), role });

describe('the proposer approves their own proposal (T-2322)', () => {
  it.each(STAFF_KINDS)('%s: allowed where the deployment is stated as local, preview, test or staging', async (kind, role) => {
    for (const appEnv of ALONE_IN) {
      const approvals = service(appEnv);
      const by = who(role);
      const r = await proposed(approvals, kind, by);
      // Proposing is never approving: the request waits for a press of its own.
      expect(r, appEnv).toMatchObject({ status: 'awaiting_second_approval', approvals: NO_FIRST.includes(kind) ? 0 : 1 });
      let seen: ApprovalRequest | undefined;
      const done = await approvals.decide(r.id, by, 'approve', NOW, { expectedKind: kind, check: async (row) => void (seen = row) });
      expect(done.status, appEnv).toBe('approved');
      expect(seen!.approvals + 1, 'the check reads that this approval completes it').toBeGreaterThanOrEqual(seen!.required);
      expect(await decisions(r.id)).toEqual([by.partyId]);
      await expect(approvals.decide(r.id, by, 'approve', NOW, { expectedKind: kind })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    }
  });

  it.each(STAFF_KINDS)('%s: refused in prod, in development and where nothing known is stated; a second person then completes it', async (kind, role) => {
    for (const appEnv of TWO_IN) {
      const approvals = service(appEnv);
      const by = who(role);
      const r = await proposed(approvals, kind, by);
      await expect(approvals.decide(r.id, by, 'approve', NOW, { expectedKind: kind }), String(appEnv)).rejects.toMatchObject({ code: expect.stringMatching(/^(FORBIDDEN|IDEMPOTENCY_CONFLICT)$/) });
      expect((await approvals.get(r.id))!.status).toBe('awaiting_second_approval');
      const others = NO_FIRST.includes(kind) ? 2 : 1;
      for (let i = 0; i < others; i++) await approvals.decide(r.id, who(role), 'approve', NOW, { expectedKind: kind });
      expect(await approvals.get(r.id)).toMatchObject({ status: 'approved', approvals: 2 });
    }
  });

  it.each(STAFF_KINDS)('%s: in staging the role rule still holds, and another person approves as before', async (kind, role) => {
    const approvals = service('staging');
    const by = who(role);
    const r = await proposed(approvals, kind, by);
    await expect(approvals.decide(r.id, { ...by, role: 'support' }, 'approve', NOW, { expectedKind: kind })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const next = await approvals.decide(r.id, who(role), 'approve', NOW, { expectedKind: kind });
    // Of a kind that takes two others, one other person is still not enough.
    expect(next.status).toBe(NO_FIRST.includes(kind) ? 'awaiting_second_approval' : 'approved');
  });
});

describe('what stays two people everywhere (T-2322)', () => {
  it('a Zuz staff change: the proposer is refused in every deployment (REQ-AUTH-011)', async () => {
    for (const appEnv of [...ALONE_IN, ...TWO_IN]) {
      const approvals = service(appEnv);
      const by = who('admin');
      const r = await proposed(approvals, 'zuz_staff_change', by);
      await expect(approvals.decide(r.id, by, 'approve', NOW, { expectedKind: 'zuz_staff_change' }), String(appEnv)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect((await approvals.get(r.id))!.status).toBe('awaiting_second_approval');
    }
  });

  it('an institution\'s own approvals: a role it grants, an allowance run and a payout over the threshold', async () => {
    const approvals = service('staging');
    const cases: [ApprovalKind, Approver, { scope: string; amount?: ReturnType<typeof money> }][] = [
      ['staff_grant', who('org_admin'), { scope: 'institution:x' }],
      ['staff_grant', who('org_admin'), { scope: 'platform' }],
      ['staff_grant', who('admin'), { scope: 'institution:x' }],
      ['allowance_run', who('finance'), { scope: 'x', amount: money(900_000n, 'ILS') }],
      ['payout', who('finance'), { scope: 'x', amount: money(900_000n, 'ILS') }],
    ];
    for (const [kind, by, over] of cases) {
      const r = await proposed(approvals, kind, by, over);
      await expect(approvals.decide(r.id, by, 'approve', NOW, { expectedKind: kind }), `${kind} ${by.role} ${over.scope}`).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect((await approvals.get(r.id))!.status).toBe('awaiting_second_approval');
    }
  });

  it('the member a risk level change is about never approves it, their own proposal included', async () => {
    const approvals = service('staging');
    const by = who('compliance');
    const r = await approvals.request({ kind: 'risk_tier_change', subject: `t2322:${uuidv7()}`, scope: 'platform', requestedBy: by, payload: { partyId: by.partyId } }, NOW);
    await expect(approvals.decide(r.id, by, 'approve', NOW, { expectedKind: 'risk_tier_change' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('somebody else\'s proposal is not one\'s own', () => {
    expect(mayApproveOwn('staging', { kind: 'flag_flip', scope: 'platform', requestedBy: uuidv7() }, who('admin'))).toBe(false);
  });
});

describe('the role is read when the proposer approves (T-2124, T-2322)', () => {
  it('a proposer who lost the role since is refused, and the request stays open', async () => {
    const approvals = new ApprovalService(db, roleStanding, 'staging');
    const by = who('admin');
    await db.query(`insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at) values ($1, 'T-2322', $2, $2, 'active', 'invite', $3, $3)`, [by.partyId, Buffer.from(by.partyId), NOW]);
    await db.query(`insert into identity.staff_role (id, staff_id, role, granted_at) values ($1, $2, 'admin', $3)`, [uuidv7(), by.partyId, NOW]);
    const r = await proposed(approvals, 'flag_flip', by);
    await db.query('update identity.staff_role set revoked_at = $2 where staff_id = $1', [by.partyId, NOW]);
    await expect(approvals.decide(r.id, by, 'approve', NOW, { expectedKind: 'flag_flip' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await approvals.get(r.id))!.status).toBe('awaiting_second_approval');
    await db.query('update identity.staff_role set revoked_at = null where staff_id = $1', [by.partyId]);
    expect((await approvals.decide(r.id, by, 'approve', NOW, { expectedKind: 'flag_flip' })).status).toBe('approved');
  });
});

describe('who gave the approval that completed a request (T-2322)', () => {
  it.each(STAFF_KINDS)('%s: the proposer, or the other person, as recorded; nobody while it is open', async (kind, role) => {
    const approvals = service('staging');
    const [by, other] = [who(role), who(role)];
    const own = await proposed(approvals, kind, by);
    expect(await approvals.completedBy(own.id)).toBeUndefined();
    await approvals.decide(own.id, by, 'approve', LATER, { expectedKind: kind });
    expect(await approvals.completedBy(own.id)).toBe(by.partyId);

    const two = await proposed(approvals, kind, by);
    if (NO_FIRST.includes(kind)) await approvals.decide(two.id, who(role), 'approve', NOW, { expectedKind: kind });
    await approvals.decide(two.id, other, 'approve', LATER, { expectedKind: kind });
    expect(await approvals.completedBy(two.id)).toBe(other.partyId);
  });

  it('another person approved without the role, and the proposer then completed it: the proposer', async () => {
    const [by, gone] = [who('admin'), who('admin')];
    // Only the proposer holds the role, so the other approval is recorded and does not count.
    const approvals = new ApprovalService(db, async (_tx, _r, given) => given.filter((a) => a.partyId === by.partyId), 'staging');
    const r = await proposed(approvals, 'price_rule', { ...by, role: 'finance' });
    expect((await approvals.decide(r.id, { ...gone, role: 'finance' }, 'approve', NOW, { expectedKind: 'price_rule' })).status).toBe('awaiting_second_approval');
    expect((await approvals.decide(r.id, { ...by, role: 'finance' }, 'approve', LATER, { expectedKind: 'price_rule' })).status).toBe('approved');
    expect(await approvals.completedBy(r.id)).toBe(by.partyId);
  });
});
