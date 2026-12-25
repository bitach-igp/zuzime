// P07 add money, one-time (T-0524; REQ-WAL-002, REQ-WAL-003, REQ-WAL-006): who, how much, into which purse,
// and how to pay. When the purse is not the amount's currency the screen shows the club-rate quote (what
// lands, at which rate version) and asks again once it expires. The quote is for the member loaded, and the load is charged at it (T-2062). Only a method that can complete is offered
// (T-1768): the sheet methods need a bound payment sheet. ACH appears only while `funding.ach` is
// on, and says the money is held until a date. One Idempotency-Key per attempt, kept through the passkey
// step-up and a retry after a network error, so a double tap or a flaky link is one load.
// The key and request are recorded before they are sent (T-1769): while a payment is pending the form is not
// shown, and opening the screen again, also after a restart, repeats that same request.
// Coming back to the app checks it, and a payment page past its expiry is said to be expired (T-1770); only the server's answer ends a payment.
// A member the server cannot place is asked which institution the payment is for (T-1781): none is chosen for them, nothing is sent until
// they pick, a pick is a new request under a new key, and the kept request carries it, so a repeat names the same one.
// With `wallet.enabled` off there is nothing to add (T-1278): only a payment not yet finished is still shown.
import { format, fromWire, money, parseMajor, toWire, type Currency, type Money } from '@zuz/domain';
import { errorIs, problemOf, type FundApi, type FundMember, type FxApi, type Load, type PerDiemApi } from '../../src/api.ts';
import type { Opener } from '../../src/linking.ts';
import { intlLocale, type CopyKey, type Locale } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import { href } from '../../src/navigation.ts';
import { NoPasskey, PasskeyCancelled } from '../../src/passkeys.ts';
import { createPendingLoadStore, type PendingLoad, type PendingLoadStore } from '../../src/pending-load.ts';
import { hold, secondsLeft, type HeldQuote } from '../../src/quote-lock.ts';
import type { Refusals } from '../../src/refusals.ts';

export type Method = 'card' | 'apple_pay' | 'google_pay' | 'ach' | 'hosted';
export const METHODS: readonly Method[] = ['card', 'apple_pay', 'google_pay', 'ach', 'hosted'];

/** The server details a hosted refusal is told apart by (T-1451 Rule 6); pinned against the API source by a test. */
export const HOSTED_DETAILS = {
  address: 'Your network address could not be read; try again',
  off: ['Payment-page loads are not enabled', 'Hosted loads are not enabled'],
  accountPrefix: 'Your funding account is ',
  pageUnusable: 'The funding provider sent an unusable payment page',
  enrolment: 'Choose one of your own institutions',
  institution: 'Per-diem accounts are not available for this institution',
} as const;

/** How long a load request may take, the passkey step included, before its outcome is taken as unknown. */
export const REQUEST_TIMEOUT_MS = 60_000;
/** A return to the app this soon after a check makes none. */
export const RETURN_GAP_MS = 5_000;

export interface Problem {
  key: CopyKey;
  vars?: Record<string, string | number>;
}

/** The payment provider's sheet for a load that needs the payer (3-D Secure, wallet confirmation). */
export interface PaymentSheet {
  present(clientSecret: string): Promise<'completed' | 'cancelled'>;
}

export interface Receipt {
  state: Load['state'];
  method: Method;
  paid: Money;
  credited: Money;
  rateVersion?: number | undefined;
  holdUntil?: string | undefined;
}

/** The question which institution a payment is for (T-1781), from the refusal that raised it until the member is changed. */
export interface InstitutionChoice {
  status: 'loading' | 'ready' | 'failed' | 'support';
  /** The member's own enrolments in the server's order; a name is another party's text, shown as text only. */
  items: readonly { enrolmentId: string; name: string }[];
  /** The one named before was refused: a single one left is then shown, for the member to pick. */
  again: boolean;
  /** Why there is nothing to choose from; set with `support`. */
  line?: CopyKey;
}

export interface AddMoneyState {
  mode: 'loading' | 'ready' | 'error';
  members: FundMember[];
  memberPartyId?: string | undefined;
  amountText: string;
  /** The currency the payer pays in. */
  currency: Currency;
  /** The purse credited. */
  purse: Currency;
  /** Always one of the offered methods; undefined while none is offered. */
  method?: Method | undefined;
  /** Whether a provider payment sheet is bound. */
  sheetBound: boolean;
  /** The payer agrees to pay on the payment page; only ever sent with a hosted load. */
  consent: boolean;
  institutions?: InstitutionChoice | undefined;
  /** The institution the member picked, always one of `institutions`; sent only with a hosted load. */
  enrolmentId?: string | undefined;
  /** The payment page opened for the attempt in flight; the form is replaced by Check payment while set. */
  pending?: { url: string; expiresAt?: string; expired?: boolean } | undefined;
  achEnabled: boolean;
  /** `wallet.enabled` is off. */
  off?: boolean;
  quote?: HeldQuote | undefined;
  secondsLeft: number;
  /** The Idempotency-Key of the attempt in flight or being retried; a changed input starts a new attempt. */
  attemptKey?: string | undefined;
  /** A payment not yet finished (T-1769), shown instead of the form; `restored` when this screen found it rather than made it. */
  held?: { amount: Money; restored: boolean; unknown?: boolean } | undefined;
  busy: boolean;
  /** T-1943: a load is being sent for the first time. A quote or a check of a pending payment is `busy` without it. */
  sending?: boolean;
  needsStepUp: boolean;
  receipt?: Receipt | undefined;
  error?: Problem | undefined;
  notice?: Problem | undefined;
}

export interface AddMoneyDeps {
  fund: FundApi;
  /** The member's own enrolments, read only when the server asks which one. */
  perDiem: Pick<PerDiemApi, 'list'>;
  fx: Pick<FxApi, 'quote'>;
  capabilities: () => Promise<{ features: Readonly<Record<string, boolean>> }>;
  paymentSheet?: PaymentSheet;
  opener: Pick<Opener, 'openURL'>;
  newKey: () => string;
  now: () => Date;
  /** Where the pending payment is kept, and whose it is; absent, this model keeps it for itself. */
  pending?: PendingLoadStore;
  partyId?: () => string | undefined;
  /** Calls the listener each time the app comes back to the front; returns its remover. */
  onActive?: (listener: () => void) => () => void;
  /** T-1755: the next step of a consent owed or a recovery hold. The app always gives it. */
  refusals?: Refusals;
}

export function parseAmount(text: string, currency: Currency): { amount: Money } | { problem: CopyKey } {
  const minor = parseMajor(text, currency);
  if (minor === undefined) return { problem: 'fund.amount.invalid' };
  if (minor === 0n) return { problem: 'fund.amount.zero' };
  return { amount: money(minor, currency) };
}

export const crossCurrency = (s: Pick<AddMoneyState, 'currency' | 'purse'>): boolean => s.currency !== s.purse;
export const fmt = (m: Money, locale: Locale): string => format(m, intlLocale(locale));
export const methodsFor = (achEnabled: boolean, payerIsMember: boolean, sheetBound: boolean): readonly Method[] =>
  METHODS.filter((m) => (m === 'hosted' ? achEnabled && payerIsMember : sheetBound && (m !== 'ach' || achEnabled)));

export const offeredMethods = (s: Pick<AddMoneyState, 'achEnabled' | 'members' | 'memberPartyId' | 'sheetBound'>): readonly Method[] =>
  methodsFor(s.achEnabled, s.members.find((m) => m.partyId === s.memberPartyId)?.self === true, s.sheetBound);

/** The one fallback rule: the current method while offered, else the payment page, else the first offered. */
const pickMethod = (current: Method | undefined, offered: readonly Method[]): Method | undefined => {
  if (current && offered.includes(current)) return current;
  return offered.includes('hosted') ? 'hosted' : offered[0];
};

/** The payment page waits for the member to pick an institution. */
export const institutionNeeded = (s: Pick<AddMoneyState, 'method' | 'institutions' | 'enrolmentId'>): boolean => s.method === 'hosted' && s.institutions !== undefined && s.enrolmentId === undefined;

const isHttps = (url: string): boolean => {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
};

/** `named`: the request named an institution. */
export function problemFor(e: unknown, method?: Method, named = false): Problem | 'stepUp' | 'expired' {
  const p = problemOf(e);
  if (p?.['detailsRequired'] === true) return { key: 'fund.hosted.details' };
  if (errorIs(e, { code: 'VALIDATION_FAILED' }) && p?.['field'] === 'consent') return { key: 'fund.hosted.consent.needed' };
  if (method === 'hosted') {
    const detail = p?.detail;
    const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
    if (code === 'VALIDATION_FAILED' && p?.['enrolmentRequired'] === true) return { key: 'fund.hosted.enrolment' };
    if (code === 'VALIDATION_FAILED' && p?.['field'] === 'enrolmentId') return { key: 'fund.hosted.enrolment.gone' };
    if (code === 'FEATURE_OFF' && named && detail === HOSTED_DETAILS.institution) return { key: 'fund.hosted.enrolment.gone' };
    if (code === 'VALIDATION_FAILED' && detail === HOSTED_DETAILS.address) return { key: 'fund.hosted.address' };
    if (code === 'FEATURE_OFF' && (HOSTED_DETAILS.off as readonly (string | undefined)[]).includes(detail)) return { key: 'fund.hosted.off' };
    if (code === 'FEATURE_OFF' && detail?.startsWith(HOSTED_DETAILS.accountPrefix)) return { key: 'fund.hosted.account' };
    if (code === 'PROVIDER_UNAVAILABLE' && detail === HOSTED_DETAILS.pageUnusable) return { key: 'fund.hosted.pageUnavailable' };
    if (code === 'VALIDATION_FAILED') return { key: 'common.error.generic' };
  }
  if (errorIs(e, { code: 'STEP_UP_REQUIRED' }) || e instanceof PasskeyCancelled) return 'stepUp';
  if (errorIs(e, { code: 'QUOTE_EXPIRED' })) return 'expired';
  if (errorIs(e, { code: 'LIMIT_EXCEEDED' })) return { key: 'fund.limit' };
  if (errorIs(e, { code: 'FEATURE_OFF' })) return { key: 'fund.off' };
  if (errorIs(e, { status: 503 }) || errorIs(e, { code: 'PROVIDER_UNAVAILABLE' })) return { key: 'common.error.unavailable' };
  if (errorIs(e, { code: 'VALIDATION_FAILED' })) return { key: 'fund.amount.invalid' };
  return { key: 'common.error.generic' };
}

/**
 * Whether a refusal of a load the server never answered lets its record go. The first request of a key: any refusal, or a passkey that
 * sent nothing. A repeat on the payment page: any refusal but a step-up, a timeout, a conflict or a rate limit, since no page was shown, so
 * nobody can have paid on one. A repeat of another method: only the refusals the server never gives for a load it has already made, since
 * its flag, membership and address checks run before it looks the key up.
 * A repeat of any method also goes when its quote is refused as spent (T-2062): `quoted` says the request carried the quote the record holds,
 * and `quoteSpent` that nothing exists or will be made under this key from it.
 */
function lets(e: unknown, first: boolean, hosted: boolean, quoted = false): boolean {
  const p = problemOf(e);
  if (quoted && errorIs(e, { code: 'QUOTE_EXPIRED' }) && p?.['quoteSpent'] === true) return true;
  if (p?.['detailsRequired'] === true || p?.['enrolmentRequired'] === true || p?.['field'] === 'consent' || errorIs(e, { code: 'LIMIT_EXCEEDED' })) return true;
  // Only in the words of the check a load already made never meets; the field alone is also a check that every request meets.
  if (p?.['field'] === 'enrolmentId' && p.detail === HOSTED_DETAILS.enrolment) return true;
  // The institution's own refusal is that same check's; any other FEATURE_OFF may come before the key is looked up.
  if (errorIs(e, { code: 'FEATURE_OFF' }) && p?.detail === HOSTED_DETAILS.institution) return true;
  if (first && (e instanceof PasskeyCancelled || e instanceof NoPasskey || errorIs(e, { code: 'QUOTE_EXPIRED' }))) return true;
  const status = typeof e === 'object' && e !== null ? (e as { status?: unknown }).status : undefined;
  if (typeof status !== 'number' || status < 400 || status >= 500 || status === 408 || status === 409) return false;
  return first || (hosted && status !== 401 && status !== 429);
}

/**
 * For each record store, for the life of the app: the keys whose first request this app made, those whose final answer a screen has shown,
 * and how many requests every screen has sent under each key. A count goes only when the key's one request is refused with nothing sent.
 */
const notes = new WeakMap<PendingLoadStore, { made: Set<string>; shown: Set<string>; sent: Map<string, number> }>();
const notesOf = (store: PendingLoadStore) => {
  const found = notes.get(store) ?? { made: new Set<string>(), shown: new Set<string>(), sent: new Map<string, number>() };
  notes.set(store, found);
  return found;
};

class NoAnswer extends Error {}
/** The request's answer, or `NoAnswer` once it has taken too long. */
const within = <T>(request: Promise<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new NoAnswer('No answer in time')), REQUEST_TIMEOUT_MS);
    void request.then(resolve, reject).finally(() => clearTimeout(timer));
  });

export interface AddMoneyModel {
  store: Store<AddMoneyState>;
  load(): Promise<void>;
  setMember(partyId: string): void;
  setAmount(text: string): void;
  setCurrency(c: Currency): Promise<void>;
  setPurse(c: Currency): Promise<void>;
  setMethod(m: Method): void;
  setConsent(on: boolean): void;
  /** Picks one of the institutions shown; nothing while a payment is out or pending. */
  chooseInstitution(enrolmentId: string): void;
  /** Reads the institutions again after a read that failed. */
  retryInstitutions(): Promise<void>;
  /** The screen is open: returning to the app checks a pending payment. The returned function says the screen closed. */
  watch(): () => void;
  /** Re-posts the pending load under its own key; the bank's answer settles it or keeps it pending. */
  checkPending(): Promise<void>;
  reopen(): Promise<void>;
  /** Fetches the club-rate quote when the purse differs from the amount's currency. */
  requote(): Promise<void>;
  /** Advances the quote countdown; at zero the quote is dropped and the next confirm asks again. */
  tick(): void;
  confirm(): Promise<void>;
  stepUpDone(): void;
  startOver(): void;
}

export function createAddMoneyModel(deps: AddMoneyDeps): AddMoneyModel {
  const pending = deps.pending ?? createPendingLoadStore();
  // '' is an account that cannot be named: its payment goes on, and nothing is recorded.
  const party = () => (deps.partyId ? (deps.partyId() ?? '') : 'local');
  /** The payment this screen is finishing. */
  let kept: PendingLoad | undefined;
  /** The quote the attempt key was last sent with (T-2062): a key names one quote, so another quote is another attempt. */
  let keyQuote: string | undefined;
  /** The sign-out count when it was taken up, when the last check ended, and whether the screen has closed. */
  let keptSignOuts = 0;
  let checkedAt = -Infinity;
  let closed = false;
  const { made, shown, sent } = notesOf(pending);
  const take = (record: PendingLoad) => {
    kept = record;
    keptSignOuts = pending.signOuts();
  };
  /** Records that a load exists under this record's key, unless its end has been shown or another payment is recorded. */
  const keep = (record: PendingLoad) => {
    const stored = pending.peek();
    if (record.partyId && !shown.has(record.key) && (!stored || stored.key === record.key)) pending.write(record.partyId, { ...record, answered: true });
  };
  const lapsed = (expiresAt: string | undefined) => expiresAt !== undefined && deps.now().getTime() >= Date.parse(expiresAt);
  const store = createStore<AddMoneyState>({ mode: 'loading', members: [], amountText: '', currency: 'USD', purse: 'USD', sheetBound: deps.paymentSheet !== undefined, consent: false, achEnabled: false, secondsLeft: 0, busy: false, needsStepUp: false });
  /** Any input change is a new attempt: a new key, and no quote or receipt from before. */
  const changed = (patch: Partial<AddMoneyState>) => store.get().held || store.patch({ ...patch, attemptKey: undefined, quote: undefined, secondsLeft: 0, receipt: undefined, error: undefined, notice: undefined, needsStepUp: false, consent: false });

  /** Counts the quote requests, so that only the latest one's answer is read. */
  let quoteSeq = 0;
  /** What a quote is for: whose purse, how much in what currency, into which purse. */
  const askFor = (s: AddMoneyState, amount: Money) => `${s.memberPartyId} ${amount.minor} ${amount.currency} ${s.purse}`;
  const typedAsk = (s: AddMoneyState) => {
    const parsed = parseAmount(s.amountText, s.currency);
    return 'problem' in parsed ? undefined : askFor(s, parsed.amount);
  };

  /** Another member's payment is not for this one's institution. */
  const forMember = (partyId: string): Partial<AddMoneyState> => (partyId === store.get().memberPartyId ? {} : { institutions: undefined, enrolmentId: undefined });

  /** Drops the choice and reads the member's institutions; `again` after a refusal of the one they had named. */
  const ask = async (again: boolean): Promise<void> => {
    const asked: InstitutionChoice = { status: 'loading', items: [], again };
    store.patch({ institutions: asked, enrolmentId: undefined });
    let next: InstitutionChoice;
    try {
      const { items } = await within(deps.perDiem.list());
      next = { status: 'ready', items: items.map((i) => ({ enrolmentId: i.enrolmentId, name: i.institutionName })), again };
    } catch (e) {
      // With the list switched off there is nothing to read again.
      next = { status: errorIs(e, { code: 'FEATURE_OFF' }) ? 'ready' : 'failed', items: [], again };
    }
    const s = store.get();
    if (s.institutions !== asked) return; // the member was changed, or this was asked anew
    if (next.status === 'failed' || next.items.length >= (again ? 1 : 2)) return store.patch({ institutions: next });
    const asking = s.error?.key === 'fund.hosted.enrolment' || s.error?.key === 'fund.hosted.enrolment.gone';
    store.patch({ institutions: { status: 'support', items: [], again, line: again ? 'fund.hosted.account' : 'fund.hosted.enrolment.support' }, ...(asking ? { error: undefined } : {}) });
  };

  /** Shows why a request was refused. A question about the institution is put to the member only on the form of the member it was for. */
  const refused = (p: Problem, record: PendingLoad): void => {
    const again = p.key === 'fund.hosted.enrolment.gone';
    if (!again && p.key !== 'fund.hosted.enrolment') return store.patch({ error: p });
    // A payment still held keeps its institution, so there is nothing to choose.
    if (store.get().held) return store.patch({ error: { key: again ? 'fund.hosted.account' : 'fund.hosted.enrolment.support' } });
    if (store.get().memberPartyId !== record.body.memberPartyId) return;
    store.patch({ error: p });
    void ask(again);
  };

  const requote = async (): Promise<boolean> => {
    const s = store.get();
    if (!crossCurrency(s)) return true;
    if (!s.method) return false; // nothing to pay with, so nothing to price
    const parsed = parseAmount(s.amountText, s.currency);
    if ('problem' in parsed) {
      store.patch({ error: { key: parsed.problem } });
      return false;
    }
    const seq = ++quoteSeq;
    const ask = askFor(s, parsed.amount);
    store.patch({ busy: true, error: undefined });
    try {
      const quote = await deps.fx.quote({ from: toWire(parsed.amount), to: s.purse, ...(s.memberPartyId ? { memberPartyId: s.memberPartyId } : {}) }, deps.newKey());
      if (seq !== quoteSeq) return false; // a newer request is under way, and the wait is its own
      // An answer for what is no longer on the screen is dropped.
      if (typedAsk(store.get()) !== ask) return store.patch({ busy: false }), false;
      const held = hold(quote, deps.now());
      const { notice } = store.get();
      store.patch({ busy: false, quote: held, secondsLeft: secondsLeft(held, deps.now()), ...(notice?.key === 'fund.quote.ranOut' ? { notice: undefined } : {}) });
      return true;
    } catch (e) {
      if (seq !== quoteSeq) return false;
      if (typedAsk(store.get()) !== ask) return store.patch({ busy: false }), false;
      const p = problemFor(e);
      store.patch({ busy: false, error: typeof p === 'string' ? { key: 'common.error.generic' } : p });
      return false;
    }
  };

  /** The quote to charge: only one whose answer names the member, since an older server prices no load by a quote. */
  const quoteToSend = (s: AddMoneyState): string | undefined =>
    crossCurrency(s) && s.quote?.memberPartyId?.toLowerCase() === s.memberPartyId?.toLowerCase() ? s.quote?.quoteId : undefined;
  const body = (s: AddMoneyState, amount: Money) => ({ ...(quoteToSend(s) ? { quoteId: quoteToSend(s)! } : {}),  memberPartyId: s.memberPartyId!, amount: toWire(amount), method: s.method!, purseCurrency: s.purse, ...(s.method === 'hosted' && s.consent ? { consent: true } : {}), ...(s.method === 'hosted' && s.enrolmentId ? { enrolmentId: s.enrolmentId } : {}) });

  /** Opens the payment page of a hosted load; only an https url is ever used or kept. */
  const showPage = async (url: string, expiresAt: string | undefined, checking: boolean): Promise<void> => {
    if (!isHttps(url)) return store.patch({ busy: false, error: { key: 'fund.hosted.pageUnavailable' } });
    store.patch({ busy: false, pending: { url, ...(expiresAt ? { expiresAt } : {}), ...(lapsed(expiresAt) ? { expired: true } : {}) } });
    if (checking) return store.patch({ notice: { key: 'fund.hosted.stillPending' } });
    // The first page opens whatever this phone's clock says: the clock only chooses the words and hides the second opening.
    await open(url);
  };
  /** Says the page has expired once this phone's clock is past it. */
  const expire = (): boolean => {
    const page = store.get().pending;
    if (!page) return false;
    if (!page.expired && !lapsed(page.expiresAt)) return false;
    if (!page.expired) store.patch({ pending: { ...page, expired: true } });
    return true;
  };
  const open = async (url: string): Promise<void> => {
    try {
      await deps.opener.openURL(url);
    } catch {
      store.patch({ notice: { key: 'fund.hosted.pageUnavailable' } });
    }
  };

  /** The quote ran out: it goes, the words say so, and "here is a fresh one" is said only once a fresh one stands there. */
  const quoteAgain = async (): Promise<void> => {
    store.patch({ quote: undefined, secondsLeft: 0, notice: { key: 'fund.quote.ranOut' } });
    if ((await requote()) && store.get().quote) store.patch({ notice: { key: 'fund.quote.expired' } });
  };

  const settle = async (load: Load, paid: Money, method: Method, checking: boolean, byMember: boolean): Promise<void> => {
    const credited = load.credited ? fromWire(load.credited) : paid;
    const receipt: Receipt = { state: load.state, method, paid, credited, rateVersion: load.rateVersion, holdUntil: load.holdUntil };
    if (load.state === 'failed') return store.patch({ busy: false, attemptKey: undefined, pending: undefined, receipt: undefined, error: { key: method === 'hosted' ? 'fund.hosted.failed' : 'fund.declined' } });
    if (load.state === 'requires_action') {
      if (load.action) return showPage(load.action.url, load.action.expiresAt, checking);
      if (!load.clientSecret || !deps.paymentSheet) return store.patch({ busy: false, error: { key: 'common.error.generic' } });
      if (!byMember) return store.patch({ busy: false }); // the sheet opens only on the member's own press
      const outcome = await deps.paymentSheet.present(load.clientSecret);
      if (outcome === 'cancelled') return store.patch({ busy: false, notice: { key: 'fund.sheet.cancelled' } });
      return store.patch({ busy: false, attemptKey: undefined, receipt: { ...receipt, state: 'processing' } });
    }
    store.patch({ busy: false, attemptKey: undefined, pending: undefined, receipt });
  };

  /** `unknown`: the last request for it brought no answer this screen can read its outcome from. */
  const heldFrom = (record: PendingLoad, restored: boolean, unknown = false) => ({ amount: fromWire(record.body.amount), restored, ...(unknown ? { unknown } : {}) });
  const release = () => {
    kept = undefined;
    store.patch({ held: undefined });
  };
  /** Puts a payment let go back on the form, which after a restart is empty, so that its new quote can be read. */
  const refill = ({ memberPartyId, amount, purseCurrency, method }: PendingLoad['body']) => {
    const s = store.get();
    if (!s.members.some((m) => m.partyId === memberPartyId)) return;
    const minor = BigInt(amount.minor);
    const cents = String(minor % 100n).padStart(2, '0');
    store.patch({ ...forMember(memberPartyId), memberPartyId, amountText: `${minor / 100n}${cents === '00' ? '' : `.${cents}`}`, currency: amount.currency, purse: purseCurrency, method: pickMethod(method, offeredMethods({ ...s, memberPartyId })), consent: false });
  };
  /** Takes up a recorded payment this screen did not make: it is shown, and its key is the attempt's. */
  const adopt = (record: PendingLoad) => {
    take(record);
    keyQuote = record.body.quoteId;
    const { memberPartyId } = record.body;
    // The form, should it return, is on the account the payment was for, while that account is still offered, with a way to pay offered for it.
    const s = store.get();
    if (s.members.some((m) => m.partyId === memberPartyId)) store.patch({ ...forMember(memberPartyId), memberPartyId, method: pickMethod(s.method, offeredMethods({ ...s, memberPartyId })) });
    store.patch({ held: heldFrom(record, true), attemptKey: record.key, pending: undefined, receipt: undefined, error: undefined, notice: undefined, needsStepUp: false });
  };

  /** T-1755: the next step of a refusal that has one, while the screen is open. False: the screen's own words go on. */
  const gated = (e: unknown, record: PendingLoad): boolean => {
    const next = closed ? undefined : deps.refusals?.handle(e, href('/fund/add-money', { member: record.body.memberPartyId }));
    if (next === undefined) return false;
    store.patch({ busy: false, error: next === 'routed' ? undefined : next });
    return true;
  };

  /** A first post refused after its bound, showing nothing was sent, lets the record go when it is the key's only request and no load is recorded. */
  const unsent = (record: PendingLoad, e: unknown) => {
    const stored = pending.peek();
    if (record.answered || (stored?.key === record.key && stored.answered)) return;
    if (sent.get(record.key) !== 1 || !lets(e, true, record.body.method === 'hosted')) return;
    sent.delete(record.key);
    pending.done(record.key);
    if (kept?.key !== record.key) return;
    release();
    if (gated(e, record)) return;
    const p = problemFor(e, record.body.method, record.body.enrolmentId !== undefined);
    if (p === 'stepUp') store.patch({ error: undefined, needsStepUp: true });
    else if (p !== 'expired') refused(p, record);
  };

  /** Sends `record`, the first time or again. `checking` leaves the payment page closed; `byMember` is false for the repeat on opening. */
  const post = async (record: PendingLoad, { first = false, checking = false, byMember = true } = {}): Promise<void> => {
    if (party() !== record.partyId) return;
    const { method } = record.body;
    sent.set(record.key, (sent.get(record.key) ?? 0) + 1);
    const signOuts = pending.signOuts();
    // False once the member has signed out, also if they are back: the answer then writes, clears and opens nothing.
    const theirs = () => party() === record.partyId && pending.signOuts() === signOuts;
    store.patch({ busy: true, error: undefined, notice: undefined });
    let request: Promise<Load> | undefined;
    try {
      request = deps.fund.createLoad(record.body, record.key);
      const load = await within(request);
      if (!theirs()) return store.patch({ busy: false });
      store.patch({ needsStepUp: false });
      if (load.state === 'settled' || load.state === 'on_hold' || load.state === 'failed') {
        // Nobody is here to see it: the record stays, and the next visit asks again and shows it.
        if (closed) {
          keep(record);
          return store.patch({ busy: false });
        }
        shown.add(record.key);
        pending.done(record.key);
        release();
      } else {
        const stored = pending.peek();
        // Another payment has been recorded since this one's record was let go: that one is shown, and this page is not opened.
        if (stored && stored.partyId === record.partyId && stored.key !== record.key) {
          adopt(stored);
          return store.patch({ busy: false });
        }
        // A load exists: recorded as answered, also again when a refusal of a repeat had let the record go.
        kept = { ...record, answered: true };
        if (record.partyId) pending.write(record.partyId, kept);
        store.patch({ held: heldFrom(record, store.get().held?.restored ?? false) });
      }
      // A quote sent with a load that failed is spent.
      if (load.state === 'failed' && record.body.quoteId !== undefined) store.patch({ quote: undefined, secondsLeft: 0 });
      await settle(load, fromWire(record.body.amount), method, checking, byMember);
    } catch (e) {
      const p = problemFor(e, method, record.body.enrolmentId !== undefined);
      // An answer past the bound is not shown: a load it proves is still recorded (T-1769), and a refusal of the first post still counts.
      if (e instanceof NoAnswer) void request?.then(() => theirs() && keep(record), (late: unknown) => first && theirs() && unsent(record, late));
      if (!theirs()) return store.patch({ busy: false });
      const stored = pending.peek();
      const answered = record.answered || (stored?.key === record.key && stored.answered);
      // After a restart a record with no answer may be one whose save failed, so a repeat then lets go only as a card payment does.
      const only = first && sent.get(record.key) === 1;
      // A screen left behind may repeat an older quote under a key whose record now holds a later one.
      const quoted = record.body.quoteId !== undefined && (stored?.key !== record.key || stored.body.quoteId === record.body.quoteId);
      if (!answered && lets(e, only, method === 'hosted' && made.has(record.key), quoted)) {
        // The key's only request left nothing behind, so the next one under it is a first again.
        if (only) sent.delete(record.key);
        pending.done(record.key);
        const found = store.get().held?.restored;
        release();
        if (!first) store.patch({ attemptKey: undefined });
        if (p === 'expired' && found) refill(record.body);
      } else store.patch({ held: heldFrom(record, store.get().held?.restored ?? false, true) });
      if (gated(e, record)) return;
      if (p === 'stepUp') return store.patch({ busy: false, needsStepUp: true });
      if (p === 'expired') {
        // A payment still held shows no form and a closed screen none either, so no fresh quote is made or spoken of.
        const again = !store.get().held && !closed;
        store.patch({ busy: false, sending: false });
        if (again) await quoteAgain();
        return;
      }
      // The key stays: retrying this attempt after a network error replays it rather than paying twice.
      store.patch({ busy: false, ...(p.key === 'fund.hosted.consent.needed' ? { consent: false } : {}) });
      refused(p, record);
    }
  };

  const checkPending = async (byMember = true): Promise<void> => {
    if (closed || store.get().busy || !kept || pending.signOuts() !== keptSignOuts) return;
    await post(kept, { checking: true, byMember });
    checkedAt = deps.now().getTime();
  };
  const returned = () => {
    const since = deps.now().getTime() - checkedAt;
    // A clock set back reads as long ago rather than never again.
    if (since >= 0 && since < RETURN_GAP_MS) return;
    void checkPending(false);
  };

  return {
    store,

    async load() {
      store.patch({ mode: 'loading', error: undefined });
      try {
        const [members, caps] = await Promise.all([deps.fund.members(), deps.capabilities()]);
        const s = store.get();
        const next = { members: [...members], memberPartyId: s.memberPartyId ?? members[0]?.partyId, achEnabled: caps.features['funding.ach'] === true, off: caps.features['wallet.enabled'] === false };
        const me = party();
        const record = !me || kept ? undefined : pending.read(me);
        if (record) {
          store.patch({ members: next.members });
          adopt(record);
          next.memberPartyId = store.get().memberPartyId ?? next.memberPartyId;
        }
        store.patch({ mode: 'ready', ...next, method: pickMethod(s.method, offeredMethods({ ...s, ...next })) });
        if (record) await checkPending(false);
      } catch (e) {
        const p = problemFor(e);
        store.patch({ mode: 'error', error: typeof p === 'string' ? { key: 'common.error.generic' } : p });
      }
    },

    setMember(partyId) {
      const s = store.get();
      changed({ ...forMember(partyId), memberPartyId: partyId, method: pickMethod(s.method, offeredMethods({ ...s, memberPartyId: partyId })) });
    },

    setAmount(text) {
      changed({ amountText: text });
    },

    async setCurrency(c) {
      changed({ currency: c });
      if (store.get().amountText.trim()) await requote();
    },

    async setPurse(c) {
      changed({ purse: c });
      if (store.get().amountText.trim()) await requote();
    },

    setMethod(m) {
      if (!offeredMethods(store.get()).includes(m)) return;
      changed({ method: m });
    },

    setConsent(on) {
      store.patch({ consent: on, error: undefined });
    },

    chooseInstitution(enrolmentId) {
      const s = store.get();
      if (s.busy || s.held || s.enrolmentId === enrolmentId || !s.institutions?.items.some((i) => i.enrolmentId === enrolmentId)) return;
      // A new request, so a new key; the amount, its quote and the consent are not about the institution and stay.
      store.patch({ enrolmentId, attemptKey: undefined, error: undefined, notice: undefined, needsStepUp: false });
    },

    async retryInstitutions() {
      const asked = store.get().institutions;
      if (asked?.status === 'failed') await ask(asked.again);
    },

    watch() {
      closed = false;
      const stop = deps.onActive?.(returned);
      return () => {
        closed = true;
        stop?.();
      };
    },

    async reopen() {
      const url = store.get().pending?.url;
      if (url && !expire()) await open(url);
    },

    checkPending: () => checkPending(),

    async requote() {
      await requote();
    },

    tick() {
      expire();
      const s = store.get();
      if (!s.quote) return;
      // A payment held or received has no rate left to speak of.
      if (s.held || s.receipt) return store.patch({ quote: undefined, secondsLeft: 0 });
      const left = secondsLeft(s.quote, deps.now());
      // Nothing is said about the rate while the payment is being sent.
      if (left === 0) store.patch({ quote: undefined, secondsLeft: 0, ...(s.sending ? {} : { notice: { key: 'fund.quote.ranOut' } }) });
      else if (left !== s.secondsLeft) store.patch({ secondsLeft: left });
    },

    async confirm() {
      const s = store.get();
      if (s.busy || s.receipt) return; // a second tap while the first is in flight, or after it landed, is not a second load
      if (s.held) return checkPending();
      const me = party();
      // Another screen's payment is still pending: it is shown, and nothing is sent until the member asks.
      const other = me ? pending.read(me) : undefined;
      if (other) return adopt(other);
      if (!s.memberPartyId) return store.patch({ error: { key: 'fund.member.none' } });
      if (!s.method || institutionNeeded(s)) return;
      const parsed = parseAmount(s.amountText, s.currency);
      if ('problem' in parsed) return store.patch({ error: { key: parsed.problem } });
      if (crossCurrency(s) && secondsLeft(s.quote, deps.now()) === 0) {
        if (s.quote) return quoteAgain();
        store.patch({ notice: undefined });
        await requote();
        return;
      }
      if (s.method === 'hosted' && !s.consent) return store.patch({ error: { key: 'fund.hosted.consent.needed' } });
      // A refused first request may have left a transfer under its key that claimed its quote; the server refuses that key with another.
      const quoteId = quoteToSend(s);
      const key = s.attemptKey && quoteId === keyQuote ? s.attemptKey : deps.newKey();
      keyQuote = quoteId;
      store.patch({ attemptKey: key });
      const record: PendingLoad = { partyId: me, key, body: body(s, parsed.amount) };
      take(record);
      made.add(key);
      // Recorded before it is sent, with no await between, so another screen or the next launch finds it.
      if (me) pending.write(me, record);
      store.patch({ sending: true });
      try {
        await post(record, { first: true });
      } finally {
        store.patch({ sending: false });
      }
    },

    stepUpDone() {
      store.patch({ needsStepUp: false });
    },

    startOver() {
      if (store.get().held) return store.patch({ receipt: undefined });
      changed({ amountText: '' });
    },
  };
}
