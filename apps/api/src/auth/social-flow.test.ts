// T-1916 (REQ-AUTH-004, REQ-AUTH-003): sign in with Apple or Google through the browser, driven through the HTTP dispatcher with the
// FederatedIdPPort simulator: start, the provider's callback, the exchange for a session. The two-connection cases are in social-flow.pg.test.ts.
import { randomBytes, randomUUID } from 'node:crypto';
import { Secret } from '@zuz/domain';
import { FederatedIdPError, SIM_OTP_CODE, SimPasskeyDevice, type FederatedIdentity } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App, type AppOptions } from '../app.ts';
import { StaticFlags, type FeatureFlags } from '../billing/capabilities.ts';
import { sha256Url } from '../crypto/hash.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database } from '../db.ts';
import type { HttpResponse } from '../http.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { socialBrowser, SOCIAL_TEST } from '../test-social.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { SOCIAL_CODE_TTL_MS, SOCIAL_MAX_WRONG_VERIFIERS, SOCIAL_STATE_TTL_MS } from './repository.ts';
import { SocialFlows } from './social-flow.ts';
import { ACCESS_TTL_MS, generateSigningKey } from './tokens.ts';

const T0 = new Date('2026-12-22T09:00:00Z');
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
let on = true;
const base = new StaticFlags(undefined, { 'p2p.enabled': true, 'payouts.nium': true, 'mcp.enabled': true });
const flags: FeatureFlags = { isOn: (k) => (k === 'auth.social.enabled' ? on : base.isOn(k)), keys: () => base.keys() };
let now = T0;
let raw: TestDatabase;
let db: Database;
let openTransactions = 0;
let host: SimulatorHost;
let options: AppOptions;
let app: App;
let web: ReturnType<typeof socialBrowser>;
let seq = 0;

beforeAll(async () => {
  raw = await createTestDatabase();
  db = {
    query: raw.query,
    transaction: async (fn) => {
      openTransactions += 1;
      try {
        return await raw.transaction(fn);
      } finally {
        openTransactions -= 1;
      }
    },
  };
  host = new SimulatorHost();
  options = { db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags, pii, identity: new PostgresIdentityRepository(db, pii), social: SOCIAL_TEST };
  app = createApp(options);
  web = socialBrowser(app);
}, 60_000);
afterAll(async () => raw.close());
beforeEach(() => {
  now = T0;
  on = true;
});
afterEach(() => void vi.restoreAllMocks());

const idp = () => host.simulators['federated-idp'];
const count = async (sql: string, params: unknown[] = []) => Number((await raw.query<{ n: string }>(sql, params)).rows[0]!.n);
const accounts = () => count('select count(*) as n from identity.user_account');
const sessionsOn = (deviceId: string) => count('select count(*) as n from identity.session where device_id = $1', [deviceId]);
const flows = () => count('select count(*) as n from identity.social_flow');
const tokensOf = (r: HttpResponse) => (r.body as { tokens: { accessToken: string; refreshToken: string; accessExpiresAt: string; restrictedUntil?: string } }).tokens;
const locationOf = (r: HttpResponse) => r.headers!['location']!;
/** An answer without its trace id: what a caller can tell one refusal from another by. */
const told = (r: HttpResponse) => ({ status: r.status, body: { ...(r.body as object), traceId: undefined } });

/** A signed-up member; with `link`, linked to the simulator's person `name` at both providers. */
async function member(link = true) {
  const n = ++seq;
  const phone = `+97250${String(1_916_000 + n)}`;
  const { otpId } = await app.services.otp.start({ phone, locale: 'en' });
  const { otpSessionToken } = await app.services.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const signUp = { otpSessionToken: otpSessionToken!, deviceId: `phone-${n}`, deviceName: 'Phone' };
  const step = await app.services.passkeys.register(signUp);
  await app.services.passkeys.register({ ...signUp, response: await new SimPasskeyDevice().register(step.options!) });
  const partyId = (await app.services.identity.findUserByPhone(phone))!.partyId;
  const name = `t1916m${n}`;
  const linkBoth = async () => {
    for (const provider of ['apple', 'google'] as const) await app.services.socialLinks.link(partyId, provider, { subject: `${provider}:${name}` });
  };
  if (link) await linkBoth();
  return { partyId, phone, name, linkBoth, device: `new-${n}` };
}

/** The one address every outcome goes to (T-2129): the https one the app claims. */
const RETURN = 'https://zuzime.com/auth/social';
const REFUSED = `${RETURN}?error=refused`;

describe('browser sign-in (T-1916, TST-AUTH-004)', () => {
  it.each(['apple', 'google'] as const)('%s: start, callback and exchange end in an ordinary session and one new-device event', async (provider) => {
    const m = await member();
    const flow = await web.start(provider, m.device);
    const back = await web.callback({ state: flow.state, code: `ok:${m.name}` });
    expect(back.status).toBe(302);
    expect(back.body).toBeUndefined();
    expect(back.headers).toMatchObject({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    expect(locationOf(back)).toMatch(/^https:\/\/zuzime\.com\/auth\/social\?code=[A-Za-z0-9_-]{43}$/);
    const code = new URL(locationOf(back)).searchParams.get('code')!;
    const r = await web.exchange({ code, verifier: flow.verifier, deviceId: m.device });
    expect(r.status).toBe(200);
    const tokens = tokensOf(r);
    expect(Date.parse(tokens.accessExpiresAt) - now.getTime()).toBe(ACCESS_TTL_MS);
    expect(tokens.restrictedUntil).toBeUndefined();
    expect(await app.services.tokens.verifyAccess(tokens.accessToken)).toMatchObject({ partyId: m.partyId, deviceId: m.device });
    expect((await app.services.tokens.refresh(tokens.refreshToken, m.device)).refreshToken).not.toBe(tokens.refreshToken);
    const events = (await app.services.authEvents.list(m.partyId)).filter((e) => e.type === 'new_device_sign_in');
    expect(events.map((e) => e.deviceId)).toEqual([m.device]);
    expect((await web.signIn(provider, m.name, m.device)).status).toBe(200);
    expect(await app.services.authEvents.list(m.partyId)).toHaveLength(events.length);
  });

  it('the provider is given the configured redirect address at both calls, whatever Host the request names', async () => {
    const asked = vi.spyOn(idp(), 'authorizationUrl');
    const swapped = vi.spyOn(idp(), 'exchangeCode');
    const m = await member();
    expect((await socialBrowser(app, { host: 'elsewhere.example', 'x-forwarded-host': 'elsewhere.example' }).signIn('google', m.name, m.device)).status).toBe(200);
    expect(asked.mock.calls[0]![1].redirectUri).toBe(SOCIAL_TEST.callbackUrl);
    expect(swapped.mock.calls[0]![1].redirectUri).toBe(SOCIAL_TEST.callbackUrl);
  });

  it('state, nonce and code are 256 random bits each and no two flows share one; the store holds hashes of state and code', async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      const flow = await web.start('google', 'd-random');
      const back = await web.callback({ state: flow.state, code: 'ok:nobody' });
      const code = new URL(locationOf(back)).searchParams.get('code')!;
      for (const v of [flow.state, flow.nonce, code]) {
        expect(Buffer.from(v, 'base64url')).toHaveLength(32);
        seen.add(v);
      }
      const row = JSON.stringify((await raw.query('select * from identity.social_flow where nonce = $1', [flow.nonce])).rows);
      expect(row).not.toContain(flow.state);
      expect(row).not.toContain(code);
    }
    expect(seen.size).toBe(60);
  });

  it('answers when the state expires, and starts nothing for a malformed request', async () => {
    const good = { provider: 'apple', deviceId: 'd-1', challenge: 'c'.repeat(43) };
    const r = await web.post('start', good);
    expect(r.body).toEqual({ url: expect.stringMatching(/^https:\/\/appleid\.apple\.com\//), expiresAt: new Date(T0.getTime() + SOCIAL_STATE_TTL_MS).toISOString() });
    const before = await flows();
    const bad = [{ provider: 'facebook' }, { provider: undefined }, { deviceId: '' }, { deviceId: 'x'.repeat(129) }, { deviceId: 'a\u0000b' }, { deviceId: '\uD800' }, { deviceId: 7 }, { challenge: 'c'.repeat(42) }, { challenge: 'c'.repeat(44) }, { challenge: `${'c'.repeat(42)}+` }, { challenge: undefined }];
    for (const b of bad) expect((await web.post('start', { ...good, ...b })).body, JSON.stringify(b)).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await web.post('start', null)).status).toBe(422);
    expect(await flows()).toBe(before);
  });

  it('a verifier of 43 to 128 unreserved characters is taken; any other form is 422 and leaves the code good', async () => {
    const m = await member();
    const c = await web.code('apple', m.name, m.device);
    for (const verifier of ['v'.repeat(42), 'v'.repeat(129), `${'v'.repeat(43)}+`, `${'v'.repeat(43)}\n`, '', undefined, 7]) expect((await web.exchange({ ...c, verifier })).status, String(verifier)).toBe(422);
    for (const code of ['x'.repeat(42), 'x'.repeat(44), `${'x'.repeat(42)}=`, undefined]) expect((await web.exchange({ ...c, code })).status, String(code)).toBe(422);
    expect((await web.exchange({ ...c, deviceId: '' })).status).toBe(422);
    expect((await web.exchange(null)).status).toBe(422);
    expect((await web.exchange(c)).status).toBe(200);
    const verifier = '-._~'.repeat(32);
    const started = await web.post('start', { provider: 'apple', deviceId: m.device, challenge: sha256Url(verifier) });
    const state = new URL((started.body as { url: string }).url).searchParams.get('state')!;
    const code = new URL(locationOf(await web.callback({ state, code: `ok:${m.name}` }))).searchParams.get('code')!;
    expect((await web.exchange({ code, verifier, deviceId: m.device })).status).toBe(200);
  });

  it('a state is good once: a repeated callback is refused, asks the provider nothing and leaves the first code good', async () => {
    const m = await member();
    const flow = await web.start('google', m.device);
    const first = await web.callback({ state: flow.state, code: `ok:${m.name}` });
    const swapped = vi.spyOn(idp(), 'exchangeCode');
    const second = await web.callback({ state: flow.state, code: `ok:${m.name}` });
    expect([second.status, locationOf(second)]).toEqual([302, REFUSED]);
    expect(swapped).not.toHaveBeenCalled();
    const code = new URL(locationOf(first)).searchParams.get('code')!;
    expect((await web.exchange({ code, verifier: flow.verifier, deviceId: m.device })).status).toBe(200);
  });

  it('a provider code used twice, declined, or answered with another nonce is refused like an unknown, expired or missing state', async () => {
    const m = await member();
    const real = idp().exchangeCode.bind(idp());
    const spent = new Set<string>();
    const swapped = vi.spyOn(idp(), 'exchangeCode').mockImplementation(async (provider, input) => {
      if (spent.has(input.code)) throw new FederatedIdPError('INVALID_CODE', 'used');
      spent.add(input.code);
      return real(provider, input);
    });
    const state = async () => (await web.start('apple', m.device)).state;
    expect(locationOf(await web.callback({ state: await state(), code: `ok:${m.name}` }))).toContain('?code=');
    const answers = [
      await web.callback({ state: await state(), code: `ok:${m.name}` }),
      await web.callback({ state: await state(), code: 'declined' }),
      await web.callback({ state: await state(), code: `ok:${m.name}:nonce=another` }),
      await web.callback({ state: await state() }),
      await web.callback({ state: await state(), code: 'x'.repeat(2049) }),
      await web.callback({ state: await state(), error: 'invalid_request' }),
      await web.callback({ state: 's'.repeat(43), code: `ok:${m.name}` }),
      await web.callback({ state: 'short', code: `ok:${m.name}` }),
      await web.callback({ code: `ok:${m.name}` }),
      await web.callback({ error: 'access_denied' }),
    ];
    const late = await state();
    now = new Date(T0.getTime() + SOCIAL_STATE_TTL_MS);
    answers.push(await web.callback({ state: late, code: `ok:${m.name}-late` }));
    const shape = (r: HttpResponse) => ({ ...r, headers: { ...r.headers, 'x-trace-id': '' } });
    for (const r of answers) expect(shape(r)).toEqual(shape(answers[0]!));
    expect(locationOf(answers[0]!)).toBe(REFUSED);
    expect(swapped).toHaveBeenCalledTimes(4); // the good one and three it declined: a request that cannot be good is not passed on
  });

  it('a person who cancels comes back as cancelled, an outage as unavailable, and neither leaves a flow', async () => {
    const before = await flows();
    const ends = async (query: Record<string, string>) => locationOf(await web.callback({ state: (await web.start('apple', 'd-end')).state, ...query }));
    for (const error of ['access_denied', 'user_cancelled_authorize']) expect(await ends({ error })).toBe(`${RETURN}?error=cancelled`);
    expect(await ends({ code: 'outage' })).toBe(`${RETURN}?error=unavailable`);
    for (const error of ['server_error', 'temporarily_unavailable']) expect(await ends({ error })).toBe(`${RETURN}?error=unavailable`);
    expect(await ends({ code: 'declined' })).toBe(REFUSED);
    expect(await flows()).toBe(before);
  });

  it('a provider that does not answer in time is an outage at the callback and at the start', async () => {
    const m = await member();
    const { identity, tokens, clock, authEvents, socialLinks, revoker } = app.services;
    const social = new SocialFlows({ flags, port: idp, identity, tokens, clock, events: authEvents, links: socialLinks, revoker: () => revoker, callbackUrl: SOCIAL_TEST.callbackUrl, providerWaitMs: 20 });
    const before = await flows();
    const flow = await web.start('apple', m.device);
    let fail = (_: Error): void => undefined;
    vi.spyOn(idp(), 'exchangeCode').mockReturnValue(new Promise<FederatedIdentity>((_, reject) => (fail = reject)));
    expect(await social.callback({ state: flow.state, code: `ok:${m.name}` })).toBe(`${RETURN}?error=unavailable`);
    expect(await flows()).toBe(before);
    fail(new Error('late')); // an answer after the bound is dropped: an unhandled rejection fails the run
    await new Promise((r) => setTimeout(r, 5));
    vi.spyOn(idp(), 'authorizationUrl').mockReturnValue(new Promise(() => undefined));
    await expect(social.start({ provider: 'apple', deviceId: m.device, challenge: 'c'.repeat(43) })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('no transaction is open while the provider is asked', async () => {
    const m = await member();
    const real = idp().exchangeCode.bind(idp());
    const open: number[] = [];
    vi.spyOn(idp(), 'exchangeCode').mockImplementation(async (...a) => {
      open.push(openTransactions);
      return real(...a);
    });
    expect((await web.signIn('apple', m.name, m.device)).status).toBe(200);
    expect(open).toEqual([0]);
  });

  it('a code used twice, unknown, expired, with a wrong verifier, from another device or of a link flow: one answer and no session', async () => {
    const m = await member();
    const good = () => web.code('apple', m.name, m.device);
    const other = randomBytes(32).toString('base64url');
    const used = await good();
    expect((await web.exchange(used)).status).toBe(200);
    const before = await sessionsOn(m.device);
    const [wrong, elsewhere, stale] = [await good(), await good(), await good()];
    const link = { flowId: randomUUID(), state: randomBytes(32).toString('base64url'), code: randomBytes(32).toString('base64url'), verifier: 'v'.repeat(43) };
    await app.services.identity.saveSocialFlow({ flowId: link.flowId, state: link.state, mode: 'link', provider: 'apple', deviceId: m.device, challenge: sha256Url(link.verifier), nonce: 'n', partyId: m.partyId, sessionId: randomUUID() }, now.toISOString());
    const linkCode = new URL(locationOf(await web.callback({ state: link.state, code: `ok:${m.name}` }))).searchParams.get('code')!;
    const answers = [
      await web.exchange(used),
      await web.exchange({ ...wrong, code: other }),
      await web.exchange({ ...wrong, verifier: other }),
      await web.exchange({ ...elsewhere, deviceId: 'another-device' }),
      await web.exchange({ code: linkCode, verifier: link.verifier, deviceId: m.device }),
    ];
    now = new Date(T0.getTime() + SOCIAL_CODE_TTL_MS);
    answers.push(await web.exchange(stale));
    for (const r of answers) expect(told(r)).toEqual(told(answers[0]!));
    expect(answers[0]).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    expect(await sessionsOn(m.device)).toBe(before);
    expect(await sessionsOn('another-device')).toBe(0);
  });

  it('after five wrong verifiers the right one is refused', async () => {
    const m = await member();
    const c = await web.code('google', m.name, m.device);
    for (let i = 0; i < SOCIAL_MAX_WRONG_VERIFIERS; i += 1) expect((await web.exchange({ ...c, verifier: 'w'.repeat(43) })).status).toBe(401);
    expect((await web.exchange(c)).status).toBe(401);
  });

  it('a link flow keeps the Apple token sealed until its completion; a sign-in keeps none', async () => {
    const m = await member();
    const state = randomBytes(32).toString('base64url');
    const flowId = randomUUID();
    await app.services.identity.saveSocialFlow({ flowId, state, mode: 'link', provider: 'apple', deviceId: m.device, challenge: 'c'.repeat(43), nonce: 'n', partyId: m.partyId, sessionId: randomUUID() }, now.toISOString());
    await web.callback({ state, code: `ok:${m.name}` });
    const row = (await raw.query<{ refresh_token_sealed: Uint8Array }>('select refresh_token_sealed from identity.social_flow where id = $1', [flowId])).rows[0]!;
    expect(app.services.socialLinks.openFlowToken(row.refresh_token_sealed)).toBe(`rt_apple_${m.name}`);
    const seal = vi.spyOn(app.services.socialLinks, 'sealFlowToken');
    await web.code('apple', m.name, m.device);
    expect(seal).not.toHaveBeenCalled();
  });

  it('the code stays spent when the session cannot be written', async () => {
    const m = await member();
    const c = await web.code('apple', m.name, m.device);
    vi.spyOn(app.services.tokens, 'issue').mockRejectedValueOnce(new Error('injected'));
    expect((await web.exchange(c)).status).toBe(500);
    expect((await web.exchange(c)).status).toBe(401);
    expect(await sessionsOn(m.device)).toBe(0);
  });
});

describe('whom it signs in (T-1916, TST-AUTH-004)', () => {
  it('an unlinked subject is NOT_FOUND and no account is made', async () => {
    await member();
    const before = await accounts();
    const r = await web.signIn('google', 'stranger', 'd-stranger');
    expect(r).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    expect(JSON.stringify(r)).not.toContain('stranger');
    expect(await accounts()).toBe(before);
    expect(await sessionsOn('d-stranger')).toBe(0);
  });

  it('two people whose provider accounts carry one address are told apart by subject alone', async () => {
    const [a, b] = [await member(), await member()];
    const real = idp().exchangeCode.bind(idp());
    vi.spyOn(idp(), 'exchangeCode').mockImplementation(async (...args) => ({ ...(await real(...args)), email: 'same@example.test' }));
    for (const m of [a, b]) expect(await app.services.tokens.verifyAccess(tokensOf(await web.signIn('google', m.name, m.device)).accessToken)).toMatchObject({ partyId: m.partyId });
    expect((await web.signIn('google', 'third', 'd-third')).status).toBe(404);
  });

  it('a subject linked at one provider is unknown at the other', async () => {
    const m = await member(false);
    await app.services.socialLinks.link(m.partyId, 'apple', { subject: `apple:${m.name}` });
    expect((await web.signIn('google', m.name, m.device)).status).toBe(404);
    expect((await web.signIn('apple', m.name, m.device)).status).toBe(200);
  });

  it('a closed account gets the one refusal, writes no device and no session', async () => {
    const m = await member();
    await app.services.identity.setUserStatus(m.partyId, 'closed');
    const c = await web.code('apple', m.name, m.device);
    const r = await web.exchange(c);
    expect(told(r)).toEqual(told(await web.exchange(c)));
    expect(r.status).toBe(401);
    expect((await app.services.identity.listDevices(m.partyId)).map((d) => d.deviceId)).not.toContain(m.device);
    expect(await sessionsOn(m.device)).toBe(0);
  });

  it('an account closed, or a link ended, between the code and the session: no session', async () => {
    const [closed, unlinked] = [await member(), await member()];
    const { identity, tokens } = app.services;
    const real = tokens.issue.bind(tokens);
    const before = (act: () => Promise<unknown>) => vi.spyOn(tokens, 'issue').mockImplementationOnce(async (...a) => (await act(), real(...a)));
    before(() => identity.setUserStatus(closed.partyId, 'closed'));
    const c = await web.code('apple', closed.name, closed.device);
    const r = await web.exchange(c);
    expect(told(r)).toEqual(told(await web.exchange(c)));
    before(() => identity.endSocialLink(unlinked.partyId, 'apple'));
    const gone = await web.signIn('apple', unlinked.name, unlinked.device);
    expect(told(gone)).toEqual(told(await web.signIn('apple', 'stranger', 'd-stranger')));
    expect(gone.status).toBe(404);
    expect([await sessionsOn(closed.device), await sessionsOn(unlinked.device)]).toEqual([0, 0]);
  });

  it('a link that moved to another member before the session is written gives no session', async () => {
    const [a, b] = [await member(), await member(false)];
    const { tokens, identity, socialLinks } = app.services;
    const real = tokens.issue.bind(tokens);
    vi.spyOn(tokens, 'issue').mockImplementationOnce(async (...args) => {
      await identity.endSocialLink(a.partyId, 'apple');
      await socialLinks.link(b.partyId, 'apple', { subject: `apple:${a.name}` });
      return real(...args);
    });
    expect((await web.signIn('apple', a.name, a.device)).status).toBe(404);
    expect(await sessionsOn(a.device)).toBe(0);
  });

  it('an account in the recovery hold gets a pair that carries the hold', async () => {
    const m = await member();
    const until = new Date(T0.getTime() + 24 * 3_600_000).toISOString();
    await app.services.identity.setRestriction(m.partyId, until, 'otp_recovery');
    const tokens = tokensOf(await web.signIn('google', m.name, m.device));
    expect(tokens.restrictedUntil).toBe(until);
    expect(await app.services.tokens.verifyAccess(tokens.accessToken)).toMatchObject({ restrictedUntil: until });
  });

  it('the session carries the roles the account holds when it is written (T-1889)', async () => {
    const m = await member();
    const { tokens, identity } = app.services;
    const real = tokens.issue.bind(tokens);
    vi.spyOn(tokens, 'issue').mockImplementationOnce(async (...a) => {
      await identity.setUserRoles(m.partyId, ['member', 'org_finance']);
      return real(...a);
    });
    expect((await tokens.verifyAccess(tokensOf(await web.signIn('apple', m.name, m.device)).accessToken)).roles).toEqual(['member', 'org_finance']);
  });
});

describe('what the session may do (T-1916, TST-AUTH-004)', () => {
  it('it reads the balance; a send, a payout, a new passkey and a grant approval each ask for the passkey', async () => {
    const m = await member();
    const { accessToken } = tokensOf(await web.signIn('apple', m.name, m.device));
    const call = (method: string, url: string, body?: unknown) => dispatch(app, { method, url: `/v1${url}`, headers: { authorization: `Bearer ${accessToken}`, 'idempotency-key': 'key-t1916-0001' }, rawBody: body === undefined ? '' : JSON.stringify(body) });
    expect((await call('GET', '/accounts')).status).toBe(200);
    for (const [url, body] of [
      ['/transfers', {}],
      ['/payouts', {}],
      ['/auth/passkeys/register', { deviceId: 'd-2' }],
      [`/oauth/requests/${randomUUID()}/approve`, { scopes: ['balances:read'] }],
    ] as const) expect(await call('POST', url, body), url).toMatchObject({ status: 401, body: { code: 'STEP_UP_REQUIRED' } });
  });
});

describe('off means off (T-1916, TST-AUTH-004)', () => {
  const providers = async (a: App) => (await dispatch(a, { method: 'GET', url: '/v1/auth/social/providers', headers: {}, rawBody: '' })).body;
  const everywhere = async (a: App) => {
    const w = socialBrowser(a);
    return [await w.post('start', { provider: 'apple', deviceId: 'd', challenge: 'c'.repeat(43) }), await w.callback({ state: 's'.repeat(43), code: 'ok:x' }), await w.exchange({ code: 'x'.repeat(43), verifier: 'v'.repeat(43), deviceId: 'd' })];
  };

  it('on and configured lists both providers together', async () => {
    expect(await providers(app)).toEqual({ providers: ['apple', 'google'] });
  });

  it('with the flag off, or on with no configuration: an empty list and FEATURE_OFF on all three', async () => {
    const { social: _none, ...rest } = options;
    const unconfigured = createApp(rest);
    const before = await flows();
    for (const [a, flag] of [[app, false], [unconfigured, true]] as const) {
      on = flag;
      expect(await providers(a)).toEqual({ providers: [] });
      for (const r of await everywhere(a)) expect(r).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
    }
    expect(await flows()).toBe(before);
  });

  it('switching the flag off ends the flows already started, at the callback and at the exchange', async () => {
    const m = await member();
    const [flow, c] = [await web.start('apple', m.device), await web.code('apple', m.name, m.device)];
    on = false;
    expect(await web.callback({ state: flow.state, code: `ok:${m.name}` })).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
    expect(await web.exchange(c)).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
    expect(await sessionsOn(m.device)).toBe(0);
  });
});

describe('limits and text (T-1916, TST-AUTH-004)', () => {
  it('start and exchange share the ceremony limit of an address; the callback counts in a bucket of its own', async () => {
    const small = createApp({ ...options, authCeremonyRatePerMinute: 2 });
    const w = socialBrowser(small, { 'x-forwarded-for': '203.0.113.16' });
    const limited = { status: 429, body: { code: 'RATE_LIMITED' } };
    const start = () => w.post('start', { provider: 'apple', deviceId: 'd', challenge: 'c'.repeat(43) });
    const exchange = () => w.exchange({ code: 'x'.repeat(43), verifier: 'v'.repeat(43), deviceId: 'd' });
    expect([(await start()).status, (await exchange()).status]).toEqual([200, 401]);
    expect(await start()).toMatchObject(limited);
    expect(await exchange()).toMatchObject(limited);
    expect([(await w.callback({})).status, (await w.callback({})).status]).toEqual([302, 302]);
    expect(await w.callback({})).toMatchObject(limited);
    expect((await socialBrowser(small, { 'x-forwarded-for': '203.0.113.17' }).callback({})).status).toBe(302);
  });

  it('no log line, redirect or error holds a code, state, nonce, verifier, subject or token', async () => {
    const m = await member();
    const written: string[] = [];
    const keep = (...args: unknown[]) => void written.push(...args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))));
    for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, k).mockImplementation(keep);
    const flow = await web.start('apple', m.device);
    const refused = [await web.callback({ state: flow.state, code: 'provider-code', error_description: 'person@example.test' })];
    const second = await web.start('apple', m.device);
    vi.spyOn(app.services.identity, 'saveSocialCode').mockRejectedValueOnce(new Error(`driver: ${second.nonce} apple:${m.name}`));
    refused.push(await web.callback({ state: second.state, code: `ok:${m.name}` }));
    expect(locationOf(refused[1]!)).toBe(`${RETURN}?error=unavailable`);
    const c = await web.code('google', m.name, m.device);
    refused.push(await web.exchange({ ...c, verifier: 'w'.repeat(43) }), await web.signIn('google', 'stranger', m.device));
    const good = await web.exchange(c);
    expect(written).toEqual([JSON.stringify({ level: 'warn', event: 'auth.social_callback_internal', errorClass: 'Error' })]);
    const text = `${written.join('\n')}\n${JSON.stringify(refused)}`;
    for (const secret of [flow.state, flow.nonce, flow.verifier, second.state, second.nonce, 'provider-code', 'person@', c.code, c.verifier, m.name, 'stranger', m.partyId, `rt_apple_${m.name}`, tokensOf(good).accessToken, tokensOf(good).refreshToken]) expect(text).not.toContain(secret);
  });
});
