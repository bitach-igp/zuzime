// M35 assistant proposal (T-1012, REQ-AGT-006): what an assistant proposed, in the member's own words
// ("Send $50.00 to Dana"), from which purse, what the recipient receives, which assistant, and how long is
// left. The assistant's note and name are its words, shown as text and set apart, never parsed (REQ-AGT-007).
// Approve runs the passkey step-up and the approval once per attempt key; decline needs no step-up. An
// expired or decided proposal offers neither. A limit change is approvable only when the server's `change`
// names it and the funder has not locked it (T-1868); an approval with no answer reads as unknown. What an
// opened proposal says follows the status the server gave; after no answer or a conflict it is read once.
// An approved send is said to be sent only when its transfer settled (T-1895); an approval alone says no more.
// T-1276: Approve is left out while the kind's flag reads off, and after a refusal no retry can change; an
// approved load says what its load came to.
// T-2107: a refusal marked `send_ended` leaves Decline only; an approved send that failed says it did not go through.
// T-2243: a card change answered 422 ends its attempt, so the next press is a new request; a money approval keeps its key.
import { format, fromWire, type Money } from '@zuz/domain';
import { errorIs, problemOf, type ApprovedIntent, type MemberIntent, type PayApi, type ProposalsApi, type TransferPreview } from '../../../src/api.ts';
import { intlLocale, type CopyKey, type Locale } from '../../../src/i18n.ts';
import { createStore, type Store } from '../../../src/model.ts';
import { href } from '../../../src/navigation.ts';
import type { Refusals } from '../../../src/refusals.ts';
import { cardDigits, needsPasskey } from '../../card/card.model.ts';

export interface Problem {
  key: CopyKey;
  vars?: Record<string, string | number>;
}

export interface ProposalState {
  mode: 'loading' | 'ready' | 'error';
  /** Waiting proposals, soonest deadline first. */
  items: MemberIntent[];
  /** The one opened. */
  current?: MemberIntent | undefined;
  /** What a send would land as, for the opened proposal. */
  preview?: TransferPreview | undefined;
  attemptKey?: string | undefined;
  busy: boolean;
  needsStepUp: boolean;
  approved?: ApprovedIntent | undefined;
  /** The opened proposal can only be declined here: its kind's flag is off, or the server refused it for good. */
  declineOnly?: boolean | undefined;
  /** The opened proposal's send ended: the line that says it can no longer be sent. */
  ended?: Problem | undefined;
  error?: Problem | undefined;
  notice?: Problem | undefined;
}

export interface ProposalDeps {
  proposals: ProposalsApi;
  pay?: Pick<PayApi, 'preview'>;
  newKey: () => string;
  now: () => Date;
  /** T-1755: the next step of a consent owed or a recovery hold. The app always gives it. */
  refusals?: Refusals;
  /** The flags, so that Approve is not offered for a kind that is off; a failed read changes nothing. The app always gives it. */
  capabilities?: () => Promise<{ features: Readonly<Record<string, boolean>> }>;
}

/** The flag an approval of each kind runs under. A card limit or control change has none of its own here. */
const KIND_FLAG: Partial<Record<MemberIntent['kind'], string>> = { send: 'p2p.enabled', load: 'wallet.enabled', card_purchase: 'card.agentic' };

export const fmt = (m: Money, locale: Locale): string => format(m, intlLocale(locale));
const amountOf = (p: MemberIntent): Money | undefined => (p.amount ? fromWire(p.amount) : undefined);

/** Who the money goes to, as the member would say it: a roster name, else the masked phone. Never parsed. */
export const recipientText = (p: MemberIntent): string => p.untrusted.recipientName?.trim() || p.recipient?.phoneMasked || '';

/** The screen can say all of what approving would do: who a send goes to, or what a card change sets. */
export const nameable = (p: MemberIntent): boolean => (p.kind === 'send' ? !!recipientText(p) : p.kind === 'limit_change' ? !!namedChange(p) : true);

/** The proposal in the member's words. */
export function sentence(p: MemberIntent, locale: Locale): { key: CopyKey; vars: Record<string, string> } {
  const amount = amountOf(p);
  const a = amount ? fmt(amount, locale) : '';
  switch (p.kind) {
    case 'send':
      return nameable(p) ? { key: 'proposal.send', vars: { amount: a, to: recipientText(p) } } : { key: 'proposal.sendUnnamed', vars: { amount: a } };
    case 'load':
      return { key: 'proposal.load', vars: { amount: a } };
    case 'card_purchase':
      return { key: 'proposal.cardPurchase', vars: { amount: a } };
    default: {
      const c = namedChange(p);
      if (!c) return { key: 'proposal.limitChange', vars: {} };
      // The proposal carries no card status: the digits are the ones the answer has, if any.
      const last4 = cardDigits({ last4: c.cardLast4 });
      if (c.action === 'unfreeze') return last4 ? { key: 'proposal.unfreeze', vars: { last4 } } : { key: 'proposal.unfreeze.new', vars: {} };
      const limit = fmt(fromWire(c.dailyLimit!), locale);
      return last4 ? { key: 'proposal.setLimit', vars: { last4, amount: limit } } : { key: 'proposal.setLimit.new', vars: { amount: limit } };
    }
  }
}

/** The card change this screen can say in full; undefined when the action or its value is missing or not one it knows. */
export function namedChange(p: MemberIntent): MemberIntent['change'] {
  const c = p.change;
  return c && (c.action === 'unfreeze' || (c.action === 'set_daily_limit' && c.dailyLimit)) ? c : undefined;
}

/** A waiting limit proposal's line about the limit now. In another currency it names both, and that the new one replaces it. */
export function limitNow(p: MemberIntent, locale: Locale): { key: CopyKey; vars: Record<string, string> } | undefined {
  const c = namedChange(p);
  if (p.status !== 'pending' || c?.action !== 'set_daily_limit') return undefined;
  if (!c.currentDailyLimit) return { key: 'proposal.limitNone', vars: {} };
  const current = fromWire(c.currentDailyLimit);
  const next = fromWire(c.dailyLimit!);
  if (current.currency === next.currency) return { key: 'proposal.limitNow', vars: { amount: fmt(current, locale) } };
  return { key: 'proposal.limitReplace', vars: { current: fmt(current, locale), currentCurrency: current.currency, amount: fmt(next, locale), currency: next.currency } };
}

/** Pending and inside its deadline as of now: only then can it be approved or declined. */
export const actionable = (p: MemberIntent | undefined, now: Date): boolean => !!p && p.status === 'pending' && Date.parse(p.expiresAt) > now.getTime();

/** Approval is offered only for what the screen can name and the member may change; decline needs only `actionable`. */
export function canApprove(p: MemberIntent | undefined, now: Date): boolean {
  if (!p || !actionable(p, now) || !nameable(p)) return false;
  return !(p.kind === 'limit_change' && p.change?.lockedByFunder);
}

/** No answer, or a server error: the approval may or may not have happened. */
const outcomeUnknown = (e: unknown): boolean => {
  const status = (e as { status?: unknown } | undefined)?.status;
  return typeof status !== 'number' || status >= 500;
};

/** "3 h 12 min" or "12 min" left; undefined once it has passed. */
export function timeLeft(p: MemberIntent, now: Date): { h: number; m: number } | undefined {
  const ms = Date.parse(p.expiresAt) - now.getTime();
  if (ms <= 0) return undefined;
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  return { h: Math.floor(minutes / 60), m: minutes % 60 };
}

/**
 * Where an approved send's money is, as far as the server said: sent once settled, held until the time it goes, or
 * not gone through once failed. Anything else, or for the first two nobody or no amount to name, gives no line and
 * the general words stand.
 */
export function sendLine(p: MemberIntent, transfer: MemberIntent['transfer'], locale: Locale): { key: CopyKey; vars: Record<string, string> } | undefined {
  const amount = amountOf(p);
  const to = recipientText(p);
  if (p.kind !== 'send') return undefined;
  if (transfer?.state === 'failed') return { key: 'proposal.sendFailed', vars: {} };
  if (!amount || !to) return undefined;
  if (transfer?.state === 'settled') return { key: 'proposal.sent', vars: { amount: fmt(amount, locale), to } };
  if (transfer?.state === 'pending_hold' && transfer.holdReleasesAt) return { key: 'proposal.sentWaiting', vars: { amount: fmt(amount, locale), to, until: new Date(transfer.holdReleasesAt).toLocaleString(intlLocale(locale)) } };
  return undefined;
}

/** What an approved load came to, as far as the answer says; anything not finished or failed is still being added. */
export function loadLine(amount: string, load: ApprovedIntent['load'], locale: Locale): { key: CopyKey; vars: Record<string, string> } {
  const vars = { amount };
  switch (load?.state) {
    case 'settled':
      return { key: 'proposal.loadAdded', vars };
    case 'failed':
      return { key: 'proposal.loadFailed', vars };
    case 'requires_action':
      return { key: 'proposal.loadNeedsStep', vars };
    case 'on_hold':
      if (!load.holdUntil) return { key: 'proposal.loadOnHold', vars };
      return { key: 'proposal.loadOnHoldUntil', vars: { amount, date: new Date(`${load.holdUntil}T00:00:00Z`).toLocaleDateString(intlLocale(locale), { day: 'numeric', month: 'short', timeZone: 'UTC' }) } };
    default:
      return { key: 'proposal.approvedLoad', vars };
  }
}

/** What became of the opened proposal. Only the server's status says expired or declined; a device deadline does not. */
export function stateLine(p: MemberIntent, now: Date, locale: Locale): { key: CopyKey; vars: Record<string, string> } | undefined {
  if (p.status === 'approved') {
    const money = sendLine(p, p.transfer, locale);
    if (money) return money;
    return p.decidedAt ? { key: 'proposal.wasApprovedAt', vars: { when: new Date(p.decidedAt).toLocaleString(intlLocale(locale)) } } : { key: 'proposal.wasApproved', vars: {} };
  }
  if (p.status === 'rejected') return { key: 'proposal.wasDeclined', vars: {} };
  if (p.status === 'expired') return { key: 'proposal.expired', vars: {} };
  return actionable(p, now) ? undefined : { key: 'proposal.deadlinePassed', vars: {} };
}

export function problemFor(e: unknown): Problem | 'stepUp' | 'gone' {
  if (errorIs(e, { code: 'STEP_UP_REQUIRED' })) return 'stepUp';
  if (errorIs(e, { code: 'NOT_FOUND' })) return 'gone';
  if (errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' })) return { key: 'proposal.unconfirmed' };
  if (errorIs(e, { code: 'LIMIT_EXCEEDED' })) return { key: 'proposal.limit' };
  if (errorIs(e, { code: 'INSUFFICIENT_FUNDS' })) return { key: 'proposal.insufficient' };
  if (errorIs(e, { code: 'AGENT_NOT_ALLOWED' })) return { key: 'proposal.revoked' };
  if (errorIs(e, { code: 'FEATURE_OFF' }) || errorIs(e, { status: 503 })) return { key: 'common.error.unavailable' };
  return { key: 'common.error.generic' };
}

export interface ProposalModel {
  store: Store<ProposalState>;
  load(): Promise<void>;
  open(id: string): Promise<void>;
  /** Reads the opened proposal again; a failed read changes nothing. */
  refresh(): Promise<void>;
  approve(): Promise<void>;
  decline(): Promise<void>;
  stepUpDone(): void;
  /** The screen is up; the returned call says it was left: a refusal of an earlier press then moves nobody. */
  attach(): () => void;
}

export function createProposalModel(deps: ProposalDeps): ProposalModel {
  const store = createStore<ProposalState>({ mode: 'loading', items: [], busy: false, needsStepUp: false });
  /** Whether `id` is still the proposal on screen: an answer for another one changes nothing that shows there. */
  const opened = (id: string) => store.get().current?.id === id;
  /** A proposal that is no longer waiting leaves the list; if it is the opened one, it shows its new state. */
  const settled = (p: MemberIntent) => store.set((s) => ({ ...s, current: s.current?.id === p.id ? p : s.current, items: s.items.filter((x) => x.id !== p.id || p.status === 'pending') }));
  /** Moves each time the screen is left. */
  let screen = 0;
  /** The attempt key of an approval that got no answer. */
  let unanswered: string | undefined;

  /** Counts the requests that can change the opened proposal: a read that is no longer the latest is dropped. */
  let turn = 0;
  /** The opened proposal as the server has it now; undefined when the read failed or something newer started. */
  const reread = async (): Promise<MemberIntent | undefined> => {
    const id = store.get().current?.id;
    if (!id) return undefined;
    const mine = ++turn;
    const fresh = await deps.proposals.get(id).catch(() => undefined);
    if (!fresh || mine !== turn) return undefined;
    settled(fresh);
    if (fresh.status !== 'pending') store.patch({ error: undefined, needsStepUp: false, attemptKey: undefined });
    return fresh;
  };
  /** A conflict: show what the server has. Still waiting means it was neither decided nor expired. */
  const afterConflict = async () => {
    if ((await reread())?.status === 'pending') store.patch({ error: { key: 'common.error.generic' } });
  };

  return {
    store,

    attach() {
      return () => {
        screen += 1;
      };
    },

    async refresh() {
      await reread();
    },

    async load() {
      store.patch({ mode: 'loading', error: undefined });
      try {
        const { items } = await deps.proposals.list('pending');
        store.patch({ mode: 'ready', items: [...items].sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt)) });
      } catch (e) {
        const p = problemFor(e);
        store.patch({ mode: 'error', error: typeof p === 'string' ? { key: 'common.error.generic' } : p });
      }
    },

    async open(id) {
      const mine = ++turn;
      store.patch({ current: undefined, preview: undefined, approved: undefined, attemptKey: undefined, declineOnly: undefined, ended: undefined, error: undefined, notice: undefined, needsStepUp: false });
      try {
        const current = await deps.proposals.get(id);
        if (mine !== turn) return;
        store.patch({ current, mode: 'ready' });
        const flag = KIND_FLAG[current.kind];
        if (flag && deps.capabilities && actionable(current, deps.now())) {
          const features = await deps.capabilities().then((c) => c.features, () => undefined);
          if (!opened(id)) return;
          if (features && features[flag] !== true) return store.patch({ declineOnly: true });
        }
        if (current.kind === 'send' && current.recipient && current.amount && deps.pay && actionable(current, deps.now())) {
          const preview = await deps.pay.preview({ toPartyId: current.recipient.partyId, amount: current.amount }).catch(() => undefined);
          if (store.get().current?.id === id) store.patch({ preview });
        }
      } catch (e) {
        if (mine !== turn) return;
        const p = problemFor(e);
        // With nothing listed, a failed read is not an empty queue.
        store.patch({ error: p === 'gone' ? { key: 'proposal.gone' } : typeof p === 'string' ? { key: 'common.error.generic' } : p, ...(p !== 'gone' && !store.get().items.length ? { mode: 'error' as const } : {}) });
      }
    },

    async approve() {
      const s = store.get();
      if (s.busy || s.approved || s.declineOnly || !s.current || !canApprove(s.current, deps.now())) return;
      const asked = s.current;
      const { id, kind } = asked;
      const key = s.attemptKey ?? deps.newKey();
      store.patch({ busy: true, attemptKey: key, error: undefined, notice: undefined });
      turn++;
      const from = screen;
      try {
        // A load proposal names no funding method; the member's card pays, as on Add money.
        const approved = await deps.proposals.approve(id, key, kind === 'load' ? { method: 'card' } : undefined);
        if (opened(id)) {
          turn++;
          store.patch({ needsStepUp: false, approved, attemptKey: undefined });
        }
        store.patch({ busy: false });
        settled({ ...asked, status: 'approved' });
      } catch (e) {
        store.patch({ busy: false });
        if (!opened(id)) return;
        const current = store.get().current!;
        // The passkey comes before the approval is sent; an earlier attempt that got no answer is still unanswered.
        if (needsPasskey(e) && current.status !== 'pending') return;
        if (needsPasskey(e)) return store.patch({ needsStepUp: true, ...(unanswered === key ? { error: { key: 'proposal.unknown' } } : {}) });
        const next = from === screen ? deps.refusals?.handle(e, href('/settings/assistants/proposal', { id })) : undefined;
        if (next !== undefined) return store.patch({ needsStepUp: false, error: next === 'routed' ? undefined : next });
        const p = problemFor(e) as Exclude<ReturnType<typeof problemFor>, 'stepUp'>;
        if (p === 'gone') return store.patch({ error: { key: 'proposal.gone' } });
        // The server's answer is final for this proposal, whatever an earlier attempt left unanswered. A conflict adds
        // no words of its own: its general words ask to try again, and the ended line says what is left to do.
        if (problemOf(e)?.['reason'] === 'send_ended') return store.patch({ needsStepUp: false, declineOnly: true, ended: { key: 'proposal.sendEnded' }, error: errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' }) ? undefined : p });
        if (errorIs(e, { code: 'FEATURE_OFF' })) {
          store.patch({ needsStepUp: false, declineOnly: true, error: undefined });
          // An earlier attempt with no answer may have approved it.
          if (unanswered === key) await reread();
          return;
        }
        if (errorIs(e, { code: 'AGENT_NOT_ALLOWED' })) return store.patch({ needsStepUp: false, declineOnly: true, error: p });
        if (errorIs(e, { code: 'FORBIDDEN' }) && current.change?.action === 'set_daily_limit') return store.patch({ needsStepUp: false, current: { ...current, change: { ...current.change, lockedByFunder: true } } });
        // A card change answered 422 is over: the next press is a new request. A proposal that moves money keeps its key.
        if (kind === 'limit_change' && errorIs(e, { code: 'VALIDATION_FAILED' })) {
          unanswered = undefined;
          store.patch({ attemptKey: undefined });
        }
        const unknown = outcomeUnknown(e);
        if (unknown) unanswered = key;
        // A read made while this approval was out may already have the answer.
        if (unknown && current.status !== 'pending') return;
        store.patch({ error: unknown ? { key: 'proposal.unknown' } : p });
        if (unknown) await reread();
        else if (errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' })) await afterConflict();
      }
    },

    async decline() {
      const s = store.get();
      if (s.busy || !s.current || !actionable(s.current, deps.now())) return;
      const { id } = s.current;
      store.patch({ busy: true, error: undefined, notice: undefined });
      try {
        const declined = await deps.proposals.decline(id, deps.newKey());
        if (opened(id)) {
          turn++;
          store.patch({ notice: { key: 'proposal.declined' } });
        }
        store.patch({ busy: false });
        settled(declined);
      } catch (e) {
        store.patch({ busy: false });
        if (!opened(id)) return;
        const p = problemFor(e);
        store.patch({ error: p === 'gone' ? { key: 'proposal.gone' } : typeof p === 'string' ? { key: 'common.error.generic' } : p });
        if (errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' })) await afterConflict();
      }
    },

    stepUpDone() {
      store.patch({ needsStepUp: false });
    },
  };
}
