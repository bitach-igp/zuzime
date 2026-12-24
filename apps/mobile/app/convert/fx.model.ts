// Convert view model for M11 (T-0509, REQ-FX-001/002): a quote shows the rate, the markup and the total
// and counts down its 30 seconds; confirming an expired quote answers QUOTE_EXPIRED and the screen
// fetches a fresh one on its own. One amount keeps one convert key until its answer is known (T-1962): a
// repeat at the live quote sends it again, and no other quote is asked for that amount before it is closed.
// With `fx.enabled` off the screen says so and offers no new quote; an unanswered conversion can still be
// checked, which needs no flag (T-1279).
import { format, fromWire, money, parseMajor, toWire, type Currency, type Money } from '@zuz/domain';
import { definiteRefusal, errorIs, isConversion, problemMoney, type Account, type FxApi, type FxCloseApi, type FxConversion, type FxListApi, type FxListItem } from '../../src/api.ts';
import { intlLocale, type CopyKey, type Locale } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import type { Refusals } from '../../src/refusals.ts';
import { createAskGate, unansweredAsks, type Ask, type UnansweredAsks } from '../../src/unanswered-asks.ts';
import { hold, secondsLeft, type HeldQuote } from '../../src/quote-lock.ts';

export interface Problem {
  key: CopyKey;
  vars?: Record<string, string | number>;
}

export interface FxState {
  mode: 'loading' | 'ready' | 'error';
  accounts: Account[];
  from: Currency;
  amountText: string;
  quote?: HeldQuote | undefined;
  /** The Idempotency-Key for converting at the current quote; new quote, new key. */
  convertKey?: string | undefined;
  secondsLeft: number;
  busy: boolean;
  /** The conversion itself is on its way, not only a quote: the screen holds back while it is (T-1958). */
  converting?: boolean;
  needsStepUp: boolean;
  result?: FxConversion | undefined;
  error?: Problem | undefined;
  notice?: Problem | undefined;
  /** The server's list (T-1966); absent until it is read, and after a read that failed. */
  conversions?: readonly FxListItem[] | undefined;
  listFailed?: boolean;
  /** `fx.enabled` is off for this member, as the capabilities or a refusal said it. */
  off?: boolean;
}

export interface FxDeps {
  fx: FxApi & FxCloseApi & FxListApi;
  accounts: () => Promise<{ items: readonly Account[] }>;
  /** The member's flags; a read that fails changes nothing. */
  capabilities?: () => Promise<{ features: Readonly<Record<string, boolean>> }>;
  newKey: () => string;
  now: () => Date;
  locale?: Locale;
  /** The signed-in party, whose keys these are. */
  member?: () => string;
  asks?: UnansweredAsks;
  /** T-1755: the next step of a consent owed or a recovery hold. The app always gives it. */
  refusals?: Refusals | undefined;
}

/** Settles a conversion whatever other tries are out: its transfer failed, or the key was closed. */
function isFinal(e: unknown): boolean {
  const p = definiteRefusal(e) as { code: string; transferId?: unknown; reason?: unknown } | undefined;
  if (!p) return false;
  if (p.code === 'QUOTE_EXPIRED' || p.code === 'VALIDATION_FAILED') return typeof p.transferId === 'string';
  return p.code === 'IDEMPOTENCY_CONFLICT' && p.reason === 'start_new_conversion';
}

export const other = (c: Currency): Currency => (c === 'USD' ? 'ILS' : 'USD');

export function parseAmount(text: string, currency: Currency): { amount: Money } | { problem: CopyKey } {
  const minor = parseMajor(text, currency);
  if (minor === undefined) return { problem: 'fx.amount.invalid' };
  if (minor === 0n) return { problem: 'fx.amount.zero' };
  return { amount: money(minor, currency) };
}

export function available(accounts: readonly Account[], currency: Currency): Money {
  const a = accounts.find((x) => x.currency === currency);
  return a ? fromWire(a.available) : money(0n, currency);
}

export const fmt = (m: Money | { minor: string; currency: string }, locale: Locale): string => format(typeof m.minor === 'string' ? fromWire(m as { minor: string; currency: string }) : (m as Money), intlLocale(locale));

/** "0.75 %" from basis points. */
export const markupPercent = (bps: number): string => `${(bps / 100).toFixed(2).replace(/\.?0+$/, '')}%`;

export function problemFor(e: unknown, locale: Locale): Problem | 'stepUp' | 'expired' {
  if (errorIs(e, { code: 'STEP_UP_REQUIRED' })) return 'stepUp';
  if (errorIs(e, { code: 'QUOTE_EXPIRED' })) return 'expired';
  if (errorIs(e, { code: 'RECOVERY_HOLD' })) return { key: 'fx.recoveryHold' };
  if (errorIs(e, { code: 'INSUFFICIENT_FUNDS' })) {
    const m = problemMoney(e, 'available');
    return m ? { key: 'fx.insufficient', vars: { available: format(m, intlLocale(locale)) } } : { key: 'fx.insufficientNoAmount' };
  }
  if (errorIs(e, { code: 'VALIDATION_FAILED' })) return { key: 'fx.amount.invalid' };
  if (errorIs(e, { code: 'FEATURE_OFF' }) || errorIs(e, { status: 503 })) return { key: 'common.error.unavailable' };
  return { key: 'common.error.generic' };
}

export interface FxModel {
  store: Store<FxState>;
  load(): Promise<void>;
  /** Reads the list of conversions again; a failure is in the state, never thrown. */
  loadConversions(): Promise<void>;
  setFrom(c: Currency): void;
  swap(): void;
  setAmount(v: string): void;
  /** A fresh quote (and a fresh convert key). */
  getQuote(): Promise<void>;
  /** Advances the countdown; at zero the quote is dropped and the screen offers a fresh one. */
  tick(): void;
  /** Converts at the current quote; on QUOTE_EXPIRED fetches a fresh quote and says so. */
  confirm(): Promise<void>;
  reset(): void;
  stepUpDone(): void;
  /** Whether a conversion has no answer: of the amount typed (`this`), or only of another one. */
  openLine(): 'this' | 'other' | undefined;
  /** No form to offer: the flag is off and no conversion is waiting to be checked. */
  closed(): boolean;
  /** What was answered where no screen could say so. A screen that asks for these shows them. */
  lateWords(): (Problem & { id: string })[];
  /** The screen is up; the returned call says it was left. */
  attach(): () => void;
}

/** The screen that was attached last: an answer to an earlier one is not in front of the member. */
let newestScreen = 0;

export function createFxModel(deps: FxDeps): FxModel {
  const locale = deps.locale ?? 'en';
  const store = createStore<FxState>({ mode: 'loading', accounts: [], from: 'USD', amountText: '', secondsLeft: 0, busy: false, needsStepUp: false });
  const clearQuote = () => store.patch({ quote: undefined, convertKey: undefined, secondsLeft: 0 });
  const asks = deps.asks ?? unansweredAsks;
  const gate = createAskGate(asks, () => deps.now().getTime());
  const member = () => deps.member?.() ?? 'local';
  /** Moves each time the screen is left. */
  let screen = 0;
  let mine: number | undefined;
  /** Taken as a call leaves: whether its answer still finds this screen in front of the member. */
  const watch = () => {
    const asked = screen;
    return () => asked === screen && (mine === undefined || mine === newestScreen);
  };
  /** What the quote on the screen was asked for. */
  let quotedFor: Ask | undefined;
  /** The keys whose words this screen has shown. */
  const shown = new Set<string>();
  const said = ({ intent, word }: { intent: readonly string[]; word: string }): Problem => ({ key: word as CopyKey, vars: { amount: fmt({ currency: intent[0]!, minor: intent[1]! }, locale) } });
  const askFor = (from: Money): Ask => ({ member: member(), kind: 'convert', intent: [from.currency, from.minor.toString()] });
  const typed = (): Ask | undefined => {
    const r = parseAmount(store.get().amountText, store.get().from);
    return 'problem' in r ? undefined : askFor(r.amount);
  };
  const sameAsTyped = (ask: Ask) => JSON.stringify(typed()) === JSON.stringify(ask);
  /** False: this press makes no call. */
  const mayAsk = (ask: Ask): boolean => {
    if (asks.full(ask)) return store.patch({ error: { key: 'fx.full' }, notice: undefined }), false;
    // What became of this amount is said before anything more is done with it.
    const owed = asks.words(ask.member, 'convert').find((w) => JSON.stringify(w.intent) === JSON.stringify(ask.intent));
    if (owed) {
      store.patch({ notice: said(owed), error: undefined });
      asks.told(owed.key);
      gate.pause();
      return false;
    }
    return gate.press(ask);
  };
  /** The flag is off: no quote stays up, and no words ask for another. */
  const goOff = () => {
    clearQuote();
    const { notice } = store.get();
    const aboutTheQuote = notice?.key === 'fx.ranOut' || notice?.key === 'fx.expired';
    store.patch({ off: true, needsStepUp: false, notice: aboutTheQuote ? undefined : notice });
  };
  const readFlag = () =>
    void deps.capabilities?.().then(
      ({ features }) => (features['fx.enabled'] === true ? store.patch({ off: false }) : goOff()),
      () => undefined,
    );
  /** Moves with each read of the list: only the latest one is shown. */
  let listed = 0;
  const loadConversions = async (): Promise<void> => {
    const read = ++listed;
    // A retry shows the skeleton again, not the line it is answering.
    if (store.get().listFailed) store.patch({ listFailed: false });
    try {
      const conversions = await deps.fx.conversions();
      if (read === listed) store.patch({ conversions, listFailed: false });
    } catch {
      if (read === listed) store.patch({ conversions: undefined, listFailed: true });
    }
  };
  const refreshAccounts = () =>
    deps.accounts().then(
      ({ items }) => store.patch({ mode: 'ready', accounts: [...items] }),
      // The figure held is from before: the screen says so, offers a new read and refuses no amount against it.
      () => store.patch({ mode: 'error' }),
    );
  /** Closes the key of a conversion with no answer. True when nothing was converted and the screen still wants a quote for it. */
  const close = async (ask: Ask, key: string): Promise<boolean> => {
    const current = watch();
    store.patch({ busy: true, error: undefined, notice: undefined, quote: undefined, convertKey: undefined, secondsLeft: 0 });
    const still = () => current() && sameAsTyped(ask);
    /** The key is answered: said here by the caller, or else left as a word. */
    const answered = (word: CopyKey, here: boolean) => {
      asks.settle(key, !here, word);
      if (here) asks.told(key);
    };
    try {
      const answer = await deps.fx.closeKey(key, ask.member);
      void loadConversions();
      const here = still();
      if (answer.closed) {
        answered('fx.late.nothing', here);
        store.patch({ busy: false, ...(here ? { notice: { key: 'fx.nothingConverted' } } : {}) });
        return here;
      }
      if (answer.conversion) {
        answered('fx.landed', here);
        gate.pause();
        store.patch({ busy: false, ...(here ? { notice: { key: 'fx.wasConverted', vars: { total: fmt(answer.conversion.total, locale) } } } : {}) });
        await refreshAccounts();
        return false;
      }
      store.patch({ busy: false, ...(here ? { notice: { key: 'fx.processing' } } : {}) });
    } catch (e) {
      void loadConversions();
      if ((definiteRefusal(e) as { reason?: unknown } | undefined)?.reason === 'other_operation') {
        answered('fx.late.unconfirmed', current());
        gate.pause();
        store.patch({ busy: false, error: { key: 'fx.unconfirmed' } });
      } else store.patch({ busy: false, error: { key: 'fx.checkFailed' } });
    }
    return false;
  };
  const fetchQuote = async (): Promise<boolean> => {
    const s = store.get();
    const r = parseAmount(s.amountText, s.from);
    if ('problem' in r) {
      store.patch({ error: { key: r.problem } });
      return false;
    }
    // Before the balance check: the amount of an unanswered conversion may be what is set aside.
    const open = asks.keyOf(askFor(r.amount));
    if (open !== undefined) {
      if (!(await close(askFor(r.amount), open))) return false;
      // The fresh quote is not confirmed by the second tap of the press that closed the key.
      const got = await fetchQuote();
      gate.pause();
      return got;
    }
    const avail = available(s.accounts, s.from);
    if (s.mode === 'ready' && r.amount.minor > avail.minor) {
      store.patch({ error: { key: 'fx.insufficient', vars: { available: format(avail, intlLocale(locale)) } } });
      return false;
    }
    const ask = askFor(r.amount);
    store.patch({ busy: true, error: undefined });
    try {
      const quote = await deps.fx.quote({ from: toWire(r.amount), to: other(s.from) }, deps.newKey());
      // A quote for what is no longer typed, or for another member, is dropped.
      if (!sameAsTyped(ask)) return store.patch({ busy: false }), false;
      quotedFor = ask;
      const held = hold(quote, deps.now());
      store.patch({ busy: false, off: false, quote: held, convertKey: deps.newKey(), secondsLeft: secondsLeft(held, deps.now()), result: undefined });
      return true;
    } catch (e) {
      if (errorIs(e, { code: 'FEATURE_OFF' })) return store.patch({ busy: false }), goOff(), false;
      if (!sameAsTyped(ask)) return store.patch({ busy: false }), false;
      const p = problemFor(e, locale);
      store.patch({ busy: false, error: p === 'stepUp' || p === 'expired' ? { key: 'common.error.generic' } : p });
      return false;
    }
  };
  /** The quote ran out: it goes, the words say so, and "here is a fresh one" is said only once a fresh one stands there. */
  const quoteAgain = async (): Promise<void> => {
    clearQuote();
    store.patch({ notice: { key: 'fx.ranOut' } });
    // A closed unanswered key has words of its own, which stay.
    if ((await fetchQuote()) && store.get().notice?.key === 'fx.ranOut') store.patch({ notice: { key: 'fx.expired' } });
  };
  return {
    store,
    loadConversions,
    async load() {
      store.patch({ mode: 'loading' });
      // Beside the balances: a list or a flag read that does not answer holds nothing up.
      void loadConversions();
      readFlag();
      try {
        const { items } = await deps.accounts();
        store.patch({ mode: 'ready', accounts: [...items] });
      } catch {
        // The screen says it with a way to read them again, for as long as the mode says so.
        store.patch({ mode: 'error' });
      }
    },
    setFrom(c) {
      store.patch({ from: c, error: undefined, notice: undefined });
      clearQuote();
    },
    swap() {
      store.set((s) => ({ ...s, from: other(s.from), error: undefined, notice: undefined, quote: undefined, convertKey: undefined, secondsLeft: 0 }));
    },
    setAmount(v) {
      store.patch({ amountText: v, error: undefined, notice: undefined });
      clearQuote();
    },
    async getQuote() {
      if (store.get().busy) return;
      const ask = typed();
      if (ask && !mayAsk(ask)) return;
      store.patch({ notice: undefined });
      await fetchQuote();
    },
    tick() {
      const s = store.get();
      if (!s.quote) return;
      const left = secondsLeft(s.quote, deps.now());
      // Nothing is said about the rate over a conversion that is being sent, or was sent and got no answer.
      const sent = s.converting || (quotedFor !== undefined && asks.keyOf(quotedFor) !== undefined);
      if (left === 0) store.patch({ quote: undefined, convertKey: undefined, secondsLeft: 0, ...(sent ? {} : { notice: { key: 'fx.ranOut' } }) });
      else if (left !== s.secondsLeft) store.patch({ secondsLeft: left });
    },
    async confirm() {
      const s = store.get();
      if (s.busy || !s.quote || !s.convertKey) return;
      // Only the quote for what is typed now, by this member, is ever converted.
      if (!quotedFor || !sameAsTyped(quotedFor)) return clearQuote();
      if (secondsLeft(s.quote, deps.now()) === 0) {
        await quoteAgain();
        return;
      }
      const ask = quotedFor;
      if (!mayAsk(ask)) return;
      const { quoteId } = s.quote;
      const quoteKey = s.convertKey;
      const current = watch();
      store.patch({ busy: true, converting: true, error: undefined, notice: undefined });
      try {
        const result = await asks.send(ask, () => quoteKey, (key) => deps.fx.convert(quoteId, key), isConversion, {
          final: isFinal,
          refused: (e) => errorIs(e, { code: 'QUOTE_EXPIRED' }) && definiteRefusal(e) !== undefined,
          keepOnConflict: true,
          gone: () => !current(),
          word: (ending) => ('answer' in ending ? 'fx.landed' : 'fx.late.nothing'),
        });
        store.patch({ busy: false, converting: false, result, needsStepUp: false, quote: undefined, convertKey: undefined, secondsLeft: 0, notice: { key: 'fx.done', vars: { total: fmt(result.total, locale) } } });
        await this.load().catch(() => undefined);
      } catch (e) {
        store.patch({ busy: false, converting: false });
        void loadConversions();
        // A screen that was left asks for nothing more: the next one reads the key.
        if (!current()) return;
        const next = deps.refusals?.handle(e, '/convert');
        if (next !== undefined) return store.patch({ error: next === 'routed' ? undefined : next });
        const p = problemFor(e, locale);
        if (p === 'stepUp') return store.patch({ needsStepUp: true });
        if (errorIs(e, { code: 'FEATURE_OFF' })) return goOff();
        if (isFinal(e)) {
          store.patch({ notice: { key: 'fx.notConverted' } });
          clearQuote();
          await fetchQuote();
          gate.pause();
          return;
        }
        if (p === 'expired') return quoteAgain();
        // The key names another quote: this one is of no more use, and the next quote closes the key first.
        if (errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' }) && definiteRefusal(e)) return clearQuote();
        // With no answer and the key open, the screen's own line says what to do.
        if (definiteRefusal(e) || asks.keyOf(ask) === undefined) store.patch({ error: p });
      }
    },
    reset() {
      store.patch({ amountText: '', result: undefined, error: undefined, notice: undefined });
      clearQuote();
    },
    stepUpDone() {
      store.patch({ needsStepUp: false });
    },
    openLine() {
      if (!asks.open(member(), 'convert')) return undefined;
      const ask = typed();
      return ask && asks.keyOf(ask) !== undefined ? 'this' : 'other';
    },
    closed() {
      return store.get().off === true && !asks.open(member(), 'convert');
    },
    lateWords() {
      return asks.words(member(), 'convert').map((w) => {
        shown.add(w.key);
        return { id: w.key, ...said(w) };
      });
    },
    attach() {
      mine = ++newestScreen;
      return () => {
        screen += 1;
        // Only what was shown is told: a word behind a result is still owed.
        shown.forEach((key) => asks.told(key));
        shown.clear();
      };
    },
  };
}
