// Contact and account helpers shared by the Crowded adapters that make a person a contact plus an account of one product in one
// chapter (T-1160, REQ-INS-022, ADR-019 consequence (a)). Lifted unchanged in behaviour from CrowdedMemberAccounts (T-0699):
// `wallet` is its product; the per-diem adapter (T-1161) passes `perdiem`. Internal to `crowded/`: not exported from the index.
// Nothing here knows an adapter's port: a failure is made through the `errors` the caller passes, so each adapter keeps its own
// error class and fixed text. Personal data never goes into an error: the messages are fixed.
import type { FundingAccountStatus } from '@zuz/ports';
import type { Money } from '@zuz/domain';
import { CrowdedApiError, type CrowdedClient } from './client.ts';
import { fromCents, isRecord, low, str, USD, uuidFromKey } from './map.ts';

/** The Crowded account products a person can hold through these helpers. */
export type ContactProduct = 'wallet' | 'perdiem';

/** The closed set the helpers fail with: every adapter's error class carries these three. */
export type ContactFailureCode = 'VALIDATION_FAILED' | 'UNKNOWN_ACCOUNT' | 'PROVIDER_UNAVAILABLE';

export interface ContactErrors {
  /** True for an error the adapter already made (it passes through `callCrowded` untouched). */
  isOwn(e: unknown): boolean;
  make(code: ContactFailureCode, message: string): Error;
}

/** Where a contact lives: the client, the chapter's id and how to fail. */
export interface ContactScope {
  client: CrowdedClient;
  chapterId: string;
  errors: ContactErrors;
}

/** Where an account lives: a contact scope and the product (an account of any other product is `UNKNOWN_ACCOUNT`). */
export interface AccountScope extends ContactScope {
  product: ContactProduct;
}

export interface ContactDetails {
  firstName: string;
  lastName: string;
  email: string;
  mobile: string;
  dateOfBirth?: string;
}

export interface ContactAccountView {
  status: FundingAccountStatus;
  balance: Money;
  hold: Money;
  /** `balance - hold`. */
  available: Money;
}

const ACCOUNT_STATUS: Record<string, FundingAccountStatus> = { open: 'open', frozen: 'frozen', closed: 'closed' };

const failWith = (s: ContactScope, code: ContactFailureCode, message: string): never => {
  throw s.errors.make(code, message);
};

export function chapterPath(chapterId: string, rest: string): string {
  return `/chapters/${chapterId}/${rest}`;
}

/**
 * Maps every failure to the closed set with fixed text (Crowded's own message can echo what we sent). `missing` is the code for a
 * 404; `refusal` maps a 400 or 422 to VALIDATION_FAILED (only a create has input the vendor can refuse).
 */
export async function callCrowded<T>(errors: ContactErrors, fn: () => Promise<T>, opts: { missing?: ContactFailureCode; refusal?: boolean } = {}): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (errors.isOwn(e)) throw e;
    if (e instanceof CrowdedApiError) {
      if (e.isMissing && opts.missing) throw errors.make(opts.missing, 'Unknown account');
      if (opts.refusal && (e.status === 400 || e.status === 422)) throw errors.make('VALIDATION_FAILED', 'The funding provider refused the member details');
    }
    // Transport, auth, 429, 5xx, a malformed answer and anything unforeseen all fail secure.
    throw errors.make('PROVIDER_UNAVAILABLE', 'The funding provider is not available');
  }
}

/**
 * The contact for this mobile: one the vendor already holds (exact mobile match), else a new one. `created` is true only when this
 * call's create answered the id in an entry not marked Failed (T-2068).
 */
export async function findOrCreateContact(s: ContactScope, v: ContactDetails): Promise<{ id: string; created: boolean }> {
  const found = await findContact(s, v.mobile);
  if (found) return { id: found, created: false };
  const r = await s.client.post(chapterPath(s.chapterId, 'contacts'), [{ firstName: v.firstName, lastName: v.lastName, mobile: v.mobile, email: v.email, ...(v.dateOfBirth ? { dateOfBirth: v.dateOfBirth } : {}) }]);
  const entry = Array.isArray(r.data) ? r.data[0] : undefined;
  if (isRecord(entry) && entry['id'] !== undefined && entry['id'] !== null) return { id: str(entry['id']), created: low(entry['status']) !== 'failed' };
  // A Failed entry with no id is the vendor's duplicate-mobile answer (a create that raced ours): adopt the one it holds.
  const adopted = (await findContact(s, v.mobile)) ?? failWith(s, 'PROVIDER_UNAVAILABLE', 'The funding provider did not create the contact');
  return { id: adopted, created: false };
}

export async function findContact(s: ContactScope, mobile: string): Promise<string | undefined> {
  for await (const item of s.client.list(chapterPath(s.chapterId, 'contacts'), { search: mobile })) {
    if (isRecord(item) && item['mobile'] === mobile) return str(item['id']);
  }
  return undefined;
}

/**
 * The account of this product for the contact, creating it when there is none yet. The body `idempotencyKey` is derived from the
 * contact id, the product and whether a card is asked for, so a retry sends the same one and a key never carries another body;
 * `accountCreated: false` is success. `withDigitalCard` asks for a digital card with the account (T-2279); the bank makes one only with a
 * new account ("Bulk create accounts" in docs/vendors/crowded/postman-2sBYArTsS6.md). The answer's `cardCreated` is not read: a repeat says true as well.
 */
export async function createAccount(s: AccountScope, contactId: string, opts: { withDigitalCard: boolean }): Promise<string> {
  const r = await s.client.post(chapterPath(s.chapterId, 'accounts'), { items: [{ contactId, product: s.product, withDigitalCard: opts.withDigitalCard }], idempotencyKey: uuidFromKey(`funding-${s.product}${opts.withDigitalCard ? '-card' : ''}:${contactId}`) });
  const res = isRecord(r.data) && Array.isArray(r.data['results']) ? r.data['results'][0] : undefined;
  if (!isRecord(res) || res['error'] === true) return failWith(s, 'PROVIDER_UNAVAILABLE', 'The funding provider could not provision the account');
  if (res['accountId'] !== undefined && res['accountId'] !== null) return str(res['accountId']);
  // `accountCreated: false` should carry the existing account's id; if it does not, find it by its contact.
  for await (const a of s.client.list(chapterPath(s.chapterId, 'accounts'))) {
    if (isRecord(a) && a['product'] === s.product && String(a['contactId']) === contactId) return str(a['id']);
  }
  return failWith(s, 'PROVIDER_UNAVAILABLE', 'The funding provider did not say which account it made');
}

/** An account of this product in this chapter: anything else (another product, another chapter's id, a missing one) is UNKNOWN_ACCOUNT. */
export async function readAccount(s: AccountScope, id: string): Promise<ContactAccountView> {
  const r = await s.client.get(chapterPath(s.chapterId, `accounts/${id}`));
  const a = r.data;
  if (!isRecord(a)) return failWith(s, 'PROVIDER_UNAVAILABLE', 'The funding provider sent an unreadable account');
  if (low(a['product']) !== s.product) return failWith(s, 'UNKNOWN_ACCOUNT', 'Unknown account');
  const status = ACCOUNT_STATUS[low(a['status'])];
  if (!status) return failWith(s, 'PROVIDER_UNAVAILABLE', 'The funding provider sent an account status we do not know');
  const balance = fromCents(a['balance'], a['currency']);
  const hold = fromCents(a['hold'] ?? 0, a['currency']);
  return { status, balance, hold, available: USD(balance.minor - hold.minor) };
}
