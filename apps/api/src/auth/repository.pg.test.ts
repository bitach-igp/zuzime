// T-1884 (REQ-AUTH-003): a recovery completion against another one, or against the account's closure, on two real connections as `club_app`. PGlite is one
// connection and cannot show it. Runs only when TEST_PG_URL and TEST_PG_URL_APP name a migrated Postgres 16 (CI's `postgres` job).
import { randomBytes, randomInt } from 'node:crypto';
import { Secret } from '@zuz/domain';
import { AuthSimulator, SIM_OTP_CODE, SimPasskeyDevice, fixedClock, type AdvanceableClock, type NotifyPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { OtpService } from './otp.ts';
import { PasskeyService } from './passkeys.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { RecoveryService } from './recovery.ts';
import { TokenService, generateSigningKey } from './tokens.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};

run('T-1884 recovery completions under concurrency on real Postgres', () => {
  let app: PgDatabase;
  let admin: PgDatabase;
  beforeAll(() => void ((app = createPgDatabase(appUrl!, { max: 6 })), (admin = createPgDatabase(url!, { max: 2 }))));
  afterAll(async () => {
    await app.close();
    await admin.close();
  });

  /** The pool, each transaction tagged `name`; `after` runs behind every statement inside it (the barrier). */
  const side = (name: string, after?: (sql: string) => Promise<void>): Database => ({
    query: (t, p) => app.query(t, p),
    transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
      app.transaction(async (raw) => {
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

  /** The statements a forced wait is observed in (`pg_stat_activity.query`). */
  const OTP_TAKE = 'update identity.otp_session';
  const HOLD_SET = 'insert into identity.restriction';
  const USER_LOCK = 'identity.user_account%for update';

  /** A barrier: the side it is given to stops after the statement containing `marker`, once armed. */
  const holdAfter = (marker: string) => {
    const entered = deferred();
    const gate = deferred();
    let armed = false;
    return {
      entered: entered.p,
      release: gate.release,
      arm: () => void (armed = true),
      after: async (sql: string): Promise<void> => (armed && sql.includes(marker) ? (entered.release(), gate.p) : undefined),
    };
  };

  /** A new member with one passkey, two instances, and a recovery that has its options and its authenticator's answer. */
  async function member(holderAfter?: (sql: string) => Promise<void>) {
    const clock = fixedClock();
    const port = new AuthSimulator(clock);
    const key = await generateSigningKey();
    const names = roundNames('t1884', 'holder', 'waiter');
    const instance = (db: Database) => {
      const repo = new PostgresIdentityRepository(db, pii);
      const otp = new OtpService(port, repo, clock);
      const tokens = new TokenService(repo, key, { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
      const passkeys = new PasskeyService(port, repo, tokens, clock, otp);
      return { repo, otp, passkeys, recovery: new RecoveryService(repo, otp, passkeys, tokens, { send: async () => ({}) } as unknown as NotifyPort, clock) };
    };
    const a = instance(side(names.holder, holderAfter));
    const b = instance(side(names.waiter));
    const phone = `+97250${randomInt(1_000_000, 9_999_999)}`;
    const session = async (purpose: 'register' | 'recovery'): Promise<string> => {
      const { otpId } = await b.otp.start({ phone, locale: 'en' });
      return (await b.otp.verify({ otpId, code: SIM_OTP_CODE, purpose })).otpSessionToken!;
    };
    const signUp = { otpSessionToken: await session('register'), deviceId: 'iphone-1', deviceName: 'old' };
    const step = await b.passkeys.register(signUp);
    await b.passkeys.register({ ...signUp, response: await new SimPasskeyDevice().register(step.options!) });
    const partyId = (await b.repo.findUserByPhone(phone))!.partyId;
    const begin = async (i: ReturnType<typeof instance>, otpSessionToken: string, deviceId: string) => {
      const input = { otpSessionToken, deviceId, deviceName: 'new' };
      const s = await i.recovery.recover(input);
      return { ...input, response: await new SimPasskeyDevice().register(s.options!) };
    };
    const passkeys = async () => (await b.repo.listPasskeys(partyId)).map((p) => p.deviceId);
    return { clock, key, names, a, b, partyId, session, begin, passkeys };
  }

  /** Starts `first` and waits until it holds `barrier`, then starts `second` and waits until it is blocked by the first in `like`; then both run out. */
  async function race<A, B>(names: { holder: string; waiter: string }, barrier: ReturnType<typeof holdAfter>, first: () => Promise<A>, second: () => Promise<B>, like: string) {
    barrier.arm();
    const x = first();
    x.catch(() => undefined);
    let y: Promise<B> | undefined;
    try {
      await Promise.race([barrier.entered, x]);
      y = second();
      y.catch(() => undefined);
      await waitForLockWait(admin, { like: `%${like}%`, waiter: names.waiter, holder: names.holder, event: 'transactionid' });
    } finally {
      barrier.release();
    }
    return Promise.allSettled([x, y!]);
  }

  /** The account's closure as the app runs it (`POST /me/closure`), for a member with nothing left to return. */
  const closure = (db: Database, clock: ReturnType<typeof fixedClock>, key: Awaited<ReturnType<typeof generateSigningKey>>) => {
    const host = new SimulatorHost(clock as AdvanceableClock);
    freshSimulatorIds([host]);
    return createApp({ db, registry: host.registry, market: 'US', signingKey: key, issuer: 'https://api.zuz.example', clock: () => clock.now(), flags: new StaticFlags(undefined, {}), pii, identity: new PostgresIdentityRepository(db, pii) }).services.closure;
  };

  /** Two completions of one account: the first is held after `marker`. */
  async function twoCompletions(marker: string, sameSession: boolean, like: string) {
    const barrier = holdAfter(marker);
    const m = await member(barrier.after);
    const first = await m.session('recovery');
    const one = await m.begin(m.a, first, 'phone-a');
    const two = await m.begin(m.b, sameSession ? first : await m.session('recovery'), 'phone-b');
    const out = await race(m.names, barrier, () => m.a.recovery.recover(one), () => m.b.recovery.recover(two), like);
    return { out, passkeys: await m.passkeys() };
  }

  it('one OTP session, two completions: the second waits for the first, then answers 401; one passkey row', async () => {
    const { out, passkeys } = await twoCompletions(OTP_TAKE, true, OTP_TAKE);
    expect(out[0]!.status).toBe('fulfilled');
    expect(out[1]).toMatchObject({ status: 'rejected', reason: { code: 'UNAUTHENTICATED' } });
    expect(passkeys).toEqual(['phone-a']);
  });

  it('two OTP sessions of one account: the second queues on the user row and replaces the first; one passkey row', async () => {
    const { out, passkeys } = await twoCompletions(HOLD_SET, false, USER_LOCK);
    expect(out.map((o) => o.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(passkeys).toEqual(['phone-b']);
  });

  it('the closure holds the user row and commits: the completion waits, answers 401 and changes nothing', async () => {
    const barrier = holdAfter("update identity.user_account set status = 'closed'");
    const m = await member();
    const token = await m.session('recovery');
    const completion = await m.begin(m.b, token, 'phone-a');
    const closing = closure(side(m.names.holder, barrier.after), m.clock, m.key);
    const out = await race(m.names, barrier, () => closing.close(m.partyId, m.clock.now()), () => m.b.recovery.recover(completion), USER_LOCK);
    expect(out[0]).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
    expect(out[1]).toMatchObject({ status: 'rejected', reason: { code: 'UNAUTHENTICATED' } });
    expect((await m.b.repo.findUser(m.partyId))?.status).toBe('closed');
    expect(await m.b.repo.getRestriction(m.partyId)).toBeUndefined();
    expect(await m.passkeys()).not.toContain('phone-a');
    expect(await m.b.repo.findOtpSession(token)).toBeDefined();
  });

  it('the completion holds the user row: the closure waits for it, then closes the account', async () => {
    const barrier = holdAfter(HOLD_SET);
    const m = await member(barrier.after);
    const completion = await m.begin(m.a, await m.session('recovery'), 'phone-a');
    const closing = closure(side(m.names.waiter), m.clock, m.key);
    const out = await race(m.names, barrier, () => m.a.recovery.recover(completion), () => closing.close(m.partyId, m.clock.now()), USER_LOCK);
    expect(out[0]!.status).toBe('fulfilled');
    expect(out[1]).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
    expect((await m.b.repo.findUser(m.partyId))?.status).toBe('closed');
  });
}, 30_000);
