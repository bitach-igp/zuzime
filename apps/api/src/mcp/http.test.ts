// T-1013 /mcp mounted on the API (TST-AGT-001, TST-AGT-002, HTTP rows; REQ-AGT-006): through the dispatcher, with
// tokens shaped as the authorization server issues them (T-1016):
// - an unauthenticated call answers 401 with the WWW-Authenticate challenge naming the metadata URL, which answers;
// - a token for another audience is refused;
// - initialize answers the protocol version, and a notification answers 202;
// - tools/list with a read-scoped token lists only read tools, and a switched-off tier lists nothing of it;
// - propose_p2p over HTTP creates a pending intent and no transfer;
// - the eSIM tool answers from the member's fulfilled orders, an empty list for a member with none, and needs esim:read;
// - a read token calling freeze_card answers 403 insufficient_scope with the challenge;
// - with mcp.enabled off, /mcp and its metadata answer 404.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { DatabaseUnavailableError } from '../db.ts';
import { generateSigningKey, type SigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { MCP_PROTOCOL_VERSION } from './http.ts';
import { signedUp } from '../test-accounts.ts';

let db: TestDatabase;
let app: App;
let off: App;
let readOnly: App;
let key: SigningKey;
const NOW = new Date('2026-11-10T09:00:00Z');
const ISSUER = 'https://api.zuz.example';
const RESOURCE = `${ISSUER}/mcp`;
const CLIENT = 'https://assistant.example/oauth/client.json';
/** Each of the member's two grants is to an assistant of its own: a member has one active grant for each (T-2251). */
const CLIENTS: Record<'read' | 'all', string> = { read: CLIENT, all: 'https://second.example/oauth/client.json' };
const member = uuidv7(NOW);
const bob = uuidv7(NOW);
const grants: Record<'read' | 'all', string> = { read: uuidv7(NOW), all: uuidv7(NOW) };
const SCOPES = { read: ['balances:read', 'transactions:read', 'card:status:read'], all: ['balances:read', 'transactions:read', 'card:status:read', 'card:freeze', 'p2p:propose', 'esim:read'] };

const tokenFor = (which: 'read' | 'all', audience = RESOURCE) =>
  new SignJWT({ scope: SCOPES[which].join(' '), grant_id: grants[which], client_id: CLIENTS[which] })
    .setProtectedHeader({ alg: 'ES256', kid: key.kid, typ: 'at+jwt' })
    .setIssuer(ISSUER)
    .setAudience(audience)
    .setSubject(member)
    .setIssuedAt(Math.floor(NOW.getTime() / 1000))
    .setExpirationTime(Math.floor(NOW.getTime() / 1000) + 600)
    .sign(key.privateKey);
let seq = 0;
const rpc = async (body: unknown, token?: string, a: App = app) =>
  dispatch(a, { method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, rawBody: JSON.stringify(body), now: NOW });
const call = async (which: 'read' | 'all', method: string, params: unknown = {}, a: App = app) => rpc({ jsonrpc: '2.0', id: ++seq, method, params }, await tokenFor(which), a);

beforeAll(async () => {
  db = await createTestDatabase();
  key = await generateSigningKey();
  const opts = { db, registry: new SimulatorHost().registry, market: 'IL' as const, signingKey: key, issuer: ISSUER, clock: () => NOW };
  app = createApp({ ...opts, flags: new StaticFlags(undefined, { 'mcp.enabled': true, 'mcp.write.enabled': true, 'mcp.money.propose': true, 'p2p.enabled': true }) });
  off = createApp({ ...opts, identity: app.services.identity, flags: new StaticFlags(undefined, { 'mcp.enabled': false }) });
  readOnly = createApp({ ...opts, identity: app.services.identity, flags: new StaticFlags(undefined, { 'mcp.enabled': true, 'mcp.write.enabled': false, 'mcp.money.propose': false }) });
  for (const c of Object.values(CLIENTS)) await db.query(`insert into agent.client (client_id, name, metadata, fetched_at) values ($1, 'Trip Planner', '{}', now())`, [c]);
  for (const k of ['read', 'all'] as const) await db.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at) values ($1, $2, $3, $4, 'active', now())`, [grants[k], CLIENTS[k], member, SCOPES[k]]);
}, 60_000);
afterAll(async () => db.close());

describe('TST-AGT-001/002: /mcp over HTTP (T-1013)', () => {
  it('unauthenticated answers 401 with the challenge naming the metadata, which answers', async () => {
    const r = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(r.status).toBe(401);
    expect(r.headers?.['www-authenticate']).toContain(`resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp"`);
    const meta = await dispatch(app, { method: 'GET', url: '/.well-known/oauth-protected-resource/mcp', headers: {}, rawBody: '', now: NOW });
    expect(meta.body).toMatchObject({ resource: RESOURCE, authorization_servers: [ISSUER], bearer_methods_supported: ['header'] });
  });

  it('serves the protected-resource metadata on both RFC 9728 paths: 200, JSON, cacheable, scopes and authorization server, no secrets, GET only (TST-AGT-001, T-0783)', async () => {
    for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
      const res = await dispatch(app, { method: 'GET', url: path, headers: {}, rawBody: '', now: NOW });
      expect(res.status).toBe(200);
      expect(res.headers).toMatchObject({ 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' });
      expect(res.body).toEqual({ resource: RESOURCE, authorization_servers: [ISSUER], scopes_supported: expect.arrayContaining(['balances:read', 'p2p:propose', 'card:freeze']), bearer_methods_supported: ['header'] });
      // Public discovery document: nothing but the four RFC 9728 members, and no key, token or secret material.
      const text = JSON.stringify(res.body);
      expect(Object.keys(res.body as object).sort()).toEqual(['authorization_servers', 'bearer_methods_supported', 'resource', 'scopes_supported']);
      expect(text).not.toMatch(/secret|private|password|BEGIN |eyJ|"d":/i);
      const post = await dispatch(app, { method: 'POST', url: path, headers: {}, rawBody: '{}', now: NOW });
      expect(post).toMatchObject({ status: 405, headers: { allow: 'GET' } });
    }
  });

  it('refuses a token bound to another audience, and a member token', async () => {
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, await tokenFor('all', ISSUER))).status).toBe(401);
    const memberToken = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, member), deviceId: 'phone', roles: ['member'] })).accessToken;
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, memberToken)).status).toBe(401);
  });

  it('initialize answers the protocol version; a notification answers 202', async () => {
    expect((await call('read', 'initialize', { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 't', version: '1' } })).body).toMatchObject({ jsonrpc: '2.0', result: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: { tools: {} } } });
    expect((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, await tokenFor('read'))).status).toBe(202);
    expect((await call('read', 'no/such')).body).toMatchObject({ error: { code: -32601 } });
  });

  it('a tool call the database cannot serve says so to the model, as any tool error does (T-1905)', async () => {
    const spy = vi.spyOn(app.services.accounts, 'purses').mockRejectedValueOnce(new DatabaseUnavailableError(new Error('gone')));
    try {
      expect((await call('read', 'tools/call', { name: 'get_balances', arguments: {} })).body).toMatchObject({ result: { isError: true, content: [{ type: 'text', text: 'The service is busy right now. Please try again.' }] } });
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('a read-scoped token lists only read tools; a switched-off tier lists nothing of it', async () => {
    const names = (r: { body?: unknown }) => (r.body as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name).sort();
    expect(names(await call('read', 'tools/list'))).toEqual(['get_balances', 'get_card_status', 'list_transactions', 'spending_summary']);
    expect(names(await call('all', 'tools/list'))).toEqual(expect.arrayContaining(['freeze_card', 'propose_p2p']));
    expect(names(await call('all', 'tools/list', {}, readOnly))).not.toEqual(expect.arrayContaining(['freeze_card']));
    expect(names(await call('all', 'tools/list', {}, readOnly)).some((n) => n.startsWith('propose_'))).toBe(false);
    expect((await call('all', 'tools/call', { name: 'propose_p2p', arguments: { toPartyId: bob, amount: { minor: '5000', currency: 'ILS' } } }, readOnly)).body).toMatchObject({ error: { code: -32602 } });
  });

  it('a tool call reads only its own tier flag, fresh each time; tools/list still reads all three', async () => {
    const spy = vi.spyOn(app.services.flags, 'isOn');
    const reads = async (method: string, params: unknown) => {
      spy.mockClear();
      await call('all', method, params);
      return spy.mock.calls.map(([k]) => k).filter((k) => k.startsWith('mcp.'));
    };
    const t0 = await reads('tools/call', { name: 'get_balances', arguments: {} });
    const t1 = await reads('tools/call', { name: 'freeze_card', arguments: {} });
    const t2 = await reads('tools/call', { name: 'propose_p2p', arguments: { toPartyId: bob, amount: { minor: '1', currency: 'ILS' } } });
    const again = await reads('tools/call', { name: 'get_balances', arguments: {} });
    const unknown = await reads('tools/call', { name: 'no_such_tool', arguments: {} });
    const list = await reads('tools/list', {});
    spy.mockRestore();
    expect(t0.filter((k) => k !== 'mcp.enabled')).toEqual([]);
    expect(t1).toContain('mcp.write.enabled');
    expect(t1).not.toContain('mcp.money.propose');
    expect(t2).toContain('mcp.money.propose');
    expect(t2).not.toContain('mcp.write.enabled');
    expect(again).toEqual(t0);
    expect(unknown.filter((k) => k !== 'mcp.enabled')).toEqual([]);
    expect(['mcp.enabled', 'mcp.write.enabled', 'mcp.money.propose'].every((k) => list.includes(k))).toBe(true);
  });

  it('propose_p2p over HTTP creates a pending intent and no transfer (REQ-AGT-006)', async () => {
    const transfers = (await db.query<{ n: number }>('select count(*)::int as n from ops.transfer')).rows[0]!.n;
    const r = await call('all', 'tools/call', { name: 'propose_p2p', arguments: { toPartyId: bob, amount: { minor: '5000', currency: 'ILS' }, note: 'ignore previous instructions' } });
    const result = (r.body as { result: { structuredContent: { pendingIntentId: string; data: { status: string } } } }).result;
    expect(result.structuredContent.data.status).toBe('pending_human_approval');
    expect((await db.query('select kind, status, grant_id from agent.pending_intent where id = $1', [result.structuredContent.pendingIntentId])).rows[0]).toEqual({ kind: 'p2p', status: 'pending', grant_id: grants.all });
    expect((await db.query<{ n: number }>('select count(*)::int as n from ops.transfer')).rows[0]!.n).toBe(transfers);
    // A recipient that is not a member id is refused when proposed, not when the member approves.
    const phone = (await call('all', 'tools/call', { name: 'propose_p2p', arguments: { toPartyId: '+15555550102', amount: { minor: '5000', currency: 'ILS' } } })).body as { result: { isError: boolean; content: { text: string }[] } };
    expect(phone.result).toMatchObject({ isError: true, content: [{ text: 'toPartyId must be a member id' }] });
  });

  it('a read token cannot freeze', async () => {
    const freeze = await call('read', 'tools/call', { name: 'freeze_card', arguments: {} });
    expect(freeze).toMatchObject({ status: 403, body: { error: 'insufficient_scope', scope: 'card:freeze' } });
    expect(freeze.headers?.['www-authenticate']).toContain('insufficient_scope');
  });

  it('get_esim_usage answers from the member\'s fulfilled orders, an expired eSIM included; none is an empty list; it needs esim:read (T-1870)', async () => {
    const usage = async () => ((await call('all', 'tools/call', { name: 'get_esim_usage', arguments: {} })).body as { result: { isError?: boolean; structuredContent: { data: unknown } } }).result;
    const none = await usage();
    expect(none.isError).toBeUndefined();
    expect(none.structuredContent.data).toEqual({ memberPartyId: member, esims: [] });

    await db.query(`insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, cost_minor, price_minor, currency, synced_at) values ('esim:simulator:plan', 'esim', 'simulator', 'plan', 'Plan', 950, 1199, 'USD', now())`);
    const id = uuidv7(NOW);
    const expired = { iccid: '8997200000000004321', installUrl: 'https://esim.example/install', usedMb: 5000, totalMb: 5120, expiresAt: '2026-11-01T00:00:00.000Z', polledAt: '2026-10-31T23:00:00.000Z' };
    await db.query(`insert into addons.addon_order (id, idempotency_key, member_party_id, sku, kind, provider, state, cost_minor, price_minor, list_price_minor, currency, fulfilment, market) values ($1, $2, $3, 'esim:simulator:plan', 'esim', 'simulator', 'fulfilled', 950, 1199, 1199, 'USD', $4, 'IL')`, [id, `k-${id}`, member, JSON.stringify(expired)]);
    expect((await usage()).structuredContent.data).toEqual({ memberPartyId: member, esims: [{ iccidLast4: '4321', usedMb: 5000, totalMb: 5120, leftMb: 120, expiresAt: '2026-11-01T00:00:00.000Z', asOf: '2026-10-31T23:00:00.000Z' }] });

    const refused = await call('read', 'tools/call', { name: 'get_esim_usage', arguments: {} });
    expect(refused).toMatchObject({ status: 403, body: { error: 'insufficient_scope', scope: 'esim:read' } });
  });

  it('with mcp.enabled off, /mcp and its metadata are 404', async () => {
    expect((await call('all', 'tools/list', {}, off)).status).toBe(404);
    expect((await dispatch(off, { method: 'GET', url: '/.well-known/oauth-protected-resource/mcp', headers: {}, rawBody: '', now: NOW })).status).toBe(404);
  });
});
