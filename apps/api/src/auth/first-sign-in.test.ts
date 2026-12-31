// TST-AUTH-003, TST-AUTH-001 (T-2302): the first sign-in of a person whose account an institution's approval made, over the public routes on
// PGlite. The account is made by the real approval of a real join request; every date is an example.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice, type PasskeyRegistrationOptions } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { sha256Url } from '../crypto/hash.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { JoinRequestStore } from '../institutions/join/store.ts';
import { dispatch } from '../server.ts';
import { signedUp } from '../test-accounts.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { RECOVERY_HOLD_MS } from './recovery.ts';
import { STEP_UP_TTL_MS } from './step-up.ts';
import { generateSigningKey } from './tokens.ts';

const START = new Date('2026-12-28T09:00:00.000Z');
const RIGHT = '2001-02-03';
const WRONG = '2001-03-02';
const PATH = '/auth/passkeys/register';
const REFUSED = { status: 401, body: { code: 'UNAUTHENTICATED', detail: 'Recovery could not be completed' } };
const secret = () => randomBytes(32).toString('base64url');
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

interface Answer { options?: PasskeyRegistrationOptions; tokens?: { accessToken: string; refreshToken: string; restrictedUntil?: string }; firstSignIn?: { dateOfBirth: string; triesLeft: number } }
interface Person { phone: string; partyId: string }

let db: TestDatabase;
let host: SimulatorHost;
let app: App;
let identity: PostgresIdentityRepository;
let store: JoinRequestStore;
let now = START;
let phones = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  identity = new PostgresIdentityRepository(db, pii);
  store = new JoinRequestStore(db, pii);
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, pii, identity, flags: new StaticFlags(undefined, { 'phase1.joinPage': true }), appEnv: 'staging' });
}, 60_000);
afterAll(async () => db.close());
beforeEach(() => {
  now = new Date(now.getTime() + 11 * 60_000); // past the per-phone limit on codes
});

const nextPhone = () => `+9725000${String(30_000 + ++phones)}`;
const post = (path: string, body: unknown, bearer?: string, headers: Record<string, string> = {}) =>
  dispatch(app, { method: 'POST', url: path, headers: { 'content-type': 'application/json', ...(bearer !== undefined ? { authorization: `Bearer ${bearer}` } : {}), ...headers }, rawBody: JSON.stringify(body), now });

async function code(phone: string, purpose: 'register' | 'recovery' = 'recovery'): Promise<string> {
  now = new Date(now.getTime() + 11 * 60_000);
  const { otpId } = (await post('/auth/otp', { phone })).body as { otpId: string };
  return ((await post('/auth/otp/verify', { otpId, code: SIM_OTP_CODE, purpose })).body as { otpSessionToken: string }).otpSessionToken;
}

/** A person whose join request was submitted and approved over the API. */
async function approved(): Promise<Person> {
  const [inst, staff, phone, token, session] = [uuidv7(), uuidv7(), nextPhone(), secret(), secret()];
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Example Seminary', 'IL')`, [inst]);
  await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [staff, inst]);
  const { request } = await store.create(db, { institutionId: inst, memberName: 'Dana E', createdBy: staff, idempotencyKey: `t2302-${uuidv7()}`, token }, now);
  await store.confirmPhone(db, token, { phone, session }, now);
  await store.submit(db, token, session, { firstName: 'Dana', lastName: 'Exemplar', email: 'dana@example.com', dateOfBirth: RIGHT, category: 'seminary_student', noticeVersion: 'partner-email-v1' }, now);
  const roles = ['org_admin'];
  const { accessToken } = await app.services.tokens.issue({ partyId: await signedUp(identity, staff, roles), deviceId: 'web', roles });
  const stepUp = `su_${secret()}`;
  await identity.putStepUp({ sessionId: (await app.services.tokens.verifyAccess(accessToken)).sessionId, tokenHash: sha256Url(stepUp), expiresAt: new Date(now.getTime() + STEP_UP_TTL_MS).toISOString() }, now.toISOString());
  const r = await post(`/v1/institutions/${inst}/join-requests/${request.id}/approve`, {}, accessToken, { 'x-step-up': stepUp, 'idempotency-key': `t2302-${uuidv7()}` });
  expect(r.status).toBe(200);
  return { phone, partyId: (await identity.findUserByPhone(phone))!.partyId };
}

const step = async (session: string, body: Record<string, unknown> = {}) => {
  const r = await post(PATH, { deviceId: 'phone-1', purpose: 'recovery', ...body }, session);
  return { status: r.status, body: r.body as Answer };
};
/** Both steps with one code. */
async function signIn(phone: string, date?: string, session?: string) {
  const s = session ?? (await code(phone));
  const dated = date === undefined ? {} : { dateOfBirth: date };
  const one = await step(s, dated);
  const two = await step(s, { ...dated, response: await new SimPasskeyDevice().register(one.body.options!) });
  return { one, two };
}
const account = async ({ partyId }: Person) => ({
  status: (await identity.findUser(partyId))!.status,
  hold: (await identity.getRestriction(partyId))?.until,
  passkeys: (await identity.listPasskeys(partyId)).length,
  sessions: (await identity.listSessions(partyId)).map((s) => (s.revokedAt ? 'ended' : 'live')).sort(),
});
const audits = async ({ partyId }: Person) => (await db.query<Record<string, unknown>>(`select actor_id, actor_role, action, subject, payload from audit.entry where action = 'account.first_sign_in' and subject = $1`, [partyId])).rows;
/** The person came in through the recovery, under its hold. */
async function expectHeld(p: Person, two: { status: number; body: Answer }) {
  const until = new Date(now.getTime() + RECOVERY_HOLD_MS).toISOString();
  expect(two.status).toBe(200);
  expect(two.body.firstSignIn).toBeUndefined();
  expect(two.body.tokens?.restrictedUntil).toBe(until);
  expect(await account(p)).toMatchObject({ status: 'restricted', hold: until, passkeys: 1 });
  expect(await audits(p)).toEqual([]);
}

describe('the first sign-in of a person an institution approved (T-2302, REQ-AUTH-003)', () => {
  it('the right date gives one passkey and one session, with no hold and no notice, and one audit entry', async () => {
    const p = await approved();
    const sent = host.simulators.notify.sent.length;
    const session = await code(p.phone);
    const ask = await step(session);
    expect(ask).toMatchObject({ status: 200, body: { firstSignIn: { dateOfBirth: 'required', triesLeft: 3 } } });
    expect(ask.body.options).toBeDefined();
    const { one, two } = await signIn(p.phone, RIGHT, session);
    expect(one.body.firstSignIn).toEqual({ dateOfBirth: 'matched', triesLeft: 3 });
    expect(two.status).toBe(200);
    expect(two.body.tokens!.accessToken).toBeTruthy();
    expect(two.body.tokens!.restrictedUntil).toBeUndefined();
    expect((await app.services.tokens.verifyAccess(two.body.tokens!.accessToken)).restrictedUntil).toBeUndefined();
    expect(await account(p)).toEqual({ status: 'active', hold: undefined, passkeys: 1, sessions: ['live'] });
    expect((await identity.listDevices(p.partyId)).map((d) => d.deviceId)).toEqual(['phone-1']);
    expect(host.simulators.notify.sent.slice(sent).filter((n) => n.template === 'security.account_recovered')).toEqual([]);
    expect(await audits(p)).toEqual([{ actor_id: p.partyId, actor_role: 'member', action: 'account.first_sign_in', subject: p.partyId, payload: {} }]);
    expect((await app.services.audit.verify()).ok).toBe(true);
    // The code is spent.
    expect((await step(session, { dateOfBirth: RIGHT })).status).toBe(401);
  });

  it('a wrong date is told so with the tries left and no options, and the right one then still signs in', async () => {
    const p = await approved();
    const session = await code(p.phone);
    expect(await step(session, { dateOfBirth: WRONG })).toEqual({ status: 200, body: { firstSignIn: { dateOfBirth: 'no_match', triesLeft: 2 } } });
    const { two } = await signIn(p.phone, RIGHT, session);
    expect(two.body.tokens!.restrictedUntil).toBeUndefined();
    expect(await account(p)).toMatchObject({ status: 'active', passkeys: 1 });
  });

  it('three wrong dates, each with a code of its own, and then the right one: the hold applies', async () => {
    const p = await approved();
    for (const left of [2, 1]) expect((await step(await code(p.phone), { dateOfBirth: WRONG })).body).toEqual({ firstSignIn: { dateOfBirth: 'no_match', triesLeft: left } });
    const third = await step(await code(p.phone), { dateOfBirth: WRONG });
    expect(third.body.firstSignIn).toEqual({ dateOfBirth: 'spent', triesLeft: 0 });
    const { one, two } = await signIn(p.phone, RIGHT);
    expect(one.body.firstSignIn).toEqual({ dateOfBirth: 'spent', triesLeft: 0 });
    await expectHeld(p, two);
  });

  it('a wrong date with the new passkey counts too, stores no passkey, and leaves the code and the ceremony to be used', async () => {
    const p = await approved();
    const session = await code(p.phone);
    const { options } = (await step(session)).body;
    const response = await new SimPasskeyDevice().register(options!);
    expect((await step(session, { dateOfBirth: WRONG, response })).body).toEqual({ firstSignIn: { dateOfBirth: 'no_match', triesLeft: 2 } });
    expect(await account(p)).toEqual({ status: 'active', hold: undefined, passkeys: 0, sessions: [] });
    expect((await step(session, { dateOfBirth: RIGHT, response })).body.tokens!.restrictedUntil).toBeUndefined();
  });

  it('no date with the new passkey: the hold applies, also when the first step had the right one', async () => {
    const p = await approved();
    await expectHeld(p, (await signIn(p.phone)).two);
    const q = await approved();
    const session = await code(q.phone);
    const { options } = (await step(session, { dateOfBirth: RIGHT })).body;
    await expectHeld(q, await step(session, { response: await new SimPasskeyDevice().register(options!) }));
  });

  it('a later recovery of the same account keeps the hold, whatever date it sends', async () => {
    const p = await approved();
    await signIn(p.phone, RIGHT);
    const { one, two } = await signIn(p.phone, RIGHT);
    expect(one.body.firstSignIn).toBeUndefined();
    const until = new Date(now.getTime() + RECOVERY_HOLD_MS).toISOString();
    expect(two.body.tokens!.restrictedUntil).toBe(until);
    expect(await account(p)).toEqual({ status: 'restricted', hold: until, passkeys: 1, sessions: ['ended', 'live'] });
  });

  it.each<[string, (p: Person) => Promise<unknown>]>([
    ['has a passkey and never had a session', (p) => identity.addPasskey({ credentialId: `cred-${p.partyId}`, partyId: p.partyId, publicKey: 'k', counter: 0, deviceId: 'old', deviceName: 'old', createdAt: now.toISOString() })],
    ['has an ended session and no passkey', async (p) => app.services.tokens.signOut((await app.services.tokens.issue({ partyId: p.partyId, deviceId: 'old' })).refreshToken)],
    ['has a sign-in link', (p) => identity.linkFederated({ partyId: p.partyId, provider: 'google', subject: `sub-${p.partyId}`, createdAt: now.toISOString() })],
    ['has no date of birth on file', (p) => db.query('update identity.member_funding_details set date_of_birth = null where party_id = $1', [p.partyId])],
    ['was not made by the approval', (p) => db.query(`update identity.user_account set created_at = created_at - interval '1 second' where party_id = $1`, [p.partyId])],
  ])('an approved account that %s: it is not called a first sign-in and the hold applies', async (_name, change) => {
    const p = await approved();
    await change(p);
    const { one, two } = await signIn(p.phone, RIGHT);
    expect(one.body.firstSignIn).toBeUndefined();
    await expectHeld(p, two);
  });

  it('an account that signed itself up, with the same date on file and its passkey gone: the hold applies', async () => {
    const phone = nextPhone();
    const partyId = uuidv7();
    await identity.createUser({ partyId, phone, status: 'active', roles: ['member'], createdAt: now.toISOString() });
    await db.transaction((tx) => app.services.fundingDetails.write(tx, partyId, { firstName: 'Dana', lastName: 'Exemplar', email: 'dana@example.com', dateOfBirth: RIGHT }, now));
    const { one, two } = await signIn(phone, RIGHT);
    expect(one.body.firstSignIn).toBeUndefined();
    await expectHeld({ phone, partyId }, two);
  });

  it('an account that got a passkey between the check of the date and the commit is refused, and keeps its own', async () => {
    const p = await approved();
    const session = await code(p.phone);
    const response = await new SimPasskeyDevice().register((await step(session, { dateOfBirth: RIGHT })).body.options!);
    const verify = app.services.passkeys.verifyRecovery.bind(app.services.passkeys);
    const spy = vi.spyOn(app.services.passkeys, 'verifyRecovery').mockImplementation(async (i) => {
      const out = await verify(i);
      await identity.addPasskey({ credentialId: `cred-${p.partyId}`, partyId: p.partyId, publicKey: 'k', counter: 0, deviceId: 'other', deviceName: 'other', createdAt: now.toISOString() });
      return out;
    });
    try {
      expect(await step(session, { dateOfBirth: RIGHT, response })).toMatchObject(REFUSED);
    } finally {
      spy.mockRestore();
    }
    expect((await identity.listPasskeys(p.partyId)).map((k) => k.deviceId)).toEqual(['other']);
    expect(await account(p)).toMatchObject({ status: 'active', hold: undefined, sessions: [] });
    expect(await audits(p)).toEqual([]);
  });

  it('an unknown phone and a closed account have the one answer, with a date and without', async () => {
    const closed = await approved();
    await identity.setUserStatus(closed.partyId, 'closed');
    for (const phone of [nextPhone(), closed.phone]) {
      const session = await code(phone);
      const answers = [await step(session), await step(session, { dateOfBirth: RIGHT }), await step(session, { dateOfBirth: WRONG })];
      for (const a of answers) {
        expect(a).toMatchObject(REFUSED);
        expect(a.body).not.toHaveProperty('firstSignIn');
      }
    }
  });

  it('nobody without a valid code for a recovery learns of it: no code, a sign-up code, a spent one', async () => {
    const p = await approved();
    const register = await code(p.phone, 'register');
    for (const bearer of ['otps_unknown', register]) {
      const r = await step(bearer, { dateOfBirth: RIGHT });
      expect(r).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
      expect(JSON.stringify(r.body)).not.toContain('firstSignIn');
    }
    expect((await db.query('select 1 from ops.workflow_marker where subject_id = $1', [p.partyId])).rows).toEqual([]);
  });

  it('a date is in no answer, output line, audit entry or marker', async () => {
    const out: string[] = [];
    const spies = [vi.spyOn(process.stdout, 'write'), vi.spyOn(process.stderr, 'write'), ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m))];
    for (const spy of spies) (spy as ReturnType<typeof vi.fn>).mockImplementation((...a: unknown[]) => (out.push(a.map(String).join(' ')), true));
    const p = await approved();
    const session = await code(p.phone);
    const answers = [await step(session, { dateOfBirth: WRONG }), await step(session, { dateOfBirth: `${RIGHT}T` })];
    expect(answers[1]).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field: 'dateOfBirth' } });
    const { one, two } = await signIn(p.phone, RIGHT, session);
    const kept = [(await db.query('select * from audit.entry')).rows, (await db.query('select * from ops.workflow_marker')).rows];
    for (const spy of spies) spy.mockRestore();
    const all = [JSON.stringify([answers, one, two, kept]), ...out].join('\n');
    for (const date of [RIGHT, WRONG]) expect(all).not.toContain(date);
  });
});
