// Staff review of a recipient's qualification (T-1103, phase 1 gap analysis). A member asks to be reviewed (needs a T-1101 recipient
// profile); staff with the `compliance` role decide: verified, rejected or needs_more. This card gates NO money: the gate that reads
// `verified` is T-1107. Behind `phase1.qualification`, which stays off until the owner decides the evidence kinds and who may decide (T-1112).
//
// The evidence kinds (`basis`) are a closed list the owner approves in T-1112. Until then the list ships EMPTY (QUALIFICATION_BASES), so
// every decision is refused with a clear error and the feature cannot do anything. Tests inject a list of their own.
//
// T-1218 (owner decision O5): with `phase1.qualificationEvidence` on, a verified decision names an uploaded copy (`evidenceDocumentId`, T-1216) of
// THAT member's, uploaded at the CURRENT pending revision; `evidenceRef` is then optional. With it off nothing changes: `evidenceRef` is required and
// a body with `evidenceDocumentId` is refused, so the dark feature cannot be reached. Only an id is stored and audited, never content.
//
// `evidenceRef` is an opaque pointer (letters, digits and . _ : - only, 8 to 64 characters), never document contents, and a run of 7 or
// more digits, or more than 6 digits in all (so a hyphen-split number fails too), is refused so an ID number cannot be typed into it. The reviewer's `note` is untrusted plain text (500 characters, required
// for rejected and needs_more), sealed at rest, kept only in the history, never logged, never audited, never shown to the member. The
// member reads their own status and a reason CATEGORY from a closed list; never the note, the reviewer, the basis or the evidenceRef.
//
// One current row per member and an insert-only history numbered by a per-member `revision`. Every write takes a per-member advisory
// lock (`qualification:` prefix, one bigint key) and refuses any isolation level but READ COMMITTED, like T-1101. Every decision writes
// one hash-chained audit entry (REQ-ADM-001) in the same transaction: ids and statuses only.
//
// T-1237 (race audit P3-F1): a decision names the request it decides. The queue item carries `revision` (the member's latest history row,
// the pending one), the decision body sends it back, and `decide` answers IDEMPOTENCY_CONFLICT (409) under the lock when it is not the
// revision now pending, so a reviewer who read an older request never decides a later re-request. The audit entry records it.
import { DomainError, uuidv7 } from '@zuz/domain';
import { DOCUMENT_ID_PATTERN } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { PiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import { iso } from '../dates.ts';
import { ok, requirePrincipal, route, type Handler, type HttpRequest } from '../http.ts';
import type { RecipientProfileService } from '../identity/recipient-profile.ts';
import type { AuditService } from '../audit/service.ts';
import { EVIDENCE_FLAG } from '../identity/evidence.ts';
import { requireStaff } from './staff-token.ts';

export const QUALIFICATION_FLAG = 'phase1.qualification';
export const QUALIFICATION_STATUSES = ['pending', 'verified', 'rejected', 'needs_more'] as const;
export type QualificationStatus = (typeof QUALIFICATION_STATUSES)[number];
export type QualificationDecisionStatus = Exclude<QualificationStatus, 'pending'>;
/** The reason categories a member may be shown. A closed list; the reviewer's own words never leave the history. */
export const QUALIFICATION_REASONS = ['evidence_missing', 'evidence_unclear', 'evidence_expired', 'details_mismatch', 'not_eligible', 'other'] as const;
export type QualificationReason = (typeof QUALIFICATION_REASONS)[number];
/** The evidence kinds the owner approves in T-1112 (IDF ID, enrolment letter, program letter...). EMPTY until then: no decision can be recorded. */
export const QUALIFICATION_BASES: readonly string[] = [];
export const NOTE_MAX = 500;
export const COMPLIANCE_ROLE = 'compliance';

const NOTE_COL = 'identity.qualification_history.note';
const EVIDENCE_REF = /^[A-Za-z0-9._:-]{8,64}$/;
const DIGIT_RUN = /[0-9]{7,}/;
/** More digits than this in all, however split, looks like an ID or card number (an Israeli ID has 9, an IDF number 7). */
const MAX_DIGITS = 6;
/** Control (newline aside), format (bidi, zero-width) and separator characters. */
export const BAD_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const DECISION_KEYS = new Set(['revision', 'status', 'basis', 'evidenceRef', 'evidenceDocumentId', 'reasonCode', 'note']);
const PAGE_DEFAULT = 25;
const PAGE_MAX = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const inTx = (tx: SqlClient): Database => ({ query: tx.query, transaction: async (fn) => fn(tx) });
const bad = (field: string, message: string): DomainError => new DomainError('VALIDATION_FAILED', message, { field });

export interface MyQualification {
  status: QualificationStatus | null;
  reasonCategory: QualificationReason | null;
  updatedAt: string | null;
}

export interface QualificationQueueItem {
  partyId: string;
  /** The pending revision (the member's latest history row): send it back with the decision. */
  revision: number;
  requestedAt: string;
  category: string | null;
  program: string | null;
  israelConnection: string | null;
}

export interface QualificationDecisionInput {
  /** The pending revision the reviewer read in the queue. */
  revision: number;
  status: QualificationDecisionStatus;
  basis?: string;
  evidenceRef?: string;
  evidenceDocumentId?: string;
  reasonCode?: QualificationReason;
  note?: string;
}

export interface QualificationDecisionResult {
  partyId: string;
  status: QualificationDecisionStatus;
  reasonCategory: QualificationReason | null;
  decidedAt: string;
  revision: number;
}

interface CurrentRow {
  status: QualificationStatus;
  reason_code: QualificationReason | null;
  updated_at: string | Date;
}

export interface QualificationDeps {
  db: Database;
  pii: PiiCipher;
  flags: FeatureFlags;
  audit: AuditService;
  profiles: RecipientProfileService;
  /** The evidence kinds the owner approved (T-1112). Defaults to the empty list. */
  bases?: readonly string[];
}

export class QualificationService {
  private readonly d: QualificationDeps;
  private readonly bases: readonly string[];
  constructor(deps: QualificationDeps) {
    this.d = deps;
    this.bases = deps.bases ?? QUALIFICATION_BASES;
  }

  async assertOn(partyId: string): Promise<void> {
    if (!(await this.d.flags.isOn(QUALIFICATION_FLAG, { partyId }))) throw new DomainError('FEATURE_OFF', 'Qualification review is not available');
  }

  private mine(row: CurrentRow | undefined): MyQualification {
    return row ? { status: row.status, reasonCategory: row.reason_code, updatedAt: iso(row.updated_at) } : { status: null, reasonCategory: null, updatedAt: null };
  }

  /** The member's own status and reason category. Nothing else is selected, so nothing else can leak. */
  async get(partyId: string): Promise<MyQualification> {
    const r = await this.d.db.query<CurrentRow>('select status, reason_code, updated_at from identity.qualification where party_id = $1', [partyId]);
    return this.mine(r.rows[0]);
  }

  private async lock(tx: SqlClient, partyId: string): Promise<void> {
    const l = await tx.query<{ level: string }>(`select current_setting('transaction_isolation') as level from (select pg_advisory_xact_lock(hashtextextended('qualification:' || $1::text, 0))) l`, [partyId]);
    if (l.rows[0]?.level !== 'read committed') throw new Error('qualification writes need READ COMMITTED');
  }

  /**
   * The member asks for a review. It needs a recipient profile (T-1101): without one there is nothing for a reviewer to read, so it is
   * VALIDATION_FAILED. No record makes a pending one; needs_more goes back to pending (the member added what was missing); a request that
   * is already pending, verified or rejected changes nothing and returns the stored standing, so asking twice is harmless.
   */
  async request(partyId: string, now: Date): Promise<MyQualification> {
    return this.d.db.transaction(async (tx) => {
      await this.lock(tx, partyId);
      const profile = await tx.query('select 1 from identity.recipient_profile where party_id = $1', [partyId]);
      if (profile.rows.length === 0) throw bad('profile', 'set your recipient profile before asking for a review');
      const cur = await tx.query<CurrentRow>('select status, reason_code, updated_at from identity.qualification where party_id = $1', [partyId]);
      const row = cur.rows[0];
      if (row && row.status !== 'needs_more') return this.mine(row);
      await tx.query(
        `insert into identity.qualification (party_id, status, requested_at, updated_at) values ($1, 'pending', $2, $2)
         on conflict (party_id) do update set status = 'pending', basis = null, evidence_ref = null, evidence_document_id = null, reason_code = null, reviewer_party_id = null, requested_at = excluded.requested_at, decided_at = null, updated_at = excluded.updated_at`,
        [partyId, now],
      );
      await this.history(tx, partyId, { status: 'pending' }, now);
      return { status: 'pending', reasonCategory: null, updatedAt: now.toISOString() };
    });
  }

  private async history(tx: SqlClient, partyId: string, h: { status: QualificationStatus; basis?: string | undefined; evidenceRef?: string | undefined; evidenceDocumentId?: string | undefined; reasonCode?: string | undefined; note?: string | undefined; reviewer?: string | undefined }, now: Date): Promise<{ id: string; revision: number }> {
    const id = uuidv7(now);
    const r = await tx.query<{ revision: number }>(
      `insert into identity.qualification_history (id, party_id, revision, status, basis, evidence_ref, evidence_document_id, reason_code, note, reviewer_party_id, recorded_at)
       select $1::uuid, $2::uuid, coalesce(max(revision), 0) + 1, $3::text, $4::text, $5::text, $6::text, $7::text, $8::bytea, $9::uuid, $10::timestamptz from identity.qualification_history where party_id = $2
       returning revision`,
      [id, partyId, h.status, h.basis ?? null, h.evidenceRef ?? null, h.evidenceDocumentId ?? null, h.reasonCode ?? null, h.note === undefined ? null : this.d.pii.seal(h.note, NOTE_COL), h.reviewer ?? null, now],
    );
    return { id, revision: r.rows[0]!.revision };
  }

  /** Validates a decision body. Messages and `field` never carry what the reviewer typed. */
  parseDecision(body: unknown, evidenceOn = false): QualificationDecisionInput {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new DomainError('VALIDATION_FAILED', 'send status and the fields it needs');
    const b = body as Record<string, unknown>;
    for (const k of Object.keys(b)) if (!DECISION_KEYS.has(k)) throw bad(k.slice(0, 40), 'unknown field; send revision, status, basis, evidenceRef, evidenceDocumentId, reasonCode or note');
    const status = b['status'];
    if (status !== 'verified' && status !== 'rejected' && status !== 'needs_more') throw bad('status', 'status must be verified, rejected or needs_more');
    const rev = b['revision'];
    if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1) throw bad('revision', 'send the revision of the request you read in the queue');
    const out: QualificationDecisionInput = { revision: rev, status };
    if (b['basis'] !== undefined && b['basis'] !== null) {
      if (typeof b['basis'] !== 'string' || !this.bases.includes(b['basis'])) throw bad('basis', 'basis must be one of the approved evidence kinds');
      out.basis = b['basis'];
    }
    if (b['evidenceRef'] !== undefined && b['evidenceRef'] !== null) {
      const e = b['evidenceRef'];
      if (typeof e !== 'string' || !EVIDENCE_REF.test(e)) throw bad('evidenceRef', 'evidenceRef must be a pointer of 8 to 64 letters, digits and . _ : - only');
      if (DIGIT_RUN.test(e) || e.replace(/[^0-9]/g, '').length > MAX_DIGITS) throw bad('evidenceRef', 'evidenceRef must be an opaque pointer, not a number: it holds too many digits');
      out.evidenceRef = e;
    }
    if (b['evidenceDocumentId'] !== undefined && b['evidenceDocumentId'] !== null) {
      const d = b['evidenceDocumentId'];
      if (!evidenceOn) throw bad('evidenceDocumentId', 'evidence documents are not available; send evidenceRef');
      if (status !== 'verified') throw bad('evidenceDocumentId', `a ${status} decision carries no evidence document`);
      if (typeof d !== 'string' || !DOCUMENT_ID_PATTERN.test(d)) throw bad('evidenceDocumentId', 'evidenceDocumentId must name an uploaded evidence document');
      out.evidenceDocumentId = d;
    }
    if (b['reasonCode'] !== undefined && b['reasonCode'] !== null) {
      if (typeof b['reasonCode'] !== 'string' || !(QUALIFICATION_REASONS as readonly string[]).includes(b['reasonCode'])) throw bad('reasonCode', `reasonCode must be one of ${QUALIFICATION_REASONS.join(', ')}`);
      out.reasonCode = b['reasonCode'] as QualificationReason;
    }
    if (b['note'] !== undefined && b['note'] !== null) {
      if (typeof b['note'] !== 'string') throw bad('note', 'note must be text');
      const n = b['note'].normalize('NFC').trim();
      if ([...n].length > NOTE_MAX || BAD_CHARS.test(n.replace(/\n/g, ''))) throw bad('note', `note must be at most ${NOTE_MAX} characters of plain text with no control characters`);
      if (n !== '') out.note = n;
    }
    if (status === 'verified') {
      if (!out.basis) throw bad('basis', 'a verified decision needs a basis');
      if (evidenceOn) {
        if (!out.evidenceDocumentId) throw bad('evidenceDocumentId', 'a verified decision needs an evidenceDocumentId');
      } else if (!out.evidenceRef) throw bad('evidenceRef', 'a verified decision needs an evidenceRef');
      if (out.reasonCode) throw bad('reasonCode', 'a verified decision has no reason category');
    } else {
      if (!out.reasonCode) throw bad('reasonCode', `a ${status} decision needs a reasonCode`);
      if (!out.note) throw bad('note', `a ${status} decision needs a note`);
    }
    return out;
  }

  /**
   * Records one decision on a pending request: the current row, one history row and one audit entry, together. Order: the evidence list
   * must not be empty (T-1112 undecided), then the body, then the member's record. Only a pending request can be decided.
   */
  async decide(partyId: string, body: unknown, by: { partyId: string; role: string }, now: Date): Promise<QualificationDecisionResult> {
    if (this.bases.length === 0) throw new DomainError('VALIDATION_FAILED', 'No evidence kinds are approved yet (owner decision T-1112), so no qualification can be decided', { field: 'basis' });
    const uuidOk = UUID.test(partyId);
    const evidenceOn = uuidOk && (await this.d.flags.isOn(EVIDENCE_FLAG, { partyId }));
    const input = this.parseDecision(body, evidenceOn);
    if (!uuidOk) throw new DomainError('NOT_FOUND', 'No qualification request for this member');
    return this.d.db.transaction(async (tx) => {
      await this.lock(tx, partyId);
      const cur = await tx.query<CurrentRow>('select status, reason_code, updated_at from identity.qualification where party_id = $1', [partyId]);
      const before = cur.rows[0];
      if (!before) throw new DomainError('NOT_FOUND', 'No qualification request for this member');
      if (before.status !== 'pending') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This request is not waiting for a decision');
      // The pending request is the member's latest history row, read under the lock every write takes.
      const pending = await tx.query<{ revision: number }>('select max(revision) as revision from identity.qualification_history where party_id = $1', [partyId]);
      if (Number(pending.rows[0]?.revision) !== input.revision) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This request changed after you read it; reload the queue');
      if (input.evidenceDocumentId) {
        // THAT member's copy, uploaded at the revision now pending (the member's latest history row, read under the same lock the upload takes).
        const doc = await tx.query(
          `select 1 from identity.qualification_evidence e where e.document_id = $1 and e.party_id = $2
             and e.revision = (select max(revision) from identity.qualification_history where party_id = $2)`,
          [input.evidenceDocumentId, partyId],
        );
        if (doc.rows.length === 0) throw bad('evidenceDocumentId', 'evidenceDocumentId must name a document this member uploaded for the current review');
      }
      await tx.query(
        `update identity.qualification set status = $2, basis = $3, evidence_ref = $4, evidence_document_id = $8, reason_code = $5, reviewer_party_id = $6, decided_at = $7, updated_at = $7 where party_id = $1`,
        [partyId, input.status, input.basis ?? null, input.evidenceRef ?? null, input.reasonCode ?? null, by.partyId, now, input.evidenceDocumentId ?? null],
      );
      const { revision: decided, ...fields } = input;
      const h = await this.history(tx, partyId, { ...fields, reviewer: by.partyId }, now);
      // ids and statuses only: no note, no evidenceRef, no basis (a document id is an id, never content)
      await this.d.audit.record(
        { actorId: by.partyId, actorRole: by.role, action: 'qualification.decide', subject: partyId, reason: `qualification ${input.status}${input.reasonCode ? ` (${input.reasonCode})` : ''}`, before: { status: before.status }, after: { status: input.status }, payload: { status: input.status, historyId: h.id, revision: h.revision, decidedRevision: decided, ...(input.evidenceDocumentId ? { evidenceDocumentId: input.evidenceDocumentId } : {}) } },
        now,
        inTx(tx),
      );
      return { partyId, status: input.status, reasonCategory: input.reasonCode ?? null, decidedAt: now.toISOString(), revision: h.revision };
    });
  }

  /** The pending queue, newest request first (requested_at, then party_id as a stable tie-break), cursor-paged. */
  async queue(cursor: string | undefined, limit: number): Promise<{ items: QualificationQueueItem[]; nextCursor?: string }> {
    const after = decodeCursor(cursor);
    const r = await this.d.db.query<{ party_id: string; requested_at: string | Date; revision: number }>(
      `select q.party_id, q.requested_at, (select max(h.revision) from identity.qualification_history h where h.party_id = q.party_id) as revision
       from identity.qualification q
       where q.status = 'pending' and ($1::timestamptz is null or (q.requested_at, q.party_id) < ($1::timestamptz, $2::uuid))
       order by q.requested_at desc, q.party_id desc limit $3`,
      [after?.at ?? null, after?.party ?? null, limit + 1],
    );
    const page = r.rows.slice(0, limit);
    const items: QualificationQueueItem[] = [];
    for (const x of page) {
      const p = await this.d.profiles.get(x.party_id);
      items.push({ partyId: x.party_id, revision: Number(x.revision), requestedAt: iso(x.requested_at), category: p.category, program: p.program, israelConnection: p.israelConnection });
    }
    const last = items[items.length - 1];
    return { items, ...(r.rows.length > limit && last ? { nextCursor: encodeCursor({ at: last.requestedAt, party: last.partyId }) } : {}) };
  }
}

const encodeCursor = (c: { at: string; party: string }): string => Buffer.from(JSON.stringify(c)).toString('base64url');
function decodeCursor(raw: string | undefined): { at: string; party: string } | undefined {
  if (raw === undefined) return undefined;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { at?: unknown; party?: unknown };
    if (typeof c.at === 'string' && !Number.isNaN(Date.parse(c.at)) && typeof c.party === 'string' && UUID.test(c.party)) return { at: c.at, party: c.party };
  } catch {
    // falls through to the refusal below
  }
  throw new DomainError('VALIDATION_FAILED', 'cursor is not one this API gave out');
}

function pageSize(raw: string | undefined): number {
  if (raw === undefined) return PAGE_DEFAULT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > PAGE_MAX) throw new DomainError('VALIDATION_FAILED', `limit must be a whole number from 1 to ${PAGE_MAX}`);
  return n;
}

const compliance = (req: HttpRequest) => requireStaff(req, COMPLIANCE_ROLE);

/** Order of checks everywhere: bearer or staff token (and the compliance role), then the flag, then the work. */
export function qualificationHandlers(svc: QualificationService): Record<string, Handler> {
  return {
    getMyQualification: route(async (req) => {
      const p = requirePrincipal(req);
      await svc.assertOn(p.partyId);
      return ok(await svc.get(p.partyId));
    }),
    requestMyQualification: route(async (req) => {
      const p = requirePrincipal(req);
      await svc.assertOn(p.partyId);
      return ok(await svc.request(p.partyId, req.now));
    }),
    listAdminQualifications: route(async (req) => {
      const p = compliance(req);
      await svc.assertOn(p.partyId);
      return ok(await svc.queue(req.query['cursor'], pageSize(req.query['limit'])));
    }),
    decideAdminQualification: route(async (req) => {
      const p = compliance(req);
      await svc.assertOn(p.partyId);
      return ok(await svc.decide(req.params['id'] ?? '', req.body, { partyId: p.partyId, role: COMPLIANCE_ROLE }, req.now));
    }),
  };
}
