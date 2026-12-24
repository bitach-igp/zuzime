// TST-AGT-008 (T-1865): ending a party's grants revokes every active one once; other rows stay as they are.
// TST-AGT-008, TST-ADM-001 (T-1874): one grant ends with one audit row in the same transaction, over DELETE /agent-grants/{id}
// for a member, who needs no step-up and is served whatever `mcp.enabled` says.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { dispatch } from '../server.ts';
import { signedUp } from '../test-accounts.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { endGrantsFor, revokeGrant } from './grants.ts';

const CLIENT = 'https://assistant.example/oauth/client.json';
const EARLIER = new Date('2026-12-01T09:00:00Z');
const NOW = new Date('2026-12-09T09:00:00Z');
let db: TestDatabase;

const grant = async (partyId: string, status: 'active' | 'revoked' = 'active') => {
  const id = uuidv7();
  await db.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at, revoked_at) values ($1, $2, $3, $4, $5, $6, $7)`, [id, CLIENT, partyId, ['balances:read'], status, EARLIER, status === 'revoked' ? EARLIER : null]);
  return id;
};
const read = async (id: string) => {
  const r = (await db.query<{ status: string; revoked_at: string | Date | null }>('select status, revoked_at from agent.grant where id = $1', [id])).rows[0]!;
  return { status: r.status, revokedAt: r.revoked_at === null ? null : new Date(r.revoked_at).toISOString() };
};

beforeAll(async () => {
  db = await createTestDatabase();
  await db.query(`insert into agent.client (client_id, name, metadata, fetched_at) values ($1, 'Assistant', '{}', now())`, [CLIENT]);
}, 60_000);
afterAll(async () => db.close());

describe('TST-AGT-008: endGrantsFor (T-1865)', () => {
  it('revokes the party\'s active grants once; another party\'s and an already revoked one are unchanged; a second call answers 0', async () => {
    const party = uuidv7();
    const other = uuidv7();
    const mine = [await grant(party), await grant(party)];
    const old = await grant(party, 'revoked');
    const theirs = await grant(other);
    expect(await endGrantsFor(db, party, NOW)).toBe(2);
    for (const id of mine) expect(await read(id)).toEqual({ status: 'revoked', revokedAt: NOW.toISOString() });
    expect(await read(old)).toEqual({ status: 'revoked', revokedAt: EARLIER.toISOString() });
    expect(await read(theirs)).toEqual({ status: 'active', revokedAt: null });
    expect(await endGrantsFor(db, party, new Date(NOW.getTime() + 60_000))).toBe(0);
    expect(await read(mine[0]!)).toEqual({ status: 'revoked', revokedAt: NOW.toISOString() });
  });
});

describe('TST-AGT-008, TST-ADM-001: one grant ends with one audit row (T-1874)', () => {
  let app: App;
  const rows = async (partyId: string) => (await db.query<{ actor_id: string; actor_role: string; action: string; subject: string; reason: string; payload: Record<string, unknown> }>('select actor_id, actor_role, action, subject, reason, payload from audit.entry where subject = $1 order by seq', [partyId])).rows;
  const member = async () => {
    const partyId = await signedUp(app.services.identity, uuidv7());
    const { accessToken } = await app.services.tokens.issue({ partyId, roles: ['member'], deviceId: 'd1' });
    const revoke = (grantId: string) => dispatch(app, { method: 'DELETE', url: `/agent-grants/${grantId}`, headers: { authorization: `Bearer ${accessToken}` }, rawBody: '', now: NOW });
    return { partyId, revoke };
  };
  const byMember = (partyId: string, grantId: string) => ({ grantId, partyId, by: { partyId, role: 'member' }, reason: 'member revoked the assistant' });

  beforeAll(async () => {
    app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'mcp.enabled': false }) });
  });

  it('a member\'s revoke writes one row with actor role member; a second is NOT_FOUND and writes none', async () => {
    const m = await member();
    const id = await grant(m.partyId);
    const kept = await grant(m.partyId);
    expect((await m.revoke(id)).status).toBe(204);
    expect(await read(id)).toEqual({ status: 'revoked', revokedAt: NOW.toISOString() });
    expect(await read(kept)).toEqual({ status: 'active', revokedAt: null });
    const row = { actor_id: m.partyId, actor_role: 'member', action: 'agent.grant.revoke', subject: m.partyId, reason: 'member revoked the assistant', payload: { grantId: id, clientId: CLIENT } };
    expect(await rows(m.partyId)).toEqual([row]);
    expect((await m.revoke(id)).body).toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(await rows(m.partyId)).toEqual([row]);
    expect(await app.services.audit.verify()).toMatchObject({ ok: true });
  });

  it('another member\'s grant is NOT_FOUND and unchanged, and so is an id that names none', async () => {
    const m = await member();
    const other = await member();
    const theirs = await grant(other.partyId);
    for (const id of [theirs, uuidv7(), 'not-an-id']) expect((await m.revoke(id)).body, id).toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(await read(theirs)).toEqual({ status: 'active', revokedAt: null });
    expect(await rows(m.partyId)).toEqual([]);
    expect(await rows(other.partyId)).toEqual([]);
  });

  it('two revokes at once write one row', async () => {
    const party = uuidv7();
    const id = await grant(party);
    const both = await Promise.all([revokeGrant(db, app.services.audit, byMember(party, id), NOW), revokeGrant(db, app.services.audit, byMember(party, id), NOW)]);
    expect(both.sort()).toEqual([false, true]);
    expect(await rows(party)).toHaveLength(1);
    expect(await app.services.audit.verify()).toMatchObject({ ok: true });
  });

  it('a failure in the audit write leaves the grant active', async () => {
    const m = await member();
    const id = await grant(m.partyId);
    await db.query(`create function audit.refuse() returns trigger language plpgsql as $$ begin raise exception 'injected'; end $$`);
    await db.query('create trigger refuse before insert on audit.entry for each row execute function audit.refuse()');
    try {
      expect((await m.revoke(id)).status).toBe(500);
      expect(await read(id)).toEqual({ status: 'active', revokedAt: null });
      expect(await rows(m.partyId)).toEqual([]);
    } finally {
      await db.query('drop trigger refuse on audit.entry');
      await db.query('drop function audit.refuse()');
    }
    expect((await m.revoke(id)).status).toBe(204);
    expect(await rows(m.partyId)).toHaveLength(1);
  });
});
