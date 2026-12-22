// TST-INS-030 staff cancel the enrolment's open institution sign-up link, then send again (T-1385, REQ-INS-030, REQ-WAL-015):
// `POST /institutions/{id}/members/{memberId}/funder-link/cancel`, behind `wallet.funderLink`; and the send's cap of 3 per enrolment per
// rolling 24 hours, every status counted. T-1370's `funder-link.test.ts` stays as it is.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey, type SigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { sha256Url } from '../crypto/hash.ts';
import { createApp, type App } from '../app.ts';
import type { Database } from '../db.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { signedUp } from '../test-accounts.ts';

const NOW = new Date('2026-12-10T09:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (ms: number): Date => new Date(NOW.getTime() + ms);
const PARENT = 'p@example.com';
/** `InstitutionFunderLink.byKey`'s select, in full: the lookup `send` makes outside the transaction (the in-lock re-check runs the same text on the transaction client). */
const PRE_LOCK_LOOKUP = 'select kind, sent_by, org_member_id, institution_id, expires_at from billing.funding_link_invite where sent_by = $1 and idempotency_key = $2';
let db: TestDatabase;
let sim: SimulatorHost;
let inst: string;
let otherInst: string;
let importId: string;
let rowNo = 0;
let seq = 0;
const clocks = [0, HOUR, 2 * HOUR, 3 * HOUR, DAY, 8 * DAY];
const apps = new Map<number, App>();
let shared: Omit<Parameters<typeof createApp>[0], 'flags' | 'clock'>;
let off: App;
const people: Record<string, string> = {};
const bearers = new Map<App, Record<string, string>>();
const appAt = (ms: number): App => apps.get(ms)!;

const call = (a: App, who: string, path: string, now: Date, key?: string) =>
  dispatch(a, { method: 'POST', url: `/v1/institutions/${inst}/members/${path}`, headers: { authorization: `Bearer ${bearers.get(a)![who]!}`, ...(key ? { 'idempotency-key': key } : {}) }, rawBody: '', now });
const send = (who: string, memberId: string, key: string, ms = 0, a?: App) => call(a ?? appAt(ms), who, `${memberId}/funder-link`, at(ms), key);
const cancel = (who: string, memberId: string, ms = 0, a?: App) => call(a ?? appAt(ms), who, `${memberId}/funder-link/cancel`, at(ms));
const body = (r: { body?: unknown }) => r.body as Record<string, unknown>;
const mails = () => sim.simulators.notify.sent.filter((n) => n.template === 'funder.link_signup');
const tokenOf = (i: number) => new URL(mails()[i]!.data['inviteUrl']!).searchParams.get('token')!;
const count = async (sql: string, args: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, args)).rows[0]!.n;
const cancels = () => count(`audit.entry where action = 'institution.funder_link.cancelled'`);
const rows = async (memberId: string) => (await db.query<Record<string, unknown>>('select * from billing.funding_link_invite where org_member_id = $1 order by created_at, id', [memberId])).rows;
const statuses = async (memberId: string) => (await rows(memberId)).map((x) => x['status']);
const verify = (partyId: string) =>
  db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, 'T1', 'US', 'simulator', 'approved', $3, $3::timestamptz + interval '1 day', $3)`, [`kyc-${partyId}`, partyId, NOW]);

async function person(who: string, o: { staff?: [string, 'finance' | 'admin' | 'staff']; verified?: boolean } = {}): Promise<void> {
  const partyId = uuidv7(NOW);
  people[who] = partyId;
  for (const a of [...apps.values(), off]) bearers.set(a, { ...bearers.get(a), [who]: (await a.services.tokens.issue({ partyId: await signedUp(a.services.identity, partyId), deviceId: 'phone', roles: ['member'] })).accessToken });
  if (o.staff) await db.query('insert into org.staff (party_id, institution_id, role) values ($1, $2, $3)', [partyId, o.staff[0], o.staff[1]]);
  if (o.verified) await verify(partyId);
}

async function enrol(name: string, o: { status?: string; email?: string | null; institution?: string } = {}): Promise<{ id: string; party: string | null; rowNo: number }> {
  const n = ++rowNo;
  const id = uuidv7(NOW);
  const status = o.status ?? 'active';
  const party = status === 'invited' ? null : uuidv7(NOW);
  const where = o.institution ?? inst;
  const imp = where === inst ? importId : uuidv7(NOW);
  if (where !== inst) await db.query(`insert into org.roster_import (id, idempotency_key, institution_id, status, row_count, error_count, mapping, created_by, committed_at) values ($1, $2, $3, 'committed', 0, 0, '{}', $4, $5)`, [imp, `import-key-${++seq}-xx`, where, uuidv7(NOW), NOW]);
  await db.query(`insert into org.roster_row (import_id, row_number, member_name, funder_email) values ($1, $2, $3, $4)`, [imp, n, name, o.email === undefined ? PARENT : o.email]);
  await db.query(`insert into org.member (id, institution_id, import_id, row_number, member_name, member_party_id, status) values ($1, $2, $3, $4, $5, $6, $7)`, [id, where, imp, n, name, party, status]);
  return { id, party, rowNo: n };
}

beforeAll(async () => {
  db = await createTestDatabase();
  sim = new SimulatorHost();
  const base = { db, fundingInviteRatePerMinute: 100, registry: sim.registry, market: 'US' as const, signingKey: (await generateSigningKey()) as SigningKey, issuer: 'https://api.zuz.example' };
  shared = base;
  const flags = () => new StaticFlags(undefined, { 'wallet.funderLink': true });
  for (const ms of clocks) apps.set(ms, createApp({ ...base, clock: () => at(ms), flags: flags() }));
  off = createApp({ ...base, clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.funderLink': false }) });
  await appAt(0).services.plans.ensurePlan('club', 'Zuz');
  await appAt(0).services.plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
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
}, 60_000);
afterAll(async () => db.close());

describe('staff cancel the open sign-up link, then send again (TST-INS-030, T-1385)', () => {
  it('the email fails: the row stays open and a same-key retry replays sent with no email; cancel, then a new key sends to the NEW row\'s token; the old token reads expired and cannot be accepted', async () => {
    const dana = await enrol('Dana Roster');
    const a0 = await cancels();
    // The first send's email fails after commit (the token it carried is captured).
    let lost = '';
    const spy = vi.spyOn(sim.simulators.notify, 'send').mockImplementationOnce(async (n) => {
      lost = new URL(n.data['inviteUrl']!).searchParams.get('token')!;
      throw new Error('simulated notify outage');
    });
    const first = await send('fin', dana.id, 'fin-sends-dana-01');
    spy.mockRestore();
    expect(first.status).toBe(500);
    expect(await statuses(dana.id)).toEqual(['open']);
    const firstRow = (await rows(dana.id))[0]!;
    const oldExpires = new Date(firstRow['expires_at'] as string).toISOString();
    expect(firstRow['token_hash']).toBe(sha256Url(lost));
    const retry = await send('fin', dana.id, 'fin-sends-dana-01');
    expect([retry.status, retry.body]).toEqual([201, { status: 'sent', expiresAt: oldExpires }]);
    expect(mails()).toHaveLength(0);

    const c = await cancel('fin', dana.id);
    expect([c.status, c.body]).toEqual([200, { status: 'cancelled' }]);
    const cancelled = (await rows(dana.id))[0]!;
    expect(cancelled['status']).toBe('cancelled');
    expect(new Date(cancelled['decided_at'] as string).toISOString()).toBe(NOW.toISOString());
    expect(await cancels()).toBe(a0 + 1);
    const entry = (await db.query<{ actor_id: string; actor_role: string; subject: string; payload: unknown }>(`select actor_id, actor_role, subject, payload from audit.entry where action = 'institution.funder_link.cancelled' order by seq desc limit 1`)).rows[0]!;
    expect(entry).toMatchObject({ actor_id: people['fin'], actor_role: 'org_finance', subject: `institution:${inst}`, payload: { enrolmentId: dana.id } });
    expect(JSON.stringify(entry)).not.toMatch(/p@example|token/);
    expect(mails()).toHaveLength(0);

    const fresh = await send('fin', dana.id, 'fin-sends-dana-02', HOUR); // an hour on: uuidv7 ids minted in one millisecond tie
    expect(fresh.status).toBe(201);
    expect(mails()).toHaveLength(1);
    expect(mails()[0]).toMatchObject({ to: PARENT, template: 'funder.link_signup' });
    const all = await rows(dana.id);
    expect(all.map((x) => x['status'])).toEqual(['cancelled', 'open']);
    expect(all[1]!['token_hash']).toBe(sha256Url(tokenOf(0)));
    expect(all[1]!['id']).not.toBe(all[0]!['id']);
    expect(JSON.stringify(all)).not.toMatch(/p@example|example\.com/);

    // The old token reads expired and its accept is refused with no funding link.
    const preview = await dispatch(appAt(0), { method: 'GET', url: `/v1/funding-link-invites/${lost}`, headers: { authorization: `Bearer ${bearers.get(appAt(0))!['parent']!}` }, rawBody: '', now: NOW });
    expect([preview.status, body(preview)['status']]).toEqual([200, 'expired']);
    const accept = await dispatch(appAt(0), { method: 'POST', url: `/v1/funding-link-invites/${lost}/accept`, headers: { authorization: `Bearer ${bearers.get(appAt(0))!['parent']!}`, 'idempotency-key': 'parent-accepts-old' }, rawBody: '', now: NOW });
    expect(accept.status).toBe(409);
    expect(await count('billing.funding_link where member_party_id = $1', [dana.party])).toBe(0);

    // The old key still replays that send's stored body (the old expiresAt) and sends nothing.
    const replay = await send('fin', dana.id, 'fin-sends-dana-01');
    expect([replay.status, replay.body]).toEqual([201, { status: 'sent', expiresAt: oldExpires }]);
    expect(mails()).toHaveLength(1);
  });

  it('the roster email is corrected between cancel and send: the fresh email goes to the new address and the new row hashes it; no row holds an address', async () => {
    const eve = await enrol('Eve Roster');
    const sent0 = mails().length;
    expect((await send('fin', eve.id, 'eve-sends-000001')).status).toBe(201);
    expect((await cancel('fin', eve.id)).status).toBe(200);
    await db.query('update org.roster_row set funder_email = $3 where import_id = $1 and row_number = $2', [importId, eve.rowNo, 'Q@Example.com']);
    expect((await send('fin', eve.id, 'eve-sends-000002', HOUR)).status).toBe(201);
    expect(mails().slice(sent0).map((m) => m.to)).toEqual([PARENT, 'q@example.com']);
    const r = await rows(eve.id);
    expect(r.map((x) => x['recipient_hash'])).toEqual([sha256Url(PARENT), sha256Url('q@example.com')]);
    expect(JSON.stringify(r)).not.toMatch(/@|example\.com/);
  });

  it('an admin cancels a link finance sent; a second cancel, a cancel with nothing sent, after an accept and after expiry are 409 no_open_link alike, changing nothing', async () => {
    const m = await enrol('Gil Roster');
    expect((await send('fin', m.id, 'gil-sends-000001')).status).toBe(201);
    const a0 = await cancels();
    expect((await cancel('admin', m.id)).status).toBe(200);
    expect(await cancels()).toBe(a0 + 1);
    const again = await cancel('admin', m.id);
    expect([again.status, body(again)['code'], body(again)['reason']]).toEqual([409, 'IDEMPOTENCY_CONFLICT', 'no_open_link']);
    const never = await enrol('Hana Roster');
    const nothing = await cancel('fin', never.id);
    expect([nothing.status, body(nothing)['code'], body(nothing)['reason']]).toEqual([409, 'IDEMPOTENCY_CONFLICT', 'no_open_link']);

    // After an accept.
    const accepted = await enrol('Ira Roster');
    expect((await send('fin', accepted.id, 'ira-sends-000001')).status).toBe(201);
    const token = tokenOf(mails().length - 1);
    const acc = await dispatch(appAt(0), { method: 'POST', url: `/v1/funding-link-invites/${token}/accept`, headers: { authorization: `Bearer ${bearers.get(appAt(0))!['parent']!}`, 'idempotency-key': 'parent-accepts-ira' }, rawBody: '', now: NOW });
    expect(acc.status).toBe(200);
    const afterAccept = await cancel('fin', accepted.id);
    expect([afterAccept.status, body(afterAccept)['reason']]).toEqual([409, 'no_open_link']);
    expect(await statuses(accepted.id)).toEqual(['accepted']);

    // Eight days after a send: the row reads expired.
    const old = await enrol('Jon Roster');
    expect((await send('fin', old.id, 'jon-sends-000001')).status).toBe(201);
    const late = await cancel('fin', old.id, 8 * DAY);
    expect([late.status, body(late)['reason']]).toEqual([409, 'no_open_link']);
    expect(await statuses(old.id)).toEqual(['expired']);
    expect(await cancels()).toBe(a0 + 1);
  });

  it('a staff-role user, another institution\'s finance, a member token, an unknown memberId, another roster\'s member and a removed enrolment: 404 alike, the open link stays open', async () => {
    const m = await enrol('Kay Roster');
    expect((await send('fin', m.id, 'kay-sends-000001')).status).toBe(201);
    const removed = await enrol('Lia Roster', { status: 'removed' });
    const foreign = await enrol('Foreign Student', { institution: otherInst });
    const a0 = await cancels();
    const results = [
      await cancel('plain', m.id),
      await cancel('otherFin', m.id),
      await cancel('member', m.id),
      await cancel('fin', uuidv7(NOW)),
      await cancel('fin', 'not-a-uuid'),
      await cancel('fin', foreign.id),
      await cancel('fin', removed.id),
    ];
    for (const r of results) expect([r.status, body(r)['code']]).toEqual([404, 'NOT_FOUND']);
    expect(await statuses(m.id)).toEqual(['open']);
    expect(await cancels()).toBe(a0);
  });

  it('the cap: three sends within 24 hours, cancelled included, then a fourth is 429 enrolment_daily_cap with the oldest send\'s retryAfterSeconds; a replay of the third key answers its body', async () => {
    const dana = await enrol('Dana Cap');
    const sent0 = mails().length;
    expect((await send('fin', dana.id, 'cap-dana-send-01', 0)).status).toBe(201);
    expect((await cancel('fin', dana.id, 0)).status).toBe(200);
    expect((await send('fin', dana.id, 'cap-dana-send-02', HOUR)).status).toBe(201);
    expect((await cancel('fin', dana.id, HOUR)).status).toBe(200);
    const third = await send('fin', dana.id, 'cap-dana-send-03', 2 * HOUR);
    expect(third.status).toBe(201);
    expect((await cancel('fin', dana.id, 2 * HOUR)).status).toBe(200);
    expect(mails()).toHaveLength(sent0 + 3);
    const a0 = await count('audit.entry where action = $1', ['institution.funder_link.sent']);

    const fourth = await send('fin', dana.id, 'cap-dana-send-04', 3 * HOUR);
    expect([fourth.status, body(fourth)['code'], body(fourth)['reason']]).toEqual([429, 'RATE_LIMITED', 'enrolment_daily_cap']);
    expect(body(fourth)['retryAfterSeconds']).toBe((DAY - 3 * HOUR) / 1000);
    expect(mails()).toHaveLength(sent0 + 3);
    expect(await rows(dana.id)).toHaveLength(3);
    expect(await count('audit.entry where action = $1', ['institution.funder_link.sent'])).toBe(a0);
    // A replay of an earlier key is answered before the cap.
    const replay = await send('fin', dana.id, 'cap-dana-send-03', 3 * HOUR);
    expect([replay.status, replay.body]).toEqual([201, third.body]);
    expect(mails()).toHaveLength(sent0 + 3);

    // The first send ages out exactly 24 hours on: the bearer of the earlier clock is gone, so the later app has its own.
    const ok = await send('fin', dana.id, 'cap-dana-send-05', DAY);
    expect(ok.status).toBe(201);
    expect(mails()).toHaveLength(sent0 + 4);
    expect(await statuses(dana.id)).toEqual(['cancelled', 'cancelled', 'cancelled', 'open']);
  });

  it('a replay of the third key at the cap is answered by the re-check under the enrolment lock, before the cap: 201 with the third send\'s body, not 429', async () => {
    const dana = await enrol('Dana Lock');
    const sent0 = mails().length;
    expect((await send('fin', dana.id, 'lock-dana-send-01', 0)).status).toBe(201);
    expect((await cancel('fin', dana.id, 0)).status).toBe(200);
    expect((await send('fin', dana.id, 'lock-dana-send-02', HOUR)).status).toBe(201);
    expect((await cancel('fin', dana.id, HOUR)).status).toBe(200);
    const third = await send('fin', dana.id, 'lock-dana-send-03', 2 * HOUR);
    expect(third.status).toBe(201);
    expect(mails()).toHaveLength(sent0 + 3);
    const sends0 = await count('audit.entry where action = $1', ['institution.funder_link.sent']);
    // A second app on the same database and key whose pre-lock key lookup (the whole text of the select made outside the transaction) answers no
    // row, as if the first send had not committed yet. Only `Database.query` is intercepted: the re-check under the lock runs the same text on the
    // transaction client, so it is not counted. The counter proves the match: a changed SQL text fails the test instead of letting the pre-lock lookup answer.
    let hidden = 0;
    const hiding: Database = {
      query: async <R,>(text: string, params?: readonly unknown[]) => {
        if (text !== PRE_LOCK_LOOKUP) return db.query<R>(text, params);
        hidden += 1;
        return { rows: [] as R[], rowCount: 0 };
      },
      transaction: (fn) => db.transaction(fn),
    };
    const at3 = createApp({ ...shared, db: hiding, clock: () => at(3 * HOUR), flags: new StaticFlags(undefined, { 'wallet.funderLink': true }) });
    const bearer = (await at3.services.tokens.issue({ partyId: await signedUp(at3.services.identity, people['fin']!), deviceId: 'phone', roles: ['member'] })).accessToken;
    const replay = await dispatch(at3, { method: 'POST', url: `/v1/institutions/${inst}/members/${dana.id}/funder-link`, headers: { authorization: `Bearer ${bearer}`, 'idempotency-key': 'lock-dana-send-03' }, rawBody: '', now: at(3 * HOUR) });
    expect(hidden).toBe(1);
    expect([replay.status, replay.body]).toEqual([201, third.body]);
    expect(mails()).toHaveLength(sent0 + 3);
    expect(await rows(dana.id)).toHaveLength(3);
    expect(await count('audit.entry where action = $1', ['institution.funder_link.sent'])).toBe(sends0);
  });

  it('the cap is judged before link_open: a third open link and a fourth send is 429, not 409', async () => {
    const eli = await enrol('Eli Cap');
    for (const [i, key] of ['cap-eli-send-01', 'cap-eli-send-02'].entries()) {
      expect((await send('fin', eli.id, key, i * HOUR)).status).toBe(201);
      expect((await cancel('fin', eli.id, i * HOUR)).status).toBe(200);
    }
    expect((await send('fin', eli.id, 'cap-eli-send-03', 2 * HOUR)).status).toBe(201);
    const sent0 = mails().length;
    const fourth = await send('fin', eli.id, 'cap-eli-send-04', 3 * HOUR);
    expect([fourth.status, body(fourth)['code'], body(fourth)['reason']]).toEqual([429, 'RATE_LIMITED', 'enrolment_daily_cap']);
    expect(mails()).toHaveLength(sent0);
    expect(await statuses(eli.id)).toEqual(['cancelled', 'cancelled', 'open']);
  });

  it('flag off is 404 FEATURE_OFF and changes nothing', async () => {
    const m = await enrol('Max Roster');
    expect((await send('fin', m.id, 'max-sends-000001')).status).toBe(201);
    const a0 = await cancels();
    const r = await cancel('fin', m.id, 0, off);
    expect([r.status, body(r)['code']]).toEqual([404, 'FEATURE_OFF']);
    expect(await statuses(m.id)).toEqual(['open']);
    expect(await cancels()).toBe(a0);
  });
});
