// PerDiemReportService (T-1226, REQ-WAL-008, REQ-WAL-009, REQ-CRD-005, ADR-019 decision 2, O3 option (ii)): one UTC month of a per-diem
// account as the BANK reports it, for the enrolment's member and for its funder, behind `wallet.perDiem`. Service only (the route is
// T-1227). Reads the bank and writes nothing: the balance shown is the vendor's, never a figure of ours.
//
// `monthly(partyId, enrolmentId, month)`, in this order, each step before any later one and the vendor call last:
//   1. the flag `wallet.perDiem` and a binding that passes `isMemberAccountPort`: else FEATURE_OFF, no vendor call;
//   2. `month` is `YYYY-MM`, not after the current UTC month: else 422 VALIDATION_FAILED, no vendor call;
//   3. who: the enrolment's member (`verified` or `active`) sees everything; its funder sees the same WITHOUT `memo` (REQ-WAL-009: a funder
//      never sees P2P notes or counterparties). Anyone else, an unknown enrolment and an enrolment with no per-diem account answer the same
//      NOT_FOUND, so existence is never leaked. A funder is held to the same enrolment status as the member (fail closed);
//   4. `port.account` and `port.transactions` over `[first instant of the month, first instant of the next)`.
// The memo is the vendor's untrusted text: passed through as data, never interpreted. EXCEPT for a row that is one of OUR OWN legs (T-1686): the
// bank's text of such a row is the leg's workflow key (it can end in a party id), so it is never returned; the member gets `leg`, what our booking says
// (per-diem-row-legs.ts), and the bank text is used only to find that booking. The funder gets neither. A leg of the member's own SEND (T-1737) also
// carries `counterparty` (the other person's display name, when set and their account is not closed), `untrusted.note` and, for the sender only, `sendId`: the member's branch only,
// so none of them can reach a funder (REQ-WAL-009). The recipient has a row only for money the bank lists in their account. No transaction, payment or
// account ref, workflow or party id, phone or email is ever returned. Errors: UNKNOWN_ACCOUNT is NOT_FOUND, PROVIDER_UNAVAILABLE is 503; no new code. Nothing here logs.
import { DomainError, money, type Money } from '@zuz/domain';
import { isMemberAccountPort, MemberAccountError, type MemberAccountPort, type MemberAccountStatus } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import type { DisplayNameService } from '../me/display-name.ts';
import { PERDIEM_ACCOUNT_REF, PER_DIEM_FLAG, perDiemAccountOf } from './member-accounts.ts';
import { legOf, ownMemos, ownSends, type OwnMemo, type RowLeg } from './per-diem-row-legs.ts';

/** At most this many rows are answered; a longer month sets `truncated` and the totals still cover every row read. */
export const REPORT_ROW_LIMIT = 500;

export interface PerDiemReportDeps {
  db: Database;
  flags: FeatureFlags;
  /** The funding binding, checked with `isMemberAccountPort`. */
  port: unknown;
  /** The ops.external_ref provider name of the per-diem binding. */
  provider: string;
  /** The current instant; a test passes a fixed one. */
  now?: () => Date;
  /** T-1359, T-1737: the names `funded` and the member's own sends show; without it neither gives a name. */
  displayNames?: Pick<DisplayNameService, 'getMany'>;
}

/** T-1359: enrolments per page of `funded`. */
export const FUNDED_PAGE_SIZE = 50;

export interface FundedPerDiem {
  enrolmentId: string;
  institutionName: string;
  memberName?: string;
}

/**
 * T-1359: the ONE funder rule, as a SQL fragment over `org.member` aliased `m` and its parameters (`$first` the caller, `$first + 1` the
 * provider). The enrolment's recorded funder is the caller, the caller is not the member, the enrolment is `verified` or `active`, and a
 * per-diem account ref is stored for the bound provider. `monthly`'s funder branch and `funded` both run it, so the listing can never be wider than
 * what the report allows.
 */
export function fundedEnrolmentWhere(partyId: string, provider: string, first = 1): { sql: string; params: [string, string] } {
  const p = `$${first}`;
  const v = `$${first + 1}`;
  return {
    sql: `(m.funder_party_id = ${p} and m.member_party_id is distinct from ${p} and m.status in ('verified', 'active')
      and exists (select 1 from ops.external_ref r where r.entity_type = '${PERDIEM_ACCOUNT_REF}' and r.entity_id = m.id and r.provider = ${v}))`,
    params: [partyId, provider],
  };
}

export interface PerDiemReportRow {
  kind: 'credit' | 'debit';
  amount: Money;
  /** ISO 8601 UTC. */
  postedAt: string;
  /** The vendor's untrusted text. Absent for a funder, and for a row that is one of our own legs (see `leg`). */
  memo?: string;
  /** T-1686: what our own booking says a leg of ours is (the member only); the bank's text of such a row is never returned. */
  leg?: RowLeg;
  /** T-1737, on a leg of the member's own send: the other person's display name, when they set one. */
  counterparty?: string;
  /** T-1737: the send's note as written; member text, data only. */
  untrusted?: { note: string };
  /** T-1737: the send's public id, on the sender's rows only. */
  sendId?: string;
}

export interface PerDiemReport {
  month: string;
  account: { status: MemberAccountStatus; balance: Money; available: Money };
  totals: { in: Money; out: Money; count: number };
  rows: PerDiemReportRow[];
  truncated?: true;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

export class PerDiemReportService {
  private readonly d: PerDiemReportDeps;
  constructor(deps: PerDiemReportDeps) {
    this.d = deps;
  }

  async monthly(partyId: string, enrolmentId: string, month: string): Promise<PerDiemReport> {
    const { db, provider } = this.d;
    const port = this.d.port;
    if (!(await this.d.flags.isOn(PER_DIEM_FLAG)) || !isMemberAccountPort(port)) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not enabled');

    const m = typeof month === 'string' ? MONTH.exec(month) : null;
    if (!m) throw new DomainError('VALIDATION_FAILED', 'month must be YYYY-MM');
    const year = Number(m[1]);
    const index = Number(m[2]) - 1;
    const now = (this.d.now ?? (() => new Date()))();
    if (year * 12 + index > now.getUTCFullYear() * 12 + now.getUTCMonth()) throw new DomainError('VALIDATION_FAILED', 'month is in the future');
    const from = new Date(Date.UTC(year, index, 1));
    const to = new Date(Date.UTC(year, index + 1, 1));

    if (typeof enrolmentId !== 'string' || !UUID.test(enrolmentId)) throw notFound();
    const e = (await db.query<{ member_party_id: string | null; status: string }>('select member_party_id, status from org.member where id = $1', [enrolmentId])).rows[0];
    const isMember = !!e && e.member_party_id === partyId;
    if (isMember) {
      if (e.status !== 'verified' && e.status !== 'active') throw notFound();
    } else {
      // The funder branch: the same predicate `funded` lists by (fail closed: it holds the funder to the member's enrolment status).
      const f = fundedEnrolmentWhere(partyId, provider, 2);
      if (!e || (await db.query(`select 1 from org.member m where m.id = $1 and ${f.sql}`, [enrolmentId, ...f.params])).rows.length === 0) throw notFound();
    }
    const accountRef = await perDiemAccountOf(db, enrolmentId, provider);
    if (!accountRef) throw notFound();

    try {
      return await this.read(port, accountRef, month, from, to, isMember, partyId);
    } catch (err) {
      throw err instanceof DomainError ? err : mapPortError(err);
    }
  }

  /** T-1359: the per-diem accounts of the enrolments `partyId` is the recorded funder of, by enrolment id, one page. Reads Zuz's records only. */
  async funded(partyId: string, cursor: string | undefined): Promise<{ items: FundedPerDiem[]; nextCursor?: string }> {
    const { db, provider } = this.d;
    if (!(await this.d.flags.isOn(PER_DIEM_FLAG)) || !isMemberAccountPort(this.d.port)) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not enabled');
    if (cursor !== undefined && !UUID.test(cursor)) throw new DomainError('VALIDATION_FAILED', 'cursor is not valid');
    const f = fundedEnrolmentWhere(partyId, provider, 1);
    const rows = (
      await db.query<{ id: string; member_party_id: string | null; name: string }>(
        `select m.id, m.member_party_id, i.name from org.member m join org.institution i on i.id = m.institution_id
          where ${f.sql}${cursor !== undefined ? ' and m.id > $3' : ''} order by m.id limit ${FUNDED_PAGE_SIZE + 1}`,
        cursor !== undefined ? [...f.params, cursor] : f.params,
      )
    ).rows;
    const page = rows.slice(0, FUNDED_PAGE_SIZE);
    const names = this.d.displayNames ? await this.d.displayNames.getMany(page.flatMap((r) => (r.member_party_id ? [r.member_party_id] : []))) : new Map<string, { displayName?: string }>();
    const items = page.map((r): FundedPerDiem => {
      const memberName = r.member_party_id ? names.get(r.member_party_id)?.displayName : undefined;
      return { enrolmentId: r.id, institutionName: r.name, ...(memberName ? { memberName } : {}) };
    });
    return { items, ...(rows.length > FUNDED_PAGE_SIZE ? { nextCursor: page[page.length - 1]!.id } : {}) };
  }

  private async read(port: MemberAccountPort, accountRef: string, month: string, from: Date, to: Date, withMemo: boolean, partyId: string): Promise<PerDiemReport> {
    const view = await port.account(accountRef);
    if (!isUsd(view.balance) || !isUsd(view.available)) throw unusable();
    const lo = from.getTime();
    const hi = to.getTime();
    let inMinor = 0n;
    let outMinor = 0n;
    let count = 0;
    const read: { kind: 'credit' | 'debit'; amount: Money; postedAt: string; memo: string; t: number }[] = [];
    for await (const t of port.transactions({ accountRef, from: from.toISOString(), to: to.toISOString() })) {
      const at = Date.parse(t.postedAt);
      if (Number.isNaN(at) || at < lo || at >= hi) continue; // never trust the vendor with the month's edges
      if (!isUsd(t.amount)) throw unusable(); // totals are USD: a row of any other currency is never summed into them
      if (t.kind === 'credit') inMinor += t.amount.minor;
      else outMinor += t.amount.minor;
      count += 1;
      read.push({ kind: t.kind, amount: t.amount, postedAt: new Date(at).toISOString(), memo: t.memo, t: at });
    }
    // The port lists newest last; newest first here, and rows posted in the same instant keep the reverse of the vendor's order.
    const newest = read.reverse().sort((a, b) => b.t - a.t);
    const page = newest.slice(0, REPORT_ROW_LIMIT);
    // T-1686: our own legs (found by the bank's text, which is never returned for them). Only the member asks: the funder's rows carry no text at all.
    const own = withMemo ? await ownMemos(this.d.db, partyId, page.map((r) => r.memo)) : new Map<string, OwnMemo>();
    // T-1737: a row is looked up as a send only when it is a leg of the member's own.
    const legKeys = page.flatMap((r) => {
      const mine = own.get(r.memo);
      return mine?.key !== undefined && legOf(mine, r.kind) ? [mine.key] : [];
    });
    const sends = await ownSends(this.d.db, partyId, legKeys);
    const names = await this.namesOf([...new Set([...sends.values()].map((s) => s.otherPartyId))]);
    const rows = page.map((r): PerDiemReportRow => {
      const base = { kind: r.kind, amount: r.amount, postedAt: r.postedAt };
      if (!withMemo) return base;
      const mine = own.get(r.memo);
      if (!mine) return { ...base, memo: r.memo };
      const leg = legOf(mine, r.kind);
      if (!leg) return base;
      const send = mine.key === undefined ? undefined : sends.get(mine.key);
      const counterparty = send && names.get(send.otherPartyId)?.displayName;
      return {
        ...base,
        leg,
        ...(counterparty ? { counterparty } : {}),
        ...(send?.note ? { untrusted: { note: send.note } } : {}),
        ...(send?.sendId ? { sendId: send.sendId } : {}),
      };
    });
    return {
      month,
      account: { status: view.status, balance: view.balance, available: view.available },
      totals: { in: money(inMinor, 'USD'), out: money(outMinor, 'USD'), count },
      rows,
      ...(newest.length > REPORT_ROW_LIMIT ? { truncated: true as const } : {}),
    };
  }

  /**
   * T-1737: the set names of these counterparties: one read of the account statuses, then one of the names. A closed account is not named, as on a
   * purse; a party with no user row is not closed. If either read fails the page is answered whole, without names.
   */
  private async namesOf(partyIds: readonly string[]): Promise<Map<string, { displayName?: string }>> {
    const none = new Map<string, { displayName?: string }>();
    if (!this.d.displayNames || partyIds.length === 0) return none;
    try {
      const r = await this.d.db.query<{ party_id: string }>(`select party_id::text as party_id from identity.user_account where party_id = any($1::uuid[]) and status::text = 'closed'`, [partyIds]);
      const closed = new Set(r.rows.map((x) => x.party_id));
      return await this.d.displayNames.getMany(partyIds.filter((id) => !closed.has(id)));
    } catch {
      return none;
    }
  }
}

const isUsd = (m: Money | undefined): boolean => !!m && (m.currency as string) === 'USD' && typeof m.minor === 'bigint';
const unusable = (): DomainError => new DomainError('PROVIDER_UNAVAILABLE', 'Per-diem accounts are unavailable right now. Please try again later.');
const notFound = (): DomainError => new DomainError('NOT_FOUND', 'Per-diem account not found');

/** The mapping recorded in `member-account.ts` (T-1159); fixed text, never the vendor's words. */
function mapPortError(e: unknown): unknown {
  if (!(e instanceof MemberAccountError)) return e;
  if (e.code === 'UNKNOWN_ACCOUNT') return notFound();
  return unusable();
}
