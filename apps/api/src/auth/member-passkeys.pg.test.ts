// T-1744 (REQ-AUTH-006, REQ-AUTH-002): the removal of a passkey against a second removal, a sign-in, a step-up, a new passkey, a sign-out, a
// recovery and a closure, on two real connections as `club_app`. The first side is held behind its own write and the second is seen to wait on
// it, so the order is forced and not timed. PGlite is one connection and cannot show it. Runs only when TEST_PG_URL and TEST_PG_URL_APP name a
// migrated Postgres 16 (CI's `postgres` job).
// T-2009 adds, on the same two sides, a step-up and a push token against whatever ends the session or the passkey they rest on, in both orders.
// T-2008 adds the event of a removal, and a recovery beside another member's push token on the same install.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { Secret } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice, fixedClock, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { credentialIdHint } from '../admin/staff-passkeys.ts';
import { createApp, type App } from '../app.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import type { Principal } from '../http.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { makeRequest } from '../test-http.ts';
import { PG_WAIT_MS, roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { requirePasskey } from './passkeys.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { pushTokenHandlers } from './push-token.ts';
import { generateSigningKey } from './tokens.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};

run('removing a passkey under concurrency (T-1744, TST-AUTH-006)', { timeout: 30_000 }, () => {
  let pool: PgDatabase;
  let admin: PgDatabase;
  beforeAll(() => void ((pool = createPgDatabase(appUrl!, { max: 6 })), (admin = createPgDatabase(url!, { max: 2 }))));
  afterAll(async () => {
    await pool.close();
    await admin.close();
  });

  /** The pool, each transaction (a single statement is one too) tagged `name`; `after` runs behind every statement of a transaction (the barrier). */
  const side = (name: string, after?: (sql: string) => Promise<void>): Database => {
    const transaction = <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
      pool.transaction(async (raw) => {
        await tagTransaction(raw, name);
        return fn({
          query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
            const r = await raw.query<R>(t, p);
            await after?.(t);
            return r;
          },
        });
      });
    return { query: (t, p) => transaction((tx) => tx.query(t, p)), transaction };
  };

  // The statement the first side stops behind: its own write is made and not yet committed.
  const PASSKEY_REMOVED = 'delete from identity.passkey where credential_id';
  const PASSKEY_WRITTEN = 'insert into identity.passkey ';
  const SESSION_WRITTEN = 'insert into identity.session ';
  const SESSION_ENDED = 'update identity.session set revoked_at';
  const HOLD_SET = 'insert into identity.restriction';
  const CLOSED = "update identity.user_account set status = 'closed'";
  const STEP_UP_WRITTEN = 'insert into identity.step_up_token';
  const STEP_UPS_SWEPT = 'delete from identity.step_up_token where session_id in';
  const PUSH_WRITTEN = 'update identity.device set push_token_sealed';
  const PUSH_CLEARED = 'update identity.device set push_token_sealed = null where party_id';
  const PUSH_MOVED = 'update identity.device set push_token_sealed = null where device_id';
  // The statement the second side waits in.
  const USER_SHARE = 'identity.user_account%for share';
  const USER_LOCK = 'identity.user_account%for update';
  const COUNTER = 'update identity.passkey set counter';
  const PASSKEY_LOCK = 'identity.passkey where party_id%for update';
  const PUSH_LOCK = 'select push_token_sealed from identity.device%for update';
  /** A registration's first statement on the device: every member's row for the install id, locked before any write (T-2151). */
  const INSTALL_LOCK = 'select party_id from identity.device where device_id%for update';

  /** Two instances of the app, `holder` stopping once behind `marker`, and a member with a phone (this session) and a tablet, each with a passkey. */
  async function world(marker: string) {
    const [entered, gate] = [deferred(), deferred()];
    let armed = false;
    const names = roundNames('t1744', 'holder', 'waiter');
    const clock = fixedClock();
    const host = new SimulatorHost(clock as AdvanceableClock);
    freshSimulatorIds([host]);
    const signingKey = await generateSigningKey();
    const boot = (db: Database): App => createApp({ db, registry: host.registry, market: 'US', signingKey, issuer: 'https://api.zuz.example', clock: () => clock.now(), pii, identity: new PostgresIdentityRepository(db, pii) });
    const holder = boot(side(names.holder, async (sql) => (armed && sql.includes(marker) ? ((armed = false), entered.release(), gate.p) : undefined))).services;
    const waiter = boot(side(names.waiter)).services;
    type Services = typeof waiter;

    const phoneNumber = `+97250${randomInt(1_000_000, 9_999_999)}${randomInt(100, 999)}`;
    const otpSession = async (purpose: 'register' | 'recovery') => {
      const { otpId } = await waiter.otp.start({ phone: phoneNumber, locale: 'en' });
      return (await waiter.otp.verify({ otpId, code: SIM_OTP_CODE, purpose })).otpSessionToken!;
    };
    const [phoneKey, tabletKey] = [new SimPasskeyDevice(), new SimPasskeyDevice()];
    const signUp = { otpSessionToken: await otpSession('register'), deviceId: 'phone', deviceName: 'Phone' };
    const signedUp = await waiter.passkeys.register({ ...signUp, response: await phoneKey.register((await waiter.passkeys.register(signUp)).options!) });
    const phone = await waiter.tokens.verifyAccess(signedUp.tokens!.accessToken);
    const { partyId } = phone;
    /** The last step of adding `key` on `deviceId`. */
    const adding = async (on: Services, key: SimPasskeyDevice, deviceId: string) => {
      const input = { principal: phone, deviceId, deviceName: deviceId };
      const response = await key.register((await on.passkeys.register(input)).options!);
      return () => on.passkeys.register({ ...input, response });
    };
    await (await adding(waiter, tabletKey, 'tablet'))();
    const session = (on: Services, key: SimPasskeyDevice, deviceId: string) => on.tokens.issue({ partyId, deviceId }, (tx) => requirePasskey(tx, key.credentialId, partyId));
    const tabletPair = await session(waiter, tabletKey, 'tablet');
    const tablet = await waiter.tokens.verifyAccess(tabletPair.accessToken);

    const removal = (on: Services, key: SimPasskeyDevice, by: Principal = phone) => () => on.memberPasskeys.remove(by, credentialIdHint(key.credentialId), clock.now());
    const signIn = async (on: Services, key: SimPasskeyDevice, deviceId: string) => {
      const response = await key.authenticate((await on.passkeys.authenticate({ deviceId })).options!);
      return () => on.passkeys.authenticate({ deviceId, response });
    };
    const stepUp = async (on: Services, key: SimPasskeyDevice, by: Principal = phone) => {
      const response = await key.authenticate((await on.stepUp.start(by)).options);
      return () => on.stepUp.complete(by, response);
    };
    const recovery = async (on: Services) => {
      const key = new SimPasskeyDevice();
      const input = { otpSessionToken: await otpSession('recovery'), deviceId: 'phone-new', deviceName: 'new' };
      const response = await key.register((await on.recovery.recover(input)).options!);
      return { key, run: () => on.recovery.recover({ ...input, response }) };
    };

    /** Registers a push token for the tablet, or for the device of `by`, on a request that was authenticated before; a problem answer is thrown as its body. */
    const push = (on: Services, by: Principal = tablet) => async () => {
      const r = await pushTokenHandlers(on.identity)['registerPushToken']!(makeRequest({ method: 'POST', path: '/me/push-token', principal: by, body: { pushToken: 'ExponentPushToken[t2009]' }, now: clock.now() }));
      if (r.status !== 204) throw r.body;
    };
    const pushToken = async () => (await waiter.identity.listDevices(partyId)).find((d) => d.deviceId === 'tablet')?.pushToken;
    const counterOf = async (key: SimPasskeyDevice) => (await waiter.identity.findPasskey(key.credentialId))?.counter;

    /** Starts `x` on the holding side and, while it is behind the marker and uncommitted, runs `y` to its end: `y` waits for nothing `x` holds. */
    async function during(x: () => Promise<unknown>, y: () => Promise<unknown>): Promise<void> {
      armed = true;
      const a = x();
      a.catch(() => undefined);
      let late: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([entered.p, a.then(() => Promise.reject(new Error('the marker was not reached')))]);
        await Promise.race([y(), new Promise<never>((_, no) => (late = setTimeout(() => no(new Error('the second waited for the first')), PG_WAIT_MS)))]);
      } finally {
        clearTimeout(late);
        gate.release();
      }
      await a;
    }

    /** Starts `x`, waits until it is behind the marker, starts `y`, waits until it queues behind `x` in `like`; then both run out. */
    async function race<X, Y>(x: () => Promise<X>, y: () => Promise<Y>, like: string): Promise<[PromiseSettledResult<X>, PromiseSettledResult<Y>]> {
      armed = true;
      const a = x();
      a.catch(() => undefined);
      let b: Promise<Y> | undefined;
      try {
        await Promise.race([entered.p, a]);
        b = y();
        b.catch(() => undefined);
        await waitForLockWait(admin, { like: `%${like}%`, waiter: names.waiter, holder: names.holder });
      } finally {
        gate.release();
      }
      return Promise.allSettled([a, b!]);
    }

    const keys = async () => (await waiter.identity.listPasskeys(partyId)).map((p) => p.credentialId).sort();
    /** The live sessions, by device. */
    const live = async () => (await waiter.identity.listSessions(partyId)).filter((s) => !s.revokedAt).map((s) => s.deviceId).sort();
    const audited = async () => (await pool.query<{ payload: unknown }>(`select payload from audit.entry where action = 'member.passkey.remove' and subject = $1 order by seq`, [partyId])).rows.map((r) => r.payload);
    /** The devices the member's removal events name. */
    const events = async () => (await waiter.authEvents.list(partyId)).filter((e) => e.type === 'passkey_removed').map((e) => e.deviceId);
    /** The push tokens the notice of a recovery went to. */
    const recoveryTold = () => host.simulators.notify.sent.filter((n) => n.template === 'security.account_recovered').map((n) => n.to);
    const row = (key: SimPasskeyDevice) => ({ credentialIdHint: credentialIdHint(key.credentialId) });
    return { holder, waiter, clock, partyId, phone, tablet, tabletPair, phoneKey, tabletKey, adding, session, removal, signIn, stepUp, recovery, push, pushToken, counterOf, race, during, keys, live, audited, events, recoveryTold, row };
  }

  const done = { status: 'fulfilled' };
  const refused = (code: string) => ({ status: 'rejected', reason: { code } });

  it('two removals of two passkeys: the second waits, counts one and is refused; one passkey and one audit row', async () => {
    const w = await world(PASSKEY_REMOVED);
    const outs = await w.race(w.removal(w.holder, w.tabletKey), w.removal(w.waiter, w.phoneKey), USER_LOCK);
    expect(outs).toMatchObject([done, { status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT', message: 'Add another passkey before removing this one' } }]);
    expect(await w.keys()).toEqual([w.phoneKey.credentialId]);
    expect(await w.audited()).toEqual([w.row(w.tabletKey)]);
  });

  it('two devices that remove each other: the second waits, and its session has ended', async () => {
    const w = await world(PASSKEY_REMOVED);
    const outs = await w.race(w.removal(w.holder, w.tabletKey), w.removal(w.waiter, w.phoneKey, w.tablet), USER_LOCK);
    expect(outs).toMatchObject([done, refused('UNAUTHENTICATED')]);
    expect([await w.keys(), await w.live()]).toEqual([[w.phoneKey.credentialId], ['phone']]);
  });

  it('two removals of one passkey at once write one event and one audit row: the second waits and finds none', async () => {
    const w = await world(PASSKEY_REMOVED);
    const outs = await w.race(w.removal(w.holder, w.tabletKey), w.removal(w.waiter, w.tabletKey), USER_LOCK);
    expect(outs).toMatchObject([done, refused('NOT_FOUND')]);
    expect([await w.audited(), await w.events()]).toEqual([[w.row(w.tabletKey)], ['phone']]);
  });

  it('a removal first, then a sign-in and a step-up on challenges given before: each waits, the one on the passkey and the other on the account, and answers 401', async () => {
    for (const what of ['sign-in', 'step-up'] as const) {
      const w = await world(PASSKEY_REMOVED);
      const second = what === 'sign-in' ? await w.signIn(w.waiter, w.tabletKey, 'elsewhere') : await w.stepUp(w.waiter, w.tabletKey);
      expect(await w.race(w.removal(w.holder, w.tabletKey), second as () => Promise<unknown>, what === 'sign-in' ? COUNTER : USER_SHARE), what).toMatchObject([done, refused('UNAUTHENTICATED')]);
      expect(await w.live()).toEqual(['phone']);
      expect(await w.waiter.identity.findStepUp(w.phone.sessionId)).toBeUndefined();
    }
  });

  it('a use of a passkey first, then its removal: the removal waits for the row before it counts, and removes it', async () => {
    const w = await world(COUNTER);
    const use = () => w.holder.identity.withTransaction((tx) => tx.updatePasskeyCounter(w.tabletKey.credentialId, 99, w.clock.now().toISOString()));
    expect(await w.race(use, w.removal(w.waiter, w.tabletKey), PASSKEY_LOCK)).toMatchObject([{ status: 'fulfilled', value: true }, done]);
    expect(await w.keys()).toEqual([w.phoneKey.credentialId]);
  });

  it('a removal first, then the session of a sign-in whose passkey was already verified: it waits and answers 401; no session', async () => {
    const w = await world(PASSKEY_REMOVED);
    const outs = await w.race(w.removal(w.holder, w.tabletKey), () => w.session(w.waiter, w.tabletKey, 'elsewhere'), USER_SHARE);
    expect(outs).toMatchObject([done, refused('UNAUTHENTICATED')]);
    expect(await w.live()).toEqual(['phone']);
  });

  it('a session on the device first, then the removal: the removal waits for it and ends it', async () => {
    const w = await world(SESSION_WRITTEN);
    const outs = await w.race(() => w.session(w.holder, w.tabletKey, 'tablet'), w.removal(w.waiter, w.tabletKey), USER_LOCK);
    expect(outs).toMatchObject([done, done]);
    expect(await w.live()).toEqual(['phone']);
  });

  it('a new passkey first, then the removal of what was the last one: the removal waits, counts both and leaves the new one', async () => {
    const w = await world(PASSKEY_WRITTEN);
    await w.removal(w.waiter, w.tabletKey)();
    const laptopKey = new SimPasskeyDevice();
    const outs = await w.race(await w.adding(w.holder, laptopKey, 'laptop'), w.removal(w.waiter, w.phoneKey), USER_LOCK);
    expect(outs).toMatchObject([done, done]);
    expect(await w.keys()).toEqual([laptopKey.credentialId]);
  });

  it("the caller's sign-out first, then the removal: it waits, answers 401, removes nothing and writes no event", async () => {
    const w = await world(SESSION_ENDED);
    const pair = await w.session(w.waiter, w.phoneKey, 'phone');
    const by = await w.waiter.tokens.verifyAccess(pair.accessToken);
    const outs = await w.race(() => w.holder.tokens.signOut(pair.refreshToken), w.removal(w.waiter, w.tabletKey, by), USER_LOCK);
    expect(outs).toMatchObject([done, refused('UNAUTHENTICATED')]);
    expect([await w.keys(), await w.live(), await w.audited(), await w.events()]).toEqual([[w.phoneKey.credentialId, w.tabletKey.credentialId].sort(), ['tablet'], [], []]);
  });

  it("a removal first, then the sign-out of the removed passkey's device: it waits, answers, and the caller's session stays", async () => {
    const w = await world(PASSKEY_REMOVED);
    const pair = await w.session(w.waiter, w.tabletKey, 'tablet');
    expect(await w.race(w.removal(w.holder, w.tabletKey), () => w.waiter.tokens.signOut(pair.refreshToken), USER_LOCK)).toMatchObject([done, done]);
    expect(await w.live()).toEqual(['phone']);
  });

  it("a recovery first, then the removal: it waits, answers 401, leaves the recovery's passkey and writes no event", async () => {
    const w = await world(HOLD_SET);
    const r = await w.recovery(w.holder);
    expect(await w.race(r.run, w.removal(w.waiter, w.tabletKey), USER_LOCK)).toMatchObject([done, refused('UNAUTHENTICATED')]);
    expect([await w.keys(), await w.live(), await w.audited(), await w.events()]).toEqual([[r.key.credentialId], ['phone-new'], [], []]);
  });

  it('a removal first, then a recovery: it waits and leaves its own passkey and session alone', async () => {
    const w = await world(PASSKEY_REMOVED);
    const r = await w.recovery(w.waiter);
    expect(await w.race(w.removal(w.holder, w.tabletKey), r.run, USER_LOCK)).toMatchObject([done, done]);
    expect([await w.keys(), await w.live()]).toEqual([[r.key.credentialId], ['phone-new']]);
  });

  it('a closure and a removal, in both orders: the second waits; a removal behind a closure is 401, removes nothing and writes no event', async () => {
    const a = await world(CLOSED);
    expect(await a.race(() => a.holder.closure.close(a.partyId, a.clock.now()), a.removal(a.waiter, a.tabletKey), USER_LOCK)).toMatchObject([done, refused('UNAUTHENTICATED')]);
    expect([await a.audited(), await a.events()]).toEqual([[], []]);
    const b = await world(PASSKEY_REMOVED);
    expect(await b.race(b.removal(b.holder, b.tabletKey), () => b.waiter.closure.close(b.partyId, b.clock.now()), USER_LOCK)).toMatchObject([done, { status: 'fulfilled', value: { state: 'closed' } }]);
    expect([await b.audited(), await b.events()]).toEqual([[b.row(b.tabletKey)], ['phone']]);
  });

  describe('a step-up and a push token with the account as it is (T-2009)', () => {
    it("a step-up first, then the removal of its passkey: the removal waits and ends the other session's step-up", async () => {
      const w = await world(STEP_UP_WRITTEN);
      expect(await w.race(await w.stepUp(w.holder, w.tabletKey, w.tablet), w.removal(w.waiter, w.tabletKey), USER_LOCK)).toMatchObject([done, done]);
      expect(await w.waiter.identity.findStepUp(w.tablet.sessionId)).toBeUndefined();
      expect([await w.keys(), await w.live()]).toEqual([[w.phoneKey.credentialId], ['phone']]);
    });

    it('a recovery or a closure first, then a step-up: it waits, answers 401 and writes neither a token nor the counter', async () => {
      const a = await world(HOLD_SET);
      const r = await a.recovery(a.holder);
      expect(await a.race(r.run, await a.stepUp(a.waiter, a.phoneKey), USER_SHARE)).toMatchObject([done, refused('UNAUTHENTICATED')]);
      expect(await a.waiter.identity.findStepUp(a.phone.sessionId)).toBeUndefined();
      const b = await world(CLOSED);
      expect(await b.race(() => b.holder.closure.close(b.partyId, b.clock.now()), await b.stepUp(b.waiter, b.phoneKey), USER_SHARE)).toMatchObject([done, refused('UNAUTHENTICATED')]);
      expect(await b.waiter.identity.findStepUp(b.phone.sessionId)).toBeUndefined();
      expect(await b.counterOf(b.phoneKey)).toBe(0);
    });

    it('a step-up first, then a recovery or a closure: the second waits for it, and ends the session it belongs to or the account', async () => {
      const a = await world(STEP_UP_WRITTEN);
      const r = await a.recovery(a.waiter);
      expect(await a.race(await a.stepUp(a.holder, a.phoneKey), r.run, USER_LOCK)).toMatchObject([done, done]);
      expect([await a.keys(), await a.live()]).toEqual([[r.key.credentialId], ['phone-new']]);
      const b = await world(STEP_UP_WRITTEN);
      expect(await b.race(await b.stepUp(b.holder, b.phoneKey), () => b.waiter.closure.close(b.partyId, b.clock.now()), USER_LOCK)).toMatchObject([done, { status: 'fulfilled', value: { state: 'closed' } }]);
    });

    it("a step-up passes over the expired rows another member's step-up is dropping, and waits for none of them", async () => {
      const [a, b] = [await world(STEP_UPS_SWEPT), await world(COUNTER)];
      const old = { sessionId: `old-${randomUUID()}`, tokenHash: 'h', expiresAt: new Date(a.clock.now().getTime() - 1).toISOString() };
      await pool.query('insert into identity.step_up_token (session_id, token_hash, expires_at) values ($1, $2, $3)', [old.sessionId, old.tokenHash, old.expiresAt]);
      await a.during(await a.stepUp(a.holder, a.phoneKey), await b.stepUp(b.waiter, b.phoneKey));
      expect(await a.waiter.identity.findStepUp(old.sessionId)).toBeUndefined();
      for (const w of [a, b]) expect(await w.waiter.identity.findStepUp(w.phone.sessionId)).toBeDefined();
    });

    it('a step-up that has written its own row holds no other member\'s, so one who had an expired step-up steps up beside it', async () => {
      const [a, b] = [await world(STEP_UP_WRITTEN), await world(COUNTER)];
      await pool.query('insert into identity.step_up_token (session_id, token_hash, expires_at) values ($1, $2, $3)', [b.phone.sessionId, 'h', new Date(a.clock.now().getTime() - 1).toISOString()]);
      await a.during(await a.stepUp(a.holder, a.phoneKey), await b.stepUp(b.waiter, b.phoneKey));
      for (const w of [a, b]) expect(await w.waiter.identity.findStepUp(w.phone.sessionId)).toMatchObject({ expiresAt: new Date(w.clock.now().getTime() + 300_000).toISOString() });
    });

    it('a sign-out, a removal or a recovery first, then a push token: it waits, answers 401 and writes none', async () => {
      for (const [what, marker] of [['sign-out', SESSION_ENDED], ['removal', PASSKEY_REMOVED], ['recovery', HOLD_SET]] as const) {
        const w = await world(marker);
        const r = await w.recovery(w.holder);
        const first = { 'sign-out': () => w.holder.tokens.signOut(w.tabletPair.refreshToken), removal: w.removal(w.holder, w.tabletKey), recovery: r.run }[what] as () => Promise<unknown>;
        expect(await w.race(first, w.push(w.waiter), USER_SHARE), what).toMatchObject([done, refused('UNAUTHENTICATED')]);
        expect(await w.pushToken(), what).toBeUndefined();
      }
    });

    it('a push token first, then a sign-out, a removal or a recovery: the second waits and clears it', async () => {
      for (const what of ['sign-out', 'removal', 'recovery'] as const) {
        const w = await world(PUSH_WRITTEN);
        const r = await w.recovery(w.waiter);
        const second = { 'sign-out': () => w.waiter.tokens.signOut(w.tabletPair.refreshToken), removal: w.removal(w.waiter, w.tabletKey), recovery: r.run }[what] as () => Promise<unknown>;
        expect(await w.race(w.push(w.holder), second, USER_LOCK), what).toMatchObject([done, done]);
        expect(await w.live(), what).toEqual([what === 'recovery' ? 'phone-new' : 'phone']);
        expect(await w.pushToken(), what).toBeUndefined();
      }
    });

    it("a recovery beside another member who registers a push token on the same install, in both orders: both end, the other member's token stays, and only a token the recovery cleared is told (T-2008)", async () => {
      for (const [first, marker, waits] of [['recovery', PUSH_CLEARED, INSTALL_LOCK], ['registration', PUSH_MOVED, PUSH_LOCK]] as const) {
        const [w, theirs] = [await world(marker), await world(marker)];
        const deviceId = `shared-${randomUUID()}`;
        const at = w.clock.now().toISOString();
        const there = await theirs.waiter.tokens.verifyAccess((await theirs.session(theirs.waiter, theirs.tabletKey, deviceId)).accessToken);
        await w.waiter.identity.upsertDevice({ partyId: theirs.partyId, deviceId, firstSeenAt: at, lastSeenAt: at });
        await w.waiter.identity.upsertDevice({ partyId: w.partyId, deviceId, firstSeenAt: at, lastSeenAt: at, pushToken: 'ExponentPushToken[t2008]' });
        const held = first === 'recovery' ? w.holder : w.waiter;
        const r = await w.recovery(held);
        const registration = w.push(first === 'recovery' ? w.waiter : w.holder, there);
        const outs = first === 'recovery' ? await w.race<unknown, unknown>(r.run, registration, waits) : await w.race<unknown, unknown>(registration, r.run, waits);
        expect(outs, first).toMatchObject([done, done]);
        const on = async (partyId: string) => (await w.waiter.identity.listDevices(partyId)).find((d) => d.deviceId === deviceId)?.pushToken;
        expect([await on(w.partyId), await on(theirs.partyId)], first).toEqual([undefined, 'ExponentPushToken[t2009]']);
        expect(w.recoveryTold(), first).toEqual(first === 'recovery' ? ['ExponentPushToken[t2008]'] : []);
        expect(await w.live(), first).toEqual(['phone-new']);
      }
    });

    it('a passkey that goes to another account: a session waits for the change and is refused; a session before it is ended by the removal', async () => {
      const other = randomUUID();
      const a = await world(PASSKEY_WRITTEN);
      const row = (await a.waiter.identity.findPasskey(a.tabletKey.credentialId))!;
      const moves = () =>
        a.holder.identity.withTransaction(async (tx) => {
          await tx.removePasskey(a.partyId, credentialIdHint(row.credentialId));
          await tx.addPasskey({ ...row, partyId: other });
        });
      expect(await a.race(moves, () => a.session(a.waiter, a.tabletKey, 'elsewhere'), USER_SHARE)).toMatchObject([done, refused('UNAUTHENTICATED')]);
      expect((await a.waiter.identity.findPasskey(row.credentialId))?.partyId).toBe(other);
      expect(await a.live()).toEqual(['phone', 'tablet']);

      const b = await world(SESSION_WRITTEN);
      const key = (await b.waiter.identity.findPasskey(b.tabletKey.credentialId))!;
      expect(await b.race(() => b.session(b.holder, b.tabletKey, 'tablet'), b.removal(b.waiter, b.tabletKey), USER_LOCK)).toMatchObject([done, done]);
      await b.waiter.identity.addPasskey({ ...key, partyId: other });
      expect(await b.live()).toEqual(['phone']);
      await expect(b.session(b.waiter, b.tabletKey, 'tablet')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    });
  });
});
