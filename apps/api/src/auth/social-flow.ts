// Sign in with Apple and Google through the browser (T-1916, REQ-AUTH-004): offered together or not at all, behind `auth.social.enabled`
// and a configured pair of providers. Passkeys stay the primary sign-in. Three steps, the state of a flow in identity.social_flow (T-1914):
//  - start: the app sends the S256 challenge of a verifier it keeps; the server mints the state and the nonce and answers the provider's URL.
//  - callback: the provider sends the browser back. The state is taken once, the provider's code is exchanged here (the port checks the id
//    token and its nonce) and the browser is sent to the ONE fixed app address with a one-time code, or with one of three plain outcomes.
//  - exchange: the code, the app's verifier and the device give the token pair. The code is taken first and stays spent.
// Only a member already linked to the subject comes in: no account is made, and no address is read or matched. The link is read again in the
// transaction that writes the session, under the account row (T-1889). The provider is asked with no transaction open and for a bounded time.
// No code, state, nonce, verifier, subject or token reaches a log line or an error.
import { randomBytes } from 'node:crypto';
import { DomainError, uuidv7 } from '@zuz/domain';
import { FederatedIdPError, type FederatedIdPPort, type FederatedProvider } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { clientIp, rateBucketOf } from '../client-ip.ts';
import { ok, route, type Handler, type HttpRequest } from '../http.ts';
import { isWellFormed } from '../institutions/staff-idp-link.ts';
import type { AuthEventSink } from './auth-events.ts';
import { recordSignIn } from './passkeys.ts';
import type { CeremonyRateLimiter } from './rate-limit.ts';
import type { IdentityRepository, SocialFlow } from './repository.ts';
import type { SocialLinks } from './social-links.ts';
import { SOCIAL_FLAG, SOCIAL_PROVIDERS } from './social.ts';
import type { TokenPair, TokenService } from './tokens.ts';

/** The one address the browser is sent on to: fixed, never from a request. */
export const SOCIAL_APP_ADDRESS = 'zuz://auth/social';
/** How long a provider call may take before it counts as an outage. */
export const PROVIDER_WAIT_MS = 10_000;
const CALLBACK_BUCKET = 'identity.auth_rate_bucket.social_callback';

/** 256 random bits; a code and an S256 challenge both have this form. */
const mint = (): string => randomBytes(32).toString('base64url');
const TOKEN_256 = /^[A-Za-z0-9_-]{43}$/;
/** RFC 7636: 43 to 128 unreserved characters. */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F]/;
/** The `error` values with an outcome of their own; any other is a refusal. */
const PROVIDER_ERRORS: ReadonlyMap<string, 'cancelled' | 'unavailable'> = new Map([
  ['access_denied', 'cancelled'],
  ['user_cancelled_authorize', 'cancelled'],
  ['server_error', 'unavailable'],
  ['temporarily_unavailable', 'unavailable'],
]);

const refused = (): DomainError => new DomainError('UNAUTHENTICATED', 'Sign-in refused');
const notLinked = (): DomainError => new DomainError('NOT_FOUND', 'No member is linked to this account; sign in with a passkey');
const bad = (m: string): DomainError => new DomainError('VALIDATION_FAILED', m);

export interface SocialFlowsDeps {
  flags: FeatureFlags;
  /** Resolved per call so a binding that fails to build only fails this feature. */
  port: () => FederatedIdPPort;
  identity: IdentityRepository;
  tokens: Pick<TokenService, 'issue'>;
  clock: { now(): Date };
  /** The same durable sink the passkey service emits to (T-1127), so a new device notifies the same way. */
  events: AuthEventSink;
  links: Pick<SocialLinks, 'sealFlowToken'>;
  /** The redirect address registered at both providers, from configuration. Undefined: not configured, so every operation is FEATURE_OFF. */
  callbackUrl: string | undefined;
  /** Default `PROVIDER_WAIT_MS`. */
  providerWaitMs?: number;
}

export class SocialFlows {
  private readonly d: SocialFlowsDeps;
  constructor(deps: SocialFlowsDeps) {
    this.d = deps;
  }

  /** Both providers, or none while the feature is off or not configured. */
  async providers(): Promise<{ providers: FederatedProvider[] }> {
    return { providers: (await this.redirectUri()) === undefined ? [] : [...SOCIAL_PROVIDERS] };
  }

  /** Every operation begins here; the callback and the exchange ask again, so a flow already started is refused while the flag is off. */
  async requireOn(): Promise<string> {
    const uri = await this.redirectUri();
    if (uri === undefined) throw new DomainError('FEATURE_OFF', 'Sign in with Apple and Google is not available');
    return uri;
  }

  private async redirectUri(): Promise<string | undefined> {
    return this.d.callbackUrl !== undefined && (await this.d.flags.isOn(SOCIAL_FLAG)) ? this.d.callbackUrl : undefined;
  }

  async start(input: { provider: FederatedProvider; deviceId: string; challenge: string }): Promise<{ url: string; expiresAt: string }> {
    const redirectUri = await this.requireOn();
    const [state, nonce] = [mint(), mint()];
    let url: string;
    try {
      url = (await this.bounded(() => this.d.port().authorizationUrl(input.provider, { state, nonce, redirectUri }))).url;
    } catch (e) {
      if (e instanceof FederatedIdPError) throw new DomainError('PROVIDER_UNAVAILABLE', 'Sign-in with this provider is unavailable; use your passkey');
      throw e;
    }
    const now = this.d.clock.now();
    return { url, expiresAt: await this.d.identity.saveSocialFlow({ ...input, flowId: uuidv7(now), state, nonce, mode: 'sign_in' }, now.toISOString()) };
  }

  /** The whole Location of the 302. Never throws once the feature is on. */
  async callback(q: { state?: string | undefined; code?: string | undefined; error?: string | undefined }): Promise<string> {
    const redirectUri = await this.requireOn();
    let outcome: string;
    try {
      const flow = q.state ? await this.d.identity.takeSocialState(q.state, this.now()) : undefined;
      outcome = flow ? await this.finish(flow, q, redirectUri) : 'error=refused';
      if (flow && outcome.startsWith('error=')) await this.d.identity.dropSocialFlow(flow.flowId);
    } catch (e) {
      // The class only: a message may carry a value.
      console.warn(JSON.stringify({ level: 'warn', event: 'auth.social_callback_internal', errorClass: e instanceof Error ? e.constructor.name : 'unknown' }));
      outcome = 'error=unavailable';
    }
    return `${SOCIAL_APP_ADDRESS}?${outcome}`;
  }

  private async finish(flow: SocialFlow, q: { code?: string | undefined; error?: string | undefined }, redirectUri: string): Promise<string> {
    if (q.error) return `error=${PROVIDER_ERRORS.get(q.error) ?? 'refused'}`;
    const providerCode = q.code;
    if (!providerCode || providerCode.length > 2048) return 'error=refused';
    let identity;
    try {
      identity = await this.bounded(() => this.d.port().exchangeCode(flow.provider, { code: providerCode, nonce: flow.nonce, redirectUri }));
    } catch (e) {
      // A declined code, a bad id token and a wrong nonce all read the same.
      if (e instanceof FederatedIdPError) return e.code === 'PROVIDER_UNAVAILABLE' ? 'error=unavailable' : 'error=refused';
      throw e;
    }
    const code = mint();
    // A link keeps the Apple token, sealed, for the revoke when it ends; a sign-in keeps none.
    const sealed = flow.mode === 'link' && flow.provider === 'apple' && identity.refreshToken ? { refreshTokenSealed: this.d.links.sealFlowToken(identity.refreshToken) } : {};
    return (await this.d.identity.saveSocialCode(flow.flowId, { code, subject: identity.subject, ...sealed }, this.now())) ? `code=${code}` : 'error=refused';
  }

  /**
   * The code for a session. One refusal for an unknown, spent or expired code, a wrong verifier or device, a link flow and a closed account;
   * NOT_FOUND only after a sign-in that was proven, for a subject no member is linked to.
   */
  async exchange(input: { code: string; verifier: string; deviceId: string }): Promise<{ tokens: TokenPair }> {
    await this.requireOn();
    const { identity } = this.d;
    const taken = await identity.takeSocialCode({ ...input, mode: 'sign_in' }, this.now());
    if (!taken) throw refused();
    const partyId = await identity.findSocialLink(taken.provider, taken.subject);
    if (!partyId) throw notLinked();
    const user = await identity.findUser(partyId);
    if (!user || user.status === 'closed') throw refused();
    await recordSignIn(identity, this.d.events, partyId, input.deviceId, this.now());
    try {
      const tokens = await this.d.tokens.issue({ partyId, deviceId: input.deviceId }, async (tx) => {
        if ((await tx.findSocialLink(taken.provider, taken.subject)) !== partyId) throw notLinked();
      });
      return { tokens };
    } catch (e) {
      throw e instanceof DomainError && e.code === 'UNAUTHENTICATED' ? refused() : e;
    }
  }

  private now(): string {
    return this.d.clock.now().toISOString();
  }

  /** `call`, or an outage once the time is up. The call itself is not cancelled: its late answer is dropped. */
  private async bounded<T>(call: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new FederatedIdPError('PROVIDER_UNAVAILABLE', 'The provider did not answer in time')), this.d.providerWaitMs ?? PROVIDER_WAIT_MS);
    });
    try {
      return await Promise.race([call(), late]);
    } finally {
      clearTimeout(timer);
    }
  }
}

const bodyOf = (req: HttpRequest): Record<string, unknown> => (typeof req.body === 'object' && req.body !== null ? (req.body as Record<string, unknown>) : {});
const deviceIdOf = (v: unknown): string => {
  if (typeof v !== 'string' || v.length < 1 || v.length > 128 || CONTROL.test(v) || !isWellFormed(v)) throw bad('deviceId is required: 1 to 128 characters, without control characters');
  return v;
};
const matching = (v: unknown, form: RegExp, message: string): string => {
  if (typeof v !== 'string' || !form.test(v)) throw bad(message);
  return v;
};

export function socialHandlers(social: SocialFlows, rate: CeremonyRateLimiter): Record<string, Handler> {
  return {
    listSocialProviders: route(async () => ok(await social.providers())),
    startSocialSignIn: route(async (req) => {
      await social.requireOn();
      await rate.check(req);
      const b = bodyOf(req);
      const provider = SOCIAL_PROVIDERS.find((p) => p === b['provider']);
      if (!provider) throw bad('provider must be apple or google');
      return ok(await social.start({ provider, deviceId: deviceIdOf(b['deviceId']), challenge: matching(b['challenge'], TOKEN_256, 'challenge must be the 43-character base64url SHA-256 of the verifier') }));
    }),
    socialCallback: route(async (req) => {
      await social.requireOn();
      const address = clientIp(req);
      if (address !== undefined) await rate.checkKey(rateBucketOf(address), CALLBACK_BUCKET, req.now, 'Too many sign-in attempts from this network; try again in a minute');
      const location = await social.callback({ state: req.query['state'], code: req.query['code'], error: req.query['error'] });
      return { status: 302, headers: { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } };
    }),
    exchangeSocialSignIn: route(async (req) => {
      await social.requireOn();
      await rate.check(req);
      const b = bodyOf(req);
      return ok(
        await social.exchange({
          code: matching(b['code'], TOKEN_256, 'code is required: 43 characters'),
          verifier: matching(b['verifier'], VERIFIER, 'verifier is required: 43 to 128 unreserved characters'),
          deviceId: deviceIdOf(b['deviceId']),
        }),
      );
    }),
  };
}
