// T-1884 (REQ-AUTH-003): a recovery completion against another one, or against the account's closure, on two real connections as `club_app`. PGlite is one
// connection and cannot show it. Runs only when TEST_PG_URL and TEST_PG_URL_APP name a migrated Postgres 16 (CI's `postgres` job).
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { DomainError, Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, SIM_OTP_CODE, SimPasskeyDevice, fixedClock, type AdvanceableClock, type NotifyPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.ts';
import { sha256Url } from '../crypto/hash.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { makeRequest } from '../test-http.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { PG_WAIT_MS, roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { AuditService } from '../audit/service.ts';
import { McpTokenValidator } from '../mcp/auth.ts';
import { codeHash, ConsentService } from '../oauth/consent.ts';
import { TokenEndpoint } from '../oauth/token.ts';
import { credentialIdHint } from '../admin/staff-passkeys.ts';
import { AuthEventDelivery } from './auth-events.ts';
import { OtpService } from './otp.ts';
import { PasskeyService } from './passkeys.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { pushTokenHandlers } from './push-token.ts';
import { RecoveryService } from './recovery.ts';
import type { IdentityRepository, SocialFlowInput } from './repository.ts';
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
    const sessions = (await m.b.repo.listSessions(m.partyId)).filter((x) => !x.revokedAt).map((x) => x.deviceId);
    return { out, passkeys: await m.passkeys(), sessions };
  }

  /** A completion's own session comes after its commit (T-1889): 401 when the later transaction has committed by then. */
  const committed = (o: PromiseSettledResult<unknown>) => {
    if (o.status === 'rejected') expect(o.reason).toMatchObject({ code: 'UNAUTHENTICATED' });
  };

  it('one OTP session, two completions: the second waits for the first, then answers 401; one passkey row', async () => {
    const { out, passkeys } = await twoCompletions(OTP_TAKE, true, OTP_TAKE);
    expect(out[0]!.status).toBe('fulfilled');
    expect(out[1]).toMatchObject({ status: 'rejected', reason: { code: 'UNAUTHENTICATED' } });
    expect(passkeys).toEqual(['phone-a']);
  });

  it('two OTP sessions of one account: the second queues on the user row and replaces the first; one passkey row', async () => {
    const { out, passkeys, sessions } = await twoCompletions(HOLD_SET, false, USER_LOCK);
    committed(out[0]!);
    expect(out[1]!.status).toBe('fulfilled');
    expect(passkeys).toEqual(['phone-b']);
    expect(sessions).toEqual(['phone-b']);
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
    committed(out[0]!);
    expect(out[1]).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
    expect((await m.b.repo.findUser(m.partyId))?.status).toBe('closed');
    expect(await m.passkeys()).toEqual(['phone-a']);
  });
}, 30_000);

// T-1889: a session, a passkey and an assistant grant against a recovery or a closure of the same account, both orders.
run('T-1889 account-locked writes under concurrency on real Postgres', () => {
  let app: PgDatabase;
  let admin: PgDatabase;
  beforeAll(() => void ((app = createPgDatabase(appUrl!, { max: 6 })), (admin = createPgDatabase(url!, { max: 2 }))));
  afterAll(async () => {
    await app.close();
    await admin.close();
  });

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

  const USER_SHARE = 'identity.user_account%for share';
  const USER_LOCK = 'identity.user_account%for update';
  /** The statement the holder stops behind: its own writes are made and not yet committed. */
  const HOLD_SET = 'insert into identity.restriction';
  const SESSION_WRITTEN = 'insert into identity.session (';
  const ROTATED = 'update identity.session set current_refresh_hash';
  const DEVICE_PASSKEY = 'insert into identity.passkey (';
  const CLOSED = "update identity.user_account set status = 'closed'";
  const GRANTED = 'insert into agent.grant';
  const GRANTS_ENDED = 'update agent.grant set status';
  const REFRESH_ROTATED = 'update agent.refresh_token set rotated_at';
  type Kind = 'recovery' | 'closure';

  /** A signed-up member; side `holder` stops behind `marker` once armed, side `waiter` is the one expected to queue on the user row. */
  async function world(marker: string, holderIs: Kind | 'other') {
    const barrier = holdAfter(marker);
    const clock = fixedClock();
    const port = new AuthSimulator(clock);
    const key = await generateSigningKey();
    const names = roundNames('t1889', 'holder', 'waiter');
    const instance = (db: Database) => {
      const repo = new PostgresIdentityRepository(db, pii);
      const otp = new OtpService(port, repo, clock);
      const tokens = new TokenService(repo, key, { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
      const passkeys = new PasskeyService(port, repo, tokens, clock, otp);
      return { db, repo, otp, tokens, passkeys, recovery: new RecoveryService(repo, otp, passkeys, tokens, { send: async () => ({}) } as unknown as NotifyPort, clock) };
    };
    const holder = instance(side(names.holder, barrier.after));
    const waiter = instance(side(names.waiter));
    // The recovery or closure is `change`, the sign-in, refresh, new device or approval is `write`.
    const change = holderIs === 'other' ? waiter : holder;
    const write = holderIs === 'other' ? holder : waiter;
    const phone = `+97250${randomInt(1_000_000, 9_999_999)}`;
    const session = async (purpose: 'register' | 'recovery'): Promise<string> => {
      const { otpId } = await waiter.otp.start({ phone, locale: 'en' });
      return (await waiter.otp.verify({ otpId, code: SIM_OTP_CODE, purpose })).otpSessionToken!;
    };
    const device = new SimPasskeyDevice();
    const signUp = { otpSessionToken: await session('register'), deviceId: 'iphone-1', deviceName: 'old' };
    const step = await waiter.passkeys.register(signUp);
    const first = (await waiter.passkeys.register({ ...signUp, response: await device.register(step.options!) })).tokens!;
    const partyId = (await waiter.repo.findUserByPhone(phone))!.partyId;

    const recovery = async () => {
      const input = { otpSessionToken: await session('recovery'), deviceId: 'phone-r', deviceName: 'new' };
      const s = await change.recovery.recover(input);
      const response = await new SimPasskeyDevice().register(s.options!);
      return () => change.recovery.recover({ ...input, response });
    };
    const closing = () => {
      const svc = closureOn(change.db, clock, key);
      return () => svc.close(partyId, clock.now());
    };
    const signIn = async () => {
      const s = await write.passkeys.authenticate({ deviceId: 'iphone-s' });
      const response = await device.authenticate(s.options!);
      return () => write.passkeys.authenticate({ deviceId: 'iphone-s', response });
    };
    const refresh = async () => () => write.tokens.refresh(first.refreshToken, 'iphone-1');
    const addDevice = async () => {
      const principal = await write.tokens.verifyAccess(first.accessToken);
      const input = { principal, deviceId: 'pixel-1', deviceName: 'Pixel' };
      const s = await write.passkeys.register(input);
      const response = await new SimPasskeyDevice().register(s.options!);
      return () => write.passkeys.register({ ...input, response });
    };
    const approve = async () => {
      const clientId = `https://assistant.example/${randomUUID()}`;
      await admin.query(`insert into agent.client (client_id, name, metadata, status, fetched_at) values ($1, 'Trip Planner', '{}', 'active', $2)`, [clientId, clock.now()]);
      const id = uuidv7(clock.now());
      await admin.query(
        `insert into agent.authorization_request (id, client_id, redirect_uri, scopes, state, code_challenge, resource, status, created_at, expires_at) values ($1, $2, 'https://assistant.example/cb', '{balances:read}', 's', repeat('c', 43), 'r', 'pending', $3, $4)`,
        [id, clientId, clock.now(), new Date(clock.now().getTime() + 600_000)],
      );
      const consent = new ConsentService(write.db, new AuditService(app), { issuer: 'https://api.zuz.example' }, write.repo);
      const { sessionId } = await write.tokens.verifyAccess(first.accessToken);
      return () => consent.approve(id, { partyId, sessionId }, ['balances:read'], clock.now());
    };

    /** An assistant let in before, with its token pair; it refreshes on the writing side. */
    const assistant = async () => {
      const [clientId, code, verifier] = [`https://assistant.example/${randomUUID()}`, randomUUID(), randomBytes(32).toString('base64url')];
      const [grantId, issuer, resource, redirect] = [uuidv7(clock.now()), 'https://api.zuz.example', 'https://api.zuz.example/mcp', 'https://assistant.example/cb'];
      const later = new Date(clock.now().getTime() + 60_000);
      await admin.query(`insert into agent.client (client_id, name, metadata, status, fetched_at) values ($1, 'Trip Planner', '{}', 'active', $2)`, [clientId, clock.now()]);
      await admin.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at) values ($1, $2, $3, '{balances:read}', 'active', $4)`, [grantId, clientId, partyId, clock.now()]);
      await admin.query(
        `insert into agent.authorization_request (id, client_id, redirect_uri, scopes, state, code_challenge, resource, status, party_id, grant_id, code_hash, code_expires_at, created_at, expires_at) values ($1, $2, $3, '{balances:read}', 's', $4, $5, 'approved', $6, $7, $8, $9, $10, $9)`,
        [uuidv7(clock.now()), clientId, redirect, sha256Url(verifier), resource, partyId, grantId, codeHash(code), later, clock.now()],
      );
      const endpoint = (db: Database) => new TokenEndpoint(db, key, { issuer, resource, consentUrl: 'zuz://connect' });
      const refresh = (db: Database, refreshToken: string) => endpoint(db).exchange({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId }, clock.now());
      const first = await endpoint(app).exchange({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: redirect }, clock.now());
      const validator = new McpTokenValidator(app, { key: key.publicKey, issuer }, resource);
      /** Whether a pair still serves: at a call, and at a refresh. */
      const usable = async (t: { access_token: string; refresh_token: string }) => ({ call: (await validator.validate(`Bearer ${t.access_token}`, clock.now())).ok, refresh: await refresh(app, t.refresh_token).then(() => true, () => false) });
      // It serves before the race, so a refusal afterwards is the recovery's.
      expect((await validator.validate(`Bearer ${first.access_token}`, clock.now())).ok).toBe(true);
      return { first, usable, refresh: () => refresh(write.db, first.refresh_token), rotate: () => refresh(app, first.refresh_token) };
    };

    /** What is live: session devices, passkey devices and the count of active grants. */
    const live = async () => ({
      sessions: (await waiter.repo.listSessions(partyId)).filter((x) => !x.revokedAt).map((x) => x.deviceId).sort(),
      passkeys: (await waiter.repo.listPasskeys(partyId)).map((p) => p.deviceId).sort(),
      grants: (await admin.query(`select 1 from agent.grant where party_id = $1 and status = 'active'`, [partyId])).rows.length,
    });

    /** Starts `x` on the holding side, waits until it is behind the marker, starts `y` and waits until it queues behind it in `like`; then both run out. */
    async function race(x: () => Promise<unknown>, y: () => Promise<unknown>, like: string) {
      barrier.arm();
      const a = x();
      a.catch(() => undefined);
      let b: Promise<unknown> | undefined;
      try {
        await Promise.race([barrier.entered, a]);
        b = y();
        b.catch(() => undefined);
        await waitForLockWait(admin, { like: `%${like}%`, waiter: names.waiter, holder: names.holder, event: 'transactionid' });
      } finally {
        barrier.release();
      }
      return Promise.allSettled([a, b!]);
    }

    /** Starts `x` on the holding side, and runs `y` to its end while `x` is behind the marker, uncommitted: `y` waits for nothing `x` holds. */
    async function during<A, B>(x: () => Promise<A>, y: () => Promise<B>): Promise<[A, B]> {
      barrier.arm();
      const a = x();
      a.catch(() => undefined);
      let late: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([barrier.entered, a.then(() => Promise.reject(new Error('the marker was not reached')))]);
        const b = await Promise.race([y(), new Promise<never>((_, no) => (late = setTimeout(() => no(new Error('the second waited for the first')), PG_WAIT_MS)))]);
        barrier.release();
        return [await a, b];
      } finally {
        clearTimeout(late);
        barrier.release();
      }
    }

    /** A staff removal: the account's roles replaced, in a transaction of the side that is not writing the session. */
    const removeRole = () => () => change.repo.withTransaction((tx) => tx.setUserRoles(partyId, ['member']));
    const sessionRoles = async () => (await waiter.repo.listSessions(partyId)).filter((x) => x.deviceId === 'iphone-s').map((x) => x.roles);

    /** A linked Apple identity and the session a browser sign-in with it writes: the link is read under the account row (T-1916's shape). */
    const social = async () => {
      const subject = `sub-${partyId}`;
      await waiter.repo.linkFederated({ partyId, provider: 'apple', subject, createdAt: clock.now().toISOString() });
      return () =>
        write.tokens.issue({ partyId, deviceId: 'social-1' }, async (tx) => {
          if ((await tx.findSocialLink('apple', subject)) !== partyId) throw new DomainError('UNAUTHENTICATED', 'Not linked');
        });
    };

    return { recovery, closing, signIn, refresh, addDevice, approve, assistant, removeRole, sessionRoles, social, live, race, during, repo: waiter.repo, holding: holder.repo, partyId };
  }

  const closureOn = (db: Database, clock: ReturnType<typeof fixedClock>, key: Awaited<ReturnType<typeof generateSigningKey>>) => {
    const host = new SimulatorHost(clock as AdvanceableClock);
    freshSimulatorIds([host]);
    return createApp({ db, registry: host.registry, market: 'US', signingKey: key, issuer: 'https://api.zuz.example', clock: () => clock.now(), flags: new StaticFlags(undefined, {}), pii, identity: new PostgresIdentityRepository(db, pii) }).services.closure;
  };

  const refused = { status: 'rejected', reason: { code: 'UNAUTHENTICATED' } };
  const done = { status: 'fulfilled' };
  /** The state a recovery alone leaves: its session and its passkey, nothing the other wrote. */
  const RECOVERED = { sessions: ['phone-r'], passkeys: ['phone-r'], grants: 0 };

  for (const write of ['signIn', 'refresh', 'addDevice'] as const) {
    it(`a recovery first, then ${write}: it waits for the recovery and answers 401`, async () => {
      const w = await world(HOLD_SET, 'recovery');
      const [change, other] = [await w.recovery(), await w[write]()];
      const out = await w.race(change, other, USER_SHARE);
      expect(out[0]).toMatchObject(done);
      expect(out[1]).toMatchObject(refused);
      expect(await w.live()).toEqual(RECOVERED);
    });
  }

  for (const [write, marker] of [['signIn', SESSION_WRITTEN], ['refresh', ROTATED], ['addDevice', DEVICE_PASSKEY]] as const) {
    it(`${write} first, then a recovery: the recovery waits for it and ends what it wrote`, async () => {
      const w = await world(marker, 'other');
      const [other, change] = [await w[write](), await w.recovery()];
      const out = await w.race(other, change, USER_LOCK);
      expect(out.map((o) => o.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(await w.live()).toEqual(RECOVERED);
    });
  }

  // T-2017: the insert of a credential id waits for another one of the same id.
  it.each([['is refused when the first commits', false], ['is stored when the first rolls back', true]])('two inserts of one credential id: the second waits for the first and %s', async (_name, undone) => {
    const w = await world(DEVICE_PASSKEY, 'other');
    const key = (partyId: string, deviceId: string) => ({ partyId, deviceId, publicKey: `pk-${deviceId}`, counter: 0, deviceName: deviceId, createdAt: '2026-12-23T09:00:00.000Z' });
    const credentialId = `cred-${randomUUID()}`;
    const [first, second] = [{ ...key(randomUUID(), 'first'), credentialId }, { ...key(w.partyId, 'second'), credentialId }];
    const insert = (repo: IdentityRepository, k: typeof first, fails = false) => () =>
      repo.withTransaction(async (tx) => {
        await tx.addPasskey(k);
        if (fails) throw new Error('undone');
      });
    const out = await w.race(insert(w.holding, first, undone), insert(w.repo, second), DEVICE_PASSKEY);
    if (undone) expect(out).toMatchObject([{ status: 'rejected', reason: { message: 'undone' } }, done]);
    else expect(out).toMatchObject([done, { status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } }]);
    expect(await w.repo.findPasskey(credentialId)).toEqual(undone ? second : first);
  });

  // T-1917: both orders end with no link and no session from before the recovery.
  it('a recovery first, then a social session: it waits and answers 401; no link, the recovery\'s session alone', async () => {
    const w = await world(HOLD_SET, 'recovery');
    const [change, other] = [await w.recovery(), await w.social()];
    expect(await w.race(change, other, USER_SHARE)).toMatchObject([done, refused]);
    expect(await w.live()).toEqual(RECOVERED);
    expect(await w.repo.listSocialLinks(w.partyId)).toEqual([]);
  });

  it('a social session first, then a recovery: the recovery waits for it, ends it and ends the link', async () => {
    const w = await world(SESSION_WRITTEN, 'other');
    const [other, change] = [await w.social(), await w.recovery()];
    expect(await w.race(other, change, USER_LOCK)).toMatchObject([done, done]);
    expect(await w.live()).toEqual(RECOVERED);
    expect(await w.repo.listSocialLinks(w.partyId)).toEqual([]);
  });

  it('a recovery first, then an approval: it waits for the recovery and answers 401; no grant and no code', async () => {
    const w = await world(HOLD_SET, 'recovery');
    const [change, other] = [await w.recovery(), await w.approve()];
    const out = await w.race(change, other, USER_SHARE);
    expect(out[0]).toMatchObject(done);
    expect(out[1]).toMatchObject(refused);
    expect(await w.live()).toEqual(RECOVERED);
    expect((await admin.query(`select 1 from agent.authorization_request where party_id = $1 and code_hash is not null`, [w.partyId])).rows).toEqual([]);
  });

  it('an approval first, then a recovery: the recovery waits for the grant to be written, then ends it (T-1991)', async () => {
    const w = await world(GRANTED, 'other');
    const [other, change] = [await w.approve(), await w.recovery()];
    const out = await w.race(other, change, USER_LOCK);
    expect(out.map((o) => o.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await w.live()).toEqual(RECOVERED);
    expect((await admin.query(`select status from agent.grant where party_id = $1`, [w.partyId])).rows).toEqual([{ status: 'revoked' }]);
  });

  // T-1991: a refresh takes its token row and no account row, so it is not ordered by the account lock. Whichever commits first, no pair serves afterwards.
  const NOT_USABLE = { call: false, refresh: false };

  it('a recovery has ended the grants, then a refresh before its commit: neither waits, and no token of the grant is usable', async () => {
    const w = await world(GRANTS_ENDED, 'recovery');
    const [change, a] = [await w.recovery(), await w.assistant()];
    const [, pair] = await w.during(change, a.refresh);
    expect([await a.usable(pair), await a.usable(a.first)]).toEqual([NOT_USABLE, NOT_USABLE]);
    expect(await w.live()).toEqual(RECOVERED);
  });

  it('a refresh has rotated its token, then a recovery before its commit: neither waits, and no token of the grant is usable', async () => {
    const w = await world(REFRESH_ROTATED, 'other');
    const [change, a] = [await w.recovery(), await w.assistant()];
    const [pair] = await w.during(a.refresh, change);
    expect([await a.usable(pair), await a.usable(a.first)]).toEqual([NOT_USABLE, NOT_USABLE]);
    expect(await w.live()).toEqual(RECOVERED);
  });

  it.each(['recovery', 'refresh'] as const)('a refresh token used twice and a recovery both end the grant, the %s first: the other waits for it, with no deadlock', async (first) => {
    const w = await world(GRANTS_ENDED, first === 'recovery' ? 'recovery' : 'other');
    const [change, a] = [await w.recovery(), await w.assistant()];
    const pair = await a.rotate();
    const [recovered, replayed] = [done, { status: 'rejected', reason: { code: 'invalid_grant' } }];
    const out = first === 'recovery' ? await w.race(change, a.refresh, GRANTS_ENDED) : await w.race(a.refresh, change, GRANTS_ENDED);
    expect(out).toMatchObject(first === 'recovery' ? [recovered, replayed] : [replayed, recovered]);
    expect(await a.usable(pair)).toEqual(NOT_USABLE);
    expect(await w.live()).toEqual(RECOVERED);
  });

  /** The statement a removal waits in: its update of the account row. */
  const ROLES_SET = 'update identity.user_account set roles';

  it('a role removal first, then a sign-in: the sign-in waits for it and the session has no such role', async () => {
    const w = await world(ROLES_SET, 'recovery');
    await w.repo.setUserRoles(w.partyId, ['member', 'org_admin']);
    const [change, other] = [w.removeRole(), await w.signIn()];
    const out = await w.race(change, other, USER_SHARE);
    expect(out.map((o) => o.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await w.sessionRoles()).toEqual([['member']]);
  });

  it('a sign-in first, then a role removal: the removal waits for the session, which was written while the role stood', async () => {
    const w = await world(SESSION_WRITTEN, 'other');
    await w.repo.setUserRoles(w.partyId, ['member', 'org_admin']);
    const [other, change] = [await w.signIn(), w.removeRole()];
    const out = await w.race(other, change, ROLES_SET);
    expect(out.map((o) => o.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await w.sessionRoles()).toEqual([['member', 'org_admin']]);
    expect((await w.repo.findUser(w.partyId))?.roles).toEqual(['member']);
  });

  /** A sign-up stopped between its commit and its first session, and a recovery of the account it made. */
  async function signUpAndRecovery(recoveryFirst: boolean) {
    const barrier = holdAfter(recoveryFirst ? HOLD_SET : SESSION_WRITTEN);
    const clock = fixedClock();
    const port = new AuthSimulator(clock);
    const key = await generateSigningKey();
    const names = roundNames('t1889', 'holder', 'waiter');
    const instance = (db: Database) => {
      const repo = new PostgresIdentityRepository(db, pii);
      const otp = new OtpService(port, repo, clock);
      const tokens = new TokenService(repo, key, { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
      const passkeys = new PasskeyService(port, repo, tokens, clock, otp);
      return { repo, otp, tokens, passkeys, recovery: new RecoveryService(repo, otp, passkeys, tokens, { send: async () => ({}) } as unknown as NotifyPort, clock) };
    };
    const holder = instance(side(names.holder, barrier.after));
    const waiter = instance(side(names.waiter));
    const [joining, recovering] = recoveryFirst ? [waiter, holder] : [holder, waiter];
    const phone = `+97250${randomInt(1_000_000, 9_999_999)}`;
    const session = async (purpose: 'register' | 'recovery'): Promise<string> => {
      const { otpId } = await waiter.otp.start({ phone, locale: 'en' });
      return (await waiter.otp.verify({ otpId, code: SIM_OTP_CODE, purpose })).otpSessionToken!;
    };
    const input = { otpSessionToken: await session('register'), deviceId: 'iphone-1', deviceName: 'old' };
    const step = await joining.passkeys.register(input);
    const response = await new SimPasskeyDevice().register(step.options!);
    const committed = deferred();
    const resume = deferred();
    const issue = joining.tokens.issue.bind(joining.tokens);
    joining.tokens.issue = async (i, confirm) => {
      committed.release();
      await resume.p;
      return issue(i, confirm);
    };
    const signingUp = joining.passkeys.register({ ...input, response });
    signingUp.catch(() => undefined);
    await committed.p;
    const rinput = { otpSessionToken: await session('recovery'), deviceId: 'phone-r', deviceName: 'new' };
    const rstep = await recovering.recovery.recover(rinput);
    const rresponse = await new SimPasskeyDevice().register(rstep.options!);
    const recover = () => recovering.recovery.recover({ ...rinput, response: rresponse });
    const first = () => (resume.release(), signingUp);
    barrier.arm();
    const a = recoveryFirst ? recover() : first();
    a.catch(() => undefined);
    let b: Promise<unknown> | undefined;
    try {
      await Promise.race([barrier.entered, a]);
      b = recoveryFirst ? first() : recover();
      b.catch(() => undefined);
      await waitForLockWait(admin, { like: `%${recoveryFirst ? USER_SHARE : USER_LOCK}%`, waiter: names.waiter, holder: names.holder, event: 'transactionid' });
    } finally {
      barrier.release();
      resume.release();
    }
    const out = await Promise.allSettled([a, b!]);
    const partyId = (await waiter.repo.findUserByPhone(phone))!.partyId;
    return { out, sessions: (await waiter.repo.listSessions(partyId)).filter((x) => !x.revokedAt).map((x) => x.deviceId) };
  }

  it('a recovery first, then the first session of a sign-up: it waits and answers 401; the recovery\'s session alone', async () => {
    const { out, sessions } = await signUpAndRecovery(true);
    expect(out[0]).toMatchObject(done);
    expect(out[1]).toMatchObject(refused);
    expect(sessions).toEqual(['phone-r']);
  });

  it('the first session of a sign-up first, then a recovery: the recovery waits for it and ends it', async () => {
    const { out, sessions } = await signUpAndRecovery(false);
    expect(out.map((o) => o.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(sessions).toEqual(['phone-r']);
  });

  it('a closure first, then a sign-in: it waits for the closure and answers 401; no session for it', async () => {
    const w = await world(CLOSED, 'closure');
    const [change, other] = [w.closing(), await w.signIn()];
    const out = await w.race(change, other, USER_SHARE);
    expect(out[0]).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
    expect(out[1]).toMatchObject(refused);
    expect((await w.repo.listSessions(w.partyId)).map((x) => x.deviceId)).toEqual(['iphone-1']);
    expect((await w.live()).sessions).toEqual([]); // a closure ends every session (T-2121)
  });

  it('a sign-in first, then a closure: the closure waits for the session, then closes the account', async () => {
    const w = await world(SESSION_WRITTEN, 'other');
    const [other, change] = [await w.signIn(), w.closing()];
    const out = await w.race(other, change, USER_LOCK);
    expect(out[0]).toMatchObject(done);
    expect(out[1]).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
    expect((await w.repo.listSessions(w.partyId)).map((x) => x.deviceId).sort()).toEqual(['iphone-1', 'iphone-s']);
    expect((await w.live()).sessions).toEqual([]); // the session the closure waited for ends with the rest (T-2121)
    expect((await w.repo.findUser(w.partyId))?.status).toBe('closed');
  });

  it('a closure first, then an approval: it waits for the closure and answers 401; no grant', async () => {
    const w = await world(CLOSED, 'closure');
    const [change, other] = [w.closing(), await w.approve()];
    const out = await w.race(change, other, USER_SHARE);
    expect(out[0]).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
    expect(out[1]).toMatchObject(refused);
    expect((await w.live()).grants).toBe(0);
  });

  it('an approval first, then a closure: the closure waits for the grant, then ends it', async () => {
    const w = await world(GRANTED, 'other');
    const [other, change] = [await w.approve(), w.closing()];
    const out = await w.race(other, change, USER_LOCK);
    expect(out[0]).toMatchObject(done);
    expect(out[1]).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
    expect((await w.live()).grants).toBe(0);
    expect((await admin.query(`select status from agent.grant where party_id = $1`, [w.partyId])).rows).toEqual([{ status: 'revoked' }]);
  });
}, 30_000);

// T-1914: the one-time takes of a flow row and the end of a link, on two real connections as `club_app`.
run('T-1914 social flow rows and the end of a link on real Postgres', () => {
  let app: PgDatabase;
  let admin: PgDatabase;
  beforeAll(() => void ((app = createPgDatabase(appUrl!, { max: 6 })), (admin = createPgDatabase(url!, { max: 2 }))));
  afterAll(async () => {
    await app.close();
    await admin.close();
  });

  const side = (name: string): Database => ({
    query: (t, p) => app.query(t, p),
    transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
      app.transaction(async (raw) => {
        await tagTransaction(raw, name);
        return fn(raw);
      }),
  });
  const repo = () => new PostgresIdentityRepository(app, pii);
  const now = () => new Date().toISOString();
  const VERIFIER = 'v'.repeat(43);
  const flow = (): SocialFlowInput => ({ flowId: randomUUID(), state: `state-${randomUUID()}`, mode: 'sign_in', provider: 'google', deviceId: 'd1', challenge: sha256Url(VERIFIER), nonce: 'n' });
  const claim = (code: string, verifier = VERIFIER) => ({ code, verifier, deviceId: 'd1', mode: 'sign_in' as const });
  const coded = async () => {
    const f = flow();
    const code = `code-${randomUUID()}`;
    await repo().saveSocialFlow(f, now());
    await repo().takeSocialState(f.state, now());
    await repo().saveSocialCode(f.flowId, { code, subject: `sub-${f.flowId}` }, now());
    return { f, code };
  };

  /** `first` runs in a transaction that is held open until `second`, on another connection, is seen waiting for it in `like`. */
  async function race<T>(like: string, first: (r: IdentityRepository) => Promise<T>, second: (r: IdentityRepository) => Promise<T>): Promise<[T, T]> {
    const names = roundNames('t1914', 'holder', 'waiter');
    const [entered, gate] = [deferred(), deferred()];
    const a = new PostgresIdentityRepository(side(names.holder), pii).withTransaction(async (tx) => {
      const out = await first(tx);
      entered.release();
      await gate.p;
      return out;
    });
    a.catch(() => undefined);
    let b: Promise<T> | undefined;
    try {
      await Promise.race([entered.p, a]);
      b = new PostgresIdentityRepository(side(names.waiter), pii).withTransaction(second);
      b.catch(() => undefined);
      await waitForLockWait(admin, { like: `%${like}%`, waiter: names.waiter, holder: names.holder, event: 'transactionid' });
    } finally {
      gate.release();
    }
    return Promise.all([a, b!]);
  }

  it('two callbacks with one state have one winner', async () => {
    const f = flow();
    await repo().saveSocialFlow(f, now());
    const take = (r: IdentityRepository) => r.takeSocialState(f.state, now());
    const [a, b] = await race('update identity.social_flow set state_taken_at', take, take);
    expect(a?.flowId).toBe(f.flowId);
    expect(b).toBeUndefined();
  });

  it('two exchanges of one code have one winner', async () => {
    const { f, code } = await coded();
    const take = (r: IdentityRepository) => r.takeSocialCode(claim(code), now());
    const [a, b] = await race('delete from identity.social_flow where code_hash', take, take);
    expect(a?.flowId).toBe(f.flowId);
    expect(b).toBeUndefined();
  });

  it('wrong verifiers that arrive together stop at five, and the code is then dead', async () => {
    const { f, code } = await coded();
    const out = await Promise.all(Array.from({ length: 12 }, () => repo().takeSocialCode(claim(code, 'w'.repeat(43)), now())));
    expect(out.filter(Boolean)).toEqual([]);
    expect((await admin.query<{ n: number }>(`select wrong_verifiers as n from identity.social_flow where id = $1`, [f.flowId])).rows).toEqual([{ n: 5 }]);
    expect(await repo().takeSocialCode(claim(code), now())).toBeUndefined();
  });

  it('two ends of one link: the second waits for the first and finds none', async () => {
    const partyId = randomUUID();
    await repo().linkFederated({ partyId, provider: 'apple', subject: `sub-${partyId}`, refreshTokenSealed: Uint8Array.from([1]), createdAt: now() });
    const end = (r: IdentityRepository) => r.endSocialLink(partyId, 'apple');
    expect(await race('select identity.end_social_link', end, end)).toEqual([true, false]);
  });

  it('two workers at once: each takes another kept token, and the tries are counted (T-2169)', async () => {
    const ahead = (minutes: number) => new Date(Date.parse(now()) + minutes * 60_000).toISOString();
    const item = () => ({ partyId: randomUUID(), refreshTokenSealed: Uint8Array.from(randomBytes(32)), origin: 'link' as const });
    const [one, two] = [item(), item()];
    await admin.query('delete from identity.social_revocation');
    await repo().keepRevocation(one, now());
    await repo().keepRevocation(two, now());
    // The first take holds its row in an open transaction, so the second has to skip it.
    const entered = deferred();
    const gate = deferred();
    const first = new PostgresIdentityRepository(app, pii).withTransaction(async (tx) => {
      const taken = await tx.takeDueRevocations(ahead(11), 1);
      entered.release();
      await gate.p;
      return taken;
    });
    await entered.p;
    const second = await repo().takeDueRevocations(ahead(11), 2);
    gate.release();
    const all = [...(await first), ...second];
    expect(all.map((r) => [r.partyId, r.tries]).sort()).toEqual([[one.partyId, 1], [two.partyId, 1]].sort());
    for (const r of all) expect(await repo().dropRevocation(r.refreshTokenSealed)).toBe(true);
  });

  it('club_app cannot delete from ops.external_ref, and the function touches member links of apple or google only', async () => {
    const partyId = randomUUID();
    await repo().linkFederated({ partyId, provider: 'apple', subject: `sub-${partyId}`, createdAt: now() });
    await admin.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('transfer', $1, 'apple', $2), ('member', $1, 'acme', $3)`, [partyId, `t-${partyId}`, `o-${partyId}`]);
    await expect(app.query(`delete from ops.external_ref where entity_id = $1`, [partyId])).rejects.toMatchObject({ code: '42501' });
    await expect(app.query(`select identity.end_social_link($1, 'acme')`, [partyId])).rejects.toMatchObject({ code: 'P0001' });
    expect(await repo().endSocialLink(partyId, 'apple')).toBe(true);
    const left = await admin.query(`select entity_type, provider from ops.external_ref where entity_id = $1 order by entity_type`, [partyId]);
    expect(left.rows).toEqual([{ entity_type: 'member', provider: 'acme' }, { entity_type: 'transfer', provider: 'apple' }]);
  });
}, 30_000);

// T-2151: ending a session clears the push token of a device nothing is signed in on, and registrations on one device take turns.
run('T-2151 session ends and push tokens on real Postgres (TST-AUTH-007, TST-AUTH-008, TST-NOT-001)', () => {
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

  const holdAfter = (marker: string) => {
    const entered = deferred();
    const gate = deferred();
    let armed = false;
    return {
      entered: entered.p,
      release: gate.release,
      arm: () => void (armed = true),
      // The first statement that matches stops; a later one of the same side passes.
      after: async (sql: string): Promise<void> => (armed && sql.includes(marker) ? ((armed = false), entered.release(), gate.p) : undefined),
    };
  };

  const USER_LOCK = 'identity.user_account%for update';
  const USER_SHARE = 'identity.user_account%for share';
  const ROTATED = 'update identity.session set current_refresh_hash';
  const REVOKED = 'update identity.session set revoked_at';
  const CLOSED = "update identity.user_account set status = 'closed'";
  const OWN_TOKEN_SET = 'update identity.device set push_token_sealed = $3';
  const refused = { status: 'rejected', reason: { code: 'UNAUTHENTICATED' } };
  const done = { status: 'fulfilled' };
  const PUSH = 'ExponentPushToken[zuz]';

  /** A member signed in on a device of their own that holds a push token; side `holder` stops behind `marker`. */
  async function world(marker: string) {
    const barrier = holdAfter(marker);
    const clock = fixedClock();
    const key = await generateSigningKey();
    const names = roundNames('t2151', 'holder', 'waiter');
    const instance = (db: Database) => {
      const repo = new PostgresIdentityRepository(db, pii);
      return { db, repo, tokens: new TokenService(repo, key, { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock }) };
    };
    const holder = instance(side(names.holder, barrier.after));
    const waiter = instance(side(names.waiter));
    const plain = instance(app);
    const [partyId, deviceId, at] = [randomUUID(), `install-${randomUUID()}`, clock.now().toISOString()];
    await plain.repo.createUser({ partyId, phone: `+97250${randomInt(1_000_000, 9_999_999)}`, status: 'active', roles: ['member'], createdAt: at });
    await plain.repo.upsertDevice({ partyId, deviceId, firstSeenAt: at, lastSeenAt: at, pushToken: PUSH });
    const first = await plain.tokens.issue({ partyId, deviceId });
    const closing = (db: Database) => {
      const host = new SimulatorHost(clock as AdvanceableClock);
      freshSimulatorIds([host]);
      const svc = createApp({ db, registry: host.registry, market: 'US', signingKey: key, issuer: 'https://api.zuz.example', clock: () => clock.now(), flags: new StaticFlags(undefined, {}), pii, identity: new PostgresIdentityRepository(db, pii) }).services.closure;
      return () => svc.close(partyId, clock.now());
    };
    const live = async () => (await plain.repo.listSessions(partyId)).filter((x) => !x.revokedAt).length;
    const push = async () => (await plain.repo.listDevices(partyId))[0]?.pushToken;

    /** Starts `x` on the holding side, waits until it is behind the marker, starts `y` and waits until it queues behind it in `like`; then both run out. */
    async function race(x: () => Promise<unknown>, y: () => Promise<unknown>, like: string) {
      barrier.arm();
      const a = x();
      a.catch(() => undefined);
      let b: Promise<unknown> | undefined;
      try {
        await Promise.race([barrier.entered, a]);
        b = y();
        b.catch(() => undefined);
        await waitForLockWait(admin, { like: `%${like}%`, waiter: names.waiter, holder: names.holder, event: 'transactionid' });
      } finally {
        barrier.release();
      }
      return Promise.allSettled([a, b!]);
    }

    return { holder, waiter, plain, partyId, deviceId, first, closing, live, push, race, clock };
  }

  it('two refreshes with one current token at once: one pair, one 401, and the live session keeps the push token', async () => {
    const w = await world(ROTATED);
    const out = await w.race(() => w.holder.tokens.refresh(w.first.refreshToken, w.deviceId), () => w.waiter.tokens.refresh(w.first.refreshToken, w.deviceId), ROTATED);
    expect(out).toMatchObject([done, refused]);
    expect([await w.live(), await w.push()]).toEqual([1, PUSH]);
  });

  it('two refreshes with one used token at once: the second waits on the account row, both answer 401 and the token is cleared', async () => {
    const w = await world(REVOKED);
    await w.plain.tokens.refresh(w.first.refreshToken, w.deviceId);
    const out = await w.race(() => w.holder.tokens.refresh(w.first.refreshToken, w.deviceId), () => w.waiter.tokens.refresh(w.first.refreshToken, w.deviceId), USER_LOCK);
    expect(out).toMatchObject([refused, refused]);
    expect([await w.live(), await w.push()]).toEqual([0, undefined]);
  });

  it('two refreshes of a closed account\'s live session at once: each gives its share up before the end, with no deadlock', async () => {
    const w = await world('for share');
    await w.plain.repo.setUserStatus(w.partyId, 'closed');
    const out = await w.race(() => w.holder.tokens.refresh(w.first.refreshToken, w.deviceId), () => w.waiter.tokens.refresh(w.first.refreshToken, w.deviceId), USER_LOCK);
    expect(out).toMatchObject([refused, refused]);
    expect([await w.live(), await w.push()]).toEqual([0, undefined]);
  });

  for (const used of [false, true]) {
    const token = used ? 'used' : 'current';
    it(`a closure first, then a refresh with a ${token} token: it waits for the closure and answers 401; no token is left`, async () => {
      const w = await world(CLOSED);
      if (used) await w.plain.tokens.refresh(w.first.refreshToken, w.deviceId);
      const out = await w.race(w.closing(w.holder.db), () => w.waiter.tokens.refresh(w.first.refreshToken, w.deviceId), used ? USER_LOCK : USER_SHARE);
      expect(out).toMatchObject([{ status: 'fulfilled', value: { state: 'closed' } }, refused]);
      expect([await w.live(), await w.push()]).toEqual([0, undefined]);
    });

    it(`a refresh with a ${token} token first, then a closure: the closure waits for it; no token is left`, async () => {
      const w = await world(used ? REVOKED : ROTATED);
      if (used) await w.plain.tokens.refresh(w.first.refreshToken, w.deviceId);
      const out = await w.race(() => w.holder.tokens.refresh(w.first.refreshToken, w.deviceId), w.closing(w.waiter.db), USER_LOCK);
      expect(out).toMatchObject([used ? refused : done, { status: 'fulfilled', value: { state: 'closed' } }]);
      expect([await w.live(), await w.push()]).toEqual([0, undefined]);
    });
  }

  // T-2242: a stored push token that cannot be opened stops nothing, and ending or recovering still clears it.
  describe('T-2242 beside a stored push token that cannot be read (TST-AUTH-003, TST-AUTH-007, TST-NOT-001)', () => {
    const GOOD = 'ExponentPushToken[good]';
    const LOST = 'ExponentPushToken[lost]';
    const NEW = 'ExponentPushToken[new]';
    const WARNING = JSON.stringify({ level: 'warn', event: 'push_token_unreadable' });
    /** The statement a clear stops behind; a registration writes another one for its own row. */
    const CLEARED = 'update identity.device set push_token_sealed = null';

    /**
     * A member with a passkey and a session on `keeper`, which holds a good token, and on `other`, whose stored token was sealed for another
     * column and so does not open. Both sides are the app's own services; `holder` stops behind `marker` once armed.
     */
    async function household(marker: string) {
      const barrier = holdAfter(marker);
      const clock = fixedClock();
      const host = new SimulatorHost(clock as AdvanceableClock);
      freshSimulatorIds([host]);
      const key = await generateSigningKey();
      const names = roundNames('t2242', 'holder', 'waiter');
      const instance = (db: Database) => createApp({ db, registry: host.registry, market: 'US', signingKey: key, issuer: 'https://api.zuz.example', clock: () => clock.now(), flags: new StaticFlags(undefined, {}), pii, identity: new PostgresIdentityRepository(db, pii) }).services;
      const holder = instance(side(names.holder, barrier.after));
      const waiter = instance(side(names.waiter));
      const plain = instance(app);
      const phone = `+97250${randomInt(1_000_000, 9_999_999)}`;
      const otpSession = async (purpose: 'register' | 'recovery'): Promise<string> => {
        const { otpId } = await plain.otp.start({ phone, locale: 'en' });
        return (await plain.otp.verify({ otpId, code: SIM_OTP_CODE, purpose })).otpSessionToken!;
      };
      const [keeper, other] = [`keeper-${randomUUID()}`, `other-${randomUUID()}`];
      const [keeperKey, otherKey] = [new SimPasskeyDevice(), new SimPasskeyDevice()];
      const signUp = { otpSessionToken: await otpSession('register'), deviceId: keeper, deviceName: 'keeper' };
      const first = await plain.passkeys.register(signUp);
      const keeperPair = (await plain.passkeys.register({ ...signUp, response: await keeperKey.register(first.options!) })).tokens!;
      const keeperPrincipal = await plain.tokens.verifyAccess(keeperPair.accessToken);
      const adding = { principal: keeperPrincipal, deviceId: other, deviceName: 'other' };
      const step = await plain.passkeys.register(adding);
      await plain.passkeys.register({ ...adding, response: await otherKey.register(step.options!) });
      /** A passkey sign-in on `deviceId`, on the plain side. */
      const signIn = async (passkey: SimPasskeyDevice, deviceId: string) => {
        const s = await plain.passkeys.authenticate({ deviceId });
        return (await plain.passkeys.authenticate({ deviceId, response: await passkey.authenticate(s.options!) })).tokens!;
      };
      const otherPair = await signIn(otherKey, other);
      const otherPrincipal = await plain.tokens.verifyAccess(otherPair.accessToken);
      const { partyId } = keeperPrincipal;
      const hint = credentialIdHint((await plain.identity.listPasskeys(partyId)).find((p) => p.deviceId === other)!.credentialId);

      await plain.identity.setPushToken(partyId, keeper, GOOD);
      const unreadable = pii.seal(LOST, 'identity.otp_session.phone');
      expect((await admin.query('update identity.device set push_token_sealed = $3 where party_id = $1 and device_id = $2', [partyId, other, unreadable])).rowCount).toBe(1);
      /** The stored bytes of a device's token, or null. */
      const stored = async (deviceId: string) => {
        const r = await admin.query<{ push_token_sealed: Uint8Array | null }>('select push_token_sealed from identity.device where party_id = $1 and device_id = $2', [partyId, deviceId]);
        return r.rows[0]!.push_token_sealed;
      };
      /** The outbox delivery, over this member's events only. */
      const outbox = () => {
        const own = (text: string) => text.replaceAll('from ops.auth_event e', `from (select * from ops.auth_event where party_id = '${partyId}') e`);
        const db: Database = { query: (t, p) => app.query(own(t), p), transaction: (fn) => app.transaction(fn) };
        return new AuthEventDelivery({ db, identity: plain.identity, notify: () => host.simulators.notify, clock, metrics: { put: () => undefined } }).run();
      };
      /** The templates of the pushes sent to a token. */
      const told = (token: string) => host.simulators.notify.sent.filter((n) => n.to === token).map((n) => n.template);
      /** The registration of `NEW` by the session on `other`. */
      const register = (s: typeof plain) => () => pushTokenHandlers(s.identity)['registerPushToken']!(makeRequest({ method: 'POST', path: '/me/push-token', principal: otherPrincipal, body: { pushToken: NEW }, now: clock.now() }));
      /** Nothing a line may hold. */
      const private_ = [GOOD, LOST, NEW, partyId, keeper, other, phone, Buffer.from(unreadable).toString('hex'), Buffer.from(unreadable).toString('base64')];

      /** Starts `x` on the holding side, waits until it is behind the marker, starts `y` and waits until it queues behind it in `like`; then both run out. */
      async function race<A, B>(x: () => Promise<A>, y: () => Promise<B>, like: string) {
        barrier.arm();
        const a = x();
        a.catch(() => undefined);
        let b: Promise<B> | undefined;
        try {
          await Promise.race([barrier.entered, a]);
          b = y();
          b.catch(() => undefined);
          await waitForLockWait(admin, { like: `%${like}%`, waiter: names.waiter, holder: names.holder, event: 'transactionid' });
        } finally {
          barrier.release();
        }
        return Promise.allSettled([a, b!]);
      }

      return { holder, waiter, plain, clock, partyId, keeper, other, keeperKey, keeperPrincipal, otherPair, hint, unreadable, stored, signIn, outbox, told, register, private_, otpSession, race };
    }
    type Household = Awaited<ReturnType<typeof household>>;

    /** Runs `fn`, and answers the lines it warned with; none holds a token, a device, a person or the stored value. */
    async function warnings(w: Household, fn: () => Promise<unknown>): Promise<string[]> {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await fn();
        const lines = warn.mock.calls.map((call) => call.map(String).join(' '));
        for (const line of lines) for (const value of w.private_) expect(line).not.toContain(value);
        return lines;
      } finally {
        warn.mockRestore();
      }
    }

    /** The options of a recovery and the authenticator's answer to them, on `s`; the returned call completes it. */
    async function recovery(w: Household, s: Household['plain']) {
      const input = { otpSessionToken: await w.otpSession('recovery'), deviceId: `recovering-${randomUUID()}`, deviceName: 'new' };
      const step = await s.recovery.recover(input);
      const response = await new SimPasskeyDevice().register(step.options!);
      return () => s.recovery.recover({ ...input, response });
    }

    it('the list of the devices answers that one with no push token, keeps the other one and warns once', async () => {
      const w = await household(CLEARED);
      const lines = await warnings(w, async () => {
        const devices = await w.plain.identity.listDevices(w.partyId);
        expect(Object.fromEntries(devices.map((d) => [d.deviceId, d.pushToken]))).toEqual({ [w.keeper]: GOOD, [w.other]: undefined });
      });
      expect(lines).toEqual([WARNING]);
      expect((await w.plain.memberDevices.list(w.keeperPrincipal, w.clock.now())).map((d) => d.deviceId).sort()).toEqual([w.keeper, w.other].sort());
      expect(await w.stored(w.other)).toEqual(w.unreadable);
    });

    it('a first sign-in on a new device goes through, and the good device is told', async () => {
      const w = await household(CLEARED);
      const lines = await warnings(w, async () => {
        await w.signIn(w.keeperKey, `fresh-${randomUUID()}`);
        await w.outbox();
      });
      expect(lines).toContain(WARNING);
      expect(w.told(GOOD)).toContain('security.new_device_sign_in');
    });

    it('a sign-out goes through and the value is gone; the good token stays', async () => {
      const w = await household(CLEARED);
      await warnings(w, () => w.plain.tokens.signOut(w.otherPair.refreshToken));
      await expect(w.plain.tokens.verifyAccess(w.otherPair.accessToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      expect(await w.stored(w.other)).toBeNull();
      expect(await w.stored(w.keeper)).not.toBeNull();
    });

    it('signing the device out goes through and the value is gone; the good token stays', async () => {
      const w = await household(CLEARED);
      await warnings(w, () => w.plain.memberDevices.signOut(w.keeperPrincipal, w.other, w.clock.now()));
      await expect(w.plain.tokens.verifyAccess(w.otherPair.accessToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      expect(await w.stored(w.other)).toBeNull();
      expect(await w.stored(w.keeper)).not.toBeNull();
    });

    it("removing the device's passkey goes through, the value is gone and the good device is told", async () => {
      const w = await household(CLEARED);
      const lines = await warnings(w, async () => {
        await w.plain.memberPasskeys.remove(w.keeperPrincipal, w.hint, w.clock.now());
        expect(await w.stored(w.other)).toBeNull();
        await w.outbox();
      });
      expect(lines).toContain(WARNING);
      expect(w.told(GOOD)).toContain('security.passkey_removed');
      expect(w.told(LOST)).toEqual([]);
      expect(await w.stored(w.keeper)).not.toBeNull();
    });

    it('a recovery goes through, clears every token and tells the good device', async () => {
      const w = await household(CLEARED);
      const complete = await recovery(w, w.plain);
      const lines = await warnings(w, complete);
      expect(lines).toContain(WARNING);
      expect(w.told(GOOD).filter((t) => t === 'security.account_recovered')).toHaveLength(1);
      expect(w.told(LOST)).toEqual([]);
      expect([await w.stored(w.other), await w.stored(w.keeper)]).toEqual([null, null]);
    });

    it('clearing it only if it is a given one leaves it as it is and answers that nothing was cleared', async () => {
      const w = await household(CLEARED);
      const lines = await warnings(w, async () => {
        expect(await w.plain.identity.clearPushTokenIf(w.partyId, w.other, LOST)).toBe(false);
      });
      expect(lines).toEqual([WARNING]);
      expect(await w.stored(w.other)).toEqual(w.unreadable);
    });

    const CLEARS: Record<string, (w: Household, s: Household['plain']) => Promise<() => Promise<unknown>>> = {
      'a sign-out': async (w, s) => () => s.tokens.signOut(w.otherPair.refreshToken),
      'signing the device out': async (w, s) => () => s.memberDevices.signOut(w.keeperPrincipal, w.other, w.clock.now()),
      "removing the device's passkey": async (w, s) => () => s.memberPasskeys.remove(w.keeperPrincipal, w.hint, w.clock.now()),
      'a recovery': (w, s) => recovery(w, s),
    };

    it.each(Object.keys(CLEARS))('%s first, then a registration: it waits and answers 401; the value is gone', async (name) => {
      const w = await household(CLEARED);
      const clear = await CLEARS[name]!(w, w.holder);
      await warnings(w, async () => {
        const out = await w.race(clear, w.register(w.waiter), USER_SHARE);
        expect(out).toMatchObject([done, { status: 'fulfilled', value: { status: 401 } }]);
      });
      expect(await w.stored(w.other)).toBeNull();
    });

    it.each(Object.keys(CLEARS))('a registration first, then %s: it waits for the registration and clears what it wrote', async (name) => {
      const w = await household(OWN_TOKEN_SET);
      const clear = await CLEARS[name]!(w, w.waiter);
      await warnings(w, async () => {
        const out = await w.race(w.register(w.holder), clear, USER_LOCK);
        expect(out).toMatchObject([{ status: 'fulfilled', value: { status: 204 } }, done]);
      });
      expect(await w.stored(w.other)).toBeNull();
      // The two that tell the device itself find the token that was just written.
      if (name === 'a recovery') expect([w.told(NEW), w.told(GOOD)]).toEqual([['security.account_recovered'], ['security.account_recovered']]);
      if (name === "removing the device's passkey") expect(w.told(NEW)).toEqual(['security.passkey_removed']);
    });
  });

  /** Two members with a row on one install id, the lower party id's inserted last, so the order of the rows and of the ids differ. */
  async function shared(holding: boolean) {
    const deviceId = `install-${randomUUID()}`;
    const [low, high] = [randomUUID(), randomUUID()].sort() as [string, string];
    const repo = new PostgresIdentityRepository(app, pii);
    const at = new Date().toISOString();
    for (const partyId of [high, low]) await repo.upsertDevice({ partyId, deviceId, firstSeenAt: at, lastSeenAt: at, ...(holding ? { pushToken: PUSH } : {}) });
    const tokenOf = async (partyId: string) => (await repo.listDevices(partyId)).find((d) => d.deviceId === deviceId)?.pushToken;
    return { deviceId, low, high, repo, tokenOf };
  }

  const ORDERS = [['lower', true], ['higher', true], ['lower', false], ['higher', false]] as const;
  it.each(ORDERS)('two members setting one device\'s token at once, the %s party id first, rows holding a token %s: both get an answer and the second holds it', async (which, holding) => {
    const s = await shared(holding);
    const [a, b] = which === 'lower' ? [s.low, s.high] : [s.high, s.low];
    const names = roundNames('t2151', 'holder', 'waiter');
    const barrier = holdAfter(OWN_TOKEN_SET);
    barrier.arm();
    const first = new PostgresIdentityRepository(side(names.holder, barrier.after), pii).setPushToken(a, s.deviceId, 'ExponentPushToken[first]');
    first.catch(() => undefined);
    let second: Promise<boolean> | undefined;
    try {
      await Promise.race([barrier.entered, first]);
      second = new PostgresIdentityRepository(side(names.waiter), pii).setPushToken(b, s.deviceId, 'ExponentPushToken[second]');
      second.catch(() => undefined);
      await waitForLockWait(admin, { like: '%identity.device%', waiter: names.waiter, holder: names.holder, event: 'transactionid' });
    } finally {
      barrier.release();
    }
    expect(await Promise.allSettled([first, second!])).toMatchObject([{ status: 'fulfilled', value: true }, { status: 'fulfilled', value: true }]);
    expect([await s.tokenOf(a), await s.tokenOf(b)]).toEqual([undefined, 'ExponentPushToken[second]']);
  });

  it('a registration waits for the lowest party\'s row of the device before it writes its own', async () => {
    const s = await shared(false);
    const names = roundNames('t2151', 'holder', 'waiter');
    const [entered, gate] = [deferred(), deferred()];
    const row = (sql: SqlClient, partyId: string, how: string) => sql.query(`select 1 from identity.device where party_id = $1 and device_id = $2 ${how}`, [partyId, s.deviceId]);
    const held = side(names.holder).transaction(async (tx) => {
      await row(tx, s.low, 'for update');
      entered.release();
      await gate.p;
    });
    held.catch(() => undefined);
    let set: Promise<boolean> | undefined;
    try {
      await Promise.race([entered.p, held]);
      set = new PostgresIdentityRepository(side(names.waiter), pii).setPushToken(s.high, s.deviceId, 'ExponentPushToken[high]');
      set.catch(() => undefined);
      await waitForLockWait(admin, { like: '%identity.device%', waiter: names.waiter, holder: names.holder, event: 'transactionid' });
      // Its own row is still free: nothing is locked or written ahead of the lowest party's row.
      expect((await app.transaction((tx) => row(tx, s.high, 'for update skip locked'))).rows).toHaveLength(1);
    } finally {
      gate.release();
    }
    await held;
    expect(await set).toBe(true);
    expect(await s.tokenOf(s.high)).toBe('ExponentPushToken[high]');
  });
}, 30_000);
