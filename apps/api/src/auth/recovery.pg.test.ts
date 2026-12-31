// TST-AUTH-003, TST-AUTH-001 (T-2302) on real Postgres: first sign-ins of one account that meet each other on two connections as `club_app`.
// PGlite is one connection and cannot overlap them. One side is parked inside its transaction until the other is seen waiting for it. Runs
// only when TEST_PG_URL (owner: seeds, the wait) and TEST_PG_URL_APP (`club_app`: the API under test) both name a migrated Postgres 16.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice, type PasskeyRegistrationOptions } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { sha256Url } from '../crypto/hash.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database } from '../db.ts';
import { JoinRequestStore } from '../institutions/join/store.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { dispatch } from '../server.ts';
import { signedUp } from '../test-accounts.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { STEP_UP_TTL_MS } from './step-up.ts';
import { generateSigningKey, type SigningKey } from './tokens.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-28T09:00:00Z');
const RIGHT = '2001-02-03';
const USER_ROW = 'select % from identity.user_account where phone_index = $1 for update';
const secret = () => randomBytes(32).toString('base64url');

interface Answer { code?: string; options?: PasskeyRegistrationOptions; tokens?: { restrictedUntil?: string }; firstSignIn?: { dateOfBirth: string; triesLeft: number } }

run('first sign-ins of one account at once, on real Postgres', { timeout: 60_000 }, () => {
  let owner: PgDatabase;
  let pool: PgDatabase;
  let signingKey: SigningKey;
  let host: SimulatorHost;
  let plain: App;
  let phones = 0;
  // The keys are new per run, so a phone's index is too.
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const api = (db: Database): App =>
    createApp({ db, registry: host.registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'phase1.joinPage': true }), pii, identity: new PostgresIdentityRepository(db, pii), appEnv: 'staging' });

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    pool = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    signingKey = await generateSigningKey();
    host = new SimulatorHost();
    freshSimulatorIds([host]); // the database outlives the run
    plain = api(pool);
    expect((await pool.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
  }, 60_000);
  afterAll(async () => { await owner.close(); await pool.close(); });

  const post = async (on: App, url: string, body: unknown, bearer?: string, headers: Record<string, string> = {}) => {
    const r = await dispatch(on, { method: 'POST', url, headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...headers }, rawBody: JSON.stringify(body), now: NOW });
    return { status: r.status, body: r.body as Answer };
  };

  /** A person whose submitted join request was approved over the API. */
  async function approved(): Promise<{ phone: string; partyId: string }> {
    const { identity, tokens } = plain.services;
    const store = new JoinRequestStore(pool, pii);
    const [inst, staff, phone, token, session] = [uuidv7(), uuidv7(), `+9725000${String(40_000 + ++phones)}`, secret(), secret()];
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'Example Seminary', 'IL')`, [inst]);
    await owner.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [staff, inst]);
    const { request } = await store.create(pool, { institutionId: inst, memberName: 'Dana E', createdBy: staff, idempotencyKey: `t2302-${uuidv7()}`, token }, NOW);
    await store.confirmPhone(pool, token, { phone, session }, NOW);
    await store.submit(pool, token, session, { firstName: 'Dana', lastName: 'Example', email: 'dana@example.com', dateOfBirth: RIGHT, category: 'other', noticeVersion: 'partner-email-v1' }, NOW);
    const roles = ['org_admin'];
    const { accessToken } = await tokens.issue({ partyId: await signedUp(identity, staff, roles), deviceId: 'web', roles });
    const stepUp = `su_${secret()}`;
    await identity.putStepUp({ sessionId: (await tokens.verifyAccess(accessToken)).sessionId, tokenHash: sha256Url(stepUp), expiresAt: new Date(NOW.getTime() + STEP_UP_TTL_MS).toISOString() }, NOW.toISOString());
    expect((await post(plain, `/v1/institutions/${inst}/join-requests/${request.id}/approve`, {}, accessToken, { 'x-step-up': stepUp, 'idempotency-key': `t2302-${uuidv7()}` })).status).toBe(200);
    return { phone, partyId: (await identity.findUserByPhone(phone))!.partyId };
  }
  async function code(phone: string): Promise<string> {
    const { otpId } = (await post(plain, '/auth/otp', { phone })).body as unknown as { otpId: string };
    return ((await post(plain, '/auth/otp/verify', { otpId, code: SIM_OTP_CODE, purpose: 'recovery' })).body as unknown as { otpSessionToken: string }).otpSessionToken;
  }
  const step = (on: App, bearer: string, deviceId: string, body: Record<string, unknown>) => post(on, '/auth/passkeys/register', { deviceId, purpose: 'recovery', ...body }, bearer);
  /** The first step with the right date, and the last step ready to go on any API process. */
  async function ready(phone: string, deviceId: string) {
    const session = await code(phone);
    const { options } = (await step(plain, session, deviceId, { dateOfBirth: RIGHT })).body;
    const response = await new SimPasskeyDevice().register(options!);
    return (on: App) => step(on, session, deviceId, { dateOfBirth: RIGHT, response });
  }

  function gate() {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    const released = new Promise<void>((r) => (release = r));
    return { enter, entered, release, released };
  }
  /** An API process whose transactions carry the side's name. `park` holds each after its work, before its commit, once it is armed. */
  function side(name: string, park?: { gate: ReturnType<typeof gate>; armed: boolean }): App {
    return api({
      query: (t, p) => pool.query(t, p),
      transaction: (fn) =>
        pool.transaction(async (tx) => {
          await tx.query(`set local lock_timeout = '15s'`);
          await tagTransaction(tx, name);
          const armed = park?.armed;
          const result = await fn(tx);
          if (armed) {
            park!.gate.enter();
            await park!.gate.released;
          }
          return result;
        }),
    });
  }
  /** Runs `then` between the look at the date and the transaction that completes. */
  function beforeCompletion(on: App, then: () => Promise<void> | void) {
    const verify = on.services.passkeys.verifyRecovery.bind(on.services.passkeys);
    vi.spyOn(on.services.passkeys, 'verifyRecovery').mockImplementation(async (i) => {
      const out = await verify(i);
      await then();
      return out;
    });
  }
  const account = async (partyId: string) => ({
    status: (await plain.services.identity.findUser(partyId))!.status,
    passkeys: (await plain.services.identity.listPasskeys(partyId)).map((k) => k.deviceId),
    sessions: (await plain.services.identity.listSessions(partyId)).filter((s) => !s.revokedAt).map((s) => s.deviceId),
  });

  it('two that both passed the date: the second waits for the first, is refused, and there is one passkey and one session, with no hold', async () => {
    const { phone, partyId } = await approved();
    const [first, second] = [await ready(phone, 'phone-1'), await ready(phone, 'phone-2')];
    const n = roundNames('t2302', 'one', 'two');
    const park = { gate: gate(), armed: false };
    const looked = gate();
    const [a, b] = [side(n.one, park), side(n.two)];
    beforeCompletion(a, () => void (park.armed = true));
    beforeCompletion(b, async () => { looked.enter(); await looked.released; });
    const two = second(b);
    await Promise.race([looked.entered, two]);
    const one = first(a);
    await Promise.race([park.gate.entered, one]);
    looked.release();
    try {
      await waitForLockWait(owner, { like: USER_ROW, waiter: n.two, holder: n.one });
    } finally {
      park.gate.release();
    }
    expect(await one).toMatchObject({ status: 200, body: { tokens: expect.not.objectContaining({ restrictedUntil: expect.anything() }) } });
    expect(await two).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    expect(await account(partyId)).toEqual({ status: 'active', passkeys: ['phone-1'], sessions: ['phone-1'] });
    expect((await owner.query(`select 1 from audit.entry where subject = $1 and action = 'account.first_sign_in'`, [partyId])).rows).toHaveLength(1);
  });

  it('a second whose date is looked at once the first has committed is a recovery: one passkey and one session, under the hold', async () => {
    const { phone, partyId } = await approved();
    const [first, second] = [await ready(phone, 'phone-1'), await ready(phone, 'phone-2')];
    const n = roundNames('t2302', 'one', 'two');
    const park = { gate: gate(), armed: false };
    const a = side(n.one, park);
    beforeCompletion(a, () => void (park.armed = true));
    const one = first(a);
    await Promise.race([park.gate.entered, one]);
    const two = second(side(n.two));
    try {
      await waitForLockWait(owner, { like: USER_ROW, waiter: n.two, holder: n.one });
    } finally {
      park.gate.release();
    }
    const completed = await one;
    // The first sign-in's own answer depends on whether its session was made before or after the recovery took the account's row.
    if (completed.status === 200) expect(completed.body.tokens).toBeTruthy();
    else expect(completed).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    expect((await two).body.tokens?.restrictedUntil).toBeTruthy();
    const after = await account(partyId);
    expect(after).toEqual({ status: 'restricted', passkeys: ['phone-2'], sessions: ['phone-2'] });
  });

  it('two dates that do not match at once take two tries', async () => {
    const { phone } = await approved();
    const [s1, s2] = [await code(phone), await code(phone)];
    const n = roundNames('t2302', 'one', 'two');
    const park = { gate: gate(), armed: true };
    const one = step(side(n.one, park), s1, 'phone-1', { dateOfBirth: '2001-03-02' });
    await Promise.race([park.gate.entered, one]);
    const two = step(side(n.two), s2, 'phone-2', { dateOfBirth: '2001-03-02' });
    try {
      await waitForLockWait(owner, { like: USER_ROW, waiter: n.two, holder: n.one });
    } finally {
      park.gate.release();
    }
    expect([(await one).body.firstSignIn?.triesLeft, (await two).body.firstSignIn?.triesLeft]).toEqual([2, 1]);
  });
});
