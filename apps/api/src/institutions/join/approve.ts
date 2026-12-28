// Staff approve a submitted request (T-2078, REQ-INS-031): the person gets an account, with what they sent, and their roster row is `verified`.
// - The guards, in order: the gate (`joinOn`), the caller's `org.staff` row as in `staff.ts`, the key, the step-up, then the request.
// - One transaction makes all of it or none. The phone was confirmed by a one-time code, so it is the account's; there is no passkey, and
//   the person comes in through recovery. Each value they sent moves to the one place it is kept sealed, and the request loses its copy.
// - A phone that has an account is refused, by the check or by the unique index: nothing of that account is answered, linked or changed.
// - No bank call: the per-diem account is opened by `openMemberPerDiem` for `memberId`, with its own rules.
// - Locks, in order: the request row; the staff row, shared; the member row; the new account's row; the profile's lock; the audit chain last.
// - Nothing here logs, and no error or audit entry carries a value the person sent.
import { randomUUID } from 'node:crypto';
import { DomainError, isUuidShape } from '@zuz/domain';
import { inTx } from '../../admin/institutions.ts';
import { requireStepUp } from '../../auth/step-up.ts';
import { isPgError, PG, type SqlClient } from '../../db.ts';
import { ok, requireIdempotencyKey, requirePrincipal, route, type Handler } from '../../http.ts';
import { RecipientProfileService, type RecipientCategory } from '../../identity/recipient-profile.ts';
import { institutionStaff, type StaffOf } from '../staff-role.ts';
import { joinOff, joinOn, type JoinDeps } from './deps.ts';
import { JoinRequestStore, type JoinRequest } from './store.ts';

const PHONE_UNIQUE = 'user_account_phone_index_key';
/** What the account now holds, by name, for the audit entry. */
const FIELDS = ['phone', 'category', 'firstName', 'lastName', 'email', 'dateOfBirth'];

const accountExists = (): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', 'This phone number already has an account', { reason: 'account_exists' });
const ended = (r: JoinRequest): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', r.status === 'submitted' ? 'This join request is past its days for a decision' : `This join request is ${r.status}`);

/** The role a staff row approves with at this institution. */
function approverRole(staff: Awaited<ReturnType<StaffOf>>, institutionId: string | undefined): 'org_finance' | 'org_admin' {
  if (!staff || staff.institutionId !== institutionId) throw new DomainError('NOT_FOUND', 'Institution not found');
  if (staff.role === 'staff') throw new DomainError('FORBIDDEN', 'Needs one of: org_finance, org_admin');
  return `org_${staff.role}`;
}

/** Holds the roster row, which must still be the empty place the request was made with. */
async function lockPlace(tx: SqlClient, r: JoinRequest): Promise<void> {
  const m = (await tx.query<{ status: string; member_party_id: string | null }>('select status, member_party_id from org.member where id = $1 for update', [r.memberId])).rows[0];
  if (m?.status !== 'invited' || m.member_party_id !== null) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The roster place of this join request is no longer free');
}

export function approveJoinHandlers(d: JoinDeps): Record<string, Handler> {
  return {
    approveJoinRequest: route(async (req) => {
      requirePrincipal(req);
      if (!(await joinOn(d))) throw joinOff();
      const { principal, staff } = await institutionStaff(req, d.staffOf);
      const institutionId = req.params['id'] ?? '';
      approverRole(staff, institutionId);
      requireIdempotencyKey(req);
      await requireStepUp(d.stepUp, req);

      const id = req.params['requestId'] ?? '';
      const store = new JoinRequestStore(d.db, d.pii);
      const { now } = req;
      try {
        return ok(
          await d.identity.withTransaction(async (identity, tx) => {
            if (!tx) throw new Error('an approval needs the database');
            const r = isUuidShape(id) ? await store.lock(tx, institutionId, id) : undefined;
            if (!r) throw new DomainError('NOT_FOUND', 'Join request not found');
            const actorRole = approverRole(await d.staffOf(principal.partyId, tx), institutionId);
            const answer = { id: r.id, memberId: r.memberId, status: 'approved' };
            if (r.status === 'approved') return answer;
            const given = await store.details(tx, institutionId, r.id);
            if (!given) throw ended(r);
            await lockPlace(tx, r);

            const { phone, category, firstName, lastName, email, dateOfBirth } = given;
            if (await identity.findUserByPhone(phone)) throw accountExists();
            const partyId = randomUUID();
            await identity.createUser({ partyId, phone, status: 'active', roles: ['member'], createdAt: now.toISOString() });
            await new RecipientProfileService({ db: inTx(tx), pii: d.pii, flags: d.flags }).set(partyId, { category: category as RecipientCategory }, now);
            await d.fundingDetails.write(tx, partyId, { firstName, lastName, email, dateOfBirth }, now);
            await tx.query(`update org.member set status = 'verified', member_party_id = $2, updated_at = $3 where id = $1`, [r.memberId, partyId, now]);
            if (!(await store.approve(tx, institutionId, r.id, principal.partyId, now))) throw ended(r);
            await d.audit.record(
              { actorId: principal.partyId, actorRole, action: 'institution.join.approve', subject: `institution:${institutionId}`, reason: 'join_request_approved', payload: { requestId: r.id, memberId: r.memberId, fields: FIELDS, noticeVersion: given.noticeVersion } },
              now,
              inTx(tx),
            );
            return answer;
          }),
        );
      } catch (e) {
        // A sign-up, or another request with this phone, that committed after the check above.
        if (isPgError(e, PG.UNIQUE_VIOLATION) && e.constraint === PHONE_UNIQUE) throw accountExists();
        throw e;
      }
    }),
  };
}
