// T-0619 institution KYB (TST-INS-011, REQ-INS-011, ADR-017):
// - a new institution is needs_more_info;
// - an amuta is refused approval while its CEO's sanctions hit is undisposed, and approved once that hit is
//   disposed of as a false positive;
// - a US school missing from IRS data is approved only on an exception with a reason;
// - screening is never excepted, and a true sanctions match bars approval;
// - a control person must hold T2, and a true PEP match makes the institution high risk;
// - a high-risk approval waits for a second compliance reviewer, never the proposer;
// - decisions, checks and dispositions are insert-only, and a replayed key answers the same decision.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, uuidv7 } from '@zuz/domain';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import type { Database } from '../db.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb } from '../test-institution.ts';
import { KybGate } from './kyb-gate.ts';
import { InstitutionKyb } from './kyb.ts';

let db: TestDatabase;
let kyb: InstitutionKyb;
let audit: AuditService;
const NOW = new Date('2026-11-10T09:00:00Z');
const CLEO = { partyId: uuidv7(NOW), role: 'compliance' };
const CARL = { partyId: uuidv7(NOW), role: 'compliance' };

async function institution(name: string): Promise<string> {
  const id = uuidv7();
  await db.query(`insert into org.institution (id, name, market) values ($1, $2, 'IL')`, [id, name]);
  return id;
}
/** A member with an approved KYC session at `tier`. */
async function member(tier: 'T1' | 'T2'): Promise<string> {
  const party = uuidv7();
  await db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, $3, 'IL', 'simulator', 'approved', $4, $4::timestamptz + interval '1 day', $4)`, [`kyc-${party}`, party, tier, NOW]);
  return party;
}
const check = (inst: string, kind: 'registry' | 'identifier' | 'exempt_status' | 'sanctions' | 'pep', result: 'clear' | 'hit' | 'missing' | 'excepted', personId?: string, detail?: Record<string, unknown>) =>
  kyb.recordCheck(inst, { kind, result, provider: 'simulator', ...(personId ? { personId } : {}), evidenceRef: `sim:${kind}`, ...(detail ? { detail } : {}) }, CLEO.partyId, NOW);
/** An amuta whose registry, identifier and proper-management checks are clear, with a T2 chair and a T2 CEO, all screened clear. */
async function readyAmuta(): Promise<{ inst: string; chair: string; ceo: string }> {
  const inst = await institution('Yeshivat Example');
  for (const k of ['registry', 'identifier', 'exempt_status', 'sanctions', 'pep'] as const) await check(inst, k, 'clear');
  const chair = (await kyb.addPerson(inst, { fullName: 'Rav Chair', roles: ['board', 'control'], partyId: await member('T2') }, `p-${inst}-chair`, CLEO, NOW)).id;
  const ceo = (await kyb.addPerson(inst, { fullName: 'CEO Example', roles: ['control', 'signatory'], partyId: await member('T2') }, `p-${inst}-ceo`, CLEO, NOW)).id;
  for (const person of [chair, ceo]) for (const k of ['sanctions', 'pep'] as const) await check(inst, k, 'clear', person);
  return { inst, chair, ceo };
}
const refusal = async (p: Promise<unknown>): Promise<DomainError> => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(DomainError);
  return e as DomainError;
};

beforeAll(async () => {
  db = await createTestDatabase();
  audit = new AuditService(db);
  kyb = new InstitutionKyb(db, new ApprovalService(db), audit);
}, 60_000);
afterAll(async () => db.close());

describe('institution KYB (T-0619, TST-INS-011)', () => {
  it('a new institution is needs_more_info, and its record lists everything an approval lacks', async () => {
    const inst = await institution('New School');
    expect(await kyb.current(inst)).toEqual({ status: 'needs_more_info', reasons: [] });
    expect((await kyb.record(inst)).blocking).toEqual(['registry_not_clear', 'identifier_not_clear', 'exempt_status_not_shown', 'sanctions_not_screened:institution', 'pep_not_screened:institution', 'no_control_person']);
  });

  it('an undisposed sanctions hit on the CEO refuses approval; disposed of as a false positive, the amuta is approved', async () => {
    const { inst, ceo } = await readyAmuta();
    const hit = await check(inst, 'sanctions', 'hit', ceo, { list: 'NBCTF', score: 0.82 });
    const e = await refusal(kyb.decide(inst, { status: 'approved', risk: 'medium', reasons: ['Registry, ניהול תקין and screening clear'] }, `d-${inst}-1`, CLEO, NOW));
    expect(e).toMatchObject({ code: 'VALIDATION_FAILED', extra: { blocking: [`sanctions_hit_undisposed:${hit.id}`] } });
    expect((await kyb.current(inst)).status).toBe('needs_more_info');

    await kyb.dispose(hit.id, { outcome: 'false_positive', note: 'Different date of birth and ID number' }, CLEO, NOW);
    await expect(kyb.dispose(hit.id, { outcome: 'true_match', note: 'again' }, CLEO, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const ok = await kyb.decide(inst, { status: 'approved', risk: 'medium', reasons: ['Registry, ניהול תקין and screening clear'] }, `d-${inst}-2`, CLEO, NOW);
    expect(ok.decision).toMatchObject({ status: 'approved', risk: 'medium', decidedBy: CLEO.partyId });
    // A replayed key answers the decision; the audit names who decided and what changed.
    expect((await kyb.decide(inst, { status: 'approved', risk: 'medium' }, `d-${inst}-2`, CLEO, NOW)).decision).toMatchObject({ status: 'approved' });
    const trail = (await audit.list(inst, 10)).map((x) => [x.action, x.payload]);
    expect(trail).toContainEqual(['institution.kyb.decide', expect.objectContaining({ from: 'needs_more_info', to: 'approved', risk: 'medium' })]);
    expect(trail.map(([a]) => a)).toContain('institution.kyb.dispose');
  });

  it('a US school missing from IRS data is approved only on an exception with a reason; screening is never excepted; a true sanctions match bars approval', async () => {
    const { inst, chair } = await readyAmuta();
    await check(inst, 'exempt_status', 'missing');
    expect((await refusal(kyb.decide(inst, { status: 'approved', risk: 'low' }, `d-${inst}-1`, CLEO, NOW))).extra['blocking']).toEqual(['exempt_status_not_shown']);
    await expect(check(inst, 'exempt_status', 'excepted')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await check(inst, 'exempt_status', 'excepted', undefined, { reason: 'Church-integrated school: exempt without filing (IRS Pub 1828); state nonprofit filing on file' });
    await check(inst, 'sanctions', 'excepted', chair, { reason: 'trying to skip screening' });
    expect((await refusal(kyb.decide(inst, { status: 'approved', risk: 'low' }, `d-${inst}-2`, CLEO, NOW))).extra['blocking']).toEqual([`sanctions_not_screened:${chair}`]);
    const hit = await check(inst, 'sanctions', 'hit', chair, { list: 'OFAC SDN' });
    await kyb.dispose(hit.id, { outcome: 'true_match', note: 'Confirmed SDN match' }, CLEO, NOW);
    expect((await refusal(kyb.decide(inst, { status: 'approved', risk: 'low' }, `d-${inst}-3`, CLEO, NOW))).extra['blocking']).toEqual([`sanctions_true_match:${hit.id}`]);
    // Rejecting needs a reason, and is not blocked by anything.
    await expect(kyb.decide(inst, { status: 'rejected' }, `d-${inst}-4`, CLEO, NOW)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await kyb.decide(inst, { status: 'rejected', reasons: ['Board member on the OFAC SDN list'] }, `d-${inst}-5`, CLEO, NOW)).decision).toMatchObject({ status: 'rejected' });
  });

  it('a control person below T2 blocks approval; a true PEP match makes the institution high risk', async () => {
    const { inst } = await readyAmuta();
    const treasurer = (await kyb.addPerson(inst, { fullName: 'Treasurer', roles: ['control'], partyId: await member('T1') }, `p-${inst}-t`, CLEO, NOW)).id;
    for (const k of ['sanctions', 'pep'] as const) await check(inst, k, 'clear', treasurer);
    expect((await refusal(kyb.decide(inst, { status: 'approved', risk: 'low' }, `d-${inst}-1`, CLEO, NOW))).extra['blocking']).toEqual([`control_person_not_t2:${treasurer}`]);
    await db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) select 'kyc2-' || party_id, party_id, 'T2', 'IL', 'simulator', 'approved', $2, $2::timestamptz + interval '1 day', $2 from org.kyb_person where id = $1`, [treasurer, NOW]);
    const pep = await check(inst, 'pep', 'hit', treasurer, { role: 'Local council member' });
    await kyb.dispose(pep.id, { outcome: 'true_match', note: 'Sits on the local council' }, CLEO, NOW);
    expect((await refusal(kyb.decide(inst, { status: 'approved', risk: 'medium' }, `d-${inst}-2`, CLEO, NOW))).extra['blocking']).toEqual(['pep_requires_high_risk']);
  });

  it('a high-risk approval waits for a second compliance reviewer; the proposer cannot be the second', async () => {
    const { inst } = await readyAmuta();
    const proposed = await kyb.decide(inst, { status: 'approved_with_limits', risk: 'high', reasons: ['Foreign funding; EDD done'] }, `d-${inst}-1`, CLEO, NOW);
    expect(proposed.approval).toMatchObject({ kind: 'kyb_decision', status: 'awaiting_second_approval', approvals: 1 });
    expect((await kyb.current(inst)).status).toBe('needs_more_info');
    expect((await kyb.record(inst)).pendingApproval?.id).toBe(proposed.approval!.id);
    await expect(kyb.approveDecision(proposed.approval!.id, CLEO, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(kyb.approveDecision(proposed.approval!.id, { partyId: uuidv7(), role: 'admin' }, NOW)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const second = await kyb.approveDecision(proposed.approval!.id, CARL, NOW);
    expect(second).toMatchObject({ approval: { status: 'approved' }, decision: { status: 'approved_with_limits', risk: 'high', decidedBy: CARL.partyId } });
    expect((await audit.list(inst, 10)).find((x) => x.action === 'institution.kyb.decide')?.payload).toMatchObject({ approvalId: proposed.approval!.id, proposedBy: CLEO.partyId });
  });

  it('checks, dispositions and decisions cannot be updated or deleted by the app role; the latest row is the state', async () => {
    const { inst } = await readyAmuta();
    await kyb.decide(inst, { status: 'needs_more_info', reasons: ['Waiting for the signatory protocol'] }, `d-${inst}-1`, CLEO, NOW);
    for (const sql of ['update org.kyb_decision set status = $1', 'delete from org.kyb_check where institution_id = $1', 'update org.kyb_disposition set note = $1']) {
      await expect(db.asRole('club_app', (c) => c.query(sql, [sql.includes('kyb_check') ? inst : 'approved']))).rejects.toThrow(/permission denied/);
    }
    // A person's member party is the one thing that may be linked later.
    await db.asRole('club_app', (c) => c.query(`update org.kyb_person set party_id = $1 where institution_id = $2 and full_name = 'Rav Chair'`, [uuidv7(), inst]));
  });
});

describe('a hit counts until it is disposed of (T-1888, REQ-INS-011)', () => {
  type Screen = 'sanctions' | 'pep';
  const byHand = (inst: string, kind: Screen, personId?: string) =>
    kyb.recordCheck(inst, { kind, result: 'clear', provider: 'compliance', ...(personId ? { personId } : {}) }, CLEO.partyId, NOW);
  const falsePositive = (id: string) => kyb.dispose(id, { outcome: 'false_positive', note: 'Different date of birth' }, CLEO, NOW);
  const trueMatch = (id: string) => kyb.dispose(id, { outcome: 'true_match', note: 'Confirmed' }, CLEO, NOW);
  let keys = 0;
  const approve = (inst: string, risk: 'low' | 'high' = 'low') => kyb.decide(inst, { status: 'approved', risk }, `t1888-${inst}-${++keys}`, CLEO, NOW);
  const blocked = async (inst: string) => (await refusal(approve(inst))).extra['blocking'];

  for (const kind of ['sanctions', 'pep'] as const) {
    for (const who of ['person', 'institution'] as const) {
      it(`a ${kind} hit on the ${who} followed by a clear still refuses approval until disposed of as a false positive`, async () => {
        const { inst, ceo } = await readyAmuta();
        const subject = who === 'person' ? ceo : undefined;
        const hit = await check(inst, kind, 'hit', subject);
        const clear = await check(inst, kind, 'clear', subject);
        expect(await blocked(inst)).toEqual([`${kind}_hit_undisposed:${hit.id}`]);
        const record = await kyb.record(inst);
        expect(record.blocking).toEqual([`${kind}_hit_undisposed:${hit.id}`]);
        // The latest of each kind first, then the older hit.
        expect(record.checks.at(-1)?.id).toBe(hit.id);
        expect(record.checks.slice(0, -1).map((c) => c.id)).toContain(clear.id);
        expect((await kyb.peopleAndChecks(inst)).checks.map((c) => c.id)).not.toContain(hit.id);
        expect(await kyb.openSanctionsMatches(inst)).toEqual(kind === 'sanctions' ? [hit.id] : []);

        expect(await falsePositive(hit.id)).toMatchObject({ id: hit.id, disposition: { outcome: 'false_positive' } });
        expect(await kyb.openSanctionsMatches(inst)).toEqual([]);
        expect((await kyb.record(inst)).checks.map((c) => c.id)).not.toContain(hit.id);
        expect((await approve(inst)).decision).toMatchObject({ status: 'approved' });
      });
    }
  }

  it('two hits need two dispositions, and the latest hit is listed once', async () => {
    const { inst, ceo } = await readyAmuta();
    const first = await check(inst, 'sanctions', 'hit', ceo);
    const second = await check(inst, 'sanctions', 'hit', ceo);
    expect(await blocked(inst)).toEqual([`sanctions_hit_undisposed:${first.id}`, `sanctions_hit_undisposed:${second.id}`]);
    expect((await kyb.record(inst)).checks.filter((c) => c.result === 'hit').map((c) => c.id)).toEqual([second.id, first.id]);
    expect(await kyb.openSanctionsMatches(inst)).toEqual([first.id, second.id].sort());
    await falsePositive(second.id);
    expect(await blocked(inst)).toEqual([`sanctions_hit_undisposed:${first.id}`]);
    await falsePositive(first.id);
    expect((await approve(inst)).decision).toMatchObject({ status: 'approved' });
  });

  it('a hit on one person is not lifted by a clear of another subject', async () => {
    const { inst, chair, ceo } = await readyAmuta();
    const hit = await check(inst, 'sanctions', 'hit', ceo);
    await check(inst, 'sanctions', 'clear', chair);
    await check(inst, 'sanctions', 'clear');
    expect(await blocked(inst)).toEqual([`sanctions_hit_undisposed:${hit.id}`]);
    await trueMatch(hit.id);
    await check(inst, 'sanctions', 'clear', chair);
    await check(inst, 'sanctions', 'clear');
    expect(await blocked(inst)).toEqual([`sanctions_true_match:${hit.id}`]);
  });

  it('a true sanctions match counts after a hand-recorded clear, and a later provider clear of the same subject and kind lifts it', async () => {
    for (const onPerson of [true, false]) {
      const { inst, ceo } = await readyAmuta();
      const other = await readyAmuta();
      const subject = onPerson ? ceo : undefined;
      const hit = await check(inst, 'sanctions', 'hit', subject);
      await trueMatch(hit.id);
      await byHand(inst, 'sanctions', subject);
      // Neither another kind, another institution nor a later answer that is not clear lifts it.
      await check(inst, 'pep', 'clear', subject);
      await check(other.inst, 'sanctions', 'clear');
      await check(inst, 'sanctions', 'missing', subject);
      await byHand(inst, 'sanctions', subject);
      expect(await blocked(inst)).toEqual([`sanctions_true_match:${hit.id}`]);
      expect(await kyb.openSanctionsMatches(inst)).toEqual([hit.id]);
      expect(await kyb.openSanctionsMatches(other.inst)).toEqual([]);
      expect((await kyb.record(inst)).checks.map((c) => c.id)).toContain(hit.id);

      await check(inst, 'sanctions', 'clear', subject);
      expect(await kyb.openSanctionsMatches(inst)).toEqual([]);
      expect((await kyb.record(inst)).checks.map((c) => c.id)).not.toContain(hit.id);
      expect((await approve(inst)).decision).toMatchObject({ status: 'approved' });
    }
  });

  it('a true PEP match keeps the high-risk requirement after a hand-recorded clear, until a provider clear', async () => {
    const { inst, ceo } = await readyAmuta();
    const hit = await check(inst, 'pep', 'hit', ceo);
    await trueMatch(hit.id);
    await byHand(inst, 'pep', ceo);
    expect(await blocked(inst)).toEqual(['pep_requires_high_risk']);
    expect((await approve(inst, 'high')).approval).toMatchObject({ status: 'awaiting_second_approval' });
    await check(inst, 'pep', 'clear', ceo);
    expect((await approve(inst)).decision).toMatchObject({ status: 'approved', risk: 'low' });
  });

  it('the second reviewer is refused while an older hit is open', async () => {
    const { inst, ceo } = await readyAmuta();
    const proposed = await approve(inst, 'high');
    const hit = await check(inst, 'sanctions', 'hit', ceo);
    await check(inst, 'sanctions', 'clear', ceo);
    const e = await refusal(kyb.approveDecision(proposed.approval!.id, CARL, NOW));
    expect(e.extra['blocking']).toEqual([`sanctions_hit_undisposed:${hit.id}`]);
    await falsePositive(hit.id);
    expect((await kyb.approveDecision(proposed.approval!.id, CARL, NOW)).decision).toMatchObject({ status: 'approved' });
  });

  it('an approved institution with a new hit keeps its decision, with payouts and credit suspended after a later clear too', async () => {
    const { inst, ceo } = await readyAmuta();
    await approve(inst);
    const gate = new KybGate(kyb);
    const hit = await check(inst, 'sanctions', 'hit', ceo);
    for (const later of [false, true]) {
      if (later) await check(inst, 'sanctions', 'clear', ceo);
      expect((await kyb.current(inst)).status).toBe('approved');
      for (const capability of ['payouts', 'credit'] as const) {
        expect(await refusal(gate.require(inst, capability))).toMatchObject({ code: 'FEATURE_OFF', extra: { sanctionsMatches: [hit.id] } });
      }
      expect(await gate.allows(inst, 'deposits')).toBe(true);
    }
  });

  it('a record with no hit under screening lists the latest checks only', async () => {
    const { inst } = await readyAmuta();
    await check(inst, 'registry', 'hit');
    await check(inst, 'registry', 'clear');
    await check(inst, 'sanctions', 'clear');
    const record = await kyb.record(inst);
    expect(record.checks).toEqual((await kyb.peopleAndChecks(inst)).checks);
    expect(record.blocking).toEqual([]);
    expect(await kyb.openSanctionsMatches(inst)).toEqual([]);
  });

  it('an overdue approval with an open hit still lapses', async () => {
    const { inst } = await readyAmuta();
    await db.query(`insert into org.kyb_decision (id, institution_id, status, risk, reasons, decided_by, decided_at) values ($1, $2, 'approved', 'high', '{}', $3, '2024-10-01T08:00:00Z')`, [uuidv7(), inst, CLEO.partyId]);
    await check(inst, 'sanctions', 'hit');
    await check(inst, 'sanctions', 'clear');
    expect(await kyb.refreshOverdue(NOW)).toContain(inst);
    expect(await kyb.current(inst)).toMatchObject({ status: 'approved_with_limits', reasons: ['refresh_overdue'] });
  });
});

describe('a KYB decision is written whole (T-1940)', () => {
  const approvals = () => new ApprovalService(db);
  const reviewer = () => ({ partyId: uuidv7(), role: 'compliance' });
  let keys = 0;
  const key = () => `t1940-kyb-${++keys}`;
  const propose = async (inst: string, k = key()) => (await kyb.decide(inst, { status: 'approved', risk: 'high' }, k, CLEO, NOW)).approval!;
  async function failing(table: string, work: () => Promise<void>): Promise<void> {
    await db.query(`create or replace function public.t1940_fail() returns trigger language plpgsql as $$ begin raise exception 't1940 injected'; end $$`);
    await db.query(`create trigger t1940_fail before insert on ${table} for each row execute function public.t1940_fail()`);
    try {
      await work();
    } finally {
      await db.query(`drop trigger t1940_fail on ${table}`);
    }
  }
  const rows = async (sql: string, params: unknown[]) => (await db.query(`select 1 from ${sql}`, params)).rows.length;
  const audits = (inst: string, action: string) => rows('audit.entry where subject = $1 and action = $2', [inst, `institution.kyb.${action}`]);
  const written = async (inst: string) => ({ kyb: (await kyb.current(inst)).status, decisions: await rows('org.kyb_decision where institution_id = $1', [inst]), audit: await audits(inst, 'decide') });
  const state = async (inst: string, id: string) => ({ request: (await approvals().get(id))!.status, approvals: await rows('ops.approval_decision where request_id = $1', [id]), ...(await written(inst)) });
  const none = { kyb: 'needs_more_info', decisions: 0, audit: 0 };
  const open = { request: 'awaiting_second_approval', approvals: 1, ...none };
  const done = { request: 'approved', approvals: 2, kyb: 'approved', decisions: 1, audit: 1 };

  describe('the approval and its effect are one (T-1940)', () => {
    it.each(['audit.entry', 'org.kyb_decision'])('a failing write of %s leaves the request open and the institution as it was; the same reviewer then approves it once', async (table) => {
      const { inst } = await readyAmuta();
      const req = await propose(inst);
      const by = reviewer();
      await failing(table, async () => expect(kyb.approveDecision(req.id, by, NOW)).rejects.toThrow('t1940 injected'));
      expect(await state(inst, req.id)).toEqual(open);
      expect((await kyb.approveDecision(req.id, by, NOW)).decision).toMatchObject({ status: 'approved', decidedBy: by.partyId });
      expect(await state(inst, req.id)).toEqual(done);
      for (const who of [by, reviewer()]) await expect(kyb.approveDecision(req.id, who, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await state(inst, req.id)).toEqual(done);
    });

    it('the record is the one that stands once the request is held: one that no longer supports the approval is refused, and the request stays open', async () => {
      const { inst } = await readyAmuta();
      const service = approvals();
      const own = new InstitutionKyb(db, service, audit);
      const req = await propose(inst);
      const decide = service.decide.bind(service);
      vi.spyOn(service, 'decide').mockImplementationOnce(async (id, by, decision, now, opts) => {
        await opts.tx!.query(`insert into org.kyb_check (id, institution_id, kind, result, provider, checked_at) values ($1, $2, 'sanctions', 'hit', 'simulator', $3)`, [uuidv7(), inst, NOW]);
        return decide(id, by, decision, now, opts);
      });
      expect((await refusal(own.approveDecision(req.id, CARL, NOW))).extra['blocking']).toEqual([expect.stringMatching(/^sanctions_hit_undisposed:/)]);
      expect(await state(inst, req.id)).toEqual(open);
      const hit = await check(inst, 'sanctions', 'hit');
      await expect(own.approveDecision(req.id, CARL, NOW)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(await state(inst, req.id)).toEqual(open);
      await kyb.dispose(hit.id, { outcome: 'false_positive', note: 'Different person' }, CLEO, NOW);
      await own.approveDecision(req.id, CARL, NOW);
      expect(await state(inst, req.id)).toEqual(done);
    });

    it('a request past its time is refused and reads as expired; another kind of request is not touched', async () => {
      const { inst } = await readyAmuta();
      const req = await propose(inst);
      const late = new Date(NOW.getTime() + 8 * 86_400_000);
      await expect(kyb.approveDecision(req.id, CARL, late)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'Request expired' });
      expect(await state(inst, req.id)).toEqual({ ...open, request: 'expired' });
      const other = await approvals().request({ kind: 'credit_limit', subject: 't1940:kyb-credit', scope: 'platform', requestedBy: CLEO, payload: {} }, NOW);
      await expect(kyb.approveDecision(other.id, CARL, late)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect((await approvals().get(other.id))!.status).toBe('awaiting_second_approval');
    });

    it('an approval that does not complete the request decides nothing', async () => {
      const { inst } = await readyAmuta();
      const { id } = await approvals().request({ kind: 'kyb_decision', subject: `kyb:${inst}:bare`, scope: 'platform', requestedBy: CLEO, payload: { institutionId: inst, status: 'approved', risk: 'high', reasons: [], idempotencyKey: `bare-${inst}` } }, NOW);
      expect(await kyb.approveDecision(id, CARL, NOW)).toEqual({ approval: expect.objectContaining({ status: 'awaiting_second_approval' }) });
      expect(await state(inst, id)).toEqual(open);
    });

    it('an approval whose key already decided something else is refused, and the request stays open', async () => {
      const { inst } = await readyAmuta();
      const k = key();
      const req = await propose(inst, k);
      await kyb.decide(inst, { status: 'rejected', reasons: ['Not this year'] }, k, CLEO, NOW);
      await expect(kyb.approveDecision(req.id, CARL, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await state(inst, req.id)).toEqual({ ...open, kyb: 'rejected', decisions: 1, audit: 1 });
    });

    it.each([['approved', { status: 'approved', risk: 'low' }], ['needs_more_info', { status: 'needs_more_info', reasons: ['Protocol missing'] }], ['rejected', { status: 'rejected', reasons: ['Closed'] }]] as const)('one person decides %s: a failing audit write leaves no decision, and a repeat with the same key decides once', async (status, input) => {
      const { inst } = await readyAmuta();
      const k = key();
      await failing('audit.entry', async () => expect(kyb.decide(inst, input, k, CLEO, NOW)).rejects.toThrow('t1940 injected'));
      expect(await written(inst)).toEqual(none);
      for (let i = 0; i < 2; i++) expect((await kyb.decide(inst, input, k, CLEO, NOW)).decision).toMatchObject({ status });
      expect(await written(inst)).toEqual({ kyb: status, decisions: 1, audit: 1 });
    });

    it('a repeat that did not see the first decision answers it, with no second row and no second audit entry', async () => {
      const { inst } = await readyAmuta();
      const k = key();
      const input = { status: 'approved', risk: 'low' };
      await kyb.decide(inst, input, k, CLEO, NOW);
      const blind: Database = { query: (t, p) => (t.includes('where idempotency_key = $1') ? Promise.resolve({ rows: [], rowCount: 0 }) : db.query(t, p)), transaction: (fn) => db.transaction(fn) };
      expect((await new InstitutionKyb(blind, approvals(), audit).decide(inst, input, k, CLEO, NOW)).decision).toMatchObject({ status: 'approved' });
      expect(await written(inst)).toEqual({ kyb: 'approved', decisions: 1, audit: 1 });
    });

    it('the lapse of an overdue approval is one with its audit entry, and does not follow a decision made since', async () => {
      const long = '2024-10-01T08:00:00Z';
      const overdue = async () => {
        const inst = await institution('Overdue School');
        await db.query(`insert into org.kyb_decision (id, institution_id, status, risk, reasons, decided_by, decided_at) values ($1, $2, 'approved', 'high', '{}', $3, $4)`, [uuidv7(), inst, CLEO.partyId, long]);
        return inst;
      };
      const inst = await overdue();
      await failing('audit.entry', async () => expect(kyb.refreshOverdue(NOW)).rejects.toThrow('t1940 injected'));
      expect((await kyb.current(inst)).status).toBe('approved');
      expect(await kyb.refreshOverdue(NOW)).toContain(inst);
      expect(await written(inst)).toEqual({ kyb: 'approved_with_limits', decisions: 2, audit: 1 });

      const other = await overdue();
      let read = false;
      const slow: Database = {
        query: async (t, p) => {
          const r = await db.query(t, p);
          if (!read && t.includes('make_interval')) {
            read = true;
            await decideKyb(db, other, 'rejected');
          }
          return r as never;
        },
        transaction: (fn) => db.transaction(fn),
      };
      expect(await new InstitutionKyb(slow, approvals(), audit).refreshOverdue(NOW)).not.toContain(other);
      expect(await written(other)).toEqual({ kyb: 'rejected', decisions: 2, audit: 0 });
    });

    it('a disposition is one with its audit entry; a hit is disposed of once', async () => {
      const { inst } = await readyAmuta();
      const hit = await check(inst, 'sanctions', 'hit');
      const dispose = () => kyb.dispose(hit.id, { outcome: 'false_positive', note: 'Different person' }, CLEO, NOW);
      const count = async () => [await rows('org.kyb_disposition where check_id = $1', [hit.id]), await audits(inst, 'dispose')];
      await failing('audit.entry', async () => expect(dispose()).rejects.toThrow('t1940 injected'));
      expect(await count()).toEqual([0, 0]);
      expect(await dispose()).toMatchObject({ id: hit.id, disposition: { outcome: 'false_positive' } });
      await expect(dispose()).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'This hit is already disposed of' });
      expect(await count()).toEqual([1, 1]);
    });
  });

  describe('a proposal is written whole (T-1940)', () => {
    it.each(['ops.approval_request', 'ops.approval_decision', 'audit.entry'])('a failing write of %s leaves nothing of a high-risk proposal, and the same call then succeeds', async (table) => {
      const { inst } = await readyAmuta();
      const k = key();
      const left = async () => [await rows(`ops.approval_request where subject = $1`, [`kyb:${inst}:${k}`]), await audits(inst, 'propose')];
      await failing(table, async () => expect(propose(inst, k)).rejects.toThrow('t1940 injected'));
      expect(await left()).toEqual([0, 0]);
      const req = await propose(inst, k);
      expect(req).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });
      expect((await propose(inst, k)).id).toBe(req.id);
      expect(await left()).toEqual([1, 1]);
      expect(await state(inst, req.id)).toEqual(open);
    });
  });
});
