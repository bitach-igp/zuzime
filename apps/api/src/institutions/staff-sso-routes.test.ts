// TST-AUTH-008 (T-1120, contract half of T-0792): the staff SSO routes exist with the contract's methods, security, parameters,
// responses and headers, and answer 404 FEATURE_OFF with nothing stored until the behaviour card (T-0792) replaces the default
// handler. The contract is read STRUCTURALLY (by indentation, per operation), not by substring, so a deleted `security: []`, a
// renamed header or a dropped response code fails a named test. (No YAML library is a dependency of this package.)
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Secret } from '@zuz/domain';
import { OrgIdPSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { match, ROUTES } from '../routes.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { signedUp } from '../test-accounts.ts';
import { signUpPhone } from '../test-social.ts';
import { StaffIdpLinks } from './staff-idp-link.ts';

/** The identity store on Postgres, where the per-address counts are a table. */
const onPostgres = (on: TestDatabase) => {
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  return { pii, identity: new PostgresIdentityRepository(on, pii) };
};
let db: TestDatabase;
let app: App;
const INSTITUTION = '0192a7b2-0000-7000-8000-00000000a001';
const YAML = fs.readFileSync(new URL('../../../../contracts/openapi.yaml', import.meta.url), 'utf8').split('\n');

interface Op {
  path: string;
  method: string;
  security: string | undefined;
  parameters: string[];
  codes: string[];
  headers: Record<string, string[]>;
  text: string;
}
const indentOf = (l: string): number => l.length - l.trimStart().length;

/** One operation's structure, from the lines between its `operationId` owner (indent 4) and the next key at indent <= 4. */
function operation(operationId: string): Op {
  const at = YAML.findIndex((l) => l.trim() === `operationId: ${operationId}`);
  expect(at, `operationId ${operationId} in the contract`).toBeGreaterThan(0);
  let start = at;
  while (!/^ {4}(get|post|patch|delete):\s*$/.test(YAML[start]!)) start -= 1;
  let end = at;
  while (end + 1 < YAML.length && (YAML[end + 1]!.trim() === '' || indentOf(YAML[end + 1]!) > 4)) end += 1;
  let pathLine = start;
  while (!/^ {2}\/\S+:\s*$/.test(YAML[pathLine]!)) pathLine -= 1;
  const lines = YAML.slice(start + 1, end + 1);
  const out: Op = { path: YAML[pathLine]!.trim().slice(0, -1), method: YAML[start]!.trim().slice(0, -1), security: undefined, parameters: [], codes: [], headers: {}, text: lines.join('\n') };
  let section = '';
  let code = '';
  let inHeaders = false;
  for (const l of lines) {
    const i = indentOf(l);
    const t = l.trim();
    if (i === 6) {
      section = t.split(':')[0]!;
      if (section === 'security') out.security = t.slice('security:'.length).trim();
      inHeaders = false;
    } else if (section === 'parameters' && i === 8 && t.startsWith('- ')) out.parameters.push(t.slice(2));
    else if (section === 'responses' && i === 8) {
      code = t.split(':')[0]!.replace(/"/g, '');
      out.codes.push(code);
      inHeaders = false;
    } else if (section === 'responses' && i === 10) inHeaders = t === 'headers:';
    else if (section === 'responses' && i === 12 && inHeaders) (out.headers[code] ??= []).push(t.split(':')[0]!);
  }
  return out;
}
/** The hand-kept HEADER_OPS row of the SDK client (`packages/sdk/src/client.ts`), read as text: this package does not depend on the SDK. */
const CLIENT = fs.readFileSync(new URL('../../../../packages/sdk/src/client.ts', import.meta.url), 'utf8');
const operationHeaders = new Proxy({} as Record<string, { idempotency: boolean; stepUp: boolean } | undefined>, {
  get: (_t, key: string) => {
    const m = new RegExp(`'${key.replace(/[{}/]/g, '\\$&')}': \\{ idempotency: (true|false), stepUp: (true|false) \\}`).exec(CLIENT);
    return m ? { idempotency: m[1] === 'true', stepUp: m[2] === 'true' } : undefined;
  },
});
/** A component schema's lines (indent 4 key, until the next key at indent <= 4). */
function schema(name: string): string {
  const at = YAML.findIndex((l) => l === `    ${name}:`);
  expect(at, `schema ${name}`).toBeGreaterThan(0);
  let end = at + 1;
  while (end < YAML.length && indentOf(YAML[end]!) > 4) end += 1;
  return YAML.slice(at, end).join('\n');
}
const num = (text: string, key: string): number => Number(new RegExp(`${key}: (\\d+)`).exec(text)?.[1] ?? Number.NaN);
const requiredOf = (text: string): string[] => (/required: \[([^\]]*)\]/.exec(text)?.[1] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
const hasParam = (op: Op, needle: string) => op.parameters.some((p) => p.includes(needle));

beforeAll(async () => {
  db = await createTestDatabase();
  app = createApp({ db, ...onPostgres(db), registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example' });
}, 60_000);
afterAll(async () => db.close());

describe('staff SSO contract (T-1120)', () => {
  it('startStaffSso: POST, public (`security: []`), the shared Id parameter only, 200 with Set-Cookie, no step-up or idempotency', () => {
    const op = operation('startStaffSso');
    expect([op.method, op.path, op.security]).toEqual(['post', '/institutions/{id}/sso/start', '[]']);
    expect(op.parameters).toEqual(['{ $ref: "#/components/parameters/Id" }']);
    expect(op.codes).toEqual(['200', 'default']);
    expect(op.headers['200']).toEqual(['Set-Cookie']);
    expect(operationHeaders['post /institutions/{id}/sso/start']).toBeUndefined();
    const text = op.text.replace(/\s+/g, ' ');
    expect(text).toContain('counted by source address only, never by institution');
    expect(text).toContain('20 starts in 5 minutes');
    expect(text).toContain('60 calls of `completeStaffSso` and `exchangeStaffSso` together');
    expect(text).toContain('429 RATE_LIMITED with `retryAfterSeconds`');
    expect(text).toContain('rate rule per source address on the ALB or WAF');
    expect(op.text).toContain('no money');
    // purpose and inviteToken moved to the link operation: the sign-in body is the device and the PKCE challenge only.
    expect(requiredOf(schema('StaffSsoStartRequest')).sort()).toEqual(['challenge', 'deviceId']);
    expect(schema('StaffSsoStartRequest')).not.toContain('inviteToken');
    expect(op.text).toContain('login CSRF');
  });

  it('startStaffSsoLink: POST, bearer (no `security` override), the SHARED required StepUp parameter, a HEADER_OPS row that matches', () => {
    const op = operation('startStaffSsoLink');
    expect([op.method, op.path, op.security]).toEqual(['post', '/institutions/{id}/sso/link/start', undefined]);
    expect(hasParam(op, '#/components/parameters/Id')).toBe(true);
    expect(hasParam(op, '#/components/parameters/StepUp')).toBe(true);
    expect(hasParam(op, 'IdempotencyKey')).toBe(false);
    // The shared parameter itself: the header the client sends, and required (an optional one would let a link start skip the step-up).
    const sp = YAML.findIndex((l) => l === '    StepUp:');
    expect(YAML.slice(sp, sp + 4).map((l) => l.trim())).toEqual(['StepUp:', 'name: X-Step-Up', 'in: header', 'required: true']);
    expect(op.codes).toEqual(['200', 'default']);
    expect(op.headers['200']).toEqual(['Set-Cookie']);
    expect(operationHeaders['post /institutions/{id}/sso/link/start']).toEqual({ idempotency: false, stepUp: true });
    expect(op.text).toContain('401 STEP_UP_REQUIRED');
    expect(op.text).toContain('VALIDATED here');
    // B2: the membership check comes first; the SSO-record answer is shown only to a member; the global flag-off is the same for everyone.
    expect(op.text.replace(/\s+/g, ' ')).toMatch(/membership check comes FIRST.*one answer 404 NOT_FOUND.*only a caller who passes it can see 404 FEATURE_OFF/);
    expect(op.text.replace(/\s+/g, ' ')).toContain('flag is off for the whole platform');
    // The body is required now (the challenge is), and the challenge is mandatory in it.
    expect(op.text).toMatch(/requestBody:\n\s+required: true/);
    expect(requiredOf(schema('StaffSsoLinkStartRequest'))).toEqual(['challenge']);
  });

  it('completeStaffSso: GET, public, every query parameter OPTIONAL (a refusal is a 302, never a 422), 302 with the four headers, never 200', () => {
    const op = operation('completeStaffSso');
    expect([op.method, op.path, op.security]).toEqual(['get', '/sso/callback', '[]']);
    expect(op.parameters.map((p) => /name: (\w+)/.exec(p)![1])).toEqual(['code', 'state', 'error', 'error_description']);
    for (const p of op.parameters) {
      expect(p).toContain('in: query');
      expect(p).toContain('required: false');
    }
    // No unverified length floor on the IdP's code; our own state keeps its 256-bit floor.
    expect(op.parameters[0]).not.toContain('minLength');
    expect(num(op.parameters[1]!, 'minLength')).toBeGreaterThanOrEqual(43);
    expect(op.codes).toEqual(['302', 'default']);
    expect(op.headers['302']).toEqual(['Location', 'Cache-Control', 'Referrer-Policy', 'Set-Cookie']);
    expect(op.text).toContain('Max-Age=0');
    expect(op.text).toContain('#error=refused');
    expect(op.text).toContain('never a 422 page');
    expect(op.text).toContain('ALB access log');
    expect(operationHeaders['get /sso/callback']).toBeUndefined();
  });

  it('exchangeStaffSso: POST, public, 200 with the session, a body that is only the code (>= 43 chars)', () => {
    const op = operation('exchangeStaffSso');
    expect([op.method, op.path, op.security]).toEqual(['post', '/sso/exchange', '[]']);
    expect(op.codes).toEqual(['200', 'default']);
    expect(operationHeaders['post /sso/exchange']).toBeUndefined();
    // B1: the verifier is required beside the code, base64url, 43 to 128 characters; the challenge is the exact SHA-256 length.
    const ex = schema('StaffSsoExchangeRequest');
    expect(requiredOf(ex).sort()).toEqual(['code', 'verifier']);
    const verifier = ex.split('\n').find((l) => l.includes('verifier:'))!;
    expect(num(verifier, 'minLength')).toBe(43);
    expect(num(verifier, 'maxLength')).toBe(128);
    expect(verifier).toContain('^[A-Za-z0-9_-]+$');
    const code = ex.split('\n').find((l) => l.includes('code: {'))!;
    expect(num(code, 'minLength')).toBe(43);
    expect(num(code, 'maxLength')).toBe(128);
    const ch = schema('StaffSsoChallenge');
    expect([num(ch, 'minLength'), num(ch, 'maxLength')]).toEqual([43, 43]);
    expect(ch).toContain('^[A-Za-z0-9_-]{43}$');
    expect(op.text.replace(/\s+/g, ' ')).toContain('A wrong verifier does NOT consume the code');
    expect(op.text.replace(/\s+/g, ' ')).toContain('cap of 5 attempts per code');
  });

  it('the route table has exactly these four outside /admin/, with the right methods and public flags', () => {
    const rows = ROUTES.filter((r) => /sso/.test(r.path) && !r.path.startsWith('/admin/')).map((r) => `${r.method} ${r.path} ${r.operationId} ${r.public ? 'public' : 'bearer'}`);
    expect(rows).toEqual([
      'POST /institutions/{id}/sso/start startStaffSso public',
      'POST /institutions/{id}/sso/link/start startStaffSsoLink bearer',
      'GET /sso/callback completeStaffSso public',
      'POST /sso/exchange exchangeStaffSso public',
    ]);
    expect(match('PUT', '/sso/callback')).toBeUndefined();
    expect(match('POST', '/sso/callback')).toBeUndefined();
    expect(match('GET', '/sso/exchange')).toBeUndefined();
    expect(match('GET', `/institutions/${INSTITUTION}/sso/start`)).toBeUndefined();
  });
});

describe('staff SSO routes while no behaviour is built (T-1120)', () => {
  const stored = async () => (await db.query('select 1 from ops.workflow_marker')).rowCount + (await db.query('select 1 from org.staff_idp_link')).rowCount + (await db.query('select 1 from identity.auth_rate_bucket')).rowCount;
  const off = (res: Awaited<ReturnType<typeof dispatch>>) => {
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'FEATURE_OFF' });
    expect(res.headers?.['set-cookie']).toBeUndefined();
    expect(res.headers?.['location']).toBeUndefined();
  };

  it('each of the three public operations answers 404 FEATURE_OFF signed out, with no cookie, no redirect and nothing stored', async () => {
    // With a public address: a flag that is off counts nothing either.
    const headers = { 'x-forwarded-for': '203.0.113.7' };
    off(await dispatch(app, { method: 'POST', url: `/v1/institutions/${INSTITUTION}/sso/start`, headers, rawBody: JSON.stringify({ deviceId: 'web-1' }) }));
    off(await dispatch(app, { method: 'GET', url: '/v1/sso/callback?code=ok%3Aidp-1%3Aa%40b.c&state=abc', headers, rawBody: '' }));
    off(await dispatch(app, { method: 'GET', url: '/v1/sso/callback?error=access_denied&error_description=nope', headers: {}, rawBody: '' }));
    off(await dispatch(app, { method: 'GET', url: '/v1/sso/callback', headers: {}, rawBody: '' }));
    off(await dispatch(app, { method: 'POST', url: '/v1/sso/exchange', headers, rawBody: JSON.stringify({ code: 'x'.repeat(43), verifier: 'v'.repeat(43) }) }));
    expect(await stored()).toBe(0);
  });

  it('the bearer operation needs a bearer (401) and, signed in with the platform flag off, answers 404 FEATURE_OFF (global, the same for every caller) with nothing stored', async () => {
    const anon = await dispatch(app, { method: 'POST', url: `/v1/institutions/${INSTITUTION}/sso/link/start`, headers: {}, rawBody: '{}' });
    expect(anon.status).toBe(401);
    const s = app.services;
    const partyId = '0192a7b2-0000-7000-8000-00000000b001';
    const token = (await s.tokens.issue({ partyId: await signedUp(s.identity, partyId, ['member', 'org_staff']), deviceId: 'web-1', roles: ['member', 'org_staff'] })).accessToken;
    off(await dispatch(app, { method: 'POST', url: `/v1/institutions/${INSTITUTION}/sso/link/start`, headers: { authorization: `Bearer ${token}`, 'x-step-up': 'su_x' }, rawBody: '{}' }));
    expect(await stored()).toBe(0);
  });

  it('a wrong method, HEAD and an unknown sub-path answer 404 NOT_FOUND (not FEATURE_OFF) and store nothing', async () => {
    for (const [method, url] of [['GET', `/v1/institutions/${INSTITUTION}/sso/start`], ['PUT', '/v1/sso/callback'], ['POST', '/v1/sso/callback'], ['HEAD', '/v1/sso/callback?code=a&state=b'], ['GET', '/v1/sso/exchange'], ['POST', `/v1/institutions/${INSTITUTION}/sso/other`]] as const) {
      const res = await dispatch(app, { method, url, headers: {}, rawBody: '' });
      expect(res.status, `${method} ${url}`).toBe(404);
      expect(res.body, `${method} ${url}`).toMatchObject({ code: 'NOT_FOUND' });
    }
    expect(await stored()).toBe(0);
  });
});

describe('a link start during the recovery hold (TST-AUTH-008, T-2110)', () => {
  const now = new Date();
  const until = new Date(now.getTime() + 24 * 3_600_000).toISOString();
  let own: TestDatabase;
  let held: App;
  beforeAll(async () => {
    own = await createTestDatabase();
    const host = new SimulatorHost();
    host.simulators['org-idp'] = new OrgIdPSimulator(host.clock, [INSTITUTION]);
    held = createApp({ db: own, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags: { isOn: async (k) => k === 'auth.orgSso', keys: () => ['auth.orgSso'] }, orgIdp: { orgs: { [INSTITUTION]: { scimBearer: 'scim' } }, consoleUrl: 'https://console.zuz.example/sso', callbackUrl: 'https://api.zuz.example/v1/sso/callback', callbackFloorMs: 0 } });
    await own.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Ohr', 'IL')`, [INSTITUTION]);
  }, 60_000);
  afterAll(async () => own.close());

  it('answers RECOVERY_HOLD with restrictedUntil and stores nothing; when the hold is over it goes on; a sign-in start is as before', async () => {
    const m = await signUpPhone(held, '+972501260001', 'web-held');
    await own.query("insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'staff', true)", [m.partyId, INSTITUTION]);
    const body = JSON.stringify({ challenge: 'c'.repeat(43) });
    const link = () => dispatch(held, { method: 'POST', url: `/v1/institutions/${INSTITUTION}/sso/link/start`, headers: { authorization: `Bearer ${m.bearer}`, 'x-step-up': m.stepUp }, rawBody: body, now });
    const stored = async () => (await own.query("select 1 from ops.workflow_marker where kind like 'sso%'")).rows.length;
    // The hold the account carries counts, whatever the token in hand says.
    await held.services.identity.setRestriction(m.partyId, until, 'otp_recovery');
    const refused = await link();
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'RECOVERY_HOLD', restrictedUntil: until });
    expect(refused.headers?.['set-cookie']).toBeUndefined();
    expect(await stored()).toBe(0);
    const signIn = await dispatch(held, { method: 'POST', url: `/v1/institutions/${INSTITUTION}/sso/start`, headers: {}, rawBody: JSON.stringify({ deviceId: 'web-held', challenge: 'c'.repeat(43) }), now });
    expect(signIn.status).toBe(200);
    await held.services.identity.setRestriction(m.partyId, now.toISOString(), 'otp_recovery');
    expect((await link()).status).toBe(200);
  }, 60_000);
});

describe('the institution sign-in routes count by source address (TST-AUTH-008, T-2154)', () => {
  const OTHER = '0192a7b2-0000-7000-8000-00000000a002';
  const ADDRESS = '203.0.113.7';
  const ELSEWHERE = '198.51.100.9';
  // The start of the current five-minute window, so that a test says where in the window it stands (sign-up needs today's date).
  const T0 = Math.floor(Date.now() / 300_000) * 300_000;
  const verifier = 'v'.repeat(43);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  let own: TestDatabase;
  let on: App;
  let now = T0;
  const asked = { start: 0, callback: 0 };

  beforeAll(async () => {
    own = await createTestDatabase();
    const host = new SimulatorHost();
    const idp = new OrgIdPSimulator(host.clock, [INSTITUTION, OTHER]);
    const startSso = idp.startSso.bind(idp);
    const handleCallback = idp.handleCallback.bind(idp);
    idp.startSso = (...args) => ((asked.start += 1), startSso(...args));
    idp.handleCallback = (...args) => ((asked.callback += 1), handleCallback(...args));
    host.simulators['org-idp'] = idp;
    on = createApp({ db: own, ...onPostgres(own), registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => new Date(now), flags: { isOn: async (k) => k === 'auth.orgSso', keys: () => ['auth.orgSso'] }, orgIdp: { orgs: { [INSTITUTION]: { scimBearer: 'scim' }, [OTHER]: { scimBearer: 'scim-2' } }, consoleUrl: 'https://console.zuz.example/sso', callbackUrl: 'https://api.zuz.example/v1/sso/callback', callbackFloorMs: 0 } });
    await own.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Ohr', 'IL'), ($2, 'Beit Ner', 'IL')`, [INSTITUTION, OTHER]);
  }, 60_000);
  afterAll(async () => own.close());
  beforeEach(async () => {
    now = T0;
    await own.query('delete from identity.auth_rate_bucket');
  });

  const from = (address: string | undefined): Record<string, string> => (address === undefined ? {} : { 'x-forwarded-for': address });
  const start = (address: string | undefined, institution = INSTITUTION) => dispatch(on, { method: 'POST', url: `/v1/institutions/${institution}/sso/start`, headers: from(address), rawBody: JSON.stringify({ deviceId: 'web-rate', challenge }), now: new Date(now) });
  const callback = (address: string | undefined, query: Record<string, string> = {}, cookie?: string) => dispatch(on, { method: 'GET', url: `/v1/sso/callback?${new URLSearchParams(query)}`, headers: { ...from(address), ...(cookie ? { cookie } : {}) }, rawBody: '', now: new Date(now) });
  const exchange = (address: string | undefined, code = 'c'.repeat(43), v = verifier) => dispatch(on, { method: 'POST', url: '/v1/sso/exchange', headers: from(address), rawBody: JSON.stringify({ code, verifier: v }), now: new Date(now) });
  const times = async (n: number, call: (i: number) => Promise<{ status: number }>) => {
    const seen: number[] = [];
    for (let i = 0; i < n; i++) seen.push((await call(i)).status);
    return [...new Set(seen)];
  };
  const markers = async (kind: string) => (await own.query<{ n: number }>('select count(*)::int as n from ops.workflow_marker where kind = $1', [kind])).rows[0]!.n;
  const buckets = async () => (await own.query<{ address_index: Uint8Array; hits: number }>('select address_index, hits from identity.auth_rate_bucket')).rows;
  const tooMany = (res: Awaited<ReturnType<typeof dispatch>>, retryAfterSeconds: number) => {
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ code: 'RATE_LIMITED', retryAfterSeconds });
    expect(res.headers?.['set-cookie']).toBeUndefined();
    expect(res.headers?.['location']).toBeUndefined();
  };

  it('the 21st start from one address answers 429, writes no state and asks the directory nothing; another address is answered', async () => {
    const before = { markers: await markers('sso_state'), asked: asked.start };
    expect(await times(20, () => start(ADDRESS))).toEqual([200]);
    tooMany(await start(ADDRESS), 300);
    expect(await markers('sso_state')).toBe(before.markers + 20);
    expect(asked.start).toBe(before.asked + 20);
    expect((await start(ELSEWHERE)).status).toBe(200);
  });

  it('two institutions share the one count of an address', async () => {
    expect(await times(20, (i) => start(ADDRESS, i % 2 ? OTHER : INSTITUTION))).toEqual([200]);
    tooMany(await start(ADDRESS, INSTITUTION), 300);
    tooMany(await start(ADDRESS, OTHER), 300);
  });

  it('an IPv6 client is counted by its /64', async () => {
    expect(await times(20, (i) => start(`2001:db8:5:6::${i + 1}`))).toEqual([200]);
    tooMany(await start('2001:db8:5:6:aaaa::9'), 300);
    expect((await start('2001:db8:5:7::1')).status).toBe(200);
  });

  it('the callback and the exchange share a count of their own, apart from the starts: the 61st call answers 429 before anything is taken', async () => {
    const m = await signUpPhone(on, '+972501260002', 'web-rate');
    await own.query("insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'staff', true)", [m.partyId, INSTITUTION]);
    await new StaffIdpLinks({ db: own, audit: on.services.audit }).link(INSTITUTION, 'idp-rate', m.partyId, { actorId: '00000000-0000-7000-8000-000000000000', actorRole: 'system' }, new Date(now));
    const begun = async () => {
      const res = await start(ELSEWHERE);
      return { query: { code: 'ok:idp-rate:rate@example.com', state: (res.body as { state: string }).state }, cookie: res.headers!['set-cookie']!.split(';')[0]! };
    };
    const codeOf = (res: Awaited<ReturnType<typeof dispatch>>) => /#code=(.+)$/.exec(res.headers!['location']!)![1]!;
    // A code to redeem and a state to complete, both made before the address has used its count.
    const first = await begun();
    const code = codeOf(await callback('192.0.2.1', first.query, first.cookie));
    const second = await begun();

    expect(await times(20, () => start(ADDRESS))).toEqual([200]);
    expect(await times(30, () => callback(ADDRESS))).toEqual([302]);
    expect(await times(30, () => exchange(ADDRESS))).toEqual([401]);
    const before = { used: await markers('sso_state_used'), attempts: await markers('sso_code_attempt'), redeemed: await markers('sso_code_used'), asked: asked.callback };
    tooMany(await callback(ADDRESS, second.query, second.cookie), 300);
    tooMany(await exchange(ADDRESS, code, 'w'.repeat(43)), 300);
    tooMany(await exchange(ADDRESS, code), 300);
    expect({ used: await markers('sso_state_used'), attempts: await markers('sso_code_attempt'), redeemed: await markers('sso_code_used'), asked: asked.callback }).toEqual(before);
    // What was refused is still there for an address with room.
    expect((await exchange(ELSEWHERE, code)).status).toBe(200);
    expect(codeOf(await callback(ELSEWHERE, second.query, second.cookie))).toHaveLength(43);
  }, 60_000);

  it('a bucket opens again when its five minutes are over', async () => {
    expect(await times(20, () => start(ADDRESS))).toEqual([200]);
    expect(await times(60, () => exchange(ADDRESS))).toEqual([401]);
    now = T0 + 299_000;
    tooMany(await start(ADDRESS), 1);
    tooMany(await exchange(ADDRESS), 1);
    now = T0 + 300_000;
    expect((await start(ADDRESS)).status).toBe(200);
    expect((await exchange(ADDRESS)).status).toBe(401);
  }, 60_000);

  it('the count holds for its whole window while the other per-address limits sweep the table they share', async () => {
    expect(await times(20, () => start(ADDRESS))).toEqual([200]);
    for (const minute of [1, 2, 3, 4]) {
      now = T0 + minute * 60_000;
      const other = await dispatch(on, { method: 'POST', url: '/v1/auth/passkeys/authenticate', headers: from('192.0.2.50'), rawBody: JSON.stringify({ deviceId: `web-sweep-${minute}` }), now: new Date(now) });
      expect(other.status).toBe(200);
      tooMany(await start(ADDRESS), 300 - minute * 60);
    }
  });

  it('the address is stored only as its keyed index, and a request with no public address is not counted', async () => {
    expect(await times(21, () => start(undefined))).toEqual([200]);
    expect(await times(61, () => exchange('10.0.3.4'))).toEqual([401]);
    expect(await times(61, () => callback(undefined))).toEqual([302]);
    expect(await buckets()).toEqual([]);
    await start(ADDRESS);
    await exchange(ADDRESS);
    const stored = (await buckets()).map((r) => Buffer.from(r.address_index).toString('hex')).sort();
    const keyed = ['sso_start', 'sso_return'].map((b) => Buffer.from(on.services.pii.index(ADDRESS, `identity.auth_rate_bucket.${b}`)).toString('hex')).sort();
    expect(stored).toEqual(keyed);
  }, 60_000);
});
