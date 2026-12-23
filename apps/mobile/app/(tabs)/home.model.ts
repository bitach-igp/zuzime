// Home, balance detail and transaction detail view model for M08–M10 (T-0511). Balances per currency
// with an on-hold row when money is reserved; the identity card while verification is unfinished; the
// frozen-card banner; transactions grouped by day with a kind filter and a text search; a declined card
// purchase explained from the server's reason code. Merchant and member text (`counterparty`,
// `untrusted.*`) is data: searched and shown as written, never parsed for meaning. T-0911: the public
// status names each money capability ok, degraded or off; a degraded one shows the incident banner (plain
// text, never a link) and its quick action is hidden, as are actions for anything not ok. T-0529: Home reaches
// M12 (requests and splits) and M33 (the receiving currency), and the identity card says only what the
// member's tier still lacks: a T1 member is told about the card, never that payments are locked. T-0532: a
// "Your name" row reads the name others see, or "Not set", and opens the screen that sets it. T-1749: a payment between members says so
// beside the other member's name, which that member chose; one purse loads again when a payment in it has changed.
import { format, fromWire, money, type Currency, type Money } from '@zuz/domain';
import { errorIs, surfaceOn, type Account, type Capabilities, type Card, type CardsApi, type DisplayNameApi, type KycApi, type KycStatus, type PerDiemApi, type ProposalsApi, type QualificationApi, type RecipientProfileApi, type ReferralApi, type ServiceStatus, type SignInMethodsApi, type StatusApi, type Transaction, type WalletApi } from '../../src/api.ts';
import { PROFILE_HREF, PROFILE_SETTINGS_HREF } from '../(auth)/profile.model.ts';
import { safeReturnTo } from '../../src/consent.ts';

/** Where 'My referral code' lives (T-1137). */
export const REFERRAL_SETTINGS_HREF = '/settings/referral';
/** Where 'Your qualification' lives (T-1756). */
export const QUALIFICATION_SETTINGS_HREF = '/settings/qualification';
/** Where 'Notifications' lives (T-1844). */
export const NOTIFICATIONS_SETTINGS_HREF = '/settings/notifications';
/** Where 'Sign-in methods' lives (T-1920). */
export const SIGN_IN_METHODS_SETTINGS_HREF = '/settings/sign-in-methods';
import type { IntentGate } from '../intent.model.ts';
import { FUNDER_LINK_FLAG, FUNDING_LINKS_HREF } from '../settings/funding-links.model.ts';
import { intlLocale, t, type CopyKey, type Locale } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import { href, INTENT_HREF, TABS, type Router } from '../../src/navigation.ts';

export type HomeMode = 'loading' | 'ready' | 'error';
export type TxFilter = 'all' | 'load' | 'p2p' | 'card' | 'fx' | 'payout' | 'other';
export const FILTERS: readonly TxFilter[] = ['all', 'load', 'p2p', 'card', 'fx', 'payout', 'other'];
/** How far the detail screen pages into a purse's activity looking for one transaction before giving up. */
export const LOCATE_PAGES = 25;

export interface PurseRow {
  accountId: string;
  currency: Currency;
  available: Money;
  holds: Money;
  /** True when something is reserved: the screen shows the on-hold row. */
  hasHolds: boolean;
}

export interface DayGroup {
  /** ISO date (UTC) the group is keyed by. */
  day: string;
  label: { key: CopyKey } | { date: string };
  items: Transaction[];
}

export interface HomeState {
  mode: HomeMode;
  accounts: Account[];
  kyc?: KycStatus | undefined;
  /** T-1695: true when the status read answered FEATURE_OFF (identity verification is not offered); the identity banner stays hidden. An outage is not this. */
  kycOff: boolean;
  cards: Card[];
  /** Transactions per account id, newest first, as far as loaded. */
  transactions: Record<string, Transaction[]>;
  cursors: Record<string, string | undefined>;
  /** True when the activity endpoint is behind a flag or down; balances still show. */
  activityUnavailable: boolean;
  selectedAccountId?: string | undefined;
  filter: TxFilter;
  query: string;
  busy: boolean;
  error?: CopyKey | undefined;
  /** GET /status; undefined while unknown, and then no quick action shows (the server gates anyway). */
  service?: ServiceStatus | undefined;
  /** Assistant proposals waiting for this member (T-1012); 0 when none or unknown. */
  proposalsWaiting: number;
  /** The name others see when they pay the member (T-0532): "Avi E.", or undefined while none is set or unknown. */
  displayName?: string | undefined;
  /** The Israel profile row (T-1102) shows only while the profile surface answers (`phase1.recipientProfile` on); FEATURE_OFF or any failure hides it. */
  profileAvailable: boolean;
  /** The 'Your qualification' row (T-1756) shows only while its read answers (`phase1.qualification` on); FEATURE_OFF or any failure hides it. */
  qualificationAvailable: boolean;
  /** The 'My referral code' row (T-1137) shows only while the referral read answers (`growth.referral` on); FEATURE_OFF or any failure hides it. */
  referralAvailable: boolean;
  /** T-1358: one Home row per per-diem account, in the API's order; empty while `wallet.perDiem` is off, none exist or the read fails. */
  perDiems: { enrolmentId: string; institutionName: string }[];
  /** T-1361: one Home row per per-diem the member funds, from the first page of the funded listing (at most 50); empty while off, none or the read fails. */
  fundedPerDiems: { enrolmentId: string; institutionName: string; memberName?: string | undefined }[];
  /** The family and funder rows (T-1173) show only while `billing.stripe` is on in the member's capabilities, the flag the funder writes answer FEATURE_OFF on; off, unknown or any failure hides them. */
  funderAvailable: boolean;
  /** T-1758: the 'Funding links' row shows only while `wallet.funderLink` reads on, with or without the Israel profile; off, unknown or any failure hides it. */
  fundingLinksAvailable: boolean;
  /** The 'Sign-in methods' row (T-1920) shows only while its read answers: while the feature is on, or for a member who still has a link. */
  signInMethodsAvailable: boolean;
  /** T-1743: the Sign out row was tapped and asks once in place. */
  askingSignOut: boolean;
}

export interface HomeDeps {
  wallet: WalletApi;
  kyc: KycApi;
  cards: CardsApi;
  status?: StatusApi;
  proposals?: Pick<ProposalsApi, 'list'>;
  displayName?: Pick<DisplayNameApi, 'get'>;
  recipientProfile?: Pick<RecipientProfileApi, 'get'>;
  /** The probe for the qualification row (T-1756): a read only. */
  qualification?: Pick<QualificationApi, 'mine'>;
  /** The probe for the sign-in methods row (T-1920): a read only. */
  signInMethods?: Pick<SignInMethodsApi, 'list'>;
  /** The probe for the referral row: `mine` makes nothing. */
  referral?: Pick<ReferralApi, 'mine'>;
  /** T-1358: the per-diem rows; `list` is the only read (no report or card on Home). */
  perDiem?: Pick<PerDiemApi, 'list' | 'funded'>;
  /** The probe for the family, funder and funding-links rows: the capabilities read the app already makes (flags the client may see). */
  capabilities?: () => Promise<Pick<Capabilities, 'features'>>;
  router: Router;
  now: () => Date;
  locale?: Locale;
  kycHref?: string;
  cardHref?: string;
  walletHref?: string;
  proposalsHref?: string;
  receiveInHref?: string;
  appearanceHref?: string;
  nameHref?: string;
  /** T-1260: where Close account goes; the close screen by default. */
  closeHref?: string;
  /** T-1743: the member's own sign-out (`useSignOut`). */
  signOut?: () => void;
  profileHref?: string;
  qualificationHref?: string;
  referralHref?: string;
  /** T-1358: the per-diem screen; `/per-diem` by default. */
  perDiemHref?: string;
  /** T-1113: a first-time member goes to the 'What do you want to do today?' choice once, after Home has loaded. Absent: never. T-1696: with nothing to choose (status read, no choice offered) the member is marked seen (`markSeen`, when given) and stays on Home. */
  intent?: Pick<IntentGate, 'shouldShow'> & Partial<Pick<IntentGate, 'markSeen'>>;
  /** T-1138: a member whose Israel profile is unset (flag on) is offered the profile step once, after consent and before the intent choice. Absent: never. */
  profilePrompt?: IntentGate;
}

// ---- pure views -------------------------------------------------------------------------------

export function purseRows(accounts: readonly Account[]): PurseRow[] {
  const order: Record<string, number> = { ILS: 0, USD: 1 };
  return [...accounts]
    .sort((a, b) => (order[a.currency] ?? 9) - (order[b.currency] ?? 9))
    .map((a) => {
      const holds = fromWire(a.holds);
      return { accountId: a.id, currency: a.currency, available: fromWire(a.available), holds, hasHolds: holds.minor !== 0n };
    });
}

/** The hero (T-0672): the shekel balance (zero when there is no shekel purse), the dollar balance when there is a dollar purse, and `empty` for a new member. */
export interface Hero {
  ils: Money;
  usd?: Money;
  empty: boolean;
}
export function heroOf(accounts: readonly Account[]): Hero {
  const rows = purseRows(accounts);
  const ils = rows.find((r) => r.currency === 'ILS');
  const usd = rows.find((r) => r.currency === 'USD');
  return { ils: ils?.available ?? money(0n, 'ILS'), ...(usd ? { usd: usd.available } : {}), empty: rows.every((r) => r.available.minor === 0n && r.holds.minor === 0n) };
}

/** The four actions in the hero's row, in order; the rest stay in the quick-actions list. */
export const HERO_ACTIONS: readonly QuickAction[] = ['add', 'send', 'convert', 'card'];
export const heroActions = (status: ServiceStatus | undefined): typeof QUICK_ACTIONS => quickActions(status).filter((q) => HERO_ACTIONS.includes(q.action));

/** The greeting copy: by the name others see (member text, shown as written), or a plain hello. */
export const greeting = (displayName: string | undefined): { key: CopyKey; vars: Record<string, string> } => (displayName ? { key: 'home.greeting', vars: { name: displayName } } : { key: 'home.greeting.anon', vars: {} });

/** The identity card: which message, if any, while T2 is not approved. None while the surface is off (`off`, T-1695). */
export function kycCard(status: KycStatus | undefined, off = false): { body: CopyKey; action: boolean; tone: 'info' | 'warning' | 'danger' } | undefined {
  if (off) return undefined;
  if (!status || status.approvedTier === 'T2') return status ? undefined : { body: 'home.kyc.none', action: true, tone: 'info' };
  // T1 already pays and receives; only the card waits for T2.
  if (status.approvedTier === 'T1' && (status.status === 'approved' || status.status === 'none')) return { body: 'home.kyc.t1', action: true, tone: 'info' };
  switch (status.status) {
    case 'pending':
      return { body: 'home.kyc.pending', action: false, tone: 'info' };
    case 'review':
      return { body: 'home.kyc.review', action: false, tone: 'warning' };
    case 'rejected':
      return { body: 'home.kyc.rejected', action: true, tone: 'danger' };
    default:
      return { body: 'home.kyc.none', action: true, tone: 'info' };
  }
}

/**
 * T-1696 (the phase 1 posture, every money capability off): the money surfaces of Home (the balance hero, the identity banner whose
 * copy promises a card and payments) exist only while the wallet or the card is `ok`. Off, degraded and unknown all hide them.
 */
export const moneyOn = (status: ServiceStatus | undefined): boolean => status?.capabilities.wallet === 'ok' || status?.capabilities.card === 'ok';

/** The add-money prompt and the empty recent-activity block need the wallet itself: a card alone has no add-money action. */
export const walletOn = (status: ServiceStatus | undefined): boolean => status?.capabilities.wallet === 'ok';

/**
 * The balance hero: while money is on, or while a purse still holds money (an outage or a switched-off capability never hides a
 * balance the member has). A zero balance with nothing on is not shown: it would promise something that is not there.
 */
export const showBalanceHero = (status: ServiceStatus | undefined, accounts: readonly Account[]): boolean => moneyOn(status) || purseRows(accounts).some((r) => r.available.minor !== 0n || r.holds.minor !== 0n);

/** The recent-activity block: when there are rows to show, or the wallet is on (then an empty list is a true statement). */
export const showRecentActivity = (status: ServiceStatus | undefined, rows: number): boolean => rows > 0 || walletOn(status);

/** The quick actions the first-time choice is built from (`intent.model.ts`); with none ok the choice has nothing to offer. */
const INTENT_ACTIONS: readonly QuickAction[] = ['send', 'requests', 'add', 'convert'];

/** T-1696: true when the first-time choice would list at least one option for this status; false while the status is unknown. */
export const hasIntentChoices = (status: ServiceStatus | undefined): boolean => quickActions(status).some((q) => INTENT_ACTIONS.includes(q.action));

export const frozenCard = (cards: readonly Card[]): Card | undefined => cards.find((c) => c.status === 'frozen');

export type QuickAction = 'add' | 'send' | 'requests' | 'convert' | 'card' | 'payout';
export const QUICK_ACTIONS: readonly { action: QuickAction; capability: keyof ServiceStatus['capabilities']; label: CopyKey; href: string }[] = [
  { action: 'add', capability: 'wallet', label: 'home.quick.add', href: '/fund/add-money' },
  { action: 'send', capability: 'p2p', label: 'home.quick.send', href: '/pay/recipient' },
  // M12 pay home: requests, splits and the inbox.
  { action: 'requests', capability: 'p2p', label: 'home.quick.requests', href: '/pay' },
  { action: 'convert', capability: 'fx', label: 'home.quick.convert', href: '/convert' },
  { action: 'card', capability: 'card', label: 'home.quick.card', href: '/card' },
  { action: 'payout', capability: 'payouts', label: 'home.quick.payout', href: '/payout/new' },
];

/** The quick actions whose capability is ok; none while the status is unknown. */
export const quickActions = (status: ServiceStatus | undefined): typeof QUICK_ACTIONS => (status ? QUICK_ACTIONS.filter((q) => status.capabilities[q.capability] === 'ok') : []);

/**
 * The incident banner while a capability is degraded: the admin's title and body as plain strings,
 * rendered as text. No href and no action: a URL inside the body stays words on the screen.
 */
export function incidentBanner(status: ServiceStatus | undefined): { title: string; body: string } | undefined {
  if (!status?.incident || !Object.values(status.capabilities).includes('degraded')) return undefined;
  return { title: status.incident.title, body: status.incident.body };
}

export function matchesFilter(tx: Transaction, filter: TxFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'other') return !['load', 'p2p', 'card', 'fx', 'payout'].includes(tx.kind);
  return tx.kind === filter;
}

/** Case-insensitive match on the counterparty and the merchant's free text, treated as plain strings. */
export function matchesQuery(tx: Transaction, query: string): boolean {
  const q = query.trim().toLocaleLowerCase();
  if (!q) return true;
  const hay = [tx.counterparty ?? '', ...Object.values(tx.untrusted ?? {})].join('\n').toLocaleLowerCase();
  return hay.includes(q);
}

export const filterTransactions = (items: readonly Transaction[], filter: TxFilter, query: string): Transaction[] => items.filter((t) => matchesFilter(t, filter) && matchesQuery(t, query));

/** The device's calendar day of an instant, YYYY-MM-DD: a purchase at 23:30 in Tel Aviv is today's, not tomorrow's. */
export function localDay(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/** Newest day first, by the device's calendar; today and yesterday get words, the rest a date. */
export function groupByDay(items: readonly Transaction[], now: Date, locale: Locale): DayGroup[] {
  const today = localDay(now);
  const yesterday = localDay(new Date(now.getTime() - 86_400_000));
  const groups = new Map<string, Transaction[]>();
  for (const t of [...items].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))) {
    const d = localDay(new Date(t.at));
    const g = groups.get(d);
    if (g) g.push(t);
    else groups.set(d, [t]);
  }
  return [...groups.entries()].map(([day, list]) => ({
    day,
    label: day === today ? { key: 'wallet.day.today' as CopyKey } : day === yesterday ? { key: 'wallet.day.yesterday' as CopyKey } : { date: new Date(`${day}T00:00:00`).toLocaleDateString(intlLocale(locale), { day: 'numeric', month: 'long' }) },
    items: list,
  }));
}

const KNOWN_DECLINES = new Set(['INSUFFICIENT_FUNDS', 'CARD_FROZEN', 'LIMIT_EXCEEDED', 'MCC_BLOCKED', 'COUNTRY_BLOCKED', 'CHANNEL_BLOCKED', 'AGENT_NOT_ALLOWED']);

/** A declined card purchase carries the server's reason code in `untrusted.declineReason`; known codes get copy, the rest the code as data. */
export function declinedCopy(tx: Transaction): { key: CopyKey; vars: Record<string, string> } | undefined {
  if (tx.kind !== 'card' || tx.state !== 'reversed') return undefined;
  const code = tx.untrusted?.['declineReason'];
  if (!code) return undefined;
  return KNOWN_DECLINES.has(code) ? { key: `tx.declined.${code}` as CopyKey, vars: {} } : { key: 'tx.declined.other', vars: { code } };
}

/** Signed for display from the server's `direction`: out is negative, in positive. The kind says nothing about the sign (a p2p is out for one purse and in for another). */
export function signedAmount(tx: Transaction): Money {
  const m = fromWire(tx.amount);
  const abs = m.minor < 0n ? -m.minor : m.minor;
  return money(tx.direction === 'out' ? -abs : abs, m.currency);
}

/** T-1749: member text as its own run (U+2068, first strong isolate, to U+2069), a line at a time, so each reads in its own direction. */
export const isolate = (v: string): string => v.split('\n').map((line) => `\u2068${line}\u2069`).join('\n');

/** The other member's name on a payment between members, as one line without direction controls; undefined when there is none. */
export function memberName(tx: Transaction): string | undefined {
  const name = (tx.counterparty ?? '').replace(/[\r\n\t\u2028\u2029]+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  return name ? isolate(name) : undefined;
}

/** T-1749: "Payment to a Zuz member": what a row between members is, said wherever it carries the name the other member chose. */
export const memberLine = (tx: Transaction): CopyKey => (tx.direction === 'out' ? 'tx.member.out' : 'tx.member.in');

/** The two lines of an activity row, on Home and in the wallet. */
export function rowText(tx: Transaction, locale: Locale): { title: string; subtitle: string } {
  const state = t(declinedCopy(tx) ? 'tx.declined.title' : `tx.state.${tx.state}`, locale);
  const kind = t(`tx.kind.${tx.kind}`, locale);
  if (tx.kind === 'p2p') return { title: memberName(tx) ?? kind, subtitle: `${t(memberLine(tx), locale)} · ${state}` };
  return { title: tx.counterparty ?? kind, subtitle: state };
}

export const fmt = (m: Money, locale: Locale): string => format(m, intlLocale(locale));

// ---- the model --------------------------------------------------------------------------------

export interface HomeModel {
  store: Store<HomeState>;
  load(): Promise<void>;
  goProfile(): void;
  goQualification(): void;
  goReferral(): void;
  goFundingLinks(): void;
  goPerDiem(enrolmentId: string): void;
  goFundedPerDiem(enrolmentId: string): void;
  selectAccount(id: string): Promise<void>;
  setFilter(f: TxFilter): void;
  setQuery(q: string): void;
  loadMore(): Promise<void>;
  /** The account's transactions after the filter and search, grouped by day. */
  groups(accountId?: string): DayGroup[];
  /** A transaction already loaded, from any purse. */
  transaction(id: string): Transaction | undefined;
  /** Finds a transaction, paging further into the purse's activity (up to LOCATE_PAGES pages) when it is not loaded yet. */
  locate(id: string, accountId?: string): Promise<Transaction | undefined>;
  /**
   * T-1749: loads the purse this row is in again, from its first page as far as the row, and the balances. All of it is replaced in one
   * step and the row as it now is comes back; undefined, with everything as it was, when it could not be loaded.
   */
  reloadRow(id: string): Promise<Transaction | undefined>;
  goVerify(): void;
  /** M33: which currency money sent to the member lands in. A preference, so it shows whatever the service status. */
  goReceiveIn(): void;
  /** REQ-UX-003: System, Light or Dark. */
  goAppearance(): void;
  /** T-1844: language of messages, quiet hours and what to receive; never gated. */
  goNotifications(): void;
  goSignInMethods(): void;
  /** "Your name": the name others see when they pay the member. */
  goName(): void;
  /** T-1260: Close account, the last row of the settings card; never gated. */
  goClose(): void;
  /** T-1743: the row above Close account asks first; only a confirmed question signs out. */
  askSignOut(): void;
  cancelSignOut(): void;
  confirmSignOut(): void;
  goCard(): void;
  goWallet(accountId: string): void;
  goProposals(): void;
}

export function createHomeModel(deps: HomeDeps): HomeModel {
  const locale = deps.locale ?? 'en';
  const store = createStore<HomeState>({ mode: 'loading', accounts: [], kycOff: false, cards: [], transactions: {}, cursors: {}, activityUnavailable: false, filter: 'all', query: '', busy: false, proposalsWaiting: 0, profileAvailable: false, qualificationAvailable: false, referralAvailable: false, perDiems: [], fundedPerDiems: [], funderAvailable: false, fundingLinksAvailable: false, signInMethodsAvailable: false, askingSignOut: false });
  let loads = 0;
  const page = async (accountId: string, cursor?: string): Promise<void> => {
    try {
      const p = await deps.wallet.listTransactions(accountId, cursor);
      store.set((s) => ({ ...s, activityUnavailable: false, transactions: { ...s.transactions, [accountId]: cursor ? [...(s.transactions[accountId] ?? []), ...p.items] : [...p.items] }, cursors: { ...s.cursors, [accountId]: p.nextCursor } }));
    } catch (e) {
      if (errorIs(e, { code: 'FEATURE_OFF' }) || errorIs(e, { status: 404 }) || errorIs(e, { status: 503 })) return store.patch({ activityUnavailable: true });
      throw e;
    }
  };
  return {
    store,
    async load() {
      store.patch({ mode: 'loading', error: undefined, signInMethodsAvailable: false });
      // T-1920: beside the other reads, so Home never waits for this row; an answer for an earlier load is dropped.
      const load = (loads += 1);
      const methods = deps.signInMethods;
      if (methods) void surfaceOn(() => methods.list()).then((on) => (load === loads ? store.patch({ signInMethodsAvailable: on }) : undefined));
      try {
        let kycOff = false;
        const [accounts, kyc, cards] = await Promise.all([
          deps.wallet.listAccounts(),
          deps.kyc.status().catch((e: unknown) => {
            // T-1695: FEATURE_OFF means identity verification is not offered, so no banner; any other failure keeps the old fallback.
            kycOff = errorIs(e, { code: 'FEATURE_OFF' });
            return undefined;
          }),
          deps.cards.listCards().catch(() => ({ items: [] as readonly Card[] })),
        ]);
        const service = deps.status ? await deps.status.get().catch(() => undefined) : undefined;
        // An outage of the proposals endpoint must not cost the member their balances: none waiting, as far as home knows.
        const waiting = deps.proposals ? await deps.proposals.list('pending').then((r) => r.items.length).catch(() => 0) : 0;
        // Likewise the name: unknown reads as not set, and the balances still show.
        const displayName = deps.displayName ? await deps.displayName.get().then((d) => d.displayName).catch(() => undefined) : undefined;
        // Likewise the Israel profile: only a successful read (flag on) shows its Settings row.
        const profileRead = deps.recipientProfile ? await deps.recipientProfile.get().then((p) => ({ available: true, unset: p.category === null }), () => ({ available: false, unset: false })) : { available: false, unset: false };
        const profileAvailable = profileRead.available;
        // And the referral code: its Settings row shows only while the read answers (flag on).
        const referralAvailable = deps.referral ? await deps.referral.mine().then(() => true, () => false) : false;
        // And the qualification standing (T-1756): its Settings row shows only while the read answers.
        const qualificationAvailable = deps.qualification ? await deps.qualification.mine().then(() => true, () => false) : false;
        // And the per-diem accounts: FEATURE_OFF, any other problem or a network failure leave no rows, never an error.
        const perDiems = deps.perDiem ? await deps.perDiem.list().then((r) => r.items.map((i) => ({ enrolmentId: i.enrolmentId, institutionName: i.institutionName }))).catch(() => []) : [];
        // And the per-diems the member funds: first page only; off, any problem or a network failure leave no rows.
        const fundedPerDiems = deps.perDiem ? await deps.perDiem.funded().then((r) => r.items.slice(0, 50).map((i) => ({ enrolmentId: i.enrolmentId, institutionName: i.institutionName, ...(i.memberName !== undefined ? { memberName: i.memberName } : {}) }))).catch(() => []) : [];
        // And the funder surface and the funding links: each row shows only while its flag reads on; an unknown or failed read hides them.
        const features = deps.capabilities ? await deps.capabilities().then((c) => c.features, () => undefined) : undefined;
        const funderAvailable = features?.['billing.stripe'] === true;
        const fundingLinksAvailable = features?.[FUNDER_LINK_FLAG] === true;
        const rows = purseRows(accounts.items);
        const selected = store.get().selectedAccountId ?? rows[0]?.accountId;
        store.patch({ mode: 'ready', accounts: [...accounts.items], kyc, kycOff, cards: [...cards.items], selectedAccountId: selected, service, proposalsWaiting: waiting, displayName, profileAvailable, qualificationAvailable, referralAvailable, perDiems, fundedPerDiems, funderAvailable, fundingLinksAvailable });
        if (selected) await page(selected);
        // T-1138: the profile step comes before the intent choice (consent, profile, intent, dashboard). Offered once: the flag is set
        // before the replace, and the profile screen sets it too. A store that fails answers no; nothing here ever blocks Home.
        let ask = false;
        try {
          ask = profileRead.unset && deps.profilePrompt?.shouldShow() === true;
        } catch {
          ask = false;
        }
        if (ask) {
          deps.profilePrompt?.markSeen();
          deps.router.replace(href(PROFILE_HREF, { returnTo: safeReturnTo(TABS[0]!.href) }));
          return;
        }
        // After the balances are in (so after consent and the profile step, which come before Home); never on an error. A gate that fails answers no.
        let intro = false;
        try {
          intro = deps.intent?.shouldShow() === true;
        } catch {
          intro = false;
        }
        // T-1696: decide before showing. A status that was read and offers nothing (the phase 1 posture) marks the member as having
        // seen it and stays on Home; an unknown status keeps the old path, where the choice screen reads the status for itself.
        if (intro && service && !hasIntentChoices(service)) deps.intent?.markSeen?.();
        else if (intro) deps.router.replace(INTENT_HREF);
      } catch (e) {
        store.patch({ mode: 'error', error: errorIs(e, { status: 503 }) ? 'common.error.unavailable' : 'common.error.generic' });
      }
    },
    async selectAccount(id) {
      store.patch({ selectedAccountId: id, error: undefined });
      if (!store.get().transactions[id]) {
        store.patch({ busy: true });
        await page(id).catch(() => store.patch({ error: 'common.error.generic' }));
        store.patch({ busy: false });
      }
    },
    setFilter(f) {
      store.patch({ filter: f });
    },
    setQuery(q) {
      store.patch({ query: q });
    },
    async loadMore() {
      const s = store.get();
      const id = s.selectedAccountId;
      const cursor = id ? s.cursors[id] : undefined;
      if (!id || !cursor || s.busy) return;
      store.patch({ busy: true });
      await page(id, cursor).catch(() => store.patch({ error: 'common.error.generic' }));
      store.patch({ busy: false });
    },
    groups(accountId) {
      const s = store.get();
      const id = accountId ?? s.selectedAccountId;
      return groupByDay(filterTransactions(id ? (s.transactions[id] ?? []) : [], s.filter, s.query), deps.now(), locale);
    },
    transaction(id) {
      for (const list of Object.values(store.get().transactions)) {
        const t = list.find((x) => x.id === id);
        if (t) return t;
      }
      return undefined;
    },
    async locate(id, accountId) {
      const found = this.transaction(id);
      if (found) return found;
      const account = accountId ?? store.get().selectedAccountId;
      if (!account) return undefined;
      store.patch({ busy: true });
      try {
        if (!store.get().transactions[account]) await page(account);
        for (let n = 0; n < LOCATE_PAGES; n += 1) {
          const hit = store.get().transactions[account]?.find((x) => x.id === id);
          if (hit) return hit;
          const cursor = store.get().cursors[account];
          if (!cursor) return undefined;
          await page(account, cursor);
        }
        return store.get().transactions[account]?.find((x) => x.id === id);
      } catch {
        store.patch({ error: 'common.error.generic' });
        return undefined;
      } finally {
        store.patch({ busy: false });
      }
    },
    async reloadRow(id) {
      const loaded = store.get().transactions;
      const account = Object.keys(loaded).find((a) => loaded[a]!.some((x) => x.id === id));
      if (!account) return undefined;
      store.patch({ busy: true });
      try {
        const [accounts, first] = await Promise.all([deps.wallet.listAccounts(), deps.wallet.listTransactions(account)]);
        const items = [...first.items];
        let cursor = first.nextCursor;
        const found = () => items.find((x) => x.id === id);
        for (let n = 1; n < LOCATE_PAGES && !found() && cursor; n += 1) {
          const next = await deps.wallet.listTransactions(account, cursor);
          items.push(...next.items);
          cursor = next.nextCursor;
        }
        const row = found();
        if (row) store.set((s) => ({ ...s, accounts: [...accounts.items], transactions: { ...s.transactions, [account]: items }, cursors: { ...s.cursors, [account]: cursor } }));
        return row;
      } catch {
        return undefined;
      } finally {
        store.patch({ busy: false });
      }
    },
    goVerify() {
      deps.router.push(deps.kycHref ?? '/kyc');
    },
    goReceiveIn() {
      deps.router.push(deps.receiveInHref ?? '/settings/currency');
    },
    goAppearance() {
      deps.router.push(deps.appearanceHref ?? '/settings/appearance');
    },
    goNotifications() {
      deps.router.push(NOTIFICATIONS_SETTINGS_HREF);
    },
    goSignInMethods() {
      deps.router.push(SIGN_IN_METHODS_SETTINGS_HREF);
    },
    goName() {
      deps.router.push(deps.nameHref ?? '/settings/name');
    },
    goClose() {
      deps.router.push(deps.closeHref ?? '/settings/close');
    },
    askSignOut() {
      store.patch({ askingSignOut: true });
    },
    cancelSignOut() {
      store.patch({ askingSignOut: false });
    },
    confirmSignOut() {
      if (!store.get().askingSignOut) return;
      store.patch({ askingSignOut: false });
      deps.signOut?.();
      deps.router.replace('/(auth)/sign-in');
    },
    goProfile() {
      deps.router.push(deps.profileHref ?? PROFILE_SETTINGS_HREF);
    },
    goQualification() {
      deps.router.push(deps.qualificationHref ?? QUALIFICATION_SETTINGS_HREF);
    },
    goReferral() {
      deps.router.push(deps.referralHref ?? REFERRAL_SETTINGS_HREF);
    },
    goFundingLinks() {
      deps.router.push(FUNDING_LINKS_HREF);
    },
    goPerDiem(enrolmentId) {
      deps.router.push(`${deps.perDiemHref ?? '/per-diem'}?enrolment=${encodeURIComponent(enrolmentId)}`);
    },
    goFundedPerDiem(enrolmentId) {
      deps.router.push(`${deps.perDiemHref ?? '/per-diem'}?enrolment=${encodeURIComponent(enrolmentId)}&as=funder`);
    },
    goCard() {
      deps.router.push(deps.cardHref ?? '/card');
    },
    goProposals() {
      deps.router.push(deps.proposalsHref ?? '/settings/assistants/proposal');
    },
    goWallet(accountId) {
      deps.router.push(`${deps.walletHref ?? '/wallet'}?account=${encodeURIComponent(accountId)}`);
    },
  };
}
