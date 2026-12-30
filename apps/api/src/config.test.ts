// T-0020: the API and worker configuration. Missing or bad values crash with every problem named;
// a secret never reaches an error message or a log line.
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { ConfigError, Secret } from '@zuz/domain';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { PORTS } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { absentTemplates, TEMPLATES_LEFT_OUT, assertAuthNotSimulated, assertDocumentKek, assertNoLiveFlagOnSimulator, assertOrgSsoAgreement, authPasskeyConfig, buildOrgSso, loadApiConfig, loadWorkerConfig, parseFxProviders, PORT_FLAGS, staffAuthPasskeyConfig, simulatorFlagViolations, wireOrgSso, socialConfigured } from './config.ts';
import type { SqlClient } from './db.ts';
import { createRegistry, overridesFromConfig } from './registry.ts';
import { loadRegistry } from './billing/capabilities.ts';
import { loadNoticeCopy, templatesFor } from './notify/copy.ts';

const SIGNING_JWK = '{"kty":"EC","crv":"P-256","x":"x","y":"y","d":"super-secret-d"}';
const DATA_KEY = randomBytes(32).toString('base64');
const env = {
  APP_ENV: 'preview',
  DATABASE_URL: 'postgres://club_app@db.internal:5432/club',
  PROVIDER_MODE_DEFAULT: 'sim',
  JWT_SIGNING_KEY: SIGNING_JWK,
  JWT_SIGNING_KID: 'k-2026-10',
  TOKEN_ISSUER: 'https://api.preview.zuzime.com',
  MARKET: 'IL',
  STAFF_JWKS: '{"keys":[{"kty":"EC","crv":"P-256","x":"x","y":"y","kid":"staff-1"}]}',
  PORT: '8080',
  PII_DATA_KEY: DATA_KEY,
  PII_INDEX_KEY: randomBytes(32).toString('base64'),
};

const thrown = (fn: () => unknown): ConfigError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ConfigError) return e;
    throw e;
  }
  throw new Error('expected a ConfigError');
};

describe('API and worker config (T-0020)', () => {
  it('loads a complete environment with the defaults filled in', () => {
    const c = loadApiConfig(env);
    expect(c).toMatchObject({ PORT: 8080, MARKET: 'IL', DATABASE_POOL_MAX: 10, PROVIDER_MODE_DEFAULT: 'sim' });
    expect(c.JWT_SIGNING_KEY).toBeInstanceOf(Secret);
    expect(c.JWT_SIGNING_KEY.reveal()).toBe(SIGNING_JWK);
    expect(c.STAFF_JWKS).toEqual([{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y', kid: 'staff-1' }]);
  });

  it('REQUEST_LINK_WEB_ORIGIN (T-1109) is optional and, when set, is exactly one https origin', () => {
    expect(loadApiConfig(env).REQUEST_LINK_WEB_ORIGIN).toBeUndefined();
    expect(loadApiConfig({ ...env, REQUEST_LINK_WEB_ORIGIN: 'https://app.example.com' }).REQUEST_LINK_WEB_ORIGIN).toBe('https://app.example.com');
    for (const bad of ['*', 'https://*.example.com', 'http://app.example.com', 'https://app.example.com/', 'https://app.example.com/x', 'https://u:p@app.example.com', 'app.example.com']) {
      expect(thrown(() => loadApiConfig({ ...env, REQUEST_LINK_WEB_ORIGIN: bad })).invalid.join(' '), bad).toContain('REQUEST_LINK_WEB_ORIGIN');
    }
  });

  it('CONSOLE_WEB_ORIGIN (T-1803) is optional and, when set, is exactly one https origin, for the API and the worker', () => {
    const { PORT: _port, ...workerEnv } = env;
    for (const [load, base] of [[loadApiConfig, env], [loadWorkerConfig, workerEnv]] as const) {
      expect(load(base).CONSOLE_WEB_ORIGIN).toBeUndefined();
      expect(load({ ...base, CONSOLE_WEB_ORIGIN: 'https://console.example.com' }).CONSOLE_WEB_ORIGIN).toBe('https://console.example.com');
      for (const bad of ['*', 'https://*.example.com', 'http://console.example.com', 'https://console.example.com/', 'https://console.example.com/x', 'https://console.example.com?x=1', 'https://u:p@console.example.com', 'console.example.com']) {
        const err = thrown(() => load({ ...base, CONSOLE_WEB_ORIGIN: bad }));
        expect(err.invalid.join(' '), bad).toContain('CONSOLE_WEB_ORIGIN');
        if (bad !== '*') expect(err.message, bad).not.toContain(bad);
      }
    }
  });

  it('AUTH_CEREMONY_RATE_PER_MINUTE (T-1229) defaults to 30 and accepts whole numbers from 5 to 10000', () => {
    expect(loadApiConfig(env).AUTH_CEREMONY_RATE_PER_MINUTE).toBe(30);
    for (const good of ['5', '30', '10000']) expect(loadApiConfig({ ...env, AUTH_CEREMONY_RATE_PER_MINUTE: good }).AUTH_CEREMONY_RATE_PER_MINUTE).toBe(Number(good));
    for (const bad of ['0', '4', '10001', '-1', '2.5', 'abc']) {
      const err = thrown(() => loadApiConfig({ ...env, AUTH_CEREMONY_RATE_PER_MINUTE: bad }));
      expect(err.invalid.join(' '), bad).toContain('AUTH_CEREMONY_RATE_PER_MINUTE');
    }
    // The message names the key and the rule, never the value.
    for (const bad of ['2.5', 'abc', '-1']) expect(thrown(() => loadApiConfig({ ...env, AUTH_CEREMONY_RATE_PER_MINUTE: bad })).message, bad).not.toContain(bad);
  });

  it('INVITES_PER_PHONE (T-1135) is optional (unset means the default of 3) and, when set, a whole number from 1 to 20', () => {
    expect(loadApiConfig(env).INVITES_PER_PHONE).toBeUndefined();
    expect(loadApiConfig({ ...env, INVITES_PER_PHONE: '1' }).INVITES_PER_PHONE).toBe(1);
    expect(loadApiConfig({ ...env, INVITES_PER_PHONE: '20' }).INVITES_PER_PHONE).toBe(20);
    for (const bad of ['0', '-1', '21', '2.5', '1e1', ' 3', '03', 'three', '100', '+3']) {
      expect(thrown(() => loadApiConfig({ ...env, INVITES_PER_PHONE: bad })).invalid.join(' '), bad).toContain('INVITES_PER_PHONE');
    }
  });

  it('RECIPIENT_CONTEXT_THRESHOLD_*_MINOR (T-1105) are optional and, when set, a positive whole number of minor units', () => {
    const c = loadApiConfig(env);
    expect([c.RECIPIENT_CONTEXT_THRESHOLD_ILS_MINOR, c.RECIPIENT_CONTEXT_THRESHOLD_USD_MINOR]).toEqual([undefined, undefined]);
    expect(loadApiConfig({ ...env, RECIPIENT_CONTEXT_THRESHOLD_ILS_MINOR: '50000', RECIPIENT_CONTEXT_THRESHOLD_USD_MINOR: '15000' }).RECIPIENT_CONTEXT_THRESHOLD_ILS_MINOR).toBe('50000');
    for (const bad of ['0', '-1', '1.5', '1e3', ' 5', '05', '1234567890123456', 'abc']) {
      expect(thrown(() => loadApiConfig({ ...env, RECIPIENT_CONTEXT_THRESHOLD_USD_MINOR: bad })).invalid.join(' '), bad).toContain('RECIPIENT_CONTEXT_THRESHOLD_USD_MINOR');
    }
  });

  it('SEND_WIZARD_ORGANIZATIONS (T-1183) is optional, a JSON array of { id, name }, and malformed JSON, a duplicate id, a bad id or a long name fail the boot without quoting the value', () => {
    expect(loadApiConfig(env).SEND_WIZARD_ORGANIZATIONS).toBeUndefined();
    expect(loadApiConfig({ ...env, SEND_WIZARD_ORGANIZATIONS: '[]' }).SEND_WIZARD_ORGANIZATIONS).toEqual([]);
    const ok = JSON.stringify([{ id: 'camp-zuz', name: ' Camp Zuz Fund ' }, { id: 'a-1', name: 'x'.repeat(80) }].map((o, i) => (i === 1 ? { ...o, id: 'abc' } : o)));
    expect(loadApiConfig({ ...env, SEND_WIZARD_ORGANIZATIONS: ok }).SEND_WIZARD_ORGANIZATIONS).toEqual([{ id: 'camp-zuz', name: 'Camp Zuz Fund' }, { id: 'abc', name: 'x'.repeat(80) }]);
    const bad: [string, string][] = [
      ['malformed JSON', '[{"id":"camp-zuz","name":"secret-org-name"'],
      ['not an array', '{"id":"camp-zuz","name":"secret-org-name"}'],
      ['a duplicate id', JSON.stringify([{ id: 'camp-zuz', name: 'secret-org-name' }, { id: 'camp-zuz', name: 'Other' }])],
      ['an id with a capital', JSON.stringify([{ id: 'Camp-Zuz', name: 'secret-org-name' }])],
      ['an id of two characters', JSON.stringify([{ id: 'ab', name: 'secret-org-name' }])],
      ['an id of 41 characters', JSON.stringify([{ id: 'a'.repeat(41), name: 'secret-org-name' }])],
      ['an id with an underscore', JSON.stringify([{ id: 'camp_zuz', name: 'secret-org-name' }])],
      ['a name of 81 code points', JSON.stringify([{ id: 'camp-zuz', name: `secret-org-name${'x'.repeat(66)}` }])],
      ['an empty name', JSON.stringify([{ id: 'camp-zuz', name: '  ' }])],
      ['an extra key', JSON.stringify([{ id: 'camp-zuz', name: 'secret-org-name', url: 'x' }])],
    ];
    for (const [label, value] of bad) {
      const e = thrown(() => loadApiConfig({ ...env, SEND_WIZARD_ORGANIZATIONS: value }));
      expect(e.invalid.join(' '), label).toContain('SEND_WIZARD_ORGANIZATIONS');
      expect(e.message, label).not.toContain('secret-org-name');
    }
    // 80 code points are counted, not UTF-16 units: 80 emoji pass.
    expect(loadApiConfig({ ...env, SEND_WIZARD_ORGANIZATIONS: JSON.stringify([{ id: 'camp-zuz', name: '🇮🇱'.repeat(40) }]) }).SEND_WIZARD_ORGANIZATIONS).toHaveLength(1);
  });

  it('the worker needs everything but the port', () => {
    const { PORT: _port, ...workerEnv } = env;
    expect(loadWorkerConfig(workerEnv).MARKET).toBe('IL');
    expect(thrown(() => loadApiConfig(workerEnv)).missing).toEqual(['PORT']);
  });

  it('INSTITUTION_MARKETS (T-2298, TST-INS-022) is the markets whose institutions the worker covers: its own MARKET unless a list that holds it is set', () => {
    const { PORT: _port, ...workerEnv } = env;
    const markets = (raw: string, market = 'IL') => loadWorkerConfig({ ...workerEnv, MARKET: market, INSTITUTION_MARKETS: raw }).INSTITUTION_MARKETS;
    expect(loadWorkerConfig(workerEnv).INSTITUTION_MARKETS).toEqual(['IL']);
    expect(loadWorkerConfig({ ...workerEnv, MARKET: 'US' }).INSTITUTION_MARKETS).toEqual(['US']);
    expect(markets('')).toEqual(['IL']);
    expect(markets('IL,US')).toEqual(['IL', 'US']);
    expect(markets('IL, US', 'US')).toEqual(['IL', 'US']);
    for (const bad of ['IL,UK', 'il', 'IL,', ',', 'IL US', 'IL,IL', 'US']) {
      const e = thrown(() => markets(bad));
      expect([e.missing, e.invalid.length], bad).toEqual([[], 1]);
      expect(e.invalid[0], bad).toMatch(/^INSTITUTION_MARKETS: /);
    }
    expect(thrown(() => markets('US')).invalid).toEqual(['INSTITUTION_MARKETS: must contain MARKET']);
    // The API reads no such key.
    expect(loadApiConfig({ ...env, INSTITUTION_MARKETS: 'IL,US' })).not.toHaveProperty('INSTITUTION_MARKETS');
  });

  it('names every missing value at once, and an empty string counts as missing', () => {
    const e = thrown(() => loadApiConfig({ ...env, DATABASE_URL: undefined, JWT_SIGNING_KEY: '', STAFF_JWKS: undefined }));
    expect([...e.missing].sort()).toEqual(['DATABASE_URL', 'JWT_SIGNING_KEY', 'STAFF_JWKS']);
  });

  it('never prints the signing key: not in the error, not in the loaded config', () => {
    const e = thrown(() => loadApiConfig({ ...env, MARKET: 'FR' }));
    expect(e.message).toMatch(/MARKET/);
    expect(e.message).not.toContain('super-secret-d');
    const c = loadApiConfig(env);
    expect(JSON.stringify(c)).not.toContain('super-secret-d');
    expect(String(c.JWT_SIGNING_KEY)).toBe('[redacted]');
  });

  it('refuses a signing key that is not a private ES256 JWK, without quoting it', () => {
    for (const JWT_SIGNING_KEY of ['{"kty":"EC","crv":"P-256","x":"x","y":"y","d":"super-secret-d" oops', '{"kty":"EC","crv":"P-256","x":"x","y":"y"}', '{"kty":"RSA","n":"n","e":"e","d":"super-secret-d"}']) {
      const e = thrown(() => loadApiConfig({ ...env, JWT_SIGNING_KEY }));
      expect(e.invalid.join()).toMatch(/JWT_SIGNING_KEY/);
      expect(e.message).not.toContain('super-secret-d');
    }
  });

  it('takes two distinct 32-byte PII keys and never prints them (T-0024)', () => {
    expect(loadApiConfig(env).PII_DATA_KEY.reveal()).toBe(DATA_KEY);
    const bad = [
      ['PII_DATA_KEY', randomBytes(16).toString('base64')],
      ['PII_DATA_KEY', `${DATA_KEY.slice(0, 10)}*${DATA_KEY.slice(10)}`], // lenient base64 would read the same 32 bytes
      ['PII_INDEX_KEY', DATA_KEY],
    ] as const;
    for (const [k, v] of bad) {
      const e = thrown(() => loadApiConfig({ ...env, [k]: v }));
      expect(e.invalid.join()).toMatch(new RegExp(k));
      expect(e.message).not.toContain(v);
    }
    expect(thrown(() => loadApiConfig({ ...env, PII_INDEX_KEY: undefined })).missing).toEqual(['PII_INDEX_KEY']);
  });

  it('DOCUMENT_KEK is optional, 32 bytes base64, differs from both PII keys, and never prints (T-1216)', () => {
    expect(loadApiConfig(env).DOCUMENT_KEK).toBeUndefined();
    const kek = randomBytes(32).toString('base64');
    const c = loadApiConfig({ ...env, DOCUMENT_KEK: kek });
    expect(c.DOCUMENT_KEK?.reveal()).toBe(kek);
    expect(loadWorkerConfig({ ...env, DOCUMENT_KEK: kek }).DOCUMENT_KEK?.reveal()).toBe(kek);
    expect(JSON.stringify(c.DOCUMENT_KEK)).not.toContain(kek);
    for (const bad of [randomBytes(16).toString('base64'), `${kek.slice(0, 10)}*${kek.slice(10)}`, DATA_KEY, env.PII_INDEX_KEY]) {
      const e = thrown(() => loadApiConfig({ ...env, DOCUMENT_KEK: bad }));
      expect(e.invalid.join()).toMatch(/DOCUMENT_KEK/);
      expect(e.message).not.toContain(bad);
    }
  });

  it('boot fails, with no fallback, when phase1.qualificationEvidence is on and DOCUMENT_KEK is missing (T-1216)', () => {
    const none = loadApiConfig(env);
    expect(() => assertDocumentKek(none, true)).toThrow(/phase1\.qualificationEvidence is on but DOCUMENT_KEK is not set/);
    expect(() => assertDocumentKek(none, false)).not.toThrow();
    const kek = randomBytes(32).toString('base64');
    const set = loadApiConfig({ ...env, DOCUMENT_KEK: kek });
    expect(() => assertDocumentKek(set, true)).not.toThrow();
    try {
      assertDocumentKek(none, true);
    } catch (e) {
      expect((e as Error).message).not.toContain(DATA_KEY);
    }
  });

  it('refuses a staff JWKS that is not a key set', () => {
    for (const STAFF_JWKS of ['not json', '{"keys":[]}', '{"keys":[{"kid":"no-kty"}]}']) {
      expect(thrown(() => loadApiConfig({ ...env, STAFF_JWKS })).invalid.join()).toMatch(/STAFF_JWKS/);
    }
  });

  it('takes sim or sandbox as the environment label, and refuses live', () => {
    expect(loadApiConfig({ ...env, PROVIDER_MODE_DEFAULT: 'sandbox' }).PROVIDER_MODE_DEFAULT).toBe('sandbox');
    expect(loadWorkerConfig({ ...env, PROVIDER_MODE_DEFAULT: 'sandbox' }).PROVIDER_MODE_DEFAULT).toBe('sandbox');
    expect(thrown(() => loadApiConfig({ ...env, PROVIDER_MODE_DEFAULT: 'live' })).invalid.join()).toMatch(/PROVIDER_MODE_DEFAULT: only sim or sandbox/);
  });
});

// T-0659 (REQ-INS-022, REQ-INS-025): the banking port is a per-port override, not a new global mode.
const TOKEN = 'crowded-api-token-do-not-print';
const WH_SECRET = 'whsec-current-do-not-print';
const WH_PREVIOUS = 'whsec-previous-do-not-print';
const crowded = { PROVIDER_INSTITUTION_BANKING: 'crowded', CROWDED_BASE_URL: 'https://sandbox-api.crowdedfinance.com/api/v1', CROWDED_API_TOKEN: TOKEN, CROWDED_WEBHOOK_SECRETS: WH_SECRET };

describe('SERVICE_ROLE (T-0063)', () => {
  it('is api by default, jit when asked, and nothing else for the API', () => {
    expect(loadApiConfig(env).SERVICE_ROLE).toBe('api');
    expect(loadApiConfig({ ...env, SERVICE_ROLE: 'jit' }).SERVICE_ROLE).toBe('jit');
    expect(thrown(() => loadApiConfig({ ...env, SERVICE_ROLE: 'worker' })).invalid.join()).toMatch(/SERVICE_ROLE/);
    expect(thrown(() => loadApiConfig({ ...env, SERVICE_ROLE: 'admin' })).invalid.join()).toMatch(/SERVICE_ROLE/);
  });

  it('the worker, which Terraform also gives SERVICE_ROLE=worker, ignores it', () => {
    expect(() => loadWorkerConfig({ ...env, SERVICE_ROLE: 'worker' })).not.toThrow();
  });
});

describe('IMAGE_TAG (T-0095)', () => {
  it('is optional: unset, the API reports no tag', () => {
    expect(loadApiConfig(env).IMAGE_TAG).toBeUndefined();
    expect(loadApiConfig({ ...env, IMAGE_TAG: '' }).IMAGE_TAG).toBeUndefined();
  });

  it('takes the release tag, sha- and 12 lowercase hex characters', () => {
    expect(loadApiConfig({ ...env, IMAGE_TAG: 'sha-0123456789ab' }).IMAGE_TAG).toBe('sha-0123456789ab');
  });

  it('refuses anything else, naming the key', () => {
    for (const bad of ['latest', 'abc1234', 'sha-0123456789a', 'sha-0123456789abc', 'sha-0123456789AB', 'sha-0123456789ag', 'SHA-0123456789ab', ' sha-0123456789ab', 'sha-0123456789ab\n', `sha-${'0'.repeat(40)}`]) {
      expect(thrown(() => loadApiConfig({ ...env, IMAGE_TAG: bad })).invalid.join(' '), JSON.stringify(bad)).toContain('IMAGE_TAG');
    }
  });

  it('the worker, which Terraform gives the same environment, ignores it', () => {
    expect(() => loadWorkerConfig({ ...env, IMAGE_TAG: 'latest' })).not.toThrow();
  });
});

describe('CROWDED_NONPROFIT_CHAPTER_ID (T-0751)', () => {
  it('is optional with no default, in both processes, whatever the flag or provider', () => {
    expect(loadApiConfig(env).CROWDED_NONPROFIT_CHAPTER_ID).toBeUndefined();
    expect(loadApiConfig({ ...env, ...crowded }).CROWDED_NONPROFIT_CHAPTER_ID).toBeUndefined();
    expect(loadWorkerConfig(env).CROWDED_NONPROFIT_CHAPTER_ID).toBeUndefined();
  });

  it('takes a Crowded id (letters, digits, underscore, hyphen)', () => {
    for (const id of ['ch_8f3A-21', '123456', 'abc']) {
      expect(loadApiConfig({ ...env, CROWDED_NONPROFIT_CHAPTER_ID: id }).CROWDED_NONPROFIT_CHAPTER_ID).toBe(id);
      expect(loadWorkerConfig({ ...env, CROWDED_NONPROFIT_CHAPTER_ID: id }).CROWDED_NONPROFIT_CHAPTER_ID).toBe(id);
    }
  });

  it('refuses a malformed id, naming the key and never the value', () => {
    for (const bad of ['has space', 'a/b', 'ch#1', '../x']) {
      const e = thrown(() => loadApiConfig({ ...env, CROWDED_NONPROFIT_CHAPTER_ID: bad }));
      expect(e.invalid.join()).toMatch(/CROWDED_NONPROFIT_CHAPTER_ID/);
      expect(JSON.stringify(e.invalid) + e.message).not.toContain(bad);
    }
  });
});

describe('SUB_ACCOUNT_PURPOSES (T-0752)', () => {
  it('has no default: unset is undefined and a blank list is empty, in both processes', () => {
    expect(loadApiConfig(env).SUB_ACCOUNT_PURPOSES).toBeUndefined();
    expect(loadWorkerConfig(env).SUB_ACCOUNT_PURPOSES).toBeUndefined();
    expect(loadApiConfig({ ...env, SUB_ACCOUNT_PURPOSES: ' , ,' }).SUB_ACCOUNT_PURPOSES).toEqual([]);
  });

  it('reads a comma list, trimmed, empty entries dropped', () => {
    expect(loadApiConfig({ ...env, SUB_ACCOUNT_PURPOSES: 'alpha, beta ,,gamma' }).SUB_ACCOUNT_PURPOSES).toEqual(['alpha', 'beta', 'gamma']);
    expect(loadWorkerConfig({ ...env, SUB_ACCOUNT_PURPOSES: 'alpha' }).SUB_ACCOUNT_PURPOSES).toEqual(['alpha']);
  });

  it('refuses an entry over 200 characters or with a control character, naming the key and never the value', () => {
    for (const bad of ['x'.repeat(201), 'bad\u0007bell']) {
      const e = thrown(() => loadApiConfig({ ...env, SUB_ACCOUNT_PURPOSES: bad }));
      expect(e.invalid.join()).toMatch(/SUB_ACCOUNT_PURPOSES/);
      expect(JSON.stringify(e.invalid) + e.message).not.toContain(bad);
    }
  });
});

describe('Crowded banking override (T-0659)', () => {
  it('defaults to the simulator and needs no Crowded key', () => {
    const c = loadApiConfig(env);
    expect(c.PROVIDER_INSTITUTION_BANKING).toBe('sim');
    expect(c.CROWDED_API_TOKEN).toBeUndefined();
    expect(loadApiConfig({ ...env, ...crowded, PROVIDER_MODE_DEFAULT: 'sandbox' }).PROVIDER_INSTITUTION_BANKING).toBe('crowded');
  });

  it('does not refuse a PROVIDER_* key it does not know: Terraform injects PROVIDER_WEBHOOK_SECRETS as an ECS secret (T-0040)', () => {
    expect(loadApiConfig({ ...env, PROVIDER_WEBHOOK_SECRETS: 'whsec-not-read-yet' }).PROVIDER_INSTITUTION_BANKING).toBe('sim');
    expect(loadWorkerConfig({ ...env, PROVIDER_WEBHOOK_SECRETS: 'whsec-not-read-yet' }).MARKET).toBe('IL');
    expect(loadApiConfig({ ...env, PROVIDER_MODE_DEFAULT: 'sandbox', PROVIDER_INSTITUTION_BANKING: 'sim' }).PROVIDER_INSTITUTION_BANKING).toBe('sim');
  });

  it('an empty PROVIDER_* value counts as not set, as every other key does (T-0040)', () => {
    expect(loadApiConfig({ ...env, PROVIDER_INSTITUTION_BANKING: '' }).PROVIDER_INSTITUTION_BANKING).toBe('sim');
  });

  it('loads a full Crowded set for the API and the worker, the token and secrets as Secrets', () => {
    const c = loadApiConfig({ ...env, ...crowded, CROWDED_WEBHOOK_SECRETS: `${WH_SECRET}, ${WH_PREVIOUS}` });
    expect(c.PROVIDER_INSTITUTION_BANKING).toBe('crowded');
    expect(c.CROWDED_BASE_URL).toBe(crowded.CROWDED_BASE_URL);
    expect(c.CROWDED_API_TOKEN).toBeInstanceOf(Secret);
    expect(c.CROWDED_API_TOKEN?.reveal()).toBe(TOKEN);
    expect(c.CROWDED_WEBHOOK_SECRETS?.map((s) => s.reveal())).toEqual([WH_SECRET, WH_PREVIOUS]);
    const { PORT: _port, ...workerEnv } = env;
    expect(loadWorkerConfig({ ...workerEnv, ...crowded }).PROVIDER_INSTITUTION_BANKING).toBe('crowded');
    expect(JSON.stringify(c)).not.toContain(TOKEN);
    expect(JSON.stringify(c)).not.toContain(WH_SECRET);
  });

  it('refuses crowded with a partial Crowded environment, naming what is missing', () => {
    for (const key of ['CROWDED_BASE_URL', 'CROWDED_API_TOKEN', 'CROWDED_WEBHOOK_SECRETS']) {
      const e = thrown(() => loadApiConfig({ ...env, ...crowded, [key]: undefined }));
      expect(e.missing).toEqual([key]);
    }
    expect(thrown(() => loadApiConfig({ ...env, PROVIDER_INSTITUTION_BANKING: 'crowded' })).missing).toEqual(['CROWDED_BASE_URL', 'CROWDED_API_TOKEN', 'CROWDED_WEBHOOK_SECRETS']);
  });

  it('refuses a partial set even while the banking port stays on the simulator', () => {
    const { CROWDED_WEBHOOK_SECRETS: _w, ...partial } = crowded;
    const e = thrown(() => loadApiConfig({ ...env, ...partial, PROVIDER_INSTITUTION_BANKING: 'sim' }));
    expect(e.missing).toEqual(['CROWDED_WEBHOOK_SECRETS']);
    expect(e.message).not.toContain(TOKEN);
  });

  it('accepts a full Crowded set while the banking port stays on the simulator, and ignores it', () => {
    for (const e of [{ ...env, ...crowded, PROVIDER_INSTITUTION_BANKING: 'sim' }, { ...env, CROWDED_BASE_URL: crowded.CROWDED_BASE_URL, CROWDED_API_TOKEN: TOKEN, CROWDED_WEBHOOK_SECRETS: WH_SECRET }]) {
      const c = loadApiConfig(e);
      expect(c.PROVIDER_INSTITUTION_BANKING).toBe('sim');
      expect(c.CROWDED_BASE_URL).toBe(crowded.CROWDED_BASE_URL);
      expect(c.CROWDED_API_TOKEN?.reveal()).toBe(TOKEN);
      expect(JSON.stringify(c)).not.toContain(TOKEN);
    }
    const { PORT: _port, ...workerEnv } = env;
    expect(loadWorkerConfig({ ...workerEnv, ...crowded, PROVIDER_INSTITUTION_BANKING: 'sim' }).PROVIDER_INSTITUTION_BANKING).toBe('sim');
  });

  it('CROWDED_BINDING is sandbox unless set to live, and is not part of the Crowded set', () => {
    expect(loadApiConfig(env).CROWDED_BINDING).toBe('sandbox');
    expect(loadApiConfig({ ...env, ...crowded }).CROWDED_BINDING).toBe('sandbox');
    expect(loadApiConfig({ ...env, ...crowded, CROWDED_BINDING: 'live' }).CROWDED_BINDING).toBe('live');
    // Alone it names no credential, so it does not trigger the partial-set refusal.
    expect(loadApiConfig({ ...env, CROWDED_BINDING: 'live' }).CROWDED_BINDING).toBe('live');
    expect(thrown(() => loadApiConfig({ ...env, ...crowded, CROWDED_BINDING: 'prod' })).invalid.join()).toMatch(/CROWDED_BINDING/);
  });

  it('reports a half-set Crowded credential alongside other config errors, not behind them', () => {
    const { CROWDED_WEBHOOK_SECRETS: _w, ...partial } = crowded;
    const e = thrown(() => loadApiConfig({ ...env, ...partial, MARKET: 'FR' }));
    expect(e.invalid.join()).toMatch(/MARKET/);
    expect(e.missing).toEqual(['CROWDED_WEBHOOK_SECRETS']);
    const { MARKET: _m, ...noMarket } = env;
    expect(thrown(() => loadApiConfig({ ...noMarket, PROVIDER_INSTITUTION_BANKING: 'crowded' })).missing).toEqual(['MARKET', 'CROWDED_BASE_URL', 'CROWDED_API_TOKEN', 'CROWDED_WEBHOOK_SECRETS']);
    // Nothing is reported twice when the schema already named it.
    expect(thrown(() => loadApiConfig({ ...env, ...partial })).missing).toEqual(['CROWDED_WEBHOOK_SECRETS']);
    // The simulator with no Crowded key at all is untouched.
    expect(thrown(() => loadApiConfig({ ...env, MARKET: 'FR' })).missing).toEqual([]);
  });

  it('refuses an unknown banking provider and a base URL that is not https', () => {
    expect(thrown(() => loadApiConfig({ ...env, PROVIDER_INSTITUTION_BANKING: 'stripe' })).invalid.join()).toMatch(/PROVIDER_INSTITUTION_BANKING/);
    for (const CROWDED_BASE_URL of ['http://sandbox-api.crowdedfinance.com/api/v1', 'sandbox-api.crowdedfinance.com', 'ftp://crowded.example', 'https://']) {
      const e = thrown(() => loadApiConfig({ ...env, ...crowded, CROWDED_BASE_URL }));
      expect(e.invalid.join()).toMatch(/CROWDED_BASE_URL/);
      expect(e.message).not.toContain(TOKEN);
    }
  });

  it('takes one or two webhook secrets, and refuses none, three or an empty entry', () => {
    expect(loadApiConfig({ ...env, ...crowded }).CROWDED_WEBHOOK_SECRETS).toHaveLength(1);
    for (const CROWDED_WEBHOOK_SECRETS of ['a,b,c', `${WH_SECRET},`, `,${WH_SECRET}`, `${WH_SECRET},,${WH_PREVIOUS}`, `${WH_SECRET},${WH_SECRET}`]) {
      const e = thrown(() => loadApiConfig({ ...env, ...crowded, CROWDED_WEBHOOK_SECRETS }));
      expect(e.invalid.join()).toMatch(/CROWDED_WEBHOOK_SECRETS/);
      expect(e.message).not.toContain(WH_SECRET);
    }
  });

  it('never puts the token or a webhook secret in an error, whatever else is wrong', () => {
    const e = thrown(() => loadApiConfig({ ...env, ...crowded, CROWDED_WEBHOOK_SECRETS: `${WH_SECRET},${WH_PREVIOUS},extra`, CROWDED_BASE_URL: 'http://x.example', MARKET: 'FR' }));
    for (const s of [TOKEN, WH_SECRET, WH_PREVIOUS]) {
      expect(e.message).not.toContain(s);
      expect(JSON.stringify([e.missing, e.invalid])).not.toContain(s);
    }
    expect(String(loadApiConfig({ ...env, ...crowded }).CROWDED_API_TOKEN)).toBe('[redacted]');
  });
});

// T-0042: Airalo, Cover Genius, WorkOS and the Apple + Google pair.
const APPLE_KEY = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const RSA_PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const GOOGLE_SECRET = 'google-secret-do-not-print';
const AIRALO_SECRET = 'airalo-secret-do-not-print';
const copy = loadNoticeCopy();
/** A template map as a provider binding takes it: every name the copy has for the channel holds `value` (T-2174), and `more` stands over them. */
const mapOf = (channel: 'sms' | 'push' | 'email', value: unknown, more: Record<string, unknown> = {}) => JSON.stringify({ ...Object.fromEntries(templatesFor(copy, channel).map((n) => [n, value])), ...more });
const SMS_CODE = { en: 'Code {{code}}', he: 'קוד {{code}}' };
const SMS_MAP = mapOf('sms', { en: 't', he: 't' }, { 'auth.otp': SMS_CODE });
const SES_COPY = mapOf('email', { en: { subject: 's', html: 'h' }, he: { subject: 's', html: 'h' } }, { 'auth.otp': { en: { subject: 'Code', html: '<p>{{code}}</p>', text: '{{code}}' }, he: { subject: 'קוד', html: '<p>{{code}}</p>' } } });
const SETS: Record<string, { choose: Record<string, string>; keys: Record<string, string> }> = {
  airalo: {
    choose: { PROVIDER_ESIM: 'airalo' },
    keys: { AIRALO_BASE_URL: 'https://sandbox-partners-api.airalo.com', AIRALO_CLIENT_ID: 'airalo-id', AIRALO_CLIENT_SECRET: AIRALO_SECRET },
  },
  'cover-genius': {
    choose: { PROVIDER_INSURANCE: 'cover-genius' },
    keys: {
      COVER_GENIUS_BASE_URL: 'https://api.sandbox.xcover.com',
      COVER_GENIUS_PARTNER_CODE: 'ZUZ',
      COVER_GENIUS_API_KEY: 'xcover-key',
      COVER_GENIUS_API_SECRET: 'xcover-secret-do-not-print',
      COVER_GENIUS_PRODUCTS: '{"gadget":{"policyType":"gadget_protection","commissionBps":2000}}',
      COVER_GENIUS_LICENSED_ENTITY: 'XCover (Cover Genius Ltd), licensed insurance intermediary',
      COVER_GENIUS_COMMISSION_DISCLOSURE: 'Zuz earns a commission on this policy.',
    },
  },
  workos: {
    choose: { PROVIDER_ORG_IDP: 'workos' },
    keys: { WORKOS_CLIENT_ID: 'client_workos', WORKOS_API_KEY: 'sk_workos_do_not_print', WORKOS_WEBHOOK_SECRET: 'whsec_workos' },
  },
  oidc: {
    choose: { PROVIDER_FEDERATED_IDP: 'oidc' },
    keys: {
      APPLE_CLIENT_ID: 'club.zuz.signin',
      APPLE_TEAM_ID: 'TEAM123456',
      APPLE_KEY_ID: 'KEY1234567',
      APPLE_PRIVATE_KEY: APPLE_KEY,
      GOOGLE_CLIENT_ID: 'google-id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: GOOGLE_SECRET,
      SOCIAL_CALLBACK_URL: 'https://api.zuz.example/auth/social/callback',
    },
  },
  // T-0041
  stripe: {
    choose: { PROVIDER_FUNDING: 'stripe' },
    keys: { STRIPE_API_KEY: 'sk_test_do_not_print', STRIPE_WEBHOOK_SECRET: 'whsec_current_do_not_print', STRIPE_PLAN_PRODUCTS: '{"club":"prod_Club123"}' },
  },
  twilio: {
    choose: { PROVIDER_NOTIFY_SMS: 'twilio' },
    keys: { TWILIO_ACCOUNT_SID: 'ACdo-not-print', TWILIO_AUTH_TOKEN: 'twilio-token-do-not-print', TWILIO_FROM_SMS: '+12025550100', TWILIO_TEMPLATES: SMS_MAP },
  },
  postmark: {
    choose: { PROVIDER_NOTIFY_EMAIL: 'postmark' },
    keys: { POSTMARK_SERVER_TOKEN: 'postmark-token-do-not-print', POSTMARK_FROM: 'club@zuz.example', POSTMARK_TEMPLATES: mapOf('email', { en: 't-en', he: 't-he' }, { 'auth.otp': { en: 'otp-en', he: 'otp-he' } }) },
  },
  // T-1152: AWS adapters. Plain values only (the task IAM role signs); the configuration-set keys are optional and not in these sets.
  ses: {
    choose: { PROVIDER_NOTIFY_EMAIL: 'ses' },
    keys: { SES_REGION: 'il-central-1', SES_FROM: 'Zuz <club@zuz.example>', SES_TEMPLATES: SES_COPY },
  },
  'eum-sms': {
    choose: { PROVIDER_NOTIFY_SMS: 'eum-sms' },
    keys: { EUM_REGION: 'us-east-1', EUM_ORIGINATION_IDENTITY: 'pool-0123456789abcdef', EUM_SMS_TEMPLATES: SMS_MAP },
  },
  expo: {
    choose: { PROVIDER_NOTIFY_PUSH: 'expo' },
    keys: { EXPO_ACCESS_TOKEN: 'expo-token-do-not-print', EXPO_TEMPLATES: mapOf('push', { title: { en: 't', he: 't' }, body: { en: 'b', he: 'b' } }, { 'auth.otp': { title: { en: 'Code', he: 'קוד' }, body: { en: '{{code}}', he: '{{code}}' } } }) },
  },
};

describe('marketplace and identity provider choices (T-0042)', () => {
  it('default to sim and need none of their keys', () => {
    const c = loadApiConfig(env);
    expect([c.PROVIDER_ESIM, c.PROVIDER_INSURANCE, c.PROVIDER_ORG_IDP, c.PROVIDER_FEDERATED_IDP]).toEqual(['sim', 'sim', 'sim', 'sim']);
    expect(c.AIRALO_CLIENT_ID).toBeUndefined();
    expect(c.APPLE_PRIVATE_KEY).toBeUndefined();
    expect(loadWorkerConfig({ ...env }).PROVIDER_ESIM).toBe('sim');
  });

  it('refuses a vendor name it does not know', () => {
    for (const key of ['PROVIDER_ESIM', 'PROVIDER_INSURANCE', 'PROVIDER_ORG_IDP', 'PROVIDER_FEDERATED_IDP']) {
      expect(thrown(() => loadApiConfig({ ...env, [key]: 'holafly' })).invalid.join()).toMatch(new RegExp(key));
    }
  });

  for (const [name, { choose, keys }] of Object.entries(SETS)) {
    describe(name, () => {
      it('loads a full set for the API and the worker, credentials as Secrets', () => {
        const c = loadApiConfig({ ...env, ...choose, ...keys }) as unknown as Record<string, unknown>;
        expect(Object.values(choose)[0]).toBe(name);
        for (const k of Object.keys(keys)) expect(c[k]).toBeDefined();
        expect(loadWorkerConfig({ ...env, ...choose, ...keys })).toBeDefined();
      });

      it('refuses the choice with any key missing, naming only that key', () => {
        for (const key of Object.keys(keys)) {
          const { [key]: _drop, ...rest } = keys;
          const e = thrown(() => loadApiConfig({ ...env, ...choose, ...rest }));
          expect(e.missing).toEqual([key]);
        }
        expect(thrown(() => loadApiConfig({ ...env, ...choose })).missing).toEqual(Object.keys(keys));
      });

      it('refuses a partial set even while the port stays on sim, and accepts the full set while on sim', () => {
        const [first, ...others] = Object.keys(keys);
        const e = thrown(() => loadApiConfig({ ...env, [first!]: keys[first!] }));
        expect(e.missing).toEqual(others);
        expect(() => loadApiConfig({ ...env, ...keys })).not.toThrow();
      });

      it('reports a half-set credential alongside other problems and never prints a value', () => {
        const [first, ...others] = Object.keys(keys);
        const { MARKET: _m, ...noMarket } = env;
        const e = thrown(() => loadApiConfig({ ...noMarket, ...choose, [first!]: keys[first!] }));
        expect(e.missing).toEqual(['MARKET', ...others]);
        const printed = `${e.message} ${e.missing.join()} ${e.invalid.join()}`;
        for (const v of Object.values(keys)) expect(printed).not.toContain(v);
        expect(printed).not.toContain('do-not-print');
      });
    });
  }

  it('Apple and Google come together: either one alone is refused, naming the other half and the flag', () => {
    const { keys } = SETS['oidc']!;
    const appleOnly = Object.fromEntries(Object.entries(keys).filter(([k]) => k.startsWith('APPLE_')));
    const googleOnly = Object.fromEntries(Object.entries(keys).filter(([k]) => k.startsWith('GOOGLE_')));
    for (const [only, absent] of [[appleOnly, 'GOOGLE_'], [googleOnly, 'APPLE_']] as const) {
      for (const choose of [{}, { PROVIDER_FEDERATED_IDP: 'oidc' }]) {
        const e = thrown(() => loadApiConfig({ ...env, ...choose, ...only }));
        expect(e.missing.length).toBeGreaterThan(0);
        expect(e.missing.every((k) => k.startsWith(absent) || k === 'SOCIAL_CALLBACK_URL')).toBe(true);
      }
    }
    // The rule itself is reported, on a key that is present (a missing key is reported by name only).
    for (const [only, other] of [[appleOnly, 'GOOGLE_*'], [googleOnly, 'APPLE_*']] as const) {
      const e = thrown(() => loadApiConfig({ ...env, ...only }));
      expect(e.invalid.join('\n')).toContain(`Sign in with Apple and Google are offered together or not at all (auth.social.enabled): the ${other} keys are missing`);
    }
  });

  it('checks the values it can: https URLs, the product map, the commission wording and the PEM, without quoting them', () => {
    const bad: [string, Record<string, string>, string][] = [
      ['airalo', { AIRALO_BASE_URL: 'http://airalo.test' }, 'AIRALO_BASE_URL'],
      ['cover-genius', { COVER_GENIUS_BASE_URL: 'api.xcover.com' }, 'COVER_GENIUS_BASE_URL'],
      ['cover-genius', { COVER_GENIUS_PRODUCTS: '{"gadget":{"policyType":"x"}}' }, 'COVER_GENIUS_PRODUCTS'],
      ['cover-genius', { COVER_GENIUS_PRODUCTS: '[]' }, 'COVER_GENIUS_PRODUCTS'],
      ['cover-genius', { COVER_GENIUS_PRODUCTS: 'not json' }, 'COVER_GENIUS_PRODUCTS'],
      ['cover-genius', { COVER_GENIUS_COMMISSION_DISCLOSURE: 'nothing to see' }, 'COVER_GENIUS_COMMISSION_DISCLOSURE'],
      ['oidc', { APPLE_PRIVATE_KEY: 'apple-key-do-not-print' }, 'APPLE_PRIVATE_KEY'],
      ['oidc', { APPLE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nanVuay1iYXNlNjQtZG8tbm90LXByaW50\n-----END PRIVATE KEY-----' }, 'APPLE_PRIVATE_KEY'],
      ['oidc', { APPLE_PRIVATE_KEY: RSA_PEM }, 'APPLE_PRIVATE_KEY'],
      ['cover-genius', { COVER_GENIUS_PRODUCTS: '{"__proto__":{"policyType":"x","commissionBps":1}}' }, 'COVER_GENIUS_PRODUCTS'],
      ['cover-genius', { COVER_GENIUS_PRODUCTS: '{"constructor":{"policyType":"x","commissionBps":1}}' }, 'COVER_GENIUS_PRODUCTS'],
      ['cover-genius', { COVER_GENIUS_PRODUCTS: '{"":{"policyType":"x","commissionBps":1}}' }, 'COVER_GENIUS_PRODUCTS'],
    ];
    for (const [name, patch, key] of bad) {
      const { choose, keys } = SETS[name]!;
      const e = thrown(() => loadApiConfig({ ...env, ...choose, ...keys, ...patch }));
      expect(e.invalid.join()).toMatch(new RegExp(key));
      expect(`${e.message} ${e.invalid.join()}`).not.toContain('do-not-print');
    }
    const { choose, keys } = SETS['cover-genius']!;
    const c = loadApiConfig({ ...env, ...choose, ...keys });
    expect(c.COVER_GENIUS_PRODUCTS).toEqual({ gadget: { policyType: 'gadget_protection', commissionBps: 2000n } });
  });

  it('takes the callback address only as https with the one path and no query (T-1915)', () => {
    const { choose, keys } = SETS['oidc']!;
    for (const bad of [
      'http://api.zuz.example/auth/social/callback',
      'https://api.zuz.example/auth/social/callback?next=do-not-print',
      'https://api.zuz.example/auth/social/callback?',
      'https://api.zuz.example/auth/social/callback#do-not-print',
      'https://api.zuz.example/auth/social/callback/',
      'https://api.zuz.example/v1/auth/social/callback',
      'https://api.zuz.example/auth/callback',
      'https://user:do-not-print@api.zuz.example/auth/social/callback',
      'api.zuz.example/auth/social/callback',
    ]) {
      const e = thrown(() => loadApiConfig({ ...env, ...choose, ...keys, SOCIAL_CALLBACK_URL: bad }));
      expect(e.invalid.join(), bad).toMatch(/SOCIAL_CALLBACK_URL/);
      expect(`${e.message} ${e.invalid.join()}`).not.toContain('do-not-print');
    }
  });

  it('socialConfigured: the full set with oidc, or the simulator in development and test only (T-1915)', () => {
    const { choose, keys } = SETS['oidc']!;
    const full = loadApiConfig({ ...env, ...choose, ...keys });
    const table: [string, 'sim' | 'oidc', boolean, boolean][] = [
      ['development', 'sim', false, true],
      ['test', 'sim', false, true],
      ['preview', 'sim', false, false],
      ['staging', 'sim', false, false],
      ['prod', 'sim', false, false],
      ['staging', 'sim', true, false],
      ['development', 'oidc', false, false],
      ['test', 'oidc', false, false],
      ['staging', 'oidc', true, true],
      ['prod', 'oidc', true, true],
      ['prod', 'oidc', false, false],
    ];
    const none = Object.fromEntries(Object.keys(keys).map((k) => [k, undefined]));
    for (const [APP_ENV, PROVIDER_FEDERATED_IDP, set, want] of table) {
      const config = { ...full, ...(set ? {} : none), APP_ENV, PROVIDER_FEDERATED_IDP } as Parameters<typeof socialConfigured>[0];
      expect(socialConfigured(config), `${APP_ENV} ${PROVIDER_FEDERATED_IDP} ${set}`).toBe(want);
    }
    for (const k of Object.keys(keys)) expect(socialConfigured({ ...full, APP_ENV: 'prod', [k]: undefined }), k).toBe(false);
  });

  it('accepts a real P-256 key, and rejects a PEM pasted with literal backslash-n sequences with a clear message', () => {
    const { choose, keys } = SETS['oidc']!;
    expect(() => loadApiConfig({ ...env, ...choose, ...keys })).not.toThrow();
    const pasted = keys['APPLE_PRIVATE_KEY']!.replace(/\n/g, '\\n');
    const e = thrown(() => loadApiConfig({ ...env, ...choose, ...keys, APPLE_PRIVATE_KEY: pasted }));
    expect(e.invalid.join()).toMatch(/APPLE_PRIVATE_KEY: has literal backslash-n sequences/);
    expect(e.invalid.join()).not.toContain('BEGIN PRIVATE KEY-----\\n');
  });

  it('product codes are plain own keys: __proto__ never becomes a code', () => {
    const { choose, keys } = SETS['cover-genius']!;
    const c = loadApiConfig({ ...env, ...choose, ...keys });
    expect(Object.keys(c.COVER_GENIUS_PRODUCTS ?? {})).toEqual(['gadget']);
  });

  it('prints no credential through String() or JSON', () => {
    const c = loadApiConfig({ ...env, ...SETS['airalo']!.choose, ...SETS['airalo']!.keys, ...SETS['oidc']!.keys });
    expect(String(c.AIRALO_CLIENT_SECRET)).toBe('[redacted]');
    expect(JSON.stringify({ a: c.AIRALO_CLIENT_SECRET, g: c.GOOGLE_CLIENT_SECRET, k: c.APPLE_PRIVATE_KEY })).not.toMatch(/do-not-print/);
  });
});

describe('Stripe and notification provider choices (T-0041)', () => {
  it('default to sim and need none of their keys', () => {
    const c = loadApiConfig(env);
    expect([c.PROVIDER_FUNDING, c.PROVIDER_NOTIFY_SMS, c.PROVIDER_NOTIFY_EMAIL, c.PROVIDER_NOTIFY_PUSH]).toEqual(['sim', 'sim', 'sim', 'sim']);
    expect(c.STRIPE_API_KEY).toBeUndefined();
    expect(loadWorkerConfig(env).PROVIDER_NOTIFY_PUSH).toBe('sim');
  });

  it('refuses a vendor name it does not know', () => {
    for (const key of ['PROVIDER_FUNDING', 'PROVIDER_NOTIFY_SMS', 'PROVIDER_NOTIFY_EMAIL', 'PROVIDER_NOTIFY_PUSH']) {
      expect(thrown(() => loadApiConfig({ ...env, [key]: 'holafly' })).invalid.join()).toMatch(new RegExp(key));
    }
  });

  // T-1453 (B1): replaces the T-1149 pin that refused `crowded` until this card.
  describe('PROVIDER_FUNDING=crowded (T-1453, B1)', () => {
    const FUNDING = 'funding-hmac-key-do-not-print-0123456789';
    const set = { PROVIDER_FUNDING: 'crowded', PROVIDER_MEMBER_ACCOUNT: 'crowded', CROWDED_BASE_URL: 'https://sandbox-api.crowdedfinance.com/api/v1', CROWDED_API_TOKEN: 'crowded-token-do-not-print', CROWDED_WEBHOOK_SECRETS: 'whsec-current-0123456789', CROWDED_MEMBER_HMAC_KEY: 'member-hmac-key-do-not-print-0123456789', CROWDED_FUNDING_HMAC_KEY: FUNDING, CROWDED_ACH_HOLD_DAYS: '3', CROWDED_REDIRECT_HOSTS: 'app.example,pay.example' };
    const without = (key: string): Record<string, string> => Object.fromEntries(Object.entries(set).filter(([k]) => k !== key));

    it('accepts the full set with PROVIDER_MEMBER_ACCOUNT=crowded, in the API and the worker, and reads it typed', () => {
      for (const load of [loadApiConfig, loadWorkerConfig]) {
        const c = load({ ...env, ...set });
        expect(c).toMatchObject({ PROVIDER_FUNDING: 'crowded', CROWDED_ACH_HOLD_DAYS: 3, CROWDED_REDIRECT_HOSTS: ['app.example', 'pay.example'] });
        expect(c.CROWDED_FUNDING_HMAC_KEY?.reveal()).toBe(FUNDING);
        expect(String(c.CROWDED_FUNDING_HMAC_KEY)).toBe('[redacted]');
      }
    });

    it('still defaults to sim, and a funding-only key under sim is refused naming the key', () => {
      expect(loadApiConfig(env).PROVIDER_FUNDING).toBe('sim');
      for (const key of ['CROWDED_FUNDING_HMAC_KEY', 'CROWDED_ACH_HOLD_DAYS', 'CROWDED_REDIRECT_HOSTS']) {
        const e = thrown(() => loadApiConfig({ ...env, [key]: set[key as keyof typeof set] }));
        expect(e.invalid.join(), key).toMatch(new RegExp(`${key}: .*PROVIDER_FUNDING=crowded`));
        expect(JSON.stringify(e.invalid)).not.toContain(set[key as keyof typeof set]);
      }
    });

    it('names each missing key, never a value, also next to an unrelated bad key', () => {
      for (const key of ['CROWDED_BASE_URL', 'CROWDED_API_TOKEN', 'CROWDED_FUNDING_HMAC_KEY', 'CROWDED_ACH_HOLD_DAYS', 'CROWDED_REDIRECT_HOSTS', 'CROWDED_MEMBER_HMAC_KEY']) {
        expect(thrown(() => loadApiConfig({ ...env, ...without(key) })).missing, key).toEqual([key]);
        expect(thrown(() => loadWorkerConfig({ ...env, ...without(key) })).missing, key).toEqual([key]);
        const e = thrown(() => loadApiConfig({ ...env, ...without(key), MARKET: 'XX' }));
        expect(e.missing, key).toContain(key);
        expect(e.invalid.join()).toMatch(/MARKET/);
      }
      const bare = thrown(() => loadApiConfig({ ...env, PROVIDER_FUNDING: 'crowded', MARKET: 'XX' }));
      expect(bare.missing).toEqual(expect.arrayContaining(['CROWDED_BASE_URL', 'CROWDED_API_TOKEN', 'CROWDED_FUNDING_HMAC_KEY', 'CROWDED_ACH_HOLD_DAYS', 'CROWDED_REDIRECT_HOSTS']));
      expect(bare.message).not.toContain(FUNDING);
    });

    it('refuses a member account that is not crowded, naming PROVIDER_MEMBER_ACCOUNT', () => {
      const e = thrown(() => loadApiConfig({ ...env, ...set, PROVIDER_MEMBER_ACCOUNT: 'sim' }));
      expect(e.invalid.join()).toMatch(/PROVIDER_MEMBER_ACCOUNT/);
      expect(e.message).not.toContain(FUNDING);
    });

    it('refuses hold days 0, 11 and 2.5', () => {
      for (const bad of ['0', '11', '2.5', '0x3', '1e1', ' 3']) expect(thrown(() => loadApiConfig({ ...env, ...set, CROWDED_ACH_HOLD_DAYS: bad })).invalid.join(), bad).toMatch(/CROWDED_ACH_HOLD_DAYS/);
      for (const good of ['1', '10']) expect(loadApiConfig({ ...env, ...set, CROWDED_ACH_HOLD_DAYS: good }).CROWDED_ACH_HOLD_DAYS).toBe(Number(good));
    });

    it('C3: CROWDED_PAGE_TTL_MINUTES is optional, 15 to 10080, and the override carries it (T-1460)', () => {
      expect(loadApiConfig({ ...env, ...set }).CROWDED_PAGE_TTL_MINUTES).toBeUndefined();
      expect(loadApiConfig({ ...env, ...set, CROWDED_PAGE_TTL_MINUTES: '1440' }).CROWDED_PAGE_TTL_MINUTES).toBe(1440);
      for (const good of ['15', '10080']) expect(loadApiConfig({ ...env, ...set, CROWDED_PAGE_TTL_MINUTES: good }).CROWDED_PAGE_TTL_MINUTES).toBe(Number(good));
      for (const bad of ['14', '10081', '1.5', 'abc']) expect(thrown(() => loadApiConfig({ ...env, ...set, CROWDED_PAGE_TTL_MINUTES: bad })).invalid.join(), bad).toMatch(/CROWDED_PAGE_TTL_MINUTES/);
      const o = overridesFromConfig({ ...loadApiConfig({ ...env, ...set, CROWDED_PAGE_TTL_MINUTES: '1440' }) } as never, {} as never);
      expect(o.funding).toMatchObject({ provider: 'crowded', pageTtlMinutes: 1440 });
    });

    it('C4: CROWDED_EMBED_HOSTS is optional, bare hosts apart from our own, only with Crowded funding, and the override carries it (T-2083)', () => {
      expect(loadApiConfig({ ...env, ...set }).CROWDED_EMBED_HOSTS).toBeUndefined();
      expect(overridesFromConfig(loadApiConfig({ ...env, ...set }) as never, {} as never).funding).not.toHaveProperty('embedHosts');
      const on = loadApiConfig({ ...env, ...set, CROWDED_EMBED_HOSTS: 'collect.vendor.example' });
      expect(on.CROWDED_EMBED_HOSTS).toEqual(['collect.vendor.example']);
      expect(overridesFromConfig(on as never, {} as never).funding).toMatchObject({ embedHosts: ['collect.vendor.example'] });
      for (const bad of ['https://a.example', 'a.example/x', '*.example', 'a.example,', 'A.example', 'app.example', 'collect.vendor.example,pay.example']) {
        expect(thrown(() => loadApiConfig({ ...env, ...set, CROWDED_EMBED_HOSTS: bad })).invalid.join(), bad).toMatch(/CROWDED_EMBED_HOSTS/);
      }
      expect(thrown(() => loadApiConfig({ ...env, CROWDED_EMBED_HOSTS: 'collect.vendor.example' })).invalid.join()).toMatch(/CROWDED_EMBED_HOSTS/);
    });

    it('C5: PAYMENT_RETURN_ORIGIN is optional, a bare https origin on one of our redirect hosts, only with Crowded funding (T-2096)', () => {
      for (const load of [loadApiConfig, loadWorkerConfig]) {
        for (const off of [{}, { PAYMENT_RETURN_ORIGIN: '' }]) expect(load({ ...env, ...set, ...off }).PAYMENT_RETURN_ORIGIN).toBeUndefined();
        expect(load({ ...env, ...set, PAYMENT_RETURN_ORIGIN: 'https://pay.example' }).PAYMENT_RETURN_ORIGIN).toBe('https://pay.example');
      }
      const refused = (e: Record<string, string>, value: string) => {
        const err = thrown(() => loadApiConfig({ ...env, ...e, PAYMENT_RETURN_ORIGIN: value }));
        expect(err.invalid.join(), value).toMatch(/PAYMENT_RETURN_ORIGIN/);
        expect(err.message + JSON.stringify(err.invalid), value).not.toContain(value);
      };
      for (const bad of ['pay.example', 'https://pay.example/', 'https://pay.example/payment', 'https://pay.example?a=1', 'http://pay.example', 'https://*.example', 'https://u:p@pay.example', 'https://elsewhere.test', 'https://sub.pay.example', 'https://pay.example:8443']) refused(set, bad);
      refused({}, 'https://app.example');
      refused({ PROVIDER_FUNDING: 'sim' }, 'https://app.example');
      const noHosts = thrown(() => loadApiConfig({ ...env, ...without('CROWDED_REDIRECT_HOSTS'), PAYMENT_RETURN_ORIGIN: 'https://app.example' }));
      expect(noHosts.missing).toEqual(['CROWDED_REDIRECT_HOSTS']);
    });

    it('refuses a 31-character funding key, a key shared with the member or PII keys, naming the key only', () => {
      const short = 'f'.repeat(31);
      const e = thrown(() => loadApiConfig({ ...env, ...set, CROWDED_FUNDING_HMAC_KEY: short }));
      expect(e.invalid.join()).toMatch(/CROWDED_FUNDING_HMAC_KEY/);
      expect(JSON.stringify(e.invalid) + e.message).not.toContain(short);
      expect(loadApiConfig({ ...env, ...set, CROWDED_FUNDING_HMAC_KEY: 'f'.repeat(32) }).CROWDED_FUNDING_HMAC_KEY?.reveal()).toBe('f'.repeat(32));
      expect(thrown(() => loadApiConfig({ ...env, ...set, CROWDED_FUNDING_HMAC_KEY: set.CROWDED_MEMBER_HMAC_KEY })).invalid.join()).toMatch(/CROWDED_FUNDING_HMAC_KEY/);
      expect(thrown(() => loadApiConfig({ ...env, ...set, CROWDED_FUNDING_HMAC_KEY: DATA_KEY })).invalid.join()).toMatch(/CROWDED_FUNDING_HMAC_KEY/);
    });

    it('refuses redirect hosts with a scheme, a path, a wildcard or an empty entry', () => {
      for (const bad of ['https://a.example', 'a.example/x', '*.example', 'a.example,', ',a.example', 'a.example,,b.example', 'A.example']) {
        expect(thrown(() => loadApiConfig({ ...env, ...set, CROWDED_REDIRECT_HOSTS: bad })).invalid.join(), bad).toMatch(/CROWDED_REDIRECT_HOSTS/);
      }
    });
  });

  it('takes one or two Stripe webhook secrets, as Secrets, and refuses none, three, a repeat or an empty entry', () => {
    const { choose, keys } = SETS['stripe']!;
    const one = loadApiConfig({ ...env, ...choose, ...keys });
    expect(one.STRIPE_WEBHOOK_SECRET?.map((s) => s.reveal())).toEqual(['whsec_current_do_not_print']);
    const two = loadApiConfig({ ...env, ...choose, ...keys, STRIPE_WEBHOOK_SECRET: 'whsec_new_do_not_print, whsec_old_do_not_print' });
    expect(two.STRIPE_WEBHOOK_SECRET?.map((s) => s.reveal())).toEqual(['whsec_new_do_not_print', 'whsec_old_do_not_print']);
    expect(loadWorkerConfig({ ...env, ...choose, ...keys, STRIPE_WEBHOOK_SECRET: 'a-do-not-print,b-do-not-print' }).STRIPE_WEBHOOK_SECRET).toHaveLength(2);
    for (const bad of ['a,b,c', 'a,a', 'a,', ',a', ' , ']) {
      const e = thrown(() => loadApiConfig({ ...env, ...choose, ...keys, STRIPE_WEBHOOK_SECRET: bad }));
      expect(e.invalid.join()).toMatch(/STRIPE_WEBHOOK_SECRET/);
    }
  });

  it('accepts a test-mode Stripe key only: live keys wait for the production guard, and nothing is quoted', () => {
    const { choose, keys } = SETS['stripe']!;
    for (const ok of ['sk_test_do_not_print', 'rk_test_do_not_print']) expect(() => loadApiConfig({ ...env, ...choose, ...keys, STRIPE_API_KEY: ok })).not.toThrow();
    for (const bad of ['sk_live_do_not_print', 'rk_live_do_not_print', 'pk_test_do_not_print', 'do-not-print']) {
      const e = thrown(() => loadApiConfig({ ...env, ...choose, ...keys, STRIPE_API_KEY: bad }));
      expect(e.invalid.join()).toMatch(/STRIPE_API_KEY/);
      expect(`${e.message} ${e.invalid.join()}`).not.toContain('do-not-print');
    }
  });

  it('checks the maps and addresses it can, without quoting them', () => {
    const bad: [string, Record<string, string>, string][] = [
      ['stripe', { STRIPE_PLAN_PRODUCTS: '{"club":"price_123"}' }, 'STRIPE_PLAN_PRODUCTS'],
      ['stripe', { STRIPE_PLAN_PRODUCTS: '{}' }, 'STRIPE_PLAN_PRODUCTS'],
      ['stripe', { STRIPE_PLAN_PRODUCTS: '{"__proto__":"prod_x"}' }, 'STRIPE_PLAN_PRODUCTS'],
      ['stripe', { STRIPE_PLAN_PRODUCTS: 'not json do-not-print' }, 'STRIPE_PLAN_PRODUCTS'],
      ['twilio', { TWILIO_FROM_SMS: '0501234567' }, 'TWILIO_FROM_SMS'],
      ['twilio', { TWILIO_TEMPLATES: '{"auth.otp":{"en":"only english"}}' }, 'TWILIO_TEMPLATES'],
      ['twilio', { TWILIO_TEMPLATES: '{"auth.otp":{"en":"a","he":"b","fr":"c"}}' }, 'TWILIO_TEMPLATES'],
      ['twilio', { TWILIO_TEMPLATES: '{"constructor":{"en":"a","he":"b"}}' }, 'TWILIO_TEMPLATES'],
      ['twilio', { TWILIO_TEMPLATES: '[]' }, 'TWILIO_TEMPLATES'],
      ['postmark', { POSTMARK_FROM: 'not-an-email' }, 'POSTMARK_FROM'],
      ['postmark', { POSTMARK_TEMPLATES: '{"auth.otp":{"en":"","he":"x"}}' }, 'POSTMARK_TEMPLATES'],
      ['postmark', { POSTMARK_TEMPLATES: '{"__proto__":{"en":"a","he":"b"}}' }, 'POSTMARK_TEMPLATES'],
      ['expo', { EXPO_TEMPLATES: '{"auth.otp":{"title":{"en":"a","he":"b"}}}' }, 'EXPO_TEMPLATES'],
      ['expo', { EXPO_TEMPLATES: '{"auth.otp":{"en":"a","he":"b"}}' }, 'EXPO_TEMPLATES'],
    ];
    for (const [name, patch, key] of bad) {
      const { choose, keys } = SETS[name]!;
      const e = thrown(() => loadApiConfig({ ...env, ...choose, ...keys, ...patch }));
      expect(e.invalid.join()).toMatch(new RegExp(key));
      expect(`${e.message} ${e.invalid.join()}`).not.toContain('do-not-print');
    }
  });

  it('parses the template maps into plain own-key objects', () => {
    const c = loadApiConfig({ ...env, ...SETS['twilio']!.keys, ...SETS['postmark']!.keys, ...SETS['expo']!.keys, ...SETS['stripe']!.keys });
    expect(Object.keys(c.TWILIO_TEMPLATES ?? {}).sort()).toEqual(templatesFor(copy, 'sms').sort());
    expect(c.TWILIO_TEMPLATES?.['auth.otp']).toEqual({ en: 'Code {{code}}', he: 'קוד {{code}}' });
    expect(c.POSTMARK_TEMPLATES?.['auth.otp']).toEqual({ en: 'otp-en', he: 'otp-he' });
    expect(c.EXPO_TEMPLATES?.['auth.otp']?.title.he).toBe('קוד');
    expect(c.STRIPE_PLAN_PRODUCTS).toEqual({ club: 'prod_Club123' });
  });

  it('the four choices together load for the API and the worker, and credentials print nowhere', () => {
    const all = { ...env, ...Object.assign({}, ...['stripe', 'twilio', 'postmark', 'expo'].map((n) => ({ ...SETS[n]!.choose, ...SETS[n]!.keys }))) };
    for (const load of [loadApiConfig, loadWorkerConfig]) {
      const c = load(all);
      expect([c.PROVIDER_FUNDING, c.PROVIDER_NOTIFY_SMS, c.PROVIDER_NOTIFY_EMAIL, c.PROVIDER_NOTIFY_PUSH]).toEqual(['stripe', 'twilio', 'postmark', 'expo']);
      expect(JSON.stringify(c)).not.toMatch(/do-not-print/);
      expect(String(c.TWILIO_AUTH_TOKEN)).toBe('[redacted]');
    }
  });
});

describe('AWS notification adapters: plain values, SES and End User Messaging SMS (T-1152)', () => {
  it('accepts ses and eum-sms, keeps postmark and twilio, and refuses a name it does not know', () => {
    expect(loadApiConfig({ ...env, ...SETS['ses']!.choose, ...SETS['ses']!.keys }).PROVIDER_NOTIFY_EMAIL).toBe('ses');
    expect(loadWorkerConfig({ ...env, ...SETS['eum-sms']!.choose, ...SETS['eum-sms']!.keys }).PROVIDER_NOTIFY_SMS).toBe('eum-sms');
    expect(loadApiConfig({ ...env, ...SETS['postmark']!.choose, ...SETS['postmark']!.keys }).PROVIDER_NOTIFY_EMAIL).toBe('postmark');
    expect(loadApiConfig({ ...env, ...SETS['twilio']!.choose, ...SETS['twilio']!.keys }).PROVIDER_NOTIFY_SMS).toBe('twilio');
    expect(thrown(() => loadApiConfig({ ...env, PROVIDER_NOTIFY_EMAIL: 'eum-sms' })).invalid.join()).toMatch(/PROVIDER_NOTIFY_EMAIL/);
    expect(thrown(() => loadApiConfig({ ...env, PROVIDER_NOTIFY_SMS: 'ses' })).invalid.join()).toMatch(/PROVIDER_NOTIFY_SMS/);
  });

  it('the configuration set is optional: never reported missing, accepted alone and while the port stays on sim', () => {
    for (const [name, key, value] of [['ses', 'SES_CONFIGURATION_SET', 'zuz-email'], ['eum-sms', 'EUM_CONFIGURATION_SET', 'zuz-sms']] as const) {
      const { choose, keys } = SETS[name]!;
      expect(loadApiConfig({ ...env, ...choose, ...keys })[key]).toBeUndefined();
      expect(loadApiConfig({ ...env, ...choose, ...keys, [key]: value })[key]).toBe(value);
      expect(loadApiConfig({ ...env, [key]: value })[key]).toBe(value);
      expect(thrown(() => loadApiConfig({ ...env, ...choose, [key]: value })).missing).toEqual(Object.keys(keys));
    }
  });

  it('the AWS sets are plain strings, not Secrets, and print as themselves', () => {
    const c = loadApiConfig({ ...env, ...SETS['ses']!.choose, ...SETS['ses']!.keys, ...SETS['eum-sms']!.choose, ...SETS['eum-sms']!.keys });
    expect(c.SES_REGION).toBe('il-central-1');
    expect(c.EUM_ORIGINATION_IDENTITY).toBe('pool-0123456789abcdef');
    expect(c.SES_TEMPLATES?.['auth.otp']?.he).toEqual({ subject: 'קוד', html: '<p>{{code}}</p>' });
    expect(c.SES_TEMPLATES?.['auth.otp']?.en.text).toBe('{{code}}');
    expect(c.EUM_SMS_TEMPLATES?.['auth.otp']).toEqual({ en: 'Code {{code}}', he: 'קוד {{code}}' });
    expect(Object.getPrototypeOf(c.SES_TEMPLATES)).toBeNull();
  });

  it('checks the values it can, naming the key and quoting nothing', () => {
    const bad: [string, Record<string, string>, string][] = [
      ['ses', { SES_REGION: 'Israel' }, 'SES_REGION'],
      ['ses', { SES_FROM: 'not an address do-not-print' }, 'SES_FROM'],
      ['ses', { SES_FROM: 'a@b.example\r\nBcc: x@y.example' }, 'SES_FROM'],
      ['ses', { SES_FROM: 'x@y.co;' }, 'SES_FROM'],
      ['ses', { SES_FROM: 'a@b.co,c.de' }, 'SES_FROM'],
      ['ses', { SES_FROM: 'a@b.co;c@d.co' }, 'SES_FROM'],
      ['ses', { SES_FROM: '"a"@b.co' }, 'SES_FROM'],
      ['ses', { SES_FROM: 'a@b.co\u0000' }, 'SES_FROM'],
      ['ses', { SES_FROM: 'a@b\u0007.co' }, 'SES_FROM'],
      ['ses', { SES_FROM: 'Zuz <a@b.co,c@d.co>' }, 'SES_FROM'],
      ['ses', { SES_FROM: 'Zuz <a@b.co;>' }, 'SES_FROM'],
      ['ses', { SES_FROM: 'Zuz <"a"@b.co>' }, 'SES_FROM'],
      ['ses', { SES_FROM: 'Zuz <a@b.co\u0001>' }, 'SES_FROM'],
      ['ses', { SES_FROM: 'Ke"sher <a@b.co>' }, 'SES_FROM'],
      ['ses', { SES_FROM: 'Ke,sher <a@b.co>' }, 'SES_FROM'],
      ['ses', { SES_FROM: 'Ke\r\nBcc: x@y.co <a@b.co>' }, 'SES_FROM'],
      ['ses', { SES_FROM: 'קשר\u0000 <a@b.co>' }, 'SES_FROM'],
      ['ses', { SES_CONFIGURATION_SET: 'has space do-not-print' }, 'SES_CONFIGURATION_SET'],
      ['ses', { SES_TEMPLATES: '{"auth.otp":{"en":{"subject":"s","html":"h"}}}' }, 'SES_TEMPLATES'], // no he
      ['ses', { SES_TEMPLATES: '{"auth.otp":{"he":{"subject":"s","html":"h"}}}' }, 'SES_TEMPLATES'], // no en
      ['ses', { SES_TEMPLATES: '{"auth.otp":{"en":{"subject":"s","html":"h"},"he":{"subject":"","html":"h"}}}' }, 'SES_TEMPLATES'],
      ['ses', { SES_TEMPLATES: '{"auth.otp":{"en":{"subject":"s","html":"h","cc":"x"},"he":{"subject":"s","html":"h"}}}' }, 'SES_TEMPLATES'],
      ['ses', { SES_TEMPLATES: '{"__proto__":{"en":{"subject":"s","html":"h"},"he":{"subject":"s","html":"h"}}}' }, 'SES_TEMPLATES'],
      ['ses', { SES_TEMPLATES: 'not json do-not-print' }, 'SES_TEMPLATES'],
      ['eum-sms', { EUM_REGION: 'us_east_1' }, 'EUM_REGION'],
      ['eum-sms', { EUM_ORIGINATION_IDENTITY: 'has space do-not-print' }, 'EUM_ORIGINATION_IDENTITY'],
      ['eum-sms', { EUM_CONFIGURATION_SET: 'has space do-not-print' }, 'EUM_CONFIGURATION_SET'],
      ['eum-sms', { EUM_SMS_TEMPLATES: '{"auth.otp":{"en":"only english"}}' }, 'EUM_SMS_TEMPLATES'],
      ['eum-sms', { EUM_SMS_TEMPLATES: '{"auth.otp":{"he":"only hebrew"}}' }, 'EUM_SMS_TEMPLATES'],
      ['eum-sms', { EUM_SMS_TEMPLATES: '{"constructor":{"en":"a","he":"b"}}' }, 'EUM_SMS_TEMPLATES'],
    ];
    for (const [name, patch, key] of bad) {
      const { choose, keys } = SETS[name]!;
      const e = thrown(() => loadApiConfig({ ...env, ...choose, ...keys, ...patch }));
      expect(e.invalid.join(), `${name} ${key}`).toMatch(new RegExp(`${key}:`));
      expect(`${e.message} ${e.invalid.join()}`).not.toContain('do-not-print');
    }
    expect(() => loadApiConfig({ ...env, ...SETS['ses']!.choose, ...SETS['ses']!.keys, SES_FROM: 'club@zuz.example' })).not.toThrow();
  });

  it('accepts a bare SES_FROM, "Name <address>" and a Hebrew display name (the adapter encodes it, T-1170)', () => {
    for (const from of ['club@zuz.example', 'Zuz <club@zuz.example>', 'קשר מועדון <club@zuz.example>', 'קשר <club@zuz.example>']) {
      const c = loadApiConfig({ ...env, ...SETS['ses']!.choose, ...SETS['ses']!.keys, SES_FROM: from });
      expect(c.SES_FROM).toBe(from);
    }
  });

  it('refuses a template map over about 8 KB at boot, naming the key and never the copy', () => {
    const filler = (bytes: number) => 'x'.repeat(bytes);
    const ses = (html: string) => mapOf('email', { en: { subject: 's', html: 'h' }, he: { subject: 's', html: 'h' } }, { 'auth.otp': { en: { subject: 's', html }, he: { subject: 's', html } } });
    const sms = (body: string) => mapOf('sms', { en: 't', he: 't' }, { 'auth.otp': { en: body, he: body } });
    const under = { SES_TEMPLATES: ses(filler(3_500)), EUM_SMS_TEMPLATES: sms(filler(3_500)) };
    const over = { SES_TEMPLATES: ses(filler(4_500)), EUM_SMS_TEMPLATES: sms(filler(4_500)) };
    for (const [name, key] of [['ses', 'SES_TEMPLATES'], ['eum-sms', 'EUM_SMS_TEMPLATES']] as const) {
      const { choose, keys } = SETS[name]!;
      const u = under[key];
      const o = over[key];
      expect(Buffer.byteLength(u)).toBeLessThan(8_192);
      expect(Buffer.byteLength(o)).toBeGreaterThan(8_192);
      expect(() => loadApiConfig({ ...env, ...choose, ...keys, [key]: u })).not.toThrow();
      const e = thrown(() => loadWorkerConfig({ ...env, ...choose, ...keys, [key]: o }));
      expect(e.invalid.join()).toMatch(new RegExp(`${key}: .*8192`));
      expect(`${e.message} ${e.invalid.join()}`).not.toContain('xxxx');
    }
    // Hebrew counts in bytes (two per letter), as ECS sees it.
    const he = 'ש'.repeat(2_200);
    expect(Buffer.byteLength(sms(he))).toBeGreaterThan(8_192);
    expect(thrown(() => loadApiConfig({ ...env, ...SETS['eum-sms']!.choose, ...SETS['eum-sms']!.keys, EUM_SMS_TEMPLATES: sms(he) })).invalid.join()).toMatch(/EUM_SMS_TEMPLATES/);
  });

  it('every choice together loads for the API and the worker', () => {
    const all = { ...env, ...Object.assign({}, ...['stripe', 'twilio', 'ses', 'expo'].map((n) => ({ ...SETS[n]!.choose, ...SETS[n]!.keys }))), ...SETS['eum-sms']!.choose, ...SETS['eum-sms']!.keys };
    for (const load of [loadApiConfig, loadWorkerConfig]) expect([load(all).PROVIDER_NOTIFY_SMS, load(all).PROVIDER_NOTIFY_EMAIL]).toEqual(['eum-sms', 'ses']);
  });
});

describe('simulators in production (T-0043)', () => {
  it('boots in prod with the simulator label; the guard, not the label, decides', () => {
    expect(loadApiConfig({ ...env, APP_ENV: 'prod' }).PROVIDER_MODE_DEFAULT).toBe('sim');
  });

  it('names every port that stays on a simulator while a flag it gates is on', () => {
    const on = new Set(['card.virtual', 'fx.enabled']);
    const modes: Record<string, 'sim' | 'sandbox'> = { 'card-issuing': 'sim', fx: 'sim', payout: 'sandbox' };
    const found = simulatorFlagViolations((cap) => modes[cap], (k) => on.has(k));
    expect(found).toEqual([
      { port: 'card-issuing', flag: 'card.virtual' },
      { port: 'fx', flag: 'fx.enabled' },
    ]);
  });

  // T-1520: the recon-only flag reads institution-banking, so a simulator there is refused in prod while it alone is on.
  it('R8: institutions.usBankingRecon is gated on the institution-banking port, in the order written', () => {
    expect(PORT_FLAGS['institution-banking']).toEqual(['institutions.usBanking', 'institutions.usBankingRecon', 'institutions.deposits', 'institutions.money', 'institutions.perDiemFunding']);
    expect(simulatorFlagViolations((cap) => (cap === 'institution-banking' ? 'sim' : 'sandbox'), (k) => k === 'institutions.usBankingRecon')).toEqual([{ port: 'institution-banking', flag: 'institutions.usBankingRecon' }]);
  });

  // T-2305: funding per-diems is money at the institution's bank, so production refuses it on a simulator.
  it('TST-INS-029: institutions.perDiemFunding is gated on the institution-banking port', () => {
    const found = (mode: string) => simulatorFlagViolations((cap) => (cap === 'institution-banking' ? mode : 'sandbox'), (k) => k === 'institutions.perDiemFunding');
    expect(found('sim')).toEqual([{ port: 'institution-banking', flag: 'institutions.perDiemFunding' }]);
    expect(found('sandbox')).toEqual([]);
  });

  // T-1820: the outbound webhooks flag is gated on the events port.
  it('gates on the events port exactly the flags the catalogue lists for it, and names the pair only while the port is sim and the flag is on', () => {
    expect(PORT_FLAGS['events']).toEqual(PORTS.find((p) => p.capability === 'events')!.flags);
    const found = (mode: string, on: boolean) => simulatorFlagViolations((cap) => (cap === 'events' ? mode : 'sandbox'), (k) => on && k === 'webhooks.outbound');
    expect(found('sim', true)).toEqual([{ port: 'events', flag: 'webhooks.outbound' }]);
    expect(found('sim', false)).toEqual([]);
    expect(found('sandbox', true)).toEqual([]);
  });

  it('allows a simulator whose flags are all off, and a vendor-bound port whatever its flags', () => {
    expect(simulatorFlagViolations(() => 'sim', () => false)).toEqual([]);
    expect(simulatorFlagViolations(() => 'sandbox', () => true)).toEqual([]);
  });

  it('refuses to boot, naming the port and the flag', () => {
    expect(() => assertNoLiveFlagOnSimulator([{ port: 'payout', flag: 'payouts.nium' }])).toThrow(/payout.*payouts\.nium/);
    expect(() => assertNoLiveFlagOnSimulator([])).not.toThrow();
  });

  it('the auth port, which has no flag, is refused as a simulator and allowed once bound to anything else (T-1176)', () => {
    expect('auth' in PORT_FLAGS).toBe(false);
    expect(() => assertAuthNotSimulated((p) => (p === 'auth' ? 'sim' : 'live'), 'IL')).toThrow(/^Production refuses to start: port auth \(IL\) is a simulator.*fixed one-time code/);
    expect(() => assertAuthNotSimulated(() => 'sim', 'US')).toThrow(/port auth \(US\)/);
    expect(() => assertAuthNotSimulated((p) => (p === 'auth' ? 'sandbox' : 'sim'), 'US')).not.toThrow();
    expect(() => assertAuthNotSimulated((p) => (p === 'auth' ? 'live' : 'sim'), 'US')).not.toThrow();
    expect(() => assertAuthNotSimulated(() => undefined, 'US')).not.toThrow();
  });

  it('every gated flag is in config/flags.json and every port is a simulator capability', async () => {
    const flags = (JSON.parse(readFileSync(new URL('../../../config/flags.json', import.meta.url), 'utf8')) as { key: string }[]).map((f) => f.key);
    const caps = Object.keys(new SimulatorHost().simulators);
    for (const [port, gated] of Object.entries(PORT_FLAGS)) {
      expect(caps).toContain(port);
      for (const f of gated) expect(flags).toContain(f);
    }
  });
});

// T-1118 (TST-AUTH-008): the per-institution WorkOS record and the staff alert mailbox are configuration, validated at boot.
describe('org SSO directories and staff alert email (T-1118)', () => {
  const BEARER_A = 'scim-bearer-AAAA-do-not-print';
  const BEARER_B = 'scim-bearer-BBBB-do-not-print';
  const rec = (org: string, dir: string | undefined, bearer: string) => ({ workosOrganizationId: org, ...(dir ? { directoryId: dir } : {}), scimBearer: bearer });
  const one = { ohr: rec('org_01AAA', 'directory_01AAA', BEARER_A) };
  const two = { ohr: rec('org_01AAA', 'directory_01AAA', BEARER_A), ner: rec('org_01BBB', 'directory_01BBB', BEARER_B) };
  const withRecord = (r: unknown) => ({ ...env, ORG_SSO_DIRECTORIES: JSON.stringify(r) });

  it('no key means no record and no builder output: exactly today\'s behaviour', () => {
    const c = loadApiConfig(env);
    expect(c.ORG_SSO_DIRECTORIES).toBeUndefined();
    expect(c.STAFF_ALERT_EMAIL).toBeUndefined();
    expect(buildOrgSso(c)).toBeUndefined();
    const overrides = { orgIdp: undefined };
    expect(wireOrgSso(c, overrides)).toEqual({ overrides });
  });

  it('one record becomes the adapter\'s orgs and the app\'s orgIdp.orgs, from one function, and the record stays a Secret', () => {
    const c = loadApiConfig({ ...withRecord(two), STAFF_ALERT_EMAIL: 'ops@zuz.example' });
    expect(c.ORG_SSO_DIRECTORIES).toBeInstanceOf(Secret);
    expect(JSON.stringify(c)).not.toContain(BEARER_A);
    const sso = buildOrgSso(c)!;
    expect(Object.keys(sso.adapterOrgs)).toEqual(['ohr', 'ner']);
    expect(sso.adapterOrgs['ohr']).toEqual(two.ohr);
    expect(sso.orgIdp).toEqual({ orgs: { ohr: { directoryId: 'directory_01AAA', scimBearer: BEARER_A }, ner: { directoryId: 'directory_01BBB', scimBearer: BEARER_B } }, staffAlertEmail: 'ops@zuz.example' });
    const w = wireOrgSso(c, { orgIdp: { provider: 'workos', orgs: undefined } });
    expect(w.overrides.orgIdp!.orgs).toEqual(sso.adapterOrgs);
    expect(loadWorkerConfig(withRecord(one)).ORG_SSO_DIRECTORIES).toBeInstanceOf(Secret);
  });

  it('a directory id or a WorkOS organisation id claimed by two institutions refuses, naming the keys and never a value', () => {
    for (const [bad, field] of [
      [{ ...two, ner: rec('org_01BBB', 'directory_01AAA', BEARER_B) }, 'directoryId'],
      [{ ...two, ner: rec('org_01AAA', 'directory_01BBB', BEARER_B) }, 'workosOrganizationId'],
    ] as const) {
      for (const load of [loadApiConfig, loadWorkerConfig]) {
        const e = thrown(() => load(withRecord(bad)));
        const text = `${e.message} ${e.invalid.join(' ')}`;
        expect(text).toContain('ORG_SSO_DIRECTORIES');
        expect(text).toContain(`institutions ohr and ner claim the same ${field}`);
        for (const v of ['org_01AAA', 'directory_01AAA', 'org_01BBB', BEARER_A, BEARER_B]) expect(text).not.toContain(v);
      }
    }
  });

  it('malformed input is refused without echoing it; a record with no directory yet is allowed', () => {
    const cases: unknown[] = [[], 'x', { ohr: { ...one.ohr, scimBearer: 'short' } }, { ohr: { ...one.ohr, extra: 1 } }, { ohr: { ...one.ohr, workosOrganizationId: 'directory_01AAA' } }, { 'bad key!': one.ohr }, { ohr: 7 }];
    for (const bad of cases) {
      const e = thrown(() => loadApiConfig(withRecord(bad)));
      expect(e.invalid.join(' ')).toContain('ORG_SSO_DIRECTORIES');
      expect(e.message).not.toContain(BEARER_A);
      expect(e.message).not.toContain('bad key!');
    }
    const notJson = thrown(() => loadApiConfig({ ...env, ORG_SSO_DIRECTORIES: `{"ohr": ${BEARER_A}` }));
    expect(notJson.message).not.toContain(BEARER_A);
    expect(loadApiConfig(withRecord({ ohr: rec('org_01AAA', undefined, BEARER_A) })).ORG_SSO_DIRECTORIES).toBeInstanceOf(Secret);
  });

  it('STAFF_ALERT_EMAIL is one mailbox: a list, a display name, whitespace or a header injection is refused', () => {
    expect(loadApiConfig({ ...env, STAFF_ALERT_EMAIL: 'staff-alerts@zuz.example' }).STAFF_ALERT_EMAIL).toBe('staff-alerts@zuz.example');
    for (const bad of ['a@b.co,c@d.co', 'Ops <ops@zuz.example>', 'ops@zuz.example\r\nBcc: x@y.zz', 'ops', 'ops@zuz', 'ops@zuz.example\u0000', 'ops\u0007@zuz.example']) {
      expect(thrown(() => loadApiConfig({ ...env, STAFF_ALERT_EMAIL: bad })).invalid.join(' '), JSON.stringify(bad)).toContain('STAFF_ALERT_EMAIL');
    }
    const e = buildOrgSso(loadApiConfig({ ...env, STAFF_ALERT_EMAIL: 'ops@zuz.example' }))!;
    expect(e).toEqual({ adapterOrgs: {}, orgIdp: { orgs: {}, staffAlertEmail: 'ops@zuz.example' } });
  });

  it('a shared SCIM bearer and ids that differ only by case are duplicates too, reported without any value', () => {
    for (const [bad, text] of [
      [{ ...two, ner: rec('org_01BBB', 'directory_01BBB', BEARER_A) }, 'institutions ohr and ner claim the same scimBearer'],
      [{ ...two, ner: rec('org_01aaa', 'directory_01BBB', BEARER_B) }, 'institutions ohr and ner claim the same workosOrganizationId'],
      [{ ...two, ner: rec('org_01BBB', 'directory_01aaa', BEARER_B) }, 'institutions ohr and ner claim the same directoryId'],
      [{ ohr: two.ohr, OHR: two.ner }, 'institutions ohr and OHR claim the same institution id'],
    ] as const) {
      for (const load of [loadApiConfig, loadWorkerConfig]) {
        const e = thrown(() => load(withRecord(bad)));
        const msg = `${e.message} ${e.invalid.join(' ')}`;
        expect(msg).toContain(text);
        for (const v of [BEARER_A, BEARER_B, 'org_01', 'irectory_01']) expect(msg).not.toContain(v);
      }
    }
  });

  it('wireOrgSso refuses a hand-built divergent adapter side (the check is partly structural, a guard against a future refactor)', () => {
    const c = loadApiConfig(withRecord(one));
    // an override that already carries an orgs of its own is replaced by the built one, so agreement holds; the check itself still fails on a divergent pair
    expect(wireOrgSso(c, { orgIdp: { orgs: { ohr: rec('org_01ZZZ', 'directory_01ZZZ', BEARER_B) } } }).overrides.orgIdp!.orgs).toEqual(buildOrgSso(c)!.adapterOrgs);
    expect(() => assertOrgSsoAgreement({ ohr: { directoryId: 'directory_01ZZZ', scimBearer: BEARER_A } }, buildOrgSso(c)!.orgIdp.orgs)).toThrow(/ohr: directoryId differs/);
  });

  it('the agreement check refuses a divergence between the adapter and the app, naming institution and field only', () => {
    const app = { ohr: { directoryId: 'directory_01AAA', scimBearer: BEARER_A } };
    expect(() => assertOrgSsoAgreement({ ...app }, { ...app })).not.toThrow();
    expect(() => assertOrgSsoAgreement(undefined, undefined)).not.toThrow();
    const bad: [Record<string, { directoryId?: string; scimBearer: string }> | undefined, RegExp][] = [
      [{ ohr: { directoryId: 'directory_01ZZZ', scimBearer: BEARER_A } }, /ohr: directoryId differs/],
      [{ ohr: { directoryId: 'directory_01AAA', scimBearer: BEARER_B } }, /ohr: scimBearer differs/],
      [{}, /ohr is in orgIdp.orgs but not in the WorkOS adapter/],
      [undefined, /PROVIDER_ORG_IDP=workos/],
      [{ ...app, ner: { scimBearer: BEARER_B } }, /ner is in the WorkOS adapter but not in orgIdp.orgs/],
    ];
    for (const [adapter, re] of bad) {
      let msg = '';
      try { assertOrgSsoAgreement(adapter, app); } catch (e) { msg = (e as Error).message; }
      expect(msg).toMatch(re);
      for (const v of [BEARER_A, BEARER_B, 'directory_01']) expect(msg).not.toContain(v);
    }
    // a record with no WorkOS adapter bound (the simulator) is the same divergence, so the boot refuses rather than goes quietly inert
    expect(() => wireOrgSso(loadApiConfig(withRecord(one)), {} as { orgIdp?: undefined })).toThrow(/refusing to boot/);
  });
});

// T-1192 (REQ-INS-028, TST-INS-028): the per-diem and card adapters are chosen by PROVIDER_MEMBER_ACCOUNT over the existing Crowded URL and token.
describe('Crowded per-diem and card binding (T-1192, TST-INS-028)', () => {
  const HMAC = 'member-hmac-key-do-not-print-0123456789';
  const member = { PROVIDER_MEMBER_ACCOUNT: 'crowded', CROWDED_BASE_URL: 'https://sandbox-api.crowdedfinance.com/api/v1', CROWDED_API_TOKEN: TOKEN, CROWDED_WEBHOOK_SECRETS: WH_SECRET, CROWDED_MEMBER_HMAC_KEY: HMAC };

  it('defaults to the simulator and needs no key', () => {
    expect(loadApiConfig(env).PROVIDER_MEMBER_ACCOUNT).toBe('sim');
    expect(loadWorkerConfig(env).PROVIDER_MEMBER_ACCOUNT).toBe('sim');
    expect(loadApiConfig(env).CROWDED_MEMBER_HMAC_KEY).toBeUndefined();
  });

  it('reads the set in both processes; CROWDED_BINDING stays sandbox unless live is set, and is not part of the set', () => {
    for (const load of [loadApiConfig, loadWorkerConfig]) {
      const c = load({ ...env, ...member });
      expect(c.PROVIDER_MEMBER_ACCOUNT).toBe('crowded');
      expect(c.CROWDED_API_TOKEN?.reveal()).toBe(TOKEN);
      expect(c.CROWDED_MEMBER_HMAC_KEY).toBeInstanceOf(Secret);
      expect(c.CROWDED_BINDING).toBe('sandbox');
      expect(load({ ...env, ...member, CROWDED_BINDING: 'live' }).CROWDED_BINDING).toBe('live');
    }
  });

  it('a missing URL or token crashes the boot, named, with no fallback', () => {
    for (const key of ['CROWDED_BASE_URL', 'CROWDED_API_TOKEN', 'CROWDED_MEMBER_HMAC_KEY']) {
      const partial: Record<string, string> = { ...member };
      delete partial[key];
      expect(thrown(() => loadApiConfig({ ...env, ...partial })).missing).toEqual([key]);
      expect(thrown(() => loadWorkerConfig({ ...env, ...partial })).missing).toEqual([key]);
    }
    expect(thrown(() => loadApiConfig({ ...env, PROVIDER_MEMBER_ACCOUNT: 'crowded' })).missing).toEqual(['CROWDED_BASE_URL', 'CROWDED_API_TOKEN', 'CROWDED_MEMBER_HMAC_KEY']);
  });

  it('a Crowded URL and token set for banking alone do not demand the member key', () => {
    expect(loadApiConfig({ ...env, ...crowded }).PROVIDER_MEMBER_ACCOUNT).toBe('sim');
  });

  it('refuses a short key, an unknown provider and a base URL that is not https, never quoting a value', () => {
    const short = thrown(() => loadApiConfig({ ...env, ...member, CROWDED_MEMBER_HMAC_KEY: 'too-short' }));
    expect(short.invalid.join()).toMatch(/CROWDED_MEMBER_HMAC_KEY/);
    expect(JSON.stringify(short.invalid) + short.message).not.toContain('too-short');
    expect(thrown(() => loadApiConfig({ ...env, PROVIDER_MEMBER_ACCOUNT: 'stripe' })).invalid.join()).toMatch(/PROVIDER_MEMBER_ACCOUNT/);
    expect(thrown(() => loadApiConfig({ ...env, ...member, CROWDED_BASE_URL: 'http://crowded.example' })).invalid.join()).toMatch(/CROWDED_BASE_URL/);
  });
});

// T-1212 (TST-AUTH-001, TST-AUTH-002): the passkey leg's provider choice, rpId and origins, with the per-environment rpId rule.
describe('passkey provider, rpId and origins (T-1212)', () => {
  const HASH = 'A'.repeat(43);
  const web = { PROVIDER_AUTH_PASSKEY: 'webauthn', AUTH_RP_ID: 'zuzime.test', AUTH_ORIGINS: 'https://zuzime.test' };
  const STAGING = { ...env, APP_ENV: 'staging' };
  const PROD = { ...env, APP_ENV: 'prod' };
  const keyIssues = (e: ConfigError, key: string) => e.invalid.filter((m) => m.startsWith(`${key}:`)).join('\n');

  it('(a) defaults to sim and needs no key; a stray rpId or origin list under sim is a boot error naming the key', () => {
    const c = loadApiConfig(env);
    expect(c.PROVIDER_AUTH_PASSKEY).toBe('sim');
    expect(c.AUTH_RP_ID).toBeUndefined();
    expect(loadWorkerConfig(env).PROVIDER_AUTH_PASSKEY).toBe('sim');
    expect(thrown(() => loadApiConfig({ ...env, PROVIDER_AUTH_PASSKEY: 'passkeys' })).invalid.join()).toMatch(/PROVIDER_AUTH_PASSKEY/);
    for (const e of [env, STAGING, PROD]) {
      expect(keyIssues(thrown(() => loadApiConfig({ ...e, AUTH_RP_ID: 'zuzime.test' })), 'AUTH_RP_ID')).toContain('PROVIDER_AUTH_PASSKEY is sim');
      expect(keyIssues(thrown(() => loadApiConfig({ ...e, AUTH_ORIGINS: 'https://zuzime.test' })), 'AUTH_ORIGINS')).toContain('PROVIDER_AUTH_PASSKEY is sim');
      expect(() => loadApiConfig({ ...e, PROVIDER_AUTH_PASSKEY: 'sim', AUTH_RP_ID: 'zuzime.test' })).toThrow(ConfigError);
    }
    expect(authPasskeyConfig(c)).toBeUndefined();
  });

  it('(b) webauthn needs both keys, for the API and the worker; either missing is a ConfigError naming it', () => {
    expect(() => loadApiConfig({ ...env, ...web })).not.toThrow();
    expect(() => loadWorkerConfig({ ...env, ...web })).not.toThrow();
    expect(thrown(() => loadApiConfig({ ...env, PROVIDER_AUTH_PASSKEY: 'webauthn' })).missing).toEqual(['AUTH_RP_ID', 'AUTH_ORIGINS']);
    expect(thrown(() => loadApiConfig({ ...env, ...web, AUTH_RP_ID: undefined })).missing).toEqual(['AUTH_RP_ID']);
    expect(thrown(() => loadWorkerConfig({ ...env, ...web, AUTH_ORIGINS: undefined })).missing).toEqual(['AUTH_ORIGINS']);
    // reported alongside another problem, not behind it
    const { MARKET: _m, ...noMarket } = env;
    expect(thrown(() => loadApiConfig({ ...noMarket, ...web, AUTH_ORIGINS: undefined })).missing).toEqual(['MARKET', 'AUTH_ORIGINS']);
  });

  it('(c) staging takes exactly staging.zuzime.com and prod exactly zuzime.com; each is refused in the other and in development, preview and test', () => {
    const origins = (host: string) => ({ AUTH_ORIGINS: `https://${host}` });
    for (const [e, host] of [[STAGING, 'staging.zuzime.com'], [PROD, 'zuzime.com']] as const) {
      const c = loadApiConfig({ ...e, PROVIDER_AUTH_PASSKEY: 'webauthn', AUTH_RP_ID: host, ...origins(host) });
      expect(authPasskeyConfig(c)).toEqual({ provider: 'webauthn', rpId: host, origins: [`https://${host}`] });
    }
    for (const [e, host] of [[STAGING, 'zuzime.com'], [PROD, 'staging.zuzime.com'], [STAGING, 'zuzime.test'], [PROD, 'app.zuzime.com'], [STAGING, 'x.staging.zuzime.com']] as const) {
      const err = thrown(() => loadApiConfig({ ...e, PROVIDER_AUTH_PASSKEY: 'webauthn', AUTH_RP_ID: host, ...origins(host) }));
      expect(keyIssues(err, 'AUTH_RP_ID')).toMatch(/must be exactly (staging\.zuzime\.com|zuzime\.com) in (staging|prod)/);
      expect(keyIssues(err, 'AUTH_ORIGINS')).toBe(''); // the origins have nothing sound to be compared with
    }
    for (const appEnv of ['development', 'preview', 'test']) {
      for (const host of ['zuzime.com', 'staging.zuzime.com']) {
        const err = thrown(() => loadApiConfig({ ...env, APP_ENV: appEnv, PROVIDER_AUTH_PASSKEY: 'webauthn', AUTH_RP_ID: host, ...origins(host) }));
        expect(keyIssues(err, 'AUTH_RP_ID'), `${appEnv} ${host}`).toContain(`refused in ${appEnv}`);
      }
      for (const host of ['zuzime.test', 'localhost', 'app.zuzime.com', 'preview.zuzime.com']) {
        expect(authPasskeyConfig(loadApiConfig({ ...env, APP_ENV: appEnv, PROVIDER_AUTH_PASSKEY: 'webauthn', AUTH_RP_ID: host, ...origins(host) }))?.rpId).toBe(host);
      }
    }
  });

  it('refuses an rpId that is not a lower-case host, without printing it', () => {
    for (const bad of ['https://zuzime.com', 'zuzime.com:443', 'zuzime.com/', '*.zuzime.com', 'Zuzime.com', 'zuzime.com.', '127.0.0.1', 'a b.com', '-a.com']) {
      const err = thrown(() => loadApiConfig({ ...env, ...web, AUTH_RP_ID: bad }));
      expect(keyIssues(err, 'AUTH_RP_ID'), bad).not.toBe('');
      expect(`${err.message} ${err.invalid.join()}`).not.toContain(bad);
    }
  });

  it('an empty AUTH_RP_ID is a missing one', () => {
    expect(thrown(() => loadApiConfig({ ...env, ...web, AUTH_RP_ID: '' })).missing).toContain('AUTH_RP_ID');
  });

  it('(d) AUTH_ORIGINS is a list of https://<rpId>, https://<host under rpId> and Android key-hash origins', () => {
    const ok = (list: string) => loadApiConfig({ ...env, ...web, AUTH_ORIGINS: list });
    expect(authPasskeyConfig(ok(`https://zuzime.test,https://app.zuzime.test,android:apk-key-hash:${HASH}`))?.origins).toEqual(['https://zuzime.test', 'https://app.zuzime.test', `android:apk-key-hash:${HASH}`]);
    expect(authPasskeyConfig(ok(`android:apk-key-hash:${'a-_9'.repeat(10)}abc`))?.origins).toHaveLength(1);
    // staging and prod: an https origin is exactly https://<rpId>; an Android origin is still allowed
    for (const [e, host] of [[STAGING, 'staging.zuzime.com'], [PROD, 'zuzime.com']] as const) {
      const base = { ...e, PROVIDER_AUTH_PASSKEY: 'webauthn', AUTH_RP_ID: host };
      expect(authPasskeyConfig(loadApiConfig({ ...base, AUTH_ORIGINS: `https://${host},android:apk-key-hash:${HASH}` }))?.origins).toHaveLength(2);
      expect(keyIssues(thrown(() => loadApiConfig({ ...base, AUTH_ORIGINS: `https://${host},https://app.${host}` })), 'AUTH_ORIGINS')).toContain('entry 2 must be exactly https://<AUTH_RP_ID>');
    }
    const bad: [string, string][] = [
      ['http://zuzime.test', 'entry 1 must be https, not http'],
      ['https://zuzime.test,https://zuzime.test:8443', 'entry 2 must be a bare https host'],
      ['https://zuzime.test/path', 'entry 1 must be a bare https host'],
      ['https://zuzime.test?x=1', 'entry 1 must be a bare https host'],
      ['https://zuzime.test/', 'entry 1 must be a bare https host'],
      ['https://u@zuzime.test', 'entry 1 must be a bare https host'],
      ['https://*.zuzime.test', 'entry 1 must not contain a wildcard'],
      ['https://zuzime.test,https://zuzime.test', 'entry 2 repeats an earlier entry'],
      ['https://zuzime.test,https://other.example', 'entry 2 must be https://<AUTH_RP_ID> or a host under it'],
      ['https://evilzuzime.test', 'entry 1 must be https://<AUTH_RP_ID> or a host under it'],
      ['https://Zuzime.test', 'entry 1 must be a lower-case https host'],
      ['zuzime.test', 'entry 1 must be an https origin'],
      ['https://zuzime.test,', 'entry 2 is empty'],
      ['android:apk-key-hash:short', 'entry 1 must be android:apk-key-hash:'],
      [`android:apk-key-hash:${'A'.repeat(44)}`, 'entry 1 must be android:apk-key-hash:'],
      [`android:apk-key-hash:${'A'.repeat(42)}=`, 'entry 1 must be android:apk-key-hash:'],
      [`android:apk-key-hash:${HASH},android:apk-key-hash:${HASH}`, 'entry 2 repeats an earlier entry'],
    ];
    for (const [list, message] of bad) {
      const err = thrown(() => ok(list));
      expect(keyIssues(err, 'AUTH_ORIGINS'), list).toContain(message);
      expect(`${err.message} ${err.invalid.join()}`, list).not.toContain(HASH);
      expect(`${err.message} ${err.invalid.join()}`, list).not.toContain('other.example');
    }
  });

  it('(e) exposes authPasskey as parsed, frozen config for the adapter, and nothing while sim', () => {
    const c = loadApiConfig({ ...env, ...web, AUTH_ORIGINS: ' https://zuzime.test , https://app.zuzime.test ' });
    const a = authPasskeyConfig(c);
    expect(a).toEqual({ provider: 'webauthn', rpId: 'zuzime.test', origins: ['https://zuzime.test', 'https://app.zuzime.test'] });
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a?.origins)).toBe(true);
    expect(authPasskeyConfig(loadWorkerConfig(env))).toBeUndefined();
  });
});

// T-1195 (TST-FX-005, config half): which FX providers run is plain config; nothing defaults and nothing falls back.
describe('FX_PROVIDERS and FX_PROVIDER_MODE (T-1195)', () => {
  it('both unset is today: no choice', () => {
    expect(parseFxProviders(undefined, undefined)).toBeUndefined();
    expect(loadApiConfig(env)).not.toHaveProperty('FX_PROVIDERS');
  });

  it('reads the names in the order given, the first being the primary', () => {
    expect(parseFxProviders('crowded-ils,currencycloud', 'primary_fallback')).toEqual({ names: ['crowded-ils', 'currencycloud'], mode: 'primary_fallback' });
    expect(parseFxProviders('currencycloud, crowded-ils', 'primary_fallback')?.names).toEqual(['currencycloud', 'crowded-ils']);
    expect(parseFxProviders('currencycloud', 'exclusive')).toEqual({ names: ['currencycloud'], mode: 'exclusive' });
  });

  it.each([
    ['an unknown name', 'crowded-ils,acme', 'primary_fallback'],
    ['the plain simulator name', 'simulator', 'exclusive'],
    ['a duplicate', 'currencycloud,currencycloud', 'primary_fallback'],
    ['an empty entry', 'currencycloud,', 'primary_fallback'],
    ['an empty list', '', 'exclusive'],
    ['exclusive with two', 'crowded-ils,currencycloud', 'exclusive'],
    ['primary_fallback with one', 'currencycloud', 'primary_fallback'],
    ['a mode word that is neither', 'currencycloud', 'both'],
    ['no mode (no default)', 'currencycloud', undefined],
    ['a mode with no list', undefined, 'exclusive'],
  ])('refuses %s', (_name, providers, mode) => {
    expect(() => parseFxProviders(providers, mode)).toThrow();
  });

  it('a bad choice crashes the API and the worker config on boot, naming the key and never a value', () => {
    for (const load of [loadApiConfig, loadWorkerConfig]) {
      const e = thrown(() => load({ ...env, FX_PROVIDERS: 'crowded-ils,acme-secret-name', FX_PROVIDER_MODE: 'primary_fallback' }));
      expect(e.message).toContain('FX_PROVIDERS');
      expect(e.message).not.toContain('acme-secret-name');
      expect(() => load({ ...env, FX_PROVIDERS: 'currencycloud' })).toThrow(/FX_PROVIDER_MODE/);
      expect(load({ ...env, FX_PROVIDERS: 'currencycloud', FX_PROVIDER_MODE: 'exclusive' })).toMatchObject({ FX_PROVIDERS: 'currencycloud', FX_PROVIDER_MODE: 'exclusive' });
    }
  });

  it('the production simulator guard also watches fx.secondProvider on the fx port', () => {
    expect(PORT_FLAGS['fx']).toEqual(['fx.enabled', 'fx.secondProvider']);
    const on = new Set(['fx.secondProvider']);
    expect(simulatorFlagViolations(() => 'sim', (k) => on.has(k))).toEqual([{ port: 'fx', flag: 'fx.secondProvider' }]);
  });
});

// T-1426 (T-1154 D7): the delivery-events topic ARNs are optional plain values, each refused without its provider and configuration set.
describe('delivery-events topic ARNs (T-1426, E6)', () => {
  const SES_ARN = 'arn:aws:sns:il-central-1:123456789012:zuz-prod-ses-events';
  const EUM_ARN = 'arn:aws:sns:il-central-1:123456789012:zuz-prod-eum-sms-events';
  const ses = { ...SETS['ses']!.choose, ...SETS['ses']!.keys, SES_CONFIGURATION_SET: 'zuz-email' };
  const eum = { ...SETS['eum-sms']!.choose, ...SETS['eum-sms']!.keys, EUM_CONFIGURATION_SET: 'zuz-sms' };

  it('both are optional and absent by default; each is accepted with its provider and configuration set, on the API and the worker', () => {
    const none = loadApiConfig({ ...env });
    expect(none.SES_EVENTS_TOPIC_ARN).toBeUndefined();
    expect(none.EUM_EVENTS_TOPIC_ARN).toBeUndefined();
    const c = loadApiConfig({ ...env, ...ses, ...eum, SES_EVENTS_TOPIC_ARN: SES_ARN, EUM_EVENTS_TOPIC_ARN: EUM_ARN });
    expect(c.SES_EVENTS_TOPIC_ARN).toBe(SES_ARN);
    expect(c.EUM_EVENTS_TOPIC_ARN).toBe(EUM_ARN);
    expect(loadWorkerConfig({ ...env, ...ses, SES_EVENTS_TOPIC_ARN: SES_ARN }).SES_EVENTS_TOPIC_ARN).toBe(SES_ARN);
  });
  it('SES_EVENTS_TOPIC_ARN is refused without PROVIDER_NOTIFY_EMAIL=ses, and without SES_CONFIGURATION_SET', () => {
    expect(thrown(() => loadApiConfig({ ...env, SES_EVENTS_TOPIC_ARN: SES_ARN })).invalid.join()).toMatch(/SES_EVENTS_TOPIC_ARN/);
    const { SES_CONFIGURATION_SET: _drop, ...noSet } = ses;
    expect(thrown(() => loadApiConfig({ ...env, ...noSet, SES_EVENTS_TOPIC_ARN: SES_ARN })).invalid.join()).toMatch(/SES_EVENTS_TOPIC_ARN/);
    expect(thrown(() => loadApiConfig({ ...env, ...ses, PROVIDER_NOTIFY_EMAIL: 'sim', SES_EVENTS_TOPIC_ARN: SES_ARN })).invalid.join()).toMatch(/SES_EVENTS_TOPIC_ARN/);
  });
  it('EUM_EVENTS_TOPIC_ARN is refused without PROVIDER_NOTIFY_SMS=eum-sms, and without EUM_CONFIGURATION_SET', () => {
    expect(thrown(() => loadApiConfig({ ...env, EUM_EVENTS_TOPIC_ARN: EUM_ARN })).invalid.join()).toMatch(/EUM_EVENTS_TOPIC_ARN/);
    const { EUM_CONFIGURATION_SET: _drop, ...noSet } = eum;
    expect(thrown(() => loadApiConfig({ ...env, ...noSet, EUM_EVENTS_TOPIC_ARN: EUM_ARN })).invalid.join()).toMatch(/EUM_EVENTS_TOPIC_ARN/);
    expect(thrown(() => loadApiConfig({ ...env, ...eum, PROVIDER_NOTIFY_SMS: 'sim', EUM_EVENTS_TOPIC_ARN: EUM_ARN })).invalid.join()).toMatch(/EUM_EVENTS_TOPIC_ARN/);
  });
  it('a malformed ARN is refused naming the key and quoting nothing', () => {
    for (const bad of ['zuz-events', 'arn:aws-cn:sns:cn-north-1:123456789012:t', 'arn:aws:sns:il-central-1:12345:t', 'arn:aws:sns:il-central-1:123456789012:has space do-not-print', 'arn:aws:sqs:il-central-1:123456789012:q', 'arn:aws:sns:il-central-1:123456789012:t\n']) {
      const e = thrown(() => loadApiConfig({ ...env, ...ses, SES_EVENTS_TOPIC_ARN: bad }));
      expect(e.invalid.join(), bad).toMatch(/SES_EVENTS_TOPIC_ARN/);
      expect(`${e.message} ${e.invalid.join()}`).not.toContain('do-not-print');
    }
    expect(thrown(() => loadApiConfig({ ...env, ...eum, EUM_EVENTS_TOPIC_ARN: 'nope' })).invalid.join()).toMatch(/EUM_EVENTS_TOPIC_ARN/);
  });
});

// T-1506 (TST-AUTH-009): the staff passkey binding, with the admin host as its relying party.
describe('staff passkey binding (T-1506)', () => {
  const STAGING = { ...env, APP_ENV: 'staging' };
  const PROD = { ...env, APP_ENV: 'prod' };
  const keyIssues = (e: ConfigError, key: string) => e.invalid.filter((m) => m.startsWith(`${key}:`)).join('\n');
  const web = (host: string, origin = `https://${host}`) => ({ STAFF_AUTH_PASSKEY: 'webauthn', STAFF_AUTH_RP_ID: host, STAFF_AUTH_ORIGIN: origin });

  it('(a) defaults to sim; under sim either staff key is a boot error naming it; a bad choice names the key', () => {
    const c = loadApiConfig(env);
    expect(c.STAFF_AUTH_PASSKEY).toBe('sim');
    expect(loadWorkerConfig(env).STAFF_AUTH_PASSKEY).toBe('sim');
    expect(staffAuthPasskeyConfig(c)).toBeUndefined();
    expect(thrown(() => loadApiConfig({ ...env, STAFF_AUTH_PASSKEY: 'passkeys' })).invalid.join()).toMatch(/STAFF_AUTH_PASSKEY/);
    for (const e of [env, STAGING, PROD]) {
      expect(keyIssues(thrown(() => loadApiConfig({ ...e, STAFF_AUTH_RP_ID: 'admin.zuz.test' })), 'STAFF_AUTH_RP_ID')).toContain('STAFF_AUTH_PASSKEY is sim');
      expect(keyIssues(thrown(() => loadApiConfig({ ...e, STAFF_AUTH_ORIGIN: 'https://admin.zuz.test' })), 'STAFF_AUTH_ORIGIN')).toContain('STAFF_AUTH_PASSKEY is sim');
    }
  });

  it('(b) webauthn needs both keys; either missing is a ConfigError naming it', () => {
    expect(() => loadApiConfig({ ...env, ...web('admin.zuz.test') })).not.toThrow();
    expect(() => loadWorkerConfig({ ...env, ...web('admin.zuz.test') })).not.toThrow();
    expect(thrown(() => loadApiConfig({ ...env, STAFF_AUTH_PASSKEY: 'webauthn' })).missing).toEqual(['STAFF_AUTH_RP_ID', 'STAFF_AUTH_ORIGIN']);
    expect(thrown(() => loadApiConfig({ ...env, ...web('admin.zuz.test'), STAFF_AUTH_RP_ID: undefined })).missing).toEqual(['STAFF_AUTH_RP_ID']);
    expect(thrown(() => loadWorkerConfig({ ...env, ...web('admin.zuz.test'), STAFF_AUTH_ORIGIN: undefined })).missing).toEqual(['STAFF_AUTH_ORIGIN']);
  });

  it('(c) staging takes exactly admin.staging.zuzime.com and prod exactly admin.zuzime.com; other environments refuse both', () => {
    for (const [e, host] of [[STAGING, 'admin.staging.zuzime.com'], [PROD, 'admin.zuzime.com']] as const) {
      const cfg = staffAuthPasskeyConfig(loadApiConfig({ ...e, ...web(host) }));
      expect(cfg).toEqual({ provider: 'webauthn', rpId: host, origins: [`https://${host}`] });
      expect(Object.isFrozen(cfg)).toBe(true);
      expect(Object.isFrozen(cfg?.origins)).toBe(true);
    }
    for (const [e, host] of [[STAGING, 'admin.zuzime.com'], [STAGING, 'staging.zuzime.com'], [STAGING, 'zuzime.com'], [PROD, 'admin.staging.zuzime.com'], [PROD, 'zuzime.com'], [PROD, 'staging.zuzime.com']] as const) {
      const err = thrown(() => loadApiConfig({ ...e, ...web(host) }));
      expect(keyIssues(err, 'STAFF_AUTH_RP_ID')).toMatch(/must be exactly admin\.(staging\.)?zuzime\.com in (staging|prod)/);
      expect(keyIssues(err, 'STAFF_AUTH_ORIGIN')).toBe('');
    }
    for (const appEnv of ['development', 'preview', 'test']) {
      for (const host of ['admin.zuzime.com', 'admin.staging.zuzime.com']) {
        expect(keyIssues(thrown(() => loadApiConfig({ ...env, APP_ENV: appEnv, ...web(host) })), 'STAFF_AUTH_RP_ID'), `${appEnv} ${host}`).toContain(`refused in ${appEnv}`);
      }
      expect(staffAuthPasskeyConfig(loadApiConfig({ ...env, APP_ENV: appEnv, ...web('admin.zuz.test') }))?.rpId).toBe('admin.zuz.test');
    }
  });

  it('(d) the origin is exactly https://<rpId>: scheme, port, path, a list, an android origin and another host are refused by rule, never by value', () => {
    const host = 'admin.zuz.test';
    expect(staffAuthPasskeyConfig(loadApiConfig({ ...env, ...web(host) }))?.origins).toEqual([`https://${host}`]);
    const bad: [string, string][] = [
      [`http://${host}`, 'must be https, not http'],
      [`https://${host}:8443`, 'must be exactly https://<STAFF_AUTH_RP_ID>'],
      [`https://${host}/path`, 'must be exactly https://<STAFF_AUTH_RP_ID>'],
      [`https://${host}/`, 'must be exactly https://<STAFF_AUTH_RP_ID>'],
      [`https://${host},https://${host}`, 'must be one origin'],
      [`https://${host},https://other.zuz.test`, 'must be one origin'],
      [`android:apk-key-hash:${'A'.repeat(43)}`, 'must not be an android origin'],
      ['https://other.zuz.test', 'must be exactly https://<STAFF_AUTH_RP_ID>'],
      [`https://sub.${host}`, 'must be exactly https://<STAFF_AUTH_RP_ID>'],
      [`https://Admin.zuz.test`, 'must be exactly https://<STAFF_AUTH_RP_ID>'],
    ];
    for (const [origin, rule] of bad) {
      const err = thrown(() => loadApiConfig({ ...env, ...web(host, origin) }));
      expect(keyIssues(err, 'STAFF_AUTH_ORIGIN'), origin).toContain(rule);
      expect(`${err.message} ${err.invalid.join()}`).not.toContain('other.zuz.test');
      expect(`${err.message} ${err.invalid.join()}`).not.toContain('8443');
    }
    // the same rule in staging and prod
    for (const [e, h] of [[STAGING, 'admin.staging.zuzime.com'], [PROD, 'admin.zuzime.com']] as const) {
      expect(keyIssues(thrown(() => loadApiConfig({ ...e, ...web(h, `https://${h}:443`) })), 'STAFF_AUTH_ORIGIN')).toContain('must be exactly https://<STAFF_AUTH_RP_ID>');
    }
  });

  it('refuses an rpId that is not a lower-case host, without printing it', () => {
    for (const bad of ['https://admin.zuz.test', 'admin.zuz.test:443', '*.zuz.test', 'Admin.zuz.test', 'admin.zuz.test.']) {
      const err = thrown(() => loadApiConfig({ ...env, ...web(bad, 'https://admin.zuz.test') }));
      expect(keyIssues(err, 'STAFF_AUTH_RP_ID'), bad).not.toBe('');
      expect(`${err.message} ${err.invalid.join()}`).not.toContain(bad);
    }
  });

  it('is independent of the member passkey binding', () => {
    const both = loadApiConfig({ ...env, PROVIDER_AUTH_PASSKEY: 'webauthn', AUTH_RP_ID: 'zuzime.test', AUTH_ORIGINS: 'https://zuzime.test', ...web('admin.zuz.test') });
    expect(authPasskeyConfig(both)?.rpId).toBe('zuzime.test');
    expect(staffAuthPasskeyConfig(both)?.rpId).toBe('admin.zuz.test');
  });
});

// T-1627 (b): a configured staff mailbox needs the three zuz_staff.* templates in the bound email vendor's map, or the process will not boot.
describe('staff mail templates at boot (T-1627)', () => {
  const NAMES = ['zuz_staff.sign_in_failures', 'zuz_staff.suspended', 'zuz_staff.founding_issued'];
  const sesMap = (names: string[]) => JSON.stringify(Object.fromEntries([...templatesFor(copy, 'email'), ...names].map((n) => [n, { en: { subject: 's', html: '<p>h</p>' }, he: { subject: 's', html: '<p>h</p>' } }])));
  const pmMap = (names: string[]) => JSON.stringify(Object.fromEntries([...templatesFor(copy, 'email'), ...names].map((n) => [n, { en: `${n}-en`, he: `${n}-he` }])));
  const withSes = (names: string[], extra: Record<string, string> = {}) => ({ ...env, ...SETS['ses']!.choose, ...SETS['ses']!.keys, SES_TEMPLATES: sesMap(names), ...extra });
  const withPm = (names: string[], extra: Record<string, string> = {}) => ({ ...env, ...SETS['postmark']!.choose, ...SETS['postmark']!.keys, POSTMARK_TEMPLATES: pmMap(names), ...extra });
  const MAILBOX = { STAFF_ALERT_EMAIL: 'staff-alerts@zuz.example' };

  for (const [vendor, build, key] of [['ses', withSes, 'SES_TEMPLATES'], ['postmark', withPm, 'POSTMARK_TEMPLATES']] as const) {
    it(`${vendor}: a mailbox with a map missing a staff template refuses to boot, naming the template and never a value`, () => {
      for (const missing of NAMES) {
        const have = NAMES.filter((n) => n !== missing);
        for (const load of [loadApiConfig, loadWorkerConfig]) {
          const err = thrown(() => load(build(have, MAILBOX)));
          const text = err.invalid.join(' ');
          expect(text, missing).toContain(key);
          expect(text, missing).toContain(missing);
          for (const other of have) expect(text, `${missing} names only what is missing`).not.toContain(other);
          expect(text).not.toContain('staff-alerts@zuz.example');
        }
      }
      expect(thrown(() => loadApiConfig(build([], MAILBOX))).invalid.join(' ')).toMatch(/zuz_staff\.sign_in_failures.*zuz_staff\.suspended.*zuz_staff\.founding_issued/);
    });
    it(`${vendor}: all three present boots, and with no mailbox nothing is required`, () => {
      expect(loadApiConfig(build(NAMES, MAILBOX)).STAFF_ALERT_EMAIL).toBe('staff-alerts@zuz.example');
      expect(loadWorkerConfig(build(NAMES, MAILBOX)).STAFF_ALERT_EMAIL).toBe('staff-alerts@zuz.example');
      expect(loadApiConfig(build([])).STAFF_ALERT_EMAIL).toBeUndefined();
      expect(loadWorkerConfig(build([])).STAFF_ALERT_EMAIL).toBeUndefined();
    });
  }

  it('a mailbox on the simulator asks for no template', () => {
    expect(loadApiConfig({ ...env, ...MAILBOX }).STAFF_ALERT_EMAIL).toBe('staff-alerts@zuz.example');
  });
  it('the other vendor\'s map is not consulted: a postmark binding ignores a stale SES map', () => {
    expect(loadApiConfig({ ...withPm(NAMES, MAILBOX), SES_REGION: 'il-central-1', SES_FROM: 'club@zuz.example', SES_TEMPLATES: sesMap([]) }).PROVIDER_NOTIFY_EMAIL).toBe('postmark');
  });
});

// T-1692 (NEW-17, NEW-18; REQ-AUTH-001): the SMS one-time-code leg of the auth port is chosen by PROVIDER_AUTH_OTP. `sim` is the default
// everywhere; `eum-sms` needs the End User Messaging SMS binding and its code template. Staging keeps the simulated leg (the store reviewer's
// path, R2); production only boots with the real one, through the existing guard on the auth port's mode.
describe('PROVIDER_AUTH_OTP, the one-time-code leg (T-1692)', () => {
  const sms = { ...SETS['eum-sms']!.choose, ...SETS['eum-sms']!.keys };
  const otp = { PROVIDER_AUTH_OTP: 'eum-sms', ...sms };
  const keyIssues = (e: ConfigError, key: string) => e.invalid.filter((m) => m.startsWith(`${key}:`)).join('\n');
  const db: SqlClient = { async query<R>() { return { rows: [] as R[], rowCount: 0 }; } };
  const passkey = (host: string) => ({ PROVIDER_AUTH_PASSKEY: 'webauthn', AUTH_RP_ID: host, AUTH_ORIGINS: `https://${host}` });
  /** The auth port's mode as the registry binds it for a process's config. */
  const authMode = (raw: Record<string, string | undefined>) => {
    const config = loadApiConfig(raw);
    const { registry, providers } = createRegistry(config.PROVIDER_MODE_DEFAULT, undefined, overridesFromConfig(config, db));
    return { mode: registry.bindingFor('auth', 'IL')?.mode, provider: registry.bindingFor('auth', 'IL')?.provider, providers, modeOf: (p: string) => registry.bindingFor(p, 'IL')?.mode };
  };

  it('defaults to sim, takes eum-sms, refuses any other name, for the API and the worker', () => {
    expect(loadApiConfig(env).PROVIDER_AUTH_OTP).toBe('sim');
    expect(loadWorkerConfig(env).PROVIDER_AUTH_OTP).toBe('sim');
    expect(loadApiConfig({ ...env, ...otp }).PROVIDER_AUTH_OTP).toBe('eum-sms');
    expect(loadWorkerConfig({ ...env, ...otp }).PROVIDER_AUTH_OTP).toBe('eum-sms');
    for (const bad of ['twilio', 'notify', 'live']) expect(thrown(() => loadApiConfig({ ...env, PROVIDER_AUTH_OTP: bad })).invalid.join(), bad).toMatch(/PROVIDER_AUTH_OTP/);
  });

  it('eum-sms is refused unless the SMS channel is End User Messaging, naming PROVIDER_AUTH_OTP and never a value', () => {
    for (const rest of [{}, { PROVIDER_NOTIFY_SMS: 'sim' }, { ...SETS['twilio']!.choose, ...SETS['twilio']!.keys }]) {
      const err = thrown(() => loadApiConfig({ ...env, PROVIDER_AUTH_OTP: 'eum-sms', ...rest }));
      expect(keyIssues(err, 'PROVIDER_AUTH_OTP')).toContain('PROVIDER_NOTIFY_SMS=eum-sms');
      expect(JSON.stringify(err.invalid)).not.toContain('twilio-token-do-not-print');
    }
  });

  it('eum-sms is refused when the SMS copy has no auth.otp template, which would fail at the first send', () => {
    const noCode = { ...sms, EUM_SMS_TEMPLATES: '{"money.received":{"en":"a {{amount}}","he":"b {{amount}}"}}' };
    expect(keyIssues(thrown(() => loadApiConfig({ ...env, PROVIDER_AUTH_OTP: 'eum-sms', ...noCode })), 'EUM_SMS_TEMPLATES')).toContain('auth.otp');
    expect(() => loadApiConfig({ ...env, PROVIDER_AUTH_OTP: 'eum-sms', ...sms })).not.toThrow();
    const allButCode = JSON.stringify(Object.fromEntries(templatesFor(copy, 'sms').filter((n) => n !== 'auth.otp').map((n) => [n, { en: 't', he: 't' }])));
    expect(() => loadApiConfig({ ...env, ...sms, EUM_SMS_TEMPLATES: allButCode })).not.toThrow(); // a sim leg asks nothing for the code
  });

  it('the cost guards: destination prefixes default to +972 and +1, and the daily and hourly caps have bounded defaults', () => {
    for (const load of [loadApiConfig, loadWorkerConfig]) {
      const c = load(env);
      expect([c.AUTH_OTP_ALLOWED_PREFIXES, c.AUTH_OTP_PHONE_DAILY_CAP, c.AUTH_OTP_HOURLY_CEILING]).toEqual([['+972', '+1'], 10, 200]);
    }
    expect(loadApiConfig({ ...env, AUTH_OTP_ALLOWED_PREFIXES: '+972, +44 ,+1242' }).AUTH_OTP_ALLOWED_PREFIXES).toEqual(['+972', '+44', '+1242']);
    expect(loadApiConfig({ ...env, AUTH_OTP_PHONE_DAILY_CAP: '3', AUTH_OTP_HOURLY_CEILING: '50' })).toMatchObject({ AUTH_OTP_PHONE_DAILY_CAP: 3, AUTH_OTP_HOURLY_CEILING: 50 });
  });

  it('refuses a prefix list that is not country calling codes with their plus, and caps outside their bounds, never quoting the value', () => {
    for (const bad of ['972', '+972,', ',+972', '+', '+0', '+972*', '*', '+12345', '00972', '+972;+1', '+9 72']) {
      const err = thrown(() => loadApiConfig({ ...env, AUTH_OTP_ALLOWED_PREFIXES: bad }));
      expect(keyIssues(err, 'AUTH_OTP_ALLOWED_PREFIXES'), bad).not.toBe('');
      expect(JSON.stringify(err.invalid)).not.toContain(bad === '' ? 'never' : `"${bad}"`);
    }
    for (const [key, bad] of [['AUTH_OTP_PHONE_DAILY_CAP', '0'], ['AUTH_OTP_PHONE_DAILY_CAP', '51'], ['AUTH_OTP_PHONE_DAILY_CAP', '2.5'], ['AUTH_OTP_PHONE_DAILY_CAP', 'many'], ['AUTH_OTP_HOURLY_CEILING', '0'], ['AUTH_OTP_HOURLY_CEILING', '100001'], ['AUTH_OTP_HOURLY_CEILING', '-1']] as const) {
      expect(keyIssues(thrown(() => loadApiConfig({ ...env, [key]: bad })), key), `${key}=${bad}`).not.toBe('');
    }
  });

  it('NEW-18: staging keeps the simulated one-time-code leg, and production does not boot on it', () => {
    const staging = { ...env, APP_ENV: 'staging', ...passkey('staging.zuzime.com') };
    const prod = { ...env, APP_ENV: 'prod', ...passkey('zuzime.com') };
    // Staging: no PROVIDER_AUTH_OTP is the simulated leg beside the real passkey leg; the binding says sim and the summary has no OTP vendor.
    const s = authMode(staging);
    expect(loadApiConfig(staging).PROVIDER_AUTH_OTP).toBe('sim');
    expect(s).toMatchObject({ mode: 'sim', provider: 'sim+webauthn' });
    expect('auth-otp' in s.providers).toBe(false);
    expect(authMode({ ...staging, ...sms }).mode).toBe('sim'); // the SMS channel being real does not make the OTP leg real
    // Production with the same keys is refused by the guard that reads the port's mode ...
    const p = authMode(prod);
    expect(p.mode).toBe('sim');
    expect(() => assertAuthNotSimulated(p.modeOf, 'IL')).toThrow(/Production refuses to start: port auth \(IL\) is a simulator/);
    // ... and passes once the real leg is chosen.
    const real = authMode({ ...prod, ...otp });
    expect(real).toMatchObject({ mode: 'sandbox', provider: 'eum-sms+webauthn' });
    expect(real.providers['auth-otp']).toBe('eum-sms');
    expect(() => assertAuthNotSimulated(real.modeOf, 'IL')).not.toThrow();
    // A real OTP leg beside a simulated passkey leg is still a simulator.
    expect(() => assertAuthNotSimulated(authMode({ ...prod, ...otp, PROVIDER_AUTH_PASSKEY: undefined, AUTH_RP_ID: undefined, AUTH_ORIGINS: undefined }).modeOf, 'IL')).toThrow(/port auth \(IL\)/);
  });
});

// T-1902: enrolments named for per-diem testing outside production.
describe('PERDIEM_TEST_ENROLMENTS (T-1902)', () => {
  const KEY = 'PERDIEM_TEST_ENROLMENTS';
  const id = (i: number) => `00000000-0000-7000-8000-${String(i).padStart(12, '0')}`;
  const staging = { ...env, APP_ENV: 'staging' };
  const loaders = [
    ['api', loadApiConfig],
    ['worker', loadWorkerConfig],
  ] as const;

  it.each(loaders)('%s: unset or empty is no list', (_n, load) => {
    expect(load(staging).PERDIEM_TEST_ENROLMENTS).toBeUndefined();
    expect(load({ ...staging, [KEY]: '' }).PERDIEM_TEST_ENROLMENTS).toBeUndefined();
  });

  it.each(loaders)('%s: a comma list of lower-case uuids, up to 20', (_n, load) => {
    expect(load({ ...staging, [KEY]: `${id(1)},${id(2)}` }).PERDIEM_TEST_ENROLMENTS).toEqual([id(1), id(2)]);
    const twenty = Array.from({ length: 20 }, (_, i) => id(i));
    expect(load({ ...staging, [KEY]: twenty.join(',') }).PERDIEM_TEST_ENROLMENTS).toEqual(twenty);
  });

  it.each([
    ['not a uuid', 'sentinel-value'],
    ['a space', `${id(1)}, ${id(2)}`],
    ['an empty entry', `${id(1)},`],
    ['upper case', 'ABCDEF00-0000-7000-8000-000000000001'],
    ['a duplicate', `${id(1)},${id(1)}`],
    ['21 entries', Array.from({ length: 21 }, (_, i) => id(i)).join(',')],
    ['a wildcard', '*'],
  ])('refuses %s, naming the key and never the value', (_n, value) => {
    const err = thrown(() => loadApiConfig({ ...staging, [KEY]: value }));
    expect(err.invalid.join(' ')).toContain(KEY);
    for (const part of value.split(',').map((p) => p.trim()).filter((p) => p.length > 1)) expect(err.message).not.toContain(part);
  });

  it.each(loaders)('%s: production refuses the key at all, even empty', (_n, load) => {
    for (const value of [id(1), '', 'sentinel-value']) {
      const err = thrown(() => load({ ...env, APP_ENV: 'prod', [KEY]: value }));
      expect(err.invalid.join(' '), value).toContain(`${KEY}: must not be set when APP_ENV=prod`);
      expect(err.message).not.toContain('sentinel-value');
      expect(err.message).not.toContain(id(1));
    }
    // Still named when something else is wrong too: it is not hidden behind another problem.
    expect(thrown(() => load({ ...env, APP_ENV: 'prod', MARKET: 'XX', [KEY]: id(1) })).invalid.join(' ')).toContain(KEY);
  });

  it.each(loaders)('%s: a live bank binding refuses the key at all, even empty', (_n, load) => {
    for (const value of [id(1), '']) {
      expect(thrown(() => load({ ...staging, CROWDED_BINDING: 'live', [KEY]: value })).invalid.join(' ')).toContain(`${KEY}: must not be set when CROWDED_BINDING=live`);
    }
    expect(load({ ...staging, CROWDED_BINDING: 'sandbox', [KEY]: id(1) }).PERDIEM_TEST_ENROLMENTS).toEqual([id(1)]);
  });
});

// T-2257: outside production, one institution's US account can be an existing account at the bank.
describe('US_BANKING_SANDBOX_LINK (T-2257, REQ-INS-022)', () => {
  const KEY = 'US_BANKING_SANDBOX_LINK';
  const INST = '00000000-0000-7000-8000-000000000001';
  const staging = { ...env, APP_ENV: 'staging' };

  it('unset or empty is none', () => {
    expect(loadApiConfig(staging).US_BANKING_SANDBOX_LINK).toBeUndefined();
    expect(loadApiConfig({ ...staging, [KEY]: '' }).US_BANKING_SANDBOX_LINK).toBeUndefined();
  });

  it.each(['a', 'holder_Id-09', 'h'.repeat(64)])('reads an institution id and the account holder id %s', (holder) => {
    expect(loadApiConfig({ ...staging, [KEY]: `${INST}:${holder}` }).US_BANKING_SANDBOX_LINK).toEqual({ institutionId: INST, accountHolderId: holder });
  });

  it.each([
    ['no colon', `${INST}sentinel`],
    ['no institution', ':sentinel-holder'],
    ['no account holder', `${INST}:`],
    ['an institution id that is not a uuid', 'sentinel-school:sentinel-holder'],
    ['an upper-case uuid', 'ABCDEF00-0000-7000-8000-000000000001:sentinel-holder'],
    ['two colons', `${INST}:sentinel:holder`],
    ['two pairs', `${INST}:sentinel-holder,${INST}:sentinel-other`],
    ['65 characters', `${INST}:${'s'.repeat(65)}`],
    ['a slash', `${INST}:sentinel/holder`],
    ['a dot', `${INST}:sentinel.holder`],
    ['a space', `${INST}: sentinel-holder`],
    ['a trailing line break', `${INST}:sentinel-holder\n`],
  ])('refuses %s, naming the key and never the value', (_n, value) => {
    const err = thrown(() => loadApiConfig({ ...staging, [KEY]: value }));
    expect(err.invalid.join(' ')).toContain(KEY);
    expect(err.message).not.toContain('sentinel');
    expect(err.message).not.toContain(INST);
    expect(err.message).not.toContain('s'.repeat(65));
  });

  it.each([
    ['APP_ENV=prod', { ...env, APP_ENV: 'prod' }],
    ['CROWDED_BINDING=live', { ...staging, CROWDED_BINDING: 'live' }],
  ])('%s refuses the key at all, even empty or beside another problem', (setting, base) => {
    for (const value of [`${INST}:sentinel-holder`, '', 'sentinel-value']) {
      const err = thrown(() => loadApiConfig({ ...base, [KEY]: value }));
      expect(err.invalid.join(' '), value).toContain(`${KEY}: must not be set when ${setting}`);
      expect(err.message).not.toContain('sentinel');
      expect(err.message).not.toContain(INST);
    }
    expect(thrown(() => loadApiConfig({ ...base, MARKET: 'XX', [KEY]: `${INST}:sentinel-holder` })).invalid.join(' ')).toContain(`${KEY}: must not be set`);
  });

  it('a sandbox binding takes it', () => {
    expect(loadApiConfig({ ...staging, CROWDED_BINDING: 'sandbox', [KEY]: `${INST}:holder` }).US_BANKING_SANDBOX_LINK).toEqual({ institutionId: INST, accountHolderId: 'holder' });
  });
});

// T-1825: the events port's keys.
describe('PROVIDER_EVENTS (T-1825, REQ-NOT-002)', () => {
  const KEY = 'arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000';
  const inHouse = { ...env, PROVIDER_EVENTS: 'in-house', EVENTS_SECRET_PREFIX: 'zuz/webhooks-do-not-print', EVENTS_SECRET_KMS_KEY_ID: KEY, AWS_REGION: 'il-central-1' };
  const loaders = [['api', loadApiConfig], ['worker', loadWorkerConfig]] as const;

  it.each(loaders)('%s: sim is the default and needs nothing; in-house takes the prefix, the key and the region', (_name, load) => {
    expect(load(env).PROVIDER_EVENTS).toBe('sim');
    expect(load({ ...env, PROVIDER_EVENTS: 'sim' }).EVENTS_SECRET_PREFIX).toBeUndefined();
    expect(load(inHouse)).toMatchObject({ PROVIDER_EVENTS: 'in-house', EVENTS_SECRET_PREFIX: 'zuz/webhooks-do-not-print', EVENTS_SECRET_KMS_KEY_ID: KEY, AWS_REGION: 'il-central-1' });
  });

  it.each(loaders)('%s: in-house without a key is refused by its name', (_name, load) => {
    for (const key of ['EVENTS_SECRET_PREFIX', 'EVENTS_SECRET_KMS_KEY_ID', 'AWS_REGION'] as const) {
      const err = thrown(() => load({ ...inHouse, [key]: undefined }));
      expect([...err.missing, ...err.invalid].join(' ')).toContain(key);
      expect(err.message).not.toContain('do-not-print');
    }
    // Beside another problem the missing key is still named.
    expect(thrown(() => load({ ...inHouse, EVENTS_SECRET_PREFIX: '', MARKET: 'XX' })).missing).toContain('EVENTS_SECRET_PREFIX');
  });

  it('a malformed prefix is refused by its name and never quoted', () => {
    for (const bad of ['/do-not-print', 'do-not-print/', 'do not print', 'do-not-print//x', `do-not-print/${'a'.repeat(400)}`]) {
      const err = thrown(() => loadApiConfig({ ...inHouse, EVENTS_SECRET_PREFIX: bad }));
      expect(err.invalid.join(' '), bad).toContain('EVENTS_SECRET_PREFIX');
      expect(err.message, bad).not.toContain('do-not-print');
      expect(err.message, bad).not.toContain('do not print');
    }
  });

  it.each(loaders)('%s: the key is one KMS key by its ARN or id, never an alias, and is never quoted (T-2186)', (_name, load) => {
    for (const ok of [KEY, '00000000-0000-0000-0000-000000000000', `mrk-${'0'.repeat(32)}`]) expect(load({ ...inHouse, EVENTS_SECRET_KMS_KEY_ID: ok }).EVENTS_SECRET_KMS_KEY_ID).toBe(ok);
    for (const bad of ['alias/aws/secretsmanager', 'alias/do-not-print', 'arn:aws:kms:il-central-1:111111111111:alias/do-not-print', 'do-not-print', `${KEY}/do-not-print`]) {
      const err = thrown(() => load({ ...inHouse, EVENTS_SECRET_KMS_KEY_ID: bad }));
      expect(err.invalid.join(' '), bad).toContain('EVENTS_SECRET_KMS_KEY_ID');
      expect(err.message, bad).not.toContain('do-not-print');
    }
  });

  it.each(loaders)('%s: AWS_REGION is checked only where the in-house adapter uses it', (_name, load) => {
    expect(() => load({ ...env, AWS_REGION: 'Not-A-Region-do-not-print' })).not.toThrow();
    const err = thrown(() => load({ ...inHouse, AWS_REGION: 'Not-A-Region-do-not-print' }));
    expect(err.invalid.join(' ')).toContain('AWS_REGION');
    expect(err.message).not.toContain('Not-A-Region');
  });

  it('an unknown value is refused', () => {
    expect(thrown(() => loadApiConfig({ ...env, PROVIDER_EVENTS: 'svix' })).invalid.join(' ')).toContain('PROVIDER_EVENTS');
  });
});

// T-2174 (REQ-NOT-001, REQ-AUTH-008): a process starts only when the template map of each provider it is bound to names every template the notice
// copy has for that channel. The one-time code and the staff mails are asked for by their own rules.
describe('notice templates at boot (TST-NOT-001, TST-AUTH-008, T-2174)', () => {
  const flags = loadRegistry();
  type Channel = 'sms' | 'push' | 'email';
  const VALUE: Record<Channel, Record<string, unknown>> = {
    sms: { twilio: { en: 'do-not-print', he: 'do-not-print' }, 'eum-sms': { en: 'do-not-print', he: 'do-not-print' } },
    push: { expo: { title: { en: 'do-not-print', he: 'do-not-print' }, body: { en: 'do-not-print', he: 'do-not-print' } } },
    email: { postmark: { en: 'do-not-print', he: 'do-not-print' }, ses: { en: { subject: 's', html: 'do-not-print' }, he: { subject: 's', html: 'do-not-print' } } },
  };
  const BOUND = [
    ['sms', 'twilio', 'TWILIO_TEMPLATES'], ['sms', 'eum-sms', 'EUM_SMS_TEMPLATES'], ['push', 'expo', 'EXPO_TEMPLATES'],
    ['email', 'ses', 'SES_TEMPLATES'], ['email', 'postmark', 'POSTMARK_TEMPLATES'],
  ] as const;
  const bound = (vendor: string, key: string, names: readonly string[], channel: Channel) => ({ ...env, ...SETS[vendor]!.choose, ...SETS[vendor]!.keys, [key]: JSON.stringify(Object.fromEntries(names.map((n) => [n, VALUE[channel][vendor]]))) });
  const said = (e: ConfigError) => e.invalid.join('\n');
  const times = (text: string, name: string) => text.split(new RegExp(`(?<![\\w.])${name.replaceAll('.', '\\.')}(?![\\w.])`)).length - 1;

  for (const [channel, vendor, key] of BOUND) {
    it(`${vendor}: a map with every name of the channel boots, an extra name too, and one name less stops the boot naming it and the setting`, () => {
      const names = templatesFor(copy, channel);
      expect(names.length).toBeGreaterThan(1);
      for (const load of [loadApiConfig, loadWorkerConfig]) {
        expect(() => load(bound(vendor, key, names, channel))).not.toThrow();
        expect(() => load(bound(vendor, key, [...names, 'a.extra'], channel))).not.toThrow();
      }
      for (const gone of names.filter((n) => n !== 'auth.otp' && !Object.hasOwn(TEMPLATES_LEFT_OUT, n))) {
        const rest = names.filter((n) => n !== gone);
        for (const load of [loadApiConfig, loadWorkerConfig]) {
          const e = thrown(() => load(bound(vendor, key, rest, channel)));
          expect(e.invalid, gone).toEqual([expect.stringMatching(new RegExp(`^${key}: `))]);
          expect(times(said(e), gone), gone).toBe(1);
          for (const other of rest) expect(times(said(e), other), `${gone}: ${other}`).toBe(0);
          expect(`${e.message} ${said(e)}`).not.toContain('do-not-print');
        }
      }
    });
  }

  it('every absent name is listed, and each channel is judged on its own', () => {
    const e = thrown(() => loadApiConfig({ ...bound('eum-sms', 'EUM_SMS_TEMPLATES', ['a.extra'], 'sms'), ...SETS['expo']!.choose, ...SETS['expo']!.keys, EXPO_TEMPLATES: JSON.stringify({ 'a.extra': VALUE.push['expo'] }) }));
    for (const [channel, key] of [['sms', 'EUM_SMS_TEMPLATES'], ['push', 'EXPO_TEMPLATES']] as const) {
      const line = e.invalid.filter((m) => m.startsWith(`${key}: `));
      expect(line).toHaveLength(1);
      for (const name of templatesFor(copy, channel)) if (name !== 'auth.otp') expect(times(line[0]!, name), `${key} ${name}`).toBe(1);
    }
  });

  it('the maps of the copy as built today pass, all channels at once, with the staff mails and the real one-time-code leg', () => {
    const staff = ['zuz_staff.sign_in_failures', 'zuz_staff.suspended', 'zuz_staff.founding_issued'].map((n) => [n, VALUE.email['ses']]);
    const own = (channel: Channel) => Object.entries(copy.templates).flatMap(([name, parts]) => (parts[channel] ? [[name, parts[channel]] as const] : []));
    const all = {
      ...env, ...Object.assign({}, ...['eum-sms', 'ses', 'expo'].map((n) => ({ ...SETS[n]!.choose, ...SETS[n]!.keys }))), PROVIDER_AUTH_OTP: 'eum-sms', STAFF_ALERT_EMAIL: 'staff-alerts@zuz.example',
      EUM_SMS_TEMPLATES: JSON.stringify(Object.fromEntries(own('sms'))), SES_TEMPLATES: JSON.stringify(Object.fromEntries([...own('email'), ...staff])), EXPO_TEMPLATES: JSON.stringify(Object.fromEntries(own('push'))),
    };
    for (const load of [loadApiConfig, loadWorkerConfig]) expect(() => load(all)).not.toThrow();
  });

  it('a channel on the simulator asks for nothing, even with a whole provider set beside it', () => {
    for (const [channel, vendor, key] of BOUND) {
      const raw: Record<string, string> = bound(vendor, key, ['a.extra'], channel);
      for (const port of Object.keys(SETS[vendor]!.choose)) raw[port] = 'sim';
      for (const load of [loadApiConfig, loadWorkerConfig]) expect(() => load(raw), vendor).not.toThrow();
    }
  });

  it('the one-time code is asked for only by the leg that sends it, and no name is told twice', () => {
    const rest = templatesFor(copy, 'sms').filter((n) => n !== 'auth.otp');
    const simLeg = bound('eum-sms', 'EUM_SMS_TEMPLATES', rest, 'sms');
    expect(() => loadApiConfig(simLeg)).not.toThrow();
    const real = thrown(() => loadApiConfig({ ...bound('eum-sms', 'EUM_SMS_TEMPLATES', rest.slice(1), 'sms'), PROVIDER_AUTH_OTP: 'eum-sms' }));
    expect([times(said(real), 'auth.otp'), times(said(real), rest[0]!)]).toEqual([1, 1]);

    const emails = templatesFor(copy, 'email').filter((n) => !Object.hasOwn(TEMPLATES_LEFT_OUT, n));
    const staffless = thrown(() => loadApiConfig({ ...bound('ses', 'SES_TEMPLATES', emails.slice(1), 'email'), STAFF_ALERT_EMAIL: 'staff-alerts@zuz.example' }));
    for (const name of [emails[0]!, 'zuz_staff.sign_in_failures', 'zuz_staff.suspended', 'zuz_staff.founding_issued']) expect(times(said(staffless), name), name).toBe(1);
  });

  it('a name on the closed list may be absent, and no other', () => {
    expect(absentTemplates(['a.on', 'a.off', 'a.there'], { 'a.there': 1 }, { 'a.off': 'card.virtual' })).toEqual(['a.on']);
    expect(absentTemplates(['a.off'], {})).toEqual(['a.off']);
  });

  /** What is wrong with a list: a name the copy no longer has, or a flag that is not there or is not off. */
  const wrong = (list: Readonly<Record<string, string>>) =>
    Object.entries(list).flatMap(([name, flag]) => [
      ...(Object.hasOwn(copy.templates, name) ? [] : [`${name} is not in the copy`]),
      ...(flags.find((f) => f.key === flag)?.defaultProd === false ? [] : [`${flag} is not a flag that is off`]),
    ]);

  it('every listed name is one the copy has, beside a flag that is off', () => {
    expect(wrong(TEMPLATES_LEFT_OUT)).toEqual([]);
    expect(wrong({ 'a.gone': 'card.virtual' })).toEqual(['a.gone is not in the copy']);
    expect(wrong({ 'auth.otp': 'ui.hebrew', 'esim.expiring': 'no.such.flag' })).toEqual(['ui.hebrew is not a flag that is off', 'no.such.flag is not a flag that is off']);
  });
});
