// M33-ish Assistants settings (T-1006): every agent grant with client name, scopes and last use;
// one-tap revoke, effective within 60 s (REQ-AGT-008). 429s from the gateway explain the 60/min
// per-grant limit (REQ-AGT-009) instead of retrying. T-1878: a grant's recent activity, read only when asked.
import { errorIs, type AgentActivity, type AgentGrant, type GrantsApi } from '../../../src/api.ts';
import type { CopyKey } from '../../../src/i18n.ts';
import { createStore, type Store } from '../../../src/model.ts';

export interface GrantRow {
  id: string;
  clientName: string;
  clientHost?: string;
  clientId: string;
  scopes: readonly string[];
  createdAt: string;
  lastUsedAt?: string | undefined;
  revoking: boolean;
}

/** One grant's open list of calls. */
export interface GrantActivity {
  items: readonly AgentActivity[];
  loading: boolean;
  /** Where the next page starts; absent on the last one. */
  cursor?: string | undefined;
  error?: CopyKey | undefined;
}

export interface GrantsState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  grants: GrantRow[];
  notice?: CopyKey | undefined;
  error?: CopyKey | undefined;
  /** By grant id; a grant has an entry while its list is open. */
  activity: Readonly<Record<string, GrantActivity>>;
}

const TOOL_COPY = new Map<string, CopyKey>(
  Object.entries({
    get_balances: 'grants.activity.tool.get_balances',
    list_transactions: 'grants.activity.tool.list_transactions',
    spending_summary: 'grants.activity.tool.spending_summary',
    get_card_status: 'grants.activity.tool.get_card_status',
    get_esim_usage: 'grants.activity.tool.get_esim_usage',
    freeze_card: 'grants.activity.tool.freeze_card',
    unfreeze_card: 'grants.activity.tool.unfreeze_card',
    propose_limit_change: 'grants.activity.tool.propose_limit_change',
    propose_p2p: 'grants.activity.tool.propose_p2p',
    propose_load: 'grants.activity.tool.propose_load',
    unknown: 'grants.activity.tool.unknown',
  } satisfies Record<AgentActivity['tool'], CopyKey>),
);

const OUTCOME_COPY = new Map<string, CopyKey>(
  Object.entries({
    refused: 'grants.activity.outcome.refused',
    limited: 'grants.activity.outcome.limited',
    failed: 'grants.activity.outcome.failed',
  } satisfies Record<Exclude<AgentActivity['outcome'], 'done'>, CopyKey>),
);

/** What a call did, in the member's words; a name this version does not list gets the general phrase. */
export const toolCopy = (tool: string): CopyKey => TOOL_COPY.get(tool) ?? 'grants.activity.tool.unknown';

/** Said beside a call that was not done; nothing for one that was. */
export const outcomeCopy = (outcome: string): CopyKey | undefined => (outcome === 'done' ? undefined : (OUTCOME_COPY.get(outcome) ?? 'grants.activity.outcome.failed'));

const SCOPE_COPY = new Set<string>(['balances:read', 'transactions:read', 'card:status:read', 'esim:read', 'card:freeze', 'limits:propose', 'p2p:propose', 'load:propose']);

/** Copy key for a scope; unknown scopes render through `grants.scope.unknown` with the raw scope as data. */
export const scopeCopy = (scope: string): { key: CopyKey; vars: Record<string, string> } =>
  SCOPE_COPY.has(scope) ? { key: `grants.scope.${scope}` as CopyKey, vars: {} } : { key: 'grants.scope.unknown', vars: { scope } };

export function relativeTime(iso: string | undefined, now: Date): { key: CopyKey; vars: Record<string, string | number> } {
  if (!iso) return { key: 'grants.neverUsed', vars: {} };
  const ms = now.getTime() - Date.parse(iso);
  if (ms < 60_000) return { key: 'time.justNow', vars: {} };
  if (ms < 3_600_000) return { key: 'time.minutesAgo', vars: { n: Math.floor(ms / 60_000) } };
  if (ms < 86_400_000) return { key: 'time.hoursAgo', vars: { n: Math.floor(ms / 3_600_000) } };
  return { key: 'time.daysAgo', vars: { n: Math.floor(ms / 86_400_000) } };
}

const row = (g: AgentGrant): GrantRow => ({ id: g.id, clientName: g.clientName, ...(g.clientHost ? { clientHost: g.clientHost } : {}), clientId: g.clientId, scopes: g.scopes, createdAt: g.createdAt, ...(g.lastUsedAt ? { lastUsedAt: g.lastUsedAt } : {}), revoking: false });

export interface GrantsModel {
  store: Store<GrantsState>;
  load(): Promise<void>;
  revoke(id: string): Promise<void>;
  /** Opens a grant's recent activity and reads its first page, or closes it. */
  toggleActivity(id: string): Promise<void>;
  /** The next page of an open list, or again the read that failed. */
  moreActivity(id: string): Promise<void>;
}

export function createGrantsModel(deps: { grants: GrantsApi }): GrantsModel {
  const store = createStore<GrantsState>({ status: 'idle', grants: [], activity: {} });
  const limited = (e: unknown) => errorIs(e, { code: 'RATE_LIMITED' }) || errorIs(e, { status: 429 });
  /** Revokes with no answer yet: a reload keeps them marked (T-1954). */
  const out = new Set<string>();
  /** Grants revoked here. A revoked one never comes back, so a list asked before the answer does not bring it back. */
  const gone = new Set<string>();
  /** A mark for each open list. An answer counts only while the list that asked for it is still the open one. */
  const open = new Map<string, symbol>();
  const show = (id: string, list: GrantActivity) => store.set((s) => ({ ...s, activity: { ...s.activity, [id]: list } }));
  const close = (id: string) => {
    open.delete(id);
    store.set((s) => {
      const activity = { ...s.activity };
      delete activity[id];
      return { ...s, activity };
    });
  };
  async function read(id: string, list: GrantActivity) {
    const mark = open.get(id);
    show(id, { ...list, loading: true, error: undefined });
    try {
      const page = await deps.grants.activity(id, list.cursor);
      if (open.get(id) !== mark) return;
      show(id, { items: [...list.items, ...page.items], loading: false, cursor: page.nextCursor });
    } catch (e) {
      if (open.get(id) !== mark) return;
      show(id, { ...list, loading: false, error: limited(e) ? 'grants.rateLimited' : 'common.error.generic' });
    }
  }
  return {
    store,
    async load() {
      store.patch({ status: 'loading', error: undefined });
      try {
        const page = await deps.grants.listAgentGrants();
        store.patch({ status: 'ready', grants: page.items.filter((g) => !gone.has(g.id)).map((g) => ({ ...row(g), revoking: out.has(g.id) })) });
      } catch (e) {
        store.patch({ status: 'error', error: limited(e) ? 'grants.rateLimited' : 'common.error.generic' });
      }
    },
    async revoke(id) {
      const g = store.get().grants.find((x) => x.id === id);
      if (!g || g.revoking) return;
      out.add(id);
      store.set((s) => ({ ...s, notice: undefined, error: undefined, grants: s.grants.map((x) => (x.id === id ? { ...x, revoking: true } : x)) }));
      try {
        await deps.grants.revokeAgentGrant(id);
        out.delete(id);
        gone.add(id);
        close(id);
        store.set((s) => ({ ...s, notice: 'grants.revoked', grants: s.grants.filter((x) => x.id !== id) }));
      } catch (e) {
        out.delete(id);
        store.set((s) => ({ ...s, error: limited(e) ? 'grants.rateLimited' : 'grants.revokeFailed', grants: s.grants.map((x) => (x.id === id ? { ...x, revoking: false } : x)) }));
      }
    },
    async toggleActivity(id) {
      if (open.has(id)) return close(id);
      open.set(id, Symbol(id));
      await read(id, { items: [], loading: false });
    },
    async moreActivity(id) {
      const list = store.get().activity[id];
      if (!list || list.loading || (!list.error && list.cursor === undefined)) return;
      await read(id, list);
    },
  };
}
