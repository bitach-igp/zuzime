// TST-WAL-002 MemberAccountService (T-1162, REQ-WAL-002, R6): a student's per-diem is opened once, from stored owner details, in the
// institution's own master, behind `wallet.perDiem`. Over the MemberAccountSimulator and PGlite; the port is spied on to count calls.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, uuidv7 } from '@zuz/domain';
import { MemberAccountError, MemberAccountSimulator, type OpenMemberAccountInput, type OpenedMemberAccount } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { perDiemCardReader } from '../cards/per-diem-card.ts';
import type { SqlClient } from '../db.ts';
import { KybGate } from '../institutions/kyb-gate.ts';
import { InstitutionKyb } from '../institutions/kyb.ts';
import { InstitutionUsBanking } from '../institutions/us-banking.ts';
import { getMarker } from '../ops/workflow-marker.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb } from '../test-institution.ts';
import { MemberAccountService, newestOpenAttemptWithoutOutcomeAt, perDiemAccountOf, perDiemKey, perDiemOpenUnconfirmedKey, PERDIEM_OPEN_BANK_ANSWERED, unresolvedOpenAttempts } from './member-accounts.ts';
import { perDiemEligibility, type PerDiemEligibility } from './per-diem-eligibility.ts';
import { perDiemHome } from './per-diem-home.ts';
import type { OwnerDetailsReader, SubAccountOwnerDetails } from './sub-accounts.ts';

const NOW = new Date('2026-12-07T09:00:00Z');
const PROVIDER = 'crowded';
const OWNER = { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: '+14155550123' };

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());

class SpySim extends MemberAccountSimulator {
  calls: OpenMemberAccountInput[] = [];
  idemKeys: string[] = [];
  failWith: Error | undefined;
  /** Replaces fields of the simulator's answer: a bank that answers one enrolment with another's ids. */
  swap: { ownerRef?: string; accountRef?: string; cardRef?: string | undefined } | undefined;
  override async openAccount(input: OpenMemberAccountInput, key: string): Promise<OpenedMemberAccount> {
    this.calls.push(input);
    this.idemKeys.push(key);
    if (this.failWith) throw this.failWith;
    const r = await super.openAccount(input, key);
    return { ...r, ...this.swap } as OpenedMemberAccount;
  }
}

async function institution(): Promise<string> {
  const id = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
  return id;
}
async function enrolment(institutionId: string, o: { status?: string; party?: boolean } = {}): Promise<string> {
  const id = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, $4)`, [id, institutionId, o.party === false ? null : uuidv7(NOW), o.status ?? 'active']);
  return id;
}

// One simulator for the file: its ref sequence stays unique across tests, as vendor ids are (ops.external_ref is keyed on them).
const shared = new SpySim();
let mobiles = 0;
/** An owner with a mobile of its own: the vendor keeps one mobile per home. */
const owner = (email = OWNER.email) => ({ ...OWNER, email, mobile: `+1415555${String(1000 + ++mobiles)}` });

function build(o: { flag?: boolean; home?: string | undefined | ((institutionId: string) => string | undefined); details?: SubAccountOwnerDetails | undefined; eligible?: boolean | 'omit'; ownerEligible?: PerDiemEligibility['ownerEligible']; port?: unknown; homeOf?: (institutionId: string, client?: SqlClient) => Promise<string | undefined> } = {}) {
  const sim = shared;
  sim.calls = [];
  sim.idemKeys = [];
  sim.failWith = undefined;
  sim.swap = undefined;
  const reads: string[] = [];
  const homes: string[] = [];
  const owners: OwnerDetailsReader = {
    read: async (id) => {
      reads.push(id);
      return 'details' in o ? o.details : { owner: owner() };
    },
  };
  const service = new MemberAccountService({
    db,
    flags: new StaticFlags(undefined, { 'wallet.perDiem': o.flag ?? true }),
    port: 'port' in o ? o.port : sim,
    provider: PROVIDER,
    homeOf:
      o.homeOf ??
      (async (id) => {
        homes.push(id);
        const h = typeof o.home === 'function' ? o.home(id) : 'home' in o ? o.home : 'h:chap1';
        return h;
      }),
    owners,
    ...(o.eligible === 'omit' ? {} : { eligible: async () => o.eligible !== false }),
    ...(o.ownerEligible ? { ownerEligible: o.ownerEligible } : {}),
  });
  return { sim, service, reads, homes };
}

const refs = (id: string) => db.query<{ entity_type: string; external_id: string }>(`select entity_type, external_id from ops.external_ref where entity_id = $1 order by entity_type`, [id]);
const cases = (id: string) => db.query<{ kind: string; severity: string; dedupe_key: string; status: string; payload: unknown }>(`select kind, severity, dedupe_key, status, payload from ops.case where dedupe_key = $1`, [`perdiem-owner:${id}`]);
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a DomainError');
};

describe('MemberAccountService (T-1162)', () => {
  it('opens once: one port call, an owner, account and card ref, the home from homeOf, the key from the enrolment', async () => {
    const e = await enrolment(await institution());
    const { sim, service } = build({ home: 'h:chapA' });
    const r = await service.open({ enrolmentId: e }, NOW);
    expect(r.created).toBe(true);
    expect(r.status).toBe('open');
    expect(sim.calls).toHaveLength(1);
    expect(sim.calls[0]!.homeRef).toBe('h:chapA');
    expect(sim.calls[0]!.subjectId).toBe(e);
    expect(sim.idemKeys).toEqual([perDiemKey(e)]);
    const rows = (await refs(e)).rows;
    expect(rows.map((x) => x.entity_type)).toEqual(['perdiem_account', 'perdiem_card', 'perdiem_owner']);
    expect(await perDiemAccountOf(db, e, PROVIDER)).toBe(r.accountRef);
    expect(await perDiemAccountOf(db, e, 'other')).toBeUndefined();
  });

  it('stores the card the bank names beside the account; one it does not name, or that another enrolment holds, leaves the account open with no card (T-2279)', async () => {
    const [a, b, c] = [await enrolment(await institution()), await enrolment(await institution()), await enrolment(await institution())];
    const { sim, service } = build();
    sim.swap = { cardRef: 'k:chap1:card-of-a' };
    expect(await service.open({ enrolmentId: a }, NOW)).toMatchObject({ status: 'open', created: true });
    expect(await perDiemCardReader(db, PROVIDER)(a)).toBe('k:chap1:card-of-a');
    expect((await service.open({ enrolmentId: b }, NOW)).status).toBe('open');
    sim.swap = { cardRef: undefined };
    expect((await service.open({ enrolmentId: c }, NOW)).status).toBe('open');
    for (const e of [b, c]) {
      expect(await perDiemAccountOf(db, e, PROVIDER)).toMatch(/^d:/);
      expect(await perDiemCardReader(db, PROVIDER)(e)).toBeUndefined();
      expect((await service.open({ enrolmentId: e }, NOW)).created).toBe(false);
    }
  });

  it('reads the stored refs first: a second open makes no port call and answers the same refs', async () => {
    const e = await enrolment(await institution());
    const { sim, service, reads } = build();
    const a = await service.open({ enrolmentId: e }, NOW);
    const b = await service.open({ enrolmentId: e }, NOW);
    expect(sim.calls).toHaveLength(1);
    expect(reads).toHaveLength(1);
    expect(b).toMatchObject({ ownerRef: a.ownerRef, accountRef: a.accountRef, created: false });
  });

  it('two concurrent opens for one enrolment make ONE port call and one set of refs', async () => {
    const e = await enrolment(await institution());
    const { sim, service } = build();
    const [a, b] = await Promise.all([service.open({ enrolmentId: e }, NOW), service.open({ enrolmentId: e }, NOW)]);
    expect(sim.calls).toHaveLength(1);
    expect(a.accountRef).toBe(b.accountRef);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect((await refs(e)).rows).toHaveLength(3);
  });

  it('no home is FEATURE_OFF before the owner details, any port call or any row', async () => {
    const e = await enrolment(await institution());
    const { sim, service, reads } = build({ home: undefined });
    const err = await code(service.open({ enrolmentId: e }, NOW));
    expect(err.code).toBe('FEATURE_OFF');
    expect(err.message).toBe('Per-diem accounts are not available for this institution');
    expect(reads).toHaveLength(0);
    expect(sim.calls).toHaveLength(0);
    expect((await refs(e)).rows).toHaveLength(0);
  });

  it('the enrolment institution decides the home, never the caller: two institutions open in their own two homes', async () => {
    const i1 = await institution();
    const i2 = await institution();
    const e1 = await enrolment(i1);
    const e2 = await enrolment(i2);
    const { sim, service, homes } = build({ home: (id) => (id === i1 ? 'h:one' : 'h:two') });
    // The second owner needs another mobile only inside one home; these are two homes.
    await service.open({ enrolmentId: e1 }, NOW);
    await service.open({ enrolmentId: e2 }, NOW);
    expect(homes).toEqual([i1, i2]);
    expect(sim.calls.map((c) => c.homeRef)).toEqual(['h:one', 'h:two']);
  });

  it('the flag off is FEATURE_OFF with no port call; a binding that is not a MemberAccountPort is the same', async () => {
    const e = await enrolment(await institution());
    const off = build({ flag: false });
    expect((await code(off.service.open({ enrolmentId: e }, NOW))).code).toBe('FEATURE_OFF');
    expect(off.sim.calls).toHaveLength(0);
    expect(off.homes).toHaveLength(0);
    for (const port of [undefined, {}, { openAccount: () => undefined }]) {
      expect((await code(build({ port }).service.open({ enrolmentId: e }, NOW))).code).toBe('FEATURE_OFF');
    }
    expect((await refs(e)).rows).toHaveLength(0);
  });

  it('an enrolment that is missing, has no student or is not verified or active is NOT_FOUND', async () => {
    const inst = await institution();
    const { sim, service } = build();
    const cases_ = [uuidv7(NOW), await enrolment(inst, { party: false }), await enrolment(inst, { status: 'invited' }), await enrolment(inst, { status: 'declined' }), await enrolment(inst, { status: 'removed' })];
    for (const id of cases_) expect((await code(service.open({ enrolmentId: id }, NOW))).code).toBe('NOT_FOUND');
    expect((await enrolment(inst, { status: 'verified' }).then((id) => service.open({ enrolmentId: id }, NOW))).created).toBe(true);
    expect(sim.calls).toHaveLength(1);
  });

  it('a student with no stored owner details is 422 detailsRequired before any vendor call or row', async () => {
    const e = await enrolment(await institution());
    for (const details of [undefined, { inviteEmail: 'x@example.test' } as SubAccountOwnerDetails]) {
      const { sim, service } = build({ details });
      const err = await code(service.open({ enrolmentId: e }, NOW));
      expect(err.code).toBe('VALIDATION_FAILED');
      expect(err.extra).toEqual({ detailsRequired: true });
      expect(sim.calls).toHaveLength(0);
    }
    expect((await refs(e)).rows).toHaveLength(0);
  });

  it('eligibility refuses by default (a minor gets no account) before the details are read', async () => {
    const e = await enrolment(await institution());
    for (const eligible of ['omit', false] as const) {
      const { sim, service, reads } = build({ eligible });
      const err = await code(service.open({ enrolmentId: e }, NOW));
      expect(err.code).toBe('VALIDATION_FAILED');
      expect(err.extra).toEqual({ eligibilityRequired: true });
      expect(reads).toHaveLength(0);
      expect(sim.calls).toHaveLength(0);
    }
  });

  // T-2290: the rule itself is per-diem-eligibility.test.ts; here, what the service does with its answer.
  const rule = perDiemEligibility({ appEnv: 'staging', crowdedBinding: 'sandbox' }).ownerEligible;
  it.each([
    ['no date on file', undefined, { detailsRequired: true, field: 'dateOfBirth' }],
    ['13', '2012-12-08', { eligibilityRequired: true, reason: 'under_minimum_age' }],
    ['14', '2012-12-07', { eligibilityRequired: true, reason: 'guardian_consent_required' }],
    ['17', '2008-12-08', { eligibilityRequired: true, reason: 'guardian_consent_required' }],
  ])('a holder of %s is refused with its reason, no marker, no bank call and no date in the error', async (_name, dateOfBirth, extra) => {
    const e = await enrolment(await institution());
    const { sim, service } = build({ details: { owner: { ...owner(), ...(dateOfBirth ? { dateOfBirth } : {}) } }, ownerEligible: rule });
    const err = await code(service.open({ enrolmentId: e }, NOW));
    expect([err.code, err.extra]).toEqual(['VALIDATION_FAILED', extra]);
    if (dateOfBirth) expect(JSON.stringify([err.message, err.extra])).not.toContain(dateOfBirth);
    expect(err.message).not.toMatch(/\d/);
    expect(sim.calls).toHaveLength(0);
    expect((await db.query('select 1 from ops.workflow_marker where subject_id = $1', [e])).rows).toHaveLength(0);
    expect((await refs(e)).rows).toHaveLength(0);
  });

  it('a holder who is 18 on the day opens (T-2290)', async () => {
    const e = await enrolment(await institution());
    const { sim, service } = build({ details: { owner: { ...owner(), dateOfBirth: '2008-12-07' } }, ownerEligible: rule });
    expect(await service.open({ enrolmentId: e }, NOW)).toMatchObject({ status: 'open', created: true });
    expect(sim.calls).toHaveLength(1);
  });

  it('only "admitted" admits: any other answer refuses, and an error of the rule leaves no attempt (T-2290)', async () => {
    const e = await enrolment(await institution());
    for (const answer of ['not_open', undefined, true, 'yes']) {
      const { sim, service } = build({ ownerEligible: async () => answer as never });
      expect((await code(service.open({ enrolmentId: e }, NOW))).extra).toEqual({ eligibilityRequired: true });
      expect(sim.calls).toHaveLength(0);
    }
    const { sim, service } = build({ ownerEligible: async () => { throw new TypeError('rule'); } });
    await expect(service.open({ enrolmentId: e }, NOW)).rejects.toThrow(TypeError);
    expect(sim.calls).toHaveLength(0);
    expect(await unresolvedOpenAttempts(db, e)).toEqual([]);
  });

  it('a replay of an unresolved attempt is not asked again (T-2290)', async () => {
    const e = await enrolment(await institution());
    const details = { owner: { ...owner(), dateOfBirth: '1990-05-05' } };
    const first = build({ details, ownerEligible: rule });
    first.sim.failWith = new MemberAccountError('PROVIDER_UNAVAILABLE', 'no answer');
    expect((await code(first.service.open({ enrolmentId: e }, NOW))).code).toBe('PROVIDER_UNAVAILABLE');
    let asked = 0;
    const again = build({ details, eligible: false, ownerEligible: async () => ((asked += 1), 'not_open') });
    expect(await again.service.open({ enrolmentId: e }, NOW)).toMatchObject({ status: 'open', created: true });
    expect(asked).toBe(0);
    expect(again.sim.calls).toHaveLength(1);
  });

  it('an owner the vendor rejects writes the owner ref only, opens ONE case, and a later open answers the same without a call', async () => {
    const e = await enrolment(await institution());
    const { sim, service } = build({ details: { owner: owner('ownerfail@example.test') } });
    const r = await service.open({ enrolmentId: e }, NOW);
    expect(r).toMatchObject({ status: 'owner_rejected', created: true });
    expect(r.accountRef).toBeUndefined();
    expect((await refs(e)).rows.map((x) => x.entity_type)).toEqual(['perdiem_owner']);
    expect(await perDiemAccountOf(db, e, PROVIDER)).toBeUndefined();
    const c = (await cases(e)).rows;
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ kind: 'perdiem_owner_rejected', severity: 'medium', dedupe_key: `perdiem-owner:${e}`, status: 'open' });
    expect(JSON.stringify(c[0]!.payload)).toBe(JSON.stringify({ enrolmentId: e }));
    const again = await service.open({ enrolmentId: e }, NOW);
    expect(again).toMatchObject({ status: 'owner_rejected', ownerRef: r.ownerRef, created: false });
    expect(sim.calls).toHaveLength(1);
    expect((await cases(e)).rows).toHaveLength(1);
  });

  it('a frozen account is FEATURE_OFF naming the status and writes no refs', async () => {
    const e = await enrolment(await institution());
    const { service } = build({ details: { owner: owner('frozen@example.test') } });
    const err = await code(service.open({ enrolmentId: e }, NOW));
    expect(err.code).toBe('FEATURE_OFF');
    expect(err.message).toContain('frozen');
    expect((await refs(e)).rows).toHaveLength(0);
  });

  it('maps the other port errors as T-1159 records them, with fixed text and no personal data', async () => {
    const e = await enrolment(await institution());
    const want: [MemberAccountError['code'], string, number][] = [
      ['DUPLICATE_MOBILE', 'IDEMPOTENCY_CONFLICT', 409],
      ['IDEMPOTENCY_CONFLICT', 'IDEMPOTENCY_CONFLICT', 409],
      ['PROVIDER_UNAVAILABLE', 'PROVIDER_UNAVAILABLE', 503],
      ['VALIDATION_FAILED', 'VALIDATION_FAILED', 422],
      ['UNKNOWN_ACCOUNT', 'NOT_FOUND', 404],
    ];
    for (const [from, to] of want) {
      const { sim, service } = build();
      sim.failWith = new MemberAccountError(from, 'vendor text with +14155550123 and owner@example.test');
      const err = await code(service.open({ enrolmentId: e }, NOW));
      expect(err.code).toBe(to);
      expect(JSON.stringify([err.message, err.extra])).not.toMatch(/4155550123|owner@example|Test Owner|vendor text/);
    }
    expect((await refs(e)).rows).toHaveLength(0);
  });

  it('an error that is not the port’s propagates unchanged', async () => {
    const e = await enrolment(await institution());
    const { sim, service } = build();
    sim.failWith = new TypeError('boom');
    await expect(service.open({ enrolmentId: e }, NOW)).rejects.toThrow(TypeError);
  });

  it('perDiemAccountOf answers undefined for an enrolment with none', async () => {
    expect(await perDiemAccountOf(db, uuidv7(NOW), PROVIDER)).toBeUndefined();
  });
});

describe('refs that are not stored for this enrolment (T-2070)', () => {
  const unconfirmed = (id: string) => db.query<{ dedupe_key: string; status: string; payload: unknown }>(`select dedupe_key, status, payload from ops.case where kind = 'per_diem_open_unconfirmed' and payload->>'enrolmentId' = $1`, [id]);
  const allCases = (id: string) => db.query<{ kind: string }>(`select kind from ops.case where payload->>'enrolmentId' = $1`, [id]);

  async function first(): Promise<{ id: string; ownerRef: string; accountRef: string }> {
    const id = await enrolment(await institution());
    const r = await build().service.open({ enrolmentId: id }, NOW);
    return { id, ownerRef: r.ownerRef, accountRef: r.accountRef! };
  }

  it('two enrolments answered with one account: the second is 409 with one case, and a replay of the first still succeeds', async () => {
    const a = await first();
    const b = await enrolment(await institution());
    // One owner for every call, so a retry is a replay at the bank.
    const { sim, service } = build({ details: { owner: owner() } });
    sim.swap = { ownerRef: a.ownerRef, accountRef: a.accountRef };

    const err = await code(service.open({ enrolmentId: b }, NOW));
    expect(err.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(JSON.stringify([err.message, err.extra])).not.toContain(a.accountRef);
    expect((await refs(b)).rows).toHaveLength(0);
    expect((await unconfirmed(b)).rows).toEqual([{ dedupe_key: perDiemOpenUnconfirmedKey(b, 1), status: 'open', payload: { enrolmentId: b, seq: 1 } }]);
    expect((await allCases(b)).rows).toHaveLength(1);
    // The attempt stays unresolved, so the closure blocks on it, a release waits for it to settle and staff cannot call it absent.
    expect(await unresolvedOpenAttempts(db, b)).toEqual([1]);
    expect(await newestOpenAttemptWithoutOutcomeAt(db, b)).toEqual(NOW);
    expect(await getMarker(db, PERDIEM_OPEN_BANK_ANSWERED, b, 1)).toBeDefined();

    // A retry asks the bank again under the same key and is refused the same way, on the same case.
    expect((await code(service.open({ enrolmentId: b }, NOW))).code).toBe('IDEMPOTENCY_CONFLICT');
    expect(sim.idemKeys).toEqual([perDiemKey(b), perDiemKey(b)]);
    expect((await refs(b)).rows).toHaveLength(0);
    expect((await unconfirmed(b)).rows).toHaveLength(1);

    expect(await service.open({ enrolmentId: a.id }, NOW)).toEqual({ ownerRef: a.ownerRef, accountRef: a.accountRef, status: 'open', created: false });
    expect((await unconfirmed(a.id)).rows).toHaveLength(0);
  });

  it.each(['ownerRef', 'accountRef'] as const)('only the %s is another enrolment’s: no ref is stored, and a later retry with its own stores them', async (held) => {
    const a = await first();
    const b = await enrolment(await institution());
    const { sim, service } = build({ details: { owner: owner() } });
    sim.swap = { [held]: a[held] };

    expect((await code(service.open({ enrolmentId: b }, NOW))).code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await refs(b)).rows).toHaveLength(0);
    expect((await unconfirmed(b)).rows).toHaveLength(1);
    expect(await unresolvedOpenAttempts(db, b)).toEqual([1]);

    sim.swap = undefined;
    const r = await service.open({ enrolmentId: b }, NOW);
    expect(r).toMatchObject({ status: 'open', created: true });
    expect((await refs(b)).rows.map((x) => x.entity_type)).toEqual(['perdiem_account', 'perdiem_card', 'perdiem_owner']);
    expect(await unresolvedOpenAttempts(db, b)).toEqual([]);
  });

  it('a ref this enrolment already holds with the same id is not a refusal', async () => {
    const b = await enrolment(await institution());
    const { sim, service } = build();
    sim.swap = { accountRef: `held-${b}` };
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('perdiem_account', $1, $2, $3)`, [b, PROVIDER, `held-${b}`]);
    expect(await service.open({ enrolmentId: b }, NOW)).toMatchObject({ status: 'open', accountRef: `held-${b}`, created: true });
    expect((await refs(b)).rows).toHaveLength(3);
  });

  it('a refused owner whose ref is another enrolment’s is 409, not a refused owner', async () => {
    const a = await first();
    const b = await enrolment(await institution());
    const { sim, service } = build({ details: { owner: owner('ownerfail@example.test') } });
    sim.swap = { ownerRef: a.ownerRef };

    expect((await code(service.open({ enrolmentId: b }, NOW))).code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await refs(b)).rows).toHaveLength(0);
    expect((await allCases(b)).rows).toEqual([{ kind: 'per_diem_open_unconfirmed' }]);
    // The bank answered no account, so nothing says one exists.
    expect(await getMarker(db, PERDIEM_OPEN_BANK_ANSWERED, b, 1)).toBeUndefined();
  });
});

describe('MemberAccountService over the real perDiemHome (T-1220)', () => {
  const IP = '198.51.100.4';
  let host: SimulatorHost;
  let banking: InstitutionUsBanking;
  let kyb: KybGate;
  let n = 0;
  const sim = () => host.simulators['institution-banking'];

  beforeAll(async () => {
    host = new SimulatorHost();
    const audit = new AuditService(db);
    kyb = new KybGate(new InstitutionKyb(db, new ApprovalService(db), audit));
    const platform = await sim().createEntity({ holder: 'platform', institutionId: uuidv7(NOW), legalName: 'holder_platform_subaccounts Israel Global Pay, LLC', ein: '98-7654321', idempotencyKey: 'platform-setup-0001' });
    sim().decide(platform.entityRef);
    banking = new InstitutionUsBanking({ db, flags: new StaticFlags(undefined, { 'institutions.usBanking': true }), audit, kyb, registry: host.registry, platformEntityRef: () => platform.entityRef });
  });

  async function linked(holder: 'institution' | 'platform', decide: boolean): Promise<{ id: string; ref?: string }> {
    const id = await institution();
    await decideKyb(db, id, 'approved');
    n += 1;
    const input = holder === 'institution' ? { holder, usEntity: { legalName: `ent_ok Friends ${n}`, ein: '12-3456789' } } : { holder };
    await banking.link(id, uuidv7(NOW), input as never, `own-link-${n}-0001`, IP, NOW);
    const ref = (await banking.account(id))?.ref;
    if (decide && ref && holder === 'institution') await banking.onProviderApplication(ref, sim().decide(ref), NOW);
    return ref ? { id, ref } : { id };
  }
  const real = () => {
    const b = build({ homeOf: perDiemHome({ banking, kyb, provider: 'simulator' }) });
    return b;
  };

  it('an institution with no link, a platform link or an own link not yet approved is FEATURE_OFF with no port call, no owner read and no row', async () => {
    const none = await institution();
    const platform = await linked('platform', false);
    const pending = await linked('institution', false);
    for (const inst of [none, platform.id, pending.id]) {
      const e = await enrolment(inst);
      const { sim: port, service, reads } = real();
      expect((await code(service.open({ enrolmentId: e }, NOW))).code).toBe('FEATURE_OFF');
      expect(port.calls).toHaveLength(0);
      expect(reads).toHaveLength(0);
      expect((await refs(e)).rows).toHaveLength(0);
    }
  });

  it('an approved own link opens in h:<its chapter>, and two institutions open in their own two homes', async () => {
    const a = await linked('institution', true);
    const b = await linked('institution', true);
    const ea = await enrolment(a.id);
    const eb = await enrolment(b.id);
    const { sim: port, service } = real();
    await service.open({ enrolmentId: ea }, NOW);
    await service.open({ enrolmentId: eb }, NOW);
    expect(port.calls.map((c) => c.homeRef)).toEqual([`h:${a.ref}`, `h:${b.ref}`]);
    expect(a.ref).not.toBe(b.ref);
  });
});
