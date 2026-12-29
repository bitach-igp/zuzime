// Physical cards (T-0407, REQ-CRD-009) end to end. TST-CRD-009: the order needs a US or IL address,
// T2 and the flag; a shipped card carries tracking; activation with the last four digits under a fresh
// step-up makes it active and records the PIN as set, never the PIN. Also the card list and the
// details token under step-up (REQ-CRD-002).
import { inspect } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, uuidv7 } from '@zuz/domain';
import { CardIssuingError, CardIssuingSimulator, SIM_OTP_CODE, SimPasskeyDevice, type Card } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import type { Database } from '../db.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { parseShipTo, PhysicalCardService } from './physical.ts';
import { CardService, controlsFromWire, controlsToWire, DEFAULT_VIRTUAL_CONTROLS, type WireControls } from './service.ts';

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
type CardBody = { id: string; type: string; status: string; last4?: string; shipping?: { trackingUrl?: string; activatedAt?: string; pinSet: boolean } };
/** The digits printed on the card in the member's hand: what our row holds, whatever the API answers. */
const printed = async (id: string): Promise<string> => (await db.query<{ last4: string }>(`select last4 from cards.card where id = $1`, [id])).rows[0]!.last4;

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
    expect(Object.keys(card).sort()).toEqual(['controls', 'id', 'lockedByFunder', 'shipping', 'status', 'tokens', 'type']);
    const repeat = (await order(IL)).body as CardBody;
    expect(repeat).toMatchObject({ id: card.id });
    expect(repeat).not.toHaveProperty('last4');
    expect((await order(US, 'physical-order-2')).status).toBe(409);
    // The order has landed: the same key answers it even when the processor cannot say where the shipment is (T-1976).
    const down = vi.spyOn(CardIssuingSimulator.prototype, 'getCard').mockRejectedValue(new CardIssuingError('PROVIDER_UNAVAILABLE', 'down'));
    const again = await order(IL);
    down.mockRestore();
    expect(again).toMatchObject({ status: 201, body: { id: card.id, type: 'physical' } });
    expect(again.body).not.toHaveProperty('shipping');
    expect(again.body).not.toHaveProperty('last4');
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
    await expect(off.order(uuidv7(NOW), parseShipTo(IL), 'physical-order-off', NOW, {})).rejects.toMatchObject({ code: 'FEATURE_OFF' });
  });
});

describe('activation and PIN (TST-CRD-009)', () => {
  it('needs a fresh step-up and the right last four digits; then the card is active and the PIN recorded as set, never the PIN', async () => {
    const card = ((await call('GET', '/v1/cards')).body as { items: CardBody[] }).items.find((c) => c.type === 'physical')!;
    const digits = await printed(card.id);
    const wrongDigits = digits === '7391' ? '7392' : '7391';
    // Neither the list nor the card's own read holds them while it is inactive; the virtual card has its digits.
    expect(card).not.toHaveProperty('last4');
    expect((await call('GET', `/v1/cards/${card.id}`)).body).not.toHaveProperty('last4');
    expect((await call('GET', `/v1/cards/${virtualCardId}`)).body).toMatchObject({ last4: await printed(virtualCardId) });
    const url = `/v1/cards/${card.id}/activate`;
    const lines: string[] = [];
    for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map((x) => (typeof x === 'string' ? x : inspect(x))).join(' ')));
    expect((await call('POST', url, { last4: digits }, { 'idempotency-key': 'activate-1' })).status).toBe(401);
    expect((await call('POST', url, { last4: digits }, { 'x-step-up': stepUpToken })).status).toBe(422);
    expect((await call('POST', url, { last4: '12' }, { 'idempotency-key': 'activate-2', 'x-step-up': stepUpToken })).status).toBe(422);
    const wrong = await call('POST', url, { last4: wrongDigits }, { 'idempotency-key': 'activate-3', 'x-step-up': stepUpToken });
    vi.restoreAllMocks();
    expect(wrong).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', detail: 'The card processor refused this request' } });
    // Ids are random and may hold any four digits: they are set aside before the search.
    const said = JSON.stringify(wrong.body).replaceAll(card.id, '');
    expect(said).not.toContain(digits);
    expect(said).not.toContain(wrongDigits);
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([{ level: 'warn', event: 'card_issuer_refused', code: 'VALIDATION_FAILED' }]);
    const still = (await call('GET', `/v1/cards/${card.id}`)).body;
    expect(still).toMatchObject({ status: 'inactive' });
    expect(still).not.toHaveProperty('last4');
    const right = await call('POST', url, { last4: digits }, { 'idempotency-key': 'activate-4', 'x-step-up': stepUpToken });
    expect(right.status).toBe(200);
    expect(right.body).toMatchObject({ status: 'active', last4: digits, shipping: { pinSet: true, activatedAt: NOW.toISOString() } });
    // The same key again answers the active card with its digits.
    expect(await call('POST', url, { last4: digits }, { 'idempotency-key': 'activate-4', 'x-step-up': stepUpToken })).toMatchObject({ status: 200, body: { status: 'active', last4: digits } });
    const view = (await call('GET', `/v1/cards/${card.id}`)).body as CardBody;
    expect(view).toMatchObject({ status: 'active', last4: digits, shipping: { pinSet: true, activatedAt: NOW.toISOString() } });
    expect(((await call('GET', '/v1/cards')).body as { items: CardBody[] }).items.find((c) => c.id === card.id)).toMatchObject({ last4: digits });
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

describe('an activation answered late (TST-CRD-009)', () => {
  let cards = 0;
  const status = (id: string, body: unknown, key: string) => call('POST', `/v1/cards/${id}/status`, body, { 'idempotency-key': key, 'x-step-up': stepUpToken });
  const activate = (c: CardBody, key: string) => call('POST', `/v1/cards/${c.id}/activate`, { last4: c.last4 }, { 'idempotency-key': key, 'x-step-up': stepUpToken });
  const stored = async (id: string) => (await db.query<{ status: string }>(`select status from cards.card where id = $1`, [id])).rows[0]!.status;

  /** A new physical card on its way, the only open one. */
  const onItsWay = async (): Promise<CardBody & { last4: string }> => {
    const n = ++cards;
    await db.query(`update cards.card set status = 'closed' where party_id = $1 and type = 'physical'`, [member]);
    const ordered = await order(IL, `late-order-${n}`);
    expect(ordered).toMatchObject({ status: 201, body: { status: 'inactive' } });
    expect(ordered.body).not.toHaveProperty('last4');
    const body = ordered.body as CardBody;
    return { ...body, last4: await printed(body.id) };
  };

  /** Runs `meanwhile` inside the issuer's answer to the next activation: after the issuer has activated, before the service hears of it. */
  const inTheAnswer = (meanwhile: () => Promise<void>) => {
    const sim = host.simulators['card-issuing'];
    const real = sim.activate.bind(sim);
    vi.spyOn(sim, 'activate').mockImplementationOnce(async (...args) => {
      const answer = await real(...args);
      await meanwhile();
      return answer;
    });
  };
  afterEach(() => void vi.restoreAllMocks());

  it('a card closed as stolen meanwhile is refused and stays closed with its tokens deleted; a new one can be ordered', async () => {
    const card = await onItsWay();
    await db.query(`insert into cards.card_token (token_id, card_id, wallet, device_id, status) values ('dpan_late', $1, 'apple', 'iphone-1', 'active')`, [card.id]);
    inTheAnswer(async () => expect((await status(card.id, { status: 'closed', reason: 'stolen' }, 'late-close')).status).toBe(200));
    expect(await activate(card, 'late-activate-1')).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', detail: 'Card is closed' } });
    expect(await stored(card.id)).toBe('closed');
    expect((await db.query<{ status: string }>(`select status from cards.card_token where token_id = 'dpan_late'`)).rows).toEqual([{ status: 'deleted' }]);
    expect((await order(IL, 'late-replacement')).status).toBe(201);
  });

  it('a card activated and then frozen meanwhile is answered frozen and stays frozen', async () => {
    const card = await onItsWay();
    inTheAnswer(async () => {
      expect((await activate(card, 'late-activate-2')).body).toMatchObject({ status: 'active' });
      expect((await status(card.id, { status: 'frozen' }, 'late-freeze')).status).toBe(200);
    });
    expect(await activate(card, 'late-activate-2')).toMatchObject({ status: 200, body: { status: 'frozen' } });
    expect(await stored(card.id)).toBe('frozen');
  });

  it('a card activated meanwhile is answered active to both', async () => {
    const card = await onItsWay();
    let first: unknown;
    inTheAnswer(async () => void (first = await activate(card, 'late-activate-3')));
    const late = await activate(card, 'late-activate-3');
    for (const r of [first, late]) expect(r).toMatchObject({ status: 200, body: { status: 'active', shipping: { pinSet: true } } });
    expect(await stored(card.id)).toBe('active');
  });
});

describe('a change the issuer already holds (TST-CRD-009)', () => {
  let cards = 0;
  const sim = () => host.simulators['card-issuing'];
  const asMember = (url: string, body: unknown, key: string) => call('POST', url, body, { 'idempotency-key': key, 'x-step-up': stepUpToken });
  const activate = (c: CardBody, key: string, last4 = c.last4) => asMember(`/v1/cards/${c.id}/activate`, { last4 }, key);
  const status = (id: string, body: unknown, key: string) => asMember(`/v1/cards/${id}/status`, body, key);
  const close = (id: string, key: string) => status(id, { status: 'closed', reason: 'lost' }, key);
  const other = (last4: string | undefined) => (last4 === '0001' ? '0002' : '0001');
  const outage = () => new CardIssuingError('PROVIDER_UNAVAILABLE', 'answer lost');
  const stored = async (id: string) => (await db.query<{ status: string; updated_at: Date }>(`select status, updated_at from cards.card where id = $1`, [id])).rows[0]!;
  const tokens = async (id: string) => (await db.query<{ status: string; last_event_id: string | null }>(`select status, last_event_id from cards.card_token where card_id = $1`, [id])).rows;
  const addToken = (id: string) => db.query(`insert into cards.card_token (token_id, card_id, wallet, device_id, status) values ($1, $2, 'apple', 'iphone-1', 'active')`, [`held:${id}`, id]);

  /** A new physical card on its way, the only open one. */
  const onItsWay = async (): Promise<CardBody & { last4: string }> => {
    const n = ++cards;
    await db.query(`update cards.card set status = 'closed' where party_id = $1 and type = 'physical'`, [member]);
    const ordered = await order(IL, `held-order-${n}`);
    expect(ordered).toMatchObject({ status: 201, body: { status: 'inactive' } });
    expect(ordered.body).not.toHaveProperty('last4');
    const body = ordered.body as CardBody;
    return { ...body, last4: await printed(body.id) };
  };

  /** The issuer makes the next change of this kind, and its answer is lost. */
  const losingAnswer = (method: 'setStatus' | 'activate') => {
    const s = sim();
    const real = (s[method] as (...a: unknown[]) => Promise<Card>).bind(s);
    vi.spyOn(s, method).mockImplementationOnce((async (...args: unknown[]) => {
      await real(...args);
      throw outage();
    }) as never);
  };

  /** Runs `meanwhile` inside the issuer's answer to the next read of a card. */
  const inTheRead = (meanwhile: () => Promise<void>) => {
    const s = sim();
    const real = s.getCard.bind(s);
    vi.spyOn(s, 'getCard').mockImplementationOnce(async (id) => {
      const answer = await real(id);
      await meanwhile();
      return answer;
    });
  };
  afterEach(() => void vi.restoreAllMocks());

  it('a close whose answer was lost is finished under a new key: closed here, tokens deleted, a replacement can be ordered', async () => {
    const card = await onItsWay();
    await addToken(card.id);
    losingAnswer('setStatus');
    expect(await close(card.id, 'held-close-1a')).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
    expect((await stored(card.id)).status).toBe('inactive');
    expect(await tokens(card.id)).toEqual([{ status: 'active', last_event_id: null }]);
    expect(await close(card.id, 'held-close-1b')).toMatchObject({ status: 200, body: { id: card.id, status: 'closed', tokens: [{ status: 'deleted' }] } });
    expect((await stored(card.id)).status).toBe('closed');
    expect(await tokens(card.id)).toEqual([{ status: 'deleted', last_event_id: 'card.closed:lost' }]);
    expect((await order(IL, 'held-replacement-1')).status).toBe(201);
  });

  it('an activation whose answer was lost is finished under a new key: active here, the PIN recorded as set', async () => {
    const card = await onItsWay();
    losingAnswer('activate');
    expect((await activate(card, 'held-activate-2a')).status).toBe(503);
    expect((await stored(card.id)).status).toBe('inactive');
    expect(await activate(card, 'held-activate-2b')).toMatchObject({ status: 200, body: { status: 'active', shipping: { pinSet: true, activatedAt: NOW.toISOString() } } });
    expect((await stored(card.id)).status).toBe('active');
  });

  it('other last four digits than those of the card are refused and change nothing', async () => {
    const card = await onItsWay();
    losingAnswer('activate');
    expect((await activate(card, 'held-activate-3a')).status).toBe(503);
    const before = await stored(card.id);
    expect(await activate(card, 'held-activate-3b', other(card.last4))).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
    expect(await stored(card.id)).toEqual(before);
    expect((await activate(card, 'held-activate-3c')).body).toMatchObject({ status: 'active' });
  });

  it('a card closed here meanwhile stays closed', async () => {
    const card = await onItsWay();
    losingAnswer('activate');
    expect((await activate(card, 'held-activate-4a')).status).toBe(503);
    inTheRead(async () => expect((await close(card.id, 'held-close-4')).status).toBe(200));
    expect(await activate(card, 'held-activate-4b')).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', detail: 'Card is closed' } });
    expect((await stored(card.id)).status).toBe('closed');
  });

  it('a card frozen here meanwhile stays frozen', async () => {
    const card = await onItsWay();
    losingAnswer('activate');
    expect((await activate(card, 'held-activate-5a')).status).toBe(503);
    inTheRead(async () => {
      expect((await activate(card, 'held-activate-5b')).body).toMatchObject({ status: 'active' });
      expect((await status(card.id, { status: 'frozen' }, 'held-freeze-5')).status).toBe(200);
    });
    expect(await activate(card, 'held-activate-5c')).toMatchObject({ status: 200, body: { status: 'frozen' } });
    expect((await stored(card.id)).status).toBe('frozen');
  });

  it.each(['close', 'activation'])('a refused %s of a card that reads otherwise, or cannot be read, changes nothing', async (which) => {
    const card = await onItsWay();
    await addToken(card.id);
    const method = which === 'close' ? 'setStatus' : 'activate';
    const change = (key: string) => (which === 'close' ? close(card.id, key) : activate(card, key));
    const refuse = () => vi.spyOn(sim(), method).mockRejectedValueOnce(new CardIssuingError('INVALID_STATE', 'refused'));
    const unchanged = { card: await stored(card.id), tokens: await tokens(card.id) };
    const now = async () => ({ card: await stored(card.id), tokens: await tokens(card.id) });

    refuse();
    expect(await change(`held-${which}-open`)).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', detail: 'The card processor refused this request' } });
    expect(await now()).toEqual(unchanged);

    refuse();
    vi.spyOn(sim(), 'getCard').mockRejectedValueOnce(outage());
    expect(await change(`held-${which}-unread`)).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
    expect(await now()).toEqual(unchanged);

    refuse();
    vi.spyOn(sim(), 'getCard').mockRejectedValueOnce(new CardIssuingError('UNKNOWN_CARD', 'no such card'));
    expect(await change(`held-${which}-unfound`)).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
    expect(await now()).toEqual(unchanged);
  });

  it('an activation of a card the issuer reads as closed is refused and changes nothing here', async () => {
    const card = await onItsWay();
    losingAnswer('setStatus');
    expect((await close(card.id, 'held-close-6')).status).toBe(503);
    const before = await stored(card.id);
    expect(await activate(card, 'held-activate-6')).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
    expect(await stored(card.id)).toEqual(before);
  });

  it('a close repeated for a card closed here deletes the tokens not deleted yet and calls no issuer', async () => {
    await db.query(`update cards.card set status = 'closed' where id = $1`, [virtualCardId]);
    await addToken(virtualCardId);
    const calls = [vi.spyOn(sim(), 'setStatus'), vi.spyOn(sim(), 'getCard')];
    expect(await close(virtualCardId, 'held-close-7')).toMatchObject({ status: 200, body: { status: 'closed', tokens: [{ status: 'deleted' }] } });
    expect(await tokens(virtualCardId)).toEqual([{ status: 'deleted', last_event_id: 'card.closed:lost' }]);
    for (const c of calls) expect(c).not.toHaveBeenCalled();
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
    const held = (await db3.query<{ last4: string }>(`select last4 from cards.card where id = $1`, [(placed.body as CardBody).id])).rows[0]!.last4;
    expect(await rowsHolding(held)).toBeGreaterThan(0);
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

describe('one order at a time (T-1927)', () => {
  const HOME = { name: 'Ysolde Marrowick', line1: '7 Cobaltine Mews', city: 'Fennimore', postalCode: 'ZV-40817', country: 'IL' };
  const AWAY = { name: 'Ysolde Marrowick', line1: '93 Periwinkle Quay', city: 'Harrowgate', postalCode: 'ZV-55102', country: 'IL' };
  const PRIVATE = ['Ysolde', 'Marrowick', 'Cobaltine', 'Fennimore', 'ZV-40817', 'Periwinkle', 'Harrowgate', 'ZV-55102'];
  const lines: string[] = [];
  let db4: TestDatabase;
  let app4: App;
  const flags = new StaticFlags(undefined, { 'card.physical': true });

  /** The simulator with a record of what it made, one-shot faults, and, when `strict`, the refusal of a repeated key with other details. */
  class Issuer extends CardIssuingSimulator {
    fault: 'before-card' | 'after-card' | 'after-cardholder' | undefined;
    strict = false;
    readonly cards4 = new Map<string, Set<string>>();
    readonly holders = new Map<string, Set<string>>();
    private readonly details = new Map<string, string>();
    private take(at: Issuer['fault']): void {
      if (this.fault !== at) return;
      this.fault = undefined;
      throw new CardIssuingError('PROVIDER_UNAVAILABLE', 'lost');
    }
    override async createCardholder(input: { partyId: string; kycSessionId: string }, key: string): Promise<{ cardholderId: string }> {
      const made = await super.createCardholder(input, key);
      this.holders.set(input.partyId, (this.holders.get(input.partyId) ?? new Set()).add(made.cardholderId));
      this.take('after-cardholder');
      return made;
    }
    override async issueCard(input: Parameters<CardIssuingSimulator['issueCard']>[0], key: string): Promise<Card> {
      this.take('before-card');
      const details = JSON.stringify(input, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
      if (this.strict && (this.details.get(key) ?? details) !== details) throw new CardIssuingError('IDEMPOTENCY_CONFLICT', 'the key is held with other details');
      const card = await super.issueCard(input, key);
      this.details.set(key, details);
      this.cards4.set(input.cardholderId, (this.cards4.get(input.cardholderId) ?? new Set()).add(card.cardId));
      this.take('after-card');
      return card;
    }
  }

  const setup = async () => {
    const member = uuidv7(NOW);
    const kyc = await app4.services.kyc.start(member, 'T2', `kyc-${member}`, NOW);
    await dispatch(app4, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${member}`, sessionId: kyc.sessionId, status: 'approved' }), now: NOW });
    const issuer = new Issuer();
    freshSimulatorIds([issuer]);
    const over = (database: Database) => new PhysicalCardService(database, issuer, app4.services.kyc, app4.services.cards, flags);
    const service = over(db4);
    const place = (key: string, to: unknown = HOME) => service.order(member, parseShipTo(to), key, NOW, {});
    const rows = async () => (await db4.query<{ id: string; workflow_id: string; status: string }>(`select id, workflow_id, status from cards.card where party_id = $1 and type = 'physical' order by workflow_id`, [member])).rows;
    const issued = () => [...issuer.cards4.values()].reduce((n, ids) => n + ids.size, 0);
    const holders = () => issuer.holders.get(member)?.size ?? 0;
    return { member, issuer, service, over, place, rows, issued, holders };
  };

  beforeAll(async () => {
    for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map((x) => (typeof x === 'string' ? x : inspect(x))).join(' ')));
    for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, 'write').mockImplementation((c: unknown) => (lines.push(String(c)), true));
    db4 = await createTestDatabase();
    const host4 = new SimulatorHost();
    app4 = createApp({ db: db4, registry: host4.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags });
  }, 60_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await db4.close();
  });

  it.each([['two keys', 'at-once-key-b'], ['one key', 'at-once-key-a']])('two orders at once with %s give one card at the issuer and one row', async (_name, second) => {
    const m = await setup();
    const results = await Promise.allSettled([m.place('at-once-key-a'), m.place(second)]);
    const ids = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value.id] : []));
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(ids.length).toBeGreaterThan(0);
    const rows = await m.rows();
    expect(rows.map((r) => r.workflow_id)).toEqual([`card-physical:${m.member}:1`]);
    expect(new Set(ids)).toEqual(new Set([rows[0]!.id]));
    expect([m.issued(), m.holders()]).toEqual([1, 1]);
  });

  it.each([['another key', 'cut-key-b'], ['the same key', 'cut-key-a']])('a whole order with %s fitting between any two steps of an order leaves one card', async (_name, second) => {
    let cuts = 0;
    for (let k = 1; ; k++) {
      const m = await setup();
      let seen = 0;
      let inner: PromiseSettledResult<{ id: string }> | undefined;
      const cut: Database = {
        query: async (t, p) => {
          const r = await db4.query(t, p);
          if (++seen === k) [inner] = await Promise.allSettled([m.place(second)]);
          return r as never;
        },
        transaction: (fn) => db4.transaction(fn),
      };
      const [outer] = await Promise.allSettled([m.over(cut).order(m.member, parseShipTo(HOME), 'cut-key-a', NOW, {})]);
      if (!inner) break;
      cuts++;
      const rows = await m.rows();
      expect([rows.length, m.issued(), m.holders()], `step ${k}`).toEqual([1, 1, 1]);
      for (const r of [inner, outer!]) {
        if (r.status === 'fulfilled') expect(r.value.id, `step ${k}`).toBe(rows[0]!.id);
        else {
          expect(second, `step ${k}: one key is never refused`).not.toBe('cut-key-a');
          expect(r.reason, `step ${k}`).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
        }
      }
    }
    expect(cuts).toBeGreaterThan(5);
  }, 60_000);

  it('a first order in the recovery hold asks the issuer nothing and writes nothing; from its end the same key places it (T-2256, TST-CRD-009, TST-AUTH-003)', async () => {
    const m = await setup();
    const end = new Date(NOW.getTime() + 1);
    const caller = { restrictedUntil: end.toISOString() };
    const written = async () => ({
      cards: await m.rows(),
      markers: (await db4.query(`select * from ops.workflow_marker where subject_id = $1`, [m.member])).rows,
      accounts: (await db4.query(`select id from ledger.account where owner_party_id = $1`, [m.member])).rows,
    });
    await expect(m.service.order(m.member, parseShipTo(HOME), 'held-first-key', NOW, caller)).rejects.toMatchObject({ code: 'RECOVERY_HOLD', extra: caller });
    expect([m.issued(), m.holders()]).toEqual([0, 0]);
    expect(await written()).toEqual({ cards: [], markers: [], accounts: [] });

    const card = await m.service.order(m.member, parseShipTo(HOME), 'held-first-key', end, caller);
    expect(card).toMatchObject({ type: 'physical', status: 'inactive' });
    expect([m.issued(), m.holders()]).toEqual([1, 1]);
  });

  it('an answer lost after the issuer made the card is settled by the next order', async () => {
    const m = await setup();
    m.issuer.fault = 'after-card';
    await expect(m.place('lost-key-1')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await m.rows()).toEqual([]);
    const card = await m.place('lost-key-2');
    expect((await m.rows()).map((r) => r.id)).toEqual([card.id]);
    expect([m.issued(), m.holders()]).toEqual([1, 1]);
    // The first request's key answers the same card.
    expect((await m.place('lost-key-1')).id).toBe(card.id);
  });

  it('an order the issuer never made takes the address of the request that reaches it', async () => {
    const m = await setup();
    m.issuer.fault = 'before-card';
    await expect(m.place('never-key-1', HOME)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await m.place('never-key-2', AWAY);
    expect(m.issuer.lastShipTo()).toStrictEqual(AWAY);
    expect([(await m.rows()).length, m.issued()]).toEqual([1, 1]);
  });

  it('a cardholder whose answer was lost is found again', async () => {
    const m = await setup();
    m.issuer.fault = 'after-cardholder';
    await expect(m.place('holder-key-1')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await m.place('holder-key-2');
    expect([m.holders(), m.issued()]).toEqual([1, 1]);
  });

  it('a cardholder made for a first virtual card whose answer was lost is the one the order uses', async () => {
    const m = await setup();
    m.issuer.fault = 'after-cardholder';
    const virtual = new CardService(db4, m.issuer, app4.services.kyc, new StaticFlags(undefined, { 'card.virtual': true }));
    await expect(virtual.issueVirtual(m.member, NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await m.place('virtual-holder-1');
    expect(m.holders()).toBe(1);
  });

  it('other details for a card the issuer holds are a 409 that writes no card', async () => {
    const m = await setup();
    m.issuer.strict = true;
    m.issuer.fault = 'after-card';
    await expect(m.place('other-key-1', HOME)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const refused = await m.place('other-key-2', AWAY).then(() => undefined, (e: unknown) => e);
    expect(refused).toBeInstanceOf(DomainError);
    // The text holds when no card is listed yet, and says how the earlier order completes.
    expect(refused).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'An earlier card order is still being settled; order again with the same address to complete it' });
    expect(await m.rows()).toEqual([]);
    const card = await m.place('other-key-3', HOME);
    expect((await m.rows()).map((r) => r.id)).toEqual([card.id]);
    expect(m.issued()).toBe(1);
  });

  it('the same key answers the same card after it is closed, and a new order takes the next place', async () => {
    const m = await setup();
    const first = await m.place('place-key-1');
    await m.service.close(m.member, first.id, 'lost', 'close-key-1', NOW);
    expect(await m.place('place-key-1')).toMatchObject({ id: first.id, status: 'closed' });
    expect(m.issued()).toBe(1);
    const next = await m.place('place-key-2');
    expect(next.id).not.toBe(first.id);
    expect((await m.rows()).map((r) => r.workflow_id)).toEqual([`card-physical:${m.member}:1`, `card-physical:${m.member}:2`]);
    expect((await m.place('place-key-1')).id).toBe(first.id);
    expect([m.issued(), m.holders()]).toEqual([2, 1]);
  });

  it('the key of an earlier card, whose workflow id holds the key, answers that card, and it counts as a place', async () => {
    const m = await setup();
    const older = await m.place('older-key-1');
    await db4.query(`update cards.card set workflow_id = $2 where id = $1`, [older.id, `card-physical:${m.member}:earlier-order-key`]);
    expect((await m.place('earlier-order-key')).id).toBe(older.id);
    await m.service.close(m.member, older.id, 'damaged', 'close-key-2', NOW);
    expect((await m.place('earlier-order-key')).id).toBe(older.id);
    await m.place('older-key-2');
    expect((await m.rows()).map((r) => r.workflow_id)).toContain(`card-physical:${m.member}:2`);
    expect(m.issued()).toBe(2);
  });

  it('a card the issuer answers that no place can record is an error of the closed set that names no id', async () => {
    const m = await setup();
    const issue = vi.spyOn(m.issuer, 'issueCard');
    const first = await m.place('record-key-1');
    const made = await (issue.mock.results[0]!.value as Promise<Card>);
    await m.service.close(m.member, first.id, 'lost', 'close-key-3', NOW);
    issue.mockResolvedValueOnce(made);
    const failed = await m.place('record-key-2').then(() => undefined, (e: unknown) => e);
    expect(failed).toBeInstanceOf(DomainError);
    expect(failed).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'The card order could not be recorded; check your cards' });
    expect((await m.rows()).map((r) => r.id)).toEqual([first.id]);
  });

  const ils = (minor: string) => ({ minor, currency: 'ILS' });
  /** No setting here is the one a first card has. */
  const SET: WireControls = { dailyLimit: ils('20000'), monthlyLimit: ils('90000'), blockedMccs: ['7995'], allowedCountries: ['IL'], atm: true, online: false, agentPurchases: { mode: 'under_amount', underAmount: { minor: '500', currency: 'USD' } } };
  const LOCKS = ['dailyLimit', 'monthlyLimit', 'blockedMccs', 'allowedCountries', 'atm', 'online', 'agentPurchases'];
  const NARROW: WireControls = { dailyLimit: ils('100'), blockedMccs: ['5813'], atm: false, online: false, agentPurchases: { mode: 'with_approval' } };
  const FIRST = controlsToWire(DEFAULT_VIRTUAL_CONTROLS);
  const later = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);
  const set = (id: string, controls: WireControls, locks: string[]) => db4.query(`update cards.card set controls = $2, locked_by_funder = $3 where id = $1`, [id, JSON.stringify(controls), locks]);
  const held = async (id: string) => (await db4.query<{ controls: WireControls; locked_by_funder: string[] }>(`select controls, locked_by_funder from cards.card where id = $1`, [id])).rows[0]!;

  /** What the issuer is asked to issue, from here on. */
  const asked = (issuer: Issuer) => {
    const spy = vi.spyOn(issuer, 'issueCard');
    return () => spy.mock.calls.map(([input]) => input.controls);
  };

  describe('a first order starts with the virtual card\'s controls and locks (TST-CRD-010, TST-CRD-003, REQ-CRD-010, REQ-CRD-003)', () => {
    const virtualFlag = new StaticFlags(undefined, { 'card.virtual': true });
    const virtualCards = (issuer: Issuer) => new CardService(db4, issuer, app4.services.kyc, virtualFlag);
    /** A member whose virtual card has `controls` and `locks`. */
    const withVirtual = async (controls: WireControls = SET, locks: string[] = LOCKS) => {
      const m = await setup();
      const cards = virtualCards(m.issuer);
      const virtual = await cards.issueVirtual(m.member, NOW);
      await set(virtual.id, controls, locks);
      return { ...m, cards, virtual };
    };

    it('the issuer is sent them and the row keeps them', async () => {
      const m = await withVirtual();
      const sent = asked(m.issuer);
      const first = await m.place('seed-first-key');
      expect(sent()).toStrictEqual([controlsFromWire(SET)]);
      expect(first.controls).toEqual(SET);
      expect(first.lockedByFunder).toEqual(LOCKS);
      expect(await held(first.id)).toEqual({ controls: SET, locked_by_funder: LOCKS });
    });

    it('a member\'s change of a locked key on the physical card is refused', async () => {
      const m = await withVirtual(SET, ['dailyLimit', 'online']);
      const first = await m.place('seed-first-key');
      const change = (patch: Parameters<CardService['updateControls']>[2], key: string) => m.cards.updateControls(m.member, first.id, patch, key, NOW, {});
      await expect(change({ dailyLimit: ils('999999') }, 'seed-change-1')).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(change({ online: true }, 'seed-change-2')).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await held(first.id)).toEqual({ controls: SET, locked_by_funder: ['dailyLimit', 'online'] });
    });

    it('the row keeps them whatever controls the issuer answers with', async () => {
      const m = await withVirtual();
      const real = m.issuer.issueCard.bind(m.issuer);
      vi.spyOn(m.issuer, 'issueCard').mockImplementationOnce(async (input, key) => ({ ...(await real(input, key)), controls: DEFAULT_VIRTUAL_CONTROLS }));
      const first = await m.place('seed-first-key');
      expect(await held(first.id)).toEqual({ controls: SET, locked_by_funder: LOCKS });
    });

    it('a closed virtual card still gives them', async () => {
      const m = await withVirtual();
      await db4.query(`update cards.card set status = 'closed' where id = $1`, [m.virtual.id]);
      const first = await m.place('seed-first-key');
      expect(await held(first.id)).toEqual({ controls: SET, locked_by_funder: LOCKS });
    });

    it('of two virtual cards, the one issued last gives them', async () => {
      const m = await withVirtual();
      await db4.query(`update cards.card set status = 'closed' where id = $1`, [m.virtual.id]);
      const replaced = await m.cards.replaceVirtual(m.member, 'seed-replace-key', later(1), {});
      await set(replaced.id, NARROW, ['dailyLimit']);
      const first = await m.place('seed-first-key');
      expect(await held(first.id)).toEqual({ controls: NARROW, locked_by_funder: ['dailyLimit'] });
    });

    it('with no virtual card of their own the member gets the default controls and no lock', async () => {
      await withVirtual();
      const m = await setup();
      const sent = asked(m.issuer);
      const first = await m.place('seed-first-key');
      expect(sent()).toStrictEqual([DEFAULT_VIRTUAL_CONTROLS]);
      expect(await held(first.id)).toEqual({ controls: FIRST, locked_by_funder: [] });
    });

    it('a lost answer, a change to the virtual card and a repeat send the issuer the same and write the same locks', async () => {
      const m = await withVirtual();
      m.issuer.strict = true;
      m.issuer.fault = 'after-card';
      const sent = asked(m.issuer);
      await expect(m.place('seed-lost-key')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      await set(m.virtual.id, NARROW, ['dailyLimit']);
      const first = await m.place('seed-lost-key');
      expect(sent()).toStrictEqual([controlsFromWire(SET), controlsFromWire(SET)]);
      expect(m.issued()).toBe(2);
      expect((await m.rows()).map((r) => r.id)).toEqual([first.id]);
      expect(await held(first.id)).toEqual({ controls: SET, locked_by_funder: LOCKS });
    });

    it('a lost answer, a first virtual card made meanwhile and a repeat send the defaults again', async () => {
      const m = await setup();
      m.issuer.strict = true;
      m.issuer.fault = 'after-card';
      const sent = asked(m.issuer);
      await expect(m.place('seed-none-key')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      const virtual = await virtualCards(m.issuer).issueVirtual(m.member, NOW);
      await set(virtual.id, SET, LOCKS);
      const first = await m.place('seed-none-key');
      // The first try, the virtual card's own issue, the repeat.
      expect(sent()).toStrictEqual([DEFAULT_VIRTUAL_CONTROLS, DEFAULT_VIRTUAL_CONTROLS, DEFAULT_VIRTUAL_CONTROLS]);
      expect(await held(first.id)).toEqual({ controls: FIRST, locked_by_funder: [] });
    });

    it('two keys at once make one card, with the same controls', async () => {
      const m = await withVirtual();
      m.issuer.strict = true;
      const sent = asked(m.issuer);
      const results = await Promise.allSettled([m.place('seed-once-key-a'), m.place('seed-once-key-b')]);
      const ids = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value.id] : []));
      expect(ids.length).toBeGreaterThan(0);
      const rows = await m.rows();
      expect(rows).toHaveLength(1);
      expect(new Set(ids)).toEqual(new Set([rows[0]!.id]));
      for (const c of sent()) expect(c).toStrictEqual(controlsFromWire(SET));
      expect(await held(rows[0]!.id)).toEqual({ controls: SET, locked_by_funder: LOCKS });
    });

    it('an order after a close takes the closed physical card\'s, not the virtual card\'s', async () => {
      const m = await withVirtual();
      const first = await m.place('seed-first-key');
      await set(first.id, NARROW, ['dailyLimit']);
      await m.service.close(m.member, first.id, 'lost', 'seed-close-key', NOW);
      const next = await m.place('seed-next-key');
      expect(await held(next.id)).toEqual({ controls: NARROW, locked_by_funder: ['dailyLimit'] });
    });
  });

  describe('an order after a close keeps the card it replaces (TST-CRD-005, TST-CRD-009, REQ-CRD-005, REQ-CRD-009)', () => {
    /** A member whose first physical card, with `controls` and `locks`, is closed. */
    const afterClose = async (controls: WireControls = SET, locks: string[] = LOCKS) => {
      const m = await setup();
      const first = await m.place('keep-first-key');
      await set(first.id, controls, locks);
      await m.service.close(m.member, first.id, 'lost', 'keep-close-key', NOW);
      return { ...m, first };
    };
    it('the new card has the limits, blocked categories, countries, cash machine, online and agent settings, and the funder\'s locks', async () => {
      const m = await afterClose();
      const sent = asked(m.issuer);
      const next = await m.place('keep-next-key');
      expect(next.id).not.toBe(m.first.id);
      expect(sent()).toStrictEqual([controlsFromWire(SET)]);
      expect(next.controls).toEqual(SET);
      expect(next.lockedByFunder).toEqual(LOCKS);
      expect(await held(next.id)).toEqual({ controls: SET, locked_by_funder: LOCKS });
    });

    it('a member\'s change of a locked key on the new card is refused', async () => {
      const m = await afterClose(SET, ['dailyLimit', 'online']);
      const next = await m.place('keep-next-key');
      const cards = new CardService(db4, m.issuer, app4.services.kyc, flags);
      const change = (patch: Parameters<CardService['updateControls']>[2], key: string) => cards.updateControls(m.member, next.id, patch, key, NOW, {});
      await expect(change({ dailyLimit: ils('999999') }, 'keep-change-1')).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(change({ online: true }, 'keep-change-2')).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await held(next.id)).toEqual({ controls: SET, locked_by_funder: ['dailyLimit', 'online'] });
    });

    it('the row keeps the closed card\'s controls whatever controls the issuer answers with', async () => {
      const m = await afterClose();
      const real = m.issuer.issueCard.bind(m.issuer);
      vi.spyOn(m.issuer, 'issueCard').mockImplementationOnce(async (input, key) => ({ ...(await real(input, key)), controls: DEFAULT_VIRTUAL_CONTROLS }));
      const next = await m.place('keep-next-key');
      expect(await held(next.id)).toEqual({ controls: SET, locked_by_funder: LOCKS });
    });

    it('of two closed cards, the one ordered later gives its controls and locks', async () => {
      const m = await afterClose();
      const second = await m.service.order(m.member, parseShipTo(HOME), 'keep-second-key', later(1), {});
      await set(second.id, NARROW, ['dailyLimit']);
      await m.service.close(m.member, second.id, 'stolen', 'keep-close-key-2', later(2));
      const third = await m.service.order(m.member, parseShipTo(HOME), 'keep-third-key', later(3), {});
      expect(await held(third.id)).toEqual({ controls: NARROW, locked_by_funder: ['dailyLimit'] });
    });

    it('a lost answer and a repeat send the issuer the same controls and make one card', async () => {
      const m = await afterClose();
      m.issuer.strict = true;
      m.issuer.fault = 'after-card';
      const sent = asked(m.issuer);
      await expect(m.place('keep-lost-key')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      const next = await m.place('keep-lost-key');
      expect((await m.place('keep-lost-key')).id).toBe(next.id);
      expect(sent()).toStrictEqual([controlsFromWire(SET), controlsFromWire(SET)]);
      expect(m.issued()).toBe(2);
      expect(await held(next.id)).toEqual({ controls: SET, locked_by_funder: LOCKS });
    });

    it('two keys at once after a close make one card, with the same controls', async () => {
      const m = await afterClose();
      m.issuer.strict = true;
      const sent = asked(m.issuer);
      const results = await Promise.allSettled([m.place('keep-once-key-a'), m.place('keep-once-key-b')]);
      const ids = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value.id] : []));
      expect(ids.length).toBeGreaterThan(0);
      const open = (await m.rows()).filter((r) => r.status !== 'closed');
      expect(open).toHaveLength(1);
      expect(new Set(ids)).toEqual(new Set([open[0]!.id]));
      for (const c of sent()) expect(c).toStrictEqual(controlsFromWire(SET));
      expect(m.issued()).toBe(2);
      expect(await held(open[0]!.id)).toEqual({ controls: SET, locked_by_funder: LOCKS });
    });
  });

  it('keeps the address in no row and no log line', async () => {
    const tables = await db4.query<{ name: string }>(`select format('%I.%I', table_schema, table_name) as name from information_schema.tables where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`);
    for (const needle of PRIVATE) {
      for (const { name } of tables.rows) expect((await db4.query<{ n: string }>(`select count(*)::text as n from ${name} t where strpos(t::text, $1) > 0`, [needle])).rows[0]!.n, `${needle} in ${name}`).toBe('0');
      expect(lines.join('\n')).not.toContain(needle);
    }
  });
});

describe('card details open for an activated card (TST-CRD-002, TST-CRD-009, REQ-CRD-002)', () => {
  it('the details token of an inactive card is refused without asking the processor; activated or frozen it is given; closed it is refused', async () => {
    await db.query(`update cards.card set status = 'closed' where party_id = $1 and type = 'physical'`, [member]);
    const ordered = await order(IL, 'details-order-1');
    expect(ordered).toMatchObject({ status: 201, body: { status: 'inactive' } });
    const { id } = ordered.body as CardBody;
    const post = (path: string, body: unknown, key: string) => call('POST', `/v1/cards/${id}/${path}`, body, { 'idempotency-key': key, 'x-step-up': stepUpToken });
    const details = () => call('POST', `/v1/cards/${id}/details-token`, undefined, { 'x-step-up': stepUpToken });
    const given = { status: 200, body: { token: expect.stringMatching(/^sdt_/), expiresAt: expect.any(String) } };
    const spy = vi.spyOn(host.simulators['card-issuing'], 'showDetailsToken');

    expect(await details()).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
    expect(spy).not.toHaveBeenCalled();
    expect((await post('activate', { last4: await printed(id) }, 'details-activate-1')).status).toBe(200);
    expect(await details()).toMatchObject(given);
    expect((await post('status', { status: 'frozen' }, 'details-freeze-1')).status).toBe(200);
    expect(await details()).toMatchObject(given);
    expect((await post('status', { status: 'closed' }, 'details-close-1')).status).toBe(200);
    spy.mockClear();
    expect(await details()).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
