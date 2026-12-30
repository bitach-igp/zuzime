// The API as a process (T-0021). Config first, so a missing value exits before anything opens; then
// the Postgres pool, the PII cipher, the identity repository, the provider registry and createApp,
// then listen. SIGTERM stops accepting, lets in-flight requests finish (up to DRAIN_MS) and closes
// the pool. Lifecycle lines go to stdout as JSON and carry no request data, member data or config
// values (constitution art. 9, AGENTS.md).
import { ApprovalService } from './approvals/service.ts';
import { roleStanding } from './approvals/standing.ts';
import { AuditService } from './audit/service.ts';
import { assertProdSimulatorsSafe, FlagService } from './flags/service.ts';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLogger, stdoutMetrics } from '@zuz/domain';
import type { JWK } from 'jose';
import { createApp } from './app.ts';
import { PostgresIdentityRepository } from './auth/pg-repository.ts';
import { importSigningKey } from './auth/tokens.ts';
import { assertDocumentKek, loadApiConfig, QUALIFICATION_EVIDENCE_FLAG, socialConfigured, wireOrgSso, type ApiConfig } from './config.ts';
import { createPiiCipher } from './crypto/pii.ts';
import { createPgDatabase, servicePoolOptions } from './pg.ts';
import { assertStaffAuthNotSimulated, createRegistry, crowdedWebhookSecrets, overridesFromConfig } from './registry.ts';
import { createServer } from './server.ts';
import { unsetWebOrigins } from './web-links.ts';

/** How long SIGTERM waits for in-flight requests; ECS gives 30 s before SIGKILL, so this leaves room. */
export const DRAIN_MS = 10_000;

export interface RunningApi {
  /** The port actually bound. */
  port: number;
  /** Stops accepting, drains in-flight requests (cut after `DRAIN_MS`), closes the pool. Idempotent. */
  shutdown(): Promise<void>;
}

/**
 * The staff SSO addresses (T-1814, REQ-AUTH-008), for both processes: with an institution directory and CONSOLE_WEB_ORIGIN, both are the
 * console's own, which relays the browser binding at each end. Otherwise both stay absent and the SSO operations answer FEATURE_OFF.
 * `createApp` checks them at boot (`validateOrgIdpConfig`).
 */
export function withSsoAddresses<T extends { orgs: Readonly<Record<string, unknown>> }>(orgIdp: T, consoleOrigin: string | undefined): T & { consoleUrl?: string; callbackUrl?: string } {
  if (!consoleOrigin || Object.keys(orgIdp.orgs).length === 0) return orgIdp;
  return { ...orgIdp, consoleUrl: `${consoleOrigin}/sso/return`, callbackUrl: `${consoleOrigin}/v1/sso/callback` };
}

/** The process logger before the config is known (boot failures, signals); once it is, `main` logs with its market. */
export const log = createLogger({ service: 'api' });

export async function main(env: Record<string, string | undefined>): Promise<RunningApi> {
  const config: ApiConfig = loadApiConfig(env); // throws ConfigError, naming every problem, before anything opens
  const logger = createLogger({ service: 'api', market: config.MARKET });
  // T-1803: in production an invite whose web origin is not usable is refused; the line names the key, never its value.
  const webOrigins = { memberApp: config.MEMBER_APP_URL, console: config.CONSOLE_WEB_ORIGIN };
  if (config.APP_ENV === 'prod' && config.SERVICE_ROLE === 'api') {
    for (const key of unsetWebOrigins(webOrigins)) logger('warning', { message: `${key} is not a bare https origin; the invites that link to it are refused` });
  }
  const db = createPgDatabase(config.DATABASE_URL, servicePoolOptions(config.DATABASE_POOL_MAX, config.SERVICE_ROLE));
  try {
    const pii = createPiiCipher({ dataKey: config.PII_DATA_KEY, indexKey: config.PII_INDEX_KEY });
    const signingKey = await importSigningKey(JSON.parse(config.JWT_SIGNING_KEY.reveal()) as JWK, config.JWT_SIGNING_KID);
    // The banking port's provider is chosen by config (T-0659); its idempotency keys live in Postgres so a restart loses none.
    // T-1118: the adapter's `orgs` and the app's `orgIdp` come from one record and must agree, or this throws before anything listens.
    const sso = wireOrgSso(config, overridesFromConfig(config, db, (message) => logger('warning', { message })));
    // T-1195: `fx.secondProvider` is read once, here, before the registry exists; turning it on or off takes effect at the next boot.
    const bootFlags = new FlagService(db, new ApprovalService(db, roleStanding), new AuditService(db), config.APP_ENV);
    const fxSecondProvider = sso.overrides.fxProviders !== undefined && (await bootFlags.isOn('fx.secondProvider')); // no list: the flag changes nothing, so no new query at boot
    const { registry, providers, staffAuthPort } = createRegistry(config.PROVIDER_MODE_DEFAULT, undefined, { ...sso.overrides, fxSecondProvider }, stdoutMetrics);
    // T-1506: the staff passkey is its own guard, checked first so a simulated staff binding names its own key.
    assertStaffAuthNotSimulated(config.APP_ENV, { staffAuthPort });
    // T-0043: prod may leave a port on its simulator only while every flag it gates is off (registry default and store).
    await assertProdSimulatorsSafe(config.APP_ENV, registry, config.MARKET, bootFlags);
    // T-1216: sealed evidence copies need DOCUMENT_KEK; with the flag on and no key a deployed process refuses to start, with no fallback.
    // Read only where there is no key and the environment is deployed: development and test never seal real evidence, and without a key
    // the app's sealer refuses every use anyway.
    if (config.DOCUMENT_KEK === undefined && (config.APP_ENV === 'preview' || config.APP_ENV === 'staging' || config.APP_ENV === 'prod')) assertDocumentKek(config, await bootFlags.isOn(QUALIFICATION_EVIDENCE_FLAG));
    const app = createApp({
      refuseFlagsOnSimulators: config.APP_ENV === 'prod', appEnv: config.APP_ENV,
      staffAuth: staffAuthPort,
      db,
      registry,
      market: config.MARKET,
      signingKey,
      issuer: config.TOKEN_ISSUER,
      webOrigins,
      identity: new PostgresIdentityRepository(db, pii),
      pii,
      ...(config.DOCUMENT_KEK ? { documentKek: config.DOCUMENT_KEK } : {}),
      ...(sso.orgIdp ? { orgIdp: withSsoAddresses(sso.orgIdp, config.CONSOLE_WEB_ORIGIN) } : {}),
      staffJwks: config.STAFF_JWKS,
      // The receiver at /webhooks/crowded verifies with these; with none (the simulator) it refuses every delivery.
      crowdedWebhookSecrets: crowdedWebhookSecrets(registry, config.MARKET),
      ...(config.RECIPIENT_CONTEXT_THRESHOLD_ILS_MINOR || config.RECIPIENT_CONTEXT_THRESHOLD_USD_MINOR
        ? { recipientContextThresholds: { ...(config.RECIPIENT_CONTEXT_THRESHOLD_ILS_MINOR ? { ILS: BigInt(config.RECIPIENT_CONTEXT_THRESHOLD_ILS_MINOR) } : {}), ...(config.RECIPIENT_CONTEXT_THRESHOLD_USD_MINOR ? { USD: BigInt(config.RECIPIENT_CONTEXT_THRESHOLD_USD_MINOR) } : {}) } }
        : {}),
      ...(config.SEND_WIZARD_ORGANIZATIONS ? { sendWizardOrganizations: config.SEND_WIZARD_ORGANIZATIONS } : {}),
      ...(config.INVITES_PER_PHONE !== undefined ? { invitesPerPhone: config.INVITES_PER_PHONE } : {}),
      // T-1426: delivery events bind only where their topic ARN is configured.
      ...(config.SES_EVENTS_TOPIC_ARN ? { sesEvents: { topicArn: config.SES_EVENTS_TOPIC_ARN } } : {}),
      ...(config.EUM_EVENTS_TOPIC_ARN ? { eumSmsEvents: { topicArn: config.EUM_EVENTS_TOPIC_ARN } } : {}),
      authCeremonyRatePerMinute: config.AUTH_CEREMONY_RATE_PER_MINUTE,
      // T-1916: only the simulator of development and test runs without SOCIAL_CALLBACK_URL (`socialConfigured`); it gets this API's own address.
      ...(socialConfigured(config) ? { social: { callbackUrl: config.SOCIAL_CALLBACK_URL ?? new URL('/auth/social/callback', config.TOKEN_ISSUER).href } } : {}),
      ...(config.REQUEST_LINK_WEB_ORIGIN ? { requestLinkWebOrigin: config.REQUEST_LINK_WEB_ORIGIN } : {}),
      ...(config.PAYMENT_RETURN_ORIGIN ? { paymentReturnOrigin: config.PAYMENT_RETURN_ORIGIN } : {}),
      perDiem: { crowdedBinding: config.CROWDED_BINDING, ...(config.PERDIEM_TEST_ENROLMENTS ? { enrolments: config.PERDIEM_TEST_ENROLMENTS } : {}) },
      ...(config.US_BANKING_SANDBOX_LINK ? { usBankingSandboxLink: config.US_BANKING_SANDBOX_LINK } : {}),
      ...(config.IMAGE_TAG ? { imageTag: config.IMAGE_TAG } : {}),
      ...(config.MEMBER_APP_URL ? { oauth: { consentUrl: `${config.MEMBER_APP_URL.replace(/\/$/, '')}/connect` } } : {}),
    });
    const server = createServer(app, { role: config.SERVICE_ROLE, log: logger });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.PORT, () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    logger('listening', { port, role: config.SERVICE_ROLE, mode: config.PROVIDER_MODE_DEFAULT, providers });
    let closing: Promise<void> | undefined;
    return {
      port,
      shutdown: () =>
        (closing ??= (async () => {
          logger('draining', { drainMs: DRAIN_MS });
          await drain(server, DRAIN_MS);
          await db.close();
          logger('stopped');
        })()),
    };
  } catch (e) {
    await db.close();
    throw e;
  }
}

/**
 * Stops accepting connections and resolves once every in-flight request has finished. Idle keep-alive
 * sockets close at once; a request still running after `ms` has its connection cut so shutdown always ends.
 */
export async function drain(server: http.Server, ms: number): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  if ((await Promise.race([closed, deadline])) === 'timeout') {
    server.closeAllConnections();
    await closed;
  }
  clearTimeout(timer);
}
