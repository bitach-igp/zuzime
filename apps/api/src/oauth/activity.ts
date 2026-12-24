// T-1877 (REQ-AGT-008, REQ-AGT-009): what an assistant did under one grant: each call's tool, outcome and time, newest first, 90
// days back. A call's arguments and results are not recorded. A tool name outside the catalogue is text the assistant sent: it is
// answered as `unknown`. A read writes nothing and no flag gates it.
import { DomainError, isUuidShape } from '@zuz/domain';
import type { Database } from '../db.ts';
import { iso } from '../dates.ts';
import { ok, requirePrincipal, route, type Handler } from '../http.ts';
import { toolByName } from '../mcp/tools/registry.ts';

const PAGE = 50;
const PAGE_MAX = 100;
const KEPT_MS = 90 * 86_400_000;

export interface ActivityItem {
  /** A name of the tool catalogue, or `unknown`. */
  tool: string;
  outcome: 'done' | 'refused' | 'limited' | 'failed';
  at: string;
}

export interface ActivityPage {
  items: ActivityItem[];
  nextCursor?: string;
}

const outcomeOf = (status: number): ActivityItem['outcome'] => (status === 200 ? 'done' : status === 403 || status === 404 ? 'refused' : status === 429 ? 'limited' : 'failed');

/** The page's position: the last row's time and id, so calls of one instant never repeat or drop. */
interface Place {
  at: string;
  id: string;
}
const encodeCursor = (p: Place): string => Buffer.from(`${p.at}|${p.id}`).toString('base64url');

/** Exactly what `encodeCursor` writes: an ISO instant in the years 1000 to 9999 and a row id that fits the column. */
function decodeCursor(raw: string | undefined): Place | undefined {
  if (raw === undefined) return undefined;
  const m = /^([1-9]\d{3}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)\|([1-9]\d{0,17})$/.exec(Buffer.from(raw, 'base64url').toString('utf8'));
  const p = m ? { at: m[1]!, id: m[2]! } : undefined;
  const when = new Date(p?.at ?? '');
  if (!p || Number.isNaN(when.getTime()) || when.toISOString() !== p.at || encodeCursor(p) !== raw) throw new DomainError('VALIDATION_FAILED', 'cursor is not one this API gave');
  return p;
}

function limitOf(raw: string | undefined): number {
  if (raw === undefined) return PAGE;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > PAGE_MAX) throw new DomainError('VALIDATION_FAILED', `limit must be a whole number from 1 to ${PAGE_MAX}`);
  return n;
}

/** The calls of the party's grant, active or revoked. A grant that is not that party's is NOT_FOUND. */
export async function grantActivity(db: Database, partyId: string, grantId: string, query: Record<string, string>, now: Date): Promise<ActivityPage> {
  const after = decodeCursor(query['cursor']);
  const limit = limitOf(query['limit']);
  const owned = isUuidShape(grantId) && isUuidShape(partyId) ? (await db.query('select 1 from agent.grant where id = $1 and party_id = $2', [grantId, partyId])).rows.length : 0;
  if (!owned) throw new DomainError('NOT_FOUND', 'Grant not found');
  const r = await db.query<{ id: string; tool: string; status: number; at: string | Date }>(
    `select c.id::text as id, c.tool, c.status, c.at from agent.call c
      where c.grant_id = $1 and c.at >= $2 and ($3::timestamptz is null or (c.at, c.id) < ($3::timestamptz, $4::bigint))
      order by c.at desc, c.id desc
      limit $5`,
    [grantId, new Date(now.getTime() - KEPT_MS), after?.at ?? null, after?.id ?? null, limit + 1],
  );
  const rows = r.rows.slice(0, limit);
  const last = rows.at(-1);
  return {
    items: rows.map((c) => ({ tool: toolByName(c.tool)?.name ?? 'unknown', outcome: outcomeOf(c.status), at: iso(c.at) })),
    ...(r.rows.length > limit && last ? { nextCursor: encodeCursor({ at: iso(last.at), id: last.id }) } : {}),
  };
}

/** The member reads their own grants only: the party is the token's. */
export function memberActivityHandlers(db: Database): Record<'listAgentGrantActivity', Handler> {
  return {
    listAgentGrantActivity: route(async (req) => {
      const { partyId } = requirePrincipal(req);
      return ok(await grantActivity(db, partyId, req.params['id'] ?? '', req.query, req.now));
    }),
  };
}
