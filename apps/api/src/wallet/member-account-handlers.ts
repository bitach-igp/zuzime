// POST /institutions/{id}/members/{memberId}/per-diem (T-1290, REQ-WAL-002, REQ-INS-029): an institution's finance staff or admin opens a student's
// per-diem account, once, over MemberAccountService (T-1162), behind `wallet.perDiem`. `{memberId}` is the roster row (the enrolment id).
// Order of the guards, each before any read of the student: a bearer (401); an active finance or admin row of THIS institution, else 404 (another
// institution's existence is not ours to confirm, and org_staff gets no hint of the route); an Idempotency-Key of 8 to 128 characters (422); a
// step-up younger than 5 minutes (401, REQ-AUTH-006); the enrolment on THIS roster (404). The service does the rest: the flag, the home, the
// eligibility rule and the owner details. No body is read. The answer is `{ enrolmentId, status, created }`: never an owner ref, an account ref, a
// chapter id or any personal detail, and nothing here logs. One audit entry per account made names the enrolment and the outcome only.
import { DomainError, isUuidShape } from '@zuz/domain';
import { sha256Buf } from '../crypto/hash.ts';
import type { AuditService } from '../audit/service.ts';
import { requireStepUp, type StepUpService } from '../auth/step-up.ts';
import type { Database } from '../db.ts';
import { ok, requireIdempotencyKey, requirePrincipal, route, type Handler } from '../http.ts';
import type { StaffOf } from '../institutions/ach.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import type { MemberAccountService } from './member-accounts.ts';

/** The Idempotency-Key's binding (T-1290), no migration: an ops.workflow_marker of this kind, subject = a uuid derived from the institution and the key, value = the member id. */
export const PER_DIEM_OPEN_KEY_KIND = 'per_diem_open_key';

/** A uuid-shaped subject from sha256 of `{institutionId}:{key}`: one marker row per key and institution. */
export function openKeySubject(institutionId: string, key: string): string {
  const h = sha256Buf(`${institutionId}:${key}`).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export interface MemberAccountHandlerDeps {
  db: Database;
  service: Pick<MemberAccountService, 'open'>;
  stepUp: StepUpService;
  staffOf: StaffOf;
  audit: Pick<AuditService, 'record'>;
}

export function memberAccountHandlers(d: MemberAccountHandlerDeps): Record<'openMemberPerDiem', Handler> {
  return {
    openMemberPerDiem: route(async (req) => {
      const p = requirePrincipal(req);
      const institutionId = req.params['id'] ?? '';
      const staff = await d.staffOf(p.partyId);
      if (!staff || staff.institutionId !== institutionId || (staff.role !== 'finance' && staff.role !== 'admin')) throw new DomainError('NOT_FOUND', 'Institution not found');
      const key = requireIdempotencyKey(req);
      await requireStepUp(d.stepUp, req);
      // Lower-case: a per-diem adapter keys its mobile claim on the id as given, and staff release by the lower-case one (T-2052).
      const memberId = (req.params['memberId'] ?? '').toLowerCase();
      const onRoster = isUuidShape(memberId) && (await d.db.query('select 1 from org.member where id = $1 and institution_id = $2', [memberId, institutionId])).rowCount;
      if (!onRoster) throw new DomainError('NOT_FOUND', 'Member not found');

      // The key belongs to this institution and this member (the body is empty). The claim is WRITTEN first, first writer wins, so two concurrent
      // calls with one key for two members cannot both pass; a lost write reads the winner: another member is a conflict, before any port call.
      const subject = openKeySubject(institutionId, key);
      if (!(await putMarker(d.db, { kind: PER_DIEM_OPEN_KEY_KIND, subjectId: subject, value: memberId })) && (await getMarker(d.db, PER_DIEM_OPEN_KEY_KIND, subject)) !== memberId) {
        throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for another member');
      }

      const r = await d.service.open({ enrolmentId: memberId }, req.now);
      // One entry per account. A replay writes it too when none exists for the enrolment: the insert after the service's commit may have been lost.
      if (r.created || (await d.db.query(`select 1 from audit.entry where action = 'institution.per_diem.open' and payload->>'enrolmentId' = $1 limit 1`, [memberId])).rowCount === 0) {
        await d.audit.record({ actorId: p.partyId, actorRole: staff.role === 'admin' ? 'org_admin' : 'org_finance', action: 'institution.per_diem.open', subject: `institution:${institutionId}`, reason: "finance opened a student's per-diem account", payload: { enrolmentId: memberId, outcome: r.status } }, req.now);
      }
      return ok({ enrolmentId: memberId, status: r.status, created: r.created });
    }),
  };
}
