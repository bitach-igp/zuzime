// TST-WAL-002 route (T-1290, REQ-WAL-002, REQ-INS-029): POST /institutions/{id}/members/{memberId}/per-diem opens a student's per-diem for the
// institution's own finance staff and admins, with an Idempotency-Key and a step-up, behind `wallet.perDiem`. Over dispatch(app), PGlite and the
// MemberAccountSimulator bound through the registry; the port is spied on to count calls. The rule of
// per-diem-eligibility.ts is wired as a deployment wires it; an app that does not state its bank binding opens nothing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { MemberAccountSimulator, SIM_OTP_CODE, SimPasskeyDevice, fixedClock, type OpenMemberAccountInput, type OpenedMemberAccount } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { getMarker } from '../ops/workflow-marker.ts';
import type { OwnerDetailsReader, SubAccountOwnerDetails } from './sub-accounts.ts';
import { testPii } from '../test-accounts.ts';
import { decideKyb } from '../test-institution.ts';
import { PERDIEM_ACCOUNT_REF, PERDIEM_OWNER_REF } from './member-accounts.ts';
import { openKeySubject, PER_DIEM_OPEN_KEY_KIND } from './member-account-handlers.ts';

const NOW = new Date('2026-12-08T09:00:00Z');
/** The provider of the institution-banking simulator: perDiemHome only hands a home to the vendor that holds it. */
const PROVIDER = 'simulator';

class SpySim extends MemberAccountSimulator {
  calls: OpenMemberAccountInput[] = [];
  override async openAccount(input: OpenMemberAccountInput, key: string): Promise<OpenedMemberAccount> {
    this.calls.push(input);
    return super.openAccount(input, key);
  }
}

let db: TestDatabase;
let host: SimulatorHost;
const sim = new SpySim(fixedClock('2026-12-01T00:00:00Z'));
const identity = new InMemoryIdentityRepository();
let on: App;
let off: App;
let wired: App;
let signing: Awaited<ReturnType<typeof generateSigningKey>>;

interface Staff {
  partyId: string;
  token: string;
  stepUp: string;
}
let finance: Staff;
let admin: Staff;
let staff: Staff;
let otherFinance: Staff;
let INST: string;
let OTHER: string;
let n = 0;
let platformEntityRef = '';
/** The owner details as the real reader (FundingDetailsService.read) answered them, read BEFORE the service's transaction: PGlite has one connection. */
const details = new Map<string, SubAccountOwnerDetails | undefined>();
const owners: OwnerDetailsReader = { read: async (partyId) => details.get(partyId) };

const sessions: Record<string, SimPasskeyDevice> = {};

async function build(flag: boolean, signingKey: Awaited<ReturnType<typeof generateSigningKey>>, stated: boolean, extra: Partial<Parameters<typeof createApp>[0]> = {}): Promise<App> {
  host.registry.register('member-account', PROVIDER, () => sim);
  host.registry.bind({ capability: 'member-account', market: 'IL', provider: PROVIDER, mode: 'sandbox' });
  return createApp({
    db,
    registry: host.registry,
    market: 'IL',
    identity,
    signingKey,
    issuer: 'https://api.zuz.example',
    clock: () => NOW,
    flags: new StaticFlags(undefined, { 'wallet.perDiem': flag, 'institutions.usBanking': true }),
    usBankingPlatformEntityRef: platformEntityRef,
    memberAccountOwners: owners,
    ...(stated ? { appEnv: 'test' as const, perDiem: { crowdedBinding: 'sandbox' as const } } : {}),
    ...extra,
  });
}

/** A person signed up with OTP and a passkey, so their token can step up. */
async function signUp(app: App, phone: string): Promise<{ partyId: string; token: string; device: SimPasskeyDevice }> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Console' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Console', response: await device.register(r1.options!) });
  return { partyId: (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId, token: r2.tokens!.accessToken, device };
}

async function staffMember(phone: string, institution: string, role: 'finance' | 'admin' | 'staff', roleClaim: string): Promise<Staff> {
  const p = await signUp(on, phone);
  await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, $3)`, [p.partyId, institution, role]);
  await on.services.identity.setUserRoles(p.partyId, ['member', roleClaim]);
  const token = (await on.services.tokens.issue({ partyId: p.partyId, deviceId: 'web', roles: [roleClaim] })).accessToken;
  const principal = await on.services.tokens.verifyAccess(token);
  const su = await on.services.stepUp.start(principal);
  const stepUp = (await on.services.stepUp.complete(principal, await p.device.authenticate(su.options))).stepUpToken;
  sessions[token] = p.device;
  return { partyId: p.partyId, token, stepUp };
}

/** An institution banking in its own master, as the simulated bank approves it, or a platform sub-account (no home). */
async function institution(kind: 'own' | 'platform'): Promise<string> {
  const id = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
  await decideKyb(db, id, 'approved');
  n += 1;
  const input = kind === 'own' ? { holder: 'institution' as const, usEntity: { legalName: `ent_ok Friends ${n}`, ein: '12-3456789' } } : { holder: 'platform' as const };
  await on.services.usBanking.link(id, uuidv7(NOW), input, `link-${n}-key-0001`, '198.51.100.4', NOW);
  const ref = (await on.services.usBanking.account(id))?.ref;
  if (kind === 'own' && ref) await on.services.usBanking.onProviderApplication(ref, host.simulators['institution-banking'].decide(ref), NOW);
  return id;
}

const ADULT = '1990-05-05';
/** An active enrolment whose student has stored owner details (a name, an email, a date of birth unless it is `null`; the mobile is the account's). */
async function enrolment(institutionId: string, o: { details?: boolean; email?: string; dateOfBirth?: string | null } = {}): Promise<{ id: string; party: string }> {
  n += 1;
  const student = { partyId: uuidv7(NOW) };
  await identity.createUser({ partyId: student.partyId, phone: `+97250124${String(1000 + n)}`, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
  if (o.details !== false) await on.services.fundingDetails.set(student.partyId, { firstName: 'Noa', lastName: 'Example', email: o.email ?? `student${n}@example.test`, ...(o.dateOfBirth === null ? {} : { dateOfBirth: o.dateOfBirth ?? ADULT }) }, NOW);
  details.set(student.partyId, await on.services.fundingDetails.read(student.partyId));
  const id = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, institutionId, student.partyId]);
  return { id, party: student.partyId };
}

const open = (app: App, who: Staff | undefined, institution: string, member: string, o: { key?: string | null; stepUp?: string | null } = {}) => {
  const headers: Record<string, string> = {};
  if (who) headers['authorization'] = `Bearer ${who.token}`;
  if (o.key !== null) headers['idempotency-key'] = o.key ?? `open-${uuidv7()}`;
  if (o.stepUp !== null && who) headers['x-step-up'] = o.stepUp ?? who.stepUp;
  return dispatch(app, { method: 'POST', url: `/v1/institutions/${institution}/members/${member}/per-diem`, headers, rawBody: '', now: NOW });
};

const refs = (id: string) => db.query<{ entity_type: string; external_id: string }>(`select entity_type, external_id from ops.external_ref where entity_id = $1 and entity_type like 'perdiem_%' order by entity_type`, [id]);
const problem = (r: { body?: unknown }) => r.body as { code: string; detailsRequired?: boolean; eligibilityRequired?: boolean; field?: string; reason?: string };

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  const platform = await host.simulators['institution-banking'].createEntity({ holder: 'platform', institutionId: uuidv7(NOW), legalName: 'holder_platform_subaccounts Israel Global Pay, LLC', ein: '98-7654321', idempotencyKey: 'platform-setup-0001' });
  host.simulators['institution-banking'].decide(platform.entityRef);
  platformEntityRef = platform.entityRef;
  const signingKey = await generateSigningKey();
  signing = signingKey;
  on = await build(true, signingKey, true);
  off = await build(false, signingKey, true);
  wired = await build(true, signingKey, false);
  INST = await institution('own');
  OTHER = await institution('own');
  finance = await staffMember('+972501240001', INST, 'finance', 'org_finance');
  admin = await staffMember('+972501240002', INST, 'admin', 'org_admin');
  staff = await staffMember('+972501240003', INST, 'staff', 'org_staff');
  otherFinance = await staffMember('+972501240004', OTHER, 'finance', 'org_finance');
}, 120_000);
afterAll(() => db.close());

describe('POST /institutions/{id}/members/{memberId}/per-diem (T-1290, TST-WAL-002)', () => {
  it('finance opens the account: 200 open, created, the owner, account and card refs stored, none in the body', async () => {
    const e = await enrolment(INST);
    sim.calls = [];
    const r = await open(on, finance, INST, e.id);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ enrolmentId: e.id, status: 'open', created: true });
    expect(sim.calls).toHaveLength(1);
    expect((await refs(e.id)).rows.map((x) => x.entity_type)).toEqual(['perdiem_account', 'perdiem_card', 'perdiem_owner']);
    for (const x of (await refs(e.id)).rows) expect(JSON.stringify(r.body)).not.toContain(x.external_id);
  });

  it('a member id in capitals opens under the lower-case id, so a claim is made under the id staff release by (T-2052)', async () => {
    const e = await enrolment(INST);
    sim.calls = [];
    const r = await open(on, finance, INST, e.id.toUpperCase());
    expect(r.body).toEqual({ enrolmentId: e.id, status: 'open', created: true });
    expect(sim.calls.map((c) => c.subjectId)).toEqual([e.id]);
  });

  it('an admin of the institution may open one too', async () => {
    const e = await enrolment(INST);
    expect((await open(on, admin, INST, e.id)).body).toMatchObject({ status: 'open', created: true });
  });

  it('the same call again answers 200 created false with no second port call, whatever the key', async () => {
    const e = await enrolment(INST);
    sim.calls = [];
    const key = `same-key-${uuidv7()}`;
    const a = await open(on, finance, INST, e.id, { key });
    const b = await open(on, finance, INST, e.id, { key });
    const c = await open(on, finance, INST, e.id);
    expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
    expect([(a.body as { created: boolean }).created, (b.body as { created: boolean }).created, (c.body as { created: boolean }).created]).toEqual([true, false, false]);
    expect(sim.calls).toHaveLength(1);
    expect((await refs(e.id)).rows).toHaveLength(3);
  });

  it('the same key for a different member of the institution is 409 IDEMPOTENCY_CONFLICT with no port call and no refs; the same key for the first member still replays', async () => {
    const a = await enrolment(INST);
    const b = await enrolment(INST);
    const key = `bound-key-${uuidv7()}`;
    expect((await open(on, finance, INST, a.id, { key })).body).toMatchObject({ created: true });
    sim.calls = [];
    const r = await open(on, finance, INST, b.id, { key });
    expect([r.status, problem(r).code]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect(sim.calls).toHaveLength(0);
    expect((await refs(b.id)).rows).toHaveLength(0);
    expect((await open(on, finance, INST, a.id, { key })).body).toMatchObject({ created: false });
    expect((await getMarker(db, PER_DIEM_OPEN_KEY_KIND, openKeySubject(INST, key)))).toBe(a.id);
    // The binding is per institution: another institution's finance may use the same string for its own member.
    const c = await enrolment(OTHER);
    expect((await open(on, otherFinance, OTHER, c.id, { key })).status).toBe(200);
  });

  it('the claim is written before the service runs: a call that fails after it (no owner details) still binds the key to that member', async () => {
    const a = await enrolment(INST, { details: false });
    const b = await enrolment(INST);
    const key = `claim-first-${uuidv7()}`;
    sim.calls = [];
    expect(problem(await open(on, finance, INST, a.id, { key })).detailsRequired).toBe(true);
    expect(await getMarker(db, PER_DIEM_OPEN_KEY_KIND, openKeySubject(INST, key))).toBe(a.id);
    const r = await open(on, finance, INST, b.id, { key });
    expect([r.status, problem(r).code]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect(sim.calls).toHaveLength(0);
  });

  it('a call that failed after the claim, then the same key and member once the details exist, reaches the service and opens the account', async () => {
    const e = await enrolment(INST, { details: false });
    const key = `retry-key-${uuidv7()}`;
    sim.calls = [];
    expect(problem(await open(on, finance, INST, e.id, { key })).detailsRequired).toBe(true);
    expect(sim.calls).toHaveLength(0);
    await on.services.fundingDetails.set(e.party, { firstName: 'Noa', lastName: 'Example', email: `late${++n}@example.test`, dateOfBirth: ADULT }, NOW);
    details.set(e.party, await on.services.fundingDetails.read(e.party));
    const r = await open(on, finance, INST, e.id, { key });
    expect([r.status, r.body]).toEqual([200, { enrolmentId: e.id, status: 'open', created: true }]);
    expect(sim.calls).toHaveLength(1);
  });

  it('a replay writes the audit entry when none exists for the enrolment (the insert after the commit was lost), and only once', async () => {
    const e = await enrolment(INST);
    const opened = await sim.openAccount({ subjectId: e.id, homeRef: 'h:unaudited', owner: details.get(e.party)!.owner! }, 'direct-open-key-1');
    if (!('accountRef' in opened)) throw new Error('no account');
    await linkRef(db, { entityType: PERDIEM_OWNER_REF, entityId: e.id, provider: PROVIDER, externalId: opened.ownerRef });
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: e.id, provider: PROVIDER, externalId: opened.accountRef });
    const audits = () => db.query(`select 1 from audit.entry where action = 'institution.per_diem.open' and payload->>'enrolmentId' = $1`, [e.id]);
    expect((await audits()).rows).toHaveLength(0);
    expect((await open(on, finance, INST, e.id)).body).toMatchObject({ status: 'open', created: false });
    expect((await audits()).rows).toHaveLength(1);
    await open(on, finance, INST, e.id);
    expect((await audits()).rows).toHaveLength(1);
  });

  it('two concurrent calls with one key for different members: exactly one succeeds, the other is 409, one account is opened', async () => {
    const a = await enrolment(INST);
    const b = await enrolment(INST);
    sim.calls = [];
    const key = `race-members-${uuidv7()}`;
    const rs = await Promise.all([open(on, finance, INST, a.id, { key }), open(on, finance, INST, b.id, { key })]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(rs.find((r) => r.status === 409)!.body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(sim.calls).toHaveLength(1);
    expect((await refs(a.id)).rows.length + (await refs(b.id)).rows.length).toBe(3);
  });

  it('two concurrent calls with one key open one account only', async () => {
    const e = await enrolment(INST);
    sim.calls = [];
    const key = `race-key-${uuidv7()}`;
    const [a, b] = await Promise.all([open(on, finance, INST, e.id, { key }), open(on, finance, INST, e.id, { key })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([(a.body as { created: boolean }).created, (b.body as { created: boolean }).created].sort()).toEqual([false, true]);
    expect(sim.calls).toHaveLength(1);
    expect((await refs(e.id)).rows).toHaveLength(3);
  });

  it('a second student with the same owner mobile at the bank is 409 IDEMPOTENCY_CONFLICT and leaves no refs', async () => {
    const a = await enrolment(INST);
    expect((await open(on, finance, INST, a.id)).status).toBe(200);
    const b = await enrolment(INST);
    // The bank keeps one mobile per home: give the second student the first one's account mobile.
    const mobile = sim.calls.at(-1)!.owner.mobile;
    const d = details.get(b.party) as { owner: { firstName: string; lastName: string; email: string; mobile: string } };
    details.set(b.party, { owner: { ...d.owner, mobile } });
    const r = await open(on, finance, INST, b.id);
    expect([r.status, problem(r).code]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect((await refs(b.id)).rows).toHaveLength(0);
  });

  it('no step-up is 401 STEP_UP_REQUIRED, and a stale or foreign token is too; no port call', async () => {
    const e = await enrolment(INST);
    sim.calls = [];
    for (const stepUp of [null, 'not-a-token', otherFinance.stepUp]) {
      const r = await open(on, finance, INST, e.id, { stepUp });
      expect([r.status, problem(r).code]).toEqual([401, 'STEP_UP_REQUIRED']);
    }
    expect(sim.calls).toHaveLength(0);
  });

  it('no key, a 7-character key and a 129-character key are 422; 8 and 128 are accepted', async () => {
    const e = await enrolment(INST);
    sim.calls = [];
    for (const key of [null, 'a'.repeat(7), 'a'.repeat(129)]) {
      const r = await open(on, finance, INST, e.id, { key });
      expect([r.status, problem(r).code]).toEqual([422, 'VALIDATION_FAILED']);
    }
    expect(sim.calls).toHaveLength(0);
    expect((await open(on, finance, INST, e.id, { key: 'a'.repeat(8) })).status).toBe(200);
    expect((await open(on, finance, INST, e.id, { key: 'b'.repeat(128) })).status).toBe(200);
  });

  it('no bearer is 401', async () => {
    const e = await enrolment(INST);
    expect((await open(on, undefined, INST, e.id)).status).toBe(401);
  });

  it('org_staff, finance of another institution, and a member id of another institution are 404 NOT_FOUND with no port call', async () => {
    const mine = await enrolment(INST);
    const theirs = await enrolment(OTHER);
    sim.calls = [];
    const cases: [Staff, string, string][] = [
      [staff, INST, mine.id],
      [otherFinance, INST, mine.id],
      [finance, OTHER, theirs.id],
      [finance, INST, theirs.id],
      [otherFinance, OTHER, mine.id],
      [finance, INST, uuidv7(NOW)],
      [finance, INST, 'not-a-uuid'],
    ];
    for (const [who, inst, member] of cases) {
      const r = await open(on, who, inst, member);
      expect([r.status, problem(r).code], `${inst}/${member}`).toEqual([404, 'NOT_FOUND']);
    }
    expect(sim.calls).toHaveLength(0);
    expect((await refs(mine.id)).rows).toHaveLength(0);
    expect((await refs(theirs.id)).rows).toHaveLength(0);
  });

  it('wallet.perDiem off is 404 FEATURE_OFF with no port call and no row', async () => {
    const e = await enrolment(INST);
    sim.calls = [];
    const r = await open(off, finance, INST, e.id);
    expect([r.status, problem(r).code]).toEqual([404, 'FEATURE_OFF']);
    expect(sim.calls).toHaveLength(0);
    expect((await refs(e.id)).rows).toHaveLength(0);
  });

  it('an institution with no home (a platform link) is FEATURE_OFF with no port call', async () => {
    const platformInst = await institution('platform');
    const f = await staffMember(`+97250125${String(1000 + ++n)}`, platformInst, 'finance', 'org_finance');
    const e = await enrolment(platformInst);
    sim.calls = [];
    const r = await open(on, f, platformInst, e.id);
    expect([r.status, problem(r).code]).toEqual([404, 'FEATURE_OFF']);
    expect(sim.calls).toHaveLength(0);
  });

  it('a student with no stored owner details is 422 with detailsRequired and no port call', async () => {
    const e = await enrolment(INST, { details: false });
    sim.calls = [];
    const r = await open(on, finance, INST, e.id);
    expect([r.status, problem(r).code, problem(r).detailsRequired]).toEqual([422, 'VALIDATION_FAILED', true]);
    expect(sim.calls).toHaveLength(0);
    expect((await refs(e.id)).rows).toHaveLength(0);
  });

  it('an app that states no environment and no bank binding is 422 with eligibilityRequired and no port call, even for finance with step-up', async () => {
    const e = await enrolment(INST);
    sim.calls = [];
    const r = await open(wired, finance, INST, e.id);
    expect([r.status, problem(r).code, problem(r).eligibilityRequired]).toEqual([422, 'VALIDATION_FAILED', true]);
    expect(sim.calls).toHaveLength(0);
    expect((await refs(e.id)).rows).toHaveLength(0);
  });

  it('an owner_rejected answer is 200 owner_rejected, one perdiem_owner_rejected case, and a replay opens none more', async () => {
    const e = await enrolment(INST, { email: 'ownerfail@example.test' });
    sim.calls = [];
    const r = await open(on, finance, INST, e.id);
    expect([r.status, r.body]).toEqual([200, { enrolmentId: e.id, status: 'owner_rejected', created: true }]);
    const again = await open(on, finance, INST, e.id);
    expect(again.body).toEqual({ enrolmentId: e.id, status: 'owner_rejected', created: false });
    expect(sim.calls).toHaveLength(1);
    expect((await refs(e.id)).rows.map((x) => x.entity_type)).toEqual(['perdiem_owner']);
    const cases = await db.query(`select kind from ops.case where dedupe_key = $1`, [`perdiem-owner:${e.id}`]);
    expect(cases.rows).toEqual([{ kind: 'perdiem_owner_rejected' }]);
  });

  it('an unavailable bank is 503 PROVIDER_UNAVAILABLE and stores nothing', async () => {
    const e = await enrolment(INST, { email: 'outage@example.test' });
    const r = await open(on, finance, INST, e.id);
    expect([r.status, problem(r).code]).toEqual([503, 'PROVIDER_UNAVAILABLE']);
    expect((await refs(e.id)).rows).toHaveLength(0);
  });

  it('the audit entry names the enrolment and the outcome, never a name, mobile or email; a replay adds none', async () => {
    const e = await enrolment(INST, { email: 'audited.student@example.test' });
    const before = (await db.query<{ n: string }>(`select count(*)::text as n from audit.entry where action = 'institution.per_diem.open'`)).rows[0]!.n;
    await open(on, finance, INST, e.id);
    await open(on, finance, INST, e.id);
    const rows = await db.query<{ actor_id: string; subject: string; reason: string; payload: unknown }>(`select * from audit.entry where action = 'institution.per_diem.open' order by seq`);
    expect(rows.rows).toHaveLength(Number(before) + 1);
    const mine = rows.rows.at(-1)!;
    expect(mine.actor_id).toBe(finance.partyId);
    expect(mine.payload).toEqual({ enrolmentId: e.id, outcome: 'open' });
    const text = JSON.stringify(mine);
    for (const secret of ['Noa', 'Example', 'audited.student', '+972', '+1415']) expect(text).not.toContain(secret);
  });

  it('the owner details reach the bank only through the port and are never in the response or the audit', async () => {
    const e = await enrolment(INST, { email: 'private.owner@example.test' });
    sim.calls = [];
    const r = await open(on, finance, INST, e.id);
    expect(sim.calls[0]!.owner.email).toBe('private.owner@example.test');
    expect(JSON.stringify(r.body)).not.toMatch(/private\.owner|Noa|mobile|email/);
  });
});

/** The refusals of T-2290, as the route answers them. */
const REFUSED = {
  noDate: { detailsRequired: true, field: 'dateOfBirth' },
  tooYoung: { eligibilityRequired: true, reason: 'under_minimum_age' },
  noConsent: { eligibilityRequired: true, reason: 'guardian_consent_required' },
};
/** A 422 with exactly these members beside the problem's own; no bank call, no attempt, no ref and no audit entry. */
const refusedWith = async (app: App, id: string, extra: object) => {
  sim.calls = [];
  const audits = (await db.query('select 1 from audit.entry')).rowCount;
  const r = await open(app, finance, INST, id);
  const { type: _type, title: _title, status: _status, detail, traceId: _traceId, code, ...members } = r.body as Record<string, unknown>;
  expect([r.status, code, members]).toEqual([422, 'VALIDATION_FAILED', extra]);
  expect(String(detail)).not.toMatch(/\d/);
  expect(sim.calls).toHaveLength(0);
  expect((await refs(id)).rows).toHaveLength(0);
  expect((await db.query(`select 1 from ops.workflow_marker where subject_id = $1`, [id])).rows).toHaveLength(0);
  expect((await db.query('select 1 from audit.entry')).rowCount).toBe(audits);
};

describe('who a per-diem opens for (T-2290, TST-WAL-002)', () => {
  /** The first dates of 18 and of 14 on NOW, and the day after each: one day short of the age. */
  const TABLE = [
    ['2008-12-08', 'open'],
    ['2008-12-09', REFUSED.noConsent],
    ['2012-12-08', REFUSED.noConsent],
    ['2012-12-09', REFUSED.tooYoung],
    [null, REFUSED.noDate],
  ] as const;

  /** A roster member who gives their own date through `PATCH /me/funding-details`. */
  async function rosterMember(dateOfBirth: string | null): Promise<string> {
    const e = await enrolment(INST, { details: false });
    const token = (await on.services.tokens.issue({ partyId: e.party, deviceId: 'phone', roles: ['member'] })).accessToken;
    const r = await dispatch(on, { method: 'PATCH', url: '/v1/me/funding-details', headers: { authorization: `Bearer ${token}` }, rawBody: JSON.stringify({ firstName: 'Noa', lastName: 'Example', email: `own${++n}@example.test`, ...(dateOfBirth ? { dateOfBirth } : {}) }), now: NOW });
    expect(r.status).toBe(200);
    details.set(e.party, await on.services.fundingDetails.read(e.party));
    return e.id;
  }
  /** A member whose date an approval stored, by the write that approve.ts makes on its own transaction. */
  async function joined(dateOfBirth: string | null): Promise<string> {
    const e = await enrolment(INST, { details: false });
    await db.transaction((tx) => on.services.fundingDetails.write(tx, e.party, { firstName: 'Noa', lastName: 'Example', email: `joined${++n}@example.test`, ...(dateOfBirth ? { dateOfBirth } : {}) }, NOW));
    details.set(e.party, await on.services.fundingDetails.read(e.party));
    return e.id;
  }

  it.each(TABLE)('a date of birth of %s gets the same answer whichever way it came', async (dateOfBirth, expected) => {
    for (const id of [await rosterMember(dateOfBirth), await joined(dateOfBirth)]) {
      if (expected === 'open') expect((await open(on, finance, INST, id)).body).toEqual({ enrolmentId: id, status: 'open', created: true });
      else await refusedWith(on, id, expected);
    }
  });

  it('a holder of 16 gets no answer about their age but the reason, and a second press is refused the same', async () => {
    const id = await rosterMember('2010-12-08');
    await refusedWith(on, id, REFUSED.noConsent);
    const r = await open(on, admin, INST, id);
    expect(problem(r).reason).toBe('guardian_consent_required');
    expect(JSON.stringify({ ...(r.body as object), traceId: '', type: '' })).not.toMatch(/2010|12-08|\b16\b/);
  });

  it('production opens with the live binding alone, and any other environment with the sandbox alone', async () => {
    const e = await enrolment(INST);
    for (const [appEnv, crowdedBinding] of [['prod', 'sandbox'], ['staging', 'live'], ['test', 'live']] as const) {
      await refusedWith(await build(true, signing, false, { appEnv, pii: testPii, perDiem: { crowdedBinding } }), e.id, { eligibilityRequired: true });
    }
    await refusedWith(await build(true, signing, false, { appEnv: 'prod', pii: testPii }), e.id, { eligibilityRequired: true });
    await refusedWith(await build(true, signing, false, { perDiem: { crowdedBinding: 'sandbox' } }), e.id, { eligibilityRequired: true });
    const live = await build(true, signing, false, { appEnv: 'prod', pii: testPii, perDiem: { crowdedBinding: 'live' } });
    expect((await open(live, finance, INST, e.id)).body).toMatchObject({ status: 'open', created: true });
  });

  it('who may press, the step-up and the institution\'s own bank come before the date is read', async () => {
    let reads = 0;
    const app = await build(true, signing, true, { memberAccountOwners: { read: async (p) => ((reads += 1), details.get(p)) } });
    const mine = await enrolment(INST);
    sim.calls = [];
    expect((await open(app, staff, INST, mine.id)).status).toBe(404);
    expect((await open(app, otherFinance, INST, mine.id)).status).toBe(404);
    const noStepUp = await open(app, finance, INST, mine.id, { stepUp: null });
    expect([noStepUp.status, problem(noStepUp).code]).toEqual([401, 'STEP_UP_REQUIRED']);

    const closed = await institution('own');
    await decideKyb(db, closed, 'rejected');
    const waiting = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Waiting', 'IL')`, [waiting]);
    await decideKyb(db, waiting, 'approved');
    await on.services.usBanking.link(waiting, uuidv7(NOW), { holder: 'institution', usEntity: { legalName: `ent_ok Friends ${++n}`, ein: '12-3456789' } }, `link-${n}-key-0001`, '198.51.100.4', NOW);
    for (const [name, inst] of [['KYB closed', closed], ['account not approved', waiting], ['platform-held', await institution('platform')]] as const) {
      const f = await staffMember(`+97250126${String(1000 + ++n)}`, inst, 'finance', 'org_finance');
      const r = await open(app, f, inst, (await enrolment(inst)).id);
      expect([name, r.status, problem(r).code]).toEqual([name, 404, 'FEATURE_OFF']);
    }
    expect([reads, sim.calls.length]).toEqual([0, 0]);
    expect((await open(app, finance, INST, mine.id)).status).toBe(200);
    expect(reads).toBe(1);
  });

  it('the audit entry of an open is the approval: who pressed and the enrolment, with no date', async () => {
    const id = await rosterMember('2008-12-08');
    await open(on, finance, INST, id);
    const rows = (await db.query<{ actor_id: string; payload: unknown }>(`select * from audit.entry where action = 'institution.per_diem.open' and payload->>'enrolmentId' = $1`, [id])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: finance.partyId, payload: { enrolmentId: id, outcome: 'open' } });
    expect((await db.query<{ t: string }>(`select coalesce(string_agg(payload::text || reason, '|'), '') as t from audit.entry`)).rows[0]!.t).not.toMatch(/2008-12-08|1990-05-05/);
  });
});

// T-1902: enrolments named in configuration narrow the rule outside production.
describe('per-diem for enrolments named in configuration (T-1902, TST-WAL-002)', () => {
  const named = (enrolments: string[], o: { appEnv?: 'staging' | 'prod'; crowdedBinding?: 'sandbox' | 'live' } = {}) =>
    build(true, signing, false, { appEnv: o.appEnv ?? 'staging', pii: testPii, perDiem: { enrolments, crowdedBinding: o.crowdedBinding ?? 'sandbox' } });
  const NOT_NAMED = { eligibilityRequired: true };

  it('a named adult opens; an adult who is not named is refused', async () => {
    const e = await enrolment(INST);
    const other = await enrolment(INST);
    const app = await named([e.id]);
    await refusedWith(app, other.id, NOT_NAMED);
    expect((await open(app, finance, INST, e.id)).body).toEqual({ enrolmentId: e.id, status: 'open', created: true });
    expect(sim.calls).toHaveLength(1);
  });

  it('a name on the list opens for nobody the rule refuses', async () => {
    const child = await enrolment(INST, { dateOfBirth: '2015-05-05' });
    const holder = await enrolment(INST, { dateOfBirth: '2010-05-05' });
    const unknown = await enrolment(INST, { dateOfBirth: null });
    const app = await named([child.id, holder.id, unknown.id]);
    await refusedWith(app, child.id, REFUSED.tooYoung);
    await refusedWith(app, holder.id, REFUSED.noConsent);
    await refusedWith(app, unknown.id, REFUSED.noDate);
  });

  it('a named enrolment with no owner details still answers detailsRequired', async () => {
    const e = await enrolment(INST, { details: false });
    await refusedWith(await named([e.id]), e.id, { detailsRequired: true });
  });

  it('a production app, or a live bank binding, refuses a named enrolment even when the list is wired', async () => {
    const e = await enrolment(INST);
    for (const o of [{ appEnv: 'prod' }, { crowdedBinding: 'live' }, { appEnv: 'prod', crowdedBinding: 'live' }] as const) await refusedWith(await named([e.id], o), e.id, NOT_NAMED);
  });

  it('naming an enrolment weakens no other check: a member who is not verified is still 404', async () => {
    const e = await enrolment(INST);
    await db.query(`update org.member set status = 'invited' where id = $1`, [e.id]);
    sim.calls = [];
    expect((await open(await named([e.id]), finance, INST, e.id)).status).toBe(404);
    expect(sim.calls).toHaveLength(0);
  });

  it('an account already opened still replays once the enrolment is no longer named', async () => {
    const e = await enrolment(INST);
    expect((await open(await named([e.id]), finance, INST, e.id)).body).toMatchObject({ created: true });
    sim.calls = [];
    const r = await open(await named([uuidv7(NOW)]), finance, INST, e.id);
    expect(r.body).toEqual({ enrolmentId: e.id, status: 'open', created: false });
    expect(sim.calls).toHaveLength(0);
  });
});
