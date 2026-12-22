// The one place the native app's identity is written down (T-0048). The two domain-association files are rendered from this module
// (`src/well-known.ts`) and nothing else, and the build refuses a staging or production site that still holds a placeholder
// (`src/site-config.ts`).
//
// The bundle id and the Android package are the owner's, confirmed 2026-12-03 (D1) and set by T-0058; they equal apps/mobile/app.json
// (a test in apps/mobile/src/config.test.ts reads this file and checks it). The Android fingerprint (T-1903) is the UPLOAD key
// certificate of the EAS default keystore, a public value: it covers builds signed with that key. The Play App Signing key's certificate
// is a second entry, to be added when Google issues it (apps installed from Play are signed with that key). The Apple Team ID is STILL A
// PLACEHOLDER: only a person with the Apple Developer account can read it (docs/setup/mobile-release.md), and an invented one would make
// passkeys and universal links fail silently on a real device. A staging or production site build refuses it until it is real; only
// assetlinks.json can be published to staging before then (deploy-web, `associations_only`).
export const PLACEHOLDER = 'PLACEHOLDER';

export interface AppIds {
  /** iOS bundle identifier, reverse-DNS (`expo.ios.bundleIdentifier` in apps/mobile/app.json, T-0058). */
  iosBundleId: string;
  /** Apple Developer Team ID: ten upper-case letters and digits. */
  appleTeamId: string;
  /** Android application id (`expo.android.package`, T-0058). */
  androidPackage: string;
  /** SHA-256 fingerprint(s) of the signing certificate(s) (Play App Signing key, plus the upload key while testing): `AA:BB:...` x 32. */
  androidCertSha256: readonly string[];
}

export const APP_IDS: AppIds = {
  iosBundleId: 'com.zuzime.app',
  appleTeamId: 'PLACEHOLDER_T0058_APPLE_TEAM_ID',
  androidPackage: 'com.zuzime.app',
  androidCertSha256: ['E9:59:74:26:D4:0C:E3:98:66:6C:63:63:00:9D:95:61:A2:4C:9A:01:8D:8C:9F:15:D2:7B:C6:27:EC:3D:77:D8'],
};

const REVERSE_DNS = /^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z][A-Za-z0-9-]*)+$/;
const TEAM_ID = /^[A-Z0-9]{10}$/;
const SHA256_FINGERPRINT = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

/** What is wrong with the ids, by field name (never a value). Empty means they look real and may go on a staging or production site. */
export function appIdProblems(ids: AppIds): string[] {
  const out: string[] = [];
  const placeholder = (v: string) => v.includes(PLACEHOLDER);
  if (placeholder(ids.iosBundleId) || !REVERSE_DNS.test(ids.iosBundleId)) out.push('iosBundleId');
  if (placeholder(ids.appleTeamId) || !TEAM_ID.test(ids.appleTeamId)) out.push('appleTeamId');
  if (placeholder(ids.androidPackage) || !REVERSE_DNS.test(ids.androidPackage)) out.push('androidPackage');
  if (ids.androidCertSha256.length === 0 || ids.androidCertSha256.some((f) => placeholder(f) || !SHA256_FINGERPRINT.test(f))) out.push('androidCertSha256');
  return out;
}
