// Payment requests and splits (T-0507, REQ-PAY-004): a member asks another for money, or splits a bill
// so every other participant gets a request for their share. A request is payable for 14 days: paying it
// runs the ordinary send (T-0505: limits, hold, journal, notification) under a key derived from the
// request, so paying twice is one transfer; the payer may decline instead. The worker expires what is
// left after 14 days. Request text is member text: stored and returned verbatim, never interpreted.
//
// One outcome per request (T-1885): a send claims an `open` row inside the transaction that posts or holds it (`claimRequest`, the
// send's guard), and a request becomes `declined`, `cancelled` or `expired` only while the row is still `open`.
//
// `paid` is read only once the money reached the payee (T-2101). The stored row says `paid` from the claim on; the request reads by
// where the claiming transfer stands: settled (or reversed afterwards) is `paid`; on the way, a new-pair hold included, is `open` with
// its `transferId`, and no other send, decline, cancel or expiry applies; ended `cancelled`, or `failed` with nothing posted for it
// standing, is `open` without one, and the row is let go (`letGo`) before anything that needs it open.
//
// The payer's Idempotency-Key names one attempt (T-2101): the first call with a key writes the attempt it takes before anything is sent,
// and every repeat answers that attempt's transfer as it stands. Only a new key starts the next attempt.
//
// Texts (T-1752, request-notices.ts): a request tells its payer once, and the call that moved one to `declined` tells its requester, each after
// the write is committed. The replay of a create or a split tells the payers an earlier run did not reach. A claimed link, a cancel and an
// expiry tell nobody.
import { DomainError, fromWire, isUuidShape, money, toWire, uuidv7, type Currency, type Money } from '@zuz/domain';
import { inGoodStanding } from '../auth/recovery.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import { sha256Buf } from '../crypto/hash.ts';
import type { Database, SqlClient } from '../db.ts';
import type { DisplayNameService } from '../me/display-name.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import type { Transfer } from '../transfers/service.ts';
import type { TransferState } from '../transfers/state-machine.ts';
import type { PaymentRequestNotices } from './request-notices.ts';
import { isLedgerSend, type P2pSendService, type TransferView } from './send.ts';

export const REQUEST_TTL_MS = 14 * 24 * 60 * 60_000;
export const NOTE_MAX = 140;
export const MAX_PARTICIPANTS = 20;
export type RequestStatus = 'open' | 'paid' | 'declined' | 'expired' | 'cancelled';

export interface PaymentRequest {
  id: string;
  requesterPartyId: string;
  payerPartyId: string;
  amount: Money;
  /** Untrusted member text. */
  note?: string;
  splitId?: string;
  status: RequestStatus;
  transferId?: string;
  createdAt: string;
  expiresAt: string;
  updatedAt: string;
}

/** The OpenAPI `PaymentRequest`. */
export interface PaymentRequestView {
  id: string;
  requesterPartyId: string;
  payerPartyId: string;
  amount: ReturnType<typeof toWire>;
  note?: string;
  splitId?: string;
  status: RequestStatus;
  transferId?: string;
  createdAt: string;
  expiresAt: string;
  /** Untrusted member text (T-1751): the name the requester set, only from `inbox` and only to the member asked to pay. */
  requesterName?: string;
}

export interface SplitView {
  id: string;
  total: ReturnType<typeof toWire>;
  /** Each other participant's share; the requester absorbs any rounding remainder. */
  share: ReturnType<typeof toWire>;
  requests: PaymentRequestView[];
}

interface Row {
  id: string;
  idempotency_key: string;
  requester_party_id: string;
  payer_party_id: string;
  amount_minor: string;
  currency: Currency;
  note: string | null;
  split_id: string | null;
  status: RequestStatus;
  transfer_id: string | null;
  transfer_state: TransferState | null;
  /** The claiming transfer ended without paying (`ENDED_UNPAID`); null with no transfer. */
  let_go: boolean | null;
  created_at: string | Date;
  expires_at: string | Date;
  updated_at: string | Date;
}

/** Equal shares for everyone but the requester, who covers the remainder: ₪200 four ways is three requests of ₪50. */
export function splitShares(total: Money, participants: number): Money {
  if (participants < 2) throw new DomainError('VALIDATION_FAILED', 'A split needs at least one other participant');
  return money(total.minor / BigInt(participants), total.currency);
}

/** The key of a request's first payment attempt; a later attempt adds `:2`, `:3`, ... */
export const payKey = (requestId: string): string => `request:${requestId}:pay`;
const PAY_KEY = /^request:([^:]+):pay(?::[0-9]+)?$/;
const ENDED: ReadonlySet<Transfer['state']> = new Set(['failed', 'cancelled', 'reversed']);
/** A claiming transfer in one of these has reached the payee. */
const REACHED: ReadonlySet<TransferState> = new Set(['settled', 'reversed']);
/** SQL over a claiming transfer `t`: it ended without paying. A `failed` one only when no journal posted for it stands unreversed. */
const ENDED_UNPAID = `(t.state = 'cancelled' or (t.state = 'failed' and not exists (
  select 1 from ledger.journal j where j.transfer_id = t.id and j.reverses_id is null and not exists (select 1 from ledger.journal v where v.reverses_id = j.id))))`;
/** Every read of a request that is answered to someone goes through this: `toRequest` needs what became of the claiming transfer. */
const SELECT = `select r.*, t.state as transfer_state, ${ENDED_UNPAID} as let_go from ops.payment_request r left join ops.transfer t on t.id = r.transfer_id`;

/** The marker of a payer's Idempotency-Key on a request: its value is the transfer key of the attempt the key took. */
const PAYER_KEY_KIND = 'request_pay_key';
function payerKeySubject(requestId: string, key: string): string {
  const h = sha256Buf(`${requestId}:${key}`).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
const attemptNumber = (transferKey: string): number => Number(transferKey.split(':')[3] ?? 1);

/** The key of the request a claimed link makes (request-link.ts). It is the service's own: no client names a request by it (T-1993). */
const CLAIM_KEY = /^request-link:[^:]+:claim$/;
function clientKey(key: string): void {
  if (CLAIM_KEY.test(key)) throw new DomainError('VALIDATION_FAILED', 'This Idempotency-Key cannot be used');
}

/** The answer to what a request no longer takes: 409 with the request's state (`open`: its payment is on the way). */
export class RequestClosedError extends DomainError {
  constructor(status: RequestStatus) {
    const message = status === 'expired' ? 'This request has expired' : status === 'open' ? "This request's payment is on its way" : `This request is ${status}`;
    super('IDEMPOTENCY_CONFLICT', message, { requestStatus: status });
  }
}

/** A transfer pays a request only when it is a ledger send and its payer, recipient, amount and currency are the request's. */
const answers = (t: Transfer, r: PaymentRequest): boolean =>
  isLedgerSend(t) && t.fromPartyId === r.payerPartyId && t.toPartyId === r.requesterPartyId && t.amount.minor === r.amount.minor && t.amount.currency === r.amount.currency;

/**
 * A claim whose transfer ended without paying is let go: the stored row is `open` again and names no transfer. `id` is the
 * request's, or a member's, for all of theirs.
 */
async function letGo(tx: SqlClient, id: string, now: Date): Promise<void> {
  await tx.query(
    `update ops.payment_request r set status = 'open', transfer_id = null, updated_at = $2 from ops.transfer t
      where t.id = r.transfer_id and r.status = 'paid' and ${ENDED_UNPAID} and (r.id = $1 or r.payer_party_id = $1 or r.requester_party_id = $1)`,
    [id, now],
  );
}

/**
 * The request's part of a send's posting guard: the `open` row is claimed (stored `paid`, with the transfer id) on the posting transaction.
 * A transfer that does not answer a request changes nothing. A request already claimed by this transfer passes; any other
 * state that is not open throws, so nothing is posted. Lock order in the guard: the sender's wallet lock, the request row,
 * the transfer row, then the balance rows.
 */
export async function claimRequest(tx: SqlClient, transfer: Transfer, key: string, now: Date): Promise<void> {
  const id = PAY_KEY.exec(key)?.[1];
  if (!id || !isUuidShape(id)) return;
  await letGo(tx, id, now);
  const claimed = await tx.query(
    `update ops.payment_request set status = 'paid', transfer_id = $2, updated_at = $3
      where id = $1 and status = 'open' and expires_at > $3 and payer_party_id = $4 and requester_party_id = $5 and amount_minor = $6 and currency = $7 returning id`,
    [id, transfer.id, now, transfer.fromPartyId, transfer.toPartyId, transfer.amount.minor.toString(), transfer.amount.currency],
  );
  if (claimed.rows.length > 0) return;
  const r = await tx.query<Row>(`${SELECT} where r.id = $1`, [id]);
  const req = r.rows[0] ? toRequest(r.rows[0]) : undefined;
  if (!req || !answers(transfer, req) || req.transferId === transfer.id) return;
  // An open row with no transfer that was not claimed is past its time.
  throw new RequestClosedError(req.status === 'open' && !req.transferId ? 'expired' : req.status);
}

export class PaymentRequestService {
  private readonly db: Database;
  private readonly send: P2pSendService;
  private readonly identity: IdentityRepository;
  private readonly names: Pick<DisplayNameService, 'getMany'>;
  private readonly notices: Pick<PaymentRequestNotices, 'received' | 'declined'>;
  constructor(
    db: Database,
    send: P2pSendService,
    identity: IdentityRepository,
    names: Pick<DisplayNameService, 'getMany'>,
    notices: Pick<PaymentRequestNotices, 'received' | 'declined'>,
  ) {
    this.db = db;
    this.send = send;
    this.identity = identity;
    this.names = names;
    this.notices = notices;
  }

  /** POST /requests. Idempotent by key. */
  async create(requesterPartyId: string, body: unknown, key: string, now: Date): Promise<PaymentRequestView> {
    clientKey(key);
    const b = (body ?? {}) as { payerPartyId?: unknown; amount?: unknown; note?: unknown };
    // A repeat answers what is stored, whatever has happened since to the payer (T-1961).
    const stored = await this.byKey(key);
    if (stored?.requesterPartyId === requesterPartyId) {
      // The first run may have ended between its commit and the text.
      await this.notices.received([stored], now);
      return view(stored);
    }
    const payer = await this.member(b.payerPartyId, 'payerPartyId');
    if (payer === requesterPartyId) throw new DomainError('VALIDATION_FAILED', 'You cannot request money from yourself');
    const amount = parseAmount(b.amount);
    const note = parseNote(b.note);
    // `insert` answers the row already under the key when there is one, which can be another member's.
    const made = await this.insert({ key, requester: requesterPartyId, payer, amount, note, now });
    if (made.requesterPartyId !== requesterPartyId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another operation');
    await this.notices.received([made], now);
    return view(made);
  }

  /** POST /splits: one request per other participant, all or none, once per key (T-1961). */
  async split(requesterPartyId: string, body: unknown, key: string, now: Date): Promise<SplitView> {
    clientKey(key);
    // A repeat answers the member's own stored split before anything in the body is checked: a participant may have left since.
    // The lock makes a repeat that overtakes the first call wait for it.
    const stored = await this.db.transaction((tx) => this.lockedSplit(tx, key));
    if (stored[0]?.requesterPartyId === requesterPartyId) {
      await this.notices.received(stored, now);
      return storedSplit(stored);
    }
    const b = (body ?? {}) as { total?: unknown; participants?: unknown; note?: unknown };
    const total = parseAmount(b.total);
    if (!Array.isArray(b.participants) || b.participants.length === 0) throw new DomainError('VALIDATION_FAILED', 'participants must list the other members');
    if (b.participants.length > MAX_PARTICIPANTS) throw new DomainError('VALIDATION_FAILED', `At most ${MAX_PARTICIPANTS} participants`);
    const others: string[] = [];
    for (const p of b.participants) {
      const id = await this.member(p, 'participants');
      if (id === requesterPartyId) continue; // the requester's own share is theirs to keep
      if (!others.includes(id)) others.push(id);
    }
    if (others.length === 0) throw new DomainError('VALIDATION_FAILED', 'A split needs at least one other participant');
    const note = parseNote(b.note);
    const share = splitShares(total, others.length + 1);
    if (share.minor <= 0n) throw new DomainError('VALIDATION_FAILED', 'The total is too small to split');
    const made = await this.db.transaction(async (tx) => {
      const existing = await this.lockedSplit(tx, key);
      if (existing.length > 0) {
        if (existing[0]!.requesterPartyId !== requesterPartyId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another operation');
        return { requests: existing, answer: storedSplit(existing) };
      }
      const splitId = uuidv7(now);
      const requests: PaymentRequest[] = [];
      for (const [i, payer] of others.entries()) {
        const row = await this.insert({ key: `${key}:${i}`, requester: requesterPartyId, payer, amount: share, note, now, splitId }, tx);
        // `insert` answers the row already under the key when there is one. A split never takes a row it did not make.
        if (row.splitId !== splitId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another operation');
        requests.push(row);
      }
      return { requests, answer: { id: splitId, total: toWire(total), share: toWire(share), requests: requests.map(view) } };
    });
    // After the commit, so no text waits on the key's lock or speaks of a row that was rolled back.
    await this.notices.received(made.requests, now);
    return made.answer;
  }

  /**
   * A request link was claimed (T-1109): the ordinary request, addressed to the claimer, inside the caller's transaction so
   * the link and the request change together. The key is derived from the link, so a replay is the same request. The 14 days
   * run from the claim; nothing here moves money. The claimer is the payer and is looking at it, so no text goes.
   */
  async createForClaim(tx: SqlClient, i: { key: string; requester: string; payer: string; amount: Money; note?: string | undefined; now: Date }): Promise<PaymentRequest> {
    return this.insert(i, tx);
  }

  /**
   * GET /requests: what the member owes and what they asked for, open first, newest first. A request the member is asked to pay, in any
   * state, says who asked (T-1751) when the requester has set a name and is in good standing, by the rule of a request link (T-2168).
   */
  async inbox(partyId: string, now: Date): Promise<{ items: PaymentRequestView[] }> {
    // Before the expiry, so a request let go past its time reads expired.
    await letGo(this.db, partyId, now);
    await this.expireDue(now);
    // One on its way reads open and is listed with the open ones.
    const r = await this.db.query<Row>(
      `${SELECT} where r.payer_party_id = $1 or r.requester_party_id = $1
        order by (r.status = 'open' or (r.status = 'paid' and t.state not in ('settled', 'reversed'))) desc, r.created_at desc, r.id desc limit 200`,
      [partyId],
    );
    const requests = r.rows.map(toRequest);
    const asked = (x: PaymentRequest): boolean => x.payerPartyId === partyId && x.requesterPartyId !== partyId;
    // A name that cannot be read is left out: the member still sees what they are asked to pay.
    const names = await this.namesOf(requests.filter(asked).map((x) => x.requesterPartyId), now).catch((e: unknown) => {
      console.warn(JSON.stringify({ level: 'warn', event: 'request_names_unread', error: e instanceof Error ? e.name : 'unknown' }));
      return undefined;
    });
    return {
      items: requests.map((x) => {
        const name = asked(x) ? names?.get(x.requesterPartyId)?.displayName : undefined;
        return { ...view(x), ...(name ? { requesterName: name } : {}) };
      }),
    };
  }

  /**
   * POST /requests/{id}/pay: the payer sends the amount through the ordinary send; paying twice, or while it is on its way, is one transfer.
   * `payerKey` is the request's Idempotency-Key, which the route requires.
   */
  async pay(payerPartyId: string, requestId: string, now: Date, payerKey?: string): Promise<PaymentRequestView & { transfer: TransferView }> {
    let req = await this.mine(requestId, payerPartyId, 'payer');
    if (req.status === 'open' && Date.parse(req.expiresAt) <= now.getTime()) {
      req = (await this.close(req.id, 'expired', now)).request;
    }
    const subject = payerKey === undefined ? undefined : payerKeySubject(req.id, payerKey);
    // A repeat of a key answers the transfer of the attempt it took, whatever has happened to the request since.
    const taken = subject === undefined ? undefined : await getMarker(this.db, PAYER_KEY_KIND, subject);
    const made = taken === undefined ? undefined : (await this.attempt(req, attemptNumber(taken))).transfer;
    if (made) return this.answerTransfer(req, made.idempotencyKey, now);
    if (req.transferId) return this.answerClaimed(req, now, subject);
    if (req.status !== 'open') throw new RequestClosedError(req.status);
    // Another call can take a key between the choice and the send: a transfer that is not this payment is passed over.
    let transfer: TransferView;
    let t: Transfer;
    for (;;) {
      const key = await this.nextAttempt(req, subject);
      try {
        transfer = await this.sendFor(req, key, now);
      } catch (e) {
        // Another run of this payment may have got there first: a claimed request answers its transfer.
        const found = (await this.get(req.id))!;
        if (e instanceof DomainError && found.transferId) return this.answerClaimed(found, now);
        const other = await this.send.transferByKey(key);
        if (other && !answers(other, req)) continue;
        throw e;
      }
      t = (await this.send.transferById(transfer.id))!;
      if (answers(t, req)) break;
    }
    // A send that carries money beside a still-open request (its journal stands, so the guard did not run) marks it here.
    if (t.state === 'settled' || t.state === 'pending' || t.state === 'pending_hold') {
      await this.db.query(`update ops.payment_request set status = 'paid', transfer_id = $2, updated_at = $3 where id = $1 and status = 'open'`, [req.id, t.id, now]);
    }
    const found = (await this.get(req.id))!;
    if (transfer.failureCode === 'REQUEST_CLOSED' && found.status !== 'open') throw new RequestClosedError(found.status);
    return { ...view(found), transfer };
  }

  /** POST /requests/{id}/decline: the payer says no; the requester sees declined. Idempotent. */
  async decline(payerPartyId: string, requestId: string, now: Date): Promise<PaymentRequestView> {
    return this.refuse(await this.mine(requestId, payerPartyId, 'payer'), 'declined', now);
  }

  /** POST /requests/{id}/cancel: the requester withdraws an open request. Idempotent. */
  async cancel(requesterPartyId: string, requestId: string, now: Date): Promise<PaymentRequestView> {
    return this.refuse(await this.mine(requestId, requesterPartyId, 'requester'), 'cancelled', now);
  }

  /** Open requests past their 14 days become expired. Returns how many; safe to run any time (the worker's job). */
  async expireDue(now: Date, limit = 500): Promise<number> {
    const r = await this.db.query<{ id: string }>(
      `update ops.payment_request set status = 'expired', updated_at = $1 where status = 'open' and id in (select id from ops.payment_request where status = 'open' and expires_at <= $1 order by expires_at limit $2) returning id`,
      [now, limit],
    );
    return r.rows.length;
  }

  async get(id: string): Promise<PaymentRequest | undefined> {
    const r = await this.db.query<Row>(`${SELECT} where r.id = $1`, [id]);
    return r.rows[0] ? toRequest(r.rows[0]) : undefined;
  }

  // ---- internals ----

  /** The set names of the requesters in good standing at `now` (T-2127): one read of the accounts, then one of the names. */
  private async namesOf(partyIds: readonly string[], now: Date): ReturnType<DisplayNameService['getMany']> {
    const users = [...(await this.identity.findUsers(partyIds)).values()];
    const good = await Promise.all(users.map((u) => inGoodStanding(this.identity, u, now)));
    return this.names.getMany(users.filter((_, i) => good[i]).map((u) => u.partyId));
  }

  private async mine(requestId: string, partyId: string, role: 'payer' | 'requester'): Promise<PaymentRequest> {
    const req = await this.get(requestId);
    if (!req || (role === 'payer' ? req.payerPartyId : req.requesterPartyId) !== partyId) throw new DomainError('NOT_FOUND', 'Request not found');
    return req;
  }

  private async member(v: unknown, field: string): Promise<string> {
    if (typeof v !== 'string' || !isUuidShape(v)) throw new DomainError('VALIDATION_FAILED', `${field} must be a member id`);
    // One spelling of an id, so two ids are equal when they name one person.
    const id = v.toLowerCase();
    const u = await this.identity.findUser(id);
    if (!u || u.status === 'closed') throw new DomainError('NOT_FOUND', 'Member not found');
    return id;
  }

  private async insert(i: { key: string; requester: string; payer: string; amount: Money; note?: string | undefined; now: Date; splitId?: string }, tx: SqlClient = this.db): Promise<PaymentRequest> {
    const id = uuidv7(i.now);
    await tx.query(
      `insert into ops.payment_request (id, idempotency_key, requester_party_id, payer_party_id, amount_minor, currency, note, split_id, status, created_at, expires_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'open', $9, $10, $9) on conflict (idempotency_key) do nothing`,
      [id, i.key, i.requester, i.payer, i.amount.minor.toString(), i.amount.currency, i.note ?? null, i.splitId ?? null, i.now, new Date(i.now.getTime() + REQUEST_TTL_MS)],
    );
    return (await this.byKey(i.key, tx))!;
  }

  private async byKey(key: string, tx: SqlClient = this.db): Promise<PaymentRequest | undefined> {
    const r = await tx.query<Row>(`${SELECT} where r.idempotency_key = $1`, [key]);
    return r.rows[0] ? toRequest(r.rows[0]) : undefined;
  }

  /**
   * One split per key (T-1961): the lock comes first and is held to the commit, so a second call with the key waits and then
   * reads the first one's rows, in a fresh statement under READ COMMITTED. A stronger level would keep an older snapshot.
   */
  private async lockedSplit(tx: SqlClient, key: string): Promise<PaymentRequest[]> {
    const lock = await tx.query<{ level: string }>(`select current_setting('transaction_isolation') as level from (select pg_advisory_xact_lock(hashtextextended('split-key:' || $1::text, 0))) l`, [key]);
    if (lock.rows[0]?.level !== 'read committed') throw new Error('a split needs READ COMMITTED');
    return this.bySplitKey(tx, key);
  }

  /** The requests of the split under this key, in the order they were made: `{key}:{index}` and nothing longer. */
  private async bySplitKey(tx: SqlClient, key: string): Promise<PaymentRequest[]> {
    const r = await tx.query<Row>(`${SELECT} where r.idempotency_key like $1 and r.split_id is not null`, [`${key.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}:%`]);
    const index = (row: Row): string => row.idempotency_key.slice(key.length + 1);
    return r.rows.filter((row) => /^[0-9]+$/.test(index(row))).sort((a, b) => Number(index(a)) - Number(index(b))).map(toRequest);
  }

  /** `open` to the given state, and the row as it then stands (another answer may have got there first); `moved` is true for the one call that moved it. */
  private async close(id: string, status: RequestStatus, now: Date): Promise<{ request: PaymentRequest; moved: boolean }> {
    await letGo(this.db, id, now);
    const r = await this.db.query(`update ops.payment_request set status = $2, updated_at = $3 where id = $1 and status = 'open' returning id`, [id, status, now]);
    return { request: (await this.get(id))!, moved: r.rows.length > 0 };
  }

  private async refuse(req: PaymentRequest, status: 'declined' | 'cancelled', now: Date): Promise<PaymentRequestView> {
    const { request: found, moved } = req.status === 'open' ? await this.close(req.id, status, now) : { request: req, moved: false };
    if (found.status !== status) throw new RequestClosedError(found.status);
    if (moved && status === 'declined') await this.notices.declined(found, now);
    return view(found);
  }

  private sendFor(req: PaymentRequest, key: string, now: Date): Promise<TransferView> {
    return this.send.send(req.payerPartyId, { toPartyId: req.requesterPartyId, amount: toWire(req.amount) }, key, now);
  }

  /** The claiming transfer; a key that comes with the call names it from here on. */
  private async answerClaimed(req: PaymentRequest, now: Date, subject?: string): Promise<PaymentRequestView & { transfer: TransferView }> {
    const { idempotencyKey } = (await this.send.transferById(req.transferId!))!;
    if (subject !== undefined) await putMarker(this.db, { kind: PAYER_KEY_KIND, subjectId: subject, value: idempotencyKey });
    return this.answerTransfer(req, idempotencyKey, now);
  }

  /** A transfer of this request, replayed, and the request as it stands after: a replay may release a hold whose time has passed. */
  private async answerTransfer(req: PaymentRequest, transferKey: string, now: Date): Promise<PaymentRequestView & { transfer: TransferView }> {
    const transfer = await this.sendFor(req, transferKey, now);
    return { ...view((await this.get(req.id))!), transfer };
  }

  /**
   * The transfer key this call sends under: the first unused one, or one naming a live transfer of this very payment. With a payer's key
   * it is written to that key before anything is sent; the first write stands, so two calls with one key take one attempt.
   */
  private async nextAttempt(req: PaymentRequest, subject: string | undefined): Promise<string> {
    const { key } = await this.attempt(req, 1, (t) => !ENDED.has(t.state));
    if (subject === undefined) return key;
    await putMarker(this.db, { kind: PAYER_KEY_KIND, subjectId: subject, value: key });
    return (await this.attempt(req, attemptNumber((await getMarker(this.db, PAYER_KEY_KIND, subject))!))).key;
  }

  /** From attempt `from` on, the first key that is unused, or whose transfer is this very payment and passes `takes`. */
  private async attempt(req: PaymentRequest, from: number, takes: (t: Transfer) => boolean = () => true): Promise<{ key: string; transfer?: Transfer }> {
    for (let n = from; ; n += 1) {
      const key = n === 1 ? payKey(req.id) : `${payKey(req.id)}:${n}`;
      const t = await this.send.transferByKey(key);
      if (!t) return { key };
      if (answers(t, req) && takes(t)) return { key, transfer: t };
    }
  }
}

/**
 * A stored split as answered to a repeat, which adds nothing: the first body is not kept, so it cannot be told from a changed one.
 * The total is what the rows give, one share for each request and one for the requester; the remainder the requester absorbed
 * (less than one minor unit for each share) is not stored and is not in it.
 */
function storedSplit(requests: PaymentRequest[]): SplitView {
  const { splitId, amount } = requests[0]!;
  const total = money(amount.minor * BigInt(requests.length + 1), amount.currency);
  return { id: splitId!, total: toWire(total), share: toWire(amount), requests: requests.map(view) };
}

function parseAmount(v: unknown): Money {
  let amount: Money;
  try {
    amount = fromWire(v as { minor: string; currency: string });
  } catch {
    throw new DomainError('VALIDATION_FAILED', 'amount must be { minor, currency } in USD or ILS');
  }
  if (amount.minor <= 0n) throw new DomainError('VALIDATION_FAILED', 'Amount must be positive');
  return amount;
}

function parseNote(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || v.length > NOTE_MAX) throw new DomainError('VALIDATION_FAILED', `note must be text of at most ${NOTE_MAX} characters`);
  return v;
}

export function view(r: PaymentRequest): PaymentRequestView {
  return {
    id: r.id,
    requesterPartyId: r.requesterPartyId,
    payerPartyId: r.payerPartyId,
    amount: toWire(r.amount),
    ...(r.note ? { note: r.note } : {}),
    ...(r.splitId ? { splitId: r.splitId } : {}),
    status: r.status,
    ...(r.transferId ? { transferId: r.transferId } : {}),
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
  };
}

function toRequest(r: Row): PaymentRequest {
  const claimed = r.status === 'paid';
  const transferId = claimed && r.let_go ? undefined : r.transfer_id;
  return {
    id: r.id,
    requesterPartyId: r.requester_party_id,
    payerPartyId: r.payer_party_id,
    amount: money(BigInt(r.amount_minor), r.currency),
    ...(r.note ? { note: r.note } : {}),
    ...(r.split_id ? { splitId: r.split_id } : {}),
    status: claimed && !REACHED.has(r.transfer_state!) ? 'open' : r.status,
    ...(transferId ? { transferId } : {}),
    createdAt: new Date(r.created_at).toISOString(),
    expiresAt: new Date(r.expires_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}
