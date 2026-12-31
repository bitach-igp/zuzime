// Composition root: builds every service against a Database and a ProviderRegistry (simulators
// in sim mode) and returns the handler table. The HTTP server (server.ts) and tests call this;
// nothing here knows about sockets. Secrets arrive through the config loader (T-0004).
import { validateOrgIdpConfig } from './institutions/org-idp-config.ts';
import type { Database } from './db.ts';
import type { StaffAuthPort } from './registry.ts';
import type { AuthPort, BankPort, BillingPort, CardIssuingPort, EventsPort, FederatedIdPPort, FundingPort, FxPort, InstitutionBankingPort, PayoutPort, KycPort, KybPort, NotifyPort, OrgIdPPort, ProviderRegistry, Market, DocumentStorePort, MemberAccountPort, ConciergePort } from '@zuz/ports';
import { isMemberCardPort } from '@zuz/ports';
import { ok, requireIdempotencyKey, requirePrincipal, route, type Handler, type HttpRequest } from './http.ts';
import { authHandlers, bearerMiddleware } from './auth/handlers.ts';
import { CeremonyRateLimiter } from './auth/rate-limit.ts';
import { adminHandlers } from './admin/handlers.ts';
import { mobileReleaseHandlers } from './admin/mobile-release.ts';
import { fxAdminHandlers } from './fx/admin.ts';
import { FxConversionEnds, fxConversionEndHandlers } from './fx/finance-end.ts';
import { addonHandlers } from './addons/handlers.ts';
import { PriceRules, priceRuleHandlers } from './addons/price-rules.ts';
import { LegalService } from './legal/service.ts';
import { legalHandlers } from './legal/routes.ts';
import { CONSENT_GATED_OPERATIONS, withConsentGate } from './legal/gate.ts';
import { LegalAdmin, legalAdminHandlers } from './legal/admin.ts';
import { DisplayNameService, displayNameHandlers } from './me/display-name.ts';
import { pushTokenHandlers } from './auth/push-token.ts';
import { FundingDetailsService, fundingDetailsHandlers } from './me/funding-details.ts';
import { RecipientInviteService, recipientInviteHandlers } from './p2p/recipient-invite.ts';
import { PhoneOptOutService, phoneOptOutHandlers } from './p2p/opt-out.ts';
import { RequestLinkService, requestLinkHandlers } from './p2p/request-link.ts';
import { RecipientLookup } from './p2p/recipients.ts';
import { CimdRegistry, cimdFetcher, clientHost, type Fetcher, type Resolver } from './mcp/cimd.ts';
import { AuthorizeService, oauthHandlers, type OAuthConfig } from './oauth/authorize.ts';
import { ConsentService, consentHandlers } from './oauth/consent.ts';
import { TokenEndpoint, tokenHandler } from './oauth/token.ts';
import { McpTokenValidator } from './mcp/auth.ts';
import { McpGateway } from './mcp/gateway.ts';
import { McpHttp, toolContext } from './mcp/http.ts';
import { esimUsageFor } from './addons/esim-usage.ts';
import { lookup } from 'node:dns/promises';
import { PreferenceService, preferenceHandlers } from './me/preferences.ts';
import { notificationPreferenceHandlers } from './notify/preference-handlers.ts';
import { HelpCases } from './help/cases.ts';
import { helpCaseHandlers } from './help/handlers.ts';
import { NoticeGate } from './notify/gate.ts';
import { PostgresPreferenceStore } from './notify/preferences.ts';
import { RecipientProfileService, recipientProfileHandlers } from './identity/recipient-profile.ts';
import { ReferralService, referralHandlers } from './referral/referral.ts';
import { QualificationService, qualificationHandlers } from './admin/qualification.ts';
import { riskTierHandlers } from './admin/risk-tier-handlers.ts';
import { RiskTierChange } from './p2p/risk-tier-change.ts';
import { RateService } from './fx/rates.ts';
import { cardHandlers } from './cards/handlers.ts';
import { perDiemCardHandlers } from './cards/per-diem-card-handlers.ts';
import { PerDiemCardService, perDiemCardReader } from './cards/per-diem-card.ts';
import { CardService } from './cards/service.ts';
import { JitService } from './cards/jit.ts';
import { PhysicalCardService } from './cards/physical.ts';
import { detailsTokenProvisioning, ProvisioningService, TOKEN_EVENT_PROVIDER } from './cards/provisioning.ts';
import { CardSettlementService, cardIssuingProcessor } from './cards/settlement.ts';
import { CardDisputeService } from './cards/disputes.ts';
import { fxHandlers } from './fx/handlers.ts';
import { FxService } from './fx/service.ts';
import { kycHandlers } from './kyc/handlers.ts';
import { p2pHandlers } from './p2p/handlers.ts';
import { LastRecipientContextReader } from './p2p/last-context.ts';
import { P2pHoldService } from './p2p/holds.ts';
import { P2pLimitService } from './p2p/limits.ts';
import { payoutHandlers } from './payouts/handlers.ts';
import { PAYOUT_PROVIDER, PayoutService } from './payouts/service.ts';
import { PaymentRequestNotices } from './p2p/request-notices.ts';
import { PaymentRequestService } from './p2p/requests.ts';
import { P2pSendService } from './p2p/send.ts';
import { KycService, kycAvailable } from './kyc/service.ts';
import { CustomerReadModel } from './admin/customers.ts';
import { ComplaintService } from './admin/complaints.ts';
import { AlertService } from './admin/alerts.ts';
import { AssistantClientAdmin, assistantClientHandlers } from './admin/assistants.ts';
import { memberGrantHandlers } from './oauth/grants.ts';
import { memberActivityHandlers } from './oauth/activity.ts';
import { caseHandlers, OpsCases } from './admin/cases.ts';
import { adminAddonOrderHandlers, AdminAddonOrderReads } from './admin/addon-orders.ts';
import { adminAddonResolutionHandlers, AddonResolutions } from './admin/addon-resolution.ts';
import { adminClosureRefundHandlers, ClosureRefunds } from './admin/closure-refunds.ts';
import { PayoutEnds } from './admin/payout-end.ts';
import { adminPayoutEndHandlers } from './admin/payout-end-handlers.ts';
import { TopUpEnds } from './wallet/per-diem-topup-end.ts';
import { adminTopUpEndHandlers } from './admin/topup-end-handlers.ts';
import { InstitutionAdmin, institutionAdminHandlers } from './admin/institutions.ts';
import { InstitutionApplications, applicationHandlers } from './institutions/application.ts';
import { dashboardHandlers, InstitutionDashboard } from './institutions/dashboard.ts';
import { cohortHandlers, Cohorts } from './institutions/cohorts.ts';
import { RosterList, rosterListHandlers } from './institutions/roster-list.ts';
import { StudentDetail, studentHandlers } from './institutions/student.ts';
import { statementHandlers } from './institutions/statement.ts';
import { joinHandlers } from './institutions/join/handlers.ts';
import { InstitutionTeam, teamHandlers } from './institutions/team.ts';
import { StaffIdpLinks } from './institutions/staff-idp-link.ts';
import { SSO_RATE_WINDOW_MS, SSO_STARTS_PER_WINDOW, StaffSso, staffSsoHandlers } from './institutions/staff-sso.ts';
import { DEPROVISION_PROVIDER, StaffDeprovisioner, directoryInstitutions, directoryResolver } from './institutions/staff-deprovision.ts';
import { InstitutionUsBanking, usBankingHandlers, type UsBankingSandboxLink } from './institutions/us-banking.ts';
import { UsCollections, usCollectionsHandlers } from './institutions/us-collections.ts';
import { InstitutionUsFunding, usFundingHandlers } from './institutions/us-funding.ts';
import { BANK_PROVIDER, bankCreditVerifier, depositHandlers, InstitutionDeposits, paymentReference } from './institutions/deposits.ts';
import { StaffTokenVerifier, staffBearerMiddleware } from './admin/staff-token.ts';
import { looksLikeConsoleAssertion } from './admin/console-assertion.ts';
import { StaffAuthService, type StaffPasskeyLeg } from './admin/staff-auth.ts';
import { staffAuthHandlers } from './admin/staff-auth-handlers.ts';
import { StaffPasskeyService, staffPasskeyHandlers } from './admin/staff-passkeys.ts';
import { TeamService } from './admin/team.ts';
import { staffTeamHandlers } from './admin/team-handlers.ts';
import { StaffRepository } from './admin/staff-repository.ts';
import { StaffStepUpService } from './admin/staff-step-up.ts';
import { STAFF_STEP_UP_OPS, withStaffStepUp } from './admin/staff-step-up-ops.ts';
import type { JWK } from 'jose';
import { OtpService } from './auth/otp.ts';
import { AuthEventDelivery, AuthEventOutbox } from './auth/auth-events.ts';
import { PasskeyService } from './auth/passkeys.ts';
import { FirstSignIn } from './auth/first-sign-in.ts';
import { RecoveryService } from './auth/recovery.ts';
import { InMemoryIdentityRepository, type IdentityRepository } from './auth/repository.ts';
import { SocialTokenRevoker } from './auth/social.ts';
import { SocialFlows, socialHandlers } from './auth/social-flow.ts';
import { memberDeviceHandlers, MemberDevices } from './auth/member-devices.ts';
import { memberPasskeyHandlers, MemberPasskeys } from './auth/member-passkeys.ts';
import { MemberSocialLinks, socialLinkHandlers } from './auth/social-link-handlers.ts';
import { SocialLinks } from './auth/social-links.ts';
import { requireStepUp, StepUpService } from './auth/step-up.ts';
import { TokenService, type SigningKey } from './auth/tokens.ts';
import { AccountService } from './ledger/accounts.ts';
import { PostgresLedger } from './ledger/post.ts';
import { perDiemSource, ProjectionService } from './ledger/projection.ts';
import { authorizationHint, ProjectionCardService } from './ledger/projection-cards.ts';
import { PlanService } from './billing/plans.ts';
import { PlanCatalogue, planCatalogueHandlers } from './billing/plan-catalogue.ts';
import { FunderInvites, funderInviteHandlers } from './billing/funder-invites.ts';
import { FundingLinkInvites, fundingLinkInviteHandlers } from './billing/funding-link-invites.ts';
import { FundingLinks, fundingLinkHandlers } from './billing/funding-links.ts';
import { FeeAuthorizationService } from './billing/fee-authorization.ts';
import { feeAuthorizationHandlers } from './billing/fee-authorization-handlers.ts';
import { HouseholdService, householdHandlers } from './wallet/household.ts';
import { PayPageLinks, payPageHandlers, paymentReturn } from './wallet/pay-page.ts';
import { TransactionService, transactionHandlers } from './wallet/transactions.ts';
import { EntitlementService } from './billing/entitlements.ts';
import { MembershipService, type Membership } from './billing/memberships.ts';
import { capabilitiesHandler, type FeatureFlags } from './billing/capabilities.ts';
import { BILLING_WEBHOOK_PROVIDER, billingWebhookVerifier, stripeEventProcessor } from './billing/billing-events.ts';
import { statusHandler } from './status/handler.ts';
import { TransferService } from './transfers/service.ts';
import { AutoReloadService } from './wallet/auto-reload.ts';
import { ClosureService } from './wallet/closure.ts';
import { ErasureService } from './identity/erasure.ts';
import { walletHandlers } from './wallet/handlers.ts';
import { memberAccountHandlers } from './wallet/member-account-handlers.ts';
import { funderLinkHandlers, InstitutionFunderLink } from './institutions/funder-link.ts';
import { MemberAccountService } from './wallet/member-accounts.ts';
import { perDiemEligibility, type PerDiemEligibilityOptions } from './wallet/per-diem-eligibility.ts';
import type { OwnerDetailsReader } from './wallet/sub-accounts.ts';
import { perDiemPayer } from './wallet/load-payer.ts';
import { perDiemHome } from './wallet/per-diem-home.ts';
import { PerDiemSendService } from './wallet/per-diem-send.ts';
import { perDiemReportHandlers } from './wallet/per-diem-report-handlers.ts';
import { perDiemRecipientHandlers } from './wallet/per-diem-recipient-handlers.ts';
import { perDiemSendHandlers } from './wallet/per-diem-send-handlers.ts';
import { PerDiemRecipients } from './wallet/per-diem-recipient.ts';
import { PerDiemFunderService, perDiemFunderHandlers } from './wallet/per-diem-funder.ts';
import { PerDiemReportService } from './wallet/per-diem-report.ts';
import { FUNDING_PROVIDER, LoadService } from './wallet/loads.ts';
import { AddonOrderService } from './addons/orders.ts';
import { CreditService } from './addons/credit.ts';
import { CollectionsService, collectionsHandlers } from './institutions/collections.ts';
import { FeeBilling, feeBillingHandlers } from './institutions/fee-billing.ts';
import { achPullHandlers, InstitutionAch } from './institutions/ach.ts';
import { institutionStaff, type StaffOf } from './institutions/staff-role.ts';
import { allowanceRunHandlers } from './institutions/allowance-runs.ts';
import { PostgresAllowanceActivities } from './institutions/allowance/activities.ts';
import { creditHandlers, InstitutionCredit } from './institutions/credit.ts';
import { kybHandlers } from './institutions/kyb-handlers.ts';
import { InstitutionKyb } from './institutions/kyb.ts';
import { KybGate } from './institutions/kyb-gate.ts';
import { KybChecks } from './institutions/kyb-checks.ts';
import { PayoutAccounts, payoutAccountHandlers } from './institutions/payout-account.ts';
import { exportHandler } from './institutions/export.ts';
import { InviteService, inviteHandlers } from './institutions/invites.ts';
import { RosterService, importRosterHandler } from './institutions/roster.ts';
import { LedgerCorrections, ledgerCorrectionHandlers } from './approvals/ledger-correction.ts';
import { LedgerReads, ledgerReadHandlers } from './ledger/read.ts';
import { ApprovalService } from './approvals/service.ts';
import { roleStanding } from './approvals/standing.ts';
import { AuditService } from './audit/service.ts';
import { simulatorFlagViolations } from './config.ts';
import { webLinks as webLinksOf, type WebOrigins } from './web-links.ts';
import { FlagService } from './flags/service.ts';
import { CROWDED_PROVIDER, CrowdedWebhook, projectionAccountLookup, projectionHint, refuseAllVerifier, subAccountChapters, type CrowdedHandlers, type CrowdedWebhookDeps } from './webhooks/crowded.ts';
import { INTENT_STATES, IntentService, intentTransfer, type IntentStatus } from './intents/service.ts';
import { parseEumSmsEvent, parseSesEvent } from '@zuz/adapters';
import { deliveryEventsBinding, type DeliveryEventsOptions } from './notify/delivery-events.ts';
import { DeliveryStatusStore } from './notify/delivery-status.ts';
import { WebhookRouter } from './webhooks/handler.ts';
import { InboundEventStore } from './webhooks/store.ts';
import { simulatorVerifier } from './webhooks/verify.ts';
import { OutboundEventsService, webhookHandlers } from './events/outbound.ts';
import { ROUTES, type HandlerTable } from './routes.ts';
import { randomBytes } from 'node:crypto';
import { type APP_ENVS, toWire, DomainError, Secret, stdoutMetrics, type Currency } from '@zuz/domain';
import { createPiiCipher, type PiiCipher } from './crypto/pii.ts';
import { createBlobSealer, type BlobSealer } from './crypto/blob.ts';
import { QualificationEvidenceService } from './identity/evidence.ts';
import { evidenceHandlers } from './identity/evidence-handlers.ts';

/** Stands in when DOCUMENT_KEK is not configured: every use fails, and nothing is sealed under a key that would not survive the process. */
const unconfiguredSealer: BlobSealer = {
  sealBlob: () => {
    throw new Error('DOCUMENT_KEK is not configured');
  },
  openBlob: () => {
    throw new Error('DOCUMENT_KEK is not configured');
  },
};

export interface AppOptions {
  db: Database;
  registry: ProviderRegistry;
  market: Market;
  signingKey: SigningKey;
  issuer: string;
  identity?: IdentityRepository;
  clock?: () => Date;
  /** T-2290: the bank binding the deployment states, and the enrolments it names for testing (T-1902). Without a binding that agrees with `appEnv` no per-diem is opened. */
  perDiem?: Pick<PerDiemEligibilityOptions, 'enrolments' | 'crowdedBinding'>;
  /** Test seam (T-1290): the owner-details reader. The real one reads through its own connection, which a single-connection PGlite cannot serve inside the service's locked transaction. */
  memberAccountOwners?: OwnerDetailsReader;
  /** Public JWKS of the admin console's staff-token key (ADR-013). Without it every /admin/* call is 401. */
  staffJwks?: readonly JWK[];
  /** T-1506: the staff passkey port (the WebAuthn adapter, or the simulator). Without it, or with no `staffJwks`, the five staff-auth operations answer FEATURE_OFF (T-1485). */
  staffAuth?: StaffAuthPort;
  /** Feature flags; defaults to the two-person-approved store (FlagService). Tests inject StaticFlags. */
  flags?: FeatureFlags;
  /** The Crowded webhook secret and, during a rotation, the previous one (T-0649). None configured: every Crowded delivery is refused. */
  crowdedWebhookSecrets?: readonly string[];
  /** T-1426: the SNS topic that carries SES events. Set, `/hooks/ses-events` is bound; unset, it answers 404 as before. */
  sesEvents?: DeliveryEventsOptions;
  /** T-1426: the same for End User Messaging SMS events and `/hooks/eum-sms-events`. */
  eumSmsEvents?: DeliveryEventsOptions;
  /** Production: a flag may not be flipped on while a port it gates runs on its simulator (T-0043). */
  refuseFlagsOnSimulators?: boolean;
  /** T-1525: the deployment (`APP_ENV`), for the fee authorization's placeholder rule (a placeholder agreement is never accepted or relied on in `prod`). Unset: `test`, never inferred. T-1532: both mains pass `config.APP_ENV`, and `refuseFlagsOnSimulators` (production-only) with any other value refuses to build. */
  appEnv?: (typeof APP_ENVS)[number];
  /** What the US-banking cards do with the provider's current state after a Crowded event (T-0650, T-0652, T-0653). */
  crowdedHandlers?: CrowdedHandlers;
  /** The platform member chapter at Crowded: its `collect.payment.*` events move hosted loads (T-0703; the registry and config wiring is T-0709). */
  crowdedMemberChapterId?: string;
  /** The platform company's provider entity for institutions that bank under it (T-0650), set up and approved by ops. */
  usBankingPlatformEntityRef?: string;
  /** T-2257: outside production, the existing account one institution's US link attaches. main.ts passes the validated US_BANKING_SANDBOX_LINK config. */
  usBankingSandboxLink?: UsBankingSandboxLink;
  /** The provider's saved counterparty for Zuz's US collection account, for an institution's ACH funding (T-0653); set up by ops. */
  usCollectionCounterpartyRef?: string;
  /** The one web origin that may read the public request-link preview from a browser (T-1109, CORS). Unset: no CORS header. */
  requestLinkWebOrigin?: string;
  /** Where the member app and the console are served (T-1803): the links in invites are built on them. While `appEnv` is `prod`, a send whose origin is unset or not a bare https origin answers PROVIDER_UNAVAILABLE; elsewhere the example hosts stand in for an unset one. */
  webOrigins?: WebOrigins;
  /** Where a hosted payment ends (T-2096): the origin of our `/payment/done` and `/payment/not-completed`. main.ts passes the validated PAYMENT_RETURN_ORIGIN. Unset: a payer is sent nowhere. */
  paymentReturnOrigin?: string;
  /** The release tag of the image this process runs (T-0095, IMAGE_TAG): `GET /status` answers it in `x-zuz-version`. Unset: no header. */
  imageTag?: string;
  /** Distinct senders one phone may be texted for in a rolling 7 days (T-1135). Unset: INVITES_PER_PHONE (3). main.ts passes the validated INVITES_PER_PHONE config. */
  invitesPerPhone?: number;
  /** Calls a minute per source address across registerPasskey, authenticatePasskey, stepUp (T-1229) and the start and exchange of a browser sign-in (T-1916). Unset: 30. main.ts passes the validated AUTH_CEREMONY_RATE_PER_MINUTE config. */
  authCeremonyRatePerMinute?: number;
  /** Sign in with Apple and Google (T-1916): the redirect address registered at both. main.ts passes it when `socialConfigured` holds. Unset: FEATURE_OFF. */
  social?: { callbackUrl: string };
  /** New funding link invites a minute per sender (T-1368). Unset: 5. */
  fundingInviteRatePerMinute?: number;
  /** The evidence kinds the owner approved for qualification review (T-1103, T-1112). Unset: the shipped list, which is empty, so no decision can be recorded. Tests inject one. */
  qualificationBases?: readonly string[];
  /**
   * Sealed qualification evidence copies (T-1216). `documentStore` defaults to the registry's `document-store` port (the simulator today); tests inject one.
   * `documentKek` is DOCUMENT_KEK (main.ts passes it). With neither it nor `blobSealer` the service refuses to seal or open anything, so a flag turned on
   * without the key fails loudly instead of sealing under a throwaway key. `blobSealer` is a test seam.
   */
  documentStore?: DocumentStorePort;
  documentKek?: Secret;
  blobSealer?: BlobSealer;
  /** Per currency, the send amount (minor units) from which `recipientContext` is required while `phase1.recipientContext` is on (T-1105). Unset: always optional. */
  recipientContextThresholds?: Partial<Record<Currency, bigint>>;
  /** The organizations a send may name while the send wizard is in effect (T-1183, `SEND_WIZARD_ORGANIZATIONS`). Read at each send; unset or empty: none is valid. */
  sendWizardOrganizations?: readonly { id: string; name: string }[];
  /** The provider's id of Zuz's US collection account, for a book transfer from a platform sub-account (T-0653). */
  usCollectionAccountRef?: string;
  /**
   * The process's PII cipher (T-0024): main.ts and the demo pass theirs, so what one process seals another opens.
   * Required while `appEnv` is preview, staging or prod (T-2182). Elsewhere it defaults to one with throwaway keys, which suits a test:
   * nothing it seals outlives the process.
   */
  pii?: PiiCipher;
  /** The MCP authorization server (T-1014, ADR-009). The resource defaults to {issuer}/mcp, consent to the app's zuz://connect link. */
  oauth?: { resource?: string; consentUrl?: string };
  /** The client-metadata fetch (T-1003): DNS and fetch. Tests inject both; the defaults are the network's. */
  cimd?: { resolve: Resolver; fetch: Fetcher };
  /**
   * Directory sync for institution staff (T-0790, auth.orgSso): our institution id to its WorkOS ids and SCIM bearer, the same records the
   * adapter holds. Empty by default, so every directory is unknown and a delivery moves nothing. `staffAlertEmail` is told when an IdP
   * removal leaves an institution with no admin; without it the audit row `institution.admin.none` stands alone.
   */
  orgIdp?: {
    orgs?: Readonly<Record<string, { directoryId?: string | undefined; scimBearer: string }>>;
    staffAlertEmail?: string;
    /** Staff SSO (T-0792): the ONE console URL the callback redirects to (https, no fragment) and the callback URL registered with the IdP. Without both the four SSO operations answer FEATURE_OFF. */
    consoleUrl?: string;
    callbackUrl?: string;
    /** The least time the callback takes, so a refusal before the IdP call costs the same as one after it (default 400 ms); an integer 0 to 5000, checked at boot. Both URLs are checked at boot by `validateOrgIdpConfig` (T-1123), strictly when `refuseFlagsOnSimulators` marks production. */
    callbackFloorMs?: number;
  };
}

export interface App {
  handlers: HandlerTable;
  /** /mcp and its metadata (T-1013): JSON-RPC, outside the REST route table. */
  mcp: McpHttp;
  authenticate: (req: HttpRequest) => Promise<HttpRequest>;
  services: ReturnType<typeof buildServices>;
  /** The deployment this app runs as (T-1532): `o.appEnv`, else `test`. */
  readonly appEnv: (typeof APP_ENVS)[number];
}

function buildServices(o: AppOptions) {
  const clock = { now: o.clock ?? (() => new Date()) };
  const identity = o.identity ?? new InMemoryIdentityRepository();
  const authPort = o.registry.resolve<AuthPort>('auth', o.market);
  const billingPort = o.registry.resolve<BillingPort>('billing', o.market);
  const notifyPort = o.registry.resolve<NotifyPort>('notify', o.market);
  const eventsPort = o.registry.resolve<EventsPort>('events', o.market);

  const tokens = new TokenService(identity, o.signingKey, { issuer: o.issuer, audience: o.issuer, clock });
  const otp = new OtpService(authPort, identity, clock);
  // T-1127: every sign-in method emits its auth events to this durable outbox; the worker's auth-event-deliver sends them.
  const authEvents = new AuthEventOutbox(o.db);
  const authEventDelivery = new AuthEventDelivery({ db: o.db, identity, notify: () => notifyPort, clock, metrics: stdoutMetrics });
  const passkeys = new PasskeyService(authPort, identity, tokens, clock, otp, { attributable: (partyId, code) => referral.attributable(partyId, code), attributeOn: (tx, partyId, code, now) => referral.attributeOn(tx, partyId, code, now) }, authEvents);
  const stepUp = new StepUpService(authPort, identity, clock);
  const recovery = new RecoveryService(identity, otp, passkeys, tokens, notifyPort, clock, () => revoker, o.db, () => firstSignIn);
  const ledger = new PostgresLedger(o.db);
  const accounts = new AccountService(o.db, ledger);
  const plans = new PlanService(o.db);
  const entitlements = new EntitlementService(o.db, plans);
  const memberships = new MembershipService(o.db, plans, billingPort);
  const transfers = new TransferService(o.db, o.market);
  const approvals = new ApprovalService(o.db, roleStanding, o.appEnv);
  const audit = new AuditService(o.db);
  const flags: FeatureFlags = o.flags ?? new FlagService(o.db, approvals, audit, o.appEnv, simulatorFlipGuard(o));
  const referral = new ReferralService({ db: o.db, identity, flags });
  const pii = o.pii ?? createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const firstSignIn = new FirstSignIn({ identity, pii, audit });
  const ceremonyRate = new CeremonyRateLimiter({ repo: identity, index: (v, c) => pii.index(v, c), limitPerMinute: o.authCeremonyRatePerMinute ?? 30 });
  // T-1485: staff ceremonies count in their own bucket (10 a minute per address), never the member one; the failure alert goes to STAFF_ALERT_EMAIL (read through orgIdp).
  let staffAuthServices: { auth: StaffAuthService; stepUp: StaffStepUpService; passkeys: StaffPasskeyService } | undefined;
  if (o.staffAuth) {
    const staffRepo = new StaffRepository(o.db, pii);
    const limiter = new CeremonyRateLimiter({ repo: identity, index: (v, c) => pii.index(v, c), limitPerMinute: 10, bucketContext: 'identity.auth_rate_bucket.staff' });
    staffAuthServices = {
      auth: new StaffAuthService({ repo: staffRepo, port: o.staffAuth, audit, clock, limiter, notify: notifyPort, alertTo: o.orgIdp?.staffAlertEmail, metrics: stdoutMetrics }),
      stepUp: new StaffStepUpService({ repo: staffRepo, identity, port: o.staffAuth, audit, clock, limiter }),
      passkeys: new StaffPasskeyService({ repo: staffRepo, port: o.staffAuth, audit, clock }), // T-1501: "My passkeys"
    };
  }
  // T-1488: the staff management service (T-1487) behind the /admin/team routes; the repository is the handlers' live-admin gate.
  const staffTeamRepo = new StaffRepository(o.db, pii);
  const staffTeam = { repo: staffTeamRepo, team: new TeamService({ repo: staffTeamRepo, approvals, audit, clock, notify: notifyPort, alertTo: o.orgIdp?.staffAlertEmail }) };
  // T-1495: the freshness check behind the step-up guard on sensitive admin operations. It needs no passkey leg, only the identity store; an app
  // with no staff ceremony wired (no `staffAuth`) still guards, and nobody can mint a token there, so every guarded call answers STEP_UP_REQUIRED.
  const noStaffCeremony = (): never => { throw new Error('Staff ceremonies are not configured on this API'); };
  const noStaffPort: StaffPasskeyLeg = { registrationOptions: noStaffCeremony, verifyRegistration: noStaffCeremony, authenticationOptions: noStaffCeremony, verifyAuthentication: noStaffCeremony };
  const staffStepUpGuard = staffAuthServices?.stepUp ?? new StaffStepUpService({ repo: staffTeamRepo, identity, port: noStaffPort, audit, clock, limiter: new CeremonyRateLimiter({ repo: identity, index: (v, c) => pii.index(v, c), limitPerMinute: 10, bucketContext: 'identity.auth_rate_bucket.staff' }) });
  const socialLinks = new SocialLinks({ identity, pii, clock });
  const social = new SocialFlows({ flags, port: () => o.registry.resolve<FederatedIdPPort>('federated-idp', o.market), identity, tokens, clock, events: authEvents, links: socialLinks, revoker: () => revoker, callbackUrl: o.social?.callbackUrl });
  const orders = new AddonOrderService(o.db, ledger, accounts, new CreditService(entitlements), flags, o.market);
  const roster = new RosterService(o.db);
  const inbound = new InboundEventStore(o.db, o.market);
  const webhooks = new WebhookRouter(inbound);
  // T-1695: in prod a simulated (or unbound) KYC port closes the member routes and the decision webhook; see `kycAvailable`.
  const kycBinding = o.registry.bindingFor('kyc', o.market);
  const kyc = new KycService(o.db, o.registry.resolve<KycPort>('kyc', o.market), o.market, kycBinding?.provider ?? 'issuer-kyc', kycAvailable(o.appEnv ?? 'test', kycBinding?.mode));
  const cardIssuing = o.registry.resolve<CardIssuingPort>('card-issuing', o.market);
  const cards = new CardService(o.db, cardIssuing, kyc, flags, o.registry.bindingFor('card-issuing', o.market)?.provider ?? 'simulator');
  // Club rates (REQ-FX-003) price every conversion: a card purchase the other purse pays (T-0409), a load into
  // the other purse (REQ-WAL-006), a converted send (REQ-PAY-006) and the convert screen.
  const rates = new RateService(o.db, approvals, audit);
  const institutionKyb = new InstitutionKyb(o.db, approvals, audit);
  // Every institution money capability waits on its KYB decision (T-0621, ADR-017).
  const kybGate = new KybGate(institutionKyb);
  const applications = new InstitutionApplications({ db: o.db, identity, flags, audit, kyb: institutionKyb });
  const webLinks = webLinksOf({ ...o.webOrigins, production: o.appEnv === 'prod' });
  const team = new InstitutionTeam({ db: o.db, identity, approvals, audit, notify: notifyPort, webLinks });
  const usBanking = new InstitutionUsBanking({ db: o.db, flags, audit, kyb: kybGate, registry: o.registry, platformEntityRef: () => o.usBankingPlatformEntityRef, ...(o.usBankingSandboxLink ? { sandboxLink: o.usBankingSandboxLink } : {}) });
  // Crowded sends batches signed over the raw bytes: its own route stores them; the router only replays the unprocessed ones.
  // An application event is re-read through the port and its current status reaches the US-banking link (T-0650).
  const usCollections = new UsCollections({ db: o.db, flags, audit, kyb: kybGate, registry: o.registry, usBanking });
  // A member's own sub-account is a Crowded chapter of its own: payment events find the wallet by the funding_subaccount refs (T-0757).
  const crowdedChapterLookup = (): Pick<CrowdedWebhookDeps, 'isMemberChapter'> => {
    const refs = subAccountChapters(o.db, o.registry.bindingFor('funding', o.market)?.provider ?? 'simulator');
    return { isMemberChapter: refs.isMemberChapter };
  };
  // A transaction event is a hint for the projection (T-1439): wired only where a member-account binding exists.
  const projectionBinding = o.registry.bindingFor('member-account', o.market);
  const projectionHandler = projectionBinding ? projectionHint(o.db, new ProjectionService({ db: o.db, flags, sources: { per_diem: perDiemSource(o.registry.resolve<MemberAccountPort>('member-account', o.market), projectionBinding.provider) } })) : undefined;
  // An authorization event is a hint for the card projection (T-1446): wired only where a member-card binding exists (the service itself checks the port has `authorizations`).
  const authorizationBinding = o.registry.bindingFor('member-card', o.market);
  const authorizationHandler = authorizationBinding ? authorizationHint(o.db, new ProjectionCardService({ db: o.db, flags, port: o.registry.resolve<unknown>('member-card', o.market), provider: authorizationBinding.provider, clock: clock.now }), authorizationBinding.provider) : undefined;
  const crowdedWebhook = new CrowdedWebhook({ store: inbound, flags, now: clock.now, ...(projectionBinding ? { projectionAccountOf: projectionAccountLookup(o.db, projectionBinding.provider) } : {}), isLinkedLoad: async (ref) => (await loads.byVendorLoad(ref)) !== undefined, secrets: () => o.crowdedWebhookSecrets ?? [], port: () => o.registry.resolve<InstitutionBankingPort>('institution-banking', o.market), ...(o.crowdedMemberChapterId ? { memberChapterId: o.crowdedMemberChapterId } : {}), ...crowdedChapterLookup(), handlers: {
      ...o.crowdedHandlers,
      ...(projectionHandler ? { projection: projectionHandler } : {}),
      ...(authorizationHandler ? { authorization: authorizationHandler } : {}),
      // A hosted load's payment: the funding port is re-read and the transfer it belongs to moves (T-0703).
      funding: async (chapter, paymentRef, intentRef) => {
        await loads.applyVendorLoad(intentRef ?? paymentRef, clock.now());
        await o.crowdedHandlers?.funding?.(chapter, paymentRef, intentRef);
      },
      application: async (ref, status) => {
        await usBanking.onProviderApplication(ref, status, clock.now());
        await o.crowdedHandlers?.application?.(ref, status);
      },
      ach: async (ref, status) => {
        await usFunding.onProviderAch(ref, status, clock.now());
        await o.crowdedHandlers?.ach?.(ref, status);
      },
      // A payment, collection, intent or refund event: the entity's recent payments are re-read and recorded (T-0652).
      collected: async (ref) => {
        await usCollections.onCollectedHint(ref, o.usBankingPlatformEntityRef, o.market, clock.now());
        await o.crowdedHandlers?.collected?.(ref);
      },
    } });
  // Delivery events (T-1426, T-1154 D7): bound by config alone, no flag. Each provider only when its topic ARN is set.
  const deliveryStatus = new DeliveryStatusStore(o.db, o.market);
  for (const [provider, events, parse] of [['ses-events', o.sesEvents, parseSesEvent], ['eum-sms-events', o.eumSmsEvents, parseEumSmsEvent]] as const) {
    if (events) webhooks.bind(provider, deliveryEventsBinding({ provider, topicArn: events.topicArn, parse, store: deliveryStatus, certificates: events.certificates, fetch: events.fetch, now: clock.now }));
  }
  webhooks.bind(CROWDED_PROVIDER, { verifier: refuseAllVerifier, process: (e) => crowdedWebhook.process(e) });
  // WorkOS Directory Sync (T-0790): bound where an org-idp binding exists; the verifier answers 404 and stores nothing while auth.orgSso
  // is off, and the processor checks the flag again. A removal in the institution's IdP deprovisions the linked staff member.
  let deprovision: StaffDeprovisioner | undefined;
  if (o.registry.bindingFor('org-idp', o.market)) {
    deprovision = new StaffDeprovisioner({
      db: o.db, audit, links: new StaffIdpLinks({ db: o.db, audit }), team, tokens, sessions: identity, flags, notify: notifyPort, metrics: stdoutMetrics, now: clock.now,
      port: () => o.registry.resolve<OrgIdPPort>('org-idp', o.market), mode: () => o.registry.bindingFor('org-idp', o.market)?.mode,
      directories: directoryResolver(o.orgIdp?.orgs), institutions: directoryInstitutions(o.orgIdp?.orgs), alertTo: o.orgIdp?.staffAlertEmail,
    });
    const dp = deprovision;
    webhooks.bind(DEPROVISION_PROVIDER, { verifier: dp.verifier(), process: (e) => dp.process(e) });
  }
  const ssoUrls = validateOrgIdpConfig(o.orgIdp, !!o.refuseFlagsOnSimulators);
  const staffSso = new StaffSso({
    db: o.db, flags, identity, events: authEvents, tokens, links: new StaffIdpLinks({ db: o.db, audit }), team, metrics: stdoutMetrics, port: () => o.registry.resolve<OrgIdPPort>('org-idp', o.market),
    configured: () => !!ssoUrls && !!o.registry.bindingFor('org-idp', o.market), orgs: o.orgIdp?.orgs ?? {}, consoleUrl: ssoUrls?.consoleUrl ?? '', callbackUrl: ssoUrls?.callbackUrl ?? '',
    ...(o.orgIdp?.callbackFloorMs !== undefined ? { floorMs: o.orgIdp.callbackFloorMs } : {}),
  });
  const institutionCredit = new InstitutionCredit(o.db, approvals, audit, kybGate);
  const payoutAccounts = new PayoutAccounts(o.db, audit, roleStanding, o.appEnv);
  const fx = new FxService({ db: o.db, port: o.registry.resolve<FxPort>('fx', o.market), rates, ledger, accounts, transfers, memberships, plans, flags, rate: ceremonyRate });
  const provisioning = new ProvisioningService(o.db, cards, detailsTokenProvisioning(cardIssuing), flags);
  const physical = new PhysicalCardService(o.db, cardIssuing, kyc, cards, flags, o.registry.bindingFor('card-issuing', o.market)?.provider ?? 'simulator');
  // The processor's token lifecycle events and clearings land on /hooks/card-issuing and are applied at
  // receipt; the worker's token-events job sweeps anything left pending within its cycle (REQ-CRD-007).
  // A clearing settles its authorisation's hold (T-0410).
  const settlement = new CardSettlementService(o.db, ledger, accounts, entitlements);
  const cardEvents = cardIssuingProcessor({ provisioning, settlement, disputes: new CardDisputeService(o.db) });
  webhooks.bind(TOKEN_EVENT_PROVIDER, { verifier: ProvisioningService.verifier(o.registry.bindingFor('card-issuing', o.market)?.mode), process: (e) => cardEvents(e, clock.now()).then(() => undefined) });
  // The KYC provider's decisions arrive on /hooks/kyc; the port verifies and parses, the service applies,
  // and a T2 approval issues the virtual card while card.virtual is on (REQ-CRD-001). A processor failure
  // leaves the event unprocessed so replay retries it; both steps are idempotent.
  // A roster member who accepted their invite before passing KYC becomes active on that approval (T-0626).
  const invites = new InviteService(o.db, notifyPort, kyc, webLinks);
  // Someone invited to receive (T-1104) who has now passed T1 makes the sender's invite claimable and tells the sender; idempotent too.
  const displayNames = new DisplayNameService(o.db, pii);
  // The opt-out list (T-1135) is asked before any invite text and by the gate, and is written by the compliance staff route and, later, the STOP handler.
  const phoneOptOuts = new PhoneOptOutService({ db: o.db, pii, audit });
  // T-1853: the notices of sends, payouts, payment requests and claimable invites go to a member through the gate. Security messages, sign-in codes and
  // messages to people without an account use the port.
  // An email goes to the address of the member's funding details (T-2097).
  const fundingDetails = new FundingDetailsService({ db: o.db, pii, identity, audit });
  const noticeGate = new NoticeGate({ db: o.db, identity, port: notifyPort, optOuts: phoneOptOuts, emails: fundingDetails, clock: clock.now });
  const recipientInvites = new RecipientInviteService({ db: o.db, pii, identity, kyc, names: displayNames, notify: notifyPort, noticeGate, optOuts: phoneOptOuts, ...(o.invitesPerPhone !== undefined ? { invitesPerPhone: o.invitesPerPhone } : {}) });
  webhooks.bind('kyc', {
    verifier: kyc.webhookVerifier(),
    process: async (e) => {
      const decision = await kyc.applyDecision(e);
      await cards.onKycDecision(e, clock.now());
      if (decision.status === 'approved') {
        await invites.onIdentityApproved(decision.partyId, clock.now());
        await recipientInvites.onIdentityApproved(decision.partyId, clock.now());
      }
    },
  });
  // Loads (REQ-WAL-002): the vendor's payment events land on /hooks/funding; the port verifies and parses,
  // the service settles or fails the transfer once, whatever the webhook count (SEQ-02).
  // Hosted loads take the payer from the per-diem owner when a `member-account` binding exists (T-1450); a Crowded funding binding takes hosted loads only.
  const accountBinding = o.registry.bindingFor('member-account', o.market);
  const fundingProvider = o.registry.bindingFor('funding', o.market)?.provider ?? 'simulator';
  const payPageLinks = new PayPageLinks({ issuer: o.issuer, index: (v, c) => pii.index(v, c) });
  // The institution's home account of the per-diem binding: the payer source reads it, and a load on the per-diem rail is topped up from it (T-2087).
  const loadHome = accountBinding ? perDiemHome({ banking: usBanking, kyb: kybGate, provider: accountBinding.provider }) : undefined;
  const loads = new LoadService({ payPage: payPageLinks, ...(o.paymentReturnOrigin ? { paymentReturn: paymentReturn(o.paymentReturnOrigin) } : {}), db: o.db, port: o.registry.resolve<FundingPort>('funding', o.market), ledger, accounts, transfers, memberships, flags, provider: fundingProvider, rates, markups: fx, ...(accountBinding && loadHome ? { hostedPayer: perDiemPayer({ db: o.db, provider: accountBinding.provider, homeOf: loadHome }), perDiemRail: { port: o.registry.resolve<MemberAccountPort>('member-account', o.market), provider: accountBinding.provider, homeOf: loadHome } } : {}), ...(fundingProvider === CROWDED_PROVIDER ? { hostedOnly: true } : {}) });
  webhooks.bind(FUNDING_PROVIDER, { verifier: loads.webhookVerifier(), process: (e) => loads.applyWebhook(e, clock.now()).then(() => undefined) });
  const autoReload = new AutoReloadService(o.db, accounts, loads, flags, o.market);
  const p2pLimits = new P2pLimitService(o.db, memberships, entitlements, plans);
  const p2pHolds = new P2pHoldService(o.db, ledger, accounts, transfers);
  const preferences = new PreferenceService(o.db);
  const helpCases = new HelpCases({ db: o.db, port: o.registry.resolve<ConciergePort>('concierge', o.market), provider: o.registry.bindingFor('concierge', o.market)?.provider ?? 'simulator', market: o.market, flags, clock: clock.now, pii });
  const recipientProfile = new RecipientProfileService({ db: o.db, pii, flags });
  const qualification = new QualificationService({ db: o.db, pii, flags, audit, profiles: recipientProfile, ...(o.qualificationBases ? { bases: o.qualificationBases } : {}) });
  const evidence = new QualificationEvidenceService({
    db: o.db,
    flags,
    audit,
    documents: o.documentStore ?? o.registry.resolve<DocumentStorePort>('document-store', o.market),
    sealer: o.blobSealer ?? (o.documentKek ? createBlobSealer({ kek: o.documentKek }) : unconfiguredSealer),
  });
  const recipients = new RecipientLookup({ identity, kyc, names: displayNames });
  const oauthConfig: OAuthConfig = { issuer: o.issuer, resource: o.oauth?.resource ?? `${o.issuer.replace(/\/$/, '')}/mcp`, consentUrl: o.oauth?.consentUrl ?? 'zuz://connect' };
  const resolveHost: Resolver = o.cimd?.resolve ?? (async (host) => (await lookup(host, { all: true })).map((a) => a.address));
  const cimd = new CimdRegistry(o.db, resolveHost, o.cimd?.fetch ?? cimdFetcher(resolveHost), clock.now);
  const authorize = new AuthorizeService(o.db, cimd, oauthConfig);
  const consent = new ConsentService(o.db, audit, oauthConfig, identity);
  const tokenEndpoint = new TokenEndpoint(o.db, o.signingKey, oauthConfig);
  // A send to a member who receives in the other currency prices at the club rate with their plan's markup (REQ-PAY-006).
  const p2p = new P2pSendService({ db: o.db, ledger, accounts, transfers, limits: p2pLimits, holds: p2pHolds, kyc, identity, noticeGate, preferences, rates, markups: fx, flags, pii, ...(o.recipientContextThresholds ? { contextThresholds: o.recipientContextThresholds } : {}), ...(o.sendWizardOrganizations ? { wizardOrganizations: o.sendWizardOrganizations } : {}) });
  // The one per-diem send service (T-1926): the worker's sweep asks it `mayStart`. With no `member-account` binding it has no port and starts nothing.
  const perDiemSendHome = perDiemHome({ banking: usBanking, kyb: kybGate, provider: accountBinding?.provider ?? 'none' });
  const perDiemSends = new PerDiemSendService({ db: o.db, flags, market: o.market, transfers, port: accountBinding ? o.registry.resolve<MemberAccountPort>('member-account', o.market) : undefined, provider: accountBinding?.provider ?? 'none', homeOf: perDiemSendHome, recipients: new PerDiemRecipients({ db: o.db, provider: accountBinding?.provider ?? 'none', homeOf: perDiemSendHome, identity, kyc }), limits: p2pLimits, identity, kyc, preferences, displayNames, pii, ...(o.recipientContextThresholds ? { contextThresholds: o.recipientContextThresholds } : {}), ...(o.sendWizardOrganizations ? { wizardOrganizations: o.sendWizardOrganizations } : {}) });
  // T-1391: the sender's last wizard values for one recipient (send again); reads the organizations configured now.
  const lastRecipientContext = new LastRecipientContextReader({ db: o.db, pii, organizations: o.sendWizardOrganizations ?? [] });
  // An approved agent intent runs the member's own send or load (T-1008, T-1009), so the intents come after them, and the JIT after the intents.
  const intents = new IntentService(o.db, transfers, stepUp, { p2p, loads, cards }, flags, undefined, identity);
  const jit = new JitService({ db: o.db, port: cardIssuing, ledger, accounts, memberships, entitlements, plans, flags, intents, fx: { rates, markups: fx } });
  const requests = new PaymentRequestService(o.db, p2p, identity, displayNames, new PaymentRequestNotices({ db: o.db, noticeGate, identity, optOuts: phoneOptOuts }));
  // A request link (T-1109) asks for money before the payer has joined; claiming it makes an ordinary request.
  const requestLinks = new RequestLinkService({ db: o.db, requests, identity, kyc, names: displayNames });
  // Payouts (REQ-PO-001/002): the rail's status webhooks land on /hooks/payout; settled and failed are applied once (SEQ-09).
  const collections = new CollectionsService(o.db, ledger, accounts, transfers, flags);
  // The caller's active staff row. In a writing transaction it is locked for share, so a role change waits for that write.
  const staffOf: StaffOf = async (partyId, tx) => (await (tx ?? o.db).query<{ institution_id: string; role: 'staff' | 'finance' | 'admin' }>(`select institution_id, role from org.staff where party_id = $1 and active${tx ? ' for share' : ''}`, [partyId])).rows.map((x) => ({ institutionId: x.institution_id, role: x.role }))[0];
  // A payout not yet sent reads the requester's recovery hold and staff row again (T-2026).
  const payouts = new PayoutService({ db: o.db, port: o.registry.resolve<PayoutPort>('payout', o.market), ledger, accounts, transfers, approvals, noticeGate, flags, provider: o.registry.bindingFor('payout', o.market)?.provider ?? 'simulator', kyb: kybGate, payoutAccounts, identity, staffOf });
  webhooks.bind(PAYOUT_PROVIDER, { verifier: payouts.webhookVerifier(), process: (e) => payouts.applyWebhook(e, clock.now()).then(() => undefined) });
  // The bank feed (T-0618): bound only where a bank is (ADR-006 decides which); the manual record stays the fallback.
  const planCatalogue = new PlanCatalogue(o.db, plans, approvals, audit);
  const funderInvites = new FunderInvites({ db: o.db, plans, memberships, billing: billingPort, kyc, notify: notifyPort, flags, displayNames, webLinks });
  // One stateless `FundingLinks` (db, flags) serves the invite service, the per-diem funder service and the /funding-links routes.
  const fundingLinks = new FundingLinks({ db: o.db, flags });
  const fundingLinkInvites = new FundingLinkInvites({ db: o.db, webLinks, notify: notifyPort, flags, displayNames, links: fundingLinks, kyc, audit, rate: new CeremonyRateLimiter({ repo: identity, index: (v, c) => pii.index(v, c), limitPerMinute: o.fundingInviteRatePerMinute ?? 5 }) });
  const transactions = new TransactionService(o.db, flags, identity, displayNames);
  const households = new HouseholdService({ db: o.db, accounts, displayNames, invites: funderInvites, flags, transactions, cards });
  const deposits = new InstitutionDeposits({ db: o.db, ledger, accounts, transfers, approvals, audit, flags, kyb: kybGate });
  if (o.registry.bindingFor('bank', o.market)) webhooks.bind(BANK_PROVIDER, { verifier: bankCreditVerifier(o.registry.resolve<BankPort>('bank', o.market)), process: (e) => deposits.applyBankEvent(e, clock.now()).then(() => undefined) });
  const usFunding = new InstitutionUsFunding({ db: o.db, flags, audit, kyb: kybGate, registry: o.registry, deposits, usBanking, collectionCounterpartyRef: () => o.usCollectionCounterpartyRef, collectionAccountRef: () => o.usCollectionAccountRef });
  const revoker = new SocialTokenRevoker({ db: o.db, links: socialLinks, port: () => o.registry.resolve<FederatedIdPPort>('federated-idp', o.market) });
  const memberPasskeys = new MemberPasskeys({ identity, audit, events: authEvents, notify: notifyPort, db: o.db });
  const memberDevices = new MemberDevices({ identity, tokens, audit });
  const memberSocialLinks = new MemberSocialLinks({ social, links: socialLinks, identity, revoker, events: authEvents });
  const erasure = new ErasureService({ db: o.db, pii, audit });
  const closure = new ClosureService({ db: o.db, port: o.registry.resolve<FundingPort>('funding', o.market), ledger, accounts, transfers, identity, audit, tokens, approvals, provider: o.registry.bindingFor('funding', o.market)?.provider ?? 'simulator', revoker, erasure, flags, ...(accountBinding ? { perDiem: { port: o.registry.resolve<unknown>('member-account', o.market), provider: accountBinding.provider } } : {}) });
  const outbound = new OutboundEventsService(o.db, eventsPort, flags);
  if (o.registry.bindingFor('billing', o.market)?.mode === 'sim') webhooks.bind('simulator', { verifier: simulatorVerifier, process: async () => undefined });
  // Stripe billing webhooks (T-0794): on a real billing binding only; the verifier answers 404 while billing.stripe is off. Stored, never
  // applied here: the worker's billing-events job (T-0795) feeds DunningService from the stored rows. The processor only reports that state, so the
  // webhook-replay job never marks an event the job applied as failed.
  const billingMode = o.registry.bindingFor('billing', o.market)?.mode;
  if (billingMode && billingMode !== 'sim') webhooks.bind(BILLING_WEBHOOK_PROVIDER, { verifier: billingWebhookVerifier(billingPort, flags), process: stripeEventProcessor(inbound) });
  return { webLinks, staffAuthServices, staffStepUpGuard, staffTeam, clock, identity, tokens, otp, passkeys, authEvents, authEventDelivery, social, socialLinks, revoker, memberSocialLinks, memberPasskeys, memberDevices, stepUp, ceremonyRate, recovery, ledger, accounts, plans, entitlements, memberships, transfers, approvals, audit, flags, orders, roster, invites, intents, inbound, webhooks, crowdedWebhook, usBanking, usFunding, usCollections, outbound, kyc, cards, jit, provisioning, settlement, physical, loads, payPageLinks, autoReload, closure, erasure, p2pLimits, p2p, perDiemSends, lastRecipientContext, requests, fx, payouts, collections, rates, preferences, noticeGate, helpCases, displayNames, fundingDetails, recipientProfile, referral, qualification, evidence, recipients, recipientInvites, phoneOptOuts, requestLinks, oauthConfig, cimd, authorize, consent, tokenEndpoint, institutionCredit, institutionKyb, kybGate, applications, team, deprovision, staffSso, payoutAccounts, deposits, planCatalogue, funderInvites, fundingLinks, fundingLinkInvites, households, transactions, staffOf, pii };
}

/** T-0043: in prod, the reason a flag cannot be turned on (its port is a simulator), else undefined. */
function simulatorFlipGuard(o: AppOptions): ((key: string) => string | undefined) | undefined {
  if (!o.refuseFlagsOnSimulators) return undefined;
  return (key) => {
    const hit = simulatorFlagViolations((port) => o.registry.bindingFor(port, o.market)?.mode, (flag) => flag === key)[0];
    return hit ? `Flag ${key} cannot go on: port ${hit.port} is still a simulator` : undefined;
  };
}

export function createApp(o: AppOptions): App {
  // T-1532: the two options describe one fact; a disagreement is a wiring fault and the process must not boot (fail secure).
  if (o.refuseFlagsOnSimulators && o.appEnv !== 'prod') throw new Error('refuseFlagsOnSimulators is production-only: appEnv must be prod');
  // T-2182: keys made up here end with the process. A deployment brings its own, so that what it seals stays readable.
  if (!o.pii && (o.appEnv === 'preview' || o.appEnv === 'staging' || o.appEnv === 'prod')) throw new Error('createApp needs pii when appEnv is preview, staging or prod');
  const s = buildServices(o);
  // The console lists and flips the stored flags (two-person approved) even when a test or the demo
  // process injects in-memory evaluation flags; those decide what members see, not what the console shows.
  const flagStore = s.flags instanceof FlagService ? s.flags : new FlagService(o.db, s.approvals, s.audit, o.appEnv, simulatorFlipGuard(o));
  const { staffOf } = s;
  const legalService = new LegalService(o.db);
  // T-1222: the per-diem card binding T-1192 resolves; with none bound the service gets no port and every call is FEATURE_OFF.
  const cardBinding = o.registry.bindingFor('member-card', o.market);
  const cardPort: unknown = cardBinding ? o.registry.resolve<unknown>('member-card', o.market) : undefined;
  const perDiemCardOf = perDiemCardReader(o.db, cardBinding?.provider ?? 'none');
  const perDiemCard = new PerDiemCardService({ db: o.db, flags: s.flags, port: isMemberCardPort(cardPort) ? cardPort : undefined, provider: cardBinding?.provider ?? 'none', cardOf: perDiemCardOf, identity: s.identity, notify: o.registry.resolve<NotifyPort>('notify', o.market), audit: s.audit });
  // T-1227: the per-diem account binding; with none bound the service gets no port and every call is FEATURE_OFF.
  const accountBinding = o.registry.bindingFor('member-account', o.market);
  const perDiemReport = new PerDiemReportService({ db: o.db, flags: s.flags, port: accountBinding ? o.registry.resolve<unknown>('member-account', o.market) : undefined, provider: accountBinding?.provider ?? 'none', displayNames: s.displayNames, ...(o.clock ? { now: o.clock } : {}) });
  // T-1290: opens a student's per-diem. The home is built once here (T-1287 reuses it). Who it opens for is `perDiemEligibility` (T-2290), with
  // `appEnv` as stated, never defaulted; no source of a guardian's consent is wired.
  const perDiemHomeOf = perDiemHome({ banking: s.usBanking, kyb: s.kybGate, provider: accountBinding?.provider ?? 'none' });
  // One set of allowance activities: the dashboard counts who a schedule pays with the runs' own query (T-2304).
  const allowanceActivities = new PostgresAllowanceActivities(o.db, s.ledger, s.accounts, s.approvals, s.transfers, s.institutionCredit, s.clock.now, { flags: s.flags, port: accountBinding ? o.registry.resolve<unknown>('member-account', o.market) : undefined, provider: accountBinding?.provider ?? 'none', homeOf: perDiemHomeOf, kyb: s.kybGate });
  const memberAccounts = new MemberAccountService({ db: o.db, flags: s.flags, port: accountBinding ? o.registry.resolve<unknown>('member-account', o.market) : undefined, provider: accountBinding?.provider ?? 'none', homeOf: perDiemHomeOf, owners: o.memberAccountOwners ?? s.fundingDetails, ...perDiemEligibility({ ...o.perDiem, appEnv: o.appEnv }), clock: s.clock });
  const handlers: HandlerTable = {
    ...authHandlers({ otp: s.otp, passkeys: s.passkeys, recovery: s.recovery, tokens: s.tokens, stepUp: s.stepUp, ceremonyRate: s.ceremonyRate }),
    ...socialHandlers(s.social, s.ceremonyRate),
    ...socialLinkHandlers(s.memberSocialLinks, s.social, s.stepUp, s.ceremonyRate),
    ...memberPasskeyHandlers(s.memberPasskeys, s.stepUp),
    ...memberDeviceHandlers(s.memberDevices, s.stepUp),
    getCapabilities: capabilitiesHandler({ flags: s.flags, memberships: s.memberships, entitlements: s.entitlements }),
    getStatus: statusHandler({ flags: s.flags, registry: o.registry, market: o.market, imageTag: o.imageTag }),
    ...kycHandlers(s.kyc),
    ...cardHandlers(s.cards, s.jit, s.provisioning, s.stepUp, s.physical),
    ...perDiemCardHandlers({ db: o.db, flags: s.flags, service: perDiemCard, stepUp: s.stepUp, detailsRate: s.ceremonyRate, accountProvider: o.registry.bindingFor('member-account', o.market)?.provider, cardOf: perDiemCardOf }),
    ...perDiemReportHandlers(s.flags, perDiemReport),
    // T-1732: who a per-diem can pay; `s.recipients` is the lookup of /p2p, so both lookups share one count a minute.
    ...perDiemRecipientHandlers({ flags: s.flags, port: accountBinding ? o.registry.resolve<unknown>('member-account', o.market) : undefined, recipients: new PerDiemRecipients({ db: o.db, provider: accountBinding?.provider ?? 'none', homeOf: perDiemHomeOf, identity: s.identity, kyc: s.kyc }), lookup: s.recipients }),
    // T-1735: the five send operations. Closing a key writes a marker that is kept, so new ones are counted per member.
    ...perDiemSendHandlers({ db: o.db, flags: s.flags, port: accountBinding ? o.registry.resolve<unknown>('member-account', o.market) : undefined, service: s.perDiemSends, stepUp: s.stepUp, closeRate: s.ceremonyRate }),
    // T-1525: the member's monthly fee authorization (ADR-019 decision 5); no port, no vendor.
    ...feeAuthorizationHandlers({ service: new FeeAuthorizationService({ db: o.db, flags: s.flags, appEnv: o.appEnv ?? 'test', clock: s.clock.now }), flags: s.flags, stepUp: s.stepUp }),
    // T-1362: the member confirms which funder sees a per-diem; candidates come from T-1367's one predicate.
    ...perDiemFunderHandlers(new PerDiemFunderService({ db: o.db, flags: s.flags, links: s.fundingLinks, kyc: s.kyc, displayNames: s.displayNames, audit: s.audit, provider: accountBinding?.provider }), s.stepUp),
    ...memberAccountHandlers({ db: o.db, service: memberAccounts, stepUp: s.stepUp, staffOf, audit: s.audit }),
    // T-1370: the institution sends the roster's parent one sealed sign-up link (T-1369 accepts it).
    ...funderLinkHandlers(new InstitutionFunderLink({ db: o.db, webLinks: s.webLinks, notify: o.registry.resolve<NotifyPort>('notify', o.market), flags: s.flags, audit: s.audit, staffOf })),
    // T-2073: the join page. `appEnv` goes as stated, never defaulted: with none the page is off. The web origin is the one its links are built on.
    ...joinHandlers({
      db: o.db, flags: s.flags, appEnv: o.appEnv, pii: s.pii, identity: s.identity, otp: s.otp, audit: s.audit, stepUp: s.stepUp, staffOf, webLinks: s.webLinks,
      webOrigin: () => new URL(s.webLinks.studentInvite('-')).origin,
      minuteRate: new CeremonyRateLimiter({ repo: s.identity, index: (v, c) => s.pii.index(v, c), limitPerMinute: 30, bucketContext: 'org.join_request.minute' }),
      hourRate: new CeremonyRateLimiter({ repo: s.identity, index: (v, c) => s.pii.index(v, c), limitPerMinute: 20, windowMs: 3_600_000, bucketContext: 'org.join_request.hour' }),
      fundingDetails: s.fundingDetails, recipientProfile: s.recipientProfile,
    }),
    ...walletHandlers(s.loads, s.stepUp, s.flags, s.autoReload, s.closure),
    ...p2pHandlers(s.p2p, s.stepUp, s.flags, s.requests, s.recipients, o.sendWizardOrganizations, s.lastRecipientContext),
    ...recipientInviteHandlers(s.recipientInvites, s.flags),
    ...phoneOptOutHandlers(s.phoneOptOuts, s.flags),
    ...requestLinkHandlers(s.requestLinks, s.flags, o.requestLinkWebOrigin),
    ...fxHandlers(s.fx, s.stepUp, s.ceremonyRate),
    ...payoutHandlers(s.payouts, s.stepUp, {
      db: o.db,
      identity: s.identity,
      staffOf,
      accounts: s.payoutAccounts,
    }),
    listAccounts: route(async (req) => ok(await s.accounts.listAccountsBody(requirePrincipal(req).partyId))),
    // The institution console's landing (T-0608): the same active staff row every institution handler checks.
    getMyInstitution: route(async (req) => {
      const { staff } = await institutionStaff(req, staffOf);
      const x = staff && (await o.db.query<{ id: string; name: string; market: 'US' | 'IL' }>('select id, name, market from org.institution where id = $1', [staff.institutionId])).rows[0];
      if (!staff || !x) throw new DomainError('FORBIDDEN', 'Not staff of an institution');
      return ok({ institution: { id: x.id, name: x.name, market: x.market }, role: staff.role, paymentReference: paymentReference(x.id) });
    }),
    createMembership: route(async (req) => {
      const p = requirePrincipal(req);
      // Starting a recurring charge takes a fresh step-up and the flag, as the funder invite does (T-0312).
      await requireStepUp(s.stepUp, req);
      if (!(await s.flags.isOn('billing.stripe'))) throw new DomainError('FEATURE_OFF', 'Memberships are not on sale');
      const b = req.body as { memberPartyId: string; planCode: string; termMonths?: number; funderEmail?: string };
      const m = await s.memberships.createForCaller({ idempotencyKey: requireIdempotencyKey(req), callerPartyId: p.partyId, memberPartyId: b.memberPartyId, funderEmail: b.funderEmail ?? `party:${p.partyId}@members.zuz.example`, planCode: b.planCode, ...(b.termMonths !== undefined ? { termMonths: b.termMonths } : {}) }, req.now);
      return { status: 201, body: membershipBody(m) };
    }),
    listMemberships: route(async (req) => {
      const p = requirePrincipal(req);
      const items = await s.memberships.forParty(p.partyId);
      const names = await s.displayNames.getMany(items.filter((m) => m.role === 'funder').map((m) => m.memberPartyId));
      const plans = await s.plans.names(items.map((m) => m.planCode));
      return ok({
        items: items.map((m) => ({
          ...membershipBody(m),
          ...(plans.has(m.planCode) ? { planName: plans.get(m.planCode) } : {}),
          role: m.role,
          memberPartyId: m.memberPartyId,
          ...(m.role === 'funder' ? { memberName: names.get(m.memberPartyId)?.displayName ?? 'Member' } : {}),
        })),
      });
    }),
    cancelMembership: route(async (req) => {
      const p = requirePrincipal(req);
      return ok(membershipBody(await s.memberships.cancel(req.params['id'] ?? '', p.partyId, requireIdempotencyKey(req))));
    }),
    ...addonHandlers({ db: o.db, orders: s.orders, memberships: s.memberships, credit: new CreditService(s.entitlements), stepUp: s.stepUp, flags: s.flags }),
    importRoster: importRosterHandler({ roster: s.roster, staffOf, beforeCommit: s.webLinks.requireMemberApp, onCommitted: (importId, now) => s.invites.fanOut(importId, now) }),
    ...inviteHandlers(s.invites),
    ...collectionsHandlers(s.collections, s.stepUp, staffOf),
    ...achPullHandlers(new InstitutionAch({ db: o.db, loads: s.loads, transfers: s.transfers, accounts: s.accounts, flags: s.flags, kyb: s.kybGate, audit: s.audit }), s.stepUp, staffOf),
    ...feeBillingHandlers({ billing: new FeeBilling(o.db), flags: s.flags, staffOf }),
    ...allowanceRunHandlers({ activities: allowanceActivities, perDiemProvider: accountBinding?.provider ?? 'none', credit: s.institutionCredit, flags: s.flags, staffOf, db: o.db, identity: s.identity, stepUp: s.stepUp, audit: s.audit }),
    ...creditHandlers(s.institutionCredit),
    ...riskTierHandlers(new RiskTierChange({ db: o.db, approvals: s.approvals, audit: s.audit, limits: s.p2pLimits, flags: s.flags })),
    ...payoutAccountHandlers(s.payoutAccounts),
    ...kybHandlers(s.institutionKyb, new KybChecks({ db: o.db, kyb: s.institutionKyb, flags: s.flags, port: (m) => o.registry.resolve<KybPort>('kyb', m), provider: (m) => o.registry.bindingFor('kyb', m)?.provider ?? 'simulator' })),
    ...fxAdminHandlers(s.rates),
    ...fxConversionEndHandlers(new FxConversionEnds(o.db, s.approvals, s.audit, o.market)),
    ...ledgerCorrectionHandlers(new LedgerCorrections(o.db, s.approvals, s.ledger, s.audit, s.entitlements)),
    ...ledgerReadHandlers(new LedgerReads(o.db)),
    ...priceRuleHandlers(new PriceRules(o.db, s.approvals, s.audit)),
    ...adminAddonOrderHandlers(new AdminAddonOrderReads(o.db, o.market)),
    ...adminAddonResolutionHandlers(new AddonResolutions({ db: o.db, approvals: s.approvals, audit: s.audit, orders: s.orders, pii: s.pii, market: o.market })),
    ...adminClosureRefundHandlers(new ClosureRefunds({ db: o.db, approvals: s.approvals, audit: s.audit, closure: s.closure, transfers: s.transfers, market: o.market })),
    ...adminPayoutEndHandlers(new PayoutEnds({ db: o.db, approvals: s.approvals, audit: s.audit, payouts: s.payouts, transfers: s.transfers })),
    ...adminTopUpEndHandlers(new TopUpEnds({ db: o.db, approvals: s.approvals, audit: s.audit, transfers: s.transfers })),
    ...planCatalogueHandlers(s.planCatalogue),
    ...funderInviteHandlers(s.funderInvites),
    ...fundingLinkInviteHandlers(s.fundingLinkInvites),
    ...fundingLinkHandlers(s.fundingLinks, o.db, s.displayNames, s.audit),
    ...householdHandlers(s.households),
    ...transactionHandlers(s.transactions),
    ...payPageHandlers({ links: s.payPageLinks, flags: s.flags, loads: s.loads, ...(o.paymentReturnOrigin ? { returnTo: paymentReturn(o.paymentReturnOrigin).done } : {}) }),
    ...institutionAdminHandlers(new InstitutionAdmin(o.db, s.identity, s.approvals, s.audit), { links: new StaffIdpLinks({ db: o.db, audit: s.audit }), identity: s.identity, tokens: s.tokens, audit: s.audit }),
    ...applicationHandlers(s.applications),
    ...dashboardHandlers(new InstitutionDashboard({ db: o.db, accounts: s.accounts, staffOf, payable: allowanceActivities })),
    ...cohortHandlers(new Cohorts(o.db), staffOf),
    ...rosterListHandlers(new RosterList(o.db, { flags: s.flags, provider: accountBinding?.provider }), staffOf),
    ...studentHandlers(new StudentDetail(o.db, new RosterList(o.db, { flags: s.flags, provider: accountBinding?.provider })), staffOf),
    ...statementHandlers(o.db, s.accounts, staffOf),
    ...teamHandlers(s.team, s.stepUp, staffOf),
    ...staffSsoHandlers(s.staffSso, s.stepUp, new CeremonyRateLimiter({ repo: s.identity, index: (v, c) => s.pii.index(v, c), limitPerMinute: SSO_STARTS_PER_WINDOW, windowMs: SSO_RATE_WINDOW_MS })),
    ...webhookHandlers({ svc: s.outbound, flags: s.flags, audit: s.audit, staffOf }),
    ...usBankingHandlers(s.usBanking, s.stepUp, staffOf),
    ...usFundingHandlers(s.usFunding, s.stepUp, staffOf),
    ...usCollectionsHandlers(s.usCollections, staffOf),
    ...depositHandlers(s.deposits),
    ...caseHandlers(new OpsCases(o.db, s.audit, o.registry.bindingFor('funding', o.market)?.provider ?? 'simulator', s.memberships)),
    ...preferenceHandlers(s.preferences),
    ...notificationPreferenceHandlers({ store: new PostgresPreferenceStore(o.db), identity: s.identity, db: o.db }),
    ...helpCaseHandlers({ cases: s.helpCases, flags: s.flags }),
    ...displayNameHandlers(s.displayNames),
    ...pushTokenHandlers(s.identity),
    ...fundingDetailsHandlers(s.fundingDetails),
    ...recipientProfileHandlers(s.recipientProfile),
    ...qualificationHandlers(s.qualification),
    ...evidenceHandlers({ svc: s.evidence, db: o.db }),
    ...referralHandlers(s.referral),
    ...legalHandlers(legalService),
    ...legalAdminHandlers(new LegalAdmin(o.db, s.approvals, s.audit)),
    ...oauthHandlers({ authorize: s.authorize, cfg: s.oauthConfig, jwks: () => s.tokens.jwks(), flags: s.flags }),
    ...consentHandlers({ consent: s.consent, stepUp: s.stepUp, flags: s.flags }),
    ...tokenHandler({ endpoint: s.tokenEndpoint, flags: s.flags }),
    exportCollections: exportHandler(o.db, staffOf),
    // The member's own view of what their assistants proposed (T-1011): member tokens only; never an MCP tool.
    listIntents: route(async (req) => {
      const p = requirePrincipal(req);
      const state = req.query['state'];
      if (state !== undefined && !INTENT_STATES.includes(state as IntentStatus)) throw new DomainError('VALIDATION_FAILED', `state must be one of ${INTENT_STATES.join(', ')}`);
      return ok({ items: await s.intents.listForMember(p.partyId, state as IntentStatus | undefined, req.now) });
    }),
    getIntent: route(async (req) => ok(await s.intents.getForMember(requirePrincipal(req).partyId, req.params['id'] ?? '', req.now))),
    declineIntent: route(async (req) => {
      const p = requirePrincipal(req);
      requireIdempotencyKey(req);
      await s.intents.reject(p, req.params['id'] ?? '', req.now);
      return ok(await s.intents.getForMember(p.partyId, req.params['id'] ?? '', req.now));
    }),
    approveIntent: route(async (req) => {
      const key = requireIdempotencyKey(req);
      const r = await s.intents.approve(req, req.params['id'] ?? '', key);
      return ok({ id: r.intent.id, kind: r.intent.kind, status: r.intent.status, expiresAt: r.intent.expiresAt, summary: r.intent.summary, ...(r.load ? { load: r.load } : {}), ...(r.intent.kind === 'p2p' && r.transfer ? { transfer: intentTransfer(r.transfer) } : {}) });
    }),
    listAgentGrants: route(async (req) => {
      const p = requirePrincipal(req);
      const r = await o.db.query<{ id: string; client_id: string; name: string; scopes: string[]; created_at: string | Date; last_used_at: string | Date | null }>(`select g.id, g.client_id, c.name, g.scopes, g.created_at, g.last_used_at from agent.grant g join agent.client c on c.client_id = g.client_id where g.party_id = $1 and g.status = 'active' order by g.created_at desc`, [p.partyId]);
      return ok({ items: r.rows.map((g) => ({ id: g.id, clientName: g.name, clientId: g.client_id, ...(clientHost(g.client_id) ? { clientHost: clientHost(g.client_id) } : {}), scopes: g.scopes, createdAt: new Date(g.created_at).toISOString(), ...(g.last_used_at ? { lastUsedAt: new Date(g.last_used_at).toISOString() } : {}) })) });
    }),
    ...memberGrantHandlers(o.db, s.audit),
    ...memberActivityHandlers(o.db),
    providerWebhook: s.webhooks.handler() as Handler,
    crowdedWebhook: s.crowdedWebhook.handler(),
    ...(s.staffAuthServices && o.staffJwks && o.staffJwks.length ? staffAuthHandlers({ auth: s.staffAuthServices.auth, stepUp: s.staffAuthServices.stepUp, jwks: o.staffJwks, clock: s.clock }) : {}),
    ...(s.staffAuthServices && o.staffJwks && o.staffJwks.length ? staffPasskeyHandlers(s.staffAuthServices.passkeys) : {}),
    ...(o.staffJwks && o.staffJwks.length ? staffTeamHandlers(s.staffTeam) : {}),
    ...adminHandlers({ flags: flagStore, approvals: s.approvals, audit: s.audit, registry: o.registry, market: o.market, customers: new CustomerReadModel({ db: o.db, identity: s.identity, ledger: s.ledger, audit: s.audit, flags: s.flags, limits: s.p2pLimits }), complaints: new ComplaintService(o.db, s.audit, s.identity), alerts: new AlertService(o.db, s.audit) }),
    ...assistantClientHandlers(new AssistantClientAdmin(o.db, s.cimd, s.audit)),
    ...mobileReleaseHandlers({ db: o.db, audit: s.audit, partyPort: o.registry.resolve<unknown>('funding', o.market), enrolmentPort: accountBinding ? o.registry.resolve<unknown>('member-account', o.market) : undefined, homeOf: perDiemHomeOf }),
  };
  // T-0066: money routes refuse a member with an unaccepted required document, behind legal.consentRequired.
  withConsentGate(handlers, CONSENT_GATED_OPERATIONS, { flags: s.flags, pending: (partyId, at) => legalService.pending(partyId, at) });
  // T-1495: sensitive admin operations need a staff step-up of this session (ADR-020 section 4).
  withStaffStepUp(handlers, STAFF_STEP_UP_OPS, s.staffStepUpGuard);
  for (const r of ROUTES) if (!handlers[r.operationId]) handlers[r.operationId] = notYet(r.operationId);
  const staff = staffBearerMiddleware(o.staffJwks && o.staffJwks.length ? new StaffTokenVerifier({ jwks: o.staffJwks, clock: s.clock, repo: s.staffTeam.repo }) : undefined);
  const member = bearerMiddleware(s.tokens);
  // Staff tokens are recognised by audience and verified against the console's key; everything else is a member token.
  // T-1624: the four public staff-auth routes take the console assertion as their bearer and verify it themselves, so whatever the bearer is
  // (a staff token, a member token, an assertion with the wrong audience) must reach them untouched and answer their one CONSOLE_ASSERTION_INVALID body.
  const consoleOnly = new Set(ROUTES.filter((r) => ['enrolStaff', 'signInStaff', 'getStaffSession', 'signOutStaff'].includes(r.operationId)).map((r) => `${r.method} ${r.path}`));
  const authenticate = async (req: HttpRequest) => {
    if (consoleOnly.has(`${req.method} ${req.path}`)) return req;
    // A console assertion (T-1485) is no principal: the staff-auth handlers verify it themselves, and the member verifier must not see it.
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers['authorization'] ?? '');
    if (bearer && looksLikeConsoleAssertion(bearer[1]!)) return req;
    const r = await staff(req);
    return r.principal ? r : member(r);
  };
  // The MCP resource server (T-1013): the gateway checks tokens this API's authorization server issued (ADR-009).
  const mcpConfig = { resource: s.oauthConfig.resource, authorizationServers: [s.oauthConfig.issuer.replace(/\/$/, '')] };
  const mcpValidator = new McpTokenValidator(o.db, { key: o.signingKey.publicKey, issuer: mcpConfig.authorizationServers[0]! }, mcpConfig.resource);
  const gateway = new McpGateway(mcpConfig, o.db, mcpValidator, (now) => toolContext({ accounts: s.accounts, cards: s.cards, intents: s.intents, transactions: s.transactions, esimUsage: (partyId) => esimUsageFor(o.db, partyId) }, now));
  const mcp = new McpHttp(mcpConfig, gateway, mcpValidator, s.flags);
  return { handlers, authenticate, services: s, mcp, appEnv: o.appEnv ?? 'test' };
}

/** A membership as the contract's `Membership`: money on the wire, the end dates when there are any. */
const membershipBody = (m: Membership) => ({ id: m.id, planCode: m.planCode, planVersion: m.planVersion, status: m.status, price: toWire(m.price), ...(m.currentPeriodEnd ? { currentPeriodEnd: m.currentPeriodEnd } : {}), ...(m.cancelAt ? { cancelAt: m.cancelAt } : {}) });

/** Operations whose cards wait on ADR-006 (cards, loads, fx, payouts, households) answer FEATURE_OFF, never 500. */
const notYet = (operationId: string): Handler => route(async () => {
  throw new DomainError('FEATURE_OFF', `${operationId} is behind a flag that is off (pending ADR-006)`);
});
