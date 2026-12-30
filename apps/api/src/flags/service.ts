// Feature flags (T-0905, REQ-ADM-002, ADR-005 shape): config/flags.json is the registry;
// ops.flag_state holds environment overrides. Flipping a money flag (or any flag, in prod) needs
// an approved two-person request; the approval that completes it, the state and the audit entry are
// one transaction (T-1990). Unknown flag → off. Reads are cached per request, not across requests. A flip to off
// may carry an incident (T-0911): member-facing copy that GET /status shows while the kill switch holds.
import { DomainError, isUuidShape } from '@zuz/domain';
import type { Database, SqlClient } from '../db.ts';
import type { ApprovalRequest, ApprovalService } from '../approvals/service.ts';
import type { AuditService } from '../audit/service.ts';
import type { Market, ProviderRegistry } from '@zuz/ports';
import { loadRegistry, type FeatureFlags } from '../billing/capabilities.ts';
import { assertAuthNotSimulated, assertNoLiveFlagOnSimulator, PORT_FLAGS, simulatorFlagViolations, type SimulatorFlagViolation } from '../config.ts';

export const MONEY_FLAG = /^(wallet\.|card\.|p2p\.|fx\.|payouts\.|funding\.|institutions\.money|institutions\.perDiemFunding$|mcp\.money|billing\.monthlyFee$)/;
export const isMoneyFlag = (key: string): boolean => MONEY_FLAG.test(key);

/** Member-facing copy on a kill-switch flip, plain text, shown by GET /status while the flag stays off. */
export interface Incident {
  key: string;
  title: string;
  body: string;
  since: string;
}
export const INCIDENT_TITLE_MAX = 80;
export const INCIDENT_BODY_MAX = 280;

/** Validates incident copy: only on a switch-off, both parts present and short, no control characters. */
export function parseIncident(value: boolean, raw: unknown): { title: string; body: string } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (value) throw new DomainError('VALIDATION_FAILED', 'An incident goes with switching a flag off');
  const r = raw as { title?: unknown; body?: unknown };
  const clean = (v: unknown, max: number, name: string) => {
    if (typeof v !== 'string') throw new DomainError('VALIDATION_FAILED', `incident.${name} is required`);
    const s = v.trim();
    // eslint-disable-next-line no-control-regex
    if (!s || s.length > max || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(s)) throw new DomainError('VALIDATION_FAILED', `incident.${name} must be 1 to ${max} characters of plain text`);
    return s;
  };
  return { title: clean(r.title, INCIDENT_TITLE_MAX, 'title'), body: clean(r.body, INCIDENT_BODY_MAX, 'body') };
}

export interface FlagView {
  key: string;
  value: boolean;
  default: boolean;
  owner: string;
  gates: string;
  money: boolean;
  changedAt?: string;
}

/** T-0043: the (port, flag) pairs where a port is on its simulator and a flag it gates is on, in the registry defaults and the store. */
export async function simulatorViolations(registry: ProviderRegistry, market: Market, flags: FeatureFlags): Promise<SimulatorFlagViolation[]> {
  const on = new Set<string>();
  for (const key of new Set(Object.values(PORT_FLAGS).flat())) if (await flags.isOn(key)) on.add(key);
  return simulatorFlagViolations((port) => registry.bindingFor(port, market)?.mode, (flag) => on.has(flag));
}

/** Production start-up check: refuses to boot while a simulator port has a live flag. */
export async function assertProdSimulatorsSafe(appEnv: string, registry: ProviderRegistry, market: Market, flags: FeatureFlags): Promise<void> {
  if (appEnv !== 'prod') return;
  assertNoLiveFlagOnSimulator(await simulatorViolations(registry, market, flags));
  assertAuthNotSimulated((port) => registry.bindingFor(port, market)?.mode, market); // T-1176: auth has no flag
}

/** One change of a flag at a time, held to the end of the transaction. An advisory lock, as a flag at its registry default has no row to lock. */
const lockFlag = (tx: SqlClient, key: string) => tx.query(`select pg_advisory_xact_lock(hashtextextended('flag-state:' || $1, 0))`, [key]);

export class FlagService implements FeatureFlags {
  private readonly registry = new Map(loadRegistry().map((r) => [r.key, r]));

  private readonly db: Database;
  private readonly approvals: ApprovalService;
  private readonly audit: AuditService;
  constructor(
    db: Database,
    approvals: ApprovalService,
    audit: AuditService,
    canTurnOn?: (key: string) => string | undefined,
  ) {
    this.db = db;
    this.approvals = approvals;
    this.audit = audit;
    this.canTurnOn = canTurnOn;
  }

  /** In prod: the reason a flag may not go on (its port is a simulator), or undefined (T-0043). */
  private readonly canTurnOn: ((key: string) => string | undefined) | undefined;
  private assertCanTurnOn(key: string, value: boolean): void {
    const why = value ? this.canTurnOn?.(key) : undefined;
    if (why) throw new DomainError('VALIDATION_FAILED', why);
  }

  keys(): readonly string[] {
    return [...this.registry.keys()];
  }

  async isOn(key: string, context?: { db?: SqlClient }): Promise<boolean> {
    const reg = this.registry.get(key);
    if (!reg) return false;
    const r = await (context?.db ?? this.db).query<{ value: boolean }>('select value from ops.flag_state where key = $1', [key]);
    return r.rows[0]?.value ?? reg.defaultProd;
  }

  async list(): Promise<FlagView[]> {
    const state = await this.db.query<{ key: string; value: boolean; changed_at: string | Date }>('select key, value, changed_at from ops.flag_state');
    const by = new Map(state.rows.map((s) => [s.key, s]));
    return [...this.registry.values()].map((r) => {
      const s = by.get(r.key);
      return { key: r.key, value: s?.value ?? r.defaultProd, default: r.defaultProd, owner: r.owner, gates: r.gates, money: isMoneyFlag(r.key), ...(s ? { changedAt: new Date(s.changed_at).toISOString() } : {}) };
    });
  }

  /** Step 1: an admin proposes a flip. Money flags need a second admin (REQ-ADM-002). The request and the proposer's decision are one transaction. */
  async propose(key: string, value: boolean, by: { partyId: string; role: string }, reason: string, now: Date, incidentInput?: unknown) {
    if (!this.registry.has(key)) throw new DomainError('NOT_FOUND', `Unknown flag ${key}; flags live only in config/flags.json`);
    if (by.role !== 'admin') throw new DomainError('FORBIDDEN', 'Only admins change flags');
    const incident = parseIncident(value, incidentInput);
    this.assertCanTurnOn(key, value);
    return this.db.transaction(async (tx) => {
      const current = await this.isOn(key, { db: tx });
      if (current === value) throw new DomainError('IDEMPOTENCY_CONFLICT', `Flag ${key} is already ${value}`);
      const req = (await this.waiting(key, value, now, tx)) ?? (await this.approvals.request({ kind: 'flag_flip', subject: await this.subject(key, value, now, tx), scope: 'platform', requestedBy: by, payload: { key, from: current, to: value, reason, ...(incident ? { incident } : {}) } }, now, { tx }));
      if (req.status !== 'pending' && req.status !== 'awaiting_second_approval') throw new DomainError('IDEMPOTENCY_CONFLICT', `A flip of ${key} from its current state was already ${req.status} today`);
      const afterFirst = req.approvals === 0 ? await this.approvals.decide(req.id, by, 'approve', now, { expectedKind: 'flag_flip', reason, tx }) : req;
      if (afterFirst.status === 'approved') await this.flip(tx, afterFirst, by, now);
      return afterFirst;
    });
  }

  /** The open proposal to flip `key` to `value` from its current state, if one is waiting for a second admin. */
  async pendingFlip(key: string, value: boolean, now: Date): Promise<ApprovalRequest | undefined> {
    return this.waiting(key, value, now, this.db);
  }

  /** The first request of this flip from the current state that is open and not expired, whatever day it was made (T-2182). */
  private async waiting(key: string, value: boolean, now: Date, db: SqlClient): Promise<ApprovalRequest | undefined> {
    const r = await db.query<{ id: string }>(
      `select id from ops.approval_request
        where kind = 'flag_flip' and starts_with(subject, $1) and status in ('pending', 'awaiting_second_approval') and expires_at > $2
        order by created_at limit 1`,
      [await this.fromState(key, value, db), now],
    );
    return r.rows[0] ? this.approvals.get(r.rows[0].id, db) : undefined;
  }

  /**
   * A flip's approval subject names the state being changed (its last flip, or the registry default) and
   * the day: a duplicate proposal from the same state finds the pending one (`waiting`, on any day until it
   * expires), and every flip after a change is a fresh request. Keyed on the day alone, an on → off → on day handed the second "on" the morning's
   * already-approved request, and one admin flipped the flag.
   */
  private async subject(key: string, value: boolean, now: Date, db: SqlClient = this.db): Promise<string> {
    return `${await this.fromState(key, value, db)}${now.toISOString().slice(0, 10)}`;
  }

  /** The part of a subject that names the flip and the state it starts from; the day follows it. */
  private async fromState(key: string, value: boolean, db: SqlClient): Promise<string> {
    const since = (await db.query<{ changed_at: string | Date }>('select changed_at from ops.flag_state where key = $1', [key])).rows[0]?.changed_at;
    return `${key}:${value}:${since ? new Date(since).toISOString() : 'default'}:`;
  }

  /** Flags held off by an approved flip that carried an incident, with when the switch happened. */
  async incidents(): Promise<Incident[]> {
    const r = await this.db.query<{ key: string; changed_at: string | Date; payload: { incident?: { title: string; body: string } } }>(
      `select s.key, s.changed_at, r.payload from ops.flag_state s join ops.approval_request r on r.id = s.approval_id where s.value = false`,
    );
    return r.rows.filter((x) => x.payload.incident).map((x) => ({ key: x.key, title: x.payload.incident!.title, body: x.payload.incident!.body, since: new Date(x.changed_at).toISOString() }));
  }

  /**
   * Step 2: a second, distinct admin approves; the flip happens only then. The decision, the state and its audit entry are one
   * transaction. Lock order: the request's row, the flag's lock, the audit chain.
   */
  async approve(requestId: string, by: { partyId: string; role: string }, now: Date) {
    const pre = isUuidShape(requestId) ? await this.approvals.get(requestId) : undefined;
    if (!pre || pre.kind !== 'flag_flip') throw new DomainError('NOT_FOUND', 'Approval request not found');
    await this.refuseExpired(pre, now);
    return this.db.transaction(async (tx) => {
      const req = await this.approvals.decide(requestId, by, 'approve', now, { expectedKind: 'flag_flip', tx });
      if (req.status === 'approved') await this.flip(tx, req, by, now);
      return req;
    });
  }

  /** A request past its time is marked expired on the service's own connection, so the mark stays when the refusal is answered. */
  private async refuseExpired(req: ApprovalRequest, now: Date): Promise<void> {
    if ((req.status === 'pending' || req.status === 'awaiting_second_approval') && Date.parse(req.expiresAt) <= now.getTime()) {
      await this.approvals.expire(req.id, now);
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'Request expired');
    }
  }

  /** Applies a request whose approval was completed on `tx`. A refusal here rolls that decision back, so the request stays open. */
  private async flip(tx: SqlClient, req: ApprovalRequest, by: { partyId: string; role: string }, now: Date): Promise<void> {
    const txDb: Database = { query: tx.query, transaction: async (fn) => fn(tx) };
    const { key, from, to, reason } = req.payload as { key: string; from: boolean; to: boolean; reason: string };
    this.assertCanTurnOn(key, to);
    await lockFlag(tx, key);
    // The request holds for the state it was made from: the value, and the last change its subject names.
    const before = await this.isOn(key, { db: tx });
    if (before !== from || !req.subject.startsWith(await this.fromState(key, to, tx))) throw new DomainError('IDEMPOTENCY_CONFLICT', `Flag ${key} has changed since this request was made; propose the change again`);
    const entry = await this.audit.record({ actorId: by.partyId, actorRole: by.role, action: 'flag.flip', subject: key, reason, before: { value: before }, after: { value: to }, payload: { approvalId: req.id } }, now, txDb);
    await tx.query(
      `insert into ops.flag_state (key, value, changed_at, approval_id, audit_id) values ($1, $2, $3, $4, $5)
       on conflict (key) do update set value = excluded.value, changed_at = excluded.changed_at, approval_id = excluded.approval_id, audit_id = excluded.audit_id`,
      [key, to, now, req.id, entry.id],
    );
  }
}
