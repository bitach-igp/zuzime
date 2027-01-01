// Staff add one beneficiary and get a link, list the requests, renew a link and refuse (T-2075, REQ-INS-031); they invite a person who has
// an account already to take the place with it (T-2301). That one takes a step-up. Whether the phone has an account is not looked up here.
// - The gate comes first (`joinOn`), then the caller's `org.staff` row: another institution is 404, a role other than finance or admin 403.
// - The link's token is made here and leaves in the one answer that makes it. The API sends no message, and nothing here logs.
// - A change, its limits and its audit entry are one transaction, so a refusal leaves none of it, its own hit on the hourly count included.
// - Locks: creations of one institution take turns at `join-requests:{institution}`, so the count of live requests holds; a renewal and a
//   refusal lock the request row, a refusal then its member row. An invite locks the request row, the staff row (shared), the place's
//   invites and its member row. Then the staff member's hourly count, and the audit chain last.
import { createHash, randomBytes } from 'node:crypto';
import { DomainError, isUuidShape } from '@zuz/domain';
import { inTx } from '../../admin/institutions.ts';
import { BAD_CHARS } from '../../admin/qualification.ts';
import { requireStepUp } from '../../auth/step-up.ts';
import { iso } from '../../dates.ts';
import type { SqlClient } from '../../db.ts';
import { created, ok, requireIdempotencyKey, requirePrincipal, route, type Handler, type HttpRequest } from '../../http.ts';
import { inviteEndOf, linkInvite } from '../invites.ts';
import { isWellFormed } from '../staff-idp-link.ts';
import { institutionStaff, type StaffOf } from '../staff-role.ts';
import { joinOff, joinOn, type JoinDeps } from './deps.ts';
import { JoinRequestStore, type JoinRequest, type JoinStatus } from './store.ts';

/** `open` and `submitted` requests of one institution at a time. */
export const MAX_LIVE = 50;
export const PAGE = 50;
const NAME_MAX = 80;
const HOUR_CONTEXT = 'org.join_request.staff_links';
const STATUSES: readonly JoinStatus[] = ['open', 'submitted', 'approved', 'refused', 'expired', 'invited'];
const REASONS: readonly unknown[] = ['not_known', 'wrong_details', 'duplicate'];

interface Actor {
  institutionId: string;
  partyId: string;
  role: 'org_finance' | 'org_admin';
}
interface ListRow {
  id: string;
  member_id: string;
  member_name: string;
  status: JoinStatus;
  created_at: string | Date;
  link_expires_at: string | Date;
  submitted_at: string | Date | null;
  decided_at: string | Date | null;
}

const notFound = (): DomainError => new DomainError('NOT_FOUND', 'Join request not found');
const newToken = (): string => randomBytes(32).toString('base64url');
const linkBody = (r: JoinRequest, url?: string) => ({ id: r.id, memberId: r.memberId, status: r.status, ...(url ? { url } : {}), expiresAt: iso(r.linkExpiresAt) });

/** The caller's role at this institution. */
function actorRole(staff: Awaited<ReturnType<StaffOf>>, institutionId: string | undefined): Actor['role'] {
  if (!staff || staff.institutionId !== institutionId) throw new DomainError('NOT_FOUND', 'Institution not found');
  if (staff.role === 'staff') throw new DomainError('FORBIDDEN', 'Needs one of: org_finance, org_admin');
  return `org_${staff.role}`;
}

/** The one field of a body that may have no other. */
function onlyField(body: unknown, field: string): unknown {
  const b = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  if (Object.keys(b).some((k) => k !== field)) throw new DomainError('VALIDATION_FAILED', `Send ${field} and nothing else`);
  return b[field];
}

function parseName(body: unknown): string {
  const v = onlyField(body, 'name');
  const name = typeof v === 'string' ? v.trim() : '';
  if (name === '' || [...name].length > NAME_MAX || BAD_CHARS.test(name) || !isWellFormed(name)) {
    throw new DomainError('VALIDATION_FAILED', `name must be 1 to ${NAME_MAX} characters of plain text with no control characters`, { field: 'name' });
  }
  return name;
}

function parseReason(body: unknown): string {
  const v = onlyField(body, 'reason');
  if (!REASONS.includes(v)) throw new DomainError('VALIDATION_FAILED', `reason must be one of ${REASONS.join(', ')}`, { field: 'reason' });
  return v as string;
}

const encodeCursor = (at: string, id: string): string => Buffer.from(JSON.stringify([at, id])).toString('base64url');
function decodeCursor(cursor: string | undefined): [Date, string] | undefined {
  if (!cursor) return undefined;
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(v) && typeof v[0] === 'string' && !Number.isNaN(Date.parse(v[0])) && typeof v[1] === 'string' && isUuidShape(v[1])) return [new Date(v[0]), v[1]];
  } catch {
    // fall through
  }
  throw new DomainError('VALIDATION_FAILED', 'cursor is not one this API gave');
}

export function staffJoinHandlers(d: JoinDeps): Record<string, Handler> {
  const store = () => new JoinRequestStore(d.db, d.pii);

  const actor = async (req: HttpRequest): Promise<Actor> => {
    requirePrincipal(req);
    if (!(await joinOn(d))) throw joinOff();
    const { principal, staff } = await institutionStaff(req, d.staffOf);
    const institutionId = req.params['id'] ?? '';
    return { institutionId, partyId: principal.partyId, role: actorRole(staff, institutionId) };
  };

  /** The request of the path, locked. */
  const locked = async (tx: SqlClient, a: Actor, req: HttpRequest): Promise<JoinRequest> => {
    const id = req.params['requestId'] ?? '';
    const r = isUuidShape(id) ? await store().lock(tx, a.institutionId, id) : undefined;
    if (!r) throw notFound();
    return r;
  };

  const countLink = (tx: SqlClient, a: Actor, now: Date): Promise<void> => d.hourRate.checkKey(a.partyId, HOUR_CONTEXT, now, 'Too many links made in the last hour; try again later', tx);

  const audit = (tx: SqlClient, a: Actor, what: 'create' | 'renew' | 'refuse' | 'invite', reason: string, r: JoinRequest, now: Date, more: Record<string, string> = {}) =>
    d.audit.record({ actorId: a.partyId, actorRole: a.role, action: `institution.join.${what}`, subject: `institution:${a.institutionId}`, reason, payload: { requestId: r.id, memberId: r.memberId, ...more } }, now, inTx(tx));

  /**
   * Whether this key already renewed this request: its audit entry holds the key's hash, as `InstitutionAdmin.assigned` does. Read behind
   * the request's lock. No entry of a request is older than the request, whose id begins with its time, so the primary key bounds the read.
   */
  const renewedBy = async (tx: SqlClient, r: JoinRequest, keyHash: string): Promise<boolean> =>
    (await tx.query(`select 1 from audit.entry where id >= $1 and action = 'institution.join.renew' and payload->>'requestId' = $2 and payload->>'keyHash' = $3 limit 1`, [`${r.id.slice(0, 13)}-0000-0000-000000000000`, r.id, keyHash])).rowCount > 0;

  return {
    createJoinRequest: route(async (req) => {
      const a = await actor(req);
      const idempotencyKey = requireIdempotencyKey(req);
      const memberName = parseName(req.body);
      const token = newToken();
      const url = d.webLinks.joinPage(token);
      return created(
        await d.db.transaction(async (tx) => {
          await tx.query(`select pg_advisory_xact_lock(hashtextextended('join-requests:' || $1::text, 0))`, [a.institutionId]);
          const made = await store().create(tx, { institutionId: a.institutionId, memberName, createdBy: a.partyId, idempotencyKey, token }, req.now);
          if (!made.created) return linkBody(made.request);
          const live = await tx.query<{ n: number }>(`select count(*)::int as n from org.join_request where institution_id = $1 and status in ('open', 'submitted')`, [a.institutionId]);
          if (live.rows[0]!.n > MAX_LIVE) throw new DomainError('RATE_LIMITED', `At most ${MAX_LIVE} join requests can be open at once; decide or refuse some first`);
          await countLink(tx, a, req.now);
          await audit(tx, a, 'create', 'join_link_created', made.request, req.now);
          return linkBody(made.request, url);
        }),
      );
    }),

    renewJoinLink: route(async (req) => {
      const a = await actor(req);
      const keyHash = createHash('sha256').update(requireIdempotencyKey(req)).digest('hex');
      const token = newToken();
      const url = d.webLinks.joinPage(token);
      return ok(
        await d.db.transaction(async (tx) => {
          const r = await locked(tx, a, req);
          if (await renewedBy(tx, r, keyHash)) return linkBody(r);
          if (!(await store().renew(tx, a.institutionId, r.id, token, req.now))) throw new DomainError('IDEMPOTENCY_CONFLICT', 'Only an open join request has a link to renew');
          await countLink(tx, a, req.now);
          await audit(tx, a, 'renew', 'join_link_renewed', r, req.now, { keyHash });
          return linkBody((await store().lock(tx, a.institutionId, r.id))!, url);
        }),
      );
    }),

    refuseJoinRequest: route(async (req) => {
      const a = await actor(req);
      requireIdempotencyKey(req);
      const reason = parseReason(req.body);
      return ok(
        await d.db.transaction(async (tx) => {
          const r = await locked(tx, a, req);
          if (r.status !== 'refused') {
            if (!(await store().refuse(tx, a.institutionId, r.id, a.partyId, req.now))) throw new DomainError('IDEMPOTENCY_CONFLICT', `This join request is already ${r.status}`);
            await audit(tx, a, 'refuse', reason, r, req.now);
          }
          return { id: r.id, memberId: r.memberId, status: 'refused' };
        }),
      );
    }),

    inviteFromJoinRequest: route(async (req) => {
      const a = await actor(req);
      const keyHash = createHash('sha256').update(requireIdempotencyKey(req)).digest('hex');
      await requireStepUp(d.stepUp, req);
      return ok(
        await d.db.transaction(async (tx) => {
          const r = await locked(tx, a, req);
          const role = actorRole(await d.staffOf(a.partyId, tx), a.institutionId);
          const key = `join-invite:${r.id}:${keyHash}`;
          const answer = (expiresAt: Date, url?: string) => linkBody({ ...r, status: 'invited', linkExpiresAt: expiresAt }, url);
          const earlier = await inviteEndOf(tx, key);
          if (earlier) return answer(earlier);
          // An `invited` request has ended and stays as it is: only its place gets a new link.
          if (r.status !== 'invited' && !(await store().invite(tx, a.institutionId, r.id, a.partyId, req.now))) {
            throw new DomainError('IDEMPOTENCY_CONFLICT', r.status === 'submitted' ? 'This join request is past its days for a decision' : `This join request is ${r.status}`);
          }
          const { url, expiresAt } = await linkInvite(tx, d.webLinks, { memberId: r.memberId, key }, req.now);
          await countLink(tx, a, req.now);
          await audit(tx, { ...a, role }, 'invite', r.status === 'invited' ? 'join_invite_renewed' : 'join_request_invited', r, req.now);
          return answer(expiresAt, url);
        }),
      );
    }),

    listJoinRequests: route(async (req) => {
      const { institutionId } = await actor(req);
      const status = req.query['status'];
      if (status !== undefined && !(STATUSES as readonly string[]).includes(status)) throw new DomainError('VALIDATION_FAILED', `status must be one of ${STATUSES.join(', ')}`);
      const place = req.query['place'];
      if (place !== undefined && place !== 'free') throw new DomainError('VALIDATION_FAILED', 'place must be free');
      const after = decodeCursor(req.query['cursor']);
      const found = await d.db.query<ListRow>(
        `select r.id, r.member_id, m.member_name, r.status, r.created_at, r.submitted_at, r.decided_at,
                case when r.status = 'invited' then (select max(i.expires_at) from org.invite i where i.member_id = r.member_id) else r.link_expires_at end as link_expires_at
           from org.join_request r join org.member m on m.id = r.member_id
          where r.institution_id = $1 and ($2::text is null or r.status = $2) and ($3::timestamptz is null or (r.created_at, r.id) < ($3::timestamptz, $4::uuid))
            and (not $6::boolean or (m.status = 'invited' and m.member_party_id is null))
          order by r.created_at desc, r.id desc limit $5`,
        [institutionId, status ?? null, after?.[0] ?? null, after?.[1] ?? null, PAGE + 1, place === 'free'],
      );
      const rows = found.rows.slice(0, PAGE);
      const items = [];
      for (const r of rows) {
        // Undefined too when the request ended since the page was read: what the person gave is gone by then.
        const given = r.status === 'submitted' ? await store().details(d.db, institutionId, r.id) : undefined;
        items.push({
          id: r.id,
          memberId: r.member_id,
          name: r.member_name,
          status: r.status,
          createdAt: iso(r.created_at),
          expiresAt: iso(r.link_expires_at),
          ...(r.submitted_at ? { submittedAt: iso(r.submitted_at) } : {}),
          ...(r.decided_at ? { decidedAt: iso(r.decided_at) } : {}),
          ...(given ? { given: { firstName: given.firstName, lastName: given.lastName, phoneLast4: given.phone.slice(-4), category: given.category } } : {}),
        });
      }
      const last = rows.at(-1);
      return ok({ items, ...(found.rows.length > PAGE && last ? { nextCursor: encodeCursor(iso(last.created_at), last.id) } : {}) });
    }),
  };
}
