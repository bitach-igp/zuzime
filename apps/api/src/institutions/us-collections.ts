// Fees collected from US funders on the provider's payment page (T-0652, REQ-INS-023), behind institutions.usBanking.
//
// A fee batch (T-0629) on an institution whose US account is approved and open in KYB may be "collected in the US": each item's funder gets a
// payment page in a provider collection of the item's own, each asked for once (the provider's keys `us-fee-collection:<item>` and `us-fee-item:<item>`).
// The money lands in the institution's own US account, outside Zuz's ledger: nothing here posts to `ledger.*`. The funder's name, email and
// mobile are personal data the institution entered: they are sent to the provider and not stored here or logged.
//
// ONE PAGE PER FEE (T-2002, T-2105). The provider keeps one page per contact and collection, so a fee's collection is its own and two fees of one payer have
// two pages. The provider's creates take no key, so the claim is ours: before a fee's collection or page is asked for, a numbered claim marker
// (ops.workflow_marker; subject the fee, ids only) is written and committed. The first writer of a number wins it; nobody else asks while it is open, and
// they are told 503. No transaction or row lock is held across a provider call. What ends a claim:
//   - the link in ops.external_ref: the fee has its collection or page, and every later request uses that one;
//   - an end marker, written when it is certain that this claim made nothing (a refusal, or a read);
//   - age: after CLAIM_MS its own provider calls have long timed out, so the next request takes the next number. That is safe because it does not create
//     blindly: it first reads what the provider holds (`findPaymentPage`; a collection is looked up by its title, which carries the fee id, inside the
//     adapter's create). A page found is linked, none found lets one be made; a page that cannot be told to be this fee's, a list that is not whole and a
//     linked page that is no longer listed open one case and make none. A linked page listed with no address that can be shown opens none: it is not ready.
// A fee with a linked page and no collection of its own has that page in its batch's collection (`fee_batch_us_collection`), and it is read there.
// A request that comes back after its claim aged out finds the fee linked by a later one: the first link stands, and its own page is not answered. A payment
// on a page that is not linked marks nothing; the nightly reconciliation opens `payment_without_page` for it (T-0654).
// A request starts no further fee once REQUEST_MS have passed and it has given one its page: it answers 503 with `linked`, and a repeat goes on.
//
// Paid comes from the provider, never from an event body: the T-0649 `collected` hint (and the nightly sweep, T-0654) re-read the entity's
// payments through the port, and `reconcileEntity` records each one. `org.fee_external_payment` is insert-only and unique on the provider's
// payment ref per kind, so a payment marks its item paid exactly once however often it is told. A payment reference counts for one fee (T-2114): named
// for a fee while it is recorded for another, it marks and writes nothing and opens a case naming both. A payment of another amount, one for an item
// Zuz's purse already paid, a further payment of a paid item (T-2015; its row is written) and a refund are not marked: each opens a case for a person. A recorded payment
// that the provider answers `declined` for was returned (T-2018): a `refund` row and a case, and the next payment counts. The provider's ids live in ops.external_ref.
import { DomainError, isUuidShape, money, toWire, uuidv7, type Money } from '@zuz/domain';
import { InstitutionBankingError, type CollectedPayment, type InstitutionBankingPort, type ProviderRegistry } from '@zuz/ports';
import type { AuditService } from '../audit/service.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { SqlClient, Database } from '../db.ts';
import { created, requireIdempotencyKey, route, type Handler, type HttpRequest } from '../http.ts';
import { institutionStaff, staffStill, type StaffOf } from './staff-role.ts';
import { errorClassOf } from '../events/store.ts';
import { openCase } from '../ops/cases.ts';
import { linkRef, refOf } from '../ops/external-ref.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { feePaidEvent } from './collections.ts';
import type { KybGate } from './kyb-gate.ts';
import { asDomain } from './us-funding.ts';
import { US_BANKING_FLAG, type InstitutionUsBanking } from './us-banking.ts';

const COLLECTION_REF = 'fee_item_us_collection';
/** A collection of a whole batch: read for the pages linked in it, never made. */
const BATCH_COLLECTION_REF = 'fee_batch_us_collection';
const INTENT_REF = 'fee_item_us_intent';
const MAX_FUNDERS = 200;
/** After this long a request starts no further fee. */
const REQUEST_MS = 20_000;
/** The provider's limit on a collection's title. */
const TITLE_MAX = 50;
/** `ops.workflow_marker` kinds: a claim, numbered by `seq`, and the end of one that made nothing. */
const PAGE = { claim: 'us_fee_page_claim', end: 'us_fee_page_claim_end' } as const;
const COLLECTION = { claim: 'us_fee_collection_claim', end: 'us_fee_collection_claim_end' } as const;
type ClaimKind = typeof PAGE | typeof COLLECTION;
/** Many times what one claim's provider calls can take (a few requests of 15 s each), judged by the database's clock alone. */
const CLAIM_MS = 300_000;
/** Answers that say nothing was made. Any other failure leaves it open whether the provider holds something. */
const MADE_NOTHING: readonly string[] = ['VALIDATION_FAILED', 'NOT_APPROVED', 'NOT_FOUND', 'IDEMPOTENCY_CONFLICT'];
const madeNothing = (e: unknown): boolean => e instanceof InstitutionBankingError && MADE_NOTHING.includes(e.code);
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const MOBILE = /^\+?\d{7,15}$/;

/** The `ops.case` kind for a payment or a payment page that does not match its US fee. */
export const US_FEE_CASE = 'us_fee_collection';

export interface UsCollectionsDeps {
  db: Database;
  flags: FeatureFlags;
  audit: AuditService;
  kyb: Pick<KybGate, 'require'>;
  registry: ProviderRegistry;
  usBanking: Pick<InstitutionUsBanking, 'account'>;
  /** A monotonic clock in milliseconds; `performance.now` when not given. */
  elapsedMs?: () => number;
}

interface Funder {
  feeItemId: string;
  name: string;
  email: string;
  mobile: string;
}

/** What the fees of one batch share at the provider. */
interface BatchFees {
  entityRef: string;
  batchId: string;
  description: string;
  amount: Money;
}

export interface UsCollectionView {
  batchId: string;
  items: { feeItemId: string; status: 'collecting' | 'paid'; paymentUrl: string }[];
}

function parseFunders(body: unknown): Funder[] {
  const b = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const list = b['funders'];
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_FUNDERS) throw new DomainError('VALIDATION_FAILED', `funders must list 1 to ${MAX_FUNDERS} fee items with a contact each`);
  const seen = new Set<string>();
  return list.map((x: unknown) => {
    const f = typeof x === 'object' && x !== null ? (x as Record<string, unknown>) : {};
    const id = typeof f['feeItemId'] === 'string' && isUuidShape(f['feeItemId']) ? f['feeItemId'].toLowerCase() : '';
    const name = typeof f['name'] === 'string' ? f['name'].trim() : '';
    const email = typeof f['email'] === 'string' ? f['email'].trim() : '';
    const mobile = typeof f['mobile'] === 'string' ? f['mobile'].replace(/[\s()-]/g, '') : '';
    if (!id || seen.has(id)) throw new DomainError('VALIDATION_FAILED', 'Every funder needs a distinct feeItemId');
    seen.add(id);
    if (!name || name.length > 100 || !EMAIL.test(email) || !MOBILE.test(mobile)) throw new DomainError('VALIDATION_FAILED', 'Every funder needs a name (up to 100 characters), an email and a mobile number', { feeItemId: id });
    return { feeItemId: id, name, email, mobile };
  });
}

interface ItemRow {
  id: string;
  institution_id: string;
  batch_id: string | null;
  amount_minor: string;
  currency: string;
  status: string;
}

export class UsCollections {
  private readonly d: UsCollectionsDeps;
  private readonly elapsedMs: () => number;
  constructor(deps: UsCollectionsDeps) {
    this.d = deps;
    this.elapsedMs = deps.elapsedMs ?? (() => performance.now());
  }

  private async requireOn(): Promise<void> {
    if (!(await this.d.flags.isOn(US_BANKING_FLAG))) throw new DomainError('FEATURE_OFF', 'US banking is not available');
  }

  /** Marks a batch's items for collection in the US and answers each funder's payment page. Safe to repeat with the same contacts: the provider's keys are the item's. */
  async collect(institutionId: string, batchId: string, body: unknown, actorId: string, now: Date, check?: (tx: SqlClient) => Promise<void>): Promise<UsCollectionView> {
    const started = this.elapsedMs();
    await this.requireOn();
    const funders = parseFunders(body);
    const acct = await this.d.usBanking.account(institutionId);
    if (!acct || acct.status !== 'approved' || !acct.ref) throw new DomainError('VALIDATION_FAILED', 'The US account is not approved yet');
    await this.d.kyb.require(institutionId, 'us_banking');
    const batch = (await this.d.db.query<{ description: string; amount_minor: string; currency: string }>('select description, amount_minor::text, currency from org.fee_batch where id = $1 and institution_id = $2', [isUuidShape(batchId) ? batchId : '00000000-0000-0000-0000-000000000000', institutionId])).rows[0];
    if (!batch) throw new DomainError('NOT_FOUND', 'Fee batch not found');
    if (batch.currency !== 'USD') throw new DomainError('VALIDATION_FAILED', 'Only USD fees are collected in the US');
    const items = (await this.d.db.query<ItemRow>('select id, institution_id, batch_id, amount_minor::text, currency, status from org.fee_item where batch_id = $1 and id = any($2::uuid[])', [batchId, funders.map((f) => f.feeItemId)])).rows;
    if (items.length !== funders.length) throw new DomainError('VALIDATION_FAILED', 'Every fee item must belong to this batch');
    // Under a lock on the items: the fee is still due (or already collected here), no purse journal exists, and the marker is written BEFORE the provider is
    // called, so the purse cannot pay a fee whose page is about to go out. A failed provider call leaves the marker; repeating the call finishes the job.
    // `check` runs first in this transaction, ahead of the item locks: what it throws leaves no marker and reaches no provider.
    await this.d.db.transaction(async (tx) => {
      await check?.(tx);
      const locked = (await tx.query<ItemRow>('select id, institution_id, batch_id, amount_minor::text, currency, status from org.fee_item where id = any($1::uuid[]) order by id for update', [funders.map((f) => f.feeItemId)])).rows;
      const marked = new Set((await tx.query<{ fee_item_id: string }>('select fee_item_id from org.fee_us_collect where fee_item_id = any($1::uuid[])', [funders.map((f) => f.feeItemId)])).rows.map((r) => r.fee_item_id));
      for (const it of locked) {
        const purse = (await tx.query('select 1 from ledger.journal where idempotency_key = $1', [`fee:${it.id}`])).rows.length > 0;
        // A fee already paid (by the purse or by the funder) is not collected again; a due one, or one already collected here, is.
        if (purse || (it.status !== 'due' && !(marked.has(it.id) && it.status === 'paid'))) throw new DomainError('IDEMPOTENCY_CONFLICT', 'A fee that is not due cannot be collected', { feeItemId: it.id });
        await tx.query('insert into org.fee_us_collect (fee_item_id, institution_id, batch_id, requested_by, created_at) values ($1, $2, $3, $4, $5) on conflict do nothing', [it.id, institutionId, batchId, actorId, now]);
      }
    });
    const port = this.d.registry.resolve<InstitutionBankingPort>('institution-banking', acct.market);
    const amount = money(BigInt(batch.amount_minor), 'USD');
    const provider = acct.provider ?? 'simulator';
    const fees = { entityRef: acct.ref, batchId, description: batch.description, amount };
    const out: UsCollectionView['items'] = [];
    let waiting: string | undefined;
    let added = 0; // fees that got their page in this request
    const audit = (reason: string, payload: Record<string, unknown>) => this.d.audit.record({ actorId, actorRole: 'org_finance', action: 'institution.us_fee_collection.create', subject: institutionId, reason, payload: { batchId, items: funders.length, ...payload } }, now);
    try {
      for (const f of funders) {
        const item = items.find((i) => i.id === f.feeItemId)!;
        const linked = await refOf(this.d.db, INTENT_REF, item.id, provider);
        // The rest is for a repeat, which reads the linked fees and goes on. Until one fee got its page the request goes on, so each repeat moves forward.
        if (linked === undefined && added > 0 && this.elapsedMs() - started >= REQUEST_MS) {
          waiting ??= f.feeItemId;
          break;
        }
        const paymentUrl = await this.pageOf(port, provider, fees, item, linked, f, now);
        if (paymentUrl === undefined) waiting ??= f.feeItemId;
        else {
          out.push({ feeItemId: f.feeItemId, status: item.status === 'paid' ? 'paid' : 'collecting', paymentUrl });
          if (linked === undefined) added += 1;
        }
      }
      // The other fees have their pages, linked: a repeat answers them and asks only for what is missing.
      if (waiting !== undefined) throw new DomainError('PROVIDER_UNAVAILABLE', 'A payment page is not ready yet: try again shortly', { feeItemId: waiting, linked: out.length });
    } catch (e) {
      // The answer carries no pages, and the pages are there: `linked` counts the fees this request answered a page for.
      // The caller gets the error that stopped the request, also when this write fails.
      if (out.length > 0) await audit('Fee batch partly collected in the US', { linked: out.length }).catch((failed: unknown) => console.warn(JSON.stringify({ level: 'warn', event: 'us_fee_collection.audit_not_written', error: errorClassOf(failed) })));
      throw e;
    }
    await audit('Fee batch collected in the US', {});
    return { batchId, items: out };
  }

  /** One fee's page, linked to it, or nothing when it has none that may be shown now (claimed by another request, or waiting for a person). */
  private async pageOf(port: InstitutionBankingPort, provider: string, fees: BatchFees, item: ItemRow, linked: string | undefined, f: Funder, now: Date): Promise<string | undefined> {
    const collectionRef =
      linked === undefined
        ? await this.collectionOf(port, provider, fees, item.id)
        : ((await refOf(this.d.db, COLLECTION_REF, item.id, provider)) ?? (await refOf(this.d.db, BATCH_COLLECTION_REF, fees.batchId, provider)));
    if (collectionRef === undefined) return undefined;
    const input = { collectionRef, funder: { name: f.name, email: f.email, mobile: f.mobile }, idempotencyKey: `us-fee-item:${item.id}` };
    // A page already made for another contact: a refusal, and a repeat would not change it.
    const otherContact = () => new DomainError('IDEMPOTENCY_CONFLICT', 'A payment page was already made for this fee with another contact', { feeItemId: item.id, reason: 'other_contact' });
    const refused = (e: unknown): never => {
      // The key is the item, so a reused key with another body is that page.
      if (e instanceof InstitutionBankingError && e.code === 'IDEMPOTENCY_CONFLICT') throw otherContact();
      return asDomain(e);
    };
    // A fee with a linked page only ever reads it: it needs no claim and makes nothing.
    const claim = linked === undefined ? await this.claim(PAGE, item.id) : undefined;
    if (linked === undefined && !claim) return undefined;
    const end = async () => void (claim && (await this.endClaim(PAGE, item.id, claim.seq)));
    let page: { intentRef: string; paymentUrl: string } | undefined;
    if (!claim || claim.unsettled) {
      // `taken` is empty: a fee's own collection holds only its pages, and in a batch's collection only the linked page (`own`) is asked for.
      const found = await port.findPaymentPage({ ...input, taken: [], ...(linked === undefined ? {} : { own: linked }) }).catch(async (e: unknown) => {
        await end(); // a read makes nothing; the claim it was to settle stays unsettled
        return refused(e);
      });
      page = found.page;
      // The linked page, listed with no address that can be shown: the payer is offered nothing yet. Only a linked page is answered so, and it has no claim.
      if (page?.paymentUrl === '') return undefined;
      if (!page && linked !== undefined && found.strays.includes(linked)) throw otherContact();
      // Only a whole, empty list lets a page be made; otherwise a person decides.
      if (!page && (linked !== undefined || found.incomplete || found.strays.length > 0)) {
        await this.pageCase(item, 'page_unclear', linked === undefined ? found.strays : [linked], now);
        return void (await end());
      }
    }
    page ??= await port.createPaymentPage(input).catch(async (e: unknown) => {
      if (madeNothing(e)) await end();
      return refused(e);
    });
    await linkRef(this.d.db, { entityType: INTENT_REF, entityId: item.id, provider, externalId: page.intentRef });
    if ((await refOf(this.d.db, INTENT_REF, item.id, provider)) === page.intentRef) return page.paymentUrl;
    // The page is another fee's, or this fee has another one: a payment on it would not be recorded here, so its address is not shown.
    await this.pageCase(item, 'page_not_linked', [page.intentRef], now);
    return undefined;
  }

  /** The next claim on this subject, or nothing while another one is open. `unsettled`: an earlier claim aged out, so the provider may hold what it asked for. */
  private async claim(kind: ClaimKind, subjectId: string): Promise<{ seq: number; unsettled: boolean } | undefined> {
    const rows = (await this.d.db.query<{ seq: number; fresh: boolean; ended: boolean }>(
      `select c.seq, c.created_at > now() - make_interval(secs => $3) as fresh, exists (select 1 from ops.workflow_marker e where e.kind = $4 and e.subject_id = c.subject_id and e.seq = c.seq) as ended
         from ops.workflow_marker c where c.kind = $1 and c.subject_id = $2 order by c.seq`, [kind.claim, subjectId, CLAIM_MS / 1000, kind.end])).rows;
    const open = rows.filter((r) => !r.ended);
    if (open.some((r) => r.fresh)) return undefined;
    const seq = (rows.at(-1)?.seq ?? 0) + 1;
    return (await putMarker(this.d.db, { kind: kind.claim, subjectId, seq, value: 'asked' })) ? { seq, unsettled: open.length > 0 } : undefined;
  }

  private async endClaim(kind: ClaimKind, subjectId: string, seq: number): Promise<void> {
    await putMarker(this.d.db, { kind: kind.end, subjectId, seq, value: 'nothing_made' });
  }

  /** One case per fee and reason, however often the request is repeated. Ids only: the funder's contact is not in it. */
  private async pageCase(item: ItemRow, reason: 'page_unclear' | 'page_not_linked', intentRefs: string[], now: Date): Promise<void> {
    await openCase(this.d.db, { kind: US_FEE_CASE, dedupeKey: `us-fee-case:page:${item.id}:${reason}`, severity: 'medium', payload: { feeItemId: item.id, institutionId: item.institution_id, reason, intentRefs }, now });
  }

  /** The fee's provider collection: created once, one request at a time, and linked in ops.external_ref. Nothing while another request is creating it. */
  private async collectionOf(port: InstitutionBankingPort, provider: string, fees: BatchFees, feeItemId: string): Promise<string | undefined> {
    const known = await refOf(this.d.db, COLLECTION_REF, feeItemId, provider);
    if (known !== undefined) return known;
    const claim = await this.claim(COLLECTION, feeItemId);
    if (!claim) return undefined;
    // The title is staff text; the fee id keeps two fees apart at a provider that reuses a collection by name.
    // The cut never leaves the first half of a surrogate pair.
    const tail = ` (${feeItemId.slice(-8)})`;
    const title = fees.description.slice(0, TITLE_MAX - tail.length).replace(/[\uD800-\uDBFF]$/, '') + tail;
    const made = await port.createCollection({ entityRef: fees.entityRef, title, amount: fees.amount, idempotencyKey: `us-fee-collection:${feeItemId}` }).catch(async (e: unknown) => {
      if (madeNothing(e)) await this.endClaim(COLLECTION, feeItemId, claim.seq);
      return asDomain(e);
    });
    await linkRef(this.d.db, { entityType: COLLECTION_REF, entityId: feeItemId, provider, externalId: made.collectionRef });
    // Of two requests that both got this far, the first link counts for both.
    return (await refOf(this.d.db, COLLECTION_REF, feeItemId, provider)) ?? made.collectionRef;
  }

  /**
   * Reads an entity's payments since a time through the port and records each against its fee item. The provider's answer is the only source of
   * "paid". Payments for pages we did not make are left to the nightly reconciliation (T-0654). A page boundary loses nothing: the port yields
   * every page. Money that went back is applied first and the paid ones after the list, so its order does not matter (T-2018). A list that fails halfway
   * still has the payments read before it recorded, and then fails: one of them can open a `paid_twice` case when the return of the earlier one was not read yet.
   * Answers how many items it marked paid and how many cases it opened.
   */
  async reconcileEntity(port: InstitutionBankingPort, entityRef: string, since: Date, now: Date, provider?: string): Promise<{ marked: number; cases: number }> {
    let marked = 0;
    let cases = 0;
    const apply = async (p: CollectedPayment): Promise<void> => {
      const r = await this.record(p, provider, now);
      marked += r.marked;
      cases += r.cases;
    };
    const paid: CollectedPayment[] = [];
    try {
      for await (const p of port.collectPayments({ entityRef, since })) {
        if (p.status === 'paid') paid.push(p);
        else await apply(p);
      }
    } finally {
      for (const p of paid) await apply(p);
    }
    return { marked, cases };
  }

  /**
   * The provider's `collected` hint: only for an entity we hold (an institution's own, or the platform's), re-read from the oldest page still being
   * collected so a late refund is found, through the port of that institution's market. An entity we do not know, or one the provider does not
   * answer for, is ignored (a stored event that threw would be replayed for ever).
   */
  async onCollectedHint(entityRef: string, platformEntityRef: string | undefined, fallbackMarket: 'IL' | 'US', now: Date): Promise<void> {
    const own = (await this.d.db.query<{ entity_id: string; provider: string }>(`select entity_id, provider from ops.external_ref where entity_type = 'institution_us_banking' and external_id = $1`, [entityRef])).rows[0];
    if (!own && entityRef !== platformEntityRef) return;
    const acct = own ? await this.d.usBanking.account(own.entity_id) : undefined;
    const since = (await this.d.db.query<{ since: string | Date | null }>(own ? 'select min(created_at) as since from org.fee_us_collect where institution_id = $1' : 'select min(created_at) as since from org.fee_us_collect', own ? [own.entity_id] : [])).rows[0]?.since;
    if (!since) return;
    const port = this.d.registry.resolve<InstitutionBankingPort>('institution-banking', acct?.market ?? fallbackMarket);
    try {
      await this.reconcileEntity(port, entityRef, new Date(since), now, own?.provider);
    } catch (e) {
      if (e instanceof InstitutionBankingError && (e.code === 'NOT_FOUND' || e.code === 'NOT_APPROVED')) return;
      throw e;
    }
  }

  /** One provider payment, applied as `reconcileEntity` applies it (the nightly reconciliation, T-0654, applies the ones the hint missed). */
  applyPayment(p: { paymentRef: string; intentRef: string; amount: Money; status: 'paid' | 'declined' | 'refunded' }, provider: string | undefined, now: Date): Promise<{ marked: number; cases: number }> {
    return this.record(p, provider, now);
  }

  /** One provider payment, applied once, under a lock on its fee item. */
  private async record(p: { paymentRef: string; intentRef: string; amount: Money; status: 'paid' | 'declined' | 'refunded' }, provider: string | undefined, now: Date): Promise<{ marked: number; cases: number }> {
    const ref = (await this.d.db.query<{ entity_id: string }>(`select entity_id from ops.external_ref where entity_type = $1 and external_id = $2 ${provider ? 'and provider = $3' : ''}`, provider ? [INTENT_REF, p.intentRef, provider] : [INTENT_REF, p.intentRef])).rows[0];
    if (!ref) return { marked: 0, cases: 0 };
    return this.d.db.transaction(async (tx) => {
      const item = (await tx.query<ItemRow>('select id, institution_id, batch_id, amount_minor::text, currency, status from org.fee_item where id = $1 for update', [ref.entity_id])).rows[0];
      if (!item) return { marked: 0, cases: 0 };
      if (p.status === 'declined') return { marked: 0, cases: await this.returned(tx, item, p.paymentRef, now) };
      // The reference's lock, after the fee's row: two fees named for one reference are read one after the other, so its rows are all of one fee (T-2114).
      await tx.query(`select pg_advisory_xact_lock(hashtextextended('us-fee-payment:' || $1::text, 0))`, [p.paymentRef]);
      const other = (await tx.query<{ fee_item_id: string }>('select fee_item_id from org.fee_external_payment where provider_payment_ref = $1 and fee_item_id <> $2 limit 1', [p.paymentRef, item.id])).rows[0];
      if (other) return { marked: 0, cases: await this.openCaseIn(tx, item, p.paymentRef, 'recorded_for_another_fee', { otherFeeItemId: other.fee_item_id }, now) };
      const matches = p.amount.currency === 'USD' && item.currency === 'USD' && p.amount.minor === BigInt(item.amount_minor);
      if (!matches) return { marked: 0, cases: await this.openCaseIn(tx, item, p.paymentRef, 'amount_mismatch', { paid: toWire(p.amount), owed: { minor: item.amount_minor, currency: item.currency } }, now) };
      // The purse already paid this fee: the funder paid twice, which a person must settle.
      if ((await tx.query('select 1 from ledger.journal where idempotency_key = $1', [`fee:${item.id}`])).rows.length > 0) return { marked: 0, cases: await this.openCaseIn(tx, item, p.paymentRef, 'paid_twice', {}, now) };
      const row = (kind: 'payment' | 'refund') => tx.query(`insert into org.fee_external_payment (id, fee_item_id, kind, provider_payment_ref, amount_minor, currency, at) values ($1, $2, $3, $4, $5, 'USD', $6) on conflict do nothing`, [uuidv7(now), item.id, kind, p.paymentRef, p.amount.minor.toString(), now]);
      if (p.status === 'refunded') {
        // Money given back is a person's call. Seen refunded for the first time, the payment never counted: only the refund is recorded, the fee stays due.
        const had = (await tx.query(`select 1 from org.fee_external_payment where provider_payment_ref = $1 and kind = 'payment'`, [p.paymentRef])).rows.length > 0;
        const refunded = await row('refund');
        return { marked: 0, cases: refunded.rowCount > 0 ? await this.openCaseIn(tx, item, p.paymentRef, 'refunded', { afterPayment: had }, now) : 0 };
      }
      const paid = await row('payment');
      // Recorded as gone and listed as paid again: its rows stay as they are, and a person looks at the provider once (T-2018).
      if (paid.rowCount === 0 && (await tx.query(`select 1 from org.fee_external_payment where provider_payment_ref = $1 and kind = 'refund'`, [p.paymentRef])).rows.length > 0) return { marked: 0, cases: await this.openCaseIn(tx, item, p.paymentRef, 'paid_after_return', {}, now) };
      if (item.status === 'waived') return { marked: 0, cases: paid.rowCount > 0 ? await this.openCaseIn(tx, item, p.paymentRef, 'paid_after_waive', {}, now) : 0 };
      // One payment of a fee counts: a further one is recorded, not marked, and a person settles it. The fee's lock makes this read see every earlier payment.
      if (paid.rowCount > 0 && (await this.paidBefore(tx, item, p.paymentRef))) return { marked: 0, cases: await this.openCaseIn(tx, item, p.paymentRef, 'paid_twice', {}, now) };
      const moved = await tx.query(`update org.fee_item set status = 'paid' where id = $1 and status = 'due'`, [item.id]);
      if (moved.rowCount > 0) await feePaidEvent(tx, item.institution_id, item.id);
      return { marked: paid.rowCount, cases: 0 };
    });
  }

  /** A declined payment: one recorded for this fee went back, whatever the fee is now, so its `refund` row (the recorded amount) and its case are written once. One never recorded is nothing. */
  private async returned(tx: SqlClient, item: ItemRow, paymentRef: string, now: Date): Promise<number> {
    const back = await tx.query(
      `insert into org.fee_external_payment (id, fee_item_id, kind, provider_payment_ref, amount_minor, currency, at)
         select $1, fee_item_id, 'refund', provider_payment_ref, amount_minor, currency, $2 from org.fee_external_payment where fee_item_id = $3 and provider_payment_ref = $4 and kind = 'payment'
       on conflict do nothing`, [uuidv7(now), now, item.id, paymentRef]);
    return back.rowCount > 0 ? await this.openCaseIn(tx, item, paymentRef, 'returned', {}, now) : 0;
  }

  /** Another recorded payment of the fee stands (no refund or return of it is recorded); or no other is recorded and the fee is paid all the same. When none stands, the next payment counts. */
  private async paidBefore(tx: SqlClient, item: ItemRow, paymentRef: string): Promise<boolean> {
    const others = (await tx.query<{ refunded: boolean }>(
      `select exists (select 1 from org.fee_external_payment r where r.kind = 'refund' and r.provider_payment_ref = o.provider_payment_ref) as refunded
         from org.fee_external_payment o where o.fee_item_id = $1 and o.kind = 'payment' and o.provider_payment_ref <> $2`, [item.id, paymentRef])).rows;
    return others.length > 0 ? others.some((o) => !o.refunded) : item.status === 'paid';
  }

  private async openCase(item: ItemRow, paymentRef: string, reason: string, extra: Record<string, unknown>, now: Date): Promise<number> {
    return this.openCaseIn(this.d.db, item, paymentRef, reason, extra, now);
  }

  private async openCaseIn(db: Pick<Database, 'query'>, item: ItemRow, paymentRef: string, reason: string, extra: Record<string, unknown>, now: Date): Promise<number> {
    const inserted = await openCase(db, { kind: US_FEE_CASE, dedupeKey: `us-fee-case:${paymentRef}:${reason}${reason === 'recorded_for_another_fee' ? `:${item.id}` : ''}`, severity: 'medium', payload: { feeItemId: item.id, institutionId: item.institution_id, paymentRef, reason, ...extra }, now });
    return inserted ? 1 : 0;
  }
}

export function usCollectionsHandlers(svc: UsCollections, staffOf: StaffOf): Record<string, Handler> {
  return {
    collectFeeBatchInUs: route(async (req: HttpRequest) => {
      const { principal: p, staff } = await institutionStaff(req, staffOf, ['finance', 'admin']);
      requireIdempotencyKey(req);
      const institutionId = req.params['id'] ?? '';
      if (!staff || staff.institutionId !== institutionId) throw new DomainError('NOT_FOUND', 'Institution not found');
      // The row again, in the transaction that marks the items for collection.
      const still = (tx: SqlClient) => staffStill(staffOf, p.partyId, institutionId, ['finance', 'admin'], () => new DomainError('NOT_FOUND', 'Institution not found'), tx);
      return created(await svc.collect(institutionId, req.params['batchId'] ?? '', req.body, p.partyId, req.now, still));
    }),
  };
}
