// T-0312 (REQ-BIL-002, REQ-BIL-003, review F40): starting a membership by hand starts a recurring charge, so POST /memberships
// needs a fresh step-up and the flag; the member is the caller or someone who accepted the caller's invite; a key is its caller's;
// the plan and term are checked before the billing vendor hears of it; and a member's existing membership is not displaced.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeStripe, StripeBillingAdapter } from '@zuz/adapters';
import { money, uuidv7 } from '@zuz/domain';
import { BillingError, BillingSimulator, SIM_OTP_CODE, SimPasskeyDevice, type BillingPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { OpsCases, type CaseActor } from '../admin/cases.ts';
import { CustomerReadModel } from '../admin/customers.ts';
import { sha256Url } from '../crypto/hash.ts';
import { dispatch } from '../server.ts';
import { signedUp } from '../test-accounts.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { StaticFlags } from './capabilities.ts';
import { MembershipService } from './memberships.ts';

let db: TestDatabase;
let app: App;
let off: App;
let host: SimulatorHost;
let billing: BillingPort;
const NOW = new Date('2026-11-10T09:00:00Z');
type Who = { partyId: string; access: string; stepUp: string };
const people: Record<string, Who> = {};

async function person(a: App, phone: string): Promise<Who> {
  const s = a.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `d-${phone}`, deviceName: 'Phone' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `d-${phone}`, deviceName: 'Phone', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  return { partyId: principal.partyId, access, stepUp: (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken };
}

const post = (a: App, who: string, body: unknown, opts: { key?: string; stepUp?: boolean } = {}) =>
  dispatch(a, {
    method: 'POST',
    url: '/v1/memberships',
    headers: { authorization: `Bearer ${people[who]!.access}`, ...(opts.stepUp === false ? {} : { 'x-step-up': people[who]!.stepUp }), ...(opts.key === undefined ? {} : { 'idempotency-key': opts.key }) },
    rawBody: JSON.stringify(body),
    now: NOW,
  });
const ask = (member: string, extra: Record<string, unknown> = {}) => ({ memberPartyId: people[member]!.partyId, planCode: 'demo-club-us', ...extra });
const memberships = async (memberParty: string) => (await db.query(`select 1 from billing.membership where member_party_id = $1`, [memberParty])).rows.length;

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  const base = { db, market: 'US' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW };
  app = createApp({ ...base, registry: host.registry, flags: new StaticFlags(undefined, { 'billing.stripe': true }) });
  billing = host.registry.resolve<BillingPort>('billing', 'US');
  const offHost = new SimulatorHost();
  off = createApp({ ...base, registry: offHost.registry, flags: new StaticFlags(undefined, { 'billing.stripe': false }) });
  let n = 0;
  for (const who of ['ben', 'dana', 'tal', 'eli', 'self', 'gil', 'zed', 'ivy', 'ira', 'uri']) people[who] = await person(app, `+14155550${100 + n++}`);
  people['offBen'] = await person(off, '+14155550199');
  await app.services.plans.ensurePlan('demo-club-us', 'Demo Club US');
  await app.services.plans.createVersion({ planCode: 'demo-club-us', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  // Dana accepted Ben's invite (T-0307): the one stranger Ben may start a membership for.
  await db.query(
    `insert into billing.funder_invite (id, idempotency_key, funder_party_id, member_name, contact_kind, contact, plan_code, plan_version, token_hash, status, expires_at, last_sent_at, member_party_id, created_at)
     values ($1, 'invite-dana-0001', $2, 'Dana', 'phone', '+14155550101', 'demo-club-us', 1, 'hash-dana', 'accepted', $3, $4, $5, $4)`,
    [uuidv7(NOW), people['ben']!.partyId, new Date(NOW.getTime() + 86_400_000), NOW, people['dana']!.partyId],
  );
}, 120_000);
afterAll(async () => db.close());

describe('POST /memberships (T-0312)', () => {
  it('without a fresh step-up it is refused 401 and no membership or charge is created', async () => {
    const create = vi.spyOn(billing, 'createSubscription');
    const r = await post(app, 'ben', ask('dana'), { key: 'ben-dana-nostepup', stepUp: false });
    expect(r.status).toBe(401);
    expect(r.body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect(create).not.toHaveBeenCalled();
    expect(await memberships(people['dana']!.partyId)).toBe(0);
    create.mockRestore();
  });

  it('with billing.stripe off it answers 404 FEATURE_OFF', async () => {
    const r = await post(off, 'offBen', { memberPartyId: people['offBen']!.partyId, planCode: 'demo-club-us' }, { key: 'off-ben-0001' });
    expect(r.status).toBe(404);
    expect(r.body).toMatchObject({ code: 'FEATURE_OFF' });
  });

  it('a stranger as the member is refused 403; the caller and a member who accepted the caller\'s invite are allowed', async () => {
    const create = vi.spyOn(billing, 'createSubscription');
    const stranger = await post(app, 'ben', ask('tal'), { key: 'ben-tal-0001' });
    expect(stranger.status).toBe(403);
    expect(create).not.toHaveBeenCalled();
    expect(await memberships(people['tal']!.partyId)).toBe(0);
    expect((await post(app, 'self', ask('self'), { key: 'self-self-0001' })).status).toBe(201);
    expect((await post(app, 'ben', ask('dana'), { key: 'ben-dana-0001' })).status).toBe(201);
    expect(create).toHaveBeenCalledTimes(2);
    create.mockRestore();
  });

  it('a key another caller used answers 409 and hands back nothing; the owner repeating it gets the same membership', async () => {
    const first = await post(app, 'gil', ask('gil'), { key: 'gil-shared-key-1' });
    expect(first.status).toBe(201);
    const other = await post(app, 'eli', ask('eli'), { key: 'gil-shared-key-1' });
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await memberships(people['eli']!.partyId)).toBe(0);
    const again = await post(app, 'gil', ask('gil'), { key: 'gil-shared-key-1' });
    expect(again.body).toMatchObject({ id: (first.body as { id: string }).id });
  });

  it('an unknown plan or a term outside 1 to 12 answers 422 and the billing vendor is never called', async () => {
    const create = vi.spyOn(billing, 'createSubscription');
    for (const [key, extra] of [['eli-bad-plan-01', { planCode: 'no-such-plan' }], ['eli-term-zero-1', { termMonths: 0 }], ['eli-term-big-01', { termMonths: 13 }], ['eli-term-frac-1', { termMonths: 2.5 }]] as const) {
      expect((await post(app, 'eli', ask('eli', extra), { key })).status).toBe(422);
    }
    expect(create).not.toHaveBeenCalled();
    expect(await memberships(people['eli']!.partyId)).toBe(0);
    create.mockRestore();
  });

  it('a member who already holds a membership is not displaced by another', async () => {
    const create = vi.spyOn(billing, 'createSubscription');
    const r = await post(app, 'ben', ask('dana'), { key: 'ben-dana-0002' });
    expect(r.status).toBe(409);
    expect(create).not.toHaveBeenCalled();
    expect(await memberships(people['dana']!.partyId)).toBe(1);
    create.mockRestore();
  });
});
describe('the database refuses a second open membership for a member (T-0313)', () => {
  it('a second create for a member who holds one is refused before the vendor is called; a cancelled one does not block a new start', async () => {
    const member = people['tal']!.partyId;
    const funder = people['ben']!.partyId;
    const make = (key: string) => app.services.memberships.create({ idempotencyKey: key, memberPartyId: member, funderPartyId: funder, funderEmail: 'ben@example.com', planCode: 'demo-club-us' }, NOW);
    const create = vi.spyOn(billing, 'createSubscription');
    const first = await make('race-key-0001');
    await expect(make('race-key-0002')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await memberships(member)).toBe(1);
    expect(create).toHaveBeenCalledTimes(1);
    // The same key repeated is the same membership, not a conflict.
    expect((await make('race-key-0001')).id).toBe(first.id);
    create.mockRestore();
    await app.services.memberships.setStatus(first.id, 'cancelled', NOW);
    expect((await make('race-key-0003')).id).not.toBe(first.id);
    expect(await memberships(member)).toBe(2);
  });
  it('a request still at the vendor holds the member: another key is 409 and the vendor is not asked for it', async () => {
    const member = people['zed']!.partyId;
    const funder = people['ben']!.partyId;
    const make = (key: string) => app.services.memberships.create({ idempotencyKey: key, memberPartyId: member, funderPartyId: funder, funderEmail: 'ben@example.com', planCode: 'demo-club-us' }, NOW);
    const real = billing.createSubscription.bind(billing);
    const create = vi.spyOn(billing, 'createSubscription').mockImplementationOnce(async (...args) => {
      await expect(make('second-key-0001')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      return real(...args);
    });
    const cancel = vi.spyOn(billing, 'cancel');
    expect((await make('first-key-0001')).status).toBe('active');
    expect(create).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
    expect(await memberships(member)).toBe(1);
    create.mockRestore();
    cancel.mockRestore();
  });
});


// T-0770: the lost-race key. `lostKeys` is the one place that names where it is stored: ops.workflow_marker (claim = the key) since
// T-0770, with rows written before it in ops.external_ref still honoured.
const lostKeys = {
  async count(key: string): Promise<number> {
    return (await db.query<{ n: number }>(`select count(*)::int as n from ops.workflow_marker where kind = 'membership_lost_key' and claim = $1`, [key])).rows[0]!.n;
  },
  async countOld(key: string): Promise<number> {
    return (await db.query<{ n: number }>(`select count(*)::int as n from ops.external_ref where entity_type = 'membership_lost_key' and external_id = $1`, [key])).rows[0]!.n;
  },
  async plant(key: string): Promise<void> {
    await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, claim) values ('membership_lost_key', $1, 0, 'lost', $2)`, [uuidv7(NOW), key]);
  },
  async plantOld(key: string): Promise<void> {
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('membership_lost_key', $1, 'stripe', $2)`, [uuidv7(NOW), key]);
  },
};
const endLost = (key: string, memberParty: string) => (app.services.memberships as unknown as { endLostSubscription(k: string, m: string, s: string, n: Date): Promise<void> }).endLostSubscription(key, memberParty, `sub_${uuidv7(NOW)}`, NOW);

describe('the lost-race key (T-0770)', () => {
  it('T-1766: the orphan case payload holds the error code, else UNKNOWN, and not the message text of the thrown error', async () => {
    const thrown: Array<[Error, string]> = [
      [new BillingError('PROVIDER_UNAVAILABLE', 'The card of Noa Example was not reached'), 'PROVIDER_UNAVAILABLE'],
      [new Error('vendor down'), 'UNKNOWN'],
      [Object.assign(new Error('refused'), { code: 'The card of Noa Example was refused' }), 'UNKNOWN'],
    ];
    for (const [error, reason] of thrown) {
      const cancel = vi.spyOn(billing, 'cancel').mockRejectedValueOnce(error);
      const memberPartyId = people['gil']!.partyId;
      const subscriptionId = `sub_${uuidv7(NOW)}`;
      await (app.services.memberships as unknown as { endLostSubscription(k: string, m: string, s: string, n: Date): Promise<void> }).endLostSubscription(`lost-code-${uuidv7(NOW)}`, memberPartyId, subscriptionId, NOW);
      const opened = (await db.query<{ payload: Record<string, unknown> }>(`select payload from ops.case where dedupe_key = $1`, [`membership-orphan:${subscriptionId}`])).rows;
      expect(opened, reason).toEqual([{ payload: { memberPartyId, subscriptionId, reason } }]);
      cancel.mockRestore();
    }
  });

  it('a key is remembered once however many lost races name it: the first writer wins and the second is quiet', async () => {
    const cancel = vi.spyOn(billing, 'cancel').mockResolvedValue(undefined as never);
    const key = `lost-twice-${uuidv7(NOW)}`;
    await endLost(key, people['gil']!.partyId);
    await endLost(key, people['eli']!.partyId);
    expect(await lostKeys.count(key)).toBe(1);
    expect(await lostKeys.countOld(key)).toBe(0);
    expect(cancel).toHaveBeenCalledTimes(2);
    cancel.mockRestore();
  });

  it('a remembered key is refused before any vendor call, and a key nobody lost is not refused for that reason', async () => {
    const create = vi.spyOn(billing, 'createSubscription');
    const key = `lost-planted-${uuidv7(NOW)}`;
    await lostKeys.plant(key);
    const make = (k: string, member: string) => app.services.memberships.create({ idempotencyKey: k, memberPartyId: people[member]!.partyId, funderPartyId: people['ben']!.partyId, funderEmail: 'ben@example.com', planCode: 'demo-club-us' }, NOW);
    await expect(make(key, 'tal')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining('That request was refused because the member already had a membership') });
    expect(create).not.toHaveBeenCalled();
    const other = await make(`lost-not-planted-${uuidv7(NOW)}`, 'tal').then(() => 'made', (e: unknown) => (e as Error).message);
    expect(other).not.toContain('That request was refused because');
    create.mockRestore();
  });

  const REFUSED = 'That request was refused because the member already had a membership';
  const attempt = async (key: string) => {
    const create = vi.spyOn(billing, 'createSubscription');
    const r = await app.services.memberships.create({ idempotencyKey: key, memberPartyId: people['tal']!.partyId, funderPartyId: people['ben']!.partyId, funderEmail: 'ben@example.com', planCode: 'demo-club-us' }, NOW).then(() => 'made', (e: unknown) => (e as Error).message);
    const calls = create.mock.calls.length;
    create.mockRestore();
    return { refusedAsLost: r.startsWith(REFUSED), vendorCalls: calls };
  };
  it.each([
    ['neither', false, false, false],
    ['the old row only (written before T-0770)', false, true, true],
    ['the new marker only', true, false, true],
    ['both present', true, true, true],
  ])('a retry of a key with %s is refused as lost: %s', async (_name, fresh, old, refusedAsLost) => {
    const key = `lost-combo-${uuidv7(NOW)}`;
    if (fresh) await lostKeys.plant(key);
    if (old) await lostKeys.plantOld(key);
    const r = await attempt(key);
    expect(r.refusedAsLost).toBe(refusedAsLost);
    if (refusedAsLost) expect(r.vendorCalls).toBe(0);
  });

  it('a key already remembered in the old table stays quiet when a lost race names it again: the new marker is written once, never twice', async () => {
    const cancel = vi.spyOn(billing, 'cancel').mockResolvedValue(undefined as never);
    const key = `lost-old-then-new-${uuidv7(NOW)}`;
    await lostKeys.plantOld(key);
    await endLost(key, people['gil']!.partyId);
    await endLost(key, people['eli']!.partyId);
    expect(await lostKeys.count(key)).toBe(1);
    expect(await lostKeys.countOld(key)).toBe(1);
    cancel.mockRestore();
  });
});

describe('the lost-race key against a reference model (T-0770 differential)', () => {
  const isLost = (key: string) => (app.services.memberships as unknown as { isLostKey(k: string): Promise<boolean> }).isLostKey(key);
  it('300 random histories: a key reads as lost iff an old row or a lost race named it, and each lost race writes the new marker at most once', async () => {
    const cancel = vi.spyOn(billing, 'cancel').mockResolvedValue(undefined as never);
    let seed = 0x770;
    const rnd = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed % n; };
    const members = [people['gil']!.partyId, people['eli']!.partyId];
    for (let i = 0; i < 300; i++) {
      const keys = Array.from({ length: 4 }, (_, k) => `diff-lost-${i}-${k}-${uuidv7(NOW)}`);
      const old = new Set<string>();
      for (const k of keys) if (rnd(3) === 0) { old.add(k); await lostKeys.plantOld(k); }
      const lost = new Set<string>();
      for (let o = 0, n = rnd(6); o < n; o++) {
        const k = keys[rnd(4)]!;
        await endLost(k, members[rnd(2)]!);
        lost.add(k);
        for (const q of keys) {
          expect(await isLost(q)).toBe(old.has(q) || lost.has(q));
          expect(await lostKeys.count(q)).toBe(lost.has(q) ? 1 : 0);
          expect(await lostKeys.countOld(q)).toBe(old.has(q) ? 1 : 0);
        }
      }
      for (const q of keys) expect(await isLost(q)).toBe(old.has(q) || lost.has(q));
    }
    cancel.mockRestore();
  }, 120_000);
});

// T-2025 (REQ-BIL-002, REQ-BIL-003): the request is on record before the vendor is asked, so a key is sent with the same parameters every time.
describe('one subscription per request, also after an answer that never came (T-2025)', () => {
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const at = (ms: number) => new Date(NOW.getTime() + ms);
  const party = () => uuidv7(NOW);
  const make = (key: string, member: string, funder: string, now = NOW) =>
    app.services.memberships.create({ idempotencyKey: key, memberPartyId: member, funderPartyId: funder, funderEmail: 'f@example.com', planCode: 'demo-club-us' }, now);
  const sweep = (now: Date) => app.services.memberships.finishUnfinished(now);
  const rows = async (member: string) =>
    (await db.query<{ id: string; status: string; cancelled_at: unknown }>('select id, status, cancelled_at from billing.membership where member_party_id = $1 order by created_at, id', [member])).rows;
  const refs = async (member: string) =>
    (await db.query<{ external_id: string }>(`select x.external_id from billing.membership m join ops.external_ref x on x.entity_type = 'membership' and x.entity_id = m.id where m.member_party_id = $1`, [member])).rows.map((r) => r.external_id);
  const casesFor = async (id: string) => (await db.query<{ kind: string }>('select kind from ops.case where dedupe_key = $1', [`membership-unfinished:${id}`])).rows;
  const callsFor = (spy: { mock: { calls: unknown[][] } }, key: string) => spy.mock.calls.filter((c) => c[1] === key);
  /** The vendor makes the subscription and its answer never arrives. `made` collects what it made. */
  const loseAnswer = () => {
    const real = billing.createSubscription.bind(billing);
    const made: string[] = [];
    const spy = vi.spyOn(billing, 'createSubscription').mockImplementationOnce(async (input, key) => {
      made.push((await real(input, key)).subscriptionId);
      throw new BillingError('PROVIDER_UNAVAILABLE', 'no answer');
    });
    return { spy, made };
  };
  /** A request left unfinished at `now`. */
  async function unfinished(key: string, now = NOW, member = party(), funder = party()) {
    const lost = loseAnswer();
    await expect(make(key, member, funder, now)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    return { ...lost, member, funder, id: (await rows(member)).at(-1)!.id };
  }
  afterEach(() => vi.restoreAllMocks());

  it('the request is on record, with what will be sent, before the vendor is asked', async () => {
    const [member, funder] = [party(), party()];
    const real = billing.createSubscription.bind(billing);
    let seen: unknown;
    vi.spyOn(billing, 'createSubscription').mockImplementationOnce(async (input, key) => {
      seen = (await db.query(`select idempotency_key, funder_party_id, plan_code, plan_version, status, term_months, price_minor::text as price_minor, currency from billing.membership where member_party_id = $1`, [member])).rows;
      expect(input.startedAt).toBe(NOW.toISOString());
      return real(input, key);
    });
    await make('t2025-record-01', member, funder);
    expect(seen).toEqual([{ idempotency_key: 't2025-record-01', funder_party_id: funder, plan_code: 'demo-club-us', plan_version: 1, status: 'incomplete', term_months: 10, price_minor: '4900', currency: 'USD' }]);
  });

  it('a lost answer: the same key an hour later sends identical parameters and ends with one subscription and one active membership', async () => {
    const key = 't2025-lost-0001';
    const u = await unfinished(key);
    expect(await rows(u.member)).toMatchObject([{ status: 'incomplete' }]);
    expect(await refs(u.member)).toEqual([]);
    const done = await make(key, u.member, u.funder, at(HOUR));
    expect(done).toMatchObject({ id: u.id, status: 'active', createdAt: NOW.toISOString() });
    expect(u.spy).toHaveBeenCalledTimes(2);
    expect(u.spy.mock.calls[1]).toEqual(u.spy.mock.calls[0]);
    expect(await refs(u.member)).toEqual(u.made);
    expect(await rows(u.member)).toHaveLength(1);
    // Finished: it answers as before, and the vendor is not asked again.
    expect((await make(key, u.member, u.funder, at(2 * HOUR))).id).toBe(u.id);
    expect(u.spy).toHaveBeenCalledTimes(2);
  });

  it('another key while the request is open is 409 and the vendor is not asked for anything; another funder cannot finish it', async () => {
    const u = await unfinished('t2025-open-0001');
    const customer = vi.spyOn(billing, 'createCustomer');
    await expect(make('t2025-open-0002', u.member, party(), at(HOUR))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(make('t2025-open-0001', u.member, party(), at(HOUR))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(u.spy).toHaveBeenCalledTimes(1);
    expect(customer).not.toHaveBeenCalled();
    expect(await rows(u.member)).toMatchObject([{ status: 'incomplete' }]);
  });

  it('POST /memberships: a lost answer is 503, another key 409, and the same key then 201, also after the plan was asked for differently', async () => {
    const who = people['uri']!.partyId;
    const lost = loseAnswer();
    expect((await post(app, 'uri', ask('uri'), { key: 't2025-http-0001' })).status).toBe(503);
    expect((await post(app, 'uri', ask('uri'), { key: 't2025-http-0002' })).status).toBe(409);
    const done = await post(app, 'uri', ask('uri', { planCode: 'no-such-plan' }), { key: 't2025-http-0001' });
    expect(done.status).toBe(201);
    expect(done.body).toMatchObject({ status: 'active', planCode: 'demo-club-us' });
    expect(lost.spy.mock.calls[1]).toEqual(lost.spy.mock.calls[0]);
    expect(await refs(who)).toEqual(lost.made);
  });

  it.each([
    ['CARD_DECLINED', 'VALIDATION_FAILED'],
    ['UNKNOWN_PLAN', 'NOT_FOUND'],
    ['UNKNOWN_CUSTOMER', 'VALIDATION_FAILED'],
    ['INVALID_REQUEST', 'VALIDATION_FAILED'],
  ] as const)('a definite refusal (%s) leaves no membership a person sees, and a new key starts again', async (code, answer) => {
    const [member, funder, key] = [party(), party(), `t2025-refused-${code}`];
    const create = vi.spyOn(billing, 'createSubscription').mockRejectedValueOnce(new BillingError(code, 'refused'));
    await expect(make(key, member, funder)).rejects.toMatchObject({ code: answer });
    expect(await rows(member)).toMatchObject([{ status: 'cancelled', cancelled_at: null }]);
    const id = (await rows(member))[0]!.id;
    expect(await app.services.memberships.forMember(member)).toBeUndefined();
    expect(await app.services.memberships.get(id)).toBeUndefined();
    expect(await app.services.memberships.forParty(member)).toEqual([]);
    expect(await app.services.memberships.forParty(funder)).toEqual([]);
    // The same key is that refused request: it is not sent again.
    await expect(make(key, member, funder, at(MINUTE))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(create).toHaveBeenCalledTimes(1);
    expect((await make(`${key}-again`, member, funder, at(MINUTE))).status).toBe('active');
  });

  it.each([
    ['an outage or a timeout', new BillingError('PROVIDER_UNAVAILABLE', 'timeout'), { code: 'PROVIDER_UNAVAILABLE' }],
    ['an answer that does not say', new BillingError('INVALID_STATE', 'key in use'), { code: 'PROVIDER_UNAVAILABLE' }],
    ['a failure that is not the vendor\'s', new Error('socket closed'), { message: 'socket closed' }],
  ])('%s keeps the request open', async (name, error, answer) => {
    const [member, funder, key] = [party(), party(), `t2025-open-${name}`];
    vi.spyOn(billing, 'createSubscription').mockRejectedValueOnce(error);
    await expect(make(key, member, funder)).rejects.toMatchObject(answer);
    expect(await rows(member)).toMatchObject([{ status: 'incomplete' }]);
    await expect(make(`${key}-other`, member, funder)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await make(key, member, funder, at(MINUTE))).status).toBe('active');
  });

  it('an unknown plan on a request already on record keeps it open: that answer comes without the vendor being asked', async () => {
    await sweep(at(HOUR));
    const key = 't2025-noplan-01';
    const u = await unfinished(key);
    u.spy.mockRejectedValueOnce(new BillingError('UNKNOWN_PLAN', 'demo-club-us'));
    await expect(make(key, u.member, u.funder, at(MINUTE))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    u.spy.mockRejectedValueOnce(new BillingError('UNKNOWN_PLAN', 'demo-club-us'));
    expect(await sweep(at(3 * MINUTE))).toEqual({ finished: 0, failed: 1, cased: 0 });
    expect(await rows(u.member)).toMatchObject([{ status: 'incomplete' }]);
    await expect(make('t2025-noplan-02', u.member, u.funder, at(HOUR))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await make(key, u.member, u.funder, at(HOUR))).status).toBe('active');
    expect(await refs(u.member)).toEqual(u.made);
  });

  it('a key is its member\'s too: the same funder sending it for another member is 409, finished or not', async () => {
    const [member, funder, other] = [party(), party(), party()];
    await make('t2025-whose-001', member, funder);
    await expect(make('t2025-whose-001', other, funder)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const u = await unfinished('t2025-whose-002');
    await expect(make('t2025-whose-002', other, u.funder, at(MINUTE))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(u.spy).toHaveBeenCalledTimes(1);
    expect(await rows(other)).toEqual([]);
  });

  it('an unfinished request grants nothing: no current membership, list entry, staff view or cancel', async () => {
    const [member, funder] = [party(), party()];
    const earlier = await make('t2025-earlier-01', member, funder, at(-HOUR));
    await app.services.memberships.setStatus(earlier.id, 'cancelled', at(-HOUR));
    const newFunder = party();
    const u = await unfinished('t2025-grant-001', NOW, member, newFunder);
    // The membership that was real stays the one that reads.
    expect(await app.services.memberships.forMember(member)).toMatchObject({ id: earlier.id, status: 'cancelled' });
    expect(await app.services.memberships.get(u.id)).toBeUndefined();
    expect(await app.services.memberships.forParty(newFunder)).toEqual([]);
    expect((await app.services.memberships.forParty(member)).map((m) => m.id)).toEqual([earlier.id]);
    const cancel = vi.spyOn(billing, 'cancel');
    await expect(app.services.memberships.cancel(u.id, newFunder, 't2025-cancel-01')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(cancel).not.toHaveBeenCalled();
    const staff = new CustomerReadModel({ db } as never) as unknown as {
      memberships(p: string): Promise<{ id: string }[]>;
      summary(u: unknown): Promise<{ mode: string }>;
    };
    expect((await staff.memberships(member)).map((m) => m.id)).toEqual([earlier.id]);
    expect(await staff.memberships(newFunder)).toEqual([]);
    expect((await staff.summary({ partyId: newFunder, phone: '+14155550000', status: 'active', createdAt: NOW.toISOString() })).mode).toBe('member');
  });

  it('two calls at once with one key are one membership; two keys for one member at once ask the vendor once', async () => {
    const [member, funder] = [party(), party()];
    const create = vi.spyOn(billing, 'createSubscription');
    const [a, b] = await Promise.all([make('t2025-twice-01', member, funder), make('t2025-twice-01', member, funder)]);
    expect(b.id).toBe(a.id);
    expect(await rows(member)).toHaveLength(1);
    expect(await refs(member)).toHaveLength(1);
    for (const c of create.mock.calls) expect(c).toEqual(create.mock.calls[0]);
    create.mockClear();
    const other = party();
    const results = await Promise.allSettled([make('t2025-keys-001', other, funder), make('t2025-keys-002', other, funder)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(create).toHaveBeenCalledTimes(1);
    expect(await rows(other)).toHaveLength(1);
  });

  it('the same key recorded between this call\'s first look and its check of the member is this request, not another', async () => {
    const [member, funder, key] = [party(), party(), 't2025-between-1'];
    const service = app.services.memberships as unknown as { isLostKey(k: string): Promise<boolean> };
    const real = service.isLostKey.bind(service);
    let first: { id: string } | undefined;
    const looked = vi.spyOn(service, 'isLostKey').mockImplementationOnce(async (k) => {
      first = await make(key, member, funder);
      return real(k);
    });
    expect((await make(key, member, funder)).id).toBe(first!.id);
    expect(looked).toHaveBeenCalledTimes(2);
    expect(await refs(member)).toHaveLength(1);
  });

  it('a subscription answered for a request that was refused meanwhile is ended, its key remembered, and a cancel that fails opens a case', async () => {
    const [member, funder, key] = [party(), party(), 't2025-answered-late'];
    const real = billing.createSubscription.bind(billing);
    let subscriptionId = '';
    const create = vi.spyOn(billing, 'createSubscription').mockImplementationOnce(async (input, k) => {
      create.mockRejectedValueOnce(new BillingError('CARD_DECLINED', 'refused'));
      await expect(make(key, member, funder)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      const s = await real(input, k);
      subscriptionId = s.subscriptionId;
      return s;
    });
    const cancel = vi.spyOn(billing, 'cancel').mockRejectedValueOnce(new Error('vendor down'));
    await expect(make(key, member, funder)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel.mock.calls[0]!.slice(0, 2)).toEqual([subscriptionId, 'now']);
    expect(cancel.mock.calls[0]![2].length).toBeLessThanOrEqual(128);
    expect((await db.query('select 1 from ops.case where dedupe_key = $1', [`membership-orphan:${subscriptionId}`])).rows).toHaveLength(1);
    expect(await lostKeys.count(key)).toBe(1);
    expect(await refs(member)).toEqual([]);
  });

  describe('the sweep', () => {
    it('leaves a request of 2 minutes or less to its caller, and finishes an older one with the parameters first sent', async () => {
      const key = 't2025-sweep-001';
      const u = await unfinished(key);
      await sweep(at(2 * MINUTE));
      expect(callsFor(u.spy, key)).toHaveLength(1);
      const report = await sweep(at(3 * MINUTE));
      expect(report.finished).toBeGreaterThanOrEqual(1);
      expect(callsFor(u.spy, key)).toHaveLength(2);
      expect(callsFor(u.spy, key)[1]).toEqual(callsFor(u.spy, key)[0]);
      expect(await rows(u.member)).toMatchObject([{ status: 'active' }]);
      expect(await refs(u.member)).toEqual(u.made);
    });

    it('sends a request of under 23 hours and never one of 23 hours or more: that opens one case, however often it runs or is asked', async () => {
      await sweep(at(HOUR));
      const young = await unfinished('t2025-young-001');
      young.spy.mockRestore();
      const old = await unfinished('t2025-old-0001', at(-1));
      await sweep(at(23 * HOUR - 1));
      expect(callsFor(old.spy, 't2025-old-0001')).toHaveLength(1);
      expect(await rows(young.member)).toMatchObject([{ status: 'active' }]);
      expect(await casesFor(young.id)).toEqual([]);
      expect(await casesFor(old.id)).toEqual([{ kind: 'membership_orphan_subscription' }]);
      expect((await sweep(at(30 * HOUR))).cased).toBe(0);
      await expect(make('t2025-old-0001', old.member, old.funder, at(30 * HOUR))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      await expect(make('t2025-old-0002', old.member, old.funder, at(30 * HOUR))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(callsFor(old.spy, 't2025-old-0001')).toHaveLength(1);
      expect(await casesFor(old.id)).toHaveLength(1);
      expect(await rows(old.member)).toMatchObject([{ status: 'incomplete' }]);
    });

    it('old requests that already have their case do not keep a later one from getting its own', async () => {
      await sweep(at(30 * HOUR));
      const add = (name: string, n: number, createdAt: Date) =>
        db.query(
          `insert into billing.membership (id, idempotency_key, member_party_id, funder_party_id, plan_code, plan_version, status, term_months, price_minor, currency, created_at, updated_at)
           select gen_random_uuid(), $1 || i, gen_random_uuid(), gen_random_uuid(), 'demo-club-us', 1, 'incomplete', 10, 4900, 'USD', $3::timestamptz, $3::timestamptz from generate_series(1, $2::int) i`,
          [name, n, createdAt],
        );
      await add('t2025-batch-first-', 100, at(HOUR));
      expect((await sweep(at(30 * HOUR))).cased).toBe(100);
      await add('t2025-batch-later-', 1, at(2 * HOUR));
      expect((await sweep(at(30 * HOUR))).cased).toBe(1);
    });

    it('a caller repeating a 23-hour-old request before any sweep opens the case too', async () => {
      const u = await unfinished('t2025-caller-old');
      await expect(make('t2025-caller-old', u.member, u.funder, at(23 * HOUR))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(u.spy).toHaveBeenCalledTimes(1);
      expect(await casesFor(u.id)).toHaveLength(1);
    });

    it('one request that fails does not stop the others; a definite refusal frees the member', async () => {
      await sweep(at(HOUR));
      const first = await unfinished('t2025-many-001', at(0));
      first.spy.mockRestore();
      const second = await unfinished('t2025-many-002', at(1));
      second.spy.mockRestore();
      const third = await unfinished('t2025-many-003', at(2));
      third.spy.mockRestore();
      vi.spyOn(billing, 'createSubscription').mockRejectedValueOnce(new BillingError('PROVIDER_UNAVAILABLE', 'down')).mockRejectedValueOnce(new BillingError('CARD_DECLINED', 'refused'));
      expect(await sweep(at(HOUR))).toEqual({ finished: 1, failed: 2, cased: 0 });
      expect(await rows(first.member)).toMatchObject([{ status: 'incomplete' }]);
      expect(await rows(second.member)).toMatchObject([{ status: 'cancelled', cancelled_at: null }]);
      expect(await rows(third.member)).toMatchObject([{ status: 'active' }]);
      await sweep(at(HOUR));
    });
  });

  // T-2162 (REQ-BIL-002, REQ-ADM-005, TST-BIL-002): finance resolves the case of a request that got no answer in its time.
  describe('finance ends a request that got no answer in its time (T-2162)', () => {
    const LATER = 30 * HOUR;
    const FINANCE: CaseActor = { subject: 'finance-1', partyId: uuidv7(NOW), role: 'finance', roles: ['finance'] };
    const cases = (audit = app.services.audit, memberships = app.services.memberships) => new OpsCases(db, audit, undefined, memberships);
    const caseOf = async (membershipId: string) =>
      (await db.query<{ id: string; status: string }>('select id, status from ops.case where dedupe_key = $1', [`membership-unfinished:${membershipId}`])).rows[0]!;
    const resolve = async (membershipId: string, on = cases()) => on.decide((await caseOf(membershipId)).id, 'resolved', 'Checked at the provider', FINANCE, at(LATER));
    const audited = async (membershipId: string) =>
      (await db.query<{ action: string; actor_role: string; payload: unknown }>('select action, actor_role, payload from audit.entry where subject = $1 order by seq', [(await caseOf(membershipId)).id])).rows;
    /** A request a day old with its case open. `made`: the provider holds its subscription; otherwise the request never reached it. */
    async function stale(key: string, made: boolean) {
      const [member, funder] = [party(), party()];
      let subscriptions: string[] = [];
      if (made) subscriptions = (await unfinished(key, NOW, member, funder)).made;
      else {
        vi.spyOn(billing, 'createSubscription').mockRejectedValueOnce(new BillingError('PROVIDER_UNAVAILABLE', 'no answer'));
        await expect(make(key, member, funder)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      }
      vi.restoreAllMocks();
      await expect(make(key, member, funder, at(23 * HOUR))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      return { key, member, funder, subscriptions, id: (await rows(member))[0]!.id };
    }
    const untouched = async (id: string, member: string) => {
      expect(await rows(member)).toMatchObject([{ status: 'incomplete' }]);
      expect(await refs(member)).toEqual([]);
      expect(await caseOf(id)).toMatchObject({ status: 'open' });
      expect(await audited(id)).toEqual([]);
    };
    const subscription = async (status: 'active' | 'cancelled') => {
      const c = await billing.createCustomer({ partyId: party(), email: 'f@example.com' }, `cus-${uuidv7(NOW)}`);
      const sub = await billing.createSubscription({ customerId: c.customerId, planCode: 'demo-club-us', price: money(4_900n, 'USD'), termMonths: 10, startedAt: NOW.toISOString() }, `sub-${uuidv7(NOW)}`);
      return { ...sub, status };
    };

    it('the provider is read by the payer\'s customer and the request\'s key; with none there the request ends and the member can be given a membership', async () => {
      const u = await stale('t2162-none-0001', false);
      const read = vi.spyOn(billing, 'subscriptionsByKey');
      const create = vi.spyOn(billing, 'createSubscription');
      expect((await resolve(u.id)).status).toBe('resolved');
      expect(read.mock.calls).toEqual([[await app.services.memberships.customerOf(u.funder), u.key]]);
      expect(create).not.toHaveBeenCalled();
      expect(await rows(u.member)).toMatchObject([{ status: 'cancelled', cancelled_at: null }]);
      expect(await refs(u.member)).toEqual([]);
      expect(await app.services.memberships.forMember(u.member)).toBeUndefined();
      expect(await audited(u.id)).toEqual([{ action: 'case.resolved', actor_role: 'finance', payload: { kind: 'membership_orphan_subscription', membershipId: u.id, outcome: 'ended' } }]);
      await expect(make(u.key, u.member, u.funder, at(LATER))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(create).not.toHaveBeenCalled();
      expect((await make('t2162-none-0002', u.member, u.funder, at(LATER))).status).toBe('active');
    });

    it('with one there it is linked and the membership is active; nothing is asked of the provider again', async () => {
      const u = await stale('t2162-one-00001', true);
      const create = vi.spyOn(billing, 'createSubscription');
      const cancel = vi.spyOn(billing, 'cancel');
      await resolve(u.id);
      expect(await rows(u.member)).toMatchObject([{ status: 'active' }]);
      expect(await refs(u.member)).toEqual(u.subscriptions);
      expect(await audited(u.id)).toMatchObject([{ payload: { membershipId: u.id, outcome: 'linked' } }]);
      expect(create).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
      expect((await make(u.key, u.member, u.funder, at(LATER))).id).toBe(u.id);
    });

    it('with more than one the case stays open and the answer says so; with all but one ended there, the live one is linked', async () => {
      const u = await stale('t2162-two-00001', false);
      const [a, b] = [await subscription('active'), await subscription('active')];
      vi.spyOn(billing, 'subscriptionsByKey').mockResolvedValueOnce({ keyed: [a, b], unkeyed: [] });
      await expect(resolve(u.id)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: expect.stringMatching(/more than one subscription.*case stays open/), extra: { reason: 'more_than_one_subscription' } });
      await untouched(u.id, u.member);
      vi.spyOn(billing, 'subscriptionsByKey').mockResolvedValueOnce({ keyed: [{ ...a, status: 'cancelled' }, b], unkeyed: [] });
      await resolve(u.id);
      expect(await refs(u.member)).toEqual([b.subscriptionId]);
    });

    it('a subscription the provider already cancelled is not a subscription: the request ends', async () => {
      const u = await stale('t2162-gone-0001', true);
      await billing.cancel(u.subscriptions[0]!, 'now', 't2162-gone-cancel');
      await resolve(u.id);
      expect(await rows(u.member)).toMatchObject([{ status: 'cancelled', cancelled_at: null }]);
      expect(await refs(u.member)).toEqual([]);
    });

    it('a provider that does not answer leaves the case open and the answer says so', async () => {
      const u = await stale('t2162-down-0001', true);
      vi.spyOn(billing, 'subscriptionsByKey').mockRejectedValueOnce(new BillingError('PROVIDER_UNAVAILABLE', 'timeout'));
      await expect(resolve(u.id)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: expect.stringContaining('the case stays open') });
      await untouched(u.id, u.member);
      await resolve(u.id);
      expect(await refs(u.member)).toEqual(u.subscriptions);
    });

    it('a provider that does not know the payer\'s customer has no subscription of it: the request ends and the member can be given a membership (T-2259)', async () => {
      const u = await stale('t2259-unknown-01', false);
      const elsewhere = new MembershipService(db, app.services.plans, new BillingSimulator());
      expect((await resolve(u.id, cases(app.services.audit, elsewhere))).status).toBe('resolved');
      expect(await rows(u.member)).toMatchObject([{ status: 'cancelled', cancelled_at: null }]);
      expect(await refs(u.member)).toEqual([]);
      expect(await audited(u.id)).toEqual([{ action: 'case.resolved', actor_role: 'finance', payload: { kind: 'membership_orphan_subscription', membershipId: u.id, outcome: 'ended' } }]);
      expect((await make('t2259-unknown-02', u.member, party(), at(LATER))).status).toBe('active');
    });

    it.each(['UNKNOWN_SUBSCRIPTION', 'UNKNOWN_PLAN', 'CARD_DECLINED', 'INVALID_REQUEST', 'BAD_SIGNATURE', 'INVALID_STATE', 'PROVIDER_UNAVAILABLE'] as const)('%s on the read says nothing about what the provider holds: the case stays open (T-2259)', async (code) => {
      const u = await stale(`t2259-read-${code}`, false);
      vi.spyOn(billing, 'subscriptionsByKey').mockRejectedValueOnce(new BillingError(code, 'no'));
      await expect(resolve(u.id)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: expect.stringContaining('the case stays open') });
      await untouched(u.id, u.member);
    });

    it('a request finished before the resolution: the case is resolved and the provider is not read', async () => {
      const u = await stale('t2162-done-0001', false);
      await app.services.memberships.setStatus(u.id, 'active', NOW);
      const read = vi.spyOn(billing, 'subscriptionsByKey');
      expect((await resolve(u.id)).status).toBe('resolved');
      expect(read).not.toHaveBeenCalled();
      expect(await rows(u.member)).toMatchObject([{ status: 'active' }]);
      expect(await audited(u.id)).toMatchObject([{ payload: { outcome: 'finished' } }]);
    });

    it.each(['an empty', 'its own'])('a request a call finishes while the provider is being read, the read giving %s answer: the finished membership stands', async (kind) => {
      const u = await stale(`t2162-meanwhile-${kind}`, false);
      const real = billing.subscriptionsByKey.bind(billing);
      vi.spyOn(billing, 'subscriptionsByKey').mockImplementationOnce(async (customerId, key) => {
        // A call sent within the key's time, answered only now.
        await make(u.key, u.member, u.funder, at(HOUR));
        return kind === 'an empty' ? { keyed: [], unkeyed: [] } : real(customerId, key);
      });
      await resolve(u.id);
      expect(await rows(u.member)).toMatchObject([{ status: 'active' }]);
      expect(await refs(u.member)).toHaveLength(1);
      expect(await audited(u.id)).toMatchObject([{ payload: { outcome: 'finished' } }]);
    });

    it('a call answered after the request ended gets no membership and its subscription is ended', async () => {
      const u = await stale('t2162-late-0001', false);
      const real = billing.createSubscription.bind(billing);
      let subscriptionId = '';
      vi.spyOn(billing, 'createSubscription').mockImplementationOnce(async (input, key) => {
        await resolve(u.id);
        subscriptionId = (await real(input, key)).subscriptionId;
        return (await billing.get(subscriptionId));
      });
      await expect(make(u.key, u.member, u.funder, at(HOUR))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await rows(u.member)).toMatchObject([{ status: 'cancelled' }]);
      expect(await refs(u.member)).toEqual([]);
      expect((await billing.get(subscriptionId)).status).toBe('cancelled');
    });

    it.each([false, true])('the end or the link, the case and the audit entry are one transaction (subscription made: %s)', async (made) => {
      const u = await stale(`t2162-atomic-${made}`, made);
      await expect(resolve(u.id, cases({ record: async () => { throw new Error('audit down'); } } as never))).rejects.toThrow('audit down');
      await untouched(u.id, u.member);
    });

    it('with no membership service the case is not resolved', async () => {
      const u = await stale('t2162-unwired-01', false);
      await expect(resolve(u.id, new OpsCases(db, app.services.audit))).rejects.toThrow('no membership service');
      await untouched(u.id, u.member);
    });

    it('the case is not dismissed: the refusal reads nothing and writes nothing (T-2259)', async () => {
      const u = await stale('t2162-dismiss-01', true);
      const read = vi.spyOn(billing, 'subscriptionsByKey');
      await expect(cases().decide((await caseOf(u.id)).id, 'dismissed', 'Not now', FINANCE, at(LATER))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'request_resolve_only' } });
      expect(read).not.toHaveBeenCalled();
      await untouched(u.id, u.member);
    });

    it('a funder\'s invite: after the request ended it can be cancelled, or accepted again as a new request', async () => {
      const invites = app.services.funderInvites;
      const invited = async (token: string) => {
        const id = uuidv7(NOW);
        await db.query(
          `insert into billing.funder_invite (id, idempotency_key, funder_party_id, member_name, contact_kind, contact, plan_code, plan_version, token_hash, status, expires_at, last_sent_at, created_at)
           values ($1, $2, $3, 'Member', 'phone', $4, 'demo-club-us', 1, $5, 'open', $6, $7, $7)`,
          [id, `invite-${token}`, people['ben']!.partyId, `+1555${token.slice(-7)}`, sha256Url(token), at(3 * 24 * HOUR), NOW],
        );
        const member = party();
        vi.spyOn(billing, 'createSubscription').mockRejectedValueOnce(new BillingError('PROVIDER_UNAVAILABLE', 'no answer'));
        await expect(invites.accept(token, member, NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
        vi.restoreAllMocks();
        const membershipId = (await rows(member))[0]!.id;
        await expect(app.services.memberships.keyFor(`funder-invite:${id}`)).resolves.toBe(`funder-invite:${id}`);
        await expect(make(`funder-invite:${id}`, member, people['ben']!.partyId, at(23 * HOUR))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
        await expect(invites.cancel(people['ben']!.partyId, id, at(LATER))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
        await resolve(membershipId);
        expect((await db.query('select status, membership_id from billing.funder_invite where id = $1', [id])).rows).toEqual([{ status: 'open', membership_id: null }]);
        return { id, member };
      };
      const cancelled = await invited('token-t2162-0000001');
      expect((await invites.cancel(people['ben']!.partyId, cancelled.id, at(LATER))).status).toBe('cancelled');
      const again = await invited('token-t2162-0000002');
      const create = vi.spyOn(billing, 'createSubscription');
      expect((await invites.accept('token-t2162-0000002', again.member, at(LATER))).membership.status).toBe('active');
      expect(create.mock.calls.map((c) => c[1])).toEqual([`funder-invite:${again.id}:2`]);
    });

    it('a request a funder\'s invite made, linked by the resolution, leaves the invite accepted', async () => {
      const [id, member, token] = [uuidv7(NOW), party(), 'token-t2162-0000003'];
      await db.query(
        `insert into billing.funder_invite (id, idempotency_key, funder_party_id, member_name, contact_kind, contact, plan_code, plan_version, token_hash, status, expires_at, last_sent_at, created_at)
         values ($1, $2, $3, 'Member', 'phone', '+15550000003', 'demo-club-us', 1, $4, 'open', $5, $6, $6)`,
        [id, `invite-${token}`, people['ben']!.partyId, sha256Url(token), at(3 * 24 * HOUR), NOW],
      );
      loseAnswer();
      await expect(app.services.funderInvites.accept(token, member, NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      vi.restoreAllMocks();
      await expect(make(`funder-invite:${id}`, member, people['ben']!.partyId, at(23 * HOUR))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      const membershipId = (await rows(member))[0]!.id;
      await resolve(membershipId);
      expect((await db.query('select status, member_party_id, membership_id from billing.funder_invite where id = $1', [id])).rows).toEqual([{ status: 'accepted', member_party_id: member, membership_id: membershipId }]);
    });

    const SETTLED = 23 * HOUR + 30 * MINUTE;
    it('just inside the settling time after the key\'s own it answers 409 with nothing read; from then on it settles', async () => {
      const u = await stale('t2162-settling-1', false);
      const read = vi.spyOn(billing, 'subscriptionsByKey');
      const early = async (ms: number) => cases().decide((await caseOf(u.id)).id, 'resolved', 'Checked', FINANCE, at(ms));
      await expect(early(SETTLED - 1)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'request_settling' } });
      expect(read).not.toHaveBeenCalled();
      await untouched(u.id, u.member);
      expect((await early(SETTLED)).status).toBe('resolved');
      expect(await rows(u.member)).toMatchObject([{ status: 'cancelled' }]);
    });

    it('a live subscription of the payer with no key and no membership keeps the case open; one a membership holds does not', async () => {
      const u = await stale('t2162-unkeyed-01', false);
      const other = await make('t2162-unkeyed-02', party(), u.funder, at(LATER));
      const held = (await refs(other.memberPartyId))[0]!;
      vi.spyOn(billing, 'subscriptionsByKey').mockResolvedValueOnce({ keyed: [], unkeyed: [held, 'sub_unaccounted'] });
      await expect(resolve(u.id)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: expect.stringMatching(/no membership accounts for.*case stays open/), extra: { reason: 'unaccounted_subscription' } });
      await untouched(u.id, u.member);
      vi.spyOn(billing, 'subscriptionsByKey').mockResolvedValueOnce({ keyed: [], unkeyed: [held] });
      await resolve(u.id);
      expect(await rows(u.member)).toMatchObject([{ status: 'cancelled' }]);
    });

    describe('over the Stripe adapter', () => {
      const keys = { secretKey: 'sk_test_fake_key', webhookSecret: 'whsec_fake_signing_secret' };
      let fakes = 0;
      /** A request whose answer was lost, its case open. Each fake's ids start elsewhere: they share one database. */
      async function stripeStale(key: string) {
        const fake = new FakeStripe(keys);
        (fake as unknown as { seq: number }).seq = 500_000 + 10_000 * fakes++;
        const port = new StripeBillingAdapter({ ...keys, planProducts: { 'demo-club-us': 'prod_club' }, fetch: fake.fetch });
        const service = new MembershipService(db, app.services.plans, port);
        const [member, funder] = [party(), party()];
        const customerId = await service.ensureCustomer(funder, 'f@example.com');
        const real = port.createSubscription.bind(port);
        let made = '';
        vi.spyOn(port, 'createSubscription').mockImplementationOnce(async (input, k) => {
          made = (await real(input, k)).subscriptionId;
          throw new BillingError('PROVIDER_UNAVAILABLE', 'no answer');
        });
        const start = (now: Date) => service.create({ idempotencyKey: key, memberPartyId: member, funderPartyId: funder, funderEmail: 'f@example.com', planCode: 'demo-club-us' }, now);
        await expect(start(NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
        const another = (k: string) => real({ customerId, planCode: 'demo-club-us', price: money(4_900n, 'USD'), termMonths: 10, startedAt: NOW.toISOString() }, k);
        await expect(start(at(23 * HOUR))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
        const id = (await rows(member))[0]!.id;
        return { fake, port, member, id, customerId, made, another, settle: () => resolve(id, cases(app.services.audit, service)) };
      }
      /** A subscription made with no metadata at all, as by hand at the provider. */
      const byHand = async (fake: FakeStripe, customer: string) => {
        const body = new URLSearchParams({ customer, 'items[0][price_data][currency]': 'usd', 'items[0][price_data][product]': 'prod_club', 'items[0][price_data][unit_amount]': '4900' }).toString();
        const res = await fake.fetch('https://api.stripe.com/v1/subscriptions', { method: 'POST', headers: { authorization: `Bearer ${keys.secretKey}` }, body });
        return ((await res.json()) as { id: string }).id;
      };

      it('a customer the provider does not know: the request ends (T-2259)', async () => {
        const t = await stripeStale('t2259-stripe-0001');
        const elsewhere = new StripeBillingAdapter({ ...keys, planProducts: { 'demo-club-us': 'prod_club' }, fetch: new FakeStripe(keys).fetch });
        await resolve(t.id, cases(app.services.audit, new MembershipService(db, app.services.plans, elsewhere)));
        expect(await rows(t.member)).toMatchObject([{ status: 'cancelled', cancelled_at: null }]);
        expect(await refs(t.member)).toEqual([]);
        expect(await audited(t.id)).toMatchObject([{ payload: { outcome: 'ended' } }]);
      });

      it('an outage keeps the case open (T-2259)', async () => {
        const t = await stripeStale('t2259-stripe-0002');
        t.fake.outageRequests = 1;
        await expect(t.settle()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
        await untouched(t.id, t.member);
      });

      it('the key is written on the subscription and found again behind a full page of the customer\'s others', async () => {
        const t = await stripeStale('t2162-stripe-0001');
        expect(t.fake.calls.find((c) => c.path === '/v1/subscriptions' && c.idempotencyKey === 't2162-stripe-0001')!.form['metadata']).toMatchObject({ requestKey: 't2162-stripe-0001' });
        for (let i = 0; i < 100; i++) await t.another(`t2162-other-${i}`);
        await t.settle();
        expect(t.fake.calls.filter((c) => c.method === 'GET' && c.path === '/v1/subscriptions')).toHaveLength(2);
        expect(await refs(t.member)).toEqual([t.made]);
      });

      it('a live subscription with no key keeps the case open until it is ended at the provider', async () => {
        const t = await stripeStale('t2162-stripe-0002');
        await t.port.cancel(t.made, 'now', 't2162-stripe-0002-cancel');
        const [hand, expired] = [await byHand(t.fake, t.customerId), await byHand(t.fake, t.customerId)];
        t.fake.expireSubscription(expired);
        await expect(t.settle()).rejects.toMatchObject({ extra: { reason: 'unaccounted_subscription' } });
        await untouched(t.id, t.member);
        await t.fake.fetch(`https://api.stripe.com/v1/subscriptions/${hand}`, { method: 'DELETE', headers: { authorization: `Bearer ${keys.secretKey}` } });
        await t.settle();
        expect(await rows(t.member)).toMatchObject([{ status: 'cancelled' }]);
      });

      it('an incomplete_expired subscription is not live: with the request\'s key it is not linked, and the request ends', async () => {
        const t = await stripeStale('t2162-stripe-0003');
        t.fake.expireSubscription(t.made);
        await t.settle();
        expect(await rows(t.member)).toMatchObject([{ status: 'cancelled' }]);
        expect(await refs(t.member)).toEqual([]);
      });
    });
  });

  describe('a funder\'s invite', () => {
    async function invite(token: string): Promise<string> {
      const id = uuidv7(NOW);
      await db.query(
        `insert into billing.funder_invite (id, idempotency_key, funder_party_id, member_name, contact_kind, contact, plan_code, plan_version, token_hash, status, expires_at, last_sent_at, created_at)
         values ($1, $2, $3, 'Member', 'phone', $4, 'demo-club-us', 1, $5, 'open', $6, $7, $7)`,
        [id, `invite-${token}`, people['ben']!.partyId, `+1555${token.slice(-7)}`, sha256Url(token), at(86_400_000), NOW],
      );
      return id;
    }
    const accept = (who: string, token: string) =>
      dispatch(app, { method: 'POST', url: `/v1/funder-invites/${token}/accept`, headers: { authorization: `Bearer ${people[who]!.access}`, 'idempotency-key': `accept-${who}-${token}` }, rawBody: '', now: NOW });
    const state = async (id: string) => (await db.query<{ status: string; member_party_id: string | null; membership_id: string | null }>('select status, member_party_id, membership_id from billing.funder_invite where id = $1', [id])).rows[0]!;

    it('after a lost answer only the same member finishes it: another is 409 and the vendor is not asked', async () => {
      const token = 'token-t2025-0000001';
      const id = await invite(token);
      const lost = loseAnswer();
      expect((await accept('ivy', token)).status).toBe(503);
      expect((await accept('ira', token)).status).toBe(409);
      expect(lost.spy).toHaveBeenCalledTimes(1);
      expect(await state(id)).toMatchObject({ status: 'open' });
      expect((await accept('ivy', token)).status).toBe(200);
      expect(await refs(people['ivy']!.partyId)).toEqual(lost.made);
      expect(await state(id)).toMatchObject({ status: 'accepted', member_party_id: people['ivy']!.partyId });
    });

    it('a request the sweep finishes leaves its invite accepted by that member', async () => {
      const token = 'token-t2025-0000002';
      const id = await invite(token);
      loseAnswer();
      expect((await accept('ira', token)).status).toBe(503);
      await sweep(at(3 * MINUTE));
      const [m] = await rows(people['ira']!.partyId);
      expect(await state(id)).toEqual({ status: 'accepted', member_party_id: people['ira']!.partyId, membership_id: m!.id });
    });

    const invites = () => app.services.funderInvites;
    const cancelInvite = (id: string) => invites().cancel(people['ben']!.partyId, id, NOW);
    /** Runs `between` after the next acceptance has read the invite and before it records its request. */
    const during = (between: () => Promise<unknown>) => {
      const service = app.services.memberships as unknown as { isLostKey(k: string): Promise<boolean> };
      const real = service.isLostKey.bind(service);
      vi.spyOn(service, 'isLostKey').mockImplementationOnce(async (k) => {
        await between();
        return real(k);
      });
    };

    it('cancelling while the request is unfinished is 409 and the invite stays open; finished, it reads accepted', async () => {
      const token = 'token-t2025-0000004';
      const id = await invite(token);
      const member = party();
      loseAnswer();
      await expect(invites().accept(token, member, NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      await expect(cancelInvite(id)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await state(id)).toMatchObject({ status: 'open' });
      await sweep(at(3 * MINUTE));
      expect(await state(id)).toMatchObject({ status: 'accepted', member_party_id: member });
      await expect(cancelInvite(id)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    });

    it('a request the vendor refused no longer keeps the funder from cancelling', async () => {
      const token = 'token-t2025-0000005';
      const id = await invite(token);
      vi.spyOn(billing, 'createSubscription').mockRejectedValueOnce(new BillingError('CARD_DECLINED', 'refused'));
      await expect(invites().accept(token, party(), NOW)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect((await cancelInvite(id)).status).toBe('cancelled');
    });

    it('an invite cancelled while its acceptance is on the way records no request and asks the vendor for nothing', async () => {
      const token = 'token-t2025-0000006';
      const id = await invite(token);
      const member = party();
      const create = vi.spyOn(billing, 'createSubscription');
      during(() => cancelInvite(id));
      await expect(invites().accept(token, member, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(create).not.toHaveBeenCalled();
      expect(await rows(member)).toEqual([]);
      expect(await state(id)).toMatchObject({ status: 'cancelled' });
    });

    it.each([
      ['finished', '7'],
      ['unfinished', '8'],
    ])('a second member accepting at once, the first request %s, is 409 and gets no membership', async (kind, n) => {
      const token = `token-t2025-000000${n}`;
      const id = await invite(token);
      const [first, second] = [party(), party()];
      if (kind === 'unfinished') loseAnswer();
      during(() => invites().accept(token, first, NOW).catch(() => undefined));
      await expect(invites().accept(token, second, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await rows(second)).toEqual([]);
      expect(await rows(first)).toMatchObject([{ status: kind === 'finished' ? 'active' : 'incomplete' }]);
      expect((await state(id)).member_party_id).toBe(kind === 'finished' ? first : null);
    });

    it('the same member accepting twice at once gets the one membership both times', async () => {
      const token = 'token-t2025-0000009';
      await invite(token);
      const member = party();
      let inner = '';
      during(async () => void (inner = (await invites().accept(token, member, NOW)).membership.id));
      expect((await invites().accept(token, member, NOW)).membership.id).toBe(inner);
      expect(await refs(member)).toHaveLength(1);
    });

    it('a declined card leaves the invite open and the next acceptance is a new request', async () => {
      const token = 'token-t2025-0000003';
      const id = await invite(token);
      const create = vi.spyOn(billing, 'createSubscription').mockRejectedValueOnce(new BillingError('CARD_DECLINED', 'refused')).mockRejectedValueOnce(new BillingError('CARD_DECLINED', 'refused'));
      const member = await signedUp(app.services.identity, party());
      people['fresh'] = { partyId: member, access: (await app.services.tokens.issue({ partyId: member, roles: ['member'], deviceId: 'd-t2025' })).accessToken, stepUp: '' };
      expect((await accept('fresh', token)).status).toBe(422);
      expect((await accept('fresh', token)).status).toBe(422);
      expect(await state(id)).toMatchObject({ status: 'open' });
      expect((await accept('fresh', token)).status).toBe(200);
      expect(create.mock.calls.map((c) => c[1])).toEqual([`funder-invite:${id}`, `funder-invite:${id}:2`, `funder-invite:${id}:3`]);
      expect(await refs(member)).toHaveLength(1);
      expect(await state(id)).toMatchObject({ status: 'accepted', member_party_id: member });
    });
  });
});

// T-2161 (REQ-BIL-002, REQ-BIL-003): an answer of 401, 403 or 409 decides nothing about the request. The Stripe adapter runs here, over the fake.
describe('an answer that decides nothing leaves the request open (T-2161)', () => {
  const keys = { secretKey: 'sk_test_fake_key', webhookSecret: 'whsec_fake_signing_secret' };
  // One fake for the block: its ids do not start over, and the database holds each once.
  const fake = new FakeStripe(keys);
  function stripe() {
    const port = new StripeBillingAdapter({ ...keys, planProducts: { 'demo-club-us': 'prod_club' }, fetch: fake.fetch });
    const service = new MembershipService(db, app.services.plans, port);
    const [member, funder] = [uuidv7(NOW), uuidv7(NOW)];
    const make = (key: string, funderEmail = 'f@example.com') => service.create({ idempotencyKey: key, memberPartyId: member, funderPartyId: funder, funderEmail, planCode: 'demo-club-us' }, NOW);
    const sent = (key: string) => fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/subscriptions' && c.idempotencyKey?.startsWith(key)).map((c) => c.idempotencyKey);
    const statuses = async () => (await db.query<{ status: string }>('select status from billing.membership where member_party_id = $1 order by status', [member])).rows.map((r) => r.status);
    const refs = async () => (await db.query(`select 1 from billing.membership m join ops.external_ref x on x.entity_type = 'membership' and x.entity_id = m.id where m.member_party_id = $1`, [member])).rows.length;
    return { fake, service, funder, make, sent, statuses, refs };
  }
  const answers = [
    [401, 'api_key_invalid'],
    [403, undefined],
    [409, 'idempotency_key_in_use'],
  ] as const;

  it.each(answers)('%s and then a good answer: one membership, one subscription, one key', async (status, code) => {
    const t = stripe();
    const key = `t2161-sub-${status}`;
    await t.service.ensureCustomer(t.funder, 'f@example.com');
    t.fake.answerNext('POST', status, 'invalid_request_error', code);
    await expect(t.make(key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await t.statuses()).toEqual(['incomplete']);
    await expect(t.make(`${key}-other`)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await t.make(key)).status).toBe('active');
    expect(await t.statuses()).toEqual(['active']);
    expect(await t.refs()).toBe(1);
    expect(t.sent(key)).toEqual([key, key]);
  });

  it.each(answers)('%s on the customer or on a cancel is 503, and the same key then gets through', async (status, code) => {
    const t = stripe();
    const key = `t2161-cus-${status}`;
    t.fake.answerNext('POST', status, 'invalid_request_error', code);
    await expect(t.make(key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await t.statuses()).toEqual([]);
    const made = await t.make(key);
    expect(made.status).toBe('active');
    t.fake.answerNext('POST', status, 'invalid_request_error', code);
    await expect(t.service.cancel(made.id, t.funder, `${key}-cancel`)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await t.service.cancel(made.id, t.funder, `${key}-cancel`)).cancelAt).toBeTruthy();
  });

  it.each([
    ['a declined card', 402, 'card_error', 'card_declined', 'VALIDATION_FAILED'],
    ['an unknown customer', 404, 'invalid_request_error', 'resource_missing', 'VALIDATION_FAILED'],
    ['a request the vendor will not run', 400, 'invalid_request_error', 'parameter_invalid', 'VALIDATION_FAILED'],
  ] as const)('a definite refusal (%s) frees the member', async (name, status, type, code, answer) => {
    const t = stripe();
    const key = `t2161-refused-${status}`;
    await t.service.ensureCustomer(t.funder, 'f@example.com');
    t.fake.answerNext('POST', status, type, code);
    await expect(t.make(key), name).rejects.toMatchObject({ code: answer });
    expect(await t.statuses()).toEqual(['cancelled']);
    expect((await t.make(`${key}-again`)).status).toBe('active');
    expect(await t.refs()).toBe(1);
  });
});
