// T-1973 GET /cards/{id}/controls over the dispatcher (REQ-CRD-005): the funder of a member's card reads its status,
// last four digits, the four controls the funder screen sets and the keys the funder holds, and nothing else. The owner,
// a former funder, another member's funder, a stranger and a funder whose membership is not running get 404 alike.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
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

describe('what a change answers the funder (T-1973)', () => {
  const status = (p: Person, to: 'frozen' | 'active', key: string) => p.send('POST', `/cards/${cardId}/status`, { 'idempotency-key': key, 'x-step-up': p.stepUp }, { status: to });

  it.each(['virtual', 'physical'])('a %s card: controls, freeze and unfreeze answer 200 with no wallet token or shipping', async (type) => {
    await db.query(`update cards.card set type = $2 where id = $1`, [cardId, type]);
    const patched = await ben.send('PATCH', `/cards/${cardId}/controls`, { 'idempotency-key': `patch-${type}` }, { online: true });
    const answers = [patched, await status(ben, 'frozen', `freeze-${type}`), await status(ben, 'frozen', `freeze-again-${type}`), await status(ben, 'active', `unfreeze-${type}`)];
    for (const r of answers) {
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ tokens: [] });
      expect(r.body).not.toHaveProperty('shipping');
    }
    await db.query(`update cards.card set locked_by_funder = '{}' where id = $1`, [cardId]);
  });

  it('the owner still gets the wallet tokens back from a change', async () => {
    expect((await status(dana, 'frozen', 'owner-freeze-1')).body).toMatchObject({ tokens: [{ wallet: 'apple', deviceId: 'iphone-1' }] });
  });
});
