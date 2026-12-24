// A member's reads of their own add-on orders (T-1834, REQ-MKT-001, REQ-ESIM-001). Every query names the member, so an order is answered to
// its member alone. The answer is built field by field: a column, or a field of `fulfilment`, that is not named here is never answered.
// The activation data is answered by the one-order read of a fulfilled eSIM, and by nothing else here. No flag applies: a member sees what
// they paid for, whatever is on sale.
import { DomainError, isUuidShape, money, toWire, type Currency } from '@zuz/domain';
import type { Database } from '../db.ts';
import type { OrderState } from './orders.ts';

const PAGE = 20;
const KINDS: readonly string[] = ['esim', 'insurance', 'concierge'];

interface Row {
  id: string;
  sku: string;
  kind: string;
  title: string;
  state: OrderState;
  price_minor: string;
  credit_minor: string;
  currency: Currency;
  fulfilment: Record<string, unknown> | null;
  created_at: string | Date;
  updated_at: string | Date;
  refunded_at: string | Date | null;
  charge_posted: boolean;
}

const SELECT = `select o.id, o.sku, o.kind, c.title, o.state, o.price_minor::text as price_minor, o.credit_minor::text as credit_minor, o.currency, o.fulfilment, o.created_at, o.updated_at,
       (select max(e.at) from addons.addon_order_event e where e.order_id = o.id and e.to_state = 'refunded') as refunded_at,
       exists (select 1 from ledger.journal j where j.idempotency_key = 'addon:' || o.id || ':charge') as charge_posted
  from addons.addon_order o join addons.catalogue_item c on c.sku = o.sku`;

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

/** What the usage poll writes beside the activation data; answered whole or not at all. */
function usageOf(f: Record<string, unknown>) {
  const { usedMb, totalMb, leftPct, expiresAt, polledAt } = f;
  if (typeof usedMb !== 'number' || typeof totalMb !== 'number' || typeof leftPct !== 'number' || typeof expiresAt !== 'string' || typeof polledAt !== 'string') return undefined;
  return { usedMb, totalMb, leftPct, expiresAt, polledAt };
}

function activationOf(f: Record<string, unknown>) {
  const { iccid, lpa, installUrl } = f;
  return { ...(typeof iccid === 'string' ? { iccid } : {}), ...(typeof lpa === 'string' ? { lpa } : {}), ...(typeof installUrl === 'string' ? { installUrl } : {}) };
}

function toSummary(r: Row) {
  const usage = r.fulfilment ? usageOf(r.fulfilment) : undefined;
  return {
    id: r.id,
    sku: r.sku,
    kind: r.kind,
    title: r.title,
    state: r.state,
    price: toWire(money(BigInt(r.price_minor), r.currency)),
    creditApplied: toWire(money(BigInt(r.credit_minor), r.currency)),
    // The price is what the order asks; "charged" is what left the wallet, which the ledger's charge journal alone says (T-1836).
    ...(r.charge_posted && BigInt(r.price_minor) > 0n ? { charged: toWire(money(BigInt(r.price_minor), r.currency)) } : {}),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    ...(r.refunded_at ? { refundedAt: iso(r.refunded_at) } : {}),
    ...(usage ? { usage } : {}),
  };
}

export class AddonOrderReads {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  /** The member's orders, newest first. */
  async list(memberPartyId: string, filter: { kind?: string | undefined; cursor?: string | undefined }) {
    if (filter.kind !== undefined && !KINDS.includes(filter.kind)) throw new DomainError('VALIDATION_FAILED', `kind must be one of: ${KINDS.join(', ')}`);
    const after = decodeCursor(filter.cursor);
    const r = await this.db.query<Row>(
      `${SELECT}
        where o.member_party_id = $1 and ($2::text is null or o.kind = $2)
          and ($3::timestamptz is null or (o.created_at, o.id) < ($3::timestamptz, $4::uuid))
        order by o.created_at desc, o.id desc limit ${PAGE + 1}`,
      [memberPartyId, filter.kind ?? null, after?.at ?? null, after?.id ?? null],
    );
    const items = r.rows.slice(0, PAGE).map(toSummary);
    const last = r.rows.length > PAGE ? items.at(-1) : undefined;
    return { items, ...(last ? { nextCursor: encodeCursor({ at: last.createdAt, id: last.id }) } : {}) };
  }

  /** One of the member's orders. Another member's, an unknown id and a malformed one are the same NOT_FOUND. */
  async get(memberPartyId: string, id: string) {
    const r = isUuidShape(id) ? (await this.db.query<Row>(`${SELECT} where o.id = $1 and o.member_party_id = $2`, [id, memberPartyId])).rows[0] : undefined;
    if (!r) throw new DomainError('NOT_FOUND', 'Order not found');
    return { ...toSummary(r), ...(r.kind === 'esim' && r.state === 'fulfilled' && r.fulfilment ? { fulfilment: activationOf(r.fulfilment) } : {}) };
  }
}
