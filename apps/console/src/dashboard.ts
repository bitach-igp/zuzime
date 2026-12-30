// I02 dashboard (T-0635, REQ-INS-017): the console's landing for any staff role. Tiles: the onboarding funnel
// (invited → verified → active) with each step's share of the roster in whole percents; the master balance per
// currency (the market's own currency always, the other only when it holds money); the next allowance runs with
// their dates; fees still due. An institution with nobody on its roster reads as a sentence that points at the
// roster import. Amounts are bigint all the way to the formatter.
import { fromWire, type Money } from '@zuz/domain';
import type { Schemas } from '@zuz/sdk';
import { fmt, paidKey } from './allowances.ts';
import { memberApi } from './api.ts';
import { getConfig } from './config.ts';
import { t, type CopyKey, type Locale } from './i18n.ts';
import { requestContext } from './request.ts';

export type Dashboard = Schemas['InstitutionDashboard'];
export type Market = 'IL' | 'US';

export interface Funnel {
  invited: number;
  verified: number;
  active: number;
  total: number;
  /** Each step's share of the roster, in whole percents that add up to 100 (or all 0 for an empty roster). */
  percent: { invited: number; verified: number; active: number };
}

/** Largest-remainder rounding, so the three shares always add up to exactly 100. */
export function funnel(d: Dashboard): Funnel {
  const { invited, verified, active } = d.roster;
  const total = invited + verified + active;
  if (total === 0) return { invited, verified, active, total, percent: { invited: 0, verified: 0, active: 0 } };
  const raw = { invited: (invited * 100) / total, verified: (verified * 100) / total, active: (active * 100) / total };
  const floor = { invited: Math.floor(raw.invited), verified: Math.floor(raw.verified), active: Math.floor(raw.active) };
  let left = 100 - floor.invited - floor.verified - floor.active;
  const order = (['invited', 'verified', 'active'] as const).slice().sort((a, b) => raw[b] - floor[b] - (raw[a] - floor[a]));
  for (const k of order) if (left-- > 0) floor[k] += 1;
  return { invited, verified, active, total, percent: floor };
}

const MARKET_CURRENCY: Record<Market, 'ILS' | 'USD'> = { IL: 'ILS', US: 'USD' };

/** The balances to show: the market's currency always, first; any other only when it is not zero. */
export function balances(d: Dashboard, market: Market): Money[] {
  const all = d.balances.map(fromWire);
  const own = MARKET_CURRENCY[market];
  return [...all.filter((m) => m.currency === own), ...all.filter((m) => m.currency !== own && m.minor !== 0n)];
}

export const isEmpty = (d: Dashboard): boolean => funnel(d).total === 0;

/** The next runs as lines: name, date and amount. The name is staff text, shown as written. */
export interface RunLine {
  name: string;
  date: string;
  amount: string;
  members: number;
  rail?: 'per_diem' | 'ledger';
}
export const runLines = (d: Dashboard, locale: Locale): RunLine[] =>
  d.upcomingRuns.map((r) => ({ name: r.name, date: r.date, amount: fmt(r.amount, locale), members: r.memberCount, ...(r.rail ? { rail: r.rail } : {}) }));

/** One run as a sentence; on the per-diem rail the count is of beneficiaries (T-2304). */
export const runText = (r: RunLine, locale: Locale): string => t(paidKey('dash.runs.line', r.rail), locale, { date: r.date, name: r.name, amount: r.amount, members: r.members });

/** Fees still due, one line per currency; none reads as a sentence. */
export const feeLines = (d: Dashboard, locale: Locale): string[] => d.feesDue.map((m) => fmt(m, locale));

export interface PageLink {
  href: string;
  label: CopyKey;
}

/** The page a tile opens. Every staff role reads it; who may act on it is the page's business. */
export const TILES: readonly PageLink[] = [{ href: '/allowances', label: 'nav.allowances' }];

/** The navigation links that follow a flag, in their order: each shows while one of its flags is on (T-2305). */
const FLAG_LINKS: readonly (PageLink & { flags: readonly string[] })[] = [
  { href: '/cohorts', label: 'nav.cohorts', flags: ['institutions.money'] },
  { href: '/allowances', label: 'nav.allowances', flags: ['institutions.money', 'institutions.perDiemFunding'] },
  { href: '/collections', label: 'nav.collections', flags: ['institutions.money'] },
  { href: '/payouts', label: 'nav.payouts', flags: ['payouts.nium'] },
];

/** The layout asks on every page, so a slow answer must not hold the page. */
const LINKS_TIMEOUT_MS = 1500;

/** The links whose flag the capabilities say is on. An answer that fails or takes longer than `timeoutMs` shows none; the pages themselves still open. */
export async function flagLinks(capabilities: (signal: AbortSignal) => Promise<{ features: Readonly<Record<string, boolean>> }>, timeoutMs: number = LINKS_TIMEOUT_MS): Promise<readonly PageLink[]> {
  const signal = AbortSignal.timeout(timeoutMs);
  const late = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true }));
  try {
    const { features } = await Promise.race([capabilities(signal), late]);
    return FLAG_LINKS.filter((x) => x.flags.some((f) => features[f] === true));
  } catch {
    return [];
  }
}

/** The same for this request's staff member; none, and no call, for anyone without an institution. */
export async function navLinks(): Promise<readonly PageLink[]> {
  const { landing, access } = await requestContext();
  if (landing.kind !== 'dashboard' || !access) return [];
  return flagLinks((signal) => memberApi(getConfig().CONSOLE_API_URL, access).capabilities(signal));
}
