// T-2251 (TST-AGT-008, TST-AGT-010; REQ-AGT-008, REQ-AGT-010): a member has one active grant for each assistant, on two real
// connections as `club_app`. Two approvals of one member for one client take turns on the grant's statement, and so do an approval and
// the member's end of that grant. One side is parked while it holds its locks until the other is seen waiting for it. PGlite is one
// connection and cannot overlap them. Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`:
// the services under test) both name a migrated Postgres 16 (CI's `postgres` job). Every party and client is random per run.
import { randomBytes, randomInt } from 'node:crypto';
import { Secret, uuidv7 } from '@zuz/domain';
import { fixedClock } from '@zuz/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../audit/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey, TokenService } from '../auth/tokens.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { ConsentService } from './consent.ts';
import { revokeGrant } from './grants.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;
const NOW = new Date('2026-11-10T09:00:00Z');
const ISSUER = 'https://api.zuz.example';
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
/** Above the waits of a test and its seeding. */
const TEST_MS = 40_000;

/** Parks right after the first statement of its kind ran (its lock granted), until `release`. */
function park(statement: RegExp) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let enter!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  let held = false;
  const after = async (sql: string): Promise<void> => {
    if (held || !statement.test(sql)) return;
    held = true;
    enter();
    await gate;
  };
  return { entered, release, after };
}

/** The pool, each transaction carrying the side's name; a lock that is not granted in time is an error. */
const side = (base: Database, name: string, after?: (sql: string) => Promise<void>): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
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

const GRANTING = /^insert into agent\.grant/;
const GRANTING_LIKE = 'insert into agent.grant%';

run('a member has one active grant for each assistant on real Postgres (T-2251)', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let tokens: TokenService;
  let repo: PostgresIdentityRepository;

  beforeAll(async () => {
    owner = createPgDatabase(url!, { max: 3 });
    appDb = createPgDatabase(appUrl!, { max: 6, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    repo = new PostgresIdentityRepository(appDb, pii);
    tokens = new TokenService(repo, await generateSigningKey(), { issuer: ISSUER, audience: ISSUER, clock: fixedClock(NOW.toISOString()) });
  }, 60_000);
  afterAll(async () => {
    await owner.close();
    await appDb.close();
  });

  const consent = (db: Database) => new ConsentService(db, new AuditService(db), { issuer: ISSUER }, new PostgresIdentityRepository(db, pii));

  /** A signed-in member and an assistant they have not connected. */
  async function world() {
    const partyId = uuidv7();
    await repo.createUser({ partyId, phone: `+999${randomInt(1_000_000_000, 9_999_999_999)}`, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
    const { sessionId } = await tokens.verifyAccess((await tokens.issue({ partyId, roles: ['member'], deviceId: 'phone-1' })).accessToken);
    const clientId = `https://assistant.example/${randomBytes(8).toString('hex')}`;
    await owner.query(`insert into agent.client (client_id, name, metadata, status, fetched_at) values ($1, 'Trip Planner', '{}', 'active', $2)`, [clientId, NOW]);
    /** A request of this assistant for `scope`, and the member's approval of it. */
    const request = async (scope: string) => {
      const id = uuidv7();
      await owner.query(
        `insert into agent.authorization_request (id, client_id, redirect_uri, scopes, state, code_challenge, resource, status, created_at, expires_at)
         values ($1, $2, 'https://assistant.example/cb', $3, 's', repeat('c', 43), 'r', 'pending', $4, $5)`,
        [id, clientId, [scope], NOW, new Date(NOW.getTime() + 600_000)],
      );
      return { id, approve: (db: Database) => consent(db).approve(id, { partyId, sessionId }, [scope], NOW) };
    };
    const grants = async () => (await owner.query<{ id: string; scopes: string[]; status: string }>('select id, scopes, status from agent.grant where party_id = $1 order by created_at, id', [partyId])).rows;
    const grantOf = async (requestId: string) => (await owner.query<{ status: string; grant_id: string | null }>('select status, grant_id from agent.authorization_request where id = $1', [requestId])).rows[0]!;
    const audited = async () => (await owner.query<{ payload: { grantId: string; scopes: string[] } }>(`select payload from audit.entry where action = 'agent.grant.approve' and subject = $1 order by seq`, [partyId])).rows.map((r) => [r.payload.grantId, r.payload.scopes]);
    return { partyId, request, grants, grantOf, audited };
  }

  /**
   * `first` holds its locks after the statement `at`, `second` is seen waiting for it in a statement like `like`; `held` runs while
   * both are stopped there, then both run on.
   */
  async function turns<A, B>(first: (db: Database) => Promise<A>, second: (db: Database) => Promise<B>, at: RegExp, like: string, held: () => Promise<unknown> = async () => undefined) {
    const names = roundNames('t2251', 'first', 'second');
    const p = park(at);
    const one = first(side(appDb, names.first, p.after));
    one.catch(() => undefined);
    let two: Promise<B> | undefined;
    try {
      await Promise.race([p.entered, one]);
      two = second(side(appDb, names.second));
      two.catch(() => undefined);
      await waitForLockWait(owner, { like, waiter: names.second, holder: names.first });
      await held();
    } finally {
      p.release();
      await Promise.allSettled([one, two]);
    }
    return Promise.allSettled([one, two!] as const);
  }
  const DONE = { status: 'fulfilled' };

  it.each(['no grant yet', 'an active grant'])('two approvals at once, with %s: one active grant, both requests point to it, two audit rows, the later scopes', async (start) => {
    const w = await world();
    if (start === 'an active grant') await (await w.request('esim:read')).approve(appDb);
    const before = await w.audited();
    const [a, b] = [await w.request('balances:read'), await w.request('card:freeze')];
    const both = await turns(a.approve, b.approve, GRANTING, GRANTING_LIKE);
    expect(both).toMatchObject([DONE, DONE]);
    const rows = await w.grants();
    expect(rows).toEqual([{ id: rows[0]!.id, scopes: ['card:freeze'], status: 'active' }]);
    for (const r of [a, b]) expect(await w.grantOf(r.id)).toEqual({ status: 'approved', grant_id: rows[0]!.id });
    expect((await w.audited()).slice(before.length)).toEqual([[rows[0]!.id, ['balances:read']], [rows[0]!.id, ['card:freeze']]]);
  });

  it('an approval that rolls back leaves the one waiting behind it to make the grant', async () => {
    const w = await world();
    const [a, b] = [await w.request('balances:read'), await w.request('card:freeze')];
    // The first request is denied while its approval holds the new grant, so that approval finds it decided and rolls back.
    const [first, second] = await turns(a.approve, b.approve, GRANTING, GRANTING_LIKE, () => consent(appDb).deny(a.id, w.partyId, NOW));
    expect(first).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(second).toMatchObject(DONE);
    const rows = await w.grants();
    expect(rows).toEqual([{ id: rows[0]!.id, scopes: ['card:freeze'], status: 'active' }]);
    expect(await w.grantOf(a.id)).toEqual({ status: 'denied', grant_id: null });
    expect(await w.grantOf(b.id)).toEqual({ status: 'approved', grant_id: rows[0]!.id });
    expect(await w.audited()).toEqual([[rows[0]!.id, ['card:freeze']]]);
  });

  /** A connected member, a second request waiting, and the member's end of the grant. */
  async function connected() {
    const w = await world();
    await (await w.request('balances:read')).approve(appDb);
    const grantId = (await w.grants())[0]!.id;
    const end = (db: Database) => revokeGrant(db, new AuditService(db), { grantId, partyId: w.partyId, by: { partyId: w.partyId, role: 'member' }, reason: 'member revoked the assistant' }, NOW);
    return { ...w, grantId, end, again: await w.request('card:freeze') };
  }

  it('the member ends the grant first: the approval waits, then makes a new one, the only active grant', async () => {
    const w = await connected();
    const [ended, approved] = await turns(w.end, w.again.approve, /^update agent\.grant/, GRANTING_LIKE);
    expect(ended).toMatchObject({ status: 'fulfilled', value: true });
    expect(approved).toMatchObject(DONE);
    const rows = await w.grants();
    expect(rows.map((g) => [g.id === w.grantId, g.status, g.scopes]).sort()).toEqual([[false, 'active', ['card:freeze']], [true, 'revoked', ['balances:read']]]);
    expect(await w.grantOf(w.again.id)).toEqual({ status: 'approved', grant_id: rows.find((g) => g.status === 'active')!.id });
  });

  it('the approval first: the member\'s end waits, then ends that grant, and none stays active', async () => {
    const w = await connected();
    const [approved, ended] = await turns(w.again.approve, w.end, GRANTING, 'update agent.grant set status%');
    expect(approved).toMatchObject(DONE);
    expect(ended).toMatchObject({ status: 'fulfilled', value: true });
    expect(await w.grants()).toEqual([{ id: w.grantId, scopes: ['card:freeze'], status: 'revoked' }]);
    expect(await w.grantOf(w.again.id)).toEqual({ status: 'approved', grant_id: w.grantId });
  });
});
