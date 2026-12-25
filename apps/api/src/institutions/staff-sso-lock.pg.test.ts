// T-1131 on real Postgres (REQ-AUTH-008): two SSO link completions for ONE IdP subject, one through an invite (accept, then link) and one by
// active staff (link only), race each other. Before T-1131 the invite path took the audit chain lock (the grant's audit row) before the link
// row, and the staff path the link row before the audit lock: 40P01 on some rounds. PGlite is one connection and cannot show it. Runs only when
// TEST_PG_URL names a migrated Postgres 16 (CI's pg suite; see handoff/desktop/T-1131-sso-lock-order.md); elsewhere it is skipped.
// It also measures how long a link transaction holds the audit chain lock while link completions and sign-ins run concurrently (item 3).
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMetrics, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, OrgIdPSimulator, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type OrgIdPPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { AuditService } from '../audit/service.ts';
import { MemoryAuthEvents } from '../auth/auth-events.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { signUpPhone } from '../test-social.ts';
import { StaffIdpLinks } from './staff-idp-link.ts';
import { StaffSso, type StaffSsoDeps } from './staff-sso.ts';
import { InstitutionTeam, type TeamDeps } from './team.ts';

const url = process.env['TEST_PG_URL'];
const run = url ? describe : describe.skip;

const NOW = new Date('2026-12-07T10:00:00Z');
const INST = uuidv7(NOW);
const ADMIN = uuidv7(NOW);
const CONSOLE = 'https://console.zuz.example/sso';
const ROUNDS = 120;
const PARALLEL = 4;
const SIGN_INS_PER_BATCH = 4;
const AUDIT_LOCK_SQL = 'pg_advisory_xact_lock($1::int, $2::int)';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const pair = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};
const quantile = (xs: number[], q: number): number => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))] ?? 0;

run('staff SSO link completion on real Postgres: one lock order, no deadlock (T-1131)', () => {
  let pool: PgDatabase;
  let sso: StaffSso;
  let links: StaffIdpLinks;
  /** Every Postgres error code a transaction ended with, and how long each transaction that took the audit chain lock held it (lock granted to commit or rollback). */
  const txErrors: string[] = [];
  const holds: number[] = [];
  const sessions = new Map<string, string>();
  const roles = new Map<string, string[]>();
  const log: string[] = [];

  /** The pool, with each transaction observed: the moment the audit chain lock is granted, the end, and the error code it failed with. */
  const observed = (base: PgDatabase): Database => ({
    query: (t, p) => base.query(t, p),
    transaction: async <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> => {
      let granted: number | undefined;
      try {
        return await base.transaction((raw) =>
          fn({
            query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
              const r = await raw.query<R>(t, p);
              if (granted === undefined && t.includes(AUDIT_LOCK_SQL)) granted = performance.now();
              return r;
            },
          }),
        );
      } catch (e) {
        txErrors.push(String((e as { code?: unknown }).code ?? 'none'));
        throw e;
      } finally {
        if (granted !== undefined) holds.push(performance.now() - granted);
      }
    },
  });

  const identity: StaffSsoDeps['identity'] & TeamDeps['identity'] & Pick<IdentityRepository, 'shareUser'> = {
    findSession: async (id) => (sessions.has(id) ? ({ sessionId: id, partyId: sessions.get(id)!, revokedAt: undefined } as never) : undefined),
    findUser: async (partyId) => ({ partyId, status: 'active', roles: roles.get(partyId) ?? ['member'] }) as never,
    setUserRoles: async (partyId, r) => void roles.set(partyId, [...r]),
    listDevices: async () => [],
    upsertDevice: async () => ({ isNew: false }),
    shareUser: async (partyId: string) => identity.findUser(partyId),
    getRestriction: async () => undefined,
    withTransaction: async (fn) => fn(identity as unknown as IdentityRepository, undefined),
  };
  // A stand-in IdP: the code is the subject, always of this institution.
  const port = {
    startSso: async (_org: string, o: { state: string }) => ({ url: `https://idp.example/authorize?state=${o.state}` }),
    handleCallback: async (q: { code: string }) => ({ orgId: INST, subject: q.code, email: '', displayName: '', groups: [] }),
  } as unknown as OrgIdPPort;

  const session = (party: string): string => {
    const id = uuidv7();
    sessions.set(id, party);
    return id;
  };
  const invitee = async (): Promise<{ party: string; token: string }> => {
    const party = uuidv7();
    const token = randomBytes(24).toString('base64url');
    const id = uuidv7(NOW);
    await pool.query(
      `insert into org.staff_invite (id, institution_id, idempotency_key, role, channel, recipient_hash, token_hash, invited_by, sent_at, expires_at) values ($1, $2, $3, 'staff', 'email', $4, $5, $6, $7, $8)`,
      [id, INST, `t1131-${id}`, sha(party), sha(token), ADMIN, NOW, new Date(NOW.getTime() + 86_400_000)],
    );
    return { party, token };
  };
  const staffer = async (): Promise<string> => {
    const party = uuidv7();
    await pool.query(`insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'staff', true)`, [party, INST]);
    roles.set(party, ['member', 'org_staff']);
    return party;
  };
  const linkStart = async (svc: StaffSso, party: string, inviteToken?: string) => {
    const s = await svc.startLink({ partyId: party, sessionId: session(party), deviceId: 'web' }, INST, { challenge: pair().challenge, ...(inviteToken ? { inviteToken } : {}) }, NOW);
    return { state: s.body.state, cookie: s.setCookie.split(';')[0]! };
  };
  const callback = async (svc: StaffSso, subject: string, s: { state: string; cookie: string }): Promise<string> => (await svc.callback({ code: subject, state: s.state }, s.cookie, NOW)).location.split('#')[1]!;
  const liveLinks = async (subject: string): Promise<string[]> => (await pool.query<{ party_id: string }>('select party_id from org.staff_idp_link where institution_id = $1 and idp_subject = $2 and unlinked_at is null', [INST, subject])).rows.map((r) => r.party_id);

  const build = (over: Partial<StaffSsoDeps> = {}): StaffSso => {
    const db = observed(pool);
    const audit = new AuditService(db);
    links = new StaffIdpLinks({ db, audit });
    // Only `staff` invites here: approvals and notify are never reached.
    const team = new InstitutionTeam({ db, identity, approvals: undefined as never, audit, notify: undefined as never, webLinks: undefined as never });
    return new StaffSso({ db, flags: { isOn: async () => true, keys: () => [] }, identity, events: new MemoryAuthEvents(), tokens: { issue: async () => ({}) as never }, links, team, port: () => port, configured: () => true, orgs: { [INST]: {} }, consoleUrl: CONSOLE, callbackUrl: 'https://api.zuz.example/v1/sso/callback', metrics: createMetrics({ write: () => undefined }), log: (l) => log.push(l), floorMs: 0, ...over });
  };

  beforeAll(async () => {
    pool = createPgDatabase(url!, { max: 24 });
    await pool.query(`insert into org.institution (id, name, market) values ($1, 'T-1131 Yeshiva', 'IL')`, [INST]);
    sso = build();
  });
  afterAll(async () => pool.close());

  it(`${ROUNDS} rounds of an invite link and a staff link racing for one subject (with sign-ins alongside): zero 40P01, one winner and one uniform refusal each round`, async () => {
    // A linked staff member whose sign-ins run alongside every batch.
    const signer = await staffer();
    await links.link(INST, 'idp-t1131-signer', signer, { actorId: ADMIN, actorRole: 'system' }, NOW);
    txErrors.length = 0;
    holds.length = 0;
    const outcomes: string[][] = [];
    for (let b = 0; b < ROUNDS / PARALLEL; b += 1) {
      const rounds = await Promise.all(
        Array.from({ length: PARALLEL }, async (_, i) => {
          const subject = `idp-t1131-race-${b}-${i}-${randomBytes(6).toString('hex')}`;
          const inv = await invitee();
          const stf = await staffer();
          return { subject, inv, stf, a: await linkStart(sso, inv.party, inv.token), s: await linkStart(sso, stf) };
        }),
      );
      const signIns = await Promise.all(
        Array.from({ length: SIGN_INS_PER_BATCH }, async () => {
          const s = await sso.startSignIn(INST, { deviceId: 'web-signer', challenge: pair().challenge }, NOW);
          return { state: s.body.state, cookie: s.setCookie.split(';')[0]! };
        }),
      );
      const [races, signed] = await Promise.all([
        Promise.all(rounds.map(async (r) => ({ r, out: await Promise.all([callback(sso, r.subject, r.a), callback(sso, r.subject, r.s)]) }))),
        Promise.all(signIns.map((s) => callback(sso, 'idp-t1131-signer', s))),
      ]);
      for (const f of signed) expect(f).toMatch(/^code=/);
      for (const { r, out } of races) {
        outcomes.push(out);
        // Exactly one of the two linked, and the live link points at the winner; the loser got the uniform refusal, never `unavailable`.
        expect(out.filter((f) => f.startsWith('code=')), JSON.stringify(out)).toHaveLength(1);
        expect(out.filter((f) => f === 'error=refused'), JSON.stringify(out)).toHaveLength(1);
        expect(await liveLinks(r.subject)).toEqual([out[0]!.startsWith('code=') ? r.inv.party : r.stf]);
      }
    }
    expect(outcomes).toHaveLength(ROUNDS);
    expect(txErrors.filter((c) => c === '40P01')).toEqual([]);
    expect(log.filter((l) => l.includes('staff.sso_callback_internal'))).toEqual([]);
    // Item 3: the audit chain lock's hold time in a link transaction under this load. Reported, and bounded loosely so a shared CI box cannot flake it.
    const p50 = quantile(holds, 0.5);
    const p95 = quantile(holds, 0.95);
    const max = Math.max(...holds);
    console.info(`T-1131 audit chain lock hold (ms) over ${holds.length} link transactions: p50 ${p50.toFixed(2)}, p95 ${p95.toFixed(2)}, max ${max.toFixed(2)}`);
    expect(holds.length).toBeGreaterThanOrEqual(ROUNDS);
    expect(p95).toBeLessThan(500);
  }, 300_000);

  it('a real not-null violation (23502) inside the link transaction is an internal error (`unavailable`), not the refusal, and nothing is written', async () => {
    const inv = await invitee();
    const subject = `idp-t1131-23502-${randomBytes(6).toString('hex')}`;
    const broken = build({
      links: {
        find: (...a) => links.find(...a),
        link: async (...a) => {
          await a[5]!.query(`insert into org.staff_idp_link (id, institution_id, idp_subject, party_id, linked_at) values ($1, $2, null, $3, $4)`, [uuidv7(), INST, a[2], NOW]);
          return links.link(...a);
        },
      },
    });
    const s = await linkStart(broken, inv.party, inv.token);
    txErrors.length = 0;
    expect(await callback(broken, subject, s)).toBe('error=unavailable');
    expect(txErrors).toEqual(['23502']);
    expect(await liveLinks(subject)).toEqual([]);
    expect((await pool.query('select 1 from org.staff where party_id = $1', [inv.party])).rowCount).toBe(0);
    expect((await pool.query('select 1 from org.staff_invite_acceptance where party_id = $1', [inv.party])).rowCount).toBe(0);
  });
});

// T-2110: the completion of a link, and a sign-in through one, against what ends a session, closes an account or removes the person, on two
// real connections as `club_app`. The first side is held behind its own write and the second is seen to wait on it.
const appUrl = process.env['TEST_PG_URL_APP'];
const runAsApp = url && appUrl ? describe : describe.skip;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};

runAsApp('a staff SSO link and sign-in take turns with a sign-out, a recovery, a closure and a directory removal (T-2110, TST-AUTH-008)', { timeout: 30_000 }, () => {
  let pool: PgDatabase;
  let admin: PgDatabase;
  beforeAll(() => void ((pool = createPgDatabase(appUrl!, { max: 8 })), (admin = createPgDatabase(url!, { max: 2 }))));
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
  const LINK_WRITTEN = 'insert into org.staff_idp_link';
  const HOLD_SET = 'insert into identity.restriction';
  const CLOSED = "update identity.user_account set status = 'closed'";
  const SESSION_ENDED = 'update identity.session set revoked_at';
  const SESSION_WRITTEN = 'insert into identity.session ';
  // The statement the second side waits in.
  const USER_SHARE = 'identity.user_account%for share';
  const USER_LOCK = 'identity.user_account%for update';
  const SESSION_SHARE = 'identity.session%for share';
  const LINK_KEY = 'pg_advisory_xact_lock($1::bigint)';

  /** Two instances of the app, `holder` stopping behind `marker`, and one institution. */
  async function world(marker: string) {
    const [entered, gate] = [deferred(), deferred()];
    let armed = false;
    const names = roundNames('t2110', 'holder', 'waiter');
    const clock = fixedClock();
    const host = new SimulatorHost(clock as AdvanceableClock);
    freshSimulatorIds([host]);
    const inst = uuidv7();
    host.simulators['org-idp'] = new OrgIdPSimulator(host.clock, [inst]);
    const signingKey = await generateSigningKey();
    const boot = (db: Database): App =>
      createApp({ db, registry: host.registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => clock.now(), flags: new StaticFlags(undefined, { 'auth.orgSso': true }), pii, identity: new PostgresIdentityRepository(db, pii), orgIdp: { orgs: { [inst]: { scimBearer: 'scim' } }, consoleUrl: 'https://console.zuz.example/sso', callbackUrl: 'https://api.zuz.example/v1/sso/callback', callbackFloorMs: 0 } });
    const holder = boot(side(names.holder, async (sql) => (armed && sql.includes(marker) ? ((armed = false), entered.release(), gate.p) : undefined)));
    const waiter = boot(side(names.waiter));
    const { identity, tokens } = waiter.services;
    await admin.query(`insert into org.institution (id, name, market) values ($1, 'T-2110 Yeshiva', 'IL')`, [inst]);

    /** A new member who is active staff here, with a session whose refresh token and id the test holds. */
    const staffMember = async () => {
      const phone = `+97250${randomInt(1_000_000, 9_999_999)}`;
      const { partyId } = await signUpPhone(waiter, phone, 'phone-1');
      await admin.query(`insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'staff', true)`, [partyId, inst]);
      await identity.setUserRoles(partyId, ['member', 'org_staff']);
      const pair = await tokens.issue({ partyId, deviceId: 'console' });
      const { sessionId } = await tokens.verifyAccess(pair.accessToken);
      return { partyId, phone, sessionId, refreshToken: pair.refreshToken };
    };
    type Member = Awaited<ReturnType<typeof staffMember>>;
    const subject = `idp-t2110-${randomBytes(6).toString('hex')}`;
    const idpCode = `ok:${subject}:staff@example.com`;
    const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

    /** A new member, not staff, with a session and a staff invite to this institution. */
    const invitee = async () => {
      const phone = `+97250${randomInt(1_000_000, 9_999_999)}`;
      const { partyId } = await signUpPhone(waiter, phone, 'phone-1');
      const pair = await tokens.issue({ partyId, deviceId: 'console' });
      const { sessionId } = await tokens.verifyAccess(pair.accessToken);
      const inviteToken = randomBytes(24).toString('base64url');
      await admin.query(
        `insert into org.staff_invite (id, institution_id, idempotency_key, role, channel, recipient_hash, token_hash, invited_by, sent_at, expires_at) values ($1, $2, $3, 'staff', 'email', $4, $5, $6, $7, $8)`,
        [uuidv7(), inst, `t2121-${inviteToken}`, sha(partyId), sha(inviteToken), ADMIN, clock.now(), new Date(clock.now().getTime() + 86_400_000)],
      );
      return { partyId, phone, sessionId, refreshToken: pair.refreshToken, inviteToken };
    };

    /** A link start of `m` (with its invite, if it holds one), and its completion on `app`: the fragment the console gets. */
    const completion = async (app: App, m: Member & { inviteToken?: string }) => {
      const s = await waiter.services.staffSso.startLink({ partyId: m.partyId, sessionId: m.sessionId, deviceId: 'console' }, inst, { challenge: challengeOf(randomBytes(32).toString('base64url')), ...(m.inviteToken ? { inviteToken: m.inviteToken } : {}) }, clock.now());
      return async () => (await app.services.staffSso.callback({ code: idpCode, state: s.body.state }, s.setCookie.split(';')[0], clock.now())).location.split('#')[1]!;
    };
    /** A linked member's sign-in on `app`, up to its one-time code: what redeems it. */
    const signIn = async (app: App) => {
      const verifier = randomBytes(32).toString('base64url');
      const s = await waiter.services.staffSso.startSignIn(inst, { deviceId: 'console-sso', challenge: challengeOf(verifier) }, clock.now());
      const code = (await waiter.services.staffSso.callback({ code: idpCode, state: s.body.state }, s.setCookie.split(';')[0], clock.now())).location.split('#code=')[1]!;
      return () => app.services.staffSso.exchange({ code, verifier }, clock.now());
    };
    const link = (m: Member) => new StaffIdpLinks({ db: pool, audit: waiter.services.audit }).link(inst, subject, m.partyId, { actorId: m.partyId, actorRole: 'org_staff' }, clock.now());
    const removal = (app: App) => () => app.services.deprovision!.remove(inst, subject, `evt-${subject}`, clock.now(), { reason: 'Directory event' });

    type End = (app: App, m: Member) => Promise<() => Promise<unknown>>;
    const ends: Record<'signOut' | 'recovery' | 'closure' | 'sessionEnd', End> = {
      signOut: async (app: App, m: Member) => () => app.services.tokens.signOut(m.refreshToken),
      recovery: async (app: App, m: Member) => {
        const { otpId } = await app.services.otp.start({ phone: m.phone, locale: 'en' });
        const input = { otpSessionToken: (await app.services.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'recovery' })).otpSessionToken!, deviceId: 'phone-new', deviceName: 'new' };
        const response = await new SimPasskeyDevice().register((await app.services.recovery.recover(input)).options!);
        return () => app.services.recovery.recover({ ...input, response });
      },
      closure: async (app: App, m: Member) => () => app.services.closure.close(m.partyId, clock.now()),
      sessionEnd: async (app: App, m: Member) => () => app.services.identity.withTransaction((tx) => tx.revokeSession(m.sessionId, 'revoked', clock.now().toISOString())),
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
    const liveLinks = async (partyId: string) => (await admin.query('select 1 from org.staff_idp_link where party_id = $1 and unlinked_at is null', [partyId])).rowCount;
    const liveSessions = async (partyId: string) => (await identity.listSessions(partyId)).filter((s) => !s.revokedAt).length;
    return { holder, waiter, inst, subject, staffMember, invitee, completion, signIn, link, removal, ends, race, liveLinks, liveSessions };
  }

  const done = { status: 'fulfilled' };
  const refused = { status: 'fulfilled', value: 'error=refused' };
  const coded = { status: 'fulfilled', value: expect.stringMatching(/^code=/) as string };

  it.each([
    ['a sign-out', SESSION_ENDED, 'signOut', USER_SHARE],
    ['a recovery', HOLD_SET, 'recovery', USER_SHARE],
    ['a closure', CLOSED, 'closure', USER_SHARE],
    ['the end of the session alone', SESSION_ENDED, 'sessionEnd', SESSION_SHARE],
  ] as const)('%s first: the completion waits for it and links nothing', async (_name, marker, change, like) => {
    const w = await world(marker);
    const m = await w.staffMember();
    const complete = await w.completion(w.waiter, m);
    expect(await w.race(await w.ends[change](w.holder, m), complete, like)).toMatchObject([done, refused]);
    expect(await w.liveLinks(m.partyId)).toBe(0);
  });

  it.each([
    ['a sign-out', 'signOut', USER_LOCK],
    ['a recovery', 'recovery', USER_LOCK],
    ['a closure', 'closure', USER_LOCK],
    ['the end of the session alone', 'sessionEnd', SESSION_ENDED],
  ] as const)('a completion first: %s waits for the link, and then runs', async (_name, change, like) => {
    const w = await world(LINK_WRITTEN);
    const m = await w.staffMember();
    const complete = await w.completion(w.holder, m);
    expect(await w.race(complete, await w.ends[change](w.waiter, m), like)).toMatchObject([coded, done]);
    // A closure ends the link it waited for (T-2121); the others leave it.
    expect(await w.liveLinks(m.partyId)).toBe(change === 'closure' ? 0 : 1);
  });

  /** What an invite and its closure leave: the account, the active staff rows, the live links, the acceptances and the token roles. */
  const left = async (w: Awaited<ReturnType<typeof world>>, partyId: string) => ({
    status: (await w.waiter.services.identity.findUser(partyId))!.status,
    active: (await admin.query('select 1 from org.staff where party_id = $1 and active', [partyId])).rowCount,
    links: await w.liveLinks(partyId),
    accepted: (await admin.query('select 1 from org.staff_invite_acceptance where party_id = $1', [partyId])).rowCount,
    roles: (await w.waiter.services.identity.findUser(partyId))!.roles,
  });

  it('a closure first: the completion of an invite waits for it, and accepts nothing (T-2121)', async () => {
    const w = await world(CLOSED);
    const m = await w.invitee();
    const complete = await w.completion(w.waiter, m);
    expect(await w.race(await w.ends.closure(w.holder, m), complete, USER_SHARE)).toMatchObject([done, refused]);
    expect(await left(w, m.partyId)).toEqual({ status: 'closed', active: 0, links: 0, accepted: 0, roles: ['member'] });
  });

  it('a completion of an invite first: the closure waits for it, then ends the row and the link it made (T-2121)', async () => {
    const w = await world(LINK_WRITTEN);
    const m = await w.invitee();
    const complete = await w.completion(w.holder, m);
    const [completed, closed] = await w.race(complete, await w.ends.closure(w.waiter, m), USER_LOCK);
    expect(closed).toMatchObject(done);
    // The answer is the code, or the failure if the row ended before the completion wrote its role.
    expect(completed).toMatchObject({ status: 'fulfilled', value: expect.stringMatching(/^(code=|error=unavailable)/) as string });
    expect(await left(w, m.partyId)).toEqual({ status: 'closed', active: 0, links: 0, accepted: 1, roles: ['member'] });
  });

  it('two completions of one subject take turns: one links, the other is the uniform refusal, with no deadlock', async () => {
    const w = await world(LINK_WRITTEN);
    const [a, b] = [await w.staffMember(), await w.staffMember()];
    const [first, second] = [await w.completion(w.holder, a), await w.completion(w.waiter, b)];
    expect(await w.race(first, second, LINK_KEY)).toMatchObject([coded, refused]);
    expect([await w.liveLinks(a.partyId), await w.liveLinks(b.partyId)]).toEqual([1, 0]);
  });

  it('a directory removal that arrives while the link is being written waits for it and removes the person', async () => {
    const w = await world(LINK_WRITTEN);
    const m = await w.staffMember();
    const complete = await w.completion(w.holder, m);
    expect(await w.race(complete, w.removal(w.waiter), LINK_KEY)).toMatchObject([coded, { status: 'fulfilled', value: true }]);
    expect([await w.liveLinks(m.partyId), await w.liveSessions(m.partyId)]).toEqual([0, 0]);
  });

  it('a sign-in first, its session written and not committed: the directory removal waits for it and ends that session too', async () => {
    const w = await world(SESSION_WRITTEN);
    const m = await w.staffMember();
    await w.link(m);
    // The token role is already off the account when the session is written, so the removal has nothing to write on the account row.
    const issue = w.holder.services.tokens.issue.bind(w.holder.services.tokens);
    w.holder.services.tokens.issue = async (input, confirm) => {
      await w.waiter.services.identity.setUserRoles(m.partyId, ['member']);
      return issue(input, confirm);
    };
    const signIn = await w.signIn(w.holder);
    expect(await w.race(signIn, w.removal(w.waiter), USER_LOCK)).toMatchObject([done, { status: 'fulfilled', value: true }]);
    expect(await w.liveSessions(m.partyId)).toBe(0);
  });

  it('a directory removal first, its revocation written and not committed: a sign-in that had read the live link waits, reads the ended one and is refused', async () => {
    const w = await world(SESSION_ENDED);
    const m = await w.staffMember();
    await w.link(m);
    const [at, go] = [deferred(), deferred()];
    const issue = w.waiter.services.tokens.issue.bind(w.waiter.services.tokens);
    const signIn = await w.signIn(w.waiter);
    w.waiter.services.tokens.issue = async (input, confirm) => {
      at.release();
      await go.p;
      return issue(input, confirm);
    };
    const started = signIn();
    started.catch(() => undefined);
    await Promise.race([at.p, started]);
    const [removed, signedIn] = await w.race(w.removal(w.holder), () => (go.release(), started), USER_SHARE);
    expect(removed).toMatchObject({ status: 'fulfilled', value: true });
    expect(signedIn).toMatchObject({ status: 'rejected', reason: { code: 'UNAUTHENTICATED' } });
    expect(await w.liveSessions(m.partyId)).toBe(0);
  });
});
