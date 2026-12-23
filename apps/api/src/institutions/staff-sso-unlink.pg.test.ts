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
