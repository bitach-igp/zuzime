// T-2117 on real Postgres (TST-AGT-003, TST-AGT-008; REQ-AGT-003, REQ-AGT-008, REQ-ADM-001): an assistant call takes turns with a block, a
// revocation and a closure, and two requests under one Idempotency-Key make one decision. One side is parked while it holds its locks until
// the other is seen waiting for it (bounded, never slept for); then both run on. PGlite is one connection and cannot overlap them.
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the services under test) both name a
// migrated Postgres 16. Every party, client and key is random per run.
// T-2172 (TST-AGT-006, TST-ADM-005): an approval and a block take turns: money moves and the proposal reads approved, or neither; an
// audit write that fails rolls the whole end back.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SignJWT, generateKeyPair, type CryptoKey } from 'jose';
import { money, uuidv7 } from '@zuz/domain';
import { AuditService } from '../audit/service.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { IntentService, intentKey } from '../intents/service.ts';
import { McpTokenValidator, type AuthResult } from '../mcp/auth.ts';
import { CimdRegistry } from '../mcp/cimd.ts';
import { endGrantsFor, revokeGrant } from '../oauth/grants.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { makeRequest } from '../test-http.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { TransferService } from '../transfers/service.ts';
import { AssistantClientAdmin, type AssistantClient } from './assistants.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-10T09:00:00Z');
const AT = new Date(NOW.getTime() + 60_000);
const ISSUER = 'https://api.zuz.example';
const RESOURCE = `${ISSUER}/mcp`;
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

run('a block, a revocation, a closure and an assistant call take turns on real Postgres', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let key: { privateKey: CryptoKey; publicKey: CryptoKey };

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    key = await generateKeyPair('ES256');
  }, 60_000);
  afterAll(async () => { await owner.close(); await appDb.close(); });

  const admin = (db: Database) => new AssistantClientAdmin(db, new CimdRegistry(db, async () => [], async () => { throw new Error('no document is fetched here'); }), new AuditService(db));
  const validator = (db: Database) => new McpTokenValidator(db, { key: key.publicKey, issuer: ISSUER }, RESOURCE);
  const staff = { partyId: uuidv7(), role: 'compliance' };
  const newKey = () => `t2117-${randomBytes(8).toString('hex')}`;

  async function newClient(): Promise<string> {
    const clientId = `https://assistant.example/${randomBytes(8).toString('hex')}`;
    await owner.query(`insert into agent.client (client_id, name, metadata, status, fetched_at) values ($1, 'Trip Planner', '{}', 'active', $2)`, [clientId, NOW]);
    return clientId;
  }
  /** A member with an active account, a grant to a new client, and a token of that grant. */
  async function connected() {
    const [clientId, grantId, partyId] = [await newClient(), uuidv7(), uuidv7()];
    await owner.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'active', $4)`, [partyId, randomBytes(32), randomBytes(16), NOW]);
    await owner.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at) values ($1, $2, $3, '{balances:read}', 'active', $4)`, [grantId, clientId, partyId, NOW]);
    const token = await new SignJWT({ scope: 'balances:read', grant_id: grantId, client_id: clientId })
      .setProtectedHeader({ alg: 'ES256' }).setIssuer(ISSUER).setAudience(RESOURCE).setSubject(partyId)
      .setIssuedAt(Math.floor(NOW.getTime() / 1000)).setExpirationTime(Math.floor(NOW.getTime() / 1000) + 3600).sign(key.privateKey);
    const call = (db: Database): Promise<AuthResult> => validator(db).validate(`Bearer ${token}`, AT);
    const used = async () => (await owner.query<{ last_used_at: Date | null }>('select last_used_at from agent.grant where id = $1', [grantId])).rows[0]!.last_used_at;
    return { clientId, grantId, partyId, call, used };
  }
  type Connected = Awaited<ReturnType<typeof connected>>;

  /** `first` holds its locks after the statement `at`, `second` is seen waiting for it in a statement like `like`, then both run on. */
  async function turns<A, B>(first: (db: Database) => Promise<A>, second: (db: Database) => Promise<B>, at: RegExp, like: string) {
    const names = roundNames('t2117', 'first', 'second');
    const p = park(at);
    const one = first(side(appDb, names.first, p.after));
    one.catch(() => undefined);
    let two: Promise<B> | undefined;
    try {
      await Promise.race([p.entered, one]);
      two = second(side(appDb, names.second));
      two.catch(() => undefined);
      await waitForLockWait(owner, { like, waiter: names.second, holder: names.first });
    } finally {
      p.release();
      await Promise.allSettled([one, two]);
    }
    return Promise.allSettled([one, two!] as const);
  }

  const REFUSED = { status: 'fulfilled', value: { ok: false } };

  const ENDINGS: Record<'block' | 'revocation' | 'closure', { at: RegExp; like: string; end: (db: Database, c: Connected) => Promise<unknown> }> = {
    block: { at: /^update agent\.grant/, like: '%agent.grant%', end: (db, c) => admin(db).block(c.clientId, 'Reported', staff, newKey(), NOW) },
    revocation: { at: /^update agent\.grant/, like: '%agent.grant%', end: (db, c) => revokeGrant(db, new AuditService(db), { grantId: c.grantId, partyId: c.partyId, by: staff, reason: 'Asked' }, NOW) },
    // The account row first and the grants after it, in one transaction, as a recovery ends them; a closure takes the same row the same way.
    closure: {
      at: /for update/,
      like: '%identity.user_account%',
      end: (db, c) =>
        db.transaction(async (tx) => {
          await tx.query('select status from identity.user_account where party_id = $1 for update', [c.partyId]);
          await tx.query(`update identity.user_account set status = 'closed' where party_id = $1`, [c.partyId]);
          await endGrantsFor(tx, c.partyId, NOW);
        }),
    },
  };

  it.each(Object.keys(ENDINGS) as (keyof typeof ENDINGS)[])('a call that waits behind an uncommitted %s is refused once it commits, and records no use', async (name) => {
    const { at, like, end } = ENDINGS[name];
    const c = await connected();
    const [ended, called] = await turns((db) => end(db, c), c.call, at, like);
    expect(ended.status).toBe('fulfilled');
    expect(called).toMatchObject(REFUSED);
    expect(await c.used()).toBeNull();
  });

  it('a call that waits behind a closure that leaves the grant to a later step is refused too', async () => {
    const c = await connected();
    const [, called] = await turns(
      (db) => db.transaction((tx) => tx.query(`update identity.user_account set status = 'closed' where party_id = $1`, [c.partyId])),
      c.call,
      /^update identity\.user_account/,
      '%identity.user_account%',
    );
    expect(called).toMatchObject(REFUSED);
    expect(await c.used()).toBeNull();
  });

  it('a block that waits behind a call recording its use goes through once the call commits', async () => {
    const c = await connected();
    const [called, blocked] = await turns(c.call, (db) => admin(db).block(c.clientId, 'Reported', staff, newKey(), NOW), /^update agent\.grant/, '%update agent.grant%');
    expect(called).toMatchObject({ status: 'fulfilled', value: { ok: true } });
    expect(blocked).toMatchObject({ status: 'fulfilled', value: { status: 'blocked', activeGrants: 0 } });
  });

  const entriesOf = async (clientId: string) => (await owner.query<{ action: string }>('select action from audit.entry where subject = $1 order by seq', [clientId])).rows.map((r) => r.action);

  it('two requests with one key at once make one decision and one audit entry', async () => {
    const clientId = await newClient();
    const idempotencyKey = newKey();
    const send = (db: Database) => admin(db).block(clientId, 'Reported', staff, idempotencyKey, NOW);
    const both = await turns(send, send, /ops\.workflow_marker/, '%ops.workflow_marker%');
    for (const r of both) expect(r).toMatchObject({ status: 'fulfilled', value: { status: 'blocked' } });
    expect(await entriesOf(clientId)).toEqual(['agent.client.block']);
  });

  it('one key for two clients at once decides one of them; the other is IDEMPOTENCY_CONFLICT', async () => {
    const [one, two] = [await newClient(), await newClient()];
    const idempotencyKey = newKey();
    const send = (clientId: string) => (db: Database): Promise<AssistantClient> => admin(db).block(clientId, 'Reported', staff, idempotencyKey, NOW);
    const [first, second] = await turns(send(one), send(two), /ops\.workflow_marker/, '%ops.workflow_marker%');
    expect(first).toMatchObject({ status: 'fulfilled', value: { status: 'blocked' } });
    expect(second).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect([await entriesOf(one), await entriesOf(two)]).toEqual([['agent.client.block'], []]);
  });

  /** A connected member with a pending send of that grant, and no transfer under its key yet. */
  async function proposed() {
    const c = await connected();
    const intentId = uuidv7();
    await owner.query(`insert into agent.pending_intent (id, grant_id, party_id, kind, payload, status, expires_at) values ($1, $2, $3, 'p2p', $4, 'pending', $5)`, [intentId, c.grantId, c.partyId, JSON.stringify({ toPartyId: uuidv7(), amount: { minor: '100', currency: 'ILS' } }), new Date(NOW.getTime() + 3_600_000)]);
    const state = async () => ({
      grant: (await owner.query<{ status: string }>('select status from agent.grant where id = $1', [c.grantId])).rows[0]!.status,
      proposal: (await owner.query<{ status: string }>('select status from agent.pending_intent where id = $1', [intentId])).rows[0]!.status,
      transfers: (await owner.query('select 1 from ops.transfer where idempotency_key = $1', [intentKey(intentId)])).rows.length,
    });
    return { ...c, intentId, state };
  }
  type Proposed = Awaited<ReturnType<typeof proposed>>;
  /** The member's approval, its send being the transfer under the intent's key. */
  const approve = (c: Proposed) => (db: Database) => {
    const transfers = new TransferService(db);
    const send = async () => void (await transfers.create({ idempotencyKey: intentKey(c.intentId), kind: 'p2p', fromPartyId: c.partyId, toPartyId: uuidv7(), amount: money(100n, 'ILS') }, NOW));
    return new IntentService(db, transfers, { isFresh: async () => true } as never, { p2p: { send } } as never, new StaticFlags(undefined, { 'p2p.enabled': true }))
      .approve(makeRequest({ method: 'POST', path: '/intents/x/approve', headers: { 'X-Step-Up': 't' }, principal: { partyId: c.partyId, sessionId: 's' } as never, now: NOW }), c.intentId, 'k')
      .then(
        (r) => r.intent.status as string,
        (e: { code: string }) => e.code,
      );
  };
  const block = (c: Proposed) => (db: Database) => admin(db).block(c.clientId, 'Reported', staff, newKey(), NOW);

  it('a block first: the approval waits for it, is refused and moves no money', async () => {
    const c = await proposed();
    const [blocked, approved] = await turns(block(c), approve(c), /^update agent\.pending_intent/, '%insert into ops.transfer%');
    expect(blocked).toMatchObject({ status: 'fulfilled', value: { status: 'blocked' } });
    expect(approved).toEqual({ status: 'fulfilled', value: 'IDEMPOTENCY_CONFLICT' });
    expect(await c.state()).toEqual({ grant: 'revoked', proposal: 'rejected', transfers: 0 });
  });

  it('an approval first: the block waits for its transfer and leaves it to be finished as approved', async () => {
    const c = await proposed();
    const [approved, blocked] = await turns(approve(c), block(c), /insert into ops\.transfer \(/, '%order by id for update%');
    expect(approved).toEqual({ status: 'fulfilled', value: 'approved' });
    expect(blocked).toMatchObject({ status: 'fulfilled', value: { status: 'blocked', activeGrants: 0 } });
    expect(await c.state()).toEqual({ grant: 'revoked', proposal: 'approved', transfers: 1 });
  });

  it.each(['a block', 'a revocation'])('an audit write that fails rolls %s back: the grant stays active and the proposal pending', async (how) => {
    const c = await proposed();
    const refusing: Database = {
      query: (t, p) => appDb.query(t, p),
      transaction: (fn) =>
        appDb.transaction((tx) =>
          fn({
            query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
              if (/insert into audit\.entry/.test(t)) throw new Error('injected');
              return tx.query<R>(t, p);
            },
          }),
        ),
    };
    const ending = how === 'a block' ? block(c)(refusing) : revokeGrant(refusing, new AuditService(refusing), { grantId: c.grantId, partyId: c.partyId, by: staff, reason: 'Asked' }, NOW);
    await expect(ending).rejects.toThrow('injected');
    expect(await c.state()).toEqual({ grant: 'active', proposal: 'pending', transfers: 0 });
    expect((await owner.query<{ status: string }>('select status from agent.client where client_id = $1', [c.clientId])).rows[0]!.status).toBe('active');
  });
});
