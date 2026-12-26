// eSIM view model for M26 plans, M27 install and M28 usage (T-0713, REQ-ESIM-001). Buying is an
// add-on order (T-0711) charged to the wallet or covered by the monthly credit (REQ-ESIM-002). The install screen follows its order by
// the id in its address (T-1836): the activation code is held in memory only, never logged and never put in a route. Usage is read
// from the order, by its id (T-1837).
import { fromWire, type Money } from '@zuz/domain';
import { definiteRefusal, errorIs, problemMoney, within, type AddonOrder, type AddonOrderDetail, type CatalogueItem, type ClubApi } from '../../src/api.ts';
import { supportsOneTapInstall, type Device } from '../../src/device.ts';
import { unitName, type CopyKey } from '../../src/i18n.ts';
import type { Opener } from '../../src/linking.ts';
import { createStore, type Store } from '../../src/model.ts';
import { finish, href, type Router } from '../../src/navigation.ts';
import type { Refusals } from '../../src/refusals.ts';
import { createAskGate, unansweredAsks, type Ask, type UnansweredAsks } from '../../src/unanswered-asks.ts';
import { isMine, usageView, type UsageView } from './esim/mine.model.ts';

export { usageView, type UsageView };

export interface PlanRow {
  sku: string;
  title: string;
  price: Money;
  dataGb: number | undefined;
  days: number | undefined;
  /** What the server says an order charges now, where the member's credit covers the plan in full or in part (T-1835). */
  priceAfterCredit?: Money | undefined;
}

export interface Checkout {
  plan: PlanRow;
  creditApplied: boolean;
  /** The price shown to agree to: the server's after credit, else the list price. */
  total: Money;
}

/** What a charged order says of itself. `changed`: the charge is not the price shown when it was bought. */
export interface Receipt {
  charged: Money;
  credit: Money;
  changed: boolean;
}

export interface OrderView {
  id: string;
  state: AddonOrder['state'];
  iccid?: string | undefined;
  installUrl?: string | undefined;
  lpa?: string | undefined;
  /** What was taken from the wallet, as the order read says it; absent when nothing was (T-1836). */
  charged?: Money | undefined;
  /** The plan's title, to tell two held orders apart. */
  plan?: string | undefined;
  receipt?: Receipt | undefined;
}

export interface InstallView {
  oneTap: boolean;
  installUrl?: string | undefined;
  /** Activation code for the QR and the manual path. */
  lpa: string;
  steps: 'install.steps.ios' | 'install.steps.android';
}

export type EsimStatus = 'idle' | 'loading' | 'ready' | 'empty' | 'error';

export interface EsimState {
  status: EsimStatus;
  /**
   * This phone cannot hold an eSIM (T-0731). The plans still list, under a warning, because a member can buy one
   * for another device, as the warning says; installing on this phone is what it cannot do.
   */
  notCapable?: boolean;
  plans: PlanRow[];
  credit?: { remaining: number; unit: string };
  checkout?: Checkout | undefined;
  busy: boolean;
  order?: OrderView | undefined;
  /** The price of an order not yet charged, where it is not the one first seen for the plan (T-2208). */
  priceNow?: Money | undefined;
  install?: InstallView | undefined;
  /** The install screen's order: being read for the first time, known, or not one there is to show. */
  lookup?: 'loading' | 'ready' | 'unknown' | undefined;
  /** The last read of the order failed: what is shown is what was known before. */
  readFailed?: boolean | undefined;
  /** The order is still on its way after SLOW_AFTER_MS. */
  slow?: boolean | undefined;
  usage?: UsageView | undefined;
  /** The order the usage screen has read. `usage` is absent until its provider has been asked. */
  usageOrder?: { id: string; state: AddonOrder['state'] } | undefined;
  /** The member has an eSIM, or one on its way. The plans link to "My eSIMs" unless a read has said there is none. */
  hasEsims?: boolean | undefined;
  copied: boolean;
  error?: CopyKey | undefined;
  /** The values of `error`'s sentence, where it has any: the end of a recovery hold. */
  errorVars?: Record<string, string> | undefined;
}

export interface EsimDeps {
  club: ClubApi;
  device: Device;
  opener: Opener;
  router: Router;
  now: () => Date;
  newKey: () => string;
  /** The signed-in party, whose keys these are. */
  member?: () => string;
  asks?: UnansweredAsks;
  /** T-1755: the next step of a consent owed or a recovery hold. The app always gives it. */
  refusals?: Refusals;
}

export const POLL_MS = 3_000;
export const SLOW_POLL_MS = 15_000;
export const SLOW_AFTER_MS = 120_000;
/** An order in one of these states can still change, so the install screen reads it again. */
const ON_ITS_WAY: readonly AddonOrder['state'][] = ['created', 'charged', 'fulfilling'];
/** What an order id looks like. An address holding anything else names no order, and nothing is asked. */
const ORDER_ID = /^[A-Za-z0-9-]+$/;

const GB = /(\d+(?:\.\d+)?)\s*GB/i;
const DAYS = /(\d+)\s*(?:days?|d)\b/i;

export function planRow(item: CatalogueItem): PlanRow {
  const gb = GB.exec(item.title)?.[1];
  const days = DAYS.exec(item.title)?.[1];
  const after = item.priceAfterCredit ? { priceAfterCredit: fromWire(item.priceAfterCredit) } : {};
  return { sku: item.sku, title: item.title, price: fromWire(item.price), dataGb: gb ? Number(gb) : undefined, days: days ? Number(days) : undefined, ...after };
}

const differs = (a: Money, b: Money) => a.minor !== b.minor || a.currency !== b.currency;

/** The API's refusal of a price below the one now (T-2226): no order was made, so nothing was charged. */
const isDearer = (e: unknown): boolean => errorIs(e, { code: 'QUOTE_EXPIRED' }) && definiteRefusal(e) !== undefined;

/** The checkout at the price the refusal gave. A credit only lowers a price, so the list price shown is never below it. */
function repriced(c: Checkout, total: Money): Checkout {
  const price = total.minor > c.plan.price.minor ? total : c.plan.price;
  return { plan: { ...c.plan, price }, total, creditApplied: c.creditApplied && total.minor < price.minor };
}

/** Only a charged order has one: `created` has taken no money, and the failed states are told by what the read says was charged. */
function receiptOf(o: Pick<AddonOrder, 'state'> & Partial<Pick<AddonOrder, 'price' | 'creditApplied'>>, shown: Money): Receipt | undefined {
  if (o.state !== 'charged' && o.state !== 'fulfilling' && o.state !== 'fulfilled') return undefined;
  if (!o.price || !o.creditApplied) return undefined;
  const charged = fromWire(o.price);
  return { charged, credit: fromWire(o.creditApplied), changed: differs(charged, shown) };
}

/** iOS universal links carry the LPA string in `carddata`; Android links may carry it in `lpa` or be the LPA itself. */
export function lpaFromInstallUrl(url: string): string | undefined {
  if (url.startsWith('LPA:')) return url;
  try {
    const u = new URL(url);
    const v = u.searchParams.get('carddata') ?? u.searchParams.get('lpa');
    return v && v.startsWith('LPA:') ? v : undefined;
  } catch {
    return undefined;
  }
}

/** A purchased order: `n` counts the purchases as they were asked, `unseen` is one answered after its screen had closed. */
export interface HeldOrder {
  order: OrderView;
  sku: string;
  n: number;
  unseen: boolean;
  /** The price shown when it was bought. */
  shown?: Money | undefined;
}

/** What is said of a purchase that was answered where no screen could say so. */
export type LateWord = 'esim.was.bought' | 'esim.notConfirmed' | 'esim.price.refused' | 'esim.unconfirmed' | 'esim.refunded' | 'esim.failed';
/** The screen that was attached last: an answer to an earlier one is not in front of the member. */
let newestScreen = 0;

/**
 * The orders bought in this run, newest first (T-1958, T-1963): every screen makes its own model, so the install screen and the
 * plans read them here. `open` is the one last put in front of the member. Held in memory only; "Installed" drops its order, a new
 * purchase that went through drops those the member had seen when it was asked, a read that finds one failed or refunded drops
 * it, a sign-out drops all.
 */
export const heldPurchases = createStore<{ orders: readonly HeldOrder[]; open?: string | undefined }>({ orders: [] });
let purchases = 0;
let signOuts = 0;
/** Orders "Installed" has dropped: a late second answer about one does not bring it back. */
const installedOrders = new Set<string>();
/** By an order's key: the price first seen for its plan, and the price of an order answered with nothing charged (T-2208). */
const openPrices = new Map<string, { first: Money; now?: Money | undefined }>();
/** For a sign-out: an answer that arrives after it is not kept. */
export const forgetEsimPurchase = (): void => {
  signOuts += 1;
  installedOrders.clear();
  openPrices.clear();
  heldPurchases.set({ orders: [] });
};

export interface EsimModel {
  store: Store<EsimState>;
  loadPlans(): Promise<void>;
  select(sku: string): void;
  clearSelection(): void;
  buy(): Promise<void>;
  installOneTap(): Promise<void>;
  copyActivationCode(): Promise<void>;
  installFailed(): void;
  installed(): void;
  /** The plans screen closed: no answer still on its way moves the member. */
  close(): void;
  /** The plans screen is up; the returned call closes it. */
  attach(): () => void;
  /** What was answered where no screen could say so. A screen that asks for these shows them. */
  lateWords(): { id: string; sku: string; word: LateWord }[];
  /** Whether a purchase has no answer: of the plan at checkout (`this`), or only of another one. */
  openLine(): 'this' | 'other' | undefined;
  /** Opens the install screen for a held order. */
  openOrder(id: string): void;
  /**
   * The install screen is up for this order: it is read now, and while it is on its way every POLL_MS, every SLOW_POLL_MS after
   * SLOW_AFTER_MS, only while the app is in front.
   */
  watch(id: string | undefined): void;
  /** The install screen closed: nothing more is read. */
  unwatch(): void;
  /** The app came to the front or left it. */
  setForeground(front: boolean): void;
  /** Reads the order again now, after a failed read. */
  reread(): Promise<void>;
  /** From an address with no order behind it to the plans, with the club behind them. */
  seePlans(): void;
  /** The install screen showed its order. */
  shown(): void;
  /** Asks whether there is anything for "My eSIMs" to show. */
  findMine(): Promise<void>;
  openMine(): void;
  /** Reads the order and shows its usage. */
  loadUsage(orderId: string): Promise<void>;
  /** A new plan is a new eSIM: this opens the plans. */
  buyAnother(): void;
}

export function createEsimModel(deps: EsimDeps): EsimModel {
  const store = createStore<EsimState>({ status: 'idle', plans: [], busy: false, copied: false });
  let checkoutKey: string | undefined;
  /** Moves on each close. */
  let screen = 0;
  const asks = deps.asks ?? unansweredAsks;
  const gate = createAskGate(asks, () => deps.now().getTime());
  const member = () => deps.member?.() ?? 'local';
  const askFor = (sku: string): Ask => ({ member: member(), kind: 'esim', intent: [sku] });
  let mine: number | undefined;
  /** The keys whose words this screen has shown. */
  const shownWords = new Set<string>();
  /** The orders whose other price this screen has said. */
  const priceSaid = new Set<string>();
  /** Moves with each usage read: only the newest one is shown (T-1950). */
  let usageRead = 0;

  const failure = (e: unknown): CopyKey =>
    errorIs(e, { code: 'PROVIDER_UNAVAILABLE' }) || errorIs(e, { code: 'FEATURE_OFF' }) || errorIs(e, { status: 503 }) ? 'common.error.unavailable' : errorIs(e, { code: 'NOT_FOUND' }) ? 'checkout.notFound' : 'common.error.generic';

  const installFor = (order: OrderView): InstallView | undefined => {
    const { installUrl } = order;
    const lpa = order.lpa ?? (installUrl ? (lpaFromInstallUrl(installUrl) ?? installUrl) : undefined);
    if (order.state !== 'fulfilled' || !lpa) return undefined;
    return { oneTap: !!installUrl && supportsOneTapInstall(deps.device.info), installUrl, lpa, steps: deps.device.info.platform === 'ios' ? 'install.steps.ios' : 'install.steps.android' };
  };

  /** The order the install screen follows. `done`: a read has said it will not change. */
  let follow: { id: string; since: number; done: boolean; reading: boolean } | undefined;
  let front = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = (since: number) => deps.now().getTime() - since;

  const schedule = () => {
    clearTimeout(timer);
    if (!follow || follow.done) return;
    timer = setTimeout(() => void read(), waited(follow.since) >= SLOW_AFTER_MS ? SLOW_POLL_MS : POLL_MS);
  };

  const noSuchOrder = () => {
    if (follow) follow.done = true;
    store.patch({ lookup: 'unknown', order: undefined, install: undefined, readFailed: false });
  };

  /** Shows what a read answered, and keeps the held purchase of that order in step with it. */
  const show = (o: AddonOrderDetail) => {
    if (o.kind !== 'esim') return noSuchOrder();
    const cur = heldPurchases.get();
    const known = cur.orders.find((h) => h.order.id === o.id);
    const receipt = receiptOf(o, known?.shown ?? fromWire(o.price));
    const f = o.fulfilment;
    const order: OrderView = {
      id: o.id,
      state: o.state,
      plan: known?.order.plan ?? o.title,
      ...(f?.iccid ? { iccid: f.iccid } : {}),
      ...(f?.installUrl ? { installUrl: f.installUrl } : {}),
      ...(f?.lpa ? { lpa: f.lpa } : {}),
      ...(receipt ? { receipt } : {}),
      ...(o.charged ? { charged: fromWire(o.charged) } : {}),
    };
    store.patch({ lookup: 'ready', order, install: installFor(order), readFailed: false });
    if (follow) follow.done = !ON_ITS_WAY.includes(o.state);
    if (!known) return;
    const gone = o.state === 'failed' || o.state === 'refunded';
    heldPurchases.set({ ...cur, orders: gone ? cur.orders.filter((h) => h !== known) : cur.orders.map((h) => (h === known ? { ...h, order } : h)) });
  };

  async function read() {
    const at = follow;
    if (!at || at.reading || !front) return;
    clearTimeout(timer);
    at.reading = true;
    try {
      const o = await within((signal) => deps.club.getAddonOrder(at.id, signal));
      if (at !== follow) return;
      show(o);
    } catch (e) {
      if (at !== follow) return;
      if (errorIs(e, { code: 'NOT_FOUND' })) noSuchOrder();
      else store.patch({ readFailed: true });
    } finally {
      at.reading = false;
    }
    store.patch({ slow: !at.done && waited(at.since) >= SLOW_AFTER_MS });
    schedule();
  }

  const unwatch = () => {
    follow = undefined;
    clearTimeout(timer);
  };

  /** The steps on the screen, or "Installed", say it: no word is owed of the purchase of that plan. */
  const tellBought = (id: string | undefined) => {
    const sku = heldPurchases.get().orders.find((h) => h.order.id === id)?.sku;
    asks.words(member(), 'esim').forEach((w) => w.word === 'esim.was.bought' && w.intent[0] === sku && asks.told(w.key));
  };

  const close = () => {
    screen += 1;
    shownWords.forEach((key) => asks.told(key));
    shownWords.clear();
    // A late order with no install details has no row to open: the line on this screen was all there is to say of it.
    const cur = heldPurchases.get();
    if (cur.orders.some((h) => h.unseen && !h.order.installUrl)) heldPurchases.set({ ...cur, orders: cur.orders.map((h) => (h.order.installUrl ? h : { ...h, unseen: false })) });
  };

  async function loadPlans() {
    store.patch({ status: 'loading', error: undefined, notCapable: !deps.device.info.esimCapable });
    try {
      const [page, caps] = await Promise.all([deps.club.listCatalogue(), deps.club.getCapabilities().catch(() => undefined)]);
      const plans = page.items.filter((i) => i.kind === 'esim').map(planRow);
      const ent = caps?.entitlements['esim.dataGb'];
      const credit = ent ? { remaining: Number(ent.remaining), unit: unitName(ent.unit ?? 'GB') } : undefined;
      store.patch({ status: plans.length ? 'ready' : 'empty', plans, ...(credit ? { credit } : {}) });
    } catch (e) {
      store.patch({ status: 'error', error: failure(e) });
    }
  }

  return {
    store,

    attach() {
      mine = ++newestScreen;
      return close;
    },

    lateWords() {
      return asks.words(member(), 'esim').map((w) => {
        shownWords.add(w.key);
        return { id: w.key, sku: w.intent[0]!, word: w.word as LateWord };
      });
    },

    close,

    openLine() {
      if (!asks.open(member(), 'esim')) return undefined;
      const sku = store.get().checkout?.plan.sku;
      return !sku || asks.keyOf(askFor(sku)) !== undefined ? 'this' : 'other';
    },

    openOrder(id) {
      heldPurchases.set({ ...heldPurchases.get(), open: id });
      deps.router.push(href('/club/esim/install', { order: id }));
    },

    watch(id) {
      unwatch();
      if (!id || !ORDER_ID.test(id)) return noSuchOrder();
      // What this run already knows of the order shows while it is read.
      const kept = heldPurchases.get().orders.find((h) => h.order.id === id)?.order;
      store.patch({ lookup: kept ? 'ready' : 'loading', order: kept, install: kept ? installFor(kept) : undefined, readFailed: false, slow: false });
      follow = { id, since: deps.now().getTime(), done: false, reading: false };
      void read();
    },

    unwatch,

    setForeground(next) {
      if (next === front) return;
      front = next;
      if (!front) clearTimeout(timer);
      else if (follow && !follow.done) void read();
    },

    reread: read,

    seePlans() {
      finish(deps.router, '/club');
      deps.router.push('/club/esim');
    },

    shown() {
      const id = store.get().order?.id;
      const cur = heldPurchases.get();
      tellBought(id);
      if (cur.orders.some((h) => h.unseen && h.order.id === id)) heldPurchases.set({ ...cur, orders: cur.orders.map((h) => (h.order.id === id ? { ...h, unseen: false } : h)) });
    },

    loadPlans,

    select(sku) {
      const plan = store.get().plans.find((p) => p.sku === sku);
      if (!plan) return store.patch({ error: 'checkout.notFound' });
      checkoutKey = deps.newKey();
      const checkout: Checkout = { plan, creditApplied: plan.priceAfterCredit !== undefined, total: plan.priceAfterCredit ?? plan.price };
      store.patch({ checkout, error: undefined, order: undefined, priceNow: undefined, install: undefined });
    },

    clearSelection() {
      checkoutKey = undefined;
      store.patch({ checkout: undefined, error: undefined });
    },

    async buy() {
      const s = store.get();
      if (!s.checkout || !checkoutKey || s.busy) return;
      const { sku } = s.checkout.plan;
      const ask = askFor(sku);
      if (asks.full(ask)) return store.patch({ error: 'esim.full' });
      // The line may have promised to finish a purchase that has been answered since: this press says how it went and buys nothing.
      const owed = asks.words(ask.member, 'esim').find((w) => w.intent[0] === sku);
      if (owed) {
        const open = owed.word === 'esim.notConfirmed';
        const price = open ? openPrices.get(owed.key) : undefined;
        store.patch({ error: owed.word as LateWord, priceNow: price?.now && differs(price.now, price.first) ? price.now : undefined });
        asks.told(owed.key);
        // An order not confirmed is still the one this plan's key names.
        checkoutKey = open ? owed.key : deps.newKey();
        gate.pause();
        return;
      }
      if (!gate.press(ask)) return;
      // Finishing an earlier try is not a new purchase.
      const repeat = asks.keyOf(ask) !== undefined;
      store.patch({ busy: true, error: undefined, priceNow: undefined });
      const asked = screen;
      const current = () => asked === screen && (mine === undefined || mine === newestScreen);
      const signedIn = signOuts;
      const n = ++purchases;
      const before = heldPurchases.get().orders;
      const seen = new Set(before.filter((h) => !h.unseen).map((h) => h.n));
      heldPurchases.set({ orders: before });
      const hold = (order: OrderView, unseen: boolean) => {
        if (signedIn !== signOuts || (unseen && installedOrders.has(order.id))) return;
        const cur = heldPurchases.get();
        const known = cur.orders.find((h) => h.order.id === order.id);
        // Only a new order with its install details takes the place of those seen before it, never of the one the member opened.
        const replaces = !repeat && !known && order.installUrl !== undefined;
        const rest = cur.orders.filter((h) => h.order.id !== order.id && !(replaces && seen.has(h.n) && h.order.id !== cur.open));
        // By the order of asking: an older answer that arrives last never takes a newer order's place.
        const entry = { order, sku, n: known?.n ?? n, unseen: unseen && (known?.unseen ?? true), shown };
        // Answered in front of the member, it is the order the install screen shows, whatever was asked after it.
        heldPurchases.set({ orders: [...rest, entry].sort((a, b) => b.n - a.n), open: unseen ? cur.open : order.id });
      };
      const plan = s.checkout.plan.title;
      const { total } = s.checkout;
      /** The price first seen under the key that goes out: what an order found under it is compared with. */
      let shown = total;
      /** The most a new order may cost: the lower of that and the total on the screen. */
      let ceiling = total;
      let sent = '';
      const quoted = checkoutKey;
      try {
        const o = await asks.send(
          ask,
          () => quoted,
          (key) => {
            // The key that goes out is this checkout's from here on: a second press answers the same order.
            checkoutKey = key;
            sent = key;
            shown = openPrices.get(key)?.first ?? total;
            openPrices.set(key, { first: shown });
            ceiling = shown.currency === total.currency && shown.minor < total.minor ? shown : total;
            return deps.club.createAddonOrder({ sku, expectedPrice: ceiling }, key);
          },
          (a) => typeof a?.id === 'string' && a.id !== '' && typeof a.state === 'string',
          {
            gone: () => !current(),
            refused: isDearer,
            word: (ending): LateWord => {
              if ('error' in ending) return errorIs(ending.error, { code: 'IDEMPOTENCY_CONFLICT' }) ? 'esim.unconfirmed' : isDearer(ending.error) ? 'esim.price.refused' : 'esim.failed';
              const { state } = ending.answer;
              return state === 'refunded' ? 'esim.refunded' : state === 'failed' ? 'esim.failed' : state === 'created' ? 'esim.notConfirmed' : 'esim.was.bought';
            },
          },
        );
        // An order at the price just asked for is at a price this screen showed.
        if (o.price && !differs(fromWire(o.price), ceiling)) shown = ceiling;
        const receipt = receiptOf(o, shown);
        const order: OrderView = { id: o.id, state: o.state, plan, ...(o.fulfilment?.iccid ? { iccid: o.fulfilment.iccid } : {}), ...(o.fulfilment?.installUrl ? { installUrl: o.fulfilment.installUrl } : {}), ...(receipt ? { receipt } : {}) };
        if (o.state === 'failed' || o.state === 'refunded') {
          // Nothing was bought, so the next press is a new purchase, once this has been read.
          if (checkoutKey !== undefined) checkoutKey = deps.newKey();
          gate.pause();
          store.patch({ busy: false, order: undefined, install: undefined, copied: false, error: o.state === 'refunded' ? 'esim.refunded' : 'esim.failed' });
          return;
        }
        // Nothing charged and no eSIM: not a purchase. The member stays on the plan and the key stays with it.
        if (o.state === 'created') {
          const price = o.price ? fromWire(o.price) : undefined;
          openPrices.set(sent, { first: shown, now: price });
          const priceNow = price && differs(price, shown) ? price : undefined;
          // The next press would pay the other price, so it has to be read first.
          if (priceNow) {
            priceSaid.add(o.id);
            gate.pause();
          }
          store.patch({ busy: false, order: undefined, priceNow, install: undefined, copied: false, error: 'esim.notConfirmed' });
          return;
        }
        const install = installFor(order);
        store.patch({ busy: false, order, ...(install ? { install } : { install: undefined }), copied: false });
        hold(order, !current());
        if (!current()) return;
        // Another price is said here first; a next press, with the same key, goes on.
        if (receipt?.changed && !priceSaid.has(o.id)) {
          priceSaid.add(o.id);
          gate.pause();
          return;
        }
        deps.router.push(href('/club/esim/install', { order: order.id }));
      } catch (e) {
        const dearer = isDearer(e);
        // The price refused is no longer what is shown under this key: the next press sends the total on its screen.
        if (dearer) openPrices.delete(sent);
        const conflict = errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' }) && definiteRefusal(e) !== undefined;
        if (conflict) {
          if (checkoutKey !== undefined) checkoutKey = deps.newKey();
          gate.pause();
        }
        // A screen that was left moves nobody.
        const next = current() ? deps.refusals?.handle(e, '/club/esim') : undefined;
        if (next !== undefined) return store.patch({ busy: false, ...(next === 'routed' ? { error: undefined } : { error: next.key, errorVars: next.vars }) });
        // With the key open, the screen's own line says there was no answer, here or on return.
        const open = asks.keyOf(ask) !== undefined && !definiteRefusal(e);
        // Another try may have answered it meanwhile: its word is what to say.
        const answered = asks.words(ask.member, 'esim').some((w) => w.intent[0] === sku);
        if (dearer) {
          gate.pause();
          const price = problemMoney(e, 'price');
          if (price) return store.patch({ busy: false, checkout: repriced(s.checkout, price), error: answered ? undefined : 'esim.price.refused' });
          // No price to show: the plans are read again, and one is chosen from them before anything is bought.
          checkoutKey = undefined;
          store.patch({ busy: false, checkout: undefined });
          await loadPlans();
          return store.patch({ error: 'common.error.generic' });
        }
        store.patch({ busy: false, error: conflict ? 'esim.unconfirmed' : open || answered ? undefined : failure(e) });
      }
    },

    async installOneTap() {
      const i = store.get().install;
      if (!i?.installUrl) return;
      await deps.opener.openURL(i.installUrl);
    },

    async copyActivationCode() {
      const i = store.get().install;
      if (!i) return;
      await deps.device.clipboard.copy(i.lpa);
      store.patch({ copied: true });
    },

    installFailed() {
      deps.router.push('/help');
    },

    installed() {
      tellBought(store.get().order?.id);
      const id = store.get().order?.id;
      const order = store.get().order?.state === 'fulfilled' ? id : undefined;
      // Where the member lands: the usage screen, or the club. Nothing of the purchase stays behind it (T-1958).
      const to = order ? href('/club/esim/usage', { order }) : '/club';
      if (id) installedOrders.add(id);
      heldPurchases.set({ ...heldPurchases.get(), orders: heldPurchases.get().orders.filter((h) => h.order.id !== id), open: undefined });
      finish(deps.router, '/club');
      if (to !== '/club') deps.router.push(to);
    },

    async findMine() {
      try {
        const page = await within((signal) => deps.club.listAddonOrders({ kind: 'esim' }, signal));
        // A further page may hold one.
        store.patch({ hasEsims: page.items.some(isMine) || page.nextCursor !== undefined });
      } catch {
        // The plans do not depend on it.
      }
    },

    openMine() {
      deps.router.push('/club/esim/mine');
    },

    async loadUsage(orderId) {
      const read = ++usageRead;
      // The meter of another order goes before this one is asked for (T-1972).
      store.patch({ status: 'loading', error: undefined, ...(store.get().usageOrder?.id === orderId ? {} : { usage: undefined, usageOrder: undefined }) });
      const none = () => store.patch({ status: 'error', error: 'install.none.title', usage: undefined, usageOrder: undefined });
      if (!ORDER_ID.test(orderId)) return none();
      try {
        const o = await within((signal) => deps.club.getAddonOrder(orderId, signal));
        if (read !== usageRead) return;
        if (o.kind !== 'esim') return none();
        const usage = o.state === 'fulfilled' && o.usage ? usageView(o.usage, deps.now()) : undefined;
        store.patch({ status: 'ready', usage, usageOrder: { id: o.id, state: o.state } });
      } catch (e) {
        if (read !== usageRead) return;
        if (errorIs(e, { code: 'NOT_FOUND' })) return none();
        store.patch({ status: 'error', error: failure(e) });
      }
    },

    buyAnother() {
      deps.router.push('/club/esim');
    },
  };
}
