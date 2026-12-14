// TST-WAL-014, TST-WAL-015 the member confirms which funder sees a per-diem (T-1362, REQ-WAL-014, REQ-WAL-015, REQ-AUTH-006): GET, POST and
// DELETE /per-diem/{id}/funder write `org.member.funder_party_id`, from the candidates T-1367's `funderCandidates` answers, T1-verified only.
// Over dispatch(app), PGlite and the MemberAccountSimulator.
import { exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { MemberAccountSimulator, SIM_OTP_CODE, SimPasskeyDevice, fixedClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { staffFor } from '../test-staff.ts';
import { AuditService } from '../audit/service.ts';
import { createApp, type App } from '../app.ts';
import type { Database } from '../db.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { FundingLinks } from '../billing/funding-links.ts';
import { linkRef } from '../ops/external-ref.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { PerDiemFunderService } from './per-diem-funder.ts';

const NOW = new Date('2026-12-10T09:00:00Z');
const PROVIDER = 'sim';
const KEY = 'funder-key-0001';
const WHY = 'Choose one of your funders';

let db: TestDatabase;
let on: App;
let noLinks: App;
let off: App;
let unbound: App;
let withStaff: App;
let staffKeys: Awaited<ReturnType<typeof generateKeyPair>>;
let links: FundingLinks;
const sim = new MemberAccountSimulator(fixedClock('2026-10-01T00:00:00Z'));
const identity = new InMemoryIdentityRepository();
interface Person {
  partyId: string;
  access: string;
  stepUp: string;
}
let institution: string;
let phones = 0;
let seq = 0;

async function build(o: { perDiem: boolean; bound: boolean; funderLink: boolean; staffJwks?: JWK[] }, signingKey: Awaited<ReturnType<typeof generateSigningKey>>): Promise<App> {
  const host = new SimulatorHost();
  if (o.bound) {
    host.registry.register('member-account', PROVIDER, () => sim);
    host.registry.bind({ capability: 'member-account', market: 'IL', provider: PROVIDER, mode: 'sandbox' });
  }
  return createApp({ db, registry: host.registry, market: 'IL', identity, signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, ...(o.staffJwks ? { staffJwks: o.staffJwks } : {}), flags: new StaticFlags(undefined, { 'wallet.perDiem': o.perDiem, 'wallet.funderLink': o.funderLink }) });
}

/** An admin-console staff token (the `staffToken` helper of `identity/evidence-handlers.test.ts`): ES256, iss zuz-admin, aud zuz-api:admin. */
const staffToken = (sub: string, roles: string[]) =>
  staffFor(db, sub, roles, { key: staffKeys.privateKey, now: NOW }).then((x) => x.token(NOW));

async function person(): Promise<Person> {
  const phone = `+97250155${String(1000 + ++phones)}`;
  const s = on.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Phone' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Phone', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  return { partyId: principal.partyId, access, stepUp: (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken };
}

const verify = (partyId: string) =>
  db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, 'T1', 'IL', 'simulator', 'approved', $3, $3::timestamptz + interval '1 day', $3)`, [`kyc-${partyId}`, partyId, NOW]);

/** A funder: a signed-in person, T1-verified unless said otherwise, with a first name. */
async function funder(first: string, o: { verified?: boolean } = {}): Promise<Person> {
  const p = await person();
  await on.services.displayNames.set(p.partyId, { firstName: first, lastName: 'Cohen' }, NOW);
  if (o.verified !== false) await verify(p.partyId);
  return p;
}

async function enrol(memberPartyId: string, o: { status?: string; account?: boolean; funderPartyId?: string | null; institutionId?: string } = {}): Promise<string> {
  const id = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, funder_party_id, status) values ($1, $2, 'Roster Fullname', $3, $4, $5)`, [id, o.institutionId ?? institution, memberPartyId, o.funderPartyId ?? null, o.status ?? 'active']);
  if (o.account === false) return id;
  // A real bank account at the simulator, so a funder's report reads it.
  const home = `h:fn${++seq}`;
  const opened = await sim.openAccount({ subjectId: id, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415559${String(1000 + seq)}` } }, `open-${id}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: PROVIDER, externalId: opened.accountRef });
  sim.fundHome(home, money(100_000n, 'USD'));
  return id;
}

async function membership(memberPartyId: string, funderPartyId: string, status: string): Promise<void> {
  await db.query(
    `insert into billing.membership (id, idempotency_key, member_party_id, funder_party_id, plan_code, plan_version, status, term_months, price_minor, currency, created_at, updated_at)
     values ($1, $2, $3, $4, 'club', 1, $5, 10, 4900, 'USD', $6, $6)`,
    [uuidv7(NOW), `fm-${++seq}-0000000`, memberPartyId, funderPartyId, status, NOW],
  );
}

async function fundingLink(memberPartyId: string, funderPartyId: string, source: 'funder_invite' | 'institution_link'): Promise<string> {
  const inviteId = uuidv7(NOW);
  const n = ++seq;
  if (source === 'funder_invite') {
    await db.query(
      `insert into billing.funding_link_invite (id, idempotency_key, kind, funder_party_id, member_name, contact_kind, contact, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
       values ($1, $2, 'from_funder', $3, 'Dana Example', 'email', $4, $5, 'open', $6, $6, $3, $6)`,
      [inviteId, `fk-${n}-00000000`, funderPartyId, `dana${n}@example.com`, `hash-${inviteId}`, NOW],
    );
  } else {
    await db.query(
      `insert into billing.funding_link_invite (id, idempotency_key, kind, member_party_id, org_member_id, institution_id, recipient_hash, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
       values ($1, $2, 'from_institution', $3, $4, $5, $6, $7, 'open', $8, $8, $9, $8)`,
      [inviteId, `fk-${n}-00000000`, memberPartyId, uuidv7(NOW), institution, `rh-${n}`, `hash-${inviteId}`, NOW, uuidv7(NOW)],
    );
  }
  return (await db.transaction((tx) => links.record(tx, { inviteId, memberPartyId, funderPartyId, source }, NOW))).linkId;
}

const call = (app: App, who: { access: string; stepUp?: string } | undefined, method: string, url: string, o: { body?: unknown; key?: string | null; stepUp?: boolean } = {}) =>
  dispatch(app, {
    method,
    url: `/v1${url}`,
    headers: { ...(who ? { authorization: `Bearer ${who.access}` } : {}), ...(method === 'POST' && o.key !== null ? { 'idempotency-key': o.key ?? KEY } : {}), ...(o.stepUp !== false && who?.stepUp && method === 'POST' ? { 'x-step-up': who.stepUp } : {}) },
    rawBody: o.body === undefined ? '' : JSON.stringify(o.body),
    now: NOW,
  });
const getF = (app: App, who: Person | undefined, e: string) => call(app, who, 'GET', `/per-diem/${e}/funder`);
const setF = (app: App, who: Person | undefined, e: string, funderId: unknown, o: { key?: string | null; stepUp?: boolean } = {}) => call(app, who, 'POST', `/per-diem/${e}/funder`, { body: { funderId }, ...o });
const delF = (app: App, who: Person | undefined, e: string) => call(app, who, 'DELETE', `/per-diem/${e}/funder`);
const funded = (who: Person) => call(on, who, 'GET', '/funded-per-diems');
const report = (who: Person, e: string) => call(on, who, 'GET', `/per-diem/${e}/report?month=2026-11`);

const column = async (e: string) => (await db.query<{ funder_party_id: string | null }>('select funder_party_id from org.member where id = $1', [e])).rows[0]!.funder_party_id;
const audits = async (e: string, action: string) => (await db.query<{ actor_id: string; actor_role: string; payload: Record<string, unknown> }>('select actor_id, actor_role, payload from audit.entry where subject = $1 and action = $2', [e, action])).rows;
const code = (r: { body?: unknown }) => (r.body as { code: string }).code;
const noTrace = (body: unknown) => ({ ...(body as Record<string, unknown>), traceId: undefined });

beforeAll(async () => {
  db = await createTestDatabase();
  const signingKey = await generateSigningKey();
  on = await build({ perDiem: true, bound: true, funderLink: true }, signingKey);
  noLinks = await build({ perDiem: true, bound: true, funderLink: false }, signingKey);
  off = await build({ perDiem: false, bound: true, funderLink: true }, signingKey);
  unbound = await build({ perDiem: true, bound: false, funderLink: true }, signingKey);
  staffKeys = await generateKeyPair('ES256');
  withStaff = await build({ perDiem: true, bound: true, funderLink: true, staffJwks: [{ ...(await exportJWK(staffKeys.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' }] }, signingKey);
  links = new FundingLinks({ db, flags: on.services.flags });
  institution = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Alef', 'IL')`, [institution]);
  await on.services.plans.ensurePlan('club', 'Zuz');
  await on.services.plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
}, 60_000);
afterAll(() => db.close());

describe('GET /per-diem/{id}/funder (T-1362)', () => {
  it('lists only the running-membership funder, with its name, source and verified, and no current', async () => {
    const m = await person();
    const [f1, f2] = [await funder('Ben'), await funder('Cal')];
    await membership(m.partyId, f1.partyId, 'active');
    await membership(m.partyId, f2.partyId, 'cancelled');
    const e = await enrol(m.partyId);
    const r = await getF(on, m, e);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ candidates: [{ funderId: f1.partyId, name: 'Ben C.', source: 'membership', verified: true }] });
  });

  it('an unverified candidate is listed with verified false and cannot be confirmed (owner Q8) until it passes T1; nothing is written meanwhile', async () => {
    const m = await person();
    const f5 = await funder('Eli', { verified: false });
    await membership(m.partyId, f5.partyId, 'active');
    const e = await enrol(m.partyId);
    expect((await getF(on, m, e)).body).toEqual({ candidates: [{ funderId: f5.partyId, name: 'Eli C.', source: 'membership', verified: false }] });
    const stranger = await setF(on, m, e, uuidv7(NOW));
    const refused = await setF(on, m, e, f5.partyId);
    expect([refused.status, code(refused), (refused.body as { detail?: string }).detail ?? (refused.body as { message?: string }).message]).toEqual([422, 'VALIDATION_FAILED', WHY]);
    expect(noTrace(refused.body)).toEqual(noTrace(stranger.body));
    expect(await column(e)).toBeNull();
    expect(await audits(e, 'per_diem.funder.confirmed')).toHaveLength(0);
    await verify(f5.partyId);
    expect((await setF(on, m, e, f5.partyId)).status).toBe(200);
    expect(await column(e)).toBe(f5.partyId);
  });

  it('shows current (with name and verified) and leaves it out of the candidates; a funder with no name has no name key', async () => {
    const m = await person();
    const f1 = await funder('Ben');
    const f3 = await person();
    await verify(f3.partyId);
    await membership(m.partyId, f1.partyId, 'active');
    await fundingLink(m.partyId, f3.partyId, 'funder_invite');
    const e = await enrol(m.partyId, { funderPartyId: f1.partyId });
    const b = (await getF(on, m, e)).body as { current: unknown; candidates: Record<string, unknown>[] };
    expect(b.current).toEqual({ funderId: f1.partyId, name: 'Ben C.', verified: true });
    expect(b.candidates).toEqual([{ funderId: f3.partyId, source: 'funder_invite', verified: true }]);
    expect('name' in b.candidates[0]!).toBe(false);
    expect(JSON.stringify(b)).not.toMatch(/phone|email|plan|Roster Fullname/i);
  });
});

describe('POST /per-diem/{id}/funder (T-1362)', () => {
  it('confirms F1: 200, the column is F1, one audit row; F1 then lists the enrolment and reads its report without memos; a replay with the same key is the same body and one audit row', async () => {
    const m = await person();
    const f1 = await funder('Ben');
    await membership(m.partyId, f1.partyId, 'active');
    const e = await enrol(m.partyId);
    expect((await funded(f1)).body).toEqual({ items: [] });
    const r = await setF(on, m, e, f1.partyId);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ current: { funderId: f1.partyId, name: 'Ben C.', verified: true }, candidates: [] });
    expect(await column(e)).toBe(f1.partyId);
    const rows = await audits(e, 'per_diem.funder.confirmed');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: m.partyId, actor_role: 'member', payload: { funderId: f1.partyId } });
    expect(JSON.stringify(rows[0])).not.toContain('Ben');
    expect(((await funded(f1)).body as { items: { enrolmentId: string }[] }).items.map((i) => i.enrolmentId)).toEqual([e]);
    const rep = await report(f1, e);
    expect(rep.status).toBe(200);
    for (const row of (rep.body as { rows: Record<string, unknown>[] }).rows) expect('memo' in row).toBe(false);
    const again = await setF(on, m, e, f1.partyId);
    expect([again.status, noTrace(again.body)]).toEqual([200, noTrace(r.body)]);
    expect(await audits(e, 'per_diem.funder.confirmed')).toHaveLength(1);
  });

  it('without a step-up it is 401 STEP_UP_REQUIRED and nothing is written; a bad key is 422', async () => {
    const m = await person();
    const f1 = await funder('Ben');
    await membership(m.partyId, f1.partyId, 'active');
    const e = await enrol(m.partyId);
    const r = await setF(on, m, e, f1.partyId, { stepUp: false });
    expect([r.status, code(r)]).toEqual([401, 'STEP_UP_REQUIRED']);
    expect((await setF(on, m, e, f1.partyId, { key: 'short' })).status).toBe(422);
    expect(await column(e)).toBeNull();
    expect(await audits(e, 'per_diem.funder.confirmed')).toHaveLength(0);
  });

  it('a non-candidate (a cancelled-membership funder, a random id, a malformed id) is the same 422 and nothing is written', async () => {
    const m = await person();
    const f2 = await funder('Cal');
    await membership(m.partyId, f2.partyId, 'cancelled');
    const e = await enrol(m.partyId);
    const a = await setF(on, m, e, f2.partyId);
    const b = await setF(on, m, e, uuidv7(NOW));
    const c = await setF(on, m, e, 'nope');
    for (const r of [a, b, c]) expect([r.status, code(r)]).toEqual([422, 'VALIDATION_FAILED']);
    expect(noTrace(a.body)).toEqual(noTrace(b.body));
    expect(noTrace(a.body)).toEqual(noTrace(c.body));
    expect(JSON.stringify(a.body)).toContain(WHY);
    expect(await column(e)).toBeNull();
    expect(await audits(e, 'per_diem.funder.confirmed')).toHaveLength(0);
  });

  it('with F1 set, another candidate F3 is 409 IDEMPOTENCY_CONFLICT funder_set and F1 stays', async () => {
    const m = await person();
    const [f1, f3] = [await funder('Ben'), await funder('Gil')];
    await membership(m.partyId, f1.partyId, 'active');
    await fundingLink(m.partyId, f3.partyId, 'funder_invite');
    const e = await enrol(m.partyId, { funderPartyId: f1.partyId });
    const r = await setF(on, m, e, f3.partyId);
    expect([r.status, code(r), (r.body as { reason?: string }).reason]).toEqual([409, 'IDEMPOTENCY_CONFLICT', 'funder_set']);
    expect(await column(e)).toBe(f1.partyId);
  });

  it('two concurrent POSTs with F1 and F3: exactly one funder ends set, the other answers 409', async () => {
    for (let round = 0; round < 3; round += 1) {
      const m = await person();
      const [f1, f3] = [await funder('Ben'), await funder('Gil')];
      await membership(m.partyId, f1.partyId, 'active');
      await fundingLink(m.partyId, f3.partyId, 'funder_invite');
      const e = await enrol(m.partyId);
      const [a, b] = await Promise.all([setF(on, m, e, f1.partyId, { key: 'concurrent-key-a' }), setF(on, m, e, f3.partyId, { key: 'concurrent-key-b' })]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      const winner = a.status === 200 ? f1.partyId : f3.partyId;
      expect(await column(e)).toBe(winner);
      expect(await audits(e, 'per_diem.funder.confirmed')).toHaveLength(1);
    }
  });

  it('a free funding link: F4 (institution_link, verified) is listed and confirmable while wallet.funderLink is on; with it off F4 is not listed and POST is the same 422; once the link ends the confirmed view stays (Q7)', async () => {
    const m = await person();
    const f4 = await funder('Dov');
    const linkId = await fundingLink(m.partyId, f4.partyId, 'institution_link');
    const e = await enrol(m.partyId);
    expect((await getF(on, m, e)).body).toEqual({ candidates: [{ funderId: f4.partyId, name: 'Dov C.', source: 'institution_link', verified: true }] });
    expect((await getF(noLinks, m, e)).body).toEqual({ candidates: [] });
    const refused = await setF(noLinks, m, e, f4.partyId);
    expect([refused.status, code(refused)]).toEqual([422, 'VALIDATION_FAILED']);
    expect(await column(e)).toBeNull();
    expect((await setF(on, m, e, f4.partyId)).status).toBe(200);
    expect((await links.end(linkId, m.partyId, NOW)).result).toBe('ended');
    expect(await column(e)).toBe(f4.partyId);
    expect(((await getF(on, m, e)).body as { current: { funderId: string } }).current.funderId).toBe(f4.partyId);
    expect(((await funded(f4)).body as { items: unknown[] }).items).toHaveLength(1);
    expect((await report(f4, e)).status).toBe(200);
    // The same funder again is a replay even though the link is gone; another funder is refused as before.
    expect((await setF(on, m, e, f4.partyId)).status).toBe(200);
  });
});

describe('DELETE /per-diem/{id}/funder (T-1362, T-1398)', () => {
  it('removes F1: 200 removed true with the candidates and no current, the column is null, one removed audit row, F1 sees nothing and F1 reads 404 like a random id; a second DELETE is 200 removed false with the same candidates and no second row; no key or step-up is needed', async () => {
    const m = await person();
    const f1 = await funder('Ben');
    await membership(m.partyId, f1.partyId, 'active');
    const e = await enrol(m.partyId);
    expect((await setF(on, m, e, f1.partyId)).status).toBe(200);
    const stranger = noTrace((await report(f1, uuidv7(NOW))).body);
    const r = await delF(on, m, e);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ removed: true, candidates: [{ funderId: f1.partyId, name: 'Ben C.', source: 'membership', verified: true }] });
    expect(r.body).not.toHaveProperty('current');
    expect(await column(e)).toBeNull();
    const rows = await audits(e, 'per_diem.funder.removed');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: m.partyId, actor_role: 'member', payload: { funderId: f1.partyId } });
    expect((await funded(f1)).body).toEqual({ items: [] });
    const rep = await report(f1, e);
    expect([rep.status, noTrace(rep.body)]).toEqual([404, stranger]);
    const again = await delF(on, m, e);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ...(r.body as object), removed: false });
    expect(await audits(e, 'per_diem.funder.removed')).toHaveLength(1);
    // Removing a view needs no confirmation and the member may choose again.
    expect((await setF(on, m, e, f1.partyId)).status).toBe(200);
  });

  it('a member with no funder ever set: 200 removed false, no audit row', async () => {
    const m = await person();
    const f1 = await funder('Ben');
    await membership(m.partyId, f1.partyId, 'active');
    const e = await enrol(m.partyId);
    const r = await delF(on, m, e);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ removed: false, candidates: [{ funderId: f1.partyId }] });
    expect(r.body).not.toHaveProperty('current');
    expect(await audits(e, 'per_diem.funder.removed')).toHaveLength(0);
    expect(await column(e)).toBeNull();
  });

  it('does not read the column after its commit: a confirm landing right after the commit leaves the answer removed true with no current, while GET then shows it', async () => {
    const m = await person();
    const f1 = await funder('Ben');
    const f3 = await funder('Dan');
    await membership(m.partyId, f1.partyId, 'active');
    await fundingLink(m.partyId, f3.partyId, 'funder_invite');
    const e = await enrol(m.partyId, { funderPartyId: f1.partyId });
    const wrapped: Database = {
      query: (t, p) => db.query(t, p),
      transaction: async (fn) => {
        const out = await db.transaction(fn);
        await db.query('update org.member set funder_party_id = $1 where id = $2', [f3.partyId, e]);
        return out;
      },
    };
    const svc = new PerDiemFunderService({
      db: wrapped,
      flags: new StaticFlags(undefined, { 'wallet.perDiem': true, 'wallet.funderLink': true }),
      links,
      kyc: { isApproved: async () => true },
      displayNames: on.services.displayNames,
      audit: new AuditService(db),
      provider: PROVIDER,
    });
    const r = await svc.remove(m.partyId, e, NOW);
    expect(r.removed).toBe(true);
    expect(r).not.toHaveProperty('current');
    expect(await column(e)).toBe(f3.partyId);
    expect(((await getF(on, m, e)).body as { current?: { funderId: string } }).current?.funderId).toBe(f3.partyId);
  });
});

describe('who may call (T-1362)', () => {
  it('another member, the funder themself and an institution staff member are all 404 NOT_FOUND on all three, and write nothing', async () => {
    const m = await person();
    const f1 = await funder('Ben');
    const other = await person();
    const staff = await person();
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [staff.partyId, institution]);
    await membership(m.partyId, f1.partyId, 'active');
    await membership(other.partyId, f1.partyId, 'active');
    const e = await enrol(m.partyId);
    expect((await setF(on, m, e, f1.partyId)).status).toBe(200);
    const before = await audits(e, 'per_diem.funder.removed');
    const unknown = noTrace((await getF(on, other, uuidv7(NOW))).body);
    for (const who of [other, f1, staff]) {
      const rs = [await getF(on, who, e), await setF(on, who, e, f1.partyId), await delF(on, who, e)];
      for (const r of rs) expect([r.status, code(r), noTrace(r.body)]).toEqual([404, 'NOT_FOUND', unknown]);
    }
    expect(await column(e)).toBe(f1.partyId);
    expect(await audits(e, 'per_diem.funder.removed')).toEqual(before);
  });

  it('an admin-console staff token is 403 FORBIDDEN on all three, whether the id is the member\'s or random (the same detail), and writes nothing', async () => {
    const m = await person();
    const f1 = await funder('Ben');
    await membership(m.partyId, f1.partyId, 'active');
    const e = await enrol(m.partyId);
    expect((await setF(on, m, e, f1.partyId)).status).toBe(200);
    const staff = { access: await staffToken('carol', ['support']) };
    const confirmed0 = await audits(e, 'per_diem.funder.confirmed');
    const removed0 = await audits(e, 'per_diem.funder.removed');
    const answers = [];
    for (const id of [e, uuidv7(NOW)]) {
      for (const r of [await call(withStaff, staff, 'GET', `/per-diem/${id}/funder`), await call(withStaff, staff, 'POST', `/per-diem/${id}/funder`, { body: { funderId: f1.partyId } }), await call(withStaff, staff, 'DELETE', `/per-diem/${id}/funder`)]) {
        expect([r.status, code(r)]).toEqual([403, 'FORBIDDEN']);
        answers.push((r.body as { detail?: string }).detail);
      }
    }
    expect(answers[0]).toBeTruthy();
    expect(new Set(answers).size).toBe(1);
    expect(await column(e)).toBe(f1.partyId);
    expect(await audits(e, 'per_diem.funder.confirmed')).toEqual(confirmed0);
    expect(await audits(e, 'per_diem.funder.removed')).toEqual(removed0);
  });

  it('an enrolment with no per-diem account, a removed one and a malformed id answer the same 404', async () => {
    const m = await person();
    const f1 = await funder('Ben');
    await membership(m.partyId, f1.partyId, 'active');
    const none = await enrol(m.partyId, { account: false });
    const gone = await enrol(m.partyId, { status: 'removed' });
    for (const e of [none, gone, 'not-a-uuid']) {
      for (const r of [await getF(on, m, e), await setF(on, m, e, f1.partyId), await delF(on, m, e)]) expect([r.status, code(r)]).toEqual([404, 'NOT_FOUND']);
    }
    expect(await column(none)).toBeNull();
    expect(await column(gone)).toBeNull();
  });

  it('an enrolment set removed after F1 was confirmed: F1 sees a stranger and GET by the member is 404', async () => {
    const m = await person();
    const f1 = await funder('Ben');
    await membership(m.partyId, f1.partyId, 'active');
    const e = await enrol(m.partyId);
    expect((await setF(on, m, e, f1.partyId)).status).toBe(200);
    expect(((await funded(f1)).body as { items: unknown[] }).items).toHaveLength(1);
    await db.query(`update org.member set status = 'removed' where id = $1`, [e]);
    expect((await funded(f1)).body).toEqual({ items: [] });
    const stranger = noTrace((await report(f1, uuidv7(NOW))).body);
    const rep = await report(f1, e);
    expect([rep.status, noTrace(rep.body)]).toEqual([404, stranger]);
    expect((await getF(on, m, e)).status).toBe(404);
  });

  it('no bearer is 401', async () => {
    const e = uuidv7(NOW);
    expect((await getF(on, undefined, e)).status).toBe(401);
    expect((await delF(on, undefined, e)).status).toBe(401);
  });
});

describe('flags (T-1362)', () => {
  it('wallet.perDiem off, and on with no member-account binding, answer 404 FEATURE_OFF on all three, even without a step-up', async () => {
    const m = await person();
    const f1 = await funder('Ben');
    await membership(m.partyId, f1.partyId, 'active');
    const e = await enrol(m.partyId);
    for (const app of [off, unbound]) {
      const rs = [await getF(app, m, e), await setF(app, m, e, f1.partyId, { stepUp: false }), await delF(app, m, e)];
      for (const r of rs) expect([r.status, code(r)]).toEqual([404, 'FEATURE_OFF']);
    }
    expect(await column(e)).toBeNull();
  });
});
