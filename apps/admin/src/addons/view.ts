// Add-on orders in the console (T-1841, REQ-MKT-001, REQ-ADM-005): what the two pages, their route and the ops case page decide,
// apart from rendering. An eSIM order whose purchase has no known answer is settled by two finance members (T-1840). Every model
// is built field by field: the activation code is typed into a form, sent once and never part of anything shown. An answer that
// did not arrive is said to be unknown; "nothing changed" is said only for a refusal that is made before anything is written.
import { isUuidShape } from '@zuz/domain';
import type { Market } from '@zuz/ports';
import { SIGN_IN_REASON_TEXT } from '../auth/guard.ts';
import { AddonResolutionOutcomeUnknownError, type AddonDecisionInput, type AddonKind, type AddonOrderDetail, type AddonOrderFilter, type AddonOrderPage, type AddonOrderState, type AddonOutcome, type AddonProposalInput, type AddonResolutionRow, type AdminActor, type AdminDataError, type OpsCase } from '../data/types.ts';
import { money$ } from '../institutions/view.ts';
import { OWN_APPROVAL_WORDS } from '../ui/own-approval.ts';

export const ADDON_ORDERS_HREF = '/addon-orders';
export const orderHref = (id: string): string => `${ADDON_ORDERS_HREF}/${encodeURIComponent(id)}`;
export const actionsHref = (id: string): string => `${orderHref(id)}/actions`;
export const at = (iso: string): string => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
export const NOTE_MAX = 500;

export const STATE_WORDS: Record<AddonOrderState, string> = {
  created: 'Ordered, not charged',
  charged: 'Charged, not sent to the vendor yet',
  fulfilling: 'Sent to the vendor, no outcome yet',
  fulfilled: 'Delivered',
  failed: 'Failed',
  refunded: 'Refunded',
};
export const KIND_WORDS: Record<AddonKind, string> = { esim: 'eSIM', insurance: 'Insurance', concierge: 'Concierge' };
export const OUTCOME_WORDS: Record<AddonOutcome, string> = { not_purchased: 'The vendor did not sell it: refund the member', purchased: 'The vendor sold it' };
export const MARKETS: readonly Market[] = ['IL', 'US'];

export type FieldName = 'vendorOrderId' | 'iccid' | 'lpa' | 'note';
export const PROPOSAL_FORMS: readonly { outcome: AddonOutcome; title: string; fields: readonly FieldName[] }[] = [
  { outcome: 'not_purchased', title: OUTCOME_WORDS.not_purchased, fields: ['note'] },
  { outcome: 'purchased', title: OUTCOME_WORDS.purchased, fields: ['vendorOrderId', 'iccid', 'lpa', 'note'] },
];

/** What T-1840 settles: an eSIM order sent to the vendor, with its case open. */
export const isUnknownOutcome = (o: Pick<AddonOrderDetail, 'kind' | 'state' | 'caseId'>): boolean => o.kind === 'esim' && o.state === 'fulfilling' && o.caseId !== undefined;

export interface Fact {
  label: string;
  value: string;
  href?: string | undefined;
}
export interface OrderModel {
  facts: Fact[];
  events: { at: string; words: string; reason?: string | undefined }[];
  proposal?: { id: string; facts: Fact[]; canApprove: boolean; canDecide: boolean; waiting: string } | undefined;
  forms: typeof PROPOSAL_FORMS;
  /** Why no form is offered on an order that waits to be settled, or that waits for its case. */
  settling?: string | undefined;
}

const fact = (label: string, value: string | undefined, href?: string): Fact[] => (value ? [{ label, value, ...(href ? { href } : {}) }] : []);
const last4 = (v: string | undefined): string | undefined => (v ? `•••• ${v}` : undefined);

/** A convenience for the screen: the API's role and two-person checks are the gate. */
export function orderModel(o: AddonOrderDetail, actor: AdminActor, now: Date, ownApproval = false): OrderModel {
  const finance = actor.roles.includes('finance');
  const unknown = isUnknownOutcome(o);
  const journal = (label: string, id: string | undefined) => fact(label, id, finance && id ? `/ledger/${encodeURIComponent(id)}` : undefined);
  const p = o.proposal;
  const own = p !== undefined && p.requestedBy.toLowerCase() === actor.subject.toLowerCase();
  const waiting = !unknown ? 'This order is no longer waiting to be settled, so there is nothing to decide here.' : !finance ? 'A second finance member decides this proposal.' : own ? (ownApproval ? OWN_APPROVAL_WORDS : 'You proposed this. A different finance member decides it.') : 'Check the vendor’s own list, then approve or reject. Approving moves the order.';
  const open = finance && unknown && p !== undefined && Date.parse(p.expiresAt) > now.getTime();
  const settling = !unknown
    ? o.kind === 'esim' && o.state === 'fulfilling'
      ? 'No case is open for this order yet: it is still being asked of the vendor.'
      : undefined
    : !finance
      ? 'Finance settles this order.'
      : undefined;
  return {
    facts: [
      ...fact('State', STATE_WORDS[o.state]),
      ...fact('Kind', KIND_WORDS[o.kind]),
      ...fact('Product', `${o.sku} × ${o.quantity} (${o.provider})`),
      ...fact('Market', o.market),
      ...fact('Member', o.memberPartyId, `/customers/${encodeURIComponent(o.memberPartyId)}`),
      ...fact('Price', money$(o.price)),
      ...fact('Credit applied', money$(o.creditApplied)),
      ...(finance && o.cost ? fact('Cost', money$(o.cost)) : []),
      ...fact('eSIM ICCID', last4(o.iccidLast4)),
      ...fact('Vendor order id', o.vendorOrderId),
      ...fact('Purchase attempted', o.attemptedAt && at(o.attemptedAt)),
      ...journal('Charge journal', o.chargeJournalId),
      ...journal('Refund journal', o.refundJournalId),
      ...fact('Failure code', o.failureCode),
      ...fact('Case', o.caseId, o.caseId ? `/ops/${encodeURIComponent(o.caseId)}` : undefined),
      ...fact('Ordered', at(o.createdAt)),
      ...fact('Last change', at(o.updatedAt)),
    ],
    events: o.events.map((e) => ({ at: at(e.at), words: e.from ? `${STATE_WORDS[e.from]} → ${STATE_WORDS[e.to]}` : STATE_WORDS[e.to], ...(e.reason ? { reason: e.reason } : {}) })),
    ...(p
      ? {
          proposal: {
            id: p.id,
            facts: [...fact('Outcome', OUTCOME_WORDS[p.outcome]), ...fact('Note', p.note), ...fact('Vendor order id', p.vendorOrderId), ...fact('eSIM ICCID', last4(p.iccidLast4)), ...fact('Proposed by', p.requestedBy), ...fact('Proposed', at(p.requestedAt)), ...fact('Expires', at(p.expiresAt))],
            canApprove: open && (!own || ownApproval),
            canDecide: open && !own,
            waiting,
          },
        }
      : {}),
    forms: finance && unknown && !p ? PROPOSAL_FORMS : [],
    ...(settling ? { settling } : {}),
  };
}

// The list.
type Query = Record<string, string | string[] | undefined>;
const one = (q: Query, k: string): string | undefined => (typeof q[k] === 'string' && q[k] ? q[k] : undefined);
const FILTER_KEYS = ['state', 'kind', 'memberPartyId', 'market', 'cursor'];

/** The address's filters; a value the list does not know is dropped. */
export function filterFrom(q: Query): AddonOrderFilter {
  const state = Object.keys(STATE_WORDS).find((s) => s === one(q, 'state')) as AddonOrderState | undefined;
  const kind = Object.keys(KIND_WORDS).find((s) => s === one(q, 'kind')) as AddonKind | undefined;
  const market = MARKETS.find((m) => m === one(q, 'market'));
  const memberPartyId = one(q, 'memberPartyId')?.trim();
  return { ...(state ? { state } : {}), ...(kind ? { kind } : {}), ...(memberPartyId ? { memberPartyId } : {}), ...(market ? { market } : {}) };
}
export const memberIdProblem = (f: AddonOrderFilter): string | undefined => (f.memberPartyId && !isUuidShape(f.memberPartyId) ? 'Enter a whole member id, like 01932e5a-0000-7000-8000-000000000001.' : undefined);

export function listHref(filter: AddonOrderFilter, cursor?: string): string {
  // `state` is always there, so that a link to "everything" is not read as a first visit.
  const query = new URLSearchParams({ state: filter.state ?? '', ...(filter.kind ? { kind: filter.kind } : {}), ...(filter.memberPartyId ? { memberPartyId: filter.memberPartyId } : {}), ...(filter.market ? { market: filter.market } : {}), ...(cursor ? { cursor } : {}) });
  return `${ADDON_ORDERS_HREF}?${query.toString()}`;
}

export interface OpenedList {
  filter: AddonOrderFilter;
  page: AddonOrderPage;
  /** The first visit found orders with no outcome and shows those. */
  unknownOnly: boolean;
}
/** A first visit opens on the eSIM orders with no known outcome, in whichever market has some; an address with a filter is read as it says. */
export async function openList(q: Query, read: (filter: AddonOrderFilter, cursor: string | undefined) => Promise<AddonOrderPage>): Promise<OpenedList> {
  if (!FILTER_KEYS.some((k) => q[k] !== undefined)) {
    const waiting: AddonOrderFilter = { state: 'fulfilling', kind: 'esim' };
    const home = await read(waiting, undefined);
    if (home.items.length) return { filter: waiting, page: home, unknownOnly: true };
    for (const market of home.markets.filter((m) => m !== home.market)) {
      const there = await read({ ...waiting, market }, undefined);
      if (there.items.length) return { filter: { ...waiting, market }, page: there, unknownOnly: true };
    }
  }
  const filter = filterFrom(q);
  return { filter, page: await read(filter, one(q, 'cursor')), unknownOnly: false };
}

export const listErrorWords = (code: string): string =>
  code === 'FORBIDDEN' ? 'Only Zuz support, ops and finance read add-on orders.' : code === 'INVALID' ? 'That page of the list is no longer there. Open the list again.' : 'The add-on orders could not be read, so none are shown. Try again shortly.';

// The route.
export type AddonAction = 'propose' | 'approve' | 'reject';
export type ActionForm = { action: 'propose'; input: AddonProposalInput } | { action: 'approve'; input: AddonDecisionInput & { proposalId: string } } | { action: 'reject'; input: AddonDecisionInput & { proposalId: string; reason: string } };

/** The posted form, or undefined when the page did not make it. What the values must look like is the API's to say. */
export function parseForm(orderId: string, field: (name: string) => string): ActionForm | undefined {
  const market = MARKETS.find((m) => m === field('market'));
  const key = field('key');
  if (!market || key.length < 8 || key.length > 128) return undefined;
  const base = { orderId, market, key };
  const action = field('action');
  if (action === 'propose') {
    const outcome = field('outcome');
    const note = field('note');
    if (outcome === 'not_purchased') return { action, input: { ...base, outcome, note } };
    return outcome === 'purchased' ? { action, input: { ...base, outcome, note, vendorOrderId: field('vendorOrderId'), iccid: field('iccid'), lpa: field('lpa') } } : undefined;
  }
  const proposalId = field('proposalId');
  if (!isUuidShape(proposalId)) return undefined;
  if (action === 'approve') return { action, input: { ...base, proposalId } };
  return action === 'reject' ? { action, input: { ...base, proposalId, reason: field('reason') } } : undefined;
}

export function doneCode(action: AddonAction, r: AddonResolutionRow): string {
  if (action === 'reject') return 'rejected';
  if (action === 'propose') return r.status === 'pending' || r.status === 'awaiting_second_approval' ? 'proposed' : 'proposed_before';
  return r.orderState === 'fulfilled' || r.orderState === 'refunded' || r.orderState === 'failed' ? `approved_${r.orderState}` : 'approved';
}

const CONFLICT_CODES: Record<string, string> = { rate: 'RATE_LIMITED', open: 'PROPOSAL_OPEN', vendor_id_used: 'VENDOR_ID_USED', iccid_used: 'ICCID_USED', not_unknown: 'NOT_UNKNOWN', key_used: 'KEY_USED', decided: 'DECIDED' };

/** A failed write as the closed code the page puts in words. */
export function refusalCode(action: AddonAction, e: AdminDataError): string {
  if (e instanceof AddonResolutionOutcomeUnknownError) return `${action}_unknown`;
  if (e.code === 'FORBIDDEN') return e.field === 'own' ? 'OWN' : e.field === 'session' ? 'SESSION_ENDED' : 'FORBIDDEN';
  if (e.code === 'SAME_APPROVER') return 'SAME_APPROVER';
  if (e.code === 'CONFLICT' && e.field && Object.hasOwn(CONFLICT_CODES, e.field)) return CONFLICT_CODES[e.field]!;
  // An approval settles the order and then refunds: a refusal of another kind may follow what was already written.
  return e.code === 'INVALID' && action !== 'approve' ? 'INVALID' : 'CONFLICT';
}

const word = (words: Record<string, string>, code: string | undefined): string | undefined => (code !== undefined && Object.hasOwn(words, code) ? words[code] : undefined);

const DONE_WORDS: Record<string, string> = {
  proposed: 'Proposed. Nothing moves until a different finance member approves it.',
  proposed_before: 'This form had already proposed, and that proposal has since been decided. Nothing new is waiting.',
  approved: 'Approved. Read the order below for where it stands.',
  approved_fulfilled: 'Approved: the order is delivered.',
  approved_refunded: 'Approved: the member was refunded.',
  approved_failed: 'Approved: the order failed, and the refund is not posted yet. Read the order and its case.',
  rejected: 'Rejected. The order did not move, and a new proposal can be made.',
};
export const doneWords = (code: string | undefined): string | undefined => word(DONE_WORDS, code);

const ERROR_WORDS: Record<string, string> = {
  propose_unknown: 'No answer came back, so we do not know whether the proposal was recorded. Read the order below before doing anything else: a recorded proposal shows there.',
  approve_unknown: 'No answer came back, so we do not know whether the approval was recorded or the order moved. Read the order below before doing anything else.',
  reject_unknown: 'No answer came back, so we do not know whether the proposal was rejected. Read the order below before doing anything else.',
  STEP_UP_REQUIRED: 'Confirm with your passkey, then submit the form again.',
  SESSION_ENDED: SIGN_IN_REASON_TEXT.expired,
  FORM: 'The form was incomplete, so nothing was sent. Fill in the form below.',
  FORBIDDEN: 'Only Zuz finance settles an add-on order. Nothing changed.',
  OWN: 'A different finance member decides this proposal. Nothing changed.',
  SAME_APPROVER: 'You already decided this proposal. Nothing changed.',
  DECIDED: 'This proposal was already decided or its time is over, so your decision changed nothing. Read the order below.',
  PROPOSAL_OPEN: 'A proposal for this order is already open, so this one was not recorded. It is approved or rejected first.',
  VENDOR_ID_USED: 'That vendor order id belongs to another order, or this order is linked to another one. Nothing changed.',
  ICCID_USED: 'That ICCID belongs to another order. Nothing changed.',
  NOT_UNKNOWN: 'This order’s outcome is no longer unknown, so nothing changed.',
  KEY_USED: 'This form had already proposed something else, so nothing changed. Fill in the form below.',
  RATE_LIMITED: 'Too many requests, so nothing was done. Wait a minute before trying again.',
  INVALID: 'The API refused what was typed, so nothing changed. The note or reason quotes no ICCID and no activation code; an ICCID is 18 to 22 digits that start with 89; an activation code reads LPA:1$server$matching-id.',
  CONFLICT: 'The API refused this. Read the order below: it shows whether anything changed.',
};
export const errorWords = (code: string | undefined): string | undefined => (code === undefined ? undefined : (word(ERROR_WORDS, code) ?? ERROR_WORDS['CONFLICT']));

// The ops case (T-1840): the API refuses resolve and dismiss while the order's outcome is unknown.
/** The roles the API answers an order to (T-1839). */
export const canReadOrders = (actor: AdminActor): boolean => ['support', 'ops', 'finance'].some((r) => actor.roles.includes(r));

export async function settledOnOrder(c: OpsCase, read: (orderId: string) => Promise<AddonOrderDetail | undefined>): Promise<{ orderId: string; unread: boolean } | undefined> {
  const orderId = c.payload['orderId'];
  if (c.kind !== 'addon_fulfilment_unknown' || typeof orderId !== 'string' || !isUuidShape(orderId)) return undefined;
  let order: AddonOrderDetail | undefined;
  try {
    order = await read(orderId);
  } catch {
    // Not known is not the same as known: no decision is offered until the order can be read.
  }
  if (!order) return { orderId, unread: true };
  return order.state === 'fulfilling' ? { orderId, unread: false } : undefined;
}
