// AdminData over the API (T-0906, T-0907, T-0908, ADR-013): the console's server side calls
// /admin/* through the typed SDK with a fresh staff token per call. The API stamps actors from the
// token and timestamps from its own clock, so the `by` and `now` the screens pass stay local.
// One API runs per market on one shared database (T-0026, T-0913): club-wide data comes from the
// HOME_MARKET API, provider bindings from each configured market's own, and `apiFor(market)` is the route a
// provider-calling staff action takes to the member's market.
import { fromWire, gateSigned } from '@zuz/domain';
import { ApiError, createClient, type Client, type Schemas } from '@zuz/sdk';
import type { StaffSigner } from '../auth/staff-token.ts';
import type { Market } from '@zuz/ports';
import { GATE_KEY_USED_COPY, missingGateWords } from '../providers/flag-errors.ts';
import { gatesFor } from '../providers/release-gates.ts';
import { AdminDataError, CreditLimitOutcomeUnknownError, FxOutcomeUnknownError, InstitutionOutcomeUnknownError, StaffOutcomeUnknownError, RiskTierBlockedError, RiskTierOutcomeUnknownError, ComplianceOutcomeUnknownError, LedgerCorrectionOutcomeUnknownError, KybChecksOffError, KybOutcomeUnknownError, PayoutOutcomeUnknownError, WebhookReplayOutcomeUnknownError, AssistantClientOutcomeUnknownError, AgentGrantOutcomeUnknownError, type AssistantClientDecision, type AssistantClientRow, type AssistantClientStatus, type WebhookAttemptRow, type WebhookDeliveryRow, type AdminActor, type AdminData, type Alert, type Complaint, type CreditLimitRow, type CreditProposalRow, type CustomerRecord, type CustomerSummary, type Deposit, type GrantCall, type FlagState, type FxRateRow, type InstitutionDetail, type InstitutionRow, type InstitutionStaffRow, type StaffGrantRow, type KybIdentityCheckView, type KybStatus, type KybView, type LegalInForce, type LegalOverview, type LedgerCorrectionRow, type LedgerJournal, type LegalProposalRow, type OpsCase, type PayoutAccountRow, type PlanVersionRow, type PriceRuleRow, type ProviderBinding, type RaiseBlock, type Risk, type RiskTierProposalRow, type RiskTierRecord, type StaffChangeRow, type StaffMemberRow, type FxConversionEndRow, AddonResolutionOutcomeUnknownError, type AddonOrderDetail, type AddonOrderRow, type AddonResolutionRow, ClosureRefundOutcomeUnknownError, type ClosureRefundDetail, type ClosureRefundResolutionRow, PayoutEndOutcomeUnknownError, type HeldPayout, type PayoutEndRow, TopUpEndOutcomeUnknownError, type TopUpEndLoad, type TopUpEndRow } from './types.ts';

/** Every market the club knows; the console serves only those with an API URL (`httpAdminData(...).markets`). */
export const MARKETS: readonly Market[] = ['IL', 'US'];
/** Club-wide reads and writes go here; any market's API serves them from the shared database, so the choice is fixed. */
export const HOME_MARKET: Market = 'IL';

export interface HttpAdminDataOptions {
  /** Each configured market's API base URL, with its `/v1` prefix. IL is required; a market left out is not available (T-1180). */
  apis: Readonly<Record<typeof HOME_MARKET, string> & Partial<Record<Market, string>>>;
  signer: StaffSigner;
  /** Who is acting on this request (from the proxy's headers). */
  actor: () => Promise<AdminActor>;
  fetch?: typeof fetch | undefined;
  /** When tokens are signed; the wall clock unless the demo shares its own (`panelClock`, local only). */
  clock?: (() => Promise<Date>) | undefined;
  /**
   * The staff step-up token of this request, from the httpOnly `zuz_admin_stepup` cookie (T-1491), or undefined when there is none (T-1495).
   * Sent as `X-Step-Up` on every sensitive admin operation; with none the API answers 401 STEP_UP_REQUIRED, which surfaces as `StepUpRequiredError`.
   */
  stepUpToken?: (() => Promise<string | undefined>) | undefined;
}

/**
 * The API asked for a fresh staff step-up (401 STEP_UP_REQUIRED). Deliberately NOT an `AdminDataError`: the route handlers' own
 * `catch (e) { if (e instanceof AdminDataError) ... }` lines let it through untouched to `withStepUpRoute` (src/ui/step-up-route.ts), which
 * answers the prompt, instead of reporting it as a CONFLICT. A scan test keeps every route handler that calls a guarded operation behind that wrapper.
 */
export class StepUpRequiredError extends Error {
  readonly code = 'STEP_UP_REQUIRED' as const;
  readonly stepUpRequired = true as const;
  constructor(message: string) {
    super(message);
    this.name = 'StepUpRequiredError';
  }
}

/** One data call as the `Result` that `withStepUp` retries on: `STEP_UP_REQUIRED` for the ask, the error code for any other `AdminDataError`, anything else thrown. */
export async function asStepUpResult<T>(call: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; code: string }> {
  try {
    return { ok: true, value: await call() };
  } catch (e) {
    if (e instanceof StepUpRequiredError) return { ok: false, code: 'STEP_UP_REQUIRED' };
    if (e instanceof AdminDataError) return { ok: false, code: e.code };
    throw e;
  }
}

/**
 * The demo's shared clock, read from the simulator panel's `/health` (`{ clock }`) before each signature. The API
 * checks a staff token against that clock, so a console signing at the wall clock would hand it tokens that have
 * expired the moment the panel moves time forward.
 */
export const panelClock =
  (url: string, fetchImpl: typeof fetch = fetch) =>
  async (): Promise<Date> => {
    const res = await fetchImpl(url);
    const body = (res.ok ? await res.json() : {}) as { clock?: unknown };
    if (typeof body.clock !== 'string' || Number.isNaN(Date.parse(body.clock))) throw new AdminDataError('UNAVAILABLE', 'The local shared clock did not answer');
    return new Date(body.clock);
  };

export const flagState = (f: Schemas['AdminFlag']): FlagState => ({
  key: f.key,
  on: f.value,
  // A flag that is on is past its checklist, which starts again when the flag goes off (T-2294).
  gatesTicked: gatesFor(f.key).filter((g) => f.value || f.signoffs?.some((s) => s.gate === g.id && gateSigned(g.id, s.outcome))).map((g) => g.id),
  signoffs: (f.signoffs ?? []).map((s) => ({ gate: s.gate, outcome: s.outcome, note: s.note, by: s.by, at: s.at })),
  ...(f.pendingFlip ? { pendingFlip: { requestId: f.pendingFlip.id, to: (f.pendingFlip.payload as { to?: boolean }).to === true, requestedBy: f.pendingFlip.requestedBy, approvals: [f.pendingFlip.requestedBy], requestedAt: f.pendingFlip.expiresAt } } : {}),
  ...(f.changedAt ? { lastChangedAt: f.changedAt } : {}),
});

/** A flip the API refuses with the gates that are left (T-2295) is told by their labels. */
const flipWrite = async <T>(key: string, write: () => Promise<T>): Promise<T> => {
  try {
    return await write();
  } catch (e) {
    const left = e instanceof ApiError && e.problem.code === 'VALIDATION_FAILED' ? (e.problem as { missingGates?: unknown }).missingGates : undefined;
    if (Array.isArray(left)) throw new AdminDataError('GATES_INCOMPLETE', missingGateWords(key, left.map(String)));
    return mapError(e);
  }
};

/** The API already masks the phone; the console keeps the masked form and has no email to show. */
export const customerSummary = (c: Schemas['AdminCustomerSummary']): CustomerSummary => ({ partyId: c.partyId, displayName: c.displayName, phone: c.phoneMasked, status: c.status, locale: c.locale, mode: c.mode, createdAt: c.createdAt });

export const customerRecord = (c: Schemas['AdminCustomer']): CustomerRecord => ({
  ...customerSummary(c),
  kyc: { status: c.kyc.status, tier: c.kyc.tier, provider: c.kyc.provider, checkedAt: c.kyc.checkedAt },
  // The API names the other party by id; the console shows the institution and leaves the funder's name to the roster.
  memberships: c.memberships.map((m) => ({ id: m.id, planCode: m.planCode, status: m.status, institutionName: m.institutionName, currentPeriodEnd: m.currentPeriodEnd })),
  accounts: c.purses.map((p) => ({ id: p.id, currency: p.currency, available: fromWire(p.available), holds: fromWire(p.holds) })),
  cards: c.cards.map((k) => ({ id: k.id, last4: k.last4, type: k.type, status: k.status, tokens: k.tokens })),
  cases: c.openCases.map((k) => ({ id: k.id, kind: k.kind, severity: k.severity, status: k.status, openedAt: k.openedAt })),
  consents: c.consents.map((x) => ({ document: x.document, version: String(x.version), acceptedAt: x.acceptedAt })),
  grants: c.grants.map((g) => ({ id: g.id, clientName: g.clientName, scopes: [...g.scopes], createdAt: g.createdAt, lastUsedAt: g.lastUsedAt, revokedAt: g.revokedAt })),
  feeAuthorizations: c.feeAuthorizations.map((a) => ({ id: a.id, holderKind: a.holderKind, institutionName: a.institutionName, signerRole: a.signerRole, agreementVersion: a.agreementVersion, fee: fromWire(a.fee), grantedAt: a.grantedAt, revokedAt: a.revokedAt, revocationReason: a.revocationReason })),
  audit: c.audit.map((e) => ({ at: e.at, actor: e.actorId, action: e.action, detail: e.reason })),
  restrictedUntil: c.restrictedUntil,
  ...(c.riskTier ? { riskTier: c.riskTier } : {}),
});

export const complaint = (c: Schemas['AdminComplaint']): Complaint => ({
  id: c.id,
  partyId: c.partyId,
  channel: c.channel,
  category: c.category,
  summary: c.summary,
  openedAt: c.openedAt,
  acknowledgedAt: c.acknowledgedAt,
  resolvedAt: c.resolvedAt,
  status: c.status,
  owner: c.owner,
  escalatedToBank: c.escalatedToBank,
});

export const alert = (a: Schemas['AdminAlert']): Alert => ({
  id: a.id,
  kind: a.kind,
  severity: a.severity,
  status: a.status,
  partyId: a.partyId,
  summary: a.summary,
  openedAt: a.openedAt,
  decidedBy: a.decidedBy,
  decidedAt: a.decidedAt,
  note: a.note,
});

export const institutionRow = (i: Schemas['AdminInstitution']): InstitutionRow => ({ id: i.id, name: i.name, market: i.market, activeStaff: i.activeStaff, createdAt: i.createdAt });

export const deposit = (d: Schemas['InstitutionDeposit']): Deposit => ({
  id: d.id,
  amount: fromWire(d.amount),
  rail: d.rail,
  bankReference: d.bankReference,
  valueDate: d.valueDate,
  note: d.note,
  status: d.status,
  approvals: d.approvals,
  recordedByMe: d.recordedByMe,
  createdAt: d.createdAt,
  decidedAt: d.decidedAt,
});

/** An ops case (T-0930) as the queue reads it; the payload is kept as the job wrote it, to be shown as text. */
export const opsCase = (c: Schemas['OpsCase']): OpsCase => ({
  id: c.id,
  kind: c.kind,
  severity: c.severity,
  status: c.status,
  summary: c.summary,
  payload: { ...c.payload },
  openedAt: c.openedAt,
  version: c.version,
  assignedTo: c.assignedTo,
  assignedAt: c.assignedAt,
  decidedBy: c.decidedBy,
  decidedAt: c.decidedAt,
  note: c.note,
});
/** A plan version (T-0932) as A13 reads it, the price in bigint. */
export const planVersion = (v: Schemas['PlanVersion']): PlanVersionRow => ({
  planCode: v.planCode,
  name: v.name,
  version: v.version,
  market: v.market,
  price: fromWire(v.price),
  termMonths: v.termMonths,
  entitlements: Object.fromEntries(Object.entries(v.entitlements).map(([k, e]) => [k, { limit: e.limit, unit: e.unit, period: e.period }])),
  fxMarkupBps: v.fxMarkupBps,
  effectiveFrom: v.effectiveFrom,
  state: v.state,
  offered: v.offered,
  proposedBy: v.proposedBy,
  reason: v.reason,
  createdAt: v.createdAt,
  decidedAt: v.decidedAt,
});

export const payoutAccount = (a: Schemas['PayoutAccount']): PayoutAccountRow => ({
  id: a.id,
  currency: a.currency,
  ibanMasked: a.ibanMasked,
  holderName: a.holderName,
  evidenceRef: a.evidenceRef,
  status: a.status,
  recordedBy: a.recordedBy,
  recordedAt: a.recordedAt,
  ...(a.approvedBy ? { approvedBy: a.approvedBy } : {}),
  ...(a.approvedAt ? { approvedAt: a.approvedAt } : {}),
});

export const creditLimit = (l: Schemas['CreditLimit']): CreditLimitRow => ({ currency: l.currency, limit: fromWire(l.limit), ...(l.setAt ? { setAt: l.setAt } : {}) });
/** A proposal's amount and reason are in the approval's payload, as the API wrote them. */
export const creditProposal = (r: Schemas['ApprovalRequest']): CreditProposalRow => {
  const p = r.payload as { limitMinor: string; currency: string; reason: string };
  return { id: r.id, status: r.status, limit: fromWire({ minor: p.limitMinor, currency: p.currency }), reason: p.reason, proposedBy: r.requestedBy, expiresAt: r.expiresAt };
};

export const riskProposal = (p: Schemas['RiskTierProposal']): RiskTierProposalRow => ({ id: p.id, partyId: p.partyId, from: p.from, to: p.to, reason: p.reason, proposedBy: p.proposedBy, status: p.status, expiresAt: p.expiresAt });
const riskLimits = (l: Schemas['RiskTierLimit']) => ({ ILS: fromWire(l.ILS), USD: fromWire(l.USD) });
const riskRecord = (v: Schemas['AdminRiskTier']): RiskTierRecord => ({
  tier: v.tier,
  ...(v.setBy ? { setBy: v.setBy } : {}),
  ...(v.reason ? { reason: v.reason } : {}),
  ...(v.setAt ? { setAt: v.setAt } : {}),
  limits: { new: riskLimits(v.limits.new), standard: riskLimits(v.limits.standard), trusted: riskLimits(v.limits.trusted) },
  raiseBlockedBy: [...v.raiseBlockedBy],
  ...(v.open ? { open: riskProposal(v.open) } : {}),
});
const RAISE_BLOCKS: readonly RaiseBlock[] = ['account_closed', 'recovery_hold', 'open_alert', 'kyc_level'];
/** The API's refusals of the proposer deciding their own proposal. */
const RISK_SAME_PERSON = ['A different compliance person decides a risk level change', 'This person already decided'];
/**
 * A risk level read: undefined while the changes are off, or there is no such member. Whatever else goes wrong, a lost
 * connection or an answer that cannot be read included, is an AdminDataError, so a caller can say that nothing was read.
 */
const unlessOff = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
  try {
    return await read();
  } catch (e) {
    if (e instanceof ApiError && (e.problem.code === 'FEATURE_OFF' || e.problem.code === 'NOT_FOUND')) return undefined;
    if (!(e instanceof ApiError)) throw new AdminDataError('UNAVAILABLE', 'The risk level could not be read');
    return mapError(e, true);
  }
};

/** A refused credit limit write the console has to tell apart from a conflict: KYB keeps credit closed, or too many requests. */
const creditRefusal = (e: ApiError): AdminDataError | undefined => {
  if (e.problem.code === 'FEATURE_OFF') return new AdminDataError('CONFLICT', e.message, 'kyb');
  return e.problem.code === 'RATE_LIMITED' ? new AdminDataError('CONFLICT', e.message, 'rate') : undefined;
};

/** The form field a refused payout account is about, read off the API's reason or payee problems. */
const payoutField = (problem: object): string | undefined => {
  const { reason, problems } = problem as { reason?: unknown; problems?: unknown };
  if (reason === 'holder_not_registered_name') return 'holderName';
  if (reason === 'no_registered_name') return 'registeredName';
  const list = Array.isArray(problems) ? problems.map(String) : [];
  if (list.some((p) => p.startsWith('IBAN') || p === 'NOT_ISRAELI')) return 'iban';
  return list.some((p) => p.startsWith('NAME')) ? 'holderName' : undefined;
};

const institutionStaffRow = (m: Schemas['InstitutionStaffMember']): InstitutionStaffRow => ({ partyId: m.partyId, role: m.role, active: m.active, phoneMasked: m.phoneMasked, ssoLinked: m.ssoLinked });
/** A grant's member, role and reason are in the approval's payload, as the API wrote them. */
const staffGrant = (r: Schemas['ApprovalRequest']): StaffGrantRow => {
  const p = r.payload as { partyId: string; role: StaffGrantRow['role']; reason: string; leavesNoAdmin?: boolean };
  return { id: r.id, partyId: p.partyId, role: p.role, reason: p.reason, requestedBy: r.requestedBy, status: r.status, expiresAt: r.expiresAt, ...(p.leavesNoAdmin ? { leavesNoAdmin: true } : {}) };
};
/** The API's reasons for refusing a staff change with a conflict, as the closed names the page has words for. */
const staffConflict = (detail: string): string | undefined => {
  if (/^Request already /.test(detail)) return 'decided';
  if (detail === 'Request expired') return 'expired';
  if (detail === 'Already staff of another institution') return 'elsewhere';
  return /account is /.test(detail) ? 'account' : undefined;
};

/** How long any call to the API waits for its answer, reads included (T-2201). */
export const API_TIMEOUT_MS = 20_000;

/** How long a create is waited for before its outcome counts as unknown (T-1800): well inside the load balancer's own limit. */
const CREATE_TIMEOUT_MS = 20_000;

/** The queue reads at most this many pages of 50: a longer queue is narrowed with the filters. */
const CASE_PAGES = 4;

const identityCheck = (c: Schemas['KybIdentityCheck'] | undefined): KybIdentityCheckView | undefined => c && { reference: c.reference, note: c.note, recordedAt: c.recordedAt, counts: c.counts };

/** The record as the API answers it, with the pending high-risk approval's outcome read off its payload. */
export const kybView = (r: Schemas['KybRecord']): KybView => {
  const p = r.pendingApproval;
  const payload = (p?.payload ?? {}) as { status?: KybStatus; risk?: Risk };
  return {
    decision: { status: r.decision.status, risk: r.decision.risk, reasons: [...r.decision.reasons], decidedAt: r.decision.decidedAt },
    people: r.people.map((x) => ({ id: x.id, fullName: x.fullName, roles: [...x.roles], linked: x.partyId !== undefined, partyId: x.partyId, replaced: x.replaced, kycTier: x.kycTier, identityCheck: identityCheck(x.identityCheck) })),
    checks: r.checks.map((c) => ({ id: c.id, kind: c.kind, personId: c.personId, result: c.result, provider: c.provider, evidenceRef: c.evidenceRef, checkedAt: c.checkedAt, disposition: c.disposition })),
    blocking: [...r.blocking],
    ...(p ? { pendingApproval: { id: p.id, status: p.status, outcome: payload.status ?? 'approved', risk: payload.risk, proposedByMe: r.proposedByMe === true } } : {}),
  };
};

/** The API's PriceRule as the screens read it. */
const priceRule = (r: Schemas['PriceRule']): PriceRuleRow => ({
  id: r.id,
  kind: r.kind,
  provider: r.provider,
  skuPattern: r.skuPattern,
  marginBps: r.marginBps,
  floor: fromWire(r.floor),
  roundTo99: r.roundTo99,
  priority: r.priority,
  state: r.state,
  proposedBy: r.proposedBy,
  reason: r.reason,
  createdAt: r.createdAt,
  activatedAt: r.activatedAt,
});

/** A staff account (T-1488) as A14 reads it: the address arrives masked and stays so. */
export const staffMember = (m: Schemas['ZuzStaffMember']): StaffMemberRow => ({ id: m.id, displayName: m.displayName, emailMasked: m.emailMasked, status: m.status, roles: [...m.roles], passkeys: m.passkeys, ...(m.lastSignInAt ? { lastSignInAt: m.lastSignInAt } : {}) });
export const staffChange = (c: Schemas['ZuzStaffChange']): StaffChangeRow => ({ id: c.id, staffId: c.staffId, change: c.change, ...(c.roles ? { roles: [...c.roles] } : {}), status: c.status, proposedBy: c.proposedBy, expiresAt: c.expiresAt });

/** A legal proposal (T-1622) as A08 reads it: the whole draft, kept as the API sent it (plain text, shown as text). */
export const legalProposal = (p: Schemas['LegalProposal']): LegalProposalRow => ({
  id: p.id,
  docKey: p.docKey,
  title: { en: p.title.en, he: p.title.he },
  body: { en: p.body.en, he: p.body.he },
  ...(p.changeSummary ? { changeSummary: { en: p.changeSummary.en, he: p.changeSummary.he } } : {}),
  material: p.material,
  effectiveAt: p.effectiveAt,
  expiresAt: p.expiresAt,
  status: p.status,
  approvals: p.approvals,
  requestedBy: p.requestedBy,
  ...(p.published ? { publishedVersion: p.published.version } : {}),
});
/** Only what the page shows of a text in force: the bodies stay behind. */
const legalInForce = (d: Schemas['LegalDocument']): LegalInForce => ({ docKey: d.docKey, version: d.version, title: { en: d.title.en, he: d.title.he }, effectiveAt: d.effectiveAt });

/** The field an API refusal names (T-1634), kept only when it is a short plain identifier. */
const FIELD_SHAPE = /^[A-Za-z][A-Za-z0-9_.]*$/;
const fieldOf = (problem: object): string | undefined => {
  const f = (problem as { field?: unknown }).field;
  return typeof f === 'string' && f.length <= 64 && FIELD_SHAPE.test(f) ? f : undefined;
};

/**
 * The conflicts on a case decision that the page words on their own: the case changed (T-2001), why an unanswered membership request was
 * not resolved (T-2221), or that its case is not dismissed (T-2259).
 */
export const DECISION_REASONS: readonly string[] = ['case_changed', 'request_settling', 'unaccounted_subscription', 'more_than_one_subscription', 'request_resolve_only'];
const decisionRefused = (e: unknown): never => {
  if (e instanceof ApiError && e.problem.code === 'IDEMPOTENCY_CONFLICT') {
    const { reason } = e.problem as { reason?: unknown };
    if (typeof reason === 'string' && DECISION_REASONS.includes(reason)) throw new AdminDataError('CONFLICT', e.message, reason);
  }
  throw e;
};

/**
 * The one mapping of API errors (T-2203). A conflict is only a 409, and a 429 is the console's `rate`. A 5xx that is not the API
 * answering that a feature or a provider is off, no answer, a timeout and, on a read, an answer that is not the API's own are not
 * refusals: a read is UNAVAILABLE, and a write passes them on as thrown, so it says neither "refused" nor "nothing happened".
 */
const mapError = (e: unknown, read = false): never => {
  if (e instanceof AdminDataError || e instanceof StepUpRequiredError) throw e;
  if (e instanceof ApiError) {
    const { code, title } = e.problem;
    if (e.status === 429) throw new AdminDataError('CONFLICT', e.message, 'rate');
    const own = title !== 'Unexpected response';
    if (own && (code === 'FEATURE_OFF' || code === 'PROVIDER_UNAVAILABLE')) throw new AdminDataError('UNAVAILABLE', e.message);
    if (e.status < 500 && (own || !read)) {
      if (code === 'STEP_UP_REQUIRED') throw new StepUpRequiredError(e.message);
      if (code === 'NOT_FOUND') throw new AdminDataError('NOT_FOUND', e.message);
      if (e.status === 409) throw new AdminDataError('CONFLICT', e.message);
      if (e.status === 403 || code === 'UNAUTHENTICATED') throw new AdminDataError('FORBIDDEN', e.message);
      throw new AdminDataError('INVALID', e.message, code === 'VALIDATION_FAILED' ? fieldOf(e.problem) : undefined);
    }
  }
  if (!read) throw e;
  throw new AdminDataError('UNAVAILABLE', e instanceof Error ? e.message : 'No answer');
};

/** A club rate (T-1804) as A15 reads it: `mid` stays the API's string; the approval request stays behind. */
const fxRate = (r: Schemas['FxRate']): FxRateRow => ({ id: r.id, pair: r.pair, version: r.version, mid: r.mid, source: r.source, status: r.status, ...(r.validFrom ? { validFrom: r.validFrom } : {}), ...(r.validUntil ? { validUntil: r.validUntil } : {}), proposedBy: r.proposedBy, ...(r.reason ? { reason: r.reason } : {}), createdAt: r.createdAt });

/** A club rate write. No answer, or any 5xx, leaves the outcome unknown; the approvals' "already decided" answer is the second-person rule. */
const fxWrite = async (write: () => Promise<Schemas['FxRate']>): Promise<FxRateRow> => {
  try {
    return fxRate(await write());
  } catch (e) {
    if (!(e instanceof ApiError) || e.status >= 500) throw new FxOutcomeUnknownError(e instanceof Error ? e.message : 'No answer');
    if (e.status === 429) throw new AdminDataError('CONFLICT', e.message, 'rate');
    if (e.problem.code === 'IDEMPOTENCY_CONFLICT' && e.problem.detail === 'This person already decided') throw new AdminDataError('SAME_APPROVER', e.message);
    return mapError(e);
  }
};

/** A ledger journal (T-1809) as A04 reads it, each amount in bigint. */
const ledgerJournal = (j: Schemas['AdminLedgerJournal']): LedgerJournal => ({
  id: j.id,
  kind: j.kind,
  effectiveAt: j.effectiveAt,
  createdAt: j.createdAt,
  ...(j.transferId ? { transferId: j.transferId } : {}),
  ...(j.reversesId ? { reversesId: j.reversesId } : {}),
  ...(j.reversedById ? { reversedById: j.reversedById } : {}),
  postings: j.postings.map((p) => ({ accountId: p.accountId, accountType: p.accountType, ...(p.ownerPartyId ? { ownerPartyId: p.ownerPartyId } : {}), amount: fromWire({ minor: p.amountMinor, currency: p.currency }) })),
});
/** A ledger read. Anything but the API's own refusal, an answer that cannot be read included, is UNAVAILABLE: nothing is shown in part. */
const ledgerRead = async <T>(read: () => Promise<T>): Promise<T> => {
  try {
    return await read();
  } catch (e) {
    if (e instanceof ApiError && e.status < 500 && e.problem.title !== 'Unexpected response') return mapError(e);
    throw new AdminDataError('UNAVAILABLE', 'The ledger could not be read');
  }
};

/** A request to end a conversion (T-1970). */
const fxEnd = (e: Schemas['FxConversionEnd']): FxConversionEndRow => {
  if (!e?.id || !e.transferId || !e.status) throw new Error('The answer was not a request to end a conversion');
  return { id: e.id, transferId: e.transferId, reason: e.reason, vendorFilled: e.vendorFilled, statementReference: e.statementReference, status: e.status, approvals: e.approvals, required: e.required, requestedBy: e.requestedBy, expiresAt: e.expiresAt, ...(e.ended ? { ended: { state: e.ended.state, at: e.ended.at } } : {}) };
};
/** A write of one. Only the API's own refusal says what happened; anything else may or may not have been recorded. */
const fxEndWrite = async (write: (signal: AbortSignal) => Promise<Schemas['FxConversionEnd']>): Promise<FxConversionEndRow> => {
  try {
    return fxEnd(await write(AbortSignal.timeout(CREATE_TIMEOUT_MS)));
  } catch (e) {
    if (e instanceof StepUpRequiredError) throw e;
    if (!(e instanceof ApiError) || e.status >= 500 || e.problem.title === 'Unexpected response') throw new AdminDataError('UNAVAILABLE', e instanceof Error ? e.message : 'No answer');
    if (e.problem.detail === 'This person already decided') throw new AdminDataError('SAME_APPROVER', e.message);
    const reason = (e.problem as { reason?: unknown }).reason;
    if (reason === 'fill_known' || reason === 'settlement_in_force') throw new AdminDataError('CONFLICT', e.message, reason);
    return mapError(e);
  }
};

/** A ledger correction (T-1810). An answer without its id, journal and state cannot be read. */
const ledgerCorrection = (c: Schemas['LedgerCorrection']): LedgerCorrectionRow => {
  if (!c?.id || !c.journalId || !c.status) throw new Error('The answer was not a correction');
  return { id: c.id, journalId: c.journalId, reason: c.reason, status: c.status, approvals: c.approvals, required: c.required, requestedBy: c.requestedBy, expiresAt: c.expiresAt, ...(c.reversal ? { reversal: { journalId: c.reversal.journalId, effectiveAt: c.reversal.effectiveAt } } : {}), ...(c.reserveToCorrect ? { reserveToCorrect: c.reserveToCorrect } : {}) };
};
/** The API's texts that are answered in words of their own (`approvals/service.ts`, `approvals/ledger-correction.ts`). */
const CORRECTION_OWN = ['The proposer cannot approve their own ledger correction', 'Only a finance user other than the proposer can complete this correction'];
const CORRECTION_CONFLICTS: Record<string, string> = { 'Request already approved': 'decided', 'Request already rejected': 'decided', 'Request expired': 'decided', 'Journal already reversed': 'reversed' };
/** A correction write. Only the API's own refusal says what happened. */
const correctionWrite = async (write: (signal: AbortSignal) => Promise<Schemas['LedgerCorrection']>): Promise<LedgerCorrectionRow> => {
  try {
    return ledgerCorrection(await write(AbortSignal.timeout(CREATE_TIMEOUT_MS)));
  } catch (e) {
    if (!(e instanceof ApiError) || e.status >= 500 || e.problem.title === 'Unexpected response') throw new LedgerCorrectionOutcomeUnknownError(e instanceof Error ? e.message : 'No answer');
    if (e.status === 429) throw new AdminDataError('CONFLICT', e.message, 'rate');
    if (e.problem.code === 'UNAUTHENTICATED') throw new AdminDataError('FORBIDDEN', e.message, 'session');
    const detail = e.problem.detail ?? '';
    if (CORRECTION_OWN.includes(detail)) throw new AdminDataError('FORBIDDEN', e.message, 'own');
    if (detail === 'This person already decided') throw new AdminDataError('SAME_APPROVER', e.message);
    if (Object.hasOwn(CORRECTION_CONFLICTS, detail)) throw new AdminDataError('CONFLICT', e.message, CORRECTION_CONFLICTS[detail]);
    return mapError(e);
  }
};

/** A webhook attempt as A16 reads it: the ids stay behind, the endpoint row carries them. */
const webhookAttempt = (a: Schemas['WebhookAttempt']): WebhookAttemptRow => ({ attemptNumber: a.attemptNumber, status: a.status, at: a.at, ...(a.responseStatus === undefined ? {} : { responseStatus: a.responseStatus }), ...(a.nextRetryAt ? { nextRetryAt: a.nextRetryAt } : {}) });
const webhookDelivery = (d: Schemas['AdminWebhookDelivery']): WebhookDeliveryRow => ({
  messageId: d.messageId,
  institutionId: d.institutionId,
  institutionName: d.institutionName,
  eventType: d.eventType,
  sentAt: d.sentAt,
  endpoints: d.endpoints.map((e) => ({ endpointId: e.endpointId, ...(e.url ? { url: e.url } : {}), active: e.active, attempts: e.attempts.map(webhookAttempt) })),
});
/** A refusal A16 words on its own: outbound webhooks switched off (not an outage), and an ended session (not a missing role). */
const webhookRefusal = (e: ApiError): void => {
  if (e.problem.code === 'FEATURE_OFF') throw new AdminDataError('UNAVAILABLE', e.message, 'off');
  if (e.problem.code === 'UNAUTHENTICATED') throw new AdminDataError('FORBIDDEN', e.message, 'session');
};

const assistantClient = (c: Schemas['AdminAssistantClient']): AssistantClientRow => ({ clientId: c.clientId, clientName: c.clientName, status: c.status, ...(c.blockedReason ? { blockedReason: c.blockedReason } : {}), activeGrants: c.activeGrants, ...(c.lastUsedAt ? { lastUsedAt: c.lastUsedAt } : {}), calls: c.calls, rateLimited: c.rateLimited });

/** An add-on order (T-1841), field by field: nothing the console does not show is carried on. */
const addonOrderRow = (o: Schemas['AdminAddonOrder']): AddonOrderRow => {
  if (!o?.id || !o.state) throw new Error('The answer was not an order');
  return { id: o.id, memberPartyId: o.memberPartyId, sku: o.sku, kind: o.kind, provider: o.provider, quantity: o.quantity, state: o.state, price: fromWire(o.price), creditApplied: fromWire(o.creditApplied), ...(o.cost ? { cost: fromWire(o.cost) } : {}), ...(o.iccidLast4 ? { iccidLast4: o.iccidLast4 } : {}), createdAt: o.createdAt, updatedAt: o.updatedAt };
};
const addonOrderDetail = (o: Schemas['AdminAddonOrderDetail']): Omit<AddonOrderDetail, 'market'> => {
  const p = o.proposal;
  return {
    ...addonOrderRow(o),
    events: o.events.map((e) => ({ ...(e.from ? { from: e.from } : {}), to: e.to, ...(e.reason ? { reason: e.reason } : {}), at: e.at })),
    ...(o.chargeJournalId ? { chargeJournalId: o.chargeJournalId } : {}),
    ...(o.refundJournalId ? { refundJournalId: o.refundJournalId } : {}),
    ...(o.failureCode ? { failureCode: o.failureCode } : {}),
    ...(o.attemptedAt ? { attemptedAt: o.attemptedAt } : {}),
    ...(o.caseId ? { caseId: o.caseId } : {}),
    ...(o.vendorOrderId ? { vendorOrderId: o.vendorOrderId } : {}),
    ...(p ? { proposal: { id: p.id, outcome: p.outcome, ...(p.note ? { note: p.note } : {}), ...(p.vendorOrderId ? { vendorOrderId: p.vendorOrderId } : {}), ...(p.iccidLast4 ? { iccidLast4: p.iccidLast4 } : {}), requestedBy: p.requestedBy, requestedAt: p.requestedAt, expiresAt: p.expiresAt } } : {}),
  };
};
/** The API's texts that are answered in words of their own (`admin/addon-resolution.ts`, `approvals/service.ts`). */
const ADDON_CONFLICTS: Record<string, string> = {
  'A proposal for this order is open: it is approved or rejected first': 'open',
  'This vendor order id belongs to another order': 'vendor_id_used',
  'This vendor order id cannot be linked to this order': 'vendor_id_used',
  'This ICCID belongs to another order': 'iccid_used',
  'Only an eSIM order whose purchase outcome is unknown is settled here': 'not_unknown',
  'This Idempotency-Key was used for another proposal': 'key_used',
  'Request already approved': 'decided',
  'Request already rejected': 'decided',
  'Request expired': 'decided',
};
/** A settlement write. Only the API's own refusal says what happened, and done is only the asked order's answer that `asked` accepts. */
const addonWrite = async (orderId: string, asked: (r: Schemas['AdminAddonResolution']) => boolean, write: (signal: AbortSignal) => Promise<Schemas['AdminAddonResolution']>): Promise<AddonResolutionRow> => {
  try {
    const r = await write(AbortSignal.timeout(CREATE_TIMEOUT_MS));
    if (!r?.id || r.orderId !== orderId.toLowerCase() || !asked(r)) throw new Error('The answer was not the one asked for');
    return { id: r.id, status: r.status, outcome: r.outcome, orderState: r.orderState };
  } catch (e) {
    if (!(e instanceof ApiError) || e.status >= 500 || e.problem.title === 'Unexpected response') throw new AddonResolutionOutcomeUnknownError(e instanceof Error ? e.message : 'No answer');
    if (e.status === 429) throw new AdminDataError('CONFLICT', e.message, 'rate');
    if (e.problem.code === 'UNAUTHENTICATED') throw new AdminDataError('FORBIDDEN', e.message, 'session');
    const detail = e.problem.detail ?? '';
    if (detail === 'A different finance member decides this proposal') throw new AdminDataError('FORBIDDEN', e.message, 'own');
    if (detail === 'This person already decided') throw new AdminDataError('SAME_APPROVER', e.message);
    if (Object.hasOwn(ADDON_CONFLICTS, detail)) throw new AdminDataError('CONFLICT', e.message, ADDON_CONFLICTS[detail]);
    return mapError(e);
  }
};
/** A closure refund (T-2135), field by field. */
const closureRefundDetail = (r: Schemas['AdminClosureRefund']): Omit<ClosureRefundDetail, 'market'> => {
  if (!r?.id || !r.state) throw new Error('The answer was not a refund');
  const p = r.proposal;
  return {
    id: r.id,
    partyId: r.partyId,
    loadTransferId: r.loadTransferId,
    amount: fromWire(r.amount),
    sourceAmount: fromWire(r.sourceAmount),
    state: r.state,
    waitsByHand: r.waitsByHand,
    createdAt: r.createdAt,
    ...(r.failureCode ? { failureCode: r.failureCode } : {}),
    ...(p ? { proposal: { id: p.id, outcome: p.outcome, ...(p.reference ? { reference: p.reference } : {}), ...(p.paidOn ? { paidOn: p.paidOn } : {}), requestedBy: p.requestedBy, expiresAt: p.expiresAt } } : {}),
  };
};
/** The API's texts that are answered in words of their own (`admin/closure-refunds.ts`, `wallet/closure.ts`, `approvals/service.ts`). */
const CLOSURE_REFUND_REFUSALS: Record<string, string> = {
  'A proposal for this refund is open: it is approved or rejected first': 'open',
  'The provider has this refund and may still pay it': 'payable',
  'The refund does not wait to be paid by hand': 'not_waiting',
  'The refund has moved on': 'moved',
  'This Idempotency-Key was used for another proposal': 'key_used',
  'Request already approved': 'decided',
  'Request already rejected': 'decided',
  'Request expired': 'decided',
  'reference must not be an account or card number': 'reference_account',
  'reference is 1 to 64 letters, digits, spaces, dots, hyphens and slashes': 'reference_shape',
  'paidOn is a day from the day of the refund to today': 'paid_on_range',
  'paidOn is the day it was paid, as yyyy-mm-dd': 'paid_on_format',
  'reason must not quote an account or card number': 'reason_account',
  'reason is required, at most 500 characters': 'reason_length',
};
/** A settlement write. Only the API's own refusal says what happened, and done is only the asked refund's answer that `asked` accepts. */
const closureRefundWrite = async (refundId: string, asked: (r: Schemas['AdminClosureRefundResolution']) => boolean, write: (signal: AbortSignal) => Promise<Schemas['AdminClosureRefundResolution']>): Promise<ClosureRefundResolutionRow> => {
  try {
    const r = await write(AbortSignal.timeout(CREATE_TIMEOUT_MS));
    if (!r?.id || r.refundId !== refundId.toLowerCase() || !asked(r)) throw new Error('The answer was not the one asked for');
    return { id: r.id, status: r.status, outcome: r.outcome, refundState: r.refundState };
  } catch (e) {
    if (!(e instanceof ApiError) || e.status >= 500 || e.problem.title === 'Unexpected response') throw new ClosureRefundOutcomeUnknownError(e instanceof Error ? e.message : 'No answer');
    if (e.status === 429) throw new AdminDataError('CONFLICT', e.message, 'rate');
    if (e.problem.code === 'UNAUTHENTICATED') throw new AdminDataError('FORBIDDEN', e.message, 'session');
    const detail = e.problem.detail ?? '';
    if (detail === 'A different finance member decides this proposal') throw new AdminDataError('FORBIDDEN', e.message, 'own');
    if (detail === 'This person already decided') throw new AdminDataError('SAME_APPROVER', e.message);
    if (Object.hasOwn(CLOSURE_REFUND_REFUSALS, detail)) throw new AdminDataError(e.problem.code === 'VALIDATION_FAILED' ? 'INVALID' : 'CONFLICT', e.message, CLOSURE_REFUND_REFUSALS[detail]);
    return mapError(e);
  }
};

/** A held payout (T-2165), field by field. */
const heldPayout = (r: Schemas['AdminHeldPayout'], market: Market): HeldPayout => {
  if (!r?.id || !r.state || !r.payoutKey) throw new Error('The answer was not a held payout');
  const p = r.proposal;
  return {
    id: r.id,
    market,
    payerKind: r.payerKind,
    amount: fromWire(r.amount),
    ...(r.ibanLast4 ? { ibanLast4: r.ibanLast4 } : {}),
    state: r.state,
    createdAt: r.createdAt,
    heldAt: r.heldAt,
    payoutKey: r.payoutKey,
    ...(r.bankReference ? { bankReference: r.bankReference } : {}),
    ...(p ? { proposal: { id: p.id, outcome: p.outcome, ...(p.reference ? { reference: p.reference } : {}), ...(p.paidOn ? { paidOn: p.paidOn } : {}), requestedBy: p.requestedBy, expiresAt: p.expiresAt } } : {}),
  };
};
/** The API's texts that are answered in words of their own (`admin/payout-end.ts`, `payouts/service.ts`, `approvals/service.ts`). */
const PAYOUT_END_REFUSALS: Record<string, string> = {
  'A proposal for this payout is open: it is approved or rejected first': 'open',
  'This Idempotency-Key was used for another proposal': 'key_used',
  'This payout is not waiting for its outcome': 'not_waiting',
  'Only a payout held as unconfirmed is ended here': 'not_held',
  'The money of this payout is going back already': 'going_back',
  'The account that paid is closed': 'closed',
  'This payout has ended or cannot be returned': 'not_returnable',
  'Request already approved': 'decided',
  'Request already rejected': 'decided',
  'Request expired': 'decided',
  'reference must not be an account or card number': 'reference_account',
  'reference is 1 to 64 letters, digits, spaces, dots, hyphens and slashes': 'reference_shape',
  'paidOn is a day from the day of the payout to today': 'paid_on_range',
  'paidOn is the day it was paid, as yyyy-mm-dd': 'paid_on_format',
  'reason must not quote an account or card number': 'reason_account',
  'reason is required, at most 500 characters': 'reason_length',
};
/** A decision write. Only the API's own refusal says what happened, and done is only the asked payout's answer that `asked` accepts. */
const payoutEndWrite = async (payoutId: string, asked: (r: Schemas['AdminPayoutEnd']) => boolean, write: (signal: AbortSignal) => Promise<Schemas['AdminPayoutEnd']>): Promise<PayoutEndRow> => {
  try {
    const r = await write(AbortSignal.timeout(CREATE_TIMEOUT_MS));
    if (!r?.id || r.payoutId !== payoutId.toLowerCase() || !asked(r)) throw new Error('The answer was not the one asked for');
    return { id: r.id, status: r.status, outcome: r.outcome, payoutState: r.payoutState };
  } catch (e) {
    if (!(e instanceof ApiError) || e.status >= 500 || e.problem.title === 'Unexpected response') throw new PayoutEndOutcomeUnknownError(e instanceof Error ? e.message : 'No answer');
    if (e.status === 429) throw new AdminDataError('CONFLICT', e.message, 'rate');
    if (e.problem.code === 'UNAUTHENTICATED') throw new AdminDataError('FORBIDDEN', e.message, 'session');
    const detail = e.problem.detail ?? '';
    if (detail === 'A different finance member decides this proposal') throw new AdminDataError('FORBIDDEN', e.message, 'own');
    if (detail === 'This person already decided') throw new AdminDataError('SAME_APPROVER', e.message);
    if (Object.hasOwn(PAYOUT_END_REFUSALS, detail)) throw new AdminDataError(e.problem.code === 'VALIDATION_FAILED' ? 'INVALID' : 'CONFLICT', e.message, PAYOUT_END_REFUSALS[detail]);
    return mapError(e);
  }
};

/** A per-diem load that waits for finance (T-2392), field by field. */
const topUpEndLoad = (r: Schemas['AdminTopUpEndLoad'], market: Market): TopUpEndLoad => {
  if (!r?.id || !r.amount || typeof r.onlyBankCanEnd !== 'boolean') throw new Error('The answer was not a load that waits');
  const a = r.attempt;
  const p = r.proposal;
  return {
    id: r.id,
    market,
    amount: fromWire(r.amount),
    createdAt: r.createdAt,
    ...(r.topUp ? { topUp: fromWire(r.topUp) } : {}),
    ...(a ? { attempt: { number: a.number, ...(a.state ? { state: a.state } : {}), memo: a.memo } } : {}),
    returned: r.returned,
    ...(r.returnCode ? { returnCode: r.returnCode } : {}),
    onlyBankCanEnd: r.onlyBankCanEnd,
    ...(r.endableFrom ? { endableFrom: r.endableFrom } : {}),
    ...(p ? { proposal: { id: p.id, outcome: p.outcome, ...(p.reference ? { reference: p.reference } : {}), ...(p.paidOn ? { paidOn: p.paidOn } : {}), ...(p.attempt ? { attempt: p.attempt } : {}), requestedBy: p.requestedBy, expiresAt: p.expiresAt } } : {}),
  };
};
/** The `reason` of the API's 409 (`wallet/per-diem-topup-end.ts`), each answered in words of its own. */
const TOPUP_END_REASONS = ['not_per_diem', 'not_pending', 'bank_call_may_start', 'too_soon', 'key_conflict', 'attempt_ended', 'bank_answered', 'no_submitted_attempt', 'payment_returned', 'key_used', 'proposal_open', 'changed'];
/** The API's texts that carry no reason (`wallet/per-diem-topup-end.ts`, `approvals/service.ts`). */
const TOPUP_END_REFUSALS: Record<string, string> = {
  'Request already approved': 'decided',
  'Request already rejected': 'decided',
  'Request expired': 'decided',
  'reference must not be an account or card number': 'reference_account',
  'reference is 1 to 64 letters, digits, spaces, dots, hyphens and slashes': 'reference_shape',
  'paidOn is a day from the day of the load to today': 'paid_on_range',
  'paidOn is the day it was paid, as yyyy-mm-dd': 'paid_on_format',
  'reference and paidOn say how and when the payer was repaid': 'repayment',
  'reason must not quote an account or card number': 'reason_account',
  'reason is required, at most 500 characters': 'reason_length',
};
/** A decision write. Only the API's own refusal says what happened, and done is only the asked load's answer that `asked` accepts. */
const topUpEndWrite = async (loadId: string, asked: (r: Schemas['AdminTopUpEnd']) => boolean, write: (signal: AbortSignal) => Promise<Schemas['AdminTopUpEnd']>): Promise<TopUpEndRow> => {
  try {
    const r = await write(AbortSignal.timeout(CREATE_TIMEOUT_MS));
    if (!r?.id || r.loadId !== loadId.toLowerCase() || !asked(r)) throw new Error('The answer was not the one asked for');
    return { id: r.id, status: r.status, outcome: r.outcome, loadState: r.loadState };
  } catch (e) {
    if (!(e instanceof ApiError) || e.status >= 500 || e.problem.title === 'Unexpected response') throw new TopUpEndOutcomeUnknownError(e instanceof Error ? e.message : 'No answer');
    if (e.status === 429) throw new AdminDataError('CONFLICT', e.message, 'rate');
    if (e.problem.code === 'UNAUTHENTICATED') throw new AdminDataError('FORBIDDEN', e.message, 'session');
    const detail = e.problem.detail ?? '';
    if (detail === 'A different finance member decides this proposal') throw new AdminDataError('FORBIDDEN', e.message, 'own');
    if (detail === 'This person already decided') throw new AdminDataError('SAME_APPROVER', e.message);
    const { reason } = e.problem as { reason?: unknown };
    if (typeof reason === 'string' && TOPUP_END_REASONS.includes(reason)) throw new AdminDataError('CONFLICT', e.message, reason);
    if (Object.hasOwn(TOPUP_END_REFUSALS, detail)) throw new AdminDataError(e.problem.code === 'VALIDATION_FAILED' ? 'INVALID' : 'CONFLICT', e.message, TOPUP_END_REFUSALS[detail]);
    return mapError(e);
  }
};

/** A read of them: anything but the API's own refusal is UNAVAILABLE. */
const addonRead = async <T>(read: () => Promise<T>, unread = 'The add-on orders could not be read'): Promise<T> => {
  try {
    return await read();
  } catch (e) {
    if (e instanceof ApiError && e.status < 500 && e.problem.title !== 'Unexpected response') return mapError(e);
    if (e instanceof AdminDataError) throw e;
    throw new AdminDataError('UNAVAILABLE', unread);
  }
};

const restrictedLogs = new WeakSet<object>();
const restricted = <T extends object>(log: T): T => (restrictedLogs.add(log), log);
/** True when `auditLog()` came back empty because the API answered 403: the log is "not shown to your role", not "nothing happened". */
export const auditRestricted = (log: readonly unknown[]): boolean => restrictedLogs.has(log);

export function httpAdminData(o: HttpAdminDataOptions): AdminData & { apiFor(market: Market): Client; markets: readonly Market[] } {
  const clientFor = (baseUrl: string, fetchImpl: typeof fetch | undefined = o.fetch): Client =>
    createClient({
      baseUrl,
      timeoutMs: API_TIMEOUT_MS,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
      getAccessToken: async () => o.signer.sign(await o.actor(), o.clock ? await o.clock() : undefined),
      // The SDK asks only for the operations that declare X-Step-Up; no cookie sends an empty header, which the API refuses with STEP_UP_REQUIRED.
      getStepUpToken: async () => (await o.stepUpToken?.()) ?? '',
    });
  const clients: Partial<Record<Market, Client>> = {};
  for (const m of MARKETS) {
    const url = o.apis[m];
    if (url) clients[m] = clientFor(url);
  }
  const configured = MARKETS.filter((m) => clients[m] !== undefined);
  const client = clients[HOME_MARKET]!;
  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      return mapError(e);
    }
  };
  /** A read: `run`, and whatever leaves the answer unknown is "not available". */
  const reading = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      return mapError(e, true);
    }
  };

  /**
   * A KYB write. Only the API's own refusal, or a 429, says nothing was recorded: no answer, a timeout, an answer that is not
   * the API's own (the SDK titles those `Unexpected response`) and any 5xx leave the outcome unknown, save the 5xx refusals
   * `said` names, where the API says what happened.
   */
  const kybWrite = async <T>(write: () => Promise<T>, said: readonly string[] = []): Promise<T> => {
    try {
      return await write();
    } catch (e) {
      if (e instanceof KybChecksOffError) throw e;
      if (!(e instanceof ApiError)) throw new KybOutcomeUnknownError(e instanceof Error ? e.message : 'No answer');
      if (e.status !== 429 && (e.problem.title === 'Unexpected response' || (e.status >= 500 && !said.includes(e.problem.code)))) throw new KybOutcomeUnknownError(e.message);
      return mapError(e);
    }
  };

  /** A payout account write. No answer, or any 5xx, leaves the outcome unknown; `said` reads a refusal more closely. */
  const payoutWrite = async <T>(write: () => Promise<T>, said: (e: ApiError) => AdminDataError | undefined): Promise<T> => {
    try {
      return await write();
    } catch (e) {
      if (!(e instanceof ApiError) || e.status >= 500) throw new PayoutOutcomeUnknownError(e instanceof Error ? e.message : 'No answer');
      const closer = said(e);
      if (closer) throw closer;
      return mapError(e);
    }
  };

  /**
   * An institution staff write (T-1801). Only the API's own refusal says nothing was changed: no answer, a 5xx, a page from something
   * in between, or an answer without what was asked for (`read` answers undefined) does not.
   */
  const staffWrite = async <T, R>(write: (signal: AbortSignal) => Promise<T>, read: (answer: T) => R | undefined): Promise<R> => {
    try {
      const out = read(await write(AbortSignal.timeout(CREATE_TIMEOUT_MS)));
      if (out === undefined) throw new Error('The answer was not the one asked for');
      return out;
    } catch (e) {
      if (!(e instanceof ApiError) || e.status >= 500 || e.problem.title === 'Unexpected response') throw new StaffOutcomeUnknownError(e instanceof Error ? e.message : 'No answer');
      if (e.status === 429) throw new AdminDataError('CONFLICT', e.message, 'rate');
      if (e.problem.code === 'IDEMPOTENCY_CONFLICT') {
        const detail = e.problem.detail ?? '';
        if (detail === 'This person already decided') throw new AdminDataError('SAME_APPROVER', e.message);
        const reason = (e.problem as { reason?: unknown }).reason;
        throw new AdminDataError('CONFLICT', e.message, reason === 'last_admin' ? reason : staffConflict(detail));
      }
      return mapError(e);
    }
  };

  /**
   * A complaint or phone opt-out write (T-1805). Only the API's own refusal says nothing was recorded: no answer, a 5xx, a page
   * from something in between, or an answer without what was asked for (`read` answers undefined) does not.
   */
  const complianceWrite = async <T, R>(write: (signal: AbortSignal) => Promise<T>, read: (answer: T) => R | undefined): Promise<R> => {
    try {
      const out = read(await write(AbortSignal.timeout(CREATE_TIMEOUT_MS)));
      if (out === undefined) throw new Error('The answer was not the one asked for');
      return out;
    } catch (e) {
      if (!(e instanceof ApiError) || e.status >= 500 || e.problem.title === 'Unexpected response') throw new ComplianceOutcomeUnknownError(e instanceof Error ? e.message : 'No answer');
      if (e.status === 429) throw new AdminDataError('CONFLICT', e.message, 'rate');
      if (e.problem.code === 'UNAUTHENTICATED') throw new AdminDataError('FORBIDDEN', e.message, 'session');
      return mapError(e);
    }
  };

  /** A risk level write (T-1913). Only the API's own refusal says nothing changed. */
  const riskWrite = async (write: (signal: AbortSignal) => Promise<Schemas['RiskTierProposal']>): Promise<RiskTierProposalRow> => {
    try {
      const answered = await write(AbortSignal.timeout(CREATE_TIMEOUT_MS));
      if (!answered?.id || !answered.status) throw new Error('The answer was not the one asked for');
      return riskProposal(answered);
    } catch (e) {
      if (!(e instanceof ApiError) || e.status >= 500 || e.problem.title === 'Unexpected response') throw new RiskTierOutcomeUnknownError(e instanceof Error ? e.message : 'No answer');
      if (e.status === 429) throw new AdminDataError('CONFLICT', e.message, 'rate');
      if (e.problem.code === 'FEATURE_OFF') throw new AdminDataError('CONFLICT', e.message, 'off');
      if (RISK_SAME_PERSON.includes(e.problem.detail ?? '')) throw new AdminDataError('SAME_APPROVER', e.message);
      const { blockedBy } = e.problem as { blockedBy?: unknown };
      if (Array.isArray(blockedBy)) throw new RiskTierBlockedError(RAISE_BLOCKS.filter((b) => blockedBy.includes(b)), e.message);
      return mapError(e);
    }
  };

  /** A credit limit write. No answer, or any 5xx, leaves the outcome unknown. */
  const creditWrite = async <T>(write: () => Promise<T>): Promise<T> => {
    try {
      return await write();
    } catch (e) {
      if (!(e instanceof ApiError) || e.status >= 500) throw new CreditLimitOutcomeUnknownError(e instanceof Error ? e.message : 'No answer');
      const closer = creditRefusal(e);
      if (closer) throw closer;
      return mapError(e);
    }
  };

  /** A webhook replay sends to an outside system: only the API's own refusal says nothing was sent. */
  const replayWrite = async (write: (signal: AbortSignal) => Promise<Schemas['WebhookAttempt']>): Promise<WebhookAttemptRow> => {
    try {
      const answered = await write(AbortSignal.timeout(CREATE_TIMEOUT_MS));
      if (!answered?.attemptId || !answered.status) throw new Error('The answer was not an attempt');
      return webhookAttempt(answered);
    } catch (e) {
      if (!(e instanceof ApiError) || e.status >= 500 || e.problem.title === 'Unexpected response') throw new WebhookReplayOutcomeUnknownError(e instanceof Error ? e.message : 'No answer');
      if (e.status === 429) throw new AdminDataError('CONFLICT', e.message, 'rate');
      webhookRefusal(e);
      return mapError(e);
    }
  };

  /** A block or an unblock. Only the API's own refusal says nothing changed; done is only the asked client in the asked state. */
  const assistantWrite = async (input: AssistantClientDecision, asked: AssistantClientStatus, write: (signal: AbortSignal) => Promise<Schemas['AdminAssistantClient']>): Promise<AssistantClientRow> => {
    try {
      const answered = await write(AbortSignal.timeout(CREATE_TIMEOUT_MS));
      if (answered?.clientId !== input.clientId || answered.status !== asked) throw new Error('The answer was not the one asked for');
      return assistantClient(answered);
    } catch (e) {
      if (!(e instanceof ApiError) || e.status >= 500 || e.problem.title === 'Unexpected response') throw new AssistantClientOutcomeUnknownError(e instanceof Error ? e.message : 'No answer');
      if (e.status === 429) throw new AdminDataError('CONFLICT', e.message, 'rate');
      if (e.problem.code === 'UNAUTHENTICATED') throw new AdminDataError('FORBIDDEN', e.message, 'session');
      return mapError(e);
    }
  };

  const marketClient = (market: Market): Client => {
    const c = clients[market];
    if (!c) throw new AdminDataError('UNAVAILABLE', `Market ${market} is not available: no API is configured for it`);
    return c;
  };

  const listDeposits = (id: string) => client.get('/admin/institutions/{id}/deposits', { path: { id } });

  const data: AdminData = {
    async searchCustomers(query) {
      const q = query.trim();
      if (!q) return [];
      const r = await reading(() => client.get('/admin/customers', { query: { q } }));
      return r.items.map(customerSummary);
    },
    async getCustomer(partyId) {
      try {
        const read = () =>
          client.get('/admin/customers/{id}', { path: { id: partyId } }).catch((e: unknown) => {
            // An ended session is told apart from a role that may not read (T-1879).
            if (e instanceof ApiError && e.problem.code === 'UNAUTHENTICATED') throw new AdminDataError('FORBIDDEN', e.message, 'session');
            throw e;
          });
        return customerRecord(await reading(read));
      } catch (e) {
        if (e instanceof AdminDataError && e.code === 'NOT_FOUND') return undefined;
        throw e;
      }
    },
    async revokeCustomerGrant(partyId, grantId, reason, key) {
      // Only the API's own refusal says nothing changed; done is only an answer about the grant asked for.
      try {
        const answered = await client.post('/admin/customers/{id}/agent-grants/{grantId}/revoke', { path: { id: partyId, grantId }, body: { reason }, idempotencyKey: key, signal: AbortSignal.timeout(CREATE_TIMEOUT_MS) });
        if (answered?.id !== grantId || typeof answered.revokedAt !== 'string') throw new Error('The answer was not the one asked for');
        return { id: answered.id, revokedAt: answered.revokedAt };
      } catch (e) {
        if (!(e instanceof ApiError) || e.status >= 500 || e.problem.title === 'Unexpected response') throw new AgentGrantOutcomeUnknownError(e instanceof Error ? e.message : 'No answer');
        if (e.status === 429) throw new AdminDataError('CONFLICT', e.message, 'rate');
        if (e.problem.code === 'UNAUTHENTICATED') throw new AdminDataError('FORBIDDEN', e.message, 'session');
        return mapError(e);
      }
    },
    async grantActivity(partyId, grantId, cursor) {
      try {
        const r = await client.get('/admin/customers/{id}/agent-grants/{grantId}/activity', { path: { id: partyId, grantId }, query: cursor ? { cursor } : {} });
        const isCall = (c: Partial<GrantCall> | null) => typeof c?.tool === 'string' && typeof c.outcome === 'string' && typeof c.at === 'string';
        if (!Array.isArray(r?.items) || !r.items.every(isCall) || (r.nextCursor !== undefined && typeof r.nextCursor !== 'string')) throw new Error('The answer was not a page of calls');
        return { items: r.items.map((c) => ({ tool: c.tool, outcome: c.outcome, at: c.at })), ...(r.nextCursor ? { nextCursor: r.nextCursor } : {}) };
      } catch (e) {
        if (!(e instanceof ApiError) || e.status >= 500 || e.problem.title === 'Unexpected response') throw new AdminDataError('UNAVAILABLE', 'The calls could not be read');
        if (e.problem.code === 'UNAUTHENTICATED') throw new AdminDataError('FORBIDDEN', e.message, 'session');
        return mapError(e);
      }
    },
    async listReferrals(cursor) {
      const r = await reading(() => client.get('/admin/referrals', { query: cursor ? { cursor } : {} }));
      return { items: r.items.map((x) => ({ code: x.code, ambassadorPartyId: x.ambassadorPartyId, createdAt: x.createdAt, status: x.status, ...(x.revokedAt ? { revokedAt: x.revokedAt } : {}), signUps: x.signUps, verified: x.verified, firstTransfer: x.firstTransfer })), ...(r.nextCursor ? { nextCursor: r.nextCursor } : {}) };
    },
    async listQualifications(cursor) {
      const r = await reading(() => client.get('/admin/qualifications', { query: cursor ? { cursor } : {} }));
      return { items: r.items.map((x) => ({ partyId: x.partyId, revision: x.revision, requestedAt: x.requestedAt, category: x.category, program: x.program, israelConnection: x.israelConnection })), ...(r.nextCursor ? { nextCursor: r.nextCursor } : {}) };
    },
    async decideQualification(partyId, input) {
      const r = await run(() =>
        client.post('/admin/qualifications/{id}/decisions', {
          path: { id: partyId },
          body: { revision: input.revision, status: input.status, ...(input.basis ? { basis: input.basis } : {}), ...(input.evidenceRef ? { evidenceRef: input.evidenceRef } : {}), ...(input.reasonCode ? { reasonCode: input.reasonCode as 'other' } : {}), ...(input.note ? { note: input.note } : {}) },
        }),
      );
      return { status: r.status, revision: r.revision };
    },
    async listAlerts() {
      return (await reading(() => client.get('/admin/alerts'))).items.map(alert);
    },
    async decideAlert(id, decision, _by, note) {
      return alert(await run(() => client.post('/admin/alerts/{id}/decisions', { path: { id }, body: { decision, note } })));
    },
    async listComplaints() {
      return (await reading(() => client.get('/admin/complaints'))).items.map(complaint);
    },
    async acknowledgeComplaint(id) {
      return complaint(await run(() => client.post('/admin/complaints/{id}/acknowledge', { path: { id } })));
    },
    async resolveComplaint(id) {
      return complaint(await run(() => client.post('/admin/complaints/{id}/resolve', { path: { id } })));
    },

    async openComplaint(input) {
      return complianceWrite(
        (signal) => client.post('/admin/complaints', { body: { ...input }, signal }),
        (c) => (c?.id ? complaint(c) : undefined),
      );
    },
    async recordPhoneOptOut(phone) {
      // 201 is a new number, 200 one already on the list: the two bodies read the same, so this call keeps the status.
      let status = 0;
      const send = o.fetch ?? globalThis.fetch;
      const own = clientFor(o.apis[HOME_MARKET]!, async (url, init) => {
        const res = await send(url, init);
        status = res.status;
        return res;
      });
      return complianceWrite(
        (signal) => own.post('/admin/phone-opt-outs', { body: { phone }, signal }),
        (r) => (r?.id && (status === 201 || status === 200) ? { recorded: status === 201 } : undefined),
      );
    },

    async listBindings(): Promise<ProviderBinding[]> {
      // Each market's API reports its own bindings, labelled with the market it serves.
      const perMarket = await Promise.all(configured.map((m) => reading(() => clients[m]!.get('/admin/bindings'))));
      return perMarket.flatMap((r) => r.items.map((b) => ({ capability: b.capability, market: b.market, binding: !b.provider || b.provider === 'simulator' ? 'simulator' : b.provider, degraded: false, contractGreenNights: 0 })));
    },
    async listFlags(): Promise<FlagState[]> {
      const r = await reading(() => client.get('/admin/flags'));
      return r.items.map(flagState);
    },
    async getFlag(key) {
      return (await data.listFlags()).find((f) => f.key === key);
    },
    async tickGate() {
      throw new AdminDataError('UNAVAILABLE', 'The API takes a sign-off of a gate, not a tick');
    },
    async signFlagGate(key, input, idempotencyKey) {
      try {
        return await client.post('/admin/flags/{key}/gates', { path: { key }, body: { gate: input.gate, outcome: input.outcome, note: input.note }, idempotencyKey });
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) throw new AdminDataError('CONFLICT', GATE_KEY_USED_COPY);
        return mapError(e);
      }
    },
    async proposeFlip(key, to) {
      await flipWrite(key, () => client.post('/admin/flags/{key}/flips', { path: { key }, body: { to, reason: 'Proposed from the admin console' } }));
      const f = await data.getFlag(key);
      if (!f) throw new AdminDataError('NOT_FOUND', `Unknown flag ${key}`);
      return f;
    },
    async approveFlip(key) {
      const f = await data.getFlag(key);
      if (!f?.pendingFlip) throw new AdminDataError('NOT_FOUND', 'No pending flip');
      await flipWrite(key, () => client.post('/admin/flag-flips/{id}/approve', { path: { id: f.pendingFlip!.requestId } }));
      return (await data.getFlag(key))!;
    },
    async killSwitch(key, by, now) {
      // The API's kill path is the same two-person flip to false (REQ-ADM-002); one admin proposes.
      return data.proposeFlip(key, false, by, now);
    },
    async listInstitutions() {
      return (await reading(() => client.get('/admin/institutions'))).items.map(institutionRow);
    },
    async createInstitution(input, key) {
      try {
        const body = { name: input.name, market: input.market, reason: input.reason };
        const made = await client.post('/admin/institutions', { body, idempotencyKey: key, signal: AbortSignal.timeout(CREATE_TIMEOUT_MS) });
        if (typeof made?.id !== 'string') throw new Error('The answer named no institution');
        return institutionRow(made);
      } catch (e) {
        // Only the API's own refusal says nothing was created: no answer, a 5xx, or a page from something in between does not.
        if (!(e instanceof ApiError) || e.status >= 500 || e.problem.title === 'Unexpected response') throw new InstitutionOutcomeUnknownError(e instanceof Error ? e.message : 'No answer');
        if (e.status === 429) throw new AdminDataError('CONFLICT', e.message, 'rate');
        return mapError(e);
      }
    },
    async getInstitution(id) {
      const row = (await data.listInstitutions()).find((i) => i.id === id);
      if (!row) return undefined;
      const staff = await reading(() => client.get('/admin/institutions/{id}/staff', { path: { id } }));
      let deposits: Awaited<ReturnType<typeof listDeposits>> | undefined;
      try {
        deposits = await listDeposits(id);
      } catch (e) {
        // Deposits off: the rest of the page still serves.
        if (!(e instanceof ApiError && e.problem.code === 'FEATURE_OFF')) mapError(e, true);
      }
      const detail: InstitutionDetail = {
        ...row,
        paymentReference: deposits?.paymentReference,
        balances: (deposits?.balances ?? []).map((b) => fromWire(b)),
        deposits: (deposits?.items ?? []).map(deposit),
        depositsOff: deposits === undefined,
        staff: staff.items.map(institutionStaffRow),
        pendingGrants: staff.pendingGrants.map(staffGrant),
      };
      return detail;
    },
    async assignInstitutionStaff(institutionId, input, key) {
      const body = { partyId: input.partyId, role: input.role, reason: input.reason, ...(input.leavesNoAdmin ? { leavesNoAdmin: true } : {}) };
      return staffWrite(
        (signal) => client.post('/admin/institutions/{id}/staff', { path: { id: institutionId }, body, idempotencyKey: key, signal }),
        (a) => (a?.staff ? { staff: institutionStaffRow(a.staff) } : a?.grant ? { grant: staffGrant(a.grant) } : undefined),
      );
    },
    async removeInstitutionStaff(institutionId, partyId, reason, _by, _now, leavesNoAdmin) {
      const body = { reason, ...(leavesNoAdmin ? { leavesNoAdmin: true } : {}) };
      await staffWrite(
        (signal) => client.post('/admin/institutions/{id}/staff/{partyId}/remove', { path: { id: institutionId, partyId }, body, signal }),
        (m) => (m?.active === false ? true : undefined),
      );
    },
    async unlinkInstitutionStaffSso(institutionId, partyId, reason) {
      return staffWrite(
        (signal) => client.post('/admin/institutions/{id}/staff/{partyId}/sso-unlink', { path: { id: institutionId, partyId }, body: { reason }, signal }),
        (r) => (typeof r?.unlinked === 'boolean' && Number.isInteger(r.sessionsRevoked) && r.sessionsRevoked >= 0 ? { unlinked: r.unlinked, sessionsRevoked: r.sessionsRevoked } : undefined),
      );
    },
    async approveStaffGrant(grantId) {
      return staffWrite(
        (signal) => client.post('/admin/staff-grants/{id}/approve', { path: { id: grantId }, signal }),
        (a) => (a?.grant ? { applied: a.grant.status === 'approved' } : undefined),
      );
    },
    async recordDeposit(institutionId, input) {
      const body = { amount: { minor: input.amount.minor.toString(), currency: input.amount.currency }, rail: input.rail, bankReference: input.bankReference, valueDate: input.valueDate, ...(input.note ? { note: input.note } : {}), ...(input.caseId ? { caseId: input.caseId } : {}) };
      return deposit(await run(() => client.post('/admin/institutions/{id}/deposits', { path: { id: institutionId }, body, idempotencyKey: input.key })));
    },
    async decideDeposit(id, decision, _by, reason) {
      if (decision === 'approve') return deposit(await run(() => client.post('/admin/deposits/{id}/approve', { path: { id } })));
      return deposit(await run(() => client.post('/admin/deposits/{id}/reject', { path: { id }, body: { reason: reason ?? '' } })));
    },
    async listOpsCases(filter) {
      const query = { ...(filter.kind ? { kind: filter.kind } : {}), ...(filter.status ? { status: filter.status } : {}), ...(filter.mine ? { assignee: 'me' as const } : {}) };
      const out: OpsCase[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < CASE_PAGES; page++) {
        const after = cursor;
        const r = await reading(() => client.get('/admin/cases', { query: { ...query, ...(after ? { cursor: after } : {}) } }));
        out.push(...r.items.map(opsCase));
        if (!r.nextCursor) break;
        cursor = r.nextCursor;
      }
      return out;
    },
    async getOpsCase(id) {
      try {
        return opsCase(await client.get('/admin/cases/{id}', { path: { id } }));
      } catch (e) {
        if (e instanceof ApiError && e.problem.code === 'NOT_FOUND') return undefined;
        return mapError(e, true);
      }
    },
    async assignOpsCase(id) {
      return opsCase(await run(() => client.post('/admin/cases/{id}/assign', { path: { id } })));
    },
    async decideOpsCase(id, decision, note, version) {
      return opsCase(await run(() => client.post('/admin/cases/{id}/decisions', { path: { id }, body: { decision, note, version } }).catch(decisionRefused)));
    },
    async listPlanVersions() {
      return (await reading(() => client.get('/admin/plans'))).items.map(planVersion);
    },
    async proposePlanVersion(input) {
      const body = { planCode: input.planCode, name: input.name, market: input.market, price: { minor: input.price.minor.toString(), currency: input.price.currency }, termMonths: input.termMonths, entitlements: input.entitlements, fxMarkupBps: input.fxMarkupBps, ...(input.effectiveFrom ? { effectiveFrom: input.effectiveFrom } : {}), reason: input.reason };
      return planVersion(await run(() => client.post('/admin/plans', { body })));
    },
    async decidePlanVersion(planCode, version, decision, _by, reason) {
      const path = { code: planCode, version };
      if (decision === 'approve') return planVersion(await run(() => client.post('/admin/plans/{code}/versions/{version}/approve', { path })));
      return planVersion(await run(() => client.post('/admin/plans/{code}/versions/{version}/reject', { path, body: { reason: reason ?? '' } })));
    },
    async getLedgerJournal(id) {
      return ledgerRead(async () => ledgerJournal(await client.get('/admin/ledger/journals/{id}', { path: { id } })));
    },
    async listLedgerJournals(filter, cursor) {
      return ledgerRead(async () => {
        const r = await client.get('/admin/ledger/journals', { query: { [filter.by]: filter.id, ...(cursor ? { cursor } : {}) } });
        return { items: r.items.map(ledgerJournal), ...(r.nextCursor ? { nextCursor: r.nextCursor } : {}) };
      });
    },
    async listLedgerCorrections({ status, cursor }) {
      return ledgerRead(async () => {
        const r = await client.get('/admin/ledger-corrections', { query: { ...(status ? { status } : {}), ...(cursor ? { cursor } : {}) } });
        return { items: r.items.map(ledgerCorrection), ...(r.nextCursor ? { nextCursor: r.nextCursor } : {}) };
      });
    },
    async proposeLedgerCorrection({ journalId, reason, key }) {
      return correctionWrite((signal) => client.post('/admin/ledger-corrections', { body: { journalId, reason }, idempotencyKey: key, signal }));
    },
    async approveLedgerCorrection(id) {
      return correctionWrite((signal) => client.post('/admin/ledger-corrections/{id}/approve', { path: { id }, signal }));
    },
    async rejectLedgerCorrection(id, reason) {
      return correctionWrite((signal) => client.post('/admin/ledger-corrections/{id}/reject', { path: { id }, body: { reason }, signal }));
    },
    async listFxConversionEnds(transferId) {
      return reading(async () => (await client.get('/admin/fx/conversion-ends', { query: { transferId } })).items.map(fxEnd));
    },
    async proposeFxConversionEnd({ transferId, reason, vendorFilled, statementReference, key }) {
      return fxEndWrite((signal) => client.post('/admin/fx/conversion-ends', { body: { transferId, reason, vendorFilled, statementReference }, idempotencyKey: key, signal }));
    },
    async approveFxConversionEnd(id) {
      return fxEndWrite((signal) => client.post('/admin/fx/conversion-ends/{id}/approve', { path: { id }, signal }));
    },
    async rejectFxConversionEnd(id, reason) {
      return fxEndWrite((signal) => client.post('/admin/fx/conversion-ends/{id}/reject', { path: { id }, body: { reason }, signal }));
    },
    async listFxRates() {
      // No answer at all is "not available" too, so the page keeps the message about the write before it.
      const r = await reading(() => client.get('/admin/fx/rates', { query: { pair: 'USD/ILS' } }));
      return { ...(r.current ? { current: fxRate(r.current) } : {}), items: r.items.map(fxRate) };
    },
    async proposeFxRate(input) {
      return fxWrite(() => client.post('/admin/fx/rates', { body: { pair: 'USD/ILS', mid: input.mid, reason: input.reason } }));
    },
    async approveFxRate(id) {
      return fxWrite(() => client.post('/admin/fx/rates/{id}/approve', { path: { id } }));
    },
    async rejectFxRate(id, reason) {
      return fxWrite(() => client.post('/admin/fx/rates/{id}/reject', { path: { id }, body: { reason } }));
    },
    async listPriceRules() {
      return (await reading(() => client.get('/admin/price-rules'))).items.map(priceRule);
    },
    async proposePriceRule(input) {
      const body = { kind: input.kind, provider: input.provider, skuPattern: input.skuPattern, marginBps: input.marginBps, floor: { minor: input.floor.minor.toString(), currency: input.floor.currency }, roundTo99: input.roundTo99, priority: input.priority, reason: input.reason };
      return priceRule(await run(() => client.post('/admin/price-rules', { body })));
    },
    async decidePriceRule(id, decision, _by, reason) {
      if (decision === 'approve') return priceRule(await run(() => client.post('/admin/price-rules/{id}/approve', { path: { id } })));
      return priceRule(await run(() => client.post('/admin/price-rules/{id}/reject', { path: { id }, body: { reason: reason ?? '' } })));
    },
    async getKyb(id) {
      try {
        return kybView(await client.get('/admin/institutions/{id}/kyb', { path: { id } }));
      } catch (e) {
        if (e instanceof ApiError && e.problem.code === 'NOT_FOUND') return undefined;
        return mapError(e, true);
      }
    },
    async addKybPerson(institutionId, input, key) {
      const body = { fullName: input.fullName, roles: input.roles, ...(input.partyId ? { partyId: input.partyId } : {}) };
      await kybWrite(() => client.post('/admin/institutions/{id}/kyb/people', { path: { id: institutionId }, body, idempotencyKey: key }));
    },
    async recordKybIdentityCheck(institutionId, input, key) {
      const body = { personId: input.personId, ...(input.reference ? { reference: input.reference } : {}), note: input.note };
      await kybWrite(() => client.post('/admin/institutions/{id}/kyb/identity-checks', { path: { id: institutionId }, body, idempotencyKey: key }));
    },
    async recordKybCheck(institutionId, input) {
      const body = { kind: input.kind, ...(input.personId ? { personId: input.personId } : {}), result: input.result, evidenceRef: input.evidenceRef, ...(input.reason ? { reason: input.reason } : {}) };
      await kybWrite(() => client.post('/admin/institutions/{id}/kyb/checks', { path: { id: institutionId }, body }));
    },
    async runKybChecks(institutionId, input) {
      const body = { identifier: input.identifier, legalName: input.legalName };
      await kybWrite(async () => {
        try {
          await client.post('/admin/institutions/{id}/kyb/run', { path: { id: institutionId }, body });
        } catch (e) {
          if (e instanceof ApiError && e.problem.code === 'FEATURE_OFF') throw new KybChecksOffError(e.message);
          throw e;
        }
      }, ['PROVIDER_UNAVAILABLE']);
    },
    async disposeKybCheck(checkId, outcome, note) {
      await kybWrite(() => client.post('/admin/kyb/checks/{id}/dispose', { path: { id: checkId }, body: { outcome, note } }));
    },
    async decideKyb(institutionId, input) {
      const body = { status: input.status, ...(input.risk ? { risk: input.risk } : {}), reasons: input.reasons };
      return kybWrite(async () => {
        const r = await client.post('/admin/institutions/{id}/kyb/decisions', { path: { id: institutionId }, body, idempotencyKey: input.key });
        if (!r?.decision && !r?.approval) throw new Error('The answer named no decision and no approval');
        return r.decision ? 'decided' : 'awaiting_second_approval';
      });
    },
    async approveKybDecision(approvalId) {
      await kybWrite(() => client.post('/admin/kyb/decisions/{id}/approve', { path: { id: approvalId } }));
    },

    async listPayoutAccounts(institutionId) {
      return (await reading(() => client.get('/admin/institutions/{id}/payout-accounts', { path: { id: institutionId } }))).items.map(payoutAccount);
    },
    async recordPayoutAccount(institutionId, input) {
      const body = { iban: input.iban, holderName: input.holderName, evidenceRef: input.evidenceRef };
      return payoutAccount(
        await payoutWrite(
          () => client.post('/admin/institutions/{id}/payout-accounts', { path: { id: institutionId }, body, idempotencyKey: input.key }),
          (e) => (e.problem.code === 'VALIDATION_FAILED' ? new AdminDataError('INVALID', e.message, payoutField(e.problem)) : undefined),
        ),
      );
    },
    async approvePayoutAccount(accountId) {
      // The one conflict this operation answers is the recorder approving their own record.
      return payoutAccount(
        await payoutWrite(
          () => client.post('/admin/payout-accounts/{id}/approve', { path: { id: accountId } }),
          (e) => (e.problem.code === 'IDEMPOTENCY_CONFLICT' ? new AdminDataError('SAME_APPROVER', e.message) : undefined),
        ),
      );
    },

    async getRiskTier(partyId) {
      return unlessOff(async () => riskRecord(await client.get('/admin/customers/{id}/risk-tier', { path: { id: partyId } })));
    },
    async listRiskTierProposals() {
      return unlessOff(async () => (await client.get('/admin/risk-tiers')).items.map(riskProposal));
    },
    async proposeRiskTier(partyId, input) {
      return riskWrite((signal) => client.post('/admin/customers/{id}/risk-tier', { path: { id: partyId }, body: { tier: input.tier, reason: input.reason }, idempotencyKey: input.key, signal }));
    },
    async approveRiskTier(id) {
      return riskWrite((signal) => client.post('/admin/risk-tiers/{id}/approve', { path: { id }, signal }));
    },
    async rejectRiskTier(id, reason) {
      return riskWrite((signal) => client.post('/admin/risk-tiers/{id}/reject', { path: { id }, body: { reason }, signal }));
    },

    async listCreditLimits(institutionId) {
      const r = await reading(() => client.get('/admin/institutions/{id}/credit-limits', { path: { id: institutionId } }));
      return { limits: r.items.map(creditLimit), pending: r.pending.map(creditProposal) };
    },
    async proposeCreditLimit(institutionId, input) {
      const body = { limit: { minor: input.limit.minor.toString(), currency: input.limit.currency }, reason: input.reason };
      return creditProposal((await creditWrite(() => client.post('/admin/institutions/{id}/credit-limits', { path: { id: institutionId }, body, idempotencyKey: input.key }))).request);
    },
    async approveCreditLimit(requestId) {
      const r = await creditWrite(() => client.post('/admin/credit-limits/{id}/approve', { path: { id: requestId } }));
      return { status: r.request.status, ...(r.limit ? { limit: creditLimit(r.limit) } : {}) };
    },

    async listTeam() {
      const r = await reading(() => client.get('/admin/team'));
      return { members: r.items.map(staffMember), changes: r.changes.map(staffChange) };
    },
    async proposeTeamChange(input, key) {
      const idempotencyKey = key;
      if (input.kind === 'invite') return staffChange((await run(() => client.post('/admin/team', { body: { displayName: input.displayName, email: input.email, roles: input.roles }, idempotencyKey }))).change);
      const path = { id: input.staffId };
      if (input.kind === 'roles') return staffChange((await run(() => client.patch('/admin/team/{id}', { path, body: { roles: input.roles }, idempotencyKey }))).change);
      const route = { remove: '/admin/team/{id}/removals', reenrol: '/admin/team/{id}/reenrolments', reinstate: '/admin/team/{id}/reinstatements' } as const;
      return staffChange((await run(() => client.post(route[input.kind], { path, idempotencyKey }))).change);
    },
    async decideTeamChange(id, decision, key, _by, reason) {
      const path = { id };
      const idempotencyKey = key;
      if (decision === 'reject') return { change: staffChange((await run(() => client.post('/admin/team-changes/{id}/reject', { path, body: { reason: reason ?? '' }, idempotencyKey }))).change) };
      const r = await run(() => client.post('/admin/team-changes/{id}/approve', { path, idempotencyKey }));
      return { change: staffChange(r.change), ...(r.inviteCode ? { inviteCode: r.inviteCode } : {}), ...(r.inviteCodeShown ? { inviteCodeShown: true } : {}) };
    },
    async suspendStaff(staffId, reason, key) {
      return staffMember(await run(() => client.post('/admin/team/{id}/suspensions', { path: { id: staffId }, body: { reason }, idempotencyKey: key })));
    },

    async staffAudit(staffId) {
      const r = await reading(() => client.get('/admin/audit', { query: { subject: staffId, limit: 200 } }));
      // Only this person's rows: a row the API returns for another subject is dropped, never shown under this name.
      return r.items.filter((e) => e.subject === staffId).map((e) => ({ seq: e.seq, at: e.at, actorId: e.actorId, actorRole: e.actorRole, action: e.action, reason: e.reason, payload: e.payload }));
    },
    async verifyAudit() {
      const r = await reading(() => client.post('/admin/audit/verify'));
      return { ok: r.ok, entries: r.entries, ...(r.brokenAtSeq !== undefined ? { brokenAtSeq: r.brokenAtSeq } : {}), ...(r.reason ? { reason: r.reason } : {}) };
    },
    // A08 (T-1622). The list answers every open proposal's whole text (about 12 MB at the limits): it is read per request and handed on, never cached or logged.
    async listLegalProposals() {
      // A 403 passes through; any other failure of either read is "not available" (T-1634), so one failed read never sends the page to the error page.
      const read = async <T>(fn: () => Promise<T>): Promise<T> => {
        try {
          return await reading(fn);
        } catch (e) {
          if (e instanceof AdminDataError && e.code === 'FORBIDDEN') throw e;
          throw new AdminDataError('UNAVAILABLE', e instanceof Error ? e.message : 'The read failed');
        }
      };
      const [proposals, inForce] = await Promise.all([read(() => client.get('/admin/legal/documents')), read(() => client.get('/legal/documents'))]);
      return { inForce: inForce.items.map(legalInForce), proposals: proposals.items.map(legalProposal) } satisfies LegalOverview;
    },
    async proposeLegalDocument(input) {
      const body = { docKey: input.docKey, title: input.title, body: input.body, ...(input.changeSummary ? { changeSummary: input.changeSummary } : {}), material: input.material, effectiveAt: input.effectiveAt };
      return legalProposal(await run(() => client.post('/admin/legal/documents', { body })));
    },
    async approveLegalDocument(requestId) {
      return legalProposal(await run(() => client.post('/admin/legal/documents/{requestId}/approve', { path: { requestId } })));
    },

    async auditLog() {
      // The API audits per subject; the console's log is the union over the flags that changed.
      const flags = await data.listFlags();
      const out: { at: string; actor: string; action: string; subject: string; detail?: string | undefined }[] = [];
      for (const f of flags) {
        if (!f.lastChangedAt) continue;
        let r;
        try {
          r = await client.get('/admin/audit', { query: { subject: f.key, limit: 20 } });
        } catch (e) {
          // The audit log is shown to admin and compliance staff (T-1623): another role gets an empty list, flagged, not a failed page.
          if (e instanceof ApiError && e.problem.code === 'FORBIDDEN') return restricted([]);
          return mapError(e, true);
        }
        for (const e of r.items) out.push({ at: e.at, actor: e.actorId, action: e.action, subject: e.subject, detail: e.reason });
      }
      return out.sort((a, b) => b.at.localeCompare(a.at));
    },
    async listWebhookDeliveries(filter, cursor) {
      const query = { ...(filter.institutionId ? { institutionId: filter.institutionId } : {}), ...(filter.eventType ? { eventType: filter.eventType } : {}), ...(cursor ? { cursor } : {}) };
      try {
        const r = await client.get('/admin/webhook-deliveries', { query });
        return { items: r.items.map(webhookDelivery), ...(r.nextCursor ? { nextCursor: r.nextCursor } : {}) };
      } catch (e) {
        if (!(e instanceof ApiError) || e.status >= 500 || e.problem.title === 'Unexpected response') throw new AdminDataError('UNAVAILABLE', 'The webhook deliveries could not be read');
        webhookRefusal(e);
        return mapError(e);
      }
    },
    async replayWebhookDelivery(messageId, endpointId, key) {
      return replayWrite((signal) => client.post('/admin/webhook-deliveries/{id}/replay', { path: { id: messageId }, body: { endpointId }, idempotencyKey: key, signal }));
    },
    async listAddonOrders({ market = HOME_MARKET, ...filter }, cursor) {
      return addonRead(async () => {
        const query = { ...(filter.state ? { state: filter.state } : {}), ...(filter.kind ? { kind: filter.kind } : {}), ...(filter.memberPartyId ? { memberPartyId: filter.memberPartyId } : {}), ...(cursor ? { cursor } : {}) };
        const r = await marketClient(market).get('/admin/addon-orders', { query });
        return { items: r.items.map(addonOrderRow), ...(r.nextCursor ? { nextCursor: r.nextCursor } : {}), market, markets: configured };
      });
    },
    async getAddonOrder(id) {
      // Each market's API answers its own orders alone. One that does not answer is reported only when no other market holds the order.
      let unread: unknown;
      for (const market of configured) {
        try {
          return await addonRead(async () => ({ ...addonOrderDetail(await marketClient(market).get('/admin/addon-orders/{id}', { path: { id } })), market }));
        } catch (e) {
          if (!(e instanceof AdminDataError && e.code === 'NOT_FOUND')) unread = e;
        }
      }
      if (unread) throw unread;
      return undefined;
    },
    async proposeAddonResolution(input) {
      const body = { outcome: input.outcome, note: input.note, ...(input.outcome === 'purchased' ? { vendorOrderId: input.vendorOrderId, iccid: input.iccid, lpa: input.lpa } : {}) };
      return addonWrite(input.orderId, (r) => r.outcome === input.outcome, (signal) => marketClient(input.market).post('/admin/addon-orders/{id}/resolution', { path: { id: input.orderId }, body, idempotencyKey: input.key, signal }));
    },
    async approveAddonResolution({ orderId, market, key, proposalId }) {
      return addonWrite(orderId, (r) => r.id === proposalId && r.status === 'approved', (signal) => marketClient(market).post('/admin/addon-orders/{id}/resolution/approve', { path: { id: orderId }, body: { proposalId }, idempotencyKey: key, signal }));
    },
    async rejectAddonResolution({ orderId, market, key, proposalId, reason }) {
      return addonWrite(orderId, (r) => r.id === proposalId && r.status === 'rejected', (signal) => marketClient(market).post('/admin/addon-orders/{id}/resolution/reject', { path: { id: orderId }, body: { proposalId, reason }, idempotencyKey: key, signal }));
    },
    async getClosureRefund(id) {
      // Each market's API answers its own refunds alone. One that does not answer is reported only when no other market holds the refund.
      let unread: unknown;
      for (const market of configured) {
        try {
          return await addonRead(async () => ({ ...closureRefundDetail(await marketClient(market).get('/admin/closure-refunds/{id}', { path: { id } })), market }), 'The refund could not be read');
        } catch (e) {
          if (!(e instanceof AdminDataError && e.code === 'NOT_FOUND')) unread = e;
        }
      }
      if (unread) throw unread;
      return undefined;
    },
    async proposeClosureRefundResolution(input) {
      const body = { outcome: input.outcome, ...(input.outcome === 'paid' ? { reference: input.reference, paidOn: input.paidOn } : {}) };
      return closureRefundWrite(input.refundId, (r) => r.outcome === input.outcome, (signal) => marketClient(input.market).post('/admin/closure-refunds/{id}/resolution', { path: { id: input.refundId }, body, idempotencyKey: input.key, signal }));
    },
    async approveClosureRefundResolution({ refundId, market, key, proposalId }) {
      // An approval the API keeps without ending the refund (T-2124) still waits, and says so.
      return closureRefundWrite(refundId, (r) => r.id === proposalId && (r.status === 'approved' || r.status === 'awaiting_second_approval'), (signal) => marketClient(market).post('/admin/closure-refunds/{id}/resolution/approve', { path: { id: refundId }, body: { proposalId }, idempotencyKey: key, signal }));
    },
    async rejectClosureRefundResolution({ refundId, market, key, proposalId, reason }) {
      return closureRefundWrite(refundId, (r) => r.id === proposalId && r.status === 'rejected', (signal) => marketClient(market).post('/admin/closure-refunds/{id}/resolution/reject', { path: { id: refundId }, body: { proposalId, reason }, idempotencyKey: key, signal }));
    },
    async listHeldPayouts({ market, cursor }) {
      // Each market's API answers its own payouts alone, and a cursor is one market's.
      const markets = await Promise.all(
        (market ? [market] : configured).map(async (m) => {
          try {
            return await addonRead(async () => {
              const r = await marketClient(m)
                .get('/admin/payouts/held', { query: market && cursor ? { cursor } : {} })
                .catch((e: unknown) => {
                  if (e instanceof ApiError && e.problem.code === 'UNAUTHENTICATED') throw new AdminDataError('FORBIDDEN', e.message, 'session');
                  throw e;
                });
              return { market: m, items: r.items.map((p) => heldPayout(p, m)), ...(r.nextCursor ? { nextCursor: r.nextCursor } : {}) };
            }, 'The held payouts could not be read');
          } catch (e) {
            if (e instanceof AdminDataError && e.code !== 'FORBIDDEN') return { market: m, items: [], unread: true };
            throw e;
          }
        }),
      );
      return { markets };
    },
    async proposePayoutEnd(input) {
      const body = { outcome: input.outcome, ...(input.outcome === 'paid' ? { reference: input.reference, paidOn: input.paidOn } : {}) };
      return payoutEndWrite(input.payoutId, (r) => r.outcome === input.outcome, (signal) => marketClient(input.market).post('/admin/payouts/{id}/end-proposals', { path: { id: input.payoutId }, body, idempotencyKey: input.key, signal }));
    },
    async approvePayoutEnd({ payoutId, market, key, proposalId }) {
      // An approval the API keeps without ending the payout (T-2124) still waits, and says so.
      return payoutEndWrite(payoutId, (r) => r.id === proposalId && (r.status === 'approved' || r.status === 'awaiting_second_approval'), (signal) => marketClient(market).post('/admin/payouts/{id}/end-proposals/approve', { path: { id: payoutId }, body: { proposalId }, idempotencyKey: key, signal }));
    },
    async rejectPayoutEnd({ payoutId, market, key, proposalId, reason }) {
      return payoutEndWrite(payoutId, (r) => r.id === proposalId && r.status === 'rejected', (signal) => marketClient(market).post('/admin/payouts/{id}/end-proposals/reject', { path: { id: payoutId }, body: { proposalId, reason }, idempotencyKey: key, signal }));
    },
    async listTopUpEnds({ market, cursor }) {
      // Each market's API answers its own loads alone, and a cursor is one market's.
      const markets = await Promise.all(
        (market ? [market] : configured).map(async (m) => {
          try {
            return await addonRead(async () => {
              const r = await marketClient(m)
                .get('/admin/loads/topup-ends', { query: market && cursor ? { cursor } : {} })
                .catch((e: unknown) => {
                  if (e instanceof ApiError && e.problem.code === 'UNAUTHENTICATED') throw new AdminDataError('FORBIDDEN', e.message, 'session');
                  throw e;
                });
              return { market: m, items: r.items.map((l) => topUpEndLoad(l, m)), ...(r.nextCursor ? { nextCursor: r.nextCursor } : {}) };
            }, 'The per-diem loads could not be read');
          } catch (e) {
            if (e instanceof AdminDataError && e.code !== 'FORBIDDEN') return { market: m, items: [], unread: true };
            throw e;
          }
        }),
      );
      return { markets };
    },
    async proposeTopUpEnd(input) {
      const body = { outcome: input.outcome, ...(input.reference !== undefined ? { reference: input.reference } : {}), ...(input.paidOn !== undefined ? { paidOn: input.paidOn } : {}) };
      return topUpEndWrite(input.loadId, (r) => r.outcome === input.outcome, (signal) => marketClient(input.market).post('/admin/loads/{id}/topup-end-proposals', { path: { id: input.loadId }, body, idempotencyKey: input.key, signal }));
    },
    async approveTopUpEnd({ loadId, market, key, proposalId }) {
      // An approval the API keeps without ending the load (T-2124) still waits, and says so.
      return topUpEndWrite(loadId, (r) => r.id === proposalId && (r.status === 'approved' || r.status === 'awaiting_second_approval'), (signal) => marketClient(market).post('/admin/loads/{id}/topup-end-proposals/approve', { path: { id: loadId }, body: { proposalId }, idempotencyKey: key, signal }));
    },
    async rejectTopUpEnd({ loadId, market, key, proposalId, reason }) {
      return topUpEndWrite(loadId, (r) => r.id === proposalId && r.status === 'rejected', (signal) => marketClient(market).post('/admin/loads/{id}/topup-end-proposals/reject', { path: { id: loadId }, body: { proposalId, reason }, idempotencyKey: key, signal }));
    },
    async listAssistantClients(status) {
      try {
        return (await client.get('/admin/assistant-clients', { query: status ? { status } : {} })).items.map(assistantClient);
      } catch (e) {
        if (!(e instanceof ApiError) || e.status >= 500 || e.problem.title === 'Unexpected response') throw new AdminDataError('UNAVAILABLE', 'The assistant clients could not be read');
        if (e.problem.code === 'UNAUTHENTICATED') throw new AdminDataError('FORBIDDEN', e.message, 'session');
        return mapError(e);
      }
    },
    async blockAssistantClient(input) {
      return assistantWrite(input, 'blocked', (signal) => client.post('/admin/assistant-clients/block', { body: { clientId: input.clientId, reason: input.reason }, idempotencyKey: input.key, signal }));
    },
    async unblockAssistantClient(input) {
      return assistantWrite(input, 'active', (signal) => client.post('/admin/assistant-clients/unblock', { body: { clientId: input.clientId, reason: input.reason }, idempotencyKey: input.key, signal }));
    },
  };
  return {
    ...data,
    markets: configured,
    apiFor: marketClient,
  };
}
