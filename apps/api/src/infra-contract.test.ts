// T-0025: what the processes read and what Terraform passes them are one contract. The keys a
// process requires come from the config schemas themselves, the keys an environment passes from its
// Terraform, so adding a required key to the config without wiring it (or renaming it on one side
// only) fails here instead of at boot in AWS.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { apiConfigSchema, AUTH_PASSKEY_PORT, loadApiConfig, loadWorkerConfig, PROVIDER_PORTS, workerConfigSchema } from './config.ts';
import { isHttpsOrigin } from './web-links.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string): string => fs.readFileSync(path.join(ROOT, p), 'utf8');

type Shape = Record<string, { safeParse(v: unknown): { success: boolean } }>;
const required = (schema: unknown): string[] =>
  Object.entries((schema as { shape: Shape }).shape)
    .filter(([, field]) => !field.safeParse(undefined).success)
    .map(([key]) => key);

/** The body of `name = { … }` in an HCL file, by brace matching (enough for flat maps of KEY = value). */
function block(hcl: string, name: string): string {
  const start = hcl.search(new RegExp(`^\\s*${name}\\s*=\\s*\\{`, 'm'));
  if (start < 0) throw new Error(`no ${name} block`);
  let depth = 0;
  for (let i = hcl.indexOf('{', start); i < hcl.length; i++) {
    if (hcl[i] === '{') depth++;
    if (hcl[i] === '}' && --depth === 0) return hcl.slice(hcl.indexOf('{', start) + 1, i);
  }
  throw new Error(`unclosed ${name} block`);
}
const keys = (body: string): string[] => [...body.matchAll(/^\s*([A-Z][A-Z0-9_]*)\s*=/gm)].map((m) => m[1]!);

/** Keys the config reads as `secret()`: these must come through ECS secrets, never plain environment. */
const SECRET_KEYS = ['JWT_SIGNING_KEY', 'PII_DATA_KEY', 'PII_INDEX_KEY'];

const ENVIRONMENTS = [
  // MARKET is set per service in staging and prod, one service per market (T-0026).
  // `bootsToday`: whether the environment's PROVIDER_MODE_DEFAULT passes the config (T-0040). Prod passes `live`, which the
  // config refuses until the production guard lands (T-0043, which flips this to true).
  { file: 'infra/preview/main.tf', deferred: [] as string[], appEnv: 'preview', bootsToday: true },
  { file: 'infra/terraform/envs/staging/main.tf', deferred: ['MARKET'], appEnv: 'staging', bootsToday: true },
  { file: 'infra/terraform/envs/prod/main.tf', deferred: ['MARKET'], appEnv: 'prod', bootsToday: false },
];

/** Every other required value, valid: only the keys under test change, so a refusal names the Terraform value alone. */
const VALID = {
  DATABASE_URL: 'postgres://club_app@db.internal:5432/club',
  JWT_SIGNING_KEY: '{"kty":"EC","crv":"P-256","x":"x","y":"y","d":"d"}',
  JWT_SIGNING_KID: 'k-1',
  TOKEN_ISSUER: 'https://api.zuzime.com',
  MARKET: 'IL',
  STAFF_JWKS: '{"keys":[{"kty":"EC","crv":"P-256","x":"x","y":"y"}]}',
  PORT: '3000',
  PII_DATA_KEY: randomBytes(32).toString('base64'),
  PII_INDEX_KEY: randomBytes(32).toString('base64'),
};

describe('the process config and Terraform agree (T-0025)', () => {
  for (const { file, deferred, appEnv, bootsToday } of ENVIRONMENTS) {
    describe(file, () => {
      const hcl = read(file);
      const env = keys(block(hcl, 'common_env'));
      const secrets = keys(block(hcl, 'common_secrets'));

      it('passes every key the API and the worker require', () => {
        const passed = new Set([...env, ...secrets, ...deferred]);
        for (const schema of [apiConfigSchema, workerConfigSchema]) {
          expect(required(schema).filter((k) => !passed.has(k))).toEqual([]);
        }
      });

      it('passes values the config accepts for the keys that choose providers (T-0040)', () => {
        // Keys alone were checked above; a value the config refuses fails here, in CI, instead of at boot in AWS.
        const body = block(hcl, 'common_env');
        const value = (k: string) => new RegExp(`^\\s*${k}\\s*=\\s*"([^"]*)"`, 'm').exec(body)?.[1];
        // APP_ENV is `local.env` in the roots that share a locals block, so the environment names it here.
        const chosen = { APP_ENV: appEnv, PROVIDER_MODE_DEFAULT: value('PROVIDER_MODE_DEFAULT') };
        expect(chosen.PROVIDER_MODE_DEFAULT).toBeTruthy();
        const raw = { ...VALID, ...chosen } as Record<string, string>;
        for (const load of [loadApiConfig, loadWorkerConfig]) {
          if (bootsToday) expect(() => load(raw)).not.toThrow();
          // Refused for `live` itself, not for any other reason: the same environment with `sandbox` loads.
          else {
            expect(() => load(raw)).toThrow(/PROVIDER_MODE_DEFAULT: only sim or sandbox/);
            expect(() => load({ ...raw, PROVIDER_MODE_DEFAULT: 'sandbox' })).not.toThrow();
          }
        }
      });

      it('passes the secrets through ECS secrets, never as plain environment', () => {
        for (const k of SECRET_KEYS) {
          expect(secrets).toContain(k);
          expect(env).not.toContain(k);
        }
      });

      it('names the environment in APP_ENV and verifies the database certificate against the vendored RDS bundle', () => {
        expect(env).toContain('APP_ENV');
        const url = /DATABASE_URL\s*=\s*(?:local\.database_url|"([^"]+)")/.exec(block(hcl, 'common_env'));
        const databaseUrl = /database_url\s*=\s*"([^"]+)"/.exec(hcl)?.[1] ?? url?.[1] ?? '';
        expect(databaseUrl).toContain('sslmode=verify-full');
        const cert = /sslrootcert=([^&"]+)/.exec(databaseUrl)?.[1] ?? '';
        expect(cert.startsWith('/app/')).toBe(true); // the image's WORKDIR is the repository root
        expect(fs.existsSync(path.join(ROOT, cert.replace(/^\/app\//, '')))).toBe(true);
      });

      it('health-checks the API on the route it serves', () => {
        expect(hcl).toMatch(/health_check_path\s*=\s*"\/v1\/status"/);
      });
    });
  }
});

// Owner decision F5 (T-1522): Stripe is not offered by Terraform (the app keeps its adapters, F5a). Keys are `<capability>:<adapter>`.
const TERRAFORM_EXCLUDED: ReadonlySet<string> = new Set(['funding:stripe']);

describe('marketplace and identity providers are opt-in in Terraform (T-0042)', () => {
  for (const file of ['infra/terraform/envs/staging/main.tf', 'infra/terraform/envs/prod/main.tf']) {
    it(`${file}: PROVIDER_* default to sim, and each adapter's whole credential set is a Secrets Manager container mapped for it`, () => {
      const hcl = read(file);
      const env = keys(block(hcl, 'common_env'));
      // `names = [ … ]` is a list, not a block: read it directly.
      const names = new Set([...(/names\s*=\s*\[([\s\S]*?)\]/.exec(hcl.slice(hcl.indexOf('module "secrets"')))?.[1] ?? '').matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]!));
      expect(names.size).toBeGreaterThan(10);
      const skipped = new Set<string>();
      for (const [capability, port] of Object.entries(PROVIDER_PORTS)) {
        if (capability === 'institution-banking') continue; // rides with provider_funding = "crowded" (T-1480): see the Crowded funding describe below
        expect(env, port.env).toContain(port.env);
        const variable = port.env.toLowerCase();
        expect(hcl, port.env).toMatch(new RegExp(`${port.env}\\s*=\\s*var\\.${variable}\\b`));
        expect(hcl, variable).toMatch(new RegExp(`variable "${variable}" \\{[\\s\\S]*?default\\s*=\\s*"sim"`));
        const plainKeys = (port as { plain?: Record<string, readonly string[]> }).plain ?? {};
        for (const [adapter, adapterKeys] of Object.entries(port.adapters)) {
          if (TERRAFORM_EXCLUDED.has(`${capability}:${adapter}`)) {
            skipped.add(`${capability}:${adapter}`);
            continue;
          }
          const plain = new Set(plainKeys[adapter] ?? []);
          const mapped = block(hcl, 'adapter_secrets').slice(block(hcl, 'adapter_secrets').search(new RegExp(`^\\s*"?${adapter}"?\\s*=\\s*tomap`, 'm')));
          for (const k of (adapterKeys as readonly string[]).filter((key) => !plain.has(key))) {
            const container = k.toLowerCase().replace(/_/g, '-');
            expect(mapped, k).toMatch(new RegExp(`${k}\\s*=\\s*module\\.secrets\\.arns\\["${container}"\\]`));
            expect(names.has(container), `${container} container`).toBe(true);
          }
        }
      }
      // T-1522 V2: the loop skipped exactly the excluded adapters, and each is still a config adapter that Terraform does not wire.
      expect([...skipped].sort()).toEqual([...TERRAFORM_EXCLUDED].sort());
      for (const key of TERRAFORM_EXCLUDED) {
        const [capability, adapter] = key.split(':') as [string, string];
        const adapters = (PROVIDER_PORTS as Record<string, { adapters: Record<string, readonly string[]> }>)[capability]?.adapters ?? {};
        expect(Object.keys(adapters), `T-1522: ${key} is no longer in PROVIDER_PORTS, so TERRAFORM_EXCLUDED is stale`).toContain(adapter);
        for (const k of adapters[adapter] ?? []) expect(names.has(k.toLowerCase().replace(/_/g, '-')), `${key}: ${k} container`).toBe(false);
        expect(block(hcl, 'adapter_secrets'), key).not.toMatch(new RegExp(`^\\s*"?${adapter}"?\\s*=\\s*tomap`, 'm'));
      }
    });

    it(`${file}: plain-value keys (T-1152) ride in the api and worker environment as KEY = var.<lower>, never as a secret, and never reach jit`, () => {
      const hcl = read(file);
      const plainEnv = block(hcl, 'notify_plain_env');
      const secretsBlock = block(hcl, 'adapter_secrets');
      const names = new Set([...(/names\s*=\s*\[([\s\S]*?)\]/.exec(hcl.slice(hcl.indexOf('module "secrets"')))?.[1] ?? '').matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]!));
      // The callback address of `oidc` is plain too, but is built from the domain rather than a variable: see the T-1915 case below.
      const wired = Object.entries(PROVIDER_PORTS).filter(([capability]) => capability !== 'federated-idp').flatMap(([, port]) => Object.values((port as { plain?: Record<string, readonly string[]> }).plain ?? {}).flat());
      expect(wired.sort()).toEqual(['EUM_CONFIGURATION_SET', 'EUM_ORIGINATION_IDENTITY', 'EUM_REGION', 'EUM_SMS_TEMPLATES', 'SES_CONFIGURATION_SET', 'SES_FROM', 'SES_REGION', 'SES_TEMPLATES']);
      for (const k of wired) {
        const variable = k.toLowerCase();
        expect(plainEnv, k).toMatch(new RegExp(`\\b${k}\\s*=\\s*var\\.${variable}\\b`));
        expect(hcl, variable).toMatch(new RegExp(`variable "${variable}" \\{[\\s\\S]*?type\\s*=\\s*string[\\s\\S]*?default\\s*=\\s*null`));
        // Not a secret: no ECS secret mapping, no Secrets Manager container.
        expect(hcl, k).not.toMatch(new RegExp(`\\b${k}\\s*=\\s*module\\.secrets\\.arns`));
        expect(secretsBlock, k).not.toContain(k);
        expect(names.has(variable.replace(/_/g, '-')), `${k} container`).toBe(false);
      }
      // Null values are dropped, so a missing required key reaches the config as absent and boot names it.
      expect(hcl).toMatch(/notify_plain_env\s*=\s*\{\s*for k, v in merge\([\s\S]*\) : k => v if v != null/);
      for (const module of ['api', 'worker']) {
        const body = hcl.slice(hcl.indexOf(`module "${module}" {`), hcl.indexOf('\nmodule "', hcl.indexOf(`module "${module}" {`) + 10));
        expect(body, `module ${module}`).toMatch(/environment\s*=\s*merge\([^\n]*local\.notify_plain_env\)/);
      }
      const jit = hcl.slice(hcl.indexOf('module "jit" {'), hcl.indexOf('\nmodule "', hcl.indexOf('module "jit" {') + 10));
      expect(jit).not.toMatch(/notify_plain_env/);
      for (const port of ['PROVIDER_NOTIFY_SMS', 'PROVIDER_NOTIFY_EMAIL']) expect(jit, port).toMatch(new RegExp(`${port}\\s*=\\s*"sim"`));
    });

    it(`${file}: the sign-in callback address is plain, built from the domain, for the api and worker with oidc only (T-1915)`, () => {
      const hcl = read(file);
      expect(PROVIDER_PORTS['federated-idp'].plain).toEqual({ oidc: ['SOCIAL_CALLBACK_URL'] });
      expect(hcl).toContain('social_env = { for k, v in { SOCIAL_CALLBACK_URL = "https://${local.hosts.api}/auth/social/callback" } : k => v if var.provider_federated_idp == "oidc" }');
      expect(block(hcl, 'common_env')).not.toContain('SOCIAL_CALLBACK_URL');
      expect(block(hcl, 'adapter_secrets')).not.toContain('SOCIAL_CALLBACK_URL');
      for (const module of ['api', 'worker', 'jit']) {
        const body = hcl.slice(hcl.indexOf(`module "${module}" {`), hcl.indexOf('\nmodule "', hcl.indexOf(`module "${module}" {`) + 10));
        if (module === 'jit') expect(body).not.toContain('social_env');
        else expect(body, `module ${module}`).toMatch(/environment\s*=\s*merge\([^\n]*local\.social_env,/);
      }
    });

    it(`${file}: the notify variable validations allow the AWS adapters and keep postmark and twilio`, () => {
      const hcl = read(file);
      const allowed = (variable: string) => /contains\(\[([^\]]*)\]/.exec(hcl.slice(hcl.indexOf(`variable "${variable}"`)))?.[1]?.match(/"([a-z-]+)"/g)?.map((v) => v.replaceAll('"', ''));
      expect(allowed('provider_notify_email')).toEqual(['sim', 'postmark', 'ses']);
      expect(allowed('provider_notify_sms')).toEqual(['sim', 'twilio', 'eum-sms']);
      expect(hcl).toMatch(/provider_notify_email must be sim, postmark or ses/);
      expect(hcl).toMatch(/provider_notify_sms must be sim, twilio or eum-sms/);
    });

    it(`${file}: a sim choice passes the config, the API and worker receive the chosen sets and jit receives none`, () => {
      const hcl = read(file);
      const raw = { ...VALID, APP_ENV: 'staging', PROVIDER_MODE_DEFAULT: 'sandbox', PROVIDER_ESIM: 'sim', PROVIDER_INSURANCE: 'sim', PROVIDER_ORG_IDP: 'sim', PROVIDER_FEDERATED_IDP: 'sim' } as Record<string, string>;
      for (const load of [loadApiConfig, loadWorkerConfig]) expect(() => load(raw)).not.toThrow();
      // The authorisation service (jit) is mapped none of the adapter secrets and runs all four ports on sim, so it boots without them.
      expect(hcl).not.toMatch(/jit_secrets\s*=[^\n]*provider_secrets/);
      const jit = hcl.slice(hcl.indexOf('module "jit" {'), hcl.indexOf('\nmodule "', hcl.indexOf('module "jit" {') + 10));
      expect(jit).not.toMatch(/provider_secrets|adapter_secrets/);
      for (const port of ['PROVIDER_ESIM', 'PROVIDER_INSURANCE', 'PROVIDER_ORG_IDP', 'PROVIDER_FEDERATED_IDP']) expect(jit, port).toMatch(new RegExp(`${port}\\s*=\\s*"sim"`));
      expect(() => loadApiConfig({ ...raw, SERVICE_ROLE: 'jit' })).not.toThrow();
      for (const module of ['api', 'worker']) {
        const body = hcl.slice(hcl.indexOf(`module "${module}" {`), hcl.indexOf('\nmodule "', hcl.indexOf(`module "${module}" {`) + 10));
        expect(body, `module ${module}`).toMatch(/secrets\s*=\s*merge\([^\n]*local\.provider_secrets\)/);
      }
    });
  }
});

// T-1480: Terraform can choose `provider_funding = "crowded"`. The hosted-load set is five Secrets Manager containers (mapped only when chosen)
// and six plain values (api and worker only); jit and the previews stay on the simulator.
describe('Terraform can choose Crowded funding and passes the set the config needs (T-1480)', () => {
  const SECRET_ENV = ['CROWDED_API_TOKEN', 'CROWDED_BASE_URL', 'CROWDED_FUNDING_HMAC_KEY', 'CROWDED_MEMBER_HMAC_KEY', 'CROWDED_WEBHOOK_SECRETS'];
  const PLAIN_ENV = ['CROWDED_ACH_HOLD_DAYS', 'CROWDED_BINDING', 'CROWDED_PAGE_TTL_MINUTES', 'CROWDED_REDIRECT_HOSTS', 'PROVIDER_INSTITUTION_BANKING', 'PROVIDER_MEMBER_ACCOUNT'];
  const moduleBody = (hcl: string, name: string) => hcl.slice(hcl.indexOf(`module "${name}" {`), hcl.indexOf('\nmodule "', hcl.indexOf(`module "${name}" {`) + 10));
  const FILES = ['infra/terraform/envs/staging/main.tf', 'infra/terraform/envs/prod/main.tf'];

  for (const file of FILES) {
    it(`${file} V1: adapter_secrets.crowded maps exactly the five keys to their containers, funding_plain_env holds the six plain keys, and none is common`, () => {
      const hcl = read(file);
      const names = new Set([...(/names\s*=\s*\[([\s\S]*?)\]/.exec(hcl.slice(hcl.indexOf('module "secrets"')))?.[1] ?? '').matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]!));
      const adapters = block(hcl, 'adapter_secrets');
      const crowded = adapters.slice(adapters.search(/^\s*crowded\s*=\s*tomap\(\{/m));
      const body = crowded.slice(crowded.indexOf('{') + 1, crowded.indexOf('})'));
      expect(keys(body).sort()).toEqual(SECRET_ENV);
      for (const k of SECRET_ENV) {
        const container = k.toLowerCase().replace(/_/g, '-');
        expect(body, k).toMatch(new RegExp(`\\b${k}\\s*=\\s*module\\.secrets\\.arns\\["${container}"\\]`));
        expect(names.has(container), `${container} container`).toBe(true);
      }
      expect(keys(block(hcl, 'funding_plain_env')).sort()).toEqual(PLAIN_ENV);
      const common = block(hcl, 'common_env') + block(hcl, 'common_secrets');
      for (const k of [...SECRET_ENV, ...PLAIN_ENV]) expect(common, k).not.toMatch(new RegExp(`\\b${k}\\b`));
      expect(hcl).toMatch(/var\.provider_funding == "crowded" \? local\.adapter_secrets\["crowded"\] : tomap\(\{\}\)/);
      const allowed = /contains\(\[([^\]]*)\]/.exec(hcl.slice(hcl.indexOf('variable "provider_funding"')))?.[1]?.match(/"([a-z-]+)"/g)?.map((v) => v.replaceAll('"', ''));
      expect(allowed).toEqual(['sim', 'crowded']);
      expect(hcl).toMatch(/provider_funding must be sim or crowded/);
      expect(hcl).toMatch(/PROVIDER_MEMBER_ACCOUNT\s*=\s*"crowded"/);
      expect(hcl).toMatch(/PROVIDER_INSTITUTION_BANKING\s*=\s*"crowded"/);
      expect(hcl).toMatch(/CROWDED_PAGE_TTL_MINUTES\s*=\s*"1440"/);
      expect(hcl).toMatch(/CROWDED_ACH_HOLD_DAYS\s*=\s*var\.crowded_ach_hold_days == null \? null : tostring\(var\.crowded_ach_hold_days\)/);
      // The hold days have no default and a null-safe validation: `||` would evaluate floor(null) and error.
      expect(hcl).toMatch(/variable "crowded_ach_hold_days" \{[\s\S]*?type\s*=\s*number[\s\S]*?default\s*=\s*null/);
      expect(hcl).toContain('var.crowded_ach_hold_days == null ? true : (floor(var.crowded_ach_hold_days) == var.crowded_ach_hold_days && var.crowded_ach_hold_days >= 1 && var.crowded_ach_hold_days <= 10)');
    });

    it(`${file} T-1522 V1: the root has no Stripe wiring at all`, () => {
      expect(read(file)).not.toMatch(/stripe/i);
    });

    it(`${file} V3: funding_plain_env reaches the api and worker and never jit`, () => {
      const hcl = read(file);
      for (const name of ['api', 'worker']) expect(moduleBody(hcl, name), name).toMatch(/environment\s*=\s*merge\([^\n]*local\.funding_plain_env, local\.notify_plain_env\)/);
      const jit = moduleBody(hcl, 'jit');
      expect(jit).not.toMatch(/funding_plain_env|CROWDED_|PROVIDER_MEMBER_ACCOUNT|PROVIDER_INSTITUTION_BANKING|provider_secrets|adapter_secrets/);
      expect(jit).toMatch(/PROVIDER_FUNDING\s*=\s*"sim"/);
      expect(hcl).not.toMatch(/jit_secrets\s*=[^\n]*(crowded|provider_secrets)/);
      expect(hcl).toMatch(/resource "terraform_data" "crowded_funding_required"/);
    });
  }

  it('V2: the eleven keys Terraform passes load through the API and worker config, and every required one is needed', () => {
    const SECRETS = {
      CROWDED_BASE_URL: 'https://sandbox.crowded.example',
      CROWDED_API_TOKEN: 'crowded-token-0123456789',
      CROWDED_WEBHOOK_SECRETS: 'whsec_new,whsec_old',
      CROWDED_MEMBER_HMAC_KEY: 'm'.repeat(40),
      CROWDED_FUNDING_HMAC_KEY: 'f'.repeat(40),
    };
    const PLAIN = {
      PROVIDER_MEMBER_ACCOUNT: 'crowded',
      PROVIDER_INSTITUTION_BANKING: 'crowded',
      CROWDED_ACH_HOLD_DAYS: '3',
      CROWDED_BINDING: 'sandbox',
      CROWDED_PAGE_TTL_MINUTES: '1440',
      CROWDED_REDIRECT_HOSTS: 'app.zuzime.com,zuzime.com',
    };
    expect(Object.keys({ ...SECRETS, ...PLAIN }).sort()).toEqual([...SECRET_ENV, ...PLAIN_ENV].sort());
    const raw = { ...VALID, APP_ENV: 'staging', PROVIDER_MODE_DEFAULT: 'sandbox', PROVIDER_FUNDING: 'crowded', ...SECRETS, ...PLAIN } as Record<string, string>;
    for (const load of [loadApiConfig, loadWorkerConfig]) {
      expect(() => load(raw)).not.toThrow();
      for (const k of [...Object.keys(SECRETS), 'PROVIDER_MEMBER_ACCOUNT', 'CROWDED_ACH_HOLD_DAYS', 'CROWDED_REDIRECT_HOSTS']) {
        const { [k]: _dropped, ...rest } = raw;
        expect(() => load(rest), k).toThrow(new RegExp(k));
      }
    }
  });

  it('V3: the previews stay on the simulator, with no funding choice and no Crowded key', () => {
    const preview = read('infra/preview/main.tf');
    expect(preview).not.toMatch(/CROWDED_|PROVIDER_FUNDING|PROVIDER_MEMBER_ACCOUNT|PROVIDER_INSTITUTION_BANKING/);
    expect(preview).not.toMatch(/stripe/i);
  });
});

// T-1214: staging runs the WebAuthn passkey leg; prod passes none of its keys and so keeps refusing to boot on the simulated auth port.
describe('staging passes the passkey keys the config reads, and prod passes none (T-1214)', () => {
  const staging = read('infra/terraform/envs/staging/main.tf');
  const prodHcl = read('infra/terraform/envs/prod/main.tf');
  const moduleBody = (hcl: string, name: string) => hcl.slice(hcl.indexOf(`module "${name}" {`), hcl.indexOf('\nmodule "', hcl.indexOf(`module "${name}" {`) + 10));
  const PASSKEY_KEYS = ['AUTH_ORIGINS', 'AUTH_RP_ID', 'PROVIDER_AUTH_PASSKEY'];

  it('sets exactly the three keys, and both the API and the worker config read each of them', () => {
    expect(keys(block(staging, 'auth_passkey_env')).sort()).toEqual(PASSKEY_KEYS);
    for (const schema of [apiConfigSchema, workerConfigSchema]) {
      for (const k of PASSKEY_KEYS) expect(Object.keys((schema as unknown as { shape: Shape }).shape), k).toContain(k);
    }
    expect(AUTH_PASSKEY_PORT.env).toBe('PROVIDER_AUTH_PASSKEY');
    expect([...AUTH_PASSKEY_PORT.adapters.webauthn].sort()).toEqual(['AUTH_ORIGINS', 'AUTH_RP_ID']);
  });

  it('chooses webauthn, takes the rpId from the domain and builds the origins from it and the Android hash list', () => {
    const body = block(staging, 'auth_passkey_env');
    expect(body).toMatch(/PROVIDER_AUTH_PASSKEY\s*=\s*"webauthn"/);
    expect(body).toMatch(/AUTH_RP_ID\s*=\s*var\.domain\s*$/m);
    expect(body).toMatch(/AUTH_ORIGINS\s*=\s*join\(",", concat\(\["https:\/\/\$\{var\.domain\}"\], \[for h in var\.auth_android_apk_key_hashes : "android:apk-key-hash:\$\{h\}"\]\)\)/);
    const variables = read('infra/terraform/envs/staging/variables.tf');
    expect(variables).toMatch(/variable "auth_android_apk_key_hashes" \{[\s\S]*?type\s*=\s*list\(string\)[\s\S]*?default\s*=\s*\[\]/);
    expect(variables).toContain('can(regex("^[A-Za-z0-9_-]{43}$", h))');
  });

  it('passes values the config accepts for staging: the https origin alone, and with an Android hash', () => {
    const raw = { ...VALID, APP_ENV: 'staging', PROVIDER_MODE_DEFAULT: 'sandbox', PROVIDER_AUTH_PASSKEY: 'webauthn', AUTH_RP_ID: 'staging.zuzime.com' } as Record<string, string>;
    const hash = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO-_';
    for (const origins of ['https://staging.zuzime.com', `https://staging.zuzime.com,android:apk-key-hash:${hash}`]) {
      for (const load of [loadApiConfig, loadWorkerConfig]) expect(() => load({ ...raw, AUTH_ORIGINS: origins }), origins).not.toThrow();
    }
    // Any other domain fails the config's own rule at boot, which is the intended loud failure.
    expect(() => loadApiConfig({ ...raw, AUTH_RP_ID: 'staging.zuz.example', AUTH_ORIGINS: 'https://staging.zuz.example' })).toThrow(/AUTH_RP_ID/);
  });

  it('gives the api and worker services the keys and never jit', () => {
    for (const name of ['api', 'worker']) expect(moduleBody(staging, name), name).toMatch(/environment\s*=\s*merge\([^\n]*local\.auth_passkey_env, local\.staff_auth_env, local\.staff_alert_env/);
    const jit = moduleBody(staging, 'jit');
    expect(jit).not.toMatch(/auth_passkey_env|PROVIDER_AUTH_PASSKEY|AUTH_RP_ID|AUTH_ORIGINS/);
    expect(block(staging, 'common_env')).not.toMatch(/PROVIDER_AUTH_PASSKEY|AUTH_RP_ID|AUTH_ORIGINS/);
  });

  it('leaves prod unchanged: no passkey key anywhere in its root', () => {
    // The member leg only: STAFF_AUTH_RP_ID (T-1497) is a different key, so the member names must not follow a STAFF_ prefix or a word character.
    expect(prodHcl).not.toMatch(/PROVIDER_AUTH_PASSKEY|(?<![A-Z_])AUTH_RP_ID|(?<![A-Z_])AUTH_ORIGINS|auth_passkey_env|auth_android_apk_key_hashes/);
    expect(read('infra/terraform/envs/prod/variables.tf')).not.toMatch(/auth_android_apk_key_hashes/);
  });
});

// T-1497 (ADR-020 section 2, T-1506): both roots run the staff passkey binding on the admin host, on the api and worker only.
describe('staging and prod pass the staff passkey keys the config reads (T-1497)', () => {
  const STAFF_KEYS = ['STAFF_AUTH_ORIGIN', 'STAFF_AUTH_PASSKEY', 'STAFF_AUTH_RP_ID'];
  const moduleBody = (hcl: string, name: string) => hcl.slice(hcl.indexOf(`module "${name}" {`), hcl.indexOf('\nmodule "', hcl.indexOf(`module "${name}" {`) + 10));
  const roots = [
    { file: 'infra/terraform/envs/staging/main.tf', appEnv: 'staging', rpId: 'admin.staging.zuzime.com', other: 'admin.zuzime.com' },
    { file: 'infra/terraform/envs/prod/main.tf', appEnv: 'prod', rpId: 'admin.zuzime.com', other: 'admin.staging.zuzime.com' },
  ];

  for (const { file, appEnv, rpId, other } of roots) {
    describe(file, () => {
      const hcl = read(file);

      it('sets exactly the three keys, and both the API and the worker config read each of them', () => {
        expect(keys(block(hcl, 'staff_auth_env')).sort()).toEqual(STAFF_KEYS);
        for (const schema of [apiConfigSchema, workerConfigSchema]) {
          for (const k of STAFF_KEYS) expect(Object.keys((schema as unknown as { shape: Shape }).shape), k).toContain(k);
        }
      });

      it('chooses webauthn and takes the rpId and the single origin from the admin host', () => {
        const body = block(hcl, 'staff_auth_env');
        expect(body).toMatch(/STAFF_AUTH_PASSKEY\s*=\s*"webauthn"/);
        expect(body).toMatch(/STAFF_AUTH_RP_ID\s*=\s*local\.hosts\.admin\s*$/m);
        expect(body).toMatch(/STAFF_AUTH_ORIGIN\s*=\s*"https:\/\/\$\{local\.hosts\.admin\}"\s*$/m);
        expect(block(hcl, 'hosts')).toMatch(/admin\s*=\s*"admin\.\$\{var\.domain\}"/);
      });

      it('gives the api and worker services the keys and never jit or the shared environment', () => {
        for (const name of ['api', 'worker']) expect(moduleBody(hcl, name), name).toMatch(/environment\s*=\s*merge\([^\n]*local\.staff_auth_env/);
        expect(moduleBody(hcl, 'jit')).not.toMatch(/staff_auth_env|STAFF_AUTH/);
        expect(block(hcl, 'common_env')).not.toMatch(/STAFF_AUTH/);
      });

      it('passes values the config accepts for this environment, and refuses the other environment\'s host', () => {
        const staff = { STAFF_AUTH_PASSKEY: 'webauthn', STAFF_AUTH_RP_ID: rpId, STAFF_AUTH_ORIGIN: `https://${rpId}` };
        const raw = { ...VALID, APP_ENV: appEnv, PROVIDER_MODE_DEFAULT: 'sandbox', ...staff } as Record<string, string>;
        const staffProblem = (load: (e: Record<string, string>) => unknown, e: Record<string, string>): string => {
          try {
            load(e);
            return '';
          } catch (err) {
            return String((err as Error).message).split('\n').filter((l) => /STAFF_AUTH/.test(l)).join('\n');
          }
        };
        for (const load of [loadApiConfig, loadWorkerConfig]) {
          expect(staffProblem(load, raw), 'the Terraform values').toBe('');
          expect(staffProblem(load, { ...raw, STAFF_AUTH_RP_ID: other, STAFF_AUTH_ORIGIN: `https://${other}` }), 'the other environment\'s host').toMatch(/STAFF_AUTH_RP_ID/);
          expect(staffProblem(load, { ...raw, STAFF_AUTH_PASSKEY: 'sim' }), 'sim with the host keys set').toMatch(/must not be set while STAFF_AUTH_PASSKEY is sim/);
        }
      });
    });
  }
});

describe('the service roles Terraform passes are ones the processes know (T-0063)', () => {
  for (const file of ['infra/terraform/envs/staging/main.tf', 'infra/terraform/envs/prod/main.tf']) {
    it(`${file}: api and jit services get a role the API config accepts, the worker gets worker`, () => {
      const hcl = read(file);
      const roles = [...hcl.matchAll(/module "(api|jit|worker)" \{[\s\S]*?SERVICE_ROLE\s*=\s*"([a-z]+)"/g)].map((m) => [m[1]!, m[2]!] as const);
      expect(roles.map(([module]) => module).sort()).toEqual(['api', 'jit', 'worker']);
      // The load balancer health-checks both on the status route; the module's default /healthz is the console's and the API serves none.
      for (const module of ['api', 'jit']) {
        const block = hcl.slice(hcl.indexOf(`module "${module}" {`), hcl.indexOf('module "', hcl.indexOf(`module "${module}" {`) + 10));
        expect(block, `module ${module}`).toMatch(/health_check_path\s*=\s*"\/v1\/status"/);
      }
      for (const [module, role] of roles) {
        expect(role, `module ${module}`).toBe(module);
        if (module !== 'worker') expect(() => loadApiConfig({ ...VALID, APP_ENV: 'staging', PROVIDER_MODE_DEFAULT: 'sim', SERVICE_ROLE: role } as Record<string, string>)).not.toThrow();
      }
    });
  }
});

describe('the API reports the image tag Terraform deploys (T-0095)', () => {
  for (const file of ['infra/terraform/envs/staging/main.tf', 'infra/terraform/envs/prod/main.tf']) {
    it(`${file}: IMAGE_TAG = var.image_tag reaches the api and jit containers, and a release tag passes the config`, () => {
      const hcl = read(file);
      expect(block(hcl, 'common_env')).toMatch(/^\s*IMAGE_TAG\s*=\s*var\.image_tag\s*$/m);
      // Both services run the api image with common_env merged in first, so each gets the tag of the image it runs.
      for (const module of ['api', 'jit']) {
        const body = hcl.slice(hcl.indexOf(`module "${module}" {`), hcl.indexOf('\nmodule "', hcl.indexOf(`module "${module}" {`) + 10));
        // T-0088: the image is pinned by the release record's api digest (jit runs the api image), never by the tag.
        expect(body, `module ${module}`).toMatch(/image\s*=\s*"\$\{var\.ecr_registry\}\/zuz\/api@\$\{var\.image_digests\["api"\]\}"/);
        expect(body, `module ${module}`).not.toMatch(/image[ \t]*=[ \t]*".*:\$\{var\.image_tag\}"/);
        expect(body, `module ${module}`).toMatch(/environment\s*=\s*merge\(local\.common_env,/);
        expect(body, `module ${module}`).not.toMatch(/IMAGE_TAG/);
      }
      // T-0088: no image line in the root names the tag; the tag only names the release (IMAGE_TAG above).
      const images = [...hcl.matchAll(/^[ \t]*image[ \t]*=[ \t]*"(.*)"[ \t]*$/gm)].map((m) => m[1]);
      expect(images).toEqual(['migrate', 'api', 'api', 'worker', 'admin', 'console'].map((r) => `\${var.ecr_registry}/zuz/${r}@\${var.image_digests["${r}"]}`));
      expect(hcl).not.toMatch(/:\$\{var\.image_tag\}/);
      expect(loadApiConfig({ ...VALID, APP_ENV: 'staging', PROVIDER_MODE_DEFAULT: 'sandbox', IMAGE_TAG: 'sha-0123456789ab' }).IMAGE_TAG).toBe('sha-0123456789ab');
    });
  }
});

describe('node-postgres reads what Terraform passes (T-0025)', () => {
  it('takes the password from PGPASSWORD when DATABASE_URL carries none, and loads the CA from sslrootcert', () => {
    const before = process.env['PGPASSWORD'];
    process.env['PGPASSWORD'] = 'from-secrets-manager';
    try {
      const client = new pg.Client({ connectionString: `postgres://club_app@db.internal:5432/club?sslmode=verify-full&sslrootcert=${path.join(ROOT, 'db/certs/rds-global-bundle.pem')}` });
      const params = (client as unknown as { connectionParameters: { password: string; ssl: { ca?: string } } }).connectionParameters;
      expect(params.password).toBe('from-secrets-manager');
      expect(params.ssl.ca).toBe(read('db/certs/rds-global-bundle.pem'));
    } finally {
      if (before === undefined) delete process.env['PGPASSWORD'];
      else process.env['PGPASSWORD'] = before;
    }
  });
});

describe('the authorisation service connects as club_jit with its own password (T-0045)', () => {
  for (const file of ['infra/terraform/envs/staging/main.tf', 'infra/terraform/envs/prod/main.tf']) {
    it(`${file}: module jit carries the club_jit URL and db-jit-password, and no other service does`, () => {
      const hcl = read(file);
      const block = (name: string) => hcl.slice(hcl.indexOf(`module "${name}" {`), hcl.indexOf('\nmodule "', hcl.indexOf(`module "${name}" {`) + 10));
      expect(hcl).toMatch(/jit_database_url\s*=\s*"postgres:\/\/club_jit@/);
      expect(hcl).toMatch(/jit_secrets\s*=\s*merge\(local\.common_secrets,\s*\{\s*PGPASSWORD\s*=\s*module\.secrets\.arns\["db-jit-password"\]/);
      const jit = block('jit');
      expect(jit).toMatch(/DATABASE_URL\s*=\s*local\.jit_database_url/);
      expect(jit).toMatch(/secrets\s*=\s*local\.jit_secrets/);
      expect(jit).not.toMatch(/club_app|db-app-password|common_secrets/);
      for (const other of ['api', 'worker']) {
        expect(block(other), `module ${other}`).not.toMatch(/jit_database_url|jit_secrets|db-jit-password/);
      }
      // The URL carries no password: it comes from PGPASSWORD, as for the other roles.
      expect(hcl).not.toMatch(/postgres:\/\/club_jit:/);
    });
  }
});

// T-0068: the console's roster import (900 KB) crosses the public ALB, whose WAF blocks bodies over 8 KB (SizeRestrictions_BODY). T-1500: the exempt route
// is a list (the admin console's legal-text proposal joins it).
// Without a terraform binary this is the proof; infra/terraform/tests/alb.tftest.hcl asserts the planned rules where one exists.
describe('the WAF lets one route past the body-size rule and no other (T-0068)', () => {
  const alb = read('infra/terraform/modules/alb/main.tf');
  const vars = read('infra/terraform/modules/alb/variables.tf');
  const rule = (name: string) => {
    const at = alb.indexOf(`name     = "${name}"`);
    expect(at, name).toBeGreaterThan(-1);
    const start = alb.lastIndexOf('dynamic "rule"', at);
    const next = alb.indexOf('\n  dynamic "rule"', at);
    return alb.slice(start, next < 0 ? undefined : next);
  };

  it('keeps the managed rule group, and the rule is relaxed by an override of that one rule, never by removing the group', () => {
    expect(vars).toMatch(/default\s*=\s*\[\s*"AWSManagedRulesCommonRuleSet"/);
    expect(alb).toMatch(/managed_rule_group_statement\s*\{/);
    expect(alb).not.toMatch(/excluded_rule/);
    // The only scope-downs are the two SSO rate rules' (T-1133), the join rate rule's (T-2297) and the admin /auth/ rate rule's (T-1500): a managed group is never narrowed.
    expect([...alb.matchAll(/scope_down_statement\s*\{/g)]).toHaveLength(4);
    const managed = alb.slice(alb.indexOf('for_each = { for i, g in var.managed_rule_groups'), alb.indexOf('body-size-outside-exempt-host'));
    expect(managed).not.toMatch(/scope_down_statement/);
    expect([...alb.matchAll(/rule_action_override\s*"?\s*\{/g)]).toHaveLength(1);
    expect([...alb.matchAll(/\bname\s*=\s*"SizeRestrictions_BODY"/g)]).toHaveLength(1);
    const override = alb.slice(alb.indexOf('dynamic "rule_action_override"'), alb.indexOf('dynamic "rule_action_override"') + 400);
    expect(override).toMatch(/action_to_use\s*\{\s*count\s*\{\}/);
    expect(override).not.toMatch(/allow\s*\{/);
    // Only the common rule set, and only when a route is named.
    expect(override).toMatch(/rule\.key == "AWSManagedRulesCommonRuleSet" && length\(var\.large_body_routes\) > 0/);
    // The override never turns the group's own action off.
    expect(alb).toMatch(/override_action\s*\{\s*none\s*\{\}/);
  });

  it('blocks the labelled request when the host, the method for the host or the path for the host and method is not an exempt one, after the managed groups', () => {
    const idx = '$' + '{exempt.value.index}';
    const parts = {
      host: { name: 'body-size-outside-exempt-host', leaf: /regex_string\s*=\s*local\.host_regex\[exempt_host\.value\][\s\S]*single_header\s*\{\s*name\s*=\s*"host"[\s\S]*type\s*=\s*"LOWERCASE"/, priority: 50, nots: 1 },
      method: { name: `body-size-outside-exempt-method-${idx}`, leaf: /search_string\s*=\s*exempt_method\.value[\s\S]*method\s*\{\}/, priority: /priority\s*=\s*51 \+ exempt\.value\.index/, nots: 1 },
      path: { name: `body-size-outside-exempt-path-${idx}`, leaf: /regex_match_statement[\s\S]*regex_string\s*=\s*length\(exempt\.value\.paths\) == 1 \? exempt\.value\.paths\[0\] : join\("\|", \[for p in exempt\.value\.paths : "\(\$\{p\}\)"\]\)[\s\S]*uri_path\s*\{\}/, priority: /priority\s*=\s*70 \+ exempt\.value\.index/, nots: 1 },
    };
    for (const [n, { name, leaf, priority, nots }] of Object.entries(parts)) {
      const r = rule(name);
      expect(r, n).toMatch(/block\s*\{\}/);
      expect(r, n).toMatch(/key\s*=\s*"awswaf:managed:aws:core-rule-set:SizeRestrictions_Body"/);
      // The provider allows three statement levels: and -> not -> one leaf, never deeper; the "one of the routes" test is an and over nots, never an or.
      expect(r, n).toMatch(/and_statement[\s\S]*label_match_statement[\s\S]*not_statement/);
      expect([...r.matchAll(/and_statement\s*\{/g)], n).toHaveLength(1);
      expect([...r.matchAll(/not_statement\s*\{/g)], n).toHaveLength(nots);
      expect([...r.matchAll(/or_statement\s*\{/g)], n).toHaveLength(0);
      expect(r, n).toMatch(leaf);
      if (typeof priority === 'number') expect(Number(/priority\s*=\s*(\d+)/.exec(r)?.[1]), n).toBe(priority);
      else expect(r, n).toMatch(priority);
    }
    // The managed groups take 10 + index (three by default), the sso and admin rules 2 to 5, the webhook rule 100: the companion rules sit between.
    expect(alb).toMatch(/priority\s*=\s*100\b/);
    expect(70 + 19).toBeLessThan(100); // 20 host and method pairs at most (the variable's validation)
    expect([...alb.matchAll(/^\s*name\s*=\s*"body-size-outside-exempt-/gm)]).toHaveLength(3);
    // The path and method rules also pin the host they are for.
    for (const n of ['method', 'path']) expect(rule(parts[n as 'method' | 'path'].name), n).toMatch(/regex_string\s*=\s*local\.host_regex\[exempt(\.value\.host|\.key)\][\s\S]*single_header\s*\{\s*name\s*=\s*"host"/);
  });

  it('is a module variable that defaults to no exemption, the method defaults to POST, and the list is bounded', () => {
    const v = vars.slice(vars.indexOf('variable "large_body_routes"'), vars.indexOf('variable "admin_host_rules"'));
    expect(v).toMatch(/type\s*=\s*list\(object\(/);
    expect(v).toMatch(/default\s*=\s*\[\]/);
    expect(v).toMatch(/method\s*=\s*optional\(string,\s*"POST"\)/);
    expect(v).toMatch(/<= 8 &&[\s\S]*<= 20/);
    expect(v).toMatch(/<= 200/);
    expect(vars).not.toMatch(/variable "large_body_route"/);
  });

  for (const file of ['infra/terraform/envs/staging/main.tf', 'infra/terraform/envs/prod/main.tf']) {
    it(`${file}: the public ALB exempts the roster import (IL API host) and the admin host's legal proposal, the internal ALB the roster import and the API's legal proposal`, () => {
      const hcl = read(file);
      const alb = hcl.slice(hcl.indexOf('module "alb" {'), hcl.indexOf('module "internal_alb" {'));
      const internal = hcl.slice(hcl.indexOf('module "internal_alb" {'), hcl.indexOf('module "api" {'));
      const routes = (body: string) => [...(/large_body_routes\s*=\s*\[([\s\S]*?)\n\s*\]/.exec(body)?.[1] ?? '').matchAll(/host\s*=\s*([^,]+),\s*path_regex\s*=\s*([^}]+?)\s*\}/g)].map((m) => [m[1]!.trim(), m[2]!.trim()]);
      // The roster import stays the first entry on both ALBs (T-0068).
      expect(routes(alb)[0]).toEqual(['local.market_hosts["il"].api', '"^/v1/institutions/[0-9a-f-]+/rosters$"']);
      expect(routes(internal)[0]).toEqual(['local.internal_api_host', '"^/v1/institutions/[0-9a-f-]+/rosters$"']);
      expect(routes(alb)).toHaveLength(2);
      expect(routes(internal)).toHaveLength(2);
      expect(alb).not.toMatch(/method\s*=\s*"/);
      expect(hcl.match(/large_body_routes\s*=/g)).toHaveLength(2);
      expect(hcl).not.toMatch(/large_body_route\s*=/);
      // The path is the one the console posts to: the OpenAPI operation importRoster.
      expect(read('contracts/openapi.yaml')).toMatch(/\/institutions\/\{id\}\/rosters:\s+post:\s+operationId: importRoster/);
      expect(read('apps/console/src/api.ts')).toMatch(/c\.post\('\/institutions\/\{id\}\/rosters'/);
    });
  }
});

// T-1133: the edge rate rules on the public SSO paths. Without a terraform binary this is the proof; alb.tftest.hcl and markets.tftest.hcl
// assert the plan.
describe('the WAF rate-limits the SSO paths per IP (T-1133)', () => {
  const alb = read('infra/terraform/modules/alb/main.tf');
  const vars = read('infra/terraform/modules/alb/variables.tf');
  const rule = (name: string) => {
    const at = alb.indexOf(`name     = "${name}"`);
    expect(at, name).toBeGreaterThan(-1);
    return alb.slice(alb.lastIndexOf('dynamic "rule"', at), alb.indexOf('\n  dynamic "rule"', at));
  };
  const local = (name: string) => new RegExp(JSON.parse(new RegExp(`${name}\\s*=\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(alb)![1]!) as string);
  const start = local('sso_start_path_regex');
  const other = local('sso_other_path_regex');

  it('two per-IP rate rules that block, right after the global limit: the starts on their own budget of 20, the callback and exchange on 100', () => {
    for (const [name, limit, regex, priority] of [['sso-start-rate-limit', 'start_per_5_minutes', 'sso_start_path_regex', 2], ['sso-rate-limit', 'other_per_5_minutes', 'sso_other_path_regex', 3]] as const) {
      const r = rule(name);
      expect(r, name).toMatch(new RegExp(`for_each\\s*=\\s*var\\.sso_rate_limits == null \\? \\[\\] : \\[var\\.sso_rate_limits\\.${limit}\\]`));
      expect(r, name).toMatch(new RegExp(`priority\\s*=\\s*${priority}\\n`));
      expect(r, name).toMatch(/action\s*\{\s*block\s*\{\}/);
      expect(r, name).toMatch(new RegExp(`rate_based_statement\\s*\\{\\s*limit\\s*=\\s*rule\\.value\\s*aggregate_key_type\\s*=\\s*"IP"\\s*scope_down_statement\\s*\\{\\s*regex_match_statement\\s*\\{\\s*regex_string\\s*=\\s*local\\.${regex}\\s*field_to_match\\s*\\{\\s*uri_path\\s*\\{\\}`));
    }
    const v = vars.slice(vars.indexOf('variable "sso_rate_limits"'), vars.indexOf('variable "log_kms_key_arn"'));
    expect(v).toMatch(/start_per_5_minutes\s*=\s*optional\(number,\s*20\)/);
    expect(v).toMatch(/other_per_5_minutes\s*=\s*optional\(number,\s*100\)/);
    expect(v).toMatch(/default\s*=\s*\{\}/);
  });

  it('the start regex covers exactly the start operations and the other regex the callback and exchange, from routes.ts', () => {
    const routes = read('apps/api/src/routes.ts');
    // The staff-only unlink under /admin/ (T-1816) is no sign-in path: it needs a staff token and a step-up.
    const sso = [...routes.matchAll(/path: '((?!\/admin\/)[^']*sso[^']*)'/g)].map((m) => `/v1${m[1]!.replace(/\{[^}]+\}/g, '0198f0a1-0000-7000-8000-000000000000')}`);
    expect(sso.length).toBeGreaterThanOrEqual(4);
    for (const p of sso) expect([start.test(p), other.test(p)], p).toEqual(p.endsWith('/start') ? [true, false] : [false, true]);
    // T-2390: the API serves the same operations without /v1.
    for (const p of sso.map((v) => v.slice('/v1'.length))) expect([start.test(p), other.test(p)], p).toEqual(p.endsWith('/start') ? [true, false] : [false, true]);
    for (const p of ['/v1/institutions/x/rosters', '/v1/institutions/x/sso', '/v1/sso', '/v1/sso/other', '/v1/auth/otp/start', '/v2/sso/callback', '/v1/institutions/x/y/sso/start']) expect(start.test(p) || other.test(p), p).toBe(false);
  });

  for (const file of ['infra/terraform/envs/staging/main.tf', 'infra/terraform/envs/prod/main.tf']) {
    it(`${file}: the rules stay on the public ALB and are off on the internal ALB (every request there is from a console task)`, () => {
      const hcl = read(file);
      const internal = hcl.slice(hcl.indexOf('module "internal_alb" {'), hcl.indexOf('\n}\n', hcl.indexOf('module "internal_alb" {')));
      expect(internal).toMatch(/\n\s*sso_rate_limits\s*=\s*null\n/);
      expect(hcl.match(/sso_rate_limits\s*=/g)).toHaveLength(1);
    });
  }
});

// T-0069: the console reaches the IL API through an internal ALB, not the NAT gateway and the public ALB, and the API's client-address rule
// (apps/api/src/institutions/us-banking.ts, tested in us-banking.test.ts) skips the one private hop that ALB appends.
describe('the console calls the API over the internal ALB (T-0069)', () => {
  for (const file of ['infra/terraform/envs/staging/main.tf', 'infra/terraform/envs/prod/main.tf']) {
    it(`${file}: CONSOLE_API_URL is the internal host, on an internal ALB that forwards only that host to the IL API`, () => {
      const hcl = read(file);
      const slice = (start: string, end: string) => hcl.slice(hcl.indexOf(start), hcl.indexOf(end, hcl.indexOf(start) + 10));
      expect(hcl).toMatch(/internal_api_host\s*=\s*"api-il-internal\.\$\{var\.domain\}"/);
      // The host is covered by the wildcard certificate (one label under the domain) and is not the public IL host.
      expect(hcl).toMatch(/subject_alternative_names\s*=\s*\["\*\.\$\{var\.domain\}"\]/);
      expect(hcl).not.toMatch(/internal_api_host\s*=\s*local\.market_hosts/);
      expect(slice('module "console" {', '\nresource "aws_vpc_security_group_ingress_rule" "db_from_services"')).toMatch(/CONSOLE_API_URL\s*=\s*"https:\/\/\$\{local\.internal_api_host\}\/v1"/);
      expect(hcl).not.toMatch(/CONSOLE_API_URL\s*=\s*"https:\/\/\$\{local\.market_hosts/);
      const alb = slice('module "internal_alb" {', '\nmodule "api" {');
      expect(alb).toMatch(/internal\s*=\s*true/);
      expect(alb).toMatch(/subnet_ids\s*=\s*module\.network\.private_subnet_ids/);
      expect(alb).toMatch(/host\s*=\s*local\.internal_api_host/);
      // The trust boundary: only the two console services' task security groups may connect (T-1497 adds the admin service), never the VPC CIDR (anything else inside it could forge x-forwarded-for).
      expect(alb).toMatch(/allowed_security_group_ids\s*=\s*\[module\.console\.security_group_id, module\.admin\.security_group_id\]/);
      expect(alb).not.toMatch(/vpc_cidr\s*=\s*"|0\.0\.0\.0\/0/);
      const rule = slice('resource "aws_lb_listener_rule" "api_internal" {', '\nresource "aws_vpc_security_group_ingress_rule" "api_il_from_internal_alb"');
      expect(rule).toMatch(/listener_arn\s*=\s*module\.internal_alb\.https_listener_arn/);
      // T-1544: the service's second target group: a target group can belong to one load balancer, and target_group_arn is on the public ALB.
      expect(rule).toMatch(/target_group_arn\s*=\s*module\.api\["il"\]\.internal_target_group_arn/);
      expect(rule).not.toMatch(/module\.api\["il"\]\.target_group_arn/);
      expect(rule).toMatch(/values\s*=\s*\[local\.internal_api_host\]/);
      const sg = slice('resource "aws_vpc_security_group_ingress_rule" "api_il_from_internal_alb" {', '\n}\n');
      expect(sg).toMatch(/referenced_security_group_id\s*=\s*module\.internal_alb\.security_group_id/);
      expect(sg).toMatch(/security_group_id\s*=\s*module\.api\["il"\]\.security_group_id/);
      // The record resolves the host to the internal ALB only.
      expect(slice('resource "aws_route53_record" "api_internal" {', '\n}\n')).toMatch(/name\s*=\s*module\.internal_alb\.dns_name/);
      // The public ALB still has no rule for the internal host: a request carrying that Host header from the internet gets the 404 default.
      expect(hcl.match(/host_headers\s*=\s*\[local\.internal_api_host\]/g) ?? []).toHaveLength(0);
    });
  }

  it('the module admits only the named security groups when given, and the VPC CIDR only when none is named', () => {
    const alb = read('infra/terraform/modules/alb/main.tf');
    const vars = read('infra/terraform/modules/alb/variables.tf');
    expect(vars).toMatch(/variable "allowed_security_group_ids"[\s\S]*?default\s*=\s*\[\]/);
    expect(alb).toMatch(/"https_internal"[\s\S]*?count\s*=\s*var\.internal && length\(var\.allowed_security_group_ids\) == 0 \? 1 : 0/);
    expect(alb).toMatch(/"https_from_security_group"[\s\S]*?count\s*=\s*var\.internal \? length\(var\.allowed_security_group_ids\) : 0[\s\S]*?referenced_security_group_id\s*=\s*var\.allowed_security_group_ids\[count\.index\]/);
    expect(alb).not.toMatch(/for_each\s*=\s*var\.internal \? toset\(var\.allowed/); // an unknown id (a service in the same apply) would fail a for_each at plan
    expect(alb).not.toMatch(/Client VPN/);
  });

  it('the module ALB is internal-only when asked: no 0.0.0.0/0 ingress, the VPC CIDR instead', () => {
    const alb = read('infra/terraform/modules/alb/main.tf');
    expect(alb).toMatch(/https_public[\s\S]*count\s*=\s*var\.internal \? 0 : 1/);
    expect(alb).toMatch(/https_internal[\s\S]*count\s*=\s*var\.internal && length\(var\.allowed_security_group_ids\) == 0 \? 1 : 0/);
  });
});

// T-1174: api.<domain> is the host the apps and the member token issuer name. Phase 1 fronts the IL API with it: an A record to the public
// ALB and the IL api rule matching it beside api-il.<domain>. (The behaviour is asserted in infra/terraform/tests/markets.tftest.hcl.)
describe('api.<domain> fronts the IL API (T-1174)', () => {
  for (const file of ['infra/terraform/envs/staging/main.tf', 'infra/terraform/envs/prod/main.tf']) {
    it(`${file}: the token issuer, the DNS record and the IL listener rule name the same host`, () => {
      const hcl = read(file);
      expect(hcl).toMatch(/\bapi\s*=\s*"api\.\$\{var\.domain\}"/);
      expect(hcl).toMatch(/token_issuer\s*=\s*"https:\/\/api\.\$\{var\.domain\}"/);
      const slice = (start: string) => hcl.slice(hcl.indexOf(start), hcl.indexOf('\n}\n', hcl.indexOf(start)));
      const rec = slice('resource "aws_route53_record" "api_public" {');
      expect(rec).toMatch(/name\s*=\s*local\.hosts\.api/);
      expect(rec).toMatch(/name\s*=\s*module\.alb\.dns_name/);
      expect(hcl).toMatch(/k == "il" \? local\.hosts\.api : null/);
      expect(hcl).toMatch(/host_headers\s*=\s*local\.api_host_headers\[each\.key\]/);
    });
  }
});

// T-1481: the standing preview API. infra/preview plans one standing instance beside the per-PR stacks: APP_ENV=preview, the passkey leg on the
// rpId app.zuzime.com that only a development, preview or test API accepts. Its database is never dropped. (The plans are asserted in
// infra/terraform/tests/preview-standing.tftest.hcl; a mocked apply would run preview-db.sh, so the lifecycle is asserted here from the source.)
describe('the standing preview API (T-1481)', () => {
  const preview = read('infra/preview/main.tf');
  const passkey = block(preview, 'standing_passkey_env');
  const PASSKEY_KEYS = ['AUTH_ORIGINS', 'AUTH_RP_ID', 'PROVIDER_AUTH_PASSKEY'];
  const raw = { ...VALID, PROVIDER_MODE_DEFAULT: 'sim', PROVIDER_AUTH_PASSKEY: 'webauthn', AUTH_RP_ID: 'app.zuzime.com', AUTH_ORIGINS: 'https://app.zuzime.com' } as Record<string, string>;

  it('sets exactly the three passkey keys with their values, and the API and worker config read each of them', () => {
    expect(keys(passkey).sort()).toEqual(PASSKEY_KEYS);
    expect(passkey).toMatch(/PROVIDER_AUTH_PASSKEY\s*=\s*"webauthn"/);
    expect(passkey).toMatch(/AUTH_RP_ID\s*=\s*"app\.zuzime\.com"/);
    expect(passkey).toMatch(/AUTH_ORIGINS\s*=\s*"https:\/\/app\.zuzime\.com"/);
    for (const schema of [apiConfigSchema, workerConfigSchema]) {
      for (const k of PASSKEY_KEYS) expect(Object.keys((schema as unknown as { shape: Shape }).shape), k).toContain(k);
    }
  });

  it('gives only the standing instance the keys: the per-PR environment and the common one carry none', () => {
    expect(block(preview, 'common_env')).not.toMatch(/PROVIDER_AUTH_PASSKEY|AUTH_RP_ID|AUTH_ORIGINS/);
    expect(preview).toMatch(/instance_env\s*=\s*var\.standing \? merge\(\{ PREVIEW_INSTANCE = local\.instance \}, local\.standing_passkey_env\) : \{ PREVIEW_PR = local\.instance \}/);
    for (const name of ['api', 'worker']) expect(preview).toMatch(new RegExp(`merge\\(local\\.common_env, local\\.instance_env, \\{ SERVICE_ROLE = "${name}" \\}\\)`));
  });

  it('loads under APP_ENV=preview and is refused in staging and prod, for the API and the worker', () => {
    for (const load of [loadApiConfig, loadWorkerConfig]) {
      expect(() => load({ ...raw, APP_ENV: 'preview' })).not.toThrow();
      for (const appEnv of ['staging', 'prod']) expect(() => load({ ...raw, APP_ENV: appEnv, PROVIDER_MODE_DEFAULT: 'sandbox' }), appEnv).toThrow(/AUTH_RP_ID/);
    }
  });

  it('never drops the database: create only, prevent_destroy, ignore_changes on the triggers, and the per-PR resource is skipped when standing', () => {
    const start = preview.indexOf('resource "null_resource" "standing_database" {');
    expect(start).toBeGreaterThan(0);
    const body = preview.slice(start, preview.indexOf('\n}\n', start));
    expect(body).toMatch(/count\s*=\s*var\.standing \? 1 : 0/);
    expect(body).toMatch(/lifecycle\s*\{[^}]*prevent_destroy\s*=\s*true[^}]*ignore_changes\s*=\s*\[triggers\]/);
    expect(body).not.toMatch(/when\s*=\s*destroy/);
    expect(body).toMatch(/preview-db\.sh create/);
    expect(body).not.toMatch(/preview-db\.sh drop/);
    const perPr = preview.slice(preview.indexOf('resource "null_resource" "database" {'));
    expect(perPr.slice(0, 80)).toMatch(/count\s*=\s*var\.standing \? 0 : 1/);
  });

  it('keeps open per-PR databases when preview-db.sh changes: the script hash is ignored, every other trigger still replaces', () => {
    const start = preview.indexOf('resource "null_resource" "database" {');
    const body = preview.slice(start, preview.indexOf('\n}\n', start));
    // Editing the script would otherwise replace null_resource.database[0] in every open PR's state (drop, then create).
    expect(body).toMatch(/lifecycle\s*\{\s*ignore_changes\s*=\s*\[triggers\["script"\]\]\s*\}/);
    expect(body).not.toMatch(/prevent_destroy/);
  });

  it('needs Terraform 1.9 or newer, and makes pr_number optional with an exactly-one-of rule against standing', () => {
    expect(read('infra/preview/versions.tf')).toMatch(/required_version\s*=\s*">= 1\.9"/);
    const variables = read('infra/preview/variables.tf');
    expect(variables).toMatch(/variable "standing" \{[\s\S]*?default\s*=\s*false/);
    expect(variables).toMatch(/variable "pr_number" \{[\s\S]*?default\s*=\s*null/);
    expect(variables).toMatch(/var\.standing \? var\.pr_number == null : var\.pr_number != null/);
  });

  describe('preview-db.sh', () => {
    // A stub `aws` on an otherwise empty PATH: a refusal exits 2 before it is reached, and a name that is accepted reaches it (exit 99).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-db-'));
    const marker = path.join(dir, 'aws-called');
    fs.writeFileSync(path.join(dir, 'aws'), `#!/bin/sh\necho called >> '${marker}'\nexit 99\n`, { mode: 0o755 });
    const run = (action: string, name: string) => {
      const env = { PATH: dir, PREVIEW_DB_NAME: name, PREVIEW_CLUSTER: 'c', PREVIEW_TASK_DEF: 't', PREVIEW_SUBNETS: 's-1,s-2', PREVIEW_SECURITY_GROUP: 'sg-1', PREVIEW_REGION: 'eu-west-1', PREVIEW_ROLE_ARN: 'arn:aws:iam::444444444444:role/zuz-deploy' };
      return spawnSync('/bin/bash', [path.join(ROOT, 'infra/preview/scripts/preview-db.sh'), action], { env, encoding: 'utf8' });
    };
    const called = () => fs.existsSync(marker);

    it('refuses to drop preview_app before any AWS call', () => {
      const r = run('drop', 'preview_app');
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/standing database/);
      expect(called()).toBe(false);
    });

    it('refuses preview_app;x, preview_ and preview_12a for create, before any AWS call', () => {
      for (const name of ['preview_app;x', 'preview_', 'preview_12a', 'preview_app_x', 'PREVIEW_app']) {
        expect(run('create', name).status, name).toBe(2);
      }
      expect(called()).toBe(false);
    });

    it('accepts preview_app and preview_<n> for create, and preview_<n> for drop (the stub aws is reached)', () => {
      for (const [action, name] of [['create', 'preview_app'], ['create', 'preview_12'], ['drop', 'preview_12']] as const) {
        expect(run(action, name).status, `${action} ${name}`).toBe(99);
      }
      expect(called()).toBe(true);
      fs.rmSync(dir, { recursive: true, force: true });
    });
  });
});

// T-1534: the standing preview's images live in their own repositories, zuz-preview-standing/<app>, pushable only by zuz-github-preview-app.
// ECR's IAM has no image-tag condition, so a pull-request job (zuz-github-ci) could otherwise push zuz-preview/api:standing-<sha> for a main
// commit first, and the immutable-tag skip in preview-app.yml would then run that image with the app.zuzime.com rpId. The plans are asserted
// in infra/terraform/tests (ecr-repositories, oidc, preview-standing); the wiring between the files is asserted here from the source.
describe('the standing preview images (T-1534)', () => {
  const standingWorkflow = read('.github/workflows/preview-app.yml');
  const prWorkflow = read('.github/workflows/preview.yml');
  const shared = read('infra/terraform/envs/shared/main.tf');
  /** The list after `name = [` up to its closing bracket, on one line or several, whitespace collapsed. */
  const list = (hcl: string, name: string): string => {
    const m = new RegExp(`^\\s*${name}\\s*=\\s*\\[([^\\]]*)\\]`, 'm').exec(hcl);
    if (!m) throw new Error(`no ${name} list`);
    return m[1]!.replace(/\s+/g, ' ').trim();
  };

  it('preview-app.yml describes and pushes zuz-preview-standing/<app> and never names zuz-preview/', () => {
    expect(standingWorkflow).toMatch(/--repository-name "zuz-preview-standing\/\$\{app\}"/);
    expect(standingWorkflow).toMatch(/tags: \$\{\{ steps\.ecr\.outputs\.registry \}\}\/zuz-preview-standing\/api:\$\{\{ env\.IMAGE_TAG \}\}/);
    expect(standingWorkflow).toMatch(/tags: \$\{\{ steps\.ecr\.outputs\.registry \}\}\/zuz-preview-standing\/worker:\$\{\{ env\.IMAGE_TAG \}\}/);
    expect(standingWorkflow).not.toMatch(/zuz-preview\//);
  });

  it('preview.yml (the pull-request job) never names zuz-preview-standing', () => {
    expect(prWorkflow).not.toMatch(/zuz-preview-standing/);
  });

  it('envs/shared: the preview pushers do not include the preview-app role, and the standing pushers are exactly that role', () => {
    expect(list(shared, 'preview_pusher_role_arns')).not.toMatch(/preview_app_role_arn/);
    expect(list(shared, 'preview_pusher_role_arns')).toBe('local.ci_role_arn');
    expect(list(shared, 'standing_pusher_role_arns')).toBe('local.preview_app_role_arn');
  });

  it('envs/shared wires the standing repositories into the ECR module and the OIDC module, and the replica gets none', () => {
    expect(shared).toMatch(/standing_apps\s*=\s*var\.preview_ecr_repositories/);
    expect(shared).toMatch(/standing_repository_arns\s*=\s*values\(module\.ecr\.standing_repository_arns\)/);
    const replica = shared.slice(shared.indexOf('module "ecr_replica" {'), shared.indexOf('\n}\n', shared.indexOf('module "ecr_replica" {')));
    expect(replica).not.toMatch(/standing/);
  });

  it('infra/preview runs the standing images from zuz-preview-standing and the per-PR ones from zuz-preview, one local for both containers', () => {
    const preview = read('infra/preview/main.tf');
    expect(preview).toMatch(/image_repository\s*=\s*var\.standing \? "zuz-preview-standing" : "zuz-preview"/);
    expect(preview).toMatch(/image\s*=\s*"\$\{local\.cfg\.ecr_registry\}\/\$\{local\.image_repository\}\/api:\$\{var\.image_tag\}"/);
    expect(preview).toMatch(/image\s*=\s*"\$\{local\.cfg\.ecr_registry\}\/\$\{local\.image_repository\}\/worker:\$\{var\.image_tag\}"/);
  });
});

// T-1500 (owner answer 8, no VPN): the admin console is public, so its host has two WAF rules of its own, keyed on the address that connected to the ALB,
// and the load balancer's X-Forwarded-For handling is pinned. Without a terraform binary this is the proof; alb.tftest.hcl asserts the plan.
describe('the public ALB protects the admin host and pins X-Forwarded-For (T-1500)', () => {
  const alb = read('infra/terraform/modules/alb/main.tf');
  const rule = (name: string) => {
    const at = alb.indexOf(`name     = "${name}"`);
    expect(at, name).toBeGreaterThan(-1);
    return alb.slice(alb.lastIndexOf('dynamic "rule"', at), alb.indexOf('\n  dynamic "rule"', at));
  };

  it('appends to X-Forwarded-For and still drops invalid header fields', () => {
    const lb = alb.slice(alb.indexOf('resource "aws_lb" "this"'), alb.indexOf('resource "aws_lb_listener" "https"'));
    expect(lb).toMatch(/xff_header_processing_mode\s*=\s*"append"/);
    expect(lb).toMatch(/drop_invalid_header_fields\s*=\s*true/);
  });

  it('counts the connecting address, never the forwarded one, in the rate rule and the geo rule', () => {
    const code = alb.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
    expect(code).not.toMatch(/FORWARDED_IP|forwarded_ip_config/);
    const rate = rule('admin-auth-rate-limit');
    expect(rate).toMatch(/aggregate_key_type\s*=\s*"IP"/);
    expect(rate).toMatch(/limit\s*=\s*rule\.value\.auth_per_5_minutes/);
    // The host is a lower-cased regular expression with an optional trailing dot and port, never exact text (fail closed on a Host variant).
    expect(rate).toMatch(/regex_string\s*=\s*local\.admin_host_regex[\s\S]*single_header\s*\{\s*name\s*=\s*"host"[\s\S]*type\s*=\s*"LOWERCASE"/);
    expect(alb).toMatch(/host_regex\s*=\s*\{[^\n]*"\^\$\{replace\(h, ".", "\\\\\."\)\}\\\\\.\?\(:\[0-9\]\+\)\?\$"/);
    expect(rate).not.toMatch(/byte_match_statement[\s\S]*name\s*=\s*"host"/);
    expect(rate).toMatch(/regex_string\s*=\s*local\.admin_auth_path_regex/);
    expect(alb).toMatch(/admin_auth_path_regex\s*=\s*"\^\/auth\/"/);
    expect(rate).toMatch(/for_each\s*=\s*var\.admin_host_rules == null \? \[\] : \[var\.admin_host_rules\]/);
  });

  it('blocks the admin host, and only it, from outside the allowed countries, and only when some are named', () => {
    const geo = rule('admin-country-allow-list');
    expect(geo).toMatch(/block\s*\{\}/);
    expect(geo).toMatch(/for_each\s*=\s*var\.admin_host_rules != null && try\(length\(var\.admin_host_rules\.countries\), 0\) > 0/);
    expect(geo).toMatch(/and_statement[\s\S]*regex_string\s*=\s*local\.admin_host_regex[\s\S]*type\s*=\s*"LOWERCASE"[\s\S]*not_statement[\s\S]*geo_match_statement\s*\{\s*country_codes\s*=\s*rule\.value\.countries/);
    expect(read('infra/terraform/modules/alb/variables.tf')).toMatch(/variable "admin_host_rules"[\s\S]*countries\s*=\s*optional\(list\(string\),\s*\[\]\)/);
  });
});

// T-1902: enrolments named for per-diem testing are a staging setting only.
describe('only staging can name per-diem test enrolments (T-1902)', () => {
  const staging = read('infra/terraform/envs/staging/main.tf');
  const moduleBody = (name: string) => staging.slice(staging.indexOf(`module "${name}" {`), staging.indexOf('\nmodule "', staging.indexOf(`module "${name}" {`) + 10));

  it('maps the variable to the key for the api and worker only, and only when non-empty', () => {
    expect(staging).toMatch(/perdiem_test_env\s*=\s*length\(var\.perdiem_test_enrolments\) == 0 \? tomap\(\{\}\) : tomap\(\{ PERDIEM_TEST_ENROLMENTS = join\(",", var\.perdiem_test_enrolments\) \}\)/);
    for (const name of ['api', 'worker']) expect(moduleBody(name), name).toMatch(/environment\s*=\s*merge\([^\n]*local\.perdiem_test_env/);
    expect(moduleBody('jit')).not.toMatch(/perdiem_test|PERDIEM_TEST/);
    expect(read('infra/terraform/envs/staging/variables.tf')).toMatch(/variable "perdiem_test_enrolments" \{[\s\S]*?default\s*=\s*\[\]/);
  });

  it('gives the prod and preview roots no such setting', () => {
    for (const file of ['infra/terraform/envs/prod/main.tf', 'infra/terraform/envs/prod/variables.tf', 'infra/terraform/envs/prod/outputs.tf', 'infra/preview/main.tf']) {
      expect(read(file), file).not.toMatch(/perdiem_test|PERDIEM_TEST/);
    }
  });
});

// T-2258: the one institution whose US account is an existing account at the bank is a staging setting only.
describe('TST-INS-022: only staging can name the institution with an existing US account (T-2258)', () => {
  const staging = read('infra/terraform/envs/staging/main.tf');
  const moduleBody = (name: string) => staging.slice(staging.indexOf(`module "${name}" {`), staging.indexOf('\nmodule "', staging.indexOf(`module "${name}" {`) + 10));

  it('maps the variable to the key for the api only, and only when set', () => {
    expect(staging).toMatch(/us_banking_sandbox_env\s*=\s*var\.us_banking_sandbox_link == null \? tomap\(\{\}\) : tomap\(\{ US_BANKING_SANDBOX_LINK = var\.us_banking_sandbox_link \}\)/);
    expect(moduleBody('api')).toMatch(/environment\s*=\s*merge\([^\n]*local\.us_banking_sandbox_env/);
    // The definition and the api's merge are the only two uses, so no other service or shared map carries it.
    expect(staging.match(/us_banking_sandbox_env/g)).toHaveLength(2);
    expect(staging.match(/US_BANKING_SANDBOX_LINK/g)).toHaveLength(1);
    expect(read('infra/terraform/envs/staging/variables.tf')).toMatch(/variable "us_banking_sandbox_link" \{[^}]*?default\s*=\s*null/);
  });

  it('gives the prod and preview roots no such setting', () => {
    for (const file of ['infra/terraform/envs/prod/main.tf', 'infra/terraform/envs/prod/variables.tf', 'infra/terraform/envs/prod/outputs.tf', 'infra/preview/main.tf', 'infra/preview/variables.tf']) {
      expect(read(file), file).not.toMatch(/us_banking_sandbox/i);
    }
  });
});

// T-2093: the member app's web origin, which the join link, the invite links and the assistants' consent address are built on.
describe('TST-INS-031: staging can pass the member app origin (T-2093)', () => {
  const staging = read('infra/terraform/envs/staging/main.tf');
  const moduleBody = (name: string) => staging.slice(staging.indexOf(`module "${name}" {`), staging.indexOf('\nmodule "', staging.indexOf(`module "${name}" {`) + 10));
  const variable = () => /variable "member_app_url" \{[\s\S]*?\n\}/.exec(read('infra/terraform/envs/staging/variables.tf'))?.[0] ?? '';

  it('maps the variable to the key for the api and worker only, and only when set', () => {
    expect(staging).toMatch(/member_app_env\s*=\s*var\.member_app_url == "" \? tomap\(\{\}\) : tomap\(\{ MEMBER_APP_URL = var\.member_app_url \}\)/);
    for (const name of ['api', 'worker']) expect(moduleBody(name), name).toMatch(/environment\s*=\s*merge\([^\n]*local\.member_app_env/);
    // The definition and the two merges are the only uses, so no other service or shared map carries it.
    expect(staging.match(/member_app_env/g)).toHaveLength(3);
    expect(staging.match(/MEMBER_APP_URL/g)).toHaveLength(1);
    expect(variable()).toMatch(/default\s*=\s*""/);
  });

  it('takes one bare https origin, which the links and the cross-origin answer take as well', () => {
    const pattern = /condition\s*=\s*var\.member_app_url == "" \|\| can\(regex\("([^"\\]+)", var\.member_app_url\)\)/.exec(variable())?.[1];
    expect(pattern).toBeDefined();
    const rule = new RegExp(pattern!);
    for (const v of ['https://app.example.com', 'https://example.com', 'https://a-b.xn--p1ai']) {
      expect(rule.test(v), v).toBe(true);
      expect(isHttpsOrigin(v), v).toBe(true);
    }
    for (const v of [
      'http://app.example.com', 'app.example.com', 'https://', 'https://localhost', 'https://app.example.com/', 'https://app.example.com/welcome',
      'https://*.example.com', 'https://app.example.com?a=1', 'https://app.example.com#a', 'https://user@app.example.com', 'https://app.example.com:443',
      'https://APP.example.com', 'https://192.0.2.1', 'https://app..example.com', 'https://-app.example.com', ' https://app.example.com',
      'https://app.example.com https://b.example.com', 'https://app.example.com,https://b.example.com', 'https://app.example.com\n',
    ]) expect(rule.test(v), v).toBe(false);
  });
});

// T-2187: the links in a message open on the member app or the console, so the services that send them are given both origins.
describe('TST-INS-002, TST-AGT-001: the api and worker get the origins their links open on (T-2187)', () => {
  const root = (env: string) => read(`infra/terraform/envs/${env}/main.tf`);
  const environment = (hcl: string, name: string): string => {
    const start = hcl.indexOf(`\nmodule "${name}" {`);
    expect(start, name).toBeGreaterThan(-1);
    return /^ {2}environment\s*=\s*merge\([^\n]*/m.exec(hcl.slice(start, hcl.indexOf('\n}', start)))?.[0] ?? '';
  };

  it.each(['staging', 'prod'])('%s passes both keys to the api and worker, and neither to the card decision service', (env) => {
    const hcl = root(env);
    for (const map of ['member_app_env', 'console_origin_env']) {
      for (const name of ['api', 'worker']) expect(environment(hcl, name), `${name} ${map}`).toContain(`local.${map}`);
      expect(environment(hcl, 'jit')).toMatch(/SERVICE_ROLE = "jit"/);
      // The definition and the two merges are the only uses, so no other service or shared map carries it.
      expect(hcl.match(new RegExp(`\\b${map}\\b`, 'g')), map).toHaveLength(3);
    }
    for (const key of ['MEMBER_APP_URL', 'CONSOLE_WEB_ORIGIN']) expect(hcl.match(new RegExp(key, 'g')), key).toHaveLength(1);
  });

  it.each(['staging', 'prod'])('%s takes the console origin from the host its console service answers on', (env) => {
    const hcl = root(env);
    expect(hcl).toMatch(/^ {2}console_origin_env\s*=\s*tomap\(\{ CONSOLE_WEB_ORIGIN = "https:\/\/\$\{local\.hosts\.console\}" \}\)$/m);
    expect(hcl).toMatch(/host_headers\s*=\s*\[local\.hosts\.console\]/);
  });

  it('prod asks for the member app origin and holds it to the rule staging has', () => {
    const variable = (env: string) => /variable "member_app_url" \{[\s\S]*?\n\}/.exec(read(`infra/terraform/envs/${env}/variables.tf`))?.[0] ?? '';
    const pattern = (env: string) => /can\(regex\("([^"\\]+)", var\.member_app_url\)\)/.exec(variable(env))?.[1];
    expect(root('prod')).toMatch(/^ {2}member_app_env\s*=\s*tomap\(\{ MEMBER_APP_URL = var\.member_app_url \}\)$/m);
    expect(variable('prod')).toMatch(/type\s*=\s*string/);
    expect(variable('prod')).not.toMatch(/^\s*default\s*=/m);
    // The whole condition is the pattern: an empty value is refused as well.
    expect(variable('prod')).toMatch(/condition\s*=\s*can\(regex\("[^"\\]+", var\.member_app_url\)\)$/m);
    expect(pattern('prod')).toBeDefined();
    expect(pattern('prod')).toBe(pattern('staging'));
    const rule = new RegExp(pattern('prod')!);
    expect(rule.test('https://app.example.com')).toBe(true);
    for (const v of ['', 'http://app.example.com', 'https://app.example.com/', 'https://app.example.com/welcome', 'https://app.example.com:443', 'https://*.example.com', 'https://APP.example.com']) {
      expect(rule.test(v), v).toBe(false);
    }
  });
});

// T-2299: each environment states its bank binding, and the markets whose institutions its one worker covers.
describe('TST-INS-028, TST-INS-022: each environment states its bank binding and the institution markets of its worker (T-2299)', () => {
  const ENVS = ['staging', 'prod'];
  const root = (env: string) => read(`infra/terraform/envs/${env}/main.tf`);
  const variable = (env: string, name: string) => new RegExp(`variable "${name}" \\{[\\s\\S]*?\\n\\}`).exec(read(`infra/terraform/envs/${env}/variables.tf`))?.[0] ?? '';
  const environment = (hcl: string, name: string): string => {
    const start = hcl.indexOf(`\nmodule "${name}" {`);
    expect(start, name).toBeGreaterThan(-1);
    return /^ {2}environment\s*=\s*merge\([^\n]*/m.exec(hcl.slice(start, hcl.indexOf('\n}', start)))?.[0] ?? '';
  };

  it.each(ENVS)('%s passes the binding from its variable, with the Crowded set only', (env) => {
    const hcl = root(env);
    expect(block(hcl, 'funding_plain_env')).toMatch(/^\s*CROWDED_BINDING\s*=\s*var\.crowded_binding$/m);
    expect(hcl.match(/\bCROWDED_BINDING\s*=/g)).toHaveLength(1);
  });

  it('staging states sandbox and takes no other value', () => {
    expect(variable('staging', 'crowded_binding')).toMatch(/^\s*default\s*=\s*"sandbox"$/m);
    expect(variable('staging', 'crowded_binding')).toMatch(/^\s*condition\s*=\s*var\.crowded_binding == "sandbox"$/m);
  });

  it('prod has no binding until one is stated, takes sandbox or live, and refuses Crowded without one', () => {
    expect(variable('prod', 'crowded_binding')).toMatch(/^\s*default\s*=\s*null$/m);
    expect(variable('prod', 'crowded_binding')).toMatch(/^\s*condition\s*=\s*var\.crowded_binding == null \? true : contains\(\["sandbox", "live"\], var\.crowded_binding\)$/m);
    const required = /resource "terraform_data" "crowded_funding_required" \{[\s\S]*?\n\}/.exec(root('prod'))?.[0] ?? '';
    expect(required).toMatch(/^\s*condition\s*=\s*var\.provider_funding != "crowded" \|\| var\.crowded_binding != null$/m);
  });

  it.each(ENVS)('%s gives the institution markets to the worker only, and refuses them where both markets are built', (env) => {
    const hcl = root(env);
    expect(hcl).toMatch(/^ {2}institution_markets_env\s*=\s*length\(var\.institution_markets\) == 0 \? tomap\(\{\}\) : tomap\(\{ INSTITUTION_MARKETS = join\(",", \[for m in sort\(var\.institution_markets\) : upper\(m\)\]\) \}\)$/m);
    expect(environment(hcl, 'worker')).toContain('local.institution_markets_env');
    // The definition and the worker's merge are the only uses, so no other service or shared map carries it.
    expect(hcl.match(/\binstitution_markets_env\b/g)).toHaveLength(2);
    expect(hcl.match(/\bINSTITUTION_MARKETS\s*=/g)).toHaveLength(1);
    expect(variable(env, 'institution_markets')).toMatch(/^\s*default\s*=\s*\[\]$/m);
    const rule = /resource "terraform_data" "institution_markets_one_worker" \{[\s\S]*?\n\}/.exec(hcl)?.[0] ?? '';
    expect(rule).toMatch(/^\s*condition\s*=\s*length\(var\.institution_markets\) == 0 \|\| length\(var\.markets\) == 1$/m);
  });

  it('the worker config reads the value Terraform builds', () => {
    expect(loadWorkerConfig({ ...VALID, APP_ENV: 'staging', PROVIDER_MODE_DEFAULT: 'sandbox', MARKET: 'IL', INSTITUTION_MARKETS: 'IL,US' }).INSTITUTION_MARKETS).toEqual(['IL', 'US']);
  });

  it('gives the previews neither setting', () => {
    for (const file of ['infra/preview/main.tf', 'infra/preview/variables.tf']) expect(read(file), file).not.toMatch(/crowded_binding|institution_markets/i);
  });
});

// T-1825: the keys the config asks for with PROVIDER_EVENTS=in-house.
describe('an environment that can run the in-house events adapter passes its keys (T-1825)', () => {
  /** An HCL text without its comments; a `#` or `//` inside a string stays. */
  const uncommented = (hcl: string): string => hcl.replace(/"(?:\\.|[^"\\\n])*"|#.*|\/\/.*|\/\*[\s\S]*?\*\//g, (m) => (m.startsWith('"') ? m : ''));
  /** `key =` or `key :`, the key bare or quoted. */
  const assigned = (key: string): string => `(?<![\\w.-])(?:"${key}"|${key})\\s*(?:=(?![=>])|:)`;
  /** The keys missing from a Terraform text that gives PROVIDER_EVENTS any value but the literal "sim". */
  const missing = (hcl: string): string[] => {
    const code = uncommented(hcl);
    const chosen = [...code.matchAll(new RegExp(`${assigned('PROVIDER_EVENTS')}\\s*([^,}\\n]+)`, 'g'))].some((m) => m[1]!.trim() !== '"sim"');
    return chosen ? ['EVENTS_SECRET_PREFIX', 'EVENTS_SECRET_KMS_KEY_ID', 'AWS_REGION'].filter((k) => !new RegExp(assigned(k)).test(code)) : [];
  };

  it.each(['infra/terraform/envs/staging/main.tf', 'infra/terraform/envs/prod/main.tf', 'infra/preview/main.tf'])('%s', (file) => {
    expect(missing(read(file))).toEqual([]);
  });

  it('the rule names what is missing, for a literal or a variable, with the key bare or quoted', () => {
    for (const value of ['"in-house"', 'var.provider_events']) {
      for (const q of ['', '"']) {
        const key = (k: string): string => `${q}${k}${q}`;
        expect(missing(`  ${key('PROVIDER_EVENTS')} = ${value}\n`)).toEqual(['EVENTS_SECRET_PREFIX', 'EVENTS_SECRET_KMS_KEY_ID', 'AWS_REGION']);
        expect(missing(`env = { ${key('PROVIDER_EVENTS')} : ${value} }`)).toEqual(['EVENTS_SECRET_PREFIX', 'EVENTS_SECRET_KMS_KEY_ID', 'AWS_REGION']);
        expect(missing(`env = { ${key('PROVIDER_EVENTS')} = ${value}, ${key('AWS_REGION')} = var.region }`)).toEqual(['EVENTS_SECRET_PREFIX', 'EVENTS_SECRET_KMS_KEY_ID']);
        expect(missing(`  ${key('PROVIDER_EVENTS')} = ${value}\n  ${key('EVENTS_SECRET_PREFIX')} = var.prefix\n  ${key('EVENTS_SECRET_KMS_KEY_ID')} = var.key\n  ${key('AWS_REGION')} = var.region\n`)).toEqual([]);
        expect(missing(`  ${key('PROVIDER_EVENTS')} = "sim"\n`)).toEqual([]);
      }
    }
  });

  it('a comment sets no key', () => {
    for (const comment of ['# "PROVIDER_EVENTS" = "in-house"', '// PROVIDER_EVENTS = "in-house"', '/* PROVIDER_EVENTS = "in-house" */', 'PORT = "3000" # PROVIDER_EVENTS = "in-house"']) {
      expect(missing(`  ${comment}\n`), comment).toEqual([]);
    }
    expect(missing('  PROVIDER_EVENTS = "in-house" # EVENTS_SECRET_PREFIX = "x"\n  URL = "https://x.example/#a"\n  AWS_REGION = var.region\n')).toEqual(['EVENTS_SECRET_PREFIX', 'EVENTS_SECRET_KMS_KEY_ID']);
  });

  it.each(['staging', 'prod'])('%s: sim by default, and the keys go to the api and the worker only (T-2186)', (env) => {
    const hcl = read(`infra/terraform/envs/${env}/main.tf`);
    const body = (name: string): string => hcl.slice(hcl.indexOf(`module "${name}" {`), hcl.indexOf('\nmodule "', hcl.indexOf(`module "${name}" {`) + 10));
    expect(read(`infra/terraform/envs/${env}/variables.tf`)).toMatch(/variable "provider_events" \{[^}]*?default\s*=\s*"sim"/);
    expect(uncommented(hcl)).toMatch(new RegExp(assigned('PROVIDER_EVENTS')));
    for (const name of ['api', 'worker']) {
      expect(body(name), name).toMatch(/environment\s*=\s*merge\([^\n]*local\.events_env/);
      expect(body(name), name).toMatch(/task_policy_json\s*=\s*local\.task_policy_json/);
    }
    // The key the secrets are created under is the one the grant names.
    expect(hcl).toMatch(/events_env\s*=[^\n]*EVENTS_SECRET_KMS_KEY_ID = module\.kms_secrets\.key_arn/);
    expect(body('secrets')).toMatch(/kms_key_arn\s*=\s*module\.kms_secrets\.key_arn/);
    expect(body('jit')).not.toMatch(/events_env|task_policy_json|PROVIDER_EVENTS/);
  });

  it.each(['staging', 'prod'])('%s: the API and the worker boot with the prefix (T-2186)', (env) => {
    const prefix = /events_secret_prefix\s*=\s*"([^"]+)"/.exec(read(`infra/terraform/envs/${env}/main.tf`))?.[1]?.replace('${local.env}', env);
    expect(prefix).toBe(`zuz/${env}/webhooks`);
    expect((apiConfigSchema as unknown as { shape: Shape }).shape['EVENTS_SECRET_PREFIX']!.safeParse(prefix).success).toBe(true);
  });
});
