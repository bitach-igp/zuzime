// Pay out shekels to an Israeli bank account (T-1775, REQ-PO-001). The member reviews what will be sent, then confirms with a
// passkey step-up. One Idempotency-Key belongs to one request body, so Confirm again after a lost answer is the same payout.
// The app checks only the shape of what was typed; the server decides.
import { format, money, toWire, type Money } from '@zuz/domain';
import { ApiError } from '@zuz/sdk';
import { errorIs, problemMoney, problemOf, type Payout, type PayoutsApi, type StatusApi, type WalletApi } from '../../src/api.ts';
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
  payouts: PayoutsApi;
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
