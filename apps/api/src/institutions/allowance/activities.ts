// Allowance activities (T-0604, T-0607): the Postgres-backed side effects behind the workflow. Each
// payment is an ops.transfer of kind 'allowance' keyed by the run and the member (so the monitoring job
// and the member's history see it), settled by a ledger journal from the institution's own account (T-0613) → member wallet keyed
// `{key}:settle`; a rerun on the same date finds both and pays nobody twice (REQ-INS-003). A run over
// ₪5,000 needs a second finance approver (REQ-INS-004): the requester's call is the first approval, and the
// same run requested by a different finance member is the second. A run starts only when the institution's
// balance and credit limit cover what it owes (T-0616, REQ-INS-008), checked under the institution's lock.
import { DomainError, type Currency, type Money } from '@zuz/domain';
import { isMemberAccountPort } from '@zuz/ports';
import { inTx } from '../../admin/institutions.ts';
import type { ApprovalRequest, ApprovalService } from '../../approvals/service.ts';
import type { Database, SqlClient } from '../../db.ts';
import type { FeatureFlags } from '../../billing/capabilities.ts';
import type { AccountService } from '../../ledger/accounts.ts';
import type { PostgresLedger } from '../../ledger/post.ts';
import { getMarker, putMarker } from '../../ops/workflow-marker.ts';
import { enqueue } from '../../transfers/outbox.ts';
import { TransferService, type CreateTransferInput, type Transfer } from '../../transfers/service.ts';
import { TERMINAL_STATES, type TransferEvent, type TransferState } from '../../transfers/state-machine.ts';
import { openCase } from '../../ops/cases.ts';
import { MEMBER_CLOSED } from '../../wallet/member-closed.ts';
import { PERDIEM_ACCOUNT_REF } from '../../wallet/member-accounts.ts';
import { creditPerDiem } from '../../wallet/per-diem-credit.ts';
import { owedByRun, type InstitutionCredit } from '../credit.ts';
import type { KybGate } from '../kyb-gate.ts';
import { AttemptSuperseded, PaymentRejected, transferKey, workflowId, type AttemptEnd, type AllowanceActivities, type Preview, type RunSummary } from './workflow.ts';

export const ALLOWANCE_JOURNAL_KIND = 'allowance';
/** The case a per-diem payment opens when its key was used with different input (T-1291). */
export const PAYMENT_CONFLICT_CASE = 'allowance_payment_conflict';
export const paymentConflictKey = (key: string): string => `allowance-payment:${key}`;

/** The rail a run pays on, chosen once when it starts (T-1287, REQ-INS-029). */
export type AllowanceRail = 'per_diem' | 'ledger';
const PER_DIEM_FLAG = 'wallet.perDiem';
/** Institution money on Zuz's ledger, allowances included. */
export const INSTITUTIONS_MONEY_FLAG = 'institutions.money';
/** Allowances on the per-diem rail alone, for an institution that is on it (T-2305, REQ-INS-029). */
export const PER_DIEM_FUNDING_FLAG = 'institutions.perDiemFunding';
export const RAIL_KIND = 'allowance_rail';
export const STARTED_KIND = (runDate: string): string => `allowance_started:${runDate}`;
/** The members a per-diem run started with (T-2304), a JSON list of party ids written once by its first start: every later attempt pays these. */
export const MEMBERS_KIND = (runDate: string): string => `allowance_members:${runDate}`;
/** Written by the latest attempt when it ends with a pending payment; the run stays `running` (T-1292). */
export const ENDED_KIND = (runDate: string): string => `allowance_ended:${runDate}`;
/** How long an attempt with no end counts as live (T-1295, ASSUMED, the owner may change it): an older one is taken over, as a crashed process. */
export const ALLOWANCE_ATTEMPT_STALE_MS = 60 * 60_000;
/** The case a leg that reached the bank after its run closed opens (T-1292): finance reconciles the closed run's summary. */
export const LATE_LEG_CASE = 'allowance_late_leg';
export const lateLegKey = (wf: string, attempt: number | undefined): string => `allowance-late-leg:${wf}:${attempt ?? 0}`;
/** The note `creditPerDiem` (T-1285) puts on its transfer, a per-diem leg: past `created` it may have been started at the bank. */
export const PER_DIEM_NOTE = 'pda1:';
/** `pda1:{enrolmentId}:h={digest}`, the shape T-1285 writes. */
export const STORED_NOTE = /^pda1:([^:]+):h=[0-9a-f]{16}$/;
/** The failure code of a transfer ended because its schedule was stopped (T-2112). */
export const SCHEDULE_STOPPED = 'SCHEDULE_STOPPED';
const STOPPED_END = { failureCode: SCHEDULE_STOPPED, reason: 'schedule stopped' };
/** The failure code of a ledger payment ended unsent because its run stopped part way (T-2176). */
export const RUN_STOPPED = 'RUN_STOPPED';
export const RUN_STOPPED_END = { failureCode: RUN_STOPPED, reason: 'run stopped' };
export const CLOSED_END = { failureCode: MEMBER_CLOSED, reason: 'member closed' };

/** The per-diem dependencies; without them (every ledger-only caller) a run is always on the ledger rail. */
export interface AllowanceRailOptions {
  flags: FeatureFlags;
  port: unknown;
  provider: string;
  /** The allowances KYB gate (T-0621): the per-diem rail skips the headroom check, never this one. */
  kyb: Pick<KybGate, 'require'>;
  /** `perDiemHome(...)` (T-1220): `h:<chapterId>` or `undefined`. Given the transaction's client. */
  homeOf: (institutionId: string, client?: SqlClient) => Promise<string | undefined>;
}

export interface PayableRow {
  enrolmentId: string;
  partyId: string;
}

/**
 * Who a schedule of the institution pays on `rail` (T-2304), the one query behind the preview, the run, both member counts and the check of a
 * listed cohort: the `active` members, and on the per-diem rail (where the bank checks the owner of each account) the `verified` ones whose
 * per-diem account is stored. An empty `parties` is everyone. One row per enrolment.
 */
export async function payableMembers(client: SqlClient, institutionId: string, parties: readonly string[], rail: AllowanceRail, provider: string | undefined): Promise<PayableRow[]> {
  const r = await client.query<{ id: string; member_party_id: string }>(
    `select m.id, m.member_party_id from org.member m
      where m.institution_id = $1 and m.member_party_id is not null and ($2::int = 0 or m.member_party_id = any($3::uuid[]))
        and (m.status = 'active' or ($4::boolean and m.status = 'verified'
             and exists (select 1 from ops.external_ref x where x.entity_type = $5 and x.entity_id = m.id and x.provider = $6)))
      order by m.member_party_id`,
    [institutionId, parties.length, parties, rail === 'per_diem' && provider !== undefined, PERDIEM_ACCOUNT_REF, provider ?? ''],
  );
  return r.rows.map((x) => ({ enrolmentId: x.id, partyId: x.member_party_id }));
}

/** The enrolment a per-diem payment to each party uses, and whether it holds an account: a payable status first, then one with an account. */
export async function perDiemEnrolments(client: SqlClient, institutionId: string, parties: readonly string[], provider: string): Promise<Map<string, { enrolmentId: string; hasAccount: boolean }>> {
  const r = await client.query<{ id: string; member_party_id: string; has: boolean }>(
    `select distinct on (e.member_party_id) e.id, e.member_party_id, e.has from (
       select m.id, m.member_party_id, m.status, exists (select 1 from ops.external_ref x where x.entity_type = $3 and x.entity_id = m.id and x.provider = $4) as has
         from org.member m where m.institution_id = $1 and m.member_party_id = any($2::uuid[])) e
      order by e.member_party_id, (e.status in ('verified', 'active')) desc, e.has desc, e.id`,
    [institutionId, parties, PERDIEM_ACCOUNT_REF, provider],
  );
  return new Map(r.rows.map((x) => [x.member_party_id, { enrolmentId: x.id, hasAccount: x.has }]));
}

/** The marker seq of a run date: whole days since 1970-01-01. */
// The run lock, always taken second (after `institution-credit`) when both are held; the one place its prefix is spelled (T-1204 P8).
export const lockRun = async (tx: SqlClient, workflowId: string): Promise<void> => {
  await tx.query(`select pg_advisory_xact_lock(hashtextextended('allowance-run:' || $1, 0))`, [workflowId]);
};
/**
 * The subjects of a run's approval requests (T-2333), made and read here alone: the first is the workflow id, each further one
 * `{workflow id}#{n}` from 2. `latestApprovalOf` is the query of the run's latest request, for a workflow id given as an SQL expression.
 */
const nextApprovalSubject = (wf: string, latest: string | undefined): string => (latest === undefined ? wf : `${wf}#${Number(latest.slice(wf.length + 1) || '1') + 1}`);
export const latestApprovalOf = (wf: string): string =>
  `select q.* from ops.approval_request q where q.kind = 'allowance_run' and (q.subject = ${wf} or starts_with(q.subject, ${wf} || '#')) order by length(q.subject) desc, q.subject desc limit 1`;
/** Whether the request is for at least this count and total, in this currency (T-2333). One that cannot be compared covers nothing. */
const covers = (r: ApprovalRequest, total: Money, memberCount: number | undefined): boolean => {
  const count = r.payload['memberCount'];
  if (!r.amount || typeof count !== 'number' || memberCount === undefined) return false;
  return r.amount.currency === total.currency && total.minor <= r.amount.minor && memberCount <= count;
};
/**
 * The schedule's row lock (T-1811), held to the end of `tx`: a run's start and the stop of its schedule both take it before they read or write
 * `active`, so one of the two sees the other. Taken after `institution-credit` and the run lock. Answers `active`, or `undefined` for no such schedule.
 */
export const lockSchedule = async (tx: SqlClient, scheduleId: string): Promise<boolean | undefined> =>
  (await tx.query<{ active: boolean }>('select active from org.allowance_schedule where id = $1 for no key update', [scheduleId])).rows[0]?.active;
/**
 * The same row, shared and held to the end of `tx`, so a stop or a start of another date waits for what `tx` writes, or `tx` sees it. Answers why a
 * payment of the run may not start: its schedule is stopped, or (T-2321) it is a `once` one whose run on another date has paid or is in flight while
 * this run has ended. A run that is `running` started first, so its payments go on.
 */
const paymentBarred = async (tx: SqlClient, workflowId: string): Promise<'schedule_stopped' | 'run_stopped' | undefined> => {
  const s = (await tx.query<{ active: boolean; id: string; once: boolean; run_date: string }>(`select s.active, s.id, s.cadence = 'once' as once, r.run_date::text as run_date from org.allowance_run r join org.allowance_schedule s on s.id = r.schedule_id where r.workflow_id = $1 for share of s`, [workflowId])).rows[0];
  if (!s?.active) return 'schedule_stopped';
  if (!s.once) return undefined;
  // Read after the row was granted, so what a start or an end that was first wrote is seen.
  const own = (await tx.query<{ status: string }>('select status from org.allowance_run where workflow_id = $1', [workflowId])).rows[0];
  return own?.status !== 'running' && (await ranOnAnotherDate(tx, s.id, s.run_date.slice(0, 10))) ? 'run_stopped' : undefined;
};
/**
 * Whether a `once` schedule is held to another date than `runDate` (T-2321): a run of that date is in flight (`running`, a payment `pending`, or a
 * per-diem leg that may still land) or has paid (a `paid` row, or a ledger payment whose journal is posted). A ledger payment with no journal has paid
 * nothing, and `paymentBarred` keeps it so. Always false for another cadence. The start and the payment ask it holding the schedule's row.
 */
export async function ranOnAnotherDate(client: SqlClient, scheduleId: string, runDate: string): Promise<boolean> {
  const runs = await client.query<{ workflow_id: string; busy: boolean }>(
    `select r.workflow_id, r.status = 'running' or exists (select 1 from org.allowance_payment p where p.workflow_id = r.workflow_id and p.status in ('paid', 'pending')) as busy
       from org.allowance_run r join org.allowance_schedule s on s.id = r.schedule_id
      where s.id = $1 and s.cadence = 'once' and r.run_date <> $2 and r.status <> 'preview'`,
    [scheduleId, runDate],
  );
  if (runs.rows.length === 0 || runs.rows.some((x) => x.busy)) return runs.rows.length > 0;
  // A payment whose row was not written. `ilike`: an older key may carry the schedule id in upper case.
  const legs = await client.query(
    `select 1 from ops.transfer t where t.kind = 'allowance' and t.idempotency_key ilike any($1::text[])
        and ((t.note like $2 and t.state not in ('failed', 'cancelled')) or exists (select 1 from ledger.journal j where j.idempotency_key = t.idempotency_key || ':settle')) limit 1`,
    [runs.rows.map((x) => `${x.workflow_id}:%`), `${PER_DIEM_NOTE}%`],
  );
  return legs.rowCount > 0;
}
/** The refusal of a second date of a `once` schedule. Its date's own run, asked for again, answers as before. */
export const alreadyRan = (): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', 'This one-time schedule already has a run that paid or is under way', { reason: 'schedule_already_ran' });
const journalOf = async (tx: SqlClient, transferKey: string): Promise<string | undefined> => (await tx.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [`${transferKey}:settle`])).rows[0]?.id;
const anotherPayment = () => new DomainError('IDEMPOTENCY_CONFLICT', 'This transfer key or member belongs to another payment');

/**
 * Ends every transfer of the schedule that is still open (T-2112), in the stop's own transaction and under the rows' locks, taken in id order.
 * A per-diem leg past `created` is a payment at the bank: the stop answers 409. A `created` one never started, since its submit precedes the
 * bank call: it ends here, and a submit that waited finds it `failed`. A ledger transfer is `settled` with its journal when one is posted, else
 * `failed`. No journal is posted here. The payment rows follow; a `paid` row, and what an earlier refusal wrote on a `failed` one, stay. The
 * caller holds the schedule's row.
 */
export async function endOpenPayments(tx: SqlClient, scheduleId: string, now: Date): Promise<void> {
  // `ilike`: an older key may carry the schedule id in upper case.
  const open = await tx.query<{ id: string; idempotency_key: string; to_party_id: string; state: string; note: string | null }>(
    `select id, idempotency_key, to_party_id, state, note from ops.transfer where kind = 'allowance' and idempotency_key ilike $1 and not (state = any($2::text[])) order by id for update`,
    [`allowance:${scheduleId}:%`, [...TERMINAL_STATES]],
  );
  // Decided on the rows as locked: a submit that was first is seen here as `submitted`.
  if (open.rows.some((t) => t.state !== 'created' && t.note?.startsWith(PER_DIEM_NOTE))) throw new DomainError('IDEMPOTENCY_CONFLICT', 'A run of this schedule is in progress', { reason: 'run_in_progress' });
  for (const t of open.rows) await endByJournal(tx, t, STOPPED_END, now);
}
/**
 * Ends one ledger transfer by its own journals, in `tx` and under the row's lock (the caller's), and writes its payment row (T-2112, T-2176): an open
 * one is `settled` with its journal when `{key}:settle` is posted, else `failed` as `end` says. No journal is posted. A `paid` row, and what an earlier
 * refusal wrote on a `failed` one, stay. Answers the status it wrote, or `undefined` when the row already stood.
 */
export async function endByJournal(tx: SqlClient, t: { id: string; idempotency_key: string; to_party_id: string; state: string; failure_code?: string | null }, end: { failureCode: string; reason: string }, now: Date): Promise<'paid' | 'failed' | undefined> {
  const key = t.idempotency_key;
  const journalId = await journalOf(tx, key);
  if (!TERMINAL_STATES.has(t.state as TransferState)) {
    const transfers = new TransferService(inTx(tx));
    if (journalId) await transfers.apply(t.id, 'settle', now, { journalId, reason: end.reason });
    else await transfers.apply(t.id, 'fail', now, end);
  }
  const status = journalId ? 'paid' : 'failed';
  const row = [key.slice(0, key.lastIndexOf(':')), t.to_party_id, key, status, journalId ? null : (t.failure_code ?? end.failureCode).toLowerCase(), journalId ?? null, now];
  const inserted = await tx.query(`insert into org.allowance_payment (workflow_id, member_party_id, transfer_key, status, attempts, error, journal_id, updated_at) values ($1, $2, $3, $4, 0, $5, $6, $7) on conflict do nothing`, row);
  const updated = await tx.query(`update org.allowance_payment set status = $4, error = $5, journal_id = coalesce($6, journal_id), updated_at = $7 where workflow_id = $1 and member_party_id = $2 and transfer_key = $3 and status <> $4 and status <> 'paid'`, row);
  return inserted.rowCount + updated.rowCount > 0 ? status : undefined;
}
/**
 * A per-diem leg still `created` ends `failed` as `end` says, under its row lock: its submit precedes the bank call, so the bank was never asked
 * (T-2112, T-2118). Any other state stays.
 */
export async function endUnsent(transfers: TransferService, id: string, end: { failureCode: string; reason: string }, now: Date): Promise<void> {
  const stays = new Error('the leg is past created');
  await transfers
    .apply(id, 'fail', now, {
      ...end,
      guard: async (_tx, current) => {
        if (current.state !== 'created') throw stays;
      },
    })
    .catch((e: unknown) => {
      if (e !== stays) throw e;
    });
}
const railSeq = (runDate: string): number => Math.floor(Date.parse(`${runDate}T00:00:00Z`) / 86_400_000);

export class PostgresAllowanceActivities implements AllowanceActivities {
  private readonly db: Database;
  private readonly ledger: PostgresLedger;
  private readonly accounts: AccountService;
  private readonly approvals: ApprovalService;
  private readonly transfers: TransferService;
  private readonly credit: InstitutionCredit;
  private readonly clock: () => Date;
  private readonly rails: AllowanceRailOptions | undefined;
  /** Set by `forRun` alone. */
  private readonly perDiemOnly: boolean = false;
  constructor(
    db: Database,
    ledger: PostgresLedger,
    accounts: AccountService,
    approvals: ApprovalService,
    transfers: TransferService,
    credit: InstitutionCredit,
    clock: () => Date = () => new Date(),
    rails?: AllowanceRailOptions,
  ) {
    this.rails = rails;
    this.db = db;
    this.ledger = ledger;
    this.accounts = accounts;
    this.approvals = approvals;
    this.transfers = transfers;
    this.credit = credit;
    this.clock = clock;
  }

  async loadSchedule(scheduleId: string) {
    const r = await this.db.query<{ institution_id: string; amount_minor: string; currency: Currency; member_filter: string[]; active: boolean }>('select institution_id, amount_minor::text as amount_minor, currency, member_filter, active from org.allowance_schedule where id = $1', [scheduleId]);
    const s = r.rows[0];
    if (!s) throw new DomainError('NOT_FOUND', 'Schedule not found');
    return { institutionId: s.institution_id, amount: { minor: BigInt(s.amount_minor), currency: s.currency }, memberFilter: s.member_filter, active: s.active };
  }

  async listMembers(institutionId: string, filter: readonly string[]) {
    return this.listOn(await this.chooseRail(institutionId, this.db), institutionId, filter);
  }

  private async listOn(rail: AllowanceRail, institutionId: string, filter: readonly string[], client: SqlClient = this.db) {
    const parties = (await payableMembers(client, institutionId, filter, rail, this.rails?.provider)).map((x) => x.partyId);
    // The per-diem rail pays a person once, whatever the number of their enrolments here.
    return (rail === 'per_diem' ? [...new Set(parties)] : parties).map((memberPartyId) => ({ memberPartyId }));
  }

  /** The enrolments a schedule over `parties` (empty: everyone) pays, on the rail the institution is on now. */
  async payable(institutionId: string, parties: readonly string[]): Promise<PayableRow[]> {
    return payableMembers(this.db, institutionId, parties, await this.chooseRail(institutionId, this.db), this.rails?.provider);
  }

  /** The rail the institution is on now; nothing is written. */
  async currentRail(institutionId: string): Promise<AllowanceRail> {
    return this.chooseRail(institutionId, this.db);
  }

  /** The rail the institution is on now, and how many members each of these cohorts pays today on it, in order. */
  async payableCounts(institutionId: string, filters: readonly (readonly string[])[]): Promise<{ rail: AllowanceRail; counts: number[] }> {
    const rail = await this.chooseRail(institutionId, this.db);
    const counts: number[] = [];
    for (const f of filters) counts.push((await this.listOn(rail, institutionId, f)).length);
    return { rail, counts };
  }

  /**
   * These activities for one schedule and date (T-2304): the members are listed on the run's own rail, and a per-diem run that started lists the
   * members it started with, so nobody who becomes payable later joins it. `perDiemOnly` is a request let in by `institutions.perDiemFunding`
   * alone (T-2305): its start is refused on the ledger rail, whatever the flags have become.
   */
  forRun(scheduleId: string, runDate: string, perDiemOnly = false): PostgresAllowanceActivities {
    const listMembers = async (institutionId: string, filter: readonly string[]) =>
      this.runMembers(this.db, { scheduleId, runDate }, await this.railFor({ scheduleId, runDate }), institutionId, filter);
    return Object.create(this, { listMembers: { value: listMembers }, perDiemOnly: { value: perDiemOnly } }) as PostgresAllowanceActivities;
  }

  /**
   * The members of one run on `rail`. A per-diem run lists the ones its first start stored. One that started before they were stored lists the
   * `active` members, as it did then, and a `verified` one only when this run already has a payment for them.
   */
  private async runMembers(client: SqlClient, run: { scheduleId: string; runDate: string }, rail: AllowanceRail, institutionId: string, filter: readonly string[]) {
    if (rail === 'ledger') return this.listOn(rail, institutionId, filter, client);
    const stored = await getMarker(client, MEMBERS_KIND(run.runDate), run.scheduleId);
    if (stored !== undefined) return (JSON.parse(stored) as string[]).map((memberPartyId) => ({ memberPartyId }));
    const all = await this.listOn(rail, institutionId, filter, client);
    if ((await this.latestAttemptIn(client, run.scheduleId, run.runDate)) === undefined) return all;
    const active = new Set((await this.listOn('ledger', institutionId, filter, client)).map((m) => m.memberPartyId));
    const wf = workflowId(run.scheduleId, run.runDate);
    const keys = new Map(all.map((m) => [transferKey(wf, m.memberPartyId), m.memberPartyId]));
    const paid = await client.query<{ key: string }>(
      `select transfer_key as key from org.allowance_payment where workflow_id = $1 union select idempotency_key from ops.transfer where kind = 'allowance' and idempotency_key = any($2::text[])`,
      [wf, [...keys.keys()]],
    );
    const has = new Set(paid.rows.map((x) => keys.get(x.key)));
    return all.filter((m) => active.has(m.memberPartyId) || has.has(m.memberPartyId));
  }

  async recordRun(p: Preview, status: 'preview' | 'awaiting_second_approval' | 'running' | 'completed' | 'failed', extra: { failures?: number; attempt?: number } = {}): Promise<AttemptEnd | void> {
    if (extra.attempt !== undefined && (status === 'running' || status === 'completed' || status === 'failed') && (await this.railOf(p.workflowId)) === 'per_diem') {
      return this.endAttempt(p, extra.attempt);
    }
    await this.writeRun(this.db, p, status, extra.failures === undefined ? {} : { failures: extra.failures });
  }

  /**
   * The per-diem end of an attempt (T-1292), one transaction under the run lock. Only the latest attempt ends the run, and it reads the
   * ROWS, not its own counts: a pending row (one a superseded attempt raised that this one never saw) keeps the run `running` with an
   * `allowance_ended` marker; otherwise the run closes and ONE event (per workflow id and attempt) is enqueued in the same transaction.
   */
  private async endAttempt(p: Preview, attempt: number): Promise<AttemptEnd> {
    return this.db.transaction(async (tx) => {
      await lockRun(tx, p.workflowId);
      const c = await tx.query<{ status: string; n: string }>('select status, count(*)::text as n from org.allowance_payment where workflow_id = $1 group by status', [p.workflowId]);
      const count = (st: string) => Number(c.rows.find((r) => r.status === st)?.n ?? 0);
      const paid = await tx.query<{ total: string }>(
        `select coalesce(sum(t.amount_minor), 0)::text as total from org.allowance_payment ap join ops.transfer t on t.idempotency_key = ap.transfer_key where ap.workflow_id = $1 and ap.status = 'paid'`,
        [p.workflowId],
      );
      const failures = count('failed');
      const pending = count('pending');
      const total = { minor: BigInt(paid.rows[0]?.total ?? '0'), currency: p.total.currency };
      const cur = await tx.query<{ status: string }>('select status from org.allowance_run where workflow_id = $1', [p.workflowId]);
      let status: 'preview' | 'awaiting_second_approval' | 'running' | 'completed' | 'failed' = (cur.rows[0]?.status ?? 'running') as 'running' | 'completed' | 'failed';
      const latest = await this.latestAttemptIn(tx, p.scheduleId, p.runDate);
      // A superseded attempt's end writes nothing, and a closed run is never written back to running; both answer what the run is now.
      if (latest === attempt && status !== 'completed' && status !== 'failed') {
        if (pending > 0) {
          await putMarker(tx, { kind: ENDED_KIND(p.runDate), subjectId: p.scheduleId, seq: attempt, value: 'pending' });
          await this.writeRun(tx, p, 'running', { failures });
          status = 'running';
        } else {
          status = failures === 0 ? 'completed' : 'failed';
          await this.writeRun(tx, p, status, { failures });
          const sent = await tx.query(`select 1 from ops.outbox where aggregate = 'allowance_run' and type = 'allowance.run.completed' and payload->>'workflowId' = $1 and payload->>'attempt' = $2`, [p.workflowId, String(attempt)]);
          if (sent.rowCount === 0) {
            await enqueue(tx, 'allowance_run', p.scheduleId, 'allowance.run.completed', {
              institutionId: await this.institutionOf(p.workflowId, tx),
              workflowId: p.workflowId,
              attempt,
              status,
              paid: String(count('paid')),
              failures: String(failures),
              total,
            });
          }
        }
      }
      const now: AttemptEnd['status'] = status === 'completed' || status === 'failed' ? status : 'running';
      return { status: now, paid: count('paid'), pending, failures, total };
    });
  }

  private async latestAttemptIn(client: SqlClient, scheduleId: string, runDate: string): Promise<number | undefined> {
    const r = await client.query<{ seq: number | null }>('select max(seq) as seq from ops.workflow_marker where kind = $1 and subject_id = $2', [STARTED_KIND(runDate), scheduleId]);
    return r.rows[0]?.seq ?? undefined;
  }

  /**
   * Starts the run: one transaction under the institution lock, then the run lock (always in that order). It chooses the rail once
   * (a stored `allowance_rail` marker is never re-chosen; the marker is written before the checks and rolls back with them), refuses a non-USD schedule on the per-diem rail, refuses the ledger rail
   * to a request or a moment with `institutions.perDiemFunding` alone (T-2305) and checks the headroom on it only, refuses a schedule stopped since the preview (T-1811) and a second date of a `once` one (T-2321), writes the next `allowance_started:{runDate}` attempt marker and the `running` row, and answers the attempt's seq.
   */
  async startRun(p: Preview): Promise<number> {
    const institutionId = await this.institutionOf(p.workflowId);
    if (!institutionId) throw new DomainError('NOT_FOUND', 'The run names no institution');
    return this.credit.withLock(institutionId, async (tx) => {
      await lockRun(tx, p.workflowId);
      if (!(await lockSchedule(tx, p.scheduleId))) throw new DomainError('VALIDATION_FAILED', 'Schedule is not active');
      // Under the schedule's row: of two dates that start at once the second reads the first one's `running`.
      if (await ranOnAnotherDate(tx, p.scheduleId, p.runDate)) throw alreadyRan();
      const stored = await getMarker(tx, RAIL_KIND, p.scheduleId, railSeq(p.runDate));
      let rail: AllowanceRail = stored === 'per_diem' || stored === 'ledger' ? stored : await this.chooseRail(institutionId, tx);
      if (stored === undefined && !(await putMarker(tx, { kind: RAIL_KIND, subjectId: p.scheduleId, seq: railSeq(p.runDate), value: rail }))) {
        // Another writer stored a rail first: first write wins, so this run is on that one.
        const won = await getMarker(tx, RAIL_KIND, p.scheduleId, railSeq(p.runDate));
        if (won === 'per_diem' || won === 'ledger') rail = won;
      }
      if (rail === 'per_diem') {
        await this.refuseWhileLive(tx, p);
        // `requireHeadroom` makes this check on the ledger rail; the per-diem rail skips the headroom, not the KYB gate, on every start.
        await this.rails!.kyb.require(institutionId, 'allowances', tx);
        const c = await tx.query<{ currency: Currency }>('select currency from org.allowance_schedule where id = $1', [p.scheduleId]);
        if (c.rows[0]?.currency !== 'USD') throw new DomainError('VALIDATION_FAILED', 'per-diem allowances are in USD');
        await this.keepMembers(tx, institutionId, p);
      } else {
        // The request may have come in for the per-diem rail and the account been unlinked since: the new flag alone never pays on the ledger (T-2305).
        if (this.perDiemOnly || (await this.fundingAlone(tx))) throw new DomainError('FEATURE_OFF', 'Institution money is not enabled');
        await this.refuseVerified(tx, institutionId, p);
        // A rerun owes only the members it has not paid yet.
        await this.credit.requireHeadroom(institutionId, await owedByRun(tx, p), p.workflowId, tx);
      }
      const top = await tx.query<{ seq: number | null }>('select max(seq) as seq from ops.workflow_marker where kind = $1 and subject_id = $2', [STARTED_KIND(p.runDate), p.scheduleId]);
      const attempt = (top.rows[0]?.seq ?? -1) + 1;
      if (!(await putMarker(tx, { kind: STARTED_KIND(p.runDate), subjectId: p.scheduleId, seq: attempt, value: String(this.clock().getTime()) }))) throw new DomainError('IDEMPOTENCY_CONFLICT', 'Another start of this run won; try again');
      await this.writeRun(tx, p, 'running', {});
      return attempt;
    });
  }

  /**
   * The members of this start are listed again under its locks (T-2304), and `p` must name exactly those: a list read on the other rail, or before
   * another start, a new account or a removal, is refused whole. The first start to pass stores them.
   */
  private async keepMembers(tx: SqlClient, institutionId: string, p: Preview): Promise<void> {
    const s = await tx.query<{ member_filter: string[] }>('select member_filter from org.allowance_schedule where id = $1', [p.scheduleId]);
    const now = (await this.runMembers(tx, p, 'per_diem', institutionId, s.rows[0]?.member_filter ?? [])).map((m) => m.memberPartyId).sort();
    const named = p.members.map((m) => m.memberPartyId).sort();
    if (named.length !== now.length || named.some((x, i) => x !== now[i])) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The members of this run changed; try again');
    await putMarker(tx, { kind: MEMBERS_KIND(p.runDate), subjectId: p.scheduleId, value: JSON.stringify(now) });
  }

  /** Whether `institutions.perDiemFunding` is on and `institutions.money` off, as the start's transaction reads them (T-2305). */
  private async fundingAlone(tx: SqlClient): Promise<boolean> {
    const flags = this.rails?.flags;
    return flags !== undefined && (await flags.isOn(PER_DIEM_FUNDING_FLAG, { db: tx })) && !(await flags.isOn(INSTITUTIONS_MONEY_FLAG, { db: tx }));
  }

  /** A list made for the per-diem rail is not paid on the ledger (T-2304): the rail turned between the preview and this start. */
  private async refuseVerified(tx: SqlClient, institutionId: string, p: Preview): Promise<void> {
    if (!this.rails) return;
    const r = await tx.query(
      `select 1 from org.member v where v.institution_id = $1 and v.member_party_id = any($2::uuid[]) and v.status = 'verified'
         and not exists (select 1 from org.member a where a.institution_id = $1 and a.member_party_id = v.member_party_id and a.status = 'active') limit 1`,
      [institutionId, p.members.map((m) => m.memberPartyId)],
    );
    if (r.rowCount > 0) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The members of this run changed; try again');
  }

  /**
   * The primary guard against two overlapping attempts (T-1295), per-diem rail only, in `startRun`'s transaction and before anything is
   * written. The latest attempt is LIVE when it has no `allowance_ended` marker, the run is `running`, and it started less than
   * `ALLOWANCE_ATTEMPT_STALE_MS` before now (a start time that is not a number counts as stale: a takeover is safe, T-1292).
   */
  private async refuseWhileLive(tx: SqlClient, p: Preview): Promise<void> {
    const latest = await this.latestAttemptIn(tx, p.scheduleId, p.runDate);
    if (latest === undefined) return;
    const run = await tx.query<{ status: string }>('select status from org.allowance_run where workflow_id = $1', [p.workflowId]);
    if (run.rows[0]?.status !== 'running') return;
    if ((await getMarker(tx, ENDED_KIND(p.runDate), p.scheduleId, latest)) !== undefined) return;
    const startedAt = Number(await getMarker(tx, STARTED_KIND(p.runDate), p.scheduleId, latest));
    if (this.clock().getTime() - startedAt < ALLOWANCE_ATTEMPT_STALE_MS) {
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'This run is already in progress', { reason: 'run_in_progress' });
    }
  }

  /** The highest attempt seq written for this run, or `undefined` when it never started. */
  async latestAttempt(wf: string): Promise<number | undefined> {
    const run = await this.runKeyOf(wf);
    if (!run) return undefined;
    const r = await this.db.query<{ seq: number | null }>('select max(seq) as seq from ops.workflow_marker where kind = $1 and subject_id = $2', [STARTED_KIND(run.runDate), run.scheduleId]);
    return r.rows[0]?.seq ?? undefined;
  }

  /** The rail stored for the run, or `undefined` before it started. */
  async railOf(wf: string): Promise<AllowanceRail | undefined> {
    const run = await this.runKeyOf(wf);
    if (!run) return undefined;
    const v = await getMarker(this.db, RAIL_KIND, run.scheduleId, railSeq(run.runDate));
    return v === 'per_diem' || v === 'ledger' ? v : undefined;
  }

  /** The stored rail when the run has one, else the rail `startRun` would choose now (nothing is written). */
  async railFor(p: Pick<Preview, 'scheduleId' | 'runDate'>): Promise<AllowanceRail> {
    const v = await getMarker(this.db, RAIL_KIND, p.scheduleId, railSeq(p.runDate));
    if (v === 'per_diem' || v === 'ledger') return v;
    return this.chooseRail((await this.loadSchedule(p.scheduleId)).institutionId, this.db);
  }

  private async chooseRail(institutionId: string, client: SqlClient): Promise<AllowanceRail> {
    const r = this.rails;
    if (!r || !(await r.flags.isOn(PER_DIEM_FLAG)) || !isMemberAccountPort(r.port)) return 'ledger';
    return (await r.homeOf(institutionId, client)) !== undefined ? 'per_diem' : 'ledger';
  }

  private async runKeyOf(wf: string): Promise<{ scheduleId: string; runDate: string } | undefined> {
    const r = await this.db.query<{ schedule_id: string; run_date: string }>('select schedule_id, run_date::text as run_date from org.allowance_run where workflow_id = $1', [wf]);
    const row = r.rows[0];
    return row ? { scheduleId: row.schedule_id, runDate: row.run_date.slice(0, 10) } : undefined;
  }

  /**
   * One row per workflow id, and per schedule and date (T-2112). `do nothing` names no index, so a second writer waits on either of the two
   * and then meets the row; the update takes it only under its own id, schedule and date. A key or a date of another run is a conflict.
   */
  private async writeRun(client: SqlClient, p: Preview, status: 'preview' | 'awaiting_second_approval' | 'running' | 'completed' | 'failed', extra: { failures?: number }) {
    const now = this.clock();
    const run = [p.workflowId, p.scheduleId, p.runDate];
    const inserted = await client.query(
      `insert into org.allowance_run (workflow_id, schedule_id, run_date, status, member_count, total_minor, currency, failures, started_at, completed_at)
       values ($1, $2, $3, $4, $5, $6, $7, coalesce($8, 0), case when $4 = 'running' then $9::timestamptz else null end, case when $4 in ('completed','failed') then $9::timestamptz else null end)
       on conflict do nothing`,
      [...run, status, p.memberCount, p.total.minor.toString(), p.total.currency, extra.failures ?? null, now],
    );
    if (inserted.rowCount > 0) return;
    const updated = await client.query(
      `update org.allowance_run set status = $4, member_count = $5, total_minor = $6, failures = coalesce($7, failures),
         started_at = coalesce(started_at, case when $4 = 'running' then $8::timestamptz else null end), completed_at = case when $4 in ('completed','failed') then $8::timestamptz else null end
       where workflow_id = $1 and schedule_id = $2 and run_date = $3
         -- A preview of a date that already ran (or waits for approval) reads; it never turns that run back into a preview.
         -- A request that still waits for its second approval never takes \`running\` off a run that started meanwhile (T-1811).
         and ($4 <> 'preview' or status = 'preview')
         and ($4 <> 'awaiting_second_approval' or status <> 'running')`,
      [...run, status, p.memberCount, p.total.minor.toString(), extra.failures ?? null, now],
    );
    if (updated.rowCount > 0) return;
    const own = await client.query('select 1 from org.allowance_run where workflow_id = $1 and schedule_id = $2 and run_date = $3', run);
    if (own.rowCount === 0) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This workflow id or date belongs to another run');
  }

  /** Whether the run's latest approval covers paying `total` to `memberCount` people (T-2333, PRV-207); asking is `requestedBy`'s approval of it. */
  async isApproved(wf: string, total: Money, requestedBy: string, memberCount?: number) {
    const now = this.clock();
    const by = { partyId: requestedBy, role: 'finance' as const };
    // Under the run lock, so of two requests at once the second meets the first one's.
    const req = await this.db.transaction(async (tx) => {
      await lockRun(tx, wf);
      const id = (await tx.query<{ id: string }>(latestApprovalOf('$1::text'), [wf])).rows[0]?.id;
      const latest = id === undefined ? undefined : await this.approvals.get(id, tx);
      // One that was turned down stays so for this date.
      if (latest && (latest.status === 'rejected' || covers(latest, total, memberCount))) return latest;
      // The next request replaces the latest, which ends if it still waits, and takes the approvers its own total needs.
      if (latest) await this.approvals.expire(latest.id, now, tx);
      return this.approvals.request(
        { kind: 'allowance_run', subject: nextApprovalSubject(wf, latest?.subject), scope: (await this.institutionOf(wf, tx)) ?? 'unknown', requestedBy: by, amount: total, payload: memberCount === undefined ? {} : { memberCount } },
        now,
        { tx },
      );
    });
    if (req.status !== 'awaiting_second_approval' || req.requestedBy === requestedBy) return req.status === 'approved';
    // The same run asked for by a different finance member is their approval.
    return (await this.approvals.decide(req.id, by, 'approve', now, { expectedKind: 'allowance_run', reason: 'second finance approver' })).status === 'approved';
  }

  async payMember(wf: string, key: string, memberPartyId: string, amount: Money, attempt?: number) {
    if ((await this.railOf(wf)) === 'per_diem') {
      // A superseded attempt calls nothing: read the latest attempt BEFORE the leg lock and the bank call (T-1292).
      // No caller may bypass supersession: the per-diem rail needs the attempt.
      if (attempt === undefined) throw new Error('A per-diem payment needs its attempt');
      const latest = await this.latestAttempt(wf);
      if (latest !== undefined && attempt !== latest) throw new AttemptSuperseded(attempt);
      return this.payPerDiem(wf, key, memberPartyId, amount);
    }
    const now = this.clock();
    const t = await this.transfers.create({ idempotencyKey: key, kind: 'allowance', toPartyId: memberPartyId, amount }, now);
    // A payment started at the bank (`creditPerDiem`'s note) is never finished on the ledger: no journal, final for this key (T-1287).
    if (t.note?.startsWith(PER_DIEM_NOTE)) throw new PaymentRejected('rail_conflict');
    if (t.state === 'settled' && t.journalId) return { status: 'paid' as const, journalId: t.journalId };
    // A transfer the stop of the schedule ended meanwhile goes on to the posting guard, which refuses it (T-2112).
    if (t.state === 'created') await this.advance(t.id, 'submit', now, { reason: 'allowance run' });
    const institutionId = await this.institutionOf(wf);
    if (!institutionId) throw new DomainError('NOT_FOUND', 'The run names no institution');
    const master = await this.accounts.institutionAccount(institutionId, amount.currency);
    const wallet = await this.accounts.memberAccount(memberPartyId, 'wallet', amount.currency);
    // `startRun` checked the headroom once; money may have left since (a payout reserve, another run, a P2P). The master is locked and
    // re-read here, so a payment never takes it past what it holds plus its approved credit (T-0661).
    const j = await this.ledger
      .postNoOverdraft(
        {
          idempotencyKey: `${key}:settle`,
          kind: ALLOWANCE_JOURNAL_KIND,
          transferId: t.id,
          effectiveAt: now,
          postings: [
            { accountId: master, currency: amount.currency, amountMinor: amount.minor },
            { accountId: wallet, currency: amount.currency, amountMinor: -amount.minor },
          ],
          metadata: { institutionId, workflowId: wf },
        },
        async (tx) => {
          // The worker ends a stopped run under this lock (T-2176): what it ended is never posted, and the attempts it took start nothing.
          await lockRun(tx, wf);
          const taken = await tx.query(
            `select 1 from org.allowance_run r join ops.workflow_marker e on e.kind = $2 || r.run_date::text and e.subject_id = r.schedule_id and e.seq >= $3::int where r.workflow_id = $1`,
            [wf, ENDED_KIND(''), attempt ?? null],
          );
          if (taken.rowCount > 0) throw new AttemptSuperseded(attempt!);
          // A schedule stops only while none of its runs is `running`, so this ends an attempt that another attempt's end closed the run over
          // (T-1811). The share lock is held to the commit: the stop waits for this payment, or this payment sees the stop.
          // The same lock keeps a `once` schedule to one date: a start of another date waits for this payment, or this payment sees it (T-2321).
          const barred = await paymentBarred(tx, wf);
          if (barred) throw new PaymentRejected(barred);
          // The transfer's row is held to the commit, so an end of it waits and finds the journal. After the schedule's row, in the stop's order.
          const held = await tx.query<{ state: TransferState }>('select state from ops.transfer where id = $1 for share', [t.id]);
          if (TERMINAL_STATES.has(held.rows[0]!.state)) throw new PaymentRejected('run_stopped');
          const h = await this.credit.headroom(institutionId, amount.currency, wf, tx);
          if (amount.minor > h.balance.minor + h.limit.minor) throw new DomainError('INSUFFICIENT_FUNDS', 'Not enough in the institution account (with its credit) for this payment');
        },
      )
      .catch(async (e: unknown) => {
        if (e instanceof PaymentRejected) await this.failStopped(t.id, key, now, e.reason === 'run_stopped' ? RUN_STOPPED_END : STOPPED_END);
        if (e instanceof AttemptSuperseded) await this.endSuperseded(wf, t.id, key, e.attempt, now);
        throw e;
      });
    await this.advance(t.id, 'settle', now, { journalId: j.id });
    return { status: 'paid' as const, journalId: j.id };
  }

  /** A payment refused because its schedule is stopped, or its run is over, ends its transfer `failed` (T-2112): under the row's lock, and only while no journal is posted for it. */
  private async failStopped(id: string, key: string, now: Date, end: { failureCode: string; reason: string }): Promise<void> {
    await this.advance(id, 'fail', now, {
      ...end,
      guard: async (tx) => {
        if ((await journalOf(tx, key)) !== undefined) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This payment is already posted');
      },
    });
  }

  /**
   * Ends the transfer of a superseded attempt (T-2176), under the run lock, taken before the row's: only while no later attempt has started, since a
   * later one pays the same key and the transfer is its to send. An ended or posted one stays.
   */
  private async endSuperseded(wf: string, id: string, key: string, attempt: number, now: Date): Promise<void> {
    await this.db.transaction(async (tx) => {
      await lockRun(tx, wf);
      const later = await tx.query(
        `select 1 from org.allowance_run r join ops.workflow_marker s on s.kind = $2 || r.run_date::text and s.subject_id = r.schedule_id and s.seq > $3::int where r.workflow_id = $1`,
        [wf, STARTED_KIND(''), attempt],
      );
      if (later.rowCount > 0) return;
      const cur = await tx.query<{ state: TransferState }>('select state from ops.transfer where id = $1 for update', [id]);
      if (TERMINAL_STATES.has(cur.rows[0]!.state) || (await journalOf(tx, key)) !== undefined) return;
      await new TransferService(inTx(tx)).apply(id, 'fail', now, RUN_STOPPED_END);
    });
  }

  /** One event of a payment's transfer. A stop of the schedule or of the run may have ended the row first (T-2112, T-2176): then the row as it now is. */
  private async advance(id: string, event: TransferEvent, now: Date, extra: Parameters<TransferService['apply']>[3]): Promise<Transfer> {
    try {
      return await this.transfers.apply(id, event, now, extra);
    } catch (e) {
      const cur = e instanceof DomainError && e.code === 'IDEMPOTENCY_CONFLICT' ? await this.transfers.get(id) : undefined;
      // A settle accepts only a settled row: a posted payment is never read off a failed one.
      if (cur?.state === 'settled' || (event !== 'settle' && (cur?.failureCode === SCHEDULE_STOPPED || cur?.failureCode === RUN_STOPPED))) return cur;
      throw e;
    }
  }

  /**
   * The transfers a per-diem payment of `wf` starts (T-2112): the insert holds the schedule's row `for share`, so it commits before a stop
   * or a start of another date reads, or it follows that and, when it may not start, is born `failed`, for which the bank is never called.
   */
  private startsFor(wf: string): TransferService {
    const create = (input: CreateTransferInput, now: Date): Promise<Transfer> => {
      let barred: Awaited<ReturnType<typeof paymentBarred>>;
      return this.transfers.create(
        input,
        now,
        async (tx) => {
          barred = await paymentBarred(tx, wf);
        },
        async (tx, id) => {
          if (barred) await new TransferService(inTx(tx)).apply(id, 'fail', now, barred === 'run_stopped' ? RUN_STOPPED_END : STOPPED_END);
        },
      );
    };
    return Object.create(this.transfers, { create: { value: create } }) as TransferService;
  }

  /**
   * One payment on the per-diem rail (T-1291): `creditPerDiem` owns the bank leg, this maps its answer. A leg that may still land is
   * `pending`, never `failed`; a bank refusal is final for the key; nothing here ever posts a journal or falls back to the ledger.
   */
  private async payPerDiem(wf: string, key: string, memberPartyId: string, amount: Money): Promise<{ status: 'paid' } | { status: 'pending' }> {
    const r = this.rails;
    // A per-diem rail stored for a run whose options are gone is a wiring fault, not a refusal: a plain error, so the normal retries apply.
    if (!r) throw new Error('The per-diem rail has no options');
    // RESUME FIRST: a leg already started under the key names its own enrolment in its note; the member rows are not consulted for it.
    const started = await this.transfers.byKey(key);
    const stored = started?.kind === 'allowance' ? STORED_NOTE.exec(started.note ?? '') : null;
    let enrolmentId = stored?.[1];
    if (!enrolmentId) {
      const institutionId = await this.institutionOf(wf);
      if (!institutionId) throw new DomainError('NOT_FOUND', 'The run names no institution');
      enrolmentId = (await perDiemEnrolments(this.db, institutionId, [memberPartyId], r.provider)).get(memberPartyId)?.enrolmentId;
      if (!enrolmentId) throw new PaymentRejected('not_enrolled');
    }
    const now = this.clock();
    try {
      const o = await creditPerDiem(
        { db: this.db, flags: r.flags, transfers: this.startsFor(wf), port: isMemberAccountPort(r.port) ? r.port : undefined, provider: r.provider, homeOf: r.homeOf },
        { key, enrolmentId, amount },
        now,
      );
      if (o.status === 'settled') return { status: 'paid' };
      // This answer can leave the leg `created`: it ends here, so the payment row follows it and the run can end (T-2112).
      if (o.reason === MEMBER_CLOSED && o.transferId) await endUnsent(this.transfers, o.transferId, CLOSED_END, now);
      if (o.status === 'rejected') throw new PaymentRejected(o.reason === SCHEDULE_STOPPED ? 'schedule_stopped' : o.reason === RUN_STOPPED ? 'run_stopped' : (o.reason ?? 'rejected'));
      return { status: 'pending' }; // pending, or stuck (a case is open and a person owns the leg)
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      if (e.code === 'PROVIDER_UNAVAILABLE') return { status: 'pending' };
      if (e.code === 'FEATURE_OFF') throw new PaymentRejected(e.extra?.['reason'] === 'no_per_diem_account' ? 'no_per_diem_account' : 'per_diem_off');
      if (e.code === 'IDEMPOTENCY_CONFLICT') {
        if (e.extra?.['reason'] === 'rail_conflict') throw new PaymentRejected('rail_conflict'); // creditPerDiem opened its own case
        await openCase(this.db, { kind: PAYMENT_CONFLICT_CASE, dedupeKey: paymentConflictKey(key), severity: 'high', payload: { transferKey: key }, now });
        throw new PaymentRejected('idempotency_conflict');
      }
      throw e;
    }
  }

  async recordPayment(wf: string, memberPartyId: string, key: string, status: 'paid' | 'failed' | 'pending', attempts: number, journalId?: string, error?: string, attempt?: number) {
    if ((await this.railOf(wf)) === 'per_diem') {
      await this.recordPerDiemPayment(wf, memberPartyId, key, status, attempts, error, attempt);
      return;
    }
    // One row per run and member and per transfer key (T-2112): a second writer meets the row. A `paid` row stays paid.
    const row = [wf, memberPartyId, key, status, attempts, error ?? null, journalId ?? null, this.clock()];
    const inserted = await this.db.query(`insert into org.allowance_payment (workflow_id, member_party_id, transfer_key, status, attempts, error, journal_id, updated_at) values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict do nothing`, row);
    if (inserted.rowCount > 0) return;
    const updated = await this.db.query(
      `update org.allowance_payment set status = $4, attempts = $5, error = $6, journal_id = coalesce($7, journal_id), updated_at = $8
        where workflow_id = $1 and member_party_id = $2 and transfer_key = $3 and (status <> 'paid' or $4 = 'paid')`,
      row,
    );
    if (updated.rowCount > 0) return;
    const own = await this.db.query('select 1 from org.allowance_payment where workflow_id = $1 and member_party_id = $2 and transfer_key = $3', row.slice(0, 3));
    if (own.rowCount === 0) throw anotherPayment();
  }

  /**
   * A payment row on the per-diem rail follows the leg at the bank (T-1292), one transaction under the run lock: the status is DERIVED from the
   * transfer a per-diem credit started under the key (whatever the caller passed); the caller's status is used only when no such leg exists.
   * A row is inserted whichever attempt writes, a `paid` row never changes, a `pending` row turns `failed` only on a definite bank rejection,
   * and a superseded attempt writes only what raises a row. A leg that lands under a closed run opens one `allowance_late_leg` case.
   */
  private async recordPerDiemPayment(wf: string, memberPartyId: string, key: string, passed: 'paid' | 'failed' | 'pending', attempts: number, passedError: string | undefined, attempt: number | undefined) {
    const now = this.clock();
    await this.db.transaction(async (tx) => {
      await lockRun(tx, wf);
      const run = await tx.query<{ schedule_id: string; run_date: string; status: string }>('select schedule_id, run_date::text as run_date, status from org.allowance_run where workflow_id = $1', [wf]);
      const r = run.rows[0];
      if (!r) throw new DomainError('NOT_FOUND', 'Run not found');
      const latest = await this.latestAttemptIn(tx, r.schedule_id, r.run_date.slice(0, 10));
      const superseded = attempt !== undefined && latest !== undefined && attempt !== latest;
      // Only a transfer a per-diem credit started (the `pda1:` note) is a leg at the bank; a ledger-made or conflicting one never was.
      const leg = await tx.query<{ state: string; failure_code: string | null }>(`select state, failure_code from ops.transfer where idempotency_key = $1 and kind = 'allowance' and note like $2`, [key, `${PER_DIEM_NOTE}%`]);
      const t = leg.rows[0];
      const status: 'paid' | 'failed' | 'pending' = t ? (t.state === 'settled' ? 'paid' : t.state === 'failed' ? 'failed' : 'pending') : passed;
      const error = status !== 'failed' ? null : t ? (t.failure_code ?? passedError ?? 'failed') : (passedError ?? 'failed');
      // The insert first: a row already there is this payment's own (under this member and key), or the write belongs to another (T-2112).
      const inserted = await tx.query(`insert into org.allowance_payment (workflow_id, member_party_id, transfer_key, status, attempts, error, journal_id, updated_at) values ($1, $2, $3, $4, $5, $6, null, $7) on conflict do nothing`, [wf, memberPartyId, key, status, attempts, error, now]);
      let cur: string | undefined;
      if (inserted.rowCount === 0) {
        const row = await tx.query<{ status: string }>('select status from org.allowance_payment where workflow_id = $1 and member_party_id = $2 and transfer_key = $3 for update', [wf, memberPartyId, key]);
        cur = row.rows[0]?.status;
        if (cur === undefined) throw anotherPayment();
        // What may be written over the current row. A pending row turns failed only on a failed transfer (T-1289's locked `not_sent` is its own write).
        const raises = status === 'paid' || (status === 'pending' && cur === 'failed');
        const sameOrFinal = cur === 'pending' ? (status === 'pending' || (status === 'failed' && t !== undefined)) && !superseded : !superseded || status !== 'failed';
        if (cur === 'paid' || !(raises || sameOrFinal)) return;
        await tx.query(`update org.allowance_payment set status = $3, attempts = $4, error = $5, updated_at = $6 where workflow_id = $1 and member_party_id = $2`, [wf, memberPartyId, status, attempts, error, now]);
      }
      // A row inserted or raised (to pending or paid) under a closed run: the run and its event stay; finance reconciles through the case.
      const raised = status !== 'failed' && cur !== status;
      if ((r.status === 'completed' || r.status === 'failed') && raised) {
        await openCase(tx, { kind: LATE_LEG_CASE, dedupeKey: lateLegKey(wf, latest), severity: 'high', payload: { workflowId: wf, attempt: latest ?? null, transferKey: key, status }, now });
      }
    });
  }

  /** One `allowance.run.completed` per run, through the outbox, carrying the institution its webhooks go to. */
  async emitSummary(s: RunSummary) {
    // On the per-diem rail the event is enqueued by the run's end, in the same transaction that closes it (T-1292): nothing more to send.
    if ((await this.railOf(s.workflowId)) === 'per_diem') return;
    const run = await this.db.query<{ schedule_id: string }>('select schedule_id from org.allowance_run where workflow_id = $1', [s.workflowId]);
    const scheduleId = run.rows[0]?.schedule_id;
    if (!scheduleId) return;
    const sent = await this.db.query(`select 1 from ops.outbox where aggregate = 'allowance_run' and type = 'allowance.run.completed' and payload->>'workflowId' = $1`, [s.workflowId]);
    if (sent.rowCount > 0) return;
    await enqueue(this.db, 'allowance_run', scheduleId, 'allowance.run.completed', { institutionId: await this.institutionOf(s.workflowId), workflowId: s.workflowId, status: s.status, paid: String(s.paid), failures: String(s.failures), total: s.total });
  }

  private async institutionOf(wf: string, client: SqlClient = this.db): Promise<string | undefined> {
    const r = await client.query<{ institution_id: string }>('select s.institution_id from org.allowance_run r join org.allowance_schedule s on s.id = r.schedule_id where r.workflow_id = $1', [wf]);
    return r.rows[0]?.institution_id;
  }
}
