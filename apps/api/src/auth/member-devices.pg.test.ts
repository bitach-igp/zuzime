// T-1745 (REQ-AUTH-007): signing a device out against a refresh and a sign-in on that device, a second removal, and the caller's own sign-out,
// on two real connections as `club_app`. The first side is held behind its own write and the second is seen to wait on it, so the order is
// forced and not timed. PGlite is one connection and cannot show it. Runs only when TEST_PG_URL and TEST_PG_URL_APP name a migrated
// Postgres 16 (CI's `postgres` job).
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { Secret } from '@zuz/domain';
import { fixedClock } from '@zuz/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../audit/service.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import type { Principal } from '../http.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { MemberDevices } from './member-devices.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { TokenService, generateSigningKey, type TokenPair } from './tokens.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};

run('signing a device out under concurrency (T-1745, TST-AUTH-007)', { timeout: 30_000 }, () => {
  let pool: PgDatabase;
  let admin: PgDatabase;
  beforeAll(() => void ((pool = createPgDatabase(appUrl!, { max: 6 })), (admin = createPgDatabase(url!, { max: 2 }))));
  afterAll(async () => {
    await pool.close();
    await admin.close();
  });

  /** The pool, each transaction tagged `name`; `after` runs behind every statement inside it (the barrier). */
  const side = (name: string, after?: (sql: string) => Promise<void>): Database => ({
    query: (t, p) => pool.query(t, p),
    transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
      pool.transaction(async (raw) => {
        await tagTransaction(raw, name);
        return fn({
          query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
            const r = await raw.query<R>(t, p);
            await after?.(t);
            return r;
          },
        });
      }),
  });

  // The statement the first side stops behind: its own write is made and not yet committed.
  const SESSION_ENDED = 'update identity.session set revoked_at';
  const ROTATED = 'update identity.session set current_refresh_hash';
  const SESSION_WRITTEN = 'insert into identity.session ';
  // The statement the second side waits in.
  const USER_SHARE = 'identity.user_account%for share';
  const USER_LOCK = 'identity.user_account%for update';

  /** Two instances of the services, `holder` stopping once behind `marker`, and a member signed in on a phone and a tablet with a push token. */
  async function world(marker: string) {
    const [entered, gate] = [deferred(), deferred()];
    let armed = false;
    const names = roundNames('t1745', 'holder', 'waiter');
    const key = await generateSigningKey();
    const clock = fixedClock();
    const boot = (db: Database) => {
      const identity = new PostgresIdentityRepository(db, pii);
      const tokens = new TokenService(identity, key, { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
      return { tokens, devices: new MemberDevices({ identity, tokens, audit: new AuditService(db) }) };
    };
    const holder = boot(side(names.holder, async (sql) => (armed && sql.includes(marker) ? ((armed = false), entered.release(), gate.p) : undefined)));
    const waiter = boot(side(names.waiter));
    type Services = typeof waiter;
    const repo = new PostgresIdentityRepository(pool, pii);
    const [partyId, at] = [randomUUID(), clock.now().toISOString()];
    await repo.createUser({ partyId, phone: `+97250${randomInt(1_000_000, 9_999_999)}${randomInt(100, 999)}`, status: 'active', roles: ['member'], createdAt: at });
    const signIn = async (deviceId: string, on: Services = waiter) => {
      await repo.upsertDevice({ partyId, deviceId, firstSeenAt: at, lastSeenAt: at, pushToken: `ExponentPushToken[${deviceId}]` });
      return on.tokens.issue({ partyId, deviceId });
    };
    const [phonePair, tabletPair] = [await signIn('phone'), await signIn('tablet')];
    const [phone, tablet] = [await waiter.tokens.verifyAccess(phonePair.accessToken), await waiter.tokens.verifyAccess(tabletPair.accessToken)];
    const removal = (on: Services, deviceId = 'tablet', by: Principal = phone) => () => on.devices.signOut(by, deviceId, clock.now());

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
    /** Neither token of the pair opens anything. */
    const dead = async (...pairs: TokenPair[]) => {
      for (const p of pairs) {
        await expect(waiter.tokens.verifyAccess(p.accessToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
        await expect(waiter.tokens.refresh(p.refreshToken, 'tablet')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      }
    };
    const live = async () => (await repo.listSessions(partyId)).filter((s) => !s.revokedAt).map((s) => s.deviceId).sort();
    const pushed = async () => (await repo.listDevices(partyId)).filter((d) => d.pushToken).map((d) => d.deviceId).sort();
    const audited = async () => (await pool.query<{ payload: { sessions: number } }>(`select payload from audit.entry where action = 'member.device.sign_out' and subject = $1 order by seq`, [partyId])).rows.map((r) => r.payload.sessions);
    return { holder, waiter, phonePair, tabletPair, tablet, signIn, removal, race, dead, live, pushed, audited };
  }

  const done = { status: 'fulfilled' };
  const refused = (code: string) => ({ status: 'rejected', reason: { code } });
  const valueOf = <T,>(r: PromiseSettledResult<T>): T => {
    if (r.status === 'rejected') throw r.reason;
    return r.value;
  };

  it('the removal first, then a refresh on the device: the refresh waits, is refused and gives no pair', async () => {
    const w = await world(SESSION_ENDED);
    const outs = await w.race(w.removal(w.holder), () => w.waiter.tokens.refresh(w.tabletPair.refreshToken, 'tablet'), USER_SHARE);
    expect(outs).toMatchObject([done, refused('UNAUTHENTICATED')]);
    await w.dead(w.tabletPair);
    expect([await w.live(), await w.pushed(), await w.audited()]).toEqual([['phone'], ['phone'], [1]]);
  });

  it('a refresh on the device first, then the removal: the removal waits and ends the new pair', async () => {
    const w = await world(ROTATED);
    const [refresh, out] = await w.race(() => w.holder.tokens.refresh(w.tabletPair.refreshToken, 'tablet'), w.removal(w.waiter), USER_LOCK);
    expect(out).toMatchObject(done);
    await w.dead(valueOf(refresh), w.tabletPair);
    expect(await w.live()).toEqual(['phone']);
  });

  it('a sign-in on the device first, then the removal: the removal waits and ends that session too', async () => {
    const w = await world(SESSION_WRITTEN);
    const [signIn, out] = await w.race(() => w.signIn('tablet', w.holder), w.removal(w.waiter), USER_LOCK);
    expect(out).toMatchObject(done);
    await w.dead(valueOf(signIn), w.tabletPair);
    expect([await w.live(), await w.pushed(), await w.audited()]).toEqual([['phone'], ['phone'], [2]]);
  });

  it('the removal first, then a sign-in on the device: the session begins after it and stays, the ones before it have ended', async () => {
    const w = await world(SESSION_ENDED);
    const [out, signIn] = await w.race(w.removal(w.holder), () => w.waiter.tokens.issue({ partyId: w.tablet.partyId, deviceId: 'tablet' }), USER_SHARE);
    expect(out).toMatchObject(done);
    await w.dead(w.tabletPair);
    await expect(w.waiter.tokens.verifyAccess(valueOf(signIn).accessToken)).resolves.toMatchObject({ deviceId: 'tablet' });
    expect([await w.live(), await w.pushed(), await w.audited()]).toEqual([['phone', 'tablet'], ['phone'], [1]]);
  });

  it('two devices that sign each other out: the second waits, answers 401 and the first stays', async () => {
    const w = await world(SESSION_ENDED);
    const outs = await w.race(w.removal(w.holder), w.removal(w.waiter, 'phone', w.tablet), USER_LOCK);
    expect(outs).toMatchObject([done, refused('UNAUTHENTICATED')]);
    expect([await w.live(), await w.pushed(), await w.audited()]).toEqual([['phone'], ['phone'], [1]]);
  });

  it('two removals of one device: the second waits and finds none; one audit row', async () => {
    const w = await world(SESSION_ENDED);
    expect(await w.race(w.removal(w.holder), w.removal(w.waiter), USER_LOCK)).toMatchObject([done, refused('NOT_FOUND')]);
    expect(await w.audited()).toEqual([1]);
  });

  it("the caller's own sign-out first, then the removal: it waits, answers 401 and changes nothing", async () => {
    const w = await world(SESSION_ENDED);
    const outs = await w.race(() => w.holder.tokens.signOut(w.phonePair.refreshToken), w.removal(w.waiter), USER_LOCK);
    expect(outs).toMatchObject([done, refused('UNAUTHENTICATED')]);
    expect([await w.live(), await w.pushed(), await w.audited()]).toEqual([['tablet'], ['tablet'], []]);
  });
});
