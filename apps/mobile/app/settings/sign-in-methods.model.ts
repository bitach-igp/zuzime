// Settings, "Sign-in methods" (T-1920, REQ-AUTH-013): add or remove Apple or Google as a way in. What a provider shows is what the last read of
// the list said; after every add and every removal, however it ended, the list is read again, and when that read fails no provider shows.
//
// Adding: the start call (the API binding takes the passkey step-up for it), the browser, the completion, the list. The link is made by the
// completion alone, so a flow that was ended before it, by leaving the screen or by another press, links nothing. Once a completion or a
// removal is out, nothing else starts until the list has answered.
// Leaving while the passkey sheet of a removal is open does not call it off: the removal goes if the member, who said yes before, confirms there too.
import { definiteRefusal, errorIs, problemOf, type SignInMethods, type SignInMethodsApi, type SocialProvider } from '../../src/api.ts';
import type { BrowserAnswer, BrowserSignIn } from '../../src/browser-sign-in.ts';
import type { CopyKey } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import { NoPasskey, PasskeyCancelled } from '../../src/passkeys.ts';
import type { Session } from '../../src/session.ts';

/** A longer `setTimeout` fires at once. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

export type SignInMethod = SignInMethods['methods'][number];

/** Brand names, the same in every language. */
export const PROVIDER_NAME: Record<SocialProvider, string> = { apple: 'Apple', google: 'Google' };

export interface Line {
  key: CopyKey;
  provider?: SocialProvider | undefined;
}

export interface SignInMethodsState {
  /** `off`: no provider is linked and none can be added. */
  mode: 'loading' | 'ready' | 'off' | 'error';
  methods: readonly SignInMethod[];
  canLink: boolean;
  /** False in a build without the browser. */
  hasBrowser: boolean;
  /** When the recovery hold ends: until then nothing can be added. */
  holdUntil?: string | undefined;
  /** The provider whose browser flow is open. Not `busy`: another press ends the flow. */
  adding?: SocialProvider | undefined;
  /** The provider whose removal waits for the member's yes. */
  confirming?: SocialProvider | undefined;
  /** A completion, a removal or the read after it is out. */
  busy: boolean;
  notice?: Line | undefined;
  error?: Line | undefined;
}

export interface SignInMethodsDeps {
  signInMethods: SignInMethodsApi;
  session: Pick<Session, 'restrictedUntil'>;
  now: () => Date;
  browser?: BrowserSignIn | undefined;
}

export interface SignInMethodsModel {
  store: Store<SignInMethodsState>;
  load(): Promise<void>;
  add(provider: SocialProvider): Promise<void>;
  askRemove(provider: SocialProvider): void;
  cancelRemove(): void;
  confirmRemove(): Promise<void>;
  /** The screen is gone: an open browser flow ends, and nothing it still brings is used. */
  leave(): void;
}

/** With adding off, only what the member still has. */
export const shownMethods = (s: SignInMethodsState): readonly SignInMethod[] => (s.canLink ? s.methods : s.methods.filter((m) => m.linked));

/** Whether this provider has an "Add"; during the hold it shows and is off. */
export const offersAdd = (s: SignInMethodsState, m: SignInMethod): boolean => s.canLink && s.hasBrowser && !m.linked;

const isLinked = (methods: readonly SignInMethod[], provider: SocialProvider): boolean => methods.some((m) => m.provider === provider && m.linked);

/** How an add or a removal ended, before the list is read. */
interface End {
  provider: SocialProvider;
  /** What it was to bring about. */
  linked: boolean;
  outcome: 'done' | BrowserAnswer['status'] | { failure: unknown };
}

const passkeyLine = (e: unknown): CopyKey | undefined => (e instanceof PasskeyCancelled ? 'signInMethods.error.cancelled' : e instanceof NoPasskey ? 'signin.error.noPasskey' : undefined);

/** A request that never got an answer is a `TypeError` from fetch. */
const plainLine = (e: unknown): CopyKey => {
  if (e instanceof TypeError) return 'signInMethods.error.offline';
  if (errorIs(e, { code: 'RATE_LIMITED' })) return 'signin.error.rateLimited';
  if (errorIs(e, { code: 'PROVIDER_UNAVAILABLE' }) || errorIs(e, { code: 'FEATURE_OFF' })) return 'common.error.unavailable';
  return 'common.error.generic';
};

/**
 * Only an answer of the API says that something was refused; a gateway's page or a server error says nothing about what was done.
 * `linkedNow`: what the list says after the refusal. A conflict says no more than that this account cannot be added, unless the member has the provider already.
 */
function failureLine(e: unknown, adding: boolean, linkedNow: boolean): CopyKey {
  const passkey = passkeyLine(e);
  if (passkey) return passkey;
  if (errorIs(e, { code: 'STEP_UP_REQUIRED' })) return 'signInMethods.stepUp';
  const refusal = adding ? definiteRefusal(e) : undefined;
  if (refusal?.code === 'IDEMPOTENCY_CONFLICT') return linkedNow ? 'signInMethods.error.alreadyAdded' : 'signInMethods.error.cannotAdd';
  if (refusal && ['UNAUTHENTICATED', 'VALIDATION_FAILED', 'RECOVERY_HOLD'].includes(refusal.code)) return 'signInMethods.error.refused';
  return plainLine(e);
}

export function createSignInMethodsModel(deps: SignInMethodsDeps): SignInMethodsModel {
  const { signInMethods: api, browser } = deps;
  const nothing = { methods: [], canLink: false } as const;
  const store = createStore<SignInMethodsState>({ mode: 'loading', ...nothing, hasBrowser: browser !== undefined, busy: false });
  // Each load, add and removal has a number: what an earlier one brings is dropped.
  let turn = 0;
  /** The end of a hold the server named in a refusal: the session may not know of it. Forgotten when the screen is loaded anew. */
  let refusedUntil: string | undefined;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;

  const holdUntil = (): string | undefined => [refusedUntil, deps.session.restrictedUntil()].find((at) => at !== undefined && Date.parse(at) > deps.now().getTime());

  /** Shows the hold there is now, and looks again at the moment it ends. */
  const watchHold = (): void => {
    clearTimeout(holdTimer);
    const until = holdUntil();
    store.patch({ holdUntil: until });
    if (until) holdTimer = setTimeout(watchHold, Math.min(Date.parse(until) - deps.now().getTime(), LONGEST_TIMER_MS));
  };

  /** Takes the next number, ending an open browser flow. */
  const next = (): number => {
    if (store.get().adding) browser?.end();
    return (turn += 1);
  };

  const read = async (): Promise<Pick<SignInMethodsState, 'mode' | 'methods' | 'canLink' | 'error'>> => {
    try {
      const { canLink, methods } = await api.list();
      if (!Array.isArray(methods)) throw new Error('The list could not be read');
      return canLink || methods.some((m) => m.linked) ? { mode: 'ready', canLink, methods } : { mode: 'off', ...nothing };
    } catch (e) {
      if (errorIs(e, { code: 'FEATURE_OFF' })) return { mode: 'off', ...nothing };
      return { mode: 'error', ...nothing, error: { key: plainLine(e) } };
    }
  };

  /** Reads the list, then shows it together with what came of the change. */
  const settle = async (mine: number, { provider, linked, outcome }: End): Promise<void> => {
    store.patch({ busy: true });
    const list = await read();
    if (mine !== turn) return;
    const linkedNow = isLinked(list.methods, provider);
    const met = list.mode === 'error' ? undefined : linkedNow === linked;
    const failure = typeof outcome === 'object' ? outcome.failure : undefined;
    // No answer to a completion or a removal: the server may have done it, and the list says whether it has.
    const unanswered = failure !== undefined && !definiteRefusal(failure) && !passkeyLine(failure);
    const done = outcome === 'done' ? met !== false : unanswered && met === true;
    const until = errorIs(failure, { code: 'RECOVERY_HOLD' }) ? problemOf(failure)?.['restrictedUntil'] : undefined;
    if (typeof until === 'string') refusedUntil = until;
    const held = until !== undefined && holdUntil() !== undefined;

    let key: CopyKey | undefined;
    if (outcome === 'refused') key = 'signInMethods.error.refused';
    else if (outcome === 'unavailable') key = 'common.error.unavailable';
    // The hold has a line of its own, with its end.
    else if (failure !== undefined && !done && !held) key = failureLine(failure, linked, linkedNow);
    watchHold();
    store.patch({
      ...list,
      busy: false,
      adding: undefined,
      confirming: key === 'signInMethods.stepUp' && !linked && linkedNow ? provider : undefined,
      notice: done ? { key: linked ? 'signInMethods.done.added' : 'signInMethods.done.removed', provider } : undefined,
      // With nothing linked and nothing to add, the closing line says it all.
      error: list.mode === 'off' ? undefined : key ? { key, provider } : list.error,
    });
  };

  return {
    store,

    async load() {
      const mine = next();
      refusedUntil = undefined;
      store.patch({ mode: 'loading', ...nothing, holdUntil: undefined, adding: undefined, confirming: undefined, busy: false, notice: undefined, error: undefined });
      const list = await read();
      if (mine !== turn) return;
      watchHold();
      store.patch(list);
    },

    async add(provider) {
      const s = store.get();
      const method = s.methods.find((m) => m.provider === provider);
      if (!browser || !method || !offersAdd(s, method) || s.busy || s.holdUntil || s.adding === provider) return;
      const mine = next();
      store.patch({ adding: provider, confirming: undefined, notice: undefined, error: undefined });
      let outcome: End['outcome'];
      try {
        const back = await browser.run(async (challenge) => (await api.start({ provider, challenge })).url);
        if (mine !== turn) return;
        outcome = back.status;
        if (back.status === 'code') {
          store.patch({ busy: true });
          await api.complete({ code: back.code, verifier: back.verifier });
          outcome = 'done';
        }
      } catch (failure) {
        outcome = { failure };
      }
      if (mine === turn) await settle(mine, { provider, linked: true, outcome });
    },

    askRemove(provider) {
      const s = store.get();
      if (s.busy || !isLinked(s.methods, provider)) return;
      next();
      store.patch({ adding: undefined, confirming: provider, notice: undefined, error: undefined });
    },

    cancelRemove() {
      if (!store.get().busy) store.patch({ confirming: undefined, error: undefined });
    },

    async confirmRemove() {
      const { confirming: provider, busy } = store.get();
      if (!provider || busy) return;
      const mine = next();
      store.patch({ busy: true, notice: undefined, error: undefined });
      let outcome: End['outcome'] = 'done';
      try {
        await api.remove(provider);
      } catch (failure) {
        outcome = { failure };
      }
      if (mine === turn) await settle(mine, { provider, linked: false, outcome });
    },

    leave() {
      next();
      clearTimeout(holdTimer);
      store.patch({ adding: undefined, confirming: undefined, busy: false });
    },
  };
}
