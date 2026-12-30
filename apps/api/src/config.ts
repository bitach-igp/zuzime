// Process configuration for the API and the worker (T-0020, constitution art. 6). Both build their
// services through createApp, so they share one shape; the API adds its port. The base shape from
// @zuz/domain brings APP_ENV, DATABASE_URL and PROVIDER_MODE_DEFAULT, and no longer
// refuses simulators in prod (T-0043): `simulatorFlagViolations` below does, per port. Key names are the ones Terraform passes (T-0025); the database password
// may arrive separately as PGPASSWORD, which node-postgres reads when DATABASE_URL carries none.
// PROVIDER_MODE_DEFAULT is `sim` or `sandbox` (T-0040). It only labels the environment: which vendor backs a port is chosen per
// port by a PROVIDER_<PORT> key (T-0659 for the US banking port), and a port with no choice stays on its simulator. `live` is
// refused until the production guard (T-0043). `PROVIDER_PORTS` below is the one table of those keys and each adapter's
// credentials, which are an all-there-or-refused set. A PROVIDER_* key the table does not list is NOT refused: Terraform injects
// PROVIDER_WEBHOOK_SECRETS as an ECS secret that no code reads yet, and refusing it would stop the boot.
// `loadConfig` throws ConfigError naming every missing or invalid key; secrets never print.
import { ConfigError, defineConfig, loadConfig, secret, Secret, type Config } from '@zuz/domain';
import { AUTH_OTP_TEMPLATE, type Market } from '@zuz/ports';
import { FX_SECOND_PROVIDERS } from '@zuz/simulators';
import { createPrivateKey } from 'node:crypto';
import type { JWK } from 'jose';
import { z } from 'zod';
import { loadNoticeCopy, templatesFor } from './notify/copy.ts';
import { isHttpsOrigin } from './web-links.ts';

const jwksJson = z.string().transform((raw, ctx): JWK[] => {
  try {
    const parsed = JSON.parse(raw) as { keys?: unknown };
    if (Array.isArray(parsed.keys) && parsed.keys.length > 0 && parsed.keys.every((k) => typeof k === 'object' && k !== null && 'kty' in k)) return parsed.keys as JWK[];
  } catch {
    // reported below
  }
  ctx.addIssue({ code: 'custom', message: 'must be a JWKS document: {"keys":[{ "kty": … }]}' });
  return z.NEVER;
});

/**
 * The organizations a send may name while the send wizard is in effect (T-1183): a JSON array of `{ id, name }`, the names ours and not untrusted text.
 * An id matches `^[a-z0-9-]{3,40}$` and is unique; a name is plain text of 1 to 80 code points after NFC and trim. Every problem names the rule and never
 * quotes the value. Unset is an empty list (no organization is valid, so the wizard refuses every send until the owner configures one).
 */
const ORG_ID = /^[a-z0-9-]{3,40}$/;
const sendWizardOrganizations = z.string().transform((raw, ctx): { id: string; name: string }[] => {
  const fail = (message: string): never => {
    ctx.addIssue({ code: 'custom', message });
    return z.NEVER;
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail('must be a JSON array of { "id", "name" }');
  }
  if (!Array.isArray(parsed)) return fail('must be a JSON array of { "id", "name" }');
  const seen = new Set<string>();
  const out: { id: string; name: string }[] = [];
  for (const item of parsed as unknown[]) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return fail('every organization must be an object { "id", "name" }');
    const o = item as Record<string, unknown>;
    if (Object.keys(o).some((k) => k !== 'id' && k !== 'name')) return fail('an organization has only "id" and "name"');
    if (typeof o['id'] !== 'string' || !ORG_ID.test(o['id'])) return fail('every organization id must match ^[a-z0-9-]{3,40}$');
    if (seen.has(o['id'])) return fail('organization ids must be distinct');
    seen.add(o['id']);
    if (typeof o['name'] !== 'string') return fail('every organization name must be text');
    const name = o['name'].normalize('NFC').trim();
    if (name === '' || [...name].length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) return fail('every organization name must be 1 to 80 characters of plain text');
    out.push({ id: o['id'], name });
  }
  return out;
});

/** T-1902: the most enrolments `PERDIEM_TEST_ENROLMENTS` may name. */
const PERDIEM_TEST_ENROLMENTS_MAX = 20;
const ENROLMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A comma list of distinct lower-case uuids, no spaces. The message never quotes the value. */
const perDiemTestEnrolments = z.string().transform((raw, ctx): readonly string[] => {
  const ids = raw.split(',');
  if (ids.length <= PERDIEM_TEST_ENROLMENTS_MAX && ids.every((id) => ENROLMENT_ID.test(id)) && new Set(ids).size === ids.length) return ids;
  ctx.addIssue({ code: 'custom', message: `must be a comma list of 1 to ${PERDIEM_TEST_ENROLMENTS_MAX} distinct lower-case enrolment uuids, with no spaces or empty entry` });
  return z.NEVER;
});

const SANDBOX_LINK = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([A-Za-z0-9_-]{1,64})$/;

/** T-2257: `<institution id>:<account holder id at the bank>`. The message never quotes the value. */
const usBankingSandboxLink = z.string().transform((raw, ctx): { institutionId: string; accountHolderId: string } => {
  const m = SANDBOX_LINK.exec(raw);
  if (m) return { institutionId: m[1]!, accountHolderId: m[2]! };
  ctx.addIssue({ code: 'custom', message: 'must be <lower-case institution uuid>:<account holder id of 1 to 64 letters, digits, _ or ->' });
  return z.NEVER;
});

/** A bare lower-case host name (T-1453): no scheme, path, port, wildcard or credentials. */
const REDIRECT_HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const hostList = () =>
  z.string().transform((raw, ctx): string[] => {
    const hosts = raw.split(',');
    if (hosts.every((h) => REDIRECT_HOST.test(h))) return hosts;
    ctx.addIssue({ code: 'custom', message: 'must be a comma list of bare lower-case hosts: no scheme, path or wildcard, and no empty entry' });
    return z.NEVER;
  });

/** A 32-byte key, standard base64. Decoding is strict: Node's base64 decoder skips junk, so re-encode and compare. */
const key32 = () =>
  secret().refine((k) => {
    const raw = k.reveal();
    const bytes = Buffer.from(raw, 'base64');
    return bytes.length === 32 && bytes.toString('base64') === raw;
  }, 'must be 32 bytes, standard base64');

/** A positive whole number of minor units (at most 15 digits, so it is exact as a bigint and never a float). The message never quotes the value. */
const thresholdMinor = () => z.string().regex(/^[1-9]\d{0,14}$/, 'must be a positive whole number of minor units, with no sign, space or decimal point');

/** One web origin, by the rule of `isHttpsOrigin`. The message never quotes the value. */
const webOrigin = () => z.string().refine(isHttpsOrigin, 'must be an https origin such as https://app.example.com, with no path, trailing slash or wildcard');

/** An https URL with a host. The message never quotes the value. */
const httpsUrl = () => z.string().refine((v) => /^https:\/\/[^/\s?#]+/.test(v) && URL.canParse(v), 'must be an https URL');

/** Exactly `https://<host>/auth/social/callback`: no query, fragment or credentials. The message never quotes the value. */
const socialCallbackUrl = () =>
  z.string().refine((v) => URL.canParse(v) && v.startsWith('https://') && v === `${new URL(v).origin}/auth/social/callback`, 'must be an https URL with the path /auth/social/callback and no query');

/**
 * One or two comma-separated secrets (the current endpoint secret and, during a rotation, the previous one). The parser reports
 * only the rule that failed, never a value; a repeated secret is a rotation that rotated nothing.
 */
const secretPair = () =>
  z.string().transform((raw, ctx): Secret[] => {
    const parts = raw.split(',').map((p) => p.trim());
    if (parts.length >= 1 && parts.length <= 2 && parts.every((p) => p !== '') && new Set(parts).size === parts.length) return parts.map((p) => new Secret(p));
    ctx.addIssue({ code: 'custom', message: 'must be one or two distinct, non-empty secrets separated by a comma' });
    return z.NEVER;
  });

/**
 * The per-institution WorkOS record (T-1118, ADR-004): our institution id to its WorkOS organisation id, directory id and SCIM bearer. It arrives as ONE
 * secret JSON (`ORG_SSO_DIRECTORIES`, a Secrets Manager container delivered like every other secret), because the bearer is a secret. Every problem names the
 * key (an institution id, which passes `INSTITUTION_KEY` before it is ever printed) or the field, and never a value. Two institutions claiming one
 * directory id or one WorkOS organisation id is a mis-keyed event that could deprovision at the wrong institution, so the whole record is refused.
 */
const INSTITUTION_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const orgRecordSchema = z
  .object({
    workosOrganizationId: z.string().regex(/^org_[A-Za-z0-9]+$/),
    directoryId: z.string().regex(/^directory_[A-Za-z0-9]+$/).optional(),
    scimBearer: z.string().regex(/^[\x21-\x7e]{16,512}$/),
  })
  .strict();

export interface OrgSsoRecord {
  workosOrganizationId: string;
  directoryId?: string | undefined;
  scimBearer: string;
}
export type OrgSsoDirectories = Readonly<Record<string, OrgSsoRecord>>;

/** Parses and validates the record; returns the problems (no values) instead of throwing, so the config can report them all. */
export function parseOrgSsoDirectories(raw: string): { value: OrgSsoDirectories; problems: [] } | { value?: undefined; problems: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { problems: ['must be JSON: {"<institution id>": {"workosOrganizationId", "directoryId", "scimBearer"}}'] };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { problems: ['must be a JSON object keyed by institution id'] };
  const problems: string[] = [];
  const out: [string, OrgSsoRecord][] = [];
  Object.entries(parsed).forEach(([key, v], i) => {
    if (!INSTITUTION_KEY.test(key)) return void problems.push(`entry ${i + 1} has a malformed institution id`);
    const r = orgRecordSchema.safeParse(v);
    if (!r.success) return void problems.push(`institution ${key}: a field is missing, malformed or unknown (workosOrganizationId, directoryId, scimBearer)`);
    out.push([key, { workosOrganizationId: r.data.workosOrganizationId, scimBearer: r.data.scimBearer, ...(r.data.directoryId ? { directoryId: r.data.directoryId } : {}) }]);
  });
  // Ids differing only by case count as the same id (institution ids, WorkOS organisation ids, directory ids); the bearer is compared exactly,
  // in memory only, and a shared one is reported by field and institution ids, never by value.
  const claims = (field: string, entries: [string, string | undefined][], fold: boolean) => {
    const seen = new Map<string, string>();
    for (const [key, v] of entries) {
      if (!v) continue;
      const k = fold ? v.toLowerCase() : v;
      const first = seen.get(k);
      if (first !== undefined) problems.push(`institutions ${first} and ${key} claim the same ${field}`);
      else seen.set(k, key);
    }
  };
  claims('institution id', out.map(([key]) => [key, key]), true);
  claims('workosOrganizationId', out.map(([key, r]) => [key, r.workosOrganizationId]), true);
  claims('directoryId', out.map(([key, r]) => [key, r.directoryId]), true);
  claims('scimBearer', out.map(([key, r]) => [key, r.scimBearer]), false);
  return problems.length > 0 ? { problems } : { value: Object.fromEntries(out), problems: [] };
}

/** An email address for the alert (no whitespace, control characters, quotes, commas or angle brackets, so it cannot become a header or a second recipient). */
const emailAddress = () => z.string().max(254).regex(/^[^\s@<>,;"'()[\]\\\p{Cc}]+@[^\s@<>,;"'()[\]\\\p{Cc}]+\.[^\s@<>,;"'()[\]\\\p{Cc}]+$/u, 'must be one email address');

/**
 * The SES sender (T-1170): `club@example.org` or `Name <club@example.org>`. Whitespace, `,` `;` `"`, angle brackets and any control
 * character are refused in the address (a second recipient or header); the display name refuses the same plus `@` and angle brackets,
 * but may be non-ASCII (the SES adapter encodes it as RFC 2047).
 */
const SES_ADDR = String.raw`[^\s@<>,;"\p{Cc}]+@[^\s@<>,;"\p{Cc}]+\.[^\s@<>,;"\p{Cc}]+`;
/** An SNS topic ARN in the aws partition; the verifier (T-1415) derives the certificate host's region from it. */
const SNS_TOPIC_ARN = /^arn:aws:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,256}$/;
const SES_FROM_PATTERN = new RegExp(String.raw`^(?:[^\s@<>,;"\p{Cc}][^@<>,;"\p{Cc}]*<${SES_ADDR}>|${SES_ADDR})$`, 'u');

/**
 * The ports that can leave their simulator (T-0040). `env` is the key that chooses the provider; each adapter lists the
 * credentials it needs. Adding a vendor is a row here, its keys in `shared` and a registry binding.
 */
export const PROVIDER_PORTS = {
  'institution-banking': { env: 'PROVIDER_INSTITUTION_BANKING', adapters: { crowded: ['CROWDED_BASE_URL', 'CROWDED_API_TOKEN', 'CROWDED_WEBHOOK_SECRETS'] } },
  // T-0042: the marketplace and identity ports. Each set is all-there-or-refused, like Crowded's.
  esim: { env: 'PROVIDER_ESIM', adapters: { airalo: ['AIRALO_BASE_URL', 'AIRALO_CLIENT_ID', 'AIRALO_CLIENT_SECRET'] } },
  insurance: {
    env: 'PROVIDER_INSURANCE',
    adapters: {
      'cover-genius': [
        'COVER_GENIUS_BASE_URL',
        'COVER_GENIUS_PARTNER_CODE',
        'COVER_GENIUS_API_KEY',
        'COVER_GENIUS_API_SECRET',
        'COVER_GENIUS_PRODUCTS',
        'COVER_GENIUS_LICENSED_ENTITY',
        'COVER_GENIUS_COMMISSION_DISCLOSURE',
      ],
    },
  },
  'org-idp': { env: 'PROVIDER_ORG_IDP', adapters: { workos: ['WORKOS_CLIENT_ID', 'WORKOS_API_KEY', 'WORKOS_WEBHOOK_SECRET'] } },
  // Sign in with Apple and Google are offered together or not at all (auth.social.enabled, REQ-AUTH-004): one set holds both, and
  // the one redirect address registered at each. The address is a plain value (`plain`, below), built by Terraform from the domain.
  'federated-idp': {
    env: 'PROVIDER_FEDERATED_IDP',
    adapters: { oidc: ['APPLE_CLIENT_ID', 'APPLE_TEAM_ID', 'APPLE_KEY_ID', 'APPLE_PRIVATE_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'SOCIAL_CALLBACK_URL'] },
    plain: { oidc: ['SOCIAL_CALLBACK_URL'] },
  },
  // T-0041: Stripe backs funding and billing together (one key, one credential set); each notification channel is chosen on its own,
  // and a channel left on `sim` stays on the notify simulator (WhatsApp has no choice yet: notify.whatsapp is off).
  funding: { env: 'PROVIDER_FUNDING', adapters: { stripe: ['STRIPE_API_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PLAN_PRODUCTS'] } },
  // T-1152: the AWS adapters (SES, End User Messaging SMS) sign with the task IAM role, so their sets are plain values: `plain` names
  // the keys that pass as `KEY = var.<lower>` in the ECS environment and never map to Secrets Manager. It lists the whole set,
  // required (`adapters`, all-there-or-refused) and optional (the configuration set, accepted alone and while the port stays on sim).
  'notify-sms': {
    env: 'PROVIDER_NOTIFY_SMS',
    adapters: { twilio: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_SMS', 'TWILIO_TEMPLATES'], 'eum-sms': ['EUM_REGION', 'EUM_ORIGINATION_IDENTITY', 'EUM_SMS_TEMPLATES'] },
    plain: { 'eum-sms': ['EUM_REGION', 'EUM_ORIGINATION_IDENTITY', 'EUM_SMS_TEMPLATES', 'EUM_CONFIGURATION_SET'] },
  },
  'notify-email': {
    env: 'PROVIDER_NOTIFY_EMAIL',
    adapters: { postmark: ['POSTMARK_SERVER_TOKEN', 'POSTMARK_FROM', 'POSTMARK_TEMPLATES'], ses: ['SES_REGION', 'SES_FROM', 'SES_TEMPLATES'] },
    plain: { ses: ['SES_REGION', 'SES_FROM', 'SES_TEMPLATES', 'SES_CONFIGURATION_SET'] },
  },
  'notify-push': { env: 'PROVIDER_NOTIFY_PUSH', adapters: { expo: ['EXPO_ACCESS_TOKEN', 'EXPO_TEMPLATES'] } },
} as const satisfies Record<string, { env: string; adapters: Record<string, readonly string[]>; plain?: Record<string, readonly string[]> }>;

/**
 * The passkey leg of the auth port (T-1212). It has the shape of a `PROVIDER_PORTS` row, `auth-passkey: { env: 'PROVIDER_AUTH_PASSKEY',
 * adapters: { webauthn: ['AUTH_RP_ID', 'AUTH_ORIGINS'] } }`, and the same all-there-or-refused rule for `webauthn`, but it is its own table: the
 * Terraform contract test walks every `PROVIDER_PORTS` row and wants a `var.<port>` and a Secrets Manager container for it, and the
 * rpId and origins are public values that Terraform passes in T-1214. Unlike a vendor set, a stray key while the port is `sim` is refused too.
 */
export const AUTH_PASSKEY_PORT = { env: 'PROVIDER_AUTH_PASSKEY', adapters: { webauthn: ['AUTH_RP_ID', 'AUTH_ORIGINS'] } } as const;

/**
 * T-1825: who serves the `events` port (outbound webhooks). A table of its own, as `AUTH_PASSKEY_PORT` is and for the same reason: the
 * Terraform contract test walks every `PROVIDER_PORTS` row. The adapter signs in with the task IAM role, so its keys are plain
 * values (the name its secrets go under and the KMS key they are kept under); it also needs AWS_REGION, which the runtime sets whatever the port runs on, so that is not part of the set.
 */
export const EVENTS_PORT = { env: 'PROVIDER_EVENTS', adapters: { 'in-house': ['EVENTS_SECRET_PREFIX', 'EVENTS_SECRET_KMS_KEY_ID'] } } as const;
const EVENTS_IN_HOUSE_KEYS = [...EVENTS_PORT.adapters['in-house'], 'AWS_REGION'] as const;

/** T-1195: how the FX providers combine. `exclusive` is exactly one provider and no standby; `primary_fallback` is two or more, the first the primary. */
export const FX_PROVIDER_MODES = ['primary_fallback', 'exclusive'] as const;
export type FxProviderMode = (typeof FX_PROVIDER_MODES)[number];
export interface FxProviderChoice {
  /** In the order given: the first is the primary. */
  names: readonly string[];
  mode: FxProviderMode;
}

/**
 * T-1195: reads `FX_PROVIDERS` (comma-separated names, only the providers the simulator host registers) and `FX_PROVIDER_MODE`.
 * Both unset: `undefined`, today's single binding. Anything half-set or malformed throws, with no default and no fallback: an unknown
 * or duplicate name, `exclusive` with other than one name, `primary_fallback` with fewer than two, a mode that is neither. Plain,
 * non-secret values; the messages name keys and never quote a value.
 */
export function parseFxProviders(providers: string | undefined, mode: string | undefined): FxProviderChoice | undefined {
  if (providers === undefined && mode === undefined) return undefined;
  if (providers === undefined) throw new Error('FX_PROVIDER_MODE is set without FX_PROVIDERS');
  if (mode === undefined) throw new Error('FX_PROVIDERS needs FX_PROVIDER_MODE (primary_fallback or exclusive): there is no default');
  if (!(FX_PROVIDER_MODES as readonly string[]).includes(mode)) throw new Error('FX_PROVIDER_MODE must be primary_fallback or exclusive');
  const names = providers.split(',').map((n) => n.trim());
  const known: readonly string[] = FX_SECOND_PROVIDERS;
  if (names.some((n) => !known.includes(n))) throw new Error(`FX_PROVIDERS must name only ${FX_SECOND_PROVIDERS.join(' and ')}, comma-separated, no empty entry`);
  if (new Set(names).size !== names.length) throw new Error('FX_PROVIDERS names a provider twice');
  if (mode === 'exclusive' && names.length !== 1) throw new Error('FX_PROVIDER_MODE=exclusive takes exactly one provider in FX_PROVIDERS');
  if (mode === 'primary_fallback' && names.length < 2) throw new Error('FX_PROVIDER_MODE=primary_fallback takes at least two providers in FX_PROVIDERS');
  return { names, mode: mode as FxProviderMode };
}

/** The relying-party id each deployed environment must use, and no other environment may (owner decision R2, 2026-12-07). */
export const AUTH_RP_IDS = { staging: 'staging.zuzime.com', prod: 'zuzime.com' } as const;

const RP_ID_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** A lower-case DNS host: no scheme, port, path, wildcard, trailing dot or IP address (a WebAuthn rpId is a registrable domain suffix, compared exactly). */
const isRpIdHost = (v: string): boolean => {
  const labels = v.split('.');
  return v.length <= 253 && labels.every((l) => RP_ID_LABEL.test(l)) && !/^\d+$/.test(labels[labels.length - 1]!);
};

const ANDROID_ORIGIN = /^android:apk-key-hash:[A-Za-z0-9_-]{43}$/;

/** The origins as listed, in order. Whitespace around an entry is dropped; an empty entry is kept so its position can be reported. */
export const splitAuthOrigins = (raw: string): string[] => raw.split(',').map((o) => o.trim());

/**
 * What is wrong with `AUTH_ORIGINS`, by position and rule, never by value (T-1212). Each entry is `https://<rpId>`, `https://<host under rpId>`
 * or `android:apk-key-hash:<43 base64url characters>`; in staging and prod an https origin is exactly `https://<rpId>`. `rpId` is undefined
 * when it is absent or itself invalid: the host rules are then skipped, the shape rules are not.
 */
export function authOriginProblems(raw: string, rpId: string | undefined, appEnv: string | undefined): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  splitAuthOrigins(raw).forEach((origin, i) => {
    const at = `entry ${i + 1}`;
    if (origin === '') return void problems.push(`${at} is empty`);
    if (seen.has(origin)) return void problems.push(`${at} repeats an earlier entry`);
    seen.add(origin);
    if (origin.startsWith('android:')) {
      if (!ANDROID_ORIGIN.test(origin)) problems.push(`${at} must be android:apk-key-hash: followed by 43 base64url characters`);
      return;
    }
    if (origin.startsWith('http:')) return void problems.push(`${at} must be https, not http`);
    if (origin.includes('*')) return void problems.push(`${at} must not contain a wildcard`);
    const host = origin.startsWith('https://') ? origin.slice('https://'.length) : undefined;
    if (host === undefined) return void problems.push(`${at} must be an https origin or an android:apk-key-hash: origin`);
    if (/[/?#:@]/.test(host)) return void problems.push(`${at} must be a bare https host with no port, path, query or credentials`);
    if (!isRpIdHost(host)) return void problems.push(`${at} must be a lower-case https host`);
    if (rpId === undefined) return;
    if (appEnv === 'staging' || appEnv === 'prod') {
      if (host !== rpId) problems.push(`${at} must be exactly https://<AUTH_RP_ID> in ${appEnv}`);
    } else if (host !== rpId && !host.endsWith(`.${rpId}`)) {
      problems.push(`${at} must be https://<AUTH_RP_ID> or a host under it`);
    }
  });
  return problems;
}

/** What the WebAuthn passkey adapter reads (T-1213): parsed and frozen. Absent while the passkey leg is `sim`. */
export interface AuthPasskeyConfig {
  readonly provider: 'webauthn';
  readonly rpId: string;
  readonly origins: readonly string[];
}

export function authPasskeyConfig(config: { PROVIDER_AUTH_PASSKEY?: 'sim' | 'webauthn' | undefined; AUTH_RP_ID?: string | undefined; AUTH_ORIGINS?: string | undefined }): AuthPasskeyConfig | undefined {
  if (config.PROVIDER_AUTH_PASSKEY !== 'webauthn') return undefined;
  if (config.AUTH_RP_ID === undefined || config.AUTH_ORIGINS === undefined) throw new Error('PROVIDER_AUTH_PASSKEY=webauthn needs AUTH_RP_ID and AUTH_ORIGINS');
  return Object.freeze({ provider: 'webauthn', rpId: config.AUTH_RP_ID, origins: Object.freeze(splitAuthOrigins(config.AUTH_ORIGINS)) });
}

/** T-1506: the staff console's relying-party id for each deployed environment: the admin host (ADR-020 section 2). Never the member rpId. */
export const STAFF_AUTH_RP_IDS = { staging: 'admin.staging.zuzime.com', prod: 'admin.zuzime.com' } as const;

/**
 * What is wrong with `STAFF_AUTH_ORIGIN`, by rule, never by value (T-1506): exactly one origin, and it is exactly `https://<STAFF_AUTH_RP_ID>`
 * (no port, path, Android origin or list). `rpId` is undefined when it is absent or itself wrong: the equality rule is then skipped, the shape rules are not.
 */
export function staffAuthOriginProblems(raw: string, rpId: string | undefined): string[] {
  if (raw.includes(',')) return ['must be one origin, not a list'];
  if (raw.startsWith('android:')) return ['must not be an android origin: staff sign in on the web'];
  if (raw.startsWith('http:')) return ['must be https, not http'];
  if (rpId !== undefined && raw !== `https://${rpId}`) return ['must be exactly https://<STAFF_AUTH_RP_ID>, with no port, path or other host'];
  if (rpId === undefined && !raw.startsWith('https://')) return ['must be https://<STAFF_AUTH_RP_ID>'];
  return [];
}

/** What the staff WebAuthn adapter reads (T-1506): parsed and frozen. Absent while the staff passkey is `sim`. */
export interface StaffAuthPasskeyConfig {
  readonly provider: 'webauthn';
  readonly rpId: string;
  readonly origins: readonly string[];
}

export function staffAuthPasskeyConfig(config: { STAFF_AUTH_PASSKEY?: 'sim' | 'webauthn' | undefined; STAFF_AUTH_RP_ID?: string | undefined; STAFF_AUTH_ORIGIN?: string | undefined }): StaffAuthPasskeyConfig | undefined {
  if (config.STAFF_AUTH_PASSKEY !== 'webauthn') return undefined;
  if (config.STAFF_AUTH_RP_ID === undefined || config.STAFF_AUTH_ORIGIN === undefined) throw new Error('STAFF_AUTH_PASSKEY=webauthn needs STAFF_AUTH_RP_ID and STAFF_AUTH_ORIGIN');
  return Object.freeze({ provider: 'webauthn', rpId: config.STAFF_AUTH_RP_ID, origins: Object.freeze([config.STAFF_AUTH_ORIGIN]) });
}

/** A JSON object of our insurance product codes to XCover policy types. The message never quotes the value. */
const coverGeniusProducts = () =>
  z.string().transform((raw, ctx): Record<string, { policyType: string; policyTypeVersion?: number; commissionBps: bigint }> => {
    const bad = 'must be a JSON object (codes non-empty, never __proto__, constructor or prototype) of product code to { "policyType": string, "commissionBps": integer 0..10000, "policyTypeVersion"?: integer }';
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
        const out: Record<string, { policyType: string; policyTypeVersion?: number; commissionBps: bigint }> = Object.create(null) as Record<string, { policyType: string; policyTypeVersion?: number; commissionBps: bigint }>;
        for (const [code, v] of Object.entries(parsed)) {
          if (code === '' || code === '__proto__' || code === 'constructor' || code === 'prototype') throw new Error('code');
          const p = v as { policyType?: unknown; policyTypeVersion?: unknown; commissionBps?: unknown } | null;
          const ok =
            typeof p === 'object' && p !== null && typeof p.policyType === 'string' && p.policyType !== '' &&
            typeof p.commissionBps === 'number' && Number.isInteger(p.commissionBps) && p.commissionBps >= 0 && p.commissionBps <= 10_000 &&
            (p.policyTypeVersion === undefined || (typeof p.policyTypeVersion === 'number' && Number.isInteger(p.policyTypeVersion)));
          if (!ok) throw new Error('shape');
          out[code] = { policyType: p.policyType as string, commissionBps: BigInt(p.commissionBps as number), ...(p.policyTypeVersion !== undefined ? { policyTypeVersion: p.policyTypeVersion as number } : {}) };
        }
        return out;
      }
    } catch {
      // reported below
    }
    ctx.addIssue({ code: 'custom', message: bad });
    return z.NEVER;
  });

/**
 * A Sign in with Apple key: the .p8 contents, a PKCS#8 PEM holding an EC P-256 key. Parsed here so a bad paste fails at boot, not at the
 * first sign-in. Node's error text can quote input, so only the rule that failed is reported.
 */
const applePrivateKey = () =>
  secret().superRefine((k, ctx) => {
    const raw = k.reveal();
    if (raw.includes('\\n')) {
      ctx.addIssue({ code: 'custom', message: 'has literal backslash-n sequences instead of line breaks; store the PEM with real newlines' });
      return;
    }
    try {
      const key = createPrivateKey({ key: raw, format: 'pem' });
      if (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1') return;
      ctx.addIssue({ code: 'custom', message: 'must be an EC P-256 private key' });
    } catch {
      ctx.addIssue({ code: 'custom', message: 'must be a PKCS#8 PEM private key' });
    }
  });

const FORBIDDEN_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const TEMPLATE_NAME = /^[a-z][a-z0-9_.]{1,63}$/;
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A string per locale, both present: `{ "en": "…", "he": "…" }` and nothing else. */
const localised = (v: unknown): { en: string; he: string } | undefined => {
  if (!isPlain(v) || Object.keys(v).length !== 2) return undefined;
  const { en, he } = v;
  return typeof en === 'string' && en !== '' && typeof he === 'string' && he !== '' ? { en, he } : undefined;
};

/** A `shape` per locale, both present: `{ "en": …, "he": … }` and nothing else. */
const perLocale = <T>(shape: (v: unknown) => T | undefined) => (v: unknown): { en: T; he: T } | undefined => {
  if (!isPlain(v) || Object.keys(v).length !== 2) return undefined;
  const en = shape(v['en']);
  const he = shape(v['he']);
  return en !== undefined && he !== undefined ? { en, he } : undefined;
};
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v !== '';
/** One SES template: `subject` and `html` required, `text` optional, no other field (a stray `cc` or `from` is a mistake, not copy). */
const sesTemplate = (v: unknown): { subject: string; html: string; text?: string } | undefined => {
  if (!isPlain(v) || !Object.keys(v).every((k) => k === 'subject' || k === 'html' || k === 'text')) return undefined;
  const { subject, html, text } = v;
  if (!nonEmpty(subject) || !nonEmpty(html) || (text !== undefined && !nonEmpty(text))) return undefined;
  return { subject, html, ...(text !== undefined ? { text } : {}) };
};

/** An ECS container environment value is capped, and a task definition as a whole is too: a template map past this is the signal to store the copy elsewhere. */
const MAX_TEMPLATE_MAP_BYTES = 8192;

/**
 * A JSON object of notification template name to `shape(value)`, with names that are plain own keys. The messages say which rule
 * failed and never quote the value (templates are copy, but the same parser guards every key).
 */
const templateMap = <T>(what: string, shape: (v: unknown) => T | undefined, maxBytes?: number) =>
  z.string().transform((raw, ctx): Record<string, T> => {
    if (maxBytes !== undefined && Buffer.byteLength(raw) > maxBytes) {
      ctx.addIssue({ code: 'custom', message: `is ${Buffer.byteLength(raw)} bytes, over the ${maxBytes} byte limit for an ECS environment value; move the templates to a stored set` });
      return z.NEVER;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isPlain(parsed) && Object.keys(parsed).length > 0) {
        const out = Object.create(null) as Record<string, T>;
        for (const [name, v] of Object.entries(parsed)) {
          const t = shape(v);
          if (!TEMPLATE_NAME.test(name) || FORBIDDEN_NAMES.has(name) || t === undefined) throw new Error('shape');
          out[name] = t;
        }
        return out;
      }
    } catch {
      // reported below
    }
    ctx.addIssue({ code: 'custom', message: `must be a JSON object (names like "auth.otp", never __proto__, constructor or prototype) of template name to ${what}` });
    return z.NEVER;
  });

/** Our plan codes to Stripe product ids, as JSON. */
const stripePlanProducts = () =>
  z.string().transform((raw, ctx): Record<string, string> => {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isPlain(parsed) && Object.keys(parsed).length > 0) {
        const out = Object.create(null) as Record<string, string>;
        for (const [code, id] of Object.entries(parsed)) {
          if (!/^[a-z][a-z0-9-]{1,39}$/.test(code) || typeof id !== 'string' || !/^prod_[A-Za-z0-9]+$/.test(id)) throw new Error('shape');
          out[code] = id;
        }
        return out;
      }
    } catch {
      // reported below
    }
    ctx.addIssue({ code: 'custom', message: 'must be a JSON object of plan code (lower-case, hyphens) to Stripe product id (prod_…)' });
    return z.NEVER;
  });

/** An AWS region code such as `il-central-1`. */
const awsRegion = () => z.string().regex(/^[a-z]{2}(?:-[a-z]+){1,2}-\d{1,2}$/, 'must be an AWS region such as il-central-1');

const shared = {
  /**
   * Which provider backs the US banking port (T-0659). A per-port override: PROVIDER_MODE_DEFAULT stays `sim` (ADR-006 names no
   * processor), and `crowded` binds only `institution-banking` to the Crowded adapter. It needs the three CROWDED_* keys.
   */
  PROVIDER_INSTITUTION_BANKING: z.enum(['sim', 'crowded']).default('sim'),
  CROWDED_BASE_URL: httpsUrl().optional(),
  /**
   * The nonprofit's chapter at Crowded, under which member sub-accounts sit (ADR-018 option 2, T-0751). Configuration only: no default,
   * never hard-coded, and optional here because whether it is required depends on the `wallet.subAccounts` flag, which lives in the flag
   * store, not the environment (the startup assertion is T-0709). A Crowded id: letters, digits, `_` and `-`.
   */
  CROWDED_NONPROFIT_CHAPTER_ID: z.string().regex(/^[A-Za-z0-9_-]+$/, 'must be a Crowded id (letters, digits, _ and -)').optional(),
  /**
   * The exempt purposes a member sub-account may be opened for (ADR-018 condition 2, T-0752): a comma list, NO default. Counsel owns the
   * content (T-0759); unset or empty is an empty list and every purpose is refused. Each entry is 1 to 200 characters, no control characters.
   */
  SUB_ACCOUNT_PURPOSES: z
    .string()
    .transform((raw) => raw.split(',').map((p) => p.trim()).filter((p) => p !== ''))
    .refine((list) => list.every((p) => p.length <= 200 && ![...p].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)), 'each purpose must be at most 200 characters with no control characters')
    .optional(),
  /** The binding mode recorded for the port: `sandbox` (default, whatever the base URL) or `live`, only when set explicitly. Not part of the all-or-nothing set. */
  CROWDED_BINDING: z.enum(['sandbox', 'live']).default('sandbox'),
  CROWDED_API_TOKEN: secret().optional(),
  /** T-1902: outside production, the enrolments a per-diem may be opened for. Unset or empty: none. Refused in production or with a live binding (`load`). */
  PERDIEM_TEST_ENROLMENTS: perDiemTestEnrolments.optional(),
  /** T-1192: which provider backs the per-diem and card ports. `sim` by default; `crowded` needs CROWDED_BASE_URL, CROWDED_API_TOKEN and CROWDED_MEMBER_HMAC_KEY. */
  PROVIDER_MEMBER_ACCOUNT: z.enum(['sim', 'crowded']).default('sim'),
  /** At least 32 characters, no default: it keys the hashes the per-diem and card adapters store. */
  CROWDED_MEMBER_HMAC_KEY: secret().refine((k) => k.reveal().length >= 32, 'must be at least 32 characters').optional(),
  /** The endpoint secret and, during a rotation, the previous one, comma-separated. */
  CROWDED_WEBHOOK_SECRETS: secretPair().optional(),
  /** Which vendor backs each marketplace and identity port (T-0042): `sim` by default; a named adapter needs its whole credential set. */
  PROVIDER_ESIM: z.enum(['sim', 'airalo']).default('sim'),
  AIRALO_BASE_URL: httpsUrl().optional(),
  AIRALO_CLIENT_ID: secret().optional(),
  AIRALO_CLIENT_SECRET: secret().optional(),
  PROVIDER_INSURANCE: z.enum(['sim', 'cover-genius']).default('sim'),
  COVER_GENIUS_BASE_URL: httpsUrl().optional(),
  COVER_GENIUS_PARTNER_CODE: secret().optional(),
  COVER_GENIUS_API_KEY: secret().optional(),
  COVER_GENIUS_API_SECRET: secret().optional(),
  /** Our product codes to XCover policy types, as JSON (T-0720). */
  COVER_GENIUS_PRODUCTS: coverGeniusProducts().optional(),
  /** The compliance-approved wording the adapter requires; it refuses to build without it. */
  COVER_GENIUS_LICENSED_ENTITY: z.string().trim().min(1).optional(),
  COVER_GENIUS_COMMISSION_DISCLOSURE: z.string().refine((v) => /commission/i.test(v), 'must disclose the commission').optional(),
  PROVIDER_ORG_IDP: z.enum(['sim', 'workos']).default('sim'),
  WORKOS_CLIENT_ID: secret().optional(),
  WORKOS_API_KEY: secret().optional(),
  WORKOS_WEBHOOK_SECRET: secret().optional(),
  /** T-1825: `in-house` binds the Standard Webhooks adapter of this repo to the `events` port (see `EVENTS_PORT`). */
  PROVIDER_EVENTS: z.enum(['sim', 'in-house']).default('sim'),
  /** The Secrets Manager name each endpoint's signing secret goes under: `{prefix}/{endpointId}`. A name, not a secret; it is not logged. */
  EVENTS_SECRET_PREFIX: z
    .string()
    .max(400, 'must be at most 400 characters')
    .regex(/^[A-Za-z0-9_+=.@-]+(\/[A-Za-z0-9_+=.@-]+)*$/, 'must be a Secrets Manager name with no leading, trailing or double slash')
    .optional(),
  /** T-2186: the KMS key each signing secret is created under, the one the task role may use. An ARN or an id, never an alias. Not a secret; it is not logged. */
  EVENTS_SECRET_KMS_KEY_ID: z
    .string()
    .regex(/^(?:arn:[a-z-]+:kms:[a-z0-9-]+:\d{12}:key\/)?(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|mrk-[0-9a-f]{32})$/, 'must be a KMS key ARN or key id, not an alias')
    .optional(),
  /** Read by the in-house events adapter only, and checked in `processRules` only then: the runtime sets it for every process. */
  AWS_REGION: z.string().optional(),
  PROVIDER_FEDERATED_IDP: z.enum(['sim', 'oidc']).default('sim'),
  APPLE_CLIENT_ID: secret().optional(),
  APPLE_TEAM_ID: secret().optional(),
  APPLE_KEY_ID: secret().optional(),
  APPLE_PRIVATE_KEY: applePrivateKey().optional(),
  GOOGLE_CLIENT_ID: secret().optional(),
  GOOGLE_CLIENT_SECRET: secret().optional(),
  /** The one redirect address of Apple and Google (T-1915): `https://<host>/auth/social/callback`, registered at each. Not a secret. */
  SOCIAL_CALLBACK_URL: socialCallbackUrl().optional(),
  /**
   * Which provider backs funding and billing (T-0041): `sim` by default; `stripe` binds both ports to the Stripe adapters and needs
   * the whole set. Only a test-mode key is accepted: going live is a provider_binding approval (T-0043), not an env switch.
   */
  PROVIDER_FUNDING: z.enum(['sim', 'stripe', 'crowded']).default('sim'),
  /** T-1453: the hosted-funding set `PROVIDER_FUNDING=crowded` needs besides CROWDED_BASE_URL and CROWDED_API_TOKEN. No defaults; set outside PROVIDER_PORTS (see FUNDING_CROWDED_KEYS). */
  CROWDED_FUNDING_HMAC_KEY: secret().refine((k) => k.reveal().length >= 32, 'must be at least 32 characters').optional(),
  CROWDED_ACH_HOLD_DAYS: z.string().regex(/^[0-9]+$/, 'must be a whole number').transform(Number).pipe(z.number().int('must be a whole number').min(1, 'must be from 1 to 10').max(10, 'must be from 1 to 10')).optional(),
  /** T-1460: how long a hosted payment page lives, in minutes (15 to 10080). Optional and not in FUNDING_CROWDED_KEYS: unset means no `expiresAt`, so nothing expires. */
  CROWDED_PAGE_TTL_MINUTES: z.string().regex(/^[0-9]+$/, 'must be a whole number').transform(Number).pipe(z.number().int('must be a whole number').min(15, 'must be from 15 to 10080').max(10080, 'must be from 15 to 10080')).optional(),
  CROWDED_REDIRECT_HOSTS: hostList().optional(),
  /** T-2083: the vendor hosts whose payment page our own page (`/pay/{token}`) may frame. Optional and not in FUNDING_CROWDED_KEYS: unset, the vendor's page is opened in full. */
  CROWDED_EMBED_HOSTS: hostList().optional(),
  /** T-2096: our web origin, on a host of CROWDED_REDIRECT_HOSTS, whose /payment/done and /payment/not-completed end a hosted payment. Optional and not in FUNDING_CROWDED_KEYS: unset, nobody is sent there. */
  PAYMENT_RETURN_ORIGIN: webOrigin().optional(),
  STRIPE_API_KEY: secret().refine((k) => /^(sk|rk)_test_\S+$/.test(k.reveal()), 'must be a Stripe test-mode key (sk_test_ or rk_test_); live keys wait for the production guard (T-0043)').optional(),
  /** The endpoint signing secret and, during a rotation, the previous one, comma-separated. Both Stripe ports verify with it. */
  STRIPE_WEBHOOK_SECRET: secretPair().optional(),
  STRIPE_PLAN_PRODUCTS: stripePlanProducts().optional(),
  /** Each notification channel is chosen on its own (T-0041); a channel left on `sim` stays on the notify simulator. */
  PROVIDER_NOTIFY_SMS: z.enum(['sim', 'twilio', 'eum-sms']).default('sim'),
  TWILIO_ACCOUNT_SID: secret().optional(),
  TWILIO_AUTH_TOKEN: secret().optional(),
  /** The sending number, E.164. */
  TWILIO_FROM_SMS: z.string().regex(/^\+[1-9]\d{6,14}$/, 'must be an E.164 number').optional(),
  /** Our template name to the message body per locale, with {{var}} placeholders. */
  TWILIO_TEMPLATES: templateMap('{ "en": body, "he": body }', localised).optional(),
  PROVIDER_NOTIFY_EMAIL: z.enum(['sim', 'postmark', 'ses']).default('sim'),
  POSTMARK_SERVER_TOKEN: secret().optional(),
  POSTMARK_FROM: z.string().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'must be an email address').optional(),
  /** Our template name to the Postmark template alias per locale. */
  POSTMARK_TEMPLATES: templateMap('{ "en": alias, "he": alias }', localised).optional(),
  /**
   * SES and End User Messaging SMS (T-1152): plain values, never secrets (the task IAM role signs). Both template maps travel as ECS
   * environment values, so each is refused past MAX_TEMPLATE_MAP_BYTES; the configuration-set keys are optional (T-1154 wants them).
   */
  SES_REGION: awsRegion().optional(),
  /** The verified sender: `club@example.org` or `Zuz <club@example.org>`. No line break, so it cannot become a second header. */
  SES_FROM: z.string().regex(SES_FROM_PATTERN, 'must be an email address, or "Name <address>"').optional(),
  SES_CONFIGURATION_SET: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'must be a configuration set name (letters, digits, - and _)').optional(),
  /** T-1426 (T-1154 D7): the SNS topic that carries this provider's delivery events; set, it binds `/hooks/ses-events` (and `/hooks/eum-sms-events` for the EUM one). Plain values, no secret. */
  SES_EVENTS_TOPIC_ARN: z.string().regex(SNS_TOPIC_ARN, 'must be an SNS topic ARN: arn:aws:sns:<region>:<account>:<name>').optional(),
  EUM_EVENTS_TOPIC_ARN: z.string().regex(SNS_TOPIC_ARN, 'must be an SNS topic ARN: arn:aws:sns:<region>:<account>:<name>').optional(),
  /** Our template name to `{ "en": { subject, html, text? }, "he": { … } }`. */
  SES_TEMPLATES: templateMap('{ "en": { "subject", "html", "text"? }, "he": { … } }', perLocale(sesTemplate), MAX_TEMPLATE_MAP_BYTES).optional(),
  EUM_REGION: awsRegion().optional(),
  /** A phone number, sender ID or pool (id or ARN) to send from. */
  EUM_ORIGINATION_IDENTITY: z.string().regex(/^[A-Za-z0-9+:/_.-]{1,256}$/, 'must be a phone number, sender ID, or pool id or ARN, with no spaces').optional(),
  EUM_CONFIGURATION_SET: z.string().regex(/^[A-Za-z0-9_:/.-]{1,256}$/, 'must be a configuration set name or ARN, with no spaces').optional(),
  /** Our template name to the message body per locale, with {{var}} placeholders. */
  EUM_SMS_TEMPLATES: templateMap('{ "en": body, "he": body }', localised, MAX_TEMPLATE_MAP_BYTES).optional(),
  PROVIDER_NOTIFY_PUSH: z.enum(['sim', 'expo']).default('sim'),
  EXPO_ACCESS_TOKEN: secret().optional(),
  /** Our template name to `{ "title": { en, he }, "body": { en, he } }`. */
  EXPO_TEMPLATES: templateMap('{ "title": { "en", "he" }, "body": { "en", "he" } }', (v) => {
    if (!isPlain(v) || Object.keys(v).length !== 2) return undefined;
    const title = localised(v['title']);
    const body = localised(v['body']);
    return title && body ? { title, body } : undefined;
  }).optional(),
  /**
   * The passkey leg of the auth port (T-1212): `sim` by default; `webauthn` needs AUTH_RP_ID and AUTH_ORIGINS, and while it is `sim` neither may be set.
   * Public values, not secrets. The environment rules for the rpId and the origin list are in `processRules`.
   */
  PROVIDER_AUTH_PASSKEY: z.enum(['sim', 'webauthn']).default('sim'),
  AUTH_RP_ID: z.string().refine(isRpIdHost, 'must be a lower-case DNS host such as zuzime.com, with no scheme, port, path, wildcard or trailing dot').optional(),
  /** Comma-separated: `https://<rpId>`, `https://<host under rpId>` or `android:apk-key-hash:<43 base64url characters>`. Checked against the rpId in `processRules`. */
  AUTH_ORIGINS: z.string().optional(),
  /** T-1506: the staff console's own passkey binding, beside the member one: `sim` by default; `webauthn` needs both keys, and under `sim` neither may be set. Rules in `processRules`. */
  STAFF_AUTH_PASSKEY: z.enum(['sim', 'webauthn']).default('sim'),
  /**
   * T-1692: the one-time-code leg of the auth port. `sim` (the default everywhere, and what staging keeps for the store reviewer) is the
   * simulator's fixed code; `eum-sms` sends a real code through End User Messaging SMS and needs that binding (`processRules`). Production
   * boots only with `eum-sms`: the guard on the auth port's mode (T-1176) refuses a simulated leg.
   */
  PROVIDER_AUTH_OTP: z.enum(['sim', 'eum-sms']).default('sim'),
  /** T-1692: the cost guards of the real one-time-code leg (an SMS to a far-away or premium number is paid fraud). Country calling codes with their plus, comma-separated: a destination must start with one. */
  AUTH_OTP_ALLOWED_PREFIXES: z
    .string()
    .transform((raw, ctx): readonly string[] => {
      const prefixes = raw.split(',').map((p) => p.trim());
      if (prefixes.every((p) => /^\+[1-9]\d{0,3}$/.test(p))) return prefixes;
      ctx.addIssue({ code: 'custom', message: 'must be a comma list of country calling codes with their plus, such as +972,+1 (one to four digits each, no wildcard, no empty entry)' });
      return z.NEVER;
    })
    .default(['+972', '+1']),
  /** Codes one phone may be issued in 24 hours, failed sends included: 1 to 50. */
  AUTH_OTP_PHONE_DAILY_CAP: z.coerce.number({ message: 'must be a whole number from 1 to 50' }).int('must be a whole number from 1 to 50').min(1, 'must be a whole number from 1 to 50').max(50, 'must be a whole number from 1 to 50').default(10),
  /** Codes the leg may issue in an hour, for everyone: 1 to 100000. Past it a start answers PROVIDER_UNAVAILABLE and sends nothing. */
  AUTH_OTP_HOURLY_CEILING: z.coerce.number({ message: 'must be a whole number from 1 to 100000' }).int('must be a whole number from 1 to 100000').min(1, 'must be a whole number from 1 to 100000').max(100000, 'must be a whole number from 1 to 100000').default(200),
  STAFF_AUTH_RP_ID: z.string().refine(isRpIdHost, 'must be a lower-case DNS host such as admin.zuzime.com, with no scheme, port, path, wildcard or trailing dot').optional(),
  /** Exactly `https://<STAFF_AUTH_RP_ID>`: one origin. */
  STAFF_AUTH_ORIGIN: z.string().optional(),
  /**
   * T-1195: plain, non-secret choice of FX providers (see `parseFxProviders`); both unset is today's single provider. Only used while the flag
   * `fx.secondProvider` is on, which the process reads once at boot. Checked together in `processRules`.
   */
  FX_PROVIDERS: z.string().optional(),
  FX_PROVIDER_MODE: z.string().optional(),
  /** The member token key: a private ES256 JWK as JSON, from Secrets Manager. Checked here, because a
   *  JSON.parse error quotes its input and would carry the key into a boot log. */
  JWT_SIGNING_KEY: secret().refine((k) => {
    try {
      const jwk = JSON.parse(k.reveal()) as Record<string, unknown>;
      return jwk['kty'] === 'EC' && jwk['crv'] === 'P-256' && ['x', 'y', 'd'].every((f) => typeof jwk[f] === 'string');
    } catch {
      return false;
    }
  }, 'must be a private ES256 JWK (kty EC, crv P-256, with x, y and d)'),
  JWT_SIGNING_KID: z.string().min(1),
  TOKEN_ISSUER: z.string().url(),
  /** Where the member app is served on the web (T-1014): an assistant's consent request opens {MEMBER_APP_URL}/connect/{id}.
   *  Unset, it opens the native app's zuz://connect link. The student, funder and sign-up links are built on it too (T-1803): in production
   *  they are sent only when it is a bare https origin (one trailing slash allowed). */
  MEMBER_APP_URL: z.string().url().optional(),
  /** The one web origin allowed to read the public request-link preview from a browser (T-1109): an https origin with no path, query,
   *  credentials or wildcard, spelled exactly as a browser sends it in `Origin`. Unset, the preview sends no CORS header at all. */
  REQUEST_LINK_WEB_ORIGIN: webOrigin().optional(),
  /** Where the institution console is served (T-1803): a staff invite's link opens {CONSOLE_WEB_ORIGIN}/staff-invite. Unset, production sends no
   *  staff invite (PROVIDER_UNAVAILABLE); elsewhere the example host stands in. */
  CONSOLE_WEB_ORIGIN: webOrigin().optional(),
  /** From what send amount, in minor units, `recipientContext` is required while `phase1.recipientContext` is on (T-1105): one key per currency,
   *  a positive whole number. Unset: the context is always optional in that currency. The owner sets them with the flag (T-1106). */
  RECIPIENT_CONTEXT_THRESHOLD_ILS_MINOR: thresholdMinor().optional(),
  RECIPIENT_CONTEXT_THRESHOLD_USD_MINOR: thresholdMinor().optional(),
  /** The organizations the send wizard offers and accepts (T-1183): see `sendWizardOrganizations`. Unset: an empty list. */
  SEND_WIZARD_ORGANIZATIONS: sendWizardOrganizations.optional(),
  /** Distinct senders whose invite may text one phone in any rolling 7 days (T-1135): a whole number from 1 to 20. Unset: 3. */
  INVITES_PER_PHONE: z
    .string()
    .regex(/^([1-9]|1\d|20)$/, 'must be a whole number from 1 to 20')
    .transform(Number)
    .optional(),
  /** Calls a minute per source address across the passkey ceremony routes (T-1229): a whole number from 5 to 10000. Tuning, not a feature: always on, and the bounds keep a typo from turning it off. */
  AUTH_CEREMONY_RATE_PER_MINUTE: z.coerce
    .number({ message: 'must be a whole number from 5 to 10000' })
    .int('must be a whole number from 5 to 10000')
    .min(5, 'must be a whole number from 5 to 10000')
    .max(10000, 'must be a whole number from 5 to 10000')
    .default(30),
  MARKET: z.enum(['US', 'IL']),
  /** Directory sync for institution staff (T-1118): the per-institution WorkOS record as secret JSON (see `parseOrgSsoDirectories`). Unset: no institution has a directory. */
  ORG_SSO_DIRECTORIES: secret()
    .superRefine((v, ctx) => {
      for (const message of parseOrgSsoDirectories(v.reveal()).problems) ctx.addIssue({ code: 'custom', message });
    })
    .optional(),
  /** The one mailbox, for the pilot, told when an IdP removal leaves an institution with no admin (T-1118). Per market is a later card. Unset: the audit row stands alone. */
  STAFF_ALERT_EMAIL: emailAddress().optional(),
  /** Public JWKS of the admin console's staff-token key (ADR-013). Public, so not a secret. */
  STAFF_JWKS: jwksJson,
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  /** Field-level PII keys (T-0024): one seals, the other blind-indexes. Never the same key. */
  PII_DATA_KEY: key32(),
  PII_INDEX_KEY: key32(),
  /**
   * The key-encryption key for sealed qualification evidence copies (T-1216, owner decision O5): 32 bytes, base64, never the same as a PII key.
   * Optional here because whether it is required depends on `phase1.qualificationEvidence`, which lives in the flag store: `assertDocumentKek`
   * refuses the boot when that flag is on and this is missing (no fallback to a PII key). It arrives from Secrets Manager like every key.
   */
  DOCUMENT_KEK: key32().optional(),
};

/**
 * T-1192: `PROVIDER_MEMBER_ACCOUNT=crowded` binds the per-diem and card adapters over the existing CROWDED_BASE_URL and CROWDED_API_TOKEN, plus a
 * key of its own that keys the adapters' stored hashes. Not part of PROVIDER_PORTS: a Crowded URL and token set for banking alone must not
 * suddenly demand it.
 */
const MEMBER_ACCOUNT_KEYS = ['CROWDED_BASE_URL', 'CROWDED_API_TOKEN', 'CROWDED_MEMBER_HMAC_KEY'] as const;

/**
 * T-1453: `PROVIDER_FUNDING=crowded` binds the hosted funding adapter over the same URL and token. Outside PROVIDER_PORTS like the member set (a
 * Crowded URL and token set for banking alone must not demand it, and the infra contract maps every PROVIDER_PORTS credential in Terraform: go-live gate 4).
 * The last three are funding-only: set while funding is not crowded, they are a mistake.
 */
const FUNDING_CROWDED_KEYS = ['CROWDED_BASE_URL', 'CROWDED_API_TOKEN', 'CROWDED_FUNDING_HMAC_KEY', 'CROWDED_ACH_HOLD_DAYS', 'CROWDED_REDIRECT_HOSTS'] as const;
const FUNDING_ONLY_KEYS = FUNDING_CROWDED_KEYS.slice(2);

/** The staff mails `StaffAuthService`, `TeamService` and the worker's founding alert send to `STAFF_ALERT_EMAIL` (T-1627). A test scans the sources so this list cannot lag. */
export const STAFF_MAIL_TEMPLATES = ['zuz_staff.sign_in_failures', 'zuz_staff.suspended', 'zuz_staff.founding_issued'] as const;

/**
 * T-2174: the notice templates a provider's map may leave out, each beside the flag that is off while no process can send it (`{ template: flag }`).
 * A closed list: a name is left out here and nowhere else. `config.test.ts` fails for a name the copy no longer has and for a flag that is not off.
 */
export const TEMPLATES_LEFT_OUT: Readonly<Record<string, string>> = {
  'account.per_diem_opened': 'notify.memberMail',
  'wallet.load.receipt': 'notify.memberMail',
};

/** The names of the copy that a provider's map has to hold and does not. The one-time code has its own rule, beside the leg that sends it. */
export const absentTemplates = (names: readonly string[], map: object, leftOut = TEMPLATES_LEFT_OUT): string[] =>
  names.filter((n) => n !== AUTH_OTP_TEMPLATE && !Object.hasOwn(map, n) && !Object.hasOwn(leftOut, n));

/** Each notice channel: the key that chooses its provider, its name in the copy, and each real provider's template map. */
const NOTICE_MAPS = [
  { port: 'PROVIDER_NOTIFY_SMS', channel: 'sms', maps: { twilio: 'TWILIO_TEMPLATES', 'eum-sms': 'EUM_SMS_TEMPLATES' } },
  { port: 'PROVIDER_NOTIFY_EMAIL', channel: 'email', maps: { postmark: 'POSTMARK_TEMPLATES', ses: 'SES_TEMPLATES' } },
  { port: 'PROVIDER_NOTIFY_PUSH', channel: 'push', maps: { expo: 'EXPO_TEMPLATES' } },
] as const;

const processRules = (cfg: unknown, ctx: z.RefinementCtx) => {
  const c = cfg as {
    PROVIDER_MODE_DEFAULT: string;
    PII_DATA_KEY: Secret;
    PII_INDEX_KEY: Secret;
    DOCUMENT_KEK?: Secret | undefined;
  } & Record<string, unknown>;
  if (c.PROVIDER_MODE_DEFAULT !== 'sim' && c.PROVIDER_MODE_DEFAULT !== 'sandbox') {
    ctx.addIssue({ code: 'custom', path: ['PROVIDER_MODE_DEFAULT'], message: 'only sim or sandbox; live waits for the production guard (T-0043)' });
  }
  // Each adapter's keys come as a set: choosing the adapter needs all of them, and a partial set is refused even while the port
  // stays on the simulator (half a credential is a mistake, not a choice). A key left out is reported as missing by name.
  for (const port of Object.values(PROVIDER_PORTS)) {
    for (const [adapter, keys] of Object.entries(port.adapters)) {
      if (c[port.env] !== adapter && !(keys as readonly string[]).some((k) => c[k] !== undefined)) continue;
      for (const k of keys) if (c[k] === undefined) ctx.addIssue({ code: 'custom', path: [k], message: `required when any ${adapter} key is set or ${port.env}=${adapter}` });
    }
  }
  if (c['PROVIDER_EVENTS'] === 'in-house') {
    for (const k of EVENTS_IN_HOUSE_KEYS) if (c[k] === undefined) ctx.addIssue({ code: 'custom', path: [k], message: 'required when PROVIDER_EVENTS=in-house' });
    const region = awsRegion().optional().safeParse(c['AWS_REGION']);
    if (!region.success) ctx.addIssue({ code: 'custom', path: ['AWS_REGION'], message: region.error.issues[0]!.message });
  }
  // T-1426: an events topic without its provider receives nothing useful, and a configuration set on another provider describes messages this process never sent.
  for (const [arn, env, provider, set] of [['SES_EVENTS_TOPIC_ARN', 'PROVIDER_NOTIFY_EMAIL', 'ses', 'SES_CONFIGURATION_SET'], ['EUM_EVENTS_TOPIC_ARN', 'PROVIDER_NOTIFY_SMS', 'eum-sms', 'EUM_CONFIGURATION_SET']] as const) {
    if (c[arn] === undefined) continue;
    if (c[env] !== provider) ctx.addIssue({ code: 'custom', path: [arn], message: `requires ${env}=${provider}` });
    else if (c[set] === undefined) ctx.addIssue({ code: 'custom', path: [arn], message: `requires ${set} (an ARN with no configuration set receives nothing)` });
  }
  // T-1692: a real one-time-code leg sends through the End User Messaging SMS adapter, with the `auth.otp` copy (`{{code}}` its only variable).
  if (c['PROVIDER_AUTH_OTP'] === 'eum-sms') {
    if (c['PROVIDER_NOTIFY_SMS'] !== 'eum-sms') ctx.addIssue({ code: 'custom', path: ['PROVIDER_AUTH_OTP'], message: 'requires PROVIDER_NOTIFY_SMS=eum-sms' });
    else if (c['EUM_SMS_TEMPLATES'] !== undefined && !Object.hasOwn(c['EUM_SMS_TEMPLATES'] as object, AUTH_OTP_TEMPLATE)) {
      ctx.addIssue({ code: 'custom', path: ['EUM_SMS_TEMPLATES'], message: `required while PROVIDER_AUTH_OTP=eum-sms: missing the ${AUTH_OTP_TEMPLATE} template` });
    }
  }
  // T-1627: the three zuz_staff.* mails go to STAFF_ALERT_EMAIL, and a send whose template is missing from the bound vendor's map fails at send time, when no one is
  // looking. So a configured mailbox needs the copy at boot. Names only in the message, never a value; a mailbox with no vendor template map (sim) asks for nothing.
  if (c['STAFF_ALERT_EMAIL'] !== undefined) {
    const mapKey = c['PROVIDER_NOTIFY_EMAIL'] === 'ses' ? 'SES_TEMPLATES' : c['PROVIDER_NOTIFY_EMAIL'] === 'postmark' ? 'POSTMARK_TEMPLATES' : undefined;
    const map = mapKey === undefined ? undefined : (c[mapKey] as Record<string, unknown> | undefined);
    if (mapKey !== undefined && map !== undefined) {
      const absent = STAFF_MAIL_TEMPLATES.filter((n) => !Object.hasOwn(map, n));
      if (absent.length > 0) ctx.addIssue({ code: 'custom', path: [mapKey], message: `required while STAFF_ALERT_EMAIL is set: missing the staff mail template(s) ${absent.join(', ')}` });
    }
  }
  // T-2174 (REQ-NOT-001, REQ-AUTH-008): a template that a bound provider's map lacks fails at send time, so the map holds every name the copy has
  // for its channel. A channel on the simulator has no map and asks for nothing. Names and settings only in the message, never a template.
  for (const { port, channel, maps } of NOTICE_MAPS) {
    const provider = c[port] as string;
    const mapKey = (maps as Readonly<Record<string, string>>)[provider];
    const map = mapKey === undefined ? undefined : (c[mapKey] as object | undefined);
    if (mapKey === undefined || map === undefined) continue;
    const absent = absentTemplates(templatesFor(loadNoticeCopy(), channel), map);
    if (absent.length > 0) ctx.addIssue({ code: 'custom', path: [mapKey], message: `required while ${port}=${provider}: missing the notice template(s) ${absent.join(', ')}` });
  }
  try {
    parseFxProviders(c['FX_PROVIDERS'] as string | undefined, c['FX_PROVIDER_MODE'] as string | undefined);
  } catch (e) {
    const key = c['FX_PROVIDERS'] === undefined ? 'FX_PROVIDER_MODE' : 'FX_PROVIDERS';
    ctx.addIssue({ code: 'custom', path: [key], message: (e as Error).message });
  }
  if (c['PROVIDER_MEMBER_ACCOUNT'] === 'crowded') {
    // The Crowded set rule above already names a URL or token left out once any Crowded key is set; do not name it twice.
    const bankingNamed = (PROVIDER_PORTS['institution-banking'].adapters.crowded as readonly string[]).some((k) => c[k] !== undefined);
    for (const k of MEMBER_ACCOUNT_KEYS) if (c[k] === undefined && !(bankingNamed && k !== 'CROWDED_MEMBER_HMAC_KEY')) ctx.addIssue({ code: 'custom', path: [k], message: 'required when PROVIDER_MEMBER_ACCOUNT=crowded' });
  }
  if (c['PROVIDER_FUNDING'] === 'crowded') {
    // The URL and token are already named by the banking rule (once any of its keys is set) or the member rule, not twice.
    const bankingNamed = (PROVIDER_PORTS['institution-banking'].adapters.crowded as readonly string[]).some((k) => c[k] !== undefined);
    const taken = (k: string) => (k === 'CROWDED_BASE_URL' || k === 'CROWDED_API_TOKEN') && (bankingNamed || c['PROVIDER_MEMBER_ACCOUNT'] === 'crowded');
    for (const k of FUNDING_CROWDED_KEYS) if (c[k] === undefined && !taken(k)) ctx.addIssue({ code: 'custom', path: [k], message: 'required when PROVIDER_FUNDING=crowded' });
    if (c['PROVIDER_MEMBER_ACCOUNT'] !== 'crowded') ctx.addIssue({ code: 'custom', path: ['PROVIDER_MEMBER_ACCOUNT'], message: 'must be crowded when PROVIDER_FUNDING=crowded (the payer\'s contact lives there)' });
    const hmac = (c['CROWDED_FUNDING_HMAC_KEY'] as Secret | undefined)?.reveal();
    if (hmac !== undefined && [c['CROWDED_MEMBER_HMAC_KEY'], c.PII_DATA_KEY, c.PII_INDEX_KEY].some((o) => (o as Secret | undefined)?.reveal() === hmac)) {
      ctx.addIssue({ code: 'custom', path: ['CROWDED_FUNDING_HMAC_KEY'], message: 'must differ from CROWDED_MEMBER_HMAC_KEY, PII_DATA_KEY and PII_INDEX_KEY' });
    }
    const own = (c['CROWDED_REDIRECT_HOSTS'] ?? []) as readonly string[];
    if (((c['CROWDED_EMBED_HOSTS'] ?? []) as readonly string[]).some((h) => own.includes(h))) ctx.addIssue({ code: 'custom', path: ['CROWDED_EMBED_HOSTS'], message: 'must name none of CROWDED_REDIRECT_HOSTS (a framed page of ours would not be sandboxed)' });
    const back = c['PAYMENT_RETURN_ORIGIN'] as string | undefined;
    if (back !== undefined && c['CROWDED_REDIRECT_HOSTS'] !== undefined && !(URL.canParse(back) && own.includes(new URL(back).host))) ctx.addIssue({ code: 'custom', path: ['PAYMENT_RETURN_ORIGIN'], message: 'must be on a host of CROWDED_REDIRECT_HOSTS' });
  } else {
    for (const k of [...FUNDING_ONLY_KEYS, 'CROWDED_EMBED_HOSTS', 'PAYMENT_RETURN_ORIGIN']) if (c[k] !== undefined) ctx.addIssue({ code: 'custom', path: [k], message: 'must not be set unless PROVIDER_FUNDING=crowded' });
  }
  // auth.social.enabled is both or neither (REQ-AUTH-004). The issue sits on a key that IS present, because loadConfig reports an absent
  // key by name only and drops its message.
  const apple = PROVIDER_PORTS['federated-idp'].adapters.oidc.filter((k) => k.startsWith('APPLE_'));
  const google = PROVIDER_PORTS['federated-idp'].adapters.oidc.filter((k) => k.startsWith('GOOGLE_'));
  const appleHas = apple.filter((k) => c[k] !== undefined);
  const googleHas = google.filter((k) => c[k] !== undefined);
  if ((appleHas.length > 0) !== (googleHas.length > 0)) {
    const present = appleHas.length > 0 ? appleHas : googleHas;
    ctx.addIssue({ code: 'custom', path: [present[0]!], message: `Sign in with Apple and Google are offered together or not at all (auth.social.enabled): the ${appleHas.length > 0 ? 'GOOGLE_*' : 'APPLE_*'} keys are missing` });
  }
  // The passkey leg (T-1212). Issues sit on a key that IS present: loadConfig reports an absent key by name only.
  const passkey = c[AUTH_PASSKEY_PORT.env];
  const rpId = c['AUTH_RP_ID'] as string | undefined;
  const origins = c['AUTH_ORIGINS'] as string | undefined;
  const appEnv = c['APP_ENV'] as string | undefined;
  if (passkey !== 'webauthn') {
    for (const k of AUTH_PASSKEY_PORT.adapters.webauthn) if (c[k] !== undefined) ctx.addIssue({ code: 'custom', path: [k], message: `must not be set while ${AUTH_PASSKEY_PORT.env} is sim` });
  } else {
    for (const k of AUTH_PASSKEY_PORT.adapters.webauthn) if (c[k] === undefined) ctx.addIssue({ code: 'custom', path: [k], message: `required when ${AUTH_PASSKEY_PORT.env}=webauthn` });
    if (rpId !== undefined) {
      const required = appEnv === 'staging' || appEnv === 'prod' ? AUTH_RP_IDS[appEnv] : undefined;
      if (required !== undefined && rpId !== required) {
        ctx.addIssue({ code: 'custom', path: ['AUTH_RP_ID'], message: `must be exactly ${required} in ${String(appEnv)}` });
      } else if (required === undefined && (Object.values(AUTH_RP_IDS) as string[]).includes(rpId)) {
        ctx.addIssue({ code: 'custom', path: ['AUTH_RP_ID'], message: `is a deployed rpId (${AUTH_RP_IDS.staging} is staging's, ${AUTH_RP_IDS.prod} is prod's) and is refused in ${String(appEnv)}` });
      }
    }
    if (origins !== undefined) {
      // A wrong rpId is reported above; the host rules then have nothing sound to compare with.
      const sound = rpId !== undefined && (appEnv === 'staging' || appEnv === 'prod' ? rpId === AUTH_RP_IDS[appEnv] : !(Object.values(AUTH_RP_IDS) as string[]).includes(rpId));
      for (const message of authOriginProblems(origins, sound ? rpId : undefined, appEnv)) ctx.addIssue({ code: 'custom', path: ['AUTH_ORIGINS'], message });
    }
  }
  // The staff passkey binding (T-1506), the same shape of rules. Issues sit on a key that IS present.
  const staffPasskey = c['STAFF_AUTH_PASSKEY'];
  const staffRpId = c['STAFF_AUTH_RP_ID'] as string | undefined;
  const staffOrigin = c['STAFF_AUTH_ORIGIN'] as string | undefined;
  const staffKeys = ['STAFF_AUTH_RP_ID', 'STAFF_AUTH_ORIGIN'] as const;
  if (staffPasskey !== 'webauthn') {
    for (const k of staffKeys) if (c[k] !== undefined) ctx.addIssue({ code: 'custom', path: [k], message: 'must not be set while STAFF_AUTH_PASSKEY is sim' });
  } else {
    for (const k of staffKeys) if (c[k] === undefined) ctx.addIssue({ code: 'custom', path: [k], message: 'required when STAFF_AUTH_PASSKEY=webauthn' });
    const deployed = Object.values(STAFF_AUTH_RP_IDS) as string[];
    const staffRequired = appEnv === 'staging' || appEnv === 'prod' ? STAFF_AUTH_RP_IDS[appEnv] : undefined;
    if (staffRpId !== undefined) {
      if (staffRequired !== undefined && staffRpId !== staffRequired) {
        ctx.addIssue({ code: 'custom', path: ['STAFF_AUTH_RP_ID'], message: `must be exactly ${staffRequired} in ${String(appEnv)}` });
      } else if (staffRequired === undefined && deployed.includes(staffRpId)) {
        ctx.addIssue({ code: 'custom', path: ['STAFF_AUTH_RP_ID'], message: `is a deployed staff rpId (${STAFF_AUTH_RP_IDS.staging} is staging's, ${STAFF_AUTH_RP_IDS.prod} is prod's) and is refused in ${String(appEnv)}` });
      }
    }
    if (staffOrigin !== undefined) {
      const sound = staffRpId !== undefined && (staffRequired !== undefined ? staffRpId === staffRequired : !deployed.includes(staffRpId));
      for (const message of staffAuthOriginProblems(staffOrigin, sound ? staffRpId : undefined)) ctx.addIssue({ code: 'custom', path: ['STAFF_AUTH_ORIGIN'], message });
    }
  }
  if (c.PII_DATA_KEY.reveal() === c.PII_INDEX_KEY.reveal()) {
    ctx.addIssue({ code: 'custom', path: ['PII_INDEX_KEY'], message: 'must differ from PII_DATA_KEY' });
  }
  if (c.DOCUMENT_KEK !== undefined) {
    const kek = c.DOCUMENT_KEK.reveal();
    if (kek === c.PII_DATA_KEY.reveal() || kek === c.PII_INDEX_KEY.reveal()) {
      ctx.addIssue({ code: 'custom', path: ['DOCUMENT_KEK'], message: 'must differ from PII_DATA_KEY and PII_INDEX_KEY' });
    }
  }
};

/** The flag that needs DOCUMENT_KEK (T-1216). */
export const QUALIFICATION_EVIDENCE_FLAG = 'phase1.qualificationEvidence';

/**
 * Boot rule (T-1216): while `phase1.qualificationEvidence` is on for this environment, DOCUMENT_KEK must be set. There is no fallback: sealing
 * evidence under a PII key, or under nothing, would be worse than not starting. Names the key, never a value.
 */
export function assertDocumentKek(config: { DOCUMENT_KEK?: Secret | undefined }, evidenceFlagOn: boolean): void {
  if (evidenceFlagOn && config.DOCUMENT_KEK === undefined) throw new Error(`Refusing to start: ${QUALIFICATION_EVIDENCE_FLAG} is on but DOCUMENT_KEK is not set`);
}

/**
 * Whether Sign in with Apple or Google can be used at all (T-1915): every value of the `oidc` set, or the simulator in `development`
 * and `test`. Everything a person can reach asks this beside `auth.social.enabled`.
 */
export function socialConfigured(config: Pick<ApiConfig, 'APP_ENV' | 'PROVIDER_FEDERATED_IDP' | (typeof PROVIDER_PORTS)['federated-idp']['adapters']['oidc'][number]>): boolean {
  if (config.PROVIDER_FEDERATED_IDP === 'oidc') return PROVIDER_PORTS['federated-idp'].adapters.oidc.every((k) => config[k] !== undefined);
  return config.APP_ENV === 'development' || config.APP_ENV === 'test';
}

export const apiConfigSchema = defineConfig({
  ...shared,
  PORT: z.coerce.number().int().min(1).max(65535),
  /**
   * What this API process serves (T-0063). `api` serves every route; `jit` serves only the card authorisation route and the status,
   * so the authorisation host exposes nothing else. Terraform passes `jit` to the authorisation services and `api` to the rest.
   */
  SERVICE_ROLE: z.enum(['api', 'jit']).default('api'),
  /**
   * The release tag of the image this process runs (T-0095): Terraform passes `var.image_tag`, the `sha-<12 hex>` release.yml pushes.
   * `GET /v1/status` answers it in `x-zuz-version`, so a deploy's smoke check can prove the new image is the one serving. Unset: no header.
   */
  IMAGE_TAG: z
    .string()
    .regex(/^sha-[0-9a-f]{12}$/, 'must be a release tag: sha- and 12 lowercase hex characters')
    .optional(),
  /** T-2257: outside production, the one institution whose US account is an existing account at the bank. Unset or empty: none. Refused in production or with a live binding (`load`). */
  US_BANKING_SANDBOX_LINK: usBankingSandboxLink.optional(),
}).superRefine(processRules);

/** `INSTITUTION_MARKETS`: a comma list of distinct markets. */
const institutionMarkets = z
  .string()
  .transform((raw) => raw.split(',').map((m) => m.trim()))
  .pipe(z.array(z.string()).refine((ms): ms is Market[] => ms.every((m) => m === 'IL' || m === 'US') && new Set(ms).size === ms.length, { message: 'must be a comma list of IL and US, each at most once', abort: true }));

export const workerConfigSchema = defineConfig({
  ...shared,
  /**
   * The markets whose institutions this worker covers (T-2298): the jobs that choose institutions by `org.institution.market` read each of them. Set only
   * where one market's services are built, so that no institution is covered by two workers. It holds MARKET; unset, it is MARKET alone (`loadWorkerConfig`).
   */
  INSTITUTION_MARKETS: institutionMarkets.optional(),
})
  .superRefine(processRules)
  .superRefine((cfg, ctx) => {
    if (cfg.INSTITUTION_MARKETS && !cfg.INSTITUTION_MARKETS.includes(cfg.MARKET)) ctx.addIssue({ code: 'custom', path: ['INSTITUTION_MARKETS'], message: 'must contain MARKET' });
  });

export type ApiConfig = Config<typeof apiConfigSchema>;
export type WorkerConfig = Config<typeof workerConfigSchema> & { INSTITUTION_MARKETS: readonly Market[] };

/**
 * The credentials the raw env leaves out while a set is in play (the port chose the adapter, or any key of the set is present).
 * zod skips an object-level refinement once any field has failed, so `processRules` alone would hide a half-set credential
 * behind, say, a bad MARKET; this runs on the raw env instead.
 */
const missingProviderKeys = (env: Record<string, string | undefined>): string[] => {
  const set = (k: string) => env[k] !== undefined && env[k] !== '';
  const missing: string[] = [];
  for (const port of Object.values(PROVIDER_PORTS)) {
    for (const [adapter, keys] of Object.entries(port.adapters)) {
      if (env[port.env] === adapter || (keys as readonly string[]).some(set)) missing.push(...(keys as readonly string[]).filter((k) => !set(k)));
    }
  }
  if (env[EVENTS_PORT.env] === 'in-house') missing.push(...EVENTS_IN_HOUSE_KEYS.filter((k) => !set(k)));
  if (env['PROVIDER_MEMBER_ACCOUNT'] === 'crowded') missing.push(...MEMBER_ACCOUNT_KEYS.filter((k) => !set(k) && !missing.includes(k)));
  if (env['PROVIDER_FUNDING'] === 'crowded' || FUNDING_ONLY_KEYS.some(set)) missing.push(...FUNDING_CROWDED_KEYS.filter((k) => !set(k) && !missing.includes(k)));
  if (env[AUTH_PASSKEY_PORT.env] === 'webauthn') missing.push(...AUTH_PASSKEY_PORT.adapters.webauthn.filter((k) => !set(k)));
  if (env['STAFF_AUTH_PASSKEY'] === 'webauthn') missing.push(...['STAFF_AUTH_RP_ID', 'STAFF_AUTH_ORIGIN'].filter((k) => !set(k)));
  return missing;
};

/** The test settings of a sandbox: per-diem test enrolments (T-1902) and the existing US account of one institution (T-2257). */
const SANDBOX_ONLY_KEYS = ['PERDIEM_TEST_ENROLMENTS', 'US_BANKING_SANDBOX_LINK'] as const;

/**
 * Production and a live bank binding take none of `SANDBOX_ONLY_KEYS`. Read from the raw env, because `loadConfig` drops an empty string and
 * a key is refused even when present and empty.
 */
const sandboxOnlyProblems = (env: Record<string, string | undefined>): string[] =>
  SANDBOX_ONLY_KEYS.filter((k) => env[k] !== undefined).flatMap((k) => [
    ...(env['APP_ENV'] === 'prod' ? [`${k}: must not be set when APP_ENV=prod`] : []),
    ...(env['CROWDED_BINDING'] === 'live' ? [`${k}: must not be set when CROWDED_BINDING=live`] : []),
  ]);

/** `loadConfig`, plus the raw-env checks (provider credential sets, sandbox-only keys) reported alongside any other problem rather than behind it. */
const load = <S extends Parameters<typeof loadConfig>[0]>(schema: S, env: Record<string, string | undefined>): Config<S> => {
  const refused = sandboxOnlyProblems(env);
  let config: Config<S>;
  try {
    config = loadConfig(schema, env);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    const extra = missingProviderKeys(env).filter((k) => !e.missing.includes(k));
    if (extra.length === 0 && refused.length === 0) throw e;
    throw new ConfigError([...e.missing, ...extra], [...e.invalid, ...refused]);
  }
  if (refused.length > 0) throw new ConfigError([], refused);
  return config;
};

export const loadApiConfig = (env: Record<string, string | undefined>): ApiConfig => load(apiConfigSchema, env);
export const loadWorkerConfig = (env: Record<string, string | undefined>): WorkerConfig => {
  const config = load(workerConfigSchema, env);
  return { ...config, INSTITUTION_MARKETS: config.INSTITUTION_MARKETS ?? [config.MARKET] };
};

/**
 * The flags each port's vendor backs (T-0043). In prod a port may stay on its simulator only while every flag here is off, in
 * `config/flags.json` and in the flag store; the process refuses to start, and a flip is refused, otherwise. Ports with no row
 * (auth, notify, kyb detail) gate nothing a member can turn on by a flag.
 */
export const PORT_FLAGS: Readonly<Record<string, readonly string[]>> = {
  billing: ['billing.stripe', 'billing.applePay', 'billing.googlePay'],
  funding: ['funding.ach', 'funding.rtp', 'wallet.enabled'],
  bank: ['institutions.bankFeed'],
  'institution-banking': ['institutions.usBanking', 'institutions.usBankingRecon', 'institutions.deposits', 'institutions.money', 'institutions.perDiemFunding'],
  'card-issuing': ['card.virtual', 'card.physical', 'card.agentic', 'card.paymentPasskey'],
  'wallet-provisioning': ['card.pushProvisioning', 'card.webPushProvisioning'],
  kyc: ['kyc.mdl'],
  kyb: ['institutions.kyb.checks'],
  fx: ['fx.enabled', 'fx.secondProvider'],
  payout: ['payouts.nium'],
  esim: ['esim.airalo', 'esim.holafly'],
  insurance: ['insurance.coverGenius'],
  concierge: ['concierge.partner'],
  pass: ['wallet.pass'],
  'il-payinit': ['il.payinit'],
  'document-store': ['phase1.qualificationEvidence'],
  'org-idp': ['auth.orgSso'],
  'federated-idp': ['auth.social.enabled'],
  events: ['webhooks.outbound'],
};

export interface SimulatorFlagViolation {
  port: string;
  flag: string;
}

/** Every (port, flag) pair where the port runs on a simulator (`modeOf` answers `sim`) and the flag is on. */
export function simulatorFlagViolations(modeOf: (port: string) => string | undefined, isOn: (flag: string) => boolean): SimulatorFlagViolation[] {
  const out: SimulatorFlagViolation[] = [];
  for (const [port, flags] of Object.entries(PORT_FLAGS)) {
    if (modeOf(port) !== 'sim') continue;
    for (const flag of flags) if (isOn(flag)) out.push({ port, flag });
  }
  return out;
}

/** Throws one error naming each port and flag. Never quotes a value. */
export function assertNoLiveFlagOnSimulator(violations: readonly SimulatorFlagViolation[]): void {
  if (violations.length === 0) return;
  throw new Error(`Production refuses to start: ${violations.map((v) => `port ${v.port} is a simulator but flag ${v.flag} is on`).join('; ')}`);
}

/**
 * T-1176: `auth` has no flag, so the flag check above never sees it, and its simulator accepts one fixed code for every phone
 * number. In production the `auth` port must not be a simulator. Names the market; never quotes a value.
 * T-1213: the hybrid (simulated OTP leg, WebAuthn passkey leg) is bound with mode `sim` and is refused the same way: the port's mode
 * is what is read, never a leg's.
 */
export function assertAuthNotSimulated(modeOf: (port: string) => string | undefined, market: string): void {
  if (modeOf('auth') !== 'sim') return;
  throw new Error(`Production refuses to start: port auth (${market}) is a simulator (or its OTP leg is simulated), which accepts one fixed one-time code for every phone number; bind a real auth adapter first`);
}

/** What the adapter and the app each get, built together from the one record. */
export interface OrgSso {
  /** The WorkOS adapter's `orgs`. */
  adapterOrgs: OrgSsoDirectories;
  /** `AppOptions.orgIdp`: the webhook and the drift sweep read this. */
  orgIdp: { orgs: Readonly<Record<string, { directoryId?: string | undefined; scimBearer: string }>>; staffAlertEmail?: string };
}

/** The ONE function that turns the config into both shapes (T-1118). `undefined` when nothing is configured: the feature stays inert, exactly as before. */
export function buildOrgSso(config: { ORG_SSO_DIRECTORIES?: Secret | undefined; STAFF_ALERT_EMAIL?: string | undefined }): OrgSso | undefined {
  const raw = config.ORG_SSO_DIRECTORIES?.reveal();
  const email = config.STAFF_ALERT_EMAIL;
  if (raw === undefined && email === undefined) return undefined;
  const parsed = raw === undefined ? { value: {} as OrgSsoDirectories, problems: [] as [] } : parseOrgSsoDirectories(raw);
  if (!parsed.value) throw new Error(`ORG_SSO_DIRECTORIES: ${parsed.problems.join('; ')}`);
  const adapter: [string, OrgSsoRecord][] = [];
  const app: [string, { directoryId?: string | undefined; scimBearer: string }][] = [];
  for (const [id, r] of Object.entries(parsed.value)) {
    adapter.push([id, { ...r }]);
    app.push([id, { scimBearer: r.scimBearer, ...(r.directoryId ? { directoryId: r.directoryId } : {}) }]);
  }
  return { adapterOrgs: Object.fromEntries(adapter), orgIdp: { orgs: Object.fromEntries(app), ...(email ? { staffAlertEmail: email } : {}) } };
}

/**
 * Boot-time agreement (T-1118): the adapter's `orgs` and the app's `orgIdp.orgs` must hold the same institutions with the same directory id and
 * bearer, or the process refuses to boot. Messages name the institution and the field, never a value. An adapter that is not WorkOS (the
 * simulator) holds none, so a configured record with no WorkOS adapter is a divergence too.
 */
export function assertOrgSsoAgreement(
  adapterOrgs: Readonly<Record<string, { directoryId?: string | undefined; scimBearer: string }>> | undefined,
  appOrgs: Readonly<Record<string, { directoryId?: string | undefined; scimBearer: string }>> | undefined,
): void {
  const a = adapterOrgs ?? {};
  const b = appOrgs ?? {};
  const problems: string[] = [];
  for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[id];
    const y = b[id];
    if (!x || !y) problems.push(`institution ${id} is ${x ? 'in the WorkOS adapter but not in orgIdp.orgs' : 'in orgIdp.orgs but not in the WorkOS adapter (is PROVIDER_ORG_IDP=workos?)'}`);
    else {
      if (x.directoryId !== y.directoryId) problems.push(`institution ${id}: directoryId differs between the adapter and orgIdp.orgs`);
      if (x.scimBearer !== y.scimBearer) problems.push(`institution ${id}: scimBearer differs between the adapter and orgIdp.orgs`);
    }
  }
  if (problems.length > 0) throw new Error(`org SSO configuration disagrees, refusing to boot: ${problems.join('; ')}`);
}

/** The both-mains entry (T-1118): builds the record once, gives the adapter override its `orgs`, checks the two agree, and returns the app's `orgIdp`. */
export function wireOrgSso<O extends { orgIdp?: { orgs?: Readonly<Record<string, OrgSsoRecord>> | undefined } | undefined }>(
  config: { ORG_SSO_DIRECTORIES?: Secret | undefined; STAFF_ALERT_EMAIL?: string | undefined },
  overrides: O,
): { overrides: O; orgIdp?: OrgSso['orgIdp'] } {
  const sso = buildOrgSso(config);
  if (!sso) return { overrides };
  const wired = overrides.orgIdp ? { ...overrides, orgIdp: { ...overrides.orgIdp, orgs: sso.adapterOrgs } } : overrides;
  assertOrgSsoAgreement(wired.orgIdp?.orgs, sso.orgIdp.orgs);
  return { overrides: wired, orgIdp: sso.orgIdp };
}
