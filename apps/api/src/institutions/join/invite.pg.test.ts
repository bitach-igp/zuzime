// T-2301 on real Postgres (REQ-INS-031, REQ-INS-002): invites from one join request that meet each other or the person's accept, on two
// connections as `club_app`, leave one live link or one taken place. PGlite is one connection and cannot overlap them. One side is parked
// before its commit until the other is seen waiting for it. Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and
// TEST_PG_URL_APP (`club_app`: the API under test) both name a migrated Postgres 16. Ids and keys are new per run.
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

run('an invite from a join request on real Postgres', { timeout: 60_000 }, () => {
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
    const { request } = await store.create(app, { institutionId: inst, memberName: 'Dana E', createdBy: uuidv7(), idempotencyKey: `t2301-${uuidv7()}`, token }, NOW);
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
  const post = (on: App, path: string, headers: Record<string, string>, key = `t2301-${uuidv7()}`) =>
    dispatch(on, { method: 'POST', url: `/v1${path}`, headers: { ...headers, 'idempotency-key': key }, rawBody: '', now: NOW });
  const invite = (on: App, r: Submitted, headers: Record<string, string>, key?: string) => post(on, `/institutions/${r.inst}/join-requests/${r.id}/invite`, headers, key);
  const accept = (on: App, token: string, headers: Record<string, string>) => post(on, `/invites/${token}/accept`, headers);
  const tokenOf = (a: Awaited<ReturnType<typeof post>>) => new URL((a.body as { url: string }).url).searchParams.get('token')!;
  /** Someone with an account of their own, signed in to the app. */
  async function person(): Promise<Record<string, string>> {
    const partyId = uuidv7();
    const { accessToken } = await plain.services.tokens.issue({ partyId: await signedUp(plain.services.identity, partyId, ['member']), deviceId: 'phone', roles: ['member'] });
    return { authorization: `Bearer ${accessToken}` };
  }

  /** The first call is parked before its commit; the second is let go only once it is seen waiting for the first in a statement like `like`. */
  async function meet(first: (on: App) => ReturnType<typeof post>, second: (on: App) => ReturnType<typeof post>, like: string) {
    const n = roundNames('t2301', 'one', 'two');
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

  const invites = async (r: Submitted) => (await owner.query<{ status: string }>('select status from org.invite where member_id = $1 order by status', [r.memberId])).rows.map((x) => x.status);
  const place = async (r: Submitted) => (await owner.query<{ status: string }>('select status from org.member where id = $1', [r.memberId])).rows[0]!.status;
  const REQUEST_WAIT = 'select % from org.join_request % for update';

  it.each([['a submitted', false], ['an invited', true]] as const)('two invites from %s request at once: the second waits, both get a link, and only the second one is live', async (_name, before) => {
    const inst = await institution();
    const r = await submitted(inst);
    const [a, b] = [await approver(inst), await approver(inst)];
    if (before) expect((await invite(plain, r, a)).status).toBe(200);
    const [one, two] = await meet((on) => invite(on, r, a), (on) => invite(on, r, b), REQUEST_WAIT);
    expect([one.status, two.status]).toEqual([200, 200]);
    expect(await invites(r)).toEqual([...(before ? ['expired'] : []), 'expired', 'sent']);
    expect((await accept(plain, tokenOf(one), await person())).status).toBe(404);
    expect((await accept(plain, tokenOf(two), await person())).status).toBe(200);
  });

  it('one key twice at once makes one invite, and the second answer has no link', async () => {
    const inst = await institution();
    const r = await submitted(inst);
    const headers = await approver(inst);
    const key = `t2301-${uuidv7()}`;
    const [one, two] = await meet((on) => invite(on, r, headers, key), (on) => invite(on, r, headers, key), REQUEST_WAIT);
    const { url, ...rest } = one.body as { url?: string };
    expect(url).toBeDefined();
    expect(two).toMatchObject({ status: 200 });
    expect(two.body).toEqual(rest);
    expect(await invites(r)).toEqual(['sent']);
  });

  it('a new link while the person accepts the earlier one: the accept stands, and the new link is 409 with nothing written', async () => {
    const inst = await institution();
    const r = await submitted(inst);
    const headers = await approver(inst);
    const token = tokenOf(await invite(plain, r, headers));
    const dana = await person();
    const [one, two] = await meet((on) => accept(on, token, dana), (on) => invite(on, r, headers), 'update org.invite set status = %expired%');
    expect(one.status).toBe(200);
    expect(two).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect([await place(r), await invites(r)]).toEqual(['verified', ['accepted']]);
  });

  it('an accept of the earlier link while a new one is made: the new link stands, and the accept is 404', async () => {
    const inst = await institution();
    const r = await submitted(inst);
    const headers = await approver(inst);
    const token = tokenOf(await invite(plain, r, headers));
    const dana = await person();
    const [one, two] = await meet((on) => invite(on, r, headers), (on) => accept(on, token, dana), 'update org.invite set status = %accepted%');
    expect(one.status).toBe(200);
    expect(two.status).toBe(404);
    expect([await place(r), await invites(r)]).toEqual(['invited', ['expired', 'sent']]);
    expect((await accept(plain, tokenOf(one), dana)).status).toBe(200);
  });
});
