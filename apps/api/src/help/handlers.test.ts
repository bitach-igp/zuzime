// T-1858 (REQ-MKT-001): a member opens, lists, reads and replies to their own help cases through the API, on the simulator.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { ConciergeError } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey, TokenService, type SigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { signedUp } from '../test-accounts.ts';

let db: TestDatabase;
let app: App;
let off: App;
let key: SigningKey;
const host = new SimulatorHost();
const NOW = new Date('2026-11-10T09:00:00Z');
const PATH = '/v1/help/cases';
const ISSUER = 'https://api.zuz.example';

beforeAll(async () => {
  db = await createTestDatabase();
  key = await generateSigningKey();
  const options = { db, registry: host.registry, market: 'IL' as const, signingKey: key, issuer: ISSUER, clock: () => NOW };
  app = createApp({ ...options, flags: new StaticFlags(undefined, { 'concierge.partner': true }) });
  off = createApp({ ...options, identity: app.services.identity, flags: new StaticFlags() });
}, 60_000);
afterAll(async () => db.close());

type Body = Record<string, unknown>;
let keys = 0;
const nextKey = () => `help-key-${++keys}`;

const send = (target: App, token: string | undefined, method: string, url: string, body?: unknown, idem?: string) =>
  dispatch(target, {
    method,
    url,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(idem ? { 'idempotency-key': idem } : {}) },
    rawBody: body === undefined ? '' : JSON.stringify(body),
    now: NOW,
  });

const fresh = async (roles: string[] = ['member']) => {
  const id = await signedUp(app.services.identity, uuidv7(NOW));
  const token = (await app.services.tokens.issue({ partyId: id, deviceId: 'iphone-1', roles })).accessToken;
  return {
    id,
    token,
    open: (body: unknown = { kind: 'help', message: 'How do I top up?' }, idem = nextKey(), target = app) => send(target, token, 'POST', PATH, body, idem),
    list: (query = '', target = app) => send(target, token, 'GET', `${PATH}${query}`),
    read: (caseId: string, target = app) => send(target, token, 'GET', `${PATH}/${caseId}`),
    reply: (caseId: string, body: unknown = { message: 'One more thing' }, idem = nextKey(), target = app) => send(target, token, 'POST', `${PATH}/${caseId}/messages`, body, idem),
  };
};
const idOf = (r: { body?: unknown }) => (r.body as { id: string }).id;
const partnerId = async (caseId: string) => (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'help_case' and entity_id = $1`, [caseId])).rows[0]!.external_id;
const items = (r: { body?: unknown }) => (r.body as { items: Body[] }).items;
const problem = (r: { status: number; body?: unknown }) => [r.status, (r.body as Body)['code']];
const without = (r: { body?: unknown }) => {
  const { traceId: _t, ...rest } = r.body as Body;
  return rest;
};

describe('help case operations (REQ-MKT-001)', () => {
  it("open, read, reply and see the partner's answer through the API on the simulator", async () => {
    const m = await fresh();
    const opened = await m.open({ kind: 'travel', message: 'My flight moved' });
    const id = idOf(opened);
    expect(opened.status).toBe(201);
    const view = { id, kind: 'travel', state: 'open', openedAt: NOW.toISOString(), updatedAt: NOW.toISOString() };
    expect(opened.body).toEqual(view);
    expect((await m.list()).body).toEqual({ items: [view] });
    const sent = await m.reply(id, { message: 'Gate 4' });
    expect([sent.status, sent.body]).toEqual([201, { from: 'member', text: 'Gate 4', at: expect.any(String) }]);
    host.simulators.concierge.resolve(await partnerId(id), '<b>All set</b>');
    const read = await m.read(id);
    expect(read.status).toBe(200);
    expect(read.headers?.['cache-control']).toBe('no-store');
    expect(read.body).toEqual({
      ...view,
      state: 'resolved',
      messages: [
        { from: 'member', text: 'My flight moved', at: expect.any(String) },
        { from: 'member', text: 'Gate 4', at: expect.any(String) },
        { from: 'support', text: '<b>All set</b>', at: expect.any(String) },
      ],
    });
  });

  it('flag off is 404 FEATURE_OFF on both writes', async () => {
    const m = await fresh();
    const id = idOf(await m.open());
    for (const r of [
      await m.open(undefined, nextKey(), off),
      await m.open({ nope: 1 }, 'x', off),
      await m.reply(id, undefined, nextKey(), off),
      await m.reply(uuidv7(), { nope: 1 }, 'x', off),
    ]) expect(problem(r)).toEqual([404, 'FEATURE_OFF']);
    expect(items(await m.list())).toHaveLength(1);
  });

  it('with the flag off a member still lists and reads their earlier cases', async () => {
    const m = await fresh();
    const id = idOf(await m.open({ kind: 'help', message: 'Earlier question' }));
    expect(items(await m.list('', off)).map((c) => c['id'])).toEqual([id]);
    const read = await m.read(id, off);
    expect([read.status, (read.body as { messages: unknown[] }).messages.length]).toEqual([200, 1]);
  });

  it("another member's case is 404 on read and reply, the same body as an unknown id", async () => {
    const owner = await fresh();
    const other = await fresh();
    const id = idOf(await owner.open());
    for (const [theirs, unknown] of [
      [await other.read(id), await other.read(uuidv7())],
      [await other.reply(id), await other.reply(uuidv7())],
      [await other.read(id), await other.read('not-an-id')],
    ] as const) {
      expect(problem(theirs)).toEqual([404, 'NOT_FOUND']);
      expect(without(theirs)).toEqual(without(unknown));
    }
    expect(items(await other.list())).toEqual([]);
    expect(((await owner.read(id)).body as { messages: unknown[] }).messages).toHaveLength(1);
  });

  it('no bearer is 401, and a staff, assistant or non-member token is refused', async () => {
    const m = await fresh();
    const id = idOf(await m.open());
    const calls = (token: string | undefined) => [
      send(app, token, 'POST', PATH, { kind: 'help', message: 'hi' }, nextKey()),
      send(app, token, 'GET', PATH),
      send(app, token, 'GET', `${PATH}/${id}`),
      send(app, token, 'POST', `${PATH}/${id}/messages`, { message: 'hi' }, nextKey()),
    ];
    const assistant = new TokenService(app.services.identity, key, { issuer: ISSUER, audience: `${ISSUER}/mcp`, clock: { now: () => NOW } });
    const agentToken = (await assistant.issue({ partyId: m.id, deviceId: 'agent-1', roles: ['member'] })).accessToken;
    for (const r of await Promise.all([...calls(undefined), ...calls(agentToken)])) expect(r.status).toBe(401);
    const orgOnly = await fresh(['org_staff']);
    for (const r of await Promise.all(calls(orgOnly.token))) expect(problem(r)).toEqual([403, 'FORBIDDEN']);
    for (const operationId of ['openHelpCase', 'listHelpCases', 'getHelpCase', 'addHelpCaseMessage']) {
      const r = await app.handlers[operationId]!({ method: 'GET', path: PATH, params: { id }, query: {}, headers: {}, body: {}, traceId: 't', now: NOW, principal: { kind: 'staff', partyId: m.id, roles: ['member'], sessionId: 's', deviceId: 'd' } });
      expect(problem(r)).toEqual([403, 'FORBIDDEN']);
    }
  });

  it('a missing key is refused', async () => {
    const m = await fresh();
    const id = idOf(await m.open());
    for (const idem of [undefined, 'short']) {
      expect(problem(await send(app, m.token, 'POST', PATH, { kind: 'help', message: 'hi' }, idem))).toEqual([422, 'VALIDATION_FAILED']);
      expect(problem(await send(app, m.token, 'POST', `${PATH}/${id}/messages`, { message: 'hi' }, idem))).toEqual([422, 'VALIDATION_FAILED']);
    }
    expect(items(await m.list())).toHaveLength(1);
  });

  it('the answers never hold the partner id or name, asserted over the whole body', async () => {
    const m = await fresh();
    const opened = await m.open();
    const id = idOf(opened);
    const external = await partnerId(id);
    const answers = [opened, await m.reply(id), await m.list(), await m.read(id)];
    for (const r of answers) {
      const whole = JSON.stringify(r.body);
      for (const hidden of [external, 'PARTNER-', 'externalRef', 'callback', 'Sla', 'memberId', 'messageId', 'msg_', 'provider', 'simulator', m.id]) expect(whole).not.toContain(hidden);
    }
  });

  it('an unknown field and a long message are VALIDATION_FAILED', async () => {
    const m = await fresh();
    const id = idOf(await m.open());
    const long = 'a'.repeat(501);
    const opens: unknown[] = [undefined, null, [], 'x', {}, { kind: 'help' }, { message: 'hi' }, { kind: 'medical', message: 'hi' }, { kind: 'help', message: long }, { kind: 'help', message: 'hi', phone: '1' }, { kind: 'help', message: 7 }];
    const replies: unknown[] = [undefined, null, [], 'x', {}, { message: long }, { message: 'hi', from: 'support' }, { message: '  ' }];
    for (const body of opens) expect([body, ...problem(await send(app, m.token, 'POST', PATH, body, nextKey()))]).toEqual([body, 422, 'VALIDATION_FAILED']);
    for (const body of replies) expect([body, ...problem(await send(app, m.token, 'POST', `${PATH}/${id}/messages`, body, nextKey()))]).toEqual([body, 422, 'VALIDATION_FAILED']);
    expect(items(await m.list())).toHaveLength(1);
    expect(((await m.read(id)).body as { messages: unknown[] }).messages).toHaveLength(1);
  });

  it('the list is 20 newest first, and the cursor gives the rest', async () => {
    const m = await fresh();
    const ids: string[] = [];
    for (let i = 0; i < 43; i++) {
      const id = uuidv7(NOW);
      // Pairs share a time, so the order within one is by id.
      const at = new Date(NOW.getTime() - Math.floor(i / 2) * 1000);
      await db.query(`insert into ops.help_case (id, member_party_id, market, kind, provider, state, idempotency_key, request_hash, opened_at, updated_at) values ($1, $2, 'IL', 'help', 'simulator', 'closed', $3, 'h', $4, $4)`, [id, m.id, `seed-${m.id}-${i}`, at]);
      ids.push(id);
    }
    const all = (await db.query<{ id: string }>('select id from ops.help_case where member_party_id = $1 order by opened_at desc, id desc', [m.id])).rows.map((r) => r.id);
    expect(all).toHaveLength(ids.length);
    const seen: unknown[] = [];
    const sizes: number[] = [];
    let cursor: string | undefined;
    do {
      const r = await m.list(cursor ? `?cursor=${cursor}` : '');
      sizes.push(items(r).length);
      seen.push(...items(r).map((c) => c['id']));
      cursor = (r.body as { nextCursor?: string }).nextCursor;
    } while (cursor && sizes.length < 5);
    expect(sizes).toEqual([20, 20, 3]);
    expect(seen).toEqual(all);
    // A case opened between two pages is on neither of the later ones, and moves nothing.
    const first = await m.list();
    await m.open();
    const second = await m.list(`?cursor=${(first.body as { nextCursor: string }).nextCursor}`);
    expect(items(second).map((c) => c['id'])).toEqual(all.slice(20, 40));
    const other = await fresh();
    for (const bad of [uuidv7(), 'x', all[0]!]) expect(problem(await other.list(`?cursor=${bad}`))).toEqual([422, 'VALIDATION_FAILED']);
  });

  it('a repeat with the same key answers the same, and with other text is IDEMPOTENCY_CONFLICT', async () => {
    const m = await fresh();
    const first = await m.open({ kind: 'help', message: 'one' }, 'same-open-key');
    expect((await m.open({ kind: 'help', message: 'one' }, 'same-open-key')).body).toEqual(first.body);
    expect(problem(await m.open({ kind: 'help', message: 'two' }, 'same-open-key'))).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    const id = idOf(first);
    const sent = await m.reply(id, { message: 'again' }, 'same-msg-key');
    expect((await m.reply(id, { message: 'again' }, 'same-msg-key')).body).toEqual(sent.body);
    expect(problem(await m.reply(id, { message: 'other' }, 'same-msg-key'))).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect(((await m.read(id)).body as { messages: unknown[] }).messages).toHaveLength(2);
  });

  it('a reply on a closed case and both limits map to the closed error set', async () => {
    const m = await fresh();
    const id = idOf(await m.open());
    for (let i = 0; i < 20; i++) expect((await m.reply(id)).status).toBe(201);
    expect(problem(await m.reply(id))).toEqual([422, 'LIMIT_EXCEEDED']);
    await m.open();
    await m.open();
    expect(problem(await m.open())).toEqual([422, 'LIMIT_EXCEEDED']);
    host.simulators.concierge.resolve(await partnerId(id), 'Done');
    expect(problem(await m.reply(id))).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
  });

  it('a partner that gives no answer is PROVIDER_UNAVAILABLE without the text, and the same key finishes it', async () => {
    const m = await fresh();
    const failed = await m.open({ kind: 'help', message: 'OUTAGE SENTINEL' }, 'outage-key-1');
    expect(problem(failed)).toEqual([503, 'PROVIDER_UNAVAILABLE']);
    expect(JSON.stringify(failed.body)).not.toContain('SENTINEL');
    const [left] = items(await m.list());
    expect(left).toMatchObject({ state: 'opening' });
    expect(((await m.read(left!['id'] as string)).body as { messages: unknown[] }).messages).toEqual([]);
    expect(problem(await m.reply(left!['id'] as string))).toEqual([409, 'IDEMPOTENCY_CONFLICT']);

    const id = idOf(await m.open({ kind: 'help', message: 'hello' }));
    const spy = vi.spyOn(host.simulators.concierge, 'addMessage').mockRejectedValueOnce(new ConciergeError('PROVIDER_UNAVAILABLE', 'SENTINEL'));
    const lost = await m.reply(id, { message: 'SENTINEL words' }, 'outage-key-2');
    expect(problem(lost)).toEqual([503, 'PROVIDER_UNAVAILABLE']);
    expect(JSON.stringify(lost.body)).not.toContain('SENTINEL');
    spy.mockRestore();
    expect((await m.reply(id, { message: 'SENTINEL words' }, 'outage-key-2')).status).toBe(201);
    expect(((await m.read(id)).body as { messages: unknown[] }).messages).toHaveLength(2);
  });

  it('a recovery restriction does not stop a member asking for help', async () => {
    const m = await fresh();
    const r = await app.handlers['openHelpCase']!({ method: 'POST', path: PATH, params: {}, query: {}, headers: { 'idempotency-key': nextKey() }, body: { kind: 'lost_card', message: 'Lost it' }, traceId: 't', now: NOW, principal: { partyId: m.id, roles: ['member'], sessionId: 's', deviceId: 'd', restrictedUntil: new Date(NOW.getTime() + 3_600_000).toISOString() } });
    expect(r.status).toBe(201);
  });
});
