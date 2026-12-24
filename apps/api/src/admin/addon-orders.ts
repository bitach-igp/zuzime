// Staff reads of the market's add-on orders (T-1839, REQ-MKT-001, REQ-ADM-005): a filtered list, and one order with its history. The member
// is named by party id alone; the 360 page is where staff look one up. An answer is built field by field, and the query takes the last four
// digits of the ICCID out of `fulfilment` and nothing else, so the activation data is never read here. No flag applies: a paid order is
// looked after whatever is on sale. The one-order read also answers the open proposal to settle it (T-1840), which the second finance
// member reads before deciding: its fields are taken from the request by name, never the sealed one.
import { DomainError, isUuidShape, money, toWire, type Currency } from '@zuz/domain';
import type { Market } from '@zuz/ports';
import { ADDON_FULFILMENT_UNKNOWN_CASE, ADDON_REFUND_CLOSED_CASE, type OrderState } from '../addons/orders.ts';
import type { Database } from '../db.ts';
import { ok, route, type Handler, type Principal } from '../http.ts';
import { refOf } from '../ops/external-ref.ts';
import { ADDON_RESOLUTION_KIND } from './addon-resolution.ts';
import { getMarker } from '../ops/workflow-marker.ts';
import { requireStaff } from './staff-token.ts';

const PAGE = 50;
const READERS = ['support', 'ops', 'finance'] as const;
const STATES: readonly string[] = ['created', 'charged', 'fulfilling', 'fulfilled', 'failed', 'refunded'] satisfies OrderState[];
const KINDS: readonly string[] = ['esim', 'insurance', 'concierge'];
/** The marker the worker's eSIM fulfilment writes before it asks the vendor (apps/worker/src/addons/fulfil.ts). */
const PURCHASE_ATTEMPT = 'addon_purchase_attempt';

interface Row {
  id: string;
  member_party_id: string;
  sku: string;
  kind: string;
  provider: string;
  quantity: number;
  state: OrderState;
  cost_minor: string;
  price_minor: string;
  credit_minor: string;
  currency: Currency;
  iccid_last4: string | null;
  charge_journal_id: string | null;
  refund_journal_id: string | null;
  failure_code: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

const SELECT = `select id::text as id, member_party_id::text as member_party_id, sku, kind, provider, quantity, state,
       cost_minor::text as cost_minor, price_minor::text as price_minor, credit_minor::text as credit_minor, currency,
       substring(fulfilment->>'iccid' from '[0-9]{4}$') as iccid_last4,
       charge_journal_id::text as charge_journal_id, refund_journal_id::text as refund_journal_id, failure_code, created_at, updated_at
  from addons.addon_order`;

const iso = (at: string | Date): string => new Date(at).toISOString();

/** The page's position: the last row's time and id, so orders made in one millisecond never repeat or drop. */
interface Place {
  at: string;
  id: string;
}
const encodeCursor = (p: Place): string => Buffer.from(JSON.stringify(p)).toString('base64url');
function decodeCursor(raw: string | undefined): Place | undefined {
  if (!raw) return undefined;
  try {
    const { at, id } = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { at?: unknown; id?: unknown };
    // The shapes `encodeCursor` is given: an ISO instant with a four-digit year and a uuid.
    if (typeof at === 'string' && typeof id === 'string' && /^[1-9]\d{3}-/.test(at) && iso(at) === at && isUuidShape(id)) return { at, id };
  } catch {
    // fall through
  }
  throw new DomainError('VALIDATION_FAILED', 'cursor is not one this API gave');
}

/** `cost` is for finance alone. */
function toSummary(r: Row, p: Principal) {
  return {
    id: r.id,
    memberPartyId: r.member_party_id,
    sku: r.sku,
    kind: r.kind,
    provider: r.provider,
    quantity: r.quantity,
    state: r.state,
    price: toWire(money(BigInt(r.price_minor), r.currency)),
    creditApplied: toWire(money(BigInt(r.credit_minor), r.currency)),
    ...(p.roles.includes('finance') ? { cost: toWire(money(BigInt(r.cost_minor), r.currency)) } : {}),
    ...(r.iccid_last4 ? { iccidLast4: r.iccid_last4 } : {}),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export interface AddonOrderFilter {
  state?: string | undefined;
  kind?: string | undefined;
  memberPartyId?: string | undefined;
  cursor?: string | undefined;
}

export class AdminAddonOrderReads {
  private readonly db: Database;
  private readonly market: Market;
  constructor(db: Database, market: Market) {
    this.db = db;
    this.market = market;
  }

  /** This market's orders, newest first; the filters combine. */
  async list(filter: AddonOrderFilter, p: Principal) {
    if (filter.state !== undefined && !STATES.includes(filter.state)) throw new DomainError('VALIDATION_FAILED', `state must be one of: ${STATES.join(', ')}`);
    if (filter.kind !== undefined && !KINDS.includes(filter.kind)) throw new DomainError('VALIDATION_FAILED', `kind must be one of: ${KINDS.join(', ')}`);
    if (filter.memberPartyId !== undefined && !isUuidShape(filter.memberPartyId)) throw new DomainError('VALIDATION_FAILED', 'memberPartyId must be a party id');
    const after = decodeCursor(filter.cursor);
    const r = await this.db.query<Row>(
      `${SELECT}
        where market = $1 and ($2::text is null or state = $2) and ($3::text is null or kind = $3) and ($4::uuid is null or member_party_id = $4)
          and ($5::timestamptz is null or (created_at, addon_order.id) < ($5::timestamptz, $6::uuid))
        order by created_at desc, addon_order.id desc limit ${PAGE + 1}`,
      [this.market, filter.state ?? null, filter.kind ?? null, filter.memberPartyId ?? null, after?.at ?? null, after?.id ?? null],
    );
    const items = r.rows.slice(0, PAGE).map((row) => toSummary(row, p));
    const last = r.rows.length > PAGE ? items.at(-1) : undefined;
    return { items, ...(last ? { nextCursor: encodeCursor({ at: last.createdAt, id: last.id }) } : {}) };
  }

  /** One of this market's orders. Another market's, an unknown id and a malformed one are the same NOT_FOUND. */
  async get(id: string, p: Principal, now: Date) {
    const r = isUuidShape(id) ? (await this.db.query<Row>(`${SELECT} where addon_order.id = $1 and market = $2`, [id, this.market])).rows[0] : undefined;
    if (!r) throw new DomainError('NOT_FOUND', 'Order not found');
    const events = await this.db.query<{ from_state: OrderState | null; to_state: OrderState; reason: string | null; at: string | Date }>(
      'select from_state, to_state, reason, at from addons.addon_order_event where order_id = $1 order by addon_order_event.id',
      [r.id],
    );
    const attemptedAt = await getMarker(this.db, PURCHASE_ATTEMPT, r.id);
    // The newest of the order's cases that is not decided yet.
    const open = await this.db.query<{ id: string }>(
      `select id::text as id from ops.case where dedupe_key = any($1::text[]) and status in ('open', 'investigating') order by opened_at desc, ops.case.id desc limit 1`,
      [[ADDON_FULFILMENT_UNKNOWN_CASE, ADDON_REFUND_CLOSED_CASE].map((kind) => `${kind}:${r.id}`)],
    );
    // The vendor's own list is searched by its order id, by ops and finance.
    const searches = p.roles.includes('ops') || p.roles.includes('finance');
    const vendorOrderId = searches ? await refOf(this.db, 'addon_order', r.id, r.provider) : undefined;
    const proposal = await this.openProposal(r.id, searches, now);
    return {
      ...toSummary(r, p),
      events: events.rows.map((e) => ({ ...(e.from_state ? { from: e.from_state } : {}), to: e.to_state, ...(e.reason ? { reason: e.reason } : {}), at: iso(e.at) })),
      ...(r.charge_journal_id ? { chargeJournalId: r.charge_journal_id } : {}),
      ...(r.refund_journal_id ? { refundJournalId: r.refund_journal_id } : {}),
      ...(r.failure_code ? { failureCode: r.failure_code } : {}),
      ...(attemptedAt ? { attemptedAt } : {}),
      ...(open.rows[0] ? { caseId: open.rows[0].id } : {}),
      ...(vendorOrderId ? { vendorOrderId } : {}),
      ...(proposal ? { proposal } : {}),
    };
  }

  /** The proposal waiting for its second finance member, while it is in time. */
  private async openProposal(orderId: string, searches: boolean, now: Date) {
    const x = (
      await this.db.query<{ id: string; outcome: string; note: string; vendor_order_id: string | null; iccid_last4: string | null; requested_by: string; created_at: string | Date; expires_at: string | Date }>(
        `select id::text as id, payload->>'outcome' as outcome, payload->>'note' as note, payload->>'vendorOrderId' as vendor_order_id,
                payload->>'iccidLast4' as iccid_last4, requested_by::text as requested_by, created_at, expires_at
           from ops.approval_request
          where kind = $1 and payload->>'orderId' = $2 and status in ('pending', 'awaiting_second_approval') and expires_at > $3`,
        [ADDON_RESOLUTION_KIND, orderId, now],
      )
    ).rows[0];
    if (!x) return undefined;
    return {
      id: x.id,
      outcome: x.outcome,
      // The note is free text and may quote the vendor's order id, so it goes to the roles that id goes to.
      ...(searches ? { note: x.note, ...(x.vendor_order_id ? { vendorOrderId: x.vendor_order_id } : {}) } : {}),
      ...(x.iccid_last4 ? { iccidLast4: x.iccid_last4 } : {}),
      requestedBy: x.requested_by,
      requestedAt: iso(x.created_at),
      expiresAt: iso(x.expires_at),
    };
  }
}

/** /admin/addon-orders (T-1839). */
export function adminAddonOrderHandlers(reads: AdminAddonOrderReads): Record<string, Handler> {
  return {
    listAdminAddonOrders: route(async (req) => {
      const p = requireStaff(req, ...READERS);
      const { state, kind, memberPartyId, cursor } = req.query;
      return ok(await reads.list({ state, kind, memberPartyId, cursor }, p));
    }),
    getAdminAddonOrder: route(async (req) => {
      const p = requireStaff(req, ...READERS);
      return ok(await reads.get(req.params['id'] ?? '', p, req.now));
    }),
  };
}
