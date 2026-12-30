// CrowdedMemberCards (T-1169, REQ-CRD-003, ADR-019 decision 4): MemberCardPort over Crowded's card routes. DORMANT: no registry binding, no config key,
// no flag, no vendor call (a binding is a later card). The five actions are CONFIRMED in the docs (`POST /chapters/{c}/cards/{id}/freeze | unfreeze |
// close | report-lost | report-stolen`, no body, no idempotency key, the answer is the card with its new `status`); what a REPEAT does is not in the docs.
// The sandbox block is `describe.skip` (no card exists to act on until T-1147 issues one); today this runs against `FakeCrowded` only.
//
// How the port's promises are kept on an API that gives less:
// - A ref is `k:<chapter>:<card>`, each part `[A-Za-z0-9_-]{1,64}` (`parsePerDiemRef('k', ...)`): any other string is `UNKNOWN_CARD` with NO request, and the id
//   goes into a URL path only after that. A card of another chapter is the vendor's 404 (`UNKNOWN_CARD`); a card whose `depositProduct` is not `perdiem` (a wallet
//   or a checking card) is `UNKNOWN_CARD` too, and nothing is sent for it: this port acts on a member's per-diem card only.
// - Every action READS the card first and decides with `cardTransition` (the table the port and the simulator share): a no-op (freeze of a frozen card, close of
//   a closed one) and an illegal move send NOTHING; a legal one sends ONE POST. So the adapter never depends on what the vendor answers to a repeat, and an
//   irreversible action is never sent for a card that has already ended with another intent. A retry after a lost answer reads the new state and answers it.
// - The answer of the POST must carry the card's id and the status the table says; anything else is `PROVIDER_UNAVAILABLE`. A 4xx refusal (a race: someone
//   acted between our read and our POST) is answered by a second READ: the target is success, another end is `ILLEGAL_TRANSITION`, anything else is
//   `PROVIDER_UNAVAILABLE`. A 404 is `UNKNOWN_CARD`. A 401, 403, 429, 5xx, a transport error, an unreadable body and a status we do not model (`Inactive`,
//   `SuspectedFraud`, a word we do not know) are `PROVIDER_UNAVAILABLE` with FIXED text and bind no key: Crowded's own message can echo what we sent.
// - Only `cardId`, `depositProduct` and `status` of an answer are read (and `contactId`, for `detailsToken` alone). `last4Digits`, `expirationDate`, `contactName` and every other field are never read,
//   returned, stored or put in an error; the result is `{ status }`.
// - Keys: the KeyLedger holds `card:key:<key>` bound to an HMAC-SHA256 of `(action, ref)` under a secret `hmacKey` (32+ characters, no default) and the status
//   the key answered; nothing else. The same key and input replays with NO request; another action or card under the key is `IDEMPOTENCY_CONFLICT` with none.
//   A refusal binds nothing. The key is recorded AFTER the vendor call: a call that dies in between is re-read by the retry, which is safe because every action
//   is a state change the read sees. Calls with one key, and calls on one card, run one at a time in this process (key first, then card), so two calls
//   with one key make one POST; across processes a ledger with `putIfAbsent` settles who bound a key first (as the other Crowded adapters note).
// - Nothing is retried inside a call; retries belong to the workflow.
// - `authorizations` (T-1445) reads `GET /chapters/{c}/cards/{id}/authorizations` (documented in the inventory, seen only in the sandbox: UNCONFIRMED for
//   per-diem cards in production). The ref and the window are checked before any request; the card is read first and must be a per-diem card (a status the
//   port does not model does not matter here); the list is paged with `filter[createdAt][min|max]` and `sort[direction]=asc`, and the adapter cuts
//   `from <= createdAt < to`, drops a repeated id and sorts oldest first itself (the vendor's bounds and order are not relied on). The WHOLE window is read
//   before the first row is yielded: a status we do not know, an amount that is not whole non-negative cents, an id that is not `[A-Za-z0-9_-]{1,64}`, a row
//   of another card or a timestamp that is not a date fails the read whole (`PROVIDER_UNAVAILABLE`, fixed text). Only `id`, `cardId`, `amount`, `status`,
//   `recurring`, `createdAt` and `merchant.mcc` are read; the merchant's name and location and the decline reason are never read. The ref is `a:<chapter>:<card>:<id>`.
// - `detailsToken` (T-2280) reads the card, as above, and for an Active or Frozen one sends `POST /chapters/{c}/contacts/{contactId}/embedded-token` (no body;
//   api-inventory 4.13). The token is the contact's, so the `contactId` that the read named must be the one in the stored owner ref (`o:<chapter>:<contact>`)
//   of the same chapter; otherwise `UNKNOWN_CARD`, and no token is asked for. Only `accessToken` and `expiresIn` (seconds) of the answer are read; the expiry
//   is counted from before the call. An answer that is not a token in the bearer alphabet with a whole number of seconds from 1 to `MAX_TOKEN_SECONDS` is
//   `PROVIDER_UNAVAILABLE`, and so is every failure of that call, a 404 included (the card was just read). The token is returned once and is in no ledger, log or error.
import {
  authorizationWindow,
  cardTransition,
  isIsoInstant,
  MemberCardError,
  type MemberCardAction,
  type MemberCardAuthorization,
  type MemberCardAuthorizationStatus,
  type MemberCardAuthorizationWindow,
  type MemberCardDetailsPort,
  type MemberCardDetailsToken,
  type MemberCardErrorCode,
  type MemberCardPort,
  type MemberCardResult,
  type MemberCardStatus,
} from '@zuz/ports';
import { CrowdedApiError, type CrowdedClient } from './client.ts';
import { guardLedger, InMemoryKeyLedger, type KeyLedger } from './institution-banking.ts';
import { fromCents, isRecord, low, macOf, parsePerDiemRef } from './map.ts';

export interface CrowdedMemberCardsOptions {
  client: CrowdedClient;
  /** A secret of at least 32 characters (from configuration; there is no default) keying every hash this adapter stores. */
  hmacKey: string;
  /** Remembers key bindings. In memory by default; production wires one that persists (as for the other Crowded adapters). */
  ledger?: KeyLedger;
  /** The clock a details token's expiry is counted on. */
  now?: () => Date;
}

const KEY = { min: 8, max: 128 };
const UNAVAILABLE = 'The card provider is not available';

function fail(code: MemberCardErrorCode, message: string): never {
  throw new MemberCardError(code, message);
}

/** Crowded's card statuses that the port models. `Inactive` and `SuspectedFraud` are deliberately absent: they fail closed. */
const STATUS: Record<string, MemberCardStatus> = { active: 'active', frozen: 'frozen', closedbycustomer: 'closed', lost: 'lost', stolen: 'stolen' };
const PATH: Record<MemberCardAction, string> = { freeze: 'freeze', unfreeze: 'unfreeze', close: 'close', lost: 'report-lost', stolen: 'report-stolen' };
const STATUSES = new Set<string>(Object.values(STATUS));
const AUTH_STATUS: Record<string, MemberCardAuthorizationStatus> = { authorized: 'authorized', completed: 'completed', canceled: 'canceled', declined: 'declined' };
/** The characters of a bearer token (RFC 6750); a JWT is made of them. */
const TOKEN = /^[A-Za-z0-9._~+/=-]{1,8192}$/;
/** The longest life a details token may have: it is short-lived by contract, so a longer one is not believed. */
const MAX_TOKEN_SECONDS = 3600;
const VENDOR_ID = /^[A-Za-z0-9_-]{1,64}$/;

interface Target {
  chapterId: string;
  id: string;
}

export class CrowdedMemberCards implements MemberCardPort, MemberCardDetailsPort {
  private readonly c: CrowdedClient;
  private readonly key: string;
  private readonly ledger: KeyLedger;
  private readonly now: () => Date;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(opts: CrowdedMemberCardsOptions) {
    if (typeof opts.hmacKey !== 'string' || opts.hmacKey.length < 32) throw new Error('CrowdedMemberCards needs an hmacKey of at least 32 characters');
    this.c = opts.client;
    this.key = opts.hmacKey;
    this.now = opts.now ?? (() => new Date());
    this.ledger = guardLedger(opts.ledger ?? new InMemoryKeyLedger(), () => fail('PROVIDER_UNAVAILABLE', UNAVAILABLE));
  }

  freezeCard(cardRef: string, idempotencyKey: string): Promise<MemberCardResult> {
    return this.act('freeze', cardRef, idempotencyKey);
  }
  unfreezeCard(cardRef: string, idempotencyKey: string): Promise<MemberCardResult> {
    return this.act('unfreeze', cardRef, idempotencyKey);
  }
  closeCard(cardRef: string, idempotencyKey: string): Promise<MemberCardResult> {
    return this.act('close', cardRef, idempotencyKey);
  }
  reportLost(cardRef: string, idempotencyKey: string): Promise<MemberCardResult> {
    return this.act('lost', cardRef, idempotencyKey);
  }
  reportStolen(cardRef: string, idempotencyKey: string): Promise<MemberCardResult> {
    return this.act('stolen', cardRef, idempotencyKey);
  }

  async cardStatus(cardRef: string): Promise<MemberCardResult> {
    return { status: await this.read(this.target(cardRef)) };
  }

  async detailsToken(cardRef: string, ownerRef: string): Promise<MemberCardDetailsToken> {
    const t = this.target(cardRef);
    const owner = parsePerDiemRef('o', ownerRef);
    if (!owner || owner.chapterId !== t.chapterId) return fail('UNKNOWN_CARD', 'Unknown card');
    const { status, contactId } = await this.card(t);
    if (status !== 'active' && status !== 'frozen') return fail('ILLEGAL_TRANSITION', 'The card has ended');
    if (typeof contactId !== 'string' || !VENDOR_ID.test(contactId)) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
    if (contactId !== owner.id) return fail('UNKNOWN_CARD', 'Unknown card');
    const asked = this.now().getTime();
    try {
      const d = (await this.c.post(`/chapters/${t.chapterId}/contacts/${contactId}/embedded-token`)).data;
      const token = isRecord(d) ? d['accessToken'] : undefined;
      const seconds = isRecord(d) ? d['expiresIn'] : undefined;
      if (typeof token === 'string' && TOKEN.test(token) && typeof seconds === 'number' && Number.isInteger(seconds) && seconds > 0 && seconds <= MAX_TOKEN_SECONDS) {
        return { token, expiresAt: new Date(asked + seconds * 1000).toISOString() };
      }
    } catch {
      // The same fixed answer whatever failed.
    }
    return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
  }

  async *authorizations(input: MemberCardAuthorizationWindow): AsyncGenerator<MemberCardAuthorization> {
    const t = this.target((input as Partial<MemberCardAuthorizationWindow> | null | undefined)?.cardRef);
    const w = authorizationWindow(input.from, input.to);
    yield* await this.collect(t, w.from, w.to);
  }

  // ---- plumbing -----------------------------------------------------------------------------------------------

  private target(ref: unknown): Target {
    const p = parsePerDiemRef('k', ref);
    return p ? { chapterId: p.chapterId, id: p.id } : fail('UNKNOWN_CARD', 'Unknown card');
  }

  /** One at a time per name within this process. */
  private async locked<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(name) ?? Promise.resolve();
    const next = prev.then(fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(name, tail);
    try {
      return await next;
    } finally {
      if (this.locks.get(name) === tail) this.locks.delete(name);
    }
  }

  /** Order: the key's length, the ref's shape, then (one key at a time, then one card at a time) the binding, the card, the table, the vendor. */
  private async act(action: MemberCardAction, ref: string, key: string): Promise<MemberCardResult> {
    if (typeof key !== 'string' || key.length < KEY.min || key.length > KEY.max) fail('VALIDATION_FAILED', 'The idempotency key must be 8 to 128 characters');
    const t = this.target(ref);
    const mac = macOf(this.key, 'card', [action, ref]);
    return this.locked(`key:${key}`, () => this.locked(`card:${ref}`, () => this.run(action, t, `card:key:${key}`, mac)));
  }

  private async run(action: MemberCardAction, t: Target, slot: string, mac: string): Promise<MemberCardResult> {
    const prior = await this.ledger.get(slot);
    if (prior) return this.replay(prior, mac);
    const current = await this.read(t);
    const want = cardTransition(current, action);
    if (want === undefined) return fail('ILLEGAL_TRANSITION', 'The card cannot make that change');
    if (want !== current) await this.send(action, t, want);
    const entry = { body: mac, result: { status: want } };
    const won = this.ledger.putIfAbsent ? await this.ledger.putIfAbsent(slot, entry) : (await this.ledger.put(slot, entry), true);
    if (!won) {
      const first = await this.ledger.get(slot);
      return first ? this.replay(first, mac) : fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
    }
    return { status: want };
  }

  private replay(prior: { body: string; result: unknown }, mac: string): MemberCardResult {
    if (prior.body !== mac) fail('IDEMPOTENCY_CONFLICT', 'The idempotency key was used with different input');
    const status = isRecord(prior.result) ? prior.result['status'] : undefined;
    return typeof status === 'string' && STATUSES.has(status) ? { status: status as MemberCardStatus } : fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
  }

  /** The card's status, from `GET`. A card that is not a per-diem card of this chapter is unknown; a status we do not model is not guessed. */
  private async read(t: Target): Promise<MemberCardStatus> {
    return (await this.card(t)).status;
  }

  /** `read`, with the contact the card belongs to as the vendor sent it (used only by `detailsToken`; never returned to a caller). */
  private async card(t: Target): Promise<{ status: MemberCardStatus; contactId: unknown }> {
    try {
      const r = await this.c.get(`/chapters/${t.chapterId}/cards/${t.id}`);
      const card = r.data;
      if (!isRecord(card) || String(card['cardId']) !== t.id) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
      if (low(card['depositProduct']) !== 'perdiem') return fail('UNKNOWN_CARD', 'Unknown card');
      const status = STATUS[low(card['status'])] ?? fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
      return { status, contactId: card['contactId'] };
    } catch (e) {
      throw this.failure(e);
    }
  }

  /** Every authorization of the window, read whole, cut to `[from, to)`, once each, oldest first. */
  private async collect(t: Target, from: Date, to: Date): Promise<MemberCardAuthorization[]> {
    const rows = new Map<string, { at: number; row: MemberCardAuthorization }>();
    try {
      const card = (await this.c.get(`/chapters/${t.chapterId}/cards/${t.id}`)).data;
      if (!isRecord(card) || String(card['cardId']) !== t.id) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
      if (low(card['depositProduct']) !== 'perdiem') return fail('UNKNOWN_CARD', 'Unknown card');
      const query = { 'filter[createdAt][min]': from.toISOString(), 'filter[createdAt][max]': to.toISOString(), 'sort[field]': 'createdAt', 'sort[direction]': 'asc' };
      for await (const raw of this.c.list(`/chapters/${t.chapterId}/cards/${t.id}/authorizations`, query)) {
        const row = this.authorization(raw, t);
        const at = Date.parse(row.createdAt);
        const seen = rows.get(row.authorizationRef);
        // A repeated id (a list that shifted between pages) must be the same row; a copy that differs fails the read, we do not pick one.
        if (seen && JSON.stringify(seen.row, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) !== JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
        if (at >= from.getTime() && at < to.getTime()) rows.set(row.authorizationRef, { at, row });
      }
    } catch (e) {
      throw this.failure(e);
    }
    return [...rows.values()].sort((a, b) => a.at - b.at || (a.row.authorizationRef < b.row.authorizationRef ? -1 : 1)).map((x) => x.row);
  }

  private authorization(raw: unknown, t: Target): MemberCardAuthorization {
    if (!isRecord(raw) || String(raw['cardId']) !== t.id) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
    const rawId = raw['id'];
    // Only a non-empty string or a safe integer is an id: a missing, null, boolean, fractional or object id must not turn into text that passes.
    const id = typeof rawId === 'string' ? rawId : typeof rawId === 'number' && Number.isSafeInteger(rawId) ? String(rawId) : '';
    const status = AUTH_STATUS[low(raw['status'])];
    const amount = fromCents(raw['amount']);
    if (!VENDOR_ID.test(id) || status === undefined || amount.minor < 0n) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
    const created = raw['createdAt'];
    if (!isIsoInstant(created)) return fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
    const mcc = isRecord(raw['merchant']) ? raw['merchant']['mcc'] : undefined;
    return {
      authorizationRef: `a:${t.chapterId}:${t.id}:${id}`,
      status,
      amount,
      ...(typeof mcc === 'string' && /^\d{4}$/.test(mcc) ? { mcc } : {}),
      recurring: raw['recurring'] === true,
      createdAt: new Date(created).toISOString(),
    };
  }

  /** One POST with no body. Its answer must be the card, in the status the table says. */
  private async send(action: MemberCardAction, t: Target, want: MemberCardStatus): Promise<void> {
    try {
      const r = await this.c.post(`/chapters/${t.chapterId}/cards/${t.id}/${PATH[action]}`);
      const card = r.data;
      if (!isRecord(card) || String(card['cardId']) !== t.id || STATUS[low(card['status'])] !== want) fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
      return;
    } catch (e) {
      // Only a 4xx refusal is read again: the vendor and we disagree about the card's state (a race). Everything else is `failure`.
      if (!(e instanceof CrowdedApiError && (e.status === 400 || e.status === 409 || e.status === 422))) throw this.failure(e);
    }
    const now = await this.read(t);
    if (now === want) return;
    if (cardTransition(now, action) === undefined) fail('ILLEGAL_TRANSITION', 'The card cannot make that change');
    fail('PROVIDER_UNAVAILABLE', UNAVAILABLE);
  }

  /** Every failure in the port's closed set with FIXED text (the vendor's message can echo what we sent). */
  private failure(e: unknown): Error {
    if (e instanceof MemberCardError) return e;
    if (e instanceof CrowdedApiError && e.isMissing) return new MemberCardError('UNKNOWN_CARD', 'Unknown card');
    // Transport, auth, 429, 5xx, a malformed answer and anything unforeseen all fail secure.
    return new MemberCardError('PROVIDER_UNAVAILABLE', UNAVAILABLE);
  }
}
