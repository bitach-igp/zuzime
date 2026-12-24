// T-1816 (REQ-AUTH-008): an admin's unlink against a sign-in through the same link, on two real connections as `club_app`. The first side is
// held behind its own write and the second is seen to wait on it, so the order is forced and not timed: after the unlink has answered, no
// session of the member is live. PGlite is one connection and cannot show it. Runs only when TEST_PG_URL and TEST_PG_URL_APP name a migrated
// Postgres 16 (CI's `postgres` job).
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { createMetrics, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, type OrgIdPPort } from '@zuz/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unlinkStaffSso } from '../admin/institutions.ts';
import { AuditService } from '../audit/service.ts';
import { MemoryAuthEvents } from '../auth/auth-events.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey, TokenService } from '../auth/tokens.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { StaffIdpLinks } from './staff-idp-link.ts';
import { StaffSso } from './staff-sso.ts';
import { InstitutionTeam } from './team.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const ADMIN = { partyId: uuidv7(), role: 'admin' };

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};

run('an unlink and a sign-in through the link take turns (T-1816, TST-AUTH-008)', { timeout: 30_000 }, () => {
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

  /** A linked staff member with one live session and a sign-in that has reached the exchange; the two sides stop as `world` is told. */
  async function world(holds: 'sign-in' | 'unlink', marker: string) {
    const [entered, gate] = [deferred(), deferred()];
    let armed = false;
    const names = roundNames('t1816', 'holder', 'waiter');
    const key = await generateSigningKey();
    const clock = fixedClock();
    const now = clock.now();
    const held = side(names.holder, async (sql) => (armed && sql.includes(marker) ? ((armed = false), entered.release(), gate.p) : undefined));
    const boot = (db: Database) => {
      const audit = new AuditService(db);
      const identity = new PostgresIdentityRepository(db, pii);
      return { db, audit, identity, links: new StaffIdpLinks({ db, audit }), tokens: new TokenService(identity, key, { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock }) };
    };
    const [signer, unlinker] = holds === 'sign-in' ? [boot(held), boot(side(names.waiter))] : [boot(side(names.waiter)), boot(held)];

    const [inst, party, subject] = [uuidv7(), randomUUID(), `idp-t1816-${randomBytes(6).toString('hex')}`];
    await admin.query(`insert into org.institution (id, name, market) values ($1, 'T-1816 Yeshiva', 'IL')`, [inst]);
    await signer.identity.createUser({ partyId: party, phone: `+97250${randomInt(1_000_000, 9_999_999)}${randomInt(100, 999)}`, status: 'active', roles: ['member', 'org_staff'], createdAt: now.toISOString() });
    await admin.query(`insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'staff', true)`, [party, inst]);
    await signer.links.link(inst, subject, party, { actorId: party, actorRole: 'org_staff' }, now);
    await signer.tokens.issue({ partyId: party, deviceId: 'phone' });

    const port = { startSso: async (_o: string, o: { state: string }) => ({ url: `https://idp.example/?state=${o.state}` }), handleCallback: async () => ({ orgId: inst, subject, email: '', displayName: '', groups: [] }) } as unknown as OrgIdPPort;
    // The exchange has read the link and is about to write its session: it stops here until `issuing.go` when `issuing.stop` is set.
    const issuing = { stop: false, at: deferred(), go: deferred() };
    const issue: TokenService['issue'] = async (input, confirm) => {
      if (issuing.stop) {
        issuing.at.release();
        await issuing.go.p;
      }
      return signer.tokens.issue(input, confirm);
    };
    const team = new InstitutionTeam({ db: signer.db, identity: signer.identity, approvals: undefined as never, audit: signer.audit, notify: undefined as never, webLinks: undefined as never });
    const sso = new StaffSso({ db: signer.db, flags: { isOn: async () => true, keys: () => [] }, identity: signer.identity, events: new MemoryAuthEvents(), tokens: { issue }, links: signer.links, team, port: () => port, configured: () => true, orgs: { [inst]: {} }, consoleUrl: 'https://console.zuz.example/sso', callbackUrl: 'https://api.zuz.example/v1/sso/callback', metrics: createMetrics({ write: () => undefined }), floorMs: 0 });
    const verifier = randomBytes(32).toString('base64url');
    const s = await sso.startSignIn(inst, { deviceId: 'web', challenge: createHash('sha256').update(verifier).digest('base64url') }, now);
    const code = (await sso.callback({ code: 'c', state: s.body.state }, s.setCookie.split(';')[0], now)).location.split('#code=')[1]!;

    const signIn = () => sso.exchange({ code, verifier }, now);
    const unlink = (audit: Pick<AuditService, 'record'> = unlinker.audit) => unlinkStaffSso({ ...unlinker, audit }, { institutionId: inst, partyId: party, reason: 'Not expected' }, ADMIN, now);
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
    // Sorted: the sessions share one clock time, so the list's own order falls to their random ids.
    const reasons = async () => (await signer.identity.listSessions(party)).map((x) => x.revokedReason ?? 'live').sort();
    const audited = async () => (await admin.query<{ payload: unknown }>(`select payload from audit.entry where action = 'institution.staff.sessions_ended' and subject = $1`, [party])).rows.map((r) => r.payload);
    const issueAgain = () => signer.tokens.issue({ partyId: party, deviceId: 'phone' });
    return { signIn, unlink, race, reasons, issuing, audited, issueAgain, inst, audit: unlinker.audit };
  }

  it('the sign-in first, its session written and not committed: the unlink waits for it and ends that session too', async () => {
    const w = await world('sign-in', 'insert into identity.session ');
    const [signIn, unlink] = await w.race(w.signIn, () => w.unlink(), 'identity.user_account%for update');
    expect(signIn.status).toBe('fulfilled');
    expect(unlink).toMatchObject({ status: 'fulfilled', value: { unlinked: true, sessionsRevoked: 2 } });
    expect(await w.reasons()).toEqual(['idp_unlink', 'idp_unlink']);
  });

  it('the sign-in has read the live link, then the unlink, its revocation written and not committed: the sign-in waits, reads the ended link and is refused', async () => {
    const w = await world('unlink', 'update identity.session set revoked_at');
    w.issuing.stop = true;
    const started = w.signIn();
    started.catch(() => undefined);
    await Promise.race([w.issuing.at.p, started]);
    const goOn = () => (w.issuing.go.release(), started);
    const [unlink, signIn] = await w.race(() => w.unlink(), goOn, 'identity.user_account%for share');
    expect(unlink).toMatchObject({ status: 'fulfilled', value: { unlinked: true, sessionsRevoked: 1 } });
    expect(signIn).toMatchObject({ status: 'rejected', reason: { code: 'UNAUTHENTICATED' } });
    expect(await w.reasons()).toEqual(['idp_unlink']);
  });

  it('a repeat that ends sessions commits its audit row with them: a failure behind the row leaves neither', async () => {
    const w = await world('unlink', 'no statement');
    await w.unlink();
    await w.issueAgain();
    const failsBehind: Pick<AuditService, 'record'> = { record: async (...a) => (await w.audit.record(...a), Promise.reject(new Error('behind the row'))) };
    await expect(w.unlink(failsBehind)).rejects.toThrow('behind the row');
    expect([await w.reasons(), await w.audited()]).toEqual([['idp_unlink', 'live'], []]);
    expect(await w.unlink()).toEqual({ unlinked: false, sessionsRevoked: 1 });
    expect([await w.reasons(), await w.audited()]).toEqual([['idp_unlink', 'idp_unlink'], [{ institutionId: w.inst, sessions: 1 }]]);
  });
});

// T-2110: the completion of a link against an unlink, in both orders.
run('an unlink and the completion of a link take turns (T-2110, TST-AUTH-008)', { timeout: 30_000 }, () => {
  let pool: PgDatabase;
  let admin: PgDatabase;
  beforeAll(() => void ((pool = createPgDatabase(appUrl!, { max: 6 })), (admin = createPgDatabase(url!, { max: 2 }))));
  afterAll(async () => {
    await pool.close();
    await admin.close();
  });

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

  /** A member with a live session and no live link, active staff unless `invited` (they then hold a pending invite); `holds` stops behind `marker`. */
  async function world(holds: 'completion' | 'unlink', marker: string, invited = false) {
    const [entered, gate] = [deferred(), deferred()];
    let armed = false;
    const names = roundNames('t2110', 'holder', 'waiter');
    const key = await generateSigningKey();
    const clock = fixedClock();
    const now = clock.now();
    const held = side(names.holder, async (sql) => (armed && sql.includes(marker) ? ((armed = false), entered.release(), gate.p) : undefined));
    // A transaction about to open stops at its pause until `go` when `stop` is set. `opening`: the completion's, after its first reads.
    // `ending`: the unlink's second step, after the first has committed.
    const pause = () => ({ stop: false, at: deferred(), go: deferred() });
    const [opening, ending] = [pause(), pause()];
    const paused = (db: Database, at: ReturnType<typeof pause>): Database => ({
      query: (t, p) => db.query(t, p),
      transaction: async (fn) => {
        if (at.stop) {
          at.stop = false;
          at.at.release();
          await at.go.p;
        }
        return db.transaction(fn);
      },
    });
    /** `identityDb` carries the identity store's transactions: the completion's write, and the unlink's second step. */
    const boot = (db: Database, identityDb: Database = db) => {
      const audit = new AuditService(db);
      const identity = new PostgresIdentityRepository(identityDb, pii);
      return { db, audit, identity, links: new StaffIdpLinks({ db, audit }), tokens: new TokenService(identity, key, { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock }) };
    };
    const [completionDb, unlinkDb] = holds === 'completion' ? [held, side(names.waiter)] : [side(names.waiter), held];
    const completer = boot(completionDb, paused(completionDb, opening));
    const unlinker = boot(unlinkDb, paused(unlinkDb, ending));

    const [inst, party, subject] = [uuidv7(), randomUUID(), `idp-t2110-${randomBytes(6).toString('hex')}`];
    await admin.query(`insert into org.institution (id, name, market) values ($1, 'T-2110 Yeshiva', 'IL')`, [inst]);
    await completer.identity.createUser({ partyId: party, phone: `+97250${randomInt(1_000_000, 9_999_999)}${randomInt(100, 999)}`, status: 'active', roles: ['member', 'org_staff'], createdAt: now.toISOString() });
    if (!invited) await admin.query(`insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'staff', true)`, [party, inst]);
    const token = randomBytes(24).toString('base64url');
    const sha = (v: string) => createHash('sha256').update(v).digest('hex');
    if (invited) {
      const id = uuidv7(now);
      await admin.query(
        `insert into org.staff_invite (id, institution_id, idempotency_key, role, channel, recipient_hash, token_hash, invited_by, sent_at, expires_at) values ($1, $2, $3, 'staff', 'email', $4, $5, $6, $7, $8)`,
        [id, inst, `t2110-${id}`, sha(party), sha(token), ADMIN.partyId, now, new Date(now.getTime() + 86_400_000)],
      );
    }
    const session = await completer.tokens.issue({ partyId: party, deviceId: 'console' });
    const { sessionId } = await completer.tokens.verifyAccess(session.accessToken);
    const actor = { actorId: party, actorRole: 'org_staff' };
    const linkAs = (s: string) => unlinker.links.link(inst, s, party, actor, now);
    const endLink = () => unlinker.links.unlinkParty(inst, party, actor, now, 'Not expected');

    const port = { startSso: async (_o: string, o: { state: string }) => ({ url: `https://idp.example/?state=${o.state}` }), handleCallback: async () => ({ orgId: inst, subject, email: '', displayName: '', groups: [] }) } as unknown as OrgIdPPort;
    const team = new InstitutionTeam({ db: completer.db, identity: completer.identity, approvals: undefined as never, audit: completer.audit, notify: undefined as never, webLinks: undefined as never });
    const sso = new StaffSso({ db: completer.db, flags: { isOn: async () => true, keys: () => [] }, identity: completer.identity, events: new MemoryAuthEvents(), tokens: completer.tokens, links: completer.links, team, port: () => port, configured: () => true, orgs: { [inst]: {} }, consoleUrl: 'https://console.zuz.example/sso', callbackUrl: 'https://api.zuz.example/v1/sso/callback', metrics: createMetrics({ write: () => undefined }), floorMs: 0 });
    /** A link start, made now; what runs its completion. */
    const start = async () => {
      const s = await sso.startLink({ partyId: party, sessionId, deviceId: 'console' }, inst, { challenge: createHash('sha256').update(randomBytes(32)).digest('base64url'), ...(invited ? { inviteToken: token } : {}) }, now);
      return async () => (await sso.callback({ code: 'c', state: s.body.state }, s.setCookie.split(';')[0], now)).location.split('#')[1]!;
    };
    const unlink = () => unlinkStaffSso(unlinker, { institutionId: inst, partyId: party, reason: 'Not expected' }, ADMIN, now);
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
    const liveLinks = async () => (await admin.query('select 1 from org.staff_idp_link where party_id = $1 and unlinked_at is null', [party])).rowCount;
    const liveSessions = async () => (await completer.identity.listSessions(party)).filter((s) => !s.revokedAt).length;
    const audits = async (action: string) => (await admin.query('select 1 from audit.entry where action = $1 and subject = $2', [action, party])).rowCount;
    const written = async () => [(await admin.query('select 1 from org.staff_invite_acceptance where party_id = $1', [party])).rowCount, (await admin.query('select 1 from org.staff where party_id = $1', [party])).rowCount];
    /** Another active staff member of the institution, linked to this world's subject; what ends that link, on the unlink's side. */
    const linkedToAnother = async () => {
      const other = randomUUID();
      await admin.query(`insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'staff', true)`, [other, inst]);
      await completer.links.link(inst, subject, other, actor, now);
      return () => unlinker.links.unlinkParty(inst, other, actor, now, 'Not expected');
    };
    /** Arms the barrier for `x` and starts it; answers once it stands behind the marker, or has ended. */
    const stopped = async <X,>(x: () => Promise<X>) => {
      armed = true;
      const running = x();
      running.catch(() => undefined);
      await Promise.race([entered.p, running]);
      return { running };
    };
    const waits = (like: string) => waitForLockWait(admin, { like: `%${like}%`, waiter: names.waiter, holder: names.holder });
    return { start, unlink, race, stopped, waits, release: gate.release, opening, ending, linkAs, endLink, linkedToAnother, subject, liveLinks, liveSessions, audits, written };
  }

  const LINK_KEY = 'pg_advisory_xact_lock($1::bigint)';

  it.each(['never linked before', 'linked and unlinked before'] as const)('a completion first, its link written and not committed (%s): the unlink waits for it, then ends the link and the sessions', async (history) => {
    const w = await world('completion', 'insert into org.staff_idp_link');
    if (history === 'linked and unlinked before') {
      await w.linkAs(`${w.subject}-earlier`);
      await w.endLink();
    }
    const complete = await w.start();
    const [completed, unlinked] = await w.race(complete, w.unlink, LINK_KEY);
    expect(completed).toMatchObject({ status: 'fulfilled', value: expect.stringMatching(/^code=/) as string });
    expect(unlinked).toMatchObject({ status: 'fulfilled', value: { unlinked: true, sessionsRevoked: 1 } });
    expect([await w.liveLinks(), await w.liveSessions()]).toEqual([0, 0]);
  });

  it('an unlink first, its link end written and not committed: the completion of an earlier start waits for it and links nothing', async () => {
    const w = await world('unlink', 'update org.staff_idp_link set unlinked_at');
    const complete = await w.start();
    w.opening.stop = true;
    const started = complete();
    started.catch(() => undefined);
    await Promise.race([w.opening.at.p, started]);
    // Another start of the same person links them, and the admin ends that link.
    await w.linkAs(`${w.subject}-other`);
    const [unlinked, completed] = await w.race(w.unlink, () => (w.opening.go.release(), started), LINK_KEY);
    expect(unlinked).toMatchObject({ status: 'fulfilled', value: { unlinked: true } });
    expect(completed).toEqual({ status: 'fulfilled', value: 'error=refused' });
    expect([await w.liveLinks(), await w.liveSessions()]).toEqual([0, 0]);
  });

  // The completion waits for the unlink's first step, links, and only then the second step runs.
  it('an unlink of a link ended earlier, a completion waiting on its first step: the second step ends the link the completion then writes', async () => {
    const w = await world('unlink', 'update org.staff_idp_link set unlinked_at');
    await w.linkAs(`${w.subject}-earlier`);
    await w.endLink();
    const complete = await w.start();
    w.opening.stop = true;
    const started = complete();
    started.catch(() => undefined);
    await Promise.race([w.opening.at.p, started]);
    w.ending.stop = true;
    void started.finally(w.ending.go.release).catch(() => undefined);
    const [unlinked, completed] = await w.race(w.unlink, () => (w.opening.go.release(), started), LINK_KEY);
    expect(completed).toMatchObject({ status: 'fulfilled', value: expect.stringMatching(/^code=/) as string });
    expect(unlinked).toMatchObject({ status: 'fulfilled', value: { unlinked: true, sessionsRevoked: 1 } });
    expect([await w.liveLinks(), await w.liveSessions()]).toEqual([0, 0]);
    expect([await w.audits('institution.staff.idp_unlink'), await w.audits('institution.staff.sessions_ended')]).toEqual([2, 0]);
  });

  it("the unlink's second step takes the party's link key before the account row: it waits for a completion that is writing, then ends its link", async () => {
    const w = await world('completion', 'insert into org.staff_idp_link');
    await w.linkAs(`${w.subject}-earlier`);
    await w.endLink();
    const complete = await w.start();
    w.ending.stop = true;
    const unlinking = w.unlink();
    unlinking.catch(() => undefined);
    await Promise.race([w.ending.at.p, unlinking]);
    const [completed, unlinked] = await w.race(complete, () => (w.ending.go.release(), unlinking), LINK_KEY);
    expect(completed).toMatchObject({ status: 'fulfilled', value: expect.stringMatching(/^code=/) as string });
    expect(unlinked).toMatchObject({ status: 'fulfilled', value: { unlinked: true, sessionsRevoked: 1 } });
    expect([await w.liveLinks(), await w.liveSessions()]).toEqual([0, 0]);
  });

  it('a subject linked to another person since the first reads, that link being ended: an invite completion is refused and neither side fails on the other', async () => {
    const w = await world('unlink', 'update org.staff_idp_link set unlinked_at', true);
    const complete = await w.start();
    w.opening.stop = true;
    const started = complete();
    started.catch(() => undefined);
    await Promise.race([w.opening.at.p, started]);
    const { running: ending } = await w.stopped(await w.linkedToAnother());
    w.opening.go.release();
    // The completion answers while the other link's end is still open; were it to wait on that row, the barrier is opened all the same.
    await Promise.race([started, w.waits('insert into org.staff_idp_link')]).catch(() => undefined);
    w.release();
    expect(await Promise.allSettled([ending, started])).toMatchObject([{ status: 'fulfilled', value: true }, { status: 'fulfilled', value: 'error=refused' }]);
    expect(await w.written()).toEqual([0, 0]);
  });
});
