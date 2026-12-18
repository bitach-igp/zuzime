// The row-to-payment probe (T-1682, REQ-LED-003). OWNER-RUN against the Crowded SANDBOX only; an agent session never runs it and never contacts the vendor.
// The open fact (README, "Transaction list rows and an originated ACH, sandbox 2026-12-17"): a book move's two list rows share one `id` that is NOT the
// payment's id, and an originated ACH's debit row carries our addenda in no key, so it is not known how a bank row ties to a payment we sent. This module
// sends at most ONE 1-cent book move and TWO 1-dollar ACHes (one is simulated, one is cancelled at once), reads the payment objects and both feeds, and
// PRINTS FACTS ONLY: key NAMES, booleans, counts, seconds, plain words and the cancel's error message text (trimmed to 120 characters, ids and emails masked).
// It never prints a value: no id, amount, email, name, token, vendor text. Every step degrades to "printed what it could": a failed step is named in
// the output and in `failedSteps`, and the run goes on where that is safe. The sandbox block in `sandbox.contract.test.ts` is its only caller, and it is
// skipped unless CROWDED_SANDBOX_ROW_LINK=1 (and the sandbox variables) are set. It refuses a second run in one process and any host but the sandbox's.
import { randomBytes, randomInt } from 'node:crypto';
import { money } from '@zuz/domain';
import { InstitutionBankingError } from '@zuz/ports';
import { CrowdedApiError, CrowdedClient, SANDBOX_BASE_URL } from './client.ts';
import { CrowdedInstitutionBankingAdapter } from './institution-banking.ts';
import { isRecord, toCents } from './map.ts';
import { CrowdedMemberAccounts } from './member-accounts.ts';
import { CrowdedMirror } from './mirror.ts';

type Fetch = typeof globalThis.fetch;

/** The most the probe may send, in total: one 1-cent book move and two 1-dollar ACHes (ACH 1 is simulated, ACH 2 is cancelled at once). */
export const MAX_BOOK_MOVES = 1;
export const MAX_ACHS = 2;

/** A stop with a message that is safe to print (it holds no vendor text). */
export class ProbeStop extends Error {}

/** A plain word (a type, a status, a direction) or `other`: never free text. */
export const plainWord = (v: unknown): string => (typeof v === 'string' && /^[A-Za-z_]{1,40}$/.test(v) ? v : 'other');

const SAFE_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
/** A key name as a schema name, or `other` (a key that is itself data, such as an id used as a map key, is never printed). */
const safeKey = (k: string): string => (SAFE_KEY.test(k) ? k : 'other');

/** An error code a step may print: capitals and underscores only (a vendor's or a port's closed code), else nothing. */
const safeCode = (v: unknown): string | undefined => (typeof v === 'string' && /^[A-Z_]{1,40}$/.test(v) ? v : undefined);

/** `HTTP <status>` and the code when it is a safe one: the vendor's answer as a step may print it. Never its message, body or request id. */
const apiFailure = (e: CrowdedApiError): string => `HTTP ${e.status}${safeCode(e.code) !== undefined ? ` ${safeCode(e.code)}` : ''}`;

/** How many `cause` links of an error are followed when looking for the vendor's answer. */
export const MAX_CAUSE_DEPTH = 5;

/** The `HTTP <status>[ <code>]` of the first (nearest) CrowdedApiError in `e`'s `cause` chain (`e` itself excluded), or undefined. Bounded by `MAX_CAUSE_DEPTH` (so a cycle ends); a property that throws, on any link or on the found error, gives undefined. */
function causeFailure(e: Error): string | undefined {
  let current: unknown = e;
  try {
    for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
      current = (current as Error).cause;
      if (!(current instanceof Error)) return undefined;
      if (current instanceof CrowdedApiError) return apiFailure(current);
    }
  } catch {
    // A hostile getter: no vendor status to add.
  }
  return undefined;
}

/** Any other Error: its name (a plain identifier, else `other`), its `code` when that is a safe code, and the HTTP status of a CrowdedApiError in its cause chain. */
function errorFailure(e: Error): string {
  const parts: string[] = [];
  try {
    parts.push(typeof e.name === 'string' ? safeKey(e.name) : 'Error');
  } catch {
    parts.push('Error');
  }
  try {
    const code = safeCode((e as { code?: unknown }).code);
    if (code !== undefined) parts.push(code);
  } catch {
    // A getter that throws: the name alone.
  }
  const cause = causeFailure(e);
  if (cause !== undefined) parts.push(cause);
  return parts.join(' ');
}

/**
 * A failure as a step may print it: the HTTP status and the error code only, never the vendor's message, a body, an id or an email. A CrowdedApiError is `HTTP <status>[ <code>]`; an
 * InstitutionBankingError is its code (as the T-1651 ACH block always printed it); any other Error is `<name>[ <code>][ HTTP <status>[ <code>]]` (a FundingAccountError says
 * `FundingAccountError PROVIDER_UNAVAILABLE`, and the HTTP part shows only when a CrowdedApiError is in its `cause` chain). Anything else is `error`.
 */
export const safeFailure = (e: unknown): string =>
  e instanceof ProbeStop ? e.message : e instanceof CrowdedApiError ? apiFailure(e) : e instanceof InstitutionBankingError ? e.code : e instanceof Error ? errorFailure(e) : 'error';

// ---- pure helpers: what may be printed ------------------------------------------------------------------------------------------------------------------

const isScalar = (v: unknown): v is string | number => typeof v === 'string' || typeof v === 'number';

/** Every top-level scalar of `value` and every scalar one level down (an object's field, an array element, or an array element's field), as [name, text]. */
function* scalarFields(value: unknown): Generator<[string, string]> {
  if (!isRecord(value)) return;
  for (const [k, v] of Object.entries(value)) {
    const name = safeKey(k);
    if (isScalar(v)) {
      yield [name, String(v)];
    } else if (isRecord(v)) {
      for (const [k2, v2] of Object.entries(v)) if (isScalar(v2)) yield [`${name}.${safeKey(k2)}`, String(v2)];
    } else if (Array.isArray(v)) {
      for (const el of v) {
        if (isScalar(el)) yield [`${name}[]`, String(el)];
        else if (isRecord(el)) for (const [k2, v2] of Object.entries(el)) if (isScalar(v2)) yield [`${name}[].${safeKey(k2)}`, String(v2)];
      }
    }
  }
}

/**
 * The NAMES of the fields of `payment` (top level and one level down) whose value equals `rowId`. Only names leave this function, never a value.
 * An empty or non-id `rowId` matches nothing (so an empty field never "equals" an empty id).
 */
export function equalFieldNames(payment: unknown, rowId: unknown): string[] {
  if (!((typeof rowId === 'string' && rowId !== '') || typeof rowId === 'number')) return [];
  const want = String(rowId);
  const names = new Set<string>();
  for (const [name, text] of scalarFields(payment)) if (text === want) names.add(name);
  return [...names];
}

/** As `equalFieldNames`, for the accountId-scoped pairs a row's `id` and `accountId` can make (`id-account`, `account-id`, with `-`, `:` or `_`). */
export function pairedFieldNames(payment: unknown, row: { id?: string | undefined; accountId?: string | undefined }): string[] {
  if (row.id === undefined || row.id === '' || row.accountId === undefined || row.accountId === '') return [];
  const names = new Set<string>();
  for (const sep of ['-', ':', '_']) for (const pair of [`${row.id}${sep}${row.accountId}`, `${row.accountId}${sep}${row.id}`]) for (const n of equalFieldNames(payment, pair)) names.add(n);
  return [...names];
}

/** The key NAMES of `value`: top level, then one level down (`a.b` for an object's key, `a[].b` for the key of an array's objects). Never a value. */
export function keyNames(value: unknown, max = 60): string[] {
  const names = new Set<string>();
  if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) {
      const name = safeKey(k);
      names.add(name);
      if (isRecord(v)) for (const k2 of Object.keys(v)) names.add(`${name}.${safeKey(k2)}`);
      else if (Array.isArray(v)) for (const el of v) if (isRecord(el)) for (const k2 of Object.keys(el)) names.add(`${name}[].${safeKey(k2)}`);
    }
  }
  return [...names].slice(0, max);
}

/** `[a,b]` for a list of names (names only: see `keyNames`, `equalFieldNames`). */
export const list = (names: readonly string[]): string => `[${names.join(',')}]`;

/** The vendor's error message as the probe may print it: ids, emails and long digit runs masked, printable ASCII only, one line, cut to 120 characters. */
export function safeMessage(text: unknown, max = 120): string {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '<email>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b[0-9a-f]{12,}\b/gi, '<id>')
    .replace(/\d{4,}/g, '<n>')
    .replace(/\s+/g, ' ')
    .replace(/[^\x20-\x7E]/g, '?')
    .trim()
    .slice(0, max);
}

/** One list row reduced to what the probe may print and compare. `title`, `summary`, `id` and `accountId` are kept to compare and are never printed. */
export interface RowView {
  /**
   * The identity of a row: `id`, `accountId`, `direction`, `type`, `amount` and `createdAt` joined (never printed). An `id` alone is not enough: a return
   * row or a fee row can be posted with the debit's `id` on the same account, and must still be seen as a new row. A row listed twice is one row.
   */
  key: string;
  id: string | undefined;
  accountId: string | undefined;
  type: string;
  direction: string;
  keys: string[];
  title: string;
  summary: string;
  /** The second (of the poll) in which the row first showed. */
  second: number;
}

export function rowView(raw: unknown, second: number): RowView | undefined {
  if (!isRecord(raw)) return undefined;
  const text = (v: unknown): string | undefined => (isScalar(v) && String(v) !== '' ? String(v) : undefined);
  const id = text(raw['id']);
  const accountId = text(raw['accountId']);
  const part = (v: unknown): string => (isScalar(v) ? String(v) : '');
  const key = [id, accountId, raw['direction'], raw['type'], raw['amount'], raw['createdAt']].map(part).join('|');
  return { key, id, accountId, type: plainWord(raw['type']), direction: plainWord(raw['direction']), keys: keyNames(raw), title: typeof raw['title'] === 'string' ? raw['title'] : '', summary: typeof raw['summary'] === 'string' ? raw['summary'] : '', second };
}

const hasFee = (text: string): boolean => /fee/i.test(text);
const has = (text: string, needle: string): boolean => needle !== '' && text.includes(needle);

/** A row's printable facts: plain words, key names, a boolean and the second it showed. */
export const describeRow = (r: RowView): string => `type=${r.type} direction=${r.direction} keys=${list(r.keys)} summaryHasFee=${hasFee(r.summary)} firstSeenAtSecond=${r.second}`;

/** A row that looks like the originated-ACH fee: its type says so, or its text says `fee`. */
export const isFeeRow = (r: RowView): boolean => r.type === 'feeTransaction' || hasFee(r.summary) || hasFee(r.title);

/** Of the new rows an ACH made: the fee row (first that looks like one) and the debit row (the first of the others, a Debit before any other). */
export function classifyAchRows(rows: readonly RowView[]): { debit: RowView | undefined; fee: RowView | undefined } {
  const fee = rows.find(isFeeRow);
  const rest = rows.filter((r) => r !== fee);
  return { debit: rest.find((r) => r.direction === 'Debit') ?? rest[0], fee };
}

/** The seconds, from the send, at which the feeds are read: every second for 10 seconds, then every 5 seconds, up to `maxSeconds`. */
export function pollSchedule(maxSeconds: number): number[] {
  const out: number[] = [];
  for (let s = 1; s <= Math.min(10, maxSeconds); s++) out.push(s);
  for (let s = 15; s <= maxSeconds; s += 5) out.push(s);
  return out;
}

/** The limits on what the probe may send; `take` throws before a send that would pass one, and the count is what the output reports. */
export function createBudget(limits: { bookMoves: number; achs: number } = { bookMoves: MAX_BOOK_MOVES, achs: MAX_ACHS }) {
  const used = { bookMoves: 0, achs: 0 };
  return {
    take(kind: 'bookMoves' | 'achs'): void {
      if (used[kind] >= limits[kind]) throw new ProbeStop(`the probe may send at most ${limits[kind]} ${kind === 'achs' ? 'ACHes' : 'book move'}`);
      used[kind]++;
    },
    used: (): { bookMoves: number; achs: number } => ({ ...used }),
  };
}

/**
 * Wraps `fetch` and remembers the latest FAILED answer: its status, its body's key names and the body's `message` text (kept in memory; only
 * `safeMessage` of it is ever printed). Nothing else is kept, and the wrapped answer is returned untouched.
 */
export function recordingFetch(inner: Fetch): { fetch: Fetch; last: () => { status: number; keys: string[]; message: string } | undefined; clear: () => void } {
  let last: { status: number; keys: string[]; message: string } | undefined;
  const wrapped: Fetch = async (input, init) => {
    const res = await inner(input, init);
    if (!res.ok) {
      try {
        const body: unknown = JSON.parse(await res.clone().text());
        const nested = isRecord(body) && isRecord(body['error']) ? body['error']['message'] : undefined;
        const message = isRecord(body) && typeof body['message'] === 'string' ? body['message'] : typeof nested === 'string' ? nested : '';
        last = { status: res.status, keys: keyNames(body), message };
      } catch {
        last = { status: res.status, keys: [], message: '' };
      }
    }
    return res;
  };
  return { fetch: wrapped, last: () => last, clear: () => void (last = undefined) };
}

// ---- the feeds ------------------------------------------------------------------------------------------------------------------------------------

type Sleep = (ms: number) => Promise<void>;

/** Reads named feeds (`GET .../transactions` of the chapter and of accounts), tells rows new since a baseline by the whole row (`id`, `accountId`, `direction`, `type`, `amount`, `createdAt`), and notes the second each first showed. */
class FeedWatcher {
  private readonly known = new Map<string, Set<string>>();
  private seen = new Map<string, RowView[]>();
  failures = 0;
  /** The last second at which `poll` read the feeds (0 before any read). */
  lastSecond = 0;
  private readonly client: CrowdedClient;
  private readonly feeds: Record<string, string>;
  private readonly sleep: Sleep;
  constructor(client: CrowdedClient, feeds: Record<string, string>, sleep: Sleep) {
    this.client = client;
    this.feeds = feeds;
    this.sleep = sleep;
    for (const f of Object.keys(feeds)) {
      this.known.set(f, new Set());
      this.seen.set(f, []);
    }
  }
  private async rows(feed: string): Promise<unknown[]> {
    const out: unknown[] = [];
    for await (const t of this.client.list(this.feeds[feed]!, { 'filter[createdAt][min]': new Date(Date.now() - 7 * 86_400_000).toISOString() })) out.push(t);
    return out;
  }
  /** Marks every row listed now as old. A feed that cannot be read is counted; its rows then count as new, which the output says through `failures`. */
  async baseline(): Promise<void> {
    for (const feed of Object.keys(this.feeds)) {
      try {
        for (const t of await this.rows(feed)) {
          const v = rowView(t, 0);
          if (v) this.known.get(feed)!.add(v.key);
        }
      } catch {
        this.failures++;
      }
    }
    this.seen = new Map(Object.keys(this.feeds).map((f) => [f, []]));
  }
  /** Reads each feed at the given seconds (waiting between), stops early when `done` says so, and returns the rows new since the baseline or the last call, per feed. */
  async poll(schedule: readonly number[], done: (seen: ReadonlyMap<string, RowView[]>) => boolean = () => false): Promise<ReadonlyMap<string, RowView[]>> {
    this.seen = new Map(Object.keys(this.feeds).map((f) => [f, []]));
    let at = 0;
    for (const second of schedule) {
      await this.sleep(Math.max(0, second - at) * 1000);
      at = second;
      this.lastSecond = second;
      for (const feed of Object.keys(this.feeds)) {
        try {
          for (const t of await this.rows(feed)) {
            const v = rowView(t, second);
            if (!v || this.known.get(feed)!.has(v.key)) continue;
            this.known.get(feed)!.add(v.key);
            this.seen.get(feed)!.push(v);
          }
        } catch {
          this.failures++;
        }
      }
      if (done(this.seen)) break;
    }
    return this.seen;
  }
}

/**
 * The first saved recipient of the chapter whose side-effect-free quote answers and does not say it resolves to an internal account (T-1651: an internal one
 * would show no fee row), out of the first five listed. A recipient whose quote errors is skipped. `listed` is how many it looked at.
 */
export async function pickAchCounterparty(client: CrowdedClient, chapterId: string): Promise<{ listed: number; counterpartyRef: string | undefined }> {
  const listed = await client.get(`/chapters/${chapterId}/counterparties`, { 'filter[type]': 'recipient', 'pagination[limit]': 5, 'pagination[offset]': 0 });
  const items: unknown[] = Array.isArray(listed.data) ? listed.data : isRecord(listed.data) && Array.isArray(listed.data['counterparties']) ? listed.data['counterparties'] : [];
  const candidates = items.filter(isRecord).map((x) => x['id']).filter((id): id is string | number => typeof id === 'string' || typeof id === 'number').map(String);
  for (const id of candidates) {
    try {
      const q = await client.post(`/chapters/${chapterId}/payments/quotes/ach`, { amount: toCents(money(100n, 'USD')), applyFee: true, sameDay: false, counterpartyId: id });
      if (isRecord(q.data) && q.data['convertsToInstantTransfer'] !== true) return { listed: candidates.length, counterpartyRef: id };
    } catch {
      // a recipient whose quote errors is skipped
    }
  }
  return { listed: candidates.length, counterpartyRef: undefined };
}

// ---- the probe ------------------------------------------------------------------------------------------------------------------------------------

/** One run per process: the owner's command runs the probe once, and a second call in the same process sends nothing. */
const processGuard = { ran: false };

export interface RowLinkProbeOptions {
  baseUrl: string;
  token: string;
  chapterId: string;
  fetch: Fetch;
  /** Injected so a test never waits; defaults to a real timer. */
  sleep?: Sleep;
  unique?: string;
  /** Tests pass their own; the default is the process-wide guard. */
  guard?: { ran: boolean };
  /** How long to watch both feeds for the originated-ACH fee row (default 90 seconds). */
  achWatchSeconds?: number;
}

export interface RowLinkProbeResult {
  lines: string[];
  /** The steps that could not be completed (names only). A refused cancel or simulate is a FACT, printed, and is not in this list. */
  failedSteps: string[];
  /** What was SENT and answered as done (a book move booked, an ACH originated). */
  sent: { bookMoves: number; achs: number };
  /** What was attempted: a send that was refused, or whose outcome is unknown, counts here and not in `sent`. */
  attempted: { bookMoves: number; achs: number };
}

export async function runRowLinkProbe(opts: RowLinkProbeOptions): Promise<RowLinkProbeResult> {
  const lines: string[] = ['crowded row link probe:'];
  const failedSteps: string[] = [];
  const budget = createBudget();
  const sent = { bookMoves: 0, achs: 0 };
  const done = (): RowLinkProbeResult => ({ lines, failedSteps, sent: { ...sent }, attempted: budget.used() });
  const guard = opts.guard ?? processGuard;
  if (guard.ran) {
    lines.push('refused: the probe already ran in this process; nothing was sent');
    failedSteps.push('second run');
    return done();
  }
  guard.ran = true;
  if (opts.baseUrl !== SANDBOX_BASE_URL) {
    lines.push('refused: the probe runs against the Crowded sandbox host only; nothing was sent');
    failedSteps.push('host');
    return done();
  }

  const { chapterId } = opts;
  const rec = recordingFetch(opts.fetch);
  const client = new CrowdedClient({ baseUrl: opts.baseUrl, token: opts.token, fetch: rec.fetch });
  const sleep: Sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const bank = new CrowdedInstitutionBankingAdapter({ client, sleep });
  const unique = opts.unique ?? `${Date.now()}${randomInt(1000, 9999)}`;
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (e) {
      failedSteps.push(name);
      lines.push(`step "${name}" failed: ${safeFailure(e)}`);
      return undefined;
    }
  };
  /** GET one payment: its key names, its status word and the object itself (kept to compare, never printed). */
  const readPayment = async (label: string, paymentId: string): Promise<{ payment: Record<string, unknown>; keys: string[]; status: string } | undefined> =>
    step(`read ${label}`, async () => {
      const r = await client.get(`/chapters/${chapterId}/payments/${paymentId}`);
      if (!isRecord(r.data)) throw new ProbeStop('the payment answer is not an object');
      return { payment: r.data, keys: keyNames(r.data), status: plainWord(r.data['status']) };
    });
  /** The names of the payment's fields that equal a row's `id`, and that equal one of its `id` and `accountId` pairs. */
  const compare = (label: string, payment: unknown, row: RowView | undefined): void => {
    if (row === undefined) {
      lines.push(`${label}: no row`);
      return;
    }
    lines.push(`${label}: rowIdEqualsPaymentField=${list(equalFieldNames(payment, row.id))} rowIdAccountPairEqualsPaymentField=${list(pairedFieldNames(payment, row))}`);
  };

  // ---- (a) one 1-cent book move between our own sandbox accounts ----------------------------------------------------------------------------------
  await step('book move', async () => {
    const accounts = new CrowdedMemberAccounts({ client, chapterId, hmacKey: randomBytes(32).toString('hex') });
    const member = await accounts.ensureAccount({ partyId: `row-link-${unique}`, firstName: 'Sandbox', lastName: 'RowLink', email: `row-link-${unique}@example.com`, mobile: `+1415555${String(randomInt(0, 10000)).padStart(4, '0')}` }, `row-link-ensure-${unique}`);
    if (!('accountRef' in member)) throw new ProbeStop('the throwaway wallet did not open; nothing was sent');
    const walletId = member.accountRef.replace(/^a:/, '');
    const checkingId = (await bank.account(chapterId)).accountRef.replace(/^a:/, '');
    const watcher = new FeedWatcher(client, { chapter: `/chapters/${chapterId}/transactions`, checking: `/chapters/${chapterId}/accounts/${checkingId}/transactions`, wallet: `/chapters/${chapterId}/accounts/${walletId}/transactions` }, sleep);
    await watcher.baseline();
    const reference = `ZUZ-sandbox-${unique}-rowlink`;
    budget.take('bookMoves');
    const unknownMove = 'book move: the outcome of the send is unknown and was not retried: one cent may have moved, look in the Crowded app';
    let booked: Awaited<ReturnType<CrowdedMirror['bookBatch']>>[number] | undefined;
    try {
      [booked] = await new CrowdedMirror({ client, chapterId }).bookBatch([{ direction: 'from_checking', accountRef: member.accountRef, amount: money(1n, 'USD'), memo: reference, idempotencyKey: `sandbox-row-link-book-${unique}` }], chapterId);
    } catch (e) {
      lines.push(unknownMove);
      throw e;
    }
    if (booked?.status === 'booked') sent.bookMoves++;
    else if (booked?.status !== 'refused') lines.push(unknownMove);
    lines.push(`book move: status=${plainWord(booked?.status)} paymentIdAnswered=${booked?.paymentRef !== undefined}`);
    const seen = await watcher.poll(pollSchedule(10), (s) => (s.get('chapter') ?? []).filter((r) => r.summary.includes(reference)).length >= 2 && (s.get('checking')?.length ?? 0) >= 1 && (s.get('wallet')?.length ?? 0) >= 1);
    const ours = (feed: string): RowView[] => {
      const rows = seen.get(feed) ?? [];
      const byRef = rows.filter((r) => r.summary.includes(reference));
      return byRef.length > 0 ? byRef : rows;
    };
    const chapterRows = ours('chapter');
    const shared = chapterRows.length === 2 && chapterRows[0]!.id !== undefined && chapterRows[0]!.id === chapterRows[1]!.id;
    lines.push(`book move rows: chapter feed rows=${chapterRows.length} sharedId=${shared} reference in summary=${chapterRows.length > 0 && chapterRows.every((r) => r.summary.includes(reference))} checking feed rows=${ours('checking').length} wallet feed rows=${ours('wallet').length} feed read failures=${watcher.failures}`);
    for (const r of chapterRows) lines.push(`book move chapter feed row: ${describeRow(r)}`);
    for (const feed of ['checking', 'wallet']) for (const r of ours(feed)) lines.push(`book move ${feed} feed row: ${describeRow(r)} idEqualsChapterRowId=${chapterRows.some((c) => c.id === r.id)}`);
    const paymentId = booked?.paymentRef;
    if (paymentId === undefined) {
      lines.push('book move payment: not read (the booking answered no payment id)');
      return;
    }
    const p = await readPayment('book move payment', paymentId);
    if (!p) return;
    lines.push(`book move payment: keys=${list(p.keys)} status=${p.status}`);
    chapterRows.forEach((r, i) => compare(`book move chapter feed row ${i + 1}`, p.payment, r));
    for (const feed of ['checking', 'wallet']) ours(feed).forEach((r, i) => compare(`book move ${feed} feed row ${i + 1}`, p.payment, r));
  });

  // ---- (b) one $1 ACH to the saved sandbox recipient, the fee row, the payment object ---------------------------------------------------------------
  let counterparty: string | undefined;
  const originate = async (n: number, addenda: string): Promise<{ paymentId: string } | undefined> => {
    let outstanding = false;
    const out = await step(`send ACH ${n}`, async () => {
      budget.take('achs');
      outstanding = true;
      try {
        const answer = await bank.sendAch({ entityRef: chapterId, counterpartyRef: counterparty!, amount: money(100n, 'USD'), addenda, idempotencyKey: `sandbox-row-link-ach${n}-${unique}` });
        outstanding = false;
        sent.achs++;
        lines.push(`ach ${n}: originated status=${answer.status}`);
        return { paymentId: answer.paymentRef.split(':')[1]! };
      } catch (e) {
        // A refusal sent nothing; any other answer (a 409, a timeout, an outage) leaves the outcome unknown, and the send is never retried.
        if (e instanceof InstitutionBankingError && (e.code === 'REJECTED' || e.code === 'VALIDATION_FAILED')) outstanding = false;
        throw e;
      }
    });
    if (out === undefined && outstanding) lines.push(`ach ${n}: the outcome of the send is unknown and was not retried: an ACH may be outstanding, look for it in the Crowded app`);
    else if (out === undefined) lines.push(`ach ${n}: nothing was sent`);
    return out;
  };

  await step('find a counterparty', async () => {
    const picked = await pickAchCounterparty(client, chapterId);
    counterparty = picked.counterpartyRef;
    lines.push(`counterparty: recipients listed=${picked.listed} usable (quote answered, not an internal account)=${counterparty === undefined ? 'none' : 'one'}`);
    if (counterparty === undefined) throw new ProbeStop('no listed recipient has a quote that answers and says it is not an internal account; nothing was sent');
  });

  if (counterparty === undefined) {
    lines.push('ach 1 and ach 2: skipped (no counterparty); nothing was sent');
  } else {
    const addenda1 = `ZUZ-sandbox-${unique}-ach1`;
    const checkingId = await step('find the checking account', async () => (await bank.account(chapterId)).accountRef.replace(/^a:/, ''));
    const watcher = new FeedWatcher(client, { chapter: `/chapters/${chapterId}/transactions`, ...(checkingId !== undefined ? { checking: `/chapters/${chapterId}/accounts/${checkingId}/transactions` } : {}) }, sleep);
    await watcher.baseline();
    const ach1 = await originate(1, addenda1);
    if (ach1 !== undefined) {
      const first = await readPayment('ACH 1 payment', ach1.paymentId);
      if (first) lines.push(`ach 1 payment: keys=${list(first.keys)} status=${first.status}`);
      const feeSeen = (s: ReadonlyMap<string, RowView[]>): boolean => [...s.values()].every((rows) => classifyAchRows(rows).fee !== undefined);
      const seen = await watcher.poll(pollSchedule(opts.achWatchSeconds ?? 90), feeSeen);
      const second = await readPayment('ACH 1 payment after the feeds', ach1.paymentId);
      if (second) lines.push(`ach 1 payment after the feeds: status=${second.status} keysChanged=${first !== undefined && list(first.keys) !== list(second.keys)}`);
      const payment = second?.payment ?? first?.payment;
      const needles = { addenda: typeof payment?.['addenda'] === 'string' && payment['addenda'] !== '' ? payment['addenda'] : addenda1, description: typeof payment?.['description'] === 'string' ? payment['description'] : '' };
      lines.push(`ach 1: feeds read until second ${watcher.lastSecond}; feed read failures=${watcher.failures}`);
      for (const [feed, rows] of seen) {
        const { debit, fee } = classifyAchRows(rows);
        lines.push(`ach 1 ${feed} feed: new rows=${rows.length} feeRowAppearedAfterSeconds=${fee === undefined ? 'never' : fee.second}`);
        if (debit) {
          lines.push(`ach 1 ${feed} feed debit row: ${describeRow(debit)} titleHasAddenda=${has(debit.title, needles.addenda)} summaryHasAddenda=${has(debit.summary, needles.addenda)} titleHasDescription=${has(debit.title, needles.description)} summaryHasDescription=${has(debit.summary, needles.description)}`);
          compare(`ach 1 ${feed} feed debit row`, payment, debit);
        } else lines.push(`ach 1 ${feed} feed debit row: none seen`);
        if (fee) {
          lines.push(`ach 1 ${feed} feed fee row: ${describeRow(fee)}`);
          compare(`ach 1 ${feed} feed fee row`, payment, fee);
        }
      }

      // ---- (c) the sandbox simulate on ACH 1 only: sent, then returned --------------------------------------------------------------------------------
      const debitRow = classifyAchRows(seen.get('chapter') ?? []).debit;
      let before = (second ?? first)?.keys ?? [];
      const simulate = async (label: string, body: Record<string, unknown>): Promise<boolean> => {
        rec.clear();
        try {
          const r = await client.post(`/sandbox/payments/${ach1.paymentId}/simulate`, body);
          lines.push(`simulate ${label}: HTTP ${r.status} keys=${list(keyNames(r.data))} status=${isRecord(r.data) ? plainWord(r.data['status']) : 'other'}`);
        } catch (e) {
          const f = rec.last();
          lines.push(`simulate ${label}: refused ${safeFailure(e)} errorKeys=${list(f?.keys ?? [])}`);
          return false;
        }
        const rows = await watcher.poll([2, 5, 10, 15]);
        const p = await readPayment(`ACH 1 payment after ${label}`, ach1.paymentId);
        if (p) {
          lines.push(`ach 1 payment after ${label}: status=${p.status} keysAdded=${list(p.keys.filter((k) => !before.includes(k)))}`);
          before = [...new Set([...before, ...p.keys])];
        }
        for (const [feed, fresh] of rows) {
          lines.push(`ach 1 after ${label} ${feed} feed: new rows=${fresh.length}`);
          for (const r of fresh) {
            lines.push(`ach 1 after ${label} ${feed} feed row: ${describeRow(r)} summaryMentionsReturn=${/return|\bR\d\d\b/i.test(r.summary)} idEqualsDebitRowId=${debitRow?.id !== undefined && r.id === debitRow.id}`);
            compare(`ach 1 after ${label} ${feed} feed row`, p?.payment ?? payment, r);
          }
        }
        return true;
      };
      if (await simulate('sent', { status: 'sent' })) {
        const returned = await simulate('returned', { status: 'returned', returnCode: 'R01' });
        // The docs name the field `returnReason`; the 2026-12-07 probe sent `returnCode`. A 400 on the first is tried once more with the other (the return code defaults to R01 either way).
        if (!returned && rec.last()?.status === 400) {
          if (!(await simulate('returned (returnReason)', { status: 'returned', returnReason: 'R01' }))) lines.push('simulate returned: refused with both field names');
        }
      }

      // ---- (d) the cancel: a SECOND fresh $1 ACH, cancelled at once -------------------------------------------------------------------------------------
      const ach2 = await originate(2, `ZUZ-sandbox-${unique}-ach2`);
      if (ach2 !== undefined) {
        rec.clear();
        try {
          const r = await client.post(`/chapters/${chapterId}/payments/${ach2.paymentId}/cancel`);
          lines.push(`ach 2 cancel: HTTP ${r.status} status=${isRecord(r.data) ? plainWord(r.data['status']) : 'other'} keys=${list(keyNames(r.data))}`);
        } catch (e) {
          const f = rec.last();
          lines.push(`ach 2 cancel: refused ${safeFailure(e)} errorKeys=${list(f?.keys ?? [])} message="${safeMessage(f?.message)}"`);
        }
        const p2 = await readPayment('ACH 2 payment', ach2.paymentId);
        if (p2) lines.push(`ach 2 payment after the cancel: status=${p2.status} keys=${list(p2.keys)}`);
        const rows = await watcher.poll([5, 10]);
        for (const [feed, fresh] of rows) {
          lines.push(`ach 2 ${feed} feed: new rows=${fresh.length}`);
          for (const r of fresh) lines.push(`ach 2 ${feed} feed row: ${describeRow(r)}`);
        }
      }
    }
  }

  const tried = budget.used();
  lines.push(`sent: bookMoves sent=${sent.bookMoves} attempted=${tried.bookMoves} (1 cent each) achs sent=${sent.achs} attempted=${tried.achs} ($1 each)${failedSteps.length > 0 ? `; steps not completed: ${list(failedSteps)}` : ''}`);
  return done();
}
