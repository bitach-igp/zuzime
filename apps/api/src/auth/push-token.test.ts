// T-1257: POST and DELETE /me/push-token register and remove the push token of the device the access token names.
// No REQ covers push registration, so there is no TST id. The token is sealed at rest, never read from the body's
// idea of a device, and a shared phone's previous owner stops receiving security notices on it.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createPiiCipher } from '../crypto/pii.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { makeRequest } from '../test-http.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { pushTokenHandlers } from './push-token.ts';
import { generateSigningKey } from './tokens.ts';
import { signedUp } from '../test-accounts.ts';

let db: TestDatabase;
let app: App;
let now = new Date('2026-12-08T09:00:00Z');
const mk = (n: number) => uuidv7(new Date(now.getTime() + n));
const avi = mk(1);
const noa = mk(2);
const T1 = 'ExponentPushToken[zuz-secret-token-1]';
const T2 = 'ExpoPushToken[zuz-secret-token-2]';
const T3 = 'ExponentPushToken[zuz-secret-token-3]';

const access = async (partyId: string, deviceId: string) => (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, partyId), deviceId, roles: ['member'] })).accessToken;
const seen = (partyId: string, deviceId: string) => app.services.identity.upsertDevice({ partyId, deviceId, firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString() });
const call = (method: string, bearer: string | undefined, body?: unknown) =>
  dispatch(app, { method, url: '/v1/me/push-token', headers: bearer ? { authorization: `Bearer ${bearer}` } : {}, rawBody: body === undefined ? '' : JSON.stringify(body), now });
const tokenOf = async (partyId: string, deviceId: string) => (await app.services.identity.listDevices(partyId)).find((d) => d.deviceId === deviceId)?.pushToken;

beforeAll(async () => {
  db = await createTestDatabase();
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  // The Postgres repository, so the sealed column and the same-install clearing are the real ones.
  app = createApp({ db, identity: new PostgresIdentityRepository(db, pii), registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now });
}, 60_000);
afterAll(async () => db.close());

describe('T-1257: push token of the signed-in device', () => {
  it("(a) POST sets the token on the token's own device, never one from the body; a second call replaces it; listDevices returns it", async () => {
    await seen(avi, 'ios-1');
    await seen(avi, 'ios-2');
    const bearer = await access(avi, 'ios-1');
    expect(await call('POST', bearer, { pushToken: T1, deviceId: 'ios-2' })).toMatchObject({ status: 204 });
    expect(await tokenOf(avi, 'ios-1')).toBe(T1);
    expect(await tokenOf(avi, 'ios-2')).toBeUndefined();
    expect((await call('POST', bearer, { pushToken: T2 })).status).toBe(204);
    expect(await tokenOf(avi, 'ios-1')).toBe(T2);
  });

  it('(b) DELETE clears it for that device only, and is idempotent', async () => {
    await seen(avi, 'ios-3');
    await call('POST', await access(avi, 'ios-3'), { pushToken: T3 });
    const bearer = await access(avi, 'ios-1');
    expect((await call('DELETE', bearer)).status).toBe(204);
    expect(await tokenOf(avi, 'ios-1')).toBeUndefined();
    expect(await tokenOf(avi, 'ios-3')).toBe(T3);
    expect((await call('DELETE', bearer)).status).toBe(204);
    expect(await tokenOf(avi, 'ios-3')).toBe(T3);
  });

  it('(c) refuses no, expired and OTP-session tokens 401; a bad body token 422; a device with no row 404, creating none', async () => {
    expect((await call('POST', undefined, { pushToken: T1 })).status).toBe(401);
    expect((await call('DELETE', undefined)).status).toBe(401);
    // A real OTP-session token (what verifyOtp hands a new account), not a made-up string.
    const { otpId } = await app.services.otp.start({ phone: '+972501234567', locale: 'en' });
    const otpSessionToken = (await app.services.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' })).otpSessionToken;
    expect(otpSessionToken).toBeTruthy();
    expect((await call('POST', otpSessionToken, { pushToken: T1 })).status).toBe(401);
    expect((await call('DELETE', otpSessionToken)).status).toBe(401);
    const bearer = await access(avi, 'ios-1');
    for (const bad of [{}, { pushToken: 7 }, { pushToken: '' }, { pushToken: 'plain-token' }, { pushToken: 'ExponentPushToken[]x' }, { pushToken: `ExponentPushToken[${'a'.repeat(200)}]` }]) {
      expect(await call('POST', bearer, bad), JSON.stringify(bad)).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
    }
    const ghost = await access(avi, 'no-such-device');
    expect(await call('POST', ghost, { pushToken: T1 })).toMatchObject({ status: 404 });
    expect((await call('DELETE', ghost)).status).toBe(404);
    expect((await app.services.identity.listDevices(avi)).some((d) => d.deviceId === 'no-such-device')).toBe(false);
    const before = now;
    try {
      now = new Date(before.getTime() + 2 * 3_600_000);
      expect((await call('POST', bearer, { pushToken: T1 })).status).toBe(401);
    } finally {
      now = before;
    }
  });

  it('(d) stores the token sealed, and it appears in no log line or problem body', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    await seen(noa, 'and-1');
    const bearer = await access(noa, 'and-1');
    const ok = await call('POST', bearer, { pushToken: T1 });
    const bad = await call('POST', bearer, { pushToken: `${T1}${'x'.repeat(200)}` });
    const logged = spies.flatMap((s) => s.mock.calls).map((c) => JSON.stringify(c)).join('\n');
    spies.forEach((s) => s.mockRestore());
    expect(ok.status).toBe(204);
    expect(JSON.stringify(bad.body)).not.toContain('zuz-secret-token');
    expect(logged).not.toContain('zuz-secret-token');
    const row = (await db.query<{ push_token_sealed: Uint8Array }>('select push_token_sealed from identity.device where party_id = $1 and device_id = $2', [noa, 'and-1'])).rows[0]!;
    expect(Buffer.from(row.push_token_sealed).toString('latin1')).not.toContain('zuz-secret-token');
    expect(await tokenOf(noa, 'and-1')).toBe(T1);
  });

  it("(e) a shared phone: B registering on the install id clears A's token there, so A's notices cannot reach B", async () => {
    const a = mk(10);
    const b = mk(11);
    await seen(a, 'shared-install');
    await seen(a, 'a-other');
    await call('POST', await access(a, 'shared-install'), { pushToken: T1 });
    await call('POST', await access(a, 'a-other'), { pushToken: T2 });
    // A signs out and the removal fails; B signs in on the same install and registers the same token.
    await seen(b, 'shared-install');
    expect((await call('POST', await access(b, 'shared-install'), { pushToken: T1 })).status).toBe(204);
    expect(await tokenOf(b, 'shared-install')).toBe(T1);
    expect(await tokenOf(a, 'shared-install')).toBeUndefined();
    expect(await tokenOf(a, 'a-other')).toBe(T2);
    expect((await app.services.identity.listDevices(a)).find((d) => d.deviceId === 'shared-install')).toBeDefined();
  });
});

// The bearer is checked before the handler runs, so each request here is one that was authenticated while its session was live.
describe('T-2009: with the session as it is (TST-AUTH-007)', () => {
  let seq = 100;
  async function world() {
    const { tokens, identity } = app.services;
    const partyId = await signedUp(identity, mk(++seq));
    const deviceId = `install-${seq}`;
    await seen(partyId, deviceId);
    const pair = await tokens.issue({ partyId, deviceId });
    const principal = await tokens.verifyAccess(pair.accessToken);
    const send = (op: 'registerPushToken' | 'removePushToken') => pushTokenHandlers(identity)[op]!(makeRequest({ method: op === 'registerPushToken' ? 'POST' : 'DELETE', path: '/me/push-token', principal, body: { pushToken: T1 }, now }));
    return { partyId, deviceId, pair, send, identity, tokens };
  }

  it('after a sign-out, a revoked session and a closure, neither request writes: 401, and the row keeps what it holds', async () => {
    const changes: [string, (w: Awaited<ReturnType<typeof world>>) => Promise<unknown>][] = [
      ['sign-out', (w) => w.tokens.signOut(w.pair.refreshToken)],
      ['every session ended', (w) => w.tokens.revokeAll(w.partyId, 'otp_recovery')],
      ['the sessions alone, as a recovery ends them', (w) => w.tokens.revokeSessionsOnly(w.partyId, 'otp_recovery')],
      ['closure', (w) => w.identity.setUserStatus(w.partyId, 'closed')],
    ];
    for (const [name, change] of changes) {
      const w = await world();
      await change(w);
      expect(await w.send('registerPushToken'), name).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
      expect(await tokenOf(w.partyId, w.deviceId), name).toBeUndefined();
      // What a later session on the device registered stays.
      await w.identity.setPushToken(w.partyId, w.deviceId, T2);
      for (const op of ['registerPushToken', 'removePushToken'] as const) expect(await w.send(op), `${name} ${op}`).toMatchObject({ status: 401 });
      expect(await tokenOf(w.partyId, w.deviceId), name).toBe(T2);
    }
  });

  // T-2242: what is ended with a session does not depend on the reason text.
  it('ending every session clears the token; the call of a recovery leaves it for the recovery (TST-NOT-001)', async () => {
    for (const [end, left] of [['revokeAll', undefined], ['revokeSessionsOnly', T1]] as const) {
      const w = await world();
      expect(await w.send('registerPushToken')).toMatchObject({ status: 204 });
      await w.tokens[end](w.partyId, 'otp_recovery');
      expect(await tokenOf(w.partyId, w.deviceId), end).toBe(left);
    }
  });

  it('a live session writes', async () => {
    const w = await world();
    expect(await w.send('registerPushToken')).toMatchObject({ status: 204 });
    expect(await tokenOf(w.partyId, w.deviceId)).toBe(T1);
    expect(await w.send('removePushToken')).toMatchObject({ status: 204 });
    expect(await tokenOf(w.partyId, w.deviceId)).toBeUndefined();
  });
});
