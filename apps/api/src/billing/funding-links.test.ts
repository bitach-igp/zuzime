// TST-WAL-015 free funding links (T-1367, REQ-WAL-015, REQ-WAL-014, REQ-INS-030): `funderCandidates` is the one predicate for "a party
// with a funding link to the member": the funders of running memberships, plus, only while wallet.funderLink is on, the funders of
// active free links, each with its source. `record` never aborts the caller's transaction, `end` leaves the member's confirmed
// per-diem view alone, keys are scoped to their sender, and a link alone grants no load, card control, household row or membership.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import type { SqlClient } from '../db.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { StaticFlags } from './capabilities.ts';
import { FundingLinks, type LinkSource } from './funding-links.ts';
import { signedUp } from '../test-accounts.ts';

const NOW = new Date('2026-12-09T09:00:00Z');
let db: TestDatabase;
let app: App;
let on: FundingLinks;
let off: FundingLinks;
const party = () => uuidv7(NOW);
const FLAGS_ON = { 'wallet.enabled': true, 'wallet.funderLink': true, 'card.virtual': true };

async function newApp(database: TestDatabase, overrides: Record<string, boolean>): Promise<App> {
  const host = new SimulatorHost();
  return createApp({ db: database, registry: host.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, overrides) });
}

let seq = 0;
/** A funder's open invite (the sender is the funder) or an institution's (the sender is a staff party), as T-1368 and T-1369 will write them. */
async function seedInvite(kind: 'from_funder' | 'from_institution', sentBy: string, key = `key-${++seq}-00000000`): Promise<string> {
  const id = party();
  const n = ++seq;
  if (kind === 'from_funder') {
    await db.query(
      `insert into billing.funding_link_invite (id, idempotency_key, kind, funder_party_id, member_name, contact_kind, contact, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
       values ($1, $2, 'from_funder', $3, 'Dana Example', 'email', $4, $5, 'open', $6, $6, $3, $6)`,
      [id, key, sentBy, `dana${n}@example.com`, `hash-${id}`, NOW],
    );
  } else {
    await db.query(
      `insert into billing.funding_link_invite (id, idempotency_key, kind, member_party_id, org_member_id, institution_id, recipient_hash, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
       values ($1, $2, 'from_institution', $3, $4, $5, $6, $7, 'open', $8, $8, $9, $8)`,
      [id, key, party(), party(), party(), `rh-${n}`, `hash-${id}`, NOW, sentBy],
    );
  }
  return id;
}

/** A link through `record`, in its own transaction. */
async function link(links: FundingLinks, memberPartyId: string, funderPartyId: string, source: LinkSource = 'funder_invite'): Promise<string> {
  const inviteId = await seedInvite(source === 'funder_invite' ? 'from_funder' : 'from_institution', source === 'funder_invite' ? funderPartyId : party());
  return (await db.transaction((tx) => links.record(tx, { inviteId, memberPartyId, funderPartyId, source }, NOW))).linkId;
}

let membershipSeq = 0;
async function membership(memberPartyId: string, funderPartyId: string, status: string): Promise<void> {
  const id = party();
  await db.query(
    `insert into billing.membership (id, idempotency_key, member_party_id, funder_party_id, plan_code, plan_version, status, term_months, price_minor, currency, created_at, updated_at)
     values ($1, $2, $3, $4, 'club', 1, $5, 10, 4900, 'USD', $6, $6)`,
    [id, `m-${++membershipSeq}-0000`, memberPartyId, funderPartyId, status, NOW],
  );
}

const linkRows = async (memberPartyId: string) => (await db.query<{ status: string }>(`select status from billing.funding_link where member_party_id = $1`, [memberPartyId])).rows;

/** A transaction that answers chosen statements with no row, as the race after `do nothing` would. */
function racing(tx: SqlClient, empty: { inserts: number[]; selects: number[] }): SqlClient {
  let inserts = 0;
  let selects = 0;
  return {
    query: (async (text: string, params?: readonly unknown[]) => {
      if (text.startsWith('insert into billing.funding_link ') && empty.inserts.includes(++inserts)) return { rows: [], rowCount: 0 };
      if (text.startsWith('select id from billing.funding_link') && empty.selects.includes(++selects)) return { rows: [], rowCount: 0 };
      return tx.query(text, params);
    }) as SqlClient['query'],
  };
}

beforeAll(async () => {
  db = await createTestDatabase();
  app = await newApp(db, FLAGS_ON);
  on = new FundingLinks({ db, flags: app.services.flags });
  off = new FundingLinks({ db, flags: new StaticFlags(undefined, {}) });
  await app.services.plans.ensurePlan('club', 'Zuz');
  await app.services.plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
}, 60_000);
afterAll(async () => db.close());

describe('funderCandidates (TST-WAL-015, REQ-WAL-014)', () => {
  it('lists running-membership funders and active links, sorted, only while the flag is on', async () => {
    // membership_one_open_per_member allows one open membership per member, so each status sits on its own member.
    const [m1, m2, m3, m4] = [party(), party(), party(), party()];
    const [f1, f2, f3, f4, f5, f6] = [party(), party(), party(), party(), party(), party()];
    await membership(m1, f1, 'active');
    await membership(m2, f2, 'past_due');
    await membership(m3, f3, 'cancelled');
    await membership(m4, f4, 'incomplete');
    await link(on, m1, f5);
    const ended = await link(on, m1, f6);
    expect((await on.end(ended, m1, NOW)).result).toBe('ended');
    const sorted = (cs: { partyId: string; source: 'membership' | 'funder_invite' }[]) => [...cs].sort((a, b) => (a.partyId < b.partyId ? -1 : 1));
    const m1On = sorted([{ partyId: f1, source: 'membership' }, { partyId: f5, source: 'funder_invite' }]);
    expect(await on.funderCandidates(m1)).toEqual(m1On);
    expect(await off.funderCandidates(m1)).toEqual([{ partyId: f1, source: 'membership' }]);
    expect(await on.funderCandidates(m2)).toEqual([{ partyId: f2, source: 'membership' }]);
    expect(await off.funderCandidates(m2)).toEqual([{ partyId: f2, source: 'membership' }]);
    expect(await on.funderCandidates(m3)).toEqual([]);
    expect(await on.funderCandidates(m4)).toEqual([]);
    for (const [m, c] of [[m1, await on.funderCandidates(m1)], [m2, await on.funderCandidates(m2)]] as const) expect(c.map((x) => x.partyId)).not.toContain(m);
  });

  it('paused counts as a membership funder', async () => {
    const m = party();
    const f = party();
    await membership(m, f, 'paused');
    expect(await off.funderCandidates(m)).toEqual([{ partyId: f, source: 'membership' }]);
  });

  it('never lists the member: a link to themself is refused and a membership naming them is dropped', async () => {
    const m = party();
    const inviteId = await seedInvite('from_funder', m);
    await expect(db.transaction((tx) => on.record(tx, { inviteId, memberPartyId: m, funderPartyId: m, source: 'funder_invite' }, NOW))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await linkRows(m)).toEqual([]);
    await membership(m, m, 'active');
    expect(await on.funderCandidates(m)).toEqual([]);
  });

  it('refuses an upper-cased copy of the same id and a non-uuid id, writing no row', async () => {
    const m = party();
    const inviteId = await seedInvite('from_funder', m);
    const before = (await db.query<{ n: number }>(`select count(*)::int as n from billing.funding_link`)).rows[0]!.n;
    const attempt = (memberPartyId: string, funderPartyId: string) => db.transaction((tx) => on.record(tx, { inviteId, memberPartyId, funderPartyId, source: 'funder_invite' }, NOW));
    await expect(attempt(m, m.toUpperCase())).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(attempt(m.toUpperCase(), m)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(attempt(m, 'not-a-uuid')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(attempt('not-a-uuid', party())).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await db.query<{ n: number }>(`select count(*)::int as n from billing.funding_link`)).rows[0]!.n).toBe(before);
  });

  it('carries each candidate\u2019s source, and a party with both a membership and a link is listed once, as membership', async () => {
    const [m1, m2] = [party(), party()];
    const [byMembership, byInvite, byInstitution, both] = [party(), party(), party(), party()];
    await membership(m1, byMembership, 'active');
    await link(on, m1, byInvite, 'funder_invite');
    await link(on, m1, byInstitution, 'institution_link');
    const got = await on.funderCandidates(m1);
    expect(new Map(got.map((c) => [c.partyId, c.source]))).toEqual(new Map([[byMembership, 'membership'], [byInvite, 'funder_invite'], [byInstitution, 'institution_link']]));
    expect(got.map((c) => c.partyId)).toEqual([...got.map((c) => c.partyId)].sort());
    await membership(m2, both, 'past_due');
    await link(on, m2, both, 'funder_invite');
    expect(await on.funderCandidates(m2)).toEqual([{ partyId: both, source: 'membership' }]);
  });
});

describe('record (TST-WAL-015)', () => {
  it('twice for one pair is one row, the second not created', async () => {
    const m = party();
    const f = party();
    const inviteId = await seedInvite('from_funder', f);
    const a = await db.transaction((tx) => on.record(tx, { inviteId, memberPartyId: m, funderPartyId: f, source: 'funder_invite' }, NOW));
    const b = await db.transaction((tx) => on.record(tx, { inviteId, memberPartyId: m, funderPartyId: f, source: 'funder_invite' }, NOW));
    expect(a.created).toBe(true);
    expect(b).toEqual({ linkId: a.linkId, created: false });
    expect(await linkRows(m)).toHaveLength(1);
  });

  it('two concurrent records for one pair leave one row', async () => {
    // PGlite serialises transactions, so this is not a real race. On real Postgres the desktop handoff checks only that the partial unique index refuses a duplicate, one insert at a time.
    const m = party();
    const f = party();
    const inviteId = await seedInvite('from_funder', f);
    const input = { inviteId, memberPartyId: m, funderPartyId: f, source: 'funder_invite' as const };
    const [a, b] = await Promise.all([db.transaction((tx) => on.record(tx, input, NOW)), db.transaction((tx) => on.record(tx, input, NOW))]);
    expect(a.linkId).toBe(b.linkId);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(await linkRows(m)).toHaveLength(1);
  });

  it('when the competing link ended between the insert and the select, the retry inserts', async () => {
    const m = party();
    const f = party();
    const inviteId = await seedInvite('from_funder', f);
    const r = await db.transaction((tx) => on.record(racing(tx, { inserts: [1], selects: [1] }), { inviteId, memberPartyId: m, funderPartyId: f, source: 'funder_invite' }, NOW));
    expect(r.created).toBe(true);
    expect(await linkRows(m)).toHaveLength(1);
  });

  it('when the retry also comes back empty it is a 409, and the caller\u2019s transaction is still usable and commits', async () => {
    const m = party();
    const f = party();
    await link(on, m, f);
    const inviteId = await seedInvite('from_funder', f);
    // Both real inserts conflict and do nothing; the wrapper hides only the two selects, so the pair's link reads as gone.
    await db.transaction(async (tx) => {
      await expect(on.record(racing(tx, { inserts: [], selects: [1, 2] }), { inviteId, memberPartyId: m, funderPartyId: f, source: 'funder_invite' }, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'The link changed while it was being recorded; try again' });
      await tx.query(`update billing.funding_link_invite set status = 'cancelled', decided_at = $2 where id = $1`, [inviteId, NOW]);
    });
    expect((await db.query(`select status from billing.funding_link_invite where id = $1`, [inviteId])).rows).toEqual([{ status: 'cancelled' }]);
    expect(await linkRows(m)).toHaveLength(1);
  });

  it('the caller\u2019s transaction is still usable after a real conflicting insert did nothing', async () => {
    const m = party();
    const f = party();
    await link(on, m, f);
    const inviteId = await seedInvite('from_funder', f);
    // The real insert conflicts and does nothing; a statement after it in the same transaction must still run and commit.
    const r = await db.transaction(async (tx) => {
      const got = await on.record(tx, { inviteId, memberPartyId: m, funderPartyId: f, source: 'funder_invite' }, NOW);
      await tx.query(`update billing.funding_link_invite set status = 'cancelled', decided_at = $2 where id = $1`, [inviteId, NOW]);
      return got;
    });
    expect(r.created).toBe(false);
    expect((await db.query(`select status from billing.funding_link_invite where id = $1`, [inviteId])).rows).toEqual([{ status: 'cancelled' }]);
  });

  it('finding the pair’s link already there does not abort the transaction: the invite update after it commits', async () => {
    const m = party();
    const f = party();
    const first = await seedInvite('from_funder', f);
    const second = await seedInvite('from_funder', f);
    const { linkId } = await db.transaction((tx) => on.record(tx, { inviteId: first, memberPartyId: m, funderPartyId: f, source: 'funder_invite' }, NOW));
    const again = await db.transaction(async (tx) => {
      const r = await on.record(tx, { inviteId: second, memberPartyId: m, funderPartyId: f, source: 'funder_invite' }, NOW);
      await tx.query(`update billing.funding_link_invite set status = 'accepted', member_party_id = $2, link_id = $3, decided_at = $4 where id = $1`, [second, m, r.linkId, NOW]);
      return r;
    });
    expect(again).toEqual({ linkId, created: false });
    expect((await db.query(`select status, link_id from billing.funding_link_invite where id = $1`, [second])).rows).toEqual([{ status: 'accepted', link_id: linkId }]);
  });
});

describe('invite keys are per sender (TST-WAL-015)', () => {
  it('two senders’ equal keys both insert; one sender’s key twice is refused', async () => {
    const [a, b] = [party(), party()];
    await seedInvite('from_funder', a, 'shared-key-0001');
    await seedInvite('from_funder', b, 'shared-key-0001');
    await expect(seedInvite('from_funder', a, 'shared-key-0001')).rejects.toThrow(/funding_link_invite_sender_key/);
  });

  it('one open invite per funder and contact, and one per enrolment', async () => {
    const f = party();
    const mk = (kind: string, contact: string) =>
      db.query(
        `insert into billing.funding_link_invite (id, idempotency_key, kind, funder_party_id, member_name, contact_kind, contact, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
         values ($1, $2, $3, $4, 'D', 'email', $5, $6, 'open', $7, $7, $4, $7)`,
        [party(), `k-${party()}`, kind, f, contact, `h-${party()}`, NOW],
      );
    await mk('from_funder', 'same@example.com');
    await expect(mk('from_funder', 'same@example.com')).rejects.toThrow(/funding_link_invite_one_open_funder_contact/);
    const enrol = party();
    const inst = (status: string) =>
      db.query(
        `insert into billing.funding_link_invite (id, idempotency_key, kind, member_party_id, org_member_id, institution_id, recipient_hash, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
         values ($1, $2, 'from_institution', $3, $4, $5, 'rh', $6, $7, $8, $8, $5, $8)`,
        [party(), `k-${party()}`, party(), enrol, party(), `h-${party()}`, status, NOW],
      );
    await inst('open');
    await expect(inst('open')).rejects.toThrow(/funding_link_invite_one_open_enrolment/);
    await inst('cancelled');
  });
});

describe('end (TST-WAL-015, Q7)', () => {
  it('either party ends it; again is already; a stranger and an unknown id are not found', async () => {
    const [m, f] = [party(), party()];
    const byMember = await link(on, m, f);
    const byFunder = await link(on, party(), f);
    const stranger = party();
    expect((await on.end(byMember, stranger, NOW)).result).toBe('not_found');
    expect((await on.end(party(), m, NOW)).result).toBe('not_found');
    expect((await on.end('not-a-uuid', m, NOW)).result).toBe('not_found');
    expect((await on.end(byMember, m, NOW)).result).toBe('ended');
    expect((await on.end(byMember, m, NOW)).result).toBe('already');
    expect((await on.end(byMember, f, NOW)).result).toBe('already');
    expect((await on.end(byMember, stranger, NOW)).result).toBe('not_found');
    expect((await on.end(byFunder, f, NOW)).result).toBe('ended');
    const rows = await db.query<{ id: string; status: string; ended_by: string }>(`select id, status, ended_by from billing.funding_link where id in ($1, $2)`, [byMember, byFunder]);
    expect(new Map(rows.rows.map((r) => [r.id, `${r.status}:${r.ended_by}`]))).toEqual(new Map([[byMember, 'ended:member'], [byFunder, 'ended:funder']]));
  });

  it('does not touch org.member.funder_party_id', async () => {
    const [m, f] = [party(), party()];
    const id = await link(on, m, f);
    const inst = party();
    const orgMember = party();
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Camp', 'US')`, [inst]);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, funder_party_id, status) values ($1, $2, 'Dana', $3, $4, 'active')`, [orgMember, inst, m, f]);
    expect((await on.end(id, f, NOW)).result).toBe('ended');
    expect((await db.query<{ funder_party_id: string }>(`select funder_party_id from org.member where id = $1`, [orgMember])).rows[0]!.funder_party_id).toBe(f);
  });

  it('listFor shows the caller’s active links in both directions, newest first', async () => {
    const [m, f1, f2] = [party(), party(), party()];
    const l1 = await link(on, m, f1);
    const l2 = await link(on, m, f2);
    const gone = await link(on, m, party());
    await on.end(gone, m, NOW);
    const asMember = (await on.listFor(m)).asMember;
    expect(new Set(asMember.map((l) => l.linkId))).toEqual(new Set([l1, l2]));
    expect(new Set(asMember.map((l) => l.otherPartyId))).toEqual(new Set([f1, f2]));
    expect((await on.listFor(m)).asFunder).toEqual([]);
    expect((await on.listFor(f1)).asFunder).toEqual([{ linkId: l1, otherPartyId: m, createdAt: NOW.toISOString() }]);
  });
});

describe('a link alone grants nothing (TST-WAL-015, the money review’s pin)', () => {
  let db2: TestDatabase;
  let app2: App;
  let f5 = '';
  let f5Access = '';
  let f5StepUp = '';
  let m = '';
  let mAccess = '';
  const call = (access: string, method: string, url: string, body?: unknown, h: Record<string, string> = {}) =>
    dispatch(app2, { method, url: `/v1${url}`, headers: { authorization: `Bearer ${access}`, ...h }, rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });

  beforeAll(async () => {
    db2 = await createTestDatabase();
    app2 = await newApp(db2, FLAGS_ON);
    const s = app2.services;
    const started = await s.otp.start({ phone: '+12125550150', locale: 'en' });
    const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'phone-f5', deviceName: 'F5' });
    const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'phone-f5', deviceName: 'F5', response: await device.register(r1.options!) });
    f5Access = r2.tokens!.accessToken;
    const principal = await s.tokens.verifyAccess(f5Access);
    f5 = principal.partyId;
    const su = await s.stepUp.start(principal);
    f5StepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
    m = party();
    mAccess = (await s.tokens.issue({ partyId: await signedUp(s.identity, m), deviceId: 'phone-m', roles: ['member'] })).accessToken;
    // M's card exists (T2 approved), so a 404 for F5 means "not yours", not "no such card".
    const session = await s.kyc.start(m, 'T2', `kyc:${m}`, NOW);
    await dispatch(app2, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt:${m}`, sessionId: session.sessionId, status: 'approved' }), now: NOW });
    // The only tie between them is an active free link.
    const inviteId = party();
    await db2.query(
      `insert into billing.funding_link_invite (id, idempotency_key, kind, funder_party_id, member_name, contact_kind, contact, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
       values ($1, 'grant-key-0001', 'from_funder', $2, 'M', 'email', 'm@example.com', 'grant-hash', 'open', $3, $3, $2, $3)`,
      [inviteId, f5, NOW],
    );
    const links = new FundingLinks({ db: db2, flags: s.flags });
    await db2.transaction((tx) => links.record(tx, { inviteId, memberPartyId: m, funderPartyId: f5, source: 'funder_invite' }, NOW));
    expect(await links.funderCandidates(m)).toEqual([{ partyId: f5, source: 'funder_invite' }]);
  }, 60_000);
  afterAll(async () => db2.close());

  it('F5 cannot load M’s purse', async () => {
    const r = await call(f5Access, 'POST', '/loads', { memberPartyId: m, amount: { minor: '2000', currency: 'USD' }, method: 'apple_pay', paymentMethodId: 'pm_ok' }, { 'idempotency-key': 'grant-load-0001', 'x-step-up': f5StepUp });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'FORBIDDEN', detail: 'You can load your own purse or one you fund' });
  });

  it('F5 cannot change M’s card controls', async () => {
    const cardId = (await app2.services.cards.forParty(m))[0]!.id;
    const r = await call(f5Access, 'PATCH', `/cards/${cardId}/controls`, { atm: true }, { 'idempotency-key': 'grant-controls-0001' });
    expect(r.status).toBe(404);
    expect(r.body).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('F5’s household lists no member, and M holds no membership', async () => {
    const h = await call(f5Access, 'GET', `/households/${f5}`);
    expect(h.status).toBe(200);
    expect(h.body).toMatchObject({ members: [] });
    const caps = await call(mAccess, 'GET', '/me/capabilities');
    expect(caps.status).toBe(200);
    expect(caps.body).toMatchObject({ membership: null });
    expect(await app2.services.memberships.forMember(m)).toBeUndefined();
    expect((await db2.query(`select 1 from billing.membership where member_party_id = $1`, [m])).rows).toEqual([]);
  });

  it('the migration’s checks refuse a from_funder row without a contact and a from_institution row with one', async () => {
    await expect(
      db2.query(
        `insert into billing.funding_link_invite (id, idempotency_key, kind, funder_party_id, member_name, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
         values ($1, 'chk-key-0001', 'from_funder', $2, 'M', 'chk-hash-1', 'open', $3, $3, $2, $3)`,
        [party(), f5, NOW],
      ),
    ).rejects.toThrow(/funding_link_invite_kind_fields/);
    await expect(
      db2.query(
        `insert into billing.funding_link_invite (id, idempotency_key, kind, member_party_id, org_member_id, institution_id, recipient_hash, contact_kind, contact, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
         values ($1, 'chk-key-0002', 'from_institution', $2, $3, $4, 'rh', 'email', 'x@example.com', 'chk-hash-2', 'open', $5, $5, $4, $5)`,
        [party(), party(), party(), party(), NOW],
      ),
    ).rejects.toThrow(/funding_link_invite_kind_fields/);
  });
});
