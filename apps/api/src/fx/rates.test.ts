// Club rates (T-0512, REQ-FX-003, REQ-ADM-003). TST-FX-003: one active, versioned rate per pair; the
// worker's port rate is valid for 15 minutes and is superseded by the next; the direction asked gets the
// rate or its exact inverse; without a valid rate a conversion is refused with PROVIDER_UNAVAILABLE.
// TST-ADM-003: finance proposes a manual rate through the admin API, one approval leaves the active
// rate unchanged, a second distinct finance approver activates it with an audit entry, a manual rate
// outlives the port window and blocks port publishing, a proposal can be rejected, and the role is
// checked at the door.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { staffFor, staffOf, stepUpHeaders } from '../test-staff.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { formatRate, invert, MANUAL_RATE_MAX_MS, MAX_RATE_MOVE_BPS, parseRate, PORT_RATE_TTL_MS, type RateService } from './rates.ts';
import { approvalsAsGiven, approveOwn } from '../test-approvals.ts';

let db: TestDatabase;
let app: App;
let rates: RateService;
let privateKey: CryptoKey;
const NOW = new Date('2026-11-10T09:00:00Z');
let now = NOW;
const at = (ms: number) => new Date(NOW.getTime() + ms);

/** The clock moves past a session's idle limit between calls, so the same person signs in again at `now` (T-1494 checks the session on every request). */
const staffToken = async (sub: string, roles: string[]) => {
  const s = await staffFor(db, sub, roles, { key: privateKey, now, ttlSeconds: 3600 });
  await s.signIn(now);
  return s.token(now);
};
const call = async (method: string, url: string, token: string, body?: unknown) => dispatch(app, { method, url, headers: await stepUpHeaders(app.services.identity, { authorization: `Bearer ${token}` }, now), rawBody: body === undefined ? '' : JSON.stringify(body), now });
let finA = '';
let finB = '';
let ops = '';

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = approvalsAsGiven(createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => now }));
  rates = app.services.rates;
  finA = await staffToken('auth0|finance-a', ['finance']);
  finB = await staffToken('auth0|finance-b', ['finance']);
  ops = await staffToken('auth0|ops-1', ['ops']);
}, 60_000);
afterAll(async () => db.close());

describe('rate arithmetic', () => {
  it('parses decimals to fixed point, formats them back, and inverts half-up', () => {
    expect(parseRate('3.7')).toBe(3_700_000n);
    expect(parseRate('3.7000')).toBe(3_700_000n);
    expect(parseRate('3.710000')).toBe(3_710_000n);
    expect(parseRate('4')).toBe(4_000_000n);
    expect(() => parseRate('3.7000001')).toThrow(/six places/);
    expect(() => parseRate('0')).toThrow(/positive/);
    expect(() => parseRate('abc')).toThrow(/decimal/);
    expect(formatRate(3_700_000n)).toBe('3.700000');
    expect(invert(3_710_000n)).toBe(269_542n); // 1 / 3.71 = 0.26954177…
    expect(invert(4_000_000n)).toBe(250_000n);
  });
});

describe('TST-FX-003: the club rate table', () => {
  it('starts empty: no current rate, and a conversion is refused with PROVIDER_UNAVAILABLE', async () => {
    expect(await rates.current('USD/ILS', now)).toBeUndefined();
    await expect(rates.rateFor('USD', 'ILS', now)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const r = await call('GET', '/v1/admin/fx/rates', ops);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ pair: 'USD/ILS', items: [] });
  });

  it('the worker publishes a port rate valid for 15 minutes; the next one supersedes it; both directions come from one row', async () => {
    const v1 = (await rates.publishFromPort('USD/ILS', 3_710_000n, now))!;
    expect(v1).toMatchObject({ version: 1, source: 'port', status: 'active', midScaled: 3_710_000n, validFrom: NOW.toISOString(), validUntil: at(PORT_RATE_TTL_MS).toISOString(), proposedBy: 'worker' });
    expect((await rates.current('USD/ILS', at(14 * 60_000)))?.version).toBe(1);
    expect(await rates.current('USD/ILS', at(PORT_RATE_TTL_MS))).toBeUndefined(); // the window is [from, until)
    await expect(rates.rateFor('USD', 'ILS', at(16 * 60_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await rates.rateFor('USD', 'ILS', now)).toEqual({ rateId: v1.id, pair: 'USD/ILS', version: 1, rateScaled: 3_710_000n });
    expect(await rates.rateFor('ILS', 'USD', now)).toEqual({ rateId: v1.id, pair: 'USD/ILS', version: 1, rateScaled: 269_542n });
    await expect(rates.rateFor('USD', 'USD', now)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    now = at(5 * 60_000);
    const v2 = (await rates.publishFromPort('USD/ILS', 3_720_000n, now))!;
    expect(v2.version).toBe(2);
    expect((await rates.current('USD/ILS', now))?.version).toBe(2);
    expect((await rates.history('USD/ILS')).map((r) => [r.version, r.status])).toEqual([
      [2, 'active'],
      [1, 'superseded'],
    ]);
    const list = await call('GET', '/v1/admin/fx/rates?pair=USD%2FILS', ops);
    expect(list.body).toMatchObject({ pair: 'USD/ILS', current: { version: 2, mid: '3.720000', source: 'port' } });
    expect((list.body as { items: unknown[] }).items).toHaveLength(2);
    expect((await call('GET', '/v1/admin/fx/rates?pair=EUR%2FILS', ops)).body).toMatchObject({ code: 'VALIDATION_FAILED' });
  });
});

describe('TST-ADM-003: finance publishes manual rates with two approvers', () => {
  let proposed = '';

  it('a finance user proposes 3.7000 with a reason: the proposer is the first approver and the active rate is unchanged', async () => {
    expect((await call('POST', '/v1/admin/fx/rates', ops, { mid: '3.7000', reason: 'Bank of Israel fixing' })).body).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect((await call('POST', '/v1/admin/fx/rates', finA, { mid: '3.7000001', reason: 'x' })).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await call('POST', '/v1/admin/fx/rates', finA, { mid: '3.7000' })).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    const r = await call('POST', '/v1/admin/fx/rates', finA, { pair: 'USD/ILS', mid: '3.7000', reason: 'Bank of Israel fixing, Tuesday' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ version: 3, mid: '3.700000', source: 'manual', status: 'proposed', proposedBy: staffOf(db, 'auth0|finance-a').staffId, reason: 'Bank of Israel fixing, Tuesday', approval: { kind: 'fx_rate', status: 'awaiting_second_approval', approvals: 1 } });
    proposed = (r.body as { id: string }).id;
    expect((await rates.current('USD/ILS', now))?.version).toBe(2);
    // The same person cannot be the second approver; an ops user is not finance.
    expect((await call('POST', `/v1/admin/fx/rates/${proposed}/approve`, finA)).body).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' });
    expect((await call('POST', `/v1/admin/fx/rates/${proposed}/approve`, ops)).body).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect((await rates.current('USD/ILS', now))?.version).toBe(2);
  });

  it('a second, distinct finance user activates it: the port rate is superseded, the audit chain has the entry, and quotes would use 3.7000', async () => {
    const r = await call('POST', `/v1/admin/fx/rates/${proposed}/approve`, finB);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: proposed, version: 3, status: 'active', validFrom: now.toISOString(), approval: { status: 'approved', approvals: 2 } });
    expect(await rates.rateFor('USD', 'ILS', now)).toEqual({ rateId: proposed, pair: 'USD/ILS', version: 3, rateScaled: 3_700_000n });
    expect((await rates.history('USD/ILS')).map((x) => [x.version, x.status])).toEqual([
      [3, 'active'],
      [2, 'superseded'],
      [1, 'superseded'],
    ]);
    const audit = await db.query<{ action: string; subject: string; actor_role: string; payload: Record<string, unknown> }>(`select action, subject, actor_role, payload from audit.entry where action = 'fx_rate.activate'`);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ subject: 'USD/ILS', actor_role: 'finance', payload: { rateId: proposed } });
    expect((await call('POST', `/v1/admin/fx/rates/${proposed}/approve`, finB)).body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('a manual rate holds past the port window and keeps the worker from publishing; a rejected proposal changes nothing', async () => {
    now = at(50 * 60_000); // well past the 15-minute port window; staff tokens are short-lived, so mint fresh ones
    finA = await staffToken('auth0|finance-a', ['finance']);
    finB = await staffToken('auth0|finance-b', ['finance']);
    expect((await rates.current('USD/ILS', now))?.version).toBe(3);
    expect(await rates.publishFromPort('USD/ILS', 3_750_000n, now)).toBeUndefined();
    expect((await rates.current('USD/ILS', now))?.version).toBe(3);
    const p = await call('POST', '/v1/admin/fx/rates', finA, { mid: '3.80', reason: 'Fat finger test' });
    const id = (p.body as { id: string }).id;
    expect((await call('POST', `/v1/admin/fx/rates/${id}/reject`, finB, {})).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    const rej = await call('POST', `/v1/admin/fx/rates/${id}/reject`, finB, { reason: 'Not the fixing' });
    expect(rej.body).toMatchObject({ id, status: 'rejected', approval: { status: 'rejected' } });
    expect((await call('POST', `/v1/admin/fx/rates/${id}/approve`, finB)).body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await rates.current('USD/ILS', now))?.version).toBe(3);
    expect((await call('GET', '/v1/admin/fx/rates', finA)).body).toMatchObject({ current: { version: 3, mid: '3.700000', source: 'manual' } });
    expect((await call('POST', `/v1/admin/fx/rates/${crypto.randomUUID()}/approve`, finB)).body).toMatchObject({ status: 404 });
  });
});

describe('T-0546: a feed rate that jumps is refused, and a manual rate runs out (F44)', () => {
  let db2: TestDatabase;
  let r: RateService;
  const T0 = new Date('2026-11-12T09:00:00Z');
  const t = (ms: number) => new Date(T0.getTime() + ms);
  const finance = (n: string) => ({ partyId: `00000000-0000-7000-8000-0000000000${n}`, role: 'finance', subject: `auth0|fin-${n}` });
  const cases = async () => (await db2.query<{ kind: string; severity: string; n: number }>(`select kind, severity, count(*)::int as n from ops.case where kind = 'fx_rate_deviation' group by kind, severity`)).rows;

  beforeAll(async () => {
    db2 = await createTestDatabase();
    const a = approvalsAsGiven(createApp({ db: db2, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T0 }));
    r = a.services.rates;
  }, 60_000);
  afterAll(async () => db2.close());

  it('a mid that moves more than the bound is refused: the old rate stays active, one case is opened, a repeat opens no second', async () => {
    expect(MAX_RATE_MOVE_BPS).toBe(1_000n);
    const v1 = (await r.publishFromPort('USD/ILS', 3_710_000n, T0))!;
    // Exactly +10% is inside the bound.
    const v2 = (await r.publishFromPort('USD/ILS', 4_081_000n, t(5 * 60_000)))!;
    expect(v2.version).toBe(2);
    // 37.0 (a decimal slip, 10x) is refused: nothing is published, the cause is reported to the caller.
    await expect(r.publishFromPort('USD/ILS', 37_000_000n, t(10 * 60_000))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await r.current('USD/ILS', t(10 * 60_000)))?.id).toBe(v2.id);
    expect((await r.history('USD/ILS')).map((x) => [x.version, x.status])).toEqual([[2, 'active'], [1, 'superseded']]);
    expect(await cases()).toEqual([{ kind: 'fx_rate_deviation', severity: 'high', n: 1 }]);
    await expect(r.publishFromPort('USD/ILS', 37_000_000n, t(11 * 60_000))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    // A feed that keeps offering a wrong value, even a different one, keeps one case per active rate; the case carries the latest offer.
    await expect(r.publishFromPort('USD/ILS', 36_900_000n, t(12 * 60_000 - 1))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await cases()).toEqual([{ kind: 'fx_rate_deviation', severity: 'high', n: 1 }]);
    expect((await db2.query<{ payload: { offeredMid: string } }>(`select payload from ops.case where kind = 'fx_rate_deviation'`)).rows[0]!.payload.offeredMid).toBe('36.900000');
    // A case ops closed while the same rate is still refused is opened again by the next refused offer; one being worked is left as it is.
    await db2.query(`update ops.case set status = 'resolved' where kind = 'fx_rate_deviation'`);
    await expect(r.publishFromPort('USD/ILS', 36_800_000n, t(12 * 60_000 - 2))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await db2.query<{ status: string }>(`select status from ops.case where kind = 'fx_rate_deviation'`)).rows).toEqual([{ status: 'open' }]);
    await db2.query(`update ops.case set status = 'investigating' where kind = 'fx_rate_deviation'`);
    await expect(r.publishFromPort('USD/ILS', 36_700_000n, t(12 * 60_000 - 3))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await db2.query<{ status: string }>(`select status from ops.case where kind = 'fx_rate_deviation'`)).rows).toEqual([{ status: 'investigating' }]);
    expect(await cases()).toEqual([{ kind: 'fx_rate_deviation', severity: 'high', n: 1 }]);
    // One basis point past the bound the other way is refused too; a halving as well.
    await expect(r.publishFromPort('USD/ILS', 3_672_000n, t(12 * 60_000))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' }); // -10.01%
    // The old rate runs out on its own (safe failure): the feed stays refused, quotes are refused.
    await expect(r.rateFor('USD', 'ILS', t(21 * 60_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    // A sane mid is accepted again.
    expect((await r.publishFromPort('USD/ILS', 3_900_000n, t(22 * 60_000)))?.version).toBe(3);
    expect(v1.version).toBe(1);
  });

  it('T-1766: a decided deviation case, refused again, is open with no decision on it and is still one row', async () => {
    const active = (await r.current('USD/ILS', t(22 * 60_000)))!;
    const key = `fx_rate_deviation:USD/ILS:v${active.version}`;
    const row = async () => (await db2.query(`select status, decided_by, decided_at, decision_note, resolved_at, resolved_by, resolution from ops.case where dedupe_key = $1`, [key])).rows;
    const refused = () => expect(r.publishFromPort('USD/ILS', 39_000_000n, t(23 * 60_000))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await refused();
    for (const status of ['resolved', 'dismissed']) {
      await db2.query(`update ops.case set status = $2, decided_by = 'finance-b', decided_at = $3, decision_note = 'Feed checked', resolved_at = $3, resolved_by = '00000000-0000-7000-8000-000000000001', resolution = 'Feed checked' where dedupe_key = $1`, [key, status, t(23 * 60_000)]);
      await refused();
      expect(await row(), status).toEqual([{ status: 'open', decided_by: null, decided_at: null, decision_note: null, resolved_at: null, resolved_by: null, resolution: null }]);
    }
  });

  it('a manual rate lasts at most 24 hours; until then it blocks the feed, after it the feed takes over', async () => {
    expect(MANUAL_RATE_MAX_MS).toBe(24 * 3_600_000);
    const base = t(2 * 3_600_000);
    const { rate } = await r.propose('USD/ILS', 3_950_000n, finance('01'), 'Bank of Israel fixing', base);
    const active = await r.approve(rate.id, finance('02'), base);
    expect(active.rate).toMatchObject({ status: 'active', source: 'manual', validUntil: new Date(base.getTime() + MANUAL_RATE_MAX_MS).toISOString() });
    expect(await r.publishFromPort('USD/ILS', 3_960_000n, new Date(base.getTime() + 3_600_000))).toBeUndefined(); // blocked while it stands
    expect((await r.rateFor('USD', 'ILS', new Date(base.getTime() + 23 * 3_600_000))).rateScaled).toBe(3_950_000n);
    const past = new Date(base.getTime() + MANUAL_RATE_MAX_MS + 1);
    await expect(r.rateFor('USD', 'ILS', past)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const taken = (await r.publishFromPort('USD/ILS', 3_960_000n, past))!;
    expect(taken).toMatchObject({ source: 'port', status: 'active', midScaled: 3_960_000n });
    expect((await r.history('USD/ILS', 2)).map((x) => [x.source, x.status])).toEqual([['port', 'active'], ['manual', 'superseded']]);
  });

  it('a manual rate active before the cap existed (no valid_until) lapses 24 hours after its activation', async () => {
    const base = t(48 * 3_600_000);
    // How such a row looks: active, manual, valid_until null, activated two days ago.
    await db2.query(`update ops.fx_rate set status = 'superseded', superseded_at = $1 where pair = 'USD/ILS' and status = 'active'`, [base]);
    const v = Number((await db2.query<{ v: number }>(`select coalesce(max(version), 0) + 1 as v from ops.fx_rate where pair = 'USD/ILS'`)).rows[0]!.v);
    await db2.query(
      `insert into ops.fx_rate (id, pair, version, mid_scaled, source, status, valid_from, valid_until, proposed_by, reason, created_at, activated_at) values ($1, 'USD/ILS', $2, '3900000', 'manual', 'active', $3, null, 'auth0|old', 'legacy', $3, $3)`,
      [uuidv7(base), v, new Date(base.getTime() - 2 * 86_400_000)],
    );
    expect(await r.current('USD/ILS', base)).toBeUndefined(); // 48 hours old: lapsed
    const taken = await r.publishFromPort('USD/ILS', 3_910_000n, base);
    expect(taken).toMatchObject({ source: 'port', status: 'active' });
    // And one activated 23 hours ago still holds and blocks the feed.
    await db2.query(`update ops.fx_rate set status = 'superseded', superseded_at = $1 where pair = 'USD/ILS' and status = 'active'`, [base]);
    await db2.query(
      `insert into ops.fx_rate (id, pair, version, mid_scaled, source, status, valid_from, valid_until, proposed_by, reason, created_at, activated_at) values ($1, 'USD/ILS', $2, '3900000', 'manual', 'active', $3, null, 'auth0|old', 'legacy', $3, $3)`,
      [uuidv7(base), v + 2, new Date(base.getTime() - 23 * 3_600_000)],
    );
    expect((await r.current('USD/ILS', base))?.midScaled).toBe(3_900_000n);
    expect(await r.publishFromPort('USD/ILS', 3_910_000n, base)).toBeUndefined();
  });
});


describe('TST-FX-008: the club rate records the provider that fed it (T-1198)', () => {
  let db3: TestDatabase;
  let r: RateService;
  const T0 = new Date('2026-11-14T09:00:00Z');
  const t = (ms: number) => new Date(T0.getTime() + ms);
  const finance = (n: string) => ({ partyId: `00000000-0000-7000-8000-0000000001${n}`, role: 'finance', subject: `auth0|fin-${n}` });
  const stored = async () => (await db3.query<{ version: number; provider: string | null }>(`select version, provider from ops.fx_rate order by version`)).rows;

  beforeAll(async () => {
    db3 = await createTestDatabase();
    const a = approvalsAsGiven(createApp({ db: db3, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T0 }));
    r = a.services.rates;
  }, 60_000);
  afterAll(async () => db3.close());

  it('a provider-fed rate stores the provider and returns it; a call without one leaves it null and absent', async () => {
    const v1 = (await r.publishFromPort('USD/ILS', 3_710_000n, T0))!;
    expect('provider' in v1).toBe(false);
    const v2 = (await r.publishFromPort('USD/ILS', 3_720_000n, t(5 * 60_000), 'currencycloud'))!;
    expect(v2).toMatchObject({ version: 2, source: 'port', provider: 'currencycloud', midScaled: 3_720_000n });
    expect(await stored()).toEqual([
      { version: 1, provider: null },
      { version: 2, provider: 'currencycloud' },
    ]);
    expect(await r.current('USD/ILS', t(5 * 60_000))).toMatchObject({ version: 2, provider: 'currencycloud' });
    expect((await r.get(v2.id))?.provider).toBe('currencycloud');
    expect((await r.history('USD/ILS')).map((x) => [x.version, x.provider])).toEqual([
      [2, 'currencycloud'],
      [1, undefined],
    ]);
  });

  it('a row written before the migration (provider null) reads back with no provider key', async () => {
    const v1 = (await r.history('USD/ILS')).find((x) => x.version === 1)!;
    expect('provider' in v1).toBe(false);
  });

  it('a fallback provider mid beyond the bound is refused exactly like the primary: old rate kept, one fx_rate_deviation case, nothing published', async () => {
    const before = await stored();
    await expect(r.publishFromPort('USD/ILS', 4_100_000n, t(10 * 60_000), 'currencycloud')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await stored()).toEqual(before);
    expect((await r.current('USD/ILS', t(10 * 60_000)))?.provider).toBe('currencycloud');
    expect((await db3.query<{ n: number }>(`select count(*)::int as n from ops.case where kind = 'fx_rate_deviation'`)).rows[0]!.n).toBe(1);
    // Exactly 10% from 3.720000 (4.092000) is accepted, as for any feed.
    expect(await r.publishFromPort('USD/ILS', 4_092_000n, t(11 * 60_000), 'crowded-ils')).toMatchObject({ version: 3, provider: 'crowded-ils' });
  });

  it('a manual rate has no provider, and while it stands it wins over a provider-fed mid', async () => {
    const base = t(30 * 60_000);
    const { rate } = await r.propose('USD/ILS', 4_000_000n, finance('01'), 'Fixing', base);
    expect('provider' in rate).toBe(false);
    const { rate: active } = await r.approve(rate.id, { partyId: finance('02').partyId, role: 'finance' }, base);
    expect('provider' in active).toBe(false);
    expect(await r.publishFromPort('USD/ILS', 4_010_000n, t(35 * 60_000), 'currencycloud')).toBeUndefined();
    expect((await db3.query<{ provider: string | null }>(`select provider from ops.fx_rate where id = $1`, [rate.id])).rows[0]!.provider).toBeNull();
    expect((await r.current('USD/ILS', t(35 * 60_000)))?.source).toBe('manual');
  });
});

describe('the approval and its effect are one (T-1894)', () => {
  let db4: TestDatabase;
  let a: App;
  let r: RateService;
  const T0 = new Date('2026-11-16T09:00:00Z');
  const finance = () => ({ partyId: uuidv7(T0), role: 'finance', subject: `auth0|${uuidv7(T0)}` });
  const propose = async () => (await r.propose('USD/ILS', 3_900_000n, finance(), 'Fixing', T0)).rate;
  const state = async (id: string) => {
    const rate = (await r.get(id))!;
    const req = (await a.services.approvals.get(rate.approvalId!))!;
    return {
      rate: rate.status,
      request: req.status,
      decisions: (await db4.query('select 1 from ops.approval_decision where request_id = $1', [req.id])).rows.length,
      active: (await db4.query<{ id: string }>(`select id from ops.fx_rate where status = 'active'`)).rows.map((x) => x.id),
      audit: (await db4.query(`select 1 from audit.entry where action = 'fx_rate.activate' and payload->>'rateId' = $1`, [id])).rows.length,
    };
  };
  async function failing(event: 'insert' | 'update', table: string, work: () => Promise<void>): Promise<void> {
    await db4.query(`create or replace function public.t1894_fail() returns trigger language plpgsql as $$ begin raise exception 't1894 injected'; end $$`);
    await db4.query(`create trigger t1894_fail before ${event} on ${table} for each row execute function public.t1894_fail()`);
    try {
      await work();
    } finally {
      await db4.query(`drop trigger t1894_fail on ${table}`);
    }
  }
  let port = '';

  beforeAll(async () => {
    db4 = await createTestDatabase();
    a = approvalsAsGiven(createApp({ db: db4, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T0 }));
    r = a.services.rates;
    port = (await r.publishFromPort('USD/ILS', 3_710_000n, T0))!.id;
  }, 60_000);
  afterAll(async () => db4.close());

  it.each([['insert', 'audit.entry'], ['update', 'ops.fx_rate']] as const)('a failing %s on %s leaves the proposal open and the old rate in force; the same approver then activates it once', async (event, table) => {
    const rate = await propose();
    const before = await state(rate.id);
    const by = finance();
    await failing(event, table, async () => expect(r.approve(rate.id, by, T0)).rejects.toThrow('t1894 injected'));
    expect(await state(rate.id)).toEqual(before);
    expect(before).toMatchObject({ rate: 'proposed', request: 'awaiting_second_approval', decisions: 1, audit: 0 });
    await r.approve(rate.id, by, T0);
    expect(await state(rate.id)).toEqual({ rate: 'active', request: 'approved', decisions: 2, active: [rate.id], audit: 1 });
    await expect(r.approve(rate.id, by, T0)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await state(rate.id)).toMatchObject({ decisions: 2, audit: 1 });
  });

  it('a failed rejection leaves the proposal open; the same person then rejects it', async () => {
    const rate = await propose();
    const before = await state(rate.id);
    const by = finance();
    await failing('update', 'ops.fx_rate', async () => expect(r.reject(rate.id, by, 'No', T0)).rejects.toThrow('t1894 injected'));
    expect(await state(rate.id)).toEqual(before);
    await r.reject(rate.id, by, 'No', T0);
    expect(await state(rate.id)).toMatchObject({ rate: 'rejected', request: 'rejected', decisions: 2, audit: 0 });
    expect(before.active).not.toContain(port);
  });

  it.each(['approve', 'reject'] as const)('%s of a request past its time is refused and it reads as expired', async (what) => {
    const rate = await propose();
    const later = new Date(T0.getTime() + 8 * 86_400_000);
    await expect(what === 'approve' ? r.approve(rate.id, finance(), later) : r.reject(rate.id, finance(), 'No', later)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await state(rate.id)).toMatchObject({ rate: 'proposed', request: 'expired', decisions: 1, audit: 0 });
  });

  it.each(['approve', 'reject'] as const)('%s of a rate that stopped being the one proposed leaves the request open', async (what) => {
    const rate = await propose();
    const find = a.services.approvals.find.bind(a.services.approvals);
    const spy = vi.spyOn(a.services.approvals, 'find').mockImplementationOnce(async (kind, subject) => {
      await db4.query(`update ops.fx_rate set status = 'superseded' where id = $1`, [rate.id]);
      return find(kind, subject);
    });
    const active = (await state(rate.id)).active;
    await expect(what === 'approve' ? r.approve(rate.id, finance(), T0) : r.reject(rate.id, finance(), 'No', T0)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    spy.mockRestore();
    expect(await state(rate.id)).toEqual({ rate: 'superseded', request: 'awaiting_second_approval', decisions: 1, active, audit: 0 });
  });

  it('a first approval of a request that holds no decision does not complete it, and activates nothing', async () => {
    const skip = vi.spyOn(a.services.approvals, 'decide').mockImplementationOnce(async (id, _by, _decision, _now, opts) => (await a.services.approvals.get(id, opts.tx))!);
    const rate = await propose();
    skip.mockRestore();
    const before = await state(rate.id);
    expect(before).toMatchObject({ decisions: 0 });
    expect(await r.approve(rate.id, finance(), T0)).toMatchObject({ rate: { status: 'proposed' }, approval: { status: 'awaiting_second_approval' } });
    expect(await state(rate.id)).toEqual({ ...before, request: 'awaiting_second_approval', decisions: 1 });
  });
});

describe('a proposal is written whole (T-1990)', () => {
  async function failing(event: 'insert' | 'update', table: string, work: () => Promise<void>): Promise<void> {
    await db.query(`create or replace function public.t1940_fail() returns trigger language plpgsql as $$ begin raise exception 't1940 injected'; end $$`);
    await db.query(`create trigger t1940_fail before ${event} on ${table} for each row execute function public.t1940_fail()`);
    try {
      await work();
    } finally {
      await db.query(`drop trigger t1940_fail on ${table}`);
    }
  }

  it.each([['insert', 'ops.fx_rate'], ['insert', 'ops.approval_request'], ['update', 'ops.fx_rate'], ['insert', 'ops.approval_decision']] as const)('a failing %s on %s leaves nothing of the proposal, and the same call then succeeds', async (event, table) => {
    const by = { partyId: uuidv7(NOW), role: 'finance', subject: 'auth0|t1940' };
    const propose = () => rates.propose('USD/ILS', 3_750_000n, by, 'T-1990 fixing', NOW);
    const left = async () => (await db.query<{ rates: number; requests: number; decisions: number }>(`select (select count(*)::int from ops.fx_rate) as rates, (select count(*)::int from ops.approval_request) as requests, (select count(*)::int from ops.approval_decision) as decisions`)).rows[0]!;
    const before = await left();
    await failing(event, table, async () => expect(propose()).rejects.toThrow('t1940 injected'));
    expect(await left()).toEqual(before);
    const { rate, approval } = await propose();
    expect(approval).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });
    expect(await rates.get(rate.id)).toEqual(rate);
    expect(rate).toMatchObject({ status: 'proposed', approvalId: approval.id });
    expect(await left()).toEqual({ rates: before.rates + 1, requests: before.requests + 1, decisions: before.decisions + 1 });
  });
});

describe('TST-ADM-003, TST-FX-003: every open proposal is listed, and its proposer can withdraw it (T-2178)', () => {
  const T0 = at(40 * 86_400_000);
  const later = (ms: number) => new Date(T0.getTime() + ms);
  const WEEK = 7 * 86_400_000;
  let port = 3_700_000n;

  const signIn = async (when: Date) => {
    now = when;
    finA = await staffToken('auth0|finance-a', ['finance']);
    finB = await staffToken('auth0|finance-b', ['finance']);
  };
  const propose = async (reason: string) => {
    const r = await call('POST', '/v1/admin/fx/rates', finA, { mid: formatRate(port), reason });
    expect(r.status).toBe(201);
    return (r.body as { id: string }).id;
  };
  const listed = async () => ((await call('GET', '/v1/admin/fx/rates', finA)).body as { items: { id: string; version: number; status: string }[] }).items;
  const withdraw = (id: string, token: string, reason = 'Typed wrong') => call('POST', `/v1/admin/fx/rates/${id}/reject`, token, { reason });
  const approve = (id: string, token: string) => call('POST', `/v1/admin/fx/rates/${id}/approve`, token);
  const state = async (id: string) => {
    const rate = (await rates.get(id))!;
    const req = (await app.services.approvals.get(rate.approvalId!))!;
    return {
      rate: rate.status,
      request: req.status,
      decisions: (await db.query<{ decision: string }>('select decision from ops.approval_decision where request_id = $1 order by decision', [req.id])).rows.map((d) => d.decision),
      withdrawals: (await db.query(`select 1 from audit.entry where action = 'fx_rate.withdraw' and payload->>'rateId' = $1`, [id])).rows.length,
    };
  };

  beforeAll(async () => {
    const active = await rates.publishFromPort('USD/ILS', port, T0);
    port = active!.midScaled;
  });

  it('an open proposal stays on the list behind any number of newer versions; an expired or a decided one is not among the open', async () => {
    await signIn(later(-WEEK - 60_000));
    const expired = await propose('Left to run out');
    await signIn(T0);
    const open = await propose('Still waiting');
    const decided = await propose('Decided, still inside its time');
    expect((await withdraw(decided, finB)).status).toBe(200);
    for (let i = 1; i <= 60; i++) await rates.publishFromPort('USD/ILS', port, later(i * 1000));
    await signIn(later(120_000));
    const items = await listed();
    expect(items[0]).toMatchObject({ id: open, status: 'proposed' });
    expect(items).toHaveLength(51);
    expect(items.map((x) => x.id)).not.toContain(expired);
    expect(items.map((x) => x.id)).not.toContain(decided);
    const newest = items.slice(1).map((x) => x.version);
    expect(newest).toEqual(Array.from({ length: 50 }, (_, i) => newest[0]! - i));
    expect(newest[0]).toBe((await rates.history('USD/ILS', 1))[0]!.version);

    // Every open one comes first, newest first, and one that is also among the newest 50 is listed once.
    const second = await propose('A second one');
    const both = await listed();
    expect(both.slice(0, 2).map((x) => x.id)).toEqual([second, open]);
    expect(both.filter((x) => x.id === second)).toHaveLength(1);
    expect(both).toHaveLength(51);

    // A request is open until its time, and not at it.
    const expiresAt = Date.parse((await app.services.approvals.get((await rates.get(open))!.approvalId!))!.expiresAt);
    expect((await rates.listing('USD/ILS', new Date(expiresAt - 1))).map((x) => x.id)).toContain(open);
    expect((await rates.listing('USD/ILS', new Date(expiresAt))).map((x) => x.id)).not.toContain(open);
  });

  it('the proposer withdraws it with the reject operation: it ends rejected, no second person is asked, the audit entry says so, and a repeat changes nothing', async () => {
    await signIn(later(3_600_000));
    const id = await propose('To be withdrawn');
    const current = (await rates.current('USD/ILS', now))?.version;
    const r = await withdraw(id, finA);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id, status: 'rejected', approval: { status: 'rejected', approvals: 1 } });
    expect(await state(id)).toEqual({ rate: 'rejected', request: 'rejected', decisions: ['approve'], withdrawals: 1 });
    const staffId = staffOf(db, 'auth0|finance-a').staffId;
    const audit = await db.query(`select actor_id, actor_role, subject, reason, payload from audit.entry where action = 'fx_rate.withdraw' and payload->>'rateId' = $1`, [id]);
    expect(audit.rows).toEqual([{ actor_id: staffId, actor_role: 'finance', subject: 'USD/ILS', reason: 'Typed wrong', payload: { approvalId: (await rates.get(id))!.approvalId, rateId: id, withdrawnBy: 'proposer' } }]);
    expect((await rates.current('USD/ILS', now))?.version).toBe(current);
    expect((await listed()).find((x) => x.id === id)).toMatchObject({ status: 'rejected' });
    expect((await withdraw(id, finA)).body).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' });
    expect((await approve(id, finB)).body).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' });
    expect(await state(id)).toEqual({ rate: 'rejected', request: 'rejected', decisions: ['approve'], withdrawals: 1 });
  });

  it('a reject by another person is a rejection: it writes their decision and no withdrawal', async () => {
    await signIn(later(3_700_000));
    const id = await propose('To be refused');
    expect((await withdraw(id, finB, 'Not the fixing')).body).toMatchObject({ id, status: 'rejected', approval: { status: 'rejected' } });
    expect(await state(id)).toEqual({ rate: 'rejected', request: 'rejected', decisions: ['approve', 'reject'], withdrawals: 0 });
  });

  it('a withdrawal needs the finance role, as a proposal does', async () => {
    await signIn(later(3_800_000));
    const id = await propose('Role');
    const by = { partyId: staffOf(db, 'auth0|finance-a').staffId, role: 'admin' };
    await expect(rates.reject(id, by, 'No', now)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await state(id)).toEqual({ rate: 'proposed', request: 'awaiting_second_approval', decisions: ['approve'], withdrawals: 0 });
  });

  it('an approved proposal cannot be withdrawn, and neither can an expired one', async () => {
    await signIn(later(3_900_000));
    const approved = await propose('Approved first');
    expect((await approve(approved, finB)).status).toBe(200);
    expect((await withdraw(approved, finA)).body).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' });
    expect(await state(approved)).toEqual({ rate: 'active', request: 'approved', decisions: ['approve', 'approve'], withdrawals: 0 });
    const old = await propose('Runs out');
    await signIn(later(3_900_000 + WEEK));
    expect((await withdraw(old, finA)).body).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' });
    expect(await state(old)).toEqual({ rate: 'proposed', request: 'expired', decisions: ['approve'], withdrawals: 0 });
  });

  it('a withdrawal and an approval at once have one result', async () => {
    await signIn(later(2 * WEEK));
    const id = await propose('Both at once');
    const out = await Promise.all([withdraw(id, finA), approve(id, finB)]);
    expect(out.map((r) => r.status).sort()).toEqual([200, 409]);
    const after = await state(id);
    expect(after).toEqual(out[0]!.status === 200 ? { rate: 'rejected', request: 'rejected', decisions: ['approve'], withdrawals: 1 } : { rate: 'active', request: 'approved', decisions: ['approve', 'approve'], withdrawals: 0 });
  });
});

describe('one person approves their own proposal outside production (T-2322)', () => {
  it('refused where two people are needed; in staging it activates the rate, and the audit says so', async () => {
    const { id } = (await call('POST', '/v1/admin/fx/rates', finA, { mid: '3.7100', reason: 'T-2322' })).body as { id: string };
    const own = await approveOwn(app, db, () => call('POST', `/v1/admin/fx/rates/${id}/approve`, finA));
    expect(own).toMatchObject({ alone: [409, 409, 409], done: { status: 200, body: { status: 'active' } }, audited: ['fx_rate.activate'] });
  });
});
