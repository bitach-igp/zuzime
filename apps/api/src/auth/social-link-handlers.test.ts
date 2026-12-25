// T-1918 (REQ-AUTH-013, REQ-AUTH-006, REQ-AUTH-003): a signed-in member links and unlinks Apple or Google, driven through the HTTP dispatcher
// with the FederatedIdPPort simulator. The two-connection cases are in social-link-handlers.pg.test.ts.
import { createHash, randomBytes } from 'node:crypto';
import { Secret } from '@zuz/domain';
import { FederatedIdPError, SIM_OTP_CODE, SimPasskeyDevice, type FederatedIdentity } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App, type AppOptions } from '../app.ts';
import { StaticFlags, type FeatureFlags } from '../billing/capabilities.ts';
import { sha256Url } from '../crypto/hash.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import type { HttpResponse } from '../http.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { linkingPhone, signInPhone, signUpPhone, socialBrowser, SOCIAL_TEST } from '../test-social.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { SOCIAL_CODE_TTL_MS } from './repository.ts';
import { SocialFlows } from './social-flow.ts';
import { linkRevokeKey, SocialTokenRevoker } from './social.ts';
import { STEP_UP_TTL_MS } from './step-up.ts';
import { generateSigningKey } from './tokens.ts';

const T0 = new Date('2026-12-22T09:00:00Z');
/** The one address every outcome goes to (T-2129): the https one the app claims. */
const RETURN = 'https://zuzime.com/auth/social';
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const base = new StaticFlags();
let on = true;
const flags: FeatureFlags = { isOn: (k) => (k === 'auth.social.enabled' ? on : base.isOn(k)), keys: () => base.keys() };
let now = T0;
let raw: TestDatabase;
let openTransactions = 0;
let statements: string[] = [];
let host: SimulatorHost;
let options: AppOptions;
let app: App;
let seq = 0;

beforeAll(async () => {
  raw = await createTestDatabase();
  const counted = (c: SqlClient): SqlClient => ({ query: (t, p) => (statements.push(t), c.query(t, p)) });
  const db: Database = {
    ...counted(raw),
    transaction: async (fn) => {
      openTransactions += 1;
      try {
        return await raw.transaction((tx) => fn(counted(tx)));
      } finally {
        openTransactions -= 1;
      }
    },
  };
  host = new SimulatorHost();
  options = { db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags, pii, identity: new PostgresIdentityRepository(db, pii), social: SOCIAL_TEST };
  app = createApp(options);
}, 60_000);
afterAll(async () => raw.close());
beforeEach(() => {
  now = T0;
  on = true;
});
afterEach(() => void vi.restoreAllMocks());

const idp = () => host.simulators['federated-idp'];
const count = async (sql: string, params: unknown[] = []) => Number((await raw.query<{ n: string }>(sql, params)).rows[0]!.n);
const flowsOf = (partyId: string) => count('select count(*) as n from identity.social_flow where party_id = $1', [partyId]);
const cases = async (partyId: string) => (await raw.query<{ dedupe_key: string; status: string; payload: { failure: string } }>(`select dedupe_key, status, payload from ops.case where kind = 'apple_revoke_failed' and payload->>'partyId' = $1 order by opened_at, id`, [partyId])).rows;
/** The tokens of a member that wait for a new try (T-2169). */
const kept = (partyId: string) => count('select count(*) as n from identity.social_revocation where party_id = $1', [partyId]);
const events = async (partyId: string) => (await app.services.authEvents.list(partyId)).filter((e) => e.type.startsWith('sign_in_method_'));
const linksOf = (partyId: string) => app.services.identity.listSocialLinks(partyId);
/** An answer without its trace id: what a caller can tell one refusal from another by. */
const told = (r: HttpResponse) => ({ status: r.status, body: { ...(r.body as object), traceId: undefined } });
const view = (apple: boolean, google: boolean, canLink = true) => ({ status: 200, body: { canLink, methods: [{ provider: 'apple', linked: apple }, { provider: 'google', linked: google }] } });
const answer = (status: number, code: string) => ({ status, body: { code } });
/** Every revoke the provider is asked for: the token, the key, and how many transactions were open. */
const watchRevokes = () => {
  const real = idp().revoke.bind(idp());
  const asked: { token: string; key: string; open: number }[] = [];
  const spy = vi.spyOn(idp(), 'revoke').mockImplementation(async (provider, token, key) => {
    asked.push({ token, key, open: openTransactions });
    return real(provider, token, key);
  });
  return { asked, spy, tokens: () => asked.map((a) => a.token) };
};

/** A signed-in member with a fresh step-up; the simulator's person `name` is theirs. */
async function member() {
  const n = ++seq;
  const session = await signUpPhone(app, `+97250${String(1_918_000 + n)}`, `phone-${n}`);
  return { ...session, name: `t1918m${n}`, app: linkingPhone(app, session) };
}
/** Runs `act` once, right after the completion has taken its code. */
const afterTheCode = (act: () => Promise<unknown>) => {
  const { identity } = app.services;
  const real = identity.takeSocialCode.bind(identity);
  vi.spyOn(identity, 'takeSocialCode').mockImplementationOnce(async (...a) => {
    const taken = await real(...a);
    await act();
    return taken;
  });
};
const hold = (partyId: string) => app.services.identity.setRestriction(partyId, new Date(T0.getTime() + 24 * 3_600_000).toISOString(), 'otp_recovery');
const signIn = (provider: 'apple' | 'google', name: string) => socialBrowser(app).signIn(provider, name, `social-${name}`);

const recover = async (phone: string) => {
  const { otp, recovery } = app.services;
  const { otpId } = await otp.start({ phone, locale: 'en' });
  const input = { otpSessionToken: (await otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'recovery' })).otpSessionToken!, deviceId: 'recovered', deviceName: 'new' };
  return recovery.recover({ ...input, response: await new SimPasskeyDevice().register((await recovery.recover(input)).options!) });
};

describe('linking (T-1918, TST-AUTH-013)', () => {
  it.each(['apple', 'google'] as const)('%s: start, callback and completion write the link, one event, and the next sign-in works', async (provider) => {
    const m = await member();
    expect(await m.app.methods()).toMatchObject(view(false, false));
    expect((await signIn(provider, m.name)).status).toBe(404);
    const c = await m.app.code(provider, m.name);
    const flowId = (await raw.query<{ id: string }>('select id from identity.social_flow where party_id = $1', [m.partyId])).rows[0]!.id;
    expect(await linksOf(m.partyId)).toEqual([]); // the provider's page alone links nothing
    expect(await m.app.complete(c)).toMatchObject(view(provider === 'apple', provider === 'google'));
    expect(await m.app.methods()).toMatchObject(view(provider === 'apple', provider === 'google'));
    expect((await signIn(provider, m.name)).status).toBe(200);
    expect(await events(m.partyId)).toEqual([{ type: 'sign_in_method_added', partyId: m.partyId, deviceId: m.deviceId, at: T0.toISOString(), provider, changeId: flowId }]);
    expect(await app.services.socialLinks.takeForRevoke(m.partyId, 'apple')).toBe(provider === 'apple' ? `rt_apple_${m.name}` : undefined);
    expect(await flowsOf(m.partyId)).toBe(0);
    expect(await cases(m.partyId)).toEqual([]);
  });

  it('every outcome of a link comes back to the one https address, with one code or one error (T-2129)', async () => {
    const m = await member();
    const ends = async (query: Record<string, string>) => {
      const r = await socialBrowser(app).callback({ state: (await m.app.started('apple')).state, ...query });
      expect(r).toMatchObject({ status: 302, headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
      return r.headers!['location'];
    };
    expect(await ends({ code: `ok:${m.name}` })).toMatch(/^https:\/\/zuzime\.com\/auth\/social\?code=[A-Za-z0-9_-]{43}$/);
    expect(await ends({ error: 'access_denied' })).toBe(`${RETURN}?error=cancelled`);
    expect(await ends({ code: 'outage' })).toBe(`${RETURN}?error=unavailable`);
    expect(await ends({ code: 'declined' })).toBe(`${RETURN}?error=refused`);
  });

  it("the start answers the provider's address and stores a flow of this member, session and device, outside any transaction", async () => {
    const m = await member();
    const { identity, tokens } = app.services;
    const open: number[] = [];
    const real = identity.saveSocialFlow.bind(identity);
    vi.spyOn(identity, 'saveSocialFlow').mockImplementation((...a) => (open.push(openTransactions), real(...a)));
    const r = await m.app.start({ provider: 'apple', challenge: 'c'.repeat(43) });
    expect(r).toMatchObject({ status: 200, body: { url: expect.stringMatching(/^https:\/\/appleid\.apple\.com\//), expiresAt: expect.any(String) } });
    expect(open).toEqual([0]);
    const { sessionId } = await tokens.verifyAccess(m.bearer);
    expect((await raw.query('select mode, provider, party_id, session_id, device_id from identity.social_flow where party_id = $1', [m.partyId])).rows).toEqual([{ mode: 'link', provider: 'apple', party_id: m.partyId, session_id: sessionId, device_id: m.deviceId }]);
  });

  it('no step-up, one older than 5 minutes, one of another session, and a session that came from Apple or Google: STEP_UP_REQUIRED and no flow', async () => {
    const m = await member();
    const other = await signInPhone(app, m, m.deviceId);
    const body = { provider: 'apple', challenge: 'c'.repeat(43) };
    await app.services.socialLinks.link(m.partyId, 'google', { subject: `google:${m.name}` });
    const social = (await signIn('google', m.name)).body as { tokens: { accessToken: string } };
    const phones = [linkingPhone(app, { bearer: m.bearer }), linkingPhone(app, { bearer: m.bearer, stepUp: other.stepUp }), linkingPhone(app, { bearer: social.tokens.accessToken }), linkingPhone(app, { bearer: social.tokens.accessToken, stepUp: m.stepUp })];
    for (const phone of phones) {
      expect(await phone.start(body)).toMatchObject(answer(401, 'STEP_UP_REQUIRED'));
      expect(await phone.unlink('google')).toMatchObject(answer(401, 'STEP_UP_REQUIRED'));
    }
    now = new Date(T0.getTime() + STEP_UP_TTL_MS + 1);
    expect(await m.app.start(body)).toMatchObject(answer(401, 'STEP_UP_REQUIRED'));
    expect(await m.app.unlink('google')).toMatchObject(answer(401, 'STEP_UP_REQUIRED'));
    expect(await flowsOf(m.partyId)).toBe(0);
    expect(await linksOf(m.partyId)).toEqual(['google']);
    now = new Date(T0.getTime() + STEP_UP_TTL_MS);
    expect((await linkingPhone(app, other).start(body)).status).toBe(200);
  });

  it('the completion takes the live session of the start, not a new step-up', async () => {
    const m = await member();
    const flow = await m.app.started('google');
    now = new Date(T0.getTime() + STEP_UP_TTL_MS + 60_000);
    const back = await socialBrowser(app).callback({ state: flow.state, code: `ok:${m.name}` });
    const code = new URL(back.headers!['location']!).searchParams.get('code')!;
    expect((await linkingPhone(app, { bearer: m.bearer }).complete({ code, verifier: flow.verifier })).status).toBe(200);
  });

  it('a malformed request is 422 and leaves the code good', async () => {
    const m = await member();
    const good = { provider: 'apple', challenge: 'c'.repeat(43) };
    for (const b of [{ provider: 'facebook' }, { provider: undefined }, { challenge: 'c'.repeat(42) }, { challenge: undefined }]) expect(await m.app.start({ ...good, ...b })).toMatchObject(answer(422, 'VALIDATION_FAILED'));
    expect(await flowsOf(m.partyId)).toBe(0);
    const c = await m.app.code('google', m.name);
    for (const b of [{ code: 'x'.repeat(42) }, { code: undefined }, { verifier: 'v'.repeat(42) }, { verifier: undefined }]) expect(await m.app.complete({ ...c, ...b })).toMatchObject(answer(422, 'VALIDATION_FAILED'));
    expect((await m.app.complete(null)).status).toBe(422);
    expect(await m.app.unlink('facebook')).toMatchObject(answer(422, 'VALIDATION_FAILED'));
    expect((await m.app.complete(c)).status).toBe(200);
  });
});

describe('the link belongs to who started it (T-1918, TST-AUTH-013)', () => {
  it('another member, another session, another device, a wrong verifier, a spent, expired or sign-in code: one refusal and no link', async () => {
    const [m, stranger] = [await member(), await member()];
    const c = await m.app.code('google', m.name);
    const [again, elsewhere] = [linkingPhone(app, await signInPhone(app, m, m.deviceId)), linkingPhone(app, await signInPhone(app, m, 'another-device'))];
    const signInCode = await socialBrowser(app).code('google', m.name, m.deviceId);
    const answers = [await stranger.app.complete(c), await again.complete(c), await elsewhere.complete(c), await m.app.complete({ ...c, verifier: 'w'.repeat(43) }), await m.app.complete({ code: signInCode.code, verifier: signInCode.verifier })];
    const anonymous = linkingPhone(app, m, { authorization: '' });
    for (const r of [await anonymous.complete(c), await anonymous.start({ provider: 'apple', challenge: 'c'.repeat(43) }), await anonymous.methods(), await anonymous.unlink('google')]) expect(r.status).toBe(401);
    for (const who of [m, stranger]) expect([await linksOf(who.partyId), await events(who.partyId)]).toEqual([[], []]);
    const stale = await m.app.code('apple', m.name);
    expect((await m.app.complete(c)).status).toBe(200); // the refusals above took nothing from the one who started it
    answers.push(await m.app.complete(c));
    now = new Date(T0.getTime() + SOCIAL_CODE_TTL_MS);
    answers.push(await m.app.complete(stale));
    for (const r of answers) expect(told(r)).toEqual(told(answers[0]!));
    expect(answers[0]).toMatchObject(answer(401, 'UNAUTHENTICATED'));
    expect(await linksOf(m.partyId)).toEqual(['google']);
  });

  it('a link code is refused at the sign-in exchange', async () => {
    const m = await member();
    await app.services.socialLinks.link(m.partyId, 'google', { subject: `google:${m.name}` });
    const c = await m.app.code('apple', m.name);
    expect(await socialBrowser(app).exchange({ ...c, deviceId: m.deviceId })).toMatchObject(answer(401, 'UNAUTHENTICATED'));
  });

  it('a session that ends after the code is taken links nothing, and the code stays spent', async () => {
    const m = await member();
    const { identity, tokens } = app.services;
    const { sessionId } = await tokens.verifyAccess(m.bearer);
    const revokes = watchRevokes();
    const c = await m.app.code('apple', m.name);
    afterTheCode(() => identity.revokeSession(sessionId, 'revoked', now.toISOString()));
    expect(await m.app.complete(c)).toMatchObject(answer(401, 'UNAUTHENTICATED'));
    expect([await linksOf(m.partyId), await events(m.partyId), await flowsOf(m.partyId)]).toEqual([[], [], 0]);
    expect(revokes.tokens()).toEqual([`rt_apple_${m.name}`]);
  });
});

describe('refusals (T-1918, TST-AUTH-013)', () => {
  it('the recovery hold refuses the start, and the completion of a flow begun before it, whatever the bearer says', async () => {
    const [early, late] = [await member(), await member()];
    await hold(early.partyId);
    expect(await early.app.start({ provider: 'apple', challenge: 'c'.repeat(43) })).toMatchObject(answer(403, 'RECOVERY_HOLD'));
    expect(await flowsOf(early.partyId)).toBe(0);
    const c = await late.app.code('google', late.name);
    await hold(late.partyId);
    expect(await late.app.complete(c)).toMatchObject(answer(403, 'RECOVERY_HOLD'));
    expect([await linksOf(late.partyId), await events(late.partyId)]).toEqual([[], []]);
    now = new Date(T0.getTime() + 24 * 3_600_000);
    const back = await signInPhone(app, late, late.deviceId);
    expect((await linkingPhone(app, back).link('google', late.name)).status).toBe(200);
  });

  it('a closed account is refused at the start and at the completion', async () => {
    const m = await member();
    const c = await m.app.code('google', m.name);
    await app.services.identity.setUserStatus(m.partyId, 'closed');
    expect(await m.app.start({ provider: 'apple', challenge: 'c'.repeat(43) })).toMatchObject(answer(401, 'UNAUTHENTICATED'));
    expect(await m.app.complete(c)).toMatchObject(answer(401, 'UNAUTHENTICATED'));
    expect([await linksOf(m.partyId), await events(m.partyId)]).toEqual([[], []]);
  });

  it("a second link of one provider and a subject of another member: one answer after one kind of work, and no event", async () => {
    const [m, other] = [await member(), await member()];
    const [first, second] = [await m.app.code('apple', m.name), await m.app.code('apple', `${m.name}-2`)];
    expect((await m.app.complete(first)).status).toBe(200);
    const revokes = watchRevokes();
    const watched = async (act: () => Promise<HttpResponse>) => {
      statements = [];
      const r = await act();
      return { r, work: [...statements] };
    };
    const taken = await other.app.code('apple', m.name);
    const mine = await watched(() => m.app.complete(second));
    const theirs = await watched(() => other.app.complete(taken));
    expect(mine.r).toMatchObject(answer(409, 'IDEMPOTENCY_CONFLICT'));
    expect(told(theirs.r)).toEqual(told(mine.r));
    expect(told(await m.app.start({ provider: 'apple', challenge: 'c'.repeat(43) }))).toEqual(told(mine.r));
    expect(theirs.work).toEqual(mine.work);
    for (const secret of [m.partyId, other.partyId, m.name]) expect(JSON.stringify([mine.r, theirs.r])).not.toContain(secret);
    expect([(await events(m.partyId)).length, (await events(other.partyId)).length]).toEqual([1, 0]);
    expect(await linksOf(other.partyId)).toEqual([]);
    expect((await signIn('apple', m.name)).status).toBe(200);
    expect(revokes.asked).toMatchObject([{ token: `rt_apple_${m.name}-2`, open: 0 }, { token: `rt_apple_${m.name}`, open: 0 }]);
  });
});

describe('the Apple token of a link that is not made is revoked (T-1918, TST-AUTH-005)', () => {
  it('refused at the completion: revoked once, and an unanswered revoke keeps the token, with the same answer', async () => {
    const [m, unlucky] = [await member(), await member()];
    const [c, d] = [await m.app.code('apple', m.name), await unlucky.app.code('apple', unlucky.name)];
    await hold(m.partyId);
    await hold(unlucky.partyId);
    const revokes = watchRevokes();
    expect(await m.app.complete(c)).toMatchObject(answer(403, 'RECOVERY_HOLD'));
    expect(revokes.asked).toEqual([{ token: `rt_apple_${m.name}`, key: expect.stringMatching(/^link:[0-9a-f]{64}:apple-revoke$/), open: 0 }]);
    expect([await cases(m.partyId), await kept(m.partyId)]).toEqual([[], 0]);
    revokes.spy.mockRejectedValue(new FederatedIdPError('PROVIDER_UNAVAILABLE', `down: rt_apple_${unlucky.name}`));
    expect(await unlucky.app.complete(d)).toMatchObject(answer(403, 'RECOVERY_HOLD'));
    expect([await cases(unlucky.partyId), await kept(unlucky.partyId)]).toEqual([[], 1]);
  });

  it('left behind by its member: the next link start of any member revokes it once its code has expired, and not before', async () => {
    const [m, next] = [await member(), await member()];
    await m.app.code('apple', m.name);
    const revokes = watchRevokes();
    await next.app.started('google');
    expect(revokes.asked).toEqual([]);
    now = new Date(T0.getTime() + SOCIAL_CODE_TTL_MS);
    await next.app.started('google');
    await next.app.started('google');
    expect(revokes.asked).toMatchObject([{ token: `rt_apple_${m.name}`, open: 0 }]);
    expect(await flowsOf(m.partyId)).toBe(0);
    expect([await cases(m.partyId), await kept(m.partyId)]).toEqual([[], 0]);
  });

  it('ended by a recovery or by a closure', async () => {
    const [m, leaver] = [await member(), await member()];
    await m.app.code('apple', m.name);
    await leaver.app.code('apple', leaver.name);
    const revokes = watchRevokes();
    await recover(m.phone);
    expect(await app.services.closure.close(leaver.partyId, now)).toMatchObject({ state: 'closed' });
    expect(revokes.asked).toMatchObject([{ token: `rt_apple_${m.name}`, open: 0 }, { token: `rt_apple_${leaver.name}`, open: 0 }]);
    for (const who of [m, leaver]) expect([await cases(who.partyId), await kept(who.partyId)]).toEqual([[], 0]);
  });

  it('a stop between the end of a stored flow and the revoke keeps its token for the worker', async () => {
    const [stale, recovered, closed, next] = [await member(), await member(), await member(), await member()];
    for (const m of [recovered, closed]) await m.app.code('apple', m.name);
    vi.spyOn(SocialTokenRevoker.prototype, 'revokeFlow').mockResolvedValue('waiting');
    await app.services.closure.close(closed.partyId, now);
    await recover(recovered.phone);
    await stale.app.code('apple', stale.name);
    now = new Date(T0.getTime() + SOCIAL_CODE_TTL_MS);
    await next.app.started('google');
    for (const m of [stale, recovered, closed]) {
      expect(await flowsOf(m.partyId)).toBe(0);
      expect([await cases(m.partyId), await kept(m.partyId)]).toEqual([[], 1]);
    }
  });

  it('answered by the provider for a flow that has ended, or after the wait', async () => {
    const [m, slow] = [await member(), await member()];
    const revokes = watchRevokes();
    const real = idp().exchangeCode.bind(idp());
    const [flow, late] = [await m.app.started('apple'), await slow.app.started('apple')];
    const swap = vi.spyOn(idp(), 'exchangeCode').mockImplementationOnce(async (...a) => (await app.services.identity.dropSocialFlows(m.partyId), real(...a)));
    expect((await socialBrowser(app).callback({ state: flow.state, code: `ok:${m.name}` })).headers!['location']).toBe(`${RETURN}?error=refused`);
    expect(revokes.tokens()).toEqual([`rt_apple_${m.name}`]);

    const { identity, tokens, clock, authEvents, socialLinks, revoker } = app.services;
    const social = new SocialFlows({ flags, port: idp, identity, tokens, clock, events: authEvents, links: socialLinks, revoker: () => revoker, callbackUrl: SOCIAL_TEST.callbackUrl, providerWaitMs: 20 });
    let arrive = (_: FederatedIdentity): void => undefined;
    swap.mockReturnValueOnce(new Promise((resolve) => (arrive = resolve)));
    expect(await social.callback({ state: late.state, code: 'ok:late' })).toBe(`${RETURN}?error=unavailable`);
    arrive({ provider: 'apple', subject: 'apple:late', refreshToken: 'rt_apple_late' });
    await vi.waitFor(() => expect(revokes.tokens()).toEqual([`rt_apple_${m.name}`, 'rt_apple_late']));
    await vi.waitFor(async () => expect(await kept(slow.partyId)).toBe(0));
    expect(await cases(slow.partyId)).toEqual([]);
  });
});

describe('unlinking (T-1918, TST-AUTH-013)', () => {
  it('Google ends with nothing to revoke; the next sign-in is NOT_FOUND, passkeys and sessions stay, and a repeat answers the same', async () => {
    const m = await member();
    await m.app.link('google', m.name);
    const { identity } = app.services;
    const before = [await identity.listPasskeys(m.partyId), await identity.listSessions(m.partyId)];
    const revokes = watchRevokes();
    const first = await m.app.unlink('google');
    expect([first.status, first.body]).toEqual([204, undefined]);
    expect(await m.app.methods()).toMatchObject(view(false, false));
    expect((await signIn('google', m.name)).status).toBe(404);
    expect((await m.app.unlink('google')).status).toBe(204);
    expect([await identity.listPasskeys(m.partyId), await identity.listSessions(m.partyId)]).toEqual(before);
    expect(revokes.asked).toEqual([]);
    const [added, removed, ...more] = await events(m.partyId);
    expect(more).toEqual([]);
    expect(added).toMatchObject({ type: 'sign_in_method_added', provider: 'google' });
    expect(removed).toMatchObject({ type: 'sign_in_method_removed', provider: 'google', deviceId: m.deviceId, at: T0.toISOString(), changeId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  });

  it('the Apple token is revoked once, before the link ends and with no transaction open, and is gone', async () => {
    const m = await member();
    await m.app.link('apple', m.name);
    const { identity } = app.services;
    const key = linkRevokeKey((await identity.findFederatedToken(m.partyId, 'apple'))!);
    const real = idp().revoke.bind(idp());
    const atRevoke: unknown[] = [];
    const spy = vi.spyOn(idp(), 'revoke').mockImplementation(async (...a) => (atRevoke.push(await linksOf(m.partyId), openTransactions), real(...a)));
    expect((await m.app.unlink('apple')).status).toBe(204);
    expect((await m.app.unlink('apple')).status).toBe(204);
    expect(spy.mock.calls).toEqual([['apple', `rt_apple_${m.name}`, key]]);
    expect(atRevoke).toEqual([['apple'], 0]);
    expect(await identity.findFederatedToken(m.partyId, 'apple')).toBeUndefined();
    expect(await cases(m.partyId)).toEqual([]);
  });

  it('a refused revoke opens one case and the link is gone; a case that cannot be written keeps the link for another try', async () => {
    const m = await member();
    await m.app.link('apple', m.name);
    const sealed = (await app.services.identity.findFederatedToken(m.partyId, 'apple'))!;
    const spy = vi.spyOn(idp(), 'revoke').mockRejectedValue(new FederatedIdPError('INVALID_CODE', `refused: rt_apple_${m.name}`));
    const query = options.db.query;
    const broken = vi.spyOn(options.db, 'query').mockImplementation((t, p) => (t.includes('insert into ops.case') ? Promise.reject(new Error('connection lost')) : query(t, p)));
    expect((await m.app.unlink('apple')).status).toBe(500);
    expect(await linksOf(m.partyId)).toEqual(['apple']);
    broken.mockRestore();
    expect((await m.app.unlink('apple')).status).toBe(204);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await linksOf(m.partyId)).toEqual([]);
    expect(await cases(m.partyId)).toEqual([{ dedupe_key: `apple-revoke:link:${createHash('sha256').update(sealed).digest('hex')}`, status: 'open', payload: { partyId: m.partyId, provider: 'apple', failure: 'INVALID_CODE', lastTriedAt: T0.toISOString() } }]);
    expect(await kept(m.partyId)).toBe(0);
  });

  it('a revoke with no answer ends the link at once and keeps the token, with no case yet; a token that cannot be kept keeps the link (T-2169)', async () => {
    const m = await member();
    await m.app.link('apple', m.name);
    const spy = vi.spyOn(idp(), 'revoke').mockRejectedValue(new FederatedIdPError('PROVIDER_UNAVAILABLE', `down: rt_apple_${m.name}`));
    const query = options.db.query;
    const broken = vi.spyOn(options.db, 'query').mockImplementation((t, p) => (t.includes('insert into identity.social_revocation') ? Promise.reject(new Error('connection lost')) : query(t, p)));
    expect((await m.app.unlink('apple')).status).toBe(500);
    expect(await linksOf(m.partyId)).toEqual(['apple']);
    broken.mockRestore();
    spy.mockClear();
    expect((await m.app.unlink('apple')).status).toBe(204);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(await linksOf(m.partyId)).toEqual([]);
    expect([await cases(m.partyId), await kept(m.partyId)]).toEqual([[], 1]);
  });

  it('link, remove, link again and remove again revokes two tokens under two keys, with an event for each change', async () => {
    const m = await member();
    const revokes = watchRevokes();
    for (let i = 0; i < 2; i += 1) {
      expect((await m.app.link('apple', m.name)).status).toBe(200);
      expect((await m.app.unlink('apple')).status).toBe(204);
    }
    expect(revokes.tokens()).toEqual([`rt_apple_${m.name}`, `rt_apple_${m.name}`]);
    expect(new Set(revokes.asked.map((a) => a.key)).size).toBe(2);
    const all = await events(m.partyId);
    expect(all.map((e) => e.type).sort()).toEqual(['sign_in_method_added', 'sign_in_method_added', 'sign_in_method_removed', 'sign_in_method_removed']);
  });

  it('a removal cut short after the revoke is finished by a repeat under the same key, and resolves the case of its first try', async () => {
    const m = await member();
    await m.app.link('apple', m.name);
    const revokes = watchRevokes();
    const { identity } = app.services;
    revokes.spy.mockRejectedValueOnce(new FederatedIdPError('INVALID_CODE', 'refused'));
    const cut = vi.spyOn(identity, 'endSocialLink').mockRejectedValue(new Error('process stopped'));
    expect((await m.app.unlink('apple')).status).toBe(500);
    expect((await cases(m.partyId)).map((x) => x.status)).toEqual(['open']);
    expect((await m.app.unlink('apple')).status).toBe(500);
    cut.mockRestore();
    const sent = idp().revoked.length;
    expect((await m.app.unlink('apple')).status).toBe(204);
    expect(new Set(revokes.spy.mock.calls.map((c) => c[2])).size).toBe(1);
    expect(idp().revoked.length).toBe(sent); // the repeat is a replay of the revoke that succeeded
    expect((await cases(m.partyId)).map((x) => x.status)).toEqual(['resolved']);
    expect((await events(m.partyId)).map((e) => e.type)).toEqual(['sign_in_method_added', 'sign_in_method_removed']);
  });

  it('it works in the recovery hold, and not for a session that ended or an account that closed on the way', async () => {
    const [held, ended, closed] = [await member(), await member(), await member()];
    for (const m of [held, ended, closed]) await m.app.link('apple', m.name);
    await hold(held.partyId);
    expect((await held.app.unlink('apple')).status).toBe(204);
    const { identity, tokens } = app.services;
    const real = idp().revoke.bind(idp());
    const during = (act: () => Promise<unknown>) => vi.spyOn(idp(), 'revoke').mockImplementationOnce(async (...a) => (await act(), real(...a)));
    const { sessionId } = await tokens.verifyAccess(ended.bearer);
    during(() => identity.revokeSession(sessionId, 'revoked', now.toISOString()));
    expect(await ended.app.unlink('apple')).toMatchObject(answer(401, 'UNAUTHENTICATED'));
    during(() => identity.setUserStatus(closed.partyId, 'closed'));
    expect(await closed.app.unlink('apple')).toMatchObject(answer(401, 'UNAUTHENTICATED'));
    for (const m of [ended, closed]) expect([await linksOf(m.partyId), (await events(m.partyId)).length]).toEqual([['apple'], 1]);
  });

  it('a link made again while the first one was being revoked is ended with its own token revoked', async () => {
    const m = await member();
    await m.app.link('apple', m.name);
    const { identity, socialLinks } = app.services;
    const real = idp().revoke.bind(idp());
    const spy = vi.spyOn(idp(), 'revoke').mockImplementationOnce(async (...a) => {
      await identity.endSocialLink(m.partyId, 'apple');
      await socialLinks.link(m.partyId, 'apple', { subject: `apple:${m.name}`, refreshToken: 'rt_apple_new' });
      return real(...a);
    });
    expect((await m.app.unlink('apple')).status).toBe(204);
    expect(spy.mock.calls.map((c) => c[1])).toEqual([`rt_apple_${m.name}`, 'rt_apple_new']);
    expect(await linksOf(m.partyId)).toEqual([]);
    expect((await events(m.partyId)).filter((e) => e.type === 'sign_in_method_removed')).toHaveLength(1);
  });

  it('a revoke the provider does not answer in time is one with no answer: asked three times, then kept', async () => {
    const m = await member();
    await m.app.link('apple', m.name);
    const spy = vi.spyOn(idp(), 'revoke').mockReturnValue(new Promise(() => undefined));
    const revoker = new SocialTokenRevoker({ db: options.db, links: app.services.socialLinks, port: idp, providerWaitMs: 20 });
    const sealed = (await app.services.identity.findFederatedToken(m.partyId, 'apple'))!;
    await revoker.revokeLinked(m.partyId, sealed, now);
    expect(spy).toHaveBeenCalledTimes(3);
    expect([await cases(m.partyId), await kept(m.partyId)]).toEqual([[], 1]);
  });
});

describe('off, with a link left (T-1918, TST-AUTH-013)', () => {
  it('flag off, or on with no configuration: who has a link reads and removes it; who has none, and every new link, is FEATURE_OFF', async () => {
    const { social: _none, ...rest } = options;
    const off = answer(404, 'FEATURE_OFF');
    for (const [a, flag] of [[app, false], [createApp(rest), true]] as const) {
      on = true;
      const [m, none] = [await member(), await member()];
      const [pending, theirs] = [await m.app.code('google', m.name), await none.app.code('google', none.name)];
      await m.app.link('apple', m.name);
      on = flag;
      const [phone, other] = [linkingPhone(a, m), linkingPhone(a, none)];
      for (const [who, c] of [[phone, pending], [other, theirs]] as const) {
        expect(await who.start({ provider: 'google', challenge: 'c'.repeat(43) })).toMatchObject(off);
        expect(await who.complete(c)).toMatchObject(off);
      }
      expect(await other.methods()).toMatchObject(off);
      expect(await other.unlink('apple')).toMatchObject(off);
      expect(await phone.methods()).toMatchObject(view(true, false, false));
      expect((await phone.unlink('apple')).status).toBe(204);
      expect(await phone.methods()).toMatchObject(off);
      expect(await linksOf(m.partyId)).toEqual([]);
    }
  });
});

describe('limits and text (T-1918, TST-AUTH-013)', () => {
  const limited = answer(429, 'RATE_LIMITED');

  it('the start and the completion count in the ceremony limit of an address', async () => {
    const m = await member();
    const phone = linkingPhone(createApp({ ...options, authCeremonyRatePerMinute: 2 }), m, { 'x-forwarded-for': '203.0.113.18' });
    const start = () => phone.start({ provider: 'apple', challenge: 'c'.repeat(43) });
    const complete = () => phone.complete({ code: 'x'.repeat(43), verifier: 'v'.repeat(43) });
    expect([(await start()).status, (await complete()).status]).toEqual([200, 401]);
    expect([await start(), await complete()]).toMatchObject([limited, limited]);
    expect(await flowsOf(m.partyId)).toBe(1);
  });

  it('removals count per member, whatever address they come from, so the provider is asked a bounded number of times', async () => {
    const [m, other] = [await member(), await member()];
    await m.app.link('apple', m.name);
    const broken = vi.spyOn(app.services.identity, 'endSocialLink').mockRejectedValue(new Error('injected'));
    const spy = vi.spyOn(idp(), 'revoke');
    const seen: number[] = [];
    for (let i = 0; i < 8; i += 1) seen.push((await linkingPhone(app, m, { 'x-forwarded-for': `203.0.113.${i}` }).unlink('apple')).status);
    expect(seen).toEqual([500, 500, 500, 500, 500, 429, 429, 429]);
    expect(spy).toHaveBeenCalledTimes(5);
    broken.mockRestore();
    expect((await other.app.unlink('apple')).status).toBe(204);
  });

  it('no answer, log line, event or case holds a code, state, nonce, verifier, subject or token', async () => {
    const m = await member();
    const written: string[] = [];
    const keep = (...args: unknown[]) => void written.push(...args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))));
    for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, k).mockImplementation(keep);
    vi.spyOn(idp(), 'revoke').mockRejectedValue(new FederatedIdPError('PROVIDER_UNAVAILABLE', `down: rt_apple_${m.name}`));
    const verifier = randomBytes(32).toString('base64url');
    const started = await m.app.start({ provider: 'apple', challenge: sha256Url(verifier) });
    const q = new URL((started.body as { url: string }).url).searchParams;
    const [state, nonce] = [q.get('state')!, q.get('nonce')!];
    const back = await socialBrowser(app).callback({ state, code: `ok:${m.name}` });
    const code = new URL(back.headers!['location']!).searchParams.get('code')!;
    const second = await m.app.code('apple', m.name);
    const answers = [await m.app.complete({ code, verifier: 'w'.repeat(43) }), await m.app.complete({ code, verifier }), await m.app.complete(second), await m.app.methods(), await m.app.unlink('apple')];
    expect(answers.map((r) => r.status)).toEqual([401, 200, 409, 200, 204]);
    const stored = JSON.stringify([(await raw.query('select * from ops.auth_event where party_id = $1', [m.partyId])).rows, (await raw.query(`select * from ops.case where payload->>'partyId' = $1`, [m.partyId])).rows]);
    for (const secret of [state, nonce, code, verifier, second.code, second.verifier, m.name, m.phone, 'rt_apple']) expect(`${written.join('\n')}\n${JSON.stringify(answers)}\n${stored}`).not.toContain(secret);
  });
});
