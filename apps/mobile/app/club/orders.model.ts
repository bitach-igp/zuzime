// Add-on order history view model (T-1838, REQ-MKT-001): every add-on order of the member, newest first as the server lists them.
// Money is spoken of as paid or returned only where the order says it was taken (`charged`): a price alone takes nothing.
import { format, fromWire, money, type Money } from '@zuz/domain';
import { errorIs, within, type AddonOrderDetail, type ClubApi } from '../../src/api.ts';
import { intlLocale, t, type CopyKey, type Locale } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import { finish, href, type Href, type Router } from '../../src/navigation.ts';

export interface OrderRow {
  id: string;
  title: string;
  createdAt: string;
  /** The state in words. */
  state: CopyKey;
  /** What was taken from the wallet, or zero for an order that asks nothing. Absent where a price has not been taken. */
  paid?: Money | undefined;
  /** The credit the order uses; a refunded order has given it back. */
  credit?: Money | undefined;
  /** What came back to the wallet. */
  returned?: Money | undefined;
  /** The screen the row opens, where it opens one. */
  to?: Href | undefined;
}

function stateOf(state: AddonOrderDetail['state'], taken: boolean, free: boolean): CopyKey {
  if (state === 'fulfilled') return 'orders.state.ready';
  if (state === 'failed') return taken ? 'orders.state.refundDue' : 'orders.state.notBought';
  if (state === 'refunded') return taken ? 'orders.state.refunded' : 'orders.state.notBought';
  // Paid: the money was taken, or there is none to take and the order is past `created`.
  return taken || (free && state !== 'created') ? 'orders.state.onItsWay' : 'orders.state.notPaid';
}

/** A ready eSIM opens its usage and one on its way the install screen. Nothing else has a screen. */
function screenOf(o: AddonOrderDetail): Href | undefined {
  if (o.kind !== 'esim' || o.state === 'failed' || o.state === 'refunded') return undefined;
  return href(o.state === 'fulfilled' ? '/club/esim/usage' : '/club/esim/install', { order: o.id });
}

export function orderRow(o: AddonOrderDetail): OrderRow {
  const price = fromWire(o.price);
  const charged = o.charged ? fromWire(o.charged) : undefined;
  const taken = charged !== undefined && charged.minor > 0n;
  const paid = taken ? charged : price.minor === 0n ? price : undefined;
  const credit = fromWire(o.creditApplied);
  const to = screenOf(o);
  return {
    id: o.id,
    title: o.title,
    createdAt: o.createdAt,
    state: stateOf(o.state, taken, price.minor === 0n),
    ...(paid ? { paid } : {}),
    ...(credit.minor > 0n && o.state !== 'refunded' ? { credit } : {}),
    ...(taken && o.state === 'refunded' ? { returned: charged } : {}),
    ...(to ? { to } : {}),
  };
}

/** The row's words: the date, the state and the credit, and the amount paid at its end. */
export function orderText(r: OrderRow, locale: Locale): { title: string; subtitle: string; trailing?: string } {
  const intl = intlLocale(locale);
  // Isolated, so a Hebrew line keeps each sign beside its figures.
  const signed = (text: string) => `\u2066${text}\u2069`;
  const date = new Date(r.createdAt).toLocaleDateString(intl, { day: 'numeric', month: 'short', year: 'numeric' });
  const state = t(r.state, locale, r.returned ? { amount: signed(`+${format(r.returned, intl)}`) } : {});
  const credit = r.credit ? t('orders.credit', locale, { amount: signed(format(r.credit, intl)) }) : undefined;
  return {
    title: r.title,
    subtitle: [`\u2068${date}\u2069`, state, credit].filter(Boolean).join(' · '),
    ...(r.paid ? { trailing: signed(format(money(-r.paid.minor, r.paid.currency), intl)) } : {}),
  };
}

export interface OrdersState {
  status: 'idle' | 'loading' | 'ready' | 'empty' | 'error';
  rows: OrderRow[];
  /** Where the next page starts, when there is one. */
  next?: string | undefined;
  loadingMore: boolean;
  error?: CopyKey | undefined;
}

export interface OrdersModel {
  store: Store<OrdersState>;
  load(): Promise<void>;
  /** Appends the next page. */
  more(): Promise<void>;
  open(id: string): void;
  /** To the club, where the add-ons are. */
  seeAddons(): void;
}

export function createOrdersModel(deps: { club: ClubApi; router: Router }): OrdersModel {
  const store = createStore<OrdersState>({ status: 'idle', rows: [], loadingMore: false });
  /** Moves with each load: only the newest one and its pages are shown. */
  let loads = 0;

  const failure = (e: unknown): CopyKey => (errorIs(e, { code: 'PROVIDER_UNAVAILABLE' }) || errorIs(e, { status: 503 }) ? 'common.error.unavailable' : 'common.error.generic');
  const page = (cursor: string | undefined) => within((signal) => deps.club.listAddonOrders(cursor ? { cursor } : {}, signal));

  return {
    store,

    async load() {
      const at = ++loads;
      store.patch({ status: 'loading', error: undefined, loadingMore: false });
      try {
        const got = await page(undefined);
        if (at !== loads) return;
        store.patch({ status: got.items.length ? 'ready' : 'empty', rows: got.items.map(orderRow), next: got.nextCursor });
      } catch (e) {
        if (at !== loads) return;
        store.patch({ status: 'error', error: failure(e), rows: [], next: undefined });
      }
    },

    async more() {
      const { next, loadingMore } = store.get();
      if (!next || loadingMore) return;
      const at = loads;
      store.patch({ loadingMore: true, error: undefined });
      try {
        const got = await page(next);
        if (at !== loads) return;
        const rows = store.get().rows;
        const shown = new Set(rows.map((r) => r.id));
        store.patch({ rows: [...rows, ...got.items.filter((o) => !shown.has(o.id)).map(orderRow)], next: got.nextCursor, loadingMore: false });
      } catch (e) {
        if (at !== loads) return;
        store.patch({ error: failure(e), loadingMore: false });
      }
    },

    open(id) {
      const to = store.get().rows.find((r) => r.id === id)?.to;
      if (to) deps.router.push(to);
    },

    seeAddons() {
      finish(deps.router, '/club');
    },
  };
}
