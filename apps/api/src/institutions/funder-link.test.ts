// TST-INS-030 the institution sends the roster's parent email one sealed sign-up link per enrolment (T-1370, REQ-INS-030, REQ-WAL-015):
// `POST /institutions/{id}/members/{memberId}/funder-link`, behind `wallet.funderLink`, for the institution's finance staff and admins. The
// address is the roster's and is never returned, stored (a hash only) or audited; keys are scoped to the sending staff party.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey, type SigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { sha256Url } from '../crypto/hash.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { signedUp, testPii } from '../test-accounts.ts';

const NOW = new Date('2026-12-10T09:00:00Z');
const DAY = 24 * 3_600_000;
const LATER = new Date(NOW.getTime() + 8 * DAY);
const PARENT = 'p@example.com';
let db: TestDatabase;
let app: App;
let later: App; // the same database, its clock eight days on
let off: App; // wallet.funderLink off
let sim: SimulatorHost;
let signingKey: SigningKey;
let inst: string;
let otherInst: string;
let importId: string;
let rowNo = 0;
let seq = 0;
const people: Record<string, string> = {};
const bearers = new Map<App, Record<string, string>>();

const post = (a: App, who: string, memberId: string, key?: string, now = NOW, institution = inst) =>
  dispatch(a, { method: 'POST', url: `/v1/institutions/${institution}/members/${memberId}/funder-link`, headers: { authorization: `Bearer ${bearers.get(a)![who]!}`, ...(key ? { 'idempotency-key': key } : {}) }, rawBody: '', now });
const body = (r: { body?: unknown }) => r.body as Record<string, unknown>;
const mails = () => sim.simulators.notify.sent.filter((n) => n.template === 'funder.link_signup');
const count = async (sql: string, args: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, args)).rows[0]!.n;
const audits = () => count(`audit.entry where action = 'institution.funder_link.sent'`);
const verify = (partyId: string) =>
  db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, 'T1', 'US', 'simulator', 'approved', $3, $3::timestamptz + interval '1 day', $3)`, [`kyc-${partyId}`, partyId, NOW]);

async function person(who: string, o: { staff?: [string, 'finance' | 'admin' | 'staff']; verified?: boolean } = {}): Promise<void> {
  const partyId = uuidv7(NOW);
  people[who] = partyId;
  for (const a of [app, later, off]) bearers.set(a, { ...bearers.get(a), [who]: (await a.services.tokens.issue({ partyId: await signedUp(a.services.identity, partyId), deviceId: 'phone', roles: ['member'] })).accessToken });
  if (o.staff) await db.query('insert into org.staff (party_id, institution_id, role) values ($1, $2, $3)', [partyId, o.staff[0], o.staff[1]]);
  if (o.verified) await verify(partyId);
}

/** A roster row and its enrolment. `email: null` leaves the roster without a parent email. */
async function enrol(name: string, o: { status?: string; email?: string | null; funder?: string; joined?: boolean } = {}): Promise<{ id: string; party: string | null }> {
  const n = ++rowNo;
  const id = uuidv7(NOW);
  const status = o.status ?? 'active';
  const party = o.joined === false || status === 'invited' ? null : uuidv7(NOW);
  await db.query(`insert into org.roster_row (import_id, row_number, member_name, funder_email) values ($1, $2, $3, $4)`, [importId, n, name, o.email === undefined ? PARENT : o.email]);
  await db.query(`insert into org.member (id, institution_id, import_id, row_number, member_name, member_party_id, funder_party_id, status) values ($1, $2, $3, $4, $5, $6, $7, $8)`, [id, inst, importId, n, name, party, o.funder ?? null, status]);
  return { id, party };
}

const inviteRows = async (memberId: string) => (await db.query<Record<string, unknown>>('select * from billing.funding_link_invite where org_member_id = $1 order by created_at, id', [memberId])).rows;

beforeAll(async () => {
  db = await createTestDatabase();
  sim = new SimulatorHost();
  signingKey = await generateSigningKey();
  const base = { db, fundingInviteRatePerMinute: 100, registry: sim.registry, market: 'US' as const, signingKey, issuer: 'https://api.zuz.example' };
  const flags = () => new StaticFlags(undefined, { 'wallet.funderLink': true });
  app = createApp({ ...base, clock: () => NOW, flags: flags() });
  later = createApp({ ...base, clock: () => LATER, flags: flags() });
  off = createApp({ ...base, clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.funderLink': false }) });
  await app.services.plans.ensurePlan('club', 'Zuz');
  await app.services.plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  inst = uuidv7(NOW);
  otherInst = uuidv7(NOW);
  for (const [id, name] of [[inst, 'Yeshivat Example'], [otherInst, 'Other School']] as const) await db.query(`insert into org.institution (id, name, market) values ($1, $2, 'US')`, [id, name]);
  importId = uuidv7(NOW);
  await db.query(`insert into org.roster_import (id, idempotency_key, institution_id, status, row_count, error_count, mapping, created_by, committed_at) values ($1, 'import-key-0001', $2, 'committed', 0, 0, '{}', $3, $4)`, [importId, inst, uuidv7(NOW), NOW]);
  await person('fin', { staff: [inst, 'finance'] });
  await person('admin', { staff: [inst, 'admin'] });
  await person('plain', { staff: [inst, 'staff'] });
  await person('otherFin', { staff: [otherInst, 'finance'] });
  await person('member');
  await person('parent', { verified: true });
  await person('stranger');
}, 60_000);
afterAll(async () => db.close());

describe('the institution sends the roster parent a sign-up link (TST-INS-030, T-1370)', () => {
  let dana: { id: string; party: string | null };
  let eli: { id: string; party: string | null };
  let firstExpires: string;

  it('finance on Dana\'s active enrolment: 201, 7 days, no address anywhere; one email to the roster address whose token hashes to the stored one; one audit row', async () => {
    dana = await enrol('Dana Roster');
    eli = await enrol('Eli Roster');
    const a0 = await audits();
    const r = await post(app, 'fin', dana.id, 'fin-sends-dana-01');
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ status: 'sent', expiresAt: new Date(NOW.getTime() + 7 * DAY).toISOString() });
    firstExpires = body(r)['expiresAt'] as string;
    expect(JSON.stringify(r.body)).not.toContain('@');
    const sent = mails();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ channel: 'email', to: PARENT, template: 'funder.link_signup', category: 'service', data: { memberName: 'Dana Roster', institutionName: 'Yeshivat Example', inviteUrl: expect.stringMatching(/^https:\/\/app\.zuz\.example\/link\?token=[\w-]{32}$/) } });
    const token = new URL(sent[0]!.data['inviteUrl']!).searchParams.get('token')!;
    const rows = await inviteRows(dana.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'from_institution', status: 'open', member_party_id: dana.party, institution_id: inst, sent_by: people['fin'], idempotency_key: 'fin-sends-dana-01', token_hash: sha256Url(token), recipient_hash: sha256Url(PARENT), contact: null, contact_kind: null, member_name: null });
    expect(new Date(rows[0]!['expires_at'] as string).toISOString()).toBe(firstExpires);
    expect(JSON.stringify(rows)).not.toMatch(/p@example|example\.com/);
    expect(await audits()).toBe(a0 + 1);
    const entry = (await db.query<{ actor_id: string; actor_role: string; subject: string; payload: unknown }>(`select actor_id, actor_role, subject, payload from audit.entry where action = 'institution.funder_link.sent' order by seq desc limit 1`)).rows[0]!;
    expect(entry).toMatchObject({ actor_id: people['fin'], actor_role: 'org_finance', subject: `institution:${inst}`, payload: { enrolmentId: dana.id } });
    expect(JSON.stringify(entry)).not.toMatch(/p@example|token/);
  });

  it('the same key: the same body, still one email and one audit row; the same key on Eli: 409 with no email; the admin\'s equal key on Dana is a new send, 409 link_open', async () => {
    const a0 = await audits();
    const again = await post(app, 'fin', dana.id, 'fin-sends-dana-01');
    expect([again.status, again.body]).toEqual([201, { status: 'sent', expiresAt: firstExpires }]);
    expect(mails()).toHaveLength(1);
    expect(await audits()).toBe(a0);
    const other = await post(app, 'fin', eli.id, 'fin-sends-dana-01');
    expect([other.status, body(other)['code'], body(other)['detail']]).toEqual([409, 'IDEMPOTENCY_CONFLICT', 'This Idempotency-Key sent a different link']);
    expect(mails()).toHaveLength(1);
    expect(await inviteRows(eli.id)).toHaveLength(0);
    const admin = await post(app, 'admin', dana.id, 'fin-sends-dana-01');
    expect([admin.status, body(admin)['code'], body(admin)['reason']]).toEqual([409, 'IDEMPOTENCY_CONFLICT', 'link_open']);
    expect(mails()).toHaveLength(1);
  });

  it('a second send with a new key: 409 link_open with the same expiresAt, no email; eight days later a new send succeeds and the old row reads expired', async () => {
    const r = await post(app, 'fin', dana.id, 'fin-sends-dana-02');
    expect([r.status, body(r)['code'], body(r)['reason'], body(r)['expiresAt']]).toEqual([409, 'IDEMPOTENCY_CONFLICT', 'link_open', firstExpires]);
    expect(mails()).toHaveLength(1);
    const n = await post(later, 'fin', dana.id, 'fin-sends-dana-03', LATER);
    expect(n.status).toBe(201);
    expect(body(n)['expiresAt']).toBe(new Date(LATER.getTime() + 7 * DAY).toISOString());
    expect(mails()).toHaveLength(2);
    expect((await inviteRows(dana.id)).map((x) => x['status'])).toEqual(['expired', 'open']);
    expect(mails()[1]!.data['inviteUrl']).not.toBe(mails()[0]!.data['inviteUrl']);
  });

  it('the admin succeeds; a staff-role user, another institution\'s finance and a member token answer 404 alike and send nothing', async () => {
    const m = await enrol('Gil Roster');
    const sent0 = mails().length;
    const a0 = await audits();
    const results = [await post(app, 'plain', m.id, 'plain-sends-0001'), await post(app, 'otherFin', m.id, 'other-sends-0001'), await post(app, 'member', m.id, 'member-sends-0001'), await post(app, 'otherFin', m.id, 'other-sends-0002', NOW, otherInst)];
    for (const r of results) expect([r.status, body(r)['code']]).toEqual([404, 'NOT_FOUND']);
    expect(mails()).toHaveLength(sent0);
    expect(await inviteRows(m.id)).toHaveLength(0);
    const ok = await post(app, 'admin', m.id, 'admin-sends-0001');
    expect(ok.status).toBe(201);
    expect(mails()).toHaveLength(sent0 + 1);
    expect(await audits()).toBe(a0 + 1);
    expect((await db.query<{ actor_role: string }>(`select actor_role from audit.entry where action = 'institution.funder_link.sent' order by seq desc limit 1`)).rows[0]!.actor_role).toBe('org_admin');
  });

  it('an invited enrolment is 422 not_joined; no parent email is 422 no_parent_email; removed, unknown and another roster\'s member are 404; no email', async () => {
    const sent0 = mails().length;
    const invited = await enrol('Hana Roster', { status: 'invited' });
    const r = await post(app, 'fin', invited.id, 'invited-sends-001');
    expect([r.status, body(r)['code'], body(r)['reason'], body(r)['detail']]).toEqual([422, 'VALIDATION_FAILED', 'not_joined', 'The student has not joined yet']);
    const noMail = await enrol('Ira Roster', { email: null });
    const blank = await enrol('Jon Roster', { email: '  ' });
    for (const m of [noMail, blank]) {
      const x = await post(app, 'fin', m.id, `no-mail-${m.id.slice(-8)}-xx`);
      expect([x.status, body(x)['code'], body(x)['reason']]).toEqual([422, 'VALIDATION_FAILED', 'no_parent_email']);
    }
    const removed = await enrol('Kay Roster', { status: 'removed' });
    const foreign = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Other Student', $3, 'active')`, [foreign, otherInst, uuidv7(NOW)]);
    for (const id of [removed.id, uuidv7(NOW), foreign, 'not-a-uuid']) {
      const x = await post(app, 'fin', id, `gone-${++seq}-0000000`);
      expect([x.status, body(x)['code']]).toEqual([404, 'NOT_FOUND']);
    }
    expect(mails()).toHaveLength(sent0);
    expect(await count('billing.funding_link_invite where org_member_id = any($1::uuid[])', [[invited.id, noMail.id, blank.id, removed.id]])).toBe(0);
  });

  it('a recorded funder, an active membership funder and an active funding link: 409 has_funder, no email; an ended link does not block', async () => {
    const sent0 = mails().length;
    const recorded = await enrol('Lia Roster', { funder: uuidv7(NOW) });
    const member = await enrol('Max Roster');
    const linked = await enrol('Noa Roster');
    const ended = await enrol('Omer Roster');
    await db.query(
      `insert into billing.membership (id, idempotency_key, member_party_id, funder_party_id, plan_code, plan_version, status, term_months, price_minor, currency, created_at, updated_at)
       values ($1, 'membership-key-01', $2, $3, 'club', 1, 'active', 10, 4900, 'USD', $4, $4)`,
      [uuidv7(NOW), member.party, uuidv7(NOW), NOW],
    );
    const seedLink = async (m: { party: string | null }, status: string): Promise<void> => {
      const inviteId = uuidv7(NOW);
      await db.query(
        `insert into billing.funding_link_invite (id, idempotency_key, kind, funder_party_id, member_name, contact_kind, contact, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
         values ($1, $2, 'from_funder', $3, 'X', 'email', $4, $5, 'accepted', $6, $6, $3, $6)`,
        [inviteId, `link-seed-${++seq}-0000`, uuidv7(NOW), `x${seq}@example.com`, `th-${inviteId}`, NOW],
      );
      await db.query(`insert into billing.funding_link (id, member_party_id, funder_party_id, source, invite_id, status, created_at) values ($1, $2, $3, 'funder_invite', $4, $5, $6)`, [uuidv7(NOW), m.party, uuidv7(NOW), inviteId, status, NOW]);
    };
    await seedLink(linked, 'active');
    await seedLink(ended, 'ended');
    for (const m of [recorded, member, linked]) {
      const x = await post(app, 'fin', m.id, `has-funder-${++seq}-000`);
      expect([x.status, body(x)['code'], body(x)['reason']]).toEqual([409, 'IDEMPOTENCY_CONFLICT', 'has_funder']);
    }
    expect(mails()).toHaveLength(sent0);
    expect((await post(app, 'fin', ended.id, 'ended-link-sends-1')).status).toBe(201);
    expect(mails()).toHaveLength(sent0 + 1);
  });

  it('the link\'s accept (T-1369): a T1-verified new party gets one funding link to Dana and org.member.funder_party_id stays null; an unverified one is 403 and the invite stays open', async () => {
    const m = await enrol('Pia Roster');
    expect((await post(app, 'fin', m.id, 'pia-sends-0000001')).status).toBe(201);
    const token = new URL(mails().at(-1)!.data['inviteUrl']!).searchParams.get('token')!;
    const accept = (who: string, key: string) => dispatch(app, { method: 'POST', url: `/v1/funding-link-invites/${token}/accept`, headers: { authorization: `Bearer ${bearers.get(app)![who]!}`, 'idempotency-key': key }, rawBody: '', now: NOW });
    const no = await accept('stranger', 'stranger-accepts-1');
    expect([no.status, body(no)['code']]).toEqual([403, 'FORBIDDEN']);
    expect(await count(`billing.funding_link where member_party_id = $1`, [m.party])).toBe(0);
    expect((await inviteRows(m.id))[0]!['status']).toBe('open');
    const yes = await accept('parent', 'parent-accepts-01');
    expect([yes.status, body(yes)['role']]).toEqual([200, 'funder']);
    expect(await count(`billing.funding_link where member_party_id = $1 and funder_party_id = $2 and status = 'active'`, [m.party, people['parent']])).toBe(1);
    expect((await db.query<{ funder_party_id: string | null }>('select funder_party_id from org.member where id = $1', [m.id])).rows[0]!.funder_party_id).toBeNull();
    // With a link now active, a further send is has_funder (the invite is accepted, so not link_open).
    const x = await post(app, 'fin', m.id, 'pia-sends-0000002');
    expect([x.status, body(x)['reason']]).toEqual([409, 'has_funder']);
  });

  it('a missing or short Idempotency-Key is 422; flag off is 404 FEATURE_OFF with nothing sent', async () => {
    const m = await enrol('Quin Roster');
    const sent0 = mails().length;
    const none = await post(app, 'fin', m.id);
    expect([none.status, body(none)['code']]).toEqual([422, 'VALIDATION_FAILED']);
    const short = await post(app, 'fin', m.id, 'short');
    expect(short.status).toBe(422);
    const r = await post(off, 'fin', m.id, 'flag-off-sends-01');
    expect([r.status, body(r)['code']]).toEqual([404, 'FEATURE_OFF']);
    expect(mails()).toHaveLength(sent0);
    expect(await inviteRows(m.id)).toHaveLength(0);
  });
});

describe('REQ-NOT-001: the language of a sign-up link follows the address it goes to (T-1847)', () => {

  // The link goes by email only (the roster's parent email), so there is no phone case.
  it('an email gets English, a +972 phone on the same roster row notwithstanding', async () => {
    const m = await enrol('Lang Roster', { email: 'lang@example.com' });
    await db.query(`update org.roster_row set funder_phone = '+972501110004' where import_id = $1 and row_number = $2`, [importId, rowNo]);
    expect((await post(app, 'fin', m.id, 'lang-sends-0001')).status).toBe(201);
    expect(mails().filter((n) => n.to === 'lang@example.com').map((n) => [n.channel, n.locale])).toEqual([['email', 'en']]);
  });

  it('the send makes no lookup of an account by contact', async () => {
    const m = await enrol('Quiet Roster', { email: 'quiet@example.com' });
    const byPhone = vi.spyOn(app.services.identity, 'findUserByPhone');
    const queries = vi.spyOn(db, 'query');
    const logs = (['log', 'info', 'warn', 'error'] as const).map((x) => vi.spyOn(console, x));
    const r = await post(app, 'fin', m.id, 'lang-sends-0002');
    expect(r.status).toBe(201);
    expect(byPhone).not.toHaveBeenCalled();
    expect(queries.mock.calls.map(([sql]) => sql).filter((sql) => /identity\.user_account|notify\.preference|legal\.consent/.test(sql))).toEqual([]);
    const audit = (await db.query(`select * from audit.entry where action = 'institution.funder_link.sent'`)).rows;
    expect(JSON.stringify([r.body, audit, logs.flatMap((l) => l.mock.calls)])).not.toMatch(/locale|language|"he"|"en"|hebrew|english/i);
    vi.restoreAllMocks();
  });
});

describe('REQ-INS-030: a sign-up link is built on the configured member app origin (T-1803)', () => {
  const MEMBER_APP = 'https://app.example.com';
  const prod = (webOrigins?: { memberApp?: string; console?: string }) => {
    const a = createApp({ db, registry: sim.registry, market: 'US', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, identity: app.services.identity, flags: new StaticFlags(undefined, { 'wallet.funderLink': true }), appEnv: 'prod', pii: testPii, ...(webOrigins ? { webOrigins } : {}) });
    bearers.set(a, bearers.get(app)!);
    return a;
  };

  it('in production with no member app origin it answers 503 with no invite, no audit row and no message, and spends none of the day\'s sends; once it is set the same request sends once', async () => {
    const m = await enrol('Origin Roster', { email: 'origin@example.com' });
    const a0 = await audits();
    const sent0 = mails().length;
    for (const a of [prod(), prod({ console: 'https://console.example.com' }), prod(), prod()]) {
      const r = await post(a, 'fin', m.id, 'origin-sends-0001');
      expect([r.status, body(r)['code']]).toEqual([503, 'PROVIDER_UNAVAILABLE']);
      expect(JSON.stringify(r.body)).not.toMatch(/MEMBER_APP_URL|CONSOLE_WEB_ORIGIN/);
    }
    expect([await inviteRows(m.id), await audits(), mails().length]).toEqual([[], a0, sent0]);

    const set = prod({ memberApp: MEMBER_APP });
    const first = await post(set, 'fin', m.id, 'origin-sends-0001');
    expect(first.status).toBe(201);
    for (const a of [set, prod()]) expect(await post(a, 'fin', m.id, 'origin-sends-0001')).toMatchObject({ status: 201, body: first.body });
    expect(mails().slice(sent0).map((n) => n.data['inviteUrl'])).toEqual([expect.stringMatching(/^https:\/\/app\.example\.com\/link\?token=[\w-]{32}$/)]);
    expect([(await inviteRows(m.id)).length, await audits()]).toEqual([1, a0 + 1]);

    // Another institution's staff learn nothing from the refusal, and cancelling sends nothing, so it needs no origin.
    expect((await post(prod(), 'otherFin', m.id, 'origin-sends-0002')).status).toBe(404);
    const cancelled = await dispatch(prod(), { method: 'POST', url: `/v1/institutions/${inst}/members/${m.id}/funder-link/cancel`, headers: { authorization: `Bearer ${bearers.get(app)!['fin']!}` }, rawBody: '', now: NOW });
    expect(cancelled.status).toBe(200);
  });
});
