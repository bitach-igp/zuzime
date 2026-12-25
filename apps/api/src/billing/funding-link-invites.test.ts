// TST-WAL-015 the funder's free invite (T-1368, REQ-WAL-015): a T1-verified funder with no plan, no payment method and with
// `billing.stripe` OFF invites a member by phone or email. Keys are scoped to the sender; a per-minute send cap and rolling 24-hour
// caps (20 per sender, 3 per sender and contact, every status counted) bound the sends; the flag gates every operation.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey, type SigningKey } from '../auth/tokens.ts';
import { sha256Url } from '../crypto/hash.ts';
import { createApp, type App } from '../app.ts';
import { StaticFlags } from './capabilities.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { FundingLinkInvite } from './funding-link-invites.ts';
import { signedUp, testPii } from '../test-accounts.ts';

const NOW = new Date('2026-11-10T09:00:00Z');
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let db: TestDatabase;
let app: App;
let wide: App; // the same database with the minute cap raised, so only the daily caps bite
let off: App; // wallet.funderLink off
let sim: SimulatorHost;
let signingKey: SigningKey;
const people: Record<string, { partyId: string }> = {};

const tokens = new Map<App, Record<string, string>>();
const bearer = (a: App, who: string) => ({ authorization: `Bearer ${tokens.get(a)![who]!}` });
const callOn = (a: App, who: string, method: string, url: string, body?: unknown, key?: string, now = NOW) =>
  dispatch(a, { method, url: `/v1${url}`, headers: { ...bearer(a, who), ...(key ? { 'idempotency-key': key } : {}) }, rawBody: body === undefined ? '' : JSON.stringify(body), now });
const call = (who: string, method: string, url: string, body?: unknown, key?: string, now = NOW) => callOn(app, who, method, url, body, key, now);
const invite = (who: string, body: Record<string, unknown>, key: string, now = NOW, a: App = app) =>
  callOn(a, who, 'POST', '/funding-link-invites', { memberName: 'Dana Example', phone: '+1 555 555 0101', ...body }, key, now);
const verify = (partyId: string) =>
  db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, 'T1', 'US', 'simulator', 'approved', $3, $3::timestamptz + interval '1 day', $3)`, [`kyc-${partyId}`, partyId, NOW]);
const sms = (to: string) => sim.simulators.notify.sent.filter((n) => n.to === to);
const phone = (n: number) => `+1555555${String(1000 + n)}`;
const code = (r: { body?: unknown }) => (r.body as { code: string }).code;
const countFor = async (who: string) => (await db.query<{ n: number }>(`select count(*)::int as n from billing.funding_link_invite where sent_by = $1`, [people[who]!.partyId])).rows[0]!.n;

/** A funder invite row written directly, in any status and at any time. */
async function seed(who: string, o: { key: string; contact: string; status: string; at: Date; name?: string }): Promise<void> {
  await db.query(
    `insert into billing.funding_link_invite (id, idempotency_key, kind, funder_party_id, member_name, contact_kind, contact, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
     values ($1, $2, 'from_funder', $3, $4, 'phone', $5, $6, $7, $8, $9, $3, $9)`,
    [uuidv7(o.at), o.key, people[who]!.partyId, o.name ?? 'Dana Example', o.contact, sha256Url(`seed-${o.key}-${o.contact}`), o.status, new Date(o.at.getTime() + 7 * DAY), o.at],
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  sim = new SimulatorHost();
  signingKey = await generateSigningKey();
  const base = { db, registry: sim.registry, market: 'US' as const, signingKey, issuer: 'https://api.zuz.example', clock: () => NOW };
  // wallet.funderLink on and billing.stripe OFF (its default).
  app = createApp({ ...base, flags: new StaticFlags(undefined, { 'wallet.funderLink': true }) });
  wide = createApp({ ...base, flags: new StaticFlags(undefined, { 'wallet.funderLink': true }), fundingInviteRatePerMinute: 1000 });
  off = createApp({ ...base, flags: new StaticFlags(undefined, { 'wallet.funderLink': false }) });
  for (const who of ['ben', 'ann', 'carol', 'rita', 'dave', 'erin', 'frank']) {
    const partyId = uuidv7(NOW);
    people[who] = { partyId };
    for (const a of [app, wide, off]) tokens.set(a, { ...tokens.get(a), [who]: (await a.services.tokens.issue({ partyId: await signedUp(a.services.identity, partyId), deviceId: 'phone', roles: ['member'] })).accessToken });
  }
  for (const who of ['ben', 'carol', 'rita', 'dave', 'erin', 'frank']) await verify(people[who]!.partyId);
}, 60_000);
afterAll(async () => db.close());

describe('the funder free invite (TST-WAL-015, T-1368)', () => {
  let first: FundingLinkInvite;

  it('Ben, verified, with no billing customer and billing.stripe off, invites Dana: open, one SMS, token hash stored, nothing billed', async () => {
    const r = await invite('ben', {}, 'ben-invites-dana-1');
    expect(r.status).toBe(201);
    first = r.body as FundingLinkInvite;
    expect(first).toMatchObject({ memberName: 'Dana Example', contactKind: 'phone', contact: '•••• 0101', status: 'open', expiresAt: new Date(NOW.getTime() + 7 * DAY).toISOString() });
    expect(JSON.stringify(first)).not.toMatch(/token|5555550101/);
    const sent = sms('+15555550101');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ channel: 'sms', template: 'funder.link_invite', data: { funderName: expect.any(String), inviteUrl: expect.stringMatching(/^https:\/\/app\.zuz\.example\/link\?token=[\w-]{32}$/) } });
    const token = new URL(sent[0]!.data['inviteUrl']!).searchParams.get('token')!;
    expect((await db.query(`select id from billing.funding_link_invite where token_hash = $1`, [sha256Url(token)])).rows).toEqual([{ id: first.id }]);
    expect((await db.query(`select count(*)::int as n from billing.funding_link_invite where token_hash = $1`, [token])).rows[0]).toEqual({ n: 0 });
    for (const t of ['billing.funder_invite', 'billing.membership', 'billing.funding_link']) expect((await db.query(`select count(*)::int as n from ${t}`)).rows[0], t).toEqual({ n: 0 });
  });

  it('an unverified sender answers 403 and sends nothing; once verified the same key succeeds', async () => {
    const r = await invite('ann', { phone: '+15555550102' }, 'ann-key-0001');
    expect([r.status, code(r)]).toEqual([403, 'FORBIDDEN']);
    expect(await countFor('ann')).toBe(0);
    expect(sms('+15555550102')).toHaveLength(0);
    await verify(people['ann']!.partyId);
    expect((await invite('ann', { phone: '+15555550102' }, 'ann-key-0001')).status).toBe(201);
    expect(sms('+15555550102')).toHaveLength(1);
  });

  it('keys are scoped to the sender: Carol with Ben\'s key gets her own invite; a from_institution row with Ben\'s key answers 409', async () => {
    const c = await invite('carol', {}, 'ben-invites-dana-1');
    expect(c.status).toBe(201);
    expect((c.body as FundingLinkInvite).id).not.toBe(first.id);
    expect(((await invite('ben', {}, 'ben-invites-dana-1')).body as FundingLinkInvite).id).toBe(first.id);
    await db.query(
      `insert into billing.funding_link_invite (id, idempotency_key, kind, member_party_id, org_member_id, institution_id, recipient_hash, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
       values ($1, 'inst-key-0001', 'from_institution', $2, $3, $4, 'h', 'inst-token-hash', 'open', $5, $5, $6, $5)`,
      [uuidv7(NOW), uuidv7(NOW), uuidv7(NOW), uuidv7(NOW), NOW, people['ben']!.partyId],
    );
    const before = sim.simulators.notify.sent.length;
    const r = await invite('ben', { phone: '+15555550103' }, 'inst-key-0001');
    expect([r.status, code(r)]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect(sim.simulators.notify.sent.length).toBe(before);
  });

  it('the same key with another contact or name answers 409, a second open invite to the contact 409, and after 7 days it expires and frees the contact', async () => {
    expect(sms('+15555550101')).toHaveLength(2); // Ben's and Carol's
    for (const [body, key] of [[{ phone: '+15555550104' }, 'ben-invites-dana-1'], [{ memberName: 'Someone Else' }, 'ben-invites-dana-1']] as const) {
      const r = await invite('ben', body, key);
      expect([r.status, code(r)], key).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    }
    const dup = await invite('ben', { phone: '+1 (555) 555-0101' }, 'ben-invites-dana-2');
    expect([dup.status, code(dup)]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    const later = new Date(NOW.getTime() + 7 * DAY + 1);
    const list = await call('ben', 'GET', '/funding-link-invites', undefined, undefined, later);
    expect((list.body as { items: FundingLinkInvite[] }).items.map((i) => i.status)).toContain('expired');
    const again = await invite('ben', {}, 'ben-invites-dana-3', later);
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ status: 'open' });
    expect(sms('+15555550101')).toHaveLength(3);
  });

  it('validation answers 422 and sends nothing', async () => {
    const before = sim.simulators.notify.sent.length;
    for (const [body, key] of [
      [{ email: 'dana@example.com' }, 'val-both-0001'],
      [{ phone: undefined }, 'val-neither-01'],
      [{ phone: '555-0101' }, 'val-badphone-1'],
      [{ memberName: 'x'.repeat(81) }, 'val-longname-1'],
      [{ memberName: ' ' }, 'val-noname-001'],
      [{ phone: undefined, email: 'not-an-email' }, 'val-bademail-1'],
    ] as const) {
      expect((await invite('ben', body, key)).status, key).toBe(422);
    }
    expect(sim.simulators.notify.sent.length).toBe(before);
  });

  it('GET lists only the caller\'s invites, the contact masked, with no token anywhere', async () => {
    await invite('ben', { email: 'dana@example.com', phone: undefined }, 'ben-email-0001');
    const r = await call('ben', 'GET', '/funding-link-invites');
    expect(r.status).toBe(200);
    const items = (r.body as { items: FundingLinkInvite[] }).items;
    const mine = (await db.query<{ id: string }>(`select id from billing.funding_link_invite where kind = 'from_funder' and sent_by = $1`, [people['ben']!.partyId])).rows.map((x) => x.id);
    expect(items.map((i) => i.id).sort()).toEqual(mine.sort());
    expect(items.map((i) => i.contact)).toContain('d•••@example.com');
    expect(JSON.stringify(r.body)).not.toMatch(/token|5555550101|dana@example\.com/);
  });

  it('the send-rate cap: a sixth new invite in a minute answers 429, a replay is not counted, the next minute passes, Carol is not limited', async () => {
    const at = new Date(NOW.getTime() + 10 * MIN);
    const bodies = [0, 1, 2, 3, 4, 5].map((n) => ({ phone: phone(n) }));
    for (let n = 0; n < 5; n++) expect((await invite('rita', bodies[n]!, `rita-key-000${n}`, at)).status).toBe(201);
    const before = sim.simulators.notify.sent.length;
    const sixth = await invite('rita', bodies[5]!, 'rita-key-0005', at);
    expect([sixth.status, code(sixth)]).toEqual([429, 'RATE_LIMITED']);
    expect((sixth.body as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(0);
    expect(await countFor('rita')).toBe(5);
    expect(sim.simulators.notify.sent.length).toBe(before);
    expect((await invite('rita', bodies[0]!, 'rita-key-0000', at)).status).toBe(201); // a replay, not counted
    expect(sim.simulators.notify.sent.length).toBe(before);
    expect((await invite('rita', bodies[5]!, 'rita-key-0005', new Date(at.getTime() + MIN))).status).toBe(201);
    expect((await invite('carol', bodies[5]!, 'carol-key-0005', at)).status).toBe(201);
  });

  it('the daily sender cap: the 21st invite in 24 hours answers 429 from the oldest, and one more succeeds 24 hours after the first', async () => {
    const t0 = new Date(NOW.getTime() + HOUR);
    for (let n = 0; n < 20; n++) await seed('dave', { key: `dave-seed-${String(n).padStart(3, '0')}`, contact: phone(100 + n), status: n % 3 === 0 ? 'cancelled' : 'open', at: new Date(t0.getTime() + n * MIN) });
    const before = sim.simulators.notify.sent.length;
    const at = new Date(t0.getTime() + 30 * MIN);
    const r = await invite('dave', { phone: phone(200) }, 'dave-key-0021', at, wide);
    expect([r.status, code(r)]).toEqual([429, 'RATE_LIMITED']);
    expect((r.body as { retryAfterSeconds: number }).retryAfterSeconds).toBe((DAY - 30 * MIN) / 1000);
    expect(await countFor('dave')).toBe(20);
    expect(sim.simulators.notify.sent.length).toBe(before);
    // A replay at the cap is answered and not counted.
    expect((await invite('dave', { phone: phone(100) }, 'dave-seed-000', at, wide)).status).toBe(201);
    expect((await invite('dave', { phone: phone(200) }, 'dave-key-0021', new Date(t0.getTime() + DAY + 1000), wide)).status).toBe(201);
    expect((await invite('carol', { phone: phone(200) }, 'carol-key-0200', at, wide)).status).toBe(201);
  });

  it('the daily contact cap: a 4th invite to one phone answers 429 even though three were cancelled or expired, timed from the oldest of those three', async () => {
    const e0 = new Date(NOW.getTime() + 2 * DAY);
    await seed('erin', { key: 'erin-other-001', contact: phone(300), status: 'accepted', at: new Date(e0.getTime() - HOUR) }); // the sender's oldest, to someone else
    await seed('erin', { key: 'erin-seed-0001', contact: phone(301), status: 'cancelled', at: e0 });
    await seed('erin', { key: 'erin-seed-0002', contact: phone(301), status: 'expired', at: new Date(e0.getTime() + HOUR) });
    await seed('erin', { key: 'erin-seed-0003', contact: phone(301), status: 'cancelled', at: new Date(e0.getTime() + 2 * HOUR) });
    const at = new Date(e0.getTime() + 3 * HOUR);
    const before = sim.simulators.notify.sent.length;
    const r = await invite('erin', { phone: phone(301) }, 'erin-key-0004', at, wide);
    expect([r.status, code(r)]).toEqual([429, 'RATE_LIMITED']);
    expect((r.body as { retryAfterSeconds: number }).retryAfterSeconds).toBe((DAY - 3 * HOUR) / 1000);
    expect(await countFor('erin')).toBe(4);
    expect(sim.simulators.notify.sent.length).toBe(before);
    // A replay of an earlier key at the cap answers and is not counted; another contact and another sender still succeed.
    expect((await invite('erin', { phone: phone(301) }, 'erin-seed-0001', at, wide)).status).toBe(201);
    expect((await invite('erin', { phone: phone(302) }, 'erin-key-0005', at, wide)).status).toBe(201);
    expect((await invite('carol', { phone: phone(301) }, 'carol-key-0301', at, wide)).status).toBe(201);
  });

  // PGlite runs transactions one at a time, so this pins the outcome, not the per-sender advisory lock itself; the lock is
  // read-committed-only by construction and its real two-connection proof belongs to a Postgres probe.
  it('two sends from one sender at the cap: only one passes', async () => {
    const f0 = new Date(NOW.getTime() + 4 * DAY);
    for (let n = 0; n < 19; n++) await seed('frank', { key: `frank-seed-${String(n).padStart(3, '0')}`, contact: phone(400 + n), status: 'cancelled', at: new Date(f0.getTime() + n * MIN) });
    const at = new Date(f0.getTime() + HOUR);
    const rs = await Promise.all([invite('frank', { phone: phone(500) }, 'frank-key-0001', at, wide), invite('frank', { phone: phone(501) }, 'frank-key-0002', at, wide)]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 429]);
    expect(await countFor('frank')).toBe(20);
  });

  it('with wallet.funderLink off both answer 404 FEATURE_OFF and send nothing', async () => {
    const before = sim.simulators.notify.sent.length;
    const post = await invite('ben', { phone: '+15555550177' }, 'off-key-00001', NOW, off);
    const get = await callOn(off, 'ben', 'GET', '/funding-link-invites');
    expect([post.status, code(post), get.status, code(get)]).toEqual([404, 'FEATURE_OFF', 404, 'FEATURE_OFF']);
    expect(sim.simulators.notify.sent.length).toBe(before);
  });
});

describe('REQ-NOT-001: the language of a funding-link invite follows the address it goes to (T-1847)', () => {
  const MEMBER_PHONE = '+15555550188';
  const hebrewMember = uuidv7(NOW);
  const send = (contact: { phone: string } | { email: string; phone: undefined }, key: string) => invite('lang', contact, key, NOW, wide);
  const localesTo = (to: string) => sms(to).map((n) => n.locale);

  // A sender of its own, so no cap reached above bites here.
  beforeAll(async () => {
    const partyId = uuidv7(NOW);
    people['lang'] = { partyId };
    tokens.set(wide, { ...tokens.get(wide), lang: (await wide.services.tokens.issue({ partyId: await signedUp(wide.services.identity, partyId), deviceId: 'phone', roles: ['member'] })).accessToken });
    await verify(partyId);
  });

  it('a +972 phone gets Hebrew', async () => {
    // Stored and sent to as +972..., however it was typed.
    expect((await send({ phone: '+972 (50) 111-0005' }, 'lang-link-il')).status).toBe(201);
    expect(localesTo('+972501110005')).toEqual(['he']);
  });

  it('a +1 phone and an email get English', async () => {
    await send({ phone: '+15555550177' }, 'lang-link-us');
    await send({ email: 'lang@example.com', phone: undefined }, 'lang-link-mail');
    expect([localesTo('+15555550177'), localesTo('lang@example.com')]).toEqual([['en'], ['en']]);
  });

  it('a sender with no name is called by a word in the language of the message', async () => {
    const contacts = ['+972501110007', '+15555550178', 'unnamed@example.com'];
    await send({ phone: contacts[0]! }, 'lang-unnamed-il');
    await send({ phone: contacts[1]! }, 'lang-unnamed-us');
    await send({ email: contacts[2]!, phone: undefined }, 'lang-unnamed-mail');
    expect(contacts.map((to) => sms(to).map((n) => [n.locale, n.data['funderName']]))).toEqual([[['he', 'מישהו']], [['en', 'Someone']], [['en', 'Someone']]]);
  });

  it('the send makes no lookup of an account by contact', async () => {
    await wide.services.identity.createUser({ partyId: hebrewMember, phone: MEMBER_PHONE, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
    await db.query(`insert into notify.preference (party_id, language) values ($1, 'he')`, [hebrewMember]);
    const byPhone = vi.spyOn(wide.services.identity, 'findUserByPhone');
    const queries = vi.spyOn(db, 'query');
    const logs = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m));
    const r = await send({ phone: MEMBER_PHONE }, 'lang-link-member');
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

describe('REQ-WAL-015: a funding-link invite is built on the configured member app origin (T-1803)', () => {
  const MEMBER_APP = 'https://app.example.com';
  const PHONE = '+15555550166';
  // One new invite a minute, so a slot spent by a refusal would show.
  const prod = (webOrigins?: { memberApp?: string; console?: string }) => {
    const a = createApp({ db, registry: sim.registry, market: 'US', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, identity: wide.services.identity, flags: new StaticFlags(undefined, { 'wallet.funderLink': true }), fundingInviteRatePerMinute: 1, appEnv: 'prod', pii: testPii, ...(webOrigins ? { webOrigins } : {}) });
    tokens.set(a, tokens.get(wide)!);
    return a;
  };

  beforeAll(async () => {
    const partyId = uuidv7(NOW);
    people['origin'] = { partyId };
    tokens.set(wide, { ...tokens.get(wide), origin: (await wide.services.tokens.issue({ partyId: await signedUp(wide.services.identity, partyId), deviceId: 'phone', roles: ['member'] })).accessToken });
    await verify(partyId);
  });

  it('in production with no member app origin it answers 503 with no invite, no audit row, no message and no send counted; once it is set the same request sends once', async () => {
    const audits = async () => (await db.query<{ n: number }>('select count(*)::int as n from audit.entry')).rows[0]!.n;
    const before = await audits();
    for (const a of [prod(), prod({ console: 'https://console.example.com' })]) {
      const r = await invite('origin', { phone: PHONE }, 'origin-link-0001', NOW, a);
      expect([r.status, code(r)]).toEqual([503, 'PROVIDER_UNAVAILABLE']);
      expect(JSON.stringify(r.body)).not.toMatch(/MEMBER_APP_URL|CONSOLE_WEB_ORIGIN/);
    }
    expect([await countFor('origin'), await audits(), sms(PHONE)]).toEqual([0, before, []]);

    const set = prod({ memberApp: MEMBER_APP });
    const first = await invite('origin', { phone: PHONE }, 'origin-link-0001', NOW, set);
    expect(first.status).toBe(201);
    for (const a of [set, prod()]) expect(await invite('origin', { phone: PHONE }, 'origin-link-0001', NOW, a)).toMatchObject({ status: 201, body: first.body });
    expect(sms(PHONE).map((n) => n.data['inviteUrl'])).toEqual([expect.stringMatching(/^https:\/\/app\.example\.com\/link\?token=[\w-]{32}$/)]);
    expect(await countFor('origin')).toBe(1);
    // The minute held one send: the next new one is limited.
    expect((await invite('origin', { phone: '+15555550167' }, 'origin-link-0002', NOW, set)).status).toBe(429);
  });
});
