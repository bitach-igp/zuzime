// Ask for money before the payer has joined (T-1109, REQ-PAY-004 enabling; phase 1 gap 7). A member makes a request without
// naming anyone and gets a link: a 256-bit random token that only exists in the response that creates it (the database keeps
// its SHA-256), good for 14 days (as REQ-PAY-004 requests are) and for one claim. The requester sends the link however they
// like. Opening it on the web shows the requester's first name and last initial (REQ-PAY-008) and the amount, nothing else
// (the public preview below), and sends the person to join. Once they have joined and passed T1 and claim the link in the
// app, it becomes an ordinary payment request addressed to them (T-0507: inbox, 14 days from the claim, decline, pay), and
// paying it is the ordinary send with its limits, new-pair hold and idempotency. No money moves when a link is made or
// claimed (ADR-018: nothing is held for a person with no account). So a claimer in the 24-hour recovery hold may claim;
// paying the request waits for the end of the hold.
//
// Every link that is not usable (unknown, malformed, expired, used, cancelled, or the requester's own) answers the one 404
// below with no detail, so a visitor learns nothing a stranger could probe. The note is untrusted member text: stored and
// handed to the claimer as written, never put in a preview, a log or a text. The token and the note are never logged.
//
// The public preview has no caller identity to limit per client: one in-memory bucket per API process, PREVIEW_PER_MINUTE
// answers in each clock minute (a 429 past it); a per-IP rule belongs at the edge (the CDN/WAF). A 256-bit token cannot be
// guessed, so the bucket protects the database, not the links.
import { createHash, randomBytes } from 'node:crypto';
import { DomainError, fromWire, isUuidShape, money, toWire, uuidv7, type Currency, type Money } from '@zuz/domain';
import { assertNotRestricted, inGoodStanding } from '../auth/recovery.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { created, ok, requirePrincipal, route, type Handler } from '../http.ts';
import type { KycService } from '../kyc/service.ts';
import type { DisplayNameService } from '../me/display-name.ts';
import { NOTE_MAX, REQUEST_TTL_MS, view as requestView, type PaymentRequestService, type PaymentRequestView } from './requests.ts';

export const LINK_FLAG = 'phase1.requestLink';
export const LINK_TTL_MS = REQUEST_TTL_MS;
/** New links one requester may start in any 24 hours. */
export const LINKS_PER_DAY = 10;
/** Answers the public preview gives per API process in one clock minute, whoever asks. */
export const PREVIEW_PER_MINUTE = 120;
const DAY_MS = 24 * 60 * 60_000;
const LIST_LIMIT = 100;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;
export type LinkStatus = 'open' | 'claimed' | 'cancelled' | 'expired';

/** The OpenAPI `RequestLink`. Never the token. */
export interface RequestLinkView {
  id: string;
  status: LinkStatus;
  amount: ReturnType<typeof toWire>;
  note?: string;
  /** Set once claimed: the ordinary payment request that now exists. */
  requestId?: string;
  createdAt: string;
  expiresAt: string;
}

/** The OpenAPI `RequestLinkCreated`: the link, plus its token, which is shown once. */
export interface RequestLinkCreated extends RequestLinkView {
  token: string;
}

/** The OpenAPI `RequestLinkPreview`: all the public page may know. */
export interface RequestLinkPreview {
  requesterDisplayName?: string;
  amount: ReturnType<typeof toWire>;
  expiresAt: string;
}

interface Row {
  id: string;
  requester_party_id: string;
  amount_minor: string;
  currency: Currency;
  note: string | null;
  status: LinkStatus;
  payment_request_id: string | null;
  claimed_by_party_id: string | null;
  created_at: string | Date;
  expires_at: string | Date;
}

interface Deps {
  db: Database;
  requests: Pick<PaymentRequestService, 'createForClaim' | 'get'>;
  identity: Pick<IdentityRepository, 'findUser' | 'getRestriction'>;
  kyc: Pick<KycService, 'requireApproved'>;
  names: Pick<DisplayNameService, 'get'>;
}

/** The one answer for any link that cannot be used. No detail: which of the reasons it was is nobody's business. */
const gone = () => new DomainError('NOT_FOUND', 'This link is no longer valid');
const hashOf = (token: string): Buffer => createHash('sha256').update(token).digest();

export class RequestLinkService {
  private readonly d: Deps;
  private bucket = { minute: -1, used: 0 };
  constructor(d: Deps) {
    this.d = d;
  }

  /** POST /p2p/request-links. The daily cap is judged under the requester's advisory lock, so requests at once cannot all pass it. */
  async create(requesterPartyId: string, body: unknown, now: Date): Promise<RequestLinkCreated> {
    const input = parse(body);
    const requester = await this.d.identity.findUser(requesterPartyId);
    if (!requester || requester.status === 'closed') throw new DomainError('UNAUTHENTICATED', 'Account unavailable');
    await this.d.kyc.requireApproved(requesterPartyId, 'T1');
    const token = randomBytes(32).toString('base64url');
    const row = await this.d.db.transaction(async (tx) => {
      await tx.query(`select pg_advisory_xact_lock(hashtextextended('request-link:' || $1::text, 0))`, [requesterPartyId]);
      const recent = await tx.query<{ n: string }>('select count(*) as n from ops.request_link where requester_party_id = $1 and created_at > $2', [requesterPartyId, new Date(now.getTime() - DAY_MS)]);
      if (Number(recent.rows[0]!.n) >= LINKS_PER_DAY) throw new DomainError('RATE_LIMITED', 'Too many request links today; try again tomorrow');
      const id = uuidv7(now);
      await tx.query(
        `insert into ops.request_link (id, requester_party_id, token_hash, amount_minor, currency, note, status, created_at, expires_at, updated_at) values ($1, $2, $3, $4, $5, $6, 'open', $7, $8, $7)`,
        [id, requesterPartyId, hashOf(token), input.amount.minor.toString(), input.amount.currency, input.note ?? null, now, new Date(now.getTime() + LINK_TTL_MS)],
      );
      return (await tx.query<Row>('select * from ops.request_link where id = $1', [id])).rows[0]!;
    });
    return { ...view(row), token };
  }

  /** GET /p2p/request-links: the requester's links, newest first, after ending what is past its 14 days. */
  async list(requesterPartyId: string, now: Date): Promise<{ items: RequestLinkView[] }> {
    await this.expireDue(now, requesterPartyId);
    const r = await this.d.db.query<Row>('select * from ops.request_link where requester_party_id = $1 order by created_at desc, id desc limit $2', [requesterPartyId, LIST_LIMIT]);
    return { items: r.rows.map(view) };
  }

  /** POST /p2p/request-links/{id}/cancel: the requester withdraws an open link. Idempotent; a claimed or expired link answers 409. */
  async cancel(requesterPartyId: string, id: string, now: Date): Promise<RequestLinkView> {
    const mine = async () => {
      const row = isUuidShape(id) ? (await this.d.db.query<Row>('select * from ops.request_link where id = $1', [id])).rows[0] : undefined;
      if (!row || row.requester_party_id !== requesterPartyId) throw new DomainError('NOT_FOUND', 'Link not found');
      return row;
    };
    await mine();
    await this.expireDue(now, requesterPartyId);
    await this.d.db.query(`update ops.request_link set status = 'cancelled', updated_at = $2 where id = $1 and status = 'open'`, [id, now]);
    const row = await mine();
    if (row.status !== 'cancelled') throw new DomainError('IDEMPOTENCY_CONFLICT', `This link is ${row.status}`);
    return view(row);
  }

  /** GET /p2p/request-links/{token}/preview: public. The requester's name and the amount; a dead link is the one 404. */
  async preview(token: string, now: Date): Promise<RequestLinkPreview> {
    const minute = Math.floor(now.getTime() / 60_000);
    if (this.bucket.minute !== minute) this.bucket = { minute, used: 0 };
    if (this.bucket.used >= PREVIEW_PER_MINUTE) throw new DomainError('RATE_LIMITED', 'Too many requests; try again in a minute');
    this.bucket.used += 1;
    const row = await this.live(token, now);
    if (!row) throw gone();
    const name = (await this.d.names.get(row.requester_party_id)).displayName;
    return { ...(name ? { requesterDisplayName: name } : {}), amount: toWire(money(BigInt(row.amount_minor), row.currency)), expiresAt: new Date(row.expires_at).toISOString() };
  }

  /**
   * POST /p2p/request-links/claim: a member who has passed T1 takes the link. The link and the new payment request change in
   * one transaction under a row lock, so of two claims at once exactly one wins and the other finds it used. The same
   * claimer again (a lost response) gets the same request back. Answers the ordinary PaymentRequest.
   */
  async claim(claimerPartyId: string, body: unknown, now: Date): Promise<PaymentRequestView> {
    const raw = (body ?? {}) as { token?: unknown };
    if (typeof raw.token !== 'string') throw new DomainError('VALIDATION_FAILED', 'token is required', { field: 'token' });
    const claimer = await this.d.identity.findUser(claimerPartyId);
    if (!claimer || claimer.status === 'closed' || claimer.status === 'pending') throw new DomainError('UNAUTHENTICATED', 'Account unavailable');
    await this.d.kyc.requireApproved(claimerPartyId, 'T1');
    if (!TOKEN_SHAPE.test(raw.token)) throw gone();
    const hash = hashOf(raw.token);
    const outcome = await this.d.db.transaction(async (tx) => {
      const row = (await tx.query<Row>('select * from ops.request_link where token_hash = $1 for update', [hash])).rows[0];
      if (!row) throw gone();
      if (row.status === 'claimed' && row.claimed_by_party_id === claimerPartyId) return { again: row.payment_request_id! };
      if (row.status !== 'open' || Date.parse(new Date(row.expires_at).toISOString()) <= now.getTime() || row.requester_party_id === claimerPartyId || !(await this.requesterInGoodStanding(row.requester_party_id, now))) throw gone();
      const request = await this.d.requests.createForClaim(tx, { key: `request-link:${row.id}:claim`, requester: row.requester_party_id, payer: claimerPartyId, amount: money(BigInt(row.amount_minor), row.currency), note: row.note ?? undefined, now });
      await tx.query(`update ops.request_link set status = 'claimed', payment_request_id = $2, claimed_by_party_id = $3, updated_at = $4 where id = $1 and status = 'open'`, [row.id, request.id, claimerPartyId, now]);
      return { request: requestView(request) };
    });
    if ('request' in outcome) return outcome.request;
    return requestView((await this.d.requests.get(outcome.again))!);
  }

  /**
   * Open links past their 14 days become expired. Returns how many; safe any time (the worker sweep calls it, T-1135). Only `open` rows
   * are ever written: the request_link_guard trigger refuses any update of a row that has left `open`, so the outer update repeats the
   * status test (not only the subselect's). A link claimed or cancelled between the two reads is then skipped when the update meets its
   * new version (READ COMMITTED re-checks the row's current values), instead of raising 23514 and failing the whole batch.
   */
  async expireDue(now: Date, requesterPartyId?: string, limit = 500): Promise<number> {
    const r = await this.d.db.query<{ id: string }>(
      `update ops.request_link set status = 'expired', updated_at = $1 where status = 'open' and id in (select id from ops.request_link where status = 'open' and expires_at <= $1 and ($2::uuid is null or requester_party_id = $2::uuid) order by expires_at limit $3) returning id`,
      [now, requesterPartyId ?? null, limit],
    );
    return r.rows.length;
  }

  /**
   * The open, unexpired link for a token whose requester is in good standing, or nothing. A requester who has closed their
   * account, or is in the 24-hour recovery hold (someone may have taken the account over, and a payer must not be sent to it
   * by a link made before), makes every one of their links a plain dead link; from the end of the hold the links work again.
   */
  private async live(token: string, now: Date): Promise<Row | undefined> {
    if (!TOKEN_SHAPE.test(token)) return undefined;
    const row = (await this.d.db.query<Row>(`select * from ops.request_link where token_hash = $1 and status = 'open' and expires_at > $2`, [hashOf(token), now])).rows[0];
    return row && (await this.requesterInGoodStanding(row.requester_party_id, now)) ? row : undefined;
  }

  private async requesterInGoodStanding(partyId: string, now: Date): Promise<boolean> {
    const user = await this.d.identity.findUser(partyId);
    return !!user && inGoodStanding(this.d.identity, user, now);
  }
}

interface Parsed {
  amount: Money;
  note?: string;
}

function parse(body: unknown): Parsed {
  const b = (body ?? {}) as { amount?: unknown; note?: unknown };
  let amount: Money;
  try {
    if (typeof (b.amount as { minor?: unknown } | undefined)?.minor !== 'string') throw new Error('minor is a decimal string');
    amount = fromWire(b.amount as { minor: string; currency: string });
  } catch {
    throw new DomainError('VALIDATION_FAILED', 'amount must be { minor, currency } in USD or ILS', { field: 'amount' });
  }
  if (amount.minor <= 0n || amount.minor.toString().length > 15) throw new DomainError('VALIDATION_FAILED', 'amount must be a positive amount', { field: 'amount' });
  const note = b.note;
  if (note !== undefined && note !== null && note !== '' && (typeof note !== 'string' || note.length > NOTE_MAX)) throw new DomainError('VALIDATION_FAILED', `note must be text of at most ${NOTE_MAX} characters`, { field: 'note' });
  return { amount, ...(typeof note === 'string' && note !== '' ? { note } : {}) };
}

function view(r: Row): RequestLinkView {
  return {
    id: r.id,
    status: r.status,
    amount: toWire(money(BigInt(r.amount_minor), r.currency)),
    ...(r.note ? { note: r.note } : {}),
    ...(r.payment_request_id ? { requestId: r.payment_request_id } : {}),
    createdAt: new Date(r.created_at).toISOString(),
    expiresAt: new Date(r.expires_at).toISOString(),
  };
}

/**
 * The five request-link routes. Each needs both `p2p.enabled` and `phase1.requestLink` (FEATURE_OFF 404 otherwise); the
 * preview is public (nobody has joined yet). None moves money, so none takes a step-up or an Idempotency-Key: a retried
 * create is a new link (the token is shown once and is not stored, so a replay could not return it), bounded by the daily cap.
 */
export function requestLinkHandlers(links: RequestLinkService, flags: FeatureFlags, webOrigin?: string): Record<string, Handler> {
  const gate = async () => {
    if (!(await flags.isOn('p2p.enabled')) || !(await flags.isOn(LINK_FLAG))) throw new DomainError('FEATURE_OFF', 'Request links are not enabled');
  };
  return {
    createRequestLink: route(async (req) => {
      const p = requirePrincipal(req);
      assertNotRestricted(p, 'p2p_send', req.now);
      await gate();
      return created(await links.create(p.partyId, req.body, req.now));
    }),
    listRequestLinks: route(async (req) => {
      const p = requirePrincipal(req);
      await gate();
      return ok(await links.list(p.partyId, req.now));
    }),
    cancelRequestLink: route(async (req) => {
      const p = requirePrincipal(req);
      await gate();
      return ok(await links.cancel(p.partyId, req.params['id'] ?? '', req.now));
    }),
    claimRequestLink: route(async (req) => {
      const p = requirePrincipal(req);
      await gate();
      return ok(await links.claim(p.partyId, req.body, req.now));
    }),
    // CORS lives on this route only (the page is on another origin than the API): the one configured origin, no credentials, never `*`.
    // It is added to errors too, or the browser could not read the 404 that says "no longer valid". A plain GET with an Accept header
    // is a simple request, so there is no preflight and no OPTIONS route.
    previewRequestLink: async (req) => {
      const res = await route(async (r) => {
        await gate();
        return ok(await links.preview(r.params['token'] ?? '', r.now));
      })(req);
      if (!webOrigin) return res;
      const allowed = req.headers['origin'] === webOrigin;
      return { ...res, headers: { ...res.headers, vary: 'Origin', ...(allowed ? { 'access-control-allow-origin': webOrigin } : {}) } };
    },
  };
}
