// T-1391 (TST-PAY-010, send-again prefill, server half; REQ-PAY-010): GET /p2p/recipients/{partyId}/last-context answers the caller's OWN most
// recently sent wizard values for that recipient, each re-checked against today's lists. Rules under test: "last" is the newest send by
// created_at, ties by the create event (never the transfer id, never the latest event); per sender, never across senders; only a p2p send
// with both context rows, in any state but `created`; a field that fails today's lists or today's text rule is dropped, never an error; a
// name or connection that cannot be opened is dropped quietly; bearer only, three flags, no staff; no oracle about the recipient.
// (The least-data and contract tests are T-1393.)
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { staffFor } from '../test-staff.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { RECIPIENT_CATEGORIES } from '../identity/recipient-profile.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { runLoad } from '../wallet/loads.ts';
import { LastRecipientContextReader } from './last-context.ts';
import { QUALIFICATION_BASES } from './qualification-basis.ts';
import { CONTEXT_COL, NAME_COL, RECIPIENT_CONTEXT_FLAG, SEND_WIZARD_FLAG } from './send.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
let staffKey: CryptoKey;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const NOW = new Date('2026-11-10T09:00:00Z');
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
let p2pFlag = true;
let contextFlag = true;
let wizardFlag = true;
const ORGS = [{ id: 'camp-zuz', name: 'Camp Zuz Fund' }, { id: 'yeshiva-aid', name: 'Yeshiva Aid' }];
const orgs: { id: string; name: string }[] = [...ORGS];

interface Member {
  partyId: string;
  access: string;
  stepUp: string;
}

async function register(phone: string): Promise<Member> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  const session = await s.kyc.start(principal.partyId, 'T1', `kyc-${principal.partyId}`, NOW);
  await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-kyc-${principal.partyId}`, sessionId: session.sessionId, status: 'approved' }), now: NOW });
  return { partyId: principal.partyId, access, stepUp };
}

const send = (from: Member, body: Record<string, unknown>, now: Date = NOW) => dispatch(app, { method: 'POST', url: '/v1/transfers', headers: { authorization: `Bearer ${from.access}`, 'idempotency-key': fresh(), 'x-step-up': from.stepUp }, rawBody: JSON.stringify(body), now });
const get = (m: Member, partyId: string, bearer: string = m.access) => dispatch(app, { method: 'GET', url: `/v1/p2p/recipients/${partyId}/last-context`, headers: { authorization: `Bearer ${bearer}` }, rawBody: '', now: NOW });
const ils = (minor: string) => ({ minor, currency: 'ILS' });
const fund = (m: Member, minor: bigint) => runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(minor, 'ILS'), paymentMethodId: 'pm_ok' }, `fund-${m.partyId}-${minor}`, NOW);
const five = (over: Record<string, unknown> = {}) => ({ recipientName: 'Dani Levi', category: 'camper', israelConnection: 'Camp Ramah this summer', qualificationBasis: 'youth_program_or_camp', organizationId: 'camp-zuz', ...over });
const sendFive = (from: Member, to: Member, ctx: Record<string, unknown>, now: Date = NOW, amount = '5000') => send(from, { toPartyId: to.partyId, amount: ils(amount), recipientContext: ctx }, now);
const idOf = async (r: Awaited<ReturnType<typeof send>>) => {
  expect(r.status).toBe(201);
  return (r.body as { id: string }).id;
};
let n = 0;
const fresh = () => `last-ctx-key-${++n}-${Math.random().toString(36).slice(2, 8)}`;
const count = async (sql: string) => (await db.query<{ n: number }>(sql)).rows[0]!.n;

interface Plant {
  from: string;
  to: string;
  state?: string;
  kind?: string;
  when?: Date;
  /** Give it the T-1105 row (default true) and the wizard row (default true). */
  context?: boolean;
  wizard?: boolean;
  name?: string | Buffer;
  category?: string;
  connection?: string | Buffer | null;
  basis?: string;
  org?: string;
}

/** A transfer written straight to the tables, for the states and shapes a real send cannot be put into. */
async function plant(o: Plant): Promise<string> {
  const id = uuidv7(o.when ?? NOW);
  const when = o.when ?? NOW;
  const state = o.state ?? 'settled';
  await db.query(`insert into ops.transfer (id, idempotency_key, kind, from_party_id, to_party_id, amount_minor, currency, state, created_at, updated_at, market) values ($1, $2, $3, $4, $5, 1000, 'ILS', $6, $7, $7, 'IL')`, [id, fresh(), o.kind ?? 'p2p', o.from, o.to, state, when]);
  await db.query('insert into ops.transfer_event (transfer_id, from_state, to_state, at) values ($1, null, $2, $3)', [id, 'created', when]);
  if (o.context !== false) {
    const conn = o.connection === undefined ? pii.seal('Planted connection', CONTEXT_COL) : typeof o.connection === 'string' ? pii.seal(o.connection, CONTEXT_COL) : o.connection;
    await db.query('insert into ops.transfer_recipient_context (transfer_id, category, israel_connection, created_at) values ($1, $2, $3, $4)', [id, o.category ?? 'camper', conn, when]);
  }
  if (o.wizard !== false) {
    const name = typeof o.name === 'string' || o.name === undefined ? pii.seal(o.name ?? 'Planted Name', NAME_COL) : o.name;
    await db.query('insert into ops.transfer_send_wizard (transfer_id, recipient_name, qualification_basis, organization_id, created_at) values ($1, $2, $3, $4, $5)', [id, name, o.basis ?? 'volunteering', o.org ?? 'camp-zuz', when]);
  }
  return id;
}

let a: Member;
let b: Member;
let c: Member;

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  const pair = await generateKeyPair('ES256');
  staffKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  const flags = new StaticFlags(undefined, { 'wallet.enabled': true, 'phase1.accountErasure': true });
  const isOn = (k: string) => (k === RECIPIENT_CONTEXT_FLAG ? contextFlag : k === SEND_WIZARD_FLAG ? wizardFlag : k === 'p2p.enabled' ? p2pFlag : flags.isOn(k));
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: { isOn, keys: () => flags.keys() }, pii, identity: new PostgresIdentityRepository(db, pii), staffJwks: [jwk], sendWizardOrganizations: orgs });
  a = await register('+972501391001');
  b = await register('+972501391002');
  c = await register('+972501391004');
  await db.query('update ops.risk_limit set p2p_monthly_minor = 100000000000');
  await fund(a, 900_000n);
  await fund(b, 900_000n);
  await fund(c, 900_000n);
}, 90_000);
afterAll(async () => db.close());
afterEach(() => {
  p2pFlag = true;
  contextFlag = true;
  wizardFlag = true;
  orgs.splice(0, orgs.length, ...ORGS);
  vi.restoreAllMocks();
});

describe('(a) the last send wins', () => {
  it('two sends with different five values: the second send is answered, as exactly the five keys', async () => {
    const x = await register('+972501391010');
    const y = await register('+972501391011');
    await fund(x, 100_000n);
    await idOf(await sendFive(x, y, five({ recipientName: 'First Name', category: 'rabbi', israelConnection: 'first connection', qualificationBasis: 'religious_service', organizationId: 'yeshiva-aid' }), at(0)));
    await idOf(await sendFive(x, y, five({ recipientName: 'Second Name', category: 'soldier', israelConnection: 'second connection', qualificationBasis: 'military_service', organizationId: 'camp-zuz' }), at(1)));
    const res = await get(x, y.partyId);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ context: { recipientName: 'Second Name', category: 'soldier', israelConnection: 'second connection', qualificationBasis: 'military_service', organizationId: 'camp-zuz' } });
  });

  it('two sends tied on created_at resolve by their create events, not by the transfer id', async () => {
    const x = await register('+972501391012');
    const y = await register('+972501391013');
    // The later create event holds the SMALLER transfer id: only the event can say which was sent last.
    const high = uuidv7(NOW);
    const low = uuidv7(new Date(NOW.getTime() - 60_000));
    expect(low < high).toBe(true);
    const rows: [string, string][] = [[high, 'Sent First'], [low, 'Sent Second']];
    for (const [id, name] of rows) {
      await db.query(`insert into ops.transfer (id, idempotency_key, kind, from_party_id, to_party_id, amount_minor, currency, state, created_at, updated_at, market) values ($1, $2, 'p2p', $3, $4, 1000, 'ILS', 'settled', $5, $5, 'IL')`, [id, fresh(), x.partyId, y.partyId, NOW]);
      await db.query('insert into ops.transfer_event (transfer_id, from_state, to_state, at) values ($1, null, $2, $3)', [id, 'created', NOW]);
      await db.query('insert into ops.transfer_recipient_context (transfer_id, category, israel_connection, created_at) values ($1, $2, null, $3)', [id, 'other', NOW]);
      await db.query(`insert into ops.transfer_send_wizard (transfer_id, recipient_name, qualification_basis, organization_id, created_at) values ($1, $2, 'other', 'camp-zuz', $3)`, [id, pii.seal(name, NAME_COL), NOW]);
    }
    expect(((await get(x, y.partyId)).body as { context: { recipientName: string } }).context.recipientName).toBe('Sent Second');
  });

  it('an older send whose release came later never beats a newer send', async () => {
    const x = await register('+972501391014');
    const y = await register('+972501391015');
    await fund(x, 300_000n);
    // A new pair over the hold threshold: the first send is held.
    const older = await idOf(await sendFive(x, y, five({ recipientName: 'Older Held' }), at(0), '80000'));
    expect((await app.services.transfers.get(older))?.state).toBe('pending_hold');
    await idOf(await sendFive(x, y, five({ recipientName: 'Newer Send' }), at(1)));
    // The older one's release event arrives last.
    await db.query('insert into ops.transfer_event (transfer_id, from_state, to_state, at) values ($1, $2, $3, $4)', [older, 'pending_hold', 'settled', at(100)]);
    expect(((await get(x, y.partyId)).body as { context: { recipientName: string } }).context.recipientName).toBe('Newer Send');
  });
});

describe('(b) per sender, never across senders', () => {
  it('three senders to one recipient each read their own; the recipient and a stranger read {}', async () => {
    const r2 = await register('+972501391020');
    await idOf(await sendFive(a, r2, five({ recipientName: 'From A', category: 'rabbi' }), at(0)));
    await idOf(await sendFive(b, r2, five({ recipientName: 'From B', category: 'soldier' }), at(1)));
    await idOf(await sendFive(c, r2, five({ recipientName: 'From C', category: 'volunteer' }), at(2)));
    const name = async (m: Member) => ((await get(m, r2.partyId)).body as { context: { recipientName: string } }).context.recipientName;
    expect(await name(a)).toBe('From A');
    expect(await name(b)).toBe('From B');
    expect(await name(c)).toBe('From C');
    // The recipient never sent to A, and a member who never sent to r2 has nothing.
    expect((await get(r2, a.partyId)).body).toEqual({});
    const stranger = await register('+972501391021');
    expect((await get(stranger, r2.partyId)).body).toEqual({});
  });
});

describe('(c) what counts as the last time', () => {
  it('skips a newer T-1105-only send, a transfer still created, a payment request, and context-less p2p rows (as an agent send or a per-diem leg leaves)', async () => {
    const x = await register('+972501391030');
    const y = await register('+972501391031');
    await fund(x, 300_000n);
    await idOf(await sendFive(x, y, five({ recipientName: 'The Real One' }), at(0)));
    // A newer T-1105-only send: the wizard off, the two T-1105 fields only, so no wizard row.
    wizardFlag = false;
    await idOf(await send(x, { toPartyId: y.partyId, amount: ils('5000'), recipientContext: { category: 'other', israelConnection: 'T-1105 only' } }, at(1)));
    wizardFlag = true;
    // A transfer still `created`, both rows present, newer.
    await plant({ from: x.partyId, to: y.partyId, state: 'created', when: at(2), name: 'Still Created' });
    // A paid payment request: a transfer with no context rows.
    const asked = await app.services.requests.create(y.partyId, { payerPartyId: x.partyId, amount: ils('1500') }, fresh(), at(3));
    await app.services.requests.pay(x.partyId, asked.id, at(3));
    // Planted stand-ins, not the real intent or per-diem paths: a p2p transfer with both parties and no context rows, the shape an agent send or a per-diem leg leaves.
    await plant({ from: x.partyId, to: y.partyId, when: at(4), context: false, wizard: false });
    await plant({ from: x.partyId, to: y.partyId, kind: 'p2p', when: at(5), context: false, wizard: false });
    // Only one of the two tables is not enough either.
    await plant({ from: x.partyId, to: y.partyId, when: at(6), wizard: false });
    await plant({ from: x.partyId, to: y.partyId, when: at(7), context: false });
    expect(await count(`select count(*)::int as n from ops.transfer where from_party_id = '${x.partyId}'`)).toBeGreaterThanOrEqual(8);
    expect((await get(x, y.partyId)).body).toMatchObject({ context: { recipientName: 'The Real One' } });
  });

  it('counts a send in any state past created (held, failed, cancelled, reversed)', async () => {
    for (const state of ['submitted', 'pending', 'pending_hold', 'failed', 'cancelled', 'reversed', 'settled']) {
      const x = await register(`+97250139${String(1100 + n)}`);
      const y = await register(`+97250139${String(1200 + n)}`);
      await plant({ from: x.partyId, to: y.partyId, state, name: `State ${state}` });
      expect((await get(x, y.partyId)).body, state).toMatchObject({ context: { recipientName: `State ${state}` } });
    }
  });
});

describe("(d) re-checked against today's lists, field by field", () => {
  const planted = async () => {
    const x = await register(`+97250139${String(1300 + ++n)}`);
    const y = await register(`+97250139${String(1400 + n)}`);
    await plant({ from: x.partyId, to: y.partyId, name: 'Dani Levi', category: 'camper', connection: 'Camp Ramah', basis: 'youth_program_or_camp', org: 'camp-zuz' });
    return { x, y };
  };
  const FULL = { recipientName: 'Dani Levi', category: 'camper', israelConnection: 'Camp Ramah', qualificationBasis: 'youth_program_or_camp', organizationId: 'camp-zuz' };
  const without = (k: string) => Object.fromEntries(Object.entries(FULL).filter(([f]) => f !== k));

  it('an organization removed from configuration comes back without it and with the other four', async () => {
    const { x, y } = await planted();
    expect((await get(x, y.partyId)).body).toEqual({ context: FULL });
    orgs.splice(0, orgs.length, { id: 'yeshiva-aid', name: 'Yeshiva Aid' });
    expect((await get(x, y.partyId)).body).toEqual({ context: without('organizationId') });
    orgs.splice(0, orgs.length);
    expect((await get(x, y.partyId)).body).toEqual({ context: without('organizationId') });
  });

  it('a basis and a category no longer offered each drop on their own (the reader takes the lists)', async () => {
    const { x, y } = await planted();
    const reader = (over: Record<string, readonly string[]>) => new LastRecipientContextReader({ db, pii, organizations: orgs, ...over });
    expect(await reader({ bases: QUALIFICATION_BASES.filter((v) => v !== 'youth_program_or_camp') }).read(x.partyId, y.partyId)).toEqual(without('qualificationBasis'));
    expect(await reader({ categories: RECIPIENT_CATEGORIES.filter((v) => v !== 'camper') }).read(x.partyId, y.partyId)).toEqual(without('category'));
    expect(await reader({}).read(x.partyId, y.partyId)).toEqual(FULL);
    expect(await reader({ bases: [], categories: [] }).read(x.partyId, y.partyId)).toEqual({ recipientName: 'Dani Levi', israelConnection: 'Camp Ramah', organizationId: 'camp-zuz' });
  });

  it('a stored text that fails today\'s rule (a zero-width character, over length, blank) is dropped and the answer is still 200', async () => {
    const x = await register(`+97250139${String(1500 + ++n)}`);
    const y = await register(`+97250139${String(1600 + n)}`);
    await plant({ from: x.partyId, to: y.partyId, name: 'Da\u200Bni', connection: 'x'.repeat(281) });
    const res = await get(x, y.partyId);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ context: { category: 'camper', qualificationBasis: 'volunteering', organizationId: 'camp-zuz' } });
    const z = await register(`+97250139${String(1700 + n)}`);
    await plant({ from: x.partyId, to: z.partyId, name: '   ', connection: '  ' });
    expect((await get(x, z.partyId)).body).toEqual({ context: { category: 'camper', qualificationBasis: 'volunteering', organizationId: 'camp-zuz' } });
  });

  it('when nothing survives, the answer is {}', async () => {
    const x = await register(`+97250139${String(1800 + ++n)}`);
    const y = await register(`+97250139${String(1900 + n)}`);
    await plant({ from: x.partyId, to: y.partyId, name: 'Da\u200Bni', connection: null });
    orgs.splice(0, orgs.length);
    const reader = new LastRecipientContextReader({ db, pii, organizations: orgs, bases: [], categories: [] });
    expect(await reader.read(x.partyId, y.partyId)).toEqual({});
    // Over HTTP the lists are the app's own: the organization is gone, the name and connection fail, but category and basis stand.
    expect((await get(x, y.partyId)).body).toEqual({ context: { category: 'camper', qualificationBasis: 'volunteering' } });
  });
});

describe('(e) fail soft and quiet', () => {
  it('a name or connection the cipher cannot open is dropped, the answer is 200, and nothing is logged', async () => {
    const x = await register(`+97250139${String(2000 + ++n)}`);
    const y = await register(`+97250139${String(2100 + n)}`);
    // Sealed under the wrong column: it cannot open where it is read. The other truncated: no tag.
    await plant({ from: x.partyId, to: y.partyId, name: pii.seal('Wrong Column', CONTEXT_COL), connection: Buffer.from([1, 2, 3]) });
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write');
    const res = await get(x, y.partyId);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ context: { category: 'camper', qualificationBasis: 'volunteering', organizationId: 'camp-zuz' } });
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    for (const w of [out, err]) expect(w.mock.calls.filter((call) => String(call[0]).includes('Wrong Column'))).toEqual([]);
  });

  it('last-context.ts and the new handler hold no log or console call, and no refusal carries a stored value', async () => {
    const reader = fs.readFileSync(new URL('./last-context.ts', import.meta.url), 'utf8');
    expect(reader).not.toMatch(/console|\blog\b|logger|\.(info|warn|error|debug)\s*\(/);
    const handlers = fs.readFileSync(new URL('./handlers.ts', import.meta.url), 'utf8');
    const start = handlers.indexOf('getLastRecipientContext:');
    expect(start).toBeGreaterThan(0);
    const body = handlers.slice(start, handlers.indexOf('\n    }),', start));
    expect(body).not.toMatch(/console|\blog\b|logger/);
    const x = await register(`+97250139${String(2200 + ++n)}`);
    await plant({ from: x.partyId, to: a.partyId, name: 'Secret Name Value' });
    for (const bad of ['not-a-uuid', 'Secret Name Value']) {
      const res = await dispatch(app, { method: 'GET', url: `/v1/p2p/recipients/${encodeURIComponent(bad)}/last-context`, headers: { authorization: `Bearer ${x.access}` }, rawBody: '', now: NOW });
      expect(JSON.stringify(res.body)).not.toContain('Secret Name Value');
    }
  });
});

describe('(f) gates', () => {
  it('404 FEATURE_OFF unless p2p.enabled, phase1.sendWizard and phase1.recipientContext are all on, each tested', async () => {
    const x = await register(`+97250139${String(2300 + ++n)}`);
    const y = await register(`+97250139${String(2400 + n)}`);
    await plant({ from: x.partyId, to: y.partyId });
    expect((await get(x, y.partyId)).status).toBe(200);
    for (const off of ['p2p', 'context', 'wizard'] as const) {
      p2pFlag = off !== 'p2p';
      contextFlag = off !== 'context';
      wizardFlag = off !== 'wizard';
      const res = await get(x, y.partyId);
      expect(res.status, off).toBe(404);
      expect(res.body).toMatchObject({ code: 'FEATURE_OFF' });
      p2pFlag = contextFlag = wizardFlag = true;
    }
  });

  it('no bearer is 401, a staff token is 403 FORBIDDEN, and neither a step-up nor an Idempotency-Key is needed', async () => {
    const x = await register(`+97250139${String(2500 + ++n)}`);
    const y = await register(`+97250139${String(2600 + n)}`);
    const none = await dispatch(app, { method: 'GET', url: `/v1/p2p/recipients/${y.partyId}/last-context`, headers: {}, rawBody: '', now: NOW });
    expect(none.status).toBe(401);
    const staff = await staffFor(db, 'carol', ['admin'], { key: staffKey, now: NOW }).then((x) => x.token(NOW));
    const res = await get(x, y.partyId, staff);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'FORBIDDEN' });
    // The bearer alone answers: get() sends no step-up and no key.
    expect((await get(x, y.partyId)).status).toBe(200);
  });

  it('a partyId that is not a UUID is 422 VALIDATION_FAILED with field partyId', async () => {
    for (const bad of ['not-a-uuid', '123', 'zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz']) {
      const res = await get(a, bad);
      expect(res.status, bad).toBe(422);
      expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', field: 'partyId' });
    }
  });
});

describe('(g) no oracle about the recipient', () => {
  it('a party the caller never paid and the caller\'s own id each answer exactly {}', async () => {
    const res = await get(a, uuidv7(NOW));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({});
    expect((await get(a, a.partyId)).body).toEqual({});
  });

  it('the answer is byte-identical before and after the recipient closes their account', async () => {
    const x = await register(`+97250139${String(2700 + ++n)}`);
    const y = await register(`+97250139${String(2800 + n)}`);
    // Planted, so the recipient holds no money and the closure has nothing to refund.
    await plant({ from: x.partyId, to: y.partyId, name: 'Before Close' });
    const before = await get(x, y.partyId);
    expect(before.status).toBe(200);
    await expect(app.services.closure.close(y.partyId, NOW)).resolves.toMatchObject({ state: 'closed' });
    const after = await get(x, y.partyId);
    expect(after.status).toBe(200);
    expect(JSON.stringify(after.body)).toBe(JSON.stringify(before.body));
  });
});

describe('(h) the read changes nothing, and a prefill is never a send', () => {
  const totals = async () => ({
    transfers: await count('select count(*)::int as n from ops.transfer'),
    events: await count('select count(*)::int as n from ops.transfer_event'),
    context: await count('select count(*)::int as n from ops.transfer_recipient_context'),
    wizard: await count('select count(*)::int as n from ops.transfer_send_wizard'),
    journals: await count('select count(*)::int as n from ledger.journal'),
    postings: await count('select count(*)::int as n from ledger.posting'),
    refs: await count('select count(*)::int as n from ops.external_ref'),
  });

  it('a read leaves every row count unchanged; the following send with the five values is the ordinary T-1183 send; the prefill alone does not satisfy the wizard rule', async () => {
    const x = await register(`+97250139${String(2900 + ++n)}`);
    const y = await register(`+97250139${String(3000 + n)}`);
    await fund(x, 100_000n);
    await idOf(await sendFive(x, y, five({ recipientName: 'Prefill Me' }), at(0)));
    const before = await totals();
    const read = await get(x, y.partyId);
    expect(read.status).toBe(200);
    expect(await totals()).toEqual(before);
    const ctx = (read.body as { context: Record<string, string> }).context;
    expect(Object.keys(ctx)).toHaveLength(5);

    // Reading is not sending: a send naming no context is still refused by the wizard rule, and creates nothing.
    const bare = await send(x, { toPartyId: y.partyId, amount: ils('5000') }, at(1));
    expect(bare.status).toBe(422);
    expect(bare.body).toMatchObject({ code: 'VALIDATION_FAILED', field: 'recipientContext.recipientName' });
    expect(await totals()).toEqual(before);

    // The five values sent back are an ordinary send: one transfer, one row in each context table, the usual journal.
    const again = await send(x, { toPartyId: y.partyId, amount: ils('5000'), recipientContext: ctx }, at(1));
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ state: 'settled', recipientContext: ctx });
    const after = await totals();
    expect(after.transfers).toBe(before.transfers + 1);
    expect(after.context).toBe(before.context + 1);
    expect(after.wizard).toBe(before.wizard + 1);
    expect(after.journals).toBeGreaterThan(before.journals);
  });
});
