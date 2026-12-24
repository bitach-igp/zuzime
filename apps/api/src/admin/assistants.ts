// Assistant clients for staff (T-1873, REQ-AGT-003, REQ-AGT-008, REQ-ADM-001): the registered clients as a list, and block or
// unblock one. A block is one transaction: the client row, every active grant of that client, the audit row. Lock order: client
// row, grants, audit chain. A member's approval takes the client row (shared) before the grant, so the two cannot pass each
// other. An unblock gives no grant back: a member connects again through the consent screen. The list and these two name no member.
// Staff also end one member's grant (T-1874, REQ-AGT-009): `oauth/grants.ts` writes it and its audit row.
// Staff read what one member's grant did (T-1877): the member's own page, from `oauth/activity.ts`.
import { DomainError, isUuidShape } from '@zuz/domain';
import type { AuditService } from '../audit/service.ts';
import type { Database, SqlClient } from '../db.ts';
import { iso } from '../dates.ts';
import { ok, requireIdempotencyKey, route, type Handler, type HttpRequest } from '../http.ts';
import type { CimdRegistry } from '../mcp/cimd.ts';
import { grantActivity, type ActivityPage } from '../oauth/activity.ts';
import { revokeGrant } from '../oauth/grants.ts';
import { requireStaff, staffActor } from './staff-token.ts';

const READ_ROLES = ['support', 'ops', 'finance', 'compliance', 'admin'] as const;
const WRITE_ROLES = ['compliance', 'admin'] as const;
const STATUSES = ['active', 'blocked'] as const;
export type ClientStatus = (typeof STATUSES)[number];
const LIST_MAX = 200;
const MAX_REASON = 500;
const MAX_CLIENT_ID = 2048;
const HOUR_MS = 3_600_000;

export interface AssistantClient {
  /** The client's metadata URL. */
  clientId: string;
  /** The client's own words: shown as text, never followed. */
  clientName: string;
  status: ClientStatus;
  blockedReason?: string;
  activeGrants: number;
  lastUsedAt?: string;
  /** Tool calls in the last hour through the client's grants, refusals included. */
  calls: number;
  /** Those answered 429. */
  rateLimited: number;
}

interface Row {
  client_id: string;
  name: string;
  status: ClientStatus;
  blocked_reason: string | null;
  active_grants: number;
  last_used_at: string | Date | null;
  calls: number;
  rate_limited: number;
}

interface Actor {
  partyId: string;
  role: string;
}

/** The audit service wants a Database; inside a transaction the client is the transaction. */
const inTx = (tx: SqlClient): Database => ({ query: tx.query.bind(tx), transaction: async (fn) => fn(tx) });

export class AssistantClientAdmin {
  private readonly db: Database;
  private readonly cimd: Pick<CimdRegistry, 'block' | 'unblock'>;
  private readonly audit: AuditService;
  constructor(db: Database, cimd: Pick<CimdRegistry, 'block' | 'unblock'>, audit: AuditService) {
    this.db = db;
    this.cimd = cimd;
    this.audit = audit;
  }

  /** Blocked ones first, then by last use, at most 200. The calls are counted for the listed clients only, through their grants. */
  async list(now: Date, only: { status?: ClientStatus; clientId?: string } = {}): Promise<AssistantClient[]> {
    const r = await this.db.query<Row>(
      `with listed as (
         select c.client_id, c.name, c.status, c.blocked_reason, u.active_grants, u.last_used_at
           from agent.client c
          cross join lateral (select count(*) filter (where g.status = 'active')::int as active_grants, max(g.last_used_at) as last_used_at from agent.grant g where g.client_id = c.client_id) u
          where ($2::text is null or c.status = $2) and ($3::text is null or c.client_id = $3)
          order by (c.status = 'blocked') desc, u.last_used_at desc nulls last, c.client_id
          limit ${LIST_MAX}
       )
       select l.*, h.calls, h.rate_limited from listed l
        cross join lateral (select count(*)::int as calls, count(*) filter (where a.status = 429)::int as rate_limited
          from agent.grant g join agent.call a on a.grant_id = g.id and a.at > $1 where g.client_id = l.client_id) h
        order by (l.status = 'blocked') desc, l.last_used_at desc nulls last, l.client_id`,
      [new Date(now.getTime() - HOUR_MS), only.status ?? null, only.clientId ?? null],
    );
    return r.rows.map((c) => ({
      clientId: c.client_id,
      clientName: c.name,
      status: c.status,
      ...(c.blocked_reason === null ? {} : { blockedReason: c.blocked_reason }),
      activeGrants: c.active_grants,
      ...(c.last_used_at === null ? {} : { lastUsedAt: iso(c.last_used_at) }),
      calls: c.calls,
      rateLimited: c.rate_limited,
    }));
  }

  /** Blocks the client and ends its grants; a blocked one is answered as it is. */
  async block(clientId: string, reason: string, by: Actor, now: Date): Promise<AssistantClient> {
    await this.db.transaction(async (tx) => {
      if ((await this.lock(tx, clientId)) === 'blocked') return;
      await this.cimd.block(tx, clientId, reason);
      const ended = await tx.query(`update agent.grant set status = 'revoked', revoked_at = $2 where client_id = $1 and status = 'active' returning id`, [clientId, now]);
      await this.audit.record({ actorId: by.partyId, actorRole: by.role, action: 'agent.client.block', subject: clientId, reason, payload: { grantsEnded: ended.rows.length } }, now, inTx(tx));
    });
    return this.one(clientId, now);
  }

  /** Sets the client active again; its ended grants stay ended. An active one is answered as it is. */
  async unblock(clientId: string, reason: string, by: Actor, now: Date): Promise<AssistantClient> {
    await this.db.transaction(async (tx) => {
      if ((await this.lock(tx, clientId)) === 'active') return;
      await this.cimd.unblock(tx, clientId);
      await this.audit.record({ actorId: by.partyId, actorRole: by.role, action: 'agent.client.unblock', subject: clientId, reason }, now, inTx(tx));
    });
    return this.one(clientId, now);
  }

  /** Ends one member's grant; an already revoked one is answered with its first `revokedAt`, and another member's is NOT_FOUND. */
  async revokeGrant(partyId: string, grantId: string, reason: string, by: Actor, now: Date): Promise<{ id: string; revokedAt: string }> {
    await revokeGrant(this.db, this.audit, { grantId, partyId, by, reason }, now);
    const r =
      isUuidShape(grantId) && isUuidShape(partyId)
        ? await this.db.query<{ id: string; revoked_at: string | Date }>(`select id, revoked_at from agent.grant where id = $1 and party_id = $2`, [grantId, partyId])
        : undefined;
    const g = r?.rows[0];
    if (!g) throw new DomainError('NOT_FOUND', 'Grant not found');
    return { id: g.id, revokedAt: iso(g.revoked_at) };
  }

  /** The calls of one member's grant, as the member reads them; another member's grant is NOT_FOUND. */
  activity(partyId: string, grantId: string, query: Record<string, string>, now: Date): Promise<ActivityPage> {
    return grantActivity(this.db, partyId, grantId, query, now);
  }

  /** The client row, held until the commit. */
  private async lock(tx: SqlClient, clientId: string): Promise<ClientStatus> {
    const r = await tx.query<{ status: ClientStatus }>('select status from agent.client where client_id = $1 for update', [clientId]);
    if (!r.rows[0]) throw new DomainError('NOT_FOUND', 'No such assistant client');
    return r.rows[0].status;
  }

  private async one(clientId: string, now: Date): Promise<AssistantClient> {
    return (await this.list(now, { clientId }))[0]!;
  }
}

/** Every write here takes a key and the staff member's reason. */
function reasonOf(req: HttpRequest): string {
  requireIdempotencyKey(req);
  const b = (req.body ?? {}) as { reason?: unknown };
  const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
  if (!reason || reason.length > MAX_REASON) throw new DomainError('VALIDATION_FAILED', `reason must be 1 to ${MAX_REASON} characters`);
  return reason;
}

/** The body of a block or an unblock: the client id is a URL, so it travels here and not in the path. */
function decision(req: HttpRequest): { clientId: string; reason: string } {
  const reason = reasonOf(req);
  const b = (req.body ?? {}) as { clientId?: unknown };
  const clientId = typeof b.clientId === 'string' ? b.clientId : '';
  if (!clientId || clientId.length > MAX_CLIENT_ID) throw new DomainError('VALIDATION_FAILED', 'clientId is required');
  return { clientId, reason };
}

/** Staff only. The writes are also in STAFF_STEP_UP_OPS; no flag gates them, so staff can block or revoke whatever `mcp.enabled` says. */
export function assistantClientHandlers(admin: AssistantClientAdmin): Record<'listAdminAssistantClients' | 'blockAdminAssistantClient' | 'unblockAdminAssistantClient' | 'listAdminAgentGrantActivity' | 'revokeAdminAgentGrant', Handler> {
  return {
    listAdminAssistantClients: route(async (req) => {
      requireStaff(req, ...READ_ROLES);
      const status = req.query['status'];
      if (status !== undefined && !STATUSES.includes(status as ClientStatus)) throw new DomainError('VALIDATION_FAILED', `status must be one of ${STATUSES.join(', ')}`);
      return ok({ items: await admin.list(req.now, status === undefined ? {} : { status: status as ClientStatus }) });
    }),
    blockAdminAssistantClient: route(async (req) => {
      const p = requireStaff(req, ...WRITE_ROLES);
      const { clientId, reason } = decision(req);
      return ok(await admin.block(clientId, reason, staffActor(p), req.now));
    }),
    unblockAdminAssistantClient: route(async (req) => {
      const p = requireStaff(req, ...WRITE_ROLES);
      const { clientId, reason } = decision(req);
      return ok(await admin.unblock(clientId, reason, staffActor(p), req.now));
    }),
    listAdminAgentGrantActivity: route(async (req) => {
      requireStaff(req, ...READ_ROLES);
      return ok(await admin.activity(req.params['id'] ?? '', req.params['grantId'] ?? '', req.query, req.now));
    }),
    revokeAdminAgentGrant: route(async (req) => {
      const p = requireStaff(req, ...WRITE_ROLES);
      return ok(await admin.revokeGrant(req.params['id'] ?? '', req.params['grantId'] ?? '', reasonOf(req), staffActor(p), req.now));
    }),
  };
}
