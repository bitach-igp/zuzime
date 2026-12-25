// Settings, "Funding links" (T-1374, REQ-WAL-015): who supports the member and whom they support, each ended in one step, and the way
// to invite. Over `fundingLinks.links()` and `end(linkId)` only. The screen shows a name (or none) and the date since: no amount,
// account, card, phone or email. Ending a link asks first and removes the row only after the 204; a failure keeps the row and says so.
// Ending a link never changes who can see a per-diem account (owner Q7), and nothing here claims it does. Shown only while
// `wallet.funderLink` is on; FEATURE_OFF from the API reads `off`.
import { errorIs, type FundingLinkApi } from '../../src/api.ts';
import type { CopyKey } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import type { Router } from '../../src/navigation.ts';

export const FUNDING_LINKS_HREF = '/settings/funding-links';
export const LINK_INVITE_HREF = '/funder/link-invite';
/** The flag the API reports under `features` (config/flags.json). */
export const FUNDER_LINK_FLAG = 'wallet.funderLink';

export type FundingLinksMode = 'loading' | 'ready' | 'off' | 'error';
export type FundingLinkSection = 'funders' | 'funded';

export interface FundingLinkRow {
  linkId: string;
  /** The other party's display name, untrusted text shown as text only. */
  name?: string | undefined;
  /** ISO instant. */
  since: string;
}

export interface FundingLinksState {
  mode: FundingLinksMode;
  /** Links where the member is supported. */
  funders: FundingLinkRow[];
  /** Links where the member supports someone. */
  funded: FundingLinkRow[];
  /** The link whose end step is open: nothing is called until it is confirmed. */
  confirming?: string | undefined;
  /** The link being ended. */
  busy?: string | undefined;
  error?: CopyKey | undefined;
}

export interface FundingLinksDeps {
  fundingLinks: Pick<FundingLinkApi, 'links' | 'end'>;
  router: Router;
}

export interface FundingLinksModel {
  store: Store<FundingLinksState>;
  load(): Promise<void>;
  /** Opens the confirm step; an unknown link does nothing. */
  askEnd(linkId: string): void;
  cancelEnd(): void;
  /** The confirmed end: the row goes only after the server answers. */
  confirmEnd(): Promise<void>;
  invite(): void;
}

const toRows = (items: readonly { linkId: string; name?: string | undefined; since: string }[]): FundingLinkRow[] =>
  items.map((i) => ({ linkId: i.linkId, since: i.since, ...(i.name ? { name: i.name } : {}) }));

const refusal = (e: unknown): CopyKey => (errorIs(e, { code: 'PROVIDER_UNAVAILABLE' }) || errorIs(e, { status: 503 }) ? 'common.error.unavailable' : 'common.error.generic');

export function createFundingLinksModel(deps: FundingLinksDeps): FundingLinksModel {
  const store = createStore<FundingLinksState>({ mode: 'loading', funders: [], funded: [] });
  let seq = 0;
  const has = (id: string) => [...store.get().funders, ...store.get().funded].some((r) => r.linkId === id);

  const load = async () => {
    const mine = ++seq;
    store.patch({ mode: 'loading', error: undefined, confirming: undefined });
    try {
      const r = await deps.fundingLinks.links();
      if (mine !== seq) return;
      store.patch({ mode: 'ready', funders: toRows(r.funders), funded: toRows(r.funded) });
    } catch (e) {
      if (mine !== seq) return;
      if (errorIs(e, { code: 'FEATURE_OFF' })) return store.patch({ mode: 'off', funders: [], funded: [] });
      store.patch({ mode: 'error', error: refusal(e), funders: [], funded: [] });
    }
  };

  return {
    store,
    load,
    askEnd(linkId) {
      const s = store.get();
      if (s.mode !== 'ready' || s.busy || !has(linkId)) return;
      store.patch({ confirming: linkId, error: undefined });
    },
    cancelEnd() {
      if (!store.get().busy) store.patch({ confirming: undefined });
    },
    async confirmEnd() {
      const { confirming, busy, mode } = store.get();
      if (!confirming || busy || mode !== 'ready') return;
      store.patch({ busy: confirming, error: undefined });
      try {
        await deps.fundingLinks.end(confirming);
        const s = store.get();
        store.patch({ busy: undefined, confirming: undefined, funders: s.funders.filter((r) => r.linkId !== confirming), funded: s.funded.filter((r) => r.linkId !== confirming) });
      } catch (e) {
        if (errorIs(e, { code: 'FEATURE_OFF' })) return store.patch({ mode: 'off', busy: undefined, confirming: undefined, funders: [], funded: [] });
        // The row stays: nothing is shown as ended that the server did not confirm.
        store.patch({ busy: undefined, confirming: undefined, error: refusal(e) });
      }
    },
    invite() {
      deps.router.push(LINK_INVITE_HREF);
    },
  };
}
