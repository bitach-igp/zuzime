// T-1749 (REQ-PAY-003): taking back a payment that is on hold, from its own row. The cancel is the one the confirm sheet makes. A
// confirmation has one Idempotency-Key for all its tries, and while a try has no answer the key is kept in `unanswered-asks.ts`, so a later
// confirmation of the same payment uses it again. A 409 says only that the payment was not cancelled: what became of it is read from the
// server's rows. No balance and no state is ever worked out here.
import { errorIs, type PayApi, type Transaction } from '../../src/api.ts';
import { createStore, type Store } from '../../src/model.ts';
import type { Ask, UnansweredAsks } from '../../src/unanswered-asks.ts';
import type { HomeModel } from '../(tabs)/home.model.ts';

export interface HoldState {
  /** The key of the open confirmation. */
  confirming?: string | undefined;
  /** A cancel or a load is running. */
  busy: boolean;
  /** What became of the payment the member asked to take back: it was cancelled, or it had gone through. */
  word?: 'cancelled' | 'gone' | undefined;
  /** The last try did not cancel it, or got no answer. */
  failed: boolean;
  /** The rows on the screen may be out of date: they could not be loaded, or do not yet say what became of the payment. */
  stale: boolean;
  /** The release time has passed on this screen, and the rows were loaded again for it. */
  passed: boolean;
}

export interface HoldDeps {
  pay: Pick<PayApi, 'cancelTransfer'>;
  home: Pick<HomeModel, 'transaction' | 'reloadRow'>;
  /** The row's id. */
  id: string;
  me: string;
  asks: UnansweredAsks;
  newKey: () => string;
  now: () => Date;
}

export interface HoldModel {
  store: Store<HoldState>;
  /** Whether the row shows its hold and the way to cancel it. */
  offered(tx: Transaction): boolean;
  /** Opens the confirmation. No call yet. */
  open(): void;
  /** Leaves it. If a try got no answer, the rows say whether the payment was cancelled after all. */
  keep(): Promise<void>;
  confirm(): Promise<void>;
  /** The screen's clock: does something once, when the release time has passed. */
  due(): Promise<void>;
  /** Loads the rows again. */
  reload(): Promise<void>;
}

/** A payment the member sent that the server says is on hold. */
export const onHold = (tx: Transaction): tx is Transaction & { transferId: string; holdReleasesAt: string } => tx.kind === 'p2p' && tx.direction === 'out' && tx.state === 'pending' && !!tx.transferId && !!tx.holdReleasesAt;

export function createHoldModel(deps: HoldDeps): HoldModel {
  const store = createStore<HoldState>({ confirming: undefined, busy: false, word: undefined, failed: false, stale: false, passed: false });
  /** The member asked to take it back and has not been told what became of it. */
  let owed = false;
  const askFor = (transferId: string): Ask => ({ member: deps.me, kind: 'cancel-hold', intent: [transferId] });
  /** Not before the release time, and not when that is no time at all. */
  const over = (tx: { holdReleasesAt: string }): boolean => !(deps.now().getTime() < Date.parse(tx.holdReleasesAt));
  const offered = (tx: Transaction): boolean => {
    const s = store.get();
    if (!onHold(tx) || s.passed || s.stale || s.word) return false;
    // A running cancel stays on the screen until it is answered.
    return !over(tx) || (s.busy && s.confirming !== undefined);
  };
  const row = () => deps.home.transaction(deps.id);

  /** Rows that were out of date stay so until the server has answered. */
  const load = async (): Promise<void> => {
    store.patch({ busy: true, failed: false });
    const tx = await deps.home.reloadRow(deps.id);
    const s = store.get();
    if (!tx) store.patch({ busy: false, stale: true });
    else if (s.word || !owed) store.patch({ busy: false, stale: s.word !== undefined && onHold(tx) });
    else if (!onHold(tx)) {
      owed = false;
      store.patch({ busy: false, stale: false, word: tx.state === 'reversed' ? 'cancelled' : 'gone' });
    } else store.patch({ busy: false, ...(s.passed ? { stale: true } : { stale: false, failed: true }) });
    await due();
  };

  const due = async (): Promise<void> => {
    const tx = row();
    const s = store.get();
    if (s.busy || s.passed || !tx || !onHold(tx) || !over(tx)) return;
    store.patch({ passed: true, confirming: undefined });
    await load();
  };

  return {
    store,
    offered,
    open() {
      const tx = row();
      const s = store.get();
      if (s.busy || s.confirming || !tx || !onHold(tx) || !offered(tx)) return;
      store.patch({ confirming: deps.asks.keyOf(askFor(tx.transferId)) ?? deps.newKey(), failed: false });
    },
    async keep() {
      if (store.get().busy) return;
      store.patch({ confirming: undefined, failed: false });
      if (owed) await load();
    },
    async confirm() {
      const { busy, confirming: key } = store.get();
      const tx = row();
      if (busy || !key || !tx || !onHold(tx)) return;
      if (!offered(tx)) return due();
      const ask = askFor(tx.transferId);
      store.patch({ busy: true, failed: false });
      try {
        await deps.asks.send(ask, () => key, (k) => deps.pay.cancelTransfer(tx.transferId, k), (answer) => answer?.state === 'cancelled');
        owed = false;
        store.patch({ confirming: undefined, word: 'cancelled' });
        await load();
      } catch (e) {
        if (errorIs(e, { status: 409 })) {
          owed = true;
          store.patch({ confirming: undefined });
          return load();
        }
        owed = deps.asks.keyOf(ask) !== undefined;
        store.patch({ busy: false, failed: true });
        await due();
      }
    },
    due,
    async reload() {
      if (!store.get().busy) await load();
    },
  };
}
