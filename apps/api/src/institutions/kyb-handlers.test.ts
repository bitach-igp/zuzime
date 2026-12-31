// T-0620 KYB over HTTP (TST-INS-011, HTTP rows), through the dispatcher and PGlite. Compliance builds a record:
// people, a hand-made exception and screening results. An approval is refused with the blocking codes in the
// problem body, then succeeds. A support token reads but cannot decide, and a replayed key answers the same
// person and the same decision. A high-risk approval goes to a second compliance reviewer over HTTP. T-0926: each
// person reads with their KYC tier, and the record says whether the caller proposed the pending approval.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { staffFor, stepUpHeaders } from '../test-staff.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { approveOwn } from '../test-approvals.ts';

let db: TestDatabase;
let app: App;
let privateKey: CryptoKey;
const NOW = new Date('2026-11-10T09:00:00Z');
const CLEO = { sub: 'compliance-cleo', roles: ['compliance'] };
const CARL = { sub: 'compliance-carl', roles: ['compliance'] };
const SAM = { sub: 'support-sam', roles: ['support'] };

const token = (who: { sub: string; roles: string[] }) =>
  staffFor(db, who.sub, who.roles, { key: privateKey, now: NOW }).then((x) => x.token(NOW));
const call = async (who: { sub: string; roles: string[] }, method: string, url: string, body?: unknown, key?: string, now = NOW) =>
  dispatch(app, { method, url, headers: await stepUpHeaders(app.services.identity, { authorization: `Bearer ${await token(who)}`, ...(key ? { 'idempotency-key': key } : {}) }, NOW), rawBody: body === undefined ? '' : JSON.stringify(body), now });

async function institution(): Promise<string> {
  const id = uuidv7();
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Day School', 'US')`, [id]);
  return id;
}
async function t2Member(): Promise<string> {
  const party = uuidv7();
  await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'active', $4)`, [party, randomBytes(32), randomBytes(16), NOW]);
  await db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, 'T2', 'US', 'simulator', 'approved', $3, $3::timestamptz + interval '1 day', $3)`, [`kyc-${party}`, party, NOW]);
  return party;
}
/** A record ready for approval: checks clear by hand, exempt status excepted (a church school), one T2 control person screened clear. */
async function ready(inst: string): Promise<string> {
  for (const kind of ['registry', 'identifier', 'sanctions', 'pep']) await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/checks`, { kind, result: 'clear', evidenceRef: `kyb-file/${inst}/${kind}.pdf` });
  await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/checks`, { kind: 'exempt_status', result: 'excepted', reason: 'Church-integrated school, exempt without filing' });
  const person = (await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/people`, { fullName: 'Head of School', roles: ['control', 'signatory'], partyId: await t2Member() }, `person-${inst}`)).body as { id: string };
  for (const kind of ['sanctions', 'pep']) await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/checks`, { kind, personId: person.id, result: 'clear' });
  return person.id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => NOW });
}, 60_000);
afterAll(async () => db.close());

describe('KYB over HTTP (T-0620, TST-INS-011)', () => {
  it('compliance builds the record; an approval is refused with the blocking codes, then approved; support reads but cannot decide; keys replay', async () => {
    const inst = await institution();
    const empty = await call(SAM, 'GET', `/v1/admin/institutions/${inst}/kyb`);
    expect(empty).toMatchObject({ status: 200, body: { institutionId: inst, decision: { status: 'needs_more_info' }, people: [], checks: [] } });
    expect((empty.body as { blocking: string[] }).blocking).toContain('no_control_person');

    const person = await ready(inst);
    const added = (await call(SAM, 'GET', `/v1/admin/institutions/${inst}/kyb`)).body as { people: { id: string; partyId: string }[] };
    const again = await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/people`, { fullName: 'Head of School', roles: ['signatory', 'control'], partyId: added.people[0]!.partyId }, `person-${inst}`);
    expect((again.body as { id: string }).id).toBe(person);
    const different = await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/people`, { fullName: 'Head of School', roles: ['control'], partyId: added.people[0]!.partyId }, `person-${inst}`);
    expect(different).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });

    const hit = (await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/checks`, { kind: 'sanctions', personId: person, result: 'hit', evidenceRef: 'screening/case-17' })).body as { id: string };
    const refused = await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/decisions`, { status: 'approved', risk: 'low', reasons: ['All clear'] }, `decide-${inst}-1`);
    expect(refused).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', blocking: [`sanctions_hit_undisposed:${hit.id}`] } });

    expect((await call(SAM, 'POST', `/v1/admin/kyb/checks/${hit.id}/dispose`, { outcome: 'false_positive', note: 'x' })).status).toBe(403);
    const disposed = await call(CLEO, 'POST', `/v1/admin/kyb/checks/${hit.id}/dispose`, { outcome: 'false_positive', note: 'Different date of birth' });
    expect(disposed.body).toMatchObject({ id: hit.id, disposition: { outcome: 'false_positive', note: 'Different date of birth' } });

    expect((await call(SAM, 'POST', `/v1/admin/institutions/${inst}/kyb/decisions`, { status: 'approved', risk: 'low' }, `decide-${inst}-sam`)).status).toBe(403);
    const approved = await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/decisions`, { status: 'approved', risk: 'low', reasons: ['All clear'] }, `decide-${inst}-2`);
    expect(approved).toMatchObject({ status: 201, body: { decision: { status: 'approved', risk: 'low' } } });
    expect((await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/decisions`, { status: 'approved', risk: 'low', reasons: ['All clear'] }, `decide-${inst}-2`)).body).toMatchObject({ decision: { status: 'approved' } });
    const record = (await call(SAM, 'GET', `/v1/admin/institutions/${inst}/kyb`)).body as { blocking: string[]; people: { kycTier?: string }[]; checks: { kind: string; result: string; provider: string }[] };
    expect(record.blocking).toEqual([]);
    // Each person reads with the tier the linked member passed (T-0926).
    expect(record.people).toEqual([expect.objectContaining({ id: person, kycTier: 'T2' })]);
    expect(record.checks.find((c) => c.kind === 'exempt_status')).toMatchObject({ result: 'excepted', provider: 'compliance' });
  });

  it('a high-risk approval answers an approval request; the proposer cannot approve it and a second compliance reviewer can', async () => {
    const inst = await institution();
    await ready(inst);
    const proposed = await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/decisions`, { status: 'approved', risk: 'high', reasons: ['Foreign funding; EDD complete'] }, `decide-${inst}-high`);
    const approval = (proposed.body as { approval: { id: string; status: string; kind: string } }).approval;
    expect(approval).toMatchObject({ kind: 'kyb_decision', status: 'awaiting_second_approval' });
    expect(((await call(SAM, 'GET', `/v1/admin/institutions/${inst}/kyb`)).body as { pendingApproval?: { id: string } }).pendingApproval?.id).toBe(approval.id);
    // The record says who proposed it, so the console offers the proposer no Approve (T-0926).
    const mine = async (who: typeof CLEO) => ((await call(who, 'GET', `/v1/admin/institutions/${inst}/kyb`)).body as { proposedByMe?: boolean }).proposedByMe;
    expect([await mine(CLEO), await mine(CARL)]).toEqual([true, false]);
    expect((await call(CLEO, 'POST', `/v1/admin/kyb/decisions/${approval.id}/approve`)).status).toBe(409);
    const second = await call(CARL, 'POST', `/v1/admin/kyb/decisions/${approval.id}/approve`);
    expect(second).toMatchObject({ status: 200, body: { approval: { status: 'approved' }, decision: { status: 'approved', risk: 'high' } } });
  });

  it('a proposal a later decision ended answers 409 to its second review, and another body under a key answers 409 (T-2115)', async () => {
    const inst = await institution();
    await ready(inst);
    const decide = (body: unknown, key: string) => call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/decisions`, body, `${key}-${inst}`);
    const conflict = { status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } };
    const high = { status: 'approved', risk: 'high', reasons: ['EDD complete'] };
    const approval = ((await decide(high, 't2115-high')).body as { approval: { id: string } }).approval;
    const rejection = { status: 'rejected', reasons: ['Closed'] };
    const rejected = await decide(rejection, 't2115-no');
    expect(await call(CARL, 'POST', `/v1/admin/kyb/decisions/${approval.id}/approve`)).toMatchObject(conflict);
    expect(await decide(high, 't2115-high')).toMatchObject({ status: 201, body: { approval: { id: approval.id } } });
    expect(await decide(rejection, 't2115-no')).toMatchObject({ status: 201, body: rejected.body as object });
    expect(await decide({ ...high, reasons: [] }, 't2115-high')).toMatchObject(conflict);
    expect(await decide({ ...rejection, reasons: ['Closed for good'] }, 't2115-no')).toMatchObject(conflict);
    expect((await call(SAM, 'GET', `/v1/admin/institutions/${inst}/kyb`)).body).toMatchObject({ decision: { status: 'rejected' } });
    expect((await call(SAM, 'GET', `/v1/admin/institutions/${inst}/kyb`)).body).not.toHaveProperty('pendingApproval');
  });

  it('the record says which entry a later, linked one replaced, to support too; an account that is not there is refused by field (T-2310)', async () => {
    const inst = await institution();
    const add = (body: object, key: string, now = NOW) => call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/people`, { fullName: 'Head of School', roles: ['control'], ...body }, `${key}-${inst}`, now);
    const first = (await add({}, 't2310-a')).body as { id: string };
    expect(await add({ partyId: uuidv7() }, 't2310-b')).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field: 'partyId' } });
    expect((await call(SAM, 'POST', `/v1/admin/institutions/${inst}/kyb/people`, { fullName: 'Head of School', roles: ['control'], partyId: await t2Member() }, `t2310-c-${inst}`)).status).toBe(403);
    const linked = (await add({ partyId: await t2Member() }, 't2310-d', new Date(NOW.getTime() + 1000))).body as { id: string };
    const people = ((await call(SAM, 'GET', `/v1/admin/institutions/${inst}/kyb`)).body as { people: { id: string; replaced?: boolean }[] }).people;
    expect(people.map((p) => [p.id, p.replaced])).toEqual([[first.id, true], [linked.id, undefined]]);
  });

  it('compliance alone records the bank\'s identity check of a control person; support reads it (T-2311)', async () => {
    const inst = await institution();
    const url = `/v1/admin/institutions/${inst}/kyb/identity-checks`;
    const person = (await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/people`, { fullName: 'Head of School', roles: ['control'] }, `t2311-p-${inst}`)).body as { id: string };
    const body = { personId: person.id, note: 'Bank portal, case file' };
    for (const who of [SAM, { sub: 'finance-fay', roles: ['finance'] }, { sub: 'admin-ada', roles: ['admin'] }]) expect((await call(who, 'POST', url, body, `t2311-x-${inst}`)).status).toBe(403);
    expect((await call(CLEO, 'POST', url, body)).status).toBe(422);
    expect(await call(CLEO, 'POST', url, { personId: person.id }, `t2311-n-${inst}`)).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field: 'note' } });
    const done = await call(CLEO, 'POST', url, body, `t2311-c-${inst}`);
    expect(done).toMatchObject({ status: 201, body: { ...body, counts: true } });
    const read = (await call(SAM, 'GET', `/v1/admin/institutions/${inst}/kyb`)).body as { people: { identityCheck?: unknown }[]; blocking: string[] };
    expect(read.people[0]!.identityCheck).toEqual(done.body);
    expect(read.blocking).not.toContain(`control_person_not_t2:${person.id}`);
  });

  it('refuses bad input before writing, and an unknown institution or check is 404', async () => {
    const inst = await institution();
    expect((await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/checks`, { kind: 'credit_score', result: 'clear' })).status).toBe(422);
    expect((await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/checks`, { kind: 'exempt_status', result: 'excepted' })).status).toBe(422);
    expect((await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/people`, { fullName: 'X', roles: ['owner'] }, `bad-${inst}`)).status).toBe(422);
    expect((await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/people`, { fullName: 'X', roles: ['board'] })).status).toBe(422);
    expect((await call(CLEO, 'GET', `/v1/admin/institutions/${uuidv7()}/kyb`)).status).toBe(404);
    expect((await call(CLEO, 'POST', `/v1/admin/kyb/checks/${uuidv7()}/dispose`, { outcome: 'false_positive', note: 'x' })).status).toBe(404);
  });
});

describe('one person approves their own proposal outside production (T-2322)', () => {
  it('refused where two people are needed; in staging it approves the institution, and the audit says so', async () => {
    const inst = await institution();
    await ready(inst);
    const made = await call(CLEO, 'POST', `/v1/admin/institutions/${inst}/kyb/decisions`, { status: 'approved', risk: 'high', reasons: ['T-2322'] }, `decide-${inst}-own`);
    const id = (made.body as { approval: { id: string } }).approval.id;
    const own = await approveOwn(app, db, () => call(CLEO, 'POST', `/v1/admin/kyb/decisions/${id}/approve`));
    expect(own).toMatchObject({ alone: [409, 409, 409], done: { status: 200, body: { decision: { status: 'approved' } } }, audited: ['institution.kyb.decide'] });
  });
});
