// T-1898 (REQ-INS-020, REQ-INS-003, REQ-INS-004): every institution action follows the person's org.staff row as it is at the time of the
// request. A session keeps the roles it was issued with; they say only that the person signed in to an institution. A write that moves or
// orders money reads the row again before it writes. A refusal writes nothing.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags, loadRegistry, type FeatureFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { ROUTES } from '../routes.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb, verifiedPayoutAccount } from '../test-institution.ts';

let db: TestDatabase;
let app: App;
const NOW = new Date('2026-11-10T09:00:00Z');
/** Israel: allowances, fees, payouts. United States: ACH pulls, US funding. */
const IL = uuidv7(NOW);
const US = uuidv7(NOW);
const OTHER = uuidv7(NOW);
const DOLLAR = { minor: '100', currency: 'USD' };

/** Runs while a flag is read: the moment between a route's first read of the row and its write. */
let onFlag: ((key: string) => Promise<void>) | undefined;
const all = new StaticFlags(undefined, Object.fromEntries(loadRegistry().map((r) => [r.key, true])));
const flags: FeatureFlags = { isOn: async (key) => (await onFlag?.(key), all.isOn(key)), keys: () => all.keys() };

type Role = 'staff' | 'finance' | 'admin';
interface Session {
  access: string;
  stepUp: string;
}
interface Person {
  partyId: string;
  /** One session per token role, each opened before any role change in the tests. */
  as: Record<Role | 'every', Session>;
}
let me: Person;
let second: Person;

async function person(phone: string): Promise<Person> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Console' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Console', response: await device.register(r1.options!) });
  const partyId = (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
  const session = async (name: string, roles: string[]): Promise<Session> => {
    await s.identity.setUserRoles(partyId, roles);
    const access = (await s.tokens.issue({ partyId, deviceId: `${name}-${phone}`, roles })).accessToken;
    const principal = await s.tokens.verifyAccess(access);
    const su = await s.stepUp.start(principal);
    return { access, stepUp: (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken };
  };
  return { partyId, as: { staff: await session('staff', ['org_staff']), finance: await session('finance', ['org_finance']), admin: await session('admin', ['org_admin']), every: await session('every', ['org_staff', 'org_finance', 'org_admin']) } };
}

/** The person's row, as the institution has it now; `undefined` removes them. */
async function row(p: Person, institutionId: string, role: Role | undefined): Promise<void> {
  await db.query(
    `insert into org.staff (party_id, institution_id, role, active) values ($1, $2, $3, $4)
     on conflict (party_id) do update set institution_id = excluded.institution_id, role = excluded.role, active = excluded.active`,
    [p.partyId, institutionId, role ?? 'staff', role !== undefined],
  );
}

interface Call {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  url: string;
  body?: unknown;
}
const send = (s: Session, c: Call, stepUp = false, key = `t1898-${uuidv7()}`) =>
  dispatch(app, { method: c.method, url: `/v1${c.url}`, headers: { authorization: `Bearer ${s.access}`, 'idempotency-key': key, ...(stepUp ? { 'x-step-up': s.stepUp } : {}) }, rawBody: c.body === undefined ? '' : JSON.stringify(c.body), now: NOW });
const answer = (r: Awaited<ReturnType<typeof send>>) => {
  const b = (r.body ?? {}) as { code?: string; detail?: string };
  return { status: r.status, code: b.code, detail: b.detail };
};

/** Every table an institution action could write to. A run's preview row is counted apart: a run is previewed before the row is read again. */
const WRITTEN = [
  'org.allowance_schedule', 'org.allowance_schedule_request', 'org.allowance_payment', 'org.fee_batch', 'org.fee_item', 'org.fee_us_collect', 'org.us_funding_quote', 'org.us_funding_request',
  'org.us_funding_event', 'org.staff_invite', 'ops.payee', 'ops.approval_request', 'ops.approval_decision', 'ops.transfer', 'ops.transfer_event', 'ledger.journal', 'audit.entry',
];
const count = async (from: string): Promise<number> => (await db.query<{ n: number }>(`select count(*)::int as n from ${from}`)).rows[0]!.n;
const written = async (): Promise<Record<string, number>> =>
  Object.fromEntries(await Promise.all([...WRITTEN, `org.allowance_run where status <> 'preview'`].map(async (t) => [t, await count(t)] as const)));
const previews = () => count(`org.allowance_run where status = 'preview'`);

let scheduleId = '';
let waitingPayout = '';
let waitingFunding = '';
let feeBatch = '';
const feeItem = uuidv7(NOW);
const memberId = uuidv7(NOW);

const allowance = (): Call => ({ method: 'POST', url: `/institutions/${IL}/allowance-runs`, body: { scheduleId, date: '2026-11-12', dryRun: false, expected: { memberCount: 1, total: { minor: '100', currency: 'ILS' } } } });
const newSchedule = (): Call => ({ method: 'POST', url: `/institutions/${IL}/allowance-schedules`, body: { name: 'Weekly', amount: { minor: '100', currency: 'ILS' }, cadence: 'weekly', cohort: { kind: 'all' } } });
const fees = (): Call => ({ method: 'POST', url: `/institutions/${IL}/fee-items`, body: { description: 'Tuition', amount: { minor: '100', currency: 'ILS' }, dueDate: '2026-12-01', members: { kind: 'all' } } });

interface Action {
  name: string;
  inst: string;
  call: () => Call;
  /** The role that may act; `also` names the second one where there are two. */
  role: Role;
  also?: Role;
  /** What the gate answers to a person with no row, as the route does today. */
  gone?: 403;
}
const at = (name: string, inst: string, role: Role, method: Call['method'], url: () => string, body?: unknown, more: Partial<Action> = {}): Action => ({ name, inst, role, call: () => ({ method, url: url(), ...(body === undefined ? {} : { body }) }), ...more });
const BOTH = { also: 'admin' as const };

const actions: Action[] = [
  { name: 'createFeeItems', inst: IL, role: 'finance', call: fees },
  { name: 'createAllowanceSchedule', inst: IL, role: 'finance', call: newSchedule },
  at('stopAllowanceSchedule', IL, 'finance', 'POST', () => `/institutions/${IL}/allowance-schedules/${uuidv7(NOW)}/stop`),
  { name: 'runAllowance', inst: IL, role: 'finance', call: allowance, gone: 403 },
  at('listInstitutionAchPulls', US, 'finance', 'GET', () => `/institutions/${US}/ach-pulls`),
  at('createInstitutionAchPull', US, 'finance', 'POST', () => `/institutions/${US}/ach-pulls`, { amount: DOLLAR, paymentMethodId: 'pm_bank' }),
  at('listInstitutionPayouts', IL, 'finance', 'GET', () => `/institutions/${IL}/payouts`),
  at('getInstitutionPayoutAccount', IL, 'finance', 'GET', () => `/institutions/${IL}/payout-account`),
  at('createInstitutionPayout', IL, 'finance', 'POST', () => `/institutions/${IL}/payouts`, { amount: { minor: '100', currency: 'ILS' }, reference: 'roof' }),
  at('approvePayout', IL, 'finance', 'POST', () => `/payouts/${waitingPayout}/approve`),
  at('rejectPayout', IL, 'finance', 'POST', () => `/payouts/${waitingPayout}/reject`, { reason: 'wrong amount' }),
  at('quoteInstitutionUsFunding', US, 'finance', 'POST', () => `/institutions/${US}/us-funding/quote`, { amount: DOLLAR }, BOTH),
  at('createInstitutionUsFunding', US, 'finance', 'POST', () => `/institutions/${US}/us-funding`, { amount: DOLLAR }, BOTH),
  at('listInstitutionUsFunding', US, 'finance', 'GET', () => `/institutions/${US}/us-funding`, undefined, BOTH),
  at('approveInstitutionUsFunding', US, 'finance', 'POST', () => `/institutions/${US}/us-funding/${waitingFunding}/approve`, undefined, BOTH),
  at('cancelInstitutionUsFunding', US, 'finance', 'POST', () => `/institutions/${US}/us-funding/${waitingFunding}/cancel`, undefined, BOTH),
  { name: 'collectFeeBatchInUs', inst: US, role: 'finance', ...BOTH, call: () => ({ method: 'POST', url: `/institutions/${US}/fee-batches/${feeBatch}/us-collection`, body: { funders: [{ feeItemId: feeItem, name: 'Parent', email: 'parent@example.com', mobile: '+12125550100' }] } }) },
  at('getInstitutionStatement', IL, 'finance', 'GET', () => `/institutions/${IL}/statement?month=2026-11`, undefined, BOTH),
  at('exportInstitutionStatement', IL, 'finance', 'GET', () => `/institutions/${IL}/statement/export?month=2026-11&format=csv`, undefined, BOTH),
  at('getInstitutionUsBanking', US, 'finance', 'GET', () => `/institutions/${US}/us-banking`, undefined, BOTH),
  at('createInstitutionUsBanking', US, 'admin', 'POST', () => `/institutions/${US}/us-banking`, {}),
  at('createStaffInvite', IL, 'admin', 'POST', () => `/institutions/${IL}/staff-invites`, {}),
  at('updateInstitutionStaff', IL, 'admin', 'PATCH', () => `/institutions/${IL}/team/${uuidv7(NOW)}`, { active: false }),
  at('approveStaffGrant', IL, 'admin', 'POST', () => `/institutions/${IL}/staff-grants/${uuidv7(NOW)}/approve`),
  at('createWebhookEndpoint', IL, 'admin', 'POST', () => `/institutions/${IL}/webhook-endpoints`, {}),
  at('updateWebhookEndpoint', IL, 'admin', 'PATCH', () => `/institutions/${IL}/webhook-endpoints/${uuidv7(NOW)}`, { rotateSecret: true }),
  at('deleteWebhookEndpoint', IL, 'admin', 'DELETE', () => `/institutions/${IL}/webhook-endpoints/${uuidv7(NOW)}`),
];

/** A funding the second finance member asked for, waiting for another's approval. */
async function fundingAsked(): Promise<string> {
  await row(second, US, 'finance');
  const q = await send(second.as.finance, { method: 'POST', url: `/institutions/${US}/us-funding/quote`, body: { amount: DOLLAR } });
  const r = await send(second.as.finance, { method: 'POST', url: `/institutions/${US}/us-funding`, body: { quoteId: (q.body as { quoteId: string }).quoteId } }, true);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return (r.body as { id: string }).id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost();
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags, usCollectionCounterpartyRef: 'cp_zuz' });
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL'), ($2, 'Yeshiva of Example', 'US'), ($3, 'Other', 'IL')`, [IL, US, OTHER]);
  for (const i of [IL, US, OTHER]) await decideKyb(db, i);
  await verifiedPayoutAccount(db, IL);
  me = await person('+972501898001');
  second = await person('+972501898002');
  const student = uuidv7(NOW);
  await app.services.accounts.provisionMember(student);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Student', $3, 'active')`, [memberId, IL, student]);
  // ₪100,000 in the institution's own account.
  await app.services.ledger.post({ idempotencyKey: 'fund-t1898:settle', kind: 'deposit', effectiveAt: NOW, postings: [{ accountId: await app.services.accounts.systemAccount('partner_settlement', 'ILS'), currency: 'ILS', amountMinor: 10_000_000n }, { accountId: await app.services.accounts.institutionAccount(IL, 'ILS'), currency: 'ILS', amountMinor: -10_000_000n }], metadata: { institutionId: IL } });
  scheduleId = uuidv7();
  await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', 100, 'ILS', 'weekly', '[]', $3)`, [scheduleId, IL, second.partyId]);
  // A payout over ₪5,000 to a payee already paid once (no cooling-off), waiting for a second finance member.
  await db.query(`insert into ops.payee (id, party_id, iban, iban_last4, name, validated_at, first_settled_at, created_at) values ($1, $2, 'IL620108000000099999999', '9999', 'Test institution', $3, $3, $3)`, [uuidv7(NOW), IL, NOW]);
  await row(second, IL, 'finance');
  const made = await send(second.as.finance, { method: 'POST', url: `/institutions/${IL}/payouts`, body: { amount: { minor: '600000', currency: 'ILS' }, reference: 'roof' } }, true);
  expect(made.status).toBe(201);
  expect(made.body).toMatchObject({ state: 'awaiting_second_approval' });
  waitingPayout = (made.body as { id: string }).id;
  // The US institution's own account at the bank, a fee batch in dollars, and a funding waiting for a second approval.
  const bank = host.simulators['institution-banking'];
  await app.services.usBanking.link(US, second.partyId, { holder: 'institution', usEntity: { legalName: 'American Friends of Example', ein: '12-3456789' } }, 't1898-link-01', '198.51.100.4', NOW);
  const ref = (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'institution_us_banking' and entity_id = $1`, [US])).rows[0]!.external_id;
  bank.decide(ref);
  bank.post(ref, 'credit', money(10_000_000n, 'USD'), 'Wire in');
  await app.services.usBanking.read(US, NOW);
  feeBatch = uuidv7(NOW);
  await db.query(`insert into org.fee_batch (id, idempotency_key, institution_id, description, amount_minor, currency, due_at, member_count, request_hash, created_by, created_at) values ($1, 't1898-batch', $2, 'Tuition', 100, 'USD', '2026-12-01', 1, 'x', $3, $4)`, [feeBatch, US, second.partyId, NOW]);
  await db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at, created_at, batch_id) values ($1, $2, $3, 'Tuition', 100, 'USD', 'due', '2026-12-01', $4, $5)`, [feeItem, US, student, NOW, feeBatch]);
  waitingFunding = await fundingAsked();
}, 60_000);
afterAll(async () => db.close());
afterEach(() => {
  onFlag = undefined;
  vi.restoreAllMocks();
});

/** The role gate answered, or the step-up or a later check did: never one of the two refusals of the gate. */
const through = (a: ReturnType<typeof answer>) => expect([a.code === 'FORBIDDEN', a.detail === 'Institution not found'], JSON.stringify(a)).toEqual([false, false]);

describe.each(actions)('$name follows the row as it is', (x) => {
  const allowed = [x.role, ...(x.also ? [x.also] : [])];

  it('refuses a session opened while the person had the role, once the row says staff; nothing is written', async () => {
    for (const held of allowed) {
      await row(me, x.inst, 'staff');
      const before = await written();
      // The same answer as a token without the role.
      expect(answer(await send(me.as[held], x.call(), true))).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      // The role comes first: ahead of the Idempotency-Key, the step-up and the body.
      const { method, url } = x.call();
      expect(answer(await send(me.as[held], { method, url, ...(method === 'GET' ? {} : { body: {} }) }, false, 'short'))).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      expect(await written()).toEqual(before);
    }
  });

  it('answers a removed person as it does today; nothing is written', async () => {
    await row(me, x.inst, undefined);
    const before = await written();
    expect(answer(await send(me.as[x.role], x.call(), true))).toMatchObject(x.gone ? { status: 403, code: 'FORBIDDEN' } : { status: 404, code: 'NOT_FOUND', detail: 'Institution not found' });
    expect(await written()).toEqual(before);
  });

  it('lets a person through once their row has the role, on a session opened while they were staff', async () => {
    for (const held of allowed) {
      await row(me, x.inst, held);
      through(answer(await send(me.as.staff, x.call())));
    }
  });
});

/** Changes the row while the request is under way: at the flag read, or at the step-up check. */
function duringRequest(when: 'flag' | 'stepUp', change: () => Promise<void>): void {
  if (when === 'flag') {
    onFlag = async () => {
      onFlag = undefined;
      await change();
    };
    return;
  }
  const real = app.services.stepUp.isFresh.bind(app.services.stepUp);
  vi.spyOn(app.services.stepUp, 'isFresh').mockImplementationOnce(async (...args) => {
    await change();
    return real(...args);
  });
}

describe('a write that moves or orders money reads the row again before it writes', () => {
  const writes: [string, 'flag' | 'stepUp'][] = [
    ['createFeeItems', 'flag'],
    ['createAllowanceSchedule', 'stepUp'],
    ['stopAllowanceSchedule', 'flag'],
    ['runAllowance', 'stepUp'],
    ['createInstitutionAchPull', 'stepUp'],
    ['createInstitutionPayout', 'stepUp'],
    ['approvePayout', 'stepUp'],
    ['rejectPayout', 'stepUp'],
    ['createInstitutionUsFunding', 'stepUp'],
    ['approveInstitutionUsFunding', 'stepUp'],
    ['cancelInstitutionUsFunding', 'stepUp'],
    ['collectFeeBatchInUs', 'flag'],
  ];

  it.each(writes)('%s: a role changed during the request refuses it, and nothing is ordered', async (name, when) => {
    const x = actions.find((a) => a.name === name)!;
    await row(me, x.inst, 'finance');
    // A funding is asked for with a quote of one's own.
    const q = name === 'createInstitutionUsFunding' ? await send(me.as.finance, { method: 'POST', url: `/institutions/${US}/us-funding/quote`, body: { amount: DOLLAR } }) : undefined;
    const call = q ? { ...x.call(), body: { quoteId: (q.body as { quoteId: string }).quoteId } } : x.call();
    const before = await written();
    duringRequest(when, () => row(me, x.inst, 'staff'));
    expect(answer(await send(me.as.finance, call, true))).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(await written()).toEqual(before);
  });

  it('a run refused after its preview leaves the preview row and nothing else', async () => {
    await row(me, IL, 'finance');
    const call = { ...allowance(), body: { ...(allowance().body as object), date: '2026-11-19' } };
    const [before, seen] = [await written(), await previews()];
    duringRequest('stepUp', () => row(me, IL, 'staff'));
    expect(answer(await send(me.as.finance, call, true))).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(await written()).toEqual(before);
    expect(await previews()).toBe(seen + 1);
  });

  it('a person removed during the request is answered as a removed person', async () => {
    await row(me, IL, 'finance');
    const before = await written();
    duringRequest('flag', () => row(me, IL, undefined));
    expect(answer(await send(me.as.finance, fees()))).toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(await written()).toEqual(before);
  });

  it('the second approval of an allowance run is refused to a person whose row no longer says finance, and is not recorded', async () => {
    const id = uuidv7();
    await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Large', 600000, 'ILS', 'weekly', '[]', $3)`, [id, IL, second.partyId]);
    const call: Call = { method: 'POST', url: `/institutions/${IL}/allowance-runs`, body: { scheduleId: id, date: '2026-11-13', dryRun: false, expected: { memberCount: 1, total: { minor: '600000', currency: 'ILS' } } } };
    await row(second, IL, 'finance');
    expect((await send(second.as.finance, call, true)).body).toMatchObject({ status: 'awaiting_second_approval' });
    await row(me, IL, 'finance');
    const before = await written();
    duringRequest('stepUp', () => row(me, IL, 'staff'));
    expect(answer(await send(me.as.finance, call, true))).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(answer(await send(me.as.finance, call, true))).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(await written()).toEqual(before);
    await row(me, IL, 'finance');
    expect((await send(me.as.staff, call, true)).body).toMatchObject({ status: 'completed' });
  });

  it('finance with the role passes and the order is made', async () => {
    await row(me, IL, 'finance');
    for (const call of [fees(), newSchedule(), allowance()]) expect((await send(me.as.staff, call, true)).status, call.url).toBeLessThan(300);
  });
});

/** The routes that decide on the caller's staff row. A new one is added here and uses `institutionStaff`. */
const READS_THE_ROW = [
  'getMyInstitution', 'importRoster', 'createFeeItems', 'getInstitutionDashboard', 'listCohorts', 'createCohort', 'placeCohortMembers', 'listInstitutionMembers', 'getInstitutionMember',
  'getInstitutionStatement', 'exportInstitutionStatement', 'getInstitutionTeam', 'createStaffInvite', 'updateInstitutionStaff', 'approveStaffGrant', 'createInstitutionUsBanking', 'getInstitutionUsBanking',
  'quoteInstitutionUsFunding', 'createInstitutionUsFunding', 'listInstitutionUsFunding', 'approveInstitutionUsFunding', 'cancelInstitutionUsFunding', 'collectFeeBatchInUs',
  'createWebhookEndpoint', 'listWebhookEndpoints', 'updateWebhookEndpoint', 'deleteWebhookEndpoint', 'listWebhookDeliveries', 'listCollections', 'exportCollections',
  'listAllowanceSchedules', 'createAllowanceSchedule', 'stopAllowanceSchedule', 'listAllowanceRuns', 'runAllowance', 'listInstitutionPayouts', 'createInstitutionPayout', 'getInstitutionPayoutAccount',
  'listInstitutionAchPulls', 'createInstitutionAchPull', 'approvePayout', 'rejectPayout',
];
/** These ask for no institution role on the token and read the row themselves. */
const ROW_ONLY = ['openMemberPerDiem', 'sendMemberFunderLink', 'cancelMemberFunderLink'];

describe('the routes that ask for an institution role', () => {
  it('are exactly the listed ones', async () => {
    await row(me, IL, undefined);
    const query = vi.spyOn(db, 'query');
    const reading: string[] = [];
    for (const r of ROUTES) {
      query.mockClear();
      await send(me.as.every, { method: r.method, url: `${r.path.replace(/\{[^}]+\}/g, IL)}?month=2026-11&format=csv`, ...(r.method === 'GET' ? {} : { body: {} }) }, true);
      if (query.mock.calls.some(([sql]) => String(sql).startsWith('select institution_id, role from org.staff where party_id = $1 and active'))) reading.push(r.operationId);
    }
    expect(reading.sort()).toEqual([...READS_THE_ROW, ...ROW_ONLY].sort());
  }, 60_000);

  const src = join(dirname(fileURLToPath(import.meta.url)), '..');
  const files = () =>
    readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .map((f) => ({ name: relative(src, join(src, f)).replaceAll('\\', '/'), text: readFileSync(join(src, f), 'utf8') }));

  /**
   * Who else may look a party up in org.staff, and how often. None of them decides what the caller may do at an institution: a new place
   * that needs that asks `institutionStaff` (or `staffOf`).
   */
  const BY_PARTY: Record<string, number> = {
    'app.ts': 1, // `staffOf` itself
    'approvals/standing.ts': 2, // whether an approver still holds the role, and the lock on a grant's person, on the decision's transaction
    'admin/institutions.ts': 8, // the console's admins about the person they manage (also whether they are its last admin, T-2155), the shared removal, and the token role that follows the row
    'institutions/application.ts': 1, // whether an applicant already has an institution
    'institutions/team.ts': 4, // invites, and the person a team change is about
    'institutions/staff-deprovision.ts': 2, // the person the directory removed
    'institutions/staff-idp-link.ts': 1, // the person being linked
    'institutions/staff-names.ts': 1, // display names
    'institutions/staff-sso.ts': 2, // whether a sign-in's person is still active
    'wallet/closure-audit.ts': 1, // the closed person's own row, to end it (T-2121)
    'wallet/closure.ts': 1, // whether the person closing holds an admin seat that no one else covers (T-2120)
  };
  it('look a party up in org.staff only in the written places', () => {
    const found: Record<string, number> = {};
    for (const { name, text } of files()) {
      const n = [...text.matchAll(/\borg\.staff\b(?![_.])[^`;]{0,200}?\bparty_id\s*=\s*(?:any\()?\$/g)].length;
      if (n) found[name] = n;
    }
    expect(found).toEqual(BY_PARTY);
  });

  it('ask through institutionStaff: no other code requires an institution role of a token', () => {
    const found: string[] = [];
    for (const { name, text } of files()) {
      if (name === 'http.ts' || name === 'institutions/staff-role.ts') continue;
      // Every role is written out, so a list held in a name cannot carry an institution role past this.
      for (const [, args] of text.matchAll(/\brequireRole\(([^)]*)\)/g)) {
        if (!/^\s*\w+(\s*,\s*'(?!org_)\w+')+\s*$/.test(args!)) found.push(`${name}: requireRole(${args})`);
      }
      for (const [hit] of text.matchAll(/roles\.(includes|some|find|indexOf)\([^\n]*org_[^\n]*/g)) found.push(`${name}: ${hit}`);
    }
    expect(found).toEqual([]);
  });
});
