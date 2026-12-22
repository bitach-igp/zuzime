// Pay out shekels to an Israeli bank account (T-1775, REQ-PO-001). The member reviews what will be sent, then confirms with a
// passkey step-up. One Idempotency-Key belongs to one request body, so Confirm again after a lost answer is the same payout.
// The app checks only the shape of what was typed; the server decides.
import { format, money, toWire, type Money } from '@zuz/domain';
import { ApiError } from '@zuz/sdk';
import { errorIs, problemMoney, problemOf, type MemberPayout, type Payout, type PayoutsApi, type StatusApi, type WalletApi } from '../../src/api.ts';
import { intlLocale, type CopyKey, type Locale } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import { needsPasskey } from '../card/card.model.ts';

export type Field = 'name' | 'iban' | 'amount' | 'reference';
export type PayoutForm = Record<Field, string>;
export interface Review {
  name: string;
  iban: string;
  amount: Money;
  reference: string;
}
export interface Line {
  key: CopyKey;
  vars?: Record<string, string>;
}

/** A payout that may still go through. It outlives the screen, so it holds nothing personal: its key, amount and what is known. */
export interface Earlier {
  id: string;
  amount: Money;
  outcome: 'sending' | 'unknown' | 'unavailable';
}
export const unanswered = createStore<{ items: readonly Earlier[] }>({ items: [] });
/** Called on sign-out: the next account hears nothing about this one's payouts. */
export const forgetUnanswered = (): void => unanswered.set({ items: [] });
const drop = (id: string) => unanswered.set({ items: unanswered.get().items.filter((e) => e.id !== id) });
/** Records what a request came to. An unknown outcome is never weakened to "unavailable". */
const outcomeIs = (id: string, outcome: 'unknown' | 'unavailable') =>
  unanswered.set({ items: unanswered.get().items.map((e) => (e.id === id && (e.outcome === 'sending' || outcome === 'unknown') ? { ...e, outcome } : e)) });
const SAME = { sending: 'payout.unknown', unknown: 'payout.unknown', unavailable: 'payout.unavailable' } as const;

export interface PayoutState {
  mode: 'loading' | 'ready' | 'off' | 'error';
  form: PayoutForm;
  errors: Partial<Record<Field, CopyKey>>;
  available?: Money | undefined;
  /** Set while the member is looking at what will be sent. */
  review?: Review | undefined;
  busy: boolean;
  needsStepUp: boolean;
  problem?: Line | undefined;
  receipt?: Payout | undefined;
}

export interface PayoutDeps {
  payouts: Pick<PayoutsApi, 'create'>;
  status: StatusApi;
  wallet: Pick<WalletApi, 'listAccounts'>;
  newKey: () => string;
  locale?: Locale;
}

const EMPTY: PayoutForm = { name: '', iban: '', amount: '', reference: '' };

/** Where each problem the server names belongs. */
const PROBLEMS: Record<string, [Field, CopyKey]> = {
  IBAN_FORMAT: ['iban', 'payout.iban.format'],
  IBAN_CHECKSUM: ['iban', 'payout.iban.checksum'],
  NOT_ISRAELI: ['iban', 'payout.iban.foreign'],
  BANK_UNKNOWN: ['iban', 'payout.iban.bank'],
  NAME_REQUIRED: ['name', 'payout.name.required'],
  NAME_TOO_LONG: ['name', 'payout.name.long'],
  NAME_INVALID: ['name', 'payout.name.invalid'],
  NAME_MISMATCH: ['name', 'payout.name.mismatch'],
};

function ibanError(iban: string): CopyKey | undefined {
  if (/^[A-Z]{2}/.test(iban) && !iban.startsWith('IL')) return 'payout.iban.foreign';
  if (!/^IL\d{21}$/.test(iban)) return 'payout.iban.format';
  // ISO 13616: the country (I=18, L=21) and check digits move to the end; the number leaves 1 modulo 97.
  return BigInt(`${iban.slice(4)}1821${iban.slice(2, 4)}`) % 97n === 1n ? undefined : 'payout.iban.checksum';
}

/**
 * Shekels as typed, in agorot. A comma or a space only groups thousands, one kind per amount, and the shekel sign only leads or
 * trails, so "1,50" or "1 50" is refused rather than read as 150. Other digits and direction marks are refused too.
 */
function parseShekels(text: string): bigint | undefined {
  const bare = text.trim().replace(/^₪ ?|[ \u00a0]?₪$/, '');
  const m = /^(\d+|[1-9]\d{0,2}([, \u00a0\u202f])\d{3}(?:\2\d{3})*)(?:\.(\d{1,2}))?$/.exec(bare);
  return m ? BigInt(m[1]!.replace(/\D/g, '')) * 100n + BigInt((m[3] ?? '').padEnd(2, '0')) : undefined;
}

/** The form as it would be sent, before any check. */
const read = (form: PayoutForm) => ({
  name: form.name.replace(/\s+/g, ' ').trim(),
  iban: form.iban.replace(/\s+/g, '').toUpperCase(),
  reference: form.reference.trim(),
  minor: parseShekels(form.amount),
});

const requestBody = ({ name, iban, amount, reference }: Review) => ({ payee: { iban, name }, amount: toWire(amount), reference });

export function checkForm(form: PayoutForm, available: Money): { errors: PayoutState['errors']; review?: Review } {
  const { name, iban, reference, minor } = read(form);
  const errors: PayoutState['errors'] = {};
  if (!name) errors.name = 'payout.name.required';
  const bad = ibanError(iban);
  if (bad) errors.iban = bad;
  if (minor === undefined) errors.amount = 'payout.amount.invalid';
  else if (minor === 0n) errors.amount = 'payout.amount.zero';
  else if (minor > available.minor) errors.amount = 'payout.amount.over';
  if (!reference) errors.reference = 'payout.reference.required';
  else if (reference.length > 64) errors.reference = 'payout.reference.long';
  return Object.keys(errors).length ? { errors } : { errors, review: { name, iban, amount: money(minor!, 'ILS'), reference } };
}

export interface PayoutModel {
  store: Store<PayoutState>;
  load(): Promise<void>;
  set(field: Field, value: string): void;
  next(): void;
  edit(): void;
  confirm(): Promise<void>;
  /** The screen closed: the name, the IBAN and the keys are dropped. */
  close(): void;
  /** One line for each earlier payout that may still go through, worded by whether Confirm would repeat it. */
  warnings(): Line[];
}

export function createPayoutModel(deps: PayoutDeps): PayoutModel {
  const locale = deps.locale ?? 'en';
  const store = createStore<PayoutState>({ mode: 'loading', form: EMPTY, errors: {}, busy: false, needsStepUp: false });
  const keys = new Map<string, string>();
  const forget = () => {
    keys.clear();
    store.patch({ form: EMPTY, review: undefined, errors: {} });
  };
  const amountText = (m: Money) => format(m, intlLocale(locale));
  /** The key of the request this screen is waiting for. */
  let sending: string | undefined;
  let closed = false;
  const off = () => {
    forget();
    store.patch({ mode: 'off', busy: false, problem: undefined });
  };

  const refused = (e: unknown, key: string) => {
    store.patch({ busy: false });
    const passkey = needsPasskey(e);
    if (!passkey && errorIs(e, { code: 'PROVIDER_UNAVAILABLE' })) return outcomeIs(key, 'unavailable');
    // No answer, a server error or a state conflict: the payout may have been made.
    if (!passkey && !errorIs(e, { code: 'FEATURE_OFF' }) && (!(e instanceof ApiError) || e.status >= 500 || e.status === 409)) return outcomeIs(key, 'unknown');
    // A refusal says nothing about an earlier attempt under the same key.
    if (unanswered.get().items.some((x) => x.id === key && x.outcome === 'sending')) drop(key);
    if (passkey) return store.patch({ needsStepUp: true });
    if (errorIs(e, { code: 'FEATURE_OFF' })) return off();

    const body = problemOf(e)!;
    const toForm = (problem: NonNullable<PayoutState['problem']> | undefined, errors: PayoutState['errors'] = {}) => store.patch({ review: undefined, errors, problem });
    if (Array.isArray(body['problems'])) {
      const errors: PayoutState['errors'] = {};
      let unplaced = false;
      for (const code of body['problems']) {
        const at = PROBLEMS[String(code)];
        if (at) errors[at[0]] = at[1];
        else unplaced = true;
      }
      return toForm(unplaced || !Object.keys(errors).length ? { key: 'payout.error.refused' } : undefined, errors);
    }
    const available = errorIs(e, { code: 'INSUFFICIENT_FUNDS' }) ? problemMoney(e, 'available') : undefined;
    if (available) {
      store.patch({ available });
      return toForm({ key: 'payout.error.funds', vars: { amount: amountText(available) } });
    }
    const limit = body['limit'] as { minor?: unknown } | undefined;
    if (typeof limit?.minor === 'string' && /^\d+$/.test(limit.minor)) return toForm({ key: 'payout.error.limit', vars: { amount: amountText(money(BigInt(limit.minor), 'ILS')) } });
    if (errorIs(e, { code: 'LIMIT_EXCEEDED' })) return toForm({ key: 'payout.error.limitNoAmount' });
    if (errorIs(e, { code: 'CONSENT_REQUIRED' })) return store.patch({ problem: { key: 'payout.error.consent' } });
    if (errorIs(e, { code: 'RECOVERY_HOLD' })) return store.patch({ problem: { key: 'payout.error.recovery' } });
    if (errorIs(e, { code: 'VALIDATION_FAILED' })) return toForm({ key: 'payout.error.refused' });
    store.patch({ problem: { key: 'common.error.generic' } });
  };

  return {
    store,

    async load() {
      closed = false;
      store.patch({ mode: 'loading' });
      try {
        const [status, accounts] = await Promise.all([deps.status.get(), deps.wallet.listAccounts()]);
        if (status.capabilities.payouts === 'off') return off();
        const purse = accounts.items.find((a) => a.currency === 'ILS');
        store.patch({ mode: 'ready', available: money(BigInt(purse?.available.minor ?? '0'), 'ILS') });
      } catch (e) {
        if (errorIs(e, { code: 'FEATURE_OFF' })) return off();
        store.patch({ mode: 'error' });
      }
    },

    set(field, value) {
      if (store.get().busy) return;
      store.set((s) => ({ ...s, form: { ...s.form, [field]: value }, errors: { ...s.errors, [field]: undefined }, problem: undefined }));
    },

    next() {
      const s = store.get();
      if (!s.available) return;
      store.patch({ problem: undefined, needsStepUp: false, ...checkForm(s.form, s.available) });
    },

    edit() {
      if (!store.get().busy) store.patch({ review: undefined, problem: undefined, needsStepUp: false });
    },

    async confirm() {
      const s = store.get();
      if (s.busy || !s.review) return;
      const body = requestBody(s.review);
      const content = JSON.stringify(body);
      const key = keys.get(content) ?? deps.newKey();
      keys.set(content, key);
      sending = key;
      if (!unanswered.get().items.some((e) => e.id === key)) unanswered.set({ items: [...unanswered.get().items, { id: key, amount: s.review.amount, outcome: 'sending' }] });
      store.patch({ busy: true, needsStepUp: false, problem: undefined });
      try {
        const receipt = await deps.payouts.create(body, key);
        // A receipt nobody saw is not news to the member yet: a form opened again keeps saying it may have gone through.
        if (closed) outcomeIs(key, 'unknown');
        else drop(key);
        forget();
        store.patch({ busy: false, receipt });
      } catch (e) {
        refused(e, key);
      } finally {
        sending = undefined;
      }
    },

    close() {
      closed = true;
      forget();
    },

    warnings() {
      // The review is made from the form, so the form says what Confirm would send.
      const typed = read(store.get().form);
      const same = typed.minor === undefined ? undefined : keys.get(JSON.stringify(requestBody({ ...typed, amount: money(typed.minor, 'ILS') })));
      return unanswered
        .get()
        .items.filter((e) => e.outcome !== 'sending' || e.id !== sending)
        .map((e) => (e.id === same ? { key: SAME[e.outcome] } : { key: 'payout.earlier', vars: { amount: amountText(e.amount) } }));
    },
  };
}

// The member's payouts, and one of them with its cancel (T-1776, REQ-PO-001, REQ-PO-002). What a screen says about a payout is what
// the server last answered; a cancel with no answer is unknown until a read says otherwise.

const STATES = ['cooling_off', 'awaiting_second_approval', 'submitted', 'processing', 'settled', 'failed', 'reversed', 'cancelled'] as const;
/** 'rejected' is not in the member's contract; an approval that was turned down reads as failed. A state this app does not know gets general words. */
export const stateKey = (state: string): CopyKey => {
  const known = state === 'rejected' ? 'failed' : STATES.find((x) => x === state);
  return known ? `payout.state.${known}` : 'payout.state.other';
};

const FAILURES = ['INVALID_PAYEE', 'ACCOUNT_CLOSED', 'INSUFFICIENT_FUNDS', 'PROVIDER_UNAVAILABLE', 'APPROVAL_EXPIRED', 'REJECTED'] as const;
/** The state line of one payout: one held for a person says it is being checked (T-1907). */
export const headingKey = ({ state, beingChecked }: Pick<MemberPayout, 'state' | 'beingChecked'>): CopyKey => (beingChecked ? 'payout.state.beingChecked' : stateKey(state));

/** The server's code only picks one of our lines: it is never shown. */
export const failureKey = (code: string | undefined): CopyKey => {
  const known = FAILURES.find((f) => f === code);
  return known ? `payout.failure.${known}` : 'payout.failure.other';
};

/** The server's time for a payout, date and time: what tells two alike apart. */
export const whenText = (iso: string, locale: Locale): string => new Date(iso).toLocaleString(intlLocale(locale));

/** The lines under the state, for a payout that did not go through. The state decides first, then the reason. */
export function outcomeKeys({ state, failureCode, beingChecked }: Pick<MemberPayout, 'state' | 'failureCode' | 'beingChecked'>): CopyKey[] {
  // Held for a person (T-1907): neither sent nor returned is claimed.
  if (beingChecked) return ['payout.detail.beingChecked'];
  const reason = failureKey(failureCode);
  // Returned money did leave the purse, so the line about it being spent first does not apply.
  if (state === 'reversed') return [failureCode === 'INSUFFICIENT_FUNDS' ? 'payout.failure.other' : reason, 'payout.detail.returned'];
  if (stateKey(state) !== 'payout.state.failed') return [];
  // Nothing was set aside for a payout with no funds, so there is nothing to give back.
  return failureCode === 'INSUFFICIENT_FUNDS' ? [reason] : [reason, 'payout.detail.returned'];
}

export interface PayoutListState {
  mode: 'loading' | 'ready' | 'off' | 'error';
  items: readonly MemberPayout[];
  next?: string | undefined;
  busy: boolean;
  moreFailed: boolean;
}

export function createPayoutListModel(deps: { payouts: Pick<PayoutsApi, 'list'> }) {
  const store = createStore<PayoutListState>({ mode: 'loading', items: [], busy: false, moreFailed: false });
  const failed = (e: unknown, otherwise: Partial<PayoutListState>) => store.patch(errorIs(e, { code: 'FEATURE_OFF' }) ? { mode: 'off', items: [], next: undefined, busy: false } : { ...otherwise, busy: false });
  return {
    store,
    async load() {
      store.patch({ mode: 'loading', moreFailed: false });
      try {
        const page = await deps.payouts.list();
        store.patch({ mode: 'ready', items: page.items, next: page.nextCursor });
      } catch (e) {
        failed(e, { mode: 'error' });
      }
    },
    async more() {
      const s = store.get();
      if (s.busy || !s.next) return;
      store.patch({ busy: true, moreFailed: false });
      try {
        const page = await deps.payouts.list(s.next);
        store.patch({ items: [...s.items, ...page.items], next: page.nextCursor, busy: false });
      } catch (e) {
        failed(e, { moreFailed: true });
      }
    },
  };
}
export type PayoutListModel = ReturnType<typeof createPayoutListModel>;

export interface PayoutDetailState {
  mode: 'loading' | 'ready' | 'off' | 'missing' | 'error';
  payout?: MemberPayout | undefined;
  /** The member pressed Cancel and is being asked once more. */
  asking: boolean;
  busy: boolean;
  problem?: CopyKey | undefined;
  /** The read after a cancel failed, so what is shown may be behind. */
  stale: boolean;
}

export function createPayoutDetailModel(deps: { payouts: Pick<PayoutsApi, 'get' | 'cancel'>; id: string; newKey: () => string }) {
  const store = createStore<PayoutDetailState>({ mode: 'loading', asking: false, busy: false, stale: false });
  /** One key for this payout's cancel, however often it is pressed. */
  let key: string | undefined;
  /** The latest read: an older one that answers late is dropped. */
  let reads = 0;

  const gone = (e: unknown): 'off' | 'missing' | undefined => (errorIs(e, { code: 'FEATURE_OFF' }) ? 'off' : errorIs(e, { code: 'NOT_FOUND' }) ? 'missing' : undefined);

  const readAgain = async (problem: CopyKey) => {
    try {
      const payout = await deps.payouts.get(deps.id);
      // A payout the server calls cancelled leaves nothing to explain; one that can no longer be cancelled has moved on.
      const said = problem === 'payout.cancel.unknown' && !payout.cancellable ? 'payout.cancel.moved' : problem;
      store.patch({ payout, problem: payout.state === 'cancelled' ? undefined : said, stale: false, busy: false });
    } catch (e) {
      const mode = gone(e);
      store.patch(mode ? { mode, payout: undefined, busy: false } : { problem, stale: true, busy: false });
    }
  };

  return {
    store,
    async load() {
      // A cancel in flight reads the payout itself when it is done.
      if (store.get().busy) return;
      const mine = ++reads;
      store.patch({ mode: 'loading', asking: false });
      try {
        const payout = await deps.payouts.get(deps.id);
        if (mine === reads) store.patch({ mode: 'ready', payout, problem: undefined, stale: false });
      } catch (e) {
        if (mine === reads) store.patch({ mode: gone(e) ?? 'error' });
      }
    },
    ask() {
      const s = store.get();
      if (!s.busy && s.payout?.cancellable) store.patch({ asking: true });
    },
    keep: () => store.patch({ asking: false }),
    async cancel() {
      const s = store.get();
      // `asking` is only ever set by `ask`, which needs `cancellable`.
      if (s.busy || s.mode !== 'ready' || !s.asking || !s.payout) return;
      key ??= deps.newKey();
      store.patch({ asking: false, busy: true, problem: undefined });
      try {
        const answer = await deps.payouts.cancel(deps.id, key);
        const { cancellable: _, scheduledFor: __, ...kept } = s.payout;
        store.patch({ payout: { ...kept, state: answer.state, ...(answer.scheduledFor ? { scheduledFor: answer.scheduledFor } : {}) }, stale: false, busy: false });
      } catch (e) {
        const unknown = !(e instanceof ApiError) || e.status >= 500;
        await readAgain(unknown ? 'payout.cancel.unknown' : errorIs(e, { status: 409 }) ? 'payout.cancel.moved' : 'common.error.generic');
      }
    },
  };
}
export type PayoutDetailModel = ReturnType<typeof createPayoutDetailModel>;
