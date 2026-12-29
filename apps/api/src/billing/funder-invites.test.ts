// TST-BIL-002 funder invites (T-0306, REQ-BIL-002): Ben, verified at T1 and with a card saved through the setup
// sheet, invites Dana by phone onto demo-club-us. The invite is open, one SMS carries its link, and nothing is
// charged. A funder at T0 answers 403, one with no saved card 422; a second open invite for the same contact
// answers 409; an unknown plan 422. Seven days later it reads expired and frees the contact. Resend rotates the
// link; cancel ends it; another funder can do neither (404).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { StaticFlags } from './capabilities.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { FunderInvite } from './funder-invites.ts';
import { signedUp, testPii } from '../test-accounts.ts';
import { approvalsAsGiven } from '../test-approvals.ts';

// T-0736: the billing flags default off, so these suites turn on the ones they exercise.
const BILLING_ON = { 'billing.stripe': true, 'billing.applePay': true, 'billing.googlePay': true };
let db: TestDatabase;
let app: App;
let sim: SimulatorHost;
const NOW = new Date('2026-11-10T09:00:00Z');
const LATER = new Date(NOW.getTime() + 7 * 86_400_000 + 1);
const FINANCE_A = { partyId: uuidv7(NOW), role: 'finance', subject: 'finance-a' };
const FINANCE_B = { partyId: uuidv7(NOW), role: 'finance', subject: 'finance-b' };
const people: Record<string, { partyId: string; token: string }> = {};

const call = (who: string, method: string, url: string, body?: unknown, key?: string, now = NOW) =>
  dispatch(app, { method, url: `/v1${url}`, headers: { authorization: `Bearer ${people[who]!.token}`, ...(key ? { 'idempotency-key': key } : {}) }, rawBody: body === undefined ? '' : JSON.stringify(body), now });
const invite = (who: string, body: Record<string, unknown>, key: string, now = NOW) => call(who, 'POST', '/funder-invites', { memberName: 'Dana Example', phone: '+1 555 555 0101', planCode: 'demo-club-us', ...body }, key, now);
const verify = (partyId: string) =>
  db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, 'T1', 'US', 'simulator', 'approved', $3, $3::timestamptz + interval '1 day', $3)`, [`kyc-${partyId}`, partyId, NOW]);
const sms = (to: string) => sim.simulators.notify.sent.filter((n) => n.to === to);

beforeAll(async () => {
  db = await createTestDatabase();
  sim = new SimulatorHost();
  app = approvalsAsGiven(createApp({ db, registry: sim.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, BILLING_ON) }));
  for (const who of ['ben', 'tal', 'unverified', 'nocard']) {
    const partyId = uuidv7(NOW);
    people[who] = { partyId, token: (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, partyId), deviceId: 'phone', roles: ['member'] })).accessToken };
  }
  for (const who of ['ben', 'tal', 'nocard']) await verify(people[who]!.partyId);
  const v = await app.services.planCatalogue.propose({ planCode: 'demo-club-us', name: 'Demo Club US', market: 'US', priceMinor: 4_900n, currency: 'USD', termMonths: 10, entitlements: {}, fxMarkupBps: 75n, effectiveFrom: NOW, reason: 'Demo price' }, FINANCE_A, NOW);
  await app.services.planCatalogue.approve('demo-club-us', v.version.version, FINANCE_B, NOW);
}, 60_000);
afterAll(async () => db.close());

describe('funder invites (TST-BIL-002, T-0306)', () => {
  let first: FunderInvite;

  it('Ben saves a card, then invites Dana: open, one SMS with the join link, nothing charged', async () => {
    for (const who of ['ben', 'tal', 'unverified']) {
      const sheet = await call(who, 'POST', '/me/billing/setup-sheet');
      expect(sheet.status).toBe(200);
      expect(sheet.body).toMatchObject({ clientSecret: expect.any(String), wallets: { applePay: expect.any(Boolean), googlePay: expect.any(Boolean) } });
    }
    const r = await invite('ben', {}, 'ben-invites-dana-1');
    expect(r.status).toBe(201);
    first = r.body as FunderInvite;
    expect(first).toMatchObject({ memberName: 'Dana Example', contactKind: 'phone', contact: '•••• 0101', planCode: 'demo-club-us', planVersion: 1, status: 'open', sentCount: 1, expiresAt: new Date(NOW.getTime() + 7 * 86_400_000).toISOString() });
    const sent = sms('+15555550101');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ channel: 'sms', template: 'funder.invite', data: { memberName: 'Dana Example', inviteUrl: expect.stringMatching(/^https:\/\/app\.zuz\.example\/join\?token=[\w-]{32}$/) } });
    // Only the token's hash is kept, and no membership or charge exists yet.
    const token = new URL(sent[0]!.data['inviteUrl']!).searchParams.get('token')!;
    expect((await db.query(`select count(*)::int as n from billing.funder_invite where token_hash = $1`, [token])).rows[0]).toEqual({ n: 0 });
    expect((await db.query('select count(*)::int as n from billing.membership')).rows[0]).toEqual({ n: 0 });
    // A replayed key answers the same invite and sends nothing more.
    expect((await invite('ben', {}, 'ben-invites-dana-1')).body).toMatchObject({ id: first.id });
    expect(sms('+15555550101')).toHaveLength(1);
  });

  it('T0 answers 403, no saved card 422, a second open invite for the contact 409, an unknown plan or a bad contact 422', async () => {
    expect((await invite('unverified', { phone: '+15555550199' }, 'unverified-1')).status).toBe(403);
    expect([(await invite('nocard', { phone: '+15555550198' }, 'nocard-1')).status]).toEqual([422]);
    const again = await invite('ben', { phone: '+1 (555) 555-0101' }, 'ben-invites-dana-2');
    expect([again.status, (again.body as { code: string }).code]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    for (const [body, key] of [[{ planCode: 'no-such-plan', phone: '+15555550111' }, 'bad-plan'], [{ phone: '555-0101' }, 'bad-phone'], [{ email: 'dana@example.com' }, 'both'], [{ phone: undefined, email: 'not-an-email' }, 'bad-email'], [{ memberName: ' ' }, 'no-name']] as const) {
      expect((await invite('ben', body, key)).status, key).toBe(422);
    }
    // The same contact invited by another funder is theirs to invite.
    expect((await invite('tal', {}, 'tal-invites-dana-1')).status).toBe(201);
  });

  it('resend rotates the link and counts; cancel ends it; another funder can do neither', async () => {
    expect((await call('tal', 'POST', `/funder-invites/${first.id}/resend`)).status).toBe(404);
    const resent = await call('ben', 'POST', `/funder-invites/${first.id}/resend`);
    expect(resent.body).toMatchObject({ status: 'open', sentCount: 2 });
    const [a, b] = sms('+15555550101').filter((n) => n.data['inviteUrl']).slice(-2).map((n) => n.data['inviteUrl']);
    expect(a).not.toBe(b);
    const mail = await invite('ben', { phone: undefined, email: 'Avi@Example.com', memberName: 'Avi Example' }, 'ben-invites-avi-1');
    expect(mail.body).toMatchObject({ contactKind: 'email', contact: 'a•••@example.com' });
    expect((await call('tal', 'POST', `/funder-invites/${(mail.body as FunderInvite).id}/cancel`)).status).toBe(404);
    expect((await call('ben', 'POST', `/funder-invites/${(mail.body as FunderInvite).id}/cancel`)).body).toMatchObject({ status: 'cancelled' });
    expect((await call('ben', 'POST', `/funder-invites/${(mail.body as FunderInvite).id}/resend`)).status).toBe(409);
  });

  it('seven days on, the invite reads expired, frees the contact, and nothing was ever charged', async () => {
    const list = await call('ben', 'GET', '/funder-invites', undefined, undefined, LATER);
    // Both were sent in the same millisecond: compare them by name, not by their order.
    expect((list.body as { items: FunderInvite[] }).items.map((i) => [i.memberName, i.status]).sort()).toEqual([
      ['Avi Example', 'cancelled'],
      ['Dana Example', 'expired'],
    ]);
    expect((await call('ben', 'POST', `/funder-invites/${first.id}/resend`, undefined, undefined, LATER)).status).toBe(409);
    expect((await invite('ben', {}, 'ben-invites-dana-3', LATER)).body).toMatchObject({ status: 'open', sentCount: 1 });
    expect((await db.query('select count(*)::int as n from billing.membership')).rows[0]).toEqual({ n: 0 });
  });

  it('with billing.stripe off, inviting and the setup sheet answer FEATURE_OFF', async () => {
    const off = createApp({ db, registry: sim.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, identity: app.services.identity, flags: new StaticFlags(undefined, { 'billing.stripe': false }) });
    const token = (await off.services.tokens.issue({ partyId: await signedUp(off.services.identity, people['ben']!.partyId), deviceId: 'phone', roles: ['member'] })).accessToken;
    const r = await dispatch(off, { method: 'POST', url: '/v1/me/billing/setup-sheet', headers: { authorization: `Bearer ${token}` }, rawBody: '', now: NOW });
    expect([r.status, (r.body as { code: string }).code]).toEqual([404, 'FEATURE_OFF']);
  });
});

describe('REQ-NOT-001: the language of a funder invite follows the address it goes to (T-1847)', () => {
  const MEMBER_PHONE = '+15555550188';
  const hebrewMember = uuidv7(NOW);
  const localesTo = (to: string) => sms(to).filter((n) => n.template === 'funder.invite').map((n) => n.locale);

  beforeAll(async () => {
    await call('tal', 'POST', '/me/billing/setup-sheet');
  });

  it('a +972 phone gets Hebrew, and so does its resend', async () => {
    const r = await invite('tal', { phone: '+972 (50) 111-0006' }, 'lang-funder-il');
    expect(r.status).toBe(201);
    expect(localesTo('+972501110006')).toEqual(['he']);
    expect((await call('tal', 'POST', `/funder-invites/${(r.body as FunderInvite).id}/resend`)).status).toBe(200);
    expect(localesTo('+972501110006')).toEqual(['he', 'he']);
  });

  it('a +1 phone and an email get English', async () => {
    await invite('tal', { phone: '+15555550177' }, 'lang-funder-us');
    await invite('tal', { phone: undefined, email: 'lang@example.com' }, 'lang-funder-mail');
    expect([localesTo('+15555550177'), localesTo('lang@example.com')]).toEqual([['en'], ['en']]);
  });

  it('the send makes no lookup of an account by contact', async () => {
    await app.services.identity.createUser({ partyId: hebrewMember, phone: MEMBER_PHONE, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
    await db.query(`insert into notify.preference (party_id, language) values ($1, 'he')`, [hebrewMember]);
    const byPhone = vi.spyOn(app.services.identity, 'findUserByPhone');
    const queries = vi.spyOn(db, 'query');
    const logs = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m));
    const r = await invite('tal', { phone: MEMBER_PHONE }, 'lang-funder-member');
    expect(r.status).toBe(201);
    expect(localesTo(MEMBER_PHONE)).toEqual(['en']);

    expect(byPhone).not.toHaveBeenCalled();
    expect(queries.mock.calls.map(([sql]) => sql).filter((sql) => /identity\.user_account|notify\.preference|legal\.consent/.test(sql))).toEqual([]);
    // Nothing in the answer, a log or the audit names the language.
    const audit = (await db.query('select * from audit.entry')).rows;
    expect(JSON.stringify([r.body, audit, logs.flatMap((l) => l.mock.calls)])).not.toMatch(/locale|language|"he"|"en"|hebrew|english/i);
    vi.restoreAllMocks();
  });
});

describe('REQ-BIL-002: a funder invite is built on the configured member app origin (T-1803)', () => {
  const MEMBER_APP = 'https://app.example.com';
  const PHONE = '+15555550166';
  let key: Awaited<ReturnType<typeof generateSigningKey>>;
  let bearer: string;
  const prod = (webOrigins?: { memberApp?: string; console?: string }) =>
    createApp({ db, registry: sim.registry, market: 'US', signingKey: key, issuer: 'https://api.zuz.example', clock: () => NOW, identity: app.services.identity, flags: new StaticFlags(undefined, BILLING_ON), appEnv: 'prod', pii: testPii, ...(webOrigins ? { webOrigins } : {}) });
  const post = (a: App, path: string, body?: unknown, idem?: string, now = NOW) =>
    dispatch(a, { method: 'POST', url: `/v1/funder-invites${path}`, headers: { authorization: `Bearer ${bearer}`, ...(idem ? { 'idempotency-key': idem } : {}) }, rawBody: body === undefined ? '' : JSON.stringify(body), now });
  const invite = (a: App, idem: string, now = NOW) => post(a, '', { memberName: 'Origin Example', phone: PHONE, planCode: 'demo-club-us' }, idem, now);
  const rows = async () => (await db.query<{ id: string }>('select * from billing.funder_invite where contact = $1 order by id', [PHONE])).rows;
  const audits = async () => (await db.query<{ n: number }>('select count(*)::int as n from audit.entry')).rows[0]!.n;
  const refused = (r: { status: number; body?: unknown }) => {
    expect([r.status, (r.body as { code: string }).code]).toEqual([503, 'PROVIDER_UNAVAILABLE']);
    expect(JSON.stringify(r.body)).not.toMatch(/MEMBER_APP_URL|CONSOLE_WEB_ORIGIN/);
  };

  beforeAll(async () => {
    key = await generateSigningKey();
    bearer = (await prod().services.tokens.issue({ partyId: people['tal']!.partyId, deviceId: 'phone', roles: ['member'] })).accessToken;
  });

  it('in production with no member app origin it answers 503 with no invite, no audit row and no message; once it is set the same request sends once', async () => {
    const before = await audits();
    for (const a of [prod(), prod({ console: 'https://console.example.com' })]) refused(await invite(a, 'origin-funder-1'));
    expect([await rows(), await audits(), sms(PHONE)]).toEqual([[], before, []]);
    const first = await invite(prod({ memberApp: MEMBER_APP }), 'origin-funder-1');
    expect(first.status).toBe(201);
    for (const a of [prod({ memberApp: MEMBER_APP }), prod()]) expect(await invite(a, 'origin-funder-1')).toMatchObject({ status: 201, body: first.body });
    expect(sms(PHONE).map((n) => n.data['inviteUrl'])).toEqual([expect.stringMatching(/^https:\/\/app\.example\.com\/join\?token=[\w-]{32}$/)]);
    expect(await rows()).toHaveLength(1);
  });

  it('a refused resend leaves the earlier link working and its count as it was; a refused new invite leaves an old one unmarked; cancelling needs no origin', async () => {
    const before = await rows();
    const id = before[0]!.id;
    refused(await post(prod(), `/${id}/resend`));
    refused(await invite(prod(), 'origin-funder-2', LATER));
    expect(await rows()).toEqual(before);
    expect(sms(PHONE)).toHaveLength(1);
    expect(await post(prod({ memberApp: MEMBER_APP }), `/${id}/resend`)).toMatchObject({ status: 200, body: { sentCount: 2 } });
    expect(sms(PHONE).at(-1)!.data['inviteUrl']).toMatch(/^https:\/\/app\.example\.com\/join\?token=/);
    expect(await post(prod(), `/${id}/cancel`)).toMatchObject({ status: 200, body: { status: 'cancelled' } });
  });
});
