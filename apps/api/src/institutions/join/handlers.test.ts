// TST-INS-031 (T-2073): the join page's ten operations exist and answer off, whatever the flag says; the gate the later cards ask
// (`joinOn`) is closed in production and where no environment is stated; the composition root hands every builder what it needs.
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Secret, uuidv7, type APP_ENVS } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../../app.ts';
import { generateSigningKey, type SigningKey } from '../../auth/tokens.ts';
import { StaticFlags } from '../../billing/capabilities.ts';
import { createPiiCipher } from '../../crypto/pii.ts';
import { ROUTES } from '../../routes.ts';
import { dispatch } from '../../server.ts';
import { signedUp } from '../../test-accounts.ts';
import { createTestDatabase, type TestDatabase } from '../../test-db.ts';
import type { HttpRequest } from '../../http.ts';
import { joinOn, type JoinDeps } from './deps.ts';
import { joinHandlers } from './handlers.ts';

vi.mock('./handlers.ts', async (original) => {
  const real = await original<{ joinHandlers: typeof joinHandlers }>();
  return { ...real, joinHandlers: vi.fn(real.joinHandlers) };
});

type AppEnv = (typeof APP_ENVS)[number];
const NOW = new Date('2026-12-28T09:00:00Z');
const INSTITUTION = uuidv7(NOW);
const REQUEST = uuidv7(NOW);
const STAFF = ['createJoinRequest', 'listJoinRequests', 'renewJoinLink', 'refuseJoinRequest', 'approveJoinRequest', 'inviteFromJoinRequest'];
const PUBLIC = ['openJoinLink', 'startJoinCode', 'verifyJoinCode', 'submitJoin'];
/** Built by a later card: where the page is on, each answers for itself and its own tests hold it. */
const LIVE = ['createJoinRequest', 'listJoinRequests', 'renewJoinLink', 'refuseJoinRequest', 'openJoinLink', 'startJoinCode', 'verifyJoinCode', 'submitJoin', 'approveJoinRequest', 'inviteFromJoinRequest'];

let db: TestDatabase;
let signingKey: SigningKey;
const flags = (on: boolean) => new StaticFlags(undefined, { 'phase1.joinPage': on });
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const build = (on: boolean, appEnv?: AppEnv, memberApp?: string): App =>
  createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: flags(on), pii, ...(appEnv ? { appEnv } : {}), ...(memberApp ? { webOrigins: { memberApp } } : {}) });
/** What `app.ts` handed the builders of the app made last. */
const handed = (): JoinDeps => vi.mocked(joinHandlers).mock.lastCall![0];

const call = (app: App, operationId: string, headers: Record<string, string> = {}) => {
  const r = ROUTES.find((x) => x.operationId === operationId)!;
  return dispatch(app, { method: r.method, url: `/v1${r.path.replace('{id}', INSTITUTION).replace('{requestId}', REQUEST)}`, headers, rawBody: r.method === 'GET' ? '' : '{}', now: NOW });
};
async function bearer(app: App): Promise<Record<string, string>> {
  const partyId = uuidv7(NOW);
  const roles = ['member', 'org_admin'];
  await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [partyId, INSTITUTION]);
  const { accessToken } = await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, partyId, roles), deviceId: 'web', roles });
  return { authorization: `Bearer ${accessToken}` };
}

beforeAll(async () => {
  db = await createTestDatabase();
  signingKey = await generateSigningKey();
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [INSTITUTION]);
}, 60_000);
afterAll(async () => db.close());
beforeEach(() => vi.mocked(joinHandlers).mockClear());

describe('the join operations answer off (TST-INS-031)', () => {
  it.each([[false, 'staging'], [true, 'staging'], [true, undefined]] as const)('flag %s, environment %s: each operation not yet built, and every one where the page is off, is 404 FEATURE_OFF', async (on, appEnv) => {
    const app = build(on, appEnv);
    const off = (op: string) => !(on && appEnv === 'staging' && LIVE.includes(op));
    const staff = await bearer(app);
    for (const op of STAFF.filter(off)) expect([op, await call(app, op, staff)]).toMatchObject([op, { status: 404, body: { code: 'FEATURE_OFF' } }]);
    for (const op of PUBLIC.filter(off)) expect([op, await call(app, op)]).toMatchObject([op, { status: 404, body: { code: 'FEATURE_OFF' } }]);
  });

  it('a staff operation with no bearer is 401, before anything else', async () => {
    const app = build(true, 'staging');
    for (const op of STAFF) expect([op, await call(app, op)]).toMatchObject([op, { status: 401, body: { code: 'UNAUTHENTICATED' } }]);
  });

  it.each([true, false])('GET /me/capabilities carries the flag (%s)', async (on) => {
    const app = build(on, 'staging');
    const r = await call(app, 'getCapabilities', await bearer(app));
    expect(r.body).toMatchObject({ features: { 'phase1.joinPage': on } });
  });
});

describe('joinOn (TST-INS-031)', () => {
  it.each([
    [false, 'staging', false],
    [true, 'prod', false],
    [true, undefined, false],
    [true, 'staging', true],
  ] as const)('flag %s, environment %s: %s', async (on, appEnv, expected) => {
    expect(await joinOn({ flags: flags(on), appEnv })).toBe(expected);
  });
});

describe('what the composition root hands over (TST-INS-031)', () => {
  it('passes the environment as stated, and nothing where none is', () => {
    build(true, 'staging');
    expect(handed().appEnv).toBe('staging');
    build(true);
    expect(handed().appEnv).toBeUndefined();
  });

  it('gives the origin the member app links are built on, as a browser sends it', () => {
    build(true, 'staging', 'https://app.example.com/');
    expect(handed().webOrigin()).toBe('https://app.example.com');
    build(true, 'staging');
    expect(handed().webOrigin()).toBe(new URL(handed().webLinks.studentInvite('t')).origin);
  });

  it('gives a limiter of 30 a minute and one of 20 an hour, in buckets of their own', async () => {
    build(true, 'staging');
    const { minuteRate, hourRate } = handed();
    const at = (ms: number) => ({ headers: { 'x-forwarded-for': '203.0.113.7' }, now: new Date(NOW.getTime() + ms) }) as unknown as HttpRequest;
    const hits = async (rate: typeof minuteRate, n: number, ms: number) => {
      for (let i = 0; i < n; i++) await rate.check(at(ms));
    };
    await hits(minuteRate, 30, 0);
    await expect(minuteRate.check(at(59_000))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await hits(minuteRate, 1, 60_000);
    await hits(hourRate, 20, 0);
    await expect(hourRate.check(at(59 * 60_000))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await hits(hourRate, 1, 60 * 60_000);
  });
});

describe('the contract of the join operations (TST-INS-031)', () => {
  const yaml = fs.readFileSync(new URL('../../../../../contracts/openapi.yaml', import.meta.url), 'utf8');
  const operation = (id: string): string => {
    const from = yaml.indexOf(`operationId: ${id}\n`);
    return yaml.slice(from, from + yaml.slice(from).search(/\n {2}(\/|\S)|\n {4}(get|post):/));
  };

  it('each names its requirement and its flag; the public ones take no bearer and no parameter', () => {
    for (const id of [...STAFF, ...PUBLIC]) {
      expect(operation(id), id).toContain('REQ-INS-031');
      expect(operation(id), id).toContain('phase1.joinPage');
    }
    for (const id of PUBLIC) {
      expect(operation(id), id).toContain('security: []');
      expect(operation(id), id).not.toContain('parameters:');
    }
    for (const id of STAFF) expect(operation(id), id).not.toContain('security: []');
  });

  it('no answer has a phone number, an email address or a date of birth', () => {
    const answers = [...STAFF, ...PUBLIC].map((id) => operation(id).split('responses:')[1]!);
    const named = [...new Set(answers.flatMap((a) => [...a.matchAll(/schemas\/(\w+)/g)].map((m) => m[1]!)))];
    const schemas = named.map((n) => new RegExp(`\\n {4}${n}:\\n(?: {6}.*\\n)+`).exec(yaml)![0]);
    expect(named).toContain('JoinRequest');
    expect([...answers, ...schemas].join('\n')).not.toMatch(/^\s*(phone|email|mobile|dateOfBirth):/m);
  });
});
