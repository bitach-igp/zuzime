// T-2322 (TST-ADM-002, TST-AUTH-011): in staging and preview each console page offers a person Approve on their own proposal and says so; in
// production, and with no known environment, none does. The real pages run over the seeded data; only the data, the config and the actor are given.
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { money } from '@zuz/domain';
import AddonOrderPage from '../../app/addon-orders/[orderId]/page.tsx';
import CataloguePage from '../../app/catalogue/page.tsx';
import ClosureRefundPage from '../../app/closure-refunds/[refundId]/page.tsx';
import RiskTierPage from '../../app/customers/[id]/risk-tier/page.tsx';
import { POST as postRiskTier } from '../../app/customers/[id]/risk-tier/actions/route.ts';
import CreditLimitsPage from '../../app/institutions/[id]/credit-limits/page.tsx';
import { POST as postCreditLimit } from '../../app/institutions/[id]/credit-limits/actions/route.ts';
import KybPage from '../../app/institutions/[id]/kyb/page.tsx';
import InstitutionPage from '../../app/institutions/[id]/page.tsx';
import PayoutAccountsPage from '../../app/institutions/[id]/payout-accounts/page.tsx';
import StaffPage from '../../app/institutions/[id]/staff/page.tsx';
import CorrectionsPage from '../../app/ledger/corrections/page.tsx';
import LegalPage from '../../app/legal/page.tsx';
import OpsCasePage from '../../app/ops/[caseId]/page.tsx';
import HeldPayoutsPage from '../../app/payouts/held/page.tsx';
import PlansPage from '../../app/plans/page.tsx';
import FlagPage from '../../app/providers/[key]/page.tsx';
import RatesPage from '../../app/rates/page.tsx';
import TeamPage from '../../app/team/page.tsx';
import { memoryAdminData, MEMORY_TEAM } from '../data/memory.ts';
import type { AdminActor, AdminData } from '../data/types.ts';
import { ownApprovalAllowed, ownApprovalHere, OWN_APPROVAL_WORDS } from './own-approval.ts';

const held = vi.hoisted(() => ({ data: undefined as unknown as AdminData, actor: undefined as unknown as AdminActor }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => held.data }));
vi.mock('./actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => held.actor }));
vi.mock('../config.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getConfig: () => ({ ADMIN_ENVIRONMENT: process.env['ADMIN_ENVIRONMENT'], ADMIN_DATA: 'memory' }) }));
afterEach(() => vi.unstubAllEnvs());

const YESHIVA = '01932e5a-0000-7000-8000-0000000000f1';
const KOLLEL = '01932e5a-0000-7000-8000-0000000000f2';
const MEMBER = '01932e5a-0000-7000-8000-000000000001';
const ORDER = '01932e5a-0000-7000-8000-00000000ad01';
const REFUND = '01932e5a-0000-7000-8000-00000000cf01';
const PAYOUT = '01932e5a-0000-7000-8000-00000000fa01';
const FLAG = 'auth.passkey.primary';
const RISK_FLAG = 'compliance.riskTierChange';
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();

type Rendered = Promise<ReactNode>;
const at = <P extends Record<string, string>>(page: (p: { params: Promise<P>; searchParams: Promise<Record<string, string>> }) => Rendered, params: P) => () => page({ params: Promise.resolve(params), searchParams: Promise.resolve({}) });
const list = (page: (p: { searchParams: Promise<Record<string, string>> }) => Rendered) => () => page({ searchParams: Promise.resolve({}) });

interface Case {
  name: string;
  role: string;
  page: (data: AdminData) => Rendered;
  /** Proposes as `by` and answers how the same person then approves it, and turns it down where the console has that. */
  propose: (d: AdminData, by: AdminActor) => Promise<{ approve: () => Promise<unknown>; reject?: () => Promise<unknown> }>;
}
const now = () => new Date();
const CASES: Case[] = [
  {
    name: 'flag flip', role: 'admin', page: at(FlagPage, { key: FLAG }),
    propose: async (d, by) => (await d.proposeFlip(FLAG, false, by, now()), { approve: () => d.approveFlip(FLAG, by, now()) }),
  },
  {
    name: 'legal text', role: 'admin', page: list(LegalPage),
    propose: async (d, by) => {
      const p = await d.proposeLegalDocument({ docKey: 'funder', title: { en: 'T', he: 'ת' }, body: { en: 'B', he: 'ב' }, material: false, effectiveAt: inDays(30) }, by, now());
      return { approve: () => d.approveLegalDocument(p.id, by, now()) };
    },
  },
  {
    name: 'credit limit', role: 'admin', page: at(CreditLimitsPage, { id: KOLLEL }),
    propose: async (d, by) => {
      const p = await d.proposeCreditLimit(KOLLEL, { limit: money(100_000n, 'ILS'), reason: 'why', key: 'form-key-1' }, by, now());
      return { approve: () => d.approveCreditLimit(p.id, by, now()) };
    },
  },
  {
    name: 'institution role', role: 'admin', page: at(StaffPage, { id: YESHIVA }),
    propose: async (d, by) => {
      const r = await d.assignInstitutionStaff(YESHIVA, { partyId: MEMBER, role: 'finance', reason: 'Hired' }, 'form-key-1', by, now());
      return { approve: () => d.approveStaffGrant(r.grant!.id, by, now()) };
    },
  },
  {
    name: 'KYB decision', role: 'compliance', page: at(KybPage, { id: YESHIVA }),
    propose: async (d, by) => {
      await d.disposeKybCheck('kyb-c-sanctions-kyb-p-2', 'false_positive', 'Another person', by, now());
      await d.decideKyb(YESHIVA, { status: 'approved', risk: 'high', reasons: ['Checked'], key: 'form-key-1' }, by, now());
      const id = (await d.getKyb(YESHIVA, by))!.pendingApproval!.id;
      return { approve: () => d.approveKybDecision(id, by, now()) };
    },
  },
  {
    name: 'payout account', role: 'compliance', page: at(PayoutAccountsPage, { id: YESHIVA }),
    propose: async (d, by) => {
      const a = await d.recordPayoutAccount(YESHIVA, { iban: 'IL620108000000099999999', holderName: (await d.getInstitution(YESHIVA, by))!.name, evidenceRef: 'letter', key: 'form-key-1' }, by, now());
      return { approve: () => d.approvePayoutAccount(a.id, by, now()) };
    },
  },
  {
    name: 'risk level', role: 'compliance', page: at(RiskTierPage, { id: MEMBER }),
    propose: async (d, by) => {
      const to = (await d.getRiskTier(MEMBER, by))!.tier === 'new' ? 'standard' : 'new';
      const p = await d.proposeRiskTier(MEMBER, { tier: to, reason: 'why', key: 'form-key-1' }, by, now());
      return { approve: () => d.approveRiskTier(p.id, by, now()), reject: () => d.rejectRiskTier(p.id, 'no', by, now()) };
    },
  },
  {
    name: 'institution deposit', role: 'finance', page: at(InstitutionPage, { id: YESHIVA }),
    propose: async (d, by) => {
      const x = await d.recordDeposit(YESHIVA, { amount: money(5_000n, 'ILS'), rail: 'masav', bankReference: 'T2322', valueDate: '2026-12-01', key: 'form-key-1' }, by, now());
      return { approve: () => d.decideDeposit(x.id, 'approve', by, undefined, now()), reject: () => d.decideDeposit(x.id, 'reject', by, 'no', now()) };
    },
  },
  {
    name: 'club rate', role: 'finance', page: list(RatesPage),
    propose: async (d, by) => {
      const r = await d.proposeFxRate({ mid: '3.71', reason: 'why' }, by, now());
      return { approve: () => d.approveFxRate(r.id, by, now()) };
    },
  },
  {
    name: 'price rule', role: 'finance', page: list(CataloguePage),
    propose: async (d, by) => {
      const r = await d.proposePriceRule({ kind: 'esim', provider: 'airalo', skuPattern: '^IL-', marginBps: 100, floor: money(0n, 'USD'), roundTo99: true, priority: 1, reason: 'why' }, by, now());
      return { approve: () => d.decidePriceRule(r.id, 'approve', by, undefined, now()) };
    },
  },
  {
    name: 'plan version', role: 'finance', page: list(PlansPage),
    propose: async (d, by) => {
      const v = await d.proposePlanVersion({ planCode: 'club-t2322', name: 'T', market: 'IL', price: money(1_000n, 'ILS'), termMonths: 10, entitlements: {}, fxMarkupBps: 75, reason: 'why' }, by, now());
      return { approve: () => d.decidePlanVersion(v.planCode, v.version, 'approve', by, undefined, now()) };
    },
  },
  {
    name: 'ledger correction', role: 'finance', page: list(CorrectionsPage),
    propose: async (d, by) => {
      const c = await d.proposeLedgerCorrection({ journalId: '01932e5a-0000-7000-8000-0000000e3005', reason: 'why', key: 'form-key-1' }, by, now());
      return { approve: () => d.approveLedgerCorrection(c.id, by, now()) };
    },
  },
  {
    name: 'conversion end', role: 'finance', page: async (d) => at(OpsCasePage, { caseId: (await d.listOpsCases({ kind: 'fx_conversion_unclear' }, held.actor))[0]!.id })(),
    propose: async (d, by) => {
      const c = (await d.listOpsCases({ kind: 'fx_conversion_unclear' }, by))[0]!;
      const e = await d.proposeFxConversionEnd({ transferId: String(c.payload['transferId']), vendorFilled: false, statementReference: 'ST-9', reason: 'why', key: 'form-key-1' }, by, now());
      return { approve: () => d.approveFxConversionEnd(e.id, by, now()) };
    },
  },
  {
    name: 'eSIM settlement', role: 'finance', page: () => AddonOrderPage({ params: Promise.resolve({ orderId: ORDER }), searchParams: Promise.resolve({ market: 'IL' }) }),
    propose: async (d, by) => {
      const input = { orderId: ORDER, market: 'IL' as const, key: 'form-key-1' };
      const { id } = await d.proposeAddonResolution({ ...input, note: 'none listed', outcome: 'not_purchased' }, by, now());
      return { approve: () => d.approveAddonResolution({ ...input, key: 'form-key-2', proposalId: id }, by, now()), reject: () => d.rejectAddonResolution({ ...input, key: 'form-key-3', proposalId: id, reason: 'no' }, by, now()) };
    },
  },
  {
    name: 'closure refund', role: 'finance', page: () => ClosureRefundPage({ params: Promise.resolve({ refundId: REFUND }), searchParams: Promise.resolve({ market: 'IL' }) }),
    propose: async (d, by) => {
      const input = { refundId: REFUND, market: 'IL' as const, key: 'form-key-1' };
      const { id } = await d.proposeClosureRefundResolution({ ...input, outcome: 'not_paid' }, by, now());
      return { approve: () => d.approveClosureRefundResolution({ ...input, key: 'form-key-2', proposalId: id }, by, now()), reject: () => d.rejectClosureRefundResolution({ ...input, key: 'form-key-3', proposalId: id, reason: 'no' }, by, now()) };
    },
  },
  {
    name: 'held payout', role: 'finance', page: list(HeldPayoutsPage),
    propose: async (d, by) => {
      const input = { payoutId: PAYOUT, market: 'IL' as const, key: 'form-key-1' };
      const { id } = await d.proposePayoutEnd({ ...input, outcome: 'not_paid' }, by, now());
      return { approve: () => d.approvePayoutEnd({ ...input, key: 'form-key-2', proposalId: id }, by, now()), reject: () => d.rejectPayoutEnd({ ...input, key: 'form-key-3', proposalId: id, reason: 'no' }, by, now()) };
    },
  },
];

const approveButtons = (html: string) => html.match(/<button[^>]*>\s*Approve\b/g)?.length ?? 0;
const html = async (c: Case, environment: string) => {
  vi.stubEnv('ADMIN_ENVIRONMENT', environment);
  return renderToStaticMarkup(await c.page(held.data));
};
async function seeded(c: Case, ownApproval: boolean) {
  held.data = memoryAdminData({ t2People: ['kyb-p-1'], checklistEnforced: false, ownApproval });
  const admins = [MEMORY_TEAM.danaAdmin, MEMORY_TEAM.eliAdmin].map((subject) => ({ subject, roles: ['admin'] }));
  if (c.name === 'risk level') {
    await held.data.proposeFlip(RISK_FLAG, true, admins[0]!, now());
    await held.data.approveFlip(RISK_FLAG, admins[1]!, now());
  }
  held.actor = { subject: 'person-t2322', roles: [c.role] };
  return c.propose(held.data, held.actor);
}

describe('where the console offers one\'s own approval (T-2322)', () => {
  it('preview and staging, and local on the seeded data; nowhere else', () => {
    for (const data of ['api', 'memory', undefined]) {
      for (const e of ['preview', 'staging']) expect(ownApprovalAllowed(e, data)).toBe(true);
      for (const e of ['production', 'prod', 'development', 'Staging', '', undefined]) expect(ownApprovalAllowed(e, data), String(e)).toBe(false);
    }
    expect([ownApprovalAllowed('local', 'memory'), ownApprovalAllowed('local', 'api'), ownApprovalAllowed('local', undefined)]).toEqual([true, false, false]);
    vi.stubEnv('ADMIN_ENVIRONMENT', undefined);
    expect(ownApprovalHere()).toBe(false);
  });

  it.each(CASES)('$name: the page offers the proposer Approve in staging, with the reason in words, and not in production', async (c) => {
    await seeded(c, false);
    const [production, staging] = [await html(c, 'production'), await html(c, 'staging')];
    expect([production.includes(OWN_APPROVAL_WORDS), staging.split(OWN_APPROVAL_WORDS).length - 1]).toEqual([false, 1]);
    expect(approveButtons(staging) - approveButtons(production)).toBe(1);
    // Turning down is as it was: no page gives the proposer more ways to do it.
    expect(staging.match(/<button[^>]*>\s*(Reject|Turn down|Withdraw)\b/g)).toEqual(production.match(/<button[^>]*>\s*(Reject|Turn down|Withdraw)\b/g));
  });

  it.each(CASES)('$name: the seeded data takes it where the console offers it, and refuses it elsewhere', async (c) => {
    const two = await seeded(c, false);
    await expect(two.approve()).rejects.toMatchObject({ code: expect.stringMatching(/^(SAME_APPROVER|FORBIDDEN|CONFLICT)$/) });
    const one = await seeded(c, true);
    if (one.reject) await expect(one.reject()).rejects.toMatchObject({ code: expect.stringMatching(/^(SAME_APPROVER|FORBIDDEN)$/) });
    await one.approve();
    expect(await html(c, 'staging')).not.toContain(OWN_APPROVAL_WORDS);
  });
});

describe('the two routes that look at the proposer before they send (T-2322)', () => {
  const send = async (post: (r: Request, c: { params: Promise<{ id: string }> }) => Promise<Response>, id: string, fields: Record<string, string>) =>
    post(new Request('https://admin.example/x', { method: 'POST', body: new URLSearchParams(fields) }), { params: Promise.resolve({ id }) });
  const caseOf = (name: string) => CASES.find((c) => c.name === name)!;

  it('credit limit: sent in staging, refused before sending in production', async () => {
    await seeded(caseOf('credit limit'), true);
    const requestId = (await held.data.listCreditLimits(KOLLEL, held.actor)).pending.find((p) => p.proposedBy === held.actor.subject)!.id;
    vi.stubEnv('ADMIN_ENVIRONMENT', 'production');
    expect((await send(postCreditLimit, KOLLEL, { action: 'approve', requestId })).headers.get('location')).toContain('error=SAME_APPROVER');
    vi.stubEnv('ADMIN_ENVIRONMENT', 'staging');
    expect((await send(postCreditLimit, KOLLEL, { action: 'approve', requestId })).headers.get('location')).toContain('done=approved');
  });

  it('risk level: approving is sent in staging alone; turning down one\'s own is refused in both', async () => {
    await seeded(caseOf('risk level'), true);
    const requestId = (await held.data.listRiskTierProposals(held.actor))![0]!.id;
    vi.stubEnv('ADMIN_ENVIRONMENT', 'production');
    expect((await send(postRiskTier, MEMBER, { action: 'approve', requestId })).headers.get('location')).toContain('error=SAME_APPROVER');
    vi.stubEnv('ADMIN_ENVIRONMENT', 'staging');
    expect((await send(postRiskTier, MEMBER, { action: 'reject', requestId, reason: 'no' })).status).toBe(422);
    expect((await send(postRiskTier, MEMBER, { action: 'approve', requestId })).headers.get('location')).toContain('done=approved');
  });
});

describe('a Zuz staff change stays two people (REQ-AUTH-011)', () => {
  it('the team page offers its proposer nothing in staging, and the seeded data refuses them', async () => {
    held.data = memoryAdminData({ ownApproval: true });
    held.actor = { subject: MEMORY_TEAM.danaAdmin, roles: ['admin'] };
    const change = await held.data.proposeTeamChange({ kind: 'remove', staffId: MEMORY_TEAM.noaOps }, 'form-key-team-1', held.actor, now());
    vi.stubEnv('ADMIN_ENVIRONMENT', 'staging');
    const page = renderToStaticMarkup(await list(TeamPage)());
    expect(page).toContain('Yours: a different admin decides it.');
    expect(page).not.toContain(OWN_APPROVAL_WORDS);
    await expect(held.data.decideTeamChange(change.id, 'approve', 'form-key-team-2', held.actor, undefined, now())).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
