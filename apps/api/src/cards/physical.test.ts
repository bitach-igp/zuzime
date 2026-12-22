// Physical cards (T-0407, REQ-CRD-009) end to end. TST-CRD-009: the order needs a US or IL address,
// T2 and the flag; a shipped card carries tracking; activation with the last four digits under a fresh
// step-up makes it active and records the PIN as set, never the PIN. Also the card list and the
// details token under step-up (REQ-CRD-002).
import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { CardIssuingSimulator, SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { parseShipTo, PhysicalCardService } from './physical.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-01T09:00:00Z');
let member = '';
let access = '';
let stepUpToken = '';
let virtualCardId = '';

const IL = { name: 'Noa Example', line1: 'Herzl 12', city: 'Jerusalem', postalCode: '9100000', country: 'IL' };
const US = { name: 'Dana Example', line1: '1 Main St', city: 'Brooklyn', region: 'NY', postalCode: '11201', country: 'US' };
const call = (method: string, url: string, body?: unknown, h: Record<string, string> = {}) => dispatch(app, { method, url, headers: { authorization: `Bearer ${access}`, ...h }, rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
const order = (shipTo: unknown, key = 'physical-order-1') => call('POST', '/v1/cards/physical', { shipTo }, { 'idempotency-key': key });
type CardBody = { id: string; type: string; status: string; last4: string; shipping?: { trackingUrl?: string; activatedAt?: string; pinSet: boolean } };

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'card.virtual': true, 'card.physical': true }) });
  const s = app.services;
  const started = await s.otp.start({ phone: '+972501234567', locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
  access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  member = principal.partyId;
  const su = await s.stepUp.start(principal);
  stepUpToken = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
}, 60_000);
afterAll(async () => db.close());

describe('ordering (TST-CRD-009)', () => {
  it('refuses before T2, then issues an inactive physical card with tracking; the same key returns it and a second card is refused', async () => {
    await expect(order(IL)).resolves.toMatchObject({ status: 403 });
    const kyc = await app.services.kyc.start(member, 'T2', 'kyc-noa', NOW);
    await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: 'evt-kyc', sessionId: kyc.sessionId, status: 'approved' }), now: NOW });
    virtualCardId = (await app.services.cards.forParty(member))[0]!.id;

    // The virtual card's issue provisioned the holds accounts; remove them so the physical path has to do it itself (T-0413).
    await db.query(`delete from ledger.account where owner_party_id = $1 and type = 'pending'`, [member]);
    const r = await order(IL);
    expect(r.status).toBe(201);
    expect((await db.query<{ currency: string }>(`select currency::text from ledger.account where owner_party_id = $1 and type = 'pending' order by currency`, [member])).rows.map((x) => x.currency)).toEqual(['ILS', 'USD']);
    const card = r.body as CardBody;
    expect(card).toMatchObject({ type: 'physical', status: 'inactive', shipping: { pinSet: false } });
    expect(card.shipping?.trackingUrl).toMatch(/^https:\/\/track\.sim\.zuz\.example\//);
    expect(card.shipping?.activatedAt).toBeUndefined();
    expect(Object.keys(card).sort()).toEqual(['controls', 'id', 'last4', 'lockedByFunder', 'shipping', 'status', 'tokens', 'type']);
    expect((await order(IL)).body).toMatchObject({ id: card.id });
    expect((await order(US, 'physical-order-2')).status).toBe(409);
    // The address is forwarded, never stored.
    const dump = JSON.stringify((await db.query(`select * from cards.card`)).rows);
    expect(dump).not.toContain('Herzl');
    expect(dump).not.toContain('9100000');
    // One cardholder at the processor for both cards.
    expect(new Set((await db.query<{ cardholder_id: string }>(`select cardholder_id from cards.card where party_id = $1`, [member])).rows.map((x) => x.cardholder_id)).size).toBe(1);
  });

  it('validates the address: US or IL, required lines, a region for the US', () => {
    expect(() => parseShipTo({ ...IL, country: 'FR' })).toThrow(/country must be US or IL/);
    expect(() => parseShipTo({ ...IL, line1: '' })).toThrow(/line1 is required/);
    expect(() => parseShipTo({ ...US, region: undefined })).toThrow(/region is required/);
    expect(() => parseShipTo({ ...IL, postalCode: 'x'.repeat(17) })).toThrow(/postalCode must be text/);
    expect(parseShipTo({ ...IL, line2: ' Apt 4 ' })).toEqual({ ...IL, line2: 'Apt 4' });
    expect(parseShipTo(US)).toEqual(US);
  });

  it('the flag gates ordering', async () => {
    const off = new PhysicalCardService(db, host.registry.resolve('card-issuing', 'IL'), app.services.kyc, app.services.cards, new StaticFlags());
    await expect(off.order(uuidv7(NOW), parseShipTo(IL), 'physical-order-off', NOW)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
  });
});

describe('activation and PIN (TST-CRD-009)', () => {
  it('needs a fresh step-up and the right last four digits; then the card is active and the PIN recorded as set, never the PIN', async () => {
    const card = ((await call('GET', '/v1/cards')).body as { items: CardBody[] }).items.find((c) => c.type === 'physical')!;
    const url = `/v1/cards/${card.id}/activate`;
    expect((await call('POST', url, { last4: card.last4 }, { 'idempotency-key': 'activate-1' })).status).toBe(401);
    expect((await call('POST', url, { last4: card.last4 }, { 'x-step-up': stepUpToken })).status).toBe(422);
    expect((await call('POST', url, { last4: '12' }, { 'idempotency-key': 'activate-2', 'x-step-up': stepUpToken })).status).toBe(422);
    const wrong = await call('POST', url, { last4: card.last4 === '0001' ? '0002' : '0001' }, { 'idempotency-key': 'activate-3', 'x-step-up': stepUpToken });
    expect(wrong.status).toBe(422);
    expect((await call('GET', `/v1/cards/${card.id}`)).body).toMatchObject({ status: 'inactive' });
    const right = await call('POST', url, { last4: card.last4 }, { 'idempotency-key': 'activate-4', 'x-step-up': stepUpToken });
    expect(right.status).toBe(200);
    expect(right.body).toMatchObject({ status: 'active', shipping: { pinSet: true, activatedAt: NOW.toISOString() } });
    const view = (await call('GET', `/v1/cards/${card.id}`)).body as CardBody;
    expect(view).toMatchObject({ status: 'active', shipping: { pinSet: true, activatedAt: NOW.toISOString() } });
    expect(JSON.stringify(view)).not.toMatch(/"pin"|pinCode|\d{13,19}/);
    // Activating again is a no-op; a virtual card cannot be activated.
    expect((await call('POST', url, { last4: '0000' }, { 'idempotency-key': 'activate-5', 'x-step-up': stepUpToken })).status).toBe(200);
    expect((await call('POST', `/v1/cards/${virtualCardId}/activate`, { last4: '0000' }, { 'idempotency-key': 'activate-6', 'x-step-up': stepUpToken })).status).toBe(422);
  });

  it('the list shows both cards with shipping on the physical one only; the details token needs a step-up', async () => {
    const items = ((await call('GET', '/v1/cards')).body as { items: CardBody[] }).items;
    // Both were issued at the frozen clock's instant, so the order between them is not meaningful here.
    expect(items.map((c) => [c.type, c.status, Boolean(c.shipping)]).sort()).toEqual([['physical', 'active', true], ['virtual', 'active', false]]);
    expect((await call('POST', `/v1/cards/${virtualCardId}/details-token`)).status).toBe(401);
    const t = await call('POST', `/v1/cards/${virtualCardId}/details-token`, undefined, { 'x-step-up': stepUpToken });
    expect(t.status).toBe(200);
    expect(t.body).toMatchObject({ token: expect.stringMatching(/^sdt_/), expiresAt: expect.any(String) });
    expect((await call('POST', `/v1/cards/${uuidv7(NOW)}/details-token`, undefined, { 'x-step-up': stepUpToken })).status).toBe(404);
  });
});

describe('lost or stolen (REQ-CRD-004/009)', () => {
  it('freezing needs no step-up; unfreezing does; closing deletes the tokens and frees a replacement order', async () => {
    const physical = ((await call('GET', '/v1/cards')).body as { items: CardBody[] }).items.find((c) => c.type === 'physical')!;
    await db.query(`insert into cards.card_token (token_id, card_id, wallet, device_id, status) values ('dpan_p1', $1, 'apple', 'iphone-1', 'active')`, [physical.id]);
    const url = `/v1/cards/${physical.id}/status`;
    const frozen = await call('POST', url, { status: 'frozen' }, { 'idempotency-key': 'status-1' });
    expect(frozen.status).toBe(200);
    expect(frozen.body).toMatchObject({ status: 'frozen', shipping: { pinSet: true }, tokens: [{ deviceId: 'iphone-1', status: 'suspended' }] });
    expect((await call('POST', url, { status: 'active' }, { 'idempotency-key': 'status-2' })).status).toBe(401);
    expect((await call('POST', url, { status: 'active' }, { 'idempotency-key': 'status-2', 'x-step-up': stepUpToken })).body).toMatchObject({ status: 'active', tokens: [{ status: 'active' }] });
    expect((await call('POST', url, { status: 'lost' }, { 'idempotency-key': 'status-3', 'x-step-up': stepUpToken })).status).toBe(422);
    expect((await call('POST', url, { status: 'closed', reason: 'stolen' }, { 'idempotency-key': 'status-4' })).status).toBe(401);
    const closed = await call('POST', url, { status: 'closed', reason: 'stolen' }, { 'idempotency-key': 'status-4', 'x-step-up': stepUpToken });
    expect(closed.status).toBe(200);
    expect(closed.body).toMatchObject({ status: 'closed', tokens: [{ deviceId: 'iphone-1', status: 'deleted' }] });
    expect((await db.query<{ last_event_id: string }>(`select last_event_id from cards.card_token where token_id = 'dpan_p1'`)).rows[0]).toEqual({ last_event_id: 'card.closed:stolen' });
    // Closed is final and idempotent; the member can now order the replacement.
    expect((await call('POST', url, { status: 'closed' }, { 'idempotency-key': 'status-5', 'x-step-up': stepUpToken })).body).toMatchObject({ status: 'closed' });
    expect((await call('POST', url, { status: 'active' }, { 'idempotency-key': 'status-6', 'x-step-up': stepUpToken })).status).toBe(422);
    const replacement = await order(US, 'physical-order-3');
    expect(replacement.status).toBe(201);
    expect((replacement.body as CardBody).id).not.toBe(physical.id);
    expect((await call('GET', '/v1/cards')).body).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: physical.id, status: 'closed' }), expect.objectContaining({ id: (replacement.body as CardBody).id, status: 'inactive' })]) });
  });
});

describe('ship-to countries come from the issuer (TST-CRD-010, REQ-CRD-010)', () => {
  // Its own database, host, app and member, so nothing here depends on the other describes' cards.
  let db2: TestDatabase;
  let app2: App;
  let access2 = '';
  let member2 = '';
  const usOnly = new CardIssuingSimulator(undefined, { shipToCountries: ['US'] });
  const call2 = (method: string, url: string, body?: unknown, h: Record<string, string> = {}) => dispatch(app2, { method, url, headers: { authorization: `Bearer ${access2}`, ...h }, rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
  const physicalRows = async () => (await db2.query<{ n: string }>(`select count(*)::text as n from cards.card where party_id = $1 and type = 'physical'`, [member2])).rows[0]!.n;

  beforeAll(async () => {
    db2 = await createTestDatabase();
    const host2 = new SimulatorHost();
    host2.registry.register('card-issuing', 'us-only', () => usOnly);
    host2.registry.bind({ capability: 'card-issuing', market: 'IL', provider: 'us-only', mode: 'sim' });
    app2 = createApp({ db: db2, registry: host2.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'card.virtual': true, 'card.physical': true }) });
    const s = app2.services;
    const started = await s.otp.start({ phone: '+972507654321', locale: 'en' });
    const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-2', deviceName: 'Dana' });
    const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-2', deviceName: 'Dana', response: await device.register(r1.options!) });
    access2 = r2.tokens!.accessToken;
    member2 = (await s.tokens.verifyAccess(access2)).partyId;
    const kyc = await s.kyc.start(member2, 'T2', 'kyc-dana', NOW);
    const hook = await dispatch(app2, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: 'evt-kyc-2', sessionId: kyc.sessionId, status: 'approved' }), now: NOW });
    expect(hook.status).toBeLessThan(300);
  }, 60_000);

  afterAll(async () => db2.close());

  it('POST /v1/cards/physical to IL is a 422 problem with countries [US] before the issuer is called or any card is written; a US address is placed once', async () => {
    const issueCard = vi.spyOn(usOnly, 'issueCard');
    const cardholders = vi.spyOn(usOnly, 'createCardholder');
    const post = (shipTo: unknown, key: string) => call2('POST', '/v1/cards/physical', { shipTo }, { 'idempotency-key': key });

    const refused = await post(IL, 'ship-to-il-1');
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ code: 'VALIDATION_FAILED', countries: ['US'], detail: expect.stringMatching(/country must be US$/) });
    expect(JSON.stringify(refused.body)).not.toMatch(/crowded|simulator|processor/i);
    expect(issueCard).not.toHaveBeenCalled();
    expect(cardholders).not.toHaveBeenCalled();
    expect(await physicalRows()).toBe('0');

    const placed = await post(US, 'ship-to-us-1');
    expect(placed.status).toBe(201);
    expect(placed.body).toMatchObject({ type: 'physical', status: 'inactive' });
    expect((await post(US, 'ship-to-us-1')).body).toMatchObject({ id: (placed.body as CardBody).id });
    expect(issueCard).toHaveBeenCalledTimes(1);
    expect(await physicalRows()).toBe('1');
    expect(JSON.stringify((await db2.query(`select * from cards.card where party_id = $1`, [member2])).rows)).not.toContain('Brooklyn');
  });
});

describe('the address reaches the issuer (T-1779)', () => {
  // Its own database, host, app and member. The values are unlike anything else in the database, so a search for them is exact.
  const WITH_ALL = { name: 'Zelphine Quorrow', line1: '48 Vantablack Terrace', line2: 'Flat Kumquat', city: 'Ostrelby', region: 'Wexmoor', postalCode: 'QX-77321', country: 'US' };
  const WITHOUT = { name: 'Zelphine Quorrow', line1: '48 Vantablack Terrace', city: 'Ostrelby', postalCode: 'QX-77321', country: 'IL' };
  const PRIVATE = ['Zelphine', 'Quorrow', 'Vantablack', 'Kumquat', 'Ostrelby', 'Wexmoor', 'QX-77321'];
  let db3: TestDatabase;
  let app3: App;
  let sim: CardIssuingSimulator;
  let access3 = '';
  const lines: string[] = [];
  const post = (shipTo: unknown, key: string) => dispatch(app3, { method: 'POST', url: '/v1/cards/physical', headers: { authorization: `Bearer ${access3}`, 'idempotency-key': key }, rawBody: JSON.stringify({ shipTo }), now: NOW });
  /** How many rows of any table hold `needle` in any column. */
  const rowsHolding = async (needle: string): Promise<number> => {
    const tables = await db3.query<{ name: string }>(`select format('%I.%I', table_schema, table_name) as name from information_schema.tables where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`);
    let n = 0;
    for (const { name } of tables.rows) n += Number((await db3.query<{ n: string }>(`select count(*)::text as n from ${name} t where strpos(t::text, $1) > 0`, [needle])).rows[0]!.n);
    return n;
  };
  const expectNowhere = async () => {
    for (const needle of PRIVATE) {
      expect(await rowsHolding(needle), needle).toBe(0);
      expect(lines.join('\n')).not.toContain(needle);
    }
  };

  beforeAll(async () => {
    for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map((x) => (typeof x === 'string' ? x : inspect(x))).join(' ')));
    for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, 'write').mockImplementation((c: unknown) => (lines.push(String(c)), true));
    db3 = await createTestDatabase();
    const host3 = new SimulatorHost();
    sim = host3.simulators['card-issuing'];
    app3 = createApp({ db: db3, registry: host3.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'card.virtual': true, 'card.physical': true }) });
    const s = app3.services;
    const started = await s.otp.start({ phone: '+972501112233', locale: 'en' });
    const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-3', deviceName: 'Phone' });
    const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-3', deviceName: 'Phone', response: await device.register(r1.options!) });
    access3 = r2.tokens!.accessToken;
    const member3 = (await s.tokens.verifyAccess(access3)).partyId;
    const kyc = await s.kyc.start(member3, 'T2', 'kyc-three', NOW);
    await dispatch(app3, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: 'evt-kyc-3', sessionId: kyc.sessionId, status: 'approved' }), now: NOW });
  }, 60_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await db3.close();
  });

  it('gives the issuer exactly the posted values, line2 and region included, and keeps none of them', async () => {
    const placed = await post(WITH_ALL, 'address-us-1');
    expect(placed.status).toBe(201);
    expect(sim.lastShipTo()).toStrictEqual(WITH_ALL);
    // The search does find what is stored.
    expect(await rowsHolding((placed.body as CardBody).last4)).toBeGreaterThan(0);
    for (const needle of PRIVATE) expect(JSON.stringify(placed.body)).not.toContain(needle);
    await expectNowhere();
  });

  it('leaves line2 and region out when the member gave none', async () => {
    await db3.query(`update cards.card set status = 'closed' where type = 'physical'`);
    expect((await post(WITHOUT, 'address-il-1')).status).toBe(201);
    expect(sim.lastShipTo()).toStrictEqual(WITHOUT);
    await expectNowhere();
  });

  it('keeps none of the address of a refused order, in storage, logs or the answer', async () => {
    const open = await post(WITH_ALL, 'address-us-2');
    const invalid = await post({ ...WITH_ALL, postalCode: `${WITH_ALL.postalCode}-${'9'.repeat(16)}` }, 'address-us-3');
    expect([open.status, invalid.status]).toEqual([409, 422]);
    for (const needle of PRIVATE) expect(JSON.stringify([open.body, invalid.body])).not.toContain(needle);
    await expectNowhere();
  });
});
