// Feature flags (T-0905, REQ-ADM-002, ADR-005 shape): config/flags.json is the registry;
// ops.flag_state holds environment overrides. Flipping a money flag (or any flag, in prod) needs
// an approved two-person request; the approval that completes it, the state and the audit entry are
// one transaction (T-1990). Unknown flag → off. Reads are cached per request, not across requests. A flip to off
// may carry an incident (T-0911): member-facing copy that GET /status shows while the kill switch holds.
// The sign-offs of a flag's switch-on checklist are rows of ops.flag_gate_signoff (T-2294): the state of a gate is its latest row, and only
// rows after the flag's last change count. "Latest" and "after" are the order of the audit chain, never a clock.
// A flip to on needs every gate of the flag signed off, at the proposal and again in the transaction that applies it (T-2295).
import { DomainError, GATE_OUTCOMES, gatesFor, gateSigned, isMoneyFlag, isUuidShape, uuidv7, type GateOutcome } from '@zuz/domain';
import type { Database, SqlClient } from '../db.ts';
import { ownApprovalNote } from '../approvals/own-approval.ts';
import type { ApprovalRequest, ApprovalService } from '../approvals/service.ts';
import { hashState, type AuditService } from '../audit/service.ts';
import type { Market, ProviderRegistry } from '@zuz/ports';
import { loadRegistry, type FeatureFlags } from '../billing/capabilities.ts';
import { iso } from '../dates.ts';
import { findByClaim, getMarker, putMarker } from '../ops/workflow-marker.ts';
import { assertAuthNotSimulated, assertNoLiveFlagOnSimulator, PORT_FLAGS, simulatorFlagViolations, type SimulatorFlagViolation } from '../config.ts';

export { isMoneyFlag, MONEY_FLAG } from '@zuz/domain';

/** Member-facing copy on a kill-switch flip, plain text, shown by GET /status while the flag stays off. */
export interface Incident {
  key: string;
  title: string;
  body: string;
  since: string;
}
export const INCIDENT_TITLE_MAX = 80;
export const INCIDENT_BODY_MAX = 280;

/** Trimmed text of 1 to `max` characters with no control characters. */
function plainText(v: unknown, max: number, name: string): string {
  if (typeof v !== 'string') throw new DomainError('VALIDATION_FAILED', `${name} is required`);
  const s = v.trim();
  // eslint-disable-next-line no-control-regex
  if (!s || s.length > max || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(s)) throw new DomainError('VALIDATION_FAILED', `${name} must be 1 to ${max} characters of plain text`);
  return s;
}

/** Validates incident copy: only on a switch-off, both parts present and short, no control characters. */
export function parseIncident(value: boolean, raw: unknown): { title: string; body: string } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (value) throw new DomainError('VALIDATION_FAILED', 'An incident goes with switching a flag off');
  const r = raw as { title?: unknown; body?: unknown };
  return { title: plainText(r.title, INCIDENT_TITLE_MAX, 'incident.title'), body: plainText(r.body, INCIDENT_BODY_MAX, 'incident.body') };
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

export const GATE_NOTE_MAX = 500;
/** `ops.workflow_marker`: the claim is the key's hash, the subject the sign-off it made, the value the hash of the request. */
const SIGNOFF_KIND = 'flag_gate_signoff';

/** A sign-off of one gate. The note is staff text: shown as text, never followed. */
export interface GateSignoff {
  gate: string;
  outcome: GateOutcome;
  /** Where the evidence is. */
  note: string;
  /** The name of the person who signed. */
  by: string;
  at: string;
}
interface SignoffRow {
  flag_key: string;
  gate_id: string;
  outcome: GateOutcome;
  note: string;
  display_name: string;
  signed_at: string | Date;
}
const signoffOf = (r: SignoffRow): GateSignoff => ({ gate: r.gate_id, outcome: r.outcome, note: r.note, by: r.display_name, at: iso(r.signed_at) });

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

/** The deployments (`APP_ENV`) where the checklist is information only (T-2295). In every other, and where none is stated, it holds. */
const CHECKLIST_INFORMATIONAL_IN: ReadonlySet<string | undefined> = new Set(['local', 'test', 'preview', 'staging']);

/** One change of a flag at a time, held to the end of the transaction. An advisory lock, as a flag at its registry default has no row to lock. */
const lockFlag = (tx: SqlClient, key: string) => tx.query(`select pg_advisory_xact_lock(hashtextextended('flag-state:' || $1, 0))`, [key]);

export class FlagService implements FeatureFlags {
  private readonly registry = new Map(loadRegistry().map((r) => [r.key, r]));

  private readonly db: Database;
  private readonly approvals: ApprovalService;
  private readonly audit: AuditService;
  /** The deployment as stated (T-2295), `undefined` where it is not: never a default here or at a caller, so that the checklist then holds. */
  private readonly appEnv: string | undefined;
  constructor(
    db: Database,
    approvals: ApprovalService,
    audit: AuditService,
    appEnv: string | undefined,
    canTurnOn?: (key: string) => string | undefined,
  ) {
    this.db = db;
    this.approvals = approvals;
    this.audit = audit;
    this.appEnv = appEnv;
    this.canTurnOn = canTurnOn;
  }

  /** In prod: the reason a flag may not go on (its port is a simulator), or undefined (T-0043). */
  private readonly canTurnOn: ((key: string) => string | undefined) | undefined;
  private assertCanTurnOn(key: string, value: boolean): void {
    const why = value ? this.canTurnOn?.(key) : undefined;
    if (why) throw new DomainError('VALIDATION_FAILED', why);
  }

  /**
   * Refuses a flip to on while a gate of the flag has no current sign-off, naming those gates (T-2295). The sign-offs are read on `tx`:
   * where the flip is applied that is after the flag's lock, so a withdrawal either is seen here or waits for the flip.
   */
  private async assertGatesSigned(tx: SqlClient, key: string, value: boolean): Promise<void> {
    if (!value || CHECKLIST_INFORMATIONAL_IN.has(this.appEnv)) return;
    const current = (await this.signoffs({ db: tx, key })).get(key) ?? [];
    const missingGates = gatesFor(key).filter((g) => !current.some((s) => s.gate === g.id && gateSigned(g.id, s.outcome))).map((g) => g.id);
    if (missingGates.length) throw new DomainError('VALIDATION_FAILED', `Flag ${key} cannot go on: its checklist is not signed off (${missingGates.join(', ')})`, { missingGates });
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
      await this.assertGatesSigned(tx, key, value);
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

  /**
   * Signs a gate of a flag's checklist, or withdraws its sign-off: the row, its audit entry and the key are one transaction. A repeat of the
   * key answers the row it made; another request under it is a conflict. Lock order: the key, the flag's lock, the audit chain.
   */
  async signGate(key: string, input: { gate?: unknown; outcome?: unknown; note?: unknown }, by: { partyId: string; role: string }, idempotencyKey: string, now: Date): Promise<GateSignoff> {
    if (!this.registry.has(key)) throw new DomainError('NOT_FOUND', `Unknown flag ${key}; flags live only in config/flags.json`);
    if (by.role !== 'admin') throw new DomainError('FORBIDDEN', 'Only admins sign off a gate');
    const gate = gatesFor(key).find((g) => g.id === input.gate)?.id;
    if (!gate) throw new DomainError('VALIDATION_FAILED', `gate must be one of ${gatesFor(key).map((g) => g.id).join(', ')}`);
    const outcome = GATE_OUTCOMES.find((o) => o === input.outcome);
    if (!outcome) throw new DomainError('VALIDATION_FAILED', `outcome must be one of ${GATE_OUTCOMES.join(', ')}`);
    if (outcome !== 'withdrawn' && !gateSigned(gate, outcome)) throw new DomainError('VALIDATION_FAILED', `Gate ${gate} applies to every flag`);
    const note = plainText(input.note, GATE_NOTE_MAX, 'note');
    return this.db.transaction(async (tx) => {
      const id = uuidv7(now);
      const claim = hashState(idempotencyKey);
      const value = hashState([key, gate, outcome, note, by.partyId]);
      if (!(await putMarker(tx, { kind: SIGNOFF_KIND, subjectId: id, value, claim }))) {
        const first = await findByClaim(tx, SIGNOFF_KIND, claim);
        if (first === undefined || (await getMarker(tx, SIGNOFF_KIND, first)) !== value) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key made a different sign-off');
        return this.signoff(tx, first);
      }
      await lockFlag(tx, key);
      const txDb: Database = { query: tx.query, transaction: async (fn) => fn(tx) };
      const entry = await this.audit.record({ actorId: by.partyId, actorRole: by.role, action: 'flag.gate', subject: key, reason: note, payload: { gate, outcome, signoffId: id } }, now, txDb);
      await tx.query('insert into ops.flag_gate_signoff (id, flag_key, gate_id, outcome, note, signed_by, signed_at, audit_id) values ($1, $2, $3, $4, $5, $6, $7, $8)', [id, key, gate, outcome, note, by.partyId, now, entry.id]);
      return this.signoff(tx, id);
    });
  }

  private async signoff(tx: SqlClient, id: string): Promise<GateSignoff> {
    const r = await tx.query<SignoffRow>('select s.*, a.display_name from ops.flag_gate_signoff s join identity.staff_account a on a.id = s.signed_by where s.id = $1', [id]);
    return signoffOf(r.rows[0]!);
  }

  /** By flag key: the latest row of each gate since the flag's last change. A gate with no such row is absent; a withdrawn one says so. `key`: that flag alone. */
  async signoffs(o: { db?: SqlClient; key?: string } = {}): Promise<Map<string, GateSignoff[]>> {
    const r = await (o.db ?? this.db).query<SignoffRow>(
      `select distinct on (s.flag_key, s.gate_id) s.*, a.display_name
         from ops.flag_gate_signoff s
         join audit.entry e on e.id = s.audit_id
         join identity.staff_account a on a.id = s.signed_by
         left join ops.flag_state f on f.key = s.flag_key
         left join audit.entry c on c.id = f.audit_id
        where (f.key is null or e.seq > c.seq) and ($1::text is null or s.flag_key = $1)
        order by s.flag_key, s.gate_id, e.seq desc`,
      [o.key ?? null],
    );
    const by = new Map<string, GateSignoff[]>();
    for (const row of r.rows) by.set(row.flag_key, [...(by.get(row.flag_key) ?? []), signoffOf(row)]);
    return by;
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
    await this.assertGatesSigned(tx, key, to);
    const entry = await this.audit.record({ actorId: by.partyId, actorRole: by.role, action: 'flag.flip', subject: key, reason, before: { value: before }, after: { value: to }, payload: { approvalId: req.id, ...ownApprovalNote(req.requestedBy, by) } }, now, txDb);
    await tx.query(
      `insert into ops.flag_state (key, value, changed_at, approval_id, audit_id) values ($1, $2, $3, $4, $5)
       on conflict (key) do update set value = excluded.value, changed_at = excluded.changed_at, approval_id = excluded.approval_id, audit_id = excluded.audit_id`,
      [key, to, now, req.id, entry.id],
    );
  }
}
