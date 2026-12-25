// TST-WAL-007 the funder's household (T-0534, REQ-WAL-007): Ben funds Dana, who holds $500.00 and last spent $12.00 at
// a café in Israel, and has invited Avi. Ben's household lists Dana with her balances and that spend, and Avi as
// invited. Past-due still shows Dana's balance (dunning never freezes money already loaded). Ben asking for another
// household id, Dana's or Tal's, answers 404, as does Dana asking for Ben's; a member Ben no longer funds drops out.
// With wallet.enabled off, FEATURE_OFF.
//
// TST-WAL-009 the household reads a card spend as the member's own rows do (T-1891): the amount charged once cleared
// (late, after a release, included), the amount held until then, nothing for one released and never cleared, each in
// the month it was authorised.
//
// TST-WAL-009 a funder reads that a member's send is waiting, done or returned (T-1748), and never the other member, the
// note, the transfer or the time a hold ends.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { Household, MemberActivity } from './household.ts';
import type { MemberTransaction } from './transactions.ts';
import { runSend } from '../p2p/send.ts';
import { signedUp } from '../test-accounts.ts';

let db: TestDatabase;
let app: App;
let off: App;
let sim: SimulatorHost;
const NOW = new Date('2026-11-10T09:00:00Z');
const people: Record<string, { partyId: string; token: string }> = {};

const household = (who: string, id: string, a: App = app) => dispatch(a, { method: 'GET', url: `/v1/households/${id}`, headers: { authorization: `Bearer ${people[who]!.token}` }, rawBody: '', now: NOW });
const party = (who: string) => people[who]!.partyId;

beforeAll(async () => {
  db = await createTestDatabase();
  sim = new SimulatorHost();
  const opts = { db, registry: sim.registry, market: 'US' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW };
  app = createApp({ ...opts, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'billing.stripe': true }) });
  off = createApp({ ...opts, identity: app.services.identity, flags: new StaticFlags(undefined, { 'wallet.enabled': false }) });
  for (const who of ['ben', 'tal', 'dana', 'noa']) {
    const partyId = uuidv7(NOW);
    people[who] = { partyId, token: (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, partyId), deviceId: 'phone', roles: ['member'] })).accessToken };
  }
  await app.services.displayNames.set(party('dana'), { firstName: 'Dana', lastName: 'Example' }, NOW);
  await app.services.displayNames.set(party('noa'), { firstName: 'Noa', lastName: 'Example' }, NOW);
  await app.services.plans.ensurePlan('demo-club-us', 'Demo Club US');
  await app.services.plans.createVersion({ planCode: 'demo-club-us', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  for (const [funder, member] of [['ben', 'dana'], ['ben', 'noa'], ['tal', 'tal']] as const) {
    await app.services.memberships.create({ idempotencyKey: `seed-${funder}-${member}`, memberPartyId: party(member), funderPartyId: party(funder), funderEmail: `${funder}@example.com`, planCode: 'demo-club-us' }, NOW);
  }
  // Dana's purse: $500.00 loaded, then a $12.00 card authorisation at a café in Israel, as the ledger records them.
  const wallet = await app.services.accounts.memberAccount(party('dana'), 'wallet', 'USD');
  const pending = await app.services.accounts.memberAccount(party('dana'), 'pending', 'USD');
  await app.services.ledger.post({ idempotencyKey: 'test-dana-load', kind: 'load', effectiveAt: NOW, postings: [{ accountId: await app.services.accounts.systemAccount('partner_settlement', 'USD'), currency: 'USD', amountMinor: 51_200n }, { accountId: wallet, currency: 'USD', amountMinor: -51_200n }] });
  await app.services.ledger.post({ idempotencyKey: 'test-dana-auth', kind: 'auth_hold', effectiveAt: NOW, postings: [{ accountId: wallet, currency: 'USD', amountMinor: 1_200n }, { accountId: pending, currency: 'USD', amountMinor: -1_200n }], metadata: { cardId: 'card-1', authId: 'auth-1', mcc: '5814', country: 'IL' } });
  // Ben has also invited Avi, who has not accepted yet.
  await db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ('kyc-ben', $1, 'T1', 'US', 'simulator', 'approved', $2, $2::timestamptz + interval '1 day', $2)`, [party('ben'), NOW]);
  await app.services.funderInvites.create(party('ben'), { memberName: 'Avi Example', phone: '+15555550102', planCode: 'demo-club-us' }, 'ben-invites-avi', NOW);
}, 60_000);
afterAll(async () => db.close());

describe("the funder's household (TST-WAL-007, T-0534)", () => {
  it('lists each member Ben funds with balances and last spend, and Avi as invited', async () => {
    const r = await household('ben', party('ben'));
    expect(r.status).toBe(200);
    const h = r.body as Household;
    expect(h).toMatchObject({ id: party('ben'), funderId: party('ben') });
    expect(h.members.map((m) => m.displayName)).toEqual(['Dana E.', 'Noa E.']);
    expect(h.members[0]).toMatchObject({
      partyId: party('dana'),
      membershipStatus: 'active',
      planCode: 'demo-club-us',
      balances: expect.arrayContaining([{ minor: '50000', currency: 'USD' }]),
      lastSpend: { amount: { minor: '1200', currency: 'USD' }, at: NOW.toISOString(), mcc: '5814', country: 'IL' },
    });
    expect(h.members[1]).not.toHaveProperty('lastSpend');
    expect(h.invites).toEqual([{ inviteId: expect.any(String), memberName: 'Avi Example', membershipStatus: 'invited', planCode: 'demo-club-us', expiresAt: expect.any(String) }]);
    // What the funder privacy notice keeps from them never appears.
    expect(JSON.stringify(h)).not.toMatch(/note|concierge|case/i);
  });

  it('lists a card that is not yet activated without its digits, and with them once it is (TST-CRD-009)', async () => {
    const add = (id: string, type: string, status: string, last4: string) =>
      db.query(
        `insert into cards.card (id, party_id, processor, processor_card_id, cardholder_id, type, status, last4, currency, controls, workflow_id, issued_at, updated_at)
         values ($1, $2, 'simulator', $3, 'ch_household', $4, $5, $6, 'USD', $7, $3, $8, $8)`,
        [id, party('dana'), `digits:${type}`, type, status, last4, JSON.stringify({ blockedMccs: [], atm: false, online: true, agentPurchases: { mode: 'off' } }), NOW],
      );
    const [physical, virtual] = [uuidv7(NOW), uuidv7(NOW)];
    await add(physical, 'physical', 'inactive', '7391');
    await add(virtual, 'virtual', 'active', '2846');
    const cards = async () =>
      ((await dispatch(app, { method: 'GET', url: `/v1/households/${party('ben')}/members/${party('dana')}`, headers: { authorization: `Bearer ${people['ben']!.token}` }, rawBody: '', now: NOW })).body as MemberActivity).cards;
    const before = await cards();
    expect(before.find((c) => c.id === physical)).toEqual({ id: physical, type: 'physical', status: 'inactive', lockedByFunder: [] });
    expect(before.find((c) => c.id === virtual)).toMatchObject({ last4: '2846' });
    await db.query(`update cards.card set status = 'active' where id = $1`, [physical]);
    expect((await cards()).find((c) => c.id === physical)).toMatchObject({ last4: '7391' });
    await db.query(`delete from cards.card where id = any($1::uuid[])`, [[physical, virtual]]);
  });

  it('past-due still shows the balance; a member no longer funded drops out', async () => {
    const dana = (await app.services.memberships.forMember(party('dana')))!;
    await app.services.memberships.setStatus(dana.id, 'past_due', NOW);
    expect(((await household('ben', party('ben'))).body as Household).members[0]).toMatchObject({ membershipStatus: 'past_due', balances: expect.arrayContaining([{ minor: '50000', currency: 'USD' }]) });
    const noa = (await app.services.memberships.forMember(party('noa')))!;
    await app.services.memberships.setStatus(noa.id, 'cancelled', NOW);
    expect(((await household('ben', party('ben'))).body as Household).members.map((m) => m.displayName)).toEqual(['Dana E.']);
  });

  it('any other household id answers 404: Ben asking for Dana\'s or Tal\'s, Dana asking for Ben\'s, or no id at all', async () => {
    for (const [who, id] of [['ben', party('dana')], ['ben', party('tal')], ['dana', party('ben')], ['ben', 'not-an-id']] as const) {
      const r = await household(who, id);
      expect([r.status, (r.body as { code: string }).code], `${who} → ${id}`).toEqual([404, 'NOT_FOUND']);
    }
  });

  it('with wallet.enabled off, FEATURE_OFF', async () => {
    const r = await household('ben', party('ben'), off);
    expect([r.status, (r.body as { code: string }).code]).toEqual([404, 'FEATURE_OFF']);
  });
});

describe('a funder reads the same card spend as the member (TST-WAL-009, T-1891)', () => {
  const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
  let wallet: string;
  let pending: string;

  const post = async (kind: string, key: string, legs: [string, bigint][], at: Date, metadata: Record<string, unknown> = {}) =>
    app.services.ledger.post({ idempotencyKey: key, kind, effectiveAt: at, postings: legs.map(([accountId, amountMinor]) => ({ accountId, currency: 'USD' as const, amountMinor })), metadata });
  const hold = (id: string, minor: bigint, at: Date, mcc: string) => post('auth_hold', `jit:${id}`, [[wallet, minor], [pending, -minor]], at, { authId: id, mcc, country: 'US' });
  const release = (id: string, minor: bigint, at: Date) => post('auth_release', `jit:${id}:end`, [[pending, minor], [wallet, -minor]], at, { authId: id });
  /** Clears `charged` against a hold of `held` still in pending; the difference moves from or to the purse. */
  const clear = async (id: string, held: bigint, charged: bigint, at: Date) => {
    const partner = await app.services.accounts.systemAccount('partner_settlement', 'USD');
    const diff: [string, bigint][] = charged === held ? [] : [[wallet, charged - held]];
    await post('card_clearing', `jit:${id}:end`, [[pending, held], [partner, -charged], ...diff], at, { authId: id });
  };
  const clearLate = async (id: string, charged: bigint, at: Date) => post('card_clearing', `jit:${id}:late`, [[wallet, charged], [await app.services.accounts.systemAccount('partner_settlement', 'USD'), -charged]], at, { authId: id });

  const read = async (now: Date, funder = 'lee', member = 'gil') => {
    const activity = await app.services.households.member(party(funder), party(member), party(funder), now);
    const view = await app.services.households.get(party(funder), party(funder), now);
    return { byCategory: Object.fromEntries(activity.spendByCategory.map((c) => [c.category, c.amount.minor])), lastSpend: view.members[0]!.lastSpend, rows: activity.transactions.filter((t) => t.kind === 'card').map((t) => `${t.amount.minor} ${t.state}`) };
  };

  beforeAll(async () => {
    for (const who of ['lee', 'gil']) {
      const partyId = uuidv7(NOW);
      people[who] = { partyId, token: (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, partyId), deviceId: 'phone', roles: ['member'] })).accessToken };
    }
    await app.services.memberships.create({ idempotencyKey: 'seed-lee-gil', memberPartyId: party('gil'), funderPartyId: party('lee'), funderEmail: 'lee@example.com', planCode: 'demo-club-us' }, NOW);
    wallet = await app.services.accounts.memberAccount(party('gil'), 'wallet', 'USD');
    pending = await app.services.accounts.memberAccount(party('gil'), 'pending', 'USD');
  });

  it('a spend released and never cleared counts nowhere, lastSpend included', async () => {
    await hold('gone', 800n, later(1), '5812');
    await release('gone', 800n, later(2));
    expect(await read(later(3))).toEqual({ byCategory: {}, lastSpend: undefined, rows: ['800 reversed'] });
  });

  it('counts the amount held, then the amount charged, less or more than held', async () => {
    await hold('less', 500n, later(10), '5411');
    expect(await read(later(11))).toMatchObject({ byCategory: { groceries: '500' }, lastSpend: { amount: { minor: '500', currency: 'USD' } } });
    await clear('less', 500n, 120n, later(12));
    await hold('more', 100n, later(13), '5814');
    await clear('more', 100n, 118n, later(14));
    await hold('same', 90n, later(15), '5541');
    await clear('same', 90n, 90n, later(16));
    await hold('dropped', 4_000n, later(17), '5999');
    await release('dropped', 4_000n, later(18));
    expect(await read(later(19))).toEqual({
      byCategory: { groceries: '120', food_drink: '118', transport: '90' },
      lastSpend: { amount: { minor: '90', currency: 'USD' }, at: later(15).toISOString(), mcc: '5541', country: 'US' },
      rows: ['4000 reversed', '90 settled', '118 settled', '120 settled', '800 reversed'],
    });
  });

  it('a spend released and cleared late counts, in the month it was authorised', async () => {
    await hold('late', 700n, later(20), '5912');
    await release('late', 700n, later(21));
    const nextMonth = new Date('2026-12-02T09:00:00Z');
    await clearLate('late', 650n, nextMonth);
    expect(await read(later(30))).toMatchObject({ byCategory: { shopping: '650' }, lastSpend: { amount: { minor: '650', currency: 'USD' }, at: later(20).toISOString() } });
    expect((await read(nextMonth)).byCategory).toEqual({});
  });

  it('a corrected hold is in no category and is no last purchase (T-2170)', async () => {
    for (const who of ['ofer', 'ido']) {
      const partyId = uuidv7(NOW);
      people[who] = { partyId, token: (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, partyId), deviceId: 'phone', roles: ['member'] })).accessToken };
    }
    await app.services.memberships.create({ idempotencyKey: 'seed-ofer-ido', memberPartyId: party('ido'), funderPartyId: party('ofer'), funderEmail: 'ofer@example.com', planCode: 'demo-club-us' }, NOW);
    wallet = await app.services.accounts.memberAccount(party('ido'), 'wallet', 'USD');
    pending = await app.services.accounts.memberAccount(party('ido'), 'pending', 'USD');
    const correct = async (journalId: string) => app.services.ledger.reverse(journalId, `fix:${journalId}`, { effectiveAt: later(60) });

    await correct((await hold('only', 800n, later(40), '5812')).id);
    expect(await read(later(61), 'ofer', 'ido')).toEqual({ byCategory: {}, lastSpend: undefined, rows: ['800 reversed'] });

    await hold('kept', 500n, later(41), '5411');
    await correct((await hold('newer', 900n, later(42), '5411')).id);
    expect(await read(later(61), 'ofer', 'ido')).toEqual({
      byCategory: { groceries: '500' },
      lastSpend: { amount: { minor: '500', currency: 'USD' }, at: later(41).toISOString(), mcc: '5411', country: 'US' },
      rows: ['900 reversed', '500 pending', '800 reversed'],
    });

    // Claimed after the correction: the family reads what the claim took, without the amount held beside it.
    const held = await hold('claimed', 600n, later(43), '5411');
    await correct(held.id);
    const claim = await clearLate('claimed', 350n, later(44));
    expect(await read(later(61), 'ofer', 'ido')).toEqual({
      byCategory: { groceries: '850' },
      lastSpend: { amount: { minor: '350', currency: 'USD' }, at: later(43).toISOString(), mcc: '5411', country: 'US' },
      rows: ['950 settled', '900 reversed', '500 pending', '800 reversed'],
    });

    await correct(claim.id);
    expect(await read(later(61), 'ofer', 'ido')).toEqual({
      byCategory: { groceries: '500' },
      lastSpend: { amount: { minor: '500', currency: 'USD' }, at: later(41).toISOString(), mcc: '5411', country: 'US' },
      rows: ['950 reversed', '900 reversed', '500 pending', '800 reversed'],
    });

    // Released first, then the release and the hold corrected: the claim is still all the family reads.
    const freed = await hold('freed', 400n, later(45), '5411');
    await correct((await release('freed', 400n, later(46))).id);
    await correct(freed.id);
    await clearLate('freed', 250n, later(47));
    expect(await read(later(61), 'ofer', 'ido')).toEqual({
      byCategory: { groceries: '750' },
      lastSpend: { amount: { minor: '250', currency: 'USD' }, at: later(45).toISOString(), mcc: '5411', country: 'US' },
      rows: ['250 settled', '950 reversed', '900 reversed', '500 pending', '800 reversed'],
    });
  });
});

describe("a funder reads the state of a member's sends and nothing else about them (TST-WAL-009, T-1748)", () => {
  const NOTE = 'for the flat, thanks';
  const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

  it('a held, a cancelled, a released and a noted send have their states; the answer holds no counterparty, note, transfer or release time', async () => {
    const s = app.services;
    for (const who of ['uri', 'maya', 'omer', 'shir']) {
      const partyId = uuidv7(NOW);
      people[who] = { partyId, token: (await s.tokens.issue({ partyId: await signedUp(s.identity, partyId), deviceId: 'phone', roles: ['member'] })).accessToken };
    }
    await s.displayNames.set(party('omer'), { firstName: 'Omer', lastName: 'Quill' }, NOW);
    await s.displayNames.set(party('shir'), { firstName: 'Shir', lastName: 'Quill' }, NOW);
    await s.memberships.create({ idempotencyKey: 'seed-uri-maya', memberPartyId: party('maya'), funderPartyId: party('uri'), funderEmail: 'uri@example.com', planCode: 'demo-club-us' }, NOW);
    const wallet = async (who: string) => s.accounts.memberAccount(party(who), 'wallet', 'USD');
    const partner = await s.accounts.systemAccount('partner_settlement', 'USD');
    for (const who of ['maya', 'omer']) await s.ledger.post({ idempotencyKey: `test-${who}-load`, kind: 'load', effectiveAt: NOW, postings: [{ accountId: partner, currency: 'USD', amountMinor: 90_000n }, { accountId: await wallet(who), currency: 'USD', amountMinor: -90_000n }] });
    const send = (from: string, to: string, minor: bigint, key: string, at: Date) => runSend(s.p2p, { fromPartyId: party(from), toPartyId: party(to), amount: money(minor, 'USD'), note: NOTE }, key, at);

    expect((await send('omer', 'maya', 16_000n, 'omer-to-maya', later(1))).held).toBe(true);
    const cancelled = await send('maya', 'shir', 17_000n, 'maya-to-shir-1', later(2));
    await s.p2p.cancel(party('maya'), cancelled.transfer.id, later(3));
    await send('maya', 'omer', 500n, 'maya-to-omer', later(4));
    expect((await send('omer', 'maya', 16_000n, 'omer-to-maya', later(130))).transfer.state).toBe('settled');
    const held = await send('maya', 'shir', 18_000n, 'maya-to-shir-2', later(131));
    expect(held.held).toBe(true);

    // The member's own page has all of it, so the test below reads rows that have something to keep back.
    const own = await dispatch(app, { method: 'GET', url: `/v1/accounts/${await wallet('maya')}/transactions`, headers: { authorization: `Bearer ${people['maya']!.token}` }, rawBody: '', now: NOW });
    expect((own.body as { items: MemberTransaction[] }).items.find((t) => t.state === 'pending')).toMatchObject({ counterparty: 'Shir Q.', untrusted: { note: NOTE }, transferId: held.transfer.id, holdReleasesAt: later(251).toISOString() });

    const r = await dispatch(app, { method: 'GET', url: `/v1/households/${party('uri')}/members/${party('maya')}`, headers: { authorization: `Bearer ${people['uri']!.token}` }, rawBody: '', now: NOW });
    expect(r.status).toBe(200);
    const activity = r.body as MemberActivity;
    // A cancel's reversal is dated by the real clock, not the test's, so its place is not asserted.
    expect(activity.transactions.filter((t) => t.kind !== 'reversal').map((t) => [t.kind, t.direction, t.amount.minor, t.state])).toEqual([
      ['p2p', 'out', '18000', 'pending'],
      ['p2p', 'in', '16000', 'settled'],
      ['p2p', 'out', '500', 'settled'],
      ['p2p', 'out', '17000', 'reversed'],
      ['load', 'in', '90000', 'settled'],
    ]);
    for (const t of activity.transactions) expect(Object.keys(t).sort()).toEqual(['amount', 'at', 'direction', 'id', 'kind', 'state']);
    const text = JSON.stringify(r.body);
    expect(text).not.toMatch(/counterparty|note|transferId|holdReleasesAt|untrusted/i);
    const ids = await db.query<{ id: string }>('select id from ops.transfer where from_party_id = $1 or to_party_id = $1', [party('maya')]);
    expect(ids.rows).toHaveLength(4);
    for (const secret of [NOTE, 'Omer', 'Shir', 'Quill', party('omer'), party('shir'), later(251).toISOString(), ...ids.rows.map((x) => x.id)]) expect(text).not.toContain(secret);
  });

  it("the type of a funder's row takes none of the four fields", () => {
    type Row = MemberActivity['transactions'][number];
    const row: Row = { id: 'x', kind: 'p2p', direction: 'in', amount: { minor: '1', currency: 'USD' }, at: '', state: 'settled' };
    // @ts-expect-error a funder's row takes no counterparty
    const counterparty: Row = { ...row, counterparty: 'Shir Q.' };
    // @ts-expect-error a funder's row takes no note
    const untrusted: Row = { ...row, untrusted: { note: NOTE } };
    // @ts-expect-error a funder's row takes no transfer id
    const transferId: Row = { ...row, transferId: 't' };
    // @ts-expect-error a funder's row takes no release time
    const holdReleasesAt: Row = { ...row, holdReleasesAt: '' };
    expect([counterparty, untrusted, transferId, holdReleasesAt]).toHaveLength(4);
  });
});
