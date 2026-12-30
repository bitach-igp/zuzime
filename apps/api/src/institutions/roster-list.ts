// The roster for staff (T-0638, REQ-INS-019): an institution's members, filtered by status and cohort, 50 a page by
// name then id. Each row has the member's name (as the roster has it), status, cohort, card state, balances per
// currency and plan. A row type with no spend field at all: merchant-level spend reaches staff only through the
// student's live consent (REQ-INS-005, T-0641), never here. Balances are read from the ledger's postings and never
// create accounts, so a GET writes nothing.
// `perDiem` (T-2306, REQ-WAL-002) says whether the per-diem account and its card are open, from Zuz's own rows with no call to the bank: absent
// while `wallet.perDiem` is off or no per-diem bank is bound, and for the role `staff`. It never holds a reference, a balance or a card number.
import { DomainError, isUuidShape, money, toWire, type Currency } from '@zuz/domain';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { ok, route, type Handler } from '../http.ts';
import { PER_DIEM_FLAG, PERDIEM_ACCOUNT_REF, PERDIEM_CARD_REF, PERDIEM_OPEN_ATTEMPT, PERDIEM_OPEN_OUTCOME, PERDIEM_OWNER_REF } from '../wallet/member-accounts.ts';
import { institutionStaff, type StaffOf } from './staff-role.ts';

export const PAGE = 50;
const STATUSES = ['invited', 'verified', 'active', 'declined', 'removed'] as const;
type Status = (typeof STATUSES)[number];
const CURRENCIES: readonly Currency[] = ['ILS', 'USD'];

export type CardState = 'none' | 'inactive' | 'active' | 'frozen';

/**
 * `opening`: an attempt has no outcome, so the bank may have opened it. `refused`: the bank refused the owner, and operations have the case.
 * An attempt that ended with no account (details not accepted, or nothing found) reads as `none`, because it can be asked for again.
 */
export interface PerDiemState {
  account: 'none' | 'opening' | 'open' | 'refused';
  card: 'none' | 'issued';
}

/** Where the per-diem rows are read: the flag, and the ops.external_ref provider name of the per-diem binding (none bound: no field). */
export interface PerDiemRows {
  flags: FeatureFlags;
  provider: string | undefined;
}

/** One roster row. Its keys are pinned by the test: nothing about where or on what a member spends. */
export interface RosterRow {
  id: string;
  name: string;
  status: Status;
  cohort?: { id: string; name: string };
  card: CardState;
  balances: ReturnType<typeof toWire>[];
  planCode?: string;
  perDiem?: PerDiemState;
}

interface Row {
  id: string;
  member_name: string;
  status: Status;
  member_party_id: string | null;
  cohort_id: string | null;
  cohort_name: string | null;
}

const encodeCursor = (name: string, id: string): string => Buffer.from(JSON.stringify([name, id])).toString('base64url');
function decodeCursor(cursor: string | undefined): [string, string] | undefined {
  if (!cursor) return undefined;
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'string' && isUuidShape(v[1])) return [v[0], v[1]];
  } catch {
    // fall through
  }
  throw new DomainError('VALIDATION_FAILED', 'cursor is not one this API gave');
}

/** The live card a staff member would care about: active, then frozen, then on its way; closed cards are not shown. */
const CARD_RANK: Record<string, number> = { active: 0, frozen: 1, inactive: 2 };

export class RosterList {
  private readonly db: Database;
  private readonly perDiemRows: PerDiemRows | undefined;
  constructor(db: Database, perDiemRows?: PerDiemRows) {
    this.db = db;
    this.perDiemRows = perDiemRows;
  }

  /** `seesPerDiem`: the caller's role may see the per-diem of a row; the default is no. */
  async page(institutionId: string, filter: { status?: string | undefined; cohort?: string | undefined; cursor?: string | undefined; memberId?: string | undefined }, seesPerDiem = false): Promise<{ items: RosterRow[]; nextCursor?: string }> {
    if (filter.status !== undefined && !(STATUSES as readonly string[]).includes(filter.status)) throw new DomainError('VALIDATION_FAILED', `status must be one of ${STATUSES.join(', ')}`);
    if (filter.cohort !== undefined && !isUuidShape(filter.cohort)) throw new DomainError('VALIDATION_FAILED', 'cohort must be a cohort id');
    const after = decodeCursor(filter.cursor);
    const r = await this.db.query<Row>(
      `with cur as (select distinct on (cm.member_id) cm.member_id, cm.cohort_id from org.cohort_member cm order by cm.member_id, cm.seq desc)
       select m.id, m.member_name, m.status, m.member_party_id, c.id as cohort_id, c.name as cohort_name
         from org.member m left join cur on cur.member_id = m.id left join org.cohort c on c.id = cur.cohort_id
        where m.institution_id = $1 and ($2::text is null or m.status = $2) and ($3::uuid is null or c.id = $3)
          and ($4::text is null or (m.member_name, m.id) > ($4::text, $5::uuid))
          and ($7::uuid is null or m.id = $7)
        order by m.member_name, m.id
        limit $6`,
      [institutionId, filter.status ?? null, filter.cohort ?? null, after?.[0] ?? null, after?.[1] ?? null, PAGE + 1, filter.memberId ?? null],
    );
    const rows = r.rows.slice(0, PAGE);
    const parties = rows.map((x) => x.member_party_id).filter((x): x is string => !!x);
    const [cards, balances, plans] = parties.length ? await Promise.all([this.cards(parties), this.balances(parties), this.plans(parties)]) : [new Map(), new Map(), new Map()];
    const perDiems = seesPerDiem ? await this.perDiems(rows.map((x) => x.id)) : undefined;
    const items = rows.map((x): RosterRow => {
      const party = x.member_party_id;
      const perDiem = perDiems?.get(x.id);
      const held = party ? (balances.get(party) ?? new Map<Currency, bigint>()) : undefined;
      return {
        id: x.id,
        name: x.member_name,
        status: x.status,
        ...(x.cohort_id && x.cohort_name ? { cohort: { id: x.cohort_id, name: x.cohort_name } } : {}),
        card: (party && cards.get(party)) || 'none',
        balances: held ? CURRENCIES.map((c) => toWire(money(held.get(c) ?? 0n, c))) : [],
        ...(party && plans.get(party) ? { planCode: plans.get(party) } : {}),
        ...(perDiem ? { perDiem } : {}),
      };
    });
    const last = rows.at(-1);
    return { items, ...(r.rows.length > PAGE && last ? { nextCursor: encodeCursor(last.member_name, last.id) } : {}) };
  }

  /** One member's roster row, for the student page (T-0641); another institution's member reads as none. */
  async one(institutionId: string, memberId: string, seesPerDiem = false): Promise<RosterRow | undefined> {
    if (!isUuidShape(memberId)) return undefined;
    return (await this.page(institutionId, { memberId }, seesPerDiem)).items[0];
  }

  /**
   * Each enrolment's per-diem in one query; `undefined` while the rail is off. The rows are read as `MemberAccountService` reads them: a stored
   * account is `open`, an owner with no account is `refused`, and any attempt with no outcome counts, not only the newest, until an answer is stored.
   */
  private async perDiems(enrolmentIds: string[]): Promise<Map<string, PerDiemState> | undefined> {
    const at = this.perDiemRows;
    if (!at?.provider || !(await at.flags.isOn(PER_DIEM_FLAG))) return undefined;
    const r = await this.db.query<{ id: string; account: PerDiemState['account']; card: PerDiemState['card'] }>(
      `select m.id,
              case when exists (select 1 from ops.external_ref r where r.entity_type = $3 and r.entity_id = m.id and r.provider = $2) then 'open'
                   when exists (select 1 from ops.external_ref r where r.entity_type = $4 and r.entity_id = m.id and r.provider = $2) then 'refused'
                   when exists (select 1 from ops.external_ref r where r.entity_type in ($3, $4) and r.entity_id = m.id) then 'none'
                   when exists (select 1 from ops.workflow_marker a where a.kind = $6 and a.subject_id = m.id
                                  and not exists (select 1 from ops.workflow_marker o where o.kind = $7 and o.subject_id = a.subject_id and o.seq = a.seq)) then 'opening'
                   else 'none' end as account,
              case when exists (select 1 from ops.external_ref r where r.entity_type = $5 and r.entity_id = m.id and r.provider = $2) then 'issued' else 'none' end as card
         from unnest($1::uuid[]) as m(id)`,
      [enrolmentIds, at.provider, PERDIEM_ACCOUNT_REF, PERDIEM_OWNER_REF, PERDIEM_CARD_REF, PERDIEM_OPEN_ATTEMPT, PERDIEM_OPEN_OUTCOME],
    );
    return new Map(r.rows.map((x) => [x.id, { account: x.account, card: x.card }]));
  }

  private async cards(parties: string[]): Promise<Map<string, CardState>> {
    const r = await this.db.query<{ party_id: string; status: string }>(`select party_id, status from cards.card where party_id = any($1::uuid[]) and status <> 'closed'`, [parties]);
    const best = new Map<string, CardState>();
    for (const c of r.rows) {
      const now = best.get(c.party_id);
      if (!now || (CARD_RANK[c.status] ?? 9) < (CARD_RANK[now] ?? 9)) best.set(c.party_id, c.status as CardState);
    }
    return best;
  }

  /** Each member's wallet balance per currency, from the postings: credit-normal, so negated. */
  private async balances(parties: string[]): Promise<Map<string, Map<Currency, bigint>>> {
    const r = await this.db.query<{ owner_party_id: string; currency: Currency; total: string }>(
      `select a.owner_party_id, p.currency, coalesce(-sum(p.amount_minor), 0)::text as total
         from ledger.account a join ledger.posting p on p.account_id = a.id
        where a.owner_party_id = any($1::uuid[]) and a.type = 'wallet'
        group by a.owner_party_id, p.currency`,
      [parties],
    );
    const out = new Map<string, Map<Currency, bigint>>();
    for (const b of r.rows) {
      const m = out.get(b.owner_party_id) ?? new Map<Currency, bigint>();
      m.set(b.currency, BigInt(b.total));
      out.set(b.owner_party_id, m);
    }
    return out;
  }

  /** The plan of each member's current membership, the latest one still running. */
  private async plans(parties: string[]): Promise<Map<string, string>> {
    const r = await this.db.query<{ member_party_id: string; plan_code: string }>(
      `select distinct on (member_party_id) member_party_id, plan_code from billing.membership
        where member_party_id = any($1::uuid[]) and status in ('active', 'past_due', 'paused') order by member_party_id, created_at desc`,
      [parties],
    );
    return new Map(r.rows.map((x) => [x.member_party_id, x.plan_code]));
  }
}

export function rosterListHandlers(roster: RosterList, staffOf: StaffOf): Record<string, Handler> {
  return {
    listInstitutionMembers: route(async (req) => {
      const { staff } = await institutionStaff(req, staffOf);
      const institutionId = req.params['id'] ?? '';
      if (!staff || staff.institutionId !== institutionId) throw new DomainError('NOT_FOUND', 'Institution not found');
      return ok(await roster.page(institutionId, { status: req.query['status'], cohort: req.query['cohort'], cursor: req.query['cursor'] }, staff.role !== 'staff'));
    }),
  };
}
