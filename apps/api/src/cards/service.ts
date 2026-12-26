// Cards (T-0402, REQ-CRD-001/002; T-0404, REQ-CRD-004/005) over CardIssuingPort. A virtual card is issued by one workflow per
// party, `card-issue:{partyId}`, within 60 s of the T2 approval that unlocks it; the worker hosts the
// workflow (apps/worker/src/cards/issue-workflow.ts) and this service is its activities, each
// idempotent by the key it receives. Reads return status, controls and wallet tokens; the PAN, CVV and
// expiry are never here. Card details reach the app only as the processor's short-lived token.
// A member whose virtual card is closed replaces it (T-1777): one card per closed card, `card-replace:{closedCardId}`, with that
// card's cardholder, controls and funder locks. The workflow id is the record of what replaced what; card limits count through it (jit.ts).
import { createHash, randomUUID } from 'node:crypto';
import { DomainError, fromWire, isUuidShape, toWire, uuidv7, type Money } from '@zuz/domain';
import { CardIssuingError, type Card, type CardControls, type CardIssuingErrorCode, type CardIssuingPort, type CardShipTo, type CardStatus, type CardType } from '@zuz/ports';
import { assertNotRestricted } from '../auth/recovery.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import type { Principal } from '../http.ts';
import type { KycService } from '../kyc/service.ts';
import { provisionPendingAccounts } from '../ledger/accounts.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import type { InboundEvent } from '../webhooks/store.ts';
import { applyPatch, isRaise, type Actor, type ControlsPatch } from './controls.ts';
import { iso } from '../dates.ts';

export const ISSUE_FLAG = 'card.virtual';
/** last_event_id markers on cards.card_token for the freeze cascade (REQ-CRD-004). */
export const FREEZE_MARKER = 'card.frozen';
export const UNFREEZE_MARKER = 'card.unfrozen';
export const ISSUE_SLA_MS = 60_000;
export const issueWorkflowId = (partyId: string): string => `card-issue:${partyId}`;
const REPLACE_PREFIX = 'card-replace:';
/** One replacement per closed card; also the issuer's idempotency key. */
export const replaceWorkflowId = (closedCardId: string): string => `${REPLACE_PREFIX}${closedCardId}`;
/** The card that the card of this workflow replaced, if it replaced one. */
export const replacedCardId = (workflowId: string): string | undefined => (workflowId.startsWith(REPLACE_PREFIX) ? workflowId.slice(REPLACE_PREFIX.length) : undefined);
/** The workflow marker a replacement request leaves on the closed card: its kind holds a hash of the request's key. */
const replaceKeyMarker = (idempotencyKey: string): string => `card_replace_key:${createHash('sha256').update(idempotencyKey).digest('hex')}`;
/** The markers a change leaves on its card, under a hash of its key: the card's stamp at the first ask (seq 0), and that it was written. */
const changeKeyMarker = (change: 'status' | 'controls', idempotencyKey: string): string => `card_${change}_key:${createHash('sha256').update(idempotencyKey).digest('hex')}`;
const CHANGE_WRITTEN = 1;
/** One marker on a card for each write of its status, `seq` counting from 0. */
const STATUS_WRITTEN = 'card_status_written';
/** Thrown inside a change when its key has written the card meanwhile: it undoes the row write, and the request answers the card as it is. */
const ALREADY_WRITTEN = new Error('This key has written the card');
/** How many times a change asks the processor and tries to write the row. */
const CHANGE_ROUNDS = 3;
/** The processor's key for one send, which no client can choose: every send is applied, and its answer is what the processor then holds. */
const sendKey = (): string => `card-change:${randomUUID()}`;
const contended = (): DomainError => new DomainError('PROVIDER_UNAVAILABLE', 'The card is being changed by another request; try again');

/** CardControls on the wire (contracts/openapi.yaml CardControls): money as strings, agent mode as an object. */
export interface WireControls {
  dailyLimit?: { minor: string; currency: string };
  monthlyLimit?: { minor: string; currency: string };
  blockedMccs: string[];
  allowedCountries?: string[];
  atm: boolean;
  online: boolean;
  agentPurchases: { mode: 'off' | 'with_approval' | 'under_amount'; underAmount?: { minor: string; currency: string } };
}

export interface CardView {
  id: string;
  type: CardType;
  status: CardStatus;
  /** Absent while the card is inactive: see `shownLast4`. */
  last4?: string;
  controls: WireControls;
  lockedByFunder: string[];
  tokens: { wallet: 'apple' | 'google'; status: 'active' | 'suspended' | 'deleted'; deviceId: string }[];
}

/** All a funder reads of a member's card (T-1973): no card type, limits, agent setting, wallet token or shipping. */
export interface FunderCardView {
  id: string;
  status: CardStatus;
  last4?: string;
  controls: Pick<WireControls, 'online' | 'atm' | 'allowedCountries' | 'blockedMccs'>;
  lockedByFunder: string[];
}

/** What the issue workflow carries between its activities and reports back. */
export interface IssuedCard {
  id: string;
  processorCardId: string;
  status: CardStatus;
  last4: string;
  issuedAt: string;
}

export const DEFAULT_VIRTUAL_CONTROLS: CardControls = { blockedMccs: [], atm: false, online: true, agentPurchases: 'off' };

export function controlsToWire(c: CardControls): WireControls {
  return {
    ...(c.dailyLimit ? { dailyLimit: toWire(c.dailyLimit) } : {}),
    ...(c.monthlyLimit ? { monthlyLimit: toWire(c.monthlyLimit) } : {}),
    blockedMccs: [...c.blockedMccs],
    ...(c.allowedCountries ? { allowedCountries: [...c.allowedCountries] } : {}),
    atm: c.atm,
    online: c.online,
    agentPurchases: c.agentPurchases === 'off' || c.agentPurchases === 'with_approval' ? { mode: c.agentPurchases } : { mode: 'under_amount', underAmount: toWire({ minor: c.agentPurchases.underMinor, currency: 'USD' }) },
  };
}

export function controlsFromWire(w: WireControls): CardControls {
  const agent = w.agentPurchases;
  const agentPurchases: CardControls['agentPurchases'] = agent.mode === 'under_amount' ? { underMinor: fromWire(agent.underAmount ?? { minor: '0', currency: 'USD' }).minor } : agent.mode;
  return {
    ...(w.dailyLimit ? { dailyLimit: fromWire(w.dailyLimit) } : {}),
    ...(w.monthlyLimit ? { monthlyLimit: fromWire(w.monthlyLimit) } : {}),
    blockedMccs: [...w.blockedMccs],
    ...(w.allowedCountries ? { allowedCountries: [...w.allowedCountries] } : {}),
    atm: w.atm,
    online: w.online,
    agentPurchases,
  };
}

interface Row {
  id: string;
  party_id: string;
  processor_card_id: string;
  cardholder_id: string;
  type: CardType;
  status: CardStatus;
  last4: string;
  controls: WireControls;
  locked_by_funder: string[];
  workflow_id: string;
  issued_at: string | Date;
}

/** A row as read: `version` moves with every write of the row, `changed_at` with every change of the card. */
type ReadRow = Row & { version: string; changed_at: string };
const READ_ROW = `select *, xmin::text as version, updated_at::text as changed_at from cards.card where id = $1`;
/** One round of a change over the row as read: what to ask the processor, and the write of its answer. Building it refuses the change. */
type Step = (row: ReadRow) => { send: () => Promise<Card>; write: (tx: Pick<Database, 'query'>, answer: Card) => Promise<Row | undefined> };

/**
 * Who asks for a change: an unfreeze, a raise or a replacement of a closed card is judged by their recovery hold. Every change names one.
 * A freeze names one too and is never held, nor is a lower or first limit.
 */
export type Caller = Pick<Principal, 'restrictedUntil'>;

/** The membership states under which a funder reads and changes a member's card. */
const FUNDING = `('active', 'past_due', 'paused')`;

/** The last four digits as an answer to a member, a funder or an assistant carries them: none until the card is activated (REQ-CRD-009). */
export const shownLast4 = (status: CardStatus, last4: string | undefined): { last4?: string } => (status === 'inactive' || last4 === undefined ? {} : { last4 });

/** What a funder is told of a card (T-1973, T-1976). Built field by field, so a new card field is never passed on by itself. */
export function funderCardView(c: Pick<CardView, 'id' | 'status' | 'last4' | 'controls' | 'lockedByFunder'>): FunderCardView {
  const { online, atm, allowedCountries, blockedMccs } = c.controls;
  return { id: c.id, status: c.status, ...shownLast4(c.status, c.last4), controls: { online, atm, blockedMccs, ...(allowedCountries ? { allowedCountries } : {}) }, lockedByFunder: c.lockedByFunder };
}

/** The answer to a change the issuer refuses, in our own words: its message is not passed on, and only its error code is logged (T-2116). */
export function issuerRefusal(code: CardIssuingErrorCode): DomainError {
  console.warn(JSON.stringify({ level: 'warn', event: 'card_issuer_refused', code }));
  return new DomainError('VALIDATION_FAILED', 'The card processor refused this request');
}

export class CardService {
  private readonly db: Database;
  private readonly port: CardIssuingPort;
  private readonly kyc: KycService;
  private readonly flags: FeatureFlags;
  private readonly processor: string;
  constructor(
    db: Database,
    port: CardIssuingPort,
    kyc: KycService,
    flags: FeatureFlags,
    processor = 'simulator',
  ) {
    this.db = db;
    this.port = port;
    this.kyc = kyc;
    this.flags = flags;
    this.processor = processor;
  }

  // ---- activities (each idempotent by its key) ---------------------------------------------------

  /** Flag on and T2 approved, or no card. Returns the existing card when the workflow already ran. */
  async eligibility(partyId: string): Promise<{ kycSessionId: string; existing?: IssuedCard }> {
    if (!(await this.flags.isOn(ISSUE_FLAG, { partyId }))) throw new DomainError('FEATURE_OFF', 'Virtual cards are not enabled');
    const status = await this.kyc.status(partyId);
    if (status.approvedTier !== 'T2') throw new DomainError('FORBIDDEN', 'A virtual card needs T2 identity verification');
    const approvedSession = await this.db.query<{ session_id: string }>(`select session_id from identity.kyc_session where party_id = $1 and tier = 'T2' and status = 'approved' order by decided_at desc limit 1`, [partyId]);
    const existing = await this.db.query<Row>(`select * from cards.card where workflow_id = $1`, [issueWorkflowId(partyId)]);
    return { kycSessionId: approvedSession.rows[0]!.session_id, ...(existing.rows[0] ? { existing: issued(existing.rows[0]) } : {}) };
  }

  async createCardholder(partyId: string, kycSessionId: string, key: string): Promise<{ cardholderId: string }> {
    return this.provider(() => this.port.createCardholder({ partyId, kycSessionId }, key));
  }

  async issueCard(cardholderId: string, key: string, type: CardType = 'virtual', controls: CardControls = DEFAULT_VIRTUAL_CONTROLS, shipTo?: CardShipTo): Promise<Card> {
    return this.provider(() => this.port.issueCard({ cardholderId, type, controls, ...(shipTo ? { shipTo } : {}) }, key));
  }

  /** Writes our record once per workflow; a rerun returns the row the first run wrote. */
  async recordCard(partyId: string, card: Card, workflowId: string, now: Date): Promise<IssuedCard> {
    return issued(await this.record(partyId, card, workflowId, now, { controls: controlsToWire(card.controls), locked_by_funder: [] }));
  }

  private async record(partyId: string, card: Card, workflowId: string, now: Date, set: Pick<Row, 'controls' | 'locked_by_funder'>): Promise<Row> {
    // The authorisation path only reads accounts (T-0413): the member's holds accounts exist before the card does.
    await provisionPendingAccounts(this.db, partyId);
    // No constraint is named: of two runs at once, one can meet the other's row on the issuer's card id before it does on the workflow (T-2021).
    await this.db.query(
      `insert into cards.card (id, party_id, processor, processor_card_id, cardholder_id, type, status, last4, currency, controls, locked_by_funder, workflow_id, issued_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $13, $11, $12, $12)
       on conflict do nothing`,
      [uuidv7(now), partyId, this.processor, card.cardId, card.cardholderId, card.type, card.status, card.last4, card.currency, JSON.stringify(set.controls), workflowId, now, set.locked_by_funder],
    );
    // The row of this workflow: ours, or the one the other run wrote.
    const r = await this.db.query<Row>(`select * from cards.card where workflow_id = $1`, [workflowId]);
    if (!r.rows[0]) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The card could not be recorded; check your cards');
    return r.rows[0];
  }

  // ---- the workflow body, for the API-side trigger (the worker runs the same steps) -----------------

  async issueVirtual(partyId: string, now: Date): Promise<IssuedCard> {
    const wf = issueWorkflowId(partyId);
    const e = await this.eligibility(partyId);
    if (e.existing) return e.existing;
    const { cardholderId } = await this.createCardholder(partyId, e.kycSessionId, `${wf}:cardholder`);
    const card = await this.issueCard(cardholderId, `${wf}:card`);
    return this.recordCard(partyId, card, wf, now);
  }

  /**
   * A new virtual card for a member whose last one is closed (T-1777): flag on, T2 approved, a closed virtual card and no virtual card
   * that is not closed. The same key answers the card it asked for. The issuer's key and our row are named by the closed card, so two
   * requests at once, or one after a lost answer, make one card. No transaction or lock is held during the issuer call.
   * A new replacement is refused in the caller's recovery hold; the repeat of one that made its card is not.
   */
  async replaceVirtual(partyId: string, idempotencyKey: string, now: Date, caller: Caller): Promise<CardView> {
    if (!(await this.flags.isOn(ISSUE_FLAG, { partyId }))) throw new DomainError('FEATURE_OFF', 'Virtual cards are not enabled');
    await this.kyc.requireApproved(partyId, 'T2');
    const had = (await this.db.query<Row>(`select * from cards.card where party_id = $1 and type = 'virtual' order by updated_at desc`, [partyId])).rows;
    const replacementOf = (cardId: string): Row | undefined => had.find((c) => c.workflow_id === replaceWorkflowId(cardId));
    // Read after the cards: a replacement seen above has its request's marker.
    const kind = replaceKeyMarker(idempotencyKey);
    const asked = await this.db.query<{ subject_id: string }>(`select subject_id from ops.workflow_marker where kind = $1 and subject_id = any($2::uuid[])`, [kind, had.map((c) => c.id)]);
    const same = asked.rows[0] && replacementOf(asked.rows[0].subject_id);
    if (same) return this.view(same);
    if (had.some((c) => c.status !== 'closed')) throw new DomainError('IDEMPOTENCY_CONFLICT', 'You already have a virtual card; only a closed one is replaced');
    const closed = had.find((c) => !replacementOf(c.id));
    if (!closed) throw new DomainError('IDEMPOTENCY_CONFLICT', 'There is no closed virtual card to replace');
    assertNotRestricted(caller, 'card_replace', now);
    const wf = replaceWorkflowId(closed.id);
    await putMarker(this.db, { kind, subjectId: closed.id, value: 'requested' });
    const card = await this.issueCard(closed.cardholder_id, wf, 'virtual', controlsFromWire(closed.controls));
    return this.view(await this.record(partyId, card, wf, now, closed));
  }

  /** The KYC webhook's second step: a T2 approval issues the card while the flag is on. Flag off is not an error. */
  async onKycDecision(event: InboundEvent, now: Date): Promise<IssuedCard | undefined> {
    const d = event.payload as { sessionId?: string; status?: string; tier?: string };
    if (d?.status !== 'approved' || d.tier !== 'T2' || typeof d.sessionId !== 'string') return undefined;
    if (!(await this.flags.isOn(ISSUE_FLAG))) return undefined;
    const party = await this.db.query<{ party_id: string }>(`select party_id from identity.kyc_session where session_id = $1`, [d.sessionId]);
    if (!party.rows[0]) return undefined;
    return this.issueVirtual(party.rows[0].party_id, now);
  }

  // ---- reads ---------------------------------------------------------------------------------

  async getCard(partyId: string, cardId: string): Promise<CardView | undefined> {
    const r = await this.db.query<Row>(`select * from cards.card where id = $1 and party_id = $2`, [cardId, partyId]);
    return r.rows[0] ? this.view(r.rows[0]) : undefined;
  }

  /**
   * The funder's read of a paid-for member's card (T-1973, REQ-CRD-005): only while the caller funds the owner's membership,
   * under the statuses that list the card to the funder (household member).
   */
  async getFunderCard(funderPartyId: string, cardId: string): Promise<FunderCardView | undefined> {
    if (!isUuidShape(cardId)) return undefined;
    const r = await this.db.query<Row>(
      // A member who funds themselves is the owner, not their own funder.
      `select c.* from cards.card c where c.id = $1 and c.party_id <> $2
         and exists (select 1 from billing.membership m where m.member_party_id = c.party_id and m.funder_party_id = $2 and m.status in ${FUNDING})`,
      [cardId, funderPartyId],
    );
    const c = r.rows[0];
    return c ? funderCardView({ ...c, lockedByFunder: c.locked_by_funder }) : undefined;
  }

  async forParty(partyId: string): Promise<CardView[]> {
    const r = await this.db.query<Row>(`select * from cards.card where party_id = $1 order by issued_at desc`, [partyId]);
    return Promise.all(r.rows.map((x) => this.view(x)));
  }

  /** The processor's short-lived token for its PCI component. Returned to the owner, never stored or logged. */
  async detailsToken(partyId: string, cardId: string): Promise<{ token: string; expiresAt: string }> {
    const r = await this.db.query<Row>(`select * from cards.card where id = $1 and party_id = $2`, [cardId, partyId]);
    if (!r.rows[0]) throw new DomainError('NOT_FOUND', 'Card not found');
    if (r.rows[0].status === 'closed') throw new DomainError('VALIDATION_FAILED', 'Card is closed');
    // Only an activated card: the digits activation asks for are read off the card in hand (T-2139).
    if (r.rows[0].status === 'inactive') throw new DomainError('VALIDATION_FAILED', 'Card is not activated');
    return this.provider(() => this.port.showDetailsToken(r.rows[0]!.processor_card_id));
  }

  // ---- controls and status (T-0404) ----------------------------------------------------------

  /** The member who owns the card, or the funder of that member's membership, under the statuses the funder read admits (REQ-CRD-005). */
  async actorFor(partyId: string, cardId: string): Promise<{ card: ReadRow; by: Actor } | undefined> {
    const r = await this.db.query<ReadRow>(READ_ROW, [cardId]);
    const card = r.rows[0];
    if (!card) return undefined;
    if (card.party_id === partyId) return { card, by: 'member' };
    const funder = await this.db.query(`select 1 from billing.membership where member_party_id = $1 and funder_party_id = $2 and status in ${FUNDING} limit 1`, [card.party_id, partyId]);
    return funder.rows.length ? { card, by: 'funder' } : undefined;
  }

  /**
   * Applies a patch for the member or the funder, tells the processor, and records it (T-2157). The patch is judged and applied
   * over the row it is written to, so the keys it does not name are those of the card at the write. A raise against the card as
   * it stands is refused in the caller's recovery hold, the whole patch with it.
   */
  async updateControls(partyId: string, cardId: string, patch: ControlsPatch, idempotencyKey: string, now: Date, caller: Caller): Promise<CardView> {
    const who = await this.actorFor(partyId, cardId);
    if (!who) throw new DomainError('NOT_FOUND', 'Card not found');
    const kind = changeKeyMarker('controls', idempotencyKey);
    if ((await getMarker(this.db, kind, cardId, CHANGE_WRITTEN)) !== undefined) return this.view(await this.read(cardId));
    return this.change(who.card, kind, async (row) => row.changed_at, (row) => {
      if (row.status === 'closed') throw new DomainError('VALIDATION_FAILED', 'Card is closed');
      const current = controlsFromWire(row.controls);
      const applied = applyPatch(current, row.locked_by_funder, patch, who.by);
      if (isRaise(current, applied.controls)) assertNotRestricted(caller, 'card_limit_raise', now);
      return {
        send: () => this.provider(() => this.port.updateControls(row.processor_card_id, applied.controls, sendKey())),
        write: async (tx, answer) =>
          (await tx.query<Row>(`update cards.card set controls = $2, locked_by_funder = $3, updated_at = $4 where id = $1 and xmin::text = $5 returning *`, [cardId, JSON.stringify(controlsToWire(answer.controls)), applied.lockedByFunder, now, row.version])).rows[0],
      };
    });
  }

  /**
   * Freeze or unfreeze (REQ-CRD-004). A freeze reaches the processor, our record, and every active
   * wallet token, which is suspended under the marker `card.frozen`; an unfreeze revives only the
   * tokens that marker suspended, never one the processor or the wallet suspended on its own.
   * A freeze and an unfreeze ask the processor also on a row that already reads so. An unfreeze is not asked again over a row
   * that was written meanwhile: that write may be a freeze (T-2157).
   * In the caller's recovery hold an unfreeze of a frozen row is refused; of an active row it answers the card as it stands.
   */
  async setStatus(partyId: string, cardId: string, status: 'frozen' | 'active', idempotencyKey: string, now: Date, caller: Caller): Promise<CardView> {
    const who = await this.actorFor(partyId, cardId);
    if (!who) throw new DomainError('NOT_FOUND', 'Card not found');
    const kind = changeKeyMarker('status', idempotencyKey);
    if ((await getMarker(this.db, kind, cardId, CHANGE_WRITTEN)) !== undefined) return this.view(await this.read(cardId));
    const refuseEnded = (row: Row): void => {
      if (row.status === 'closed' || row.status === 'inactive') throw new DomainError('VALIDATION_FAILED', `A ${row.status} card cannot be ${status === 'frozen' ? 'frozen' : 'unfrozen'}`);
    };
    refuseEnded(who.card);
    if (status === 'active') {
      try {
        assertNotRestricted(caller, 'card_unfreeze', now);
      } catch (e) {
        if (who.card.status !== 'active') throw e;
        return this.view(who.card);
      }
    }
    // What overtakes an unfinished repeat: for a freeze, which only restricts, a later write of the status; for an unfreeze, any change.
    const stamp = async (row: ReadRow) => (status === 'frozen' ? String(await this.statusWrites(cardId)) : row.changed_at);
    return this.change(who.card, kind, stamp, (row) => {
      refuseEnded(row);
      if (status === 'active' && row.version !== who.card.version) throw contended();
      return {
        send: () => this.provider(() => this.port.setStatus(row.processor_card_id, status, sendKey())),
        write: async (tx, answer) => {
          const r = await tx.query<Row>(`update cards.card set status = $2, updated_at = $3 where id = $1 and xmin::text = $4 returning *`, [cardId, answer.status, now, row.version]);
          if (!r.rows[0]) return undefined;
          await putMarker(tx, { kind: STATUS_WRITTEN, subjectId: cardId, seq: await this.statusWrites(cardId, tx), value: answer.status });
          if (status === 'frozen') await tx.query(`update cards.card_token set status = 'suspended', last_event_id = $2, updated_at = $3 where card_id = $1 and status = 'active'`, [cardId, FREEZE_MARKER, now]);
          else await tx.query(`update cards.card_token set status = 'active', last_event_id = $2, updated_at = $3 where card_id = $1 and status = 'suspended' and last_event_id = $4`, [cardId, UNFREEZE_MARKER, now, FREEZE_MARKER]);
          return r.rows[0];
        },
      };
    });
  }

  /**
   * Asks the processor and writes the row only as it was read, in one statement; else once more over the row as it is, and after
   * three rounds PROVIDER_UNAVAILABLE with nothing written. A key writes the card once. A repeat of a key that did not finish is
   * made only while the card's `stamp` is as it was when the processor was first asked under it. A request that asked and did not
   * write puts the card's own setting back on the processor.
   */
  private async change(card: ReadRow, kind: string, stamp: (row: ReadRow) => Promise<string>, step: Step): Promise<CardView> {
    const before = await getMarker(this.db, kind, card.id);
    let asked = before !== undefined;
    try {
      for (let round = 1; round <= CHANGE_ROUNDS; round++) {
        // A repeat of the key may have written the card since this request began.
        if (round > 1 && (await getMarker(this.db, kind, card.id, CHANGE_WRITTEN)) !== undefined) throw ALREADY_WRITTEN;
        const row = round === 1 ? card : await this.read(card.id);
        const at = await stamp(row);
        if (before !== undefined && before !== at) throw new DomainError('VALIDATION_FAILED', 'An earlier try of this request did not finish, and the card has changed since; send it again');
        const { send, write } = step(row);
        if (!asked) await putMarker(this.db, { kind, subjectId: card.id, value: at });
        asked = true;
        const answer = await send();
        const view = await this.db.transaction(async (tx) => {
          const written = await write(tx, answer);
          if (!written) return undefined;
          if (!(await putMarker(tx, { kind, subjectId: card.id, seq: CHANGE_WRITTEN, value: 'written' }))) throw ALREADY_WRITTEN;
          return this.view(written, tx);
        });
        if (view) return view;
      }
      throw contended();
    } catch (e) {
      // The request's own answer stands, whether or not the processor can be reached now.
      if (asked) await this.restore(card.id).catch(() => undefined);
      if (e !== ALREADY_WRITTEN) throw e;
      return this.view(await this.read(card.id));
    }
  }

  private async statusWrites(cardId: string, db: Pick<Database, 'query'> = this.db): Promise<number> {
    return (await db.query<{ n: number }>(`select count(*)::int as n from ops.workflow_marker where kind = $1 and subject_id = $2`, [STATUS_WRITTEN, cardId])).rows[0]!.n;
  }

  /**
   * Puts the row's controls, and a freeze but never an unfreeze, on the processor. After each send it writes the row as read, as a
   * change does, also when the send was not answered and may have been taken: a request that read the row before asks again.
   */
  private async restore(cardId: string): Promise<void> {
    for (let round = 1; round <= CHANGE_ROUNDS; round++) {
      const row = await this.read(cardId);
      if (row.status === 'closed') return;
      const sends = [
        ...(row.status === 'frozen' ? [() => this.port.setStatus(row.processor_card_id, 'frozen', sendKey())] : []),
        () => this.port.updateControls(row.processor_card_id, controlsFromWire(row.controls), sendKey()),
      ];
      // Past `provider`: a failure here is nobody's answer and is not logged as a refusal.
      for (const send of sends) await send().catch(() => undefined);
      const kept = await this.db.query(`update cards.card set updated_at = updated_at where id = $1 and xmin::text = $2 returning id`, [cardId, row.version]);
      if (kept.rows.length) return;
    }
  }

  private async read(cardId: string): Promise<ReadRow> {
    // A card row is never deleted.
    return (await this.db.query<ReadRow>(READ_ROW, [cardId])).rows[0]!;
  }

  private async view(r: Row, db: Pick<Database, 'query'> = this.db): Promise<CardView> {
    const tokens = await db.query<{ wallet: 'apple' | 'google'; status: 'active' | 'suspended' | 'deleted'; device_id: string }>(`select wallet, status, device_id from cards.card_token where card_id = $1 order by token_id`, [r.id]);
    return { id: r.id, type: r.type, status: r.status, ...shownLast4(r.status, r.last4), controls: r.controls, lockedByFunder: r.locked_by_funder, tokens: tokens.rows.map((t) => ({ wallet: t.wallet, status: t.status, deviceId: t.device_id })) };
  }

  private async provider<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof CardIssuingError) {
        if (e.code === 'PROVIDER_UNAVAILABLE') throw new DomainError('PROVIDER_UNAVAILABLE', 'The card processor is unavailable right now');
        // Our own words: an issuer's message about a repeated key is not passed on.
        if (e.code === 'IDEMPOTENCY_CONFLICT') throw new DomainError('IDEMPOTENCY_CONFLICT', 'An earlier card request is still being settled');
        if (e.code === 'VALIDATION_FAILED' || e.code === 'INVALID_STATE') throw issuerRefusal(e.code);
        if (e.code === 'UNKNOWN_CARD' || e.code === 'UNKNOWN_CARDHOLDER') throw new DomainError('NOT_FOUND', 'Card not found at the processor');
      }
      throw e;
    }
  }
}

const issued = (r: Row): IssuedCard => ({ id: r.id, processorCardId: r.processor_card_id, status: r.status, last4: r.last4, issuedAt: iso(r.issued_at) });

export type { Money };
