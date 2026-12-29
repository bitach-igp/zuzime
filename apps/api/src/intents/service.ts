// Pending intents (T-1005, REQ-AGT-006, constitution art. 7): T2 tools create an intent, never a
// journal. A human approves in-app with a passkey step-up within 24 h, or it expires. Approval
// starts the money workflow under the member's own session, not the agent's: a P2P intent runs the very
// send a member's POST /transfers runs (T-1008), so eligibility, limits, balance, the new-pair hold and the
// receiving-currency conversion all apply, keyed `intent:{id}` so a second approval finds the same send.
// A load intent (T-1009) runs the member's POST /loads the same way; the agent names no funding method,
// so the approval does, and the intent keeps that choice so a second approval replays the same load.
// A card proposal (unfreeze, daily limit) names its card when proposed and is applied by CardService as the
// approving member, so the funder's locks hold; once approved it is not applied again. Carrying anything out
// needs the grant active and its client not blocked, except a card purchase, which has no grant row.
// A refusal leaves the intent pending under an active grant. A send that ended failed with nothing posted is refused with its stored code and
// `reason: send_ended` on every approval (T-2107): the key is fixed, so that proposal cannot send.
// Expiry (T-1010): past 24 h a pending intent is hidden, refused and swept to expired, unless its money already
// started under its key (an approval that crashed before its status write): that one is the member's approval,
// finished as such by a late approval or by the sweep.
// The member's view reads it as approved past the deadline, swept or not, a decline of it is refused at any
// time, and an approved send answers where its money is (T-1895).
// One decision per intent (T-2100): money moves only for an intent that ends approved, and one whose money moved
// never reads rejected or expired. Money started under a key is a transfer under it, other than one that failed with
// nothing posted: the one rule of every read, decline, approve and sweep. A decline and an expiry lock the intent
// row; the database makes no transfer under the key of a rejected or expired intent (ledger/0067); a card change
// being applied holds the intent for CARD_CHANGE_WINDOW_MS at most. The request that comes second answers
// IDEMPOTENCY_CONFLICT and changes nothing.
// The end of a grant declines its pending proposals by the same rule as a member's decline (`oauth/grants.ts`, T-2172).
// A proposal waits for the member only while its assistant is connected (T-2252): it is written under an active grant's row, and an
// approval that finds the grant ended, or is refused and then finds it ended, declines it by that rule.
import { createHash } from 'node:crypto';
import { DomainError, ERROR_CODES, fromWire, isUuidShape, toWire, uuidv7, type ErrorCode, type Money } from '@zuz/domain';
import type { Database, SqlClient } from '../db.ts';
import { clientHost } from '../mcp/cimd.ts';
import type { HttpRequest, Principal } from '../http.ts';
import { assertNotRestricted } from '../auth/recovery.ts';
import { holdKey } from '../cards/jit.ts';
import type { StepUpService } from '../auth/step-up.ts';
import { requireStepUp } from '../auth/step-up.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { CardStatus } from '@zuz/ports';
import { shownLast4, type CardService } from '../cards/service.ts';
import { closeIntents, INTENT_KEY_PREFIX, MONEY_STARTED_SQL as MONEY_STARTED } from '../oauth/grants.ts';
import { P2P_FLAG } from '../p2p/handlers.ts';
import type { P2pSendService } from '../p2p/send.ts';
import type { TransferService, Transfer } from '../transfers/service.ts';
import type { TransferState } from '../transfers/state-machine.ts';
import { requireWalletOn } from '../wallet/flag.ts';
import type { LoadService, LoadView } from '../wallet/loads.ts';
import { AGENT_PURCHASE_ACTION } from './purchase-end.ts';

export const INTENT_TTL_MS = 24 * 3_600_000;
/** How long a card change being applied keeps a decline and an expiry waiting when its approval never returns. */
export const CARD_CHANGE_WINDOW_MS = 5 * 60_000;
/** The money workflow's id for an approved intent (SEQ-04: start(transfer:{intentId})). */
export const intentKey = (intentId: string): string => `${INTENT_KEY_PREFIX}${intentId}`;
export type IntentKind = 'p2p' | 'load' | 'limit_change';
export type IntentStatus = 'pending' | 'approved' | 'rejected' | 'expired';
export const INTENT_STATES: readonly IntentStatus[] = ['pending', 'approved', 'rejected', 'expired'];

/** The member's own money and card paths an approved intent runs. */
export interface IntentMoney {
  p2p: Pick<P2pSendService, 'send'>;
  loads: Pick<LoadService, 'request'>;
  cards: Pick<CardService, 'forParty' | 'setStatus' | 'updateControls'>;
}

export interface ApprovalResult {
  intent: PendingIntent;
  transfer?: Transfer;
  /** Load intents: the load the approval started, as POST /loads answers it. */
  load?: LoadView;
}

/** Where an approved send's money is, in the words GET /transfers/{id} uses. */
export interface IntentTransferView {
  id: string;
  state: TransferState;
  /** While it waits: when it goes. */
  holdReleasesAt?: string;
}

export const intentTransfer = (t: Pick<Transfer, 'id' | 'state' | 'holdReleasesAt'>): IntentTransferView => ({ id: t.id, state: t.state, ...(t.state === 'pending_hold' && t.holdReleasesAt ? { holdReleasesAt: t.holdReleasesAt } : {}) });

/** How the member pays for an approved load; stored on the intent under `approval`. */
type LoadChoice = Record<string, unknown>;
const LOAD_CHOICE_FIELDS = ['method', 'paymentMethodId', 'purseCurrency'] as const;

export interface PendingIntent {
  id: string;
  grantId: string;
  partyId: string;
  kind: IntentKind;
  payload: Record<string, unknown>;
  status: IntentStatus;
  expiresAt: string;
  decidedAt?: string;
  decidedBy?: string;
  /** Human-readable, built server-side from structured fields only (never from agent text). */
  summary: string;
}

interface Row {
  id: string;
  grant_id: string;
  party_id: string;
  kind: IntentKind;
  payload: Record<string, unknown>;
  status: IntentStatus;
  expires_at: string | Date;
  decided_at: string | Date | null;
  decided_by: string | null;
  applying_until: string | Date | null;
}

/**
 * Agent purchases (T-0406, REQ-CRD-008). A processor-side agentic token has no MCP grant, so its
 * intents carry a stable id derived from the token until the agentic-token grant model lands in the
 * ports; `kind` stays `limit_change` (the one-off exception to a card control) because the intent
 * table's kinds are fixed by migration. The payload's `action` tells the two apart. An account recovery ends them (`purchase-end.ts`).
 */
export { AGENT_PURCHASE_ACTION };
/** How long an approved purchase stays usable by the retrying agent. */
export const AGENT_PURCHASE_APPROVAL_TTL_MS = 60 * 60_000;

export const agentGrantIdFor = (tokenId: string): string => {
  const h = createHash('sha256').update(`agentic-token:${tokenId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/** What the member's app shows (T-1011): structured fields, and the assistant's text set apart as untrusted. */
export type MemberIntentKind = 'send' | 'load' | 'card_purchase' | 'limit_change';
export interface MemberIntentView {
  id: string;
  kind: MemberIntentKind;
  /** As of now, swept or not: a pending intent past its deadline is `approved` when its money started under its key, else `expired`. */
  status: IntentStatus;
  /** Approved sends only: where the money is now. */
  transfer?: IntentTransferView;
  amount?: { minor: string; currency: string };
  recipient?: { partyId: string; phoneMasked?: string };
  assistant: { grantId: string; clientId?: string; host?: string };
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
  /** Card proposals: what approving would change, from the stored proposal and the member's own card. */
  change?: CardChangeView;
  /** Card purchases: how long an approval stays usable. */
  approvalValidMinutes?: number;
  /** Text the assistant, its client registration or a roster supplied: shown as text, never followed (REQ-AGT-007). */
  untrusted: { clientName?: string; note?: string; recipientName?: string; merchantName?: string };
}

export interface CardChangeView {
  action: 'unfreeze' | 'set_daily_limit';
  /** Absent while the card is inactive (REQ-CRD-009). */
  cardLast4?: string;
  dailyLimit?: { minor: string; currency: string };
  /** The card's daily limit now; only while the proposal is pending. */
  currentDailyLimit?: { minor: string; currency: string };
  lockedByFunder: boolean;
}

/** The columns of cards.card a card proposal's view reads. */
interface ProposedCard {
  id: string;
  last4: string;
  status: CardStatus;
  controls: { dailyLimit?: { minor: string; currency: string } };
  locked_by_funder: string[];
}

/** Who a recipient is, as the identity store knows them; only the last four digits of the phone leave it. */
export interface PeopleLookup {
  findUser(partyId: string): Promise<{ phone: string } | undefined>;
}

export interface AgentPurchase {
  partyId: string;
  /** Our card id. */
  cardId: string;
  tokenId: string;
  authId: string;
  amount: Money;
  mcc: string;
  country: string;
  /** Merchant text from the processor: untrusted, shown as text. */
  merchantName: string;
}

export class IntentService {
  private readonly db: Database;
  private readonly transfers: TransferService;
  private readonly stepUp: StepUpService;
  private readonly money: IntentMoney;
  private readonly flags: Pick<FeatureFlags, 'isOn'>;
  private readonly notify: (partyId: string, intent: PendingIntent) => Promise<void>;
  private readonly people: PeopleLookup | undefined;
  constructor(
    db: Database,
    transfers: TransferService,
    stepUp: StepUpService,
    money: IntentMoney,
    flags: Pick<FeatureFlags, 'isOn'>,
    notify: (partyId: string, intent: PendingIntent) => Promise<void> = async () => undefined,
    people?: PeopleLookup,
  ) {
    this.db = db;
    this.transfers = transfers;
    this.stepUp = stepUp;
    this.money = money;
    this.flags = flags;
    this.notify = notify;
    this.people = people;
  }

  async propose(input: { grantId: string; partyId: string; kind: IntentKind; payload: Record<string, unknown> }, now: Date): Promise<PendingIntent> {
    if (input.kind === 'p2p' || input.kind === 'load') {
      const amount = parseMoney(input.payload['amount']);
      if (amount.minor <= 0n) throw new DomainError('VALIDATION_FAILED', 'Amount must be positive');
      // A member id, checked now: a phone or a name here would only fail later, at the member's passkey (T-1013).
      if (input.kind === 'p2p' && !(typeof input.payload['toPartyId'] === 'string' && isUuidShape(input.payload['toPartyId']))) throw new DomainError('VALIDATION_FAILED', 'toPartyId must be a member id');
    }
    const payload = input.kind === 'limit_change' ? await this.cardProposal(input.partyId, input.payload) : input.payload;
    const id = uuidv7(now);
    // The grant's row is shared until the proposal commits: its end comes first and refuses this, or after and declines the row.
    await this.db.transaction(async (tx) => {
      const grant = await tx.query(`select 1 from agent.grant where id = $1 and status = 'active' for share`, [input.grantId]);
      if (!grant.rows[0]) throw new DomainError('AGENT_NOT_ALLOWED', 'The assistant is no longer allowed');
      await tx.query(`insert into agent.pending_intent (id, grant_id, party_id, kind, payload, status, expires_at) values ($1, $2, $3, $4, $5, 'pending', $6)`, [id, input.grantId, input.partyId, input.kind, JSON.stringify(payload), new Date(now.getTime() + INTENT_TTL_MS)]);
    });
    const intent = (await this.get(id))!;
    await this.notify(input.partyId, intent);
    return intent;
  }

  /** POST /intents/{id}/approve: the member (not the agent) approves with a fresh step-up (REQ-AUTH-006). */
  async approve(req: HttpRequest, intentId: string, idempotencyKey: string): Promise<ApprovalResult> {
    const principal = req.principal;
    if (!principal) throw new DomainError('UNAUTHENTICATED', 'Sign in required');
    await requireStepUp(this.stepUp, req);
    const intent = await this.get(intentId);
    if (!intent || intent.partyId !== principal.partyId) throw new DomainError('NOT_FOUND', 'Intent not found');
    // A card proposal is applied only while pending (below), so a replay leaves the card as the member left it since.
    // A replay reuses the first approval's funding choice; one the sweep finished has none stored, so the body's.
    if (intent.status === 'approved') return { intent, ...(await this.execute(intent, (intent.payload['approval'] as LoadChoice | undefined) ?? loadChoice(req.body), req.now)) };
    if (intent.status !== 'pending') throw new DomainError('IDEMPOTENCY_CONFLICT', `Intent is ${intent.status}`);
    // Money already under the key is this approval resuming: finish it, whatever the clock or the grant says now.
    const started = intent.kind === 'limit_change' ? undefined : await this.moneyStartedAt(this.db, intent.id);
    // Past the deadline it was already the member's approval, as of the transfer's creation (the sweep's rule).
    const decidedAt = started && Date.parse(intent.expiresAt) <= req.now.getTime() ? started : req.now;
    if (!started) {
      if (Date.parse(intent.expiresAt) <= req.now.getTime()) {
        await this.close(intentId, req.now);
        throw new DomainError('IDEMPOTENCY_CONFLICT', 'Intent expired');
      }
      if (intent.kind === 'p2p') assertNotRestricted(principal, 'p2p_send', req.now);
      if (!isCardPurchase(intent)) await this.grantAllows(intent, req.now);
    }
    const choice = intent.kind === 'load' ? loadChoice(req.body) : undefined;
    // The effect first: a refusal (limit, balance, eligibility, a funder's lock) throws before the intent is marked approved.
    if (isCardChange(intent) && !(await this.applyCardChange(intent, principal, idempotencyKey, req.now))) return { intent: (await this.get(intentId))! };
    // The intent id is the money key; the HTTP key only dedupes the approval call and, for a card, its processor call.
    const executed = await this.execute(intent, choice, req.now)
      .then(
        async (done) => {
          await this.refuseEndedSend(intent);
          return done;
        },
        async (e: unknown) => {
          // A decline or an expiry that came first: the answer is the intent's state.
          await this.refuseClosed(intentId);
          await this.refuseEndedSend(intent, e);
          throw e;
        },
      )
      .catch(async (refusal: unknown) => {
        await this.declineEnded(intent, req.now);
        throw refusal;
      });
    await this.db.query(`update agent.pending_intent set status = 'approved', decided_at = $2, decided_by = $3, applying_until = null, payload = payload || $4::jsonb where id = $1 and status = 'pending'`, [intentId, decidedAt, principal.partyId, JSON.stringify(choice ? { approval: choice } : {})]);
    await this.refuseClosed(intentId);
    return { intent: (await this.get(intentId))!, ...executed };
  }

  async reject(principal: Principal, intentId: string, now: Date): Promise<PendingIntent> {
    const intent = await this.get(intentId);
    if (!intent || intent.partyId !== principal.partyId) throw new DomainError('NOT_FOUND', 'Intent not found');
    if (intent.status !== 'pending') throw new DomainError('IDEMPOTENCY_CONFLICT', `Intent is ${intent.status}`);
    // Money under its key makes it the member's approval, inside the deadline or past it: there is nothing to decline (`close`).
    // Past its 24 h there is nothing left to decline: it expired, as approve would also find (T-1011).
    if ((await this.close(intentId, now, principal.partyId)) === 'expired') throw new DomainError('IDEMPOTENCY_CONFLICT', 'Intent expired');
    return (await this.get(intentId))!;
  }

  /**
   * Opens (or finds) the pending approval for an agent purchase: one per token, MCC and amount while
   * it is pending, so a retrying agent does not flood the member. Returns the intent and whether it
   * was opened by this call.
   */
  async openAgentPurchase(p: AgentPurchase, now: Date): Promise<{ intent: PendingIntent; opened: boolean }> {
    const existing = await this.db.query<Row>(
      `select * from agent.pending_intent where party_id = $1 and kind = 'limit_change' and status = 'pending' and expires_at > $2
         and payload->>'action' = $3 and payload->>'tokenId' = $4 and payload->>'mcc' = $5 and payload->'amount'->>'minor' = $6 and payload->'amount'->>'currency' = $7
        order by expires_at desc limit 1`,
      [p.partyId, now, AGENT_PURCHASE_ACTION, p.tokenId, p.mcc, p.amount.minor.toString(), p.amount.currency],
    );
    if (existing.rows[0]) return { intent: toIntent(existing.rows[0]), opened: false };
    const id = uuidv7(now);
    const payload = { action: AGENT_PURCHASE_ACTION, cardId: p.cardId, tokenId: p.tokenId, authId: p.authId, amount: { minor: p.amount.minor.toString(), currency: p.amount.currency }, mcc: p.mcc, country: p.country, merchantName: p.merchantName.slice(0, 120) };
    await this.db.query(`insert into agent.pending_intent (id, grant_id, party_id, kind, payload, status, expires_at) values ($1, $2, $3, 'limit_change', $4, 'pending', $5)`, [id, agentGrantIdFor(p.tokenId), p.partyId, JSON.stringify(payload), new Date(now.getTime() + INTENT_TTL_MS)]);
    const intent = (await this.get(id))!;
    await this.notify(p.partyId, intent);
    return { intent, opened: true };
  }

  /**
   * An approval the member gave for this token, card, merchant (name and country) and MCC, for at least this amount, not yet spent
   * (or spent by this very authorisation, so a retried one finds it) and younger than the TTL.
   */
  async approvedAgentPurchase(
    partyId: string,
    ask: { tokenId: string; cardId: string; authId: string; mcc: string; merchantName: string; country: string; amount: Money },
    now: Date,
  ): Promise<PendingIntent | undefined> {
    const r = await this.db.query<Row>(
      `select * from agent.pending_intent where party_id = $1 and kind = 'limit_change' and status = 'approved' and decided_at > $2
         and payload->>'action' = $3 and payload->>'tokenId' = $4 and payload->>'mcc' = $5 and payload->'amount'->>'currency' = $6
         and (payload->'amount'->>'minor')::bigint >= $7
         and payload->>'cardId' = $8 and payload->>'merchantName' = $9 and payload->>'country' = $10
         and (payload->>'consumedAuthId' is null or payload->>'consumedAuthId' = $11)
        order by decided_at asc limit 1`,
      [partyId, new Date(now.getTime() - AGENT_PURCHASE_APPROVAL_TTL_MS), AGENT_PURCHASE_ACTION, ask.tokenId, ask.mcc, ask.amount.currency, ask.amount.minor.toString(), ask.cardId, ask.merchantName.slice(0, 120), ask.country, ask.authId],
    );
    return r.rows[0] ? toIntent(r.rows[0]) : undefined;
  }

  /**
   * Spends an approval for one authorisation, in one conditional update: of two racing authorisations exactly one gets true. The same
   * authorisation asking again gets true (it already holds the approval); a second authorisation needs a new approval. The update reads the
   * status too: one that is no longer approved (an account recovery ends it) is not taken. With `db`, the hold's posting transaction, the
   * row stays locked until that commits (T-2264).
   */
  async consumeAgentPurchase(intentId: string, authId: string, db: SqlClient = this.db): Promise<boolean> {
    const r = await db.query(
      `update agent.pending_intent set payload = payload || jsonb_build_object('consumedAuthId', $2::text)
        where id = $1 and status = 'approved' and (payload->>'consumedAuthId' is null or payload->>'consumedAuthId' = $2)`,
      [intentId, authId],
    );
    return r.rowCount > 0;
  }

  /**
   * Gives the approval back when the hold it was spent for was refused: only the authorisation that spent it can. One that an account
   * recovery found spent stays with that authorisation, and so does one whose authorisation has its hold posted (T-2264).
   */
  async releaseAgentPurchase(intentId: string, authId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      // The row first, then the hold in a statement of its own: a posting that holds the row has committed by the time this reads.
      await tx.query('select 1 from agent.pending_intent where id = $1 for update', [intentId]);
      await tx.query(
        `update agent.pending_intent set payload = payload - 'consumedAuthId' where id = $1 and payload->>'consumedAuthId' = $2 and payload->>'keptAtRecovery' is null
          and not exists (select 1 from ledger.journal where idempotency_key = $3)`,
        [intentId, authId, holdKey(authId)],
      );
    });
  }

  /**
   * The sweep (worker ExpireIntentsJob): up to `limit` pending intents past their deadline expire, except one
   * whose money started under its key, which is marked approved by the member as of the transfer's creation.
   * One whose card change is being applied, or that another decision holds locked, is left for a later run.
   */
  async expire(now: Date, limit = 500): Promise<{ expired: number; approved: number }> {
    return this.db.transaction(async (tx) => {
      // Locked first, transfers read second: the read sees every transfer made before the lock, and none is made while it is held.
      const due = await tx.query<{ id: string }>(
        `select id from agent.pending_intent where status = 'pending' and expires_at <= $1 and (applying_until is null or applying_until <= $1)
          order by expires_at limit $2 for update skip locked`,
        [now, limit],
      );
      const r = await tx.query<{ status: IntentStatus }>(
        `with due as (
           select i.id, i.party_id, (select min(t.created_at) from ops.transfer t where t.idempotency_key = $3 || i.id::text and ${MONEY_STARTED}) as started_at
             from agent.pending_intent i
            where i.id = any($2::uuid[])
         )
         update agent.pending_intent p
            set status = case when due.started_at is null then 'expired' else 'approved' end,
                decided_at = coalesce(due.started_at, $1),
                decided_by = case when due.started_at is null then null else due.party_id end
           from due where p.id = due.id
         returning p.status`,
        [now, due.rows.map((x) => x.id), INTENT_KEY_PREFIX],
      );
      const approved = r.rows.filter((x) => x.status === 'approved').length;
      return { expired: r.rows.length - approved, approved };
    });
  }

  async get(id: string): Promise<PendingIntent | undefined> {
    const r = await this.db.query<Row>('select * from agent.pending_intent where id = $1', [id]);
    return r.rows[0] ? toIntent(r.rows[0]) : undefined;
  }

  /** What the member can still approve: pending and inside its 24 h, whether or not the sweep has run. */
  async listPending(partyId: string, now: Date): Promise<PendingIntent[]> {
    const r = await this.db.query<Row>(`select * from agent.pending_intent where party_id = $1 and status = 'pending' and expires_at > $2 order by expires_at`, [partyId, now]);
    return r.rows.map(toIntent);
  }

  /** GET /intents (T-1011): the member's own intents, newest first, optionally in one state as of now. */
  async listForMember(partyId: string, state: IntentStatus | undefined, now: Date, limit = 50): Promise<MemberIntentView[]> {
    // The state asked for is the state as of now, by the rule `view` and the sweep use.
    const r = await this.db.query<ViewRow>(
      `${VIEW_ROWS}
        where i.party_id = $2
          and ($3::text is null or (case when i.status = 'pending' and i.expires_at <= $4 then (case when t.id is not null and ${MONEY_STARTED} then 'approved' else 'expired' end) else i.status end) = $3)
        order by i.expires_at desc
        limit $5`,
      [INTENT_KEY_PREFIX, partyId, state ?? null, now, limit],
    );
    const cards = await this.proposedCards(partyId, r.rows);
    return Promise.all(r.rows.map((row) => this.view(row, now, cards)));
  }

  /** GET /intents/{id} (T-1011): another member's intent does not exist for this one. */
  async getForMember(partyId: string, intentId: string, now: Date): Promise<MemberIntentView> {
    const r = await this.db.query<ViewRow>(`${VIEW_ROWS} where i.id = $2 and i.party_id = $3`, [INTENT_KEY_PREFIX, intentId, partyId]);
    if (!r.rows[0]) throw new DomainError('NOT_FOUND', 'Intent not found');
    return this.view(r.rows[0], now, await this.proposedCards(partyId, r.rows));
  }

  /** The member's cards these proposals name, by id, in one query. */
  private async proposedCards(partyId: string, rows: Row[]): Promise<Map<string, ProposedCard>> {
    const ids = rows.flatMap((r) => (r.kind === 'limit_change' ? (storedChange(r.payload)?.cardId ?? []) : []));
    if (!ids.length) return new Map();
    const r = await this.db.query<ProposedCard>('select id, last4, status, controls, locked_by_funder from cards.card where party_id = $1 and id = any($2::uuid[])', [partyId, ids]);
    return new Map(r.rows.map((c) => [c.id, c]));
  }

  private async view(r: ViewRow, now: Date, cards: Map<string, ProposedCard>): Promise<MemberIntentView> {
    const p = r.payload;
    const expiresAt = new Date(r.expires_at);
    const kind: MemberIntentKind = r.kind === 'p2p' ? 'send' : r.kind === 'load' ? 'load' : p['action'] === AGENT_PURCHASE_ACTION ? 'card_purchase' : 'limit_change';
    const amount = p['amount'] && typeof p['amount'] === 'object' ? (p['amount'] as { minor?: unknown; currency?: unknown }) : undefined;
    const untrusted: MemberIntentView['untrusted'] = {};
    if (r.client_name) untrusted.clientName = r.client_name;
    if (typeof p['note'] === 'string') untrusted.note = p['note'];
    if (kind === 'card_purchase' && typeof p['merchantName'] === 'string') untrusted.merchantName = p['merchantName'];
    let recipient: MemberIntentView['recipient'];
    if (kind === 'send' && typeof p['toPartyId'] === 'string') {
      const to = p['toPartyId'];
      const [roster, user] = await Promise.all([
        this.db.query<{ member_name: string }>('select member_name from org.member where member_party_id = $1 order by updated_at desc limit 1', [to]),
        this.people?.findUser(to),
      ]);
      recipient = { partyId: to, ...(user ? { phoneMasked: `•••• ${user.phone.slice(-4)}` } : {}) };
      if (roster.rows[0]) untrusted.recipientName = roster.rows[0].member_name;
    }
    // The sweep's rule (`expire`): past the deadline, money under the key makes it the member's approval, as of the transfer's creation.
    const lapsed = r.status === 'pending' && expiresAt.getTime() <= now.getTime();
    const status = !lapsed ? r.status : r.money_started ? 'approved' : 'expired';
    const decidedAt = !lapsed ? r.decided_at : r.money_started ? r.transfer_created_at : null;
    const transfer = kind === 'send' && status === 'approved' && r.transfer_id ? intentTransfer({ id: r.transfer_id, state: r.transfer_state!, ...(r.hold_releases_at ? { holdReleasesAt: new Date(r.hold_releases_at).toISOString() } : {}) }) : undefined;
    const change = kind === 'limit_change' ? changeView(p, status, cards) : undefined;
    return {
      id: r.id,
      kind,
      status,
      ...(amount && typeof amount.minor === 'string' && typeof amount.currency === 'string' ? { amount: { minor: amount.minor, currency: amount.currency } } : {}),
      ...(recipient ? { recipient } : {}),
      ...(change ? { change } : {}),
      ...(kind === 'card_purchase' ? { approvalValidMinutes: AGENT_PURCHASE_APPROVAL_TTL_MS / 60_000 } : {}),
      assistant: { grantId: r.grant_id, ...(r.client_id ? { clientId: r.client_id, ...(clientHost(r.client_id) ? { host: clientHost(r.client_id)! } : {}) } : {}) },
      createdAt: new Date(expiresAt.getTime() - INTENT_TTL_MS).toISOString(),
      expiresAt: expiresAt.toISOString(),
      ...(decidedAt ? { decidedAt: new Date(decidedAt).toISOString() } : {}),
      ...(transfer ? { transfer } : {}),
      untrusted,
    };
  }

  /** The money the intent moves, through the member's own path; a replay finds its transfer by the intent key. */
  private async execute(intent: PendingIntent, choice: LoadChoice | undefined, now: Date): Promise<Omit<ApprovalResult, 'intent'>> {
    if (intent.kind === 'limit_change') return {};
    const key = intentKey(intent.id);
    if (intent.kind === 'load') {
      await requireWalletOn(this.flags);
      // The approver pays; LoadService judges the method and whose purse they may fund.
      const load = await this.money.loads.request(intent.partyId, { memberPartyId: intent.payload['memberPartyId'] ?? intent.partyId, amount: intent.payload['amount'], ...choice }, key, now);
      return { transfer: (await this.transfers.byKey(key))!, load };
    }
    if (!(await this.flags.isOn(P2P_FLAG))) throw new DomainError('FEATURE_OFF', 'Member transfers are not enabled');
    const { fromPartyId, toPartyId, amount, note } = intent.payload;
    if (fromPartyId !== undefined && fromPartyId !== intent.partyId) throw new DomainError('FORBIDDEN', 'You can approve sends from your own purse only');
    await this.money.p2p.send(intent.partyId, { toPartyId, amount, ...(note !== undefined ? { note } : {}) }, key, now);
    return { transfer: (await this.transfers.byKey(key))! };
  }

  /** The payload a card proposal is stored with: the action, the card it is about, and the limit asked for. */
  private async cardProposal(partyId: string, asked: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { action, memberPartyId } = asked;
    if (action !== 'unfreeze' && action !== 'set_daily_limit') throw new DomainError('VALIDATION_FAILED', 'action must be unfreeze or set_daily_limit');
    let dailyLimit: Money | undefined;
    if (action === 'set_daily_limit') {
      dailyLimit = parseMoney(asked['dailyLimit']);
      if (dailyLimit.minor <= 0n) throw new DomainError('VALIDATION_FAILED', 'dailyLimit must be positive');
    }
    if (memberPartyId !== undefined && memberPartyId !== partyId) throw new DomainError('FORBIDDEN', 'You can propose a change to your own card only');
    // Newest first; a limit goes to the card get_card_status answers.
    const card = (await this.money.cards.forParty(partyId)).find((c) => (action === 'unfreeze' ? c.status === 'frozen' : c.status !== 'closed'));
    if (!card) throw new DomainError('NOT_FOUND', 'No card to change');
    return { action, cardId: card.id, ...(dailyLimit ? { dailyLimit: toWire(dailyLimit) } : {}) };
  }

  /**
   * Applies a card change while holding the intent against a decline and an expiry. False when another approval
   * has finished it meanwhile: the change is then not applied again. A refused change gives the intent back, or
   * declines it when the grant has ended.
   */
  private async applyCardChange(intent: PendingIntent, principal: Principal, idempotencyKey: string, now: Date): Promise<boolean> {
    const until = new Date(now.getTime() + CARD_CHANGE_WINDOW_MS);
    const held = await this.db.query(`update agent.pending_intent set applying_until = $2 where id = $1 and status = 'pending' and (applying_until is null or applying_until <= $3)`, [intent.id, until, now]);
    if (held.rowCount === 0) {
      await this.refuseClosed(intent.id);
      if ((await this.get(intent.id))!.status === 'approved') return false;
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'Intent is being approved');
    }
    try {
      await this.changeCard(intent, principal, idempotencyKey, now);
    } catch (e) {
      await this.db.query('update agent.pending_intent set applying_until = null where id = $1 and applying_until = $2', [intent.id, until]);
      await this.declineEnded(intent, now);
      throw e;
    }
    return true;
  }

  /** The change itself, by CardService under the approving member's own party id and recovery hold. */
  private async changeCard(intent: PendingIntent, principal: Principal, idempotencyKey: string, now: Date): Promise<void> {
    const { action, cardId, dailyLimit } = intent.payload;
    const key = `${intentKey(intent.id)}:${idempotencyKey}`;
    if (typeof cardId === 'string' && action === 'unfreeze') await this.money.cards.setStatus(intent.partyId, cardId, 'active', key, now, principal);
    else if (typeof cardId === 'string' && action === 'set_daily_limit') await this.money.cards.updateControls(intent.partyId, cardId, { dailyLimit: dailyLimit as { minor: string; currency: string } }, key, now, principal);
    else throw new DomainError('VALIDATION_FAILED', 'This proposal does not name a card; ask your assistant to propose it again');
  }

  private async grantAllows(intent: PendingIntent, now: Date): Promise<void> {
    const g = await this.db.query<{ status: string; client_status: string }>('select g.status, c.status as client_status from agent.grant g join agent.client c on c.client_id = g.client_id where g.id = $1', [intent.grantId]);
    if (g.rows[0]?.status === 'active' && g.rows[0].client_status === 'active') return;
    // An end that came since this approval read the proposal declined it: the answer is the proposal's state.
    await this.refuseClosed(intent.id);
    await this.declineEnded(intent, now);
    throw new DomainError('AGENT_NOT_ALLOWED', 'The assistant is no longer allowed; the intent cannot be approved');
  }

  /**
   * Declines a pending proposal whose grant has ended, by the rule of a decline (`closeIntents`): one that rule keeps is left to be
   * finished. The grant's status alone says it ended; a card purchase names no grant row, so none is touched.
   */
  private async declineEnded(intent: PendingIntent, now: Date): Promise<void> {
    await this.db.transaction(async (tx) => {
      const held = await tx.query<{ id: string }>('select id from agent.pending_intent where id = $1 for update', [intent.id]);
      // Read behind the row's lock: an end that holds the row to decline has committed by now, so this sees it.
      const ended = await tx.query(`select 1 from agent.grant where id = $1 and status <> 'active'`, [intent.grantId]);
      if (ended.rows[0]) await closeIntents(tx, held.rows.map((i) => i.id), now);
    });
  }

  /**
   * Declines a pending intent, or expires it once its time is past, in one step under its row lock. Refused, with
   * nothing changed, when it is already decided or an approval holds it: money under its key, or a card change.
   */
  private async close(id: string, now: Date, by?: string): Promise<'rejected' | 'expired'> {
    return this.db.transaction(async (tx) => {
      const row = (await tx.query<Row>('select * from agent.pending_intent where id = $1 for update', [id])).rows[0]!;
      if (row.status !== 'pending') throw new DomainError('IDEMPOTENCY_CONFLICT', `Intent is ${row.status}`);
      const [status] = await closeIntents(tx, [id], now, by ?? null);
      if (status) return status;
      const applying = row.applying_until !== null && new Date(row.applying_until).getTime() > now.getTime();
      throw new DomainError('IDEMPOTENCY_CONFLICT', applying ? 'Intent is being approved' : 'Intent is approved');
    });
  }

  /** When money started under the intent's key, if it has: the transfer's creation. */
  private async moneyStartedAt(client: SqlClient, id: string): Promise<Date | undefined> {
    const r = await client.query<{ created_at: string | Date }>(`select t.created_at from ops.transfer t where t.idempotency_key = $1 and ${MONEY_STARTED}`, [intentKey(id)]);
    return r.rows[0] ? new Date(r.rows[0].created_at) : undefined;
  }

  /**
   * A send whose transfer under the intent's key failed with nothing posted refuses the approval with the code the
   * transfer holds. A refusal of that same code keeps its own extras (what is left, what is available).
   */
  private async refuseEndedSend(intent: PendingIntent, thrown?: unknown): Promise<void> {
    if (intent.kind !== 'p2p') return;
    const r = await this.db.query<{ failure_code: string | null }>(`select t.failure_code from ops.transfer t where t.idempotency_key = $1 and not ${MONEY_STARTED}`, [intentKey(intent.id)]);
    if (!r.rows[0]) return;
    const stored = r.rows[0].failure_code ?? '';
    const code: ErrorCode = Object.hasOwn(ERROR_CODES, stored) ? (stored as ErrorCode) : 'IDEMPOTENCY_CONFLICT';
    const own = thrown instanceof DomainError && thrown.code === code ? thrown : undefined;
    throw new DomainError(code, own?.message ?? 'This send did not go through', { ...own?.extra, reason: 'send_ended' });
  }

  private async refuseClosed(id: string): Promise<void> {
    const { status } = (await this.get(id))!;
    if (status === 'rejected' || status === 'expired') throw new DomainError('IDEMPOTENCY_CONFLICT', `Intent is ${status}`);
  }
}

const isCardPurchase = (i: PendingIntent): boolean => i.kind === 'limit_change' && i.payload['action'] === AGENT_PURCHASE_ACTION;
const isCardChange = (i: PendingIntent): boolean => i.kind === 'limit_change' && !isCardPurchase(i);

/** The change a stored card proposal asks for, or undefined when the payload does not spell out a whole one. */
function storedChange(p: Record<string, unknown>): { action: CardChangeView['action']; cardId: string; dailyLimit?: Money } | undefined {
  const { action, cardId } = p;
  if (typeof cardId !== 'string' || !isUuidShape(cardId)) return undefined;
  if (action === 'unfreeze') return { action, cardId };
  if (action !== 'set_daily_limit') return undefined;
  try {
    const dailyLimit = parseMoney(p['dailyLimit']);
    return dailyLimit.minor > 0n ? { action, cardId, dailyLimit } : undefined;
  } catch {
    return undefined;
  }
}

function changeView(p: Record<string, unknown>, status: IntentStatus, cards: Map<string, ProposedCard>): CardChangeView | undefined {
  const asked = storedChange(p);
  const card = asked && cards.get(asked.cardId);
  // A closed card takes no change, so a proposal still waiting on it has nothing an approval would do.
  if (!asked || !card || (status === 'pending' && card.status === 'closed')) return undefined;
  const { action, dailyLimit } = asked;
  const current = status === 'pending' && dailyLimit ? card.controls.dailyLimit : undefined;
  const { last4 } = shownLast4(card.status, card.last4);
  return {
    action,
    ...(last4 ? { cardLast4: last4 } : {}),
    ...(dailyLimit ? { dailyLimit: toWire(dailyLimit) } : {}),
    ...(current ? { currentDailyLimit: { minor: current.minor, currency: current.currency } } : {}),
    lockedByFunder: action === 'set_daily_limit' && card.locked_by_funder.includes('dailyLimit'),
  };
}

/** The funding choice from the approval body; LoadService validates it. */
function loadChoice(body: unknown): LoadChoice {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  return Object.fromEntries(LOAD_CHOICE_FIELDS.filter((f) => b[f] !== undefined).map((f) => [f, b[f]]));
}

function parseMoney(v: unknown): Money {
  if (!v || typeof v !== 'object') throw new DomainError('VALIDATION_FAILED', 'amount required');
  try {
    return fromWire(v as { minor: string; currency: string });
  } catch {
    throw new DomainError('VALIDATION_FAILED', 'amount must be { minor, currency }');
  }
}

type ViewRow = Row & { client_id: string | null; client_name: string | null; transfer_id: string | null; transfer_state: TransferState | null; hold_releases_at: string | Date | null; transfer_created_at: string | Date | null; money_started: boolean };

/** A proposal with its assistant and the transfer under its key, if any. $1 is the key prefix. */
const VIEW_ROWS = `select i.*, g.client_id, c.name as client_name, t.id as transfer_id, t.state as transfer_state, t.hold_releases_at, t.created_at as transfer_created_at,
        (t.id is not null and ${MONEY_STARTED}) as money_started
   from agent.pending_intent i
   left join agent.grant g on g.id = i.grant_id
   left join agent.client c on c.client_id = g.client_id
   left join ops.transfer t on t.idempotency_key = $1 || i.id::text`;

function toIntent(r: Row): PendingIntent {
  const p = r.payload;
  const amount = p['amount'] && typeof p['amount'] === 'object' ? (p['amount'] as { minor: string; currency: string }) : undefined;
  const dailyLimit = p['dailyLimit'] as { minor?: string; currency?: string } | undefined;
  const summary =
    r.kind === 'p2p'
      ? `Send ${amount?.currency ?? ''} ${amount?.minor ?? '?'} minor units to member ${String(p['toPartyId'] ?? '').slice(0, 8)}…`
      : r.kind === 'load'
        ? `Load ${amount?.currency ?? ''} ${amount?.minor ?? '?'} minor units`
        : p['action'] === AGENT_PURCHASE_ACTION
          ? `Allow your assistant's card purchase of ${amount?.currency ?? ''} ${amount?.minor ?? '?'} minor units (MCC ${String(p['mcc'] ?? '')})`
          : p['action'] === 'unfreeze'
            ? 'Unfreeze the card'
            : p['action'] === 'set_daily_limit'
              ? `Set the card's daily limit to ${dailyLimit?.currency ?? ''} ${dailyLimit?.minor ?? '?'} minor units`
              : 'Change a card limit or control';
  return {
    id: r.id,
    grantId: r.grant_id,
    partyId: r.party_id,
    kind: r.kind,
    payload: r.payload,
    status: r.status,
    expiresAt: new Date(r.expires_at).toISOString(),
    ...(r.decided_at ? { decidedAt: new Date(r.decided_at).toISOString() } : {}),
    ...(r.decided_by ? { decidedBy: r.decided_by } : {}),
    summary,
  };
}
