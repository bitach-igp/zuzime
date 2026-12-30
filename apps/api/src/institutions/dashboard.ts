// The institution dashboard (T-0634, REQ-INS-017): what I02 shows any active staff member of an institution:
// - the roster by status (invited, verified, active);
// - the master account's balances, from the ledger;
// - the next three allowance runs;
// - fees still due.
// Counts and sums only: no member names, member balances or spend. Another institution's staff get 404, so an
// institution's existence is not confirmed to strangers; a token with no institution role gets 403.
import { DomainError, money, toWire, type Currency } from '@zuz/domain';
import type { Database } from '../db.ts';
import { ok, route, type Handler, type HttpRequest } from '../http.ts';
import { institutionStaff, type StaffOf } from './staff-role.ts';
import type { AccountService } from '../ledger/accounts.ts';
import type { AllowanceRail, PostgresAllowanceActivities } from './allowance/activities.ts';
import { nextRunDate } from './allowance-runs.ts';

const CURRENCIES: readonly Currency[] = ['ILS', 'USD'];
const UPCOMING = 3;

export interface Dashboard {
  roster: { invited: number; verified: number; active: number };
  /** What the institution owns per currency: the master account plus its payout reserve (T-0555). */
  balances: ReturnType<typeof toWire>[];
  /** The master account per currency: what payouts, allowances and credit headroom can use. */
  available: ReturnType<typeof toWire>[];
  /** The payout reserve per currency, set aside for payouts waiting on their approver. */
  reserved: ReturnType<typeof toWire>[];
  upcomingRuns: { scheduleId: string; name: string; date: string; amount: ReturnType<typeof toWire>; memberCount: number; rail: AllowanceRail }[];
  feesDue: ReturnType<typeof toWire>[];
}

export interface DashboardDeps {
  db: Database;
  accounts: Pick<AccountService, 'institutionBalance' | 'institutionReserved'>;
  staffOf: StaffOf;
  /** Who a schedule pays (T-2304): the count a run would have, from the run's own query. */
  payable: Pick<PostgresAllowanceActivities, 'payableCounts'>;
}

const isoDate = (d: Date): string => d.toISOString().slice(0, 10);

export class InstitutionDashboard {
  private readonly d: DashboardDeps;
  constructor(deps: DashboardDeps) {
    this.d = deps;
  }

  async read(institutionId: string, now: Date): Promise<Dashboard> {
    const { db } = this.d;
    const [statuses, schedules, fees, available, reserved] = await Promise.all([
      db.query<{ status: string; n: number }>(`select status, count(*)::int as n from org.member where institution_id = $1 and status in ('invited', 'verified', 'active') group by status`, [institutionId]),
      db.query<{ id: string; name: string; amount_minor: string; currency: Currency; cadence: 'weekly' | 'monthly' | 'once'; member_filter: string[]; last_run: string | Date | null }>(
        `select s.id, s.name, s.amount_minor::text, s.currency, s.cadence, s.member_filter,
                (select max(run_date) from org.allowance_run r where r.schedule_id = s.id and r.status <> 'preview') as last_run
           from org.allowance_schedule s where s.institution_id = $1 and s.active`,
        [institutionId],
      ),
      db.query<{ currency: Currency; total: string }>(`select currency, sum(amount_minor)::text as total from org.fee_item where institution_id = $1 and status = 'due' group by currency order by currency`, [institutionId]),
      Promise.all(CURRENCIES.map((c) => this.d.accounts.institutionBalance(institutionId, c))),
      Promise.all(CURRENCIES.map((c) => this.d.accounts.institutionReserved(institutionId, c))),
    ]);
    const { rail, counts } = await this.d.payable.payableCounts(institutionId, schedules.rows.map((s) => s.member_filter));
    const count = (s: string) => statuses.rows.find((r) => r.status === s)?.n ?? 0;
    const today = isoDate(now);
    const upcomingRuns = schedules.rows
      .flatMap((s, i) => {
        const date = nextRunDate(s.cadence, s.last_run ? isoDate(new Date(s.last_run)) : undefined, today);
        return date ? [{ scheduleId: s.id, name: s.name, date, amount: toWire(money(BigInt(s.amount_minor), s.currency)), memberCount: counts[i]!, rail }] : [];
      })
      .sort((a, b) => a.date.localeCompare(b.date) || a.scheduleId.localeCompare(b.scheduleId))
      .slice(0, UPCOMING);
    return {
      roster: { invited: count('invited'), verified: count('verified'), active: count('active') },
      balances: available.map((a, i) => toWire(money(a.minor + reserved[i]!.minor, a.currency))),
      available: available.map(toWire),
      reserved: reserved.map(toWire),
      upcomingRuns,
      feesDue: fees.rows.map((f) => toWire(money(BigInt(f.total), f.currency))),
    };
  }

  /** Any active staff role of this institution; another institution's staff read 404. */
  async forStaff(req: HttpRequest): Promise<Dashboard> {
    const { staff } = await institutionStaff(req, this.d.staffOf);
    const institutionId = req.params['id'] ?? '';
    if (!staff || staff.institutionId !== institutionId) throw new DomainError('NOT_FOUND', 'Institution not found');
    return this.read(institutionId, req.now);
  }
}

export function dashboardHandlers(dashboard: InstitutionDashboard): Record<string, Handler> {
  return {
    getInstitutionDashboard: route(async (req) => {
      return ok(await dashboard.forStaff(req));
    }),
  };
}
