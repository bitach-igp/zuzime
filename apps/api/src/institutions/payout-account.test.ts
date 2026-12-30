// T-0623 own-name payout accounts (TST-INS-012, REQ-INS-012), over HTTP and the payout service:
// - an account is refused before the register's name is known, and for a holder who is not the institution;
// - it waits for a second compliance member, never the recorder;
// - a ₪3,000.00 payout to a different IBAN is refused and opens one compliance case;
// - a payout to the verified IBAN goes;
// - a replacement stops payouts until it is approved;
// - it is approved only while the member who recorded it is still in compliance (T-2125).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { DomainError, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { staffFor, stepUpHeaders } from '../test-staff.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { AuditService } from '../audit/service.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb } from '../test-institution.ts';
import { PayoutAccounts, sameHolder, type PayoutAccount } from './payout-account.ts';
import { approveOwn } from '../test-approvals.ts';

let db: TestDatabase;
let app: App;
let privateKey: CryptoKey;
const NOW = new Date('2026-11-10T09:00:00Z');
const FINANCE = uuidv7(NOW);
const OWN = 'IL620108000000099999999';
const OTHER = 'IL070108000000012345678';
const CLEO = { sub: 'compliance-cleo', roles: ['compliance'] };
const CARL = { sub: 'compliance-carl', roles: ['compliance'] };

const token = (who: { sub: string; roles: string[] }) =>
  staffFor(db, who.sub, who.roles, { key: privateKey, now: NOW }).then((x) => x.token(NOW));
const call = async (who: { sub: string; roles: string[] }, method: string, url: string, body?: unknown, key?: string) =>
  dispatch(app, { method, url, headers: await stepUpHeaders(app.services.identity, { authorization: `Bearer ${await token(who)}`, ...(key ? { 'idempotency-key': key } : {}) }, NOW), rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
const record = (inst: string, iban: string, holderName: string, key: string, by: typeof CLEO = CLEO) => call(by, 'POST', `/v1/admin/institutions/${inst}/payout-accounts`, { iban, holderName, evidenceRef: `kyb-file/${inst}/bank-letter.pdf` }, key);
const approve = (id: string) => call(CARL, 'POST', `/v1/admin/payout-accounts/${id}/approve`);
const approvalsOf = async (inst: string) => (await db.query<{ account_id: string }>('select p.account_id from org.payout_account_approval p join org.payout_account a on a.id = p.account_id where a.institution_id = $1 order by a.seq', [inst])).rows.map((r) => r.account_id);
const approvalAudits = async (inst: string) => (await app.services.audit.list(inst, 20)).filter((e) => e.action === 'institution.payout_account.approve').length;
/** A compliance member of this test's own, who also holds another role, and the id of their staff account. */
async function recorder(name: string) {
  const who = { sub: name, roles: ['compliance', 'support'] };
  return { who, staffId: (await staffFor(db, who.sub, who.roles, { key: privateKey, now: NOW })).staffId };
}
const LOSSES: Record<string, (staffId: string) => Promise<unknown>> = {
  'the compliance role is revoked': (id) => db.query(`update identity.staff_role set revoked_at = $2 where staff_id = $1 and role = 'compliance'`, [id, NOW]),
  'the account is suspended': (id) => db.query(`update identity.staff_account set status = 'suspended' where id = $1`, [id]),
};
const payout = (inst: string, iban: string, minor: string, key: string) =>
  app.services.payouts.request(inst, { payee: { iban, name: 'Yeshivat Example' }, amount: { minor, currency: 'ILS' }, reference: 'transfer to own account' }, key, NOW, { kind: 'institution', requestedBy: FINANCE, requesterRole: 'finance' });
const refusal = async (p: Promise<unknown>): Promise<DomainError> => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(DomainError);
  return e as DomainError;
};
const cases = async (inst: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ops.case where kind = 'payout_account_mismatch' and payload->>'institutionId' = $1`, [inst])).rows[0]!.n;

/** An approved, funded amuta whose identifier check found it on the register as "Yeshivat Example (ע"ר)". */
async function institution(): Promise<string> {
  const id = uuidv7();
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
  await decideKyb(db, id);
  // The one requester of this suite is finance staff of the institution under test.
  await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance') on conflict (party_id) do update set institution_id = excluded.institution_id`, [FINANCE, id]);
  await app.services.institutionKyb.recordCheck(id, { kind: 'identifier', result: 'clear', provider: 'simulator', evidenceRef: 'sim-registry', detail: { identifier: '580123456', registeredName: 'Yeshivat Example (ע"ר)' } }, undefined, NOW);
  const s = app.services;
  await s.ledger.post({ idempotencyKey: `fund:${id}:settle`, kind: 'deposit', effectiveAt: NOW, postings: [{ accountId: await s.accounts.systemAccount('partner_settlement', 'ILS'), currency: 'ILS', amountMinor: 1_000_000n }, { accountId: await s.accounts.institutionAccount(id, 'ILS'), currency: 'ILS', amountMinor: -1_000_000n }], metadata: { institutionId: id } });
  return id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => NOW, flags: new StaticFlags(undefined, { 'payouts.nium': true }) });
}, 60_000);
afterAll(async () => db.close());

describe('own-name payout accounts (T-0623, TST-INS-012)', () => {
  it('the holder must be the registered name, punctuation, case and legal forms aside', () => {
    expect(sameHolder('YESHIVAT EXAMPLE', 'Yeshivat Example (ע"ר)')).toBe(true);
    expect(sameHolder('Yeshivat  Example ע״ר', 'Yeshivat Example')).toBe(true);
    expect(sameHolder('Day School Example, Inc.', 'Day School Example')).toBe(true);
    expect(sameHolder('Building Supplies Ltd', 'Yeshivat Example')).toBe(false);
    expect(sameHolder('', '')).toBe(false);
  });

  it('is refused before the register\'s name is known, and for another holder; it waits for a second compliance member', async () => {
    const bare = uuidv7();
    await db.query(`insert into org.institution (id, name, market) values ($1, 'No Check Yet', 'IL')`, [bare]);
    expect((await record(bare, OWN, 'No Check Yet', 'acct-bare')).body).toMatchObject({ code: 'VALIDATION_FAILED', reason: 'no_registered_name' });
    const inst = await institution();
    expect((await record(inst, OTHER, 'Building Supplies Ltd', `acct-${inst}-wrong`)).body).toMatchObject({ code: 'VALIDATION_FAILED', reason: 'holder_not_registered_name' });
    expect((await record(inst, OWN, 'YESHIVAT EXAMPLE', `acct-${inst}-nokey`)).status).toBe(201);
    expect((await call({ sub: 'sam', roles: ['support'] }, 'POST', `/v1/admin/institutions/${inst}/payout-accounts`, { iban: OWN, holderName: 'Yeshivat Example', evidenceRef: 'x' }, `acct-${inst}-sam`)).status).toBe(403);
    const accounts = ((await call(CLEO, 'GET', `/v1/admin/institutions/${inst}/payout-accounts`)).body as { items: PayoutAccount[] }).items;
    expect(accounts[0]).toMatchObject({ status: 'pending', ibanMasked: expect.stringContaining('9999'), holderName: 'YESHIVAT EXAMPLE' });
    expect(JSON.stringify(accounts)).not.toContain(OWN);
    expect((await refusal(payout(inst, OWN, '300000', `po-${inst}-early`))).extra).toMatchObject({ reason: 'account_pending_approval' });
    expect((await call(CLEO, 'POST', `/v1/admin/payout-accounts/${accounts[0]!.id}/approve`)).status).toBe(409);
    expect((await call(CARL, 'POST', `/v1/admin/payout-accounts/${accounts[0]!.id}/approve`)).body).toMatchObject({ status: 'active' });
  });

  it('a ₪3,000.00 payout to a different IBAN is refused and opens one compliance case; a payout to the verified IBAN goes', async () => {
    const inst = await institution();
    const acct = (await record(inst, OWN, 'Yeshivat Example', `acct-${inst}`)).body as PayoutAccount;
    await call(CARL, 'POST', `/v1/admin/payout-accounts/${acct.id}/approve`);
    expect((await refusal(payout(inst, OTHER, '300000', `po-${inst}-other`))).extra).toMatchObject({ reason: 'not_own_account' });
    await refusal(payout(inst, OTHER, '300000', `po-${inst}-other`));
    expect(await cases(inst)).toBe(1);
    expect((await payout(inst, OWN, '300000', `po-${inst}-own`)).state).not.toBe('failed');
  });

  it('a replacement stops payouts until a second compliance member approves it; the old account is superseded', async () => {
    const inst = await institution();
    const first = (await record(inst, OWN, 'Yeshivat Example', `acct-${inst}-1`)).body as PayoutAccount;
    await call(CARL, 'POST', `/v1/admin/payout-accounts/${first.id}/approve`);
    const next = (await record(inst, OTHER, 'Yeshivat Example', `acct-${inst}-2`)).body as PayoutAccount;
    expect((await refusal(payout(inst, OWN, '10000', `po-${inst}-a`))).extra).toMatchObject({ reason: 'account_pending_approval' });
    await call(CARL, 'POST', `/v1/admin/payout-accounts/${next.id}/approve`);
    const items = ((await call(CLEO, 'GET', `/v1/admin/institutions/${inst}/payout-accounts`)).body as { items: PayoutAccount[] }).items;
    expect(items.map((a) => a.status)).toEqual(['active', 'superseded']);
    expect((await refusal(payout(inst, OWN, '10000', `po-${inst}-b`))).extra).toMatchObject({ reason: 'not_own_account' });
    expect((await payout(inst, OTHER, '10000', `po-${inst}-c`)).state).not.toBe('failed');
    // The audit names who recorded and who approved each account.
    expect((await app.services.audit.list(inst, 20)).map((e) => e.action).filter((a) => a.startsWith('institution.payout_account'))).toEqual(expect.arrayContaining(['institution.payout_account.record', 'institution.payout_account.approve']));
  });

  it('approving a record that a newer one replaced is a state conflict and changes nothing, whether the newer one waits or is approved (T-2102)', async () => {
    const inst = await institution();
    const first = (await record(inst, OWN, 'Yeshivat Example', `acct-${inst}-1`)).body as PayoutAccount;
    const next = (await record(inst, OTHER, 'Yeshivat Example', `acct-${inst}-2`)).body as PayoutAccount;
    const approvals = async () => (await db.query<{ account_id: string }>('select p.account_id from org.payout_account_approval p join org.payout_account a on a.id = p.account_id where a.institution_id = $1', [inst])).rows.map((r) => r.account_id);
    const approved = async () => (await app.services.audit.list(inst, 20)).filter((e) => e.action === 'institution.payout_account.approve').length;
    const approve = (id: string) => call(CARL, 'POST', `/v1/admin/payout-accounts/${id}/approve`);
    expect(await approve(first.id)).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', reason: 'replaced' } });
    expect([await approvals(), await approved()]).toEqual([[], 0]);
    expect((await approve(next.id)).body).toMatchObject({ status: 'active' });
    expect((await approve(first.id)).status).toBe(409);
    expect([await approvals(), await approved()]).toEqual([[next.id], 1]);
    // A repeat of an approval that was given answers the record as it stands.
    await record(inst, OWN, 'Yeshivat Example', `acct-${inst}-3`);
    expect(await approve(next.id)).toMatchObject({ status: 200, body: { status: 'superseded' } });
    expect([await approvals(), await approved()]).toEqual([[next.id], 1]);
  });

  it('the finance summary answers the latest record: no account while it waits, its account once approved (T-2102)', async () => {
    const inst = await institution();
    const summary = () => app.services.payoutAccounts.summary(inst);
    const first = (await record(inst, OWN, 'Yeshivat Example', `acct-${inst}-1`)).body as PayoutAccount;
    expect(await summary()).toEqual({ changePending: true });
    await call(CARL, 'POST', `/v1/admin/payout-accounts/${first.id}/approve`);
    expect(await summary()).toEqual({ account: { ibanMasked: expect.stringMatching(/9999$/), holderName: 'Yeshivat Example' }, changePending: false });
    const next = (await record(inst, OTHER, 'Yeshivat Example', `acct-${inst}-2`)).body as PayoutAccount;
    expect(await summary()).toEqual({ changePending: true });
    await call(CARL, 'POST', `/v1/admin/payout-accounts/${next.id}/approve`);
    expect(await summary()).toEqual({ account: { ibanMasked: expect.stringMatching(/5678$/), holderName: 'Yeshivat Example' }, changePending: false });
  });

  it.each(Object.keys(LOSSES))('when %s, the account its holder recorded is not approved; recorded again and approved, the new record stands (T-2125)', async (loss) => {
    const inst = await institution();
    const first = (await record(inst, OWN, 'Yeshivat Example', `acct-${inst}-1`)).body as PayoutAccount;
    expect((await approve(first.id)).body).toMatchObject({ status: 'active' });
    const { who, staffId } = await recorder(`compliance-gone-${inst}`);
    const next = (await record(inst, OTHER, 'Yeshivat Example', `acct-${inst}-2`, who)).body as PayoutAccount;
    await LOSSES[loss]!(staffId);
    expect(await approve(next.id)).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', reason: 'recorder_not_in_compliance' } });
    expect([await approvalsOf(inst), await approvalAudits(inst)]).toEqual([[first.id], 1]);
    // The refused record still waits, so no payout goes to it, and none goes to the account it would replace.
    expect((await refusal(payout(inst, OTHER, '10000', `po-${inst}-a`))).extra).toMatchObject({ reason: 'account_pending_approval' });
    expect((await refusal(payout(inst, OWN, '10000', `po-${inst}-b`))).extra).toMatchObject({ reason: 'account_pending_approval' });
    const again = (await record(inst, OTHER, 'Yeshivat Example', `acct-${inst}-3`)).body as PayoutAccount;
    expect((await approve(again.id)).body).toMatchObject({ status: 'active' });
    expect((await payout(inst, OTHER, '10000', `po-${inst}-c`)).state).not.toBe('failed');
    expect(await approvalsOf(inst)).toEqual([first.id, again.id]);
  });

  it('an approved account stays approved when its recorder later loses the role, and a repeat of the approval answers it (T-2125)', async () => {
    const inst = await institution();
    const { who, staffId } = await recorder(`compliance-later-${inst}`);
    const acct = (await record(inst, OWN, 'Yeshivat Example', `acct-${inst}-1`, who)).body as PayoutAccount;
    expect((await approve(acct.id)).body).toMatchObject({ status: 'active' });
    await LOSSES['the compliance role is revoked']!(staffId);
    expect(await approve(acct.id)).toMatchObject({ status: 200, body: { status: 'active' } });
    expect([await approvalsOf(inst), await approvalAudits(inst)]).toEqual([[acct.id], 1]);
    expect((await payout(inst, OWN, '10000', `po-${inst}-a`)).state).not.toBe('failed');
  });

  it('a service built without the role reader approves nothing (T-2125)', async () => {
    const inst = await institution();
    const acct = (await record(inst, OWN, 'Yeshivat Example', `acct-${inst}-1`)).body as PayoutAccount;
    const bare = new PayoutAccounts(db, new AuditService(db));
    expect((await refusal(bare.approve(acct.id, { partyId: uuidv7(), role: 'compliance' }, NOW))).extra).toMatchObject({ reason: 'recorder_not_in_compliance' });
    expect(await approvalsOf(inst)).toEqual([]);
  });
});

describe('one person approves their own proposal outside production (T-2322)', () => {
  it('refused where two people are needed; in staging it makes the account active, and the audit says so', async () => {
    const inst = await institution();
    const acct = (await record(inst, OWN, 'Yeshivat Example', `acct-${inst}-own`)).body as PayoutAccount;
    const own = await approveOwn(app, db, () => call(CLEO, 'POST', `/v1/admin/payout-accounts/${acct.id}/approve`));
    expect(own).toMatchObject({ alone: [409, 409, 409], done: { status: 200, body: { status: 'active' } }, audited: ['institution.payout_account.approve'] });
  });
});
