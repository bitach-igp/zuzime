// T-1918 (REQ-AUTH-013, REQ-AUTH-003): the completion of a link against a recovery, a closure, the end of its session, a second completion and
// a removal, on two real connections as `club_app`, each pair in both orders. The first side is held behind its own write and the second is
// seen to wait on it, so the order is forced and not timed. PGlite is one connection and cannot show it. Runs only when TEST_PG_URL and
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
import { linkingPhone, signUpPhone, socialBrowser, SOCIAL_TEST } from '../test-social.ts';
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

run('linking under concurrency (T-1918, TST-AUTH-013)', () => {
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
  const LINK_WRITTEN = 'insert into ops.external_ref';
  const HOLD_SET = 'insert into identity.restriction';
  const CLOSED = "update identity.user_account set status = 'closed'";
  const SESSION_ENDED = 'update identity.session set revoked_at';
  const LINK_ENDED = 'identity.end_social_link';
  // The statement the second side waits in.
  const USER_SHARE = 'identity.user_account%for share';
  const USER_LOCK = 'identity.user_account%for update';
  const SESSION_SHARE = 'identity.session%for share';

  /** Two instances of the app, `holder` stopping behind `marker`, and a member who can link. */
  async function world(marker: string) {
    const [entered, gate] = [deferred(), deferred()];
    let armed = false;
    const names = roundNames('t1918', 'holder', 'waiter');
    const clock = fixedClock();
    const host = new SimulatorHost(clock as AdvanceableClock);
    freshSimulatorIds([host]);
    const signingKey = await generateSigningKey();
    const boot = (db: Database): App =>
      createApp({ db, registry: host.registry, market: 'US', signingKey, issuer: 'https://api.zuz.example', clock: () => clock.now(), flags: new StaticFlags(undefined, { 'auth.social.enabled': true }), pii, identity: new PostgresIdentityRepository(db, pii), social: SOCIAL_TEST });
    const holder = boot(side(names.holder, async (sql) => (armed && sql.includes(marker) ? (entered.release(), gate.p) : undefined)));
    const waiter = boot(side(names.waiter));
    const { identity, authEvents } = waiter.services;
    const name = `p-${randomBytes(6).toString('hex')}`;
    const signUp = () => signUpPhone(waiter, `+97250${randomInt(1_000_000, 9_999_999)}`, 'phone-1');
    const m = await signUp();
    const { partyId } = m;

    const code = (who = m, person = name) => linkingPhone(waiter, who).code('apple', person);
    const completion = async (app: App, who = m, person = name) => {
      const c = await code(who, person);
      return () => linkingPhone(app, who).complete(c);
    };
    const recovery = async (app: App) => {
      const { otpId } = await app.services.otp.start({ phone: m.phone, locale: 'en' });
      const input = { otpSessionToken: (await app.services.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'recovery' })).otpSessionToken!, deviceId: 'phone-new', deviceName: 'new' };
      const response = await new SimPasskeyDevice().register((await app.services.recovery.recover(input)).options!);
      return () => app.services.recovery.recover({ ...input, response });
    };
    const closure = async (app: App) => () => app.services.closure.close(partyId, clock.now());
    const sessionEnd = async (app: App) => {
      const { sessionId } = await app.services.tokens.verifyAccess(m.bearer);
      return () => app.services.identity.withTransaction((tx) => tx.revokeSession(sessionId, 'revoked', clock.now().toISOString()));
    };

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
    const linked = (id = partyId) => identity.listSocialLinks(id);
    const events = async (id = partyId) => (await authEvents.list(id)).filter((e) => e.type.startsWith('sign_in_method_')).map((e) => e.type);
    const token = () => identity.findFederatedToken(partyId, 'apple');
    const idp = host.simulators['federated-idp'];
    const revoked = () => idp.revoked.map((r) => r.refreshToken);
    const cases = async () => (await admin.query<{ status: string }>(`select status from ops.case where kind = 'apple_revoke_failed' and payload->>'partyId' = $1`, [partyId])).rows.map((r) => r.status);
    return { holder, waiter, m, name, signUp, code, completion, recovery, closure, sessionEnd, race, linked, events, token, idp, revoked, cases, signIn: () => socialBrowser(waiter).signIn('apple', name, 'phone-social') };
  }

  const answered = (status: number, code?: string) => ({ status: 'fulfilled', value: { status, ...(code ? { body: { code } } : {}) } });
  const done = { status: 'fulfilled' };

  it.each([
    ['a recovery', HOLD_SET, 'recovery', USER_SHARE],
    ['a closure', CLOSED, 'closure', USER_SHARE],
    ['the end of the session', SESSION_ENDED, 'sessionEnd', SESSION_SHARE],
  ] as const)('%s first: the completion waits, writes no link and no event, and its token is revoked', async (_, marker, change, like) => {
    const w = await world(marker);
    const complete = await w.completion(w.waiter);
    expect(await w.race(await w[change](w.holder), complete, like)).toMatchObject([done, answered(401, 'UNAUTHENTICATED')]);
    expect([await w.linked(), await w.events(), await w.token()]).toEqual([[], [], undefined]);
    expect(w.revoked()).toEqual([`rt_apple_${w.name}`]);
    expect(await w.cases()).toEqual(['resolved']);
  });

  it.each([
    ['recovery', ['resolved']],
    ['closure', []],
  ] as const)('a completion first: the %s waits, then ends the link and revokes its token', async (change, cases) => {
    const w = await world(LINK_WRITTEN);
    const complete = await w.completion(w.holder);
    expect(await w.race(complete, await w[change](w.waiter), USER_LOCK)).toMatchObject([answered(200), done]);
    expect([await w.linked(), await w.events(), await w.token()]).toEqual([[], ['sign_in_method_added'], undefined]);
    expect(w.revoked()).toEqual([`rt_apple_${w.name}`]);
    expect(await w.cases()).toEqual(cases);
  });

  it('a completion first: the end of its session waits, and the link stands', async () => {
    const w = await world(LINK_WRITTEN);
    const complete = await w.completion(w.holder);
    expect(await w.race(complete, await w.sessionEnd(w.waiter), SESSION_ENDED)).toMatchObject([answered(200), done]);
    expect([await w.linked(), await w.events()]).toEqual([['apple'], ['sign_in_method_added']]);
    expect((await w.signIn()).status).toBe(200);
    expect((await linkingPhone(w.waiter, w.m).methods()).status).toBe(401);
  });

  it('a session refresh behind a completion waits for it and goes on', async () => {
    const w = await world(LINK_WRITTEN);
    const { tokens } = w.waiter.services;
    const complete = await w.completion(w.holder);
    const { sessionId } = await tokens.verifyAccess(w.m.bearer);
    const rotate = () =>
      w.waiter.services.identity.withTransaction(async (tx) => {
        await tx.shareUser(w.m.partyId);
        return tx.rotateSession(sessionId, `h-${w.name}`, (await tx.findSession(sessionId))!.currentRefreshHash);
      });
    expect(await w.race(complete, rotate, 'update identity.session set current_refresh_hash')).toMatchObject([answered(200), { status: 'fulfilled', value: true }]);
    expect(await w.linked()).toEqual(['apple']);
  });

  it('two completions of one member: the first links, the second waits for it, is refused, and its own token is revoked', async () => {
    const w = await world(LINK_WRITTEN);
    const [first, second] = [await w.completion(w.holder), await w.completion(w.waiter, w.m, `${w.name}-b`)];
    expect(await w.race(first, second, LINK_WRITTEN)).toMatchObject([answered(200), answered(409, 'IDEMPOTENCY_CONFLICT')]);
    expect([await w.linked(), await w.events()]).toEqual([['apple'], ['sign_in_method_added']]);
    expect(w.revoked()).toEqual([`rt_apple_${w.name}-b`]);
  });

  it('two members with one subject: the first links, the second waits for it and gets the same refusal', async () => {
    const w = await world(LINK_WRITTEN);
    const other = await w.signUp();
    const [first, second] = [await w.completion(w.holder), await w.completion(w.waiter, other)];
    expect(await w.race(first, second, LINK_WRITTEN)).toMatchObject([answered(200), answered(409, 'IDEMPOTENCY_CONFLICT')]);
    expect([await w.linked(), await w.linked(other.partyId), await w.events(other.partyId)]).toEqual([['apple'], [], []]);
  });

  /** The first link is removed while another removal, which read its token, waits at the provider; `code` is for the new link. */
  async function removalCaughtBetween(marker: string, removing: 'holder' | 'waiter') {
    const w = await world(marker);
    expect((await (await w.completion(w.waiter))()).status).toBe(200);
    const code = async () => {
      expect((await linkingPhone(w.waiter, w.m).unlink('apple')).status).toBe(204);
      return w.code();
    };
    const [asked, answer] = [deferred(), deferred()];
    const real = w.idp.revoke.bind(w.idp);
    let first = true;
    w.idp.revoke = async (...a) => {
      if (first) {
        first = false;
        asked.release();
        await answer.p;
      }
      return real(...a);
    };
    const late = linkingPhone(w[removing], w.m).unlink('apple');
    late.catch(() => undefined);
    await asked.p;
    return { w, code: await code(), late, goOn: () => (answer.release(), late) };
  }

  it('two removals with a new link between them, the removal first: the new link waits, then stands with its token', async () => {
    const { w, code, goOn } = await removalCaughtBetween(LINK_ENDED, 'holder');
    expect(await w.race(goOn, () => linkingPhone(w.waiter, w.m).complete(code), USER_SHARE)).toMatchObject([answered(204), answered(200)]);
    expect(await w.linked()).toEqual(['apple']);
    expect(await w.token()).toBeDefined();
    expect(w.revoked()).toHaveLength(1);
    expect(await w.events()).toEqual(['sign_in_method_added', 'sign_in_method_removed', 'sign_in_method_added']);
  });

  it('two removals with a new link between them, the new link first: the removal waits, revokes the new token and ends that link', async () => {
    const { w, code, goOn } = await removalCaughtBetween(LINK_WRITTEN, 'waiter');
    expect(await w.race(() => linkingPhone(w.holder, w.m).complete(code), goOn, USER_LOCK)).toMatchObject([answered(200), answered(204)]);
    expect([await w.linked(), await w.token()]).toEqual([[], undefined]);
    expect(w.revoked()).toHaveLength(2);
    expect((await w.events()).filter((e) => e === 'sign_in_method_removed')).toHaveLength(2);
  });
}, 30_000);
