// TST-AUTH-003, TST-AUTH-006, TST-PAY-001, TST-PAY-005 (T-1735): the five per-diem send operations over dispatch(app), PGlite and the
// `MemberAccountSimulator` with a spy on every port call. The service's own rules are per-diem-send.test.ts; here: who may call, in what order
// each refusal answers, and what an answer may hold.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { MemberAccountSimulator, fixedClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { generateSigningKey, TokenService } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { sha256Url } from '../crypto/hash.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { LegalService } from '../legal/service.ts';
import { TOOLS } from '../mcp/tools/registry.ts';
import { linkRef } from '../ops/external-ref.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb } from '../test-institution.ts';
import { runLoad } from './load-workflow.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { CLOSED_KEY_KIND } from './per-diem-send-store.ts';

const NOW = new Date('2026-12-22T09:00:00Z');
const PROVIDER = 'simulator';
const OPS = ['createPerDiemSend', 'listPerDiemSends', 'getPerDiemSend', 'cancelPerDiemSend', 'closePerDiemSendKey'];

const sim = new MemberAccountSimulator(fixedClock('2026-12-01T00:00:00Z'));
const port = (['openAccount', 'account', 'move', 'moveStatus', 'transactions'] as const).map((m) => vi.spyOn(sim, m));
const portCalls = () => port.reduce((n, s) => n + s.mock.calls.length, 0);

let db: TestDatabase;
const identity = new InMemoryIdentityRepository();
/** One cipher for every app, as the apps share one database. */
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
let app: App;
let p2pOff: App;
let perDiemOff: App;
let bothOff: App;
let unbound: App;
let consenting: App;
let signingKey: Awaited<ReturnType<typeof generateSigningKey>>;
let INST: string;
/** The institution's home, as the service derives it. */
let home = '';
let n = 0;

interface Student {
  partyId: string;
  phone: string;
  token: string;
  stepUp: string;
  sessionId: string;
  enrolment: string;
  account: string;
}

interface Spec {
  funds?: bigint;
  /** `false`: an enrolment with no stored per-diem account. */
  account?: boolean;
  held24h?: boolean;
}

async function student(o: Spec = {}): Promise<Student> {
  n += 1;
  const partyId = uuidv7(NOW);
  const phone = `+97250125${String(1000 + n)}`;
  await identity.createUser({ partyId, phone, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
  await db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, 'T1', 'IL', 'simulator', 'approved', $3, $3::timestamptz + interval '1 day', $3)`, [`kyc-${partyId}`, partyId, NOW]);
  await app.services.displayNames.set(partyId, { firstName: 'Noa', lastName: 'Example' }, NOW);
  const enrolment = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, INST, partyId]);
  let account = '';
  if (o.account !== false) {
    const opened = await sim.openAccount({ subjectId: enrolment, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415557${String(1000 + n)}` } }, `open-${enrolment}`);
    if (!('accountRef' in opened)) throw new Error('no account');
    account = opened.accountRef;
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: account });
    sim.credit(account, money(o.funds ?? 100_000n, 'USD'));
  }
  if (o.held24h) await identity.setRestriction(partyId, new Date(NOW.getTime() + 3_600_000).toISOString(), 'otp_recovery');
  const { accessToken } = await app.services.tokens.issue({ partyId, deviceId: `phone-${n}`, roles: ['member'] });
  const { sessionId } = await app.services.tokens.verifyAccess(accessToken);
  const stepUp = `su_test_${n}`;
  await identity.putStepUp({ sessionId, tokenHash: sha256Url(stepUp), expiresAt: new Date(NOW.getTime() + 300_000).toISOString() }, NOW.toISOString());
  return { partyId, phone, token: accessToken, stepUp, sessionId, enrolment, account };
}

interface Call {
  app?: App;
  key?: string | null;
  stepUp?: boolean | string;
  enrolment?: string;
  now?: Date;
  token?: string | null;
}

const call = (who: Student, method: 'GET' | 'POST', url: string, body: unknown, o: Call = {}) => {
  const token = o.token === undefined ? who.token : o.token;
  return dispatch(o.app ?? app, {
    method,
    url: `/v1${url}`,
    headers: {
      'x-request-id': 'same-request-id',
      ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
      ...(typeof o.key === 'string' ? { 'idempotency-key': o.key } : {}),
      ...(o.stepUp === true ? { 'x-step-up': who.stepUp } : typeof o.stepUp === 'string' ? { 'x-step-up': o.stepUp } : {}),
    },
    rawBody: body === undefined ? '' : JSON.stringify(body),
    now: o.now ?? NOW,
  });
};

/** Money in the club purse, so that a ledger send gets as far as its insert. */
const fundPurse = (partyId: string, minor: bigint) => runLoad(app.services.loads, { payerPartyId: partyId, memberPartyId: partyId, method: 'card', amount: money(minor, 'USD'), paymentMethodId: 'pm_ok' }, `fund-${partyId}`, NOW);

let k = 0;
const newKey = () => `handler-key-${String((k += 1)).padStart(4, '0')}`;
const to = (them: Student, minor = 1_000n, extra: Record<string, unknown> = {}) => ({ toPartyId: them.partyId, amount: { minor: String(minor), currency: 'USD' }, ...extra });
const send = (who: Student, body: unknown, o: Call = {}) => call(who, 'POST', `/per-diem/${o.enrolment ?? who.enrolment}/sends`, body, { key: newKey(), stepUp: true, ...o });
const list = (who: Student, o: Call = {}) => call(who, 'GET', `/per-diem/${o.enrolment ?? who.enrolment}/sends`, undefined, o);
const get = (who: Student, id: string, o: Call = {}) => call(who, 'GET', `/per-diem/${o.enrolment ?? who.enrolment}/sends/${id}`, undefined, o);
const cancel = (who: Student, id: string, o: Call = {}) => call(who, 'POST', `/per-diem/${o.enrolment ?? who.enrolment}/sends/${id}/cancel`, undefined, { key: newKey(), ...o });
const close = (who: Student, key: string | null, o: Call = {}) => call(who, 'POST', '/per-diem-sends/close', undefined, { key, ...o });

type Answer = { status: number; body?: unknown };
const of = (r: Answer) => r.body as { id: string; state: string; code?: string; reason?: string; restrictedUntil?: string; closed?: boolean; send?: { id: string; state: string } };
const refused = (r: Answer) => [r.status, of(r).code];
const bytes = (r: unknown) => JSON.stringify(r);

const sends = async (who: Student) => Number((await db.query<{ n: string }>('select count(*)::text as n from ops.per_diem_send where from_party_id = $1', [who.partyId])).rows[0]!.n);
const markers = async () => Number((await db.query<{ n: string }>('select count(*)::text as n from ops.workflow_marker where kind = $1', [CLOSED_KEY_KIND])).rows[0]!.n);
const stale = async (who: Student): Promise<string> => {
  const token = `su_stale_${who.sessionId}`;
  await identity.putStepUp({ sessionId: who.sessionId, tokenHash: sha256Url(token), expiresAt: new Date(NOW.getTime() - 1).toISOString() }, NOW.toISOString());
  return token;
};

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost();
  const platform = await host.simulators['institution-banking'].createEntity({ holder: 'platform', institutionId: uuidv7(NOW), legalName: 'holder_platform_subaccounts Israel Global Pay, LLC', ein: '98-7654321', idempotencyKey: 'platform-setup-0001' });
  host.simulators['institution-banking'].decide(platform.entityRef);
  signingKey = await generateSigningKey();
  const build = (registry: SimulatorHost['registry'], p2p: boolean, perDiem: boolean, consent = false) =>
    createApp({ db, registry, market: 'IL', identity, pii, signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'p2p.enabled': p2p, 'wallet.perDiem': perDiem, 'institutions.usBanking': true, 'legal.consentRequired': consent }), usBankingPlatformEntityRef: platform.entityRef });
  host.registry.register('member-account', PROVIDER, () => sim);
  host.registry.bind({ capability: 'member-account', market: 'IL', provider: PROVIDER, mode: 'sandbox' });
  app = build(host.registry, true, true);
  p2pOff = build(host.registry, false, true);
  perDiemOff = build(host.registry, true, false);
  bothOff = build(host.registry, false, false);
  unbound = build(new SimulatorHost().registry, true, true);
  consenting = build(host.registry, true, true, true);

  INST = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [INST]);
  await decideKyb(db, INST, 'approved');
  await app.services.usBanking.link(INST, uuidv7(NOW), { holder: 'institution', usEntity: { legalName: 'ent_ok Friends', ein: '12-3456789' } }, 'link-0001-key-0001', '198.51.100.4', NOW);
  const ref = (await app.services.usBanking.account(INST))!.ref!;
  await app.services.usBanking.onProviderApplication(ref, host.simulators['institution-banking'].decide(ref), NOW);
  home = `h:${ref}`;
}, 120_000);
afterAll(async () => db.close());

describe('TST-PAY-001: who may call, and the answer (T-1735)', () => {
  it('201 with the documented keys only; list and read answer the same body; nothing of anyone else or of the machinery', async () => {
    const noa = await student();
    const avi = await student();
    const key = newKey();
    const r = await send(noa, to(avi, 1_000n, { note: '<b>lunch</b>' }), { key });
    expect(r.status).toBe(201);
    expect(r.body).toStrictEqual({ id: of(r).id, toPartyId: avi.partyId, state: 'settled', amount: { minor: '1000', currency: 'USD' }, createdAt: NOW.toISOString(), recipientName: 'Noa E.', untrusted: { note: '<b>lunch</b>' } });
    expect((await get(noa, of(r).id)).body).toStrictEqual(r.body);
    expect((await list(noa)).body).toStrictEqual({ items: [r.body], serverTime: NOW.toISOString() });
    const workflow = (await db.query<{ workflow_id: string }>('select workflow_id from ops.per_diem_send where id = $1', [of(r).id])).rows[0]!.workflow_id;
    // T-1960: the recipient's id is in `toPartyId` (asserted above) and nowhere else.
    const all = bytes([r.body, (await list(noa)).body, (await close(noa, key)).body]).replaceAll(`"toPartyId":"${avi.partyId}"`, '');
    for (const hidden of [noa.partyId, avi.partyId, noa.enrolment, avi.enrolment, noa.account, avi.account, workflow, key]) expect(all).not.toContain(hidden);
  });

  // T-2049: the app judges how long ago a send was by this, never by the device's clock.
  it('the list carries the time of the request by the server\'s clock, beside what the sends record', async () => {
    const noa = await student();
    await send(noa, to(await student()));
    const later = new Date(NOW.getTime() + 60_000);
    expect((await list(noa, { now: later })).body).toMatchObject({ serverTime: later.toISOString(), items: [{ createdAt: NOW.toISOString() }] });
  });

  it('a held send says when it releases and that nothing is set aside', async () => {
    const noa = await student();
    const r = await send(noa, to(await student(), 20_000n));
    expect(r.body).toMatchObject({ state: 'held', reserved: false, holdReleasesAt: new Date(NOW.getTime() + 7_200_000).toISOString() });
    expect(of(r)).not.toHaveProperty('failureCode');
    expect(of(r)).not.toHaveProperty('untrusted');
  });

  it('every route needs the bearer; a token for the agent resource is no bearer', async () => {
    const noa = await student();
    const agent = await new TokenService(identity, signingKey, { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example/mcp', clock: { now: () => NOW } }).issue({ partyId: noa.partyId, deviceId: 'agent', roles: ['member'] });
    const before = await markers();
    for (const token of [null, agent.accessToken]) {
      const o = { token };
      for (const r of [await send(noa, to(noa), o), await list(noa, o), await get(noa, uuidv7(NOW), o), await cancel(noa, uuidv7(NOW), o), await close(noa, newKey(), o)]) expect(r.status).toBe(401);
    }
    expect(await markers()).toBe(before);
    expect(await sends(noa)).toBe(0);
  });

  it('a staff principal is refused by every handler', async () => {
    const noa = await student();
    const { createPerDiemSend, listPerDiemSends, getPerDiemSend, cancelPerDiemSend, closePerDiemSendKey } = (await import('./per-diem-send-handlers.ts')).perDiemSendHandlers({} as never);
    const req = { method: 'POST', path: '/x', params: {}, query: {}, headers: { 'idempotency-key': 'staff-key-0001' }, body: {}, traceId: 't', now: NOW, principal: { kind: 'staff', partyId: noa.partyId, roles: ['admin'], sessionId: 's', deviceId: 'd' } };
    for (const h of [createPerDiemSend, listPerDiemSends, getPerDiemSend, cancelPerDiemSend, closePerDiemSendKey]) expect((await h!(req as never)).status).toBe(403);
  });

  it('no agent tool names one of the five', () => {
    for (const t of TOOLS) expect(OPS).not.toContain(t.operationId);
  });

  it('each flag off alone, both off, and no binding: FEATURE_OFF, no row, no port call', async () => {
    const noa = await student();
    const avi = await student();
    const calls = portCalls();
    for (const a of [p2pOff, perDiemOff, bothOff, unbound]) expect(refused(await send(noa, to(avi), { app: a }))).toEqual([404, 'FEATURE_OFF']);
    expect(await sends(noa)).toBe(0);
    expect(portCalls()).toBe(calls);
  });

  it('the two reads need wallet.perDiem only; cancel is behind no flag', async () => {
    const noa = await student();
    const id = of(await send(noa, to(await student(), 20_000n))).id;
    for (const a of [perDiemOff, bothOff]) {
      expect(refused(await list(noa, { app: a }))).toEqual([404, 'FEATURE_OFF']);
      expect(refused(await get(noa, id, { app: a }))).toEqual([404, 'FEATURE_OFF']);
    }
    expect((await list(noa, { app: p2pOff })).status).toBe(200);
    expect((await get(noa, id, { app: p2pOff })).status).toBe(200);
    const calls = portCalls();
    const r = await cancel(noa, id, { app: bothOff });
    expect([r.status, of(r).state]).toEqual([200, 'cancelled']);
    expect((await cancel(noa, id, { app: unbound })).body).toStrictEqual(r.body);
    expect(portCalls()).toBe(calls);
  });

  it('cancel of a send past held is 409', async () => {
    const noa = await student();
    const id = of(await send(noa, to(await student()))).id;
    expect(refused(await cancel(noa, id))).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
  });

  it("another member's enrolment, another member's send and the wrong enrolment are one 404; the recipient cannot read or cancel", async () => {
    const noa = await student();
    const avi = await student();
    const dan = await student();
    const second = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'verified')`, [second, INST, noa.partyId]);
    const id = of(await send(noa, to(avi, 20_000n))).id;
    const none = await get(noa, uuidv7(NOW));
    expect(refused(none)).toEqual([404, 'NOT_FOUND']);
    const tries: [string, Student, string][] = [
      ["another's enrolment in the path", dan, noa.enrolment],
      ["another's send through my enrolment", dan, dan.enrolment],
      ['the recipient through their own', avi, avi.enrolment],
      ["the recipient through the sender's", avi, noa.enrolment],
      ['my send through my other enrolment', noa, second],
      ["my send through another's enrolment", noa, dan.enrolment],
      ['an enrolment that is no id', noa, 'not-an-id'],
    ];
    for (const [what, who, enrolment] of tries) {
      expect(bytes(await get(who, id, { enrolment })), what).toBe(bytes(none));
      expect(bytes(await cancel(who, id, { enrolment })), what).toBe(bytes(none));
    }
    expect(bytes(await cancel(noa, 'not-an-id'))).toBe(bytes(none));
    for (const enrolment of [dan.enrolment, 'not-an-id', uuidv7(NOW)]) expect(bytes(await list(noa, { enrolment }))).toBe(bytes(none));
    expect((await list(noa, { enrolment: second })).body).toStrictEqual({ items: [], serverTime: NOW.toISOString() });
    expect(of(await get(noa, id)).state).toBe('held');
    // The start: another member's enrolment is refused by the sender's rule, with a new key.
    expect(refused(await send(dan, to(avi), { enrolment: noa.enrolment }))).toEqual([404, 'NOT_FOUND']);
    expect(await sends(dan)).toBe(0);
  });

  it('a recipient who receives in ILS is 422 usd_only, and too little money is 422 with what is available; neither records a send', async () => {
    const noa = await student({ funds: 500n });
    const shekels = await student();
    await app.services.preferences.set(shekels.partyId, { receiveCurrency: 'ILS' }, NOW);
    const other = await send(noa, to(shekels, 100n));
    expect([other.status, other.body]).toEqual([422, expect.objectContaining({ code: 'VALIDATION_FAILED', field: 'toPartyId', reason: 'usd_only' })]);
    const short = await send(noa, to(await student(), 1_000n));
    expect([short.status, short.body]).toEqual([422, expect.objectContaining({ code: 'INSUFFICIENT_FUNDS', available: '500', currency: 'USD' })]);
    expect(await sends(noa)).toBe(0);
  });

  it('a recipient who cannot be paid is one 404, whoever they are', async () => {
    const noa = await student();
    const bare = await student({ account: false });
    const unknown = await send(noa, { toPartyId: uuidv7(NOW), amount: { minor: '1000', currency: 'USD' } });
    expect(refused(unknown)).toEqual([404, 'NOT_FOUND']);
    expect(bytes(await send(noa, to(bare)))).toBe(bytes(unknown));
  });
});

describe('TST-AUTH-006 and TST-AUTH-003: the step-up and the recovery hold (T-1735)', () => {
  it('no step-up and a stale one are 401 with nothing recorded', async () => {
    const noa = await student();
    const avi = await student();
    const calls = portCalls();
    expect(refused(await send(noa, to(avi), { stepUp: false }))).toEqual([401, 'STEP_UP_REQUIRED']);
    expect(refused(await send(noa, to(avi), { stepUp: await stale(noa) }))).toEqual([401, 'STEP_UP_REQUIRED']);
    // The step-up answers before the flags.
    expect(refused(await send(noa, to(avi), { stepUp: false, app: bothOff }))).toEqual([401, 'STEP_UP_REQUIRED']);
    expect(await sends(noa)).toBe(0);
    expect(portCalls()).toBe(calls);
  });

  it('in the recovery hold a send is refused with restrictedUntil, before the flags; list, read and cancel work', async () => {
    const noa = await student();
    const avi = await student();
    const id = of(await send(noa, to(avi, 20_000n))).id;
    await identity.setRestriction(noa.partyId, new Date(NOW.getTime() + 3_600_000).toISOString(), 'otp_recovery');
    const { accessToken } = await app.services.tokens.issue({ partyId: noa.partyId, deviceId: 'recovered', roles: ['member'] });
    const { sessionId } = await app.services.tokens.verifyAccess(accessToken);
    await identity.putStepUp({ sessionId, tokenHash: sha256Url(noa.stepUp), expiresAt: new Date(NOW.getTime() + 300_000).toISOString() }, NOW.toISOString());
    const held = { token: accessToken };
    for (const a of [app, bothOff]) {
      const r = await send(noa, to(avi), { ...held, app: a });
      expect(of(r).code).toBe('RECOVERY_HOLD');
      expect(of(r).restrictedUntil).toBeDefined();
    }
    expect(await sends(noa)).toBe(1);
    expect((await list(noa, held)).status).toBe(200);
    expect((await get(noa, id, held)).status).toBe(200);
    expect(of(await cancel(noa, id, held)).state).toBe('cancelled');
  });
});

describe('TST-PAY-005: keys, replays and closing (T-1735)', () => {
  it('a missing, short or long key is 422 on the start, the cancel and the close, with nothing written', async () => {
    const noa = await student();
    const before = await markers();
    for (const key of [null, '1234567', 'x'.repeat(129)]) {
      for (const r of [await send(noa, to(await student()), { key }), await cancel(noa, uuidv7(NOW), { key }), await close(noa, key)]) expect(refused(r)).toEqual([422, 'VALIDATION_FAILED']);
    }
    expect(await markers()).toBe(before);
    expect(await sends(noa)).toBe(0);
  });

  it('a repeat is the same body, whatever changed meanwhile, with no port call', async () => {
    const noa = await student();
    const avi = await student();
    const key = newKey();
    const first = await send(noa, to(avi), { key });
    const calls = portCalls();
    const staleToken = await stale(noa);
    for (const o of [{}, { stepUp: false }, { stepUp: staleToken }, { app: bothOff, stepUp: false }, { app: unbound, stepUp: false }] as Call[]) {
      const again = await send(noa, to(avi), { key, ...o });
      expect([again.status, again.body]).toStrictEqual([201, first.body]);
    }
    await identity.setRestriction(noa.partyId, new Date(NOW.getTime() + 3_600_000).toISOString(), 'otp_recovery');
    const { accessToken } = await app.services.tokens.issue({ partyId: noa.partyId, deviceId: 'recovered', roles: ['member'] });
    expect((await send(noa, to(avi), { key, stepUp: false, token: accessToken })).body).toStrictEqual(first.body);
    // Another amount is 409 before the step-up is looked at.
    expect(refused(await send(noa, to(avi, 2_000n), { key, stepUp: false }))).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect(portCalls()).toBe(calls);
    expect(await sends(noa)).toBe(1);
  });

  it('a repeat while a legal document is pending is CONSENT_REQUIRED and the send is unchanged; closing needs no consent', async () => {
    const noa = await student();
    const avi = await student();
    const key = newKey();
    const first = await send(noa, to(avi), { key });
    const en = (s: string) => ({ en: s, he: s });
    await new LegalService(db).publish({ docKey: 'terms', title: en('Terms'), body: en('v1'), material: true, changeSummary: en('new'), publishedBy: uuidv7(NOW), effectiveAt: new Date(NOW.getTime() - 60_000) });
    expect(refused(await send(noa, to(avi), { key, app: consenting }))).toEqual([422, 'CONSENT_REQUIRED']);
    expect((await get(noa, of(first).id, { app: consenting })).body).toStrictEqual(first.body);
    expect((await close(noa, key, { app: consenting })).body).toStrictEqual({ closed: false, send: first.body });
    expect((await close(noa, newKey(), { app: consenting })).body).toStrictEqual({ closed: true });
    expect(await sends(noa)).toBe(1);
  });

  it('the same key on POST /transfers is 409', async () => {
    const noa = await student();
    const avi = await student();
    const key = newKey();
    await send(noa, to(avi), { key });
    await fundPurse(noa.partyId, 5_000n);
    const r = await call(noa, 'POST', '/transfers', to(avi), { key, stepUp: true });
    expect(refused(r)).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
  });

  it('a lost answer then a close answers the send as a read does; a key with no send closes and the late original is refused', async () => {
    const noa = await student();
    const avi = await student();
    const key = newKey();
    await send(noa, to(avi, 20_000n), { key });
    const settled = await close(noa, key);
    expect(settled.status).toBe(200);
    const id = of(settled).send!.id;
    expect(settled.body).toStrictEqual({ closed: false, send: (await get(noa, id)).body });
    expect(of(await get(noa, id)).state).toBe('held');

    const late = newKey();
    const before = await markers();
    const calls = portCalls();
    expect((await close(noa, late)).body).toStrictEqual({ closed: true });
    expect((await close(noa, late)).body).toStrictEqual({ closed: true });
    expect(await markers()).toBe(before + 1);
    for (const o of [{}, { stepUp: false }] as Call[]) {
      const r = await send(noa, to(avi), { key: late, ...o });
      expect([...refused(r), of(r).reason]).toEqual([409, 'IDEMPOTENCY_CONFLICT', 'start_new_send']);
    }
    expect(await sends(noa)).toBe(1);
    expect(portCalls()).toBe(calls);
  });

  it('closing works with a stale passkey, in the recovery hold, with both flags off, unbound and after the enrolment ended', async () => {
    const noa = await student();
    const key = newKey();
    const first = await send(noa, to(await student()), { key });
    await db.query(`update org.member set status = 'removed' where id = $1`, [noa.enrolment]);
    const held = await student({ held24h: true });
    expect((await close(held, newKey(), { stepUp: await stale(held), app: bothOff })).body).toStrictEqual({ closed: true });
    for (const a of [bothOff, unbound]) {
      expect((await close(noa, key, { app: a })).body).toStrictEqual({ closed: false, send: first.body });
      expect((await close(noa, newKey(), { app: a })).body).toStrictEqual({ closed: true });
    }
  });

  it("another member's key is closed for the caller only, and two devices' keys are settled on their own", async () => {
    const noa = await student();
    const avi = await student();
    const dan = await student();
    const one = newKey();
    const two = newKey();
    const first = await send(noa, to(avi), { key: one });
    expect((await close(dan, one)).body).toStrictEqual({ closed: true });
    expect((await send(noa, to(avi), { key: one })).body).toStrictEqual(first.body);
    const second = await send(noa, to(avi), { key: two });
    expect((await close(noa, newKey())).body).toStrictEqual({ closed: true });
    expect((await close(noa, one)).body).toStrictEqual({ closed: false, send: first.body });
    expect((await close(noa, two)).body).toStrictEqual({ closed: false, send: second.body });
  });

  it('a member who never had a per-diem gets FEATURE_OFF and no marker', async () => {
    const bare = await student({ account: false });
    const before = await markers();
    expect(refused(await close(bare, newKey()))).toEqual([404, 'FEATURE_OFF']);
    expect(await markers()).toBe(before);
  });

  it("over the caller's own transfer: 409 other_operation and no marker", async () => {
    const noa = await student();
    const key = newKey();
    await db.query(
      `insert into ops.transfer (id, idempotency_key, kind, state, from_party_id, to_party_id, amount_minor, currency, market) values ($1, $2, 'p2p', 'created', $3, $4, 100, 'USD', 'IL')`,
      [uuidv7(NOW), key, noa.partyId, uuidv7(NOW)],
    );
    const before = await markers();
    const r = await close(noa, key);
    expect([...refused(r), of(r).reason]).toEqual([409, 'IDEMPOTENCY_CONFLICT', 'other_operation']);
    expect(await markers()).toBe(before);
  });

  it('the eleventh new marker in a minute is 429 with no row; a found send and a closed key never count', async () => {
    const noa = await student();
    const key = newKey();
    await send(noa, to(await student()), { key });
    const closed = newKey();
    await close(noa, closed);
    for (let i = 0; i < 12; i++) {
      expect((await close(noa, key)).status).toBe(200);
      expect((await close(noa, closed)).status).toBe(200);
    }
    for (let i = 1; i < 10; i++) expect((await close(noa, newKey())).status).toBe(200);
    const before = await markers();
    const over = await close(noa, newKey());
    expect(refused(over)).toEqual([429, 'RATE_LIMITED']);
    expect(await markers()).toBe(before);
    expect((await close(noa, key)).status).toBe(200);
    expect((await close(noa, closed)).status).toBe(200);
    expect((await close(await student(), newKey())).status).toBe(200);
    expect((await close(noa, newKey(), { now: new Date(NOW.getTime() + 61_000) })).status).toBe(200);
  });
});
