// T-1916 (REQ-AUTH-004, REQ-AUTH-003): the exchange of a browser sign-in against a recovery, a closure and the end of the link, on two real
// connections as `club_app`, each pair in both orders. PGlite is one connection and cannot show it. Runs only when TEST_PG_URL and
// TEST_PG_URL_APP name a migrated Postgres 16 (CI's `postgres` job).
import { randomBytes, randomInt } from 'node:crypto';
import { Secret } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice, fixedClock, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type App } from '../app.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { socialBrowser, SOCIAL_TEST } from '../test-social.ts';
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

run('the exchange under concurrency (T-1916, TST-AUTH-004)', () => {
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

  // The statement the first side stops behind: its own writes are made and not yet committed.
  const SESSION_WRITTEN = 'insert into identity.session (';
  const HOLD_SET = 'insert into identity.restriction';
  const CLOSED = "update identity.user_account set status = 'closed'";
  const LINK_ENDED = 'identity.end_social_link';
  // The statement the second side waits in.
  const USER_SHARE = 'identity.user_account%for share';
  const USER_LOCK = 'identity.user_account%for update';

  /** A linked member with a session on `phone-old`, two instances of the app, and a browser sign-in that has its code. */
  async function world(marker: string, first: 'exchange' | 'change') {
    const [entered, gate] = [deferred(), deferred()];
    let armed = false;
    const names = roundNames('t1916', 'holder', 'waiter');
    const clock = fixedClock();
    const host = new SimulatorHost(clock as AdvanceableClock);
    freshSimulatorIds([host]);
    const signingKey = await generateSigningKey();
    const boot = (db: Database): App =>
      createApp({ db, registry: host.registry, market: 'US', signingKey, issuer: 'https://api.zuz.example', clock: () => clock.now(), flags: new StaticFlags(undefined, { 'auth.social.enabled': true }), pii, identity: new PostgresIdentityRepository(db, pii), social: SOCIAL_TEST });
    const holder = boot(side(names.holder, async (sql) => (armed && sql.includes(marker) ? (entered.release(), gate.p) : undefined)));
    const waiter = boot(side(names.waiter));
    const [signingIn, changing] = first === 'exchange' ? [holder, waiter] : [waiter, holder];
    const { identity } = waiter.services;

    const phone = `+97250${randomInt(1_000_000, 9_999_999)}`;
    const otp = async (purpose: 'register' | 'recovery') => {
      const { otpId } = await waiter.services.otp.start({ phone, locale: 'en' });
      return (await waiter.services.otp.verify({ otpId, code: SIM_OTP_CODE, purpose })).otpSessionToken!;
    };
    const signUp = { otpSessionToken: await otp('register'), deviceId: 'phone-old', deviceName: 'old' };
    const step = await waiter.services.passkeys.register(signUp);
    await waiter.services.passkeys.register({ ...signUp, response: await new SimPasskeyDevice().register(step.options!) });
    const partyId = (await identity.findUserByPhone(phone))!.partyId;
    const name = `p-${randomBytes(6).toString('hex')}`;
    const link = () => waiter.services.socialLinks.link(partyId, 'google', { subject: `google:${name}` });
    await link();

    const browser = socialBrowser(signingIn);
    const code = await browser.code('google', name, 'phone-social');
    const exchange = () => browser.exchange(code);
    const recoveryInput = { otpSessionToken: await otp('recovery'), deviceId: 'phone-new', deviceName: 'new' };
    const recovery = async () => {
      const s = await changing.services.recovery.recover(recoveryInput);
      const response = await new SimPasskeyDevice().register(s.options!);
      return () => changing.services.recovery.recover({ ...recoveryInput, response });
    };
    const closure = async () => () => changing.services.closure.close(partyId, clock.now());
    /** A removal of the link that holds the account row, as every change of a sign-in method does. */
    const unlink = async () => () =>
      changing.services.identity.withTransaction(async (tx) => {
        await tx.lockUserByPhone(phone);
        return tx.endSocialLink(partyId, 'google');
      });

    /** Starts `x`, waits until it is behind the marker, starts `y`, waits until it queues behind `x` in `like`; then both run out. */
    async function race(x: () => Promise<unknown>, y: () => Promise<unknown>, like: string) {
      armed = true;
      const a = x();
      a.catch(() => undefined);
      let b: Promise<unknown> | undefined;
      try {
        await Promise.race([entered.p, a]);
        b = y();
        b.catch(() => undefined);
        await waitForLockWait(admin, { like: `%${like}%`, waiter: names.waiter, holder: names.holder, event: 'transactionid' });
      } finally {
        gate.release();
      }
      return Promise.allSettled([a, b!]);
    }
    const live = async () => (await identity.listSessions(partyId)).filter((s) => !s.revokedAt).map((s) => s.deviceId).sort();
    const linked = () => identity.listSocialLinks(partyId);
    return { exchange, recovery, closure, unlink, race, live, linked, link, refresh: (token: string) => waiter.services.tokens.refresh(token, 'phone-social'), signIn: () => browser.signIn('google', name, 'phone-social') };
  }

  const answered = (status: number, code?: string) => ({ status: 'fulfilled', value: { status, ...(code ? { body: { code } } : {}) } });
  const done = { status: 'fulfilled' };

  it('a recovery first: the exchange waits, finds no link and writes no session; a later sign-in carries the hold', async () => {
    const w = await world(HOLD_SET, 'change');
    expect(await w.race(await w.recovery(), w.exchange, USER_SHARE)).toMatchObject([done, answered(404, 'NOT_FOUND')]);
    expect(await w.live()).toEqual(['phone-new']);
    expect(await w.linked()).toEqual([]);
    await w.link();
    expect(await w.signIn()).toMatchObject({ status: 200, body: { tokens: { restrictedUntil: expect.any(String) } } });
  });

  it('an exchange first: the recovery waits for its session and ends it', async () => {
    const w = await world(SESSION_WRITTEN, 'exchange');
    expect(await w.race(w.exchange, await w.recovery(), USER_LOCK)).toMatchObject([answered(200), done]);
    expect(await w.live()).toEqual(['phone-new']);
    expect(await w.linked()).toEqual([]);
  });

  it('a closure first: the exchange waits and is refused', async () => {
    const w = await world(CLOSED, 'change');
    expect(await w.race(await w.closure(), w.exchange, USER_SHARE)).toMatchObject([done, answered(401, 'UNAUTHENTICATED')]);
    expect(await w.live()).toEqual(['phone-old']); // a closure ends a session at its next refresh (T-1889)
    expect(await w.linked()).toEqual([]);
  });

  it('an exchange first: the closure waits for its session, which ends at its next refresh', async () => {
    const w = await world(SESSION_WRITTEN, 'exchange');
    const out = await w.race(w.exchange, await w.closure(), USER_LOCK);
    expect(out).toMatchObject([answered(200), done]);
    const { tokens } = (out[0] as PromiseFulfilledResult<{ body: { tokens: { refreshToken: string } } }>).value.body;
    await expect(w.refresh(tokens.refreshToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await w.live()).toEqual(['phone-old']);
    expect(await w.linked()).toEqual([]);
  });

  it('the end of the link first: the exchange waits and answers NOT_FOUND; the other session stays', async () => {
    const w = await world(LINK_ENDED, 'change');
    expect(await w.race(await w.unlink(), w.exchange, USER_SHARE)).toMatchObject([done, answered(404, 'NOT_FOUND')]);
    expect(await w.live()).toEqual(['phone-old']);
  });

  it('an exchange first: the end of the link waits; the session stands and the next sign-in is NOT_FOUND', async () => {
    const w = await world(SESSION_WRITTEN, 'exchange');
    expect(await w.race(w.exchange, await w.unlink(), USER_LOCK)).toMatchObject([answered(200), { status: 'fulfilled', value: true }]);
    expect(await w.live()).toEqual(['phone-old', 'phone-social']);
    expect(await w.signIn()).toMatchObject({ status: 404 });
  });
}, 30_000);
