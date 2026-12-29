// T-0659 (REQ-INS-022, REQ-INS-025): the provider registry a process runs on. `sim` binds every port to the
// simulators; a per-port override binds `institution-banking` to the Crowded adapter and nothing else.
import { InHouseEvents, PinnedHttpsError, SecretsManagerWebhookSecrets, AiraloEsimAdapter, WebAuthnPasskeyAdapter, FakeStripe, StripeBillingAdapter, StripeFundingAdapter, FederatedIdPRouter, AppleFederatedIdPAdapter, CoverGeniusInsuranceAdapter, GoogleFederatedIdPAdapter, WorkOsOrgIdPAdapter, computeCrowdedSignature, CrowdedClient, CrowdedInstitutionBankingAdapter, CrowdedMemberAccounts, CrowdedMemberCards, CrowdedHostedFunding, CrowdedMemberSubAccounts, CrowdedPerDiemAccounts, CrowdedMirror, EumSmsNotifyAdapter, SesNotifyAdapter, type EumSmsClientLike, type SesClientLike, FakeCrowded, InMemoryKeyLedger, SANDBOX_BASE_URL, type KeyLedger } from '@zuz/adapters';
import { generateKeyPairSync } from 'node:crypto';
import { createMetrics, money, Secret } from '@zuz/domain';
import { AuthSimulator, CompositeAuthPort, SimPasskeyDevice, FxError, FxRouter, fixedClock, isFundingCreditPort, MemberAccountSimulator, MemberCardSimulator, NotifyError, ProviderRegistry, type AdvanceableClock, type AuthPort, type BillingPort, type EsimPort, type FederatedIdPPort, type FundingPort, type InstitutionBankingPort, type MemberAccountPort, type InsurancePort, type NotifyPort, type OrgIdPPort } from '@zuz/ports';
import { PORTS } from '@zuz/ports';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { handle } from '@zuz/simulators';
import { simulatorFlagViolations } from './config.ts';
import type { SqlClient } from './db.ts';
import { loadRegistry } from './billing/capabilities.ts';
import { assertProdSimulatorsSafe } from './flags/service.ts';
import { PostgresVendorKeyLedger } from './institutions/crowded-keys.ts';
import { PostgresWebhookStore } from './events/store.ts';
import { createTestDatabase, type TestDatabase } from './test-db.ts';
import { assertMemberCardBindings, assertStaffAuthNotSimulated, assertNoRetiredBindings, createRegistry, crowdedWebhookSecrets, IGNORED_LIVE_BINDING_WARNING, LIVE_BINDING_WARNING, overridesFromConfig, RETIRED_BINDINGS, systemClock, type CrowdedBankingOverride, type CrowdedMemberOverride, type RegistryOverrides, type StripeOverride } from './registry.ts';

const BASE = 'https://crowded.test/api/v1';
const TOKEN = 'crowded-token-do-not-print';
const CURRENT = 'whsec-current-0123456789';
const PREVIOUS = 'whsec-previous-0123456789';
const MARKETS = ['IL', 'US'] as const;
const ALL_SIM = { 'institution-banking': 'sim', esim: 'sim', insurance: 'sim', 'org-idp': 'sim', 'federated-idp': 'sim', funding: 'sim', 'notify-sms': 'sim', 'notify-email': 'sim', 'notify-push': 'sim' };

const override = (extra: Partial<CrowdedBankingOverride> = {}): CrowdedBankingOverride => ({
  provider: 'crowded',
  baseUrl: BASE,
  token: new Secret(TOKEN),
  webhookSecrets: [new Secret(CURRENT)],
  ...extra,
});
const crowded = (extra: Partial<CrowdedBankingOverride> = {}) => createRegistry('sim', systemClock(), { institutionBanking: override(extra) });

describe('createRegistry (T-0021, T-0659)', () => {
  it('sim: every port is the simulator, as before, and the banking port says so', () => {
    const { registry, simulators, providers } = createRegistry('sim');
    for (const market of MARKETS) {
      expect(registry.resolve('institution-banking', market)).toBe(simulators.simulators['institution-banking']);
      expect(registry.bindingFor('institution-banking', market)).toMatchObject({ provider: 'simulator', mode: 'sim' });
    }
    expect(providers).toEqual(ALL_SIM);
  });

  it('sandbox is the same registry under the staging label; live and anything else are refused (T-0040)', () => {
    const { registry, simulators, providers } = createRegistry('sandbox');
    expect(registry.resolve('institution-banking', 'US')).toBe(simulators.simulators['institution-banking']);
    expect(providers).toEqual(ALL_SIM);
    expect(() => createRegistry('live')).toThrow(/not accepted/);
  });

  it('sim with an empty override list is the same registry', () => {
    const { registry, simulators } = createRegistry('sim', systemClock(), {});
    expect(registry.resolve('institution-banking', 'US')).toBe(simulators.simulators['institution-banking']);
  });

  it('the override is per port: sandbox labels the environment and the override still binds only its port; live is refused', () => {
    const { registry, simulators } = createRegistry('sandbox', systemClock(), { institutionBanking: override() });
    expect(registry.bindingFor('institution-banking', 'US')).toMatchObject({ provider: 'crowded' });
    expect(registry.resolve('esim', 'US')).toBe(simulators.simulators['esim']);
    expect(() => createRegistry('live')).toThrow(/Provider mode "live"/);
  });

  it('crowded binds institution-banking, in both markets, to the Crowded adapter', () => {
    const { registry, providers } = crowded();
    for (const market of MARKETS) {
      expect(registry.resolve<InstitutionBankingPort>('institution-banking', market)).toBeInstanceOf(CrowdedInstitutionBankingAdapter);
      expect(registry.bindingFor('institution-banking', market)).toMatchObject({ provider: 'crowded' });
    }
    expect(providers).toEqual({ ...ALL_SIM, 'institution-banking': 'crowded' });
  });

  it('binds in sandbox mode for any base URL, the sandbox one or not, and says nothing', () => {
    const warnings: string[] = [];
    for (const baseUrl of [BASE, SANDBOX_BASE_URL, 'https://api.crowdedfinance.com/api/v1']) {
      const { registry } = crowded({ baseUrl, warn: (m) => warnings.push(m) });
      for (const market of MARKETS) expect(registry.bindingFor('institution-banking', market)).toMatchObject({ provider: 'crowded', mode: 'sandbox' });
    }
    expect(warnings).toEqual([]);
  });

  it('binds live only when asked explicitly, and warns that the approval is not applied by an env switch', () => {
    const warnings: string[] = [];
    const { registry } = crowded({ binding: 'live', warn: (m) => warnings.push(m) });
    for (const market of MARKETS) expect(registry.bindingFor('institution-banking', market)).toMatchObject({ provider: 'crowded', mode: 'live' });
    expect(warnings).toEqual([LIVE_BINDING_WARNING]);
    expect(warnings[0]).toMatch(/provider_binding approval in ops\.approval_request is not applied by an env switch/);
    expect(warnings[0]).not.toContain(TOKEN);
  });

  it('crowded leaves every other port on its simulator', () => {
    const { registry, simulators } = crowded();
    const others = PORTS.map((p) => p.capability).filter((c) => c !== 'institution-banking' && c in simulators.simulators);
    expect(others.length).toBeGreaterThan(5);
    for (const capability of others) {
      for (const market of MARKETS) {
        expect(registry.resolve(capability, market)).toBe((simulators.simulators as unknown as Record<string, unknown>)[capability]);
        expect(registry.bindingFor(capability, market)).toMatchObject({ provider: 'simulator', mode: 'sim' });
      }
    }
  });

  it('resolves one adapter instance, so its key ledger and client are shared', () => {
    const { registry } = crowded();
    expect(registry.resolve('institution-banking', 'US')).toBe(registry.resolve('institution-banking', 'IL'));
    expect(registry.resolve('institution-banking', 'US')).toBe(registry.resolve('institution-banking', 'US'));
  });

  it('talks to the configured base URL with the configured token', async () => {
    const fake = new FakeCrowded({ token: TOKEN });
    const { registry } = crowded({ fetch: fake.fetch });
    const port = registry.resolve<InstitutionBankingPort>('institution-banking', 'US');
    await port.createEntity({ holder: 'institution', institutionId: 'inst-1', legalName: 'American Friends of Amuta', ein: '12-3456789', idempotencyKey: 'key-0001-entity' });
    expect(fake.calls.map((c) => c.method + ' ' + c.path)).toContain('POST /organizations');
  });

  it('a wrong token reaches Crowded as a refusal and does not echo the token', async () => {
    const fake = new FakeCrowded({ token: 'another-token' });
    const { registry } = crowded({ fetch: fake.fetch });
    const port = registry.resolve<InstitutionBankingPort>('institution-banking', 'US');
    const err = await port.createEntity({ holder: 'institution', institutionId: 'inst-1', legalName: 'American Friends of Amuta', ein: '12-3456789', idempotencyKey: 'key-0001-entity' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(String((err as Error).message)).not.toContain(TOKEN);
  });

  it('the key ledger is the one given, built on the registry clock, and a retry is answered from it', async () => {
    const fake = new FakeCrowded({ token: TOKEN });
    const clock = systemClock();
    clock.advance(86_400_000);
    const ledger = new InMemoryKeyLedger();
    const seen: Date[] = [];
    const { registry } = createRegistry('sim', clock, {
      institutionBanking: override({
        fetch: fake.fetch,
        keys: (now): KeyLedger => {
          seen.push(now());
          return ledger;
        },
      }),
    });
    expect(seen).toHaveLength(1);
    expect(Math.abs(seen[0]!.getTime() - clock.now().getTime())).toBeLessThan(5_000);
    expect(seen[0]!.getTime()).toBeGreaterThan(Date.now() + 80_000_000);

    const port = registry.resolve<InstitutionBankingPort>('institution-banking', 'US');
    const input = { holder: 'institution' as const, institutionId: 'inst-1', legalName: 'American Friends of Amuta', ein: '12-3456789', idempotencyKey: 'key-0002-entity' };
    const first = await port.createEntity(input);
    expect(await ledger.get('entity:key-0002-entity')).toMatchObject({ result: first });
    const posts = fake.calls.filter((c) => c.method === 'POST').length;
    expect(await port.createEntity(input)).toEqual(first);
    expect(fake.calls.filter((c) => c.method === 'POST')).toHaveLength(posts);
  });

  it('verifies a webhook batch with the configured secrets, the previous one too, and refuses any other', async () => {
    const { registry } = crowded({ webhookSecrets: [new Secret(CURRENT), new Secret(PREVIOUS)] });
    const port = registry.resolve<InstitutionBankingPort>('institution-banking', 'US');
    const raw = JSON.stringify({ events: [{ eventId: 'ev-1', eventType: 'finance.application.approved', timestamp: '2026-11-03T09:00:00Z', context: { chapterId: 'ch1' }, data: {} }] });
    const sign = (secret: string) => ({ 'X-Webhook-Signature': computeCrowdedSignature(secret, raw) });
    expect(await port.parseWebhook(sign(CURRENT), raw)).toMatchObject({ events: [{ eventId: 'ev-1' }] });
    expect(await port.parseWebhook(sign(PREVIOUS), raw)).toMatchObject({ events: [{ eventId: 'ev-1' }] });
    expect(await port.parseWebhook(sign('whsec-someone-elses'), raw)).toEqual({ rejected: 'BAD_SIGNATURE' });
    expect(await port.parseWebhook({ 'x-webhook-signature': 'sha256=sim' }, raw)).toEqual({ rejected: 'BAD_SIGNATURE' });
    expect(await port.parseWebhook({}, raw)).toEqual({ rejected: 'BAD_SIGNATURE' });
  });

  it('refuses a base URL that is not https, without echoing the token', () => {
    const err = (() => {
      try {
        crowded({ baseUrl: 'http://crowded.test' });
      } catch (e) {
        return e as Error;
      }
      throw new Error('expected a throw');
    })();
    expect(err.message).toMatch(/needs an https baseUrl/);
    expect(err.message).not.toContain(TOKEN);
  });
});

describe('overridesFromConfig (T-0659)', () => {
  const full = { PROVIDER_INSTITUTION_BANKING: 'crowded' as const, CROWDED_BASE_URL: BASE, CROWDED_API_TOKEN: new Secret(TOKEN), CROWDED_WEBHOOK_SECRETS: [new Secret(CURRENT), new Secret(PREVIOUS)] };
  const recorder = () => {
    const queries: { text: string; params: readonly unknown[] }[] = [];
    const db: SqlClient = {
      async query<R>(text: string, params: readonly unknown[] = []) {
        queries.push({ text, params });
        return { rows: [{ key: 'k' }] as R[], rowCount: 1 };
      },
    };
    return { db, queries };
  };

  it('on the simulator there is nothing to override and no webhook secret reaches the receiver', () => {
    const { db } = recorder();
    expect(overridesFromConfig({ PROVIDER_INSTITUTION_BANKING: 'sim' }, db)).toEqual({});
    expect(overridesFromConfig({ ...full, PROVIDER_INSTITUTION_BANKING: 'sim' }, db)).toEqual({});
    // A stray live on the simulator is accepted, but not silently.
    const warnings: string[] = [];
    expect(overridesFromConfig({ ...full, PROVIDER_INSTITUTION_BANKING: 'sim', CROWDED_BINDING: 'live' }, db, (m) => warnings.push(m))).toEqual({});
    expect(warnings).toEqual([IGNORED_LIVE_BINDING_WARNING]);
    expect(crowdedWebhookSecrets(createRegistry('sim', systemClock(), overridesFromConfig({ ...full, PROVIDER_INSTITUTION_BANKING: 'sim' }, db)).registry, 'US')).toEqual([]);
  });

  it('on crowded it passes the config through and the webhook secrets in order', () => {
    const { db } = recorder();
    const o = overridesFromConfig(full, db).institutionBanking!;
    expect(o).toMatchObject({ provider: 'crowded', baseUrl: BASE });
    expect(o.token.reveal()).toBe(TOKEN);
    expect(crowdedWebhookSecrets(createRegistry('sim', systemClock(), overridesFromConfig(full, db)).registry, 'US')).toEqual([CURRENT, PREVIOUS]);
  });

  it('maps CROWDED_BINDING to the binding mode: sandbox by default and for any URL, live only when set to live, with the warning', () => {
    const { db } = recorder();
    const warnings: string[] = [];
    expect(overridesFromConfig(full, db, (m) => warnings.push(m)).institutionBanking).toMatchObject({ binding: 'sandbox' });
    expect(overridesFromConfig({ ...full, CROWDED_BASE_URL: 'https://api.crowdedfinance.com/api/v1' }, db).institutionBanking).toMatchObject({ binding: 'sandbox' });
    expect(overridesFromConfig({ ...full, CROWDED_BINDING: 'sandbox' }, db).institutionBanking).toMatchObject({ binding: 'sandbox' });
    const live = overridesFromConfig({ ...full, CROWDED_BINDING: 'live' }, db, (m) => warnings.push(m)).institutionBanking!;
    expect(live.binding).toBe('live');
    expect(warnings).toEqual([]);
    expect(createRegistry('sim', systemClock(), { institutionBanking: live }).registry.bindingFor('institution-banking', 'US')).toMatchObject({ mode: 'live' });
    expect(warnings).toEqual([LIVE_BINDING_WARNING]);
  });

  it('keeps the adapter\'s keys in Postgres, under the crowded provider, stamped by the given clock', async () => {
    const { db, queries } = recorder();
    const at = new Date('2026-11-03T10:00:00Z');
    const ledger = overridesFromConfig(full, db).institutionBanking!.keys!(() => at);
    await ledger.put('entity:k-1', { body: 'h'.repeat(64), result: { entityRef: 'ch1' } });
    expect(queries[0]!.text).toMatch(/insert into ops\.vendor_idempotency/);
    expect(queries[0]!.params).toEqual(['crowded', 'entity:k-1', 'h'.repeat(64), '{"entityRef":"ch1"}', at]);
  });

  it('fails closed if crowded is chosen without a full set, naming keys and never a value', () => {
    const { db } = recorder();
    const err = (() => {
      try {
        overridesFromConfig({ ...full, CROWDED_WEBHOOK_SECRETS: undefined }, db);
      } catch (e) {
        return e as Error;
      }
      throw new Error('expected a throw');
    })();
    expect(err.message).toMatch(/CROWDED_WEBHOOK_SECRETS/);
    expect(err.message).not.toContain(TOKEN);
  });
});

// T-0042: the marketplace and identity ports, bound only when chosen.
const APPLE_PEM = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const CREDS = {
  AIRALO_CLIENT_SECRET: 'airalo-secret-do-not-print',
  COVER_GENIUS_API_SECRET: 'xcover-secret-do-not-print',
  WORKOS_API_KEY: 'sk_workos_do_not_print',
  GOOGLE_CLIENT_SECRET: 'google-secret-do-not-print',
};
const chosen = {
  PROVIDER_ESIM: 'airalo' as const,
  AIRALO_BASE_URL: 'https://sandbox-partners-api.airalo.com',
  AIRALO_CLIENT_ID: new Secret('airalo-id'),
  AIRALO_CLIENT_SECRET: new Secret(CREDS.AIRALO_CLIENT_SECRET),
  PROVIDER_INSURANCE: 'cover-genius' as const,
  COVER_GENIUS_BASE_URL: 'https://api.sandbox.xcover.com',
  COVER_GENIUS_PARTNER_CODE: new Secret('ZUZ'),
  COVER_GENIUS_API_KEY: new Secret('xcover-key'),
  COVER_GENIUS_API_SECRET: new Secret(CREDS.COVER_GENIUS_API_SECRET),
  COVER_GENIUS_PRODUCTS: { gadget: { policyType: 'gadget_protection', commissionBps: 2000n } },
  COVER_GENIUS_LICENSED_ENTITY: 'XCover (Cover Genius Ltd), licensed insurance intermediary',
  COVER_GENIUS_COMMISSION_DISCLOSURE: 'Zuz earns a commission on this policy.',
  PROVIDER_ORG_IDP: 'workos' as const,
  WORKOS_CLIENT_ID: new Secret('client_workos'),
  WORKOS_API_KEY: new Secret(CREDS.WORKOS_API_KEY),
  WORKOS_WEBHOOK_SECRET: new Secret('whsec_workos'),
  PROVIDER_FEDERATED_IDP: 'oidc' as const,
  APPLE_CLIENT_ID: new Secret('club.zuz.signin'),
  APPLE_TEAM_ID: new Secret('TEAM123456'),
  APPLE_KEY_ID: new Secret('KEY1234567'),
  APPLE_PRIVATE_KEY: new Secret(APPLE_PEM),
  GOOGLE_CLIENT_ID: new Secret('google-id.apps.googleusercontent.com'),
  GOOGLE_CLIENT_SECRET: new Secret(CREDS.GOOGLE_CLIENT_SECRET),
};
const nodb = {} as SqlClient;
const bind = (config: Parameters<typeof overridesFromConfig>[0]) => createRegistry('sandbox', systemClock(), overridesFromConfig(config, nodb));
const thrownBy = (fn: () => unknown): Error => {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected a throw');
};

describe('marketplace and identity bindings (T-0042)', () => {
  it('defaults to the simulators on every one of the four ports', () => {
    const { registry, simulators, providers } = bind({ PROVIDER_INSTITUTION_BANKING: 'sim' });
    for (const capability of ['esim', 'insurance', 'org-idp', 'federated-idp'] as const) {
      for (const market of MARKETS) {
        expect(registry.resolve(capability, market)).toBe(simulators.simulators[capability]);
        expect(registry.bindingFor(capability, market)).toMatchObject({ provider: 'simulator', mode: 'sim' });
      }
    }
    expect(providers).toEqual(ALL_SIM);
    // Credentials present while the choice stays sim bind nothing.
    expect(bind({ PROVIDER_INSTITUTION_BANKING: 'sim', ...chosen, PROVIDER_ESIM: 'sim', PROVIDER_INSURANCE: 'sim', PROVIDER_ORG_IDP: 'sim', PROVIDER_FEDERATED_IDP: 'sim' }).providers).toEqual(ALL_SIM);
  });

  it('each choice binds its adapter in both markets, in sandbox mode, and leaves the other ports alone', () => {
    const cases = [
      ['esim', 'airalo', AiraloEsimAdapter, { PROVIDER_ESIM: 'airalo' as const }],
      ['insurance', 'cover-genius', CoverGeniusInsuranceAdapter, { PROVIDER_INSURANCE: 'cover-genius' as const }],
      ['org-idp', 'workos', WorkOsOrgIdPAdapter, { PROVIDER_ORG_IDP: 'workos' as const }],
      ['federated-idp', 'oidc', FederatedIdPRouter, { PROVIDER_FEDERATED_IDP: 'oidc' as const }],
    ] as const;
    for (const [capability, provider, adapterClass, pick] of cases) {
      const { registry, simulators, providers } = bind({ PROVIDER_INSTITUTION_BANKING: 'sim', ...chosen, PROVIDER_ESIM: 'sim', PROVIDER_INSURANCE: 'sim', PROVIDER_ORG_IDP: 'sim', PROVIDER_FEDERATED_IDP: 'sim', ...pick });
      for (const market of MARKETS) {
        expect(registry.resolve(capability, market)).toBeInstanceOf(adapterClass);
        expect(registry.bindingFor(capability, market)).toMatchObject({ provider, mode: 'sandbox' });
      }
      expect(providers).toEqual({ ...ALL_SIM, [capability]: provider });
      for (const other of ['esim', 'insurance', 'org-idp', 'federated-idp'] as const) {
        if (other !== capability) expect(registry.resolve(other, 'US')).toBe(simulators.simulators[other]);
      }
      expect(registry.resolve(capability, 'US')).toBe(registry.resolve(capability, 'IL'));
    }
  });

  it('all four chosen together bind all four, and the types line up with the ports', () => {
    const { registry, providers } = bind({ PROVIDER_INSTITUTION_BANKING: 'sim', ...chosen });
    expect(providers).toEqual({ ...ALL_SIM, esim: 'airalo', insurance: 'cover-genius', 'org-idp': 'workos', 'federated-idp': 'oidc' });
    expect(registry.resolve<EsimPort>('esim', 'US')).toBeInstanceOf(AiraloEsimAdapter);
    expect(registry.resolve<InsurancePort>('insurance', 'IL')).toBeInstanceOf(CoverGeniusInsuranceAdapter);
    expect(registry.resolve<OrgIdPPort>('org-idp', 'US')).toBeInstanceOf(WorkOsOrgIdPAdapter);
    expect(registry.resolve<FederatedIdPPort>('federated-idp', 'US')).toBeInstanceOf(FederatedIdPRouter);
  });

  it('T-1134: WorkOS refuses to boot on a fixed clock when APP_ENV is prod or staging; a wall clock boots, and tests and development may use a fixed one', () => {
    const overrides = (appEnv?: string) => ({ ...overridesFromConfig({ PROVIDER_INSTITUTION_BANKING: 'sim', ...chosen }, nodb), ...(appEnv ? { appEnv } : {}) });
    for (const env of ['prod', 'staging']) {
      expect(() => createRegistry('sandbox', (fixedClock() as AdvanceableClock), overrides(env))).toThrow(/WorkOS adapter .*clock/);
      expect(() => createRegistry('sandbox', systemClock(), overrides(env))).not.toThrow();
    }
    for (const env of ['test', 'development', undefined]) expect(() => createRegistry('sandbox', (fixedClock() as AdvanceableClock), overrides(env))).not.toThrow();
  });

  it('the federated port routes each provider to its own adapter and refuses another', async () => {
    const apple = new AppleFederatedIdPAdapter({ clientId: 'c', teamId: 't', keyId: 'k', privateKeyPem: APPLE_PEM });
    const google = new GoogleFederatedIdPAdapter({ clientId: 'g', clientSecret: 's' });
    const port = new FederatedIdPRouter({ apple, google });
    const input = { state: 's1', nonce: 'n1', redirectUri: 'https://app.zuzime.com/cb' };
    expect((await port.authorizationUrl('apple', input)).url).toContain('appleid.apple.com');
    expect((await port.authorizationUrl('google', input)).url).toContain('accounts.google.com');
    await expect(port.authorizationUrl('github' as never, input)).rejects.toMatchObject({ code: 'UNSUPPORTED_PROVIDER' });
  });

  it('a registry given a half-built Apple and Google pair refuses it', () => {
    const { apple, google } = overridesFromConfig({ PROVIDER_INSTITUTION_BANKING: 'sim', ...chosen }, nodb).federatedIdp!;
    for (const half of [{ provider: 'oidc' as const, apple, google: undefined }, { provider: 'oidc' as const, apple: undefined, google }]) {
      const err = thrownBy(() => createRegistry('sim', systemClock(), { federatedIdp: half as never }));
      expect(err.message).toMatch(/both Apple and Google/);
    }
  });

  it('the configured base URL reaches the wire for Airalo and Cover Genius, never a default production host', async () => {
    const urls: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      urls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return new Response('{}', { status: 500 });
    };
    const { registry } = createRegistry('sandbox', systemClock(), overridesFromConfig({ PROVIDER_INSTITUTION_BANKING: 'sim', ...chosen }, nodb, undefined, fetch));
    await registry.resolve<EsimPort>('esim', 'US').listPackages('IL').catch(() => undefined);
    await registry.resolve<InsurancePort>('insurance', 'US').quote({ product: 'gadget', memberId: 'm1', market: 'US', startsAt: '2026-12-01T00:00:00Z', days: 3 }).catch(() => undefined);
    expect(urls.some((u) => u.startsWith(chosen.AIRALO_BASE_URL))).toBe(true);
    expect(urls.some((u) => u.startsWith(chosen.COVER_GENIUS_BASE_URL))).toBe(true);
    expect(urls.filter((u) => !u.startsWith(chosen.AIRALO_BASE_URL) && !u.startsWith(chosen.COVER_GENIUS_BASE_URL))).toEqual([]);
  });

  it('a chosen adapter without its full set fails closed, naming keys and never a value', () => {
    const base = { PROVIDER_INSTITUTION_BANKING: 'sim' as const, ...chosen };
    const drops: [string, string][] = [
      ['AIRALO_CLIENT_SECRET', 'PROVIDER_ESIM=airalo'],
      ['COVER_GENIUS_PRODUCTS', 'PROVIDER_INSURANCE=cover-genius'],
      ['WORKOS_WEBHOOK_SECRET', 'PROVIDER_ORG_IDP=workos'],
      ['GOOGLE_CLIENT_SECRET', 'PROVIDER_FEDERATED_IDP=oidc'],
      ['APPLE_KEY_ID', 'PROVIDER_FEDERATED_IDP=oidc'],
    ];
    for (const [key, choice] of drops) {
      const err = thrownBy(() => overridesFromConfig({ ...base, [key]: undefined }, nodb));
      expect(err.message).toContain(key);
      expect(err.message).toContain(choice);
      for (const v of [...Object.values(CREDS), APPLE_PEM]) expect(err.message).not.toContain(v);
    }
  });

  it('refuses a base URL that is not https without echoing a credential', () => {
    for (const patch of [{ AIRALO_BASE_URL: 'http://airalo.test' }, { COVER_GENIUS_BASE_URL: 'http://xcover.test' }]) {
      const err = thrownBy(() => bind({ PROVIDER_INSTITUTION_BANKING: 'sim', ...chosen, ...patch }));
      expect(err.message).toMatch(/needs an https baseUrl/);
      for (const v of Object.values(CREDS)) expect(err.message).not.toContain(v);
    }
  });

  it('adapter constructors that refuse (empty disclosure wording) do not echo a credential', () => {
    const err = thrownBy(() => bind({ PROVIDER_INSTITUTION_BANKING: 'sim', ...chosen, COVER_GENIUS_COMMISSION_DISCLOSURE: 'no mention' }));
    expect(err.message).toMatch(/commission/);
    for (const v of Object.values(CREDS)) expect(err.message).not.toContain(v);
  });
});

// T-0041: Stripe (funding and billing) and the notification channels (Twilio sms, Postmark email, Expo push).
const STRIPE_KEY = 'sk_test_do_not_print';
const STRIPE_CURRENT = 'whsec_current_do_not_print';
const STRIPE_PREVIOUS = 'whsec_previous_do_not_print';
const TWILIO_TOKEN = 'twilio-token-do-not-print';
const POSTMARK_TOKEN = 'postmark-token-do-not-print';
const EXPO_TOKEN = 'expo-token-do-not-print';
const NOTIFY_SECRETS = [STRIPE_KEY, STRIPE_CURRENT, STRIPE_PREVIOUS, TWILIO_TOKEN, POSTMARK_TOKEN, EXPO_TOKEN];
const copy = { 'money.received': { en: '{{from}} sent you {{amount}}', he: '{{from}} שלח/ה לך {{amount}}' } };
const stripeSet = {
  PROVIDER_FUNDING: 'stripe' as const,
  STRIPE_API_KEY: new Secret(STRIPE_KEY),
  STRIPE_WEBHOOK_SECRET: [new Secret(STRIPE_CURRENT)],
  STRIPE_PLAN_PRODUCTS: { club: 'prod_club' },
};
const smsSet = { PROVIDER_NOTIFY_SMS: 'twilio' as const, TWILIO_ACCOUNT_SID: new Secret('ACxxx'), TWILIO_AUTH_TOKEN: new Secret(TWILIO_TOKEN), TWILIO_FROM_SMS: '+12025550100', TWILIO_TEMPLATES: copy };
const emailSet = { PROVIDER_NOTIFY_EMAIL: 'postmark' as const, POSTMARK_SERVER_TOKEN: new Secret(POSTMARK_TOKEN), POSTMARK_FROM: 'club@zuz.example', POSTMARK_TEMPLATES: { 'money.received': { en: 'money-received-en', he: 'money-received-he' } } };
const pushSet = {
  PROVIDER_NOTIFY_PUSH: 'expo' as const,
  EXPO_ACCESS_TOKEN: new Secret(EXPO_TOKEN),
  EXPO_TEMPLATES: { 'money.received': { title: { en: 'Money', he: 'כסף' }, body: { en: '{{from}} sent {{amount}}', he: '{{from}} שלח {{amount}}' } } },
};
const sim = { PROVIDER_INSTITUTION_BANKING: 'sim' as const };

describe('Stripe and notification bindings (T-0041)', () => {
  it('a Stripe-bound billing and funding port is not a simulator, so the T-0043 prod guard does not fire on it', () => {
    const { registry } = bind({ ...sim, ...stripeSet });
    const bills = (flag: string) => simulatorFlagViolations((port) => registry.bindingFor(port, 'IL')?.mode, (f) => f === flag);
    expect(bills('billing.stripe')).toEqual([]);
    expect(bills('funding.ach')).toEqual([]);
    const plain = bind({ ...sim }).registry;
    expect(simulatorFlagViolations((port) => plain.bindingFor(port, 'IL')?.mode, (f) => f === 'billing.stripe')).toEqual([{ port: 'billing', flag: 'billing.stripe' }]);
  });

  it('PROVIDER_FUNDING=stripe binds the Stripe adapters to funding and billing in both markets, and every other port stays on its simulator', () => {
    const { registry, simulators, providers } = bind({ ...sim, ...stripeSet });
    for (const market of MARKETS) {
      expect(registry.resolve<FundingPort>('funding', market)).toBeInstanceOf(StripeFundingAdapter);
      expect(registry.resolve<BillingPort>('billing', market)).toBeInstanceOf(StripeBillingAdapter);
      expect(registry.bindingFor('funding', market)).toMatchObject({ provider: 'stripe', mode: 'sandbox' });
      expect(registry.bindingFor('billing', market)).toMatchObject({ provider: 'stripe', mode: 'sandbox' });
    }
    expect(providers).toEqual({ ...ALL_SIM, funding: 'stripe' });
    for (const other of ['esim', 'insurance', 'org-idp', 'federated-idp', 'notify', 'kyc', 'payout', 'fx'] as const) expect(registry.resolve(other, 'US')).toBe(simulators.simulators[other]);
  });

  it('the notification choices bind a router for their channel only, each in both markets, and the others stay on the simulator', () => {
    const cases = [
      ['notify-sms', 'twilio', smsSet],
      ['notify-email', 'postmark', emailSet],
      ['notify-push', 'expo', pushSet],
    ] as const;
    for (const [key, vendor, set] of cases) {
      const { registry, simulators, providers } = bind({ ...sim, ...set });
      expect(providers).toEqual({ ...ALL_SIM, [key]: vendor });
      for (const market of MARKETS) expect(registry.bindingFor('notify', market)).toMatchObject({ mode: 'sandbox' });
      expect(registry.resolve('notify', 'US')).toBe(registry.resolve('notify', 'IL'));
      expect(registry.resolve('notify', 'US')).not.toBe(simulators.simulators.notify);
      expect(registry.resolve('funding', 'US')).toBe(simulators.simulators.funding);
    }
    // Nothing chosen: the simulator itself, not a router.
    const none = bind({ ...sim });
    expect(none.registry.resolve('notify', 'US')).toBe(none.simulators.simulators.notify);
  });

  it('routes each channel to its vendor and the rest, whatsapp included, to the simulator', async () => {
    const urls: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      urls.push(url);
      if (url.includes('twilio')) return Response.json({ sid: 'SM1', status: 'queued' }, { status: 201 });
      if (url.includes('postmark')) return Response.json({ MessageID: 'pm_1', ErrorCode: 0 });
      return Response.json({ data: [{ status: 'ok', id: 'ticket_1' }] });
    };
    const { registry, simulators } = createRegistry('sandbox', systemClock(), overridesFromConfig({ ...sim, ...smsSet, ...emailSet, ...pushSet }, nodb, undefined, fetch));
    const port = registry.resolve<NotifyPort>('notify', 'IL');
    const base = { template: 'money.received', locale: 'en' as const, data: { amount: '$5', from: 'Dani' }, category: 'money' as const };
    const sms = await port.send({ ...base, channel: 'sms', to: '+12025550111' }, 'route-sms-1');
    const mail = await port.send({ ...base, channel: 'email', to: 'dani@example.com' }, 'route-mail-1');
    const push = await port.send({ ...base, channel: 'push', to: 'ExponentPushToken[abc]' }, 'route-push-1');
    expect([sms.messageId, mail.messageId, push.messageId]).toEqual(['SM1', 'pm_1', 'ticket_1']);
    expect(urls.some((u) => u.startsWith('https://api.twilio.com/'))).toBe(true);
    expect(urls.some((u) => u.startsWith('https://api.postmarkapp.com/'))).toBe(true);
    expect(urls.some((u) => u.startsWith('https://exp.host/'))).toBe(true);
    // WhatsApp has no vendor: it lands on the simulator and never on the wire.
    const before = urls.length;
    const wa = await port.send({ ...base, channel: 'whatsapp', to: '+12025550111' }, 'route-wa-1');
    expect(urls.length).toBe(before);
    expect(simulators.simulators.notify.sent.map((s) => s.messageId)).toEqual([wa.messageId]);
    // A lookup finds the message in whichever adapter sent it, and a stranger is a typed error.
    expect((await port.getDelivery(wa.messageId)).channel).toBe('whatsapp');
    expect((await port.getDelivery('SM1')).messageId).toBe('SM1');
    await expect(port.getDelivery('nobody')).rejects.toBeInstanceOf(NotifyError);
  });

  it('a lookup for a message the push route did not send reaches the simulator, and a UUID-shaped one costs one Expo lookup that answers no receipt (T-1663)', async () => {
    const urls: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      urls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return Response.json({ data: {} });
    };
    const { registry } = createRegistry('sandbox', systemClock(), overridesFromConfig({ ...sim, ...smsSet, ...emailSet, ...pushSet }, nodb, undefined, fetch));
    const port = registry.resolve<NotifyPort>('notify', 'IL');
    const expoCalls = () => urls.filter((u) => u.startsWith('https://exp.host/')).length;
    const base = { template: 'money.received', locale: 'en' as const, data: { amount: '$5', from: 'Dani' }, category: 'money' as const };
    // The simulator's `msg_` id is not UUID-shaped: no request to Expo.
    const wa = await port.send({ ...base, channel: 'whatsapp', to: '+12025550111' }, 'route-wa-2');
    expect((await port.getDelivery(wa.messageId)).channel).toBe('whatsapp');
    expect(expoCalls()).toBe(0);
    // A Postmark-style and an EUM-style id that no sms or email adapter holds (after a restart): one Expo lookup each, no receipt,
    // and the router still ends at the simulator with UNKNOWN_MESSAGE as before. EUM's own docs example is not hex: no lookup at all.
    await expect(port.getDelivery('a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d')).rejects.toMatchObject({ code: 'UNKNOWN_MESSAGE' });
    expect(expoCalls()).toBe(1);
    await expect(port.getDelivery('862a8790-60c0-4430-9b2b-658bd0123456')).rejects.toMatchObject({ code: 'UNKNOWN_MESSAGE' });
    expect(expoCalls()).toBe(2);
    await expect(port.getDelivery('862a8790-60c0-4430-9b2b-658bdexample')).rejects.toMatchObject({ code: 'UNKNOWN_MESSAGE' });
    expect(expoCalls()).toBe(2);
  });

  it('the configured Expo access token reaches the receipt requests as well as the send (T-1670)', async () => {
    const expo: { endpoint: string; authorization: string | null }[] = [];
    const held = '0190a1b2-c3d4-4e5f-8a6b-000000000001';
    const unheld = '0190a1b2-c3d4-4e5f-8a6b-000000000002';
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith('https://exp.host/')) return Response.json({});
      expo.push({ endpoint: url.split('/').pop() ?? '', authorization: new Headers(init?.headers).get('authorization') });
      if (url.endsWith('/send')) return Response.json({ data: [{ status: 'ok', id: held }] });
      return Response.json({ data: { [held]: { status: 'ok' }, [unheld]: { status: 'ok' } } });
    };
    const { registry } = createRegistry('sandbox', systemClock(), overridesFromConfig({ ...sim, ...smsSet, ...emailSet, ...pushSet }, nodb, undefined, fetch));
    const port = registry.resolve<NotifyPort>('notify', 'IL');
    const base = { template: 'money.received', locale: 'en' as const, data: { amount: '$5', from: 'Dani' }, category: 'money' as const };
    const d = await port.send({ ...base, channel: 'push', to: 'ExponentPushToken[abc]' }, 'route-push-t1670');
    expect((await port.getDelivery(d.messageId)).status).toBe('sent');
    expect((await port.getDelivery(unheld)).status).toBe('sent');
    expect(expo.map((r) => r.endpoint)).toEqual(['send', 'getReceipts', 'getReceipts']);
    for (const r of expo) expect(r.authorization).toBe(`Bearer ${EXPO_TOKEN}`);
  });

  it('a channel left on sim keeps the simulator while the others are routed', async () => {
    const { registry, simulators } = bind({ ...sim, ...smsSet });
    const port = registry.resolve<NotifyPort>('notify', 'US');
    const d = await port.send({ channel: 'email', to: 'dani@example.com', template: 'money.received', locale: 'en', data: {}, category: 'money' }, 'sim-mail-1');
    expect(simulators.simulators.notify.sent.map((s) => s.messageId)).toEqual([d.messageId]);
  });

  it('Stripe reaches the wire with the configured key through the injected transport, and the plan map reaches billing', async () => {
    const clock = fixedClock() as AdvanceableClock;
    const fake = new FakeStripe({ secretKey: STRIPE_KEY, webhookSecret: STRIPE_CURRENT, clock });
    const { registry } = createRegistry('sandbox', clock, overridesFromConfig({ ...sim, ...stripeSet }, nodb, undefined, fake.fetch));
    const load = await registry.resolve<FundingPort>('funding', 'US').createLoad({ customerId: 'cus_1', method: 'card', amount: { minor: 5_000n, currency: 'USD' }, paymentMethodId: 'pm_card_ok' }, 'load-key-0001');
    expect(load.status).not.toBe('failed');
    const billing = registry.resolve<BillingPort>('billing', 'US');
    const customer = await billing.createCustomer({ partyId: 'p1', email: 'f@example.com' }, 'cust-key-0001');
    const sub = await billing.createSubscription({ customerId: customer.customerId, planCode: 'club', price: { minor: 4_900n, currency: 'USD' }, termMonths: 10, startedAt: '2026-11-01T09:00:00.000Z' }, 'sub-key-0001');
    expect(sub.planCode).toBe('club');
    await expect(billing.createSubscription({ customerId: customer.customerId, planCode: 'nope', price: { minor: 4_900n, currency: 'USD' }, termMonths: 10, startedAt: '2026-11-01T09:00:00.000Z' }, 'sub-key-0002')).rejects.toMatchObject({ code: 'UNKNOWN_PLAN' });
  });

  it('during a rotation a Stripe webhook signed with the previous secret verifies, with the current one too, and a third secret does not', async () => {
    const clock = fixedClock() as AdvanceableClock;
    const config = { ...sim, ...stripeSet, STRIPE_WEBHOOK_SECRET: [new Secret(STRIPE_CURRENT), new Secret(STRIPE_PREVIOUS)] };
    const signer = (secret: string) => new FakeStripe({ secretKey: STRIPE_KEY, webhookSecret: secret, clock });
    const old = signer(STRIPE_PREVIOUS);
    const { registry } = createRegistry('sandbox', clock, overridesFromConfig(config, nodb, undefined, old.fetch));
    const funding = registry.resolve<FundingPort>('funding', 'US');
    const l = await funding.createLoad({ customerId: 'cus_1', method: 'card', amount: { minor: 5_000n, currency: 'USD' }, paymentMethodId: 'pm_card_ok' }, 'load-key-0002');
    const hook = old.settlePaymentIntent(l.loadId);
    expect((await funding.parseWebhook(hook.headers, hook.rawBody)).load.loadId).toBe(l.loadId);
    const current = signer(STRIPE_CURRENT);
    expect((await funding.parseWebhook(current.sign(hook.rawBody), hook.rawBody)).load.loadId).toBe(l.loadId);
    const third = signer('whsec_third_do_not_print');
    await expect(funding.parseWebhook(third.sign(hook.rawBody), hook.rawBody)).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
    // Billing takes the same pair.
    const billing = registry.resolve<BillingPort>('billing', 'US');
    const c = await billing.createCustomer({ partyId: 'p1', email: 'f@example.com' }, 'cust-key-0002');
    const s = await billing.createSubscription({ customerId: c.customerId, planCode: 'club', price: { minor: 4_900n, currency: 'USD' }, termMonths: 10, startedAt: '2026-11-01T09:00:00.000Z' }, 'sub-key-0003');
    const invoice = old.failInvoice(s.subscriptionId);
    expect((await billing.parseWebhook(invoice.headers, invoice.rawBody)).type).toBe('invoice.payment_failed');
    const forged = { headers: third.sign(invoice.rawBody), rawBody: invoice.rawBody };
    await expect(billing.parseWebhook(forged.headers, forged.rawBody)).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
  });

  it('during a rotation a Stripe webhook older than the 5-minute window is refused whichever secret signed it (T-0781)', async () => {
    const clock = fixedClock() as AdvanceableClock;
    const config = { ...sim, ...stripeSet, STRIPE_WEBHOOK_SECRET: [new Secret(STRIPE_CURRENT), new Secret(STRIPE_PREVIOUS)] };
    const old = new FakeStripe({ secretKey: STRIPE_KEY, webhookSecret: STRIPE_PREVIOUS, clock });
    const { registry } = createRegistry('sandbox', clock, overridesFromConfig(config, nodb, undefined, old.fetch));
    const funding = registry.resolve<FundingPort>('funding', 'US');
    const l = await funding.createLoad({ customerId: 'cus_1', method: 'card', amount: { minor: 5_000n, currency: 'USD' }, paymentMethodId: 'pm_card_ok' }, 'load-key-0004');
    const hook = old.settlePaymentIntent(l.loadId);
    await expect(funding.parseWebhook(old.sign(hook.rawBody, 301), hook.rawBody)).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
    const current = new FakeStripe({ secretKey: STRIPE_KEY, webhookSecret: STRIPE_CURRENT, clock });
    await expect(funding.parseWebhook(current.sign(hook.rawBody, 301), hook.rawBody)).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
    expect((await funding.parseWebhook(old.sign(hook.rawBody, 300), hook.rawBody)).load.loadId).toBe(l.loadId);
  });

  it('with a single webhook secret the previous one is not accepted', async () => {
    const clock = fixedClock() as AdvanceableClock;
    const old = new FakeStripe({ secretKey: STRIPE_KEY, webhookSecret: STRIPE_PREVIOUS, clock });
    const { registry } = createRegistry('sandbox', clock, overridesFromConfig({ ...sim, ...stripeSet }, nodb, undefined, old.fetch));
    const funding = registry.resolve<FundingPort>('funding', 'US');
    const l = await funding.createLoad({ customerId: 'cus_1', method: 'card', amount: { minor: 5_000n, currency: 'USD' }, paymentMethodId: 'pm_card_ok' }, 'load-key-0003');
    const hook = old.settlePaymentIntent(l.loadId);
    await expect(funding.parseWebhook(hook.headers, hook.rawBody)).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
  });

  it('a chosen adapter without its full set fails closed, naming keys and never a value', () => {
    const base = { ...sim, ...stripeSet, ...smsSet, ...emailSet, ...pushSet };
    const drops: [string, string][] = [
      ['STRIPE_API_KEY', 'PROVIDER_FUNDING=stripe'],
      ['STRIPE_WEBHOOK_SECRET', 'PROVIDER_FUNDING=stripe'],
      ['STRIPE_PLAN_PRODUCTS', 'PROVIDER_FUNDING=stripe'],
      ['TWILIO_ACCOUNT_SID', 'PROVIDER_NOTIFY_SMS=twilio'],
      ['TWILIO_AUTH_TOKEN', 'PROVIDER_NOTIFY_SMS=twilio'],
      ['TWILIO_FROM_SMS', 'PROVIDER_NOTIFY_SMS=twilio'],
      ['TWILIO_TEMPLATES', 'PROVIDER_NOTIFY_SMS=twilio'],
      ['POSTMARK_SERVER_TOKEN', 'PROVIDER_NOTIFY_EMAIL=postmark'],
      ['POSTMARK_FROM', 'PROVIDER_NOTIFY_EMAIL=postmark'],
      ['POSTMARK_TEMPLATES', 'PROVIDER_NOTIFY_EMAIL=postmark'],
      ['EXPO_ACCESS_TOKEN', 'PROVIDER_NOTIFY_PUSH=expo'],
      ['EXPO_TEMPLATES', 'PROVIDER_NOTIFY_PUSH=expo'],
    ];
    for (const [key, choice] of drops) {
      const err = thrownBy(() => overridesFromConfig({ ...base, [key]: undefined }, nodb));
      expect(err.message).toContain(key);
      expect(err.message).toContain(choice);
      for (const v of NOTIFY_SECRETS) expect(err.message).not.toContain(v);
    }
  });

  it('credentials present while the choice stays sim bind nothing', () => {
    const { providers, registry, simulators } = bind({ ...sim, ...stripeSet, ...smsSet, ...emailSet, ...pushSet, PROVIDER_FUNDING: 'sim', PROVIDER_NOTIFY_SMS: 'sim', PROVIDER_NOTIFY_EMAIL: 'sim', PROVIDER_NOTIFY_PUSH: 'sim' });
    expect(providers).toEqual(ALL_SIM);
    expect(registry.resolve('funding', 'US')).toBe(simulators.simulators.funding);
    expect(registry.resolve('billing', 'US')).toBe(simulators.simulators.billing);
    expect(registry.resolve('notify', 'US')).toBe(simulators.simulators.notify);
  });

  it('adapter constructors that refuse do not echo a credential', () => {
    const err = thrownBy(() => createRegistry('sandbox', systemClock(), { funding: { provider: 'stripe', secretKey: new Secret(STRIPE_KEY), webhookSecrets: [], planProducts: {} } }));
    expect(err.message).toMatch(/webhook secret/);
    for (const v of NOTIFY_SECRETS) expect(err.message).not.toContain(v);
  });
});

// T-1152: SES (email) and AWS End User Messaging SMS (sms) bind by plain values; the task IAM role signs, so no Secret is involved.
const SES_COPY = { 'money.received': { en: { subject: '{{from}} sent you {{amount}}', html: '<p>{{from}} sent {{amount}}</p>' }, he: { subject: 'כסף מ{{from}}', html: '<p>{{amount}}</p>', text: '{{amount}}' } } };
const sesSet = { PROVIDER_NOTIFY_EMAIL: 'ses' as const, SES_REGION: 'il-central-1', SES_FROM: 'Zuz <club@zuz.example>', SES_TEMPLATES: SES_COPY };
const eumSet = { PROVIDER_NOTIFY_SMS: 'eum-sms' as const, EUM_REGION: 'us-east-1', EUM_ORIGINATION_IDENTITY: 'pool-0123456789abcdef', EUM_SMS_TEMPLATES: copy };

describe('AWS notification bindings (T-1152)', () => {
  /** The overrides the config produced, with the vendor clients swapped for fakes: no AWS call is made. */
  const withClients = (o: RegistryOverrides, c: { ses?: SesClientLike; eum?: EumSmsClientLike }): RegistryOverrides => ({
    ...o,
    ...(o.notifyEmail?.provider === 'ses' && c.ses ? { notifyEmail: { ...o.notifyEmail, client: c.ses } } : {}),
    ...(o.notifySms?.provider === 'eum-sms' && c.eum ? { notifySms: { ...o.notifySms, client: c.eum } } : {}),
  });
  const fakes = () => {
    const mail: Parameters<SesClientLike['sendEmail']>[0][] = [];
    const sms: Parameters<EumSmsClientLike['sendTextMessage']>[0][] = [];
    return { mail, sms, ses: { sendEmail: async (i) => (mail.push(i), { messageId: 'ses_1' }) } satisfies SesClientLike, eum: { sendTextMessage: async (i) => (sms.push(i), { messageId: 'eum_1' }) } satisfies EumSmsClientLike };
  };

  it('PROVIDER_NOTIFY_EMAIL=ses and PROVIDER_NOTIFY_SMS=eum-sms bind a router for their channel only, and the summary says so', () => {
    for (const [key, vendor, set] of [['notify-email', 'ses', sesSet], ['notify-sms', 'eum-sms', eumSet]] as const) {
      const { registry, simulators, providers } = bind({ ...sim, ...set });
      expect(providers).toEqual({ ...ALL_SIM, [key]: vendor });
      for (const market of MARKETS) expect(registry.bindingFor('notify', market)).toMatchObject({ mode: 'sandbox' });
      expect(registry.resolve('notify', 'US')).not.toBe(simulators.simulators.notify);
    }
    expect(bind({ ...sim, ...sesSet, ...eumSet }).providers).toEqual({ ...ALL_SIM, 'notify-email': 'ses', 'notify-sms': 'eum-sms' });
  });

  it('routes email to SES and sms to End User Messaging, passing the identity, sender and configuration set, and the rest to the simulator', async () => {
    const { mail, sms, ses, eum } = fakes();
    const overrides = overridesFromConfig({ ...sim, ...sesSet, SES_CONFIGURATION_SET: 'zuz-email', ...eumSet, EUM_CONFIGURATION_SET: 'zuz-sms' }, nodb);
    expect(overrides.notifyEmail).toMatchObject({ provider: 'ses', region: 'il-central-1', from: 'Zuz <club@zuz.example>', configurationSet: 'zuz-email' });
    expect(overrides.notifySms).toMatchObject({ provider: 'eum-sms', region: 'us-east-1', originationIdentity: 'pool-0123456789abcdef', configurationSet: 'zuz-sms' });
    const { registry, simulators } = createRegistry('sandbox', systemClock(), withClients(overrides, { ses, eum }));
    const port = registry.resolve<NotifyPort>('notify', 'IL');
    const base = { template: 'money.received', locale: 'en' as const, data: { amount: '$5', from: 'Dani' }, category: 'money' as const };
    const m = await port.send({ ...base, channel: 'email', to: 'dani@example.com' }, 'route-ses-1');
    const s = await port.send({ ...base, channel: 'sms', to: '+12025550111' }, 'route-eum-1');
    expect([m.messageId, s.messageId]).toEqual(['ses_1', 'eum_1']);
    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({ FromEmailAddress: 'Zuz <club@zuz.example>', ConfigurationSetName: 'zuz-email' });
    expect(sms).toEqual([{ DestinationPhoneNumber: '+12025550111', OriginationIdentity: 'pool-0123456789abcdef', MessageBody: 'Dani sent you $5', MessageType: 'TRANSACTIONAL', ConfigurationSetName: 'zuz-sms' }]);
    const wa = await port.send({ ...base, channel: 'whatsapp', to: '+12025550111' }, 'route-wa-2');
    expect(simulators.simulators.notify.sent.map((x) => x.messageId)).toEqual([wa.messageId]);
    expect((await port.getDelivery('ses_1')).channel).toBe('email');
    expect((await port.getDelivery('eum_1')).channel).toBe('sms');
  });

  it('the registry builds the real adapters (no network at construction), and an absent configuration set sends none', async () => {
    const overrides = overridesFromConfig({ ...sim, ...sesSet, ...eumSet }, nodb);
    expect(overrides.notifyEmail).not.toHaveProperty('configurationSet');
    expect(overrides.notifySms).not.toHaveProperty('configurationSet');
    expect(() => createRegistry('sandbox', systemClock(), overrides)).not.toThrow();
    const { mail, ses } = fakes();
    const { registry } = createRegistry('sandbox', systemClock(), withClients(overrides, { ses }));
    await registry.resolve<NotifyPort>('notify', 'US').send({ channel: 'email', to: 'dani@example.com', template: 'money.received', locale: 'he', data: { amount: '$5', from: 'D' }, category: 'money' }, 'route-ses-he');
    expect(mail[0]).not.toHaveProperty('ConfigurationSetName');
    expect(new SesNotifyAdapter({ client: fakes().ses, from: 'a@b.example', templates: SES_COPY })).toBeInstanceOf(SesNotifyAdapter);
    expect(new EumSmsNotifyAdapter({ client: fakes().eum, originationIdentity: 'x', templates: copy })).toBeInstanceOf(EumSmsNotifyAdapter);
  });

  it('postmark and twilio still bind next to the other channel on AWS', () => {
    const { providers } = bind({ ...sim, ...sesSet, ...smsSet });
    expect(providers).toEqual({ ...ALL_SIM, 'notify-email': 'ses', 'notify-sms': 'twilio' });
    expect(bind({ ...sim, ...emailSet, ...eumSet }).providers).toEqual({ ...ALL_SIM, 'notify-email': 'postmark', 'notify-sms': 'eum-sms' });
  });

  it('a partial required set fails closed naming key names only, and the optional configuration set is never named missing', () => {
    const base = { ...sim, ...sesSet, ...eumSet };
    const drops: [string, string][] = [
      ['SES_REGION', 'PROVIDER_NOTIFY_EMAIL=ses'],
      ['SES_FROM', 'PROVIDER_NOTIFY_EMAIL=ses'],
      ['SES_TEMPLATES', 'PROVIDER_NOTIFY_EMAIL=ses'],
      ['EUM_REGION', 'PROVIDER_NOTIFY_SMS=eum-sms'],
      ['EUM_ORIGINATION_IDENTITY', 'PROVIDER_NOTIFY_SMS=eum-sms'],
      ['EUM_SMS_TEMPLATES', 'PROVIDER_NOTIFY_SMS=eum-sms'],
    ];
    for (const [key, choice] of drops) {
      const err = thrownBy(() => overridesFromConfig({ ...base, [key]: undefined }, nodb));
      expect(err.message).toContain(key);
      expect(err.message).toContain(choice);
      expect(err.message).not.toMatch(/CONFIGURATION_SET|zuz\.example|pool-0123/);
    }
    expect(() => overridesFromConfig(base, nodb)).not.toThrow();
  });

  it('plain values while the choice stays sim bind nothing', () => {
    const { providers, registry, simulators } = bind({ ...sim, ...sesSet, ...eumSet, SES_CONFIGURATION_SET: 'x', PROVIDER_NOTIFY_EMAIL: 'sim', PROVIDER_NOTIFY_SMS: 'sim' });
    expect(providers).toEqual(ALL_SIM);
    expect(registry.resolve('notify', 'US')).toBe(simulators.simulators.notify);
  });
});

describe('provider.error for every resolved port (T-0689)', () => {
  const metered = () => {
    const lines: Record<string, unknown>[] = [];
    const made = createRegistry('sim', systemClock(), {}, createMetrics({ write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) }));
    return { ...made, lines };
  };

  it('without a metrics sink resolve hands back the bare port', () => {
    const { registry, simulators } = createRegistry('sim');
    expect(registry.resolve('fx', 'IL')).toBe(simulators.simulators.fx);
  });

  it('a thrown PROVIDER_UNAVAILABLE counts once as provider.error{port,provider} and is rethrown unchanged', async () => {
    const boom = new NotifyError('PROVIDER_UNAVAILABLE', 'vendor 0191a7c2 payload {"a":1} down');
    const { registry: r2, simulators, lines: l2 } = metered();
    simulators.registry.register('scratch', 'acme', () => ({ call: () => Promise.reject(boom), sync: () => { throw boom; }, ok: () => Promise.resolve(1) }));
    simulators.registry.bind({ capability: 'scratch', market: 'IL', provider: 'acme', mode: 'sim' });
    const port = r2.resolve<{ call: () => Promise<never>; sync: () => never; ok: () => Promise<number> }>('scratch', 'IL');
    await expect(port.call()).rejects.toBe(boom);
    expect(() => port.sync()).toThrow(boom);
    await expect(port.ok()).resolves.toBe(1);
    expect(l2).toHaveLength(2);
    expect(l2[0]).toMatchObject({ port: 'scratch', provider: 'acme', 'provider.error': 1 });
    expect(JSON.stringify(l2)).not.toMatch(/0191a7c2|payload/);
  });

  it("counts a failure on any port the registry resolves: the bank simulator outage fixture", async () => {
    const { registry, lines } = metered();
    const bank = registry.resolve<{ statement: (input: { valueDate: string }) => Promise<unknown> }>('bank', 'IL');
    const before = lines.length;
    await expect(bank.statement({ valueDate: '2000-01-01' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(lines.slice(before)).toEqual([expect.objectContaining({ port: 'bank', provider: 'simulator', 'provider.error': 1 })]);
  });

  it('an answer that is not an outage (a coded rejection) is not counted', async () => {
    const { registry, simulators, lines } = metered();
    simulators.registry.register('scratch', 'acme', () => ({ call: () => Promise.reject(new NotifyError('UNKNOWN_MESSAGE', 'no')) }));
    simulators.registry.bind({ capability: 'scratch', market: 'US', provider: 'acme', mode: 'sim' });
    await expect(registry.resolve<{ call: () => Promise<never> }>('scratch', 'US').call()).rejects.toMatchObject({ code: 'UNKNOWN_MESSAGE' });
    expect(lines).toEqual([]);
  });

  it('card-issuing parseAuthorization is left to its caller, so JIT does not double count', async () => {
    const { registry, lines } = metered();
    const port = registry.resolve<{ parseAuthorization: (h: Record<string, string>, b: string) => Promise<unknown> }>('card-issuing', 'IL');
    await expect(port.parseAuthorization({ 'x-sim-signature': 'sim' }, '{ not json')).rejects.toBeDefined();
    expect(lines).toEqual([]);
  });

  it('a broken metrics sink never changes what the caller sees', async () => {
    const throwing = { providerError: () => { throw new Error('sink'); } } as unknown as Parameters<typeof createRegistry>[3];
    const { simulators, registry } = createRegistry('sim', systemClock(), {}, throwing);
    const boom = new NotifyError('PROVIDER_UNAVAILABLE', 'x');
    simulators.registry.register('scratch', 'acme', () => ({ call: () => Promise.reject(boom) }));
    simulators.registry.bind({ capability: 'scratch', market: 'IL', provider: 'acme', mode: 'sim' });
    await expect(registry.resolve<{ call: () => Promise<never> }>('scratch', 'IL').call()).rejects.toBe(boom);
  });
});

// T-0771 slice 2: the stray CROWDED_BINDING=live warning reads whether a Crowded binding was declared, not the provider's name.
// `oracle` is the pre-slice rule, kept verbatim: warn exactly when the banking choice is not 'crowded' and CROWDED_BINDING is 'live'.
describe('stray live-binding warning (T-0771 slice 2)', () => {
  const choices = ['sim', 'crowded', 'Crowded', 'stub', ''] as const; // the config schema allows two; the rest pin what an unexpected value does
  const bindings = ['unset', 'sandbox', 'live'] as const;
  const noDb = { async query() { throw new Error('no db in this test'); } } as unknown as SqlClient;
  const cfg = (choice: string, binding: (typeof bindings)[number], keys: boolean) =>
    ({
      PROVIDER_INSTITUTION_BANKING: choice,
      ...(keys ? { CROWDED_BASE_URL: BASE, CROWDED_API_TOKEN: new Secret(TOKEN), CROWDED_WEBHOOK_SECRETS: [new Secret(CURRENT)] } : {}),
      ...(binding === 'unset' ? {} : { CROWDED_BINDING: binding }),
    }) as unknown as Parameters<typeof overridesFromConfig>[0];
  const oracleWarns = (c: { PROVIDER_INSTITUTION_BANKING: string; CROWDED_BINDING?: string }): string[] => (c.PROVIDER_INSTITUTION_BANKING !== 'crowded' && c.CROWDED_BINDING === 'live' ? [IGNORED_LIVE_BINDING_WARNING] : []);

  it('characterization: every (choice x binding x keys) cell warns, overrides and fails as the oracle says', () => {
    let n = 0;
    for (const choice of choices) {
      for (const binding of bindings) {
        for (const keys of [true, false]) {
          const config = cfg(choice, binding, keys);
          const warnings: string[] = [];
          const label = `${choice || '<empty>'}/${binding}/${keys ? 'keys' : 'nokeys'}`;
          if (choice === 'crowded' && !keys) {
            expect(() => overridesFromConfig(config, noDb, (m) => warnings.push(m)), label).toThrow('PROVIDER_INSTITUTION_BANKING=crowded needs CROWDED_BASE_URL, CROWDED_API_TOKEN and CROWDED_WEBHOOK_SECRETS');
            expect(warnings, label).toEqual([]);
          } else {
            const o = overridesFromConfig(config, noDb, (m) => warnings.push(m));
            expect(warnings, label).toEqual(oracleWarns(config as never));
            if (choice === 'crowded') expect(o.institutionBanking, label).toMatchObject({ provider: 'crowded', binding: binding === 'live' ? 'live' : 'sandbox' });
            else expect(o, label).toEqual({});
          }
          // No warn callback: nothing to call, nothing thrown.
          if (!(choice === 'crowded' && !keys)) expect(() => overridesFromConfig(config, noDb), label).not.toThrow();
          n += 1;
        }
      }
    }
    expect(n).toBe(5 * 3 * 2);
  });

  it('a live setting warns once and with the exact text; sandbox and unset never warn; crowded never warns here', () => {
    const warnings: string[] = [];
    overridesFromConfig(cfg('sim', 'live', true), noDb, (m) => warnings.push(m));
    expect(warnings).toEqual([IGNORED_LIVE_BINDING_WARNING]);
    for (const binding of ['unset', 'sandbox'] as const) overridesFromConfig(cfg('sim', binding, true), noDb, (m) => warnings.push(m));
    overridesFromConfig(cfg('crowded', 'unset', true), noDb, (m) => warnings.push(m));
    expect(warnings).toEqual([IGNORED_LIVE_BINDING_WARNING]);
  });

  it('the warning does not depend on the other vendors: marketplace overrides are returned beside it unchanged', () => {
    const warnings: string[] = [];
    const config = { ...cfg('sim', 'live', false), PROVIDER_ESIM: 'airalo', AIRALO_BASE_URL: 'https://sandbox.example/', AIRALO_CLIENT_ID: new Secret('id'), AIRALO_CLIENT_SECRET: new Secret('sec') } as never;
    const out = overridesFromConfig(config, noDb, (m) => warnings.push(m));
    expect(warnings).toEqual([IGNORED_LIVE_BINDING_WARNING]);
    expect(out.institutionBanking).toBeUndefined();
    expect(out.esim).toMatchObject({ provider: 'airalo' });
    expect(out).toEqual(overridesFromConfig({ ...(config as object), CROWDED_BINDING: 'sandbox' } as never, noDb));
  });
});

// T-0771 slice 1: the Crowded webhook secrets come from the binding's capability, not from comparing a provider name.
// `oracle` is the pre-slice rule, kept here verbatim so the table below proves old and new resolve identically.
describe('binding capabilities: webhook secrets (T-0771 slice 1)', () => {
  type Choice = 'sim' | 'crowded';
  const SECRET_SETS: readonly (readonly string[])[] = [[CURRENT], [CURRENT, PREVIOUS], []];
  const bindings = ['unset', 'sandbox', 'live'] as const;
  const cfg = (choice: Choice, secrets: readonly string[], binding: (typeof bindings)[number]) => ({
    PROVIDER_INSTITUTION_BANKING: choice,
    CROWDED_BASE_URL: BASE,
    CROWDED_API_TOKEN: new Secret(TOKEN),
    CROWDED_WEBHOOK_SECRETS: secrets.map((s) => new Secret(s)),
    ...(binding === 'unset' ? {} : { CROWDED_BINDING: binding }),
  });
  type Cfg = ReturnType<typeof cfg>;
  const oracle = (config: Cfg): string[] => (config.PROVIDER_INSTITUTION_BANKING === 'crowded' ? (config.CROWDED_WEBHOOK_SECRETS ?? []).map((s) => s.reveal()) : []);
  const noDb = { async query() { throw new Error('no db in this test'); } } as unknown as SqlClient;
  const build = (config: Cfg) => createRegistry('sim', systemClock(), overridesFromConfig(config, noDb)).registry;
  // The function under test, as the processes call it.
  const secretsOf = (_config: Cfg, registry: ReturnType<typeof build>, market: (typeof MARKETS)[number]): string[] => crowdedWebhookSecrets(registry, market);
  const cells = function* () {
    for (const choice of ['sim', 'crowded'] as const) for (const secrets of SECRET_SETS.filter((s) => choice === 'sim' || s.length > 0)) for (const binding of bindings) yield { choice, secrets, binding, config: cfg(choice, secrets, binding) };
  };

  it('characterization: every (choice x secrets x binding x market) cell resolves the receiver secrets as the oracle says', () => {
    let n = 0;
    for (const { choice, secrets, binding, config } of cells()) {
      const registry = build(config);
      for (const market of MARKETS) {
        expect(secretsOf(config, registry, market), `${choice}/${secrets.length}/${binding}/${market}`).toEqual(oracle(config));
        n += 1;
      }
    }
    expect(n).toBe((3 + 2) * 3 * 2); // sim: 3 secret sets, crowded: the 2 non-empty ones; 3 bindings; 2 markets
  });

  it('characterization: which port is bound, in which mode, and what an unbound or unregistered capability does', () => {
    for (const market of MARKETS) {
      expect(build(cfg('sim', [CURRENT], 'unset')).bindingFor('institution-banking', market)).toMatchObject({ provider: 'simulator', mode: 'sim' });
      expect(build(cfg('crowded', [CURRENT], 'unset')).bindingFor('institution-banking', market)).toMatchObject({ provider: 'crowded', mode: 'sandbox' });
      expect(build(cfg('crowded', [CURRENT], 'live')).bindingFor('institution-banking', market)).toMatchObject({ provider: 'crowded', mode: 'live' });
      // CROWDED_BINDING=live on the simulator binds nothing live.
      expect(build(cfg('sim', [CURRENT], 'live')).bindingFor('institution-banking', market)).toMatchObject({ provider: 'simulator', mode: 'sim' });
      expect(build(cfg('sim', [CURRENT], 'unset')).bindingFor('not-a-capability', market)).toBeUndefined();
      expect(() => build(cfg('sim', [CURRENT], 'unset')).resolve('not-a-capability', market)).toThrow(`Capability not-a-capability is not bound for ${market}`);
      const { registry: plain, simulators } = createRegistry('sim', systemClock(), {});
      expect(() => simulators.registry.bind({ capability: 'institution-banking', market, provider: 'nobody', mode: 'sim' })).toThrow('No adapter registered for institution-banking/nobody');
      expect(plain.bindingFor('funding', market)).toEqual({ capability: 'funding', market, provider: 'simulator', mode: 'sim' });
    }
  });

  it('differential: the binding carries the secrets exactly when the oracle says there are some, and only on institution-banking', () => {
    for (const { choice, secrets, config } of cells()) {
      const registry = build(config);
      for (const market of MARKETS) {
        expect(registry.bindingFor('institution-banking', market)?.webhook?.secrets).toEqual(choice === 'crowded' ? secrets : undefined);
        for (const { capability } of PORTS.filter((p) => p.capability !== 'institution-banking')) expect(registry.bindingFor(capability, market)?.webhook).toBeUndefined();
      }
    }
  });

  it('a binding that carries no capability, or a market that is unbound, reads as no secrets (fails closed)', () => {
    const { registry, simulators } = createRegistry('sim', systemClock(), {});
    simulators.registry.register('scratch', 'x', () => ({}));
    simulators.registry.bind({ capability: 'institution-banking', market: 'IL', provider: 'simulator', mode: 'sim' });
    expect(crowdedWebhookSecrets(registry, 'IL')).toEqual([]);
    expect(crowdedWebhookSecrets({ bindingFor: () => undefined }, 'US')).toEqual([]);
    expect(crowdedWebhookSecrets({ bindingFor: (capability, market) => ({ capability, market, provider: 'crowded', mode: 'live' }) }, 'US')).toEqual([]);
  });

  it('the answer is a copy: mutating it cannot change what the binding carries', () => {
    const registry = build(cfg('crowded', [CURRENT, PREVIOUS], 'unset'));
    crowdedWebhookSecrets(registry, 'US').push('evil');
    expect(crowdedWebhookSecrets(registry, 'US')).toEqual([CURRENT, PREVIOUS]);
  });

  it('the secrets are read per market: a binding on one market answers for that market only', () => {
    const { registry, simulators } = createRegistry('sim', systemClock(), {});
    simulators.registry.register('institution-banking', 'x', () => ({}));
    simulators.registry.bind({ capability: 'institution-banking', market: 'US', provider: 'x', mode: 'sim', webhook: { secrets: ['us-secret'] } });
    simulators.registry.bind({ capability: 'institution-banking', market: 'IL', provider: 'x', mode: 'sim', webhook: { secrets: ['il-secret'] } });
    expect(crowdedWebhookSecrets(registry, 'US')).toEqual(['us-secret']);
    expect(crowdedWebhookSecrets(registry, 'IL')).toEqual(['il-secret']);
  });

  it('every non-banking binding (stripe, esim, notify, the marketplace set) is exactly as before: provider and mode only', () => {
    const registry = bind({ ...cfg('crowded', [CURRENT], 'unset'), ...chosen, ...stripeSet, ...smsSet }).registry;
    expect(registry.bindingFor('funding', 'US')).toMatchObject({ provider: 'stripe' });
    expect(registry.bindingFor('esim', 'IL')).toMatchObject({ provider: 'airalo' });
    for (const market of MARKETS) {
      for (const { capability } of PORTS.filter((p) => p.capability !== 'institution-banking')) {
        const b = registry.bindingFor(capability, market);
        // Stripe's funding and billing carry their webhook secrets since slice 3; everything else is provider and mode only.
        const stripeBound = b?.provider === 'stripe';
        if (b) expect(Object.keys(b).sort()).toEqual(stripeBound ? ['capability', 'market', 'mode', 'provider', 'webhook'] : ['capability', 'market', 'mode', 'provider']);
      }
    }
  });
});

// T-0771 slice 3: the Stripe override block and the single-secret-per-vendor wiring. `oracle*` are the pre-slice rules kept verbatim
// (the `PROVIDER_FUNDING === 'stripe'` test, `stripe.webhookSecrets`, `acceptPreviousSecrets(funding|billing, ...)`), so the tables
// prove old and new agree for every config. There is no PROVIDER_BILLING: billing follows PROVIDER_FUNDING (T-0041).
describe('Stripe override and webhook secrets (T-0771 slice 3)', () => {
  const OLDER = 'whsec_older_do_not_print';
  const OTHER = 'whsec_other_do_not_print';
  const choices = ['sim', 'stripe', 'Stripe', '', undefined] as const;
  const shapes = ['full', 'noApi', 'noSecrets', 'noPlans', 'none', 'emptySecrets'] as const;
  const SECRET_SETS: readonly (readonly string[])[] = [[STRIPE_CURRENT], [STRIPE_CURRENT, STRIPE_PREVIOUS], [STRIPE_CURRENT, STRIPE_PREVIOUS, OLDER]];
  const PLANS = { club: 'prod_club' };
  const cfg = (choice: (typeof choices)[number], shape: (typeof shapes)[number], secrets: readonly string[] = [STRIPE_CURRENT]) => {
    const key = new Secret(STRIPE_KEY);
    const list = secrets.map((s) => new Secret(s));
    return {
      ...sim,
      ...(choice === undefined ? {} : { PROVIDER_FUNDING: choice }),
      PROVIDER_BILLING: 'stripe', // not a config key: billing follows funding, so this must change nothing
      ...(shape === 'noApi' || shape === 'none' ? {} : { STRIPE_API_KEY: key }),
      ...(shape === 'noSecrets' || shape === 'none' ? {} : { STRIPE_WEBHOOK_SECRET: shape === 'emptySecrets' ? [] : list }),
      ...(shape === 'noPlans' || shape === 'none' ? {} : { STRIPE_PLAN_PRODUCTS: PLANS }),
    } as unknown as Parameters<typeof overridesFromConfig>[0];
  };
  const oracleMissing = (c: ReturnType<typeof cfg>): string[] => [c.STRIPE_API_KEY ? '' : 'STRIPE_API_KEY', c.STRIPE_WEBHOOK_SECRET ? '' : 'STRIPE_WEBHOOK_SECRET', c.STRIPE_PLAN_PRODUCTS ? '' : 'STRIPE_PLAN_PRODUCTS'].filter(Boolean);
  const nothingToFetch = (async () => new Response('{}')) as unknown as typeof globalThis.fetch;

  it('characterization: every (choice x key shape x transport) cell builds the same override, throws the same, warns nothing', () => {
    let n = 0;
    for (const choice of choices) {
      for (const shape of shapes) {
        for (const withFetch of [false, true]) {
          const config = cfg(choice, shape);
          const label = `${choice ?? '<unset>'}/${shape}/${withFetch ? 'fetch' : 'nofetch'}`;
          const warnings: string[] = [];
          const missing = oracleMissing(config);
          const run = () => overridesFromConfig(config, nodb, (m) => warnings.push(m), withFetch ? nothingToFetch : undefined);
          if (choice === 'stripe' && missing.length > 0) {
            expect(run, label).toThrow(new Error(`PROVIDER_FUNDING=stripe needs ${missing.join(', ')}`));
          } else if (choice === 'stripe') {
            const f = run().funding as StripeOverride | undefined;
            expect(f, label).toEqual({ provider: 'stripe', secretKey: config.STRIPE_API_KEY, webhookSecrets: config.STRIPE_WEBHOOK_SECRET, planProducts: PLANS, ...(withFetch ? { fetch: nothingToFetch } : {}) });
            expect(f?.secretKey, label).toBe(config.STRIPE_API_KEY);
            expect(f?.webhookSecrets, label).toBe(config.STRIPE_WEBHOOK_SECRET);
            expect(f?.planProducts, label).toBe(config.STRIPE_PLAN_PRODUCTS);
            expect(Object.keys(f ?? {}).sort(), label).toEqual(withFetch ? ['fetch', 'planProducts', 'provider', 'secretKey', 'webhookSecrets'] : ['planProducts', 'provider', 'secretKey', 'webhookSecrets']);
          } else {
            expect(run(), label).toEqual({}); // any other value (sim, Stripe, empty, unset) binds nothing and never reads the keys
          }
          expect(warnings, label).toEqual([]);
          n += 1;
        }
      }
    }
    expect(n).toBe(5 * 6 * 2);
  });

  it('characterization: an empty secret list passes the override and is refused where the adapter is built, naming no secret', () => {
    const o = overridesFromConfig(cfg('stripe', 'emptySecrets'), nodb);
    expect((o.funding as StripeOverride).webhookSecrets).toEqual([]);
    const err = thrownBy(() => createRegistry('sandbox', systemClock(), o));
    expect(err.message).toBe('Stripe needs a webhook secret');
  });

  it('characterization: what is bound, per choice, in both markets (funding and billing together, on stripe only, mode sandbox)', () => {
    for (const choice of choices) {
      if (choice === 'stripe') continue;
      const { registry, providers } = createRegistry('sandbox', systemClock(), overridesFromConfig(cfg(choice, 'full'), nodb));
      expect(providers.funding, String(choice)).toBe('sim');
      for (const market of MARKETS) for (const capability of ['funding', 'billing']) expect(registry.bindingFor(capability, market), `${choice}/${capability}`).toEqual({ capability, market, provider: 'simulator', mode: 'sim' });
    }
    const { registry, providers } = createRegistry('sandbox', systemClock(), overridesFromConfig(cfg('stripe', 'full'), nodb));
    expect(providers).toEqual({ ...ALL_SIM, funding: 'stripe' });
    for (const market of MARKETS) for (const capability of ['funding', 'billing']) expect(registry.bindingFor(capability, market)).toMatchObject({ capability, market, provider: 'stripe', mode: 'sandbox' });
  });

  it('delivery table: signed with the current secret verifies, with a previous one only when configured, with another is refused (funding and billing)', async () => {
    let n = 0;
    for (const secrets of SECRET_SETS) {
      const clock = fixedClock() as AdvanceableClock;
      const fake = new FakeStripe({ secretKey: STRIPE_KEY, webhookSecret: STRIPE_CURRENT, clock });
      const { registry } = createRegistry('sandbox', clock, overridesFromConfig(cfg('stripe', 'full', secrets), nodb, undefined, fake.fetch));
      const funding = registry.resolve<FundingPort>('funding', 'US');
      const billing = registry.resolve<BillingPort>('billing', 'US');
      const customer = await billing.createCustomer({ partyId: `p${secrets.length}`, email: 'f@example.com' }, `cust-key-${secrets.length}000`);
      const sub = await billing.createSubscription({ customerId: customer.customerId, planCode: 'club', price: { minor: 4_900n, currency: 'USD' }, termMonths: 10, startedAt: '2026-11-01T09:00:00.000Z' }, `sub-key-${secrets.length}000`);
      let i = 0;
      for (const signer of [STRIPE_CURRENT, STRIPE_PREVIOUS, OLDER, OTHER]) {
        const signedBy = new FakeStripe({ secretKey: STRIPE_KEY, webhookSecret: signer, clock });
        const accepted = secrets.includes(signer);
        const label = `${secrets.length} secrets, signer ${signer}`;
        i += 1;
        const l = await funding.createLoad({ customerId: 'cus_1', method: 'card', amount: { minor: 5_000n, currency: 'USD' }, paymentMethodId: 'pm_card_ok' }, `load-key-${secrets.length}${i}00`);
        const hook = fake.settlePaymentIntent(l.loadId);
        const fundingResult = funding.parseWebhook(signedBy.sign(hook.rawBody), hook.rawBody);
        if (accepted) expect((await fundingResult).load.loadId, label).toBe(l.loadId);
        else await expect(fundingResult, label).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
        const invoice = fake.failInvoice(sub.subscriptionId, i);
        const billingResult = billing.parseWebhook(signedBy.sign(invoice.rawBody), invoice.rawBody);
        if (accepted) expect((await billingResult).type, label).toBe('invoice.payment_failed');
        else await expect(billingResult, label).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
        n += 2;
      }
    }
    expect(n).toBe(3 * 4 * 2);
  });

  it('a request with no signature header is refused whatever the rotation', async () => {
    const clock = fixedClock() as AdvanceableClock;
    const fake = new FakeStripe({ secretKey: STRIPE_KEY, webhookSecret: STRIPE_CURRENT, clock });
    const { registry } = createRegistry('sandbox', clock, overridesFromConfig(cfg('stripe', 'full', SECRET_SETS[2]), nodb, undefined, fake.fetch));
    const funding = registry.resolve<FundingPort>('funding', 'IL');
    const l = await funding.createLoad({ customerId: 'cus_1', method: 'card', amount: { minor: 5_000n, currency: 'USD' }, paymentMethodId: 'pm_card_ok' }, 'load-key-nohdr0');
    const hook = fake.settlePaymentIntent(l.loadId);
    await expect(funding.parseWebhook({}, hook.rawBody)).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
  });

  it('the second market accepts the same secrets (both markets share one adapter)', async () => {
    const clock = fixedClock() as AdvanceableClock;
    const prev = new FakeStripe({ secretKey: STRIPE_KEY, webhookSecret: STRIPE_PREVIOUS, clock });
    const { registry } = createRegistry('sandbox', clock, overridesFromConfig(cfg('stripe', 'full', SECRET_SETS[1]), nodb, undefined, prev.fetch));
    for (const market of MARKETS) {
      const funding = registry.resolve<FundingPort>('funding', market);
      const l = await funding.createLoad({ customerId: 'cus_1', method: 'card', amount: { minor: 5_000n, currency: 'USD' }, paymentMethodId: 'pm_card_ok' }, `load-key-mkt-${market}`);
      const hook = prev.settlePaymentIntent(l.loadId);
      expect((await funding.parseWebhook(hook.headers, hook.rawBody)).load.loadId).toBe(l.loadId);
    }
  });

  it('the bindings carry the secrets they verify with: funding and billing, both markets, in config order, on stripe only', () => {
    for (const choice of choices) {
      for (const secrets of SECRET_SETS) {
        const config = cfg(choice, 'full', secrets);
        const { registry } = createRegistry('sandbox', systemClock(), overridesFromConfig(config, nodb));
        const expected = choice === 'stripe' ? secrets : undefined;
        for (const market of MARKETS) {
          for (const { capability } of PORTS) {
            const stripeBound = choice === 'stripe' && (capability === 'funding' || capability === 'billing');
            expect(registry.bindingFor(capability, market)?.webhook?.secrets, `${choice}/${secrets.length}/${capability}/${market}`).toEqual(stripeBound ? expected : undefined);
          }
        }
      }
    }
  });

  it('the stripe bindings keep every other field, and the funding provider key space is still `stripe`', () => {
    const { registry } = createRegistry('sandbox', systemClock(), overridesFromConfig(cfg('stripe', 'full', SECRET_SETS[1]), nodb));
    for (const market of MARKETS) {
      for (const capability of ['funding', 'billing']) expect(Object.keys(registry.bindingFor(capability, market) ?? {}).sort()).toEqual(['capability', 'market', 'mode', 'provider', 'webhook']);
      expect(registry.bindingFor('funding', market)).toMatchObject({ provider: 'stripe', mode: 'sandbox' });
    }
  });
});

describe('the panel never serialises a binding whole, and the shared secret list is frozen (T-1025)', () => {
  const SECRETS = [STRIPE_CURRENT, STRIPE_PREVIOUS, 'whsec_older_do_not_print'];
  const nodb = { async query() { throw new Error('no db in this test'); } } as unknown as SqlClient;
  const stripeCfg = { ...sim, ...stripeSet, STRIPE_WEBHOOK_SECRET: SECRETS.map((s) => new Secret(s)) };
  const crowdedCfg = {
    PROVIDER_INSTITUTION_BANKING: 'crowded' as const,
    CROWDED_BASE_URL: BASE,
    CROWDED_API_TOKEN: new Secret(TOKEN),
    CROWDED_WEBHOOK_SECRETS: [CURRENT, PREVIOUS, 'whsec-older-0123456789'].map((s) => new Secret(s)),
  };
  const hosts = [
    { name: 'stripe', config: stripeCfg, secrets: SECRETS, ports: ['funding', 'billing'] },
    { name: 'crowded', config: crowdedCfg, secrets: [CURRENT, PREVIOUS, 'whsec-older-0123456789'], ports: ['institution-banking'] },
  ] as const;

  it('GET /ports/{capability} answers provider and mode and no webhook, no secret string, whatever is bound', async () => {
    let n = 0;
    for (const h of hosts) {
      const { simulators } = createRegistry('sandbox', systemClock(), overridesFromConfig(h.config, nodb, undefined, (async () => new Response('{}')) as typeof fetch));
      for (const capability of h.ports) {
        // Precondition: the binding really carries the secrets, so the assertions below can fail.
        expect(simulators.registry.bindingFor(capability, 'IL')?.webhook?.secrets).toEqual(h.secrets);
        const res = await handle(simulators, 'GET', `/ports/${capability}`);
        expect(res.status).toBe(200);
        const text = JSON.stringify(res.body);
        // The Crowded port has a hook named "webhook", so the key is checked on the binding and as the secrets-bearing object.
        expect(text, `${h.name}/${capability}`).not.toContain('"webhook":{"secrets"');
        expect(text).not.toContain('"secrets"');
        expect(JSON.stringify((res.body as { binding: object }).binding)).not.toContain('webhook');
        for (const secret of [...h.secrets, STRIPE_KEY, TOKEN]) expect(text).not.toContain(secret);
        expect(res.body).toMatchObject({ capability, binding: { provider: h.name, mode: 'sandbox' } });
        expect(Object.keys((res.body as { binding: object }).binding).sort()).toEqual(['mode', 'provider']);
        n += 1;
      }
    }
    expect(n).toBe(3);
  });

  it('a simulator-bound capability still answers its provider and mode', async () => {
    const { simulators } = createRegistry('sim', systemClock(), {});
    expect((await handle(simulators, 'GET', '/ports/kyc')).body).toMatchObject({ binding: { provider: 'simulator', mode: 'sim' } });
  });

  it('the secret list on a binding is a frozen copy: not the config array, and nothing can change what is accepted', () => {
    for (const [name, config, capability] of [['stripe', stripeCfg, 'funding'], ['crowded', crowdedCfg, 'institution-banking']] as const) {
      const { registry } = createRegistry('sandbox', systemClock(), overridesFromConfig(config, nodb, undefined, (async () => new Response('{}')) as typeof fetch));
      for (const market of MARKETS) {
        const list = registry.bindingFor(capability, market)?.webhook?.secrets as string[];
        const before = [...list];
        expect(Object.isFrozen(list), `${name}/${market}`).toBe(true);
        expect(Object.isFrozen(registry.bindingFor(capability, market)?.webhook), `${name}/${market} webhook`).toBe(true);
        expect(() => { (registry.bindingFor(capability, market) as unknown as { webhook: { secrets: string[] } }).webhook.secrets = []; }).toThrow(TypeError);
        expect(() => list.push('whsec_attacker')).toThrow(TypeError);
        expect(() => { list[0] = 'whsec_attacker'; }).toThrow(TypeError);
        expect(() => list.pop()).toThrow(TypeError);
        expect(() => list.sort()).toThrow(TypeError);
        expect(list).toEqual(before);
      }
    }
    const crowded2 = createRegistry('sandbox', systemClock(), overridesFromConfig(crowdedCfg, nodb)).registry;
    expect(crowdedWebhookSecrets(crowded2, 'US')).toEqual([CURRENT, PREVIOUS, 'whsec-older-0123456789']);
    // The reader hands back a copy it owns: changing it changes nothing.
    crowdedWebhookSecrets(crowded2, 'US').push('x');
    expect(crowdedWebhookSecrets(crowded2, 'US')).toHaveLength(3);
  });

  it('the markets share one frozen list per capability set, and it is not the caller\'s array', () => {
    const list = [new Secret(CURRENT), new Secret(PREVIOUS)];
    const { registry } = createRegistry('sim', systemClock(), { institutionBanking: override({ webhookSecrets: list }) });
    const bound = registry.bindingFor('institution-banking', 'US')?.webhook?.secrets;
    expect(bound).toEqual([CURRENT, PREVIOUS]);
    list.push(new Secret('whsec-late-0123456789'));
    expect(registry.bindingFor('institution-banking', 'US')?.webhook?.secrets).toEqual([CURRENT, PREVIOUS]);
  });

  it('duplicates in the configured list are kept: the binding list equals the config list ([A, B, B])', () => {
    const dup = [CURRENT, PREVIOUS, PREVIOUS];
    const { registry } = createRegistry('sim', systemClock(), { institutionBanking: override({ webhookSecrets: dup.map((s) => new Secret(s)) }) });
    for (const market of MARKETS) expect(registry.bindingFor('institution-banking', market)?.webhook?.secrets).toEqual(dup);
    expect(crowdedWebhookSecrets(registry, 'IL')).toEqual(dup);
    const stripe = createRegistry('sandbox', systemClock(), overridesFromConfig({ ...sim, ...stripeSet, STRIPE_WEBHOOK_SECRET: dup.map((s) => new Secret(s)) }, nodb, undefined, (async () => new Response('{}')) as typeof fetch)).registry;
    for (const market of MARKETS) for (const capability of ['funding', 'billing']) expect(stripe.bindingFor(capability, market)?.webhook?.secrets).toEqual(dup);
  });
});

// T-1149 step 1: production refuses a binding that is, or implements, anything ADR-019 retired. Nothing is deleted: outside
// production the same objects still bind, so every sandbox and simulator test keeps working.
describe('retired bindings are refused in production (T-1149, ADR-019)', () => {
  const noop = () => undefined;
  const stub = (...methods: string[]) => Object.fromEntries(methods.map((m) => [m, noop]));
  const FUNDING_ACCOUNT = stub('ensureAccount', 'account', 'chapter', 'transactions');
  const MEMBER_SUB_ACCOUNT = stub('ensureSubAccount', 'subAccount');
  const MIRROR = stub('bookBatch', 'readBack', 'checkingBalance', 'accountBalance', 'payments', 'movements');
  const PER_DIEM = stub('openAccount', 'account', 'move', 'moveStatus', 'transactions');
  const TOKEN_T = 'crowded_test_token_not_a_secret';

  /** A real adapter on a fake vendor, no network. */
  const crowdedClient = () => {
    const fake = new FakeCrowded({ token: TOKEN_T });
    return { client: new CrowdedClient({ baseUrl: 'https://sandbox.fake.invalid/api/v1', token: TOKEN_T, fetch: fake.fetch }), chapterId: fake.seedChapter() };
  };
  const KEY = 'k'.repeat(32);

  /** A registry with `bound` bound as the `funding` port in both markets, as a later binding card would. */
  const withFunding = (bound: unknown) => {
    const { registry } = createRegistry('sim');
    registry.register('funding', 'retired-test', () => bound);
    for (const market of MARKETS) registry.bind({ capability: 'funding', market, provider: 'retired-test', mode: 'sandbox' });
    return registry;
  };

  it('the deny-list is one constant naming exactly the three guards and the three adapter classes', () => {
    expect(RETIRED_BINDINGS.map((r) => r.name)).toEqual(['isFundingAccountPort', 'isMemberSubAccountPort', 'isMirrorPort', 'CrowdedMirror', 'CrowdedMemberAccounts', 'CrowdedMemberSubAccounts']);
    expect(Object.isFrozen(RETIRED_BINDINGS)).toBe(true);
  });

  it.each([
    ['isFundingAccountPort', FUNDING_ACCOUNT],
    ['isMemberSubAccountPort', MEMBER_SUB_ACCOUNT],
    ['isMirrorPort', MIRROR],
  ])('a funding binding satisfying %s is refused in prod, naming the capability, the guard and ADR-019, and allowed elsewhere', (name, bound) => {
    const registry = withFunding(bound);
    expect(() => assertNoRetiredBindings('prod', registry)).toThrow(new RegExp(`capability funding \\(US\\) is bound to ${name}[\\s\\S]*capability funding \\(IL\\)[\\s\\S]*ADR-019`));
    expect(() => assertNoRetiredBindings('prod', registry)).toThrow(/^Production refuses to start/);
    for (const appEnv of ['development', 'test', 'preview', 'staging', undefined]) expect(() => assertNoRetiredBindings(appEnv, registry)).not.toThrow();
  });

  it('a composite that adds the retired methods to a working funding binding is caught too', () => {
    const { registry: sim, simulators } = createRegistry('sim');
    const composite = Object.assign(Object.create(simulators.simulators.funding as object) as object, FUNDING_ACCOUNT);
    expect(() => assertNoRetiredBindings('prod', withFunding(composite))).toThrow(/isFundingAccountPort/);
    expect(() => assertNoRetiredBindings('prod', sim)).not.toThrow();
  });

  it.each([
    ['CrowdedMirror', () => { const { client, chapterId } = crowdedClient(); return new CrowdedMirror({ client, chapterId }); }],
    ['CrowdedMemberAccounts', () => { const { client, chapterId } = crowdedClient(); return new CrowdedMemberAccounts({ client, chapterId, hmacKey: KEY }); }],
    ['CrowdedMemberSubAccounts', () => { const { client, chapterId } = crowdedClient(); return new CrowdedMemberSubAccounts({ client, parentChapterId: chapterId, hmacKey: KEY }); }],
  ])('%s, built on a FakeCrowded, is refused in prod by name and allowed elsewhere', (name, make) => {
    const registry = withFunding(make());
    expect(() => assertNoRetiredBindings('prod', registry)).toThrow(new RegExp(`bound to ${name} `));
    expect(() => assertNoRetiredBindings('development', registry)).not.toThrow();
  });

  it('the per-diem MemberAccountPort is not refused, as a simulator or as a bare method set', () => {
    expect(() => assertNoRetiredBindings('prod', withFunding(new MemberAccountSimulator()))).not.toThrow();
    expect(() => assertNoRetiredBindings('prod', withFunding(PER_DIEM))).not.toThrow();
  });

  it('the shipped bindings pass in prod: the simulators, Stripe funding and billing, Crowded institution banking', () => {
    expect(() => assertNoRetiredBindings('prod', createRegistry('sim').registry)).not.toThrow();
    const stripe = createRegistry('sandbox', systemClock(), { ...overridesFromConfig({ ...sim, ...stripeSet, APP_ENV: 'prod' }, nodb), appEnv: 'prod' });
    expect(() => assertNoRetiredBindings('prod', stripe.registry)).not.toThrow();
    expect(stripe.registry.resolve('funding', 'US')).toBeInstanceOf(StripeFundingAdapter);
    const banking = createRegistry('sandbox', systemClock(), { institutionBanking: override(), appEnv: 'prod' });
    expect(() => assertNoRetiredBindings('prod', banking.registry)).not.toThrow();
    expect(banking.registry.resolve('institution-banking', 'US')).toBeInstanceOf(CrowdedInstitutionBankingAdapter);
  });

  it('createRegistry itself enforces the check: a retired funding binding refuses in prod, and not in staging or with no env', () => {
    const real = ProviderRegistry.prototype.resolve;
    const spy = vi.spyOn(ProviderRegistry.prototype, 'resolve').mockImplementation(function (this: ProviderRegistry, capability: string, market: 'US' | 'IL') {
      return (capability === 'funding' ? MEMBER_SUB_ACCOUNT : real.call(this, capability, market)) as never;
    });
    try {
      expect(() => createRegistry('sim', systemClock(), { appEnv: 'prod' })).toThrow(/Production refuses to start: capability funding \(US\) is bound to isMemberSubAccountPort[\s\S]*ADR-019/);
      expect(() => createRegistry('sim', systemClock(), { appEnv: 'staging' })).not.toThrow();
      expect(() => createRegistry('sim', systemClock(), {})).not.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(() => createRegistry('sim', systemClock(), { appEnv: 'prod' })).not.toThrow();
  });

  it('overridesFromConfig carries APP_ENV so the process boots with the check armed, and says nothing when the config has none', () => {
    expect(overridesFromConfig({ ...sim, APP_ENV: 'prod' }, nodb).appEnv).toBe('prod');
    expect('appEnv' in overridesFromConfig({ ...sim }, nodb)).toBe(false);
    expect(overridesFromConfig({ PROVIDER_INSTITUTION_BANKING: 'crowded', APP_ENV: 'prod', CROWDED_BASE_URL: BASE, CROWDED_API_TOKEN: new Secret(TOKEN), CROWDED_WEBHOOK_SECRETS: [new Secret(CURRENT)] }, nodb).appEnv).toBe('prod');
  });

  it('the message never carries a value from the bound object', () => {
    const { client, chapterId } = crowdedClient();
    const registry = withFunding(new CrowdedMemberAccounts({ client, chapterId, hmacKey: KEY }));
    const message = (() => { try { assertNoRetiredBindings('prod', registry); } catch (e) { return (e as Error).message; } return ''; })();
    expect(message).not.toContain(KEY);
    expect(message).not.toContain(TOKEN_T);
  });
});

// T-1192 (REQ-INS-028, TST-INS-028): the per-diem and card adapters are bound by config over ONE client, and live is configuration only.
// Every request goes to an injected FakeCrowded; nothing here reaches the network or uses a real token.
describe('member-account and member-card binding (T-1192, TST-INS-028)', () => {
  const MEMBER_TOKEN = 'member-token-do-not-print';
  const LIVE_TOKEN = 'member-live-token-do-not-print';
  const HMAC = 'member-hmac-key-do-not-print-0123456789';
  const LIVE_BASE = 'https://live.crowded.test/api/v1';
  const CAPS = ['member-account', 'member-card'] as const;
  const memberOverride = (extra: Partial<CrowdedMemberOverride> = {}): CrowdedMemberOverride => ({ provider: 'crowded', baseUrl: BASE, token: new Secret(MEMBER_TOKEN), hmacKey: new Secret(HMAC), ...extra });
  const bound = (extra: Partial<CrowdedMemberOverride> = {}, appEnv?: string) => createRegistry('sim', systemClock(), { memberAccount: memberOverride(extra), ...(appEnv ? { appEnv } : {}) });
  const clientOf = (adapter: unknown): unknown => (adapter as { c?: unknown; client?: unknown }).c ?? (adapter as { client?: unknown }).client;
  const wireAmounts = (fake: FakeCrowded) => fake.calls.flatMap((c) => { const d = (c.body as { data?: { type?: string; payments?: { amount: unknown }[] } } | undefined)?.data; return c.method === 'POST' && c.path.endsWith('/payments') && d?.type === 'book' ? (d.payments ?? []).map((p) => p.amount) : []; });

  it('binds the per-diem and card adapters in both markets, over ONE client, recorded as sandbox, leaving every other port on its simulator', () => {
    const { registry, simulators, providers } = bound();
    for (const market of MARKETS) {
      expect(registry.resolve('member-account', market)).toBeInstanceOf(CrowdedPerDiemAccounts);
      expect(registry.resolve('member-card', market)).toBeInstanceOf(CrowdedMemberCards);
      for (const capability of CAPS) expect(registry.bindingFor(capability, market)).toMatchObject({ provider: 'crowded', mode: 'sandbox' });
      expect(registry.resolve('institution-banking', market)).toBe(simulators.simulators['institution-banking']);
    }
    expect(clientOf(registry.resolve('member-account', 'US'))).toBeInstanceOf(CrowdedClient);
    expect(clientOf(registry.resolve('member-account', 'US'))).toBe(clientOf(registry.resolve('member-card', 'US')));
    expect(clientOf(registry.resolve('member-account', 'US'))).toBe(clientOf(registry.resolve('member-account', 'IL')));
    expect(providers).toEqual({ ...ALL_SIM, 'member-account': 'crowded' });
  });

  it('is not bound unless the config says so, and the summary then has no member entry', () => {
    const { registry, providers } = createRegistry('sim');
    for (const capability of CAPS) expect(() => registry.resolve(capability, 'US')).toThrow(/is not bound/);
    expect(providers).toEqual(ALL_SIM);
  });

  it('a missing or bad URL or token or key stops the boot, without echoing a value', () => {
    for (const bad of [{ baseUrl: 'http://crowded.test' }, { baseUrl: '' }, { token: new Secret('') }, { hmacKey: new Secret('short') }]) {
      let err: Error | undefined;
      try {
        bound(bad);
      } catch (e) {
        err = e as Error;
      }
      expect(err, JSON.stringify(Object.keys(bad))).toBeInstanceOf(Error);
      expect(err!.message).not.toContain(MEMBER_TOKEN);
      expect(err!.message).not.toContain(HMAC);
    }
  });

  it('from config: crowded without the URL, token or key fails closed by name; sim binds nothing', () => {
    const cfg = { ...sim, PROVIDER_MEMBER_ACCOUNT: 'crowded' as const, CROWDED_BASE_URL: BASE, CROWDED_API_TOKEN: new Secret(MEMBER_TOKEN), CROWDED_MEMBER_HMAC_KEY: new Secret(HMAC) };
    for (const key of ['CROWDED_BASE_URL', 'CROWDED_API_TOKEN', 'CROWDED_MEMBER_HMAC_KEY'] as const) {
      let err: Error | undefined;
      try {
        overridesFromConfig({ ...cfg, [key]: undefined }, nodb);
      } catch (e) {
        err = e as Error;
      }
      expect(err?.message).toBe(`PROVIDER_MEMBER_ACCOUNT=crowded needs ${key}`);
    }
    expect(overridesFromConfig({ ...cfg, PROVIDER_MEMBER_ACCOUNT: 'sim' }, nodb)).toEqual({});
    expect(overridesFromConfig(cfg, nodb).memberAccount).toMatchObject({ provider: 'crowded', baseUrl: BASE, binding: 'sandbox' });
    expect(overridesFromConfig({ ...cfg, CROWDED_BINDING: 'live' }, nodb).memberAccount).toMatchObject({ binding: 'live' });
    // Banking and the member adapters together: both bind, the live warning is said once.
    const both = { ...cfg, PROVIDER_INSTITUTION_BANKING: 'crowded' as const, CROWDED_WEBHOOK_SECRETS: [new Secret(CURRENT)], CROWDED_BINDING: 'live' as const };
    const warnings: string[] = [];
    const o = overridesFromConfig(both, nodb, (m) => warnings.push(m));
    expect(o.institutionBanking).toBeDefined();
    expect(o.memberAccount).toBeDefined();
    createRegistry('sim', systemClock(), o);
    expect(warnings).toEqual([LIVE_BINDING_WARNING]);
  });

  it('live changes ONLY the recorded mode, the base URL and the token: the same classes and the same graph resolve (a diff of the two graphs)', async () => {
    const graph = (registry: ReturnType<typeof createRegistry>['registry']) =>
      Object.fromEntries(
        MARKETS.flatMap((market) =>
          CAPS.map((capability) => {
            const port = registry.resolve<object>(capability, market);
            const client = clientOf(port) as object;
            const { provider, mode } = registry.bindingFor(capability, market)!;
            return [`${capability}@${market}`, { provider, mode, port: port.constructor.name, ownKeys: Object.keys(port).sort(), client: client.constructor.name, clientKeys: Object.keys(client).sort() }];
          }),
        ),
      );
    const urls: string[] = [];
    const tapped = (fake: FakeCrowded): typeof globalThis.fetch => async (input, init) => {
      urls.push(`${String(input).split('/chapters')[0]} ${new Headers(init?.headers).get('authorization') ?? ''}`);
      return fake.fetch(input, init);
    };
    const sandboxFake = new FakeCrowded({ token: MEMBER_TOKEN });
    const liveFake = new FakeCrowded({ token: LIVE_TOKEN });
    const warnings: string[] = [];
    const sandbox = bound({ fetch: tapped(sandboxFake) });
    const live = bound({ baseUrl: LIVE_BASE, token: new Secret(LIVE_TOKEN), binding: 'live', fetch: tapped(liveFake), warn: (m) => warnings.push(m) });
    const [a, b] = [graph(sandbox.registry), graph(live.registry)];
    const strip = (g: ReturnType<typeof graph>) => Object.fromEntries(Object.entries(g).map(([k, v]) => [k, { ...(v as object), mode: undefined }]));
    expect(strip(b)).toEqual(strip(a));
    for (const v of Object.values(a)) expect(v).toMatchObject({ mode: 'sandbox' });
    for (const v of Object.values(b)) expect(v).toMatchObject({ mode: 'live' });
    expect(a['member-account@US']).toMatchObject({ port: 'CrowdedPerDiemAccounts', client: 'CrowdedClient' });
    expect(a['member-card@US']).toMatchObject({ port: 'CrowdedMemberCards', client: 'CrowdedClient' });
    expect(live.providers).toEqual(sandbox.providers);
    // The base URL and the token are the only inputs that differ, and the live approval stays a human step.
    expect(warnings).toEqual([LIVE_BINDING_WARNING]);
    const home = sandboxFake.seedChapter('Home');
    const liveHome = liveFake.seedChapter('Home');
    await sandbox.registry.resolve<MemberAccountPort>('member-account', 'US').account(`d:${home}:1`).catch(() => undefined);
    await live.registry.resolve<MemberAccountPort>('member-account', 'US').account(`d:${liveHome}:1`).catch(() => undefined);
    expect(urls).toEqual([`${BASE} Bearer ${MEMBER_TOKEN}`, `${LIVE_BASE} Bearer ${LIVE_TOKEN}`]);
  });

  it('a wrong token reaches Crowded as a refusal, never as a fallback, and does not echo the token', async () => {
    const fake = new FakeCrowded({ token: 'another-token' });
    const { registry } = bound({ fetch: fake.fetch });
    const home = fake.seedChapter('Home');
    const err = await registry.resolve<MemberAccountPort>('member-account', 'US').openAccount({ subjectId: 'enrol-1', homeRef: `h:${home}`, owner: { firstName: 'Dovid', lastName: 'Levi', email: 's1@example.test', mobile: '+14155551001', dateOfBirth: '2004-04-17' } }, 'open-key-0001').catch((e: unknown) => e as Error);
    expect(err).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((err as Error).message).not.toContain(MEMBER_TOKEN);
  });

  it('a per-diem funding of 12.34 USD (1234n) is sent as the JSON number 1234: integer cents, never 12.34 and never a string', async () => {
    const fake = new FakeCrowded({ token: MEMBER_TOKEN });
    fake.autoSettlePendingBook = true;
    const seen: unknown[] = [];
    const spy: typeof globalThis.fetch = async (input, init) => {
      if (init?.method === 'POST' && String(input).endsWith('/payments')) seen.push(init.body);
      return fake.fetch(input, init);
    };
    const { registry } = bound({ fetch: spy });
    const home = fake.seedChapter('Home');
    fake.fund(home, 100_000n);
    const accounts = registry.resolve<MemberAccountPort>('member-account', 'US');
    const opened = await accounts.openAccount({ subjectId: 'enrol-1', homeRef: `h:${home}`, owner: { firstName: 'Dovid', lastName: 'Levi', email: 's1@example.test', mobile: '+14155551001', dateOfBirth: '2004-04-17' } }, 'open-key-0001');
    if (!('accountRef' in opened)) throw new Error('expected an account');
    const moved = await accounts.move({ fromRef: `h:${home}`, toRef: opened.accountRef, amount: money(1234n, 'USD'), memo: 'per diem' }, 'move-key-0001');
    expect(moved).toMatchObject({ status: 'sent' });
    expect(wireAmounts(fake)).toEqual([1234]);
    expect(typeof wireAmounts(fake)[0]).toBe('number');
    expect(seen).toHaveLength(1);
    expect(String(seen[0])).toMatch(/"amount":1234[,}]/);
    expect(String(seen[0])).not.toMatch(/"amount":"|12\.34/);
    expect((await accounts.account(opened.accountRef)).balance).toEqual(money(1234n, 'USD'));
    // The vendor refuses what is not integer cents: a decimal and a string both answer 400 (FakeCrowded).
    const client = clientOf(accounts) as CrowdedClient;
    const sentItem = (fake.calls.find((c) => c.path.endsWith('/payments') && c.method === 'POST')!.body as { data: { payments: Record<string, unknown>[] } }).data.payments[0]!;
    let n = 0;
    const outcome = async (amount: unknown) => {
      const r = await client.post(`/chapters/${home}/payments`, { type: 'book', payments: [{ ...sentItem, amount, idempotencyKey: `00000000-0000-4000-8000-00000000000${++n}` }] });
      return (r.data as { results: { status: string; errorCode?: string }[] }).results[0]!;
    };
    expect(await outcome(12.34)).toMatchObject({ status: 'failed', errorCode: 'VALIDATION_ERROR' });
    expect(await outcome('1234')).toMatchObject({ status: 'failed', errorCode: 'VALIDATION_ERROR' });
    expect(await outcome(1234)).toMatchObject({ status: 'success' }); // the same item with integer cents is not refused for its amount
  });

  it('production still refuses a retired binding next to the member bindings, and the member bindings themselves pass', () => {
    expect(() => bound({}, 'prod')).not.toThrow();
    const { registry } = bound({}, 'prod');
    expect(() => assertNoRetiredBindings('prod', registry)).not.toThrow();
    // A retired object bound under a member capability is seen by the T-1149 check (the two capabilities are in its list).
    const { client, chapterId } = (() => {
      const f = new FakeCrowded({ token: TOKEN });
      return { client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: f.fetch }), chapterId: f.seedChapter('Home') };
    })();
    const host = bound({}).simulators;
    const retired = new CrowdedMemberAccounts({ client, chapterId, hmacKey: HMAC });
    host.registry.register('member-account', 'retired', () => retired);
    for (const market of MARKETS) host.registry.bind({ capability: 'member-account', market, provider: 'retired', mode: 'sandbox' });
    expect(() => assertNoRetiredBindings('prod', host.registry)).toThrow(/capability member-account \(US\) is bound to CrowdedMemberAccounts/);
    expect(() => assertNoRetiredBindings('staging', host.registry)).not.toThrow();
  });

  it('keeps the adapters\' keys in Postgres under the crowded provider when a ledger is given', async () => {
    const queries: { text: string; params: readonly unknown[] }[] = [];
    const db: SqlClient = {
      async query<R>(text: string, params: readonly unknown[] = []) {
        queries.push({ text, params });
        return { rows: [] as R[], rowCount: 0 };
      },
    };
    const cfg = { ...sim, PROVIDER_MEMBER_ACCOUNT: 'crowded' as const, CROWDED_BASE_URL: BASE, CROWDED_API_TOKEN: new Secret(MEMBER_TOKEN), CROWDED_MEMBER_HMAC_KEY: new Secret(HMAC) };
    const fake = new FakeCrowded({ token: MEMBER_TOKEN });
    const { registry } = createRegistry('sim', systemClock(), overridesFromConfig(cfg, db, undefined, fake.fetch));
    const home = fake.seedChapter('Home');
    await registry.resolve<MemberAccountPort>('member-account', 'US').openAccount({ subjectId: 'enrol-1', homeRef: `h:${home}`, owner: { firstName: 'Dovid', lastName: 'Levi', email: 's1@example.test', mobile: '+14155551001', dateOfBirth: '2004-04-17' } }, 'open-key-0001').catch(() => undefined);
    expect(queries.length).toBeGreaterThan(0);
    for (const q of queries) expect(q.params[0]).toBe('crowded');
  });
});

// T-1213 (TST-AUTH-001, TST-AUTH-002): the auth port is the simulator unless the passkey leg is configured; then it is the composite.
describe('the auth port and its passkey leg (T-1213)', () => {
  const passkey = { provider: 'webauthn' as const, rpId: 'staging.zuzime.com', origins: ['https://staging.zuzime.com'] };

  it('without an authPasskey override the auth binding is the simulator, unchanged, and the summary says nothing about a passkey leg', () => {
    const { registry, simulators, providers } = createRegistry('sim');
    for (const market of MARKETS) {
      expect(registry.resolve('auth', market)).toBe(simulators.simulators.auth);
      expect(registry.bindingFor('auth', market)).toMatchObject({ provider: 'simulator', mode: 'sim' });
    }
    expect(providers).toEqual(ALL_SIM);
    expect('auth-passkey' in providers).toBe(false);
  });

  it('with one, auth resolves to the composite in both markets, bound as sim with the provider sim+webauthn, and the summary names webauthn', () => {
    const { registry, simulators, providers } = createRegistry('sim', systemClock(), { authPasskey: passkey });
    for (const market of MARKETS) {
      const bound = registry.resolve<AuthPort>('auth', market);
      expect(bound).toBeInstanceOf(CompositeAuthPort);
      expect(bound).not.toBe(simulators.simulators.auth);
      expect(registry.bindingFor('auth', market)).toMatchObject({ capability: 'auth', market, provider: 'sim+webauthn', mode: 'sim' });
    }
    expect(registry.resolve('auth', 'US')).toBe(registry.resolve('auth', 'IL'));
    expect(providers).toEqual({ ...ALL_SIM, 'auth-passkey': 'webauthn' });
    // Only auth moved.
    expect(registry.resolve('notify', 'IL')).toBe(simulators.simulators.notify);
  });

  it('the composite takes the OTP from the simulator and the passkey options from the WebAuthn adapter (the rpId is the configured one)', async () => {
    const { registry, simulators } = createRegistry('sim', systemClock(), { authPasskey: passkey });
    const auth = registry.resolve<AuthPort>('auth', 'IL');
    const started = await auth.startOtp('+972501234567');
    expect(simulators.simulators.auth).toBeInstanceOf(AuthSimulator);
    expect((await auth.verifyOtp(started.otpId, (simulators.simulators.auth as AuthSimulator).lastCode ?? '')).verified).toBe(true);
    const options = await auth.registrationOptions({ id: 'u1', name: 'noa' });
    expect(options.rpId).toBe('staging.zuzime.com');
    expect((await auth.authenticationOptions([])).rpId).toBe('staging.zuzime.com');
  });

  it('a bad passkey override fails at boot, naming the field and not quoting a value', () => {
    expect(() => createRegistry('sim', systemClock(), { authPasskey: { ...passkey, rpId: 'Staging.ZuZime.com' } })).toThrow(/rpId/);
    expect(() => createRegistry('sim', systemClock(), { authPasskey: { ...passkey, origins: ['https://evil.example'] } })).toThrow(/origins/);
    expect(() => createRegistry('sim', systemClock(), { authPasskey: { ...passkey, origins: [] } })).toThrow(/origins/);
  });

  it('overridesFromConfig builds the override from the config, and only for webauthn', () => {
    const db: SqlClient = { async query<R>() { return { rows: [] as R[], rowCount: 0 }; } };
    expect(overridesFromConfig({ ...sim, PROVIDER_AUTH_PASSKEY: 'sim' }, db).authPasskey).toBeUndefined();
    expect(overridesFromConfig(sim, db).authPasskey).toBeUndefined();
    const cfg = { ...sim, PROVIDER_AUTH_PASSKEY: 'webauthn' as const, AUTH_RP_ID: 'staging.zuzime.com', AUTH_ORIGINS: 'https://staging.zuzime.com' };
    expect(overridesFromConfig(cfg, db).authPasskey).toEqual(passkey);
    expect(() => overridesFromConfig({ ...cfg, AUTH_ORIGINS: undefined }, db)).toThrow(/AUTH_RP_ID and AUTH_ORIGINS/);
  });
});

// T-1506 (TST-AUTH-009): a second, separate WebAuthn instance for staff; the member binding is untouched.
describe('the staff passkey binding (T-1506)', () => {
  const staff = { provider: 'webauthn' as const, rpId: 'admin.staging.zuzime.com', origins: ['https://admin.staging.zuzime.com'] };
  const member = { provider: 'webauthn' as const, rpId: 'staging.zuzime.com', origins: ['https://staging.zuzime.com'] };

  it('(e) under webauthn staffAuthPort is its own WebAuthnPasskeyAdapter naming the staff rpId and staff rpName, never the member port', async () => {
    const { registry, staffAuthPort } = createRegistry('sim', systemClock(), { staffAuthPasskey: staff, authPasskey: member });
    expect(staffAuthPort).toBeInstanceOf(WebAuthnPasskeyAdapter);
    for (const market of MARKETS) expect(staffAuthPort).not.toBe(registry.resolve('auth', market));
    const options = await staffAuthPort.registrationOptions({ id: 'u1', name: 'noa' });
    expect(options.rpId).toBe('admin.staging.zuzime.com');
    expect(options.rpName).toBe('Zuz staff');
    expect((await staffAuthPort.authenticationOptions([])).rpId).toBe('admin.staging.zuzime.com');
    // the member binding is unchanged
    expect((await registry.resolve<AuthPort>('auth', 'IL').registrationOptions({ id: 'u1', name: 'noa' })).rpId).toBe('staging.zuzime.com');
    expect(createRegistry('sim', systemClock(), { staffAuthPasskey: staff }).staffAuthPort).not.toBe(staffAuthPort);
  });

  it('(e) under sim staffAuthPort is the simulator and the member binding is unchanged', () => {
    const { registry, simulators, staffAuthPort, providers } = createRegistry('sim');
    expect(staffAuthPort).toBeInstanceOf(AuthSimulator);
    for (const market of MARKETS) {
      expect(registry.resolve('auth', market)).toBe(simulators.simulators.auth);
      expect(staffAuthPort).not.toBe(registry.resolve('auth', market));
    }
    expect(staffAuthPort).not.toBe(simulators.simulators.auth);
    expect(providers).toEqual(ALL_SIM);
    const withMember = createRegistry('sim', systemClock(), { authPasskey: member });
    expect(withMember.staffAuthPort).toBeInstanceOf(AuthSimulator);
    for (const market of MARKETS) expect(withMember.staffAuthPort).not.toBe(withMember.registry.resolve('auth', market));
    expect(withMember.registry.resolve('auth', 'US')).toBeInstanceOf(CompositeAuthPort);
  });

  it('under sim the staff port shares no state with the member port: a challenge the member issued is refused by staff', async () => {
    const { simulators, staffAuthPort } = createRegistry('sim');
    const memberSim = simulators.simulators.auth as AuthSimulator;
    const options = await memberSim.registrationOptions({ id: 'u1', name: 'noa' });
    const device = new SimPasskeyDevice();
    const response = await device.register(options);
    await expect(staffAuthPort.verifyRegistration(options, response)).rejects.toMatchObject({ code: 'CHALLENGE_MISMATCH' });
    // the member accepts its own challenge, so the refusal is the staff instance's own memory, not a bad response
    await expect(memberSim.verifyRegistration(options, response)).resolves.toMatchObject({ credentialId: response.credentialId });
    // and the other way round
    const staffOptions = await staffAuthPort.registrationOptions({ id: 'u2', name: 'lev' });
    await expect(memberSim.verifyRegistration(staffOptions, await device.register(staffOptions))).rejects.toMatchObject({ code: 'CHALLENGE_MISMATCH' });
  });

  it('a bad staff override fails at boot, naming the field and not quoting a value', () => {
    expect(() => createRegistry('sim', systemClock(), { staffAuthPasskey: { ...staff, rpId: 'Admin.ZuZime.com' } })).toThrow(/rpId/);
    expect(() => createRegistry('sim', systemClock(), { staffAuthPasskey: { ...staff, origins: ['https://evil.example'] } })).toThrow(/origins/);
  });

  it('overridesFromConfig builds the staff override from the config, and only for webauthn', () => {
    const db: SqlClient = { async query<R>() { return { rows: [] as R[], rowCount: 0 }; } };
    expect(overridesFromConfig({ ...sim, STAFF_AUTH_PASSKEY: 'sim' }, db).staffAuthPasskey).toBeUndefined();
    expect(overridesFromConfig(sim, db).staffAuthPasskey).toBeUndefined();
    const cfg = { ...sim, STAFF_AUTH_PASSKEY: 'webauthn' as const, STAFF_AUTH_RP_ID: staff.rpId, STAFF_AUTH_ORIGIN: staff.origins[0] };
    expect(overridesFromConfig(cfg, db).staffAuthPasskey).toEqual(staff);
    expect(overridesFromConfig(cfg, db).authPasskey).toBeUndefined();
  });

  it('assertStaffAuthNotSimulated refuses prod on the simulator, naming the key and no value, and nothing else', () => {
    const sim_ = createRegistry('sim');
    expect(() => assertStaffAuthNotSimulated('prod', sim_)).toThrow(/^Production refuses to start: STAFF_AUTH_PASSKEY is sim/);
    expect(() => assertStaffAuthNotSimulated('prod', sim_)).toThrow(/^[^\n]*$/);
    for (const env of ['staging', 'preview', 'development', 'test', undefined]) expect(() => assertStaffAuthNotSimulated(env, sim_)).not.toThrow();
    expect(() => assertStaffAuthNotSimulated('prod', createRegistry('sim', systemClock(), { staffAuthPasskey: { ...staff, rpId: 'admin.zuzime.com', origins: ['https://admin.zuzime.com'] } }))).not.toThrow();
  });
});

// T-1195 (TST-FX-005, config half): provider selection, the router, per-member metering, the boot-time flag.
describe('FX provider selection by config (T-1195)', () => {
  const usd = money(10_000n, 'USD');
  const ask = { from: usd, to: 'ILS', markupBps: 100n } as const;
  const two = { names: ['crowded-ils', 'currencycloud'], mode: 'primary_fallback' } as const;
  const lines = (): { sink: ReturnType<typeof createMetrics>; out: Record<string, unknown>[] } => {
    const out: Record<string, unknown>[] = [];
    return { sink: createMetrics({ write: (l) => out.push(JSON.parse(l) as Record<string, unknown>) }), out };
  };
  const fxErrors = (out: Record<string, unknown>[]) => out.filter((l) => l['provider.error'] === 1 && l['port'] === 'fx');

  it('flag off, or no list: exactly today single simulator binding, and the summary says what booted', () => {
    for (const overrides of [{}, { fxProviders: two }, { fxSecondProvider: true }, { fxSecondProvider: false, fxProviders: two }]) {
      const { registry, simulators } = createRegistry('sim', systemClock(), overrides);
      for (const market of MARKETS) {
        expect(registry.resolve('fx', market)).toBe(simulators.simulators.fx);
        expect(registry.bindingFor('fx', market)).toMatchObject({ provider: 'simulator', mode: 'sim' });
      }
    }
    expect(createRegistry('sim').providers).toEqual(ALL_SIM);
    expect(createRegistry('sim', systemClock(), { fxSecondProvider: false }).providers).toEqual(ALL_SIM);
    expect(createRegistry('sim', systemClock(), { fxSecondProvider: false, fxProviders: two }).providers).toMatchObject({ fx: 'simulator', 'fx-second-provider': 'off' });
  });

  it('flag on: primary_fallback resolves an FxRouter in the order given, in both markets', async () => {
    const { registry, providers } = createRegistry('sim', systemClock(), { fxSecondProvider: true, fxProviders: two });
    for (const market of MARKETS) {
      const port = registry.resolve<FxRouter>('fx', market);
      expect(port).toBeInstanceOf(FxRouter);
      expect(registry.bindingFor('fx', market)).toMatchObject({ mode: 'sim' });
      expect((await port.quote(ask)).quoteId.startsWith('crowded-ils:')).toBe(true);
    }
    expect(providers).toMatchObject({ fx: 'crowded-ils_currencycloud', 'fx-mode': 'primary_fallback', 'fx-second-provider': 'on' });
    const swapped = createRegistry('sim', systemClock(), { fxSecondProvider: true, fxProviders: { names: ['currencycloud', 'crowded-ils'], mode: 'primary_fallback' } });
    expect((await swapped.registry.resolve<FxRouter>('fx', 'IL').quote(ask)).quoteId.startsWith('currencycloud:')).toBe(true);
  });

  it('flag on: exclusive resolves a router over that one provider', async () => {
    const { registry, providers } = createRegistry('sim', systemClock(), { fxSecondProvider: true, fxProviders: { names: ['currencycloud'], mode: 'exclusive' } });
    const q = await registry.resolve<FxRouter>('fx', 'US').quote(ask);
    expect(q).toMatchObject({ provider: 'currencycloud' });
    expect(q.quoteId.startsWith('currencycloud:')).toBe(true);
    expect(providers).toMatchObject({ fx: 'currencycloud', 'fx-mode': 'exclusive', 'fx-second-provider': 'on' });
  });

  it('a bad list crashes the registry too (no default, no fallback)', () => {
    const bad = [
      { names: ['acme'], mode: 'exclusive' },
      { names: ['currencycloud', 'currencycloud'], mode: 'primary_fallback' },
      { names: ['crowded-ils', 'currencycloud'], mode: 'exclusive' },
      { names: ['currencycloud'], mode: 'primary_fallback' },
      { names: ['currencycloud'], mode: 'both' },
    ];
    for (const fxProviders of bad) expect(() => createRegistry('sim', systemClock(), { fxSecondProvider: true, fxProviders: fxProviders as never })).toThrow();
  });

  it('currencycloud and crowded-ils are simulators; sandbox and live are refused until an adapter exists', () => {
    const { registry, simulators } = createRegistry('sim');
    for (const provider of ['crowded-ils', 'currencycloud']) {
      simulators.registry.bind({ capability: 'fx', market: 'US', provider, mode: 'sim' });
      expect(registry.resolve('fx', 'US')).toBe(simulators.fxProviders[provider as 'currencycloud']);
      for (const mode of ['sandbox', 'live'] as const) {
        simulators.registry.bind({ capability: 'fx', market: 'US', provider, mode });
        expect(() => registry.resolve('fx', 'US')).toThrow(/no .* adapter yet/);
      }
    }
  });

  it('the flag is read once at boot: flipping a store after boot changes nothing until the next boot', () => {
    let on = true;
    const boot = () => createRegistry('sim', systemClock(), { fxSecondProvider: on, fxProviders: two });
    const first = boot();
    on = false;
    expect(first.registry.resolve('fx', 'IL')).toBeInstanceOf(FxRouter);
    expect(first.registry.resolve('fx', 'IL')).toBeInstanceOf(FxRouter); // the built registry does not look at the flag again
    expect(boot().registry.resolve('fx', 'IL')).not.toBeInstanceOf(FxRouter); // the next boot reads the new value
    expect(boot().registry.bindingFor('fx', 'IL')).toMatchObject({ provider: 'simulator' });
  });

  it('metering: the primary down at quote time and the fallback serving counts the primary once, nothing under the router or the fallback', async () => {
    const { sink, out } = lines();
    const { registry, simulators } = createRegistry('sim', systemClock(), { fxSecondProvider: true, fxProviders: two }, sink);
    simulators.fxProviders['crowded-ils'].setOutage({ quote: true });
    const q = await registry.resolve<FxRouter>('fx', 'IL').quote(ask);
    expect(q.quoteId.startsWith('currencycloud:')).toBe(true);
    expect(fxErrors(out)).toEqual([expect.objectContaining({ port: 'fx', provider: 'crowded-ils' })]);
  });

  it('metering: both down counts each member once and the router adds nothing', async () => {
    const { sink, out } = lines();
    const { registry, simulators } = createRegistry('sim', systemClock(), { fxSecondProvider: true, fxProviders: two }, sink);
    for (const p of Object.values(simulators.fxProviders)) p.setOutage({ quote: true });
    await expect(registry.resolve<FxRouter>('fx', 'IL').quote(ask)).rejects.toBeInstanceOf(FxError);
    expect(fxErrors(out).map((l) => l['provider'])).toEqual(['crowded-ils', 'currencycloud']);
  });

  it('metering: a real answer (an unsupported pair) is not counted', async () => {
    const { sink, out } = lines();
    const { registry } = createRegistry('sim', systemClock(), { fxSecondProvider: true, fxProviders: two }, sink);
    await expect(registry.resolve<FxRouter>('fx', 'IL').quote({ ...ask, to: 'USD' })).rejects.toMatchObject({ code: 'UNSUPPORTED_PAIR' });
    expect(fxErrors(out)).toEqual([]);
  });

  it('overridesFromConfig carries the parsed choice and fails closed on a bad one', () => {
    const base = { PROVIDER_INSTITUTION_BANKING: 'sim' } as const;
    expect(overridesFromConfig({ ...base }, {} as SqlClient)).not.toHaveProperty('fxProviders');
    expect(overridesFromConfig({ ...base, FX_PROVIDERS: 'crowded-ils,currencycloud', FX_PROVIDER_MODE: 'primary_fallback' }, {} as SqlClient).fxProviders).toEqual(two);
    expect(() => overridesFromConfig({ ...base, FX_PROVIDERS: 'nope', FX_PROVIDER_MODE: 'exclusive' }, {} as SqlClient)).toThrow();
  });
});

// T-1453 (B3, B4): PROVIDER_FUNDING=crowded binds ONE CrowdedHostedFunding over the Postgres key ledger, and production boots with it.
describe('Crowded funding binding and the production boot check (T-1453)', () => {
  const FUNDING_HMAC = 'funding-hmac-key-do-not-print-0123456789';
  const MEMBER_HMAC = 'member-hmac-key-do-not-print-0123456789';
  const NOW = new Date('2026-12-11T09:00:00Z');
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);
  afterAll(async () => db.close());

  const config = (extra: Record<string, unknown> = {}) => ({
    PROVIDER_INSTITUTION_BANKING: 'sim' as const,
    PROVIDER_FUNDING: 'crowded' as const,
    PROVIDER_MEMBER_ACCOUNT: 'crowded' as const,
    CROWDED_BASE_URL: BASE,
    CROWDED_API_TOKEN: new Secret(TOKEN),
    CROWDED_MEMBER_HMAC_KEY: new Secret(MEMBER_HMAC),
    CROWDED_FUNDING_HMAC_KEY: new Secret(FUNDING_HMAC),
    CROWDED_ACH_HOLD_DAYS: 3,
    CROWDED_REDIRECT_HOSTS: ['app.example'],
    ...extra,
  });
  const world = (extra: Record<string, unknown> = {}, warn?: (m: string) => void) => {
    const fake = new FakeCrowded({ token: TOKEN, now: () => NOW });
    const overrides = overridesFromConfig(config(extra), db, warn, fake.fetch);
    return { fake, overrides, ...createRegistry('sim', systemClock(), overrides) };
  };

  it('B3: funding in US and IL is ONE CrowdedHostedFunding named crowded in sandbox, billing stays the simulator, member-account is the per-diem adapter', () => {
    const { registry, simulators, providers } = world();
    const us = registry.resolve<FundingPort>('funding', 'US');
    expect(us).toBeInstanceOf(CrowdedHostedFunding);
    expect(registry.resolve('funding', 'IL')).toBe(us);
    for (const market of MARKETS) expect(registry.bindingFor('funding', market)).toMatchObject({ provider: 'crowded', mode: 'sandbox' });
    expect(providers.funding).toBe('crowded');
    expect(providers['member-account']).toBe('crowded');
    for (const market of MARKETS) {
      expect(registry.resolve('billing', market)).toBe(simulators.simulators['billing']);
      expect(registry.resolve('member-account', market)).toBeInstanceOf(CrowdedPerDiemAccounts);
    }
    expect(isFundingCreditPort(us)).toBe(false);
    expect(RETIRED_BINDINGS.filter((e) => e.matches(us))).toEqual([]);
  });

  it('B3: the override carries the set and a Postgres ledger with putIfAbsent; live is only CROWDED_BINDING=live, and the live warning is said once (by the member binding, which config always requires)', () => {
    const { overrides } = world();
    expect(overrides.funding).toMatchObject({ provider: 'crowded', baseUrl: BASE, achHoldDays: 3, redirectHosts: ['app.example'], binding: 'sandbox' });
    const keys = (overrides.funding as { keys: (now: () => Date) => KeyLedger }).keys(() => NOW);
    expect(keys).toBeInstanceOf(PostgresVendorKeyLedger);
    expect(typeof keys.putIfAbsent).toBe('function');
    const warnings: string[] = [];
    const live = world({ CROWDED_BINDING: 'live' }, (m) => warnings.push(m));
    expect(live.registry.bindingFor('funding', 'US')).toMatchObject({ provider: 'crowded', mode: 'live' });
    expect(warnings).toContain(LIVE_BINDING_WARNING);
  });

  it('B3: a hosted load through the binding keeps its keys in ops.vendor_idempotency, claimed by putIfAbsent', async () => {
    const { fake, registry } = world();
    const chapter = fake.seedChapter('Home');
    const opened = await registry.resolve<MemberAccountPort>('member-account', 'US').openAccount({ subjectId: 'enrol-b3', homeRef: `h:${chapter}`, owner: { firstName: 'Dovid', lastName: 'Levi', email: 'b3@example.test', mobile: '+14155551301' } }, 'open-key-b3-0001');
    const load = await registry.resolve<FundingPort>('funding', 'US').createLoad({ customerId: opened.ownerRef, method: 'hosted', amount: money(10_000n, 'USD'), hosted: { payerIp: '203.0.113.7', userConsented: true } } as never, 'load-key-b3-0001');
    expect(load.loadId).toMatch(new RegExp(`^crowded:${chapter}:`));
    const rows = await db.query<{ key: string }>(`select key from ops.vendor_idempotency where provider = 'crowded' and key = 'hosted:key:load-key-b3-0001'`);
    expect(rows.rows).toHaveLength(1);
  });

  it('B3 pin: PROVIDER_FUNDING=stripe still binds both Stripe adapters, and no Crowded funding override exists', () => {
    const cfg = { PROVIDER_INSTITUTION_BANKING: 'sim' as const, PROVIDER_FUNDING: 'stripe' as const, STRIPE_API_KEY: new Secret('sk_test_pin'), STRIPE_WEBHOOK_SECRET: [new Secret('whsec_pin_0123456789')], STRIPE_PLAN_PRODUCTS: { monthly: 'prod_pin' } };
    const overrides = overridesFromConfig(cfg, db);
    expect(overrides.funding).toMatchObject({ provider: 'stripe' });
    const { registry, providers } = createRegistry('sim', systemClock(), overrides);
    expect(registry.resolve('funding', 'US')).toBeInstanceOf(StripeFundingAdapter);
    expect(registry.resolve('billing', 'US')).toBeInstanceOf(StripeBillingAdapter);
    expect(providers.funding).toBe('stripe');
  });

  const auth = (registry: ReturnType<typeof createRegistry>['registry']) => ({ bindingFor: (cap: string, m: 'US' | 'IL') => (cap === 'auth' ? { ...registry.bindingFor(cap, m)!, mode: 'sandbox' as const } : registry.bindingFor(cap, m)) }) as unknown as typeof registry;
  const defaults = new Map(loadRegistry().map((r) => [r.key, r.defaultProd]));
  const atDefaults = { isOn: async (key: string) => defaults.get(key) ?? false, keys: () => [...defaults.keys()] };

  it('B4: production with Crowded funding, member account and institution banking boots, binds nothing retired, and passes the simulator guard once auth is real', async () => {
    const fake = new FakeCrowded({ token: TOKEN, now: () => NOW });
    const prod = config({ APP_ENV: 'prod', PROVIDER_INSTITUTION_BANKING: 'crowded', CROWDED_WEBHOOK_SECRETS: [new Secret(CURRENT)] });
    const overrides = overridesFromConfig(prod, db, undefined, fake.fetch);
    expect(overrides).toMatchObject({ appEnv: 'prod', funding: { provider: 'crowded' }, memberAccount: { provider: 'crowded' }, institutionBanking: { provider: 'crowded' } });
    if (overrides.funding?.provider !== 'crowded') throw new Error('expected the Crowded funding override');
    const { keys: _keys, ...noKeys } = overrides.funding;
    expect(() => createRegistry('sim', systemClock(), { ...overrides, funding: noKeys })).toThrow(/durable key ledger in prod/);
    const { registry, providers } = createRegistry('sim', systemClock(), overrides);
    expect(providers).toMatchObject({ funding: 'crowded', 'member-account': 'crowded', 'institution-banking': 'crowded' });
    expect(() => assertNoRetiredBindings('prod', registry)).not.toThrow();
    for (const market of MARKETS) for (const capability of ['funding', 'billing', 'institution-banking', 'member-account', 'member-card', ...PORTS.map((p) => p.capability)]) {
      const bound = (() => { try { return registry.resolve(capability, market); } catch { return undefined; } })();
      if (bound !== undefined) expect(RETIRED_BINDINGS.every((e) => !e.matches(bound)), `${capability} (${market})`).toBe(true);
    }
    for (const market of MARKETS) {
      await expect(assertProdSimulatorsSafe('prod', auth(registry), market, atDefaults)).resolves.toBeUndefined();
      await expect(assertProdSimulatorsSafe('prod', registry, market, atDefaults)).rejects.toThrow(/port auth/);
    }
  });

  it('B4 pins: a CrowdedMemberAccounts or any funding-account object under funding still refuses in production', () => {
    const fake = new FakeCrowded({ token: TOKEN });
    const retired = new CrowdedMemberAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: fake.fetch }), chapterId: fake.seedChapter('Home'), hmacKey: MEMBER_HMAC });
    for (const bound of [retired, { ensureAccount: () => undefined, account: () => undefined, chapter: () => undefined, transactions: () => undefined }]) {
      const { registry } = createRegistry('sim');
      registry.register('funding', 'retired-b4', () => bound);
      for (const market of MARKETS) registry.bind({ capability: 'funding', market, provider: 'retired-b4', mode: 'sandbox' });
      expect(() => assertNoRetiredBindings('prod', registry)).toThrow(/capability funding \(US\) is bound to/);
    }
  });
});

// T-1475 (REQ-CRD-005, TST-CRD-005): a member-card binding that is not a MemberCardPort stops the start, in the API and the worker alike.
describe('assertMemberCardBindings (T-1475, TST-CRD-005)', () => {
  type Bindings = Partial<Record<'US' | 'IL', unknown>>;
  const stub = (bound: Bindings) => ({
    bindingFor: (capability: string, market: 'US' | 'IL') => (capability === 'member-card' && market in bound ? { capability, market, provider: 'crowded', mode: 'sandbox' as const } : undefined),
    resolve: <T>(_capability: string, market: 'US' | 'IL') => bound[market] as T,
  }) as unknown as Parameters<typeof assertMemberCardBindings>[0];
  const SECRET = 'bound-value-do-not-print';
  const bad = { note: SECRET, token: SECRET };
  const withoutAuthorizations = () => { const port = new MemberCardSimulator() as unknown as Record<string, unknown>; Object.defineProperty(port, 'authorizations', { value: undefined }); return port; };

  it('C1: a plain object bound in IL throws once, naming IL and the provider and nothing of the bound value', () => {
    let message = '';
    try { assertMemberCardBindings(stub({ IL: bad })); } catch (e) { message = (e as Error).message; }
    expect(message).toContain('IL');
    expect(message).toContain('crowded');
    expect(message).toContain('not a MemberCardPort');
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain('US');
    expect(() => assertMemberCardBindings(stub({ IL: bad }))).toThrow(/^Refusing to start: /);
  });

  it('C2: both markets bound to a real MemberCardPort do not throw', () => {
    expect(() => assertMemberCardBindings(stub({ US: new MemberCardSimulator(), IL: new MemberCardSimulator() }))).not.toThrow();
  });

  it('C3: no member-card binding in either market is legal', () => {
    expect(() => assertMemberCardBindings(stub({}))).not.toThrow();
  });

  it('C4: US valid and IL invalid names IL only; both invalid names both, in one error', () => {
    let one = '';
    try { assertMemberCardBindings(stub({ US: new MemberCardSimulator(), IL: bad })); } catch (e) { one = (e as Error).message; }
    expect(one).toContain('IL');
    expect(one).not.toContain('(US)');
    let both = '';
    try { assertMemberCardBindings(stub({ US: bad, IL: bad })); } catch (e) { both = (e as Error).message; }
    expect(both).toContain('(US)');
    expect(both).toContain('(IL)');
    expect(both.match(/Refusing to start/g)).toHaveLength(1);
  });

  it('C5: a MemberCardPort without authorizations throws, with its own reason', () => {
    expect(() => assertMemberCardBindings(stub({ US: withoutAuthorizations() }))).toThrow(/member-card \(US\) provider crowded has no authorizations/);
  });

  describe('wiring', () => {
    afterEach(() => { vi.doUnmock('@zuz/adapters'); vi.resetModules(); });

    it('createRegistry refuses to start when the Crowded card adapter lacks authorizations (fails if the call is missing)', async () => {
      vi.doMock('@zuz/adapters', async () => {
        const actual = await vi.importActual<Record<string, unknown>>('@zuz/adapters');
        class NoAuthorizationsCards { freezeCard() {} unfreezeCard() {} closeCard() {} reportLost() {} reportStolen() {} cardStatus() {} }
        return { ...actual, CrowdedMemberCards: NoAuthorizationsCards };
      });
      vi.resetModules();
      const mod = await import('./registry.ts');
      const config = { provider: 'crowded' as const, baseUrl: BASE, token: new Secret('wiring-token-do-not-print'), hmacKey: new Secret('wiring-hmac-key-do-not-print-0123456789') };
      let message = '';
      try { mod.createRegistry('sim', mod.systemClock(), { memberAccount: config }); } catch (e) { message = (e as Error).message; }
      expect(message).toMatch(/member-card \((US|IL)\) provider crowded has no authorizations/);
      expect(message).not.toContain('wiring-token');
    });

    it('with the real adapter the same config starts', () => {
      const config = { provider: 'crowded' as const, baseUrl: BASE, token: new Secret('wiring-token-do-not-print'), hmacKey: new Secret('wiring-hmac-key-do-not-print-0123456789') };
      expect(() => createRegistry('sim', systemClock(), { memberAccount: config })).not.toThrow();
    });
  });
});

describe('the events port (T-1825, REQ-NOT-002)', () => {
  const none = { query: async () => ({ rows: [], rowCount: 0 }) };
  const database = { ...none, transaction: async <T>(fn: (tx: SqlClient) => Promise<T>) => fn(none) };
  const inHouse = { PROVIDER_INSTITUTION_BANKING: 'sim', PROVIDER_EVENTS: 'in-house', EVENTS_SECRET_PREFIX: 'zuz/webhooks', EVENTS_SECRET_KMS_KEY_ID: '00000000-0000-0000-0000-000000000000', AWS_REGION: 'il-central-1' } as const;

  it('by default, and on sim, it is the simulator', () => {
    for (const config of [{ PROVIDER_INSTITUTION_BANKING: 'sim' }, { ...inHouse, PROVIDER_EVENTS: 'sim' }] as const) {
      const { registry, simulators, providers } = createRegistry('sandbox', systemClock(), overridesFromConfig(config, database));
      for (const market of MARKETS) {
        expect(registry.resolve('events', market)).toBe(simulators.simulators.events);
        expect(registry.bindingFor('events', market)).toMatchObject({ provider: 'simulator', mode: 'sim' });
      }
      expect(providers).toEqual(ALL_SIM);
    }
  });

  it('in-house binds one adapter for both markets, under a mode the production guard accepts', () => {
    const { registry, providers } = createRegistry('sandbox', systemClock(), overridesFromConfig(inHouse, database));
    const bound = registry.resolve('events', 'IL');
    expect(bound).toBeInstanceOf(InHouseEvents);
    expect(registry.resolve('events', 'US')).toBe(bound);
    for (const market of MARKETS) {
      expect(registry.bindingFor('events', market)).toMatchObject({ provider: 'in-house', mode: 'sandbox' });
      expect(simulatorFlagViolations((port) => registry.bindingFor(port, market)?.mode, (flag) => flag === 'webhooks.outbound')).toEqual([]);
    }
    expect(providers).toEqual({ ...ALL_SIM, events: 'in-house' });
  });

  it('its records are in Postgres, its secrets in Secrets Manager, and its requests go to public addresses only', async () => {
    const events = overridesFromConfig(inHouse, database).events!;
    expect(events.store(() => undefined)).toBeInstanceOf(PostgresWebhookStore);
    const secrets = events.secrets(systemClock());
    expect(secrets).toBeInstanceOf(SecretsManagerWebhookSecrets);
    expect((secrets as SecretsManagerWebhookSecrets).kmsKeyId).toBe(inHouse.EVENTS_SECRET_KMS_KEY_ID);
    const refused = await events.transport('https://localhost/hook', { method: 'POST', deadlineMs: 2_000, maxBytes: 1 }).then(() => undefined, (e: unknown) => e);
    expect(refused).toBeInstanceOf(PinnedHttpsError);
    expect(refused).toMatchObject({ reason: 'address' });
  });

  it('a delivery that cannot be claimed is counted and named by its error class, whatever the metrics sink does (T-1826)', async () => {
    const due = { message_id: 'msg_a', endpoint_id: 'whe_a', position: 0, give_up_at: null, body: '{}' };
    const tx: SqlClient = {
      query: async <R>(text: string) => {
        if (/^\s*insert/.test(text)) throw Object.assign(new Error('refused msg_a'), { code: '23514' });
        return { rows: (/^select d\./.test(text) ? [due] : []) as R[], rowCount: 0 };
      },
    };
    const refusing = { ...tx, transaction: <T>(fn: (t: SqlClient) => Promise<T>) => fn(tx) };
    const warnings: string[] = [];
    const events = overridesFromConfig(inHouse, refusing, (message) => warnings.push(message)).events!;
    const put = vi.fn(() => {
      throw new Error('sink');
    });
    let store: ReturnType<typeof events.store> | undefined;
    createRegistry('sandbox', systemClock(), { events: { ...events, store: (onClaimFailed) => (store = events.store(onClaimFailed)) } }, { ...createMetrics(), put });
    expect(await store!.claimDue(1, new Date(), { leaseMs: 1, retryAfterMs: [1], giveUpAfterMs: 1 })).toEqual([]);
    expect(put.mock.calls).toEqual([[{ 'webhook.claim_failed': 1 }]]);
    expect(warnings).toEqual(['A webhook delivery could not be claimed (23-514)']);
  });

  it('fails closed on a missing key or a client that is not a Database, naming them and never a value', () => {
    expect(() => overridesFromConfig({ ...inHouse, EVENTS_SECRET_PREFIX: undefined }, database)).toThrow('PROVIDER_EVENTS=in-house needs EVENTS_SECRET_PREFIX');
    expect(() => overridesFromConfig({ ...inHouse, EVENTS_SECRET_KMS_KEY_ID: undefined }, database)).toThrow('PROVIDER_EVENTS=in-house needs EVENTS_SECRET_KMS_KEY_ID');
    expect(() => overridesFromConfig({ ...inHouse, AWS_REGION: undefined }, database)).toThrow('PROVIDER_EVENTS=in-house needs AWS_REGION');
    expect(() => overridesFromConfig(inHouse, none)).toThrow(/Database/);
  });
});
