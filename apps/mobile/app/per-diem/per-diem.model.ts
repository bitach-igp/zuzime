// Per-diem view model (T-1356, REQ-WAL-013, REQ-CRD-004): one enrolment's UTC month as the bank reports it, the card's
// confirmed status, freeze at once and unfreeze through the step-up. Shows money, moves none. Amounts stay bigint `Money`,
// rows keep the API's order, and the bank's memo is untrusted text kept as it came (never parsed, never in a key or link).
// While the bank is unreadable the state holds no amount at all. The card changes only from a server answer.
// T-1363 (REQ-WAL-014, REQ-WAL-015): member mode also holds "who can see this account": the funder set, or the candidates the member
// may confirm (each with its source and verified status). A confirm takes the passkey; neither it nor a removal changes what is
// shown until the server answers. A failed funder read hides that section and leaves the account shown.
import { fromWire, type Money } from '@zuz/domain';
import { errorIs, problemOf, type FeeAuthorizationApi, type FundedPerDiem, type MyPerDiem, type PerDiemApi, type PerDiemCard, type PerDiemFunderView, type PerDiemReport } from '../../src/api.ts';
import type { CopyKey } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import type { Router } from '../../src/navigation.ts';

export type PerDiemMode = 'loading' | 'ready' | 'unavailable' | 'off' | 'missing' | 'error';
export type PerDiemCardStatus = PerDiemCard['status'] | 'none';

export interface PerDiemAccount {
  status: PerDiemReport['account']['status'];
  balance: Money;
  available: Money;
}
export interface PerDiemTotals {
  in: Money;
  out: Money;
  count: number;
}
export interface PerDiemRow {
  kind: 'credit' | 'debit';
  amount: Money;
  postedAt: string;
  /** The bank's text, untrusted: shown as written, never read as an instruction. */
  memo?: string | undefined;
  /** T-1686: what our own booking says a row is, for a row that is one of our legs (the member only): the app shows its own copy for it, never a memo. */
  leg?: 'p2p_out' | 'p2p_in' | 'allowance' | 'reversal' | undefined;
}

export type FunderCandidate = PerDiemFunderView['candidates'][number];
export interface FunderState {
  /** The funder who can see this account now. */
  current?: NonNullable<PerDiemFunderView['current']> | undefined;
  candidates: FunderCandidate[];
}

/** T-1538: the fee authorization entry row. `on`: the flag is on. `withdrawOnly`: the flag is off but an authorization is live and can be withdrawn. Absent: no row. */
export type FeeEntry = 'on' | 'withdrawOnly';

export interface PerDiemState {
  mode: PerDiemMode;
  feeEntry?: FeeEntry | undefined;
  /** YYYY-MM, UTC. */
  month: string;
  canNext: boolean;
  institutionName?: string | undefined;
  /** Funder mode only: the member's display name from the listing, when they set one. */
  memberName?: string | undefined;
  account?: PerDiemAccount | undefined;
  totals?: PerDiemTotals | undefined;
  rows?: PerDiemRow[] | undefined;
  truncated: boolean;
  card: PerDiemCardStatus;
  /** The card section's own failure; the account stays shown. */
  cardError?: CopyKey | undefined;
  busy: boolean;
  needsStepUp: boolean;
  /** Member mode: undefined hides the "who can see this account" section. */
  funder?: FunderState | undefined;
  /** The candidate whose confirm step is open (verified ones only). */
  confirming?: FunderCandidate | undefined;
  funderBusy: boolean;
  funderNeedsStepUp: boolean;
  funderError?: CopyKey | undefined;
  notice?: CopyKey | undefined;
  error?: CopyKey | undefined;
}

export interface PerDiemDeps {
  perDiem: PerDiemApi;
  /** `funder` (T-1360, REQ-WAL-014) is read only: the month as the bank reports it, no memo, no card. Default `member`. */
  viewer?: 'member' | 'funder';
  router: Router;
  now: () => Date;
  newKey: () => string;
  enrolmentId: string | undefined;
  homeHref?: string;
  /** T-1538: what the fee authorization entry row needs (member mode only): whether `billing.monthlyFee` is on, and the read that tells a live authorization. */
  fee?: { feeAuthorization: FeeAuthorizationApi; flagOn: () => Promise<boolean> };
}

export interface PerDiemModel {
  store: Store<PerDiemState>;
  load(): Promise<void>;
  prevMonth(): Promise<void>;
  nextMonth(): Promise<void>;
  freeze(): Promise<void>;
  /** Needs the passkey; after the sheet, `stepUpDone` and tap again, with the same key. */
  unfreeze(): Promise<void>;
  stepUpDone(): void;
  /** Opens the confirm step for a verified candidate; an unverified or unknown one does nothing and asks nothing. */
  offerFunder(funderId: string): void;
  cancelFunder(): void;
  /** Needs the passkey; after the sheet, `stepUpDone` and tap again, with the same key. */
  confirmFunder(funderId: string): Promise<void>;
  removeFunder(): Promise<void>;
  retry(): Promise<void>;
  goHome(): void;
}

/** Most listing pages followed while looking for one funded enrolment. */
const MAX_FUNDED_PAGES = 20;

const pad = (n: number) => String(n).padStart(2, '0');

/** The UTC month of an instant as YYYY-MM. */
export const monthOf = (d: Date): string => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;

/** A YYYY-MM stepped by whole months (negative goes back). */
export function stepMonth(month: string, by: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const idx = y * 12 + (m - 1) + by;
  return `${Math.floor(idx / 12)}-${pad((idx % 12) + 1)}`;
}

const isOff = (e: unknown) => errorIs(e, { code: 'FEATURE_OFF' });
const isDown = (e: unknown) => errorIs(e, { code: 'PROVIDER_UNAVAILABLE' }) || errorIs(e, { status: 503 });
const isCeremonyRefused = (e: unknown) => errorIs(e, { code: 'PASSKEY_CANCELLED' }) || errorIs(e, { code: 'NO_PASSKEY' });

function refusal(e: unknown): CopyKey {
  return isOff(e) || isDown(e) ? 'common.error.unavailable' : 'common.error.generic';
}

export function createPerDiemModel(deps: PerDiemDeps): PerDiemModel {
  const current = () => monthOf(deps.now());
  const store = createStore<PerDiemState>({ mode: 'loading', month: current(), canNext: false, truncated: false, card: 'none', busy: false, needsStepUp: false, funderBusy: false, funderNeedsStepUp: false });
  const enrolmentId = deps.enrolmentId;
  const funder = deps.viewer === 'funder';
  let seq = 0;
  // Card reads are ordered apart from reports: a freeze answer, or a newer load, outranks a card read started earlier.
  let cardSeq = 0;
  // The enrolment `list()` confirmed for this member; nothing reaches the report or the card without it.
  let confirmed: Pick<MyPerDiem, 'enrolmentId'> | undefined;

  // At most ONE pending key: the intent last attempted (`{id}:frozen` or `{id}:active`). A different intent clears it first,
  // any success clears it, and a definite refusal drops it, so a key whose request may have landed is never replayed over
  // a later change. A retry of the same intent is the same request to the server and carries the same key.
  const pending = new Map<string, string>();
  let last: string | undefined;
  const keyFor = (intent: string) => {
    let k = pending.get(intent);
    if (!k) pending.set(intent, (k = deps.newKey()));
    return k;
  };

  // Funder keys: one per intent (`{id}:funder:{funderId}`), reused across retries, all dropped on any funder success.
  const funderPending = new Map<string, string>();
  let funderLast: string | undefined;
  let funderSeq = 0;
  const funderKey = (intent: string) => {
    let k = funderPending.get(intent);
    if (!k) funderPending.set(intent, (k = deps.newKey()));
    return k;
  };
  const toFunderState = (v: PerDiemFunderView): FunderState => ({ ...(v.current ? { current: v.current } : {}), candidates: [...v.candidates] });

  /** Reads the section; a failure hides it (`quiet`: keeps what is shown, for a refresh after a write). */
  const readFunder = async (id: string, quiet = false): Promise<void> => {
    const mine = ++funderSeq;
    try {
      const v = await deps.perDiem.funder(id);
      if (mine !== funderSeq) return;
      store.patch({ funder: toFunderState(v) });
    } catch {
      if (mine !== funderSeq) return;
      if (!quiet) store.patch({ funder: undefined, confirming: undefined });
    }
  };

  /** The entry row: flag on shows it (no read); flag off or unreadable shows it only while a live authorization can be withdrawn. Never fails the screen. */
  const readFeeEntry = async (id: string): Promise<void> => {
    if (funder || !deps.fee) return;
    const { feeAuthorization, flagOn } = deps.fee;
    let feeEntry: FeeEntry | undefined;
    try {
      if (await flagOn().catch(() => false)) feeEntry = 'on';
      else feeEntry = (await feeAuthorization.get(id)).enabled === false ? 'withdrawOnly' : 'on';
    } catch {
      feeEntry = undefined;
    }
    if (confirmed?.enrolmentId === id) store.patch({ feeEntry });
  };

  const withMonth = (month: string): Pick<PerDiemState, 'month' | 'canNext'> => ({ month, canNext: month < current() });

  /** No amount survives a failed read. */
  const noAmounts = { account: undefined, totals: undefined, rows: undefined, truncated: false } as const;

  const readReport = async (id: string, month: string): Promise<void> => {
    const mine = ++seq;
    try {
      const r = await deps.perDiem.report(id, month);
      if (mine !== seq) return;
      store.patch({
        mode: 'ready',
        error: undefined,
        account: { status: r.account.status, balance: fromWire(r.account.balance), available: fromWire(r.account.available) },
        totals: { in: fromWire(r.totals.in), out: fromWire(r.totals.out), count: r.totals.count },
        rows: r.rows.map((x) => ({ kind: x.kind, amount: fromWire(x.amount), postedAt: x.postedAt, ...(!funder && x.memo !== undefined ? { memo: x.memo } : {}), ...(!funder && x.leg !== undefined ? { leg: x.leg } : {}) })),
        truncated: r.truncated === true,
      });
    } catch (e) {
      if (mine !== seq) return;
      if (isOff(e)) store.patch({ mode: 'off', ...noAmounts });
      else if (isDown(e)) store.patch({ mode: 'unavailable', ...noAmounts });
      else store.patch({ mode: 'error', error: refusal(e), ...noAmounts });
    }
  };

  const readCard = async (id: string): Promise<'off' | undefined> => {
    const mine = ++cardSeq;
    try {
      const c = await deps.perDiem.card(id);
      if (mine !== cardSeq) return undefined;
      store.patch({ card: c.status, cardError: undefined });
    } catch (e) {
      if (mine !== cardSeq) return undefined;
      if (isOff(e)) return 'off';
      // Only NOT_FOUND means no card; any other failure never guesses a status.
      if (errorIs(e, { code: 'NOT_FOUND' })) store.patch({ card: 'none', cardError: undefined });
      else store.patch({ card: 'none', cardError: refusal(e) });
    }
    return undefined;
  };

  /** Funder mode: the enrolment is looked up in the funded listing, page by page. Names come from it, never the URL. */
  const findFunded = async (): Promise<FundedPerDiem | undefined> => {
    if (enrolmentId === undefined) return undefined;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_FUNDED_PAGES; page++) {
      const r = await deps.perDiem.funded(cursor);
      const hit = r.items.find((i) => i.enrolmentId === enrolmentId);
      if (hit) return hit;
      if (!r.nextCursor) return undefined;
      cursor = r.nextCursor;
    }
    return undefined;
  };

  const load = async () => {
    const mine = ++seq;
    const month = current();
    confirmed = undefined;
    // A freeze or unfreeze still in flight stays in flight: `busy` survives a reload so a second press cannot overlap it.
    funderSeq++;
    store.set({ mode: 'loading', ...withMonth(month), truncated: false, card: 'none', busy: store.get().busy, needsStepUp: false, funderBusy: store.get().funderBusy, funderNeedsStepUp: false });
    let item: Pick<MyPerDiem, 'enrolmentId'> & { institutionName: string; hasCard: boolean; memberName?: string | undefined } | undefined;
    try {
      if (funder) {
        const f = await findFunded();
        if (mine !== seq) return;
        item = f && { enrolmentId: f.enrolmentId, institutionName: f.institutionName, hasCard: false, memberName: f.memberName };
      } else {
        const { items } = await deps.perDiem.list();
        if (mine !== seq) return;
        item = enrolmentId === undefined ? undefined : items.find((i) => i.enrolmentId === enrolmentId);
      }
    } catch (e) {
      if (mine !== seq) return;
      if (isOff(e)) return store.patch({ mode: 'off' });
      return store.patch(isDown(e) ? { mode: 'unavailable' } : { mode: 'error', error: refusal(e) });
    }
    if (!item) return store.patch({ mode: 'missing' });
    confirmed = item;
    store.patch({ institutionName: item.institutionName, ...(funder ? { memberName: item.memberName } : {}) });
    const [, cardOff] = await Promise.all([readReport(item.enrolmentId, month), item.hasCard ? readCard(item.enrolmentId) : undefined, funder ? undefined : readFunder(item.enrolmentId), readFeeEntry(item.enrolmentId)]);
    if (cardOff === 'off') store.patch({ mode: 'off', ...noAmounts });
  };

  const step = async (by: 1 | -1) => {
    const s = store.get();
    if (!confirmed || (s.mode !== 'ready' && s.mode !== 'unavailable' && s.mode !== 'error')) return;
    if (by === 1 && !s.canNext) return;
    const month = stepMonth(s.month, by);
    store.patch({ ...withMonth(month), mode: 'loading' });
    await readReport(confirmed.enrolmentId, month);
  };

  const run = async (status: 'frozen' | 'active', notice: CopyKey) => {
    const { mode, busy } = store.get();
    // Never for an id the list did not confirm, nor while the screen is off or loading.
    if (funder || !confirmed || busy || (mode !== 'ready' && mode !== 'unavailable' && mode !== 'error')) return;
    const id = confirmed.enrolmentId;
    const intent = `${id}:${status}`;
    if (last !== intent) pending.clear();
    last = intent;
    store.patch({ busy: true, error: undefined, notice: undefined });
    try {
      const card = await deps.perDiem.setCardStatus(id, status, keyFor(intent));
      cardSeq++;
      // Any success settles the card: a key that timed out but landed must not be replayed after a later change.
      pending.clear();
      store.patch({ card: card.status, cardError: undefined, busy: false, needsStepUp: false, notice });
    } catch (e) {
      if (errorIs(e, { code: 'STEP_UP_REQUIRED' }) || isCeremonyRefused(e)) return store.patch({ busy: false, needsStepUp: true });
      // A definite refusal is final for that intent: its key is spent, a retry is a new request.
      if (errorIs(e, { code: 'NOT_FOUND' }) || errorIs(e, { code: 'VALIDATION_FAILED' }) || isOff(e)) pending.delete(intent);
      if (isOff(e)) return store.patch({ mode: 'off', busy: false, ...noAmounts });
      store.patch({ busy: false, error: refusal(e) });
    }
  };

  const settled = () => {
    const { mode, funderBusy } = store.get();
    return !funder && !!confirmed && !funderBusy && (mode === 'ready' || mode === 'unavailable' || mode === 'error');
  };

  const confirmFunder = async (funderId: string) => {
    const candidate = store.get().funder?.candidates.find((c) => c.funderId === funderId);
    // Never for an unverified or unknown funder (the server refuses it too), nor for an id the list did not confirm.
    if (!settled() || !candidate || !candidate.verified || !confirmed) return;
    const id = confirmed.enrolmentId;
    const intent = `${id}:funder:${funderId}`;
    if (funderLast !== intent) funderPending.clear();
    funderLast = intent;
    store.patch({ funderBusy: true, funderError: undefined });
    try {
      const v = await deps.perDiem.setFunder(id, funderId, funderKey(intent));
      funderSeq++;
      funderPending.clear();
      store.patch({ funder: toFunderState(v), confirming: undefined, funderBusy: false, funderNeedsStepUp: false });
    } catch (e) {
      if (errorIs(e, { code: 'STEP_UP_REQUIRED' }) || isCeremonyRefused(e)) return store.patch({ funderBusy: false, funderNeedsStepUp: true });
      if (isOff(e)) {
        funderPending.delete(intent);
        return store.patch({ funder: undefined, confirming: undefined, funderBusy: false });
      }
      // A definite refusal is final for that intent: its key is spent and the section is read again.
      if (errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' }) && problemOf(e)?.['reason'] === 'funder_set') {
        funderPending.delete(intent);
        store.patch({ confirming: undefined, funderBusy: false });
        return readFunder(id);
      }
      if (errorIs(e, { code: 'NOT_FOUND' }) || errorIs(e, { code: 'VALIDATION_FAILED' })) {
        funderPending.delete(intent);
        store.patch({ confirming: undefined, funderBusy: false, funderError: 'common.error.generic' });
        return readFunder(id, true);
      }
      store.patch({ funderBusy: false, funderError: refusal(e) });
    }
  };

  const removeFunder = async () => {
    if (!settled() || !confirmed || !store.get().funder?.current) return;
    const id = confirmed.enrolmentId;
    store.patch({ funderBusy: true, funderError: undefined });
    try {
      const v = await deps.perDiem.removeFunder(id);
      funderSeq++;
      funderPending.clear();
      store.patch({ funder: toFunderState(v), confirming: undefined, funderBusy: false });
    } catch (e) {
      if (isOff(e)) return store.patch({ funder: undefined, confirming: undefined, funderBusy: false });
      store.patch({ funderBusy: false, funderError: refusal(e) });
    }
  };

  return {
    store,
    load,
    prevMonth: () => step(-1),
    nextMonth: () => step(1),
    freeze: () => run('frozen', 'perDiem.card.frozenDone'),
    unfreeze: () => run('active', 'perDiem.card.activeDone'),
    stepUpDone() {
      if (funder) return;
      store.patch({ needsStepUp: false, funderNeedsStepUp: false });
    },
    offerFunder(funderId) {
      const c = store.get().funder?.candidates.find((x) => x.funderId === funderId);
      if (!settled() || !c || !c.verified || store.get().funder?.current) return;
      store.patch({ confirming: c, funderError: undefined, funderNeedsStepUp: false });
    },
    cancelFunder() {
      if (store.get().funderBusy) return;
      store.patch({ confirming: undefined, funderNeedsStepUp: false });
    },
    confirmFunder,
    removeFunder,
    retry: load,
    goHome() {
      deps.router.replace(deps.homeHref ?? '/(tabs)/home');
    },
  };
}
