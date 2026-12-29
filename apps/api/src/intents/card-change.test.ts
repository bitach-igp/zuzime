// TST-AGT-006: an assistant proposes a card change and the member's passkey approval carries it out as the
// member, on the card that was proposed. TST-CRD-005: a control the funder set stays the funder's.
// TST-AGT-008: a proposal is carried out only while its grant is active and its client is not blocked.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import { money, uuidv7 } from '@zuz/domain';
import { CardIssuingError, SIM_OTP_CODE, SimPasskeyDevice, fixedClock, type AdvanceableClock, type CardIssuingPort, type CardIssuingSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { generateSigningKey, type SigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { type Principal } from '../http.ts';
import { revokeGrant } from '../oauth/grants.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { makeRequest } from '../test-http.ts';
import { runLoad } from '../wallet/loads.ts';
import { CARD_CHANGE_WINDOW_MS, INTENT_TTL_MS, IntentService, intentKey, type IntentMoney } from './service.ts';
import type { Database } from '../db.ts';
import { expectMemberIntent } from './test-contract.ts';

const ISSUER = 'https://api.zuz.example';
let db: TestDatabase;
let app: App;
let clock: AdvanceableClock;
let key: SigningKey;
let port: CardIssuingSimulator;

beforeAll(async () => {
  db = await createTestDatabase();
  clock = fixedClock('2026-11-01T09:00:00Z') as AdvanceableClock;
  key = await generateSigningKey();
  const host = new SimulatorHost();
  const flags = new StaticFlags(undefined, { 'card.virtual': true, 'wallet.enabled': true, 'p2p.enabled': true, 'mcp.enabled': true, 'mcp.write.enabled': true, 'mcp.money.propose': true });
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: key, issuer: ISSUER, clock: () => clock.now(), flags });
  port = host.registry.resolve<CardIssuingPort>('card-issuing', 'IL') as CardIssuingSimulator;
}, 60_000);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => db.close());

interface Member {
  principal: Principal;
  device: SimPasskeyDevice;
  accessToken: string;
  grantId: string;
  clientId: string;
}

let phone = 0;
/** A member with a passkey, an active virtual card (T2) and an assistant of their own. */
async function register(opts: { card?: boolean } = {}): Promise<Member> {
  const s = app.services;
  const { otpId } = await s.otp.start({ phone: `+97250222${String(++phone).padStart(4, '0')}`, locale: 'en' });
  const v = await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const first = await s.passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'd', deviceName: 'd' });
  const second = await s.passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'd', deviceName: 'd', response: await device.register(first.options!) });
  const accessToken = second.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(accessToken);
  const tier = opts.card === false ? 'T1' : 'T2';
  const session = await s.kyc.start(principal.partyId, tier, `kyc-${principal.partyId}`, clock.now());
  await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-kyc-${principal.partyId}`, sessionId: session.sessionId, status: 'approved' }), now: clock.now() });
  return { principal, device, accessToken, ...(await assistant(principal.partyId)) };
}

async function assistant(partyId: string): Promise<{ grantId: string; clientId: string }> {
  const grantId = uuidv7();
  const clientId = `https://a.example/${grantId}`;
  await db.query(`insert into agent.client (client_id, name, metadata, fetched_at) values ($1, 'Assistant', '{}', now())`, [clientId]);
  await db.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at) values ($1, $2, $3, $4, 'active', now())`, [grantId, clientId, partyId, ['card:freeze', 'limits:propose', 'p2p:propose', 'load:propose']]);
  return { grantId, clientId };
}

type ToolAnswer = { isError?: boolean; content: { text: string }[]; structuredContent: { pendingIntentId: string } };
async function tool(m: Member, name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> {
  const at = Math.floor(clock.now().getTime() / 1000);
  const token = await new SignJWT({ scope: 'card:freeze limits:propose', grant_id: m.grantId, client_id: m.clientId })
    .setProtectedHeader({ alg: 'ES256', kid: key.kid })
    .setIssuer(ISSUER)
    .setAudience(`${ISSUER}/mcp`)
    .setSubject(m.principal.partyId)
    .setIssuedAt(at)
    .setExpirationTime(at + 600)
    .sign(key.privateKey);
  const r = await dispatch(app, { method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), now: clock.now() });
  return (r.body as { result: ToolAnswer }).result;
}
const ils = (minor: string) => ({ minor, currency: 'ILS' });
const proposeUnfreeze = async (m: Member) => (await tool(m, 'unfreeze_card')).structuredContent.pendingIntentId;
const proposeLimit = async (m: Member, minor = '5000') => (await tool(m, 'propose_limit_change', { dailyLimit: ils(minor) })).structuredContent.pendingIntentId;

async function freshStepUp(m: Member): Promise<string> {
  const { options } = await app.services.stepUp.start(m.principal);
  return (await app.services.stepUp.complete(m.principal, await m.device.authenticate(options))).stepUpToken;
}
const post = (m: Member, url: string, body: unknown, headers: Record<string, string>, method = 'POST') =>
  dispatch(app, { method, url, headers: { 'content-type': 'application/json', authorization: `Bearer ${m.accessToken}`, 'idempotency-key': `key-${uuidv7()}`, ...headers }, rawBody: JSON.stringify(body ?? {}), now: clock.now() });
const approve = async (m: Member, intentId: string) => post(m, `/v1/intents/${intentId}/approve`, {}, { 'x-step-up': await freshStepUp(m) });
const controls = (m: Member, cardId: string, body: unknown) => post(m, `/v1/cards/${cardId}/controls`, body, {}, 'PATCH');

const card = async (m: Member) => (await app.services.cards.forParty(m.principal.partyId))[0]!;
const row = async (cardId: string) => (await db.query<{ status: string; controls: Record<string, unknown>; locked_by_funder: string[]; processor_card_id: string }>('select status, controls, locked_by_funder, processor_card_id from cards.card where id = $1', [cardId])).rows[0]!;
const atProcessor = async (cardId: string) => port.getCard((await row(cardId)).processor_card_id);
const intent = async (id: string) => (await app.services.intents.get(id))!;
const intentCount = async () => (await db.query<{ n: number }>('select count(*)::int as n from agent.pending_intent')).rows[0]!.n;
async function freeze(m: Member, cardId: string): Promise<void> {
  expect((await post(m, `/v1/cards/${cardId}/status`, { status: 'frozen' }, {})).status).toBe(200);
}
async function secondCard(m: Member): Promise<string> {
  const s = app.services.cards;
  const partyId = m.principal.partyId;
  const { cardholderId } = await s.createCardholder(partyId, 'kyc_ok', `second:${partyId}:holder`);
  const issued = await s.issueCard(cardholderId, `second:${partyId}:card`);
  return (await s.recordCard(partyId, issued, `second:${partyId}`, new Date(clock.now().getTime() + 1000))).id;
}
const processorSpies = () => [vi.spyOn(port, 'setStatus'), vi.spyOn(port, 'updateControls')] as const;

describe('an approved card proposal is carried out as the member (TST-AGT-006)', () => {
  it('an approved unfreeze makes the frozen card active at the processor and in our row', async () => {
    const m = await register();
    const c = await card(m);
    await freeze(m, c.id);
    const id = await proposeUnfreeze(m);
    expect(await intent(id)).toMatchObject({ summary: 'Unfreeze the card', payload: { action: 'unfreeze', cardId: c.id } });
    expect((await row(c.id)).status).toBe('frozen');
    const r = await approve(m, id);
    expect(r.body).toMatchObject({ status: 'approved' });
    expect((await row(c.id)).status).toBe('active');
    expect((await atProcessor(c.id)).status).toBe('active');
  });

  it('an approved limit sets the daily limit on the proposed card and no other control', async () => {
    const m = await register();
    const c = await card(m);
    const before = await row(c.id);
    const id = await proposeLimit(m);
    expect((await intent(id)).summary).toBe("Set the card's daily limit to ILS 5000 minor units");
    expect((await approve(m, id)).status).toBe(200);
    expect((await row(c.id)).controls).toEqual({ ...before.controls, dailyLimit: ils('5000') });
    expect((await atProcessor(c.id)).controls.dailyLimit).toEqual(money(5_000n, 'ILS'));
  });

  it.each(['unfreeze', 'set_daily_limit'])('%s changes the card that was proposed, though a newer card was issued since', async (action) => {
    const m = await register();
    const c = await card(m);
    if (action === 'unfreeze') await freeze(m, c.id);
    const id = action === 'unfreeze' ? await proposeUnfreeze(m) : await proposeLimit(m);
    const newer = await secondCard(m);
    await freeze(m, newer);
    expect((await approve(m, id)).status).toBe(200);
    expect((await row(c.id)).status).toBe('active');
    expect((await row(newer)).status).toBe('frozen');
    expect((await row(newer)).controls).not.toHaveProperty('dailyLimit');
    if (action === 'set_daily_limit') expect((await row(c.id)).controls).toMatchObject({ dailyLimit: ils('5000') });
  });

  it('an unfreeze is proposed for the newest frozen card, even when a newer card is active', async () => {
    const m = await register();
    const c = await card(m);
    await freeze(m, c.id);
    await secondCard(m);
    expect((await intent(await proposeUnfreeze(m))).payload).toMatchObject({ cardId: c.id });
  });

  it('a second approval answers the approved intent and leaves the card as the member left it', async () => {
    const m = await register();
    const c = await card(m);
    await freeze(m, c.id);
    const unfreeze = await proposeUnfreeze(m);
    const limit = await proposeLimit(m);
    expect((await approve(m, unfreeze)).status).toBe(200);
    expect((await approve(m, limit)).status).toBe(200);
    await freeze(m, c.id);
    expect((await controls(m, c.id, { dailyLimit: ils('100') })).status).toBe(200);
    const spies = processorSpies();
    for (const id of [unfreeze, limit]) expect((await approve(m, id)).body).toMatchObject({ status: 'approved' });
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(await row(c.id)).toMatchObject({ status: 'frozen', controls: { dailyLimit: ils('100') } });
  });
});

describe('the approval is no weaker than the same change made in the app', () => {
  it('a control the funder locked answers FORBIDDEN and changes nothing until the funder releases it (TST-CRD-005)', async () => {
    const funder = await register();
    const kid = await register();
    const s = app.services;
    await s.plans.ensurePlan('club', 'Zuz');
    await s.plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    const membership = await s.memberships.create({ idempotencyKey: `m-${kid.principal.partyId}`, memberPartyId: kid.principal.partyId, funderPartyId: funder.principal.partyId, funderEmail: 'funder@example.com', planCode: 'club' }, clock.now());
    await s.memberships.setStatus(membership.id, 'active', clock.now());
    const c = await card(kid);
    expect((await controls(funder, c.id, { dailyLimit: ils('1000') })).status).toBe(200);
    const id = await proposeLimit(kid);
    const refused = await approve(kid, id);
    expect(refused.body).toMatchObject({ code: 'FORBIDDEN', lockedByFunder: ['dailyLimit'] });
    expect(await row(c.id)).toMatchObject({ controls: { dailyLimit: ils('1000') }, locked_by_funder: ['dailyLimit'] });
    expect((await intent(id)).status).toBe('pending');
    expect((await controls(funder, c.id, { release: ['dailyLimit'] })).status).toBe(200);
    expect((await approve(kid, id)).body).toMatchObject({ status: 'approved' });
    expect((await row(c.id)).controls).toMatchObject({ dailyLimit: ils('5000') });
  });

  it('needs a fresh step-up, the member who was asked, and the 24 hours', async () => {
    const m = await register();
    const other = await register();
    const c = await card(m);
    await freeze(m, c.id);
    const id = await proposeUnfreeze(m);
    const spies = processorSpies();
    expect((await post(m, `/v1/intents/${id}/approve`, {}, {})).body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect((await approve(other, id)).body).toMatchObject({ code: 'NOT_FOUND' });
    expect((await intent(id)).status).toBe('pending');
    clock.advance(INTENT_TTL_MS + 1);
    // The bearer has expired with the clock, so the service is asked directly with a new step-up.
    const late = makeRequest({ method: 'POST', path: '/intents/x/approve', headers: { 'X-Step-Up': await freshStepUp(m) }, principal: m.principal, now: clock.now() });
    await expect(app.services.intents.approve(late, id, 'late-approval')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await intent(id)).status).toBe('expired');
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect((await row(c.id)).status).toBe('frozen');
  });

  it('a processor outage answers PROVIDER_UNAVAILABLE, the intent stays pending and the next approval succeeds', async () => {
    const m = await register();
    const c = await card(m);
    await freeze(m, c.id);
    const id = await proposeUnfreeze(m);
    vi.spyOn(port, 'setStatus').mockRejectedValueOnce(new CardIssuingError('PROVIDER_UNAVAILABLE', 'processor down'));
    expect((await approve(m, id)).body).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await intent(id)).status).toBe('pending');
    expect((await row(c.id)).status).toBe('frozen');
    expect((await approve(m, id)).body).toMatchObject({ status: 'approved' });
    expect((await row(c.id)).status).toBe('active');
  });

  it('a card closed since the proposal answers VALIDATION_FAILED and the intent stays pending', async () => {
    const m = await register();
    const c = await card(m);
    const id = await proposeLimit(m);
    await db.query(`update cards.card set status = 'closed' where id = $1`, [c.id]);
    expect((await approve(m, id)).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await intent(id)).status).toBe('pending');
  });

  it('a card proposal that does not name a known action and a card is not approved', async () => {
    const m = await register();
    for (const payload of [{ action: 'unfreeze' }, { cardId: (await card(m)).id }]) {
      const id = uuidv7(clock.now());
      await db.query(`insert into agent.pending_intent (id, grant_id, party_id, kind, payload, status, expires_at) values ($1, $2, $3, 'limit_change', $4, 'pending', $5)`, [id, m.grantId, m.principal.partyId, JSON.stringify(payload), new Date(clock.now().getTime() + INTENT_TTL_MS)]);
      expect((await approve(m, id)).body).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect((await intent(id)).status).toBe('pending');
    }
  });
});

describe('a card proposal in the recovery hold (T-2122, TST-AUTH-003, TST-CRD-004, TST-CRD-005)', () => {
  /** Puts the account in a hold that ends in `ms`, and signs the member in again so the session carries it. */
  async function holdFor(m: Member, ms: number): Promise<void> {
    await app.services.identity.setRestriction(m.principal.partyId, new Date(clock.now().getTime() + ms).toISOString(), 'otp_recovery');
    await signInAgain(m);
  }
  async function signInAgain(m: Member): Promise<void> {
    m.accessToken = (await app.services.tokens.issue({ partyId: m.principal.partyId, deviceId: 'd' })).accessToken;
    m.principal = await app.services.tokens.verifyAccess(m.accessToken);
  }
  // Shorter than the proposal's 24 hours, so it is still waiting when the hold ends.
  const LEFT = RECOVERY_HOLD_MS - 3_600_000;

  it.each(['unfreeze', 'a higher limit'])('%s is refused and stays pending; after the hold the same proposal is approved', async (what) => {
    const m = await register();
    const c = await card(m);
    expect((await controls(m, c.id, { dailyLimit: ils('1000') })).status).toBe(200);
    if (what === 'unfreeze') await freeze(m, c.id);
    const id = what === 'unfreeze' ? await proposeUnfreeze(m) : await proposeLimit(m, '5000');
    await holdFor(m, LEFT);
    const before = await row(c.id);
    const spies = processorSpies();
    expect(await approve(m, id)).toMatchObject({ status: 403, body: { code: 'RECOVERY_HOLD', restrictedUntil: m.principal.restrictedUntil } });
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect((await intent(id)).status).toBe('pending');
    expect(await row(c.id)).toEqual(before);

    clock.advance(LEFT);
    await signInAgain(m);
    expect((await approve(m, id)).body).toMatchObject({ status: 'approved' });
    if (what === 'unfreeze') expect((await row(c.id)).status).toBe('active');
    else expect((await row(c.id)).controls).toMatchObject({ dailyLimit: ils('5000') });
  });

  it.each([['a lower limit', '9000'], ['a first limit', undefined]])('%s is approved in the hold', async (_what, current) => {
    const m = await register();
    const c = await card(m);
    if (current) expect((await controls(m, c.id, { dailyLimit: ils(current) })).status).toBe(200);
    const id = await proposeLimit(m, '5000');
    await holdFor(m, LEFT);
    expect((await approve(m, id)).body).toMatchObject({ status: 'approved' });
    expect((await row(c.id)).controls).toMatchObject({ dailyLimit: ils('5000') });
  });
});

describe('a proposal is carried out only for a live assistant (TST-AGT-008)', () => {
  const kinds = ['p2p', 'load', 'unfreeze', 'limit'] as const;
  const stops = {
    'a revoked grant': (m: Member) => db.query(`update agent.grant set status = 'revoked' where id = $1`, [m.grantId]),
    'a blocked client': (m: Member) => db.query(`update agent.client set status = 'blocked' where client_id = $1`, [m.clientId]),
  };

  it.each(Object.keys(stops).flatMap((stop) => kinds.map((kind) => [kind, stop as keyof typeof stops] as const)))('%s with %s: AGENT_NOT_ALLOWED, nothing moves, pending only while the grant is active', async (kind, stop) => {
    const m = await register();
    const c = await card(m);
    await freeze(m, c.id);
    const id =
      kind === 'unfreeze' ? await proposeUnfreeze(m)
        : kind === 'limit' ? await proposeLimit(m)
          : (await app.services.intents.propose({ grantId: m.grantId, partyId: m.principal.partyId, kind, payload: { amount: ils('100'), ...(kind === 'p2p' ? { toPartyId: uuidv7() } : {}) } }, clock.now())).id;
    await stops[stop](m);
    const spies = processorSpies();
    expect((await approve(m, id)).body).toMatchObject({ code: 'AGENT_NOT_ALLOWED' });
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(await app.services.transfers.byKey(intentKey(id))).toBeUndefined();
    // An approval that finds the grant ended declines what is still pending (T-2252).
    expect((await intent(id)).status).toBe(stop === 'a revoked grant' ? 'rejected' : 'pending');
    expect((await row(c.id)).status).toBe('frozen');
  });

  it('a send already started under the intent key is still finished', async () => {
    const m = await register();
    const to = await register();
    await runLoad(app.services.loads, { payerPartyId: m.principal.partyId, memberPartyId: m.principal.partyId, method: 'card', amount: money(10_000n, 'ILS'), paymentMethodId: 'pm_ok' }, `fund-${m.principal.partyId}`, clock.now());
    const i = await app.services.intents.propose({ grantId: m.grantId, partyId: m.principal.partyId, kind: 'p2p', payload: { toPartyId: to.principal.partyId, amount: ils('100') } }, clock.now());
    await app.services.p2p.send(m.principal.partyId, { toPartyId: to.principal.partyId, amount: ils('100') }, intentKey(i.id), clock.now());
    await stops['a revoked grant'](m);
    expect((await approve(m, i.id)).body).toMatchObject({ status: 'approved' });
  });

  it('a card purchase proposal, which has no grant row, is still approved', async () => {
    const m = await register();
    const c = await card(m);
    const { intent: i } = await app.services.intents.openAgentPurchase({ partyId: m.principal.partyId, cardId: c.id, tokenId: 'token-1', authId: 'auth-1', amount: money(100n, 'USD'), mcc: '5814', country: 'IL', merchantName: 'Cafe' }, clock.now());
    const spies = processorSpies();
    expect((await approve(m, i.id)).body).toMatchObject({ status: 'approved' });
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });
});

describe('a card change refused after its grant ended (T-2252, TST-AGT-006, TST-AGT-008)', () => {
  const end = (m: Member) => revokeGrant(db, app.services.audit, { grantId: m.grantId, partyId: m.principal.partyId, by: { partyId: m.principal.partyId, role: 'member' }, reason: 'member revoked the assistant' }, clock.now());
  async function frozen() {
    const m = await register();
    const c = await card(m);
    await freeze(m, c.id);
    return { m, c, id: await proposeUnfreeze(m) };
  }

  it.each(['ended', 'active'] as const)('answers the refusal; with the grant %s the proposal is declined if ended and given back if active', async (grant) => {
    const { m, c, id } = await frozen();
    vi.spyOn(port, 'setStatus').mockImplementationOnce(async () => {
      if (grant === 'ended') await end(m);
      throw new CardIssuingError('PROVIDER_UNAVAILABLE', 'processor down');
    });
    expect((await approve(m, id)).body).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', detail: expect.any(String) });
    expect((await intent(id)).status).toBe(grant === 'ended' ? 'rejected' : 'pending');
    expect((await app.services.intents.listPending(m.principal.partyId, clock.now())).map((x) => x.id)).toEqual(grant === 'ended' ? [] : [id]);
    expect((await row(c.id)).status).toBe('frozen');
  });

  it('an approval that finds the grant ended leaves a change another approval is applying to be finished', async () => {
    const { m, c, id } = await frozen();
    const real = port.setStatus.bind(port);
    let second: unknown;
    vi.spyOn(port, 'setStatus').mockImplementationOnce(async (...a) => {
      await end(m);
      second = (await approve(m, id)).body;
      expect((await intent(id)).status).toBe('pending');
      return real(...a);
    });
    expect((await approve(m, id)).body).toMatchObject({ status: 'approved' });
    expect(second).toMatchObject({ code: 'AGENT_NOT_ALLOWED' });
    expect((await row(c.id)).status).toBe('active');
  });
});

describe('what can be proposed', () => {
  it.each([
    ['a zero limit', '0'],
    ['a negative limit', '-5'],
    ['a malformed limit', 'ten'],
  ])('%s is a tool error and stores no intent', async (_name, minor) => {
    const m = await register();
    const before = await intentCount();
    expect(await tool(m, 'propose_limit_change', { dailyLimit: ils(minor) })).toMatchObject({ isError: true });
    expect(await intentCount()).toBe(before);
  });

  it('a member with no card, or with no frozen card to unfreeze, gets a tool error and no intent', async () => {
    const none = await register({ card: false });
    const active = await register();
    const before = await intentCount();
    expect(await tool(none, 'propose_limit_change', { dailyLimit: ils('5000') })).toMatchObject({ isError: true });
    expect(await tool(none, 'unfreeze_card')).toMatchObject({ isError: true });
    expect(await tool(active, 'unfreeze_card')).toMatchObject({ isError: true });
    expect(await intentCount()).toBe(before);
  });

  it('an unknown action, another member and a member with no card are refused with their codes', async () => {
    const m = await register();
    const none = await register({ card: false });
    const other = await register();
    const before = await intentCount();
    const propose = (who: Member, payload: Record<string, unknown>) => app.services.intents.propose({ grantId: who.grantId, partyId: who.principal.partyId, kind: 'limit_change', payload }, clock.now());
    await expect(propose(m, { action: 'close', dailyLimit: ils('1') })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(propose(m, { action: 'agent_purchase', amount: ils('1') })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(propose(m, { action: 'set_daily_limit', memberPartyId: other.principal.partyId, dailyLimit: ils('1') })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(propose(none, { action: 'unfreeze' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await intentCount()).toBe(before);
  });
});

// What the approval screen reads (T-1867): the change as structured fields from the stored proposal and the
// member's own card.
describe('the member\'s view says what a card proposal would change (TST-AGT-006)', () => {
  type View = { id: string; change?: Record<string, unknown>; approvalValidMinutes?: number };
  const get = async (m: Member, url: string) => (await dispatch(app, { method: 'GET', url, headers: { authorization: `Bearer ${m.accessToken}` }, rawBody: '', now: clock.now() })).body;
  const one = async (m: Member, id: string) => expectMemberIntent((await get(m, `/v1/intents/${id}`)) as View);
  const listed = async (m: Member) => ((await get(m, '/v1/intents')) as { items: View[] }).items.map(expectMemberIntent);

  it('a pending unfreeze names the action and the last four digits, with no limit; get, list and decline answer alike', async () => {
    const m = await register();
    const c = await card(m);
    await freeze(m, c.id);
    expect((await controls(m, c.id, { dailyLimit: ils('900') })).status).toBe(200);
    const id = await proposeUnfreeze(m);
    const view = await one(m, id);
    expect(view.change).toEqual({ action: 'unfreeze', cardLast4: c.last4, lockedByFunder: false });
    expect(view).not.toHaveProperty('approvalValidMinutes');
    expect(await listed(m)).toEqual([view]);
    const declined = expectMemberIntent((await post(m, `/v1/intents/${id}/decline`, {}, {})).body as View);
    expect(declined.change).toEqual(view.change);
    expect(declined).toEqual(await one(m, id));
  });

  it('a proposal on a card not yet activated names no digits, in get, list, decline and approval; active, it names them (TST-CRD-009)', async () => {
    const m = await register();
    const c = await card(m);
    await db.query(`update cards.card set status = 'inactive', type = 'physical' where id = $1`, [c.id]);
    const [declinedId, approvedId] = [await proposeLimit(m, '100'), await proposeLimit(m)];
    const proposed = { action: 'set_daily_limit', dailyLimit: ils('5000'), lockedByFunder: false };
    expect((await one(m, approvedId)).change).toEqual(proposed);
    const declined = expectMemberIntent((await post(m, `/v1/intents/${declinedId}/decline`, {}, {})).body as View);
    expect(declined.change).toEqual({ ...proposed, dailyLimit: ils('100') });
    for (const view of await listed(m)) expect(view.change).not.toHaveProperty('cardLast4');
    const approved = await approve(m, approvedId);
    expect(approved.body).toMatchObject({ status: 'approved' });
    expect(JSON.stringify(approved.body)).not.toContain('cardLast4');
    await db.query(`update cards.card set status = 'active' where id = $1`, [c.id]);
    expect((await one(m, approvedId)).change).toEqual({ ...proposed, cardLast4: c.last4 });
    expect((await listed(m)).map((v) => v.change?.['cardLast4'])).toEqual([c.last4, c.last4]);
  });

  it('a pending limit names the new limit beside the card\'s current one, read as of now; a decided one keeps only the new', async () => {
    const m = await register();
    const c = await card(m);
    const id = await proposeLimit(m);
    const proposed = { action: 'set_daily_limit', cardLast4: c.last4, dailyLimit: ils('5000'), lockedByFunder: false };
    expect((await one(m, id)).change).toEqual(proposed);
    expect((await controls(m, c.id, { dailyLimit: ils('900') })).status).toBe(200);
    expect((await one(m, id)).change).toEqual({ ...proposed, currentDailyLimit: ils('900') });
    expect((await controls(m, c.id, { dailyLimit: { minor: '700', currency: 'USD' } })).status).toBe(200);
    expect((await listed(m))[0]!.change).toEqual({ ...proposed, currentDailyLimit: { minor: '700', currency: 'USD' } });
    expect((await approve(m, id)).status).toBe(200);
    expect((await one(m, id)).change).toEqual(proposed);

    const declined = await proposeLimit(m, '100');
    const answer = expectMemberIntent((await post(m, `/v1/intents/${declined}/decline`, {}, {})).body as View);
    expect(answer.change).toEqual({ ...proposed, dailyLimit: ils('100') });
  });

  it('a waiting proposal on a card closed since answers no change, for it can no longer be approved; a decided one still names it', async () => {
    const m = await register();
    const c = await card(m);
    const declined = await proposeLimit(m, '100');
    expect((await post(m, `/v1/intents/${declined}/decline`, {}, {})).status).toBe(200);
    const waiting = await proposeLimit(m);
    await db.query(`update cards.card set status = 'closed' where id = $1`, [c.id]);
    expect(await one(m, waiting)).not.toHaveProperty('change');
    expect((await one(m, declined)).change).toEqual({ action: 'set_daily_limit', cardLast4: c.last4, dailyLimit: ils('100'), lockedByFunder: false });
  });

  it('the last four characters answer as the card holds them, letters included', async () => {
    const m = await register();
    const c = await card(m);
    await db.query(`update cards.card set last4 = 'a_9Z' where id = $1`, [c.id]);
    expect((await one(m, await proposeLimit(m))).change).toMatchObject({ cardLast4: 'a_9Z' });
  });

  it('a proposal past its 24 h answers no current limit, swept or not', async () => {
    const m = await register();
    const c = await card(m);
    expect((await controls(m, c.id, { dailyLimit: ils('900') })).status).toBe(200);
    const id = await proposeLimit(m);
    const later = new Date(clock.now().getTime() + INTENT_TTL_MS + 1);
    expect(expectMemberIntent(await app.services.intents.getForMember(m.principal.partyId, id, later))).toMatchObject({ status: 'expired', change: { action: 'set_daily_limit' } });
    expect((await app.services.intents.getForMember(m.principal.partyId, id, later)).change).not.toHaveProperty('currentDailyLimit');
  });

  it('lockedByFunder follows the funder\'s lock on the daily limit and its release, and is false for an unfreeze', async () => {
    const funder = await register();
    const kid = await register();
    const s = app.services;
    await s.plans.ensurePlan('club', 'Zuz');
    await s.plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    const membership = await s.memberships.create({ idempotencyKey: `v-${kid.principal.partyId}`, memberPartyId: kid.principal.partyId, funderPartyId: funder.principal.partyId, funderEmail: 'funder@example.com', planCode: 'club' }, clock.now());
    await s.memberships.setStatus(membership.id, 'active', clock.now());
    const c = await card(kid);
    const id = await proposeLimit(kid);
    expect((await controls(funder, c.id, { dailyLimit: ils('1000') })).status).toBe(200);
    await freeze(kid, c.id);
    const unfreeze = await proposeUnfreeze(kid);
    expect((await one(kid, id)).change).toMatchObject({ lockedByFunder: true, currentDailyLimit: ils('1000') });
    expect((await one(kid, unfreeze)).change).toMatchObject({ lockedByFunder: false });
    expect((await controls(funder, c.id, { release: ['dailyLimit'] })).status).toBe(200);
    expect((await one(kid, id)).change).toMatchObject({ lockedByFunder: false });
  });

  it('a page of ten proposals reads the card rows in one query', async () => {
    const m = await register();
    const c = await card(m);
    for (let i = 1; i <= 10; i++) await proposeLimit(m, String(i * 100));
    const cardQueries: string[] = [];
    const counting: Database = {
      query: (sql, params) => {
        if (sql.includes('cards.card')) cardQueries.push(sql);
        return db.query(sql, params);
      },
      transaction: (fn) => db.transaction(fn),
    };
    const s = app.services;
    const service = new IntentService(counting, s.transfers, s.stepUp, { p2p: s.p2p, loads: s.loads, cards: s.cards }, new StaticFlags());
    const items = await service.listForMember(m.principal.partyId, undefined, clock.now());
    expect(items.map((x) => expectMemberIntent(x).change?.cardLast4)).toEqual(Array(10).fill(c.last4));
    expect(cardQueries).toHaveLength(1);
  });
});

describe('a card change being applied holds its intent (T-2100)', () => {
  const conflict = { code: 'IDEMPOTENCY_CONFLICT' };
  const after = (ms: number) => new Date(clock.now().getTime() + ms);
  const approveWith = async (svc: IntentService, m: Member, id: string) => svc.approve(makeRequest({ method: 'POST', path: '/x', headers: { 'X-Step-Up': await freshStepUp(m) }, principal: m.principal, now: clock.now() }), id, `k-${uuidv7()}`);

  /** A service whose card change stops before it is applied, until released; released with an error, it applies nothing. */
  function held() {
    let entered!: () => void;
    let release!: (fail?: Error) => void;
    let calls = 0;
    const reached = new Promise<void>((r) => (entered = r));
    const gate = new Promise<Error | undefined>((r) => (release = r));
    const s = app.services;
    const cards: IntentMoney['cards'] = {
      forParty: (p) => s.cards.forParty(p),
      updateControls: (...a) => s.cards.updateControls(...a),
      setStatus: async (...a) => {
        calls += 1;
        entered();
        const fail = await gate;
        if (fail) throw fail;
        return s.cards.setStatus(...a);
      },
    };
    return { svc: new IntentService(db, s.transfers, s.stepUp, { p2p: s.p2p, loads: s.loads, cards }, new StaticFlags()), reached, release, calls: () => calls };
  }
  async function frozen() {
    const m = await register();
    const c = await card(m);
    await freeze(m, c.id);
    return { m, c, id: await proposeUnfreeze(m) };
  }

  it('a decline, a sweep and a second approval wait their turn: the first approval ends approved with one change', async () => {
    const { m, c, id } = await frozen();
    const h = held();
    const approval = approveWith(h.svc, m, id);
    await h.reached;
    await expect(app.services.intents.reject(m.principal, id, clock.now())).rejects.toMatchObject(conflict);
    await app.services.intents.expire(after(CARD_CHANGE_WINDOW_MS - 1));
    await expect(approveWith(h.svc, m, id)).rejects.toMatchObject(conflict);
    expect((await intent(id)).status).toBe('pending');
    h.release();
    expect((await approval).intent.status).toBe('approved');
    expect(h.calls()).toBe(1);
    expect((await row(c.id)).status).toBe('active');
  });

  it('an approval that finds the intent approved by another meanwhile does not apply the change again', async () => {
    const { m, c, id } = await frozen();
    const s = app.services;
    let first = true;
    const spies: ReturnType<typeof processorSpies>[] = [];
    const racing: Database = {
      query: async (text, params) => {
        if (first && /set applying_until = \$2/.test(text)) {
          first = false;
          expect((await approve(m, id)).status).toBe(200);
          await freeze(m, c.id);
          spies.push(processorSpies());
        }
        return db.query(text, params);
      },
      transaction: (fn) => db.transaction(fn),
    };
    const svc = new IntentService(racing, s.transfers, s.stepUp, { p2p: s.p2p, loads: s.loads, cards: s.cards }, new StaticFlags());
    expect((await approveWith(svc, m, id)).intent.status).toBe('approved');
    for (const spy of spies[0]!) expect(spy).not.toHaveBeenCalled();
    expect((await row(c.id)).status).toBe('frozen');
  });

  it('a sweep past the deadline leaves an intent whose card change is being applied', async () => {
    const { m, id } = await frozen();
    clock.advance(INTENT_TTL_MS - 1000);
    const h = held();
    const approval = approveWith(h.svc, m, id);
    await h.reached;
    await app.services.intents.expire(after(2000));
    await expect(app.services.intents.reject(m.principal, id, after(2000))).rejects.toMatchObject(conflict);
    expect((await intent(id)).status).toBe('pending');
    h.release();
    expect((await approval).intent.status).toBe('approved');
  });

  it('a refused card change frees the intent at once: it can be declined', async () => {
    const { m, c, id } = await frozen();
    const h = held();
    const approval = approveWith(h.svc, m, id);
    approval.catch(() => undefined);
    await h.reached;
    h.release(new Error('refused'));
    await expect(approval).rejects.toThrow('refused');
    expect((await app.services.intents.reject(m.principal, id, clock.now())).status).toBe('rejected');
    expect((await row(c.id)).status).toBe('frozen');
  });

  it('an approval that never answered holds its intent for the window only', async () => {
    const { m, id } = await frozen();
    const h = held();
    const approval = approveWith(h.svc, m, id);
    approval.catch(() => undefined);
    await h.reached;
    await expect(app.services.intents.reject(m.principal, id, after(CARD_CHANGE_WINDOW_MS - 1))).rejects.toMatchObject(conflict);
    expect((await app.services.intents.reject(m.principal, id, after(CARD_CHANGE_WINDOW_MS))).status).toBe('rejected');
    h.release(new Error('gone'));
    await expect(approval).rejects.toThrow('gone');
    expect((await intent(id)).status).toBe('rejected');
  });
});
