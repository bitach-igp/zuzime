// TST-WAL-005, TST-ADM-002 (T-2134, REQ-WAL-005, REQ-ADM-002): finance settles a hand-paid closure refund through the admin API, over dispatch(app)
// on PGlite with the real migrations. Money is asserted on the ledger and the purses, as `bigint`.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { DomainError, money, Secret, uuidv7 } from '@zuz/domain';
import { FundingError, fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { staffFor, type TestStaff } from '../test-staff.ts';
import { refundKey } from '../wallet/closure.ts';
import { runLoad } from '../wallet/loads.ts';
import { approveOwn } from '../test-approvals.ts';

const NOW = new Date('2026-11-02T09:00:00Z');
const DAY = '2026-11-02';

type Body = Record<string, unknown>;
type Res = { status: number; body?: unknown };

let db: TestDatabase;
let app: App;
/** The same database served by the other market's API. */
let other: App;
let host: SimulatorHost;
let finA: TestStaff;
let finB: TestStaff;
let others: TestStaff[];
let phones = 0;
let keys = 0;

const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  const pair = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  const signingKey = await generateSigningKey();
  const options = { db, registry: host.registry, signingKey, issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true }), pii, identity: new PostgresIdentityRepository(db, pii) };
  app = createApp({ ...options, market: 'US' });
  other = createApp({ ...options, market: 'IL' });
  await app.services.rates.publishFromPort('USD/ILS', 3_700_000n, NOW);
  const staff = (label: string, roles: string[]) => staffFor(db, label, roles, { key: pair.privateKey, now: NOW });
  finA = await staff('finance-a', ['finance']);
  finB = await staff('finance-b', ['finance']);
  others = [await staff('ops-1', ['ops']), await staff('support-1', ['support']), await staff('compliance-1', ['compliance']), await staff('admin-1', ['admin'])];
}, 60_000);
afterAll(async () => db.close());
afterEach(() => void vi.restoreAllMocks());

const funding = () => host.simulators.funding;
const close = (party: string) => app.services.closure.close(party, NOW);

interface Member {
  party: string;
  phone: string;
  access: string;
}

async function register(): Promise<Member> {
  const s = app.services;
  const phone = `+1212555${String(8500 + ++phones)}`;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const session = { otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Dana' };
  const first = await s.passkeys.register(session);
  const access = (await s.passkeys.register({ ...session, response: await device.register(first.options!) })).tokens!.accessToken;
  return { party: (await s.tokens.verifyAccess(access)).partyId, phone, access };
}

const load = (party: string, minor: bigint, pm = 'pm_ok') => runLoad(app.services.loads, { payerPartyId: party, memberPartyId: party, method: 'card', amount: money(minor, 'USD'), paymentMethodId: pm }, `t2134-load-${++keys}`, NOW);
const noRefunds = () => vi.spyOn(funding(), 'refund').mockRejectedValue(new FundingError('UNSUPPORTED_METHOD', 'no refunds here'));

interface Waiting extends Member {
  refunds: { id: string; key: string; loadId: string }[];
}

/** A member whose Close met a provider that cannot refund: each load's refund waits to be paid by hand. */
async function waiting(amounts: bigint[] = [3_000n]): Promise<Waiting> {
  const m = await register();
  const loads = [];
  for (const a of amounts) loads.push(await load(m.party, a));
  const spy = noRefunds();
  expect((await close(m.party)).state).toBe('refunding');
  spy.mockRestore();
  const refunds = [];
  for (const l of loads) {
    const key = refundKey(m.party, l.transfer.id);
    refunds.push({ id: (await app.services.transfers.byKey(key))!.id, key, loadId: l.transfer.id });
  }
  return { ...m, refunds };
}

interface Sent {
  who?: TestStaff;
  key?: string | undefined;
  stepUp?: boolean;
  api?: App;
}

async function post(url: string, body: unknown, o: Sent = {}): Promise<Res> {
  const who = o.who ?? finA;
  const api = o.api ?? app;
  const headers: Record<string, string> = { authorization: `Bearer ${await who.token(NOW)}` };
  if (o.stepUp !== false) headers['x-step-up'] = await who.stepUp(api.services.identity, NOW);
  if (!('key' in o) || o.key !== undefined) headers['idempotency-key'] = o.key ?? `idem-${uuidv7()}`;
  return dispatch(api, { method: 'POST', url: `/v1${url}`, headers, rawBody: JSON.stringify(body), now: NOW });
}
async function get(url: string, token: string | undefined, api: App = app): Promise<Res> {
  return dispatch(api, { method: 'GET', url: `/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {}, rawBody: '', now: NOW });
}
const read = async (id: string, who: TestStaff = finB, api: App = app) => get(`/admin/closure-refunds/${id}`, await who.token(NOW), api);

const PAID = { outcome: 'paid', reference: 'FT 2026/11-02.7', paidOn: DAY };
const NOT_PAID = { outcome: 'not_paid' };
const propose = (id: string, body: unknown = PAID, o: Sent = {}) => post(`/admin/closure-refunds/${id}/resolution`, body, o);
const approve = (id: string, proposalId: unknown, o: Sent = {}, body: Body = {}) => post(`/admin/closure-refunds/${id}/resolution/approve`, { proposalId, ...body }, { who: finB, ...o });
const reject = (id: string, proposalId: unknown, o: Sent = {}, body: Body = {}) => post(`/admin/closure-refunds/${id}/resolution/reject`, { proposalId, reason: 'The bank shows another day', ...body }, { who: finB, ...o });

const bodyOf = (r: Res) => r.body as Body;
const answer = (r: Res) => [r.status, bodyOf(r)['code']];
/** The id of a proposal made with `body`. */
async function proposed(id: string, body: unknown = PAID): Promise<string> {
  const r = await propose(id, body);
  expect(r.status).toBe(201);
  return bodyOf(r)['id'] as string;
}
/** Proposed by one and approved by another. */
async function settle(id: string, body: unknown = PAID): Promise<string> {
  const p = await proposed(id, body);
  expect((await approve(id, p)).status).toBe(200);
  return p;
}

const stateOf = async (id: string) => (await app.services.transfers.get(id))!.state;
const statusOf = async (party: string) => (await app.services.identity.findUser(party))!.status;
const purse = async (party: string) => {
  const p = (await app.services.accounts.purses(party)).find((x) => x.currency === 'USD')!;
  return [p.available.minor, p.holds.minor];
};
const steps = async (key: string) =>
  (await db.query<{ step: string }>(`select substr(j.idempotency_key, length(t.idempotency_key) + 2) as step from ledger.journal j join ops.transfer t on t.id = j.transfer_id where t.idempotency_key = $1 order by j.id`, [key])).rows.map((r) => r.step);
/** Everything a proposal or a decision can write. */
const written = async () =>
  (
    await db.query<Record<string, number>>(
      `select (select count(*)::int from ops.approval_request) as requests, (select count(*)::int from ops.approval_decision) as decisions,
              (select count(*)::int from audit.entry) as audits, (select count(*)::int from ledger.journal) as journals,
              (select count(*)::int from ops.transfer_event) as events, (select count(*)::int from ops.case where status <> 'open') as decided`,
    )
  ).rows[0]!;

/** The closing step of the approval did not run: the provider of another part of the account was down. */
const closingFails = () => vi.spyOn(app.services.closure, 'closeByHand').mockRejectedValueOnce(new DomainError('PROVIDER_UNAVAILABLE', 'down'));

/** Money in and out again, so the purses read empty: a journal on the member's wallet that no closure refund made. */
async function spent(party: string): Promise<void> {
  const { accounts, ledger } = app.services;
  const wallet = await accounts.memberAccount(party, 'wallet', 'USD');
  const partner = await accounts.systemAccount('partner_settlement', 'USD');
  for (const sign of [1n, -1n]) {
    await ledger.post({ idempotencyKey: `t2134-used-${++keys}`, kind: 'load', effectiveAt: NOW, postings: [{ accountId: partner, currency: 'USD', amountMinor: 500n * sign }, { accountId: wallet, currency: 'USD', amountMinor: -500n * sign }] });
  }
}

describe('TST-ADM-002: the refund as staff read it (T-2134)', () => {
  it('answers any staff role the refund, its amounts, its state and the open proposal, with no phone and no name', async () => {
    const m = await waiting();
    const r = m.refunds[0]!;
    const bare = await read(r.id);
    expect(bare.status).toBe(200);
    expect(bare.body).toEqual({ id: r.id, partyId: m.party, loadTransferId: r.loadId, amount: { minor: '3000', currency: 'USD' }, sourceAmount: { minor: '3000', currency: 'USD' }, state: 'submitted', waitsByHand: true, createdAt: NOW.toISOString() });
    const p = await proposed(r.id);
    for (const who of [finA, finB, ...others]) {
      const seen = await read(r.id, who);
      expect(seen.status).toBe(200);
      expect(bodyOf(seen)['proposal']).toMatchObject({ id: p, outcome: 'paid', reference: PAID.reference, paidOn: DAY, status: 'awaiting_second_approval', requestedBy: expect.any(String) });
      expect(JSON.stringify(seen.body)).not.toContain(m.phone);
      expect(JSON.stringify(seen.body)).not.toContain('Dana');
    }
    // A proposal that was decided is not the open one.
    await reject(r.id, p);
    expect(bodyOf(await read(r.id))).not.toHaveProperty('proposal');
    await settle(r.id, NOT_PAID);
    expect(bodyOf(await read(r.id))).toMatchObject({ state: 'failed', failureCode: 'NOT_PAID' });
  });

  it('a member and no token are refused; an unknown id, a load and a refund of the other market are not found', async () => {
    const m = await waiting();
    const r = m.refunds[0]!;
    expect(answer(await get(`/admin/closure-refunds/${r.id}`, m.access))).toEqual([403, 'FORBIDDEN']);
    expect(answer(await get(`/admin/closure-refunds/${r.id}`, undefined))).toEqual([401, 'UNAUTHENTICATED']);
    for (const id of [uuidv7(), r.loadId, 'nothing']) expect(answer(await read(id))).toEqual([404, 'NOT_FOUND']);
    expect(answer(await read(r.id, finB, other))).toEqual([404, 'NOT_FOUND']);
    const before = await written();
    expect(answer(await propose(r.id, PAID, { api: other }))).toEqual([404, 'NOT_FOUND']);
    const p = await proposed(r.id);
    const after = await written();
    expect(after.requests).toBe(before.requests! + 1);
    expect(answer(await approve(r.id, p, { api: other }))).toEqual([404, 'NOT_FOUND']);
    expect(answer(await reject(r.id, p, { api: other }))).toEqual([404, 'NOT_FOUND']);
    expect(await written()).toEqual(after);
  });
});

describe('TST-WAL-005: finance proposes, another finance member decides (T-2134)', () => {
  it('propose answers 201, a repeat of its key the same proposal; approve settles; a repeat of the approval writes nothing more', async () => {
    const m = await waiting();
    const r = m.refunds[0]!;
    const first = await propose(r.id, PAID, { key: 't2134-same-key' });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ refundId: r.id, outcome: 'paid', approvals: 1, required: 2, refundState: 'submitted' });
    const before = await written();
    expect((await propose(r.id, PAID, { key: 't2134-same-key' })).body).toEqual(first.body);
    expect(await written()).toEqual(before);
    const p = bodyOf(first)['id'] as string;
    const done = await approve(r.id, p);
    expect([done.status, bodyOf(done)['status'], bodyOf(done)['refundState']]).toEqual([200, 'approved', 'settled']);
    expect([await steps(r.key), await purse(m.party), await statusOf(m.party)]).toEqual([['hold', 'settle'], [0n, 0n], 'closed']);
    const after = await written();
    expect((await approve(r.id, p)).status).toBe(200);
    expect(await written()).toEqual(after);
  });

  it('reject answers 200 and moves nothing; a stale proposal is 409 and the open one stands', async () => {
    const m = await waiting();
    const r = m.refunds[0]!;
    const old = await proposed(r.id);
    const gone = await reject(r.id, old);
    expect([gone.status, bodyOf(gone)['status'], bodyOf(gone)['refundState']]).toEqual([200, 'rejected', 'submitted']);
    const open = await proposed(r.id, NOT_PAID);
    const before = await written();
    expect(answer(await approve(r.id, old))).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect(answer(await reject(r.id, old))).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect(answer(await propose(r.id, PAID))).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect(await written()).toEqual(before);
    expect(bodyOf(await read(r.id))['proposal']).toMatchObject({ id: open });
    expect([await steps(r.key), await purse(m.party)]).toEqual([['hold'], [0n, 3_000n]]);
  });

  it('only finance proposes or decides, and the proposer does not decide', async () => {
    const r = (await waiting()).refunds[0]!;
    const p = await proposed(r.id);
    const before = await written();
    for (const who of others) {
      // One after another: a session holds one step-up at a time.
      expect(answer(await propose(r.id, PAID, { who }))).toEqual([403, 'FORBIDDEN']);
      expect(answer(await approve(r.id, p, { who }))).toEqual([403, 'FORBIDDEN']);
      expect(answer(await reject(r.id, p, { who }))).toEqual([403, 'FORBIDDEN']);
    }
    expect(answer(await approve(r.id, p, { who: finA }))).toEqual([403, 'FORBIDDEN']);
    expect(answer(await reject(r.id, p, { who: finA }))).toEqual([403, 'FORBIDDEN']);
    expect(await written()).toEqual(before);
  });

  it('each of the three calls needs a fresh staff step-up and an Idempotency-Key', async () => {
    const r = (await waiting()).refunds[0]!;
    const p = await proposed(r.id);
    const before = await written();
    for (const call of [(o: Sent) => propose(r.id, PAID, o), (o: Sent) => approve(r.id, p, o), (o: Sent) => reject(r.id, p, o)]) {
      expect(answer(await call({ stepUp: false }))).toEqual([401, 'STEP_UP_REQUIRED']);
      expect(answer(await call({ key: undefined }))).toEqual([422, 'VALIDATION_FAILED']);
    }
    expect(await written()).toEqual(before);
  });

  it('an unknown field is 422, and no answer and no log line carries the reference of a refused body', async () => {
    const r = (await waiting()).refunds[0]!;
    const lines: string[] = [];
    const keep = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
      return true;
    };
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation(keep);
    vi.spyOn(process.stdout, 'write').mockImplementation(keep);
    vi.spyOn(process.stderr, 'write').mockImplementation(keep);
    const reference = 'REFUSED-REF-7731';
    const paid = { ...PAID, reference };
    const before = await written();
    const answers = [
      await propose(r.id, { ...paid, note: reference }),
      await propose(r.id, { ...paid, paidOn: 'soon' }),
      await propose(r.id, paid, { stepUp: false }),
      await propose(r.id, paid, { key: undefined }),
      await propose(r.id, paid, { who: others[0]! }),
      await propose(r.id, paid, { api: other }),
      await propose(uuidv7(), paid),
      await approve(r.id, uuidv7(), {}, { reference }),
      await reject(r.id, uuidv7(), {}, { reference }),
    ];
    expect(answers.map((a) => a.status)).toEqual([422, 422, 401, 422, 403, 404, 404, 422, 422]);
    expect(await written()).toEqual(before);
    const p = await proposed(r.id);
    // Refused while another proposal is open, and an unknown field on a decision of it.
    answers.push(await propose(r.id, paid), await approve(r.id, p, {}, { note: reference }), await reject(r.id, p, {}, { note: reference }));
    expect(answers.slice(-3).map((a) => a.status)).toEqual([409, 422, 422]);
    expect((await app.services.approvals.get(p))!.status).toBe('awaiting_second_approval');
    vi.restoreAllMocks();
    expect(JSON.stringify(answers)).not.toContain(reference);
    expect(lines.join('\n')).not.toContain(reference);
  });
});

describe('TST-WAL-005: a repeat of an old approval leaves an account that was used again open (T-2134)', () => {
  it('a repeat finishes a closing step that did not run while the account was not used since', async () => {
    const m = await waiting();
    const r = m.refunds[0]!;
    const p = await proposed(r.id);
    closingFails();
    expect(answer(await approve(r.id, p))).toEqual([503, 'PROVIDER_UNAVAILABLE']);
    expect([await stateOf(r.id), await statusOf(m.party)]).toEqual(['settled', 'active']);
    expect((await approve(r.id, p)).status).toBe(200);
    expect(await statusOf(m.party)).toBe('closed');
  });

  it.each(['money moved', 'a load was begun'] as const)('%s since the decision: the repeat answers it and the account stays open', async (use) => {
    const m = await waiting();
    const r = m.refunds[0]!;
    const p = await proposed(r.id);
    closingFails();
    await approve(r.id, p);
    if (use === 'money moved') await spent(m.party);
    else await app.services.transfers.create({ idempotencyKey: `t2134-begun-${++keys}`, kind: 'load', toPartyId: m.party, amount: money(500n, 'USD') }, NOW);
    expect(await purse(m.party)).toEqual([0n, 0n]);
    const again = await approve(r.id, p);
    expect([again.status, bodyOf(again)['status']]).toEqual([200, 'approved']);
    expect(await statusOf(m.party)).toBe('active');
  });

  it("the closure's other refunds are no use of the account: the last approval closes it, and so does a repeat of an earlier one", async () => {
    const m = await waiting([5_000n, 2_000n]);
    const [a, b] = m.refunds;
    const first = await settle(a!.id);
    closingFails();
    const second = await proposed(b!.id);
    await approve(b!.id, second);
    expect(await statusOf(m.party)).toBe('active');
    expect((await approve(a!.id, first)).status).toBe(200);
    expect(await statusOf(m.party)).toBe('closed');
  });
});

describe('TST-WAL-005: a refund returned by hand that the provider may still pay is final (T-2134)', () => {
  /** A not_paid refund is approved while the first run still waits for the provider, whose answer arrives after. */
  async function lateAnswer(pm: string, late?: 'failed') {
    const m = await register();
    const l = await load(m.party, 3_000n, pm);
    const key = refundKey(m.party, l.transfer.id);
    const real = funding().refund.bind(funding());
    let calls = 0;
    const provider = vi.spyOn(funding(), 'refund').mockImplementation(async (input, k) => {
      calls += 1;
      if (calls > 1) throw new FundingError('UNSUPPORTED_METHOD', 'no refunds here');
      await close(m.party);
      await settle((await app.services.transfers.byKey(key))!.id, NOT_PAID);
      // A refusal refunds nothing at the provider.
      if (late) return { refundId: `re_late_${k}`, loadId: input.loadId, amount: input.amount, status: late };
      return real(input, k);
    });
    await close(m.party);
    if (late) vi.spyOn(funding(), 'getRefund').mockResolvedValue({ refundId: 're', loadId: 'ld', amount: money(3_000n, 'USD'), status: late });
    return { m, key, id: (await app.services.transfers.byKey(key))!.id, provider };
  }

  it.each([
    ['succeeded', 'pm_ok'],
    ['pending', 'pm_slowrefund'],
  ])('an answer that reads %s: the next close sends nothing further for it', async (_status, pm) => {
    const { m, key, provider } = await lateAnswer(pm);
    provider.mockClear();
    // Past the minute in which a refund that failed is named as the reason.
    const next = await app.services.closure.close(m.party, new Date(NOW.getTime() + 120_000));
    expect(next).toMatchObject({ state: 'blocked', blockedReason: 'NO_REFUND_SOURCE' });
    expect(provider).not.toHaveBeenCalled();
    expect(await app.services.transfers.byKey(`${key}:2`)).toBeUndefined();
    expect([await purse(m.party), await statusOf(m.party)]).toEqual([[3_000n, 0n], 'active']);
  });

  it('an answer that reads failed pays nobody: the next close refunds the load again', async () => {
    const { m, key, provider } = await lateAnswer('pm_ok', 'failed');
    provider.mockRestore();
    await close(m.party);
    expect(await app.services.transfers.byKey(`${key}:2`)).toMatchObject({ state: 'settled' });
    expect([await purse(m.party), await statusOf(m.party)]).toEqual([[0n, 0n], 'closed']);
  });

  it('the reconciliation case of a late answer is on the queue finance reads, and names the transfer', async () => {
    const { id } = await lateAnswer('pm_ok');
    const alerts = await get('/admin/alerts', await finB.token(NOW));
    expect(alerts.status).toBe(200);
    const mine = (bodyOf(alerts)['items'] as Body[]).filter((a) => (a['summary'] as string).includes(id));
    expect(mine).toEqual([expect.objectContaining({ kind: 'recon_break', severity: 'high', status: 'open', summary: expect.stringContaining('refund_ended_by_hand') })]);
  });
});

describe('one person approves their own proposal outside production (T-2322)', () => {
  it('refused where two people are needed; in staging it ends the refund, a repeat finishes it, and the audit says so', async () => {
    const r = (await waiting()).refunds[0]!;
    const p = await proposed(r.id);
    const own = await approveOwn(app, db, () => approve(r.id, p, { who: finA }));
    expect(own).toMatchObject({ alone: [403, 403, 403], done: { status: 200, body: { status: 'approved', refundState: 'settled' } }, audited: ['closure_refund.approve'] });
  });
});
