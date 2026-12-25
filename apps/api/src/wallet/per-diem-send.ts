// A member's per-diem send (T-1734, REQ-PAY-001, 002, 003, 005, 006, 010): one recorded send (per-diem-send-store.ts) and one bank-first move
// (per-diem-move.ts). The row says what was asked, the legs are the only record of money, and every answer about a recorded send is read from
// them (per-diem-send-outcome.ts). There is no ledger, account or journal here: a send never falls back to the ledger rail.
//
// The order of `start`: shape; a send already under the key (a replay, which only reads); flags, sender, recipient, currency, context and balance;
// then ONE transaction: the key lock, the key read again, the limit and the plan usage, the insert. No bank call and no other read happens while
// that lock is held. A refusal before the transaction is answered only after the key is read once more under its lock, so the loser of a same-key
// race gets the send. After the insert no error reads as "nothing happened": a refusal of the move ends the send, a bank that does not answer
// leaves it `pending`, and a database that does not answer is thrown as it is.
import { DomainError, isUuidShape, type Money } from '@zuz/domain';
import { isMemberAccountPort, type Market, type MemberAccountPort, type MemberAccountView } from '@zuz/ports';
import type { IdentityRepository } from '../auth/repository.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { PiiCipher } from '../crypto/pii.ts';
import { DatabaseUnavailableError, type Database, type SqlClient } from '../db.ts';
import type { KycService } from '../kyc/service.ts';
import type { DisplayNameService } from '../me/display-name.ts';
import type { PreferenceService } from '../me/preferences.ts';
import { HOLD_MS, HOLD_THRESHOLD_MINOR } from '../p2p/holds.ts';
import type { P2pLimitService } from '../p2p/limits.ts';
import { parse, parseContext, RECIPIENT_CONTEXT_FLAG, SEND_WIZARD_FLAG, usageKey, type SendInput, type SendWizardOrganization } from '../p2p/send.ts';
import type { TransferService } from '../transfers/service.ts';
import { PER_DIEM_FLAG } from './member-accounts.ts';
import { namesUnlessClosed } from './member-closed.ts';
import { MOVE_FLAG, refuseUnsentMove, runPerDiemMove } from './per-diem-move.ts';
import type { PerDiemEnrolment, PerDiemRecipients, SenderEnrolment } from './per-diem-recipient.ts';
import { endHeldSend, finishSend, readSend, type SendStandingState } from './per-diem-send-outcome.ts';
import { claimSendKey, closeSendKey, hasSettledSend, insertSend, isClosed, mintSendIds, sendById, sendByKey, sendsOf, type PerDiemSend, type SendRecipientContext } from './per-diem-send-store.ts';

/** The names the two sealed columns of a send are sealed under. */
export const SEND_CONNECTION_COL = 'ops.per_diem_send.israel_connection';
export const SEND_NAME_COL = 'ops.per_diem_send.recipient_name';
/** The most sends one `list` answers. */
const LIST_LIMIT = 50;
/** The one 404 of `cancel`, `list` and `get`: it never says whether the send or the enrolment exists. */
const noSend = (): DomainError => new DomainError('NOT_FOUND', 'Send not found');

export interface PerDiemSendDeps {
  db: Database;
  flags: FeatureFlags;
  market: Market;
  transfers: TransferService;
  /** The funding binding, checked with `isMemberAccountPort`. */
  port: MemberAccountPort | undefined;
  provider: string;
  homeOf: (institutionId: string, client?: SqlClient) => Promise<string | undefined>;
  recipients: Pick<PerDiemRecipients, 'senderEnrolment' | 'recipientEnrolment'>;
  limits: Pick<P2pLimitService, 'planFor' | 'admitPerDiem' | 'giveBack'>;
  identity: Pick<IdentityRepository, 'findUser' | 'getRestriction'>;
  kyc: Pick<KycService, 'isApproved' | 'requireApproved'>;
  preferences: Pick<PreferenceService, 'receiveCurrencyOf'>;
  displayNames: Pick<DisplayNameService, 'getMany'>;
  pii: PiiCipher;
  /** The two values `P2pSendService` gets: the recipient context rules are the same. */
  contextThresholds?: Readonly<Partial<Record<'USD' | 'ILS', bigint>>>;
  wizardOrganizations?: readonly SendWizardOrganization[];
}

/** What the sender is told about one send: of the ids only the recipient's, and no enrolment, leg or workflow id. `note` is member text. */
export interface SendView {
  id: string;
  /** The recipient by id (T-1960): the sender's own send, so the sender's app can tell a repeat. A name may be shared or absent. */
  toPartyId: string;
  state: SendStandingState;
  amount: Money;
  createdAt: Date;
  recipientName?: string;
  note?: string;
  /** With `held` only; `reserved: false` says the money is not set aside while it waits. */
  holdReleasesAt?: Date;
  reserved?: false;
  /** With `failed`, and `RECOVERY_HOLD` with a send cancelled for one. */
  failureCode?: string;
}

export type MayStart = 'ok' | 'recovery' | 'refused';

interface Checked {
  sender: SenderEnrolment;
  recipient: PerDiemEnrolment;
  context: SendRecipientContext;
}

export class PerDiemSendService {
  private readonly d: PerDiemSendDeps;
  constructor(deps: PerDiemSendDeps) {
    this.d = deps;
  }

  /** `key` is the member's Idempotency-Key, whose shape the caller has checked. */
  async start(partyId: string, enrolmentId: string, body: unknown, key: string, now: Date): Promise<SendView> {
    const input = this.shape(partyId, body);
    const replayed = await this.replay(partyId, enrolmentId, body, key);
    if (replayed) return replayed;

    let checked: Checked;
    try {
      checked = await this.check(input, enrolmentId, body);
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      // A request with the same key may have got in first, and its own debit may be what made this one look short.
      const first = await this.d.db.transaction(async (tx) => {
        await claimSendKey(tx, partyId, key, 'per_diem');
        return sendByKey(tx, partyId, key);
      });
      if (!first) throw e;
      return this.answerTo(first, enrolmentId, input);
    }
    const { sender, recipient, context } = checked;
    const held = input.amount.minor > HOLD_THRESHOLD_MINOR.USD && !(await hasSettledSend(this.d.db, partyId, recipient.partyId));
    const plan = await this.d.limits.planFor(partyId);
    const ids = mintSendIds(now);
    const made = await this.d.db.transaction(async (tx) => {
      await claimSendKey(tx, partyId, key, 'per_diem');
      const first = await sendByKey(tx, partyId, key);
      if (first) return { first };
      await this.d.limits.admitPerDiem(tx, partyId, input.amount, plan, usageKey(ids.workflowId), now);
      const send = await insertSend(tx, ids, {
        fromPartyId: partyId,
        idempotencyKey: key,
        senderEnrolmentId: sender.enrolmentId,
        recipientEnrolmentId: recipient.enrolmentId,
        toPartyId: recipient.partyId,
        amount: input.amount,
        ...(input.note ? { note: input.note } : {}),
        ...context,
        market: this.d.market,
        ...(held ? { state: 'held' as const, holdReleasesAt: new Date(now.getTime() + HOLD_MS) } : { state: 'started' as const }),
        now,
      });
      return { send };
    });
    if (made.first) return this.answerTo(made.first, enrolmentId, input);

    // The send is recorded. Only an error that says nothing about it may leave from here on.
    try {
      if (made.send.state === 'started') await this.move(made.send, now);
      return await this.view(made.send);
    } catch (e) {
      if (e instanceof DomainError && e.code !== 'PROVIDER_UNAVAILABLE') throw new DomainError('PROVIDER_UNAVAILABLE', 'We cannot say where this send stands right now. Do not send it again.');
      throw e;
    }
  }

  /**
   * Where this member's send under this key stands, or `undefined` when the key is unused. It only reads. A different recipient, amount, note or
   * enrolment, and a closed key, are 409 `IDEMPOTENCY_CONFLICT`.
   */
  async replay(partyId: string, enrolmentId: string, body: unknown, key: string): Promise<SendView | undefined> {
    const input = this.shape(partyId, body);
    const send = await sendByKey(this.d.db, partyId, key);
    if (send) return this.answerTo(send, enrolmentId, input);
    if (await isClosed(this.d.db, partyId, key)) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was closed; start a new send', { reason: 'start_new_send' });
    return undefined;
  }

  /** What the member's key means on this rail now. It only reads. */
  async keyState(partyId: string, key: string): Promise<SendView | 'closed' | 'unused'> {
    const send = await sendByKey(this.d.db, partyId, key);
    if (send) return this.view(send);
    return (await isClosed(this.d.db, partyId, key)) ? 'closed' : 'unused';
  }

  /** The send under the key, unchanged; else `undefined`, and no send can ever be recorded under it (`closeSendKey`). */
  async close(partyId: string, key: string): Promise<SendView | undefined> {
    const send = await closeSendKey(this.d.db, partyId, key);
    return send && this.view(send);
  }

  /**
   * The sender's own cancel of a `held` send (T-1924). A repeat answers the cancelled send; a send past `held` is 409; anyone else's, or an
   * unknown id, is 404. No flag and no bank call: nothing has left.
   */
  async cancel(partyId: string, sendId: string, now: Date): Promise<SendView> {
    const send = await this.ownSend(partyId, sendId);
    await endHeldSend(this.d, send.id, 'cancelled', undefined, now);
    // Read again: a release, another cancel or the worker may have got the row first.
    const after = await this.ownSend(partyId, send.id);
    if (after.state !== 'cancelled') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This send can no longer be cancelled');
    return this.view(after);
  }

  /** The sender's own sends through this enrolment (T-1924), newest first, `LIST_LIMIT` at most. It only reads. */
  async list(partyId: string, enrolmentId: string): Promise<SendView[]> {
    await this.ownEnrolment(partyId, enrolmentId);
    const sends = await sendsOf(this.d.db, partyId, enrolmentId, LIST_LIMIT);
    const names = await this.namesOf(sends.map((s) => s.toPartyId));
    const views: SendView[] = [];
    for (const send of sends) views.push(await this.view(send, names));
    return views;
  }

  /** One of them (T-1924); a send of another enrolment is 404. */
  async get(partyId: string, enrolmentId: string, sendId: string): Promise<SendView> {
    await this.ownEnrolment(partyId, enrolmentId);
    const send = await this.ownSend(partyId, sendId);
    if (send.senderEnrolmentId !== enrolmentId.toLowerCase()) throw noSend();
    return this.view(send);
  }

  private async ownSend(partyId: string, sendId: string): Promise<PerDiemSend> {
    const send = isUuidShape(sendId) ? await sendById(this.d.db, sendId) : undefined;
    if (!send || send.fromPartyId !== partyId) throw noSend();
    return send;
  }

  /** The caller's enrolment, in any status: what was sent stays readable after an enrolment ends. */
  private async ownEnrolment(partyId: string, enrolmentId: string): Promise<void> {
    const mine = isUuidShape(enrolmentId) && (await this.d.db.query('select 1 from org.member where id = $1 and member_party_id = $2', [enrolmentId, partyId])).rows.length > 0;
    if (!mine) throw noSend();
  }

  /**
   * Whether this send may still go to the bank, read just before a move: both accounts open and both people T1 (`refused`), and no recovery of
   * the sender's account made since the send or still in its hold (`recovery`).
   */
  async mayStart(send: Pick<PerDiemSend, 'fromPartyId' | 'toPartyId' | 'createdAt'>, now: Date): Promise<MayStart> {
    for (const partyId of [send.fromPartyId, send.toPartyId]) {
      if (!(await this.isOpen(partyId)) || !(await this.d.kyc.isApproved(partyId, 'T1'))) return 'refused';
    }
    const r = await this.d.identity.getRestriction(send.fromPartyId);
    return r && (Date.parse(r.createdAt) >= send.createdAt.getTime() || Date.parse(r.until) > now.getTime()) ? 'recovery' : 'ok';
  }

  private async isOpen(partyId: string): Promise<boolean> {
    const user = await this.d.identity.findUser(partyId);
    return !!user && user.status !== 'closed' && user.status !== 'pending';
  }

  private shape(partyId: string, body: unknown): SendInput {
    const input = parse(partyId, body);
    if (input.amount.currency !== 'USD') throw new DomainError('VALIDATION_FAILED', 'A per-diem send is in USD', { field: 'amount.currency' });
    return input;
  }

  /** Everything that is judged before the insert. Writes nothing. */
  private async check(input: SendInput, enrolmentId: string, body: unknown): Promise<Checked> {
    const { fromPartyId, amount } = input;
    const port = isMemberAccountPort(this.d.port) ? this.d.port : undefined;
    const off = (): DomainError => new DomainError('FEATURE_OFF', 'Per-diem sends are not available');
    if (!(await this.d.flags.isOn(MOVE_FLAG)) || !(await this.d.flags.isOn(PER_DIEM_FLAG)) || !port) throw off();
    if (!(await this.isOpen(fromPartyId))) throw new DomainError('UNAUTHENTICATED', 'Account unavailable');
    await this.d.kyc.requireApproved(fromPartyId, 'T1');
    const sender = await this.d.recipients.senderEnrolment(fromPartyId, enrolmentId);
    const recipient = await this.d.recipients.recipientEnrolment(sender, input.toPartyId);
    if ((await this.d.preferences.receiveCurrencyOf(recipient.partyId, amount.currency)) !== 'USD') {
      throw new DomainError('VALIDATION_FAILED', 'This member receives in another currency', { field: 'toPartyId', reason: 'usd_only' });
    }
    const context = await this.context(fromPartyId, amount, body);
    let account: MemberAccountView;
    try {
      account = await port.account(sender.accountRef);
    } catch {
      throw new DomainError('PROVIDER_UNAVAILABLE', 'Your account could not be read right now.');
    }
    if (account.status !== 'open') throw off();
    if (account.available.minor < amount.minor) {
      throw new DomainError('INSUFFICIENT_FUNDS', 'There is not enough money in the per-diem account', { available: account.available.minor.toString(), currency: 'USD' });
    }
    return { sender, recipient, context };
  }

  /** The rules of `POST /transfers` for a new send, under the same two flags and threshold; the two texts are sealed here. */
  private async context(partyId: string, amount: Money, body: unknown): Promise<SendRecipientContext> {
    if (!(await this.d.flags.isOn(RECIPIENT_CONTEXT_FLAG, { partyId }))) return {};
    const wizard = await this.d.flags.isOn(SEND_WIZARD_FLAG, { partyId });
    const c = parseContext(body, wizard ? { organizations: this.d.wizardOrganizations ?? [], strict: true } : undefined);
    const threshold = this.d.contextThresholds?.[amount.currency];
    if (!c?.category) {
      if (threshold !== undefined && amount.minor >= threshold) throw new DomainError('VALIDATION_FAILED', 'recipientContext is required for an amount this size', { field: 'recipientContext' });
      return {};
    }
    return {
      category: c.category,
      ...(c.israelConnection !== undefined ? { israelConnection: this.d.pii.seal(c.israelConnection, SEND_CONNECTION_COL) } : {}),
      ...(c.recipientName !== undefined ? { recipientName: this.d.pii.seal(c.recipientName, SEND_NAME_COL) } : {}),
      ...(c.qualificationBasis !== undefined ? { qualificationBasis: c.qualificationBasis } : {}),
      ...(c.organizationId !== undefined ? { organizationId: c.organizationId } : {}),
    };
  }

  private async answerTo(send: PerDiemSend, enrolmentId: string, input: SendInput): Promise<SendView> {
    const same =
      send.senderEnrolmentId === enrolmentId.toLowerCase() && send.toPartyId === input.toPartyId.toLowerCase() && send.amount.minor === input.amount.minor && (send.note ?? '') === (input.note ?? '');
    if (!same) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used with different input');
    return this.view(send);
  }

  /**
   * The one move of a `started` send this service just recorded. A database that does not answer is thrown and nothing is ended; anything else
   * that goes wrong is left to what the legs say, and to the worker.
   */
  private async move(send: PerDiemSend, now: Date): Promise<void> {
    const deps = this.d;
    const move = { workflowId: send.workflowId, fromPartyId: send.fromPartyId, senderEnrolmentId: send.senderEnrolmentId, recipientEnrolmentId: send.recipientEnrolmentId, amount: send.amount };
    try {
      if ((await this.mayStart(send, now)) !== 'ok') await refuseUnsentMove(deps, move, now);
      else {
        try {
          await runPerDiemMove(deps, move, now);
        } catch (e) {
          if (e instanceof DatabaseUnavailableError) throw e;
          // A refusal: closed unsent if nothing went out, and left as the bank has it if something did.
          if (e instanceof DomainError && e.code !== 'PROVIDER_UNAVAILABLE') await refuseUnsentMove(deps, move, now);
        }
      }
      // No notice marker: nothing here can know that the answer arrived, so T-1901 still tells the sender.
      await finishSend(deps, send.id, now);
    } catch (e) {
      if (e instanceof DatabaseUnavailableError) throw e;
    }
  }

  private async view(send: PerDiemSend, names?: Awaited<ReturnType<DisplayNameService['getMany']>>): Promise<SendView> {
    const standing = await readSend(this.d.db, send);
    const name = (names ?? (await this.namesOf([send.toPartyId]))).get(send.toPartyId)?.displayName;
    const failureCode = standing.state === 'cancelled' ? send.failureCode : standing.failureCode;
    return {
      id: send.id,
      toPartyId: send.toPartyId,
      state: standing.state,
      amount: send.amount,
      createdAt: send.createdAt,
      ...(name !== undefined ? { recipientName: name } : {}),
      ...(send.note !== undefined ? { note: send.note } : {}),
      ...(standing.state === 'held' && send.holdReleasesAt ? { holdReleasesAt: send.holdReleasesAt, reserved: false as const } : {}),
      ...(failureCode !== undefined ? { failureCode } : {}),
    };
  }

  /** A closed recipient is not named (T-2058), and a name that cannot be read must not turn the answer about a payment into an error. */
  private async namesOf(partyIds: readonly string[]): ReturnType<DisplayNameService['getMany']> {
    return namesUnlessClosed(this.d.db, this.d.displayNames, [...new Set(partyIds)]);
  }
}
