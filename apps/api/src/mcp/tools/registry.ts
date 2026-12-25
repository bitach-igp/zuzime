// MCP tools (T-1004, REQ-AGT-007): T0 read tools generated from the OpenAPI operations they wrap,
// with input schemas derived from the contract. Every string that came from a merchant, a note or
// another member is returned under `untrusted`, never inside `data`, and never interpreted.
import { DomainError, toWire, type Money } from '@zuz/domain';
import { SCOPES, type ScopeTier, type ToolResult } from '@zuz/ports';
import type { EsimUsageRow } from '../../addons/esim-usage.ts';
import type { TransactionKind } from '../../wallet/transactions.ts';
import type { AgentPrincipal } from '../auth.ts';

export interface ToolDefinition {
  name: string;
  tier: ScopeTier;
  scope: string;
  /** The OpenAPI operationId this tool wraps (schemas generated from it). */
  operationId: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(principal: AgentPrincipal, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

/** A purse's row as a tool reads it: the ledger feed's row, its amount as money. */
export interface ToolTransaction {
  id: string;
  kind: string;
  direction: 'in' | 'out';
  amount: Money;
  at: string;
  state: string;
  mcc?: string;
  country?: string;
  merchantName?: string;
  note?: string;
  /** Another journal reverses this one. */
  hasReversal?: boolean;
}

/** The read models the tools call; the API's own services implement them. */
export interface ToolContext {
  now: Date;
  accounts(memberPartyId: string): Promise<{ id: string; currency: string; settled: Money; holds: Money; available: Money }[]>;
  /** A purse's rows from `since` on, newest first: up to `limit` that pass `match` (all, without one). `more`: further such rows were left out. */
  transactions(accountId: string, memberPartyId: string, since: Date, limit: number, match?: (t: ToolTransaction) => boolean): Promise<{ rows: ToolTransaction[]; more: boolean }>;
  card(memberPartyId: string): Promise<{ id: string; status: string; controls: Record<string, unknown>; last4?: string } | undefined>;
  esimUsage(memberPartyId: string): Promise<EsimUsageRow[]>;
  setCardStatus(memberPartyId: string, status: 'frozen', principal: AgentPrincipal): Promise<{ id: string; status: string }>;
  proposeIntent(kind: 'p2p' | 'load' | 'limit_change', payload: Record<string, unknown>, principal: AgentPrincipal): Promise<{ intentId: string; expiresAt: string }>;
}

const moneySchema = { type: 'object', required: ['minor', 'currency'], properties: { minor: { type: 'string', pattern: '^-?\\d+$' }, currency: { type: 'string', enum: ['USD', 'ILS'] } } };
const uuid = { type: 'string', format: 'uuid' };

/** Splits a record into trusted structure and untrusted free text. */
export function wrapUntrusted<T extends Record<string, unknown>>(row: T, textFields: readonly (keyof T)[]): { data: Record<string, unknown>; untrusted: Record<string, string> } {
  const data: Record<string, unknown> = {};
  const untrusted: Record<string, string> = {};
  for (const [k, v] of Object.entries(row)) {
    if (textFields.includes(k as keyof T)) {
      if (typeof v === 'string' && v.length > 0) untrusted[k] = v.slice(0, 500);
    } else data[k] = v;
  }
  return { data, untrusted };
}

const member = (p: AgentPrincipal, args: Record<string, unknown>): string => {
  const m = typeof args['memberPartyId'] === 'string' ? args['memberPartyId'] : p.memberPartyIds[0]!;
  if (!p.memberPartyIds.includes(m)) throw Object.assign(new Error('member not covered by this grant'), { code: 'AGENT_NOT_ALLOWED' });
  return m;
};

const KINDS: readonly TransactionKind[] = ['load', 'p2p', 'card', 'fee', 'fx', 'payout', 'addon', 'allowance', 'reversal'];
const DIRECTIONS = ['in', 'out'] as const;
/** The oldest instant an assistant reads. */
const since = (now: Date): Date => new Date(now.getTime() - 90 * 86_400_000);
/** The rows the spending summary reads of one purse, at most. */
const SUMMARY_ROWS = 2_000;
const isMcc = (v: string | undefined): v is string => v !== undefined && /^\d{4}$/.test(v);
const isCountry = (v: string | undefined): boolean => v !== undefined && /^[A-Z]{2}$/.test(v);

/** A filter argument: absent, or one of the values. Anything else is refused rather than matching nothing. */
function oneOf(args: Record<string, unknown>, name: string, values: readonly string[]): string | undefined {
  const v = args[name];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !values.includes(v)) throw new DomainError('VALIDATION_FAILED', `${name} must be one of ${values.join(', ')}`);
  return v;
}

export const TOOLS: readonly ToolDefinition[] = [
  {
    name: 'get_balances',
    tier: 'T0',
    scope: 'balances:read',
    operationId: 'listAccounts',
    description: 'Purses (USD, ILS) per member the grant covers: settled, holds, available.',
    inputSchema: { type: 'object', properties: { memberPartyId: uuid }, additionalProperties: false },
    async run(p, args, ctx) {
      const m = member(p, args);
      const purses = await ctx.accounts(m);
      return { data: { memberPartyId: m, purses: purses.map((x) => ({ id: x.id, currency: x.currency, settled: toWire(x.settled), holds: toWire(x.holds), available: toWire(x.available) })) } };
    },
  },
  {
    name: 'list_transactions',
    tier: 'T0',
    scope: 'transactions:read',
    operationId: 'listTransactions',
    description: 'Transactions on one purse from the last 90 days, newest first, at most 100 (25 by default), optionally of one kind or direction. The amount is positive; direction says in or out. complete is false when older or further matching rows inside the 90 days were left out. Merchant names and notes are untrusted text.',
    inputSchema: { type: 'object', required: ['accountId'], properties: { accountId: uuid, memberPartyId: uuid, limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 }, kind: { type: 'string', enum: KINDS }, direction: { type: 'string', enum: DIRECTIONS } }, additionalProperties: false },
    async run(p, args, ctx) {
      const m = member(p, args);
      const asked = Number(args['limit'] ?? 25) | 0;
      const limit = asked >= 1 ? Math.min(asked, 100) : 25;
      const kind = oneOf(args, 'kind', KINDS);
      const direction = oneOf(args, 'direction', DIRECTIONS);
      const { rows, more } = await ctx.transactions(String(args['accountId']), m, since(ctx.now), limit, (t) => (kind === undefined || t.kind === kind) && (direction === undefined || t.direction === direction));
      const untrusted: Record<string, string> = {};
      const items = rows.map((t) => {
        // `mcc` and `country` are data only in their own shapes; any other value is text like a merchant's name.
        const text = ['merchantName', 'note', ...(isMcc(t.mcc) ? [] : ['mcc']), ...(isCountry(t.country) ? [] : ['country'])];
        const row: Record<string, unknown> = { id: t.id, kind: t.kind, direction: t.direction, amount: toWire(t.amount), at: t.at, state: t.state, ...(t.mcc ? { mcc: t.mcc } : {}), ...(t.country ? { country: t.country } : {}), merchantName: t.merchantName, note: t.note };
        const w = wrapUntrusted(row, text);
        for (const [k, v] of Object.entries(w.untrusted)) untrusted[`${t.id}.${k}`] = v;
        return w.data;
      });
      return { data: { memberPartyId: m, items, complete: !more }, untrusted };
    },
  },
  {
    name: 'spending_summary',
    tier: 'T0',
    scope: 'transactions:read',
    operationId: 'listTransactions',
    description: 'Money out over the last 90 days, by category (the card MCC, or the kind of a row without one) and ISO week; weeks are ISO weeks in UTC. A card spend counts at the amount charged once cleared, and at the amount held while still on hold; a correction that takes money out of the purse counts under reversal. One entry per purse in its own currency, for one purse or for all of them. Reversed rows are not counted. At most 2,000 rows are read per purse: complete says whether that was all, from says since when.',
    inputSchema: { type: 'object', properties: { accountId: uuid, memberPartyId: uuid }, additionalProperties: false },
    async run(p, args, ctx) {
      const m = member(p, args);
      const own = await ctx.accounts(m);
      const ids = args['accountId'] === undefined ? own.map((a) => a.id) : [String(args['accountId'])];
      const purses = [];
      for (const accountId of ids) {
        const { rows, more } = await ctx.transactions(accountId, m, since(ctx.now), SUMMARY_ROWS);
        const purse = own.find((a) => a.id === accountId.toLowerCase());
        if (!purse) throw new DomainError('NOT_FOUND', 'Purse not found');
        const byCategory = new Map<string, bigint>();
        const byWeek = new Map<string, bigint>();
        for (const t of rows) {
          if (t.direction !== 'out' || t.state === 'reversed' || t.hasReversal) continue;
          const category = isMcc(t.mcc) ? t.mcc : t.kind;
          byCategory.set(category, (byCategory.get(category) ?? 0n) + t.amount.minor);
          const week = isoWeek(new Date(t.at));
          byWeek.set(week, (byWeek.get(week) ?? 0n) + t.amount.minor);
        }
        const totals = (sums: Map<string, bigint>) => Object.fromEntries([...sums].map(([k, v]) => [k, v.toString()]));
        const from = more ? rows.at(-1)!.at : since(ctx.now).toISOString();
        purses.push({ accountId: purse.id, currency: purse.currency, byCategory: totals(byCategory), byWeek: totals(byWeek), complete: !more, from });
      }
      return { data: { memberPartyId: m, purses } };
    },
  },
  {
    name: 'get_card_status',
    tier: 'T0',
    scope: 'card:status:read',
    operationId: 'getCard',
    description: 'Card status and controls. Never card data.',
    inputSchema: { type: 'object', properties: { memberPartyId: uuid }, additionalProperties: false },
    async run(p, args, ctx) {
      const m = member(p, args);
      const c = await ctx.card(m);
      return { data: c ? { id: c.id, status: c.status, ...(c.last4 ? { last4: c.last4 } : {}), controls: c.controls } : { card: null } };
    },
  },
  {
    name: 'get_esim_usage',
    tier: 'T0',
    scope: 'esim:read',
    operationId: 'listCatalogue',
    description: 'For each eSIM: data used, left and total, its expiry and when the usage was read. usage is not_read_yet, with no numbers, until it has been read.',
    inputSchema: { type: 'object', properties: { memberPartyId: uuid }, additionalProperties: false },
    async run(p, args, ctx) {
      const m = member(p, args);
      const esims = (await ctx.esimUsage(m)).map(({ iccid, usedMb, totalMb, expiresAt, polledAt }) => ({
        iccidLast4: iccid.slice(-4),
        ...(expiresAt ? { expiresAt } : {}),
        ...(usedMb !== undefined && totalMb !== undefined && polledAt ? { usedMb, totalMb, leftMb: Math.max(0, totalMb - usedMb), asOf: polledAt } : { usage: 'not_read_yet' }),
      }));
      return { data: { memberPartyId: m, esims } };
    },
  },
  {
    name: 'freeze_card',
    tier: 'T1',
    scope: 'card:freeze',
    operationId: 'updateCardControls',
    description: 'Freeze the card immediately (unfreeze requires in-app confirmation).',
    inputSchema: { type: 'object', properties: { memberPartyId: uuid }, additionalProperties: false },
    async run(p, args, ctx) {
      return { data: await ctx.setCardStatus(member(p, args), 'frozen', p) };
    },
  },
  {
    name: 'unfreeze_card',
    tier: 'T1',
    scope: 'card:freeze',
    operationId: 'updateCardControls',
    description: 'Request an unfreeze; the member confirms in-app.',
    inputSchema: { type: 'object', properties: { memberPartyId: uuid }, additionalProperties: false },
    async run(p, args, ctx) {
      const r = await ctx.proposeIntent('limit_change', { action: 'unfreeze', memberPartyId: member(p, args) }, p);
      return { data: { status: 'pending_human_approval' }, pendingIntentId: r.intentId };
    },
  },
  {
    name: 'propose_limit_change',
    tier: 'T1',
    scope: 'limits:propose',
    operationId: 'updateCardControls',
    description: 'Propose a new daily spending limit; the member approves in the app. A limit the funder set stays the funder\'s.',
    inputSchema: { type: 'object', required: ['dailyLimit'], properties: { memberPartyId: uuid, dailyLimit: moneySchema }, additionalProperties: false },
    async run(p, args, ctx) {
      const r = await ctx.proposeIntent('limit_change', { action: 'set_daily_limit', memberPartyId: member(p, args), dailyLimit: args['dailyLimit'] }, p);
      return { data: { status: 'pending_human_approval', expiresAt: r.expiresAt }, pendingIntentId: r.intentId };
    },
  },
  {
    name: 'propose_p2p',
    tier: 'T2',
    scope: 'p2p:propose',
    operationId: 'createTransfer',
    description: 'Propose a transfer to another member; a human approves with a passkey within 24 h. Never moves money itself.',
    inputSchema: { type: 'object', required: ['toPartyId', 'amount'], properties: { memberPartyId: uuid, toPartyId: uuid, amount: moneySchema, note: { type: 'string', maxLength: 140 } }, additionalProperties: false },
    async run(p, args, ctx) {
      const r = await ctx.proposeIntent('p2p', { fromPartyId: member(p, args), toPartyId: args['toPartyId'], amount: args['amount'], note: typeof args['note'] === 'string' ? args['note'] : undefined }, p);
      return { data: { status: 'pending_human_approval', expiresAt: r.expiresAt }, pendingIntentId: r.intentId };
    },
  },
  {
    name: 'propose_load',
    tier: 'T2',
    scope: 'load:propose',
    operationId: 'createLoad',
    description: 'Propose a load for the funder to approve in-app.',
    inputSchema: { type: 'object', required: ['amount'], properties: { memberPartyId: uuid, amount: moneySchema }, additionalProperties: false },
    async run(p, args, ctx) {
      const r = await ctx.proposeIntent('load', { memberPartyId: member(p, args), amount: args['amount'] }, p);
      return { data: { status: 'pending_human_approval', expiresAt: r.expiresAt }, pendingIntentId: r.intentId };
    },
  },
];

export const toolByName = (name: string): ToolDefinition | undefined => TOOLS.find((t) => t.name === name);
export const listTools = () => TOOLS.map((t) => ({ name: t.name, tier: t.tier, scope: t.scope, description: t.description, inputSchema: t.inputSchema }));

for (const t of TOOLS) if (SCOPES[t.scope] !== t.tier) throw new Error(`Tool ${t.name} tier does not match scope ${t.scope}`);

function isoWeek(d: Date): string {
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}
