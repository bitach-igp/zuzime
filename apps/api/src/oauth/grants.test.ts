// TST-AGT-008 (T-1865): ending a party's grants revokes every active one once; other rows stay as they are.
// TST-AGT-008, TST-ADM-001 (T-1874): one grant ends with one audit row in the same transaction, over DELETE /agent-grants/{id}
// for a member, who needs no step-up and is served whatever `mcp.enabled` says.
// TST-AGT-001, TST-AGT-006 (T-2172): the end of a grant declines its pending proposals in the same transaction.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { intentKey } from '../intents/service.ts';
import { dispatch } from '../server.ts';
import { signedUp } from '../test-accounts.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { closeIntents, endGrantsFor, revokeGrant } from './grants.ts';

const CLIENT = 'https://assistant.example/oauth/client.json';
/** A second assistant: a member has one active grant for each (T-2251). */
const SECOND = 'https://second.example/oauth/client.json';
const EARLIER = new Date('2026-12-01T09:00:00Z');
const NOW = new Date('2026-12-09T09:00:00Z');
let db: TestDatabase;

const grant = async (partyId: string, status: 'active' | 'revoked' = 'active', clientId = CLIENT) => {
  const id = uuidv7();
  await db.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at, revoked_at) values ($1, $2, $3, $4, $5, $6, $7)`, [id, clientId, partyId, ['balances:read'], status, EARLIER, status === 'revoked' ? EARLIER : null]);
  return id;
};
const read = async (id: string) => {
  const r = (await db.query<{ status: string; revoked_at: string | Date | null }>('select status, revoked_at from agent.grant where id = $1', [id])).rows[0]!;
  return { status: r.status, revokedAt: r.revoked_at === null ? null : new Date(r.revoked_at).toISOString() };
};

beforeAll(async () => {
  db = await createTestDatabase();
  for (const c of [CLIENT, SECOND]) await db.query(`insert into agent.client (client_id, name, metadata, fetched_at) values ($1, 'Assistant', '{}', now())`, [c]);
}, 60_000);
afterAll(async () => db.close());

describe('TST-AGT-008: endGrantsFor (T-1865)', () => {
  it('revokes the party\'s active grants once; another party\'s and an already revoked one are unchanged; a second call answers 0', async () => {
    const party = uuidv7();
    const other = uuidv7();
    const mine = [await grant(party), await grant(party, 'active', SECOND)];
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
    const kept = await grant(m.partyId, 'active', SECOND);
    expect((await m.revoke(id)).status).toBe(204);
    expect(await read(id)).toEqual({ status: 'revoked', revokedAt: NOW.toISOString() });
    expect(await read(kept)).toEqual({ status: 'active', revokedAt: null });
    const row = { actor_id: m.partyId, actor_role: 'member', action: 'agent.grant.revoke', subject: m.partyId, reason: 'member revoked the assistant', payload: { grantId: id, clientId: CLIENT, proposalsDeclined: 0 } };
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

describe('TST-AGT-001, TST-AGT-006: the end of a grant declines its pending proposals (T-2172)', () => {
  let app: App;
  const LATER = new Date(NOW.getTime() + 3_600_000);

  interface Proposal {
    grantId: string;
    partyId: string;
    status?: string;
    expiresAt?: Date;
    applyingUntil?: Date;
  }
  async function propose(p: Proposal): Promise<string> {
    const id = uuidv7();
    const decided = p.status === 'approved';
    await db.query(`insert into agent.pending_intent (id, grant_id, party_id, kind, payload, status, expires_at, decided_at, decided_by, applying_until) values ($1, $2, $3, 'p2p', '{}', $4, $5, $6, $7, $8)`, [id, p.grantId, p.partyId, p.status ?? 'pending', p.expiresAt ?? LATER, decided ? EARLIER : null, decided ? p.partyId : null, p.applyingUntil ?? null]);
    return id;
  }
  const proposal = async (id: string) => {
    const r = (await db.query<{ status: string; decided_at: string | Date | null; decided_by: string | null }>('select status, decided_at, decided_by from agent.pending_intent where id = $1', [id])).rows[0]!;
    return { status: r.status, decidedAt: r.decided_at === null ? null : new Date(r.decided_at).toISOString(), decidedBy: r.decided_by };
  };
  /** The transfer under the proposal's key; `failed` ends it with nothing posted. */
  async function send(intentId: string, partyId: string, failed = false) {
    const transfers = new TransferService(db);
    const t = await transfers.create({ idempotencyKey: intentKey(intentId), kind: 'p2p', fromPartyId: partyId, toPartyId: uuidv7(), amount: money(100n, 'ILS') }, EARLIER);
    if (!failed) return;
    await transfers.apply(t.id, 'submit', EARLIER);
    await transfers.apply(t.id, 'fail', EARLIER, { failureCode: 'INSUFFICIENT_FUNDS' });
  }
  /** One proposal of each state on a grant. */
  async function mixed(grantId: string, partyId: string) {
    const of = { grantId, partyId };
    const m = {
      pending: await propose(of),
      lapsedChange: await propose({ ...of, applyingUntil: EARLIER }),
      failedSend: await propose(of),
      expired: await propose({ ...of, expiresAt: EARLIER }),
      approved: await propose({ ...of, status: 'approved' }),
      started: await propose(of),
      lateStarted: await propose({ ...of, expiresAt: EARLIER }),
      applying: await propose({ ...of, applyingUntil: LATER }),
    };
    await send(m.failedSend, partyId, true);
    await send(m.started, partyId);
    await send(m.lateStarted, partyId);
    return m;
  }
  const DECLINED = { status: 'rejected', decidedAt: NOW.toISOString(), decidedBy: null };
  const WAITING = { status: 'pending', decidedAt: null, decidedBy: null };
  async function expectEnded(m: Awaited<ReturnType<typeof mixed>>, partyId: string) {
    for (const id of [m.pending, m.lapsedChange, m.failedSend]) expect(await proposal(id)).toEqual(DECLINED);
    expect(await proposal(m.expired)).toEqual({ status: 'expired', decidedAt: NOW.toISOString(), decidedBy: null });
    expect(await proposal(m.approved)).toEqual({ status: 'approved', decidedAt: EARLIER.toISOString(), decidedBy: partyId });
    for (const id of [m.started, m.lateStarted, m.applying]) expect(await proposal(id)).toEqual(WAITING);
  }
  const member = async () => {
    const partyId = await signedUp(app.services.identity, uuidv7());
    const { accessToken } = await app.services.tokens.issue({ partyId, roles: ['member'], deviceId: 'd1' });
    const revoke = (grantId: string) => dispatch(app, { method: 'DELETE', url: `/agent-grants/${grantId}`, headers: { authorization: `Bearer ${accessToken}` }, rawBody: '', now: NOW });
    return { partyId, revoke };
  };
  const auditOf = async (partyId: string) => (await db.query<{ payload: Record<string, unknown> }>('select payload from audit.entry where subject = $1 order by seq', [partyId])).rows.map((r) => r.payload);

  beforeAll(async () => {
    app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'mcp.enabled': false }) });
  });

  it('a member\'s revoke declines that grant\'s proposals and counts them; another grant\'s and a card purchase\'s stay', async () => {
    const m = await member();
    const [ended, kept] = [await grant(m.partyId), await grant(m.partyId, 'active', SECOND)];
    const mine = await mixed(ended, m.partyId);
    const onKept = await propose({ grantId: kept, partyId: m.partyId });
    const purchase = await propose({ grantId: uuidv7(), partyId: m.partyId });
    expect((await m.revoke(ended)).status).toBe(204);
    await expectEnded(mine, m.partyId);
    for (const id of [onKept, purchase]) expect(await proposal(id)).toEqual(WAITING);
    expect(await auditOf(m.partyId)).toEqual([{ grantId: ended, clientId: CLIENT, proposalsDeclined: 3 }]);
  });

  it.each(['inside the caller\'s transaction, as a recovery', 'on the database, as a closure'])('the end of all of a member\'s grants declines the proposals of each: %s', async (how) => {
    const partyId = uuidv7();
    const other = uuidv7();
    const [first, second] = [await mixed(await grant(partyId), partyId), await mixed(await grant(partyId, 'active', SECOND), partyId)];
    const theirs = await propose({ grantId: await grant(other), partyId: other });
    const purchase = await propose({ grantId: uuidv7(), partyId });
    expect(await (how.startsWith('inside') ? db.transaction((tx) => endGrantsFor(tx, partyId, NOW)) : endGrantsFor(db, partyId, NOW))).toBe(2);
    await expectEnded(first, partyId);
    await expectEnded(second, partyId);
    for (const id of [theirs, purchase]) expect(await proposal(id)).toEqual(WAITING);
  });

  it('the shared rule leaves a decided proposal as it is', async () => {
    const partyId = uuidv7();
    const approved = await propose({ grantId: await grant(partyId), partyId, status: 'approved' });
    expect(await closeIntents(db, [approved], NOW)).toEqual([]);
    expect(await proposal(approved)).toEqual({ status: 'approved', decidedAt: EARLIER.toISOString(), decidedBy: partyId });
  });

  it('locks the grants, then their proposals in id order, and decides them in a statement after the lock', async () => {
    const partyId = uuidv7();
    await propose({ grantId: await grant(partyId), partyId });
    const statements: string[] = [];
    const recorded = (tx: SqlClient): SqlClient => ({ query: (text, params) => (statements.push(text), tx.query(text, params)) });
    let transactions = 0;
    const spy: Database = { query: db.query, transaction: (fn) => (transactions++, db.transaction((tx) => fn(recorded(tx)))) };
    await endGrantsFor(spy, partyId, NOW);
    expect(transactions).toBe(1);
    expect(statements).toEqual([
      expect.stringMatching(/^update agent\.grant/),
      expect.stringMatching(/from agent\.pending_intent[^]*order by id for update$/),
      expect.stringMatching(/^update agent\.pending_intent/),
    ]);
  });

  it('a failure in the decline leaves the grant active and the proposal pending, and so does one in the audit write', async () => {
    const m = await member();
    const id = await grant(m.partyId);
    const waiting = await propose({ grantId: id, partyId: m.partyId });
    for (const [table, event] of [['agent.pending_intent', 'update'], ['audit.entry', 'insert']]) {
      await db.query(`create function audit.refuse() returns trigger language plpgsql as $$ begin raise exception 'injected'; end $$`);
      await db.query(`create trigger refuse before ${event} on ${table} for each row execute function audit.refuse()`);
      try {
        expect((await m.revoke(id)).status, table).toBe(500);
        if (table === 'agent.pending_intent') await expect(endGrantsFor(db, m.partyId, NOW)).rejects.toThrow('injected');
        expect(await read(id), table).toEqual({ status: 'active', revokedAt: null });
        expect(await proposal(waiting), table).toEqual(WAITING);
      } finally {
        await db.query(`drop trigger refuse on ${table}`);
        await db.query('drop function audit.refuse()');
      }
    }
    expect((await m.revoke(id)).status).toBe(204);
    expect(await proposal(waiting)).toEqual(DECLINED);
  });
});
