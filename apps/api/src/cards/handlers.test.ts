// GET /cards/{id} (T-0402, REQ-CRD-002) over the dispatcher: the owner reads status, controls and
// wallet tokens; nobody reads a PAN, CVV or expiry; a Luhn scan of every response and every log line
// finds no card number.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { CardIssuingError, SIM_OTP_CODE, SimPasskeyDevice, fixedClock, type AdvanceableClock, type CardIssuingPort, type CardIssuingSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { signedUp } from '../test-accounts.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-01T09:00:00Z');
const noa = uuidv7(NOW);
const dana = uuidv7(NOW);
let noaToken = '';
let danaToken = '';
let cardId = '';
const logged: string[] = [];
const responses: unknown[] = [];

/** Luhn check over a digit string; a 13–19 digit run that passes is card-number-shaped. */
export function luhnOk(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}
const cardNumbersIn = (text: string): string[] => (text.match(/\d{13,19}/g) ?? []).filter(luhnOk);

const call = async (method: string, url: string, token?: string) => {
  const r = await dispatch(app, { method, url, headers: token ? { authorization: `Bearer ${token}` } : {}, rawBody: '', now: NOW });
  responses.push(r.body);
  return r;
};

beforeAll(async () => {
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')));
  db = await createTestDatabase();
  host = new SimulatorHost();
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'card.virtual': true }) });
  noaToken = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, noa), roles: ['member'], deviceId: 'd1' })).accessToken;
  danaToken = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, dana), roles: ['member'], deviceId: 'd2' })).accessToken;
  const s = await app.services.kyc.start(noa, 'T2', 'kyc-noa', NOW);
  await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: 'evt-noa', sessionId: s.sessionId, status: 'approved' }), now: NOW });
  cardId = (await app.services.cards.forParty(noa))[0]!.id;
  await db.query(`insert into cards.card_token (token_id, card_id, wallet, device_id, status) values ('tok_1', $1, 'apple', 'iphone-1', 'active')`, [cardId]);
}, 60_000);
afterEach(() => expect(cardNumbersIn(logged.join('\n'))).toEqual([]));
afterAll(async () => {
  vi.restoreAllMocks();
  await db.close();
});

describe('GET /cards/{id}', () => {
  it('returns the owner’s card with status, controls and tokens, and no card data', async () => {
    const r = await call('GET', `/v1/cards/${cardId}`, noaToken);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      id: cardId,
      type: 'virtual',
      status: 'active',
      last4: expect.stringMatching(/^.{4}$/),
      controls: { blockedMccs: [], atm: false, online: true, agentPurchases: { mode: 'off' } },
      lockedByFunder: [],
      tokens: [{ wallet: 'apple', status: 'active', deviceId: 'iphone-1' }],
    });
    const text = JSON.stringify(r.body);
    expect(text).not.toMatch(/pan|cvv|cvc|expiry|expir|"number"/i);
    expect(cardNumbersIn(text)).toEqual([]);
  });

  it('is the owner’s only: another member gets 404, nobody gets anything without a token', async () => {
    expect((await call('GET', `/v1/cards/${cardId}`, danaToken)).status).toBe(404);
    expect((await call('GET', `/v1/cards/${uuidv7(NOW)}`, noaToken)).status).toBe(404);
    expect((await call('GET', `/v1/cards/${cardId}`)).status).toBe(401);
  });

  it('a Luhn scan over every response so far and every log line finds nothing card-number-shaped', () => {
    expect(responses.length).toBeGreaterThan(0);
    expect(cardNumbersIn(JSON.stringify(responses))).toEqual([]);
    expect(cardNumbersIn(logged.join('\n'))).toEqual([]);
    // The scan itself works: a real test number is caught.
    expect(cardNumbersIn('card 4111111111111111 was declined')).toEqual(['4111111111111111']);
    expect(cardNumbersIn('4111111111111112')).toEqual([]);
  });
});

describe('replace a closed virtual card (T-1777, TST-CRD-001)', () => {
  type CardBody = { id: string; type: string; status: string; last4: string; controls: Record<string, unknown>; lockedByFunder: string[] };
  type Answer = { status: number; body?: unknown };
  let phones = 0;
  const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1_000);
  const sim = () => host.registry.resolve<CardIssuingPort>('card-issuing', 'IL') as CardIssuingSimulator;

  /** A signed-in member with a fresh step-up; `t2` approves them, which issues the first virtual card. */
  async function member(t2 = true) {
    const s = app.services;
    const n = ++phones;
    const started = await s.otp.start({ phone: `+97250200${String(n).padStart(4, '0')}`, locale: 'en' });
    const { otpSessionToken } = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const at = { otpSessionToken: otpSessionToken!, deviceId: `phone-${n}`, deviceName: 'Phone' };
    const first = await s.passkeys.register(at);
    const access = (await s.passkeys.register({ ...at, response: await device.register(first.options!) })).tokens!.accessToken;
    const principal = await s.tokens.verifyAccess(access);
    const stepUp = (await s.stepUp.complete(principal, await device.authenticate((await s.stepUp.start(principal)).options))).stepUpToken;
    const party = principal.partyId;
    if (t2) {
      const kyc = await s.kyc.start(party, 'T2', `kyc-${party}`, NOW);
      await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${party}`, sessionId: kyc.sessionId, status: 'approved' }), now: NOW });
    }
    const send = (method: string, url: string, headers: Record<string, string>, body?: unknown, now = NOW, over = app): Promise<Answer> => dispatch(over, { method, url, headers: { authorization: `Bearer ${access}`, ...headers }, rawBody: body === undefined ? '' : JSON.stringify(body), now });
    const replace = (key: string, now = later(60), over = app) => send('POST', '/v1/cards/virtual', { 'idempotency-key': key, 'x-step-up': stepUp }, undefined, now, over);
    const list = async () => ((await send('GET', '/v1/cards', {})).body as { items: CardBody[] }).items;
    const status = (id: string, to: 'closed' | 'frozen', key: string, now = later(30)) => send('POST', `/v1/cards/${id}/status`, { 'idempotency-key': `${key}-${n}`, 'x-step-up': stepUp }, { status: to }, now);
    const live = async () => (await list()).find((c) => c.status !== 'closed')!;
    return { party, access, stepUp, send, replace, list, status, live };
  }
  /** A member whose first virtual card is closed. */
  async function closedMember() {
    const m = await member();
    const card = await m.live();
    expect((await m.status(card.id, 'closed', 'close-first-1')).status).toBe(200);
    return { ...m, closed: card };
  }

  it('close, replace: the list shows one closed and one active card with different last four digits', async () => {
    const m = await closedMember();
    const r = await m.replace('replace-key-1');
    expect(r.status).toBe(201);
    const card = r.body as CardBody;
    expect(Object.keys(card).sort()).toEqual(['controls', 'id', 'last4', 'lockedByFunder', 'status', 'tokens', 'type']);
    expect(card).toMatchObject({ type: 'virtual', status: 'active', tokens: [] });
    const items = await m.list();
    expect(items.map((c) => [c.id, c.status])).toEqual([[card.id, 'active'], [m.closed.id, 'closed']]);
    expect(card.last4).not.toBe(m.closed.last4);
    const rows = await db.query<{ workflow_id: string; cardholder_id: string }>(`select workflow_id, cardholder_id from cards.card where party_id = $1 order by issued_at desc`, [m.party]);
    expect(rows.rows[0]!.workflow_id).toBe(`card-replace:${m.closed.id}`);
    expect(rows.rows[0]!.cardholder_id).toBe(rows.rows[1]!.cardholder_id);
    expect(cardNumbersIn(JSON.stringify(r.body))).toEqual([]);
  });

  it('the same key answers the same card with one issuer call; another key is a 409', async () => {
    const m = await closedMember();
    const issue = vi.spyOn(sim(), 'issueCard');
    const first = await m.replace('same-key-01');
    const again = await m.replace('same-key-01', later(120));
    expect([again.status, again.body]).toEqual([201, first.body]);
    const other = await m.replace('other-key-01', later(130));
    expect(other).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
    // Also once the card's status has moved on.
    expect((await m.status((first.body as CardBody).id, 'closed', 'close-later-1', later(140))).status).toBe(200);
    expect(await m.replace('same-key-01', later(150))).toMatchObject({ status: 201, body: { id: (first.body as CardBody).id, status: 'closed' } });
    expect(issue.mock.calls.map((c) => c[1])).toEqual([`card-replace:${m.closed.id}`]);
    issue.mockRestore();
    expect(await m.list()).toHaveLength(2);
  });

  it.each([['one key', 'at-once-a'], ['two keys', 'at-once-b']])('two at once with %s give one card', async (_name, second) => {
    const m = await closedMember();
    const [a, b] = await Promise.all([m.replace('at-once-a'), m.replace(second)]);
    const made = [a, b].filter((r) => r.status === 201).map((r) => (r.body as CardBody).id);
    // One key is never refused; another key that comes after the card is there is a 409.
    if (second === 'at-once-a') expect(made).toHaveLength(2);
    for (const r of [a, b]) if (r.status !== 201) expect(r).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await m.list()).toHaveLength(2);
    expect(new Set(made)).toEqual(new Set([(await m.live()).id]));
  });

  it('the issuer failing is a 503 that writes no card, and a retry with the same key issues one', async () => {
    const m = await closedMember();
    const issue = vi.spyOn(sim(), 'issueCard').mockRejectedValueOnce(new CardIssuingError('PROVIDER_UNAVAILABLE', 'down'));
    expect(await m.replace('retry-key-1')).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
    expect(await m.list()).toHaveLength(1);
    // The request is kept with the closed card before the issuer is called, as a hash of its key.
    const kept = await db.query<{ kind: string }>(`select kind from ops.workflow_marker where subject_id = $1`, [m.closed.id]);
    expect(kept.rows.map((x) => x.kind)).toEqual([expect.stringMatching(/^card_replace_key:[0-9a-f]{64}$/)]);
    const card = await m.replace('retry-key-1', later(70));
    expect(card.status).toBe(201);
    expect(await m.replace('retry-key-1', later(80))).toMatchObject({ status: 201, body: { id: (card.body as CardBody).id } });
    expect(issue).toHaveBeenCalledTimes(2);
    issue.mockRestore();
    expect(await m.list()).toHaveLength(2);
  });

  it('refuses without reaching the issuer: flag off, below T2, no card, a live card, no key, no step-up or an old one', async () => {
    const closed = await closedMember();
    const active = await member();
    const frozen = await member();
    expect((await frozen.status((await frozen.live()).id, 'frozen', 'freeze-key-1')).status).toBe(200);
    const low = await member(false);
    const none = await member();
    await db.query(`delete from cards.card where party_id = $1`, [none.party]);
    const off = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags() });
    const issue = vi.spyOn(sim(), 'issueCard');
    const holder = vi.spyOn(sim(), 'createCardholder');
    await expect(off.services.cards.replaceVirtual(closed.party, 'refused-key-1', later(60), {})).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    expect(await low.replace('refused-key-2')).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    for (const m of [none, active, frozen]) expect(await m.replace('refused-key-3')).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
    const url = '/v1/cards/virtual';
    expect(await closed.send('POST', url, { 'x-step-up': closed.stepUp })).toMatchObject({ status: 422 });
    expect(await closed.send('POST', url, { 'idempotency-key': 'refused-key-4' })).toMatchObject({ status: 401, body: { code: 'STEP_UP_REQUIRED' } });
    expect(await dispatch(app, { method: 'POST', url, headers: { 'idempotency-key': 'refused-key-4' }, rawBody: '', now: NOW })).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    expect(await closed.replace('refused-key-5', later(301))).toMatchObject({ status: 401, body: { code: 'STEP_UP_REQUIRED' } });
    expect([issue.mock.calls.length, holder.mock.calls.length]).toEqual([0, 0]);
    issue.mockRestore();
    holder.mockRestore();
    expect(await closed.list()).toHaveLength(1);
    expect(await active.list()).toHaveLength(1);
  });

  it('a second close and replace takes the newest closed card', async () => {
    const m = await closedMember();
    const second = (await m.replace('chain-key-1')).body as CardBody;
    expect((await m.status(second.id, 'closed', 'close-second-1', later(90))).status).toBe(200);
    const third = await m.replace('chain-key-2', later(120));
    expect(third.status).toBe(201);
    const rows = await db.query<{ id: string; workflow_id: string; status: string }>(`select id, workflow_id, status from cards.card where party_id = $1 order by issued_at`, [m.party]);
    expect(rows.rows).toEqual([
      { id: m.closed.id, workflow_id: `card-issue:${m.party}`, status: 'closed' },
      { id: second.id, workflow_id: `card-replace:${m.closed.id}`, status: 'closed' },
      { id: (third.body as CardBody).id, workflow_id: `card-replace:${second.id}`, status: 'active' },
    ]);
  });

  it("carries the controls and the funder's locks over, in the row and at the issuer; the member cannot change a locked one (TST-CRD-005)", async () => {
    const m = await member();
    const funder = await member(false);
    const s = app.services;
    await s.plans.ensurePlan('club', 'Zuz');
    await s.plans.createVersion({ planCode: 'club', price: { minor: 4_900n, currency: 'USD' }, termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    await s.memberships.create({ idempotencyKey: `m:${m.party}`, memberPartyId: m.party, funderPartyId: funder.party, funderEmail: 'f@example.com', planCode: 'club' }, NOW);
    const card = await m.live();
    const patch = (who: { send: typeof m.send }, id: string, body: unknown, key: string) => who.send('PATCH', `/v1/cards/${id}/controls`, { 'idempotency-key': key }, body);
    expect((await patch(funder, card.id, { dailyLimit: { minor: '50000', currency: 'ILS' } }, 'funder-lock-1')).status).toBe(200);
    expect((await patch(m, card.id, { online: false, blockedMccs: ['7995'] }, 'member-set-1')).status).toBe(200);
    expect((await m.status(card.id, 'closed', 'close-locked-1')).status).toBe(200);
    const controls = { dailyLimit: { minor: '50000', currency: 'ILS' }, blockedMccs: ['7995'], atm: false, online: false, agentPurchases: { mode: 'off' } };
    const made = await m.replace('locked-key-1');
    expect(made).toMatchObject({ status: 201, body: { controls, lockedByFunder: ['dailyLimit'] } });
    const id = (made.body as CardBody).id;
    const row = (await db.query<{ controls: unknown; locked_by_funder: string[]; processor_card_id: string }>(`select controls, locked_by_funder, processor_card_id from cards.card where id = $1`, [id])).rows[0]!;
    expect(row).toMatchObject({ controls, locked_by_funder: ['dailyLimit'] });
    expect((await sim().getCard(row.processor_card_id)).controls).toEqual({ dailyLimit: { minor: 50_000n, currency: 'ILS' }, blockedMccs: ['7995'], atm: false, online: false, agentPurchases: 'off' });
    expect(await patch(m, id, { dailyLimit: { minor: '90000', currency: 'ILS' } }, 'member-try-1')).toMatchObject({ status: 403, body: { lockedByFunder: ['dailyLimit'] } });
    expect((await patch(funder, id, { dailyLimit: { minor: '60000', currency: 'ILS' } }, 'funder-lock-2')).status).toBe(200);
  });
});

// T-2122 (REQ-AUTH-003, REQ-CRD-004/005): in the 24 hours after a recovery a card is not unfrozen and its limits are not raised.
describe('a card in the recovery hold (T-2122, TST-CRD-004, TST-CRD-005)', () => {
  const ils = (minor: string) => ({ minor, currency: 'ILS' });
  let clock: AdvanceableClock;
  let held: App;
  let phones = 0;
  const sim = () => host.registry.resolve<CardIssuingPort>('card-issuing', 'IL') as CardIssuingSimulator;
  beforeAll(async () => {
    clock = fixedClock(NOW.toISOString()) as AdvanceableClock;
    held = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => clock.now(), flags: new StaticFlags(undefined, { 'card.virtual': true, 'card.physical': true }) });
    const s = held.services;
    await s.plans.ensurePlan('club', 'Zuz');
    await s.plans.createVersion({ planCode: 'club', price: { minor: 4_900n, currency: 'USD' }, termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  });
  afterEach(() => vi.restoreAllMocks());

  /** A signed-in member with a fresh step-up; `withCard` approves them for T2, which issues a virtual card. */
  async function person(withCard = true) {
    const s = held.services;
    const phone = `+97250400${String(++phones).padStart(4, '0')}`;
    const deviceId = `phone-${phones}`;
    let device = new SimPasskeyDevice();
    const otp = async (purpose: 'register' | 'recovery') => (await s.otp.verify({ otpId: (await s.otp.start({ phone, locale: 'en' })).otpId, code: SIM_OTP_CODE, purpose })).otpSessionToken!;
    const enrol = { otpSessionToken: await otp('register'), deviceId, deviceName: 'Phone' };
    const first = await s.passkeys.register(enrol);
    let tokens = (await s.passkeys.register({ ...enrol, response: await device.register(first.options!) })).tokens!;
    let stepUp = '';
    const signedIn = async () => {
      const principal = await s.tokens.verifyAccess(tokens.accessToken);
      stepUp = (await s.stepUp.complete(principal, await device.authenticate((await s.stepUp.start(principal)).options))).stepUpToken;
      return principal.partyId;
    };
    const party = await signedIn();
    if (withCard) {
      const kyc = await s.kyc.start(party, 'T2', `kyc-${party}`, clock.now());
      await dispatch(held, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${party}`, sessionId: kyc.sessionId, status: 'approved' }), now: clock.now() });
    }
    const send = (method: string, url: string, headers: Record<string, string> = {}, body?: unknown) =>
      dispatch(held, { method, url: `/v1${url}`, headers: { authorization: `Bearer ${tokens.accessToken}`, ...headers }, rawBody: body === undefined ? '' : JSON.stringify(body), now: clock.now() });
    let keys = 0;
    const key = () => `hold-${deviceId}-${++keys}`;
    return {
      party,
      send,
      cardId: async () => (await s.cards.forParty(party))[0]!.id,
      patch: (id: string, body: unknown, k = key()) => send('PATCH', `/cards/${id}/controls`, { 'idempotency-key': k }, body),
      status: (id: string, status: string, withStepUp = true) => send('POST', `/cards/${id}/status`, { 'idempotency-key': key(), ...(withStepUp ? { 'x-step-up': stepUp } : {}) }, { status }),
      replace: (k: string) => send('POST', '/cards/virtual', { 'idempotency-key': k, 'x-step-up': stepUp }),
      order: (k: string) => send('POST', '/cards/physical', { 'idempotency-key': k }, { shipTo: { name: 'Noa Example', line1: 'Herzl 12', city: 'Jerusalem', postalCode: '9100000', country: 'IL' } }),
      /** With the digits our row holds: the ones printed on the delivered card. */
      activate: async (id: string, k = key(), withStepUp = true) => {
        const { last4 } = (await db.query<{ last4: string }>(`select last4 from cards.card where id = $1`, [id])).rows[0]!;
        return send('POST', `/cards/${id}/activate`, { 'idempotency-key': k, ...(withStepUp ? { 'x-step-up': stepUp } : {}) }, { last4 });
      },
      /** OTP recovery onto a new passkey: every token from here carries the hold. */
      async recover() {
        device = new SimPasskeyDevice();
        const input = { otpSessionToken: await otp('recovery'), deviceId, deviceName: 'Phone' };
        const { options } = await s.recovery.recover(input);
        tokens = (await s.recovery.recover({ ...input, response: await device.register(options!) })).tokens!;
        await signedIn();
      },
      /** The same session once the clock has moved on: a new access token and step-up. */
      async resume() {
        tokens = await s.tokens.refresh(tokens.refreshToken, deviceId);
        await signedIn();
      },
    };
  }
  const row = async (id: string) => (await db.query<{ status: string; controls: unknown }>(`select status, controls from cards.card where id = $1`, [id])).rows[0]!;
  const issuerSpies = () => [vi.spyOn(sim(), 'setStatus'), vi.spyOn(sim(), 'updateControls')];
  const refusal = { status: 403, body: { code: 'RECOVERY_HOLD', restrictedUntil: expect.any(String) } };
  const RAISES = {
    'a higher daily limit': { dailyLimit: ils('2001') },
    'a higher monthly limit': { monthlyLimit: ils('5001') },
    'the daily limit taken away': { dailyLimit: null },
    'the monthly limit taken away': { monthlyLimit: null },
    'the daily limit in another currency': { dailyLimit: { minor: '1', currency: 'USD' } },
    'a lower daily limit beside a higher monthly one': { dailyLimit: ils('100'), monthlyLimit: ils('5001') },
    'a raise beside another control': { dailyLimit: ils('2001'), online: false },
  };

  it('the owner: unfreeze and every raise answer 403 without reaching the issuer; freeze, lower and read work; after the hold all work', async () => {
    const owner = await person();
    const id = await owner.cardId();
    expect((await owner.patch(id, { dailyLimit: ils('1000'), monthlyLimit: ils('5000') })).status).toBe(200);
    expect((await owner.status(id, 'frozen')).status).toBe(200);
    const first = await owner.patch(id, { dailyLimit: ils('2000') }, 'raise-before-hold');
    expect(first.status).toBe(200);
    await owner.recover();

    // The repeat of a raise that went through before the hold.
    const repeat = await owner.patch(id, { dailyLimit: ils('2000') }, 'raise-before-hold');
    expect([repeat.status, repeat.body]).toEqual([200, first.body]);

    const before = await row(id);
    const spies = issuerSpies();
    expect(await owner.status(id, 'active', false)).toMatchObject({ status: 401, body: { code: 'STEP_UP_REQUIRED' } });
    expect(await owner.status(id, 'active')).toMatchObject(refusal);
    for (const [name, patch] of Object.entries(RAISES)) expect(await owner.patch(id, patch), name).toMatchObject(refusal);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(await row(id)).toEqual(before);

    expect(await owner.patch(id, { dailyLimit: ils('900'), monthlyLimit: ils('4000') })).toMatchObject({ status: 200, body: { controls: { dailyLimit: ils('900'), monthlyLimit: ils('4000') } } });
    expect((await owner.patch(id, { online: false })).status).toBe(200);
    expect((await owner.status(id, 'frozen', false)).status).toBe(200);
    expect((await owner.send('GET', `/cards/${id}`)).status).toBe(200);

    clock.advance(RECOVERY_HOLD_MS);
    await owner.resume();
    expect(await owner.status(id, 'active')).toMatchObject({ status: 200, body: { status: 'active' } });
    expect(await owner.patch(id, { dailyLimit: ils('3000'), monthlyLimit: null })).toMatchObject({ status: 200, body: { controls: { dailyLimit: ils('3000') } } });
  });

  it('the owner in the hold sets a first limit, freezes and closes', async () => {
    const owner = await person();
    const id = await owner.cardId();
    await owner.recover();
    expect(await owner.patch(id, { dailyLimit: ils('1000') })).toMatchObject({ status: 200, body: { controls: { dailyLimit: ils('1000') } } });
    expect(await owner.status(id, 'frozen', false)).toMatchObject({ status: 200, body: { status: 'frozen' } });
    expect(await owner.status(id, 'closed')).toMatchObject({ status: 200, body: { status: 'closed' } });
  });

  it('a closed card is replaced after the hold and not during it; the repeat of an earlier replacement answers its card (T-2141, TST-CRD-001)', async () => {
    const owner = await person();
    const first = await owner.cardId();
    expect((await owner.status(first, 'closed')).status).toBe(200);
    const made = await owner.replace('replace-before-hold');
    expect(made.status).toBe(201);
    const second = (made.body as { id: string }).id;
    await owner.recover();
    expect((await owner.status(second, 'closed')).status).toBe(200);

    expect(await owner.replace('replace-before-hold')).toMatchObject({ status: 201, body: { id: second, status: 'closed' } });

    const written = async () => ({
      cards: (await db.query(`select * from cards.card where party_id = $1 order by id`, [owner.party])).rows,
      markers: (await db.query(`select m.* from ops.workflow_marker m join cards.card c on c.id = m.subject_id where c.party_id = $1 order by m.subject_id, m.kind`, [owner.party])).rows,
    });
    const before = await written();
    const issue = vi.spyOn(sim(), 'issueCard');
    expect(await owner.replace('replace-in-hold')).toMatchObject(refusal);
    clock.advance(RECOVERY_HOLD_MS - 1);
    await owner.resume();
    expect(await owner.replace('replace-in-hold')).toMatchObject(refusal);
    expect(issue).not.toHaveBeenCalled();
    expect(await written()).toEqual(before);

    clock.advance(1);
    const after = await owner.replace('replace-in-hold');
    expect(after).toMatchObject({ status: 201, body: { type: 'virtual', status: 'active' } });
    expect(await owner.replace('replace-in-hold')).toMatchObject({ status: 201, body: { id: (after.body as { id: string }).id } });
    expect(issue).toHaveBeenCalledTimes(1);
    expect((await written()).cards).toHaveLength(before.cards.length + 1);
  });

  /** Every card row and workflow marker of a member: an order or an activation that is refused leaves them as they were. */
  const cardRecords = async (party: string) => ({
    cards: (await db.query(`select * from cards.card where party_id = $1 order by id`, [party])).rows,
    markers: (await db.query(`select * from ops.workflow_marker where subject_id = $1 order by kind`, [party])).rows,
  });
  const issuing = () => [vi.spyOn(sim(), 'createCardholder'), vi.spyOn(sim(), 'issueCard'), vi.spyOn(sim(), 'activate')];
  const idOf = (r: { body?: unknown }) => (r.body as { id: string }).id;

  it('a physical card is ordered after the hold and not during it; the repeat of an earlier order answers its card (T-2256, TST-CRD-009, TST-AUTH-003)', async () => {
    const owner = await person();
    const made = await owner.order('order-before-hold');
    expect(made.status).toBe(201);
    await owner.recover();

    expect(await owner.order('order-before-hold')).toMatchObject({ status: 201, body: { id: idOf(made), status: 'inactive' } });
    expect((await owner.status(idOf(made), 'closed')).status).toBe(200);
    expect(await owner.order('order-before-hold')).toMatchObject({ status: 201, body: { id: idOf(made), status: 'closed' } });

    const before = await cardRecords(owner.party);
    const spies = issuing();
    expect(await owner.order('order-in-hold')).toMatchObject(refusal);
    clock.advance(RECOVERY_HOLD_MS - 1);
    await owner.resume();
    expect(await owner.order('order-in-hold')).toMatchObject(refusal);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(await cardRecords(owner.party)).toEqual(before);

    clock.advance(1);
    const after = await owner.order('order-in-hold');
    expect(after).toMatchObject({ status: 201, body: { type: 'physical', status: 'inactive' } });
    expect(await owner.order('order-in-hold')).toMatchObject({ status: 201, body: { id: idOf(after) } });
    expect(spies[1]).toHaveBeenCalledTimes(1);
    expect((await cardRecords(owner.party)).cards).toHaveLength(before.cards.length + 1);
    expect(await owner.activate(idOf(after))).toMatchObject({ status: 200, body: { id: idOf(after), status: 'active' } });
  });

  it('a delivered card is activated after the hold and not during it; one that reads active is answered as it stands (T-2256, TST-CRD-009, TST-AUTH-003)', async () => {
    const waiting = await person();
    const active = await person();
    const inactive = idOf(await waiting.order('order-waiting'));
    const done = idOf(await active.order('order-active'));
    expect((await active.activate(done)).status).toBe(200);
    await waiting.recover();
    await active.recover();

    expect(await active.activate(done)).toMatchObject({ status: 200, body: { id: done, status: 'active' } });

    const before = await cardRecords(waiting.party);
    const spies = issuing();
    expect(await waiting.activate(inactive, 'activate-in-hold', false)).toMatchObject({ status: 401, body: { code: 'STEP_UP_REQUIRED' } });
    expect(await waiting.activate(inactive, 'activate-in-hold')).toMatchObject(refusal);
    expect((await waiting.send('GET', `/cards/${inactive}`)).status).toBe(200);
    clock.advance(RECOVERY_HOLD_MS - 1);
    await waiting.resume();
    expect(await waiting.activate(inactive, 'activate-in-hold')).toMatchObject(refusal);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(await cardRecords(waiting.party)).toEqual(before);

    clock.advance(1);
    expect(await waiting.activate(inactive, 'activate-in-hold')).toMatchObject({ status: 200, body: { id: inactive, status: 'active' } });
    expect(spies[2]).toHaveBeenCalledTimes(1);
  });

  it('a funder whose own account is in the hold: the same, on the card they pay for', async () => {
    const owner = await person();
    const funder = await person(false);
    await held.services.memberships.create({ idempotencyKey: `m:${owner.party}`, memberPartyId: owner.party, funderPartyId: funder.party, funderEmail: 'f@example.com', planCode: 'club' }, clock.now());
    const id = await owner.cardId();
    expect((await funder.patch(id, { dailyLimit: ils('1000'), monthlyLimit: ils('5000') })).status).toBe(200);
    expect((await owner.status(id, 'frozen')).status).toBe(200);
    await funder.recover();

    const before = await row(id);
    const spies = issuerSpies();
    expect(await funder.status(id, 'active')).toMatchObject(refusal);
    expect(await funder.patch(id, { dailyLimit: ils('1001') })).toMatchObject(refusal);
    expect(await funder.patch(id, { monthlyLimit: null })).toMatchObject(refusal);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(await row(id)).toEqual(before);

    expect((await funder.patch(id, { dailyLimit: ils('900') })).status).toBe(200);
    expect((await funder.status(id, 'frozen', false)).status).toBe(200);
    expect((await funder.send('GET', `/cards/${id}/controls`)).status).toBe(200);

    clock.advance(RECOVERY_HOLD_MS);
    await funder.resume();
    expect(await funder.status(id, 'active')).toMatchObject({ status: 200, body: { status: 'active' } });
    expect((await funder.patch(id, { dailyLimit: ils('1001'), monthlyLimit: null })).status).toBe(200);
    expect(await row(id)).toMatchObject({ status: 'active', controls: { dailyLimit: ils('1001') } });
  });
});
