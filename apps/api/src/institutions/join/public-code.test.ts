// TST-INS-031 (T-2076): the join link opens, and a phone is confirmed by a one-time code. Driven through the app on a real schema (PGlite)
// with the auth simulator, whose sends are counted.
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, SIM_OTP_CODE, SIM_OTP_OUTAGE_PHONE } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../../app.ts';
import { PostgresIdentityRepository } from '../../auth/pg-repository.ts';
import { generateSigningKey, type SigningKey } from '../../auth/tokens.ts';
import { StaticFlags } from '../../billing/capabilities.ts';
import { createPiiCipher } from '../../crypto/pii.ts';
import type { HttpResponse } from '../../http.ts';
import { dispatch } from '../../server.ts';
import { createTestDatabase, type TestDatabase } from '../../test-db.ts';
import { JOIN_PII, JoinRequestStore, LINK_DAYS, SESSION_MINUTES } from './store.ts';

const NOW = new Date('2026-12-28T09:00:00.000Z');
const WRONG = '000000';
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const secret = () => randomBytes(32).toString('base64url');
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
let phones = 0;
/** A number of its own for each use: one phone has three starts in ten minutes. */
const phone = () => `+97250${String(1_000_000 + (phones += 1))}`;

let db: TestDatabase;
let store: JoinRequestStore;
let signingKey: SigningKey;
let app: App;
let inst: string;
const sent = vi.spyOn(AuthSimulator.prototype, 'startOtp');

const build = (on: boolean, appEnv: 'staging' | 'prod'): App =>
  createApp({ db, identity: new PostgresIdentityRepository(db, pii), registry: new SimulatorHost().registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'phase1.joinPage': on }), pii, appEnv });
const post = (op: 'open' | 'code' | 'code/verify', body: unknown, o: { ip?: string; at?: Date; app?: App } = {}): Promise<HttpResponse> =>
  dispatch(o.app ?? app, { method: 'POST', url: `/v1/join/${op}`, headers: o.ip ? { 'x-forwarded-for': o.ip } : {}, rawBody: JSON.stringify(body), now: o.at ?? NOW });
async function link() {
  const token = secret();
  const { request } = await store.create(db, { institutionId: inst, memberName: 'Typed By Staff', createdBy: uuidv7(NOW), idempotencyKey: `t2076-${uuidv7()}`, token }, NOW);
  return { id: request.id, token };
}
interface Row { code_starts: number; phone: Uint8Array | null; session_hash: Uint8Array | null; session_expires_at: Date | null; status: string }
const row = async (id: string) => (await db.query<Row>('select code_starts, phone, session_hash, session_expires_at, status from org.join_request where id = $1', [id])).rows[0]!;
async function started(token: string, to = phone()): Promise<string> {
  const r = await post('code', { token, phone: to });
  expect(r.status).toBe(201);
  return (r.body as { otpId: string }).otpId;
}
async function confirmed(token: string, to = phone()): Promise<string> {
  const r = await post('code/verify', { token, otpId: await started(token, to), code: SIM_OTP_CODE });
  expect(r).toMatchObject({ status: 200, body: { verified: true } });
  return (r.body as { session: string }).session;
}

beforeAll(async () => {
  db = await createTestDatabase();
  signingKey = await generateSigningKey();
  store = new JoinRequestStore(db, pii);
  inst = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Example Seminary', 'IL')`, [inst]);
  app = build(true, 'staging');
}, 60_000);
afterAll(() => db.close());
beforeEach(async () => {
  sent.mockClear();
  await db.query('delete from identity.auth_rate_bucket');
});

describe('openJoinLink (TST-INS-031)', () => {
  it("answers the institution's name and the link's end, and nothing else", async () => {
    const { token } = await link();
    const r = await post('open', { token });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ institutionName: 'Example Seminary', expiresAt: new Date(NOW.getTime() + LINK_DAYS * 86_400_000).toISOString() });
    expect(JSON.stringify(r)).not.toContain('Typed By Staff');
  });
});

describe('startJoinCode (TST-INS-031)', () => {
  it('sends a code to the phone in the language asked for, English where none is', async () => {
    const { id, token } = await link();
    const [one, two] = [phone(), phone()];
    const r = await post('code', { token, phone: one, locale: 'he' });
    expect(r).toMatchObject({ status: 201, body: { attemptsAllowed: 5 } });
    expect(Object.keys(r.body as object).sort()).toEqual(['attemptsAllowed', 'expiresAt', 'otpId']);
    await post('code', { token, phone: two });
    expect(sent.mock.calls).toEqual([[one, 'he'], [two, 'en']]);
    expect((await row(id)).code_starts).toBe(2);
  });

  it('gives a link five starts: the sixth is 429 and sends nothing, and the link still opens', async () => {
    const { id, token } = await link();
    for (let i = 0; i < 5; i += 1) await started(token);
    expect(await post('code', { token, phone: phone() })).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } });
    expect(sent).toHaveBeenCalledTimes(5);
    expect((await row(id)).code_starts).toBe(5);
    expect((await post('open', { token })).status).toBe(200);
  });

  it('six starts at once send at most five', async () => {
    const { token } = await link();
    const all = await Promise.all(Array.from({ length: 6 }, () => post('code', { token, phone: phone() })));
    expect(all.map((r) => r.status).sort()).toEqual([201, 201, 201, 201, 201, 429]);
    expect(sent).toHaveBeenCalledTimes(5);
  });

  it('takes the start before the code is asked for: a failed send stays counted', async () => {
    const { id, token } = await link();
    expect(await post('code', { token, phone: SIM_OTP_OUTAGE_PHONE })).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
    expect((await row(id)).code_starts).toBe(1);
  });

  it('gives one address ten starts a minute over all links: the 11th sends nothing and takes no start of its link, which still opens', async () => {
    const [a, b, c] = [await link(), await link(), await link()];
    const ip = '203.0.113.20';
    for (const l of [a, b]) for (let i = 0; i < 5; i += 1) expect((await post('code', { token: l.token, phone: phone() }, { ip })).status).toBe(201);
    expect(await post('code', { token: c.token, phone: phone() }, { ip })).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } });
    expect(sent).toHaveBeenCalledTimes(10);
    expect((await row(c.id)).code_starts).toBe(0);
    expect((await post('open', { token: c.token }, { ip })).status).toBe(200);
    expect((await post('code', { token: c.token, phone: phone() }, { ip: '203.0.113.21' })).status).toBe(201);
    // A call the shared limit refuses takes no start either.
    const busy = '203.0.113.22';
    for (let i = 0; i < 30; i += 1) await post('open', { token: c.token }, { ip: busy });
    expect((await post('code', { token: c.token, phone: phone() }, { ip: busy })).status).toBe(429);
    expect((await row(c.id)).code_starts).toBe(1);
  });

  it('keeps the limit of the code service: a fourth code to one phone is 429, over two links', async () => {
    const [a, b] = [await link(), await link()];
    const to = phone();
    for (const l of [a, b, a]) await started(l.token, to);
    expect(await post('code', { token: b.token, phone: to })).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } });
    expect(sent).toHaveBeenCalledTimes(3);
  });

  it('a dead link sends nothing', async () => {
    const { id, token } = await link();
    expect(await store.refuse(db, inst, id, uuidv7(NOW), NOW)).toBe(true);
    for (const t of [token, secret(), 'short']) expect((await post('code', { token: t, phone: phone() })).status).toBe(404);
    expect(sent).not.toHaveBeenCalled();
  });

  it('a link that dies between the lookup and the start is the dead link, not the used-up one', async () => {
    const { id, token } = await link();
    const take = vi.spyOn(JoinRequestStore.prototype, 'takeCodeStart').mockImplementationOnce(async () => {
      await store.refuse(db, inst, id, uuidv7(NOW), NOW);
      return false;
    });
    expect(await post('code', { token, phone: phone() })).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    take.mockRestore();
    expect(sent).not.toHaveBeenCalled();
  });

  it('a phone or language that is not one is 422, repeats no value, sends nothing and takes no start', async () => {
    const { id, token } = await link();
    for (const bad of [{ phone: '0501234567' }, { phone: [phone()] }, {}, { phone: phone(), locale: 'xx' }, { phone: phone(), locale: null }]) {
      const r = await post('code', { token, ...bad });
      expect([bad, r]).toMatchObject([bad, { status: 422, body: { code: 'VALIDATION_FAILED' } }]);
      expect(JSON.stringify(r)).not.toMatch(/0501234567|\+972|xx/);
    }
    expect(sent).not.toHaveBeenCalled();
    expect((await row(id)).code_starts).toBe(0);
  });

  it('gives a number with an account and one without the same answer, at each step, and looks no account up', async () => {
    const [known, unknown] = [phone(), phone()];
    await app.services.identity.createUser({ partyId: uuidv7(NOW), phone: known, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
    const lookups = [vi.spyOn(app.services.identity, 'findUserByPhone'), vi.spyOn(app.services.identity, 'findUser')];
    const answers = [];
    for (const to of [known, unknown]) {
      const { token } = await link();
      const start = await post('code', { token, phone: to });
      const { otpId, ...rest } = start.body as { otpId: string };
      const verify = await post('code/verify', { token, otpId, code: SIM_OTP_CODE });
      const { session, ...said } = verify.body as { session: string };
      expect(session).toMatch(/^[\w-]{43}$/);
      answers.push({ start: start.status, rest, verify: verify.status, said });
    }
    expect(answers[0]).toEqual(answers[1]);
    for (const l of lookups) {
      expect(l).not.toHaveBeenCalled();
      l.mockRestore();
    }
  });
});

describe('verifyJoinCode (TST-INS-031)', () => {
  it('a wrong code, then the right one: the phone is stored sealed and the page session as its hash, for 30 minutes', async () => {
    const { id, token } = await link();
    const to = phone();
    const otpId = await started(token, to);
    const wrong = await post('code/verify', { token, otpId, code: WRONG });
    expect(wrong).toMatchObject({ status: 200 });
    expect(wrong.body).toEqual({ verified: false, attemptsLeft: 4 });
    expect(await row(id)).toMatchObject({ phone: null, session_hash: null });

    const right = await post('code/verify', { token, otpId, code: SIM_OTP_CODE });
    const { session, ...rest } = right.body as { session: string };
    expect([right.status, rest]).toEqual([200, { verified: true, attemptsLeft: 3 }]);
    expect(session).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = await row(id);
    expect(Buffer.from(stored.phone!).includes(to)).toBe(false);
    expect(pii.open(stored.phone!, JOIN_PII.phone)).toBe(to);
    expect(Buffer.from(stored.session_hash!).toString('hex')).toBe(sha256(session));
    expect(new Date(stored.session_expires_at!)).toEqual(new Date(NOW.getTime() + SESSION_MINUTES * 60_000));
    expect(JSON.stringify(right)).not.toContain(to);
  });

  it('spends the internal session at once and leaves it out of the answer', async () => {
    const { token } = await link();
    const verify = vi.spyOn(app.services.otp, 'verify');
    const session = await confirmed(token);
    const internal = (await verify.mock.results[0]!.value as { otpSessionToken: string }).otpSessionToken;
    verify.mockRestore();
    expect(internal).toMatch(/^otps_/);
    expect(session).not.toContain(internal);
    for (const purpose of ['register', 'recovery'] as const) await expect(app.services.otp.consumeSession(internal, purpose)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    // Nor is the page session one of them: it opens no sign-up.
    await expect(app.services.otp.consumeSession(session, 'register')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('a second verification replaces the phone and ends the first page session', async () => {
    const { id, token } = await link();
    const first = await confirmed(token);
    expect(await store.live(db, token, NOW, first)).toMatchObject({ sessionLive: true });
    const to = phone();
    const second = await confirmed(token, to);
    expect(await store.live(db, token, NOW, first)).toMatchObject({ sessionLive: false });
    expect(await store.live(db, token, NOW, second)).toMatchObject({ sessionLive: true });
    expect(pii.open((await row(id)).phone!, JOIN_PII.phone)).toBe(to);
  });

  it('a dead link tries no code, and one that dies during the check gets the dead answer, with the internal session spent', async () => {
    const [a, b] = [await link(), await link()];
    const otpId = await started(a.token);
    const tried = vi.spyOn(AuthSimulator.prototype, 'verifyOtp');
    expect((await post('code/verify', { token: secret(), otpId, code: SIM_OTP_CODE })).status).toBe(404);
    expect(tried).not.toHaveBeenCalled();
    tried.mockRestore();

    const real = app.services.otp.verify.bind(app.services.otp);
    let internal = '';
    const verify = vi.spyOn(app.services.otp, 'verify').mockImplementationOnce(async (input) => {
      const v = await real(input);
      internal = v.otpSessionToken!;
      await store.refuse(db, inst, b.id, uuidv7(NOW), NOW);
      return v;
    });
    const r = await post('code/verify', { token: b.token, otpId, code: SIM_OTP_CODE });
    verify.mockRestore();
    expect(r).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    expect(await row(b.id)).toMatchObject({ status: 'refused', phone: null, session_hash: null });
    await expect(app.services.otp.consumeSession(internal, 'register')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('a bad code, a bad id and an unknown one are refused, and no error or log line has the phone, code, token or session', async () => {
    const lines = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const { id, token } = await link();
    const to = phone();
    const otpId = await started(token, to);
    const answers = [
      await post('code/verify', { token, otpId, code: '98765' }),
      await post('code/verify', { token, otpId, code: Number(SIM_OTP_CODE) }),
      await post('code/verify', { token, otpId, code: [SIM_OTP_CODE] }),
      await post('code/verify', { token, otpId: { a: 1 }, code: SIM_OTP_CODE }),
      await post('code/verify', { token, otpId: 'unknown', code: SIM_OTP_CODE }),
    ];
    expect(answers.map((r) => r.status)).toEqual([422, 422, 422, 422, 401]);
    expect(await row(id)).toMatchObject({ phone: null, session_hash: null });
    const session = await confirmed(token, to);
    const text = JSON.stringify([answers, lines.flatMap((l) => l.mock.calls)]);
    for (const l of lines) l.mockRestore();
    for (const value of [to, '98765', SIM_OTP_CODE, token, session]) expect(text).not.toContain(value);
  });
});

describe('off (TST-INS-031)', () => {
  it.each([[false, 'staging'], [true, 'prod']] as const)('flag %s in %s: each operation is 404 FEATURE_OFF and nothing is sent or changed', async (on, appEnv) => {
    const { id, token } = await link();
    const off = build(on, appEnv);
    for (const op of ['open', 'code', 'code/verify'] as const) expect(await post(op, { token, phone: phone(), otpId: 'x', code: SIM_OTP_CODE }, { app: off })).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
    expect(sent).not.toHaveBeenCalled();
    expect((await row(id)).code_starts).toBe(0);
  });
});
