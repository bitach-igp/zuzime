// TST-WAL-016, TST-ADM-005 (T-2382, REQ-WAL-016, REQ-ADM-005): the admin API lists the per-diem loads that wait for finance and takes the proposal
// and the two decisions that end one, over dispatch(app) on PGlite with the real migrations. The rules of the end itself are in
// `per-diem-topup-end.test.ts`.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountError, MemberAccountSimulator, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type MoveInput, type MoveResult } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { linkRef } from '../ops/external-ref.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { staffFor, type TestStaff } from '../test-staff.ts';
import { TransferService } from '../transfers/service.ts';
import { openReturnedCase } from '../wallet/load-cases.ts';
import { OPEN_SETTLE_MS, PERDIEM_ACCOUNT_REF } from '../wallet/member-accounts.ts';
import { PAYMENT_REF, REJECTION_MARKER } from '../wallet/per-diem-leg.ts';
import { openTopUpCase, PER_DIEM_RAIL, RAIL_MARKER, RETURNED_MARKER, SEND_MARKER, topUpCaseKey, topUpKey, topUpPerDiem } from '../wallet/per-diem-topup.ts';

/** When the top-up was tried, and its case dismissed or its return stored. */
const NOW = new Date('2026-12-28T09:00:00Z');
/** When finance comes to it. */
const AT = new Date(NOW.getTime() + 3_600_000);
const after = (from: Date, ms: number) => new Date(from.getTime() + ms);
const ENDABLE = after(NOW, OPEN_SETTLE_MS).toISOString();
const NET = money(2_400n, 'USD');
const PROVIDER = 'simulator';
const DAY = '2026-12-28';
const PAID = { outcome: 'topup_paid', reference: 'BNK 1234', paidOn: DAY };
const HAND = { outcome: 'paid_by_hand', reference: 'BNK 5678', paidOn: DAY };
const REPAID = { outcome: 'payer_repaid' };
const MEMBER = 'Noa Example';
const INSTITUTION = 'Yeshivat Example';

type Body = Record<string, unknown>;
type Res = { status: number; body?: unknown };

class Bank extends MemberAccountSimulator {
  silent = false;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    if (this.silent) {
      this.silent = false;
      throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'no answer');
    }
    return super.move(input, key);
  }
}

let db: TestDatabase;
let app: App;
/** The same database served with per-diem loads off, and by the other market's API. */
let off: App;
let other: App;
let finA: TestStaff;
let finB: TestStaff;
let admin: TestStaff;
let ops: TestStaff;
let support: TestStaff;
let compliance: TestStaff;
let now = AT;
let phones = 0;
const bank = new Bank();
const homes = new Map<string, string>();
/** Homes and account references: what no answer may hold. */
const secrets: string[] = [MEMBER, INSTITUTION];

type Kind = 'unanswered' | 'refused' | 'marked' | 'absent';
interface World { load: { id: string }; party: string; enrolment: string; createdAt: string }

const deps = () => ({ db, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'wallet.perDiem': true, 'wallet.perDiemLoads': true }), transfers: new TransferService(db), port: bank, provider: PROVIDER, homeOf: async (id: string) => homes.get(id) });

/** A `pending` rail load whose attempt is `kind`, begun at `created`; nothing yet stops a bank call for it. */
async function world(kind: Kind = 'unanswered', created: Date = NOW): Promise<World> {
  const [party, enrolment, institution, home] = [uuidv7(), uuidv7(), uuidv7(), `h:t${randomBytes(6).toString('hex')}`];
  homes.set(institution, home);
  await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'active', $4)`, [party, randomBytes(32), randomBytes(16), created]);
  await db.query(`insert into org.institution (id, name, market) values ($1, $2, 'IL')`, [institution, INSTITUTION]);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, $3, $4, 'active')`, [enrolment, institution, MEMBER, party]);
  const opened = await bank.openAccount({ subjectId: enrolment, homeRef: home, owner: { firstName: 'Noa', lastName: 'Example', email: 'noa@example.test', mobile: '+14155550100' } }, `open-${enrolment}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
  secrets.push(home, opened.accountRef);
  bank.fundHome(home, money(kind === 'refused' ? 1n : 10_000n, 'USD'));
  const transfers = new TransferService(db);
  const load = await transfers.create({ idempotencyKey: `load-${uuidv7()}`, kind: 'load', fromPartyId: party, toPartyId: party, amount: money(2_500n, 'USD') }, created);
  await putMarker(db, { kind: RAIL_MARKER, subjectId: load.id, value: PER_DIEM_RAIL });
  await putMarker(db, { kind: 'load_hosted_enrolment', subjectId: load.id, value: enrolment });
  for (const e of ['submit', 'hold', 'release_hold'] as const) await transfers.apply(load.id, e, created);
  if (kind === 'unanswered') bank.silent = true;
  if (kind === 'unanswered' || kind === 'refused') await topUpPerDiem(deps(), { load, net: NET }, created);
  if (kind === 'marked') await putMarker(db, { kind: SEND_MARKER, subjectId: load.id, seq: 1, value: '2400:0123456789abcdef' });
  return { load, party, enrolment, createdAt: created.toISOString() };
}

const openCase = (w: World) => db.transaction((tx) => openTopUpCase(tx, { loadId: w.load.id, attempt: 1, amount: NET, why: 'provider_unavailable' }, NOW));
const setCase = (w: World, status: string, at: Date | null = NOW) => db.query('update ops.case set status = $2, decided_at = $3 where dedupe_key = $1', [topUpCaseKey(w.load.id), status, at]);
const dismiss = async (w: World, at: Date | null = NOW) => {
  await openCase(w);
  await setCase(w, 'dismissed', at);
};
/** The payment came back, stored `at`; the case of it is opened as the sweep opens it. */
async function comeBack(w: World, at = NOW) {
  await putMarker(db, { kind: RETURNED_MARKER, subjectId: w.load.id, value: 'RETURNED' });
  await db.query('update ops.workflow_marker set created_at = $3 where kind = $1 and subject_id = $2', [RETURNED_MARKER, w.load.id, at]);
  await openReturnedCase(db, (await new TransferService(db).get(w.load.id))!, 'ld-returned', 'RETURNED', 'after_topup', NOW);
}
const attemptId = async (w: World) => (await new TransferService(db).byKey(topUpKey(w.load.id, 1)))!.id;
const stateOf = async (id: string) => (await new TransferService(db).get(id))!.state;

interface Opts {
  who?: TestStaff;
  key?: string | undefined;
  stepUp?: boolean;
  api?: App;
}

async function bearer(who: TestStaff): Promise<Record<string, string>> {
  await who.signIn(now);
  return { authorization: `Bearer ${await who.token(now)}` };
}
async function post(url: string, body: unknown, o: Opts = {}): Promise<Res> {
  const who = o.who ?? finA;
  const api = o.api ?? app;
  const headers = await bearer(who);
  if (o.stepUp !== false) headers['x-step-up'] = await who.stepUp(api.services.identity, now);
  if (!('key' in o) || o.key !== undefined) headers['idempotency-key'] = o.key ?? `idem-${uuidv7()}`;
  return dispatch(api, { method: 'POST', url: `/v1${url}`, headers, rawBody: JSON.stringify(body), now });
}
const getWith = (headers: Record<string, string>, query = '', api: App = app): Promise<Res> => dispatch(api, { method: 'GET', url: `/v1/admin/loads/topup-ends${query}`, headers, rawBody: '', now });
const list = async (who: TestStaff = finB, query = '', api: App = app) => getWith(await bearer(who), query, api);

const propose = (id: string, body: unknown = PAID, o: Opts = {}) => post(`/admin/loads/${id}/topup-end-proposals`, body, o);
const approve = (id: string, proposalId: unknown, o: Opts = {}, body: Body = {}) => post(`/admin/loads/${id}/topup-end-proposals/approve`, { proposalId, ...body }, { who: finB, ...o });
const reject = (id: string, proposalId: unknown, o: Opts = {}, body: Body = {}) => post(`/admin/loads/${id}/topup-end-proposals/reject`, { proposalId, reason: 'The bank shows another day', ...body }, { who: finB, ...o });

const bodyOf = (r: Res) => r.body as Body;
const answer = (r: Res) => [r.status, bodyOf(r)['code']];
const itemsOf = (r: Res) => bodyOf(r)['items'] as Body[];
const listed = async (id: string, api: App = app) => itemsOf(await list(finB, '?limit=100', api)).find((i) => i['id'] === id);
async function proposed(id: string, body: unknown = PAID): Promise<Body> {
  const r = await propose(id, body);
  expect(r.status).toBe(201);
  return bodyOf(r);
}
/** Everything a proposal or a decision can write. */
const written = async () =>
  (
    await db.query<Record<string, number>>(
      `select (select count(*)::int from ops.approval_request) as requests, (select count(*)::int from ops.approval_decision) as decisions,
              (select count(*)::int from audit.entry where action like 'topup_end.%') as audits, (select count(*)::int from ledger.journal) as journals,
              (select count(*)::int from ops.transfer_event) as events, (select count(*)::int from ops.case where status in ('resolved', 'dismissed')) as decided`,
    )
  ).rows[0]!;

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost(fixedClock(AT.toISOString()) as AdvanceableClock);
  const pair = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const signingKey = await generateSigningKey();
  const options = { db, registry: host.registry, signingKey, issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => now, pii, identity: new PostgresIdentityRepository(db, pii) };
  const flags = (on: boolean) => new StaticFlags(undefined, { 'wallet.enabled': true, 'wallet.perDiem': on, 'wallet.perDiemLoads': on });
  app = createApp({ ...options, market: 'IL', flags: flags(true) });
  off = createApp({ ...options, market: 'IL', flags: flags(false) });
  other = createApp({ ...options, market: 'US', flags: flags(true) });
  const staff = (label: string, roles: string[]) => staffFor(db, label, roles, { key: pair.privateKey, now: AT });
  finA = await staff('finance-a', ['finance']);
  finB = await staff('finance-b', ['finance']);
  admin = await staff('admin-1', ['admin']);
  ops = await staff('ops-1', ['ops']);
  support = await staff('support-1', ['support']);
  compliance = await staff('compliance-1', ['compliance']);
}, 60_000);
afterAll(async () => db.close());

async function memberToken(): Promise<string> {
  const s = app.services;
  const phone = `+97250193${String(1000 + ++phones)}`;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const session = { otpSessionToken: verified.otpSessionToken!, deviceId: `phone-${phones}`, deviceName: 'Noa' };
  const first = await s.passkeys.register(session);
  return (await s.passkeys.register({ ...session, response: await device.register(first.options!) })).tokens!.accessToken;
}

const amount = { minor: '2500', currency: 'USD' };
const topUp = { minor: '2400', currency: 'USD' };
const attempt = (w: World, state?: string) => ({ number: 1, ...(state ? { state } : {}), memo: topUpKey(w.load.id, 1) });
const item = (w: World, rest: Body) => ({ id: w.load.id, amount, createdAt: w.createdAt, returned: false, onlyBankCanEnd: false, ...rest });

describe('TST-WAL-016 TST-ADM-005: the per-diem loads that wait for finance, as staff read them (T-2382)', () => {
  it('lists each with what finance reads at the bank, oldest first, by page, and no load for which a bank call can still start', async () => {
    now = AT;
    expect((await list()).body).toEqual({ items: [] });
    const day = (n: number) => after(NOW, n * 60_000 - 86_400_000);

    // Made out of order: the order of the list is the order of the loads' own times.
    const marked = await world('marked', day(5));
    await dismiss(marked);
    const sent = await world('unanswered', day(1));
    await dismiss(sent);
    const came = await world('absent', day(2));
    await comeBack(came);
    const none = await world('absent', day(3));
    await dismiss(none, after(NOW, 60_000));
    const refusedByBank = await world('refused', day(4));
    await dismiss(refusedByBank);
    // Two at one instant, and both a dismissal and a return: the earlier of the two counts.
    const tiedA = await world('unanswered', day(6));
    await dismiss(tiedA, after(NOW, 120_000));
    await comeBack(tiedA);
    const tiedB = await world('unanswered', day(6));
    await comeBack(tiedB, after(NOW, 120_000));
    await dismiss(tiedB);
    // Only the bank ends these: a payment ref, and a refusal not yet applied.
    const ref = await world('unanswered', day(7));
    await dismiss(ref);
    await linkRef(db, { entityType: PAYMENT_REF, entityId: await attemptId(ref), provider: PROVIDER, externalId: `pay-${ref.load.id}` });
    const refusal = await world('unanswered', day(8));
    await dismiss(refusal);
    await putMarker(db, { kind: REJECTION_MARKER, subjectId: await attemptId(refusal), value: 'INSUFFICIENT_FUNDS' });
    const undated = await world('absent', day(9));
    await dismiss(undated, null);

    // Not listed: no case, a case that is open or resolved, a load that is not `pending`, and one on the purse rail.
    const quiet = await world('unanswered', day(0));
    const open = await world('unanswered', day(0));
    await openCase(open);
    const resolved = await world('unanswered', day(0));
    await openCase(resolved);
    await setCase(resolved, 'resolved');
    const ended = await world('unanswered', day(0));
    await dismiss(ended);
    await new TransferService(db).apply(ended.load.id, 'fail', NOW);
    const purse = await new TransferService(db).create({ idempotencyKey: `load-${uuidv7()}`, kind: 'load', fromPartyId: quiet.party, toPartyId: quiet.party, amount: money(2_500n, 'USD') }, day(0));
    for (const e of ['submit', 'hold', 'release_hold'] as const) await new TransferService(db).apply(purse.id, e, day(0));
    await dismiss({ ...quiet, load: purse });

    const page = await list();
    expect(page.status).toBe(200);
    expect(page.body).not.toHaveProperty('nextCursor');
    const tied = [tiedA, tiedB].sort((a, b) => a.load.id.localeCompare(b.load.id));
    const order = [sent, came, none, refusedByBank, marked, ...tied, ref, refusal, undated];
    expect(itemsOf(page).map((i) => i['id'])).toEqual(order.map((w) => w.load.id));
    const both = (w: World) => item(w, { topUp, attempt: attempt(w, 'submitted'), returned: true, returnCode: 'RETURNED', endableFrom: ENDABLE });
    expect(itemsOf(page)).toEqual([
      item(sent, { topUp, attempt: attempt(sent, 'submitted'), endableFrom: ENDABLE }),
      // No attempt and no case: nothing says what the top-up was to send.
      item(came, { returned: true, returnCode: 'RETURNED', endableFrom: ENDABLE }),
      item(none, { topUp, endableFrom: after(NOW, 60_000 + OPEN_SETTLE_MS).toISOString() }),
      item(refusedByBank, { topUp, attempt: attempt(refusedByBank, 'failed'), endableFrom: ENDABLE }),
      item(marked, { topUp, attempt: attempt(marked), endableFrom: ENDABLE }),
      ...tied.map(both),
      item(ref, { topUp, attempt: attempt(ref, 'submitted'), onlyBankCanEnd: true }),
      item(refusal, { topUp, attempt: attempt(refusal, 'submitted'), onlyBankCanEnd: true }),
      item(undated, { topUp }),
    ]);

    const walked: unknown[] = [];
    let cursor: string | undefined;
    do {
      const next = await list(finB, `?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      expect(itemsOf(next)).toHaveLength(1);
      walked.push(itemsOf(next)[0]!['id']);
      cursor = bodyOf(next)['nextCursor'] as string | undefined;
    } while (cursor && walked.length <= order.length);
    expect(walked).toEqual(order.map((w) => w.load.id));
    for (const bad of ['nonsense', Buffer.from('{"at":"2026-12-28","id":"x"}').toString('base64url')]) expect(answer(await list(finB, `?cursor=${bad}`))).toEqual([422, 'VALIDATION_FAILED']);

    const text = JSON.stringify(page.body);
    for (const secret of secrets) expect(text).not.toContain(secret);
    // Another market's API lists none of them.
    expect((await list(finB, '', other)).body).toEqual({ items: [] });
  });

  it('shows the open proposal with its proposer, and no rejected or lapsed one', async () => {
    now = AT;
    const w = await world();
    await dismiss(w);
    const p = await proposed(w.load.id);
    expect(p).toMatchObject({ loadId: w.load.id, ...PAID, attempt: 1, requestedBy: finA.staffId, approvals: 1, required: 2, status: 'awaiting_second_approval', loadState: 'pending' });
    expect((await listed(w.load.id))!['proposal']).toEqual(p);
    await reject(w.load.id, p['id']);
    expect(await listed(w.load.id)).not.toHaveProperty('proposal');
    await proposed(w.load.id, HAND);
    expect((await listed(w.load.id))!['proposal']).toMatchObject({ outcome: 'paid_by_hand' });
    now = after(AT, 8 * 86_400_000);
    expect(await listed(w.load.id)).not.toHaveProperty('proposal');
    now = AT;
  });

  it('is for admin, finance and ops: another role, a member and no token are refused', async () => {
    now = AT;
    for (const who of [admin, finA, ops]) expect((await list(who)).status).toBe(200);
    for (const who of [support, compliance]) expect(answer(await list(who))).toEqual([403, 'FORBIDDEN']);
    expect(answer(await getWith({ authorization: `Bearer ${await memberToken()}` }))).toEqual([403, 'FORBIDDEN']);
    expect(answer(await getWith({}))).toEqual([401, 'UNAUTHENTICATED']);
  });
});

describe('TST-WAL-016 TST-ADM-005: finance proposes, another finance member decides (T-2382)', () => {
  it.each([
    [PAID, 'unanswered', 'settled'],
    [HAND, 'refused', 'settled'],
    [REPAID, 'returned', 'failed'],
  ] as const)('%o: propose answers 201, approve ends the load and takes it off the list, a repeat writes nothing more', async (body, kind, state) => {
    now = AT;
    const w = await world(kind === 'returned' ? 'unanswered' : kind);
    if (kind === 'returned') await comeBack(w);
    else await dismiss(w);
    const before = await written();
    const p = await proposed(w.load.id, body);
    expect([(await written()).events, await stateOf(w.load.id)]).toEqual([before.events, 'pending']);
    const done = await approve(w.load.id, p['id']);
    expect([done.status, bodyOf(done)['status'], bodyOf(done)['loadState']]).toEqual([200, 'approved', state]);
    expect(await stateOf(w.load.id)).toBe(state);
    for (const secret of secrets) expect(JSON.stringify(done.body)).not.toContain(secret);
    const end = await written();
    expect((await approve(w.load.id, p['id'])).status).toBe(200);
    expect(await written()).toEqual(end);
    expect(end.journals).toBe(before.journals);
    expect(await listed(w.load.id)).toBeUndefined();
  });

  it('reject answers 200 and ends nothing; the load stays listed', async () => {
    now = AT;
    const w = await world();
    await dismiss(w);
    const p = await proposed(w.load.id);
    const before = await written();
    const gone = await reject(w.load.id, p['id']);
    expect([gone.status, bodyOf(gone)['status'], bodyOf(gone)['loadState']]).toEqual([200, 'rejected', 'pending']);
    expect((await written()).events).toBe(before.events);
    expect(await listed(w.load.id)).toBeDefined();
  });

  it('a load that cannot be ended yet, or only by the bank, answers 409 with its reason', async () => {
    now = AT;
    const early = await world();
    await dismiss(early, AT);
    const soon = await propose(early.load.id);
    expect([...answer(soon), bodyOf(soon)['reason']]).toEqual([409, 'IDEMPOTENCY_CONFLICT', 'too_soon']);
    const ref = await world();
    await dismiss(ref);
    await linkRef(db, { entityType: PAYMENT_REF, entityId: await attemptId(ref), provider: PROVIDER, externalId: `pay-${ref.load.id}` });
    expect(bodyOf(await propose(ref.load.id))['reason']).toBe('bank_answered');
  });

  it('only finance proposes or decides, the proposer does not decide, and a member is refused', async () => {
    now = AT;
    const w = await world();
    await dismiss(w);
    const p = await proposed(w.load.id);
    const member = await memberToken();
    const before = await written();
    for (const who of [admin, ops, support, compliance]) {
      expect(answer(await propose(w.load.id, PAID, { who }))).toEqual([403, 'FORBIDDEN']);
      expect(answer(await approve(w.load.id, p['id'], { who }))).toEqual([403, 'FORBIDDEN']);
      expect(answer(await reject(w.load.id, p['id'], { who }))).toEqual([403, 'FORBIDDEN']);
    }
    for (const path of ['', '/approve', '/reject']) {
      const r = await dispatch(app, { method: 'POST', url: `/v1/admin/loads/${w.load.id}/topup-end-proposals${path}`, headers: { authorization: `Bearer ${member}`, 'idempotency-key': `idem-${uuidv7()}` }, rawBody: JSON.stringify({ proposalId: p['id'] }), now });
      expect(answer(r)).toEqual([403, 'FORBIDDEN']);
    }
    expect(answer(await approve(w.load.id, p['id'], { who: finA }))).toEqual([403, 'FORBIDDEN']);
    expect(answer(await reject(w.load.id, p['id'], { who: finA }))).toEqual([403, 'FORBIDDEN']);
    expect(await written()).toEqual(before);
  });

  it('each of the three calls needs a fresh staff step-up and an Idempotency-Key', async () => {
    now = AT;
    const w = await world();
    await dismiss(w);
    const p = await proposed(w.load.id);
    const before = await written();
    for (const call of [(o: Opts) => propose(w.load.id, PAID, o), (o: Opts) => approve(w.load.id, p['id'], o), (o: Opts) => reject(w.load.id, p['id'], o)]) {
      expect(answer(await call({ stepUp: false }))).toEqual([401, 'STEP_UP_REQUIRED']);
      expect(answer(await call({ key: undefined }))).toEqual([422, 'VALIDATION_FAILED']);
    }
    expect(await written()).toEqual(before);
  });

  it('a repeat of a key answers the same proposal; a changed body under it is 409 and writes nothing', async () => {
    now = AT;
    const w = await world();
    await dismiss(w);
    const key = 't2382-same-key';
    const first = await propose(w.load.id, PAID, { key });
    expect(first.status).toBe(201);
    const before = await written();
    expect((await propose(w.load.id, PAID, { key })).body).toEqual(first.body);
    for (const changed of [HAND, { ...PAID, reference: 'another' }]) expect(answer(await propose(w.load.id, changed, { key }))).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect(await written()).toEqual(before);
  });

  it('an unknown load or proposal is not found, one of another market too; a load on the purse rail is refused; a refusal quotes nothing sent', async () => {
    now = AT;
    const w = await world();
    await dismiss(w);
    const p = await proposed(w.load.id);
    const purse = await new TransferService(db).create({ idempotencyKey: `load-${uuidv7()}`, kind: 'load', fromPartyId: w.party, toPartyId: w.party, amount: NET }, NOW);
    const before = await written();
    for (const id of [uuidv7(), 'nothing']) {
      expect(answer(await propose(id))).toEqual([404, 'NOT_FOUND']);
      expect(answer(await approve(id, p['id']))).toEqual([404, 'NOT_FOUND']);
      expect(answer(await reject(id, p['id']))).toEqual([404, 'NOT_FOUND']);
    }
    const onPurse = await propose(purse.id);
    expect([...answer(onPurse), bodyOf(onPurse)['reason']]).toEqual([409, 'IDEMPOTENCY_CONFLICT', 'not_per_diem']);
    expect(answer(await approve(purse.id, p['id']))).toEqual([404, 'NOT_FOUND']);
    expect(answer(await reject(purse.id, p['id']))).toEqual([404, 'NOT_FOUND']);
    expect(answer(await approve(w.load.id, uuidv7()))).toEqual([404, 'NOT_FOUND']);
    expect(answer(await propose(w.load.id, PAID, { api: other }))).toEqual([404, 'NOT_FOUND']);
    expect(answer(await approve(w.load.id, p['id'], { api: other }))).toEqual([404, 'NOT_FOUND']);
    const sentText = 'IL620108000000099999999';
    for (const r of [
      await propose(w.load.id, { ...PAID, [sentText]: sentText }),
      await propose(w.load.id, { ...PAID, reference: sentText }),
      await propose(w.load.id, { ...PAID, outcome: sentText }),
      await approve(w.load.id, p['id'], {}, { [sentText]: sentText }),
      await approve(w.load.id, sentText),
      await reject(w.load.id, p['id'], {}, { [sentText]: sentText }),
      await reject(w.load.id, p['id'], {}, { reason: `paid to ${sentText}` }),
    ]) {
      expect(answer(r)).toEqual([422, 'VALIDATION_FAILED']);
      expect(JSON.stringify(r.body)).not.toContain(sentText);
    }
    expect(await written()).toEqual(before);
  });

  it('with per-diem loads off, a load begun before is listed and ended', async () => {
    now = AT;
    const w = await world();
    await dismiss(w);
    const second = await world();
    await dismiss(second);
    expect(await listed(w.load.id, off)).toBeDefined();
    const p = await propose(w.load.id, PAID, { api: off });
    expect(p.status).toBe(201);
    const done = await approve(w.load.id, bodyOf(p)['id'], { api: off });
    expect([done.status, bodyOf(done)['loadState']]).toEqual([200, 'settled']);
    const q = await propose(second.load.id, HAND, { api: off });
    expect((await reject(second.load.id, bodyOf(q)['id'], { api: off })).status).toBe(200);
  });
});
