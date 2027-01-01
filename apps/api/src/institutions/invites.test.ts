// TST-INS-002: each family on a roster receives an invite, and the console shows the funnel
// invited → verified → active. Given 120 invited, the counts add up to 120.
// Activation rows (T-0626): the student accepts from the link signed in; a T1 member is active at once, one
// without KYC is verified until the approval lands; an expired, used or unknown link answers 404.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { NotifySimulator, fixedClock, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { dispatch } from '../server.ts';
import type { Database } from '../db.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { InviteService, inviteEndOf, linkInvite } from './invites.ts';
import { RosterService } from './roster.ts';
import { signedUp, testPii } from '../test-accounts.ts';
import { webLinks } from '../web-links.ts';

let db: TestDatabase;
let roster: RosterService;
let invites: InviteService;
let notify: NotifySimulator;
let institutionId: string;
const approved = new Set<string>();
/** The token an invite link carries, as the member app reads it. */
const tokenOf = (link: string | undefined): string => new URL(link ?? '').searchParams.get('token') ?? '';
const now = new Date('2026-11-01T10:00:00Z');
const mapping = { memberName: 'Student', memberPhone: 'Student mobile', funderEmail: 'Parent email', funderPhone: 'Parent mobile' };

function csv(rows: number): string {
  const lines = ['Student,Student mobile,Parent email,Parent mobile'];
  for (let i = 1; i <= rows; i++) lines.push(`Student ${i},+9725${String(i).padStart(8, '0')},parent${i}@example.com,${i % 10 === 0 ? '' : `+1555${String(i).padStart(7, '0')}`}`);
  return lines.join('\n');
}

beforeAll(async () => {
  db = await createTestDatabase();
  roster = new RosterService(db);
  notify = new NotifySimulator();
  // The service-level rows decide identity by a set; the HTTP rows below go through KYC itself.
  invites = new InviteService(db, notify, { isApproved: async (partyId) => approved.has(partyId) }, webLinks({ production: false }));
  institutionId = uuidv7();
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
}, 60_000);
afterAll(async () => db.close());

describe('InviteService (REQ-INS-002)', () => {
  it('fans out one invite per family after a committed import, idempotently, and the funnel sums to the roster size', async () => {
    const imp = await roster.import({ idempotencyKey: 'imp-1', institutionId, csv: csv(120), mapping, commit: true, createdBy: uuidv7() }, now);
    const a = await invites.fanOut(imp.importId, now);
    const b = await invites.fanOut(imp.importId, now);
    expect(a.sent).toBe(120);
    expect(b.sent).toBe(0);
    expect(notify.sent.filter((n) => n.template === 'institution.invite').length).toBe(120);
    const funnel = await invites.funnel(institutionId);
    expect(funnel).toEqual({ invited: 120, verified: 0, active: 0, declined: 0, total: 120 });
    expect(funnel.invited + funnel.verified + funnel.active + funnel.declined).toBe(120);
  });

  it('invites go by email to the funder and carry an opaque token; the address never lands in the row', async () => {
    const [first] = notify.sent;
    expect(first).toMatchObject({ channel: 'email', to: 'parent1@example.com', category: 'service', data: expect.objectContaining({ inviteUrl: expect.stringMatching(/^https:\/\/app\.zuz\.example\/invite\?token=[A-Za-z0-9_-]{20,}$/) }) });
    const row = await db.query<{ recipient_hash: string; token_hash: string }>('select recipient_hash, token_hash from org.invite limit 1');
    expect(row.rows[0]!.recipient_hash).not.toContain('@');
    expect(JSON.stringify(row.rows)).not.toContain('parent1');
  });

  it('accepting an invite moves the family to verified, the identity approval to active, and the funnel stays a partition', async () => {
    const url = tokenOf(notify.sent[0]!.data['inviteUrl']);
    const party = uuidv7();
    const accepted = await invites.accept(url, { memberPartyId: party }, now);
    expect(accepted.status).toBe('verified');
    expect(await invites.accept(url, { memberPartyId: party }, now)).toEqual(accepted);
    await expect(invites.accept(url, { memberPartyId: uuidv7() }, now)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    approved.add(party);
    expect(await invites.onIdentityApproved(party, now)).toBe(1);
    expect(await invites.onIdentityApproved(party, now)).toBe(0);
    const funnel = await invites.funnel(institutionId);
    expect(funnel).toEqual({ invited: 119, verified: 0, active: 1, declined: 0, total: 120 });
  });

  it('expired or unknown tokens are refused and a reminder re-sends to still-invited families only', async () => {
    await expect(invites.accept('nope', { memberPartyId: uuidv7() }, now)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const url = tokenOf(notify.sent[1]!.data['inviteUrl']);
    await expect(invites.accept(url, { memberPartyId: uuidv7() }, new Date(now.getTime() + 31 * 86_400_000))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const before = notify.sent.length;
    const r = await invites.remind(institutionId, new Date(now.getTime() + 3 * 86_400_000));
    expect(r.sent).toBe(119);
    expect(notify.sent.length - before).toBe(119);
    expect(notify.sent.slice(before).every((n) => n.template === 'institution.invite_reminder')).toBe(true);
  });
});

describe('REQ-NOT-002: member.onboarded is written with the roster row that becomes active (T-1818)', () => {
  let links = 0;
  /** A school with one invited member: its id, the roster row and the link's token. */
  async function invited() {
    const school = uuidv7();
    const to = `t1818-${(links += 1)}@example.test`;
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Events', 'IL')`, [school]);
    const { importId } = await roster.import({ idempotencyKey: `t1818-roster-${links}`, institutionId: school, csv: `Student,Parent email\nNoa Example,${to}`, mapping: { memberName: 'Student', funderEmail: 'Parent email' }, commit: true, createdBy: uuidv7() }, now);
    await invites.fanOut(importId, now);
    const memberId = (await db.query<{ id: string }>('select id from org.member where import_id = $1', [importId])).rows[0]!.id;
    return { school, memberId, token: tokenOf(notify.sent.find((n) => n.to === to)!.data['inviteUrl']) };
  }
  const events = async (memberId: string) => (await db.query(`select aggregate_id, payload from ops.outbox where type = 'member.onboarded' and (aggregate_id = $1 or payload->>'memberId' = $1::text)`, [memberId])).rows;
  const event = (m: { school: string; memberId: string }) => ({ aggregate_id: m.memberId, payload: { institutionId: m.school, memberId: m.memberId, status: 'active' } });
  const statusOf = async (memberId: string) => (await db.query<{ status: string }>('select status from org.member where id = $1', [memberId])).rows[0]!.status;
  /** The same database, failing just after the event is written. */
  const failing: Database = {
    query: (sql, args) => db.query(sql, args),
    transaction: (fn) =>
      db.transaction((tx) =>
        fn({
          query: async (sql, args) => {
            const r = await tx.query(sql, args);
            if (sql.includes('ops.outbox')) throw new Error('connection lost');
            return r as never;
          },
        }),
      ),
  };
  const failingInvites = () => new InviteService(failing, notify, { isApproved: async (partyId) => approved.has(partyId) }, webLinks({ production: false }));

  it('a member whose identity already passed: one event at the accept, none when they accept again', async () => {
    const m = await invited();
    const party = uuidv7();
    approved.add(party);
    expect(await invites.accept(m.token, { memberPartyId: party }, now)).toEqual({ memberId: m.memberId, status: 'active' });
    expect(await events(m.memberId)).toEqual([event(m)]);
    await invites.accept(m.token, { memberPartyId: party }, now);
    await invites.onIdentityApproved(party, now);
    expect(await events(m.memberId)).toEqual([event(m)]);
  });

  it('a member who waits for the approval: none while verified, one when it lands, none when it is told again', async () => {
    const m = await invited();
    const party = uuidv7();
    await invites.accept(m.token, { memberPartyId: party }, now);
    expect(await events(m.memberId)).toEqual([]);
    expect(await invites.onIdentityApproved(party, now)).toBe(1);
    expect(await events(m.memberId)).toEqual([event(m)]);
    expect(await invites.onIdentityApproved(party, now)).toBe(0);
    approved.add(party);
    await invites.accept(m.token, { memberPartyId: party }, now);
    expect(await events(m.memberId)).toEqual([event(m)]);
  });

  it('two roster rows of one member at two institutions give two events, each with its own institution', async () => {
    const [a, b] = [await invited(), await invited()];
    const party = uuidv7();
    for (const m of [a, b]) await invites.accept(m.token, { memberPartyId: party }, now);
    expect(await invites.onIdentityApproved(party, now)).toBe(2);
    expect(await events(a.memberId)).toEqual([event(a)]);
    expect(await events(b.memberId)).toEqual([event(b)]);
  });

  it('a transaction that fails after the event leaves the row verified and no event, on both paths; the next try writes both', async () => {
    const [atAccept, atApproval] = [await invited(), await invited()];
    const [one, two] = [uuidv7(), uuidv7()];
    approved.add(one);
    await expect(failingInvites().accept(atAccept.token, { memberPartyId: one }, now)).rejects.toThrow('connection lost');
    await invites.accept(atApproval.token, { memberPartyId: two }, now);
    await expect(failingInvites().onIdentityApproved(two, now)).rejects.toThrow('connection lost');
    for (const m of [atAccept, atApproval]) {
      expect(await statusOf(m.memberId)).toBe('verified');
      expect(await events(m.memberId)).toEqual([]);
    }
    await invites.accept(atAccept.token, { memberPartyId: one }, now);
    await invites.onIdentityApproved(two, now);
    for (const m of [atAccept, atApproval]) expect(await events(m.memberId)).toEqual([event(m)]);
  });
});

describe('the invite link over HTTP (T-0626)', () => {
  let app: App;
  let clock: AdvanceableClock;
  let yeshiva: string;
  let sim: SimulatorHost;
  const tokens: string[] = [];

  const call = (method: 'GET' | 'POST', url: string, bearer?: string, key?: string) =>
    dispatch(app, { method, url: `/v1${url}`, headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(key ? { 'idempotency-key': key } : {}) }, rawBody: '', now: clock.now() });
  const member = async (): Promise<{ partyId: string; token: string }> => {
    const partyId = uuidv7();
    return { partyId, token: (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, partyId), deviceId: 'phone', roles: ['member'] })).accessToken };
  };
  const passKyc = async (partyId: string): Promise<void> => {
    const session = await app.services.kyc.start(partyId, 'T1', `kyc-${partyId}`, clock.now());
    const hook = await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-kyc-${partyId}`, sessionId: session.sessionId, status: 'approved' }), now: clock.now() });
    expect(hook.status).toBeLessThan(300);
  };
  const statusOf = async (memberId: string) => (await db.query<{ status: string }>('select status from org.member where id = $1', [memberId])).rows[0]!.status;

  beforeAll(async () => {
    clock = fixedClock('2026-11-02T09:00:00Z') as AdvanceableClock;
    sim = new SimulatorHost();
    app = createApp({ db, registry: sim.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => clock.now() });
    yeshiva = uuidv7();
    const finance = uuidv7();
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat HTTP', 'IL')`, [yeshiva]);
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [finance, yeshiva]);
    const staff = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, finance, ['org_finance']), deviceId: 'web', roles: ['org_finance'] })).accessToken;
    const body = JSON.stringify({ csv: ['Student,Parent email,Programme', 'Avi Example,a@example.test,Shiur Alef', 'Eli Example,e@example.test,Shiur Bet', 'Gil Example,g@example.test,'].join('\n'), mapping: { memberName: 'Student', funderEmail: 'Parent email', programme: 'Programme' }, commit: true });
    const imported = await dispatch(app, { method: 'POST', url: `/v1/institutions/${yeshiva}/rosters`, headers: { 'content-type': 'application/json', authorization: `Bearer ${staff}`, 'idempotency-key': 'http-roster-1' }, rawBody: body, now: clock.now() });
    expect(imported.body).toMatchObject({ status: 'committed', rowCount: 3 });
    // The committed import fanned out (T-0626): one invite per row, carrying the link.
    for (const to of ['a@example.test', 'e@example.test', 'g@example.test']) tokens.push(tokenOf(sim.simulators.notify.sent.find((n) => n.to === to)!.data['inviteUrl']));
  }, 60_000);

  it('previews the invite without a sign-in: institution, roster name, programme, open', async () => {
    const r = await call('GET', `/invites/${tokens[0]}`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ institutionName: 'Yeshivat HTTP', memberName: 'Avi Example', programme: 'Shiur Alef', status: 'open' });
    expect((await call('GET', `/invites/${tokens[2]}`)).body).not.toHaveProperty('programme');
  });

  it('a T1 member who accepts is active at once, and a retry by them answers the same', async () => {
    const avi = await member();
    await passKyc(avi.partyId);
    const r = await call('POST', `/invites/${tokens[0]}/accept`, avi.token, 'accept-avi-1');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'active' });
    expect(await statusOf((r.body as { memberId: string }).memberId)).toBe('active');
    expect((await call('POST', `/invites/${tokens[0]}/accept`, avi.token, 'accept-avi-2')).body).toEqual(r.body);
    expect((await call('GET', `/invites/${tokens[0]}`)).body).toMatchObject({ status: 'accepted' });
    // One roster row per member per institution.
    expect((await call('POST', `/invites/${tokens[2]}/accept`, avi.token, 'accept-avi-3')).body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('a member without KYC is verified until their T1 approval lands, then active', async () => {
    const eli = await member();
    const r = await call('POST', `/invites/${tokens[1]}/accept`, eli.token, 'accept-eli-1');
    expect(r.body).toMatchObject({ status: 'verified' });
    const memberId = (r.body as { memberId: string }).memberId;
    expect(await statusOf(memberId)).toBe('verified');
    await passKyc(eli.partyId);
    expect(await statusOf(memberId)).toBe('active');
  });

  it('an expired, used or unknown token answers 404; accept needs a member and an idempotency key', async () => {
    const someone = await member();
    expect((await call('POST', `/invites/${tokens[0]}/accept`, someone.token, 'accept-used-1')).status).toBe(404);
    expect((await call('GET', '/invites/AAAAAAAAAAAAAAAAAAAAAAAA')).status).toBe(404);
    expect((await call('POST', '/invites/AAAAAAAAAAAAAAAAAAAAAAAA/accept', someone.token, 'accept-unknown-1')).status).toBe(404);
    expect((await call('POST', `/invites/${tokens[2]}/accept`)).status).toBe(401);
    expect((await call('POST', `/invites/${tokens[2]}/accept`, someone.token)).status).toBe(422);
    clock.advance(31 * 86_400_000);
    expect((await call('GET', `/invites/${tokens[2]}`)).body).toMatchObject({ status: 'expired' });
    // The bearer outlived its 15 minutes with the clock; a fresh one sees the same expired link.
    const later = await member();
    expect((await call('POST', `/invites/${tokens[2]}/accept`, later.token, 'accept-late-1')).status).toBe(404);
  });

  it('the funnel counts still add up', async () => {
    expect(await app.services.invites.funnel(yeshiva)).toEqual({ invited: 1, verified: 0, active: 2, declined: 0, total: 3 });
  });
});

describe('REQ-NOT-001: the language of a roster invite follows the address it goes to (T-1847)', () => {
  const outbox = new NotifySimulator();
  const queries: string[] = [];
  let school: string;
  let importId: string;
  let service: InviteService;
  const isApproved = vi.fn(async () => false);
  const sentTo = (to: string) => outbox.sent.filter((n) => n.to === to);

  beforeAll(async () => {
    school = uuidv7();
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Language', 'IL')`, [school]);
    const rows = ['Student,Student mobile,Parent email,Parent mobile', 'A,,a@lang.test,+972501110001', 'B,,b@lang.test,+972501110002', 'C,,c@lang.test,+15555550177'];
    importId = (await roster.import({ idempotencyKey: 'imp-lang', institutionId: school, csv: rows.join('\n'), mapping, commit: true, createdBy: uuidv7() }, now)).importId;
    // Rows 2 and 3 have a phone only, so their invite goes by SMS; row 1 keeps both and goes by email.
    await db.query('update org.roster_row set funder_email = null where import_id = $1 and row_number > 1', [importId]);
    service = new InviteService({ query: (sql, args) => (queries.push(sql), db.query(sql, args)), transaction: (fn) => db.transaction(fn) }, outbox, { isApproved }, webLinks({ production: false }));
    await service.fanOut(importId, now);
  });

  it('a +972 phone gets Hebrew', () => {
    expect(sentTo('+972501110002').map((n) => [n.channel, n.locale])).toEqual([['sms', 'he']]);
  });

  it('a +1 phone and an email get English', () => {
    expect(sentTo('+15555550177').map((n) => [n.channel, n.locale])).toEqual([['sms', 'en']]);
    // The email is the chosen address, though the row also has a +972 phone.
    expect(sentTo('a@lang.test').map((n) => [n.channel, n.locale])).toEqual([['email', 'en']]);
  });

  it('an invite and its reminder have the same language', async () => {
    await service.remind(school, new Date(now.getTime() + 86_400_000));
    for (const [to, locale] of [['+972501110002', 'he'], ['+15555550177', 'en'], ['a@lang.test', 'en']] as const) {
      expect(sentTo(to).map((n) => [n.template, n.locale]), to).toEqual([['institution.invite', locale], ['institution.invite_reminder', locale]]);
    }
  });

  it('the send makes no lookup of an account by contact', () => {
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.filter((sql) => /identity\.|notify\.preference|legal\.consent/.test(sql))).toEqual([]);
    expect(isApproved).not.toHaveBeenCalled();
  });
});

describe('REQ-INS-002: a roster invite is built on the configured member app origin (T-1803)', () => {
  const MEMBER_APP = 'https://app.example.com';
  const sim = new SimulatorHost();
  const at = new Date('2026-11-05T09:00:00Z');
  let school: string;
  let bearer: string;
  let unset: App[];
  let set: App;
  const file = (n: number, email = (i: number) => `origin${i}@roster.test`) => ['Student,Parent email', ...Array.from({ length: n }, (_, i) => `Origin ${i + 1},${email(i + 1)}`)].join('\n');
  const load = (a: App, key: string, csvText: string, commit = true, when = at) =>
    dispatch(a, { method: 'POST', url: `/v1/institutions/${school}/rosters`, headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}`, 'idempotency-key': key }, rawBody: JSON.stringify({ csv: csvText, mapping: { memberName: 'Student', funderEmail: 'Parent email' }, commit }), now: when });
  const written = async () =>
    (await db.query<{ imports: number; rows: number; members: number; invites: number; audits: number }>(
      `select (select count(*)::int from org.roster_import where institution_id = $1) as imports, (select count(*)::int from org.roster_row r join org.roster_import i on i.id = r.import_id where i.institution_id = $1) as rows,
              (select count(*)::int from org.member where institution_id = $1) as members, (select count(*)::int from org.invite i join org.member m on m.id = i.member_id where m.institution_id = $1) as invites, (select count(*)::int from audit.entry) as audits`,
      [school],
    )).rows[0]!;
  const statuses = async () => (await db.query<{ status: string }>('select i.status from org.invite i join org.member m on m.id = i.member_id where m.institution_id = $1 order by i.sent_at, i.status', [school])).rows.map((r) => r.status);
  const mails = () => sim.simulators.notify.sent;

  beforeAll(async () => {
    const signingKey = await generateSigningKey();
    const base = { db, registry: sim.registry, market: 'IL' as const, signingKey, issuer: 'https://api.zuz.example', clock: () => at, appEnv: 'prod' as const, pii: testPii };
    set = createApp({ ...base, webOrigins: { memberApp: `${MEMBER_APP}/` } });
    const shared = { ...base, identity: set.services.identity };
    // The console's origin does not stand in for the member app's.
    unset = [createApp(shared), createApp({ ...shared, webOrigins: { console: 'https://console.example.com' } }), createApp({ ...shared, webOrigins: { memberApp: `${MEMBER_APP}/path` } })];
    school = uuidv7();
    const staff = uuidv7();
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Origin', 'IL')`, [school]);
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [staff, school]);
    bearer = (await set.services.tokens.issue({ partyId: await signedUp(set.services.identity, staff, ['org_admin']), deviceId: 'web', roles: ['org_admin'] })).accessToken;
  });

  it('in production with no member app origin a committing import answers 503 and leaves no import, member, invite, audit row or message', async () => {
    const before = await written();
    for (const a of unset) {
      const r = await load(a, 'origin-roster-1', file(2));
      expect([r.status, (r.body as { code: string }).code]).toEqual([503, 'PROVIDER_UNAVAILABLE']);
      expect(JSON.stringify(r.body)).not.toMatch(/MEMBER_APP_URL|CONSOLE_WEB_ORIGIN|example\.com/);
    }
    expect(await written()).toEqual(before);
    expect(before).toMatchObject({ imports: 0, rows: 0, members: 0, invites: 0 });
    expect(mails()).toEqual([]);
  });

  it('a check of the file, and a file with a bad row, send nothing and answer as before', async () => {
    expect((await load(unset[0]!, 'origin-roster-check', file(2), false)).body).toMatchObject({ status: 'validated', rowCount: 2 });
    expect((await load(unset[0]!, 'origin-roster-bad', file(2, () => 'nobody'))).body).toMatchObject({ status: 'rejected' });
    expect(mails()).toEqual([]);
  });

  it('once it is set the same request imports and sends each invite once, and a replay needs no origin', async () => {
    for (const a of [set, set, unset[0]!]) expect(await load(a, 'origin-roster-1', file(2))).toMatchObject({ status: 200, body: { status: 'committed', rowCount: 2 } });
    expect(mails().map((n) => n.to)).toEqual(['origin1@roster.test', 'origin2@roster.test']);
    for (const n of mails()) expect(n.data['inviteUrl']).toMatch(/^https:\/\/app\.example\.com\/invite\?token=[\w-]{32}$/);
    expect(await written()).toMatchObject({ members: 2, invites: 2 });
  });

  it('a reminder with no origin refuses before the earlier link is ended; with one it sends', async () => {
    const sent = mails().length;
    const when = new Date(at.getTime() + 86_400_000);
    await expect(unset[0]!.services.invites.remind(school, when)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await statuses()).toEqual(['sent', 'sent']);
    expect(mails()).toHaveLength(sent);
    expect(await set.services.invites.remind(school, when)).toEqual({ sent: 2 });
    expect(mails().slice(sent).map((n) => n.data['inviteUrl'])).toEqual([expect.stringMatching(/^https:\/\/app\.example\.com\/invite\?token=/), expect.stringMatching(/^https:\/\/app\.example\.com\/invite\?token=/)]);
    // With nobody left to remind there is nothing to send, so nothing to refuse.
    await db.query(`update org.member set status = 'active' where institution_id = $1`, [school]);
    expect(await unset[0]!.services.invites.remind(school, when)).toEqual({ sent: 0 });
  });

  it('a committed import whose invites were not sent yet is refused whole by the fan-out, then sent once', async () => {
    const imp = await set.services.roster.import({ idempotencyKey: 'origin-roster-2', institutionId: school, csv: file(3, (i) => `later${i}@roster.test`), mapping: { memberName: 'Student', funderEmail: 'Parent email' }, commit: true, createdBy: uuidv7() }, at);
    const before = await written();
    const sent = mails().length;
    await expect(unset[0]!.services.invites.fanOut(imp.importId, at)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await written()).toEqual(before);
    expect(mails()).toHaveLength(sent);
    expect(await set.services.invites.fanOut(imp.importId, at)).toEqual({ sent: 3, skipped: 0 });
    expect(await unset[0]!.services.invites.fanOut(imp.importId, at)).toEqual({ sent: 0, skipped: 3 });
  });
});

describe('REQ-INS-002: an invite that staff send themselves (T-2301)', () => {
  const at = new Date('2026-12-28T09:00:00Z');
  const links = webLinks({ production: false });
  async function place(): Promise<string> {
    const [school, id] = [uuidv7(at), uuidv7(at)];
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Example Seminary', 'IL')`, [school]);
    await db.query(`insert into org.member (id, institution_id, member_name) values ($1, $2, 'Noa Example')`, [id, school]);
    return id;
  }
  const rows = async (memberId: string) => (await db.query<{ channel: string; recipient_hash: string | null; status: string }>('select channel, recipient_hash, status from org.invite where member_id = $1 order by sent_at, id', [memberId])).rows;

  it('sends nothing, stores no address, and ends every earlier invite of the place, a mailed one included', async () => {
    const memberId = await place();
    await db.query(`insert into org.invite (id, idempotency_key, member_id, channel, recipient_hash, token_hash, status, sent_at, expires_at) values ($1, $2, $3, 'email', 'hash', $2, 'opened', $4, $5)`, [uuidv7(at), `t2301-${memberId}`, memberId, new Date(at.getTime() - 1000), new Date(at.getTime() + 86_400_000)]);
    const sent = notify.sent.length;
    const key = `t2301-link-${memberId}`;
    expect(await inviteEndOf(db, key)).toBeUndefined();
    const made = await db.transaction((tx) => linkInvite(tx, links, { memberId, key }, at));
    expect(made).toEqual({ url: expect.stringMatching(/^https:\/\/app\.zuz\.example\/invite\?token=[A-Za-z0-9_-]{20,}$/), expiresAt: new Date(at.getTime() + 30 * 86_400_000) });
    expect(await inviteEndOf(db, key)).toEqual(made.expiresAt);
    expect(notify.sent).toHaveLength(sent);
    expect(await rows(memberId)).toEqual([{ channel: 'email', recipient_hash: 'hash', status: 'expired' }, { channel: 'link', recipient_hash: null, status: 'sent' }]);
    expect(await invites.preview(tokenOf(made.url), at)).toEqual({ institutionName: 'Example Seminary', memberName: 'Noa Example', status: 'open' });
  });

  it('a taken place keeps its invites as they were', async () => {
    const memberId = await place();
    const first = await db.transaction((tx) => linkInvite(tx, links, { memberId, key: `t2301-a-${memberId}` }, at));
    const party = uuidv7(at);
    await invites.accept(tokenOf(first.url), { memberPartyId: party }, at);
    await expect(db.transaction((tx) => linkInvite(tx, links, { memberId, key: `t2301-b-${memberId}` }, at))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await rows(memberId)).map((r) => r.status)).toEqual(['accepted']);
  });

  it('in production with no member app origin it is refused before anything is written', async () => {
    const memberId = await place();
    await expect(db.transaction((tx) => linkInvite(tx, webLinks({ production: true }), { memberId, key: `t2301-${memberId}` }, at))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await rows(memberId)).toEqual([]);
  });

  it('the database asks an address of an email or a text, and refuses one for a link', async () => {
    const memberId = await place();
    const add = (channel: string, hash: string | null) => db.query(`insert into org.invite (id, idempotency_key, member_id, channel, recipient_hash, token_hash, sent_at, expires_at) values ($1, $2, $3, $4, $5, $2, $6, $6)`, [uuidv7(at), uuidv7(), memberId, channel, hash, at]);
    for (const [channel, hash] of [['email', null], ['sms', null], ['link', 'hash'], ['post', 'hash']] as const) await expect(add(channel, hash)).rejects.toMatchObject({ code: '23514' });
    await add('link', null);
  });
});
