// T-1252: the phone's passkeys behind `Authenticator`. The native module is a fake that records what it is given and answers a canned
// WebAuthn JSON credential or throws the library's error objects; nothing here loads react-native-passkey.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { APP_ENVS } from '@zuz/domain';
import { PREVIEW_WEBCREDENTIALS, STAGING_WEBCREDENTIALS } from '../app.config.ts';
import { expectedRpId, nativeAuthenticator, type NativePasskeyModule } from './native-passkeys.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(path.resolve(here, rel), 'utf8');

const STAGING = 'staging.zuzime.com';
const PROD = 'zuzime.com';
const PREVIEW = 'app.zuzime.com';

const creation = {
  challenge: 'Y2hhbGxlbmdl',
  rp: { id: STAGING, name: 'Zuz' },
  user: { id: 'dXNlci0x', name: 'noa@example.com', displayName: 'Noa' },
  pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
  timeout: 60_000,
  excludeCredentials: [{ type: 'public-key', id: 'b2xkLWNyZWQ' }],
  authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  attestation: 'none',
};
const request = { challenge: 'Y2hhbGxlbmdl', rpId: STAGING, timeout: 60_000, userVerification: 'required', allowCredentials: [] };

// The library's documented output shapes (PasskeyCreateResult, PasskeyGetResult).
const registered = {
  id: 'Y3JlZC0x',
  rawId: 'Y3JlZC0x',
  type: 'public-key',
  authenticatorAttachment: 'platform',
  response: { clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIn0', attestationObject: 'o2NmbXRkbm9uZQ', transports: ['internal', 'hybrid'], publicKeyAlgorithm: -7, publicKey: 'MFkwEwYH', authenticatorData: 'SZYN5YgOjGh0' },
  clientExtensionResults: { prf: { enabled: true } },
};
const asserted = {
  id: 'Y3JlZC0x',
  rawId: 'Y3JlZC0x',
  type: 'public-key',
  response: { authenticatorData: 'SZYN5YgOjGh0', clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0', signature: 'MEUCIQ', userHandle: 'dXNlci0x' },
  clientExtensionResults: {},
};

/** The module's static methods as a fake: `answer` is the canned result, or a library error object to throw. */
function fakeModule(opts: { supported?: boolean; create?: unknown; get?: unknown; throws?: unknown } = {}) {
  const calls: { method: 'create' | 'get' | 'isSupported'; arg?: unknown }[] = [];
  const answer = async (method: 'create' | 'get', arg: unknown, canned: unknown) => {
    calls.push({ method, arg });
    if (opts.throws !== undefined) throw opts.throws;
    return canned;
  };
  const module: NativePasskeyModule = {
    isSupported: () => {
      calls.push({ method: 'isSupported' });
      return opts.supported ?? true;
    },
    create: (r) => answer('create', r, opts.create ?? registered) as Promise<never>,
    get: (r) => answer('get', r, opts.get ?? asserted) as Promise<never>,
  };
  return { module, calls };
}
const libError = (error: string, message = 'native detail') => ({ error, message });

describe('the relying party is the build\'s own (T-1252, TST-AUTH-001)', () => {
  it('prod is zuzime.com, preview is app.zuzime.com, staging and development are staging.zuzime.com (T-1253)', () => {
    expect(expectedRpId('prod')).toBe(PROD);
    expect(expectedRpId('preview')).toBe(PREVIEW);
    expect(expectedRpId('staging')).toBe(STAGING);
    expect(expectedRpId('development')).toBe(STAGING);
    for (const env of APP_ENVS) expect([PROD, PREVIEW, STAGING]).toContain(expectedRpId(env));
  });

  it('matches AUTH_RP_IDS in apps/api/src/config.ts and the staging associated domain in app.config.ts', () => {
    const api = /AUTH_RP_IDS\s*=\s*\{\s*staging:\s*'([^']+)',\s*prod:\s*'([^']+)'\s*\}/.exec(read('../../api/src/config.ts'));
    expect(api, 'AUTH_RP_IDS not found in apps/api/src/config.ts').not.toBeNull();
    expect(expectedRpId('staging')).toBe(api![1]);
    expect(expectedRpId('prod')).toBe(api![2]);
    expect(STAGING_WEBCREDENTIALS).toBe(`webcredentials:${expectedRpId('staging')}`);
    expect(PREVIEW_WEBCREDENTIALS).toBe(`webcredentials:${expectedRpId('preview')}`);
    expect(expectedRpId('preview')).not.toBe(api![1]);
    expect(expectedRpId('preview')).not.toBe(api![2]);
    expect(JSON.parse(read('../app.json')).expo.ios.associatedDomains).toContain(`webcredentials:${expectedRpId('prod')}`);
  });
});

describe('a preview build refuses every near-miss relying party (T-1253, TST-AUTH-002)', () => {
  const nearMisses = [STAGING, PROD, 'App.zuzime.com', 'x.app.zuzime.com', 'app.zuzime.com.', '', undefined];

  it('create answers NoPasskey before the module is called, for each near miss', async () => {
    const { module, calls } = fakeModule();
    const auth = nativeAuthenticator(module, expectedRpId('preview'));
    for (const id of nearMisses) {
      await expect(auth.create({ ...creation, rp: id === undefined ? { name: 'Zuz' } : { id, name: 'Zuz' } }), JSON.stringify(id)).rejects.toMatchObject({ code: 'NO_PASSKEY' });
    }
    expect(calls).toEqual([]);
  });

  it('get answers NoPasskey before the module is called, for each near miss', async () => {
    const { module, calls } = fakeModule();
    const auth = nativeAuthenticator(module, expectedRpId('preview'));
    for (const id of nearMisses) {
      await expect(auth.get({ ...request, rpId: id }), JSON.stringify(id)).rejects.toMatchObject({ code: 'NO_PASSKEY' });
    }
    expect(calls).toEqual([]);
  });

  it('exactly app.zuzime.com reaches the module, for create and get', async () => {
    const { module, calls } = fakeModule();
    const auth = nativeAuthenticator(module, expectedRpId('preview'));
    await expect(auth.create({ ...creation, rp: { id: PREVIEW, name: 'Zuz' } })).resolves.toBeDefined();
    await expect(auth.get({ ...request, rpId: PREVIEW })).resolves.toBeDefined();
    expect(calls.filter((c) => c.method !== 'isSupported').map((c) => c.method)).toEqual(['create', 'get']);
  });
});

describe('options reach the native module unchanged, and only for this build\'s relying party (T-1252, TST-AUTH-002)', () => {
  it('create passes the server options through as given', async () => {
    const { module, calls } = fakeModule();
    await nativeAuthenticator(module, STAGING).create(creation);
    expect(calls.filter((c) => c.method === 'create')).toHaveLength(1);
    const sent = calls.find((c) => c.method === 'create')!.arg;
    expect(sent).toEqual(creation);
    expect(sent).toMatchObject({ challenge: 'Y2hhbGxlbmdl', user: { id: 'dXNlci0x' }, excludeCredentials: [{ id: 'b2xkLWNyZWQ' }], authenticatorSelection: { residentKey: 'required' } });
  });

  it('get passes the server options through as given', async () => {
    const { module, calls } = fakeModule();
    await nativeAuthenticator(module, STAGING).get(request);
    expect(calls.find((c) => c.method === 'get')!.arg).toEqual(request);
  });

  it('create refuses another rp.id, a missing one and a malformed one with NoPasskey before calling the module', async () => {
    const { module, calls } = fakeModule();
    const auth = nativeAuthenticator(module, STAGING);
    const bad = [
      { ...creation, rp: { id: PROD, name: 'Zuz' } },
      { ...creation, rp: { id: 'evil.example', name: 'Zuz' } },
      { ...creation, rp: { id: `a.${STAGING}`, name: 'Zuz' } },
      { ...creation, rp: { id: 'STAGING.zuzime.com', name: 'Zuz' } },
      { ...creation, rp: { name: 'Zuz' } },
      { ...creation, rp: { id: 7 } },
      { ...creation, rp: undefined },
      { ...creation, rp: null },
      null,
      'staging.zuzime.com',
    ];
    for (const options of bad) await expect(auth.create(options), JSON.stringify(options)).rejects.toMatchObject({ code: 'NO_PASSKEY' });
    expect(calls).toEqual([]);
  });

  it('get refuses another rpId or a missing one with NoPasskey before calling the module', async () => {
    const { module, calls } = fakeModule();
    const auth = nativeAuthenticator(module, PROD);
    const bad = [request, { ...request, rpId: 'evil.example' }, { ...request, rpId: undefined }, { challenge: 'c' }, { ...request, rpId: '' }, { ...request, rpId: 1 }, null, undefined];
    for (const options of bad) await expect(auth.get(options), JSON.stringify(options)).rejects.toMatchObject({ code: 'NO_PASSKEY' });
    expect(calls).toEqual([]);
  });

  it('what is checked is what is sent: a toJSON or getter that swaps the relying party is checked on the snapshot', async () => {
    const { module, calls } = fakeModule();
    const auth = nativeAuthenticator(module, STAGING);
    // Looks like staging to a direct read, serialises as prod: refused.
    const swapped = { ...creation, rp: { id: STAGING, name: 'Zuz' }, toJSON: () => ({ ...creation, rp: { id: PROD, name: 'Zuz' } }) };
    await expect(auth.create(swapped)).rejects.toMatchObject({ code: 'NO_PASSKEY' });
    // Looks like prod to a direct read, serialises as staging: passes, and the module gets the staging snapshot.
    const honest = { ...request, rpId: PROD, toJSON: () => request };
    await auth.get(honest);
    expect(calls.filter((c) => c.method === 'get').map((c) => c.arg)).toEqual([request]);
    // A getter that answers differently on each read cannot split the check from the send.
    let reads = 0;
    const flip = { ...request, get rpId() { return reads++ === 0 ? STAGING : PROD; } };
    await auth.get(flip).catch(() => undefined);
    for (const c of calls.filter((x) => x.method === 'get')) expect((c.arg as { rpId: string }).rpId).toBe(STAGING);
    await expect(auth.get(undefined)).rejects.toMatchObject({ code: 'NO_PASSKEY' });
  });

  it('a prod build accepts zuzime.com and only that', async () => {
    const { module } = fakeModule();
    const auth = nativeAuthenticator(module, PROD);
    await expect(auth.get({ ...request, rpId: PROD })).resolves.toBeDefined();
    await expect(auth.create({ ...creation, rp: { id: PROD, name: 'Zuz' } })).resolves.toBeDefined();
    await expect(auth.create(creation)).rejects.toMatchObject({ code: 'NO_PASSKEY' });
  });
});

describe('the answer leaves as PublicKeyCredential.toJSON() would (T-1252, TST-AUTH-006)', () => {
  it('a registration keeps id, rawId, type, response fields, extension results and the attachment', async () => {
    const out = await nativeAuthenticator(fakeModule().module, STAGING).create(creation);
    expect(out).toEqual(registered);
  });

  it('an assertion has no attestationObject, and a missing rawId or type is filled from the id', async () => {
    const lib = { id: 'Y3JlZC0x', response: { authenticatorData: 'SZYN5YgOjGh0', clientDataJSON: 'eyJ0', signature: 'MEUCIQ', attestationObject: 'x' } };
    const out = await nativeAuthenticator(fakeModule({ get: lib }).module, STAGING).get(request);
    expect(out).toEqual({ id: 'Y3JlZC0x', rawId: 'Y3JlZC0x', type: 'public-key', response: { authenticatorData: 'SZYN5YgOjGh0', clientDataJSON: 'eyJ0', signature: 'MEUCIQ' }, clientExtensionResults: {} });
    expect(out).not.toHaveProperty('authenticatorAttachment');
  });

  it('standard base64 from the platform leaves as base64url, unpadded', async () => {
    const lib = { id: 'a+b/c==', rawId: 'a+b/c==', type: 'public-key', response: { authenticatorData: 'a+b/', clientDataJSON: 'c+d/e=', signature: 'f/g+' } };
    const out = (await nativeAuthenticator(fakeModule({ get: lib }).module, STAGING).get(request)) as typeof asserted;
    expect(out).toMatchObject({ id: 'a-b_c', rawId: 'a-b_c', response: { authenticatorData: 'a-b_', clientDataJSON: 'c-d_e', signature: 'f_g-' } });
  });

  it('a result the library could not have made (no id, no response) is not passed on', async () => {
    const auth = nativeAuthenticator(fakeModule({ get: { id: 'x' }, create: 'nope' }).module, STAGING);
    await expect(auth.get(request)).rejects.toThrow('Passkey result malformed');
    await expect(auth.create(creation)).rejects.toThrow('Passkey result malformed');
  });
});

describe('errors (T-1252, TST-AUTH-001)', () => {
  const run = (m: NativePasskeyModule, which: 'create' | 'get') => (which === 'create' ? nativeAuthenticator(m, STAGING).create(creation) : nativeAuthenticator(m, STAGING).get(request));

  it('the user dismissing the sheet is PasskeyCancelled on both ceremonies', async () => {
    for (const code of ['UserCancelled', 'NotAllowed', 'NotAllowedError', 'AbortError']) {
      for (const which of ['create', 'get'] as const) await expect(run(fakeModule({ throws: libError(code) }).module, which), `${which} ${code}`).rejects.toMatchObject({ code: 'PASSKEY_CANCELLED' });
    }
  });

  it('no support, no credential, no create option and a refused domain are NoPasskey', async () => {
    const refused = libError('RequestFailed', 'Application with identifier com.zuzime.app is not associated with domain staging.zuzime.com');
    const android = libError('RequestFailed', 'The calling app is not associated with the requested RP ID: unable to verify the Digital Asset Links for the RP ID.');
    const android2 = libError('RequestFailed', 'RP ID cannot be validated');
    for (const err of [android, android2, libError('NotSupported'), libError('NoCredentials'), libError('NoCreateOption'), libError('NotConfigured'), libError('BadConfiguration', 'RP ID cannot be validated.'), refused]) {
      for (const which of ['create', 'get'] as const) await expect(run(fakeModule({ throws: err }).module, which), `${which} ${err.error}`).rejects.toMatchObject({ code: 'NO_PASSKEY' });
    }
  });

  it('a passkey that is already on the phone is told apart, and only when one is being made (T-1747)', async () => {
    const { module } = fakeModule({ throws: libError('CredentialAlreadyExists') });
    await expect(run(module, 'create')).rejects.toMatchObject({ code: 'PASSKEY_EXISTS' });
    await expect(run(module, 'get')).rejects.not.toHaveProperty('code');
  });

  it('isSupported() === false is NoPasskey and the ceremony is never started', async () => {
    const { module, calls } = fakeModule({ supported: false });
    await expect(run(module, 'get')).rejects.toMatchObject({ code: 'NO_PASSKEY' });
    await expect(run(module, 'create')).rejects.toMatchObject({ code: 'NO_PASSKEY' });
    expect(calls.filter((c) => c.method !== 'isSupported')).toEqual([]);
  });

  it('anything else rethrows without the options, the response or the native message', async () => {
    const secret = 'challenge=Y2hhbGxlbmdl user=noa@example.com';
    for (const which of ['create', 'get'] as const) {
      const err = await run(fakeModule({ throws: libError('TimedOut', secret) }).module, which).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('TimedOut');
      expect(JSON.stringify([(err as Error).message, (err as Error).name, Object.keys(err as object)])).not.toMatch(/Y2hhbGxlbmdl|noa@example|native detail/);
      expect((err as Error).cause).toBeUndefined();
    }
    const odd = await run(fakeModule({ throws: new Error(secret) }).module, 'get').catch((e: unknown) => e);
    expect((odd as Error).message).not.toContain('Y2hhbGxlbmdl');
  });

  it('a cancel or no-passkey carries no native message either', async () => {
    const err = await run(fakeModule({ throws: libError('UserCancelled', 'user@example.com') }).module, 'get').catch((e: unknown) => e);
    expect(String((err as Error).message)).not.toContain('example.com');
  });
});
