// Dynamic Expo config (T-1214). Expo reads app.json first and hands its `expo` object to this function as `config`; the function returns it
// unchanged except for one thing: a build whose EXPO_PUBLIC_APP_ENV is exactly `staging` (the `review` profile, eas.json) also claims
// `webcredentials:staging.zuzime.com`, and one that is exactly `preview` (the `preview` profile) also claims
// `webcredentials:app.zuzime.com` (T-1253, owner decision 2026-12-13), so iOS lets each create passkeys for its own relying party.
// Every other build (prod, development, none, any near miss) gets app.json's two zuzime.com entries and never claims either extra
// rpId. No `applinks:app.zuzime.com`: links stay on zuzime.com. EAS evaluates a profile's `env` before it evaluates this file, so the
// value is the build's own.

/** The part of the Expo config this file touches; everything else passes through as given. */
interface ExpoConfigLike {
  ios?: { associatedDomains?: string[] } & Record<string, unknown>;
  [key: string]: unknown;
}

/** The staging relying party's associated domain: the same host as `AUTH_RP_IDS.staging` in apps/api/src/config.ts (a test compares them). */
export const STAGING_WEBCREDENTIALS = 'webcredentials:staging.zuzime.com';

/** The preview relying party's associated domain: the same host as `expectedRpId('preview')` in src/native-passkeys.ts (a test compares them). */
export const PREVIEW_WEBCREDENTIALS = 'webcredentials:app.zuzime.com';

/** `config` with the passkey domain of `staging` or `preview` added when `appEnv` is exactly that; a new object, the input is not changed. */
export function withAppEnv(config: ExpoConfigLike, appEnv: string | undefined): ExpoConfigLike {
  const extra = appEnv === 'staging' ? STAGING_WEBCREDENTIALS : appEnv === 'preview' ? PREVIEW_WEBCREDENTIALS : undefined;
  if (extra === undefined) return config;
  const domains = config.ios?.associatedDomains ?? [];
  if (domains.includes(extra)) return config;
  return { ...config, ios: { ...config.ios, associatedDomains: [...domains, extra] } };
}

export default ({ config }: { config: ExpoConfigLike }): ExpoConfigLike => withAppEnv(config, process.env['EXPO_PUBLIC_APP_ENV']);
