// The domain-association files, rendered from the one ids module (T-0048). Pure: the build's route handler and the tests call these.
import type { AppIds } from './app-ids.ts';

/**
 * `/.well-known/apple-app-site-association`: `webcredentials` lets the app use passkeys for this domain (the WebAuthn relying party),
 * `applinks` lets it open links on the domain. The components are exactly the deep-link paths (`APP_LINK_PATHS` in the mobile app,
 * T-1270), the same as the Android intent filter; every other path, marketing and legal pages included, opens in the browser.
 * Components match the path only, so a query or fragment does not change the match.
 */
export function renderAppleAppSiteAssociation(ids: AppIds): unknown {
  const appId = `${ids.appleTeamId}.${ids.iosBundleId}`;
  return {
    applinks: {
      details: [
        {
          appIDs: [appId],
          components: [
            { '/': '/r' },
            { '/': '/r/*' },
            { '/': '/invite' },
            { '/': '/join' },
            { '/': '/link' },
            { '/': '/connect/*' },
            { '/': '/auth/social' },
          ],
        },
      ],
    },
    webcredentials: { apps: [appId] },
  };
}

/** `/.well-known/assetlinks.json`: the Android app may handle the domain's links and use its credentials (passkeys). */
export function renderAssetLinks(ids: AppIds): unknown {
  return [
    {
      relation: ['delegate_permission/common.handle_all_urls', 'delegate_permission/common.get_login_creds'],
      target: { namespace: 'android_app', package_name: ids.androidPackage, sha256_cert_fingerprints: [...ids.androidCertSha256] },
    },
  ];
}

/** The bytes of a published JSON association file: one serialisation for the site build and the association-only publish (T-1903). */
export function associationFileBody(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * A certificate's SHA-256 fingerprint as Android sends it in a passkey origin (`android:apk-key-hash:<this>`): base64url, no padding.
 * The staging Terraform variable `auth_android_apk_key_hashes` takes these values.
 */
export function apkKeyHash(fingerprint: string): string {
  if (!/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fingerprint)) throw new Error('not a SHA-256 certificate fingerprint');
  return Buffer.from(fingerprint.replaceAll(':', ''), 'hex').toString('base64url');
}
