// T-1857 (REQ-MKT-001): a member's help cases. `ops.help_case` says whose a case is; the partner keeps the messages, read through the
// ConciergePort each time. A member's words are personal data: they go to the port and back to the member, never to a row, log line,
// audit entry or error. The partner's text is untrusted data: length-capped, never interpreted.
import { createHash } from 'node:crypto';
import { DomainError, uuidv7 } from '@zuz/domain';
import { ConciergeError, type ConciergeCase, type ConciergePort, type Market } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { linkRef, refOf } from '../ops/external-ref.ts';

const FLAG = 'concierge.partner';
const REF = 'help_case';
const KINDS = ['help', 'lost_card', 'travel'] as const;
const MAX_OPEN = 3;
const MAX_MESSAGES_PER_HOUR = 20;
const MAX_MESSAGE = 500;
const MAX_PARTNER_TEXT = 2_000;
const HOUR_MS = 3_600_000;
/** How long a case still `opening` holds one of the member's places; `open` and `in_progress` always do. */
const OPENING_COUNTS_MS = 10 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type HelpKind = (typeof KINDS)[number];
export type HelpState = 'opening' | ConciergeCase['status'];
export interface HelpCase {
  caseId: string;
  kind: HelpKind;
  status: HelpState;
  openedAt: string;
  updatedAt: string;
}
export interface HelpMessage {
  from: 'member' | 'partner';
  text: string;
  at: string;
}
export interface HelpCasesDeps {
  db: Database;
  port: ConciergePort;
  provider: string;
  market: Market;
  flags: Pick<FeatureFlags, 'isOn'>;
  clock: () => Date;
}

interface Row {
  id: string;
  kind: HelpKind;
  provider: string;
  state: HelpState;
  request_hash: string;
  opened_at: Date | string;
  updated_at: Date | string;
}
const COLUMNS = 'id, kind, provider, state, request_hash, opened_at, updated_at';

const view = (r: Row): HelpCase => ({ caseId: r.id, kind: r.kind, status: r.state, openedAt: new Date(r.opened_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString() });
const hashOf = (...parts: string[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/** The message as it is sent: control and format characters out, trimmed, 1 to 500 characters, a card number (13 digits or more) down to its last 4. */
function cleanMessage(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim() : '';
  const length = [...text].length;
  if (length < 1 || length > MAX_MESSAGE) throw new DomainError('VALIDATION_FAILED', `A message is 1 to ${MAX_MESSAGE} characters`);
  return text.replace(/\d(?:[\s._\-\u2010-\u2015]{0,3}\d){12,}/g, (run) => `****${run.replace(/\D/g, '').slice(-4)}`);
}

/** Any failure of the partner answers with fixed copy: its own message may repeat what was sent. */
async function partner<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof ConciergeError && e.code === 'CASE_CLOSED') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This case is closed');
    throw new DomainError('PROVIDER_UNAVAILABLE', 'The help service is not available; try again');
  }
}

export class HelpCases {
  private readonly d: HelpCasesDeps;
  constructor(deps: HelpCasesDeps) {
    this.d = deps;
  }

  /** Row first (`opening`), then the partner under the row id, then its case id and `open`. The same key finishes a case left in `opening`. */
  async open(member: string, input: { kind: string; message: unknown }, key: string): Promise<HelpCase> {
    await this.requireOn(member);
    const kind = KINDS.find((k) => k === input.kind);
    if (!kind) throw new DomainError('VALIDATION_FAILED', 'Unknown kind of case');
    const summary = cleanMessage(input.message);
    const hash = hashOf(kind, summary);
    const before = await this.byKey(this.d.db, member, key);
    if (!before || before.state === 'opening') await this.refreshAtLimit(member, before?.id);

    const row = await this.locked(member, async (tx) => {
      const prior = await this.byKey(tx, member, key);
      if (prior) {
        if (prior.request_hash !== hash) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for a different case');
        if (prior.state !== 'opening') return prior;
      }
      // A new case, or one still opening: the member's OTHER counted cases leave room for it.
      if ((await this.counted(tx, member, prior?.id)) >= MAX_OPEN) throw new DomainError('LIMIT_EXCEEDED', `At most ${MAX_OPEN} open cases`);
      if (prior) {
        // It holds its place again while the partner is asked, so nothing opened meanwhile takes it.
        await tx.query('update ops.help_case set updated_at = $2 where id = $1', [prior.id, this.d.clock()]);
        return prior;
      }
      const now = this.d.clock();
      const created = await tx.query<Row>(
        `insert into ops.help_case (id, member_party_id, market, kind, provider, state, idempotency_key, request_hash, opened_at, updated_at)
         values ($1, $2, $3, $4, $5, 'opening', $6, $7, $8, $8) returning ${COLUMNS}`,
        [uuidv7(now), member, this.d.market, kind, this.d.provider, key, hash, now],
      );
      return created.rows[0]!;
    });
    if (row.state !== 'opening') return view(row);

    const locale = await this.language(member);
    const opened = await partner(() => this.d.port.openCase({ kind, memberId: member, summary, locale }, row.id));
    await linkRef(this.d.db, { entityType: REF, entityId: row.id, provider: row.provider, externalId: opened.caseId });
    await this.d.db.query(`update ops.help_case set state = 'open', updated_at = $2 where id = $1 and state = 'opening'`, [row.id, this.d.clock()]);
    return view(await this.own(member, row.id));
  }

  async list(member: string): Promise<HelpCase[]> {
    const r = await this.d.db.query<Row>(`select ${COLUMNS} from ops.help_case where member_party_id = $1 order by opened_at desc, id desc`, [member]);
    return r.rows.map(view);
  }

  async get(member: string, caseId: string): Promise<HelpCase & { messages: HelpMessage[] }> {
    const row = await this.own(member, caseId);
    if (row.state === 'opening') return { ...view(row), messages: [] };
    const found = await this.sync(row);
    const messages = found.messages.map((m) => ({ from: m.from, text: m.text.slice(0, MAX_PARTNER_TEXT), at: m.at }));
    return { ...view(await this.own(member, caseId)), messages };
  }

  /** An accepted key is marked in `ops.workflow_marker` (hashes only), which is also what the hourly limit counts. */
  async addMessage(member: string, caseId: string, message: unknown, key: string): Promise<HelpMessage> {
    await this.requireOn(member);
    const row = await this.own(member, caseId);
    const text = cleanMessage(message);
    if (row.state === 'opening') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This case is not open yet');
    const { status } = await this.sync(row);
    if (status === 'resolved' || status === 'closed') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This case is closed');

    const claim = `${member}:${key}`;
    const value = hashOf(row.id, text);
    await this.locked(member, async (tx) => {
      const prior = await tx.query<{ value: string }>(`select value from ops.workflow_marker where kind = 'help_message' and claim = $1`, [claim]);
      if (prior.rows[0]) {
        if (prior.rows[0].value !== value) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for a different message');
        return;
      }
      const now = this.d.clock();
      const count = await tx.query<{ total: number; recent: number }>(
        `select count(*)::int as total, (count(*) filter (where created_at > $2))::int as recent from ops.workflow_marker where kind = 'help_message' and subject_id = $1`,
        [member, new Date(now.getTime() - HOUR_MS)],
      );
      const { total, recent } = count.rows[0]!;
      if (recent >= MAX_MESSAGES_PER_HOUR) throw new DomainError('LIMIT_EXCEEDED', `At most ${MAX_MESSAGES_PER_HOUR} messages an hour`);
      await tx.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, claim, created_at) values ('help_message', $1, $2, $3, $4, $5)`, [member, total, value, claim, now]);
    });

    const externalId = (await refOf(this.d.db, REF, row.id, row.provider))!;
    const sent = await partner(() => this.d.port.addMessage(externalId, text, `${row.id}:${key}`));
    await this.d.db.query('update ops.help_case set updated_at = $2 where id = $1', [row.id, this.d.clock()]);
    return { from: sent.from, text: sent.text, at: sent.at };
  }

  private async requireOn(member: string): Promise<void> {
    if (!(await this.d.flags.isOn(FLAG, { partyId: member }))) throw new DomainError('FEATURE_OFF', 'Help cases are not available');
  }

  /** One writer at a time per member: the key lookups and both limits are read and written under it. */
  private locked<T>(member: string, fn: (tx: SqlClient) => Promise<T>): Promise<T> {
    return this.d.db.transaction(async (tx) => {
      await tx.query(`select pg_advisory_xact_lock(hashtextextended('help-case:' || $1::text, 0))`, [member]);
      return fn(tx);
    });
  }

  private async byKey(db: SqlClient, member: string, key: string): Promise<Row | undefined> {
    return (await db.query<Row>(`select ${COLUMNS} from ops.help_case where member_party_id = $1 and idempotency_key = $2`, [member, key])).rows[0];
  }

  /** The member's cases that hold a place, `except` aside. An `opening` one does so for OPENING_COUNTS_MS after it was opened or last taken up. */
  private async counted(db: SqlClient, member: string, except?: string): Promise<number> {
    const r = await db.query<{ n: number }>(
      `select count(*)::int as n from ops.help_case where member_party_id = $1 and id is distinct from $2::uuid
         and (state in ('open', 'in_progress') or (state = 'opening' and greatest(opened_at, updated_at) > $3))`,
      [member, except ?? null, new Date(this.d.clock().getTime() - OPENING_COUNTS_MS)],
    );
    return r.rows[0]!.n;
  }

  /** At the limit, asks the partner about the open cases first: one it has resolved no longer counts, whether the member read it or not. */
  private async refreshAtLimit(member: string, except?: string): Promise<void> {
    if ((await this.counted(this.d.db, member, except)) < MAX_OPEN) return;
    const r = await this.d.db.query<Row>(`select ${COLUMNS} from ops.help_case where member_party_id = $1 and state in ('open', 'in_progress')`, [member]);
    for (const row of r.rows) await this.sync(row);
  }

  private async own(member: string, caseId: string): Promise<Row> {
    const row = UUID.test(caseId) ? (await this.d.db.query<Row>(`select ${COLUMNS} from ops.help_case where id = $1 and member_party_id = $2`, [caseId, member])).rows[0] : undefined;
    if (!row) throw new DomainError('NOT_FOUND', 'No such case');
    return row;
  }

  /** Reads the case from the partner and keeps its status on our row. */
  private async sync(row: Row) {
    const externalId = (await refOf(this.d.db, REF, row.id, row.provider))!;
    const found = await partner(() => this.d.port.getCase(externalId));
    await this.d.db.query('update ops.help_case set state = $2, updated_at = $3 where id = $1 and state <> $2', [row.id, found.status, this.d.clock()]);
    return found;
  }

  /** The language of the member's latest consent; 'en' before any. */
  private async language(member: string): Promise<'en' | 'he'> {
    const r = await this.d.db.query<{ locale: 'en' | 'he' }>('select locale from legal.consent where party_id = $1 order by accepted_at desc limit 1', [member]);
    return r.rows[0]?.locale ?? 'en';
  }
}
