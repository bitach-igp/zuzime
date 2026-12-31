// POST /institutions/{id}/allowance-runs (T-0607, REQ-INS-003/004, SEQ-07): an institution's finance staff
// preview a schedule's run for a date, or run it. A run names the count and total its preview showed (`expected`, T-2332) and pays that list or
// nobody: any difference answers IDEMPOTENCY_CONFLICT with reason `run_changed` and the current numbers, before an approval. The run is the allowance workflow (one per schedule and
// date, workflow id allowance:{schedule}:{date}); over the second-approver value of its currency
// (`SECOND_APPROVER_THRESHOLD_MINOR`) it waits until a second finance member asks for the same run, and its preview and its
// waiting answer say so (T-2331). Every payment is an allowance transfer, so the monitoring job and the member's history
// see it, and a rerun pays nobody twice. A `once` schedule pays on one date: while a run of it has paid or is in flight, another date is refused,
// its preview too (T-2321). Every operation here is behind `institutions.money`, or, for an institution on the per-diem
// rail, `institutions.perDiemFunding` (T-2305), under which no run starts on the ledger. A run, and its
// preview, the institution's balance and credit limit cannot cover answers INSUFFICIENT_FUNDS (T-0616).
// GET /institutions/{id}/allowance-schedules and /allowance-runs (T-0609) are what I07 reads: the active
// schedules with their cohort and next date, and the run history with who asked and who approved, by
// display name only. Both answer 404 to anyone but the institution's own staff.
// POST /institutions/{id}/allowance-schedules (T-0627) is how finance makes a schedule: an amount per member in
// the institution's currency, a cadence, and every member a run pays or a listed few. It takes a passkey step-up
// (REQ-AUTH-006). Its Idempotency-Key is kept in org.allowance_schedule_request with the body's fingerprint, so
// a retry answers the schedule it made.
// POST /institutions/{id}/allowance-schedules/{scheduleId}/stop (T-1811) ends a schedule: it leaves the list and starts no
// run again, and while one of its runs is `running`, or a per-diem payment of it is open at the bank, it answers 409. With the stop, every ledger
// payment of the schedule that is still open ends (T-2112): paid when its journal is posted, else failed; so does a per-diem payment that never
// started. Its runs stay as they are. The stop, a run's start and a payment take the schedule's row lock, so of two at once one sees the other.
import { DomainError, isUuidShape, money, toWire, uuidv7, type Currency } from '@zuz/domain';
import type { IdentityRepository } from '../auth/repository.ts';
import { SECOND_APPROVER_THRESHOLD_MINOR } from '../approvals/service.ts';
import { assertNotRestricted } from '../auth/recovery.ts';
import { requireStepUp, type StepUpService } from '../auth/step-up.ts';
import { staffNames } from './staff-names.ts';
import type { AuditService } from '../audit/service.ts';
import { inTx } from '../admin/institutions.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { isPgError, PG, type Database } from '../db.ts';
import { sha256Url } from '../crypto/hash.ts';
import { ok, requireIdempotencyKey, route, type Handler, type HttpRequest } from '../http.ts';
import { institutionStaff, staffStill, type StaffOf } from './staff-role.ts';
import { alreadyRan, endOpenPayments, INSTITUTIONS_MONEY_FLAG, lockSchedule, PER_DIEM_FUNDING_FLAG, perDiemEnrolments, ranOnAnotherDate, type AllowanceRail, type PostgresAllowanceActivities } from './allowance/activities.ts';
import { preview, requireExpected, run, type ExpectedRun } from './allowance/workflow.ts';
import { owedByRun, type InstitutionCredit } from './credit.ts';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

interface RunRequest {
  scheduleId: string;
  date: string;
  /** The numbers of the preview, on a run; `undefined` on a preview. */
  expected: ExpectedRun | undefined;
}

function parseExpected(body: unknown): ExpectedRun {
  const b = (body ?? {}) as Record<string, unknown>;
  const memberCount = b['memberCount'];
  const total = (b['total'] ?? {}) as Record<string, unknown>;
  const { minor, currency } = total;
  if (typeof memberCount !== 'number' || !Number.isSafeInteger(memberCount) || memberCount < 0 || typeof minor !== 'string' || !/^\d{1,19}$/.test(minor) || (currency !== 'ILS' && currency !== 'USD')) {
    throw new DomainError('VALIDATION_FAILED', 'expected must be the memberCount and total of the preview');
  }
  return { memberCount, total: money(BigInt(minor), currency) };
}

function parse(body: unknown): RunRequest {
  const b = (body ?? {}) as Record<string, unknown>;
  const scheduleId = typeof b['scheduleId'] === 'string' ? b['scheduleId'] : '';
  const date = typeof b['date'] === 'string' ? b['date'] : '';
  if (!isUuidShape(scheduleId)) throw new DomainError('VALIDATION_FAILED', 'scheduleId must be a uuid');
  // A real calendar day: 2026-02-30 parses to March, so round-trip it.
  if (!DATE.test(date) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) throw new DomainError('VALIDATION_FAILED', 'date must be a calendar date, YYYY-MM-DD');
  if (typeof b['dryRun'] !== 'boolean') throw new DomainError('VALIDATION_FAILED', 'dryRun must be true or false');
  // One spelling: the id goes into the workflow id and the transfer keys.
  return { scheduleId: scheduleId.toLowerCase(), date, expected: b['dryRun'] ? undefined : parseExpected(b['expected']) };
}

export interface AllowanceRunDeps {
  /** Who a schedule pays, on which rail, is the activities' own answer (T-2304): every count and check here asks them. */
  activities: PostgresAllowanceActivities;
  /** The ops.external_ref provider of the per-diem binding, for the preview's `hasPerDiem` (T-1288); without it the rows carry none. */
  perDiemProvider?: string;
  /** The early answer for a run the institution cannot cover; the authoritative check runs when the run starts. */
  credit: Pick<InstitutionCredit, 'requireHeadroom'>;
  flags: FeatureFlags;
  /** The caller's active staff row. */
  staffOf: StaffOf;
  db: Database;
  identity: Pick<IdentityRepository, 'findUsers'>;
  /** A run that moves money and a new schedule take a passkey step-up younger than 5 minutes (REQ-AUTH-006); a preview does not. */
  stepUp: StepUpService;
  audit: Pick<AuditService, 'record'>;
}

type Cadence = 'weekly' | 'monthly' | 'once';
const CADENCES: readonly Cadence[] = ['weekly', 'monthly', 'once'];
/** ₪10,000.00 (or $10,000.00) a member a run: above it is a typo, not an allowance. */
export const MAX_ALLOWANCE_MINOR = 1_000_000n;
const NAME_MAX = 80;
const COHORT_MAX = 1000;
const MARKET_CURRENCY: Record<string, Currency> = { IL: 'ILS', US: 'USD' };

interface ScheduleRequest {
  name: string;
  amountMinor: bigint;
  currency: Currency;
  cadence: Cadence;
  /** Roster member ids; empty for every member a run pays. */
  memberIds: string[];
}

/** The body, checked in full before anything is read: every problem is a 422 naming the field. */
function parseSchedule(body: unknown, currency: Currency): ScheduleRequest {
  const b = (body ?? {}) as Record<string, unknown>;
  const name = typeof b['name'] === 'string' ? b['name'].trim() : '';
  if (!name || name.length > NAME_MAX) throw new DomainError('VALIDATION_FAILED', `name must be 1 to ${NAME_MAX} characters`);
  const amount = (b['amount'] ?? {}) as Record<string, unknown>;
  const minor = typeof amount['minor'] === 'string' && /^\d{1,19}$/.test(amount['minor']) ? BigInt(amount['minor']) : undefined;
  if (amount['currency'] !== currency) throw new DomainError('VALIDATION_FAILED', `amount must be in ${currency}, the institution's currency`);
  if (minor === undefined || minor <= 0n || minor > MAX_ALLOWANCE_MINOR) throw new DomainError('VALIDATION_FAILED', 'amount must be above zero and at most 10,000.00 a member', { maxMinor: MAX_ALLOWANCE_MINOR.toString() });
  const cadence = b['cadence'] as Cadence;
  if (!CADENCES.includes(cadence)) throw new DomainError('VALIDATION_FAILED', 'cadence must be weekly, monthly or once');
  const cohort = (b['cohort'] ?? {}) as Record<string, unknown>;
  if (cohort['kind'] === 'all') return { name, amountMinor: minor, currency, cadence, memberIds: [] };
  const ids = cohort['memberIds'];
  if (cohort['kind'] !== 'listed' || !Array.isArray(ids) || ids.length === 0 || ids.length > COHORT_MAX || !ids.every((x) => typeof x === 'string' && isUuidShape(x)) || new Set(ids).size !== ids.length) {
    throw new DomainError('VALIDATION_FAILED', `cohort must be { kind: all } or { kind: listed, memberIds: 1 to ${COHORT_MAX} distinct member ids }`);
  }
  return { name, amountMinor: minor, currency, cadence, memberIds: (ids as string[]).map((x) => x.toLowerCase()).sort() };
}

const fingerprint = (r: ScheduleRequest): string => sha256Url(JSON.stringify([r.name, r.amountMinor.toString(), r.currency, r.cadence, r.memberIds]));
type RunStatus = 'preview' | 'awaiting_second_approval' | 'running' | 'completed' | 'failed';
const HISTORY_LIMIT = 100;

const isoDate = (d: Date): string => d.toISOString().slice(0, 10);
const addDays = (date: string, days: number): string => isoDate(new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000));
/** One calendar month on, clamped to the month's last day (31 Jan → 28 or 29 Feb). */
function addMonth(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return isoDate(new Date(Date.UTC(y, m, Math.min(d, last))));
}

/** Today for a schedule that never ran; a week or a month after its last run, never before today; none for a one-off that ran. */
export function nextRunDate(cadence: Cadence, lastRun: string | undefined, today: string): string | undefined {
  if (!lastRun) return today;
  if (cadence === 'once') return undefined;
  const next = cadence === 'weekly' ? addDays(lastRun, 7) : addMonth(lastRun);
  return next < today ? today : next;
}

const moneyOff = (): DomainError => new DomainError('FEATURE_OFF', 'Institution money is not enabled');

/**
 * Allowances answer under `institutions.money`, or under `institutions.perDiemFunding` for an institution on the per-diem rail (T-2305).
 * Answers whether the request is in by the second alone, and so may pay on the per-diem rail only.
 */
async function requireAllowances(d: AllowanceRunDeps, institutionId: string): Promise<boolean> {
  if (await d.flags.isOn(INSTITUTIONS_MONEY_FLAG)) return false;
  if (!(await d.flags.isOn(PER_DIEM_FUNDING_FLAG)) || (await d.activities.currentRail(institutionId)) !== 'per_diem') throw moneyOff();
  return true;
}

/** The staff member's own institution, else 404: another institution's existence is not ours to confirm. */
async function ownInstitution(d: AllowanceRunDeps, req: HttpRequest): Promise<{ institutionId: string; partyId: string }> {
  const { principal: p, staff } = await institutionStaff(req, d.staffOf);
  const institutionId = req.params['id'] ?? '';
  if (staff?.institutionId !== institutionId) throw new DomainError('NOT_FOUND', 'Institution not found');
  await requireAllowances(d, institutionId);
  return { institutionId, partyId: p.partyId };
}

interface ScheduleRow {
  id: string;
  name: string;
  amount_minor: string;
  currency: Currency;
  cadence: Cadence;
  member_filter: string[];
  member_count: number;
  rail: AllowanceRail;
  last_run: string | Date | null;
}

/** The institution's active schedules, or the one asked for (stopped or not), with the number of members each would pay today. */
async function readSchedules(d: Pick<AllowanceRunDeps, 'db' | 'activities'>, institutionId: string, scheduleId?: string): Promise<ScheduleRow[]> {
  const r = await d.db.query<Omit<ScheduleRow, 'member_count' | 'rail'>>(
    `select s.id, s.name, s.amount_minor::text, s.currency, s.cadence, s.member_filter,
            (select max(run_date) from org.allowance_run r where r.schedule_id = s.id and r.status <> 'preview') as last_run
       from org.allowance_schedule s where s.institution_id = $1 and (s.id = $2::uuid or ($2::uuid is null and s.active)) order by s.created_at, s.id`,
    [institutionId, scheduleId ?? null],
  );
  const { rail, counts } = await d.activities.payableCounts(institutionId, r.rows.map((x) => x.member_filter));
  return r.rows.map((x, i) => ({ ...x, member_count: counts[i]!, rail }));
}

function scheduleView(x: ScheduleRow, today: string) {
  const next = nextRunDate(x.cadence, x.last_run ? isoDate(new Date(x.last_run)) : undefined, today);
  return { id: x.id, name: x.name, amount: { minor: x.amount_minor, currency: x.currency }, cadence: x.cadence, cohort: { kind: x.member_filter.length === 0 ? ('all' as const) : ('listed' as const), memberCount: x.member_count }, rail: x.rail, ...(next ? { nextDate: next } : {}) };
}

/** Which of the parties has a stored per-diem account, by the enrolment `payMember` would use. */
async function perDiemRows(d: AllowanceRunDeps, institutionId: string, parties: string[]): Promise<Map<string, boolean> | undefined> {
  if (d.perDiemProvider === undefined) return undefined;
  const r = await perDiemEnrolments(d.db, institutionId, parties, d.perDiemProvider);
  return new Map([...r].map(([party, e]) => [party, e.hasAccount]));
}

export function allowanceRunHandlers(d: AllowanceRunDeps): Record<'runAllowance' | 'listAllowanceSchedules' | 'createAllowanceSchedule' | 'stopAllowanceSchedule' | 'listAllowanceRuns', Handler> {
  return {
    listAllowanceSchedules: route(async (req) => {
      const { institutionId } = await ownInstitution(d, req);
      const today = isoDate(req.now);
      return ok({ items: (await readSchedules(d, institutionId)).map((x) => scheduleView(x, today)) });
    }),

    createAllowanceSchedule: route(async (req) => {
      const { principal: p, staff } = await institutionStaff(req, d.staffOf, ['finance']);
      const key = requireIdempotencyKey(req);
      const institutionId = req.params['id'] ?? '';
      const gone = () => new DomainError('NOT_FOUND', 'Institution not found');
      if (staff?.institutionId !== institutionId) throw gone();
      await requireAllowances(d, institutionId);
      // A schedule is a standing order to pay: making one, or replaying the request, takes a fresh passkey.
      await requireStepUp(d.stepUp, req);
      assertNotRestricted(p, 'payout', req.now);
      const market = (await d.db.query<{ market: string }>('select market from org.institution where id = $1', [institutionId])).rows[0]?.market ?? '';
      const body = parseSchedule(req.body, MARKET_CURRENCY[market] ?? 'ILS');
      const hash = fingerprint(body);
      const answer = async (scheduleId: string) => ok(scheduleView((await readSchedules(d, institutionId, scheduleId))[0]!, isoDate(req.now)), 201);
      const replay = async () => {
        const r = await d.db.query<{ schedule_id: string; request_hash: string; institution_id: string }>('select schedule_id, request_hash, institution_id from org.allowance_schedule_request where idempotency_key = $1', [key]);
        const prior = r.rows[0];
        if (!prior) return undefined;
        if (prior.request_hash !== hash || prior.institution_id !== institutionId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for a different schedule');
        return answer(prior.schedule_id);
      };
      const earlier = await replay();
      if (earlier) return earlier;
      // A listed cohort names members a run would pay (T-2304): active ones, and on the per-diem rail verified ones with an account. The schedule keeps their parties.
      let parties: string[] = [];
      if (body.memberIds.length > 0) {
        const listed = new Set(body.memberIds);
        const found = new Map((await d.activities.payable(institutionId, [])).filter((x) => listed.has(x.enrolmentId)).map((x) => [x.enrolmentId, x.partyId]));
        if (found.size !== listed.size) {
          throw new DomainError('VALIDATION_FAILED', 'Every listed member must be one this schedule can pay', { notActive: body.memberIds.filter((x) => !found.has(x)) });
        }
        parties = [...found.values()].sort();
      }
      const id = uuidv7(req.now);
      try {
        await d.db.transaction(async (tx) => {
          // The row again, in the transaction that writes the schedule.
          await staffStill(d.staffOf, p.partyId, institutionId, ['finance'], gone, tx);
          await tx.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by, created_at) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`, [id, institutionId, body.name, body.amountMinor.toString(), body.currency, body.cadence, JSON.stringify(parties), p.partyId, req.now]);
          await tx.query(`insert into org.allowance_schedule_request (idempotency_key, institution_id, schedule_id, request_hash, created_by, created_at) values ($1, $2, $3, $4, $5, $6)`, [key, institutionId, id, hash, p.partyId, req.now]);
        });
      } catch (e) {
        // Two attempts with one key at once: the loser answers what the winner made.
        if (isPgError(e, PG.UNIQUE_VIOLATION)) return (await replay())!;
        throw e;
      }
      return answer(id);
    }),

    stopAllowanceSchedule: route(async (req) => {
      const { principal: p, staff } = await institutionStaff(req, d.staffOf, ['finance']);
      const institutionId = req.params['id'] ?? '';
      const gone = () => new DomainError('NOT_FOUND', 'Institution not found');
      if (staff?.institutionId !== institutionId) throw gone();
      await requireAllowances(d, institutionId);
      // It only ends payments, so it asks for no step-up, no Idempotency-Key and no end of a recovery hold.
      const id = (req.params['scheduleId'] ?? '').toLowerCase();
      await d.db.transaction(async (tx) => {
        await staffStill(d.staffOf, p.partyId, institutionId, ['finance'], gone, tx);
        const own = isUuidShape(id) && (await tx.query('select 1 from org.allowance_schedule where id = $1 and institution_id = $2', [id, institutionId])).rowCount > 0;
        if (!own) throw new DomainError('NOT_FOUND', 'Schedule not found');
        if (!(await lockSchedule(tx, id))) return;
        // Read after the lock: a run that started first is seen here as `running`.
        const running = await tx.query(`select 1 from org.allowance_run where schedule_id = $1 and status = 'running' limit 1`, [id]);
        if (running.rowCount > 0) throw new DomainError('IDEMPOTENCY_CONFLICT', 'A run of this schedule is in progress', { reason: 'run_in_progress' });
        // A payment that started first is seen here as its open transfer, with or without a row and whatever its run's status.
        await endOpenPayments(tx, id, req.now);
        await tx.query('update org.allowance_schedule set active = false where id = $1', [id]);
        await d.audit.record({ actorId: p.partyId, actorRole: 'org_finance', action: 'institution.allowance_schedule.stop', subject: institutionId, reason: 'Allowance schedule stopped', before: { active: true }, after: { active: false }, payload: { institutionId, scheduleId: id } }, req.now, inTx(tx));
      });
      return ok({ id, status: 'stopped' as const });
    }),

    listAllowanceRuns: route(async (req) => {
      const { institutionId, partyId: me } = await ownInstitution(d, req);
      const r = await d.db.query<{ workflow_id: string; schedule_id: string; name: string; run_date: string | Date; status: RunStatus; member_count: number; total_minor: string; currency: Currency; started_at: string | Date | null; completed_at: string | Date | null; paid: number; failed: number; pending: number; paid_minor: string; requested_by: string | null; approvers: string[] | null }>(
        `select r.workflow_id, r.schedule_id, s.name, r.run_date, r.status, r.member_count, r.total_minor::text, r.currency, r.started_at, r.completed_at,
                (select count(*)::int from org.allowance_payment ap where ap.workflow_id = r.workflow_id and ap.status = 'paid') as paid,
                (select count(*)::int from org.allowance_payment ap where ap.workflow_id = r.workflow_id and ap.status = 'failed') as failed,
                (select count(*)::int from org.allowance_payment ap where ap.workflow_id = r.workflow_id and ap.status = 'pending') as pending,
                -- A ledger payment is its journal's debit; a per-diem payment has no journal, so it is the amount of its transfer.
                ((select coalesce(sum(p.amount_minor), 0) from org.allowance_payment ap join ledger.posting p on p.journal_id = ap.journal_id
                   where ap.workflow_id = r.workflow_id and ap.status = 'paid' and p.amount_minor > 0)
                 + (select coalesce(sum(t.amount_minor), 0) from org.allowance_payment ap join ops.transfer t on t.idempotency_key = ap.transfer_key
                   where ap.workflow_id = r.workflow_id and ap.status = 'paid' and ap.journal_id is null))::text as paid_minor,
                a.requested_by,
                (select array_agg(dd.decided_by order by dd.at) from ops.approval_decision dd where dd.request_id = a.id and dd.decision = 'approve') as approvers
           from org.allowance_run r
           join org.allowance_schedule s on s.id = r.schedule_id
           left join ops.approval_request a on a.kind = 'allowance_run' and a.subject = r.workflow_id
          where s.institution_id = $1
          order by r.run_date desc, r.created_at desc limit ${HISTORY_LIMIT}`,
        [institutionId],
      );
      const names = await staffNames(d.db, d.identity, r.rows.flatMap((x) => [x.requested_by, ...(x.approvers ?? [])]).filter((x): x is string => !!x));
      return ok({
        items: r.rows.map((x) => ({
          workflowId: x.workflow_id,
          scheduleId: x.schedule_id,
          scheduleName: x.name,
          runDate: isoDate(new Date(x.run_date)),
          status: x.status,
          memberCount: x.member_count,
          total: { minor: x.total_minor, currency: x.currency },
          paidTotal: { minor: x.paid_minor, currency: x.currency },
          paid: x.paid,
          failed: x.failed,
          pending: x.pending,
          ...(x.requested_by ? { requestedBy: names.get(x.requested_by)! } : {}),
          // The console offers Approve only to someone other than the requester (REQ-INS-004).
          requestedByMe: x.requested_by === me,
          approvedBy: (x.approvers ?? []).map((id) => names.get(id)!),
          ...(x.started_at ? { startedAt: new Date(x.started_at).toISOString() } : {}),
          ...(x.completed_at ? { completedAt: new Date(x.completed_at).toISOString() } : {}),
        })),
      });
    }),

    runAllowance: route<unknown, object>(async (req) => {
      const { principal: p, staff } = await institutionStaff(req, d.staffOf, ['finance']);
      requireIdempotencyKey(req);
      const institutionId = req.params['id'] ?? '';
      const gone = () => new DomainError('FORBIDDEN', 'Not finance staff of this institution');
      if (staff?.institutionId !== institutionId) throw gone();
      const perDiemOnly = await requireAllowances(d, institutionId);
      const b = parse(req.body);
      // Another institution's schedule is not found, not forbidden: its existence is not ours to confirm.
      const schedule = await d.activities.loadSchedule(b.scheduleId);
      if (schedule.institutionId !== institutionId) throw new DomainError('NOT_FOUND', 'Schedule not found');

      if (b.expected) {
        await requireStepUp(d.stepUp, req);
        assertNotRestricted(p, 'payout', req.now);
      }

      // Before the preview's row and any approval; `startRun` asks again under the schedule's lock, and decides. A stopped schedule keeps its own answer.
      if (schedule.active && (await ranOnAnotherDate(d.db, b.scheduleId, b.date))) throw alreadyRan();

      const activities = d.activities.forRun(b.scheduleId, b.date, perDiemOnly);
      const planned = await preview(activities, b.scheduleId, b.date);
      const rail = await activities.railFor(planned);
      if (rail === 'per_diem') {
        // The bank holds the money, not the ledger: no headroom refusal (REQ-INS-029). A schedule the rail cannot pay is refused here, before
        // any approval is asked for; `startRun` refuses it too, as the backstop.
        if (schedule.amount.currency !== 'USD') throw new DomainError('VALIDATION_FAILED', 'per-diem allowances are in USD');
      } else if (perDiemOnly) {
        // With `institutions.perDiemFunding` alone nothing runs on the ledger, a date stored on it included; `startRun` refuses it again.
        throw moneyOff();
      }
      // Here, so that a changed list says so whatever the balance; `run` compares again, with the list it pays.
      if (b.expected) requireExpected(planned, b.expected);
      if (rail === 'ledger') {
        // A preview, or a first request, the account cannot cover is refused before any approval is asked for (REQ-INS-008).
        await d.credit.requireHeadroom(institutionId, await owedByRun(d.db, planned), planned.workflowId);
      }
      const view = { workflowId: planned.workflowId, memberCount: planned.memberCount, total: toWire(planned.total), rail };
      const secondApprovalAbove = toWire(money(SECOND_APPROVER_THRESHOLD_MINOR[planned.total.currency], planned.total.currency));
      if (!b.expected) {
        // One row per member the run would pay, by roster name (staff-entered, untrusted text).
        const names = await d.db.query<{ member_party_id: string; member_name: string }>('select member_party_id, member_name from org.member where institution_id = $1 and member_party_id = any($2::uuid[])', [institutionId, planned.members.map((m) => m.memberPartyId)]);
        const byParty = new Map(names.rows.map((x) => [x.member_party_id, x.member_name]));
        // On the per-diem rail each row says whether the student has a stored per-diem account (no vendor call), so finance sees who would fail.
        const has = rail === 'per_diem' ? await perDiemRows(d, institutionId, planned.members.map((m) => m.memberPartyId)) : undefined;
        return ok({ ...view, status: 'preview', needsSecondApproval: planned.requiresSecondApproval, secondApprovalAbove, rows: planned.members.map((m) => ({ memberName: byParty.get(m.memberPartyId) ?? '', amount: toWire(schedule.amount), ...(has ? { hasPerDiem: has.get(m.memberPartyId) === true } : {}) })) });
      }
      // The row again, directly before the run (its approval or second approval, then its payments): the run is not one transaction.
      await staffStill(d.staffOf, p.partyId, institutionId, ['finance'], gone);
      try {
        const done = await run(activities, b.scheduleId, b.date, p.partyId, b.expected);
        return ok({ ...view, status: done.status, total: toWire(done.total), failures: done.failures, ...(done.status === 'running' ? { pending: done.pending } : {}) });
      } catch (e) {
        if (e instanceof DomainError && e.code === 'FORBIDDEN' && e.extra['workflowId'] === planned.workflowId) return ok({ ...view, status: 'awaiting_second_approval', needsSecondApproval: true, secondApprovalAbove });
        throw e;
      }
    }),
  };
}
