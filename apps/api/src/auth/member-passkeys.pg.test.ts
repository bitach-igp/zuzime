// T-1744 (REQ-AUTH-006, REQ-AUTH-002): the removal of a passkey against a second removal, a sign-in, a step-up, a new passkey, a sign-out, a
// recovery and a closure, on two real connections as `club_app`. The first side is held behind its own write and the second is seen to wait on
// it, so the order is forced and not timed. PGlite is one connection and cannot show it. Runs only when TEST_PG_URL and TEST_PG_URL_APP name a
// migrated Postgres 16 (CI's `postgres` job).
import { randomBytes, randomInt } from 'node:crypto';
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
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { requirePasskey } from './passkeys.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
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
  // The statement the second side waits in.
  const USER_SHARE = 'identity.user_account%for share';
  const USER_LOCK = 'identity.user_account%for update';
  const COUNTER = 'update identity.passkey set counter';
  const PASSKEY_LOCK = 'identity.passkey where party_id%for update';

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
    const session = (on: Services, key: SimPasskeyDevice, deviceId: string) => on.tokens.issue({ partyId, deviceId }, (tx) => requirePasskey(tx, key.credentialId));
    const tablet = await waiter.tokens.verifyAccess((await session(waiter, tabletKey, 'tablet')).accessToken);

    const removal = (on: Services, key: SimPasskeyDevice, by: Principal = phone) => () => on.memberPasskeys.remove(by, credentialIdHint(key.credentialId), clock.now());
    const signIn = async (on: Services, key: SimPasskeyDevice, deviceId: string) => {
      const response = await key.authenticate((await on.passkeys.authenticate({ deviceId })).options!);
      return () => on.passkeys.authenticate({ deviceId, response });
    };
    const stepUp = async (on: Services, key: SimPasskeyDevice) => {
      const response = await key.authenticate((await on.stepUp.start(phone)).options);
      return () => on.stepUp.complete(phone, response);
    };
    const recovery = async (on: Services) => {
      const key = new SimPasskeyDevice();
      const input = { otpSessionToken: await otpSession('recovery'), deviceId: 'phone-new', deviceName: 'new' };
      const response = await key.register((await on.recovery.recover(input)).options!);
      return { key, run: () => on.recovery.recover({ ...input, response }) };
    };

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
    const row = (key: SimPasskeyDevice) => ({ credentialIdHint: credentialIdHint(key.credentialId) });
    return { holder, waiter, clock, partyId, phone, tablet, phoneKey, tabletKey, adding, session, removal, signIn, stepUp, recovery, race, keys, live, audited, row };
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

  it('two removals of one passkey: the second waits and finds none', async () => {
    const w = await world(PASSKEY_REMOVED);
    const outs = await w.race(w.removal(w.holder, w.tabletKey), w.removal(w.waiter, w.tabletKey), USER_LOCK);
    expect(outs).toMatchObject([done, refused('NOT_FOUND')]);
    expect(await w.audited()).toHaveLength(1);
  });

  it('a removal first, then a sign-in and a step-up on challenges given before: each waits on the passkey and answers 401', async () => {
    for (const what of ['sign-in', 'step-up'] as const) {
      const w = await world(PASSKEY_REMOVED);
      const second = what === 'sign-in' ? await w.signIn(w.waiter, w.tabletKey, 'elsewhere') : await w.stepUp(w.waiter, w.tabletKey);
      expect(await w.race(w.removal(w.holder, w.tabletKey), second as () => Promise<unknown>, COUNTER), what).toMatchObject([done, refused('UNAUTHENTICATED')]);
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

  it("the caller's sign-out first, then the removal: it waits, answers 401 and removes nothing", async () => {
    const w = await world(SESSION_ENDED);
    const pair = await w.session(w.waiter, w.phoneKey, 'phone');
    const by = await w.waiter.tokens.verifyAccess(pair.accessToken);
    const outs = await w.race(() => w.holder.tokens.signOut(pair.refreshToken), w.removal(w.waiter, w.tabletKey, by), USER_LOCK);
    expect(outs).toMatchObject([done, refused('UNAUTHENTICATED')]);
    expect([await w.keys(), await w.live(), await w.audited()]).toEqual([[w.phoneKey.credentialId, w.tabletKey.credentialId].sort(), ['tablet'], []]);
  });

  it("a removal first, then the sign-out of the removed passkey's device: it waits, answers, and the caller's session stays", async () => {
    const w = await world(PASSKEY_REMOVED);
    const pair = await w.session(w.waiter, w.tabletKey, 'tablet');
    expect(await w.race(w.removal(w.holder, w.tabletKey), () => w.waiter.tokens.signOut(pair.refreshToken), USER_LOCK)).toMatchObject([done, done]);
    expect(await w.live()).toEqual(['phone']);
  });

  it("a recovery first, then the removal: it waits, answers 401 and leaves the recovery's passkey", async () => {
    const w = await world(HOLD_SET);
    const r = await w.recovery(w.holder);
    expect(await w.race(r.run, w.removal(w.waiter, w.tabletKey), USER_LOCK)).toMatchObject([done, refused('UNAUTHENTICATED')]);
    expect([await w.keys(), await w.live(), await w.audited()]).toEqual([[r.key.credentialId], ['phone-new'], []]);
  });

  it('a removal first, then a recovery: it waits and leaves its own passkey and session alone', async () => {
    const w = await world(PASSKEY_REMOVED);
    const r = await w.recovery(w.waiter);
    expect(await w.race(w.removal(w.holder, w.tabletKey), r.run, USER_LOCK)).toMatchObject([done, done]);
    expect([await w.keys(), await w.live()]).toEqual([[r.key.credentialId], ['phone-new']]);
  });

  it('a closure and a removal, in both orders: the second waits; a removal behind a closure is 401 and removes nothing', async () => {
    const a = await world(CLOSED);
    expect(await a.race(() => a.holder.closure.close(a.partyId, a.clock.now()), a.removal(a.waiter, a.tabletKey), USER_LOCK)).toMatchObject([done, refused('UNAUTHENTICATED')]);
    expect(await a.audited()).toEqual([]);
    const b = await world(PASSKEY_REMOVED);
    expect(await b.race(b.removal(b.holder, b.tabletKey), () => b.waiter.closure.close(b.partyId, b.clock.now()), USER_LOCK)).toMatchObject([done, { status: 'fulfilled', value: { state: 'closed' } }]);
    expect(await b.audited()).toEqual([b.row(b.tabletKey)]);
  });
});
