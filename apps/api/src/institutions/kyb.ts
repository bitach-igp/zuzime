// Institution KYB (T-0619, REQ-INS-011, ADR-017): the record compliance decides on. The record holds:
// - the people: board members, control persons and signatories;
// - every check with its evidence reference;
// - the disposition of each screening hit;
// - the decisions.
// All of it is insert-only; the current state is the latest row. An institution with no decision is
// `needs_more_info`. A decision, the approval that completes it and its audit entry are one transaction (T-1990).
//
// An approval (`approved` or `approved_with_limits`) is refused, with every blocking reason listed, unless:
// - the registry and identifier checks are clear;
// - exempt status is clear or excepted;
// - the institution and each person are screened, with every hit disposed of and none a true sanctions match;
//   a hit counts however many checks follow it (T-1888, `countingHits`);
// - there is a control person, and each one has passed T2 KYC, or the bank's identity check of them is recorded for this approval (T-2311).
// A later, linked entry that compliance adds for the same person stands in for one unlinked entry, whose own hits still count (T-2310, `replacedIds`).
// A true PEP match is not a bar, but it makes the institution high risk. A high-risk approval waits for a second, different compliance reviewer (approval kind `kyb_decision`).
// A person's decision made after a proposal ends it (T-2115), and an idempotency key is bound to the whole request.
// Nothing here stores a document or an image, only a reference to where the evidence is kept.
//
// Keeping it current (T-0624): an approval is reviewed again every 12, 24 or 36 months by risk, and one past
// that date drops to approved with limits; an open sanctions match suspends payouts and credit (the gate).
import { DomainError, isUuidShape, uuidv7 } from '@zuz/domain';
import { ownApprovalNote } from '../approvals/own-approval.ts';
import type { ApprovalRequest, ApprovalService, Approver } from '../approvals/service.ts';
import type { AuditService } from '../audit/service.ts';
import type { Database, SqlClient } from '../db.ts';
import { SYSTEM_OWNER } from '../ledger/accounts.ts';
import { iso } from '../dates.ts';

export const KYB_STATUSES = ['needs_more_info', 'approved_with_limits', 'approved', 'rejected'] as const;
export type KybStatus = (typeof KYB_STATUSES)[number];
export const RISKS = ['low', 'medium', 'high'] as const;
export type Risk = (typeof RISKS)[number];
export const PERSON_ROLES = ['board', 'control', 'signatory'] as const;
export type PersonRole = (typeof PERSON_ROLES)[number];
export type CheckKind = 'registry' | 'identifier' | 'exempt_status' | 'sanctions' | 'pep';
export type CheckResult = 'clear' | 'hit' | 'missing' | 'excepted';

export interface KybPerson {
  id: string;
  fullName: string;
  roles: PersonRole[];
  partyId?: string;
  /** The highest KYC tier the linked member party has passed (T-0926); absent before one is linked or approved. */
  kycTier?: 'T1' | 'T2';
  /** A later, linked entry took this one's place (T-2310); absent otherwise. */
  replaced?: true;
  /** The latest identity check the bank made of this person, as compliance recorded it (T-2311). */
  identityCheck?: KybIdentityCheck;
}

/** The bank's identity check of a control person: that it passed, and where the evidence is; never a document or its number. */
export interface KybIdentityCheck {
  id: string;
  personId: string;
  /** The bank's own reference, when it gives one. */
  reference?: string;
  note: string;
  recordedBy: string;
  recordedAt: string;
  /** False once a person decided after it: each approval needs its own. */
  counts: boolean;
}

export interface KybCheck {
  id: string;
  kind: CheckKind;
  /** Absent for a check on the institution itself. */
  personId?: string;
  result: CheckResult;
  provider: string;
  evidenceRef?: string;
  detail: Record<string, unknown>;
  checkedAt: string;
  disposition?: { outcome: 'false_positive' | 'true_match'; note: string; decidedBy: string; decidedAt: string };
}

export interface KybDecision {
  status: KybStatus;
  risk?: Risk;
  reasons: string[];
  decidedBy?: string;
  decidedAt?: string;
}

export interface KybRecord {
  institutionId: string;
  decision: KybDecision;
  people: KybPerson[];
  /** The latest check of each kind for the institution and for each person, then any older hit that still counts. */
  checks: KybCheck[];
  /** What an approval would be refused for today, as reason codes; empty when it could be approved. */
  blocking: string[];
  pendingApproval?: ApprovalRequest;
}

interface PendingDecision {
  institutionId: string;
  status: 'approved' | 'approved_with_limits';
  risk: Risk;
  reasons: string[];
  idempotencyKey: string;
  /** The `seq` of the institution's last decision when this was proposed: a person's decision after it ends the proposal. */
  afterDecision?: string;
}

/** What a decision's key is bound to. */
interface Asked {
  institutionId: string;
  status: KybStatus;
  risk?: Risk | undefined;
  reasons: string[];
}

/** REQ-INS-014: months between reviews, by risk. The refresh sweep takes another table when configured. */
export const REFRESH_MONTHS: Readonly<Record<Risk, number>> = { high: 12, medium: 24, low: 36 };
/** Who decides what no person decided: the refresh sweep's lapse of an overdue approval. */
export const KYB_SWEEP_ACTOR: Approver = { partyId: SYSTEM_OWNER, role: 'system' };

const SCREENING: readonly CheckKind[] = ['sanctions', 'pep'];

/**
 * The institution's credit lock, held to the end of the transaction: a KYB decision, a run's start and a change of the credit limit
 * (credit.ts) take turns. It lives here because credit.ts builds on this file. One lock whatever the letter case of the id.
 */
export const lockCredit = (tx: SqlClient, institutionId: string) => tx.query(`select pg_advisory_xact_lock(hashtextextended('institution-credit:' || $1, 0))`, [institutionId.toLowerCase()]);

export class InstitutionKyb {
  private readonly db: Database;
  private readonly approvals: ApprovalService;
  private readonly audit: AuditService;
  constructor(db: Database, approvals: ApprovalService, audit: AuditService) {
    this.db = db;
    this.approvals = approvals;
    this.audit = audit;
  }

  /** The current decision; `needs_more_info` before any. What the gate (T-0621) reads. */
  async current(institutionId: string, client: SqlClient = this.db): Promise<KybDecision> {
    const r = await client.query<DecisionRow>(
      'select status, risk, reasons, decided_by, decided_at from org.kyb_decision where institution_id = $1 order by seq desc limit 1',
      [institutionId],
    );
    const d = r.rows[0];
    return d ? toDecision(d) : { status: 'needs_more_info', reasons: [] };
  }

  /**
   * The open sanctions matches: every sanctions hit that still counts (`countingHits`). While there is one, the
   * gate suspends payouts and credit (T-0624, REQ-INS-013).
   */
  async openSanctionsMatches(institutionId: string, client: SqlClient = this.db): Promise<string[]> {
    const hits = await this.countingHits(institutionId, client);
    return hits.filter((c) => c.kind === 'sanctions').map((c) => c.id).sort();
  }

  /**
   * REQ-INS-014: every approval past its review date drops to approved with limits, reason `refresh_overdue`,
   * until compliance reviews it and decides again. One whose status is already limited is left as it is, and
   * the day scopes the key, so a second run writes nothing. Answers the institutions it lapsed.
   */
  async refreshOverdue(now: Date, months: Readonly<Record<Risk, number>> = REFRESH_MONTHS): Promise<string[]> {
    const lapsed: string[] = [];
    for (const { institution_id: id } of await this.overdue(now, months)) {
      const done = await this.db.transaction(async (tx) => {
        await lockCredit(tx, id);
        // Compliance may have decided again since the list was read.
        const [d] = await this.overdue(now, months, tx, id);
        return !!d && !!(await this.write(tx, id, { status: 'approved_with_limits', risk: d.risk, reasons: ['refresh_overdue'] }, `kyb-refresh:${id}:${now.toISOString().slice(0, 10)}`, KYB_SWEEP_ACTOR, now));
      });
      if (done) lapsed.push(id);
    }
    return lapsed;
  }

  private async overdue(now: Date, months: Readonly<Record<Risk, number>>, client: SqlClient = this.db, institutionId?: string): Promise<{ institution_id: string; risk: Risk }[]> {
    const r = await client.query<{ institution_id: string; risk: Risk }>(
      `select institution_id, risk from (select distinct on (institution_id) institution_id, status, risk, decided_at from org.kyb_decision where $5::uuid is null or institution_id = $5::uuid order by institution_id, seq desc) d
        where status = 'approved' and decided_at + make_interval(months => case risk when 'high' then $1::int when 'medium' then $2::int else $3::int end) <= $4
        order by institution_id`,
      [months.high, months.medium, months.low, now, institutionId ?? null],
    );
    return r.rows;
  }

  async record(institutionId: string): Promise<KybRecord> {
    await this.requireInstitution(institutionId);
    const [decision, people, latest, hits] = await Promise.all([this.current(institutionId), this.people(institutionId), this.latestChecks(institutionId), this.countingHits(institutionId)]);
    // A proposal that a person's later decision ended is not pending any more.
    const open = await this.db.query<{ id: string }>(
      `select r.id from ops.approval_request r where r.kind = 'kyb_decision' and r.status = 'awaiting_second_approval' and r.payload->>'institutionId' = $1
          and not exists (select 1 from org.kyb_decision d where d.institution_id = $2::uuid and d.seq > coalesce((r.payload->>'afterDecision')::bigint, 0) and d.decided_by <> $3::uuid)
        order by r.created_at desc limit 1`,
      [institutionId, institutionId, KYB_SWEEP_ACTOR.partyId],
    );
    const pendingApproval = open.rows[0] ? await this.approvals.get(open.rows[0].id) : undefined;
    const checks = [...latest, ...hits.filter((h) => !latest.some((c) => c.id === h.id))];
    return { institutionId, decision, people, checks, blocking: await this.blocking(this.db, people, latest, hits), ...(pendingApproval ? { pendingApproval } : {}) };
  }

  /** The people and their latest checks, nothing else: what the rescreen sweep reads (`record` without the decision, blocking and approval). */
  async peopleAndChecks(institutionId: string): Promise<{ people: KybPerson[]; checks: KybCheck[] }> {
    await this.requireInstitution(institutionId);
    const [people, checks] = await Promise.all([this.people(institutionId), this.latestChecks(institutionId)]);
    return { people, checks };
  }

  /**
   * A board member, control person or signatory, with its audit entry in one transaction. The key is bound to the name, the
   * roles (in any order) and the party: a retry answers the same person, another person under the key is refused. A party named
   * by compliance is an account that exists and is not closed when the person is added.
   */
  async addPerson(institutionId: string, input: { fullName: unknown; roles: unknown; partyId?: unknown }, key: string, actor: Approver, now: Date): Promise<KybPerson> {
    await this.requireInstitution(institutionId);
    const fullName = typeof input.fullName === 'string' ? input.fullName.trim() : '';
    if (!fullName || fullName.length > 200) throw new DomainError('VALIDATION_FAILED', 'fullName must be 1 to 200 characters');
    const roles = Array.isArray(input.roles) ? [...new Set(input.roles)] : [];
    if (!roles.length || !roles.every((r): r is PersonRole => (PERSON_ROLES as readonly unknown[]).includes(r))) throw new DomainError('VALIDATION_FAILED', 'roles must be one or more of board, control, signatory');
    if (input.partyId !== undefined && (typeof input.partyId !== 'string' || !isUuidShape(input.partyId))) throw new DomainError('VALIDATION_FAILED', 'partyId must be a uuid', { field: 'partyId' });
    const partyId = (input.partyId as string | undefined)?.toLowerCase();
    await this.db.transaction(async (tx) => {
      // An applicant links only their own signed-in account. A key already used answers its person below, whatever became of the account since.
      if (partyId && actor.role !== 'applicant' && !(await tx.query('select 1 from org.kyb_person where idempotency_key = $1', [key])).rowCount) {
        const open = await tx.query(`select 1 from identity.user_account where party_id = $1 and status <> 'closed'`, [partyId]);
        if (!open.rowCount) throw new DomainError('VALIDATION_FAILED', 'partyId is not an open account', { field: 'partyId' });
      }
      const id = uuidv7(now);
      const done = await tx.query('insert into org.kyb_person (id, institution_id, idempotency_key, full_name, roles, party_id, created_by, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (idempotency_key) do nothing', [id, institutionId, key, fullName, roles, partyId ?? null, actor.partyId, now]);
      // The entry names the person and their account by id only.
      if (done.rowCount) await this.audit.record({ actorId: actor.partyId, actorRole: actor.role, action: 'institution.kyb.person_add', subject: institutionId, reason: 'Person added to the KYB record', payload: { personId: id, roles, ...(partyId ? { partyId } : {}) } }, now, onTx(tx));
    });
    const r = await this.db.query<PersonRow>('select id, institution_id, full_name, roles, party_id from org.kyb_person where idempotency_key = $1', [key]);
    const row = r.rows[0]!;
    const same = row.institution_id === institutionId.toLowerCase() && row.full_name === fullName && row.roles.length === roles.length && roles.every((x) => row.roles.includes(x)) && (row.party_id ?? undefined) === partyId;
    if (!same) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key added a different person');
    return toPerson(row);
  }

  /**
   * Compliance records that the bank's identity check of a control person passed (T-2311), with its audit entry in one transaction.
   * It counts for the next decision a person makes about the institution and for no other, so it is written under the credit lock a
   * decision takes. The key is bound to the person, the reference and the note.
   */
  async recordIdentityCheck(institutionId: string, input: { personId: unknown; reference?: unknown; note: unknown }, key: string, actor: Approver, now: Date): Promise<KybIdentityCheck> {
    await this.requireInstitution(institutionId);
    const note = typeof input.note === 'string' ? input.note.trim() : '';
    if (!note || note.length > 500) throw new DomainError('VALIDATION_FAILED', 'note must say where the evidence is, in 1 to 500 characters', { field: 'note' });
    if (input.reference !== undefined && (typeof input.reference !== 'string' || input.reference.trim().length > 200)) throw new DomainError('VALIDATION_FAILED', 'reference must be at most 200 characters', { field: 'reference' });
    const reference = input.reference?.trim() || undefined;
    const personId = typeof input.personId === 'string' ? input.personId.toLowerCase() : '';
    return this.db.transaction(async (tx) => {
      await lockCredit(tx, institutionId);
      const person = (await this.people(institutionId, tx)).find((p) => p.id === personId);
      if (!person) throw new DomainError('NOT_FOUND', 'No such person in this institution\'s record');
      const read = async () => (await tx.query<IdentityCheckRow>(`select i.*, ${COUNTS} as counts from org.kyb_identity_check i join org.kyb_person p on p.id = i.person_id where i.idempotency_key = $1`, [key])).rows[0];
      const made = await read();
      if (made) {
        if (made.person_id !== personId || made.note !== note || (made.reference ?? undefined) !== reference) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key recorded a different identity check');
        return toIdentityCheck(made);
      }
      if (!person.roles.includes('control') || person.replaced) throw new DomainError('VALIDATION_FAILED', 'An identity check is recorded for a control person whose entry was not replaced', { field: 'personId' });
      const id = uuidv7(now);
      const done = await tx.query(
        `insert into org.kyb_identity_check (id, person_id, idempotency_key, reference, note, after_decision, recorded_by, recorded_at)
         values ($1, $2, $3, $4, $5, (select max(seq) from org.kyb_decision where institution_id = $6), $7, $8) on conflict (idempotency_key) do nothing`,
        [id, personId, key, reference ?? null, note, institutionId, actor.partyId, now],
      );
      // Only another institution's request, which holds another lock, can have taken the key meanwhile.
      if (!done.rowCount) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key recorded a different identity check');
      await this.audit.record({ actorId: actor.partyId, actorRole: actor.role, action: 'institution.kyb.identity_check', subject: institutionId, reason: note, payload: { personId, checkId: id, ...(reference ? { reference } : {}) } }, now, onTx(tx));
      return toIdentityCheck((await read())!);
    });
  }

  /**
   * Every name the record holds for the institution, and `typed`: its name, the legal name of its application, and each
   * legal name an earlier run used. Each once, compared without case and outer spaces. The order is kept from run to run.
   */
  async institutionNames(institutionId: string, typed?: string, client: SqlClient = this.db): Promise<string[]> {
    const r = await client.query<{ name: string }>(
      `select name from (
         select name, 1 as source, 0::bigint as seq from org.institution where id = $1
         union all select legal_name, 2, 0 from org.institution_application where institution_id = $1
         union all select detail->>'legalName', 3, seq from org.kyb_check where institution_id = $1 and kind = 'identifier' and detail->>'legalName' is not null
       ) n order by source, seq`,
      [institutionId],
    );
    const names = new Map<string, string>();
    for (const name of [...r.rows.map((x) => x.name), ...(typed ? [typed] : [])].map((n) => n.trim())) {
      if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
    return [...names.values()];
  }

  /** One check result, from the provider (T-0622) or compliance (an exception carries `detail.reason`); `client` is the caller's transaction, when it writes several. */
  async recordCheck(institutionId: string, input: { kind: CheckKind; personId?: string; result: CheckResult; provider: string; evidenceRef?: string; detail?: Record<string, unknown> }, by: string | undefined, now: Date, client: SqlClient = this.db): Promise<KybCheck> {
    await this.requireInstitution(institutionId, client);
    if (input.result === 'excepted' && !(typeof input.detail?.['reason'] === 'string' && input.detail['reason'].trim())) throw new DomainError('VALIDATION_FAILED', 'An exception needs a reason');
    if (input.personId) {
      const p = await client.query('select 1 from org.kyb_person where id = $1 and institution_id = $2', [input.personId, institutionId]);
      if (!p.rowCount) throw new DomainError('NOT_FOUND', 'No such person in this institution\'s record');
    }
    const id = uuidv7(now);
    await client.query(
      'insert into org.kyb_check (id, institution_id, person_id, kind, result, provider, evidence_ref, detail, recorded_by, checked_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
      [id, institutionId, input.personId ?? null, input.kind, input.result, input.provider, input.evidenceRef ?? null, JSON.stringify(input.detail ?? {}), by ?? null, now],
    );
    return { id, kind: input.kind, ...(input.personId ? { personId: input.personId } : {}), result: input.result, provider: input.provider, ...(input.evidenceRef ? { evidenceRef: input.evidenceRef } : {}), detail: input.detail ?? {}, checkedAt: now.toISOString() };
  }

  /** A screening hit is a false positive or a true match, with a note; a hit is disposed of once. */
  async dispose(checkId: string, input: { outcome: unknown; note: unknown }, actor: Approver, now: Date): Promise<KybCheck> {
    if (input.outcome !== 'false_positive' && input.outcome !== 'true_match') throw new DomainError('VALIDATION_FAILED', 'outcome must be false_positive or true_match');
    const note = typeof input.note === 'string' ? input.note.trim().slice(0, 1000) : '';
    if (!note) throw new DomainError('VALIDATION_FAILED', 'A note is required');
    const r = isUuidShape(checkId) ? await this.db.query<{ institution_id: string; kind: CheckKind; result: CheckResult }>('select institution_id, kind, result from org.kyb_check where id = $1', [checkId]) : { rows: [] };
    const c = r.rows[0];
    if (!c) throw new DomainError('NOT_FOUND', 'Check not found');
    if (c.result !== 'hit' || !SCREENING.includes(c.kind)) throw new DomainError('VALIDATION_FAILED', 'Only a screening hit is disposed of');
    return this.db.transaction(async (tx) => {
      const done = await tx.query('insert into org.kyb_disposition (id, check_id, outcome, note, decided_by, decided_at) values ($1, $2, $3, $4, $5, $6) on conflict (check_id) do nothing', [uuidv7(now), checkId, input.outcome, note, actor.partyId, now]);
      if (!done.rowCount) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This hit is already disposed of');
      await this.audit.record({ actorId: actor.partyId, actorRole: actor.role, action: 'institution.kyb.dispose', subject: c.institution_id, reason: note, payload: { checkId, kind: c.kind, outcome: input.outcome } }, now, onTx(tx));
      return (await this.latestChecks(c.institution_id, tx, checkId))[0]!;
    });
  }

  /**
   * Compliance decides. `needs_more_info` and `rejected` apply at once. An approval is refused while anything
   * blocks it; a high-risk one waits for a second reviewer. The key is bound to the institution, status, risk and reasons: the same
   * request answers what the key made (its decision, else its proposal), and another request under it is refused. A decision and its
   * audit entry are one transaction, and so are a proposal's request, first approval and audit entry. Lock order: a decision takes the
   * institution's credit lock, then the audit chain; a proposal takes its request's row, then the audit chain.
   */
  async decide(institutionId: string, input: { status: unknown; risk?: unknown; reasons?: unknown }, key: string, actor: Approver, now: Date): Promise<{ decision?: KybDecision; approval?: ApprovalRequest }> {
    await this.requireInstitution(institutionId);
    if (!(KYB_STATUSES as readonly unknown[]).includes(input.status)) throw new DomainError('VALIDATION_FAILED', 'status must be needs_more_info, approved_with_limits, approved or rejected');
    const status = input.status as KybStatus;
    if (input.risk !== undefined && !(RISKS as readonly unknown[]).includes(input.risk)) throw new DomainError('VALIDATION_FAILED', 'risk must be low, medium or high');
    const risk = input.risk as Risk | undefined;
    const reasons = Array.isArray(input.reasons) ? input.reasons.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim().slice(0, 500)) : [];
    const asked: Asked = { institutionId, status, risk, reasons };
    const made = await this.made(this.db, asked, key);
    if (made) return made;

    if (status === 'needs_more_info' || status === 'rejected') {
      if (!reasons.length) throw new DomainError('VALIDATION_FAILED', 'Say why: reasons are required');
      return this.db.transaction(async (tx) => {
        await lockCredit(tx, institutionId);
        return this.decided(tx, asked, key, actor, now);
      });
    }
    if (!risk) throw new DomainError('VALIDATION_FAILED', 'An approval names its risk rating');
    return this.db.transaction(async (tx) => {
      if (risk !== 'high') {
        await lockCredit(tx, institutionId);
        // The same request may have decided while this one waited, and used the identity checks: its answer stands.
        const meanwhile = await this.made(tx, asked, key);
        if (meanwhile) return meanwhile;
      }
      // Read first: a decision this proposal does not see counts as made after it.
      const last = await tx.query<{ seq: string }>('select coalesce(max(seq), 0)::text as seq from org.kyb_decision where institution_id = $1', [institutionId]);
      const { blocking, hits } = await this.standing(tx, institutionId);
      // A politically exposed person is not a bar, but the institution is then high risk: two reviewers.
      if (risk !== 'high' && hits.some((c) => c.kind === 'pep' && c.disposition?.outcome === 'true_match')) blocking.push('pep_requires_high_risk');
      if (blocking.length) throw new DomainError('VALIDATION_FAILED', 'The KYB record does not support an approval yet', { blocking });
      if (risk !== 'high') return this.decided(tx, asked, key, actor, now);

      const payload: PendingDecision = { institutionId, status, risk, reasons, idempotencyKey: key, afterDecision: last.rows[0]!.seq };
      let approval = await this.approvals.request({ kind: 'kyb_decision', subject: `kyb:${institutionId}:${key}`, scope: 'platform', requestedBy: actor, payload: { ...payload } }, now, { tx });
      // A request made under this key at the same moment is the one that stands.
      refuseAnother(approval.payload as unknown as PendingDecision, asked);
      if (approval.approvals === 0) {
        approval = await this.approvals.decide(approval.id, actor, 'approve', now, { expectedKind: 'kyb_decision', reason: 'proposed', tx });
        await this.audit.record({ actorId: actor.partyId, actorRole: actor.role, action: 'institution.kyb.propose', subject: institutionId, reason: reasons.join('; ') || `${status} at high risk`, payload: { status, risk, approvalId: approval.id } }, now, onTx(tx));
      }
      return { approval };
    });
  }

  /**
   * The second reviewer of a high-risk approval. A proposal that a person's later decision ended is refused, and the record is
   * checked again, as it may have changed since; both are read under the institution's credit lock. The decision on the request,
   * the KYB decision and its audit entry are one transaction. Lock order: the request's row, the institution's credit lock, the
   * audit chain.
   */
  async approveDecision(approvalId: string, actor: Approver, now: Date): Promise<{ approval: ApprovalRequest; decision?: KybDecision }> {
    const pre = isUuidShape(approvalId) ? await this.approvals.get(approvalId) : undefined;
    if (!pre || pre.kind !== 'kyb_decision') throw new DomainError('NOT_FOUND', 'KYB approval not found');
    await this.refuseExpired(pre, now);
    const p = pre.payload as unknown as PendingDecision;
    return this.db.transaction(async (tx) => {
      const check = async (): Promise<void> => {
        await lockCredit(tx, p.institutionId);
        const since = await tx.query('select 1 from org.kyb_decision where institution_id = $1 and seq > $2 and decided_by <> $3 limit 1', [p.institutionId, p.afterDecision ?? '0', KYB_SWEEP_ACTOR.partyId]);
        if (since.rowCount) throw new DomainError('IDEMPOTENCY_CONFLICT', 'A decision was made after this proposal; propose it again');
        const { blocking } = await this.standing(tx, p.institutionId);
        if (blocking.length) throw new DomainError('VALIDATION_FAILED', 'The KYB record no longer supports this approval', { blocking });
      };
      const approval = await this.approvals.decide(approvalId, actor, 'approve', now, { expectedKind: 'kyb_decision', tx, check });
      if (approval.status !== 'approved') return { approval };
      const decision = await this.write(tx, p.institutionId, { status: p.status, risk: p.risk, reasons: p.reasons }, p.idempotencyKey, actor, now, { approvalId, proposedBy: pre.requestedBy });
      if (!decision) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The key of this proposal already made another decision; propose it again');
      return { approval, decision };
    });
  }

  /** A request past its time is marked expired on the service's own connection, so the mark stays when the refusal is answered. */
  private async refuseExpired(req: ApprovalRequest, now: Date): Promise<void> {
    if ((req.status === 'pending' || req.status === 'awaiting_second_approval') && Date.parse(req.expiresAt) <= now.getTime()) {
      await this.approvals.expire(req.id, now);
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'Request expired');
    }
  }

  /** What bars an approval as the record stands on `client`, and the hits that count. The hits are read last, so one recorded meanwhile counts. */
  private async standing(client: SqlClient, institutionId: string): Promise<{ blocking: string[]; hits: KybCheck[] }> {
    const people = await this.people(institutionId, client);
    const checks = await this.latestChecks(institutionId, client);
    const hits = await this.countingHits(institutionId, client);
    return { blocking: await this.blocking(client, people, checks, hits), hits };
  }

  /** Every reason an approval would be refused today, as stable codes the console puts in words (T-0926). */
  private async blocking(client: SqlClient, people: KybPerson[], checks: KybCheck[], hits: KybCheck[]): Promise<string[]> {
    const out: string[] = [];
    const own = (kind: CheckKind) => checks.find((c) => c.kind === kind && !c.personId);
    for (const kind of ['registry', 'identifier'] as const) if (own(kind)?.result !== 'clear') out.push(`${kind}_not_clear`);
    const exempt = own('exempt_status')?.result;
    if (exempt !== 'clear' && exempt !== 'excepted') out.push('exempt_status_not_shown');
    const replaced = new Set(people.filter((p) => p.replaced).map((p) => p.id));
    const subjects = [undefined, ...people.map((p) => p.id)];
    for (const subject of subjects) {
      for (const kind of SCREENING) {
        const c = checks.find((x) => x.kind === kind && x.personId === subject);
        const who = subject ?? 'institution';
        // Screening is never excepted: compliance may except exempt status, not a sanctions or PEP check.
        // A replaced entry's screening is read off the entry that took its place; its own hits count below.
        if (!(subject && replaced.has(subject)) && (!c || c.result === 'missing' || c.result === 'excepted')) out.push(`${kind}_not_screened:${who}`);
        for (const h of hits.filter((x) => x.kind === kind && x.personId === subject)) {
          if (!h.disposition) out.push(`${kind}_hit_undisposed:${h.id}`);
          else if (kind === 'sanctions') out.push(`sanctions_true_match:${h.id}`);
        }
      }
    }
    const control = people.filter((p) => p.roles.includes('control') && !replaced.has(p.id));
    if (!control.length) out.push('no_control_person');
    for (const p of control) if (!p.identityCheck?.counts && (!p.partyId || !(await this.hasT2(client, p.partyId)))) out.push(`control_person_not_t2:${p.id}`);
    return out;
  }

  /** The same reading as KycService: an approved T2 session at any time. */
  private async hasT2(client: SqlClient, partyId: string): Promise<boolean> {
    const r = await client.query(`select 1 from identity.kyc_session where party_id = $1 and tier = 'T2' and status = 'approved' limit 1`, [partyId]);
    return r.rowCount > 0;
  }

  /** One person's decision, or what the key made meanwhile for the same request. */
  private async decided(tx: SqlClient, asked: Asked, key: string, actor: Approver, now: Date): Promise<{ decision?: KybDecision; approval?: ApprovalRequest }> {
    const { institutionId, status, risk, reasons } = asked;
    const decision = await this.write(tx, institutionId, { status, ...(risk ? { risk } : {}), reasons }, key, actor, now);
    return decision ? { decision } : (await this.made(tx, asked, key))!;
  }

  /** What `key` already made for this same request: its decision, else its proposal. Another request under the key is refused. */
  private async made(client: SqlClient, asked: Asked, key: string): Promise<{ decision?: KybDecision; approval?: ApprovalRequest } | undefined> {
    const d = (await client.query<DecisionRow & { institution_id: string }>('select institution_id, status, risk, reasons, decided_by, decided_at from org.kyb_decision where idempotency_key = $1', [key])).rows[0];
    if (d) {
      refuseAnother({ institutionId: d.institution_id, status: d.status, risk: d.risk ?? undefined, reasons: d.reasons }, asked);
      return { decision: toDecision(d) };
    }
    const p = await client.query<{ id: string }>(`select id from ops.approval_request where kind = 'kyb_decision' and payload->>'idempotencyKey' = $1 order by created_at, id limit 1`, [key]);
    if (!p.rows[0]) return undefined;
    const approval = (await this.approvals.get(p.rows[0].id, client))!;
    refuseAnother(approval.payload as unknown as PendingDecision, asked);
    return { approval };
  }

  /**
   * The decision and its audit entry on the caller's transaction, which holds the institution's credit lock. Undefined, with nothing
   * written, when the key already made a decision: `on conflict`, not a caught unique violation, which would abort the transaction.
   */
  private async write(tx: SqlClient, institutionId: string, d: { status: KybStatus; risk?: Risk; reasons: string[] }, key: string, actor: Approver, now: Date, approval?: { approvalId: string; proposedBy: string }): Promise<KybDecision | undefined> {
    const before = await this.current(institutionId, tx);
    const done = await tx.query(
      'insert into org.kyb_decision (id, institution_id, idempotency_key, status, risk, reasons, approval_id, decided_by, decided_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (idempotency_key) do nothing',
      [uuidv7(now), institutionId, key, d.status, d.risk ?? null, d.reasons, approval?.approvalId ?? null, actor.partyId, now],
    );
    if (!done.rowCount) return undefined;
    await this.audit.record(
      { actorId: actor.partyId, actorRole: actor.role, action: 'institution.kyb.decide', subject: institutionId, reason: d.reasons.join('; ') || d.status, payload: { from: before.status, to: d.status, ...(d.risk ? { risk: d.risk } : {}), ...(approval ? { ...approval, ...ownApprovalNote(approval.proposedBy, actor) } : {}) } },
      now,
      onTx(tx),
    );
    return this.current(institutionId, tx);
  }

  private async people(institutionId: string, client: SqlClient = this.db): Promise<KybPerson[]> {
    const r = await client.query<PersonRow>(
      `select p.id, p.institution_id, p.full_name, p.roles, p.party_id,
              (select max(s.tier) from identity.kyc_session s where s.party_id = p.party_id and s.status = 'approved') as kyc_tier,
              exists (select 1 from identity.staff_account a where a.id = p.created_by) as by_staff,
              (select to_jsonb(i) || jsonb_build_object('counts', ${COUNTS}) from org.kyb_identity_check i where i.person_id = p.id order by i.seq desc limit 1) as identity_check
         from org.kyb_person p where p.institution_id = $1 order by p.created_at, p.id`,
      [institutionId],
    );
    const replaced = replacedIds(r.rows);
    return r.rows.map((row) => ({ ...toPerson(row), ...(replaced.has(row.id) ? { replaced: true as const } : {}) }));
  }

  /** The latest check per (kind, person), with its disposition; or one check by id. */
  private async latestChecks(institutionId: string, client: SqlClient = this.db, checkId?: string): Promise<KybCheck[]> {
    const r = await client.query<CheckRow>(
      `select c.id, c.kind, c.person_id, c.result, c.provider, c.evidence_ref, c.detail, c.checked_at, d.outcome, d.note, d.decided_by, d.decided_at
         from (select distinct on (kind, person_id) * from org.kyb_check where institution_id = $1 and ($2::uuid is null or id = $2::uuid)
                order by kind, person_id, seq desc) c
         left join org.kyb_disposition d on d.check_id = c.id
        order by c.kind, c.person_id nulls first`,
      [institutionId, checkId ?? null],
    );
    return r.rows.map(toCheck);
  }

  /**
   * Every screening hit that still counts, oldest first within a subject and kind: one not disposed of, or a true
   * match with no later clear of the same subject and kind from the provider (a hand-recorded one is `compliance`).
   */
  private async countingHits(institutionId: string, client: SqlClient = this.db): Promise<KybCheck[]> {
    const r = await client.query<CheckRow>(
      `select c.id, c.kind, c.person_id, c.result, c.provider, c.evidence_ref, c.detail, c.checked_at, d.outcome, d.note, d.decided_by, d.decided_at
         from org.kyb_check c
         left join org.kyb_disposition d on d.check_id = c.id
        where c.institution_id = $1 and c.kind = any($2::text[]) and c.result = 'hit'
          and (d.outcome is null or (d.outcome = 'true_match' and not exists (
                select 1 from org.kyb_check l
                 where l.institution_id = c.institution_id and l.kind = c.kind and l.person_id is not distinct from c.person_id
                   and l.seq > c.seq and l.result = 'clear' and l.provider <> 'compliance')))
        order by c.kind, c.person_id nulls first, c.seq`,
      [institutionId, [...SCREENING]],
    );
    return r.rows.map(toCheck);
  }

  private async requireInstitution(id: string, client: SqlClient = this.db): Promise<void> {
    const r = isUuidShape(id) ? await client.query('select 1 from org.institution where id = $1', [id]) : { rowCount: 0 };
    if (!r.rowCount) throw new DomainError('NOT_FOUND', 'Institution not found');
  }
}

/**
 * The ids of the entries whose place a later one took, rows in the order they were added (T-2310): each entry with a linked account,
 * added by staff, takes the place of the earliest unlinked one before it with the same name and the same roles that still holds its
 * place, and of no other. People are insert-only, so this is how an account is linked later.
 */
function replacedIds(rows: readonly PersonRow[]): Set<string> {
  const replaced = new Set<string>();
  rows.forEach((q, i) => {
    if (!q.party_id || !q.by_staff) return;
    const p = rows.slice(0, i).find((x) => !x.party_id && !replaced.has(x.id) && x.full_name === q.full_name && x.roles.length === q.roles.length && x.roles.every((r) => q.roles.includes(r)));
    if (p) replaced.add(p.id);
  });
  return replaced;
}

function refuseAnother(made: Asked, asked: Asked): void {
  const same = made.institutionId.toLowerCase() === asked.institutionId.toLowerCase() && made.status === asked.status && made.risk === asked.risk && made.reasons.length === asked.reasons.length && asked.reasons.every((x, i) => x === made.reasons[i]);
  if (!same) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for a different decision');
}

/** The caller's transaction as a `Database`: a transaction opened on it is that same one, and never commits early. */
const onTx = (tx: SqlClient): Database => ({ query: tx.query, transaction: async (fn) => fn(tx) });

interface PersonRow {
  id: string;
  institution_id: string;
  full_name: string;
  roles: PersonRole[];
  party_id: string | null;
  kyc_tier?: 'T1' | 'T2' | null;
  /** Added by staff, which for this record is compliance, and not from an institution's application. */
  by_staff?: boolean;
  identity_check?: IdentityCheckRow | null;
}

interface IdentityCheckRow {
  id: string;
  person_id: string;
  reference: string | null;
  note: string;
  recorded_by: string;
  recorded_at: string | Date;
  counts: boolean;
}

/** Whether identity check `i` of person `p` still counts: no person has decided about the institution since. The sweep's lapse is not a person's. */
const COUNTS = `not exists (select 1 from org.kyb_decision d where d.institution_id = p.institution_id and d.seq > coalesce(i.after_decision, 0) and d.decided_by <> '${KYB_SWEEP_ACTOR.partyId}')`;

interface DecisionRow {
  status: KybStatus;
  risk: Risk | null;
  reasons: string[];
  decided_by: string;
  decided_at: string | Date;
}

interface CheckRow {
  id: string;
  kind: CheckKind;
  person_id: string | null;
  result: CheckResult;
  provider: string;
  evidence_ref: string | null;
  detail: Record<string, unknown>;
  checked_at: string | Date;
  outcome: 'false_positive' | 'true_match' | null;
  note: string | null;
  decided_by: string | null;
  decided_at: string | Date | null;
}

const toPerson = (r: PersonRow): KybPerson => ({ id: r.id, fullName: r.full_name, roles: r.roles, ...(r.party_id ? { partyId: r.party_id } : {}), ...(r.kyc_tier ? { kycTier: r.kyc_tier } : {}), ...(r.identity_check ? { identityCheck: toIdentityCheck(r.identity_check) } : {}) });

const toIdentityCheck = (r: IdentityCheckRow): KybIdentityCheck => ({ id: r.id, personId: r.person_id, ...(r.reference ? { reference: r.reference } : {}), note: r.note, recordedBy: r.recorded_by, recordedAt: iso(r.recorded_at), counts: r.counts });

const toDecision = (d: DecisionRow): KybDecision => ({ status: d.status, ...(d.risk ? { risk: d.risk } : {}), reasons: d.reasons, decidedBy: d.decided_by, decidedAt: iso(d.decided_at) });

const toCheck = (c: CheckRow): KybCheck => ({
  id: c.id,
  kind: c.kind,
  ...(c.person_id ? { personId: c.person_id } : {}),
  result: c.result,
  provider: c.provider,
  ...(c.evidence_ref ? { evidenceRef: c.evidence_ref } : {}),
  detail: c.detail,
  checkedAt: iso(c.checked_at),
  ...(c.outcome ? { disposition: { outcome: c.outcome, note: c.note!, decidedBy: c.decided_by!, decidedAt: iso(c.decided_at!) } } : {}),
});
