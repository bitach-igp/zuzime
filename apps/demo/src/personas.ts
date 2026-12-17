// The demo's people (T-0032): who the eighteen money flows in docs/bank-review/money-flows.md start from,
// and a passkey each can sign in with on every run. Names and phones are fictional: phones sit in the
// reserved 555-01xx range. A persona's key derives everything else (device id, passkey, idempotency keys),
// so a second seed run finds the first run's people instead of making new ones.
// Browser-safe (the member app's development build imports it for its persona picker, T-0033): no
// `node:` imports, and the passkey comes from @zuz/ports/seeded, which is WebCrypto only.
import { SeededPasskey } from '@zuz/ports/seeded';

export type Market = 'US' | 'IL';
export type Currency = 'USD' | 'ILS';

export interface Persona {
  /** Stable key: device id, passkey and idempotency keys derive from it. */
  key: string;
  name: string;
  /** E.164, in the fictional 555-01xx range. */
  phone: string;
  /** The market whose walkthroughs use this persona. The party itself has no market: every member holds both purses. */
  market: Market;
  /** T2 also issues the virtual card (card.virtual is on in the demo). */
  kyc: 'T1' | 'T2';
  /** Card loads (fixture pm_ok, settled at once) that fund the purses, in minor units. */
  loads: readonly { currency: Currency; minor: bigint }[];
  /** The recordings (docs/bank-review/README.md) that start from this persona. */
  recs: readonly string[];
  role: string;
  /** Institution staff role the seed grants at the demo yeshiva through the admin API (T-0034). */
  staff?: 'finance';
}

export const PERSONAS: readonly Persona[] = [
  { key: 'dana', name: 'Dana Example', phone: '+15555550101', market: 'US', kyc: 'T2', loads: [{ currency: 'USD', minor: 50_000n }], recs: ['REC-01', 'REC-02', 'REC-04', 'REC-05', 'REC-07', 'REC-09', 'REC-16'], role: 'US member, sender' },
  { key: 'avi', name: 'Avi Example', phone: '+15555550102', market: 'US', kyc: 'T1', loads: [], recs: ['REC-05', 'REC-08'], role: 'US member, Dana pays him' },
  { key: 'noa', name: 'Noa Example', phone: '+15555550103', market: 'IL', kyc: 'T2', loads: [{ currency: 'ILS', minor: 500_000n }, { currency: 'USD', minor: 10_000n }], recs: ['REC-03', 'REC-07', 'REC-08', 'REC-10', 'REC-14'], role: 'IL member, both purses' },
  { key: 'maya', name: 'Maya Example', phone: '+15555550104', market: 'IL', kyc: 'T1', loads: [{ currency: 'ILS', minor: 100_000n }], recs: ['REC-06', 'REC-14'], role: 'new pair, sender' },
  { key: 'eli', name: 'Eli Example', phone: '+15555550105', market: 'IL', kyc: 'T1', loads: [], recs: ['REC-06', 'REC-14'], role: 'new pair, recipient; has never been paid by Maya' },
  { key: 'tamar', name: 'Tamar Example', phone: '+15555550106', market: 'US', kyc: 'T2', loads: [{ currency: 'USD', minor: 20_000n }], recs: ['REC-12'], role: 'member with an open virtual card' },
  { key: 'ruth', name: 'Ruth Example', phone: '+15555550107', market: 'US', kyc: 'T1', loads: [{ currency: 'USD', minor: 3_000n }], recs: ['REC-17'], role: 'ready to close: card-loaded money only, no holds' },
  { key: 'ben', name: 'Ben Example', phone: '+15555550108', market: 'US', kyc: 'T1', loads: [], recs: ['REC-01'], role: "funder: pays Dana's demo membership (T-0933)" },
  { key: 'rivka', name: 'Rivka Example', phone: '+15555550109', market: 'IL', kyc: 'T2', loads: [], recs: ['REC-13', 'REC-14', 'REC-15'], role: 'yeshiva finance: imports the roster, requests runs and payouts; the yeshiva\'s KYB control person', staff: 'finance' },
  { key: 'shimon', name: 'Shimon Example', phone: '+15555550110', market: 'IL', kyc: 'T1', loads: [], recs: ['REC-13', 'REC-14'], role: 'yeshiva finance: the second approver', staff: 'finance' },
];

/**
 * The demo yeshiva (T-0034): onboarded by one staff admin, its finance staff granted by that admin and
 * approved by a second (REQ-ADM-004), and its roster imported by its first finance persona. The roster's
 * names and funder addresses are fictional; `example.test` never resolves.
 */
export const INSTITUTION = {
  key: 'yeshiva',
  name: 'Yeshivat Zuz (demo)',
  market: 'IL' as Market,
  /** Staff persona keys (`STAFF_PERSONAS` below): Ada proposes, Abe approves. */
  admins: ['staff-admin-1', 'staff-admin-2'] as const,
  /**
   * Cleo Compliance runs the yeshiva's automated KYB checks and decides it (T-0621, T-0622), with Rivka (T2)
   * as its control person and signatory; she records its own bank account and Carl approves it (T-0623).
   */
  compliance: 'staff-compliance-1',
  secondCompliance: 'staff-compliance-2',
  kybControl: 'rivka',
  /** The simulator's clean amuta number (a `456` ending), and a fictional IBAN with a valid checksum. */
  identifier: '580123456',
  payoutIban: 'IL620108000000099999999',
  roster: {
    /**
     * Three IL personas study at the yeshiva (T-0626): each accepts the invite their row sent and, verified at
     * T1 or above already, is active at once, so the yeshiva's allowance runs have someone to pay.
     */
    students: [
      { persona: 'noa', funderEmail: 'funder.noa@example.test', programme: 'Shiur Alef' },
      { persona: 'maya', funderEmail: 'funder.maya@example.test', programme: 'Shiur Alef' },
      { persona: 'eli', funderEmail: 'funder.eli@example.test', programme: 'Shiur Bet' },
    ],
    mapping: { memberName: 'name', funderEmail: 'funder_email', programme: 'programme' },
  },
} as const;

/**
 * The demo's add-on price rule (T-0929), set through the admin API by two Zuz finance staff, as production would:
 * 25% on the eSIM vendor's cost for the simulator's Israel plans, rounded up to .99. Illustrative only; the real
 * margin is Zuz finance's to set in A05.
 */
export const DEMO_PRICE_RULE = {
  kind: 'esim',
  provider: 'simulator',
  skuPattern: '^IL-[0-9]',
  marginBps: 2500,
  floor: { minor: '0', currency: 'USD' },
  roundTo99: true,
  priority: 100,
  reason: 'Demo: 25% on cost for the simulator\'s Israel eSIM plans (illustrative; not a real margin)',
  /** Zuz's two finance staff (`STAFF_PERSONAS` below). */
  proposer: 'staff-finance-1',
  approver: 'staff-finance-2',
} as const;

/**
 * The demo's plans (T-0933), one per market in its own currency, proposed and approved through the admin API by two
 * Zuz finance staff as production would (T-0932). The codes and names say demo and the prices are placeholders:
 * the real prices are Zuz finance's to enter in A13 (decision 5). No P2P limit is named, so members keep the
 * platform's own.
 */
export const DEMO_PLANS = [
  { planCode: 'demo-club-il', name: 'Demo Club Israel (demo price)', market: 'IL', price: { minor: '18000', currency: 'ILS' }, termMonths: 10 },
  { planCode: 'demo-club-us', name: 'Demo Club US (demo price)', market: 'US', price: { minor: '4900', currency: 'USD' }, termMonths: 10 },
].map((p) => ({
  ...p,
  entitlements: { 'esim.dataGb': { limit: '5', unit: 'gb', period: 'month' }, 'concierge.calls': { limit: '3', unit: 'calls', period: 'term' } },
  reason: 'Demo seed: a placeholder price, not a real one (decision 5)',
})) as readonly { planCode: string; name: string; market: 'IL' | 'US'; price: { minor: string; currency: 'ILS' | 'USD' }; termMonths: number; entitlements: Record<string, { limit: string; unit: 'gb' | 'calls'; period: 'month' | 'term' }>; reason: string }[];

/** Ben funds Dana's membership on the US demo plan (REC-01, REC-04). */
export const FUNDING = { funder: 'ben', member: 'dana', planCode: 'demo-club-us' } as const;

/** Personas the contract cannot make yet. Listed, never created through SQL. */
export const MISSING: readonly { who: string; recs: readonly string[]; why: string }[] = [];

/** The yeshiva's roster file: one row per student persona, under the persona's own name. */
export const rosterCsv = (): string =>
  ['name,funder_email,programme', ...INSTITUTION.roster.students.map((r) => `${PERSONAS.find((p) => p.key === r.persona)!.name},${r.funderEmail},${r.programme}`)].join('\n');

export const deviceIdOf = (p: Persona): string => `demo-${p.key}`;

// One device per persona per process, so assertions made within the same millisecond still count up.
const devices = new Map<string, Promise<SeededPasskey>>();
export const passkeyOf = (p: Persona): Promise<SeededPasskey> => devices.get(p.key) ?? devices.set(p.key, SeededPasskey.fromSeed(p.key)).get(p.key)!;

/** A Zuz staff persona (T-1489): one per console role. */
export interface StaffPersona {
  sub: string;
  name: string;
  email: string;
  roles: readonly string[];
}

/**
 * The demo's Zuz staff (T-1492: the one list, since the simulator's identity provider is gone). Kept here, not in `@zuz/simulators`:
 * importing its entry point would pull `node:` modules into the member app's browser build, which imports this file. `sub` is the stable
 * persona key (seed code and the console's sign-in page name staff by it); the account's own id is the staff id the seed signs tokens with.
 * One per console role, a second admin for two-person flips, a second finance member for deposits (T-0615), and a second compliance
 * member for payout accounts (T-0623).
 */
export const STAFF_PERSONAS: readonly StaffPersona[] = [
  { sub: 'staff-support-1', name: 'Sam Support', email: 'sam.support@example.test', roles: ['support'] },
  { sub: 'staff-compliance-1', name: 'Cleo Compliance', email: 'cleo.compliance@example.test', roles: ['compliance'] },
  { sub: 'staff-compliance-2', name: 'Carl Compliance', email: 'carl.compliance@example.test', roles: ['compliance'] },
  { sub: 'staff-finance-1', name: 'Finn Finance', email: 'finn.finance@example.test', roles: ['finance'] },
  { sub: 'staff-finance-2', name: 'Fern Finance', email: 'fern.finance@example.test', roles: ['finance'] },
  { sub: 'staff-admin-1', name: 'Ada Admin', email: 'ada.admin@example.test', roles: ['admin'] },
  { sub: 'staff-admin-2', name: 'Abe Admin', email: 'abe.admin@example.test', roles: ['admin'] },
];

/**
 * Each staff persona's fixed passkey seed, like a member persona's key, so a re-run signs in with the credential the first run enrolled.
 * Simulator only (anyone holding a seed can sign, the point of a demo): the relying party is `zuz.example`, never a real one.
 */
export const STAFF_PASSKEY_SEEDS: Readonly<Record<string, string>> = Object.fromEntries(STAFF_PERSONAS.map((p) => [p.sub, `zuz-demo-staff:${p.sub}`]));

/**
 * The staff persona the recordings' console browser signs in as (T-1664). The console's Today page reads the compliance alerts, which
 * the API gives to finance, compliance and admin only; Sam Support is none of them, so the page threw `AdminDataError: Needs one of: finance,
 * compliance, admin`. An admin the recordings' staff API does not use (its sessions and passkey counters stay apart), as the screenshot
 * script's console is.
 */
export const RECORDING_CONSOLE_STAFF = 'staff-admin-2';

const staffDevices = new Map<string, Promise<SeededPasskey>>();
/** One passkey per staff persona per process, so assertions made within the same millisecond still count up. */
export const staffPasskeyOf = (sub: string): Promise<SeededPasskey> => {
  const seed = STAFF_PASSKEY_SEEDS[sub];
  if (!seed) throw new Error(`No staff persona ${sub}`);
  return staffDevices.get(sub) ?? staffDevices.set(sub, SeededPasskey.fromSeed(seed)).get(sub)!;
};
