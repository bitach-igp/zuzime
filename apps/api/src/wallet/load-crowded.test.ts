// TST-WAL-002, TST-WAL-003 (T-1453, REQ-WAL-002, REQ-WAL-003, B5): PROVIDER_FUNDING=crowded through the whole app. `createApp` over the registry
// `overridesFromConfig` builds (Crowded funding and member account over ONE FakeCrowded behind an injected fetch), PGlite and `dispatch`. Two members
// at two institutions, each with a per-diem opened in its own home chapter, load by the hosted page: each load makes its collection and intent in
// its OWN institution's chapter, with its own owner's contact. No network.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { computeCrowdedSignature, CrowdedClient, CrowdedPerDiemAccounts, FakeCrowded, InMemoryKeyLedger } from '@zuz/adapters';
import { Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type FundingPort, type InstitutionBankingSimulator, type ProviderRegistry } from '@zuz/ports';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey, type SigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher, type PiiCipher } from '../crypto/pii.ts';
import { createRegistry, overridesFromConfig } from '../registry.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb } from '../test-institution.ts';
import { MemberAccountService } from './member-accounts.ts';
import { HostedLoadRecon } from './load-recon.ts';
import { applyVendorState, holdKey, settleKey, type LoadView } from './loads.ts';

const T = new Date('2026-12-11T09:00:00Z');
const TOKEN = 'crowded-token-do-not-print';
const USD_100 = { minor: '10000', currency: 'USD' };
const XFF = '198.51.100.20, 203.0.113.7';
const HOOK_SECRET = 'crowded_endpoint_secret_0123456789abcdef';
const OWNER = { firstName: 'Dovid', lastName: 'Levi' };
let db: TestDatabase;
let fake: FakeCrowded;
let app: App;
let hook: App; // T-1457: the same database and registry, wallet and ACH on, US banking OFF, with a webhook secret
let registry: ProviderRegistry;
let signingKey: SigningKey;
/** The app again, on the same database, fake, bank and sign-ins, with the payer's return origin set or not and the vendor's page framed or not (T-2096). */
let appWith: (o: { framed: boolean; returnOrigin?: string; pageTtlMinutes?: number }) => App;
let pii: PiiCipher;
// Opens the per-diems. `MemberAccountService.open` calls the vendor inside a transaction, and PGlite has one connection, so an adapter whose key ledger is the same
// database would wait on its own transaction (a pool does not). The app's binding is the one under test; this opener is a second adapter on the same fake with an in-memory ledger.
let perDiem: CrowdedPerDiemAccounts;
let bank: InstitutionBankingSimulator;
let chapters: { A: string; B: string };
let seq = 0;

interface Member {
  partyId: string;
  access: string;
  stepUp: string;
  enrolment: string;
  inst: string;
}

beforeAll(async () => {
  db = await createTestDatabase();
  fake = new FakeCrowded({ token: TOKEN, now: () => T });
  fake.autoSettlePendingBook = true;
  chapters = { A: fake.seedChapter('Home A'), B: fake.seedChapter('Home B') };
  const config = {
    APP_ENV: 'development',
    PROVIDER_INSTITUTION_BANKING: 'sim' as const,
    PROVIDER_FUNDING: 'crowded' as const,
    PROVIDER_MEMBER_ACCOUNT: 'crowded' as const,
    CROWDED_BASE_URL: 'https://sandbox.fake.invalid/api/v1',
    CROWDED_API_TOKEN: new Secret(TOKEN),
    CROWDED_MEMBER_HMAC_KEY: new Secret('member-hmac-key-do-not-print-0123456789'),
    CROWDED_FUNDING_HMAC_KEY: new Secret('funding-hmac-key-do-not-print-0123456789'),
    CROWDED_ACH_HOLD_DAYS: 3,
    CROWDED_REDIRECT_HOSTS: ['app.example'],
    CROWDED_PAGE_TTL_MINUTES: 60,
    CROWDED_EMBED_HOSTS: ['pay.fake.invalid'],
  };
  const clock = fixedClock(T.toISOString()) as AdvanceableClock;
  signingKey = await generateSigningKey();
  const built = createRegistry('sim', clock, overridesFromConfig(config, db, undefined, fake.fetch));
  registry = built.registry;
  perDiem = new CrowdedPerDiemAccounts({ client: new CrowdedClient({ baseUrl: config.CROWDED_BASE_URL, token: TOKEN, fetch: fake.fetch }), hmacKey: config.CROWDED_MEMBER_HMAC_KEY.reveal(), ledger: new InMemoryKeyLedger(), now: () => T });
  bank = built.simulators.simulators['institution-banking'] as InstitutionBankingSimulator;
  // The app reads an institution's home from its own US banking link, kept under the per-diem provider's name (per-diem-home.ts). Banking stays the simulator here
  // (the Crowded banking adapter is another card's); it is registered as `crowded` so `admit` finds a home. The home each per-diem is OPENED in is chosen below.
  registry.register('institution-banking', 'crowded', () => bank);
  registry.bind({ capability: 'institution-banking', market: 'US', provider: 'crowded', mode: 'sim' });
  pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const flags = new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true, 'institutions.usBanking': true, 'institutions.deposits': true });
  app = createApp({ db, registry, market: 'US', signingKey, issuer: 'https://api.zuz.example', clock: () => T, flags, pii, identity: new PostgresIdentityRepository(db, pii) });
  hook = createApp({ db, registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true }), crowdedWebhookSecrets: [HOOK_SECRET], pii, identity: new PostgresIdentityRepository(db, pii) });
  appWith = ({ framed, returnOrigin, pageTtlMinutes }) => {
    const { CROWDED_EMBED_HOSTS: embed, ...rest } = config;
    const r = createRegistry('sim', clock, overridesFromConfig({ ...rest, ...(framed ? { CROWDED_EMBED_HOSTS: embed } : {}), ...(pageTtlMinutes ? { CROWDED_PAGE_TTL_MINUTES: pageTtlMinutes } : {}) }, db, undefined, fake.fetch)).registry;
    r.register('institution-banking', 'crowded', () => bank);
    r.bind({ capability: 'institution-banking', market: 'US', provider: 'crowded', mode: 'sim' });
    return createApp({ db, registry: r, market: 'US', signingKey, issuer: 'https://api.zuz.example', clock: () => T, flags, pii, identity: new PostgresIdentityRepository(db, pii), ...(returnOrigin ? { paymentReturnOrigin: returnOrigin } : {}) });
  };
}, 60_000);
afterAll(async () => db.close());

/** An institution with its own approved US entity and KYB open, so the app's `perDiemHome` resolves (as load-wiring.test.ts sets it up). */
async function institution(): Promise<string> {
  const id = uuidv7(T);
  const n = seq++;
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'US')`, [id]);
  await decideKyb(db, id);
  await app.services.usBanking.link(id, uuidv7(T), { holder: 'institution', usEntity: { legalName: `ent_ok Friends ${n}`, ein: '12-3456789' } }, `own-link-${n}-0001`, '198.51.100.4', T);
  const ref = (await app.services.usBanking.account(id))!.ref!;
  await app.services.usBanking.onProviderApplication(ref, bank.decide(ref), T);
  return id;
}

/** A signed-in member enrolled at a new institution, with a per-diem opened the real way (MemberAccountService.open) in `home`. */
async function member(home: string): Promise<Member> {
  const s = app.services;
  const n = seq++;
  const started = await s.otp.start({ phone: `+1212555${String(7000 + n)}`, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `dev-c-${n}`, deviceName: 'Dana' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `dev-c-${n}`, deviceName: 'Dana', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  const inst = await institution();
  const enrolment = uuidv7(T);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, inst, principal.partyId]);
  const opener = new MemberAccountService({
    db,
    flags: new StaticFlags(undefined, { 'wallet.perDiem': true }),
    port: perDiem,
    provider: 'crowded',
    homeOf: async () => `h:${home}`,
    owners: { read: async () => ({ owner: { ...OWNER, email: `c${n}@example.test`, mobile: `+1415555${String(2000 + n)}` } }) },
    eligible: async () => true,
  });
  expect((await opener.open({ enrolmentId: enrolment }, T)).created).toBe(true);
  return { partyId: principal.partyId, access, stepUp, enrolment, inst };
}

const post = (m: Member, body: Record<string, unknown>, key: string, a: App = app) =>
  dispatch(a, {
    method: 'POST',
    url: '/v1/loads',
    headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': key, 'x-step-up': m.stepUp, 'x-forwarded-for': XFF },
    rawBody: JSON.stringify({ memberPartyId: m.partyId, amount: USD_100, method: 'hosted', consent: true, ...body }),
    now: T,
  });
const count = async (sql: string, args: unknown[]) => Number((await db.query<{ n: string }>(sql, args)).rows[0]!.n);
const linkOf = async (transferId: string) => (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'transfer' and entity_id = $1 and provider = 'crowded'`, [transferId])).rows[0]?.external_id;
const intentCalls = (chapter: string) => fake.calls.filter((c) => c.method === 'POST' && c.path.includes(`/chapters/${chapter}/`) && /\/intents$/.test(c.path));
const collectionCalls = (chapter: string) => fake.calls.filter((c) => c.method === 'POST' && c.path.includes(`/chapters/${chapter}/`) && /\/collections$/.test(c.path));

describe('B5 Crowded through the app, a chapter per load (T-1453)', () => {
  it('each hosted load pays into its own institution\'s chapter with its own owner, replays to the same page, and settles once when paid', async () => {
    const a = await member(chapters.A);
    const b = await member(chapters.B);
    const seen: Record<string, { view: LoadView; intent: string }> = {};
    for (const [name, m, chapter] of [['a', a, chapters.A], ['b', b, chapters.B]] as const) {
      const res = await post(m, {}, `b5-hosted-${name}-0001`);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const view = res.body as LoadView;
      expect(view).toMatchObject({ state: 'requires_action', amount: USD_100, action: { type: 'payment_page', url: expect.stringMatching(/^https:\/\//) } });
      const link = (await linkOf(view.id))!;
      expect(link).toMatch(new RegExp(`^crowded:${chapter}:`));
      const intent = link.split(':')[2]!;
      // The collection and the intent were made in THIS chapter only, and the intent is the one the page answers.
      expect(collectionCalls(chapter)).toHaveLength(1);
      expect(intentCalls(chapter)).toHaveLength(1);
      expect(view.action!.url).toBe(`${fake.paymentUrlBase}/${intent}`);
      const request = fake.intentRequest(intent);
      expect(request.payerIp).toBe('203.0.113.7');
      expect((intentCalls(chapter)[0]!.body as { data?: { userConsented?: boolean } }).data?.userConsented ?? (intentCalls(chapter)[0]!.body as { userConsented?: boolean }).userConsented).toBe(true);
      expect(request.contactId).toBeDefined();
      seen[name] = { view, intent };
    }
    // Two owners, two contacts, and neither chapter saw the other's calls.
    expect(fake.intentRequest(seen['a']!.intent).contactId).not.toBe(fake.intentRequest(seen['b']!.intent).contactId);
    expect(seen['a']!.view.action!.url).not.toBe(seen['b']!.view.action!.url);

    // A replay under the same key: the same page, no second intent anywhere.
    const again = await post(a, {}, 'b5-hosted-a-0001');
    expect((again.body as LoadView).action!.url).toBe(seen['a']!.view.action!.url);
    expect(intentCalls(chapters.A)).toHaveLength(1);
    expect(intentCalls(chapters.B)).toHaveLength(1);
    expect(await count(`select count(*) as n from ledger.journal where idempotency_key = $1`, [settleKey('b5-hosted-a-0001')])).toBe(0);

    // The fake pays A's intent by card; the next replay settles, once, for $100.
    fake.payIntent(`${chapters.A}:-:${seen['a']!.intent}`, 'card');
    const settled = await post(a, {}, 'b5-hosted-a-0001');
    expect(settled.body).toMatchObject({ state: 'settled' });
    expect(await count(`select count(*) as n from ledger.journal where idempotency_key = $1`, [settleKey('b5-hosted-a-0001')])).toBe(1);
    expect((await app.services.accounts.purses(a.partyId)).find((p) => p.currency === 'USD')!.available.minor).toBe(10_000n);
    await post(a, {}, 'b5-hosted-a-0001');
    expect(await count(`select count(*) as n from ledger.journal where idempotency_key = $1`, [settleKey('b5-hosted-a-0001')])).toBe(1);
    // B was never paid.
    expect((await post(b, {}, 'b5-hosted-b-0001')).body).toMatchObject({ state: 'requires_action' });
  }, 60_000);

  it('C1: the page carries our expiry; 90 minutes on, the sweep\'s expireLapsed fails the load PAGE_EXPIRED and a replay makes no new page', async () => {
    const m = await member(chapters.A);
    const res = await post(m, {}, 'c1-hosted-0001');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const view = res.body as LoadView;
    expect(view.action!.expiresAt).toBe(new Date(T.getTime() + 60 * 60_000).toISOString());
    const link = (await linkOf(view.id))!;
    const read = await registry.resolve<FundingPort>('funding', 'US').getLoad(link);
    const transfer = (await app.services.transfers.get(view.id))!;
    const intents = intentCalls(chapters.A).length;
    const out = await app.services.loads.expireLapsed(transfer, read, new Date(T.getTime() + 90 * 60_000));
    expect(out).toMatchObject({ state: 'failed', failureCode: 'PAGE_EXPIRED' });
    const again = await post(m, {}, 'c1-hosted-0001');
    expect(again.status).toBe(201); // createLoad always answers `created`; the replay carries the finished state
    expect(again.body).toMatchObject({ state: 'failed' });
    expect((again.body as LoadView).action).toBeUndefined();
    expect(intentCalls(chapters.A)).toHaveLength(intents);
  }, 60_000);

  it('a card load is 422 "This funding method is not supported" on the real binding, with no transfer', async () => {
    const m = await member(chapters.A);
    const before = fake.calls.length;
    const res = await post(m, { method: 'card', paymentMethodId: 'pm_ok' }, 'b5-card-0001');
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', detail: 'This funding method is not supported' });
    expect(await count(`select count(*) as n from ops.transfer where from_party_id = $1`, [m.partyId])).toBe(0);
    expect(fake.calls.length).toBe(before);
  }, 60_000);
});

// T-2083: the payment page on our own address, through the whole app. The load is found by our server from a signed token; the address framed is the vendor's answer at that moment.
describe('the payment page on our own address (T-2083, TST-WAL-002)', () => {
  const view = (url: string, a: App = app, now = T) => dispatch(a, { method: 'GET', url: new URL(url).pathname + new URL(url).search, headers: {}, rawBody: '', now });
  const start = async (key: string): Promise<{ m: Member; load: LoadView; intent: string }> => {
    const m = await member(chapters.A);
    const res = await post(m, {}, key);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const load = res.body as LoadView;
    return { m, load, intent: (await linkOf(load.id))!.split(':')[2]! };
  };
  beforeAll(() => {
    fake.collectionPage = (id) => `collectintentuuid=${id}&x=1`;
  });
  afterAll(() => {
    fake.collectionPage = undefined;
  });

  it('the load answers our address, and the page there frames the vendor page of that load', async () => {
    const { load, intent } = await start('t2083-page-0001');
    expect(load.action!.url).toMatch(new RegExp(`^https://api\\.zuz\\.example/v1/pay/${load.id}\\.[0-9a-z]+\\.[A-Za-z0-9_-]{43}$`));
    expect(JSON.stringify(load)).not.toContain('fake.invalid');
    const page = await view(load.action!.url);
    expect(page.status).toBe(200);
    expect(page.headers!['content-type']).toBe('text/html; charset=utf-8');
    const html = page.body as string;
    const src = /<iframe[^>]* src="([^"]+)"/.exec(html)![1]!.replaceAll('&#38;', '&');
    expect(src).toMatch(new RegExp(`^https://pay\\.fake\\.invalid/collection/[^/]+/embedded\\?collectintentuuid=${intent}&x=1&options=`));
    expect(html).toContain('$100.00');
    expect(page.headers!['content-security-policy']).toContain('frame-src https://pay.fake.invalid;');
  });

  it('nothing in the address but the token is read, and a changed, foreign or old token frames nothing', async () => {
    const { load } = await start('t2083-token-0001');
    const url = load.action!.url;
    const other = (await start('t2083-token-0002')).load;
    const plain = (await view(url)).body as string;
    const src = (h: string) => /<iframe[^>]* src="([^"]+)"/.exec(h)?.[1];
    expect(src((await view(`${url}?url=https://evil.example&src=https://evil.example&options=x`)).body as string)).toBe(src(plain));
    const [id, exp, mac] = url.split('/').at(-1)!.split('.') as [string, string, string];
    const calls = fake.calls.length;
    const later = (parseInt(exp, 36) + 9_999).toString(36);
    for (const bad of [id, `${id}.${exp}`, `${id}.${later}.${mac}`, `${other.id}.${exp}.${mac}`, `${id}.${exp}.${mac.slice(0, -1)}${mac.endsWith('A') ? 'B' : 'A'}`, 'https%3A%2F%2Fevil.example']) {
      const r = await view(`https://api.zuz.example/v1/pay/${bad}`);
      expect(r.status, bad).toBe(404);
      expect(r.body as string).not.toContain('<iframe');
    }
    expect((await view(url, app, new Date(T.getTime() + 60 * 60_000))).status).toBe(404);
    expect(fake.calls.length).toBe(calls);
  });

  it('a paid load frames nothing, the page itself moves no load, and the vendor being out is said', async () => {
    const { m, load, intent } = await start('t2083-paid-0001');
    fake.payIntent(`${chapters.A}:-:${intent}`, 'card');
    const r = await view(load.action!.url);
    expect(r.status).toBe(404);
    expect(r.body as string).not.toContain('<iframe');
    expect((await app.services.transfers.get(load.id))!.state).toBe('submitted');
    expect(await count(`select count(*) as n from ledger.journal where idempotency_key = $1`, [settleKey('t2083-paid-0001')])).toBe(0);
    expect((await post(m, {}, 't2083-paid-0001')).body).toMatchObject({ state: 'settled' });
    expect((await view(load.action!.url)).status).toBe(404);
    const down = await start('t2083-down-0001');
    fake.paymentUrlBase = 'http://pay.fake.invalid'; // the vendor's answer cannot be used
    try {
      const out = await view(down.load.action!.url);
      expect(out.status).toBe(503);
      expect(out.body as string).not.toContain('<iframe');
    } finally {
      fake.paymentUrlBase = 'https://pay.fake.invalid';
    }
  });

  it('a page that lasts a day is opened by the address from the start for as long, and no longer once it is paid (T-2383)', async () => {
    const long = appWith({ framed: true, pageTtlMinutes: 24 * 60 });
    const m = await member(chapters.A);
    const res = await post(m, {}, 't2383-life-0001', long);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const load = res.body as LoadView;
    const after = (hours: number) => new Date(T.getTime() + hours * 60 * 60_000);
    const end = after(24).toISOString();
    expect(load.action!.expiresAt).toBe(end);
    const got = await dispatch(long, { method: 'GET', url: `/v1/loads/${load.id}`, headers: { authorization: `Bearer ${m.access}` }, rawBody: '', now: T });
    expect((got.body as LoadView).action).toEqual(load.action);
    for (const hours of [2, 23]) {
      const open = await view(load.action!.url, long, after(hours));
      expect(open.status, `after ${hours} hours`).toBe(200);
      expect(open.body as string).toContain('<iframe');
    }
    expect((await view(load.action!.url, long, after(24))).status).toBe(404);
    fake.payIntent(`${chapters.A}:-:${(await linkOf(load.id))!.split(':')[2]!}`, 'card');
    const paid = await view(load.action!.url, long, after(2));
    expect(paid.status).toBe(404);
    expect(paid.body as string).not.toContain('<iframe');
  });

  it('with funding.ach off the page is closed; a vendor page that cannot be framed is answered as before', async () => {
    const { m, load } = await start('t2083-off-0001');
    const off = createApp({ db, registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T, flags: new StaticFlags(undefined, { 'wallet.enabled': true }), pii, identity: new PostgresIdentityRepository(db, pii) });
    expect((await view(load.action!.url)).status).toBe(200);
    expect((await view(load.action!.url, off)).status).toBe(404);
    const page = fake.collectionPage;
    fake.collectionPage = undefined;
    try {
      expect(((await post(m, {}, 't2083-off-0001')).body as LoadView).action!.url).toMatch(/^https:\/\/pay\.fake\.invalid\/[^/]+$/);
    } finally {
      fake.collectionPage = page;
    }
  });
});

// T-2096: where a hosted payment ends. In full, the vendor sends the payer to our two pages; in our frame, our own page moves there.
describe('a hosted payment ends on our own page (T-2096, TST-WAL-002)', () => {
  const ORIGIN = 'https://app.example';
  const BACK = { successUrl: `${ORIGIN}/payment/done?intentId={intentId}`, failureUrl: `${ORIGIN}/payment/not-completed?intentId={intentId}` };
  const NONE = { successUrl: undefined, failureUrl: undefined };
  const load = async (a: App, m: Member, key: string, body: Record<string, unknown> = {}) => {
    const res = await post(m, body, key, a);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const v = res.body as LoadView;
    return { v, sent: fake.intentRequest((await linkOf(v.id))!.split(':')[2]!) };
  };
  const pageOf = async (a: App, v: LoadView) => (await dispatch(a, { method: 'GET', url: new URL(v.action!.url).pathname, headers: {}, rawBody: '', now: T })).body as string;
  beforeAll(() => {
    fake.collectionPage = (id) => `collectintentuuid=${id}`;
  });
  afterAll(() => {
    fake.collectionPage = undefined;
  });

  it('in full: both addresses go with the intent when the setting is given, none when it is not; a body that names one changes neither', async () => {
    const m = await member(chapters.A);
    const asked = { successUrl: 'https://app.example/from-the-body', failureUrl: 'https://evil.example/' };
    const on = appWith({ framed: false, returnOrigin: ORIGIN });
    const off = appWith({ framed: false });
    const first = await load(on, m, 't2096-full-0001');
    expect(first.sent).toMatchObject({ ...BACK, payerIp: '203.0.113.7' });
    expect(new URL(first.v.action!.url).host).toBe('pay.fake.invalid');
    expect((await load(on, m, 't2096-full-0002', asked)).sent).toMatchObject(BACK);
    expect((await load(off, m, 't2096-full-0003')).sent).toMatchObject(NONE);
    expect((await load(off, m, 't2096-full-0004', asked)).sent).toMatchObject(NONE);
  }, 60_000);

  it('in our frame: the vendor gets no address, and our page carries the done one only when the setting is given', async () => {
    const m = await member(chapters.A);
    const on = appWith({ framed: true, returnOrigin: ORIGIN });
    const set = await load(on, m, 't2096-frame-0001');
    expect(set.sent).toMatchObject(NONE);
    const html = await pageOf(on, set.v);
    expect(html).toContain(`data-return="${ORIGIN}/payment/done"`);
    expect(html).toContain('<iframe');
    const unset = await load(app, m, 't2096-frame-0002');
    expect(unset.sent).toMatchObject(NONE);
    expect(await pageOf(app, unset.v)).not.toMatch(/data-return|app\.example/);
    // Neither the page nor its view moves the load.
    expect((await app.services.transfers.get(set.v.id))!.state).toBe('submitted');
    expect(await count(`select count(*) as n from ledger.journal where idempotency_key = $1`, [settleKey('t2096-frame-0001')])).toBe(0);
  }, 60_000);

  it('a load that stopped before its link goes on after the setting changed, as one collection and one intent', async () => {
    const m = await member(chapters.A);
    const on = appWith({ framed: false, returnOrigin: ORIGIN });
    const off = appWith({ framed: false });
    for (const [key, before, after, sent] of [['t2096-stop-0001', off, on, BACK], ['t2096-stop-0002', on, off, NONE]] as const) {
      const made = [collectionCalls(chapters.A).length, intentCalls(chapters.A).length] as const;
      fake.failIntents = 1;
      expect((await post(m, {}, key, before)).status).toBe(503);
      expect(fake.failIntents).toBe(0);
      const l = await load(after, m, key);
      expect(l.v.state).toBe('requires_action');
      expect(l.sent).toMatchObject(sent);
      expect(collectionCalls(chapters.A)).toHaveLength(made[0] + 1);
      expect(intentCalls(chapters.A)).toHaveLength(made[1] + 2); // the one that failed, and the one that was made
      expect((await load(before, m, key)).v.id).toBe(l.v.id);
      expect(intentCalls(chapters.A)).toHaveLength(made[1] + 2);
    }
  }, 60_000);
});

// T-1457 (W3): an institution chapter's payment event moves the hosted load it is linked to. Set-up on the B5 app (US banking on, the payer's home goes through it);
// delivery and replay through a SECOND app over the same database and registry with US banking OFF.
describe('an institution chapter\'s payment event moves its hosted load (T-1457, W3)', () => {
  let evSeq = 0;
  const paymentEvent = (type: string, chapter: string, paymentId: string, intentId: string) => ({ eventId: `w3-${++evSeq}-${type}`, eventType: type, version: '1.0', timestamp: '2026-12-11T08:59:00Z', context: { partnerId: 'p1', chapterId: chapter }, data: { paymentId, intentId, collectionId: 'col1' } });
  const deliver = async (...events: ReturnType<typeof paymentEvent>[]) => {
    const rawBody = JSON.stringify({ batchId: 'b-w3', count: events.length, events });
    const res = await dispatch(hook, { method: 'POST', url: '/v1/webhooks/crowded', headers: { 'x-webhook-signature': computeCrowdedSignature(HOOK_SECRET, rawBody) }, rawBody, now: T });
    await hook.services.webhooks.replay({ provider: 'crowded', now: T });
    return { res, rawBody };
  };
  const journals = (key: string) => count(`select count(*) as n from ledger.journal where idempotency_key = $1`, [key]);
  const stateOf = async (id: string) => (await app.services.transfers.get(id))!;
  const rowError = async (eventId: string) => (await db.query<{ processed_at: unknown; error: string | null }>(`select processed_at, error from ops.inbound_event where event_id = $1`, [eventId])).rows[0]!;

  async function hosted(chapter: string, key: string) {
    const m = await member(chapter);
    const res = await post(m, {}, key);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const view = res.body as LoadView;
    const intent = (await linkOf(view.id))!.split(':')[2]!;
    return { m, view, intent, ref: `${chapter}:-:${intent}` };
  }

  it('a card payment settles once; a duplicate batch, a re-delivery, a port read plus applyVendorState and a replay of the load leave one journal', async () => {
    const l = await hosted(chapters.A, 'w3-card-0001');
    const p = fake.payIntent(l.ref, 'card');
    const { res, rawBody } = await deliver(paymentEvent('collect.payment.succeeded', chapters.A, p, l.intent));
    expect(res.status).toBe(200);
    const t = await stateOf(l.view.id);
    expect(t.state).toBe('settled');
    const posted = (await db.query<{ n: string }>(`select coalesce(sum(p.amount_minor) filter (where p.amount_minor > 0), 0)::text as n from ledger.posting p join ledger.journal j on j.id = p.journal_id where j.idempotency_key = $1`, [settleKey('w3-card-0001')])).rows[0]!;
    expect(BigInt(posted.n)).toBe(10_000n);
    expect(await journals(settleKey('w3-card-0001'))).toBe(1);
    expect((await app.services.accounts.purses(l.m.partyId)).find((x) => x.currency === 'USD')!.available.minor).toBe(10_000n);
    // The same bytes again.
    const dup = await dispatch(hook, { method: 'POST', url: '/v1/webhooks/crowded', headers: { 'x-webhook-signature': computeCrowdedSignature(HOOK_SECRET, rawBody) }, rawBody, now: T });
    expect(dup.body).toEqual({ received: 1, stored: 0, duplicates: 1 });
    // A re-delivery under a new event id.
    await deliver(paymentEvent('collect.payment.succeeded', chapters.A, p, l.intent));
    // What the worker's sweep resume ends in: a port read of the intent ref, then applyVendorState.
    const link = (await linkOf(l.view.id))!;
    await applyVendorState(app.services.loads, t, await registry.resolve<FundingPort>('funding', 'US').getLoad(link), t.idempotencyKey, T);
    expect(await journals(settleKey('w3-card-0001'))).toBe(1);
    const replay = await post(l.m, {}, 'w3-card-0001');
    expect(replay.body).toMatchObject({ state: 'settled' });
    expect(await journals(settleKey('w3-card-0001'))).toBe(1);
    expect((await app.services.accounts.purses(l.m.partyId)).find((x) => x.currency === 'USD')!.available.minor).toBe(10_000n);
  }, 60_000);

  it('a bank-transfer payment, processing then succeeded, holds the load once', async () => {
    const l = await hosted(chapters.A, 'w3-ach-0001');
    const p = fake.payIntent(l.ref, 'ach');
    fake.process(p);
    fake.settle(p);
    await deliver(paymentEvent('collect.payment.processing', chapters.A, p, l.intent), paymentEvent('collect.payment.succeeded', chapters.A, p, l.intent));
    const t = await stateOf(l.view.id);
    expect(t.state).toBe('pending_hold');
    expect(t.holdReleasesAt).toBeDefined();
    expect(await journals(holdKey('w3-ach-0001'))).toBe(1);
    await deliver(paymentEvent('collect.payment.succeeded', chapters.A, p, l.intent));
    expect(await journals(holdKey('w3-ach-0001'))).toBe(1);
    expect(await journals(settleKey('w3-ach-0001'))).toBe(0);
  }, 60_000);

  it('C2: a page paid after expiry posts nothing and opens one load_paid_after_expiry case, however often the event comes', async () => {
    const l = await hosted(chapters.A, 'c2-late-0001');
    const link = (await linkOf(l.view.id))!;
    const read = await registry.resolve<FundingPort>('funding', 'US').getLoad(link);
    expect(await app.services.loads.expireLapsed((await stateOf(l.view.id)), read, new Date(T.getTime() + 90 * 60_000))).toMatchObject({ state: 'failed' });
    const avail = (await app.services.accounts.purses(l.m.partyId)).find((x) => x.currency === 'USD')!.available.minor;
    const p = fake.payIntent(l.ref, 'card');
    const { rawBody } = await deliver(paymentEvent('collect.payment.succeeded', chapters.A, p, l.intent));
    const cases = async () => (await db.query<{ payload: Record<string, unknown> }>(`select payload from ops.case where kind = 'load_paid_after_expiry' and dedupe_key = $1`, [`load-paid-after-expiry:${l.view.id}`])).rows;
    expect(await stateOf(l.view.id)).toMatchObject({ state: 'failed', failureCode: 'PAGE_EXPIRED' });
    expect(await journals(settleKey('c2-late-0001'))).toBe(0);
    expect((await app.services.accounts.purses(l.m.partyId)).find((x) => x.currency === 'USD')!.available.minor).toBe(avail);
    const rows = await cases();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ vendorStatus: 'succeeded', amount: USD_100 });
    const dup = await dispatch(hook, { method: 'POST', url: '/v1/webhooks/crowded', headers: { 'x-webhook-signature': computeCrowdedSignature(HOOK_SECRET, rawBody) }, rawBody, now: T });
    expect(dup.body).toEqual({ received: 1, stored: 0, duplicates: 1 });
    await deliver(paymentEvent('collect.payment.succeeded', chapters.A, p, l.intent));
    expect(await cases()).toHaveLength(1);
  }, 60_000);

  const caseRows = async (kind: string, transferId: string) =>
    (await db.query<{ status: string; payload: Record<string, unknown> }>(`select status, payload from ops.case where kind = $1 and dedupe_key = $2`, [kind, `${kind.replaceAll('_', '-')}:${transferId}`])).rows;
  const resolve = (kind: string, transferId: string) => db.query(`update ops.case set status = 'resolved', resolution = 'by hand', resolved_at = $3 where dedupe_key = $1 and kind = $2`, [`${kind.replaceAll('_', '-')}:${transferId}`, kind, T]);
  const usd = async (partyId: string) => (await app.services.accounts.purses(partyId)).find((x) => x.currency === 'USD')!.available.minor;
  const refOfPayment = (chapter: string, id: string) => `crowded:${chapter}:${id}`;

  it('D1: a settled card load paid twice opens one load_paid_twice case and credits once, however often the events come', async () => {
    const l = await hosted(chapters.A, 'd1-twice-0001');
    const p1 = fake.payIntent(l.ref, 'card');
    await deliver(paymentEvent('collect.payment.succeeded', chapters.A, p1, l.intent));
    expect((await stateOf(l.view.id)).state).toBe('settled');
    expect(await caseRows('load_paid_twice', l.view.id)).toHaveLength(0);
    const p2 = fake.payIntent(l.ref, 'card');
    const second = paymentEvent('collect.payment.succeeded', chapters.A, p2, l.intent);
    const { rawBody } = await deliver(second);
    expect((await stateOf(l.view.id)).state).toBe('settled');
    expect(await journals(settleKey('d1-twice-0001'))).toBe(1);
    expect(await usd(l.m.partyId)).toBe(10_000n);
    let rows = await caseRows('load_paid_twice', l.view.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload.paymentIds).toEqual([refOfPayment(chapters.A, p1), refOfPayment(chapters.A, p2)].sort());
    expect(rows[0]!.payload.amount).toEqual(USD_100);
    const dup = await dispatch(hook, { method: 'POST', url: '/v1/webhooks/crowded', headers: { 'x-webhook-signature': computeCrowdedSignature(HOOK_SECRET, rawBody) }, rawBody, now: T });
    expect(dup.body).toEqual({ received: 1, stored: 0, duplicates: 1 });
    await deliver(paymentEvent('collect.payment.succeeded', chapters.A, p2, l.intent));
    rows = await caseRows('load_paid_twice', l.view.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload.paymentIds).toHaveLength(2);
    await resolve('load_paid_twice', l.view.id);
    const p3 = fake.payIntent(l.ref, 'card');
    await deliver(paymentEvent('collect.payment.succeeded', chapters.A, p3, l.intent));
    rows = await caseRows('load_paid_twice', l.view.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('open');
    expect(rows[0]!.payload.paymentIds).toHaveLength(3);
    expect(await journals(settleKey('d1-twice-0001'))).toBe(1);
    expect(await usd(l.m.partyId)).toBe(10_000n);
  }, 60_000);

  it('D2: a held load paid again by card opens one load_paid_twice case and stays held', async () => {
    const l = await hosted(chapters.A, 'd2-held-0001');
    const p1 = fake.payIntent(l.ref, 'ach');
    fake.process(p1);
    fake.settle(p1);
    await deliver(paymentEvent('collect.payment.succeeded', chapters.A, p1, l.intent));
    expect((await stateOf(l.view.id)).state).toBe('pending_hold');
    const p2 = fake.payIntent(l.ref, 'card');
    await deliver(paymentEvent('collect.payment.succeeded', chapters.A, p2, l.intent));
    expect((await stateOf(l.view.id)).state).toBe('pending_hold');
    expect(await journals(holdKey('d2-held-0001'))).toBe(1);
    expect(await journals(settleKey('d2-held-0001'))).toBe(0);
    const rows = await caseRows('load_paid_twice', l.view.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload.paymentIds).toHaveLength(2);
  }, 60_000);

  it('D3: an expired page paid twice reopens the one load_paid_after_expiry case on the second payment, posting nothing', async () => {
    const l = await hosted(chapters.A, 'd3-late-0001');
    const link = (await linkOf(l.view.id))!;
    const read = await registry.resolve<FundingPort>('funding', 'US').getLoad(link);
    await app.services.loads.expireLapsed(await stateOf(l.view.id), read, new Date(T.getTime() + 90 * 60_000));
    const avail = await usd(l.m.partyId);
    const p1 = fake.payIntent(l.ref, 'card');
    await deliver(paymentEvent('collect.payment.succeeded', chapters.A, p1, l.intent));
    expect(await caseRows('load_paid_after_expiry', l.view.id)).toHaveLength(1);
    await resolve('load_paid_after_expiry', l.view.id);
    await deliver(paymentEvent('collect.payment.succeeded', chapters.A, p1, l.intent));
    expect((await caseRows('load_paid_after_expiry', l.view.id))[0]!.status).toBe('resolved');
    const p2 = fake.payIntent(l.ref, 'card');
    await deliver(paymentEvent('collect.payment.succeeded', chapters.A, p2, l.intent));
    const rows = await caseRows('load_paid_after_expiry', l.view.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('open');
    expect(rows[0]!.payload.paymentIds).toEqual([refOfPayment(chapters.A, p1), refOfPayment(chapters.A, p2)].sort());
    expect(await stateOf(l.view.id)).toMatchObject({ state: 'failed', failureCode: 'PAGE_EXPIRED' });
    expect(await journals(settleKey('d3-late-0001'))).toBe(0);
    expect(await usd(l.m.partyId)).toBe(avail);
  }, 60_000);

  it('chapter B\'s event naming A\'s intent moves nothing', async () => {
    const l = await hosted(chapters.A, 'w3-cross-0001');
    const p = fake.payIntent(l.ref, 'card');
    const e = paymentEvent('collect.payment.succeeded', chapters.B, p, l.intent);
    await deliver(e);
    expect((await stateOf(l.view.id)).state).toBe('submitted');
    expect(await journals(settleKey('w3-cross-0001'))).toBe(0);
    // Not linked, so it took the institution path, which is off on this app.
    expect((await rowError(e.eventId)).error).toContain('US banking');
  }, 60_000);

  // T-1473 (X1 to X3): the nightly recon over the same rig, no event for what it finds. Nothing is posted by it; each run reads the vendor through the real binding.
  describe('the nightly hosted-load recon over FakeCrowded (T-1473, X1 to X3)', () => {
    const RECON_AT = (days: number) => new Date(T.getTime() + days * 86_400_000);
    const recon = () => new HostedLoadRecon({ db, loads: app.services.loads, transfers: app.services.transfers, port: () => registry.resolve<FundingPort>('funding', 'US'), provider: 'crowded', market: 'US', clock: () => T, sleep: async () => {} });
    const breakRows = async (reason: string, transferId: string) => (await db.query<{ payload: Record<string, unknown> }>(`select payload from ops.case where dedupe_key = $1`, [`hosted-load-recon:${reason}:${transferId}`])).rows;
    const reads = (intent: string) => fake.calls.filter((c) => c.method === 'GET' && c.path.endsWith(`/intents/${intent}`)).length;

    it('X1: a second payment with no event opens one load_paid_twice case, posts nothing, reads the intent once, and a second run opens none', async () => {
      const l = await hosted(chapters.A, 'x1-twice-0001');
      const p1 = fake.payIntent(l.ref, 'card');
      await deliver(paymentEvent('collect.payment.succeeded', chapters.A, p1, l.intent));
      expect((await stateOf(l.view.id)).state).toBe('settled');
      const p2 = fake.payIntent(l.ref, 'card');
      const before = reads(l.intent);
      await recon().run(RECON_AT(1));
      expect(reads(l.intent) - before).toBe(1);
      const rows = await caseRows('load_paid_twice', l.view.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.payload.paymentIds).toEqual([refOfPayment(chapters.A, p1), refOfPayment(chapters.A, p2)].sort());
      expect(await journals(settleKey('x1-twice-0001'))).toBe(1);
      expect(await usd(l.m.partyId)).toBe(10_000n);
      await recon().run(RECON_AT(1), { force: true });
      expect(await caseRows('load_paid_twice', l.view.id)).toHaveLength(1);
      expect(await journals(settleKey('x1-twice-0001'))).toBe(1);
    }, 60_000);

    it('X2: a card refunded with no event opens one booked_not_paid break and leaves the load settled', async () => {
      const l = await hosted(chapters.A, 'x2-refund-0001');
      const p = fake.payIntent(l.ref, 'card');
      await deliver(paymentEvent('collect.payment.succeeded', chapters.A, p, l.intent));
      expect((await stateOf(l.view.id)).state).toBe('settled');
      fake.refundCard(p);
      await recon().run(RECON_AT(1));
      const rows = await breakRows('booked_not_paid', l.view.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.payload).toMatchObject({ vendorFailureCode: 'REFUNDED', state: 'settled' });
      expect((await stateOf(l.view.id)).state).toBe('settled');
      expect(await usd(l.m.partyId)).toBe(10_000n);
      expect(await journals(settleKey('x2-refund-0001'))).toBe(1);
    }, 60_000);

    it('X3: a payment of another amount leaves the load submitted and surfaces as vendor_stuck at 10 days, not paid_not_booked', async () => {
      const l = await hosted(chapters.A, 'x3-short-0001');
      const p = fake.payIntent(l.ref, 'card', { amount: 9_000n });
      await deliver(paymentEvent('collect.payment.succeeded', chapters.A, p, l.intent));
      expect((await stateOf(l.view.id)).state).toBe('submitted');
      await recon().run(RECON_AT(10));
      expect(await breakRows('vendor_stuck', l.view.id)).toHaveLength(1);
      expect(await breakRows('paid_not_booked', l.view.id)).toEqual([]);
      expect((await stateOf(l.view.id)).state).toBe('submitted');
      expect(await journals(settleKey('x3-short-0001'))).toBe(0);
    }, 60_000);
  });
});
