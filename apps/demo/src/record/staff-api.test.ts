// T-1657 (REQ-AUTH-009, TST-AUTH-009 (a) to (c)); T-1664 (e) adds the console recording's staff persona: the recordings call the admin API as real staff. A persona signs in with its passkey at the
// API's clock, the token carries the account's and the session's real ids, a moved clock signs in again, and a guarded call steps up.
import { randomBytes } from 'node:crypto';
import { decodeJwt, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { startDev, type RunningDev } from '../dev.ts';
import { RECORDING_CONSOLE_STAFF, STAFF_PERSONAS } from '../personas.ts';
import { seedStaff, type StaffEnv } from '../staff.ts';
import { recordStaff } from './staff-api.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY = 86_400_000;

let db: TestDatabase;
let dev: RunningDev;
let key: { jwk: JWK; kid: string };
let ids: Record<string, string>;
let apiUrl: string;
const sent: { url: string; token: string; stepUp: string | undefined }[] = [];
const spy: typeof fetch = async (input, init) => {
  const headers = new Headers(init?.headers);
  sent.push({ url: String(input), token: (headers.get('authorization') ?? '').replace(/^Bearer /, ''), stepUp: headers.get('x-step-up') ?? undefined });
  return fetch(input, init);
};
const staff = () => recordStaff({ apiUrl, key, apiNow: async () => dev.clock.now(), fetch: spy });
const lastGuarded = (): string => sent.filter((s) => !s.url.endsWith('/admin/auth/step-up')).at(-1)!.token;

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256', { extractable: true });
  const staffJwks = JSON.stringify({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'local-staff-1', alg: 'ES256', use: 'sig' }] });
  dev = await startDev({ APP_ENV: 'development', DATABASE_URL: 'postgres://demo@localhost/unused', STAFF_JWKS: staffJwks, PII_DATA_KEY: randomBytes(32).toString('base64'), PII_INDEX_KEY: randomBytes(32).toString('base64') }, { db, schedule: false, ports: { api: 0, panel: 0 } });
  key = { jwk: (await exportJWK(pair.privateKey)) as JWK, kid: 'local-staff-1' };
  apiUrl = `http://127.0.0.1:${dev.apiPort}`;
  const env: StaffEnv = { db, pii: dev.pii, appEnv: 'development' };
  ids = await seedStaff(env, { apiUrl }, key, STAFF_PERSONAS, dev.clock.now());
}, 120_000);
afterAll(async () => {
  await dev?.shutdown();
  await db?.close();
});

describe('the recordings call the admin API as real staff (T-1657)', () => {
  it('(a) the first call signs the persona in: the token carries the account id and a live session of that account', async () => {
    const api = staff();
    const r = await api.call<{ items: unknown[] }>('GET', '/admin/customers?q=nobody', { persona: 'staff-support-1' });
    expect(Array.isArray(r.items)).toBe(true);
    const claims = decodeJwt(lastGuarded());
    expect(claims.sub).toMatch(UUID);
    expect(claims.sub).toBe(ids['staff-support-1']);
    expect(String(claims['sid'])).toMatch(UUID);
    const row = await db.query<{ staff_id: string; revoked_at: string | null }>('select staff_id, revoked_at from identity.staff_session where id = $1', [claims['sid']]);
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0]!.staff_id).toBe(ids['staff-support-1']);
    expect(row.rows[0]!.revoked_at).toBeNull();
  }, 60_000);

  it('(b) after the clock moves three days the next call signs in again at the advanced clock; a persona with no account throws and prints no secret', async () => {
    const api = staff();
    await api.call('GET', '/admin/customers?q=nobody', { persona: 'staff-support-1' });
    const before = String(decodeJwt(lastGuarded())['sid']);
    dev.clock.advance(3 * DAY);
    const advanced = dev.clock.now();
    await api.call('GET', '/admin/customers?q=nobody', { persona: 'staff-support-1' });
    const after = String(decodeJwt(lastGuarded())['sid']);
    expect(after).toMatch(UUID);
    expect(after).not.toBe(before);
    const row = await db.query<{ created_at: Date | string }>('select created_at from identity.staff_session where id = $1', [after]);
    expect(Math.abs(new Date(row.rows[0]!.created_at).getTime() - advanced.getTime())).toBeLessThan(60_000);

    sent.length = 0;
    const failure = await api.call('GET', '/admin/customers?q=x', { persona: 'staff-nobody-9' }).then(() => '', (e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(failure).not.toBe('');
    expect(sent).toHaveLength(0);
    for (const secret of [key.jwk.d ?? 'no-key', 'eyJ']) expect(failure).not.toContain(secret);
  }, 120_000);

  it('(c) REC-11: the finance proposal steps up once, the proposer cannot approve, a second finance member can', async () => {
    const api = staff();
    type Rate = { id: string; status: string };
    const proposed = await api.call<Rate>('POST', '/admin/fx/rates', { persona: 'staff-finance-1', body: { pair: 'USD/ILS', mid: '3.6500', reason: 'T-1657 test: provider rate under review' } });
    expect(proposed.status).not.toBe('active');
    expect(sent.some((s) => s.url.endsWith('/admin/auth/step-up'))).toBe(true);
    expect(sent.some((s) => s.url.endsWith('/admin/fx/rates') && s.stepUp)).toBe(true);
    await expect(api.call('POST', `/admin/fx/rates/${proposed.id}/approve`, { persona: 'staff-finance-1' })).rejects.toThrow(/answered 4\d\d/);
    const active = await api.call<Rate>('POST', `/admin/fx/rates/${proposed.id}/approve`, { persona: 'staff-finance-2' });
    expect(active.status).toBe('active');
  }, 120_000);

  it('(e) T-1664: the console recording signs in as a persona whose roles the Today page and Customer 360 accept; the old persona was refused the alerts', async () => {
    const api = staff();
    const persona = STAFF_PERSONAS.find((p) => p.sub === RECORDING_CONSOLE_STAFF);
    expect(persona).toBeDefined();
    expect(persona!.roles.some((r) => ['finance', 'compliance', 'admin'].includes(r))).toBe(true);
    // The Today page reads these four lists at once (apps/admin/app/page.tsx); Customer 360 reads the customer.
    for (const path of ['/admin/alerts', '/admin/complaints', '/admin/bindings', '/admin/flags', '/admin/customers?q=nobody']) {
      await expect(api.call('GET', path, { persona: RECORDING_CONSOLE_STAFF }), path).resolves.toBeDefined();
    }
    // Why the persona changed: support is not in the alerts' roles, so the Today page threw AdminDataError FORBIDDEN.
    await expect(api.call('GET', '/admin/alerts', { persona: 'staff-support-1' })).rejects.toThrow(/answered 403: FORBIDDEN/);
  }, 120_000);
});
