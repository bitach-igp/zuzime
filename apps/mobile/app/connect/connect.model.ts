// "Connect an assistant" (T-1017, REQ-AGT-010, ADR-009): an assistant asked for access and the browser landed
// here. The screen shows who is asking (their name and home page, their own words: shown as text) and each
// scope in plain words, grouped by what it lets them do: read, act, propose payments. Every scope starts ticked
// except the propose tier, which the member opts into. "Connect" runs the passkey step-up (the API client
// asks for it) and opens the redirect the API answers; "Not now" denies. An expired or decided request
// offers neither. T-1276: a scope is offered only with words for it and while its tier's flag is on; once
// decided, or with assistants off, the screen says so and offers neither; a screen left opens nothing.
import { errorIs, type AgentApi, type AgentConsent } from '../../src/api.ts';
import type { CopyKey } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import type { Refusals } from '../../src/refusals.ts';

export type Tier = AgentConsent['scopes'][number]['tier'];
export const TIER_LABEL: Record<Tier, CopyKey> = { T0: 'connect.tier.read', T1: 'connect.tier.act', T2: 'connect.tier.propose' };
/** Each scope of REQ-AGT-005 in words; a scope with no words is not offered. */
export const SCOPE_WORDS: Readonly<Record<string, CopyKey>> = {
  'balances:read': 'connect.scope.balancesRead',
  'transactions:read': 'connect.scope.transactionsRead',
  'card:status:read': 'connect.scope.cardStatusRead',
  'esim:read': 'connect.scope.esimRead',
  'card:freeze': 'connect.scope.cardFreeze',
  'limits:propose': 'connect.scope.limitsPropose',
  'p2p:propose': 'connect.scope.p2pPropose',
  'load:propose': 'connect.scope.loadPropose',
};
/** The flag each tier's tools answer under (`apps/api` mcp/http.ts); the first tier's is the screen's own. */
const TIER_FLAG: Partial<Record<Tier, string>> = { T1: 'mcp.write.enabled', T2: 'mcp.money.propose' };

export interface ConnectState {
  /**
   * `unshowable`: the assistant cannot be connected (blocked, or its details may not be shown), so the request can only be turned down.
   * `off`: assistants are off. `connected` and `declined`: the member has answered.
   */
  mode: 'loading' | 'ready' | 'gone' | 'unshowable' | 'error' | 'off' | 'connected' | 'declined';
  request?: AgentConsent | undefined;
  /** Scopes asked for that this screen does not offer: they are never kept. */
  notOffered?: string[] | undefined;
  /** The scopes the member keeps. */
  kept: string[];
  busy: boolean;
  needsStepUp: boolean;
  error?: CopyKey | undefined;
  /** The values of `error`'s sentence, where it has any: the end of a recovery hold. */
  errorVars?: Record<string, string> | undefined;
  /** Where the browser goes once decided: the assistant's own redirect URI. */
  redirect?: string | undefined;
}

export interface ConnectModel {
  store: Store<ConnectState>;
  load(): Promise<void>;
  toggle(scope: string): void;
  connect(): Promise<void>;
  decline(): Promise<void>;
  /** The screen is up; the returned call says it was left: a refusal of an earlier press then moves nobody. */
  attach(): () => void;
}

/** The scopes grouped by tier, read first, in the order the assistant asked for them. */
export function groups(r: AgentConsent): { tier: Tier; label: CopyKey; scopes: string[] }[] {
  return (['T0', 'T1', 'T2'] as const).map((tier) => ({ tier, label: TIER_LABEL[tier], scopes: r.scopes.filter((s) => s.tier === tier).map((s) => s.scope) })).filter((g) => g.scopes.length);
}

/** `refusals` (T-1755): the next step of a consent owed or a recovery hold. The app always gives it. */
export function createConnectModel(deps: {
  agent: AgentApi;
  id: string;
  open: (url: string) => void;
  refusals?: Refusals;
  /** The flags, for the tiers to offer; a read that fails offers the first tier only. The app always gives it. */
  capabilities?: () => Promise<{ features: Readonly<Record<string, boolean>> }>;
}): ConnectModel {
  const store = createStore<ConnectState>({ mode: 'loading', kept: [], busy: false, needsStepUp: false });
  /** Moves each time the screen is left. */
  let screen = 0;
  /** `asked`: the screen the press was made on. An answer for one that was left does not move the member. */
  const settle = (mode: 'connected' | 'declined', redirect: string, asked: number) => {
    store.patch({ busy: false, mode, redirect, error: undefined, needsStepUp: false });
    if (asked === screen) deps.open(redirect);
  };
  const fail = (e: unknown) => {
    if (errorIs(e, { code: 'STEP_UP_REQUIRED' })) return store.patch({ busy: false, needsStepUp: true });
    if (errorIs(e, { code: 'FEATURE_OFF' })) return store.patch({ busy: false, mode: 'off', error: undefined });
    if (errorIs(e, { code: 'AGENT_NOT_ALLOWED' })) return store.patch({ busy: false, mode: 'unshowable', error: undefined });
    if (errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' }) || errorIs(e, { code: 'NOT_FOUND' })) return store.patch({ busy: false, mode: 'gone' });
    store.patch({ busy: false, error: 'common.error.generic' });
  };
  return {
    store,
    async load() {
      store.patch({ mode: 'loading', error: undefined });
      try {
        const [request, features] = await Promise.all([deps.agent.consent(deps.id), deps.capabilities?.().then((c) => c.features, () => ({}) as Readonly<Record<string, boolean>>)]);
        const offered = (s: AgentConsent['scopes'][number]) => {
          const flag = TIER_FLAG[s.tier];
          return Object.hasOwn(SCOPE_WORDS, s.scope) && (!features || !flag || features[flag] === true);
        };
        // Propose-payment scopes start unticked: the member opts into them.
        store.patch({
          mode: 'ready',
          request,
          kept: request.scopes.filter((s) => offered(s) && s.tier !== 'T2').map((s) => s.scope),
          notOffered: request.scopes.filter((s) => !offered(s)).map((s) => s.scope),
        });
      } catch (e) {
        if (errorIs(e, { code: 'FEATURE_OFF' })) return store.patch({ mode: 'off' });
        if (errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' }) || errorIs(e, { code: 'NOT_FOUND' })) return store.patch({ mode: 'gone' });
        if (errorIs(e, { code: 'AGENT_NOT_ALLOWED' })) return store.patch({ mode: 'unshowable' });
        store.patch({ mode: 'error', error: 'common.error.generic' });
      }
    },
    toggle(scope) {
      const s = store.get();
      if (!s.request?.scopes.some((x) => x.scope === scope) || s.notOffered?.includes(scope)) return;
      store.patch({ kept: s.kept.includes(scope) ? s.kept.filter((k) => k !== scope) : [...s.kept, scope], error: undefined });
    },
    async connect() {
      const s = store.get();
      if (s.busy || s.mode !== 'ready') return;
      if (!s.kept.length) return store.patch({ error: 'connect.keepOne' });
      store.patch({ busy: true, error: undefined, needsStepUp: false });
      const asked = screen;
      try {
        settle('connected', (await deps.agent.approveConsent(deps.id, s.kept)).redirect, asked);
      } catch (e) {
        // The request stays as it is, with "Not now" still there to answer it.
        const next = asked === screen ? deps.refusals?.handle(e, `/connect/${encodeURIComponent(deps.id)}`) : undefined;
        if (next !== undefined) return store.patch({ busy: false, ...(next === 'routed' ? { error: undefined } : { error: next.key, errorVars: next.vars }) });
        fail(e);
      }
    },
    attach() {
      return () => {
        screen += 1;
      };
    },

    async decline() {
      const { busy, mode } = store.get();
      if (busy || (mode !== 'ready' && mode !== 'unshowable')) return;
      store.patch({ busy: true, error: undefined, needsStepUp: false });
      const asked = screen;
      try {
        settle('declined', (await deps.agent.denyConsent(deps.id)).redirect, asked);
      } catch (e) {
        fail(e);
      }
    },
  };
}
