// TST-PO-002, TST-ADM-002, TST-ADM-005 (T-2164, REQ-PO-002, REQ-ADM-002, REQ-ADM-005): the admin API lists the payouts held as unconfirmed and
// takes the proposal and the two decisions that end one, over dispatch(app) on PGlite with the real migrations. The rules of the end itself are
// in `payout-end.test.ts`. Money is asserted on the ledger, as `bigint`.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { money, Secret, toWire, uuidv7 } from '@zuz/domain';
import { fixedClock, PayoutError, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type PayoutSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { COOL_OFF_MS, runPayout, STRANDED_AFTER_MS, type PayoutSource } from '../payouts/service.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb, verifiedPayoutAccount } from '../test-institution.ts';
import { staffFor, type TestStaff } from '../test-staff.ts';
import { approveOwn } from '../test-approvals.ts';

const IBAN = 'IL620108000000099999999';
const BENEFICIARY = 'Yeshivat Example';
const NOTE = 'tuition of Noa';
const FUNDS = 1_000_000n;
/** Over the cool-off threshold, so the money of a new payee is set aside before it is sent. */
const AMOUNT = 300_000n;

type Body = Record<string, unknown>;
type Res = { status: number; body?: unknown };

let db: TestDatabase;
let app: App;
/** The same database served with payouts off, and by the other market's API. */
let off: App;
let other: App;
let host: SimulatorHost;
let now = new Date('2026-12-22T09:00:00Z');
let n = 0;
let finA: TestStaff;
let finB: TestStaff;
let admin: TestStaff;
let ops: TestStaff;
let support: TestStaff;
let compliance: TestStaff;

const advance = (ms: number) => {
  host.clock.advance(ms);
  now = new Date(now.getTime() + ms);
};
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(now);
const paid = () => ({ outcome: 'paid', reference: 'FT 2026/12-22.7', paidOn: today() });
const NOT_PAID = { outcome: 'not_paid' };
const sim = () => host.simulators.payout as PayoutSimulator;
const transfer = async (key: string) => (await app.services.transfers.byKey(key))!;

type Who = 'member' | 'institution';
interface Party {
  who: Who;
  id: string;
  source: PayoutSource;
  access?: string;
}
interface Sent {
  party: Party;
  key: string;
  id: string;
}

async function party(who: Who = 'member'): Promise<Party> {
  const s = app.services;
  if (who === 'institution') {
    const id = uuidv7();
    const asker = uuidv7();
    await db.query(`insert into org.institution (id, name, market) values ($1, $2, 'IL')`, [id, BENEFICIARY]);
    await decideKyb(db, id);
    await verifiedPayoutAccount(db, id, IBAN, BENEFICIARY);
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [asker, id]);
    const partner = await s.accounts.systemAccount('partner_settlement', 'ILS');
    const own = await s.accounts.institutionAccount(id, 'ILS');
    await s.ledger.post({ idempotencyKey: `t2164-fund-${id}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'ILS', amountMinor: FUNDS }, { accountId: own, currency: 'ILS', amountMinor: -FUNDS }] });
    return { who, id, source: { kind: 'institution', requestedBy: asker, requesterRole: 'finance' } };
  }
  const phone = `+97250192${String(1000 + ++n)}`;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const session = { otpSessionToken: verified.otpSessionToken!, deviceId: `phone-${n}`, deviceName: 'Noa' };
  const first = await s.passkeys.register(session);
  const access = (await s.passkeys.register({ ...session, response: await device.register(first.options!) })).tokens!.accessToken;
  const { partyId } = await s.tokens.verifyAccess(access);
  const partner = await s.accounts.systemAccount('partner_settlement', 'ILS');
  const wallet = await s.accounts.memberAccount(partyId, 'wallet', 'ILS');
  await s.ledger.post({ idempotencyKey: `t2164-fund-${partyId}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'ILS', amountMinor: FUNDS }, { accountId: wallet, currency: 'ILS', amountMinor: -FUNDS }] });
  return { who, id: partyId, source: { kind: 'member' }, access };
}

async function ask(p: Party): Promise<string> {
  const key = `t2164-po-${++n}`;
  await app.services.payouts.request(p.id, { payee: { iban: IBAN, name: BENEFICIARY }, amount: toWire(money(AMOUNT, 'ILS')), reference: NOTE }, key, now, p.source);
  return key;
}
const resume = async (key: string) => {
  const t = await transfer(key);
  return runPayout(app.services.payouts, await app.services.payouts.inputFor(t), key, now);
};

/** A payout that cooled off, then was sent with the rail's answer lost, then met the rail down 31 minutes on: held, with no bank reference. */
async function held(who: Who = 'member'): Promise<Sent> {
  const p = await party(who);
  const key = await ask(p);
  advance(COOL_OFF_MS + 60_000);
  const down = new PayoutError('PROVIDER_UNAVAILABLE', 'rail down');
  const real = sim().createPayout.bind(sim());
  vi.spyOn(sim(), 'createPayout').mockImplementationOnce(async (input, k) => {
    await real(input, k);
    throw down;
  });
  await expect(resume(key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  advance(STRANDED_AFTER_MS + 60_000);
  vi.spyOn(sim(), 'createPayout').mockRejectedValue(down);
  const run = await resume(key);
  vi.restoreAllMocks();
  expect(run.waiting).toBe('review');
  return { party: p, key, id: run.transfer.id };
}

/** Two payouts made at one instant that the bank has, each with its reference recorded, and then held. */
async function heldWithReference(): Promise<Sent[]> {
  const parties = [await party(), await party()];
  const keys = [await ask(parties[0]!), await ask(parties[1]!)];
  advance(COOL_OFF_MS + 60_000);
  const all: Sent[] = [];
  for (const [i, key] of keys.entries()) {
    await resume(key);
    const { id } = await transfer(key);
    await putMarker(db, { kind: 'payout_unconfirmed', subjectId: id, value: 'held' });
    all.push({ party: parties[i]!, key, id });
  }
  return all;
}

interface Opts {
  who?: TestStaff;
  key?: string | undefined;
  stepUp?: boolean;
  api?: App;
}

/** A staff bearer, on a session signed in now: the tests move the clock by days. */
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
const getWith = (headers: Record<string, string>, query = '', api: App = app): Promise<Res> => dispatch(api, { method: 'GET', url: `/v1/admin/payouts/held${query}`, headers, rawBody: '', now });
const list = async (who: TestStaff = finB, query = '', api: App = app) => getWith(await bearer(who), query, api);

const propose = (id: string, body: unknown = paid(), o: Opts = {}) => post(`/admin/payouts/${id}/end-proposals`, body, o);
const approve = (id: string, proposalId: unknown, o: Opts = {}, body: Body = {}) => post(`/admin/payouts/${id}/end-proposals/approve`, { proposalId, ...body }, { who: finB, ...o });
const reject = (id: string, proposalId: unknown, o: Opts = {}, body: Body = {}) => post(`/admin/payouts/${id}/end-proposals/reject`, { proposalId, reason: 'The bank shows another day', ...body }, { who: finB, ...o });

const bodyOf = (r: Res) => r.body as Body;
const answer = (r: Res) => [r.status, bodyOf(r)['code']];
const itemsOf = (r: Res) => bodyOf(r)['items'] as Body[];
const listed = async (id: string, api: App = app) => itemsOf(await list(finB, '?limit=100', api)).find((i) => i['id'] === id);
async function proposed(id: string, body: unknown = paid()): Promise<Body> {
  const r = await propose(id, body);
  expect(r.status).toBe(201);
  return bodyOf(r);
}

const stateOf = async (id: string) => (await app.services.transfers.get(id))!.state;
/** What the payer's own account holds (the accounts are credit-normal). */
async function owns(p: Party): Promise<bigint> {
  const a = app.services.accounts;
  const account = p.who === 'member' ? await a.memberAccount(p.id, 'wallet', 'ILS') : await a.institutionAccount(p.id, 'ILS');
  return -(await app.services.ledger.balance(account, 'ILS'));
}
/** Everything a proposal or a decision can write. */
const written = async () =>
  (
    await db.query<Record<string, number>>(
      `select (select count(*)::int from ops.approval_request) as requests, (select count(*)::int from ops.approval_decision) as decisions,
              (select count(*)::int from audit.entry where action like 'payout_end.%') as audits, (select count(*)::int from ledger.journal) as journals,
              (select count(*)::int from ops.transfer_event) as events, (select count(*)::int from ops.case where status <> 'open') as decided`,
    )
  ).rows[0]!;

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(now.toISOString()) as AdvanceableClock);
  const pair = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const signingKey = await generateSigningKey();
  const options = { db, registry: host.registry, signingKey, issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => now, pii, identity: new PostgresIdentityRepository(db, pii) };
  const flags = (on: boolean) => new StaticFlags(undefined, { 'wallet.enabled': true, 'payouts.nium': on });
  app = createApp({ ...options, market: 'IL', flags: flags(true) });
  off = createApp({ ...options, market: 'IL', flags: flags(false) });
  other = createApp({ ...options, market: 'US', flags: flags(true) });
  const staff = (label: string, roles: string[]) => staffFor(db, label, roles, { key: pair.privateKey, now });
  finA = await staff('finance-a', ['finance']);
  finB = await staff('finance-b', ['finance']);
  admin = await staff('admin-1', ['admin']);
  ops = await staff('ops-1', ['ops']);
  support = await staff('support-1', ['support']);
  compliance = await staff('compliance-1', ['compliance']);
}, 60_000);
afterAll(async () => db.close());
afterEach(() => void vi.restoreAllMocks());

describe('TST-PO-002 TST-ADM-005: the payouts held as unconfirmed, as staff read them (T-2164)', () => {
  it('lists the held ones alone, oldest first, by page, with the reference to ask the bank by and no account number or name', async () => {
    expect((await list()).body).toEqual({ items: [] });
    const member = await held('member');
    const institution = await held('institution');
    // Not held: one that cools off and one that was sent and waits for the bank. Ended: one that was held.
    const cooling = await party();
    const coolingKey = await ask(cooling);
    const ended = await held();
    const p = await proposed(ended.id);
    expect((await approve(ended.id, p['id'])).status).toBe(200);
    const referred = await heldWithReference();
    const sentKey = await ask(await party());
    advance(COOL_OFF_MS + 60_000);
    await resume(sentKey);

    const page = await list();
    expect(page.status).toBe(200);
    expect(page.body).not.toHaveProperty('nextCursor');
    const tied = referred.map((r) => r.id).sort();
    const order = [member.id, institution.id, ...tied];
    expect(itemsOf(page).map((i) => i['id'])).toEqual(order);
    expect(order).not.toContain((await transfer(coolingKey)).id);

    const at = async (s: Sent) => {
      const t = await transfer(s.key);
      const mark = (await db.query<{ at: string | Date }>(`select created_at as at from ops.workflow_marker where kind = 'payout_unconfirmed' and subject_id = $1`, [s.id])).rows[0]!;
      return { createdAt: new Date(t.createdAt).toISOString(), heldAt: new Date(mark.at).toISOString() };
    };
    const item = async (s: Sent) => ({ id: s.id, payerKind: s.party.who, amount: { minor: String(AMOUNT), currency: 'ILS' }, ibanLast4: IBAN.slice(-4), state: 'processing', ...(await at(s)), payoutKey: s.key });
    expect(itemsOf(page)[0]).toEqual(await item(member));
    expect(itemsOf(page)[1]).toEqual(await item(institution));
    // The bank's own id of a payout it answered for is shown with it.
    const bank = (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'transfer' and entity_id = $1`, [tied[0]])).rows[0]!.external_id;
    expect(itemsOf(page)[2]).toEqual({ ...(await item(referred.find((r) => r.id === tied[0])!)), bankReference: bank });

    const walked: unknown[] = [];
    let cursor: string | undefined;
    do {
      const next = await list(finB, `?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      expect(itemsOf(next)).toHaveLength(1);
      walked.push(itemsOf(next)[0]!['id']);
      cursor = bodyOf(next)['nextCursor'] as string | undefined;
    } while (cursor && walked.length <= order.length);
    expect(walked).toEqual(order);
    for (const bad of ['nonsense', Buffer.from('{"at":"2026-12-22","id":"x"}').toString('base64url')]) expect(answer(await list(finB, `?cursor=${bad}`))).toEqual([422, 'VALIDATION_FAILED']);

    const text = JSON.stringify(page.body);
    for (const secret of [IBAN, BENEFICIARY, NOTE]) expect(text).not.toContain(secret);
    // Another market's API lists none of them.
    expect((await list(finB, '', other)).body).toEqual({ items: [] });
  });

  it('reads the last four of an older payout\'s account from its payee reference', async () => {
    const h = await held();
    await db.transaction(async (tx) => {
      // The marker is write-once: a superuser's clean-up leaves the shape an older payout has.
      await tx.query('set local session_replication_role = replica');
      await tx.query(
        `insert into ops.external_ref (entity_type, entity_id, provider, external_id)
         select 'payee', m.subject_id, 'payee', m.value || ':' || m.subject_id from ops.workflow_marker m where m.kind = 'payout_payee' and m.subject_id = $1`,
        [h.id],
      );
      await tx.query(`delete from ops.workflow_marker where kind = 'payout_payee' and subject_id = $1`, [h.id]);
    });
    expect((await listed(h.id))!['ibanLast4']).toBe(IBAN.slice(-4));
  });

  it('shows the open proposal with its proposer, and no rejected or lapsed one', async () => {
    const h = await held();
    const body = paid();
    const p = await proposed(h.id, body);
    const item = (await listed(h.id))!;
    expect(item['proposal']).toEqual(p);
    expect(p).toMatchObject({ payoutId: h.id, outcome: 'paid', reference: body.reference, paidOn: body.paidOn, requestedBy: finA.staffId, approvals: 1, required: 2, status: 'awaiting_second_approval' });
    await reject(h.id, p['id']);
    expect(await listed(h.id)).not.toHaveProperty('proposal');
    await proposed(h.id, NOT_PAID);
    expect((await listed(h.id))!['proposal']).toMatchObject({ outcome: 'not_paid' });
    advance(8 * 86_400_000);
    expect(await listed(h.id)).not.toHaveProperty('proposal');
  });

  it('is for admin, finance and ops: another role, a member and no token are refused', async () => {
    for (const who of [admin, finA, ops]) expect((await list(who)).status).toBe(200);
    for (const who of [support, compliance]) expect(answer(await list(who))).toEqual([403, 'FORBIDDEN']);
    const member = await party();
    expect(answer(await getWith({ authorization: `Bearer ${member.access}` }))).toEqual([403, 'FORBIDDEN']);
    expect(answer(await getWith({}))).toEqual([401, 'UNAUTHENTICATED']);
  });
});

describe('TST-ADM-002 TST-PO-002: finance proposes, another finance member decides (T-2164)', () => {
  it.each([
    ['paid', 'member', 'settled', FUNDS - AMOUNT],
    ['not_paid', 'institution', 'failed', FUNDS],
  ] as const)('%s: propose answers 201 and moves nothing, approve ends the payout, a repeat writes nothing more', async (outcome, who, state, left) => {
    const h = await held(who);
    const before = await written();
    const p = await proposed(h.id, outcome === 'paid' ? paid() : NOT_PAID);
    expect([(await written()).journals, await stateOf(h.id)]).toEqual([before.journals, 'pending']);
    const done = await approve(h.id, p['id']);
    expect([done.status, bodyOf(done)['status'], bodyOf(done)['payoutState']]).toEqual([200, 'approved', state]);
    expect([await stateOf(h.id), await owns(h.party)]).toEqual([state, left]);
    expect(JSON.stringify(done.body)).not.toContain(IBAN);
    const after = await written();
    expect((await approve(h.id, p['id'])).status).toBe(200);
    expect(await written()).toEqual(after);
    expect(await listed(h.id)).toBeUndefined();
  });

  it('reject answers 200 and moves nothing; the payout stays listed', async () => {
    const h = await held();
    const p = await proposed(h.id);
    const before = await written();
    const gone = await reject(h.id, p['id']);
    expect([gone.status, bodyOf(gone)['status'], bodyOf(gone)['payoutState']]).toEqual([200, 'rejected', 'processing']);
    expect([(await written()).journals, await stateOf(h.id)]).toEqual([before.journals, 'pending']);
    expect(await listed(h.id)).toBeDefined();
  });

  it('only finance proposes or decides, the proposer does not decide, and a member is refused', async () => {
    const h = await held();
    const p = await proposed(h.id);
    const member = await party();
    const before = await written();
    for (const who of [admin, ops, support, compliance]) {
      expect(answer(await propose(h.id, paid(), { who }))).toEqual([403, 'FORBIDDEN']);
      expect(answer(await approve(h.id, p['id'], { who }))).toEqual([403, 'FORBIDDEN']);
      expect(answer(await reject(h.id, p['id'], { who }))).toEqual([403, 'FORBIDDEN']);
    }
    for (const path of ['', '/approve', '/reject']) {
      const r = await dispatch(app, { method: 'POST', url: `/v1/admin/payouts/${h.id}/end-proposals${path}`, headers: { authorization: `Bearer ${member.access}`, 'idempotency-key': `idem-${uuidv7()}` }, rawBody: JSON.stringify({ proposalId: p['id'] }), now });
      expect(answer(r)).toEqual([403, 'FORBIDDEN']);
    }
    expect(answer(await approve(h.id, p['id'], { who: finA }))).toEqual([403, 'FORBIDDEN']);
    expect(answer(await reject(h.id, p['id'], { who: finA }))).toEqual([403, 'FORBIDDEN']);
    expect(await written()).toEqual(before);
  });

  it('each of the three calls needs a fresh staff step-up and an Idempotency-Key', async () => {
    const h = await held();
    const p = await proposed(h.id);
    const before = await written();
    for (const call of [(o: Opts) => propose(h.id, paid(), o), (o: Opts) => approve(h.id, p['id'], o), (o: Opts) => reject(h.id, p['id'], o)]) {
      expect(answer(await call({ stepUp: false }))).toEqual([401, 'STEP_UP_REQUIRED']);
      expect(answer(await call({ key: undefined }))).toEqual([422, 'VALIDATION_FAILED']);
    }
    expect(await written()).toEqual(before);
  });

  it('a repeat of a key answers the same proposal; a changed body under it is 409 and writes nothing', async () => {
    const h = await held();
    const body = paid();
    const key = 't2164-same-key';
    const first = await propose(h.id, body, { key });
    expect(first.status).toBe(201);
    const before = await written();
    expect((await propose(h.id, body, { key })).body).toEqual(first.body);
    for (const changed of [NOT_PAID, { ...body, reference: 'another' }]) expect(answer(await propose(h.id, changed, { key }))).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect(await written()).toEqual(before);
  });

  it('an unknown payout or proposal is not found, one of another market too, and a field that is not of the body is refused', async () => {
    const h = await held();
    const p = await proposed(h.id);
    const before = await written();
    for (const id of [uuidv7(), 'nothing']) {
      expect(answer(await propose(id))).toEqual([404, 'NOT_FOUND']);
      expect(answer(await approve(id, p['id']))).toEqual([404, 'NOT_FOUND']);
      expect(answer(await reject(id, p['id']))).toEqual([404, 'NOT_FOUND']);
    }
    expect(answer(await approve(h.id, uuidv7()))).toEqual([404, 'NOT_FOUND']);
    expect(answer(await propose(h.id, paid(), { api: other }))).toEqual([404, 'NOT_FOUND']);
    expect(answer(await approve(h.id, p['id'], { api: other }))).toEqual([404, 'NOT_FOUND']);
    expect(answer(await propose(h.id, { ...paid(), note: 'x' }))).toEqual([422, 'VALIDATION_FAILED']);
    expect(answer(await approve(h.id, p['id'], {}, { outcome: 'not_paid' }))).toEqual([422, 'VALIDATION_FAILED']);
    expect(answer(await reject(h.id, p['id'], {}, { note: 'x' }))).toEqual([422, 'VALIDATION_FAILED']);
    expect(await written()).toEqual(before);
  });

  it('with payouts off, a payout made before is listed and ended', async () => {
    const h = await held();
    const second = await held();
    expect(await off.services.payouts.requireOn().then(() => 'on', (e: { code: string }) => e.code)).toBe('FEATURE_OFF');
    expect(await listed(h.id, off)).toBeDefined();
    const p = await propose(h.id, NOT_PAID, { api: off });
    expect(p.status).toBe(201);
    const done = await approve(h.id, bodyOf(p)['id'], { api: off });
    expect([done.status, bodyOf(done)['payoutState'], await owns(h.party)]).toEqual([200, 'failed', FUNDS]);
    const q = await propose(second.id, paid(), { api: off });
    expect((await reject(second.id, bodyOf(q)['id'], { api: off })).status).toBe(200);
  });
});

describe('one person approves their own proposal outside production (T-2322)', () => {
  it('refused where two people are needed; in staging it ends the payout, and the audit says so', async () => {
    const h = await held();
    const p = await proposed(h.id);
    const own = await approveOwn(app, db, () => approve(h.id, p['id'], { who: finA }));
    expect(own).toMatchObject({ alone: [403, 403, 403], done: { status: 200, body: { status: 'approved', payoutState: 'settled' } }, audited: ['payout_end.approve'] });
  });
});
