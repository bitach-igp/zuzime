import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_LINK_PATHS } from '../../mobile/src/deep-links.ts';
import { GET, generateStaticParams } from '../app/.well-known/[file]/route.ts';
import { APP_IDS, appIdProblems, type AppIds } from './app-ids.ts';
import { JOIN_APP_URL, loadBuildConfig, SiteConfigError, SUPPORT_EMAIL } from './site-config.ts';
import { apkKeyHash, renderAppleAppSiteAssociation, renderAssetLinks } from './well-known.ts';

// Fixture values for the format checks only; they are not the app's ids (T-0058 owns those).
const FINGERPRINT = Array.from({ length: 32 }, (_, i) => i.toString(16).toUpperCase().padStart(2, '0')).join(':');
const REAL_LOOKING: AppIds = { iosBundleId: 'test.fixture.club', appleTeamId: 'ABCDE12345', androidPackage: 'test.fixture.club', androidCertSha256: [FINGERPRINT] };
// The upload-key certificate of the EAS default keystore (T-1903): public, it is what assetlinks.json publishes.
const UPLOAD_CERT = 'E9:59:74:26:D4:0C:E3:98:66:6C:63:63:00:9D:95:61:A2:4C:9A:01:8D:8C:9F:15:D2:7B:C6:27:EC:3D:77:D8';
const GOOD = { WEB_ENV: 'production', LEGAL_API_URL: 'https://api.example.test/v1' };

describe('the domain-association files come from the one ids module (T-0048)', () => {
  it('apple-app-site-association round-trips as JSON and names the ids for webcredentials and applinks', () => {
    const parsed = JSON.parse(JSON.stringify(renderAppleAppSiteAssociation(APP_IDS))) as {
      webcredentials: { apps: string[] };
      applinks: { details: { appIDs: string[] }[] };
    };
    const appId = `${APP_IDS.appleTeamId}.${APP_IDS.iosBundleId}`;
    expect(parsed.webcredentials.apps).toEqual([appId]);
    expect(parsed.applinks.details[0]?.appIDs).toEqual([appId]);
  });

  it('claims exactly the deep-link paths, with no catch-all and no excludes (T-1270)', () => {
    const parsed = JSON.parse(JSON.stringify(renderAppleAppSiteAssociation(REAL_LOOKING))) as {
      applinks: { details: { appIDs: string[]; components: Record<string, unknown>[] }[] };
    };
    expect(parsed.applinks.details[0]?.appIDs).toEqual(['ABCDE12345.test.fixture.club']);
    expect(parsed.applinks.details[0]?.components).toEqual([{ '/': '/r' }, { '/': '/r/*' }, { '/': '/invite' }, { '/': '/join' }, { '/': '/link' }, { '/': '/connect/*' }, { '/': '/auth/social' }]);
    // The same paths as the app claims, in the same order (T-2128).
    expect(parsed.applinks.details[0]?.components).toEqual(APP_LINK_PATHS.map((e) => ({ '/': e.kind === 'prefix' ? `${e.path}*` : e.path })));
  });

  it('assetlinks.json grants links and credentials to the Android package and fingerprint', () => {
    const parsed = JSON.parse(JSON.stringify(renderAssetLinks(APP_IDS))) as {
      relation: string[];
      target: { namespace: string; package_name: string; sha256_cert_fingerprints: string[] };
    }[];
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.relation).toEqual(['delegate_permission/common.handle_all_urls', 'delegate_permission/common.get_login_creds']);
    expect(parsed[0]?.target).toEqual({ namespace: 'android_app', package_name: APP_IDS.androidPackage, sha256_cert_fingerprints: [...APP_IDS.androidCertSha256] });
  });

  it('only the Apple team id is still a placeholder: the Android fingerprint is the upload key certificate (T-1903)', () => {
    expect(APP_IDS.iosBundleId).toBe('com.zuzime.app');
    expect(APP_IDS.androidPackage).toBe('com.zuzime.app');
    expect(APP_IDS.androidCertSha256).toEqual([UPLOAD_CERT]);
    expect(APP_IDS.appleTeamId).toContain('PLACEHOLDER');
    expect(appIdProblems(APP_IDS)).toEqual(['appleTeamId']);
    expect(appIdProblems(REAL_LOOKING)).toEqual([]);
  });

  it('derives the android:apk-key-hash value of auth_android_apk_key_hashes from the same certificate (T-1903)', () => {
    expect(apkKeyHash(APP_IDS.androidCertSha256[0] ?? '')).toBe('6Vl0JtQM45hmbGNjAJ2VYaJMmgGNjJ8V0nvGJ-w9d9g');
    expect(() => apkKeyHash('AB:CD')).toThrow(/SHA-256/);
    expect(() => apkKeyHash('PLACEHOLDER_T0058_ANDROID_CERT_SHA256')).toThrow(/SHA-256/);
  });

  it('flags a malformed team id or fingerprint, not only a placeholder', () => {
    expect(appIdProblems({ ...REAL_LOOKING, appleTeamId: 'abc' })).toEqual(['appleTeamId']);
    expect(appIdProblems({ ...REAL_LOOKING, androidCertSha256: ['AB:CD'] })).toEqual(['androidCertSha256']);
    expect(appIdProblems({ ...REAL_LOOKING, androidCertSha256: [] })).toEqual(['androidCertSha256']);
    expect(appIdProblems({ ...REAL_LOOKING, iosBundleId: 'nodots' })).toEqual(['iosBundleId']);
  });
});

describe('build configuration (T-0048)', () => {
  const ok = { appIds: REAL_LOOKING, supportEmail: 'help@example.test' };

  it('a local build passes with a placeholder in place, and the support address is the company mailbox (T-2274)', () => {
    expect(loadBuildConfig({ WEB_ENV: 'local', LEGAL_API_URL: 'http://127.0.0.1:1/v1' }).webEnv).toBe('local');
    expect(SUPPORT_EMAIL).toBe('support@zuzime.com');
  });

  it('a production build refuses the placeholders, naming the keys and no values', () => {
    const run = () => loadBuildConfig(GOOD);
    expect(run).toThrow(SiteConfigError);
    try {
      run();
    } catch (e) {
      const text = (e as SiteConfigError).problems.join('\n');
      expect(text).toContain('appleTeamId');
      for (const field of ['iosBundleId', 'androidPackage', 'androidCertSha256']) expect(text).not.toContain(field);
      expect(text).not.toContain('SUPPORT_EMAIL');
      expect(text).not.toContain('JOIN_APP_URL');
      expect(text).not.toContain('T0058_APPLE_TEAM_ID');
    }
  });

  it('the join link of the request-link page (T-1109) is the company site until a store page exists (T-2274), and a placeholder is refused', () => {
    expect(JOIN_APP_URL).toBe('https://zuzime.com/');
    const env = { WEB_ENV: 'staging', LEGAL_API_URL: 'https://x.test/v1' };
    expect(() => loadBuildConfig(env, { ...ok, joinUrl: 'https://PLACEHOLDER-link.invalid/' })).toThrow(/JOIN_APP_URL/);
    expect(() => loadBuildConfig(env, { ...ok, joinUrl: 'http://store.example.test/app' })).toThrow(/JOIN_APP_URL/);
    expect(loadBuildConfig(env, { ...ok, joinUrl: 'https://store.example.test/app' }).webEnv).toBe('staging');
  });

  it('staging needs real ids too', () => {
    expect(() => loadBuildConfig({ ...GOOD, WEB_ENV: 'staging' })).toThrow(/app id appleTeamId/);
    expect(loadBuildConfig({ ...GOOD, WEB_ENV: 'staging' }, ok).stripeApplePayFile).toBeUndefined();
  });

  it('production does not require the Stripe domain file (T-1166), but a value that is set must be a real one', () => {
    expect(loadBuildConfig(GOOD, ok).stripeApplePayFile).toBeUndefined();
    expect(loadBuildConfig({ ...GOOD, STRIPE_APPLE_PAY_DOMAIN_FILE: '   ' }, ok).stripeApplePayFile).toBeUndefined();
    expect(() => loadBuildConfig({ ...GOOD, STRIPE_APPLE_PAY_DOMAIN_FILE: '/nonexistent/file' }, ok)).toThrow(/cannot be read/);
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'zuz-web-')), 'blob');
    writeFileSync(file, 'opaque-domain-association-blob');
    expect(loadBuildConfig({ ...GOOD, STRIPE_APPLE_PAY_DOMAIN_FILE: file }, ok).stripeApplePayFile).toBe('opaque-domain-association-blob');
    writeFileSync(file, '  \n');
    expect(() => loadBuildConfig({ ...GOOD, STRIPE_APPLE_PAY_DOMAIN_FILE: file }, ok)).toThrow(/empty file/);
  });

  describe('the route publishes the Stripe file only when one was given (T-1166)', () => {
    afterEach(() => vi.unstubAllEnvs());
    const files = () => generateStaticParams().map((p) => p.file);
    const stub = (extra: Record<string, string> = {}) => {
      for (const [k, v] of Object.entries({ WEB_ENV: 'local', LEGAL_API_URL: 'http://127.0.0.1:1/v1', STRIPE_APPLE_PAY_DOMAIN_FILE: '', ...extra })) vi.stubEnv(k, v);
    };

    it('without the file the two association files are generated, the Stripe one is not, and asking for it is a 404', async () => {
      stub();
      expect(files()).toEqual(['apple-app-site-association', 'assetlinks.json']);
      const res = await GET(new Request('http://x.test/'), { params: Promise.resolve({ file: 'apple-developer-merchantid-domain-association' }) });
      expect(res.status).toBe(404);
    });

    it('with the file it is generated and served byte for byte', async () => {
      const file = path.join(mkdtempSync(path.join(tmpdir(), 'zuz-web-')), 'blob');
      writeFileSync(file, 'opaque-domain-association-blob\n');
      stub({ STRIPE_APPLE_PAY_DOMAIN_FILE: file });
      expect(files()).toEqual(['apple-app-site-association', 'assetlinks.json', 'apple-developer-merchantid-domain-association']);
      const res = await GET(new Request('http://x.test/'), { params: Promise.resolve({ file: 'apple-developer-merchantid-domain-association' }) });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('opaque-domain-association-blob\n');
    });
  });

  it('a missing or odd environment crashes, and so does a missing or insecure API URL', () => {
    expect(() => loadBuildConfig({ LEGAL_API_URL: 'https://x.test' })).toThrow(/WEB_ENV/);
    expect(() => loadBuildConfig({ WEB_ENV: 'prod', LEGAL_API_URL: 'https://x.test' })).toThrow(/WEB_ENV/);
    expect(() => loadBuildConfig({ WEB_ENV: 'local' })).toThrow(/LEGAL_API_URL is required/);
    expect(() => loadBuildConfig({ WEB_ENV: 'local', LEGAL_API_URL: 'not a url' })).toThrow(/not a URL/);
    expect(() => loadBuildConfig({ WEB_ENV: 'staging', LEGAL_API_URL: 'http://api.example.test/v1' }, ok)).toThrow(/must be https/);
    expect(() => loadBuildConfig({ WEB_ENV: 'staging', LEGAL_API_URL: 'https://localhost/v1' }, ok)).toThrow(/loopback/);
  });

  it('refuses a malformed support address', () => {
    expect(() => loadBuildConfig({ WEB_ENV: 'staging', LEGAL_API_URL: 'https://x.test/v1' }, { ...ok, supportEmail: 'not-an-address' })).toThrow(/SUPPORT_EMAIL/);
    expect(() => loadBuildConfig({ WEB_ENV: 'staging', LEGAL_API_URL: 'https://x.test/v1' }, { ...ok, supportEmail: 'support@PLACEHOLDER.invalid' })).toThrow(/SUPPORT_EMAIL/);
  });
});
