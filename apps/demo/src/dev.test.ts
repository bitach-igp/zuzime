// T-0031: the API, the jobs and the simulators' panel share one registry and one clock, so a flow can be
// driven end to end on the running stack: an ACH load posted to the API is held, the vendor confirms it
// through a panel hook, the panel's clock moves past the hold, the release job settles it, and the
// member's balance read through the API shows the money. Anything but APP_ENV=development refuses to boot.
// T-2336: the stack has a simulated per-diem bank, so an account is opened, carded and paid over the API.
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database, SqlClient } from '@zuz/api/db';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { decideKyb } from '@zuz/api/test-institution';
import { money, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice, type InstitutionBankingPort, type MemberAccountPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { startDev, type RunningDev } from './dev.ts';
import { DEMO_SEND_ORGANIZATION } from './personas.ts';

let db: TestDatabase;
let dev: RunningDev;
let access = '';
let refresh = '';
let stepUp = '';
let member = '';

const DAY_MS = 86_400_000;
const api = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${dev.apiPort}/v1${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${access}`, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const panel = (path: string, body: unknown) => fetch(`http://127.0.0.1:${dev.panelPort}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const usd = async () => {
  const res = await api('GET', '/accounts');
  expect(res.status).toBe(200);
  const p = ((await res.json()) as { items: { currency: string; available: { minor: string }; holds: { minor: string } }[] }).items.find((a) => a.currency === 'USD')!;
  return { available: BigInt(p.available.minor), holds: BigInt(p.holds.minor) };
};

/**
 * PGlite has one connection, and the demo's Postgres pool has many: a read made on the database while a transaction is open (the owner
 * details of a per-diem open) is sent to that transaction here, or it would wait for itself.
 */
function pooled(base: TestDatabase): Database {
  const open = new AsyncLocalStorage<SqlClient>();
  return {
    query: <R>(text: string, params?: readonly unknown[]) => (open.getStore() ?? base).query<R>(text, params),
    transaction: (fn) => base.transaction((tx) => open.run(tx, () => fn(tx))),
  };
}

beforeAll(async () => {
  db = await createTestDatabase();
  dev = await startDev({ APP_ENV: 'development', DATABASE_URL: 'postgres://demo@localhost/unused', MARKET: 'US' }, { db: pooled(db), schedule: false, ports: { api: 0, panel: 0 } });
  const s = dev.app.services;
  const started = await s.otp.start({ phone: '+15555550100', locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'demo-1', deviceName: 'Demo' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'demo-1', deviceName: 'Demo', response: await device.register(r1.options!) });
  access = r2.tokens!.accessToken;
  refresh = r2.tokens!.refreshToken;
  const principal = await s.tokens.verifyAccess(access);
  member = principal.partyId;
  stepUp = (await s.stepUp.complete(principal, await device.authenticate((await s.stepUp.start(principal)).options))).stepUpToken;
}, 60_000);
afterAll(async () => {
  await dev?.shutdown();
  await db?.close();
});

describe('one process, one registry, one clock (T-0031)', () => {
  it('an ACH load is held, confirmed through a panel hook, released by the job after the panel moves the clock, and shows in the balance', async () => {
    const before = await usd();
    const res = await api('POST', '/loads', { memberPartyId: member, amount: { minor: '5000', currency: 'USD' }, method: 'ach', paymentMethodId: 'pm_bank' }, { 'idempotency-key': 'demo-ach-load-1', 'x-step-up': stepUp });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ state: 'on_hold' });
    const transfer = (await dev.app.services.transfers.byKey('demo-ach-load-1'))!;
    expect(transfer.state).toBe('pending_hold');
    expect(await usd()).toEqual({ available: before.available, holds: before.holds + 5_000n });

    // The panel drives the API's own vendor: a separate simulator host has never heard of this load.
    const vendorLoad = (await dev.app.services.loads.vendorLoadOf(transfer.id))!;
    expect(() => new SimulatorHost().simulators.funding.webhookFor(vendorLoad, 'succeeded')).toThrow();
    const hook = (await (await panel('/ports/funding/hooks/settle', { loadId: vendorLoad, status: 'succeeded' })).json()) as { ok: boolean; result: { headers: Record<string, string>; rawBody: string } };
    expect(hook.ok).toBe(true);
    const delivered = await fetch(`http://127.0.0.1:${dev.apiPort}/v1/hooks/funding`, { method: 'POST', headers: hook.result.headers, body: hook.result.rawBody });
    expect(delivered.status).toBe(200);

    // Confirmed but still inside the hold: the release job leaves it alone.
    await dev.runJob('ach-release-holds');
    expect((await dev.app.services.transfers.get(transfer.id))!.state).toBe('pending_hold');

    // The panel moves the one clock past the hold; the job, on that clock, releases it.
    const advanced = (await (await panel('/clock/advance', { ms: 7 * DAY_MS })).json()) as { now: string };
    expect(Math.abs(dev.clock.now().getTime() - Date.parse(advanced.now))).toBeLessThan(5_000); // the panel's clock is the jobs' clock
    expect(Date.parse(advanced.now)).toBeGreaterThan(Date.parse(transfer.holdReleasesAt!));
    // The panel runs the job now (T-0920): a recording cannot wait out the job's 5-minute timer.
    const ran = await panel('/jobs/ach-release-holds/run', {});
    expect([ran.status, ((await ran.json()) as { ok: boolean }).ok]).toEqual([200, true]);
    expect((await panel('/jobs/no-such-job/run', {})).status).toBe(404);
    expect((await dev.app.services.transfers.get(transfer.id))!.state).toBe('settled');
    // Seven days on, the API's clock has expired the 10-minute access token too: refresh it, as the app would.
    expect((await api('GET', '/accounts')).status).toBe(401);
    const pair = (await (await fetch(`http://127.0.0.1:${dev.apiPort}/v1/auth/token/refresh`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${refresh}` }, body: JSON.stringify({ deviceId: 'demo-1' }) })).json()) as { accessToken: string };
    access = pair.accessToken;
    expect(await usd()).toEqual({ available: before.available + 5_000n, holds: before.holds });
  }, 20_000);

  it('the send wizard has the demo organization to offer, so a P2P send can be completed (T-1666)', async () => {
    const res = await api('GET', '/p2p/organizations');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [{ id: DEMO_SEND_ORGANIZATION.id, name: DEMO_SEND_ORGANIZATION.name }] });
  });

  it('lets the member app on another localhost port call the API, and no other origin (T-0033)', async () => {
    const preflight = (origin: string) => fetch(`http://127.0.0.1:${dev.apiPort}/v1/accounts`, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } });
    const local = await preflight('http://localhost:8081');
    expect(local.status).toBe(204);
    expect(local.headers.get('access-control-allow-origin')).toBe('http://localhost:8081');
    expect(local.headers.get('access-control-allow-headers')).toContain('x-step-up');
    const foreign = await preflight('https://evil.example');
    expect(foreign.headers.get('access-control-allow-origin')).toBeNull();
    const read = await fetch(`http://127.0.0.1:${dev.apiPort}/v1/status`, { headers: { origin: 'http://localhost:8081' } });
    expect(read.status).toBe(200);
    expect(read.headers.get('access-control-allow-origin')).toBe('http://localhost:8081');
  });

  it('refuses to boot outside development: one boot_failed line, exit 1', async () => {
    const entry = fileURLToPath(new URL('./dev.ts', import.meta.url));
    const child = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', entry], { env: { ...(process.env['PATH'] ? { PATH: process.env['PATH'] } : {}), APP_ENV: 'preview', DATABASE_URL: 'postgres://demo@localhost/unused' } });
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
    expect(code).toBe(1);
    const lines = out.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ service: 'demo', event: 'boot_failed', error: 'ConfigError', message: expect.stringContaining('APP_ENV') });
    expect(out).not.toContain('preview');
  }, 30_000);
});

describe('the simulated per-diem bank of the demo (T-2336, TST-WAL-002, TST-INS-022)', () => {
  type Person = { partyId: string; access: string; stepUp: string };
  let phones = 0;
  let admin: Person;
  let finance: Person;
  let holder: Person;

  /** A signed-up person with a fresh step-up. */
  async function person(roles: string[]): Promise<Person> {
    const s = dev.app.services;
    const deviceId = `pd-${++phones}`;
    const started = await s.otp.start({ phone: `+1555555${String(200 + phones).padStart(4, '0')}`, locale: 'en' });
    const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Demo' });
    const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Demo', response: await device.register(r1.options!) });
    const partyId = (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
    await s.identity.setUserRoles(partyId, roles);
    const token = (await s.tokens.issue({ partyId, deviceId, roles })).accessToken;
    const principal = await s.tokens.verifyAccess(token);
    return { partyId, access: token, stepUp: (await s.stepUp.complete(principal, await device.authenticate((await s.stepUp.start(principal)).options))).stepUpToken };
  }

  const call = async (who: Person, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await api(method, path, body, { authorization: `Bearer ${who.access}`, 'x-step-up': who.stepUp, ...headers });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const hook = async (name: string, args: Record<string, string>) => (await (await panel(`/ports/institution-banking/hooks/${name}`, args)).json()) as { ok: boolean; result: unknown };
  const usdWire = (minor: string) => ({ minor, currency: 'USD' });
  const today = () => dev.clock.now().toISOString().slice(0, 10);

  /** An institution that passed KYB, with its finance and admin staff and one verified member. */
  async function institution(market: 'US' | 'IL', member: Person, status: 'verified' | 'active' = 'verified') {
    const id = uuidv7();
    const enrolment = uuidv7();
    await db.query('insert into org.institution (id, name, market) values ($1, $2, $3)', [id, 'Example Seminary', market]);
    await decideKyb(db, id);
    for (const [who, role] of [[admin, 'admin'], [finance, 'finance']] as const) {
      await db.query('delete from org.staff where party_id = $1', [who.partyId]);
      await db.query('insert into org.staff (party_id, institution_id, role) values ($1, $2, $3)', [who.partyId, id, role]);
    }
    await db.query('insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, $3, $4, $5)', [enrolment, id, 'Dana Example', member.partyId, status]);
    return { id, enrolment };
  }

  /** The institution's admin names its own US entity; the bank's form wants the requester's public address, which this machine has none of. */
  const link = (id: string) => call(admin, 'POST', `/institutions/${id}/us-banking`, { holder: 'institution', usEntity: { legalName: 'ent_ok Friends', ein: '12-3456789' } }, { 'idempotency-key': `pd-link-${id}`, 'x-forwarded-for': '198.51.100.4' });
  const open = (who: Person, s: { id: string; enrolment: string }) => call(who, 'POST', `/institutions/${s.id}/members/${s.enrolment}/per-diem`, undefined, { 'idempotency-key': `pd-open-${s.enrolment}` });
  const schedule = async (id: string, amount: { minor: string; currency: string }) => (await call(finance, 'POST', `/institutions/${id}/allowance-schedules`, { name: 'Weekly', amount, cadence: 'weekly', cohort: { kind: 'all' } }, { 'idempotency-key': `pd-sched-${id}` })).body['id'] as string;
  const run = (id: string, scheduleId: string, expected?: unknown) => call(finance, 'POST', `/institutions/${id}/allowance-runs`, { scheduleId, date: today(), dryRun: !expected, ...(expected ? { expected } : {}) }, { 'idempotency-key': `pd-run-${id}-${expected ? 'pay' : 'preview'}` });

  beforeAll(async () => {
    admin = await person(['org_admin']);
    finance = await person(['org_finance']);
    holder = await person([]);
    const details = await call(holder, 'PATCH', '/me/funding-details', { firstName: 'Dana', lastName: 'Example', email: 'dana@example.test', dateOfBirth: '2001-02-03' });
    expect(details.status).toBe(200);
  }, 60_000);

  it("an approved institution opens a beneficiary's account with its card, and one funding run pays it once out of the money the US account page shows", async () => {
    const school = await institution('US', holder);
    const linked = await link(school.id);
    expect(linked.status).toBe(201);
    const entityRef = String(linked.body['formUrl']).split('/').pop()!;

    // Not approved yet: the open answers as it does for an institution that has no home.
    const before = await open(finance, school);
    expect(before).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
    const bare = await institution('US', holder);
    const none = await open(finance, bare);
    expect([none.status, none.body['code'], none.body['detail']]).toEqual([before.status, before.body['code'], before.body['detail']]);
    for (const [who, role] of [[admin, 'admin'], [finance, 'finance']] as const) await db.query('update org.staff set institution_id = $2, role = $3 where party_id = $1', [who.partyId, school.id, role]);

    expect((await hook('decide', { entityRef })).ok).toBe(true);
    expect((await call(finance, 'GET', `/institutions/${school.id}/us-banking`)).body).toMatchObject({ status: 'approved', moneyOpen: true, balance: usdWire('0') });
    expect(await open(finance, school)).toMatchObject({ status: 200, body: { status: 'open', created: true } });

    // The card, by its owner: read, frozen, unfrozen, and its details token (which the bank gives to the card's own owner alone).
    const card = `/per-diem/${school.enrolment}/card`;
    expect(await call(holder, 'GET', card)).toMatchObject({ status: 200, body: { status: 'active' } });
    expect(await call(holder, 'POST', `${card}/status`, { status: 'frozen' }, { 'idempotency-key': 'pd-freeze-0001' })).toMatchObject({ status: 200, body: { status: 'frozen' } });
    expect(await call(holder, 'POST', `${card}/status`, { status: 'active' }, { 'idempotency-key': 'pd-unfreeze-0001' })).toMatchObject({ status: 200, body: { status: 'active' } });
    expect((await call(holder, 'POST', `${card}/details-token`)).status).toBe(200);

    // The panel funds the home; the console's US account page reads the same money.
    expect(await hook('fundHome', { entityRef, minor: '10000' })).toMatchObject({ ok: true, result: usdWire('10000') });
    const balance = async () => (await call(finance, 'GET', `/institutions/${school.id}/us-banking`)).body['balance'];
    expect(await balance()).toEqual(usdWire('10000'));

    const scheduleId = await schedule(school.id, usdWire('2500'));
    const preview = await run(school.id, scheduleId);
    expect(preview).toMatchObject({ status: 200, body: { status: 'preview', rail: 'per_diem', memberCount: 1, rows: [{ hasPerDiem: true }] } });
    const expected = { memberCount: preview.body['memberCount'], total: preview.body['total'] };
    expect(await run(school.id, scheduleId, expected)).toMatchObject({ status: 200, body: { status: 'completed', failures: 0 } });
    await run(school.id, scheduleId, expected);
    await dev.runJob('per-diem-moves');

    expect(await balance()).toEqual(usdWire('7500'));
    expect(await hook('homeBalance', { entityRef })).toMatchObject({ result: usdWire('7500') });
    const ref = (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'perdiem_account' and entity_id = $1`, [school.enrolment])).rows[0]!.external_id;
    const accounts = dev.simulators.registry.resolve<MemberAccountPort>('member-account', 'US');
    expect((await accounts.account(ref)).balance).toEqual(money(2_500n, 'USD'));
    const credits: bigint[] = [];
    for await (const t of accounts.transactions({ accountRef: ref, from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' })) credits.push(t.amount.minor);
    expect(credits).toEqual([2_500n]);
    const home: [string, bigint][] = [];
    for await (const t of dev.simulators.registry.resolve<InstitutionBankingPort>('institution-banking', 'US').transactions({ entityRef, from: new Date(0), to: new Date('2100-01-01') })) home.push([t.kind, t.amount.minor]);
    expect(home).toEqual([['credit', 10_000n], ['debit', 2_500n]]);
  }, 60_000);

  it("an Israeli institution with no US entity runs on the ledger, and a member with no per-diem gets no payment page", async () => {
    const member = await person([]);
    const school = await institution('IL', member, 'active');
    const { accounts, ledger } = dev.app.services;
    const master = await accounts.institutionAccount(school.id, 'ILS');
    await ledger.post({ idempotencyKey: `fund-${school.id}`, kind: 'deposit', postings: [{ accountId: await accounts.systemAccount('partner_settlement', 'ILS'), currency: 'ILS', amountMinor: 5_000n }, { accountId: master, currency: 'ILS', amountMinor: -5_000n }], metadata: { institutionId: school.id } });

    const scheduleId = await schedule(school.id, { minor: '2000', currency: 'ILS' });
    const preview = await run(school.id, scheduleId);
    expect(preview).toMatchObject({ status: 200, body: { status: 'preview', rail: 'ledger', memberCount: 1 } });
    expect(await run(school.id, scheduleId, { memberCount: 1, total: preview.body['total'] })).toMatchObject({ status: 200, body: { status: 'completed', failures: 0 } });
    expect(await ledger.balance(await accounts.memberAccount(member.partyId, 'wallet', 'ILS'), 'ILS')).toBe(-2_000n);

    const hosted = await call(member, 'POST', '/loads', { memberPartyId: member.partyId, amount: usdWire('5000'), method: 'hosted', consent: true }, { 'idempotency-key': 'pd-hosted-0001', 'x-forwarded-for': '198.51.100.4' });
    expect(hosted).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
    expect(await dev.app.services.transfers.byKey('pd-hosted-0001')).toBeUndefined();
  }, 60_000);
});
