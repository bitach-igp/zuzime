// TST-INS-031 (T-2077): the person submits their details once, and someone under 14 is refused (T-2291). Driven through the app on a real schema
// (PGlite); the phone is confirmed through the store, as T-2076's own tests hold the code step.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../../app.ts';
import { PostgresIdentityRepository } from '../../auth/pg-repository.ts';
import { generateSigningKey, type SigningKey } from '../../auth/tokens.ts';
import { StaticFlags } from '../../billing/capabilities.ts';
import { createPiiCipher } from '../../crypto/pii.ts';
import type { HttpResponse } from '../../http.ts';
import { RECIPIENT_CATEGORIES } from '../../identity/recipient-profile.ts';
import { dispatch } from '../../server.ts';
import { createTestDatabase, type TestDatabase } from '../../test-db.ts';
import { JoinRequestStore, SESSION_MINUTES } from './store.ts';

const NOW = new Date('2026-12-28T09:00:00.000Z');
const WEB = 'https://app.example.com';
const DETAILS = { firstName: 'Dana', lastName: 'Exampleson', email: 'dana@example.com', dateOfBirth: '2005-03-04', category: 'seminary_student', noticeVersion: 'partner-email-v1' };
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const secret = () => randomBytes(32).toString('base64url');
let phones = 0;
const phone = () => `+97250${String(2_000_000 + (phones += 1))}`;

let db: TestDatabase;
let store: JoinRequestStore;
let signingKey: SigningKey;
let app: App;
let inst: string;

const build = (on: boolean, appEnv: 'staging' | 'prod'): App =>
  createApp({ db, identity: new PostgresIdentityRepository(db, pii), registry: new SimulatorHost().registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'phase1.joinPage': on }), pii, appEnv, webOrigins: { memberApp: WEB } });
const post = (body: unknown, o: { at?: Date; app?: App; headers?: Record<string, string> } = {}): Promise<HttpResponse> =>
  dispatch(o.app ?? app, { method: 'POST', url: '/v1/join/submit', headers: o.headers ?? {}, rawBody: JSON.stringify(body), now: o.at ?? NOW });

/** A link whose phone is confirmed, with its live page session. */
async function confirmed(at = NOW, to = phone()) {
  const [token, session] = [secret(), secret()];
  const { request } = await store.create(db, { institutionId: inst, memberName: 'Typed By Staff', createdBy: uuidv7(NOW), idempotencyKey: `t2077-${uuidv7()}`, token }, at);
  expect(await store.confirmPhone(db, token, { phone: to, session }, at)).toBe(true);
  return { id: request.id, token, session, phone: to };
}
const row = async (id: string) => (await db.query<Record<string, unknown>>('select * from org.join_request where id = $1', [id])).rows[0]!;
const NO_DETAILS = { status: 'open', submitted_at: null, first_name: null, last_name: null, email: null, date_of_birth: null, category: null, notice_version: null };
const sessionLive = async (l: { token: string; session: string }, at = NOW) => (await store.live(db, l.token, at, l.session))?.sessionLive;
/** An answer without what differs on every call. */
const plain = (r: HttpResponse) => ({ ...r, body: { ...(r.body as object), traceId: '' }, headers: { ...r.headers, 'x-trace-id': '' } });

beforeAll(async () => {
  db = await createTestDatabase();
  signingKey = await generateSigningKey();
  store = new JoinRequestStore(db, pii);
  inst = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Example Seminary', 'IL')`, [inst]);
  app = build(true, 'staging');
}, 60_000);
afterAll(() => db.close());
beforeEach(async () => void (await db.query('delete from identity.auth_rate_bucket')));

describe('submitJoin (TST-INS-031)', () => {
  it('stores a full adult submission sealed, uses the link and session up, and answers received', async () => {
    const l = await confirmed();
    const r = await post({ token: l.token, session: l.session, ...DETAILS, firstName: '  Dana ' });
    expect([r.status, r.body]).toEqual([200, { status: 'received' }]);
    const stored = await row(l.id);
    expect(stored).toMatchObject({ status: 'submitted', submitted_at: NOW, session_hash: null, session_expires_at: null, notice_version: 'partner-email-v1' });
    for (const [column, value] of [['phone', l.phone], ['first_name', DETAILS.firstName], ['last_name', DETAILS.lastName], ['email', DETAILS.email], ['date_of_birth', DETAILS.dateOfBirth], ['category', DETAILS.category]] as const) {
      expect([column, Buffer.from(stored[column] as Uint8Array).includes(value)]).toEqual([column, false]);
    }
    expect(await store.details(db, inst, l.id)).toEqual({ phone: l.phone, ...DETAILS });
  });

  it.each(RECIPIENT_CATEGORIES)('takes the category %s', async (category) => {
    const l = await confirmed();
    expect((await post({ token: l.token, session: l.session, ...DETAILS, category })).status).toBe(200);
  });

  it.each(['partner-email-v1', 'account-funding-v1'])('stores the notice version %s as it was sent', async (noticeVersion) => {
    const l = await confirmed();
    expect((await post({ token: l.token, session: l.session, ...DETAILS, noticeVersion })).status).toBe(200);
    expect(await row(l.id)).toMatchObject({ status: 'submitted', notice_version: noticeVersion });
  });

  it('a number with an account gets the same answer, and no account, funding details or profile is written', async () => {
    const known = phone();
    await app.services.identity.createUser({ partyId: uuidv7(NOW), phone: known, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
    const tables = async () => Promise.all(['identity.user_account', 'identity.member_funding_details', 'identity.recipient_profile'].map(async (t) => (await db.query(`select * from ${t}`)).rows));
    const before = await tables();
    expect(before[0]!.length).toBeGreaterThan(0);
    const lookups = [vi.spyOn(app.services.identity, 'findUserByPhone'), vi.spyOn(app.services.identity, 'findUser')];
    const answers = [];
    for (const to of [known, phone()]) {
      const l = await confirmed(NOW, to);
      answers.push(plain(await post({ token: l.token, session: l.session, ...DETAILS })));
    }
    expect(answers[0]).toMatchObject({ status: 200 });
    expect(answers[0]).toEqual(answers[1]);
    for (const l of lookups) {
      expect(l).not.toHaveBeenCalled();
      l.mockRestore();
    }
    expect(await tables()).toEqual(before);
  });

  it('a second submission gets the dead link answer and changes nothing', async () => {
    const l = await confirmed();
    expect((await post({ token: l.token, session: l.session, ...DETAILS })).status).toBe(200);
    const before = await row(l.id);
    const again = await post({ token: l.token, session: l.session, ...DETAILS, firstName: 'Other' });
    expect(again).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    expect(plain(again)).toEqual(plain(await post({ token: secret(), session: l.session, ...DETAILS })));
    expect(await row(l.id)).toEqual(before);
  });

  it('of two at once, both past the session check, one wins and the other gets the dead link answer', async () => {
    const l = await confirmed();
    const real = JoinRequestStore.prototype.submit;
    let waiting = 0;
    let both!: () => void;
    const met = new Promise<void>((r) => (both = r));
    const submit = vi.spyOn(JoinRequestStore.prototype, 'submit').mockImplementation(async function (this: JoinRequestStore, ...a: Parameters<typeof real>) {
      if ((waiting += 1) === 2) both();
      await met;
      return real.apply(this, a);
    });
    const names = ['Dana', 'Other'];
    const all = await Promise.all(names.map((firstName) => post({ token: l.token, session: l.session, ...DETAILS, firstName })));
    submit.mockRestore();
    expect(all.map((r) => r.status).sort()).toEqual([200, 404]);
    const loser = all.find((r) => r.status === 404)!;
    expect(plain(loser)).toEqual(plain(await post({ token: secret() })));
    expect((await store.details(db, inst, l.id))!.firstName).toBe(names[all.findIndex((r) => r.status === 200)]);
  });

  it('a session replaced between its check and the update is 401, as the link still lives', async () => {
    const l = await confirmed();
    const second = secret();
    const submit = vi.spyOn(JoinRequestStore.prototype, 'submit').mockImplementationOnce(async () => {
      await store.confirmPhone(db, l.token, { phone: l.phone, session: second }, NOW);
      return false;
    });
    expect(await post({ token: l.token, session: l.session, ...DETAILS })).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    submit.mockRestore();
    expect((await post({ token: l.token, session: second, ...DETAILS })).status).toBe(200);
  });

  it('sits behind the shared wrapper: the cross-origin headers, and the 31st call of an address in a minute', async () => {
    const l = await confirmed();
    const headers = { origin: WEB, 'x-forwarded-for': '203.0.113.50' };
    for (let i = 0; i < 30; i += 1) expect((await post({ token: secret() }, { headers })).status).toBe(404);
    const limited = await post({ token: l.token, session: l.session, ...DETAILS }, { headers });
    expect(limited).toMatchObject({ status: 429, headers: { 'access-control-allow-origin': WEB, vary: 'Origin' } });
    expect(await row(l.id)).toMatchObject(NO_DETAILS);
  });
});

describe('the page session (TST-INS-031)', () => {
  it("a missing, malformed, unknown, replaced, expired or another link's session is 401, before any field is read", async () => {
    const l = await confirmed();
    const other = await confirmed();
    const replaced = l.session;
    const session = secret();
    expect(await store.confirmPhone(db, l.token, { phone: l.phone, session }, NOW)).toBe(true);
    const before = await row(l.id);
    for (const bad of [undefined, null, '', 7, [session], { a: session }, secret(), `${session}x`, replaced, other.session]) {
      for (const details of [DETAILS, { extra: 1 }]) expect([bad, await post({ token: l.token, session: bad, ...details })]).toMatchObject([bad, { status: 401, body: { code: 'UNAUTHENTICATED' } }]);
    }
    const end = new Date(NOW.getTime() + SESSION_MINUTES * 60_000);
    expect(await post({ token: l.token, session, ...DETAILS }, { at: end })).toMatchObject({ status: 401 });
    expect(await row(l.id)).toEqual(before);
    expect((await post({ token: l.token, session, ...DETAILS }, { at: new Date(end.getTime() - 1) })).status).toBe(200);
  });

  it('a link with no confirmed phone has no session to match', async () => {
    const token = secret();
    await store.create(db, { institutionId: inst, memberName: 'Typed By Staff', createdBy: uuidv7(NOW), idempotencyKey: `t2077-${uuidv7()}`, token }, NOW);
    for (const session of [undefined, null, secret()]) expect((await post({ token, session, ...DETAILS })).status).toBe(401);
  });
});

describe('14 on the day (TST-INS-031)', () => {
  it.each([
    ['the 14th birthday', '2012-12-28', '2026-12-28T00:00:00Z', true],
    ['the day before it', '2012-12-29', '2026-12-28T23:59:59Z', false],
    ['born on 29 February, on 28 February', '2012-02-29', '2026-02-28T12:00:00Z', false],
    ['born on 29 February, on 1 March', '2012-02-29', '2026-03-01T00:00:00Z', true],
    ['born on 28 February, on 29 February', '2014-02-28', '2028-02-29T12:00:00Z', true],
    ['born on 1 March, on 29 February', '2014-03-01', '2028-02-29T12:00:00Z', false],
  ])('%s', async (_, dateOfBirth, on, taken) => {
    const at = new Date(on);
    const l = await confirmed(at);
    const r = await post({ token: l.token, session: l.session, ...DETAILS, dateOfBirth }, { at });
    expect(r).toMatchObject(taken ? { status: 200 } : { status: 422, body: { code: 'VALIDATION_FAILED', field: 'dateOfBirth', reason: 'under_minimum_age' } });
    expect(await row(l.id)).toMatchObject(taken ? { status: 'submitted' } : NO_DETAILS);
  });

  it('an under-age answer leaves no personal value but the phone and ends the session; the link lives, and needs a new code', async () => {
    const l = await confirmed();
    const tooYoung = { ...DETAILS, dateOfBirth: '2013-05-06' };
    const r = await post({ token: l.token, session: l.session, ...tooYoung });
    expect(r).toMatchObject({ status: 422, body: { reason: 'under_minimum_age' } });
    for (const v of [...Object.values(tooYoung), l.phone, l.token, l.session]) expect(JSON.stringify(r)).not.toContain(v);
    const stored = await row(l.id);
    expect(stored).toMatchObject(NO_DETAILS);
    expect(pii.open(stored['phone'] as Uint8Array, 'org.join_request.phone')).toBe(l.phone);
    expect(await sessionLive(l)).toBe(false);
    // Another date with the same session is no second try.
    expect((await post({ token: l.token, session: l.session, ...DETAILS })).status).toBe(401);
    const session = secret();
    expect(await store.confirmPhone(db, l.token, { phone: l.phone, session }, NOW)).toBe(true);
    expect((await post({ token: l.token, session, ...DETAILS })).status).toBe(200);
  });
});

describe('the fields (TST-INS-031)', () => {
  const LONG = 'q'.repeat(81);
  const BAD: [string, string, unknown][] = [
    ...Object.keys(DETAILS).flatMap((f): [string, string, unknown][] => [['missing', f, undefined], ['null', f, null], ['a number', f, 7131], ['a list', f, ['zz-listed']], ['empty', f, '']]),
    ['too long', 'firstName', LONG],
    ['too long', 'lastName', LONG],
    ['a control character', 'firstName', 'Zed\u0007zed'],
    ['a bidi override', 'lastName', 'Zed\u202ezed'],
    ['not an address', 'email', 'zed-at-example'],
    ['not a real date', 'dateOfBirth', '2001-02-30'],
    ['another form', 'dateOfBirth', '04/03/2005'],
    ['in the future', 'dateOfBirth', '2026-12-29'],
    ['before 1900', 'dateOfBirth', '1899-12-31'],
    ['not a listed one', 'category', 'prince'],
    ['a property of every object', 'category', 'constructor'],
    ['another version', 'noticeVersion', 'partner-email-v2'],
    ['another version', 'noticeVersion', 'account-funding-v2'],
    ...['address', 'document', 'photo', 'idNumber', 'note', 'amount', 'phone', 'inviteEmail', 'locale'].map((f): [string, string, unknown] => ['extra', f, 'zz-extra']),
  ];

  it('each missing, bad or extra one is 422 naming it, repeats no value, stores nothing and leaves the session live', async () => {
    const lines = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const l = await confirmed();
    const before = await row(l.id);
    const answers: HttpResponse[] = [];
    for (const [why, field, value] of BAD) {
      const r = await post({ token: l.token, session: l.session, ...DETAILS, [field]: value });
      expect([why, field, r]).toMatchObject([why, field, { status: 422, body: { code: 'VALIDATION_FAILED', field } }]);
      expect(r.body).not.toHaveProperty('reason');
      if (value !== undefined && value !== null && value !== '') expect(JSON.stringify(r)).not.toContain(Array.isArray(value) ? value[0] : String(value));
      answers.push(r);
    }
    const text = JSON.stringify([answers.map((r) => r.body), lines.flatMap((x) => x.mock.calls)]);
    for (const x of lines) x.mockRestore();
    for (const v of [DETAILS.firstName, DETAILS.lastName, DETAILS.email, DETAILS.dateOfBirth, l.phone, l.token, l.session]) expect(text).not.toContain(v);
    expect(await row(l.id)).toEqual(before);
    expect((await post({ token: l.token, session: l.session, ...DETAILS })).status).toBe(200);
  });

  it('a minor who also has a bad field is told of the field first, and keeps the session', async () => {
    const l = await confirmed();
    for (const bad of [{ category: 'prince' }, { noticeVersion: 'v0' }, { extra: 1 }]) {
      const r = await post({ token: l.token, session: l.session, ...DETAILS, dateOfBirth: '2013-05-06', ...bad });
      expect(r).toMatchObject({ status: 422, body: { field: Object.keys(bad)[0] } });
    }
    expect(await sessionLive(l)).toBe(true);
  });
});

describe('off (TST-INS-031)', () => {
  it.each([[false, 'staging'], [true, 'prod']] as const)('flag %s in %s: 404 FEATURE_OFF, and nothing is changed', async (on, appEnv) => {
    const l = await confirmed();
    const before = await row(l.id);
    expect(await post({ token: l.token, session: l.session, ...DETAILS }, { app: build(on, appEnv) })).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
    expect(await row(l.id)).toEqual(before);
  });
});
