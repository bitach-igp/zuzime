// T-1745 (REQ-AUTH-007, REQ-AUTH-002): GET /me/devices and DELETE /me/devices/{deviceId}, driven through the dispatcher on PGlite with the
// real migrations and the simulator passkey. The two-connection cases are in member-devices.pg.test.ts.
import { randomBytes } from 'node:crypto';
import { exportJWK, generateKeyPair } from 'jose';
import { Secret } from '@zuz/domain';
import { AuthSimulator, SimPasskeyDevice, fixedClock, type PasskeyAuthenticationOptions, type PasskeyRegistrationOptions } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App, type AppOptions } from '../app.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import type { HttpResponse } from '../http.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { signUpPhone, type PhoneSession } from '../test-social.ts';
import { staffFor } from '../test-staff.ts';
import type { MemberDeviceView } from './member-devices.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { InMemoryIdentityRepository } from './repository.ts';
import { STEP_UP_TTL_MS } from './step-up.ts';
import { generateSigningKey, REFRESH_TTL_MS } from './tokens.ts';

const T0 = new Date('2026-12-22T09:00:00Z');
const later = (ms: number) => new Date(T0.getTime() + ms);
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
let now = T0;
let raw: TestDatabase;
let staffKey: CryptoKey;
let options: AppOptions;
let app: App;
let seq = 0;
/** While set, the statement that contains it is refused by the database. */
let refuse: string | undefined;

beforeAll(async () => {
  raw = await createTestDatabase();
  const guarded = (c: SqlClient): SqlClient => ({ query: (t, p) => (refuse && t.includes(refuse) ? Promise.reject(new Error('refused by the test')) : c.query(t, p)) });
  const db: Database = { ...guarded(raw), transaction: (fn) => raw.transaction((tx) => fn(guarded(tx))) };
  const pair = await generateKeyPair('ES256');
  staffKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  options = { db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, pii, identity: new PostgresIdentityRepository(db, pii), staffJwks: [jwk], staffAuth: new AuthSimulator(fixedClock(T0.toISOString())), authCeremonyRatePerMinute: 1_000 };
  app = createApp(options);
}, 60_000);
afterAll(async () => raw.close());
beforeEach(() => {
  now = T0;
  refuse = undefined;
});

/** A session with its refresh token (the first one, of a sign-up, has none here). */
type Signed = PhoneSession & { refresh?: string };

const LIST = '/v1/me/devices';
const send = (method: string, url: string, headers: Record<string, string>, body?: unknown): Promise<HttpResponse> => dispatch(app, { method, url, headers, rawBody: body === undefined ? '' : JSON.stringify(body), now });
const auth = (s: { bearer: string }) => ({ authorization: `Bearer ${s.bearer}` });
const list = (s: { bearer: string }) => send('GET', LIST, auth(s));
const items = async (s: { bearer: string }) => ((await list(s)).body as { items: MemberDeviceView[] }).items;
const listed = async (s: { bearer: string }) => (await items(s)).map((d) => d.deviceId);
const remove = (s: { bearer: string; stepUp?: string }, deviceId: string) => send('DELETE', `${LIST}/${encodeURIComponent(deviceId)}`, { ...auth(s), ...(s.stepUp ? { 'x-step-up': s.stepUp } : {}) });
const answer = (status: number, code: string) => ({ status, body: { code } });
const alive = async (s: { bearer: string }) => (await list(s)).status === 200;
const refresh = (s: Signed) => send('POST', '/v1/auth/token/refresh', { authorization: `Bearer ${s.refresh}` }, { deviceId: s.deviceId });
const setPush = (s: PhoneSession, pushToken: string) => send('POST', '/v1/me/push-token', auth(s), { pushToken });

/** The session of a sign-in on `deviceId` with `passkey`, with a step-up of its own. */
async function signedIn(of: PhoneSession, passkey: SimPasskeyDevice, deviceId: string): Promise<Signed> {
  const at = '/v1/auth/passkeys/authenticate';
  const { options: o } = (await send('POST', at, {}, { deviceId })).body as { options: PasskeyAuthenticationOptions };
  const { tokens } = (await send('POST', at, {}, { deviceId, response: await passkey.authenticate(o) })).body as { tokens: { accessToken: string; refreshToken: string } };
  const bearer = tokens.accessToken;
  const { options: s } = (await send('POST', '/v1/auth/step-up', auth({ bearer }), {})).body as { options: PasskeyAuthenticationOptions };
  const { stepUpToken } = (await send('POST', '/v1/auth/step-up', auth({ bearer }), { response: await passkey.authenticate(s) })).body as { stepUpToken: string };
  return { ...of, passkey, deviceId, bearer, stepUp: stepUpToken, refresh: tokens.refreshToken };
}
/** A passkey of the member registered on `deviceId`, added over the API. */
async function addPasskey(m: PhoneSession, deviceId: string, deviceName: string): Promise<SimPasskeyDevice> {
  const passkey = new SimPasskeyDevice();
  const add = (extra: object) => send('POST', '/v1/auth/passkeys/register', { ...auth(m), 'x-step-up': m.stepUp }, { deviceId, deviceName, ...extra });
  const { options: o } = (await add({})).body as { options: PasskeyRegistrationOptions };
  expect((await add({ response: await passkey.register(o) })).status).toBe(200);
  return passkey;
}
/** A member with a phone, whose session this is, and a tablet signed in a second later; both devices have a push token. */
async function member() {
  const n = ++seq;
  const phone: Signed = await signUpPhone(app, `+97250${String(1_745_000 + n)}`, `phone-${n}`);
  now = new Date(now.getTime() + 1_000);
  const tablet = await signedIn(phone, await addPasskey(phone, `tablet-${n}`, 'Tablet'), `tablet-${n}`);
  for (const s of [phone, tablet]) expect((await setPush(s, `ExponentPushToken[${s.deviceId}]`)).status).toBe(204);
  return { phone, tablet };
}

const push = async (s: PhoneSession) => (await app.services.identity.listDevices(s.partyId)).find((d) => d.deviceId === s.deviceId)?.pushToken;
const audits = async (s: PhoneSession) =>
  (await raw.query<{ action: string; actor_id: string; actor_role: string; subject: string; payload: unknown }>(`select action, actor_id, actor_role, subject, payload from audit.entry where actor_id = $1 order by seq`, [s.partyId])).rows;
/** What a refusal must leave as it was. */
const untouched = async (m: { phone: PhoneSession; tablet: PhoneSession }) => {
  expect((await app.services.identity.listSessions(m.phone.partyId)).filter((s) => s.revokedAt)).toEqual([]);
  expect([await push(m.phone), await push(m.tablet)]).toEqual([`ExponentPushToken[${m.phone.deviceId}]`, `ExponentPushToken[${m.tablet.deviceId}]`]);
  expect(await audits(m.phone)).toEqual([]);
};

describe("a member's devices (T-1745, REQ-AUTH-007)", () => {
  describe('the list', () => {
    it("shows the caller's own devices, the last seen first, says which one asks, and carries no push token", async () => {
      const [m, stranger] = [await member(), await member()];
      const phone = { deviceId: m.phone.deviceId, name: 'Phone', firstSeenAt: T0.toISOString(), lastSeenAt: T0.toISOString() };
      const tablet = { deviceId: m.tablet.deviceId, name: 'Tablet', firstSeenAt: later(1_000).toISOString(), lastSeenAt: later(1_000).toISOString() };
      const r = await list(m.phone);
      expect(r).toMatchObject({ status: 200 });
      expect(r.body).toEqual({ items: [{ ...tablet, current: false }, { ...phone, current: true }] });
      expect((await list(m.tablet)).body).toEqual({ items: [{ ...tablet, current: true }, { ...phone, current: false }] });
      expect(await listed(stranger.phone)).toEqual([stranger.tablet.deviceId, stranger.phone.deviceId]);
      expect(JSON.stringify(r.body)).not.toContain('PushToken');
      now = later(60_000);
      await signedIn(m.phone, m.phone.passkey, m.phone.deviceId);
      expect(await items(m.phone)).toEqual([{ ...phone, lastSeenAt: later(60_000).toISOString(), current: true }, { ...tablet, current: false }]);
    });

    it('names a device by the newest passkey registered on it, and a device with none has no name', async () => {
      const m = await member();
      now = later(2_000);
      await addPasskey(m.phone, m.tablet.deviceId, 'Tablet, new');
      now = later(3_000);
      await signedIn(m.phone, m.phone.passkey, `laptop-${seq}`);
      const [laptop, tablet, phone] = await items(m.phone);
      expect(laptop).toEqual({ deviceId: `laptop-${seq}`, firstSeenAt: later(3_000).toISOString(), lastSeenAt: later(3_000).toISOString(), current: false });
      expect([tablet?.name, phone?.name]).toEqual(['Tablet, new', 'Phone']);
    });

    it('shows a device with two sessions once, and leaves out one that has a passkey and no session, or whose sessions have ended', async () => {
      const m = await member();
      const again = await signedIn(m.phone, m.tablet.passkey, m.tablet.deviceId);
      await addPasskey(m.phone, `desk-${seq}`, 'Desk');
      expect((await listed(m.phone)).sort()).toEqual([m.phone.deviceId, m.tablet.deviceId]);
      const { identity, tokens } = app.services;
      await identity.revokeSession((await tokens.verifyAccess(again.bearer)).sessionId, 'revoked', now.toISOString());
      expect(await listed(m.phone)).toContain(m.tablet.deviceId);
      await identity.revokeSession((await tokens.verifyAccess(m.tablet.bearer)).sessionId, 'revoked', now.toISOString());
      expect(await listed(m.phone)).toEqual([m.phone.deviceId]);
    });

    it('leaves out a device whose refresh time has passed; signing that one out is 404', async () => {
      const m = await member();
      const ends = 1_000 + REFRESH_TTL_MS;
      now = later(ends - 60_000);
      const phone = await signedIn(m.phone, m.phone.passkey, m.phone.deviceId);
      now = later(ends - 1);
      expect(await listed(phone)).toEqual([m.phone.deviceId, m.tablet.deviceId]);
      now = later(ends);
      expect(await listed(phone)).toEqual([m.phone.deviceId]);
      expect(await remove(phone, m.tablet.deviceId)).toMatchObject(answer(404, 'NOT_FOUND'));
      await untouched(m);
    });
  });

  describe('who may sign one out', () => {
    it('without a step-up, with one older than 5 minutes or with that of another session it is 401 and writes nothing', async () => {
      const m = await member();
      expect(await remove({ bearer: m.phone.bearer }, m.tablet.deviceId)).toMatchObject(answer(401, 'STEP_UP_REQUIRED'));
      expect(await remove({ bearer: m.phone.bearer, stepUp: m.tablet.stepUp }, m.tablet.deviceId)).toMatchObject(answer(401, 'STEP_UP_REQUIRED'));
      now = later(STEP_UP_TTL_MS + 1_001);
      expect(await remove(m.phone, m.tablet.deviceId)).toMatchObject(answer(401, 'STEP_UP_REQUIRED'));
      await untouched(m);
    });

    it('no bearer is 401 and a staff token is 403, on both operations', async () => {
      const m = await member();
      const staff = await staffFor(raw, 'ada', ['support'], { key: staffKey, now });
      for (const [method, url] of [['GET', LIST], ['DELETE', `${LIST}/${m.tablet.deviceId}`]] as const) {
        expect(await send(method, url, {})).toMatchObject(answer(401, 'UNAUTHENTICATED'));
        expect(await send(method, url, { authorization: `Bearer ${await staff.token(now)}`, 'x-step-up': m.phone.stepUp })).toMatchObject(answer(403, 'FORBIDDEN'));
      }
      await untouched(m);
    });

    it('a session that ended between the step-up and the sign-out is 401, and so is a closed account', async () => {
      const m = await member();
      const { identity, memberDevices, tokens } = app.services;
      const principal = await tokens.verifyAccess(m.phone.bearer);
      await identity.setUserStatus(principal.partyId, 'closed');
      await expect(memberDevices.signOut(principal, m.tablet.deviceId, now)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      await identity.setUserStatus(principal.partyId, 'active');
      await untouched(m);
      await identity.revokeSession(principal.sessionId, 'signed_out', now.toISOString());
      await expect(memberDevices.signOut(principal, m.tablet.deviceId, now)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      expect([await alive(m.tablet), await audits(m.phone)]).toEqual([true, []]);
    });
  });

  describe('signing one out', () => {
    it("answers 204 with no body; all its sessions end, its push token is cleared, and the caller's and every other device's stay", async () => {
      const m = await member();
      const again = await signedIn(m.phone, m.tablet.passkey, m.tablet.deviceId);
      const laptop = await signedIn(m.phone, m.phone.passkey, `laptop-${seq}`);
      const r = await remove(m.phone, m.tablet.deviceId);
      expect(r.status).toBe(204);
      expect(r.body).toBeUndefined();
      for (const s of [m.tablet, again]) {
        expect(await list(s)).toMatchObject(answer(401, 'UNAUTHENTICATED'));
        expect(await refresh(s)).toMatchObject(answer(401, 'UNAUTHENTICATED'));
      }
      expect([await push(m.tablet), await push(m.phone)]).toEqual([undefined, `ExponentPushToken[${m.phone.deviceId}]`]);
      expect((await listed(m.phone)).sort()).toEqual([laptop.deviceId, m.phone.deviceId]);
      expect((await refresh(laptop)).status).toBe(200);
      const reasons = (await app.services.identity.listSessions(m.phone.partyId)).filter((s) => s.revokedAt).map((s) => [s.deviceId, s.revokedReason]);
      expect(reasons).toEqual([[m.tablet.deviceId, 'device_signed_out'], [m.tablet.deviceId, 'device_signed_out']]);
    });

    it("its step-up is refused with its own access token and with the caller's", async () => {
      const m = await member();
      const step = (bearer: string) => send('POST', '/v1/auth/passkeys/register', { ...auth({ bearer }), 'x-step-up': m.tablet.stepUp }, { deviceId: 'new-device' });
      expect((await step(m.tablet.bearer)).status).toBe(200);
      expect((await remove(m.phone, m.tablet.deviceId)).status).toBe(204);
      expect(await step(m.tablet.bearer)).toMatchObject(answer(401, 'UNAUTHENTICATED'));
      expect(await step(m.phone.bearer)).toMatchObject(answer(401, 'STEP_UP_REQUIRED'));
    });

    it('keeps the passkeys and the device row: the member signs in there again, and the first time it was seen stays', async () => {
      const m = await member();
      expect((await remove(m.phone, m.tablet.deviceId)).status).toBe(204);
      expect((await app.services.identity.listPasskeys(m.phone.partyId)).map((k) => k.credentialId).sort()).toEqual([m.phone.passkey.credentialId, m.tablet.passkey.credentialId].sort());
      now = later(60_000);
      const back = await signedIn(m.phone, m.tablet.passkey, m.tablet.deviceId);
      expect(await alive(back)).toBe(true);
      expect((await items(m.phone))[0]).toEqual({ deviceId: m.tablet.deviceId, name: 'Tablet', firstSeenAt: later(1_000).toISOString(), lastSeenAt: later(60_000).toISOString(), current: false });
    });

    it('leaves another member on the same device alone', async () => {
      const [m, stranger] = [await member(), await member()];
      const there = await signedIn(stranger.phone, stranger.phone.passkey, m.tablet.deviceId);
      // The newest registration on a shared device moves the token to that member's row, so the caller's own is written back beside it.
      expect((await setPush(there, 'ExponentPushToken[theirs]')).status).toBe(204);
      await app.services.identity.upsertDevice({ partyId: m.phone.partyId, deviceId: m.tablet.deviceId, firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: 'ExponentPushToken[own]' });
      expect((await remove(m.phone, m.tablet.deviceId)).status).toBe(204);
      expect([await alive(there), await push(there), await push(m.tablet)]).toEqual([true, 'ExponentPushToken[theirs]', undefined]);
    });

    it('clears the push token of the device without reading it (T-2242, TST-AUTH-007, TST-NOT-001)', async () => {
      const m = await member();
      const read = vi.spyOn(PostgresIdentityRepository.prototype, 'listDevices').mockRejectedValue(new Error('a token was read'));
      try {
        expect((await remove(m.phone, m.tablet.deviceId)).status).toBe(204);
      } finally {
        read.mockRestore();
      }
      expect([await push(m.tablet), await push(m.phone)]).toEqual([undefined, `ExponentPushToken[${m.phone.deviceId}]`]);
    });

    it('writes one audit row, without the push token, the name or the id the device gave', async () => {
      const m = await member();
      await signedIn(m.phone, m.tablet.passkey, m.tablet.deviceId);
      await remove(m.phone, m.tablet.deviceId);
      const { partyId } = m.phone;
      expect(await audits(m.phone)).toEqual([{ action: 'member.device.sign_out', actor_id: partyId, actor_role: 'member', subject: partyId, payload: { device: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/) as string, sessions: 2 } }]);
      const text = JSON.stringify((await raw.query('select * from audit.entry where actor_id = $1', [partyId])).rows);
      for (const kept of ['PushToken', 'Tablet', m.tablet.deviceId]) expect(text).not.toContain(kept);
    });

    it('leaves the sessions and the push token in place when the audit row cannot be written', async () => {
      const m = await member();
      refuse = 'insert into audit.entry';
      expect((await remove(m.phone, m.tablet.deviceId)).status).toBe(500);
      refuse = undefined;
      await untouched(m);
      expect((await remove(m.phone, m.tablet.deviceId)).status).toBe(204);
    });

    it('knows the device that asks by its stored id, also when the database stored the text it chose with a replacement character', async () => {
      const m = await member();
      const s = await signedIn(m.phone, m.phone.passkey, 'half\ud800');
      const own = (await items(s)).find((d) => d.current);
      expect(own?.deviceId).toBe('half\ufffd');
      expect(await remove(s, 'half\ufffd')).toMatchObject(answer(409, 'IDEMPOTENCY_CONFLICT'));
      expect(await alive(s)).toBe(true);
    });

    it('takes back each id the list gives, whatever text the device chose', async () => {
      const m = await member();
      for (const deviceId of ['a/b', '../me', 'a?b=c#d', '%2F', '100%', 'a b+c', 'line\nbreak', 'טלפון 📱', '.', '..', 'x'.repeat(128)]) {
        const s = await signedIn(m.phone, m.phone.passkey, deviceId);
        const other = (await items(m.phone)).filter((d) => ![m.phone.deviceId, m.tablet.deviceId].includes(d.deviceId));
        expect(other, deviceId).toHaveLength(1);
        expect((await remove(m.phone, other[0]!.deviceId)).status, deviceId).toBe(204);
        expect([await alive(s), await alive(m.tablet)], deviceId).toEqual([false, true]);
      }
    });
  });

  describe('what is refused', () => {
    it("the caller's own device is 409 and stays, also with a second session on it", async () => {
      const m = await member();
      await signedIn(m.phone, m.phone.passkey, m.phone.deviceId);
      expect(await remove(m.phone, m.phone.deviceId)).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', detail: 'Use Sign out for this device' } });
      await untouched(m);
    });

    it("another member's, an unknown one and one with no live session are one and the same 404", async () => {
      const [m, stranger] = [await member(), await member()];
      const laptop = await signedIn(m.phone, m.phone.passkey, `laptop-${seq}`);
      expect((await remove(m.phone, laptop.deviceId)).status).toBe(204);
      const told = async (deviceId: string) => {
        const r = await remove(m.phone, deviceId);
        return { status: r.status, body: { ...(r.body as object), traceId: undefined } };
      };
      const answers = [await told(stranger.tablet.deviceId), await told('no-such-device'), await told(laptop.deviceId), await told('\u0000')];
      expect(answers[0]).toMatchObject({ status: 404, body: { code: 'NOT_FOUND', detail: 'Device not found' } });
      for (const a of answers) expect(a).toEqual(answers[0]);
      expect([await alive(m.phone), await alive(m.tablet)]).toEqual([true, true]);
      expect(await audits(m.phone)).toHaveLength(1);
      await untouched(stranger);
    });
  });

  it('with identities in memory: a sign-out that cannot be audited is undone, and one that can ends the device', async () => {
    const outer = app;
    app = createApp({ ...options, identity: new InMemoryIdentityRepository() });
    try {
      const m = await member();
      refuse = 'insert into audit.entry';
      expect((await remove(m.phone, m.tablet.deviceId)).status).toBe(500);
      refuse = undefined;
      await untouched(m);
      expect((await remove(m.phone, m.tablet.deviceId)).status).toBe(204);
      expect([await listed(m.phone), await alive(m.tablet), await push(m.tablet)]).toEqual([[m.phone.deviceId], false, undefined]);
      expect(await audits(m.phone)).toHaveLength(1);
    } finally {
      app = outer;
    }
  });
});
