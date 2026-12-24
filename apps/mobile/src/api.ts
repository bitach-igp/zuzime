// Narrow API surfaces per screen, bound to the typed SDK client in `sdkApi()`. View models depend
// on these interfaces only, so tests inject fakes and no screen touches `fetch` or vendor code.
import { createContext, useContext } from 'react';
import { ERROR_CODES, money, type Money } from '@zuz/domain';
import { ApiError, type ApiProblem, type Client, type Schemas } from '@zuz/sdk';
import type { EsimUsage } from '@zuz/ports';
import type { Locale } from './i18n.ts';
import type { PushRegistrar } from './push.ts';
import type { Session } from './session.ts';
import type { SignOutCall } from './sign-out.ts';

export type OtpStart = Schemas['OtpStart'];
export type OtpVerify = Schemas['OtpVerify'];
export type PasskeyRegisterResult = Schemas['PasskeyRegisterResult'];
export type PasskeyAuthenticateResult = Schemas['PasskeyAuthenticateResult'];
export type CatalogueItem = Schemas['CatalogueItem'];
export type AddonOrder = Schemas['AddonOrder'];
export type AddonOrderDetail = Schemas['AddonOrderDetail'];
export type AddonOrderPage = Schemas['AddonOrderPage'];
export type AgentGrant = Schemas['AgentGrant'];
export type AgentActivity = Schemas['AgentActivityItem'];
export type AgentConsent = Schemas['AgentConsent'];
export type Capabilities = Schemas['Capabilities'];
export type Card = Schemas['Card'];
export type CardControlsPatch = Schemas['CardControlsPatch'];
export type FunderCard = Schemas['FunderCard'];
export type ShipTo = Schemas['ShipTo'];
export type ProvisioningPayload = Schemas['ProvisioningPayload'];
export type KycStatus = Schemas['KycStatus'];
export type KycSessionStarted = Schemas['KycSessionStarted'];
export type Account = Schemas['Account'];
export type Transfer = Schemas['Transfer'];
export type TransferPreview = Schemas['TransferPreview'];
export type Preferences = Schemas['Preferences'];
export type NotificationPreferences = Schemas['NotificationPreferences'];
/** A field left out keeps its stored value; `language` null clears the choice (T-1844). */
export type NotificationPreferencesPatch = Partial<Pick<NotificationPreferences, 'language' | 'optOut' | 'timeZone'> & { quietHours: NonNullable<NotificationPreferences['quietHours']> }>;
export type DisplayName = Schemas['DisplayName'];
export type FundingDetails = Schemas['FundingDetails'];
/** What the form sends: the owner contact. `inviteEmail` is the API's other shape and the app never sends it (T-1759). */
export interface FundingDetailsInput {
  firstName: string;
  lastName: string;
  email: string;
  dateOfBirth?: string;
}
export type ResolvedRecipient = Schemas['ResolvedRecipient'];
export type Closure = Schemas['Closure'];
export type ServiceStatus = Schemas['ServiceStatus'];
export type CapabilityState = Schemas['CapabilityState'];
export type ReceiveCurrency = Preferences['receiveCurrency'];
export type Theme = Preferences['theme'];
export type PaymentRequest = Schemas['PaymentRequest'];
export type PaidPaymentRequest = Schemas['PaidPaymentRequest'];
export type Split = Schemas['Split'];
export type MoneyWire = Schemas['Money'];
export type Transaction = Schemas['Transaction'];
export type SentTransferPage = Schemas['SentTransferPage'];
export type TransactionPage = Schemas['TransactionPage'];
export type FxQuote = Schemas['FxQuote'];
export type Load = Schemas['Load'];
export type AutoReloadRule = Schemas['AutoReloadRule'];
export type MemberIntent = Schemas['MemberIntent'];
export type ApprovedIntent = Schemas['ApprovedIntent'];
export type AutoReloadRuleRequest = Schemas['AutoReloadRuleRequest'];
export type FxConversion = Schemas['FxConversion'];
export type LegalDocument = Schemas['LegalDocument'];
export type PendingLegalDocument = Schemas['PendingLegalDocument'];
export type ConsentRecord = Schemas['ConsentRecord'];
export type MyConsents = Schemas['MyConsents'];
export type LegalDocKey = Schemas['LegalDocKey'];
export type RecipientProfile = Schemas['RecipientProfile'];
export type RecipientCategory = Schemas['RecipientCategory'];
/** T-1184: what the sender states about the recipient; the name, basis and organization are sent only while `phase1.sendWizard` and `phase1.recipientContext` are both on. */
export type RecipientContext = Schemas['RecipientContext'];
export type QualificationBasis = NonNullable<RecipientContext['qualificationBasis']>;
/** T-1186: one entry of `GET /p2p/organizations`. The name is ours, not untrusted text. */
export interface SendOrganization {
  id: string;
  name: string;
}
/** T-1392: the caller's own last five wizard values for one recipient (`GET /p2p/recipients/{partyId}/last-context`). Every field is optional and untrusted until the app re-checks it. */
export type LastRecipientContext = Schemas['LastRecipientContext'];
/** What `lastRecipientContext` answers: the party id it was asked for (so a late answer is told apart), and the values, absent when there is nothing to prefill. */
export interface LastRecipientAnswer {
  partyId: string;
  context?: LastRecipientContext | undefined;
}
export type MyReferral = Schemas['MyReferral'];
export type MyQualification = Schemas['MyQualification'];
export type OtpPurpose = 'register' | 'recovery';
export type PayoutRequest = Schemas['PayoutRequest'];
export type Payout = Schemas['Payout'];
export type MemberPayout = Schemas['MemberPayout'];
/** T-1775 (REQ-PO-001): send shekels to an Israeli bank account; a key and a passkey step-up. */
export interface PayoutsApi {
  create(input: PayoutRequest, idempotencyKey: string): Promise<Payout>;
  /** T-1776: the member's own payouts, newest first. */
  list(cursor?: string): Promise<{ items: readonly MemberPayout[]; nextCursor?: string }>;
  get(id: string): Promise<MemberPayout>;
  cancel(id: string, idempotencyKey: string): Promise<Payout>;
}

/** The legal documents and the member's consents (T-0061, read by T-0062). `documents` is public; the other two need a signed-in member. */
export interface LegalApi {
  documents(): Promise<{ items: readonly LegalDocument[] }>;
  mine(): Promise<MyConsents>;
  /** One call for every document shown; the server records each version in force, and the same one again is a no-op. */
  record(input: { documents: readonly { docKey: LegalDocKey; version: number }[]; locale: Locale }): Promise<{ accepted: readonly ConsentRecord[] }>;
}

/** Who the member is to Israel (T-1101, screens T-1102). Behind `phase1.recipientProfile`: off answers FEATURE_OFF (404) to both. Free text is the member's own, untrusted: shown as text only. */
export interface RecipientProfileApi {
  get(): Promise<RecipientProfile>;
  /** Partial: a field left out keeps its value; null clears `program` or `israelConnection`. */
  set(patch: { category?: RecipientCategory; program?: string | null; israelConnection?: string | null }): Promise<RecipientProfile>;
}

/**
 * The member's referral code (T-1110, bound by T-1137, `growth.referral`). Attribution only: nothing here pays or promises anything. Every call
 * answers FEATURE_OFF (404) while the flag is off, which the app treats as hidden. `mine` makes nothing (a probe is safe); `create` returns the
 * same active code every time and makes the first on first use; `rotate` revokes the active code and answers the new one, at most once per
 * 24 hours (LIMIT_EXCEEDED 422) and 409 when there is no active code. None of them sends an Idempotency-Key.
 */
export interface ReferralApi {
  mine(): Promise<MyReferral>;
  create(): Promise<MyReferral>;
  rotate(): Promise<MyReferral>;
}

/** The member's own qualification standing (T-1756, `phase1.qualification`): off answers FEATURE_OFF (404) to both. Asking takes no Idempotency-Key: repeating it changes nothing. */
export interface QualificationApi {
  mine(): Promise<MyQualification>;
  request(): Promise<MyQualification>;
}

export interface AuthApi {
  startOtp(input: { phone: string; locale: Locale }): Promise<OtpStart>;
  verifyOtp(input: { otpId: string; code: string; purpose: OtpPurpose }): Promise<OtpVerify>;
  /** Two-step: no `response` returns options; with it, the credential and tokens. The binding adds this install's device id. */
  registerPasskey(input: { deviceName?: string; purpose: OtpPurpose; response?: unknown; referralCode?: string }): Promise<PasskeyRegisterResult>;
  authenticatePasskey(input: { response?: unknown }): Promise<PasskeyAuthenticateResult>;
}

export type SocialProvider = Schemas['SocialProvider'];
/** T-1919 (REQ-AUTH-004): a browser sign-in with Apple or Google. `BrowserSignIn` makes the challenge and the verifier; the binding adds this install's device id. */
export interface SocialApi {
  /** Both providers, or none while the feature is off. */
  providers(): Promise<{ providers: readonly SocialProvider[] }>;
  start(input: { provider: SocialProvider; challenge: string }): Promise<Schemas['SocialSignInStart']>;
  /** The code is good once. `NOT_FOUND`: the person signed in, and no member is linked to that account. */
  exchange(input: { code: string; verifier: string }): Promise<Schemas['SocialSignInSession']>;
}

export type SignInMethods = Schemas['SignInMethods'];
/** T-1920 (REQ-AUTH-013): Apple and Google as ways into the signed-in member's account. */
export interface SignInMethodsApi {
  /** FEATURE_OFF 404 while the feature is off, except to a member who still has a link: then `canLink` is false. */
  list(): Promise<SignInMethods>;
  /** Takes a passkey step-up. The provider's address, for this member, session and device. */
  start(input: { provider: SocialProvider; challenge: string }): Promise<Schemas['SocialSignInStart']>;
  /** Makes the link: no step-up, and the code is good once. */
  complete(input: { code: string; verifier: string }): Promise<SignInMethods>;
  /** Takes a passkey step-up. A provider that is not linked is a success too. */
  remove(provider: SocialProvider): Promise<void>;
}

export type MemberPasskey = Schemas['MemberPasskey'];
export type MemberDevice = Schemas['MemberDevice'];
/** A passkey being added (T-1747): what the platform makes it from, and the call that stores what it made. */
export interface PasskeyEnrolment {
  options: unknown;
  /** Resolves once the server says the passkey is stored. */
  store(response: unknown): Promise<void>;
}
/** T-1746 (REQ-AUTH-006, REQ-AUTH-007): the signed-in member's own passkeys and signed-in devices. */
export interface PasskeysAndDevicesApi {
  /** Newest first. */
  passkeys(): Promise<{ items: readonly MemberPasskey[] }>;
  /** Takes a passkey step-up. By the `credentialIdHint` of the list; a 409 keeps the last one, and one whose hint another shares. */
  removePasskey(hint: string): Promise<void>;
  /** The last seen first. */
  devices(): Promise<{ items: readonly MemberDevice[] }>;
  /** Takes a passkey step-up. `deviceId` is the list's own, as given: the client encodes it as one path segment. A 409 keeps the device that asks. */
  removeDevice(deviceId: string): Promise<void>;
  /** T-1747: takes one passkey step-up, for this request and for `store`. Both go with a token of `partyId`, or are not sent at all. */
  startPasskey(partyId: string, deviceName?: string): Promise<PasskeyEnrolment>;
}

export interface ClubApi {
  listCatalogue(): Promise<{ items: readonly CatalogueItem[] }>;
  createAddonOrder(input: { sku: string }, idempotencyKey: string): Promise<AddonOrder>;
  /** The member's own orders, newest first, a page at a time (T-1836). */
  listAddonOrders(query?: { kind?: AddonOrderDetail['kind']; cursor?: string }, signal?: AbortSignal): Promise<AddonOrderPage>;
  getAddonOrder(id: string, signal?: AbortSignal): Promise<AddonOrderDetail>;
  getCapabilities(signal?: AbortSignal): Promise<Capabilities>;
}

/** Usage has no public endpoint yet (T-0710 exposes it through the gateway); the port's shape is reused. */
export interface EsimUsageApi {
  getUsage(iccid: string): Promise<EsimUsage>;
}

/** "Connect an assistant" (T-1017, ADR-009): the consent screen's three calls. Approve takes the passkey step-up. */
export interface AgentApi {
  consent(id: string): Promise<AgentConsent>;
  approveConsent(id: string, scopes: readonly string[]): Promise<{ redirect: string }>;
  denyConsent(id: string): Promise<{ redirect: string }>;
}

export interface GrantsApi {
  listAgentGrants(): Promise<{ items: readonly AgentGrant[] }>;
  revokeAgentGrant(id: string): Promise<void>;
  /** What the assistant did under one grant, newest first, 90 days back (T-1877). */
  activity(id: string, cursor?: string): Promise<{ items: readonly AgentActivity[]; nextCursor?: string }>;
}

export type HelpCase = Schemas['HelpCase'];
export type HelpCaseKind = Schemas['HelpCaseKind'];
export type HelpCaseThread = Schemas['HelpCaseThread'];
export type HelpMessage = Schemas['HelpMessage'];
/** T-1859 (REQ-MKT-001): the member's own help cases. The two writes need `concierge.partner` (FEATURE_OFF) and a key; reads stay with it off. */
export interface HelpApi {
  list(cursor?: string, signal?: AbortSignal): Promise<{ items: readonly HelpCase[]; nextCursor?: string }>;
  open(input: { kind: HelpCaseKind; message: string }, idempotencyKey: string, signal?: AbortSignal): Promise<HelpCase>;
  get(id: string, signal?: AbortSignal): Promise<HelpCaseThread>;
  reply(id: string, message: string, idempotencyKey: string, signal?: AbortSignal): Promise<HelpMessage>;
}

/** M06 identity verification (T-0408): start a T2 session and poll where it stands. */
export interface KycApi {
  status(): Promise<KycStatus>;
  start(tier: 'T1' | 'T2', idempotencyKey: string): Promise<KycSessionStarted>;
}

/** M20–M24 card screens (T-0408). Status, controls and tokens only; the details token opens the processor's component. */
export interface CardsApi {
  listCards(): Promise<{ items: readonly Card[] }>;
  getCard(id: string): Promise<Card>;
  setStatus(id: string, status: 'frozen' | 'active' | 'closed', idempotencyKey: string, reason?: 'lost' | 'stolen' | 'damaged' | 'other'): Promise<Card>;
  updateControls(id: string, patch: CardControlsPatch, idempotencyKey: string): Promise<Card>;
  orderPhysical(shipTo: ShipTo, idempotencyKey: string): Promise<Card>;
  /** T-1777: a new virtual card in place of the one closed last. The same key answers the same card. */
  replaceVirtual(idempotencyKey: string): Promise<Card>;
  activate(id: string, last4: string, idempotencyKey: string): Promise<Card>;
  detailsToken(id: string): Promise<{ token: string; expiresAt: string }>;
  startProvisioning(id: string, wallet: 'apple' | 'google', deviceId: string, clientData: Record<string, string>, idempotencyKey: string): Promise<ProvisioningPayload>;
}

/** The changes P09 makes: the same two calls as the owner's, answered to a funder in the narrow shape (T-1976). */
export interface FunderCardChangesApi {
  setStatus(id: string, status: 'frozen' | 'active', idempotencyKey: string): Promise<FunderCard>;
  updateControls(id: string, patch: CardControlsPatch, idempotencyKey: string): Promise<FunderCard>;
}

/** P09 (T-1973): the funder's own read of a paid-for member's card; `getCard` is the owner's alone. */
export interface FunderCardsApi {
  funderControls(id: string): Promise<FunderCard>;
}

/** M12–M19 pay screens (T-0508): purses, sends, requests and splits over the P2P contract (T-0505..T-0507). */
export interface PayApi {
  listAccounts(): Promise<{ items: readonly Account[] }>;
  /** T-1186 (`GET /p2p/organizations`): the organizations a wizard send may name, in configured order, possibly none. Answers FEATURE_OFF (404) unless both wizard flags are on. A read: no key, no step-up. */
  organizations(): Promise<{ items: readonly SendOrganization[] }>;
  /** T-1392 (`GET /p2p/recipients/{partyId}/last-context`): the sender's own last values for this recipient, for the wizard to offer again. A read; `{}` or a 404 (FEATURE_OFF) means nothing to prefill. Optional on the type so a fake that never prefills need not name it; the app's client always has it. */
  lastRecipientContext?(partyId: string): Promise<LastRecipientAnswer>;
  /** Who a payment would go to (T-0530): their id, the name they set ("Avi E."), whether they can receive. Moves nothing. */
  resolveRecipient(input: { phone: string } | { memberId: string }): Promise<ResolvedRecipient>;
  /** `recipientContext` (T-1105): who the sender says the recipient is. Sent only while `phase1.recipientContext` is on; with it off the API ignores it. T-1186: with both wizard flags on it carries all five fields (`recipientName`, `category`, `israelConnection`, `qualificationBasis`, `organizationId`) in the one send. */
  send(input: { toPartyId: string; amount: MoneyWire; note?: string; recipientContext?: RecipientContext }, idempotencyKey: string): Promise<Transfer>;
  /** What a send would land as in the recipient's purse, priced as the send prices it (T-0518). Moves nothing. */
  preview(input: { toPartyId: string; amount: MoneyWire }): Promise<TransferPreview>;
  cancelTransfer(id: string, idempotencyKey: string): Promise<Transfer>;
  listRequests(): Promise<{ items: readonly PaymentRequest[] }>;
  createRequest(input: { payerPartyId: string; amount: MoneyWire; note?: string }, idempotencyKey: string): Promise<PaymentRequest>;
  createSplit(input: { total: MoneyWire; participants: string[]; note?: string }, idempotencyKey: string): Promise<Split>;
  payRequest(id: string, idempotencyKey: string): Promise<PaidPaymentRequest>;
  declineRequest(id: string, idempotencyKey: string): Promise<PaymentRequest>;
  /** T-1750: the requester withdraws their own open request. */
  cancelRequest(id: string, idempotencyKey: string): Promise<PaymentRequest>;
}

/** T-2047 (`GET /transfers`): the member's own purse sends of the last 24 hours, newest first, in any state. A read: no key, no step-up. */
export interface OwnSendsApi {
  listSends(cursor?: string): Promise<SentTransferPage>;
}

/** The public status of each money capability and the incident while one is switched off (T-0911). */
export interface StatusApi {
  get(): Promise<ServiceStatus>;
}

/** The name others see when they pay the member or are paid by them (T-0531): "Avi E.". Only the first name and last initial are kept. */
export interface DisplayNameApi {
  get(): Promise<DisplayName>;
  set(firstName: string, lastName?: string): Promise<DisplayName>;
}

/** The member's own contact details for the account that receives added money (T-0738). Personal data: no step-up, no key. */
export interface FundingDetailsApi {
  get(): Promise<FundingDetails>;
  set(details: FundingDetailsInput): Promise<FundingDetails>;
}

/** M33 receiving currency (T-0514): which purse money sent to the member lands in. */
export interface PreferencesApi {
  get(): Promise<Preferences>;
  /** One PATCH carrying the fields to change (T-1020): a field left out keeps its stored value. */
  set(patch: { receiveCurrency?: ReceiveCurrency; theme?: Theme }): Promise<Preferences>;
}

/** The member's own notification choices (T-1844, REQ-NOT-001). */
export interface NotificationPreferencesApi {
  get(signal?: AbortSignal): Promise<NotificationPreferences>;
  set(patch: NotificationPreferencesPatch, signal?: AbortSignal): Promise<NotificationPreferences>;
}

/** M08–M10 home, balance and transaction detail (T-0511): purses, the transaction history per purse, identity and card status. */
export interface WalletApi {
  listAccounts(): Promise<{ items: readonly Account[] }>;
  listTransactions(accountId: string, cursor?: string): Promise<TransactionPage>;
}

/** What `closeKey` learned: the conversion under the key, one still being processed, or none now or ever. */
export type ClosedFxKey = { closed: true } | { closed: false; conversion?: FxConversion };

/** T-1962 (REQ-FX-001): settling the key of a conversion that got no answer. */
export interface FxCloseApi {
  /**
   * One POST under exactly this key, no body, no step-up, with a token of `partyId` and no other. It resolves only with a well-formed
   * answer while that member stayed signed in; anything else throws, and the key stays open.
   */
  closeKey(key: string, partyId: string): Promise<ClosedFxKey>;
}

/** A conversion with what a screen says of it: an id, a status and both amounts. */
export function isConversion(v: unknown): v is FxConversion {
  const c = v as { conversionId?: unknown; status?: unknown; from?: { minor?: unknown; currency?: unknown }; total?: { minor?: unknown; currency?: unknown } } | null | undefined;
  const amount = (m: { minor?: unknown; currency?: unknown } | undefined) => typeof m?.minor === 'string' && /^\d+$/.test(m.minor) && typeof m.currency === 'string';
  return typeof c?.conversionId === 'string' && c.conversionId !== '' && typeof c.status === 'string' && c.status !== '' && amount(c.from) && amount(c.total);
}

/** One of the caller's conversions as the server lists it (T-1966). */
export interface FxListItem {
  id: string;
  createdAt: string;
  from: MoneyWire;
  state: 'processing' | 'converted' | 'not_converted';
  /** The server's word that the amount is reserved, neither returned nor paid out. */
  setAside: boolean;
  total?: MoneyWire;
}

/** T-1966 (REQ-FX-001/002): the recent and in-flight conversions, unfinished first. */
export interface FxListApi {
  /** Throws on an answer it cannot read: a list that failed is never an empty one. */
  conversions(): Promise<readonly FxListItem[]>;
}

function isFxListItem(v: unknown): v is FxListItem {
  const c = v as Partial<Record<keyof FxListItem, unknown>> | null | undefined;
  const amount = (m: unknown) => {
    const a = m as { minor?: unknown; currency?: unknown } | null | undefined;
    return typeof a?.minor === 'string' && /^\d+$/.test(a.minor) && (a.currency === 'USD' || a.currency === 'ILS');
  };
  return (
    typeof c?.id === 'string' &&
    c.id !== '' &&
    typeof c.createdAt === 'string' &&
    !Number.isNaN(Date.parse(c.createdAt)) &&
    (c.state === 'processing' || c.state === 'converted' || c.state === 'not_converted') &&
    typeof c.setAside === 'boolean' &&
    amount(c.from) &&
    (c.total === undefined || amount(c.total))
  );
}

/** M11 convert (T-0509): a 30 s quote and the conversion at it. */
export interface FxApi {
  quote(input: { from: MoneyWire; to: 'USD' | 'ILS' }, idempotencyKey: string): Promise<FxQuote>;
  convert(quoteId: string, idempotencyKey: string): Promise<FxConversion>;
}

/** Someone the signed-in person may load money for (T-0524). */
export interface FundMember {
  partyId: string;
  /** The signed-in member's own purses. */
  self: boolean;
  name?: string | undefined;
}

/** P07 add money (T-0524): a one-time load into a member's purse. */
/** The body of `POST /loads`; also what is kept while a payment is pending (T-1769). */
export interface LoadRequest {
  memberPartyId: string;
  amount: MoneyWire;
  method: 'card' | 'apple_pay' | 'google_pay' | 'ach' | 'hosted';
  purseCurrency: 'USD' | 'ILS';
  consent?: boolean;
  /** The member's own enrolment the payment goes to, only with `hosted` (T-1780). */
  enrolmentId?: string;
}

export interface FundApi {
  members(): Promise<readonly FundMember[]>;
  createLoad(input: LoadRequest, idempotencyKey: string): Promise<Load>;
}

/** M35 (T-1012): what an assistant proposed, read, approved under a passkey, or declined (T-1011's API). */
export interface ProposalsApi {
  list(state?: MemberIntent['status']): Promise<{ items: readonly MemberIntent[] }>;
  get(id: string): Promise<MemberIntent>;
  /** A load proposal names no funding method, so its approval carries one. */
  approve(id: string, idempotencyKey: string, funding?: { method: 'card' | 'apple_pay' | 'google_pay' | 'ach' }): Promise<ApprovedIntent>;
  decline(id: string, idempotencyKey: string): Promise<MemberIntent>;
}

/** A payment method saved at the funding vendor; the app holds only its id and a label, never card data. */
export interface SavedPaymentMethod {
  id: string;
  label: string;
}

/** P07 auto-reload (T-0525): the rule on one purse. */
export interface AutoReloadApi {
  /** NOT_FOUND when the member has set none. */
  get(accountId: string): Promise<AutoReloadRule>;
  set(accountId: string, rule: AutoReloadRuleRequest, idempotencyKey: string): Promise<AutoReloadRule>;
  /** Saved methods the rule may charge. Listing them is P08's; until then the shell supplies them. */
  paymentMethods(): Promise<readonly SavedPaymentMethod[]>;
}

/** M34 close account (T-0526): where closing stands, and the close itself (step-up, once per attempt key). */
export interface ClosureApi {
  get(): Promise<Closure>;
  close(idempotencyKey: string): Promise<Closure>;
}

export type InvitePreview = Schemas['InvitePreview'];
export type InviteStatus = InvitePreview['status'];

export type OfferedPlan = Schemas['OfferedPlan'];
export type FunderInvite = Schemas['FunderInvite'];
export type FunderInvitePreview = Schemas['FunderInvitePreview'];
export type Household = Schemas['Household'];
export type MemberActivity = Schemas['HouseholdMemberActivity'];

/** Funder mode (P01–P04, T-0308): the plans on offer, the card saved with the billing vendor, and invites. */
export interface FunderApi {
  plans(market: 'IL' | 'US'): Promise<{ items: readonly OfferedPlan[] }>;
  /** The billing vendor's sheet for saving a card; the card never reaches the app or the API. */
  setupSheet(): Promise<{ clientSecret: string; wallets: { applePay: boolean; googlePay: boolean } }>;
  invite(input: { memberName: string; phone?: string; email?: string; planCode: string }, idempotencyKey: string): Promise<FunderInvite>;
  invites(): Promise<{ items: readonly FunderInvite[] }>;
  resend(id: string): Promise<FunderInvite>;
  cancel(id: string): Promise<FunderInvite>;
  /** P05 (T-0535): the signed-in funder's own household; FEATURE_OFF while the wallet is off. */
  household(): Promise<Household>;
  /** P06 (T-0538): one member the signed-in funder pays for. */
  member(partyId: string): Promise<MemberActivity>;
  /** M04 for a funder's invite (T-0309): read and accepted signed in. */
  joinPreview(token: string): Promise<FunderInvitePreview>;
  joinAccept(token: string, idempotencyKey: string): Promise<{ invite: FunderInvite; membership: Schemas['Membership'] }>;
  /** P13 (T-0311): the memberships the signed-in funder pays for, and the one they hold. */
  memberships(): Promise<{ items: readonly MembershipRow[] }>;
  /** P13: ends a membership at the end of its paid period; idempotent by key. */
  cancelMembership(id: string, idempotencyKey: string): Promise<Schemas['Membership']>;
}

export type MembershipRow = Schemas['Membership'] & { role: 'funder' | 'member'; memberPartyId: string; memberName?: string; planName?: string };

/** Roster invite links (M04, T-0626): the preview is public, the accept needs the member signed in. */
export interface InvitesApi {
  preview(token: string): Promise<InvitePreview>;
  accept(token: string, idempotencyKey: string): Promise<Schemas['InviteAcceptance']>;
}

/** The OpenAPI RequestLink and RequestLinkCreated, as the app needs them (T-1109). The token is in the create answer once and nowhere else. */
export interface RequestLinkItem {
  id: string;
  status: 'open' | 'claimed' | 'cancelled' | 'expired';
  amount: MoneyWire;
  expiresAt: string;
}
export interface RequestLinkCreated extends RequestLinkItem {
  token: string;
}

/**
 * Request links (T-1109, `phase1.requestLink`; bound by T-1136). Every call answers 404 FEATURE_OFF while the flag is off: the app
 * treats that as hidden. `claim` takes the token in the BODY (never a URL); a dead link of any kind answers one identical 404 NOT_FOUND.
 */
export interface RequestLinkApi {
  create(input: { amount: MoneyWire; note?: string }): Promise<RequestLinkCreated>;
  list(): Promise<{ items: readonly RequestLinkItem[] }>;
  cancel(id: string): Promise<RequestLinkItem>;
  claim(token: string): Promise<PaymentRequest>;
}

export type RecipientInvite = Schemas['RecipientInvite'];
export type RecipientInviteClaim = Schemas['RecipientInviteClaim'];

/** Invites to someone with no account (T-1104, `phase1.recipientInvite`; bound by T-1136). Nothing here moves money; FEATURE_OFF 404 while the flag is off. */
export interface RecipientInvitesApi {
  create(input: { phone: string; amountHint?: MoneyWire; category?: RecipientCategory }): Promise<RecipientInvite>;
  list(): Promise<{ items: readonly RecipientInvite[] }>;
  claim(id: string): Promise<RecipientInviteClaim>;
}

export type PerDiemCard = Schemas['PerDiemCard'];
export type PerDiemReport = Schemas['PerDiemReport'];
/** One item of `GET /per-diem`: no balance and no vendor id. */
export interface MyPerDiem {
  enrolmentId: string;
  institutionId: string;
  institutionName: string;
  hasCard: boolean;
}

/** One item of `GET /funded-per-diems` (T-1359): names only, no balance, card or party id. */
export interface FundedPerDiem {
  enrolmentId: string;
  institutionName: string;
  memberName?: string | undefined;
}

/**
 * The free funding link (T-1372, REQ-WAL-015, REQ-INS-030): a funder invites a member, or an institution's link is accepted by a funder.
 * It grants no load, card control or money view. FEATURE_OFF 404 while `wallet.funderLink` is off. The paid `FunderApi` is separate.
 */
export interface FundingLinkApi {
  /** Phone or email, not both. 403 FORBIDDEN without T1, 409 for an open invite to the same contact, 429 RATE_LIMITED past a cap. */
  invite(input: { memberName: string; phone?: string; email?: string }, idempotencyKey: string): Promise<Schemas['FundingLinkInvite']>;
  invites(): Promise<{ items: readonly Schemas['FundingLinkInvite'][] }>;
  /** The caller's own open invite; no key, no step-up. */
  cancel(id: string): Promise<Schemas['FundingLinkInvite']>;
  preview(token: string): Promise<Schemas['FundingLinkInvitePreview']>;
  /** Either kind; no body, no step-up. An institution's link without T1 answers 403 FORBIDDEN. */
  accept(token: string, idempotencyKey: string): Promise<Schemas['AcceptedFundingLink']>;
  links(): Promise<Schemas['FundingLinks']>;
  /** Either party may end it: 204, no key, no step-up. */
  end(linkId: string): Promise<void>;
}

/** One enrolment's funder choice (T-1362, REQ-WAL-014): who can see it now, and who the member may confirm. */
export interface PerDiemFunderView {
  candidates: readonly { funderId: string; name?: string | undefined; source: 'membership' | 'funder_invite' | 'institution_link'; verified: boolean }[];
  current?: { funderId: string; name?: string | undefined; verified: boolean } | undefined;
}

/** The member's own per-diem accounts (T-1355, REQ-WAL-013, REQ-CRD-004). FEATURE_OFF 404 while `wallet.perDiem` is off; PROVIDER_UNAVAILABLE 503 while the bank is unreadable. */
export interface PerDiemApi {
  list(): Promise<{ items: readonly MyPerDiem[] }>;
  card(enrolmentId: string): Promise<PerDiemCard>;
  /** month is YYYY-MM (UTC), never after the current month. */
  report(enrolmentId: string, month: string): Promise<PerDiemReport>;
  /** The accounts the caller funds (T-1360, REQ-WAL-014), 50 a page; read only, no key, no step-up. */
  funded(cursor?: string): Promise<{ items: readonly FundedPerDiem[]; nextCursor?: string }>;
  /** frozen: no step-up. active: a passkey step-up is taken for this request. */
  setCardStatus(enrolmentId: string, status: 'frozen' | 'active', idempotencyKey: string): Promise<PerDiemCard>;
  /** T-1363 (REQ-WAL-014, REQ-WAL-015): the funder now set and the candidates; a read, no key, no step-up. */
  funder(enrolmentId: string): Promise<PerDiemFunderView>;
  /** Confirms one candidate: a key and a passkey step-up (the SDK takes it). A different funder already set answers 409 `funder_set`. */
  setFunder(enrolmentId: string, funderId: string, idempotencyKey: string): Promise<PerDiemFunderView>;
  /** Removes the funder at any time: 200 with `removed` (false on a retry, not an error) and the choice after it; no key, no step-up (T-1398). */
  removeFunder(enrolmentId: string): Promise<PerDiemFunderView & { removed: boolean }>;
}

/** What `closeSendKey` learned: the send under the key, or that no per-diem send exists under it and none ever will. */
export type ClosedSendKey = { closed: true } | { closed: false; send: Schemas['PerDiemSend'] };

/** How long one per-diem send or close call may take before it counts as no answer. */
export const SEND_CALL_TIMEOUT_MS = 15_000;
const NOT_THE_MEMBER = 'Not signed in as this member';

/** A send as the contract answers it (T-1735). */
export type PerDiemSend = Schemas['PerDiemSend'];

/** A per-diem send that never left the device: no passkey, or the signed-in member is not the one it was started for. */
export class SendNotStarted extends Error {
  readonly reason: unknown;
  constructor(reason: unknown) {
    super('The send was not started');
    this.name = 'SendNotStarted';
    this.reason = reason;
  }
}

/**
 * The problem of a definite refusal: a 4xx with the contract's problem body and a code the server sent. A 408, a 499 and any other
 * body are no answer. The SDK puts a stand-in code on a body it cannot read, under the title 'Unexpected response'.
 */
export function definiteRefusal(e: unknown): ApiProblem | undefined {
  if (!(e instanceof ApiError) || e.status < 400 || e.status > 499 || e.status === 408 || e.status === 499) return undefined;
  return e.problem.title !== 'Unexpected response' && Object.hasOwn(ERROR_CODES, e.problem.code) ? e.problem : undefined;
}

/** T-1900 and T-1738 (REQ-PAY-001, REQ-PAY-005). */
export interface PerDiemSendApi {
  /**
   * Settles the key of a send that got no answer: one POST under exactly this key, no body, no step-up, with a token of
   * `partyId` and no other. It resolves only with a well-formed answer while that member stayed signed in; a refusal, a lost
   * connection, the time limit or anything else throws, and the key stays open.
   */
  closeSendKey(key: string, partyId: string): Promise<ClosedSendKey>;
  /** Who this per-diem can pay. A read: no key, no step-up. */
  resolveRecipient(enrolmentId: string, input: { phone: string } | { memberId: string }): Promise<Schemas['PerDiemRecipient']>;
  /**
   * One start under exactly this key: a passkey step-up, then a token of `partyId` and no other. `SendNotStarted` means nothing left
   * the device. It resolves only with a send that has an id and a state while that member stayed signed in. Of what it throws
   * otherwise, only `definiteRefusal` is an answer.
   */
  send(enrolmentId: string, input: Schemas['TransferRequest'], idempotencyKey: string, partyId: string): Promise<PerDiemSend>;
  /** The newest 50 sends of one enrolment, and the server's time of the answer (T-2049); an older API sends no time. */
  sends(enrolmentId: string): Promise<{ items: readonly PerDiemSend[]; serverTime?: string }>;
  getSend(enrolmentId: string, sendId: string): Promise<PerDiemSend>;
  cancelSend(enrolmentId: string, sendId: string, idempotencyKey: string): Promise<PerDiemSend>;
}

interface PinnedExtras {
  clientFor: (accessToken: string, stepUpToken?: string) => Client;
  /** A passkey step-up token for the member signed in now (the root layout's). */
  stepUp?: () => Promise<string>;
  renew?: () => Promise<unknown>;
}

/**
 * The contract reads data use with the order (T-1836): that of the member's fulfilled eSIM order holding this number. A number no
 * order holds is NOT_FOUND; one whose use has not been read from the provider yet is unavailable.
 */
async function usageOfOrder(club: Pick<ClubApi, 'listAddonOrders' | 'getAddonOrder'>, iccid: string): Promise<EsimUsage> {
  const refuse = (code: string, status: number) => Object.assign(new Error(code), { code, status });
  let cursor: string | undefined;
  do {
    const page = await within((signal) => club.listAddonOrders({ kind: 'esim', ...(cursor ? { cursor } : {}) }, signal));
    for (const item of page.items) {
      if (item.state !== 'fulfilled') continue;
      const { fulfilment, usage } = await within((signal) => club.getAddonOrder(item.id, signal));
      if (fulfilment?.iccid !== iccid) continue;
      if (!usage) throw refuse('PROVIDER_UNAVAILABLE', 503);
      return { iccid, usedMb: usage.usedMb, totalMb: usage.totalMb, expiresAt: usage.expiresAt };
    }
    cursor = page.nextCursor;
  } while (cursor);
  throw refuse('NOT_FOUND', 404);
}

/** Runs one call under the time limit: reaching it aborts the request and throws. */
export async function within<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error('The call took too long'));
    }, SEND_CALL_TIMEOUT_MS);
  });
  try {
    return await Promise.race([call(abort.signal), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** The signed-in member's token, only when it is `partyId`'s. */
function tokenOf(session: Session, partyId: string): string {
  const token = session.accessToken();
  if (!token || subjectOf(token) !== partyId) throw new Error(NOT_THE_MEMBER);
  return token;
}

/**
 * The request leaves in the same tick the generation is read, and any sign-in or sign-out while it is out, a token refresh
 * included, discards what comes back, an answer or a refusal.
 */
async function unchanged<T>(session: Session, request: () => Promise<T>): Promise<T> {
  const generation = session.generation();
  const stillTheMember = () => {
    if (session.generation() !== generation) throw new Error(NOT_THE_MEMBER);
  };
  const answer = await request().catch((e: unknown) => {
    stillTheMember();
    throw e;
  });
  stillTheMember();
  return answer;
}

/**
 * The token is checked and pinned in one step: the shared client asks for its token later, when another member may be signed in,
 * and that member's close would answer "closed" for a key that is not theirs.
 */
function closeSendKey(session: Session, extras: PinnedExtras, key: string, partyId: string): Promise<ClosedSendKey> {
  return within(async (signal) => {
    await extras.renew?.();
    if (signal.aborted) throw new Error(NOT_THE_MEMBER);
    const client = extras.clientFor(tokenOf(session, partyId));
    return closedSendKey(await unchanged(session, () => client.post('/per-diem-sends/close', { idempotencyKey: key, signal })));
  });
}

/** As `closeSendKey`, for a conversion's key: the member's token is pinned for the same reason. */
function closeFxKey(session: Session, extras: PinnedExtras, key: string, partyId: string): Promise<ClosedFxKey> {
  return within(async (signal) => {
    await extras.renew?.();
    if (signal.aborted) throw new Error(NOT_THE_MEMBER);
    const client = extras.clientFor(tokenOf(session, partyId));
    const answer: unknown = await unchanged(session, () => client.post('/fx/conversions/close', { idempotencyKey: key, signal }));
    const a = answer as { closed?: unknown; conversion?: unknown } | null | undefined;
    if (a?.closed === true && a.conversion === undefined) return { closed: true };
    if (a?.closed === false && a.conversion === undefined) return { closed: false };
    if (a?.closed === false && isConversion(a.conversion)) return { closed: false, conversion: a.conversion };
    throw new Error('The answer could not be read');
  });
}

/** The time limit starts when the request leaves: the passkey sheet is the member's own time. */
async function startSend(session: Session, extras: PinnedExtras, enrolmentId: string, input: Schemas['TransferRequest'], key: string, partyId: string): Promise<PerDiemSend> {
  let client: Client;
  try {
    tokenOf(session, partyId);
    if (!extras.stepUp) throw new Error('No passkey step-up in this build');
    const stepUpToken = await extras.stepUp();
    await extras.renew?.();
    client = extras.clientFor(tokenOf(session, partyId), stepUpToken);
  } catch (e) {
    throw new SendNotStarted(e);
  }
  const answer = await within((signal) => unchanged(session, () => client.post('/per-diem/{id}/sends', { path: { id: enrolmentId }, body: input, idempotencyKey: key, signal })));
  const sent = answer as Partial<PerDiemSend> | null | undefined;
  if (typeof sent?.id !== 'string' || !sent.id || typeof sent.state !== 'string' || !sent.state) throw new Error('The answer could not be read');
  return answer;
}

/** An answer counts only in one of the two shapes of the contract. */
function closedSendKey(answer: unknown): ClosedSendKey {
  const a = answer as { closed?: unknown; send?: { id?: unknown; state?: unknown } | null } | null | undefined;
  if (a?.closed === true && a.send === undefined) return a as ClosedSendKey;
  if (a?.closed === false && typeof a.send?.id === 'string' && typeof a.send.state === 'string') return a as ClosedSendKey;
  throw new Error('The answer could not be read');
}

/** T-1528 (ADR-019 decision 5, owner decision F8): the monthly fee agreement in force and the member's own live authorization for one enrolment. */
export type FeeAuthorizationState = Schemas['FeeAuthorizationState'];
export type FeeAuthorizationWithdrawOnly = Schemas['FeeAuthorizationWithdrawOnly'];
export type FeeAuthorization = Schemas['FeeAuthorization'];
export interface FeeAuthorizationApi {
  /** With `billing.monthlyFee` off: the withdraw-only body (`enabled: false`) while an authorization is live, else FEATURE_OFF 404 (T-1537); NOT_FOUND for an enrolment that is not the caller's. */
  get(enrolmentId: string): Promise<FeeAuthorizationState | FeeAuthorizationWithdrawOnly>;
  /** Records the consent to the version and hash SHOWN; the passkey step-up is taken for this request. */
  grant(enrolmentId: string, body: { agreementVersion: number; agreementHash: string; locale: Locale }, idempotencyKey: string): Promise<FeeAuthorization>;
  /** Always available (no flag, no step-up). */
  revoke(enrolmentId: string, idempotencyKey: string): Promise<FeeAuthorization>;
}

/**
 * Whether a gated surface is on for this member: true when its read answers, false for FEATURE_OFF and for any other failure (a control
 * stays hidden until the surface is known to answer). Never throws and carries nothing from the answer.
 */
export const surfaceOn = (read: () => Promise<unknown>): Promise<boolean> => read().then(() => true, () => false);

export interface Api {
  agent: AgentApi;
  auth: AuthApi;
  social: SocialApi;
  signInMethods: SignInMethodsApi;
  passkeysAndDevices: PasskeysAndDevicesApi;
  club: ClubApi;
  help: HelpApi;
  kyc: KycApi;
  cards: CardsApi & FunderCardsApi;
  pay: PayApi & OwnSendsApi;
  preferences: PreferencesApi;
  notificationPreferences: NotificationPreferencesApi;
  displayName: DisplayNameApi;
  fundingDetails: FundingDetailsApi;
  status: StatusApi;
  wallet: WalletApi;
  fx: FxApi & FxCloseApi & FxListApi;
  fund: FundApi;
  payouts: PayoutsApi;
  reload: AutoReloadApi;
  proposals: ProposalsApi;
  closure: ClosureApi;
  esim: EsimUsageApi;
  grants: GrantsApi;
  invites: InvitesApi;
  funder: FunderApi;
  legal: LegalApi;
  recipientProfile: RecipientProfileApi;
  referral: ReferralApi;
  qualification: QualificationApi;
  requestLinks: RequestLinkApi;
  recipientInvites: RecipientInvitesApi;
  perDiem: PerDiemApi & PerDiemSendApi;
  feeAuthorization: FeeAuthorizationApi;
  fundingLinks: FundingLinkApi;
  /** The push token's server side (T-1258): register with the current access token, remove with the one held before sign-out. */
  push: PushRegistrar;
  /** Ends the server session of the refresh token it is given (T-1743). For `createSignOut`; a screen signs out through `useSignOut`. */
  session: { signOut: SignOutCall };
}

export const ApiContext = createContext<Api | undefined>(undefined);
export const ApiProvider = ApiContext.Provider;
export function useApi(): Api {
  const a = useContext(ApiContext);
  if (!a) throw new Error('ApiProvider is missing');
  return a;
}

/** The access token's subject: the signed-in party. Read for display and routing only; the API verifies it. */
export function subjectOf(accessToken: string | undefined): string | undefined {
  const payload = accessToken?.split('.')[1];
  if (!payload) return undefined;
  try {
    const sub = (JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { sub?: unknown }).sub;
    return typeof sub === 'string' ? sub : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Binds the generated SDK client. `extras` cover operations the contract does not expose yet, and `clientFor`, a client that sends the
 * given token and no other (the push removal and the sign-out run after the session was cleared, when it has none to give).
 */
export function sdkApi(client: Client, session: Session, extras: PinnedExtras & { paymentMethods?: () => Promise<readonly SavedPaymentMethod[]> }): Api {
  const orders: Pick<ClubApi, 'listAddonOrders' | 'getAddonOrder'> = {
    listAddonOrders: (query, signal) => client.get('/addon-orders', { ...(query ? { query } : {}), ...(signal ? { signal } : {}) }),
    getAddonOrder: (id, signal) => client.get('/addon-orders/{id}', { path: { id }, ...(signal ? { signal } : {}) }),
  };
  return {
    auth: {
      startOtp: ({ phone, locale }) => client.post('/auth/otp', { body: { phone, locale } }),
      verifyOtp: ({ otpId, code, purpose }) => client.post('/auth/otp/verify', { body: { otpId, code, purpose } }),
      registerPasskey: ({ deviceName, purpose, response, referralCode }) =>
        client.post('/auth/passkeys/register', { body: { deviceId: session.deviceId(), purpose, ...(deviceName !== undefined ? { deviceName } : {}), ...(response !== undefined ? { response: response as Record<string, never> } : {}), ...(referralCode ? { referralCode } : {}) } }),
      authenticatePasskey: ({ response }) =>
        client.post('/auth/passkeys/authenticate', { body: { deviceId: session.deviceId(), ...(response !== undefined ? { response: response as Record<string, never> } : {}) } }),
    },
    social: {
      providers: () => client.get('/auth/social/providers'),
      start: ({ provider, challenge }) => client.post('/auth/social/start', { body: { provider, deviceId: session.deviceId(), challenge } }),
      exchange: ({ code, verifier }) => client.post('/auth/social/exchange', { body: { code, verifier, deviceId: session.deviceId() } }),
    },
    signInMethods: {
      list: () => client.get('/me/sign-in-methods'),
      start: ({ provider, challenge }) => client.post('/me/social-links', { body: { provider, challenge } }),
      complete: ({ code, verifier }) => client.post('/me/social-links/complete', { body: { code, verifier } }),
      remove: (provider) => client.delete('/me/social-links/{provider}', { path: { provider } }),
    },
    passkeysAndDevices: {
      passkeys: () => client.get('/me/passkeys'),
      removePasskey: (hint) => client.delete('/me/passkeys/{credentialId}', { path: { credentialId: hint } }),
      devices: () => client.get('/me/devices'),
      removeDevice: (deviceId) => client.delete('/me/devices/{deviceId}', { path: { deviceId } }),
      startPasskey: async (partyId, deviceName) => {
        tokenOf(session, partyId);
        if (!extras.stepUp) throw new Error('No passkey step-up in this build');
        // Kept here alone, so it is gone with the attempt.
        const stepUpToken = await extras.stepUp();
        const register = async (response?: unknown) => {
          await extras.renew?.();
          const member = extras.clientFor(tokenOf(session, partyId), stepUpToken);
          // The name goes both times: the server takes it from the request that brings the response.
          const body = { deviceId: session.deviceId(), purpose: 'register' as const, ...(deviceName ? { deviceName } : {}), ...(response !== undefined ? { response: response as Record<string, never> } : {}) };
          return within((signal) => member.post('/auth/passkeys/register', { body, stepUp: true as const, signal }));
        };
        const { options } = await register();
        if (!options) throw new Error('The answer could not be read');
        return {
          options,
          store: async (response) => {
            if (!(await register(response)).credentialId) throw new Error('The answer could not be read');
          },
        };
      },
    },
    club: {
      listCatalogue: () => client.get('/catalogue'),
      createAddonOrder: ({ sku }, idempotencyKey) => client.post('/addon-orders', { body: { sku, quantity: 1 }, idempotencyKey }),
      ...orders,
      getCapabilities: (signal) => client.get('/me/capabilities', signal ? { signal } : {}),
    },
    help: {
      list: (cursor, signal) => client.get('/help/cases', { ...(cursor ? { query: { cursor } } : {}), ...(signal ? { signal } : {}) }),
      open: (input, idempotencyKey, signal) => client.post('/help/cases', { body: input, idempotencyKey, ...(signal ? { signal } : {}) }),
      get: (id, signal) => client.get('/help/cases/{id}', { path: { id }, ...(signal ? { signal } : {}) }),
      reply: (id, message, idempotencyKey, signal) => client.post('/help/cases/{id}/messages', { path: { id }, body: { message }, idempotencyKey, ...(signal ? { signal } : {}) }),
    },
    kyc: {
      status: () => client.get('/kyc/status'),
      start: (tier, idempotencyKey) => client.post('/kyc/sessions', { body: { tier }, idempotencyKey }),
    },
    cards: {
      listCards: () => client.get('/cards'),
      getCard: (id) => client.get('/cards/{id}', { path: { id } }),
      funderControls: (id) => client.get('/cards/{id}/controls', { path: { id } }),
      // The contract answers Card to the owner and FunderCard to a funder (T-1976). The funder's screen reads these two as
      // `FunderCardChangesApi`, which asks for no more than the narrow shape holds.
      setStatus: (id, status, idempotencyKey, reason) => client.post('/cards/{id}/status', { path: { id }, body: { status, ...(reason ? { reason } : {}) }, idempotencyKey, ...(status === 'frozen' ? {} : { stepUp: true as const }) }) as Promise<Card>,
      updateControls: (id, patch, idempotencyKey) => client.patch('/cards/{id}/controls', { path: { id }, body: patch, idempotencyKey }) as Promise<Card>,
      orderPhysical: (shipTo, idempotencyKey) => client.post('/cards/physical', { body: { shipTo }, idempotencyKey }),
      replaceVirtual: (idempotencyKey) => client.post('/cards/virtual', { idempotencyKey, stepUp: true as const }),
      activate: (id, last4, idempotencyKey) => client.post('/cards/{id}/activate', { path: { id }, body: { last4 }, idempotencyKey }),
      detailsToken: (id) => client.post('/cards/{id}/details-token', { path: { id } }),
      startProvisioning: (id, wallet, deviceId, clientData, idempotencyKey) => client.post('/cards/{id}/provisioning/{wallet}', { path: { id, wallet }, body: { deviceId, clientData }, idempotencyKey }),
    },
    pay: {
      resolveRecipient: (input) => client.post('/p2p/recipients/resolve', { body: input }),
      listAccounts: () => client.get('/accounts'),
      organizations: () => client.get('/p2p/organizations'),
      lastRecipientContext: async (partyId) => {
        const r = await client.get('/p2p/recipients/{partyId}/last-context', { path: { partyId } });
        return { partyId, ...(r.context ? { context: r.context } : {}) };
      },
      send: (input, idempotencyKey) => client.post('/transfers', { body: input, idempotencyKey }),
      preview: (input) => client.post('/transfers/preview', { body: input }),
      cancelTransfer: (id, idempotencyKey) => client.post('/transfers/{id}/cancel', { path: { id }, idempotencyKey }),
      listRequests: () => client.get('/requests'),
      listSends: (cursor) => client.get('/transfers', cursor ? { query: { cursor } } : {}),
      createRequest: (input, idempotencyKey) => client.post('/requests', { body: input, idempotencyKey }),
      createSplit: (input, idempotencyKey) => client.post('/splits', { body: input, idempotencyKey }),
      payRequest: (id, idempotencyKey) => client.post('/requests/{id}/pay', { path: { id }, idempotencyKey }),
      declineRequest: (id, idempotencyKey) => client.post('/requests/{id}/decline', { path: { id }, idempotencyKey }),
      cancelRequest: (id, idempotencyKey) => client.post('/requests/{id}/cancel', { path: { id }, idempotencyKey }),
    },
    status: {
      get: () => client.get('/status'),
    },
    notificationPreferences: {
      get: (signal) => client.get('/me/notification-preferences', signal ? { signal } : {}),
      set: (patch, signal) => client.patch('/me/notification-preferences', { body: patch, ...(signal ? { signal } : {}) }),
    },
    preferences: {
      get: () => client.get('/me/preferences'),
      set: (patch) => client.patch('/me/preferences', { body: patch }),
    },
    displayName: {
      get: () => client.get('/me/display-name'),
      set: (firstName, lastName) => client.patch('/me/display-name', { body: { firstName, ...(lastName ? { lastName } : {}) } }),
    },
    fundingDetails: {
      get: () => client.get('/me/funding-details'),
      set: (details) => client.patch('/me/funding-details', { body: details }),
    },
    wallet: {
      listAccounts: () => client.get('/accounts'),
      listTransactions: (id, cursor) => client.get('/accounts/{id}/transactions', { path: { id }, ...(cursor ? { query: { cursor } } : {}) }),
    },
    fx: {
      quote: (input, idempotencyKey) => client.post('/fx/quotes', { body: input, idempotencyKey }),
      convert: (quoteId, idempotencyKey) => client.post('/fx/conversions', { body: { quoteId }, idempotencyKey }),
      closeKey: (key, partyId) => closeFxKey(session, extras, key, partyId),
      conversions: async () => {
        const answer = (await within((signal) => client.get('/fx/conversions', { signal }))) as { items?: unknown } | null | undefined;
        if (!Array.isArray(answer?.items) || !answer.items.every(isFxListItem)) throw new Error('The answer could not be read');
        return answer.items;
      },
    },
    payouts: {
      create: (input, idempotencyKey) => client.post('/payouts', { body: input, idempotencyKey, stepUp: true as const }),
      list: (cursor) => client.get('/payouts', cursor ? { query: { cursor } } : {}),
      get: (id) => client.get('/payouts/{id}', { path: { id } }),
      cancel: (id, idempotencyKey) => client.post('/payouts/{id}/cancel', { path: { id }, idempotencyKey }),
    },
    fund: {
      // The signed-in member's own purses, then each member they fund (T-0535); while the household is not
      // available (the wallet off, or no one funded yet) only their own.
      members: async () => {
        const self = subjectOf(session.accessToken());
        if (!self) return [];
        const funded = await client.get('/households/{id}', { path: { id: self } }).then((h) => h.members.map((m) => ({ partyId: m.partyId, self: false, name: m.displayName })), () => []);
        return [{ partyId: self, self: true }, ...funded];
      },
      createLoad: (input, idempotencyKey) => client.post('/loads', { body: input, idempotencyKey }),
    },
    reload: {
      get: (id) => client.get('/accounts/{id}/auto-reload', { path: { id } }),
      set: (id, rule, idempotencyKey) => client.post('/accounts/{id}/auto-reload', { path: { id }, body: rule, idempotencyKey }),
      paymentMethods: extras.paymentMethods ?? (async () => []),
    },
    proposals: {
      list: (state) => client.get('/intents', state ? { query: { state } } : {}),
      get: (id) => client.get('/intents/{id}', { path: { id } }),
      approve: (id, idempotencyKey, funding) => client.post('/intents/{id}/approve', { path: { id }, idempotencyKey, ...(funding ? { body: funding } : {}) }),
      decline: (id, idempotencyKey) => client.post('/intents/{id}/decline', { path: { id }, idempotencyKey }),
    },
    closure: {
      get: () => client.get('/me/closure'),
      close: (idempotencyKey) => client.post('/me/closure', { idempotencyKey }),
    },
    push: {
      register: (pushToken) => client.post('/me/push-token', { body: { pushToken } }),
      remove: (accessToken) => extras.clientFor(accessToken).delete('/me/push-token'),
    },
    session: {
      signOut: (refreshToken, signal) => extras.clientFor(refreshToken).post('/auth/sign-out', { signal }),
    },
    esim: { getUsage: (iccid) => usageOfOrder(orders, iccid) },
    agent: {
      consent: (id) => client.get('/oauth/requests/{id}', { path: { id } }),
      approveConsent: (id, scopes) => client.post('/oauth/requests/{id}/approve', { path: { id }, body: { scopes: [...scopes] } }),
      denyConsent: (id) => client.post('/oauth/requests/{id}/deny', { path: { id } }),
    },
    grants: {
      listAgentGrants: () => client.get('/agent-grants'),
      revokeAgentGrant: (id) => client.delete('/agent-grants/{id}', { path: { id } }),
      activity: (id, cursor) => client.get('/agent-grants/{id}/activity', { path: { id }, ...(cursor ? { query: { cursor } } : {}) }),
    },
    funder: {
      plans: (market) => client.get('/plans', { query: { market } }),
      setupSheet: () => client.post('/me/billing/setup-sheet'),
      invite: (input, idempotencyKey) => client.post('/funder-invites', { body: input, idempotencyKey }),
      invites: () => client.get('/funder-invites'),
      resend: (id) => client.post('/funder-invites/{id}/resend', { path: { id } }),
      cancel: (id) => client.post('/funder-invites/{id}/cancel', { path: { id } }),
      household: () => {
        const self = subjectOf(session.accessToken());
        if (!self) return Promise.reject(new Error('Not signed in'));
        return client.get('/households/{id}', { path: { id: self } });
      },
      member: (partyId) => {
        const self = subjectOf(session.accessToken());
        if (!self) return Promise.reject(new Error('Not signed in'));
        return client.get('/households/{id}/members/{partyId}', { path: { id: self, partyId } });
      },
      joinPreview: (token) => client.get('/funder-invites/{token}', { path: { token } }),
      joinAccept: (token, idempotencyKey) => client.post('/funder-invites/{token}/accept', { path: { token }, idempotencyKey }),
      memberships: () => client.get('/memberships'),
      cancelMembership: (id, idempotencyKey) => client.post('/memberships/{id}/cancel', { path: { id }, idempotencyKey }),
    },
    legal: {
      documents: () => client.get('/legal/documents'),
      mine: () => client.get('/me/consents'),
      record: ({ documents, locale }) => client.post('/me/consents', { body: { documents: documents.map((d) => ({ docKey: d.docKey, version: d.version })), locale } }),
    },
    recipientProfile: {
      get: () => client.get('/me/recipient-profile'),
      set: (patch) => client.patch('/me/recipient-profile', { body: patch }),
    },
    qualification: {
      mine: () => client.get('/me/qualification'),
      request: () => client.post('/me/qualification/request'),
    },
    referral: {
      mine: () => client.get('/me/referral'),
      create: () => client.post('/me/referral/code'),
      rotate: () => client.post('/me/referral/rotate'),
    },
    requestLinks: {
      create: (input) => client.post('/p2p/request-links', { body: input }),
      list: () => client.get('/p2p/request-links'),
      cancel: (id) => client.post('/p2p/request-links/{id}/cancel', { path: { id } }),
      claim: (token) => client.post('/p2p/request-links/claim', { body: { token } }),
    },
    recipientInvites: {
      create: (input) => client.post('/p2p/recipient-invites', { body: input }),
      list: () => client.get('/p2p/recipient-invites'),
      claim: (id) => client.post('/p2p/recipient-invites/{id}/claim', { path: { id } }),
    },
    perDiem: {
      list: () => client.get('/per-diem'),
      card: (id) => client.get('/per-diem/{id}/card', { path: { id } }),
      report: (id, month) => client.get('/per-diem/{id}/report', { path: { id }, query: { month } }),
      funded: (cursor) => client.get('/funded-per-diems', cursor ? { query: { cursor } } : {}),
      setCardStatus: (id, status, idempotencyKey) =>
        client.post('/per-diem/{id}/card/status', { path: { id }, body: { status }, idempotencyKey, ...(status === 'active' ? { stepUp: true as const } : {}) }),
      funder: (id) => client.get('/per-diem/{id}/funder', { path: { id } }),
      setFunder: (id, funderId, idempotencyKey) => client.post('/per-diem/{id}/funder', { path: { id }, body: { funderId }, idempotencyKey }),
      removeFunder: (id) => client.delete('/per-diem/{id}/funder', { path: { id } }),
      closeSendKey: (key, partyId) => closeSendKey(session, extras, key, partyId),
      resolveRecipient: (id, input) => client.post('/per-diem/{id}/recipients/resolve', { path: { id }, body: input }),
      send: (id, input, idempotencyKey, partyId) => startSend(session, extras, id, input, idempotencyKey, partyId),
      sends: (id) => client.get('/per-diem/{id}/sends', { path: { id } }),
      getSend: (id, sendId) => client.get('/per-diem/{id}/sends/{sendId}', { path: { id, sendId } }),
      cancelSend: (id, sendId, idempotencyKey) => client.post('/per-diem/{id}/sends/{sendId}/cancel', { path: { id, sendId }, idempotencyKey }),
    },
    feeAuthorization: {
      get: (id) => client.get('/per-diem/{id}/fee-authorization', { path: { id } }),
      grant: (id, body, idempotencyKey) => client.post('/per-diem/{id}/fee-authorization', { path: { id }, body, idempotencyKey, stepUp: true as const }),
      revoke: (id, idempotencyKey) => client.post('/per-diem/{id}/fee-authorization/revoke', { path: { id }, idempotencyKey }),
    },
    fundingLinks: {
      invite: (input, idempotencyKey) => client.post('/funding-link-invites', { body: input, idempotencyKey }),
      invites: () => client.get('/funding-link-invites'),
      cancel: (id) => client.post('/funding-link-invites/{id}/cancel', { path: { id } }),
      preview: (token) => client.get('/funding-link-invites/{token}', { path: { token } }),
      accept: (token, idempotencyKey) => client.post('/funding-link-invites/{token}/accept', { path: { token }, idempotencyKey }),
      links: () => client.get('/funding-links'),
      end: (linkId) => client.delete('/funding-links/{id}', { path: { id: linkId } }),
    },
    invites: {
      preview: (token) => client.get('/invites/{token}', { path: { token } }),
      accept: (token, idempotencyKey) => client.post('/invites/{token}/accept', { path: { token }, idempotencyKey }),
    },
  };
}

/** True for an `ApiError` (or any problem-shaped error) with the given code or status. */
export function errorIs(e: unknown, match: { code?: string; status?: number }): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const err = e as { code?: unknown; status?: unknown };
  if (match.code !== undefined && err.code === match.code) return true;
  if (match.status !== undefined && err.status === match.status) return true;
  return false;
}

/** The problem an `ApiError` carries (extension members read as `unknown`, T-1418); undefined for anything else. */
export function problemOf(e: unknown): ApiProblem | undefined {
  return e instanceof ApiError ? e.problem : undefined;
}

/** A money extra of a refusal (`remaining`, `available`) with the problem's `currency`, as minor units; undefined when either is missing or malformed (T-1423). */
export function problemMoney(e: unknown, member: 'remaining' | 'available'): Money | undefined {
  const p = problemOf(e);
  const minor = p?.[member];
  const currency = p?.['currency'];
  if (typeof minor !== 'string' || !/^\d+$/.test(minor)) return undefined;
  if (currency !== 'USD' && currency !== 'ILS') return undefined;
  return money(BigInt(minor), currency);
}
