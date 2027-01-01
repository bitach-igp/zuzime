// Seeded in-memory AdminData for local, preview and tests. Names and numbers are invented.
import { createHash } from 'node:crypto';
import { gateSigned, money } from '@zuz/domain';
import { PORTS } from '@zuz/ports';
import flagsRegistry from '../../../../config/flags.json' with { type: 'json' };
import { GATE_KEY_USED_COPY, missingGateWords } from '../providers/flag-errors.ts';
import { evaluateFlip, gatesFor } from '../providers/release-gates.ts';
import { AdminDataError, KybChecksOffError, type StaffGrantRow, type AdminActor, type AdminData, type Alert, type Complaint, type CreditLimitRow, type CreditProposalRow, type CustomerRecord, type GrantCall, type Deposit, type FlagState, type GateSignoff, type FxRateRow, type InstitutionDetail, type KybCheckView, type KybView, type LedgerCorrectionRow, type LedgerJournal, type LedgerPosting, type LegalInForce, type LegalProposalRow, type OpsCase, type PayoutAccountRow, type PlanVersionRow, type PriceRuleRow, type ProviderBinding, type RiskTierName, type RiskTierProposalRow, type RiskTierRecord, type StaffChangeKind, type StaffChangeRow, type StaffDecision, type StaffMemberRow, type StaffRole, type WebhookAttemptRow, type WebhookDeliveryRow, type AssistantClientDecision, type AssistantClientRow, type AssistantClientStatus, type FxConversionEndRow, type AddonOrderDetail, type AddonProposalInput, type AddonResolutionRow, type ClosureRefundDetail, type ClosureRefundProposalInput, type ClosureRefundResolutionRow, type HeldPayout, type PayoutEndRow, type TopUpEndLoad, type TopUpEndRow } from './types.ts';
import { capabilities } from '../institutions/kyb.ts';

type AuditRow = { at: string; actor: string; action: string; subject: string; detail?: string | undefined };

const T0 = '2026-10-01T09:00:00Z';

const seedCustomers = (): CustomerRecord[] => [
  {
    partyId: '01932e5a-0000-7000-8000-000000000001',
    displayName: 'Noa Example',
    phone: '+972501234567',
    email: 'noa@example.com',
    status: 'active',
    locale: 'he',
    mode: 'member',
    createdAt: T0,
    kyc: { status: 'verified', provider: 'issuer-kyc', checkedAt: '2026-10-02T10:00:00Z' },
    memberships: [{ id: 'mem-1', planCode: 'club.basic', status: 'active', funderName: 'Dana Example', institutionName: 'Yeshivat Example', currentPeriodEnd: '2027-07-31T00:00:00Z' }],
    accounts: [
      { id: 'acc-usd', currency: 'USD', available: money(12_550n, 'USD'), holds: money(0n, 'USD') },
      { id: 'acc-ils', currency: 'ILS', available: money(34_000n, 'ILS'), holds: money(2_500n, 'ILS') },
    ],
    cards: [{ id: 'card-1', last4: '4242', type: 'virtual', status: 'active', tokens: 1 }],
    cases: [{ id: 'case-1', kind: 'recon_break', severity: 'medium', status: 'investigating', openedAt: '2026-10-28T06:00:00Z' }],
    consents: [
      { document: 'terms', version: '2026-09-01', acceptedAt: T0 },
      { document: 'privacy', version: '2026-09-01', acceptedAt: T0 },
    ],
    grants: [{ id: 'grant-1', clientName: 'Trip Planner', scopes: ['balances:read', 'esim:read'], createdAt: T0, lastUsedAt: '2026-10-31T20:00:00Z' }],
    feeAuthorizations: [],
    audit: [
      { at: T0, actor: 'system', action: 'account.created' },
      { at: '2026-10-02T10:00:00Z', actor: 'system', action: 'kyc.verified', detail: 'issuer-kyc' },
      { at: '2026-10-30T08:00:00Z', actor: 'admin:ops-1', action: 'card.frozen', detail: 'member report, RUN-04' },
      { at: '2026-10-30T09:00:00Z', actor: 'admin:ops-1', action: 'card.unfrozen' },
    ],
  },
  {
    partyId: '01932e5a-0000-7000-8000-000000000002',
    displayName: 'Dana Example',
    phone: '+12125550123',
    email: 'dana@example.com',
    status: 'active',
    locale: 'en',
    mode: 'funder',
    createdAt: T0,
    kyc: { status: 'verified', provider: 'issuer-kyc', checkedAt: T0 },
    memberships: [],
    accounts: [{ id: 'acc-f-usd', currency: 'USD', available: money(250_000n, 'USD'), holds: money(0n, 'USD') }],
    cards: [],
    cases: [],
    consents: [{ document: 'terms', version: '2026-09-01', acceptedAt: T0 }],
    grants: [],
    feeAuthorizations: [],
    audit: [{ at: T0, actor: 'system', action: 'account.created' }],
  },
];

// The seeded grant's calls, newest first, one an hour: more than a page, so the demo shows its Next link.
const CALL_PAGE = 50;
const DEMO_CALLS: readonly (readonly [string, GrantCall['outcome']])[] = [['get_balances', 'done'], ['get_esim_usage', 'done'], ['unknown', 'refused'], ['get_balances', 'limited'], ['get_esim_usage', 'failed']];
const seedCalls = (): GrantCall[] =>
  Array.from({ length: 60 }, (_, i) => {
    const [tool, outcome] = DEMO_CALLS[i % DEMO_CALLS.length]!;
    return { tool, outcome, at: new Date(Date.parse('2026-10-31T20:00:00Z') - i * 3_600_000).toISOString() };
  });
const seedAlerts = (customers: readonly CustomerRecord[]): Alert[] => [
  { id: 'alert-1', kind: 'structuring', severity: 'high', status: 'open', partyId: customers[0]!.partyId, summary: '10 sends of ₪490 within one hour', openedAt: '2026-10-31T11:00:00Z' },
  { id: 'alert-2', kind: 'kyc_manual_review', severity: 'medium', status: 'open', summary: 'Document name differs from roster name', openedAt: '2026-10-30T09:30:00Z' },
  { id: 'alert-3', kind: 'sanctions_hit', severity: 'critical', status: 'in_review', summary: 'Partial name match on screening list', openedAt: '2026-10-29T14:00:00Z', decidedBy: 'admin:cmp-1', decidedAt: '2026-10-29T15:00:00Z' },
];

const seedComplaints = (customers: readonly CustomerRecord[]): Complaint[] => [
  { id: 'cmp-1', partyId: customers[0]!.partyId, channel: 'app', category: 'card_decline', summary: 'Card declined at pharmacy twice', openedAt: '2026-10-31T10:00:00Z', status: 'open' },
  { id: 'cmp-2', partyId: customers[0]!.partyId, channel: 'email', category: 'fees', summary: 'FX markup not shown before conversion', openedAt: '2026-10-14T10:00:00Z', acknowledgedAt: '2026-10-15T09:00:00Z', status: 'acknowledged', owner: 'admin:ops-2' },
  { id: 'cmp-3', partyId: customers[1]!.partyId, channel: 'bank', category: 'disclosure', summary: 'Asked for the accepted terms version as PDF', openedAt: '2026-09-20T10:00:00Z', acknowledgedAt: '2026-09-22T09:00:00Z', resolvedAt: '2026-10-05T12:00:00Z', status: 'resolved', owner: 'admin:cmp-1', escalatedToBank: true },
];

// Per market (T-0913): IL bills through Stripe; US runs everything on the simulators.
const seedBindings = (): ProviderBinding[] =>
  (['IL', 'US'] as const).flatMap((market) =>
    PORTS.map((p) => {
      const live = market === 'IL' && p.capability === 'billing';
      return { capability: p.capability, market, binding: live ? 'stripe' : 'simulator', degraded: false, contractGreenNights: live ? 9 : 0, ...(live ? { lastContractRunAt: '2026-10-31T02:00:00Z' } : {}) };
    }),
  );

const seedFlags = (): FlagState[] => (flagsRegistry as { key: string; defaultProd: boolean }[]).map((f) => ({ key: f.key, on: f.defaultProd, gatesTicked: f.defaultProd ? gatesFor(f.key).map((g) => g.id) : [], signoffs: [] }));

/** `checklistEnforced: false` (T-2273): a flip to on does not wait on the release gates. `ownApproval: true` (T-2322): a person may approve their own proposal, Zuz staff changes aside. `ssoLinked`: the party ids who hold an institution sign-in link when they are made staff; the console itself cannot make one. */
export function memoryAdminData(seed: { ssoLinked?: readonly string[]; t2People?: readonly string[]; checklistEnforced?: boolean; ownApproval?: boolean } = {}): AdminData {
  const ownApproval = seed.ownApproval === true;
  const customers = seedCustomers();
  const alerts = seedAlerts(customers);
  const pendingQualifications = [{ partyId: customers[0]!.partyId, revision: 1, requestedAt: T0, category: 'yeshiva_student', program: 'Mir', israelConnection: 'My brother serves in the army and I study in Jerusalem.' }];
  const complaints = seedComplaints(customers);
  const bindings = seedBindings();
  const flags = seedFlags();
  const riskTiers = new Map<string, { tier: RiskTierName; setBy: string; reason: string; setAt: string }>();
  const tierOf = (partyId: string): RiskTierName => riskTiers.get(partyId)?.tier ?? 'new';
  const audit: AuditRow[] = [];
  const log = (actor: AdminActor, action: string, subject: string, now: Date, detail?: string) => void audit.push({ at: now.toISOString(), actor: actor.subject, action, subject, ...(detail ? { detail } : {}) });
  const flag = (key: string) => {
    const f = flags.find((x) => x.key === key);
    if (!f) throw new AdminDataError('NOT_FOUND', `Unknown flag ${key}`);
    return f;
  };
  const signedByKey = new Map<string, { asked: string; row: GateSignoff }>();
  // One seeded yeshiva (T-0615); its deposits follow the API's two-person rule so the screens behave alike.
  const priceRules: PriceRuleRow[] = [];
  // A13 (T-0933): one plan already offered, so the screen has something to supersede. Placeholder price (decision 5).
  const planVersions: PlanVersionRow[] = [
    { planCode: 'demo-club-il', name: 'Demo Club Israel (demo price)', version: 1, market: 'IL', price: money(18_000n, 'ILS'), termMonths: 10, entitlements: { 'esim.dataGb': { limit: '5', unit: 'gb', period: 'month' } }, fxMarkupBps: 75, effectiveFrom: T0, state: 'active', offered: true, proposedBy: 'staff-finance-1', reason: 'Demo seed', createdAt: T0, decidedAt: T0 },
  ];
  /** As the API works it out: the latest active version in force is the one offered. */
  const reoffer = (planCode: string, now: Date) => {
    const live = planVersions.filter((v) => v.planCode === planCode && v.state === 'active' && v.effectiveFrom <= now.toISOString()).sort((a, b) => b.version - a.version)[0];
    for (const v of planVersions.filter((x) => x.planCode === planCode)) v.offered = v === live;
  };
  const yeshiva: InstitutionDetail = { id: '01932e5a-0000-7000-8000-0000000000f1', name: 'Yeshivat Example', market: 'IL', activeStaff: 2, createdAt: T0, paymentReference: 'ZUZ-7M4QX2HD', balances: [money(0n, 'ILS'), money(0n, 'USD')], deposits: [], depositsOff: false, staff: [], pendingGrants: [] };
  // A second institution (T-1799) whose KYB is approved, so the demo and the tests have one with credit open.
  const kollel: InstitutionDetail = { id: '01932e5a-0000-7000-8000-0000000000f2', name: 'Kollel Example', market: 'IL', activeStaff: 1, createdAt: T0, paymentReference: 'ZUZ-3K9PW5RT', balances: [money(0n, 'ILS'), money(0n, 'USD')], deposits: [], depositsOff: false, staff: [], pendingGrants: [] };
  const kollelKyb: Omit<KybView, 'blocking' | 'pendingApproval'> = { decision: { status: 'approved', risk: 'low', reasons: [], decidedAt: T0 }, people: [], checks: [] };
  const recorders = new Map<string, string>();
  // Institutions created in the console (T-1800), and the attempt key that made each.
  const created: InstitutionDetail[] = [];
  const createdByKey = new Map<string, InstitutionDetail>();
  const institutionRow = ({ id, name, market, activeStaff, createdAt }: InstitutionDetail) => ({ id, name, market, activeStaff, createdAt });
  // Institution staff (T-1801), as the API does it: `staff` applies at once, finance and admin wait for a second admin, and nobody is staff of two institutions.
  const grants: { key: string; institutionId: string; row: StaffGrantRow }[] = [];
  const institutions = () => [yeshiva, kollel, ...created];
  const institutionOf = (id: string): InstitutionDetail => {
    const i = institutions().find((x) => x.id === id);
    if (!i) throw new AdminDataError('NOT_FOUND', 'Institution not found');
    return i;
  };
  const requireAdmin = (by: AdminActor) => {
    if (!by.roles.includes('admin')) throw new AdminDataError('FORBIDDEN', 'Only admins manage institution staff');
  };
  const requireAssignable = (institutionId: string, partyId: string) => {
    if (!customers.some((c) => c.partyId === partyId)) throw new AdminDataError('NOT_FOUND', 'No member with that party id');
    if (institutions().some((i) => i.id !== institutionId && i.staff.some((s) => s.partyId === partyId && s.active))) throw new AdminDataError('CONFLICT', 'Already staff of another institution', 'elsewhere');
  };
  const applyRole = (i: InstitutionDetail, partyId: string, role: StaffGrantRow['role']) => {
    const member = { partyId, role, active: true, phoneMasked: `•••• ${customers.find((c) => c.partyId === partyId)!.phone.slice(-4)}` };
    const at = i.staff.findIndex((s) => s.partyId === partyId);
    const ssoLinked = i.staff[at]?.ssoLinked ?? (seed.ssoLinked?.includes(partyId) ? true : undefined);
    if (ssoLinked !== undefined) Object.assign(member, { ssoLinked });
    if (!i.staff[at]?.active) i.activeStaff += 1;
    if (at < 0) i.staff.push(member);
    else i.staff[at] = member;
    return structuredClone(member);
  };
  /** As the API (T-2155): the only active admin loses that role only when the request says so. */
  const requireSaidIfLast = (i: InstitutionDetail, partyId: string, said: boolean | undefined) => {
    const admins = i.staff.filter((s) => s.active && s.role === 'admin');
    if (admins.length === 1 && admins[0]!.partyId === partyId && !said) throw new AdminDataError('CONFLICT', "This is the institution's only active admin", 'last_admin');
  };
  const openGrants = (institutionId: string) => grants.filter((g) => g.institutionId === institutionId && g.row.status === 'awaiting_second_approval' && g.row.expiresAt > new Date().toISOString()).map((g) => ({ ...g.row }));
  // The ops queue (T-0931): a shekel credit the bank feed could not place, and a balance break. A suspense case
  // recorded as a deposit notes it and resolves when the deposit posts, as the API does (T-0631).
  type StoredCase = Omit<OpsCase, 'version'>;
  const opsCases: StoredCase[] = [
    { id: '01932e5a-0000-7000-8000-0000000c5001', kind: 'suspense', severity: 'high', status: 'open', summary: 'ILS 5,000.00 by masav, no payment reference', payload: { reason: 'no_reference', provider: 'bank', creditId: 'sim-credit-1', rail: 'masav', amount: { minor: '500000', currency: 'ILS' }, bankReference: 'MSV-26110', valueDate: '2026-10-29', remitterReference: 'Tuition, see email' }, openedAt: '2026-10-30T06:00:00Z' },
    { id: '01932e5a-0000-7000-8000-0000000c5002', kind: 'balance_break', severity: 'high', status: 'open', summary: 'Balance differs from postings by ILS 0.01', payload: { accountId: 'acc-ils', difference: { minor: '1', currency: 'ILS' } }, openedAt: '2026-10-30T02:00:00Z' },
  ];
  // T-1970: a conversion whose reserve a correction returned.
  opsCases.push({ id: '01932e5a-0000-7000-8000-0000000c5003', kind: 'fx_conversion_unclear', severity: 'high', status: 'open', summary: 'Conversion 01932e5a-0000-7000-8000-00000000f001 has its reserve returned by a correction', payload: { reason: 'reserve_returned', transferId: '01932e5a-0000-7000-8000-00000000f001' }, openedAt: '2026-10-29T06:00:00Z' });
  // T-1841: the eSIM order with no known outcome that the add-on orders page settles.
  opsCases.push({ id: '01932e5a-0000-7000-8000-0000000c5004', kind: 'addon_fulfilment_unknown', severity: 'high', status: 'open', summary: 'eSIM purchase with no known outcome', payload: { orderId: '01932e5a-0000-7000-8000-00000000ad01', provider: 'airalo' }, openedAt: '2026-10-29T05:00:00Z' });
  opsCases.push({ id: '01932e5a-0000-7000-8000-0000000c5005', kind: 'closure_refund_by_hand', severity: 'high', status: 'open', summary: 'Closure refund to pay by hand', payload: { transferId: '01932e5a-0000-7000-8000-00000000cf01' }, openedAt: '2026-10-29T04:00:00Z' });
  /** A copy with the version of its facts, which changes with the payload and the opening time as the API's does (T-2001). */
  const caseView = (c: StoredCase): OpsCase => ({ ...structuredClone(c), version: createHash('sha256').update(JSON.stringify([c.payload, c.openedAt])).digest('hex').slice(0, 32) });
  const opsCase = (id: string): StoredCase => {
    const c = opsCases.find((x) => x.id === id);
    if (!c) throw new AdminDataError('NOT_FOUND', 'Case not found');
    return c;
  };
  const requireCaseWorker = (by: AdminActor) => {
    if (!by.roles.includes('ops') && !by.roles.includes('finance')) throw new AdminDataError('FORBIDDEN', 'Only Zuz ops or finance work cases');
  };
  const caseOpen = (c: StoredCase) => {
    if (c.status === 'resolved' || c.status === 'dismissed') throw new AdminDataError('CONFLICT', `This case is already ${c.status}`);
  };
  const depositView = (d: Deposit, by: AdminActor): Deposit => ({ ...d, recordedByMe: recorders.get(d.id) === by.subject });
  // Its KYB record (T-0926): the checks are clear but for one open hit on a board member, and Rivka, its control
  // person, has passed T1 only, so an approval is refused until both are dealt with. The blocking reasons are
  // worked out the way the API's are, for the hits and the control people; the API holds the full rule.
  const kyb: Omit<KybView, 'blocking' | 'pendingApproval'> = {
    decision: { status: 'needs_more_info', reasons: [] },
    people: [
      { id: 'kyb-p-1', fullName: 'Rivka Example', roles: ['control', 'signatory'], linked: true, kycTier: 'T1' },
      { id: 'kyb-p-2', fullName: 'Board Member Example', roles: ['board'], linked: true, kycTier: 'T2' },
    ],
    checks: [
      ...(['registry', 'identifier', 'exempt_status', 'sanctions', 'pep'] as const).map((kind) => ({ id: `kyb-c-${kind}`, kind, result: 'clear' as const, provider: 'simulator', evidenceRef: `sim:${kind}`, checkedAt: T0 })),
      ...(['kyb-p-1', 'kyb-p-2'] as const).flatMap((personId) => (['sanctions', 'pep'] as const).map((kind) => ({ id: `kyb-c-${kind}-${personId}`, kind, personId, result: 'clear' as const, provider: 'simulator', evidenceRef: `sim:${kind}`, checkedAt: T0 }))),
    ],
  };
  Object.assign(kyb.checks.find((c) => c.id === 'kyb-c-sanctions-kyb-p-2')!, { result: 'hit', evidenceRef: 'sim-screen:2:sdn' });
  // A test names the people, or the accounts, whose T2 KYC has since been approved.
  for (const p of kyb.people) if (seed.t2People?.includes(p.id)) p.kycTier = 'T2';
  let pending: { id: string; status: string; outcome: 'approved' | 'approved_with_limits'; risk: 'high'; proposer: string; reasons: string[] } | undefined;
  const screening = (kind: KybCheckView['kind']) => kind === 'sanctions' || kind === 'pep';
  const own = (kind: KybCheckView['kind']) => kyb.checks.find((c) => c.kind === kind && !c.personId)?.result;
  const blocking = (): string[] => [
    // The register and number checks need a clear; exempt status a clear or an exception. Only screening hits are disposed of.
    ...(['registry', 'identifier'] as const).filter((kind) => own(kind) !== 'clear').map((kind) => `${kind}_not_clear`),
    ...(['clear', 'excepted'].includes(own('exempt_status') ?? '') ? [] : ['exempt_status_not_shown']),
    ...kyb.checks.filter((c) => screening(c.kind) && c.result === 'hit' && !c.disposition).map((c) => `${c.kind}_hit_undisposed:${c.id}`),
    ...kyb.checks.filter((c) => c.kind === 'sanctions' && c.disposition?.outcome === 'true_match').map((c) => `sanctions_true_match:${c.id}`),
    ...kyb.people.filter((p) => p.roles.includes('control') && p.kycTier !== 'T2' && !p.identityCheck?.counts && !p.replaced).map((p) => `control_person_not_t2:${p.id}`),
    // Screening is never excepted: a missing or excepted latest check is not a screening.
    ...[undefined, ...kyb.people.filter((p) => !p.replaced).map((p) => p.id)].flatMap((personId) =>
      (['sanctions', 'pep'] as const)
        .filter((kind) => ['missing', 'excepted', undefined].includes(kyb.checks.find((c) => c.kind === kind && c.personId === personId)?.result))
        .map((kind) => `${kind}_not_screened:${personId ?? 'institution'}`),
    ),
  ];
  /** The latest check of a kind and subject goes first; behind it stay only the screening hits that still count. */
  let recorded = 0;
  const addCheck = (check: Omit<KybCheckView, 'id' | 'checkedAt'>, now: Date) => {
    const counts = (c: KybCheckView) =>
      c.result === 'hit' && screening(c.kind) && (!c.disposition || (c.disposition.outcome === 'true_match' && !(check.result === 'clear' && check.provider !== 'compliance')));
    kyb.checks = [{ ...check, id: `kyb-c-new-${++recorded}`, checkedAt: now.toISOString() }, ...kyb.checks.filter((c) => c.kind !== check.kind || c.personId !== check.personId || counts(c))];
  };
  /** The people added from the form, by its key, as the API answers a retry (T-1796). */
  const addedPeople = new Map<string, string>();
  /** The bank's identity checks by the form's key (T-2346), and the decisions by theirs: a repeat is answered although the decision ended the checks. */
  const bankChecks = new Map<string, string>();
  const decisions = new Map<string, { asked: string; answer: 'decided' | 'awaiting_second_approval' }>();
  /** A person's decision about the institution ends every bank check recorded before it. */
  const endBankChecks = () => {
    for (const p of kyb.people) if (p.identityCheck) p.identityCheck.counts = false;
  };
  const requireCompliance = (by: AdminActor) => {
    if (!by.roles.includes('compliance')) throw new AdminDataError('FORBIDDEN', 'Only Zuz compliance decides KYB');
  };
  // Payout accounts (T-1798), newest first, under the API's rules; only the masked number is kept.
  const payoutAccounts: PayoutAccountRow[] = [];
  const payoutKeys = new Map<string, string>();
  // Credit limits (T-1799), under the API's two-person rule and KYB gate (the approved institution's decision
  // never changes here, so the gate is asked at the proposal); a limit is zero until one is approved.
  const noLimits = (): CreditLimitRow[] => [{ currency: 'ILS', limit: money(0n, 'ILS') }, { currency: 'USD', limit: money(0n, 'USD') }];
  const creditLimits = new Map([[yeshiva.id, noLimits()], [kollel.id, noLimits()]]);
  const creditProposals: (CreditProposalRow & { institutionId: string })[] = [];
  const creditKeys = new Map<string, string>();
  const limitsOf = (institutionId: string): CreditLimitRow[] => {
    const limits = creditLimits.get(institutionId);
    if (!limits) throw new AdminDataError('NOT_FOUND', 'Institution not found');
    return limits;
  };
  /** As the API's gate: the decision is `approved` and no sanctions match is open. */
  const requireCredit = (institutionId: string) => {
    const record = institutionId === kollel.id ? kollelKyb : kyb;
    if (!capabilities(record).find((c) => c.capability === 'credit')!.open) throw new AdminDataError('CONFLICT', 'Credit is not open for this institution', 'kyb');
  };
  const proposalRow = ({ institutionId: _, ...row }: CreditProposalRow & { institutionId: string }): CreditProposalRow => structuredClone(row);
  const complaint = (id: string) => {
    const c = complaints.find((x) => x.id === id);
    if (!c) throw new AdminDataError('NOT_FOUND', `Unknown complaint ${id}`);
    return c;
  };
  // Phone opt-outs (T-1805): the numbers stay in this set and never reach the audit rows.
  const optOuts = new Set<string>();
  let logged = 0;
  return {
    async searchCustomers(query) {
      const q = query.trim().toLowerCase();
      if (!q) return customers.map(summary);
      return customers.filter((c) => c.displayName.toLowerCase().includes(q) || c.phone.includes(q) || c.email?.toLowerCase().includes(q) || c.partyId === q).map(summary);
    },
    async getCustomer(partyId) {
      const c = customers.find((x) => x.partyId === partyId);
      return c ? { ...structuredClone(c), ...(flag(RISK_FLAG).on ? { riskTier: tierOf(partyId) } : {}) } : undefined;
    },
    // As the API (T-1874): compliance or admin; only that customer's grant; an already revoked one keeps its date and adds no row.
    async revokeCustomerGrant(partyId, grantId, reason, key, by, now) {
      if (!by.roles.includes('compliance') && !by.roles.includes('admin')) throw new AdminDataError('FORBIDDEN', 'Needs one of: compliance, admin');
      const why = reason.trim();
      if (key.length < 8 || key.length > 128 || !why || why.length > 500) throw new AdminDataError('INVALID', 'An idempotency key and a reason of 1 to 500 characters are required');
      const c = customers.find((x) => x.partyId === partyId);
      const g = c?.grants.find((x) => x.id === grantId);
      if (!c || !g) throw new AdminDataError('NOT_FOUND', 'Grant not found');
      if (!g.revokedAt) {
        g.revokedAt = now.toISOString();
        c.audit.push({ at: g.revokedAt, actor: by.subject, action: 'agent.grant.revoke', detail: why });
        log(by, 'agent.grant.revoke', partyId, now, why);
      }
      return { id: g.id, revokedAt: g.revokedAt };
    },
    async grantActivity(partyId, grantId, cursor) {
      if (!customers.find((c) => c.partyId === partyId)?.grants.some((g) => g.id === grantId)) throw new AdminDataError('NOT_FOUND', 'Grant not found');
      if (cursor !== undefined && cursor !== String(CALL_PAGE)) throw new AdminDataError('INVALID', 'cursor is not one this API gave', 'cursor');
      const calls = grantId === 'grant-1' ? seedCalls() : [];
      const end = Number(cursor ?? 0) + CALL_PAGE;
      return { items: calls.slice(end - CALL_PAGE, end), ...(calls.length > end ? { nextCursor: String(end) } : {}) };
    },
    ...memoryRiskTiers(() => flag(RISK_FLAG).on, (id) => customers.some((c) => c.partyId === id), riskTiers, log, ownApproval),
    async listAlerts() {
      return structuredClone(alerts);
    },
    async decideAlert(id, decision, by, note, now) {
      const a = alerts.find((x) => x.id === id);
      if (!a) throw new AdminDataError('NOT_FOUND', `Unknown alert ${id}`);
      if (a.status === 'cleared' || a.status === 'escalated') throw new AdminDataError('CONFLICT', 'Alert already decided');
      Object.assign(a, { status: decision, decidedBy: by.subject, decidedAt: now.toISOString(), note });
      log(by, `alert.${decision}`, id, now, note);
      return structuredClone(a);
    },
    async listQualifications() {
      return {
        items: pendingQualifications.map((q) => ({ ...q })),
      };
    },
    async decideQualification(partyId, input, by) {
      const i = pendingQualifications.findIndex((q) => q.partyId === partyId);
      if (i < 0) throw new AdminDataError('NOT_FOUND', 'No qualification request for this member');
      if (pendingQualifications[i]!.revision !== input.revision) throw new AdminDataError('CONFLICT', 'This request changed after you read it; reload the queue');
      pendingQualifications.splice(i, 1);
      log(by, `qualification.${input.status}`, partyId, new Date(T0));
      return { status: input.status, revision: 2 };
    },
    async listReferrals() {
      return {
        items: [
          { code: 'KM7Q2XDA', ambassadorPartyId: customers[0]!.partyId, createdAt: T0, status: 'active' as const, signUps: 12, verified: 7, firstTransfer: 3 },
          { code: 'T4HNW9RB', ambassadorPartyId: customers[0]!.partyId, createdAt: '2026-09-01T09:00:00Z', status: 'revoked' as const, revokedAt: T0, signUps: 12, verified: 7, firstTransfer: 3 },
        ],
      };
    },
    async listComplaints() {
      return structuredClone(complaints);
    },
    async acknowledgeComplaint(id, by, now) {
      const c = complaint(id);
      if (c.status !== 'open') throw new AdminDataError('CONFLICT', 'Complaint is not open');
      Object.assign(c, { status: 'acknowledged', acknowledgedAt: now.toISOString(), owner: by.subject });
      log(by, 'complaint.acknowledged', id, now);
      return structuredClone(c);
    },
    async resolveComplaint(id, by, now) {
      const c = complaint(id);
      if (c.status === 'resolved' || c.status === 'withdrawn') throw new AdminDataError('CONFLICT', 'Complaint already closed');
      Object.assign(c, { status: 'resolved', resolvedAt: now.toISOString(), acknowledgedAt: c.acknowledgedAt ?? now.toISOString(), owner: c.owner ?? by.subject });
      log(by, 'complaint.resolved', id, now);
      return structuredClone(c);
    },
    async openComplaint(input, by, now) {
      if (!['support', 'ops', 'finance', 'compliance', 'admin'].some((r) => by.roles.includes(r))) throw new AdminDataError('FORBIDDEN', 'Your role cannot log complaints');
      if (Date.parse(input.openedAt) > now.getTime()) throw new AdminDataError('INVALID', 'openedAt cannot be in the future');
      const c: Complaint = { id: `cmp-new-${++logged}`, ...input, status: 'open' };
      complaints.push(c);
      log(by, 'complaint.opened', c.id, now);
      return structuredClone(c);
    },
    async recordPhoneOptOut(phone, by, now) {
      if (!by.roles.includes('compliance')) throw new AdminDataError('FORBIDDEN', 'Only Zuz compliance records phone opt-outs');
      if (!flag('phase1.phoneOptOut').on) throw new AdminDataError('UNAVAILABLE', 'Phone opt-outs are not enabled');
      if (optOuts.has(phone)) return { recorded: false };
      optOuts.add(phone);
      log(by, 'phone_opt_out.record', `opt-out-${optOuts.size}`, now);
      return { recorded: true };
    },
    async listBindings() {
      return structuredClone(bindings);
    },
    async listFlags() {
      return structuredClone(flags);
    },
    async getFlag(key) {
      const f = flags.find((x) => x.key === key);
      return f ? structuredClone(f) : undefined;
    },
    async tickGate(key, gateId, ticked, by, now) {
      const f = flag(key);
      if (!gatesFor(key).some((g) => g.id === gateId)) throw new AdminDataError('NOT_FOUND', `Unknown gate ${gateId}`);
      f.gatesTicked = ticked ? [...new Set([...f.gatesTicked, gateId])] : f.gatesTicked.filter((g) => g !== gateId);
      log(by, ticked ? 'gate.ticked' : 'gate.unticked', key, now, gateId);
      return structuredClone(f);
    },
    async signFlagGate(key, input, idempotencyKey, by, now) {
      const f = flag(key);
      if (!by.roles.includes('admin')) throw new AdminDataError('FORBIDDEN', 'Only admins sign off a gate');
      if (!gatesFor(key).some((g) => g.id === input.gate) || (input.outcome !== 'withdrawn' && !gateSigned(input.gate, input.outcome))) throw new AdminDataError('INVALID', 'That outcome is not one of this gate');
      const asked = JSON.stringify([key, input.gate, input.outcome, input.note, by.subject]);
      const first = signedByKey.get(idempotencyKey);
      if (first && first.asked !== asked) throw new AdminDataError('CONFLICT', GATE_KEY_USED_COPY);
      if (first) return structuredClone(first.row);
      const row: GateSignoff = { gate: input.gate, outcome: input.outcome, note: input.note, by: by.subject, at: now.toISOString() };
      signedByKey.set(idempotencyKey, { asked, row });
      f.signoffs = [...f.signoffs.filter((s) => s.gate !== row.gate), row];
      f.gatesTicked = [...f.gatesTicked.filter((g) => g !== row.gate), ...(gateSigned(row.gate, row.outcome) ? [row.gate] : [])];
      log(by, 'flag.gate', key, now, row.note);
      return structuredClone(row);
    },
    async proposeFlip(key, to, by, now) {
      const f = flag(key);
      if (f.pendingFlip) throw new AdminDataError('CONFLICT', 'A flip is already pending');
      if (to) {
        const v = evaluateFlip(key, f.gatesTicked, [], true, seed.checklistEnforced);
        if (!v.gatesComplete) throw new AdminDataError('GATES_INCOMPLETE', missingGateWords(key, v.missing));
      }
      f.pendingFlip = { requestId: `flip-${key}-${now.getTime()}`, to, requestedBy: by.subject, approvals: [by.subject], requestedAt: now.toISOString() };
      log(by, 'flag.flip.proposed', key, now, String(to));
      return structuredClone(f);
    },
    async approveFlip(key, by, now) {
      const f = flag(key);
      const p = f.pendingFlip;
      if (!p) throw new AdminDataError('NOT_FOUND', 'No pending flip');
      if (p.approvals.includes(by.subject) && !ownApproval) throw new AdminDataError('SAME_APPROVER', 'The second approval must come from a different admin');
      p.approvals.push(by.subject);
      const v = evaluateFlip(key, f.gatesTicked, p.approvals, true, seed.checklistEnforced);
      if (p.to && !(ownApproval ? v.gatesComplete : v.ready)) throw new AdminDataError('GATES_INCOMPLETE', missingGateWords(key, v.missing));
      Object.assign(f, { on: p.to, signoffs: [], gatesTicked: p.to ? gatesFor(key).map((g) => g.id) : [], pendingFlip: undefined, lastChangedAt: now.toISOString(), lastChangedBy: `${p.requestedBy}+${by.subject}` });
      log(by, 'flag.flip.applied', key, now, String(p.to));
      return structuredClone(f);
    },
    async killSwitch(key, by, now) {
      const f = flag(key);
      Object.assign(f, { on: false, signoffs: [], gatesTicked: [], pendingFlip: undefined, lastChangedAt: now.toISOString(), lastChangedBy: by.subject });
      log(by, 'flag.kill_switch', key, now);
      return structuredClone(f);
    },
    async listInstitutions() {
      return [yeshiva, kollel, ...created].map(institutionRow);
    },
    async createInstitution(input, key, by, now) {
      if (!by.roles.includes('admin')) throw new AdminDataError('FORBIDDEN', 'Only admins create institutions');
      const again = createdByKey.get(key);
      if (again) {
        if (again.name !== input.name || again.market !== input.market) throw new AdminDataError('CONFLICT', 'This key created a different institution');
        return institutionRow(again);
      }
      const id = `01932e5a-0000-7000-8000-${(0xa00000 + created.length).toString(16).padStart(12, '0')}`;
      const made: InstitutionDetail = { id, name: input.name, market: input.market, activeStaff: 0, createdAt: now.toISOString(), balances: [money(0n, 'ILS'), money(0n, 'USD')], deposits: [], depositsOff: false, staff: [], pendingGrants: [] };
      created.push(made);
      createdByKey.set(key, made);
      log(by, 'institution.create', id, now, input.reason);
      return institutionRow(made);
    },
    async getInstitution(id, by) {
      const other = [kollel, ...created].find((i) => i.id === id);
      if (other) return { ...structuredClone(other), pendingGrants: openGrants(id) };
      return id === yeshiva.id ? { ...yeshiva, staff: structuredClone(yeshiva.staff), pendingGrants: openGrants(id), deposits: yeshiva.deposits.map((d) => depositView(d, by)) } : undefined;
    },
    async assignInstitutionStaff(institutionId, input, key, by, now) {
      requireAdmin(by);
      const i = institutionOf(institutionId);
      requireAssignable(institutionId, input.partyId);
      if (input.role === 'staff') {
        const same = i.staff.find((s) => s.partyId === input.partyId && s.active && s.role === 'staff');
        if (same) return { staff: { ...same } };
        requireSaidIfLast(i, input.partyId, input.leavesNoAdmin);
        const staff = applyRole(i, input.partyId, 'staff');
        log(by, 'institution.staff.grant', input.partyId, now, input.reason);
        return { staff };
      }
      const scoped = `${institutionId}:${input.partyId}:${input.role}:${key}`;
      let g = grants.find((x) => x.key === scoped);
      if (!g) {
        if (input.role !== 'admin') requireSaidIfLast(i, input.partyId, input.leavesNoAdmin);
        const id = `01932e5a-0000-7000-8000-${(0xb00000 + grants.length).toString(16).padStart(12, '0')}`;
        g = { key: scoped, institutionId, row: { id, ...input, requestedBy: by.subject, status: 'awaiting_second_approval', expiresAt: new Date(now.getTime() + 7 * 86_400_000).toISOString() } };
        grants.push(g);
        log(by, 'institution.staff.propose', input.partyId, now, input.reason);
      }
      return { grant: { ...g.row } };
    },
    async removeInstitutionStaff(institutionId, partyId, reason, by, now, leavesNoAdmin) {
      requireAdmin(by);
      const i = institutionOf(institutionId);
      const member = i.staff.find((s) => s.partyId === partyId);
      if (!member) throw new AdminDataError('NOT_FOUND', 'Not staff of this institution');
      if (!member.active) return;
      requireSaidIfLast(i, partyId, leavesNoAdmin);
      member.active = false;
      i.activeStaff -= 1;
      log(by, 'institution.staff.remove', partyId, now, reason);
    },
    async unlinkInstitutionStaffSso(institutionId, partyId, reason, by, now) {
      requireAdmin(by);
      const member = institutionOf(institutionId).staff.find((s) => s.partyId === partyId);
      if (member?.ssoLinked === undefined) throw new AdminDataError('NOT_FOUND', 'No sign-in link for this member here');
      const unlinked = member.ssoLinked;
      member.ssoLinked = false;
      if (unlinked) log(by, 'institution.staff.idp_unlink', partyId, now, reason);
      // There are no sessions here: one stands for those the API ends.
      return { unlinked, sessionsRevoked: unlinked ? 1 : 0 };
    },
    async approveStaffGrant(grantId, by, now) {
      requireAdmin(by);
      const g = grants.find((x) => x.row.id === grantId);
      if (!g) throw new AdminDataError('NOT_FOUND', 'Staff grant not found');
      if (g.row.status !== 'awaiting_second_approval') throw new AdminDataError('CONFLICT', `Request already ${g.row.status}`, 'decided');
      if (g.row.expiresAt <= now.toISOString()) throw new AdminDataError('CONFLICT', 'Request expired', 'expired');
      requireAssignable(g.institutionId, g.row.partyId);
      if (g.row.requestedBy === by.subject && !ownApproval) throw new AdminDataError('SAME_APPROVER', 'This person already decided');
      if (g.row.role !== 'admin') requireSaidIfLast(institutionOf(g.institutionId), g.row.partyId, g.row.leavesNoAdmin);
      g.row.status = 'approved';
      applyRole(institutionOf(g.institutionId), g.row.partyId, g.row.role);
      log(by, 'institution.staff.grant', g.row.partyId, now, g.row.reason);
      return { applied: true };
    },
    async recordDeposit(institutionId, input, by, now) {
      if (institutionId !== yeshiva.id) throw new AdminDataError('NOT_FOUND', 'Institution not found');
      if (!by.roles.includes('finance')) throw new AdminDataError('FORBIDDEN', 'Only Zuz finance records deposits');
      const same = yeshiva.deposits.find((d) => d.rail === input.rail && d.bankReference === input.bankReference && d.status !== 'rejected');
      if (same) throw new AdminDataError('CONFLICT', 'This bank reference is already recorded on this rail');
      const from = input.caseId ? opsCases.find((c) => c.id === input.caseId) : undefined;
      if (input.caseId && (!from || from.kind !== 'suspense' || from.status === 'resolved' || from.status === 'dismissed')) throw new AdminDataError('INVALID', 'caseId must name an open suspense case');
      const d: Deposit = { id: `dep-${yeshiva.deposits.length + 1}`, amount: input.amount, rail: input.rail, bankReference: input.bankReference, valueDate: input.valueDate, ...(input.note ? { note: input.note } : {}), status: 'pending', approvals: 1, recordedByMe: true, createdAt: now.toISOString() };
      recorders.set(d.id, by.subject);
      yeshiva.deposits.unshift(d);
      if (from) Object.assign(from, { status: 'investigating', payload: { ...from.payload, depositId: d.id } });
      log(by, 'institution.deposit.record', institutionId, now, `${input.rail} ${input.bankReference}`);
      return depositView(d, by);
    },
    async decideDeposit(id, decision, by, reason, now) {
      const d = yeshiva.deposits.find((x) => x.id === id);
      if (!d) throw new AdminDataError('NOT_FOUND', 'Deposit not found');
      if (!by.roles.includes('finance')) throw new AdminDataError('FORBIDDEN', 'Only Zuz finance decides deposits');
      if (d.status !== 'pending') throw new AdminDataError('CONFLICT', `This deposit is already ${d.status}`);
      if (recorders.get(id) === by.subject && !(ownApproval && decision === 'approve')) throw new AdminDataError('SAME_APPROVER', 'The recorder cannot approve or reject their own deposit');
      if (decision === 'reject') {
        if (!reason?.trim()) throw new AdminDataError('INVALID', 'A reason is required');
        Object.assign(d, { status: 'rejected', decidedAt: now.toISOString() });
      } else {
        Object.assign(d, { status: 'posted', approvals: 2, decidedAt: now.toISOString() });
        yeshiva.balances = yeshiva.balances.map((b) => (b.currency === d.amount.currency ? money(b.minor + d.amount.minor, b.currency) : b));
      }
      for (const c of opsCases.filter((x) => x.kind === 'suspense' && x.payload['depositId'] === d.id && (x.status === 'open' || x.status === 'investigating'))) {
        if (decision === 'reject') {
          const { depositId: _dropped, ...rest } = c.payload;
          c.payload = rest;
        } else Object.assign(c, { status: 'resolved', decidedBy: by.subject, decidedAt: now.toISOString(), note: `Recorded as deposit ${d.id}` });
      }
      log(by, `institution.deposit.${decision}`, yeshiva.id, now, reason);
      return depositView(d, by);
    },

    ...memoryFx(log, ownApproval),
    async listPlanVersions() {
      return structuredClone(planVersions);
    },
    async proposePlanVersion(input, by, now) {
      if (!by.roles.includes('finance')) throw new AdminDataError('FORBIDDEN', 'Only Zuz finance proposes plan versions');
      const same = planVersions.filter((v) => v.planCode === input.planCode);
      const v: PlanVersionRow = { planCode: input.planCode, name: same[0]?.name ?? input.name, version: same.length + 1, market: input.market, price: input.price, termMonths: input.termMonths, entitlements: input.entitlements, fxMarkupBps: input.fxMarkupBps, effectiveFrom: input.effectiveFrom ?? now.toISOString(), state: 'proposed', offered: false, proposedBy: by.subject, reason: input.reason, createdAt: now.toISOString() };
      planVersions.unshift(v);
      log(by, 'plan_version.propose', `${v.planCode}:${v.version}`, now, input.reason);
      return structuredClone(v);
    },
    async decidePlanVersion(planCode, version, decision, by, reason, now) {
      const v = planVersions.find((x) => x.planCode === planCode && x.version === version);
      if (!v) throw new AdminDataError('NOT_FOUND', 'Plan version not found');
      if (!by.roles.includes('finance')) throw new AdminDataError('FORBIDDEN', 'Only Zuz finance decides plan versions');
      if (v.state !== 'proposed') throw new AdminDataError('CONFLICT', `This version is already ${v.state}`);
      if (decision === 'approve' && v.proposedBy === by.subject && !ownApproval) throw new AdminDataError('SAME_APPROVER', 'The proposer cannot approve their own version');
      if (decision === 'reject' && !reason?.trim()) throw new AdminDataError('INVALID', 'A reason is required');
      Object.assign(v, { state: decision === 'approve' ? 'active' : 'rejected', decidedAt: now.toISOString() });
      reoffer(planCode, now);
      log(by, `plan_version.${decision}`, `${planCode}:${version}`, now, reason);
      return structuredClone(v);
    },
    async listPriceRules() {
      return structuredClone(priceRules);
    },
    async proposePriceRule(input, by, now) {
      if (!by.roles.includes('finance')) throw new AdminDataError('FORBIDDEN', 'Only Zuz finance proposes price rules');
      const r: PriceRuleRow = { id: `rule-${priceRules.length + 1}`, ...input, state: 'proposed', proposedBy: by.subject, createdAt: now.toISOString() };
      priceRules.unshift(r);
      log(by, 'price_rule.propose', `${input.kind}:${input.provider}`, now, input.reason);
      return structuredClone(r);
    },
    async decidePriceRule(id, decision, by, reason, now) {
      const r = priceRules.find((x) => x.id === id);
      if (!r) throw new AdminDataError('NOT_FOUND', 'Price rule not found');
      if (!by.roles.includes('finance')) throw new AdminDataError('FORBIDDEN', 'Only Zuz finance decides price rules');
      if (r.state !== 'proposed') throw new AdminDataError('CONFLICT', `This rule is already ${r.state}`);
      if (decision === 'approve' && r.proposedBy === by.subject && !ownApproval) throw new AdminDataError('SAME_APPROVER', 'The proposer cannot approve their own rule');
      if (decision === 'reject' && !reason?.trim()) throw new AdminDataError('INVALID', 'A reason is required');
      Object.assign(r, decision === 'approve' ? { state: 'active', activatedAt: now.toISOString() } : { state: 'rejected' });
      log(by, `price_rule.${decision}`, `${r.kind}:${r.provider}`, now, reason);
      return structuredClone(r);
    },

    async listOpsCases(filter, by) {
      return opsCases.filter((c) => (!filter.kind || c.kind === filter.kind) && (!filter.status || c.status === filter.status) && (!filter.mine || c.assignedTo === by.subject)).map(caseView);
    },
    async getOpsCase(id) {
      const c = opsCases.find((x) => x.id === id);
      return c ? caseView(c) : undefined;
    },
    async assignOpsCase(id, by, now) {
      requireCaseWorker(by);
      const c = opsCase(id);
      caseOpen(c);
      Object.assign(c, { status: 'investigating', assignedTo: by.subject, assignedAt: now.toISOString() });
      log(by, 'case.assign', id, now, by.subject);
      return caseView(c);
    },
    async decideOpsCase(id, decision, note, version, by, now) {
      requireCaseWorker(by);
      const c = opsCase(id);
      caseOpen(c);
      if (decision === 'resolved' && c.kind === 'suspense') throw new AdminDataError('INVALID', 'A suspense credit is resolved by recording it against an institution');
      if (!note.trim() || note.trim().length > 500) throw new AdminDataError('INVALID', 'A note of 1 to 500 characters is required');
      if (caseView(c).version !== version) throw new AdminDataError('CONFLICT', 'This case changed after you read it', 'case_changed');
      Object.assign(c, { status: decision, decidedBy: by.subject, decidedAt: now.toISOString(), note: note.trim() });
      log(by, `case.${decision}`, id, now, note.trim());
      return caseView(c);
    },

    async getKyb(id, by) {
      if (id === kollel.id) return structuredClone({ ...kollelKyb, blocking: [] });
      if (id !== yeshiva.id) return undefined;
      return structuredClone({ ...kyb, blocking: blocking(), ...(pending ? { pendingApproval: { id: pending.id, status: pending.status, outcome: pending.outcome, risk: pending.risk, proposedByMe: pending.proposer === by.subject } } : {}) });
    },
    async addKybPerson(institutionId, input, key, by, now) {
      requireCompliance(by);
      if (institutionId !== yeshiva.id) throw new AdminDataError('NOT_FOUND', 'Institution not found');
      const fullName = input.fullName.trim();
      if (!fullName || fullName.length > 200 || !input.roles.length) throw new AdminDataError('INVALID', 'A person has a name of 1 to 200 characters and a role');
      if (key.length < 8 || key.length > 128) throw new AdminDataError('INVALID', 'The idempotency key must be 8 to 128 characters');
      if (input.partyId !== undefined && !customers.some((c) => c.partyId === input.partyId)) throw new AdminDataError('INVALID', 'partyId is not an open account', 'partyId');
      const roles = [...new Set(input.roles)];
      const asked = JSON.stringify([fullName, [...roles].sort(), input.partyId]);
      const again = addedPeople.get(key);
      if (again) {
        if (again !== asked) throw new AdminDataError('CONFLICT', 'This Idempotency-Key added a different person');
        return;
      }
      addedPeople.set(key, asked);
      // As the API answers it: a linked entry takes the place of the earliest unlinked one with its name and roles that still holds it.
      const place = input.partyId ? kyb.people.find((p) => !p.linked && !p.replaced && p.fullName === fullName && p.roles.length === roles.length && roles.every((r) => p.roles.includes(r))) : undefined;
      if (place) place.replaced = true;
      const id = `kyb-p-${kyb.people.length + 1}`;
      kyb.people.push({ id, fullName, roles, linked: !!input.partyId, partyId: input.partyId, ...(input.partyId && seed.t2People?.includes(input.partyId) ? { kycTier: 'T2' as const } : {}) });
      log(by, 'institution.kyb.person.add', yeshiva.id, now, id);
    },
    async recordKybIdentityCheck(institutionId, input, key, by, now) {
      requireCompliance(by);
      if (institutionId !== yeshiva.id) throw new AdminDataError('NOT_FOUND', 'Institution not found');
      if (key.length < 8 || key.length > 128) throw new AdminDataError('INVALID', 'The idempotency key must be 8 to 128 characters');
      const note = input.note.trim();
      const reference = input.reference?.trim() || undefined;
      if (!note || note.length > 500) throw new AdminDataError('INVALID', 'note must say where the evidence is, in 1 to 500 characters', 'note');
      if (reference && reference.length > 200) throw new AdminDataError('INVALID', 'reference must be at most 200 characters', 'reference');
      const person = kyb.people.find((p) => p.id === input.personId);
      if (!person) throw new AdminDataError('NOT_FOUND', 'No such person in this institution\'s record');
      const asked = JSON.stringify([person.id, note, reference]);
      const again = bankChecks.get(key);
      if (again) {
        if (again !== asked) throw new AdminDataError('CONFLICT', 'This Idempotency-Key recorded a different identity check');
        return;
      }
      if (!person.roles.includes('control') || person.replaced) throw new AdminDataError('INVALID', 'An identity check is recorded for a control person whose entry was not replaced', 'personId');
      bankChecks.set(key, asked);
      person.identityCheck = { reference, note, recordedAt: now.toISOString(), counts: true };
      log(by, 'institution.kyb.identity_check', yeshiva.id, now, note);
    },
    async recordKybCheck(institutionId, input, by, now) {
      requireCompliance(by);
      if (institutionId !== yeshiva.id) throw new AdminDataError('NOT_FOUND', 'Institution not found');
      if (input.personId && !kyb.people.some((p) => p.id === input.personId)) throw new AdminDataError('NOT_FOUND', 'No such person in this institution\'s record');
      if (input.result === 'excepted' && !input.reason?.trim()) throw new AdminDataError('INVALID', 'An exception needs a reason');
      addCheck({ kind: input.kind, personId: input.personId, result: input.result, provider: 'compliance', evidenceRef: input.evidenceRef }, now);
      log(by, 'institution.kyb.check.record', yeshiva.id, now, input.kind);
    },
    async runKybChecks(institutionId, _input, by, now) {
      requireCompliance(by);
      if (institutionId !== yeshiva.id) throw new AdminDataError('NOT_FOUND', 'Institution not found');
      if (!flag('institutions.kyb.checks').on) throw new KybChecksOffError('Automated KYB checks are off; record checks by hand');
      const simulated = (kind: KybCheckView['kind'], personId?: string) => addCheck({ kind, personId, result: 'clear', provider: 'simulator', evidenceRef: `sim:${kind}` }, now);
      for (const kind of ['registry', 'identifier', 'exempt_status'] as const) simulated(kind);
      for (const personId of [undefined, ...kyb.people.map((p) => p.id)]) for (const kind of ['sanctions', 'pep'] as const) simulated(kind, personId);
      log(by, 'institution.kyb.checks.run', yeshiva.id, now);
    },
    async disposeKybCheck(checkId, outcome, note, by, now) {
      requireCompliance(by);
      const c = kyb.checks.find((x) => x.id === checkId);
      if (!c) throw new AdminDataError('NOT_FOUND', 'Check not found');
      if (c.disposition) throw new AdminDataError('CONFLICT', 'This hit is already disposed of');
      if (c.result !== 'hit' || !screening(c.kind) || !note.trim()) throw new AdminDataError('INVALID', 'Only a screening hit is disposed of, with a note');
      c.disposition = { outcome, note: note.trim(), decidedBy: by.subject, decidedAt: now.toISOString() };
      log(by, 'institution.kyb.dispose', yeshiva.id, now, outcome);
    },
    async decideKyb(institutionId, input, by, now) {
      if (institutionId !== yeshiva.id) throw new AdminDataError('NOT_FOUND', 'Institution not found');
      requireCompliance(by);
      const asked = JSON.stringify([input.status, input.risk, input.reasons]);
      const again = decisions.get(input.key);
      if (again) {
        if (again.asked !== asked) throw new AdminDataError('CONFLICT', 'This Idempotency-Key made a different decision');
        return again.answer;
      }
      const approval = input.status === 'approved' || input.status === 'approved_with_limits';
      if (approval && (!input.risk || blocking().length)) throw new AdminDataError('INVALID', 'The KYB record does not support an approval yet');
      if (!approval && !input.reasons.length) throw new AdminDataError('INVALID', 'Say why');
      if (approval && input.risk === 'high') {
        pending = { id: `kyb-apr-${now.getTime()}`, status: 'awaiting_second_approval', outcome: input.status as 'approved' | 'approved_with_limits', risk: 'high', proposer: by.subject, reasons: input.reasons };
        log(by, 'institution.kyb.propose', yeshiva.id, now, input.status);
        decisions.set(input.key, { asked, answer: 'awaiting_second_approval' });
        return 'awaiting_second_approval';
      }
      kyb.decision = { status: input.status, ...(approval ? { risk: input.risk } : {}), reasons: input.reasons, decidedAt: now.toISOString() };
      endBankChecks();
      decisions.set(input.key, { asked, answer: 'decided' });
      log(by, 'institution.kyb.decide', yeshiva.id, now, input.status);
      return 'decided';
    },
    async approveKybDecision(approvalId, by, now) {
      requireCompliance(by);
      if (!pending || pending.id !== approvalId) throw new AdminDataError('NOT_FOUND', 'KYB approval not found');
      if (pending.proposer === by.subject && !ownApproval) throw new AdminDataError('SAME_APPROVER', 'The proposer cannot approve their own decision');
      if (blocking().length) throw new AdminDataError('INVALID', 'The KYB record no longer supports this approval');
      kyb.decision = { status: pending.outcome, risk: pending.risk, reasons: pending.reasons, decidedAt: now.toISOString() };
      pending = undefined;
      endBankChecks();
      log(by, 'institution.kyb.decide', yeshiva.id, now, 'second approval');
    },

    async listPayoutAccounts(institutionId) {
      if (institutionId === kollel.id) return [];
      if (institutionId !== yeshiva.id) throw new AdminDataError('NOT_FOUND', 'Institution not found');
      return structuredClone(payoutAccounts);
    },
    async recordPayoutAccount(institutionId, input, by, now) {
      if (!by.roles.includes('compliance')) throw new AdminDataError('FORBIDDEN', 'Only Zuz compliance records a payout account');
      if (institutionId !== yeshiva.id) throw new AdminDataError('NOT_FOUND', 'Institution not found');
      if (!/^IL\d{21}$/.test(input.iban)) throw new AdminDataError('INVALID', 'The account could not be validated', 'iban');
      if (input.holderName.toLowerCase() !== yeshiva.name.toLowerCase()) throw new AdminDataError('INVALID', 'The account holder is not the registered name', 'holderName');
      const ibanMasked = `${input.iban.slice(0, 4)} •••• ${input.iban.slice(-4)}`;
      const again = payoutAccounts.find((a) => a.id === payoutKeys.get(input.key));
      if (again) {
        if (again.ibanMasked !== ibanMasked) throw new AdminDataError('CONFLICT', 'This Idempotency-Key recorded a different account');
        return structuredClone(again);
      }
      for (const a of payoutAccounts) a.status = 'superseded';
      const account: PayoutAccountRow = { id: `payout-${payoutAccounts.length + 1}`, currency: 'ILS', ibanMasked, holderName: input.holderName, evidenceRef: input.evidenceRef, status: 'pending', recordedBy: by.subject, recordedAt: now.toISOString() };
      payoutAccounts.unshift(account);
      payoutKeys.set(input.key, account.id);
      log(by, 'institution.payout_account.record', institutionId, now, account.id);
      return structuredClone(account);
    },
    async approvePayoutAccount(accountId, by, now) {
      if (!by.roles.includes('compliance')) throw new AdminDataError('FORBIDDEN', 'Only Zuz compliance approves a payout account');
      const a = payoutAccounts.find((x) => x.id === accountId);
      if (!a) throw new AdminDataError('NOT_FOUND', 'Payout account not found');
      if (a.approvedBy) return structuredClone(a);
      if (a.recordedBy === by.subject && !ownApproval) throw new AdminDataError('SAME_APPROVER', 'The member who recorded the account cannot approve it');
      Object.assign(a, { approvedBy: by.subject, approvedAt: now.toISOString(), ...(a.status === 'pending' ? { status: 'active' } : {}) });
      log(by, 'institution.payout_account.approve', yeshiva.id, now, a.id);
      return structuredClone(a);
    },

    async listCreditLimits(institutionId) {
      const open = creditProposals.filter((p) => p.institutionId === institutionId && p.status === 'awaiting_second_approval' && p.expiresAt > new Date().toISOString());
      return { limits: structuredClone(limitsOf(institutionId)), pending: open.map(proposalRow) };
    },
    async proposeCreditLimit(institutionId, input, by, now) {
      if (!by.roles.includes('admin')) throw new AdminDataError('FORBIDDEN', 'Only Zuz admins propose a credit limit');
      limitsOf(institutionId);
      requireCredit(institutionId);
      const key = `${institutionId}:${input.limit.currency}:${input.key}`;
      const again = creditProposals.find((p) => p.id === creditKeys.get(key));
      if (again) {
        if (again.limit.minor !== input.limit.minor) throw new AdminDataError('CONFLICT', 'This Idempotency-Key proposed a different limit');
        return proposalRow(again);
      }
      const proposal = { id: `credit-${creditProposals.length + 1}`, institutionId, status: 'awaiting_second_approval' as const, limit: input.limit, reason: input.reason, proposedBy: by.subject, expiresAt: new Date(now.getTime() + 7 * 86_400_000).toISOString() };
      creditProposals.push(proposal);
      creditKeys.set(key, proposal.id);
      log(by, 'institution.credit.propose', institutionId, now, proposal.id);
      return proposalRow(proposal);
    },
    async approveCreditLimit(requestId, by, now) {
      if (!by.roles.includes('admin')) throw new AdminDataError('FORBIDDEN', 'Only Zuz admins approve a credit limit');
      const p = creditProposals.find((x) => x.id === requestId);
      if (!p) throw new AdminDataError('NOT_FOUND', 'Credit limit proposal not found');
      if (p.proposedBy === by.subject && !ownApproval) throw new AdminDataError('SAME_APPROVER', 'The proposer cannot approve their own limit');
      if (p.status !== 'awaiting_second_approval' || p.expiresAt <= now.toISOString()) throw new AdminDataError('CONFLICT', 'This proposal is no longer open');
      p.status = 'approved';
      const limit = { currency: p.limit.currency, limit: p.limit, setAt: now.toISOString() };
      Object.assign(limitsOf(p.institutionId).find((l) => l.currency === limit.currency)!, limit);
      log(by, 'institution.credit.set', p.institutionId, now, p.id);
      return structuredClone({ status: p.status, limit });
    },

    ...memoryTeam(log),
    ...memoryWebhooks(log),
    ...memoryAssistants(log),
    ...memoryAddons(customers[0]!.partyId, opsCases, log, ownApproval),
    ...memoryClosureRefunds(customers[0]!.partyId, opsCases, log, ownApproval),
    ...memoryHeldPayouts(log, ownApproval),
    ...memoryTopUpEnds(log, ownApproval),
    ...memoryLegal(log, ownApproval),
    ...memoryFxEnds(opsCases, log, ownApproval),
    ...memoryLedger(customers[0]!.partyId, customers[1]!.partyId, log, ownApproval),

    async staffAudit(staffId, by) {
      requireAuditReader(by);
      return audit.filter((a) => a.subject === staffId).map((a, i) => ({ seq: i + 1, at: a.at, actorId: a.actor, actorRole: 'admin', action: a.action, reason: a.detail ?? '', payload: {} })).reverse();
    },
    async verifyAudit(by) {
      requireAuditReader(by);
      return { ok: true, entries: audit.length };
    },

    async auditLog() {
      return [...audit].reverse();
    },
  };
}

// Risk levels (T-1913): off with its flag, one open proposal per member, decided by a compliance person who did not propose it.
const RISK_FLAG = 'compliance.riskTierChange';
const riskLimit = (ils: bigint, usd: bigint) => ({ ILS: money(ils, 'ILS'), USD: money(usd, 'USD') });
const RISK_LIMITS: RiskTierRecord['limits'] = { new: riskLimit(100_000n, 30_000n), standard: riskLimit(500_000n, 150_000n), trusted: riskLimit(2_000_000n, 600_000n) };

function memoryRiskTiers(
  on: () => boolean,
  isMember: (partyId: string) => boolean,
  tiers: Map<string, { tier: RiskTierName; setBy: string; reason: string; setAt: string }>,
  log: (actor: AdminActor, action: string, subject: string, now: Date, detail?: string) => void,
  ownApproval: boolean,
): Pick<AdminData, 'getRiskTier' | 'listRiskTierProposals' | 'proposeRiskTier' | 'approveRiskTier' | 'rejectRiskTier'> {
  const proposals: (RiskTierProposalRow & { key: string })[] = [];
  const row = (p: RiskTierProposalRow & { key: string }): RiskTierProposalRow => {
    const out: RiskTierProposalRow & { key?: string } = { ...p };
    delete out.key;
    return out;
  };
  const isOpen = (p: RiskTierProposalRow, at: string) => p.status === 'awaiting_second_approval' && p.expiresAt > at;
  const guard = (by: AdminActor) => {
    if (!on()) throw new AdminDataError('CONFLICT', 'Risk level changes are not enabled', 'off');
    if (!by.roles.includes('compliance')) throw new AdminDataError('FORBIDDEN', 'Only Zuz compliance changes a risk level');
  };
  const decide = (id: string, by: AdminActor, now: Date, approving = false): RiskTierProposalRow & { key: string } => {
    guard(by);
    const p = proposals.find((x) => x.id === id);
    if (!p) throw new AdminDataError('NOT_FOUND', 'Risk level proposal not found');
    if (!isOpen(p, now.toISOString())) throw new AdminDataError('CONFLICT', 'This proposal is no longer open');
    if (p.proposedBy === by.subject && !(ownApproval && approving)) throw new AdminDataError('SAME_APPROVER', 'A different compliance person decides a risk level change');
    return p;
  };
  return {
    async getRiskTier(partyId) {
      if (!on() || !isMember(partyId)) return undefined;
      const set = tiers.get(partyId);
      const open = proposals.find((p) => p.partyId === partyId && isOpen(p, new Date().toISOString()));
      return { ...(set ?? { tier: 'new' }), limits: structuredClone(RISK_LIMITS), raiseBlockedBy: [], ...(open ? { open: row(open) } : {}) };
    },
    async listRiskTierProposals() {
      return on() ? proposals.filter((p) => isOpen(p, new Date().toISOString())).map(row) : undefined;
    },
    async proposeRiskTier(partyId, input, by, now) {
      guard(by);
      if (!isMember(partyId)) throw new AdminDataError('NOT_FOUND', 'Member not found');
      const again = proposals.find((p) => p.partyId === partyId && p.key === input.key);
      if (again) {
        if (again.to !== input.tier || again.reason !== input.reason || again.proposedBy !== by.subject) throw new AdminDataError('CONFLICT', 'This Idempotency-Key proposed a different change');
        return row(again);
      }
      const from = tiers.get(partyId)?.tier ?? 'new';
      if (from === input.tier) throw new AdminDataError('INVALID', 'The member is already at that level');
      if (proposals.some((p) => p.partyId === partyId && isOpen(p, now.toISOString()))) throw new AdminDataError('CONFLICT', 'A change is already open');
      const p = { id: `risk-${proposals.length + 1}`, key: input.key, partyId, from, to: input.tier, reason: input.reason, proposedBy: by.subject, status: 'awaiting_second_approval' as const, expiresAt: new Date(now.getTime() + 7 * 86_400_000).toISOString() };
      proposals.push(p);
      log(by, 'risk_tier.proposed', partyId, now, input.reason);
      return row(p);
    },
    async approveRiskTier(id, by, now) {
      const p = decide(id, by, now, true);
      p.status = 'approved';
      tiers.set(p.partyId, { tier: p.to, setBy: by.subject, reason: p.reason, setAt: now.toISOString() });
      log(by, 'risk_tier.approved', p.partyId, now, p.reason);
      return row(p);
    },
    async rejectRiskTier(id, reason, by, now) {
      const p = decide(id, by, now);
      p.status = 'rejected';
      log(by, 'risk_tier.rejected', p.partyId, now, reason);
      return row(p);
    },
  };
}

// A14 Team (T-1496): the seeded staff list and the API's rules for it (T-1487, T-1488): two people for an invite, a role change, a removal, a re-enrolment
// and a reinstatement (neither the proposer nor the subject approves); at least two active admins stay; suspension is one admin at once; an invite or
// re-enrolment code is answered once, in the approve, and a replay says it was shown. The code is made here, never kept: only the approver's decision is.
const STAFF_ROLES: readonly StaffRole[] = ['admin', 'compliance', 'finance', 'ops', 'support'];
const FITS: Record<StaffChangeKind, readonly StaffMemberRow['status'][]> = { invite: ['invited'], roles: ['active'], remove: ['invited', 'active', 'suspended'], reenrol: ['active'], reinstate: ['suspended'] };
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const newCode = (): string => {
  const c = [...crypto.getRandomValues(new Uint8Array(26))].map((b) => CODE_ALPHABET[b % 32]!).join('');
  return [c.slice(0, 5), c.slice(5, 10), c.slice(10, 15), c.slice(15, 20), c.slice(20)].join('-');
};
const staffId = (n: number) => `01932e5a-0000-7000-8000-00000000d${n.toString(16).padStart(3, '0')}`;
export const MEMORY_TEAM = { danaAdmin: staffId(0xa1), eliAdmin: staffId(0xa2), noaOps: staffId(0xb1), yossiSuspended: staffId(0xc1), miriamInvited: staffId(0xe1), openInvite: '01932e5a-0000-7000-8000-00000000d0f1' } as const;

/** The API's role set for the audit operations (T-1623). */
const requireAuditReader = (by: AdminActor) => {
  if (!by.roles.includes('admin') && !by.roles.includes('compliance')) throw new AdminDataError('FORBIDDEN', 'Needs one of: admin, compliance');
};

function memoryTeam(log: (actor: AdminActor, action: string, subject: string, now: Date, detail?: string) => void): Pick<AdminData, 'listTeam' | 'proposeTeamChange' | 'decideTeamChange' | 'suspendStaff'> {
  const members: StaffMemberRow[] = [
    { id: MEMORY_TEAM.danaAdmin, displayName: 'Dana Admin', emailMasked: 'd***@zuz.example', status: 'active', roles: ['admin'], passkeys: 2, lastSignInAt: '2026-12-14T08:00:00Z' },
    { id: MEMORY_TEAM.eliAdmin, displayName: 'Eli Admin', emailMasked: 'e***@zuz.example', status: 'active', roles: ['admin', 'finance'], passkeys: 1, lastSignInAt: '2026-12-13T16:30:00Z' },
    { id: MEMORY_TEAM.noaOps, displayName: 'Noa Ops', emailMasked: 'n***@zuz.example', status: 'active', roles: ['ops'], passkeys: 1 },
    { id: MEMORY_TEAM.yossiSuspended, displayName: 'Yossi Support', emailMasked: 'y***@zuz.example', status: 'suspended', roles: ['support'], passkeys: 1, lastSignInAt: '2026-11-20T10:00:00Z' },
    { id: MEMORY_TEAM.miriamInvited, displayName: 'Miriam New', emailMasked: 'm***@zuz.example', status: 'invited', roles: [], passkeys: 0 },
  ];
  const emails = new Map<string, string>(members.map((m) => [m.id, `${m.displayName.split(' ')[0]!.toLowerCase()}@zuz.example`]));
  const changes: StaffChangeRow[] = [{ id: MEMORY_TEAM.openInvite, staffId: MEMORY_TEAM.miriamInvited, change: 'invite', roles: ['finance'], status: 'awaiting_second_approval', proposedBy: MEMORY_TEAM.eliAdmin, expiresAt: '2026-12-20T09:00:00Z' }];
  const approvedBy = new Map<string, Set<string>>();
  const replies = new Map<string, StaffChangeRow | StaffMemberRow>();
  const isOpen = (c: StaffChangeRow) => c.status === 'pending' || c.status === 'awaiting_second_approval';
  const requireAdmin = (by: AdminActor) => {
    if (!by.roles.includes('admin')) throw new AdminDataError('FORBIDDEN', 'Not permitted');
  };
  const requireKey = (key: string) => {
    if (key.length < 8 || key.length > 128) throw new AdminDataError('INVALID', 'The idempotency key must be 8 to 128 characters');
  };
  const member = (id: string): StaffMemberRow => {
    const m = members.find((x) => x.id === id);
    if (!m) throw new AdminDataError('NOT_FOUND', 'Staff member not found');
    return m;
  };
  const activeAdmins = () => members.filter((m) => m.status === 'active' && m.roles.includes('admin')).length;
  const floor = (m: StaffMemberRow, kind: StaffChangeKind, roles: readonly string[] | undefined) => {
    const drops = kind === 'remove' || (kind === 'roles' && !roles?.includes('admin'));
    if (drops && m.status === 'active' && m.roles.includes('admin') && activeAdmins() - 1 < 2) throw new AdminDataError('FORBIDDEN', 'At least two active admins must remain');
  };
  const rolesOf = (roles: readonly string[]): StaffRole[] => {
    const set = [...new Set(roles)].sort() as StaffRole[];
    if (set.length === 0 || set.some((r) => !STAFF_ROLES.includes(r))) throw new AdminDataError('INVALID', `roles must be one or more of ${STAFF_ROLES.join(', ')}`);
    return set;
  };
  return {
    async listTeam(by) {
      requireAdmin(by);
      return structuredClone({ members, changes: changes.filter(isOpen) });
    },
    async proposeTeamChange(input, key, by, now) {
      requireAdmin(by);
      requireKey(key);
      const again = replies.get(`${by.subject}:${key}`);
      if (again) return structuredClone(again as StaffChangeRow);
      const roles = input.kind === 'invite' || input.kind === 'roles' ? rolesOf(input.roles) : undefined;
      let id: string;
      if (input.kind === 'invite') {
        const email = input.email.trim().toLowerCase();
        if (!input.displayName.trim() || !email.includes('@')) throw new AdminDataError('INVALID', 'A name and an e-mail address are required');
        if ([...emails.values()].includes(email)) throw new AdminDataError('CONFLICT', 'This change cannot be made now');
        id = crypto.randomUUID();
        members.push({ id, displayName: input.displayName.trim(), emailMasked: `${email[0]}***${email.slice(email.indexOf('@'))}`, status: 'invited', roles: [], passkeys: 0 });
        emails.set(id, email);
      } else {
        const m = member(input.staffId);
        if (!FITS[input.kind].includes(m.status) || changes.some((c) => isOpen(c) && c.staffId === m.id)) throw new AdminDataError('CONFLICT', 'This change cannot be made now');
        if (input.kind === 'roles' && roles!.join() === m.roles.join()) throw new AdminDataError('CONFLICT', 'This change cannot be made now');
        floor(m, input.kind, roles);
        id = m.id;
      }
      const change: StaffChangeRow = { id: crypto.randomUUID(), staffId: id, change: input.kind, ...(roles ? { roles } : {}), status: 'awaiting_second_approval', proposedBy: by.subject, expiresAt: new Date(now.getTime() + 7 * 86_400_000).toISOString() };
      changes.push(change);
      replies.set(`${by.subject}:${key}`, change);
      log(by, `zuz_staff.${input.kind}.proposed`, id, now);
      return structuredClone(change);
    },
    async decideTeamChange(id, decision, key, by, reason, now): Promise<StaffDecision> {
      requireAdmin(by);
      requireKey(key);
      const change = changes.find((c) => c.id === id);
      if (!change) throw new AdminDataError('NOT_FOUND', 'Change not found');
      const carriesCode = change.change === 'invite' || change.change === 'reenrol';
      // The same approver again (a double submit, a lost answer): the decision, never the code.
      if (decision === 'approve' && approvedBy.get(id)?.has(by.subject)) return { change: structuredClone(change), ...(carriesCode ? { inviteCodeShown: true } : {}) };
      if (!isOpen(change)) throw new AdminDataError('CONFLICT', 'This change cannot be made now');
      if (by.subject === change.proposedBy || by.subject === change.staffId) throw new AdminDataError('FORBIDDEN', 'Not permitted'); // as the API: TeamService's one refusal body
      const m = member(change.staffId);
      if (decision === 'reject') {
        if (!reason?.trim()) throw new AdminDataError('INVALID', 'reason must be 1 to 500 characters');
        change.status = 'rejected';
        if (change.change === 'invite') members.splice(members.indexOf(m), 1);
        log(by, 'zuz_staff.change.rejected', m.id, now);
        return { change: structuredClone(change) };
      }
      floor(m, change.change, change.roles);
      change.status = 'approved';
      approvedBy.set(id, new Set([by.subject]));
      let inviteCode: string | undefined;
      switch (change.change) {
        case 'invite':
          m.roles = [...(change.roles ?? [])];
          inviteCode = newCode();
          break;
        case 'roles':
          m.roles = [...(change.roles ?? [])];
          break;
        case 'remove':
          members.splice(members.indexOf(m), 1);
          break;
        case 'reenrol':
          m.passkeys = 0;
          inviteCode = newCode();
          break;
        case 'reinstate':
          m.status = 'active';
          break;
      }
      log(by, 'zuz_staff.change.approved', m.id, now);
      return { change: structuredClone(change), ...(inviteCode ? { inviteCode } : {}) };
    },
    async suspendStaff(id, reason, key, by, now) {
      requireAdmin(by);
      requireKey(key);
      const again = replies.get(`${by.subject}:${key}`);
      if (again) return structuredClone(again as StaffMemberRow);
      if (!reason.trim() || reason.length > 500) throw new AdminDataError('INVALID', 'reason must be 1 to 500 characters');
      const m = member(id);
      if (m.status !== 'active') throw new AdminDataError('CONFLICT', 'This change cannot be made now');
      // Single-person and exempt from the floor; every open change the person proposed expires (an unused invite goes with it).
      for (const c of changes.filter((x) => isOpen(x) && x.proposedBy === id)) {
        c.status = 'expired';
        if (c.change === 'invite') members.splice(members.findIndex((x) => x.id === c.staffId), 1);
      }
      m.status = 'suspended';
      replies.set(`${by.subject}:${key}`, m);
      log(by, 'zuz_staff.suspended', id, now, reason.trim());
      return structuredClone(m);
    },
  };
}

// A08 Legal documents (T-1622): the API's rules for the two-person publish (T-0065): admins only; the proposer is the first of two approvers and so cannot
// approve again (409, as IDEMPOTENCY_CONFLICT maps); an approval after the effective instant is refused (409); the version publishes on the second approval.
export const MEMORY_LEGAL = { eliTerms: '01932e5a-0000-7000-8000-00000000f101', danaPrivacy: '01932e5a-0000-7000-8000-00000000f102' } as const;

function memoryLegal(log: (actor: AdminActor, action: string, subject: string, now: Date, detail?: string) => void, ownApproval: boolean): Pick<AdminData, 'listLegalProposals' | 'proposeLegalDocument' | 'approveLegalDocument'> {
  const inForce: LegalInForce[] = [
    { docKey: 'terms', version: 3, title: { en: 'Terms of service', he: 'תנאי שימוש' }, effectiveAt: '2026-09-01T00:00:00Z' },
    { docKey: 'privacy', version: 2, title: { en: 'Privacy notice', he: 'הודעת פרטיות' }, effectiveAt: '2026-06-01T00:00:00Z' },
  ];
  const proposals: LegalProposalRow[] = [
    { id: MEMORY_LEGAL.eliTerms, docKey: 'terms', title: { en: 'Terms of service', he: 'תנאי שימוש' }, body: { en: 'Section 1. The club is for members.\nSection 2. Keep your passkey safe.', he: 'סעיף 1. המועדון הוא לחברים.\nסעיף 2. שמרו על המפתח.' }, changeSummary: { en: 'Adds the passkey duty.', he: 'מוסיף את חובת המפתח.' }, material: true, effectiveAt: '2027-01-15T07:00:00Z', expiresAt: '2026-12-20T09:00:00Z', status: 'awaiting_second_approval', approvals: 1, requestedBy: MEMORY_TEAM.eliAdmin },
    { id: MEMORY_LEGAL.danaPrivacy, docKey: 'privacy', title: { en: 'Privacy notice', he: 'הודעת פרטיות' }, body: { en: 'We keep what we need.', he: 'אנו שומרים רק את הנחוץ.' }, material: false, effectiveAt: '2027-01-20T07:00:00Z', expiresAt: '2026-12-21T09:00:00Z', status: 'awaiting_second_approval', approvals: 1, requestedBy: MEMORY_TEAM.danaAdmin },
  ];
  const requireAdmin = (by: AdminActor) => {
    if (!by.roles.includes('admin')) throw new AdminDataError('FORBIDDEN', 'Not permitted');
  };
  const open = (p: LegalProposalRow) => p.status === 'pending' || p.status === 'awaiting_second_approval';
  const scheduledAfter = (docKey: string, at: string) => inForce.some((v) => v.docKey === docKey && Date.parse(v.effectiveAt) > Date.parse(at));
  return {
    async listLegalProposals(by) {
      requireAdmin(by);
      return structuredClone({ inForce, proposals: proposals.filter(open) });
    },
    async proposeLegalDocument(input, by, now) {
      requireAdmin(by);
      if (Date.parse(input.effectiveAt) < now.getTime() || scheduledAfter(input.docKey, input.effectiveAt)) throw new AdminDataError('INVALID', 'effectiveAt cannot be used');
      const same = proposals.find((p) => open(p) && p.docKey === input.docKey && p.body.en === input.body.en && p.body.he === input.body.he && p.effectiveAt === input.effectiveAt);
      if (same) return structuredClone(same);
      const row: LegalProposalRow = { id: crypto.randomUUID(), docKey: input.docKey, title: { ...input.title }, body: { ...input.body }, ...(input.changeSummary ? { changeSummary: { ...input.changeSummary } } : {}), material: input.material, effectiveAt: input.effectiveAt, expiresAt: new Date(now.getTime() + 7 * 86_400_000).toISOString(), status: 'awaiting_second_approval', approvals: 1, requestedBy: by.subject };
      proposals.push(row);
      log(by, 'legal_document.proposed', row.docKey, now);
      return structuredClone(row);
    },
    async approveLegalDocument(requestId, by, now) {
      requireAdmin(by);
      const p = proposals.find((x) => x.id === requestId);
      if (!p) throw new AdminDataError('NOT_FOUND', 'Legal document proposal not found');
      if (!open(p) || Date.parse(p.expiresAt) <= now.getTime()) throw new AdminDataError('CONFLICT', 'Request expired');
      if (Date.parse(p.effectiveAt) < now.getTime()) throw new AdminDataError('CONFLICT', 'The effective date has passed; propose the document again with a new effective date');
      if (p.requestedBy === by.subject && !ownApproval) throw new AdminDataError('CONFLICT', 'The proposer cannot approve their own proposal');
      if (scheduledAfter(p.docKey, p.effectiveAt)) throw new AdminDataError('CONFLICT', 'A later version is already scheduled');
      const version = Math.max(0, ...inForce.filter((v) => v.docKey === p.docKey).map((v) => v.version)) + 1;
      p.status = 'approved';
      p.approvals = 2;
      p.publishedVersion = version;
      const at = inForce.findIndex((v) => v.docKey === p.docKey);
      const next: LegalInForce = { docKey: p.docKey, version, title: { ...p.title }, effectiveAt: p.effectiveAt };
      if (at >= 0) inForce[at] = next;
      else inForce.push(next);
      log(by, 'legal_document.publish', `${p.docKey}:${version}`, now);
      return structuredClone(p);
    },
  };
}

// A15 Club FX rates (T-1804): the API's two-person rule. The proposal counts as the proposer's decision, so the proposer cannot
// approve it and their reject withdraws it (T-2178); an approval puts the rate in force for 24 hours and supersedes the one before.
function memoryFx(log: (actor: AdminActor, action: string, subject: string, now: Date, detail?: string) => void, ownApproval: boolean): Pick<AdminData, 'listFxRates' | 'proposeFxRate' | 'approveFxRate' | 'rejectFxRate'> {
  const day = 24 * 60 * 60_000;
  const seeded = new Date();
  const rates: FxRateRow[] = [
    { id: '01932e5a-0000-7000-8000-00000000f501', pair: 'USD/ILS', version: 1, mid: '3.700000', source: 'manual', status: 'active', validFrom: seeded.toISOString(), validUntil: new Date(seeded.getTime() + day).toISOString(), proposedBy: 'staff-finance-1', reason: 'Demo seed', createdAt: seeded.toISOString() },
  ];
  const requireFinance = (by: AdminActor) => {
    if (!by.roles.includes('finance')) throw new AdminDataError('FORBIDDEN', 'Only Zuz finance changes rates');
  };
  const decidable = (id: string, by: AdminActor): FxRateRow => {
    requireFinance(by);
    const r = rates.find((x) => x.id === id);
    if (!r) throw new AdminDataError('NOT_FOUND', 'Rate proposal not found');
    if (r.status !== 'proposed') throw new AdminDataError('CONFLICT', `This rate is already ${r.status}`);
    return r;
  };
  return {
    async listFxRates() {
      const at = new Date().toISOString();
      const current = rates.find((r) => r.status === 'active' && (r.validUntil ?? '') > at);
      return structuredClone({ ...(current ? { current } : {}), items: rates });
    },
    async proposeFxRate(input, by, now) {
      requireFinance(by);
      const [whole, frac = ''] = input.mid.split('.');
      const r: FxRateRow = { id: crypto.randomUUID(), pair: 'USD/ILS', version: rates.length + 1, mid: `${BigInt(whole!)}.${frac.padEnd(6, '0')}`, source: 'manual', status: 'proposed', proposedBy: by.subject, reason: input.reason, createdAt: now.toISOString() };
      rates.unshift(r);
      log(by, 'fx_rate.propose', r.pair, now, input.reason);
      return structuredClone(r);
    },
    async approveFxRate(id, by, now) {
      const r = decidable(id, by);
      if (r.proposedBy === by.subject && !ownApproval) throw new AdminDataError('SAME_APPROVER', 'This person already decided');
      for (const x of rates) if (x.status === 'active') x.status = 'superseded';
      Object.assign(r, { status: 'active', validFrom: now.toISOString(), validUntil: new Date(now.getTime() + day).toISOString() });
      log(by, 'fx_rate.activate', r.pair, now);
      return structuredClone(r);
    },
    async rejectFxRate(id, reason, by, now) {
      const r = decidable(id, by);
      r.status = 'rejected';
      log(by, r.proposedBy === by.subject ? 'fx_rate.withdraw' : 'fx_rate.reject', r.pair, now, reason);
      return structuredClone(r);
    },
  };
}

// The ledger explorer (T-1809): a gift between two members with its reversal, and enough loads for a second page. Newest first.
// Its corrections (T-1810): the proposer never approves, the second other approval posts the reversal, and one is waiting for its second.
/** T-1970 in memory: the API's rules on who may decide; the conversion ends as not converted, and its case with it. */
function memoryFxEnds(
  cases: { status: OpsCase['status']; payload: OpsCase['payload'] }[],
  log: (actor: AdminActor, action: string, subject: string, now: Date, detail?: string) => void,
  ownApproval: boolean,
): Pick<AdminData, 'listFxConversionEnds' | 'proposeFxConversionEnd' | 'approveFxConversionEnd' | 'rejectFxConversionEnd'> {
  const made: { row: FxConversionEndRow; key: string; deciders: string[] }[] = [];
  const requireFinance = (by: AdminActor) => {
    if (!by.roles.includes('finance')) throw new AdminDataError('FORBIDDEN', 'Only finance ends a conversion');
  };
  const caseOf = (transferId: string) => cases.find((c) => c.payload['reason'] === 'reserve_returned' && c.payload['transferId'] === transferId);
  const decidable = (id: string, by: AdminActor) => {
    requireFinance(by);
    const x = made.find((m) => m.row.id === id);
    if (!x) throw new AdminDataError('NOT_FOUND', 'Request not found');
    if (x.row.status !== 'awaiting_second_approval') throw new AdminDataError('CONFLICT', `Request ${x.row.status}`);
    if (x.deciders.includes(by.subject)) throw new AdminDataError('SAME_APPROVER', 'This person already decided');
    return x;
  };
  return {
    async listFxConversionEnds(transferId, by) {
      requireFinance(by);
      return structuredClone(made.filter((m) => m.row.transferId === transferId).map((m) => m.row).reverse());
    },
    async proposeFxConversionEnd({ key, ...input }, by, now) {
      requireFinance(by);
      const again = made.find((m) => m.key === key);
      if (again) return structuredClone(again.row);
      const c = caseOf(input.transferId);
      if (!c || made.some((m) => m.row.transferId === input.transferId && m.row.ended)) throw new AdminDataError('CONFLICT', 'This conversion has no case for a returned reserve');
      if (!input.vendorFilled && c.payload['vendorFill']) throw new AdminDataError('CONFLICT', 'The vendor filled it', 'fill_known');
      // A case closed by hand is opened again.
      if (c.status !== 'investigating') c.status = 'open';
      const row: FxConversionEndRow = { ...input, id: `01932e5a-0000-7000-8000-00000000e${String(made.length + 1).padStart(3, '0')}`, status: 'awaiting_second_approval', approvals: 0, required: 2, requestedBy: by.subject, expiresAt: new Date(now.getTime() + 7 * 86_400_000).toISOString() };
      made.push({ row, key, deciders: [] });
      log(by, 'fx_conversion_end.propose', row.transferId, now, row.reason);
      return structuredClone(row);
    },
    async approveFxConversionEnd(id, by, now) {
      const x = decidable(id, by);
      if (x.row.requestedBy === by.subject && !ownApproval) throw new AdminDataError('FORBIDDEN', 'The proposer cannot approve their own request');
      x.deciders.push(by.subject);
      x.row.approvals = x.deciders.length;
      if (x.row.approvals >= x.row.required || x.row.requestedBy === by.subject) {
        const c = caseOf(x.row.transferId);
        if (!c || made.some((m) => m.row.transferId === x.row.transferId && m.row.ended)) throw new AdminDataError('CONFLICT', 'This conversion has already ended; nothing was changed');
        Object.assign(x.row, { status: 'approved', ended: { state: 'failed', at: now.toISOString() } });
        c.status = 'resolved';
        log(by, 'fx_conversion.end', x.row.transferId, now, x.row.reason);
      }
      return structuredClone(x.row);
    },
    async rejectFxConversionEnd(id, reason, by, now) {
      const x = decidable(id, by);
      x.row.status = 'rejected';
      log(by, 'fx_conversion_end.reject', x.row.transferId, now, reason);
      return structuredClone(x.row);
    },
  };
}

function memoryLedger(
  noa: string,
  dana: string,
  log: (actor: AdminActor, action: string, subject: string, now: Date, detail?: string) => void,
  ownApproval: boolean,
): Pick<AdminData, 'getLedgerJournal' | 'listLedgerJournals' | 'listLedgerCorrections' | 'proposeLedgerCorrection' | 'approveLedgerCorrection' | 'rejectLedgerCorrection'> {
  const PAGE = 50;
  const uuid = (tail: string) => `01932e5a-0000-7000-8000-${tail.padStart(12, '0')}`;
  const leg = (account: string, accountType: string, ownerPartyId: string, minor: bigint): LedgerPosting => ({ accountId: uuid(account), accountType, ownerPartyId, amount: money(minor, 'ILS') });
  const between = (minor: bigint) => [leg('e1001', 'wallet', dana, minor), leg('e1002', 'wallet', noa, -minor)];
  const gift = uuid('e0001');
  const reversal = uuid('e0002');
  const journals: LedgerJournal[] = [
    { id: reversal, kind: 'reversal', effectiveAt: '2026-11-02T10:00:00Z', createdAt: '2026-11-02T10:00:00Z', transferId: uuid('e2001'), reversesId: gift, postings: between(-5_000n) },
    { id: gift, kind: 'p2p', effectiveAt: '2026-11-01T09:00:00Z', createdAt: '2026-11-01T09:00:00Z', transferId: uuid('e2001'), reversedById: reversal, postings: between(5_000n) },
    ...Array.from({ length: 52 }, (_, i): LedgerJournal => {
      const at = new Date(Date.parse(T0) - i * 3_600_000).toISOString();
      const minor = 1_000n + BigInt(i);
      return { id: uuid(`e3${String(i).padStart(3, '0')}`), kind: 'load', effectiveAt: at, createdAt: at, transferId: uuid(`e4${String(i).padStart(3, '0')}`), postings: [leg('e1003', 'partner_settlement', '00000000-0000-7000-8000-000000000000', minor), leg('e1002', 'wallet', noa, -minor)] };
    }),
  ];
  const requireFinance = (by: AdminActor) => {
    if (!by.roles.includes('finance')) throw new AdminDataError('FORBIDDEN', 'Only Zuz finance reads the ledger');
  };
  type Correction = { row: LedgerCorrectionRow; key: string; approvers: string[] };
  const week = 7 * 86_400_000;
  const corrections: Correction[] = [
    { key: 'seed', approvers: ['fin-3'], row: { id: uuid('f0001'), journalId: uuid('e3000'), reason: 'The bank file listed this load twice', status: 'awaiting_second_approval', approvals: 1, required: 2, requestedBy: 'fin-2', expiresAt: new Date(Date.now() + week).toISOString() } },
  ];
  const shown = ({ row }: Correction, now: Date): LedgerCorrectionRow => structuredClone(row.status === 'awaiting_second_approval' && row.expiresAt <= now.toISOString() ? { ...row, status: 'expired' } : row);
  const decidable = (id: string, by: AdminActor, now: Date): Correction => {
    requireFinance(by);
    const c = corrections.find((x) => x.row.id === id);
    if (!c) throw new AdminDataError('NOT_FOUND', 'Ledger correction not found');
    const { status } = shown(c, now);
    if (status === 'rejected' || status === 'expired') throw new AdminDataError('CONFLICT', `Request ${status}`, 'decided');
    return c;
  };
  const post = ({ row }: Correction, by: AdminActor, now: Date): void => {
    if (row.reversal) return;
    const target = journals.find((j) => j.id === row.journalId)!;
    if (target.reversedById) throw new AdminDataError('CONFLICT', 'Journal already reversed', 'reversed');
    const at = now.toISOString();
    const id = uuid(`e5${String(journals.length).padStart(3, '0')}`);
    journals.unshift({ id, kind: 'reversal', effectiveAt: at, createdAt: at, ...(target.transferId ? { transferId: target.transferId } : {}), reversesId: target.id, postings: target.postings.map((p) => ({ ...p, amount: money(-p.amount.minor, p.amount.currency) })) });
    target.reversedById = id;
    row.reversal = { journalId: id, effectiveAt: at };
    log(by, 'ledger_correction.execute', target.id, now, row.reason);
  };
  return {
    async listLedgerCorrections({ status, cursor }, by) {
      requireFinance(by);
      if (cursor) throw new AdminDataError('INVALID', 'The cursor is not one of this list');
      return { items: corrections.map((c) => shown(c, new Date())).filter((c) => !status || c.status === status) };
    },
    async proposeLedgerCorrection({ journalId, reason, key }, by, now) {
      requireFinance(by);
      const again = corrections.find((c) => c.key === key);
      if (again) {
        if (again.row.journalId !== journalId.toLowerCase()) throw new AdminDataError('CONFLICT', 'This Idempotency-Key was used for another correction');
        return shown(again, now);
      }
      const target = journals.find((j) => j.id === journalId.toLowerCase());
      if (!target) throw new AdminDataError('NOT_FOUND', 'Journal not found');
      if (target.reversedById) throw new AdminDataError('CONFLICT', 'Journal already reversed', 'reversed');
      const made: Correction = { key, approvers: [], row: { id: uuid(`f${String(corrections.length + 1).padStart(4, '0')}`), journalId: target.id, reason, status: 'awaiting_second_approval', approvals: 0, required: 2, requestedBy: by.subject, expiresAt: new Date(now.getTime() + week).toISOString() } };
      corrections.unshift(made);
      return shown(made, now);
    },
    async approveLedgerCorrection(id, by, now) {
      const c = decidable(id, by, now);
      if (c.row.requestedBy === by.subject && !ownApproval) throw new AdminDataError('FORBIDDEN', 'The proposer cannot approve their own ledger correction', 'own');
      if (c.row.status !== 'approved') {
        if (c.approvers.includes(by.subject)) throw new AdminDataError('SAME_APPROVER', 'This person already decided');
        c.approvers.push(by.subject);
        c.row.approvals = c.approvers.length;
        if (c.row.approvals >= c.row.required || c.row.requestedBy === by.subject) c.row.status = 'approved';
      }
      if (c.row.status === 'approved') post(c, by, now);
      return shown(c, now);
    },
    async rejectLedgerCorrection(id, _reason, by, now) {
      const c = decidable(id, by, now);
      if (c.row.status === 'approved') throw new AdminDataError('CONFLICT', 'Request already approved', 'decided');
      if (c.approvers.includes(by.subject)) throw new AdminDataError('SAME_APPROVER', 'This person already decided');
      c.row.status = 'rejected';
      return shown(c, now);
    },
    async getLedgerJournal(id, by) {
      requireFinance(by);
      const j = journals.find((x) => x.id === id.toLowerCase());
      if (!j) throw new AdminDataError('NOT_FOUND', 'Journal not found');
      return structuredClone(j);
    },
    async listLedgerJournals(filter, cursor, by) {
      requireFinance(by);
      const id = filter.id.toLowerCase();
      const found = journals.filter((j) => (filter.by === 'transferId' ? j.transferId === id : j.postings.some((p) => (filter.by === 'partyId' ? p.ownerPartyId : p.accountId) === id)));
      const cursorAt = (n: number) => `${filter.by}.${id}.${n}`;
      const from = cursor ? Number(cursor.split('.')[2]) : 0;
      if (cursor && !(Number.isInteger(from) && cursor === cursorAt(from))) throw new AdminDataError('INVALID', 'The cursor is not one of this list');
      return { items: structuredClone(found.slice(from, from + PAGE)), ...(found.length > from + PAGE ? { nextCursor: cursorAt(from + PAGE) } : {}) };
    },
  };
}

// A16 Webhooks (T-1829): three seeded messages, for admins only; one replay key makes one attempt, and only an active endpoint takes one.
function memoryWebhooks(log: (actor: AdminActor, action: string, subject: string, now: Date, detail?: string) => void): Pick<AdminData, 'listWebhookDeliveries' | 'replayWebhookDelivery'> {
  const [yeshiva, kollel] = ['01932e5a-0000-7000-8000-0000000000f1', '01932e5a-0000-7000-8000-0000000000f2'];
  const sent = (n: number, status: WebhookAttemptRow['status'], responseStatus: number, at: string): WebhookAttemptRow => ({ attemptNumber: n, status, responseStatus, at });
  const main = { endpointId: 'ep_demo_main', url: 'https://hooks.yeshiva.example/zuz', active: true };
  const deliveries: WebhookDeliveryRow[] = [
    { messageId: 'msg_demo_3', institutionId: yeshiva!, institutionName: 'Yeshivat Example', eventType: 'payout.status_changed', sentAt: '2026-10-03T09:00:00Z', endpoints: [{ ...main, attempts: [{ ...sent(1, 'failed', 500, '2026-10-03T09:00:00Z'), nextRetryAt: '2026-10-03T09:00:05Z' }] }] },
    {
      messageId: 'msg_demo_2',
      institutionId: yeshiva!,
      institutionName: 'Yeshivat Example',
      eventType: 'collection.paid',
      sentAt: '2026-10-02T09:00:00Z',
      endpoints: [
        { ...main, attempts: [sent(1, 'succeeded', 200, '2026-10-02T09:00:00Z')] },
        { endpointId: 'ep_demo_old', url: 'https://old.yeshiva.example/zuz', active: false, attempts: [sent(7, 'exhausted', 410, '2026-10-02T09:00:00Z')] },
      ],
    },
    { messageId: 'msg_demo_1', institutionId: kollel!, institutionName: 'Kollel Example', eventType: 'member.onboarded', sentAt: '2026-10-01T09:00:00Z', endpoints: [{ endpointId: 'ep_demo_kollel', url: 'https://hooks.kollel.example/zuz', active: true, attempts: [sent(1, 'succeeded', 204, '2026-10-01T09:00:00Z')] }] },
  ];
  const replays = new Map<string, WebhookAttemptRow>();
  const requireAdmin = (by: AdminActor) => {
    if (!by.roles.includes('admin')) throw new AdminDataError('FORBIDDEN', 'Only Zuz admins see and replay webhooks');
  };
  return {
    async listWebhookDeliveries(filter, _cursor, by) {
      requireAdmin(by);
      return { items: structuredClone(deliveries.filter((d) => (!filter.institutionId || d.institutionId === filter.institutionId) && (!filter.eventType || d.eventType === filter.eventType))) };
    },
    async replayWebhookDelivery(messageId, endpointId, key, by) {
      requireAdmin(by);
      if (key.length < 8 || key.length > 128) throw new AdminDataError('INVALID', 'The idempotency key must be 8 to 128 characters');
      const endpoint = deliveries.find((d) => d.messageId === messageId)?.endpoints.find((e) => e.endpointId === endpointId && e.active);
      if (!endpoint) throw new AdminDataError('NOT_FOUND', 'Message or endpoint not found for this institution');
      const once = `${messageId}:${endpointId}:${by.subject}:${key}`;
      let made = replays.get(once);
      if (!made) {
        const now = new Date();
        made = sent(Math.max(0, ...endpoint.attempts.map((a) => a.attemptNumber)) + 1, 'succeeded', 200, now.toISOString());
        endpoint.attempts.push(made);
        replays.set(once, made);
        log(by, 'ops.webhook.replay', messageId, now, endpointId);
      }
      return { ...made };
    },
  };
}

// Assistant clients (T-1875): the API's rules for them (T-1873): any staff reads; compliance or admin blocks, which ends every
// grant, or unblocks, which gives none back. A client already in the asked state is answered as it is.
function memoryAssistants(log: (actor: AdminActor, action: string, subject: string, now: Date, detail?: string) => void): Pick<AdminData, 'listAssistantClients' | 'blockAssistantClient' | 'unblockAssistantClient'> {
  const clients: AssistantClientRow[] = [
    { clientId: 'https://helper.example/client.json', clientName: 'Budget Helper (demo)', status: 'blocked', blockedReason: 'Demo seed', activeGrants: 0, lastUsedAt: '2026-10-20T08:00:00Z', calls: 0, rateLimited: 0 },
    { clientId: 'https://planner.example/client.json', clientName: 'Trip Planner', status: 'active', activeGrants: 1, lastUsedAt: '2026-10-31T20:00:00Z', calls: 14, rateLimited: 2 },
  ];
  const decide = (input: AssistantClientDecision, status: AssistantClientStatus, by: AdminActor, now: Date): AssistantClientRow => {
    if (!by.roles.includes('compliance') && !by.roles.includes('admin')) throw new AdminDataError('FORBIDDEN', 'Needs one of: compliance, admin');
    const reason = input.reason.trim();
    if (input.key.length < 8 || input.key.length > 128 || !reason || reason.length > 500) throw new AdminDataError('INVALID', 'An idempotency key and a reason of 1 to 500 characters are required');
    const c = clients.find((x) => x.clientId === input.clientId);
    if (!c) throw new AdminDataError('NOT_FOUND', 'No such assistant client');
    if (c.status !== status) {
      c.status = status;
      if (status === 'blocked') Object.assign(c, { blockedReason: reason, activeGrants: 0 });
      else delete c.blockedReason;
      log(by, status === 'blocked' ? 'agent.client.block' : 'agent.client.unblock', c.clientId, now, reason);
    }
    return { ...c };
  };
  return {
    async listAssistantClients(status) {
      const listed = clients.filter((c) => !status || c.status === status);
      return structuredClone(listed.sort((a, b) => Number(b.status === 'blocked') - Number(a.status === 'blocked') || (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? '')));
    },
    async blockAssistantClient(input, by, now) {
      return decide(input, 'blocked', by, now);
    },
    async unblockAssistantClient(input, by, now) {
      return decide(input, 'active', by, now);
    },
  };
}

// Add-on orders (T-1841): the rules of T-1839 and T-1840 that the pages show. The activation code is taken and not kept.
function memoryAddons(member: string, cases: { id: string; status: OpsCase['status'] }[], log: (actor: AdminActor, action: string, subject: string, now: Date, detail?: string) => void, ownApproval: boolean): Pick<AdminData, 'listAddonOrders' | 'getAddonOrder' | 'proposeAddonResolution' | 'approveAddonResolution' | 'rejectAddonResolution'> {
  const at = '2026-10-29T04:00:00Z';
  const base = { memberPartyId: member, sku: 'IL-10GB-30D', kind: 'esim' as const, provider: 'airalo', quantity: 1, price: money(1_299n, 'USD'), creditApplied: money(500n, 'USD'), cost: money(950n, 'USD'), createdAt: at, updatedAt: at, market: 'IL' as const, chargeJournalId: '01932e5a-0000-7000-8000-0000000e0001' };
  const orders: AddonOrderDetail[] = [
    { ...base, id: '01932e5a-0000-7000-8000-00000000ad01', state: 'fulfilling', attemptedAt: at, caseId: '01932e5a-0000-7000-8000-0000000c5004', events: [{ to: 'created', at }, { from: 'created', to: 'charged', at }, { from: 'charged', to: 'fulfilling', at }] },
    { ...base, id: '01932e5a-0000-7000-8000-00000000ad02', state: 'fulfilled', iccidLast4: '4417', vendorOrderId: 'V-DEMO-2', events: [{ to: 'created', at }, { from: 'fulfilling', to: 'fulfilled', at }] },
  ];
  const keys = new Map<string, { id: string; asked: string }>();
  const made = new Map<string, AddonResolutionRow>();
  const requireRole = (by: AdminActor, ...roles: string[]) => {
    if (!roles.some((r) => by.roles.includes(r))) throw new AdminDataError('FORBIDDEN', `Needs one of: ${roles.join(', ')}`);
  };
  const find = (id: string) => orders.find((o) => o.id === id);
  const shown = (o: AddonOrderDetail, by: AdminActor): AddonOrderDetail => {
    const copy = structuredClone(o);
    if (!by.roles.includes('finance')) delete copy.cost;
    if (!by.roles.includes('finance') && !by.roles.includes('ops')) {
      delete copy.vendorOrderId;
      delete copy.proposal?.vendorOrderId;
      delete copy.proposal?.note;
    }
    return copy;
  };
  const decide = (orderId: string, proposalId: string, by: AdminActor, approving = false) => {
    requireRole(by, 'finance');
    const o = find(orderId);
    const row = made.get(proposalId);
    if (!o || !row) throw new AdminDataError('NOT_FOUND', 'Proposal not found');
    if (o.proposal?.id !== proposalId) throw new AdminDataError('CONFLICT', 'Already decided', 'decided');
    if (o.proposal.requestedBy === by.subject && !(ownApproval && approving)) throw new AdminDataError('FORBIDDEN', 'A different finance member decides this proposal', 'own');
    return { o, row, proposal: o.proposal };
  };
  return {
    async listAddonOrders({ state, kind, memberPartyId, market = 'IL' }, _cursor, by) {
      requireRole(by, 'support', 'ops', 'finance');
      const listed = orders.filter((o) => o.market === market && (!state || o.state === state) && (!kind || o.kind === kind) && (!memberPartyId || o.memberPartyId === memberPartyId));
      // A row carries the list's fields alone.
      return { items: listed.map((o) => shown(o, by)).map(({ events: _e, proposal: _p, vendorOrderId: _v, market: _m, caseId: _c, attemptedAt: _a, chargeJournalId: _j, ...row }) => row), market, markets: ['IL'] };
    },
    async getAddonOrder(id, by) {
      requireRole(by, 'support', 'ops', 'finance');
      const o = find(id);
      return o ? shown(o, by) : undefined;
    },
    async proposeAddonResolution(input: AddonProposalInput, by, now) {
      requireRole(by, 'finance');
      const { key, ...rest } = input;
      const asked = createHash('sha256').update(JSON.stringify(rest)).digest('hex');
      const prior = keys.get(key);
      if (prior) {
        if (prior.asked !== asked) throw new AdminDataError('CONFLICT', 'Key used', 'key_used');
        return { ...made.get(prior.id)! };
      }
      const o = find(input.orderId);
      if (!o) throw new AdminDataError('NOT_FOUND', 'Order not found');
      if (o.state !== 'fulfilling') throw new AdminDataError('CONFLICT', 'Outcome known', 'not_unknown');
      if (o.proposal) throw new AdminDataError('CONFLICT', 'A proposal is open', 'open');
      const id = `01932e5a-0000-7000-8000-00000000ab${String(made.size + 1).padStart(2, '0')}`;
      o.proposal = { id, outcome: input.outcome, note: input.note, ...(input.outcome === 'purchased' ? { vendorOrderId: input.vendorOrderId, iccidLast4: input.iccid.slice(-4) } : {}), requestedBy: by.subject, requestedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 7 * 86_400_000).toISOString() };
      made.set(id, { id, status: 'awaiting_second_approval', outcome: input.outcome, orderState: o.state });
      keys.set(key, { id, asked });
      log(by, 'addon_resolution.propose', o.id, now);
      return { ...made.get(id)! };
    },
    async approveAddonResolution({ orderId, proposalId }, by, now) {
      const { o, row, proposal } = decide(orderId, proposalId, by, true);
      const sold = proposal.outcome === 'purchased';
      Object.assign(o, { state: sold ? 'fulfilled' : 'refunded', updatedAt: now.toISOString(), ...(sold ? { vendorOrderId: proposal.vendorOrderId, iccidLast4: proposal.iccidLast4 } : { refundJournalId: '01932e5a-0000-7000-8000-0000000e0002', failureCode: 'ESIM_NOT_PURCHASED' }) });
      o.events.push({ from: 'fulfilling', to: o.state, at: now.toISOString() });
      const open = cases.find((c) => c.id === o.caseId);
      if (open) open.status = 'resolved';
      delete o.caseId;
      delete o.proposal;
      Object.assign(row, { status: 'approved', orderState: o.state });
      log(by, 'addon_resolution.approve', o.id, now);
      return { ...row };
    },
    async rejectAddonResolution({ orderId, proposalId, reason }, by, now) {
      const { o, row } = decide(orderId, proposalId, by);
      delete o.proposal;
      row.status = 'rejected';
      log(by, 'addon_resolution.reject', o.id, now, reason);
      return { ...row };
    },
  };
}

// A closure refund paid by hand (T-2135): the rules of T-2134 that the page shows.
function memoryClosureRefunds(member: string, cases: { id: string; status: OpsCase['status'] }[], log: (actor: AdminActor, action: string, subject: string, now: Date, detail?: string) => void, ownApproval: boolean): Pick<AdminData, 'getClosureRefund' | 'proposeClosureRefundResolution' | 'approveClosureRefundResolution' | 'rejectClosureRefundResolution'> {
  const refund: ClosureRefundDetail = { id: '01932e5a-0000-7000-8000-00000000cf01', market: 'IL', partyId: member, loadTransferId: '01932e5a-0000-7000-8000-00000000cf02', amount: money(36_500n, 'ILS'), sourceAmount: money(10_000n, 'USD'), state: 'submitted', waitsByHand: true, createdAt: '2026-10-29T04:00:00Z' };
  const keys = new Map<string, { id: string; asked: string }>();
  const made = new Map<string, ClosureRefundResolutionRow>();
  const requireFinance = (by: AdminActor) => {
    if (!by.roles.includes('finance')) throw new AdminDataError('FORBIDDEN', 'Needs one of: finance');
  };
  const decide = (proposalId: string, by: AdminActor, approving = false) => {
    const row = made.get(proposalId);
    if (!row) throw new AdminDataError('NOT_FOUND', 'Proposal not found');
    if (refund.proposal?.id !== proposalId) throw new AdminDataError('CONFLICT', 'Already decided', 'decided');
    if (refund.proposal.requestedBy === by.subject && !(ownApproval && approving)) throw new AdminDataError('FORBIDDEN', 'A different finance member decides this proposal', 'own');
    return { row, proposal: refund.proposal };
  };
  return {
    async getClosureRefund(id) {
      return id === refund.id ? structuredClone(refund) : undefined;
    },
    async proposeClosureRefundResolution(input: ClosureRefundProposalInput, by, now) {
      requireFinance(by);
      const { key, ...rest } = input;
      const asked = createHash('sha256').update(JSON.stringify(rest)).digest('hex');
      const prior = keys.get(key);
      if (prior) {
        if (prior.asked !== asked) throw new AdminDataError('CONFLICT', 'Key used', 'key_used');
        return { ...made.get(prior.id)! };
      }
      if (input.refundId !== refund.id) throw new AdminDataError('NOT_FOUND', 'Refund not found');
      if (!refund.waitsByHand) throw new AdminDataError('CONFLICT', 'Not waiting', 'not_waiting');
      if (refund.proposal) throw new AdminDataError('CONFLICT', 'A proposal is open', 'open');
      const id = `01932e5a-0000-7000-8000-00000000cb${String(made.size + 1).padStart(2, '0')}`;
      refund.proposal = { id, outcome: input.outcome, ...(input.outcome === 'paid' ? { reference: input.reference, paidOn: input.paidOn } : {}), requestedBy: by.subject, expiresAt: new Date(now.getTime() + 7 * 86_400_000).toISOString() };
      made.set(id, { id, status: 'awaiting_second_approval', outcome: input.outcome, refundState: refund.state });
      keys.set(key, { id, asked });
      log(by, 'closure_refund.propose', refund.id, now);
      return { ...made.get(id)! };
    },
    async approveClosureRefundResolution({ proposalId }, by, now) {
      requireFinance(by);
      const done = made.get(proposalId);
      // A repeat of an approval writes nothing more.
      if (done?.status === 'approved') return { ...done };
      const { row, proposal } = decide(proposalId, by, true);
      Object.assign(refund, { waitsByHand: false, ...(proposal.outcome === 'paid' ? { state: 'settled' } : { state: 'failed', failureCode: 'NOT_PAID_BY_HAND' }) });
      delete refund.proposal;
      const open = cases.find((c) => c.id === '01932e5a-0000-7000-8000-0000000c5005');
      if (open) open.status = 'resolved';
      Object.assign(row, { status: 'approved', refundState: refund.state });
      log(by, 'closure_refund.approve', refund.id, now);
      return { ...row };
    },
    async rejectClosureRefundResolution({ proposalId, reason }, by, now) {
      requireFinance(by);
      const { row } = decide(proposalId, by);
      delete refund.proposal;
      row.status = 'rejected';
      log(by, 'closure_refund.reject', refund.id, now, reason);
      return { ...row };
    },
  };
}

// A payout held as unconfirmed (T-2165): the rules of T-2163 that the page shows.
function memoryHeldPayouts(log: (actor: AdminActor, action: string, subject: string, now: Date, detail?: string) => void, ownApproval: boolean): Pick<AdminData, 'listHeldPayouts' | 'proposePayoutEnd' | 'approvePayoutEnd' | 'rejectPayoutEnd'> {
  const payout: HeldPayout = { id: '01932e5a-0000-7000-8000-00000000fa01', market: 'IL', payerKind: 'member', amount: money(120_000n, 'ILS'), ibanLast4: '4321', state: 'processing', createdAt: '2026-10-28T09:00:00Z', heldAt: '2026-10-28T09:30:00Z', payoutKey: 'demo-payout-key-1' };
  let ended = false;
  const keys = new Map<string, { id: string; asked: string }>();
  const made = new Map<string, PayoutEndRow>();
  const requireRole = (by: AdminActor, ...roles: string[]) => {
    if (!roles.some((r) => by.roles.includes(r))) throw new AdminDataError('FORBIDDEN', `Needs one of: ${roles.join(', ')}`);
  };
  const decide = (proposalId: string, by: AdminActor, approving = false) => {
    const row = made.get(proposalId);
    if (!row) throw new AdminDataError('NOT_FOUND', 'Proposal not found');
    if (payout.proposal?.id !== proposalId) throw new AdminDataError('CONFLICT', 'Already decided', 'decided');
    if (payout.proposal.requestedBy === by.subject && !(ownApproval && approving)) throw new AdminDataError('FORBIDDEN', 'A different finance member decides this proposal', 'own');
    return { row, proposal: payout.proposal };
  };
  return {
    async listHeldPayouts(_query, by) {
      requireRole(by, 'admin', 'finance', 'ops');
      return { markets: [{ market: 'IL', items: ended ? [] : [structuredClone(payout)] }] };
    },
    async proposePayoutEnd(input, by, now) {
      requireRole(by, 'finance');
      const { key, ...rest } = input;
      const asked = createHash('sha256').update(JSON.stringify(rest)).digest('hex');
      const prior = keys.get(key);
      if (prior) {
        if (prior.asked !== asked) throw new AdminDataError('CONFLICT', 'Key used', 'key_used');
        return { ...made.get(prior.id)! };
      }
      if (input.payoutId !== payout.id) throw new AdminDataError('NOT_FOUND', 'Payout not found');
      if (ended) throw new AdminDataError('CONFLICT', 'Not waiting', 'not_waiting');
      if (payout.proposal) throw new AdminDataError('CONFLICT', 'A proposal is open', 'open');
      const id = `01932e5a-0000-7000-8000-00000000fb${String(made.size + 1).padStart(2, '0')}`;
      payout.proposal = { id, outcome: input.outcome, ...(input.outcome === 'paid' ? { reference: input.reference, paidOn: input.paidOn } : {}), requestedBy: by.subject, expiresAt: new Date(now.getTime() + 7 * 86_400_000).toISOString() };
      made.set(id, { id, status: 'awaiting_second_approval', outcome: input.outcome, payoutState: payout.state });
      keys.set(key, { id, asked });
      log(by, 'payout_end.propose', payout.id, now);
      return { ...made.get(id)! };
    },
    async approvePayoutEnd({ proposalId }, by, now) {
      requireRole(by, 'finance');
      const done = made.get(proposalId);
      // A repeat of an approval writes nothing more.
      if (done?.status === 'approved') return { ...done };
      const { row, proposal } = decide(proposalId, by, true);
      ended = true;
      delete payout.proposal;
      Object.assign(row, { status: 'approved', payoutState: proposal.outcome === 'paid' ? 'settled' : 'failed' });
      log(by, 'payout_end.approve', payout.id, now);
      return { ...row };
    },
    async rejectPayoutEnd({ proposalId, reason }, by, now) {
      requireRole(by, 'finance');
      const { row } = decide(proposalId, by);
      delete payout.proposal;
      row.status = 'rejected';
      log(by, 'payout_end.reject', payout.id, now, reason);
      return { ...row };
    },
  };
}

// The per-diem loads that wait for finance (T-2392): one finance can end and one only the bank can, with the rules of T-2381 that the page shows.
function memoryTopUpEnds(log: (actor: AdminActor, action: string, subject: string, now: Date, detail?: string) => void, ownApproval: boolean): Pick<AdminData, 'listTopUpEnds' | 'proposeTopUpEnd' | 'approveTopUpEnd' | 'rejectTopUpEnd'> {
  const load = (tail: string, onlyBankCanEnd: boolean): TopUpEndLoad => {
    const id = `01932e5a-0000-7000-8000-00000000${tail}`;
    return { id, market: 'IL', amount: money(37_000n, 'ILS'), createdAt: '2026-10-27T09:00:00Z', topUp: money(10_000n, 'USD'), attempt: { number: 1, state: 'submitted', memo: `topup:${id}:1` }, returned: false, onlyBankCanEnd, ...(onlyBankCanEnd ? {} : { endableFrom: '2026-10-28T09:00:00Z' }) };
  };
  const loads = [load('fd01', false), load('fd02', true)];
  const keys = new Map<string, { id: string; asked: string }>();
  const made = new Map<string, TopUpEndRow & { loadId: string }>();
  const requireRole = (by: AdminActor, ...roles: string[]) => {
    if (!roles.some((r) => by.roles.includes(r))) throw new AdminDataError('FORBIDDEN', `Needs one of: ${roles.join(', ')}`);
  };
  const row = ({ loadId: _l, ...r }: TopUpEndRow & { loadId: string }): TopUpEndRow => r;
  const decide = (loadId: string, proposalId: string, by: AdminActor, approving = false) => {
    const kept = made.get(proposalId);
    if (!kept || kept.loadId !== loadId) throw new AdminDataError('NOT_FOUND', 'Proposal not found');
    const found = loads.find((l) => l.id === loadId);
    if (found?.proposal?.id !== proposalId) throw new AdminDataError('CONFLICT', 'Already decided', 'decided');
    if (found.proposal.requestedBy === by.subject && !(ownApproval && approving)) throw new AdminDataError('FORBIDDEN', 'A different finance member decides this proposal', 'own');
    return { kept, found, proposal: found.proposal };
  };
  return {
    async listTopUpEnds(_query, by) {
      requireRole(by, 'admin', 'finance', 'ops');
      return { markets: [{ market: 'IL', items: structuredClone(loads) }] };
    },
    async proposeTopUpEnd(input, by, now) {
      requireRole(by, 'finance');
      const { key, ...rest } = input;
      const asked = createHash('sha256').update(JSON.stringify(rest)).digest('hex');
      const prior = keys.get(key);
      if (prior) {
        if (prior.asked !== asked) throw new AdminDataError('CONFLICT', 'Key used', 'key_used');
        return row(made.get(prior.id)!);
      }
      const found = loads.find((l) => l.id === input.loadId);
      if (!found) throw new AdminDataError('CONFLICT', 'Not waiting', 'not_pending');
      if (found.onlyBankCanEnd) throw new AdminDataError('CONFLICT', 'The bank answered', 'bank_answered');
      if (found.proposal) throw new AdminDataError('CONFLICT', 'A proposal is open', 'proposal_open');
      const id = `01932e5a-0000-7000-8000-00000000fe${String(made.size + 1).padStart(2, '0')}`;
      found.proposal = { id, outcome: input.outcome, ...(input.reference ? { reference: input.reference } : {}), ...(input.paidOn ? { paidOn: input.paidOn } : {}), ...(found.attempt ? { attempt: found.attempt.number } : {}), requestedBy: by.subject, expiresAt: new Date(now.getTime() + 7 * 86_400_000).toISOString() };
      made.set(id, { id, loadId: found.id, status: 'awaiting_second_approval', outcome: input.outcome, loadState: 'pending' });
      keys.set(key, { id, asked });
      log(by, 'topup_end.propose', found.id, now);
      return row(made.get(id)!);
    },
    async approveTopUpEnd({ loadId, proposalId }, by, now) {
      requireRole(by, 'finance');
      const done = made.get(proposalId);
      // A repeat of an approval writes nothing more.
      if (done?.loadId === loadId && done.status === 'approved') return row(done);
      const { kept, found, proposal } = decide(loadId, proposalId, by, true);
      loads.splice(loads.indexOf(found), 1);
      Object.assign(kept, { status: 'approved', loadState: proposal.outcome === 'payer_repaid' ? 'failed' : 'settled' });
      log(by, 'topup_end.approve', loadId, now);
      return row(kept);
    },
    async rejectTopUpEnd({ loadId, proposalId, reason }, by, now) {
      requireRole(by, 'finance');
      const { kept, found } = decide(loadId, proposalId, by);
      delete found.proposal;
      kept.status = 'rejected';
      log(by, 'topup_end.reject', loadId, now, reason);
      return row(kept);
    },
  };
}

const summary = (c: CustomerRecord) => ({ partyId: c.partyId, displayName: c.displayName, phone: c.phone, email: c.email, status: c.status, locale: c.locale, mode: c.mode, createdAt: c.createdAt });

