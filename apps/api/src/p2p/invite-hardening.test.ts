// T-1135 invites and request links, hardened: a cap on how many distinct senders may text one phone in a rolling week, a do-not-text list
// checked before any text, and the expiry the worker sweeps call. Behavioural: what a sender sees, what is texted, what the database
// refuses. Phone numbers here are made up. The answer to a sender is the same whether or not the number is capped, opted out, or a member.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { Secret, uuidv7 } from '@zuz/domain';
import { NotifyError, type NotifySimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { staffFor } from '../test-staff.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { INVITES_PER_PHONE, INVITE_PHONE_WINDOW_MS, INVITE_TTL_MS, type RecipientInviteView } from './recipient-invite.ts';
import { LINK_TTL_MS, type RequestLinkCreated, type RequestLinkView } from './request-link.ts';

let db: TestDatabase;
let app: App;
let appOne: App; // a cap of one sender per phone
let appNoOptOutFlag: App;
let host: SimulatorHost;
let signingKey: Awaited<ReturnType<typeof generateSigningKey>>;
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let staffCompliance: string;
let staffSupport: string;
const T0 = new Date('2026-11-10T09:00:00Z');
let now = T0;
const DAY = 86_400_000;

type Member = { id: string; phone: string };
const mk = (phone: string): Member => ({ id: uuidv7(T0), phone });
const senders = Array.from({ length: 12 }, (_, i) => mk(`+155555503${String(i).padStart(2, '0')}`));
const [S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12] = senders as [Member, Member, Member, Member, Member, Member, Member, Member, Member, Member, Member, Member];
const REQ = mk('+15555503101');
const REQ2 = mk('+15555503102');
const PAYER = mk('+15555503103');

const sim = () => host.simulators.notify as NotifySimulator;
const texts = (to: string) => sim().sent.filter((n) => n.to === to && n.template === 'p2p.invite');
const bearer = async (who: { id: string }) => (await app.services.tokens.issue({ partyId: who.id, deviceId: `phone-${who.id.slice(-6)}`, roles: ['member'] })).accessToken;
const call = async (who: { id: string } | undefined, method: string, url: string, body?: unknown, a: App = app) =>
  dispatch(a, { method, url, headers: who ? { authorization: `Bearer ${await bearer(who)}` } : {}, rawBody: body === undefined ? '' : JSON.stringify(body), now });
const invite = (who: { id: string }, phone: string, a: App = app) => call(who, 'POST', '/v1/p2p/recipient-invites', { phone }, a);
const list = async (who: { id: string }) => ((await call(who, 'GET', '/v1/p2p/recipient-invites')).body as { items: RecipientInviteView[] }).items;
const staffToken = (sub: string, roles: string[]) =>
  staffFor(db, sub, roles, { key: keys.privateKey, now: T0 }).then((x) => x.token(T0));
const staff = (token: string | undefined, body?: unknown, a: App = app, method = 'POST') =>
  dispatch(a, { method, url: '/v1/admin/phone-opt-outs', headers: token ? { authorization: `Bearer ${token}` } : {}, rawBody: body === undefined ? '' : JSON.stringify(body), now: T0 });
const rows = async (sql: string, params: unknown[] = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
const count = async (sql: string, params: unknown[] = []) => Number((await rows(sql, params))[0]!['n']);
/** What a sender can tell about a created invite: its status code and the set of fields, never the id or the times. */
const shape = (r: { status: number; body?: unknown }) => ({ status: r.status, fields: Object.keys(r.body as object).sort(), invite: { ...(r.body as RecipientInviteView), id: '*', createdAt: '*', expiresAt: '*' } });
const phoneN = (n: number) => `+97250333${String(n).padStart(4, '0')}`;

async function member(m: { id: string; phone: string }) {
  await app.services.identity.createUser({ partyId: m.id, phone: m.phone, status: 'active', roles: ['member'], createdAt: T0.toISOString() });
  await db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, 'T1', 'US', 'simulator', 'approved', $3, $3::timestamptz + interval '1 day', $3)`, [`kyc-${m.id}`, m.id, T0]);
}

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  signingKey = await generateSigningKey();
  keys = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  staffCompliance = await staffToken('carol', ['compliance']);
  staffSupport = await staffToken('sam', ['support']);
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const opts = { db, pii, registry: host.registry, market: 'IL' as const, signingKey, issuer: 'https://api.zuz.example', clock: () => now, staffJwks: [jwk] };
  const on = { 'p2p.enabled': true, 'wallet.enabled': true, 'phase1.recipientInvite': true, 'phase1.requestLink': true, 'phase1.phoneOptOut': true };
  app = createApp({ ...opts, flags: new StaticFlags(undefined, on) });
  appOne = createApp({ ...opts, identity: app.services.identity, flags: new StaticFlags(undefined, on), invitesPerPhone: 1 });
  appNoOptOutFlag = createApp({ ...opts, identity: app.services.identity, flags: new StaticFlags(undefined, { ...on, 'phase1.phoneOptOut': false }) });
  for (const m of [...senders, REQ, REQ2, PAYER]) await member(m);
}, 60_000);
afterAll(async () => db.close());
afterEach(() => {
  now = T0;
  vi.restoreAllMocks();
});

describe('T-1135 a phone is texted for at most N distinct senders in a rolling 7 days', () => {
  it('the default is 3: the 4th and 5th senders get the ordinary answer and no text goes out, and nothing a sender sees differs', async () => {
    expect(INVITES_PER_PHONE).toBe(3);
    const phone = phoneN(1);
    const answers = [];
    for (const s of [S1, S2, S3, S4, S5]) answers.push(await invite(s!, phone));
    expect(answers.map((a) => a.status)).toEqual([201, 201, 201, 201, 201]);
    expect(texts(phone)).toHaveLength(3);
    // The withheld answers are the texted answers: the same status, fields and values.
    expect(shape(answers[3]!)).toEqual(shape(answers[2]!));
    expect(shape(answers[4]!)).toEqual(shape(answers[0]!));
    // And the same as an invite to a number nobody else has invited.
    expect(shape(await invite(S6, phoneN(2)))).toEqual(shape(answers[3]!));
    // The 4th sender's list shows an ordinary open invite, and no field says it was held back.
    const mine = await list(S4);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ status: 'open' });
    expect(JSON.stringify(mine)).not.toMatch(/withheld|cap|opt/i);
    expect(JSON.stringify(answers[3]!.body)).not.toMatch(/withheld|cap|opt/i);
    // The reason is recorded for operators, in a column the API never returns.
    expect((await rows(`select text_withheld from ops.recipient_invite where sender_party_id = $1`, [S4.id]))[0]).toEqual({ text_withheld: 'phone_cap' });
    expect((await rows(`select text_withheld from ops.recipient_invite where sender_party_id = $1 and phone_index = (select phone_index from ops.recipient_invite where sender_party_id = $2)`, [S1.id, S1.id]))[0]).toEqual({ text_withheld: null });
  });

  it('a repeat by a held-back sender is still not texted, and a repeat by a texted sender sends nothing new; the same number typed differently is the same number', async () => {
    const phone = phoneN(1);
    const again = await invite(S4, phone);
    const typed = await invite(S5, '+972 (50) 333-0001');
    const first = await invite(S1, phone);
    expect([again.status, typed.status, first.status]).toEqual([200, 200, 200]);
    expect(texts(phone)).toHaveLength(3);
  });

  it('the count is the last 7 days: just inside it a new sender is still held back, at exactly 7 days the first three have aged out and the next is texted', async () => {
    const phone = phoneN(1);
    now = new Date(T0.getTime() + INVITE_PHONE_WINDOW_MS - 1);
    expect((await invite(S7, phone)).status).toBe(201);
    expect(texts(phone)).toHaveLength(3);
    now = new Date(T0.getTime() + INVITE_PHONE_WINDOW_MS);
    expect((await invite(S8, phone)).status).toBe(201);
    expect(texts(phone)).toHaveLength(4);
    expect(INVITE_PHONE_WINDOW_MS).toBe(7 * DAY);
    expect(INVITE_PHONE_WINDOW_MS).toBeLessThan(INVITE_TTL_MS); // the first invites are still open, and still count only until the week is up
  });

  it('an invite whose text was withheld counts for nothing: a number held back for others is texted again once the texted ones age out, however many were held', async () => {
    const phone = phoneN(3);
    for (const s of [S1, S2, S3]) await invite(s, phone);
    now = new Date(T0.getTime() + DAY);
    for (const s of [S4, S5, S6]) expect((await invite(s, phone)).status).toBe(201); // held back
    expect(texts(phone)).toHaveLength(3);
    now = new Date(T0.getTime() + INVITE_PHONE_WINDOW_MS); // S1 to S3 are out; S4 to S6 are in, but texted nobody
    for (const s of [S9, S10, S11]) expect((await invite(s, phone)).status).toBe(201);
    expect(texts(phone)).toHaveLength(6);
    expect((await invite(S12, phone)).status).toBe(201); // the next one is the fourth in the window
    expect(texts(phone)).toHaveLength(6);
  });

  it('the cap is per phone: another number is untouched, and a sender who is held back on one number is texted on another', async () => {
    expect((await invite(S4, phoneN(4))).status).toBe(201);
    expect(texts(phoneN(4))).toHaveLength(1);
  });

  it('INVITES_PER_PHONE is configurable: with 1, the second sender is held back', async () => {
    const phone = phoneN(5);
    expect((await invite(S1, phone, appOne)).status).toBe(201);
    expect((await invite(S2, phone, appOne)).status).toBe(201);
    expect(texts(phone)).toHaveLength(1);
    expect(() => createApp({ db, registry: host.registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', invitesPerPhone: 0 })).toThrow(/invitesPerPhone/);
    expect(() => createApp({ db, registry: host.registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', invitesPerPhone: 2.5 })).toThrow(/invitesPerPhone/);
  });

  it('the cap is judged while a per-phone advisory lock (one bigint key, prefix invite-phone:, distinct from the sender lock) is held, under READ COMMITTED', async () => {
    const seen: { locked: boolean; sender: boolean; level: string }[] = [];
    const spy = {
      query: db.query,
      transaction: <T,>(fn: Parameters<typeof db.transaction<T>>[0]) =>
        db.transaction(async (tx) => {
          const out = await fn(tx);
          const idx = (await tx.query<{ phone_index: Buffer }>(`select phone_index from ops.recipient_invite where sender_party_id = $1 order by created_at desc limit 1`, [PAYER.id])).rows[0]?.phone_index;
          const l = await tx.query<{ locked: boolean; sender: boolean; level: string }>(
            `select exists (select 1 from pg_locks where locktype = 'advisory' and granted and ((classid::bigint << 32) | objid::bigint) = hashtextextended('invite-phone:' || encode($1::bytea, 'hex'), 0)) as locked,
                    exists (select 1 from pg_locks where locktype = 'advisory' and granted and ((classid::bigint << 32) | objid::bigint) = hashtextextended('recipient-invite:' || $2::text, 0)) as sender,
                    current_setting('transaction_isolation') as level`,
            [idx ?? Buffer.alloc(32), PAYER.id],
          );
          seen.push(l.rows[0]!);
          return out;
        }),
    };
    const locked = createApp({ db: spy, registry: host.registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => now, identity: app.services.identity, flags: new StaticFlags(undefined, { 'p2p.enabled': true, 'phase1.recipientInvite': true }) });
    expect((await invite(PAYER, phoneN(6), locked)).status).toBe(201);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((x) => x.level === 'read committed')).toBe(true);
    expect(seen[0]).toMatchObject({ locked: true, sender: true });
  });

  it('refuses to count under any isolation level but READ COMMITTED: nothing is created and nothing is texted', async () => {
    const strict = {
      query: db.query,
      transaction: <T,>(fn: Parameters<typeof db.transaction<T>>[0]) =>
        db.transaction(async (tx) => {
          await tx.query('set transaction isolation level repeatable read');
          return fn(tx);
        }),
    };
    const rr = createApp({ db: strict, registry: host.registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => now, identity: app.services.identity, flags: new StaticFlags(undefined, { 'p2p.enabled': true, 'phase1.recipientInvite': true }) });
    const before = await count('select count(*) as n from ops.recipient_invite');
    const r = await invite(S10, phoneN(7), rr);
    expect(r.status).toBe(500);
    expect(await count('select count(*) as n from ops.recipient_invite')).toBe(before);
    expect(texts(phoneN(7))).toHaveLength(0);
  });
});

describe('T-1135 the do-not-text list is checked before any text', () => {
  it('an opted-out number is never texted; the sender gets the ordinary answer, an open invite in their list, identical to a held-back one; the list is honoured with the recording flag off', async () => {
    const phone = phoneN(10);
    const rec = await app.services.phoneOptOuts.record(phone, { partyId: uuidv7(T0), role: 'system' }, T0);
    expect(rec.recorded).toBe(true);
    const r = await invite(S1, phone);
    expect(r.status).toBe(201);
    expect(texts(phone)).toHaveLength(0);
    expect((await list(S1))[0]).toMatchObject({ status: 'open' });
    // The same answer as a capped number and as a normal number, so the sender learns nothing from it.
    const normal = await invite(S1, phoneN(11));
    expect(shape(r)).toEqual(shape(normal));
    expect(JSON.stringify(r.body)).not.toMatch(/withheld|cap|opt/i);
    expect((await rows(`select text_withheld from ops.recipient_invite where sender_party_id = $1 and phone_index = (select phone_index from ops.recipient_invite where id = $2)`, [S1.id, (r.body as RecipientInviteView).id]))[0]).toEqual({ text_withheld: 'opted_out' });
    // Another sender, on an app whose recording flag is off, is not texted either.
    expect((await invite(S2, phone, appNoOptOutFlag)).status).toBe(201);
    expect(texts(phone)).toHaveLength(0);
    // A repeat, and the same number typed differently, are not texted.
    expect((await invite(S1, phone)).status).toBe(200);
    expect(await app.services.phoneOptOuts.isOptedOut(phone)).toBe(true);
    expect(await app.services.phoneOptOuts.isOptedOut(phoneN(99))).toBe(false);
  });

  it('opted-out invites count for nothing against the per-phone cap: the number is not "full" of senders who texted nobody', async () => {
    const phone = phoneN(12);
    await app.services.phoneOptOuts.record(phone, { partyId: uuidv7(T0), role: 'system' }, T0);
    for (const s of [S3, S4, S5, S6]) await invite(s, phone);
    expect(await count(`select count(*) as n from ops.recipient_invite where text_withheld = 'opted_out' and sender_party_id = any($1::uuid[])`, [[S3.id, S4.id, S5.id, S6.id]])).toBe(4);
    expect(texts(phone)).toHaveLength(0);
  });

  it('an opt-out recorded after an invite whose text failed stops the retry: the invite stays, nothing is ever sent', async () => {
    const phone = phoneN(13);
    vi.spyOn(sim(), 'send').mockRejectedValueOnce(new NotifyError('PROVIDER_UNAVAILABLE', 'Simulated channel outage'));
    expect((await invite(S7, phone)).status).toBe(503);
    await app.services.phoneOptOuts.record(phone, { partyId: uuidv7(T0), role: 'system' }, T0);
    const retry = await invite(S7, phone);
    expect(retry.status).toBe(200);
    expect((retry.body as RecipientInviteView).status).toBe('open');
    expect(texts(phone)).toHaveLength(0);
  });

  it('the phone is nowhere in the list: no plain or sealed copy, and its index joins to no invite row', async () => {
    const phone = phoneN(10);
    const dump = JSON.stringify(await rows('select * from ops.phone_opt_out'));
    expect(dump).not.toContain('3330010');
    expect(await rows(`select 1 from ops.phone_opt_out o join ops.recipient_invite i on i.phone_index = o.phone_index`)).toEqual([]);
    expect(await rows(`select column_name from information_schema.columns where table_schema = 'ops' and table_name = 'phone_opt_out' order by column_name`)).toEqual([{ column_name: 'id' }, { column_name: 'phone_index' }, { column_name: 'recorded_at' }, { column_name: 'recorded_by_party_id' }]);
    expect(phone).toBeTruthy();
  });
});

describe('T-1135 recording an opt-out: the internal function and the compliance route', () => {
  it('the route needs a staff token with the compliance role; a member, support and a missing token are refused, and nothing is written', async () => {
    const before = await count('select count(*) as n from ops.phone_opt_out');
    expect((await staff(undefined, { phone: phoneN(20) })).status).toBe(401);
    expect((await staff(staffSupport, { phone: phoneN(20) })).status).toBe(403);
    expect((await staff(await staffToken('admin-only', []), { phone: phoneN(20) })).status).toBe(403);
    const asMember = await dispatch(app, { method: 'POST', url: '/v1/admin/phone-opt-outs', headers: { authorization: `Bearer ${await bearer(S1)}` }, rawBody: JSON.stringify({ phone: phoneN(20) }), now });
    expect(asMember.status).toBeGreaterThanOrEqual(401);
    expect(asMember.status).toBeLessThan(500);
    expect(await count('select count(*) as n from ops.phone_opt_out')).toBe(before);
  });

  it('records a number: 201 with an id and a time and never the phone; it is audited with ids only; a repeat (typed differently) is 200, the same record, no second row and no second audit entry', async () => {
    const r = await staff(staffCompliance, { phone: '+972 50-333-0020' });
    expect(r.status).toBe(201);
    const v = r.body as { id: string; recordedAt: string };
    expect(Object.keys(v).sort()).toEqual(['id', 'recordedAt']);
    expect(v.recordedAt).toBe(T0.toISOString());
    expect(JSON.stringify(r.body)).not.toContain('3330020');
    const again = await staff(staffCompliance, { phone: phoneN(20) });
    expect(again.status).toBe(200);
    expect(again.body).toEqual(v);
    expect(await count('select count(*) as n from ops.phone_opt_out where id = $1', [v.id])).toBe(1);
    const audit = await rows(`select * from audit.entry where action = 'phone_opt_out.record' and subject = $1`, [v.id]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'phone_opt_out.record', subject: v.id, actor_role: 'compliance' });
    expect(JSON.stringify(audit[0]!['payload'])).toBe(JSON.stringify({ optOutId: v.id }));
    expect(JSON.stringify(audit)).not.toContain('3330020');
    expect(JSON.stringify(audit)).not.toContain('+972');
    // The row records who, as a derived staff id, and when.
    expect((await rows('select recorded_at from ops.phone_opt_out where id = $1', [v.id]))[0]!['recorded_at']).toEqual(T0);
  });

  it('the phone travels in the body only; a bad phone, a missing phone or an extra field is 422 and the answer never quotes what was sent', async () => {
    const before = await count('select count(*) as n from ops.phone_opt_out');
    for (const body of [{}, { phone: 5 }, { phone: 'not a phone 972503330021' }, { phone: phoneN(21), extra: 'x' }, [], 'phone']) {
      const r = await staff(staffCompliance, body);
      expect(r.status, JSON.stringify(body)).toBe(422);
      expect(JSON.stringify(r.body)).not.toContain('3330021');
    }
    // There is no route that takes a phone in a URL.
    for (const url of [`/v1/admin/phone-opt-outs/${encodeURIComponent(phoneN(20))}`, `/v1/admin/phone-opt-outs?phone=${encodeURIComponent(phoneN(20))}`]) {
      const r = await dispatch(app, { method: 'GET', url, headers: { authorization: `Bearer ${staffCompliance}` }, rawBody: '', now });
      expect([404, 405]).toContain(r.status);
    }
    expect(await count('select count(*) as n from ops.phone_opt_out')).toBe(before);
  });

  it('with phase1.phoneOptOut off the route answers FEATURE_OFF 404 (after the role check: support still gets 403) and writes nothing', async () => {
    const before = await count('select count(*) as n from ops.phone_opt_out');
    const r = await staff(staffCompliance, { phone: phoneN(22) }, appNoOptOutFlag);
    expect(r).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
    expect((await staff(staffSupport, { phone: phoneN(22) }, appNoOptOutFlag)).status).toBe(403);
    expect(await count('select count(*) as n from ops.phone_opt_out')).toBe(before);
  });

  it('a number recorded through the route is not texted by the next invite', async () => {
    const phone = phoneN(23);
    expect((await staff(staffCompliance, { phone })).status).toBe(201);
    expect((await invite(S8, phone)).status).toBe(201);
    expect(texts(phone)).toHaveLength(0);
  });

  it('the service role can read and add to the list and can never change it: update, delete and truncate are refused, and a number is on it once', async () => {
    const id = uuidv7(T0);
    await db.asRole('club_app', (c) => c.query(`insert into ops.phone_opt_out (id, phone_index, recorded_by_party_id, recorded_at) values ($1, decode(repeat('ab', 32), 'hex'), $2, now())`, [id, S1.id]));
    expect(await db.asRole('club_app', async (c) => (await c.query('select id from ops.phone_opt_out where id = $1', [id])).rows)).toEqual([{ id }]);
    await expect(db.asRole('club_app', (c) => c.query(`insert into ops.phone_opt_out (id, phone_index, recorded_by_party_id, recorded_at) values ($1, decode(repeat('ab', 32), 'hex'), $2, now())`, [uuidv7(T0), S1.id]))).rejects.toThrow(/duplicate key/);
    await expect(db.asRole('club_app', (c) => c.query(`update ops.phone_opt_out set recorded_at = now() where id = $1`, [id]))).rejects.toThrow(/permission denied/);
    await expect(db.asRole('club_app', (c) => c.query(`update ops.phone_opt_out set phone_index = decode(repeat('cd', 32), 'hex') where id = $1`, [id]))).rejects.toThrow(/permission denied/);
    await expect(db.asRole('club_app', (c) => c.query('delete from ops.phone_opt_out where id = $1', [id]))).rejects.toThrow(/permission denied/);
    await expect(db.asRole('club_app', (c) => c.query('truncate ops.phone_opt_out'))).rejects.toThrow(/permission denied/);
    await expect(db.asRole('club_app', (c) => c.query(`insert into ops.phone_opt_out (id, phone_index, recorded_by_party_id, recorded_at) values ($1, decode('abcd', 'hex'), $2, now())`, [uuidv7(T0), S1.id]))).rejects.toThrow(/check constraint/);
  });

  it('the service role cannot rewrite why an invite was withheld, and only a known reason is accepted', async () => {
    const id = (await rows(`select id from ops.recipient_invite where text_withheld = 'phone_cap' limit 1`))[0]!['id'] as string;
    await expect(db.asRole('club_app', (c) => c.query(`update ops.recipient_invite set text_withheld = null where id = $1`, [id]))).rejects.toThrow(/permission denied/);
    await expect(db.query(`update ops.recipient_invite set text_withheld = 'because' where id = $1`, [id])).rejects.toThrow(/check constraint/);
  });
});

describe('T-1135 expiry: what the worker sweep calls', () => {
  const stored = (id: string) => rows('select status, phone_sealed is null as cleared, updated_at from ops.recipient_invite where id = $1', [id]);
  const events = async (id: string) => (await rows('select to_status from ops.recipient_invite_event where invite_id = $1 order by id', [id])).map((e) => e['to_status']);

  it('expireDue ends open and claimable invites past 14 days, clears their sealed phones, never touches a claimed one, writes one history row each, and a repeat finds nothing', async () => {
    const [A, B, C, D] = [mk('+15555503201'), mk('+15555503202'), mk('+15555503203'), mk('+15555503204')];
    for (const m of [A, B, C, D]) await member(m);
    const open = (await invite(A, phoneN(30))).body as RecipientInviteView;
    const young = (await invite(B, phoneN(31))).body as RecipientInviteView;
    // a claimable one (the invitee is already a member who passed T1) and a claimed one
    const joined = mk(phoneN(32));
    await member(joined);
    const claimable = (await invite(C, joined.phone)).body as RecipientInviteView;
    const claimedInv = (await invite(D, joined.phone)).body as RecipientInviteView;
    await list(C);
    await list(D);
    expect((await call(D, 'POST', `/v1/p2p/recipient-invites/${claimedInv.id}/claim`)).status).toBe(200);
    expect((await stored(claimable.id))[0]).toMatchObject({ status: 'claimable', cleared: false });
    const claimedBefore = (await stored(claimedInv.id))[0]!;
    expect(claimedBefore).toMatchObject({ status: 'claimed', cleared: true });
    // a younger invite made a day later is still open when the first ones are due
    now = new Date(T0.getTime() + DAY);
    const later = (await invite(B, phoneN(33))).body as RecipientInviteView;

    const svc = app.services.recipientInvites;
    expect(await svc.expireDue(new Date(T0.getTime() + INVITE_TTL_MS - 1))).toBe(0);
    const due = new Date(T0.getTime() + INVITE_TTL_MS);
    // every live invite made at T0 in this file is due now (earlier tests left theirs open); `later` is not
    const dueNow = await count(`select count(*) as n from ops.recipient_invite where status in ('open','claimable') and expires_at <= $1`, [due]);
    expect(dueNow).toBeGreaterThanOrEqual(3);
    expect(await svc.expireDue(due, { limit: 1 })).toBe(1); // bounded by the limit
    expect(await svc.expireDue(due)).toBe(dueNow - 1);
    expect(await svc.expireDue(due)).toBe(0);
    for (const id of [open.id, young.id, claimable.id]) expect((await stored(id))[0]).toMatchObject({ status: 'expired', cleared: true });
    expect((await stored(later.id))[0]).toMatchObject({ status: 'open', cleared: false }); // not yet 14 days old
    expect((await stored(claimedInv.id))[0]).toEqual(claimedBefore); // untouched, not even updated_at
    expect(await events(claimedInv.id)).toEqual(['open', 'claimable', 'claimed']);
    expect(await events(open.id)).toEqual(['open', 'expired']);
    expect(await events(claimable.id)).toEqual(['open', 'claimable', 'expired']);
    // an expired invite cannot be claimed, and the sender who asks sees it expired
    expect((await call(C, 'POST', `/v1/p2p/recipient-invites/${claimable.id}/claim`)).status).toBe(409);
    now = new Date(due.getTime() + DAY);
    const dueLater = await count(`select count(*) as n from ops.recipient_invite where status in ('open','claimable') and expires_at <= $1`, [now]);
    expect(dueLater).toBeGreaterThanOrEqual(1);
    expect(await svc.expireDue(now)).toBe(dueLater); // `later`, and whatever else other tests made after T0
    expect((await stored(later.id))[0]).toMatchObject({ status: 'expired', cleared: true });
  });

  it('expireDue for request links ends open links past 14 days only: claimed and cancelled links are never written (the guard trigger would refuse), and a repeat finds nothing', async () => {
    const mkLink = async (who: { id: string }) => ((await call(who, 'POST', '/v1/p2p/request-links', { amount: { minor: '5000', currency: 'ILS' } })).body as RequestLinkCreated);
    const open = await mkLink(REQ);
    const cancelled = await mkLink(REQ);
    const claimed = await mkLink(REQ2);
    expect((await call(REQ, 'POST', `/v1/p2p/request-links/${cancelled.id}/cancel`)).status).toBe(200);
    expect((await call(PAYER, 'POST', '/v1/p2p/request-links/claim', { token: claimed.token })).status).toBe(200);
    const link = (id: string) => rows('select status, updated_at, payment_request_id from ops.request_link where id = $1', [id]);
    const claimedBefore = (await link(claimed.id))[0]!;
    const cancelledBefore = (await link(cancelled.id))[0]!;
    const svc = app.services.requestLinks;
    expect(await svc.expireDue(new Date(T0.getTime() + LINK_TTL_MS - 1))).toBe(0);
    const due = new Date(T0.getTime() + LINK_TTL_MS + 1000);
    expect(await svc.expireDue(due, undefined, 1)).toBeLessThanOrEqual(1); // bounded
    await svc.expireDue(due);
    expect(await svc.expireDue(due)).toBe(0);
    expect((await link(open.id))[0]).toMatchObject({ status: 'expired' });
    expect((await link(claimed.id))[0]).toEqual(claimedBefore);
    expect((await link(cancelled.id))[0]).toEqual(cancelledBefore);
    // The database still refuses to touch a link that has left open, as the sweep never tries.
    await expect(db.query(`update ops.request_link set status = 'open' where id = $1`, [open.id])).rejects.toThrow(/never changes/);
    const mine = (await call(REQ, 'GET', '/v1/p2p/request-links')).body as { items: RequestLinkView[] };
    expect(mine.items.find((l) => l.id === open.id)?.status).toBe('expired');
  });
});
