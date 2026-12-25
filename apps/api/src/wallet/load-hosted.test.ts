// TST-WAL-002, TST-WAL-003 (T-1430, REQ-WAL-002, REQ-WAL-003): POST /loads takes `method: hosted` with the payer's `consent: true`; the
// payer's IP comes from the connection (never the body) and, with the consent, reaches the vendor; funding.ach is required (B2); the
// response carries the vendor's payment page (`action`, https only). Driven through the real `createLoad` handler (no app wiring) over the
// funding simulator and CrowdedFunding over FakeCrowded, each behind a spy wrapper.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CrowdedClient, CrowdedFunding, CrowdedMemberAccounts, FakeCrowded } from '@zuz/adapters';
import { money, uuidv7 } from '@zuz/domain';
import { FundingAccountSimulator, FundingSimulator, fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type FundingAccountPort, type FundingPort, type Load as VendorLoad } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Principal } from '../http.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { makeRequest } from '../test-http.ts';
import { holdKey, LoadService, settleKey, type LoadView } from './loads.ts';
import { walletHandlers } from './handlers.ts';

const T = new Date('2026-11-03T10:00:00Z');
const MAC_KEY = 'test-only-mac-key-not-a-secret-0123456789';
const USD_100 = { minor: '10000', currency: 'USD' };
const XFF = '198.51.100.20, 203.0.113.7';
let db: TestDatabase;
let app: App;
let seq = 0;

interface Member {
  partyId: string;
  access: string;
  stepUp: string;
  principal: Principal;
}

async function register(): Promise<Member> {
  const s = app.services;
  const started = await s.otp.start({ phone: `+1212555${String(2000 + seq++)}`, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `dev-h-${seq}`, deviceName: 'Dana' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `dev-h-${seq}`, deviceName: 'Dana', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  return { partyId: principal.partyId, access, stepUp, principal };
}

beforeAll(async () => {
  db = await createTestDatabase();
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true }) });
}, 60_000);
afterAll(async () => db.close());

/** One vendor behind a spy wrapper (`hooks.url` rewrites the page url), the account port, a details stub, and the real `createLoad` handler. */
async function rig(kind: 'sim' | 'crowded', o: { ach?: boolean } = {}) {
  const s = app.services;
  const provider = kind === 'sim' ? 'simulator-funding' : 'crowded';
  const fake = new FakeCrowded({ token: 'tok', now: () => T });
  const chapter = fake.seedChapter();
  const client = new CrowdedClient({ baseUrl: 'https://sandbox.fake.invalid/api/v1', token: 'tok', fetch: fake.fetch });
  const members = new CrowdedMemberAccounts({ client, chapterId: chapter, hmacKey: MAC_KEY, now: () => T });
  const sim = new FundingSimulator(fixedClock(T.toISOString()));
  const inner: FundingPort = kind === 'sim' ? sim : new CrowdedFunding({ client, chapterId: chapter, hmacKey: MAC_KEY, achHoldDays: 3, redirectHosts: ['app.example'], pageTtlMs: 3_600_000, now: () => T });
  const hooks = { url: undefined as string | undefined };
  const rewrite = (l: VendorLoad): VendorLoad => (hooks.url && l.action ? { ...l, action: { ...l.action, url: hooks.url } } : l);
  const port = {
    createLoad: vi.fn(async (i: Parameters<FundingPort['createLoad']>[0], k: string) => rewrite(await inner.createLoad(i, k))),
    getLoad: vi.fn(async (id: string) => rewrite(await inner.getLoad(id))),
    refund: (i: Parameters<FundingPort['refund']>[0], k: string) => inner.refund(i, k),
    getRefund: (id: string) => inner.getRefund(id),
    parseWebhook: (h: Record<string, string>, b: string) => inner.parseWebhook(h, b),
  };
  const accounts: FundingAccountPort = kind === 'sim' ? new FundingAccountSimulator() : members;
  const ensure = vi.spyOn(accounts, 'ensureAccount');
  const mobiles = new Map<string, string>();
  const details = { read: vi.fn(async (p: string) => ({ firstName: 'Test', lastName: 'Member', email: `${p}@example.test`, mobile: mobiles.get(p) ?? (mobiles.set(p, `+1415555${String(4000 + seq++)}`), mobiles.get(p)!) })) };
  const flags = new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': o.ach ?? true });
  const svc = new LoadService({ db, port, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags, provider, fundingAccounts: accounts, details });
  const handlers = walletHandlers(svc, s.stepUp, flags, s.autoReload, s.closure);
  const create = handlers['createLoad']!;
  const read = (m: Member, id: string, now: Date) => handlers['getLoad']!(makeRequest({ method: 'GET', path: `/v1/loads/${id}`, params: { id }, principal: m.principal, now }));
  const post = (m: Member, body: Record<string, unknown>, key: string, xff: string | null = XFF) =>
    create(makeRequest({ method: 'POST', path: '/v1/loads', principal: m.principal, now: T, headers: { 'idempotency-key': key, 'x-step-up': m.stepUp, ...(xff ? { 'x-forwarded-for': xff } : {}) }, body: { memberPartyId: m.partyId, amount: USD_100, method: 'hosted', consent: true, ...body } }));
  const count = async (sql: string, args: unknown[] = []) => Number((await db.query<{ n: string }>(sql, args)).rows[0]!.n);
  const transfers = (party: string) => count(`select count(*) as n from ops.transfer where from_party_id = $1`, [party]);
  const journals = (key: string, fn = settleKey) => count(`select count(*) as n from ledger.journal where idempotency_key = $1`, [fn(key)]);
  const intents = () => fake.calls.filter((c) => c.method === 'POST' && /\/intents$/.test(c.path)).length;
  const available = async (party: string) => (await s.accounts.purses(party)).find((p) => p.currency === 'USD')!.available.minor;
  /** Nothing was made and no vendor was asked: no transfer, no account call, no createLoad. */
  const untouched = async (party: string) => {
    expect(await transfers(party)).toBe(0);
    expect(ensure).not.toHaveBeenCalled();
    expect(port.createLoad).not.toHaveBeenCalled();
  };
  const pay = (l: VendorLoad, how: 'card' | 'ach' = 'card') => (kind === 'sim' ? sim.payHosted(l.loadId, how) : fake.payIntent(`${chapter}:-:${l.loadId.split(':')[2]}`, how));
  return { kind, s, svc, port, ensure, hooks, sim, fake, post, read, count, transfers, journals, intents, available, untouched, pay };
}

describe.each(['sim', 'crowded'] as const)('a hosted load gets through (T-1430, %s)', (kind) => {
  let r: Awaited<ReturnType<typeof rig>>;
  beforeAll(async () => {
    r = await rig(kind);
  }, 30_000);
  const fresh = async () => {
    const m = await register();
    r.port.createLoad.mockClear();
    r.ensure.mockClear();
    return m;
  };
  const vendorLoad = async (id: string) => r.port.getLoad((await r.svc.vendorLoadOf(id))!);

  it('H1: 201 requires_action with the https payment page, no clientSecret; the vendor saw the connection IP and the consent; the transfer is submitted and linked, with no journal', async () => {
    const m = await fresh();
    const res = await r.post(m, {}, `h1-${kind}-0001`);
    expect(res.status).toBe(201);
    const view = res.body as LoadView;
    expect(view).toMatchObject({ state: 'requires_action', amount: USD_100, action: { type: 'payment_page', url: expect.stringMatching(/^https:\/\//) } });
    expect(view).not.toHaveProperty('clientSecret');
    expect(view.action!.url).toBe((await vendorLoad(view.id)).action!.url);
    expect(r.port.createLoad.mock.calls[0]![0]).toMatchObject({ method: 'hosted', hosted: { payerIp: '203.0.113.7', userConsented: true } });
    // The fake refuses an intent create whose body lacks `userConsented: true` (fake-crowded.ts, the intents route), so an intent existing is the proof the consent reached the wire.
    if (kind === 'crowded') expect(r.fake.intentRequest(`${(await r.svc.vendorLoadOf(view.id))!.split(':')[2]}`).payerIp).toBe('203.0.113.7');
    expect(await r.svc.vendorLoadOf(view.id)).toBeDefined();
    expect(await r.count(`select count(*) as n from ledger.journal where transfer_id = $1`, [view.id])).toBe(0);
    expect((await r.s.transfers.get(view.id))!.state).toBe('submitted');
  });

  it('H2: a payerIp in the body is ignored; the vendor sees the connection\'s address', async () => {
    const m = await fresh();
    const res = await r.post(m, { payerIp: '192.0.2.99', ip: '8.8.8.8' }, `h2-${kind}-0001`);
    expect(res.status).toBe(201);
    expect(r.port.createLoad.mock.calls[0]![0].hosted).toEqual({ payerIp: '203.0.113.7', userConsented: true });
  });

  it.each([['missing', undefined], ['false', false], ['the string "true"', 'true']])('H3: consent %s is 422 on field consent, before anything is made', async (_n, consent) => {
    const m = await fresh();
    const res = await r.post(m, { consent }, `h3-${kind}-${String(consent)}`);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', field: 'consent', detail: 'Confirm that you agree to pay on the payment page' });
    await r.untouched(m.partyId);
  });

  it.each([['no header', null], ['only a private hop', '10.0.0.5'], ['a last entry isPublicIp refuses (64:ff9b::)', '64:ff9b::cb00:7107'], ['documentation range 2001:db8::1', '2001:db8::1']])('H4: %s is 422 and nothing is made', async (_n, xff) => {
    const m = await fresh();
    const res = await r.post(m, {}, `h4-${kind}-${String(xff).length}${String(xff).slice(0, 3)}`, xff);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', detail: 'Your network address could not be read; try again' });
    await r.untouched(m.partyId);
  });

  it('H4: the service called with no `from` (the intent path) is refused the same way', async () => {
    const m = await fresh();
    await expect(r.svc.request(m.partyId, { memberPartyId: m.partyId, amount: USD_100, method: 'hosted', consent: true }, `h4-nofrom-${kind}`, T)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await r.untouched(m.partyId);
  });

  it('H5: a replay answers the same page without a second create; the payer pays and the next replay settles once, with no action', async () => {
    const m = await fresh();
    const key = `h5-${kind}-0001`;
    const first = (await r.post(m, {}, key)).body as LoadView;
    const intents = r.intents();
    const again = (await r.post(m, {}, key)).body as LoadView;
    expect(again).toMatchObject({ id: first.id, state: 'requires_action', action: { url: first.action!.url } });
    expect(r.port.createLoad).toHaveBeenCalledTimes(1);
    expect(r.intents()).toBe(intents);
    const before = await r.available(m.partyId);
    await r.pay(await vendorLoad(first.id), 'card');
    const done = (await r.post(m, {}, key)).body as LoadView;
    expect(done).toMatchObject({ id: first.id, state: 'settled' });
    expect(done).not.toHaveProperty('action');
    expect(await r.journals(key)).toBe(1);
    expect(await r.available(m.partyId)).toBe(before + money(10_000n, 'USD').minor);
    const sides = (await db.query<{ type: string; amount_minor: string }>(`select a.type, p.amount_minor::text from ledger.posting p join ledger.account a on a.id = p.account_id join ledger.journal j on j.id = p.journal_id where j.idempotency_key = $1 order by a.type::text`, [settleKey(key)])).rows;
    expect(sides).toEqual([{ type: 'partner_settlement', amount_minor: '10000' }, { type: 'wallet', amount_minor: '-10000' }]);
    expect(await r.post(m, {}, key)).toMatchObject({ status: 201, body: { state: 'settled' } });
    expect(await r.journals(key)).toBe(1);
  });

  it.runIf(kind === 'sim')('H5: a bank payment answers on_hold with holdUntil and posts only the hold journal', async () => {
    const m = await fresh();
    const key = 'h5-sim-bank-0001';
    const view = (await r.post(m, {}, key)).body as LoadView;
    r.sim.payHosted((await r.svc.vendorLoadOf(view.id))!, 'ach');
    expect((await r.post(m, {}, key)).body).toMatchObject({ state: 'processing' });
    r.sim.settle((await r.svc.vendorLoadOf(view.id))!);
    expect((await r.post(m, {}, key)).body).toMatchObject({ state: 'on_hold', holdUntil: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(await r.journals(key, holdKey)).toBe(1);
    expect(await r.journals(key)).toBe(0);
  });

  it('GET /loads/{id} (T-2158, TST-WAL-002): the page is there while open and gone after payment', async () => {
    const m = await fresh();
    const posted = (await r.post(m, {}, `g1-${kind}-0001`)).body as LoadView;
    const open = await r.read(m, posted.id, T);
    expect(open.status).toBe(200);
    expect(open.body).toEqual(posted);
    await r.pay(await vendorLoad(posted.id), 'card');
    const paid = await r.read(m, posted.id, new Date(T.getTime() + 10_000));
    expect(paid.body).toMatchObject({ id: posted.id, state: 'settled' });
    expect(paid.body).not.toHaveProperty('action');
    expect(paid.body).not.toHaveProperty('clientSecret');
    expect(await r.journals(`g1-${kind}-0001`)).toBe(1);
  });

  it('GET /loads/{id} (T-2158, TST-WAL-003): the page is gone from the instant it expires', async () => {
    const m = await fresh();
    const posted = (await r.post(m, {}, `g2-${kind}-0001`)).body as LoadView;
    const expiresAt = Date.parse(posted.action!.expiresAt!);
    expect((await r.read(m, posted.id, new Date(expiresAt - 10_000))).body).toEqual(posted);
    const lapsed = await r.read(m, posted.id, new Date(expiresAt));
    expect(lapsed.status).toBe(200);
    expect(lapsed.body).toMatchObject({ id: posted.id, state: 'requires_action' });
    expect(lapsed.body).not.toHaveProperty('action');
  });

  it('GET /loads/{id} (T-2158): a page url that is not https is left out of the answer', async () => {
    const m = await fresh();
    const posted = (await r.post(m, {}, `g3-${kind}-0001`)).body as LoadView;
    r.hooks.url = 'http://pay.example/x';
    const res = await r.read(m, posted.id, T);
    r.hooks.url = undefined;
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: posted.id, state: 'requires_action' });
    expect(res.body).not.toHaveProperty('action');
    expect(JSON.stringify(res.body)).not.toContain('pay.example');
  });

  it('H6: a non-https page url is 503 PROVIDER_UNAVAILABLE with no url in the body; the transfer stays submitted and linked, with no journal', async () => {
    const m = await fresh();
    r.hooks.url = 'http://pay.example/x';
    const res = await r.post(m, {}, `h6-${kind}-0001`);
    r.hooks.url = undefined;
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(JSON.stringify(res.body)).not.toContain('pay.example');
    expect(res.body).not.toHaveProperty('action');
    const t = (await r.s.transfers.byKey(`h6-${kind}-0001`))!;
    expect(t.state).toBe('submitted');
    expect(await r.svc.vendorLoadOf(t.id)).toBeDefined();
    expect(await r.count(`select count(*) as n from ledger.journal where transfer_id = $1`, [t.id])).toBe(0);
  });

  it('H7: with funding.ach off a hosted load is 404 FEATURE_OFF and nothing is made or asked', async () => {
    const off = await rig(kind, { ach: false });
    const m = await register();
    const res = await off.post(m, {}, `h7-${kind}-0001`);
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'FEATURE_OFF' });
    await off.untouched(m.partyId);
  });

  it('H8: a hosted load for another member is still FORBIDDEN, with no account call', async () => {
    const m = await fresh();
    const res = await r.post(m, { memberPartyId: uuidv7(T) }, `h8-other-${kind}`);
    expect(res.status).toBe(403);
    await r.untouched(m.partyId);
  });
});

describe('pins (T-1430 H8)', () => {
  it('a card load through the simulator answers as before: no action, no hosted in the vendor input, even with funding.ach off', async () => {
    const r = await rig('sim', { ach: false });
    const m = await register();
    const res = await r.post(m, { method: 'card', paymentMethodId: 'pm_ok', consent: undefined }, 'h8-card-0001');
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ id: expect.any(String), state: 'settled', amount: USD_100 });
    expect(r.port.createLoad.mock.calls[0]![0]).not.toHaveProperty('hosted');
  });

  it('without the account dependencies hosted is FEATURE_OFF, and POST /v1/loads on the plain simulator app still answers "Hosted loads are not enabled"', async () => {
    const m = await register();
    const bare = new LoadService({ db, port: new FundingSimulator(fixedClock(T.toISOString())), ledger: app.services.ledger, accounts: app.services.accounts, transfers: app.services.transfers, memberships: app.services.memberships, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true }), provider: 'simulator-funding' });
    await expect(bare.request(m.partyId, { memberPartyId: m.partyId, amount: USD_100, method: 'hosted', consent: true }, 'h8-bare-00001', T, { payerIp: '203.0.113.7' })).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    const res = await dispatch(app, { method: 'POST', url: '/v1/loads', headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': 'h8-app-00001', 'x-step-up': m.stepUp, 'x-forwarded-for': XFF }, rawBody: JSON.stringify({ memberPartyId: m.partyId, amount: USD_100, method: 'hosted', consent: true }), now: T });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'FEATURE_OFF', detail: 'Hosted loads are not enabled' });
  });

  it('the webhook verifier stores neither clientSecret nor action', async () => {
    const r = await rig('sim');
    const load: VendorLoad = { loadId: 'v:1', method: 'hosted', amount: money(10_000n, 'USD'), status: 'requires_action', clientSecret: 'cs_secret', action: { type: 'payment_page', url: 'https://pay.example/secret-page' } };
    const svc = new LoadService({ db, port: { ...r.port, parseWebhook: async () => ({ eventId: 'evt-h8', load }) }, ledger: app.services.ledger, accounts: app.services.accounts, transfers: app.services.transfers, memberships: app.services.memberships, flags: new StaticFlags(), provider: 'simulator-funding' });
    const v = await svc.webhookVerifier().verify({}, JSON.stringify({ id: 'evt-h8' }), T);
    expect(v.ok).toBe(true);
    expect(JSON.stringify(v.payload)).not.toMatch(/cs_secret|secret-page|clientSecret|"action"/);
    expect(v.payload).toMatchObject({ load: { loadId: 'v:1', status: 'requires_action' } });
  });
});
