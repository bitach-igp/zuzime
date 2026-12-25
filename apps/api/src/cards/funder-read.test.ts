// T-1973 GET /cards/{id}/controls over the dispatcher (REQ-CRD-005): the funder of a member's card reads its status,
// last four digits, the four controls the funder screen sets and the keys the funder holds, and nothing else. The owner,
// a former funder, another member's funder, a stranger and a funder whose membership is not running get 404 alike.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { CardIssuingError, CardIssuingSimulator, SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';

let db: TestDatabase;
let app: App;
const NOW = new Date('2026-11-01T09:00:00Z');
let phones = 0;

type Person = { party: string; send: (method: string, url: string, headers?: Record<string, string>, body?: unknown) => Promise<{ status: number; body?: unknown }>; stepUp: string };
let ben: Person; // Dana's funder
let dana: Person; // the card's owner
let avi: Person; // funds Noa, not Dana
let noa: Person;
let tal: Person; // nobody to Dana
let cardId = '';
let noaCardId = '';
let membershipId = '';

async function person(): Promise<Person> {
  const s = app.services;
  const n = ++phones;
  const started = await s.otp.start({ phone: `+97250300${String(n).padStart(4, '0')}`, locale: 'en' });
  const { otpSessionToken } = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const at = { otpSessionToken: otpSessionToken!, deviceId: `phone-${n}`, deviceName: 'Phone' };
  const first = await s.passkeys.register(at);
  const access = (await s.passkeys.register({ ...at, response: await device.register(first.options!) })).tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate((await s.stepUp.start(principal)).options))).stepUpToken;
  const send: Person['send'] = (method, url, headers = {}, body) => dispatch(app, { method, url: `/v1${url}`, headers: { authorization: `Bearer ${access}`, ...headers }, rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
  return { party: principal.partyId, send, stepUp };
}

async function withCard(p: Person): Promise<string> {
  const kyc = await app.services.kyc.start(p.party, 'T2', `kyc-${p.party}`, NOW);
  await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${p.party}`, sessionId: kyc.sessionId, status: 'approved' }), now: NOW });
  return (await app.services.cards.forParty(p.party))[0]!.id;
}
const funds = async (funder: Person, member: Person) => (await app.services.memberships.create({ idempotencyKey: `funds-${member.party}`, memberPartyId: member.party, funderPartyId: funder.party, funderEmail: 'funder@example.com', planCode: 'demo-club-us' }, NOW)).id;
const membership = (status: string) => db.query(`update billing.membership set status = $2 where id = $1`, [membershipId, status]);
const read = (p: Person, id = cardId) => p.send('GET', `/cards/${id}/controls`);

const NARROW = () => ({
  id: cardId,
  status: 'active',
  last4: expect.stringMatching(/^\d{4}$/),
  controls: { online: true, atm: false, blockedMccs: [] },
  lockedByFunder: [],
});

beforeAll(async () => {
  db = await createTestDatabase();
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'card.virtual': true }) });
  await app.services.plans.ensurePlan('demo-club-us', 'Demo Club US');
  await app.services.plans.createVersion({ planCode: 'demo-club-us', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  [ben, dana, avi, noa, tal] = [await person(), await person(), await person(), await person(), await person()];
  cardId = await withCard(dana);
  noaCardId = await withCard(noa);
  membershipId = await funds(ben, dana);
  await funds(avi, noa);
  // What a funder must not see: a wallet token on the card.
  await db.query(`insert into cards.card_token (token_id, card_id, wallet, device_id, status) values ('tok_t1973', $1, 'apple', 'iphone-1', 'active')`, [cardId]);
}, 60_000);
beforeEach(async () => {
  await membership('active');
  await db.query(`update cards.card set status = 'active', type = 'virtual' where id = $1`, [cardId]);
});
afterAll(async () => db.close());

describe('GET /cards/{id}/controls, the funder read (T-1973, TST-CRD-005)', () => {
  it('answers the funder with what the controls screen needs and nothing more', async () => {
    const r = await read(ben);
    expect(r.status).toBe(200);
    expect(r.body).toEqual(NARROW());
  });

  it('leaves out the limits and the agent setting, and carries the countries and the locks', async () => {
    const patch = { dailyLimit: { minor: '5000', currency: 'ILS' }, allowedCountries: ['IL'], agentPurchases: { mode: 'with_approval' } };
    expect((await ben.send('PATCH', `/cards/${cardId}/controls`, { 'idempotency-key': 'set-limit-01' }, patch)).status).toBe(200);
    expect((await read(ben)).body).toEqual({ ...NARROW(), controls: { online: true, atm: false, blockedMccs: [], allowedCountries: ['IL'] }, lockedByFunder: ['dailyLimit', 'allowedCountries', 'agentPurchases'] });
    await db.query(`update cards.card set controls = $2, locked_by_funder = '{}' where id = $1`, [cardId, JSON.stringify({ blockedMccs: [], atm: false, online: true, agentPurchases: { mode: 'off' } })]);
  });

  it.each(['active', 'past_due', 'paused'])('reads while the membership is %s', async (status) => {
    await membership(status);
    expect((await read(ben)).status).toBe(200);
  });

  it.each(['incomplete', 'cancelled'])('is 404 while the membership is %s', async (status) => {
    await membership(status);
    expect(await read(ben)).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
  });

  it('is 404, in the same words, for the owner, a former funder, another member’s funder, a stranger and an unknown card', async () => {
    const unknown = await read(ben, uuidv7(NOW));
    await membership('cancelled');
    const former = await read(ben);
    await membership('active');
    const answers = [unknown, former, await read(dana), await read(avi), await read(tal), await read(noa), await read(ben, noaCardId), await read(ben, 'not-an-id')];
    for (const r of answers) expect(r).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    const words = answers.map((r) => { const b = r.body as { title?: string; detail?: string }; return `${b.title} ${b.detail}`; });
    expect(new Set(words).size).toBe(1);
    expect((await read(avi, noaCardId)).status).toBe(200);
  });

  it('needs a signed-in caller, and leaves the owner’s read to the owner', async () => {
    expect((await dispatch(app, { method: 'GET', url: `/v1/cards/${cardId}/controls`, headers: {}, rawBody: '', now: NOW })).status).toBe(401);
    expect((await ben.send('GET', `/cards/${cardId}`)).status).toBe(404);
    expect((await dana.send('GET', `/cards/${cardId}`)).status).toBe(200);
  });
});

describe('a card not yet activated (TST-CRD-009, REQ-CRD-009)', () => {
  const key = (n: number) => ({ 'idempotency-key': `digits-patch-${n}` });
  // The funder's patch and the owner's name different controls: a key the funder sets is locked for the owner.
  const patch = (p: Person, n: number) => p.send('PATCH', `/cards/${cardId}/controls`, key(n), p === ben ? { online: true } : { atm: false });
  afterAll(async () => void (await db.query(`update cards.card set locked_by_funder = '{}' where id = $1`, [cardId])));

  it('answers neither the funder nor the owner its digits, in a read or a change, until it is active', async () => {
    await db.query(`update cards.card set status = 'inactive', type = 'physical' where id = $1`, [cardId]);
    const { last4: _, ...without } = NARROW();
    const inactive = [await read(ben), await patch(ben, 1)];
    for (const r of inactive) expect(r).toMatchObject({ status: 200, body: { id: cardId, status: 'inactive' } });
    expect(inactive[0]!.body).toEqual({ ...without, status: 'inactive' });
    const owners = [await patch(dana, 2), await dana.send('GET', `/cards/${cardId}`)];
    for (const r of owners) expect(r).toMatchObject({ status: 200, body: { id: cardId, type: 'physical', status: 'inactive' } });
    for (const r of [...inactive, ...owners]) expect(r.body).not.toHaveProperty('last4');

    await db.query(`update cards.card set status = 'active' where id = $1`, [cardId]);
    for (const r of [await read(ben), await patch(ben, 3), await patch(dana, 4)]) expect(r.body).toMatchObject({ last4: expect.stringMatching(/^\d{4}$/) });
  });
});

describe('what a change answers the funder (T-1973)', () => {
  const status = (p: Person, to: 'frozen' | 'active', key: string) => p.send('POST', `/cards/${cardId}/status`, { 'idempotency-key': key, 'x-step-up': p.stepUp }, { status: to });

  it.each(['virtual', 'physical'])('a %s card: controls, freeze and unfreeze answer 200 with no wallet token or shipping', async (type) => {
    await db.query(`update cards.card set type = $2 where id = $1`, [cardId, type]);
    const patched = await ben.send('PATCH', `/cards/${cardId}/controls`, { 'idempotency-key': `patch-${type}` }, { online: true });
    const answers = [patched, await status(ben, 'frozen', `freeze-${type}`), await status(ben, 'frozen', `freeze-again-${type}`), await status(ben, 'active', `unfreeze-${type}`)];
    // The narrow FunderCard (T-1976): no token list, shipment, type or limit at all.
    for (const r of answers) {
      expect(r.status).toBe(200);
      expect(Object.keys(r.body as object).sort()).toEqual(['controls', 'id', 'last4', 'lockedByFunder', 'status']);
      expect(Object.keys((r.body as { controls: object }).controls).sort()).toEqual(['atm', 'blockedMccs', 'online']);
    }
    await db.query(`update cards.card set locked_by_funder = '{}' where id = $1`, [cardId]);
  });

  it('the owner still gets the wallet tokens back from a change', async () => {
    expect((await status(dana, 'frozen', 'owner-freeze-1')).body).toMatchObject({ tokens: [{ wallet: 'apple', deviceId: 'iphone-1' }] });
  });
});

describe('who may change a card, and what each is answered (T-1976, TST-CRD-005)', () => {
  let seq = 0;
  const key = () => `t1976-${String(++seq).padStart(6, '0')}`;
  const patch = (p: Person, body: object = { online: false }, id = cardId) => p.send('PATCH', `/cards/${id}/controls`, { 'idempotency-key': key() }, body);
  const status = (p: Person, to: 'frozen' | 'active' | 'closed', id = cardId) => p.send('POST', `/cards/${id}/status`, { 'idempotency-key': key(), 'x-step-up': p.stepUp }, { status: to });
  const stored = async () => (await db.query<{ status: string; controls: unknown; locked_by_funder: string[] }>(`select status, controls, locked_by_funder from cards.card where id = $1`, [cardId])).rows[0]!;
  const reset = () => db.query(`update cards.card set controls = $2, locked_by_funder = '{}' where id = $1`, [cardId, JSON.stringify({ blockedMccs: [], atm: false, online: true, agentPurchases: { mode: 'off' } })]);
  beforeEach(async () => void (await reset()));

  it('answers the funder the narrow shape, with what changed', async () => {
    const r = await patch(ben, { online: false, dailyLimit: { minor: '5000', currency: 'ILS' } });
    expect(r).toMatchObject({ status: 200 });
    expect(r.body).toEqual({ ...NARROW(), controls: { online: false, atm: false, blockedMccs: [] }, lockedByFunder: ['online', 'dailyLimit'] });
    expect((await status(ben, 'frozen')).body).toEqual({ ...NARROW(), status: 'frozen', controls: { online: false, atm: false, blockedMccs: [] }, lockedByFunder: ['online', 'dailyLimit'] });
  });

  it.each(['active', 'past_due', 'paused'])('the funder changes while the membership is %s', async (state) => {
    await membership(state);
    expect((await patch(ben)).status).toBe(200);
    expect((await status(ben, 'frozen')).status).toBe(200);
    expect((await status(ben, 'active')).status).toBe(200);
  });

  it.each(['incomplete', 'cancelled'])('is 404 and changes nothing while the membership is %s, as the read is', async (state) => {
    await membership(state);
    const before = await stored();
    for (const r of [await patch(ben), await status(ben, 'frozen'), await status(ben, 'active')]) expect(r).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    expect(await stored()).toEqual(before);
  });

  it('someone tied to the member by a funding link alone neither reads nor changes the card', async () => {
    const invite = uuidv7(NOW);
    await db.query(
      `insert into billing.funding_link_invite (id, idempotency_key, kind, funder_party_id, member_name, contact_kind, contact, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
       values ($1, 'link-t1976', 'from_funder', $2, 'Dana', 'email', 'dana@example.com', 'hash-t1976', 'open', $3, $4, $2, $4)`,
      [invite, tal.party, new Date(NOW.getTime() + 86_400_000), NOW],
    );
    await db.query(`insert into billing.funding_link (id, member_party_id, funder_party_id, source, invite_id, status, created_at) values ($1, $2, $3, 'funder_invite', $4, 'active', $5)`, [uuidv7(NOW), dana.party, tal.party, invite, NOW]);
    const before = await stored();
    for (const r of [await read(tal), await patch(tal), await status(tal, 'frozen'), await status(tal, 'closed')]) expect(r).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    expect(await stored()).toEqual(before);
  });

  it('a closed card: the funder reads it as closed, and no change is made', async () => {
    await db.query(`update cards.card set status = 'closed' where id = $1`, [cardId]);
    expect((await read(ben)).body).toMatchObject({ status: 'closed' });
    const before = await stored();
    for (const r of [await patch(ben), await status(ben, 'frozen'), await status(ben, 'active')]) expect(r).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
    expect(await status(ben, 'closed')).toMatchObject({ status: 404 });
    expect(await stored()).toEqual(before);
  });

  it('a member who funds themselves is the owner: the full card from a change, no funder read, no locks', async () => {
    await db.query(`update billing.membership set funder_party_id = member_party_id where id = $1`, [membershipId]);
    try {
      const r = await patch(dana);
      expect(r.body).toMatchObject({ type: 'virtual', tokens: [{ wallet: 'apple' }], lockedByFunder: [] });
      expect((await status(dana, 'frozen')).body).toMatchObject({ type: 'virtual', tokens: [{ wallet: 'apple' }] });
      expect(await read(dana)).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
      expect(await patch(ben)).toMatchObject({ status: 404 });
    } finally {
      await db.query(`update billing.membership set funder_party_id = $2 where id = $1`, [membershipId, ben.party]);
    }
  });

  it('an owner’s change to a physical card answers 200 without the shipment when the processor cannot be read afterwards', async () => {
    await db.query(`update cards.card set type = 'physical' where id = $1`, [cardId]);
    const down = vi.spyOn(CardIssuingSimulator.prototype, 'getCard').mockRejectedValue(new CardIssuingError('PROVIDER_UNAVAILABLE', 'down'));
    try {
      const answers = [await patch(dana), await status(dana, 'frozen'), await status(dana, 'frozen'), await status(dana, 'active')];
      expect(down).toHaveBeenCalled();
      for (const r of answers) {
        expect(r).toMatchObject({ status: 200, body: { id: cardId, type: 'physical' } });
        expect(r.body).not.toHaveProperty('shipping');
      }
      expect((await stored()).controls).toMatchObject({ online: false });
      // A repeat of an activation or a close that already landed is the same.
      const activated = await dana.send('POST', `/cards/${cardId}/activate`, { 'idempotency-key': key(), 'x-step-up': dana.stepUp }, { last4: '0000' });
      expect(activated).toMatchObject({ status: 200, body: { status: 'active' } });
      await db.query(`update cards.card set status = 'closed' where id = $1`, [cardId]);
      expect(await status(dana, 'closed')).toMatchObject({ status: 200, body: { status: 'closed' } });
      // A plain read has landed nothing: it still says the processor is unavailable.
      expect((await dana.send('GET', `/cards/${cardId}`)).status).toBe(503);
    } finally {
      down.mockRestore();
    }
  });
});
