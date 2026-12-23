// eSIM view model for M26 plans, M27 install and M28 usage (T-0713, REQ-ESIM-001). Buying is an
// add-on order (T-0711) charged to the wallet or covered by the monthly credit (REQ-ESIM-002).
import { fromWire, zero, type Money } from '@zuz/domain';
import type { EsimUsage } from '@zuz/ports';
import { definiteRefusal, errorIs, type AddonOrder, type CatalogueItem, type ClubApi, type EsimUsageApi } from '../../src/api.ts';
import { supportsOneTapInstall, type Device } from '../../src/device.ts';
import type { CopyKey } from '../../src/i18n.ts';
import type { Opener } from '../../src/linking.ts';
import { createStore, type Store } from '../../src/model.ts';
import { finish, href, type Router } from '../../src/navigation.ts';
import { createAskGate, unansweredAsks, type Ask, type UnansweredAsks } from '../../src/unanswered-asks.ts';

export interface PlanRow {
  sku: string;
  title: string;
  price: Money;
  dataGb: number | undefined;
  days: number | undefined;
  covered: boolean;
}

export interface Checkout {
  plan: PlanRow;
  creditApplied: boolean;
  total: Money;
}

export interface OrderView {
  id: string;
  state: AddonOrder['state'];
  iccid?: string | undefined;
  installUrl?: string | undefined;
  /** The plan's title, to tell two held orders apart. */
  plan?: string | undefined;
}

export interface InstallView {
  oneTap: boolean;
  installUrl: string;
  /** Activation code for the QR and the manual path. */
  lpa: string;
  steps: 'install.steps.ios' | 'install.steps.android';
}

export interface UsageView {
  iccid: string;
  remainingGb: number;
  totalGb: number;
  pctLeft: number;
  daysLeft: number;
  low: boolean;
  expiring: boolean;
  expired: boolean;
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
  install?: InstallView | undefined;
  usage?: UsageView | undefined;
  copied: boolean;
  error?: CopyKey | undefined;
}

export interface EsimDeps {
  club: ClubApi;
  esim: EsimUsageApi;
  device: Device;
  opener: Opener;
  router: Router;
  now: () => Date;
  newKey: () => string;
  /** The signed-in party, whose keys these are. */
  member?: () => string;
  asks?: UnansweredAsks;
}

const GB = /(\d+(?:\.\d+)?)\s*GB/i;
const DAYS = /(\d+)\s*(?:days?|d)\b/i;

export function planRow(item: CatalogueItem): PlanRow {
  const gb = GB.exec(item.title)?.[1];
  const days = DAYS.exec(item.title)?.[1];
  return { sku: item.sku, title: item.title, price: fromWire(item.price), dataGb: gb ? Number(gb) : undefined, days: days ? Number(days) : undefined, covered: item.creditApplies === true };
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

const DAY_MS = 86_400_000;
const round1 = (n: number) => Math.round(n * 10) / 10;

export function usageView(u: EsimUsage, now: Date): UsageView {
  const remainingMb = Math.max(0, u.totalMb - u.usedMb);
  const pctLeft = u.totalMb > 0 ? Math.round((remainingMb / u.totalMb) * 100) : 0;
  const msLeft = Date.parse(u.expiresAt) - now.getTime();
  const daysLeft = msLeft <= 0 ? 0 : Math.ceil(msLeft / DAY_MS);
  const expired = msLeft <= 0 || remainingMb === 0;
  return { iccid: u.iccid, remainingGb: round1(remainingMb / 1024), totalGb: round1(u.totalMb / 1024), pctLeft, daysLeft, low: !expired && pctLeft < 20, expiring: !expired && daysLeft <= 3, expired };
}

/** A purchased order: `n` counts the purchases as they were asked, `unseen` is one answered after its screen had closed. */
export interface HeldOrder {
  order: OrderView;
  n: number;
  unseen: boolean;
}

/** What to say of a purchase that did not end in an eSIM. */
export type LateWord = 'esim.late.unconfirmed' | 'esim.unconfirmed' | 'esim.refunded' | 'esim.failed';

/**
 * The orders bought in this run, newest first (T-1958, T-1963): every screen makes its own model, so the install screen and the
 * plans read them here. `open` is the one the install screen shows. Held in memory only; "Installed" drops its order, a new
 * purchase that went through drops those the member had seen when it was asked, a sign-out drops all.
 */
export const heldPurchases = createStore<{ orders: readonly HeldOrder[]; open?: string | undefined; failed?: LateWord | undefined }>({ orders: [] });
let purchases = 0;
let signOuts = 0;
/** For a sign-out: an answer that arrives after it is not kept. */
export const forgetEsimPurchase = (): void => {
  signOuts += 1;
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
  /** Whether a purchase has no answer: of the plan at checkout (`this`), or only of another one. */
  openLine(): 'this' | 'other' | undefined;
  /** Opens the install screen for a held order. */
  openOrder(id: string): void;
  /** The install screen showed its order. */
  shown(): void;
  loadUsage(iccid: string): Promise<void>;
  topUp(): void;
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

  const failure = (e: unknown): CopyKey =>
    errorIs(e, { code: 'PROVIDER_UNAVAILABLE' }) || errorIs(e, { code: 'FEATURE_OFF' }) || errorIs(e, { status: 503 }) ? 'common.error.unavailable' : errorIs(e, { code: 'NOT_FOUND' }) ? 'checkout.notFound' : 'common.error.generic';

  const installFor = (order: OrderView): InstallView | undefined => {
    if (!order.installUrl) return undefined;
    const lpa = lpaFromInstallUrl(order.installUrl) ?? order.installUrl;
    return { oneTap: supportsOneTapInstall(deps.device.info), installUrl: order.installUrl, lpa, steps: deps.device.info.platform === 'ios' ? 'install.steps.ios' : 'install.steps.android' };
  };

  const held = heldPurchases.get();
  const bought = (held.orders.find((h) => h.order.id === held.open) ?? held.orders[0])?.order;
  const install = bought ? installFor(bought) : undefined;
  if (bought) store.patch({ order: bought, ...(install ? { install } : {}) });

  return {
    store,

    close() {
      screen += 1;
      // A late order with no install details has no row to open: the line on this screen was all there is to say of it.
      const cur = heldPurchases.get();
      if (cur.orders.some((h) => h.unseen && !h.order.installUrl)) heldPurchases.set({ ...cur, orders: cur.orders.map((h) => (h.order.installUrl ? h : { ...h, unseen: false })) });
    },

    openLine() {
      if (!asks.open(member(), 'esim')) return undefined;
      const sku = store.get().checkout?.plan.sku;
      return !sku || asks.keyOf(askFor(sku)) !== undefined ? 'this' : 'other';
    },

    openOrder(id) {
      heldPurchases.set({ ...heldPurchases.get(), open: id });
      deps.router.push('/club/esim/install');
    },

    shown() {
      const id = store.get().order?.id;
      const cur = heldPurchases.get();
      if (cur.orders.some((h) => h.unseen && h.order.id === id)) heldPurchases.set({ ...cur, orders: cur.orders.map((h) => (h.order.id === id ? { ...h, unseen: false } : h)) });
    },

    async loadPlans() {
      store.patch({ status: 'loading', error: undefined, notCapable: !deps.device.info.esimCapable });
      try {
        const [page, caps] = await Promise.all([deps.club.listCatalogue(), deps.club.getCapabilities().catch(() => undefined)]);
        const plans = page.items.filter((i) => i.kind === 'esim').map(planRow);
        const ent = caps?.entitlements['esim.data'];
        const credit = ent ? { remaining: Number(ent.remaining), unit: ent.unit ?? 'GB' } : undefined;
        store.patch({ status: plans.length ? 'ready' : 'empty', plans, ...(credit ? { credit } : {}) });
      } catch (e) {
        store.patch({ status: 'error', error: failure(e) });
      }
    },

    select(sku) {
      const plan = store.get().plans.find((p) => p.sku === sku);
      if (!plan) return store.patch({ error: 'checkout.notFound' });
      checkoutKey = deps.newKey();
      const creditApplied = plan.covered && (store.get().credit?.remaining ?? 0) > 0;
      store.patch({ checkout: { plan, creditApplied, total: creditApplied ? zero(plan.price.currency) : plan.price }, error: undefined, order: undefined, install: undefined });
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
      if (!gate.press(ask)) return;
      store.patch({ busy: true, error: undefined });
      const asked = screen;
      const signedIn = signOuts;
      const n = ++purchases;
      const before = heldPurchases.get().orders;
      const seen = new Set(before.filter((h) => !h.unseen).map((h) => h.n));
      heldPurchases.set({ orders: before });
      const hold = (order: OrderView, unseen: boolean) => {
        if (signedIn !== signOuts) return;
        const cur = heldPurchases.get();
        // By the order of asking: an older answer that arrives last never takes a newer order's place.
        // Only now do the orders seen before it go: one that fails or is lost takes no install details with it.
        heldPurchases.set({ ...cur, orders: [...cur.orders.filter((h) => !seen.has(h.n)), { order, n, unseen }].sort((a, b) => b.n - a.n) });
      };
      const say = (word: LateWord) => {
        if (signedIn === signOuts) heldPurchases.set({ ...heldPurchases.get(), failed: word });
      };
      const plan = s.checkout.plan.title;
      const quoted = checkoutKey;
      try {
        const o = await asks.send(
          ask,
          () => quoted,
          (key) => {
            // The key that goes out is this checkout's from here on: a second press answers the same order.
            checkoutKey = key;
            return deps.club.createAddonOrder({ sku }, key);
          },
          (a) => typeof a?.id === 'string' && a.id !== '' && typeof a.state === 'string',
        );
        const order: OrderView = { id: o.id, state: o.state, plan, ...(o.fulfilment?.iccid ? { iccid: o.fulfilment.iccid } : {}), ...(o.fulfilment?.installUrl ? { installUrl: o.fulfilment.installUrl } : {}) };
        if (o.state === 'failed' || o.state === 'refunded') {
          // Nothing was bought, so the next press is a new purchase, once this has been read.
          if (checkoutKey !== undefined) checkoutKey = deps.newKey();
          gate.pause();
          const word = o.state === 'refunded' ? 'esim.refunded' : 'esim.failed';
          store.patch({ busy: false, order: undefined, install: undefined, copied: false, ...(asked === screen ? { error: word } : {}) });
          if (asked !== screen) say(word);
          return;
        }
        const install = installFor(order);
        store.patch({ busy: false, order, ...(install ? { install } : { install: undefined }), copied: false });
        hold(order, asked !== screen);
        if (asked !== screen) return;
        deps.router.push('/club/esim/install');
      } catch (e) {
        const conflict = errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' }) && definiteRefusal(e) !== undefined;
        if (conflict) {
          if (checkoutKey !== undefined) checkoutKey = deps.newKey();
          gate.pause();
        }
        // With the key open, the screen's own line says there was no answer, here or on return.
        const open = asks.keyOf(ask) !== undefined && !definiteRefusal(e);
        store.patch({ busy: false, error: conflict ? 'esim.unconfirmed' : open ? undefined : failure(e) });
        if (asked !== screen && asks.keyOf(ask) === undefined) say(conflict ? 'esim.unconfirmed' : 'esim.late.unconfirmed');
      }
    },

    async installOneTap() {
      const i = store.get().install;
      if (!i) return;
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
      const iccid = store.get().order?.iccid;
      // Where the member lands: the usage screen, or the club. Nothing of the purchase stays behind it (T-1958).
      const to = iccid ? href('/club/esim/usage', { iccid }) : '/club';
      const id = store.get().order?.id;
      heldPurchases.set({ ...heldPurchases.get(), orders: heldPurchases.get().orders.filter((h) => h.order.id !== id), open: undefined });
      finish(deps.router, '/club');
      if (to !== '/club') deps.router.push(to);
    },

    async loadUsage(iccid) {
      store.patch({ status: 'loading', error: undefined });
      try {
        const u = await deps.esim.getUsage(iccid);
        store.patch({ status: 'ready', usage: usageView(u, deps.now()) });
      } catch (e) {
        store.patch({ status: 'error', error: failure(e) });
      }
    },

    topUp() {
      const iccid = store.get().usage?.iccid;
      deps.router.push(href('/club/esim', iccid ? { iccid } : {}));
    },
  };
}
