import type { SqlClient } from '../db.ts';

// Our own workflow markers live in ops.workflow_marker, not in ops.external_ref (which holds vendor ids only).
// A marker is write-once: first writer wins on (kind, subject_id, seq) and on (kind, claim); club_app has no update. The table grants delete
// and a BEFORE DELETE trigger narrows it: a failed-owner marker (kind `subaccount_owner:{provider}`), which staff clear once the owner is
// fixed (T-0787, `clearMarker`), the SSO kinds once expired (T-1125) and the help message kinds after 12 months (T-2131).
// Values are party ids, keys, hashes and card control settings, never PII.

export interface MarkerPut {
  kind: string;
  subjectId: string;
  /** Defaults to 0; a marker per attempt uses the attempt number. */
  seq?: number;
  value: string;
  /** A key one subject may take once per kind (a lost-race key); omitted markers never collide on it. */
  claim?: string;
}

/**
 * Records the marker, first writer wins (on conflict do nothing). True iff a row was inserted. False means the (kind, subject, seq)
 * is already written OR the claim is taken by another subject; a caller that needs to tell which must follow up with getMarker.
 */
export async function putMarker(db: SqlClient, m: MarkerPut): Promise<boolean> {
  const r = await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, claim) values ($1, $2, $3, $4, $5) on conflict do nothing`, [m.kind, m.subjectId, m.seq ?? 0, m.value, m.claim ?? null]);
  return r.rowCount > 0;
}

/** The marker's value, if one is recorded. */
export async function getMarker(db: SqlClient, kind: string, subjectId: string, seq = 0): Promise<string | undefined> {
  const r = await db.query<{ value: string }>('select value from ops.workflow_marker where kind = $1 and subject_id = $2 and seq = $3', [kind, subjectId, seq]);
  return r.rows[0]?.value;
}

/** The recorded markers among these seqs, keyed by seq; a seq with no marker is absent. */
export async function getMarkers(db: SqlClient, kind: string, subjectId: string, seqs: readonly number[]): Promise<Map<number, string>> {
  if (seqs.length === 0) return new Map();
  const r = await db.query<{ seq: number; value: string }>('select seq, value from ops.workflow_marker where kind = $1 and subject_id = $2 and seq = any($3::int[])', [kind, subjectId, [...seqs]]);
  return new Map(r.rows.map((row) => [row.seq, row.value]));
}

/** The subject that holds this claim under this kind, if any. */
export async function findByClaim(db: SqlClient, kind: string, claim: string): Promise<string | undefined> {
  const r = await db.query<{ subject_id: string }>('select subject_id from ops.workflow_marker where kind = $1 and claim = $2', [kind, claim]);
  return r.rows[0]?.subject_id;
}

/** The only kind prefix that may be cleared (a failed-owner marker); the table's delete trigger enforces the same rule. */
export const CLEARABLE_KIND_PREFIX = 'subaccount_owner:';

/**
 * Deletes a failed-owner marker (T-0787). True iff a row was deleted; false when none exists (idempotent). Any other kind throws before the
 * database is touched: credit, lost-key, payee and purpose markers are write-once (and the table's trigger refuses them as well).
 */
export async function clearMarker(db: SqlClient, m: { kind: string; subjectId: string; seq?: number }): Promise<boolean> {
  if (!m.kind.startsWith(CLEARABLE_KIND_PREFIX)) throw new Error('clearMarker: only a failed-owner marker may be cleared');
  const r = await db.query('delete from ops.workflow_marker where kind = $1 and subject_id = $2 and seq = $3', [m.kind, m.subjectId, m.seq ?? 0]);
  return r.rowCount > 0;
}

/** The SSO marker kinds (T-0792) that may be purged once expired (T-1125); the table's delete trigger (ledger/0039) holds the same list. */
export const SSO_MARKER_KINDS = ['sso_state', 'sso_state_used', 'sso_code', 'sso_code_attempt', 'sso_code_used', 'sso_code_released', 'sso_link_start'] as const;
/**
 * How long an SSO marker is kept (T-1125): the longest life of any of them, the 10-minute sign-in state, plus one hour of margin. A used,
 * attempt or released marker is written after its state or code, so its age is a lower bound of theirs: a used marker outlives its code
 * by at least an hour and a purged marker can never let a still-valid code be redeemed again. The trigger enforces the same 70 minutes
 * against the database clock.
 */
export const SSO_MARKER_RETENTION_MS = 70 * 60_000;

/**
 * Deletes up to `limit` SSO markers written before `now` minus the retention, oldest first (so a link-start counter never loses a newer
 * row before an older one). The cutoff is the earlier of the caller's clock and the database clock, because the delete trigger judges by the
 * database clock: a worker clock running ahead of it must not select a boundary row the trigger then refuses, which would abort the whole batch. Returns how many went. Another kind is never selected, and the trigger would refuse it anyway.
 */
export async function purgeSsoMarkers(db: SqlClient, now: Date, limit: number): Promise<number> {
  const cutoff = new Date(now.getTime() - SSO_MARKER_RETENTION_MS);
  const r = await db.query(
    `delete from ops.workflow_marker where (kind, subject_id, seq) in (select kind, subject_id, seq from ops.workflow_marker where kind = any($1::text[]) and created_at < least($2::timestamptz, now() - make_interval(secs => $4::int)) order by created_at, kind, subject_id, seq limit $3)`,
    [[...SSO_MARKER_KINDS], cutoff, limit, SSO_MARKER_RETENTION_MS / 1000],
  );
  return r.rowCount;
}

/** The markers of one help message (T-1857): written when its key is accepted, and again once the partner has it. The table's delete trigger (ledger/0070) holds the same list. */
export const HELP_MARKER_KINDS = ['help_message', 'help_message_sent'] as const;
/** How long they are kept (T-2131). The trigger enforces the same against the database clock. */
export const HELP_MARKER_RETENTION_MONTHS = 12;

/**
 * Deletes up to `limit` help message markers past their retention, oldest first; the cutoff takes the earlier of the two clocks, as in
 * `purgeSsoMarkers`. A `help_message` is as old as the later of its own row and its `help_message_sent`, and sorts after it: it goes only
 * when that second marker is gone or goes in the same batch, and one still waiting on a young second marker takes no place in the batch.
 */
export async function purgeHelpMarkers(db: SqlClient, now: Date, limit: number): Promise<number> {
  const r = await db.query(
    `delete from ops.workflow_marker where (kind, subject_id, seq) in (
       select m.kind, m.subject_id, m.seq from ops.workflow_marker m
         left join ops.workflow_marker s on m.kind = 'help_message' and s.kind = 'help_message_sent' and s.subject_id = m.subject_id and s.seq = m.seq
        where m.kind = any($1::text[]) and greatest(m.created_at, s.created_at) < least($2::timestamptz, now()) - make_interval(months => $4::int)
        order by greatest(m.created_at, s.created_at), m.subject_id, m.seq, m.kind desc limit $3)`,
    [[...HELP_MARKER_KINDS], now, limit, HELP_MARKER_RETENTION_MONTHS],
  );
  return r.rowCount;
}
