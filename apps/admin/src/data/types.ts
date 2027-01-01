// What the admin screens read and write, as a port. The day-one binding is the seeded in-memory
// store (src/data/memory.ts); the API-backed binding lands with the admin endpoints (ADR pending).
// Everything that came from members, merchants or partners is text: rendered, never interpreted.
import type { Market } from '@zuz/ports';
import type { GateOutcome, Money } from '@zuz/domain';

export interface CustomerSummary {
  partyId: string;
  displayName: string;
  /** E.164; screens mask it. */
  phone: string;
  email?: string | undefined;
  /** The account's state; a closed one is given no institution role. */
  status: 'pending' | 'active' | 'restricted' | 'closed';
  locale: 'en' | 'he';
  mode: 'member' | 'funder' | 'both';
  createdAt: string;
}

export interface CustomerRecord extends CustomerSummary {
  /** Sent only while risk level changes are on (T-1913). */
  riskTier?: RiskTierName | undefined;
  kyc: { status: 'none' | 'pending' | 'verified' | 'rejected'; tier?: 'T1' | 'T2' | undefined; provider?: string | undefined; checkedAt?: string | undefined };
  memberships: { id: string; planCode: string; status: 'incomplete' | 'active' | 'past_due' | 'paused' | 'cancelled'; funderName?: string | undefined; institutionName?: string | undefined; currentPeriodEnd?: string | undefined }[];
  /** `available` is what the member can spend now, as their Home shows it; `holds` are not in it (ACH, P2P holds). */
  accounts: { id: string; currency: 'USD' | 'ILS'; available: Money; holds: Money }[];
  cards: { id: string; last4: string; type: 'virtual' | 'physical'; status: 'inactive' | 'active' | 'frozen' | 'closed'; tokens: number }[];
  cases: { id: string; kind: string; severity: 'low' | 'medium' | 'high' | 'critical'; status: 'open' | 'investigating' | 'resolved' | 'dismissed'; openedAt: string }[];
  consents: { document: string; version: string; acceptedAt: string }[];
  grants: { id: string; clientName: string; scopes: string[]; createdAt: string; lastUsedAt?: string | undefined; revokedAt?: string | undefined }[];
  /** Fee authorizations and their revocations, newest first (T-1529). The IP and device are never carried to the console. */
  feeAuthorizations: {
    id: string;
    holderKind: 'member_enrolment' | 'institution';
    institutionName?: string | undefined;
    signerRole: 'member' | 'institution_signatory';
    agreementVersion: number;
    fee: Money;
    grantedAt: string;
    revokedAt?: string | undefined;
    revocationReason?: 'member' | 'superseded' | 'account_closed' | 'staff' | undefined;
  }[];
  audit: { at: string; actor: string; action: string; detail?: string | undefined }[];
  restrictedUntil?: string | undefined;
}

/** One call an assistant made under a grant (T-1877): the tool's catalogue name or `unknown`, how it ended and when. */
export interface GrantCall {
  tool: string;
  outcome: 'done' | 'refused' | 'limited' | 'failed';
  at: string;
}
export interface GrantCallPage {
  items: GrantCall[];
  nextCursor?: string | undefined;
}

export type AlertKind = 'structuring' | 'sanctions_hit' | 'kyc_manual_review' | 'velocity' | 'recon_break';
export type AlertStatus = 'open' | 'in_review' | 'cleared' | 'escalated';
export interface Alert {
  id: string;
  kind: AlertKind;
  severity: 'low' | 'medium' | 'high' | 'critical';
  status: AlertStatus;
  partyId?: string | undefined;
  summary: string;
  openedAt: string;
  decidedBy?: string | undefined;
  decidedAt?: string | undefined;
  note?: string | undefined;
}

export type ComplaintChannel = 'app' | 'email' | 'phone' | 'bank' | 'regulator';
export type ComplaintStatus = 'open' | 'acknowledged' | 'resolved' | 'withdrawn';
export interface Complaint {
  id: string;
  partyId: string;
  channel: ComplaintChannel;
  category: string;
  /** Member text: untrusted. */
  summary: string;
  openedAt: string;
  acknowledgedAt?: string | undefined;
  resolvedAt?: string | undefined;
  status: ComplaintStatus;
  owner?: string | undefined;
  escalatedToBank?: boolean | undefined;
}

/** A complaint staff log on a member's behalf (T-1805). `openedAt` is when it reached us, an ISO instant. */
export interface NewComplaintInput {
  partyId: string;
  channel: ComplaintChannel;
  category: string;
  summary: string;
  escalatedToBank: boolean;
  openedAt: string;
}

export interface ProviderBinding {
  capability: string;
  /** Bindings are per market: each market's API serves its own providers (T-0913). */
  market: Market;
  /** Which adapter serves the port right now. */
  binding: 'simulator' | string;
  degraded: boolean;
  lastContractRunAt?: string | undefined;
  contractGreenNights: number;
}

/** A sign-off of one gate of a flag's switch-on checklist (T-2296). `by` is the person's name; the note is staff text, shown as text. */
export interface GateSignoff {
  gate: string;
  outcome: GateOutcome;
  note: string;
  by: string;
  at: string;
}
export type GateSignoffInput = Pick<GateSignoff, 'gate' | 'outcome' | 'note'>;

export interface FlagState {
  key: string;
  on: boolean;
  /** Ids of the gates that are signed off, by the rule of `@zuz/domain`; a flag that is on has them all. */
  gatesTicked: string[];
  /** The latest sign-off of each gate since the flag last changed; a withdrawn one says so. */
  signoffs: GateSignoff[];
  pendingFlip?: { requestId: string; to: boolean; requestedBy: string; approvals: string[]; requestedAt: string } | undefined;
  lastChangedAt?: string | undefined;
  lastChangedBy?: string | undefined;
}

export type DepositRail = 'masav' | 'wire' | 'ach';

/** An institution as the console lists it (T-0924, T-0615). */
export interface InstitutionRow {
  id: string;
  name: string;
  market: Market;
  activeStaff: number;
  createdAt: string;
}

/** A recorded bank transfer in (T-0614): pending until a second finance member approves it. */
export interface Deposit {
  id: string;
  amount: Money;
  rail: DepositRail;
  bankReference: string;
  valueDate: string;
  /** Staff text. */
  note?: string | undefined;
  status: 'pending' | 'posted' | 'rejected';
  approvals: number;
  /** True for the finance member who recorded it: they cannot be its second approver. */
  recordedByMe: boolean;
  createdAt: string;
  decidedAt?: string | undefined;
}

export interface InstitutionDetail extends InstitutionRow {
  /** What the institution quotes on its transfers; absent while deposits are switched off. */
  paymentReference?: string | undefined;
  balances: Money[];
  deposits: Deposit[];
  /** `institutions.deposits` is off: there is nothing to record yet. */
  depositsOff: boolean;
  staff: InstitutionStaffRow[];
  /** Finance or admin grants waiting for a second admin (T-0924). */
  pendingGrants: StaffGrantRow[];
}

export type InstitutionStaffRole = 'staff' | 'finance' | 'admin';
export interface InstitutionStaffRow {
  partyId: string;
  role: InstitutionStaffRole;
  active: boolean;
  phoneMasked?: string | undefined;
  /** A live institution sign-in link here (T-1817). The staff list answers it. */
  ssoLinked?: boolean | undefined;
}
export interface StaffGrantRow {
  id: string;
  partyId: string;
  role: InstitutionStaffRole;
  /** Staff text. */
  reason: string;
  /** A Zuz staff id, or the party id of the institution's own admin who asked. */
  requestedBy: string;
  status: 'pending' | 'awaiting_second_approval' | 'approved' | 'rejected' | 'expired';
  expiresAt: string;
  /** The asker said the role may leave the institution with no active admin (T-2155). */
  leavesNoAdmin?: boolean | undefined;
}
export interface AddStaffInput {
  partyId: string;
  role: InstitutionStaffRole;
  reason: string;
  /** Go ahead although the institution is left with no active admin (T-2155). */
  leavesNoAdmin?: boolean | undefined;
}

export interface DepositInput {
  amount: Money;
  rail: DepositRail;
  bankReference: string;
  valueDate: string;
  note?: string | undefined;
  /** The form's attempt key: a double submit records once. */
  key: string;
  /** Recorded from this suspense case (T-0631): the fields are the case's credit, and the case closes when it posts. */
  caseId?: string | undefined;
}

/** The ops queue (A12, T-0930/T-0931): every ops case that is not a compliance alert. */
export type OpsCaseKind = 'suspense' | 'deposit_not_on_statement' | 'payout_account_mismatch' | 'balance_break' | 'system_total_break' | 'unbalanced_journal' | 'kyb_application' | 'subaccount_owner_failed' | 'card_dispute' | 'fx_conversion_unclear' | 'per_diem_move_stuck' | 'per_diem_move_resume_blocked' | 'per_diem_credit_stuck' | 'allowance_rail_conflict' | 'allowance_resume_blocked' | 'allowance_payment_conflict' | 'allowance_late_leg' | 'perdiem_owner_rejected' | 'per_diem_open_unconfirmed' | 'per_diem_closure_blocked' | 'projection_break' | 'projection_stale' | 'projection_row_changed' | 'projection_authorization_rejected' | 'projection_authorization_unavailable' | 'projection_authorization_failing' | 'payout_outcome_unknown' | 'payout_webhook_unmatched' | 'load_credit_refused' | 'load_unknown' | 'load_returned_after_release' | 'load_paid_twice' | 'load_paid_after_expiry' | 'load_paid_after_failure' | 'load_member_closed' | 'load_member_closed_refund_failed' | 'load_member_closed_returned' | 'load_account_conflict' | 'us_fee_collection' | 'us_funding_failed' | 'payout_stranded' | 'fx_rate_deviation' | 'platform_fee_charge_unconfirmed' | 'subaccount_quota_full' | 'membership_orphan_subscription' | 'apple_revoke_failed' | 'addon_fulfilment_unknown' | 'addon_refund_closed' | 'closure_refund_by_hand' | 'per_diem_topup_stuck';
export type OpsCaseStatus = 'open' | 'investigating' | 'resolved' | 'dismissed';
export interface OpsCase {
  id: string;
  kind: OpsCaseKind;
  severity: 'low' | 'medium' | 'high' | 'critical';
  status: OpsCaseStatus;
  /** Built from the payload's own fields by the API. */
  summary: string;
  /** What opened the case, as the job wrote it; may quote a remitter's text, which is data. */
  payload: Record<string, unknown>;
  openedAt: string;
  /** Opaque: another one whenever the case's facts change (T-2001). */
  version: string;
  assignedTo?: string | undefined;
  assignedAt?: string | undefined;
  decidedBy?: string | undefined;
  decidedAt?: string | undefined;
  note?: string | undefined;
}
export interface OpsCaseFilter {
  kind?: OpsCaseKind | undefined;
  status?: OpsCaseStatus | undefined;
  /** Only the cases assigned to the acting admin. */
  mine?: boolean | undefined;
}

export type KybStatus = 'needs_more_info' | 'approved_with_limits' | 'approved' | 'rejected';
export type Risk = 'low' | 'medium' | 'high';

/** One check in an institution's KYB record (T-0619): the latest of each kind for the institution and each person. */
export interface KybCheckView {
  id: string;
  kind: 'registry' | 'identifier' | 'exempt_status' | 'sanctions' | 'pep';
  /** Absent for a check on the institution itself. */
  personId?: string | undefined;
  result: 'clear' | 'hit' | 'missing' | 'excepted';
  provider: string;
  /** Where the evidence is kept; never the evidence itself. */
  evidenceRef?: string | undefined;
  checkedAt: string;
  disposition?: { outcome: 'false_positive' | 'true_match'; note: string; decidedBy: string; decidedAt: string } | undefined;
}

/** The latest identity check the bank made of a person, as compliance recorded it (T-2346). The texts are staff-entered. */
export interface KybIdentityCheckView {
  reference?: string | undefined;
  /** Where the evidence is; never a document or its number. */
  note: string;
  recordedAt: string;
  /** False once a person decided about the institution after it. */
  counts: boolean;
}

/** An institution's KYB record as compliance reviews it (T-0926). */
export interface KybView {
  decision: { status: KybStatus; risk?: Risk | undefined; reasons: string[]; decidedAt?: string | undefined };
  /** Staff-entered names, shown as text, in the order they were added. `linked`: tied to a Zuz account, `partyId`; `replaced`: the API says a later, linked entry took its place (T-2310). */
  people: { id: string; fullName: string; roles: ('board' | 'control' | 'signatory')[]; linked: boolean; partyId?: string | undefined; replaced?: boolean | undefined; kycTier?: 'T1' | 'T2' | undefined; identityCheck?: KybIdentityCheckView | undefined }[];
  checks: KybCheckView[];
  /** The API's codes for what an approval would be refused for today; the screen puts them in words. */
  blocking: string[];
  /** A high-risk approval waiting for a second compliance member. */
  pendingApproval?: { id: string; status: string; outcome: KybStatus; risk?: Risk | undefined; proposedByMe: boolean } | undefined;
}

export type KybRole = 'board' | 'control' | 'signatory';

/** A person compliance adds to an institution's KYB record (T-1796). The name is staff text. */
export interface KybPersonInput {
  fullName: string;
  roles: KybRole[];
  /** Their Zuz account, when it is known (T-2310). */
  partyId?: string | undefined;
}

/** The bank's identity check of a control person, as compliance records it (T-2346). */
export interface KybIdentityCheckInput {
  personId: string;
  reference?: string | undefined;
  note: string;
}

/** A check compliance records by hand (T-1797). The evidence reference says where the evidence is kept. */
export interface KybCheckInput {
  kind: KybCheckView['kind'];
  /** Absent for a check on the institution itself. */
  personId?: string | undefined;
  result: KybCheckView['result'];
  evidenceRef: string;
  reason?: string | undefined;
}

/** What the provider checks are run under (T-1797): the registry number and the registered name. */
export interface KybRunInput {
  identifier: string;
  legalName: string;
}

export interface KybDecisionInput {
  status: KybStatus;
  risk?: Risk | undefined;
  reasons: string[];
  /** The form's attempt key: a double submit decides once. */
  key: string;
}

/** An add-on price rule (A05, T-0929): price = max(floor, cost × (1 + margin)), rounded up to .99 when asked. */
export type PriceRuleKind = 'esim' | 'insurance' | 'concierge';
export interface PriceRuleRow {
  id: string;
  kind: PriceRuleKind;
  provider: string;
  skuPattern: string;
  marginBps: number;
  floor: Money;
  roundTo99: boolean;
  priority: number;
  state: 'proposed' | 'active' | 'rejected';
  /** The proposer's staff subject: they are never offered Approve or Reject on their own rule. */
  proposedBy?: string | undefined;
  /** Staff-entered text. */
  reason?: string | undefined;
  createdAt: string;
  activatedAt?: string | undefined;
}

export interface PriceRuleInput {
  kind: PriceRuleKind;
  provider: string;
  skuPattern: string;
  marginBps: number;
  floor: Money;
  roundTo99: boolean;
  priority: number;
  reason: string;
}

/** A plan version (A13, T-0932/T-0933): what a new member joins on, once a second finance member approves it. */
export type PlanVersionState = 'proposed' | 'active' | 'rejected';
export interface PlanEntitlement {
  /** A whole number as a string. */
  limit: string;
  unit: 'gb' | 'calls' | 'minor' | 'count';
  period: 'month' | 'term' | 'none';
}
export interface PlanVersionRow {
  planCode: string;
  name: string;
  version: number;
  /** Absent on versions made before T-0932. */
  market?: Market | undefined;
  price: Money;
  termMonths: number;
  entitlements: Record<string, PlanEntitlement>;
  fxMarkupBps: number;
  effectiveFrom: string;
  state: PlanVersionState;
  /** The version a new member of this plan joins on now. */
  offered: boolean;
  /** The proposer's staff subject: they are never offered Approve or Reject on their own version. */
  proposedBy?: string | undefined;
  /** Staff-entered text. */
  reason?: string | undefined;
  createdAt: string;
  decidedAt?: string | undefined;
}
export interface PlanVersionInput {
  planCode: string;
  name: string;
  market: Market;
  price: Money;
  termMonths: number;
  entitlements: Record<string, PlanEntitlement>;
  fxMarkupBps: number;
  /** Absent: offered as soon as it is approved. */
  effectiveFrom?: string | undefined;
  reason: string;
}

/** One referral code for staff (T-1110): counts only; the people who signed up are never listed. */
export interface ReferralRow {
  code: string;
  ambassadorPartyId: string;
  createdAt: string;
  /** T-1137: a revoked code attributes nothing new; what it credited stands. */
  status: 'active' | 'revoked';
  revokedAt?: string | undefined;
  /** The ambassador's totals across every code they have had (so a revoked and an active code of one member show the same numbers). */
  signUps: number;
  verified: number;
  firstTransfer: number;
}

/** One pending qualification request for the reviewer (T-1103). `program` and `israelConnection` are the member's own untrusted text: render as text only. */
export interface QualificationRow {
  partyId: string;
  /** The pending revision (T-1237): send it back with the decision, so a decision never lands on a later re-request. */
  revision: number;
  requestedAt: string;
  category: string | null;
  program: string | null;
  israelConnection: string | null;
}

export type QualificationDecisionStatus = 'verified' | 'rejected' | 'needs_more';
export interface QualificationDecisionInput {
  /** The `revision` of the queue row the reviewer read; a stale one is refused with CONFLICT. */
  revision: number;
  status: QualificationDecisionStatus;
  basis?: string | undefined;
  evidenceRef?: string | undefined;
  reasonCode?: string | undefined;
  /** The reviewer's own text: sealed by the API, never shown to the member, never logged. */
  note?: string | undefined;
}

/** Zuz staff management (A14, T-1496, ADR-020 section 5). The API holds every rule; the console only shows and sends. */
export type StaffRole = 'admin' | 'compliance' | 'finance' | 'ops' | 'support';
export type StaffStatus = 'invited' | 'active' | 'suspended';
export type StaffChangeKind = 'invite' | 'roles' | 'remove' | 'reenrol' | 'reinstate';
export interface StaffMemberRow {
  /** The staff id: what an actor's `subject` is. */
  id: string;
  /** Staff-entered text. */
  displayName: string;
  /** The API masks it: first character, three asterisks, the domain. */
  emailMasked: string;
  status: StaffStatus;
  roles: StaffRole[];
  passkeys: number;
  lastSignInAt?: string | undefined;
}
export interface StaffChangeRow {
  /** The approval request id. */
  id: string;
  staffId: string;
  change: StaffChangeKind;
  roles?: StaffRole[] | undefined;
  status: 'pending' | 'awaiting_second_approval' | 'approved' | 'rejected' | 'expired';
  /** The proposer's staff id. */
  proposedBy: string;
  expiresAt: string;
}
export interface StaffTeam {
  members: StaffMemberRow[];
  /** Open changes only. */
  changes: StaffChangeRow[];
}
export type StaffProposal =
  | { kind: 'invite'; displayName: string; email: string; roles: StaffRole[] }
  | { kind: 'roles'; staffId: string; roles: StaffRole[] }
  | { kind: 'remove' | 'reenrol' | 'reinstate'; staffId: string };
export interface StaffDecision {
  change: StaffChangeRow;
  /** An invite or a re-enrolment code: in the first answer only, never stored, never logged. */
  inviteCode?: string | undefined;
  /** A replay of an approve that issued a code: it was shown once and is not repeated. */
  inviteCodeShown?: boolean | undefined;
}

export interface AdminActor {
  subject: string;
  roles: readonly string[];
  /** The staff session id the proxy resolved (T-1490). */
  sessionId?: string | undefined;
}

export type RiskTierName = 'new' | 'standard' | 'trusted';
export type RaiseBlock = 'account_closed' | 'recovery_hold' | 'open_alert' | 'kyc_level';
export interface RiskTierProposalRow {
  id: string;
  /** The member. */
  partyId: string;
  from: RiskTierName;
  to: RiskTierName;
  /** Staff text. */
  reason: string;
  proposedBy: string;
  status: 'pending' | 'awaiting_second_approval' | 'approved' | 'rejected' | 'expired';
  expiresAt: string;
}
export interface RiskTierRecord {
  tier: RiskTierName;
  /** A staff id or `system`; absent while no level was ever set. */
  setBy?: string | undefined;
  /** Staff text. */
  reason?: string | undefined;
  setAt?: string | undefined;
  /** The monthly send limit of each level. */
  limits: Record<RiskTierName, { ILS: Money; USD: Money }>;
  raiseBlockedBy: RaiseBlock[];
  open?: RiskTierProposalRow | undefined;
}
export interface RiskTierInput {
  tier: RiskTierName;
  reason: string;
  key: string;
}

export interface AdminData {
  /** A member's risk level (T-1913, REQ-ADM-007); undefined while the changes are off or there is no such member. */
  getRiskTier(partyId: string, by: AdminActor): Promise<RiskTierRecord | undefined>;
  /** The open proposals, oldest first; undefined while the changes are off. */
  listRiskTierProposals(by: AdminActor): Promise<RiskTierProposalRow[] | undefined>;
  /** One compliance person proposes; a retry with the same key answers the first proposal, whatever became of it. */
  proposeRiskTier(partyId: string, input: RiskTierInput, by: AdminActor, now: Date): Promise<RiskTierProposalRow>;
  /** A different compliance person approves (the level and the limit change) or turns it down with a reason. */
  approveRiskTier(id: string, by: AdminActor, now: Date): Promise<RiskTierProposalRow>;
  rejectRiskTier(id: string, reason: string, by: AdminActor, now: Date): Promise<RiskTierProposalRow>;

  searchCustomers(query: string): Promise<CustomerSummary[]>;
  getCustomer(partyId: string): Promise<CustomerRecord | undefined>;
  /**
   * Compliance or admin ends one assistant grant of one customer, with a reason (T-1876, REQ-AGT-008). A grant already revoked
   * answers its first `revokedAt`; one that is not that customer's is NOT_FOUND; no clear answer is AgentGrantOutcomeUnknownError.
   */
  revokeCustomerGrant(partyId: string, grantId: string, reason: string, key: string, by: AdminActor, now: Date): Promise<{ id: string; revokedAt: string }>;

  /**
   * A page of the calls made under one customer's grant, newest first, 90 days back (T-1879). A grant that is not that
   * customer's is NOT_FOUND; an answer that is not a page of calls is UNAVAILABLE, never an empty page.
   */
  grantActivity(partyId: string, grantId: string, cursor?: string): Promise<GrantCallPage>;

  listReferrals(cursor?: string): Promise<{ items: ReferralRow[]; nextCursor?: string | undefined }>;

  /** The pending queue, newest first (T-1103). Compliance role only; the API answers FORBIDDEN to anyone else and UNAVAILABLE while phase1.qualification is off. */
  listQualifications(cursor?: string): Promise<{ items: QualificationRow[]; nextCursor?: string | undefined }>;
  decideQualification(partyId: string, input: QualificationDecisionInput, by: AdminActor): Promise<{ status: QualificationDecisionStatus; revision: number }>;

  listAlerts(): Promise<Alert[]>;
  decideAlert(id: string, decision: 'cleared' | 'escalated' | 'in_review', by: AdminActor, note: string, now: Date): Promise<Alert>;

  listComplaints(): Promise<Complaint[]>;
  acknowledgeComplaint(id: string, by: AdminActor, now: Date): Promise<Complaint>;
  resolveComplaint(id: string, by: AdminActor, now: Date): Promise<Complaint>;
  /** Logs a complaint (T-1805). Each call makes a new one: the API takes no attempt key. */
  openComplaint(input: NewComplaintInput, by: AdminActor, now: Date): Promise<Complaint>;
  /** Puts a number on the do-not-text list, compliance only; `recorded` is false when it was already there. */
  recordPhoneOptOut(phone: string, by: AdminActor, now: Date): Promise<{ recorded: boolean }>;

  listBindings(): Promise<ProviderBinding[]>;
  listFlags(): Promise<FlagState[]>;
  getFlag(key: string): Promise<FlagState | undefined>;
  /** Signs a gate off, or withdraws its sign-off; the same key with the same words answers the first one (T-2296). */
  signFlagGate(key: string, input: GateSignoffInput, idempotencyKey: string, by: AdminActor, now: Date): Promise<GateSignoff>;
  /** Marks a gate of the seeded data without a sign-off, for tests that need a flag on. No page calls it, and the API has no such operation. */
  tickGate(key: string, gateId: string, ticked: boolean, by: AdminActor, now: Date): Promise<FlagState>;
  /** First admin proposes; second approves; the flip applies on the second approval (two-person rule). */
  proposeFlip(key: string, to: boolean, by: AdminActor, now: Date): Promise<FlagState>;
  approveFlip(key: string, by: AdminActor, now: Date): Promise<FlagState>;
  /** Kill switch: off now, one person, audited. Turning on always goes through the approval path. */
  killSwitch(key: string, by: AdminActor, now: Date): Promise<FlagState>;

  listInstitutions(): Promise<InstitutionRow[]>;
  /** Onboards an institution (T-1800), admins only; the same key with the same details answers the same institution. */
  createInstitution(input: NewInstitutionInput, key: string, by: AdminActor, now: Date): Promise<InstitutionRow>;
  /** `by` decides `recordedByMe` on each deposit. */
  getInstitution(id: string, by: AdminActor): Promise<InstitutionDetail | undefined>;
  /** Zuz admins (T-1801): `staff` applies at once and `finance` or `admin` answers a grant; the same key answers the same grant. */
  assignInstitutionStaff(institutionId: string, input: AddStaffInput, key: string, by: AdminActor, now: Date): Promise<{ staff?: InstitutionStaffRow; grant?: StaffGrantRow }>;
  /** Removing someone already removed succeeds. The only active admin is removed only with `leavesNoAdmin` (T-2155). */
  removeInstitutionStaff(institutionId: string, partyId: string, reason: string, by: AdminActor, now: Date, leavesNoAdmin?: boolean): Promise<void>;
  /** Ends their institution sign-in link and every session of theirs (T-1817); `unlinked` is false when the link had ended before. */
  unlinkInstitutionStaffSso(institutionId: string, partyId: string, reason: string, by: AdminActor, now: Date): Promise<{ unlinked: boolean; sessionsRevoked: number }>;
  /** An admin other than the asker; `applied` is false while the grant still needs another approval. */
  approveStaffGrant(grantId: string, by: AdminActor, now: Date): Promise<{ applied: boolean }>;
  /** Zuz finance records a statement line; it is the first of two approvals (REQ-INS-007). */
  recordDeposit(institutionId: string, input: DepositInput, by: AdminActor, now: Date): Promise<Deposit>;
  /** A different finance member approves (it posts) or rejects (with a reason). */
  decideDeposit(id: string, decision: 'approve' | 'reject', by: AdminActor, reason: string | undefined, now: Date): Promise<Deposit>;

  /** A12 (T-0931): the ops queue, newest first, as filtered; `by` answers "mine". */
  listOpsCases(filter: OpsCaseFilter, by: AdminActor): Promise<OpsCase[]>;
  getOpsCase(id: string): Promise<OpsCase | undefined>;
  /** Ops or finance take a case; it moves to investigating. */
  assignOpsCase(id: string, by: AdminActor, now: Date): Promise<OpsCase>;
  /**
   * Resolved or dismissed with a note, final. A suspense credit resolves only through its deposit (T-0631). `version` is the one the case was
   * read with; a case that has another one now is refused: CONFLICT with field `case_changed` (T-2001).
   */
  decideOpsCase(id: string, decision: 'resolved' | 'dismissed', note: string, version: string, by: AdminActor, now: Date): Promise<OpsCase>;

  /** An institution's KYB record (T-0926); `by` decides whether they proposed the pending high-risk approval. */
  getKyb(institutionId: string, by: AdminActor): Promise<KybView | undefined>;
  /** Compliance adds a person (T-1796); a retry with the same key and body adds no second one. */
  addKybPerson(institutionId: string, input: KybPersonInput, key: string, by: AdminActor, now: Date): Promise<void>;
  /** Compliance records that the bank's identity check of a control person passed (T-2346); a retry with the same key and body records no second one. */
  recordKybIdentityCheck(institutionId: string, input: KybIdentityCheckInput, key: string, by: AdminActor, now: Date): Promise<void>;
  /** Compliance records a check by hand (T-1797): a new row each time. */
  recordKybCheck(institutionId: string, input: KybCheckInput, by: AdminActor, now: Date): Promise<void>;
  /** Compliance starts the provider checks (T-1797); throws `KybChecksOffError` while they are off. */
  runKybChecks(institutionId: string, input: KybRunInput, by: AdminActor, now: Date): Promise<void>;
  /** Compliance disposes of a screening hit once, as a false positive or a true match, with a note. */
  disposeKybCheck(checkId: string, outcome: 'false_positive' | 'true_match', note: string, by: AdminActor, now: Date): Promise<void>;
  /** Compliance decides; a high-risk approval waits for a second compliance member instead. */
  decideKyb(institutionId: string, input: KybDecisionInput, by: AdminActor, now: Date): Promise<'decided' | 'awaiting_second_approval'>;
  /** A different compliance member approves a high-risk approval. */
  approveKybDecision(approvalId: string, by: AdminActor, now: Date): Promise<void>;

  /** An institution's payout accounts, newest first, numbers masked (T-1798). */
  listPayoutAccounts(institutionId: string, by: AdminActor): Promise<PayoutAccountRow[]>;
  /** Compliance records an account; it takes effect when a different compliance member approves it. A retry with the same key records no second one. */
  recordPayoutAccount(institutionId: string, input: PayoutAccountInput, by: AdminActor, now: Date): Promise<PayoutAccountRow>;
  /** A different compliance member approves that record; the recorder is SAME_APPROVER. The answer's status says whether it is still the latest. */
  approvePayoutAccount(accountId: string, by: AdminActor, now: Date): Promise<PayoutAccountRow>;

  /** An institution's credit limit in each currency, and the proposals waiting for a second admin (T-1799). */
  listCreditLimits(institutionId: string, by: AdminActor): Promise<{ limits: CreditLimitRow[]; pending: CreditProposalRow[] }>;
  /** An admin proposes a limit; nothing changes until a different admin approves. A retry with the same key answers the first proposal. */
  proposeCreditLimit(institutionId: string, input: CreditProposalInput, by: AdminActor, now: Date): Promise<CreditProposalRow>;
  /** A different admin approves. The limit applied only when the answer is `approved` and carries it. */
  approveCreditLimit(requestId: string, by: AdminActor, now: Date): Promise<{ status: CreditProposalRow['status']; limit?: CreditLimitRow | undefined }>;

  /** A05 (T-0929): the add-on price rules, newest first. */
  listPriceRules(): Promise<PriceRuleRow[]>;
  /** Zuz finance proposes; the proposer is the first of two approvers and the rule waits inactive. */
  proposePriceRule(input: PriceRuleInput, by: AdminActor, now: Date): Promise<PriceRuleRow>;
  /** A different finance member approves (the rule becomes active) or either rejects it with a reason. */
  decidePriceRule(id: string, decision: 'approve' | 'reject', by: AdminActor, reason: string | undefined, now: Date): Promise<PriceRuleRow>;

  /** A13 (T-0933): every plan version, newest first. */
  listPlanVersions(): Promise<PlanVersionRow[]>;
  /** Zuz finance proposes; the proposer is the first of two approvers and the version is offered to no one yet. */
  proposePlanVersion(input: PlanVersionInput, by: AdminActor, now: Date): Promise<PlanVersionRow>;
  /** A different finance member approves (it is offered from its effective date) or either rejects it with a reason. */
  decidePlanVersion(planCode: string, version: number, decision: 'approve' | 'reject', by: AdminActor, reason: string | undefined, now: Date): Promise<PlanVersionRow>;

  /** A14 (T-1496): the staff list and the open changes. Zuz admins only; anyone else is FORBIDDEN. */
  listTeam(by: AdminActor): Promise<StaffTeam>;
  /** An invite, a role change, a removal, a re-enrolment or a reinstatement; a second admin approves. `key` is the form's attempt key (8 to 128 characters). */
  proposeTeamChange(input: StaffProposal, key: string, by: AdminActor, now: Date): Promise<StaffChangeRow>;
  /** A different admin, who is not the subject, approves (an invite or re-enrolment answers its code once) or rejects with a reason. */
  decideTeamChange(id: string, decision: 'approve' | 'reject', key: string, by: AdminActor, reason: string | undefined, now: Date): Promise<StaffDecision>;
  /** Immediate and single-person: one admin suspends any active account, their own included. */
  suspendStaff(staffId: string, reason: string, key: string, by: AdminActor, now: Date): Promise<StaffMemberRow>;

  /** T-1626: one staff member's audit rows, newest first (at most 200). Admin and compliance only; anyone else is FORBIDDEN. */
  staffAudit(staffId: string, by: AdminActor): Promise<StaffAuditRow[]>;
  /** T-1626: walk the audit chain and report the first break. Admin and compliance only. */
  verifyAudit(by: AdminActor): Promise<AuditVerdict>;
  /** A08 (T-1622): the texts in force and the open proposals in full. Admins only; anyone else is FORBIDDEN. The answer can be about 12 MB: read per request, never kept. */
  listLegalProposals(by: AdminActor): Promise<LegalOverview>;
  /** An admin proposes a new version of a legal text; the proposer is the first of two approvers. */
  proposeLegalDocument(input: LegalProposalInput, by: AdminActor, now: Date): Promise<LegalProposalRow>;
  /** A different admin approves; the version publishes on that approval. The proposer's own approval is a CONFLICT. */
  approveLegalDocument(requestId: string, by: AdminActor, now: Date): Promise<LegalProposalRow>;

  auditLog(): Promise<{ at: string; actor: string; action: string; subject: string; detail?: string | undefined }[]>;
}

/** One audit chain row about a staff member (T-1626). `reason` and `payload` are staff or system text: shown as text. */
export interface StaffAuditRow {
  seq: number;
  at: string;
  actorId: string;
  actorRole: string;
  action: string;
  reason: string;
  payload: Record<string, unknown>;
}
export interface AuditVerdict {
  ok: boolean;
  entries: number;
  brokenAtSeq?: number | undefined;
  reason?: string | undefined;
}

export class AdminDataError extends Error {
  readonly code: 'NOT_FOUND' | 'CONFLICT' | 'FORBIDDEN' | 'GATES_INCOMPLETE' | 'SAME_APPROVER' | 'UNAVAILABLE' | 'INVALID';
  /** The request field an API refusal named (T-1634): a short identifier, or absent. */
  readonly field?: string | undefined;
  constructor(
    code: 'NOT_FOUND' | 'CONFLICT' | 'FORBIDDEN' | 'GATES_INCOMPLETE' | 'SAME_APPROVER' | 'UNAVAILABLE' | 'INVALID',
    message: string,
    field?: string,
  ) {
    super(message);
    this.code = code;
    if (field !== undefined) this.field = field;
    this.name = 'AdminDataError';
  }
}

/** Legal documents (A08, T-1622). Every text is plain text from staff or counsel: shown as text, never as markup. */
export const LEGAL_DOC_KEYS = ['terms', 'privacy', 'cardholder', 'esim', 'insurance', 'p2p', 'funder'] as const;
export type LegalDocKey = (typeof LEGAL_DOC_KEYS)[number];
export interface LegalText {
  en: string;
  he: string;
}
export interface LegalInForce {
  docKey: LegalDocKey;
  version: number;
  title: LegalText;
  effectiveAt: string;
}
export interface LegalProposalRow {
  id: string;
  docKey: LegalDocKey;
  title: LegalText;
  body: LegalText;
  changeSummary?: LegalText | undefined;
  material: boolean;
  effectiveAt: string;
  expiresAt: string;
  status: 'pending' | 'awaiting_second_approval' | 'approved' | 'rejected' | 'expired';
  approvals: number;
  /** The proposer's staff id: what an actor's `subject` is. */
  requestedBy: string;
  /** Present once approved: the version it published. */
  publishedVersion?: number | undefined;
}
export interface LegalOverview {
  inForce: LegalInForce[];
  proposals: LegalProposalRow[];
}
export interface LegalProposalInput {
  docKey: LegalDocKey;
  title: LegalText;
  body: LegalText;
  changeSummary?: LegalText | undefined;
  material: boolean;
  /** An instant, RFC 3339 with Z. */
  effectiveAt: string;
}

/** The provider KYB checks are switched off (T-1797): unavailable, and told apart from an outage. */
export class KybChecksOffError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}

/** A KYB write the API never answered for (T-1797): it may or may not have been recorded. */
export class KybOutcomeUnknownError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}

/** An institution's payout account (T-1798): the number only as the API masks it. */
export interface PayoutAccountRow {
  id: string;
  currency: 'USD' | 'ILS';
  ibanMasked: string;
  holderName: string;
  evidenceRef: string;
  status: 'active' | 'pending' | 'superseded';
  /** A staff id: what an actor's `subject` is. */
  recordedBy: string;
  recordedAt: string;
  approvedBy?: string | undefined;
  approvedAt?: string | undefined;
}
export interface PayoutAccountInput {
  /** The full number: it goes in the request body and nowhere else. */
  iban: string;
  holderName: string;
  evidenceRef: string;
  key: string;
}

/** A payout account write the API never answered for (T-1798): it may or may not have been made. */
export class PayoutOutcomeUnknownError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}

/** An institution's approved credit limit in one currency (T-1799); no `setAt` while none was ever approved. */
export interface CreditLimitRow {
  currency: 'USD' | 'ILS';
  limit: Money;
  setAt?: string | undefined;
}
/** A proposed limit (T-1799). `proposedBy` is a staff id: what an actor's `subject` is. */
export interface CreditProposalRow {
  id: string;
  status: 'pending' | 'awaiting_second_approval' | 'approved' | 'rejected' | 'expired';
  limit: Money;
  reason: string;
  proposedBy: string;
  expiresAt: string;
}
export interface CreditProposalInput {
  limit: Money;
  reason: string;
  key: string;
}

/** A credit limit write the API never answered for (T-1799): it may or may not have been made. */
export class CreditLimitOutcomeUnknownError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}

// A15 Club FX rates (T-1804): a manual USD/ILS rate is proposed by one finance member and approved by another. `mid` is the
// decimal string the API wrote; it is never turned into a floating-point number.
export interface FxRateRow {
  id: string;
  pair: 'USD/ILS';
  version: number;
  mid: string;
  source: 'port' | 'manual';
  status: 'proposed' | 'active' | 'superseded' | 'rejected';
  validFrom?: string | undefined;
  validUntil?: string | undefined;
  proposedBy: string;
  reason?: string | undefined;
  createdAt: string;
}
export interface FxRates {
  /** Absent while no rate is inside its validity. */
  current?: FxRateRow | undefined;
  /** Newest first. */
  items: FxRateRow[];
}
export interface AdminData {
  listFxRates(): Promise<FxRates>;
  proposeFxRate(input: { mid: string; reason: string }, by: AdminActor, now: Date): Promise<FxRateRow>;
  approveFxRate(id: string, by: AdminActor, now: Date): Promise<FxRateRow>;
  rejectFxRate(id: string, reason: string, by: AdminActor, now: Date): Promise<FxRateRow>;
}
/** A rate write the API gave no clear answer to: it may or may not have been recorded. */
export class FxOutcomeUnknownError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}

export interface NewInstitutionInput {
  name: string;
  market: Market;
  reason: string;
}
/** A create the API gave no clear answer to (T-1800): the institution may or may not exist. */
export class InstitutionOutcomeUnknownError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}
/** A staff change the API gave no clear answer to (T-1801): it may or may not have been made. */
export class StaffOutcomeUnknownError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}
/** A complaint or phone opt-out write with no clear answer (T-1805): it may or may not have been recorded. */
export class ComplianceOutcomeUnknownError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}
/** A risk level write the API gave no clear answer to (T-1913): it may or may not have been recorded. */
export class RiskTierOutcomeUnknownError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}
/** The API refused a risk level change and named what stops it. */
export class RiskTierBlockedError extends AdminDataError {
  readonly blockedBy: readonly RaiseBlock[];
  constructor(blockedBy: readonly RaiseBlock[], message: string) {
    super('CONFLICT', message);
    this.blockedBy = blockedBy;
  }
}

// A04 Ledger explorer (T-1809): the finance reads of T-1808.
export interface LedgerPosting {
  accountId: string;
  accountType: string;
  /** As the API sends it: a member, an institution or the club's own id; it may be absent. */
  ownerPartyId?: string | undefined;
  /** Signed minor units: a debit is positive, a credit negative. */
  amount: Money;
}
export interface LedgerJournal {
  id: string;
  kind: string;
  effectiveAt: string;
  createdAt: string;
  transferId?: string | undefined;
  reversesId?: string | undefined;
  reversedById?: string | undefined;
  /** In the order they were written. */
  postings: LedgerPosting[];
}
export interface LedgerFilter {
  by: 'transferId' | 'partyId' | 'accountId';
  id: string;
}
export interface LedgerPage {
  /** Newest posting first, 50 a page. */
  items: LedgerJournal[];
  nextCursor?: string | undefined;
}
/** Zuz finance only; anyone else is FORBIDDEN. A read that gets no answer it can use is UNAVAILABLE. */
export interface AdminData {
  /** An id that names nothing is NOT_FOUND. */
  getLedgerJournal(id: string, by: AdminActor): Promise<LedgerJournal>;
  /** An id that names nothing lists nothing; a cursor of another filter is INVALID. */
  listLedgerJournals(filter: LedgerFilter, cursor: string | undefined, by: AdminActor): Promise<LedgerPage>;
}

// Ledger corrections (T-1810): the finance operations of T-0685 and T-1808. A correction reverses one whole journal by posting a new one.
export type LedgerCorrectionStatus = 'pending' | 'awaiting_second_approval' | 'approved' | 'rejected' | 'expired';
export interface LedgerCorrectionRow {
  id: string;
  journalId: string;
  /** What the proposer typed: shown as text. */
  reason: string;
  /** `approved` with no `reversal` is approved and not posted. */
  status: LedgerCorrectionStatus;
  approvals: number;
  required: number;
  /** The proposer's staff id: what an actor's `subject` is. */
  requestedBy: string;
  expiresAt: string;
  reversal?: { journalId: string; effectiveAt: string } | undefined;
  /** T-1970: a conversion's settlement was reversed and its reserve is still out: the reserve journal, to correct next. */
  reserveToCorrect?: string | undefined;
}
export interface LedgerCorrectionInput {
  journalId: string;
  reason: string;
  /** The form's attempt key: the same key answers the first proposal made with it. */
  key: string;
}
export interface LedgerCorrectionPage {
  /** Newest first, 50 a page. */
  items: LedgerCorrectionRow[];
  nextCursor?: string | undefined;
}
/** A correction write the API gave no clear answer to: it may or may not have been recorded, and the reversal may or may not be posted. */
export class LedgerCorrectionOutcomeUnknownError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}
/**
 * Zuz finance only. A refused write is told apart by `field`: FORBIDDEN `own` (the proposer) or `session`; CONFLICT `decided`, `reversed` or
 * `rate`. A CONFLICT with no field is any other refusal, its message the API's own line: nothing was posted by it, and at an approval only the
 * list says whether the correction is approved.
 */
export interface AdminData {
  listLedgerCorrections(filter: { status?: LedgerCorrectionStatus | undefined; cursor?: string | undefined }, by: AdminActor): Promise<LedgerCorrectionPage>;
  proposeLedgerCorrection(input: LedgerCorrectionInput, by: AdminActor, now: Date): Promise<LedgerCorrectionRow>;
  /** The last approval needed also posts. On an approved correction that is not posted it posts, and counts nobody's approval. */
  approveLedgerCorrection(id: string, by: AdminActor, now: Date): Promise<LedgerCorrectionRow>;
  rejectLedgerCorrection(id: string, reason: string, by: AdminActor, now: Date): Promise<LedgerCorrectionRow>;
}

// Ending a conversion whose reserve a correction returned (T-1970). One finance person asks, two others approve; the last approval ends it.
export interface FxConversionEndRow {
  id: string;
  transferId: string;
  /** Staff text, as is the statement reference: shown as text. */
  reason: string;
  vendorFilled: boolean;
  statementReference: string;
  status: LedgerCorrectionStatus;
  approvals: number;
  required: number;
  requestedBy: string;
  expiresAt: string;
  ended?: { state: 'settled' | 'failed'; at: string } | undefined;
}
export interface FxConversionEndInput {
  transferId: string;
  reason: string;
  vendorFilled: boolean;
  statementReference: string;
  /** The form's attempt key. */
  key: string;
}
/** Zuz finance only. A second decision by one person is SAME_APPROVER; no clear answer to a write is UNAVAILABLE. */
export interface AdminData {
  listFxConversionEnds(transferId: string, by: AdminActor): Promise<FxConversionEndRow[]>;
  proposeFxConversionEnd(input: FxConversionEndInput, by: AdminActor, now: Date): Promise<FxConversionEndRow>;
  approveFxConversionEnd(id: string, by: AdminActor, now: Date): Promise<FxConversionEndRow>;
  rejectFxConversionEnd(id: string, reason: string, by: AdminActor, now: Date): Promise<FxConversionEndRow>;
}

// Outbound webhook deliveries (A16, T-1829, REQ-NOT-002): every institution's messages with the attempts per endpoint, and a replay
// of one message to one endpoint. No payload and no signing secret reaches the console.
export const WEBHOOK_EVENT_TYPES = ['member.onboarded', 'membership.status_changed', 'allowance.run.completed', 'collection.paid', 'payout.status_changed', 'roster.import.completed'] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];
export interface WebhookAttemptRow {
  attemptNumber: number;
  /** `pending`: taken up, with no outcome recorded. */
  status: 'pending' | 'succeeded' | 'failed' | 'exhausted';
  at: string;
  responseStatus?: number | undefined;
  nextRetryAt?: string | undefined;
}
export interface WebhookEndpointRow {
  endpointId: string;
  /** The institution's text: shown as text, never a link. Absent when the endpoint is not on record. */
  url?: string | undefined;
  /** Only an active endpoint takes a replay. */
  active: boolean;
  attempts: WebhookAttemptRow[];
}
export interface WebhookDeliveryRow {
  messageId: string;
  institutionId: string;
  institutionName: string;
  eventType: string;
  sentAt: string;
  endpoints: WebhookEndpointRow[];
}
export interface WebhookDeliveryFilter {
  institutionId?: string | undefined;
  eventType?: WebhookEventType | undefined;
}
export interface WebhookDeliveryPage {
  /** Newest first, 25 a page. */
  items: WebhookDeliveryRow[];
  nextCursor?: string | undefined;
}
/** A replay the API gave no clear answer to: the receiver may or may not have been sent it. */
export class WebhookReplayOutcomeUnknownError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}
/** Zuz admins only. While outbound webhooks are off both calls are UNAVAILABLE with `field` `off`. */
export interface AdminData {
  listWebhookDeliveries(filter: WebhookDeliveryFilter, cursor: string | undefined, by: AdminActor): Promise<WebhookDeliveryPage>;
  /** The same key replays once and answers that attempt. */
  replayWebhookDelivery(messageId: string, endpointId: string, key: string, by: AdminActor): Promise<WebhookAttemptRow>;
}

// Assistant clients (T-1875): the clients of the assistant surface, as staff see them, and block or unblock one. The name and the
// URL are the client's own words: shown as text, never followed.
export type AssistantClientStatus = 'active' | 'blocked';
export interface AssistantClientRow {
  /** The client's metadata URL. */
  clientId: string;
  clientName: string;
  status: AssistantClientStatus;
  blockedReason?: string | undefined;
  activeGrants: number;
  lastUsedAt?: string | undefined;
  /** Tool calls in the last hour, refusals included. */
  calls: number;
  /** Those of the last hour answered 429. */
  rateLimited: number;
}
export interface AssistantClientDecision {
  clientId: string;
  reason: string;
  /** The form's attempt key: the Idempotency-Key. */
  key: string;
}
/** A block or an unblock the API gave no clear answer to: it may or may not have been made. */
export class AssistantClientOutcomeUnknownError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}
/** A grant revoke with no clear answer (T-1876): the grant may or may not have ended. */
export class AgentGrantOutcomeUnknownError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}
export interface AdminData {
  /** Blocked first, then by last use, at most 200. */
  listAssistantClients(status?: AssistantClientStatus): Promise<AssistantClientRow[]>;
  /** Compliance or admin. Ends every grant of the client; a blocked one is answered as it is. */
  blockAssistantClient(input: AssistantClientDecision, by: AdminActor, now: Date): Promise<AssistantClientRow>;
  /** Compliance or admin. Gives no grant back. */
  unblockAssistantClient(input: AssistantClientDecision, by: AdminActor, now: Date): Promise<AssistantClientRow>;
}

// Add-on orders (T-1841): the staff reads of T-1839 and the two-person settlement of T-1840. The member is a party id; an eSIM is
// the last 4 digits of its ICCID. The activation code is sent with a proposal and is never read back.
export type AddonOrderState = 'created' | 'charged' | 'fulfilling' | 'fulfilled' | 'failed' | 'refunded';
export type AddonKind = 'esim' | 'insurance' | 'concierge';
export type AddonOutcome = 'purchased' | 'not_purchased';
export interface AddonOrderRow {
  id: string;
  memberPartyId: string;
  sku: string;
  kind: AddonKind;
  provider: string;
  quantity: number;
  state: AddonOrderState;
  price: Money;
  creditApplied: Money;
  /** Answered to finance only. */
  cost?: Money | undefined;
  iccidLast4?: string | undefined;
  createdAt: string;
  updatedAt: string;
}
/** A proposal that waits for its second finance member. `note` and `vendorOrderId` are answered to ops and finance. */
export interface AddonProposal {
  id: string;
  outcome: AddonOutcome;
  note?: string | undefined;
  vendorOrderId?: string | undefined;
  iccidLast4?: string | undefined;
  /** The proposer's staff id: what an actor's `subject` is. */
  requestedBy: string;
  requestedAt: string;
  expiresAt: string;
}
export interface AddonOrderDetail extends AddonOrderRow {
  /** The market whose API holds the order: what a write names. */
  market: Market;
  events: { from?: AddonOrderState | undefined; to: AddonOrderState; reason?: string | undefined; at: string }[];
  chargeJournalId?: string | undefined;
  refundJournalId?: string | undefined;
  failureCode?: string | undefined;
  attemptedAt?: string | undefined;
  caseId?: string | undefined;
  vendorOrderId?: string | undefined;
  proposal?: AddonProposal | undefined;
}
export interface AddonOrderFilter {
  state?: AddonOrderState | undefined;
  kind?: AddonKind | undefined;
  memberPartyId?: string | undefined;
  market?: Market | undefined;
}
export interface AddonOrderPage {
  /** Newest first, 50 a page. */
  items: AddonOrderRow[];
  nextCursor?: string | undefined;
  market: Market;
  /** The markets this console reads. */
  markets: readonly Market[];
}
export interface AddonDecisionInput {
  orderId: string;
  market: Market;
  /** The form's attempt key: the Idempotency-Key. */
  key: string;
}
export type AddonProposalInput = AddonDecisionInput & { note: string } & ({ outcome: 'not_purchased' } | { outcome: 'purchased'; vendorOrderId: string; iccid: string; lpa: string });
export interface AddonResolutionRow {
  id: string;
  status: LedgerCorrectionStatus;
  outcome: AddonOutcome;
  orderState: AddonOrderState;
}
/** A settlement write with no clear answer: it may or may not have been recorded, and the order may or may not have moved. */
export class AddonResolutionOutcomeUnknownError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}
// A closure refund that is paid by hand (T-2135): the read and the two-person settlement of T-2134. The member is a party id.
export type ClosureRefundOutcome = 'paid' | 'not_paid';
export type ClosureRefundState = 'created' | 'submitted' | 'pending' | 'pending_hold' | 'settled' | 'failed' | 'reversed' | 'cancelled';
/** A proposal that waits for its second finance member. A paid one carries the bank's payment reference and the day. */
export interface ClosureRefundProposal {
  id: string;
  outcome: ClosureRefundOutcome;
  reference?: string | undefined;
  paidOn?: string | undefined;
  /** The proposer's staff id: what an actor's `subject` is. */
  requestedBy: string;
  expiresAt: string;
}
export interface ClosureRefundDetail {
  id: string;
  /** The market whose API holds the refund: what a write names. */
  market: Market;
  partyId: string;
  loadTransferId: string;
  /** In the member's purse. */
  amount: Money;
  /** In the currency the load was paid in: what goes to the member's bank. */
  sourceAmount: Money;
  state: ClosureRefundState;
  waitsByHand: boolean;
  createdAt: string;
  failureCode?: string | undefined;
  proposal?: ClosureRefundProposal | undefined;
}
export interface ClosureRefundDecisionInput {
  refundId: string;
  market: Market;
  /** The form's attempt key: the Idempotency-Key. */
  key: string;
}
export type ClosureRefundProposalInput = ClosureRefundDecisionInput & ({ outcome: 'not_paid' } | { outcome: 'paid'; reference: string; paidOn: string });
export interface ClosureRefundResolutionRow {
  id: string;
  status: LedgerCorrectionStatus;
  outcome: ClosureRefundOutcome;
  refundState: ClosureRefundState;
}
/** A settlement write with no clear answer: it may or may not have been recorded, and the refund may or may not have ended. */
export class ClosureRefundOutcomeUnknownError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}
/**
 * Reads are for any staff member; writes for finance. A refused write is told apart by `field`: FORBIDDEN `own` or `session`; CONFLICT
 * `open`, `payable`, `not_waiting`, `moved`, `key_used`, `decided` or `rate`; INVALID `reference_account`, `reference_shape`,
 * `paid_on_range`, `paid_on_format`, `reason_account` or `reason_length`.
 */
export interface AdminData {
  /** Looked for in every market; undefined when none holds it. */
  getClosureRefund(id: string, by: AdminActor): Promise<ClosureRefundDetail | undefined>;
  proposeClosureRefundResolution(input: ClosureRefundProposalInput, by: AdminActor, now: Date): Promise<ClosureRefundResolutionRow>;
  approveClosureRefundResolution(input: ClosureRefundDecisionInput & { proposalId: string }, by: AdminActor, now: Date): Promise<ClosureRefundResolutionRow>;
  rejectClosureRefundResolution(input: ClosureRefundDecisionInput & { proposalId: string; reason: string }, by: AdminActor, now: Date): Promise<ClosureRefundResolutionRow>;
}

/** A payout held as unconfirmed (T-2165): the bank did not give its outcome, and finance ends it by hand (T-2163, T-2164). */
export type PayoutEndOutcome = 'paid' | 'not_paid';
export type HeldPayoutState = 'cooling_off' | 'awaiting_second_approval' | 'submitted' | 'processing' | 'settled' | 'failed' | 'reversed' | 'rejected' | 'cancelled';
/** A proposal that waits for its second finance member. A paid one carries the bank's payment reference and the day. */
export interface PayoutEndProposal {
  id: string;
  outcome: PayoutEndOutcome;
  reference?: string | undefined;
  paidOn?: string | undefined;
  /** The proposer's staff id: what an actor's `subject` is. */
  requestedBy: string;
  expiresAt: string;
}
export interface HeldPayout {
  id: string;
  /** The market whose API holds the payout: what a write names. */
  market: Market;
  payerKind: 'member' | 'institution';
  amount: Money;
  ibanLast4?: string | undefined;
  state: HeldPayoutState;
  createdAt: string;
  heldAt: string;
  /** The key the payout was sent under: what the bank is asked by. */
  payoutKey: string;
  bankReference?: string | undefined;
  proposal?: PayoutEndProposal | undefined;
}
/** One market's held payouts, oldest first; `unread` when its API did not answer, which says nothing about what it holds. */
export interface HeldPayoutMarket {
  market: Market;
  items: HeldPayout[];
  nextCursor?: string | undefined;
  unread?: boolean | undefined;
}
export interface PayoutEndDecisionInput {
  payoutId: string;
  market: Market;
  /** The form's attempt key: the Idempotency-Key. */
  key: string;
}
export type PayoutEndProposalInput = PayoutEndDecisionInput & ({ outcome: 'not_paid' } | { outcome: 'paid'; reference: string; paidOn: string });
export interface PayoutEndRow {
  id: string;
  status: LedgerCorrectionStatus;
  outcome: PayoutEndOutcome;
  payoutState: HeldPayoutState;
}
/** A decision write with no clear answer: it may or may not have been recorded, and the payout may or may not have ended. */
export class PayoutEndOutcomeUnknownError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}
/**
 * Reads are for admin, finance and ops; writes for finance. A refused write is told apart by `field`: FORBIDDEN `own` or `session`; CONFLICT
 * `open`, `key_used`, `not_waiting`, `not_held`, `going_back`, `closed`, `not_returnable`, `decided` or `rate`; INVALID
 * `reference_account`, `reference_shape`, `paid_on_range`, `paid_on_format`, `reason_account` or `reason_length`.
 */
export interface AdminData {
  /** Every configured market's first page, or with `market` that one, from `cursor` on. */
  listHeldPayouts(query: { market?: Market | undefined; cursor?: string | undefined }, by: AdminActor): Promise<{ markets: HeldPayoutMarket[] }>;
  proposePayoutEnd(input: PayoutEndProposalInput, by: AdminActor, now: Date): Promise<PayoutEndRow>;
  approvePayoutEnd(input: PayoutEndDecisionInput & { proposalId: string }, by: AdminActor, now: Date): Promise<PayoutEndRow>;
  rejectPayoutEnd(input: PayoutEndDecisionInput & { proposalId: string; reason: string }, by: AdminActor, now: Date): Promise<PayoutEndRow>;
}

/** A per-diem load that waits for finance, and the two-person end of it (T-2381, T-2382, T-2392). */
export type TopUpEndOutcome = 'topup_paid' | 'paid_by_hand' | 'payer_repaid';
export type LoadState = 'created' | 'submitted' | 'pending' | 'pending_hold' | 'settled' | 'failed' | 'reversed' | 'cancelled';
/** A proposal that waits for its second finance member. `attempt` is the number of the attempt it was made on. */
export interface TopUpEndProposal {
  id: string;
  outcome: TopUpEndOutcome;
  reference?: string | undefined;
  paidOn?: string | undefined;
  attempt?: number | undefined;
  /** The proposer's staff id: what an actor's `subject` is. */
  requestedBy: string;
  expiresAt: string;
}
export interface TopUpEndLoad {
  id: string;
  /** The market whose API holds the load: what a write names. */
  market: Market;
  amount: Money;
  createdAt: string;
  /** What the top-up was to send. */
  topUp?: Money | undefined;
  /** The last attempt. `state` is absent when it has no transfer; `memo` is what the bank is asked by. */
  attempt?: { number: number; state?: LoadState | undefined; memo: string } | undefined;
  returned: boolean;
  /** Text of the payment provider: shown as plain text. */
  returnCode?: string | undefined;
  onlyBankCanEnd: boolean;
  endableFrom?: string | undefined;
  proposal?: TopUpEndProposal | undefined;
}
/** One market's loads, oldest first; `unread` when its API did not answer, which says nothing about what it holds. */
export interface TopUpEndMarket {
  market: Market;
  items: TopUpEndLoad[];
  nextCursor?: string | undefined;
  unread?: boolean | undefined;
}
export interface TopUpEndDecisionInput {
  loadId: string;
  market: Market;
  /** The form's attempt key: the Idempotency-Key. */
  key: string;
}
/** `payer_repaid` may leave the reference and the day out for a load whose payment came back. */
export type TopUpEndProposalInput = TopUpEndDecisionInput & ({ outcome: 'topup_paid' | 'paid_by_hand'; reference: string; paidOn: string } | { outcome: 'payer_repaid'; reference?: string; paidOn?: string });
export interface TopUpEndRow {
  id: string;
  status: LedgerCorrectionStatus;
  outcome: TopUpEndOutcome;
  loadState: LoadState;
}
/** A decision write with no clear answer: it may or may not have been recorded, and the load may or may not have ended. */
export class TopUpEndOutcomeUnknownError extends AdminDataError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
  }
}
/**
 * Reads are for admin, finance and ops; writes for finance. A refused write is told apart by `field`: FORBIDDEN `own` or `session`; CONFLICT
 * the API's `reason`, `decided` or `rate`; INVALID `reference_account`, `reference_shape`, `paid_on_range`, `paid_on_format`, `repayment`,
 * `reason_account` or `reason_length`.
 */
export interface AdminData {
  /** Every configured market's first page, or with `market` that one, from `cursor` on. */
  listTopUpEnds(query: { market?: Market | undefined; cursor?: string | undefined }, by: AdminActor): Promise<{ markets: TopUpEndMarket[] }>;
  proposeTopUpEnd(input: TopUpEndProposalInput, by: AdminActor, now: Date): Promise<TopUpEndRow>;
  approveTopUpEnd(input: TopUpEndDecisionInput & { proposalId: string }, by: AdminActor, now: Date): Promise<TopUpEndRow>;
  rejectTopUpEnd(input: TopUpEndDecisionInput & { proposalId: string; reason: string }, by: AdminActor, now: Date): Promise<TopUpEndRow>;
}

/**
 * Reads are for support, ops and finance; writes for finance. A refused write is told apart by `field`: FORBIDDEN `own` or `session`;
 * CONFLICT `open`, `vendor_id_used`, `iccid_used`, `not_unknown`, `key_used`, `decided` or `rate`.
 */
export interface AdminData {
  listAddonOrders(filter: AddonOrderFilter, cursor: string | undefined, by: AdminActor): Promise<AddonOrderPage>;
  /** Looked for in every market; undefined when none holds it. */
  getAddonOrder(id: string, by: AdminActor): Promise<AddonOrderDetail | undefined>;
  proposeAddonResolution(input: AddonProposalInput, by: AdminActor, now: Date): Promise<AddonResolutionRow>;
  approveAddonResolution(input: AddonDecisionInput & { proposalId: string }, by: AdminActor, now: Date): Promise<AddonResolutionRow>;
  rejectAddonResolution(input: AddonDecisionInput & { proposalId: string; reason: string }, by: AdminActor, now: Date): Promise<AddonResolutionRow>;
}
