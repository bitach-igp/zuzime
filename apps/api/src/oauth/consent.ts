// The member's consent (T-1015, REQ-AGT-010, REQ-AGT-008, ADR-009). The consent screen (T-1017) reads a stored
// authorization request (T-1014) and the member decides:
// - approve, after a fresh passkey step-up, with the scopes they kept (a subset of those asked). That creates the
//   grant, or replaces the scopes of their active grant for that client, so the grants screen shows one row per
//   assistant. It answers the client's redirect URI with a one-time code, valid 60 seconds and stored only as a
//   hash, plus the state and the issuer (RFC 9207). The grant and its `agent.grant.approve` audit row are one
//   transaction (T-2030), and the row's reason is our own text.
// - deny, which answers the redirect URI with access_denied.
// The first member to open a request claims it, so a forwarded link is not someone else's to approve. A request
// is decided once: a second tap finds it decided. While staff block a client (T-1873) its requests are neither shown nor
// approved; they can still be denied.
import { randomBytes } from 'node:crypto';
import { sha256Buf } from '../crypto/hash.ts';
import { DomainError, isUuidShape, uuidv7 } from '@zuz/domain';
import { SCOPES, type ScopeTier } from '@zuz/ports';
import type { AuditService } from '../audit/service.ts';
import { assertNotRestricted } from '../auth/recovery.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import { requireStepUp, type StepUpService } from '../auth/step-up.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { showable } from '../mcp/cimd.ts';
import { ok, requirePrincipal, route, type Handler, type Principal } from '../http.ts';
import { MCP_FLAG, type OAuthConfig } from './authorize.ts';

export const CODE_TTL_MS = 60_000;

export const codeHash = sha256Buf;

export interface ConsentView {
  id: string;
  /** `name` and `uri` are the client's own words from its metadata document, shown as text; `host` is where that document was read from. */
  client: { id: string; name: string; uri?: string; host: string };
  scopes: { scope: string; tier: ScopeTier }[];
  expiresAt: string;
}

interface RequestRow {
  id: string;
  client_id: string;
  client_name: string;
  client_uri: string | null;
  redirect_uri: string;
  scopes: string[];
  state: string;
  status: string;
  party_id: string | null;
  expires_at: string | Date;
  client_status: string;
}

const inTx = (tx: SqlClient): Database => ({ query: tx.query.bind(tx), transaction: async (fn) => fn(tx) });
/** Ours, never the client's: the client is named by its id in the row's payload. */
const APPROVE_REASON = 'Approved an assistant';

const clientBlocked = () => new DomainError('AGENT_NOT_ALLOWED', 'This assistant is blocked, so it cannot be connected');

/** T-1971: a request stored before the bounds on an assistant's name and address is not shown or approved outside them; it can be denied. */
function mustBeShowable(r: RequestRow): void {
  if (!showable({ client_name: r.client_name, ...(r.client_uri === null ? {} : { client_uri: r.client_uri }) })) throw new DomainError('AGENT_NOT_ALLOWED', "This assistant's published details cannot be shown, so it cannot be connected");
}

export class ConsentService {
  private readonly db: Database;
  private readonly audit: AuditService;
  private readonly cfg: Pick<OAuthConfig, 'issuer'>;
  private readonly identity: Pick<IdentityRepository, 'withTransaction'>;
  /** `identity` keeps its tables in `db`: an approval is one transaction over both. */
  constructor(db: Database, audit: AuditService, cfg: Pick<OAuthConfig, 'issuer'>, identity: Pick<IdentityRepository, 'withTransaction'>) {
    this.identity = identity;
    this.db = db;
    this.audit = audit;
    this.cfg = cfg;
  }

  async view(id: string, partyId: string, now: Date): Promise<ConsentView> {
    const r = await this.open(id, partyId, now);
    if (r.client_status !== 'active') throw clientBlocked();
    mustBeShowable(r);
    return { id: r.id, client: { id: r.client_id, name: r.client_name, ...(r.client_uri ? { uri: r.client_uri } : {}), host: new URL(r.client_id).host }, scopes: r.scopes.map((scope) => ({ scope, tier: SCOPES[scope]! })), expiresAt: new Date(r.expires_at).toISOString() };
  }

  async approve(id: string, member: Pick<Principal, 'partyId' | 'sessionId'>, kept: unknown, now: Date): Promise<{ redirect: string }> {
    const { partyId, sessionId } = member;
    const r = await this.open(id, partyId, now);
    mustBeShowable(r);
    const scopes = Array.isArray(kept) ? [...new Set(kept.filter((s): s is string => typeof s === 'string'))] : [];
    if (!scopes.length || !scopes.every((s) => r.scopes.includes(s))) throw new DomainError('VALIDATION_FAILED', 'Keep one or more of the scopes the assistant asked for', { asked: r.scopes });
    const code = randomBytes(32).toString('base64url');
    const write = async (tx: SqlClient): Promise<void> => {
      // The client row first, shared until the commit (T-1873): a block commits either before this read, which then refuses, or
      // after the grant, which it then ends.
      const client = await tx.query<{ status: string }>('select status from agent.client where client_id = $1 for share', [r.client_id]);
      if (client.rows[0]?.status !== 'active') throw clientBlocked();
      // One statement (T-2251): the database holds one active grant for a member and a client, so this inserts it or replaces the
      // scopes of the active one, after any other write of that pair has committed or rolled back.
      const granted = await tx.query<{ id: string }>(
        `insert into agent.grant (id, client_id, party_id, scopes, status, created_at) values ($1, $2, $3, $4, 'active', $5)
          on conflict (party_id, client_id) where status = 'active' do update set scopes = excluded.scopes returning id`,
        [uuidv7(now), r.client_id, partyId, scopes, now],
      );
      const gid = granted.rows[0]!.id;
      const done = await tx.query(
        `update agent.authorization_request set status = 'approved', party_id = $2, grant_id = $3, scopes = $4, code_hash = $5, code_expires_at = $6, decided_at = $7
          where id = $1 and status = 'pending' and expires_at > $7`,
        [id, partyId, gid, scopes, codeHash(code), new Date(now.getTime() + CODE_TTL_MS), now],
      );
      if (!done.rowCount) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This request was already decided');
      // Last (T-2030): the grant and its row commit together, and the audit chain's lock comes after the rows' locks.
      await this.audit.record({ actorId: partyId, actorRole: 'member', action: 'agent.grant.approve', subject: partyId, reason: APPROVE_REASON, payload: { grantId: gid, clientId: r.client_id, scopes } }, now, inTx(tx));
    };
    // The account row first, shared until the commit (T-1889): a closure or a recovery commits either before these reads or after the
    // grant. What the handler checked is read again under it, with the handler's answers.
    await this.identity.withTransaction(async (account, sql) => {
      const user = await account.shareUser(partyId);
      if (!user || user.status === 'closed') throw new DomainError('UNAUTHENTICATED', 'Account unavailable');
      const session = await account.findSession(sessionId);
      if (!session || session.revokedAt) throw new DomainError('UNAUTHENTICATED', 'Session ended');
      const hold = await account.getRestriction(partyId);
      assertNotRestricted(hold ? { restrictedUntil: hold.until } : {}, 'agent_grant', now);
      // In memory the identity repository has no SQL client, so the grant takes a transaction of its own.
      return sql ? write(sql) : this.db.transaction(write);
    });
    return { redirect: this.back(r, { code }) };
  }

  async deny(id: string, partyId: string, now: Date): Promise<{ redirect: string }> {
    const r = await this.open(id, partyId, now);
    const done = await this.db.query(`update agent.authorization_request set status = 'denied', party_id = $2, decided_at = $3 where id = $1 and status = 'pending'`, [id, partyId, now]);
    if (!done.rowCount) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This request was already decided');
    return { redirect: this.back(r, { error: 'access_denied' }) };
  }

  /** A pending, unexpired request this member may decide; the first member to open it claims it. */
  private async open(id: string, partyId: string, now: Date): Promise<RequestRow> {
    if (!isUuidShape(id)) throw new DomainError('NOT_FOUND', 'No such request');
    await this.db.query(`update agent.authorization_request set party_id = $2 where id = $1 and party_id is null and status = 'pending'`, [id, partyId]);
    const r = (
      await this.db.query<RequestRow>(
        `select r.id, r.client_id, c.name as client_name, c.metadata->>'client_uri' as client_uri, r.redirect_uri, r.scopes, r.state, r.status, r.party_id, r.expires_at, c.status as client_status
           from agent.authorization_request r join agent.client c on c.client_id = r.client_id where r.id = $1`,
        [id],
      )
    ).rows[0];
    if (!r || r.party_id !== partyId) throw new DomainError('NOT_FOUND', 'No such request');
    if (r.status !== 'pending') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This request was already decided');
    if (new Date(r.expires_at) <= now) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This request has expired; ask the assistant to start again');
    return r;
  }

  private back(r: RequestRow, add: Record<string, string>): string {
    const u = new URL(r.redirect_uri);
    for (const [k, v] of Object.entries(add)) u.searchParams.set(k, v);
    u.searchParams.set('state', r.state);
    u.searchParams.set('iss', this.cfg.issuer.replace(/\/$/, ''));
    return u.href;
  }
}

/** The member app's three calls, under the member's bearer and `mcp.enabled`; approving needs a fresh step-up and is held for 24 h after a recovery (REQ-AUTH-003). */
export function consentHandlers(d: { consent: ConsentService; stepUp: StepUpService; flags: FeatureFlags }): Record<'getAgentConsent' | 'approveAgentConsent' | 'denyAgentConsent', Handler> {
  const gate = async () => {
    if (!(await d.flags.isOn(MCP_FLAG))) throw new DomainError('FEATURE_OFF', 'Assistant access is not enabled');
  };
  return {
    getAgentConsent: route(async (req) => {
      const p = requirePrincipal(req);
      await gate();
      return ok(await d.consent.view(req.params['id'] ?? '', p.partyId, req.now));
    }),
    approveAgentConsent: route(async (req) => {
      const p = requirePrincipal(req);
      await gate();
      await requireStepUp(d.stepUp, req);
      assertNotRestricted(p, 'agent_grant', req.now);
      const b = (req.body ?? {}) as { scopes?: unknown };
      return ok(await d.consent.approve(req.params['id'] ?? '', p, b.scopes, req.now));
    }),
    denyAgentConsent: route(async (req) => {
      const p = requirePrincipal(req);
      await gate();
      return ok(await d.consent.deny(req.params['id'] ?? '', p.partyId, req.now));
    }),
  };
}
