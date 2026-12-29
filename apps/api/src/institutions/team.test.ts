// TST-INS-020 team and roles (T-0643, REQ-INS-020): Rivka, an Ohr admin, invites Dov as finance by email. The
// invite stores only hashes; the message carries the link. Dov accepts signed in and is staff only, with a grant
// Rivka proposed. Dov cannot approve his own role, nor can Rivka a second time; Avi, the second admin, approves with
// a step-up and Dov is finance. Staff answer 403 on every team change. Rivka removes Dov: his next call is refused.
// The last admin cannot be demoted; a single-admin institution's grant waits in the admin console's queue.
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import type { Database, SqlClient } from '../db.ts';
import { CONSENT_GATED_OPERATIONS } from '../legal/gate.ts';
import { ROUTES } from '../routes.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { testPii } from '../test-accounts.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-03T09:00:00Z');
const OHR = uuidv7(NOW);
const SOLO = uuidv7(NOW);
type Who = { partyId: string; access: string; stepUp: string };
const people: Record<string, Who> = {};
const devices = new Map<string, SimPasskeyDevice>();
type Change = { staff?: { partyId: string; role: string; active: boolean }; grant?: { id: string; status: string; approvals: number } };

const call = (who: string, method: string, url: string, body?: unknown, opts: { key?: string; stepUp?: boolean; at?: Date } = {}) =>
  dispatch(app, {
    method,
    url: `/v1${url}`,
    headers: { authorization: `Bearer ${people[who]!.access}`, ...(opts.key ? { 'idempotency-key': opts.key } : {}), ...(opts.stepUp ? { 'x-step-up': people[who]!.stepUp } : {}) },
    rawBody: body === undefined ? '' : JSON.stringify(body),
    now: opts.at ?? NOW,
  });

/** Signs a person up with OTP and a passkey; their token carries `roles`, and they hold a fresh step-up. */
async function person(name: string, phone: string, roles: string[]): Promise<void> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Console' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Console', response: await device.register(r1.options!) });
  const partyId = (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
  await s.identity.setUserRoles(partyId, roles);
  const access = (await s.tokens.issue({ partyId, deviceId: `web-${phone}`, roles })).accessToken;
  const principal = await s.tokens.verifyAccess(access);
  devices.set(name, device);
  const su = await s.stepUp.start(principal);
  people[name] = { partyId, access, stepUp: (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken };
}

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW });
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Ohr', 'IL'), ($2, 'Solo School', 'IL')`, [OHR, SOLO]);
  for (const [name, phone, inst, role] of [['rivka', '+972501230001', OHR, 'admin'], ['avi', '+972501230002', OHR, 'admin'], ['coordinator', '+972501230003', OHR, 'staff'], ['dov', '+972501230004', undefined, undefined], ['sole', '+972501230005', SOLO, 'admin'], ['tal', '+972501230006', undefined, undefined]] as const) {
    await person(name, phone, role ? ['member', `org_${role}`] : ['member']);
    if (inst) await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, $3)`, [people[name]!.partyId, inst, role]);
  }
}, 120_000);
afterAll(async () => db.close());

const tokenOf = (to: string) => {
  const sent = host.simulators.notify.sent.filter((n) => n.to === to).at(-1)!;
  return new URL(String(sent.data['inviteUrl'])).searchParams.get('token')!;
};

describe('team and roles (TST-INS-020, T-0643)', () => {
  let grantId = '';

  it("Rivka invites Dov as finance; only hashes are stored; Dov accepts and is staff, with Rivka's grant pending", async () => {
    const r = await call('rivka', 'POST', `/institutions/${OHR}/staff-invites`, { email: 'Dov@Example.com', role: 'finance' }, { key: 'invite-dov-1' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ role: 'finance', channel: 'email' });
    const stored = JSON.stringify((await db.query('select * from org.staff_invite')).rows);
    expect(stored).not.toMatch(/dov@example\.com/i);
    expect(stored).not.toContain(tokenOf('dov@example.com'));
    const accepted = (await call('dov', 'POST', `/staff-invites/${tokenOf('dov@example.com')}/accept`)).body as Change;
    expect(accepted.staff).toMatchObject({ partyId: people['dov']!.partyId, role: 'staff', active: true });
    expect(accepted.grant).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });
    grantId = accepted.grant!.id;
    const team = (await call('coordinator', 'GET', `/institutions/${OHR}/team`)).body as { pendingGrants: { id: string }[]; invites: unknown[] };
    expect(team.pendingGrants.map((g) => g.id)).toEqual([grantId]);
    expect(team.invites).toEqual([]);
  });

  it('Dov cannot approve his own role, nor Rivka twice; Avi approves with a step-up and Dov is finance', async () => {
    expect((await call('dov', 'POST', `/institutions/${OHR}/staff-grants/${grantId}/approve`, undefined, { stepUp: true })).status).toBe(403);
    expect((await call('rivka', 'POST', `/institutions/${OHR}/staff-grants/${grantId}/approve`, undefined, { stepUp: true })).status).toBe(409);
    expect((await call('avi', 'POST', `/institutions/${OHR}/staff-grants/${grantId}/approve`)).status).toBe(401);
    const r = (await call('avi', 'POST', `/institutions/${OHR}/staff-grants/${grantId}/approve`, undefined, { stepUp: true })).body as Change;
    expect(r).toMatchObject({ grant: { status: 'approved' }, staff: { role: 'finance' } });
    expect((await app.services.identity.findUser(people['dov']!.partyId))?.roles).toContain('org_finance');
  });

  it('staff answer 403 on every team change; nobody raises their own role', async () => {
    expect((await call('coordinator', 'POST', `/institutions/${OHR}/staff-invites`, { phone: '+972501239999', role: 'staff' }, { key: 'coord-invite-1' })).status).toBe(403);
    expect((await call('coordinator', 'PATCH', `/institutions/${OHR}/team/${people['dov']!.partyId}`, { active: false }, { key: 'coord-remove-1' })).status).toBe(403);
    expect((await call('rivka', 'PATCH', `/institutions/${OHR}/team/${people['rivka']!.partyId}`, { role: 'finance' }, { key: 'self-raise-1' })).status).toBe(403);
  });

  it("Rivka removes Dov: the very token that worked a moment ago is refused, and the audit has it", async () => {
    // Dov signs in again after the approval, so his token carries the finance role.
    people['dov']!.access = (await app.services.tokens.issue({ partyId: people['dov']!.partyId, deviceId: 'web-dov', roles: ['member', 'org_finance'] })).accessToken;
    expect((await call('dov', 'GET', '/me/institution')).status).toBe(200);
    expect((await call('dov', 'GET', `/institutions/${OHR}/team`)).status).toBe(200);
    const r = (await call('rivka', 'PATCH', `/institutions/${OHR}/team/${people['dov']!.partyId}`, { active: false }, { key: 'remove-dov-1' })).body as Change;
    expect(r.staff).toMatchObject({ active: false });
    expect((await app.services.identity.findUser(people['dov']!.partyId))?.roles).not.toContain('org_finance');
    expect((await call('dov', 'GET', '/me/institution')).status).toBe(403);
    expect((await call('dov', 'GET', `/institutions/${OHR}/team`)).status).toBe(404);
    const audit = await db.query<{ action: string }>(`select action from audit.entry where subject = $1 order by at`, [people['dov']!.partyId]);
    expect(audit.rows.map((a) => a.action)).toEqual(['institution.staff.grant', 'institution.staff.propose', 'institution.staff.grant', 'institution.staff.remove']);
  });

  it('the last admin cannot be demoted; a single-admin grant waits in the admin console queue', async () => {
    expect((await call('sole', 'PATCH', `/institutions/${SOLO}/team/${people['sole']!.partyId}`, { role: 'staff' }, { key: 'sole-demote-1' })).status).toBe(409);
    await call('sole', 'POST', `/institutions/${SOLO}/staff-invites`, { phone: '+972501230006', role: 'admin' }, { key: 'invite-tal-1' });
    const accepted = (await call('tal', 'POST', `/staff-invites/${tokenOf('+972501230006')}/accept`)).body as Change;
    expect(accepted.grant).toMatchObject({ status: 'awaiting_second_approval' });
    const queue = await db.query<{ id: string }>(`select id from ops.approval_request where kind = 'staff_grant' and status = 'awaiting_second_approval' and payload->>'institutionId' = $1`, [SOLO]);
    expect(queue.rows.map((x) => x.id)).toEqual([accepted.grant!.id]);
  });
});

describe('acceptById inside a transaction (T-1122)', () => {
  const invite = async (phone: string, role: 'staff' | 'finance') => {
    await call('rivka', 'POST', `/institutions/${OHR}/staff-invites`, { phone, role }, { key: `t1122-${phone}-${role}` });
    const hash = createHash('sha256').update(tokenOf(phone)).digest('hex');
    return (await db.query<{ id: string }>('select id from org.staff_invite where token_hash = $1', [hash])).rows[0]!.id;
  };
  const rows = async (party: string) => ({
    staff: (await db.query('select 1 from org.staff where party_id = $1', [party])).rows.length,
    accepted: (await db.query('select 1 from org.staff_invite_acceptance where party_id = $1', [party])).rows.length,
    audit: (await db.query("select 1 from audit.entry where subject = $1", [party])).rows.length,
  });
  const inTx = (tx: { query: Database['query'] }): Database => ({ query: tx.query, transaction: async (fn) => fn(tx as never) });

  it('a throw after the accept rolls back the staff row, the acceptance and the audit rows; the invite can be accepted again', async () => {
    await person('uri', '+972501230011', ['member']);
    const id = await invite('+972501230011', 'staff');
    const party = people['uri']!.partyId;
    await expect(db.transaction(async (raw) => { await app.services.team.acceptById(id, party, NOW, inTx(raw)); throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await rows(party)).toEqual({ staff: 0, accepted: 0, audit: 0 });
    const done = await db.transaction(async (raw) => app.services.team.acceptById(id, party, NOW, inTx(raw)));
    expect(done.staff).toMatchObject({ role: 'staff', active: true });
    expect(await rows(party)).toMatchObject({ staff: 1, accepted: 1 });
    // the token role is not written inside the transaction: settle writes it, once the transaction has committed
    expect((await app.services.identity.findUser(party))?.roles).not.toContain('org_staff');
    await done.settle!();
    expect((await app.services.identity.findUser(party))?.roles).toContain('org_staff');
  });

  it('a finance invite opens its grant only in settle; without a transaction acceptById still returns the grant at once', async () => {
    await person('vera', '+972501230012', ['member']);
    const id = await invite('+972501230012', 'finance');
    const party = people['vera']!.partyId;
    const done = await db.transaction(async (raw) => app.services.team.acceptById(id, party, NOW, inTx(raw)));
    expect(done.grant).toBeUndefined();
    expect((await done.settle!())?.status).toBe('awaiting_second_approval');
    await person('wolf', '+972501230013', ['member']);
    const id2 = await invite('+972501230013', 'finance');
    const direct = await app.services.team.acceptById(id2, people['wolf']!.partyId, NOW);
    expect(direct.grant?.status).toBe('awaiting_second_approval');
    expect(direct.settle).toBeUndefined();
    expect((await app.services.identity.findUser(people['wolf']!.partyId))?.roles).toContain('org_staff');
  });

  it('a second party cannot take an invite that another party accepted between the read and the insert', async () => {
    await person('xena', '+972501230014', ['member']);
    await person('yoav', '+972501230015', ['member']);
    const id = await invite('+972501230014', 'staff');
    await app.services.team.acceptById(id, people['xena']!.partyId, NOW);
    await expect(app.services.team.acceptById(id, people['yoav']!.partyId, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    // the race itself: the read saw no acceptance, the insert finds one
    await person('zoe', '+972501230016', ['member']);
    await person('amit', '+972501230017', ['member']);
    const id2 = await invite('+972501230016', 'staff');
    const [r1, r2] = await Promise.allSettled([app.services.team.acceptById(id2, people['zoe']!.partyId, NOW), app.services.team.acceptById(id2, people['amit']!.partyId, NOW)]);
    expect([r1.status, r2.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect((await db.query('select 1 from org.staff where party_id = any($1)', [[people['zoe']!.partyId, people['amit']!.partyId]])).rows).toHaveLength(1);
  });
});

describe('accept guards the reviewers proved survive mutation (T-1124: T02, T03, T04, T13, T14)', () => {
  const DAY = 86_400_000;
  /** A pending invite of Ohr by phone: its token, id and the expiry instant stored. */
  const invite = async (phone: string, role: 'staff' | 'finance' = 'staff') => {
    await call('rivka', 'POST', `/institutions/${OHR}/staff-invites`, { phone, role }, { key: `t1124-${phone}-${role}` });
    const token = tokenOf(phone);
    const row = (await db.query<{ id: string; expires_at: Date }>('select id, expires_at from org.staff_invite where token_hash = $1', [createHash('sha256').update(token).digest('hex')])).rows[0]!;
    return { token, id: row.id, expires: row.expires_at };
  };
  const staffAt = async (name: string, inst: string, active = true) => db.query('insert into org.staff (party_id, institution_id, role, active) values ($1, $2, $3, $4)', [people[name]!.partyId, inst, 'staff', active]);
  const acceptances = async (inviteId: string) => (await db.query<{ party_id: string }>('select party_id from org.staff_invite_acceptance where invite_id = $1', [inviteId])).rows.map((r) => r.party_id);
  const staffRowsAt = async (name: string, inst: string) => (await db.query('select 1 from org.staff where party_id = $1 and institution_id = $2', [people[name]!.partyId, inst])).rows.length;

  it('T02: an invite accepted by someone else is refused as ALREADY ACCEPTED, even for a party who is also staff elsewhere (the message tells which guard answered), and the owner may accept again', async () => {
    await person('t02-owner', '+972501230021', ['member']);
    await person('t02-other', '+972501230022', ['member']);
    await staffAt('t02-other', SOLO);
    const inv = await invite('+972501230023');
    expect((await app.services.team.accept(inv.token, people['t02-owner']!.partyId, NOW)).staff).toMatchObject({ role: 'staff', active: true });
    await expect(app.services.team.accept(inv.token, people['t02-other']!.partyId, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'This invite was already accepted' });
    await expect(app.services.team.acceptById(inv.id, people['t02-other']!.partyId, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'This invite was already accepted' });
    expect(await acceptances(inv.id)).toEqual([people['t02-owner']!.partyId]);
    expect(await staffRowsAt('t02-other', OHR)).toBe(0);
    // the owner repeating the acceptance is idempotent: the same staff row, no second acceptance
    expect((await app.services.team.accept(inv.token, people['t02-owner']!.partyId, NOW)).staff).toMatchObject({ partyId: people['t02-owner']!.partyId, role: 'staff', active: true });
    expect(await acceptances(inv.id)).toHaveLength(1);
    // over HTTP the same answer is a 409
    expect((await call('t02-other', 'POST', `/staff-invites/${inv.token}/accept`)).status).toBe(409);
  });

  it('T03: an expired invite is refused as EXPIRED and nothing is written; an invite accepted in time can still be repeated by its owner after the expiry', async () => {
    await person('t03-late', '+972501230024', ['member']);
    await person('t03-late-staffed', '+972501230025', ['member']);
    await staffAt('t03-late-staffed', SOLO);
    await person('t03-owner', '+972501230026', ['member']);
    const inv = await invite('+972501230027');
    const after = new Date(inv.expires.getTime() + DAY);
    await expect(app.services.team.accept(inv.token, people['t03-late']!.partyId, after)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining('expired') });
    // a party who is staff elsewhere is told it expired, not that they are staff elsewhere: the expiry guard answers first
    await expect(app.services.team.accept(inv.token, people['t03-late-staffed']!.partyId, after)).rejects.toMatchObject({ message: expect.stringContaining('expired') });
    expect(await acceptances(inv.id)).toEqual([]);
    expect(await staffRowsAt('t03-late', OHR)).toBe(0);
    // accepted in time, then repeated after the expiry: the expiry only ends an invite nobody has taken
    await app.services.team.accept(inv.token, people['t03-owner']!.partyId, NOW);
    expect((await app.services.team.accept(inv.token, people['t03-owner']!.partyId, after)).staff).toMatchObject({ partyId: people['t03-owner']!.partyId, active: true });
  });

  it('T14: the expiry instant itself is expired: accept at expires_at is refused, one millisecond earlier it is taken; the team read lists an invite until that same instant', async () => {
    await person('t14-edge', '+972501230028', ['member']);
    await person('t14-early', '+972501230029', ['member']);
    const edge = await invite('+972501230030');
    const early = await invite('+972501230031');
    expect(edge.expires.getTime()).toBe(NOW.getTime() + 7 * DAY);
    await expect(app.services.team.accept(edge.token, people['t14-edge']!.partyId, edge.expires)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining('expired') });
    expect(await acceptances(edge.id)).toEqual([]);
    expect((await app.services.team.accept(early.token, people['t14-early']!.partyId, new Date(early.expires.getTime() - 1))).staff).toMatchObject({ active: true });
    const listed = (when: Date) => app.services.team.read(OHR, when).then((t) => t.invites.some((i) => i.id === edge.id));
    expect(await listed(new Date(edge.expires.getTime() - 1))).toBe(true);
    expect(await listed(edge.expires)).toBe(false);
  });

  it('T04: a party who is ACTIVE staff of another institution cannot take the invite: refused, and the invite is NOT burnt (no acceptance row, no staff row)', async () => {
    await person('t04', '+972501230032', ['member']);
    await staffAt('t04', SOLO);
    const inv = await invite('+972501230033');
    await expect(app.services.team.accept(inv.token, people['t04']!.partyId, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'Already staff of another institution' });
    expect(await acceptances(inv.id)).toEqual([]);
    expect(await staffRowsAt('t04', OHR)).toBe(0);
    expect((await call('t04', 'POST', `/staff-invites/${inv.token}/accept`)).status).toBe(409);
    expect(await acceptances(inv.id)).toEqual([]);
    // the invite is still good for someone else
    await person('t04-free', '+972501230034', ['member']);
    expect((await app.services.team.accept(inv.token, people['t04-free']!.partyId, NOW)).staff).toMatchObject({ active: true });
  });

  it('T13: the elsewhere check is about ANOTHER institution and an ACTIVE row: active staff of this institution accept without a second row, and a deactivated member of another one moves over', async () => {
    // already active staff here: accepted, the row is theirs as it was (no demotion, no second row), the finance grant still opens
    await person('t13-here', '+972501230035', ['member']);
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [people['t13-here']!.partyId, OHR]);
    const fin = await invite('+972501230036', 'finance');
    const r = await app.services.team.accept(fin.token, people['t13-here']!.partyId, NOW);
    expect(r.staff).toMatchObject({ partyId: people['t13-here']!.partyId, role: 'admin', active: true });
    expect(r.grant?.status).toBe('awaiting_second_approval');
    expect((await db.query('select 1 from org.staff where party_id = $1', [people['t13-here']!.partyId])).rows).toHaveLength(1);
    // the same inside a transaction (the SSO path): no role write is queued for a party who already holds one
    await person('t13-here-tx', '+972501230037', ['member']);
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'staff')`, [people['t13-here-tx']!.partyId, OHR]);
    const staffInv = await invite('+972501230038');
    const inTx = await db.transaction(async (raw) => app.services.team.acceptById(staffInv.id, people['t13-here-tx']!.partyId, NOW, { query: raw.query, transaction: async (fn) => fn(raw) } as Database));
    expect(inTx.staff).toMatchObject({ role: 'staff', active: true });
    // a DEACTIVATED row at another institution does not block: the party moves to this one
    await person('t13-moved', '+972501230039', ['member']);
    await staffAt('t13-moved', SOLO, false);
    const mv = await invite('+972501230040');
    expect((await app.services.team.accept(mv.token, people['t13-moved']!.partyId, NOW)).staff).toMatchObject({ role: 'staff', active: true });
    expect((await db.query<{ institution_id: string; active: boolean }>('select institution_id, active from org.staff where party_id = $1', [people['t13-moved']!.partyId])).rows).toEqual([{ institution_id: OHR, active: true }]);
  });
});

describe('apply re-checks removal before the role stays written (TST-AUTH-008, T-1199)', () => {
  const inTx = (tx: { query: Database['query'] }): Database => ({ query: tx.query, transaction: async (fn) => fn(tx as never) });
  const invite = async (phone: string, role: 'staff' | 'finance') => {
    await call('rivka', 'POST', `/institutions/${OHR}/staff-invites`, { phone, role }, { key: `t1199-${phone}-${role}` });
    return { token: tokenOf(phone), id: (await db.query<{ id: string }>('select id from org.staff_invite where token_hash = $1', [createHash('sha256').update(tokenOf(phone)).digest('hex')])).rows[0]!.id };
  };
  const orgRoles = async (party: string) => (await app.services.identity.findUser(party))?.roles.filter((r) => r.startsWith('org_'));
  const active = async (party: string) => (await db.query<{ active: boolean }>('select active from org.staff where party_id = $1', [party])).rows.map((r) => r.active);
  /** Wraps `setUserRoles`: the first write is preceded by a removal (deactivate, then clearOrgRole); `writes` counts every call. */
  const watch = (party: string, removeOnFirst: boolean) => {
    const real = app.services.identity.setUserRoles.bind(app.services.identity);
    let armed = removeOnFirst;
    const writes: string[][] = [];
    app.services.identity.setUserRoles = async (p, roles) => {
      writes.push([...roles]);
      if (armed) {
        armed = false;
        await app.services.team.deactivate(OHR, party);
        await app.services.team.clearOrgRole(party);
      }
      return real(p, roles);
    };
    return { writes, restore: () => { app.services.identity.setUserRoles = real; } };
  };
  const grantAudits = async (party: string, grantId?: string) =>
    (await db.query(`select 1 from audit.entry where subject = $1 and action = 'institution.staff.grant' and ($2::text is null or payload->>'grantId' = $2)`, [party, grantId ?? null])).rows.length;

  it('(a) a removal landing in the settle of a FIRST accept (staff and finance) refuses the settle, leaves no org role, and never opens the finance grant', async () => {
    for (const [phone, role] of [['+972501231001', 'staff'], ['+972501231002', 'finance']] as const) {
      await person(`t1199a-${role}`, phone, ['member']);
      const party = people[`t1199a-${role}`]!.partyId;
      const { id } = await invite(phone, role);
      const done = await db.transaction(async (raw) => app.services.team.acceptById(id, party, NOW, inTx(raw)));
      const w = watch(party, true);
      try {
        await expect(done.settle!()).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      } finally {
        w.restore();
      }
      expect(await orgRoles(party)).toEqual([]);
      expect(await active(party)).toEqual([false]);
      const grants = await db.query(`select 1 from ops.approval_request where kind = 'staff_grant' and payload->>'partyId' = $1`, [party]);
      expect(grants.rows).toHaveLength(0);
    }
  });

  it('(b) a first accept with no transaction, removal landing in the write: refused, no org role, row inactive, no grant audit line', async () => {
    await person('t1199b', '+972501231003', ['member']);
    const party = people['t1199b']!.partyId;
    const { id } = await invite('+972501231003', 'finance');
    const w = watch(party, true);
    try {
      await expect(app.services.team.acceptById(id, party, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    } finally {
      w.restore();
    }
    expect(await orgRoles(party)).toEqual([]);
    expect(await active(party)).toEqual([false]);
    expect(await grantAudits(party)).toBe(0);
  });

  it('(c) approve of a finance grant with the removal landing in the write: 409, no org_finance, row inactive, one grant audit line for that grant, the grant stays approved', async () => {
    await person('t1199c', '+972501231004', ['member']);
    const party = people['t1199c']!.partyId;
    const { token } = await invite('+972501231004', 'finance');
    const accepted = await app.services.team.accept(token, party, NOW);
    const gid = accepted.grant!.id;
    const w = watch(party, true);
    let res: Awaited<ReturnType<typeof call>>;
    try {
      res = await call('avi', 'POST', `/institutions/${OHR}/staff-grants/${gid}/approve`, undefined, { stepUp: true });
    } finally {
      w.restore();
    }
    expect(res.status).toBe(409);
    expect((await app.services.identity.findUser(party))?.roles).not.toContain('org_finance');
    expect(await orgRoles(party)).toEqual([]);
    expect(await active(party)).toEqual([false]);
    // the approval and its audit line were one committed step before the removal
    expect(await grantAudits(party, gid)).toBe(1);
    expect((await db.query<{ status: string }>('select status from ops.approval_request where id = $1', [gid])).rows).toEqual([{ status: 'approved' }]);
  });

  it('(d) a change to staff with the removal landing in the write is refused the same way', async () => {
    await person('t1199d', '+972501231005', ['member']);
    const party = people['t1199d']!.partyId;
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [party, OHR]);
    await app.services.identity.setUserRoles(party, ['member', 'org_finance']);
    const w = watch(party, true);
    let res: Awaited<ReturnType<typeof call>>;
    try {
      res = await call('rivka', 'PATCH', `/institutions/${OHR}/team/${party}`, { role: 'staff' }, { key: 'dem-t1199d-1' });
    } finally {
      w.restore();
    }
    expect(res.status).toBe(409);
    expect(await orgRoles(party)).toEqual([]);
    expect(await active(party)).toEqual([false]);
    expect(await grantAudits(party)).toBe(1);
  });

  it('regression: with no removal, approve, change and both accepts write exactly the role they wrote before, in one setUserRoles call each', async () => {
    // accept without a transaction
    await person('t1199e1', '+972501231006', ['member']);
    const p1 = people['t1199e1']!.partyId;
    const i1 = await invite('+972501231006', 'finance');
    let w = watch(p1, false);
    try {
      await app.services.team.accept(i1.token, p1, NOW);
    } finally {
      w.restore();
    }
    expect(w.writes).toEqual([['member', 'org_staff']]);
    // accept inside a transaction, settled after the commit
    await person('t1199e2', '+972501231007', ['member']);
    const p2 = people['t1199e2']!.partyId;
    const i2 = await invite('+972501231007', 'staff');
    w = watch(p2, false);
    try {
      const done = await db.transaction(async (raw) => app.services.team.acceptById(i2.id, p2, NOW, inTx(raw)));
      await done.settle!();
    } finally {
      w.restore();
    }
    expect(w.writes).toEqual([['member', 'org_staff']]);
    // approve (p1 is staff with a pending finance grant)
    const gid = (await db.query<{ id: string }>(`select id from ops.approval_request where kind = 'staff_grant' and payload->>'partyId' = $1`, [p1])).rows[0]!.id;
    w = watch(p1, false);
    try {
      expect((await call('avi', 'POST', `/institutions/${OHR}/staff-grants/${gid}/approve`, undefined, { stepUp: true })).status).toBe(200);
    } finally {
      w.restore();
    }
    expect(w.writes).toEqual([['member', 'org_finance']]);
    expect(await orgRoles(p1)).toEqual(['org_finance']);
    // change to staff
    w = watch(p1, false);
    try {
      expect((await call('rivka', 'PATCH', `/institutions/${OHR}/team/${p1}`, { role: 'staff' }, { key: 'dem-t1199e-1' })).status).toBe(200);
    } finally {
      w.restore();
    }
    expect(w.writes).toEqual([['member', 'org_staff']]);
    expect(await orgRoles(p1)).toEqual(['org_staff']);
  });
});

describe('TST-AUTH-003: the 24-hour recovery hold covers who may move an institution\'s money (T-1887)', () => {
  // The last minute of a hold: it started RECOVERY_HOLD_MS before `until`.
  const started = NOW.getTime() + 60_000 - RECOVERY_HOLD_MS;
  const until = new Date(started + RECOVERY_HOLD_MS);
  const before = new Date(until.getTime() - 1);
  const refusal = { status: 403, body: { code: 'RECOVERY_HOLD', restrictedUntil: until.toISOString() } };

  /** Puts a signed-up person into the hold, with a token and a step-up issued inside it. */
  async function hold(name: string, roles: string[]): Promise<void> {
    const s = app.services;
    const { partyId } = people[name]!;
    await s.identity.setRestriction(partyId, until.toISOString(), 'otp_recovery');
    const access = (await s.tokens.issue({ partyId, deviceId: `web-${name}`, roles })).accessToken;
    const principal = await s.tokens.verifyAccess(access);
    const su = await s.stepUp.start(principal);
    people[name] = { partyId, access, stepUp: (await s.stepUp.complete(principal, await devices.get(name)!.authenticate(su.options))).stepUpToken };
  }
  /** A signed-up person who is staff of Ohr with `role`. */
  async function member(name: string, phone: string, role: 'staff' | 'finance' | 'admin'): Promise<string> {
    await person(name, phone, ['member', `org_${role}`]);
    await db.query('insert into org.staff (party_id, institution_id, role) values ($1, $2, $3)', [people[name]!.partyId, OHR, role]);
    return people[name]!.partyId;
  }
  const written = async () => ({
    staff: (await db.query('select * from org.staff order by party_id')).rows,
    invites: (await db.query('select * from org.staff_invite order by id')).rows,
    acceptances: (await db.query('select * from org.staff_invite_acceptance order by invite_id')).rows,
    requests: (await db.query('select * from ops.approval_request order by id')).rows,
    decisions: (await db.query('select count(*)::int as n from ops.approval_decision')).rows[0],
    audit: (await db.query('select count(*)::int as n from audit.entry')).rows[0],
    messages: host.simulators.notify.sent.length,
  });
  const change = (party: string, body: unknown, key: string, at: Date) => call('held', 'PATCH', `/institutions/${OHR}/team/${party}`, body, { key, at });

  beforeAll(async () => {
    await member('held', '+972501232001', 'admin');
    await hold('held', ['member', 'org_admin']);
  });

  it.each(['staff', 'finance', 'admin'])('a %s invite is refused to the last millisecond, writes and sends nothing, and goes out when the hold ends', async (role) => {
    const invite = (at: Date) => call('held', 'POST', `/institutions/${OHR}/staff-invites`, { email: `held-${role}@example.com`, role }, { key: `held-invite-${role}`, at });
    const untouched = await written();
    for (const at of [NOW, before]) expect(await invite(at)).toMatchObject(refusal);
    expect(await written()).toEqual(untouched);
    expect(await invite(until)).toMatchObject({ status: 201, body: { role } });
    expect(host.simulators.notify.sent.length).toBe(untouched.messages + 1);
  });

  it.each([['finance', '+972501232002'], ['admin', '+972501232003']] as const)('raising a member to %s is refused to the last millisecond, writes nothing, and opens its grant when the hold ends', async (role, phone) => {
    const party = await member(`raised-${role}`, phone, 'staff');
    const raise = (at: Date) => change(party, { role }, `held-raise-${role}`, at);
    const roles = vi.spyOn(app.services.identity, 'setUserRoles');
    const untouched = await written();
    for (const at of [NOW, before]) expect(await raise(at)).toMatchObject(refusal);
    expect(await written()).toEqual(untouched);
    expect(roles).not.toHaveBeenCalled();
    roles.mockRestore();
    expect(await raise(until)).toMatchObject({ status: 200, body: { grant: { status: 'awaiting_second_approval' } } });
  });

  it('approving a grant is refused to the last millisecond, writes nothing, and grants the role when the hold ends', async () => {
    const party = await member('granted', '+972501232004', 'staff');
    const gid = ((await call('rivka', 'PATCH', `/institutions/${OHR}/team/${party}`, { role: 'finance' }, { key: 'held-grant-1' })).body as Change).grant!.id;
    const approve = (at: Date) => call('held', 'POST', `/institutions/${OHR}/staff-grants/${gid}/approve`, undefined, { stepUp: true, at });
    const roles = vi.spyOn(app.services.identity, 'setUserRoles');
    const untouched = await written();
    for (const at of [NOW, before]) expect(await approve(at)).toMatchObject(refusal);
    expect(await written()).toEqual(untouched);
    expect(roles).not.toHaveBeenCalled();
    roles.mockRestore();
    expect(await approve(until)).toMatchObject({ status: 200, body: { grant: { status: 'approved' }, staff: { role: 'finance' } } });
  });

  it('moving a member to staff, removing one and reading the team stay open in the hold', async () => {
    const lowered = await member('lowered', '+972501232005', 'finance');
    const removed = await member('removed', '+972501232006', 'finance');
    expect(await change(lowered, { role: 'staff' }, 'held-lower-1', NOW)).toMatchObject({ status: 200, body: { staff: { role: 'staff', active: true } } });
    // a removal stays a removal whatever role the body also names
    expect(await change(removed, { active: false, role: 'admin' }, 'held-remove-1', NOW)).toMatchObject({ status: 200, body: { staff: { active: false } } });
    expect((await call('held', 'GET', `/institutions/${OHR}/team`)).status).toBe(200);
    expect((await call('held', 'GET', '/me/institution')).status).toBe(200);
  });

  it('accepting an invite stays open in the hold', async () => {
    await person('held-invitee', '+972501232007', ['member']);
    await hold('held-invitee', ['member']);
    await call('rivka', 'POST', `/institutions/${OHR}/staff-invites`, { phone: '+972501232007', role: 'staff' }, { key: 'held-accept-1' });
    expect(await call('held-invitee', 'POST', `/staff-invites/${tokenOf('+972501232007')}/accept`)).toMatchObject({ status: 200, body: { staff: { role: 'staff', active: true } } });
  });
});

describe('removing a member and changing a role are whole (TST-INS-020, T-1932)', () => {
  const status = async (gid: string) => (await db.query<{ status: string }>('select status from ops.approval_request where id = $1', [gid])).rows[0]!.status;
  const decisions = async (gid: string) => (await db.query('select 1 from ops.approval_decision where request_id = $1', [gid])).rows.length;
  const row = async (party: string) => (await db.query<{ role: string; active: boolean }>('select role, active from org.staff where party_id = $1', [party])).rows[0];
  const orgRoles = async (party: string) => (await app.services.identity.findUser(party))?.roles.filter((r) => r.startsWith('org_'));
  const audits = async (party: string, action: string) => (await db.query('select 1 from audit.entry where subject = $1 and action = $2', [party, `institution.staff.${action}`])).rows.length;
  const requestsOf = async (party: string) => (await db.query(`select 1 from ops.approval_request where payload->>'partyId' = $1`, [party])).rows.length;
  let n = 0;
  async function member(name: string, role: 'staff' | 'finance' = 'staff'): Promise<string> {
    await person(name, `+97250123${4000 + n++}`, ['member', `org_${role}`]);
    await db.query('insert into org.staff (party_id, institution_id, role) values ($1, $2, $3)', [people[name]!.partyId, OHR, role]);
    return people[name]!.partyId;
  }
  const change = (party: string, body: unknown, key: string) => call('rivka', 'PATCH', `/institutions/${OHR}/team/${party}`, body, { key });
  const raise = async (party: string, role: 'finance' | 'admin', key: string) => ((await change(party, { role }, key)).body as Change).grant!.id;
  const approve = (gid: string, who = 'avi') => call(who, 'POST', `/institutions/${OHR}/staff-grants/${gid}/approve`, undefined, { stepUp: true });
  const failAudit = () => vi.spyOn(app.services.audit, 'record').mockRejectedValueOnce(new Error('between the steps'));
  const failRole = () => vi.spyOn(app.services.identity, 'setUserRoles').mockRejectedValueOnce(new Error('between the steps'));
  /** Runs `between` ahead of the next transaction: after a change has read its target and before it writes. */
  const beforeNextTransaction = (between: () => Promise<void>) => {
    const real = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) => {
      await between();
      return real(fn);
    });
  };

  it('a removal ends the open grants of that person here, and no others; a person added again gets a new grant', async () => {
    const party = await member('w-ended');
    const other = await member('w-other');
    const finance = await raise(party, 'finance', 'w-ended-fin');
    const admin = await raise(party, 'admin', 'w-ended-adm');
    const others = await raise(other, 'finance', 'w-other-fin');
    const elsewhere = (await app.services.approvals.request({ kind: 'staff_grant', subject: `staff:${SOLO}:${party}:finance:w`, scope: 'platform', requestedBy: { partyId: uuidv7(NOW), role: 'admin' }, payload: { institutionId: SOLO, partyId: party, role: 'finance', reason: 'r' } }, NOW)).id;
    expect((await change(party, { active: false }, 'w-ended-remove')).status).toBe(200);
    expect([await status(finance), await status(admin), await status(others), await status(elsewhere)]).toEqual(['expired', 'expired', 'awaiting_second_approval', 'awaiting_second_approval']);
    const before = await decisions(finance);
    expect(await approve(finance)).toMatchObject({ status: 409 });
    expect(await decisions(finance)).toBe(before);
    expect(await row(party)).toMatchObject({ role: 'staff', active: false });
    expect(await orgRoles(party)).toEqual([]);
    // added again: the old grant stays ended, a new one works
    await db.query('update org.staff set active = true where party_id = $1', [party]);
    expect(await approve(finance)).toMatchObject({ status: 409 });
    expect(await approve(await raise(party, 'finance', 'w-ended-fin-2'))).toMatchObject({ status: 200, body: { staff: { role: 'finance', active: true } } });
    expect(await orgRoles(party)).toEqual(['org_finance']);
  });

  it('a removal is one step with its audit line; the same request sent again completes the token role and audits nothing more', async () => {
    const party = await member('w-remove');
    const gid = await raise(party, 'finance', 'w-remove-fin');
    const send = () => change(party, { active: false }, 'w-remove-1');
    failAudit();
    expect((await send()).status).toBe(500);
    expect(await row(party)).toMatchObject({ active: true });
    expect(await status(gid)).toBe('awaiting_second_approval');
    failRole();
    expect((await send()).status).toBe(500);
    expect(await row(party)).toMatchObject({ active: false });
    expect(await status(gid)).toBe('expired');
    expect(await send()).toMatchObject({ status: 200, body: { staff: { partyId: party, active: false } } });
    expect(await orgRoles(party)).toEqual([]);
    await app.services.identity.setUserRoles(party, ['member', 'org_staff']);
    expect((await send()).status).toBe(200);
    expect(await orgRoles(party)).toEqual([]);
    expect(await audits(party, 'remove')).toBe(1);
  });

  it('an approval is one step: decision, staff row and audit line together; the same request completes the token role', async () => {
    const party = await member('w-approve');
    const gid = await raise(party, 'finance', 'w-approve-fin');
    failAudit();
    expect((await approve(gid)).status).toBe(500);
    expect([await status(gid), await decisions(gid), (await row(party))!.role]).toEqual(['awaiting_second_approval', 1, 'staff']);
    failRole();
    expect((await approve(gid)).status).toBe(500);
    expect([await status(gid), (await row(party))!.role, await audits(party, 'grant')]).toEqual(['approved', 'finance', 1]);
    expect(await approve(gid)).toMatchObject({ status: 200, body: { grant: { status: 'approved' }, staff: { role: 'finance' } } });
    expect(await orgRoles(party)).toEqual(['org_finance']);
    expect(await audits(party, 'grant')).toBe(1);
    // only the person who approved sends it again; its proposer and anyone else are refused
    expect((await approve(gid, 'rivka')).status).toBe(409);
    expect((await approve(gid, 'held')).status).not.toBe(200);
  });

  it('a change to staff is one step with its audit line; the same request, or the next sign-in heal, completes the token role', async () => {
    const party = await member('w-lower', 'finance');
    const send = (key = 'w-lower-1') => change(party, { role: 'staff' }, key);
    failAudit();
    expect((await send()).status).toBe(500);
    expect([(await row(party))!.role, await audits(party, 'grant')]).toEqual(['finance', 0]);
    failRole();
    expect((await send()).status).toBe(500);
    expect([(await row(party))!.role, await audits(party, 'grant')]).toEqual(['staff', 1]);
    expect(await send()).toMatchObject({ status: 200, body: { staff: { role: 'staff' } } });
    expect(await orgRoles(party)).toEqual(['org_staff']);
    expect(await audits(party, 'grant')).toBe(1);
    await app.services.identity.setUserRoles(party, ['member', 'org_finance']);
    expect(await app.services.team.healRole(party)).toBe(true);
    expect(await orgRoles(party)).toEqual(['org_staff']);
  });

  it('a change to staff that runs after a removal writes nothing and leaves no role', async () => {
    const party = await member('w-late-lower', 'finance');
    beforeNextTransaction(async () => {
      expect((await change(party, { active: false }, 'w-late-remove')).status).toBe(200);
    });
    expect((await change(party, { role: 'staff' }, 'w-late-lower-1')).status).toBe(409);
    expect([(await row(party))!.active, await orgRoles(party), await audits(party, 'grant')]).toEqual([false, [], 0]);
  });

  it('a person who moves to another institution while being removed here is answered as not found', async () => {
    const move = async (party: string) => void (await db.query('update org.staff set institution_id = $2, active = true where party_id = $1', [party, SOLO]));
    // moved before the removal's transaction
    const early = await member('w-moves-early', 'finance');
    beforeNextTransaction(() => move(early));
    expect((await change(early, { active: false }, 'w-moves-early-1')).status).toBe(404);
    expect((await row(early))!.active).toBe(true);
    // moved after it, before the answer is read
    const late = await member('w-moves-late', 'finance');
    const write = app.services.identity.setUserRoles.bind(app.services.identity);
    vi.spyOn(app.services.identity, 'setUserRoles').mockImplementationOnce(async (p, r) => {
      await move(late);
      await write(p, r);
    });
    expect((await change(late, { active: false }, 'w-moves-late-1')).status).toBe(404);
  });

  it('a repeat of a removal ends the grants still open, and an approval after a removal is refused', async () => {
    const party = await member('w-left');
    const gid = await raise(party, 'finance', 'w-left-fin');
    const reopen = () => db.query(`update ops.approval_request set status = 'awaiting_second_approval', decided_at = null where id = $1`, [gid]);
    expect((await change(party, { active: false }, 'w-left-1')).status).toBe(200);
    await reopen();
    const before = await decisions(gid);
    expect((await approve(gid)).status).toBe(409);
    expect([await decisions(gid), await status(gid), (await row(party))!.active]).toEqual([before, 'awaiting_second_approval', false]);
    expect((await change(party, { active: false }, 'w-left-1')).status).toBe(200);
    expect([await status(gid), await audits(party, 'grants_ended'), await audits(party, 'remove')]).toEqual(['expired', 1, 1]);
    expect((await change(party, { active: false }, 'w-left-1')).status).toBe(200);
    expect(await audits(party, 'grants_ended')).toBe(1);
  });

  it('a proposal is one step: request, first decision and audit line together', async () => {
    const party = await member('w-propose');
    const send = () => change(party, { role: 'finance' }, 'w-propose-1');
    failAudit();
    expect((await send()).status).toBe(500);
    expect(await requestsOf(party)).toBe(0);
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect([await requestsOf(party), await audits(party, 'propose')]).toEqual([1, 1]);
  });

  it('an invite settle that runs after a removal opens no grant', async () => {
    await person('w-settle', '+972501235001', ['member']);
    const party = people['w-settle']!.partyId;
    await call('rivka', 'POST', `/institutions/${OHR}/staff-invites`, { phone: '+972501235001', role: 'finance' }, { key: 'w-settle-invite' });
    const id = (await db.query<{ id: string }>('select id from org.staff_invite where token_hash = $1', [createHash('sha256').update(tokenOf('+972501235001')).digest('hex')])).rows[0]!.id;
    const done = await db.transaction(async (raw) => app.services.team.acceptById(id, party, NOW, { query: raw.query, transaction: async (fn) => fn(raw) } as Database));
    const heal = app.services.team.healRole.bind(app.services.team);
    vi.spyOn(app.services.team, 'healRole').mockImplementationOnce(async (p) => {
      const healed = await heal(p);
      expect((await change(party, { active: false }, 'w-settle-remove')).status).toBe(200);
      return healed;
    });
    await expect(done.settle!()).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await requestsOf(party)).toBe(0);
    expect(await orgRoles(party)).toEqual([]);
  });
});

describe('REQ-NOT-001: the language of a staff invite follows the address it goes to (T-1847)', () => {
  const MEMBER_PHONE = '+15555550188';
  const hebrewMember = uuidv7(NOW);
  const staffInvite = (to: { phone: string } | { email: string }, key: string) => call('rivka', 'POST', `/institutions/${OHR}/staff-invites`, { ...to, role: 'staff' }, { key });
  const localesTo = (to: string) => host.simulators.notify.sent.filter((n) => n.to === to && n.template === 'institution.staff_invite').map((n) => n.locale);

  it('a +972 phone gets Hebrew', async () => {
    expect((await staffInvite({ phone: '+972501110003' }, 'lang-invite-il')).status).toBe(201);
    expect(localesTo('+972501110003')).toEqual(['he']);
  });

  it('a +1 phone and an email get English', async () => {
    await staffInvite({ phone: '+15555550177' }, 'lang-invite-us');
    await staffInvite({ email: 'lang@example.com' }, 'lang-invite-mail');
    expect([localesTo('+15555550177'), localesTo('lang@example.com')]).toEqual([['en'], ['en']]);
  });

  it('the send makes no lookup of an account by contact', async () => {
    await app.services.identity.createUser({ partyId: hebrewMember, phone: MEMBER_PHONE, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
    await db.query(`insert into notify.preference (party_id, language) values ($1, 'he')`, [hebrewMember]);
    const byPhone = vi.spyOn(app.services.identity, 'findUserByPhone');
    const queries = vi.spyOn(db, 'query');
    const logs = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m));
    const r = await staffInvite({ phone: MEMBER_PHONE }, 'lang-invite-member');
    expect(r.status).toBe(201);
    expect(localesTo(MEMBER_PHONE)).toEqual(['en']);

    expect(byPhone).not.toHaveBeenCalled();
    expect(queries.mock.calls.map(([sql]) => sql).filter((sql) => /identity\.user_account|notify\.preference|legal\.consent/.test(sql))).toEqual([]);
    // Nothing in the answer, a log or the audit names the language.
    const audit = (await db.query('select * from audit.entry')).rows;
    expect(JSON.stringify([r.body, audit, logs.flatMap((l) => l.mock.calls)])).not.toMatch(/locale|language|"he"|"en"|hebrew|english/i);
    vi.restoreAllMocks();
  });
});

describe('REQ-INS-020: a staff invite is built on the configured console origin (T-1803)', () => {
  const MEMBER_APP = 'https://app.example.com';
  const CONSOLE = 'https://console.example.com';
  const TO = 'origin@example.com';
  let key: Awaited<ReturnType<typeof generateSigningKey>>;
  let bearer: string;
  const prod = (webOrigins?: { memberApp?: string; console?: string }) =>
    createApp({ db, registry: host.registry, market: 'IL', signingKey: key, issuer: 'https://api.zuz.example', clock: () => NOW, identity: app.services.identity, appEnv: 'prod', pii: testPii, ...(webOrigins ? { webOrigins } : {}) });
  const send = (a: App, idem: string, email = TO) =>
    dispatch(a, { method: 'POST', url: `/v1/institutions/${OHR}/staff-invites`, headers: { authorization: `Bearer ${bearer}`, 'idempotency-key': idem }, rawBody: JSON.stringify({ email, role: 'staff' }), now: NOW });
  const mails = (to = TO) => host.simulators.notify.sent.filter((n) => n.to === to);
  const written = async () => (await db.query<{ invites: number; audits: number }>(`select (select count(*)::int from org.staff_invite) as invites, (select count(*)::int from audit.entry) as audits`)).rows[0]!;

  beforeAll(async () => {
    key = await generateSigningKey();
    bearer = (await prod().services.tokens.issue({ partyId: people['rivka']!.partyId, deviceId: 'web-origin', roles: ['member', 'org_admin'] })).accessToken;
  });

  it('in production with no console origin it answers 503 with no invite, no audit row and no message; once it is set the same request sends once', async () => {
    const before = await written();
    const sent = host.simulators.notify.sent.length;
    for (const a of [prod(), prod({ memberApp: MEMBER_APP })]) {
      const r = await send(a, 'origin-staff-01');
      expect([r.status, (r.body as { code: string }).code]).toEqual([503, 'PROVIDER_UNAVAILABLE']);
      expect(JSON.stringify(r.body)).not.toMatch(/CONSOLE_WEB_ORIGIN|MEMBER_APP_URL|console/i);
    }
    expect(await written()).toEqual(before);
    expect(host.simulators.notify.sent).toHaveLength(sent);

    // The console origin alone is enough: the member app's is not asked for.
    const set = prod({ console: CONSOLE });
    const first = await send(set, 'origin-staff-01');
    expect(first.status).toBe(201);
    expect((await send(set, 'origin-staff-01')).body).toEqual(first.body);
    expect(mails().map((n) => n.data['inviteUrl'])).toEqual([expect.stringMatching(/^https:\/\/console\.example\.com\/staff-invite\?token=[\w-]{32}$/)]);
    expect(await written()).toEqual({ invites: before.invites + 1, audits: before.audits + 1 });

    // A key that already sent its invite answers it, origin or no origin; a body that is wrong is still the 422 it was.
    expect(await send(prod(), 'origin-staff-01')).toMatchObject({ status: 201, body: first.body });
    expect((await send(prod(), 'origin-staff-02', 'not-an-address')).status).toBe(422);
    expect(mails()).toHaveLength(1);
  });
});

describe('REQ-INS-020: a staff invite is shown before it is accepted (T-1896)', () => {
  const DAY = 86_400_000;
  let n = 0;
  const nextPhone = () => `+97250123${6000 + n++}`;
  /** A pending invite of Ohr: its token and the expiry instant stored. */
  const invite = async (role: 'staff' | 'finance' | 'admin' = 'staff') => {
    const phone = nextPhone();
    expect((await call('rivka', 'POST', `/institutions/${OHR}/staff-invites`, { phone, role }, { key: `t1896-${phone}` })).status).toBe(201);
    const token = tokenOf(phone);
    const row = (await db.query<{ expires_at: Date }>('select expires_at from org.staff_invite where token_hash = $1', [createHash('sha256').update(token).digest('hex')])).rows[0]!;
    return { token, expires: row.expires_at };
  };
  const join = async (name: string) => {
    await person(name, nextPhone(), ['member']);
    return name;
  };
  const staffAt = (name: string, inst: string, active = true) =>
    db.query(`insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'staff', $3) on conflict (party_id) do update set institution_id = excluded.institution_id, active = excluded.active`, [people[name]!.partyId, inst, active]);
  const view = (who: string, token: string, at?: Date) => call(who, 'GET', `/staff-invites/${token}`, undefined, at ? { at } : {});
  const accept = (who: string, token: string, at?: Date) => call(who, 'POST', `/staff-invites/${token}/accept`, undefined, at ? { at } : {});
  const written = async (who: string) => ({
    staff: (await db.query('select * from org.staff order by party_id')).rows,
    invites: (await db.query('select * from org.staff_invite order by id')).rows,
    acceptances: (await db.query('select * from org.staff_invite_acceptance order by invite_id')).rows,
    requests: (await db.query('select * from ops.approval_request order by id')).rows,
    audit: (await db.query('select count(*)::int as n from audit.entry')).rows,
    roles: (await app.services.identity.findUser(people[who]!.partyId))?.roles,
    messages: host.simulators.notify.sent.length,
  });
  const told = (r: Awaited<ReturnType<typeof call>>) => {
    const { traceId: _, ...rest } = r.body as Record<string, unknown>;
    return { status: r.status, ...rest };
  };
  /** Both calls give this one answer, and neither writes. */
  const refusesBoth = async (who: string, token: string, answer: Record<string, unknown>, at?: Date) => {
    const before = await written(who);
    const shown = told(await view(who, token, at));
    expect(shown).toMatchObject(answer);
    expect(told(await accept(who, token, at))).toEqual(shown);
    expect(await written(who)).toEqual(before);
  };
  const conflict = (reason: string, detail: string) => ({ status: 409, code: 'IDEMPOTENCY_CONFLICT', reason, detail });

  it.each(['staff', 'finance', 'admin'] as const)('a %s invite shows the institution, the role and the end, nothing else, and writes nothing', async (role) => {
    const who = await join(`t1896-${role}`);
    const inv = await invite(role);
    const before = await written(who);
    for (let i = 0; i < 2; i++) {
      const r = await view(who, inv.token);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ institutionName: 'Yeshivat Ohr', role, expiresAt: new Date(NOW.getTime() + 7 * DAY).toISOString() });
    }
    expect(await written(who)).toEqual(before);
    // It is still there to accept.
    expect((await accept(who, inv.token)).status).toBe(200);
  });

  it('an unknown token is 404', async () => {
    const who = await join('t1896-unknown');
    for (const token of ['unknown-token', 'a'.repeat(200)]) await refusesBoth(who, token, { status: 404, code: 'NOT_FOUND', detail: 'Invite not found' });
  });

  it('an invite is shown to its last millisecond, then reads expired', async () => {
    const who = await join('t1896-late');
    const inv = await invite();
    expect((await view(who, inv.token, new Date(inv.expires.getTime() - 1))).status).toBe(200);
    await refusesBoth(who, inv.token, conflict('expired', 'This invite has expired; ask for a new one'), inv.expires);
  });

  it('an invite another person accepted reads accepted, before its end and after', async () => {
    const owner = await join('t1896-owner');
    const other = await join('t1896-other');
    const inv = await invite();
    expect((await accept(owner, inv.token)).status).toBe(200);
    for (const at of [NOW, inv.expires]) await refusesBoth(other, inv.token, conflict('accepted', 'This invite was already accepted'), at);
  });

  it('staff of another institution are told so; staff of this one, or once of another, see the invite', async () => {
    const who = await join('t1896-elsewhere');
    const inv = await invite();
    await staffAt(who, SOLO);
    await refusesBoth(who, inv.token, conflict('other_institution', 'Already staff of another institution'));
    await staffAt(who, SOLO, false);
    expect((await view(who, inv.token)).status).toBe(200);
    await staffAt(who, OHR);
    expect((await view(who, inv.token)).status).toBe(200);
  });

  it('the person who accepted still sees it, also after its end, until they are removed or join another institution', async () => {
    const who = await join('t1896-again');
    const inv = await invite('finance');
    expect((await accept(who, inv.token)).status).toBe(200);
    const before = await written(who);
    for (const at of [NOW, new Date(inv.expires.getTime() + DAY)]) expect(await view(who, inv.token, at)).toMatchObject({ status: 200, body: { institutionName: 'Yeshivat Ohr', role: 'finance' } });
    expect(await written(who)).toEqual(before);
    await staffAt(who, OHR, false);
    await refusesBoth(who, inv.token, conflict('accepted', 'This invite was already accepted'));
    await staffAt(who, SOLO);
    await refusesBoth(who, inv.token, conflict('other_institution', 'Already staff of another institution'));
  });

  /** Runs `change` on the accept's own transaction, just before its first statement that starts with `sql`. */
  const justBefore = (sql: string, change: (tx: SqlClient) => Promise<unknown>) => {
    const real = db.transaction.bind(db);
    let armed = true;
    return vi.spyOn(db, 'transaction').mockImplementation((fn) =>
      real((tx) =>
        fn({
          query: async <R,>(text: string, params?: readonly unknown[]) => {
            if (armed && text.trimStart().startsWith(sql)) {
              armed = false;
              await change(tx);
            }
            return tx.query<R>(text, params);
          },
        }),
      ),
    );
  };

  it('an accept that loses to a change made after its checks carries the reason too', async () => {
    const [first, late] = [await join('t1896-race-first'), await join('t1896-race-late')];
    const taken = await invite();
    let spy = justBefore('insert into org.staff_invite_acceptance', (tx) => tx.query('insert into org.staff_invite_acceptance (invite_id, party_id, accepted_at) select id, $1, $2 from org.staff_invite where token_hash = $3', [people[first]!.partyId, NOW, createHash('sha256').update(taken.token).digest('hex')]));
    expect(told(await accept(late, taken.token))).toMatchObject(conflict('accepted', 'This invite was already accepted'));
    spy.mockRestore();
    const open = await invite();
    spy = justBefore('insert into org.staff ', (tx) => tx.query(`insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'staff', true)`, [people[late]!.partyId, SOLO]));
    expect(told(await accept(late, open.token))).toMatchObject(conflict('other_institution', 'Already staff of another institution'));
    spy.mockRestore();
  });

  it('a person removed between the checks and the heal of a repeat is told the invite was accepted', async () => {
    const who = await join('t1896-heal');
    const inv = await invite();
    expect((await accept(who, inv.token)).status).toBe(200);
    vi.spyOn(app.services.team, 'healRole').mockResolvedValueOnce(false);
    expect(told(await accept(who, inv.token))).toMatchObject(conflict('accepted', 'This invite was already accepted'));
  });

  it('it is open to exactly those who may accept: a signed-in person, in a recovery hold too, never without a session and never a staff token', async () => {
    const who = await join('t1896-held');
    const inv = await invite();
    const paths = [['GET', `/v1/staff-invites/${inv.token}`], ['POST', `/v1/staff-invites/${inv.token}/accept`]] as const;
    const before = await written(who);
    for (const [method, url] of paths) expect(await dispatch(app, { method, url, headers: {}, rawBody: '', now: NOW })).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    for (const op of ['getStaffInvite', 'acceptStaffInvite']) {
      const principal = { kind: 'staff' as const, partyId: people[who]!.partyId, roles: ['admin'], sessionId: 's', deviceId: 'd' };
      expect(await app.handlers[op]!({ method: 'GET', path: '', params: { token: inv.token }, query: {}, headers: {}, body: undefined, principal, traceId: 't', now: NOW })).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    }
    expect(await written(who)).toEqual(before);
    const { partyId } = people[who]!;
    await app.services.identity.setRestriction(partyId, new Date(NOW.getTime() + DAY).toISOString(), 'otp_recovery');
    people[who]!.access = (await app.services.tokens.issue({ partyId, deviceId: 'web-held', roles: ['member'] })).accessToken;
    expect((await view(who, inv.token)).status).toBe(200);
    expect((await accept(who, inv.token)).status).toBe(200);
  });

  it('it stands under the same conditions as accepting: signed in, and in no gate that accepting is not in', () => {
    const of = (id: string) => ROUTES.find((r) => r.operationId === id)!;
    expect(of('getStaffInvite')).toEqual({ method: 'GET', path: '/staff-invites/{token}', operationId: 'getStaffInvite' });
    expect(of('acceptStaffInvite').public).toBeUndefined();
    for (const id of ['getStaffInvite', 'acceptStaffInvite']) expect(CONSENT_GATED_OPERATIONS).not.toContain(id);
  });
});

describe('the last admin: an admin whose account is closed does not count (TST-INS-020, T-2120)', () => {
  const inst = uuidv7(NOW);
  const gone = uuidv7(NOW);
  // The second approver of a grant: still an admin by the row, which is what an approval asks, on a closed account.
  const signer = uuidv7(NOW);
  const account = (party: string, status: 'active' | 'closed') =>
    db.query(
      `insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, $4, $5)
       on conflict (party_id) do update set status = excluded.status`,
      [party, randomBytes(32), randomBytes(16), status, NOW],
    );
  const patch = (body: unknown, key: string) => call('keeper', 'PATCH', `/institutions/${inst}/team/${people['keeper']!.partyId}`, body, { key });
  const row = async (party: string) => (await db.query<{ role: string; active: boolean }>('select role, active from org.staff where party_id = $1', [party])).rows[0];
  const LAST = { status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', detail: expect.stringContaining('at least one admin') } };

  beforeAll(async () => {
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Example School', 'IL')`, [inst]);
    await person('keeper', '+972547712001', ['member', 'org_admin']);
    for (const party of [people['keeper']!.partyId, gone, signer]) await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [party, inst]);
    for (const party of [gone, signer]) await account(party, 'closed');
  });

  it('neither a demotion nor a removal leaves only a closed account as admin', async () => {
    expect(await patch({ role: 'staff' }, 'keeper-demote-1')).toMatchObject(LAST);
    expect(await patch({ active: false }, 'keeper-remove-1')).toMatchObject(LAST);
    expect(await row(people['keeper']!.partyId)).toEqual({ role: 'admin', active: true });
  });

  it('a grant that would demote the only active admin is refused at its approval, and nothing is decided', async () => {
    const keeper = people['keeper']!.partyId;
    const by = { partyId: gone, role: 'org_admin' };
    const grant = await app.services.approvals.request({ kind: 'staff_grant', subject: `staff:${inst}:${keeper}:finance:t2120`, scope: `institution:${inst}`, requestedBy: by, payload: { institutionId: inst, partyId: keeper, role: 'finance', reason: 'r' } }, NOW);
    await app.services.approvals.decide(grant.id, by, 'approve', NOW, { expectedKind: 'staff_grant', reason: 'proposed' });
    await expect(app.services.team.approve(inst, signer, grant.id, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await app.services.approvals.get(grant.id))!.status).toBe('awaiting_second_approval');
    expect(await row(keeper)).toEqual({ role: 'admin', active: true });
  });

  it('a grant that leaves the only active admin an admin is approved', async () => {
    const keeper = people['keeper']!.partyId;
    const by = { partyId: gone, role: 'org_admin' };
    const grant = await app.services.approvals.request({ kind: 'staff_grant', subject: `staff:${inst}:${keeper}:admin:t2120`, scope: `institution:${inst}`, requestedBy: by, payload: { institutionId: inst, partyId: keeper, role: 'admin', reason: 'r' } }, NOW);
    await app.services.approvals.decide(grant.id, by, 'approve', NOW, { expectedKind: 'staff_grant', reason: 'proposed' });
    expect(await app.services.team.approve(inst, signer, grant.id, NOW)).toMatchObject({ grant: { status: 'approved' }, staff: { role: 'admin' } });
  });

  it('with the other account active again, the same change applies', async () => {
    await account(gone, 'active');
    expect(await patch({ role: 'staff' }, 'keeper-demote-2')).toMatchObject({ status: 200, body: { staff: { role: 'staff', active: true } } });
  });
});
