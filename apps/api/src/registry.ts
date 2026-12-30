// The provider registry a process runs on (T-0021). `sim` binds every port to the in-process
// simulators (previews and staging until ADR-006 names a processor); `sandbox` is the same registry under the staging label
// (T-0040): the config refuses any other global mode, and a vendor adapter is chosen per port. A port can be overridden on its own (T-0659):
// `institution-banking` binds to the Crowded adapter and every other port stays on the simulators.
// Tests keep their own SimulatorHost on a fixed clock; a running process gets the wall clock, which
// the simulators' control panel may still nudge forward.
import {
  AiraloEsimAdapter,
  AppleFederatedIdPAdapter,
  FederatedIdPRouter,
  CoverGeniusInsuranceAdapter,
  type CoverGeniusProduct,
  GoogleFederatedIdPAdapter,
  WorkOsOrgIdPAdapter,
  type WorkOsOrganisation,
  CROWDED_SIGNATURE_HEADER,
  CrowdedClient,
  CrowdedHostedFunding,
  CrowdedInstitutionBankingAdapter,
  CrowdedMemberAccounts,
  CrowdedMemberCards,
  CrowdedMemberSubAccounts,
  CrowdedMirror,
  CrowdedPerDiemAccounts,
  crowdedHeaderValue,
  createEumSmsClient,
  createSesClient,
  EumSmsNotifyAdapter,
  SesNotifyAdapter,
  verifyCrowdedSignature,
  ExpoPushNotifyAdapter,
  PostmarkNotifyAdapter,
  STRIPE_SIGNATURE_HEADER,
  signStripePayload,
  StripeBillingAdapter,
  StripeFundingAdapter,
  InHouseEvents,
  SecretsManagerWebhookSecrets,
  createSecretsManagerClient,
  pinnedHttps,
  type WebhookSecretStore,
  type WebhookStore,
  type WebhookTransport,
  TwilioNotifyAdapter,
  SmsOtpLeg,
  WebAuthnPasskeyAdapter,
  verifyStripeSignature,
  type EumSmsClientLike,
  type ExpoPushOptions,
  type KeyLedger,
  type SesClientLike,
  type SesTemplates,
} from '@zuz/adapters';
import { lookup } from 'node:dns/promises';
import { guarded, isPublicAddress, type Metrics, type Secret } from '@zuz/domain';
import {
  type AdvanceableClock,
  type AuthPort,
  type OtpChallengeStore,
  type BillingPort,
  type Channel,
  type Clock,
  type Delivery,
  type EsimPort,
  type FundingPort,
  type InsurancePort,
  NotifyError,
  type Notification,
  type NotifyPort,
  type OrgIdPPort,
  type Market,
  type ProviderRegistry,
  AuthSimulator,
  CompositeAuthPort,
  FxRouter,
  isFundingAccountPort,
  isMemberCardPort,
  isMemberSubAccountPort,
  isMirrorPort,
  PORTS,
} from '@zuz/ports';
import { SimulatorHost, type FxSecondProvider } from '@zuz/simulators';
import { authPasskeyConfig, parseFxProviders, staffAuthPasskeyConfig, type FxProviderChoice } from './config.ts';
import { PostgresOtpChallengeStore } from './auth/otp-challenge-store.ts';
import { createPiiCipher } from './crypto/pii.ts';
import { vendorKeyClient, type Database, type SqlClient } from './db.ts';
import { PostgresVendorKeyLedger } from './institutions/crowded-keys.ts';
import { loggedClass, PostgresWebhookStore } from './events/store.ts';
import { DeliveryStatusStore } from './notify/delivery-status.ts';
import { CROWDED_PROVIDER } from './webhooks/crowded.ts';

/** Wall-clock time plus whatever the simulators' control panel has advanced it by. */
export function systemClock(): AdvanceableClock {
  let offset = 0;
  return {
    now: () => new Date(Date.now() + offset),
    advance: (ms: number) => {
      offset += ms;
    },
  };
}

/** Binds `institution-banking` to the Crowded adapter. Everything here is the config's; nothing has a default. */
export interface CrowdedBankingOverride {
  provider: 'crowded';
  /** https; there is no production default. */
  baseUrl: string;
  token: Secret;
  /** The endpoint secret and, during a rotation, the previous one: a webhook batch verifies against either. */
  webhookSecrets: readonly Secret[];
  /**
   * The adapter's idempotency ledger, built on the registry's clock (the adapter takes none of its own). Production passes the
   * Postgres one; left out, the adapter keeps keys in memory, which a restart loses.
   */
  keys?: (now: () => Date) => KeyLedger;
  /**
   * The binding mode recorded for the port: `sandbox` unless the config says `live` explicitly (CROWDED_BINDING=live). The base
   * URL is never used to guess it. Going live is a provider_binding approval in ops.approval_request; an env switch does not apply it.
   */
  binding?: 'sandbox' | 'live';
  /** Where the live-binding warning goes (the process log); the registry has no logger of its own. */
  warn?: (message: string) => void;
  /** The HTTP transport; tests inject a fake Crowded. */
  fetch?: typeof globalThis.fetch;
  /**
   * Adapter options the config has no key for yet (T-0659 "Not done"): the sub-account contact, Zuz's collection
   * counterparty and the payer's consent. A caller such as the T-0660 e2e supplies them; production config keys come later.
   */
  subAccountEmail?: string;
  collectionCounterpartyRef?: string;
  payer?: { ip: string; consented: true };
}

/**
 * Binds the per-diem and card capabilities (`member-account`, `member-card`) to the Crowded adapters (T-1192, REQ-INS-028). Everything
 * is the config's: no default and no fallback secret. Both adapters share ONE `CrowdedClient`. Going live changes `binding`, `baseUrl`
 * and `token` and nothing else: no adapter reads which environment it is in, and the same classes resolve.
 */
export interface CrowdedMemberOverride {
  provider: 'crowded';
  /** https; the production host is not documented, so there is no default. */
  baseUrl: string;
  token: Secret;
  /** Keys every hash the adapters store (32+ characters; the adapters refuse a shorter one). */
  hmacKey: Secret;
  /** Idempotency ledgers on the registry's clock, one per adapter; left out, each keeps its keys in memory. */
  keys?: (now: () => Date) => KeyLedger;
  /** `sandbox` unless the config says `live` (CROWDED_BINDING=live); the approval record is a human step, never this switch. */
  binding?: 'sandbox' | 'live';
  warn?: (message: string) => void;
  /** The HTTP transport; tests inject a fake Crowded. */
  fetch?: typeof globalThis.fetch;
}

/** Said when CROWDED_BINDING=live is set: the env switch changes the label here, not the approval record. */
export const LIVE_BINDING_WARNING =
  'CROWDED_BINDING=live is set: the provider_binding approval in ops.approval_request is not applied by an env switch; check that the approval exists';

/** Said when CROWDED_BINDING=live is set but the banking port is not on Crowded: the key does nothing. */
export const IGNORED_LIVE_BINDING_WARNING = 'CROWDED_BINDING=live is ignored: PROVIDER_INSTITUTION_BANKING is not crowded, so nothing is bound to Crowded';

/** Binds `esim` to Airalo (T-0042). Every value is the config's; nothing has a default. */
export interface AiraloEsimOverride {
  provider: 'airalo';
  /** https; the sandbox and production hosts differ and neither is assumed. */
  baseUrl: string;
  clientId: Secret;
  clientSecret: Secret;
  /** The HTTP transport; tests inject a fake Airalo. */
  fetch?: typeof globalThis.fetch;
}

/** Binds `insurance` to Cover Genius (XCover). The product map and the compliance wording are the config's. */
export interface CoverGeniusInsuranceOverride {
  provider: 'cover-genius';
  baseUrl: string;
  partnerCode: Secret;
  apiKey: Secret;
  apiSecret: Secret;
  products: Record<string, CoverGeniusProduct>;
  disclosures: { licensedEntity: string; commissionDisclosure: string };
  fetch?: typeof globalThis.fetch;
}

/** Binds `org-idp` to WorkOS. */
export interface WorkOsOrgIdpOverride {
  provider: 'workos';
  clientId: Secret;
  apiKey: Secret;
  webhookSecret: Secret;
  /**
   * Our institution id to its WorkOS ids. The config has no key for this yet, so it starts empty and the adapter refuses every
   * organisation as unknown until a later card supplies the mapping (T-0042 "Not done").
   */
  orgs?: Readonly<Record<string, WorkOsOrganisation>>;
  fetch?: typeof globalThis.fetch;
}

/** Binds `federated-idp` to the Apple and Google OIDC adapters, which come together or not at all (auth.social.enabled). */
export interface OidcFederatedIdpOverride {
  provider: 'oidc';
  apple: { clientId: Secret; teamId: Secret; keyId: Secret; privateKey: Secret };
  google: { clientId: Secret; clientSecret: Secret };
  fetch?: typeof globalThis.fetch;
}

/**
 * Binds `funding` in both markets to ONE `CrowdedHostedFunding` (T-1453, T-1452) with its own client; each hosted load pays into its owner's chapter.
 * Everything is the config's: no default and no fallback secret. `billing` stays on the simulator.
 */
export interface CrowdedFundingOverride {
  provider: 'crowded';
  baseUrl: string;
  token: Secret;
  /** Keys every hash the funding adapter stores (32+ characters; apart from the member key). */
  hmacKey: Secret;
  /** Business days a bank transfer is held (1 to 10 from the config). */
  achHoldDays: number;
  /** Minutes a hosted payment page lives (T-1460); unset means no `expiresAt`, so no load is expired. */
  pageTtlMinutes?: number;
  /** Our own hosts a payer may be sent back to: bare lower-case host names. */
  redirectHosts: readonly string[];
  /** The vendor hosts whose payment page our own page may frame (T-2083); unset: the vendor's page is opened in full. */
  embedHosts?: readonly string[];
  /** The key ledger on the registry's clock. It must offer `putIfAbsent` (the router refuses one that does not): production passes the Postgres one. */
  keys?: (now: () => Date) => KeyLedger;
  binding?: 'sandbox' | 'live';
  warn?: (message: string) => void;
  /** The HTTP transport; tests inject a fake Crowded. */
  fetch?: typeof globalThis.fetch;
}

/** Binds `funding` and `billing` together to the Stripe adapters (T-0041). Every value is the config's; nothing has a default. */
export interface StripeOverride {
  provider: 'stripe';
  /** A restricted or secret key; the config accepts only a test-mode one. */
  secretKey: Secret;
  /** The endpoint signing secret and, during a rotation, the previous one: a webhook verifies against either. */
  webhookSecrets: readonly Secret[];
  /** Our plan codes to Stripe product ids. */
  planProducts: Readonly<Record<string, string>>;
  /** The HTTP transport; tests inject a fake Stripe. */
  fetch?: typeof globalThis.fetch;
}

/** Binds the `sms` channel of `notify` to Twilio; the other channels stay on the simulator. */
export interface TwilioSmsOverride {
  provider: 'twilio';
  accountSid: Secret;
  authToken: Secret;
  /** The sending number, E.164. */
  from: string;
  templates: Readonly<Record<string, Record<'en' | 'he', string>>>;
  fetch?: typeof globalThis.fetch;
}

/** Binds the `email` channel of `notify` to Postmark. */
export interface PostmarkEmailOverride {
  provider: 'postmark';
  serverToken: Secret;
  from: string;
  templates: Readonly<Record<string, Record<'en' | 'he', string>>>;
  fetch?: typeof globalThis.fetch;
}

/**
 * Binds the `email` channel of `notify` to Amazon SES (T-1152). Plain values only: the task IAM role signs, so there is no Secret.
 * `client` is for tests (a fake SES); a process passes none and gets the SDK client for `region`.
 */
export interface SesEmailOverride {
  provider: 'ses';
  region: string;
  from: string;
  /** Optional: none attached when absent (T-1154 wants one for event destinations). */
  configurationSet?: string;
  templates: Readonly<SesTemplates>;
  client?: SesClientLike;
  /** T-1427: the delivery status store `getDelivery` reads first. Set only where the events topic is configured (T-1426); without it the adapter answers from what `send` returned. */
  deliveryStatus?: { latest(messageId: string): Promise<Delivery | undefined> };
}

/** Binds the `sms` channel of `notify` to AWS End User Messaging SMS (T-1152); plain values only, `client` as for SES. */
export interface EumSmsOverride {
  provider: 'eum-sms';
  region: string;
  /** Phone number, sender ID or pool (id or ARN). */
  originationIdentity: string;
  configurationSet?: string;
  templates: Readonly<Record<string, Record<'en' | 'he', string>>>;
  client?: EumSmsClientLike;
  /** T-1427: as for SES. */
  deliveryStatus?: { latest(messageId: string): Promise<Delivery | undefined> };
}

/** Binds the `push` channel of `notify` to the Expo push service. */
export interface ExpoPushOverride {
  provider: 'expo';
  accessToken: Secret;
  templates: ExpoPushOptions['templates'];
  fetch?: typeof globalThis.fetch;
}

/**
 * The passkey leg of the `auth` port (T-1213): the WebAuthn adapter. `rpId` and `origins` are what `authPasskeyConfig` parsed, public
 * values; the adapter checks them again at boot and refuses a bad one. The OTP leg stays the simulator, the only OTP leg that exists.
 */
export interface AuthPasskeyOverride {
  provider: 'webauthn';
  rpId: string;
  origins: readonly string[];
}

/**
 * The one-time-code leg of the `auth` port (T-1692): End User Messaging SMS sends the code. `store` keeps the challenges (Postgres in a
 * process) and `hash` is the keyed one-way hash of a code under its challenge id. Needs the `notifySms` override to be `eum-sms`.
 */
export interface AuthOtpOverride {
  provider: 'eum-sms';
  store: OtpChallengeStore;
  hash(otpId: string, code: string): Uint8Array;
  /** The cost guards (`AUTH_OTP_*` in the config): destination prefixes, codes per phone per day, codes per hour for the leg. */
  allowedPrefixes: readonly string[];
  phoneDailyCap: number;
  hourlyCeiling: number;
}

/** T-1506: the staff console's passkey binding: a WebAuthn adapter of its own, relying party the admin host. */
export interface StaffAuthPasskeyOverride {
  provider: 'webauthn';
  rpId: string;
  origins: readonly string[];
}

/** The provider name of the composed `auth` binding: the simulated OTP leg plus the WebAuthn passkey leg (T-1213). */
export const AUTH_COMPOSITE_PROVIDER = 'sim+webauthn';

/** The relying-party name the passkey prompt shows; the same as the simulator's. */
const AUTH_RP_NAME = 'Zuz';

/** The relying-party name the staff passkey prompt shows (T-1506). */
const STAFF_AUTH_RP_NAME = 'Zuz staff';

/** T-1825: binds `events` to the in-house Standard Webhooks adapter. */
export interface InHouseEventsOverride {
  provider: 'in-house';
  /** `onClaimFailed` is called once for each delivery a claim sets aside, with the error's class. */
  store: (onClaimFailed: (errorClass: string) => void) => WebhookStore;
  /** Built on the registry's clock. */
  secrets: (clock: Clock) => WebhookSecretStore;
  transport: WebhookTransport;
  warn?: (message: string) => void;
}

export interface RegistryOverrides {
  /** The process's `APP_ENV` (`overridesFromConfig` copies it). In `prod`, `createRegistry` refuses a retired binding (T-1149). */
  appEnv?: string;
  funding?: StripeOverride | CrowdedFundingOverride;
  notifySms?: TwilioSmsOverride | EumSmsOverride;
  notifyEmail?: PostmarkEmailOverride | SesEmailOverride;
  notifyPush?: ExpoPushOverride;
  institutionBanking?: CrowdedBankingOverride;
  events?: InHouseEventsOverride;
  memberAccount?: CrowdedMemberOverride;
  esim?: AiraloEsimOverride;
  insurance?: CoverGeniusInsuranceOverride;
  orgIdp?: WorkOsOrgIdpOverride;
  federatedIdp?: OidcFederatedIdpOverride;
  authPasskey?: AuthPasskeyOverride;
  /** T-1692: the one-time-code leg; absent, it is the simulator's. */
  authOtp?: AuthOtpOverride;
  /** T-1506: the staff passkey; absent, `staffAuthPort` is the auth simulator. Never shares the member adapter or its state. */
  staffAuthPasskey?: StaffAuthPasskeyOverride;
  /** T-1195: the FX providers `FX_PROVIDERS` and `FX_PROVIDER_MODE` chose; used only while `fxSecondProvider` is true. */
  fxProviders?: FxProviderChoice;
  /** T-1195: `fx.secondProvider` as the process read it once at boot. Absent is off: the registry never reads a flag itself. */
  fxSecondProvider?: boolean;
}

/** The provider each overridable port runs on, for the start-up log. Never a credential. */
export type ProviderSummary = {
  'institution-banking': 'sim' | 'crowded';
  /** Present (as `crowded`) only when the per-diem and card adapters are bound (T-1192); absent while they are not. */
  'member-account'?: 'crowded';
  esim: 'sim' | 'airalo';
  insurance: 'sim' | 'cover-genius';
  'org-idp': 'sim' | 'workos';
  'federated-idp': 'sim' | 'oidc';
  /** `stripe` backs both `funding` and `billing`; `crowded` backs `funding` only (T-1453). */
  funding: 'sim' | 'stripe' | 'crowded';
  'notify-sms': 'sim' | 'twilio' | 'eum-sms';
  'notify-email': 'sim' | 'postmark' | 'ses';
  'notify-push': 'sim' | 'expo';
  /** Present (as `in-house`) only when the `events` port is the in-house adapter (T-1825); absent while it is the simulator. */
  events?: 'in-house';
  /** Present (as `webauthn`) only when the passkey leg of `auth` is the WebAuthn adapter (T-1213); absent while it is the simulator. */
  'auth-passkey'?: 'webauthn';
  'staff-auth-passkey'?: 'webauthn';
  /** Present (as `eum-sms`) only when the one-time-code leg of `auth` is the SMS leg (T-1692). */
  'auth-otp'?: 'eum-sms';
  /**
   * T-1195: present only when the process was given an FX list or booted with the flag on (absent: flag off and no list, today's single provider). `fx` is the provider names joined by `_` (or `simulator`
   * while the flag is off or there is no list), `fx-mode` only with a router, `fx-second-provider` the flag as booted. Names, never a secret.
   */
  fx?: string;
  'fx-mode'?: 'primary_fallback' | 'exclusive';
  'fx-second-provider'?: 'on' | 'off';
};

/** The registry name of the FxRouter binding (T-1195). */
const FX_ROUTER_PROVIDER = 'fx-router';

const requireHttps = (what: string, url: string): string => {
  if (!/^https:\/\/[^/\s?#]+/.test(url) || !URL.canParse(url)) throw new Error(`${what} needs an https baseUrl`);
  return url;
};

/**
 * The notify port when a channel has its own vendor (T-0041): each notification goes to the adapter its channel is routed to, and a
 * channel with none (WhatsApp, or any channel left on `sim`) goes to the simulator. A message id is only known to the adapter that
 * sent it, so a delivery lookup asks them in turn and takes the first that knows it; it keeps no state of its own.
 */
export class NotifyChannelRouter implements NotifyPort {
  private readonly routes: Partial<Record<Channel, NotifyPort>>;
  private readonly fallback: NotifyPort;

  constructor(routes: Partial<Record<Channel, NotifyPort>>, fallback: NotifyPort) {
    this.routes = routes;
    this.fallback = fallback;
  }

  send(notification: Notification, idempotencyKey: string): Promise<Delivery> {
    return (this.routes[notification.channel] ?? this.fallback).send(notification, idempotencyKey);
  }

  async getDelivery(messageId: string): Promise<Delivery> {
    for (const port of new Set([...Object.values(this.routes), this.fallback])) {
      try {
        return await port.getDelivery(messageId);
      } catch (e) {
        if (!(e instanceof NotifyError) || e.code !== 'UNKNOWN_MESSAGE') throw e;
      }
    }
    throw new NotifyError('UNKNOWN_MESSAGE', 'Unknown message id');
  }
}

/**
 * Lets a Stripe adapter, which takes one signing secret, verify a webhook signed with the previous one too during a rotation. A
 * delivery that verifies against an older secret is re-signed with the current one and handed on, so the adapter keeps its own
 * checks (freshness, event de-duplication, the amount cross-check) and its own state. Nothing else about the adapter changes.
 */
function acceptPreviousSecrets<R>(adapter: { parseWebhook: (headers: Record<string, string>, rawBody: string) => Promise<R> }, secrets: readonly string[], clock: Clock): void {
  const [current, ...previous] = secrets;
  if (current === undefined || previous.length === 0) return;
  const parse = adapter.parseWebhook.bind(adapter);
  adapter.parseWebhook = (headers, rawBody) => {
    const now = Math.floor(clock.now().getTime() / 1000);
    const name = Object.keys(headers).find((k) => k.toLowerCase() === STRIPE_SIGNATURE_HEADER);
    const header = name === undefined ? undefined : headers[name];
    if (name === undefined || verifyStripeSignature({ header, rawBody, secret: current, nowSeconds: now }) === undefined) return parse(headers, rawBody);
    if (!previous.some((secret) => verifyStripeSignature({ header, rawBody, secret, nowSeconds: now }) === undefined)) return parse(headers, rawBody);
    return parse({ ...headers, [name]: signStripePayload(current, rawBody, now) }, rawBody);
  };
}

/** Port methods whose failures their caller already counts as `provider.error`, so the wrapper stays out (no double count). */
const COUNTED_BY_CALLER: Readonly<Record<string, readonly string[]>> = {
  // JitService.handle emits provider.error{port: card-issuing} when parseAuthorization cannot read a request (T-0053).
  'card-issuing': ['parseAuthorization'],
};

/**
 * Whether a thrown value is a provider failure rather than an answer. A port error with a code other than PROVIDER_UNAVAILABLE
 * (BAD_SIGNATURE, DECLINED, UNKNOWN_*, VALIDATION_FAILED, ...) is the vendor working and saying no; PROVIDER_UNAVAILABLE, and anything
 * that is not a coded port error at all (a transport failure, a TypeError from an adapter), is the provider not working.
 */
export function isProviderFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code !== 'string' || code === 'PROVIDER_UNAVAILABLE';
}

/**
 * Makes `registry.resolve` hand out ports whose methods count a provider failure once as `provider.error{port,provider}` and rethrow
 * the very same error. The one place this happens: no adapter has metrics code. The labels are the capability name and the bound
 * provider's registry name, never an id, a payload or a message. Emitting is guarded and cannot change what the caller sees.
 */
function meterResolve(registry: ProviderRegistry, metrics: Metrics): void {
  const sink = guarded(metrics);
  const resolve = registry.resolve.bind(registry);
  registry.resolve = <P>(capability: string, market: Market): P => {
    const port = resolve<P>(capability, market);
    if (port === null || typeof port !== 'object') return port;
    // T-1195: a router's members are metered under their own names where it is built; wrapping it too would count a failure twice.
    if (port instanceof FxRouter) return port;
    return meterPort(port, capability, registry.bindingFor(capability, market)?.provider, sink);
  };
}

/** Wraps `port` so a provider failure counts once as `provider.error{port: capability, provider}` and is rethrown unchanged. */
function meterPort<P extends object>(port: P, capability: string, provider: string | undefined, sink: Metrics): P {
  const skip = COUNTED_BY_CALLER[capability] ?? [];
  const count = (error: unknown): void => {
    if (isProviderFailure(error)) sink.providerError(capability, provider);
  };
  return new Proxy(port, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== 'function' || typeof key !== 'string' || skip.includes(key)) return value;
      return (...args: unknown[]): unknown => {
        let result: unknown;
        try {
          result = Reflect.apply(value, target, args);
        } catch (e) {
          count(e);
          throw e;
        }
        if (typeof (result as { then?: unknown } | null)?.then !== 'function') return result;
        return (result as Promise<unknown>).then(undefined, (e: unknown) => {
          count(e);
          throw e;
        });
      };
    },
  });
}

/**
 * `metrics` turns on provider-failure counting for every resolved port (T-0689). Left out, `resolve` returns the bare port, as tests
 * that compare it to a simulator expect.
 */
export function createRegistry(
  mode: string,
  clock: AdvanceableClock = systemClock(),
  overrides: RegistryOverrides = {},
  metrics?: Metrics,
): { registry: ProviderRegistry; simulators: SimulatorHost; providers: ProviderSummary; staffAuthPort: StaffAuthPort } {
  // The config already refuses anything but `sim` and `sandbox` (T-0040); this guards a caller that skipped it. The mode only
  // labels the environment: a port runs a vendor adapter only through an override below.
  if (mode !== 'sim' && mode !== 'sandbox') throw new Error(`Provider mode "${mode}" is not accepted: use sim or sandbox, and choose vendors per port`);
  const simulators = new SimulatorHost(clock);
  const providers: ProviderSummary = { 'institution-banking': 'sim', esim: 'sim', insurance: 'sim', 'org-idp': 'sim', 'federated-idp': 'sim', funding: 'sim', 'notify-sms': 'sim', 'notify-email': 'sim', 'notify-push': 'sim' };
  const banking = overrides.institutionBanking;
  if (banking) {
    // Frozen: the same list is shared by both markets' bindings and the verifier, so no consumer may change what is accepted (T-1025).
    const secrets: readonly string[] = Object.freeze(banking.webhookSecrets.map((s) => s.reveal()));
    const ledger = banking.keys?.(() => clock.now());
    // One instance for both markets: its key ledger and client are shared, and a boot with a bad URL fails here, not on a request.
    const adapter = new CrowdedInstitutionBankingAdapter({
      client: new CrowdedClient({ baseUrl: banking.baseUrl, token: banking.token.reveal(), ...(banking.fetch ? { fetch: banking.fetch } : {}) }),
      ...(ledger ? { ledger } : {}),
      ...(banking.subAccountEmail ? { subAccountEmail: banking.subAccountEmail } : {}),
      ...(banking.collectionCounterpartyRef ? { collectionCounterpartyRef: banking.collectionCounterpartyRef } : {}),
      ...(banking.payer ? { payer: banking.payer } : {}),
      // Without a verifier the adapter refuses every webhook; this is the same HMAC the /webhooks/crowded receiver checks.
      verifyWebhookSignature: (headers, rawBody) => verifyCrowdedSignature({ header: crowdedHeaderValue(headers, CROWDED_SIGNATURE_HEADER), rawBody, secrets }) === undefined,
    });
    simulators.registry.register('institution-banking', CROWDED_PROVIDER, () => adapter);
    const bindingMode = banking.binding ?? 'sandbox';
    if (bindingMode === 'live') banking.warn?.(LIVE_BINDING_WARNING);
    for (const market of ['US', 'IL'] as const) simulators.registry.bind({ capability: 'institution-banking', market, provider: CROWDED_PROVIDER, mode: bindingMode, webhook: Object.freeze({ secrets }) });
    providers['institution-banking'] = 'crowded';
  }
  const member = overrides.memberAccount;
  if (member) {
    // ONE client for both adapters; a bad URL or token fails here, at boot, and the adapters refuse a short hmacKey. Nothing below reads
    // the base URL or the mode: `live` differs from `sandbox` only in what the config passed in (T-1192).
    const client = new CrowdedClient({ baseUrl: member.baseUrl, token: member.token.reveal(), ...(member.fetch ? { fetch: member.fetch } : {}) });
    const hmacKey = member.hmacKey.reveal();
    const ledger = (): { ledger: KeyLedger } | Record<string, never> => {
      const l = member.keys?.(() => clock.now());
      return l ? { ledger: l } : {};
    };
    const accounts = new CrowdedPerDiemAccounts({ client, hmacKey, now: () => clock.now(), ...ledger() });
    const cards = new CrowdedMemberCards({ client, hmacKey, now: () => clock.now(), ...ledger() });
    const bindingMode = member.binding ?? 'sandbox';
    if (bindingMode === 'live') member.warn?.(LIVE_BINDING_WARNING);
    for (const [capability, adapter] of [['member-account', accounts], ['member-card', cards]] as const) {
      simulators.registry.register(capability, CROWDED_PROVIDER, () => adapter);
      for (const market of ['US', 'IL'] as const) simulators.registry.bind({ capability, market, provider: CROWDED_PROVIDER, mode: bindingMode });
    }
    providers['member-account'] = 'crowded';
  }
  // The marketplace and identity ports (T-0042). Each is bound in sandbox mode, whatever the base URL: going live is a
  // provider_binding approval (T-0043), not an env switch. Both markets share one adapter instance.
  const bindBoth = <P>(capability: string, provider: string, adapter: P, webhook?: { secrets: readonly string[] }): void => {
    simulators.registry.register(capability, provider, () => adapter);
    for (const market of ['US', 'IL'] as const) simulators.registry.bind({ capability, market, provider, mode: 'sandbox', ...(webhook ? { webhook: Object.freeze({ secrets: webhook.secrets }) } : {}) });
  };
  const events = overrides.events;
  if (events) {
    const sink = metrics ? guarded(metrics) : undefined;
    const store = events.store((errorClass) => {
      sink?.put({ 'webhook.claim_failed': 1 });
      events.warn?.(`A webhook delivery could not be claimed (${loggedClass(errorClass)})`);
    });
    bindBoth('events', events.provider, new InHouseEvents({ store, secrets: events.secrets(clock), transport: events.transport, clock }));
    providers.events = events.provider;
  }
  const esim = overrides.esim;
  if (esim) {
    const adapter: EsimPort = new AiraloEsimAdapter({
      clientId: esim.clientId.reveal(),
      clientSecret: esim.clientSecret.reveal(),
      baseUrl: requireHttps('Airalo', esim.baseUrl),
      clock,
      ...(esim.fetch ? { fetch: esim.fetch } : {}),
    });
    bindBoth('esim', 'airalo', adapter);
    providers.esim = 'airalo';
  }
  const insurance = overrides.insurance;
  if (insurance) {
    const adapter: InsurancePort = new CoverGeniusInsuranceAdapter({
      partnerCode: insurance.partnerCode.reveal(),
      apiKey: insurance.apiKey.reveal(),
      apiSecret: insurance.apiSecret.reveal(),
      products: insurance.products,
      disclosures: insurance.disclosures,
      baseUrl: requireHttps('Cover Genius', insurance.baseUrl),
      clock,
      ...(insurance.fetch ? { fetch: insurance.fetch } : {}),
    });
    bindBoth('insurance', 'cover-genius', adapter);
    providers.insurance = 'cover-genius';
  }
  const orgIdp = overrides.orgIdp;
  if (orgIdp) {
    const adapter: OrgIdPPort = new WorkOsOrgIdPAdapter({
      clientId: orgIdp.clientId.reveal(),
      apiKey: orgIdp.apiKey.reveal(),
      webhookSecret: orgIdp.webhookSecret.reveal(),
      orgs: orgIdp.orgs ?? {},
      clock,
      // T-1134: a running environment (APP_ENV set and not test or development) never boots WorkOS on a fixed clock.
      requireRealClock: overrides.appEnv !== undefined && overrides.appEnv !== 'test' && overrides.appEnv !== 'development',
      ...(orgIdp.fetch ? { fetch: orgIdp.fetch } : {}),
    });
    bindBoth('org-idp', 'workos', adapter);
    providers['org-idp'] = 'workos';
  }
  const federated = overrides.federatedIdp;
  if (federated) {
    // Apple and Google together or not at all: a half-built pair fails closed here as well as in the config.
    if (!federated.apple || !federated.google) throw new Error('federated-idp needs both Apple and Google credentials (auth.social.enabled is both or neither)');
    const transport = federated.fetch ? { fetch: federated.fetch } : {};
    const apple = new AppleFederatedIdPAdapter({
      clientId: federated.apple.clientId.reveal(),
      teamId: federated.apple.teamId.reveal(),
      keyId: federated.apple.keyId.reveal(),
      privateKeyPem: federated.apple.privateKey.reveal(),
      clock,
      ...transport,
    });
    const google = new GoogleFederatedIdPAdapter({ clientId: federated.google.clientId.reveal(), clientSecret: federated.google.clientSecret.reveal(), clock, ...transport });
    bindBoth('federated-idp', 'oidc', new FederatedIdPRouter({ apple, google }));
    providers['federated-idp'] = 'oidc';
  }
  // Crowded backs `funding` alone (T-1453); billing stays on the simulator.
  const fundingOverride = overrides.funding;
  if (fundingOverride?.provider === 'crowded') {
    const bindingMode = fundingOverride.binding ?? 'sandbox';
    const client = new CrowdedClient({ baseUrl: fundingOverride.baseUrl, token: fundingOverride.token.reveal(), ...(fundingOverride.fetch ? { fetch: fundingOverride.fetch } : {}) });
    const ledger = fundingOverride.keys?.(() => clock.now());
    // A hosted load's key claim must survive a restart, so production refuses the in-memory fallback.
    if (!ledger && overrides.appEnv === 'prod') throw new Error('Crowded funding needs a durable key ledger in prod');
    const hosted = new CrowdedHostedFunding({ client, hmacKey: fundingOverride.hmacKey.reveal(), achHoldDays: fundingOverride.achHoldDays, ...(fundingOverride.pageTtlMinutes !== undefined ? { pageTtlMs: fundingOverride.pageTtlMinutes * 60_000 } : {}), redirectHosts: fundingOverride.redirectHosts, ...(fundingOverride.embedHosts ? { embedHosts: fundingOverride.embedHosts } : {}), now: () => clock.now(), ...(ledger ? { ledger } : {}) });
    if (bindingMode === 'live') fundingOverride.warn?.(LIVE_BINDING_WARNING);
    simulators.registry.register('funding', CROWDED_PROVIDER, () => hosted);
    for (const market of ['US', 'IL'] as const) simulators.registry.bind({ capability: 'funding', market, provider: CROWDED_PROVIDER, mode: bindingMode });
    providers.funding = 'crowded';
  }
  // Stripe backs funding and billing together (T-0041), in sandbox mode like the rest.
  const stripe = fundingOverride?.provider === 'stripe' ? fundingOverride : undefined;
  if (stripe) {
    const secrets: readonly string[] = Object.freeze(stripe.webhookSecrets.map((s) => s.reveal())); // frozen, shared by both markets (T-1025)
    const [webhookSecret] = secrets;
    if (webhookSecret === undefined) throw new Error('Stripe needs a webhook secret');
    const transport = stripe.fetch ? { fetch: stripe.fetch } : {};
    const shared = { secretKey: stripe.secretKey.reveal(), webhookSecret, clock, ...transport };
    const funding: FundingPort = new StripeFundingAdapter(shared);
    const billing: BillingPort = new StripeBillingAdapter({ ...shared, planProducts: { ...stripe.planProducts } });
    // T-0771 slice 3: each binding declares the secrets its webhooks verify with, and the rotation wrapper reads them back from
    // the binding (both markets share one adapter and one list, so one read per capability). The adapter itself still takes
    // only the first secret above: it is built before any binding exists.
    bindBoth('funding', 'stripe', funding, { secrets });
    bindBoth('billing', 'stripe', billing, { secrets });
    acceptPreviousSecrets(funding, simulators.registry.bindingFor('funding', 'US')?.webhook?.secrets ?? [], clock);
    acceptPreviousSecrets(billing, simulators.registry.bindingFor('billing', 'US')?.webhook?.secrets ?? [], clock);
    providers.funding = 'stripe';
  }
  // Notification channels (T-0041): one router over the vendors chosen, the simulator for every other channel.
  const routes: Partial<Record<Channel, NotifyPort>> = {};
  const sms = overrides.notifySms;
  if (sms?.provider === 'eum-sms') {
    routes.sms = new EumSmsNotifyAdapter({
      client: sms.client ?? createEumSmsClient({ region: sms.region }),
      originationIdentity: sms.originationIdentity,
      templates: { ...sms.templates },
      ...(sms.configurationSet ? { configurationSet: sms.configurationSet } : {}),
      ...(sms.deliveryStatus ? { deliveryStatus: sms.deliveryStatus } : {}),
    });
    providers['notify-sms'] = 'eum-sms';
  } else if (sms) {
    routes.sms = new TwilioNotifyAdapter({
      accountSid: sms.accountSid.reveal(),
      authToken: sms.authToken.reveal(),
      from: { sms: sms.from },
      templates: { ...sms.templates },
      ...(sms.fetch ? { fetch: sms.fetch } : {}),
    });
    providers['notify-sms'] = 'twilio';
  }
  const email = overrides.notifyEmail;
  if (email?.provider === 'ses') {
    routes.email = new SesNotifyAdapter({
      client: email.client ?? createSesClient({ region: email.region }),
      from: email.from,
      templates: { ...email.templates },
      ...(email.configurationSet ? { configurationSet: email.configurationSet } : {}),
      ...(email.deliveryStatus ? { deliveryStatus: email.deliveryStatus } : {}),
    });
    providers['notify-email'] = 'ses';
  } else if (email) {
    routes.email = new PostmarkNotifyAdapter({
      serverToken: email.serverToken.reveal(),
      from: email.from,
      templates: { ...email.templates },
      ...(email.fetch ? { fetch: email.fetch } : {}),
    });
    providers['notify-email'] = 'postmark';
  }
  const push = overrides.notifyPush;
  if (push) {
    routes.push = new ExpoPushNotifyAdapter({ accessToken: push.accessToken.reveal(), templates: { ...push.templates }, ...(push.fetch ? { fetch: push.fetch } : {}) });
    providers['notify-push'] = 'expo';
  }
  if (Object.keys(routes).length > 0) bindBoth('notify', 'notify-router', new NotifyChannelRouter(routes, simulators.simulators.notify));
  const authPasskey = overrides.authPasskey;
  const authOtp = overrides.authOtp;
  if (authPasskey || authOtp) {
    if (authOtp && (sms?.provider !== 'eum-sms' || !routes.sms)) throw new Error('PROVIDER_AUTH_OTP=eum-sms needs PROVIDER_NOTIFY_SMS=eum-sms');
    const passkeyLeg = authPasskey ? new WebAuthnPasskeyAdapter({ rpId: authPasskey.rpId, rpName: AUTH_RP_NAME, origins: authPasskey.origins, clock }) : simulators.simulators.auth;
    const otpSink = metrics ? guarded(metrics) : undefined;
    const otpLeg = authOtp && routes.sms ? new SmsOtpLeg({ sms: routes.sms, store: authOtp.store, clock, hash: (id, code) => authOtp.hash(id, code), allowedPrefixes: authOtp.allowedPrefixes, phoneDailyCap: authOtp.phoneDailyCap, hourlyCeiling: authOtp.hourlyCeiling, ...(otpSink ? { onCeilingRefused: () => otpSink.authOtpCeilingRefused() } : {}) }) : simulators.simulators.auth;
    const composite: AuthPort = new CompositeAuthPort({ otp: otpLeg, passkey: passkeyLeg });
    const provider = authOtp ? (authPasskey ? 'eum-sms+webauthn' : 'eum-sms+sim') : AUTH_COMPOSITE_PROVIDER;
    simulators.registry.register('auth', provider, () => composite);
    // Never through `bindBoth` for the sim case, and `sandbox` (as every vendor binding) only when BOTH legs are real: a simulated leg accepts one
    // fixed code for every phone number (OTP) or any credential it is shown (passkey), so production must keep refusing to boot on the port
    // (T-1176, `assertAuthNotSimulated`). The mode is read from the whole port, never from a leg: a real leg does not make the port real.
    const mode = authOtp && authPasskey ? 'sandbox' : 'sim';
    for (const market of ['US', 'IL'] as const) simulators.registry.bind({ capability: 'auth', market, provider, mode });
    if (authPasskey) providers['auth-passkey'] = 'webauthn';
    if (authOtp) providers['auth-otp'] = 'eum-sms';
  }
  // T-1506: the staff binding is its own adapter instance (its own consumed-challenge memory), never the member one.
  const staffPasskey = overrides.staffAuthPasskey;
  const staffAuthPort: StaffAuthPort = staffPasskey
    ? new WebAuthnPasskeyAdapter({ rpId: staffPasskey.rpId, rpName: STAFF_AUTH_RP_NAME, origins: staffPasskey.origins, clock })
    : new AuthSimulator(clock); // its own instance: the member simulator's challenges and OTPs are never the staff port's
  if (staffPasskey) providers['staff-auth-passkey'] = 'webauthn';
  // T-1195: the second FX provider. With the flag off (or no list) the single simulator binding above stands, untouched.
  const fxChoice = overrides.fxProviders;
  if (fxChoice !== undefined || overrides.fxSecondProvider === true) {
    providers.fx = 'simulator';
    providers['fx-second-provider'] = overrides.fxSecondProvider === true ? 'on' : 'off';
  }
  if (overrides.fxSecondProvider === true && fxChoice) {
    // Validated again here: a caller that skipped the config still crashes on boot, with no default and no fallback.
    const { names, mode } = parseFxProviders(fxChoice.names.join(','), fxChoice.mode) ?? fxChoice;
    const sink = metrics ? guarded(metrics) : undefined;
    // Each member is metered under its own name before the router exists, so an outage the fallback hides is still counted once.
    const members = names.map((name) => {
      const member = simulators.fxProviders[name as FxSecondProvider];
      return sink ? meterPort(member, 'fx', name, sink) : member;
    });
    const router = new FxRouter(members, { mode });
    // Mode `sim` while any member is a simulator (all are), so the production guard refuses a boot with fx.enabled or fx.secondProvider on.
    simulators.registry.register('fx', FX_ROUTER_PROVIDER, () => router);
    for (const market of ['US', 'IL'] as const) simulators.registry.bind({ capability: 'fx', market, provider: FX_ROUTER_PROVIDER, mode: 'sim' });
    providers.fx = names.join('_');
    providers['fx-mode'] = mode;
  }
  // T-1149: before metering wraps what resolve returns, so the check sees the bound objects themselves.
  assertNoRetiredBindings(overrides.appEnv, simulators.registry);
  // T-1475: in every environment, so a mis-shaped member-card binding stops the API and the worker at start, not every sweep.
  assertMemberCardBindings(simulators.registry);
  if (metrics) meterResolve(simulators.registry, metrics);
  return { registry: simulators.registry, simulators, providers, staffAuthPort };
}

/** What the staff passkey binding is: the four passkey methods, whether the WebAuthn adapter or the auth simulator (T-1506). */
export type StaffAuthPort = Pick<AuthPort, 'registrationOptions' | 'verifyRegistration' | 'authenticationOptions' | 'verifyAuthentication'>;

/**
 * T-1506: in production the staff passkey must be the WebAuthn adapter, not the simulator (which accepts any credential it is shown).
 * Outside production it does nothing. One line naming the key, never a value.
 */
export function assertStaffAuthNotSimulated(appEnv: string | undefined, built: { staffAuthPort: StaffAuthPort }): void {
  if (appEnv !== 'prod') return;
  if (built.staffAuthPort instanceof WebAuthnPasskeyAdapter) return;
  throw new Error('Production refuses to start: STAFF_AUTH_PASSKEY is sim, so staff passkeys would be simulated; set STAFF_AUTH_PASSKEY=webauthn with STAFF_AUTH_RP_ID and STAFF_AUTH_ORIGIN');
}

/**
 * What ADR-019 retired and production must never bind (T-1149): the three method-exists guards and the three Crowded adapter
 * classes. ONE list; a capability's binding is refused if it satisfies any entry (the guard, or `instanceof` the class), so a
 * composite that adds the methods later is caught too. The per-diem pieces (`MemberAccountPort`, `CrowdedPerDiemAccounts`,
 * `MemberCardPort`) are deliberately not here. Nothing is deleted: outside production these objects still bind.
 */
export const RETIRED_BINDINGS: readonly { readonly name: string; readonly port: string; readonly matches: (bound: unknown) => boolean }[] = Object.freeze([
  { name: 'isFundingAccountPort', port: 'FundingAccountPort', matches: isFundingAccountPort },
  { name: 'isMemberSubAccountPort', port: 'MemberSubAccountPort', matches: isMemberSubAccountPort },
  { name: 'isMirrorPort', port: 'MirrorPort', matches: isMirrorPort },
  { name: 'CrowdedMirror', port: 'MirrorPort', matches: (b: unknown) => b instanceof CrowdedMirror },
  { name: 'CrowdedMemberAccounts', port: 'FundingAccountPort', matches: (b: unknown) => b instanceof CrowdedMemberAccounts },
  { name: 'CrowdedMemberSubAccounts', port: 'MemberSubAccountPort', matches: (b: unknown) => b instanceof CrowdedMemberSubAccounts },
]);

/** Every capability the catalogue lists (`funding`, `billing`, `institution-banking`, ...) plus the two Crowded-only names bound outside it (`member-account`, `member-card`). The check sees only these: a binding under any other capability name would evade it. */
const BINDABLE_CAPABILITIES: readonly string[] = [...PORTS.map((p) => p.capability), 'member-account', 'member-card'];

/**
 * In production, throws one error naming each capability, market and retired entry (ADR-019); outside production it does nothing.
 * Pure over `registry.resolve`: it asks every capability in both markets and reads only what is bound. Never quotes a value.
 */
export function assertNoRetiredBindings(appEnv: string | undefined, registry: Pick<ProviderRegistry, 'bindingFor' | 'resolve'>): void {
  if (appEnv !== 'prod') return;
  const found: string[] = [];
  for (const capability of BINDABLE_CAPABILITIES) {
    for (const market of ['US', 'IL'] as const) {
      if (!registry.bindingFor(capability, market)) continue;
      const bound = registry.resolve<unknown>(capability, market);
      for (const entry of RETIRED_BINDINGS) if (entry.matches(bound)) found.push(`capability ${capability} (${market}) is bound to ${entry.name} (${entry.port})`);
    }
  }
  if (found.length > 0) throw new Error(`Production refuses to start: ${found.join('; ')}; ADR-019 retired these, and the per-diem accounts replace them`);
}

/**
 * T-1475: a bound `member-card` that is not a `MemberCardPort` (or has no `authorizations`, which `isMemberCardPort` does not check)
 * answers FEATURE_OFF to every card call and sweep, which no count or alarm sees. Throws ONE error naming each market and the
 * provider from the binding (config, not a secret); never quotes the bound value. A market with no binding is legal and skipped.
 */
export function assertMemberCardBindings(registry: Pick<ProviderRegistry, 'bindingFor' | 'resolve'>): void {
  const found: string[] = [];
  for (const market of ['US', 'IL'] as const) {
    const binding = registry.bindingFor('member-card', market);
    if (!binding) continue;
    const bound = registry.resolve<unknown>('member-card', market);
    if (!isMemberCardPort(bound)) found.push(`member-card (${market}) provider ${binding.provider} is not a MemberCardPort`);
    else if (typeof (bound as { authorizations?: unknown }).authorizations !== 'function') found.push(`member-card (${market}) provider ${binding.provider} has no authorizations`);
  }
  if (found.length > 0) throw new Error(`Refusing to start: ${found.join('; ')}; every card call would answer FEATURE_OFF`);
}

/** The slice of the API and worker config that picks the providers. */
export interface ProviderConfig {
  /** Only read to arm the retired-binding check (T-1149); the real config always has it. */
  APP_ENV?: string | undefined;
  PROVIDER_EVENTS?: 'sim' | 'in-house' | undefined;
  EVENTS_SECRET_PREFIX?: string | undefined;
  EVENTS_SECRET_KMS_KEY_ID?: string | undefined;
  AWS_REGION?: string | undefined;
  PROVIDER_INSTITUTION_BANKING: 'sim' | 'crowded';
  CROWDED_BASE_URL?: string | undefined;
  CROWDED_API_TOKEN?: Secret | undefined;
  CROWDED_WEBHOOK_SECRETS?: readonly Secret[] | undefined;
  /** `live` only when set explicitly; anything else, or nothing, is `sandbox`. */
  CROWDED_BINDING?: 'sandbox' | 'live' | undefined;
  /** T-1192: `sim` by default; `crowded` binds the per-diem and card adapters and needs CROWDED_BASE_URL, CROWDED_API_TOKEN and CROWDED_MEMBER_HMAC_KEY. */
  PROVIDER_MEMBER_ACCOUNT?: 'sim' | 'crowded' | undefined;
  CROWDED_MEMBER_HMAC_KEY?: Secret | undefined;
  /** T-1453: `PROVIDER_FUNDING=crowded` (below) also needs these three besides the URL and token, and PROVIDER_MEMBER_ACCOUNT=crowded. */
  CROWDED_FUNDING_HMAC_KEY?: Secret | undefined;
  CROWDED_ACH_HOLD_DAYS?: number | undefined;
  CROWDED_REDIRECT_HOSTS?: readonly string[] | undefined;
  /** T-1460: optional page lifetime in minutes; unset means nothing expires. */
  CROWDED_PAGE_TTL_MINUTES?: number | undefined;
  CROWDED_EMBED_HOSTS?: readonly string[] | undefined;
  /** T-0042: each defaults to `sim`; the config has refused a named adapter without its whole credential set. */
  PROVIDER_ESIM?: 'sim' | 'airalo' | undefined;
  AIRALO_BASE_URL?: string | undefined;
  AIRALO_CLIENT_ID?: Secret | undefined;
  AIRALO_CLIENT_SECRET?: Secret | undefined;
  PROVIDER_INSURANCE?: 'sim' | 'cover-genius' | undefined;
  COVER_GENIUS_BASE_URL?: string | undefined;
  COVER_GENIUS_PARTNER_CODE?: Secret | undefined;
  COVER_GENIUS_API_KEY?: Secret | undefined;
  COVER_GENIUS_API_SECRET?: Secret | undefined;
  COVER_GENIUS_PRODUCTS?: Record<string, CoverGeniusProduct> | undefined;
  COVER_GENIUS_LICENSED_ENTITY?: string | undefined;
  COVER_GENIUS_COMMISSION_DISCLOSURE?: string | undefined;
  PROVIDER_ORG_IDP?: 'sim' | 'workos' | undefined;
  WORKOS_CLIENT_ID?: Secret | undefined;
  WORKOS_API_KEY?: Secret | undefined;
  WORKOS_WEBHOOK_SECRET?: Secret | undefined;
  PROVIDER_FEDERATED_IDP?: 'sim' | 'oidc' | undefined;
  /** T-0041: each defaults to `sim`; the config has refused a named adapter without its whole credential set. */
  PROVIDER_FUNDING?: 'sim' | 'stripe' | 'crowded' | undefined;
  STRIPE_API_KEY?: Secret | undefined;
  STRIPE_WEBHOOK_SECRET?: readonly Secret[] | undefined;
  STRIPE_PLAN_PRODUCTS?: Record<string, string> | undefined;
  PROVIDER_NOTIFY_SMS?: 'sim' | 'twilio' | 'eum-sms' | undefined;
  TWILIO_ACCOUNT_SID?: Secret | undefined;
  TWILIO_AUTH_TOKEN?: Secret | undefined;
  TWILIO_FROM_SMS?: string | undefined;
  TWILIO_TEMPLATES?: Record<string, Record<'en' | 'he', string>> | undefined;
  PROVIDER_NOTIFY_EMAIL?: 'sim' | 'postmark' | 'ses' | undefined;
  POSTMARK_SERVER_TOKEN?: Secret | undefined;
  POSTMARK_FROM?: string | undefined;
  POSTMARK_TEMPLATES?: Record<string, Record<'en' | 'he', string>> | undefined;
  /** T-1152: plain values; the configuration sets are optional and outside the all-or-refused sets. */
  SES_REGION?: string | undefined;
  SES_FROM?: string | undefined;
  SES_CONFIGURATION_SET?: string | undefined;
  SES_TEMPLATES?: SesTemplates | undefined;
  EUM_REGION?: string | undefined;
  EUM_ORIGINATION_IDENTITY?: string | undefined;
  EUM_CONFIGURATION_SET?: string | undefined;
  /** T-1426, T-1427: a provider's events topic turns on the delivery status store for its adapter (needs MARKET and a Database). */
  SES_EVENTS_TOPIC_ARN?: string | undefined;
  EUM_EVENTS_TOPIC_ARN?: string | undefined;
  MARKET?: Market | undefined;
  EUM_SMS_TEMPLATES?: Record<string, Record<'en' | 'he', string>> | undefined;
  PROVIDER_NOTIFY_PUSH?: 'sim' | 'expo' | undefined;
  /** T-1212, T-1213: the passkey leg of `auth`; `webauthn` needs AUTH_RP_ID and AUTH_ORIGINS (the config has refused it without them). */
  PROVIDER_AUTH_PASSKEY?: 'sim' | 'webauthn' | undefined;
  AUTH_RP_ID?: string | undefined;
  AUTH_ORIGINS?: string | undefined;
  /** T-1692: the one-time-code leg of `auth`; `eum-sms` needs the End User Messaging SMS keys (the config has refused it without them). */
  PROVIDER_AUTH_OTP?: 'sim' | 'eum-sms' | undefined;
  AUTH_OTP_ALLOWED_PREFIXES?: readonly string[] | undefined;
  AUTH_OTP_PHONE_DAILY_CAP?: number | undefined;
  AUTH_OTP_HOURLY_CEILING?: number | undefined;
  /** The keys the code hash and the sealed phone use; both processes have them. */
  PII_DATA_KEY?: Secret | undefined;
  PII_INDEX_KEY?: Secret | undefined;
  /** T-1506: the staff passkey, the same shape. */
  STAFF_AUTH_PASSKEY?: 'sim' | 'webauthn' | undefined;
  STAFF_AUTH_RP_ID?: string | undefined;
  STAFF_AUTH_ORIGIN?: string | undefined;
  /** T-1195: plain names, checked by `parseFxProviders`; both unset is the single provider. */
  FX_PROVIDERS?: string | undefined;
  FX_PROVIDER_MODE?: string | undefined;
  EXPO_ACCESS_TOKEN?: Secret | undefined;
  EXPO_TEMPLATES?: ExpoPushOptions['templates'] | undefined;
  APPLE_CLIENT_ID?: Secret | undefined;
  APPLE_TEAM_ID?: Secret | undefined;
  APPLE_KEY_ID?: Secret | undefined;
  APPLE_PRIVATE_KEY?: Secret | undefined;
  GOOGLE_CLIENT_ID?: Secret | undefined;
  GOOGLE_CLIENT_SECRET?: Secret | undefined;
}

/** Names of the keys a chosen adapter is missing; the config refuses this earlier, so reaching it is a caller that skipped the config. */
const needs = (choice: string, have: Record<string, unknown>): string => {
  const missing = Object.keys(have).filter((k) => have[k] === undefined);
  return `${choice} needs ${missing.join(', ')}`;
};

/** The Stripe override (funding and billing together), or `undefined` when the config does not bind Stripe (the one place the choice is read, T-0771 slice 3). */
function stripeOverride(config: ProviderConfig, transport: { fetch?: typeof globalThis.fetch }): StripeOverride | undefined {
  if (config.PROVIDER_FUNDING !== 'stripe') return undefined;
  const { STRIPE_API_KEY: secretKey, STRIPE_WEBHOOK_SECRET: webhookSecrets, STRIPE_PLAN_PRODUCTS: planProducts } = config;
  if (!secretKey || !webhookSecrets || !planProducts) throw new Error(needs('PROVIDER_FUNDING=stripe', { STRIPE_API_KEY: secretKey, STRIPE_WEBHOOK_SECRET: webhookSecrets, STRIPE_PLAN_PRODUCTS: planProducts }));
  return { provider: 'stripe', secretKey, webhookSecrets, planProducts, ...transport };
}

/**
 * The delivery status reads for one notify provider (T-1427, T-1154 D9), built only where its events topic is configured. The store maps the vendor
 * id itself (D2). Fails closed, naming the key and never a value: a topic needs the market the rows belong to and a Database, not a bare SqlClient.
 */
function deliveryStatusFor(arnKey: string, config: ProviderConfig, db: SqlClient, provider: 'ses' | 'eum-sms'): { latest(messageId: string): Promise<Delivery | undefined> } {
  if (!config.MARKET) throw new Error(`${arnKey} needs MARKET`);
  if (!('transaction' in db)) throw new Error(`${arnKey} needs a Database to read delivery status through`);
  return new DeliveryStatusStore(db as Database, config.MARKET).forProvider(provider);
}

/** The overrides for the marketplace and identity ports a config chooses. Fails closed, naming keys and never a value. */
function marketplaceOverrides(config: ProviderConfig, db: SqlClient, fetch?: typeof globalThis.fetch): RegistryOverrides {
  const out: RegistryOverrides = {};
  const transport = fetch ? { fetch } : {};
  if (config.PROVIDER_ESIM === 'airalo') {
    const { AIRALO_BASE_URL: baseUrl, AIRALO_CLIENT_ID: clientId, AIRALO_CLIENT_SECRET: clientSecret } = config;
    if (!baseUrl || !clientId || !clientSecret) throw new Error(needs('PROVIDER_ESIM=airalo', { AIRALO_BASE_URL: baseUrl, AIRALO_CLIENT_ID: clientId, AIRALO_CLIENT_SECRET: clientSecret }));
    out.esim = { provider: 'airalo', baseUrl, clientId, clientSecret, ...transport };
  }
  if (config.PROVIDER_INSURANCE === 'cover-genius') {
    const { COVER_GENIUS_BASE_URL: baseUrl, COVER_GENIUS_PARTNER_CODE: partnerCode, COVER_GENIUS_API_KEY: apiKey, COVER_GENIUS_API_SECRET: apiSecret } = config;
    const { COVER_GENIUS_PRODUCTS: products, COVER_GENIUS_LICENSED_ENTITY: licensedEntity, COVER_GENIUS_COMMISSION_DISCLOSURE: commissionDisclosure } = config;
    if (!baseUrl || !partnerCode || !apiKey || !apiSecret || !products || !licensedEntity || !commissionDisclosure) {
      throw new Error(
        needs('PROVIDER_INSURANCE=cover-genius', {
          COVER_GENIUS_BASE_URL: baseUrl,
          COVER_GENIUS_PARTNER_CODE: partnerCode,
          COVER_GENIUS_API_KEY: apiKey,
          COVER_GENIUS_API_SECRET: apiSecret,
          COVER_GENIUS_PRODUCTS: products,
          COVER_GENIUS_LICENSED_ENTITY: licensedEntity,
          COVER_GENIUS_COMMISSION_DISCLOSURE: commissionDisclosure,
        }),
      );
    }
    out.insurance = { provider: 'cover-genius', baseUrl, partnerCode, apiKey, apiSecret, products, disclosures: { licensedEntity, commissionDisclosure }, ...transport };
  }
  if (config.PROVIDER_ORG_IDP === 'workos') {
    const { WORKOS_CLIENT_ID: clientId, WORKOS_API_KEY: apiKey, WORKOS_WEBHOOK_SECRET: webhookSecret } = config;
    if (!clientId || !apiKey || !webhookSecret) throw new Error(needs('PROVIDER_ORG_IDP=workos', { WORKOS_CLIENT_ID: clientId, WORKOS_API_KEY: apiKey, WORKOS_WEBHOOK_SECRET: webhookSecret }));
    out.orgIdp = { provider: 'workos', clientId, apiKey, webhookSecret, ...transport };
  }
  if (config.PROVIDER_FEDERATED_IDP === 'oidc') {
    const { APPLE_CLIENT_ID: appleClient, APPLE_TEAM_ID: teamId, APPLE_KEY_ID: keyId, APPLE_PRIVATE_KEY: privateKey, GOOGLE_CLIENT_ID: googleClient, GOOGLE_CLIENT_SECRET: googleSecret } = config;
    if (!appleClient || !teamId || !keyId || !privateKey || !googleClient || !googleSecret) {
      throw new Error(
        needs('PROVIDER_FEDERATED_IDP=oidc (Apple and Google come together)', {
          APPLE_CLIENT_ID: appleClient,
          APPLE_TEAM_ID: teamId,
          APPLE_KEY_ID: keyId,
          APPLE_PRIVATE_KEY: privateKey,
          GOOGLE_CLIENT_ID: googleClient,
          GOOGLE_CLIENT_SECRET: googleSecret,
        }),
      );
    }
    out.federatedIdp = { provider: 'oidc', apple: { clientId: appleClient, teamId, keyId, privateKey }, google: { clientId: googleClient, clientSecret: googleSecret }, ...transport };
  }
  const funding = stripeOverride(config, transport);
  if (funding) out.funding = funding;
  if (config.PROVIDER_NOTIFY_SMS === 'twilio') {
    const { TWILIO_ACCOUNT_SID: accountSid, TWILIO_AUTH_TOKEN: authToken, TWILIO_FROM_SMS: from, TWILIO_TEMPLATES: templates } = config;
    if (!accountSid || !authToken || !from || !templates) throw new Error(needs('PROVIDER_NOTIFY_SMS=twilio', { TWILIO_ACCOUNT_SID: accountSid, TWILIO_AUTH_TOKEN: authToken, TWILIO_FROM_SMS: from, TWILIO_TEMPLATES: templates }));
    out.notifySms = { provider: 'twilio', accountSid, authToken, from, templates, ...transport };
  }
  if (config.PROVIDER_NOTIFY_EMAIL === 'postmark') {
    const { POSTMARK_SERVER_TOKEN: serverToken, POSTMARK_FROM: from, POSTMARK_TEMPLATES: templates } = config;
    if (!serverToken || !from || !templates) throw new Error(needs('PROVIDER_NOTIFY_EMAIL=postmark', { POSTMARK_SERVER_TOKEN: serverToken, POSTMARK_FROM: from, POSTMARK_TEMPLATES: templates }));
    out.notifyEmail = { provider: 'postmark', serverToken, from, templates, ...transport };
  }
  if (config.PROVIDER_NOTIFY_SMS === 'eum-sms') {
    const { EUM_REGION: region, EUM_ORIGINATION_IDENTITY: originationIdentity, EUM_SMS_TEMPLATES: templates, EUM_CONFIGURATION_SET: configurationSet } = config;
    if (!region || !originationIdentity || !templates) throw new Error(needs('PROVIDER_NOTIFY_SMS=eum-sms', { EUM_REGION: region, EUM_ORIGINATION_IDENTITY: originationIdentity, EUM_SMS_TEMPLATES: templates }));
    const deliveryStatus = config.EUM_EVENTS_TOPIC_ARN ? deliveryStatusFor('EUM_EVENTS_TOPIC_ARN', config, db, 'eum-sms') : undefined;
    out.notifySms = { provider: 'eum-sms', region, originationIdentity, templates, ...(configurationSet ? { configurationSet } : {}), ...(deliveryStatus ? { deliveryStatus } : {}) };
  }
  if (config.PROVIDER_NOTIFY_EMAIL === 'ses') {
    const { SES_REGION: region, SES_FROM: from, SES_TEMPLATES: templates, SES_CONFIGURATION_SET: configurationSet } = config;
    if (!region || !from || !templates) throw new Error(needs('PROVIDER_NOTIFY_EMAIL=ses', { SES_REGION: region, SES_FROM: from, SES_TEMPLATES: templates }));
    const deliveryStatus = config.SES_EVENTS_TOPIC_ARN ? deliveryStatusFor('SES_EVENTS_TOPIC_ARN', config, db, 'ses') : undefined;
    out.notifyEmail = { provider: 'ses', region, from, templates, ...(configurationSet ? { configurationSet } : {}), ...(deliveryStatus ? { deliveryStatus } : {}) };
  }
  if (config.PROVIDER_NOTIFY_PUSH === 'expo') {
    const { EXPO_ACCESS_TOKEN: accessToken, EXPO_TEMPLATES: templates } = config;
    if (!accessToken || !templates) throw new Error(needs('PROVIDER_NOTIFY_PUSH=expo', { EXPO_ACCESS_TOKEN: accessToken, EXPO_TEMPLATES: templates }));
    out.notifyPush = { provider: 'expo', accessToken, templates, ...transport };
  }
  return out;
}

/**
 * T-1692: the one-time-code leg for `PROVIDER_AUTH_OTP=eum-sms`. Challenges live in Postgres; a code is hashed with the PII index key (HMAC-SHA256)
 * under the context `identity.otp_challenge.code:<otpId>`, so no new secret exists and a hash is good for its own challenge only.
 */
function authOtpOverride(config: ProviderConfig, db: SqlClient): AuthOtpOverride | undefined {
  if (config.PROVIDER_AUTH_OTP !== 'eum-sms') return undefined;
  const { PII_DATA_KEY: dataKey, PII_INDEX_KEY: indexKey, AUTH_OTP_ALLOWED_PREFIXES: allowedPrefixes, AUTH_OTP_PHONE_DAILY_CAP: phoneDailyCap, AUTH_OTP_HOURLY_CEILING: hourlyCeiling } = config;
  if (!dataKey || !indexKey || !allowedPrefixes || !phoneDailyCap || !hourlyCeiling) {
    throw new Error(needs('PROVIDER_AUTH_OTP=eum-sms', { PII_DATA_KEY: dataKey, PII_INDEX_KEY: indexKey, AUTH_OTP_ALLOWED_PREFIXES: allowedPrefixes, AUTH_OTP_PHONE_DAILY_CAP: phoneDailyCap, AUTH_OTP_HOURLY_CEILING: hourlyCeiling }));
  }
  const pii = createPiiCipher({ dataKey, indexKey });
  return { provider: 'eum-sms', allowedPrefixes, phoneDailyCap, hourlyCeiling, store: new PostgresOtpChallengeStore(db, pii), hash: (otpId, code) => pii.index(code, `identity.otp_challenge.code:${otpId}`) };
}

/**
 * The registry's overrides for a process's config, with the Crowded key ledger in Postgres so a restart loses no key. The config
 * has already refused a `crowded` choice without all three Crowded keys; the check here only narrows the types and fails closed.
 */
export function overridesFromConfig(config: ProviderConfig, db: SqlClient, warn?: (message: string) => void, fetch?: typeof globalThis.fetch): RegistryOverrides {
  // `fetch` is the transport for the marketplace and identity adapters (T-0042); tests inject a fake vendor, a process passes none.
  const passkey = authPasskeyConfig(config);
  const staffPasskey = staffAuthPasskeyConfig(config);
  const authOtp = authOtpOverride(config, db);
  const marketplace: RegistryOverrides = {
    ...marketplaceOverrides(config, db, fetch),
    ...(authOtp ? { authOtp } : {}),
    ...(passkey ? { authPasskey: { provider: 'webauthn', rpId: passkey.rpId, origins: passkey.origins } } : {}),
    ...(staffPasskey ? { staffAuthPasskey: { provider: 'webauthn', rpId: staffPasskey.rpId, origins: staffPasskey.origins } } : {}),
  };
  const events = eventsOverride(config, db, warn);
  if (events) marketplace.events = events;
  const institutionBanking = crowdedOverride(config, db, warn);
  const memberAccount = memberOverride(config, db, institutionBanking !== undefined ? undefined : warn, fetch);
  const crowdedFunding = fundingOverride(config, db, institutionBanking !== undefined || memberAccount !== undefined ? undefined : warn, fetch);
  const appEnv = config.APP_ENV ? { appEnv: config.APP_ENV } : {};
  const crowded = { ...(memberAccount ? { memberAccount } : {}), ...(crowdedFunding ? { funding: crowdedFunding } : {}) };
  const fxChoice = parseFxProviders(config.FX_PROVIDERS, config.FX_PROVIDER_MODE);
  const fx = fxChoice ? { fxProviders: fxChoice } : {};

  if (!institutionBanking) {
    // T-0771 slice 2: the warning reads whether a Crowded binding was declared, not the provider's name. A live setting for a
    // vendor that is not bound binds nothing; say so rather than accept it silently. Binding the per-diem adapters is a declaration too (T-1192).
    if (config.CROWDED_BINDING === 'live' && !memberAccount && !crowdedFunding) warn?.(IGNORED_LIVE_BINDING_WARNING);
    return { ...marketplace, ...crowded, ...fx, ...appEnv };
  }
  return { ...marketplace, institutionBanking, ...crowded, ...fx, ...appEnv };
}

/**
 * The in-house events override (T-1825) for `PROVIDER_EVENTS=in-house`: records in Postgres, signing secrets in Secrets Manager, and a
 * transport that connects to public addresses only. The API and the worker build it from the same keys. Names keys, never a value.
 */
function eventsOverride(config: ProviderConfig, db: SqlClient, warn?: (message: string) => void): InHouseEventsOverride | undefined {
  if (config.PROVIDER_EVENTS !== 'in-house') return undefined;
  const { EVENTS_SECRET_PREFIX: prefix, EVENTS_SECRET_KMS_KEY_ID: kmsKeyId, AWS_REGION: region } = config;
  if (!prefix || !kmsKeyId || !region) throw new Error(needs('PROVIDER_EVENTS=in-house', { EVENTS_SECRET_PREFIX: prefix, EVENTS_SECRET_KMS_KEY_ID: kmsKeyId, AWS_REGION: region }));
  if (!('transaction' in db)) throw new Error('PROVIDER_EVENTS=in-house needs a Database to keep its records in');
  return {
    provider: 'in-house',
    store: (onClaimFailed) => new PostgresWebhookStore(db as Database, { onClaimFailed }),
    secrets: (clock) => new SecretsManagerWebhookSecrets({ client: createSecretsManagerClient({ region }), prefix, kmsKeyId, clock }),
    transport: pinnedHttps({ resolve: async (host) => (await lookup(host, { all: true })).map((a) => a.address), isPublic: isPublicAddress }),
    ...(warn ? { warn } : {}),
  };
}

/** The Crowded banking override, or `undefined` when the config does not bind Crowded (the one place the choice is read). */
function crowdedOverride(config: ProviderConfig, db: SqlClient, warn?: (message: string) => void): CrowdedBankingOverride | undefined {
  if (config.PROVIDER_INSTITUTION_BANKING !== 'crowded') return undefined;
  const { CROWDED_BASE_URL: baseUrl, CROWDED_API_TOKEN: token, CROWDED_WEBHOOK_SECRETS: webhookSecrets } = config;
  if (!baseUrl || !token || !webhookSecrets) throw new Error('PROVIDER_INSTITUTION_BANKING=crowded needs CROWDED_BASE_URL, CROWDED_API_TOKEN and CROWDED_WEBHOOK_SECRETS');
  return { provider: 'crowded', baseUrl, token, webhookSecrets, binding: config.CROWDED_BINDING === 'live' ? 'live' : 'sandbox', ...(warn ? { warn } : {}), keys: (now) => new PostgresVendorKeyLedger(vendorKeyClient(db), CROWDED_PROVIDER, now) };
}

/** The Crowded per-diem and card override (T-1192), or `undefined` when the config does not bind it. Fails closed on a missing URL, token or key, naming them and never a value. */
function memberOverride(config: ProviderConfig, db: SqlClient, warn?: (message: string) => void, fetch?: typeof globalThis.fetch): CrowdedMemberOverride | undefined {
  if (config.PROVIDER_MEMBER_ACCOUNT !== 'crowded') return undefined;
  const { CROWDED_BASE_URL: baseUrl, CROWDED_API_TOKEN: token, CROWDED_MEMBER_HMAC_KEY: hmacKey } = config;
  if (!baseUrl || !token || !hmacKey) throw new Error(needs('PROVIDER_MEMBER_ACCOUNT=crowded', { CROWDED_BASE_URL: baseUrl, CROWDED_API_TOKEN: token, CROWDED_MEMBER_HMAC_KEY: hmacKey }));
  return { provider: 'crowded', baseUrl, token, hmacKey, binding: config.CROWDED_BINDING === 'live' ? 'live' : 'sandbox', ...(warn ? { warn } : {}), ...(fetch ? { fetch } : {}), keys: (now) => new PostgresVendorKeyLedger(vendorKeyClient(db), CROWDED_PROVIDER, now) };
}

/** The Crowded hosted-funding override (T-1453), or `undefined` when the config does not bind it. Fails closed on a missing key, naming it and never a value. */
function fundingOverride(config: ProviderConfig, db: SqlClient, warn?: (message: string) => void, fetch?: typeof globalThis.fetch): CrowdedFundingOverride | undefined {
  if (config.PROVIDER_FUNDING !== 'crowded') return undefined;
  const { CROWDED_BASE_URL: baseUrl, CROWDED_API_TOKEN: token, CROWDED_FUNDING_HMAC_KEY: hmacKey, CROWDED_ACH_HOLD_DAYS: achHoldDays, CROWDED_REDIRECT_HOSTS: redirectHosts } = config;
  if (!baseUrl || !token || !hmacKey || achHoldDays === undefined || !redirectHosts) throw new Error(needs('PROVIDER_FUNDING=crowded', { CROWDED_BASE_URL: baseUrl, CROWDED_API_TOKEN: token, CROWDED_FUNDING_HMAC_KEY: hmacKey, CROWDED_ACH_HOLD_DAYS: achHoldDays, CROWDED_REDIRECT_HOSTS: redirectHosts }));
  return { provider: 'crowded', baseUrl, token, hmacKey, achHoldDays, redirectHosts, ...(config.CROWDED_EMBED_HOSTS ? { embedHosts: config.CROWDED_EMBED_HOSTS } : {}), ...(config.CROWDED_PAGE_TTL_MINUTES !== undefined ? { pageTtlMinutes: config.CROWDED_PAGE_TTL_MINUTES } : {}), binding: config.CROWDED_BINDING === 'live' ? 'live' : 'sandbox', ...(warn ? { warn } : {}), ...(fetch ? { fetch } : {}), keys: (now) => new PostgresVendorKeyLedger(vendorKeyClient(db), CROWDED_PROVIDER, now) };
}

/** The Crowded webhook secrets the receiver verifies with: what the institution-banking binding carries, none when it carries none (every delivery is refused, as before). */
export function crowdedWebhookSecrets(registry: Pick<ProviderRegistry, 'bindingFor'>, market: Market): string[] {
  return [...(registry.bindingFor('institution-banking', market)?.webhook?.secrets ?? [])];
}
