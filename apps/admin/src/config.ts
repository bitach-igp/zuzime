// Admin configuration (T-0116, constitution art. 6): read once through Zod, crash when missing.
// Never `process.env.X ?? 'default'`; the ESLint rule in the root config bans it as well.
// There is no identity provider (T-1492, ADR-020): a stale key for one in the environment is never read, so it cannot stop a boot.
import { ConfigError, loadConfig } from '@zuz/domain';
import { z } from 'zod';

/** Keys optional in the schema but required when ADMIN_DATA=api; Terraform's contract test reads this list (T-0914). */
export const API_MODE_KEYS = ['ADMIN_API_URL_IL', 'ADMIN_API_SIGNING_KEY', 'ADMIN_API_SIGNING_KID'] as const;
/** Read in api mode but not required: without ADMIN_API_URL_US the console has no US market (T-1180). */
export const API_MODE_OPTIONAL_KEYS = ['ADMIN_API_URL_US'] as const;

/** The hosts a local console may answer on (`URL.hostname` keeps the brackets of an IPv6 literal). */
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

export const adminConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'preview', 'staging', 'production']),
  /** Drives the environment banner in the shell (staging vs prod). */
  ADMIN_ENVIRONMENT: z.enum(['local', 'preview', 'staging', 'production']),
  /** Public origin of this admin: the same-origin check of sign-out and the redirects after it (T-1491). */
  ADMIN_BASE_URL: z.string().url(),
  /** `api` talks to /admin/* (ADR-013); `memory` is the seeded store, allowed in local and preview only. */
  ADMIN_DATA: z.enum(['api', 'memory']),
  /** Each market's API, with its `/v1` prefix (T-0913). Club-wide data comes from IL; bindings from each configured market. IL is required; US is optional (T-1180). */
  ADMIN_API_URL_IL: z.string().url().optional(),
  ADMIN_API_URL_US: z.string().url().optional(),
  /** Private ES256 JWK (JSON) that signs 5-minute staff tokens; its public half is the API's staff JWKS. */
  ADMIN_API_SIGNING_KEY: z
    .string()
    .optional()
    .transform((raw, ctx): Record<string, unknown> | undefined => {
      if (raw === undefined) return undefined;
      try {
        const jwk = JSON.parse(raw) as Record<string, unknown>;
        if (jwk['kty'] !== 'EC' || jwk['crv'] !== 'P-256' || typeof jwk['d'] !== 'string') ctx.addIssue({ code: 'custom', message: 'must be a private P-256 JWK' });
        return jwk;
      } catch {
        ctx.addIssue({ code: 'custom', message: 'must be JSON' });
        return undefined;
      }
    }),
  ADMIN_API_SIGNING_KID: z.string().min(1).optional(),
  /** Local only (T-0923): the demo's shared clock, the simulator panel's `/health`, which staff tokens are signed at. */
  ADMIN_CLOCK_URL: z.string().url().optional(),
}).superRefine((c, ctx) => {
  // `local` drops the __Host- cookie prefix and Secure over http and enables persona passkeys, so it is for a console on this machine only (T-1628).
  if (c.ADMIN_ENVIRONMENT === 'local' && !LOCAL_HOSTS.has(new URL(c.ADMIN_BASE_URL).hostname)) ctx.addIssue({ code: 'custom', path: ['ADMIN_BASE_URL'], message: 'ADMIN_ENVIRONMENT=local needs a base URL on localhost, 127.0.0.1 or [::1]' });
  if (c.ADMIN_CLOCK_URL !== undefined && c.ADMIN_ENVIRONMENT !== 'local') ctx.addIssue({ code: 'custom', path: ['ADMIN_CLOCK_URL'], message: 'a shared clock is for ADMIN_ENVIRONMENT=local only' });
  if (c.ADMIN_DATA === 'memory' && c.ADMIN_ENVIRONMENT !== 'local' && c.ADMIN_ENVIRONMENT !== 'preview') ctx.addIssue({ code: 'custom', path: ['ADMIN_DATA'], message: 'memory data is allowed in local and preview only' });
  if (c.ADMIN_DATA === 'api') for (const k of API_MODE_KEYS) if (c[k] === undefined) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required when ADMIN_DATA=api` });
});

type ParsedAdminConfig = z.infer<typeof adminConfigSchema>;
/** After the refinement, `api` mode carries its three required settings (and the optional US URL). */
export type AdminConfig = (ParsedAdminConfig & { ADMIN_DATA: 'memory' }) | (ParsedAdminConfig & { ADMIN_DATA: 'api'; ADMIN_API_URL_IL: string; ADMIN_API_SIGNING_KEY: Record<string, unknown>; ADMIN_API_SIGNING_KID: string });

/** The keys this app reads. Listed explicitly so the edge bundle inlines them. */
export const readAdminEnv = (): Record<string, string | undefined> => ({
  NODE_ENV: process.env.NODE_ENV,
  ADMIN_ENVIRONMENT: process.env.ADMIN_ENVIRONMENT,
  ADMIN_BASE_URL: process.env.ADMIN_BASE_URL,
  ADMIN_DATA: process.env.ADMIN_DATA,
  ADMIN_API_URL_IL: process.env.ADMIN_API_URL_IL,
  ADMIN_API_URL_US: process.env.ADMIN_API_URL_US,
  ADMIN_API_SIGNING_KEY: process.env.ADMIN_API_SIGNING_KEY,
  ADMIN_API_SIGNING_KID: process.env.ADMIN_API_SIGNING_KID,
  ADMIN_CLOCK_URL: process.env.ADMIN_CLOCK_URL,
});

/** Parses an env record. Throws ConfigError (listing every missing key) rather than defaulting. */
export const parseAdminConfig = (env: Record<string, string | undefined>): AdminConfig => loadConfig(adminConfigSchema, env) as AdminConfig;

let cached: AdminConfig | undefined;

/** Read once per process. The first caller (the proxy at boot) crashes the app when config is missing. */
export function getConfig(): AdminConfig {
  if (!cached) cached = parseAdminConfig(readAdminEnv());
  return cached;
}

export { ConfigError };
