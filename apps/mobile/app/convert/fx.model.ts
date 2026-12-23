// Convert view model for M11 (T-0509, REQ-FX-001/002): a quote shows the rate, the markup and the total
// and counts down its 30 seconds; confirming an expired quote answers QUOTE_EXPIRED and the screen
// fetches a fresh one on its own. One amount keeps one convert key until its answer is known (T-1962): a
// repeat at the live quote sends it again, and no other quote is asked for that amount before it is closed.
import { format, fromWire, money, parseMajor, toWire, type Currency, type Money } from '@zuz/domain';
import { definiteRefusal, errorIs, isConversion, problemMoney, type Account, type FxApi, type FxCloseApi, type FxConversion } from '../../src/api.ts';
import { intlLocale, type CopyKey, type Locale } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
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
}

export interface FxDeps {
  fx: FxApi & FxCloseApi;
  accounts: () => Promise<{ items: readonly Account[] }>;
  newKey: () => string;
  now: () => Date;
  locale?: Locale;
  /** The signed-in party, whose keys these are. */
  member?: () => string;
  asks?: UnansweredAsks;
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
  /** One was answered after its screen was left, and nobody has seen that. */
  landed(): boolean;
  /** The screen is up; the returned call says it was left. */
  attach(): () => void;
}

export function createFxModel(deps: FxDeps): FxModel {
  const locale = deps.locale ?? 'en';
  const store = createStore<FxState>({ mode: 'loading', accounts: [], from: 'USD', amountText: '', secondsLeft: 0, busy: false, needsStepUp: false });
  const clearQuote = () => store.patch({ quote: undefined, convertKey: undefined, secondsLeft: 0 });
  const asks = deps.asks ?? unansweredAsks;
  const gate = createAskGate(asks, () => deps.now().getTime());
  const member = () => deps.member?.() ?? 'local';
  /** Moves each time the screen is left. */
  let screen = 0;
  const askFor = (from: Money): Ask => ({ member: member(), kind: 'convert', intent: [from.currency, from.minor.toString()] });
  const typed = (): Ask | undefined => {
    const r = parseAmount(store.get().amountText, store.get().from);
    return 'problem' in r ? undefined : askFor(r.amount);
  };
  const sameAsTyped = (ask: Ask) => JSON.stringify(typed()) === JSON.stringify(ask);
  /** False: this press makes no call. */
  const mayAsk = (ask: Ask): boolean => {
    if (asks.full(ask)) return store.patch({ error: { key: 'fx.full' }, notice: undefined }), false;
    return gate.press(ask);
  };
  const refreshAccounts = () =>
    deps.accounts().then(
      ({ items }) => store.patch({ accounts: [...items] }),
      () => undefined,
    );
  /** Closes the key of a conversion with no answer. True when nothing was converted and the screen still wants a quote for it. */
  const close = async (ask: Ask, key: string): Promise<boolean> => {
    const asked = screen;
    store.patch({ busy: true, error: undefined, notice: undefined, quote: undefined, convertKey: undefined, secondsLeft: 0 });
    const still = () => asked === screen && sameAsTyped(ask);
    try {
      const answer = await deps.fx.closeKey(key, ask.member);
      if (answer.closed) {
        asks.settle(key);
        const wanted = still();
        store.patch({ busy: false, ...(wanted ? { notice: { key: 'fx.nothingConverted' } } : {}) });
        return wanted;
      }
      if (answer.conversion) {
        // Word is left when this screen cannot say it here: it was left, or another amount is typed.
        asks.settle(key, !still());
        gate.pause();
        store.patch({ busy: false, ...(still() ? { notice: { key: 'fx.wasConverted', vars: { total: fmt(answer.conversion.total, locale) } } } : {}) });
        await refreshAccounts();
        return false;
      }
      store.patch({ busy: false, ...(still() ? { notice: { key: 'fx.processing' } } : {}) });
    } catch (e) {
      if ((definiteRefusal(e) as { reason?: unknown } | undefined)?.reason === 'other_operation') {
        asks.settle(key);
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
    store.patch({ busy: true, error: undefined });
    try {
      const quote = await deps.fx.quote({ from: toWire(r.amount), to: other(s.from) }, deps.newKey());
      const held = hold(quote, deps.now());
      store.patch({ busy: false, quote: held, convertKey: deps.newKey(), secondsLeft: secondsLeft(held, deps.now()), result: undefined });
      return true;
    } catch (e) {
      const p = problemFor(e, locale);
      store.patch({ busy: false, error: p === 'stepUp' || p === 'expired' ? { key: 'common.error.generic' } : p });
      return false;
    }
  };
  return {
    store,
    async load() {
      store.patch({ mode: 'loading', error: undefined });
      try {
        const { items } = await deps.accounts();
        store.patch({ mode: 'ready', accounts: [...items] });
      } catch (e) {
        const p = problemFor(e, locale);
        store.patch({ mode: 'error', error: typeof p === 'string' ? { key: 'common.error.generic' } : p });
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
      if (left === 0) store.patch({ quote: undefined, convertKey: undefined, secondsLeft: 0, notice: { key: 'fx.expired' } });
      else if (left !== s.secondsLeft) store.patch({ secondsLeft: left });
    },
    async confirm() {
      const s = store.get();
      if (s.busy || !s.quote || !s.convertKey) return;
      if (secondsLeft(s.quote, deps.now()) === 0) {
        store.patch({ notice: { key: 'fx.expired' } });
        await fetchQuote();
        return;
      }
      const ask = askFor(fromWire(s.quote.from));
      if (!mayAsk(ask)) return;
      const { quoteId } = s.quote;
      const quoteKey = s.convertKey;
      const asked = screen;
      store.patch({ busy: true, converting: true, error: undefined, notice: undefined });
      try {
        const result = await asks.send(ask, () => quoteKey, (key) => deps.fx.convert(quoteId, key), isConversion, {
          final: isFinal,
          refused: (e) => errorIs(e, { code: 'QUOTE_EXPIRED' }) && definiteRefusal(e) !== undefined,
          keepOnConflict: true,
          gone: () => asked !== screen,
        });
        store.patch({ busy: false, converting: false, result, needsStepUp: false, quote: undefined, convertKey: undefined, secondsLeft: 0, notice: { key: 'fx.done', vars: { total: fmt(result.total, locale) } } });
        await this.load().catch(() => undefined);
      } catch (e) {
        store.patch({ busy: false, converting: false });
        // A screen that was left asks for nothing more: the next one reads the key.
        if (asked !== screen) return;
        const p = problemFor(e, locale);
        if (p === 'stepUp') return store.patch({ needsStepUp: true });
        if (isFinal(e)) {
          store.patch({ notice: { key: 'fx.notConverted' } });
          clearQuote();
          await fetchQuote();
          gate.pause();
          return;
        }
        if (p === 'expired') {
          store.patch({ notice: { key: 'fx.expired' } });
          clearQuote();
          await fetchQuote();
          return;
        }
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
    landed: () => asks.landed(member(), 'convert'),
    attach() {
      return () => {
        screen += 1;
        asks.seen(member(), 'convert');
      };
    },
  };
}
