// T-1744 (REQ-AUTH-006, REQ-AUTH-002, REQ-AUTH-007): GET /me/passkeys and DELETE /me/passkeys/{credentialId}, driven through the dispatcher on
// PGlite with the real migrations and the simulator passkey. The two-connection cases are in member-passkeys.pg.test.ts.
import { randomBytes } from 'node:crypto';
import { exportJWK, generateKeyPair } from 'jose';
import { Secret } from '@zuz/domain';
import { AuthSimulator, NotifyError, SimPasskeyDevice, fixedClock, type Delivery, type PasskeyAuthenticationOptions, type PasskeyRegistrationOptions } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { credentialIdHint } from '../admin/staff-passkeys.ts';
import { createApp, type App, type AppOptions } from '../app.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import type { HttpResponse } from '../http.ts';
import { PostgresPreferenceStore } from '../notify/preferences.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { signUpPhone, type PhoneSession } from '../test-social.ts';
import { staffFor } from '../test-staff.ts';
import { MemoryAuthEvents } from './auth-events.ts';
import { MemberPasskeys } from './member-passkeys.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { InMemoryIdentityRepository } from './repository.ts';
import { STEP_UP_TTL_MS } from './step-up.ts';
import { generateSigningKey } from './tokens.ts';

const T0 = new Date('2026-12-22T09:00:00Z');
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
let now = T0;
let raw: TestDatabase;
let host: SimulatorHost;
let openTransactions = 0;
let staffKey: CryptoKey;
let options: AppOptions;
let app: App;
let seq = 0;
/** While set, the statement that contains it is refused by the database. */
let refuse: string | undefined;

beforeAll(async () => {
  raw = await createTestDatabase();
  const guarded = (c: SqlClient): SqlClient => ({ query: (t, p) => (refuse && t.includes(refuse) ? Promise.reject(new Error('refused by the test')) : c.query(t, p)) });
  const db: Database = {
    ...guarded(raw),
    transaction: async (fn) => {
      openTransactions += 1;
      try {
        return await raw.transaction((tx) => fn(guarded(tx)));
      } finally {
        openTransactions -= 1;
      }
    },
  };
  host = new SimulatorHost();
  const pair = await generateKeyPair('ES256');
  staffKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  options = { db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, pii, identity: new PostgresIdentityRepository(db, pii), staffJwks: [jwk], staffAuth: new AuthSimulator(fixedClock(T0.toISOString())), authCeremonyRatePerMinute: 1_000 };
  app = createApp(options);
}, 60_000);
afterAll(async () => raw.close());
beforeEach(() => {
  now = T0;
  refuse = undefined;
});
afterEach(() => void vi.restoreAllMocks());

const LIST = '/v1/me/passkeys';
const send = (method: string, url: string, headers: Record<string, string>, body?: unknown): Promise<HttpResponse> => dispatch(app, { method, url, headers, rawBody: body === undefined ? '' : JSON.stringify(body), now });
const auth = (s: { bearer: string }) => ({ authorization: `Bearer ${s.bearer}` });
const list = (s: PhoneSession) => send('GET', LIST, auth(s));
const remove = (s: { bearer: string; stepUp?: string }, hint: string) => send('DELETE', `${LIST}/${hint}`, { ...auth(s), ...(s.stepUp ? { 'x-step-up': s.stepUp } : {}) });
const hintOf = (s: PhoneSession) => credentialIdHint(s.passkey.credentialId);
const answer = (status: number, code: string) => ({ status, body: { code } });
const alive = async (s: PhoneSession) => (await list(s)).status === 200;

const signInOptions = async (deviceId: string) => ((await send('POST', '/v1/auth/passkeys/authenticate', {}, { deviceId })).body as { options: PasskeyAuthenticationOptions }).options;
const signInWith = async (passkey: SimPasskeyDevice, deviceId: string, given?: PasskeyAuthenticationOptions) =>
  send('POST', '/v1/auth/passkeys/authenticate', {}, { deviceId, response: await passkey.authenticate(given ?? (await signInOptions(deviceId))) });
const stepUpOptions = async (s: { bearer: string }) => ((await send('POST', '/v1/auth/step-up', auth(s), {})).body as { options: PasskeyAuthenticationOptions }).options;
const stepUpWith = async (s: { bearer: string }, passkey: SimPasskeyDevice, given?: PasskeyAuthenticationOptions) =>
  send('POST', '/v1/auth/step-up', auth(s), { response: await passkey.authenticate(given ?? (await stepUpOptions(s))) });

/** The first step of adding a passkey, an operation that needs the session's step-up. */
const protectedStep = (s: PhoneSession) => send('POST', '/v1/auth/passkeys/register', { ...auth(s), 'x-step-up': s.stepUp }, { deviceId: 'new-device' });

/** The session of a sign-in on `deviceId` with `passkey`, with a step-up of its own. */
async function signedIn(of: PhoneSession, passkey: SimPasskeyDevice, deviceId: string): Promise<PhoneSession> {
  const { tokens } = (await signInWith(passkey, deviceId)).body as { tokens: { accessToken: string } };
  const bearer = tokens.accessToken;
  const { stepUpToken } = (await stepUpWith({ bearer }, passkey)).body as { stepUpToken: string };
  return { ...of, passkey, deviceId, bearer, stepUp: stepUpToken };
}
/** Another device of the member: its own passkey, added over the API, and its own session. */
async function addDevice(m: PhoneSession, deviceId: string, deviceName?: string): Promise<PhoneSession> {
  const passkey = new SimPasskeyDevice();
  const add = (extra: object) => send('POST', '/v1/auth/passkeys/register', { ...auth(m), 'x-step-up': m.stepUp }, { deviceId, ...(deviceName ? { deviceName } : {}), ...extra });
  const { options: o } = (await add({})).body as { options: PasskeyRegistrationOptions };
  expect((await add({ response: await passkey.register(o) })).status).toBe(200);
  return signedIn(m, passkey, deviceId);
}
/** A member with a phone, whose session this is, and a tablet added a second later; both devices have a push token. */
async function member() {
  const n = ++seq;
  const phone = await signUpPhone(app, `+97250${String(1_744_000 + n)}`, `phone-${n}`);
  now = new Date(now.getTime() + 1_000);
  const tablet = await addDevice(phone, `tablet-${n}`, 'Tablet');
  for (const s of [phone, tablet]) expect((await send('POST', '/v1/me/push-token', auth(s), { pushToken: `ExponentPushToken[${s.deviceId}]` })).status).toBe(204);
  return { phone, tablet };
}

const stored = async (s: PhoneSession) => (await app.services.identity.listPasskeys(s.partyId)).map((p) => p.credentialId).sort();
const ids = (...s: PhoneSession[]) => s.map((x) => x.passkey.credentialId).sort();
const push = async (s: PhoneSession) => (await app.services.identity.listDevices(s.partyId)).find((d) => d.deviceId === s.deviceId)?.pushToken;
const audits = async (s: PhoneSession) =>
  (await raw.query<{ action: string; actor_id: string; actor_role: string; subject: string; payload: unknown }>(`select action, actor_id, actor_role, subject, payload from audit.entry where actor_id = $1 order by seq`, [s.partyId])).rows;
/** The events of the member's removals; the ones of the sign-ins that made the devices are left out. */
const removals = async (s: PhoneSession) => (await app.services.authEvents.list(s.partyId)).filter((e) => e.type === 'passkey_removed');
/** What a refusal must leave as it was. */
const untouched = async (m: { phone: PhoneSession; tablet: PhoneSession }) => {
  expect(await stored(m.phone)).toEqual(ids(m.phone, m.tablet));
  expect([await alive(m.phone), await alive(m.tablet)]).toEqual([true, true]);
  expect([await push(m.phone), await push(m.tablet)]).toEqual([`ExponentPushToken[${m.phone.deviceId}]`, `ExponentPushToken[${m.tablet.deviceId}]`]);
  expect(await audits(m.phone)).toEqual([]);
};

describe("a member's passkeys (T-1744, REQ-AUTH-006)", () => {
  describe('the list', () => {
    it("shows the caller's own, newest first, and says which is of the device that asks", async () => {
      const [m, stranger] = [await member(), await member()];
      const phone = { credentialIdHint: hintOf(m.phone), deviceName: 'Phone', createdAt: T0.toISOString(), lastUsedAt: T0.toISOString() };
      const tabletAt = new Date(T0.getTime() + 1_000).toISOString();
      const tablet = { credentialIdHint: hintOf(m.tablet), deviceName: 'Tablet', createdAt: tabletAt, lastUsedAt: tabletAt };
      expect((await list(m.phone)).body).toEqual({ items: [{ ...tablet, currentDevice: false }, { ...phone, currentDevice: true }] });
      expect((await list(m.tablet)).body).toEqual({ items: [{ ...tablet, currentDevice: true }, { ...phone, currentDevice: false }] });
      expect((await list(stranger.phone)).body).toMatchObject({ items: [{ credentialIdHint: hintOf(stranger.tablet) }, { credentialIdHint: hintOf(stranger.phone) }] });
    });

    it('carries the last 6 characters of an id, never the id, the public key or the counter', async () => {
      const m = await member();
      const { body } = await list(m.phone);
      const text = JSON.stringify(body);
      for (const p of await app.services.identity.listPasskeys(m.phone.partyId)) {
        expect(text).toContain(p.credentialId.slice(-6));
        expect(text).not.toContain(p.credentialId);
        expect(text).not.toContain(p.credentialId.slice(-7));
        expect(text).not.toContain(p.publicKey);
      }
      for (const item of (body as { items: object[] }).items) expect(Object.keys(item).sort()).toEqual(['createdAt', 'credentialIdHint', 'currentDevice', 'deviceName', 'lastUsedAt']);
    });

    it('leaves out the time of use of a passkey that has not signed in', async () => {
      const m = await member();
      await app.services.identity.addPasskey({ credentialId: 'never-used-000001', partyId: m.phone.partyId, publicKey: 'pk', counter: 0, deviceId: 'laptop', deviceName: 'Laptop', createdAt: new Date(T0.getTime() + 5_000).toISOString() });
      expect(((await list(m.phone)).body as { items: object[] }).items[0]).toEqual({ credentialIdHint: '000001', deviceName: 'Laptop', createdAt: new Date(T0.getTime() + 5_000).toISOString(), currentDevice: false });
    });
  });

  describe('who may remove one', () => {
    it('a removal without a step-up, with one older than 5 minutes or with that of another session is 401 and writes nothing', async () => {
      const m = await member();
      const hint = hintOf(m.tablet);
      expect(await remove({ bearer: m.phone.bearer }, hint)).toMatchObject(answer(401, 'STEP_UP_REQUIRED'));
      expect(await remove({ bearer: m.phone.bearer, stepUp: m.tablet.stepUp }, hint)).toMatchObject(answer(401, 'STEP_UP_REQUIRED'));
      now = new Date(T0.getTime() + STEP_UP_TTL_MS + 1_001);
      expect(await remove(m.phone, hint)).toMatchObject(answer(401, 'STEP_UP_REQUIRED'));
      await untouched(m);
    });

    it('no bearer is 401 and a staff token is 403, on both operations', async () => {
      const m = await member();
      const staff = await staffFor(raw, 'ada', ['support'], { key: staffKey, now });
      for (const [method, url] of [['GET', LIST], ['DELETE', `${LIST}/${hintOf(m.tablet)}`]] as const) {
        expect(await send(method, url, {})).toMatchObject(answer(401, 'UNAUTHENTICATED'));
        expect(await send(method, url, { authorization: `Bearer ${await staff.token(now)}`, 'x-step-up': m.phone.stepUp })).toMatchObject(answer(403, 'FORBIDDEN'));
      }
      await untouched(m);
    });

    it('a session that ended between the step-up and the removal is 401, and so is a closed account', async () => {
      const m = await member();
      const principal = await app.services.tokens.verifyAccess(m.phone.bearer);
      const service = app.services.memberPasskeys;
      await app.services.identity.setUserStatus(principal.partyId, 'closed');
      await expect(service.remove(principal, hintOf(m.tablet), now)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      await app.services.identity.setUserStatus(principal.partyId, 'active');
      await untouched(m);
      await app.services.identity.revokeSession(principal.sessionId, 'signed_out', now.toISOString());
      await expect(service.remove(principal, hintOf(m.tablet), now)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      expect(await stored(m.phone)).toEqual(ids(m.phone, m.tablet));
      expect(await audits(m.phone)).toEqual([]);
    });
  });

  describe('a removal', () => {
    it('answers 204 with no body; the passkey then neither signs in nor steps up, also on a challenge given before', async () => {
      const m = await member();
      const [givenSignIn, givenStepUp] = [await signInOptions('elsewhere'), await stepUpOptions(m.phone)];
      const r = await remove(m.phone, hintOf(m.tablet));
      expect(r.status).toBe(204);
      expect(r.body).toBeUndefined();
      expect(await stored(m.phone)).toEqual(ids(m.phone));
      expect(await signInWith(m.tablet.passkey, 'elsewhere', givenSignIn)).toMatchObject(answer(401, 'UNAUTHENTICATED'));
      expect(await signInWith(m.tablet.passkey, m.tablet.deviceId)).toMatchObject(answer(401, 'UNAUTHENTICATED'));
      expect(await stepUpWith(m.phone, m.tablet.passkey, givenStepUp)).toMatchObject(answer(401, 'UNAUTHENTICATED'));
      expect(await stepUpWith(m.phone, m.tablet.passkey)).toMatchObject(answer(401, 'UNAUTHENTICATED'));
      expect((await stepUpWith(m.phone, m.phone.passkey)).status).toBe(200);
      expect((await signInWith(m.phone.passkey, m.phone.deviceId)).status).toBe(200);
    });

    it("ends the sessions of its device and clears that device's push token; the caller's and every other device's stay", async () => {
      const m = await member();
      const laptop = await addDevice(m.phone, `laptop-${seq}`);
      expect((await remove(m.phone, hintOf(m.tablet))).status).toBe(204);
      expect([await alive(m.phone), await alive(m.tablet), await alive(laptop)]).toEqual([true, false, true]);
      expect([await push(m.phone), await push(m.tablet)]).toEqual([`ExponentPushToken[${m.phone.deviceId}]`, undefined]);
      const reasons = Object.fromEntries((await app.services.identity.listSessions(m.phone.partyId)).filter((s) => s.revokedAt).map((s) => [s.deviceId, s.revokedReason]));
      expect(reasons).toEqual({ [m.tablet.deviceId]: 'passkey_removed' });
    });

    it("ends the step-ups of the member's other sessions, which stay signed in and confirm again; the caller's own and another member's stay", async () => {
      const [m, stranger] = [await member(), await member()];
      const laptop = await addDevice(m.phone, `laptop-${seq}`);
      const again = await signedIn(m.phone, m.phone.passkey, m.phone.deviceId);
      for (const s of [m.phone, laptop, again, stranger.phone]) expect((await protectedStep(s)).status).toBe(200);
      expect((await remove(m.phone, hintOf(m.tablet))).status).toBe(204);
      for (const s of [laptop, again]) {
        expect(await protectedStep(s)).toMatchObject(answer(401, 'STEP_UP_REQUIRED'));
        expect(await alive(s)).toBe(true);
      }
      for (const s of [m.phone, stranger.phone]) expect((await protectedStep(s)).status).toBe(200);
      const { stepUpToken } = (await stepUpWith(laptop, laptop.passkey)).body as { stepUpToken: string };
      expect((await protectedStep({ ...laptop, stepUp: stepUpToken })).status).toBe(200);
    });

    it("of the passkey of the caller's own device keeps the caller's session and the push token, and ends the other sessions of the device", async () => {
      const m = await member();
      const again = await signedIn(m.phone, m.phone.passkey, m.phone.deviceId);
      expect((await remove(m.phone, hintOf(m.phone))).status).toBe(204);
      expect(await stored(m.phone)).toEqual(ids(m.tablet));
      expect([await alive(m.phone), await alive(again), await alive(m.tablet)]).toEqual([true, false, true]);
      expect(await push(m.phone)).toBe(`ExponentPushToken[${m.phone.deviceId}]`);
    });

    it('leaves another member on the same device alone', async () => {
      const [m, stranger] = [await member(), await member()];
      const there = await signedIn(stranger.phone, stranger.phone.passkey, m.tablet.deviceId);
      await send('POST', '/v1/me/push-token', auth(there), { pushToken: 'ExponentPushToken[theirs]' });
      expect((await remove(m.phone, hintOf(m.tablet))).status).toBe(204);
      expect([await alive(there), await push(there)]).toEqual([true, 'ExponentPushToken[theirs]']);
    });

    it('writes one audit row, with the hint only', async () => {
      const m = await member();
      await remove(m.phone, hintOf(m.tablet));
      const { partyId } = m.phone;
      expect(await audits(m.phone)).toEqual([{ action: 'member.passkey.remove', actor_id: partyId, actor_role: 'member', subject: partyId, payload: { credentialIdHint: hintOf(m.tablet) } }]);
      const rows = await raw.query('select * from audit.entry where actor_id = $1', [partyId]);
      expect(JSON.stringify(rows.rows)).not.toContain(m.tablet.passkey.credentialId);
    });

    it('leaves the passkey, the sessions, their step-ups and the push token in place when the audit row cannot be written', async () => {
      const m = await member();
      refuse = 'insert into audit.entry';
      expect((await remove(m.phone, hintOf(m.tablet))).status).toBe(500);
      refuse = undefined;
      await untouched(m);
      for (const s of [m.phone, m.tablet]) expect((await protectedStep(s)).status).toBe(200);
      expect((await remove(m.phone, hintOf(m.tablet))).status).toBe(204);
    });
  });

  describe('what is refused', () => {
    it('the last passkey is 409 and stays, also for a member with Apple linked', async () => {
      const m = await member();
      await app.services.socialLinks.link(m.phone.partyId, 'apple', { subject: `apple:t1744-${seq}` });
      expect((await remove(m.phone, hintOf(m.tablet))).status).toBe(204);
      expect(await remove(m.phone, hintOf(m.phone))).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', detail: 'Add another passkey before removing this one' } });
      expect(await stored(m.phone)).toEqual(ids(m.phone));
      expect(await alive(m.phone)).toBe(true);
      expect(await audits(m.phone)).toHaveLength(1);
    });

    it("another member's, an unknown, a removed one and a full id are one and the same 404", async () => {
      const [m, stranger] = [await member(), await member()];
      const laptop = await addDevice(m.phone, `laptop-${seq}`);
      expect((await remove(m.phone, hintOf(laptop))).status).toBe(204);
      const told = async (hint: string) => {
        const r = await remove(m.phone, hint);
        return { status: r.status, body: { ...(r.body as object), traceId: undefined } };
      };
      const answers = await Promise.all([hintOf(stranger.phone), '______', hintOf(laptop), m.tablet.passkey.credentialId].map(told));
      expect(answers[0]).toMatchObject({ status: 404, body: { code: 'NOT_FOUND', detail: 'Passkey not found' } });
      for (const a of answers) expect(a).toEqual(answers[0]);
      expect(await stored(m.phone)).toEqual(ids(m.phone, m.tablet));
      await untouched(stranger);
    });

    it("two of the caller's own with one hint are 409 with the reason, and both stay", async () => {
      const m = await member();
      const hint = hintOf(m.tablet);
      const twin = `twin-of-the-tablet-${hint}`;
      await app.services.identity.addPasskey({ credentialId: twin, partyId: m.phone.partyId, publicKey: 'pk', counter: 0, deviceId: 'laptop', deviceName: 'Laptop', createdAt: now.toISOString() });
      expect(await remove(m.phone, hint)).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', reason: 'ambiguous_hint' } });
      expect(await stored(m.phone)).toEqual([...ids(m.phone, m.tablet), twin].sort());
      expect(await alive(m.tablet)).toBe(true);
      expect(await audits(m.phone)).toEqual([]);
    });
  });

  describe('the notice of a removal (T-2008, TST-AUTH-006)', () => {
    const tokenOf = (s: PhoneSession) => `ExponentPushToken[${s.deviceId}]`;
    const notices = (s: PhoneSession) =>
      host.simulators.notify.sent.filter((n) => n.template === 'security.passkey_removed' && n.to === tokenOf(s)).map(({ channel, to, template, category, locale, data }) => ({ channel, to, template, category, locale, data }));
    const notice = (locale: 'en' | 'he') => ({ channel: 'push', template: 'security.passkey_removed', category: 'security', locale, data: { at: now.toISOString() } });
    /** The worker's job, until nothing is due. */
    const outbox = async () => {
      while ((await app.services.authEventDelivery.run()).delivered > 0);
    };
    const REFUSED = ['insert into ops.auth_event', 'insert into audit.entry'];

    it('a removal writes one event that names the device that asked, and no credential id or hint', async () => {
      const m = await member();
      expect((await remove(m.phone, hintOf(m.tablet))).status).toBe(204);
      expect(await removals(m.phone)).toEqual([{ type: 'passkey_removed', partyId: m.phone.partyId, deviceId: m.phone.deviceId, at: now.toISOString(), changeId: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
      const row = JSON.stringify((await raw.query(`select * from ops.auth_event where party_id = $1 and type = 'passkey_removed'`, [m.phone.partyId])).rows);
      for (const text of [m.tablet.passkey.credentialId, hintOf(m.tablet), m.tablet.deviceId]) expect(row).not.toContain(text);
    });

    it("the device whose passkey was removed is told once, in the member's language, on the push token the removal cleared; the others are told by the outbox", async () => {
      const m = await member();
      await new PostgresPreferenceStore(raw).set(m.phone.partyId, { language: 'he' }, now);
      const send = host.simulators.notify.send.bind(host.simulators.notify);
      const keys: [string, number][] = [];
      vi.spyOn(host.simulators.notify, 'send').mockImplementation(async (n, k) => (keys.push([k, openTransactions]), send(n, k)));
      expect((await remove(m.phone, hintOf(m.tablet))).status).toBe(204);
      expect(notices(m.tablet)).toEqual([{ ...notice('he'), to: tokenOf(m.tablet) }]);
      expect(notices(m.phone)).toEqual([]);
      const [event] = await removals(m.phone);
      // Under the id of the change, and after the commit.
      expect(keys).toEqual([[`passkey-removed:${(event as { changeId: string }).changeId}`, 0]]);
      await outbox();
      expect(notices(m.phone)).toEqual([{ ...notice('he'), to: tokenOf(m.phone) }]);
      expect(notices(m.tablet)).toHaveLength(1);
    });

    it("of the passkey of the caller's own device, the notice comes from the outbox only, once for each device", async () => {
      const m = await member();
      expect((await remove(m.phone, hintOf(m.phone))).status).toBe(204);
      expect([notices(m.phone), notices(m.tablet)]).toEqual([[], []]);
      await outbox();
      expect([notices(m.phone), notices(m.tablet)]).toEqual([[{ ...notice('en'), to: tokenOf(m.phone) }], [{ ...notice('en'), to: tokenOf(m.tablet) }]]);
    });

    it('a device with no push token gets none, and another member on the same install gets none', async () => {
      const m = await member();
      const laptop = await addDevice(m.phone, `laptop-${seq}`);
      const sent = vi.spyOn(host.simulators.notify, 'send');
      expect((await remove(m.phone, hintOf(laptop))).status).toBe(204);
      expect(sent).not.toHaveBeenCalled();
      // The same install and the same push token, now of another member.
      const stranger = await member();
      const there = await signedIn(stranger.phone, stranger.phone.passkey, m.tablet.deviceId);
      expect((await send('POST', '/v1/me/push-token', auth(there), { pushToken: tokenOf(m.tablet) })).status).toBe(204);
      expect((await remove(m.phone, hintOf(m.tablet))).status).toBe(204);
      expect(sent).not.toHaveBeenCalled();
      // Nor when the token went to them between the read of the device and the clear, which then clears nothing.
      const again = await member();
      vi.spyOn(PostgresIdentityRepository.prototype, 'clearPushTokenIf').mockResolvedValueOnce(false);
      expect((await remove(again.phone, hintOf(again.tablet))).status).toBe(204);
      expect(sent).not.toHaveBeenCalled();
    });

    it('a provider that refuses or fails leaves the removal done and answered 204', async () => {
      const failed: Delivery = { messageId: 'm', channel: 'push', status: 'failed', failureCode: 'INVALID_RECIPIENT' };
      const answers = [
        () => Promise.reject(new NotifyError('PROVIDER_UNAVAILABLE', 'down')),
        () => Promise.reject(new NotifyError('VALIDATION_FAILED', 'unknown template')),
        () => Promise.resolve(failed),
        () => {
          throw new Error('not built');
        },
      ];
      for (const given of answers) {
        const m = await member();
        const sent = vi.spyOn(host.simulators.notify, 'send').mockImplementationOnce(given);
        expect((await remove(m.phone, hintOf(m.tablet))).status).toBe(204);
        expect(sent).toHaveBeenCalledTimes(1);
        sent.mockRestore();
        expect(await stored(m.phone)).toEqual(ids(m.phone));
        expect([await removals(m.phone), await audits(m.phone)]).toMatchObject([[{ type: 'passkey_removed' }], [{ action: 'member.passkey.remove' }]]);
      }
    });

    it('a removal that is refused, or whose audit row or event cannot be written, writes no event, sends nothing and leaves the passkey', async () => {
      const m = await member();
      const sent = vi.spyOn(host.simulators.notify, 'send');
      expect(await remove({ bearer: m.phone.bearer }, hintOf(m.tablet))).toMatchObject(answer(401, 'STEP_UP_REQUIRED'));
      expect(await remove(m.phone, '______')).toMatchObject(answer(404, 'NOT_FOUND'));
      for (const statement of REFUSED) {
        refuse = statement;
        expect((await remove(m.phone, hintOf(m.tablet))).status, statement).toBe(500);
        refuse = undefined;
        expect(await removals(m.phone), statement).toEqual([]);
        await untouched(m);
      }
      expect(sent).not.toHaveBeenCalled();
      // The last passkey stays too: one event for the one removal that was made.
      expect((await remove(m.phone, hintOf(m.tablet))).status).toBe(204);
      expect(await remove(m.phone, hintOf(m.phone))).toMatchObject(answer(409, 'IDEMPOTENCY_CONFLICT'));
      expect(await removals(m.phone)).toHaveLength(1);
      expect(sent).toHaveBeenCalledTimes(1);
    });

    it('with identities in memory the event goes to the sink the service is given, and the cleared device is told', async () => {
      const outer = app;
      const identity = new InMemoryIdentityRepository();
      app = createApp({ ...options, identity });
      try {
        const m = await member();
        const events = new MemoryAuthEvents();
        const service = new MemberPasskeys({ identity, audit: app.services.audit, events, notify: host.simulators.notify, db: raw });
        await service.remove(await app.services.tokens.verifyAccess(m.phone.bearer), hintOf(m.tablet), now);
        expect(events.items).toMatchObject([{ type: 'passkey_removed', partyId: m.phone.partyId, deviceId: m.phone.deviceId }]);
        expect(notices(m.tablet)).toHaveLength(1);
      } finally {
        app = outer;
      }
    });
  });

  it('two removals at once leave one passkey', async () => {
    const m = await member();
    const answers = await Promise.all([remove(m.phone, hintOf(m.phone)), remove(m.phone, hintOf(m.tablet))]);
    expect(answers.map((r) => r.status).sort()).toEqual([204, 409]);
    expect(await stored(m.phone)).toHaveLength(1);
    expect(await audits(m.phone)).toHaveLength(1);
  });

  it('with identities in memory: a removal that cannot be audited is undone, and one that can ends the device', async () => {
    const outer = app;
    app = createApp({ ...options, identity: new InMemoryIdentityRepository() });
    try {
      const m = await member();
      refuse = 'insert into audit.entry';
      expect((await remove(m.phone, hintOf(m.tablet))).status).toBe(500);
      refuse = undefined;
      await untouched(m);
      expect((await remove(m.phone, hintOf(m.tablet))).status).toBe(204);
      expect([await alive(m.phone), await alive(m.tablet), await push(m.tablet)]).toEqual([true, false, undefined]);
      expect(await audits(m.phone)).toHaveLength(1);
    } finally {
      app = outer;
    }
  });
});
