// CrowdedMemberAccounts (T-0699, REQ-INS-022, ADR-018 A1/A2): FundingAccountPort over Crowded's REST API. A member is a
// contact plus a `wallet` account in the platform chapter. Flag: none of its own (the registry wiring is T-0709).
//
// How the port's promises are kept on an API that gives less:
// - A contact create takes no idempotency key and no external id, so identity at Crowded is the MOBILE. Before a create the
//   adapter looks the contact up (`GET /contacts?search=<mobile>`, matched on the exact mobile) and adopts what it finds (a
//   create whose answer was lost). Our own records (the KeyLedger) say which PARTY a mobile belongs to: a different party
//   asking for it is DUPLICATE_MOBILE with no request sent. The mobile's entry is claimed by insert-if-absent before the first request
//   and then read back (T-2050), so of two parties asking at once one holds it, and it stays with that party whatever the vendor answers.
//   A party already bound claims it on its next call. Staff may release a claim the vendor holds no contact for (T-2051, `mobile-hold.ts`), and a contact has one owner.
//   A store may keep the first write of a key only, so the account id, learnt
//   after the party is bound, has an entry of its own: `member:account:<party>` (T-2044). One held inside the party entry is read too. If the ledger is lost, a contact found by mobile is adopted
//   whoever it was made for: the vendor holds no party, so that case cannot be told apart.
// - An account create takes a body `idempotencyKey` (a UUID v4, `uuidFromKey` of the contact id, so a retry sends the same one)
//   and answers `accountCreated: false` for a contact that already has the product: both are success. A per-item `error: true`
//   (`PROVISION_FAILED`, `CONTACT_NOT_FOUND`) is PROVIDER_UNAVAILABLE: the contact exists, so it is the vendor's trouble.
// - Refs are self-describing because Crowded's contact ids and account ids are numbers in separate id spaces: `c:<id>` is a
//   contact, `a:<id>` a wallet account, `t:<id>` a transaction. `account('c:7')` is UNKNOWN_ACCOUNT with no request, so a contact
//   id is never looked up as an account id. The caller keeps the party-to-ref mapping in `ops.external_ref` (T-0698).
// - Personal data is never persisted: the KeyLedger holds only HMAC-SHA256 values under a secret `hmacKey` (a keyed hash, never a
//   bare one: a mobile has too few possibilities for an unsalted hash to hide it) and vendor ids. Never put in an error, a
//   log line or a ref: the mobile, email, name, date of birth, the account number or the routing number (never read at all).
// - Status is read from the vendor each call: Active contact and Open/Frozen/Closed account; Failed is `rejected`. No retries
//   here (a 429, a 5xx or a transport error is PROVIDER_UNAVAILABLE for the calling workflow to retry).
// The contact, account and failure helpers live in `contact-accounts.ts` (T-1160), shared with the per-diem adapter; this class passes `wallet`.
// Open question (not decided here): a member whose contact is `rejected` cannot re-apply with corrected data; see the card.
import {
  FundingAccountError,
  type EnsureAccountInput,
  type EnsuredAccount,
  type FundingAccountErrorCode,
  type FundingAccountPort,
  type FundingAccountView,
  type FundingChapterView,
  type FundingTransaction,
  type ReleaseMobileResult,
} from '@zuz/ports';
import type { CrowdedClient } from './client.ts';
import { guardLedger, InMemoryKeyLedger, type KeyLedger } from './institution-banking.ts';
import { callCrowded, chapterPath, createAccount, findOrCreateContact, readAccount, type AccountScope, type ContactErrors, type ContactFailureCode } from './contact-accounts.ts';
import { claimMobile, contactIsFor, mobileState, ownContact, releaseTurn, vendorHoldsMobile } from './mobile-hold.ts';
import { E164, EMAIL, fromCents, fundingRef, isRecord, low, macOf, parseFundingRef, rowText, str, text, validDate } from './map.ts';

export interface CrowdedMemberAccountsOptions {
  client: CrowdedClient;
  /** The platform chapter's id at Crowded: where members' contacts and wallet accounts live. Required. */
  chapterId: string;
  /** A secret of at least 32 characters (from configuration; there is no default) keying every hash this adapter stores. */
  hmacKey: string;
  /** Remembers key, party and mobile bindings. In memory by default; production wires one that persists (as for the other Crowded adapters). */
  ledger?: KeyLedger;
  /** For the date-of-birth range check. */
  now?: () => Date;
}

/** A row that carries the vendor's collect payment id when it has one (the port's row has no such field, T-0698). */
export type CrowdedFundingTransaction = FundingTransaction & { collectPaymentId?: string };

/** A party's vendor ids. `accountId` is only read here: it is written to an entry of its own (T-2044). */
interface Binding {
  contactId: string;
  accountId?: string;
}

const fail = (code: FundingAccountErrorCode, message: string): never => {
  throw new FundingAccountError(code, message);
};

const ERRORS: ContactErrors = {
  isOwn: (e) => e instanceof FundingAccountError,
  make: (code, message) => new FundingAccountError(code, message),
};

export class CrowdedMemberAccounts implements FundingAccountPort {
  private readonly c: CrowdedClient;
  private readonly chapterId: string;
  /** The shared helpers' scope: this chapter, product `wallet`, this adapter's error class. */
  private readonly scope: AccountScope;
  private readonly key: string;
  private readonly ledger: KeyLedger;
  private readonly now: () => Date;

  constructor(opts: CrowdedMemberAccountsOptions) {
    if (typeof opts.hmacKey !== 'string' || opts.hmacKey.length < 32) throw new Error('CrowdedMemberAccounts needs an hmacKey of at least 32 characters');
    if (!/^[A-Za-z0-9_-]+$/.test(opts.chapterId ?? '')) throw new Error('CrowdedMemberAccounts needs the platform chapterId');
    this.c = opts.client;
    this.chapterId = opts.chapterId;
    this.scope = { client: opts.client, chapterId: opts.chapterId, errors: ERRORS, product: 'wallet' };
    this.key = opts.hmacKey;
    this.ledger = guardLedger(opts.ledger ?? new InMemoryKeyLedger(), () => fail('PROVIDER_UNAVAILABLE', 'The funding provider is not available'));
    this.now = opts.now ?? (() => new Date());
  }

  // ---- plumbing -----------------------------------------------------------------------------------------------

  /** Keyed hash, domain-separated by `scope`. */
  private mac(scope: string, ...parts: string[]): string {
    return macOf(this.key, scope, parts);
  }

  /** The shared failure mapper with this adapter's error class (see `callCrowded`). */
  private call<T>(fn: () => Promise<T>, opts: { missing?: ContactFailureCode; refusal?: boolean } = {}): Promise<T> {
    return callCrowded(ERRORS, fn, opts);
  }

  private path(rest: string): string {
    return chapterPath(this.chapterId, rest);
  }

  // ---- ensureAccount ------------------------------------------------------------------------------------------

  async ensureAccount(input: EnsureAccountInput, idempotencyKey: string): Promise<EnsuredAccount> {
    const v = this.validate(input, idempotencyKey);
    const dataMac = this.mac('data', v.firstName, v.lastName, v.email, v.mobile, v.dateOfBirth ?? '');
    const inputMac = this.mac('input', v.partyId, dataMac);
    const keyK = `member:key:${idempotencyKey}`;
    const partyK = `member:party:${v.partyId}`;
    const mobileK = this.mobileKey(v.mobile);

    const bound = await this.ledger.get(keyK);
    if (bound && bound.body !== inputMac) return fail('IDEMPOTENCY_CONFLICT', 'The idempotency key was used with different input');
    const party = await this.ledger.get(partyK);
    if (!bound && party && party.body !== dataMac) return fail('PARTY_CONFLICT', 'The party already has a contact with different details');

    let binding = party?.result as Binding | undefined;
    if (!binding) {
      // The mobile is claimed BEFORE any request, and read back: the first party to write it keeps it (T-2050), until staff release it.
      if ((await claimMobile(this.ledger, mobileK, v.partyId)) !== v.partyId) return fail('DUPLICATE_MOBILE', 'The mobile number belongs to another contact');
      const { id: contactId, created } = await this.call(() => findOrCreateContact(this.scope, v), { refusal: true });
      // Read after the contact is in hand (T-2051): once a mobile was released, the contact found with it may be another caller's. One this call created is the caller's (T-2068).
      if (!created && (await mobileState(this.ledger, mobileK)).released && !(await this.call(() => contactIsFor(this.scope, contactId, v)))) return fail('DUPLICATE_MOBILE', 'The mobile number belongs to another contact');
      if (!(await ownContact(this.ledger, this.contactKey(contactId), v.partyId))) return fail('DUPLICATE_MOBILE', 'The mobile number belongs to another contact');
      binding = { contactId };
      await this.ledger.put(partyK, { body: dataMac, result: binding });
    } else {
      await ownContact(this.ledger, this.contactKey(binding.contactId), v.partyId);
    }
    // A bound party's mobile is the one in this call (its details matched above). It is held again where a claim is missing (T-2050)
    // or was released while this call was in flight (T-2051).
    await claimMobile(this.ledger, mobileK, v.partyId);

    const result = await this.call(() => this.resolve(binding!, `member:account:${v.partyId}`));
    if (!bound) await this.ledger.put(keyK, { body: inputMac, result: null });
    return result;
  }

  private mobileKey(mobile: string): string {
    return `member:mobile:${this.mac('mobile', mobile)}`;
  }

  private contactKey(contactId: string): string {
    return `member:contact:${this.chapterId}:${contactId}`;
  }

  // ---- releaseMobile ------------------------------------------------------------------------------------------

  async releaseMobile(input: { partyId: string; mobile: string }): Promise<ReleaseMobileResult> {
    const { partyId, mobile } = input;
    if (!text(partyId) || typeof mobile !== 'string' || !E164.test(mobile)) return fail('VALIDATION_FAILED', 'partyId and an E.164 mobile are required');
    const mobileK = this.mobileKey(mobile);
    const state = await mobileState(this.ledger, mobileK);
    if (state.holder !== partyId) return { released: false };
    const binding = (await this.ledger.get(`member:party:${partyId}`))?.result as Binding | undefined;
    if (await this.call(() => vendorHoldsMobile(this.scope, binding?.contactId, mobile))) return fail('DUPLICATE_MOBILE', 'The funding provider holds a contact with this mobile');
    return { released: await releaseTurn(this.ledger, mobileK, state.turn, partyId) };
  }

  private validate(input: EnsureAccountInput, key: string): Required<Omit<EnsureAccountInput, 'dateOfBirth'>> & { dateOfBirth?: string } {
    const i = input as Partial<Record<keyof EnsureAccountInput, unknown>>;
    if (typeof key !== 'string' || key.length < 8 || key.length > 128) return fail('VALIDATION_FAILED', 'The idempotency key must be 8 to 128 characters');
    if (!text(i.partyId)) return fail('VALIDATION_FAILED', 'partyId is required');
    if (!text(i.firstName) || !text(i.lastName)) return fail('VALIDATION_FAILED', 'A first and last name are required');
    if (typeof i.email !== 'string' || !EMAIL.test(i.email)) return fail('VALIDATION_FAILED', 'email is not valid');
    if (typeof i.mobile !== 'string' || !E164.test(i.mobile)) return fail('VALIDATION_FAILED', 'mobile must be E.164');
    if (i.dateOfBirth !== undefined && (typeof i.dateOfBirth !== 'string' || !validDate(i.dateOfBirth, this.now()))) return fail('VALIDATION_FAILED', 'dateOfBirth must be a past YYYY-MM-DD date');
    return {
      partyId: i.partyId,
      firstName: i.firstName.trim(),
      lastName: i.lastName.trim(),
      email: i.email.toLowerCase(),
      mobile: i.mobile,
      ...(i.dateOfBirth !== undefined ? { dateOfBirth: i.dateOfBirth } : {}),
    };
  }

  /** The contact's and account's current state, creating the wallet account when there is none yet. */
  private async resolve(binding: Binding, accountK: string): Promise<EnsuredAccount> {
    const contactRef = fundingRef('c', binding.contactId);
    const contact = await this.c.get(this.path(`contacts/${binding.contactId}`));
    if (!isRecord(contact.data)) return fail('PROVIDER_UNAVAILABLE', 'The funding provider sent an unreadable contact');
    const status = low(contact.data['status']);
    if (status === 'failed') return { contactRef, status: 'rejected' };
    if (status === 'archived') return { contactRef, status: 'archived' };
    if (status !== 'active') return fail('PROVIDER_UNAVAILABLE', 'The funding provider sent a contact status we do not know');

    let accountId = binding.accountId ?? ((await this.ledger.get(accountK))?.result as string | undefined);
    if (!accountId) {
      accountId = await createAccount(this.scope, binding.contactId, { withDigitalCard: false });
      // The vendor's create is keyed by the contact, so a concurrent call has the same id to write.
      await this.ledger.put(accountK, { body: '', result: accountId });
    }
    const view = await readAccount(this.scope, accountId);
    return { contactRef, accountRef: fundingRef('a', accountId), status: view.status };
  }

  // ---- reads --------------------------------------------------------------------------------------------------

  async account(accountRef: string): Promise<FundingAccountView> {
    const id = parseFundingRef('a', accountRef);
    if (!id) return fail('UNKNOWN_ACCOUNT', 'Unknown account');
    return this.call(() => readAccount(this.scope, id), { missing: 'UNKNOWN_ACCOUNT' });
  }

  async chapter(): Promise<FundingChapterView> {
    return this.call(async () => {
      for await (const a of this.c.list(this.path('accounts'))) {
        if (isRecord(a) && low(a['product']) === 'checking' && low(a['status']) === 'open') return { checking: fromCents(a['balance'], a['currency']) };
      }
      return fail('PROVIDER_UNAVAILABLE', 'The platform chapter has no open checking account');
    });
  }

  async *transactions(input: { accountRef: string; from: string; to: string }): AsyncGenerator<CrowdedFundingTransaction> {
    const id = parseFundingRef('a', input.accountRef);
    if (!id) return fail('UNKNOWN_ACCOUNT', 'Unknown account');
    const from = Date.parse(input.from);
    const to = Date.parse(input.to);
    if (Number.isNaN(from) || Number.isNaN(to)) return fail('VALIDATION_FAILED', 'from and to must be ISO instants');
    await this.call(() => readAccount(this.scope, id), { missing: 'UNKNOWN_ACCOUNT' });
    const seen = new Set<string>();
    const rows = this.c.list(this.path(`accounts/${id}/transactions`), { 'filter[createdAt][min]': new Date(from).toISOString(), 'filter[createdAt][max]': new Date(to).toISOString() });
    for (;;) {
      const next = await this.call(() => rows.next());
      if (next.done) return;
      const t = await this.call(async () => this.toTransaction(next.value)); // a pure mapping, wrapped for the error set
      const at = Date.parse(t.postedAt);
      // The vendor's max is inclusive and our `to` is not; its min we repeat, as a guard.
      if (at < from || at >= to || seen.has(t.transactionRef)) continue;
      seen.add(t.transactionRef);
      yield t;
    }
  }

  private toTransaction(row: unknown): CrowdedFundingTransaction {
    if (!isRecord(row)) return fail('PROVIDER_UNAVAILABLE', 'The funding provider sent an unreadable transaction');
    const direction = low(row['direction']);
    if (direction !== 'credit' && direction !== 'debit') return fail('PROVIDER_UNAVAILABLE', 'The funding provider sent a transaction direction we do not know');
    const amount = fromCents(row['amount']);
    const created = typeof row['createdAt'] === 'string' ? new Date(row['createdAt']) : undefined;
    if (amount.minor <= 0n || !created || Number.isNaN(created.getTime())) return fail('PROVIDER_UNAVAILABLE', 'The funding provider sent a transaction we cannot read');
    const cp = row['collectPaymentId'];
    return {
      transactionRef: fundingRef('t', str(row['id'])),
      kind: direction,
      amount,
      postedAt: created.toISOString(),
      // The vendor's text: untrusted, passed through as data only.
      description: rowText(row),
      ...(cp !== undefined && cp !== null && cp !== '' ? { collectPaymentId: str(cp) } : {}),
    };
  }
}
