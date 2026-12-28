// T-2078 on real Postgres (REQ-INS-031): approvals that meet each other, a refusal or a second request with the same phone, on two
// connections as `club_app`, end with one winner, and an approval that waits holds no audit chain. PGlite is one connection and cannot
// overlap them. One side is parked inside its transaction until the other is seen waiting for it. Runs only when TEST_PG_URL (owner: seeds,
// the wait, the reads) and TEST_PG_URL_APP (`club_app`: the API under test) both name a migrated Postgres 16. Ids and keys are new per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../../app.ts';
import { PostgresIdentityRepository } from '../../auth/pg-repository.ts';
import { STEP_UP_TTL_MS } from '../../auth/step-up.ts';
import { generateSigningKey, type SigningKey } from '../../auth/tokens.ts';
import { StaticFlags } from '../../billing/capabilities.ts';
import { sha256Url } from '../../crypto/hash.ts';
import { createPiiCipher } from '../../crypto/pii.ts';
import type { Database } from '../../db.ts';
import { createPgDatabase, type PgDatabase } from '../../pg.ts';
import { dispatch } from '../../server.ts';
import { signedUp } from '../../test-accounts.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../../test-pg-wait.ts';
import { freshSimulatorIds } from '../../test-sim-ids.ts';
import { JoinRequestStore } from './store.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-28T09:00:00Z');
const secret = () => randomBytes(32).toString('base64url');

run('an approval of a join request on real Postgres', { timeout: 60_000 }, () => {
  let owner: PgDatabase;
  let app: PgDatabase;
  let store: JoinRequestStore;
  let signingKey: SigningKey;
  let plain: App;
  let phones = 0;
  // The keys are new per run, so a phone's index is too.
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

  const api = (db: Database): App => {
    const host = new SimulatorHost();
    freshSimulatorIds([host]); // the database outlives the run
    return createApp({ db, registry: host.registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'phase1.joinPage': true }), pii, identity: new PostgresIdentityRepository(db, pii), appEnv: 'staging' });
  };

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    app = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    store = new JoinRequestStore(app, pii);
    signingKey = await generateSigningKey();
    plain = api(app);
    expect((await app.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
  }, 60_000);
  afterAll(async () => { await owner.close(); await app.close(); });

  async function institution(): Promise<string> {
    const id = uuidv7();
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'Example Seminary', 'IL')`, [id]);
    return id;
  }
  const nextPhone = () => `+9725000${String(20_000 + ++phones)}`;
  async function submitted(inst: string, phone = nextPhone()) {
    const [token, session] = [secret(), secret()];
    const { request } = await store.create(app, { institutionId: inst, memberName: 'Dana E', createdBy: uuidv7(), idempotencyKey: `t2078-${uuidv7()}`, token }, NOW);
    expect(await store.confirmPhone(app, token, { phone, session }, NOW)).toBe(true);
    expect(await store.submit(app, token, session, { firstName: 'Dana', lastName: 'Example', email: 'dana@example.com', dateOfBirth: '2001-02-03', category: 'other', noticeVersion: 'partner-email-v1' }, NOW)).toBe(true);
    return { inst, phone, id: request.id, memberId: request.memberId };
  }
  type Submitted = Awaited<ReturnType<typeof submitted>>;

  /** The headers of a new admin of the institution, with a fresh step-up. */
  async function approver(inst: string): Promise<Record<string, string>> {
    const { identity, tokens } = plain.services;
    const partyId = uuidv7();
    const roles = ['org_admin'];
    await owner.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [partyId, inst]);
    const { accessToken } = await tokens.issue({ partyId: await signedUp(identity, partyId, roles), deviceId: 'web', roles });
    const stepUp = `su_${secret()}`;
    await identity.putStepUp({ sessionId: (await tokens.verifyAccess(accessToken)).sessionId, tokenHash: sha256Url(stepUp), expiresAt: new Date(NOW.getTime() + STEP_UP_TTL_MS).toISOString() }, NOW.toISOString());
    return { authorization: `Bearer ${accessToken}`, 'x-step-up': stepUp };
  }

  function gate() {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    const released = new Promise<void>((r) => (release = r));
    return { enter, entered, release, released };
  }
  /** An API process whose transactions carry the side's name. A gate parks each after its work, before its commit. */
  const side = (name: string, g?: ReturnType<typeof gate>): App =>
    api({
      query: (t, p) => app.query(t, p),
      transaction: (fn) =>
        app.transaction(async (tx) => {
          await tx.query(`set local lock_timeout = '15s'`);
          await tagTransaction(tx, name);
          const result = await fn(tx);
          g?.enter();
          await g?.released;
          return result;
        }),
    });
  const decide = (on: App, what: 'approve' | 'refuse', r: Submitted, headers: Record<string, string>) =>
    dispatch(on, { method: 'POST', url: `/v1/institutions/${r.inst}/join-requests/${r.id}/${what}`, headers: { ...headers, 'idempotency-key': `t2078-${uuidv7()}` }, rawBody: what === 'refuse' ? '{"reason":"not_known"}' : '', now: NOW });

  /** The first call is parked before its commit; the second is let go only once it is seen waiting for the first in a statement like `like`. */
  async function meet(first: (on: App) => ReturnType<typeof decide>, second: (on: App) => ReturnType<typeof decide>, like: string) {
    const n = roundNames('t2078', 'one', 'two');
    const g = gate();
    const one = first(side(n.one, g));
    await Promise.race([g.entered, one]);
    const two = second(side(n.two));
    try {
      await waitForLockWait(owner, { like, waiter: n.two, holder: n.one });
    } finally {
      g.release();
    }
    return [await one, await two] as const;
  }

  const state = async (r: Submitted) => (await owner.query<{ request: string; member: string; party: string | null }>('select r.status as request, m.status as member, m.member_party_id as party from org.join_request r join org.member m on m.id = r.member_id where r.id = $1', [r.id])).rows[0]!;
  const accounts = async (phone: string) => (await owner.query<{ party_id: string }>('select party_id from identity.user_account where phone_index = $1', [pii.index(phone, 'identity.user_account.phone')])).rows.map((x) => x.party_id);
  const approvals = async (inst: string) => (await owner.query<{ id: string }>(`select payload->>'requestId' as id from audit.entry where subject = $1 and action = 'institution.join.approve'`, [`institution:${inst}`])).rows.map((x) => x.id);
  const REQUEST_WAIT = 'select % from org.join_request % for update';

  it('an approval that waits for the member row holds no lock of the audit chain, and finishes when the row is free', async () => {
    const inst = await institution();
    const r = await submitted(inst);
    const headers = await approver(inst);
    const n = roundNames('t2078', 'holder', 'approve');
    const g = gate();
    const holder = app.transaction(async (tx) => {
      await tagTransaction(tx, n.holder);
      await tx.query('select 1 from org.member where id = $1 for update', [r.memberId]);
      g.enter();
      await g.released;
    });
    await Promise.race([g.entered, holder]);
    const approve = decide(side(n.approve), 'approve', r, headers);
    try {
      await waitForLockWait(owner, { like: 'select % from org.member % for update', waiter: n.approve, holder: n.holder });
      const held = await owner.query<{ n: number }>(`select count(*)::int as n from pg_locks l join pg_stat_activity a on a.pid = l.pid where a.application_name = $1 and l.locktype = 'advisory'`, [n.approve]);
      expect(held.rows[0]!.n).toBe(0);
    } finally {
      g.release();
      await holder;
    }
    expect((await approve).status).toBe(200);
  });

  it('two approvals of one request at once: the second waits, both answer the same, and there is one account', async () => {
    const inst = await institution();
    const r = await submitted(inst);
    const [a, b] = [await approver(inst), await approver(inst)];
    const [one, two] = await meet((on) => decide(on, 'approve', r, a), (on) => decide(on, 'approve', r, b), REQUEST_WAIT);
    expect([one.status, two.status]).toEqual([200, 200]);
    expect(one.body).toEqual({ id: r.id, memberId: r.memberId, status: 'approved' });
    expect(two.body).toEqual(one.body);
    const made = await accounts(r.phone);
    expect(made).toHaveLength(1);
    expect(await state(r)).toEqual({ request: 'approved', member: 'verified', party: made[0] });
    expect(await approvals(inst)).toEqual([r.id]);
  });

  it.each(['approve', 'refuse'] as const)('an approval against a refusal: %s comes first and stands, the other waits and is 409', async (first) => {
    const inst = await institution();
    const r = await submitted(inst);
    const [a, b] = [await approver(inst), await approver(inst)];
    const second = first === 'approve' ? 'refuse' : 'approve';
    const [one, two] = await meet((on) => decide(on, first, r, a), (on) => decide(on, second, r, b), REQUEST_WAIT);
    expect(one.status).toBe(200);
    expect(two).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
    const made = await accounts(r.phone);
    expect(made).toHaveLength(first === 'approve' ? 1 : 0);
    expect(await state(r)).toEqual(first === 'approve' ? { request: 'approved', member: 'verified', party: made[0] } : { request: 'refused', member: 'removed', party: null });
  });

  it('two requests with one phone at once: the second waits at the unique index, then is 409 account_exists and stays as it was', async () => {
    const [instA, instB] = [await institution(), await institution()];
    const ra = await submitted(instA);
    const rb = await submitted(instB, ra.phone);
    const [a, b] = [await approver(instA), await approver(instB)];
    const [one, two] = await meet((on) => decide(on, 'approve', ra, a), (on) => decide(on, 'approve', rb, b), 'insert into identity.user_account%');
    expect(one.status).toBe(200);
    expect(two).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', reason: 'account_exists' } });
    expect(await accounts(ra.phone)).toEqual([(await state(ra)).party]);
    expect(await state(rb)).toEqual({ request: 'submitted', member: 'invited', party: null });
    expect(await approvals(instB)).toEqual([]);
  });
});
