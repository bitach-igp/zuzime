// TST-NOT-002: outbound webhooks use Standard Webhooks signing with retries (exponential backoff,
// 72 h) and a replay UI. Given a 500 from the receiver, retries at 5 s, 5 m, 30 m, 2 h, 8 h, 24 h.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { EventsError, EventsSimulator, RETRY_SCHEDULE_MS, fixedClock, type AdvanceableClock, type DeliveryAttempt, type EventsPort } from '@zuz/ports';
import { exportJWK, generateKeyPair } from 'jose';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { TokenService, generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { FlagService } from '../flags/service.ts';
import { dispatch } from '../server.ts';
import { staffFor, stepUpHeaders } from '../test-staff.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb, verifiedPayoutAccount } from '../test-institution.ts';
import { OutboxPublisher, enqueue, type OutboxMessage } from '../transfers/outbox.ts';
import { OutboundEventsService, assertPublicHttpsUrl } from './outbound.ts';
import { PostgresWebhookStore } from './store.ts';
import { PostgresPreferenceStore } from '../notify/preferences.ts';
import { MemoryWebhookSecrets } from '@zuz/adapters';
import { createRegistry, systemClock } from '../registry.ts';
import { signedUp } from '../test-accounts.ts';
import { approvalsAsGiven } from '../test-approvals.ts';

let db: TestDatabase;
let clock: AdvanceableClock;
let sim: EventsSimulator;
let svc: OutboundEventsService;
let institutionId: string;
const staff = uuidv7();
const ON = new StaticFlags(undefined, { 'webhooks.outbound': true });

beforeAll(async () => {
  db = await createTestDatabase();
  clock = fixedClock('2026-11-01T10:00:00Z') as AdvanceableClock;
  sim = new EventsSimulator(clock);
  svc = new OutboundEventsService(db, sim, ON);
  institutionId = uuidv7();
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshiva', 'IL')`, [institutionId]);
}, 60_000);
afterAll(async () => db.close());

describe('outbound webhooks (REQ-NOT-002)', () => {
  it('registers an https endpoint, returns the secret once, and never stores it', async () => {
    const ep = await svc.createEndpoint({ institutionId, url: 'https://console.yeshiva.example/hooks/zuz', eventTypes: ['collection.paid', 'allowance.run.completed'], createdBy: staff }, clock.now());
    expect(ep.secret).toMatch(/^whsec_/);
    const row = await db.query('select * from notify.outbound_endpoint where endpoint_id = $1', [ep.endpointId]);
    expect(JSON.stringify(row.rows)).not.toContain(ep.secret);
    await expect(svc.createEndpoint({ institutionId, url: 'http://plain.example', eventTypes: ['collection.paid'], createdBy: staff }, clock.now())).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(svc.createEndpoint({ institutionId, url: 'https://x.example', eventTypes: ['made.up' as never], createdBy: staff }, clock.now())).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('an institution-facing outbox message becomes a signed, thin webhook; other messages are ignored', async () => {
    const ci = uuidv7();
    await db.transaction((tx) => enqueue(tx, 'collection', ci, 'collection.paid', { institutionId, collectionItemId: ci, memberName: 'Noa Levi', amount: { minor: '120000', currency: 'ILS' } }));
    await db.transaction((tx) => enqueue(tx, 'transfer', uuidv7(), 'transfer.settled', { amount: { minor: '1', currency: 'USD' } }));
    const r = await new OutboxPublisher(db, svc).publishBatch();
    expect(r.failed).toBe(0);
    expect(sim.delivered.length).toBe(1);
    const body = JSON.parse(sim.delivered[0]!.body) as { type: string; data: Record<string, string> };
    expect(body.type).toBe('collection.paid');
    expect(body.data).toEqual({ institutionId, collectionItemId: ci, aggregateId: ci }); // ids only: no name, no amount
    expect(sim.delivered[0]!.headers['webhook-signature']).toMatch(/^v1,/);
    const listed = await svc.messages(institutionId);
    expect(listed.length).toBe(1);
    expect(listed[0]!.attempts[0]!.status).toBe('succeeded');
  });

  it('a failing receiver follows the retry ladder, and ops can replay a message to one endpoint', async () => {
    const other = uuidv7();
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Seminary', 'IL')`, [other]);
    const ep = await svc.createEndpoint({ institutionId: other, url: 'https://sem.example/hooks/fail', eventTypes: ['allowance.run.completed'], createdBy: staff }, clock.now());
    await db.transaction((tx) => enqueue(tx, 'allowance_run', uuidv7(), 'allowance.run.completed', { institutionId: other, paid: '12', failures: '0' }));
    await new OutboxPublisher(db, svc).publishBatch();
    const [msg] = await svc.messages(other);
    expect(msg!.attempts[0]).toMatchObject({ status: 'failed', attemptNumber: 1 });
    expect(Date.parse(msg!.attempts[0]!.nextRetryAt!) - clock.now().getTime()).toBe(RETRY_SCHEDULE_MS[0]);
    for (const ms of RETRY_SCHEDULE_MS) {
      clock.advance(ms);
      sim.runRetries();
    }
    const after = await svc.messages(other);
    expect(after[0]!.attempts.at(-1)).toMatchObject({ attemptNumber: 7, status: 'exhausted' });
    const replayed = await svc.replay(msg!.messageId, ep.endpointId, staff, clock.now());
    expect(replayed.attemptNumber).toBe(8);
    await expect(svc.replay(msg!.messageId, 'ep_other', staff, clock.now())).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('secret rotation keeps the old secret valid for 24 h and is recorded', async () => {
    const ep = await svc.createEndpoint({ institutionId, url: 'https://console.yeshiva.example/hooks/v2', eventTypes: ['collection.paid'], createdBy: staff }, clock.now());
    const rotated = await svc.rotateSecret(ep.endpointId, clock.now());
    expect(rotated.secret).not.toBe(ep.secret);
    expect(rotated.previousSecretValidUntil).toBe(new Date(clock.now().getTime() + 24 * 3_600_000).toISOString());
    expect((await db.query<{ rotated_at: string | null }>('select rotated_at from notify.outbound_endpoint where endpoint_id = $1', [ep.endpointId])).rows[0]!.rotated_at).toBeTruthy();
  });

  it('rotatedAt is the time of the latest rotation, whichever key is repeated', async () => {
    const ep = await svc.createEndpoint({ institutionId, url: 'https://console.yeshiva.example/hooks/v3', eventTypes: ['collection.paid'], createdBy: staff }, clock.now());
    const rotatedAt = async () => (await svc.endpoints(institutionId)).find((e) => e.endpointId === ep.endpointId)!.rotatedAt;
    const first = clock.now().toISOString();
    const one = await svc.rotateSecret(ep.endpointId, clock.now(), 'key-rotate-a');
    clock.advance(3_600_000);
    const two = await svc.rotateSecret(ep.endpointId, clock.now(), 'key-rotate-a');
    expect(two.secret).toBe(one.secret);
    expect(await rotatedAt()).toBe(first);
    const second = clock.now().toISOString();
    await svc.rotateSecret(ep.endpointId, clock.now(), 'key-rotate-b');
    expect(await rotatedAt()).toBe(second);
    clock.advance(3_600_000);
    await svc.rotateSecret(ep.endpointId, clock.now(), 'key-rotate-a');
    expect(await rotatedAt()).toBe(second);
  });

  it('a repeat records a rotation whose time was not written here, also over an earlier one', async () => {
    const ep = await svc.createEndpoint({ institutionId, url: 'https://console.yeshiva.example/hooks/v4', eventTypes: ['collection.paid'], createdBy: staff }, clock.now());
    await svc.rotateSecret(ep.endpointId, clock.now(), 'key-rotate-c');
    clock.advance(3_600_000);
    const at = clock.now().toISOString();
    await sim.rotateSecret(ep.endpointId, `rotate:${ep.endpointId}:key-rotate-d`);
    clock.advance(3_600_000);
    await svc.rotateSecret(ep.endpointId, clock.now(), 'key-rotate-d');
    expect((await svc.endpoints(institutionId)).find((e) => e.endpointId === ep.endpointId)!.rotatedAt).toBe(at);
  });

  it('rotatedAt only moves forward when an earlier rotation is written last', async () => {
    const ep = await svc.createEndpoint({ institutionId, url: 'https://console.yeshiva.example/hooks/v6', eventTypes: ['collection.paid'], createdBy: staff }, clock.now());
    const port = { rotateSecret: async (_id: string, key: string) => ({ ...ep, rotatedAt: key.endsWith(':earlier') ? '2026-11-07T10:00:00.000Z' : '2026-11-07T11:00:00.000Z' }) } as unknown as EventsPort;
    const both = new OutboundEventsService(db, port, ON);
    await both.rotateSecret(ep.endpointId, clock.now(), 'later');
    await both.rotateSecret(ep.endpointId, clock.now(), 'earlier');
    expect((await both.endpoints(institutionId)).find((e) => e.endpointId === ep.endpointId)!.rotatedAt).toBe('2026-11-07T11:00:00.000Z');
  });

  it('TST-NOT-002: a repeated creation is refused once the secret has been rotated, and writes nothing', async () => {
    const input = { institutionId, url: 'https://console.yeshiva.example/hooks/v7', eventTypes: ['collection.paid' as const], createdBy: staff, idempotencyKey: 'key-create-v7' };
    const ep = await svc.createEndpoint(input, clock.now());
    expect(await svc.createEndpoint(input, clock.now())).toEqual(ep);
    await svc.rotateSecret(ep.endpointId, clock.now(), 'key-rotate-v7');
    const refusal = { code: 'IDEMPOTENCY_CONFLICT', message: 'This Idempotency-Key created an endpoint whose secret has since been rotated', extra: {} };
    const written = vi.spyOn(db, 'query');
    try {
      await expect(svc.createEndpoint(input, clock.now())).rejects.toMatchObject(refusal);
      // Still refused after the replaced secret's 24 h have ended.
      clock.advance(25 * 3_600_000);
      await expect(svc.createEndpoint(input, clock.now())).rejects.toMatchObject(refusal);
      expect(written).not.toHaveBeenCalled();
    } finally {
      written.mockRestore();
    }
  });

  it('publish hands the drain transaction to the port', async () => {
    const seen: unknown[] = [];
    const port = { send: async (_e: unknown, _k: string, tx?: unknown) => (seen.push(tx), { messageId: `msg_tx_${seen.length}`, attempts: [] }) } as unknown as EventsPort;
    const tx = { query: db.query.bind(db) };
    await new OutboundEventsService(db, port, ON).publish({ id: '910001', aggregate: 'collection', aggregateId: uuidv7(), type: 'collection.paid', payload: { institutionId }, createdAt: clock.now().toISOString() }, tx);
    expect(seen).toEqual([tx]);
  });

  it('a create whose endpoint the port no longer has is a 409', async () => {
    const port = { createEndpoint: async () => Promise.reject(new EventsError('UNKNOWN_ENDPOINT', 'gone')) } as unknown as EventsPort;
    await expect(new OutboundEventsService(db, port, ON).createEndpoint({ institutionId, url: 'https://console.yeshiva.example/hooks/v5', eventTypes: ['collection.paid'], createdBy: staff }, clock.now())).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });
});

describe('notification preferences store (REQ-NOT-001)', () => {
  it('round-trips preferences and refuses opting out of security or emergency', async () => {
    const store = new PostgresPreferenceStore(db);
    const party = uuidv7();
    expect(await store.get(party)).toBeUndefined();
    const saved = await store.set(party, { optOut: ['marketing'], channels: { money: ['email'] }, timeZone: 'America/New_York', quietHours: { start: '22:00', end: '08:00' } }, clock.now());
    expect(await store.get(party)).toEqual(saved);
    await expect(store.set(party, { optOut: ['security' as never] }, clock.now())).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(store.set(party, { timeZone: 'Mars/Olympus' }, clock.now())).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });
});

describe('endpoint URLs are public https host names (SSRF)', () => {
  it.each([
    'http://hooks.example/x',
    'https://127.0.0.1/x',
    'https://10.0.0.5/x',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/x',
    'https://[fd00::1]/x',
    'https://0x7f.1/x',
    'https://2130706433/x',
    'https://localhost/x',
    'https://metadata.google.internal/x',
    'https://printer.local/x',
    'https://intranet/x',
    'https://user:pw@hooks.example/x',
    'https://hooks.example:8443/x',
    'not a url',
  ])('refuses %s', (url) => {
    expect(() => assertPublicHttpsUrl(url)).toThrowError(expect.objectContaining({ code: 'VALIDATION_FAILED' }));
  });
  it('accepts a public https name', () => {
    expect(() => assertPublicHttpsUrl('https://hooks.yeshiva.example:443/zuz?x=1')).not.toThrow();
  });
});

describe('webhook endpoint routes (T-0688, REQ-NOT-002)', () => {
  const NOW = new Date('2026-11-10T09:00:00Z');
  let hdb: TestDatabase;
  let host: SimulatorHost;
  let on: App;
  let off: App;
  let adminToken: string;
  const ohr = uuidv7(NOW);
  const sem = uuidv7(NOW);
  const who: Record<string, string> = {};
  const tok: Record<string, string> = {};

  const call = async (app: App, method: string, url: string, token: string, body?: unknown, key?: string) =>
    dispatch(app, { method, url: `/v1${url}`, headers: await stepUpHeaders(app.services.identity, { authorization: `Bearer ${token}`, ...(key ? { 'idempotency-key': key } : {}) }, NOW), rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
  type Created = { endpointId: string; secret: string; url: string };

  beforeAll(async () => {
    hdb = await createTestDatabase();
    host = new SimulatorHost();
    const pair = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
    const base = { db: hdb, market: 'IL' as const, issuer: 'https://api.zuz.example', clock: () => NOW, staffJwks: [jwk] };
    on = createApp({ ...base, registry: host.registry, signingKey: await generateSigningKey(), flags: new StaticFlags(undefined, { 'webhooks.outbound': true }) });
    off = createApp({ ...base, registry: new SimulatorHost().registry, signingKey: await generateSigningKey(), flags: new StaticFlags() });
    adminToken = await staffFor(hdb, 'ops-1', ['admin'], { key: pair.privateKey, now: NOW }).then((x) => x.token(NOW));
    await hdb.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Ohr', 'IL'), ($2, 'Seminary', 'IL')`, [ohr, sem]);
    for (const [name, inst, role] of [['rivka', ohr, 'admin'], ['coordinator', ohr, 'staff'], ['sarah', sem, 'admin']] as const) {
      who[name] = uuidv7(NOW);
      await hdb.query('insert into org.staff (party_id, institution_id, role) values ($1, $2, $3)', [who[name], inst, role]);
      // The two apps share one signing key per app: tokens are minted per app below.
    }
    tok['rivka'] = (await on.services.tokens.issue({ partyId: await signedUp(on.services.identity, who['rivka']!, ['member', 'org_admin']), deviceId: 'web', roles: ['member', 'org_admin'] })).accessToken;
    tok['coordinator'] = (await on.services.tokens.issue({ partyId: await signedUp(on.services.identity, who['coordinator']!, ['member', 'org_staff']), deviceId: 'web', roles: ['member', 'org_staff'] })).accessToken;
    tok['sarah'] = (await on.services.tokens.issue({ partyId: await signedUp(on.services.identity, who['sarah']!, ['member', 'org_admin']), deviceId: 'web', roles: ['member', 'org_admin'] })).accessToken;
    tok['rivkaOff'] = (await off.services.tokens.issue({ partyId: await signedUp(off.services.identity, who['rivka']!, ['member', 'org_admin']), deviceId: 'web', roles: ['member', 'org_admin'] })).accessToken;
    tok['adminOff'] = adminToken;
  }, 60_000);
  afterAll(async () => hdb.close());

  it('with the flag off every route answers FEATURE_OFF 404, an admin\'s replay too', async () => {
    const e = `/institutions/${ohr}/webhook-endpoints`;
    const r = [
      await call(off, 'POST', e, tok['rivkaOff']!, { url: 'https://hooks.example/a', eventTypes: ['collection.paid'] }, 'create-off-0001'),
      await call(off, 'GET', e, tok['rivkaOff']!),
      await call(off, 'PATCH', `${e}/ep_1`, tok['rivkaOff']!, { rotateSecret: true }, 'rotate-off-0001'),
      await call(off, 'DELETE', `${e}/ep_1`, tok['rivkaOff']!),
      await call(off, 'GET', `/institutions/${ohr}/webhook-deliveries`, tok['rivkaOff']!),
      await call(off, 'POST', '/admin/webhook-deliveries/msg_1/replay', adminToken, { endpointId: 'ep_1' }, 'replay-off-0001'),
    ];
    for (const x of r) expect(x).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
  });

  let ep: Created;
  it('an admin creates an endpoint: the secret comes once and is never stored, listed or logged', async () => {
    const e = `/institutions/${ohr}/webhook-endpoints`;
    const bad = await call(on, 'POST', e, tok['rivka']!, { url: 'https://169.254.169.254/x', eventTypes: ['collection.paid'] }, 'create-bad-0001');
    expect(bad).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
    expect((await call(on, 'POST', e, tok['rivka']!, { url: 'https://hooks.ohr.example/zuz', eventTypes: ['collection.paid'] })).status).toBe(422); // no key
    const r = await call(on, 'POST', e, tok['rivka']!, { url: 'https://hooks.ohr.example/zuz', eventTypes: ['collection.paid'] }, 'create-ok-00001');
    expect(r.status).toBe(201);
    ep = r.body as Created;
    expect(ep.secret).toMatch(/^whsec_/);
    expect(JSON.stringify((await hdb.query('select * from notify.outbound_endpoint')).rows)).not.toContain(ep.secret);
    expect(JSON.stringify((await hdb.query('select * from audit.entry')).rows)).not.toContain(ep.secret);
    const list = await call(on, 'GET', e, tok['coordinator']!); // any staff reads
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain(ep.secret);
    expect(list.body).toMatchObject({ items: [{ endpointId: ep.endpointId, url: 'https://hooks.ohr.example/zuz', eventTypes: ['collection.paid'] }] });
  });

  it('plain staff cannot manage endpoints (403); another institution reads as 404 and cannot touch it', async () => {
    const e = `/institutions/${ohr}/webhook-endpoints`;
    expect((await call(on, 'POST', e, tok['coordinator']!, { url: 'https://hooks.ohr.example/b', eventTypes: ['collection.paid'] }, 'create-staff-001')).status).toBe(403);
    expect((await call(on, 'GET', e, tok['sarah']!)).status).toBe(404);
    // Sarah is admin of Seminary: Ohr's endpoint id under her own institution is 404 as well, and survives.
    const own = `/institutions/${sem}/webhook-endpoints/${ep.endpointId}`;
    expect((await call(on, 'PATCH', own, tok['sarah']!, { rotateSecret: true }, 'rotate-other-001')).status).toBe(404);
    expect((await call(on, 'DELETE', own, tok['sarah']!)).status).toBe(404);
    expect((await call(on, 'DELETE', `${e}/${ep.endpointId}`, tok['sarah']!)).status).toBe(404);
    expect(((await call(on, 'GET', e, tok['rivka']!)).body as { items: unknown[] }).items.length).toBe(1);
  });

  it('rotation returns a new secret once, with the old one valid for 24 h', async () => {
    const r = await call(on, 'PATCH', `/institutions/${ohr}/webhook-endpoints/${ep.endpointId}`, tok['rivka']!, { rotateSecret: true }, 'rotate-ok-00001');
    expect(r.status).toBe(200);
    const b = r.body as Created & { previousSecretValidUntil: string; rotatedAt: string };
    expect(b.secret).toMatch(/^whsec_/);
    expect(b.secret).not.toBe(ep.secret);
    expect(b.previousSecretValidUntil).toBeTruthy();
    const listed = (await call(on, 'GET', `/institutions/${ohr}/webhook-endpoints`, tok['rivka']!)).body as { items: { endpointId: string; rotatedAt?: string }[] };
    expect(b.rotatedAt).toBeTruthy();
    expect(b.rotatedAt).toBe(listed.items.find((e) => e.endpointId === ep.endpointId)!.rotatedAt);
    // A repeat of the key rotates nothing: the same secret and the same times.
    const repeat = await call(on, 'PATCH', `/institutions/${ohr}/webhook-endpoints/${ep.endpointId}`, tok['rivka']!, { rotateSecret: true }, 'rotate-ok-00001');
    expect(repeat.status).toBe(200);
    expect(repeat.body).toEqual(r.body);
    expect((await call(on, 'PATCH', `/institutions/${ohr}/webhook-endpoints/${ep.endpointId}`, tok['rivka']!, { eventTypes: [] }, 'rotate-bad-0001')).status).toBe(422);
  });

  it('delivery attempts are listed, and ops replays one delivery once per Idempotency-Key', async () => {
    const ci = uuidv7(NOW);
    await hdb.transaction((tx) => enqueue(tx, 'collection', ci, 'collection.paid', { institutionId: ohr, collectionItemId: ci }));
    await new OutboxPublisher(hdb, on.services.outbound).publishBatch();
    const d = await call(on, 'GET', `/institutions/${ohr}/webhook-deliveries`, tok['coordinator']!);
    const items = (d.body as { items: { messageId: string; attempts: { status: string; endpointId: string }[] }[] }).items;
    expect(items.length).toBe(1);
    expect(items[0]!.attempts[0]).toMatchObject({ status: 'succeeded', endpointId: ep.endpointId });
    expect((await call(on, 'GET', `/institutions/${ohr}/webhook-deliveries`, tok['sarah']!)).status).toBe(404);
    const url = `/admin/webhook-deliveries/${items[0]!.messageId}/replay`;
    expect((await call(on, 'POST', url, adminToken, { endpointId: ep.endpointId })).status).toBe(422); // no key
    expect((await call(on, 'POST', url, tok['rivka']!, { endpointId: ep.endpointId }, 'replay-ok-00001')).status).toBe(403); // not staff
    const one = await call(on, 'POST', url, adminToken, { endpointId: ep.endpointId }, 'replay-ok-00001');
    expect(one).toMatchObject({ status: 200, body: { attemptNumber: 2, status: 'succeeded' } });
    const again = await call(on, 'POST', url, adminToken, { endpointId: ep.endpointId }, 'replay-ok-00001');
    expect((again.body as { attemptId: string }).attemptId).toBe((one.body as { attemptId: string }).attemptId);
    expect((await call(on, 'POST', url, adminToken, { endpointId: 'ep_unknown' }, 'replay-bad-0001')).status).toBe(404);
    expect((await call(on, 'POST', '/admin/webhook-deliveries/msg_nope/replay', adminToken, { endpointId: ep.endpointId }, 'replay-bad-0002')).status).toBe(404);
  });

  it('deleting an endpoint removes it from the list, stops replays to it, and a second delete is 404', async () => {
    const e = `/institutions/${ohr}/webhook-endpoints/${ep.endpointId}`;
    expect((await call(on, 'DELETE', e, tok['coordinator']!)).status).toBe(403);
    expect((await call(on, 'DELETE', e, tok['rivka']!)).status).toBe(204);
    expect((await call(on, 'DELETE', e, tok['rivka']!)).status).toBe(404);
    expect(((await call(on, 'GET', `/institutions/${ohr}/webhook-endpoints`, tok['rivka']!)).body as { items: unknown[] }).items).toEqual([]);
    const [m] = (await hdb.query<{ message_id: string }>('select message_id from notify.outbound_message')).rows;
    expect((await call(on, 'POST', `/admin/webhook-deliveries/${m!.message_id}/replay`, adminToken, { endpointId: ep.endpointId }, 'replay-del-0001')).status).toBe(404);
    // With no live endpoint left nothing is sent for a new event.
    const before = host.simulators.events.delivered.length;
    const publish = async () => {
      const ci = uuidv7(NOW);
      await hdb.transaction((tx) => enqueue(tx, 'collection', ci, 'collection.paid', { institutionId: ohr, collectionItemId: ci }));
      await new OutboxPublisher(hdb, on.services.outbound).publishBatch();
    };
    await publish();
    expect(host.simulators.events.delivered.length).toBe(before);
    // A new endpoint later does not bring the deleted one back.
    const fresh = (await call(on, 'POST', `/institutions/${ohr}/webhook-endpoints`, tok['rivka']!, { url: 'https://hooks.ohr.example/new', eventTypes: ['collection.paid'] }, 'create-new-0001')).body as Created;
    await publish();
    expect(host.simulators.events.delivered.slice(before).map((r) => r.url)).toEqual([fresh.url]);
  });

  it('deleting one of two endpoints stops deliveries to it only; the other keeps receiving', async () => {
    const e = `/institutions/${ohr}/webhook-endpoints`;
    const a = (await call(on, 'POST', e, tok['rivka']!, { url: 'https://a.ohr.example/h', eventTypes: ['collection.paid'] }, 'create-two-a001')).body as Created;
    await call(on, 'POST', e, tok['rivka']!, { url: 'https://b.ohr.example/h', eventTypes: ['collection.paid'] }, 'create-two-b001');
    expect((await call(on, 'DELETE', `${e}/${a.endpointId}`, tok['rivka']!)).status).toBe(204);
    const before = host.simulators.events.delivered.length;
    const ci = uuidv7(NOW);
    await hdb.transaction((tx) => enqueue(tx, 'collection', ci, 'collection.paid', { institutionId: ohr, collectionItemId: ci }));
    await new OutboxPublisher(hdb, on.services.outbound).publishBatch();
    const urls = host.simulators.events.delivered.slice(before).map((r) => r.url);
    expect(urls).toContain('https://b.ohr.example/h');
    expect(urls).not.toContain('https://a.ohr.example/h');
    expect(urls).not.toContain('https://hooks.ohr.example/zuz');
  });

  it('a reused Idempotency-Key with a different URL is 409; the URL is stored normalised', async () => {
    const e = `/institutions/${ohr}/webhook-endpoints`;
    const one = await call(on, 'POST', e, tok['rivka']!, { url: 'https://HOOKS.ohr.example/Norm', eventTypes: ['collection.paid'] }, 'create-reuse-001');
    expect((one.body as Created).url).toBe('https://hooks.ohr.example/Norm');
    expect((await hdb.query<{ url: string }>('select url from notify.outbound_endpoint where endpoint_id = $1', [(one.body as Created).endpointId])).rows[0]!.url).toBe('https://hooks.ohr.example/Norm');
    const other = await call(on, 'POST', e, tok['rivka']!, { url: 'https://other.ohr.example/x', eventTypes: ['collection.paid'] }, 'create-reuse-001');
    expect(other).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
  });

  it('TST-NOT-002: a repeated creation after a rotation is 409 with no secret and no audit row', async () => {
    const e = `/institutions/${ohr}/webhook-endpoints`;
    const create = () => call(on, 'POST', e, tok['rivka']!, { url: 'https://hooks.ohr.example/again', eventTypes: ['collection.paid'] }, 'create-again-001');
    const first = await create();
    expect(first.status).toBe(201);
    expect(await create()).toMatchObject({ status: 201, body: first.body as Created });
    expect((await call(on, 'PATCH', `${e}/${(first.body as Created).endpointId}`, tok['rivka']!, { rotateSecret: true }, 'rotate-again-001')).status).toBe(200);
    const stored = async () => [(await hdb.query('select * from audit.entry order by id')).rows, (await hdb.query('select * from notify.outbound_endpoint order by endpoint_id')).rows];
    const before = await stored();
    const refused = await create();
    expect(refused).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(JSON.stringify(refused.body)).not.toContain('whsec_');
    expect(await stored()).toEqual(before);
  });
});

// T-0777: messages() reads every message's attempts concurrently; the result order and the error that surfaces
// stay what the one-by-one loop gave (the first failing message in list order, whatever the timing).
describe('messages() reads attempts concurrently (T-0777)', () => {
  type Row = { messageId: string; eventType: string; sentAt: string; attempts: readonly DeliveryAttempt[] };
  let nextOutbox = 900_000;
  const attempt = (messageId: string, n: number): DeliveryAttempt => ({ attemptId: `${messageId}:${n}`, messageId, attemptNumber: n, status: 'succeeded' }) as unknown as DeliveryAttempt;
  /** Seeds `count` messages for a fresh institution, newest first by sent_at; returns their ids in list order. */
  const seed = async (count: number): Promise<{ inst: string; ids: string[] }> => {
    const inst = uuidv7();
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Seed', 'IL')`, [inst]);
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const id = `msg_${inst.slice(-6)}_${String(i).padStart(3, '0')}`;
      ids.push(id);
      // i = 0 is the newest, so list order equals seed order.
      await db.query('insert into notify.outbound_message (message_id, outbox_id, institution_id, event_type, sent_at) values ($1, $2, $3, $4, $5)', [id, nextOutbox++, inst, i % 2 ? 'collection.paid' : 'payout.status_changed', new Date(Date.UTC(2026, 10, 1, 12, 0, 0) - i * 60_000)]);
    }
    return { inst, ids };
  };
  const portOf = (listAttempts: (id: string) => Promise<readonly DeliveryAttempt[]>): EventsPort => ({ listAttempts }) as unknown as EventsPort;
  /** The loop as it was before T-0777, kept as the oracle for the differential test. */
  const oldMessages = async (port: EventsPort, inst: string, limit = 50): Promise<Row[]> => {
    const r = await db.query<{ message_id: string; event_type: string; sent_at: string | Date }>('select message_id, event_type, sent_at from notify.outbound_message where institution_id = $1 order by sent_at desc limit $2', [inst, limit]);
    const out: Row[] = [];
    for (const m of r.rows) out.push({ messageId: m.message_id, eventType: m.event_type, sentAt: new Date(m.sent_at).toISOString(), attempts: await port.listAttempts(m.message_id) });
    return out;
  };
  const attemptsFor = (id: string, i: number): DeliveryAttempt[] => Array.from({ length: [0, 1, 3][i % 3]! }, (_, n) => attempt(id, n + 1));
  const settle = async <T>(p: Promise<T>): Promise<{ ok: T } | { err: unknown }> => p.then((ok) => ({ ok }), (err: unknown) => ({ err }));
  const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  it('returns items newest first with each message\'s own attempts, for zero, one and three attempts', async () => {
    const { inst, ids } = await seed(7);
    const byId = new Map(ids.map((id, i) => [id, attemptsFor(id, i)]));
    // Resolve in reverse of list order so a result built in completion order would be wrong.
    const port = portOf(async (id) => { await delay((ids.length - ids.indexOf(id)) * 3); return byId.get(id)!; });
    const got = await new OutboundEventsService(db, port, ON).messages(inst);
    expect(got.map((m) => m.messageId)).toEqual(ids);
    expect(got.map((m) => m.attempts.length)).toEqual([0, 1, 3, 0, 1, 3, 0]);
    expect(got.map((m) => m.attempts)).toEqual(ids.map((id) => byId.get(id)));
    expect(got[0]).toMatchObject({ eventType: 'payout.status_changed', sentAt: '2026-11-01T12:00:00.000Z' });
  });

  it('honours the limit and answers [] without a port read for an institution with no messages', async () => {
    const { inst, ids } = await seed(5);
    const asked: string[] = [];
    const port = portOf(async (id) => { asked.push(id); return []; });
    const svc2 = new OutboundEventsService(db, port, ON);
    expect((await svc2.messages(inst, 3)).map((m) => m.messageId)).toEqual(ids.slice(0, 3));
    expect([...asked].sort()).toEqual(ids.slice(0, 3).sort());
    asked.length = 0;
    expect(await svc2.messages(uuidv7())).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('a port read that rejects rejects the call with that error', async () => {
    const { inst, ids } = await seed(4);
    const boom = new Error('port down');
    const port = portOf(async (id) => { if (id === ids[2]) throw boom; return []; });
    await expect(new OutboundEventsService(db, port, ON).messages(inst)).rejects.toBe(boom);
  });

  it('with two failing reads the first in list order surfaces, even when the later one fails first, and a synchronous throw counts the same', async () => {
    const { inst, ids } = await seed(5);
    const slowEarly = new Error('index 1, slow');
    const fastLate = new Error('index 3, fast');
    const slow = portOf(async (id) => {
      if (id === ids[1]) { await delay(25); throw slowEarly; }
      if (id === ids[3]) throw fastLate;
      return [];
    });
    await expect(new OutboundEventsService(db, slow, ON).messages(inst)).rejects.toBe(slowEarly);
    const syncEarly = new Error('index 0, sync');
    const sync = portOf((id) => { if (id === ids[0]) throw syncEarly; if (id === ids[4]) return Promise.reject(new Error('index 4')); return Promise.resolve([]); });
    await expect(new OutboundEventsService(db, sync, ON).messages(inst)).rejects.toBe(syncEarly);
  });

  it('an earlier slow async rejection beats a later synchronous throw', async () => {
    const { inst, ids } = await seed(5);
    const early = new Error('index 1, slow async');
    const port = portOf((id) => {
      if (id === ids[1]) return delay(25).then(() => { throw early; });
      if (id === ids[3]) throw new Error('index 3, sync');
      return Promise.resolve([]);
    });
    await expect(new OutboundEventsService(db, port, ON).messages(inst)).rejects.toBe(early);
    const was = await settle(oldMessages(port, inst));
    expect(was).toEqual({ err: early });
  });

  it('starts every attempts read before the first one resolves (concurrency)', async () => {
    const { inst, ids } = await seed(50);
    const started: string[] = [];
    const gates: (() => void)[] = [];
    const port = portOf((id) => new Promise<readonly DeliveryAttempt[]>((resolve) => { started.push(id); gates.push(() => resolve([attempt(id, 1)])); }));
    const pending = new OutboundEventsService(db, port, ON).messages(inst);
    try {
      await delay(30);
      expect(started.length).toBe(50);
    } finally {
      for (const g of gates) g();
    }
    const got = await pending;
    expect(got.map((m) => m.messageId)).toEqual(ids);
    expect(started.length).toBe(50); // each message read exactly once
    expect(new Set(started).size).toBe(50);
  });

  it('differential: the old one-by-one loop and messages() agree on results and on the surfacing error', async () => {
    const { inst, ids } = await seed(9);
    const scenarios: { name: string; port: EventsPort }[] = [
      { name: 'all resolve, staggered', port: portOf(async (id) => { await delay((ids.indexOf(id) % 3) * 4); return attemptsFor(id, ids.indexOf(id)); }) },
      { name: 'all empty', port: portOf(async () => []) },
      { name: 'one rejects', port: portOf(async (id) => { if (id === ids[5]) throw new Error('five'); return []; }) },
      { name: 'two reject, later one first', port: portOf(async (id) => { if (id === ids[2]) { await delay(20); throw new Error('two'); } if (id === ids[6]) throw new Error('six'); return []; }) },
      { name: 'first rejects', port: portOf(async (id) => { if (id === ids[0]) throw new Error('zero'); return []; }) },
    ];
    for (const { name, port } of scenarios) {
      for (const limit of [50, 4]) {
        const was = await settle(oldMessages(port, inst, limit));
        const now = await settle(new OutboundEventsService(db, port, ON).messages(inst, limit));
        if ('err' in was) expect(now, `${name} limit ${limit}`).toEqual({ err: was.err });
        else expect(JSON.stringify(now), `${name} limit ${limit}`).toBe(JSON.stringify(was));
      }
    }
  });
});

describe('payout.status_changed for an institution\'s own payouts (T-1819, REQ-NOT-002, REQ-PO-002, REQ-INS-012)', () => {
  const NOW = new Date('2026-11-10T09:00:00Z');
  const IBAN = 'IL620108000000099999999';
  let pdb: TestDatabase;
  let host: SimulatorHost;
  let app: App;
  const requester = uuidv7(NOW);
  const second = { partyId: uuidv7(NOW), role: 'finance' as const };

  beforeAll(async () => {
    pdb = await createTestDatabase();
    host = new SimulatorHost();
    app = createApp({ db: pdb, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'payouts.nium': true, 'webhooks.outbound': true }) });
  }, 60_000);
  afterAll(async () => pdb.close());

  const drain = async () => expect((await new OutboxPublisher(pdb, app.services.outbound).publishBatch(1000)).failed).toBe(0);
  const listen = async (inst: string) => {
    const url = `https://hooks.example/${inst}`;
    await app.services.outbound.createEndpoint({ institutionId: inst, url, eventTypes: ['payout.status_changed'], createdBy: requester }, NOW);
    return url;
  };
  const received = (url: string) => host.simulators.events.delivered.filter((d) => d.url === url).map((d) => JSON.parse(d.body) as { type: string; data: Record<string, string> });
  async function institution(minor = 1_000_000n) {
    const inst = uuidv7(NOW);
    await pdb.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
    await decideKyb(pdb, inst);
    await verifiedPayoutAccount(pdb, inst, IBAN, 'Yeshivat Example');
    const master = await app.services.accounts.institutionAccount(inst, 'ILS');
    const partner = await app.services.accounts.systemAccount('partner_settlement', 'ILS');
    await app.services.ledger.post({ idempotencyKey: `fund-${inst}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'ILS', amountMinor: minor }, { accountId: master, currency: 'ILS', amountMinor: -minor }] });
    return { inst, url: await listen(inst), master, partner };
  }
  const ask = async (inst: string, key: string, minor: bigint, at = NOW) => {
    // One person asks for each institution here, so their row follows the institution asked for.
    await pdb.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance') on conflict (party_id) do update set institution_id = excluded.institution_id`, [requester, inst]);
    await app.services.payouts.request(inst, { payee: { iban: IBAN, name: 'Yeshivat Example' }, amount: { minor: minor.toString(), currency: 'ILS' }, reference: 'tuition' }, key, at, { kind: 'institution', requestedBy: requester, requesterRole: 'finance' });
    return (await app.services.transfers.byKey(key))!;
  };
  /** The statuses delivered for one payout, each checked to carry the ids and the status only. */
  const statuses = (url: string, inst: string, payoutId: string) =>
    received(url).map((e) => {
      expect(e.type).toBe('payout.status_changed');
      expect(e.data).toEqual({ institutionId: inst, payoutId, status: e.data['status'], aggregateId: payoutId });
      return e.data['status'];
    });

  it('a settled payout reports each change in order, though the drain runs after all of them', async () => {
    const { inst, url } = await institution();
    const t = await ask(inst, `ev-settled-${inst}`, 100_000n);
    await app.services.payouts.settle((await app.services.transfers.get(t.id))!, NOW);
    await drain();
    expect(statuses(url, inst, t.id)).toEqual(['awaiting_second_approval', 'processing', 'settled']);
  });

  it('a rejected payout reports its cool-off and then rejected', async () => {
    const { inst, url } = await institution();
    const t = await ask(inst, `ev-rejected-${inst}`, 600_000n);
    const later = new Date(NOW.getTime() + 25 * 3_600_000);
    await app.services.payouts.release((await app.services.transfers.get(t.id))!, later);
    await app.services.payouts.decide(t.id, inst, second, 'reject', later, 'wrong payee');
    await drain();
    expect(statuses(url, inst, t.id)).toEqual(['awaiting_second_approval', 'cooling_off', 'rejected']);
  });

  it('a payout that fails before its amount is reserved reports failed', async () => {
    const { inst, url, master, partner } = await institution();
    const input = { partyId: inst, source: { kind: 'institution' as const, requestedBy: requester, requesterRole: 'finance' as const }, payeeId: uuidv7(NOW), payee: { iban: IBAN, name: 'Yeshivat Example' }, amount: money(600_000n, 'ILS'), reference: 'tuition' };
    // The requester may ask here, and the payee is the verified account: the approval is written under the send's check (T-2166).
    await pdb.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance') on conflict (party_id) do update set institution_id = excluded.institution_id`, [requester, inst]);
    await pdb.query(`insert into ops.payee (id, party_id, iban, iban_last4, name, validated_at, created_at) values ($1, $2, $3, '9999', 'Yeshivat Example', $4, $4)`, [input.payeeId, inst, IBAN, NOW]);
    const t = await app.services.payouts.begin(input, `ev-failed-${inst}`, NOW);
    await app.services.ledger.post({ idempotencyKey: `spend-${inst}`, kind: 'deposit', postings: [{ accountId: master, currency: 'ILS', amountMinor: 900_000n }, { accountId: partner, currency: 'ILS', amountMinor: -900_000n }] });
    expect(await app.services.payouts.reserve(t, input, NOW)).toMatchObject({ state: 'failed' });
    await drain();
    expect(statuses(url, inst, t.id)).toEqual(['awaiting_second_approval', 'failed']);
  });

  it('a payout the rail fails after its journal reports reversed', async () => {
    const { inst, url } = await institution();
    const t = await ask(inst, `ev-reversed-${inst}`, 100_000n);
    await app.services.payouts.fail((await app.services.transfers.get(t.id))!, 'PAYOUT_FAILED', NOW);
    await drain();
    expect(statuses(url, inst, t.id)).toEqual(['awaiting_second_approval', 'processing', 'reversed']);
  });

  it('pending reports processing only with a journal; cancelled and reversed transitions report nothing', async () => {
    const { inst, url } = await institution();
    const t = await app.services.transfers.create({ idempotencyKey: `ev-map-${inst}`, kind: 'payout', fromPartyId: inst, amount: money(100n, 'ILS') }, NOW);
    const message = (type: string, extra: Record<string, unknown> = {}): OutboxMessage => ({ id: String(800_000 + type.length + Object.keys(extra).length), aggregate: 'transfer', aggregateId: t.id, type, payload: { kind: 'payout', ...extra }, createdAt: NOW.toISOString() });
    for (const type of ['transfer.submitted', 'transfer.pending', 'transfer.cancelled', 'transfer.reversed']) await app.services.outbound.publish(message(type));
    expect(received(url)).toEqual([]);
    await app.services.outbound.publish(message('transfer.pending', { journalId: uuidv7(NOW) }));
    expect(statuses(url, inst, t.id)).toEqual(['processing']);
  });

  it('a member\'s payout, a load, a P2P send and another kind from an institution send nothing; another institution\'s endpoint gets nothing', async () => {
    const { inst, url } = await institution();
    const other = await institution();
    await drain();
    const before = host.simulators.events.delivered.length;
    const create = (kind: 'payout' | 'load' | 'p2p' | 'allowance', parties: { fromPartyId?: string; toPartyId?: string }) => app.services.transfers.create({ idempotencyKey: `ev-${kind}-${uuidv7(NOW)}`, kind, ...parties, amount: money(100n, 'ILS') }, NOW);
    const all = [
      await create('payout', { fromPartyId: uuidv7(NOW) }),
      await create('load', { toPartyId: uuidv7(NOW) }),
      await create('p2p', { fromPartyId: uuidv7(NOW), toPartyId: uuidv7(NOW) }),
      await create('allowance', { fromPartyId: inst, toPartyId: uuidv7(NOW) }),
    ];
    const journalId = (await app.services.ledger.post({ idempotencyKey: `quiet-${inst}`, kind: 'deposit', postings: [{ accountId: other.partner, currency: 'ILS', amountMinor: 1n }, { accountId: other.master, currency: 'ILS', amountMinor: -1n }] })).id;
    for (const t of all) {
      await app.services.transfers.apply(t.id, 'submit', NOW, { journalId });
      await app.services.transfers.apply(t.id, 'settle', NOW);
    }
    await drain();
    expect(host.simulators.events.delivered.length).toBe(before);
    const mine = await ask(inst, `ev-own-${inst}`, 100_000n);
    await drain();
    expect(statuses(url, inst, mine.id)).toEqual(['awaiting_second_approval', 'processing']);
    expect(received(other.url)).toEqual([]);
  });

  it('draining the same message twice gives one provider message', async () => {
    const { inst, url } = await institution();
    const t = await app.services.transfers.create({ idempotencyKey: `ev-twice-${inst}`, kind: 'payout', fromPartyId: inst, amount: money(100n, 'ILS') }, NOW);
    const m: OutboxMessage = { id: '900500', aggregate: 'transfer', aggregateId: t.id, type: 'transfer.created', payload: { kind: 'payout' }, createdAt: NOW.toISOString() };
    await app.services.outbound.publish(m);
    await app.services.outbound.publish(m);
    expect(received(url).length).toBe(1);
    expect((await app.services.outbound.messages(inst)).length).toBe(1);
  });
});

describe('member.onboarded, roster.import.completed and collection.paid reach their own institution (T-1818, REQ-NOT-002)', () => {
  const NOW = new Date('2026-11-10T09:00:00Z');
  const TYPES = ['member.onboarded', 'roster.import.completed', 'collection.paid'] as const;
  let edb: TestDatabase;
  let host: SimulatorHost;
  let app: App;

  beforeAll(async () => {
    edb = await createTestDatabase();
    host = new SimulatorHost();
    app = createApp({ db: edb, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'webhooks.outbound': true, 'institutions.money': true }) });
  }, 60_000);
  afterAll(async () => edb.close());

  const drain = () => new OutboxPublisher(edb, app.services.outbound).publishBatch();
  const received = (url: string) => host.simulators.events.delivered.filter((d) => d.url === url).map((d) => JSON.parse(d.body) as { type: string; data: Record<string, string> });

  it('each payload is sent as it was written, with its aggregate id, to an endpoint of that institution only', async () => {
    const s = app.services;
    const [inst, other] = [uuidv7(NOW), uuidv7(NOW)];
    const urlOf = (id: string) => `https://hooks.example/${id}`;
    for (const id of [inst, other]) {
      await edb.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Events', 'IL')`, [id]);
      await s.outbound.createEndpoint({ institutionId: id, url: urlOf(id), eventTypes: TYPES, createdBy: staff }, NOW);
    }
    const { importId } = await s.roster.import({ idempotencyKey: 'ev-roster-1', institutionId: inst, csv: 'Student,Parent email\nNoa Example,noa@example.test', mapping: { memberName: 'Student', funderEmail: 'Parent email' }, commit: true, createdBy: staff }, NOW);
    await s.invites.fanOut(importId, NOW);
    const party = uuidv7(NOW);
    const token = new URL(host.simulators.notify.sent.find((n) => n.to === 'noa@example.test')!.data['inviteUrl']!).searchParams.get('token')!;
    const { memberId } = await s.invites.accept(token, { memberPartyId: party }, NOW);
    await s.invites.onIdentityApproved(party, NOW);
    await s.accounts.provisionMember(party);
    await s.ledger.post({ idempotencyKey: 'ev-load-1', kind: 'load', postings: [{ accountId: await s.accounts.systemAccount('partner_settlement', 'ILS'), currency: 'ILS', amountMinor: 5_000n }, { accountId: await s.accounts.memberAccount(party, 'wallet', 'ILS'), currency: 'ILS', amountMinor: -5_000n }] });
    const fee = uuidv7(NOW);
    await edb.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at) values ($1, $2, $3, 'Trip', 5000, 'ILS', 'due', '2026-11-30')`, [fee, inst, party]);
    await s.collections.pay(party, fee, NOW);

    const written = (await edb.query<{ type: string; aggregate_id: string; payload: Record<string, string> }>('select type, aggregate_id, payload from ops.outbox where type = any($1::text[]) order by id', [TYPES])).rows;
    expect((await drain()).failed).toBe(0);
    const byType = (a: { type: string }, b: { type: string }) => a.type.localeCompare(b.type);
    const got = received(urlOf(inst)).sort(byType);
    expect(got.map(({ type, data }) => ({ type, data }))).toEqual([
      { type: 'collection.paid', data: { institutionId: inst, feeItemId: fee, status: 'paid', aggregateId: fee } },
      { type: 'member.onboarded', data: { institutionId: inst, memberId, status: 'active', aggregateId: memberId } },
      { type: 'roster.import.completed', data: { institutionId: inst, importId, status: 'committed', count: '1', aggregateId: importId } },
    ]);
    expect(got.map((g) => g.data)).toEqual(written.sort(byType).map((w) => ({ ...w.payload, aggregateId: w.aggregate_id })));
    expect(JSON.stringify(got)).not.toContain(party);
    expect(received(urlOf(other))).toEqual([]);
  });
});

// T-1825: with webhooks.outbound off nothing is written or sent, and each outbox row is decided once. The events port here is the in-house
// adapter on its Postgres records, so "nothing" is read from the tables.
describe('publish while webhooks.outbound is off (T-1825, REQ-NOT-002)', () => {
  const NOW = new Date('2026-11-10T09:00:00Z');
  let fdb: TestDatabase;
  let app: App;
  let stored: App;
  let posted = 0;
  let enabled = false;
  let failAfterSend = false;
  const inst = uuidv7(NOW);
  const flags = { isOn: (key: string) => key === 'webhooks.outbound' && enabled, keys: () => ['webhooks.outbound'] };

  beforeAll(async () => {
    fdb = await createTestDatabase();
    const { registry } = createRegistry('sandbox', systemClock(), {
      events: { provider: 'in-house', store: () => new PostgresWebhookStore(fdb), secrets: () => new MemoryWebhookSecrets(), transport: async () => { posted += 1; throw new Error('no request is made here'); } },
    });
    const base = { db: fdb, registry, market: 'IL' as const, issuer: 'https://api.zuz.example', clock: () => NOW };
    app = createApp({ ...base, signingKey: await generateSigningKey(), flags });
    stored = approvalsAsGiven(createApp({ ...base, signingKey: await generateSigningKey(), appEnv: 'test' })); // the stored flags, as a process has them
    await fdb.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Ohr', 'IL')`, [inst]);
    await app.services.outbound.createEndpoint({ institutionId: inst, url: 'https://hooks.ohr.example/zuz', eventTypes: ['collection.paid'], createdBy: staff }, NOW);
  }, 60_000);
  afterAll(async () => fdb.close());

  const event = async (): Promise<string> => {
    const ci = uuidv7(NOW);
    await fdb.transaction((tx) => enqueue(tx, 'collection', ci, 'collection.paid', { institutionId: inst, collectionItemId: ci }));
    return ci;
  };
  const row = async (ci: string) => (await fdb.query<{ published: boolean; attempts: number }>('select published_at is not null as published, attempts from ops.outbox where aggregate_id = $1', [ci])).rows[0]!;
  const written = async () => {
    const n = async (table: string) => (await fdb.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n;
    return { listed: await n('notify.outbound_message'), messages: await n('notify.webhook_message'), deliveries: await n('notify.webhook_delivery') };
  };
  const NOTHING = { listed: 0, messages: 0, deliveries: 0 };
  const drain = (a: App = app) => new OutboxPublisher(fdb, a.services.outbound).publishBatch();

  it('flag off: a drain writes nothing, sends nothing and marks the row published', async () => {
    const ci = await event();
    expect(await drain()).toEqual({ published: 1, failed: 0 });
    expect(await row(ci)).toEqual({ published: true, attempts: 0 });
    expect(await written()).toEqual(NOTHING);
    expect(posted).toBe(0);
  });

  it('a row that failed with the flag on leaves nothing behind, and with the flag off then is published with nothing', async () => {
    const service = app.services.outbound as unknown as { port: EventsPort };
    const real = service.port;
    service.port = new Proxy(real, { get: (t, k) => (k === 'send' ? async (...a: Parameters<EventsPort['send']>) => { const sent = await t.send(...a); if (failAfterSend) throw new EventsError('PROVIDER_UNAVAILABLE', 'down'); return sent; } : (Reflect.get(t, k) as unknown)) });
    try {
      enabled = true;
      failAfterSend = true;
      const ci = await event();
      expect(await drain()).toEqual({ published: 0, failed: 1 });
      expect(await written()).toEqual(NOTHING);
      enabled = false;
      expect(await drain()).toEqual({ published: 1, failed: 0 });
      expect(await row(ci)).toEqual({ published: true, attempts: 1 });
      expect(await written()).toEqual(NOTHING);
    } finally {
      service.port = real;
      failAfterSend = false;
      enabled = false;
    }
  });

  it('a flag that cannot be read keeps the row for the next run', async () => {
    const read = flags.isOn;
    const before = await written();
    const ci = await event();
    try {
      flags.isOn = () => {
        throw new Error('flag store unavailable');
      };
      expect(await drain()).toEqual({ published: 0, failed: 1 });
      expect(await row(ci)).toEqual({ published: false, attempts: 1 });
    } finally {
      flags.isOn = read;
    }
    enabled = true;
    expect(await drain()).toEqual({ published: 1, failed: 0 });
    expect((await written()).messages).toBe(before.messages + 1);
    enabled = false;
  });

  it('flag on: one message for a new event, and none for those from the time it was off', async () => {
    await event();
    await drain();
    const before = await written();
    enabled = true;
    const ci = await event();
    expect(await drain()).toEqual({ published: 1, failed: 0 });
    expect(await drain()).toEqual({ published: 0, failed: 0 });
    expect((await row(ci)).published).toBe(true);
    expect(await written()).toEqual({ listed: before.listed + 1, messages: before.messages + 1, deliveries: before.deliveries + 1 });
    enabled = false;
  });

  it('with the stored flags a drain reads the flag in its own transaction, off and then on', async () => {
    const before = await written();
    const off = await event();
    expect(await drain(stored)).toEqual({ published: 1, failed: 0 });
    expect((await row(off)).published).toBe(true);
    expect(await written()).toEqual(before);
    const service = stored.services.flags as FlagService;
    const request = await service.propose('webhooks.outbound', true, { partyId: uuidv7(NOW), role: 'admin' }, 'Integration starts', NOW);
    await service.approve(request.id, { partyId: uuidv7(NOW), role: 'admin' }, NOW);
    expect(await service.isOn('webhooks.outbound')).toBe(true);
    await event();
    expect(await drain(stored)).toEqual({ published: 1, failed: 0 });
    expect(await written()).toEqual({ listed: before.listed + 1, messages: before.messages + 1, deliveries: before.deliveries + 1 });
  }, 20_000);
});

// T-1825: what the events port refuses or cannot do reaches a caller as one of the API's codes, in a fixed text.
describe('the events port\'s errors at the service (T-1825, REQ-NOT-002)', () => {
  const PORT_TEXT = 'port-text-not-for-callers';
  const fails = (code: ConstructorParameters<typeof EventsError>[0]) => async () => {
    throw new EventsError(code, PORT_TEXT);
  };
  const failing = (code: ConstructorParameters<typeof EventsError>[0]) =>
    new OutboundEventsService(db, { createEndpoint: fails(code), rotateSecret: fails(code), deleteEndpoint: fails(code), replay: fails(code), listAttempts: fails(code), send: fails(code) } as unknown as EventsPort, ON);
  const seeded = async () => {
    const inst = uuidv7();
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Errors', 'IL')`, [inst]);
    const ep = await svc.createEndpoint({ institutionId: inst, url: `https://hooks.${inst}.example/e`, eventTypes: ['collection.paid'], createdBy: staff }, clock.now());
    const messageId = `msg_err_${inst}`;
    await db.query('insert into notify.outbound_message (message_id, outbox_id, institution_id, event_type, sent_at) values ($1, $2, $3, $4, $5)', [messageId, Number.parseInt(inst.slice(-10), 16), inst, 'collection.paid', clock.now()]);
    return { inst, endpointId: ep.endpointId, messageId };
  };
  type Seeded = Awaited<ReturnType<typeof seeded>>;
  const calls: Record<string, (s: OutboundEventsService, x: Seeded) => Promise<unknown>> = {
    create: (s, x) => s.createEndpoint({ institutionId: x.inst, url: 'https://hooks.example/new', eventTypes: ['collection.paid'], createdBy: staff }, clock.now()),
    rotate: (s, x) => s.rotateSecret(x.endpointId, clock.now()),
    delete: (s, x) => s.deleteEndpoint(x.inst, x.endpointId),
    replay: (s, x) => s.replay(x.messageId, x.endpointId, staff, clock.now()),
    list: (s, x) => s.messages(x.inst),
  };
  const refusal = async (p: Promise<unknown>) => {
    const e = await p.then(() => undefined, (err: unknown) => err);
    expect(e).toBeInstanceOf(DomainError);
    expect((e as DomainError).message).not.toContain(PORT_TEXT);
    return (e as DomainError).code;
  };

  it.each(['create', 'rotate', 'delete', 'replay', 'list'])('%s: an unavailable port is PROVIDER_UNAVAILABLE', async (op) => {
    expect(await refusal(calls[op]!(failing('PROVIDER_UNAVAILABLE'), await seeded()))).toBe('PROVIDER_UNAVAILABLE');
  });

  it.each(['create', 'rotate', 'delete', 'replay'])('%s: a request the port does not accept is VALIDATION_FAILED', async (op) => {
    expect(await refusal(calls[op]!(failing('VALIDATION_FAILED'), await seeded()))).toBe('VALIDATION_FAILED');
  });

  it.each([['create', 'IDEMPOTENCY_CONFLICT'], ['rotate', 'NOT_FOUND'], ['replay', 'NOT_FOUND']])('%s: an endpoint the port does not have is %s', async (op, code) => {
    expect(await refusal(calls[op]!(failing('UNKNOWN_ENDPOINT'), await seeded()))).toBe(code);
  });

  it('replay: a message the port does not have is NOT_FOUND', async () => {
    expect(await refusal(calls['replay']!(failing('UNKNOWN_MESSAGE'), await seeded()))).toBe('NOT_FOUND');
  });

  it('delete: an endpoint the port does not have leaves our list and the call succeeds', async () => {
    const x = await seeded();
    const s = failing('UNKNOWN_ENDPOINT');
    expect(await s.deleteEndpoint(x.inst, x.endpointId)).toBe(true);
    expect(await s.endpoints(x.inst)).toEqual([]);
  });

  it('delete: while the port is unavailable the endpoint stays in our list', async () => {
    const x = await seeded();
    await expect(failing('PROVIDER_UNAVAILABLE').deleteEndpoint(x.inst, x.endpointId)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await svc.endpoints(x.inst)).map((e) => e.endpointId)).toEqual([x.endpointId]);
  });

  it('list: a message the port does not know has no attempts, and the others keep theirs', async () => {
    const x = await seeded();
    const other = `msg_known_${x.inst}`;
    await db.query('insert into notify.outbound_message (message_id, outbox_id, institution_id, event_type, sent_at) values ($1, $2, $3, $4, $5)', [other, Number.parseInt(x.inst.slice(-10), 16) + 1, x.inst, 'collection.paid', new Date(clock.now().getTime() - 1000)]);
    const attempt = { attemptId: 'att_1', messageId: other, endpointId: x.endpointId, attemptNumber: 1, status: 'succeeded', at: clock.now().toISOString() } as const;
    const port = { listAttempts: async (id: string) => (id === other ? [attempt] : fails('UNKNOWN_MESSAGE')()) } as unknown as EventsPort;
    const listed = await new OutboundEventsService(db, port, ON).messages(x.inst);
    expect(listed.map((m) => [m.messageId, m.attempts])).toEqual([[x.messageId, []], [other, [attempt]]]);
  });

  it('publish passes the port\'s own error to the publisher', async () => {
    const m: OutboxMessage = { id: '920001', aggregate: 'collection', aggregateId: uuidv7(), type: 'collection.paid', payload: { institutionId }, createdAt: clock.now().toISOString() };
    await expect(failing('PROVIDER_UNAVAILABLE').publish(m)).rejects.toBeInstanceOf(EventsError);
  });
});

describe('admin deliveries (T-1828, REQ-NOT-002)', () => {
  const NOW = new Date('2026-11-20T09:00:00Z');
  const URL_PATH = '/admin/webhook-deliveries';
  interface Item {
    messageId: string;
    institutionId: string;
    institutionName: string;
    eventType: string;
    sentAt: string;
    endpoints: { endpointId: string; url?: string; active: boolean; attempts: DeliveryAttempt[] }[];
  }
  interface Answer {
    items: Item[];
    nextCursor?: string;
  }
  let adb: TestDatabase;
  let host: SimulatorHost;
  let on: App;
  let off: App;
  let admin: string;
  const otherRoles: Record<string, string> = {};
  let member: string;
  let assistant: string;
  let outbox = 1_800_000;
  const ohr = uuidv7(NOW);
  const sem = uuidv7(NOW);

  const get = async (query = '', token: string | undefined = admin, app: App = on) =>
    dispatch(app, { method: 'GET', url: `/v1${URL_PATH}${query}`, headers: token ? { authorization: `Bearer ${token}` } : {}, rawBody: '', now: NOW });
  const list = async (query = ''): Promise<Answer> => {
    const r = await get(query);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body as Answer;
  };
  /** Every page from the first, following the cursor; stops on a run that does not end. */
  const pages = async (query: string): Promise<Item[][]> => {
    const out: Item[][] = [];
    let cursor: string | undefined;
    do {
      const r = await list(`${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      out.push(r.items);
      cursor = r.nextCursor;
    } while (cursor && out.length < 10);
    return out;
  };
  const institution = async (name: string): Promise<string> => {
    const id = uuidv7();
    await adb.query(`insert into org.institution (id, name, market) values ($1, $2, 'IL')`, [id, name]);
    return id;
  };
  const message = async (messageId: string, inst: string, sentAt: Date, type = 'collection.paid') =>
    adb.query('insert into notify.outbound_message (message_id, outbox_id, institution_id, event_type, sent_at) values ($1, $2, $3, $4, $5)', [messageId, outbox++, inst, type, sentAt]);
  /** One event written, sent and delivered; answers its message id. */
  const send = async (inst: string, type: string, at: string, payload: Record<string, unknown> = {}): Promise<string> => {
    const before = new Set((await adb.query<{ message_id: string }>('select message_id from notify.outbound_message')).rows.map((r) => r.message_id));
    await on.services.outbound.publish({ id: String(outbox++), aggregate: 'collection', aggregateId: uuidv7(), type, payload: { institutionId: inst, ...payload }, createdAt: at });
    return (await adb.query<{ message_id: string }>('select message_id from notify.outbound_message')).rows.map((r) => r.message_id).find((id) => !before.has(id))!;
  };
  const endpoint = async (inst: string, url: string) => on.services.outbound.createEndpoint({ institutionId: inst, url, eventTypes: ['collection.paid', 'member.onboarded'], createdBy: staff }, NOW);

  beforeAll(async () => {
    adb = await createTestDatabase();
    host = new SimulatorHost();
    const pair = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
    const base = { db: adb, market: 'IL' as const, issuer: 'https://api.zuz.example', clock: () => NOW, staffJwks: [jwk] };
    const key = await generateSigningKey();
    on = approvalsAsGiven(createApp({ ...base, registry: host.registry, signingKey: key, flags: ON }));
    off = createApp({ ...base, registry: new SimulatorHost().registry, signingKey: await generateSigningKey(), flags: new StaticFlags() });
    const tokenFor = async (role: string) => (await staffFor(adb, `deliveries-${role}`, [role as 'admin'], { key: pair.privateKey, now: NOW })).token(NOW);
    admin = await tokenFor('admin');
    for (const role of ['finance', 'compliance', 'ops', 'support']) otherRoles[role] = await tokenFor(role);
    const partyId = await signedUp(on.services.identity, uuidv7(NOW), ['member', 'org_admin']);
    member = (await on.services.tokens.issue({ partyId, deviceId: 'web', roles: ['member', 'org_admin'] })).accessToken;
    // Signed with the API's own key: only the audience says it was minted for the assistant's resource.
    const forAssistants = new TokenService(on.services.identity, key, { issuer: base.issuer, audience: `${base.issuer}/mcp`, clock: { now: () => NOW } });
    assistant = (await forAssistants.issue({ partyId, deviceId: 'agent-1', roles: ['member', 'org_admin'] })).accessToken;
    await adb.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Ohr', 'IL'), ($2, 'Seminary', 'IL')`, [ohr, sem]);
  }, 60_000);
  afterAll(async () => adb.close());

  it('lists two institutions\' messages newest first, with the attempts per endpoint, and each filter narrows it', async () => {
    const a = await endpoint(ohr, 'https://hooks.ohr.example/a');
    const b = await endpoint(ohr, 'https://hooks.ohr.example/fail');
    const c = await endpoint(sem, 'https://hooks.sem.example/c');
    const first = await send(ohr, 'collection.paid', '2026-11-19T10:00:00.000Z');
    const second = await send(sem, 'collection.paid', '2026-11-19T11:00:00.000Z');
    const third = await send(ohr, 'member.onboarded', '2026-11-19T12:00:00.000Z');
    await on.services.outbound.replay(first, a.endpointId, staff, NOW, 'replay-list-0001');

    const all = await list();
    expect(all.nextCursor).toBeUndefined();
    expect(all.items.map((m) => [m.messageId, m.institutionId, m.institutionName, m.eventType, m.sentAt])).toEqual([
      [third, ohr, 'Yeshivat Ohr', 'member.onboarded', '2026-11-19T12:00:00.000Z'],
      [second, sem, 'Seminary', 'collection.paid', '2026-11-19T11:00:00.000Z'],
      [first, ohr, 'Yeshivat Ohr', 'collection.paid', '2026-11-19T10:00:00.000Z'],
    ]);
    expect(all.items[1]!.endpoints).toMatchObject([{ endpointId: c.endpointId, url: 'https://hooks.sem.example/c', active: true, attempts: [{ attemptNumber: 1, status: 'succeeded' }] }]);
    const byId = new Map(all.items[2]!.endpoints.map((e) => [e.endpointId, e]));
    expect([...byId.keys()].sort()).toEqual([a.endpointId, b.endpointId].sort());
    expect(byId.get(a.endpointId)!.attempts).toMatchObject([{ attemptNumber: 1, status: 'succeeded', responseStatus: 200 }, { attemptNumber: 2, status: 'succeeded' }]);
    const failed = byId.get(b.endpointId)!.attempts;
    expect(failed).toMatchObject([{ messageId: first, endpointId: b.endpointId, attemptNumber: 1, status: 'failed', responseStatus: 500 }]);
    expect(Date.parse(failed[0]!.nextRetryAt!)).toBeGreaterThan(Date.parse(failed[0]!.at));

    expect((await list(`?institutionId=${ohr}`)).items.map((m) => m.messageId)).toEqual([third, first]);
    expect((await list('?eventType=collection.paid')).items.map((m) => m.messageId)).toEqual([second, first]);
    expect((await list(`?institutionId=${ohr}&eventType=collection.paid`)).items.map((m) => m.messageId)).toEqual([first]);
    expect((await list(`?institutionId=${uuidv7()}`)).items).toEqual([]);
  });

  it('60 messages come in pages of 25 with no gap and no repeat, also where many share one time', async () => {
    const inst = await institution('Paged');
    // 40 at one moment (both page ends fall inside it), 10 newer and 10 older, each a second apart.
    const at = (i: number) => new Date(NOW.getTime() - (i < 10 ? i : i < 50 ? 10 : i) * 1000);
    const ids = Array.from({ length: 60 }, (_, i) => `msg_page_${String((i * 37) % 60).padStart(2, '0')}`);
    for (const [i, id] of ids.entries()) await message(id, inst, at(i));
    const got = await pages(`?institutionId=${inst}`);
    expect(got.map((p) => p.length)).toEqual([25, 25, 10]);
    const flat = got.flat();
    expect(new Set(flat.map((m) => m.messageId))).toEqual(new Set(ids));
    expect(flat.map((m) => m.sentAt)).toEqual([...flat.map((m) => m.sentAt)].sort().reverse());
    const tied = flat.filter((m) => m.sentAt === at(10).toISOString()).map((m) => m.messageId);
    expect(tied).toHaveLength(40);
    expect(tied).toEqual([...tied].sort().reverse());
  });

  it('a message written after the first page moves no later page', async () => {
    const inst = await institution('Moving');
    for (let i = 0; i < 26; i++) await message(`msg_move_${String(i).padStart(2, '0')}`, inst, new Date(NOW.getTime() - i * 1000));
    const one = await list(`?institutionId=${inst}`);
    await message('msg_move_new', inst, new Date(NOW.getTime() + 1000));
    const two = await list(`?institutionId=${inst}&cursor=${one.nextCursor!}`);
    expect(two.items.map((m) => m.messageId)).toEqual(['msg_move_25']);
    expect(two.nextCursor).toBeUndefined();
  });

  it('exactly 25 messages are one page with no cursor', async () => {
    const inst = await institution('Full page');
    for (let i = 0; i < 25; i++) await message(`msg_full_${i}`, inst, NOW);
    const r = await list(`?institutionId=${inst}`);
    expect(r.items).toHaveLength(25);
    expect(r).not.toHaveProperty('nextCursor');
  });

  it('a deleted endpoint shows as not active, and the other one stays active', async () => {
    const inst = await institution('Deleted');
    const gone = await endpoint(inst, 'https://gone.example/h');
    const kept = await endpoint(inst, 'https://kept.example/h');
    await send(inst, 'collection.paid', NOW.toISOString());
    expect(await on.services.outbound.deleteEndpoint(inst, gone.endpointId)).toBe(true);
    const [m] = (await list(`?institutionId=${inst}`)).items;
    expect(new Map(m!.endpoints.map((e) => [e.url, e.active]))).toEqual(new Map([[gone.url, false], [kept.url, true]]));
  });

  it('an endpoint that is not one of the message\'s institution is not active and has no address', async () => {
    const inst = await institution('Own endpoints');
    const foreign = await endpoint(await institution('Elsewhere'), 'https://elsewhere.example/h');
    await message('msg_own_1', inst, NOW);
    const tried = (endpointId: string): DeliveryAttempt => ({ attemptId: `att_${endpointId}`, messageId: 'msg_own_1', endpointId, attemptNumber: 1, status: 'succeeded', at: NOW.toISOString() });
    const port = { listAttempts: async () => [tried(foreign.endpointId), tried('ep_unrecorded')] } as unknown as EventsPort;
    const r = await new OutboundEventsService(adb, port, ON).adminDeliveries({ institutionId: inst });
    expect(r.items[0]!.endpoints).toEqual([foreign.endpointId, 'ep_unrecorded'].map((endpointId) => ({ endpointId, active: false, attempts: [tried(endpointId)] })));
    await expect(on.services.outbound.replay('msg_own_1', foreign.endpointId, staff, NOW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('a payload\'s text, an endpoint\'s secrets and anything more the port says appear nowhere in the answer', async () => {
    const inst = await institution('Markers');
    const ep = await endpoint(inst, 'https://markers.example/h');
    const rotated = await on.services.outbound.rotateSecret(ep.endpointId, NOW, 'rotate-marker-01');
    const id = await send(inst, 'collection.paid', NOW.toISOString(), { feeItemId: 'marker-in-the-payload' });
    expect(host.simulators.events.delivered.some((d) => d.body.includes('marker-in-the-payload'))).toBe(true);
    const text = JSON.stringify((await get(`?institutionId=${inst}`)).body);
    expect(text).toContain(id);
    for (const hidden of ['marker-in-the-payload', 'whsec_', ep.secret.slice(6), rotated.secret.slice(6)]) expect(text).not.toContain(hidden);

    const port = { listAttempts: async (messageId: string) => [{ attemptId: 'att_1', messageId, endpointId: ep.endpointId, attemptNumber: 1, status: 'failed', responseStatus: 500, at: NOW.toISOString(), responseBody: 'marker-of-the-receiver', body: 'marker-in-the-payload' }] } as unknown as EventsPort;
    const more = await new OutboundEventsService(adb, port, ON).adminDeliveries({ institutionId: inst });
    expect(more.items[0]!.endpoints[0]!.attempts).toEqual([{ attemptId: 'att_1', messageId: id, endpointId: ep.endpointId, attemptNumber: 1, status: 'failed', responseStatus: 500, at: NOW.toISOString() }]);
  });

  it('an endpoint\'s address is its origin and path: a query string or a fragment appears nowhere in the answer', async () => {
    const inst = await institution('Addresses');
    await endpoint(inst, 'https://address.example/h/1?token=marker-in-the-query&next=/x?y#marker-in-the-fragment');
    await endpoint(inst, 'https://fragment.example/h#marker-in-the-fragment');
    await send(inst, 'collection.paid', NOW.toISOString());
    const { body } = await get(`?institutionId=${inst}`);
    expect((body as Answer).items[0]!.endpoints.map((e) => e.url).sort()).toEqual(['https://address.example/h/1', 'https://fragment.example/h']);
    expect(JSON.stringify(body)).not.toContain('marker-in-the');
  });

  it('a page reads the attempts of its own 25 messages together, and one unavailable read makes it PROVIDER_UNAVAILABLE', async () => {
    const inst = await institution('Reads');
    for (let i = 0; i < 30; i++) await message(`msg_read_${String(i).padStart(2, '0')}`, inst, new Date(NOW.getTime() - i * 1000));
    const asked: string[] = [];
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const waiting = { listAttempts: async (id: string) => (asked.push(id), await gate, []) } as unknown as EventsPort;
    const pending = new OutboundEventsService(adb, waiting, ON).adminDeliveries({ institutionId: inst });
    await vi.waitFor(() => expect(asked).toHaveLength(25)); // none has answered yet
    open();
    expect((await pending).items.map((m) => m.messageId)).toEqual(asked);
    expect(asked).toHaveLength(25);

    const one = { listAttempts: async (id: string) => { if (id === 'msg_read_07') throw new EventsError('PROVIDER_UNAVAILABLE', 'port-text-not-for-callers'); return []; } } as unknown as EventsPort;
    const e = await new OutboundEventsService(adb, one, ON).adminDeliveries({ institutionId: inst }).then(() => undefined, (x: unknown) => x);
    expect(e).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((e as Error).message).not.toContain('port-text-not-for-callers');
  });

  it('only the admin role reads it: another staff role and a member are 403, and no token is 401', async () => {
    for (const [role, token] of Object.entries(otherRoles)) expect((await get('', token)).status, role).toBe(403);
    expect((await get('', member)).status).toBe(403);
    expect((await dispatch(on, { method: 'GET', url: `/v1${URL_PATH}`, headers: {}, rawBody: '', now: NOW })).status).toBe(401);
  });

  it('an assistant\'s token is refused', async () => {
    expect((await get('', assistant)).status).toBe(401);
  });

  it('with the flag off an admin gets FEATURE_OFF, and another role still 403', async () => {
    expect(await get('', admin, off)).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
    expect((await get('', otherRoles['ops'], off)).status).toBe(403);
  });

  const cursorOf = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
  it.each([
    ['an institution that is not an id', 'institutionId=ohr'],
    ['an empty institution', 'institutionId='],
    ['an unknown event type', 'eventType=made.up'],
    ['an inherited property name as event type', 'eventType=constructor'],
    ['an empty cursor', 'cursor='],
    ['a cursor that is not JSON', 'cursor=not-a-cursor'],
    ['a cursor of null', `cursor=${cursorOf(null)}`],
    ['a cursor without a message', `cursor=${cursorOf({ at: '2026-11-19T12:00:00.000Z' })}`],
    ['a cursor with a loose time', `cursor=${cursorOf({ at: '2026-11', id: 'msg_1' })}`],
    ['a cursor with a year the database does not take', `cursor=${cursorOf({ at: '+275760-09-13T00:00:00.000Z', id: 'msg_1' })}`],
    ['a cursor with year zero', `cursor=${cursorOf({ at: '0000-01-01T00:00:00.000Z', id: 'msg_1' })}`],
    ['a cursor with a control character', `cursor=${cursorOf({ at: '2026-11-19T12:00:00.000Z', id: 'msg_\u0000' })}`],
  ])('%s is 422', async (_name, query) => {
    expect(await get(`?${query}`)).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
  });

  it('the read writes nothing: no audit row, no message, no delivery', async () => {
    const counts = async () => (await adb.query('select (select count(*) from audit.entry)::int as audit, (select count(*) from notify.outbound_message)::int as messages')).rows[0];
    const before = await counts();
    const delivered = host.simulators.events.delivered.length;
    await list();
    expect(await counts()).toEqual(before);
    expect(host.simulators.events.delivered.length).toBe(delivered);
  });
});

describe('the list of deliveries over all institutions reads an index (TST-NOT-002, T-2181)', () => {
  it('the plan of the statement adminDeliveries sends names outbound_message_sent_idx and sorts nothing, on the first page and after a cursor', async () => {
    const at = '2026-11-01T10:00:00.000Z';
    const cursor = Buffer.from(JSON.stringify({ at, id: 'msg_plan' })).toString('base64url');
    for (const after of [undefined, cursor]) {
      const spy = vi.spyOn(db, 'query');
      let sent: Parameters<TestDatabase['query']> | undefined;
      try {
        await new OutboundEventsService(db, sim, ON).adminDeliveries({}, after);
        sent = spy.mock.calls.find(([sql]) => sql.includes('from notify.outbound_message'));
      } finally {
        spy.mockRestore();
      }
      expect(sent).toBeDefined();
      await db.query('set enable_seqscan = off');
      try {
        const r = await db.query<Record<string, string>>(`explain ${sent![0]}`, sent![1]);
        const plan = r.rows.map((row) => Object.values(row).join(' ')).join('\n');
        expect(plan).toContain('outbound_message_sent_idx');
        expect(plan).not.toContain('Sort');
        if (after) expect(plan).toMatch(/Index Cond: \(ROW\(sent_at, message_id\) < ROW\(/);
      } finally {
        await db.query('reset enable_seqscan');
      }
    }
  });
});
