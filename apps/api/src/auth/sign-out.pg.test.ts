// T-1742 (REQ-AUTH-007): a sign-out against a refresh of the same family, a sign-in on the same device and a second sign-out, on two real
// connections as `club_app`. The first side is held behind its own write and the second is seen to wait on it, so the order is forced and
// not timed. PGlite is one connection and cannot show it. Runs only when TEST_PG_URL and TEST_PG_URL_APP name a migrated Postgres 16
// (CI's `postgres` job).
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { Secret } from '@zuz/domain';
import { fixedClock } from '@zuz/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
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

run('sign-out under concurrency (T-1742, TST-AUTH-007)', { timeout: 30_000 }, () => {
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

  /** Two instances of the token service, `holder` stopping once behind `marker`, and a member signed in on one device. */
  async function world(marker: string) {
    const [entered, gate] = [deferred(), deferred()];
    let armed = false;
    const names = roundNames('t1742', 'holder', 'waiter');
    const key = await generateSigningKey();
    const clock = fixedClock();
    const boot = (db: Database) => new TokenService(new PostgresIdentityRepository(db, pii), key, { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
    const holder = boot(side(names.holder, async (sql) => (armed && sql.includes(marker) ? ((armed = false), entered.release(), gate.p) : undefined)));
    const waiter = boot(side(names.waiter));
    const repo = new PostgresIdentityRepository(pool, pii);
    const [partyId, deviceId] = [randomUUID(), 'phone-1'];
    await repo.createUser({ partyId, phone: `+97250${randomInt(1_000_000, 9_999_999)}${randomInt(100, 999)}`, status: 'active', roles: ['member'], createdAt: clock.now().toISOString() });
    const signIn = (on = waiter) => on.issue({ partyId, deviceId });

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
        await expect(waiter.verifyAccess(p.accessToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
        await expect(waiter.refresh(p.refreshToken, deviceId)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      }
    };
    const reasons = async () => (await repo.listSessions(partyId)).map((s) => s.revokedReason ?? 'live');
    return { holder, waiter, deviceId, signIn, race, dead, reasons };
  }

  const refused = { status: 'rejected', reason: { code: 'UNAUTHENTICATED' } };
  const done = { status: 'fulfilled' };
  const valueOf = <T,>(r: PromiseSettledResult<T>): T => {
    if (r.status === 'rejected') throw r.reason;
    return r.value;
  };

  it('the sign-out first: the refresh waits, is refused and gives no pair', async () => {
    const w = await world(SESSION_ENDED);
    const pair = await w.signIn();
    const [out, refresh] = await w.race(() => w.holder.signOut(pair.refreshToken), () => w.waiter.refresh(pair.refreshToken, w.deviceId), USER_SHARE);
    expect(out).toMatchObject(done);
    expect(refresh).toMatchObject(refused);
    await w.dead(pair);
    expect(await w.reasons()).toEqual(['signed_out']);
  });

  it('the refresh first: the sign-out, with the token just rotated out, waits and ends the new pair', async () => {
    const w = await world(ROTATED);
    const pair = await w.signIn();
    const [refresh, out] = await w.race(() => w.holder.refresh(pair.refreshToken, w.deviceId), () => w.waiter.signOut(pair.refreshToken), USER_LOCK);
    expect(out).toMatchObject(done);
    await w.dead(valueOf(refresh), pair);
    expect(await w.reasons()).toEqual(['signed_out']);
  });

  it('a sign-in on the device first: the sign-out waits and ends that session too', async () => {
    const w = await world(SESSION_WRITTEN);
    const pair = await w.signIn();
    const [signIn, out] = await w.race(() => w.signIn(w.holder), () => w.waiter.signOut(pair.refreshToken), USER_LOCK);
    expect(out).toMatchObject(done);
    await w.dead(valueOf(signIn), pair);
    expect(await w.reasons()).toEqual(['signed_out', 'signed_out']);
  });

  it('two sign-outs with the tokens of two sessions of the device: the second waits, both answer and both sessions are ended', async () => {
    const w = await world(SESSION_ENDED);
    const [a, b] = [await w.signIn(), await w.signIn()];
    const outs = await w.race(() => w.holder.signOut(a.refreshToken), () => w.waiter.signOut(b.refreshToken), USER_LOCK);
    expect(outs).toMatchObject([done, done]);
    await w.dead(a, b);
    expect(await w.reasons()).toEqual(['signed_out', 'signed_out']);
  });
});
