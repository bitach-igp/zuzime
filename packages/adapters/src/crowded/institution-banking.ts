// CrowdedInstitutionBankingAdapter (T-0648, REQ-INS-022, REQ-INS-024): InstitutionBankingPort over Crowded's REST API.
// Flag: institutions.usBanking (config/flags.json), default off; no vendor id leaves here except as an opaque `*Ref`
// string for ops.external_ref. Refs: an entity is a chapter id; a collection, intent and payment are
// `<chapter>:<id>[:<id>]` because Crowded addresses them under their chapter.
//
// What Crowded's API does not give us, and how this adapter covers it:
// - Organization, chapter, collection and contact creates take no idempotency key. A create first looks the object up
//   by name (organizations, chapters, collections) and reuses a match; and a KeyLedger remembers key -> result
//   (and body, so the same key with another body is IDEMPOTENCY_CONFLICT). The default ledger is in memory: production
//   wires one that persists (T-0650). Creates that do take a key (sub-accounts, payments) send a UUIDv5 of ours.
// - Crowded does not keep anything of ours but a name: an organization takes an ein or metadata without complaint and
//   returns neither (checked against the sandbox, T-0657), and two organizations may share a name. So an organization
//   and its chapter are named `<legal name> [<our institution id>]` and found again by that closing tag (a search on the
//   id, then a match on the end of the name), never by the legal name: an institution has one entity whatever legal name
//   a retry gives, and two institutions with the same legal name stay two. The search for an entity or a sub-account is
//   bounded in pages and time (T-2236): one cut short is PROVIDER_UNAVAILABLE and nothing is created. A
//   collection's title is payer-facing and capped at 50, so it carries no tag: a retry reuses a same-titled, same-amount
//   collection that no other key has claimed (the claim is noted in the ledger), so two fee items that look alike get
//   two collections. With the ledger lost entirely, two look-alike fee items cannot be told apart (the objects are
//   interchangeable, but a retry may then be given the other one's ref).
// - A sub-account create takes a key but never answers a repeat with the first sub-account (a repeat is a 500, a full
//   quota a 429; T-0696). So it too is looked up by its exact name `Institution <id>` under the same parent, before the
//   post and again after one that ends unknown, claimed like a collection, and a 429 is a quota error, never retried.
// - An intent create takes no key either, and its answer can be lost. `findPaymentPage` (T-2002) resolves that by a read: the key ledger, else the
//   collection's own intents (`GET .../intents`, whose items carry the contact's name and email); a list that is malformed or shorter than its `total` is
//   `incomplete`, never "none". The caller keeps two creates for one key apart. A 409
//   on a collection or an intent create does not say what Crowded holds: it is PROVIDER_UNAVAILABLE, never our IDEMPOTENCY_CONFLICT.
//   Elsewhere a 409 is read by its reason: one that names our key is IDEMPOTENCY_CONFLICT, any other is Crowded's refusal (REJECTED).
//   With `own`, the funder's intent of that id is answered also when it is listed with no https address: its `paymentUrl` is then empty.
// - A payment intent needs the payer's IP and consent. The port carries neither, and an adapter must not assert
//   consent for someone: the caller supplies `payer` explicitly, or createPaymentPage refuses.
// - Quoting an ACH needs a saved counterparty (`collectionCounterpartyRef`, Zuz's collection account), set up by ops.
// - Crowded documents no arrival date for an ACH, so `quoteAch` returns none; no `settled` status, so `sent` is as far as
//   it goes; book transfers are checking <-> contact accounts only, so a transfer to a sub-account uses the
//   parent-to-sub-account funding call, and only that direction.
// - A pooled account (no number of its own) is not something Crowded offers as far as its docs say: every sub-account
//   has its own deposit account, so `hasOwnAccountNumber` is true.
// Never returned or logged: the account number (last four only), names, emails, mobiles, officers, or the token.
import { createHash } from 'node:crypto';
import { type Money } from '@zuz/domain';
import {
  InstitutionBankingError,
  isAddenda,
  requireUsd,
  type AchStatus,
  type ApplicationStatus,
  type BankTransaction,
  type CollectedPayment,
  type FoundPaymentPage,
  type Funder,
  type Holder,
  type InboundEvent,
  type InstitutionBankingPort,
  type WebhookResult,
} from '@zuz/ports';
import { checkingAccountId } from './book.ts';
import { CrowdedApiError, CrowdedTransportError, type CrowdedClient, type ListBound } from './client.ts';
import { achStatus, applicationStatus, collectedStatus, date, fromCents, isRecord, last4, parseRef, perDiemRef, ref, rowText, splitName, str, toCents, uuidFromKey } from './map.ts';

/** Remembers key -> result (with the body it was made for) so a retry answers the same object. */
export interface KeyLedger {
  get(key: string): Promise<{ body: string; result: unknown } | undefined>;
  put(key: string, entry: { body: string; result: unknown }): Promise<void>;
  /**
   * Insert if absent, atomically: true when this call stored the entry, false when one was already there (it is left as it was).
   * A claim between concurrent callers needs it; a store that cannot offer it leaves this out and the caller falls back to a
   * read then a write (T-0735).
   */
  putIfAbsent?(key: string, entry: { body: string; result: unknown }): Promise<boolean>;
}

/** A ledger whose every failure is `unavailable()` with fixed text (a storage error can carry a connection string or a row). */
export function guardLedger(inner: KeyLedger, unavailable: () => never): KeyLedger {
  const absent = inner.putIfAbsent?.bind(inner);
  return {
    get: (key) => inner.get(key).catch(unavailable),
    put: (key, entry) => inner.put(key, entry).catch(unavailable),
    ...(absent ? { putIfAbsent: (key: string, entry: { body: string; result: unknown }) => absent(key, entry).catch(unavailable) } : {}),
  };
}

export class InMemoryKeyLedger implements KeyLedger {
  private readonly m = new Map<string, { body: string; result: unknown }>();
  async get(key: string) {
    return this.m.get(key);
  }
  async put(key: string, entry: { body: string; result: unknown }) {
    this.m.set(key, entry);
  }
  async putIfAbsent(key: string, entry: { body: string; result: unknown }) {
    if (this.m.has(key)) return false;
    this.m.set(key, entry);
    return true;
  }
}

export interface CrowdedInstitutionBankingOptions {
  client: CrowdedClient;
  ledger?: KeyLedger;
  /** One of Crowded's business verticals; chapters need one. */
  businessVertical?: string;
  /** The contact for sub-accounts (Crowded wants an owner or an email). Required to create one. */
  subAccountEmail?: string;
  /** Crowded's id of the saved counterparty for Zuz's US collection account. Required to quote an ACH. */
  collectionCounterpartyRef?: string;
  /** The payer's IP and consent for payment intents. Required to create a payment page; never assumed. */
  payer?: { ip: string; consented: true };
  /** The wait between retries of an in-flight ACH (T-0695). Injected so tests never sleep; defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Verifies the webhook signature over the raw body (T-0649 provides the HMAC one). Without it every webhook is refused. */
  verifyWebhookSignature?: (headers: Record<string, string>, rawBody: string) => boolean | Promise<boolean>;
}

/** The limit of one search made before an entity or sub-account create: with its calls, well inside the time a link's claim lasts. */
const SEARCH_BOUND: ListBound = { maxPages: 10, maxMs: 20_000 };
const bigintJson = (_k: string, v: unknown): unknown => (typeof v === 'bigint' ? v.toString() : v);
/** Crowded's smallest collection and ACH: $1.00. */
const MIN_CENTS = 100n;
/** Waits before each retry of an ACH create Crowded answers 409 DUPLICATE_REQUEST (in flight): three retries (T-0695). */
const IN_FLIGHT_WAITS_MS = [1000, 2000, 4000] as const;
const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const isDuplicate = (e: unknown): boolean => e instanceof CrowdedApiError && (e.status === 409 || e.code === 'DUPLICATE_REQUEST');
/**
 * Only this answer means "in flight, retry shortly": any other 409 is not retried (T-0695). The live sandbox answers
 * `{"type":"ConflictException","message":"DUPLICATE_REQUEST: ..."}` with no `code` field (observed 2026-11-10), so the
 * marker is read from the code or from the start of the message.
 */
const isInFlight = (e: unknown): boolean =>
  e instanceof CrowdedApiError && e.status === 409 && (e.code === 'DUPLICATE_REQUEST' || e.message.startsWith('DUPLICATE_REQUEST'));

/** A conflict about the idempotency key we sent: Crowded's DUPLICATE_REQUEST, as a code or a message marker, or a 409 whose message names the key. */
const namesOurKey = (e: CrowdedApiError): boolean => e.code === 'DUPLICATE_REQUEST' || (e.status === 409 && (e.message.startsWith('DUPLICATE_REQUEST') || /idempotency[ _-]?key/i.test(e.message)));

export class CrowdedInstitutionBankingAdapter implements InstitutionBankingPort {
  private readonly c: CrowdedClient;
  private readonly ledger: KeyLedger;
  private readonly o: CrowdedInstitutionBankingOptions;

  constructor(opts: CrowdedInstitutionBankingOptions) {
    this.o = opts;
    this.c = opts.client;
    this.ledger = guardLedger(opts.ledger ?? new InMemoryKeyLedger(), () => {
      throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'The ledger is not available');
    });
  }

  // ---- plumbing -----------------------------------------------------------------------------------------------

  /** Maps Crowded's failures to the port's closed set. Unknown responses fail secure as PROVIDER_UNAVAILABLE. */
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof InstitutionBankingError) throw e;
      if (e instanceof CrowdedTransportError) throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'Crowded could not be reached');
      if (e instanceof CrowdedApiError) {
        if (e.isAuth || e.isOutage) throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'Crowded is not available');
        if (e.isMissing) throw new InstitutionBankingError('NOT_FOUND', 'Crowded does not know that object');
        if (e.code === 'CANNOT_CANCEL') throw new InstitutionBankingError('NOT_CANCELLABLE', 'The payment can no longer be cancelled');
        if (namesOurKey(e)) throw new InstitutionBankingError('IDEMPOTENCY_CONFLICT', 'Crowded saw that key with another request');
        if (e.status === 409) throw new InstitutionBankingError('REJECTED', 'Crowded refused the request');
        if (e.status === 400 || e.status === 422) throw new InstitutionBankingError('VALIDATION_FAILED', e.message);
      }
      throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'Unexpected answer from Crowded');
    }
  }

  /**
   * Same key + same body answers the remembered result; the same key with another body is IDEMPOTENCY_CONFLICT, decided
   * from the ledger before anything is sent. Only a SHA-256 of the body is kept, never the body: it holds names, emails
   * and an EIN. `before` runs after a ledger miss and before the create (a read that must pass first).
   */
  private async idem<T>(scope: string, key: string, body: unknown, make: () => Promise<T>, before?: () => Promise<void>): Promise<T> {
    const prior = await this.remembered<T>(scope, key, body);
    if (prior) return prior.result;
    await before?.();
    const result = await make();
    await this.remember(scope, key, body, result);
    return result;
  }
  private async remembered<T>(scope: string, key: string, body: unknown): Promise<{ result: T } | undefined> {
    const prior = await this.ledger.get(`${scope}:${key}`);
    if (prior && prior.body !== digestOf(body)) throw new InstitutionBankingError('IDEMPOTENCY_CONFLICT', 'Idempotency key reused with a different body');
    return prior ? { result: prior.result as T } : undefined;
  }
  private remember(scope: string, key: string, body: unknown, result: unknown): Promise<void> {
    return this.ledger.put(`${scope}:${key}`, { body: digestOf(body), result });
  }

  /** A create that takes no key: a 409 says nothing about what Crowded holds, so it is an unread answer. */
  private async keyless(path: string, body: unknown): Promise<Record<string, unknown>> {
    try {
      return (await this.c.post(path, body)).data as Record<string, unknown>;
    } catch (e) {
      if (isDuplicate(e)) throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'Crowded answered a conflict');
      throw e;
    }
  }

  private async note(key: string, value: string): Promise<void> {
    await this.ledger.put(key, { body: '', result: value });
  }
  private async noted(key: string): Promise<string | undefined> {
    const e = await this.ledger.get(key);
    return typeof e?.result === 'string' ? e.result : undefined;
  }

  /**
   * A call that moves money. Crowded dedupes a repeated `idempotencyKey` for about 48 hours. A 409 here is never read as
   * our own IDEMPOTENCY_CONFLICT (the ledger decides that): it means Crowded may already hold this payment, so the
   * outcome is unknown. The caller must read it back and must not resend under a new key.
   * `retryInFlight` (the ACH create only, T-0695): Crowded documents a 409 DUPLICATE_REQUEST there as "another request
   * with this key is being processed, retry shortly" and answers the retry with the payment the first request made. So
   * the same call, with the SAME wire key, is repeated after 1 s, 2 s, 4 s; a 409 that outlasts those is OUTCOME_UNKNOWN.
   * Only a 409 is retried: a network error or a 5xx surfaces at once, as before.
   */
  private async moneyCall<T>(fn: () => Promise<T>, retryInFlight = false): Promise<T> {
    const sleep = this.o.sleep ?? realSleep;
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (!isDuplicate(e)) throw e;
        const wait = retryInFlight && isInFlight(e) ? IN_FLIGHT_WAITS_MS[attempt] : undefined;
        if (wait === undefined) {
          throw new InstitutionBankingError('OUTCOME_UNKNOWN', 'Crowded may already hold this payment: read it back before retrying, and do not resend under a new key');
        }
        await sleep(wait);
      }
    }
  }

  /**
   * The chapter's own open account: its checking product (T-1665). The chapter's accounts list also holds the wallets of its contacts, and the
   * sandbox lists them before the checking account (observed on the sandbox 2026-12-17), so the first open account of any product is not the chapter's. A
   * chapter with no open checking account is not approved (the same rule as `checkingAccountId` in book.ts).
   */
  private async openAccount(chapterId: string): Promise<{ id: string; balance: Money; accountNumber: unknown }> {
    for await (const a of this.c.list(`/chapters/${chapterId}/accounts`)) {
      if (isRecord(a) && String(a['product']).toLowerCase() === 'checking' && String(a['status']).toLowerCase() === 'open') return { id: str(a['id']), balance: fromCents(a['balance'], a['currency']), accountNumber: a['accountNumber'] };
    }
    throw new InstitutionBankingError('NOT_APPROVED', 'The application is not approved');
  }

  private async findByName(path: string, search: string, query: Record<string, string>, matches: (item: Record<string, unknown>) => boolean): Promise<string | undefined> {
    for await (const item of this.c.list(path, { search, ...query }, 100, SEARCH_BOUND)) {
      if (isRecord(item) && matches(item)) return str(item['id']);
    }
    return undefined;
  }

  /**
   * The sub-account of `parent` named `name`, if there is one: `GET /chapters?search=` lists sub-accounts as chapters, so an
   * exact name is matched and then its parent checked (the list item's `parentChapterId` or `masterChapterId` when it has
   * one, else `GET /chapters/{id}`, else our own `parent:` note); a same-named chapter of another parent, or one whose
   * parent cannot be told, is not ours. A match another key has claimed is VALIDATION_FAILED, never handed to this key.
   */
  private async findSubAccount(parent: string, name: string, key: string): Promise<string | undefined> {
    for await (const item of this.c.list('/chapters', { search: name }, 100, SEARCH_BOUND)) {
      if (!isRecord(item) || item['name'] !== name) continue;
      const id = str(item['id']);
      if (!(await this.isSubAccountOf(item, id, parent))) continue;
      const owner = await this.noted(`claim:${parent}:${id}`);
      if (owner !== undefined && owner !== key) throw new InstitutionBankingError('VALIDATION_FAILED', 'That sub-account already belongs to another request');
      return id;
    }
    return undefined;
  }

  private async isSubAccountOf(listed: Record<string, unknown>, id: string, parent: string): Promise<boolean> {
    const parentOf = (o: Record<string, unknown>): string | undefined => {
      const p = o['parentChapterId'] ?? o['masterChapterId'];
      return typeof p === 'string' || typeof p === 'number' ? String(p) : undefined;
    };
    let p = parentOf(listed);
    if (p === undefined) {
      try {
        const r = await this.c.get(`/chapters/${id}`);
        p = isRecord(r.data) ? parentOf(r.data) : undefined;
      } catch (e) {
        if (!(e instanceof CrowdedApiError && e.isMissing)) throw e;
      }
    }
    return p !== undefined ? p === parent : (await this.noted(`parent:${id}`)) === parent;
  }

  // ---- entity, application, account -----------------------------------------------------------------------------

  async createEntity(input: { holder: Holder; institutionId: string; legalName: string; ein: string; idempotencyKey: string }): Promise<{ entityRef: string }> {
    const legal = input.legalName.trim();
    if (!legal || legal.length > 255 || !/^\d{2}-?\d{7}$/.test(input.ein)) throw new InstitutionBankingError('VALIDATION_FAILED', 'A legal name and a 9-digit EIN are required');
    // Our id goes in the name (the only field Crowded keeps); it must be a plain identifier so it cannot fake or break the tag.
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{3,63}$/.test(input.institutionId)) throw new InstitutionBankingError('VALIDATION_FAILED', 'An institution id is a plain identifier');
    const tag = ` [${input.institutionId}]`;
    const name = `${legal}${tag}`;
    if (name.length > 255) throw new InstitutionBankingError('VALIDATION_FAILED', 'The legal name is too long once our id is added');
    // Ours by the closing tag alone: our id holds no bracket or space, so another id's name cannot end with it.
    const ours = (o: Record<string, unknown>) => String(o['name']).endsWith(tag);
    return this.call(() =>
      this.idem('entity', input.idempotencyKey, input, async () => {
        const orgId = (await this.findByName('/organizations', input.institutionId, {}, ours)) ?? str(((await this.c.post('/organizations', { name })).data as Record<string, unknown>)['id']);
        const chapterId =
          (await this.findByName('/chapters', input.institutionId, { 'filter[organizationId]': orgId }, ours)) ??
          str(((await this.c.post('/chapters', { name, organizationId: orgId, businessVertical: this.o.businessVertical ?? 'EducationalServices' })).data as Record<string, unknown>)['id']);
        await this.note(`holder:${chapterId}`, input.holder);
        return { entityRef: chapterId };
      }),
    );
  }

  async startApplication(input: { entityRef: string; applicantIp: string }): Promise<{ formUrl: string }> {
    if (!/^[0-9a-f.:]{3,45}$/i.test(input.applicantIp)) throw new InstitutionBankingError('VALIDATION_FAILED', 'applicantIp must be an IP address');
    return this.call(async () => {
      const r = await this.c.post(`/chapters/${parseRef(input.entityRef, 1)[0]}/applications/form`, { contactIp: input.applicantIp });
      const url = isRecord(r.data) ? r.data['url'] : undefined;
      if (typeof url !== 'string' || !/^https:\/\//.test(url)) throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'Crowded gave no application form');
      return { formUrl: url };
    });
  }

  async applicationStatus(entityRef: string): Promise<ApplicationStatus> {
    const [chapterId] = parseRef(entityRef, 1);
    try {
      return await this.call(async () => {
        const r = await this.c.get(`/chapters/${chapterId}/applications`);
        return applicationStatus(isRecord(r.data) ? r.data['status'] : undefined);
      });
    } catch (e) {
      // 400: nothing submitted yet, so the application is pending.
      if (e instanceof InstitutionBankingError && e.code === 'VALIDATION_FAILED') return 'pending';
      throw e;
    }
  }

  async account(entityRef: string): Promise<{ accountRef: string; balance: Money; last4: string }> {
    return this.call(async () => {
      const a = await this.openAccount(parseRef(entityRef, 1)[0]!);
      return { accountRef: a.id, balance: a.balance, last4: last4(a.accountNumber) };
    });
  }

  async createSubAccount(input: { entityRef: string; institutionId: string; idempotencyKey: string }): Promise<{ subAccountRef: string; hasOwnAccountNumber: boolean }> {
    const [parent] = parseRef(input.entityRef, 1);
    if ((await this.noted(`holder:${parent}`)) === 'institution' || (await this.noted(`parent:${parent}`)) !== undefined) {
      throw new InstitutionBankingError('VALIDATION_FAILED', 'Only a platform entity has sub-accounts');
    }
    if (!this.o.subAccountEmail) throw new InstitutionBankingError('VALIDATION_FAILED', 'No contact is configured for sub-accounts');
    return this.call(() =>
      this.idem(
        'sub',
        input.idempotencyKey,
        input,
        async () => {
          // Crowded never answers a repeat of a sub-account create with the first one (a repeat of the same key is a 500,
          // a full quota a 429; observed 2026-11-10, T-0696), so a sub-account is looked up by name before it is posted and
          // again after a post whose outcome is unknown, never retried under the same key.
          const name = `Institution ${input.institutionId}`;
          let id = await this.findSubAccount(parent!, name, input.idempotencyKey);
          if (id === undefined) {
            try {
              const r = await this.c.post(`/chapters/${parent}/subaccounts`, { name, email: this.o.subAccountEmail, idempotencyKey: uuidFromKey(`sub:${input.idempotencyKey}`) });
              id = str((r.data as Record<string, unknown>)['id']);
            } catch (e) {
              if (e instanceof CrowdedApiError && e.status === 429) {
                throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', "Crowded's sub-account quota for this tenant is full (429): raise it with Crowded before trying again");
              }
              // A 4xx other than 409 is a refusal: nothing was made. A transport error, a 5xx or a 409 may have followed a create.
              const unknown = e instanceof CrowdedTransportError || (e instanceof CrowdedApiError && (e.status >= 500 || e.status === 409));
              if (!unknown) throw e;
              try {
                id = await this.findSubAccount(parent!, name, input.idempotencyKey);
              } catch (again) {
                throw again instanceof InstitutionBankingError && again.code === 'VALIDATION_FAILED' ? again : e;
              }
              if (id === undefined) throw e;
            }
          }
          await this.note(`claim:${parent}:${id}`, input.idempotencyKey);
          await this.note(`parent:${id}`, parent!);
          return { subAccountRef: id, hasOwnAccountNumber: true };
        },
        async () => void (await this.openAccount(parent!)),
      ),
    );
  }

  // ---- collections ----------------------------------------------------------------------------------------------

  async createCollection(input: { entityRef: string; title: string; amount: Money; idempotencyKey: string }): Promise<{ collectionRef: string }> {
    requireUsd(input.amount);
    const title = input.title.trim();
    if (!title || title.length > 50) throw new InstitutionBankingError('VALIDATION_FAILED', 'A collection needs a title of at most 50 characters');
    const [chapterId] = parseRef(input.entityRef, 1);
    return this.call(() =>
      this.idem(
        'collection',
        input.idempotencyKey,
        input,
        async () => {
          if (input.amount.minor < MIN_CENTS) throw new InstitutionBankingError('VALIDATION_FAILED', 'A collection is at least $1.00');
          // Reuse a same-titled, same-amount collection only if no other key has claimed it; then claim it (T-0657).
          let found: string | undefined;
          for await (const item of this.c.list(`/chapters/${chapterId}/collections`, { search: title })) {
            if (!isRecord(item) || item['title'] !== title || !sameCents(item['requestedAmount'], input.amount)) continue;
            const owner = await this.noted(`claim:${chapterId}:${str(item['id'])}`);
            if (owner === undefined || owner === input.idempotencyKey) {
              found = str(item['id']);
              break;
            }
          }
          const id = found ?? str((await this.keyless(`/chapters/${chapterId}/collections`, { title, requestedAmount: toCents(input.amount) }))['id']);
          await this.note(`claim:${chapterId}:${id}`, input.idempotencyKey);
          return { collectionRef: ref(chapterId!, id) };
        },
        async () => void (await this.openAccount(chapterId!)),
      ),
    );
  }

  async createPaymentPage(input: { collectionRef: string; funder: Funder; idempotencyKey: string }): Promise<{ intentRef: string; paymentUrl: string }> {
    const [chapterId, collectionId] = parseRef(input.collectionRef, 2);
    const f = input.funder;
    const mobile = f.mobile.startsWith('+') ? f.mobile : `+${f.mobile}`;
    if (!f.name.trim() || !f.email.includes('@') || !/^\+\d{7,15}$/.test(mobile)) throw new InstitutionBankingError('VALIDATION_FAILED', 'A funder needs a name, an email and a mobile');
    if (!this.o.payer) throw new InstitutionBankingError('VALIDATION_FAILED', 'No payer consent is configured for payment pages');
    const payer = this.o.payer;
    return this.call(() =>
      this.idem('intent', input.idempotencyKey, input, async () => {
        const col = await this.c.get(`/chapters/${chapterId}/collections/${collectionId}`);
        const requestedAmount = toCents(fromCents(isRecord(col.data) ? col.data['requestedAmount'] : undefined));
        const { firstName, lastName } = splitName(f.name);
        const d = await this.keyless(`/chapters/${chapterId}/collections/${collectionId}/intents`, { firstName, lastName, email: f.email, mobile, requestedAmount, payerIp: payer.ip, userConsented: payer.consented });
        return { intentRef: ref(chapterId!, collectionId!, str(d['id'])), paymentUrl: pageUrl(d) ?? noPage() };
      }),
    );
  }

  async findPaymentPage(input: { collectionRef: string; funder: Funder; idempotencyKey: string; taken: readonly string[]; own?: string }): Promise<FoundPaymentPage> {
    const [chapterId, collectionId] = parseRef(input.collectionRef, 2);
    const { taken, own, ...body } = input;
    return this.call(async () => {
      const known = (await this.ledger.get(`intent:${input.idempotencyKey}`))?.result as { intentRef: string } | undefined;
      if (known && (own === undefined || known.intentRef === own)) return { page: (await this.remembered<{ intentRef: string; paymentUrl: string }>('intent', input.idempotencyKey, body))!.result, strays: [] };
      const { intents, whole } = await this.intentsOf(`/chapters/${chapterId}/collections/${collectionId}/intents`);
      const strays: string[] = [];
      for (const [id, i] of intents) {
        const intentRef = ref(chapterId!, collectionId!, id);
        if (taken.includes(intentRef)) continue;
        const url = pageUrl(i);
        // The linked page is this funder's whether or not its address can be shown; any other page is an answer only with one.
        if ((own === undefined ? url !== undefined : intentRef === own) && isFunder(i, input.funder)) return { page: { intentRef, paymentUrl: url ?? '' }, strays: [] };
        strays.push(intentRef);
      }
      return { strays, ...(whole ? {} : { incomplete: true as const }) };
    });
  }

  /**
   * Every intent of a collection by its id, and whether the list was whole: every page an array of objects with an id (flat or nested, as `CrowdedClient.list`
   * reads them), and as many different ones as `total` says. That client reads another shape as an empty page, and here "none" lets a page be made.
   */
  private async intentsOf(path: string): Promise<{ intents: Map<string, Record<string, unknown>>; whole: boolean }> {
    const intents = new Map<string, Record<string, unknown>>();
    for (let offset = 0; ; ) {
      const r = await this.c.get(path, { 'pagination[limit]': 100, 'pagination[offset]': offset });
      const body = isRecord(r.data) ? r.data : { data: r.data, meta: r.meta };
      const meta = isRecord(body['meta']) ? body['meta'] : r.meta;
      const total = isRecord(meta['pagination']) ? meta['pagination']['total'] : undefined;
      const items = body['data'];
      if (!Array.isArray(items) || typeof total !== 'number') return { intents, whole: false };
      for (const i of items as unknown[]) {
        const id = isRecord(i) ? i['id'] : undefined;
        if (!isRecord(i) || (typeof id !== 'number' && (typeof id !== 'string' || id === ''))) return { intents, whole: false };
        intents.set(String(id), i);
      }
      offset += items.length;
      if (offset >= total) return { intents, whole: intents.size >= total };
      if (items.length === 0) return { intents, whole: false };
    }
  }

  async *collectPayments(input: { entityRef: string; since: Date }): AsyncIterable<CollectedPayment> {
    const [chapterId] = parseRef(input.entityRef, 1);
    const seen = new Set<string>();
    const rows = this.c.list('/collect-payments', { 'filter[chapterId]': chapterId, 'filter[createdAt][min]': input.since.toISOString() });
    for await (const item of this.guard(rows)) {
      if (!isRecord(item)) continue;
      const status = collectedStatus(item['status']);
      if (status === undefined) continue;
      const id = str(item['id']);
      if (seen.has(id)) continue;
      seen.add(id);
      const collection = str((item['collectRequest'] as Record<string, unknown> | undefined)?.['id']);
      const intent = str((item['intent'] as Record<string, unknown> | undefined)?.['id']);
      // `amount` includes the fee. Where the payer covered it, the fee item's amount is what is left (Q13 in the vendor notes).
      const gross = fromCents(item['amount']);
      const fee = item['feeCovered'] === true && item['fee'] !== undefined ? fromCents(item['fee']) : undefined;
      if (fee && (fee.minor < 0n || fee.minor >= gross.minor)) throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'Crowded sent a fee that does not fit the payment');
      const amount = fee ? { ...gross, minor: gross.minor - fee.minor } : gross;
      yield { paymentRef: ref(chapterId!, id), intentRef: ref(chapterId!, collection, intent), collectionRef: ref(chapterId!, collection), amount, status, paidAt: date(item['updatedAt'] ?? item['createdAt']) };
    }
  }

  // ---- ACH and book transfers -----------------------------------------------------------------------------------

  async quoteAch(input: { entityRef: string; amount: Money }): Promise<{ fee: Money; arrivesOn?: string }> {
    requireUsd(input.amount);
    if (input.amount.minor < MIN_CENTS) throw new InstitutionBankingError('VALIDATION_FAILED', 'An ACH is at least $1.00');
    if (!this.o.collectionCounterpartyRef) throw new InstitutionBankingError('VALIDATION_FAILED', 'No collection account is configured to quote against');
    const [chapterId] = parseRef(input.entityRef, 1);
    return this.call(async () => {
      await this.openAccount(chapterId!);
      const r = await this.c.post(`/chapters/${chapterId}/payments/quotes/ach`, { amount: toCents(input.amount), applyFee: true, sameDay: false, counterpartyId: this.o.collectionCounterpartyRef });
      const fee = isRecord(r.data) && isRecord(r.data['fee']) ? r.data['fee']['amount'] : undefined;
      if (fee === undefined) throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'Crowded quoted no fee');
      return { fee: fromCents(fee) };
    });
  }

  async sendAch(input: { entityRef: string; counterpartyRef: string; amount: Money; addenda: string; idempotencyKey: string }): Promise<{ paymentRef: string; status: AchStatus }> {
    requireUsd(input.amount);
    if (!isAddenda(input.addenda)) throw new InstitutionBankingError('VALIDATION_FAILED', 'addenda must be at most 80 printable ASCII characters');
    const [chapterId] = parseRef(input.entityRef, 1);
    return this.call(() =>
      this.idem(
        'ach',
        input.idempotencyKey,
        input,
        async () => {
        if (input.amount.minor < MIN_CENTS) throw new InstitutionBankingError('VALIDATION_FAILED', 'An ACH is at least $1.00');
        const r = await this.moneyCall(() => this.c.post(`/chapters/${chapterId}/payments`, {
          type: 'achCounterparty',
          payments: [{ counterpartyId: input.counterpartyRef, amount: toCents(input.amount), description: 'ZUZ', addenda: input.addenda, sameDay: false, applyFee: true, idempotencyKey: uuidFromKey(`ach:${input.idempotencyKey}`) }],
        }), true);
        const p = firstItem(r.data);
        // A bulk-style item says `status: success | failed` and puts the payment's own status in `paymentStatus`.
        const status = p['paymentStatus'] ?? p['status'];
        // A business rejection can arrive as a 201 whose status says Rejected, and a bulk-style 200 can carry an item error.
        if (String(status).toLowerCase() === 'rejected' || p['error'] !== undefined || p['errorCode'] !== undefined || String(p['status']).toLowerCase() === 'failed') {
          throw new InstitutionBankingError('REJECTED', 'The provider rejected the payment');
        }
        return { paymentRef: ref(chapterId!, str(p['id'] ?? p['paymentId'])), status: achStatus(status) };
        },
        async () => void (await this.openAccount(chapterId!)),
      ),
    );
  }

  async achStatus(paymentRef: string): Promise<AchStatus> {
    const [chapterId, paymentId] = parseRef(paymentRef, 2);
    return this.call(async () => {
      const r = await this.c.get(`/chapters/${chapterId}/payments/${paymentId}`);
      return achStatus(isRecord(r.data) ? r.data['status'] : undefined);
    });
  }

  async cancelAch(paymentRef: string): Promise<AchStatus> {
    const [chapterId, paymentId] = parseRef(paymentRef, 2);
    return this.call(async () => {
      const now = await this.achStatus(paymentRef);
      if (now === 'cancelled') return now;
      try {
        const r = await this.c.post(`/chapters/${chapterId}/payments/${paymentId}/cancel`);
        return achStatus(isRecord(r.data) ? r.data['status'] : undefined);
      } catch (e) {
        // Cancelled by someone else between our read and our call: that is the answer, not a refusal.
        if (e instanceof CrowdedApiError && e.code === 'CANNOT_CANCEL' && (await this.achStatus(paymentRef)) === 'cancelled') return 'cancelled';
        throw e;
      }
    });
  }

  async bookTransfer(input: { fromRef: string; toRef: string; amount: Money; memo: string; idempotencyKey: string }): Promise<{ transferRef: string }> {
    requireUsd(input.amount);
    if (!isAddenda(input.memo)) throw new InstitutionBankingError('VALIDATION_FAILED', 'memo must be at most 80 printable ASCII characters');
    const [from] = parseRef(input.fromRef, 1);
    const [to] = parseRef(input.toRef, 1);
    if (from === to) throw new InstitutionBankingError('VALIDATION_FAILED', 'A transfer needs two different accounts');
    // Crowded funds a sub-account from its parent; its book transfers are checking <-> contact accounts. The other
    // direction is not documented, so it is refused rather than guessed.
    if ((await this.noted(`parent:${from}`)) !== undefined) throw new InstitutionBankingError('VALIDATION_FAILED', 'Crowded does not move money out of a sub-account by book transfer');
    const parent = await this.noted(`parent:${to}`);
    if (parent !== undefined && parent !== from) throw new InstitutionBankingError('VALIDATION_FAILED', "A book transfer moves money between one platform's own accounts");
    return this.call(() =>
      this.idem('book', input.idempotencyKey, input, async () => {
        const uuid = uuidFromKey(`book:${input.idempotencyKey}`);
        const r = await this.moneyCall(() => this.c.post(`/chapters/${from}/subaccounts/fund`, [{ id: to, amount: toCents(input.amount), description: input.memo, idempotencyKey: uuid }]));
        // The response is undocumented. Money may have moved, so a shape we cannot read is an unknown outcome, not a success.
        const item = Array.isArray(r.data) && r.data.length === 1 ? r.data[0] : undefined;
        if (!isRecord(item)) throw new InstitutionBankingError('OUTCOME_UNKNOWN', 'Crowded answered the funding call in a shape we do not know: read the account back before retrying');
        // A failed item is a refusal (insufficient funds, a bad sub-account): VALIDATION_FAILED, as for a simulator transfer.
        if (item['error'] !== undefined || ['failed', 'rejected'].includes(String(item['status']).toLowerCase())) throw new InstitutionBankingError('VALIDATION_FAILED', 'The provider refused the transfer');
        return { transferRef: ref(from!, 'fund', uuid) };
      }),
    );
  }

  async *transactions(input: { entityRef: string; from: Date; to: Date }): AsyncIterable<BankTransaction> {
    const [chapterId] = parseRef(input.entityRef, 1);
    const seen = new Set<string>();
    // The home account, asked once and only when a row names an account; with no open checking account no row is the home's (T-2320).
    let home: { id: string | undefined } | undefined;
    const rows = this.c.list(`/chapters/${chapterId}/transactions`, { 'filter[createdAt][min]': input.from.toISOString(), 'filter[createdAt][max]': input.to.toISOString() });
    for await (const t of this.guard(rows)) {
      if (!isRecord(t)) continue;
      // The two rows of one book move share their `id` (observed on the sandbox 2026-12-17, T-1672): a row is the pair `id` and `accountId`. A book row (one that
      // names a `counterparty`) refs as `chapter:id:accountId`; any other row keeps `chapter:id`, so a recon match of a row's ref against a payment ref still holds.
      const id = str(t['id']);
      const accountId = t['accountId'] === undefined || t['accountId'] === null ? undefined : str(t['accountId']);
      const key = `${id}\u0000${accountId ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (accountId !== undefined) home ??= { id: await this.call(() => checkingAccountId(this.c, chapterId!)) };
      const kind = String(t['direction']).toLowerCase() === 'debit' ? 'debit' : 'credit';
      const amount = fromCents(t['amount']);
      yield { transactionRef: accountId !== undefined && isRecord(t['counterparty']) ? ref(chapterId!, id, accountId) : ref(chapterId!, id), kind, amount: { ...amount, minor: amount.minor < 0n ? -amount.minor : amount.minor }, postedAt: date(t['createdAt']), description: rowText(t).slice(0, 200), ...(accountId !== undefined ? { account: { ref: perDiemRef('d', chapterId!, accountId), home: accountId === home?.id } } : {}) };
    }
  }

  // ---- webhooks -------------------------------------------------------------------------------------------------

  async parseWebhook(headers: Record<string, string>, rawBody: string): Promise<WebhookResult> {
    const h: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = v;
    // Fail secure: with no verifier, nothing is accepted.
    if (!this.o.verifyWebhookSignature || !(await this.o.verifyWebhookSignature(h, rawBody))) return { rejected: 'BAD_SIGNATURE' };
    let b: unknown;
    try {
      b = JSON.parse(rawBody);
    } catch {
      return { rejected: 'MALFORMED' };
    }
    if (!isRecord(b) || !Array.isArray(b['events'])) return { rejected: 'MALFORMED' };
    const events: InboundEvent[] = [];
    for (const e of b['events']) {
      if (!isRecord(e) || typeof e['eventId'] !== 'string' || typeof e['eventType'] !== 'string' || typeof e['timestamp'] !== 'string') return { rejected: 'MALFORMED' };
      const objectRef = objectOf(e);
      events.push({ eventId: e['eventId'], type: e['eventType'], occurredAt: e['timestamp'], ...(objectRef ? { objectRef } : {}) });
    }
    return { events };
  }

  /** Lets a failure inside a paged read surface as a port error. */
  private async *guard<T>(it: AsyncIterable<T>): AsyncGenerator<T> {
    const iterator = it[Symbol.asyncIterator]();
    for (;;) {
      const n = await this.call(() => iterator.next());
      if (n.done) return;
      yield n.value;
    }
  }
}

/** SHA-256 of a request: the only thing of it the ledger keeps. */
const digestOf = (body: unknown): string => createHash('sha256').update(JSON.stringify(body, bigintJson)).digest('hex');

/** The address of an intent's payment page, when it is an https one. */
function pageUrl(intent: Record<string, unknown>): string | undefined {
  const url = intent['paymentUrl'];
  return typeof url === 'string' && /^https:\/\//.test(url) ? url : undefined;
}
const noPage = (): never => {
  throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'Crowded gave no payment page');
};

/** An intent is this funder's when its contact has the name and the email we send for them. */
function isFunder(intent: Record<string, unknown>, f: Funder): boolean {
  const { firstName, lastName } = splitName(f.name);
  const same = (v: unknown, want: string) => typeof v === 'string' && v.trim().toLowerCase() === want.trim().toLowerCase();
  return same(intent['firstName'], firstName) && same(intent['lastName'], lastName) && same(intent['email'], f.email);
}

/** One payment out of a payments response: the object itself, or the first of `payments` / `results`. */
/** Provider cents equal our Money, compared as bigint; anything that is not whole cents never matches. */
function sameCents(v: unknown, m: Money): boolean {
  try {
    return fromCents(v).minor === m.minor;
  } catch {
    return false;
  }
}

function firstItem(data: unknown): Record<string, unknown> {
  if (isRecord(data)) {
    for (const k of ['payments', 'results']) {
      const v = data[k];
      if (Array.isArray(v) && isRecord(v[0])) return v[0];
    }
    return data;
  }
  throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'Crowded answered without a payment');
}

/** The object a webhook event is about, as one of our refs, where it names one. */
function objectOf(e: Record<string, unknown>): string | undefined {
  const ctx = isRecord(e['context']) ? e['context'] : {};
  const data = isRecord(e['data']) ? e['data'] : {};
  const chapter = typeof ctx['chapterId'] === 'string' || typeof ctx['chapterId'] === 'number' ? String(ctx['chapterId']) : typeof data['chapterId'] === 'string' ? data['chapterId'] : undefined;
  const type = String(e['eventType']);
  if (!chapter) return undefined;
  if (type.startsWith('finance.application.')) return chapter;
  const id = data['paymentId'] ?? data['id'];
  return typeof id === 'string' || typeof id === 'number' ? ref(chapter, String(id)) : undefined;
}
