// Pay view model for M12 pay home, M13 recipient, M14 amount, M15 confirm, M16 request, M17 split,
// M18 request inbox and M19 QR (T-0508). T-1921: a picked contact only fills the recipient field, and
// the scan and contacts buttons need both the device and their flag. Screens pass the flow's state through route params, so each
// screen builds its own model; the confirm sheet mints its Idempotency-Key once and keeps it through a
// step-up and a retry, so a double tap or a flaky network is one transfer (REQ-PAY-005). Server
// refusals become copy with the server's own numbers (the remaining amount, the available balance);
// nothing here recomputes a limit. Request notes and recipient names are data, rendered as written.
// T-1960: before a new send the server's lists are read (src/recent-send.ts), and a send alike is shown and confirmed first.
// T-1957: each pass through the flow has an id in the address, kept as spent just before a send or a request leaves the phone; a model
// seeded with an amount whose id is not good starts without the amount and the note.
// Currencies (T-0516, REQ-PAY-006/007): M14 offers the purses the member holds and opens on one with
// money in it; M15 shows what the recipient receives from the server's preview (T-0518), which prices
// exactly as the send does, and the sent sheet shows both amounts from the transfer itself.
import { ApiError, type ApiProblem } from '@zuz/sdk';
import { format, fromWire, isUuidShape, money, parseMajor, toDecimal, toWire, uuidv7, type Currency, type Money } from '@zuz/domain';
import { definiteRefusal, errorIs, problemMoney, problemOf, type Account, type MyPerDiem, type PerDiemSend, type PerDiemSendApi, type PerDiemApi, type LastRecipientAnswer, type LastRecipientContext, type MoneyWire, type PayApi, type PaymentRequest, type QualificationBasis, type RecipientCategory, type SendOrganization, type Split, type Transfer, type TransferPreview } from '../../src/api.ts';
import type { ConsentGate } from '../../src/consent.ts';
import type { Camera, Contacts } from '../../src/device.ts';
import { intlLocale, t, type CopyKey, type Locale } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import { href, type Href, type Router } from '../../src/navigation.ts';
import { readRecentSends, unreadKey, type RecentLists, type RecentSend, type Unread } from '../../src/recent-send.ts';
import { SendBlocked, type PerDiemSends, type SendLock, type SendOutcome, type FinalOutcome } from '../../src/per-diem-send.ts';
import { NoPasskey, PasskeyCancelled } from '../../src/passkeys.ts';
import { toE164 } from '../../src/phone.ts';
import { createRefusals, holdProblem } from '../../src/refusals.ts';
import type { SpentFlows } from '../../src/spent-flows.ts';
import { createAskGate, NOTHING_MADE, madeNothing, unansweredAsks, type Ask, type UnansweredAsks, type Ending } from '../../src/unanswered-asks.ts';

type AskKind = 'request' | 'split';

export type PayMode = 'loading' | 'ready' | 'error';
export interface Problem {
  key: CopyKey;
  vars?: Record<string, string | number>;
}

/** The closed list shown on the confirm sheet, in order (T-1101's; copy `profile.category.<value>`). */
export const CONTEXT_CATEGORIES: readonly RecipientCategory[] = ['soldier', 'lone_soldier', 'yeshiva_student', 'seminary_student', 'university_student', 'rabbi', 'camper', 'volunteer', 'program_participant', 'other'];
export const CONTEXT_CONNECTION_MAX = 280;
/** The flag that shows the step (the API reports it under `features`). */
export const CONTEXT_FLAG = 'phase1.recipientContext';
export type ContextField = 'category' | 'israelConnection';

/** T-1921: the flags of the scan and contacts buttons (the API reports them under `features`). */
export const SCAN_FLAG = 'p2p.scanCode';
export const PICK_FLAG = 'p2p.contactPick';

/**
 * T-1185: the send wizard's steps 1 to 3 (who the money is for). The `who` step shows only while BOTH this flag and the context flag
 * are on (T-1183 Decision 1); either off, or no answer, is the flow as it was. The name and the Israel connection are the sender's own
 * words: held and shown as plain text, never interpreted, never logged.
 */
export const WHO_FLAG = 'phase1.sendWizard';
export const WHO_NAME_MAX = 80;
/** T-1186: the closed list of qualification bases, in the order shown (copy `pay.basis.<value>`). The basis is the sender's statement, never a verified fact. */
export const QUALIFICATION_BASES: readonly QualificationBasis[] = ['military_service', 'yeshiva_or_seminary_study', 'university_study', 'religious_service', 'youth_program_or_camp', 'volunteering', 'other'];
/** The ordered steps of the `who` screen (T-1186: five); the model exposes them so a later design can split the screen. */
export const WHO_STEPS = ['name', 'category', 'connection', 'basis', 'organization'] as const;
export type WhoStep = (typeof WHO_STEPS)[number];

/** T-1186 step 5: what `GET /p2p/organizations` answered. `idle` until asked (and for ever with the wizard off). */
export interface OrganizationsState {
  status: 'idle' | 'loading' | 'ready' | 'failed';
  items: readonly SendOrganization[];
}

export interface WhoState {
  /** Both flags on. */
  enabled: boolean;
  /** The capabilities answered, so the routing needs no second ask. */
  loaded: boolean;
  /** Step 1: what the sender calls the recipient. */
  name: string;
  /** The `who` step was completed for this recipient, so the confirm sheet does not ask again. */
  collected: boolean;
  /** T-1186 step 4: why the sender says the recipient qualifies; their statement, not a verified fact. */
  basis?: QualificationBasis | undefined;
  /** T-1186 step 5: one of the listed organizations. */
  organizationId?: string | undefined;
  organizations: OrganizationsState;
  /** T-1392: at least one field was filled from the sender's last send to this recipient (and the recipient has not changed); drives the one notice line. */
  prefilled: boolean;
  /** T-1186: the step the API refused, so the sender lands on it with the typed values kept. Never carries text. */
  problem?: WhoStep | undefined;
}

/**
 * What the `who` step typed, kept in memory (never in a URL, so the sender's words are not in a route or a log) for the screens that
 * follow and for going back. One entry, for one member and one recipient: another member or recipient reads nothing, and a sent
 * payment clears it.
 */
export interface WhoEntry {
  me: string;
  recipient: string;
  name: string;
  category?: RecipientCategory | undefined;
  israelConnection: string;
  basis?: QualificationBasis | undefined;
  organizationId?: string | undefined;
  problem?: WhoStep | undefined;
  done: boolean;
}
export interface WhoHandoff {
  read(me: string, recipient: string): WhoEntry | undefined;
  write(entry: WhoEntry): void;
  clear(): void;
}
export function createWhoHandoff(): WhoHandoff {
  let held: WhoEntry | undefined;
  return {
    read: (me, recipient) => (held && held.me === me && held.recipient === recipient ? held : undefined),
    write: (entry) => void (held = entry),
    clear: () => void (held = undefined),
  };
}
const sharedWhoHandoff = createWhoHandoff();

/** Each step and whether it is answered; Next waits for every one. */
export function whoStepsOf(s: Pick<PayState, 'who' | 'context'>): { id: WhoStep; valid: boolean }[] {
  return [
    { id: 'name', valid: s.who.name.trim() !== '' },
    { id: 'category', valid: s.context.category !== undefined },
    { id: 'connection', valid: s.context.israelConnection.trim() !== '' },
    { id: 'basis', valid: s.who.basis !== undefined },
    { id: 'organization', valid: s.who.organizationId !== undefined && s.who.organizations.items.some((o) => o.id === s.who.organizationId) },
  ];
}

/** The step a refused field names (T-1186); anything else is not a wizard field. */
const STEP_OF_FIELD: Record<string, WhoStep> = {
  'recipientContext.recipientName': 'name',
  'recipientContext.category': 'category',
  'recipientContext.israelConnection': 'connection',
  'recipientContext.qualificationBasis': 'basis',
  'recipientContext.organizationId': 'organization',
};

/**
 * M15 (T-1105): who the sender says the recipient is. The sender writes it; nothing about the recipient's own profile is shown or
 * read. `enabled` comes from the capabilities (flag on); `required` turns on when the API answers that a send of this size needs it.
 * Optional means a send is never blocked by it. The text is plain, one line, the sender's own: held and shown as text.
 */
export interface ContextState {
  enabled: boolean;
  required: boolean;
  category?: RecipientCategory | undefined;
  israelConnection: string;
  problem?: ContextField | undefined;
}

/** One per-diem the member holds, and whether it can pay the recipient of this screen. */
export type PerDiemRow = Pick<MyPerDiem, 'enrolmentId' | 'institutionName'> & { reach: 'asking' | 'yes' | 'no' | 'failed' };

/** T-1960: what is asked before a send like an earlier one: the sends alike, the lists that could not be read, and to whom. */
export interface Repeat {
  to?: string | undefined;
  /** The amount of the payment asked about. */
  amount: MoneyWire;
  sends: readonly RecentSend[];
  unread: readonly Unread[];
}

export interface PayState {
  /** T-1960: a call waits for "this is another payment". */
  repeat?: Repeat | undefined;
  /** T-1933: what pays: an enrolment id, or `purse` (the one of `currency`). Undefined: the member's purse, or nothing chosen yet beside per-diems. */
  source?: string | undefined;
  perDiems?: PerDiemRow[] | undefined;
  perDiemList?: 'loading' | 'ready' | 'failed' | undefined;
  /** The per-diem service's state, followed while a screen is open. */
  lock?: SendLock | undefined;
  /** A per-diem send of this sheet left and was heard of: the sheet sends nothing more. */
  diemOver?: boolean | undefined;
  /** This sheet's send has no answer yet, or a later press could not tell which send it settled. */
  diemOut?: boolean | undefined;
  /** The outcome of this sheet's own send; any other kept outcome is another payment's. */
  diemMine?: FinalOutcome | undefined;
  /** What the last press led to, when nothing else on the screen says it. */
  diemSaid?: Problem | undefined;
  /** A purse send or a paid request of this screen is out. */
  paying?: boolean | undefined;
  /** Sends under way that the member is asked to confirm this is not. */
  diemOthers?: readonly PerDiemSend[] | undefined;
  /** A send as last read, newer than the kept outcome that holds it. */
  diemNow?: Readonly<Record<string, PerDiemSend>> | undefined;
  mode: PayMode;
  accounts: Account[];
  requests: PaymentRequest[];
  /** M18 (T-1750): the asked request whose cancel is waiting for the member's answer. */
  confirmingCancel?: string | undefined;
  currency: Currency;
  recipient: string;
  /** M15 (T-0530): the name the recipient set, "Avi E.", as the API resolved it; undefined until resolved or when they set none. */
  recipientName?: string | undefined;
  amountText: string;
  note: string;
  busy: boolean;
  /** T-1921: the scan button is shown: the device offers a camera and `p2p.scanCode` was read as on. */
  canScan: boolean;
  /** T-1921: the same for the contacts button, the contact picker and `p2p.contactPick`. */
  canPickContact: boolean;
  needsStepUp: boolean;
  /** Fixed for the life of one confirm sheet; cleared when the sheet closes or the send completes. */
  confirmKey?: string | undefined;
  result?: Transfer | undefined;
  /** T-1281: the held transfer whose cancel was refused: it is no longer held, so nothing offers to cancel it. */
  holdOver?: string | undefined;
  /** T-1281 (M19): whether `p2p.scanCode` lets a code be scanned. A code is drawn only at `on`. */
  codeUse: 'asking' | 'on' | 'off' | 'failed';
  /** M15: the server's preview of what the recipient receives; refreshed each time the sheet opens. */
  preview?: TransferPreview | undefined;
  previewing: boolean;
  /** M13 (T-1104): a typed phone answered "not a member" and this screen can invite them; the 404 itself still stops the send. */
  canInvite: boolean;
  /** M15 (T-1105): the recipient context step. */
  context: ContextState;
  /** T-1185: the send wizard's `who` step. */
  who: WhoState;
  split: { totalText: string; participants: string[]; created?: Split | undefined };
  qrAmountText: string;
  /** T-1957: this pass through the flow; travels in the address. */
  flow: string;
  /** T-1957: the address this screen opened from belongs to a payment that got no answer. */
  unanswered: boolean;
  /** T-1957: the record of the last payments could not be read for the address this screen opened from. */
  unchecked: boolean;
  /** T-1957: the request was sent; typing the person or the amount again clears it. */
  sent: boolean;
  /** T-1959: the last press of a request or a split made no call: an earlier one has no answer and this is another. */
  heldBack: boolean;
  error?: Problem | undefined;
  notice?: Problem | undefined;
}

export interface PayDeps {
  pay: PayApi;
  router: Router;
  /** T-1754: held when an action answers that a consent is owed. The app always gives it; absent, that refusal reads like any other. */
  gate?: ConsentGate | undefined;
  newKey: () => string;
  now: () => Date;
  /** The signed-in member's party id, for "yourself" checks, the inbox sides and the QR code. */
  me: string;
  /** The party signed in now, when the app can say: an answer read for `me` is not used once it is another's. */
  member?: () => string;
  camera?: Camera | undefined;
  contacts?: Contacts | undefined;
  /** Texts an invitation to a phone with no account (POST /p2p/recipient-invites, T-1104). Absent: the screen offers no invite. */
  inviteRecipient?: ((input: { phone: string }) => Promise<unknown>) | undefined;
  /** Whether the invite surface answers for this member (`phase1.recipientInvite` on). Asked once, after "not a member"; false or a failure keeps the button hidden. Absent: offered whenever `inviteRecipient` is given. */
  inviteAvailable?: (() => Promise<boolean>) | undefined;
  /** The member's capabilities; the context step shows only when `phase1.recipientContext` is on. Absent or failing: no step (the send is never blocked by it), and no scan or contacts button. */
  capabilities?: (() => Promise<{ features: Readonly<Record<string, boolean>> }>) | undefined;
  /** Where the `who` step's answers wait for the next screen; defaults to the app's one in-memory entry. */
  whoHandoff?: WhoHandoff | undefined;
  /** T-1957: the passes that left the phone. The app always gives it; absent, the address carries no id and nothing is checked. */
  spent?: SpentFlows | undefined;
  /** T-1959: the keys of requests and splits with no answer; defaults to the app's one set, so another screen finds them. */
  asks?: UnansweredAsks | undefined;
  locale?: Locale;
  /** T-1933: the per-diem calls the screens make, and the one service that starts a send. */
  perDiem?: { api: Pick<PerDiemApi & PerDiemSendApi, 'list' | 'resolveRecipient' | 'getSend' | 'cancelSend'>; sends: PerDiemSends } | undefined;
  /** T-1960: the server's lists, read before each new send. The app always gives them; absent, nothing is read. */
  recent?: RecentLists | undefined;
  /** Names read for recipients, so a late line can say who; defaults to the app's one map, in memory. */
  names?: Map<string, string> | undefined;
}

const sharedNames = new Map<string, string>();

/**
 * T-1933: for each run's send service and member, the passes whose per-diem send has no answer, so that the screen that settles the
 * key can say so for them. `unsure`: a check settled one of several keys, and which one is not known. `amount`: of the send without
 * an answer.
 */
type PassesOut = { flows: Set<string>; unsure: boolean; amount?: MoneyWire | undefined };
const passesOut = new WeakMap<PerDiemSends, Map<string, PassesOut>>();
function passesOf(sends: PerDiemSends, me: string): PassesOut {
  let members = passesOut.get(sends);
  if (!members) passesOut.set(sends, (members = new Map()));
  let out = members.get(me);
  if (!out) members.set(me, (out = { flows: new Set(), unsure: false }));
  return out;
}

/** The amount of the payment a kept outcome is about, where this run knows which it was; a sent one carries its own. */
const amounts = new WeakMap<FinalOutcome, MoneyWire>();
export const amountOf = (outcome: FinalOutcome): MoneyWire | undefined => amounts.get(outcome);

/** A name that ends in a full stop ("Avi E."), with or without its isolate, gets no second one from the sentence around it. */
export const oneStop = (words: string): string => words.replace(/\.(\u2069?)\./g, '.$1');

/**
 * T-1281: what an answered transfer may be said to be. A repeat answers the transfer as it now stands, which may be held, or
 * taken back since; `sent` is said of none of those.
 */
function answeredAs(state: Transfer['state'], sent: Problem): { notice: Problem | undefined; error?: Problem } {
  if (state === 'pending_hold') return { notice: undefined };
  if (state === 'cancelled') return { notice: { key: 'pay.hold.cancelled' } };
  if (state === 'reversed') return { notice: undefined, error: { key: 'pay.send.returned' } };
  if (state === 'failed') return { notice: undefined, error: { key: 'pay.send.failed' } };
  return { notice: sent };
}

/** The server did nothing: api.ts's definite refusal, where of the conflicts only `start_new_send` counts (any other may still be running). */
function refused(e: unknown): boolean {
  const p = definiteRefusal(e);
  return p !== undefined && (!errorIs(e, { status: 409 }) || p['reason'] === 'start_new_send');
}
/** The step-up is taken before the request is sent, so with no passkey answer nothing left the phone. */
const noStepUp = (e: unknown): boolean => e instanceof PasskeyCancelled || e instanceof NoPasskey;

/**
 * T-2101: the server keeps answering a key with the transfer it made, so each attempt at paying a request has its own key. A press with
 * no answer keeps it for the retry; an answer or a refusal ends it. Held in memory with the app's one API client, so another screen's
 * model retries under the same key.
 */
type PayAttempt = { key: string; unanswered: boolean };
const payAttempts = new WeakMap<PayApi, Map<string, PayAttempt>>();
/** T-2206: a held send's cancel has one key until the server answers it, for every sheet that shows the send. */
const holdCancels = new WeakMap<PayApi, Map<string, string>>();
function keptFor<T>(all: WeakMap<PayApi, Map<string, T>>, api: PayApi): Map<string, T> {
  const found = all.get(api) ?? new Map<string, T>();
  all.set(api, found);
  return found;
}

export const QR_SCHEME = 'zuz://pay';
export const NOTE_MAX = 140;

// ---- pure helpers -----------------------------------------------------------------------------

/** "50", "49.90", "1,200.5" → minor units (`parseMajor`); anything else, or zero, is a problem key. */
export function parseAmount(text: string, currency: Currency): { amount: Money } | { problem: CopyKey } {
  const minor = parseMajor(text, currency);
  if (minor === undefined) return { problem: 'pay.amount.invalid' };
  if (minor === 0n) return { problem: 'pay.amount.zero' };
  return { amount: money(minor, currency) };
}

const cleanText = (v: string): string => v.replace(/[\r\n\t\u2028\u2029]+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '');
const chars = (v: string): number => [...v.normalize('NFC')].length;
/** One line of plain text, at most `max` code points: what the API accepts, so a refusal for the shape cannot happen. */
export const capText = (v: string, max: number): string => {
  const out = cleanText(v);
  return chars(out) <= max ? out : [...out].slice(0, max).join('');
};

export const isMemberId = (v: string): boolean => isUuidShape(v.trim());
/** A phone in international form, spaces and dashes allowed: "+972 50-123-4567". */
export const isPhone = (v: string): boolean => /^\+[1-9]\d{7,14}$/.test(v.replace(/[\s()-]/g, ''));

/**
 * Who M15 names: the name the recipient set, else "a Zuz member". Never the id: a uuid on the sheet says
 * nothing to the payer and invites a typo nobody would catch (found recording REC-05 and REC-06).
 */
export const recipientLabel = (s: Pick<PayState, 'recipientName'>, locale: Locale): string => s.recipientName ?? t('pay.confirm.aMember', locale);

/**
 * The signed-in member's party id, read from the access token's `sub` for display and "yourself" checks
 * only. The server verifies the token; the app trusts nothing else in it.
 */
export function partyIdOf(accessToken: string | undefined): string | undefined {
  const payload = accessToken?.split('.')[1];
  if (!payload) return undefined;
  try {
    const sub = (JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { sub?: unknown }).sub;
    return typeof sub === 'string' && isMemberId(sub) ? sub : undefined;
  } catch {
    return undefined;
  }
}

export function buildQr(me: string, amount?: Money): string {
  const q = new URLSearchParams({ to: me });
  if (amount) {
    q.set('amount', amount.minor.toString());
    q.set('currency', amount.currency);
  }
  return `${QR_SCHEME}?${q.toString()}`;
}

/** Parses a scanned code; the member id must be a UUID and the amount, when present, a positive integer. */
export function parseQr(payload: string): { to: string; amount?: Money } | undefined {
  if (!payload.startsWith(`${QR_SCHEME}?`)) return undefined;
  const q = new URLSearchParams(payload.slice(QR_SCHEME.length + 1));
  const to = q.get('to') ?? '';
  if (!isMemberId(to)) return undefined;
  const minor = q.get('amount');
  const currency = q.get('currency');
  if (minor === null) return { to };
  if (!/^\d+$/.test(minor) || BigInt(minor) <= 0n || (currency !== 'USD' && currency !== 'ILS')) return undefined;
  return { to, amount: money(BigInt(minor), currency) };
}

/** Equal shares for the others; the requester keeps the remainder (the agorot nobody can split). */
export function splitPreview(total: Money, others: number): { share: Money; yours: Money } | undefined {
  if (others < 1) return undefined;
  const share = total.minor / BigInt(others + 1);
  if (share <= 0n) return undefined;
  return { share: money(share, total.currency), yours: money(total.minor - share * BigInt(others), total.currency) };
}

export interface InboxView {
  owed: PaymentRequest[];
  asked: PaymentRequest[];
  history: PaymentRequest[];
}

/** T-2101: an open request with a transfer is being paid: nothing on it is to be paid, declined or cancelled. */
export const onItsWay = (r: Pick<PaymentRequest, 'status' | 'transferId'>): boolean => r.status === 'open' && r.transferId !== undefined;

/** Open requests I owe, open requests I asked for, and everything settled, newest first. */
export function inboxView(items: readonly PaymentRequest[], me: string): InboxView {
  const byNewest = (a: PaymentRequest, b: PaymentRequest) => (a.createdAt < b.createdAt ? 1 : -1);
  const open = items.filter((r) => r.status === 'open');
  return {
    owed: open.filter((r) => r.payerPartyId === me).sort(byNewest),
    asked: open.filter((r) => r.requesterPartyId === me).sort(byNewest),
    history: items.filter((r) => r.status !== 'open').sort(byNewest),
  };
}

export function available(accounts: readonly Account[], currency: Currency): Money {
  const a = accounts.find((x) => x.currency === currency);
  return a ? fromWire(a.available) : money(0n, currency);
}

/** Shekels first: the club's home currency. */
export const PURSES: readonly Currency[] = ['ILS', 'USD'];
export interface PurseOption {
  currency: Currency;
  available: Money;
}

/** M14: the purses the member holds, each with what is available in it. */
export function purseOptions(accounts: readonly Account[]): PurseOption[] {
  return PURSES.filter((c) => accounts.some((a) => a.currency === c)).map((c) => ({ currency: c, available: available(accounts, c) }));
}

/**
 * The purse M14 opens on: the chosen one when it covers `need`, else the first purse that does, else the
 * chosen one (the balance line then says what is missing). `need` is at least one agora or cent.
 */
export function defaultPurse(accounts: readonly Account[], current: Currency, need = 1n): Currency {
  const covers = (c: Currency) => available(accounts, c).minor >= (need > 0n ? need : 1n);
  if (covers(current)) return current;
  return purseOptions(accounts).find((o) => covers(o.currency))?.currency ?? current;
}

/** The recipient's side when it lands in another currency (a preview or a transfer); undefined when nothing converts. */
export function convertedTo(x: { amount: MoneyWire; received?: MoneyWire | undefined } | undefined): MoneyWire | undefined {
  return x?.received && x.received.currency !== x.amount.currency ? x.received : undefined;
}

/** Server refusals as copy with the server's numbers. */
export function problemFor(e: unknown, locale: Locale): Problem | 'stepUp' {
  if (errorIs(e, { code: 'STEP_UP_REQUIRED' })) return 'stepUp';
  if (errorIs(e, { code: 'LIMIT_EXCEEDED' })) {
    const plan = problemOf(e)?.['limitedBy'] === 'entitlement';
    const m = problemMoney(e, 'remaining');
    return m ? { key: plan ? 'pay.amount.overLimitPlan' : 'pay.amount.overLimit', vars: { remaining: format(m, intlLocale(locale)) } } : { key: plan ? 'pay.amount.overLimitPlanNoAmount' : 'pay.amount.overLimitNoAmount' };
  }
  if (errorIs(e, { code: 'INSUFFICIENT_FUNDS' })) {
    const m = problemMoney(e, 'available');
    return m ? { key: 'pay.amount.insufficient', vars: { available: format(m, intlLocale(locale)) } } : { key: 'pay.amount.insufficientNoAmount' };
  }
  if (errorIs(e, { code: 'NOT_FOUND' })) return { key: 'pay.confirm.recipientGone' };
  if (errorIs(e, { code: 'FORBIDDEN' })) return { key: 'pay.confirm.unverified' };
  if (errorIs(e, { code: 'VALIDATION_FAILED' })) return { key: 'pay.recipient.invalid' };
  if (errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' }) || errorIs(e, { status: 409 })) return { key: 'pay.inbox.gone' };
  if (errorIs(e, { code: 'PROVIDER_UNAVAILABLE' })) return { key: 'pay.error.ratesUnavailable' };
  if (errorIs(e, { code: 'FEATURE_OFF' }) || errorIs(e, { status: 503 })) return { key: 'common.error.unavailable' };
  return { key: 'common.error.generic' };
}

/**
 * T-1751: member text or an amount as its own run (U+2068, first strong isolate, to U+2069), so a name in the other writing direction
 * leaves the rest of the sentence where it is.
 */
const isolate = (v: string): string => `\u2068${v}\u2069`;
/** The requester's name as one line without direction controls, so it cannot end its own run; undefined when there is none. */
const askerOf = (r: Pick<PaymentRequest, 'requesterName'>): string | undefined => cleanText(r.requesterName ?? '').trim() || undefined;

/** M18: "Avi E. asks for ₪50.00", or "A Zuz member asks for ₪50.00" when the requester set no name. */
export function askLine(r: Pick<PaymentRequest, 'requesterName' | 'amount'>, locale: Locale): string {
  const member = t('pay.confirm.aMember', locale);
  return t('pay.inbox.asks', locale, { name: isolate(askerOf(r) ?? member.charAt(0).toUpperCase() + member.slice(1)), amount: isolate(formatMoney(r.amount, locale)) });
}

/** M18 history: who asked, when the request carries a name. */
export function askedByLine(r: Pick<PaymentRequest, 'requesterName'>, locale: Locale): string | undefined {
  const name = askerOf(r);
  return name ? t('pay.inbox.askedBy', locale, { name: isolate(name) }) : undefined;
}

/**
 * M18 (T-2206): the other member's note as one marked line of its own, without direction controls and in its own run; undefined when
 * nothing of it shows.
 */
export function noteLine(r: Pick<PaymentRequest, 'note'>, locale: Locale): string | undefined {
  const note = (r.note ?? '').replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '').replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return note ? t('pay.inbox.note', locale, { note: isolate(note) }) : undefined;
}

export const formatMoney = (m: Money | MoneyWire, locale: Locale): string => format('minor' in m && typeof m.minor === 'string' ? fromWire(m as MoneyWire) : (m as Money), intlLocale(locale));

// ---- the model --------------------------------------------------------------------------------

/** One request or split answered off the screen: what became of it, in words that name it by its amount. */
export interface LateAsk {
  id: string;
  word: 'made' | 'conflict' | typeof NOTHING_MADE;
  key: CopyKey;
  vars: { amount: string; name?: string };
}

/** True when the source is a per-diem, not a purse. */
export const fromPerDiem = (s: Pick<PayState, 'source'>): boolean => s.source !== undefined && s.source !== 'purse';

/**
 * T-2041: a per-diem payment beside this screen has left the device, or may have: one the service is sending or holds without an
 * answer, one an unreadable record may have lost, one whose outcome is shown, or one listed, or not read, before another send.
 * No words beside it say nothing was sent. The sheet whose own send is over shows no organization banner at all (confirm.tsx).
 */
export function diemLeft(s: Pick<PayState, 'diemOthers' | 'repeat' | 'lock'>): boolean {
  if (s.diemOthers?.length || s.repeat?.sends.length || s.repeat?.unread.some((u) => u.list === 'per_diem' || u.list === 'per_diems')) return true;
  const { lock } = s;
  if (!lock || lock.state === 'signed_out') return false;
  // Any state but `free`: an unreadable record may have lost an open key.
  if (lock.state !== 'free') return true;
  const kept = lock.kept?.outcome;
  // A "nothing was sent" that asks the member to look first cannot rule out another payment.
  return kept !== undefined && (kept.kind !== 'nothing_sent' || kept.lookFirst === true);
}

/** The words for an organization list that is failed or empty. */
export const orgProblemKey = (s: Parameters<typeof diemLeft>[0] & { who: Pick<PayState['who'], 'organizations'> }): CopyKey =>
  s.who.organizations.status !== 'failed' ? 'pay.org.empty' : diemLeft(s) ? 'pay.org.notLoaded' : 'pay.org.failed';

const FAILURES = ['INSUFFICIENT_FUNDS', 'SENDER_ACCOUNT_UNAVAILABLE', 'RECIPIENT_UNAVAILABLE', 'NOT_SENT', 'RECOVERY_HOLD'] as const;

/** A problem of the per-diem as copy. */
function diemProblem(p: ConstructorParameters<typeof ApiError>[1], locale: Locale): Problem {
  const hold = holdProblem(new ApiError(p.status, p), locale);
  if (hold) return hold;
  if (p.status === 422 && p['reason'] === 'usd_only') return { key: 'pay.perDiem.usdOnly' };
  // The words of a purse or of a request are not a per-diem's.
  if (p.code === 'INSUFFICIENT_FUNDS') {
    const m = problemMoney(new ApiError(p.status, p), 'available');
    return m ? { key: 'pay.perDiem.refused.funds', vars: { available: format(m, intlLocale(locale)) } } : { key: 'pay.perDiem.refused.fundsNoAmount' };
  }
  if (p.status === 409) return { key: 'pay.perDiem.refused.conflict' };
  if (p.code === 'NOT_FOUND') return { key: 'pay.perDiem.cannotPay' };
  if (p.code === 'PROVIDER_UNAVAILABLE') return { key: 'pay.perDiem.refused.unavailable' };
  const words = problemFor(new ApiError(p.status, p), locale);
  return words === 'stepUp' ? { key: 'common.error.generic' } : words;
}

/** A send in one of these states took no money. */
const UNPAID: ReadonlySet<string> = new Set(['failed', 'returned', 'cancelled']);

/**
 * The lines for a kept outcome; `send` is the send as last read, and may have ended since the outcome came. `doubt`: the service
 * cannot tell that nothing was paid in its place (`PerDiemSends.doubts`). An unknown state reads as `pending`.
 */
export function diemLines(outcome: FinalOutcome, send: PerDiemSend | undefined, locale: Locale, doubt: boolean): Problem[] {
  const look: Problem = { key: 'pay.perDiem.lookFirst' };
  if (outcome.kind === 'look') return [look];
  if (outcome.kind === 'one_settled') return [{ key: 'pay.perDiem.oneSettled' }];
  if (outcome.kind === 'nothing_sent') {
    const after = outcome.lookFirst ? [look] : [];
    const p = outcome.problem;
    if (!p) return [{ key: 'pay.perDiem.nothing' }, ...after];
    const field = typeof p['field'] === 'string' && p['field'].startsWith('recipientContext');
    // T-1754: a consent owed has its own screen, so nothing is added to "nothing was sent".
    if (p.code === 'CONSENT_REQUIRED') return [{ key: 'pay.perDiem.nothing' }, ...after];
    const words: Problem = field ? { key: 'pay.who.refused' } : diemProblem(p, locale);
    return [words, ...(words.key === 'pay.perDiem.usdOnly' ? [] : [{ key: 'pay.perDiem.nothing' } as const]), ...after];
  }
  const s = send ?? outcome.send;
  const amount = isolate(formatMoney(s.amount, locale));
  const code = FAILURES.find((c) => c === s.failureCode);
  const line = ((): Problem => {
    switch (s.state) {
      case 'settled':
        return s.recipientName ? { key: 'pay.perDiem.settled', vars: { amount, name: isolate(cleanText(s.recipientName)) } } : { key: 'pay.perDiem.settledNoName', vars: { amount } };
      case 'held':
        return { key: 'pay.perDiem.held', vars: { amount, until: s.holdReleasesAt ? new Date(s.holdReleasesAt).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US') : '' } };
      case 'failed':
        return code ? { key: `pay.perDiem.failed.${code}` } : { key: 'pay.perDiem.failed' };
      case 'cancelled':
        return code === 'RECOVERY_HOLD' ? { key: 'pay.perDiem.failed.RECOVERY_HOLD' } : { key: 'pay.perDiem.cancelled' };
      case 'returned':
        return { key: 'pay.perDiem.returned', vars: { amount } };
      case 'in_review':
        return { key: 'pay.perDiem.inReview' };
      default:
        return { key: 'pay.perDiem.pending', vars: { amount } };
    }
  })();
  return [line, ...(outcome.lookFirst || (doubt && UNPAID.has(s.state)) ? [look] : [])];
}

export interface PayModel {
  store: Store<PayState>;
  load(): Promise<void>;
  setCurrency(c: Currency): void;
  setRecipient(v: string): void;
  setAmount(v: string): void;
  setNote(v: string): void;
  /** M15 (T-1105): reads the capabilities; the step shows only with the flag on. Never throws and never blocks the send. */
  loadContext(): Promise<void>;
  /** T-1185 step 1: the recipient's name, the sender's own words. */
  setWhoName(v: string): void;
  /** T-1392: asks for the sender's last values for this member (only while the wizard is on and the who state is fresh) and fills the empty fields; quiet on any failure. Never throws, never sends. */
  loadLastContext(): Promise<void>;
  /** T-1186 step 4: why the sender says the recipient qualifies (their statement). */
  setQualificationBasis(b: QualificationBasis): void;
  /** T-1186 step 5: reads `GET /p2p/organizations` (only while the wizard is on); preselects the only one. Never throws; a failure is a visible state and the sender retries by calling it again. */
  loadOrganizations(): Promise<void>;
  /** T-1186 step 5: one of the listed organizations; an id outside the list is ignored. */
  setOrganization(id: string): void;
  /** T-1185: every step is answered: on to the amount (M14). */
  goWhoNext(): void;
  /** T-1185: from the confirm sheet back to the `who` step, the typed answers kept. */
  backToWho(): void;
  setContextCategory(c: RecipientCategory): void;
  setContextConnection(v: string): void;
  /** Characters used in the statement, as the API counts them (code points). */
  contextCount(): number;
  /** T-1921: reads the capabilities for the scan and contacts buttons. Never throws; a failed read shows neither. */
  loadOffers(): Promise<void>;
  /** M13 (T-1921): a number from the phone's picker into the recipient field. Looks nothing up: Continue does. */
  pickContact(): Promise<void>;
  /** T-1921: the screen is gone: a lookup, a scan or a pick still waiting is dropped when it answers. */
  leave(): void;
  /** M19 (scanner side): a code with the recipient and maybe an amount. */
  scan(): Promise<void>;
  /** M13 → M14 → M15: validates the step and moves on with the flow in the URL. */
  /** M13 → M14; a typed phone number is resolved to the member first (T-0530). */
  goAmount(): Promise<void>;
  /** M13 (T-1104): after "not a member", asks the API to text the typed number an invitation. Moves no money and goes nowhere else. */
  inviteRecipient(): Promise<void>;
  /** M15: asks the API who the recipient is, for the name on the sheet and whether they can receive (T-0530). */
  resolveRecipient(): Promise<void>;
  goConfirm(): void;
  /** M15: mints the confirm key once; a second call while the sheet is open keeps it. */
  openConfirm(): string;
  closeConfirm(): void;
  /** M15: asks the server what the recipient receives; a conversion shows the amount and the rate. */
  previewSend(): Promise<void>;
  send(): Promise<void>;
  cancelHold(): Promise<void>;
  /** T-1959: the open keys, for a screen to follow. */
  asks: UnansweredAsks['store'];
  /** T-1959: a request, or a split, of this member has no answer. */
  unanswered(kind: AskKind): boolean;
  /** T-1959: what is filled in now is one of them, so a press finishes it. */
  sameAsk(kind: AskKind): boolean;
  /** T-1959, T-1967: what was answered after its screen was left and nobody has seen. A screen that asks this shows each. */
  lateWords(kind: AskKind): LateAsk[];
  /** T-1959: a screen of this kind shows the model; call the answer when it is left. */
  attach(kind: AskKind): () => void;
  /** M16. */
  request(): Promise<void>;
  /** M17. */
  setSplitTotal(v: string): void;
  addParticipant(id: string): void;
  removeParticipant(id: string): void;
  createSplit(): Promise<void>;
  /** M18. */
  payRequest(id: string): Promise<void>;
  /** T-1960: "this is another payment", for what `repeat` shows: the lists are read again, then the call is made. */
  confirmRepeat(): Promise<void>;
  /** T-1960: not to be sent. */
  keepRepeat(): void;
  declineRequest(id: string): Promise<void>;
  /** M18 (T-1750): cancel a request the member asked for; asked once in place first. */
  askCancelRequest(id: string): void;
  keepRequest(): void;
  cancelRequest(id: string): Promise<void>;
  /** M18 (T-1281): an expired request the member asked for, on the request screen again; nothing is sent from here. */
  askAgain(id: string): void;
  /** M19 (my code). */
  setQrAmount(v: string): void;
  qrPayload(): string;
  /** M19 (T-1281): reads whether a code can be scanned at all; also the retry of a read that failed. */
  loadCodeUse(): Promise<void>;
  stepUpDone(): void;
  /** T-1933: follows the per-diem service while a screen is open; call the answer when it is left. */
  diemOpen(): () => void;
  /** The member's per-diems, and whether each reaches the recipient; preselects one while nothing fixes the currency. */
  loadPerDiems(): Promise<void>;
  setSource(enrolmentId: string): void;
  diemRetry(): Promise<void>;
  diemCheck(): Promise<void>;
  diemClear(): Promise<void>;
  /** "This is another payment", for the sends shown. */
  diemConfirm(): Promise<void>;
  /** The amount step for this address, to choose what pays when the source in it cannot be used. */
  chooseSource(): void;
  /** The member dismissed the kept outcome. False: it stays shown. */
  diemDismiss(id: number): Promise<boolean>;
  /** `PerDiemSends.doubts`, for the lines of a kept outcome. */
  diemDoubts(outcome: FinalOutcome): boolean;
  diemCancel(sendId: string): Promise<void>;
  /** Reads a send again. */
  diemAsk(sendId: string): Promise<void>;
  /** A screen that read a recipient's name itself. */
  knowName(memberId: string, name: string): void;
}

/**
 * What a screen's address says of the pass: `to`, `amount`, `currency`, `note`, `flow` (T-1957) and `from`, the per-diem (T-1933).
 * The app writes its own currency into the address of every step, so it says something only beside an amount or a per-diem: a code or
 * an amount the member typed for a purse fixes it, a default does not.
 */
export function seedFromAddress(params: Readonly<Record<string, string | undefined>>): NonNullable<Parameters<typeof createPayModel>[1]> {
  return { ...(params['flow'] ? { flow: params['flow'] } : {}), ...(params['to'] ? { recipient: params['to'] } : {}), ...(params['amount'] ? { amountText: params['amount'] } : {}), ...(params['note'] ? { note: params['note'] } : {}), ...((params['currency'] === 'USD' || params['currency'] === 'ILS') && (params['amount']?.trim() || params['from']) ? { currency: params['currency'] } : {}), ...(params['from'] ? { source: params['from'] } : {}) };
}

export function createPayModel(deps: PayDeps, initial: Partial<Pick<PayState, 'recipient' | 'amountText' | 'note' | 'currency' | 'flow' | 'source'>> = {}): PayModel {
  const locale = deps.locale ?? 'en';
  const newFlow = () => {
    const id = uuidv7(deps.now());
    deps.spent?.issue(deps.me, id);
    return id;
  };
  // T-1957: an address with an amount is believed only while its pass has not left the phone.
  const openedAs = deps.spent && initial.flow !== undefined ? deps.spent.check(deps.me, initial.flow) : 'stale';
  const dropped = deps.spent !== undefined && !!initial.amountText && openedAs !== 'free';
  const store = createStore<PayState>({
    mode: 'loading',
    accounts: [],
    requests: [],
    currency: initial.source ? 'USD' : (initial.currency ?? 'ILS'),
    ...(initial.source ? { source: initial.source } : {}),
    recipient: initial.recipient ?? '',
    amountText: dropped ? '' : (initial.amountText ?? ''),
    note: dropped ? '' : (initial.note ?? ''),
    flow: initial.flow ?? newFlow(),
    unanswered: openedAs === 'unanswered',
    unchecked: openedAs === 'unreadable',
    sent: false,
    heldBack: false,
    busy: false,
    canScan: false,
    codeUse: deps.capabilities ? 'asking' : 'on',
    canPickContact: false,
    needsStepUp: false,
    previewing: false,
    canInvite: false,
    context: { enabled: false, required: false, israelConnection: '' },
    who: { enabled: false, loaded: false, name: '', collected: false, prefilled: false, organizations: { status: 'idle', items: [] } },
    split: { totalText: '', participants: [] },
    qrAmountText: '',
  });
  const fail = (e: unknown) => {
    const p = problemFor(e, locale);
    if (p === 'stepUp') return store.patch({ busy: false, needsStepUp: true });
    store.patch({ busy: false, error: p });
  };
  const asks = deps.asks ?? unansweredAsks;
  const names = deps.names ?? sharedNames;
  const refusals = createRefusals({ gate: deps.gate, router: deps.router, locale });
  /** T-2206: how many times a screen that shows this model was left. */
  let departures = 0;
  /** Taken at a press: false once the screen it was made on has been left. */
  const onScreen = (): (() => boolean) => {
    const at = departures;
    return () => at === departures;
  };
  /**
   * T-1754: the next step of a refusal that has one, for the member who pressed. False: the caller's own words go on. T-2206: with
   * the screen left (`stayed`), no other screen is opened.
   */
  const gated = (e: unknown, returnTo: () => Href, stayed: () => boolean): boolean => {
    const next = !stillMe() ? undefined : stayed() ? refusals.handle(e, returnTo()) : holdProblem(e, locale);
    if (next === undefined) return false;
    store.patch({ busy: false, error: next === 'routed' ? undefined : next });
    return true;
  };
  /** Held for the member who read it. */
  const nameKey = (id: string) => `${deps.me} ${id.trim().toLowerCase()}`;
  const gate = createAskGate(asks, () => deps.now().getTime());
  /** T-1959: the screen that shows this model was left, so an answer from here on is one the member has not seen. */
  let gone = false;
  /** T-1967: the keys whose words this screen has shown. */
  const shownWords = new Set<string>();
  const late = {
    gone: () => gone,
    word: (ending: Ending<unknown>) => ('answer' in ending ? 'made' : errorIs(ending.error, { code: 'IDEMPOTENCY_CONFLICT' }) ? 'conflict' : NOTHING_MADE),
  };

  // T-1967: what was read about a recipient or a preview belongs to the question it was asked for, and to the newest asking of it.
  const stillMe = () => (deps.member?.() ?? deps.me) === deps.me;
  let nameAsk = 0;
  let namedFor: string | undefined;
  let previewAsk = 0;
  let sheetNo = 0;
  let previewFor: string | undefined;
  const previewQuestion = (s: PayState): string | undefined => {
    const r = parseAmount(s.amountText, s.currency);
    return 'problem' in r ? undefined : JSON.stringify([s.recipient.trim(), r.amount.minor.toString(), r.amount.currency]);
  };
  store.subscribe(() => {
    const s = store.get();
    if (s.recipientName !== undefined && s.recipient.trim() !== namedFor) store.patch({ recipientName: undefined });
    if (store.get().preview !== undefined && previewQuestion(s) !== previewFor) store.patch({ preview: undefined });
  });
  /** The open sheet has asked for a preview, and the words of a refusal of it, to take back if it is asked again. */
  let previewAsked = false;
  let previewError: Problem | undefined;
  /** The number an invitation was last sent to, for a lookup of it that answers later. */
  let invited: string | undefined;
  // The newest read of each list is the one kept.
  let accountsRead = 0;
  let requestsRead = 0;
  /** What makes two presses the same request, or the same split; undefined while the fields cannot be sent. */
  const askOf: Record<AskKind, (s: PayState) => Ask | undefined> = {
    request: (s) => {
      const r = parseAmount(s.amountText, s.currency);
      return 'problem' in r ? undefined : { member: deps.me, kind: 'request', intent: [s.recipient.trim().toLowerCase(), r.amount.minor.toString(), r.amount.currency, s.note] };
    },
    split: (s) => {
      const r = parseAmount(s.split.totalText, s.currency);
      // The people in any order are the same split.
      const people = s.split.participants.map((p) => p.toLowerCase()).sort();
      return 'problem' in r || people.length === 0 ? undefined : { member: deps.me, kind: 'split', intent: [r.amount.minor.toString(), r.amount.currency, people.join(' '), s.note] };
    },
  };
  /** False: this press makes no call. */
  const mayAsk = (ask: Ask): boolean => {
    if (asks.full(ask)) return store.patch({ error: { key: 'pay.ask.full' }, notice: undefined }), false;
    if (!gate.press(ask)) return store.patch({ heldBack: true, notice: undefined }), false;
    return true;
  };
  /** T-1959: with the key still open the screen's own line says what to do, so no other error goes beside it. */
  const askFailed = (e: unknown) => {
    if (!madeNothing(e)) return store.patch({ busy: false, error: undefined });
    if (errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' })) return store.patch({ busy: false, error: { key: 'pay.ask.conflict' } });
    fail(e);
  };
  const handoff = deps.whoHandoff ?? sharedWhoHandoff;
  /** Keeps what the `who` step holds for the next screen and for going back; only while the wizard is on. */
  const remember = (done: boolean) => {
    const s = store.get();
    if (!s.who.enabled) return;
    handoff.write({ me: deps.me, recipient: s.recipient.trim(), name: s.who.name, category: s.context.category, israelConnection: s.context.israelConnection, basis: s.who.basis, organizationId: s.who.organizationId, problem: s.who.problem, done });
  };
  /** An edit reopens the step: the confirm sheet asks again until Next. */
  const edited = (step: WhoStep) => {
    if (!store.get().who.enabled) return;
    store.set((s) => ({ ...s, who: { ...s.who, collected: false, ...(s.who.problem === step ? { problem: undefined } : {}) } }));
    remember(false);
  };
  const clear = () => store.patch({ error: undefined, notice: undefined });

  // T-1392: send again. The answer is held for one recipient only, in memory, and each field is applied once, only to an empty field the
  // sender has not touched; the prefill never marks a step collected and sends nothing. It does not write the handoff itself, but T-1186's
  // single-organization preselect calls `remember`, so prefilled values can reach the handoff that way; they stay `done: false`, and nothing sends without Next.
  type PrefillField = 'name' | 'category' | 'connection' | 'basis' | 'organization';
  let askedFor: string | undefined;
  let answer: LastRecipientContext | undefined;
  const touched = new Set<PrefillField>();
  const applied = new Set<PrefillField>();
  const touch = (f: PrefillField) => void touched.add(f);
  const applyPrefill = () => {
    if (!answer) return;
    const a = answer;
    store.set((s) => {
      if (s.recipient.trim() !== askedFor) return s;
      const free = (f: PrefillField, empty: boolean) => empty && !touched.has(f) && !applied.has(f);
      let who = s.who;
      let context = s.context;
      const take = (f: PrefillField) => void applied.add(f);
      if (typeof a.recipientName === 'string' && a.recipientName.trim() !== '' && cleanText(a.recipientName) === a.recipientName && chars(a.recipientName) <= WHO_NAME_MAX && free('name', who.name === '')) {
        who = { ...who, name: a.recipientName };
        take('name');
      }
      if (a.category !== undefined && CONTEXT_CATEGORIES.includes(a.category) && free('category', context.category === undefined)) {
        context = { ...context, category: a.category };
        take('category');
      }
      if (typeof a.israelConnection === 'string' && a.israelConnection.trim() !== '' && cleanText(a.israelConnection) === a.israelConnection && chars(a.israelConnection) <= CONTEXT_CONNECTION_MAX && free('connection', context.israelConnection === '')) {
        context = { ...context, israelConnection: a.israelConnection };
        take('connection');
      }
      if (a.qualificationBasis !== undefined && QUALIFICATION_BASES.includes(a.qualificationBasis) && free('basis', who.basis === undefined)) {
        who = { ...who, basis: a.qualificationBasis };
        take('basis');
      }
      const orgId = a.organizationId;
      if (typeof orgId === 'string' && who.organizations.status === 'ready' && who.organizations.items.some((o) => o.id === orgId) && free('organization', who.organizationId === undefined)) {
        who = { ...who, organizationId: orgId };
        take('organization');
      }
      if (who === s.who && context === s.context) return s;
      return { ...s, context, who: { ...who, prefilled: true } };
    });
  };
  /** The recipient changed: what was prefilled and not edited goes, the held answer goes, and the next ask is for the new recipient. */
  const dropPrefill = () => {
    const mine = new Set(applied);
    const edits = new Set(touched);
    askedFor = undefined;
    answer = undefined;
    applied.clear();
    store.set((s) => ({
      ...s,
      context: { ...s.context, ...(mine.has('category') && !edits.has('category') ? { category: undefined } : {}), ...(mine.has('connection') && !edits.has('connection') ? { israelConnection: '' } : {}) },
      who: { ...s.who, prefilled: false, ...(mine.has('name') && !edits.has('name') ? { name: '' } : {}), ...(mine.has('basis') && !edits.has('basis') ? { basis: undefined } : {}), ...(mine.has('organization') && !edits.has('organization') ? { organizationId: undefined } : {}) },
    }));
  };
  store.subscribe(() => {
    if (askedFor !== undefined && store.get().recipient.trim() !== askedFor) dropPrefill();
  });
  const amountOrProblem = (): Money | undefined => {
    const s = store.get();
    const r = parseAmount(s.amountText, s.currency);
    if ('problem' in r) {
      store.patch({ error: { key: r.problem } });
      return undefined;
    }
    const avail = available(s.accounts, s.currency);
    // T-1933: the app has no balance of a per-diem, so nothing is compared.
    if (s.mode === 'ready' && !fromPerDiem(s) && r.amount.minor > avail.minor) {
      store.patch({ error: { key: 'pay.amount.insufficient', vars: { available: format(avail, intlLocale(locale)) } } });
      return undefined;
    }
    return r.amount;
  };
  const recipientOk = (): boolean => {
    const v = store.get().recipient.trim();
    if (!isMemberId(v)) return void store.patch({ error: { key: 'pay.recipient.invalid' } }), false;
    if (v === deps.me) return void store.patch({ error: { key: 'pay.recipient.self' } }), false;
    return true;
  };
  const flowParams = () => {
    const s = store.get();
    return { to: s.recipient.trim(), amount: s.amountText, currency: s.currency, ...(s.note ? { note: s.note } : {}), ...(fromPerDiem(s) ? { from: s.source! } : {}), ...(deps.spent ? { flow: s.flow } : {}) };
  };

  // T-1957. The id stays while nothing of the pass has left, so an earlier address of the same pass is spent along with it.
  /** The ids this model marked, and those of them whose outcome it does not know: only it may send under them again. */
  const marked = new Set<string>();
  const unknown = new Set<string>();
  const renew = () => {
    if (deps.spent && deps.spent.check(deps.me, store.get().flow) !== 'free') store.patch({ flow: newFlow() });
  };
  const leaving = (): string => {
    const { flow } = store.get();
    deps.spent?.mark(deps.me, flow);
    marked.add(flow);
    return flow;
  };
  const answered = (flow: string) => {
    unknown.delete(flow);
    deps.spent?.answered(deps.me, flow);
  };
  /** Nothing of the pass is out: this model is checked again like any other before it sends under the id. */
  const release = (flow: string) => {
    unknown.delete(flow);
    marked.delete(flow);
    deps.spent?.release(deps.me, flow);
  };
  /** T-1957: this pass has left from somewhere else. The sheet is emptied, and sends nothing. */
  const paidElsewhere = (): boolean => {
    const { flow } = store.get();
    const elsewhere = marked.has(flow) ? undefined : deps.spent?.check(deps.me, flow);
    if (elsewhere !== 'answered' && elsewhere !== 'unanswered') return false;
    store.patch({ amountText: '', note: '', unanswered: elsewhere === 'unanswered', error: undefined });
    return true;
  };
  /** A refusal takes the id off, unless an earlier try under it got no answer: the refusal says nothing about that one. */
  const failed = (flow: string, e: unknown): boolean => {
    if ((noStepUp(e) || refused(e)) && !unknown.has(flow)) {
      release(flow);
      return true;
    }
    unknown.add(flow);
    return false;
  };
  /** Where M13 goes on: the `who` step while the wizard is on (asked once), else M14 as ever. */
  const afterRecipient = async (): Promise<'/pay/who' | '/pay/amount'> => {
    if (!store.get().who.loaded) await model.loadContext();
    return store.get().who.enabled ? '/pay/who' : '/pay/amount';
  };
  // A currency fixed by a code, the member's tap or an amount typed for it is kept; otherwise M14 picks a purse with money.
  let pinned = initial.currency !== undefined || initial.source !== undefined;
  /** The member typed the figure here: by itself it fixes no source, and its currency never changes under it. */
  let figureTyped = false;
  /** A purse send or a paid request: not made while a per-diem key of this member is open. */
  /** `paying` while the call is out: it has no time limit, and a passkey sheet may never come back. */
  const guarded = <T>(call: () => Promise<T>): Promise<T> => (deps.perDiem ? deps.perDiem.sends.pass(() => (store.patch({ paying: true }), call())).finally(() => store.patch({ paying: false })) : call());
  /** Why a purse send or a paid request was not made: another tab's press is over in a moment, a key or an answer waits for the member. */
  const blockedBy = (e: SendBlocked): Problem => ({ key: e.why === 'busy' ? 'pay.perDiem.busy' : e.why === 'signed_out' ? 'pay.perDiem.signedOut' : 'pay.perDiem.blocked' });
  const refreshRequests = async () => {
    const mine = ++requestsRead;
    const { items } = await deps.pay.listRequests();
    if (mine === requestsRead && stillMe()) store.patch({ requests: [...items] });
  };

  /** T-1281: a 409 about a request. The list says whether it is still open; unread, only a refusal that names its state does. */
  const afterConflict = async (id: string, e: unknown, stillOpen: Problem): Promise<void> => {
    const read = await refreshRequests().then(
      () => true,
      () => false,
    );
    const open = read ? store.get().requests.some((r) => r.id === id && r.status === 'open') : problemOf(e)?.['requestStatus'] === undefined;
    // Its card says the payment is on its way.
    store.patch({ busy: false, error: beingPaid(id) ? undefined : open ? stillOpen : { key: 'pay.inbox.gone' } });
  };
  const beingPaid = (id: string) => store.get().requests.some((r) => r.id === id && onItsWay(r));

  /** An open request the member asked for: the only kind they can cancel. */
  const cancellable = (id: string) => store.get().requests.some((r) => r.id === id && r.requesterPartyId === deps.me && r.status === 'open');

  // T-1921: what was asked for before the member moved on is dropped when it answers. A lookup is superseded by
  // another Continue, a scan or pick press, an edit of the recipient, or leaving the screen; an open scanner or
  // picker only by leaving.
  let lookup = 0;
  let visit = 0;
  /** The amount in the state came from a pay code, so it belongs to that code's member. */
  let amountFromCode = false;

  /** One scan or pick at a time: a press while either is open starts nothing. */
  let opened = false;
  const oneAtATime = async (run: () => Promise<void>): Promise<void> => {
    if (opened) return;
    opened = true;
    try {
      await run();
    } finally {
      opened = false;
    }
  };

  /** `quiet`: a refusal adds no words, as beside the words of a send. */
  const askPreview = async (quiet = false): Promise<void> => {
    const s = store.get();
    const parsed = parseAmount(s.amountText, s.currency);
    const asked = previewQuestion(s);
    if (fromPerDiem(s) || !isMemberId(s.recipient.trim()) || 'problem' in parsed || asked === undefined) return;
    const n = ++previewAsk;
    previewAsked = true;
    const mine = () => stillMe() && store.get().flow === s.flow && previewQuestion(store.get()) === asked;
    store.patch({ previewing: true });
    try {
      const preview = await deps.pay.preview({ toPartyId: s.recipient.trim(), amount: toWire(parsed.amount) });
      // Only the newest asking ends the wait.
      if (n !== previewAsk) return;
      if (!mine()) return store.patch({ previewing: false });
      previewFor = asked;
      store.patch({ previewing: false, preview });
    } catch (e) {
      if (n !== previewAsk) return;
      if (!mine()) return store.patch({ previewing: false });
      if (quiet || store.get().result !== undefined) return store.patch({ previewing: false });
      // The send would meet the same refusal: say it now rather than after the passkey.
      const next = refusals.handle(e, href('/pay/confirm', flowParams()));
      if (next === 'routed') return store.patch({ previewing: false, error: undefined });
      const p = next ?? problemFor(e, locale);
      previewError = p === 'stepUp' ? undefined : p;
      store.patch({ previewing: false, preview: undefined, ...(previewError ? { error: previewError } : {}) });
    }
  };

  // T-1933: the per-diem source. What is heard about a send is kept by the service; the model adds only what it does not hold.
  let perDiemRead = 0;
  /** The enrolment each send this model started came from. */
  const sentFrom = new Map<string, string>();
  const cancelKeys = new Map<string, string>();
  /** The reads of sends, numbered as they are asked: an older answer never replaces a newer one. */
  let sendRead = 0;
  const shownRead = new Map<string, number>();
  /** What "this is another payment" goes on with, and the ids already confirmed. */
  let goOn: ((seen: readonly string[]) => Promise<void>) | undefined;
  /** `goOn` sends a payment; otherwise it clears the record. */
  let goOnPays = false;
  let seen: string[] = [];

  type Press = 'send' | 'retry' | 'check' | 'clear';
  /**
   * The passes a settled key answers for, when this press says which. A send and "Try again" carry the one intent this run holds; a
   * check names no key, so it speaks for them only once no key is left open. Answers whether this screen's own send is what was settled.
   */
  const settled = (o: FinalOutcome, how: Press, sends: PerDiemSends): boolean => {
    const s = store.get();
    const out = passesOf(sends, deps.me);
    const closed = sends.refresh().state !== 'locked';
    const mine = how === 'send' || (!!s.diemOut && (how === 'retry' || (closed && !out.unsure)));
    if (how !== 'send' && how !== 'retry' && !closed) {
      out.unsure = true;
      return mine;
    }
    for (const f of out.flows) (o.kind === 'nothing_sent' && !out.unsure ? release : answered)(f);
    // A pass of an earlier run: only the address of a per-diem sheet still names it, and which key was its own is not known, so it
    // is never released.
    const earlier = openedAs === 'unanswered' && fromPerDiem(s) && !out.flows.has(s.flow);
    if (earlier) answered(s.flow);
    if (earlier || out.flows.has(s.flow)) store.patch({ unanswered: false });
    out.flows.clear();
    // With its pass: a later check may be of a key this run never sent.
    out.amount = undefined;
    out.unsure = false;
    return mine;
  };

  /** T-1754: a per-diem answer that says a consent is owed goes to the consent screen: from the sheet that sent, or from pay home. */
  const consentOwed = (problem: ApiProblem, how: Press, stayed: () => boolean): boolean => stayed() && stillMe() && refusals.handle(new ApiError(problem.status, problem), how === 'send' ? href('/pay/confirm', flowParams()) : '/pay') === 'routed';

  /** `flow` and `amount`: the pass a press of send marked, and what it sends; the other presses have neither. */
  const heard = (o: SendOutcome, how: Press, sends: PerDiemSends, stayed: () => boolean, flow?: string, amount?: MoneyWire) => {
    if (o.kind === 'sent' || o.kind === 'nothing_sent' || o.kind === 'one_settled' || o.kind === 'look') {
      // Noted before anything is redrawn. A check that leaves a key open does not say which payment it settled.
      const out = passesOf(sends, deps.me);
      const of = how === 'send' ? amount : how === 'retry' || (sends.refresh().state !== 'locked' && !out.unsure) ? out.amount : undefined;
      if (of) amounts.set(o, of);
    }
    /** Nothing of this press left the device. */
    const free = () => void (flow !== undefined && release(flow));
    const said = (key: CopyKey) => (free(), store.patch({ busy: false, diemSaid: { key } }));
    switch (o.kind) {
      case 'sent':
      case 'look':
      case 'one_settled': {
        if (flow !== undefined) answered(flow);
        // An older send's answer changes nothing of this sheet: its payment is still unsent.
        if (!settled(o, how, sends)) return store.patch({ busy: false });
        if (o.kind === 'sent') handoff.clear();
        return store.patch({ busy: false, diemOver: true, diemOut: false, diemMine: o });
      }
      case 'nothing_sent': {
        free();
        if (!settled(o, how, sends)) return store.patch({ busy: false });
        store.patch({ busy: false, diemOver: false, diemOut: false, diemMine: o });
        if (o.problem && consentOwed(o.problem, how, stayed)) {
          // Nothing was sent and the consent screen is the next step. Advice to look at the activity first stays for the member.
          const lock = sends.store.get();
          const kept = lock.state === 'signed_out' ? undefined : lock.kept;
          if (!o.lookFirst && kept?.outcome === o) void model.diemDismiss(kept.id);
          return;
        }
        // A refused field of the context is the member's to fill, as on a purse send.
        const field = o.problem?.['field'];
        if (typeof field !== 'string' || !field.startsWith('recipientContext')) return;
        const s = store.get();
        if (s.who.collected) {
          store.set((cur) => ({ ...cur, error: { key: 'pay.who.refused' }, who: { ...cur.who, problem: STEP_OF_FIELD[field] } }));
          return remember(true);
        }
        const problem: ContextField = field === 'recipientContext.israelConnection' ? 'israelConnection' : 'category';
        return store.set((cur) => ({ ...cur, context: { ...cur.context, enabled: true, required: cur.context.required || field === 'recipientContext', problem } }));
      }
      case 'no_answer':
      case 'refused': {
        const words = o.kind === 'refused' && !consentOwed(o.problem, how, stayed) ? { diemSaid: diemProblem(o.problem, locale) } : {};
        if (how !== 'send' || flow === undefined) return store.patch({ busy: false, ...words });
        const out = passesOf(sends, deps.me);
        out.flows.add(flow);
        out.amount = amount;
        return store.patch({ busy: false, diemOver: true, diemOut: true, ...words });
      }
      case 'confirm':
        free();
        return store.patch({ busy: false, diemOthers: o.sends });
      case 'wait':
        return said('pay.perDiem.wait');
      case 'check_failed':
        return said('pay.perDiem.checkFailed');
      case 'no_locks':
        return said('pay.perDiem.noLocks');
      case 'busy':
        return said('pay.perDiem.busy');
      case 'cleared':
        return said('pay.perDiem.cleared');
      case 'signed_out':
        return said('pay.perDiem.signedOut');
      default:
        // `locked`, `unreadable`, `unwritable` and `unseen` are on the screen from the service's state.
        free();
        return store.patch({ busy: false });
    }
  };

  const diemPress = async (how: Press, call: (sends: PerDiemSends) => Promise<SendOutcome>, flow?: string, amount?: MoneyWire): Promise<void> => {
    if (!deps.perDiem) return;
    const { sends } = deps.perDiem;
    store.patch({ busy: true, error: undefined, notice: undefined, diemSaid: undefined, diemOthers: undefined });
    const stayed = onScreen();
    try {
      heard(await call(sends), how, sends, stayed, flow, amount);
    } catch (e) {
      fail(e);
    }
  };

  // T-1960. A confirmation is for one payment (a request, or a sheet's key, with its person and amount): the sends and the unread
  // lists shown. It holds only along that payment's own presses. Another payment's press, a call going out and "Don't send" drop
  // it, since what could not be read may by then hold a newer payment.
  let confirmed: { payment: string; seen: Set<string> } | undefined;
  /** The payments a press of which made no call because a list could not be read. */
  const failedOnce = new Set<string>();
  const forget = () => {
    confirmed = undefined;
    failedOnce.clear();
  };
  /** The keys of purse sends, and of paid requests, whose call has no answer: a press under one again is a retry. */
  const unansweredSends = new Set<string>();
  let asking: { payment: string; repeat: Repeat; press: () => Promise<void> } | undefined;
  const dropRepeat = () => {
    asking = undefined;
    store.patch({ repeat: undefined });
  };

  /**
   * True: the call may be made now. Otherwise the screen says why not: it asks (`repeat`), and `press` goes on once confirmed, or
   * the lists could not be checked. `left`: the screen this was pressed on is gone.
   */
  const maySend = async (p: { key: string; to: string; amount: MoneyWire; name?: string | undefined; perDiem?: boolean; left: () => boolean; press: () => Promise<void> }): Promise<boolean> => {
    if (!deps.recent) return true;
    const payment = `${p.key} ${p.to.toLowerCase()} ${p.amount.minor} ${p.amount.currency}`;
    if (confirmed?.payment !== payment) confirmed = undefined;
    asking = undefined;
    store.patch({ busy: true, repeat: undefined, error: undefined, notice: undefined, diemSaid: undefined, diemOthers: undefined });
    const found = await readRecentSends(deps.recent, { toPartyId: p.to, amount: p.amount });
    const no = (patch: Partial<PayState> = {}) => (store.patch({ busy: false, ...patch }), false);
    if (p.left() || !stillMe()) return no();
    if (found.unread.length) {
      // A per-diem send does not start without every list. Another payment makes no call the first time, and is asked after that.
      if (p.perDiem) return no({ diemSaid: { key: 'pay.perDiem.checkFailed' } });
      if (!failedOnce.has(payment)) return failedOnce.add(payment), no({ error: { key: 'pay.repeat.tryAgain' } });
    }
    const seen = confirmed?.seen;
    if (found.sends.some((x) => !seen?.has(x.id)) || found.unread.some((u) => !seen?.has(unreadKey(u)))) {
      asking = { payment, press: p.press, repeat: { ...(p.name ? { to: p.name } : {}), amount: p.amount, sends: found.sends, unread: found.unread } };
      return no({ repeat: asking.repeat });
    }
    store.patch({ busy: false });
    return true;
  };

  const sendFromPerDiem = (enrolmentId: string, body: Parameters<PerDiemSends['send']>[0]['body']): Promise<void> => {
    goOnPays = true;
    goOn = async (confirmed) => {
      // With a key open the service retries it or refuses: neither is a new send.
      if (deps.recent && deps.perDiem && deps.perDiem.sends.refresh().state !== 'locked') {
        const sheet = sheetNo;
        if (!(await maySend({ key: store.get().confirmKey ?? store.get().flow, to: body.toPartyId, amount: body.amount as MoneyWire, name: store.get().recipientName, perDiem: true, left: () => sheet !== sheetNo, press: () => model.send() }))) return;
        if (paidElsewhere()) return;
      }
      const flow = leaving();
      await diemPress('send', async (sends) => {
        const o = await sends.send({ enrolmentId, body }, confirmed);
        // The service may answer with a question of its own and no call: the confirmation is kept for that.
        if (o.kind !== 'confirm') forget();
        if (o.kind === 'sent') sentFrom.set(o.send.id, enrolmentId);
        return o;
      }, flow, body.amount as MoneyWire);
    };
    return goOn(seen);
  };

  /** The enrolment of a send this screen may not have started: the one whose read answers. */
  const enrolmentOf = async (sendId: string): Promise<string | undefined> => {
    const known = sentFrom.get(sendId);
    if (known || !deps.perDiem) return known;
    for (const { enrolmentId } of (await deps.perDiem.api.list()).items) {
      if (await deps.perDiem.api.getSend(enrolmentId, sendId).then(() => true, () => false)) {
        sentFrom.set(sendId, enrolmentId);
        return enrolmentId;
      }
    }
    return undefined;
  };
  const showSend = (send: PerDiemSend, asked: number) => {
    if (asked < (shownRead.get(send.id) ?? 0)) return;
    shownRead.set(send.id, asked);
    store.set((s) => ({ ...s, diemNow: { ...s.diemNow, [send.id]: send } }));
  };
  /** The answer of a press: the screen is free again. */
  const sendNow = (send: PerDiemSend, asked = ++sendRead) => {
    showSend(send, asked);
    store.patch({ busy: false });
  };

  const model: PayModel = {
    store,
    diemOpen() {
      const sends = deps.perDiem?.sends;
      if (!sends) return () => undefined;
      const copy = () => store.patch({ lock: sends.store.get() });
      const off = sends.store.subscribe(copy);
      sends.refresh();
      copy();
      return () => {
        departures++;
        off();
      };
    },
    async loadPerDiems() {
      if (!deps.perDiem) return;
      const { api } = deps.perDiem;
      const mine = ++perDiemRead;
      const to = store.get().recipient.trim();
      const current = () => mine === perDiemRead && stillMe() && store.get().recipient.trim() === to;
      store.patch({ perDiemList: 'loading' });
      let items: readonly MyPerDiem[];
      try {
        items = (await api.list()).items;
      } catch {
        if (current()) store.patch({ perDiemList: 'failed', perDiems: [] });
        return;
      }
      if (!current()) return;
      store.patch({ perDiemList: 'ready', perDiems: items.map((i) => ({ enrolmentId: i.enrolmentId, institutionName: i.institutionName, reach: 'asking' })) });
      if (!items.length || !isMemberId(to)) return;
      await Promise.all(
        items.map(async ({ enrolmentId }) => {
          const reach = await api.resolveRecipient(enrolmentId, { memberId: to }).then(
            () => 'yes' as const,
            (e: unknown) => (errorIs(e, { code: 'NOT_FOUND' }) ? ('no' as const) : ('failed' as const)),
          );
          if (current()) store.set((s) => ({ ...s, perDiems: s.perDiems?.map((r) => (r.enrolmentId === enrolmentId ? { ...r, reach } : r)) }));
        }),
      );
      const s = store.get();
      if (!current() || s.source !== undefined) return;
      const figure = s.amountText.trim() !== '';
      // A currency a code or a tap has fixed is kept, and so is that of an amount the address came with.
      if (pinned || (figure && !figureTyped)) return store.patch({ source: 'purse' });
      const first = s.perDiems?.find((r) => r.reach === 'yes');
      // A figure typed under another currency's sign waits for the member's tap.
      if (first && (!figure || s.currency === 'USD')) model.setSource(first.enrolmentId);
    },
    setSource(enrolmentId) {
      const s = store.get();
      if (s.busy || !s.perDiems?.some((r) => r.enrolmentId === enrolmentId && r.reach === 'yes')) return;
      pinned = true;
      store.patch({ source: enrolmentId, currency: 'USD', error: undefined, preview: undefined });
    },
    chooseSource: () => deps.router.push(href('/pay/amount', flowParams())),
    diemRetry: () => diemPress('retry', (sends) => sends.retry()),
    diemCheck: () => diemPress('check', (sends) => sends.checkAndStop()),
    diemClear() {
      goOnPays = false;
      goOn = (confirmed) => diemPress('clear', (sends) => sends.clearUnreadable(confirmed));
      return goOn(seen);
    },
    async diemConfirm() {
      const others = store.get().diemOthers;
      if (!others || !goOn || store.get().busy) return;
      if (goOnPays && paidElsewhere()) return store.patch({ diemOthers: undefined });
      seen = [...seen, ...others.map((x) => x.id)];
      await goOn(seen);
    },
    async diemDismiss(id) {
      const taken = (await deps.perDiem?.sends.acknowledge(id)) ?? false;
      store.patch({ diemSaid: taken ? undefined : { key: 'pay.perDiem.dismissBusy' } });
      return taken;
    },
    diemDoubts: (outcome) => deps.perDiem?.sends.doubts(outcome) ?? true,
    async diemCancel(sendId) {
      if (!deps.perDiem || store.get().busy) return;
      const { api } = deps.perDiem;
      store.patch({ busy: true, diemSaid: undefined });
      let enrolmentId: string | undefined;
      try {
        enrolmentId = await enrolmentOf(sendId);
        if (!enrolmentId) return store.patch({ busy: false, diemSaid: { key: 'pay.perDiem.cancelFailed' } });
        const key = cancelKeys.get(sendId) ?? deps.newKey();
        cancelKeys.set(sendId, key);
        sendNow(await api.cancelSend(enrolmentId, sendId, key));
      } catch (e) {
        // No longer held: the send says what it is now.
        const asked = ++sendRead;
        const now = errorIs(e, { status: 409 }) && enrolmentId ? await api.getSend(enrolmentId, sendId).catch(() => undefined) : undefined;
        if (now) return sendNow(now, asked);
        store.patch({ busy: false, diemSaid: { key: 'pay.perDiem.cancelFailed' } });
      }
    },
    async diemAsk(sendId) {
      if (!deps.perDiem) return;
      try {
        const enrolmentId = await enrolmentOf(sendId);
        if (!enrolmentId) return;
        const asked = ++sendRead;
        showSend(await deps.perDiem.api.getSend(enrolmentId, sendId), asked);
      } catch {
        // Quiet: what is shown stays.
      }
    },
    async loadOffers() {
      if (!deps.capabilities || (!deps.camera && !deps.contacts)) return;
      // A read that fails answers no features: neither button.
      const features: Readonly<Record<string, boolean>> = await deps.capabilities().then((c) => c.features, () => ({}));
      store.patch({ canScan: deps.camera !== undefined && features[SCAN_FLAG] === true, canPickContact: deps.contacts !== undefined && features[PICK_FLAG] === true });
    },
    async load() {
      store.patch({ mode: 'loading', error: undefined });
      const mine = ++accountsRead;
      const mineRequests = ++requestsRead;
      try {
        const [accounts, requests] = await Promise.all([deps.pay.listAccounts(), deps.pay.listRequests()]);
        if (mine !== accountsRead || !stillMe()) return;
        const s = store.get();
        const typed = parseAmount(s.amountText, s.currency);
        const currency = pinned || (figureTyped && s.amountText.trim()) ? s.currency : defaultPurse(accounts.items, s.currency, 'amount' in typed ? typed.amount.minor : 1n);
        // A preview asked for the other purse is asked again for this one.
        const again = currency !== s.currency && previewAsked && s.result === undefined;
        store.patch({ mode: 'ready', accounts: [...accounts.items], ...(mineRequests === requestsRead ? { requests: [...requests.items] } : {}), currency, ...(again && previewError !== undefined && s.error === previewError ? { error: undefined } : {}) });
        if (again) void model.previewSend();
      } catch (e) {
        if (mine !== accountsRead || !stillMe()) return;
        store.patch({ mode: 'error', error: problemFor(e, locale) === 'stepUp' ? { key: 'common.error.generic' } : (problemFor(e, locale) as Problem) });
      }
    },
    setCurrency(c) {
      pinned = true;
      store.patch({ currency: c, ...(deps.perDiem ? { source: 'purse' } : {}), heldBack: false, error: undefined, preview: undefined });
    },
    setRecipient(v) {
      lookup++;
      renew();
      store.patch({ recipient: v, sent: false, heldBack: false, error: undefined, canInvite: false, ...(amountFromCode ? { amountText: '' } : {}) });
      amountFromCode = false;
    },
    leave() {
      lookup++;
      visit++;
      departures++;
    },
    setAmount(v) {
      amountFromCode = false;
      figureTyped = true;
      renew();
      store.patch({ amountText: v, sent: false, heldBack: false, unanswered: false, unchecked: false, error: undefined });
    },
    setNote(v) {
      store.patch({ note: v.slice(0, NOTE_MAX), heldBack: false, error: undefined });
    },
    async loadContext() {
      if (!deps.capabilities) return;
      try {
        const caps = await deps.capabilities();
        const contextOn = caps.features[CONTEXT_FLAG] === true;
        const wizard = contextOn && caps.features[WHO_FLAG] === true;
        const kept = wizard ? handoff.read(deps.me, store.get().recipient.trim()) : undefined;
        store.set((s) => {
          const fresh = s.who.name === '' && s.context.category === undefined && s.context.israelConnection === '' && s.who.basis === undefined && s.who.organizationId === undefined;
          const restore = kept && fresh ? { who: { ...s.who, name: kept.name, collected: kept.done, basis: kept.basis, organizationId: kept.organizationId, problem: kept.problem }, context: { ...s.context, category: kept.category, israelConnection: kept.israelConnection } } : {};
          return { ...s, context: { ...s.context, ...restore.context, enabled: contextOn }, who: { ...s.who, ...restore.who, enabled: wizard, loaded: true } };
        });
      } catch {
        // No signal, no step: a send is never blocked by an optional question.
      }
    },
    setWhoName(v) {
      touch('name');
      store.set((s) => ({ ...s, error: undefined, who: { ...s.who, name: capText(v, WHO_NAME_MAX) } }));
      edited('name');
    },
    backToWho() {
      // Leaving to fix it: the refusal has been read.
      const lock = store.get().lock;
      const kept = lock && lock.state !== 'signed_out' ? lock.kept : undefined;
      if (kept?.outcome.kind === 'nothing_sent' && kept.outcome === store.get().diemMine) void model.diemDismiss(kept.id);
      deps.router.push(href('/pay/who', flowParams()));
    },
    setQualificationBasis(b) {
      if (!QUALIFICATION_BASES.includes(b)) return;
      touch('basis');
      store.set((s) => ({ ...s, error: undefined, who: { ...s.who, basis: b } }));
      edited('basis');
    },
    async loadLastContext() {
      const s = store.get();
      const to = s.recipient.trim();
      // Fresh: nothing restored or kept from elsewhere. A field is empty or the sender's own (typed or chosen in this model); T-1186's preselected
      // only organization is not theirs and agrees with any answer. Each field is still guarded on its own when the answer is applied.
      const fresh = (s.who.name === '' || touched.has('name')) && (s.context.category === undefined || touched.has('category')) && (s.context.israelConnection === '' || touched.has('connection')) && (s.who.basis === undefined || touched.has('basis'));
      if (!s.who.enabled || !deps.pay.lastRecipientContext || !isMemberId(to) || to === deps.me || askedFor === to || handoff.read(deps.me, to) || !fresh) return;
      askedFor = to;
      let got: LastRecipientAnswer;
      try {
        got = await deps.pay.lastRecipientContext(to);
      } catch {
        // Quiet: a 404, an error or no network leaves the form exactly as on a first send; no notice and no retry.
        return;
      }
      if (askedFor !== to || got.partyId !== to || store.get().recipient.trim() !== to || !stillMe()) return;
      answer = got.context;
      applyPrefill();
    },
    async loadOrganizations() {
      const before = store.get().who;
      if (!before.enabled || before.organizations.status === 'loading') return;
      store.set((s) => ({ ...s, who: { ...s.who, organizations: { status: 'loading', items: [] } } }));
      let items: SendOrganization[];
      try {
        items = (await deps.pay.organizations()).items.map((o) => ({ id: o.id, name: o.name }));
      } catch {
        // FEATURE_OFF or the network: a visible state with a Retry (the sender's tap, never a loop of ours); nothing is sent without an organization.
        return store.set((s) => ({ ...s, who: { ...s.who, organizations: { status: 'failed', items: [] } } }));
      }
      // Read for another member: nothing of it is kept, on the screen or for the next one.
      if (!stillMe()) return store.set((s) => ({ ...s, who: { ...s.who, organizations: { status: 'idle', items: [] } } }));
      // The only organization is preselected (and still shown); a kept choice that is no longer listed is dropped and asked again.
      const kept = store.get().who.organizationId;
      const chosen = kept !== undefined && items.some((o) => o.id === kept) ? kept : items.length === 1 ? items[0]!.id : undefined;
      store.set((s) => ({ ...s, who: { ...s.who, organizationId: chosen, organizations: { status: 'ready', items } } }));
      if (chosen !== kept) edited('organization');
      applyPrefill();
    },
    setOrganization(id) {
      if (!store.get().who.organizations.items.some((o) => o.id === id)) return;
      touch('organization');
      store.set((s) => ({ ...s, error: undefined, who: { ...s.who, organizationId: id } }));
      edited('organization');
    },
    goWhoNext() {
      clear();
      const s = store.get();
      if (!s.who.enabled || !whoStepsOf(s).every((x) => x.valid) || !recipientOk()) return;
      store.set((cur) => ({ ...cur, who: { ...cur.who, collected: true } }));
      remember(true);
      deps.router.push(href('/pay/amount', flowParams()));
    },
    setContextCategory(c) {
      touch('category');
      store.set((s) => ({ ...s, error: undefined, context: { ...s.context, category: c, problem: undefined } }));
      edited('category');
    },
    setContextConnection(v) {
      touch('connection');
      store.set((s) => ({ ...s, error: undefined, context: { ...s.context, israelConnection: capText(v, CONTEXT_CONNECTION_MAX), problem: undefined } }));
      edited('connection');
    },
    contextCount: () => chars(store.get().context.israelConnection),
    pickContact: () =>
      oneAtATime(async () => {
        clear();
        lookup++;
        const here = visit;
        const picker = deps.contacts;
        const unavailable = { status: 'unavailable' as const };
        const r = picker ? await picker.pickOne().catch(() => unavailable) : unavailable;
        if (here !== visit) return;
        if (r.status === 'denied') return store.patch({ error: { key: 'pay.recipient.contactsDenied' } });
        if (r.status === 'unavailable') return store.patch({ error: { key: 'pay.recipient.contactsUnavailable' } });
        if (r.status === 'cancelled') return;
        // The number only: the contact's name is read nowhere, and nothing is looked up before Continue.
        const phone = toE164(r.contact.phone);
        if (!phone) return store.patch({ error: { key: 'pay.recipient.needsCountryCode' } });
        model.setRecipient(phone);
      }),
    scan: () =>
      oneAtATime(async () => {
        clear();
        lookup++;
        const here = visit;
        const camera = deps.camera;
        const unavailable = { status: 'unavailable' as const };
        const r = camera ? await camera.scanOnce().catch(() => unavailable) : unavailable;
        if (here !== visit) return;
        if (r.status === 'denied') return store.patch({ error: { key: 'pay.recipient.cameraDenied' } });
        if (r.status === 'unavailable') return store.patch({ error: { key: 'pay.recipient.cameraUnavailable' } });
        if (r.status === 'cancelled') return;
        const parsed = parseQr(r.payload);
        if (!parsed) return store.patch({ error: { key: 'pay.recipient.badCode' } });
        if (parsed.to === deps.me) return store.patch({ error: { key: 'pay.recipient.self' } });
        const mine = lookup;
        // A scanned code is a new pass, whatever the last one did.
        store.patch({ flow: newFlow(), sent: false, unanswered: false, unchecked: false });
        // The amount is this code's or none: the screens that scan have no amount field, so one already here was not typed for this member.
        // T-1739: a per-diem pays dollars only, and the next step reads the figure beside one as dollars. A code in shekels fixes
        // the currency (T-1933), so the per-diem is no longer the source and the amount step offers the purse.
        const notDollars = parsed.amount !== undefined && parsed.amount.currency !== 'USD' && fromPerDiem(store.get());
        store.patch({ recipient: parsed.to, amountText: parsed.amount ? toDecimal(parsed.amount.minor) : '', ...(parsed.amount ? { currency: parsed.amount.currency } : {}), ...(notDollars ? { source: undefined } : {}) });
        amountFromCode = parsed.amount !== undefined;
        const next = await afterRecipient();
        if (mine === lookup) deps.router.push(href(next, flowParams()));
      }),
    async goAmount() {
      // The scanner or the picker has not answered: its choice comes first, so Continue waits.
      if (opened) return;
      clear();
      invited = undefined;
      const mine = ++lookup;
      const typed = store.get().recipient.trim();
      if (isPhone(typed)) {
        try {
          const r = await deps.pay.resolveRecipient({ phone: typed.replace(/[\s()-]/g, '') });
          if (mine !== lookup || !stillMe()) return;
          namedFor = r.partyId;
          store.patch({ recipient: r.partyId, recipientName: r.displayName });
        } catch (e) {
          if (mine !== lookup || !stillMe()) return;
          if (errorIs(e, { code: 'NOT_FOUND' })) {
            const canInvite = deps.inviteRecipient !== undefined && (deps.inviteAvailable ? await deps.inviteAvailable().catch(() => false) : true);
            if (mine !== lookup || !stillMe()) return;
            return store.patch({ error: { key: 'pay.recipient.notMember' }, canInvite: canInvite && invited !== typed.replace(/[\s()-]/g, '') });
          }
          return store.patch({ error: errorIs(e, { code: 'RATE_LIMITED' }) ? { key: 'pay.recipient.tooMany' } : { key: 'common.error.generic' } });
        }
      }
      if (!recipientOk()) return;
      const next = await afterRecipient();
      if (mine === lookup) deps.router.push(href(next, flowParams()));
    },
    async inviteRecipient() {
      const s = store.get();
      const phone = s.recipient.trim().replace(/[\s()-]/g, '');
      if (!s.canInvite || !deps.inviteRecipient || !isPhone(phone)) return;
      store.patch({ busy: true, error: undefined, notice: undefined });
      // The number is what was invited: a Continue on it meanwhile changes nothing of the answer.
      const still = () => stillMe() && store.get().recipient.trim().replace(/[\s()-]/g, '') === phone;
      const stayed = onScreen();
      try {
        await deps.inviteRecipient({ phone });
        // The number on the screen is another by now: nothing is said of the old one beside it.
        if (!still()) return store.patch({ busy: false });
        invited = phone;
        store.patch({ busy: false, canInvite: false, error: undefined, notice: { key: 'pay.invite.sent' } });
      } catch (e) {
        if (!still()) return store.patch({ busy: false });
        // The number stays out of the address: the way back is to the step.
        if (gated(e, () => '/pay/recipient', stayed)) return;
        if (errorIs(e, { code: 'RATE_LIMITED' })) return store.patch({ busy: false, error: { key: 'pay.invite.tooMany' } });
        const off = errorIs(e, { code: 'FEATURE_OFF' });
        store.patch({ busy: false, ...(off ? { canInvite: false } : {}), error: { key: off || errorIs(e, { code: 'PROVIDER_UNAVAILABLE' }) || errorIs(e, { status: 503 }) ? 'common.error.unavailable' : 'common.error.generic' } });
      }
    },
    async resolveRecipient() {
      const id = store.get().recipient.trim();
      if (!isMemberId(id)) return;
      const n = ++nameAsk;
      const { flow } = store.get();
      const mine = () => n === nameAsk && stillMe() && store.get().recipient.trim() === id && store.get().flow === flow;
      try {
        const r = await deps.pay.resolveRecipient({ memberId: id });
        if (!mine()) return;
        namedFor = id;
        if (r.displayName) model.knowName(id, r.displayName);
        // A sheet with its answer takes the name, and no words against the send it made.
        store.patch({ recipientName: r.displayName, ...(r.canReceive || store.get().result ? {} : { error: { key: 'pay.confirm.unverified' } }) });
      } catch (e) {
        if (!mine()) return;
        // The sheet still names nobody by id: "a Zuz member", and the send meets the same refusal.
        store.patch({ recipientName: undefined, ...(errorIs(e, { code: 'NOT_FOUND' }) && !store.get().result ? { error: { key: 'pay.confirm.recipientGone' } } : {}) });
      }
    },
    goConfirm() {
      clear();
      const s = store.get();
      if (s.source === undefined && (s.perDiems?.length || s.perDiemList === 'loading')) return store.patch({ error: { key: 'pay.perDiem.choose' } });
      if (recipientOk() && amountOrProblem()) deps.router.push(href('/pay/confirm', flowParams()));
    },
    openConfirm() {
      const s = store.get();
      if (s.confirmKey) return s.confirmKey;
      const key = deps.newKey();
      store.patch({ confirmKey: key, result: undefined, notice: undefined, error: undefined });
      return key;
    },
    closeConfirm() {
      // What the sheet asked about is of no use to it once it is closed.
      nameAsk++;
      previewAsk++;
      sheetNo++;
      departures++;
      previewAsked = false;
      dropRepeat();
      store.patch({ confirmKey: undefined, needsStepUp: false, error: undefined, preview: undefined, previewing: false });
    },
    previewSend: () => askPreview(),
    async send() {
      const s = store.get();
      // One send at a time: a second tap while the first is in flight does nothing, so a 409 or a double tap never mints or reuses a key twice.
      if (s.busy) return;
      // T-1957: the sheet that has its answer sends nothing more.
      if (s.result && s.result.state !== 'failed') return;
      // T-1933: the chosen source and no other. One that is not in the member's list stops the send.
      const row = fromPerDiem(s) ? s.perDiems?.find((r) => r.enrolmentId.toLowerCase() === s.source!.toLowerCase()) : undefined;
      if (fromPerDiem(s)) {
        if (s.diemOver || s.perDiemList === 'loading') return;
        if (!row) return store.patch({ error: { key: 'pay.perDiem.gone' } });
      }
      // T-1957: a sheet built before this pass left from somewhere else.
      if (paidElsewhere()) return;
      if (!recipientOk()) return;
      const amount = amountOrProblem();
      if (!amount) return;
      const key = fromPerDiem(s) ? '' : (s.confirmKey ?? this.openConfirm());
      // T-1105: the context rides on the send only while the step is on. A statement with no category is not sent (the API needs the
      // category), and the sender is told which field to fill; an unanswered optional step never blocks.
      const c = s.context;
      const text = c.israelConnection.trim();
      const w = s.who;
      // T-1186: with the wizard on the whole context rides on this one send, so the steps must all be answered and Next pressed; nothing partial goes out.
      const wizard = w.enabled;
      if (wizard && !(w.collected && w.name.trim() !== '' && c.category !== undefined && text !== '' && w.basis !== undefined && w.organizationId !== undefined)) return store.patch({ error: { key: 'pay.who.refused' } });
      // T-1186: no organization list, no send: the sheet shows the failed or empty state with its Retry, and nothing goes out on a kept id.
      if (wizard && (w.organizations.status === 'failed' || (w.organizations.status === 'ready' && w.organizations.items.length === 0))) return;
      const withContext = wizard || (c.enabled && c.category !== undefined);
      if (!wizard && c.enabled && c.category === undefined && (text !== '' || c.required)) return store.set((cur) => ({ ...cur, context: { ...cur.context, problem: 'category' } }));
      const body = { toPartyId: s.recipient.trim(), amount: toWire(amount), ...(s.note ? { note: s.note } : {}), ...(wizard ? { recipientContext: { recipientName: w.name.trim(), category: c.category!, israelConnection: text, qualificationBasis: w.basis!, organizationId: w.organizationId! } } : withContext ? { recipientContext: { category: c.category!, ...(text ? { israelConnection: text } : {}) } } : {}) };
      if (fromPerDiem(s)) return sendFromPerDiem(row!.enrolmentId, body);
      // T-1960: a new send is checked against the server's lists; one again under a key with no answer is the same send.
      if (deps.recent && !unansweredSends.has(key)) {
        const sheet = sheetNo;
        if (!(await maySend({ key, to: body.toPartyId, amount: body.amount, name: s.recipientName, left: () => sheet !== sheetNo, press: () => model.send() }))) return;
        if (paidElsewhere()) return;
      }
      store.patch({ busy: true, error: undefined, notice: undefined });
      // A preview still out is of the sheet before this press. It is asked again if the send leaves a sheet that shows one.
      const retired = store.get().previewing;
      if (retired) {
        previewAsk++;
        store.patch({ previewing: false });
      }
      const sheet = sheetNo;
      // A closed sheet, or another member by now, is asked nothing.
      const askAgain = () => void (retired && sheet === sheetNo && stillMe() && askPreview(true));
      const flow = leaving();
      const stayed = onScreen();
      try {
        forget();
        const t = await guarded(() => deps.pay.send(body, key));
        // T-1283: a 201 can answer a failed transfer (a retry under the kept key after a timeout): never "sent". The key is spent either way.
        if (t.state === 'failed') {
          release(flow);
          askAgain();
          return store.patch({ busy: false, result: undefined, needsStepUp: false, confirmKey: undefined, error: { key: t.failureCode === 'RESTART_REQUIRED' ? 'pay.send.restart' : 'pay.send.failed' } });
        }
        answered(flow);
        const received = convertedTo(t);
        const said = answeredAs(t.state, received ? { key: 'pay.confirm.sentConverted', vars: { amount: formatMoney(t.amount, locale), received: formatMoney(received, locale) } } : { key: 'pay.confirm.sent' });
        handoff.clear();
        store.patch({ busy: false, result: t, needsStepUp: false, confirmKey: undefined, notice: said.notice });
        if (t.state === 'pending_hold') askAgain();
        await this.load().catch(() => undefined);
        // After the read, which clears what stood before it.
        if (said.error) store.patch({ error: said.error });
      } catch (e) {
        askAgain();
        if (e instanceof SendBlocked) {
          if (!unknown.has(flow)) release(flow);
          return store.patch({ busy: false, error: blockedBy(e) });
        }
        const released = failed(flow, e);
        if (!released) unansweredSends.add(key);
        if (released && noStepUp(e)) return store.patch({ busy: false, error: { key: 'pay.send.notSent' } });
        // T-1754: after the pass is released, so the sheet at the way back can send under it.
        if (gated(e, () => href('/pay/confirm', flowParams()), stayed)) return;
        // A refusal about the context names its field (never the text): this is the member's to fill, not a generic failure.
        const field = errorIs(e, { code: 'VALIDATION_FAILED' }) ? problemOf(e)?.['field'] : undefined;
        if (typeof field === 'string' && field.startsWith('recipientContext')) {
          // T-1185: the wizard's `who` step collected the context and the sheet shows no card for it, so say what is missing and offer the way back. The key is kept for a retry.
          if (s.who.collected) {
            const step = STEP_OF_FIELD[field];
            store.set((cur) => ({ ...cur, busy: false, error: { key: 'pay.who.refused' }, who: { ...cur.who, problem: step } }));
            return remember(true);
          }
          const problem: ContextField = field === 'recipientContext.israelConnection' ? 'israelConnection' : 'category';
          return store.set((cur) => ({ ...cur, busy: false, context: { ...cur.context, enabled: true, required: cur.context.required || field === 'recipientContext', problem } }));
        }
        // T-1283: the one 409 the server marks `start_new_send` can never finish under this key: drop it (the next tap mints one new key, the
        // typed answers stay). Every other 409 keeps the key, as the same send may still be in flight.
        const reason = problemOf(e)?.['reason'];
        if (reason === 'start_new_send' && errorIs(e, { status: 409 })) return store.patch({ busy: false, confirmKey: undefined, error: { key: 'pay.send.restart' } });
        fail(e);
      }
    },
    async cancelHold() {
      const t = store.get().result;
      if (!t || t.state !== 'pending_hold' || store.get().holdOver === t.id) return;
      store.patch({ busy: true, error: undefined });
      const keys = keptFor(holdCancels, deps.pay);
      const key = keys.get(t.id) ?? deps.newKey();
      keys.set(t.id, key);
      try {
        const c = await deps.pay.cancelTransfer(t.id, key);
        keys.delete(t.id);
        store.patch({ busy: false, result: c, notice: { key: 'pay.hold.cancelled' } });
        await this.load().catch(() => undefined);
      } catch (e) {
        // An answer ends the key; with none, the next try is the same cancel.
        if (definiteRefusal(e)) keys.delete(t.id);
        // Refused: the transfer is not held any more. This answer does not say how it ended.
        if (errorIs(e, { status: 409 })) return store.patch({ busy: false, holdOver: t.id, notice: undefined, error: { key: 'pay.hold.over' } });
        fail(e);
      }
    },
    asks: asks.store,
    unanswered: (kind) => asks.open(deps.me, kind),
    sameAsk(kind) {
      const ask = askOf[kind](store.get());
      return ask !== undefined && asks.keyOf(ask) !== undefined;
    },
    lateWords: (kind) =>
      asks.words(deps.me, kind).map((w) => {
        shownWords.add(w.key);
        const word = w.word as LateAsk['word'];
        // A request's words hold its recipient before the amount (`askOf`).
        const [minor, currency] = w.intent.slice(kind === 'request' ? 1 : 0) as [string, string];
        const name = kind === 'request' ? names.get(nameKey(w.intent[0] as string)) : undefined;
        const base: CopyKey = word === 'made' ? `pay.ask.landed.${kind}` : word === 'conflict' ? `pay.ask.late.conflict.${kind}` : `pay.ask.refused.${kind}`;
        return { id: w.key, word, key: name ? (`${base}To` as CopyKey) : base, vars: { amount: formatMoney({ minor, currency } as MoneyWire, locale), ...(name ? { name } : {}) } };
      }),
    knowName: (memberId, name) => void names.set(nameKey(memberId), name),
    attach(_kind) {
      gone = false;
      return () => {
        gone = true;
        // Only what was shown is told: a word behind a confirmation is still owed.
        shownWords.forEach((key) => asks.told(key));
        shownWords.clear();
      };
    },
    async request() {
      const s = store.get();
      // T-1957: one request at a time, and a sent one is not sent again until it is typed again.
      if (s.busy || s.sent) return;
      if (!recipientOk()) return;
      const r = parseAmount(s.amountText, s.currency);
      if ('problem' in r) return store.patch({ error: { key: r.problem } });
      const to = s.recipient.trim();
      const ask = askOf.request(s)!;
      if (!mayAsk(ask)) return;
      store.patch({ busy: true, heldBack: false, error: undefined, notice: undefined });
      const flow = leaving();
      try {
        const made = await asks.send(ask, deps.newKey, (key) => deps.pay.createRequest({ payerPartyId: to, amount: toWire(r.amount), ...(s.note ? { note: s.note } : {}) }, key), (a) => typeof a === 'object' && a !== null, late);
        answered(flow);
        // A repeat answers the stored request as it now stands. One that is no longer open was not "sent" by this press.
        if (made.status && made.status !== 'open') {
          gate.pause();
          store.patch({ busy: false, error: { key: `pay.ask.was.${made.status}` } });
        } else store.patch({ busy: false, sent: true, notice: { key: 'pay.request.sent' }, amountText: '', note: '' });
        await refreshRequests().catch(() => undefined);
      } catch (e) {
        failed(flow, e);
        askFailed(e);
      }
    },
    setSplitTotal(v) {
      store.set((s) => ({ ...s, heldBack: false, split: { ...s.split, totalText: v, created: undefined }, notice: undefined, error: undefined }));
    },
    addParticipant(id) {
      const v = id.trim();
      if (!isMemberId(v)) return store.patch({ error: { key: 'pay.recipient.invalid' } });
      if (v === deps.me) return store.patch({ error: { key: 'pay.recipient.self' } });
      store.set((s) => ({ ...s, heldBack: false, split: { ...s.split, participants: s.split.participants.includes(v) ? s.split.participants : [...s.split.participants, v], created: undefined }, notice: undefined, error: undefined }));
    },
    removeParticipant(id) {
      store.set((s) => ({ ...s, heldBack: false, split: { ...s.split, participants: s.split.participants.filter((p) => p !== id) } }));
    },
    async createSplit() {
      const s = store.get();
      if (s.busy) return;
      const r = parseAmount(s.split.totalText, s.currency);
      if ('problem' in r) return store.patch({ error: { key: r.problem } });
      if (s.split.participants.length === 0) return store.patch({ error: { key: 'pay.split.noOthers' } });
      if (!splitPreview(r.amount, s.split.participants.length)) return store.patch({ error: { key: 'pay.split.tooSmall' } });
      const ask = askOf.split(s)!;
      if (!mayAsk(ask)) return;
      store.patch({ busy: true, heldBack: false, error: undefined, notice: undefined });
      try {
        const created = await asks.send(ask, deps.newKey, (key) => deps.pay.createSplit({ total: toWire(r.amount), participants: s.split.participants, ...(s.note ? { note: s.note } : {}) }, key), (a) => Array.isArray(a?.requests), late);
        if (created.requests.some((x) => x.status && x.status !== 'open')) {
          gate.pause();
          store.patch({ busy: false, error: { key: 'pay.ask.split.was' } });
          return void (await refreshRequests().catch(() => undefined));
        }
        // T-1957: the total and the people go, so a second press cannot make it twice.
        store.set((cur) => ({ ...cur, busy: false, split: { totalText: '', participants: [], created }, notice: { key: 'pay.split.created', vars: { n: created.requests.length } } }));
        await refreshRequests().catch(() => undefined);
      } catch (e) {
        askFailed(e);
      }
    },
    async payRequest(id) {
      const key = `pay-request-${id}`;
      if (deps.recent && store.get().busy) return;
      const stayed = onScreen();
      if (deps.recent && !unansweredSends.has(key)) {
        const r = store.get().requests.find((x) => x.id === id);
        // Without the request there is nothing to check it against.
        if (!r) return store.patch({ error: { key: 'common.error.generic' } });
        const here = visit;
        if (!(await maySend({ key, to: r.requesterPartyId, amount: r.amount, name: askerOf(r), left: () => here !== visit, press: () => model.payRequest(id) }))) return;
      }
      store.patch({ busy: true, error: undefined, notice: undefined });
      const attempts = keptFor(payAttempts, deps.pay);
      const slot = `${deps.me} ${id}`;
      const attempt = attempts.get(slot) ?? { key: deps.newKey(), unanswered: false };
      attempts.set(slot, attempt);
      try {
        forget();
        const paid = await guarded(() => deps.pay.payRequest(id, attempt.key));
        attempts.delete(slot);
        const said = answeredAs(paid.transfer.state, { key: 'pay.confirm.sent' });
        store.patch({ busy: false, needsStepUp: false, result: paid.transfer, notice: said.notice });
        await this.load().catch(() => undefined);
        if (said.error) store.patch({ error: said.error });
      } catch (e) {
        if (e instanceof SendBlocked) return store.patch({ busy: false, error: blockedBy(e) });
        if (!noStepUp(e) && !refused(e)) {
          unansweredSends.add(key);
          attempt.unanswered = true;
        } else if (!attempt.unanswered) attempts.delete(slot);
        if (gated(e, () => '/pay/inbox', stayed)) return;
        if (errorIs(e, { status: 409 })) return afterConflict(id, e, { key: 'pay.send.conflict' });
        fail(e);
      }
    },
    async confirmRepeat() {
      const ask = asking;
      if (!ask || store.get().busy) return;
      // Send ids and unread lists have no spelling in common.
      const seen = confirmed?.payment === ask.payment ? confirmed.seen : new Set<string>();
      ask.repeat.sends.forEach((x) => seen.add(x.id));
      ask.repeat.unread.forEach((u) => seen.add(unreadKey(u)));
      confirmed = { payment: ask.payment, seen };
      dropRepeat();
      await ask.press();
    },
    keepRepeat() {
      forget();
      dropRepeat();
    },
    async declineRequest(id) {
      store.patch({ busy: true, error: undefined, notice: undefined });
      try {
        await deps.pay.declineRequest(id, `decline-request-${id}`);
        store.patch({ busy: false });
        await refreshRequests().catch(() => undefined);
      } catch (e) {
        if (errorIs(e, { status: 409 })) return afterConflict(id, e, { key: 'common.error.generic' });
        fail(e);
      }
    },
    askCancelRequest(id) {
      if (!store.get().busy && cancellable(id)) store.patch({ confirmingCancel: id, error: undefined, notice: undefined });
    },
    keepRequest() {
      store.patch({ confirmingCancel: undefined });
    },
    async cancelRequest(id) {
      if (store.get().busy || !cancellable(id)) return;
      store.patch({ busy: true, error: undefined, notice: undefined });
      try {
        const answer = await deps.pay.cancelRequest(id, `cancel-request-${id}`);
        // A list asked before this answer is older than it.
        requestsRead++;
        store.set((cur) => ({ ...cur, busy: false, confirmingCancel: undefined, requests: cur.requests.map((r) => (r.id === id ? answer : r)) }));
      } catch (e) {
        if (!errorIs(e, { status: 409 })) return store.patch({ busy: false, error: { key: 'pay.inbox.cancelFailed' } });
        // Paid, declined or expired meanwhile: the server's list says which.
        // If that load fails too, the row stays as it was and the load's own problem is shown.
        const error = await refreshRequests().then(
          (): Problem | undefined => (beingPaid(id) ? undefined : { key: 'pay.inbox.gone' }),
          (x: unknown): Problem => {
            const p = problemFor(x, locale);
            return p === 'stepUp' ? { key: 'common.error.generic' } : p;
          },
        );
        store.patch({ busy: false, confirmingCancel: undefined, error });
      }
    },
    askAgain(id) {
      const r = store.get().requests.find((x) => x.id === id && x.requesterPartyId === deps.me && x.status === 'expired');
      if (!r) return;
      // A new pass (T-1957), so the address keeps its amount. The request screen sends on its own button only.
      deps.router.push(href('/pay/request', { to: r.payerPartyId, amount: toDecimal(BigInt(r.amount.minor)), currency: r.amount.currency, ...(r.note ? { note: r.note } : {}), flow: newFlow() }));
    },
    async loadCodeUse() {
      if (!deps.capabilities) return;
      store.patch({ codeUse: 'asking' });
      const codeUse = await deps.capabilities().then(
        (c) => (c.features[SCAN_FLAG] === true ? ('on' as const) : ('off' as const)),
        () => 'failed' as const,
      );
      store.patch({ codeUse });
    },
    setQrAmount(v) {
      store.patch({ qrAmountText: v, error: undefined });
    },
    qrPayload() {
      const s = store.get();
      if (!s.qrAmountText.trim()) return buildQr(deps.me);
      const r = parseAmount(s.qrAmountText, s.currency);
      return buildQr(deps.me, 'amount' in r ? r.amount : undefined);
    },
    stepUpDone() {
      store.patch({ needsStepUp: false });
    },
  };
  return model;
}
