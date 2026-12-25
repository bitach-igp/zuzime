// The in-house events adapter's records in Postgres (REQ-NOT-002, T-1823); signing secrets are kept elsewhere. Attempts are
// insert-only: a claim's row is `pending`, and its outcome is a second row under the same number and attempt id. A claim that was
// handed back made no request: its outcome row is `pending` too, which nothing else writes, and the list leaves its number out.
//
// Lock order: a claim, an outcome and a hand-back lock the delivery and only read the endpoint; a deletion locks the endpoint and then
// its deliveries. Whoever holds a delivery never waits for the endpoint, so none of them can deadlock with a deletion.
import { randomUUID } from 'node:crypto';
import { ENDPOINT_SHARE, type ClaimedDelivery, type ClaimRef, type Ladder, type NewAttempt, type StoredEndpoint, type StoredMessage, type WebhookStore } from '@zuz/adapters';
import type { AttemptStatus, DeliveryAttempt, EventsTx, OutboundEventType } from '@zuz/ports';
import type { Database, SqlClient } from '../db.ts';

interface AttemptRow {
  attempt_id: string;
  message_id: string;
  endpoint_id: string;
  attempt_number: number;
  status: AttemptStatus;
  response_status: number | null;
  at: string | Date;
  next_retry_at: string | Date | null;
}

interface DueRow {
  message_id: string;
  endpoint_id: string;
  position: number;
  give_up_at: string | Date | null;
  body: string;
  created_at: string | Date;
}

const COLUMNS = 'attempt_id, message_id, endpoint_id, attempt_number, status, response_status, at, next_retry_at';
const NEXT_NUMBER = '(select coalesce(max(attempt_number), 0) + 1 from notify.webhook_attempt where message_id = $1 and endpoint_id = $2)';
const DUE_COLUMNS = 'd.message_id, d.endpoint_id, d.position, d.give_up_at, m.body, m.created_at';
/** Whether the attempt row `r` is the outcome of a hand-back. */
const handBack = (r: string) => `${r}.kind = 'outcome' and ${r}.status = 'pending'`;
const iso = (t: string | Date): string => new Date(t).toISOString();

const attemptOf = (r: AttemptRow): DeliveryAttempt => ({
  attemptId: r.attempt_id,
  messageId: r.message_id,
  endpointId: r.endpoint_id,
  attemptNumber: r.attempt_number,
  status: r.status,
  at: iso(r.at),
  ...(r.response_status === null ? {} : { responseStatus: r.response_status }),
  ...(r.next_retry_at === null ? {} : { nextRetryAt: iso(r.next_retry_at) }),
});

/** Held to the end of the transaction by whoever takes the next number of a message and endpoint; read it in a later statement. */
const lockNumbers = (tx: SqlClient, messageId: string, endpointId: string) => tx.query(`select pg_advisory_xact_lock(hashtextextended('webhook-attempt:' || $1::text, 0))`, [JSON.stringify([messageId, endpointId])]);

export interface PostgresWebhookStoreOptions {
  /** Called once for each delivery a claim sets aside, after the batch commits, with the SQLSTATE or else the error's class. */
  onClaimFailed?: (errorClass: string) => void;
}

export const errorClassOf = (e: unknown): string => {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
  return e instanceof Error ? e.name : typeof e;
};

/** An error class as a log line takes it: a SQLSTATE in two parts (`23-505`), because the logger masks a run of four digits. */
export const loggedClass = (errorClass: string): string => errorClass.replace(/^([0-9A-Z]{2})([0-9A-Z]{3})$/, '$1-$2');

export class PostgresWebhookStore implements WebhookStore {
  private readonly db: Database;
  private readonly options: PostgresWebhookStoreOptions;
  constructor(db: Database, options: PostgresWebhookStoreOptions = {}) {
    this.db = db;
    this.options = options;
  }

  async addEndpoint(e: StoredEndpoint): Promise<StoredEndpoint> {
    await this.db.query('insert into notify.webhook_endpoint (endpoint_id, institution_id, url, event_types, active) values ($1, $2, $3, $4, $5) on conflict (endpoint_id) do nothing', [e.endpointId, e.institutionId, e.url, [...e.eventTypes], e.active]);
    return (await this.endpoint(e.endpointId))!;
  }

  async endpoint(endpointId: string): Promise<StoredEndpoint | undefined> {
    const r = await this.db.query<{ institution_id: string; url: string; event_types: OutboundEventType[]; active: boolean }>('select institution_id, url, event_types, active from notify.webhook_endpoint where endpoint_id = $1', [endpointId]);
    const e = r.rows[0];
    return e && { endpointId, institutionId: e.institution_id, url: e.url, eventTypes: e.event_types, active: e.active };
  }

  async deactivateEndpoint(endpointId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if ((await tx.query('update notify.webhook_endpoint set active = false where endpoint_id = $1', [endpointId])).rowCount === 0) return false;
      // Every delivery that has not ended, also one with no next time: a claim's writer that holds it may be giving it one, and is waited for.
      await tx.query(`update notify.webhook_delivery set next_attempt_at = null where endpoint_id = $1 and status in ('pending', 'failed')`, [endpointId]);
      return true;
    });
  }

  /** One statement, so the message and its deliveries are written together with or without a caller's transaction. */
  async addMessage(m: StoredMessage, tx?: EventsTx): Promise<void> {
    await (tx ?? this.db).query(
      `with added as (
         insert into notify.webhook_message (message_id, key, institution_id, event_type, body, created_at) values ($1, $2, $3, $4, $5, $6)
         on conflict do nothing returning message_id, institution_id, event_type, created_at)
       insert into notify.webhook_delivery (message_id, endpoint_id, status, position, next_attempt_at)
       select a.message_id, e.endpoint_id, 'pending', 0, a.created_at
         from added a join notify.webhook_endpoint e on e.institution_id = a.institution_id and e.active and a.event_type = any (e.event_types)`,
      [m.messageId, m.key, m.institutionId, m.type, m.body, m.createdAt],
    );
  }

  async message(messageId: string): Promise<StoredMessage | undefined> {
    const r = await this.db.query<{ key: string; institution_id: string; event_type: OutboundEventType; body: string; created_at: string | Date }>('select key, institution_id, event_type, body, created_at from notify.webhook_message where message_id = $1', [messageId]);
    const m = r.rows[0];
    return m && { messageId, key: m.key, institutionId: m.institution_id, type: m.event_type, body: m.body, createdAt: iso(m.created_at) };
  }

  /** One transaction for the batch, with a savepoint for each delivery. */
  async claimDue(limit: number, now: Date, ladder: Ladder): Promise<ClaimedDelivery[]> {
    const failed: string[] = [];
    const taken = await this.db.transaction(async (tx) => {
      const claimed: ClaimedDelivery[] = [];
      for (const row of await this.lockDue(tx, limit, now)) {
        await tx.query('savepoint webhook_claim');
        try {
          claimed.push(await this.claim(tx, row, now, ladder));
          await tx.query('release savepoint webhook_claim');
        } catch (e) {
          failed.push(errorClassOf(e));
          await tx.query('rollback to savepoint webhook_claim');
          // Set aside for one lease at the same place on the ladder, so it takes no slot from the next batches until then.
          await tx.query('update notify.webhook_delivery set next_attempt_at = $3 where message_id = $1 and endpoint_id = $2', [row.message_id, row.endpoint_id, new Date(now.getTime() + ladder.leaseMs).toISOString()]);
        }
      }
      return claimed;
    });
    for (const errorClass of failed) {
      try {
        this.options.onClaimFailed?.(errorClass);
      } catch {
        // The batch is committed: its caller gets it whatever the listener does.
      }
    }
    return taken;
  }

  /**
   * Locks and answers what one claim takes, passing over what another caller holds, so each endpoint's share is counted
   * from what is free. The shares lock each endpoint's own, also those the limit then leaves out, until the batch commits.
   */
  private async lockDue(tx: SqlClient, limit: number, now: Date): Promise<DueRow[]> {
    const { rows: share } = await tx.query<DueRow>(
      `select ${DUE_COLUMNS}, row_number() over (partition by d.endpoint_id order by d.next_attempt_at, d.message_id) as turn
         from notify.webhook_endpoint e
        cross join lateral (
          select w.message_id, w.endpoint_id, w.position, w.give_up_at, w.next_attempt_at from notify.webhook_delivery w
           where w.endpoint_id = e.endpoint_id and w.next_attempt_at <= $1
           order by w.next_attempt_at, w.message_id
           limit $3
           for update skip locked) d
         join notify.webhook_message m on m.message_id = d.message_id
        where e.active
        order by turn, d.next_attempt_at, d.message_id, d.endpoint_id
        limit $2`,
      [now.toISOString(), limit, Math.min(limit, ENDPOINT_SHARE)],
    );
    if (share.length >= limit) return share;
    const { rows: over } = await tx.query<DueRow>(
      `select ${DUE_COLUMNS}
         from notify.webhook_delivery d
         join notify.webhook_endpoint e on e.endpoint_id = d.endpoint_id and e.active
         join notify.webhook_message m on m.message_id = d.message_id
        where d.next_attempt_at <= $1
          and not exists (select 1 from unnest($3::text[], $4::text[]) as s(message_id, endpoint_id) where s.message_id = d.message_id and s.endpoint_id = d.endpoint_id)
        order by d.next_attempt_at, d.message_id, d.endpoint_id
        limit $2
        for update of d skip locked`,
      [now.toISOString(), limit - share.length, share.map((r) => r.message_id), share.map((r) => r.endpoint_id)],
    );
    return [...share, ...over];
  }

  private async claim(tx: SqlClient, row: DueRow, now: Date, ladder: Ladder): Promise<ClaimedDelivery> {
    const at = now.getTime();
    const position = row.position + 1;
    const giveUpAt = row.give_up_at === null ? new Date(at + ladder.giveUpAfterMs).toISOString() : iso(row.give_up_at);
    const wait = ladder.retryAfterMs[position - 1];
    const next = wait !== undefined && at + ladder.leaseMs + wait < Date.parse(giveUpAt) ? new Date(at + ladder.leaseMs + wait).toISOString() : null;
    const attemptId = `att_${randomUUID()}`;
    await lockNumbers(tx, row.message_id, row.endpoint_id);
    // The hand-backs since the last claim that was not one.
    const before = await tx.query<{ n: number }>(
      `select count(*)::int as n from notify.webhook_attempt o
        where o.message_id = $1 and o.endpoint_id = $2 and ${handBack('o')}
          and o.attempt_number > coalesce((
            select max(c.attempt_number) from notify.webhook_attempt c
             where c.message_id = $1 and c.endpoint_id = $2 and c.kind = 'claim'
               and not exists (select 1 from notify.webhook_attempt h where h.message_id = $1 and h.endpoint_id = $2 and h.attempt_number = c.attempt_number and ${handBack('h')})), 0)`,
      [row.message_id, row.endpoint_id],
    );
    await tx.query(
      `insert into notify.webhook_attempt (message_id, endpoint_id, attempt_number, kind, position, attempt_id, status, at)
       values ($1, $2, ${NEXT_NUMBER}, 'claim', $3, $4, 'pending', $5)`,
      [row.message_id, row.endpoint_id, position, attemptId, now.toISOString()],
    );
    await tx.query(`update notify.webhook_delivery set status = 'pending', position = $3, next_attempt_at = $4, give_up_at = $5 where message_id = $1 and endpoint_id = $2`, [row.message_id, row.endpoint_id, position, next, giveUpAt]);
    return { messageId: row.message_id, endpointId: row.endpoint_id, attemptId, position, giveUpAt, body: row.body, messageCreatedAt: iso(row.created_at), handedBack: before.rows[0]!.n };
  }

  async recordDelivery(claim: ClaimRef, attempt: NewAttempt): Promise<DeliveryAttempt | undefined> {
    return this.db.transaction(async (tx) => {
      const kept = await this.writeOutcome(tx, claim, attempt);
      if (!kept) return undefined;
      await tx.query(
        `update notify.webhook_delivery d set status = $3, next_attempt_at = (select $4::timestamptz from notify.webhook_endpoint e where e.endpoint_id = d.endpoint_id and e.active)
          where message_id = $1 and endpoint_id = $2`,
        [claim.messageId, claim.endpointId, attempt.status, attempt.status === 'failed' ? (attempt.nextRetryAt ?? null) : null],
      );
      return attemptOf(kept);
    });
  }

  async giveBack(claim: ClaimRef, dueAt: Date): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await this.writeOutcome(tx, claim, { status: 'pending', nextRetryAt: dueAt.toISOString() }, 'and exists (select 1 from notify.webhook_endpoint e where e.endpoint_id = $2 and e.active)'))) return false;
      await tx.query(
        `update notify.webhook_delivery set position = position - 1, next_attempt_at = $3, give_up_at = case when position > 1 then give_up_at end
          where message_id = $1 and endpoint_id = $2`,
        [claim.messageId, claim.endpointId, dueAt.toISOString()],
      );
      return true;
    });
  }

  /**
   * The claim's outcome row, only while the claim is the delivery's latest and has none. Locks the delivery to the end of the
   * transaction, which keeps a later claim out until the outcome and the move are both written.
   */
  private async writeOutcome(tx: SqlClient, claim: ClaimRef, o: Pick<NewAttempt, 'status' | 'responseStatus' | 'nextRetryAt'> & { at?: string }, onlyIf = ''): Promise<AttemptRow | undefined> {
    // A statement of its own: the next one then reads what whoever held the lock has committed.
    await tx.query('select 1 from notify.webhook_delivery where message_id = $1 and endpoint_id = $2 for update', [claim.messageId, claim.endpointId]);
    const r = await tx.query<AttemptRow>(
      `insert into notify.webhook_attempt (message_id, endpoint_id, attempt_number, kind, attempt_id, status, response_status, at, next_retry_at)
       select message_id, endpoint_id, attempt_number, 'outcome', attempt_id, $4::notify.webhook_status, $5::int, coalesce($6::timestamptz, at), $7::timestamptz
         from notify.webhook_attempt
        where message_id = $1 and endpoint_id = $2 and kind = 'claim' and attempt_id = $3
          and attempt_number = (select max(attempt_number) from notify.webhook_attempt where message_id = $1 and endpoint_id = $2 and kind = 'claim') ${onlyIf}
       on conflict (message_id, endpoint_id, attempt_number, kind) do nothing
       returning ${COLUMNS}`,
      [claim.messageId, claim.endpointId, claim.attemptId, o.status, o.responseStatus ?? null, o.at ?? null, o.nextRetryAt ?? null],
    );
    return r.rows[0];
  }

  async replayed(key: string): Promise<DeliveryAttempt | undefined> {
    return this.byReplayKey(this.db, key);
  }

  async recordReplay(key: string, a: NewAttempt): Promise<DeliveryAttempt> {
    return this.db.transaction(async (tx) => {
      await lockNumbers(tx, a.messageId, a.endpointId);
      await tx.query(
        `insert into notify.webhook_attempt (message_id, endpoint_id, attempt_number, kind, attempt_id, status, response_status, at, next_retry_at, replay_key)
         values ($1, $2, ${NEXT_NUMBER}, 'outcome', $3, $4, $5, $6, $7, $8)
         on conflict (replay_key) do nothing`,
        [a.messageId, a.endpointId, a.attemptId, a.status, a.responseStatus ?? null, a.at, a.nextRetryAt ?? null, key],
      );
      return (await this.byReplayKey(tx, key))!;
    });
  }

  async attempts(messageId: string): Promise<DeliveryAttempt[]> {
    const r = await this.db.query<AttemptRow>(
      `select ${COLUMNS} from notify.webhook_attempt a
        where message_id = $1
          and not exists (select 1 from notify.webhook_attempt h where h.message_id = a.message_id and h.endpoint_id = a.endpoint_id and h.attempt_number = a.attempt_number and h.kind = 'outcome' and h.status = 'pending')
        order by id`,
      [messageId],
    );
    // An outcome comes after its claim: it takes the claim's place in the list.
    const listed = new Map(r.rows.map((row) => [`${row.attempt_number} ${row.endpoint_id}`, attemptOf(row)]));
    return [...listed.values()];
  }

  private async byReplayKey(db: SqlClient, key: string): Promise<DeliveryAttempt | undefined> {
    const r = await db.query<AttemptRow>(`select ${COLUMNS} from notify.webhook_attempt where replay_key = $1`, [key]);
    return r.rows[0] && attemptOf(r.rows[0]);
  }
}
