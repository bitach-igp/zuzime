// T-0619 institution KYB (TST-INS-011, REQ-INS-011, ADR-017):
// - a new institution is needs_more_info;
// - an amuta is refused approval while its CEO's sanctions hit is undisposed, and approved once that hit is
//   disposed of as a false positive;
// - a US school missing from IRS data is approved only on an exception with a reason;
// - screening is never excepted, and a true sanctions match bars approval;
// - a control person must hold T2, and a true PEP match makes the institution high risk;
// - a high-risk approval waits for a second compliance reviewer, never the proposer;
// - decisions, checks and dispositions are insert-only, and a replayed key answers the same decision.
// T-2115 (REQ-INS-011): a person's decision ends an earlier proposal, and a key is bound to the whole request.
// T-2310 (REQ-INS-011): a later, linked entry of the same person takes the place of an unlinked one; its hits still count.
// T-2311 (REQ-INS-011): the bank's identity check of a control person, as compliance records it, opens one approval.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, uuidv7 } from '@zuz/domain';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import type { Database } from '../db.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb } from '../test-institution.ts';
import type { HttpRequest } from '../http.ts';
import type { KybChecks } from './kyb-checks.ts';
import { KybGate } from './kyb-gate.ts';
import { kybHandlers } from './kyb-handlers.ts';
import { InstitutionKyb, KYB_SWEEP_ACTOR, lockCredit } from './kyb.ts';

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
/** An account in `status`. */
async function account(status: 'pending' | 'active' | 'restricted' | 'closed'): Promise<string> {
  const party = uuidv7();
  await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, $4, $5)`, [party, randomBytes(32), randomBytes(16), status, NOW]);
  return party;
}
/** A member with an approved KYC session at `tier`. */
async function member(tier: 'T1' | 'T2'): Promise<string> {
  const party = await account('active');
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
  await db.query(`insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at) values ($1, 'Cleo Example', $2, $3, 'active', 'invite', $4, $4)`, [CLEO.partyId, randomBytes(16), randomBytes(32), NOW]);
}, 60_000);
afterAll(async () => db.close());

describe('the institution credit lock (T-2176, TST-INS-008)', () => {
  it('is one lock whatever the letter case of the id', async () => {
    const id = uuidv7();
    const held = await db.transaction(async (tx) => {
      await lockCredit(tx, id.toUpperCase());
      await lockCredit(tx, id);
      return (await tx.query<{ n: number }>(`select count(*)::int as n from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()`)).rows[0]!.n;
    });
    expect(held).toBe(1);
  });
});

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
    expect((await kyb.decide(inst, { status: 'approved', risk: 'medium', reasons: ['Registry, ניהול תקין and screening clear'] }, `d-${inst}-2`, CLEO, NOW)).decision).toMatchObject({ status: 'approved' });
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

describe('a KYB decision is written whole (T-1990)', () => {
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

  describe('the approval and its effect are one (T-1990)', () => {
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
      // The proposal holds the key: deciding something else under it is refused and writes nothing.
      await expect(kyb.decide(inst, { status: 'rejected', reasons: ['Not this year'] }, k, CLEO, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await state(inst, req.id)).toEqual(open);
      // A decision under the key that ends no proposal (the sweep's own) still cannot be written twice.
      await db.query(`insert into org.kyb_decision (id, institution_id, idempotency_key, status, risk, reasons, decided_by, decided_at) values ($1, $2, $3, 'approved_with_limits', 'high', '{}', $4, $5)`, [uuidv7(), inst, k, KYB_SWEEP_ACTOR.partyId, NOW]);
      await expect(kyb.approveDecision(req.id, CARL, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'The key of this proposal already made another decision; propose it again' });
      expect(await state(inst, req.id)).toEqual({ ...open, kyb: 'approved_with_limits', decisions: 1, audit: 0 });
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

  describe('a proposal is written whole (T-1990)', () => {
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

describe('a KYB decision stands on the record as it is (T-2115, TST-INS-011, TST-INS-013)', () => {
  let keys = 0;
  const key = () => `t2115-kyb-${++keys}`;
  const high = { status: 'approved', risk: 'high', reasons: ['EDD done'] };
  const propose = async (inst: string) => (await kyb.decide(inst, high, key(), CLEO, NOW)).approval!;
  const decisions = async (inst: string) => (await db.query<{ status: string }>('select status from org.kyb_decision where institution_id = $1 order by seq', [inst])).rows.map((r) => r.status);
  const requests = async (inst: string) => (await db.query(`select 1 from ops.approval_request where kind = 'kyb_decision' and payload->>'institutionId' = $1`, [inst])).rows.length;
  const conflict = async (p: Promise<unknown>) => expect(await refusal(p)).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  async function failingAudit(work: () => Promise<void>): Promise<void> {
    await db.query(`create or replace function public.t2115_fail() returns trigger language plpgsql as $$ begin raise exception 't2115 injected'; end $$`);
    await db.query('create trigger t2115_fail before insert on audit.entry for each row execute function public.t2115_fail()');
    try {
      await work();
    } finally {
      await db.query('drop trigger t2115_fail on audit.entry');
    }
  }

  it.each([
    ['rejected', { status: 'rejected', reasons: ['Closed'] }],
    ['needs_more_info', { status: 'needs_more_info', reasons: ['Protocol missing'] }],
    ['approved_with_limits', { status: 'approved_with_limits', risk: 'low' }],
  ] as const)('a person who decides %s after a proposal ends it: the second review is refused, the decision stands, and a new proposal can be approved', async (status, input) => {
    const { inst } = await readyAmuta();
    const first = await propose(inst);
    await kyb.decide(inst, input, key(), CLEO, NOW);
    expect((await kyb.record(inst)).pendingApproval).toBeUndefined();
    await conflict(kyb.approveDecision(first.id, CARL, NOW));
    expect(await decisions(inst)).toEqual([status]);
    expect((await db.query('select 1 from ops.approval_decision where request_id = $1', [first.id])).rows).toHaveLength(1);
    const again = await propose(inst);
    expect((await kyb.record(inst)).pendingApproval?.id).toBe(again.id);
    expect((await kyb.approveDecision(again.id, CARL, NOW)).decision).toMatchObject({ status: 'approved', risk: 'high' });
  });

  it('a second review that completes another proposal of the institution ends this one', async () => {
    const { inst } = await readyAmuta();
    const [first, second] = [await propose(inst), await propose(inst)];
    await kyb.approveDecision(second.id, CARL, NOW);
    await conflict(kyb.approveDecision(first.id, CARL, NOW));
    expect(await decisions(inst)).toEqual(['approved']);
  });

  it('the lapse of an overdue approval between a proposal and its second review does not end the proposal', async () => {
    const { inst } = await readyAmuta();
    await db.query(`insert into org.kyb_decision (id, institution_id, status, risk, reasons, decided_by, decided_at) values ($1, $2, 'approved', 'high', '{}', $3, '2024-10-01T08:00:00Z')`, [uuidv7(), inst, CLEO.partyId]);
    const req = await propose(inst);
    expect(await kyb.refreshOverdue(NOW)).toContain(inst);
    expect((await kyb.record(inst)).pendingApproval?.id).toBe(req.id);
    expect((await kyb.approveDecision(req.id, CARL, NOW)).decision).toMatchObject({ status: 'approved' });
    expect(await decisions(inst)).toEqual(['approved', 'approved_with_limits', 'approved']);
  });

  it('a key answers its decision after a later one stands, and another request under it is refused', async () => {
    const { inst } = await readyAmuta();
    const other = await readyAmuta();
    const asked = { status: 'approved', risk: 'low', reasons: ['Clear', 'Visited'] };
    const k = key();
    const first = (await kyb.decide(inst, asked, k, CLEO, NOW)).decision!;
    await kyb.decide(inst, { status: 'rejected', reasons: ['Closed'] }, key(), CARL, NOW);
    // The record no longer supports an approval: the repeat is still answered.
    await check(inst, 'registry', 'hit');
    expect(await kyb.decide(inst, asked, k, CLEO, NOW)).toEqual({ decision: first });
    expect(await kyb.decide(inst, { status: 'approved', risk: 'low', reasons: [' Clear ', 'Visited', ''] }, k, CLEO, NOW)).toEqual({ decision: first });
    for (const changed of [
      { ...asked, status: 'approved_with_limits' },
      { ...asked, risk: 'medium' },
      { ...asked, risk: 'high' },
      { status: 'approved', reasons: asked.reasons },
      { ...asked, reasons: ['Clear'] },
      { ...asked, reasons: ['Clear', 'Visited twice'] },
      { status: 'needs_more_info' },
    ]) await conflict(kyb.decide(inst, changed, k, CLEO, NOW));
    await conflict(kyb.decide(other.inst, asked, k, CLEO, NOW));
    expect(await decisions(inst)).toEqual(['approved', 'rejected']);
    expect(await decisions(other.inst)).toEqual([]);
    expect(await requests(inst)).toBe(0);
  });

  it('a key answers its proposal, also after a later decision, and another request under it is refused', async () => {
    const { inst } = await readyAmuta();
    const other = await readyAmuta();
    const k = key();
    const proposed = (await kyb.decide(inst, high, k, CLEO, NOW)).approval!;
    const same = async () => expect(await kyb.decide(inst, high, k, CLEO, NOW)).toEqual({ approval: proposed });
    const others = async () => {
      for (const changed of [{ ...high, status: 'approved_with_limits' }, { ...high, risk: 'low' }, { ...high, reasons: [] }, { status: 'rejected', reasons: ['EDD done'] }]) await conflict(kyb.decide(inst, changed, k, CLEO, NOW));
      await conflict(kyb.decide(other.inst, high, k, CLEO, NOW));
    };
    await same();
    await others();
    await kyb.decide(inst, { status: 'rejected', reasons: ['Closed'] }, key(), CARL, NOW);
    await check(inst, 'registry', 'hit');
    await same();
    await others();
    expect([await requests(inst), await requests(other.inst)]).toEqual([1, 0]);
    expect(await decisions(inst)).toEqual(['rejected']);
  });

  it('once a proposal is approved, its key answers that decision', async () => {
    const { inst } = await readyAmuta();
    const k = key();
    const proposed = (await kyb.decide(inst, high, k, CLEO, NOW)).approval!;
    const approved = (await kyb.approveDecision(proposed.id, CARL, NOW)).decision!;
    await kyb.decide(inst, { status: 'rejected', reasons: ['Closed'] }, key(), CARL, NOW);
    expect(await kyb.decide(inst, high, k, CLEO, NOW)).toEqual({ decision: approved });
    await conflict(kyb.decide(inst, { ...high, reasons: ['Other'] }, k, CLEO, NOW));
  });

  it('a request that did not see the first one under its key is refused when it differs, and writes nothing', async () => {
    const blind: Database = { query: (t, p) => (t.includes('where idempotency_key = $1') || t.includes(`payload->>'idempotencyKey' = $1`) ? Promise.resolve({ rows: [], rowCount: 0 }) : db.query(t, p)), transaction: (fn) => db.transaction(fn) };
    const late = new InstitutionKyb(blind, new ApprovalService(db), audit);
    for (const [first, changed] of [
      [{ status: 'approved', risk: 'low' }, { status: 'rejected', reasons: ['Closed'] }],
      [high, { ...high, status: 'approved_with_limits' }],
    ] as const) {
      const { inst } = await readyAmuta();
      const k = key();
      await kyb.decide(inst, first, k, CLEO, NOW);
      const before = [await decisions(inst), await requests(inst)];
      await conflict(late.decide(inst, changed, k, CLEO, NOW));
      expect([await decisions(inst), await requests(inst)]).toEqual(before);
    }
  });

  it('a person\'s key is bound to the name, the roles in any order and the party', async () => {
    const inst = await institution('Yeshivat Example');
    const other = await institution('Yeshivat Example');
    const [party, another] = [await member('T2'), await member('T2')];
    const k = key();
    const asked = { fullName: 'Rav Bound', roles: ['board', 'control'], partyId: party };
    const first = await kyb.addPerson(inst, asked, k, CLEO, NOW);
    expect(await kyb.addPerson(inst, { fullName: ' Rav Bound ', roles: ['control', 'board', 'control'], partyId: party.toUpperCase() }, k, CLEO, NOW)).toEqual(first);
    const unlinked = await kyb.addPerson(inst, { fullName: 'Rav Unlinked', roles: ['board'] }, `${k}-u`, CLEO, NOW);
    expect(await kyb.addPerson(inst, { fullName: 'Rav Unlinked', roles: ['board'] }, `${k}-u`, CLEO, NOW)).toEqual(unlinked);
    for (const changed of [
      { ...asked, fullName: 'Rav Other' },
      { ...asked, roles: ['board'] },
      { ...asked, roles: ['board', 'control', 'signatory'] },
      { ...asked, roles: ['board', 'signatory'] },
      { ...asked, partyId: another },
      { fullName: asked.fullName, roles: asked.roles },
    ]) await conflict(kyb.addPerson(inst, changed, k, CLEO, NOW));
    await conflict(kyb.addPerson(inst, { fullName: 'Rav Unlinked', roles: ['board'], partyId: party }, `${k}-u`, CLEO, NOW));
    await conflict(kyb.addPerson(other, asked, k, CLEO, NOW));
    expect((await kyb.peopleAndChecks(inst)).people).toHaveLength(2);
    expect((await kyb.peopleAndChecks(other)).people).toEqual([]);
  });

  it('adding a person writes one audit entry with the id and roles and no name; a repeat or a refused one writes none', async () => {
    const inst = await institution('Yeshivat Example');
    const k = key();
    const asked = { fullName: 'Rav Audited Example', roles: ['board'] };
    const person = await kyb.addPerson(inst, asked, k, CARL, NOW);
    await kyb.addPerson(inst, asked, k, CARL, NOW);
    await conflict(kyb.addPerson(inst, { ...asked, roles: ['control'] }, k, CARL, NOW));
    const trail = await audit.list(inst, 10);
    expect(trail.map((e) => e.action)).toEqual(['institution.kyb.person_add']);
    expect(trail[0]).toMatchObject({ actorId: CARL.partyId, actorRole: 'compliance', payload: { personId: person.id, roles: ['board'] } });
    expect(JSON.stringify(trail)).not.toContain('Audited');
  });

  it('a person is added with the audit entry or not at all', async () => {
    const inst = await institution('Yeshivat Example');
    const k = key();
    const add = () => kyb.addPerson(inst, { fullName: 'Rav Whole', roles: ['board'] }, k, CLEO, NOW);
    await failingAudit(async () => expect(add()).rejects.toThrow('t2115 injected'));
    expect((await kyb.peopleAndChecks(inst)).people).toEqual([]);
    await add();
    expect((await kyb.peopleAndChecks(inst)).people).toHaveLength(1);
    expect((await audit.list(inst, 10)).map((e) => e.action)).toEqual(['institution.kyb.person_add']);
  });
});

describe('a later, linked entry takes the place of an unlinked one (T-2310, TST-INS-011)', () => {
  const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
  let keys = 0;
  const key = () => `t2310-kyb-${++keys}`;
  const DOV = { fullName: 'Dov Control', roles: ['control', 'signatory'] };
  const add = async (inst: string, input: { fullName: string; roles: string[]; partyId?: string }, seconds: number) => (await kyb.addPerson(inst, input, key(), CLEO, at(seconds))).id;
  const screen = async (inst: string, person: string) => {
    for (const k of ['sanctions', 'pep'] as const) await check(inst, k, 'clear', person);
  };
  const low = { status: 'approved', risk: 'low' };
  const blocked = async (inst: string) => {
    const codes = (await kyb.record(inst)).blocking;
    expect((await refusal(kyb.decide(inst, low, key(), CLEO, at(60)))).extra['blocking']).toEqual(codes);
    return codes;
  };
  /** A record that only the unlinked Dov, screened clear, keeps from an approval. */
  async function unlinked(): Promise<{ inst: string; dov: string }> {
    const { inst } = await readyAmuta();
    const dov = await add(inst, DOV, 1);
    await screen(inst, dov);
    expect(await blocked(inst)).toEqual([`control_person_not_t2:${dov}`]);
    return { inst, dov };
  }

  it('an unlinked control person blocks; the same person linked later does not, once that entry is screened', async () => {
    const { inst, dov } = await unlinked();
    const linked = await add(inst, { fullName: ' Dov Control ', roles: ['signatory', 'control'], partyId: await member('T2') }, 2);
    // The screening read is the later entry's own.
    expect(await blocked(inst)).toEqual([`sanctions_not_screened:${linked}`, `pep_not_screened:${linked}`]);
    await screen(inst, linked);
    const record = await kyb.record(inst);
    expect(record.blocking).toEqual([]);
    expect(record.people.map((p) => p.id)).toEqual(expect.arrayContaining([dov, linked]));
    expect((await kyb.decide(inst, low, key(), CLEO, at(60))).decision).toMatchObject({ status: 'approved' });
  });

  it('an unlinked entry that was never screened asks for no screening once it is replaced', async () => {
    const { inst } = await readyAmuta();
    await add(inst, DOV, 1);
    await screen(inst, await add(inst, { ...DOV, partyId: await member('T2') }, 2));
    expect((await kyb.record(inst)).blocking).toEqual([]);
  });

  it('the later entry is held to the same rule: linked below T2 it blocks, and it is the one named', async () => {
    const { inst } = await unlinked();
    const linked = await add(inst, { ...DOV, partyId: await member('T1') }, 2);
    await screen(inst, linked);
    expect(await blocked(inst)).toEqual([`control_person_not_t2:${linked}`]);
  });

  it('another name, other roles, another institution, an unlinked entry and an earlier linked one replace nothing', async () => {
    const other = (await readyAmuta()).inst;
    const { inst, dov } = await unlinked();
    for (const [where, input] of [
      [inst, { ...DOV, fullName: 'Dov Controll', partyId: await member('T2') }],
      [inst, { ...DOV, fullName: 'dov control', partyId: await member('T2') }],
      [inst, { ...DOV, roles: ['control'], partyId: await member('T2') }],
      [inst, { ...DOV, roles: ['control', 'signatory', 'board'], partyId: await member('T2') }],
      [inst, { ...DOV, roles: ['control', 'board'], partyId: await member('T2') }],
      [other, { ...DOV, partyId: await member('T2') }],
    ] as const) await screen(where, await add(where, { ...input, roles: [...input.roles] }, 2));
    expect(await blocked(inst)).toEqual([`control_person_not_t2:${dov}`]);
    const again = await add(inst, DOV, 3);
    await screen(inst, again);
    expect(await blocked(inst)).toEqual([dov, again].map((id) => `control_person_not_t2:${id}`));

    const { inst: before } = await readyAmuta();
    await screen(before, await add(before, { ...DOV, partyId: await member('T2') }, 1));
    const late = await add(before, DOV, 2);
    await screen(before, late);
    expect(await blocked(before)).toEqual([`control_person_not_t2:${late}`]);
  });

  it('a linked entry is never replaced: a later one with another account leaves the first to be checked', async () => {
    const { inst } = await readyAmuta();
    const first = await add(inst, { ...DOV, partyId: await member('T1') }, 1);
    const second = await add(inst, { ...DOV, partyId: await member('T2') }, 2);
    for (const person of [first, second]) await screen(inst, person);
    expect(await blocked(inst)).toEqual([`control_person_not_t2:${first}`]);
  });

  it('an open hit and a true match on the earlier entry still block, whatever the later one is screened', async () => {
    const { inst, dov } = await unlinked();
    const hit = await check(inst, 'sanctions', 'hit', dov);
    const pep = await check(inst, 'pep', 'hit', dov);
    await screen(inst, await add(inst, { ...DOV, partyId: await member('T2') }, 2));
    expect(await blocked(inst)).toEqual([`sanctions_hit_undisposed:${hit.id}`, `pep_hit_undisposed:${pep.id}`]);
    await kyb.dispose(hit.id, { outcome: 'true_match', note: 'Confirmed' }, CLEO, at(3));
    await kyb.dispose(pep.id, { outcome: 'true_match', note: 'Sits on the council' }, CLEO, at(3));
    const barred = async () => (await refusal(kyb.decide(inst, low, key(), CLEO, at(60)))).extra['blocking'];
    expect(await barred()).toEqual([`sanctions_true_match:${hit.id}`, 'pep_requires_high_risk']);
    expect(await kyb.openSanctionsMatches(inst)).toEqual([hit.id]);
    // The provider's later clear of that entry lifts the sanctions match; the PEP match still asks for high risk.
    await check(inst, 'sanctions', 'clear', dov);
    expect(await barred()).toEqual(['pep_requires_high_risk']);
  });

  it('the second reviewer is held to it too: a hit found on the replaced entry refuses the approval', async () => {
    const { inst, dov } = await unlinked();
    await screen(inst, await add(inst, { ...DOV, partyId: await member('T2') }, 2));
    const { approval } = await kyb.decide(inst, { status: 'approved', risk: 'high' }, key(), CLEO, at(3));
    const hit = await check(inst, 'sanctions', 'hit', dov);
    expect((await refusal(kyb.approveDecision(approval!.id, CARL, at(4)))).extra['blocking']).toEqual([`sanctions_hit_undisposed:${hit.id}`]);
    await kyb.dispose(hit.id, { outcome: 'false_positive', note: 'Another person' }, CLEO, at(5));
    expect((await kyb.approveDecision(approval!.id, CARL, at(6))).decision).toMatchObject({ status: 'approved' });
  });

  it('compliance alone links a person: a member, and staff with any other role, are refused and nothing is written', async () => {
    const inst = await institution('Yeshivat Example');
    const { addAdminKybPerson } = kybHandlers(kyb, {} as KybChecks);
    const body = { ...DOV, partyId: await member('T2') };
    const post = (kind: 'staff' | 'member', roles: string[]) =>
      addAdminKybPerson({ params: { id: inst }, body, headers: { 'idempotency-key': key() }, now: NOW, traceId: 't2310', principal: { kind, partyId: uuidv7(), roles } } as unknown as HttpRequest);
    for (const [kind, roles] of [['staff', ['admin']], ['staff', ['support', 'finance', 'ops', 'admin']], ['member', ['compliance']]] as const) {
      expect(await post(kind, [...roles])).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    }
    expect((await kyb.peopleAndChecks(inst)).people).toEqual([]);
    expect(await audit.list(inst, 10)).toEqual([]);
    expect(await post('staff', ['compliance'])).toMatchObject({ status: 201, body: { partyId: body.partyId } });
  });

  it('one linked entry takes one place: two people who share a name and roles each need their own, with its own check', async () => {
    const { inst, dov } = await unlinked();
    const namesake = await add(inst, DOV, 2);
    await screen(inst, namesake);
    const replaced = async () => (await kyb.record(inst)).people.filter((p) => p.replaced).map((p) => p.id);
    await screen(inst, await add(inst, { ...DOV, partyId: await member('T2') }, 3));
    expect(await blocked(inst)).toEqual([`control_person_not_t2:${namesake}`]);
    expect(await replaced()).toEqual([dov]);
    const second = await add(inst, { ...DOV, partyId: await member('T1') }, 4);
    await screen(inst, second);
    expect(await blocked(inst)).toEqual([`control_person_not_t2:${second}`]);
    expect(await replaced()).toEqual([dov, namesake]);
    // An entry with no place left to take leaves a later unlinked one as it is.
    await add(inst, { ...DOV, partyId: await member('T2') }, 5);
    const later = await add(inst, DOV, 6);
    expect(await replaced()).toEqual([dov, namesake]);
    expect((await kyb.record(inst)).blocking).toContain(`control_person_not_t2:${later}`);
  });

  it('the audit entry of a linked person names the account by its id, and that of an unlinked one names none', async () => {
    const inst = await institution('Yeshivat Example');
    const partyId = await member('T2');
    const linked = await add(inst, { ...DOV, partyId }, 1);
    const plain = await add(inst, DOV, 2);
    const payloads = (await audit.list(inst, 10)).map((e) => e.payload);
    expect(payloads).toEqual(expect.arrayContaining([{ personId: linked, roles: DOV.roles, partyId }, { personId: plain, roles: DOV.roles }]));
    expect(payloads).toHaveLength(2);
  });

  it('only an entry compliance added takes the place of another: one the applicant added replaces nothing', async () => {
    const { inst, dov } = await unlinked();
    const applicant = await member('T2');
    const own = (await kyb.addPerson(inst, { ...DOV, partyId: applicant }, key(), { partyId: applicant, role: 'applicant' }, at(2))).id;
    await screen(inst, own);
    expect(await blocked(inst)).toEqual([`control_person_not_t2:${dov}`]);
    expect((await kyb.record(inst)).people.filter((p) => p.replaced)).toEqual([]);
    // Compliance linking the same person does, whoever added the unlinked entry.
    await screen(inst, await add(inst, { ...DOV, partyId: applicant }, 3));
    const record = await kyb.record(inst);
    expect(record.blocking).toEqual([]);
    expect(record.people.filter((p) => p.replaced).map((p) => p.id)).toEqual([dov]);

    const { inst: another } = await readyAmuta();
    const typed = (await kyb.addPerson(another, DOV, key(), { partyId: applicant, role: 'applicant' }, at(1))).id;
    await add(another, { ...DOV, partyId: await member('T2') }, 2);
    expect((await kyb.peopleAndChecks(another)).people.filter((p) => p.replaced).map((p) => p.id)).toEqual([typed]);
  });

  it('refuses an account that does not exist or is closed, naming the field, and writes nothing; a repeat of an earlier add still answers', async () => {
    const inst = await institution('Yeshivat Example');
    for (const partyId of [uuidv7(), CLEO.partyId, await account('closed')]) {
      expect(await refusal(kyb.addPerson(inst, { ...DOV, partyId }, key(), CLEO, NOW))).toMatchObject({ code: 'VALIDATION_FAILED', extra: { field: 'partyId' } });
    }
    expect((await kyb.peopleAndChecks(inst)).people).toEqual([]);
    expect(await audit.list(inst, 10)).toEqual([]);
    for (const status of ['pending', 'active', 'restricted'] as const) await kyb.addPerson(inst, { ...DOV, partyId: (await account(status)).toUpperCase() }, key(), CLEO, NOW);
    const partyId = await account('active');
    const k = key();
    const first = await kyb.addPerson(inst, { ...DOV, partyId }, k, CLEO, NOW);
    await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [partyId]);
    expect(await kyb.addPerson(inst, { ...DOV, partyId }, k, CLEO, NOW)).toEqual(first);
    expect((await kyb.peopleAndChecks(inst)).people).toHaveLength(4);
  });

  it('a refused account id names its field and adds no one', async () => {
    const inst = await institution('Yeshivat Example');
    for (const partyId of ['not-a-uuid', '', 7, null]) {
      expect(await refusal(kyb.addPerson(inst, { ...DOV, partyId }, key(), CLEO, NOW))).toMatchObject({ code: 'VALIDATION_FAILED', extra: { field: 'partyId' } });
    }
    expect((await kyb.peopleAndChecks(inst)).people).toEqual([]);
  });
});

describe('the identity check the bank made of a control person (T-2311, TST-INS-011)', () => {
  let keys = 0;
  const key = () => `t2311-kyb-${++keys}`;
  const NOTE = 'Bank portal, case file of the institution';
  const low = { status: 'approved', risk: 'low' };
  const high = { status: 'approved', risk: 'high' };
  const bank = (inst: string, personId: string, over: Record<string, unknown> = {}, k = key()) => kyb.recordIdentityCheck(inst, { personId, reference: 'BANK-REF-1', note: NOTE, ...over }, k, CLEO, NOW);
  const rows = async (inst: string) => (await db.query('select 1 from org.kyb_identity_check i join org.kyb_person p on p.id = i.person_id where p.institution_id = $1', [inst])).rows.length;
  const trail = async (inst: string) => (await audit.list(inst, 50)).filter((x) => x.action === 'institution.kyb.identity_check');
  const blocking = async (inst: string) => (await kyb.record(inst)).blocking;
  /** Two control persons with no Zuz account, everything else clear. */
  async function unlinked(): Promise<{ inst: string; a: string; b: string }> {
    const inst = await institution('Bank Checked School');
    for (const k of ['registry', 'identifier', 'exempt_status', 'sanctions', 'pep'] as const) await check(inst, k, 'clear');
    const [a, b] = [await kyb.addPerson(inst, { fullName: 'Avi Example', roles: ['control'] }, key(), CLEO, NOW), await kyb.addPerson(inst, { fullName: 'Bina Example', roles: ['control', 'board'] }, key(), CLEO, new Date(NOW.getTime() + 1))];
    for (const p of [a, b]) for (const k of ['sanctions', 'pep'] as const) await check(inst, k, 'clear', p.id);
    return { inst, a: a.id, b: b.id };
  }

  it('an approval is refused until each of two control persons has a check: the bank\'s, or their own approved T2', async () => {
    const { inst, a, b } = await unlinked();
    expect(await blocking(inst)).toEqual([`control_person_not_t2:${a}`, `control_person_not_t2:${b}`]);
    await bank(inst, a);
    expect((await refusal(kyb.decide(inst, low, key(), CLEO, NOW))).extra['blocking']).toEqual([`control_person_not_t2:${b}`]);
    await bank(inst, b, { reference: undefined });
    expect((await kyb.decide(inst, low, key(), CLEO, NOW)).decision).toMatchObject({ status: 'approved' });

    const mixed = await readyAmuta();
    const third = (await kyb.addPerson(mixed.inst, { fullName: 'Third Example', roles: ['control'] }, key(), CLEO, NOW)).id;
    for (const k of ['sanctions', 'pep'] as const) await check(mixed.inst, k, 'clear', third);
    await bank(mixed.inst, third);
    expect(await blocking(mixed.inst)).toEqual([]);
  });

  it('the record and its audit entry hold the note and the reference, when there is one, and nothing else about the person', async () => {
    const { inst, a, b } = await unlinked();
    const done = await bank(inst, a, { note: `  ${NOTE} ` });
    expect(done).toEqual({ id: done.id, personId: a, reference: 'BANK-REF-1', note: NOTE, recordedBy: CLEO.partyId, recordedAt: NOW.toISOString(), counts: true });
    const bare = await bank(inst, b, { reference: '  ' });
    expect(bare).not.toHaveProperty('reference');
    expect((await kyb.record(inst)).people.map((p) => p.identityCheck)).toEqual([done, bare]);
    expect((await trail(inst)).map((x) => [x.actorId, x.reason, x.payload])).toEqual(expect.arrayContaining([
      [CLEO.partyId, NOTE, { personId: a, checkId: done.id, reference: 'BANK-REF-1' }],
      [CLEO.partyId, NOTE, { personId: b, checkId: bare.id }],
    ]));
    const columns = await db.query<{ c: string }>(`select column_name as c from information_schema.columns where table_schema = 'org' and table_name = 'kyb_identity_check' order by 1`);
    expect(columns.rows.map((r) => r.c)).toEqual(['after_decision', 'id', 'idempotency_key', 'note', 'person_id', 'recorded_at', 'recorded_by', 'reference', 'seq']);
  });

  it.each([
    ['approved', low],
    ['approved with limits', { status: 'approved_with_limits', risk: 'low' }],
    ['rejected', { status: 'rejected', reasons: ['Closed'] }],
    ['needs more information', { status: 'needs_more_info', reasons: ['Protocol missing'] }],
  ] as const)('counts until a person decides (%s); the next approval needs a new one, and the used one still reads', async (_name, input) => {
    const { inst, a, b } = await unlinked();
    for (const p of [a, b]) await bank(inst, p);
    const k = key();
    await kyb.decide(inst, input, k, CLEO, NOW);
    expect((await kyb.record(inst)).people.map((p) => p.identityCheck)).toMatchObject([{ note: NOTE, counts: false }, { note: NOTE, counts: false }]);
    expect((await refusal(kyb.decide(inst, low, key(), CLEO, NOW))).extra['blocking']).toEqual([`control_person_not_t2:${a}`, `control_person_not_t2:${b}`]);
    // The key that decided still answers its decision.
    expect((await kyb.decide(inst, input, k, CLEO, NOW)).decision).toMatchObject({ status: input.status });
    for (const p of [a, b]) await bank(inst, p);
    expect((await kyb.decide(inst, low, key(), CLEO, NOW)).decision).toMatchObject({ status: 'approved' });
  });

  it('a repeat that did not see the first approval answers it, though that approval used the check', async () => {
    const { inst, a, b } = await unlinked();
    for (const p of [a, b]) await bank(inst, p);
    const k = key();
    await kyb.decide(inst, low, k, CLEO, NOW);
    const blind: Database = { query: (t, p) => (t.includes('where idempotency_key = $1') ? Promise.resolve({ rows: [], rowCount: 0 }) : db.query(t, p)), transaction: (fn) => db.transaction(fn) };
    expect((await new InstitutionKyb(blind, new ApprovalService(blind), audit).decide(inst, low, k, CLEO, NOW)).decision).toMatchObject({ status: 'approved' });
  });

  it('a high-risk approval uses it at the second review, not at the proposal; the lapse of an approval does not use it', async () => {
    const { inst, a, b } = await unlinked();
    for (const p of [a, b]) await bank(inst, p);
    const proposed = (await kyb.decide(inst, high, key(), CLEO, NOW)).approval!;
    expect(await blocking(inst)).toEqual([]);
    expect((await kyb.approveDecision(proposed.id, CARL, NOW)).decision).toMatchObject({ status: 'approved' });
    expect(await blocking(inst)).toHaveLength(2);
    for (const p of [a, b]) await bank(inst, p);
    expect(await kyb.refreshOverdue(new Date('2027-12-01T09:00:00Z'))).toContain(inst);
    expect(await blocking(inst)).toEqual([]);
  });

  it('is for a control person of this institution whose entry holds its place, with a note, and a refusal writes nothing', async () => {
    const { inst, a } = await unlinked();
    const other = await unlinked();
    const board = (await kyb.addPerson(inst, { fullName: 'Board Only', roles: ['board', 'signatory'] }, key(), CLEO, NOW)).id;
    await kyb.addPerson(inst, { fullName: 'Avi Example', roles: ['control'], partyId: await member('T1') }, key(), CLEO, new Date(NOW.getTime() + 1000));
    for (const personId of [other.a, uuidv7(), 'nope', undefined]) await expect(bank(inst, personId as string)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    for (const personId of [board, a]) await expect(bank(inst, personId)).rejects.toMatchObject({ code: 'VALIDATION_FAILED', extra: { field: 'personId' } });
    for (const note of [undefined, '  ', 7, 'x'.repeat(501)]) await expect(bank(other.inst, other.a, { note })).rejects.toMatchObject({ code: 'VALIDATION_FAILED', extra: { field: 'note' } });
    for (const reference of [7, 'x'.repeat(201)]) await expect(bank(other.inst, other.a, { reference })).rejects.toMatchObject({ code: 'VALIDATION_FAILED', extra: { field: 'reference' } });
    for (const i of [inst, other.inst]) expect([await rows(i), (await trail(i)).length]).toEqual([0, 0]);
  });

  it('a check on an entry that a linked one replaced later does not count for the linked one', async () => {
    const { inst, a, b } = await unlinked();
    for (const p of [a, b]) await bank(inst, p);
    const later = (await kyb.addPerson(inst, { fullName: 'Avi Example', roles: ['control'], partyId: await member('T1') }, key(), CLEO, new Date(NOW.getTime() + 1000))).id;
    expect(await blocking(inst)).toContain(`control_person_not_t2:${later}`);
  });

  it('a key answers its check once, also after a decision used it, and another request under it is refused', async () => {
    const { inst, a, b } = await unlinked();
    const k = key();
    const first = await bank(inst, a, {}, k);
    expect(await bank(inst, a, {}, k)).toEqual(first);
    for (const [person, over] of [[b, {}], [a, { note: 'Elsewhere' }], [a, { reference: undefined }]] as const) await expect(bank(inst, person, over, k)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await kyb.decide(inst, { status: 'rejected', reasons: ['Closed'] }, key(), CLEO, NOW);
    expect(await bank(inst, a, {}, k)).toEqual({ ...first, counts: false });
    expect([await rows(inst), (await trail(inst)).length]).toEqual([1, 1]);
  });

  it('is written with its audit entry or not at all, and the app role cannot change or delete it', async () => {
    const { inst, a } = await unlinked();
    await db.query(`create or replace function public.t2311_fail() returns trigger language plpgsql as $$ begin raise exception 't2311 injected'; end $$`);
    await db.query('create trigger t2311_fail before insert on audit.entry for each row execute function public.t2311_fail()');
    try {
      await expect(bank(inst, a)).rejects.toThrow('t2311 injected');
    } finally {
      await db.query('drop trigger t2311_fail on audit.entry');
    }
    expect(await rows(inst)).toBe(0);
    const grants = await db.query<{ p: string }>(`select privilege_type as p from information_schema.role_table_grants where table_schema = 'org' and table_name = 'kyb_identity_check' and grantee = 'club_app' order by 1`);
    expect(grants.rows.map((r) => r.p)).toEqual(['INSERT', 'SELECT']);
  });
});
