// Providers table rows (A07): every port in every market with its current binding, switch-on readiness
// and kill switch state, built from the port catalogue plus the stored bindings and flags. Bindings are
// per market (T-0913); flags are club-wide, so both markets' rows show the same flags. A row is live only
// where a vendor is bound: a flag on over the simulator is that market still on the simulator (T-0916).
import { PORTS, type Market, type PortDescriptor } from '@zuz/ports';
import type { AdminActor, FlagState, ProviderBinding } from '../data/types.ts';
import { jerusalem } from '../team/audit-view.ts';
import { evaluateFlip, gatesFor } from './release-gates.ts';

/** What a list says about one flag. */
export interface FlagRow {
  key: string;
  on: boolean;
  gatesTicked: number;
  gatesTotal: number;
  pending: boolean;
}

export interface ProviderRow {
  capability: string;
  market: Market;
  port: string;
  direction: PortDescriptor['direction'];
  binding: string;
  vendors: readonly string[];
  degraded: boolean;
  contractGreenNights: number;
  flags: FlagRow[];
  /** "live" when a flag is on and a vendor is bound in this market; "ready" when at least one flag could go live now; "simulator" when nothing is bound yet. */
  status: 'live' | 'degraded' | 'ready' | 'simulator' | 'blocked';
}

const MARKETS: readonly Market[] = ['IL', 'US'];

/** The roles that may see the audit log (T-1623). Here this only chooses a sentence: the API decides who reads the log. */
const AUDIT_ROLES: readonly string[] = ['admin', 'compliance'];

/** When a flag last changed, and who only when the data names one (T-2342): the API's answer gives the time alone. */
export function lastChangedWords(flag: Pick<FlagState, 'lastChangedAt' | 'lastChangedBy'>, viewer: AdminActor): string {
  if (!flag.lastChangedAt) return 'Never changed';
  const at = `Last changed ${jerusalem(flag.lastChangedAt)} (Israel)`;
  if (flag.lastChangedBy) return `${at} by ${flag.lastChangedBy}`;
  return viewer.roles.some((r) => AUDIT_ROLES.includes(r)) ? `${at}. The audit log on the Providers and flags page lists recent flag changes and shows who, by staff id (for a flip, the approver).` : at;
}

const flagRow = (key: string, f: FlagState | undefined): FlagRow => {
  const gates = gatesFor(key);
  return { key, on: f?.on ?? false, gatesTicked: gates.filter((g) => f?.gatesTicked.includes(g.id)).length, gatesTotal: gates.length, pending: f?.pendingFlip !== undefined };
};

/** The flags that none of these port rows shows, by key (T-2325), so that every flag has a link on A07. */
export function otherFlagRows(rows: readonly ProviderRow[], flags: readonly FlagState[]): FlagRow[] {
  const shown = new Set(rows.flatMap((r) => r.flags.map((f) => f.key)));
  return flags.filter((f) => !shown.has(f.key)).map((f) => flagRow(f.key, f)).sort((a, b) => (a.key < b.key ? -1 : 1));
}

export function providerRows(bindings: readonly ProviderBinding[], flags: readonly FlagState[]): ProviderRow[] {
  const byKey = new Map(flags.map((f) => [f.key, f]));
  // Only markets the console has a binding for (T-1180): a market with no API configured has no rows, not simulator rows.
  const markets = MARKETS.filter((m) => bindings.some((x) => x.market === m));
  return PORTS.flatMap((p) => markets.map((market) => {
    const b = bindings.find((x) => x.capability === p.capability && x.market === market);
    const rows = p.flags.map((key) => flagRow(key, byKey.get(key)));
    const anyOn = rows.some((r) => r.on);
    const anyReady = rows.some((r) => !r.on && evaluateFlip(r.key, byKey.get(r.key)?.gatesTicked ?? [], []).gatesComplete);
    const bound = b !== undefined && b.binding !== 'simulator';
    const status: ProviderRow['status'] = b?.degraded ? 'degraded' : anyOn && bound ? 'live' : anyOn ? 'simulator' : !bound ? (anyReady ? 'ready' : 'simulator') : anyReady ? 'ready' : 'blocked';
    return { capability: p.capability, market, port: p.port, direction: p.direction, binding: b?.binding ?? 'simulator', vendors: p.vendors, degraded: b?.degraded ?? false, contractGreenNights: b?.contractGreenNights ?? 0, flags: rows, status };
  }));
}
