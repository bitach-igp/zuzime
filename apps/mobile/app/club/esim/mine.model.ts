// "My eSIMs" view model (T-1837, REQ-ESIM-001, REQ-ESIM-003): the member's eSIM orders that are ready or on their way, newest first
// as the server lists them, and what an order's usage reads as.
import { errorIs, within, type AddonOrderDetail, type ClubApi } from '../../../src/api.ts';
import type { CopyKey } from '../../../src/i18n.ts';
import { createStore, type Store } from '../../../src/model.ts';
import { href, type Router } from '../../../src/navigation.ts';

export interface UsageView {
  remainingGb: number;
  totalGb: number;
  pctLeft: number;
  daysLeft: number;
  low: boolean;
  expiring: boolean;
  expired: boolean;
  /** When the provider was last asked, where the order says so. */
  polledAt?: string | undefined;
}

const DAY_MS = 86_400_000;
const round1 = (n: number) => Math.round(n * 10) / 10;

export function usageView(u: { usedMb: number; totalMb: number; expiresAt: string; polledAt?: string | undefined }, now: Date): UsageView {
  const remainingMb = Math.max(0, u.totalMb - u.usedMb);
  const pctLeft = u.totalMb > 0 ? Math.round((remainingMb / u.totalMb) * 100) : 0;
  const msLeft = Date.parse(u.expiresAt) - now.getTime();
  const daysLeft = msLeft <= 0 ? 0 : Math.ceil(msLeft / DAY_MS);
  const expired = msLeft <= 0 || remainingMb === 0;
  return { remainingGb: round1(remainingMb / 1024), totalGb: round1(u.totalMb / 1024), pctLeft, daysLeft, low: !expired && pctLeft < 20, expiring: !expired && daysLeft <= 3, expired, ...(u.polledAt ? { polledAt: u.polledAt } : {}) };
}

/** An eSIM the member has or is getting: one that could not be bought, or was refunded, is not listed. */
export const isMine = (o: Pick<AddonOrderDetail, 'kind' | 'state'>): boolean => o.kind === 'esim' && o.state !== 'failed' && o.state !== 'refunded';

export interface MineRow {
  id: string;
  title: string;
  /** Not ready to install yet. */
  onItsWay: boolean;
  usage?: UsageView | undefined;
}

export interface MineState {
  status: 'idle' | 'loading' | 'ready' | 'empty' | 'error';
  rows: MineRow[];
  /** Where the next page starts, when there is one. */
  next?: string | undefined;
  loadingMore: boolean;
  error?: CopyKey | undefined;
}

export interface MineModel {
  store: Store<MineState>;
  load(): Promise<void>;
  /** Appends the next page. */
  more(): Promise<void>;
  /** A ready eSIM opens its usage; one on its way opens the install screen, which follows it. */
  open(id: string): void;
  seePlans(): void;
}

export function createMineModel(deps: { club: ClubApi; router: Router; now: () => Date }): MineModel {
  const store = createStore<MineState>({ status: 'idle', rows: [], loadingMore: false });
  /** Moves with each load: only the newest one and its pages are shown. */
  let loads = 0;

  const failure = (e: unknown): CopyKey => (errorIs(e, { code: 'PROVIDER_UNAVAILABLE' }) || errorIs(e, { code: 'FEATURE_OFF' }) || errorIs(e, { status: 503 }) ? 'common.error.unavailable' : 'common.error.generic');

  const row = (o: AddonOrderDetail): MineRow => ({
    id: o.id,
    title: o.title,
    onItsWay: o.state !== 'fulfilled',
    ...(o.state === 'fulfilled' && o.usage ? { usage: usageView(o.usage, deps.now()) } : {}),
  });

  /** The rows from `cursor` on, reading past a page that has none to show. */
  async function page(cursor: string | undefined): Promise<{ rows: MineRow[]; next: string | undefined }> {
    let next = cursor;
    do {
      const from = next;
      const got = await within((signal) => deps.club.listAddonOrders({ kind: 'esim', ...(from ? { cursor: from } : {}) }, signal));
      next = got.nextCursor;
      const rows = got.items.filter(isMine).map(row);
      if (rows.length) return { rows, next };
    } while (next);
    return { rows: [], next };
  }

  return {
    store,

    async load() {
      const at = ++loads;
      store.patch({ status: 'loading', error: undefined, loadingMore: false });
      try {
        const { rows, next } = await page(undefined);
        if (at !== loads) return;
        store.patch({ status: rows.length ? 'ready' : 'empty', rows, next });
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
        store.patch({ rows: [...store.get().rows, ...got.rows], next: got.next, loadingMore: false });
      } catch (e) {
        if (at !== loads) return;
        store.patch({ error: failure(e), loadingMore: false });
      }
    },

    open(id) {
      const found = store.get().rows.find((r) => r.id === id);
      if (!found) return;
      deps.router.push(href(found.onItsWay ? '/club/esim/install' : '/club/esim/usage', { order: id }));
    },

    seePlans() {
      deps.router.push('/club/esim');
    },
  };
}
