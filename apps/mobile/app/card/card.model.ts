// Card view model for M20 card home, M21 controls, M22 physical order, M23 lost or stolen and M24
// activation (T-0408). One store over the member's cards; every action is idempotent by a fresh key,
// never retried blindly (an order and a new virtual card keep their key until it is answered), and a
// STEP_UP_REQUIRED answer surfaces as `needsStepUp` for the passkey sheet. Nothing here ever holds card data: the details token opens the processor's component.
import { format } from '@zuz/domain';
import { errorIs, type Card, type CardControlsPatch, type CardsApi, type ProvisioningPayload, type ShipTo } from '../../src/api.ts';
import type { DeviceInfo } from '../../src/device.ts';
import type { CopyKey, Locale } from '../../src/i18n.ts';
import { intlLocale, t } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import type { Href, Router } from '../../src/navigation.ts';
import type { Refusals } from '../../src/refusals.ts';
import { madeNothing, unansweredAsks, type UnansweredAsks } from '../../src/unanswered-asks.ts';

export type CardMode = 'loading' | 'none' | 'ready' | 'error';
export type Wallet = 'apple' | 'google';
export type LostReason = 'lost' | 'stolen' | 'damaged';

export interface ControlRow {
  key: 'atm' | 'online' | 'dailyLimit' | 'monthlyLimit' | 'blockedMccs' | 'allowedCountries' | 'agentPurchases';
  label: CopyKey;
  value: string | boolean;
  locked: boolean;
  /** The words for a stored value the member must not read as it is; absent when `value` is shown. */
  text?: { key: CopyKey; params?: Record<string, string> };
}

export interface ShippingView {
  shipped: boolean;
  trackingUrl?: string | undefined;
  activated: boolean;
  pinSet: boolean;
}

export interface AddressForm {
  name: string;
  line1: string;
  line2: string;
  city: string;
  region: string;
  postalCode: string;
  country: 'US' | 'IL';
}

export interface CardState {
  mode: CardMode;
  cards: Card[];
  selectedId?: string | undefined;
  /** The card just closed as lost: it stays the one shown and acted on until another is picked, whatever a later load answers. */
  closed?: Card | undefined;
  busy: boolean;
  needsStepUp: boolean;
  notice?: CopyKey | undefined;
  error?: CopyKey | undefined;
  /** The values of `error`'s sentence, where it has any: the end of a recovery hold. */
  errorVars?: Record<string, string> | undefined;
  /** Field-level error on the physical order form: the field's copy key. */
  fieldError?: { field: keyof AddressForm; key: CopyKey } | undefined;
  address: AddressForm;
  /** `card.physical` for this member, read with the cards; a read that fails counts as off. */
  physicalOn: boolean;
  /** `card.virtual` for this member, read the same way. */
  virtualOn: boolean;
  /** `card.agentic` for this member, read the same way. */
  agenticOn: boolean;
  /** The phone wallet this device can add a card to while `card.pushProvisioning` is on; none on the web. */
  wallet?: Wallet | undefined;
  /** The key of an order that is on its way or whose answer was lost: the address stays as sent until it is settled. */
  orderKey?: string | undefined;
  /** An order sent before this form was filled is not confirmed: its key is used again, and the card may go to the address given then. */
  earlier: boolean;
  last4: string;
  payload?: ProvisioningPayload | undefined;
}

export interface CardDeps {
  cards: CardsApi;
  router: Router;
  /** The signed-in member's party id: a kept key is theirs alone. */
  me: string;
  /** Where the key of a new virtual card waits for its answer (T-1778); the app's own when absent. */
  asks?: UnansweredAsks | undefined;
  newKey: () => string;
  deviceId: () => string;
  /** What the app runs on; absent counts as the web. */
  platform?: DeviceInfo['platform'];
  capabilities: () => Promise<{ features: Readonly<Record<string, boolean>> }>;
  kycHref?: string;
  physicalHref?: string;
  activateHref?: string;
  /** T-1755: the next step of a consent owed or a recovery hold. The app always gives it. */
  refusals?: Refusals;
}

export const EMPTY_ADDRESS: AddressForm = { name: '', line1: '', line2: '', city: '', region: '', postalCode: '', country: 'IL' };

/**
 * The key of an order not known to be settled, kept past the screen that sent it so the next press repeats that order. The
 * key and nothing else; cleared when the order is settled and on sign-out.
 */
export const unsettledOrder = createStore<{ key?: string | undefined }>({});
const clearKey = (): void => unsettledOrder.set({ key: undefined });
let signOuts = 0;
/** The answer to a lost report that came after its screen had closed (T-1958): the card screen says it. Held in memory only. */
export const lateReport = createStore<{ answer?: { cardId: string; failed: boolean; physical: boolean } | undefined }>({});
/** For a sign-out: an answer that arrives after it stores no key and no report. */
export const forgetUnsettledOrder = (): void => {
  signOuts += 1;
  clearKey();
  lateReport.set({});
};
const dropKey = (key: string) => {
  if (unsettledOrder.get().key === key) clearKey();
};

// ---- pure views -------------------------------------------------------------------------------

/** The card the screens show: the live one first (active, then frozen, then on its way), physical before virtual. */
export function primaryCard(cards: readonly Card[]): Card | undefined {
  const rank = (c: Card) => ({ active: 0, frozen: 1, inactive: 2, closed: 3 })[c.status] * 2 + (c.type === 'physical' ? 0 : 1);
  return [...cards].sort((a, b) => rank(a) - rank(b))[0];
}

export function statusBanner(card: Card): { key: CopyKey; tone: 'danger' | 'info' | 'warning' } | undefined {
  if (card.status === 'frozen') return { key: 'card.banner.frozen', tone: 'danger' };
  if (card.status === 'inactive') return { key: 'card.banner.inactive', tone: 'info' };
  if (card.status === 'closed') return { key: 'card.banner.closed', tone: 'warning' };
  return undefined;
}

/** The digits to show for a card (T-2138): none while it is not activated, or when the answer has none. */
export const cardDigits = (card: { status?: string | undefined; last4?: string | undefined }): string | undefined => (card.status === 'inactive' ? undefined : card.last4 || undefined);

/** How a card is named: by its digits, or as the new card when there are none to show. */
export function cardName(card: Parameters<typeof cardDigits>[0], locale: Locale, key: 'card.ending' | 'member.card' = 'card.ending'): string {
  const last4 = cardDigits(card);
  return last4 ? t(key, locale, { last4 }) : t('card.yourNew', locale);
}

/**
 * What the card illustration shows (T-0674): the type, the digits `cardDigits` answers and nothing else (no number, expiry or
 * code ever reaches this screen), dimmed with a label over it while the card is frozen, not yet activated or closed.
 */
export interface CardArt {
  /** T-1191: the brand on the card face is always Zuz; there is no field for the issuing bank's name. */
  brand: 'Zuz';
  state: Card['status'];
  typeKey: CopyKey;
  /** Absent when there are no digits to show: the face names the card instead. */
  masked?: string;
  dimmed: boolean;
  overlayKey?: CopyKey;
}
export function cardArt(card: Card): CardArt {
  const digits = cardDigits(card);
  const base = { brand: 'Zuz' as const, state: card.status, typeKey: `card.type.${card.type}` as CopyKey, ...(digits ? { masked: `•••• ${digits}` } : {}) };
  if (card.status === 'frozen') return { ...base, dimmed: true, overlayKey: 'card.art.frozen' };
  if (card.status === 'inactive') return { ...base, dimmed: true, overlayKey: 'card.status.inactive' };
  if (card.status === 'closed') return { ...base, dimmed: true, overlayKey: 'card.status.closed' };
  return { ...base, dimmed: false };
}

export function shippingView(card: Card): ShippingView | undefined {
  if (card.type !== 'physical') return undefined;
  return { shipped: Boolean(card.shipping?.trackingUrl), trackingUrl: card.shipping?.trackingUrl, activated: card.status !== 'inactive', pinSet: card.shipping?.pinSet ?? false };
}

const money = (m: { minor: string; currency: string } | undefined, locale: Locale): string | undefined => (m ? format({ minor: BigInt(m.minor), currency: m.currency as 'USD' | 'ILS' }, intlLocale(locale)) : undefined);

/** A physical card that is on its way or in use: no other can be ordered. */
export const holdsPhysical = (cards: readonly Card[]): boolean => cards.some((c) => c.type === 'physical' && c.status !== 'closed');

/**
 * Card home offers an order to a member whose cards are read, with the flag on and no physical card held: the first one beside
 * an open card, and a replacement for a closed physical card also with no card open (T-2244).
 */
export const orderRowShown = (s: CardState): boolean => s.physicalOn && !holdsPhysical(s.cards) && (s.mode === 'ready' || (s.mode === 'none' && s.cards.some((c) => c.type === 'physical')));

const liveVirtual = (cards: readonly Card[]): Card | undefined => cards.find((c) => c.type === 'virtual' && c.status !== 'closed');
/** The virtual card closed last: `GET /cards` lists the newest first, and a member holds one open at a time. */
const closedVirtual = (cards: readonly Card[]): Card | undefined => cards.find((c) => c.type === 'virtual' && c.status === 'closed');

/** T-1778: a new virtual card is offered to a member whose cards are read, with the flag on, a virtual card closed and none open. */
export const newCardOffered = (s: CardState): boolean => s.virtualOn && (s.mode === 'ready' || s.mode === 'none') && closedVirtual(s.cards) !== undefined && !liveVirtual(s.cards);

/** Each phone has its own wallet; adding a card from the web is another flag (`card.webPushProvisioning`). */
const walletFor = (platform: DeviceInfo['platform'] | undefined): Wallet | undefined => (platform === 'ios' ? 'apple' : platform === 'android' ? 'google' : undefined);

/** The wallet button an active card gets, if any. */
export const walletOffered = (s: CardState, card: Card): Wallet | undefined => (card.status === 'active' ? s.wallet : undefined);

/** What the lost screen says will follow: an order is named only when card home offers one with this card closed. */
export const lostBody = (s: CardState, card: Card): CopyKey => {
  const cards = s.cards.map((c): Card => (c.id === card.id ? { ...c, status: 'closed' } : c));
  const mode = cards.some((c) => c.status !== 'closed') ? 'ready' : 'none';
  return orderRowShown({ ...s, cards, mode }) ? 'card.lost.body' : 'card.lost.body.noReplacement';
};

/** The card the activation screen is about: the physical card picked, or else the one that waits to be activated. */
export const activationCard = (cards: readonly Card[], picked: Card | undefined): Card | undefined => (picked?.type === 'physical' ? picked : cards.find((c) => c.type === 'physical' && c.status === 'inactive'));

const NEW_CARD = 'new-card';

/**
 * What a refused or unanswered order says about the order under its key. `unknown`: it may have landed. `kept`: refused before
 * the server looked at the key, so an order sent before stays open. `settled`: no order is waiting under this key.
 * `repeat`: the key was sent before; `earlier`: with details this form may not hold.
 */
function orderOutcome(e: unknown, repeat: boolean, earlier: boolean): 'unknown' | 'kept' | 'settled' {
  const status = (e as { status?: unknown } | null)?.status;
  if (typeof status !== 'number' || status >= 500 || status === 408 || (repeat && (status === 401 || status === 429))) return 'unknown';
  if (repeat && ['CONSENT_REQUIRED', 'FEATURE_OFF', 'RECOVERY_HOLD'].some((code) => errorIs(e, { code }))) return 'kept';
  return earlier && errorIs(e, { code: 'VALIDATION_FAILED' }) ? 'kept' : 'settled';
}

/** Every control as a row, with the funder's lock and a display value. */
export function controlRows(card: Card, locale: Locale): ControlRow[] {
  const c = card.controls;
  const locked = new Set(card.lockedByFunder);
  const under = money(c.agentPurchases.underAmount, locale) ?? '';
  const agent = c.agentPurchases.mode === 'under_amount' ? `${c.agentPurchases.mode}:${under}` : c.agentPurchases.mode;
  const agentText = { key: `card.controls.agent.${c.agentPurchases.mode}` as CopyKey, ...(c.agentPurchases.mode === 'under_amount' ? { params: { amount: under } } : {}) };
  const rows: ControlRow[] = [
    { key: 'atm', label: 'card.controls.atm', value: c.atm, locked: locked.has('atm') },
    { key: 'online', label: 'card.controls.online', value: c.online, locked: locked.has('online') },
    { key: 'dailyLimit', label: 'card.controls.dailyLimit', value: money(c.dailyLimit, locale) ?? '', locked: locked.has('dailyLimit') },
    { key: 'monthlyLimit', label: 'card.controls.monthlyLimit', value: money(c.monthlyLimit, locale) ?? '', locked: locked.has('monthlyLimit') },
    { key: 'blockedMccs', label: 'card.controls.blockedMccs', value: c.blockedMccs.join(', '), locked: locked.has('blockedMccs') },
    { key: 'allowedCountries', label: 'card.controls.allowedCountries', value: (c.allowedCountries ?? []).join(', '), locked: locked.has('allowedCountries') },
    { key: 'agentPurchases', label: 'card.controls.agentPurchases', value: agent, locked: true, text: agentText }, // the funder's alone (REQ-CRD-008)
  ];
  return rows;
}

/** Keys the funder locked, with the one reason the member sees for each (REQ-CRD-005). */
export const lockedReasons = (card: Card): { key: string; reason: CopyKey }[] => card.lockedByFunder.map((key) => ({ key, reason: 'card.locked.hint' }));

/** The first missing field, in form order; a US address needs a state. */
export function addressProblem(a: AddressForm): { field: keyof AddressForm; key: CopyKey } | undefined {
  const required: (keyof AddressForm)[] = ['name', 'line1', 'city', ...(a.country === 'US' ? (['region'] as const) : []), 'postalCode'];
  for (const f of required) if (!a[f].trim()) return { field: f, key: 'card.physical.required' };
  return undefined;
}

export const toShipTo = (a: AddressForm): ShipTo => ({ name: a.name.trim(), line1: a.line1.trim(), ...(a.line2.trim() ? { line2: a.line2.trim() } : {}), city: a.city.trim(), ...(a.region.trim() ? { region: a.region.trim() } : {}), postalCode: a.postalCode.trim(), country: a.country });

// ---- model ------------------------------------------------------------------------------------

/** A step-up still to be given: the server asked for one, the passkey prompt was dismissed, or there is no passkey here. */
export const needsPasskey = (e: unknown): boolean => ['STEP_UP_REQUIRED', 'PASSKEY_CANCELLED', 'NO_PASSKEY'].some((code) => errorIs(e, { code }));

export interface CardModel {
  store: Store<CardState>;
  load(): Promise<void>;
  /** Reads the cards again with what is shown left in place (T-2209). */
  refresh(): Promise<void>;
  select(id: string): void;
  selected(): Card | undefined;
  goVerify(): void;
  freeze(): Promise<void>;
  unfreeze(): Promise<void>;
  /** M23: close the card as lost, stolen or damaged; a physical card then goes straight to the replacement order. */
  reportLost(reason: LostReason): Promise<void>;
  setToggle(key: 'atm' | 'online', value: boolean): Promise<void>;
  setLimit(key: 'dailyLimit' | 'monthlyLimit', amount: { minor: string; currency: 'USD' | 'ILS' } | null): Promise<void>;
  setAddress(patch: Partial<AddressForm>): void;
  orderPhysical(): Promise<void>;
  /** T-1778: a new virtual card in place of the closed one. One key per closed card until its answer is known, also after leaving the screen. */
  getNewCard(): Promise<void>;
  asks: UnansweredAsks['store'];
  /** A new card was answered after its screen was left, and no screen has shown it. */
  newCardLanded(): boolean;
  newCardSeen(): void;
  /** The screen closed: the address is cleared and no answer still on its way is written. */
  close(): void;
  /** Reads the cards again after a conflict whose read failed, and says what they show. */
  checkCards(): Promise<void>;
  setLast4(v: string): void;
  activate(): Promise<void>;
  addToWallet(wallet: Wallet): Promise<void>;
  showDetails(): Promise<{ token: string; expiresAt: string } | undefined>;
  /** After the passkey sheet: clear the flag so the member can retry the action. */
  stepUpDone(): void;
}

export function createCardModel(deps: CardDeps): CardModel {
  const store = createStore<CardState>({ mode: 'loading', cards: [], busy: false, needsStepUp: false, address: EMPTY_ADDRESS, physicalOn: false, virtualOn: false, agenticOn: false, earlier: false, last4: '' });
  const asks = deps.asks ?? unansweredAsks;
  /** Moves on each close: an answer asked for before it is dropped. */
  let screen = 0;
  /** The newest read of the cards: an older one that answers after it is dropped. */
  let reads = 0;
  // An action holds `busy` from its press to its answer: the press ends the word that a new card is ready, and the answer
  // outdates every read of the cards that was asked for before it.
  let busy = false;
  let answered = 0;
  store.subscribe(() => {
    if (store.get().busy === busy) return;
    busy = !busy;
    if (busy) asks.seen(deps.me, NEW_CARD);
    else answered += 1;
  });
  // A change's answer may come without the shipment (T-1976: the processor could not be read after it): the one held stays.
  const merged = (card: Card, held: Card): Card => (card.shipping || !held.shipping ? card : { ...card, shipping: held.shipping });
  const replace = (card: Card) => store.set((s) => ({ ...s, cards: s.cards.some((c) => c.id === card.id) ? s.cards.map((c) => (c.id === card.id ? merged(card, c) : c)) : [card, ...s.cards], selectedId: card.id, mode: 'ready' }));
  const selected = () => {
    const s = store.get();
    return s.closed ?? s.cards.find((c) => c.id === s.selectedId) ?? primaryCard(s.cards);
  };
  const fail = (e: unknown, fallback: CopyKey = 'common.error.generic') => {
    if (needsPasskey(e)) return store.patch({ busy: false, needsStepUp: true });
    store.patch({ busy: false, error: errorIs(e, { code: 'FEATURE_OFF' }) || errorIs(e, { status: 503 }) ? 'common.error.unavailable' : fallback });
  };
  /** T-1755: the next step of a refusal that has one. False: the card's own words go on. */
  const gated = (e: unknown, returnTo: Href): boolean => {
    const next = deps.refusals?.handle(e, returnTo);
    if (next === undefined) return false;
    store.patch({ busy: false, ...(next === 'routed' ? { error: undefined } : { error: next.key, errorVars: next.vars }) });
    return true;
  };
  /** T-2123, T-2141, T-2256: an unfreeze, a raise, a new virtual card and an activation wait out a recovery hold, and the refusal says until when. */
  const held = (e: unknown, returnTo: Href): boolean => errorIs(e, { code: 'RECOVERY_HOLD' }) && gated(e, returnTo);
  const act = async (fn: () => Promise<Card>, notice?: CopyKey) => {
    store.patch({ busy: true, needsStepUp: false, error: undefined, notice: undefined });
    try {
      replace(await fn());
      store.patch({ busy: false, ...(notice ? { notice } : {}) });
    } catch (e) {
      if (!held(e, '/card')) fail(e);
    }
  };
  const patchControls = (patch: CardControlsPatch) => {
    const card = selected();
    if (!card) return Promise.resolve();
    store.patch({ busy: true, needsStepUp: false, error: undefined, notice: undefined });
    return deps.cards
      .updateControls(card.id, patch, deps.newKey())
      .then((c) => {
        replace(c);
        store.patch({ busy: false, notice: 'card.controls.saved' });
      })
      .catch((e: unknown) => {
        if (errorIs(e, { code: 'FORBIDDEN' })) return store.patch({ busy: false, error: 'card.locked.refused' });
        if (!held(e, '/card/controls')) fail(e);
      });
  };

  /** The order landed: the card is on its way and the address is no longer needed. */
  const ordered = () => store.patch({ busy: false, error: undefined, notice: 'card.physical.ordered', address: EMPTY_ADDRESS, orderKey: undefined });
  /** Reads the cards again in place, with `keep` still the card shown if it is there; undefined when the read failed, which changes nothing. */
  const reread = async (asked: number, keep?: string) => {
    try {
      const { items } = await deps.cards.listCards();
      if (asked !== screen) return undefined;
      store.patch({ cards: [...items], mode: items.some((c) => c.status !== 'closed') ? 'ready' : 'none', selectedId: (items.find((c) => c.id === keep) ?? primaryCard(items))?.id });
      if (holdsPhysical(items)) clearKey();
      return items;
    } catch {
      return undefined;
    }
  };
  /** Whether a physical card is now held, by a new read. */
  const rereadPhysical = async (asked: number) => {
    const items = await reread(asked);
    return items && holdsPhysical(items);
  };
  /** Reads the cards again and shows the virtual card that is there. When there is none, `none` is said and the card shown stays: the lost screen must not turn to another one. */
  const showVirtual = async (asked: number, none: CopyKey) => {
    const items = await reread(asked, selected()?.id);
    if (asked !== screen) return;
    const card = items && liveVirtual(items);
    if (card) return store.patch({ busy: false, closed: undefined, selectedId: card.id, notice: 'card.new.exists' });
    store.patch({ busy: false, error: items ? none : 'card.physical.unread' });
  };
  /** What to say after a conflict: an order is called open only when the cards were read and show none. */
  const conflict = (held: boolean | undefined): CopyKey => (held === undefined ? 'card.physical.unread' : held ? 'card.physical.exists' : 'card.physical.settling');

  /** Reads the cards and the flags. `inPlace`: the card picked stays picked, and a failure changes nothing. */
  const readCards = async (inPlace: boolean): Promise<void> => {
    const asked = screen;
    const read = ++reads;
    const before = answered;
    const outdated = () => asked !== screen || read !== reads;
    // What an action answered stands over a read asked for before it (T-2244): the read is dropped and made once more.
    const overtaken = () => answered !== before;
    const again = () => readCards(store.get().mode !== 'loading');
    try {
      const [{ items }, features] = await Promise.all([
        deps.cards.listCards(),
        Promise.resolve()
          .then(deps.capabilities)
          .then((c) => c.features)
          .catch((): Readonly<Record<string, boolean>> => ({})),
      ]);
      if (outdated()) return;
      if (overtaken()) return again();
      const open = items.filter((c) => c.status !== 'closed');
      // A physical card that is there ends any order still waiting.
      if (holdsPhysical(items)) clearKey();
      const earlier = unsettledOrder.get().key !== undefined && store.get().orderKey === undefined;
      const { mode, selectedId } = store.get();
      const picked = inPlace ? items.find((c) => c.id === selectedId)?.id : undefined;
      store.patch({ ...(mode === 'error' ? { error: undefined } : {}), mode: open.length ? 'ready' : 'none', cards: [...items], selectedId: picked ?? primaryCard(open)?.id, physicalOn: features['card.physical'] === true, virtualOn: features['card.virtual'] === true, agenticOn: features['card.agentic'] === true, wallet: features['card.pushProvisioning'] === true ? walletFor(deps.platform) : undefined, earlier });
    } catch (e) {
      if (outdated()) return;
      if (overtaken()) return again();
      if (inPlace) return;
      store.patch({ mode: 'error', error: errorIs(e, { status: 503 }) ? 'common.error.unavailable' : 'common.error.generic' });
    }
  };

  return {
    store,
    selected,
    load() {
      store.patch({ mode: 'loading', error: undefined });
      return readCards(false);
    },
    // While the first read is out there is nothing to leave in place: this one takes its place.
    refresh: () => readCards(store.get().mode !== 'loading'),
    select(id) {
      if (id === store.get().closed?.id) return;
      store.patch({ selectedId: id, closed: undefined, error: undefined, notice: undefined });
    },
    goVerify() {
      deps.router.push(deps.kycHref ?? '/kyc');
    },
    async freeze() {
      const card = selected();
      if (card) await act(() => deps.cards.setStatus(card.id, 'frozen', deps.newKey()));
    },
    async unfreeze() {
      const card = selected();
      if (card) await act(() => deps.cards.setStatus(card.id, 'active', deps.newKey()));
    },
    async reportLost(reason) {
      const card = selected();
      if (!card || card.status === 'closed' || store.get().busy) return;
      const asked = screen;
      const signedIn = signOuts;
      lateReport.set({});
      await act(() => deps.cards.setStatus(card.id, 'closed', deps.newKey(), reason), 'card.lost.done');
      const after = store.get();
      const failed = Boolean(after.error || after.needsStepUp);
      if (asked !== screen && signedIn === signOuts) lateReport.set({ answer: { cardId: card.id, failed, physical: card.type === 'physical' } });
      if (failed) return;
      const stillOpen = after.cards.filter((c) => c.status !== 'closed');
      store.patch({ closed: after.cards.find((c) => c.id === card.id), selectedId: primaryCard(stillOpen)?.id, mode: stillOpen.length ? 'ready' : 'none' });
      // The order screen takes the report's place (T-1958), so back leads to the card screen. A member who has left is not moved.
      if (card.type === 'physical' && after.physicalOn && asked === screen) deps.router.replace(deps.physicalHref ?? '/card/physical');
    },
    setToggle(key, value) {
      return patchControls({ [key]: value });
    },
    setLimit(key, amount) {
      return patchControls({ [key]: amount } as CardControlsPatch);
    },
    setAddress(patch) {
      if (store.get().orderKey) return;
      store.set((s) => ({ ...s, address: { ...s.address, ...patch }, fieldError: undefined, error: undefined }));
    },
    async orderPhysical() {
      const { address, busy, orderKey } = store.get();
      if (busy) return;
      const problem = addressProblem(address);
      if (problem) return store.patch({ fieldError: problem });
      // An order not known to be settled is sent again under its key, so that it stays one order.
      const kept = unsettledOrder.get().key;
      const key = orderKey ?? kept ?? deps.newKey();
      const repeat = orderKey !== undefined || kept !== undefined;
      const earlier = store.get().earlier || (orderKey === undefined && kept !== undefined);
      const asked = screen;
      const signedIn = signOuts;
      unsettledOrder.set({ key });
      store.patch({ busy: true, error: undefined, notice: undefined, orderKey: key });
      try {
        const card = await deps.cards.orderPhysical(toShipTo(address), key);
        dropKey(key);
        if (asked !== screen) return;
        // An old key can answer with a card closed since: that is no order on its way.
        if (card.status === 'closed') return store.patch({ busy: false, orderKey: undefined, earlier: false, error: 'card.physical.closed' });
        replace(card);
        ordered();
      } catch (e) {
        const outcome = orderOutcome(e, repeat, earlier);
        const exists = errorIs(e, { status: 409 }) || errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' });
        // A conflict on a repeat can be the earlier order still being settled, so its key is not dropped for it.
        if (outcome === 'settled' && !(exists && repeat)) dropKey(key);
        if (asked !== screen) return;
        // Stored again: a late answer to an earlier send under this key may have dropped it.
        if (signedIn === signOuts && (outcome !== 'settled' || (exists && repeat))) unsettledOrder.set({ key });
        // Before anything is said about an order that may have landed, the cards are read again.
        const held = outcome !== 'settled' || exists || repeat ? await rereadPhysical(asked) : false;
        if (asked !== screen) return;
        if (outcome === 'unknown') return held ? ordered() : store.patch({ busy: false, error: 'card.physical.unconfirmed' });
        // A conflict on a repeat is a card ordered under another key, so it is not this order.
        if (held && repeat && !exists) return ordered();
        store.patch({ busy: false, orderKey: undefined, earlier: outcome === 'kept' || (exists && repeat && !held) });
        if (exists) return store.patch({ error: conflict(held) });
        if (errorIs(e, { code: 'FORBIDDEN' })) return deps.router.push(deps.kycHref ?? '/kyc');
        if (gated(e, deps.physicalHref ?? '/card/physical')) return;
        if (errorIs(e, { code: 'CONSENT_REQUIRED' })) return store.patch({ error: 'payout.error.consent' });
        if (errorIs(e, { code: 'FEATURE_OFF' })) store.patch({ physicalOn: false });
        fail(e);
      }
    },
    async checkCards() {
      if (store.get().busy) return;
      const asked = screen;
      store.patch({ busy: true });
      const held = await rereadPhysical(asked);
      if (asked !== screen) return;
      store.patch({ busy: false, error: conflict(held), ...(held ? { earlier: false } : {}) });
    },
    async getNewCard() {
      const s = store.get();
      const old = closedVirtual(s.cards);
      if (s.busy || !old || !newCardOffered(s)) return;
      const asked = screen;
      // The word that the card is closed stays beside whatever this comes to.
      store.patch({ busy: true, needsStepUp: false, error: undefined, notice: s.notice === 'card.lost.done' ? s.notice : undefined });
      try {
        const card = await asks.send({ member: deps.me, kind: NEW_CARD, intent: [old.id] }, deps.newKey, deps.cards.replaceVirtual, (c) => typeof c?.id === 'string' && typeof c.status === 'string', { gone: () => asked !== screen });
        if (asked !== screen) return;
        // A repeat can be answered with a card closed since: that is no new card.
        if (card.status === 'closed') return await showVirtual(asked, 'card.physical.closed');
        replace(card);
        store.patch({ busy: false, closed: undefined, notice: 'card.new.done' });
      } catch (e) {
        if (asked !== screen) return;
        if (errorIs(e, { status: 409 })) return showVirtual(asked, 'card.new.settling');
        if (!madeNothing(e)) return store.patch({ busy: false, error: 'card.new.unconfirmed' });
        if (errorIs(e, { code: 'CONSENT_REQUIRED' })) return store.patch({ busy: false, error: 'payout.error.consent' });
        if (errorIs(e, { code: 'FEATURE_OFF' })) store.patch({ virtualOn: false });
        if (held(e, '/card')) return;
        if (!errorIs(e, { code: 'FORBIDDEN' })) return fail(e);
        store.patch({ busy: false });
        deps.router.push(deps.kycHref ?? '/kyc');
      }
    },
    asks: asks.store,
    newCardLanded: () => asks.landed(deps.me, NEW_CARD),
    newCardSeen: () => asks.seen(deps.me, NEW_CARD),
    close() {
      screen += 1;
      store.patch({ busy: false, address: EMPTY_ADDRESS, orderKey: undefined, earlier: false, fieldError: undefined, error: undefined, notice: undefined });
    },
    setLast4(v) {
      store.patch({ last4: v.replace(/\D/g, '').slice(0, 4), error: undefined });
    },
    async activate() {
      const card = activationCard(store.get().cards, selected());
      const last4 = store.get().last4;
      if (!card || last4.length !== 4) return store.patch({ error: 'card.activate.wrong' });
      store.patch({ busy: true, needsStepUp: false, error: undefined, notice: undefined });
      try {
        replace(await deps.cards.activate(card.id, last4, deps.newKey()));
        store.patch({ busy: false, notice: 'card.activate.done', last4: '' });
      } catch (e) {
        if (errorIs(e, { code: 'VALIDATION_FAILED' })) return store.patch({ busy: false, error: 'card.activate.wrong' });
        if (!held(e, '/card/activate')) fail(e);
      }
    },
    async addToWallet(wallet) {
      const card = selected();
      if (!card) return;
      const asked = screen;
      store.patch({ busy: true, needsStepUp: false, error: undefined, notice: undefined, payload: undefined });
      try {
        const payload = await deps.cards.startProvisioning(card.id, wallet, deps.deviceId(), {}, deps.newKey());
        store.patch({ busy: false, payload, notice: 'card.wallet.added' });
      } catch (e) {
        // A screen that was left moves nobody.
        if (asked === screen && gated(e, '/card')) return;
        if (errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' })) return store.patch({ busy: false, notice: 'card.wallet.already' });
        if (errorIs(e, { code: 'FEATURE_OFF' })) store.patch({ wallet: undefined });
        fail(e);
      }
    },
    async showDetails() {
      const card = selected();
      if (!card) return undefined;
      store.patch({ needsStepUp: false, error: undefined });
      try {
        return await deps.cards.detailsToken(card.id);
      } catch (e) {
        fail(e);
        return undefined;
      }
    },
    stepUpDone() {
      store.patch({ needsStepUp: false });
    },
  };
}
