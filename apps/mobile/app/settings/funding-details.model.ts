// "Funding details" (T-1759, REQ-WAL-002, over T-0738): the member's own contact details for the account that receives added money.
// The checks are the API's (apps/api/src/me/funding-details.ts), so what fails them never leaves the phone. Every value is personal
// data: none goes into an address, a log line or an error text, `clear()` drops them when the screen is left, and an answer that
// comes back after that, or after the session ended, puts nothing back and routes nowhere. `inviteEmail` is never sent.
import { errorIs, problemOf, type FundingDetails, type FundingDetailsApi } from '../../src/api.ts';
import { safeReturnTo } from '../../src/consent.ts';
import type { CopyKey } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import type { Router } from '../../src/navigation.ts';

const NAME_MAX = 80;
const EMAIL_MAX = 254;
const EMAIL = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
const BAD_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export type DetailsField = 'firstName' | 'lastName' | 'email' | 'dateOfBirth';

/** What is typed; the date is three fields and never passes through a time zone. */
export interface DetailsText {
  firstName: string;
  lastName: string;
  email: string;
  day: string;
  month: string;
  year: string;
}

export interface FundingDetailsState extends DetailsText {
  status: 'idle' | 'loading' | 'ready' | 'error';
  saving: boolean;
  problems: DetailsField[];
  notice?: CopyKey | undefined;
  error?: CopyKey | undefined;
}

export interface FundingDetailsDeps {
  fundingDetails: FundingDetailsApi;
  router: Router;
  /** Where to go once saved; followed only when it is a route inside the app. */
  returnTo?: string | undefined;
  /** Who is signed in now; undefined once the session has ended. */
  account: () => string | undefined;
  now?: () => Date;
}

export interface FundingDetailsModel {
  store: Store<FundingDetailsState>;
  load(): Promise<void>;
  set(field: keyof DetailsText, value: string): void;
  save(): Promise<void>;
  retry(): Promise<void>;
  clear(): void;
}

const EMPTY: FundingDetailsState = { status: 'idle', firstName: '', lastName: '', email: '', day: '', month: '', year: '', saving: false, problems: [] };

const tidyName = (v: string): string => v.normalize('NFC').trim();

/** `YYYY-MM-DD` from the three fields; `''` when all are empty; undefined when they are not a real date from 1900 to today (UTC). */
function dateOf({ day, month, year }: DetailsText, now: Date): string | undefined {
  const [d, m, y] = [day.trim(), month.trim(), year.trim()];
  if (!d && !m && !y) return '';
  if (!/^\d{1,2}$/.test(d) || !/^\d{1,2}$/.test(m) || !/^\d{4}$/.test(y)) return undefined;
  const iso = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  const real = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return real.toISOString().slice(0, 10) === iso && Number(y) >= 1900 && iso <= now.toISOString().slice(0, 10) ? iso : undefined;
}

export function checkDetails(v: DetailsText, now: Date): DetailsField[] {
  const problems: DetailsField[] = [];
  for (const field of ['firstName', 'lastName'] as const) {
    const s = tidyName(v[field]);
    if (!s || s.length > NAME_MAX || BAD_CHARS.test(s)) problems.push(field);
  }
  const email = v.email.trim();
  if (email.length > EMAIL_MAX || !EMAIL.test(email) || BAD_CHARS.test(email)) problems.push('email');
  if (dateOf(v, now) === undefined) problems.push('dateOfBirth');
  return problems;
}

const fieldOf = (e: unknown): DetailsField | undefined => {
  const f = problemOf(e)?.['field'];
  return f === 'firstName' || f === 'lastName' || f === 'email' || f === 'dateOfBirth' ? f : undefined;
};

const filled = (d: FundingDetails): DetailsText => {
  const [year = '', month = '', day = ''] = d.dateOfBirth?.split('-') ?? [];
  return { firstName: d.firstName ?? '', lastName: d.lastName ?? '', email: d.email ?? d.inviteEmail ?? '', day, month, year };
};

export function createFundingDetailsModel(deps: FundingDetailsDeps): FundingDetailsModel {
  const store = createStore<FundingDetailsState>(EMPTY);
  const owner = deps.account();
  const now = deps.now ?? (() => new Date());
  // Moved on by every clear, so that an answer to a call made before it is dropped.
  let epoch = 0;
  const clear = () => {
    epoch += 1;
    store.set(EMPTY);
  };
  const stale = (began: number): boolean => {
    if (began === epoch && deps.account() !== owner) clear();
    return began !== epoch;
  };
  const model: FundingDetailsModel = {
    store,
    clear,
    async load() {
      const began = epoch;
      store.patch({ status: 'loading', error: undefined });
      try {
        const d = await deps.fundingDetails.get();
        if (!stale(began)) store.patch({ status: 'ready', ...filled(d) });
      } catch (e) {
        if (stale(began)) return;
        // Nothing stored yet is an empty form.
        if (errorIs(e, { code: 'NOT_FOUND' })) return store.patch({ status: 'ready' });
        store.patch({ status: 'error', error: 'common.error.generic' });
      }
    },
    set(field, value) {
      const touched: DetailsField = field === 'day' || field === 'month' || field === 'year' ? 'dateOfBirth' : field;
      store.patch({ [field]: value, problems: store.get().problems.filter((p) => p !== touched), notice: undefined, error: undefined });
    },
    async save() {
      const s = store.get();
      if (s.status !== 'ready' || s.saving) return;
      const at = now();
      const problems = checkDetails(s, at);
      if (problems.length) return store.patch({ problems, notice: undefined, error: undefined });
      const dateOfBirth = dateOf(s, at);
      const began = epoch;
      store.patch({ saving: true, problems: [], notice: undefined, error: undefined });
      try {
        await deps.fundingDetails.set({ firstName: tidyName(s.firstName), lastName: tidyName(s.lastName), email: s.email.trim(), ...(dateOfBirth ? { dateOfBirth } : {}) });
        if (stale(began)) return;
        store.patch({ saving: false });
        const to = deps.returnTo;
        // Tabs and line breaks are dropped by a URL parser, which can turn a path into an address: none is followed.
        if (to && safeReturnTo(to) === to && !BAD_CHARS.test(to)) return deps.router.replace(to);
        store.patch({ notice: 'fundingDetails.saved' });
      } catch (e) {
        if (stale(began)) return;
        const field = errorIs(e, { code: 'VALIDATION_FAILED' }) ? fieldOf(e) : undefined;
        store.patch(field ? { saving: false, problems: [field] } : { saving: false, error: 'fundingDetails.saveFailed' });
      }
    },
    retry: () => (store.get().status === 'ready' ? model.save() : model.load()),
  };
  return model;
}
