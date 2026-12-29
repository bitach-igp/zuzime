// T-1015 the member's consent (TST-AGT-010, consent rows; ADR-009): the screen reads the client and each scope with
// its tier; approve without a fresh step-up answers STEP_UP_REQUIRED; approving two of three scopes creates a grant
// with those two and a one-time code stored only as a hash; a second approval for the same client updates that
// grant; after that grant ends an approval makes a new one, and the database holds one active grant for a member and a client
// (T-2251); an expired or decided request answers 409; another member's request answers 404; deny returns
// access_denied with the state; with mcp.enabled off, 404. A blocked client (T-1873) is neither shown nor approved, and a block
// and an approval cannot pass each other. A grant and its audit row are written together (T-2030).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { AssistantClientAdmin } from '../admin/assistants.ts';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import type { Database, SqlClient } from '../db.ts';
import type { Fetcher, Resolver } from '../mcp/cimd.ts';
import { dispatch } from '../server.ts';
import { createMigratedPGlite, createTestDatabase, type TestDatabase } from '../test-db.ts';
import { codeHash, ConsentService } from './consent.ts';

let db: TestDatabase;
let app: App;
const NOW = new Date('2026-11-10T09:00:00Z');
const ISSUER = 'https://api.zuz.example';
const CLIENT = 'https://assistant.example/oauth/client.json';
const REDIRECT = 'https://assistant.example/oauth/callback';
const challenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url');
const devices = new Map<string, SimPasskeyDevice>();
const people: Record<'dana' | 'avi', { partyId: string; access: string; stepUp: string }> = { dana: { partyId: '', access: '', stepUp: '' }, avi: { partyId: '', access: '', stepUp: '' } };

const resolve: Resolver = async () => ['93.184.216.34'];
const fetchDoc: Fetcher = async (url) => {
  const body = JSON.stringify({ client_id: url, client_name: 'Trip Planner', client_uri: 'https://home.tripplanner.example/about', redirect_uris: [REDIRECT] });
  return { status: 200, headers: { get: () => null }, text: async () => body };
};

/** A member with a passkey and a fresh step-up, as in the payout tests. */
async function person(phone: string) {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Phone' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Phone', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  devices.set(phone, device);
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  return { partyId: principal.partyId, access, stepUp: (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken };
}
/** An assistant's authorization request (T-1014), answered with its id. */
async function requested(scope = 'balances:read transactions:read card:freeze'): Promise<string> {
  const q = new URLSearchParams({ response_type: 'code', client_id: CLIENT, redirect_uri: REDIRECT, state: 's-1', scope, code_challenge: challenge, code_challenge_method: 'S256', resource: `${ISSUER}/mcp` });
  const r = await dispatch(app, { method: 'GET', url: `/oauth/authorize?${q}`, headers: {}, rawBody: '', now: NOW });
  return new URL(r.headers!['location']!).pathname.split('/').pop()!;
}
const call = (who: { access: string; stepUp?: string }, method: string, url: string, body?: unknown, now = NOW) =>
  dispatch(app, { method, url, headers: { authorization: `Bearer ${who.access}`, ...(who.stepUp ? { 'x-step-up': who.stepUp } : {}) }, rawBody: body === undefined ? '' : JSON.stringify(body), now });

beforeAll(async () => {
  db = await createTestDatabase();
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: ISSUER, clock: () => NOW, oauth: { consentUrl: 'https://app.zuz.example/connect' }, cimd: { resolve, fetch: fetchDoc }, flags: new StaticFlags(undefined, { 'mcp.enabled': true }) });
  people.dana = await person('+972501250001');
  people.avi = await person('+972501250002');
}, 60_000);
afterAll(async () => db.close());

describe('TST-AGT-010: consent (T-1015)', () => {
  it('reads the client and each scope with its tier; another member then sees 404', async () => {
    const id = await requested();
    const view = await call(people.dana, 'GET', `/oauth/requests/${id}`);
    expect(view.body).toEqual({ id, client: { id: CLIENT, name: 'Trip Planner', uri: 'https://home.tripplanner.example/about', host: 'assistant.example' }, scopes: [{ scope: 'balances:read', tier: 'T0' }, { scope: 'transactions:read', tier: 'T0' }, { scope: 'card:freeze', tier: 'T1' }], expiresAt: new Date(NOW.getTime() + 10 * 60_000).toISOString() });
    expect((await call(people.avi, 'GET', `/oauth/requests/${id}`)).status).toBe(404);
    expect((await call({ access: people.avi.access, stepUp: people.avi.stepUp }, 'POST', `/oauth/requests/${id}/approve`, { scopes: ['balances:read'] })).status).toBe(404);
  });

  it('approve needs a fresh step-up; two of three scopes make the grant, with a one-time code kept only as a hash', async () => {
    const id = await requested();
    expect((await call({ access: people.dana.access }, 'POST', `/oauth/requests/${id}/approve`, { scopes: ['balances:read'] })).body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect((await call(people.dana, 'POST', `/oauth/requests/${id}/approve`, { scopes: ['balances:read', 'p2p:propose'] })).status).toBe(422);
    const ok = await call(people.dana, 'POST', `/oauth/requests/${id}/approve`, { scopes: ['balances:read', 'card:freeze'] });
    const to = new URL((ok.body as { redirect: string }).redirect);
    expect([`${to.origin}${to.pathname}`, to.searchParams.get('state'), to.searchParams.get('iss')]).toEqual([REDIRECT, 's-1', ISSUER]);
    const code = to.searchParams.get('code')!;
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const row = (await db.query<{ status: string; scopes: string[]; grant_id: string; code_hash: Uint8Array; code_expires_at: Date }>('select status, scopes, grant_id, code_hash, code_expires_at from agent.authorization_request where id = $1', [id])).rows[0]!;
    expect(row).toMatchObject({ status: 'approved', scopes: ['balances:read', 'card:freeze'] });
    expect(Buffer.from(row.code_hash).equals(codeHash(code))).toBe(true);
    expect(JSON.stringify(row)).not.toContain(code);
    expect(new Date(row.code_expires_at).getTime() - NOW.getTime()).toBe(60_000);
    expect((await db.query('select scopes, status from agent.grant where id = $1', [row.grant_id])).rows[0]).toEqual({ scopes: ['balances:read', 'card:freeze'], status: 'active' });
    // Decided once: a second tap, or a deny after it, finds it decided.
    expect((await call(people.dana, 'POST', `/oauth/requests/${id}/approve`, { scopes: ['balances:read'] })).status).toBe(409);
    expect((await call(people.dana, 'POST', `/oauth/requests/${id}/deny`)).status).toBe(409);
  });

  it('a second approval for the same assistant updates the member\'s one grant', async () => {
    const before = (await db.query<{ id: string }>(`select id from agent.grant where party_id = $1 and client_id = $2 and status = 'active'`, [people.dana.partyId, CLIENT])).rows;
    expect(before).toHaveLength(1);
    const id = await requested('balances:read esim:read');
    await call(people.dana, 'POST', `/oauth/requests/${id}/approve`, { scopes: ['esim:read'] });
    const after = (await db.query<{ id: string; scopes: string[] }>(`select id, scopes from agent.grant where party_id = $1 and client_id = $2 and status = 'active'`, [people.dana.partyId, CLIENT])).rows;
    expect(after).toEqual([{ id: before[0]!.id, scopes: ['esim:read'] }]);
  });

  it('T-1971: a pending request over stored metadata that may not be shown is neither shown nor approved, and can be denied', async () => {
    const id = await requested();
    const kept = (await db.query<{ metadata: unknown; name: string }>('select metadata, name from agent.client where client_id = $1', [CLIENT])).rows[0]!;
    try {
      for (const [name, extra] of [['a\u202Eb', {}], ['\u2800', {}], ['Trip Planner', { client_uri: 'http://home.tripplanner.example' }]] as const) {
        await db.query('update agent.client set name = $2, metadata = metadata || $3::jsonb where client_id = $1', [CLIENT, name, JSON.stringify(extra)]);
        expect((await call(people.dana, 'GET', `/oauth/requests/${id}`)).body).toMatchObject({ code: 'AGENT_NOT_ALLOWED' });
        expect((await call(people.dana, 'POST', `/oauth/requests/${id}/approve`, { scopes: ['balances:read'] })).body).toMatchObject({ code: 'AGENT_NOT_ALLOWED' });
      }
      expect((await call(people.dana, 'POST', `/oauth/requests/${id}/deny`)).status).toBe(200);
    } finally {
      await db.query('update agent.client set name = $2, metadata = $3 where client_id = $1', [CLIENT, kept.name, JSON.stringify(kept.metadata)]);
    }
  });

  it('deny answers access_denied with the state; an expired request answers 409; nonsense ids answer 404', async () => {
    const id = await requested();
    const denied = new URL(((await call(people.avi, 'POST', `/oauth/requests/${id}/deny`)).body as { redirect: string }).redirect);
    expect([denied.searchParams.get('error'), denied.searchParams.get('state'), denied.searchParams.has('code')]).toEqual(['access_denied', 's-1', false]);
    // Expired in the table rather than by moving the clock, which would expire the member's bearer too.
    const late = await requested();
    await db.query(`update agent.authorization_request set expires_at = $2 where id = $1`, [late, new Date(NOW.getTime() - 1)]);
    expect((await call(people.avi, 'GET', `/oauth/requests/${late}`)).status).toBe(409);
    expect((await call(people.avi, 'GET', `/oauth/requests/${uuidv7()}`)).status).toBe(404);
    expect((await call(people.avi, 'GET', '/oauth/requests/not-an-id')).status).toBe(404);
  });
});

/** A session of an account recovered so that the 24-hour hold ends at `until`, with its own fresh step-up. */
async function recovered(phone: string, until: Date) {
  const s = app.services;
  const who = await person(phone);
  await s.identity.setRestriction(who.partyId, until.toISOString(), 'otp_recovery');
  const access = (await s.tokens.issue({ partyId: who.partyId, deviceId: `web-${phone}`, roles: ['member'] })).accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await devices.get(phone)!.authenticate(su.options))).stepUpToken;
  return { partyId: who.partyId, access, stepUp };
}
/** Everything an approval could write. */
const written = async (id: string) => ({
  request: (await db.query('select * from agent.authorization_request where id = $1', [id])).rows[0],
  grants: (await db.query('select * from agent.grant order by id')).rows,
  audit: (await db.query(`select count(*)::int as n from audit.entry where action = 'agent.grant.approve'`)).rows[0],
});

describe('TST-AUTH-003: the 24-hour recovery hold covers an assistant grant (T-1741)', () => {
  // The last minute of a hold: it started RECOVERY_HOLD_MS before `until`.
  const started = NOW.getTime() + 60_000 - RECOVERY_HOLD_MS;
  const until = new Date(started + RECOVERY_HOLD_MS);
  const before = new Date(until.getTime() - 1);
  let noa: Awaited<ReturnType<typeof recovered>>;
  beforeAll(async () => {
    noa = await recovered('+972501250003', until);
  });

  it('approve is refused with RECOVERY_HOLD to the last millisecond, writes nothing, and works when the hold ends', async () => {
    const id = await requested();
    const untouched = await written(id);
    for (const now of [NOW, before]) {
      const r = await call(noa, 'POST', `/oauth/requests/${id}/approve`, { scopes: ['balances:read'] }, now);
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ code: 'RECOVERY_HOLD', restrictedUntil: until.toISOString() });
    }
    expect(await written(id)).toEqual(untouched);
    expect((await call(noa, 'POST', `/oauth/requests/${id}/approve`, { scopes: ['balances:read'] }, until)).status).toBe(200);
    expect((await db.query('select scopes, status from agent.grant where party_id = $1', [noa.partyId])).rows).toEqual([{ scopes: ['balances:read'], status: 'active' }]);
  });

  it('in the hold a grant\'s scopes cannot be raised, while viewing, denying and revoking stay open', async () => {
    const grant = async () => (await db.query<{ id: string; scopes: string[]; status: string }>('select id, scopes, status from agent.grant where party_id = $1', [noa.partyId])).rows[0]!;
    const held = await grant();
    expect((await call(noa, 'GET', '/agent-grants')).body).toMatchObject({ items: [{ clientName: 'Trip Planner', clientHost: 'assistant.example' }] });
    const id = await requested('balances:read esim:read');
    expect((await call(noa, 'GET', `/oauth/requests/${id}`)).status).toBe(200);
    expect((await call(noa, 'POST', `/oauth/requests/${id}/approve`, { scopes: ['balances:read', 'esim:read'] })).body).toMatchObject({ code: 'RECOVERY_HOLD' });
    expect(await grant()).toEqual(held);
    expect((await call(noa, 'POST', `/oauth/requests/${id}/deny`)).status).toBe(200);
    expect((await call(noa, 'DELETE', `/agent-grants/${held.id}`)).status).toBe(204);
    expect((await grant()).status).toBe('revoked');
  });
});

describe('a grant outlives the rules on what a new request may show (T-1971)', () => {
  it('a grant whose stored name fails the rule is still listed with its host, and can be revoked', async () => {
    const who = await person('+972501250009');
    const id = await requested();
    expect((await call(who, 'GET', `/oauth/requests/${id}`)).status).toBe(200);
    expect((await call(who, 'POST', `/oauth/requests/${id}/approve`, { scopes: ['balances:read'] })).status).toBe(200);
    const name = (await db.query<{ name: string }>('select name from agent.client where client_id = $1', [CLIENT])).rows[0]!.name;
    const bad = 'Trip\u202EPlanner';
    await db.query('update agent.client set name = $2 where client_id = $1', [CLIENT, bad]);
    try {
      const listed = (await call(who, 'GET', '/agent-grants')).body as { items: { id: string }[] };
      expect(listed).toMatchObject({ items: [{ clientName: bad, clientHost: 'assistant.example' }] });
      expect((await call(who, 'DELETE', `/agent-grants/${listed.items[0]!.id}`)).status).toBe(204);
      expect((await db.query('select status from agent.grant where party_id = $1', [who.partyId])).rows).toEqual([{ status: 'revoked' }]);
    } finally {
      await db.query('update agent.client set name = $2 where client_id = $1', [CLIENT, name]);
    }
  });
});

describe('an approval is decided against the account and the session as they are (T-1889, REQ-AGT-010, REQ-AUTH-003)', () => {
  /** A member as the handler saw them, and a request of theirs: what follows happens between the handler's checks and the write. */
  async function passedTheHandler(phone: string) {
    const who = await person(phone);
    const { sessionId } = await app.services.tokens.verifyAccess(who.access);
    const id = await requested();
    expect((await call(who, 'GET', `/oauth/requests/${id}`)).status).toBe(200);
    const approve = () => app.services.consent.approve(id, { partyId: who.partyId, sessionId }, ['balances:read'], NOW);
    return { who, sessionId, id, approve, untouched: await written(id) };
  }

  it('a closed account: 401, and no grant, code or audit row', async () => {
    const s = await passedTheHandler('+972501250004');
    await app.services.identity.setUserStatus(s.who.partyId, 'closed');
    await expect(s.approve()).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await written(s.id)).toEqual(s.untouched);
  });

  it('a session revoked since: 401, and no grant, code or audit row', async () => {
    const s = await passedTheHandler('+972501250005');
    await app.services.identity.revokeSession(s.sessionId, 'otp_recovery', NOW.toISOString());
    await expect(s.approve()).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await written(s.id)).toEqual(s.untouched);
  });

  it('a recovery hold set since: RECOVERY_HOLD with its end, no grant or code; the approval works when the hold ends', async () => {
    const s = await passedTheHandler('+972501250006');
    const until = new Date(NOW.getTime() + 1).toISOString();
    await app.services.identity.setRestriction(s.who.partyId, until, 'otp_recovery');
    await expect(s.approve()).rejects.toMatchObject({ code: 'RECOVERY_HOLD', extra: { restrictedUntil: until } });
    expect(await written(s.id)).toEqual(s.untouched);
    await app.services.identity.setRestriction(s.who.partyId, NOW.toISOString(), 'otp_recovery');
    await expect(s.approve()).resolves.toHaveProperty('redirect');
  });
});

describe('TST-AGT-010: a blocked client (T-1873)', () => {
  const staff = { partyId: uuidv7(NOW), role: 'compliance' };
  const clients = () => new AssistantClientAdmin(db, app.services.cimd, app.services.audit);
  const block = () => clients().block(CLIENT, 'Reported', staff, randomUUID(), NOW);
  const active = async (partyId: string) => (await db.query(`select id from agent.grant where party_id = $1 and status = 'active'`, [partyId])).rows;
  let gil: Awaited<ReturnType<typeof person>>;
  beforeAll(async () => {
    gil = await person('+972501250010');
  });
  afterEach(async () => {
    await clients().unblock(CLIENT, 'Cleared', staff, randomUUID(), NOW);
  });

  it('a request stored before the block is refused on view and approve, no grant appears, and it can still be denied', async () => {
    const id = await requested();
    expect((await call(gil, 'GET', `/oauth/requests/${id}`)).status).toBe(200);
    await block();
    const untouched = await written(id);
    for (const r of [await call(gil, 'GET', `/oauth/requests/${id}`), await call(gil, 'POST', `/oauth/requests/${id}/approve`, { scopes: ['balances:read'] })]) {
      expect(r.body).toMatchObject({ code: 'AGENT_NOT_ALLOWED', status: 403 });
    }
    expect(await written(id)).toEqual(untouched);
    expect((await call(gil, 'POST', `/oauth/requests/${id}/deny`)).status).toBe(200);
  });

  it('an approval then a block: the block ends the grant the approval made', async () => {
    const id = await requested();
    expect((await call(gil, 'POST', `/oauth/requests/${id}/approve`, { scopes: ['balances:read'] })).status).toBe(200);
    expect(await active(gil.partyId)).toHaveLength(1);
    await block();
    expect(await active(gil.partyId)).toEqual([]);
  });

  it('a block that commits after the approval passed its first checks: the approval sees it and makes no grant', async () => {
    const id = await requested();
    const { sessionId } = await app.services.tokens.verifyAccess(gil.access);
    const identity: ConstructorParameters<typeof ConsentService>[3] = { withTransaction: async (fn) => (await block(), app.services.identity.withTransaction(fn)) };
    const racing = new ConsentService(db, app.services.audit, { issuer: ISSUER }, identity);
    expect((await call(gil, 'GET', `/oauth/requests/${id}`)).status).toBe(200); // the first open claims the request
    const untouched = await written(id);
    await expect(racing.approve(id, { partyId: gil.partyId, sessionId }, ['balances:read'], NOW)).rejects.toMatchObject({ code: 'AGENT_NOT_ALLOWED' });
    expect(await written(id)).toEqual(untouched);
    expect(await active(gil.partyId)).toEqual([]);
  });

  it('the approval holds the client row for share, in its transaction, before it touches a grant', async () => {
    const id = await requested();
    const { sessionId } = await app.services.tokens.verifyAccess(gil.access);
    const statements: string[] = [];
    const recorded = (tx: SqlClient): SqlClient => ({ query: (text, params) => (statements.push(text), tx.query(text, params)) });
    const spy: Database = { query: db.query, transaction: (fn) => db.transaction((tx) => fn(recorded(tx))) };
    await new ConsentService(spy, app.services.audit, { issuer: ISSUER }, app.services.identity).approve(id, { partyId: gil.partyId, sessionId }, ['balances:read'], NOW);
    expect(statements[0]).toMatch(/from agent\.client where client_id = \$1 for share$/);
    expect(statements.slice(1).some((s) => s.includes('agent.grant'))).toBe(true);
  });
});

describe('TST-AGT-010: a grant and its audit row are written together (T-2030)', () => {
  const REASON = 'Approved an assistant';
  const rows = async (partyId: string) => (await db.query(`select actor_id, actor_role, action, subject, reason, payload from audit.entry where action = 'agent.grant.approve' and subject = $1 order by seq`, [partyId])).rows;
  const grants = async (partyId: string) => (await db.query<{ id: string; scopes: string[] }>('select id, scopes from agent.grant where party_id = $1', [partyId])).rows;
  const approve = (who: Awaited<ReturnType<typeof person>>, id: string, scopes: string[]) => call(who, 'POST', `/oauth/requests/${id}/approve`, { scopes });
  /** While `fn` runs, the audit table takes no new row. */
  async function auditRefused(fn: () => Promise<void>) {
    await db.query(`create function audit.refuse() returns trigger language plpgsql as $$ begin raise exception 'injected'; end $$`);
    await db.query('create trigger refuse before insert on audit.entry for each row execute function audit.refuse()');
    try {
      await fn();
    } finally {
      await db.query('drop trigger refuse on audit.entry');
      await db.query('drop function audit.refuse()');
    }
  }

  it('an audit write that fails leaves no grant, no changed scopes and a pending request, which can then be approved', async () => {
    const who = await person('+972501250011');
    // First for a new grant, then for one that replaces the scopes of the active grant.
    for (const scopes of [['balances:read'], ['card:freeze']]) {
      const id = await requested();
      expect((await call(who, 'GET', `/oauth/requests/${id}`)).status).toBe(200); // the first open claims the request
      const untouched = await written(id);
      expect(untouched.request).toMatchObject({ status: 'pending' });
      await auditRefused(async () => {
        expect((await approve(who, id, scopes)).status).toBe(500);
      });
      expect(await written(id)).toEqual(untouched);
      expect((await approve(who, id, scopes)).status).toBe(200);
      expect((await grants(who.partyId)).map((g) => g.scopes)).toEqual([scopes]);
    }
  });

  it('an approval writes one row with a fixed reason, for a new grant and for replaced scopes', async () => {
    const who = await person('+972501250012');
    expect((await approve(who, await requested(), ['balances:read'])).status).toBe(200);
    const grantId = (await grants(who.partyId))[0]!.id;
    const row = (scopes: string[]) => ({ actor_id: who.partyId, actor_role: 'member', action: 'agent.grant.approve', subject: who.partyId, reason: REASON, payload: { grantId, clientId: CLIENT, scopes } });
    expect(await rows(who.partyId)).toEqual([row(['balances:read'])]);
    expect((await approve(who, await requested(), ['card:freeze'])).status).toBe(200);
    expect(await rows(who.partyId)).toEqual([row(['balances:read']), row(['card:freeze'])]);
    expect(await app.services.audit.verify()).toMatchObject({ ok: true });
  });

  it('a refused approval writes no row: a blocked client, a held account, a decided request', async () => {
    const who = await person('+972501250013');
    const { sessionId } = await app.services.tokens.verifyAccess(who.access);
    const member = { partyId: who.partyId, sessionId };
    const id = await requested();
    expect((await call(who, 'GET', `/oauth/requests/${id}`)).status).toBe(200);

    const clients = new AssistantClientAdmin(db, app.services.cimd, app.services.audit);
    const staff = { partyId: uuidv7(NOW), role: 'compliance' };
    await clients.block(CLIENT, 'Reported', staff, randomUUID(), NOW);
    try {
      await expect(app.services.consent.approve(id, member, ['balances:read'], NOW)).rejects.toMatchObject({ code: 'AGENT_NOT_ALLOWED' });
    } finally {
      await clients.unblock(CLIENT, 'Cleared', staff, randomUUID(), NOW);
    }

    await app.services.identity.setRestriction(who.partyId, new Date(NOW.getTime() + 1).toISOString(), 'otp_recovery');
    await expect(app.services.consent.approve(id, member, ['balances:read'], NOW)).rejects.toMatchObject({ code: 'RECOVERY_HOLD' });
    await app.services.identity.setRestriction(who.partyId, NOW.toISOString(), 'otp_recovery');

    // Decided after the approval passed its first checks, and then found decided before them.
    const identity: ConstructorParameters<typeof ConsentService>[3] = { withTransaction: async (fn) => (await app.services.consent.deny(id, who.partyId, NOW), app.services.identity.withTransaction(fn)) };
    await expect(new ConsentService(db, app.services.audit, { issuer: ISSUER }, identity).approve(id, member, ['balances:read'], NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(app.services.consent.approve(id, member, ['balances:read'], NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

    expect(await rows(who.partyId)).toEqual([]);
    expect(await grants(who.partyId)).toEqual([]);
  });

  it('the row is the last write of the transaction, after the grant and the request', async () => {
    const who = await person('+972501250014');
    const { sessionId } = await app.services.tokens.verifyAccess(who.access);
    const id = await requested();
    const statements: string[] = [];
    const recorded = (tx: SqlClient): SqlClient => ({ query: (text, params) => (statements.push(text), tx.query(text, params)) });
    const spy: Database = { query: db.query, transaction: (fn) => db.transaction((tx) => fn(recorded(tx))) };
    await new ConsentService(spy, app.services.audit, { issuer: ISSUER }, app.services.identity).approve(id, { partyId: who.partyId, sessionId }, ['balances:read'], NOW);
    const at = (part: string) => statements.findIndex((s) => s.includes(part));
    expect(at('insert into agent.grant')).toBeGreaterThanOrEqual(0);
    expect(at('update agent.authorization_request')).toBeGreaterThan(at('insert into agent.grant'));
    expect(at('pg_advisory_xact_lock')).toBeGreaterThan(at('update agent.authorization_request'));
    expect(at('insert into audit.entry')).toBe(statements.length - 1);
  });
});

describe('TST-AGT-008, TST-AGT-010: one active grant for each assistant, held by the database (T-2251)', () => {
  const OTHER = 'https://other.example/oauth/client.json';
  const add = (on: Pick<SqlClient, 'query'>, id: string, partyId: string, clientId: string, status: 'active' | 'revoked', created: Date = NOW) =>
    on.query('insert into agent.grant (id, client_id, party_id, scopes, status, created_at, revoked_at) values ($1, $2, $3, $4, $5, $6, $7)', [id, clientId, partyId, ['balances:read'], status, created, status === 'revoked' ? created : null]);

  it('a second approval keeps the grant\'s id and creation time; after the member ends it, an approval makes a new one', async () => {
    const who = await person('+972501250015');
    const approve = async (scopes: string[]) => {
      const id = await requested();
      expect((await call(who, 'POST', `/oauth/requests/${id}/approve`, { scopes })).status).toBe(200);
      return (await db.query<{ grant_id: string }>('select grant_id from agent.authorization_request where id = $1', [id])).rows[0]!.grant_id;
    };
    const grants = async () => (await db.query<{ id: string; scopes: string[]; status: string; created_at: Date }>('select id, scopes, status, created_at from agent.grant where party_id = $1 order by id', [who.partyId])).rows;
    const first = await approve(['balances:read']);
    const made = (await grants())[0]!.created_at;
    expect(await approve(['card:freeze'])).toBe(first);
    expect(await grants()).toEqual([{ id: first, scopes: ['card:freeze'], status: 'active', created_at: made }]);
    expect((await call(who, 'DELETE', `/agent-grants/${first}`)).status).toBe(204);
    const next = await approve(['transactions:read']);
    expect(next).not.toBe(first);
    expect((await grants()).map((g) => [g.id, g.status, g.scopes]).sort()).toEqual([[first, 'revoked', ['card:freeze']], [next, 'active', ['transactions:read']]].sort());
  });

  it('the database refuses a second active row for a member and a client, and takes a second ended one', async () => {
    await db.query(`insert into agent.client (client_id, name, metadata, fetched_at) values ($1, 'Other', '{}', $2) on conflict do nothing`, [OTHER, NOW]);
    const [partyId, other] = [uuidv7(), uuidv7()];
    await add(db, uuidv7(), partyId, CLIENT, 'active');
    await expect(add(db, uuidv7(), partyId, CLIENT, 'active')).rejects.toThrow(/grant_one_active_per_member_client/);
    await add(db, uuidv7(), partyId, CLIENT, 'revoked');
    await add(db, uuidv7(), partyId, CLIENT, 'revoked');
    await add(db, uuidv7(), partyId, OTHER, 'active');
    await add(db, uuidv7(), other, CLIENT, 'active');
    expect((await db.query('select 1 from agent.grant where party_id = $1', [partyId])).rows).toHaveLength(4);
  });

  it('the migration keeps the newest active grant of each member and client, ends the older ones and leaves the rest as they were', async () => {
    const pg = await createMigratedPGlite();
    try {
      await pg.exec('drop index if exists agent.grant_one_active_per_member_client');
      const on: Pick<SqlClient, 'query'> = { query: async <R,>(text: string, params?: readonly unknown[]) => ({ rows: (await pg.query<R>(text, params ? [...params] : undefined)).rows, rowCount: 0 }) };
      for (const c of [CLIENT, OTHER]) await on.query(`insert into agent.client (client_id, name, metadata, fetched_at) values ($1, 'A', '{}', $2)`, [c, NOW]);
      const [partyId, other] = [uuidv7(), uuidv7()];
      const at = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
      const id = (n: number) => `00000000-0000-7000-8000-00000000000${n}`;
      // The newest active row has the lowest id, so creation time decides before the id does.
      await add(on, id(1), partyId, CLIENT, 'active', at(1));
      await add(on, id(2), partyId, CLIENT, 'active', at(3));
      await add(on, id(3), partyId, CLIENT, 'active', at(2));
      // Ended rows, one older and one newer than every active one.
      await add(on, id(4), partyId, CLIENT, 'revoked', at(5));
      await add(on, id(5), partyId, CLIENT, 'revoked', at(0));
      // Two made at the same instant: one is kept.
      await add(on, id(6), other, CLIENT, 'active', at(4));
      await add(on, id(7), other, CLIENT, 'active', at(4));
      // The only active row of its pair, older than the others.
      await add(on, id(8), partyId, OTHER, 'active', at(9));
      const started = (await on.query<{ t: Date }>('select now() as t')).rows[0]!.t;
      await pg.exec(readFileSync(new URL('../../../../db/migrations/agent/0003_one_active_grant.sql', import.meta.url), 'utf8'));
      const rows = (await on.query<{ id: string; status: string; revoked_at: Date | null }>('select id, status, revoked_at from agent.grant order by id')).rows;
      expect(rows.map((r) => [r.id, r.status])).toEqual([
        [id(1), 'active'], [id(2), 'revoked'], [id(3), 'revoked'], [id(4), 'revoked'], [id(5), 'revoked'], [id(6), 'revoked'], [id(7), 'active'], [id(8), 'active'],
      ]);
      const ended = (n: number) => rows.find((r) => r.id === id(n))!.revoked_at!.getTime();
      for (const n of [2, 3, 6]) expect(ended(n)).toBeGreaterThanOrEqual(started.getTime());
      expect([ended(4), ended(5)]).toEqual([at(5).getTime(), at(0).getTime()]);
      await expect(add(on, id(9), partyId, CLIENT, 'active')).rejects.toThrow(/grant_one_active_per_member_client/);
    } finally {
      await pg.close();
    }
  }, 60_000);
});
