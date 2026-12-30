// TST-INS-019 the roster for staff (T-0638, REQ-INS-019): Ohr's 10 members, 5 of them active. Filtered to active,
// staff get 5 rows, each with its cohort, card state (a frozen card outranks one on its way; a closed card shows
// none), USD and ILS balances from the ledger (bigint) and plan; an invited member has no balances yet. The cohort
// filter narrows the list. 60 members sharing one name page 50 then the rest, with no repeats. Every row's keys are
// pinned: nothing about spending. Another institution's staff get 404; a cursor the API never gave, 422.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountError, MemberAccountSimulator, type OpenedMemberAccount, type OpenMemberAccountInput } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { MemberAccountService, PERDIEM_ACCOUNT_REF, PERDIEM_CARD_REF, PERDIEM_OPEN_ATTEMPT, PERDIEM_OPEN_OUTCOME, PERDIEM_OWNER_REF } from '../wallet/member-accounts.ts';
import { RosterList, type RosterRow } from './roster-list.ts';
import type { Student } from './student.ts';
import { signedUp } from '../test-accounts.ts';

let db: TestDatabase;
let app: App;
const NOW = new Date('2026-11-03T09:00:00Z');
const OHR = uuidv7(NOW);
const OTHER = uuidv7(NOW);
const tokens: Record<string, string> = {};
const parties: Record<string, string> = {};
const memberIds: Record<string, string> = {};
let aleph = '';
type Page = { items: RosterRow[]; nextCursor?: string };
const list = async (who: string, query = '', inst = OHR) => dispatch(app, { method: 'GET', url: `/v1/institutions/${inst}/members${query}`, headers: { authorization: `Bearer ${tokens[who]}` }, rawBody: '', now: NOW });

async function card(party: string, status: string) {
  const id = uuidv7(NOW);
  await db.query(`insert into cards.card (id, party_id, processor, processor_card_id, cardholder_id, type, status, last4, currency, workflow_id, issued_at) values ($1, $2, 'simulator', $3, 'ch-1', 'virtual', $4, '4242', 'ILS', $5, $6)`, [id, party, `pc-${id}`, status, `wf-${id}`, NOW]);
}

beforeAll(async () => {
  db = await createTestDatabase();
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW });
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Ohr', 'IL'), ($2, 'Other', 'IL')`, [OHR, OTHER]);
  const roster: [string, string][] = [['Avi', 'active'], ['Bina', 'active'], ['Chana', 'active'], ['Dov', 'active'], ['Eli', 'active'], ['Gila', 'invited'], ['Hadas', 'invited'], ['Ido', 'invited'], ['Kobi', 'verified'], ['Lea', 'verified']];
  for (const [name, status] of roster) {
    memberIds[name] = uuidv7(NOW);
    parties[name] = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, $3, $4, $5)`, [memberIds[name], OHR, name, status === 'invited' ? null : parties[name], status]);
  }
  await card(parties['Avi']!, 'inactive');
  await card(parties['Avi']!, 'frozen');
  await card(parties['Bina']!, 'closed');
  await card(parties['Chana']!, 'active');
  const { accounts, ledger, plans, memberships } = app.services;
  const partner = await accounts.systemAccount('partner_settlement', 'ILS');
  await ledger.post({ idempotencyKey: 'avi-load', kind: 'load', effectiveAt: NOW, postings: [{ accountId: partner, currency: 'ILS', amountMinor: 45_050n }, { accountId: await accounts.memberAccount(parties['Avi']!, 'wallet', 'ILS'), currency: 'ILS', amountMinor: -45_050n }] });
  await plans.ensurePlan('ohr-club', 'Ohr Club');
  await plans.createVersion({ planCode: 'ohr-club', price: money(2_900n, 'ILS'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  await memberships.create({ idempotencyKey: 'avi-plan', memberPartyId: parties['Avi']!, funderPartyId: uuidv7(NOW), funderEmail: 'parent@example.com', planCode: 'ohr-club' }, NOW);
  aleph = uuidv7(NOW);
  await db.query(`insert into org.cohort (id, institution_id, idempotency_key, name, starts_on, ends_on, created_by, created_at) values ($1, $2, 'aleph', 'Shiur Aleph', '2026-09-01', '2027-06-30', $3, $4)`, [aleph, OHR, uuidv7(NOW), NOW]);
  for (const name of ['Avi', 'Gila']) await db.query(`insert into org.cohort_member (id, cohort_id, member_id, idempotency_key, placed_by, placed_at) values ($1, $2, $3, 'place', $4, $5)`, [uuidv7(NOW), aleph, memberIds[name], uuidv7(NOW), NOW]);
  for (const [who, inst] of [['coordinator', OHR], ['stranger', OTHER]] as const) {
    const partyId = uuidv7(NOW);
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'staff')`, [partyId, inst]);
    tokens[who] = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, partyId, ['member', 'org_staff']), deviceId: 'web', roles: ['member', 'org_staff'] })).accessToken;
  }
}, 60_000);
afterAll(async () => db.close());

describe('the roster for staff (TST-INS-019, T-0638)', () => {
  it('filtered to active: 5 rows with cohort, card state, balances from the ledger and plan', async () => {
    const r = await list('coordinator', '?status=active');
    expect(r.status).toBe(200);
    const items = (r.body as Page).items;
    expect(items.map((x) => x.name)).toEqual(['Avi', 'Bina', 'Chana', 'Dov', 'Eli']);
    const avi = items[0]!;
    expect(avi).toEqual({ id: memberIds['Avi'], name: 'Avi', status: 'active', cohort: { id: aleph, name: 'Shiur Aleph' }, card: 'frozen', balances: [{ minor: '45050', currency: 'ILS' }, { minor: '0', currency: 'USD' }], planCode: 'ohr-club' });
    expect(BigInt(avi.balances[0]!.minor)).toBe(45_050n);
    expect(Object.fromEntries(items.map((x) => [x.name, x.card]))).toEqual({ Avi: 'frozen', Bina: 'none', Chana: 'active', Dov: 'none', Eli: 'none' });
  });

  it('every row carries only roster fields: no merchant, category or transaction', async () => {
    const all = ((await list('coordinator')).body as Page).items;
    expect(all).toHaveLength(10);
    for (const row of all) for (const key of Object.keys(row)) expect(['id', 'name', 'status', 'cohort', 'card', 'balances', 'planCode']).toContain(key);
    expect(all.find((x) => x.name === 'Gila')).toMatchObject({ status: 'invited', card: 'none', balances: [] });
  });

  it('the cohort filter narrows the list', async () => {
    expect(((await list('coordinator', `?cohort=${aleph}`)).body as Page).items.map((x) => x.name)).toEqual(['Avi', 'Gila']);
    expect(((await list('coordinator', `?cohort=${aleph}&status=invited`)).body as Page).items.map((x) => x.name)).toEqual(['Gila']);
  });

  it('pages 50 at a time with no repeats when names tie', async () => {
    for (let i = 0; i < 60; i++) await db.query(`insert into org.member (id, institution_id, member_name, status) values ($1, $2, 'Same Name', 'invited')`, [uuidv7(NOW), OHR]);
    const first = (await list('coordinator', '?status=invited')).body as Page;
    expect(first.items).toHaveLength(50);
    const second = (await list('coordinator', `?status=invited&cursor=${first.nextCursor}`)).body as Page;
    expect(second.items).toHaveLength(13);
    expect(second.nextCursor).toBeUndefined();
    expect(new Set([...first.items, ...second.items].map((x) => x.id)).size).toBe(63);
  });

  it("another institution's staff get 404; a cursor the API never gave, 422", async () => {
    expect((await list('stranger')).status).toBe(404);
    expect((await list('coordinator', '?cursor=bm90LWEtY3Vyc29y')).status).toBe(422);
    expect((await list('coordinator', '?status=gone')).status).toBe(422);
  });
});

// TST-INS-019, TST-WAL-002 (T-2306): finance and admins see whether a per-diem account and its card are open, from Zuz's own rows.
describe('the per-diem of a roster row (T-2306)', () => {
  const PROVIDER = 'per-diem-bank';
  const INST = uuidv7(NOW);
  const ids: Record<string, string> = {};
  let bankCalls = 0;
  /** The simulated bank: one enrolment's answer is lost, another's details are refused; the owner `ownerfail@example.test` is rejected. */
  class Bank extends MemberAccountSimulator {
    override async openAccount(input: OpenMemberAccountInput, key: string): Promise<OpenedMemberAccount> {
      bankCalls += 1;
      if (input.subjectId === ids['Lost']) throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'scripted');
      if (input.subjectId === ids['Details']) throw new MemberAccountError('VALIDATION_FAILED', 'scripted');
      return super.openAccount(input, key);
    }
  }
  const bank = new Bank(fixedClock('2026-11-01T00:00:00Z'));
  let on: App;
  let off: App;
  let unbound: App;
  const read = (at: App, who: string, path = '') => dispatch(at, { method: 'GET', url: `/v1/institutions/${INST}/members${path}`, headers: { authorization: `Bearer ${tokens[who]}` }, rawBody: '', now: NOW });
  const rows = async (at: App, who: string) => ((await read(at, who)).body as Page).items;
  const states = async () => Object.fromEntries((await rows(on, 'pd-finance')).map((x) => [x.name, x.perDiem]));
  const person = async (name: string, status = 'active') => {
    ids[name] = uuidv7(NOW);
    const party = uuidv7(NOW);
    if (status === 'active') await signedUp(on.services.identity, party, ['member']);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, $3, $4, $5)`, [ids[name], INST, name, status === 'invited' ? null : party, status]);
  };

  beforeAll(async () => {
    const signingKey = await generateSigningKey();
    const identity = new InMemoryIdentityRepository();
    const build = (flag: boolean, bound = true) => {
      const host = new SimulatorHost();
      if (bound) {
        host.registry.register('member-account', PROVIDER, () => bank);
        host.registry.bind({ capability: 'member-account', market: 'IL', provider: PROVIDER, mode: 'sandbox' });
      }
      return createApp({ db, registry: host.registry, market: 'IL', identity, signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.perDiem': flag }) });
    };
    on = build(true);
    off = build(false);
    unbound = build(true, false);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Per-diem house', 'IL')`, [INST]);
    for (const role of ['staff', 'finance', 'admin'] as const) {
      const partyId = uuidv7(NOW);
      await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, $3)`, [partyId, INST, role]);
      const roles = ['member' as const, `org_${role}` as const];
      tokens[`pd-${role}`] = (await on.services.tokens.issue({ partyId: await signedUp(on.services.identity, partyId, roles), deviceId: 'web', roles })).accessToken;
    }
    for (const name of ['Open', 'Rejected', 'Lost', 'Details', 'Never']) await person(name);
    await person('Invited', 'invited');
    const service = new MemberAccountService({
      db, flags: new StaticFlags(undefined, { 'wallet.perDiem': true }), port: bank, provider: PROVIDER, homeOf: async () => 'h:chap1', eligible: async () => true,
      owners: { read: async (partyId) => ({ owner: { firstName: 'Noa', lastName: 'Example', email: partyId === rejected ? 'ownerfail@example.test' : `${partyId}@example.test`, mobile: `+97250${partyId.replace(/\D/g, '').slice(-7).padStart(7, '0')}` } }) },
    });
    const rejected = (await db.query<{ p: string }>('select member_party_id as p from org.member where id = $1', [ids['Rejected']])).rows[0]!.p;
    expect((await service.open({ enrolmentId: ids['Open']! }, NOW)).status).toBe('open');
    expect((await service.open({ enrolmentId: ids['Rejected']! }, NOW)).status).toBe('owner_rejected');
    await expect(service.open({ enrolmentId: ids['Lost']! }, NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(service.open({ enrolmentId: ids['Details']! }, NOW)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  }, 60_000);

  it('each state, as the open itself leaves it: open with its card, refused, opening, and none after a refusal that can be asked again', async () => {
    const before = bankCalls;
    expect(await states()).toEqual({
      Open: { account: 'open', card: 'issued' },
      Rejected: { account: 'refused', card: 'none' },
      Lost: { account: 'opening', card: 'none' },
      Details: { account: 'none', card: 'none' },
      Never: { account: 'none', card: 'none' },
      Invited: { account: 'none', card: 'none' },
    });
    expect(bankCalls).toBe(before);
  });

  it('each state from its rows: an older attempt with no outcome still counts, a stored answer ends it, and a card is read on its own', async () => {
    const enrolments = ['R1', 'R2', 'R3', 'R4'];
    for (const name of enrolments) await person(name, 'verified');
    const attempt = (name: string, seq: number, outcome?: string) =>
      Promise.all([putMarker(db, { kind: PERDIEM_OPEN_ATTEMPT, subjectId: ids[name]!, seq, value: 'attempt' }), ...(outcome ? [putMarker(db, { kind: PERDIEM_OPEN_OUTCOME, subjectId: ids[name]!, seq, value: outcome })] : [])]);
    const ref = (name: string, entityType: string, provider = PROVIDER) => linkRef(db, { entityType, entityId: ids[name]!, provider, externalId: `x:${entityType}:${name}` });
    // R1: attempt 1 is unanswered, attempt 2 was refused.
    await attempt('R1', 1);
    await attempt('R1', 2, 'refused');
    // R2: staff found nothing at the bank.
    await attempt('R2', 1, 'absent');
    // R3: open with no card named, its attempt marker still there.
    await attempt('R3', 1);
    await ref('R3', PERDIEM_OWNER_REF);
    await ref('R3', PERDIEM_ACCOUNT_REF);
    // R4: rows of another binding are not this one's.
    await ref('R4', PERDIEM_OWNER_REF, 'other-bank');
    await ref('R4', PERDIEM_ACCOUNT_REF, 'other-bank');
    await ref('R4', PERDIEM_CARD_REF, 'other-bank');
    expect(await states()).toMatchObject({
      R1: { account: 'opening', card: 'none' },
      R2: { account: 'none', card: 'none' },
      R3: { account: 'open', card: 'none' },
      R4: { account: 'none', card: 'none' },
    });
    await ref('R3', PERDIEM_CARD_REF);
    expect((await states())['R3']).toEqual({ account: 'open', card: 'issued' });
  });

  it('finance and admins have the field on the roster and on the member page; staff do not', async () => {
    for (const who of ['pd-finance', 'pd-admin']) {
      expect((await rows(on, who)).find((x) => x.name === 'Open')?.perDiem).toEqual({ account: 'open', card: 'issued' });
      expect(((await read(on, who, `/${ids['Open']}`)).body as Student).member.perDiem).toEqual({ account: 'open', card: 'issued' });
    }
    const seen = await rows(on, 'pd-staff');
    expect(seen.length).toBeGreaterThan(5);
    for (const row of seen) expect(row).not.toHaveProperty('perDiem');
    const page = await read(on, 'pd-staff', `/${ids['Open']}`);
    expect(page.status).toBe(200);
    expect((page.body as Student).member).not.toHaveProperty('perDiem');
  });

  it('with the flag off, or no bank bound, nobody has the field', async () => {
    for (const at of [off, unbound]) {
      const seen = await rows(at, 'pd-admin');
      expect(seen.length).toBeGreaterThan(5);
      for (const row of seen) expect(row).not.toHaveProperty('perDiem');
      expect(((await read(at, 'pd-admin', `/${ids['Open']}`)).body as Student).member).not.toHaveProperty('perDiem');
    }
  });

  it('a serialised answer has no reference of the bank, and the field has its two words only', async () => {
    const refs = (await db.query<{ external_id: string }>('select external_id from ops.external_ref where entity_id = any($1::uuid[])', [Object.values(ids)])).rows.map((x) => x.external_id);
    expect(refs.length).toBeGreaterThanOrEqual(4);
    const answers = JSON.stringify([(await read(on, 'pd-admin')).body, (await read(on, 'pd-admin', `/${ids['Open']}`)).body]);
    for (const r of refs) expect(answers).not.toContain(r);
    for (const row of await rows(on, 'pd-admin')) expect(Object.keys(row.perDiem ?? {}).sort()).toEqual(['account', 'card']);
  });

  it('a page of 50 asks the database as often as a page of one', async () => {
    let asked = 0;
    const counted: Database = { query: (sql, params) => ((asked += 1), db.query(sql, params)), transaction: (f) => db.transaction(f) };
    const roster = new RosterList(counted, { flags: new StaticFlags(undefined, { 'wallet.perDiem': true }), provider: PROVIDER });
    const cost = async (memberId?: string) => {
      asked = 0;
      const { items } = await roster.page(INST, { memberId }, true);
      return { rows: items.length, withField: items.filter((x) => x.perDiem).length, asked };
    };
    const one = await cost(ids['Open']);
    for (let i = 0; i < 60; i++) await person(`Zz ${i}`, 'verified');
    const fifty = await cost();
    expect([one.rows, one.withField]).toEqual([1, 1]);
    expect([fifty.rows, fifty.withField]).toEqual([50, 50]);
    expect(fifty.asked).toBe(one.asked);
  });

  it("the API's own database role can read it", async () => {
    const row = await db.asRole('club_app', (c) => new RosterList({ query: c.query, transaction: (f) => f(c) }, { flags: new StaticFlags(undefined, { 'wallet.perDiem': true }), provider: PROVIDER }).one(INST, ids['Lost']!, true));
    expect(row?.perDiem).toEqual({ account: 'opening', card: 'none' });
  });
});
