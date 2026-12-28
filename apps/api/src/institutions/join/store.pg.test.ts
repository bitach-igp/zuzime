// T-2074 on real Postgres (REQ-INS-031): two submissions of one link, and an approval against an expiry, on two connections as `club_app`,
// end with one winner. PGlite is one connection and cannot overlap them. One side is parked inside its transaction after its update until the
// other is seen waiting for it, or has passed it by. T-2075: two creations at once by two staff members, at 49 live requests, leave 50. Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP
// (`club_app`: the store under test) both name a migrated Postgres 16. Every institution, key and token is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { createApp } from '../../app.ts';
import { PostgresIdentityRepository } from '../../auth/pg-repository.ts';
import { generateSigningKey } from '../../auth/tokens.ts';
import { StaticFlags } from '../../billing/capabilities.ts';
import { createPiiCipher } from '../../crypto/pii.ts';
import type { Database, SqlClient } from '../../db.ts';
import { createPgDatabase, type PgDatabase } from '../../pg.ts';
import { dispatch } from '../../server.ts';
import { signedUp } from '../../test-accounts.ts';
import { freshSimulatorIds } from '../../test-sim-ids.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../../test-pg-wait.ts';
import { MAX_LIVE } from './staff.ts';
import { DECISION_DAYS, JoinRequestStore, type JoinDetails } from './store.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-28T09:00:00Z');
const DUE = new Date(NOW.getTime() + DECISION_DAYS * 86_400_000);
/** The last moment an approval is in time: the one at which it can meet the sweep. */
const LAST = new Date(DUE.getTime() - 1);
const secret = () => randomBytes(32).toString('base64url');
const details = (firstName: string): JoinDetails => ({ firstName, lastName: 'Example', email: 'dana@example.com', dateOfBirth: '2008-01-01', category: 'other', noticeVersion: 'partner-email-v1' });

run('a join request has one winner on real Postgres', { timeout: 60_000 }, () => {
  let owner: PgDatabase;
  let app: PgDatabase;
  let store: JoinRequestStore;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    app = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    store = new JoinRequestStore(app, pii);
    expect((await app.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
  }, 60_000);
  afterAll(async () => { await owner.close(); await app.close(); });

  async function confirmed() {
    const inst = uuidv7();
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'Example Seminary', 'IL')`, [inst]);
    const [token, session] = [secret(), secret()];
    const { request } = await store.create(app, { institutionId: inst, memberName: 'Dana E', createdBy: uuidv7(), idempotencyKey: `t2074-${uuidv7()}`, token }, NOW);
    expect(await store.confirmPhone(app, token, { phone: '+972500000001', session }, NOW)).toBe(true);
    return { inst, token, session, id: request.id, memberId: request.memberId };
  }
  async function submitted() {
    const r = await confirmed();
    expect(await store.submit(app, r.token, r.session, details('Dana'), NOW)).toBe(true);
    return r;
  }
  const state = async (id: string) => (await owner.query<{ status: string; left: number }>('select status, num_nonnulls(phone, first_name, last_name, email, date_of_birth, category, notice_version) as left from org.join_request where id = $1', [id])).rows[0]!;
  const memberStatus = async (id: string) => (await owner.query<{ status: string }>('select status from org.member where id = $1', [id])).rows[0]!.status;

  /** Every transaction of a side carries its name. A gate parks it after its work, before its commit. */
  const side = (name: string, gate?: { enter: () => void; released: Promise<void> }): Database => {
    const transaction = <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
      app.transaction(async (tx) => {
        await tx.query(`set local lock_timeout = '15s'`);
        await tagTransaction(tx, name);
        const result = await fn(tx);
        gate?.enter();
        await gate?.released;
        return result;
      });
    return { transaction, query: (t, p) => transaction((tx) => tx.query(t, p)) };
  };
  function gate() {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    const released = new Promise<void>((r) => (release = r));
    return { enter, entered, release, released };
  }

  it('two submissions of one link at once: the second waits, then loses, and the first one\'s details stand', async () => {
    const r = await confirmed();
    const n = roundNames('t2074', 'one', 'two');
    const g = gate();
    const submit = (db: Database, name: string) => db.transaction((tx) => store.submit(tx, r.token, r.session, details(name), NOW));
    const one = submit(side(n.one, g), 'Dana');
    await Promise.race([g.entered, one]);
    const two = submit(side(n.two), 'Other');
    try {
      await waitForLockWait(owner, { like: 'update org.join_request set status = %', waiter: n.two, holder: n.one });
    } finally {
      g.release();
    }
    expect([await one, await two]).toEqual([true, false]);
    expect((await store.details(app, r.inst, r.id))!.firstName).toBe('Dana');
  });

  it('an expiry that is being written: the approval waits, then loses', async () => {
    const r = await submitted();
    const n = roundNames('t2074', 'expire', 'approve');
    const g = gate();
    const expire = new JoinRequestStore(side(n.expire, g), pii).expireDue(DUE, 500);
    await Promise.race([g.entered, expire]);
    const approve = side(n.approve).transaction((tx) => store.approve(tx, r.inst, r.id, uuidv7(), LAST));
    try {
      await waitForLockWait(owner, { like: 'update org.join_request set status = %', waiter: n.approve, holder: n.expire });
    } finally {
      g.release();
    }
    expect(await expire).toBeGreaterThanOrEqual(1);
    expect(await approve).toBe(false);
    expect(await state(r.id)).toEqual({ status: 'expired', left: 0 });
    expect(await memberStatus(r.memberId)).toBe('removed');
  });

  it('an approval that is being written: the expiry passes it by, then finds nothing to end', async () => {
    const r = await submitted();
    const n = roundNames('t2074', 'expire', 'approve');
    const g = gate();
    const approve = side(n.approve, g).transaction((tx) => store.approve(tx, r.inst, r.id, uuidv7(), LAST));
    await Promise.race([g.entered, approve]);
    const sweeper = new JoinRequestStore(side(n.expire), pii);
    try {
      await sweeper.expireDue(DUE, 500);
    } finally {
      g.release();
    }
    expect(await approve).toBe(true);
    await sweeper.expireDue(DUE, 500);
    expect(await state(r.id)).toEqual({ status: 'approved', left: 0 });
    expect(await memberStatus(r.memberId)).toBe('invited');
  });

  it('two creations at once with one place left: the second waits, then is 429, and the limit of live requests holds (T-2075)', async () => {
    const inst = uuidv7();
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'Example Seminary', 'IL')`, [inst]);
    for (let i = 1; i < MAX_LIVE; i++) await store.create(app, { institutionId: inst, memberName: `Person ${i}`, createdBy: uuidv7(), idempotencyKey: `t2075-fill-${i}`, token: secret() }, NOW);
    const live = async () => (await owner.query<{ n: number }>(`select count(*)::int as n from org.join_request where institution_id = $1 and status in ('open', 'submitted')`, [inst])).rows[0]!.n;
    expect(await live()).toBe(MAX_LIVE - 1);

    const signingKey = await generateSigningKey();
    const identity = new PostgresIdentityRepository(app, pii);
    /** An API process whose transactions are the named side's; two staff members, so that the hourly count is not what they wait for. */
    const api = async (db: Database) => {
      const host = new SimulatorHost();
      freshSimulatorIds([host]); // the database outlives the run
      const api = createApp({ db, registry: host.registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'phase1.joinPage': true }), pii, identity, appEnv: 'staging' });
      const partyId = uuidv7();
      const roles = ['org_admin'];
      await owner.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [partyId, inst]);
      const { accessToken } = await api.services.tokens.issue({ partyId: await signedUp(identity, partyId, roles), deviceId: 'web', roles });
      return () => dispatch(api, { method: 'POST', url: `/v1/institutions/${inst}/join-requests`, headers: { authorization: `Bearer ${accessToken}`, 'idempotency-key': `t2075-${uuidv7()}` }, rawBody: '{"name":"Dana E"}', now: NOW });
    };
    const n = roundNames('t2075', 'one', 'two');
    const g = gate();
    const named = (db: Database): Database => ({ query: (t, p) => app.query(t, p), transaction: db.transaction });
    const [createOne, createTwo] = [await api(named(side(n.one, g))), await api(named(side(n.two)))];
    const one = createOne();
    await Promise.race([g.entered, one]);
    const two = createTwo();
    try {
      // Any advisory lock: without the institution's own, the second waits at the audit chain, after it has counted, and the limit breaks below.
      await waitForLockWait(owner, { like: 'select%pg_advisory_xact_lock%', waiter: n.two, holder: n.one });
    } finally {
      g.release();
    }
    expect([(await one).status, (await two).status, await live()]).toEqual([201, 429, MAX_LIVE]);
  });
});
