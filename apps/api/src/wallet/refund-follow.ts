// The worker follows the refunds of loads (T-2014, REQ-WAL-005, REQ-LED-001): a refund that stopped at `created` or `submitted` is brought to its end
// without the member. `load-sweep` calls `followRefunds` each minute, for the refunds of its own market. No flag is read: a Close needs none, and a
// refund that was sent is followed whatever `wallet.enabled` says.
//
//  - A refund of a closing account goes on through `ClosureService.follow`: the steps of a Close, and the closing when the last purse reads zero.
//  - The refund of a closed member's load goes on through `followClosedRefund` (load-closed.ts) once its load has ended; before that the load's own
//    rerun asks. One that has a reference at the bound provider is read by the load sweep itself (`pendingClosedRefunds`), not here.
//
// Every step is keyed and guarded where it is taken, so a run here and a Close, a read or another worker at the same time take the same steps once. A
// refund is asked for only at the provider that holds its load.
//
// One that is still under way after its time gets one case, and the sweep goes on asking. That transaction takes the refund's row and then writes the
// case, as `openUnconfirmedRefundCase` does; it takes no load row and no balance row.
//
// A closure's refund that is to be paid by hand (T-2132) is finance's: with no reference at a provider the sweep does not take it, unless a call of it
// has no answer (T-2230), which is asked again; with a reference it is read as any other. The sweep opens no case for it either way.
import { toWire } from '@zuz/domain';
import type { SqlClient } from '../db.ts';
import { openCase } from '../ops/cases.ts';
import type { Transfer } from '../transfers/service.ts';
import { TERMINAL_STATES, type TransferState } from '../transfers/state-machine.ts';
import type { ClosureService } from './closure.ts';
import { followClosedRefund, markRefundRead, openUnconfirmedRefundCase, REFUND_UNCONFIRMED_AFTER_MS, type ClosedDeps } from './load-closed.ts';
import { BY_HAND_MARKER, CLOSED_REFUND_PREFIX, CLOSURE_REFUND_PREFIX, loadOfRefund, paidByHand, refundCaseKey, STUCK_REFUND_REASONS, unansweredCall, type StuckRefundReason } from './load-refunds.ts';
import { REFUND_STUCK_AFTER_MS } from './refund-recon.ts';

/** How many refunds one run takes. */
export const FOLLOW_LIMIT = 20;
/** A refund is left alone this long after its row changed, then asked about this often while it is younger than `YOUNG_MS`, and every `YOUNG_MS` after that. */
export const FOLLOW_AFTER_MS = 10 * 60_000;
const YOUNG_MS = 3_600_000;
/** So many `PROVIDER_UNAVAILABLE` in a row end the run. */
const OUTAGE_AFTER = 3;

/** The dependencies of the load service's refunds (`closedRefundDeps`), the funding port they name, and the closure service. */
export interface FollowDeps extends ClosedDeps {
  closure: Pick<ClosureService, 'follow'>;
}

export interface FollowReport {
  taken: number;
  settled: number;
  failed: number;
  cancelled: number;
  /** Still under way after this run. */
  open: number;
  /** Cases opened by this run. */
  cases: number;
  /** The run ended early: the provider answered nobody. */
  outage: boolean;
  /** A code each, never a message. */
  errors: { transferId: string; code: string }[];
}

/** A thrown value's code when it is an upper-case code, else 'ERROR': never its message. */
const codeOf = (e: unknown): string => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code) ? code : 'ERROR';
};

/** Follows the refunds that are due, one after the other. An error ends that refund's turn, not the run. */
export async function followRefunds(d: FollowDeps, now: Date, limit = FOLLOW_LIMIT): Promise<FollowReport> {
  const report: FollowReport = { taken: 0, settled: 0, failed: 0, cancelled: 0, open: 0, cases: 0, outage: false, errors: [] };
  let unavailable = 0;
  for (const t of await dueRefunds(d, now, limit)) {
    report.taken += 1;
    const ofClosure = t.idempotencyKey.startsWith(CLOSURE_REFUND_PREFIX);
    let code: string | undefined;
    let waits = false;
    try {
      // Marked before anything is done with it: one that throws goes behind the others.
      await markRefundRead(d.db, t.id, now);
      if (ofClosure) waits = (await d.closure.follow(t.id, now)).waits;
      else await followClosedRefund(d, t, now);
    } catch (e) {
      code = codeOf(e);
      report.errors.push({ transferId: t.id, code });
    }
    try {
      // Read again: a turn that threw may have ended the refund first.
      const { state } = (await d.transfers.get(t.id))!;
      if (state === 'settled' || state === 'failed' || state === 'cancelled') report[state] += 1;
      else {
        report.open += 1;
        if (!waits && (ofClosure ? await openStuckCase(d, t, code, now) : await openUnconfirmedRefundCase(d, t, now))) report.cases += 1;
      }
    } catch (e) {
      report.errors.push({ transferId: t.id, code: codeOf(e) });
    }
    unavailable = code === 'PROVIDER_UNAVAILABLE' ? unavailable + 1 : 0;
    if (unavailable === OUTAGE_AFTER) {
      report.outage = true;
      break;
    }
  }
  return report;
}

/** This market's refunds of loads that are under way and due, least recently asked first (never asked before all), then oldest. */
async function dueRefunds(d: FollowDeps, now: Date, limit: number): Promise<Transfer[]> {
  const ago = (ms: number): Date => new Date(now.getTime() - ms);
  const r = await d.db.query<{ id: string }>(
    `select t.id from ops.transfer t left join ops.load_check lc on lc.transfer_id = t.id
      where t.kind = 'refund' and t.market = $1 and t.state in ('created', 'submitted') and t.updated_at <= $2
        and (lc.last_asked_at is null or lc.last_asked_at <= case when t.created_at > $3 then $2::timestamptz else $3::timestamptz end)
        and (t.idempotency_key like $4 or t.idempotency_key like $5
          and not exists (select 1 from ops.external_ref r where r.entity_type = 'refund' and r.entity_id = t.id and r.provider = $6))
        and not (exists (select 1 from ops.workflow_marker m where m.kind = $8 and m.subject_id = t.id)
          and not exists (select 1 from ops.external_ref r where r.entity_type = 'refund' and r.entity_id = t.id)
          and not ${unansweredCall('t.id')})
      order by lc.last_asked_at asc nulls first, t.created_at, t.id limit $7`,
    [d.transfers.market, ago(FOLLOW_AFTER_MS), ago(YOUNG_MS), `${CLOSURE_REFUND_PREFIX}%`, `${CLOSED_REFUND_PREFIX}%`, d.provider, limit, BY_HAND_MARKER],
  );
  return d.transfers.getMany(r.rows.map((x) => x.id));
}

/**
 * The one case of a closure's refund that is still under way: 24 hours after it was made, or after its submit when it has no reference; or 10 days after
 * it was made for one the provider knows, since a refund to a bank account takes days. Decided under the refund's row, so one that ended first opens nothing; a refund with a case under any of the reasons, open
 * or decided, gets no second one. True when a case was opened.
 */
function openStuckCase(d: Pick<FollowDeps, 'db' | 'transfers'>, t: Transfer, lastError: string | undefined, now: Date): Promise<boolean> {
  return d.db.transaction(async (tx) => {
    const { state, updated_at } = (await tx.query<{ state: TransferState; updated_at: Date }>('select state, updated_at from ops.transfer where id = $1 for update', [t.id])).rows[0]!;
    // Marked by this run's own turn, or by another's since it was chosen: its case is open already.
    if (TERMINAL_STATES.has(state) || (await paidByHand(tx, t.id))) return false;
    const reason: StuckRefundReason = state === 'created' ? 'refund_not_sent' : (await providerOf(tx, 'refund', t.id)) ? 'refund_stuck' : 'refund_unlinked';
    const patience = reason === 'refund_stuck' && lastError !== 'UNKNOWN_REFUND' ? REFUND_STUCK_AFTER_MS : REFUND_UNCONFIRMED_AFTER_MS;
    // The row of a submitted refund last changed at its submit, which may be long after it was made.
    const since = reason === 'refund_unlinked' ? new Date(updated_at) : new Date(t.createdAt);
    if (now.getTime() - since.getTime() < patience) return false;
    const key = (r: StuckRefundReason): string => refundCaseKey(d.transfers.market, t.id, r);
    if ((await tx.query('select 1 from ops.case where dedupe_key = any($1::text[]) limit 1', [STUCK_REFUND_REASONS.map(key)])).rows[0]) return false;
    const loadTransferId = loadOfRefund(t.idempotencyKey);
    const provider = await providerOf(tx, 'transfer', loadTransferId);
    return openCase(tx, {
      kind: 'recon_break', dedupeKey: key(reason), severity: 'high', now,
      payload: {
        reason, transferId: t.id, state, idempotencyKey: t.idempotencyKey, amount: toWire(t.amount), createdAt: t.createdAt, loadTransferId, partyId: t.fromPartyId,
        ...(provider ? { provider } : {}), ...(lastError ? { lastError } : {}),
      },
    });
  });
}

/** The provider that has a reference to this load or refund, whichever is bound now. */
async function providerOf(db: SqlClient, entityType: 'transfer' | 'refund', id: string): Promise<string | undefined> {
  return (await db.query<{ provider: string }>('select provider from ops.external_ref where entity_type = $1 and entity_id = $2 order by provider limit 1', [entityType, id])).rows[0]?.provider;
}
