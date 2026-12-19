// The 'What do you want to do today?' choice (T-1113): a first-time member sees it once, between sign-in/consent/profile and
// the dashboard, and picks where to start. Deterministic: the choices come from the status capabilities Home already reads
// (the same gating helper, `quickActions`), nothing is ranked or guessed, and there is no network call of its own. A choice
// whose capability is not ok is hidden, as on Home (a capability is an operational state, not an unreleased feature, so no
// "coming soon" card); with none left the member never sees the screen (Home decides before showing, and the screen itself
// goes Home as a second guard, T-1696). Never blocks: any failure here leaves the member one tap from Home.
import type { ServiceStatus, StatusApi } from '../src/api.ts';
import type { CopyKey } from '../src/i18n.ts';
import { createStore, type Store } from '../src/model.ts';
import { INTENT_HREF, TABS, type Router } from '../src/navigation.ts';
import { QUICK_ACTIONS, quickActions, type QuickAction } from './(tabs)/home.model.ts';

export { INTENT_HREF };
export type IntentKey = 'send' | 'receive' | 'add' | 'convert';

export interface IntentChoice {
  key: IntentKey;
  label: CopyKey;
  hint: CopyKey;
  href: string;
}

/** The request flow (M12) and, when the request-link API is bound (T-1109, `phase1.requestLink`), the link screen. */
export const REQUEST_HREF = '/pay/request';
export const REQUEST_LINK_HREF = '/pay/request-link';

/** Choice, the Home quick action whose capability and route it reuses, and its copy. */
const CHOICES: readonly { key: IntentKey; via: QuickAction; label: CopyKey; hint: CopyKey }[] = [
  { key: 'send', via: 'send', label: 'intent.send', hint: 'intent.send.hint' },
  { key: 'receive', via: 'requests', label: 'intent.receive', hint: 'intent.receive.hint' },
  { key: 'add', via: 'add', label: 'intent.add', hint: 'intent.add.hint' },
  { key: 'convert', via: 'convert', label: 'intent.convert', hint: 'intent.convert.hint' },
];

/** The choices the status allows, in order; none while the status is unknown. */
export function intentChoices(status: ServiceStatus | undefined, requestLink: boolean): IntentChoice[] {
  const allowed = new Set(quickActions(status).map((q) => q.action));
  return CHOICES.filter((c) => allowed.has(c.via)).map((c) => ({
    key: c.key,
    label: c.label,
    hint: c.hint,
    href: c.key === 'receive' ? (requestLink ? REQUEST_LINK_HREF : REQUEST_HREF) : (QUICK_ACTIONS.find((q) => q.action === c.via)?.href ?? '/'),
  }));
}

/** Where 'seen' lives between launches: the browser's localStorage on web (same shape as the install id store). */
export interface IntentSeenStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface IntentGate {
  /** True only for a signed-in account that has never been shown the choice. A storage failure answers false. */
  shouldShow(): boolean;
  markSeen(): void;
}

const memorySeen = new Set<string>();

/** One 'asked once per account and device' flag: `<prefix>.<account id>`, in the store with an in-memory fallback. A store that throws on read means no prompt; a write that throws keeps the flag in memory for this launch. */
function createSeenGate(prefix: string, deps: { store?: IntentSeenStore | undefined; accountId?: string | undefined }): IntentGate {
  const key = deps.accountId ? `${prefix}.${deps.accountId}` : undefined;
  return {
    shouldShow() {
      if (!key || memorySeen.has(key)) return false;
      if (!deps.store) return true;
      try {
        return deps.store.getItem(key) === null;
      } catch {
        return false;
      }
    },
    markSeen() {
      if (!key) return;
      memorySeen.add(key);
      try {
        deps.store?.setItem(key, '1');
      } catch {
        // kept in memory for this launch
      }
    },
  };
}

export const createIntentGate = (deps: { store?: IntentSeenStore | undefined; accountId?: string | undefined }): IntentGate => createSeenGate('intent.seen', deps);

/** T-1138: the profile step is offered once per account and device, by the sign-in flow or by Home; both mark this same flag. */
export const createProfileGate = (deps: { store?: IntentSeenStore | undefined; accountId?: string | undefined }): IntentGate => createSeenGate('profile.prompted', deps);

export interface IntentState {
  mode: 'loading' | 'ready' | 'error';
  choices: IntentChoice[];
}

export interface IntentModel {
  store: Store<IntentState>;
  load(): Promise<void>;
  choose(key: IntentKey): void;
  skip(): void;
}

export function createIntentModel(deps: { status: StatusApi; gate: Pick<IntentGate, 'markSeen'>; router: Router; requestLink: boolean }): IntentModel {
  const store = createStore<IntentState>({ mode: 'loading', choices: [] });
  return {
    store,
    async load() {
      // Shown means seen: leaving by any route (or by closing the app) never brings the member back here.
      deps.gate.markSeen();
      store.patch({ mode: 'loading' });
      try {
        const choices = intentChoices(await deps.status.get(), deps.requestLink);
        store.patch({ mode: 'ready', choices });
        // T-1696: never shown with zero choices (the phase 1 posture, every money capability off): already marked seen, go Home.
        if (choices.length === 0) deps.router.replace(TABS[0]!.href);
      } catch {
        store.patch({ mode: 'error', choices: [] });
      }
    },
    choose(key) {
      const choice = store.get().choices.find((c) => c.key === key);
      if (choice) deps.router.push(choice.href);
    },
    skip() {
      deps.router.replace(TABS[0]!.href);
    },
  };
}
