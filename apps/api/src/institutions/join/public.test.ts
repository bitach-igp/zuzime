// TST-INS-031 (T-2076): what stands in front of every public join operation: the cross-origin headers, the flag and environment, the
// address limit and the token, in that order. Driven through the app on a real schema (PGlite).
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../../app.ts';
import { PostgresIdentityRepository } from '../../auth/pg-repository.ts';
import { generateSigningKey, type SigningKey } from '../../auth/tokens.ts';
import { StaticFlags } from '../../billing/capabilities.ts';
import { createPiiCipher } from '../../crypto/pii.ts';
import type { HttpResponse } from '../../http.ts';
import { dispatch } from '../../server.ts';
import { createTestDatabase, type TestDatabase } from '../../test-db.ts';
import { JoinRequestStore, LINK_DAYS, type JoinDetails } from './store.ts';

const NOW = new Date('2026-12-28T09:00:00.000Z');
const WEB = 'https://app.example.com';
const DETAILS: JoinDetails = { firstName: 'Dana', lastName: 'Example', email: 'dana@example.com', dateOfBirth: '2008-01-01', category: 'other', noticeVersion: 'partner-email-v1' };
const PATHS = ['/v1/join/open', '/v1/join/code', '/v1/join/code/verify'];
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const secret = () => randomBytes(32).toString('base64url');
const staff = uuidv7(NOW);

let db: TestDatabase;
let store: JoinRequestStore;
let signingKey: SigningKey;
let app: App;
let inst: string;

const build = (on: boolean, appEnv: 'staging' | 'prod', memberApp: string | undefined = WEB): App =>
  createApp({ db, identity: new PostgresIdentityRepository(db, pii), registry: new SimulatorHost().registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'phase1.joinPage': on }), pii, appEnv, ...(memberApp ? { webOrigins: { memberApp } } : {}) });
const post = (path: string, body: unknown, o: { origin?: string; ip?: string; at?: Date; app?: App } = {}): Promise<HttpResponse> =>
  dispatch(o.app ?? app, { method: 'POST', url: path, headers: { ...(o.origin === undefined ? {} : { origin: o.origin }), ...(o.ip ? { 'x-forwarded-for': o.ip } : {}) }, rawBody: JSON.stringify(body), now: o.at ?? NOW });
async function link(now = NOW) {
  const token = secret();
  const { request } = await store.create(db, { institutionId: inst, memberName: 'Typed By Staff', createdBy: staff, idempotencyKey: `t2076-${uuidv7()}`, token }, now);
  return { id: request.id, token };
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
beforeEach(async () => void (await db.query('delete from identity.auth_rate_bucket')));

describe('the cross-origin headers (TST-INS-031)', () => {
  const cross = (r: HttpResponse) => Object.fromEntries(Object.entries(r.headers ?? {}).filter(([k]) => /^(access-control-|vary$)/i.test(k)));

  it('names the member app origin to the member app only, and never any credentials', async () => {
    const { token } = await link();
    const allowed = await post('/v1/join/open', { token }, { origin: WEB });
    expect(allowed.status).toBe(200);
    expect(cross(allowed)).toEqual({ vary: 'Origin', 'access-control-allow-origin': WEB });
    for (const origin of [undefined, 'null', 'https://evil.example', `${WEB}/`, `${WEB}.evil.example`, 'http://app.example.com']) {
      const r = await post('/v1/join/open', { token }, origin === undefined ? {} : { origin });
      expect([origin, r.status, cross(r)]).toEqual([origin, 200, { vary: 'Origin' }]);
    }
  });

  it.each(PATHS)('%s: an error carries them too: off, past the limit, and a dead link', async (path) => {
    const expected = { vary: 'Origin', 'access-control-allow-origin': WEB };
    const off = await post(path, {}, { origin: WEB, app: build(false, 'staging') });
    expect([off.status, cross(off)]).toEqual([404, expected]);
    const ip = '203.0.113.40';
    const dead = await post(path, { token: secret() }, { origin: WEB, ip });
    expect([dead.status, cross(dead)]).toEqual([404, expected]);
    for (let i = 0; i < 30; i += 1) await post(path, {}, { ip });
    const limited = await post(path, {}, { origin: WEB, ip });
    expect([limited.status, cross(limited)]).toEqual([429, expected]);
  });

  it('answers off, with no origin named, in production where no member app origin is configured', async () => {
    const r = await post('/v1/join/open', {}, { origin: WEB, app: build(true, 'prod', '') });
    expect(r).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
    expect(cross(r)).toEqual({ vary: 'Origin' });
  });
});

describe('the address limit (TST-INS-031)', () => {
  it('counts one address over the operations together: the 31st call of a minute is 429, another address and the next minute are not', async () => {
    const { token } = await link();
    const ip = '203.0.113.7';
    for (let i = 0; i < 30; i += 1) expect((await post(PATHS[i % 3 === 0 ? 0 : 2]!, { token, otpId: 'none', code: 'x' }, { ip })).status).not.toBe(429);
    const limited = await post('/v1/join/open', { token }, { ip });
    expect(limited).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED', retryAfterSeconds: 60 } });
    expect((limited.body as { detail: string }).detail).not.toMatch(/sign-in/);
    expect((await post('/v1/join/open', { token }, { ip: '203.0.113.8' })).status).toBe(200);
    expect((await post('/v1/join/open', { token }, { ip, at: new Date(NOW.getTime() + 60_000) })).status).toBe(200);
  });

  it('counts two addresses of one IPv6 /64 as one caller, and stores no address', async () => {
    const { token } = await link();
    for (let i = 0; i < 30; i += 1) await post('/v1/join/open', { token }, { ip: i % 2 ? '2001:db8:1:2::a' : '2001:db8:1:2:ffff::b' });
    expect((await post('/v1/join/open', { token }, { ip: '2001:db8:1:2::c' })).status).toBe(429);
    expect((await post('/v1/join/open', { token }, { ip: '2001:db8:1:3::a' })).status).toBe(200);
    const rows = (await db.query<{ address_index: Uint8Array }>('select address_index from identity.auth_rate_bucket')).rows;
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(Buffer.from(r.address_index).toString('latin1')).not.toMatch(/2001|db8/);
  });

  it('comes after the flag: a call that is off counts nothing', async () => {
    await post('/v1/join/open', {}, { ip: '203.0.113.9', app: build(false, 'staging') });
    expect((await db.query('select 1 from identity.auth_rate_bucket')).rows).toHaveLength(0);
  });
});

describe('a dead link (TST-INS-031)', () => {
  it('has one answer, whatever ended it, on every operation', async () => {
    const past = new Date(NOW.getTime() - LINK_DAYS * 86_400_000);
    const submitted = async () => {
      const l = await link();
      const session = secret();
      expect(await store.confirmPhone(db, l.token, { phone: '+972500000001', session }, NOW)).toBe(true);
      expect(await store.submit(db, l.token, session, DETAILS, NOW)).toBe(true);
      return l;
    };
    const expired = await link(past);
    const replaced = await link();
    expect(await store.renew(db, inst, replaced.id, secret(), NOW)).toBe(true);
    const used = await submitted();
    const refused = await link();
    expect(await store.refuse(db, inst, refused.id, staff, NOW)).toBe(true);
    const approved = await submitted();
    expect(await store.approve(db, inst, approved.id, staff, NOW)).toBe(true);

    const dead: [string, unknown][] = [['malformed', `${secret()}=`], ['unknown', secret()], ['expired', expired.token], ['replaced', replaced.token], ['used', used.token], ['refused', refused.token], ['approved', approved.token]];
    const others: [string, unknown][] = [['a list', [secret()]], ['missing', undefined], ['a line end', `${secret()}\n`]];
    const plain = (r: HttpResponse) => JSON.stringify({ ...r, body: { ...(r.body as object), traceId: '' }, headers: { ...r.headers, 'x-trace-id': '' } });
    const answers = new Set<string>();
    for (const path of PATHS) {
      for (const [why, token] of [...dead, ...others]) {
        const r = await post(path, { token, phone: 'not a phone', otpId: 1, code: 'x' }, { origin: WEB });
        expect([path, why, r]).toMatchObject([path, why, { status: 404, body: { code: 'NOT_FOUND' } }]);
        answers.add(plain(r));
      }
    }
    expect([...answers]).toHaveLength(1);
    // A body that is not an object has no token either.
    for (const body of [null, 'text', [1]]) expect(plain(await post('/v1/join/open', body, { origin: WEB }))).toBe([...answers][0]);
  });
});
